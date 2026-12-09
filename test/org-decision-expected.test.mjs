import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLive } from "../src/live.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
import { createOrgLauncher } from "../src/org-launch.mjs";
import { planDispatch } from "../src/org/dispatch.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { CHIEF, DEV, GOAL, HEAD, MIN, OWNER, SYSTEM, activate, order, report, setup } from "./helpers/org-world.mjs";

const expected = {};
const effect = { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true };
const opt = (value, args = null) => ({ value, label: value, args });
const approve = (family, id, args) => [opt("accept", args), opt("reject", { kind: family, id })];
const candidate = { id: "artist", org: "vlay", name: "Artist", role: "design" };
const slot = (id) => ({ id, org: "vlay", title: id, start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z" });

async function fixture(t) {
	const w = await setup({ biz: true });
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "biz", goal: { ...GOAL, id: "control" } });
	await w.ok(OWNER, "calendar.put", { item: { ...slot("control"), org: "biz", start: "2026-12-09T01:00:00Z", end: "2026-12-09T02:00:00Z" } });
	const bystander = await order(w, { title: "Untouched order" });
	await w.ok(SYSTEM, "work.hold", { workId: bystander, reason: "control" });
	const home = path.dirname(w.home);
	const live = createLive({
		home, org: w.kernel, now: () => w.clock, policy: () => DEFAULT_POLICY,
		model: { complete: async () => ({ ok: false, code: "offline" }) },
		speakable: (text) => text, inbox: {}, voiceText: () => "", log: () => {},
	});
	const http = createOrgHttp({
		kernel: w.kernel, live, home, now: () => w.clock, allow: () => true,
		sendJson: (res, status, body) => Object.assign(res, { status, body }),
		readBody: async (req) => req.body,
	});
	let seq = 0;
	const get = async (api, route) => {
		const res = {};
		await http.handleGet(res, ["", "api", api, route], new URLSearchParams(), "local");
		return res.body;
	};
	const post = async (api, route, body) => {
		const res = {};
		await http.handlePost(res, { body }, ["", "api", api, route], "local");
		return res.body;
	};
	const tool = (name, args) => post("live", "tool", { convId: "expected", id: `tool-${++seq}`, name, args });
	const shown = async (id, page = "org") => {
		if (page === "live") return (await tool("answer", { proposalId: id })).card.decision;
		const card = (await get("org", "proposals")).items.find((entry) => entry.id === id);
		assert.ok(card);
		return { ...card, revision: card.revisions.at(-1).n, cardEpoch: card.cardEpoch ?? 0 };
	};
	const grant = (card, choice, text) => post("org", "confirm", {
		subject: { type: "proposal", id: card.id }, revision: card.revision, cardEpoch: card.cardEpoch, choice, text,
	});
	const submit = (card, choice, token, text, verb = "proposal.answer", args = {}) => post("org", "cmd", {
		commandId: `tap-${++seq}`, verb,
		args: { proposalId: card.id, revision: card.revision, via: "screen", ...(verb === "proposal.answer" ? { choice, text } : args) },
		confirm: token,
	});
	const tap = async (id, choice, text, page) => {
		const card = await shown(id, page);
		const { token } = await grant(card, choice, text);
		assert.ok(token);
		return submit(card, choice, token, text);
	};
	const direct = (verb, args, commandId = `direct-${++seq}`) => post("org", "cmd", { verb, args, commandId });
	const input = (family, options, extra = {}) => ({ family, org: "vlay", question: "Proceed?", effect, options, ...extra });
	const open = (family, options, extra) => w.ok(SYSTEM, "proposal.open", input(family, options, extra)).then((r) => r.proposalId);
	const p = (id) => w.proposals().find((entry) => entry.id === id);
	const persona = (id) => w.registry().personas.find((entry) => entry.id === id);
	const goals = async (org = "vlay") => (await w.kernel.query.state()).orgs.find((entry) => entry.id === org).goals;
	const cal = () => w.kernel.query.calendar({}).items;
	const snapshot = async (except = {}) => {
		const omit = (key, rows) => rows.filter(({ id }) => !except[key]?.includes(id));
		return {
			orgs: omit("orgs", w.registry().orgs), personas: omit("personas", w.registry().personas),
			work: omit("work", w.items()), dockets: omit("dockets", w.dockets()),
			proposals: omit("proposals", w.proposals()).filter((entry) => !except.report || entry.workId !== except.report),
			goals: omit("goals", await goals()), bizGoals: await goals("biz"), calendar: omit("calendar", cal()),
		};
	};
	const plan = (extra = {}) => planDispatch({
		items: w.items(), events: w.events(), dockets: w.dockets(), proposals: w.proposals(), registry: w.registry(),
		usage: { orgs: {}, personas: {} }, policy: DEFAULT_POLICY, nowMs: w.clock, memoryExists: (id) => !w.noMemory.has(id),
		running: w.running, uuid: () => "10000000-0000-4000-8000-000000000001", ...extra,
	});
	return { w, tool, shown, grant, submit, tap, direct, input, open, p, persona, goals, cal, snapshot, plan };
}

async function active(w, title) {
	const id = await order(w, { title });
	await activate(w, id);
	return id;
}

async function checked(w, choices) {
	const workId = await active(w, "Report under decision");
	const asks = choices.map((choice, i) => ({ id: `question-${i}`, question: `Question ${i}`, options: choice ? [{ value: choice, label: choice }] : [] }));
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], asks) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	return { workId, cards: w.proposals().filter((entry) => entry.workId === workId).sort((a, b) => a.question.localeCompare(b.question)) };
}

function openRound(f, workId) {
	return f.w.proposals().filter((entry) => entry.family === "ask" && entry.workId === workId && ["open", "parked"].includes(entry.state));
}

async function closeRound(f, workId, choice, page) {
	const open = openRound(f, workId);
	assert.equal(open.length, 1, "a round with no disposition must have one closing card");
	assert.deepEqual(open[0].options.map(({ value }) => value).sort(), ["continue", "finish"]);
	assert.equal((await f.tap(open[0].id, choice, undefined, page)).ok, true);
	assert.equal(openRound(f, workId).length, 0);
}

for (const [first, last, finalState] of [["finish", "continue", "assigned"], ["continue", "finish", "done"]]) {
	for (const mode of ["fresh", "cached", "cached-ungranted"]) {
		test(`report ${first} -> ${last}, ${mode} last card`, expected, async (t) => {
			const f = await fixture(t);
			const { w } = f;
			const { workId, cards: [a, b] } = await checked(w, [first, last]);
			const except = { work: [workId], report: workId };
			const cached = mode === "fresh" ? null : await f.shown(b.id, "live");
			const early = mode === "cached" ? (await f.grant(cached, last)).token : null;
			const before = await f.snapshot(except);
			assert.equal((await f.tap(a.id, first)).ok, true);
			assert.equal(w.item(workId).state, "decide");
			const current = cached ?? await f.shown(b.id, "live");
			const token = early ?? (await f.grant(current, last)).token;
			assert.ok(token);
			const receipt = await f.submit(current, last, token);
			assert.equal(receipt.ok, true);
			assert.deepEqual(w.item(workId).answers.map(({ choice }) => choice), [first, last]);
			if (cached) {
				assert.equal(w.item(workId).state, "decide");
				await closeRound(f, workId, last, "org");
			}
			assert.equal(w.item(workId).state, finalState);
			assert.equal(w.item(workId).assignee, "dev");
			assert.deepEqual(await f.snapshot(except), before);
		});
	}
}

for (const choices of [["finish", "answer-only"], ["finish", null], ["continue", null], [null]]) {
	test(`report ${choices.map((choice) => choice ?? "text").join(" -> ")} leaves one closing card`, expected, async (t) => {
		const f = await fixture(t);
		const { workId, cards } = await checked(f.w, choices);
		const except = { work: [workId], report: workId };
		const before = await f.snapshot(except);
		for (const [i, choice] of choices.entries()) {
			assert.equal((await f.tap(cards[i].id, choice, choice === null ? "Owner answer" : undefined, "live")).ok, true);
		}
		assert.equal(f.w.item(workId).state, "decide");
		assert.deepEqual(f.w.item(workId).answers.map(({ choice }) => choice), choices);
		if (choices.at(-1) === null) assert.equal(f.w.item(workId).answers.at(-1).text, "Owner answer");
		await closeRound(f, workId, "continue", "live");
		assert.equal(f.w.item(workId).state, "assigned");
		assert.deepEqual(await f.snapshot(except), before);
	});
}

test("report closing grant refuses when another sibling enters the round", expected, async (t) => {
	const f = await fixture(t);
	const { workId, cards: [a] } = await checked(f.w, ["finish"]);
	const shown = await f.shown(a.id);
	const { token } = await f.grant(shown, "finish");
	assert.ok(token);
	await f.open("ask", [opt("continue", { workId })], { workId, subject: { type: "work", id: workId } });
	const before = await f.snapshot();
	assert.equal((await f.submit(shown, "finish", token)).ok, false);
	assert.deepEqual(await f.snapshot(), before);
	assert.equal(openRound(f, workId).length, 2);
});

test("retirement refuses an unproven tab exit even when heartbeat disappears", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const spawned = [];
	const wt = "C:\\fake\\wt.exe";
	const omo = "C:\\fake\\omo.exe";
	const launcher = createOrgLauncher({
		home: path.dirname(w.home), orgHome: w.home, env: { PATH: "C:\\fake;" },
		exists: (file) => [wt, omo].includes(file),
		now: () => w.clock, pidAlive: () => false,
		spawnImpl(cmd, args) {
			spawned.push({ cmd, args });
			const child = new EventEmitter();
			queueMicrotask(() => child.emit("close", 0));
			return child;
		},
	});
	const fakeLaunch = w.launcher.launch;
	w.launcher.launch = (spec) => spec.runtime === "tab" && spec.message.startsWith("org-order") ? launcher.launch(spec) : fakeLaunch(spec);
	await w.ok(OWNER, "registry.update", { personaId: "dev", patch: { runtime: "tab" } });
	const workId = await active(w, "Tab work");
	const sid = w.item(workId).sessionId;
	assert.ok(spawned.some(({ cmd, args }) => cmd === wt && args.includes(sid)));
	const { proposalId } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
	const card = await f.shown(proposalId);
	const { token } = await f.grant(card, "accept");
	assert.ok(token);
	w.running.add(sid);
	w.stopFails.add(sid);
	const beforeTap = await f.snapshot({ proposals: [proposalId] });
	assert.equal((await f.submit(card, "accept", token)).result.state, "answered");
	assert.deepEqual(await f.snapshot({ proposals: [proposalId] }), beforeTap);
	assert.deepEqual(w.stops, []);
	const args = { personaId: "dev", successor: "qa" };
	const before = await f.snapshot();
	assert.equal((await f.direct("registry.retire", args)).code, "session_stop_failed");
	assert.deepEqual(await f.snapshot(), before);
	w.running.delete(sid);
	const receipt = await f.direct("registry.retire", args);
	assert.deepEqual({ ok: receipt.ok, code: receipt.code, stopped: w.stops, closed: w.closes },
		{ ok: false, code: "session_stop_failed", stopped: [], closed: [] });
	assert.deepEqual(await f.snapshot(), before);
});

test("partial stop reports the proven exit and keeps the same direct retirement retryable", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const a = await active(w, "First task");
	const b = await active(w, "Second task");
	const [first, failed] = [w.item(a).sessionId, w.item(b).sessionId];
	const { proposalId } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
	const card = await f.shown(proposalId, "live");
	const { token } = await f.grant(card, "accept");
	const beforeTap = await f.snapshot({ proposals: [proposalId] });
	assert.equal((await f.submit(card, "accept", token)).result.state, "answered");
	assert.deepEqual(await f.snapshot({ proposals: [proposalId] }), beforeTap);
	assert.deepEqual(w.stops, []);
	const retire = () => f.direct("registry.retire", { personaId: "dev", successor: "qa" }, "direct-retirement");
	w.stopFails.add(failed);
	const untouched = await f.snapshot({ work: [a, b], personas: ["dev", "qa"], proposals: [proposalId] });
	const before = await f.snapshot();
	assert.deepEqual(await retire(), {
		ok: false, code: "session_stop_failed", failedSessionId: failed, stoppedSessionIds: [first],
	});
	assert.deepEqual(await f.snapshot(), before);
	assert.deepEqual([w.running.has(first), w.running.has(failed)], [false, true]);
	w.stopFails.delete(failed);
	assert.equal((await retire()).ok, true);
	assert.deepEqual(w.stops, [first, failed]);
	assert.deepEqual([w.item(a).assignee, w.item(b).assignee], ["qa", "qa"]);
	assert.equal(f.persona("dev").state, "retired");
	assert.deepEqual(await f.snapshot({ work: [a, b], personas: ["dev", "qa"], proposals: [proposalId] }), untouched);
});

for (const family of ["retire", "merge"]) {
	test(`${family} refuses a successor retired after display`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const args = family === "merge" ? { from: "dev", into: "qa" } : { personaId: "dev", successor: "qa" };
		const { proposalId } = await w.ok(OWNER, `registry.${family}Propose`, args);
		const card = await f.shown(proposalId);
		const { token } = await f.grant(card, "accept");
		assert.equal((await f.direct("registry.retire", { personaId: "qa" })).ok, true);
		const beforeTap = await f.snapshot({ proposals: [proposalId] });
		assert.equal((await f.submit(card, "accept", token)).result.state, "answered");
		assert.deepEqual(await f.snapshot({ proposals: [proposalId] }), beforeTap);
		const before = await f.snapshot();
		assert.equal((await f.direct(`registry.${family}`, args)).ok, false);
		assert.equal(f.persona("dev").state, "active");
		assert.equal(f.persona("qa").state, "retired");
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("a rework card cannot resume work handed over and held by its new assignee", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await active(w, "Handed-over work");
	await w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
	const id = await f.open("rework", [opt("again", { workId })], { workId });
	const card = await f.shown(id);
	const { token } = await f.grant(card, "again");
	await w.ok(SYSTEM, "work.reassign", { workId, assignee: "qa" });
	await w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
	const before = await f.snapshot();
	assert.equal((await f.submit(card, "again", token)).ok, false);
	assert.equal(w.item(workId).assignee, "qa");
	assert.deepEqual(await f.snapshot(), before);
});

for (const family of ["goal", "conflict"]) {
	test(`${family} deletion refuses a target deleted after display`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		let id;
		let remove;
		if (family === "goal") {
			await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
			remove = () => w.ok(OWNER, "goal.remove", { org: "vlay", id: GOAL.id });
			id = (await w.ok(HEAD, "goal.remove", { org: "vlay", id: GOAL.id })).proposalId;
		} else {
			await w.ok(OWNER, "calendar.put", { item: slot("gone") });
			remove = () => w.ok(OWNER, "calendar.remove", { id: "gone" });
			id = await f.open("conflict", [opt("keep"), opt("drop", { id: "gone" })]);
		}
		const choice = family === "goal" ? "accept" : "drop";
		const card = await f.shown(id);
		const { token } = await f.grant(card, choice);
		await remove();
		const before = await f.snapshot();
		assert.equal((await f.submit(card, choice, token)).ok, false);
		assert.deepEqual(await f.snapshot(), before);
	});
}

test("goal rejects numeric title and targetUnit rather than persisting a different promise", expected, async (t) => {
	const f = await fixture(t);
	const before = await f.snapshot();
	const goal = { ...GOAL, title: 2027, target: 12, targetUnit: "hours" };
	const opened = await f.w.exec(HEAD, "goal.set", { org: "vlay", goal });
	if (opened.ok) {
		const id = opened.result.proposalId;
		const receipt = await f.tap(id, "accept");
		assert.equal(receipt.ok, false, `malformed goal persisted as ${JSON.stringify(await f.goals())}`);
		assert.deepEqual(f.p(id).answers, []);
		assert.deepEqual(await f.snapshot({ proposals: [id] }), before);
	} else {
		assert.ok(opened.code);
		assert.deepEqual(await f.snapshot(), before);
	}
});

for (const [family, choice, replacement] of [
	["hire", "accept", true], ["hire", "accept", false], ["hire", "reject", false],
	["retire", "accept", false], ["merge", "accept", false],
]) {
	test(`${family} refuses ${replacement ? "public supersedes" : "duplicate card"} and preserves original ${choice} grant`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const workId = family === "hire" ? await order(w, { title: "Linked hiring order" }) : null;
		if (workId) await w.ok(SYSTEM, "work.route", { workId });
		const args = {
			hire: { persona: candidate, workId }, retire: { personaId: "dev", successor: "qa" }, merge: { from: "dev", into: "qa" },
		}[family];
		const { proposalId } = await w.ok(family === "hire" ? HEAD : OWNER, `registry.${family}Propose`, args);
		const original = f.p(proposalId);
		const card = await f.shown(proposalId, "live");
		const { token } = await f.grant(card, choice);
		assert.ok(token);
		const before = await f.snapshot();
		const duplicate = await w.exec(SYSTEM, "proposal.open", f.input(family, original.options, {
			subject: original.subject, workId, effect: original.effect, ...(replacement ? { supersedes: proposalId } : {}),
		}));
		if (replacement && duplicate.ok) {
			const result = await f.tap(duplicate.result.proposalId, "accept");
			assert.fail(`public replacement was opened: settlement=${result.ok}, candidate=${f.persona(candidate.id)?.state}, work=${w.item(workId).state}, hold=${JSON.stringify(w.item(workId).hold)}, original=${f.p(proposalId).state}`);
		}
		assert.equal(duplicate.ok, false);
		assert.deepEqual(await f.snapshot(), before);
		if (workId) assert.equal(w.item(workId).hold.wake, proposalId);
		const receipt = await f.submit(card, choice, token);
		assert.equal(receipt.ok, true);
		assert.deepEqual(f.p(proposalId).answers.map(({ choice: picked }) => picked), [choice]);
		assert.equal(f.p(proposalId).state, "answered");
		assert.deepEqual(await f.snapshot({ proposals: [proposalId] }), {
			...before, proposals: before.proposals.filter(({ id }) => id !== proposalId),
		});
		if (choice === "accept") {
			const { verb, args } = receipt.result.directAction;
			assert.equal((await f.direct(verb, args)).ok, true);
			assert.equal(f.p(proposalId).state, "closed");
		}
		if (workId) {
			assert.equal(w.item(workId).state, choice === "accept" ? "routed" : "hold");
			if (choice === "accept") assert.equal(w.item(workId).hold, null);
			else assert.equal(w.item(workId).hold.wake, proposalId);
			assert.equal(f.persona(candidate.id)?.state, choice === "accept" ? "active" : "proposed");
			assert.equal(fs.existsSync(path.join(w.homeOf(candidate.id), "AGENTS.md")), choice === "accept");
			const onboard = w.dockets().filter(({ kind, personaId }) => kind === "onboard" && personaId === candidate.id);
			assert.equal(onboard.length, choice === "accept" ? 1 : 0);
			assert.deepEqual(await f.snapshot({
				work: [workId], proposals: [proposalId], personas: [candidate.id], dockets: onboard.map(({ id }) => id),
			}), { ...before, work: before.work.filter(({ id }) => id !== workId), proposals: before.proposals.filter(({ id }) => id !== proposalId),
				personas: before.personas.filter(({ id }) => id !== candidate.id) });
		} else {
			assert.equal(f.persona("dev").state, "retired");
			assert.deepEqual(await f.snapshot({ proposals: [proposalId], personas: ["dev", "qa"] }),
				{ ...before, proposals: before.proposals.filter(({ id }) => id !== proposalId), personas: before.personas.filter(({ id }) => !["dev", "qa"].includes(id)) });
		}
	});
}

for (const mode of ["superseded", "revised", "later-reopen"]) {
	test(`stale ${mode} grant refuses while the fresh card still works`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const propose = () => w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
		const { proposalId } = await propose();
		let freshId = proposalId;
		const card = await f.shown(proposalId, "live");
		const { token } = await f.grant(card, "reject");
		assert.ok(token);
		if (mode === "superseded") freshId = (await propose()).proposalId;
		if (mode === "revised") await w.ok(HEAD, "proposal.revise", { proposalId, form: "short", text: "Revised" });
		if (mode === "later-reopen") {
			await f.tool("later", { id: proposalId });
			assert.equal(f.p(proposalId).state, "parked");
			w.clock = f.p(proposalId).nextAt;
			await w.ok(SYSTEM, "proposal.reopen", { proposalId });
		}
		const before = await f.snapshot();
		const except = { proposals: [freshId] };
		const untouched = await f.snapshot(except);
		assert.equal((await f.submit(card, "reject", token)).ok, false);
		assert.deepEqual(await f.snapshot(), before);
		assert.equal((await f.tap(freshId, "reject")).ok, true);
		assert.equal(f.persona("dev").state, "active");
		assert.equal(f.persona("dev").retirePending.successor, "qa");
		if (mode === "superseded") assert.equal(f.p(proposalId).state, "superseded");
		assert.deepEqual(await f.snapshot(except), untouched);
	});
}

async function stuck(f, kind) {
	const { w } = f;
	let workId = null;
	let proposalId = null;
	let since = null;
	let subject;
	let personaId = HEAD.personaId;
	if (kind === "decide") {
		proposalId = await f.open("survey", [opt("yes")], { effect: { ...effect, withinGoal: true } });
		assert.equal(f.p(proposalId).asked, "chief");
		subject = { type: "proposal", id: proposalId };
		personaId = "chief";
	} else if (kind === "onboard") {
		personaId = "dev";
		w.noMemory.add(f.persona(personaId).memoryId);
		subject = { type: "persona", id: personaId };
		const waiting = await order(w, { title: "Needs onboarding" });
		await w.ok(SYSTEM, "work.route", { workId: waiting });
		await w.ok(HEAD, "work.assign", { workId: waiting, assignee: personaId });
	} else {
		workId = kind === "route" ? await order(w) : await active(w, `Waiting for ${kind}`);
		const [actor, verb, args] = {
			route: [SYSTEM, "work.route", {}], coord: [DEV, "work.coord", { need: "Review" }],
			check: [DEV, "work.report", { report: report(["오타 없음"]) }],
		}[kind];
		await w.ok(actor, verb, { workId, ...args });
		subject = { type: "work", id: workId };
		since = w.events().findLast((event) => event.workId === workId).seq;
	}
	const ids = [];
	for (let i = 0; i < 3; i += 1) {
		const id = `k-261207-${kind.slice(0, 1)}0000${i}`;
		ids.push(id);
		await w.ok(SYSTEM, "docket.create", { docket: {
			id, kind, org: "vlay", state: "failed", subject, personaId, workId, proposalId, facts: { since },
		} });
	}
	const options = ["again", "stop", ...(workId ? ["cancel"] : [])].map((value) => opt(value, { kind, subject, workId, dockets: ids }));
	const matching = (entry) => entry.kind === kind && entry.subject?.type === subject.type && entry.subject?.id === subject.id;
	return { ids, plan: f.plan, matching, subject, workId, personaId, proposalId, options };
}

test("Retry refuses an escalated chief decision and keeps named failures intact", expected, async (t) => {
	const f = await fixture(t);
	const { proposalId, options, plan, matching } = await stuck(f, "decide");
	const opener = plan().find(({ command }) => command?.verb === "proposal.open" && command.args.family === "stuck");
	assert.ok(opener);
	const { proposalId: id } = await f.w.ok(SYSTEM, "proposal.open", opener.command.args);
	assert.deepEqual(f.p(id).options[0].args, options[0].args);
	const card = await f.shown(id);
	const { token } = await f.grant(card, "again");
	await f.w.ok(CHIEF, "proposal.escalate", { proposalId });
	assert.equal(f.p(proposalId).asked, "owner");
	const before = await f.snapshot();
	const receipt = await f.submit(card, "again", token);
	assert.equal(receipt.ok, false, `Retry settled with docket states ${JSON.stringify(f.w.dockets().filter(matching).map(({ state }) => state))} and next plan ${JSON.stringify(plan())}`);
	assert.deepEqual(await f.snapshot(), before);
	assert.equal(plan().some(({ docket }) => docket && matching(docket)), false);
});

for (const kind of ["route", "coord", "check", "decide", "onboard"]) {
	for (const choice of ["again", "stop"]) {
		test(`${choice === "again" ? "Retry stages one eligible docket" : "Stop persists an effective barrier"}: ${kind}`, expected, async (t) => {
			const f = await fixture(t);
			const { w } = f;
			const { options, workId, subject, ids, plan, matching, personaId } = await stuck(f, kind);
			const id = await f.open("stuck", options, { workId, subject });
			const exclude = { dockets: ids, proposals: [id] };
			const before = await f.snapshot(exclude);
			const launches = w.launchCalls;
			const receipt = await f.tap(id, choice);
			assert.equal(receipt.ok, true);
			assert.deepEqual(f.p(id).answers.map((answer) => answer.choice), [choice]);
			assert.equal(w.launchCalls, launches);
			const staged = w.dockets().filter((docket) => matching(docket) && docket.state === "queued");
			if (choice === "again") {
				assert.equal(staged.length, 1);
				assert.equal(staged[0].personaId, personaId);
				assert.ok(!ids.includes(staged[0].id));
				assert.equal(plan().some(({ docket }) => docket && matching(docket)), false);
				assert.equal(plan().filter(({ docketId }) => docketId === staged[0].id).length, 1);
				exclude.dockets = [...ids, staged[0].id];
				// One new failure must still leave another attempt eligible; the old three cannot count again.
				await w.ok(SYSTEM, "docket.fail", { docketId: staged[0].id });
				assert.equal(plan().filter(({ docket }) => docket && matching(docket)).length, 1);
			} else {
				assert.equal(staged.length, 0);
				w.restart();
				// With failed history filtered out, dispatch would stage this otherwise eligible subject unless the persisted Stop blocks it.
				const dockets = w.dockets().filter((entry) => !ids.includes(entry.id));
				const matchingActions = (actions) => actions.filter(({ docket }) => docket && matching(docket));
				assert.equal(matchingActions(plan({ dockets })).length, 0);
				assert.equal(matchingActions(plan({ dockets, proposals: w.proposals().filter((entry) => entry.id !== id) })).length, 1);
			}
			assert.deepEqual(await f.snapshot(exclude), before);
		});
	}
}

test("retirement closes obsolete queued and resuming dockets and never plans them again", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await order(w, { title: "Queued for retiring persona" });
	await w.ok(SYSTEM, "work.route", { workId });
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	const ids = ["k-261207-queued", "k-261207-resume"];
	for (const [i, id] of ids.entries()) {
		await w.ok(SYSTEM, "docket.create", { docket: {
			id, org: "vlay", personaId: "dev", workId: null, kind: "onboard", subject: { type: "persona", id: "dev" },
			state: i ? "launched" : "queued", attempt: i, sessionId: i ? "prior-session" : null, launchedAt: w.clock - 20 * MIN, facts: {},
		} });
	}
	const { proposalId } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
	const except = { work: [workId], personas: ["dev", "qa"], dockets: ids, proposals: [proposalId] };
	const before = await f.snapshot(except);
	const beforeTap = await f.snapshot({ proposals: [proposalId] });
	assert.equal((await f.tap(proposalId, "accept")).result.state, "answered");
	assert.deepEqual(await f.snapshot({ proposals: [proposalId] }), beforeTap);
	assert.equal((await f.direct("registry.retire", { personaId: "dev", successor: "qa" })).ok, true);
	assert.equal(f.persona("dev").state, "retired");
	assert.equal(w.item(workId).assignee, "qa");
	assert.deepEqual(f.plan().filter(({ docketId }) => ids.includes(docketId)), []);
	assert.ok(w.dockets().filter(({ id }) => ids.includes(id)).every(({ state }) => !["queued", "launched"].includes(state)));
	assert.deepEqual(await f.snapshot(except), before);
});

const positives = {
	async ask(f) {
		const { workId, cards: [card] } = await checked(f.w, ["finish"]);
		return { id: card.id, choice: "finish", except: { work: [workId] }, verify() {
			const item = f.w.item(workId);
			assert.equal(item.state, "done");
			assert.deepEqual(item.answers.map(({ proposalId, choice }) => [proposalId, choice]), [[card.id, "finish"]]);
		} };
	},
	async hire(f) {
		const { w } = f;
		const workId = await order(w, { title: "Waiting on artist" });
		await w.ok(SYSTEM, "work.route", { workId });
		const { proposalId: id } = await w.ok(HEAD, "registry.hirePropose", { persona: candidate, workId });
		const except = { work: [workId], personas: [candidate.id] };
		return { id, choice: "accept", except, verify(receipt) {
			assert.deepEqual(receipt.result, { personaId: candidate.id, state: "active" });
			assert.equal(f.persona(candidate.id).pending, undefined);
			assert.equal(f.persona(candidate.id).state, "active");
			assert.equal(w.item(workId).state, "routed");
			assert.equal(w.item(workId).hold, null);
			assert.ok(fs.existsSync(path.join(w.homeOf(candidate.id), "AGENTS.md")));
			const dockets = w.dockets().filter(({ kind, personaId }) => kind === "onboard" && personaId === candidate.id);
			assert.equal(dockets.length, 1);
			assert.equal(dockets[0].state, "queued");
			except.dockets = [dockets[0].id];
		} };
	},
	async retire(f) {
		const { w } = f;
		const workId = await active(w, "Work for successor");
		const sid = w.item(workId).sessionId;
		const { proposalId: id } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
		return { id, choice: "accept", except: { work: [workId], personas: ["dev", "qa"] }, verify() {
			assert.equal(f.persona("dev").state, "retired");
			assert.deepEqual(f.persona("dev").successors, ["qa"]);
			assert.equal(f.persona("qa").state, "active");
			assert.equal(w.item(workId).assignee, "qa");
			assert.equal(w.running.has(sid), false);
			assert.deepEqual(w.stops, [sid]);
			assert.equal(f.plan().find((entry) => entry.workId === workId)?.spec.cwd, f.persona("qa").home);
		} };
	},
	async merge(f) {
		const { proposalId: id } = await f.w.ok(OWNER, "registry.mergePropose", { from: "dev", into: "qa" });
		return { id, choice: "accept", except: { personas: ["dev", "qa"] }, verify() {
			assert.equal(f.persona("dev").state, "retired");
			assert.equal(f.persona("qa").state, "active");
			assert.deepEqual(f.persona("dev").successors, ["qa"]);
			assert.deepEqual(f.persona("qa").predecessors, ["dev"]);
		} };
	},
	async goal(f) {
		const goal = { ...GOAL, target: 12 };
		const { proposalId: id } = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal });
		return { id, choice: "accept", except: { goals: [GOAL.id] }, async verify() {
			assert.deepEqual(await f.goals(), [{ ...goal, due: null, parent: null, state: "open" }]);
		} };
	},
	async budget(f) {
		const id = await f.open("budget", [opt("raise", { id: "vlay", usd: 25 }), opt("wait")]);
		const before = f.w.registry().orgs.find((org) => org.id === "vlay");
		return { id, choice: "raise", except: { orgs: ["vlay"] }, verify() {
			const org = f.w.registry().orgs.find((entry) => entry.id === "vlay");
			assert.deepEqual(org, { ...before, budget: { ...before.budget, usd: 25 } });
		} };
	},
	async rework(f) {
		const workId = await active(f.w, "Work in rework");
		await f.w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
		const id = await f.open("rework", [opt("again", { workId })], { workId });
		return { id, choice: "again", except: { work: [workId] }, verify() {
			assert.equal(f.w.item(workId).state, "active");
			assert.equal(f.w.item(workId).hold, null);
			assert.equal(f.w.item(workId).assignee, "dev");
		} };
	},
	async stuck(f) {
		const { workId, options, plan, matching } = await stuck(f, "route");
		const id = await f.open("stuck", options, { workId });
		return { id, choice: "cancel", except: { work: [workId] }, verify() {
			assert.equal(f.w.item(workId).state, "cancelled");
			assert.equal(plan().some(({ docket }) => docket && matching(docket)), false);
		} };
	},
	async conflict(f) {
		await f.w.ok(OWNER, "calendar.put", { item: slot("drop-me") });
		const id = await f.open("conflict", [opt("keep"), opt("drop", { id: "drop-me" })]);
		return { id, choice: "drop", except: { calendar: ["drop-me"] }, verify() {
			assert.equal(f.cal().some(({ id }) => id === "drop-me"), false);
		} };
	},
};

for (const [i, [family, prepare]] of Object.entries(positives).entries()) {
	test(`positive ${family}: the card delivers its result exactly once`, expected, async (t) => {
		const f = await fixture(t);
		const { id, choice, except, verify } = await prepare(f);
		except.proposals = [id];
		const before = await f.snapshot(except);
		const page = i % 2 ? "live" : "org";
		const card = await f.shown(id, page);
		const { token } = await f.grant(card, choice);
		assert.ok(token);
		const direct = ["hire", "retire", "merge"].includes(family);
		const beforeTap = direct ? await f.snapshot({ proposals: [id] }) : null;
		const receipt = await f.submit(card, choice, token);
		assert.equal(receipt.ok, true);
		if (direct) {
			assert.equal(receipt.result.state, "answered");
			assert.deepEqual(await f.snapshot({ proposals: [id] }), beforeTap);
			const { verb, args } = receipt.result.directAction;
			const applied = await f.direct(verb, args);
			assert.equal(applied.ok, true);
			assert.equal(f.p(id).state, "closed");
			await verify(applied);
		} else {
			await verify(receipt);
		}
		const after = await f.snapshot();
		assert.equal((await f.submit(card, choice, token)).ok, false);
		assert.deepEqual(f.p(id).answers.map(({ choice: answer, revision }) => [answer, revision]), [[choice, card.revision]]);
		assert.deepEqual(await f.snapshot(), after);
		assert.deepEqual(await f.snapshot(except), before);
	});

	test(`positive system proposal.open: ${family}`, expected, async (t) => {
		const f = await fixture(t);
		const id = family === "hire"
			? (await f.w.ok(HEAD, "registry.hirePropose", { persona: candidate })).proposalId
			: (await prepare(f)).id;
		const record = f.p(id);
		assert.equal(record.state, "open");
		// A disposable staged operation with no card, as if the producer only staged its registry half.
		// Keep the work link for ask; omit only the producer's card, not its canonical target.
		fs.unlinkSync(path.join(f.w.home, "proposals", `${id}.json`));
		const before = await f.snapshot();
		const newId = await f.open(family, record.options, {
			effect: record.effect, workId: record.workId, subject: record.subject,
		});
		assert.notEqual(newId, id);
		const opened = f.p(newId);
		assert.deepEqual([opened.family, opened.state, opened.workId, opened.subject, opened.answers],
			[family, "open", record.workId, record.subject, []]);
		assert.deepEqual(await f.snapshot({ proposals: [newId] }), before);
	});
}

test("positive budget: a valid displayed $25 offer applies 25 beside a seeded superseded $50 offer", expected, async (t) => {
	const f = await fixture(t);
	const { id, choice, except, verify } = await positives.budget(f);
	const old = { ...f.p(id), id: "p-261207-budget", state: "superseded", options: [opt("raise", { id: "vlay", usd: 50 }), opt("wait")] };
	fs.writeFileSync(path.join(f.w.home, "proposals", `${old.id}.json`), JSON.stringify(old));
	except.proposals = [id];
	const before = await f.snapshot(except);
	assert.equal((await f.tap(id, choice, undefined, "live")).ok, true);
	verify();
	assert.deepEqual(await f.snapshot(except), before);
});

test.describe("pre-gate class: target removed or retired after display", () => {
	const retire = async (f, personaId, successor) => {
		assert.equal((await f.direct("registry.retire", { personaId, successor })).ok, true);
	};
	const recordOnly = async (f, id, change) => {
		const card = await f.shown(id, "live");
		const { token } = await f.grant(card, "accept");
		assert.ok(token);
		await change();
		const before = await f.snapshot({ proposals: [id] });
		const stops = [...f.w.stops];
		const { ok, result } = await f.submit(card, "accept", token);
		assert.equal(ok, true);
		assert.equal(result.state, "answered");
		assert.deepEqual(await f.snapshot({ proposals: [id] }), before);
		assert.deepEqual(f.w.stops, stops);
		assert.deepEqual(f.p(id).answers.map(({ choice, revision }) => [choice, revision]), [["accept", card.revision]]);
		assert.equal((await f.submit(card, "accept", token)).ok, false);
		return result.directAction;
	};
	const expectRefusal = async (f, id, choice, invalidate, page = "org") => {
		const card = await f.shown(id, page);
		const { token } = await f.grant(card, choice);
		assert.ok(token, "the original displayed card can receive its grant");
		await invalidate();
		const before = await f.snapshot();
		const stops = [...f.w.stops];
		const receipt = await f.submit(card, choice, token);
		assert.equal(receipt.ok, false, JSON.stringify(receipt));
		assert.deepEqual(await f.snapshot(), before);
		assert.deepEqual(f.w.stops, stops);
		assert.match(receipt.message ?? "", /^decision target /, `expected a target refusal, got ${JSON.stringify(receipt)}`);
	};

	test("ask: removed work cannot receive a recorded answer", async (t) => {
		const f = await fixture(t);
		const { workId, cards: [card] } = await checked(f.w, ["answer-only"]);
		await expectRefusal(f, card.id, "answer-only", () => fs.unlinkSync(path.join(f.w.home, "ledger", "work", `${workId}.json`)), "live");
	});

	test("report: cancelled work cannot receive the closing disposition", async (t) => {
		const f = await fixture(t);
		const { workId, cards: [card] } = await checked(f.w, ["answer-only"]);
		assert.equal((await f.tap(card.id, "answer-only")).ok, true);
		const [closing] = openRound(f, workId);
		await expectRefusal(f, closing.id, "finish", () => f.w.ok(OWNER, "work.cancel", { workId }));
	});

	test("hire: cancelled linked work cannot wake or activate a candidate", async (t) => {
		const f = await fixture(t);
		const workId = await order(f.w);
		await f.w.ok(SYSTEM, "work.route", { workId });
		const { proposalId } = await f.w.ok(HEAD, "registry.hirePropose", { persona: candidate, workId });
		const { verb, args } = await recordOnly(f, proposalId, () => f.w.ok(OWNER, "work.cancel", { workId }));
		const before = await f.snapshot();
		assert.equal((await f.direct(verb, args)).ok, false);
		assert.deepEqual(await f.snapshot(), before);
		assert.equal(fs.existsSync(path.join(f.w.homeOf(candidate.id), "AGENTS.md")), false);
	});

	for (const [family, verb, args] of [
		["retire", "registry.retirePropose", { personaId: "dev", successor: "qa" }],
		["merge", "registry.mergePropose", { from: "dev", into: "qa" }],
		["succession", "registry.retirePropose", { personaId: HEAD.personaId, successor: "qa" }],
	]) {
		test(`${family}: a retired successor cannot receive work or headship`, async (t) => {
			const f = await fixture(t);
			const { proposalId } = await f.w.ok(OWNER, verb, args);
			const action = await recordOnly(f, proposalId, () => retire(f, "qa"));
			const before = await f.snapshot();
			assert.equal((await f.direct(action.verb, action.args)).ok, false);
			assert.deepEqual(await f.snapshot(), before);
		});
	}

	test("goal set: a create card cannot overwrite a goal since created by the owner", async (t) => {
		const f = await fixture(t);
		const { proposalId } = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal: { ...GOAL, weight: 4 } });
		await expectRefusal(f, proposalId, "accept", () => f.w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL }));
	});

	test("goal update: an update card cannot recreate a goal the owner deleted", async (t) => {
		const f = await fixture(t);
		await f.w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
		const { proposalId } = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal: { ...GOAL, weight: 4 } });
		await expectRefusal(f, proposalId, "accept", () => f.w.ok(OWNER, "goal.remove", { org: "vlay", id: GOAL.id }), "live");
	});

	test("goal remove: a card cannot remove different goal content under the same ID", async (t) => {
		const f = await fixture(t);
		await f.w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
		const { proposalId } = await f.w.ok(HEAD, "goal.remove", { org: "vlay", id: GOAL.id });
		await expectRefusal(f, proposalId, "accept", () => f.w.ok(OWNER, "goal.set", { org: "vlay", goal: { ...GOAL, title: "Replacement" } }));
	});

	test("budget: the captured offer cannot change a retired persona's cap", async (t) => {
		const f = await fixture(t);
		const id = await f.open("budget", [opt("raise", { id: "qa", usd: 37 }), opt("wait")]);
		await expectRefusal(f, id, "raise", () => retire(f, "qa", "dev"), "live");
	});

	test("rework: retired replacement assignee cannot take the work", async (t) => {
		const f = await fixture(t);
		const workId = await active(f.w, "Held for rerouting");
		await f.w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
		const id = await f.open("rework", [opt("reroute", { workId, assignee: "qa" })], { workId });
		await expectRefusal(f, id, "reroute", () => retire(f, "qa"));
	});

	for (const choice of ["again", "stop"]) {
		test(`stuck ${choice}: a cancelled order cannot be retried or acquire a barrier`, async (t) => {
			const f = await fixture(t);
			const { options, workId, subject } = await stuck(f, "route");
			const id = await f.open("stuck", options, { workId, subject });
			await expectRefusal(f, id, choice, () => f.w.ok(OWNER, "work.cancel", { workId }));
		});
	}

	test("conflict/calendar: Drop cannot remove a replacement slot sharing the original ID", async (t) => {
		const f = await fixture(t);
		const item = slot("changed");
		await f.w.ok(OWNER, "calendar.put", { item });
		const id = await f.open("conflict", [opt("keep"), opt("drop", { id: item.id })]);
		await expectRefusal(f, id, "drop", () => f.w.ok(OWNER, "calendar.put", { item: { ...item, title: "New slot" } }), "live");
	});

	const staleDependency = async (f, id, choice, change, record, { fresh = false, grantLate = false } = {}) => {
		const old = await f.shown(id, "live");
		const bound = grantLate ? null : (await f.grant(old, choice)).token;
		if (!grantLate) assert.ok(bound);
		await change();
		const before = await f.snapshot();
		const stops = [...f.w.stops];
		const granted = grantLate ? await f.grant(old, choice) : { token: bound };
		const receipt = granted.token ? await f.submit(old, choice, granted.token) : granted;
		assert.equal(receipt.code, "stale_card", JSON.stringify(receipt));
		assert.match(receipt.message, new RegExp(record));
		assert.deepEqual(await f.snapshot(), before);
		assert.deepEqual(f.w.stops, stops);
		assert.equal(f.p(id).state, "open");
		if (fresh) {
			const card = await f.shown(id);
			const { token } = await f.grant(card, choice);
			assert.ok(token);
			assert.equal((await f.submit(card, choice, token)).ok, true);
			assert.equal((await f.submit(card, choice, token)).ok, false);
			assert.equal(f.p(id).answers.length, 1);
		}
	};

	test("fingerprint ask/report: depends on the report assignee's authority", async (t) => {
		const f = await fixture(t);
		const { cards: [card] } = await checked(f.w, ["finish"]);
		await staleDependency(f, card.id, "finish", () => retire(f, HEAD.personaId, "dev"), "dev");
	});

	test("fingerprint hire: candidate identity in the displayed hire changed", async (t) => {
		const f = await fixture(t);
		const { proposalId } = await f.w.ok(HEAD, "registry.hirePropose", { persona: candidate });
		const action = await recordOnly(f, proposalId, () => f.w.ok(OWNER, "registry.rename", { personaId: candidate.id, name: "New name" }));
		assert.equal(action.args.persona.name, candidate.name);
		assert.equal((await f.direct(action.verb, { ...action.args, persona: { ...candidate, name: "Typed name" } })).ok, true);
		assert.equal(f.persona(candidate.id).name, "Typed name");
	});

	for (const [family, verb, args] of [
		["retire/succession", "registry.retirePropose", { personaId: "dev", successor: "qa" }],
		["merge", "registry.mergePropose", { from: "dev", into: "qa" }],
	]) {
		test(`fingerprint ${family}: role card cannot become a headship transfer`, async (t) => {
			const f = await fixture(t);
			const { proposalId } = await f.w.ok(OWNER, verb, args);
			await recordOnly(f, proposalId, () => retire(f, HEAD.personaId, "dev"));
			assert.equal(f.persona("dev").kind, "head");
			assert.equal(f.persona("qa").kind, "role");
			const before = await f.snapshot();
			const invalid = family === "merge" ? { from: "dev", into: "dev" } : { personaId: "dev" };
			assert.equal((await f.direct(family === "merge" ? "registry.merge" : "registry.retire", invalid)).ok, false);
			assert.deepEqual(await f.snapshot(), before);
		});
	}

	test("fingerprint goal: target's weight changed under the same ID", async (t) => {
		const f = await fixture(t);
		await f.w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
		const { proposalId } = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal: { ...GOAL, title: "New objective" } });
		await staleDependency(f, proposalId, "accept", () => f.w.ok(OWNER, "goal.set", { org: "vlay", goal: { ...GOAL, weight: 2 } }), GOAL.id);
	});

	test("fingerprint budget: target's kind changed without changing its cap", async (t) => {
		const f = await fixture(t);
		const id = await f.open("budget", [opt("raise", { id: "qa", usd: 37 }), opt("wait")]);
		await staleDependency(f, id, "raise", () => retire(f, HEAD.personaId, "qa"), "qa", { fresh: true });
	});

	test("fingerprint rework: the receiving persona changed from role to head", async (t) => {
		const f = await fixture(t);
		const workId = await active(f.w, "Held for rerouting");
		await f.w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
		const id = await f.open("rework", [opt("reroute", { workId, assignee: "qa" })], { workId });
		await staleDependency(f, id, "reroute", () => retire(f, HEAD.personaId, "qa"), "qa");
	});

	test("fingerprint stuck: Cancel cannot act after successful routing", async (t) => {
		const f = await fixture(t);
		const { options, workId, subject } = await stuck(f, "route");
		const id = await f.open("stuck", options, { workId, subject });
		await staleDependency(f, id, "cancel", () => f.w.ok(HEAD, "work.assign", { workId, assignee: "qa" }), workId);
		assert.equal(f.w.item(workId).assignee, "qa");
	});

	test("fingerprint calendar conflict: changing the slot time invalidates Drop", async (t) => {
		const f = await fixture(t);
		const item = slot("moved");
		await f.w.ok(OWNER, "calendar.put", { item });
		const id = await f.open("conflict", [opt("keep"), opt("drop", { id: item.id })]);
		await staleDependency(f, id, "drop", () => f.w.ok(OWNER, "calendar.put", { item: { ...item, end: "2026-12-08T03:00:00Z" } }), item.id, { fresh: true });
	});

	for (const [family, actor, verb, args, target] of [
		["hire", HEAD, "registry.hirePropose", { persona: { ...candidate, mission: "Old charter", owns: ["sketches"] } }, candidate.id],
		["retire", OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" }, "qa"],
		["merge", OWNER, "registry.mergePropose", { from: "dev", into: "qa" }, "qa"],
		["succession", OWNER, "registry.retirePropose", { personaId: HEAD.personaId, successor: "qa" }, "qa"],
	]) {
		test(`charter fingerprint ${family}: mission and ownership changed after grant`, async (t) => {
			const f = await fixture(t);
			const { proposalId } = await f.w.ok(actor, verb, args);
			const charter = path.join(f.w.homeOf(target), "AGENTS.md");
			const readCharter = () => fs.existsSync(charter) ? fs.readFileSync(charter, "utf8") : null;
			let afterUpdate;
			let commits;
			const action = await recordOnly(f, proposalId, async () => {
				await f.w.ok(OWNER, "registry.update", { personaId: target, patch: { mission: "New charter", owns: ["production"] } });
				afterUpdate = readCharter();
				commits = f.w.commits.length;
			});
			assert.equal(readCharter(), afterUpdate);
			assert.equal(f.w.commits.length, commits);
			if (family === "hire") {
				assert.equal(afterUpdate, null);
				assert.equal((await f.direct(action.verb, { ...action.args, persona: { ...action.args.persona, mission: "Typed charter", owns: ["typed ownership"] } })).ok, true);
				assert.match(readCharter(), /Typed charter/);
				assert.match(readCharter(), /typed ownership/);
			} else {
				assert.equal((await f.direct(action.verb, action.args)).ok, true);
				assert.match(readCharter(), /New charter/);
			}
		});
	}
});
