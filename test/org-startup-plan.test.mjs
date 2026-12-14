import assert from "node:assert/strict";
import test from "node:test";
import { planStartup, startupView } from "../src/org/startup.mjs";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const STATE = { v: 1, epoch: 2, since: NOW - 50, held: null, noticed: {} };
const CHIEF = { kind: "chief", id: "chief", state: "active" };
const CONSULTANT = { kind: "consultant", id: "advisor", state: "active" };
const PLAN = { id: "p-one", family: "orgplan", state: "open", revisions: [{ n: 2 }] };
const input = ({ orgs = [], personas = [CHIEF], proposals = [], dockets = [], state = null, nowMs = NOW } = {}) =>
	({ registry: { orgs, personas }, proposals, dockets, state, nowMs });
const survey = (state = "done", createdAt = STATE.since) => ({ kind: "survey", state, createdAt });
const keys = (out) => out.notices.map(({ key }) => key);

test("zero local teams create a survey docket for the chief and a survey notice", () => {
	const out = planStartup(input({ orgs: [{ remote: { id: "other" } }] }));
	assert.deepEqual(out.state, { v: 1, epoch: 1, since: NOW, held: null, noticed: {} });
	assert.deepEqual(out.view, { stage: "survey", held: null, epoch: 1, since: NOW, round: 1, consultantId: null, proposalId: null });
	assert.equal(out.observe, "force");
	assert.equal(out.dockets.length, 1);
	assert.match(out.dockets[0].id, /^k-261214-[a-z0-9]{6}$/);
	assert.deepEqual(out.dockets[0], {
		id: out.dockets[0].id, kind: "survey", org: "office", personaId: "chief", workId: null,
		subject: { type: "startup", id: "survey" }, proposalId: null, facts: { epoch: 1, round: 1 },
		attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: NOW, result: null,
	});
	assert.deepEqual(keys(out), ["startup:survey:1"]);
	assert.equal(out.notices[0].urgency, "soon");
	assert.equal(out.notices[0].href, "/org#startup");
});

test("an open survey docket prevents a second one", () => {
	for (const state of ["queued", "launched"]) {
		const out = planStartup(input({ state: STATE, dockets: [survey(state)] }));
		assert.deepEqual(out.dockets, []);
		assert.equal(out.observe, "daily");
	}
});

test("a local team and no consultant leaves no view, docket, state or notice", () => {
	assert.deepEqual(planStartup(input({ orgs: [{ remote: null }] })),
		{ view: null, state: null, dockets: [], notices: [], observe: "daily" });
});

test("a survey ended since progress starts the next round", () => {
	const out = planStartup(input({ state: STATE, dockets: [survey(), survey("failed", STATE.since - 1)] }));
	assert.equal(out.view.round, 2);
	assert.deepEqual(out.dockets[0].facts, { epoch: 2, round: 2 });
});

test("three ended rounds stall, offer a notice and create no docket", () => {
	const out = planStartup(input({ state: STATE, dockets: [survey(), survey("failed"), survey()] }));
	assert.equal(out.state.held, "stalled");
	assert.equal(out.view.held, "stalled");
	assert.equal(out.view.round, 4);
	assert.deepEqual(out.dockets, []);
	assert.ok(keys(out).includes("startup:stalled:2"));
	assert.equal(out.notices.find(({ key }) => key === "startup:stalled:2").urgency, "now");
	assert.equal(STATE.held, null);
	assert.ok(keys(planStartup(input({ state: out.state }))).includes("startup:stalled:2"));
});

test("an active consultant without a plan gets a consult docket and notice", () => {
	const out = planStartup(input({ personas: [CHIEF, CONSULTANT], state: STATE }));
	assert.equal(out.view.stage, "consult");
	assert.equal(out.view.consultantId, CONSULTANT.id);
	assert.equal(out.dockets[0].personaId, CONSULTANT.id);
	assert.deepEqual(out.dockets[0].subject, { type: "startup", id: "consult" });
	assert.equal(out.dockets[0].kind, "consult");
	assert.deepEqual(keys(out), ["startup:consultant:advisor"]);
	assert.equal(out.observe, "daily");
});

test("an open or parked orgplan waits for the owner and creates nothing", () => {
	for (const state of ["open", "parked"]) {
		const out = planStartup(input({ proposals: [{ ...PLAN, state }], state: STATE }));
		assert.equal(out.view.stage, "plan");
		assert.equal(out.view.proposalId, PLAN.id);
		assert.deepEqual(out.dockets, []);
		assert.deepEqual(out.notices, []);
	}
});

test("a revising orgplan whose revise docket ended gets a new revise docket", () => {
	const out = planStartup(input({
		personas: [CHIEF, CONSULTANT], state: STATE, proposals: [{ ...PLAN, state: "revising" }],
		dockets: [
			{ kind: "revise", subject: { id: "different" }, state: "launched", createdAt: NOW },
			{ kind: "revise", subject: { id: PLAN.id }, state: "failed", createdAt: NOW },
		],
	}));
	assert.equal(out.view.stage, "consult");
	assert.equal(out.view.round, 2);
	assert.equal(out.dockets.length, 1);
	assert.equal(out.dockets[0].kind, "revise");
	assert.equal(out.dockets[0].proposalId, PLAN.id);
	assert.deepEqual(out.dockets[0].subject, { type: "proposal", id: PLAN.id });
	assert.deepEqual(out.dockets[0].facts, { epoch: 2, round: 2, revision: 2 });
});

test("held rejected creates no docket", () => {
	const out = planStartup(input({ personas: [CHIEF, CONSULTANT], state: { ...STATE, held: "rejected" } }));
	assert.equal(out.view.held, "rejected");
	assert.deepEqual(out.dockets, []);
	assert.equal(out.observe, "daily");
});

test("a notice whose key was marked is not offered again", () => {
	const state = { ...STATE, held: "stalled", noticed: { "startup:survey:2": NOW, "startup:stalled:2": NOW } };
	assert.deepEqual(planStartup(input({ state })).notices, []);
});

test("the same kind, epoch, since and round produce the same docket id", () => {
	const first = planStartup(input({ state: STATE })).dockets[0];
	const later = planStartup(input({ state: STATE, nowMs: NOW + 86_400_000 })).dockets[0];
	const next = planStartup(input({ state: STATE, dockets: [survey()] })).dockets[0];
	assert.equal(first.id, later.id);
	assert.notEqual(first.id, next.id);
	assert.notEqual(first.createdAt, later.createdAt);
});

test("the derived done stage hides the held flag", () => {
	assert.deepEqual(startupView(input({
		orgs: [{ remote: null }], personas: [CHIEF, { ...CONSULTANT, state: "retired" }],
		state: { ...STATE, held: "rejected" },
	})), { stage: "done", held: null, epoch: 2, since: STATE.since, round: 1, consultantId: null, proposalId: null });
});
