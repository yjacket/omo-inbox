import test from "node:test";
import assert from "node:assert/strict";
import { applyWork, createItem } from "../src/org/work.mjs";

const NOW = 1_765_000_000_000;

const personas = {
	"head-a": { id: "head-a", org: "acme", kind: "head", state: "active" },
	"role-a": { id: "role-a", org: "acme", kind: "role", state: "active" },
	"role-b": { id: "role-b", org: "acme", kind: "role", state: "active" },
	"role-draining": { id: "role-draining", org: "acme", kind: "role", state: "draining" },
	"role-remote": { id: "role-remote", org: "other", kind: "role", state: "active" },
};

const owner = { kind: "owner" };
const system = { kind: "system" };
const chief = { kind: "chief", personaId: "chief" };
const head = { kind: "head", personaId: "head-a" };
const roleA = { kind: "role", personaId: "role-a" };
const roleB = { kind: "role", personaId: "role-b" };

let ids = 0;
function makeId(prefix) {
	ids += 1;
	return `${prefix}-261207-${String(ids).padStart(6, "0")}`;
}

function ctx(extra = {}) {
	return {
		now: NOW,
		personas: (id) => personas[id] ?? null,
		headOf: (org) => (org === "acme" ? "head-a" : null),
		mayProxy: false,
		children: () => [],
		makeId,
		...extra,
	};
}

function command(verb, args = {}, extra = {}) {
	return { verb, args, commandId: `cmd-${verb}-${ids}`, ...extra };
}

function run(item, verb, args, actor, extraCtx) {
	return applyWork(item, command(verb, args), actor, ctx(extraCtx));
}

function newItem(extra = {}) {
	return createItem(
		{
			to: { org: "acme", personaId: "head-a" },
			title: "Write the monthly report",
			body: "Write it for the owner.",
			why: "The owner asked.",
			doneWhen: ["draft written", "reviewed"],
			due: null,
			reversible: "yes",
			requested: "head-a",
			...extra,
		},
		{ now: NOW, makeId },
	);
}

function types(result) {
	return result.events.map((event) => event.type);
}

function codeOf(fn) {
	try {
		fn();
	} catch (error) {
		return error.code;
	}
	return null;
}

function goodReport(extra = {}) {
	return {
		summary: "The report is written.",
		speakable: "The report is written and reviewed.",
		evidence: [{ kind: "work", ref: "w-261207-done01" }],
		doneWhen: [
			{ criterion: "draft written", met: true, evidence: "doc-1" },
			{ criterion: "reviewed", met: true, evidence: "review-1" },
		],
		asks: [],
		...extra,
	};
}

function atReady() {
	return run(newItem(), "confirm", {}, owner).item;
}

function atRouted() {
	return run(atReady(), "route", {}, system).item;
}

function atAssigned(assignee = "role-a", sessionId = "s-1") {
	const item = run(atRouted(), "assign", { assignee }, head).item;
	return run(item, "deliver", { sessionId }, system).item;
}

function atActive(assignee = "role-a", sessionId = "s-1") {
	const item = atAssigned(assignee, sessionId);
	return run(item, "ack", {}, assignee === "role-a" ? roleA : roleB).item;
}

function atCheck() {
	const item = atActive();
	return run(item, "report", { report: goodReport() }, roleA).item;
}

test("createItem starts an intake item with the draft fields", () => {
	const item = newItem();
	assert.equal(item.state, "intake");
	assert.equal(item.org, "acme");
	assert.equal(item.rev, 1);
	assert.equal(item.assignee, null);
	assert.equal(item.sessionId, null);
	assert.deepEqual(item.doneWhen, ["draft written", "reviewed"]);
	assert.equal(item.createdAt, NOW);
});

test("createItem and applyWork take the caller's clock as given", () => {
	const at = 1_700_000_123_456;
	const item = createItem({ to: { org: "acme" }, title: "t", doneWhen: [] }, { now: at, makeId });
	assert.equal(item.createdAt, at);
	const routed = applyWork({ ...item, state: "ready" }, command("route"), system, ctx({ now: at + 5 }));
	assert.equal(routed.item.updatedAt, at + 5);
	assert.equal(routed.events[0].at, at + 5);
});

test("split mints its child ids through ctx.makeId with the ctx clock", () => {
	const calls = [];
	const split = run(
		atRouted(),
		"split",
		{ children: [{ title: "Only", covers: ["draft written", "reviewed"] }] },
		head,
		{
			makeId: (prefix, at) => {
				calls.push([prefix, at]);
				return `${prefix}-261207-child01`;
			},
		},
	);
	assert.deepEqual(calls, [["w", NOW]]);
	assert.equal(split.created.length, 1);
	assert.equal(split.created[0].id, "w-261207-child01");
	assert.equal(split.item.children[0].id, "w-261207-child01");
});

test("confirm route assign deliver ack report check accept reaches done in event order", () => {
	const seen = [];
	let result = run(newItem(), "confirm", {}, owner);
	seen.push(...types(result));
	let item = result.item;
	assert.equal(item.state, "ready");

	result = run(item, "route", {}, system);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.state, "routed");
	assert.equal(item.head, "head-a");

	result = run(item, "assign", { assignee: "role-a" }, head);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.state, "assigned");

	result = run(item, "deliver", { sessionId: "s-1" }, system);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.sessionId, "s-1");

	result = run(item, "ack", {}, roleA);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.state, "active");

	result = run(item, "report", { report: goodReport() }, roleA);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.state, "check");

	result = run(item, "check", { accept: true }, head);
	seen.push(...types(result));
	item = result.item;
	assert.equal(item.state, "done");
	assert.deepEqual(seen, ["confirmed", "routed", "assigned", "delivered", "acked", "reported", "checked", "done"]);
	assert.deepEqual(result.events.map((event) => event.workId), [item.id, item.id]);
});

test("a report with asks reaches decide and an owner decide reaches done", () => {
	let item = atActive();
	item = run(item, "report", { report: goodReport({ asks: [{ id: "faq-1", question: "Ship now?" }] }) }, roleA).item;
	item = run(item, "check", { accept: true }, head).item;
	assert.equal(item.state, "decide");
	const decided = run(item, "decide", {}, owner);
	assert.equal(decided.item.state, "done");
	assert.deepEqual(types(decided), ["decided", "done"]);
});

test("coord then assign returns to assigned and resolves the coordination", () => {
	let item = atActive();
	item = run(item, "coord", { need: "access", reason: "outside my boundary" }, roleA).item;
	assert.equal(item.state, "coord");
	assert.equal(item.sessionId, "s-1");
	const assigned = run(item, "assign", { assignee: "role-b" }, head);
	assert.equal(assigned.item.state, "assigned");
	assert.equal(assigned.item.assignee, "role-b");
	assert.equal(assigned.item.sessionId, null);
	assert.deepEqual(types(assigned), ["coord_resolved", "assigned"]);
});

test("check with accept false returns to assigned and records the gap", () => {
	const item = atCheck();
	const checked = run(item, "check", { accept: false, gap: "the review is missing" }, head);
	assert.equal(checked.item.state, "assigned");
	assert.equal(checked.item.report.summary, "The report is written.");
	assert.equal(checked.events[0].type, "checked");
	assert.equal(checked.events[0].data.gap, "the review is missing");
});

test("a role actor calling assign gets forbidden", () => {
	const item = atRouted();
	assert.equal(codeOf(() => run(item, "assign", { assignee: "role-a" }, roleA)), "forbidden");
	assert.equal(codeOf(() => run(item, "assign", { assignee: "role-a" }, chief)), "forbidden");
});

test("a head calling cancel gets forbidden", () => {
	const item = atActive();
	assert.equal(codeOf(() => run(item, "cancel", {}, head)), "forbidden");
	const cancelled = run(item, "cancel", {}, owner);
	assert.equal(cancelled.item.state, "cancelled");
	assert.deepEqual(types(cancelled), ["cancelled"]);
});

test("a report without speakable gets bad_report", () => {
	const item = atActive();
	const report = goodReport({ speakable: "   " });
	assert.equal(codeOf(() => run(item, "report", { report }, roleA)), "bad_report");
	const missing = goodReport();
	delete missing.speakable;
	assert.equal(codeOf(() => run(item, "report", { report: missing }, roleA)), "bad_report");
});

test("an accept on a report with an unmet criterion gets no_evidence", () => {
	const unmet = goodReport();
	unmet.doneWhen[1] = { criterion: "reviewed", met: false, evidence: "review-1" };
	let item = atActive();
	item = run(item, "report", { report: unmet }, roleA).item;
	assert.equal(codeOf(() => run(item, "check", { accept: true }, head)), "no_evidence");

	const empty = goodReport();
	empty.doneWhen[1] = { criterion: "reviewed", met: true, evidence: "" };
	item = run(atActive(), "report", { report: empty }, roleA).item;
	assert.equal(item.report.doneWhen[1].evidenceStatus, "invalid");
	assert.equal(codeOf(() => run(item, "check", { accept: true }, head)), "no_evidence");
});

test("an assign to another persona clears sessionId", () => {
	const item = atActive();
	const assigned = run(item, "assign", { assignee: "role-b" }, head);
	assert.equal(assigned.item.sessionId, null);
	assert.equal(assigned.item.assignee, "role-b");
});

test("an assign refuses a persona that is not an active member of the organization", () => {
	const item = atRouted();
	assert.equal(codeOf(() => run(item, "assign", { assignee: "role-draining" }, head)), "bad_assignee");
	assert.equal(codeOf(() => run(item, "assign", { assignee: "role-remote" }, head)), "bad_assignee");
	assert.equal(codeOf(() => run(item, "assign", { assignee: "nobody" }, head)), "bad_assignee");
});

test("heard sets heardAt on a decided or done item", () => {
	const done = run(atCheck(), "check", { accept: true }, head).item;
	assert.equal(done.state, "done");
	const heard = run(done, "heard", {}, owner);
	assert.equal(heard.item.heardAt, NOW);
	assert.equal(heard.item.state, "done");
	assert.deepEqual(types(heard), ["heard"]);
	const decide = run(run(atActive(), "report", { report: goodReport({ asks: [{ id: "q1" }] }) }, roleA).item, "check", { accept: true }, head).item;
	assert.equal(run(decide, "heard", {}, owner).item.heardAt, NOW);
});

test("a wrong expectRev gets stale", () => {
	const item = atReady();
	const error = codeOf(() => applyWork(item, command("route", {}, { expectRev: item.rev + 1 }), system, ctx()));
	assert.equal(error, "stale");
});

test("split holds the parent with routed children and join moves it to check", () => {
	const parent = atRouted();
	const split = run(
		parent,
		"split",
		{
			children: [
				{ title: "Write", body: "Write it.", doneWhen: ["draft written"], covers: ["draft written"] },
				{ title: "Review", body: "Review it.", doneWhen: ["reviewed"], covers: ["reviewed"] },
			],
		},
		head,
		{ makeId },
	);
	assert.equal(split.item.state, "hold");
	assert.deepEqual(split.item.hold, { reason: "split", wake: null, from: "routed" });
	assert.equal(split.item.children.length, 2);
	assert.equal(split.created.length, 2);
	assert.deepEqual(types(split), ["split"]);
	assert.deepEqual(split.item.children.map((entry) => entry.id), split.created.map((child) => child.id));
	for (const child of split.created) {
		assert.equal(child.state, "routed");
		assert.equal(child.parent, parent.id);
		assert.equal(child.head, "head-a");
	}

	const kids = split.created.map((child) => ({
		...child,
		state: "done",
		report: { speakable: `Finished ${child.title}.` },
	}));
	const joined = run(split.item, "join", {}, system, { children: () => kids });
	assert.equal(joined.item.state, "check");
	assert.equal(joined.item.hold, null);
	assert.deepEqual(types(joined), ["joined"]);
	assert.equal(joined.item.report.doneWhen.length, 2);
	assert.ok(joined.item.report.doneWhen.every((entry) => entry.met === true));
	assert.deepEqual(joined.item.report.doneWhen[0].evidence, [split.created[0].id]);
	assert.match(joined.item.report.speakable, /Finished Write\./);
	assert.deepEqual(joined.item.report.evidence, [
		{ kind: "work", ref: split.created[0].id },
		{ kind: "work", ref: split.created[1].id },
	]);
});

test("a split that leaves a parent criterion uncovered gets bad_split", () => {
	const parent = atRouted();
	assert.equal(
		codeOf(() =>
			run(
				parent,
				"split",
				{ children: [{ title: "Write", body: "Write it.", doneWhen: ["draft written"], covers: ["draft written"] }] },
				head,
			),
		),
		"bad_split",
	);
	assert.equal(
		codeOf(() => run(parent, "split", { children: [] }, head)),
		"bad_split",
	);
});

test("join refuses while a child is still open", () => {
	const split = run(
		atRouted(),
		"split",
		{ children: [{ title: "One", covers: ["draft written", "reviewed"] }] },
		head,
		{ makeId },
	);
	const kids = split.created.map((child) => ({ ...child, state: "active" }));
	assert.equal(codeOf(() => run(split.item, "join", {}, system, { children: () => kids })), "bad_state");
});

test("deliver on an active item keeps it active and records resume true", () => {
	const item = atActive();
	const delivered = run(item, "deliver", { sessionId: "s-1", resume: true }, system);
	assert.equal(delivered.item.state, "active");
	assert.equal(delivered.item.sessionId, "s-1");
	assert.equal(delivered.events[0].type, "delivered");
	assert.equal(delivered.events[0].data.resume, true);
});

test("a decide by system is accepted only with mayProxy", () => {
	const decide = run(
		run(atActive(), "report", { report: goodReport({ asks: [{ id: "q1" }] }) }, roleA).item,
		"check",
		{ accept: true },
		head,
	).item;
	assert.equal(decide.state, "decide");
	assert.equal(codeOf(() => run(decide, "decide", {}, system)), "forbidden");
	assert.equal(codeOf(() => run(decide, "decide", {}, chief)), "forbidden");
	const proxied = run(decide, "decide", {}, system, { mayProxy: true });
	assert.equal(proxied.item.state, "done");
});

test("a decide with rework sends the item back to assigned", () => {
	const item = run(
		run(atActive(), "report", { report: goodReport({ asks: [{ id: "q1" }] }) }, roleA).item,
		"check",
		{ accept: true },
		head,
	).item;
	const reworked = run(item, "decide", { rework: true }, owner);
	assert.equal(reworked.item.state, "assigned");
	assert.equal(reworked.item.assignee, "role-a");
	assert.deepEqual(types(reworked), ["decided"]);
});

test("reassign without a successor returns the item to routed", () => {
	const item = atAssigned();
	const reassigned = run(item, "reassign", {}, system);
	assert.equal(reassigned.item.state, "routed");
	assert.equal(reassigned.item.assignee, null);
	assert.equal(reassigned.item.sessionId, null);
	assert.deepEqual(types(reassigned), ["reassigned"]);
	assert.equal(reassigned.events[0].data.from, "role-a");
	assert.equal(reassigned.events[0].data.to, null);
});

test("reassign sets the new assignee and clears sessionId", () => {
	const item = atAssigned();
	const reassigned = run(item, "reassign", { assignee: "role-b" }, system);
	assert.equal(reassigned.item.state, "assigned");
	assert.equal(reassigned.item.assignee, "role-b");
	assert.equal(reassigned.item.sessionId, null);
	assert.equal(reassigned.events[0].data.to, "role-b");
});

test("hold then resume returns to the remembered state", () => {
	const item = atActive();
	const held = run(item, "hold", { reason: "budget", wake: "next period" }, head);
	assert.equal(held.item.state, "hold");
	assert.deepEqual(held.item.hold, { reason: "budget", wake: "next period", from: "active" });
	assert.deepEqual(types(held), ["held"]);
	const resumed = run(held.item, "resume", {}, owner);
	assert.equal(resumed.item.state, "active");
	assert.equal(resumed.item.hold, null);
	assert.deepEqual(types(resumed), ["resumed"]);
});

test("an ack by the assignee on an active item is a no-op and by another persona forbidden", () => {
	const item = atActive();
	const acked = run(item, "ack", {}, roleA);
	assert.equal(acked.item, item);
	assert.deepEqual(acked.events, []);
	assert.deepEqual(acked.created, []);
	assert.equal(acked.item.rev, item.rev);
	assert.equal(codeOf(() => run(item, "ack", {}, roleB)), "forbidden");
});

test("demand, remind, overdue and note add an event without a state change", () => {
	const item = atActive();
	for (const [verb, actor] of [
		["demand", chief],
		["remind", system],
		["overdue", system],
		["note", roleA],
	]) {
		const result = run(item, verb, { to: "role-a", text: "look again" }, actor);
		assert.equal(result.item.state, item.state);
		assert.equal(result.item.rev, item.rev + 1);
		assert.equal(result.events.length, 1);
		assert.equal(result.events[0].data.to, "role-a");
	}
	assert.equal(codeOf(() => run(item, "demand", { to: "head-a" }, roleA)), "forbidden");
});

test("progress may carry nextCheck", () => {
	const item = atActive();
	const result = run(item, "progress", { nextCheck: NOW + 60_000 }, roleA);
	assert.equal(result.item.state, "active");
	assert.equal(result.item.nextCheck, NOW + 60_000);
	assert.equal(result.events[0].type, "progress");
});

test("a progress event keeps the assignee's text", () => {
	const result = run(atActive(), "progress", { text: "halfway", nextCheck: NOW + 60_000 }, roleA);
	assert.deepEqual(result.events[0].data, { text: "halfway", nextCheck: NOW + 60_000 });
});

test("progress refuses a nextCheck that is not epoch milliseconds", () => {
	assert.throws(
		() => run(atActive(), "progress", { nextCheck: "2026-12-08T12:00:01.000Z" }, roleA),
		(error) => error.code === "bad_next_check",
	);
	assert.equal(run(atActive(), "progress", { nextCheck: null }, roleA).item.nextCheck, null);
});

test("an assign may name the goal the item serves", () => {
	const assigned = run(atRouted(), "assign", { assignee: "role-a", goalId: "g1" }, head);
	assert.equal(assigned.item.goalId, "g1");
	const again = run({ ...assigned.item, state: "active" }, "assign", { assignee: "role-b" }, head);
	assert.equal(again.item.goalId, "g1");
});
