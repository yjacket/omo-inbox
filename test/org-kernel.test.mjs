import { seedPersona } from "./helpers/org-persona.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrgHttp } from "../src/org-http.mjs";
import { marker } from "../src/org/charter.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { ACTORS, BIZ_HEAD, CHIEF, CLI, DEV, GOAL, HEAD, MIN, OWNER, ROUTINE, START, SYSTEM, activate, ask, chiefOnly, finishDockets, jsonDir, jsonLines, mtimes, order, report, setup, world } from "./helpers/org-world.mjs";

test("auto holds an urgent decision through routine quiet, then sends at active 04:00", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const routine = structuredClone(ROUTINE);
	routine.quiet[10] = true;
	routine.quiet[4] = false;
	routine.channels.here.hours[4] = true;
	w.writeRoutine(routine);
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 0);
	w.clock += 18 * 60 * MIN;
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 1);
});

test("without a routine auto defers decisions until 08:00", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	w.clock -= 6 * 60 * MIN;
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 0);
	w.clock += 4 * 60 * MIN;
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 1);
});

test("inactive nonquiet hour allows urgent decisions but holds soon reports until active", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const routine = structuredClone(ROUTINE);
	routine.channels.here.hours[10] = false;
	w.writeRoutine(routine);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 1);
	await w.tick();
	assert.equal(w.noticesFor(`report:${workId}`).length, 0);
	w.clock += 60 * MIN;
	await w.tick();
	assert.equal(w.noticesFor(`report:${workId}`).length, 1);
});

test("startup soon notice waits for an active hour even outside quiet", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	const routine = structuredClone(ROUTINE);
	routine.channels.here.hours[10] = false;
	w.writeRoutine(routine);
	await w.tick();
	assert.deepEqual(w.startup().noticed, {});
	w.clock += 60 * MIN;
	await w.tick();
	assert.equal(w.startup().noticed["startup:survey:1"], w.clock);
});

test("proposal.shown uses routine quiet unless given a next time", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	w.writeRoutine(ROUTINE);
	w.clock -= 4 * 60 * MIN;
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
	await w.ok(OWNER, "proposal.shown", { proposalId, via: "voice" });
	assert.equal(w.proposals()[0].nextAt, START - 60 * MIN);
	await w.ok(OWNER, "proposal.shown", { proposalId, via: "voice", nextAt: START });
	assert.equal(w.proposals()[0].nextAt, START);
});

test("chief-only init commits just the office and shared definitions", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	assert.deepEqual(w.registry().orgs, []);
	assert.deepEqual(w.registry().personas.map(({ kind }) => kind), ["chief"]);
	assert.equal(w.commits.length, 1);
	assert.deepEqual(w.commits[0].paths.sort(), ["AGENTS.md", "office/chief/AGENTS.md", "policy.json", "registry.json", "voice.md"]);
	assert.equal(w.startup(), null);
	assert.deepEqual((await w.kernel.query.state()).startup, {
		stage: "survey", epoch: 1, round: 1, held: null, since: null, consultantId: null, proposalId: null, surveyId: null, observedAt: null,
	});
});

test("re-review 12: an escalated recommended report remains open and only reminds", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { workId, auto, owned } = await mixedRound(w);
	await w.ok(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen" });
	await w.ok(HEAD, "proposal.revise", { proposalId: auto.id, form: "default-veto" });
	await w.ok(SYSTEM, "proposal.shown", { proposalId: auto.id, at: w.clock, via: "push", form: "default-veto" });
	await w.ok(CHIEF, "proposal.escalate", { proposalId: auto.id });
	w.clock += 61 * MIN;
	await w.tick();
	const card = w.proposals().find(({ id }) => id === auto.id);
	assert.deepEqual([card.state, card.answers.length, w.item(workId).state], ["open", 0, "decide"]);
	assert.ok(w.noticesFor(`proposal:${auto.id}`).length || w.reminders().some(({ key }) => key === `proposal-${auto.id}`));
	assert.equal((await w.exec(SYSTEM, "proposal.answer", { proposalId: auto.id, choice: "finish", via: "default" })).ok, false);
	await w.ok(OWNER, "proposal.answer", { proposalId: auto.id, choice: "finish", via: "screen" });
	assert.equal(w.item(workId).state, "done");
});

test("re-review 12: owner registry update rejects an unlisted model atomically", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const before = w.registry();
	for (const [patch, code] of [[{ model: "anthropic-subscription/claude-sonett-5", thinking: "xhigh" }, "bad_model"], [{ thinking: "very-high", mission: "not saved" }, "effort_floor"]]) {
		assert.equal((await w.exec(OWNER, "registry.update", { personaId: "dev", patch })).code, code);
		assert.deepEqual(w.registry(), before);
	}
	assert.equal((await w.exec(OWNER, "policy.set", { key: "improve.models.gather", value: "not an array" })).code, "bad_models");
});

test("an owner model change leaves the running launch alone and applies to the next one", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const firstId = await order(w);
	await w.ok(SYSTEM, "work.route", { workId: firstId });
	await w.ok(HEAD, "work.assign", { workId: firstId, assignee: "dev" });
	await w.tick();
	const first = w.launches.find(({ message }) => message === `org-order ${firstId}`);
	assert.equal(first.thinking, "high");
	const args = { personaId: "dev", patch: { model: "anthropic-subscription/claude-sonnet-5", thinking: "xhigh" } };
	assert.equal((await w.exec(HEAD, "registry.update", args)).code, "forbidden");
	const launches = w.launches.length;
	await w.ok(OWNER, "registry.update", args);
	assert.equal(w.launches.length, launches);
	assert.ok(w.running.has(first.sessionId));
	assert.deepEqual(w.stops, []);
	const nextId = await order(w, { title: "새 작업" });
	await w.ok(SYSTEM, "work.route", { workId: nextId });
	await w.ok(HEAD, "work.assign", { workId: nextId, assignee: "dev" });
	await w.ok(OWNER, "work.cancel", { workId: firstId });
	await w.tick();
	const next = w.launches.find(({ message }) => message === `org-order ${nextId}`);
	assert.deepEqual([next.model, next.thinking], ["anthropic-subscription/claude-sonnet-5", "xhigh"]);
});

/** A queued onboard docket for the persona, as the planner would make one. */
async function queueDocket(w, personaId) {
	const id = "k-261207-queued";
	const docket = { id, kind: "onboard", org: "vlay", personaId, subject: { type: "persona", id: personaId }, workId: null, proposalId: null, facts: {}, attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: w.clock, result: null };
	await w.ok(SYSTEM, "docket.create", { docket });
	return id;
}

test("init writes the definition files and commits them once", async (t) => {
	const w = world();
	t.after(w.cleanup);
	assert.equal(w.kernel.exists(), false);
	const made = await w.kernel.init({ chief: { id: "chief", name: "총괄" }, orgs: [{ id: "vlay", name: "브이레이", head: { id: "vlay-head", name: "조직장" } }] });
	assert.equal(made.ok, true);
	assert.equal(w.kernel.exists(), true);
	for (const file of ["registry.json", "policy.json", "voice.md", "AGENTS.md", "office/chief/AGENTS.md", "vlay/AGENTS.md", "vlay/vlay-head/AGENTS.md"]) {
		assert.equal(fs.existsSync(path.join(w.home, file)), true, file);
	}
	assert.ok(fs.readFileSync(path.join(w.home, "AGENTS.md"), "utf8").includes(`${CLI} org order show`));
	assert.equal(w.commits.length, 1);
	assert.deepEqual(new Set(w.commits[0].paths), new Set(["registry.json", "policy.json", "voice.md", "AGENTS.md", "office/chief/AGENTS.md", "vlay/AGENTS.md", "vlay/vlay-head/AGENTS.md"]));
	assert.equal((await w.kernel.init({ chief: { id: "chief", name: "총괄" }, orgs: [] })).code, "exists");
});

test("a confirmed instruction is routed, its route docket launches for the head, and an assignment launches the order", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	assert.equal(w.item(workId).state, "ready");
	await w.tick();
	assert.equal(w.item(workId).state, "routed");
	await w.tick();
	const docketLaunch = w.launches.at(-1);
	assert.match(docketLaunch.message, /^org-docket k-/);
	assert.equal(docketLaunch.cwd, w.homeOf("vlay-head"));
	const docketId = docketLaunch.message.slice("org-docket ".length);
	const docket = await w.kernel.query.docket(docketId);
	assert.equal(docket.kind, "route");
	assert.equal(docket.facts.work.id, workId);
	assert.equal(docket.facts.work.requested, "dev");
	assert.deepEqual(docket.facts.personas.map((persona) => persona.id).sort(), ["dev", "qa", "vlay-head"]);
	assert.deepEqual(w.kernel.query.actorForSession(docketLaunch.sessionId), HEAD);

	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	await w.tick();
	const orderLaunch = w.launches.at(-1);
	assert.equal(orderLaunch.message, `org-order ${workId}`);
	assert.equal(orderLaunch.cwd, w.homeOf("dev"));
	assert.equal(w.item(workId).sessionId, orderLaunch.sessionId);
});

test("the same commandId replays its first result and appends no second event", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { draft } = await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	const first = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" }, "same-1");
	const events = w.events().length;
	const second = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" }, "same-1");
	assert.deepEqual(second, first);
	assert.equal(w.events().length, events);
	assert.equal(w.items().length, 1);
});

test("a command repeated after a crash between its change and its receipt creates nothing twice", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { draft } = await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	const first = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" }, "crash-1");
	const file = path.join(w.home, "ledger", `commands-${new Date(START).toISOString().slice(0, 7)}.jsonl`);
	// The crash: the change and the intent are on disk, the receipt is not.
	const kept = jsonLines(file).filter((line) => !(line.commandId === "crash-1" && line.result !== undefined));
	fs.writeFileSync(file, kept.map((line) => `${JSON.stringify(line)}\n`).join(""));
	const events = w.events().length;
	const again = await w.make().execute({ commandId: "crash-1", actor: OWNER, verb: "work.confirm", args: { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" } });
	assert.deepEqual(again, first);
	assert.equal(w.items().length, 1);
	assert.equal(w.events().length, events);
});

test("a role's work.assign is forbidden and recorded with that reason", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	const result = await w.exec(DEV, "work.assign", { workId, assignee: "dev" });
	assert.equal(result.code, "forbidden");
	assert.ok(w.telemetry().some((line) => line.event === "work.assign" && line.reason === "forbidden" && line.actor === "role"));
	assert.equal(w.item(workId).state, "routed");
});

test("a second tick with no change writes no file", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.tick();
	const before = mtimes(w.home);
	await w.tick();
	assert.deepEqual(mtimes(w.home), before);
});

test("two ticks over one due proposal send exactly one notice", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { proposalId } = await w.ok(SYSTEM, "proposal.open", {
		family: "survey",
		org: "vlay",
		question: "q?",
		text: "q?",
		speakable: "q?",
		options: [{ value: "a" }, { value: "b" }],
		effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
	});
	await w.tick();
	await w.tick();
	assert.equal(w.notices.filter((notice) => notice.key === `proposal:${proposalId}`).length, 1);
});

test("two asks: the item waits in decide until both are answered, then resumes the assignee with both answers", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1"), ask("a2")]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const asks = w.proposals().filter((proposal) => proposal.family === "ask" && proposal.workId === workId).sort((a, b) => a.question.localeCompare(b.question));
	assert.equal(asks.length, 2);
	assert.ok(asks.every((proposal) => proposal.asked === "owner"));
	await w.tick();
	await w.tick();
	for (const proposal of asks) assert.equal(w.notices.filter((notice) => notice.key === `proposal:${proposal.id}`).length, 1);
	w.clock += 30 * MIN;
	const state = await w.kernel.query.state();
	assert.equal(state.openProposals, 2);
	assert.ok(state.oldestWaitMs >= 30 * MIN);

	w.running.delete(sessionId);
	const launches = w.launches.length;
	await w.ok(OWNER, "proposal.answer", { proposalId: asks[0].id, choice: "continue", via: "screen" });
	await w.tick();
	assert.equal(w.item(workId).state, "decide");
	assert.equal(w.launches.length, launches);
	await w.ok(OWNER, "proposal.answer", { proposalId: asks[1].id, choice: "continue", via: "screen" });
	const item = w.item(workId);
	assert.equal(item.state, "assigned");
	assert.deepEqual(item.answers.map((entry) => entry.choice), ["continue", "continue"]);
	await w.tick();
	const resumed = w.launches.slice(launches);
	assert.equal(resumed.length, 1);
	assert.equal(resumed[0].message, `org-order ${workId}`);
	assert.equal(resumed[0].resume, true);
	assert.equal(resumed[0].cwd, w.homeOf("dev"));

	const measured = w.kernel.query.metrics();
	assert.ok(measured.proposal_acceptance_rate > 0);
	assert.ok(measured.blocked_on_owner_ms > 0);
});

test("two asks whose chosen options both end in done finish the item", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1"), ask("a2")]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const asks = w.proposals().filter((proposal) => proposal.family === "ask").sort((a, b) => a.question.localeCompare(b.question));
	await w.ok(OWNER, "proposal.answer", { proposalId: asks[0].id, choice: "finish", via: "screen" });
	await w.ok(OWNER, "proposal.answer", { proposalId: asks[1].id, choice: "finish", via: "screen" });
	assert.equal(w.item(workId).state, "done");
});

test("a deferred ask keeps the item in decide and comes back once at its time", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1"), ask("a2")]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [first, second] = w.proposals().filter((proposal) => proposal.family === "ask").sort((a, b) => a.question.localeCompare(b.question));
	w.running.delete(sessionId);
	const when = w.clock + 120 * MIN;
	await w.ok(OWNER, "proposal.later", { proposalId: second.id, when });
	await w.ok(OWNER, "proposal.answer", { proposalId: first.id, choice: "continue", via: "screen" });
	const launches = w.launches.length;
	await w.tick();
	assert.equal(w.item(workId).state, "decide");
	assert.equal(w.launches.length, launches);
	assert.equal(w.notices.filter((notice) => notice.key === `proposal:${second.id}`).length, 0);
	w.clock = when + MIN;
	await w.tick();
	await w.tick();
	assert.equal(w.notices.filter((notice) => notice.key === `proposal:${second.id}`).length, 1);
	assert.equal(w.proposals().find((proposal) => proposal.id === second.id).state, "open");
	assert.equal(w.item(workId).state, "decide");
});

test("a role's coord request gives the head one coord docket", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.coord", { workId, need: "검수", reason: "범위 밖" });
	await w.tick();
	await w.tick();
	const coord = w.dockets().filter((docket) => docket.kind === "coord");
	assert.equal(coord.length, 1);
	assert.equal(coord[0].personaId, "vlay-head");
});

test("work.cancel on a running item stops its session once", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	await w.ok(OWNER, "work.cancel", { workId });
	assert.deepEqual(w.stops, [sessionId]);
	assert.equal(w.item(workId).state, "cancelled");
});

test("work.cancel issued while a tick launches that item's session runs after the tick and stops it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	await finishDockets(w, "route", workId);
	const gate = w.gate();
	const ticking = w.tick();
	await gate.launched;
	const cancelling = w.exec(OWNER, "work.cancel", { workId });
	gate.release();
	await ticking;
	const result = await cancelling;
	assert.equal(result.ok, true);
	const sessionId = w.launches.at(-1).sessionId;
	assert.deepEqual(w.stops, [sessionId]);
	assert.equal(w.item(workId).state, "cancelled");
});

test("policy.set of voice.allowed without a tap is needs_tap, confidential is fixed", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const file = path.join(w.home, "policy.json");
	const before = fs.readFileSync(file, "utf8");
	assert.equal((await w.exec(OWNER, "policy.set", { key: "voice.allowed", value: [] })).code, "needs_tap");
	assert.equal((await w.exec(OWNER, "policy.set", { key: "confidential", value: true, tap: true })).code, "fixed");
	assert.equal(fs.readFileSync(file, "utf8"), before);
	await w.ok(OWNER, "policy.set", { key: "voice.allowed", value: ["webspeech"], tap: true });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).voice.allowed, ["webspeech"]);
	assert.deepEqual(w.commits.at(-1).paths, ["policy.json"]);
});

test("policy.set of a containing key that changes a tapped leaf is refused, also with a tap, and changes nothing", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const file = path.join(w.home, "policy.json");
	const before = fs.readFileSync(file, "utf8");
	const set = (key, value, extra = {}) => w.exec(OWNER, "policy.set", { key, value, ...extra });
	assert.equal((await set("voice", { ...DEFAULT_POLICY.voice, allowed: [] })).code, "protected_leaf");
	assert.equal((await set("voice", { ...DEFAULT_POLICY.voice, allowed: [] }, { tap: true })).code, "protected_leaf");
	assert.equal((await set("export", { ...DEFAULT_POLICY.export, titles: true }, { tap: true })).code, "protected_leaf");
	assert.equal(fs.readFileSync(file, "utf8"), before);

	await w.ok(OWNER, "policy.set", { key: "voice", value: { ...DEFAULT_POLICY.voice, maxChars: 300 } });
	assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).voice.maxChars, 300);
	// A write that leaves the list out would bring the default list back: that changes it too.
	await w.ok(OWNER, "policy.set", { key: "voice.allowed", value: ["webspeech"], tap: true });
	const kept = fs.readFileSync(file, "utf8");
	assert.equal((await set("voice", { maxChars: 200 }, { tap: true })).code, "protected_leaf");
	assert.equal(fs.readFileSync(file, "utf8"), kept);
});

test("remote exports: exact URL, redirects refused and logged, a valid export imported, the tick goes on", async (t) => {
	let answer = "redirect";
	const w = await setup({
		fetchImpl: (w) => async (url, options) => {
			w.fetches.push({ url, redirect: options?.redirect });
			if (answer === "redirect") return new Response(null, { status: 302, headers: { location: "http://elsewhere.invalid/" } });
			if (answer === "throw") throw new Error("offline");
			return new Response(JSON.stringify({ v: 1, at: "2026-12-07T01:00:00.000Z", org: "corp", busy: [{ start: "2026-12-07T02:00:00.000Z", end: "2026-12-07T03:00:00.000Z" }], counts: { open: 1, overdue: 0, waitingOwner: 0 } }));
		},
	});
	t.after(w.cleanup);
	await w.ok(OWNER, "registry.addRemote", { id: "corp", name: "회사", base: "http://pc2.invalid:4388" });
	const workId = await order(w);
	await w.tick();
	assert.deepEqual(w.fetches, [{ url: "http://pc2.invalid:4388/api/org/export?org=corp", redirect: "manual" }]);
	assert.ok(w.logs.some((line) => line.includes("redirect")));
	assert.equal(w.item(workId).state, "routed");
	assert.equal(fs.existsSync(path.join(w.home, "calendar.json")), false);
	answer = "throw";
	await w.tick();
	assert.equal(w.fetches.length, 1);
	w.clock += 31 * MIN;
	await w.tick();
	assert.equal(w.fetches.length, 2);
	assert.ok(w.logs.some((line) => line.includes("offline")));
	assert.ok(w.launches.length > 0);
	answer = "ok";
	await w.ok(OWNER, "calendar.sync", { org: "corp" });
	assert.equal(w.kernel.query.calendar().items.filter((entry) => entry.org === "corp").length, 1);
	const pulls = w.fetches.length;
	await w.tick();
	assert.equal(w.fetches.length, pulls);
	w.clock += 31 * MIN;
	await w.tick();
	assert.equal(w.fetches.length, pulls + 1);
});

test("while paused a tick does nothing, a persona is refused and the owner is accepted", async (t) => {
	const w = await setup({ paused: true });
	t.after(w.cleanup);
	const workId = await order(w);
	await w.ok(SYSTEM, "proposal.open", { family: "survey", org: "vlay", question: "q?", options: [{ value: "a" }], effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true } });
	await w.tick();
	await w.tick();
	assert.equal(w.launches.length, 0);
	assert.equal(w.notices.length, 0);
	assert.equal(w.item(workId).state, "ready");
	assert.equal((await w.exec(HEAD, "work.note", { workId, to: "dev" })).code, "paused");
	assert.equal((await w.kernel.query.state()).paused, true);
	await w.ok(OWNER, "kernel.resume", {});
	await w.tick();
	assert.equal(w.item(workId).state, "routed");
});

test("a persona at budget stop gets no launch of any kind and one budget proposal reaches the owner; a raise resumes the held work", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const first = await order(w);
	const sessionId = await activate(w, first);
	const docketId = await queueDocket(w, "dev");
	w.usage.set(sessionId, 30);
	w.running.delete(sessionId);
	const second = await order(w, { title: "두 번째" });
	await w.tick();
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId: second, assignee: "dev" });
	await finishDockets(w, "route", second);
	w.clock += 11 * MIN;
	const launches = w.launches.length;
	await w.tick();
	await w.tick();
	assert.equal(w.launches.slice(launches).filter((launch) => launch.cwd === w.homeOf("dev")).length, 0);
	const budget = w.proposals().filter((proposal) => proposal.family === "budget");
	assert.equal(budget.length, 1);
	assert.equal(budget[0].asked, "owner");
	assert.equal(w.notices.filter((notice) => notice.key === `proposal:${budget[0].id}`).length, 1);
	assert.equal(w.item(second).state, "hold");
	assert.equal(w.dockets().find((docket) => docket.id === docketId).state, "queued");

	await w.ok(OWNER, "proposal.answer", { proposalId: budget[0].id, choice: "raise", via: "screen" });
	const registry = JSON.parse(fs.readFileSync(path.join(w.home, "registry.json"), "utf8"));
	assert.equal(registry.personas.find((persona) => persona.id === "dev").budget.usd, 55);
	await w.tick();
	assert.equal(w.item(second).state, "assigned");
	// The queued docket goes first; the order follows once it is done.
	assert.ok(w.launches.slice(launches).some((launch) => launch.message === `org-docket ${docketId}`));
	await w.ok(DEV, "docket.done", { docketId });
	await w.tick();
	assert.ok(w.launches.slice(launches).some((launch) => launch.message === `org-order ${second}`));
});

test("an active item whose session ends silently is resumed twice, then its head gets one demand docket", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	let sessionId = await activate(w, workId);
	for (let round = 0; round < 2; round += 1) {
		w.running.delete(sessionId);
		w.clock += 11 * MIN;
		await w.tick();
		sessionId = w.launches.at(-1).sessionId;
	}
	const resumes = w.events().filter((event) => event.workId === workId && event.type === "delivered" && event.data.resume === true);
	assert.equal(resumes.length, 2);
	assert.equal(w.item(workId).state, "active");
	w.running.delete(sessionId);
	w.clock += 11 * MIN;
	const launches = w.launches.length;
	await w.tick();
	// The third tick resumes nothing; the demand it issues reaches the head as a docket in the same tick.
	assert.equal(w.launches.slice(launches).filter((launch) => launch.message === `org-order ${workId}`).length, 0);
	const demand = w.dockets().filter((docket) => docket.kind === "demand");
	assert.equal(demand.length, 1);
	assert.equal(demand[0].personaId, "vlay-head");
	assert.deepEqual(w.launches.slice(launches).map((launch) => launch.message), [`org-docket ${demand[0].id}`]);
	await w.tick();
	await w.tick();
	assert.equal(w.dockets().filter((docket) => docket.kind === "demand").length, 1);
});

test("when the last child of a split item is done the parent reaches check", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w, { doneWhen: ["a", "b"] });
	await w.tick();
	const { children } = await w.ok(HEAD, "work.split", { workId, children: [{ title: "a", covers: ["a"], doneWhen: ["a"] }, { title: "b", covers: ["b"], doneWhen: ["b"] }] });
	for (const [index, child] of children.entries()) {
		await w.ok(HEAD, "work.assign", { workId: child, assignee: "dev" });
		await w.ok(DEV, "work.ack", { workId: child });
		await w.ok(DEV, "work.report", { workId: child, report: report([index === 0 ? "a" : "b"]) });
		await w.ok(HEAD, "work.check", { workId: child, accept: true });
		assert.equal(w.item(workId).state, index === 0 ? "hold" : "check");
	}
});

test("the chief's proxy answer stores one reminder that next_item hands over until it is heard", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await activate(w, workId, { goalId: GOAL.id });
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["done", "continue"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals();
	assert.equal(proposal.class, "auto");
	await w.ok(CHIEF, "proposal.answer", { proposalId: proposal.id, choice: "finish", reason: "문서 목표 안" });
	assert.equal(w.item(workId).state, "done");
	assert.equal(w.reminders().length, 1);
	const key = w.reminders()[0].key;
	for (let round = 0; round < 2; round += 1) assert.equal(w.kernel.query.digest().filter((entry) => entry.kind === "reminder").length, 1);
	await w.ok(OWNER, "reminder.heard", { key });
	assert.equal(w.kernel.query.digest().filter((entry) => entry.kind === "reminder").length, 0);
	assert.equal((await w.exec(CHIEF, "proposal.answer", { proposalId: proposal.id, choice: "finish" })).code, "bad_state");
});

test("a command whose telemetry record throws still returns its result", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const dir = path.join(w.home, "telemetry");
	fs.rmSync(dir, { recursive: true, force: true });
	const at = new Date(START);
	fs.mkdirSync(path.join(dir, `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}.jsonl`), { recursive: true });
	const result = await w.exec(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	assert.equal(result.ok, true);
	assert.ok(w.logs.some((line) => line.includes("telemetry")));
});

test("a receipt from December answers in January and the first January event follows the last December seq", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	w.clock = Date.UTC(2026, 11, 31, 10, 0);
	const december = await w.exec(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" }, "dec-1");
	await order(w);
	const lastDecember = w.events().at(-1).seq;
	w.clock = Date.UTC(2027, 0, 2, 1, 0);
	w.kernel = w.make();
	assert.deepEqual(await w.exec(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" }, "dec-1"), december);
	assert.equal(jsonDir(path.join(w.home, "drafts")).length, 2);
	await order(w);
	const january = jsonLines(path.join(w.home, "ledger", "events-2027-01.jsonl"));
	assert.equal(january[0].seq, lastDecember + 1);
});

test("a restarted kernel does not repeat a once-rule of the sweep", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	await w.tick();
	assert.equal(w.notices.filter((notice) => notice.key === `report:${workId}`).length, 1);
	w.kernel = w.make();
	await w.tick();
	assert.equal(w.notices.filter((notice) => notice.key === `report:${workId}`).length, 1);
});

const changeGap = { target: "policy.nudge.minGapMin", change: 60, metric: "blocked_on_owner_ms", expect: "down", guardrails: [], rationale: "gap" };
const improveState = (w) => JSON.parse(fs.readFileSync(path.join(w.home, "improve/state.json"), "utf8"));
const improvement = (w) => jsonDir(path.join(w.home, "improve/cycles"));

async function thinking(t, stage = "decide") {
	const hit = Promise.withResolvers();
	const release = Promise.withResolvers();
	const w = await setup({ model: { async complete(request) {
		w.modelCalls.push(request);
		if (request.purpose === stage && w.modelCalls.length <= 2) {
			hit.resolve();
			await release.promise;
		}
		return { ok: true, text: request.purpose === "gather" ? "observations" : JSON.stringify(changeGap) };
	} } });
	t.after(w.cleanup);
	await w.ok(OWNER, "policy.set", { key: "improve.minEvents", value: 1, tap: true });
	w.clock += MIN;
	const tick = w.tick();
	await hit.promise;
	assert.ok(w.commandLines().some((line) => line.verb === "improve.run" && line.result?.ok), "tick released improve.run before thinking");
	await tick;
	return { w, release };
}

for (const stage of ["gather", "decide"]) {
	test(`improve: during ${stage} commands and ticks dispatch a docket and deliver a notice`, async (t) => {
		const { w, release } = await thinking(t, stage);
		const docketId = await queueDocket(w, "dev");
		const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
		w.clock += 20 * MIN;
		await w.tick();
		assert.ok(w.launches.some(({ message }) => message === `org-docket ${docketId}`));
		assert.equal(w.noticesFor(`proposal:${proposalId}`).length, 1);
		await w.ok(DEV, "docket.done", { docketId });
		assert.deepEqual(await w.ok(OWNER, "improve.run", {}), { result: "running" });
		assert.equal(w.commandLines().filter((line) => line.verb === "improve.run" && line.result).length, 2);
		assert.equal(w.modelCalls.length, stage === "gather" ? 1 : 2);
		assert.equal(fs.existsSync(path.join(w.home, "improve/state.json")), false);
		const finished = w.kernel.waitForImprovement();
		release.resolve();
		await finished;
		assert.equal(improveState(w).active, 1);
		assert.deepEqual(improvement(w), [{ target: changeGap.target, before: 45, after: 60, commit: "abc",
			metric: changeGap.metric, expect: "down", guardrails: [], baseline: { blocked_on_owner_ms: 0 } }]);
		const applied = w.commandLines().filter((line) => line.verb === "improve.apply");
		assert.deepEqual(applied.map((line) => line.actor?.kind ?? line.result.result.result), ["system", "changed"]);
	});
}

test("improve: owner policy edits during decide win and outsiders cannot submit an apply", async (t) => {
	const { w, release } = await thinking(t);
	assert.equal((await w.exec(OWNER, "improve.apply", {})).ok, false);
	assert.equal((await w.exec(SYSTEM, "improve.apply", {})).code, "forbidden");
	await w.ok(OWNER, "policy.set", { key: "nudge.minGapMin", value: 90, tap: true });
	release.resolve();
	await w.kernel.waitForImprovement();
	assert.equal(improveState(w).active, null);
	assert.equal(JSON.parse(fs.readFileSync(path.join(w.home, "policy.json"))).nudge.minGapMin, 90);
	assert.deepEqual(improvement(w), []);
});

for (const mode of ["pause", "reject", "restart"]) {
	test(`improve: ${mode} while thinking leaves no partial state or lock`, async (t) => {
		const { w, release } = await thinking(t);
		if (mode === "restart") {
			w.restart(); // The dead process never returns its decision.
		} else {
			if (mode === "pause") {
				await w.ok(OWNER, "kernel.pause", {});
				release.resolve();
			} else release.reject(new Error("decision failed"));
			await w.kernel.waitForImprovement();
			assert.equal(w.logs.filter((line) => line.includes(mode === "pause" ? "paused" : "decision failed")).length, 1);
			if (mode === "pause") await w.ok(OWNER, "kernel.resume", {});
		}
		assert.equal(fs.existsSync(path.join(w.home, "improve/state.json")), false);
		assert.deepEqual(improvement(w), []);
		w.clock += MIN;
		await w.tick();
		await w.kernel.waitForImprovement();
		assert.equal(improveState(w).active, 1);
		assert.equal(w.modelCalls.length, 4);
	});
}

test("improve: after close a thinking cycle applies nothing, and close waits for the commands already queued", async (t) => {
	const { w, release } = await thinking(t);
	const finished = w.kernel.waitForImprovement();
	const queued = w.exec(OWNER, "work.draft", { to: "개발자", title: "queued before close", body: "b" });
	await w.kernel.close();
	assert.ok(w.commandLines().some((line) => line.verb === "work.draft" && line.result?.ok), "close resolved before the queued command finished");
	await queued;
	release.resolve();
	await finished;
	assert.equal(w.commandLines().some((line) => line.verb === "improve.apply"), false);
	assert.equal(fs.existsSync(path.join(w.home, "improve/state.json")), false);
	assert.deepEqual(improvement(w), []);
});

test("after close a command is refused closed and a tick does nothing", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const docketId = await queueDocket(w, "dev");
	await w.kernel.close();
	const lines = w.commandLines().length;
	assert.equal((await w.exec(OWNER, "work.draft", { to: "개발자", title: "late", body: "b" })).code, "closed");
	w.clock += 20 * MIN;
	await w.tick();
	assert.equal(w.commandLines().length, lines);
	assert.equal(w.launches.some(({ message }) => message === `org-docket ${docketId}`), false);
});

test("a policy file that cannot be read does not keep the charters from their refresh", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const voice = path.join(w.home, "voice.md");
	const text = fs.readFileSync(voice, "utf8");
	// The file as an older version wrote it: the same text under a lower version mark.
	const older = text.replace(/ v=(\d+) /, (mark, version) => ` v=${Number(version) - 1} `);
	assert.notEqual(older, text);
	fs.writeFileSync(voice, older);
	fs.writeFileSync(path.join(w.home, "policy.json"), "{");
	await w.kernel.refreshCharters();
	assert.equal(fs.readFileSync(voice, "utf8"), text);
	assert.equal(w.logs.filter((line) => line.includes("policy version")).length, 1);
});

test("improve: unavailable and unusable answers finish no_change and allow the next due tick", async (t) => {
	const responses = [{ ok: false }, { ok: true, text: "obs" }, { ok: true, text: "not JSON" }];
	const w = await setup({ model: { complete: async () => responses.shift() } });
	t.after(w.cleanup);
	await w.ok(OWNER, "policy.set", { key: "improve.minEvents", value: 1, tap: true });
	for (const cycle of [1, 2]) {
		w.clock += MIN;
		await w.ok(OWNER, "work.draft", { to: "개발자", title: "test", body: "b" });
		w.clock += 1440 * MIN;
		await w.tick();
		await w.kernel.waitForImprovement();
		assert.equal(improveState(w).cycle, cycle);
		assert.equal(improveState(w).active, null);
		assert.deepEqual(improvement(w), []);
	}
	assert.equal(responses.length, 0);
});

test("improve.run creates no work item and passes only records dated before the run", async (t) => {
	const prompts = [];
	const w = await setup({ model: { complete: async (request) => (prompts.push(request), { ok: false, code: "no_model" }) } });
	t.after(w.cleanup);
	for (let index = 0; index < 22; index += 1) await w.ok(OWNER, "work.draft", { to: "개발자", title: `t${index}`, body: "b" });
	w.clock += MIN;
	const runAt = w.clock;
	w.feedback = [{ at: runAt - 1000, text: "느림" }, { at: runAt + 1000, text: "나중" }];
	const items = w.items().length;
	const out = await w.ok(OWNER, "improve.run", {});
	assert.equal(out.result, "started");
	await w.kernel.waitForImprovement();
	assert.equal(w.commandLines().find((line) => line.verb === "improve.apply" && line.result).result.result.result, "no_change");
	assert.equal(w.items().length, items);
	const records = JSON.parse(prompts[0].prompt).records;
	assert.ok(records.length >= 22);
	assert.ok(records.every((record) => record.at < runAt));
});

test("init with paused launches nothing and sends no notice", async (t) => {
	const w = await setup({ paused: true });
	t.after(w.cleanup);
	await order(w);
	await w.tick();
	assert.equal(w.launches.length, 0);
	assert.equal(w.notices.length, 0);
});

test("work.open is refused while paused or at budget stop and otherwise reopens the session in a tab", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	assert.equal((await w.exec(OWNER, "work.open", { workId })).code, "running");
	w.running.delete(sessionId);
	const launches = w.launches.length;
	await w.ok(OWNER, "kernel.pause", {});
	assert.equal((await w.exec(OWNER, "work.open", { workId })).code, "paused");
	await w.ok(OWNER, "kernel.resume", {});
	w.usage.set(sessionId, 30);
	assert.equal((await w.exec(OWNER, "work.open", { workId })).code, "budget_persona");
	assert.equal(w.launches.length, launches);
	w.usage.delete(sessionId);
	assert.deepEqual(await w.ok(OWNER, "work.open", { workId }), { workId, via: "wt" });
	assert.equal(w.launches.length, launches + 1);
	const launch = w.launches.at(-1);
	assert.equal(launch.runtime, "tab");
	assert.equal(launch.resume, true);
	assert.equal(launch.sessionId, sessionId);
});

test("a done onboard docket's session is closed on each tick while it runs", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const personaId = "writer";
	const persona = seedPersona(w.home, { id: personaId, org: "vlay", name: "작가", role: "writer" });
	w.noMemory.add(persona.memoryId);
	const workId = await order(w, { to: persona.name });
	await w.ok(SYSTEM, "work.route", { workId });
	await w.ok(HEAD, "work.assign", { workId, assignee: personaId });
	await w.tick();
	const launch = w.launches.find((entry) => entry.cwd === w.homeOf(personaId));
	assert.equal(launch.runtime, "tab");
	const docket = w.dockets().find((entry) => entry.kind === "onboard");
	await w.ok({ kind: "role", personaId }, "docket.done", { docketId: docket.id });
	await w.tick();
	await w.tick();
	assert.deepEqual(w.closes, [launch.sessionId, launch.sessionId]);
	w.running.delete(launch.sessionId);
	await w.tick();
	assert.equal(w.closes.length, 2);
});

test("a head's goal change waits for the owner: accepted it applies, refused nothing changes", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: { id: "g0", period: "year", weight: 5, title: "기본" } });
	const file = path.join(w.home, "vlay", "goals.json");
	const before = fs.readFileSync(file);
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: { id: "g1", period: "week", weight: 3, title: "새 목표" } });
	assert.deepEqual(fs.readFileSync(file), before);
	assert.equal(w.proposals().filter((proposal) => proposal.family === "goal").length, 1);
	await w.ok(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" });
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).map((goal) => goal.id), ["g0", "g1"]);
	const accepted = fs.readFileSync(file);
	const refused = await w.ok(HEAD, "goal.remove", { org: "vlay", id: "g0" });
	await w.ok(OWNER, "proposal.answer", { proposalId: refused.proposalId, choice: "reject", via: "screen" });
	assert.deepEqual(fs.readFileSync(file), accepted);
	assert.equal((await w.exec({ kind: "head", personaId: "vlay-head" }, "goal.set", { org: "other", goal: { id: "x", period: "week", weight: 1 } })).code, "forbidden");
});

async function assignOnly(w, workId, args = {}) {
	await w.tick();
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev", ...args });
	await finishDockets(w, "route", workId);
}

test("round 2 A1: a command whose receipt is missing is finished before the next command, so its late repeat changes nothing", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await assignOnly(w, workId);
	await w.tick();
	await w.ok(DEV, "work.ack", { workId }, "ack-1");
	w.dropReceipt("ack-1");
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	const checked = w.item(workId);
	const again = await w.exec(DEV, "work.ack", { workId }, "ack-1");
	assert.equal(again.ok, true);
	const item = w.item(workId);
	assert.equal(item.state, "check");
	assert.equal(item.rev, checked.rev);
	assert.equal(item.report.speakable, "오타를 고쳤습니다.");
	assert.equal(w.commandLines().filter((line) => line.commandId === "ack-1" && line.result !== undefined).length, 1);
});

test("round 2 A2: a crash after the intent and before the launch launches exactly once after a restart", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await assignOnly(w, workId);
	w.crash = "before-launch";
	await w.tick();
	w.restart();
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "delivered").length, 0);
	await w.tick();
	await w.tick();
	const launched = w.launches.filter((launch) => launch.message === `org-order ${workId}`);
	assert.equal(launched.length, 1);
	assert.equal(w.item(workId).sessionId, launched[0].sessionId);
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "delivered").length, 1);
});

test("round 2 A2: a crash after the launch and before the receipt launches nothing more and records the delivery", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await assignOnly(w, workId);
	w.crash = "after-launch";
	await assert.rejects(w.tick(), /crash at renameSync/);
	const launched = w.launches.filter((launch) => launch.message === `org-order ${workId}`);
	assert.equal(launched.length, 1);
	w.restart();
	await w.tick();
	await w.tick();
	assert.equal(w.launches.filter((launch) => launch.message === `org-order ${workId}`).length, 1);
	assert.equal(w.item(workId).sessionId, launched[0].sessionId);
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "delivered").length, 1);
	assert.deepEqual(w.kernel.query.actorForSession(launched[0].sessionId), DEV);
});

test("round 2 A2: a docket launch that crashed after the launch is not launched again", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await order(w);
	w.crash = "after-launch";
	await assert.rejects(w.tick(), /crash at renameSync/);
	w.restart();
	await w.tick();
	const [docket] = w.dockets();
	assert.equal(w.launches.filter((launch) => launch.message === `org-docket ${docket.id}`).length, 1);
	assert.equal(docket.state, "launched");
	assert.equal(docket.attempt, 1);
});

test("round 2 B1: another organization's head naming this organization's item is forbidden and changes nothing", async (t) => {
	const w = await setup({ biz: true });
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	const result = await w.exec(BIZ_HEAD, "work.assign", { assignee: "biz-head", workId });
	assert.equal(result.code, "forbidden");
	assert.equal(w.item(workId).state, "routed");
	assert.equal(w.registry().personas.some((persona) => persona.id === "seller"), false);
	assert.equal(w.proposals().length, 0);
	assert.equal((await w.exec(BIZ_HEAD, "budget.set", { id: "dev", usd: 1 })).code, "forbidden");
	assert.equal((await w.exec(BIZ_HEAD, "goal.set", { org: "vlay", goal: GOAL })).code, "forbidden");
});

async function mixedRound(w) {
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await activate(w, workId, { goalId: GOAL.id });
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["done", "continue"]), ask("a2", ["done", "continue"], "budget_change")]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const asks = w.proposals().filter((proposal) => proposal.family === "ask").sort((a, b) => a.question.localeCompare(b.question));
	const auto = asks.find((proposal) => proposal.class === "auto");
	const owned = asks.find((proposal) => proposal.class === "owner");
	assert.ok(auto && owned);
	assert.equal(auto.asked, "chief");
	return { workId, auto, owned };
}

function closedBy(w, workId) {
	return w.events().filter((event) => event.workId === workId && event.type === "decided").map((event) => event.by);
}

test("round 2 B2: a round with an owner ask closes in the owner's name when the chief answers last", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { workId, auto, owned } = await mixedRound(w);
	await w.ok(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen" });
	await w.ok(CHIEF, "proposal.answer", { proposalId: auto.id, choice: "finish", reason: "목표 안" });
	assert.equal(w.item(workId).state, "done");
	assert.deepEqual(closedBy(w, workId), ["owner"]);
});

test("round 2 B2: the same round closes in the owner's name when the owner answers last", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { workId, auto, owned } = await mixedRound(w);
	await w.ok(CHIEF, "proposal.answer", { proposalId: auto.id, choice: "finish", reason: "목표 안" });
	assert.equal(w.item(workId).state, "decide");
	await w.ok(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen" });
	assert.equal(w.item(workId).state, "done");
	assert.deepEqual(closedBy(w, workId), ["owner"]);
});

test("round 2 B2: a default-veto expiry answering last closes the round", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { workId, auto, owned } = await mixedRound(w);
	await w.ok(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen" });
	await w.ok(HEAD, "proposal.revise", { proposalId: auto.id, form: "default-veto", text: "정하지 않으면 finish으로 합니다", speakable: "정하지 않으면 첫째로 합니다." });
	await w.ok(SYSTEM, "proposal.shown", { proposalId: auto.id, at: w.clock, via: "push", form: "default-veto" });
	w.clock += 61 * MIN;
	await w.tick();
	assert.equal(w.proposals().find((proposal) => proposal.id === auto.id).answers.at(-1).via, "default");
	assert.equal(w.item(workId).state, "done");
	assert.deepEqual(closedBy(w, workId), ["owner"]);
});

test("an owner's answer for a revision is refused with stale_revision once the proposal was rewritten", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { owned } = await mixedRound(w);
	const shown = owned.revisions.at(-1).n;
	await w.ok(HEAD, "proposal.revise", { proposalId: owned.id, form: "short", text: "새 안", speakable: "새 안입니다." });
	const stale = await w.exec(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen", tap: true, revision: shown });
	assert.equal(stale.code, "stale_revision");
	assert.equal((w.proposals().find((proposal) => proposal.id === owned.id).answers ?? []).length, 0);
	await w.ok(OWNER, "proposal.answer", { proposalId: owned.id, choice: "finish", via: "screen", tap: true, revision: shown + 1 });
	assert.equal(w.proposals().find((proposal) => proposal.id === owned.id).answers.length, 1);
});

test("a screen token for a proposal does not answer a rewrite queued between the token and the answer", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { owned } = await mixedRound(w);
	// The rewrite runs in the kernel queue after the token was redeemed and before the answer.
	const kernel = {
		...w.kernel,
		execute: async (command) => {
			if (command.verb === "proposal.answer") {
				await w.kernel.execute({ commandId: "queued-revise", actor: HEAD, verb: "proposal.revise", args: { proposalId: owned.id, form: "short", text: "새 안", speakable: "새 안입니다." } });
			}
			return w.kernel.execute(command);
		},
	};
	const sent = [];
	const http = createOrgHttp({
		kernel,
		live: { draftClosed: async () => {} },
		webDir: w.home,
		sendJson: (res, status, body) => sent.push({ status, body }),
		sendPage: () => {},
		readBody: async (req) => req.body,
		allow: () => true,
		home: w.home,
		now: () => w.clock,
	});
	const post = async (route, body) => {
		await http.handlePost(null, { body }, ["", "api", "org", route], "local");
		return sent.at(-1).body;
	};
	const offer = { subject: { type: "proposal", id: owned.id }, revision: owned.revisions.at(-1).n, choice: "finish" };
	assert.equal((await post("confirm", offer)).ok, false);
	const { cardEpoch } = kernel.query.cardView(owned);
	const { token } = await post("confirm", { ...offer, cardEpoch });
	assert.ok(token);
	const answered = await post("cmd", { commandId: "screen-answer", verb: "proposal.answer", args: { proposalId: owned.id, choice: "finish" }, confirm: token });
	assert.equal(answered.code, "stale_card");
	assert.match(answered.message, new RegExp(`proposal ${owned.id}`));
	const stored = w.proposals().find((proposal) => proposal.id === owned.id);
	assert.equal(stored.revisions.length, 2);
	assert.equal((stored.answers ?? []).length, 0);
});

test("round 2 C3: an assignment names a goal of the item's organization, and only that makes an ask inside a goal", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await w.tick();
	await w.tick();
	assert.deepEqual((await w.kernel.query.docket(w.dockets()[0].id)).facts.goals.map((goal) => goal.id), [GOAL.id]);
	assert.equal((await w.exec(HEAD, "work.assign", { workId, assignee: "dev", goalId: "nope" })).code, "unknown_goal");
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	await finishDockets(w, "route", workId);
	await w.tick();
	await w.ok(DEV, "work.ack", { workId });
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["done", "continue"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals();
	assert.equal(w.item(workId).goalId, null);
	assert.equal(proposal.class, "owner");
	assert.equal(proposal.asked, "owner");
});

test("round 2 D1: an export answer without a body is logged, asked again only after pullMin, and the tick goes on", async (t) => {
	const w = await setup({
		fetchImpl: (w) => async (url) => {
			w.fetches.push(url);
			return new Response(null, { status: 200 });
		},
	});
	t.after(w.cleanup);
	await w.ok(OWNER, "registry.addRemote", { id: "corp", name: "회사", base: "http://pc2.invalid:4388" });
	for (let index = 0; index < 22; index += 1) await w.ok(OWNER, "work.draft", { to: "개발자", title: `t${index}`, body: "b" });
	w.clock += MIN;
	await w.tick();
	assert.equal(w.fetches.length, 1);
	assert.ok(w.logs.some((line) => line.includes("corp") && line.includes("bad_json")));
	await w.kernel.waitForImprovement();
	assert.ok(w.modelCalls.length > 0);
	await w.tick();
	assert.equal(w.fetches.length, 1);
	w.clock += 31 * MIN;
	await w.tick();
	assert.equal(w.fetches.length, 2);
});

test("round 2 D2: a refusal from a damaged home stores no receipt, so the same command works once it is repaired", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const file = path.join(w.home, "registry.json");
	const good = fs.readFileSync(file, "utf8");
	fs.writeFileSync(file, "{");
	assert.equal((await w.exec(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" }, "damaged-1")).code, "bad_json");
	fs.writeFileSync(file, good);
	assert.equal((await w.exec(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" }, "damaged-1")).ok, true);
});

test("round 3 N3: recovery of an answer never writes its stored item over the decision that followed it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["continue", "done"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals();
	w.crashBeforeReceipt("answer-1");
	await assert.rejects(w.exec(OWNER, "proposal.answer", { proposalId: proposal.id, choice: "continue", via: "screen" }, "answer-1"), /crash at appendFileSync/);
	const decided = w.item(workId);
	assert.equal(decided.state, "assigned");
	w.restart();
	await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	const item = w.item(workId);
	assert.equal(item.state, "assigned");
	assert.equal(item.rev, decided.rev);
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "decided").length, 1);
	assert.equal(item.answers.length, 1);
	assert.equal(w.commandLines().filter((line) => line.commandId === "answer-1" && line.result?.ok === true).length, 1);
});

test("round 3 N1: a launcher that throws on a tick gives a refused receipt and the next command works", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await order(w);
	w.launchThrows = 1;
	await w.tick();
	const refused = w.commandLines().filter((line) => line.result?.code === "launch_failed");
	assert.equal(refused.length, 1);
	assert.equal(refused[0].verb, "docket.launched");
	assert.ok(w.logs.some((line) => line.includes("spawn EPERM")));
	await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	w.clock += MIN;
	await w.tick();
	assert.equal(w.launches.filter((launch) => launch.message.startsWith("org-docket ")).length, 1);
});

test("round 3 N1: a launcher that always throws never makes a later command or tick fail", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	w.launchThrows = Infinity;
	for (let round = 0; round < 4; round += 1) {
		await w.tick();
		await w.ok(OWNER, "work.draft", { to: "개발자", title: `t${round}`, body: "b" });
		w.clock += 11 * MIN;
	}
	assert.equal(w.launches.length, 0);
	assert.equal(w.item(workId).state, "routed");
	assert.ok(w.commandLines().filter((line) => line.result?.code === "launch_failed").length >= 2);
});

test("round 3 N1: a launch that recovery cannot finish gets a refused receipt and blocks nothing", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await assignOnly(w, workId);
	w.crash = "before-launch";
	await w.tick();
	w.restart();
	w.launchThrows = Infinity;
	await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	await w.tick();
	assert.ok(w.commandLines().some((line) => line.verb === "work.deliver" && line.result?.code === "launch_failed"));
	assert.equal(w.item(workId).state, "assigned");
	assert.equal(w.item(workId).sessionId, null);
});

test("round 3 N2: a session launched before a crash and ended during it is not launched again", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await assignOnly(w, workId);
	w.crash = "after-launch";
	await assert.rejects(w.tick(), /crash at renameSync/);
	const [launched] = w.launches.filter((launch) => launch.message === `org-order ${workId}`);
	w.running.delete(launched.sessionId);
	w.restart();
	await w.tick();
	await w.tick();
	assert.equal(w.launches.filter((launch) => launch.message === `org-order ${workId}`).length, 1);
	assert.equal(w.item(workId).sessionId, launched.sessionId);
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "delivered").length, 1);
	assert.equal(jsonLines(path.join(w.home, "sessions.jsonl")).filter((line) => line.sessionId === launched.sessionId).length, 1);
});

test("round 4: a work.cancel whose stop throws once still succeeds and cancels the item", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	w.stopThrows = 1;
	const result = await w.exec(OWNER, "work.cancel", { workId });
	assert.equal(result.ok, true);
	assert.equal(w.item(workId).state, "cancelled");
	assert.ok(w.logs.some((line) => line.includes("stop EPERM")));
});

test("round 5: one tick after a confirmed order routes it, creates the head's route docket and launches it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	assert.equal(w.item(workId).state, "routed");
	const route = w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId);
	assert.equal(route.length, 1);
	assert.equal(route[0].state, "launched");
	assert.equal(w.launches.length, 1);
	assert.equal(w.launches[0].message, `org-docket ${route[0].id}`);
	assert.equal(w.launches[0].cwd, w.homeOf("vlay-head"));
});

test("round 5: one tick after a report creates the check docket and launches it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	const before = w.launches.length;
	await w.tick();
	const check = w.dockets().filter((docket) => docket.kind === "check" && docket.workId === workId);
	assert.equal(check.length, 1);
	assert.deepEqual(w.newLaunches(before).map((launch) => [launch.message, launch.cwd]), [[`org-docket ${check[0].id}`, w.homeOf("vlay-head")]]);
});

test("round 5: a launcher that refuses is called once in a tick, not once per plan round", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	w.launchRefuses = Infinity;
	await w.tick();
	assert.equal(w.item(workId).state, "routed");
	assert.equal(w.launchCalls, 1);
	const refused = w.commandLines().filter((line) => line.verb === "docket.launched" && line.result?.code === "bad_cwd");
	assert.equal(refused.length, 1);
	assert.equal(w.dockets()[0].state, "queued");
});

test("round 5: after one tick has settled an order, a tick with nothing to do runs one plan round", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await order(w);
	await w.tick();
	assert.equal(w.launches.length, 1);
	const held = w.running.size;
	w.runningChecks = 0;
	await w.tick();
	assert.equal(w.launches.length, 1);
	assert.equal(w.runningChecks, held);
});

test("round 6 K1: state shows what each persona and organization used, priced from tokens, with its level", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const devSession = await activate(w, await order(w));
	const qaSession = await activate(w, await order(w, { to: "검수자", title: "검수" }), { assignee: "qa" });
	// 2 USD per million tokens: dev uses 20 of its 25 (warn), qa 25 of its 25 (stop).
	w.tokens.set(devSession, 10_000_000);
	w.tokens.set(qaSession, 12_500_000);
	const state = await w.kernel.query.state();
	const persona = (id) => state.personas.find((entry) => entry.id === id);
	assert.deepEqual([persona("dev").usedUsd, persona("dev").budgetLevel], [20, "warn"]);
	assert.deepEqual([persona("qa").usedUsd, persona("qa").budgetLevel], [25, "stop"]);
	assert.deepEqual([persona("vlay-head").usedUsd, persona("vlay-head").budgetLevel], [0, "ok"]);
	const org = () => w.kernel.query.state().then((next) => next.orgs.find((entry) => entry.id === "vlay"));
	assert.deepEqual(await org().then(({ usedUsd, budgetLevel }) => [usedUsd, budgetLevel]), [45, "ok"]);
	await w.ok(OWNER, "budget.set", { id: "vlay", usd: 50 });
	assert.deepEqual(await org().then(({ usedUsd, budgetLevel }) => [usedUsd, budgetLevel]), [45, "warn"]);
	await w.ok(OWNER, "budget.set", { id: "vlay", usd: 45 });
	assert.deepEqual(await org().then(({ usedUsd, budgetLevel }) => [usedUsd, budgetLevel]), [45, "stop"]);
});

test("round 6 K3: state carries the policy, each organization's goals and the session ids of persona sessions", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	const state = await w.kernel.query.state();
	assert.deepEqual(state.policy.voice.allowed, ["webspeech", "openai-live", "gemini-live"]);
	assert.equal(state.policy.budget.usdPerMTok, 2);
	assert.deepEqual(state.orgs.find((org) => org.id === "vlay").goals.map((goal) => goal.id), [GOAL.id]);
	assert.ok(state.personaSessions.includes(sessionId));
	assert.equal(new Set(state.personaSessions).size, state.personaSessions.length);
	assert.equal(state.personaSessions.includes("an-inbox-session"), false);
});

test("round 6 K4: query.work ranks the items, so the later one that serves a weight-5 goal comes first", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: { id: "g5", period: "week", weight: 5, title: "출시" } });
	const first = await order(w, { title: "첫째" });
	w.clock += MIN;
	const second = await order(w, { title: "둘째" });
	w.clock += MIN;
	const third = await order(w, { title: "셋째" });
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId: third, assignee: "dev", goalId: "g5" });
	assert.deepEqual(w.kernel.query.work().map((item) => item.id), [third, first, second]);
	assert.deepEqual(w.kernel.query.work({ state: "routed" }).map((item) => item.id), [first, second]);
});

test("round 6 K5: two overlapping items of different organizations appear once under conflicts", async (t) => {
	const w = await setup({ biz: true });
	t.after(w.cleanup);
	await w.ok(OWNER, "calendar.put", { item: { id: "c1", org: "vlay", start: "2026-12-08T01:00:00.000Z", end: "2026-12-08T03:00:00.000Z", title: "출시 회의" } });
	await w.ok(OWNER, "calendar.put", { item: { id: "c2", org: "biz", start: "2026-12-08T02:00:00.000Z", end: "2026-12-08T04:00:00.000Z", title: "고객 미팅" } });
	await w.ok(OWNER, "calendar.put", { item: { id: "c3", org: "biz", start: "2026-12-08T05:00:00.000Z", end: "2026-12-08T06:00:00.000Z", title: "정리" } });
	const calendar = w.kernel.query.calendar();
	assert.deepEqual(calendar.items.map((item) => item.id), ["c1", "c2", "c3"]);
	assert.equal(calendar.conflicts.length, 1);
	assert.deepEqual([calendar.conflicts[0].a.id, calendar.conflicts[0].b.id], ["c1", "c2"]);
});

test("a head cannot replace another organization's calendar item by reusing its id", async (t) => {
	const w = await setup({ biz: true });
	t.after(w.cleanup);
	const slot = { id: "c1", org: "biz", start: "2026-12-08T01:00:00.000Z", end: "2026-12-08T02:00:00.000Z", title: "고객 미팅" };
	const rows = () => w.kernel.query.calendar().items.map((item) => [item.id, item.org, item.title]);
	await w.ok(BIZ_HEAD, "calendar.put", { item: slot });
	assert.equal((await w.exec(HEAD, "calendar.put", { item: { ...slot, org: "vlay", title: "출시 회의" } })).code, "forbidden");
	assert.deepEqual(rows(), [["c1", "biz", "고객 미팅"]]);
	await w.ok(HEAD, "calendar.put", { item: { ...slot, id: "c2", org: "vlay", title: "출시 회의" } });
	assert.equal((await w.exec(BIZ_HEAD, "calendar.put", { item: { ...slot, id: "c2", org: "biz" } })).code, "forbidden");
	await w.ok(BIZ_HEAD, "calendar.put", { item: { ...slot, title: "고객 미팅 2" } });
	assert.deepEqual(rows(), [["c1", "biz", "고객 미팅 2"], ["c2", "vlay", "출시 회의"]]);
	await w.ok(OWNER, "calendar.put", { item: { ...slot, org: "vlay", title: "주인이 옮김" } });
	assert.deepEqual(rows()[0], ["c1", "vlay", "주인이 옮김"]);
});

test("round 7 K6: a showing by voice without nextAt gets the sweep's next nudge time and no push follows at once", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { proposalId } = await w.ok(SYSTEM, "proposal.open", {
		family: "survey",
		org: "vlay",
		question: "q?",
		text: "q?",
		speakable: "q?",
		options: [{ value: "a" }, { value: "b" }],
		effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
	});
	const proposal = () => w.proposals().find((entry) => entry.id === proposalId);
	const notices = () => w.noticesFor(`proposal:${proposalId}`).length;
	await w.tick();
	assert.equal(notices(), 1);
	w.clock += 50 * MIN;
	assert.ok(proposal().nextAt < w.clock);
	const heardAt = w.clock;
	await w.ok(OWNER, "proposal.shown", { proposalId, at: heardAt, via: "voice", form: "full" });
	assert.equal(proposal().nextAt, heardAt + 45 * MIN);
	await w.tick();
	assert.equal(notices(), 1);
	w.clock = heardAt + 46 * MIN;
	await w.tick();
	assert.equal(notices(), 2);

	// A showing that names its next time keeps it.
	await w.ok(SYSTEM, "proposal.shown", { proposalId, at: w.clock, via: "push", nextAt: w.clock + 7 * MIN, form: "medium" });
	assert.equal(proposal().nextAt, w.clock + 7 * MIN);
	// Heard at 22:50 local (+09:00): the next nudge waits for the end of the quiet hours at 08:00.
	w.clock = Date.UTC(2026, 11, 7, 13, 50);
	await w.ok(OWNER, "proposal.shown", { proposalId, at: w.clock, via: "voice", form: "full" });
	assert.equal(proposal().nextAt, Date.UTC(2026, 11, 7, 23, 0));
});

test("reflection runs count toward the persona's cap and its organization, and the next order is held", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const sessionId = await activate(w, await order(w));
	w.running.delete(sessionId);
	const { memoryId } = w.registry().personas.find((persona) => persona.id === "dev");
	// 2 usd of sessions and, at 2 usd per million tokens, 24 usd of reflection runs against dev's cap of 25.
	w.usage.set(sessionId, 2);
	w.reflections.set(memoryId, [{ at: w.clock, tokens: 12_000_000 }]);
	const state = await w.kernel.query.state();
	const dev = state.personas.find((entry) => entry.id === "dev");
	assert.deepEqual([dev.usedUsd, dev.budgetLevel], [26, "stop"]);
	assert.equal(state.orgs.find((entry) => entry.id === "vlay").usedUsd, 26);
	const second = await order(w, { title: "두 번째" });
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId: second, assignee: "dev" });
	await finishDockets(w, "route", second);
	await w.tick();
	assert.equal(w.item(second).state, "hold");
	assert.equal(w.launches.filter((launch) => launch.message === `org-order ${second}`).length, 0);
});

test("a reflection run from before the budget period is not counted", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { memoryId } = w.registry().personas.find((persona) => persona.id === "dev");
	// The period starts on Monday 00:00 at +09:00, ten hours before START.
	w.reflections.set(memoryId, [
		{ at: START - 11 * 60 * MIN, tokens: 12_000_000 },
		{ at: START, tokens: 1_000_000 },
	]);
	const dev = (await w.kernel.query.state()).personas.find((entry) => entry.id === "dev");
	assert.deepEqual([dev.usedUsd, dev.budgetLevel], [2, "ok"]);
});

test("D11 refreshCharters rewrites an older voice.md with one commit and commits nothing when nothing changed", async (t) => {
	const w = world();
	t.after(w.cleanup);
	assert.equal((await w.kernel.init({ chief: { id: "chief", name: "총괄" }, orgs: [] })).ok, true);
	fs.writeFileSync(path.join(w.home, "voice.md"), "<!-- omo-org layer=voice v=1 id=voice -->\n# 옛 규칙\n");
	await w.kernel.refreshCharters();
	assert.equal(w.commits.length, 2);
	assert.deepEqual(w.commits[1].paths, ["voice.md"]);
	assert.ok(fs.readFileSync(path.join(w.home, "voice.md"), "utf8").startsWith(marker("voice", "voice")));
	await w.kernel.refreshCharters();
	assert.equal(w.commits.length, 2);
});

// #73: a remote export that never finishes held the kernel's close, and with it the server's shutdown, until the drain cap.
test("closing the kernel ends a remote export pull that has not finished", { timeout: 10000 }, async (t) => {
	let started;
	const pulling = new Promise((resolve) => {
		started = resolve;
	});
	const w = await setup({
		fetchImpl: () => (url, options) => {
			started();
			return new Promise((resolve, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal.reason)));
		},
	});
	t.after(w.cleanup);
	await w.ok(OWNER, "registry.addRemote", { id: "corp", name: "회사", base: "http://pc2.invalid:4388" });
	const ticking = w.tick();
	await pulling;
	await w.kernel.close();
	await ticking;
});
