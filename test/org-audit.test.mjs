import test from "node:test";
import assert from "node:assert/strict";
import { sweep } from "../src/org/audit.mjs";
import { periodStart } from "../src/org/budget.mjs";
import { classify, DEFAULT_POLICY, needsTap } from "../src/org/policy.mjs";
import { addRevision, addSignal, answer, later, markShown, openProposal, reopenDue } from "../src/org/proposals.mjs";

const restate = addRevision;

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// 12:00 local (+09:00), outside the quiet hours.
const NOW = Date.UTC(2026, 11, 9, 3, 0, 0);
const STALE = DEFAULT_POLICY.audit.staleHours * HOUR;
const GAP = DEFAULT_POLICY.nudge.minGapMin * MIN;
const iso = (ms) => new Date(ms).toISOString();

function persona(id, org, kind, name = id) {
	return { id, org, kind, name, state: "active", budget: { period: "week", usd: 20 } };
}

function org(id, headId, remote = null) {
	return { id, name: id, headId, budget: { period: "week", usd: 100 }, remote };
}

const REGISTRY = {
	v: 1,
	orgs: [org("acme", "head-a"), org("beta", "head-b"), org("far", null, { base: "http://<machine>.<tailnet>.ts.net" })],
	personas: [
		persona("chief", "office", "chief"),
		persona("head-a", "acme", "head"),
		persona("head-b", "beta", "head"),
		persona("role-a", "acme", "role", "Role A"),
	],
	bannedNames: [],
};

function work(extra = {}) {
	return {
		v: 1,
		id: "w-261209-aaaaaa",
		org: "acme",
		title: "Quarterly report",
		due: null,
		assignee: "role-a",
		state: "assigned",
		report: null,
		heardAt: null,
		hold: null,
		createdAt: NOW - HOUR,
		...extra,
	};
}

function ev(seq, type, at, workId = "w-261209-aaaaaa") {
	return { seq, at, workId, type, by: "system", commandId: null, data: {} };
}

function proposal(extra = {}, { id = "p-261209-aaaaaa", auto = false, family = "survey" } = {}) {
	const made = openProposal(
		{
			family,
			org: "acme",
			question: "q",
			text: "long text",
			speakable: "first words",
			options: [{ value: family === "conflict" ? "keep" : "yes", rec: true }],
			effect: { kind: "plain", reversible: "yes", withinGoal: auto, withinBudget: true },
		},
		{ now: NOW - DAY, makeId: () => id, policy: DEFAULT_POLICY },
	);
	assert.equal(made.class, classify(made.effect, DEFAULT_POLICY));
	assert.equal(needsTap(made.effect, DEFAULT_POLICY), false);
	return { ...made, asked: "owner", ...extra };
}

/** A proposal last shown two hours ago whose next nudge time has passed. */
function shownProposal({ via = "push", signal, at = NOW - 2 * HOUR, ...options } = {}) {
	const made = markShown(proposal({}, options), { at, via, nextAt: at + GAP });
	return signal ? addSignal(made, { kind: signal, value: true }) : made;
}

function run(input = {}) {
	return sweep({
		items: [],
		events: [],
		proposals: [],
		dockets: [],
		topics: [],
		goalsByOrg: {},
		calendar: { v: 1, items: [] },
		usage: { personas: {}, orgs: {} },
		registry: REGISTRY,
		policy: DEFAULT_POLICY,
		nowMs: NOW,
		last: undefined,
		...input,
	}).finish(true);
}

const verbs = (result) => result.commands.map((command) => command.verb);
const only = (result, verb) => result.commands.filter((command) => command.verb === verb);
const keys = (result) => result.notices.map((notice) => notice.key);

/** What the kernel does with the sweep's `proposal.shown` commands. */
function applyShown(target, result) {
	const [{ args }] = only(result, "proposal.shown");
	return markShown(target, args);
}

test("an active item without progress for staleHours is demanded from its head once per staleHours", () => {
	const items = [work({ state: "active" })];
	const events = [ev(1, "acked", NOW - STALE - HOUR), ev(2, "progress", NOW - STALE)];
	const first = run({ items, events });
	assert.deepEqual(verbs(first), ["work.demand"]);
	assert.deepEqual([first.commands[0].args.to, first.commands[0].args.defect], ["head-a", "stale"]);
	assert.deepEqual(first.commands[0].actor, { kind: "system", personaId: null });
	assert.deepEqual(verbs(run({ items, events, nowMs: NOW + HOUR, last: first.last })), []);
	assert.deepEqual(verbs(run({ items, events, nowMs: NOW + STALE, last: first.last })), ["work.demand"]);
	assert.deepEqual(verbs(run({ items, events: [ev(1, "progress", NOW - HOUR)] })), []);
});

test("an item due within 24 hours reminds its assignee once per due date", () => {
	const items = [work({ due: iso(NOW + DAY) })];
	const first = run({ items });
	assert.deepEqual(verbs(first), ["work.remind"]);
	assert.equal(first.commands[0].args.to, "role-a");
	assert.deepEqual(verbs(run({ items, nowMs: NOW + HOUR, last: first.last })), []);
	assert.deepEqual(verbs(run({ items: [work({ due: iso(NOW + 2 * HOUR) })], last: first.last })), ["work.remind"]);
	assert.deepEqual(verbs(run({ items: [work({ due: iso(NOW + DAY + MIN) })] })), []);
	assert.deepEqual(verbs(run({ items: [work({ due: iso(NOW + HOUR), state: "check" })] })), []);
});

test("an item past due is marked overdue and demanded once per due date", () => {
	const items = [work({ due: iso(NOW - MIN), state: "check" })];
	const first = run({ items });
	assert.deepEqual(verbs(first), ["work.overdue", "work.demand"]);
	assert.deepEqual([first.commands[1].args.to, first.commands[1].args.defect], ["head-a", "overdue"]);
	assert.deepEqual(verbs(run({ items, nowMs: NOW + HOUR, last: first.last })), []);
});

test("a held item whose wake time passed is resumed", () => {
	const held = (wake) => work({ state: "hold", hold: { reason: "wait", wake, from: "active" } });
	assert.deepEqual(verbs(run({ items: [held(NOW)] })), ["work.resume"]);
	assert.deepEqual(verbs(run({ items: [held(NOW + 1)] })), []);
});

test("a parked proposal yields nothing before nextAt and one reopen, notice and shown at nextAt", () => {
	const parked = later(shownProposal(), { when: NOW }, { nowMs: NOW - HOUR, policy: DEFAULT_POLICY });
	const before = run({ proposals: [parked], nowMs: NOW - 1 });
	assert.deepEqual([verbs(before), keys(before), before.dockets], [[], [], []]);
	const at = run({ proposals: [parked] });
	assert.deepEqual(verbs(at), ["proposal.reopen", "proposal.shown"]);
	assert.deepEqual(keys(at), [`proposal:${parked.id}`]);
	assert.equal(at.commands[1].args.form, "full");
	assert.equal(at.commands[1].args.nextAt, NOW + GAP);
	assert.equal(reopenDue(parked, NOW).state, "open");
});

test("a new proposal and a rewritten one each reach the owner once with the latest revision", () => {
	const fresh = proposal();
	const first = run({ proposals: [fresh] });
	assert.deepEqual(keys(first), [`proposal:${fresh.id}`]);
	assert.equal(first.notices[0].body, "first words");
	assert.deepEqual(verbs(first), ["proposal.shown"]);
	const seen = applyShown(fresh, first);
	assert.deepEqual(keys(run({ proposals: [seen], last: first.last })), []);
	const rewritten = restate(seen, { form: "short", text: "t", speakable: "second words" }, { kind: "head" });
	const second = run({ proposals: [rewritten], last: first.last });
	assert.deepEqual(second.notices.map((notice) => notice.body), ["second words"]);
	assert.equal(second.commands[0].args.form, "short");
});

test("a parked proposal asked of the chief is only reopened at its time", () => {
	const asleep = later(proposal({ asked: "chief" }, { auto: true }), { when: NOW }, { nowMs: NOW - HOUR, policy: DEFAULT_POLICY });
	assert.deepEqual(verbs(run({ proposals: [asleep], nowMs: NOW - 1 })), []);
	// At noon and at midnight alike: nothing goes to the owner, so the quiet hours hold nothing back.
	for (const nowMs of [NOW, NOW + 12 * HOUR]) {
		const result = run({ proposals: [asleep], nowMs });
		assert.deepEqual(verbs(result), ["proposal.reopen"]);
		assert.deepEqual([result.notices, result.reminders, result.dockets], [[], [], []]);
	}
});

test("a proposal asked of the chief yields nothing for the owner", () => {
	const result = run({ proposals: [proposal({ asked: "chief" }, { auto: true })] });
	assert.deepEqual([result.commands, result.notices, result.reminders, result.dockets, result.telemetry], [[], [], [], [], []]);
});

test("a due proposal whose next form is short yields a revise docket for the head and no notice", () => {
	const due = shownProposal();
	const result = run({ proposals: [due] });
	assert.deepEqual([result.notices, result.commands], [[], []]);
	const [docket] = result.dockets;
	assert.deepEqual(
		[docket.kind, docket.personaId, docket.proposalId, docket.facts.form, docket.facts.to, docket.state, docket.attempt],
		["revise", "head-a", due.id, "short", "head-a", "queued", 0],
	);
	assert.match(docket.id, /^k-261209-[a-z0-9]{6}$/);
	assert.deepEqual(run({ proposals: [due], dockets: [docket], nowMs: NOW + GAP }).dockets, []);
	const ended = { ...docket, state: "done" };
	assert.deepEqual(run({ proposals: [due], dockets: [ended], nowMs: NOW + GAP - 1 }).dockets, []);
	assert.equal(run({ proposals: [due], dockets: [ended], nowMs: NOW + GAP }).dockets.length, 1);
});

test("a proposal outside the nudge window yields nothing", () => {
	const recent = shownProposal({ at: NOW - GAP + MIN, signal: "low_priority" });
	// 00:00 local is inside the quiet hours.
	const night = NOW + 12 * HOUR;
	for (const result of [run({ proposals: [recent] }), run({ proposals: [shownProposal({ signal: "low_priority" })], nowMs: night })]) {
		assert.deepEqual([result.commands, result.notices, result.reminders, result.dockets], [[], [], [], []]);
	}
});

test("the same guess twice in a row is delivered in two different forms", () => {
	const due = shownProposal({ signal: "low_priority", via: "voice" });
	const first = run({ proposals: [due] });
	assert.equal(first.commands[0].args.form, "timing");
	assert.equal(first.notices.length, 1);
	const next = applyShown(due, first);
	const second = run({ proposals: [next], nowMs: NOW + GAP, last: first.last });
	assert.equal(second.commands[0].args.form, "medium");
	// Last shown by push, so the other channel is the next conversation.
	assert.deepEqual([second.notices.length, second.reminders.length, second.commands[0].args.via], [0, 1, "voice"]);
	assert.match(second.reminders[0].key, /^proposal-p-/);
});

test("medium after a voice showing is a push", () => {
	let due = shownProposal({ signal: "low_priority", via: "voice" });
	due = markShown(due, { at: NOW - HOUR, via: "voice", nextAt: NOW, form: "timing" });
	const result = run({ proposals: [due] });
	assert.deepEqual([result.notices.length, result.reminders.length, result.commands[0].args.form, result.commands[0].args.via], [1, 0, "medium", "push"]);
});

test("a conflict proposal is shown again as timing or medium and never gets a revise docket", () => {
	// The disagree signal asks for the split form every time, which needs new text.
	let due = shownProposal({ family: "conflict", signal: "disagree" });
	let last;
	const forms = [];
	for (const nowMs of [NOW, NOW + GAP, NOW + 2 * GAP]) {
		const result = run({ proposals: [due], nowMs, last });
		assert.deepEqual([result.dockets, result.reminders], [[], []]);
		assert.deepEqual(keys(result), [`proposal:${due.id}`]);
		assert.deepEqual(verbs(result), ["proposal.shown"]);
		assert.equal(result.commands[0].args.via, "push");
		forms.push(result.commands[0].args.form);
		due = applyShown(due, result);
		last = result.last;
	}
	assert.deepEqual(forms, ["timing", "medium", "timing"]);
});

test("a legacy owner veto waits for its scheduled nudge, then only reminds", () => {
	const base = { ...shownProposal({ auto: true }), asked: "chief" };
	const veto = restate(base, { form: "default-veto", text: "t", speakable: "s" }, { kind: "head" });
	const nextAt = NOW + DEFAULT_POLICY.nudge.vetoMin * MIN;
	const seen = { ...markShown(veto, { at: NOW, via: "push", nextAt }), asked: "owner" };
	const early = run({ proposals: [seen], nowMs: nextAt - 1 });
	assert.deepEqual([early.commands, early.notices, early.reminders, early.dockets], [[], [], [], []]);
	const due = run({ proposals: [seen], nowMs: nextAt });
	assert.deepEqual(verbs(due), ["proposal.shown"]);
	assert.equal(due.reminders[0].key, `proposal-${seen.id}`);
});

test("a default-veto proposal whose veto window passed is answered with its default by the system", () => {
	const veto = restate({ ...shownProposal({ auto: true }), asked: "chief" }, { form: "default-veto", text: "t", speakable: "s" }, { kind: "head" });
	const seen = markShown(veto, { at: NOW, via: "push", nextAt: NOW + GAP });
	for (const nowMs of [NOW + DEFAULT_POLICY.nudge.vetoMin * MIN, NOW + 3 * HOUR]) {
		const result = run({ proposals: [seen], nowMs });
		assert.deepEqual(
			result.commands.map((command) => [command.verb, command.actor, command.args]),
			[["proposal.answer", { kind: "system", personaId: null }, { proposalId: seen.id, choice: "yes", via: "default" }]],
		);
		assert.deepEqual([result.notices, result.reminders, result.dockets], [[], [], []]);
	}
	assert.deepEqual(verbs(run({ proposals: [{ ...seen, state: "accepted" }], nowMs: NOW + 3 * HOUR })), []);
});

test("the default answer the sweep emits settles the proposal, so it is not emitted again", () => {
	const veto = restate({ ...shownProposal({ auto: true }), asked: "chief" }, { form: "default-veto", text: "t", speakable: "s" }, { kind: "head" });
	const seen = markShown(veto, { at: NOW, via: "push", nextAt: NOW + GAP });
	const nowMs = NOW + DEFAULT_POLICY.nudge.vetoMin * MIN;
	const first = run({ proposals: [seen], nowMs });
	const [{ args }] = only(first, "proposal.answer");
	const applied = answer(seen, args, { now: nowMs, policy: DEFAULT_POLICY });
	assert.equal(applied.ok, true);
	assert.deepEqual(verbs(run({ proposals: [applied.proposal], nowMs: nowMs + MIN, last: first.last })), []);
});

test("a shown legacy veto without a default returns to the nudge path", () => {
	const valid = restate({ ...shownProposal({ auto: true, signal: "asked_evidence" }), asked: "chief" }, { form: "default-veto", text: "t", speakable: "s" }, { kind: "head" });
	const shown = markShown(valid, { at: NOW, via: "push", nextAt: NOW + GAP });
	const legacy = { ...shown, asked: "owner", options: [], revisions: shown.revisions.map(({ options, ...revision }) => revision) };
	const result = run({ proposals: [legacy], nowMs: NOW + 2 * HOUR });
	assert.equal(only(result, "proposal.answer").length, 0);
	assert.equal(result.reminders[0].key, `proposal-${legacy.id}`);
	assert.equal(only(result, "proposal.shown")[0].args.form, "medium");
});

test("a done item without heardAt is noticed once per report and starts with the sender's name", () => {
	const items = [work({ state: "done", report: { speakable: "finished" } })];
	const events = [ev(5, "reported", NOW - HOUR)];
	const first = run({ items, events });
	assert.deepEqual(keys(first), ["report:w-261209-aaaaaa"]);
	assert.equal(first.notices[0].body, "Role A: finished");
	assert.deepEqual(keys(run({ items, events, last: first.last })), []);
	assert.equal(run({ items, events: [...events, ev(9, "reported", NOW)], last: first.last }).notices.length, 1);
	assert.deepEqual(keys(run({ items: [{ ...items[0], heardAt: NOW }], events })), []);
});

const eight = () => Array.from({ length: 8 }, (_, index) => proposal({}, { id: `p-261209-aaaaa${index}` }));

test("one sweep sends one counted notice and the next sweep sends the next", () => {
	let proposals = eight();
	const first = run({ proposals });
	assert.deepEqual(keys(first), [`proposal:${proposals[0].id}`]);
	assert.deepEqual(only(first, "proposal.shown").map((command) => command.args.proposalId), [proposals[0].id]);
	proposals = [applyShown(proposals[0], first), ...proposals.slice(1)];
	const second = run({ proposals, nowMs: NOW + MIN, last: first.last });
	assert.deepEqual(keys(second), [`proposal:${proposals[1].id}`]);
	assert.deepEqual(only(second, "proposal.shown").map((command) => command.args.proposalId), [proposals[1].id]);
});

test("among first notices the urgent one goes first, then the others in the sweep's order", () => {
	const items = [work({ state: "done", report: { speakable: "finished" } })];
	const topics = parked({ when: iso(NOW) });
	const fresh = proposal();
	const first = run({ items, topics, proposals: [fresh] });
	assert.deepEqual([keys(first), first.notices[0].urgency, first.reminders], [[`proposal:${fresh.id}`], "now", []]);
	const second = run({ items, topics, nowMs: NOW + MIN, last: first.last });
	assert.deepEqual([keys(second), second.reminders], [["report:w-261209-aaaaaa"], []]);
	const third = run({ items, topics, nowMs: NOW + 2 * MIN, last: second.last });
	assert.deepEqual([keys(third), third.reminders.length], [["topic:t-child"], 1]);
});

test("a never shown proposal takes the slot before a due re-nudge that stands earlier in the input", () => {
	const again = shownProposal({ signal: "low_priority", via: "voice" });
	const fresh = proposal({}, { id: "p-261209-bbbbbb" });
	const first = run({ proposals: [again, fresh] });
	assert.deepEqual(keys(first), [`proposal:${fresh.id}`]);
	assert.deepEqual(only(first, "proposal.shown").map((command) => command.args.proposalId), [fresh.id]);
	const second = run({ proposals: [again, applyShown(fresh, first)], nowMs: NOW + MIN, last: first.last });
	assert.deepEqual(keys(second), [`proposal:${again.id}`]);
	assert.deepEqual(only(second, "proposal.shown").map((command) => command.args.proposalId), [again.id]);
});

test("a first notice goes before an urgent re-nudge", () => {
	const again = shownProposal({ signal: "low_priority", via: "voice" });
	const items = [work({ state: "done", report: { speakable: "finished" } })];
	const first = run({ items, proposals: [again] });
	assert.deepEqual([keys(first), verbs(first)], [["report:w-261209-aaaaaa"], []]);
	const second = run({ items, proposals: [again], nowMs: NOW + MIN, last: first.last });
	assert.deepEqual(keys(second), [`proposal:${again.id}`]);
	assert.deepEqual(only(second, "proposal.shown").map((command) => command.args.proposalId), [again.id]);
});

test("of two due re-nudges the one shown longer ago goes first", () => {
	const newer = shownProposal({ signal: "low_priority", via: "voice" });
	const older = shownProposal({ signal: "low_priority", via: "voice", id: "p-261209-bbbbbb", at: NOW - 3 * HOUR });
	const result = run({ proposals: [newer, older] });
	assert.deepEqual(keys(result), [`proposal:${older.id}`]);
	assert.deepEqual(only(result, "proposal.shown").map((command) => command.args.proposalId), [older.id]);
});

test("the seventh notice of a local day and quiet-hour notices are held back and returned later", () => {
	let waiting = eight().slice(0, 7);
	let last;
	for (let index = 0; index < DEFAULT_POLICY.nudge.maxPerDay; index += 1) {
		const result = run({ proposals: waiting, nowMs: NOW + index * MIN, last });
		assert.equal(result.notices.length, 1);
		waiting = waiting.slice(1);
		last = result.last;
	}
	const capped = run({ proposals: waiting, nowMs: NOW + HOUR, last });
	assert.deepEqual([capped.notices, capped.commands], [[], []]);
	assert.deepEqual(keys(run({ proposals: waiting, nowMs: NOW + DAY, last: capped.last })), [`proposal:${waiting[0].id}`]);

	const items = [work({ state: "done", report: { speakable: "finished" } })];
	const night = run({ items, proposals: waiting, nowMs: NOW + 12 * HOUR });
	assert.deepEqual([night.notices, night.commands], [[], []]);
	const morning = run({ items, proposals: waiting, nowMs: NOW + DAY, last: night.last });
	assert.deepEqual(keys(morning), [`proposal:${waiting[0].id}`]);
	assert.deepEqual(keys(run({ items, nowMs: NOW + DAY + MIN, last: morning.last })), ["report:w-261209-aaaaaa"]);
});

test("budget warn creates one demand docket per scope and period", () => {
	const usage = { personas: { "role-a": 16, chief: 19 }, orgs: { acme: 10, beta: 85 } };
	const first = run({ usage });
	assert.deepEqual(
		first.dockets.map((docket) => [docket.kind, docket.personaId, docket.subject.id, docket.facts.defect, docket.facts.scope.id]),
		[["demand", "head-b", "beta", "budget", "beta"], ["demand", "head-a", "acme", "budget", "role-a"]],
	);
	assert.equal(first.dockets[0].facts.period, periodStart(NOW, 540));
	assert.deepEqual(run({ usage, nowMs: NOW + HOUR, last: first.last }).dockets, []);
	assert.equal(run({ usage, nowMs: NOW + 7 * DAY, last: first.last }).dockets.length, 2);
	assert.deepEqual(run({ usage: { personas: { "role-a": 20 }, orgs: {} } }).dockets, []);
});

test("a calendar conflict across organizations opens one owner proposal per pair", () => {
	const slot = (id, orgId) => ({ id, org: orgId, start: iso(NOW), end: iso(NOW + HOUR), title: id });
	const calendar = { v: 1, items: [slot("a1", "acme"), slot("a2", "acme"), slot("b1", "beta")] };
	const first = run({ calendar });
	assert.deepEqual(verbs(first), ["proposal.open", "proposal.open"]);
	for (const { args } of first.commands) {
		assert.equal(args.family, "conflict");
		assert.deepEqual(args.options.map((option) => option.value), ["keep", "drop"]);
		assert.equal(args.options[1].args.id, "b1");
		assert.equal(classify(args.effect, DEFAULT_POLICY), "owner");
	}
	assert.notEqual(first.commands[0].commandId, first.commands[1].commandId);
	assert.deepEqual(verbs(run({ calendar, last: first.last })), []);
});

test("a conflict with a slot that has no title names its organization, not the slot's id", () => {
	const slot = (id, orgId, title) => ({ id, org: orgId, start: iso(NOW), end: iso(NOW + HOUR), title });
	const result = run({ calendar: { v: 1, items: [slot("slot-x9", "far", ""), slot("b1", "beta", "launch")] } });
	const [{ args }] = result.commands.filter((command) => command.verb === "proposal.open");
	assert.ok(!args.question.includes("slot-x9"), args.question);
	assert.ok(args.question.includes("far"), args.question);
});

test("an idle organization yields exactly one demand per staleHours", () => {
	const goalsByOrg = { acme: [{ id: "g1", state: "open" }], beta: [{ id: "g2", state: "met" }], far: [{ id: "g3", state: "open" }] };
	const first = run({ goalsByOrg });
	assert.deepEqual(first.dockets.map((docket) => [docket.personaId, docket.subject.id, docket.facts.defect]), [["head-a", "acme", "idle"]]);
	assert.deepEqual(run({ goalsByOrg, nowMs: NOW + HOUR, last: first.last }).dockets, []);
	assert.equal(run({ goalsByOrg, nowMs: NOW + STALE, last: first.last }).dockets.length, 1);
	assert.deepEqual(run({ goalsByOrg, items: [work()] }).dockets, []);
	const done = [work({ state: "done" })];
	assert.deepEqual(run({ goalsByOrg, items: done, events: [ev(1, "done", NOW - STALE + 1)] }).dockets, []);
	assert.equal(run({ goalsByOrg, items: done, events: [ev(1, "done", NOW - STALE)] }).dockets.length, 1);
});

function parked(resume, at = NOW - HOUR) {
	return [
		{ seq: 1, at, move: "open", id: "t-root", title: "root" },
		{ seq: 2, at, move: "branch", id: "t-child", parent: "t-root", title: "child" },
		{ seq: 3, at, move: "park", id: "t-child", resume },
	];
}

test("a parked topic whose time passed yields one reminder and one notice, once", () => {
	const topics = parked({ when: iso(NOW) });
	const first = run({ topics });
	assert.deepEqual(keys(first), ["topic:t-child"]);
	assert.deepEqual(first.reminders.map((reminder) => [reminder.key, reminder.from.personaId]), [["topic-t-child", "chief"]]);
	const again = run({ topics, nowMs: NOW + 3 * DAY, last: first.last });
	assert.deepEqual([again.notices, again.reminders], [[], []]);
	assert.deepEqual(run({ topics, nowMs: NOW - 1 }).reminders, []);
	const night = run({ topics, nowMs: NOW + 12 * HOUR });
	assert.deepEqual([night.notices, night.reminders], [[], []]);
});

test("a parked topic resurfaces when its linked record is fulfilled", () => {
	const byWork = parked({ condition: "c", linked: { type: "work", id: "w-261209-aaaaaa" } });
	assert.equal(run({ topics: byWork, items: [work()] }).reminders.length, 0);
	assert.equal(run({ topics: byWork, items: [work({ state: "done", heardAt: NOW })] }).reminders.length, 1);
	const byProposal = parked({ condition: "c", linked: { type: "proposal", id: "p-261209-aaaaaa" } });
	assert.equal(run({ topics: byProposal, proposals: [proposal({ asked: "chief" })] }).reminders.length, 0);
	assert.equal(run({ topics: byProposal, proposals: [proposal({ state: "accepted" })] }).reminders.length, 1);
});

test("a topic parked on free text alone is reminded every parkedDays without a notice", () => {
	const period = DEFAULT_POLICY.nudge.parkedDays * DAY;
	const topics = parked({ condition: "when it rains" }, NOW - period);
	assert.deepEqual(run({ topics, nowMs: NOW - 1 }).reminders, []);
	const first = run({ topics });
	assert.deepEqual([first.reminders.length, first.notices.length], [1, 0]);
	assert.equal(run({ topics, nowMs: NOW + period - 1, last: first.last }).reminders.length, 0);
	assert.equal(run({ topics, nowMs: NOW + period, last: first.last }).reminders.length, 1);
	const resumed = [...topics, { seq: 4, at: NOW, move: "resume", id: "t-child" }];
	assert.equal(run({ topics: resumed, nowMs: NOW + period }).reminders.length, 0);
});

test("owner.blocked is emitted once per local day while a decision waits on the owner", () => {
	const proposals = [shownProposal(), later(shownProposal({ id: "p-261209-bbbbbb" }), { when: NOW + 3 * DAY }, { nowMs: NOW, policy: DEFAULT_POLICY })];
	const first = run({ proposals });
	assert.deepEqual(first.telemetry, [{ at: NOW, event: "owner.blocked", measures: { waitedMs: 4 * HOUR, count: 2 } }]);
	// NOW is 12:00 local, so the local day changes twelve hours later.
	const sameDay = run({ proposals, nowMs: NOW + 12 * HOUR - 1, last: first.last });
	assert.deepEqual(sameDay.telemetry, []);
	const nextDay = run({ proposals, nowMs: NOW + 12 * HOUR, last: sameDay.last });
	assert.deepEqual(nextDay.telemetry.map((event) => event.measures), [{ waitedMs: 28 * HOUR, count: 2 }]);
	assert.deepEqual(run({ proposals, nowMs: NOW + 13 * HOUR, last: nextDay.last }).telemetry, []);
	// A day on which nothing waits records nothing, and does not use up the day.
	const idle = run({ proposals: [proposal({ asked: "chief" })], nowMs: NOW + DAY, last: first.last });
	assert.deepEqual(idle.telemetry, []);
	assert.equal(run({ proposals, nowMs: NOW + DAY, last: idle.last }).telemetry.length, 1);
});

test("last.issued forgets the subjects that left the inputs", () => {
	const slot = (id, orgId) => ({ id, org: orgId, start: iso(NOW), end: iso(NOW + HOUR), title: id });
	const input = {
		items: [
			work({ state: "active", due: iso(NOW - MIN) }),
			work({ id: "w-261209-bbbbbb", due: iso(NOW + HOUR) }),
			work({ id: "w-261209-cccccc", state: "done", report: { speakable: "s" } }),
		],
		events: [ev(1, "acked", NOW - STALE)],
		// Parked on free text: its mark needs no notice, which the report takes in this sweep.
		topics: parked({ condition: "c" }, NOW - DEFAULT_POLICY.nudge.parkedDays * DAY),
		calendar: { v: 1, items: [slot("a1", "acme"), slot("b1", "beta")] },
		usage: { personas: { "role-a": 17 }, orgs: { beta: 85 } },
		goalsByOrg: { beta: [{ id: "g", state: "open" }] },
	};
	const first = run(input);
	assert.equal(Object.keys(first.last.issued).length, 9);
	assert.deepEqual(run({ ...input, nowMs: NOW + MIN, last: first.last }).last.issued, first.last.issued);
	const empty = run({ registry: { ...REGISTRY, orgs: [], personas: [REGISTRY.personas[0]] }, nowMs: NOW + MIN, last: first.last });
	assert.deepEqual(empty.last.issued, {});
});

test("the same sweep twice on unchanged input returns equal output and leaves the input alone", () => {
	const input = {
		items: [work({ state: "active", due: iso(NOW - MIN) }), work({ id: "w-261209-bbbbbb", state: "done", report: { speakable: "s" } })],
		events: [ev(1, "acked", NOW - STALE)],
		proposals: [shownProposal(), proposal({}, { id: "p-261209-bbbbbb" })],
		topics: parked({ when: iso(NOW) }),
		usage: { personas: { "role-a": 17 }, orgs: {} },
		goalsByOrg: { beta: [{ id: "g", state: "open" }] },
		last: { issued: {}, pushes: [NOW - HOUR], blockedDay: null },
	};
	const before = structuredClone(input);
	assert.deepEqual(run(input), run(input));
	assert.deepEqual(input, before);
});

const AUTO_POLICY = { ...DEFAULT_POLICY, nudge: { ...DEFAULT_POLICY.nudge, quiet: "auto" } };
const ROUTINE = {
	known: true,
	tz: "+09:00",
	quiet: Array.from({ length: 24 }, (_, hour) => hour >= 6 && hour < 9),
	channels: { here: { hours: Array.from({ length: 24 }, (_, hour) => hour === 4 || hour === 5 || hour >= 13) } },
};

test("a quiet routine hour holds a decision until the first sweep outside quiet", () => {
	const fresh = proposal();
	const input = { proposals: [fresh], policy: AUTO_POLICY, routine: ROUTINE };
	const end = NOW - 3 * HOUR;
	const held = run({ ...input, nowMs: end - 1 });
	assert.deepEqual([keys(held), only(held, "proposal.shown"), held.last.pushes], [[], [], []]);
	assert.deepEqual(keys(run({ ...input, nowMs: end, last: held.last })), [`proposal:${fresh.id}`]);
});

test("an active 04:00 allows a decision through the sweep", () => {
	const fresh = proposal();
	const result = run({ proposals: [fresh], policy: AUTO_POLICY, routine: ROUTINE, nowMs: NOW - 8 * HOUR });
	assert.deepEqual(keys(result), [`proposal:${fresh.id}`]);
});

test("an inactive nonquiet hour holds a finished report while allowing a decision", () => {
	const fresh = proposal();
	const items = [work({ state: "done", report: { speakable: "finished" } })];
	const input = { items, policy: AUTO_POLICY, routine: ROUTINE };
	const first = run({ ...input, proposals: [fresh] });
	assert.deepEqual(keys(first), [`proposal:${fresh.id}`]);
	const held = run({ ...input, last: first.last });
	assert.deepEqual(keys(held), []);
	assert.deepEqual(keys(run({ ...input, nowMs: NOW + HOUR, last: held.last })), [`report:${items[0].id}`]);
});

test("showing a card at 05:30 sets its next time after the routine quiet hours", () => {
	const result = run({ proposals: [proposal()], policy: AUTO_POLICY, routine: ROUTINE, nowMs: NOW - 6.5 * HOUR });
	assert.deepEqual(only(result, "proposal.shown").map(({ args }) => args.nextAt), [NOW - 3 * HOUR]);
});
