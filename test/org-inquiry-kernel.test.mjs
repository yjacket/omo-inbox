import assert from "node:assert/strict";
import test from "node:test";
import { routineSummary } from "../src/org/owner.mjs";
import { CHIEF, MIN, OWNER, ROUTINE, START, SUMMARY, SYSTEM, setup, world } from "./helpers/org-world.mjs";

const convId = "talk-1";
const intent = "plan it";
const talk = [{ role: "assistant", text: "hello" }, { role: "owner", text: "plan" }];
const request = { convId, intent, talk };
const text = "answer\n";
const inquiries = (w) => w.dockets().filter((d) => d.kind === "inquiry");
const items = (w) => w.kernel.query.inquiries({ convId });
const open = (w, patch, id) => w.ok(OWNER, "inquiry.open", { ...request, ...patch }, id);
/** Every docket record as stored: a refusal or a lookup leaves these unchanged (the command ledger keeps its receipt). */
const stored = (w) => JSON.stringify(w.dockets());

async function start(t, options) {
	const w = await setup(options);
	t.after(w.cleanup);
	return w;
}

async function launch(w) {
	const { docketId } = await open(w);
	await w.tick();
	const [d] = inquiries(w);
	assert.equal(d.state, "launched");
	return { docketId, actor: { ...CHIEF, sessionId: d.sessionId } };
}

test("handover queues owner facts, never a chief work order", async (t) => {
	const w = await start(t);
	const { draft } = await w.ok(OWNER, "work.draft", { to: "chief", title: "plan", body: intent });
	assert.equal(draft.refusal, "chief_cannot_receive_work");
	w.writeRoutine(ROUTINE);
	await w.ok(CHIEF, "owner.learn", { preferences: [{ text: "lists", evidence: ["a"] }], corrections: [{ text: "units", evidence: ["b"] }] });
	const result = await open(w, { via: "voice", intent: "plan   it " });
	const [d] = inquiries(w);
	assert.deepEqual(result, { docketId: d.id, state: "queued", existing: false });
	assert.deepEqual(inquiries(w), [{
		id: d.id, kind: "inquiry", org: "office", personaId: "chief", subject: { type: "owner", id: "inquiry" },
		workId: null, proposalId: null, facts: request, attempt: 0, launchedAt: null, state: "queued", sessionId: null,
		createdAt: START, result: null, answeredAt: null, endedAt: null, failedAt: null, toldAt: null, noticedAt: null, spokenAt: null,
	}]);
	assert.deepEqual((await w.kernel.query.docket(d.id)).facts, {
		intent, talk, askedAt: START, routine: { known: true, lines: routineSummary(ROUTINE) },
		profile: { preferences: ["lists"], corrections: ["units"] },
	});
});

test("one fresh headless chief session can answer after restart and expose the full result", async (t) => {
	const w = await start(t);
	const { docketId: id, actor } = await launch(w);
	const launches = w.launches.filter((l) => l.message === `org-docket ${id}`);
	assert.equal(launches.length, 1);
	const [spec] = launches;
	assert.ok(spec.sessionId);
	assert.deepEqual([spec.sessionId, spec.runtime, spec.resume, spec.cwd], [actor.sessionId, "headless", false, w.homeOf("chief", "office")]);
	w.restart();
	w.clock += MIN;
	assert.deepEqual(await w.ok(actor, "inquiry.answer", { docketId: id, text }), { docketId: id, state: "done" });
	assert.deepEqual(items(w), [{ id, intent, text, state: "answered", createdAt: START, launchedAt: START, answeredAt: w.clock, endedAt: null, closedAt: w.clock, toldAt: null }]);
	assert.deepEqual((await w.kernel.query.state()).chief, { open: [], recent: [{ id, intent, state: "answered", at: w.clock }] });
	assert.equal((await w.exec(actor, "inquiry.answer", { docketId: id, text: "replace" })).code, "bad_state");
});

test("only the launched session with valid text can close an inquiry", async (t) => {
	const w = await start(t);
	w.writeSummary(SUMMARY);
	const { docketId, actor } = await launch(w);
	const profile = w.dockets().find((d) => d.kind === "profile");
	assert.notEqual(actor.sessionId, profile.sessionId);
	assert.equal((await w.exec(actor, "docket.done", { docketId, note: text })).code, "bad_state");
	assert.equal((await w.exec(OWNER, "inquiry.heard", { docketId, state: "answered" })).code, "bad_state");
	const before = stored(w);
	for (const [who, id, answer, code] of [
		[CHIEF, docketId, text, "bad_state"], [{ ...CHIEF, sessionId: profile.sessionId }, docketId, text, "bad_state"],
		[{ ...CHIEF, sessionId: profile.sessionId }, profile.id, text, "not_found"], [actor, "missing", text, "not_found"],
		[actor, docketId, "  ", "bad_answer"], [actor, docketId, "x".repeat(8001), "bad_answer"],
	]) {
		assert.equal((await w.exec(who, "inquiry.answer", { docketId: id, text: answer })).code, code);
		assert.equal(stored(w), before);
	}
	await w.ok(actor, "inquiry.answer", { docketId, text: "x".repeat(8000) });
});

test("replay and normalized duplicates reuse the docket, the fourth distinct request is refused", async (t) => {
	const w = await start(t);
	const first = await open(w, {}, "first");
	w.dropReceipt("first");
	w.restart();
	assert.deepEqual(await open(w, {}, "first"), first);
	const before = stored(w);
	assert.deepEqual(await open(w, { intent: " plan\tit " }), { ...first, existing: true });
	assert.equal(stored(w), before);
	assert.equal(inquiries(w).length, 1);
	await open(w, { convId: "elsewhere" });
	w.clock++;
	const next = await open(w, { intent: "next" });
	assert.equal((await w.exec(OWNER, "inquiry.open", { ...request, intent: "fourth" })).code, "inquiry_limit");
	assert.deepEqual(items(w).map(({ id }) => id), [next.docketId, first.docketId]);
	w.clock += 1440 * MIN;
	assert.deepEqual(items(w).map(({ id }) => id), [next.docketId]);
});

test("missing chief, pause, bad shape and wrong actors prevent handover", async (t) => {
	const empty = world();
	t.after(empty.cleanup);
	assert.equal((await empty.kernel.query.state()).chief, null);
	assert.equal((await empty.exec(OWNER, "inquiry.open", request)).code, "no_chief");
	const w = await start(t, { paused: true });
	assert.equal((await w.exec(OWNER, "inquiry.open", request)).code, "paused");
	await w.ok(OWNER, "kernel.resume", {});
	assert.equal((await w.exec(OWNER, "inquiry.open", { ...request, talk: false })).code, "bad_inquiry");
	for (const [actor, verb] of [[CHIEF, "open"], [OWNER, "answer"], [OWNER, "expire"], [SYSTEM, "heard"], [CHIEF, "noticed"]]) {
		assert.equal((await w.exec(actor, `inquiry.${verb}`, request)).code, "forbidden");
	}
	assert.deepEqual(inquiries(w), []);
});

test("a spent chief budget opens one card per period and no inquiry", async (t) => {
	const w = await start(t);
	await w.ok(OWNER, "budget.set", { id: "chief", usd: 0 });
	for (const weeks of [0, 0, 1]) {
		w.clock = START + weeks * 7 * 1440 * MIN;
		assert.equal((await w.exec(OWNER, "inquiry.open", request)).code, "chief_budget");
		assert.deepEqual(w.kernel.query.proposals({ family: "budget" }).map((p) => p.options[0].scope.id), Array(weeks + 1).fill("chief"));
	}
	assert.deepEqual(inquiries(w), []);
});

test("timeout notifies once and a late answer resets both delivery markers for a distinct notice", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	w.clock += 10 * MIN;
	await w.tick();
	const [d] = inquiries(w);
	assert.deepEqual([d.state, d.endedAt, items(w)[0].state, (await w.kernel.query.state()).chief.open], ["failed", w.clock, "unanswered", []]);
	const key = `inquiry:${docketId}:unanswered`;
	assert.deepEqual(w.noticesFor(key), []);
	w.clock += MIN;
	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(key).length, 1);
	assert.equal(inquiries(w)[0].noticedAt, w.clock);
	await w.ok(OWNER, "inquiry.heard", { docketId, state: "unanswered" });
	assert.equal((await w.exec({ ...CHIEF, sessionId: "other" }, "inquiry.answer", { docketId, text })).code, "bad_state");
	await w.ok(actor, "inquiry.answer", { docketId, text });
	assert.deepEqual(inquiries(w), [{ ...d, state: "done", result: text, answeredAt: w.clock, noticedAt: null, toldAt: null }]);
	w.clock += MIN;
	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(`inquiry:${docketId}:answered`).length, 1);
});

test("a delayed timeout receipt leaves the late answer untold and eligible for its phone notice", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	w.clock += 10 * MIN;
	await w.tick();
	assert.equal(items(w)[0].state, "unanswered");
	w.clock++;
	await w.ok(actor, "inquiry.answer", { docketId, text });
	const before = stored(w);
	const receipt = await w.ok(OWNER, "inquiry.heard", { docketId, state: "unanswered", speak: true });
	assert.deepEqual(receipt, { docketId, toldAt: null, speak: false, stale: true });
	assert.equal(stored(w), before);
	assert.deepEqual(items(w).map(({ state, toldAt }) => [state, toldAt]), [["answered", null]]);
	w.clock += MIN;
	await w.tick();
	assert.equal(w.noticesFor(`inquiry:${docketId}:answered`).length, 1);
});

test("only the first speaker for each of the timeout and late answer gets the claim", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	w.clock += 10 * MIN;
	await w.tick();
	for (const state of ["unanswered", "answered"]) {
		if (state === "answered") await w.ok(actor, "inquiry.answer", { docketId, text });
		const claim = () => w.ok(OWNER, "inquiry.heard", { docketId, state, speak: true });
		const spokenAt = w.clock;
		assert.deepEqual(await claim(), { docketId, toldAt: null, speak: true });
		w.clock++;
		w.restart();
		assert.deepEqual(await claim(), { docketId, toldAt: null, speak: false });
		assert.equal(inquiries(w)[0].spokenAt, spokenAt);
		assert.equal(items(w)[0].toldAt, null);
	}
});

for (const accepted of [false, true]) {
	test(`a reserved answer ${accepted ? "accepted by the vendor suppresses" : "lost with the page gets"} the 60-second notice`, async (t) => {
		const w = await start(t);
		const { docketId, actor } = await launch(w);
		await w.ok(actor, "inquiry.answer", { docketId, text });
		const args = { docketId, state: "answered" };
		const key = `inquiry:${docketId}:answered`;
		w.clock++;
		const grant = await w.ok(OWNER, "inquiry.heard", { ...args, speak: true });
		w.clock++;
		if (accepted) assert.equal((await w.ok(OWNER, "inquiry.heard", args)).toldAt, w.clock);
		w.clock = START + MIN - 1;
		await w.tick();
		assert.deepEqual(w.noticesFor(key), []);
		w.clock++;
		await w.tick();
		assert.equal(w.noticesFor(key).length, accepted ? 0 : 1);
		assert.deepEqual(grant, { docketId, toldAt: null, speak: true });
	});
}

test("missing or invalid result state cannot acknowledge an answer", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	await w.ok(actor, "inquiry.answer", { docketId, text });
	for (const args of [{ docketId }, { docketId, state: "done" }]) {
		assert.equal((await w.exec(OWNER, "inquiry.heard", args)).code, "bad_inquiry");
	}
	assert.equal(items(w)[0].toldAt, null);
});

test("hearing a result once suppresses the phone notice across retries without claiming speech", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	await w.ok(actor, "inquiry.answer", { docketId, text });
	const args = { docketId, state: "answered" };
	await w.ok(OWNER, "inquiry.heard", args);
	w.clock += MIN;
	assert.deepEqual(await w.ok(OWNER, "inquiry.heard", args), { docketId, toldAt: START, speak: false });
	assert.equal(inquiries(w)[0].spokenAt, null);
	await w.tick();
	assert.deepEqual(w.noticesFor(`inquiry:${docketId}:answered`), []);
	assert.deepEqual(await w.ok(OWNER, "inquiry.heard", { ...args, speak: true }), { docketId, toldAt: START, speak: true });
	assert.equal(inquiries(w)[0].spokenAt, w.clock);
});

test("a stopped session is not completion and a dispatch failure is not a timeout", async (t) => {
	const w = await start(t);
	const { docketId, actor } = await launch(w);
	w.running.delete(actor.sessionId);
	w.clock += MIN;
	await w.tick();
	assert.equal(items(w)[0].state, "launched");
	await w.ok(SYSTEM, "docket.fail", { docketId });
	assert.equal((await w.exec(actor, "inquiry.answer", { docketId, text })).code, "bad_state");
	assert.equal(items(w)[0].state, "unanswered");
	// The failure has its own time: the chief's ended requests show it, and the page gets its 60 seconds before the phone notice.
	const failedAt = w.clock;
	assert.deepEqual((await w.kernel.query.state()).chief.recent.map(({ id, state, at }) => [id, state, at]), [[docketId, "unanswered", failedAt]]);
	assert.equal(items(w)[0].closedAt, failedAt);
	const key = `inquiry:${docketId}:unanswered`;
	w.clock += MIN - 1;
	await w.tick();
	assert.deepEqual(w.noticesFor(key), []);
	w.clock += 1;
	await w.tick();
	assert.equal(w.noticesFor(key).length, 1);
});
