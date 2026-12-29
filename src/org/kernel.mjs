import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sweep } from "./audit.mjs";
import { canLaunch, level, OVERALL_BUDGET_ID, periodStart, usageOf } from "./budget.mjs";
import { renderPersona, scaffold } from "./charter.mjs";
import { checkActor, docketFacts, proxyDecision } from "./chief.mjs";
import { buildDigest } from "./digest.mjs";
import { budgetRefusal, canChangeRetryBarrier, planDispatch } from "./dispatch.mjs";
import { buildExport, toSlots, validateImport } from "./export.mjs";
import { rank, removeGoal, setGoal } from "./goals.mjs";
import { applyCycle, isDue as improveDue, prepareCycle, rollback } from "./improve.mjs";
import { changeInquiry, chiefView, conversationInquiries, openInquiry, planInquiries } from "./inquiry.mjs";
import { cancel as cancelDraft, CHIEF_ORDER_CODE, CONSULTANT_ORDER_CODE, confirm as confirmDraft, createDraft, revise as reviseDraft } from "./intake.mjs";
import { normalizePlan, PLAN_LIMITS, planChanges, planDigest, planWording, validatePlan } from "./orgplan.mjs";
import { mergeProfile, profileKey, profileText, routineSummary, usableRoutine, validateProfile } from "./owner.mjs";
import { busyOf, checkPlacements, keptOf, ownerGoals, placementItems, planInputs, proposeWeek, remainderOf, weekOf } from "./ownerweek.mjs";
import { isId, orgPaths } from "./paths.mjs";
import { loadPolicy, migratePolicy, needsTap, policyChangeEffect, policyFor, tappedChanges, tzOffsetMin, validatePolicy, validatePolicyChange } from "./policy.mjs";
import { ownerView as ownerState, planOwner, PROFILE_LIMITS } from "./proactive.mjs";
import { addRevision, addSignal, answer, answeredOption, escalate, isStructureDecision, isUnanswered, later, markShown, nextPlanRevision, openOrgplan, openProposal, optionsOf, reopenDue, REPORT_CHOICES, sendBack, validateDecision, validateOptions } from "./proposals.mjs";
import { createRegistry, personaModelOptions } from "./registry.mjs";
import { catalogView, loadCatalog, presetFacts, presetOf, skillDirs, skillOf, skillsOf } from "./skills.mjs";
import { conflicts, importSlots, nextNudgeAt, putItem, removeItem } from "./schedule.mjs";
import { planStartup, startupView } from "./startup.mjs";
import { OrgError, appendJsonl, makeId, readJson, readJsonl, writeJsonIfChanged, writeTextIfChanged } from "./store.mjs";
import { validateReport } from "./survey.mjs";
import { createTelemetry, metrics } from "./telemetry.mjs";
import { applyMove, tree, whereAreWe } from "./topics.mjs";
import { applyWork, createItem } from "./work.mjs";

/**
 * The organization kernel (plan todo 23): one queue for commands and ticks, an idempotent
 * command ledger, the module reducers wired to the org home, and the queries the server reads.
 */

const MINUTE_MS = 60000;
const PROFILE_LISTS = ["preferences", "corrections"];
const instant = (value) => typeof value === "string" ? Date.parse(value) : value;
// A tick plans again after a round that changed something, so a routed item's docket launches in the same tick.
const PLAN_ROUNDS = 4;
const EXPORT_MAX_BYTES = 64 * 1024;
// A remote export pull gives up after this, and at once when the kernel closes (#73): a pull that never ends held the
// server's shutdown until its drain cap, and could write the org home after the port was free.
const PULL_MS = 15_000;
const RECORD_ID = /^[a-z]-\d{6}-[a-z0-9]{6}$/;
const REMINDER_KEY = /^[a-z][a-z0-9-]{0,99}$/;
const PERSONA_KINDS = new Set(["chief", "head", "role", "consultant"]);
const ACTOR_KINDS = new Set(["owner", "system", ...PERSONA_KINDS]);
const LIFECYCLE = new Map([
	["persona.hire", ["owner"]], ["persona.fire", ["owner"]], ["consultant.hire", ["owner", "chief"]],
	["team.add", ["owner"]], ["team.remove", ["owner"]],
]);
const CLOSED_WORK = new Set(["done", "cancelled"]);
const CLOSED_DOCKETS = new Set(["done", "failed"]);
const WAITING_WORK = new Set(["hold", "check", "coord", "decide"]);
const DEPENDENT_FAMILIES = new Set(["ask", "goal", "budget", "rework", "stuck", "conflict", "orgplan"]);
const CARD_VIEW_LIMIT = 4096;
const OWNER = { kind: "owner", personaId: null };
const SYSTEM = { kind: "system", personaId: null };
// A refusal caused by a damaged org home gets no receipt, so the same command works once the file is repaired.
const DAMAGE = new Set(["bad_json", "bad_jsonl", "no_registry"]);
// Every argument that names a persona; a head's or a role's command may name only its own organization's.
const PERSONA_ARGS = ["personaId", "assignee", "to", "id"];

/** What /ops calls a session: its process first, then the record it was launched for; null when that record is gone. */
function sessionStatus(entry, { running, item, docket, at }) {
	if (running) return "running";
	if (entry.docketId) return docket ? (CLOSED_DOCKETS.has(docket.state) ? "done" : "stopped") : null;
	if (!item) return null;
	if (CLOSED_WORK.has(item.state) || item.assignee !== entry.personaId || (item.sessionId && item.sessionId !== entry.sessionId)) return "done";
	if (WAITING_WORK.has(item.state) || (item.nextCheck ?? 0) > at) return "waiting";
	return "stopped";
}

function digest(value) {
	return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

const hashOf = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

/** The marker of a file's content: the hash of its bytes, or null when it does not exist. */
function markerOf(file) {
	try {
		return hashOf(fs.readFileSync(file));
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

const bytesOf = (entry) => (Object.hasOwn(entry, "json") ? `${JSON.stringify(entry.json, null, 2)}\n` : entry.text);

function fail(code, message) {
	throw new OrgError(code, message ?? code);
}

/** Whether a stored profile is one `owner.learn` and `owner.forget` could have written. */
function usableProfile(profile) {
	return isPlain(profile) && validateProfile(profile).length === 0 && (profile.forgotten === undefined || (Array.isArray(profile.forgotten)
		&& profile.forgotten.every((item) => isPlain(item) && PROFILE_LISTS.includes(item.list) && typeof item.text === "string")));
}

/** Whether a stored observation has the lists its readers walk. */
function usableSummary(summary) {
	const rows = (list, row = isPlain) => list === undefined || (Array.isArray(list) && list.every(row));
	return isPlain(summary) && rows(summary.sources) && rows(summary.screens, (screen) => isPlain(screen) && rows(screen.apps) && screen.apps !== undefined);
}

function isPlain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function monthOf(ms) {
	return new Date(ms).toISOString().slice(0, 7);
}

function monthBefore(ms) {
	const at = new Date(ms);
	return monthOf(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1));
}

function snake(name) {
	return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function listJson(dir) {
	let names;
	try {
		names = fs.readdirSync(dir);
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
	return names.filter((name) => name.endsWith(".json")).sort().map((name) => readJson(path.join(dir, name), null)).filter(Boolean);
}

function readText(file, fallback) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return fallback;
		throw error;
	}
}

function getAt(value, dotted) {
	let current = value;
	for (const part of dotted.split(".")) {
		if (!isPlain(current) || !Object.hasOwn(current, part)) return undefined;
		current = current[part];
	}
	return current;
}

function setAt(value, dotted, next) {
	const parts = dotted.split(".");
	const last = parts.pop();
	let current = value;
	for (const part of parts) {
		if (!isPlain(current[part])) current[part] = {};
		current = current[part];
	}
	current[last] = next;
	return value;
}

function firstShown(proposal) {
	return proposal.revisions.flatMap((revision) => revision.shown)[0]?.at ?? null;
}

/** Rounds of sending back since the item last came out of a rework hold. */
function reworkRounds(events) {
	let start = 0;
	events.forEach((event, index) => {
		if (event.type === "resumed" && events.slice(0, index).findLast((earlier) => earlier.type === "held")?.data.reason === "rework") start = index;
	});
	return events.slice(start).filter((event) => (event.type === "checked" && event.data.accept === false) || (event.type === "decided" && event.data.rework)).length;
}

async function readCapped(response, max) {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > max) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks).toString("utf8");
}

export function createKernel({ home, now, launcher, model, notify, speakable, readUsage, readMemoryUsage, memoryExists, isRunning, closeSession, stopSession, readFeedback, fetch, git, log, cli, observeOwner, readThreads = () => [] }) {
	const P = orgPaths(home);
	const telemetry = createTelemetry({ home, now });
	const rel = (file) => path.relative(home, file).replaceAll("\\", "/");
	const abs = (key) => path.join(home, key);
	let lastSeq = null;
	let chain = Promise.resolve();
	let improvement = null;
	let closed = false;
	// aborts the remote export pulls still running when the kernel closes
	const closing = new AbortController();


	/** Commands and ticks run one at a time; the caller still gets every rejection. */
	function serial(task) {
		const next = chain.then(task);
		chain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	// --- reading the org home ----------------------------------------------

	const exists = () => fs.existsSync(P.registry);
	const paused = () => fs.existsSync(P.paused);
	const registryData = () => readJson(P.registry, null);
	const activeChief = (registry) => registry.personas.find((p) => p.kind === "chief" && p.state === "active");
	const policyNow = () => loadPolicy(readJson(P.policy, {}));
	const recordOf = (fileOf, id) => (typeof id === "string" && RECORD_ID.test(id) ? readJson(fileOf(id), null) : null);
	const itemOf = (id) => recordOf(P.workFile, id);
	const draftOf = (id) => recordOf(P.draftFile, id);
	const docketOf = (id) => recordOf(P.docketFile, id);
	const proposalOf = (id) => {
		const record = recordOf(P.proposalFile, id);
		return isStructureDecision(record?.family) ? null : record;
	};
	const allItems = () => listJson(path.join(P.ledger, "work"));
	const allDockets = () => listJson(P.dockets);
	const allProposals = () => listJson(P.proposals).filter(({ family }) => !isStructureDecision(family));
	const allReminders = () => listJson(P.reminders);
	const latestSurvey = () => listJson(P.surveys).sort((a, b) => b.at - a.at)[0] ?? null;
	const sessionList = () => readJsonl(P.sessions).records;
	// Read again for every use, so a skill the owner adds needs no restart.
	const catalogNow = () => loadCatalog({ home });
	const personaForSession = (sessionId, registry) => {
		const session = sessionList().find((entry) => entry.sessionId === sessionId);
		return session ? (registry ?? registryData())?.personas.find((entry) => entry.id === session.personaId) : undefined;
	};
	const topicEvents = () => readJsonl(P.topicsEvents).records;
	const calendarNow = () => readJson(P.calendar, { v: 1, items: [] });
	// The owner's records are read at every tick and every state query, and the profile is a file the owner can edit.
	// One that cannot be used counts as absent and is logged once, until it can be read again.
	const unusable = new Set();
	function ownerRecord(file, usable = isPlain) {
		let value = null;
		let broken = false;
		try {
			value = readJson(file, null);
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			broken = true;
		}
		if (!broken && (value === null || usable(value))) {
			unusable.delete(file);
			return value;
		}
		if (!unusable.has(file)) {
			unusable.add(file);
			log(`org kernel: ${rel(file)} cannot be used and counts as absent`);
		}
		return null;
	}
	const routineNow = () => ownerRecord(P.routine, usableRoutine);
	const profileNow = () => ownerRecord(P.profile, usableProfile);
	const summaryNow = () => ownerRecord(P.observe, usableSummary);
	const planNow = () => ownerRecord(P.weekplan);
	const dutyNow = () => ownerRecord(P.duty);
	/** The stored profile for a write. One that cannot be used is refused and left as it is: the owner may have edited it. */
	function storedProfile(tx) {
		let stored;
		try {
			stored = tx.read(P.profile, null);
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			fail("bad_profile", "the stored profile cannot be used");
		}
		if (stored !== null && !usableProfile(stored)) fail("bad_profile", "the stored profile cannot be used");
		return stored;
	}
	const goalsOf = (org) => (isId(org) ? readJson(P.orgGoals(org), []) : []);
	const goalsByOrg = (registry) => Object.fromEntries(registry.orgs.map((org) => [org.id, goalsOf(org.id)]));
	const pausedForStop = new Map();

	function hasPendingStop(sessionId) {
		const pending = pausedForStop.get(sessionId);
		if (!pending) return false;
		const proposal = proposalOf(pending);
		if (proposal && isUnanswered(proposal)) return true;
		pausedForStop.delete(sessionId);
		return false;
	}

	function ledgerFiles(prefix) {
		let names;
		try {
			names = fs.readdirSync(P.ledger);
		} catch (error) {
			if (error.code === "ENOENT") return [];
			throw error;
		}
		const pattern = new RegExp(`^${prefix}-\\d{4}-\\d{2}\\.jsonl$`);
		return names.filter((name) => pattern.test(name)).sort().map((name) => path.join(P.ledger, name));
	}

	const allEvents = () => ledgerFiles("events").flatMap((file) => readJsonl(file).records);
	const eventsOf = (workId) => allEvents().filter((event) => event.workId === workId);

	/** A recovered intent may append to the month before the newest, so both newest files count. */
	function nextSeq() {
		if (lastSeq === null) {
			lastSeq = 0;
			for (const file of ledgerFiles("events").slice(-2)) {
				for (const record of readJsonl(file).records) lastSeq = Math.max(lastSeq, record.seq);
			}
		}
		lastSeq += 1;
		return lastSeq;
	}

	function usageFor(registry, policy, at, sessions = sessionList()) {
		const fromMs = periodStart(at, tzOffsetMin(policy.tz));
		const byPersona = new Map();
		for (const session of sessions) byPersona.set(session.personaId, new Set([...(byPersona.get(session.personaId) ?? []), session.sessionId]));
		const usage = { personas: {}, orgs: {}, overall: 0 };
		for (const persona of registry.personas) {
			const period = { fromMs, toMs: at };
			const usd =
				usageOf(byPersona.get(persona.id) ?? [], readUsage, policy.budget.usdPerMTok, period).usd +
				usageOf([persona.memoryId], readMemoryUsage, policy.budget.usdPerMTok, period).usd;
			usage.personas[persona.id] = usd;
			usage.orgs[persona.org] = (usage.orgs[persona.org] ?? 0) + usd;
			usage.overall += usd;
		}
		return usage;
	}

	/** planDispatch reads `running` synchronously, so every held session is asked first. */
	async function runningSet(items, dockets) {
		const held = new Set([
			...items.filter((item) => item.sessionId && !CLOSED_WORK.has(item.state)).map((item) => item.sessionId),
			...dockets.filter((docket) => docket.state === "launched" && docket.sessionId).map((docket) => docket.sessionId),
		]);
		const running = new Set();
		for (const sessionId of held) if (await launcher.isRunning(sessionId)) running.add(sessionId);
		return running;
	}

	async function runningByPersona(items, dockets) {
		const running = await runningSet(items, dockets);
		const counts = {};
		const count = (personaId, sessionId) => {
			if (personaId && running.has(sessionId)) counts[personaId] = (counts[personaId] ?? 0) + 1;
		};
		for (const item of items) if (!CLOSED_WORK.has(item.state)) count(item.assignee, item.sessionId);
		for (const docket of dockets) if (docket.state === "launched") count(docket.personaId, docket.sessionId);
		return counts;
	}

	/** An item waiting only on the chief's proxy decisions is not yet reported to the owner. */
	function ownerView(items, proposals) {
		return items.map((item) => {
			if (item.state !== "decide" || item.heardAt) return item;
			const open = proposals.filter((proposal) => proposal.workId === item.id && isUnanswered(proposal));
			return open.length > 0 && open.every((proposal) => proposal.asked === "chief") ? { ...item, heardAt: item.updatedAt } : item;
		});
	}

	/** The ask proposals of an item that no `decided` event has consumed yet. */
	function askRound(itemId, proposals, events) {
		const decided = new Set(events.filter((event) => event.workId === itemId && event.type === "decided").flatMap((event) => event.data.proposalIds ?? []));
		return proposals.filter((proposal) => proposal.family === "ask" && !proposal.routeAsk && proposal.workId === itemId && proposal.state !== "superseded" && !decided.has(proposal.id));
	}

	function askForRoute(ctx, item, question) {
		if (item?.state !== "routed" || item.assignee || typeof question !== "string" || !question.trim()) fail("bad_state", "a routed, unassigned order and a question are required");
		const prior = allProposals().find((p) => p.routeAsk && p.workId === item.id);
		if (prior) return prior;
		const ask = openIn(ctx, { family: "ask", org: item.org, workId: item.id, question, text: question, speakable: question,
			effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true } });
		ask.routeAsk = true;
		ctx.tx.put(P.proposalFile(ask.id), ask);
		return ask;
	}

	const roundClass = (round) => (round.length > 0 && round.every((proposal) => proposal.class === "auto" && proposal.asked === "chief") ? "auto" : "owner");

	function reportCard(proposal) {
		if (proposal.family !== "ask") return null;
		const item = itemOf(proposal.workId);
		const round = askRound(proposal.workId, allProposals(), eventsOf(proposal.workId));
		const belongs = item?.state === "decide" && round.some(({ id }) => id === proposal.id);
		return { belongs, closes: belongs && !round.some((sibling) => sibling.id !== proposal.id && isUnanswered(sibling)) };
	}

	// Hash field projections, not record revisions: incidental telemetry and a
	// sibling's recorded answer must not invalidate an unrelated option.
	function dependencyFingerprint(value) {
		const canonical = (entry) => Array.isArray(entry) ? entry.map(canonical) : isPlain(entry)
			? Object.fromEntries(Object.keys(entry).sort().map((key) => [key, canonical(entry[key])]))
			: entry;
		return digest(canonical(value));
	}

	function optionDependencies(proposal, option, reportCloses, tx) {
		const { id, family, org, workId, subject } = proposal;
		const { value, args } = option ?? {};
		const registry = tx ? tx.read(P.registry, null) : registryData();
		const rows = new Map();
		const add = (type, id, record, fields) => {
			const projection = record == null ? null : fields ? fields.map((field) => record[field] ?? null) : record;
			const key = `${type} ${id}`;
			const columns = rows.get(key) ?? [];
			columns.push(projection);
			rows.set(key, columns);
		};
		const person = (id, fields = []) => {
			if (id == null) return null;
			const record = registry.personas.find((entry) => entry.id === id);
			add("persona", id, record, ["id", "kind", "state", "org", "memoryId", ...fields]);
			return record;
		};
		const organization = (id, fields = []) => add("organization", id, registry.orgs.find((entry) => entry.id === id), ["id", "remote", ...fields]);
		const work = (id, fields = []) => {
			if (!id) return null;
			const record = itemOf(id);
			add("work", id, record, ["org", "state", "assignee", ...fields]);
			return record;
		};
		const proposalState = (record, id) => add("proposal", id, record && [
			record.state, record.asked, record.class, record.cardEpoch ?? 0, record.revisions.at(-1)?.n,
		]);
		const join = (item) => {
			if (!item?.parent) return;
			const parent = work(item.parent, ["children", "hold"]);
			for (const child of parent?.children ?? []) if (child.id !== item.id) work(child.id);
		};
		proposalState(proposal, id);
		add("proposal", id, option ? [value, args] : null);
		switch (family) {
			case "orgplan":
				if (value === "revise") person(proposal.planBy);
				if (value === "accept") {
					const policy = tx ? loadPolicy(tx.read(P.policy, {})) : policyNow();
					add("orgplan", args?.digest, planDigest(proposal.plan));
					add("registry", "structure", {
						orgs: registry.orgs.map(({ id, name, remote, headId, budget }) => [id, name, remote, headId, budget]),
						personas: registry.personas.filter(({ state }) => state !== "retired")
							.map(({ id, name, kind, org, state }) => [id, name, kind, org, state]),
						bannedNames: registry.bannedNames,
					});
					add("policy", "plan", [policy.budget.seeds, personaModelOptions(policy).models]);
				}
				break;
			case "ask": {
				const item = work(workId, ["parent"]);
				person(item?.assignee);
				if (reportCloses && (value === "finish" || value === "continue")) {
					const round = askRound(workId, allProposals(), eventsOf(workId)).filter((entry) => entry.id !== id);
					for (const sibling of round) proposalState(sibling, sibling.id);
					if (value === "finish") join(item);
				}
				break;
			}
			case "goal":
				if (value === "accept" && subject?.id) {
					organization(org);
					add("goal", subject.id, goalsOf(org).find(({ id }) => id === subject.id));
				}
				break;
			case "budget":
				if (value === "raise" && args?.id) {
					if (args.id === OVERALL_BUDGET_ID) {
						const stored = tx ? tx.read(P.policy, {}) : readJson(P.policy, {});
						add("budget", args.id, loadPolicy(stored).budget.overallUsd);
					} else if (registry.personas.some(({ id }) => id === args.id)) person(args.id, ["budget"]);
					else organization(args.id, ["budget"]);
				}
				break;
			case "rework": {
				const item = work(workId, ["hold", "sessionId", ...(value === "cancel" ? ["parent"] : [])]);
				if (value === "again") person(item?.assignee);
				if (value === "reroute") person(args?.assignee);
				if (value === "cancel") join(item);
				break;
			}
			case "stuck": {
				if (!args?.subject || !Array.isArray(args.dockets)) break;
				if (args.subject.type === "work") {
					const item = work(workId, ["sessionId", "hold", ...(value === "cancel" ? ["parent"] : [])]);
					if (value === "cancel") join(item);
					else {
						organization(org, ["headId"]);
						person(registry.orgs.find(({ id }) => id === org)?.headId);
					}
				} else if (args.subject.type === "proposal") {
					proposalState(proposalOf(args.subject.id), args.subject.id);
					person(registry.personas.find(({ kind }) => kind === "chief")?.id);
					work(workId);
				} else {
					const target = person(args.subject.id);
					add("memory", target?.memoryId ?? args.subject.id, target ? memoryExists(target.memoryId) : null);
				}
				const dockets = allDockets();
				const matching = dockets.filter((docket) => docket.kind === args.kind && docket.subject?.type === args.subject.type && docket.subject.id === args.subject.id);
				for (const docket of matching) {
					add("docket", docket.id, [docket.state, docket.kind, docket.subject, docket.personaId, docket.facts?.since ?? null]);
				}
				for (const docketId of args.dockets) if (!rows.has(`docket ${docketId}`)) add("docket", docketId, null);
				add("docket barrier", args.subject.id, canChangeRetryBarrier(args, workId ? eventsOf(workId) : [], dockets, allProposals()));
				break;
			}
			case "conflict":
				if (value === "drop" && args?.id) add("calendar slot", args.id, calendarNow().items.find(({ id }) => id === args.id));
				break;
		}
		return [...rows].map(([record, fields]) => [record, dependencyFingerprint(fields)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
	}

	const cardViews = new Map();
	function cardView(proposal, epoch) {
		if (proposal.state !== "open" || !DEPENDENT_FAMILIES.has(proposal.family)) return null;
		const revision = proposal.revisions.at(-1)?.n;
		const keyOf = (epoch) => `${proposal.id}:${epoch}`;
		if (epoch !== undefined) {
			const prior = cardViews.get(keyOf(epoch));
			return prior?.revision === revision && prior?.rawEpoch === (proposal.cardEpoch ?? 0) ? prior : null;
		}
		const report = reportCard(proposal);
		const reportCloses = report?.closes ?? null;
		const options = optionsOf(proposal);
		const fingerprints = (options.length ? options : [null]).map((option) =>
			[option?.value ?? null, optionDependencies(proposal, option, reportCloses)]);
		const rawEpoch = proposal.cardEpoch ?? 0;
		const cardEpoch = 2 ** 48 + Number.parseInt(digest([proposal.id, revision, rawEpoch, reportCloses, fingerprints]).slice(0, 12), 16);
		const view = { revision, rawEpoch, cardEpoch, reportCloses, fingerprints };
		cardViews.set(keyOf(cardEpoch), view);
		if (cardViews.size > CARD_VIEW_LIMIT) cardViews.delete(cardViews.keys().next().value);
		return view;
	}

	function checkCardDependencies(proposal, option, precondition, tx) {
		if (!precondition) return;
		const current = new Map(optionDependencies(proposal, option, precondition.reportCloses, tx));
		const previous = new Map(precondition.fingerprint);
		const changed = [...new Set([...previous.keys(), ...current.keys()])].filter((record) => previous.get(record) !== current.get(record));
		if (changed.length) fail("stale_card", `decision target ${changed.join(", ")} changed since the card was shown`);
	}

	// --- the command ledger and transactions --------------------------------

	function ledgerEntry(commandId, at) {
		let found = null;
		let result = null;
		for (const month of [monthBefore(at), monthOf(at)]) {
			for (const line of readJsonl(P.commandsFile(month)).records) {
				if (line.commandId !== commandId) continue;
				if (line.result !== undefined) result = line;
				found = line;
			}
		}
		return result ?? found;
	}

	function createTx(command, at) {
		let drawn = 0;
		const tx = {
			command,
			at,
			meta: {},
			launch: null,
			session: null,
			writes: new Map(),
			removes: new Set(),
			// What each touched file held before the command, so a stored write never undoes a later command.
			before: new Map(),
			appends: [],
			events: [],
			effects: [],
			then: [],
			telemetry: [],
			// A record created by a command takes its id from the command, so a replay makes the same one.
			makeId: (prefix, ms = at) => makeId(prefix, ms, () => crypto.createHash("sha256").update(`${command.commandId}\0${drawn++}`).digest()),
		};
		tx.read = (file, fallback) => {
			const key = rel(file);
			if (tx.removes.has(key)) return fallback;
			const hit = tx.writes.get(key);
			if (hit) return structuredClone(hit.json);
			return readJson(file, fallback);
		};
		const touch = (file) => {
			const key = rel(file);
			if (!tx.before.has(key)) tx.before.set(key, markerOf(file));
			return key;
		};
		tx.put = (file, value) => {
			const key = touch(file);
			tx.removes.delete(key);
			tx.writes.set(key, { json: structuredClone(value) });
		};
		tx.putText = (file, text) => {
			const key = touch(file);
			tx.removes.delete(key);
			tx.writes.set(key, { text });
		};
		tx.remove = (file) => {
			const key = touch(file);
			tx.writes.delete(key);
			tx.removes.add(key);
		};
		tx.stored = () => ({
			writes: [...tx.writes].map(([key, entry]) => [key, { ...entry, before: tx.before.get(key) }]),
			removes: [...tx.removes].map((key) => [key, tx.before.get(key)]),
		});
		tx.event = (workId, type, data, actor = command.actor) => {
			tx.events.push({ at, workId, type, by: actor.personaId ?? actor.kind, commandId: command.commandId, data });
		};
		tx.cascade = (suffix, actor, verb, args) => {
			tx.then.push({ commandId: `${command.commandId}:${suffix}`, actor, verb, args });
		};
		tx.definitions = (message, paths, withScaffold = true) => {
			tx.effects.push({ kind: "definitions", message, paths, scaffold: withScaffold });
		};
		return tx;
	}

	/**
	 * A stored write lands only on the content it was computed from: a file that already holds it is left as
	 * it is, and a file a later command changed is left alone with one log line.
	 */
	function applyIntent(commandId, intent) {
		for (const [key, entry] of intent.writes) {
			const current = markerOf(abs(key));
			if (current === hashOf(bytesOf(entry))) continue;
			if (current !== entry.before) {
				log(`org kernel: ${key} changed after ${commandId}; its stored write is skipped`);
				continue;
			}
			if (Object.hasOwn(entry, "json")) writeJsonIfChanged(abs(key), entry.json);
			else writeTextIfChanged(abs(key), entry.text);
		}
		for (const [key, before] of intent.removes) {
			const current = markerOf(abs(key));
			if (current === null) continue;
			if (current !== before) {
				log(`org kernel: ${key} changed after ${commandId}; its stored removal is skipped`);
				continue;
			}
			fs.rmSync(abs(key), { force: true });
		}
		for (const { file, record, key } of intent.appends) {
			const target = abs(file);
			if (readJsonl(target).records.some((line) => line[key] === record[key])) continue;
			appendJsonl(target, record, record.seq === undefined ? {} : { seq: record.seq });
		}
		if (intent.events.length > 0) {
			// Events are appended in intent order, so the ones already written are a prefix of the intent's list.
			const months = new Set(intent.events.map((event) => monthOf(event.at)));
			const written = [...months].flatMap((month) => readJsonl(P.eventsFile(month)).records).filter((event) => event.commandId === commandId).length;
			for (const event of intent.events.slice(written)) appendJsonl(P.eventsFile(monthOf(event.at)), event, { seq: nextSeq() });
		}
	}

	async function runEffect(effect) {
		if (effect.kind === "stop") {
			return stopSession(effect.sessionId);
		} else if (effect.kind === "close") {
			return closeSession(effect.sessionId);
		} else if (effect.kind === "definitions") {
			const paths = new Set(effect.paths);
			if (effect.scaffold) {
				const profile = profileNow();
				const results = scaffold({
					home,
					registry: registryData(),
					owner: {
						lines: routineSummary(routineNow() ?? { known: false }),
						preferences: (profile?.preferences ?? []).map(({ text }) => text),
						corrections: (profile?.corrections ?? []).map(({ text }) => text),
					},
					exists: fs.existsSync,
					read: (file) => fs.readFileSync(file, "utf8"),
					write: writeTextIfChanged,
					cli,
				});
				for (const [file, result] of Object.entries(results)) if (result !== "kept") paths.add(rel(file));
			}
			if (paths.size === 0) return;
			const done = await git.commit(effect.message, [...paths]);
			if (!done.ok) log(`org kernel: commit "${effect.message}" failed: ${done.code}`);
			return done;
		}
	}

	function receipt(command, at, result) {
		appendJsonl(P.commandsFile(monthOf(at)), { commandId: command.commandId, at, verb: command.verb, result });
	}

	/** One event per command plus the metric events; a telemetry failure never fails the command. */
	function recordTelemetry(command, at, meta, result, extra) {
		const [entity, ...rest] = command.verb.split(".");
		const base = { at, org: meta.org ?? undefined, actor: command.actor.kind, workId: meta.workId ?? undefined, proposalId: meta.proposalId ?? undefined };
		const lines = [{ ...base, event: `${entity}.${snake(rest.join("."))}`, reason: result.ok ? "accepted" : result.code }, ...extra.map((line) => ({ ...base, ...line }))];
		for (const line of lines) {
			try {
				telemetry.record(line);
			} catch (error) {
				log(`org kernel: telemetry ${line.event} not recorded: ${error.message}`);
			}
		}
	}

	/**
	 * Finishes a command whose intent line is written. A launch comes first and only when its session is not
	 * running yet, so a command finished again after a crash never starts a second session.
	 */
	async function settle(command, intent, at) {
		let result = intent.result;
		if (intent.launch) {
			const launched = await launchOnce(command, intent);
			if (launched.error) {
				const refused = { ok: false, code: launched.error, message: `launch refused: ${launched.error}` };
				receipt(command, at, refused);
				recordTelemetry(command, at, intent.meta, refused, []);
				return refused;
			}
			if (launched.via) result = { ...result, result: { ...result.result, via: launched.via } };
		}
		applyIntent(command.commandId, intent);
		// From here the command has taken effect: a failing effect or follow-up is logged, the rest still run
		// and the receipt keeps the stored result.
		for (const effect of intent.effects) {
			try {
				await runEffect(effect);
			} catch (error) {
				log(`org kernel: effect ${effect.kind}${effect.sessionId ? ` ${effect.sessionId}` : ""} of ${command.commandId} failed: ${error.message}`);
			}
		}
		for (const next of intent.then) {
			try {
				await runLogged(next);
			} catch (error) {
				log(`org kernel: ${next.verb} (${next.commandId}) after ${command.commandId} failed: ${error.message}`);
			}
		}
		receipt(command, at, result);
		recordTelemetry(command, at, intent.meta, result, intent.telemetry);
		return result;
	}

	/**
	 * Starts the session of a launching command unless this launch already happened: its sessions.jsonl line
	 * is written right after a successful launch, before the intent is applied. A throw is a failed launch.
	 */
	async function launchOnce(command, intent) {
		const { sessionId } = intent.launch;
		const line = intent.session;
		try {
			const recorded = sessionList().find((entry) => entry.commandId === line.commandId);
			if (recorded) return { via: recorded.via };
			const registry = registryData();
			const persona = registry?.personas.find(({ id }) => id === line.personaId);
			if (!persona || persona.state !== "active") return { error: "persona_fired" };
			if (await launcher.isRunning(sessionId)) {
				const runtime = launcher.sessionEvidence?.(sessionId)?.runtime;
				const via = runtime === "tab" ? "wt" : runtime;
				appendJsonl(P.sessions, { ...line, via });
				return { via };
			}
			// Recovery can replay an intent from a different budget period or after more usage.
			const policy = policyNow();
			const usage = usageFor(registry, policy, now());
			const org = registry.orgs.find((entry) => entry.id === persona.org);
			const verdict = canLaunch({ persona, org, personaUsage: usage.personas[persona.id] ?? 0,
				orgUsage: usage.orgs[persona.org] ?? 0, overallCap: policy.budget.overallUsd, overallUsage: usage.overall });
			if (!verdict.ok) return { error: verdict.code };
			const { dirs, missing } = skillDirs(persona, catalogNow());
			for (const name of missing) log(`org skill ${persona.id} ${name} missing`);
			const launched = await launcher.launch({ ...intent.launch, skills: dirs });
			if (launched.error) return launched;
			appendJsonl(P.sessions, { ...line, via: launched.via });
			return launched;
		} catch (error) {
			log(`org kernel: launch for ${command.commandId} failed: ${error.message}`);
			return { error: "launch_failed" };
		}
	}

	/**
	 * Every command whose intent has no receipt is finished, in ledger order, before anything else runs. One
	 * that cannot be finished gets a refused receipt, so it never blocks another command.
	 */
	async function recover() {
		const at = now();
		const lines = [monthBefore(at), monthOf(at)].flatMap((month) => readJsonl(P.commandsFile(month)).records);
		const settled = new Set(lines.filter((line) => line.result !== undefined).map((line) => line.commandId));
		for (const line of lines) {
			if (line.intent === undefined || settled.has(line.commandId)) continue;
			// Finishing one command finishes the commands it issued, whose lines come later.
			if (ledgerEntry(line.commandId, at)?.result !== undefined) continue;
			const command = { commandId: line.commandId, actor: line.actor, verb: line.verb };
			if (line.intent.idleStructure) {
				// No success receipt: undo a prepared structure change, never apply it.
				restoreStructure(line.intent);
				receipt(command, line.at, { ok: false, code: "publication_failed", message: "unacknowledged structure change discarded" });
				continue;
			}
			try {
				await settle(command, line.intent, line.at);
			} catch (error) {
				// settle() throws only from its launch or from applying the intent, so this command never took effect.
				const code = error instanceof OrgError ? error.code : "recover_failed";
				log(`org kernel: ${line.verb} (${line.commandId}) could not be finished: ${error.message}`);
				receipt(command, line.at, { ok: false, code, message: error.message });
			}
		}
	}

	// A hire stages its single directory beside the destination. A plan stages
	// several team trees under one private root. Journal keys always use "/".
	function structurePaths({ hireHome, stage, dirs = [] }) {
		const roots = hireHome ? [hireHome.target] : dirs.filter((dir) => !dir.includes("/"));
		const staged = (key) => {
			const root = roots.find((dir) => key === dir || key.startsWith(`${dir}/`));
			if (!root) return null;
			return abs(hireHome ? hireHome.stage + key.slice(root.length) : `${stage}/${key}`);
		};
		return { roots, staged, dirs: hireHome ? roots : dirs };
	}

	function restoreStructure(intent) {
		const { staged, dirs } = structurePaths(intent);
		for (const [key, entry] of [...intent.writes].reverse()) {
			// Legacy records have no undo data. Do not attempt to complete them.
			if (!Object.hasOwn(entry, "beforeText") || markerOf(abs(key)) !== hashOf(bytesOf(entry))) continue;
			if (entry.beforeText === null) fs.rmSync(abs(key), { force: true });
			else writeTextIfChanged(abs(key), entry.beforeText);
		}
		// Remove only known staged files, never recursively remove a home.
		for (const [key] of intent.writes) {
			const file = staged(key);
			if (!file) continue;
			for (const name of [file, `${file}.tmp`]) fs.rmSync(name, { force: true });
		}
		for (const dir of [...dirs].reverse()) {
			if (intent.writes.some(([key, entry]) => key === `${dir}/AGENTS.md` && entry.beforeText === null)) removeEmpty(abs(dir));
			removeEmpty(staged(dir));
		}
		if (intent.stage) removeEmpty(abs(intent.stage));
	}

	function removeEmpty(dir) {
		try {
			fs.rmdirSync(dir);
		} catch (error) {
			if (!["ENOENT", "ENOTEMPTY", "ENOTDIR"].includes(error.code)) throw error;
		}
	}

	function requireAbsent(file) {
		if (fs.lstatSync(file, { throwIfNoEntry: false })) fail("home_exists", `${file} already exists`);
	}

	/** A prepared structure intent is rolled back, not replayed, until the success receipt is recorded. */
	async function publishStructure(tx, result) {
		const { command, at } = tx;
		const commands = P.commandsFile(monthOf(at));
		const intent = { ...tx.stored(), idleStructure: true, hireHome: tx.hireHome, ...tx.structure };
		const { roots, staged } = structurePaths(intent);
		const order = (key) => staged(key) ? 0 : key === "registry.json" ? 2 : 1;
		intent.writes.sort(([a], [b]) => order(a) - order(b));
		let prepared = false;
		try {
			for (const root of roots) requireAbsent(abs(root));
			const stage = intent.stage ?? intent.hireHome?.stage;
			if (stage) requireAbsent(abs(stage));
			for (const [key, entry] of intent.writes) entry.beforeText = readText(abs(key), null);
			appendJsonl(commands, { commandId: command.commandId, at, verb: command.verb, actor: command.actor, intent });
			prepared = true;
			if (stage) fs.mkdirSync(abs(stage));
			for (const [key, entry] of intent.writes) {
				const file = staged(key);
				if (file) writeTextIfChanged(file, bytesOf(entry));
			}
			for (const root of roots) {
				requireAbsent(abs(root));
				fs.renameSync(staged(root), abs(root));
			}
			if (intent.stage) fs.rmdirSync(abs(intent.stage));
			for (const [key, entry] of intent.writes) {
				if (!staged(key)) writeTextIfChanged(abs(key), bytesOf(entry));
			}
			receipt(command, at, result);
		} catch (error) {
			if (prepared) restoreStructure(intent);
			const refused = { ok: false, code: error.code === "home_exists" ? "home_exists" : "publication_failed", message: error.message };
			if (prepared) receipt(command, at, refused);
			return refused;
		}
		try {
			if ((await runEffect(tx.effects[0]))?.ok === false) result = { ...result, warnings: ["git_commit_failed"] };
		} catch (error) {
			log(`org kernel: audit of ${command.verb} failed: ${error.message}`);
			result = { ...result, warnings: ["git_commit_failed"] };
		}
		if (result.warnings) {
			try {
				receipt(command, at, result);
			} catch (error) {
				log(`org kernel: could not record warnings for ${command.commandId}: ${error.message}`);
			}
		}
		recordTelemetry(command, at, tx.meta, result, tx.telemetry);
		return result;
	}

	async function run(command) {
		if (!isPlain(command) || typeof command.commandId !== "string" || command.commandId === "" || !isPlain(command.actor) || typeof command.verb !== "string") {
			return { ok: false, code: "bad_command", message: "a command needs commandId, actor and verb" };
		}
		if (LIFECYCLE.has(command.verb) && !LIFECYCLE.get(command.verb).includes(command.actor.kind)) {
			return { ok: false, code: "forbidden", message: `${command.actor.kind} may not run ${command.verb}` };
		}
		const known = ledgerEntry(command.commandId, now());
		if (known && command.verb === "proposal.answer" && command.args?.tapGrant === true) {
			return { ok: false, code: "bad_state", message: "that card command has already been used" };
		}
		if (known?.result !== undefined) return known.result;
		if (known) return settle(command, known.intent, known.at);
		const at = now();
		const tx = createTx(command, at);
		let outcome;
		const applied = [];
		try {
			outcome = await perform(tx);
			if (command.verb === "proposal.answer") {
				// Answers stage their cascades before publishing anything.
				while (tx.then.length) {
					const next = tx.then.shift();
					const child = { ...tx, command: next };
					const result = await perform(child);
					if (next.commandId === `${command.commandId}:effect`) outcome.effect = result;
					applied.push(next);
				}
				if (command.verb === "proposal.answer") checkAnswerWrites(tx);
			}
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			const result = { ok: false, code: error.code, message: error.message };
			if (error.index !== undefined) result.index = error.index;
			if (error.path !== undefined) result.path = error.path;
			if (error.code === "busy") {
				for (const key of ["workIds", "sessionIds", "personaIds", "proposalIds"]) if (error[key]) result[key] = error[key];
			}
			if (DAMAGE.has(error.code)) return result;
			receipt(command, at, result);
			recordTelemetry(command, at, tx.meta, result, []);
			return result;
		}
		const result = { ok: true, result: outcome };
		if (LIFECYCLE.has(command.verb)) return publishStructure(tx, result);
		if (command.verb === "proposal.answer") {
			const stoppedSessionIds = [];
			const stoppedAttemptIds = [];
			const failedSessionIds = [];
			const missingAttemptIds = [];
			const stops = tx.effects.filter(({ kind }) => kind === "stop");
			for (const effect of stops) {
				try {
					const proof = await runEffect(effect);
					stoppedAttemptIds.push(...(proof?.stoppedAttemptIds ?? []));
					if (proof !== true && proof?.ok !== true) {
						missingAttemptIds.push(...(proof?.missingAttemptIds ?? []));
						throw new Error("session exit is not proven");
					}
				} catch (error) {
					failedSessionIds.push(effect.sessionId);
					log(`org kernel: stop ${effect.sessionId} failed: ${error.message}`);
					continue;
				}
				stoppedSessionIds.push(effect.sessionId);
			}
			if (failedSessionIds.length) {
				// Do not relaunch an already stopped session while the answer is being retried.
				for (const { sessionId } of stops) pausedForStop.set(sessionId, command.args.proposalId);
				return { ok: false, code: "session_stop_failed", stoppedSessionIds, failedSessionId: failedSessionIds[0],
					...(failedSessionIds.length > 1 ? { failedSessionIds } : {}),
					...(missingAttemptIds.length ? { missingAttemptIds } : {}),
					...(stoppedAttemptIds.length ? { stoppedAttemptIds } : {}) };
			}
			for (const { sessionId } of stops) pausedForStop.delete(sessionId);
			tx.effects = tx.effects.filter(({ kind }) => kind !== "stop");
		}
		if (tx.structure) return publishStructure(tx, result);
		const intent = {
			...tx.stored(),
			appends: tx.appends,
			events: tx.events.map((event) => ({ ...event, commandId: command.commandId })),
			effects: tx.effects,
			then: tx.then,
			applied,
			telemetry: tx.telemetry,
			meta: tx.meta,
			launch: tx.launch,
			session: tx.session,
			result,
		};
		// The intent line comes first: a crash after it is finished by recover(), never run again.
		appendJsonl(P.commandsFile(monthOf(at)), { commandId: command.commandId, at, verb: command.verb, actor: command.actor, intent });
		return settle(command, intent, at);
	}

	async function runLogged(command) {
		const result = await run(command);
		if (!result.ok) log(`org kernel: ${command.verb} (${command.commandId}) refused: ${result.code}`);
		return result;
	}

	// --- who may run what ----------------------------------------------------

	function verbOrg({ args, registry }, verb) {
		const personaOrg = (id) => registry.personas.find((persona) => persona.id === id)?.org;
		switch (verb) {
			case "team.rename":
			case "team.remove":
			case "persona.hire":
				return args.org;
			case "persona.fire":
				return personaOrg(args.personaId);
			case "goal.set":
			case "goal.remove":
			case "proposal.open":
				return args.org;
			case "calendar.put":
				// Replacing an item is an act on the stored item's organization.
				return calendarNow().items.find((entry) => entry.id === args.item?.id)?.org ?? args.item?.org;
			case "calendar.remove":
				return calendarNow().items.find((entry) => entry.id === args.id)?.org;
			case "budget.set":
				return personaOrg(args.id) ?? registry.orgs.find((org) => org.id === args.id)?.id;
			default:
				return undefined;
		}
	}

	function admit(ctx, verb) {
		const { actor, args, registry } = ctx;
		if (verb === "improve.apply") {
			// Only our in-process continuation, never a caller-supplied actor or snapshot.
			if (actor !== SYSTEM) fail("forbidden");
			if (paused()) fail("paused", "the organization is paused");
			return;
		}
		if (!ACTOR_KINDS.has(actor.kind)) fail("forbidden", `unknown actor kind ${actor.kind}`);
		let persona = null;
		if (PERSONA_KINDS.has(actor.kind)) {
			persona = registry.personas.find((entry) => entry.id === actor.personaId) ?? null;
			if (!persona || persona.kind !== actor.kind || persona.state !== "active") fail("forbidden", `${actor.personaId} is no active ${actor.kind}`);
		}
		ctx.persona = persona;
		const staged = (file, id) => typeof id === "string" && RECORD_ID.test(id) ? ctx.tx.read(file(id), null) : null;
		ctx.item = staged(P.workFile, args.workId);
		ctx.proposal = staged(P.proposalFile, args.proposalId);
		if (isStructureDecision(ctx.proposal?.family)) fail("structure_owner_only");
		ctx.docket = staged(P.docketFile, args.docketId);
		const work = ctx.item ?? itemOf(ctx.proposal?.workId) ?? itemOf(ctx.docket?.workId);
		ctx.org = verbOrg(ctx, verb) ?? ctx.item?.org ?? ctx.proposal?.org ?? ctx.docket?.org ?? null;
		ctx.tx.meta = { org: ctx.org, workId: work?.id ?? null, proposalId: ctx.proposal?.id ?? null };
		// A head or a role acts only on records of its own organization; the chief and the owner act on all.
		if (persona && persona.kind !== "chief") {
			const personaOrg = (id) => registry.personas.find((entry) => entry.id === id)?.org;
			const named = [
				ctx.org,
				ctx.item?.org,
				ctx.proposal?.org,
				ctx.docket?.org,
				work?.org,
				args.org,
				args.persona?.org,
				args.item?.org,
				...PERSONA_ARGS.map((key) => (typeof args[key] === "string" ? personaOrg(args[key]) ?? registry.orgs.find((org) => org.id === args[key])?.id : undefined)),
			];
			const foreign = named.find((org) => org !== undefined && org !== null && org !== persona.org);
			if (foreign !== undefined) fail("forbidden", `${persona.id} does not belong to ${foreign}`);
		}
		const orgRecord = registry.orgs.find((org) => org.id === ctx.org) ?? null;
		const target = verb === "budget.set" ? registry.personas.find((entry) => entry.id === args.id) : null;
		const withinOrgBudget =
			Boolean(target && orgRecord) &&
			registry.personas
				.filter((entry) => entry.org === target.org && entry.state !== "retired")
				.reduce((sum, entry) => sum + (entry.id === target.id ? Number(args.usd) : entry.budget.usd), 0) <= orgRecord.budget.usd;
		const round = verb === "work.decide" && ctx.item ? askRound(ctx.item.id, allProposals(), eventsOf(ctx.item.id)) : [];
		const context = {
			isAssignee: Boolean(persona) && work?.assignee === persona.id,
			isHead: actor.kind === "head" && Boolean(orgRecord) && orgRecord.headId === actor.personaId,
			isDocketPersona: Boolean(persona && ctx.docket) && ctx.docket.personaId === persona.id,
			isSelf: Boolean(persona) && (args.personaId ?? persona.id) === persona.id,
			proposalClass: ctx.proposal?.class ?? (verb === "work.decide" ? roundClass(round) : undefined),
			asked: ctx.proposal?.asked,
			family: verb === "proposal.open" ? args.family : ctx.proposal?.family,
			approve: args.approve === true,
			defaultExpiry: args.via === "default" && ctx.proposal?.asked === "chief",
			personaBudget: Boolean(target) && target.org === ctx.org,
			withinOrgBudget,
		};
		if (checkActor(verb, actor, context) !== true) fail("forbidden", `${actor.kind} may not run ${verb}`);
	}

	async function perform(tx) {
		const { actor, verb } = tx.command;
		const args = isPlain(tx.command.args) ? tx.command.args : {};
		if (verb === "proposal.open" && (isStructureDecision(args.family) || args.family === "orgplan")) fail("structure_owner_only");
		const handler = Object.hasOwn(HANDLERS, verb) ? HANDLERS[verb] : null;
		if (!handler) fail("bad_verb", `unknown verb ${verb}`);
		const registry = tx.read(P.registry, null);
		if (!registry && verb === "inquiry.open" && actor.kind === "owner") fail("no_chief");
		if (!registry) fail("no_registry", "registry.json does not exist");
		if (PERSONA_KINDS.has(actor.kind) && paused()) fail("paused", "the organization is paused");
		const ctx = { tx, actor, args, at: tx.at, policy: policyNow(), registry, sessionId: typeof tx.command.sessionId === "string" ? tx.command.sessionId : null };
		admit(ctx, verb);
		return handler(ctx);
	}

	// --- helpers the verbs share ---------------------------------------------

	const regNow = (ctx) => ctx.tx.read(P.registry, null);
	const need = (record, what) => record ?? fail("not_found", `${what} not found`);
	const workResult = (item) => ({ workId: item.id, state: item.state, rev: item.rev });

	function registryOf(ctx) {
		const store = {
			readJson: ctx.tx.read,
			writeJsonIfChanged: (file, value) => {
				ctx.tx.put(file, value);
				return true;
			},
		};
		return createRegistry({ home, now: () => ctx.at, store, seeds: ctx.policy.budget.seeds, modelOptions: personaModelOptions(ctx.policy), catalog: catalogNow() });
	}

	function applyItem(ctx, item, verb, args, actor = ctx.actor, extra = {}) {
		const registry = regNow(ctx);
		const { expectRev, ...rest } = args;
		const out = applyWork(item, { commandId: ctx.tx.command.commandId, verb, args: rest, expectRev }, actor, {
			now: ctx.at,
			makeId: ctx.tx.makeId,
			headOf: (org) => registry.orgs.find((entry) => entry.id === org)?.headId ?? null,
			personas: (id) => registry.personas.find((entry) => entry.id === id) ?? null,
			...extra,
		});
		ctx.tx.put(P.workFile(out.item.id), out.item);
		ctx.tx.events.push(...out.events);
		for (const child of out.created) {
			ctx.tx.put(P.workFile(child.id), child);
			ctx.tx.event(child.id, "created", { parent: item.id }, actor);
		}
		return out.item;
	}

	function openIn(ctx, input) {
		const proposal = openProposal(input, { now: ctx.at, makeId: ctx.tx.makeId, policy: ctx.policy });
		if (proposal.family === "goal" && isId(proposal.org)) {
			const current = ctx.tx.read(P.orgGoals(proposal.org), []);
			proposal.goalExisted = current.some(({ id }) => id === proposal.subject?.id);
		}
		ctx.tx.put(P.proposalFile(proposal.id), proposal);
		return proposal;
	}

	function requirePlan(ctx, plan) {
		const [error] = validatePlan(plan, { registry: ctx.registry, policy: ctx.policy, home, catalog: catalogNow() });
		// The place in the plan goes back to the filer, as a week place's index does.
		if (error) throw new OrgError(error.code, `${error.path}: ${error.code}`, { path: error.path });
	}

	function advanced(at, patch = {}) {
		const state = readJson(P.startup, null) ?? { v: 1, epoch: 1, held: null, noticed: {} };
		return { ...state, since: at, ...patch };
	}

	function stagePlan(ctx, plan, retire, message) {
		const { tx, registry, policy, at } = ctx;
		const changes = planChanges(plan, { registry, policy, home, at, cli, retire, catalog: catalogNow() });
		for (const [key, entry] of changes.writes) {
			if (Object.hasOwn(entry, "json")) tx.put(abs(key), entry.json);
			else tx.putText(abs(key), entry.text);
		}
		tx.structure = { stage: changes.stage, dirs: changes.dirs };
		tx.definitions(message, changes.commit, false);
		return changes.created;
	}

	const pendingDockets = (personaId) => allDockets().filter((d) => d.personaId === personaId && ["queued", "launched"].includes(d.state));

	function failDockets(tx, dockets) {
		for (const docket of dockets) tx.put(P.docketFile(docket.id), { ...docket, state: "failed" });
	}

	function checkDecisionTarget(ctx, proposal, option) {
		const { family, org, subject, workId } = proposal;
		const { value, args } = option ?? {};
		const { tx, registry } = ctx;
		const refused = (reason, code = "bad_state") => fail(code, `decision target ${reason}`);
		const work = (id = workId) => {
			if (!RECORD_ID.test(id)) refused("work ID is invalid");
			const item = tx.read(P.workFile(id), null);
			if (!item || item.org !== org || CLOSED_WORK.has(item.state)) refused("is missing, closed or outside the organization");
			return item;
		};
		const active = (id, orgId) => {
			const persona = registry.personas.find((entry) => entry.id === id);
			if (persona?.state !== "active" || (orgId !== undefined && persona.org !== orgId)) refused(`persona ${id} is not active in the required scope`);
			return persona;
		};
		switch (family) {
			case "orgplan":
				if (value === "revise") {
					if (!ctx.args.text?.trim()) fail("bad_choice");
					if (active(proposal.planBy, "office").kind !== "consultant") refused("is not a consultant");
				} else if (value === "accept") {
					if (planDigest(proposal.plan) !== args.digest) fail("effect_mismatch");
					requirePlan(ctx, proposal.plan);
				} else if (value !== "reject") fail("bad_choice");
				break;
			case "ask": {
				const item = work();
				if (proposal.routeAsk) break;
				if (item.state !== "decide") refused("is no longer in the report round");
				if (item.assignee) active(item.assignee, org);
				break;
			}
			case "goal": {
				if (value !== "accept") break;
				if (!registry.orgs.some((entry) => entry.id === org && !entry.remote)) refused("organization is not local", "unknown_org");
				const exists = goalsOf(org).some(({ id }) => id === subject.id);
				if (args.verb === "goal.remove") {
					if (!exists) refused("goal is missing", "not_found");
				} else {
					// Migration: previously opened cards recorded existence as null vs a hash.
					const existed = proposal.goalExisted ?? (Object.hasOwn(proposal, "targetStamp") ? proposal.targetStamp !== null : null);
					if (existed !== exists) refused("goal no longer matches the create/update intent");
				}
				break;
			}
			case "budget": {
				if (value !== "raise") break;
				if (args.id === OVERALL_BUDGET_ID) break;
				const persona = registry.personas.find(({ id }) => id === args.id);
				if (persona) active(args.id, org);
				else if (args.id !== org || !registry.orgs.some((entry) => entry.id === args.id && !entry.remote)) refused("budget scope is no longer eligible", "unknown_org");
				break;
			}
			case "rework": {
				const item = work();
				if (item.state !== "hold" || item.hold?.reason !== "rework") refused("no longer holds for rework");
				if (value === "again" && item.assignee) active(item.assignee, org);
				if (value === "reroute" && args.assignee) active(args.assignee, org);
				break;
			}
			case "stuck":
				if (args.subject.type === "work") {
					const item = work();
					if (item.state !== (args.kind === "route" ? "routed" : args.kind)) refused("is no longer waiting for that docket kind");
					if (value !== "cancel") {
						const headId = registry.orgs.find(({ id }) => id === org)?.headId;
						if (active(headId, org).kind !== "head") refused("organization has no eligible head for the docket");
					}
				}
				if (args.subject.type === "proposal") {
					const target = proposalOf(args.subject.id);
					if (target?.state !== "open" || target.asked !== "chief" || target.org !== org || target.workId !== workId) refused("is no longer an open chief decision");
					active(registry.personas.find(({ kind }) => kind === "chief")?.id);
					if (workId) work();
				}
				if (args.subject.type === "persona" && memoryExists(active(args.subject.id, org).memoryId)) refused("persona no longer needs onboarding");
				break;
			case "conflict":
				if (value === "drop" && !calendarNow().items.some(({ id }) => id === args.id)) refused("calendar slot is missing", "not_found");
				break;
		}
	}

	// Check the staged result, not only the reducer's receipt. Paths outside this
	// decision's contract cannot be published even if a cascade returned success.
	function checkAnswerWrites(tx) {
		const { proposal, option, workState, newRecords } = tx.answerCheck;
		const choice = option?.value;
		const args = option?.args;
		const permit = new Set([rel(P.proposalFile(proposal.id)), ...newRecords]);
		const allow = (file) => permit.add(rel(file));
		const check = (condition) => { if (!condition) fail("effect_mismatch", "the staged change does not match the decision"); };
		const work = (id, state) => {
			allow(P.workFile(id));
			check(tx.read(P.workFile(id), null)?.state === state);
		};
		const restricted = (before, after, fields) => {
			const rest = (value) => Object.fromEntries(Object.entries(value).filter(([field]) => !fields.includes(field)));
			check(isDeepStrictEqual(rest(before), rest(after)));
		};
		switch (proposal.family) {
			case "orgplan": {
				allow(P.startup);
				check(isDeepStrictEqual(tx.read(P.startup, null), advanced(tx.at, choice === "reject" ? { held: "rejected" } : {})));
				check(isDeepStrictEqual(tx.read(P.proposalFile(proposal.id), null), choice === "revise" ? sendBack(proposal) : proposal));
				if (choice !== "accept") break;
				const changes = planChanges(proposal.plan, {
					registry: registryData(), policy: policyNow(), home, at: tx.at, cli, retire: proposal.planBy, catalog: catalogNow(),
				});
				check(isDeepStrictEqual(tx.structure, { stage: changes.stage, dirs: changes.dirs }));
				for (const [key, entry] of changes.writes) {
					permit.add(key);
					check(isDeepStrictEqual(tx.writes.get(key), entry));
				}
				for (const docket of pendingDockets(proposal.planBy)) {
					const file = P.docketFile(docket.id);
					allow(file);
					check(isDeepStrictEqual(tx.read(file, null), { ...docket, state: "failed" }));
				}
				break;
			}
			case "ask": {
				if (proposal.routeAsk) break;
				work(proposal.workId, workState);
				const item = itemOf(proposal.workId);
				const next = tx.read(P.workFile(item.id), null);
				check(next.answers.at(-1)?.proposalId === proposal.id && next.assignee === item.assignee);
				if (workState === "decide") restricted(item, next, ["answers", "rev", "updatedAt"]);
				if (workState === "done" && item.parent) allow(P.workFile(item.parent));
				break;
			}
			case "goal":
				if (choice === "accept") {
					const file = P.orgGoals(proposal.org);
					allow(file);
					const goals = readJson(file, []);
					check(isDeepStrictEqual(tx.read(file, []), args.verb === "goal.set" ? setGoal(goals, args.args.goal) : removeGoal(goals, args.args.id)));
				}
				break;
			case "budget":
				if (choice === "raise") {
					if (args.id === OVERALL_BUDGET_ID) {
						allow(P.policy);
						check(isDeepStrictEqual(tx.read(P.policy, {}), setAt(readJson(P.policy, {}), "budget.overallUsd", args.usd)));
						break;
					}
					allow(P.registry);
					const old = registryData();
					const next = tx.read(P.registry, null);
					const collection = old.personas.some(({ id }) => id === args.id) ? "personas" : "orgs";
					const before = old[collection].find(({ id }) => id === args.id);
					const after = next[collection].find(({ id }) => id === args.id);
					check(after?.budget.usd === args.usd);
					restricted(before, after, ["budget", "rev"]);
					check(isDeepStrictEqual({ ...next, rev: old.rev, [collection]: next[collection].map((row) => row.id === args.id ? before : row) }, old));
				}
				break;
			case "rework":
				work(args.workId, choice === "cancel" ? "cancelled" : choice === "again" ? itemOf(args.workId).hold.from : args.assignee ? "assigned" : "routed");
				break;
			case "stuck":
				if (choice === "cancel") work(args.workId, "cancelled");
				break;
			case "conflict":
				if (choice === "drop") {
					allow(P.calendar);
					check(isDeepStrictEqual(tx.read(P.calendar, null), removeItem(calendarNow(), args.id)));
				}
				break;
		}
		if (choice === "cancel" && args?.workId) {
			const parent = itemOf(args.workId)?.parent;
			if (parent) allow(P.workFile(parent));
		}
		check([...tx.writes.keys(), ...tx.removes].every((key) => permit.has(key)));
	}

	function acceptReject(acceptArgs, rejectArgs) {
		return [
			{ value: "accept", label: "승인", why: "제안대로 진행합니다", rec: true, args: acceptArgs },
			{ value: "reject", label: "거절", why: "지금 상태를 유지합니다", rec: false, args: rejectArgs },
		];
	}

	/** An approval stays undoable, so it needs the owner but no tap. */
	const approvalEffect = (kind) => ({ kind, reversible: "yes", withinGoal: true, withinBudget: true });

	function inGoal(item) {
		return Boolean(item.goalId) && goalsOf(item.org).some((goal) => goal.id === item.goalId && goal.state === "open");
	}

	/** The launch is carried out by settle() after the intent line names its session. */
	function launchIn(ctx, spec, personaId, target) {
		if (!isPlain(spec) || typeof spec.sessionId !== "string" || spec.sessionId === "") fail("bad_launch", "a launch names the session it starts");
		if (hasPendingStop(spec.sessionId)) fail("session_stop_pending", "the session has an unresolved stop decision");
		ctx.tx.launch = spec;
		// The launching command marks its own line, so a resume of an older session is told apart from it.
		ctx.tx.session = { sessionId: spec.sessionId, personaId, ...target, at: ctx.at, commandId: ctx.tx.command.commandId };
	}

	/** When the last child of a split item is closed the parent joins. */
	function joinIfLast(ctx, child) {
		if (!child.parent || !CLOSED_WORK.has(child.state)) return;
		const parent = ctx.tx.read(P.workFile(child.parent), null);
		if (!parent || parent.state !== "hold") return;
		const open = parent.children.filter((entry) => {
			const sibling = entry.id === child.id ? child : ctx.tx.read(P.workFile(entry.id), null);
			return !sibling || !CLOSED_WORK.has(sibling.state);
		});
		if (open.length === 0) ctx.tx.cascade("join", SYSTEM, "work.join", { workId: parent.id });
	}

	async function stopIfRunning(ctx, sessionId, runtime) {
		const answering = ctx.tx.atomicAnswer === true;
		if (sessionId && (answering || await launcher.isRunning(sessionId))) {
			ctx.tx.effects.push({ kind: !answering && runtime === "tab" ? "close" : "stop", sessionId });
		}
	}

	async function pullExport(org, policy) {
		const url = `${org.remote.base}/api/org/export?org=${encodeURIComponent(org.id)}`;
		let response;
		try {
			response = await fetch(url, { redirect: "manual", signal: AbortSignal.any([closing.signal, AbortSignal.timeout(PULL_MS)]) });
		} catch (error) {
			return { ok: false, code: "fetch_failed", message: error.message };
		}
		if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) return { ok: false, code: "redirect" };
		if (!response.ok) return { ok: false, code: "fetch_failed", message: `status ${response.status}` };
		let text;
		try {
			text = await readCapped(response, EXPORT_MAX_BYTES);
		} catch (error) {
			// the body stopped coming: the pull's deadline passed or the kernel closed
			return { ok: false, code: "fetch_failed", message: error.message };
		}
		if (text === null) return { ok: false, code: "too_large" };
		let value;
		try {
			value = JSON.parse(text);
		} catch (error) {
			return { ok: false, code: "bad_json", message: error.message };
		}
		const errors = validateImport(value, { allowTitles: policy.export.titles === true });
		if (errors.length > 0) return { ok: false, code: errors[0].code };
		return { ok: true, value };
	}

	function applyImport(ctx, orgId, value) {
		const org = regNow(ctx).orgs.find((entry) => entry.id === orgId);
		if (!org?.remote) fail("not_remote", `${orgId} is no remote organization`);
		const errors = validateImport(value, { allowTitles: ctx.policy.export.titles === true });
		if (errors.length > 0) fail(errors[0].code, `the export of ${orgId} is refused`);
		ctx.tx.put(P.calendar, importSlots(ctx.tx.read(P.calendar, { v: 1, items: [] }), orgId, toSlots(value, orgId)));
		ctx.tx.put(P.importFile(orgId), { at: ctx.at, attemptAt: ctx.at, export: value });
		return { org: orgId, slots: value.busy.length };
	}

	function improveSeams() {
		return {
			read: (key, fallback) => (key.endsWith(".json") ? readJson(abs(key), fallback) : readText(abs(key), fallback)),
			write: (key, value) => (key.endsWith(".json") ? writeJsonIfChanged(abs(key), value) : writeTextIfChanged(abs(key), value)),
			git,
		};
	}

	/** What an answered proposal does, by family (Contracts FAMILIES). */
	async function carryOut(ctx, proposal) {
		const { choice } = proposal.answers.at(-1);
		const option = answeredOption(proposal);
		const args = option?.args;
		const { tx } = ctx;
		switch (proposal.family) {
			case "orgplan": {
				const state = advanced(ctx.at, choice === "reject" ? { held: "rejected" } : {});
				tx.put(P.startup, state);
				if (choice === "accept") {
					const created = stagePlan(ctx, proposal.plan, proposal.planBy, `apply orgplan ${proposal.id}`);
					failDockets(tx, pendingDockets(proposal.planBy));
					return created;
				}
				if (choice === "revise") {
					tx.put(P.proposalFile(proposal.id), sendBack(proposal));
					const docketId = tx.makeId("k");
					tx.put(P.docketFile(docketId), {
						id: docketId, kind: "revise", org: "office", personaId: proposal.planBy,
						subject: { type: "proposal", id: proposal.id }, proposalId: proposal.id, workId: null,
						facts: { epoch: state.epoch, round: 1, revision: proposal.revisions.at(-1).n },
						attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: ctx.at, result: null,
					});
					tx.answerCheck.newRecords.add(rel(P.docketFile(docketId)));
					return { docketId };
				}
				const chief = ctx.registry.personas.find(({ kind }) => kind === "chief");
				const key = "startup-rejected";
				tx.put(P.reminderFile(key), {
					key, at: ctx.at, org: "office", from: { personaId: chief.id, name: chief.name },
					speakable: "조직안이 거절됐습니다. 다시 진행할 수 있습니다.",
					card: { title: "조직안 거절", lines: ["시작 대기"], href: "/org#startup" },
				});
				tx.answerCheck.newRecords.add(rel(P.reminderFile(key)));
				return;
			}
			case "ask": {
				if (proposal.routeAsk) return;
				const workId = option ? args.workId : proposal.subject.id;
				const item = need(tx.read(P.workFile(workId), null), `work item ${workId}`);
				const card = reportCard(proposal);
				if (!card.belongs) fail("bad_state");
				const last = proposal.answers.at(-1);
				const answers = [...item.answers, { proposalId: proposal.id, choice: last.choice, text: last.text, via: last.via, at: ctx.at }];
				tx.put(P.workFile(item.id), { ...item, answers, rev: item.rev + 1, updatedAt: ctx.at });
				const round = askRound(item.id, allProposals(), eventsOf(item.id)).map((entry) => (entry.id === proposal.id ? proposal : entry));
				if (round.some(isUnanswered)) return { workId, state: item.state };
				const mayClose = ctx.args.precondition?.reportCloses ?? card.closes;
				if (mayClose && (choice === "finish" || choice === "continue")) {
					tx.answerCheck.workState = choice === "finish" ? "done" : "assigned";
					const closer = roundClass(round) === "auto" ? SYSTEM : OWNER;
					tx.cascade("effect", closer, "work.decide", { workId, rework: choice === "continue" });
					return;
				}
				const closing = openIn(ctx, {
					family: "ask", org: item.org, workId,
					question: `${item.title}: 작업을 마칠까요, 계속할까요?`,
					options: [
						{ value: "finish", label: "완료", args: { workId } },
						{ value: "continue", label: "계속", args: { workId } },
					],
					effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
				});
				tx.answerCheck.newRecords.add(rel(P.proposalFile(closing.id)));
				return { workId, state: item.state };
			}
			case "goal":
				if (choice === "accept") {
					if (args?.verb !== "goal.set" && args?.verb !== "goal.remove") fail("bad_choice");
					tx.cascade("effect", OWNER, args.verb, args.args);
				}
				return;
			case "budget":
				if (choice === "raise") tx.cascade("effect", OWNER, "budget.set", args);
				return;
			case "rework":
				if (choice === "again" || choice === "reroute") tx.cascade(choice === "again" ? "effect" : "resume", SYSTEM, "work.resume", { workId: args.workId });
				if (choice === "reroute") tx.cascade("effect", SYSTEM, "work.reassign", args);
				if (choice === "cancel") tx.cascade("effect", OWNER, "work.cancel", args);
				return;
			case "stuck":
				if (!canChangeRetryBarrier(args, args.workId ? eventsOf(args.workId) : [], allDockets(), allProposals())) fail("no_change");
				if (choice === "cancel") {
					tx.cascade("effect", OWNER, "work.cancel", { workId: args.workId });
					return;
				}
				if (choice === "again") {
					const items = allItems();
					const dockets = allDockets();
					const registry = regNow(ctx);
					const actions = planDispatch({
						items, dockets, registry, events: allEvents(),
						proposals: allProposals().map((record) => record.id === proposal.id ? proposal : record),
						usage: usageFor(registry, ctx.policy, ctx.at), policy: ctx.policy, nowMs: ctx.at,
						uuid: crypto.randomUUID, memoryExists, running: await runningSet(items, dockets),
					});
					const docket = actions.find(({ docket }) => docket?.kind === args.kind &&
						docket.subject.type === args.subject.type && docket.subject.id === args.subject.id)?.docket;
					if (!docket) fail("bad_state", "the retry target is no longer eligible");
					tx.put(P.docketFile(docket.id), docket);
					tx.answerCheck.newRecords.add(rel(P.docketFile(docket.id)));
				}
				return { subject: args.subject, kind: args.kind, dockets: args.dockets };
			case "conflict":
				if (choice === "drop") tx.cascade("effect", OWNER, "calendar.remove", args);
				return;
			default:
				return;
		}
	}

	// --- verbs ---------------------------------------------------------------

	const workVerb = (verb) => (ctx) => workResult(applyItem(ctx, need(ctx.item, "work item"), verb, ctx.args));

	const draftNeeded = (ctx) => {
		const draft = need(draftOf(ctx.args.draftId), "draft");
		if (draft.state !== "draft") fail("bad_state", `${draft.id} is ${draft.state}`);
		return draft;
	};

	const proposalVerb = (change) => (ctx) => {
		const proposal = need(ctx.proposal, "proposal");
		const next = change(proposal, ctx);
		ctx.tx.put(P.proposalFile(proposal.id), next);
		return { proposalId: proposal.id, state: next.state };
	};

	const docketVerb = (change) => (ctx) => {
		const docket = need(ctx.docket, "docket");
		const next = { ...docket, ...change(docket, ctx) };
		ctx.tx.put(P.docketFile(docket.id), next);
		return { docketId: docket.id, state: next.state };
	};

	function answeredTelemetry(ctx, proposal, choice) {
		const shownAt = firstShown(proposal);
		ctx.tx.telemetry.push({
			event: "proposal.answered",
			reason: optionsOf(proposal).some((option) => option.value === choice) ? "accept" : "rework",
			measures: { waitedMs: shownAt === null ? 0 : ctx.at - shownAt },
		});
	}

	function stageHire(ctx, persona) {
		const file = path.join(persona.home, "AGENTS.md");
		const stage = path.join(path.dirname(persona.home), `.${persona.id}-hire`);
		requireAbsent(stage);
		ctx.tx.hireHome = { target: rel(persona.home), stage: rel(stage) };
		const org = ctx.registry.orgs.find(({ id }) => id === persona.org);
		ctx.tx.putText(file, renderPersona(persona, org, { cli }));
		ctx.tx.definitions(`hire ${persona.id}`, ["registry.json", rel(file)], false);
		return { personaId: persona.id };
	}

	function launched(ctx, kind, proposalId = null) {
		return allDockets().find((d) => d.personaId === ctx.actor.personaId && d.state === "launched" &&
			d.kind === kind && (d.proposalId ?? null) === proposalId) ?? fail("bad_state");
	}

	/** Every attempt of the session left its exit receipt and nothing of it runs. */
	async function provenEnded(sessionId, proof = launcher.sessionEvidence?.(sessionId)) {
		return Boolean(proof?.attempts?.length) && proof.attempts.every(({ terminal }) => terminal === true) &&
			!await (isRunning ?? launcher.isRunning)(sessionId);
	}

	async function unprovenSessions(id, assigned) {
		const sessions = new Set([
			...sessionList().filter(({ personaId }) => personaId === id).map(({ sessionId }) => sessionId),
			...assigned.map(({ sessionId }) => sessionId),
			...allDockets().filter(({ personaId }) => personaId === id).map(({ sessionId }) => sessionId),
		].filter(Boolean));
		const sessionIds = [];
		for (const sessionId of [...sessions].sort()) if (!await provenEnded(sessionId)) sessionIds.push(sessionId);
		return sessionIds;
	}

	/**
	 * The launched inquiries whose session ran and ended without an answer: the owner waits on them, so dispatch
	 * does not leave them for the acknowledgement time. A sink records a launch that never ran, so it proves no end.
	 */
	async function endedInquiries(dockets) {
		const ended = new Set();
		for (const { kind, state, sessionId } of dockets) {
			if (kind !== "inquiry" || state !== "launched" || !sessionId) continue;
			const proof = launcher.sessionEvidence?.(sessionId);
			if (proof?.exit?.error !== "launch_sink" && await provenEnded(sessionId, proof)) ended.add(sessionId);
		}
		return ended;
	}

	function inquiryVerb(ctx) {
		const { verb } = ctx.tx.command;
		const { next, result } = changeInquiry(verb, ctx.docket, ctx);
		if (next !== ctx.docket) ctx.tx.put(P.docketFile(next.id), next);
		return result;
	}

	const HANDLERS = {
		"team.add"(ctx) {
			const { name, finalGoals, budget, head } = ctx.args;
			if (!isPlain(head)) fail("no_head");
			const orgId = ctx.args.id ?? ctx.tx.makeId("team");
			const headId = head.id ?? ctx.tx.makeId("person");
			const team = { id: orgId, name, finalGoals, budget: budget ?? ctx.policy.budget.seeds.org,
				head: { ...head, id: headId }, roles: [], goals: [] };
			stagePlan(ctx, { teams: [team] }, null, `add team ${orgId}`);
			return { orgId, headId };
		},
		"team.rename"(ctx) {
			const org = registryOf(ctx).renameTeam(ctx.args.org, ctx.args.name);
			ctx.tx.definitions(`rename team ${org.id}`, ["registry.json"]);
			return { orgId: org.id };
		},
		async "team.remove"(ctx) {
			const org = ctx.registry.orgs.find(({ id }) => id === ctx.args.org);
			if (!org) fail("unknown_org");
			if (org.remote) fail("remote_org");
			const items = allItems();
			const workIds = items.filter((item) => item.org === org.id && !CLOSED_WORK.has(item.state)).map(({ id }) => id);
			const personaIds = ctx.registry.personas.filter((p) => p.org === org.id && p.kind === "role" && p.state === "active").map(({ id }) => id).sort();
			const proposalIds = allProposals().filter((p) => p.org === org.id && isUnanswered(p)).map(({ id }) => id);
			const sessionIds = await unprovenSessions(org.headId, items.filter((item) => item.assignee === org.headId));
			if (workIds.length || personaIds.length || proposalIds.length || sessionIds.length) {
				throw new OrgError("busy", "team is busy", { workIds, personaIds, proposalIds, sessionIds });
			}
			registryOf(ctx).removeTeam(org.id);
			// Without a local team the start-up runs again: as a new epoch, so its rounds and its notice start over.
			const startup = readJson(P.startup, null);
			if (startup && !ctx.registry.orgs.some(({ id, remote }) => remote == null && id !== org.id)) {
				ctx.tx.put(P.startup, { ...startup, epoch: startup.epoch + 1, since: ctx.at, held: null });
			}
			failDockets(ctx.tx, allDockets().filter((d) => d.org === org.id && d.state === "queued"));
			ctx.tx.definitions(`remove team ${org.id}`, ["registry.json"], false);
			return { orgId: org.id, headId: org.headId };
		},
		"survey.report"(ctx) {
			const { report } = ctx.args;
			const [error] = validateReport(report);
			if (error) fail(error.code, `${error.path}: ${error.code}`);
			const docket = launched(ctx, "survey");
			const id = ctx.tx.makeId("s");
			ctx.tx.put(P.surveyFile(id), { v: 1, id, at: ctx.at, by: ctx.actor.personaId, docketId: docket.id, epoch: docket.facts.epoch, report });
			ctx.tx.definitions(`survey ${id}`, [rel(P.surveyFile(id))], false);
			return { surveyId: id };
		},
		"consultant.hire"(ctx) {
			if (ctx.registry.personas.some((p) => p.kind === "consultant" && p.state === "active")) fail("consultant_exists");
			if (ctx.actor.kind === "chief") {
				const docket = launched(ctx, "survey");
				if (ctx.registry.orgs.some(({ remote }) => remote == null)) fail("bad_state");
				if (!listJson(P.surveys).some(({ docketId }) => docketId === docket.id)) fail("no_survey");
				ctx.tx.put(P.docketFile(docket.id), { ...docket, state: "done" });
			}
			const model = ctx.policy.improve.models.decide[0];
			if (typeof model !== "string") fail("bad_model");
			const persona = registryOf(ctx).hireConsultant({ ...ctx.args, id: ctx.tx.makeId("person"), model });
			ctx.tx.put(P.startup, advanced(ctx.at, { held: null }));
			return stageHire(ctx, persona);
		},
		"plan.propose"(ctx) {
			requirePlan(ctx, ctx.args.plan);
			const by = ctx.actor.personaId;
			const pending = allProposals().find((p) => p.family === "orgplan" && (isUnanswered(p) || p.state === "revising"));
			// A successful proposal closes its docket; a second filing still names the open-card conflict.
			if (pending && (pending.state !== "revising" || pending.planBy !== by)) fail("plan_open");
			const docket = pending ? launched(ctx, "revise", pending.id) : launched(ctx, "consult");
			const plan = normalizePlan(ctx.args.plan, { seeds: ctx.policy.budget.seeds });
			const input = { plan, digest: planDigest(plan), ...planWording(plan) };
			const proposal = pending ? nextPlanRevision(pending, input)
				: openOrgplan({ ...input, by, surveyId: latestSurvey()?.id }, { now: ctx.at, makeId: ctx.tx.makeId, policy: ctx.policy });
			ctx.tx.put(P.proposalFile(proposal.id), proposal);
			ctx.tx.put(P.docketFile(docket.id), { ...docket, state: "done" });
			ctx.tx.put(P.startup, advanced(ctx.at));
			ctx.tx.meta.proposalId = proposal.id;
			return { proposalId: proposal.id, revision: proposal.revisions.at(-1).n };
		},
		"startup.resume"(ctx) {
			const state = advanced(ctx.at);
			if (!state.held) fail("bad_state");
			const epoch = state.epoch + 1;
			ctx.tx.put(P.startup, { ...state, epoch, held: null });
			const reminder = P.reminderFile("startup-rejected");
			if (fs.existsSync(reminder)) ctx.tx.remove(reminder);
			return { epoch };
		},
		"persona.hire"(ctx) {
			return stageHire(ctx, registryOf(ctx).hire({ ...ctx.args, id: ctx.tx.makeId("person") }));
		},
		async "persona.fire"(ctx) {
			const persona = registryOf(ctx).fire(ctx.args.personaId);
			const items = allItems().filter(({ assignee }) => assignee === persona.id);
			const workIds = items.filter(({ state }) => !CLOSED_WORK.has(state)).map(({ id }) => id).sort();
			const sessionIds = await unprovenSessions(persona.id, items);
			if (workIds.length || sessionIds.length) {
				throw new OrgError("busy", "finish assigned work and let all sessions exit before firing", { workIds, sessionIds });
			}
			if (persona.kind === "consultant") {
				failDockets(ctx.tx, pendingDockets(persona.id));
				for (const p of allProposals()) {
					if (p.family === "orgplan" && p.planBy === persona.id && p.state === "revising") {
						ctx.tx.put(P.proposalFile(p.id), { ...p, state: "open", cardEpoch: (p.cardEpoch ?? 0) + 1 });
					}
				}
			}
			ctx.tx.definitions(`fire ${persona.id}`, ["registry.json"], false);
			return { personaId: persona.id };
		},
		"registry.addRemote"(ctx) {
			const org = registryOf(ctx).addRemote(ctx.args);
			ctx.tx.definitions(`add remote ${org.id}`, ["registry.json"]);
			return { orgId: org.id };
		},
		"registry.rename"(ctx) {
			const persona = registryOf(ctx).rename(ctx.args.personaId, ctx.args.name);
			ctx.tx.definitions(`rename ${persona.id}`, ["registry.json"]);
			return { personaId: persona.id };
		},
		"registry.update"(ctx) {
			const persona = registryOf(ctx).update(ctx.args.personaId, ctx.args.patch);
			ctx.tx.definitions(`update ${persona.id}`, ["registry.json"]);
			return { personaId: persona.id, rev: persona.rev };
		},
		"persona.skills"(ctx) {
			const { add, remove, preset } = ctx.args;
			const change = [add, remove, preset].filter((value) => value !== undefined);
			const personaId = ctx.args.personaId ?? ctx.actor.personaId;
			if (change.length !== 1 || typeof change[0] !== "string" || typeof personaId !== "string") {
				fail("bad_args", "name a persona and exactly one of add, remove or preset");
			}
			const persona = ctx.registry.personas.find(({ id }) => id === personaId);
			if (!persona || persona.state === "retired") fail("unknown_persona", `persona ${personaId} is not on the roster`);
			const catalog = catalogNow();
			const current = skillsOf(persona);
			let next;
			if (preset !== undefined) next = presetOf(catalog, preset)?.skills ?? fail("bad_preset", `preset ${preset} is unknown`);
			else if (add !== undefined) {
				if (!skillOf(catalog, add)) fail("bad_skill", `skill ${add} is not in the catalog`);
				next = current.includes(add) ? current : [...current, add];
			} else next = current.filter((name) => name !== remove);
			if (isDeepStrictEqual(next, current)) return { personaId, skills: current, unchanged: true };
			const changed = registryOf(ctx).setSkills(personaId, next);
			ctx.tx.definitions(`skills ${personaId}`, ["registry.json"]);
			return { personaId, skills: changed.skills };
		},
		"work.draft"(ctx) {
			const draft = createDraft(ctx.args, { now: ctx.at, makeId: ctx.tx.makeId, registry: ctx.registry });
			ctx.tx.put(P.draftFile(draft.id), draft);
			return { draft };
		},
		"work.revise"(ctx) {
			const draft = reviseDraft(draftNeeded(ctx), ctx.args.patch, { registry: ctx.registry });
			ctx.tx.put(P.draftFile(draft.id), draft);
			ctx.tx.telemetry.push({ event: "intake.revised" });
			return { draft };
		},
		"work.confirm"(ctx) {
			const { args } = ctx;
			if (args.via !== "screen" || args.tap !== true) fail("needs_tap");
			const draft = draftNeeded(ctx);
			if (args.revision !== draft.revision) fail("stale_revision", `${draft.id} was revised`);
			const confirmed = confirmDraft(draft, args);
			if (!confirmed.ok) fail(confirmed.code, `the draft is not confirmed: ${confirmed.code}`);
			if (confirmed.work && ctx.registry.personas.some(({ id, kind }) => kind === "chief" && id === confirmed.work.to.personaId)) {
				fail(CHIEF_ORDER_CODE, "choose a team or leader before confirming");
			}
			const sessionPersona = confirmed.message ? personaForSession(confirmed.message.session, ctx.registry) : null;
			if ((sessionPersona?.kind === "consultant" && sessionPersona.state === "active") ||
				(confirmed.work && ctx.registry.personas.some(({ id, kind }) => kind === "consultant" && id === confirmed.work.to.personaId))) {
				fail(CONSULTANT_ORDER_CODE, "choose a team or leader before confirming");
			}
			const fired = confirmed.message
				? sessionPersona?.state === "retired"
				: ctx.registry.personas.some(({ id, state }) => state === "retired" && (id === draft.requested || id === draft.to.personaId));
			if (fired) fail("persona_fired", "choose a new recipient before confirming");
			ctx.tx.telemetry.push({ event: "intake.confirmed" });
			if (confirmed.message) {
				ctx.tx.put(P.draftFile(draft.id), { ...draft, state: "confirmed" });
				return { draftId: draft.id, message: confirmed.message };
			}
			const { to, ...work } = confirmed.work;
			const created = createItem({ ...work, org: to.org, from: "owner" }, { now: ctx.at, makeId: ctx.tx.makeId });
			ctx.tx.event(created.id, "created", { draftId: draft.id });
			const item = applyItem(ctx, created, "confirm", {});
			ctx.tx.put(P.draftFile(draft.id), { ...draft, state: "confirmed", workId: item.id });
			ctx.tx.meta = { ...ctx.tx.meta, org: item.org, workId: item.id };
			return { draftId: draft.id, workId: item.id };
		},
		async "work.cancel"(ctx) {
			if (ctx.args.draftId !== undefined) {
				const draft = cancelDraft(draftNeeded(ctx));
				ctx.tx.put(P.draftFile(draft.id), draft);
				return { draftId: draft.id, state: draft.state };
			}
			const before = need(ctx.item, "work item");
			const item = applyItem(ctx, before, "cancel", ctx.args);
			const persona = ctx.registry.personas.find((entry) => entry.id === before.assignee);
			await stopIfRunning(ctx, before.sessionId, persona?.runtime === "tab" ? "tab" : "headless");
			joinIfLast(ctx, item);
			return workResult(item);
		},
		"work.route": workVerb("route"),
		"work.deliver"(ctx) {
			const { resume, launch } = ctx.args;
			const sessionId = launch?.sessionId ?? ctx.args.sessionId;
			const item = applyItem(ctx, need(ctx.item, "work item"), "deliver", { sessionId, resume });
			if (launch !== undefined) launchIn(ctx, launch, item.assignee, { workId: item.id });
			return workResult(item);
		},
		"work.remind": workVerb("remind"),
		"work.overdue": workVerb("overdue"),
		"work.reassign": workVerb("reassign"),
		"work.assign"(ctx) {
			const item = need(ctx.item, "work item");
			const { goalId } = ctx.args;
			if (goalId !== undefined && !goalsOf(item.org).some((goal) => goal.id === goalId)) fail("unknown_goal", `${goalId} is no goal of ${item.org}`);
			return workResult(applyItem(ctx, item, "assign", ctx.args));
		},
		"work.ack": workVerb("ack"),
		"work.progress": workVerb("progress"),
		"work.coord": workVerb("coord"),
		"work.report"(ctx) {
			const asks = ctx.args.report?.asks;
			if (Array.isArray(asks)) for (const ask of asks) {
				validateOptions(ask?.options);
				if (ask?.options?.some((option) => !REPORT_CHOICES.includes(option.value) || Object.hasOwn(option, "next") || Object.hasOwn(option, "args"))) fail("bad_options");
			}
			return workVerb("report")(ctx);
		},
		"work.note": workVerb("note"),
		"work.demand": workVerb("demand"),
		"work.heard": workVerb("heard"),
		"work.hold": workVerb("hold"),
		"work.resume": workVerb("resume"),
		"work.split"(ctx) {
			const item = applyItem(ctx, need(ctx.item, "work item"), "split", ctx.args);
			return { ...workResult(item), children: item.children.map((child) => child.id) };
		},
		"work.join"(ctx) {
			const children = (parent) => parent.children.map((entry) => ctx.tx.read(P.workFile(entry.id), null)).filter(Boolean);
			return workResult(applyItem(ctx, need(ctx.item, "work item"), "join", ctx.args, ctx.actor, { children }));
		},
		"work.check"(ctx) {
			const before = need(ctx.item, "work item");
			let item = applyItem(ctx, before, "check", ctx.args);
			if (ctx.args.accept === true) {
				(item.report.asks ?? []).forEach((ask, index) => {
					ctx.tx.cascade(`ask-${index}`, SYSTEM, "proposal.open", {
						family: "ask",
						org: item.org,
						workId: item.id,
						question: ask.question,
						text: ask.question,
						speakable: ask.question,
						options: ask.options?.map((option) => ({ ...option, args: { workId: item.id } })),
						effect: { kind: ask.effectKind ?? "plain", reversible: ask.reversible ?? "yes", withinGoal: inGoal(item), withinBudget: true },
					});
				});
				joinIfLast(ctx, item);
				return workResult(item);
			}
			const rounds = reworkRounds([...eventsOf(item.id), ...ctx.tx.events.filter((event) => event.workId === item.id)]);
			if (rounds > ctx.policy.audit.reworkRounds) {
				item = applyItem(ctx, item, "hold", { reason: "rework" }, SYSTEM);
				const question = `${item.title}: ${rounds}번 돌려보냈습니다. 다시 맡길까요, 다른 담당자를 찾을까요, 취소할까요?`;
				openIn(ctx, {
					family: "rework",
					org: item.org,
					workId: item.id,
					question,
					text: question,
					speakable: question,
					options: [
						{ value: "again", label: "다시 맡기기", why: "횟수를 처음부터 다시 셉니다", rec: true, args: { workId: item.id } },
						{ value: "reroute", label: "다른 담당자", why: "리더이 다시 배정합니다", rec: false, args: { workId: item.id, assignee: null } },
						{ value: "cancel", label: "취소", why: "지시를 닫습니다", rec: false, args: { workId: item.id } },
					],
					effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
				});
			}
			return workResult(item);
		},
		"work.decide"(ctx) {
			const before = need(ctx.item, "work item");
			const round = askRound(before.id, allProposals(), eventsOf(before.id));
			if (!ctx.tx.atomicAnswer && round.some((proposal) => proposal.asked === "owner" && isUnanswered(proposal))) fail("needs_tap");
			const item = applyItem(ctx, before, "decide", { rework: ctx.args.rework === true }, ctx.actor, { mayProxy: roundClass(round) === "auto" });
			ctx.tx.events.find((event) => event.type === "decided").data.proposalIds = round.map((proposal) => proposal.id);
			joinIfLast(ctx, item);
			return workResult(item);
		},
		async "work.open"(ctx) {
			const item = need(ctx.item, "work item");
			if (paused()) fail("paused", "the organization is paused");
			if (!item.sessionId || !item.assignee) fail("bad_state", `${item.id} has no session to open`);
			const registry = ctx.registry;
			const persona = need(registry.personas.find((entry) => entry.id === item.assignee), "assignee");
			if (persona.state === "retired" || personaForSession(item.sessionId, registry)?.state === "retired") {
				fail("persona_fired", "a fired persona's session cannot be reopened");
			}
			const spec = {
				runtime: "tab",
				cwd: persona.home,
				sessionId: item.sessionId,
				resume: true,
				model: persona.model,
				thinking: persona.thinking,
				name: `${persona.name} ${item.title.slice(0, 24)}`,
				message: `org-order ${item.id}`,
			};
			launchIn(ctx, spec, persona.id, { workId: item.id });
			if (await launcher.isRunning(item.sessionId)) fail("running", `${item.sessionId} is running`);
			return { workId: item.id };
		},
		"reminder.heard"(ctx) {
			const key = ctx.args.key;
			if (typeof key !== "string" || !REMINDER_KEY.test(key) || !fs.existsSync(P.reminderFile(key))) fail("not_found", `reminder ${key} not found`);
			ctx.tx.remove(P.reminderFile(key));
			return { key };
		},

		"proposal.open"(ctx) {
			if (Object.hasOwn(ctx.args, "supersedes")) fail("bad_proposal", "a proposal cannot replace an existing card");
			const { family, org, workId, subject, question, text, speakable: spoken, options, effect } = ctx.args;
			if (ctx.item && ctx.item.org !== org) fail("forbidden", `${workId} belongs to ${ctx.item.org}`);
			const proposal = ctx.actor.kind === "system" && family === "ask" && ctx.args.routeAsk === true
				? askForRoute(ctx, ctx.item, question)
				: openIn(ctx, { family, org, workId, subject, question, text, speakable: spoken, options, effect });
			ctx.tx.meta = { ...ctx.tx.meta, proposalId: proposal.id };
			return { proposalId: proposal.id, class: proposal.class, asked: proposal.asked };
		},
		"proposal.revise": proposalVerb((proposal, ctx) => addRevision(proposal, ctx.args, ctx.actor)),
		"proposal.shown": proposalVerb((proposal, ctx) => {
			const at = ctx.args.at ?? ctx.at;
			const form = ctx.args.form ?? proposal.revisions.at(-1).form;
			// A showing that names no next time (the live page's) gets the one the sweep gives its own showings.
			const { minGapMin, vetoMin, quiet } = ctx.policy.nudge;
			const gap = form === "default-veto" && proposal.asked === "chief" ? Math.max(minGapMin, vetoMin) : minGapMin;
			const nextAt = ctx.args.nextAt ?? nextNudgeAt({ nowMs: at, lastNudgeAt: at, minGapMin: gap, quiet, tzOffsetMin: tzOffsetMin(ctx.policy.tz), routine: routineNow() });
			return markShown(proposal, { at, via: ctx.args.via, nextAt, form });
		}),
		"proposal.reopen": proposalVerb((proposal, ctx) => reopenDue(proposal, ctx.at)),
		"proposal.escalate": proposalVerb((proposal) => escalate(proposal)),
		"proposal.signal": proposalVerb((proposal, ctx) => addSignal(proposal, isPlain(ctx.args.signal) ? ctx.args.signal : { kind: ctx.args.signal, value: true })),
		"proposal.later": proposalVerb((proposal, ctx) => {
			const when = typeof ctx.args.when === "string" ? Date.parse(ctx.args.when) : ctx.args.when;
			if (when !== undefined && when !== null && !Number.isFinite(when)) fail("bad_time", "when is not a time");
			return later(proposal, { when: when ?? undefined }, { nowMs: ctx.at, policy: ctx.policy });
		}),
		async "proposal.answer"(ctx) {
			const { args, actor } = ctx;
			if (!ctx.proposal && args.precondition) fail("stale_card", `decision target proposal ${args.proposalId} disappeared`);
			const proposal = need(ctx.proposal, "proposal");
			ctx.tx.atomicAnswer = true;
			let via = args.via;
			let afterReport = null;
			if (actor.kind === "chief") {
				const item = itemOf(proposal.workId);
				const usage = usageFor(ctx.registry, ctx.policy, ctx.at);
				const decision = proxyDecision({ item, proposal, choice: args.choice, reason: args.reason, registry: ctx.registry, usage }, ctx.policy);
				if (!decision.ok) fail(decision.code, "the chief may not answer this proposal");
				via = "proxy";
				afterReport = decision.afterReport;
			} else if (actor.kind === "system") {
				via = "default";
			} else if (via === "proxy" || via === "default") {
				fail("forbidden", `the owner does not answer by ${via}`);
			}
			if (actor.kind === "owner") {
				if (via !== "screen" || args.tap !== true) fail("needs_tap");
				checkCardDependencies(proposal, optionsOf(proposal).find(({ value }) => value === args.choice), args.precondition, ctx.tx);
				if (proposal.state !== "open") fail("bad_state");
				if (args.revision !== proposal.revisions.at(-1)?.n || (args.cardEpoch ?? 0) !== (proposal.cardEpoch ?? 0)) fail("stale_revision", `${proposal.id} changed since the card was shown`);
			}
			validateDecision(proposal);
			const answered = answer(proposal, { choice: args.choice, text: args.text, via, tap: args.tap === true }, { now: ctx.at, policy: ctx.policy });
			if (!answered.ok) fail(answered.code);
			const next = answered.proposal;
			const option = answeredOption(next);
			checkDecisionTarget(ctx, proposal, option);
			ctx.tx.answerCheck = { proposal: next, option, workState: "decide", newRecords: new Set() };
			ctx.tx.put(P.proposalFile(proposal.id), next);
			if (afterReport) {
				const { id: key, org, from, speakable: spoken, card } = afterReport;
				ctx.tx.put(P.reminderFile(key), { key, at: ctx.at, org, from, speakable: spoken, card });
				ctx.tx.answerCheck.newRecords.add(rel(P.reminderFile(key)));
			}
			const chosen = next.answers.at(-1).choice;
			answeredTelemetry(ctx, proposal, chosen);
			const appliedEffect = await carryOut(ctx, next);
			return { proposalId: proposal.id, state: ctx.tx.read(P.proposalFile(proposal.id), null).state, choice: chosen,
				...(appliedEffect ? { effect: appliedEffect } : {}) };
		},

		"topic.move"(ctx) {
			const { via, ...move } = ctx.args;
			const opens = move.move === "open" || move.move === "branch";
			const event = applyMove(topicEvents(), { ...move, id: move.id ?? (opens ? ctx.tx.makeId("t") : undefined), at: ctx.at, by: "owner", src: { channel: via ?? null, ref: null } });
			ctx.tx.appends.push({ file: rel(P.topicsEvents), record: event, key: "seq" });
			ctx.tx.telemetry.push({ event: `topic.${event.move}`, topicId: event.id });
			return { topicId: event.id };
		},

		"goal.set"(ctx) {
			return goalChange(ctx, "goal.set", (goals) => setGoal(goals, ctx.args.goal), ctx.args.goal?.id);
		},
		"goal.remove"(ctx) {
			return goalChange(ctx, "goal.remove", (goals) => removeGoal(goals, ctx.args.id), ctx.args.id);
		},

		"owner.learn"({ args, at, tx }) {
			if (Object.keys(args).some((key) => !PROFILE_LISTS.includes(key))) fail("bad_profile");
			const fresh = { v: 1, preferences: args.preferences ?? [], corrections: args.corrections ?? [], updatedAt: at };
			const [error] = validateProfile(fresh);
			if (error) fail(error.code, error.path);
			if (fresh.preferences.length + fresh.corrections.length > PROFILE_LIMITS.items) fail("bad_profile");
			const old = storedProfile(tx) ?? { v: 1, preferences: [], corrections: [], forgotten: [], updatedAt: 0 };
			const skipped = [];
			for (const list of PROFILE_LISTS) {
				fresh[list] = fresh[list].flatMap((item) => {
					const text = profileText(item.text);
					// Only the newest references of a filing are kept, so one that was cut off never counts as new again.
					const evidence = [...new Set(item.evidence)].slice(-PROFILE_LIMITS.evidencePerItem);
					if (text.length > PROFILE_LIMITS.text || text.includes("://")) fail("bad_text");
					if (item.evidence.some((ref) => !ref.trim() || ref.length > PROFILE_LIMITS.evidence || ref.includes("://"))) fail("no_evidence");
					if (old.forgotten?.some((gone) => gone.list === list && profileKey(gone.text) === profileKey(text))) {
						skipped.push(text);
						return [];
					}
					return [{ text, evidence }];
				});
			}
			const merged = mergeProfile(old, fresh);
			let added = 0;
			for (const list of PROFILE_LISTS) {
				if (merged[list].length > PROFILE_LIMITS.perList) fail("profile_full");
				added += merged[list].length - old[list].length;
				for (const item of merged[list]) {
					if (item.evidence.length > PROFILE_LIMITS.evidencePerItem) item.evidence = item.evidence.slice(-PROFILE_LIMITS.evidencePerItem);
				}
			}
			if (isDeepStrictEqual(merged, old)) return { changed: false, added: 0, skipped };
			tx.put(P.profile, merged);
			tx.definitions("owner profile", [rel(P.profile)]);
			return { changed: true, added, skipped };
		},
		"owner.forget"({ args, at, tx }) {
			const { list, text } = args;
			if (!PROFILE_LISTS.includes(list)) fail("bad_profile");
			const old = storedProfile(tx);
			const key = typeof text === "string" ? profileKey(text) : null;
			const gone = old?.[list].find((item) => profileKey(item.text) === key);
			if (!gone) fail("not_found");
			const forgotten = [...(old.forgotten ?? []), { list, text: gone.text, at }].slice(-PROFILE_LIMITS.forgotten);
			tx.put(P.profile, { ...old, [list]: old[list].filter((item) => profileKey(item.text) !== key), forgotten, updatedAt: at });
			tx.definitions("owner profile", [rel(P.profile)]);
			return { removed: true };
		},
		"week.place"(ctx) {
			const { args, at, policy, registry, tx } = ctx;
			const week = weekOf(at, policy.tz);
			if (args.week !== week.key) fail("bad_week");
			// The chief files a week only through its launched weekplan docket, from the session launched for it: a session
			// whose docket was ended cannot file, also not through a docket launched later.
			const docket = ctx.actor.kind === "chief" ? allDockets().find((d) => d.personaId === ctx.actor.personaId && d.state === "launched"
				&& d.kind === "weekplan" && d.sessionId === ctx.sessionId) ?? fail("bad_state") : null;
			const calendar = tx.read(P.calendar, { v: 1, items: [] });
			const goals = ownerGoals(registry, goalsByOrg(registry), policy.tz);
			const routine = routineNow();
			const limits = policy.owner;
			const busy = busyOf(calendar, week);
			const kept = keptOf(calendar, week, at);
			const placements = Array.isArray(args.placements) ? args.placements.map((p) => isPlain(p)
				? { org: p.org, goalId: p.goalId, start: instant(p.start), end: instant(p.end) } : p) : args.placements;
			const [error] = checkPlacements({ placements, kept, goals, routine, busy, week, nowMs: at, tz: policy.tz, limits });
			if (error) throw new OrgError(error.code, `placement ${error.index}`, { index: error.index });

			const cutoff = at - 14 * 1440 * MINUTE_MS;
			let next = { ...calendar, items: calendar.items.filter((item) => item.source !== "chief"
				|| (instant(item.end) >= cutoff && (item.week !== week.key || instant(item.start) < at))) };
			for (const item of placementItems({ placements, goals, week })) next = putItem(next, item);
			tx.put(P.calendar, next);
			tx.put(P.weekplan, {
				v: 1, week: week.key, inputs: planInputs({ week, goals, busy, routine, limits }),
				filedAt: at, by: docket?.personaId ?? "system", docketId: docket?.id ?? null,
			});
			if (docket) tx.put(P.docketFile(docket.id), { ...docket, state: "done", result: "week.place" });
			return {
				week: week.key, placements: placements.length,
				minutes: placements.reduce((sum, p) => sum + (p.end - p.start) / MINUTE_MS, 0),
				unplaced: remainderOf({ placements: [...kept, ...placements], goals, routine, limits }),
			};
		},
		"calendar.put"(ctx) {
			const item = { ...ctx.args.item, source: ctx.actor.kind === "owner" ? "owner" : "head" };
			ctx.tx.put(P.calendar, putItem(ctx.tx.read(P.calendar, { v: 1, items: [] }), item));
			return { id: item.id };
		},
		"calendar.remove"(ctx) {
			const calendar = ctx.tx.read(P.calendar, { v: 1, items: [] });
			const removed = calendar.items.find(({ id }) => id === ctx.args.id);
			if (ctx.tx.atomicAnswer && !removed) fail("not_found");
			ctx.tx.put(P.calendar, removeItem(calendar, ctx.args.id));
			return { id: removed?.id ?? ctx.args.id };
		},
		"calendar.import"(ctx) {
			return applyImport(ctx, ctx.args.org, ctx.args.export);
		},
		async "calendar.sync"(ctx) {
			const org = ctx.registry.orgs.find((entry) => entry.id === ctx.args.org);
			if (!org?.remote) fail("not_remote", `${ctx.args.org} is no remote organization`);
			const pulled = await pullExport(org, ctx.policy);
			if (!pulled.ok) fail(pulled.code, `the export of ${org.id} could not be pulled`);
			return applyImport(ctx, org.id, pulled.value);
		},

		"budget.set"(ctx) {
			const { id, usd } = ctx.args;
			if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) fail("bad_budget", "usd must be a number of at least 0");
			if (id === OVERALL_BUDGET_ID) {
				if (ctx.actor.kind !== "owner") fail("forbidden", "only the owner can set the overall cap");
				if (ctx.tx.atomicAnswer && ctx.policy.budget.overallUsd === usd) fail("no_change");
				ctx.tx.put(P.policy, setAt(ctx.tx.read(P.policy, {}), "budget.overallUsd", usd));
				ctx.tx.definitions(`budget overall ${usd}`, ["policy.json"], false);
				return { id, usd };
			}
			const budget = { period: "week", usd };
			const before = ctx.registry.personas.find((persona) => persona.id === id) ?? ctx.registry.orgs.find((org) => org.id === id);
			if (ctx.tx.atomicAnswer && isDeepStrictEqual(before?.budget, budget)) fail("no_change");
			const updated = ctx.registry.personas.some((persona) => persona.id === id)
				? registryOf(ctx).update(id, { budget })
				: registryOf(ctx).setOrgBudget(id, budget);
			ctx.tx.definitions(`budget ${id} ${usd}`, ["registry.json"], false);
			return { id: updated.id, usd: updated.budget.usd };
		},
		"policy.set"(ctx) {
			const { key, value } = ctx.args;
			const errors = validatePolicyChange(ctx.policy, key);
			if (errors.length > 0) fail(errors[0].code, `${key} cannot be changed`);
			if (typeof key !== "string" || getAt(ctx.policy, key) === undefined) fail("bad_key", `${key} is no policy key`);
			if (needsTap(policyChangeEffect(ctx.policy, key), ctx.policy) && ctx.args.tap !== true) fail("needs_tap", `${key} needs a tap`);
			const stored = setAt(ctx.tx.read(P.policy, {}), key, value);
			const next = loadPolicy(stored);
			const aside = tappedChanges(ctx.policy, next).filter((leaf) => leaf !== key);
			if (aside.length > 0) fail("protected_leaf", `${aside.join(", ")} changes only through its own key`);
			const invalid = validatePolicy(next);
			if (invalid.length > 0) fail(invalid[0].code, `${invalid[0].path} is invalid`);
			ctx.tx.put(P.policy, stored);
			ctx.tx.definitions(`policy ${key}`, ["policy.json"], false);
			return { key };
		},

		async "improve.run"(ctx) {
			if (improvement) return { result: "running" };
			const seams = improveSeams();
			const state = seams.read("improve/state.json", null);
			const before = ctx.at - 1;
			const lines = telemetry.read(-Infinity, before);
			const since = state?.lastRunAt ?? 0;
			const feedback = (await readFeedback(since)).filter((entry) => entry.at <= before);
			const records = [...lines, ...allEvents().filter((event) => event.at <= before), ...feedback];
			const plan = prepareCycle({ state, metrics: metrics(lines), records, model, policy: ctx.policy, read: seams.read, now: ctx.at });
			if (plan.result === "hold") return { result: "hold" };
			// Branch off the queue after the start receipt. Only the apply command rejoins it.
			improvement = chain.then(plan.think)
				.then((args) => closed ? undefined : serial(async () => {
					await recover();
					return runLogged({ commandId: `improve-apply-${args.cycleId}-${args.now}`, actor: SYSTEM, verb: "improve.apply", args });
				}))
				.catch((error) => log(`org kernel: improvement failed: ${error?.message ?? error}`))
				.finally(() => { improvement = null; });
			return { result: "started" };
		},
		async "improve.apply"(ctx) {
			const seams = improveSeams();
			const state = seams.read("improve/state.json", null);
			const out = await applyCycle(ctx.args, { state, policy: ctx.policy, ...seams });
			const touched = ["improve/state.json"];
			if (out.cycle) touched.push(`improve/cycles/${out.cycleId}.json`);
			if (out.evaluation) {
				const file = `improve/cycles/${out.evaluation.cycleId}.json`;
				seams.write(file, { ...seams.read(file, {}), result: out.evaluation.result });
				touched.push(file);
			}
			ctx.tx.definitions(`improve cycle ${out.cycleId}`, touched, false);
			return { result: out.result, cycleId: out.cycleId, evaluation: out.evaluation };
		},
		async "improve.rollback"(ctx) {
			const seams = improveSeams();
			const cycleId = ctx.args.cycleId;
			if (!Number.isInteger(cycleId) || cycleId < 1) fail("bad_cycle", "cycleId must be a cycle number");
			const file = `improve/cycles/${cycleId}.json`;
			const cycle = need(seams.read(file, null), `cycle ${cycleId}`);
			const out = await rollback(cycle, seams);
			seams.write(file, { ...cycle, result: out.result });
			const touched = [file];
			const state = seams.read("improve/state.json", null);
			if (state?.active === cycleId) {
				seams.write("improve/state.json", { ...state, active: null });
				touched.push("improve/state.json");
			}
			ctx.tx.definitions(`improve rollback ${cycleId}`, touched, false);
			return { cycleId, ...out };
		},

		"kernel.pause"(ctx) {
			ctx.tx.putText(P.paused, "");
			return { paused: true };
		},
		"kernel.resume"(ctx) {
			ctx.tx.remove(P.paused);
			return { paused: false };
		},

		async "inquiry.open"({ args, registry, at, policy, tx }) {
			const chief = activeChief(registry);
			const refusal = chief && budgetRefusal(chief, { orgs: registry.orgs, usage: usageFor(registry, policy, at), policy, chief });
			const decision = openInquiry(args, {
				id: tx.makeId("k"), at, chief, paused: paused(), dockets: allDockets(), refusal,
				proposals: refusal ? allProposals() : [], period: periodStart(at, tzOffsetMin(policy.tz)),
			});
			if ("card" in decision) {
				const card = decision.card;
				// The refusal writes nothing, so the budget card is a command of its own: the owner sees why the hand-over failed.
				if (card) await runLogged({ commandId: `owner-${digest(["proposal.open", card])}`, actor: SYSTEM, verb: "proposal.open", args: card });
				fail("chief_budget");
			}
			const { docket, existing } = decision;
			if (!existing) tx.put(P.docketFile(docket.id), docket);
			tx.meta.org = docket.org;
			return { docketId: docket.id, state: docket.state, existing };
		},
		"inquiry.answer": inquiryVerb,
		"inquiry.progress": inquiryVerb,
		"inquiry.expire": inquiryVerb,
		"inquiry.heard": inquiryVerb,
		"inquiry.noticed": inquiryVerb,

		"docket.create"(ctx) {
			const docket = ctx.args.docket;
			if (docket?.kind === "inquiry") fail("bad_docket");
			if (!isPlain(docket) || typeof docket.id !== "string" || !RECORD_ID.test(docket.id)) fail("bad_docket", "a docket with an id is required");
			if (!docketOf(docket.id)) ctx.tx.put(P.docketFile(docket.id), docket);
			ctx.tx.meta = { ...ctx.tx.meta, org: docket.org, workId: docket.workId ?? null, proposalId: docket.proposalId ?? null };
			return { docketId: docket.id };
		},
		"docket.launched"(ctx) {
			const docket = need(ctx.docket, "docket");
			if (!["queued", "launched"].includes(docket.state) ||
				!ctx.registry.personas.some(({ id, state }) => id === docket.personaId && state === "active")) fail("bad_state");
			const next = { ...docket, state: "launched", sessionId: ctx.args.launch?.sessionId ?? ctx.args.sessionId, attempt: docket.attempt + 1, launchedAt: ctx.at };
			ctx.tx.put(P.docketFile(docket.id), next);
			if (ctx.args.launch !== undefined) launchIn(ctx, ctx.args.launch, docket.personaId, { docketId: docket.id });
			return { docketId: docket.id, state: next.state };
		},
		"docket.fail": docketVerb((docket, ctx) => {
			if (docket.kind !== "inquiry") return { state: "failed" };
			if (docket.state !== "launched") fail("bad_state");
			// Not endedAt: only the bound's expiry lets the session file a late answer.
			return { state: "failed", failedAt: ctx.at, reason: "ended" };
		}),
		"docket.done": docketVerb((docket, ctx) => {
			if (docket.kind === "inquiry") fail("bad_state");
			if (ctx.args.ask !== undefined) {
				if (docket.kind !== "route" || ctx.actor.kind !== "head") fail("bad_state");
				askForRoute(ctx, itemOf(docket.workId), ctx.args.ask);
			}
			return { state: "done", result: ctx.args.note ?? null };
		}),

		"telemetry.record"(ctx) {
			const { via, ...line } = ctx.args;
			telemetry.record({ ...line, at: ctx.at });
			return { event: line.event };
		},
	};

	function goalChange(ctx, verb, change, goalId) {
		const { args } = ctx;
		const org = ctx.registry.orgs.find((entry) => entry.id === args.org);
		if (!org || org.remote) fail("unknown_org", `${args.org} is no local organization`);
		const before = ctx.tx.read(P.orgGoals(org.id), []);
		const next = change(before);
		if (ctx.tx.atomicAnswer && isDeepStrictEqual(before, next)) fail(verb === "goal.remove" ? "not_found" : "no_change");
		if (ctx.actor.kind === "head") {
			const question = `${org.name} 목표 ${goalId ?? ""} 변경을 적용할까요?`;
			const proposal = openIn(ctx, {
				family: "goal",
				org: org.id,
				workId: null,
				question,
				text: question,
				speakable: question,
				options: acceptReject({ verb, args: verb === "goal.set" ? { org: org.id, goal: args.goal } : { org: org.id, id: args.id } }, null),
				effect: approvalEffect("goal_change"),
			});
			return { proposalId: proposal.id };
		}
		ctx.tx.put(P.orgGoals(org.id), next);
		ctx.tx.definitions(`goals of ${org.id}`, [`${org.id}/goals.json`], false);
		return { org: org.id, goalId, goals: next.length };
	}

	// --- init ------------------------------------------------------------------

	async function init(args = {}) {
		if (exists()) return { ok: false, code: "exists", message: "registry.json already exists" };
		const at = now();
		const tx = createTx({ commandId: "registry-init", actor: OWNER, verb: "registry.init", args }, at);
		const policy = policyFor({ confidential: args.confidential === true });
		try {
			const store = {
				readJson: tx.read,
				writeJsonIfChanged: (file, value) => {
					tx.put(file, value);
					return true;
				},
			};
			createRegistry({ home, now: () => at, store, seeds: policy.budget.seeds, catalog: catalogNow() }).init(args);
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			return { ok: false, code: error.code, message: error.message };
		}
		const made = await git.init();
		if (!made.ok) return { ok: false, code: made.code, message: "git init failed" };
		tx.put(P.policy, policy);
		if (args.paused === true) tx.putText(P.paused, "");
		applyIntent(tx.command.commandId, { ...tx.stored(), appends: [], events: [] });
		await runEffect({ kind: "definitions", message: "org home created", paths: ["registry.json", "policy.json"], scaffold: true });
		return { ok: true, result: { home } };
	}

	// --- the tick --------------------------------------------------------------

	async function closeFinished() {
		const seen = new Set();
		for (const session of sessionList()) {
			if (seen.has(session.sessionId)) continue;
			seen.add(session.sessionId);
			const docket = session.docketId ? docketOf(session.docketId) : null;
			const finished = docket?.kind === "onboard" && docket.state === "done";
			if (finished && (await isRunning(session.sessionId))) await closeSession(session.sessionId);
		}
	}

	/** A planned action as the command that carries it out, named by what it does so the same plan never applies twice. */
	function commandFor(action, at) {
		if (action.type === "command") {
			const { verb, args } = action.command;
			const rev = args.workId ? itemOf(args.workId)?.rev ?? null : null;
			return { ...action.command, commandId: `plan-${digest([at, verb, args, rev])}` };
		}
		if (action.type === "docket") return { commandId: `docket-${action.docket.id}`, actor: SYSTEM, verb: "docket.create", args: { docket: action.docket } };
		const { spec } = action;
		if (action.workId) {
			const item = itemOf(action.workId);
			return { commandId: `launch-${digest([at, item.id, item.rev])}`, actor: SYSTEM, verb: "work.deliver", args: { workId: item.id, resume: spec.resume, launch: spec } };
		}
		const docket = docketOf(action.docketId);
		return { commandId: `launch-${digest([at, docket.id, docket.attempt])}`, actor: SYSTEM, verb: "docket.launched", args: { docketId: docket.id, launch: spec } };
	}

	/**
	 * Plans and applies until a round changes nothing, at most PLAN_ROUNDS times. A command tried once in this
	 * tick is not tried again, so a refused launch calls the launcher once.
	 */
	async function dispatch(policy, at) {
		const tried = new Set();
		for (let round = 0; round < PLAN_ROUNDS; round += 1) {
			const registry = registryData();
			const snap = { items: allItems(), events: allEvents(), dockets: allDockets(), proposals: allProposals(), sessions: sessionList() };
			const actions = planDispatch({
				...snap,
				registry,
				usage: usageFor(registry, policy, at, snap.sessions),
				policy,
				nowMs: at,
				uuid: crypto.randomUUID,
				memoryExists,
				running: await runningSet(snap.items, snap.dockets),
				ended: await endedInquiries(snap.dockets),
			});
			let applied = false;
			for (const action of actions) {
				const command = commandFor(action, at);
				if (tried.has(command.commandId)) continue;
				tried.add(command.commandId);
				if ((await runLogged(command)).ok) applied = true;
			}
			if (!applied) return;
		}
	}

	async function pull(org, policy, at) {
		const prior = readJson(P.importFile(org.id), null);
		const asked = prior?.attemptAt ?? prior?.at;
		if (asked !== undefined && at - asked < policy.export.pullMin * MINUTE_MS) return;
		let pulled;
		try {
			pulled = await pullExport(org, policy);
		} catch (error) {
			pulled = { ok: false, code: "pull_failed", message: error.message };
		}
		if (!pulled.ok) {
			log(`org kernel: export of ${org.id} not imported: ${pulled.code}${pulled.message ? ` (${pulled.message})` : ""}`);
			// A remote that is down is asked again only after pullMin.
			writeJsonIfChanged(P.importFile(org.id), { ...prior, attemptAt: at });
			return;
		}
		await runLogged({ commandId: `import-${org.id}-${at}`, actor: SYSTEM, verb: "calendar.import", args: { org: org.id, export: pulled.value } });
	}

	async function deliverNotice(notice) {
		try {
			return await notify(notice) === true;
		} catch (error) {
			log(`org kernel: notice ${notice.key} could not be delivered: ${error?.message ?? String(error)}`);
			return false;
		}
	}
	function noticeDue(policy, at, urgency) {
		return nextNudgeAt({ nowMs: at, quiet: policy.nudge.quiet, tzOffsetMin: tzOffsetMin(policy.tz), routine: routineNow(), urgency }) <= at;
	}
	async function startupStep(policy, at) {
		const before = readJson(P.startup, null);
		const plan = planStartup({ registry: registryData(), proposals: allProposals(), dockets: allDockets(), state: before, nowMs: at });
		for (const docket of plan.dockets) await runLogged(commandFor({ type: "docket", docket }, at));
		let state = plan.state;
		for (const notice of plan.notices) {
			if (!noticeDue(policy, at, notice.urgency)) continue;
			if (await deliverNotice(notice)) state = { ...state, noticed: { ...state.noticed, [notice.key]: at } };
		}
		if (!isDeepStrictEqual(before, state)) writeJsonIfChanged(P.startup, state);
		observeOwner?.({ force: plan.observe === "force" });
	}
	async function ownerStep(policy, at) {
		const registry = registryData();
		const proposals = allProposals();
		const dockets = allDockets();
		const routine = routineNow();
		const before = dutyNow();
		let duty = before;
		if (routine?.to !== before?.routineAt) {
			await runEffect({ kind: "definitions", message: "owner routine", paths: [], scaffold: true });
			duty = { v: 1, ...before, routineAt: routine?.to };
		}
		const chief = activeChief(registry);
		const out = planOwner({
			nowMs: at, policy, registry, items: allItems(), events: allEvents(), proposals, dockets,
			calendar: calendarNow(), goalsByOrg: goalsByOrg(registry), routine, summary: summaryNow(), plan: planNow(), duty,
			startup: startupView({ registry, proposals, dockets, state: readJson(P.startup, null) }),
			budget: () => chief ? budgetRefusal(chief, { orgs: registry.orgs, usage: usageFor(registry, policy, at), policy, chief }) : null,
		});
		for (const { verb, args } of out.commands) {
			await runLogged({ commandId: `owner-${digest([verb, args])}`, actor: SYSTEM, verb, args });
		}
		for (const docket of out.dockets) await runLogged(commandFor({ type: "docket", docket }, at));
		duty = out.duty;
		if (out.file) {
			const { week, inputs, placements } = out.file;
			// The record being replaced is part of the id: the same inputs filed again later in the week are a new command.
			const replaced = planNow();
			const commandId = `weekplan-${digest([week, inputs, replaced?.inputs ?? null, replaced?.filedAt ?? null])}`;
			const filed = await runLogged({ commandId, actor: SYSTEM, verb: "week.place", args: { week, placements } });
			if (!filed.ok) duty = { v: 1, ...duty, weekplan: { ...duty?.weekplan, failed: inputs } };
		}
		if (out.notice && await deliverNotice(out.notice)) duty = { v: 1, ...duty, briefing: out.briefingMark };
		if (!isDeepStrictEqual(before, duty)) writeJsonIfChanged(P.duty, duty);
	}

	async function inquiryStep(policy, at) {
		const { commands, notices } = planInquiries({ nowMs: at, dockets: allDockets() });
		for (const { verb, args } of commands) {
			await runLogged({ commandId: `inquiry-${digest([verb, args])}`, actor: SYSTEM, verb, args });
		}
		for (const { docketId, notice } of notices) {
			if (!noticeDue(policy, at, notice.urgency) || !await deliverNotice(notice)) continue;
			// A late answer has a different notice key from the timeout on the same docket.
			await runLogged({ commandId: `noticed-${notice.key}`, actor: SYSTEM, verb: "inquiry.noticed", args: { docketId } });
		}
	}

	async function tickOnce() {
		if (!exists() || paused()) return;
		const at = now();
		const policy = policyNow();
		await closeFinished();
		await startupStep(policy, at);
		await ownerStep(policy, at);
		await inquiryStep(policy, at);
		await dispatch(policy, at);

		const registry = registryData();
		const snap = { items: allItems(), events: allEvents(), dockets: allDockets(), proposals: allProposals(), sessions: sessionList() };
		const usage = usageFor(registry, policy, at, snap.sessions);
		const last = readJson(P.auditLast, null);
		const audit = sweep({
			items: ownerView(snap.items, snap.proposals),
			events: snap.events,
			proposals: snap.proposals,
			dockets: snap.dockets,
			topics: topicEvents(),
			goalsByOrg: goalsByOrg(registry),
			calendar: calendarNow(),
			routine: routineNow(),
			usage,
			registry,
			policy,
			nowMs: at,
			last,
		});
		let delivered = false;
		for (const notice of audit.notices) delivered = await deliverNotice(notice);
		const swept = audit.finish(delivered);
		for (const command of swept.commands) await runLogged(command);
		for (const docket of swept.dockets) await runLogged({ commandId: `docket-${docket.id}`, actor: SYSTEM, verb: "docket.create", args: { docket } });
		for (const reminder of swept.reminders) writeJsonIfChanged(P.reminderFile(reminder.key), reminder);
		const levels = { ...last?.levels };
		const lines = [...swept.telemetry];
		for (const org of registry.orgs) {
			const { level: reached, ratio } = level(usage.orgs[org.id] ?? 0, org.budget.usd);
			if ((levels[org.id] ?? "ok") === reached) continue;
			levels[org.id] = reached;
			lines.push({ at, event: "budget.level", org: org.id, to: reached, measures: { ratio: Number.isFinite(ratio) ? ratio : 1 } });
		}
		for (const line of lines) {
			try {
				telemetry.record(line);
			} catch (error) {
				log(`org kernel: telemetry ${line.event} not recorded: ${error.message}`);
			}
		}
		writeJsonIfChanged(P.auditLast, { ...swept.last, levels });

		for (const org of registry.orgs) if (org.remote) await pull(org, policy, at);

		const state = readJson(P.improveState, null);
		const chief = registry.personas.find((persona) => persona.kind === "chief");
		const chiefLevel = level(usage.personas[chief.id] ?? 0, chief.budget.usd).level;
		const overallCap = policy.budget.overallUsd;
		if (!improvement && improveDue(state, at) && chiefLevel !== "stop" && (overallCap == null || level(usage.overall, overallCap).level !== "stop")) {
			// A held cycle writes nothing, so the tick asks only once enough new events exist.
			const fresh = telemetry.read(-Infinity, at - 1).filter((line) => state?.lastRunAt == null || line.at > state.lastRunAt);
			if (fresh.length >= policy.improve.minEvents) await runLogged({ commandId: `improve-${at}`, actor: SYSTEM, verb: "improve.run", args: {} });
		}
	}

	// --- queries ---------------------------------------------------------------
	function ownerContext(registry, policy, nowMs, kind) {
		const routine = routineNow();
		const summary = summaryNow();
		const profile = profileNow();
		const calendar = calendarNow();
		const goals = registry ? ownerGoals(registry, goalsByOrg(registry), policy.tz) : [];
		const owner = ownerState({ routine, summary, profile, plan: planNow(), calendar, goals, nowMs, policy });
		if (kind === "profile") owner.profile.forgotten = (profile?.forgotten ?? []).map(({ text }) => text);
		if (kind !== "weekplan") return { owner, summary };
		const { tz, owner: limits } = policy;
		const week = weekOf(nowMs, tz);
		const kept = keptOf(calendar, week, nowMs);
		const busy = busyOf(calendar, week);
		const proposal = proposeWeek({ goals, kept, routine, busy, week, nowMs, tz, limits });
		// Keep titles out of planner inputs. Equal intervals can name different meetings.
		const meetings = calendar.items.filter((item) => item.source !== "chief" && instant(item.start) < week.end && instant(item.end) > week.start)
			.sort((a, b) => instant(a.start) - instant(b.start) || instant(a.end) - instant(b.end));
		return { owner, week, goals, proposal, current: owner.week.placements, limits, tz, busy: meetings };
	}

	function previousPlan(proposals) {
		const last = proposals.filter((p) => p.family === "orgplan" && p.state === "accepted" && p.answers.length)
			.sort((a, b) => b.answers.at(-1).at - a.answers.at(-1).at)[0];
		if (!last) return null;
		const { revision, choice, text } = last.answers.at(-1);
		return { proposalId: last.id, revision, choice, ownerText: text, plan: last.plan };
	}

	const query = {
		async state() {
			const registry = registryData();
			const at = now();
			const policy = policyNow();
			const { owner, summary } = ownerContext(registry, policy, at);
			if (!registry) return { paused: false, startup: null, owner, chief: null, orgs: [], personas: [], counts: {}, openProposals: 0, oldestWaitMs: 0, waiting: [] };
			const items = allItems();
			const dockets = allDockets();
			const usage = usageFor(registry, policy, at);
			const running = await runningByPersona(items, dockets);
			const counts = {};
			for (const item of items) counts[item.state] = (counts[item.state] ?? 0) + 1;
			const proposals = allProposals();
			const view = startupView({ registry, proposals, dockets, state: readJson(P.startup, null) });
			const waiting = proposals
				.filter((proposal) => proposal.asked === "owner" && isUnanswered(proposal))
				.map((proposal) => {
					const shownAt = firstShown(proposal);
					return { id: proposal.id, question: proposal.question, state: proposal.state, waitedMs: shownAt === null ? 0 : at - shownAt };
				});
			return {
				paused: paused(),
				startup: view && { ...view, surveyId: latestSurvey()?.id ?? null, observedAt: summary?.at ?? null },
				owner,
				chief: chiefView({ chief: activeChief(registry), nowMs: at, dockets }),
				orgs: registry.orgs.map((org) => ({
					...org,
					goals: goalsOf(org.id),
					usedUsd: usage.orgs[org.id] ?? 0,
					budgetLevel: level(usage.orgs[org.id] ?? 0, org.budget.usd).level,
				})),
				personas: registry.personas.filter(({ state }) => state !== "retired").map((persona) => ({
					...persona,
					usedUsd: usage.personas[persona.id] ?? 0,
					budgetLevel: level(usage.personas[persona.id] ?? 0, persona.budget.usd).level,
					running: running[persona.id] ?? 0,
					memoryReady: memoryExists(persona.memoryId),
					skills: skillsOf(persona),
				})),
				counts,
				openProposals: waiting.length,
				oldestWaitMs: Math.max(0, ...waiting.map((entry) => entry.waitedMs)),
				waiting,
				policy,
				personaSessions: [...new Set(sessionList().map((session) => session.sessionId))],
			};
		},
		/** The sessions of /ops: each session's newest launch, within `sinceMs` or still running, newest first. */
		async sessions({ sinceMs, includeVia = false }) {
			const registry = registryData();
			const at = now();
			const latest = new Map();
			for (const entry of sessionList()) latest.set(entry.sessionId, entry);
			const rows = [];
			for (const entry of [...latest.values()].sort((a, b) => b.at - a.at)) {
				const running = await (isRunning ?? launcher.isRunning)(entry.sessionId);
				if (!running && entry.at < at - sinceMs) continue;
				const persona = registry?.personas.find(({ id }) => id === entry.personaId);
				const docket = entry.docketId ? docketOf(entry.docketId) : null;
				const workId = entry.workId ?? docket?.workId;
				const item = workId ? itemOf(workId) : null;
				rows.push({
					sessionId: entry.sessionId,
					...(includeVia ? { via: entry.via ?? null } : {}),
					personaId: entry.personaId,
					personaName: persona?.name ?? null,
					org: persona?.org ?? null,
					orgName: registry?.orgs.find(({ id }) => id === persona?.org)?.name ?? null,
					launchedAt: entry.at,
					workId: entry.workId ?? null,
					docketId: entry.docketId ?? null,
					docketKind: docket?.kind ?? null,
					title: item?.title ?? null,
					status: sessionStatus(entry, { running, item, docket, at }),
				});
			}
			return rows;
		},
		/** In the order of the digest: rank() by goals and due time. */
		work(filter = {}) {
			const items = allItems().filter((item) => Object.entries(filter).every(([key, value]) => item[key] === value));
			const registry = registryData();
			return rank(items, { goalsByOrg: registry ? goalsByOrg(registry) : {}, nowMs: now() });
		},
		workItem(id) {
			const item = itemOf(id);
			return item ? { ...item, events: eventsOf(id) } : null;
		},
		inquiries({ convId }) {
			return conversationInquiries({ convId, nowMs: now(), dockets: allDockets() });
		},
		async docket(id) {
			const docket = docketOf(id);
			if (!docket) return null;
			const registry = registryData();
			const policy = policyNow();
			const events = allEvents();
			const item = itemOf(docket.workId);
			const proposals = allProposals();
			const dockets = allDockets();
			const proposal = proposals.find((proposal) => proposal.id === docket.proposalId) ?? null;
			const consult = docket.kind === "consult" || (docket.kind === "revise" && proposal?.family === "orgplan");
			const at = now();
			const facts = docketFacts(docket.kind, {
				docket,
				registry,
				usage: usageFor(registry, policy, at),
				running: await runningByPersona(allItems(), dockets),
				item,
				events,
				reworkRounds: item ? reworkRounds(events.filter((event) => event.workId === item.id)) : 0,
				goals: goalsOf(docket.org),
				proposal,
				proposals,
				dockets,
				policy,
				startup: startupView({ registry, proposals, dockets, state: readJson(P.startup, null) }),
				...(consult || ["survey", "profile", "weekplan", "inquiry"].includes(docket.kind) ? ownerContext(registry, policy, at, docket.kind) : {}),
				...(docket.kind === "survey" ? { threads: readThreads() } : {}),
				...(consult ? { survey: latestSurvey(), modelOptions: personaModelOptions(policy), limits: PLAN_LIMITS, previous: previousPlan(proposals), presets: presetFacts(catalogNow()) } : {}),
			});
			return { ...docket, facts };
		},
		topics() {
			return tree(topicEvents());
		},
		whereAreWe() {
			return whereAreWe(topicEvents(), null);
		},
		digest({ limit } = {}) {
			const registry = registryData();
			const proposals = allProposals();
			const at = now();
			const byOrg = goalsByOrg(registry);
			const entries = buildDigest({
				items: ownerView(allItems(), proposals),
				proposals,
				reminders: allReminders(),
				registry,
				policy: policyNow(),
				rank: (items) => rank(items, { goalsByOrg: byOrg, nowMs: at }),
				speakable,
			});
			return Number.isInteger(limit) ? entries.slice(0, limit) : entries;
		},
		proposals(filter = {}) {
			return allProposals().filter((proposal) => Object.entries(filter).every(([key, value]) => proposal[key] === value));
		},
		cardView,
		calendar({ from, to } = {}) {
			const fromMs = from ? Date.parse(from) : -Infinity;
			const toMs = to ? Date.parse(to) : Infinity;
			const items = calendarNow().items.filter((entry) => Date.parse(entry.start) < toMs && Date.parse(entry.end) > fromMs);
			return { items, conflicts: conflicts({ items }) };
		},
		export(org) {
			return buildExport({ calendar: calendarNow(), items: allItems(), proposals: allProposals(), org, policy: policyNow(), nowMs: now() });
		},
		metrics({ from, to } = {}) {
			return metrics(telemetry.read(from, to));
		},
		cycles() {
			const dir = path.join(P.improve, "cycles");
			let names = [];
			try {
				names = fs.readdirSync(dir);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			return names
				.map((name) => /^(\d+)\.json$/.exec(name))
				.filter(Boolean)
				.map((match) => ({ n: Number(match[1]), ...readJson(path.join(dir, match[0]), {}) }))
				.sort((left, right) => left.n - right.n);
		},
		/** The catalog without folder paths; `mine` is the skills of the persona named by `persona` or by its `session`. */
		skills({ session, persona } = {}) {
			const registry = registryData();
			const found = typeof persona === "string" ? registry?.personas.find(({ id }) => id === persona)
				: typeof session === "string" ? personaForSession(session, registry) : undefined;
			return { ...catalogView(catalogNow()), mine: found && found.state !== "retired" ? skillsOf(found) : null };
		},
		actorForSession(sessionId) {
			const persona = personaForSession(sessionId);
			return persona ? { kind: persona.kind, personaId: persona.id } : null;
		},
		firedSession(sessionId) {
			return personaForSession(sessionId)?.state === "retired";
		},
	};

	serial(recover).catch((error) => log(`org kernel: recovery failed: ${error.message}`));

	/** After close nothing new is taken: a command is refused, and a tick or a start-up update does nothing. */
	const refusedClosed = () => Promise.resolve({ ok: false, code: "closed", message: "the organization is closing" });
	/** A start-up update stands alone: one that fails is logged and the next still runs. */
	const step = async (name, task) => {
		try {
			await task();
		} catch (error) {
			log(`org kernel: ${name} failed: ${error?.message ?? error}`);
		}
	};

	return {
		exists,
		waitForImprovement: () => improvement ?? Promise.resolve(),
		/** The end of this kernel's work: a cycle that is still thinking applies nothing, and the promise resolves once every command already queued has finished. */
		close() {
			closed = true;
			closing.abort(new Error("the org kernel is closing"));
			return chain;
		},
		init: (args) => (closed ? refusedClosed() : serial(() => init(args))),
		execute: (command) =>
			closed ? refusedClosed() : serial(async () => {
				if (command?.verb === "registry.init" && command.actor?.kind === "owner") return init(command.args);
				if (typeof command?.verb === "string" && !Object.hasOwn(HANDLERS, command.verb)) {
					return { ok: false, code: "bad_verb", message: `unknown verb ${command.verb}` };
				}
				await recover();
				return run(command);
			}),
		query,
		/** Brings the charter files of an existing home up to this version's text; a scaffold that changes nothing commits nothing. */
		// What a newer version changed in a home an older version made: the ignore file, the policy's version and the
		// fixed text of the charters.
		refreshCharters: () => (closed ? Promise.resolve() : serial(async () => {
			await step("ignore file update", () => git.ignore());
			await step("policy version update", async () => {
				const stored = readJson(P.policy, null);
				const moved = migratePolicy(stored);
				if (moved === stored) return;
				writeJsonIfChanged(P.policy, moved);
				await runEffect({ kind: "definitions", message: `policy version ${moved.v}`, paths: ["policy.json"] });
			});
			return runEffect({ kind: "definitions", message: "charters refreshed", paths: [], scaffold: true });
		})),
		tick: () =>
			closed ? Promise.resolve() : serial(async () => {
				await recover();
				return tickOnce();
			}),
	};
}
