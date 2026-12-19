import test from "node:test";
import assert from "node:assert/strict";
import { periodStart } from "../src/org/budget.mjs";
import { budgetAsked, budgetCard, budgetRefusal, planDispatch } from "../src/org/dispatch.mjs";
import { classify, DEFAULT_POLICY, needsTap } from "../src/org/policy.mjs";
import { applyWork } from "../src/org/work.mjs";

const NOW = Date.UTC(2026, 11, 9, 3, 0, 0);
const MIN = 60000;
const ACK = DEFAULT_POLICY.audit.ackTimeoutMin * MIN;
const OLD = NOW - ACK;
const ID = "w-261207-aaaaaa";
const SYSTEM = { kind: "system", personaId: null };
const HEAD = { kind: "head", personaId: "head-a" };
const ROLE = { kind: "role", personaId: "role-a" };

function persona(id, extra = {}) {
	return {
		id,
		org: "acme",
		kind: "role",
		name: id,
		model: null,
		thinking: "high",
		runtime: "headless",
		home: `C:/org/acme/${id}`,
		memoryId: `${id}-mem`,
		budget: { period: "week", usd: 25 },
		state: "active",
		...extra,
	};
}

const REGISTRY = {
	v: 1,
	orgs: [{ id: "acme", name: "Acme", headId: "head-a", budget: { period: "week", usd: 100 }, remote: null }],
	personas: [
		persona("chief", { org: "office", kind: "chief", budget: { period: "week", usd: 10 } }),
		persona("head-a", { kind: "head", budget: { period: "week", usd: 15 } }),
		persona("role-a"),
		persona("role-b"),
	],
	bannedNames: [],
};

function work(extra = {}) {
	return {
		v: 1,
		id: ID,
		org: "acme",
		title: "Write the quarterly report for the board",
		doneWhen: [],
		head: "head-a",
		assignee: "role-a",
		sessionId: null,
		state: "assigned",
		rev: 1,
		nextCheck: null,
		report: null,
		children: [],
		hold: null,
		createdAt: OLD,
		updatedAt: OLD,
		...extra,
	};
}

function ev(seq, type, data = {}, at = OLD, workId = ID) {
	return { seq, at, workId, type, by: "system", commandId: null, data };
}

function docket(extra = {}) {
	return {
		id: "k-261207-aaaaaa",
		kind: "check",
		org: "acme",
		personaId: "head-a",
		subject: { type: "work", id: ID },
		workId: ID,
		proposalId: null,
		facts: {},
		attempt: 0,
		launchedAt: null,
		state: "queued",
		sessionId: null,
		createdAt: OLD,
		result: null,
		...extra,
	};
}

function proposal(extra = {}) {
	return { v: 1, id: "p-261207-aaaaaa", family: "ask", org: "acme", workId: ID, question: "q", options: [], class: "auto", asked: "chief", state: "open", answers: [], ...extra };
}

/** The proposal the kernel would store for a planned `proposal.open`. */
function opened(action, extra = {}) {
	return proposal({ ...action.command.args, id: "p-261207-bbbbbb", asked: "owner", class: "owner", answers: [], ...extra });
}

let counter = 0;
function uuid() {
	counter += 1;
	return `${counter.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

function plan(input = {}) {
	return planDispatch({
		items: [],
		events: [],
		dockets: [],
		proposals: [],
		registry: REGISTRY,
		usage: { personas: {}, orgs: {} },
		policy: DEFAULT_POLICY,
		nowMs: NOW,
		uuid,
		memoryExists: () => true,
		running: new Set(),
		...input,
	});
}

/** Runs the real reducer, so the events carry the data shapes the ledger holds. */
function step(log, verb, args, actor, at) {
	const ctx = { now: at, headOf: () => "head-a", personas: (id) => REGISTRY.personas.find((entry) => entry.id === id) };
	const result = applyWork(log.item, { verb, args }, actor, ctx);
	log.item = result.item;
	for (const event of result.events) log.events.push({ ...event, seq: log.events.length + 1 });
	return log;
}

function activeLog(at = OLD) {
	const log = { item: work({ state: "routed", assignee: null }), events: [] };
	step(log, "assign", { assignee: "role-a" }, HEAD, at);
	step(log, "deliver", { sessionId: "s-1", resume: false }, SYSTEM, at);
	step(log, "ack", {}, ROLE, at);
	return log;
}

const on = (log, input = {}) => plan({ items: [log.item], events: log.events, ...input });
const launches = (actions) => actions.filter((action) => action.type === "launch");
const created = (actions, kind) => actions.filter((action) => action.type === "docket" && action.docket.kind === kind).map((action) => action.docket);
const commands = (actions, verb) => actions.filter((action) => action.type === "command" && action.command.verb === verb);
const opens = (actions, family) => commands(actions, "proposal.open").filter((action) => action.command.args.family === family);

test("rule 1: a first-run persona gets an onboard docket launched in a tab and nothing else", () => {
	const memoryExists = (memoryId) => memoryId !== "role-a-mem";
	const actions = plan({ items: [work()], memoryExists });
	const [onboard] = created(actions, "onboard");
	assert.deepEqual(onboard.subject, { type: "persona", id: "role-a" });
	assert.match(onboard.id, /^k-261209-[a-z0-9]{6}$/);
	assert.equal(launches(actions).length, 1);
	assert.equal(launches(actions)[0].docketId, onboard.id);
	assert.equal(launches(actions)[0].spec.runtime, "tab");
	assert.equal(launches(actions)[0].spec.message, `org-docket ${onboard.id}`);
	assert.ok(actions.findIndex((action) => action.docket === onboard) < actions.indexOf(launches(actions)[0]));

	const open = { ...onboard, state: "launched", attempt: 1, launchedAt: NOW, sessionId: "o-1" };
	const waiting = plan({ items: [work()], dockets: [open], running: new Set(["o-1"]) });
	assert.equal(launches(waiting).length, 0);
	assert.equal(created(waiting, "onboard").length, 0);
	const done = plan({ items: [work()], dockets: [{ ...open, state: "done" }] });
	assert.equal(launches(done)[0].workId, ID);
});

test("rule 2: a ready item gets work.route by system", () => {
	const [route] = commands(plan({ items: [work({ state: "ready" })] }), "work.route");
	assert.equal(route.command.actor.kind, "system");
	assert.equal(route.command.args.workId, ID);
	assert.ok(route.command.commandId);
});

test("rule 3: a routed item gets one route docket for its head", () => {
	const items = [work({ state: "routed" })];
	const [route] = created(plan({ items }), "route");
	assert.equal(route.personaId, "head-a");
	assert.deepEqual(route.subject, { type: "work", id: ID });
	assert.equal(created(plan({ items, dockets: [route] }), "route").length, 0);
});

test("rule 4: an assigned item without a session gets a new order launch", () => {
	const [order] = launches(plan({ items: [work()] }));
	assert.equal(order.workId, ID);
	const { sessionId, ...spec } = order.spec;
	assert.ok(sessionId);
	assert.deepEqual(spec, {
		runtime: "headless",
		cwd: "C:/org/acme/role-a",
		resume: false,
		model: null,
		thinking: "high",
		name: "role-a Write the quarterly repo",
		message: `org-order ${ID}`,
	});
});

test("rule 5: an item sent back by a check is resumed once with the same session", () => {
	const log = activeLog(NOW);
	step(log, "report", { report: { speakable: "done", doneWhen: [] } }, ROLE, NOW);
	step(log, "check", { accept: false }, HEAD, NOW);
	assert.equal(log.events.at(-1).type, "checked");
	const [resume] = launches(on(log));
	assert.equal(resume.spec.resume, true);
	assert.equal(resume.spec.sessionId, "s-1");
	step(log, "deliver", { sessionId: "s-1", resume: true }, SYSTEM, NOW);
	assert.equal(launches(on(log)).length, 0);
});

test("rule 5: a decide with rework, a resume from hold and a note to the assignee each call for a resume", () => {
	const base = [ev(1, "assigned"), ev(2, "delivered", { resume: false }, NOW)];
	const items = [work({ sessionId: "s-1" })];
	for (const call of [ev(3, "decided", { rework: true }, NOW), ev(3, "resumed", { from: "assigned" }, NOW), ev(3, "noted", { to: "role-a" }, NOW)]) {
		assert.equal(launches(plan({ items, events: [...base, call] })).length, 1, call.type);
	}
	assert.equal(launches(plan({ items, events: base })).length, 0);
});

test("rule 6: an unacknowledged delivery is resumed once ackTimeoutMin old", () => {
	const items = [work({ sessionId: "s-1" })];
	const events = [ev(1, "assigned"), ev(2, "delivered", { resume: false })];
	assert.equal(launches(plan({ items, events }))[0].spec.resume, true);
	assert.equal(launches(plan({ items, events, nowMs: NOW - 1 })).length, 0);
	assert.equal(launches(plan({ items, events, running: new Set(["s-1"]) })).length, 0);
});

test("rule 7: an active item resumes after a passed nextCheck or after ending silently", () => {
	const log = activeLog(NOW - MIN);
	assert.equal(launches(on(log)).length, 0);
	log.item = { ...log.item, nextCheck: NOW - 1000 };
	assert.equal(launches(on(log))[0].spec.resume, true);
	step(log, "deliver", { sessionId: "s-1", resume: true }, SYSTEM, NOW);
	assert.equal(launches(on(log)).length, 0);

	const ahead = activeLog();
	ahead.item = { ...ahead.item, nextCheck: NOW + MIN };
	assert.equal(launches(on(ahead)).length, 0);
	assert.equal(launches(on(activeLog())).length, 1);
});

test("rule 7: a reminder to the assignee resumes once, a demand to the head only makes a docket", () => {
	const reminded = step(activeLog(NOW - MIN), "remind", { to: "role-a" }, SYSTEM, NOW);
	reminded.item = { ...reminded.item, nextCheck: NOW + 60 * MIN };
	assert.equal(launches(on(reminded)).length, 1);
	step(reminded, "deliver", { sessionId: "s-1", resume: true }, SYSTEM, NOW);
	assert.equal(launches(on(reminded)).length, 0);

	const demanded = step(activeLog(NOW - MIN), "demand", { to: "head-a", defect: "stale" }, SYSTEM, NOW);
	const actions = on(demanded);
	assert.equal(created(actions, "demand").length, 1);
	assert.equal(launches(actions).filter((action) => action.workId).length, 0);
});

test("rule 8: a silent active item is resumed twice, then demanded once with no third launch", () => {
	const log = activeLog(NOW);
	let at = NOW;
	for (let round = 0; round < 2; round += 1) {
		at += ACK;
		const [resume] = launches(on(log, { nowMs: at }));
		assert.equal(resume.spec.resume, true);
		step(log, "deliver", { sessionId: "s-1", resume: true }, SYSTEM, at);
	}
	assert.equal(commands(on(log, { nowMs: at, running: new Set(["s-1"]) }), "work.demand").length, 0);
	at += ACK;
	const third = on(log, { nowMs: at });
	assert.equal(launches(third).length, 0);
	const [demand] = commands(third, "work.demand");
	assert.equal(demand.command.args.to, "head-a");
	assert.equal(demand.command.args.defect, "silent");
	const { workId, ...args } = demand.command.args;
	step(log, "demand", args, SYSTEM, at);
	const later = on(log, { nowMs: at + ACK });
	assert.equal(commands(later, "work.demand").length, 0);
	assert.equal(launches(later).filter((action) => action.workId).length, 0);
});

test("rule 8: the cap holds for an assigned item and a reassignment starts it over", () => {
	const events = [ev(1, "assigned"), ev(2, "delivered", { resume: true }), ev(3, "delivered", { resume: true })];
	const actions = plan({ items: [work({ sessionId: "s-1" })], events });
	assert.equal(launches(actions).length, 0);
	assert.equal(commands(actions, "work.demand").length, 1);
	const moved = plan({ items: [work({ assignee: "role-b" })], events: [...events, ev(4, "reassigned", { from: "role-a", to: "role-b" })] });
	assert.equal(launches(moved)[0].spec.resume, false);
});

test("rule 9: a coord item gets one coord docket for its head", () => {
	const items = [work({ state: "coord" })];
	const [coord] = created(plan({ items }), "coord");
	assert.equal(coord.personaId, "head-a");
	assert.equal(created(plan({ items, dockets: [coord] }), "coord").length, 0);
});

test("rule 10: a check item gets one check docket for its head", () => {
	const items = [work({ state: "check" })];
	const [check] = created(plan({ items }), "check");
	assert.equal(check.personaId, "head-a");
	assert.equal(created(plan({ items, dockets: [check] }), "check").length, 0);
});

test("rule 11: one demand event yields one demand docket even after it ended", () => {
	const log = step(activeLog(NOW), "demand", { to: "head-a", defect: "stale" }, SYSTEM, NOW);
	const [demand] = created(on(log), "demand");
	assert.equal(demand.personaId, "head-a");
	assert.equal(demand.facts.eventSeq, log.events.at(-1).seq);
	for (const state of ["queued", "done", "failed"]) assert.equal(created(on(log, { dockets: [{ ...demand, state }] }), "demand").length, 0, state);
});

test("rule 12: an open proposal asked of the chief gets one decide docket", () => {
	const proposals = [proposal()];
	const actions = plan({ proposals });
	const [decide] = created(actions, "decide");
	assert.equal(decide.personaId, "chief");
	assert.equal(decide.proposalId, "p-261207-aaaaaa");
	assert.deepEqual(decide.subject, { type: "proposal", id: "p-261207-aaaaaa" });
	assert.equal(launches(actions)[0].docketId, decide.id);
	assert.equal(created(plan({ proposals, dockets: [decide] }), "decide").length, 0);
	assert.equal(created(plan({ proposals: [proposal({ asked: "owner" })] }), "decide").length, 0);
});

test("rule 13: a queued docket launches in its persona's runtime with the fixed message", () => {
	const [launch] = launches(plan({ items: [work({ state: "check" })], dockets: [docket()] }));
	assert.equal(launch.docketId, "k-261207-aaaaaa");
	assert.equal(launch.spec.runtime, "headless");
	assert.equal(launch.spec.resume, false);
	assert.equal(launch.spec.message, "org-docket k-261207-aaaaaa");
});

test("rule 14: the fourth launch waits while three are outstanding", () => {
	const items = [1, 2].map((n) => work({ id: `w-261207-00000${n}`, sessionId: `s-${n}`, state: "active" }));
	items.push(work({ id: "w-261207-000004" }));
	const events = items.map((item, index) => ev(index + 1, "assigned", {}, NOW, item.id));
	const dockets = [docket({ state: "launched", attempt: 1, launchedAt: NOW, sessionId: "d-1" })];
	assert.equal(launches(plan({ items, events, dockets, running: new Set(["s-1", "s-2", "d-1"]) })).length, 0);
	assert.equal(launches(plan({ items, events, dockets, running: new Set(["s-1", "s-2"]) })).length, 1);
});

test("rule 14: one plan never launches more than maxRunning", () => {
	const items = [1, 2, 3, 4].map((n) => work({ id: `w-261207-00000${n}` }));
	assert.deepEqual(
		launches(plan({ items })).map((action) => action.workId),
		items.slice(0, 3).map((item) => item.id),
	);
});

test("rule 15: a budget stop holds orders, launches nothing and proposes once per period", () => {
	const items = [
		work({ id: "w-261207-000001" }),
		work({ id: "w-261207-000002", sessionId: "s-5" }),
		work({ id: "w-261207-000003", sessionId: "s-6" }),
		work({ id: "w-261207-000004", sessionId: "s-7", state: "active" }),
	];
	const events = [
		ev(1, "assigned", {}, OLD, "w-261207-000002"),
		ev(2, "delivered", { resume: false }, NOW, "w-261207-000002"),
		ev(3, "checked", { accept: false }, NOW, "w-261207-000002"),
		ev(4, "delivered", { resume: false }, OLD, "w-261207-000003"),
		ev(5, "acked", {}, OLD, "w-261207-000004"),
	];
	const dockets = [
		docket({ id: "k-261207-bbbbbb", kind: "demand", personaId: "role-a", facts: { eventSeq: 99 } }),
		docket({ id: "k-261207-cccccc", kind: "demand", personaId: "role-a", facts: { eventSeq: 98 }, state: "launched", attempt: 1, launchedAt: OLD, sessionId: "d-2" }),
	];
	const usage = { personas: { "role-a": 25 }, orgs: {} };
	const actions = plan({ items, events, dockets, usage, memoryExists: () => false });
	assert.equal(launches(actions).length, 0);
	assert.equal(actions.filter((action) => action.type === "docket").length, 0);
	assert.deepEqual(commands(actions, "work.hold").map((action) => [action.command.args.workId, action.command.args.reason]), items.map((item) => [item.id, "budget"]));
	const budget = opens(actions, "budget");
	assert.equal(budget.length, 1);
	const { effect, options, org } = budget[0].command.args;
	assert.equal(org, "acme");
	assert.equal(effect.kind, "budget_change");
	assert.equal(classify(effect, DEFAULT_POLICY), "owner");
	assert.deepEqual(options.map((option) => option.value), ["raise", "wait"]);
	assert.deepEqual(options[0].scope, { type: "persona", id: "role-a" });
	assert.equal(options[0].args.usd, 50);
	assert.equal(options[0].period, periodStart(NOW, 540));

	const proposals = [opened(budget[0], { state: "accepted", answers: [{ choice: "wait" }] })];
	assert.equal(opens(plan({ items, events, dockets, usage, proposals }), "budget").length, 0);
	assert.equal(opens(plan({ items, events, dockets, usage, proposals, nowMs: NOW + 7 * 86400000 }), "budget").length, 1);
});

test("rule 15: an organization at its cap refuses every persona with one proposal", () => {
	const items = [work({ id: "w-261207-000001" }), work({ id: "w-261207-000002", assignee: "role-b" })];
	const actions = plan({ items, usage: { personas: {}, orgs: { acme: 100 } } });
	assert.equal(launches(actions).length, 0);
	assert.equal(commands(actions, "work.hold").length, 2);
	const budget = opens(actions, "budget");
	assert.equal(budget.length, 1);
	assert.deepEqual(budget[0].command.args.options[0].scope, { type: "org", id: "acme" });
});

test("rule 16: a budget-held item resumes once usage is below the cap", () => {
	const items = [work({ state: "hold", hold: { reason: "budget", wake: null, from: "assigned" } })];
	assert.equal(commands(plan({ items }), "work.resume")[0].command.args.workId, ID);
	assert.equal(commands(plan({ items, usage: { personas: { "role-a": 25 }, orgs: {} } }), "work.resume").length, 0);
	assert.equal(commands(plan({ items, usage: { personas: {}, orgs: { acme: 100 } } }), "work.resume").length, 0);
});

test("rule 17: a launched docket whose session ended is relaunched once, failed, then created again", () => {
	const items = [work({ state: "check" })];
	const first = docket({ state: "launched", attempt: 1, launchedAt: OLD, sessionId: "d-1", facts: { since: null } });
	assert.equal(launches(plan({ items, dockets: [first], nowMs: NOW - 1 })).length, 0);
	const [relaunch] = launches(plan({ items, dockets: [first] }));
	assert.equal(relaunch.spec.resume, true);
	assert.equal(relaunch.spec.sessionId, "d-1");
	assert.equal(relaunch.docketId, first.id);
	const second = { ...first, attempt: 2 };
	const ended = plan({ items, dockets: [second] });
	assert.equal(launches(ended).length, 0);
	assert.equal(commands(ended, "docket.fail")[0].command.args.docketId, first.id);
	assert.equal(created(plan({ items, dockets: [{ ...second, state: "failed" }] }), "check").length, 1);
});

test("rule 17: an inquiry acts only on a proven end of its session, never on its age, and fails on its second end", () => {
	const fresh = docket({
		id: "k-261207-bbbbbb", kind: "inquiry", org: "office", personaId: "chief", subject: { type: "owner", id: "inquiry" }, workId: null,
		state: "launched", attempt: 1, launchedAt: NOW, sessionId: "q-1",
	});
	const ended = new Set(["q-1"]);
	const old = { ...fresh, launchedAt: OLD - ACK };
	assert.equal(launches(plan({ dockets: [old] })).length, 0);
	assert.equal(commands(plan({ dockets: [{ ...old, attempt: 2 }] }), "docket.fail").length, 0);
	const [relaunch] = launches(plan({ dockets: [fresh], ended }));
	assert.deepEqual([relaunch.spec.resume, relaunch.spec.sessionId, relaunch.docketId], [true, "q-1", fresh.id]);
	assert.equal(commands(plan({ dockets: [{ ...fresh, attempt: 2 }], ended }), "docket.fail")[0].command.args.docketId, fresh.id);
	// A session that still runs is never taken for ended.
	assert.equal(launches(plan({ dockets: [fresh], ended, running: new Set(["q-1"]) })).length, 0);
});

const fruitless = (extra = {}) => [1, 2, 3].map((n) => docket({ id: `k-261207-00000${n}`, state: n === 3 ? "done" : "failed", facts: { since: 1 }, ...extra }));

test("rule 18: three fruitless dockets give one stuck proposal and no fourth docket", () => {
	const items = [work({ state: "check" })];
	const events = [ev(1, "reported", {}, NOW), ev(2, "noted", { to: "head-a" }, NOW)];
	const dockets = fruitless();
	const actions = plan({ items, events, dockets });
	assert.equal(created(actions, "check").length, 0);
	const [stuck] = opens(actions, "stuck");
	assert.equal(stuck.command.args.workId, ID);
	assert.deepEqual(stuck.command.args.options.map((option) => option.value), ["again", "stop", "cancel"]);
	assert.equal(stuck.command.args.options[0].args.kind, "check");
	assert.deepEqual(stuck.command.args.options[0].args.subject, { type: "work", id: ID });
	assert.equal(classify(stuck.command.args.effect, DEFAULT_POLICY), "owner");
	assert.equal(needsTap(stuck.command.args.effect, DEFAULT_POLICY), false);

	const next = (extra) => plan({ items, events, dockets, proposals: [opened(stuck, extra)] });
	assert.equal(opens(next({}), "stuck").length, 0);
	assert.equal(created(next({}), "check").length, 0);
	assert.equal(created(next({ state: "accepted", answers: [{ choice: "again" }] }), "check").length, 1);
	const stopped = next({ state: "accepted", answers: [{ choice: "stop" }] });
	assert.equal(created(stopped, "check").length, 0);
	assert.equal(opens(stopped, "stuck").length, 0);
});

test("rule 18: dockets from before a change of the item's state are not counted", () => {
	const items = [work({ state: "check" })];
	const events = [ev(1, "reported"), ev(2, "checked", { accept: false }), ev(3, "reported")];
	const actions = plan({ items, events, dockets: fruitless() });
	assert.equal(created(actions, "check").length, 1);
	assert.equal(created(actions, "check")[0].facts.since, 3);
	assert.equal(opens(actions, "stuck").length, 0);
});

test("rule 18: onboard and decide dockets stop after three as well", () => {
	const onboard = fruitless({ kind: "onboard", personaId: "role-a", subject: { type: "persona", id: "role-a" }, workId: null, facts: {} });
	const first = plan({ items: [work()], dockets: onboard, memoryExists: () => false });
	assert.equal(created(first, "onboard").length, 0);
	assert.equal(launches(first).length, 0);
	assert.deepEqual(opens(first, "stuck")[0].command.args.options.map((option) => option.value), ["again", "stop"]);
	assert.equal(opens(plan({ items: [work()], dockets: onboard }), "stuck").length, 0);

	const decide = fruitless({ kind: "decide", personaId: "chief", subject: { type: "proposal", id: "p-261207-aaaaaa" }, facts: { since: null } });
	const second = plan({ proposals: [proposal()], dockets: decide });
	assert.equal(created(second, "decide").length, 0);
	assert.equal(opens(second, "stuck").length, 1);
});

test("budgetRefusal names the persona, organization or overall scope that refuses a launch", () => {
	const chief = REGISTRY.personas[0];
	const role = REGISTRY.personas[2];
	const refusal = (persona, usage, policy = DEFAULT_POLICY) => budgetRefusal(persona, { orgs: REGISTRY.orgs, usage, policy, chief });
	assert.equal(refusal(role, { personas: {}, orgs: {} }), null);
	assert.deepEqual(refusal(role, { personas: { "role-a": 25 }, orgs: {} }),
		{ scope: { type: "persona", id: "role-a" }, org: "acme", name: "role-a", cap: 25, used: 25 });
	assert.deepEqual(refusal(role, { personas: {}, orgs: { acme: 100 } }),
		{ scope: { type: "org", id: "acme" }, org: "acme", name: "Acme", cap: 100, used: 100 });
	const overall = { ...DEFAULT_POLICY, budget: { ...DEFAULT_POLICY.budget, overallUsd: 50 } };
	assert.deepEqual(refusal(role, { personas: {}, orgs: {}, overall: 50 }, overall),
		{ scope: { type: "overall", id: "*" }, org: "office", name: "전체", cap: 50, used: 50 });
});

test("budgetCard and budgetAsked give the card rule 15 opens, once a period", () => {
	const usage = { personas: { "role-a": 25 }, orgs: {} };
	const actions = plan({ items: [work()], usage });
	const period = periodStart(NOW, 540);
	const refusal = budgetRefusal(REGISTRY.personas[2], { orgs: REGISTRY.orgs, usage, policy: DEFAULT_POLICY, chief: REGISTRY.personas[0] });
	assert.deepEqual(budgetCard(refusal, period), opens(actions, "budget")[0].command.args);
	assert.equal(budgetAsked([], refusal.scope, period), false);
	const proposals = [opened(opens(actions, "budget")[0])];
	assert.equal(budgetAsked(proposals, refusal.scope, period), true);
	assert.equal(budgetAsked(proposals, { type: "persona", id: "role-b" }, period), false);
	assert.equal(budgetAsked(proposals, refusal.scope, period + 7 * 86400000), false);
});
