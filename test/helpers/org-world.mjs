import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createKernel } from "../../src/org/kernel.mjs";
import { buildRoutine } from "../../src/org/owner.mjs";
import { orgPaths } from "../../src/org/paths.mjs";
import { readJson, writeJsonIfChanged } from "../../src/org/store.mjs";
import { seedPersona } from "./org-persona.mjs";
import { makeTmpHome } from "./tmp-home.mjs";

/** A kernel over a temp org home with a fake launcher, model, notify, git, fetch and clock. */

export const MIN = 60000;
// Monday 10:00 at +09:00, outside the quiet hours.
export const START = Date.UTC(2026, 11, 7, 1, 0);
export const ROUTINE = buildRoutine({
	nowMs: START, tz: "+09:00",
	channels: { here: Array.from({ length: 140 }, (_, i) =>
		START - (1 + Math.floor(i / 14)) * 1440 * MIN + (i % 14 - 1) * 60 * MIN) },
});
export const SUMMARY = {
	v: 1, at: START, tz: ROUTINE.tz, windowDays: 30, from: START - 30 * 1440 * MIN, to: START,
	recent: { lastAt: START - MIN, sessions: 1, ownerMessages: 1, projects: [], otherProjects: 0, requests: [] },
	routine: { ownerMessages: 140, table: [...ROUTINE.channels.here.table.slice(1), ROUTINE.channels.here.table[0]] },
	sources: [
		{ id: "here", kind: "sessions", files: 1, read: 1, state: "ok", reason: null },
		{ id: "work", kind: "remote", state: "ok", reason: null, at: START },
	],
	screens: [{ id: "work", apps: [{ name: "Editor", count: 24 }], hours: Array(24).fill(1), days: 10 }],
};
export const OWNER = { kind: "owner", personaId: null };
export const SYSTEM = { kind: "system", personaId: null };
export const CHIEF = { kind: "chief", personaId: "chief" };
export const HEAD = { kind: "head", personaId: "vlay-head" };
export const BIZ_HEAD = { kind: "head", personaId: "biz-head" };
export const DEV = { kind: "role", personaId: "dev" };
export const QA = { kind: "role", personaId: "qa" };
export const ACTORS = { dev: DEV, qa: QA, "vlay-head": HEAD };
export const CLI = 'node "C:/fake home/app/bin/inbox.mjs"';

export function jsonLines(file) {
	if (!fs.existsSync(file)) return [];
	return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

export function jsonDir(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort().map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

export function mtimes(dir) {
	const out = {};
	const walk = (current) => {
		for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else out[full] = fs.statSync(full).mtimeMs;
		}
	};
	walk(dir);
	return out;
}

/**
 * Crashes are what a dead process leaves on disk, then `w.restart()` makes a new kernel over the same home:
 * `w.crash = "before-launch"` keeps the home as it was when the next launch was asked for (the launch never
 * happens); `w.crash = "after-launch"` lets the next launch happen and makes the next file write throw;
 * `w.crashBeforeReceipt(commandId)` makes the receipt of that command throw. `w.launchThrows = n` makes the
 * next n launches throw, as a launcher that cannot spawn does (a throw, not a crash); `w.stopThrows = n`
 * does the same for the next n session stops; `w.launchRefuses = n` makes the next n launches answer an error.
 * `w.launchCalls` and `w.runningChecks` count every call of launch and isRunning.
 */
export function world({ fetchImpl, model, notify, notifyBriefing } = {}) {
	const tmp = makeTmpHome("org-world-");
	const home = path.join(tmp.home, "org");
	let counter = 0;
	const w = {
		home,
		clock: START,
		launches: [],
		running: new Set(),
		// sessionId -> what sessionEvidence returns instead of the evidence the fake derives from `running`.
		evidence: new Map(),
		stops: [],
		closes: [],
		// Independent delivery scripts: a briefing must not consume a scripted
		// startup or sweep failure. allNotices preserves the exact call order.
		notices: [],
		briefings: [],
		allNotices: [],
		notifyRefuses: 0,
		observes: [],
		threads: [],
		commits: [],
		logs: [],
		fetches: [],
		modelCalls: [],
		usage: new Map(),
		// Sessions whose usage is reported in tokens only, priced by policy.budget.usdPerMTok.
		tokens: new Map(),
		// Memory reflection runs per memory id, each `{ at, tokens }`.
		reflections: new Map(),
		noMemory: new Set(),
		feedback: [],
		hold: null,
		crash: null,
		snapshot: null,
		launchThrows: 0,
		launchRefuses: 0,
		launchCalls: 0,
		runningChecks: 0,
		stopThrows: 0,
		stopFails: new Set(),
		patches: [],
	};
	const patch = (name, fails) => {
		const original = fs[name];
		const restore = () => {
			fs[name] = original;
			w.patches = w.patches.filter((entry) => entry !== restore);
		};
		fs[name] = (...args) => {
			if (fails(...args)) {
				restore();
				throw new Error(`crash at ${name}`);
			}
			return original(...args);
		};
		w.patches.push(restore);
	};
	w.cleanup = () => {
		for (const restore of [...w.patches]) restore();
		tmp.cleanup();
	};
	w.crashBeforeReceipt = (commandId) => {
		const receiptLine = (data) => typeof data === "string" && data.startsWith(`{"commandId":"${commandId}"`) && !data.includes('"intent":') && data.includes('"result":');
		patch("appendFileSync", (file, data) => receiptLine(data));
	};
	w.launcher = {
		async launch(spec) {
			w.launchCalls += 1;
			if (w.launchRefuses > 0) {
				w.launchRefuses -= 1;
				return { error: "bad_cwd" };
			}
			if (w.launchThrows > 0) {
				w.launchThrows -= 1;
				throw new Error("spawn EPERM");
			}
			if (w.crash === "before-launch") {
				w.crash = null;
				w.snapshot = path.join(tmp.home, "snapshot");
				fs.cpSync(home, w.snapshot, { recursive: true });
				return { via: "headless", pid: 1 };
			}
			const layers = [path.join(spec.cwd, "AGENTS.md"), path.join(path.dirname(spec.cwd), "AGENTS.md"), path.join(home, "AGENTS.md")];
			w.launches.push({ ...spec, layers: layers.every((file) => fs.existsSync(file)) });
			if (w.hold) {
				w.hold.hit();
				await w.hold.released;
			}
			w.running.add(spec.sessionId);
			if (w.crash === "after-launch") {
				w.crash = null;
				patch("renameSync", () => true);
			}
			return spec.runtime === "tab" ? { via: "wt", pid: null } : { via: "headless", pid: 1 };
		},
		sessionEvidence(sessionId) {
			if (w.evidence.has(sessionId)) return w.evidence.get(sessionId);
			if (!w.launches.some((launch) => launch.sessionId === sessionId)) return null;
			return { attempts: [{ terminal: !w.running.has(sessionId) }] };
		},
		async isRunning(sessionId) {
			w.runningChecks += 1;
			return w.running.has(sessionId);
		},
		async stop(sessionId) {
			w.running.delete(sessionId);
		},
	};
	w.make = () =>
		createKernel({
			home,
			now: () => w.clock,
			observeOwner: (options) => w.observes.push(options),
			readThreads: () => w.threads,
			launcher: w.launcher,
			model: model ?? {
				complete: async (request) => {
					w.modelCalls.push(request);
					return { ok: false, code: "no_model" };
				},
			},
			notify: async (notice) => {
				const briefing = notice.key === "owner:briefing";
				w.allNotices.push(notice);
				(briefing ? w.briefings : w.notices).push(notice);
				const deliver = briefing ? notifyBriefing : notify;
				if (deliver) return deliver(notice);
				if (w.notifyRefuses > 0) {
					w.notifyRefuses--;
					return false;
				}
				return true;
			},
			speakable: (text) => text,
			readUsage: (sessionId) => {
				if (w.tokens.has(sessionId)) return { usd: 0, tokens: w.tokens.get(sessionId) };
				return w.usage.has(sessionId) ? { usd: w.usage.get(sessionId), tokens: 0 } : null;
			},
			readMemoryUsage: (memoryId, fromMs, toMs) => {
				const runs = (w.reflections.get(memoryId) ?? []).filter((run) => run.at >= fromMs && run.at <= toMs);
				return { usd: 0, tokens: runs.reduce((sum, run) => sum + run.tokens, 0) };
			},
			memoryExists: (memoryId) => !w.noMemory.has(memoryId),
			isRunning: async (sessionId) => w.running.has(sessionId),
			closeSession: async (sessionId) => {
				w.closes.push(sessionId);
			},
			stopSession: async (sessionId) => {
				if (w.stopThrough) return w.stopThrough(sessionId);
				if (w.stops.includes(sessionId) && !w.running.has(sessionId)) return true;
				if (w.stopFails.has(sessionId)) return false;
				if (w.stopThrows > 0) {
					w.stopThrows -= 1;
					throw new Error("stop EPERM");
				}
				w.stops.push(sessionId);
				w.running.delete(sessionId);
				return true;
			},
			readFeedback: async () => w.feedback,
			fetch:
				fetchImpl?.(w) ??
				(async (url) => {
					w.fetches.push(url);
					throw new Error("offline");
				}),
			git: {
				init: async () => ({ ok: true, sha: null }),
			ignore: () => false,
				commit: async (message, paths) => {
					w.commits.push({ message, paths });
					return { ok: true, sha: "abc" };
				},
			},
			log: (line) => {
				w.logs.push(line);
			},
			cli: CLI,
		});
	w.kernel = w.make();
	/** A new kernel over the home as the crash left it. */
	w.restart = () => {
		if (w.snapshot) {
			fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
			fs.cpSync(w.snapshot, home, { recursive: true });
			fs.rmSync(w.snapshot, { recursive: true, force: true });
			w.snapshot = null;
		}
		w.kernel = w.make();
	};
	w.exec = (actor, verb, args, commandId = `c${++counter}`) => {
		// Direct kernel fixtures stand in for the HTTP facade's redeemed card grant.
		if (verb === "proposal.answer" && args.via === "screen" && args.revision === undefined) {
			const [proposal] = w.kernel.query.proposals({ id: args.proposalId });
			args = { ...args, tap: true, revision: proposal?.revisions.at(-1)?.n };
		}
		// An actor with `sessionId` stands for a command sent from that session, as the HTTP facade passes it on.
		const { sessionId, ...who } = actor;
		return w.kernel.execute({ commandId, actor: who, verb, args, ...(sessionId === undefined ? {} : { sessionId }) });
	};
	w.ok = async (actor, verb, args, commandId) => {
		const result = await w.exec(actor, verb, args, commandId);
		assert.equal(result.ok, true, `${verb}: ${result.code} ${result.message}`);
		return result.result;
	};
	w.tick = () => w.kernel.tick();
	const paths = orgPaths(home);
	w.writeRoutine = (routine) => writeJsonIfChanged(paths.routine, routine);
	w.writeSummary = (summary) => writeJsonIfChanged(paths.observe, summary);
	w.writeProfile = (profile) => writeJsonIfChanged(paths.profile, profile);
	w.writeCalendar = (calendar) => writeJsonIfChanged(paths.calendar, calendar);
	w.profile = () => readJson(paths.profile, null);
	w.duty = () => readJson(paths.duty, null);
	w.plan = () => readJson(paths.weekplan, null);
	w.calendar = () => readJson(paths.calendar, { v: 1, items: [] });
	w.events = () => {
		const dir = path.join(home, "ledger");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).filter((name) => /^events-/.test(name)).sort().flatMap((name) => jsonLines(path.join(dir, name)));
	};
	w.commandLines = () => {
		const dir = path.join(home, "ledger");
		return fs.readdirSync(dir).filter((name) => /^commands-/.test(name)).sort().flatMap((name) => jsonLines(path.join(dir, name)));
	};
	/** Drops the receipt of one command, as a crash between its change and its receipt would. */
	w.dropReceipt = (commandId) => {
		const dir = path.join(home, "ledger");
		for (const name of fs.readdirSync(dir).filter((entry) => /^commands-/.test(entry))) {
			const file = path.join(dir, name);
			const kept = jsonLines(file).filter((line) => !(line.commandId === commandId && line.result !== undefined));
			fs.writeFileSync(file, kept.map((line) => `${JSON.stringify(line)}\n`).join(""));
		}
	};
	w.items = () => jsonDir(path.join(home, "ledger", "work"));
	w.item = (id) => JSON.parse(fs.readFileSync(path.join(home, "ledger", "work", `${id}.json`), "utf8"));
	w.dockets = () => jsonDir(path.join(home, "dockets"));
	w.surveys = () => jsonDir(path.join(home, "office", "survey"));
	w.startup = () => {
		const file = path.join(home, "office", "startup.json");
		return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
	};
	w.proposals = () => jsonDir(path.join(home, "proposals"));
	w.reminders = () => jsonDir(path.join(home, "reminders"));
	w.registry = () => JSON.parse(fs.readFileSync(path.join(home, "registry.json"), "utf8"));
	w.telemetry = () => {
		const dir = path.join(home, "telemetry");
		if (!fs.existsSync(dir)) return [];
		return fs.readdirSync(dir).sort().flatMap((name) => jsonLines(path.join(dir, name)));
	};
	w.homeOf = (personaId, org = "vlay") => path.join(home, org, personaId);
	w.newLaunches = (from) => w.launches.slice(from);
	w.noticesFor = (key) => w.allNotices.filter((notice) => notice.key === key);
	w.gate = () => {
		let hit;
		let release;
		const launched = new Promise((resolve) => {
			hit = resolve;
		});
		const released = new Promise((resolve) => {
			release = resolve;
		});
		w.hold = { hit, released };
		return { launched, release };
	};
	return w;
}

/** An organization vlay with its head and the roles dev and qa; `biz` adds a second organization with its own head. */
export async function setup(options = {}) {
	const w = world(options);
	const orgs = [{ id: "vlay", name: "브이레이", head: { id: "vlay-head", name: "조직장" } }];
	if (options.biz) orgs.push({ id: "biz", name: "사업", head: { id: "biz-head", name: "사업장" } });
	const made = await w.kernel.init({ chief: { id: "chief", name: "총괄" }, orgs, paused: options.paused });
	assert.equal(made.ok, true, made.code);
	seedPersona(w.home, { id: "dev", org: "vlay", name: "개발자", role: "developer", mission: "코드를 고칩니다", owns: ["code"] });
	seedPersona(w.home, { id: "qa", org: "vlay", name: "검수자", role: "qa", mission: "검수합니다", owns: ["test"] });
	return w;
}

export async function order(w, { to = "개발자", title = "README 고치기", doneWhen = ["오타 없음"] } = {}) {
	const { draft } = await w.ok(OWNER, "work.draft", { to, title, body: "오타를 고쳐 주세요", doneWhen, via: "voice" });
	const { workId } = await w.ok(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" });
	return workId;
}

export async function finishDockets(w, kind, workId) {
	for (const docket of w.dockets().filter((entry) => entry.kind === kind && entry.workId === workId && entry.state !== "done")) {
		await w.ok({ kind: docket.personaId === "chief" ? "chief" : "head", personaId: docket.personaId }, "docket.done", { docketId: docket.id });
	}
}

/** ready -> routed -> route docket (one tick) -> assigned (with the goal, when one is given) -> order launch -> active */
export async function activate(w, workId, { assignee = "dev", goalId } = {}) {
	await w.tick();
	await w.ok(HEAD, "work.assign", goalId ? { workId, assignee, goalId } : { workId, assignee });
	await finishDockets(w, "route", workId);
	await w.tick();
	await w.ok(ACTORS[assignee] ?? { kind: "role", personaId: assignee }, "work.ack", { workId });
	return w.item(workId).sessionId;
}

export function report(doneWhen, asks = []) {
	return {
		summary: "고쳤습니다",
		speakable: "오타를 고쳤습니다.",
		evidence: [{ kind: "commit", ref: "abc" }],
		doneWhen: doneWhen.map((criterion) => ({ criterion, met: true, evidence: "commit abc" })),
		asks,
	};
}

export function ask(id, nexts = ["continue", "done"], effectKind = "plain") {
	return {
		id,
		question: `${id} 어떻게 할까요?`,
		options: nexts.map((next, index) => ({ value: next === "done" ? "finish" : next, label: `선택 ${index}`, why: "이유", rec: index === 0 })),
		effectKind,
		reversible: "yes",
	};
}

export const GOAL = { id: "g1", period: "week", weight: 3, title: "문서" };

export async function chiefOnly(options = {}) {
	const w = world(options);
	await w.ok(OWNER, "registry.init", { chief: { id: "chief", name: "총괄" }, paused: options.paused });
	return w;
}

export const REPORT = {
	summary: "제품 출시 준비", speakable: "출시 준비 중입니다.",
	projects: [{ name: "app", what: "출시" }],
	findings: [{ claim: "화면 필요", evidence: [{ kind: "project", ref: "app" }] }],
};

export const PLAN = {
	v: 1, summary: "출시와 운영",
	teams: [
		{
			id: "product", name: "제품", budget: 100, finalGoals: ["제품 출시"],
			head: { id: "product-head", name: "지호" },
			roles: [{ id: "frontend", name: "민서", job: "화면", mission: "접근성", budget: 25 }],
			goals: [
				{ id: "y", period: "year", title: "출시", weight: 5 },
				{ id: "q", period: "quarter", title: "베타", weight: 4, parent: "y" },
				{ id: "m", period: "month", title: "시연", weight: 3, parent: "q" },
				{ id: "w", period: "week", title: "첫 화면", weight: 2, parent: "m" },
			],
		},
		{
			id: "ops", name: "운영", budget: 60, finalGoals: ["안정성"], head: { id: "ops-head", name: "서연" },
			goals: [{ id: "q", period: "quarter", title: "모니터링", weight: 3 }],
		},
	],
};
