import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CHIEF, DEV, GOAL, HEAD, MIN, OWNER, QA, SYSTEM, activate, ask, jsonLines, order, report, setup as story } from "./helpers/org-world.mjs";

const ACTORS = { dev: DEV, qa: QA };

async function routeDocketDone(w, workId) {
	for (const docket of w.dockets().filter((entry) => entry.kind === "route" && entry.workId === workId && entry.state !== "done")) {
		await w.ok(HEAD, "docket.done", { docketId: docket.id });
	}
}

test("story 1: a spoken instruction walks from draft to a heard report", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const { draft } = await w.ok(OWNER, "work.draft", { to: "개발자", title: "README 고치기", body: "오타를 고쳐 주세요", doneWhen: ["오타 없음"], via: "voice" });
	assert.equal(draft.state, "draft");
	assert.equal((await w.exec(OWNER, "work.confirm", { draftId: draft.id, utterance: "응", via: "voice" })).code, "needs_tap");
	const { workId } = await w.ok(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" });
	assert.equal(w.item(workId).state, "ready");

	// One tick routes the item and launches the head's route docket.
	await w.tick();
	assert.equal(w.item(workId).state, "routed");
	const route = w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId);
	assert.equal(route.length, 1);
	assert.equal(w.launches.at(-1).message, `org-docket ${route[0].id}`);
	assert.equal(w.launches.at(-1).cwd, w.homeOf("vlay-head"));

	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	await routeDocketDone(w, workId);
	assert.equal(w.item(workId).state, "assigned");
	await w.tick();
	assert.equal(w.launches.at(-1).message, `org-order ${workId}`);
	assert.equal(w.launches.at(-1).cwd, w.homeOf("dev"));

	await w.ok(DEV, "work.ack", { workId });
	assert.equal(w.item(workId).state, "active");
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	assert.equal(w.item(workId).state, "check");
	await w.tick();
	const check = w.dockets().filter((docket) => docket.kind === "check" && docket.workId === workId);
	assert.equal(check.length, 1);
	assert.equal(w.launches.at(-1).message, `org-docket ${check[0].id}`);
	assert.equal(w.launches.at(-1).cwd, w.homeOf("vlay-head"));

	await w.ok(HEAD, "work.check", { workId, accept: true });
	assert.equal(w.item(workId).state, "done");
	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(`report:${workId}`).length, 1);
	await w.ok(OWNER, "work.heard", { workId });
	assert.ok(w.item(workId).heardAt);
	await w.tick();
	assert.equal(w.noticesFor(`report:${workId}`).length, 1);
	assert.equal(w.kernel.query.digest().filter((entry) => entry.kind === "report").length, 0);
});

test("story 2: a coordination request ends in a new order launch in another persona's home", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w);
	await activate(w, workId);
	assert.equal(w.item(workId).state, "active");
	await w.ok(DEV, "work.coord", { workId, need: "검수", reason: "범위 밖" });
	assert.equal(w.item(workId).state, "coord");
	await w.tick();
	const coord = w.dockets().filter((docket) => docket.kind === "coord");
	assert.equal(coord.length, 1);
	assert.equal(coord[0].personaId, "vlay-head");
	assert.equal(w.launches.at(-1).message, `org-docket ${coord[0].id}`);
	assert.equal(w.launches.at(-1).cwd, w.homeOf("vlay-head"));
	await w.ok(HEAD, "work.assign", { workId, assignee: "qa" });
	const item = w.item(workId);
	assert.equal(item.state, "assigned");
	assert.equal(item.assignee, "qa");
	const from = w.launches.length;
	await w.tick();
	const launched = w.newLaunches(from).filter((launch) => launch.message === `org-order ${workId}`);
	assert.equal(launched.length, 1);
	assert.equal(launched[0].cwd, w.homeOf("qa"));
	assert.equal(launched[0].resume, false);
});

test("story 3: a split item joins when both children are done and is then accepted", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w, { doneWhen: ["a", "b"] });
	await w.tick();
	await w.tick();
	assert.equal(w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId).length, 1);
	const { children } = await w.ok(HEAD, "work.split", { workId, children: [{ title: "a", covers: ["a"], doneWhen: ["a"] }, { title: "b", covers: ["b"], doneWhen: ["b"] }] });
	assert.equal(w.item(workId).state, "hold");
	assert.deepEqual(children.map((child) => w.item(child).state), ["routed", "routed"]);
	for (const [index, child] of children.entries()) {
		const assignee = index === 0 ? "dev" : "qa";
		await w.ok(HEAD, "work.assign", { workId: child, assignee });
		await w.ok(ACTORS[assignee], "work.ack", { workId: child });
		await w.ok(ACTORS[assignee], "work.report", { workId: child, report: report([index === 0 ? "a" : "b"]) });
		await w.ok(HEAD, "work.check", { workId: child, accept: true });
		assert.equal(w.item(child).state, "done");
	}
	const parent = w.item(workId);
	assert.equal(parent.state, "check");
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "joined").length, 1);
	await w.ok(HEAD, "work.check", { workId, accept: true });
	assert.equal(w.item(workId).state, "done");
});

test("story 4: two asks wait in decide, the deferred one returns once, and the last answer resumes the assignee", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["continue", "done"]), ask("a2", ["continue", "done"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	assert.equal(w.item(workId).state, "decide");
	const [first, second] = w.proposals().filter((proposal) => proposal.family === "ask").sort((a, b) => a.question.localeCompare(b.question));
	assert.ok(first && second);
	const telemetry = path.join(w.home, "telemetry");
	const opened = fs.readdirSync(telemetry).flatMap((name) => jsonLines(path.join(telemetry, name))).filter((line) => line.event === "proposal.open");
	assert.equal(opened.length, 2);
	assert.ok(opened.every((line) => line.actor === "system" && line.reason === "accepted"));

	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${first.id}`).length, 1);
	assert.equal(w.noticesFor(`proposal:${second.id}`).length, 1);
	w.clock += 20 * MIN;
	const waiting = await w.kernel.query.state();
	assert.equal(waiting.openProposals, 2);
	assert.ok(waiting.oldestWaitMs >= 20 * MIN);

	w.running.delete(sessionId);
	const before = w.launches.length;
	await w.ok(OWNER, "proposal.answer", { proposalId: first.id, choice: "continue", via: "screen" });
	const when = w.clock + 90 * MIN;
	await w.ok(OWNER, "proposal.later", { proposalId: second.id, when });
	await w.tick();
	assert.equal(w.item(workId).state, "decide");
	assert.equal(w.launches.length, before);

	w.clock = when + MIN;
	await w.tick();
	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${second.id}`).length, 2);
	assert.equal(w.item(workId).state, "decide");
	const reopened = w.kernel.query.proposals({ id: second.id })[0];
	await w.ok(OWNER, "proposal.answer", {
		proposalId: reopened.id, revision: reopened.revisions.at(-1).n, cardEpoch: reopened.cardEpoch,
		choice: "continue", via: "screen", tap: true,
	});
	const item = w.item(workId);
	assert.equal(item.state, "assigned");
	assert.equal(item.answers.length, 2);
	await w.tick();
	const resumed = w.newLaunches(before);
	assert.equal(resumed.length, 1);
	assert.equal(resumed[0].message, `org-order ${workId}`);
	assert.equal(resumed[0].resume, true);
	assert.equal(resumed[0].sessionId, sessionId);
	assert.equal(resumed[0].cwd, w.homeOf("dev"));

	const measured = w.kernel.query.metrics();
	assert.ok(measured.proposal_acceptance_rate > 0);
	assert.ok(measured.blocked_on_owner_ms > 0);
});

test("story 5: a hire named for an order holds it, and the accepted persona is onboarded and gets the order", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w, { to: "브이레이", title: "로고 그리기" });
	assert.equal(w.item(workId).requested, null);
	await w.tick();
	await w.tick();
	assert.equal(w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId).length, 1);
	const { proposalId, personaId } = await w.ok(HEAD, "registry.hirePropose", { persona: { id: "designer", org: "vlay", name: "디자이너", role: "designer", mission: "그립니다", owns: ["design"] }, workId });
	const held = w.item(workId);
	assert.equal(held.state, "hold");
	assert.equal(held.hold.wake, proposalId);
	const proposal = w.proposals().find((entry) => entry.id === proposalId);
	assert.equal(proposal.family, "hire");
	assert.equal(proposal.asked, "owner");

	const { directAction } = await w.ok(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" });
	assert.equal(w.registry().personas.find((persona) => persona.id === personaId).state, "proposed");
	assert.deepEqual(w.item(workId), held);
	await w.ok(OWNER, directAction.verb, directAction.args);
	assert.equal(w.registry().personas.find((persona) => persona.id === personaId).state, "active");
	for (const file of [path.join(w.homeOf(personaId), "AGENTS.md"), path.join(w.home, "vlay", "AGENTS.md"), path.join(w.home, "AGENTS.md")]) assert.equal(fs.existsSync(file), true, file);
	const onboard = w.dockets().filter((docket) => docket.kind === "onboard" && docket.personaId === personaId);
	assert.equal(onboard.length, 1);
	assert.equal(w.item(workId).state, "routed");

	await w.ok(HEAD, "work.assign", { workId, assignee: personaId });
	assert.equal(w.item(workId).assignee, personaId);
	const before = w.launches.length;
	await w.tick();
	const first = w.newLaunches(before).filter((launch) => launch.cwd === w.homeOf(personaId));
	assert.equal(first.length, 1);
	assert.equal(first[0].message, `org-docket ${onboard[0].id}`);
	assert.equal(first[0].runtime, "tab");
	assert.equal(first[0].layers, true);
	await w.ok({ kind: "role", personaId }, "docket.done", { docketId: onboard[0].id });
	await w.tick();
	assert.equal(w.launches.at(-1).message, `org-order ${workId}`);
	assert.equal(w.launches.at(-1).cwd, w.homeOf(personaId));
});

test("story 5 refused: the held order stays held when the owner records a hire refusal", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w, { to: "브이레이", title: "로고 그리기" });
	await w.tick();
	await w.tick();
	const { proposalId, personaId } = await w.ok(HEAD, "registry.hirePropose", { persona: { id: "designer", org: "vlay", name: "디자이너", role: "designer" }, workId });
	assert.equal(w.item(workId).state, "hold");
	await w.ok(OWNER, "proposal.answer", { proposalId, choice: "reject", via: "screen" });
	assert.equal(w.registry().personas.find((persona) => persona.id === personaId).state, "proposed");
	assert.equal(w.item(workId).state, "hold");
	assert.equal(w.item(workId).hold.wake, proposalId);
});

test("story 6: retiring the assignee stops its session and the successor gets a new order launch", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	assert.equal(w.item(workId).state, "active");
	const { proposalId } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa", reason: "역할 정리" });
	const { directAction } = await w.ok(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" });
	assert.equal(w.item(workId).assignee, "dev");
	assert.deepEqual(w.stops, []);
	await w.ok(OWNER, directAction.verb, directAction.args);
	assert.equal(w.registry().personas.find((persona) => persona.id === "dev").state, "retired");
	assert.deepEqual(w.stops, [sessionId]);
	const item = w.item(workId);
	assert.equal(item.state, "assigned");
	assert.equal(item.assignee, "qa");
	const before = w.launches.length;
	await w.tick();
	const launched = w.newLaunches(before);
	assert.equal(launched.length, 1);
	assert.equal(launched[0].message, `org-order ${workId}`);
	assert.equal(launched[0].cwd, w.homeOf("qa"));
	assert.notEqual(launched[0].sessionId, sessionId);
});

test("story 7: at the budget cap nothing launches and one budget proposal waits; a raise resumes and launches the held work", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const first = await order(w);
	const sessionId = await activate(w, first);
	// A docket queued for the persona before the cap is reached must stay queued at the cap.
	const docket = { id: "k-261207-queued", kind: "onboard", org: "vlay", personaId: "dev", subject: { type: "persona", id: "dev" }, workId: null, proposalId: null, facts: {}, attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: w.clock, result: null };
	await w.ok(SYSTEM, "docket.create", { docket });
	w.usage.set(sessionId, 25);
	w.running.delete(sessionId);
	const second = await order(w, { title: "두 번째" });
	await w.tick();
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId: second, assignee: "dev" });
	await routeDocketDone(w, second);
	w.clock += 11 * MIN;
	const before = w.launches.length;
	for (let round = 0; round < 3; round += 1) await w.tick();
	assert.equal(w.newLaunches(before).filter((launch) => launch.cwd === w.homeOf("dev")).length, 0);
	assert.equal(w.dockets().find((entry) => entry.id === docket.id).state, "queued");
	assert.equal(w.item(second).state, "hold");
	const budget = w.proposals().filter((proposal) => proposal.family === "budget");
	assert.equal(budget.length, 1);
	assert.equal(w.noticesFor(`proposal:${budget[0].id}`).length, 1);

	await w.ok(OWNER, "proposal.answer", { proposalId: budget[0].id, choice: "raise", via: "screen" });
	assert.equal(w.registry().personas.find((persona) => persona.id === "dev").budget.usd, 50);
	await w.tick();
	assert.equal(w.item(second).state, "assigned");
	// The docket that waited at the cap goes first; the order follows once it is done.
	assert.equal(w.newLaunches(before).filter((launch) => launch.message === `org-docket ${docket.id}`).length, 1);
	await w.ok(DEV, "docket.done", { docketId: docket.id });
	await w.tick();
	const launched = w.newLaunches(before).filter((launch) => launch.message === `org-order ${second}`);
	assert.equal(launched.length, 1);
	assert.equal(launched[0].cwd, w.homeOf("dev"));
});

test("story 8: the chief decides a class-auto proposal without bothering the owner, then tells him once", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await activate(w, workId, { goalId: GOAL.id });
	assert.equal(w.item(workId).goalId, GOAL.id);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["done", "continue"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals();
	assert.equal(proposal.class, "auto");
	assert.equal(proposal.asked, "chief");
	const notices = w.notices.length;
	await w.tick();
	await w.tick();
	assert.equal(w.notices.length, notices);
	assert.deepEqual(w.kernel.query.digest(), []);
	const decide = w.dockets().filter((docket) => docket.kind === "decide");
	assert.equal(decide.length, 1);
	assert.equal(decide[0].personaId, "chief");
	assert.equal(w.launches.at(-1).message, `org-docket ${decide[0].id}`);
	assert.equal(w.launches.at(-1).cwd, path.join(w.home, "office", "chief"));

	await w.ok(CHIEF, "proposal.answer", { proposalId: proposal.id, choice: "finish", reason: "문서 목표 안의 되돌릴 수 있는 일" });
	assert.equal(w.item(workId).state, "done");
	assert.equal(w.events().filter((event) => event.workId === workId && event.type === "decided" && event.by === "system").length, 1);
	const reminders = w.reminders();
	assert.equal(reminders.length, 1);
	assert.equal(reminders[0].key, `proxy-${proposal.id}`);
	assert.equal(w.kernel.query.digest().filter((entry) => entry.kind === "reminder").length, 1);
	await w.tick();
	assert.equal(w.reminders().length, 1);
});

test("story 8 escalated: after proposal.escalate the same proposal gives the owner one notice", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await activate(w, workId, { goalId: GOAL.id });
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [ask("a1", ["done", "continue"])]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals();
	assert.equal(proposal.asked, "chief");
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposal.id}`).length, 0);
	await w.ok(CHIEF, "proposal.escalate", { proposalId: proposal.id });
	await w.tick();
	await w.tick();
	assert.equal(w.noticesFor(`proposal:${proposal.id}`).length, 1);
	assert.equal(w.kernel.query.digest().filter((entry) => entry.kind === "ask" && entry.proposalId === proposal.id).length, 1);
});

test("story 9: silent docket sessions are relaunched once, fail, come back, and stop at one stuck proposal", async (t) => {
	const w = await story();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	for (let round = 0; round < 3; round += 1) {
		await w.tick();
		const routes = w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId);
		assert.equal(routes.length, round + 1);
		const docket = routes.find((entry) => entry.state === "launched");
		const runs = () => w.launches.filter((launch) => launch.message === `org-docket ${docket.id}`);
		assert.equal(runs().length, 1);
		w.running.delete(docket.sessionId);
		w.clock += 11 * MIN;
		await w.tick();
		assert.equal(runs().length, 2);
		assert.equal(runs()[1].resume, true);
		w.running.delete(docket.sessionId);
		w.clock += 11 * MIN;
		await w.tick();
		assert.equal(w.dockets().find((entry) => entry.id === docket.id).state, "failed");
	}
	await w.tick();
	await w.tick();
	assert.equal(w.dockets().filter((docket) => docket.kind === "route" && docket.workId === workId).length, 3);
	const stuck = w.proposals().filter((proposal) => proposal.family === "stuck");
	assert.equal(stuck.length, 1);
	assert.equal(stuck[0].options[0].args.kind, "route");
	assert.equal(stuck[0].asked, "owner");
});
