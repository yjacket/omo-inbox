import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLive } from "../src/live.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
import { planDispatch } from "../src/org/dispatch.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { DEV, GOAL, HEAD, OWNER, SYSTEM, activate, ask, order, report, setup } from "./helpers/org-world.mjs";

const effect = { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true };
const option = (value, label, args = null) => ({ value, label, args });

async function fixture(t) {
	const w = await setup();
	t.after(w.cleanup);
	const home = path.dirname(w.home);
	const live = createLive({
		home, now: () => w.clock, org: w.kernel, policy: () => DEFAULT_POLICY,
		model: { complete: async () => ({ ok: false, code: "offline" }) },
		speakable: (text) => text, inbox: {}, voiceText: () => "", log: () => {},
	});
	const http = createOrgHttp({
		kernel: w.kernel, live, home, now: () => w.clock, allow: () => true,
		sendJson: (res, status, body) => Object.assign(res, { status, body }),
		readBody: async (req) => req.body,
	});
	const get = async (api, ...route) => {
		const res = {};
		await http.handleGet(res, ["", "api", api, ...route], new URLSearchParams(), "local");
		return res.body;
	};
	const post = async (api, route, body) => {
		const res = {};
		await http.handlePost(res, { body }, ["", "api", api, route], "local");
		return res.body;
	};
	const proposal = (id) => w.kernel.query.proposals({ id })[0];
	let next = 0;
	const tool = (name, args) => post("live", "tool", { convId: "owner", id: `tool-${++next}`, name, args });
	const turn = (text) => post("live", "turn", { convId: "owner", turnId: `turn-${++next}`, text });
	const resume = () => get("live", "conversation", "owner");
	const open = (family, options, extra) => w.ok(SYSTEM, "proposal.open", {
		family, org: "vlay", question: "Proceed?", text: "Initial terms", effect, options, ...extra,
	}).then(({ proposalId }) => proposalId);
	const revise = (proposalId, extra) =>
		w.ok(HEAD, "proposal.revise", { proposalId, form: "full", text: "Revised terms", ...extra });
	const screen = async (page, id) => {
		if (page === "live") return (await tool("answer", { proposalId: id })).card.decision;
		const item = (await get("org", "proposals")).items.find((entry) => entry.id === id);
		const { n, options } = item.revisions.at(-1);
		return { id, revision: n, options: options ?? item.options, textEffectLine: item.textEffectLine, cardEpoch: item.cardEpoch ?? 0 };
	};
	const grant = ({ id, revision, cardEpoch }, choice, text) =>
		post("org", "confirm", { subject: { type: "proposal", id }, revision, cardEpoch, choice, text });
	const submit = ({ id, revision }, choice, token, text, commandId = `tap-${++next}`) =>
		post("org", "cmd", { commandId, verb: "proposal.answer", args: { proposalId: id, revision, choice, text, via: "screen" }, confirm: token });
	const execute = ({ verb, args }) => post("org", "cmd", { commandId: `direct-${++next}`, verb, args });
	return { w, get, post, proposal, tool, turn, resume, open, revise, screen, grant, submit, execute };
}

async function active(w, title) {
	const id = await order(w, { title });
	await activate(w, id);
	return id;
}

const slot = (id) => ({ id, org: "vlay", start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z", title: id });
const approvalOptions = (accept, reject) => [option("accept", "Approve", accept), option("reject", "Reject", reject)];
const persona = (w, id) => w.registry().personas.find((entry) => entry.id === id);
const candidate = (id) => ({ persona: { id, org: "vlay", name: id, role: "design" } });

function replaceOptions(w, proposal, options) {
	const file = path.join(w.home, "proposals", `${proposal.id}.json`);
	const revs = proposal.revisions.map((revision) => Object.hasOwn(revision, "options") ? { ...revision, options } : revision);
	fs.writeFileSync(file, JSON.stringify({ ...proposal, options, revisions: revs }));
}

function saveDockets(w, dockets) {
	const dir = path.join(w.home, "dockets");
	fs.mkdirSync(dir, { recursive: true });
	for (const docket of dockets) fs.writeFileSync(path.join(dir, `${docket.id}.json`), JSON.stringify(docket));
}

async function tap(f, id, choice, text, page = "live") {
	const card = await f.screen(page, id);
	const { token } = await f.grant(card, choice, text);
	assert.ok(token);
	return { card, response: await f.submit(card, choice, token, text) };
}

async function checked(w, asks, title = "Report") {
	const workId = await active(w, title);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], asks) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	return { workId, cards: w.proposals().filter((item) => item.workId === workId).sort((a, b) => a.question.localeCompare(b.question)) };
}

const cases = {
	async ask({ w }, value) {
		const { workId, cards: [card] } = await checked(w, [ask("decision")]);
		return { id: card.id, resultLine() {
			const item = w.item(workId);
			assert.deepEqual(item.answers.map(({ choice }) => choice), [value]);
			assert.equal(item.state, value === "finish" ? "done" : "assigned");
			return item.id + (item.state === "done" ? " 작업 완료" : " 작업 계속");
		} };
	},
	async hire({ w }, value) {
		await w.ok(HEAD, "registry.hirePropose", candidate("bystander"));
		const { proposalId: id } = await w.ok(HEAD, "registry.hirePropose", candidate("designer"));
		return { id, action: { verb: "registry.hirePropose", args: { ...candidate("designer"), approve: true } }, resultLine() {
			assert.equal(persona(w, "bystander").state, "proposed");
			const hired = persona(w, "designer");
			assert.equal(hired.state, value === "accept" ? "active" : "proposed");
			assert.equal(w.dockets().filter((entry) => entry.personaId === "designer" && entry.kind === "onboard").length, value === "accept" ? 1 : 0);
			return "답변만 기록";
		} };
	},
	async retire({ w }, value) {
		const workId = await active(w, "Successor's task");
		const session = w.item(workId).sessionId;
		const { proposalId: id } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
		return { id, action: { verb: "registry.retire", args: { personaId: "dev", successor: "qa" } }, resultLine() {
			const dev = persona(w, "dev");
			assert.equal(dev.state, value === "accept" ? "retired" : "active");
			assert.equal(w.running.has(session), value !== "accept");
			assert.equal(w.item(workId).assignee, value === "accept" ? "qa" : dev.id);
			if (value === "accept") assert.equal(dev.successors.at(-1), "qa");
			return "답변만 기록";
		} };
	},
	async merge({ w }, value) {
		const { proposalId: id } = await w.ok(OWNER, "registry.mergePropose", { from: "dev", into: "qa" });
		return { id, action: { verb: "registry.merge", args: { from: "dev", into: "qa" } }, resultLine() {
			const dev = persona(w, "dev");
			assert.equal(dev.state, value === "accept" ? "retired" : "active");
			assert.equal(persona(w, "qa").state, "active");
			if (value === "accept") assert.equal(dev.successors.at(-1), "qa");
			return "답변만 기록";
		} };
	},
	async goal({ w }, value) {
		const goal = { ...GOAL, weight: 4 };
		const { proposalId: id } = await w.ok(HEAD, "goal.set", { org: "vlay", goal });
		return { id, async resultLine() {
			const { orgs: [org] } = await w.kernel.query.state();
			const [saved] = org.goals;
			assert.equal(saved?.weight, value === "accept" ? 4 : undefined);
			if (!saved) return "변경 없음";
			assert.deepEqual(saved, { ...goal, state: "open", target: null, due: null, parent: null });
			const { id, period, weight, title } = saved;
			return org.id + " 목표 '" + id + "' 설정: " + JSON.stringify({ id, period, title, target: null, due: null, state: "open", weight, parent: null });
		} };
	},
	async budget({ w, open }, value) {
		const before = w.registry().orgs[0].budget.usd;
		const id = await open("budget", [option("raise", "$25", { id: "vlay", usd: 25 }), option("wait", "Wait")]);
		return { id, resultLine() {
			const [org] = w.registry().orgs;
			assert.equal(org.budget.usd, value === "raise" ? 25 : before);
			return org.budget.usd === before ? "변경 없음" : org.id + " 주간 한도 $" + org.budget.usd + "로 변경";
		} };
	},
	async rework({ w, open }, value) {
		const first = await active(w, "Other task");
		const workId = await active(w, "Held task");
		await w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
		const id = await open("rework", [option("again", "Resume", { workId }), option("reroute", "Reassign", { workId, assignee: null }), option("cancel", "Cancel", { workId })], { workId });
		return { id, resultLine() {
			const item = w.item(workId);
			assert.equal(w.item(first).state, "active");
			assert.equal(item.state, value === "cancel" ? "cancelled" : value === "reroute" ? "routed" : "active");
			return item.id + (item.state === "cancelled" ? " 취소" : item.assignee === null ? " 재개 후 새 담당자에게 재배정" : " 재개");
		} };
	},
	async stuck({ w, open, proposal }, value) {
		const workId = await order(w, { title: "Stuck task" });
		await w.ok(SYSTEM, "work.route", { workId });
		const subject = { type: "work", id: workId };
		const events = w.events();
		const dockets = Array.from({ length: 3 }, (_, i) => ({ id: "failed-" + i, kind: "route", state: "failed", subject,
			facts: { since: events.find((event) => event.type === "routed").seq } }));
		saveDockets(w, dockets);
		const args = { workId, subject, kind: "route", dockets: dockets.map((entry) => entry.id) };
		const id = await open("stuck", [option("again", "Retry", args), option("stop", "Stop", args), option("cancel", "Cancel", args)], { workId, subject });
		return { id, resultLine() {
			const pending = planDispatch({ items: w.items(), events: w.events(), dockets, proposals: [proposal(id)], registry: w.registry(),
				usage: { orgs: {}, personas: {} }, policy: DEFAULT_POLICY, nowMs: w.clock, memoryExists: () => true, running: new Set(), uuid: () => "session" });
			const retry = pending.find(({ docket }) => docket?.kind === "route");
			assert.equal(retry?.docket.subject.id, value === "again" ? workId : undefined);
			assert.equal(pending.some(({ command }) => command?.args.family === "stuck"), false);
			const item = w.item(workId);
			assert.equal(item.state, value === "cancel" ? "cancelled" : "routed");
			return "route " + item.id + (retry ? " 다시 실행" : item.state === "cancelled" ? " 취소" : " 재시도 중지");
		} };
	},
	async conflict({ w, open }, value) {
		for (const id of ["slot-a", "slot-b"]) await w.ok(OWNER, "calendar.put", { item: slot(id) });
		const id = await open("conflict", [option("keep", "Keep"), option("drop", "Remove slot-b", { id: "slot-b" })]);
		return { id, resultLine() {
			const remaining = w.kernel.query.calendar({}).items.map((item) => item.id);
			assert.deepEqual(remaining, value === "drop" ? ["slot-a"] : ["slot-a", "slot-b"]);
			return remaining.includes("slot-b") ? "변경 없음" : "일정 'slot-b' 삭제";
		} };
	},
};

const values = {
	ask: ["finish", "continue"], hire: ["accept", "reject"], retire: ["accept", "reject"],
	merge: ["accept", "reject"], goal: ["accept", "reject"], budget: ["raise", "wait"],
	rework: ["again", "reroute", "cancel"], stuck: ["again", "stop", "cancel"], conflict: ["keep", "drop"],
};

test("gate 8 finding 1: reject a stuck card whose subject and work ID disagree", async (t) => {
	const f = await fixture(t);
	const a = await active(f.w, "Task A");
	const b = await active(f.w, "Task B");
	const subject = { type: "work", id: a };
	const outcome = await f.w.exec(SYSTEM, "proposal.open", {
		family: "stuck", org: "vlay", workId: b, subject, effect,
		options: [option("cancel", "Cancel A", { workId: b, subject, kind: "route", dockets: ["docket-a"] })],
	});
	assert.equal(outcome.code, "bad_options");
	assert.equal(f.w.proposals().length, 0);
	assert.equal(f.w.item(a).state, "active");
	assert.equal(f.w.item(b).state, "active");
});

test("gate 8 finding 2: hire cannot move an accept target to a different persona", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	await w.ok(HEAD, "registry.hirePropose", candidate("designer-b"));
	const { proposalId } = await w.ok(HEAD, "registry.hirePropose", candidate("designer-a"));
	const mixed = approvalOptions({ personaId: "designer-b" }, { kind: "hire", id: "designer-a" });
	assert.equal((await w.exec(HEAD, "proposal.revise", { proposalId, form: "short", options: mixed })).code, "bad_revision");
	assert.equal((await w.exec(SYSTEM, "proposal.open", { family: "hire", org: "vlay", effect, options: mixed })).code, "bad_options");
	assert.equal(f.proposal(proposalId).state, "open");
	const { card, response } = await tap(f, proposalId, "accept");
	assert.equal(response.ok, true);
	assert.equal(persona(w, "designer-a").state, "proposed");
	assert.equal(card.options[0].effectLine, "답변만 기록");
	assert.equal(response.result.directAction.args.persona.id, "designer-a");
	assert.deepEqual((await f.execute(response.result.directAction)).result, { personaId: "designer-a", state: "active" });
	assert.equal(persona(w, "designer-b").state, "proposed");
});

test("gate 8 finding 3: a text-only report answer records exact text without rework", async (t) => {
	const f = await fixture(t);
	const { workId, cards: [proposal] } = await checked(f.w, [{ id: "date", question: "Which date works?", options: [] }]);
	const text = " Tuesday ";
	const { card, response } = await tap(f, proposal.id, null, text, "org");
	assert.equal(response.ok, true);
	const item = f.w.item(workId);
	assert.equal(item.state, "decide");
	assert.deepEqual(item.answers.map(({ choice, text }) => [choice, text]), [[null, text]]);
	assert.equal(card.textEffectLine, "답변만 기록");
});

test("gate 8 finding 3: an explicit answer-only option records without moving the work", async (t) => {
	const f = await fixture(t);
	const { workId, cards: [proposal] } = await checked(f.w, [{ id: "answer", question: "Record only?", options: [{ value: "answer-only", label: "Record only" }] }]);
	const { card, response } = await tap(f, proposal.id, "answer-only", "Tuesday");
	assert.equal(response.ok, true);
	const item = f.w.item(workId);
	assert.equal(item.state, "decide");
	assert.deepEqual(item.answers.map(({ choice, text }) => [choice, text]), [["answer-only", "Tuesday"]]);
	assert.equal(card.options[0].effectLine, "답변만 기록");
});

test("gate 8 finding 3: finish after continue completes the round", async (t) => {
	const f = await fixture(t);
	const asks = ["continue", "finish"].map((value, index) => ({ id: value, question: `${index} ${value}?`, options: [{ value, label: value }] }));
	const { workId, cards: [first, second] } = await checked(f.w, asks);
	assert.equal((await tap(f, first.id, "continue")).response.ok, true);
	assert.equal(f.w.item(workId).state, "decide");
	const { card, response } = await tap(f, second.id, "finish");
	assert.equal(response.ok, true);
	const item = f.w.item(workId);
	assert.equal(item.state, "done");
	assert.equal(card.options[0].effectLine, `${item.id} 작업 완료`);
	assert.deepEqual(item.answers.map(({ choice }) => choice), ["continue", "finish"]);
});

test("gate 8: finishing the last split child puts its parent in check", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const parent = await order(w, { doneWhen: ["a", "b"] });
	await w.tick();
	const { children: [first, last] } = await w.ok(HEAD, "work.split", { workId: parent, children: [
		{ title: "A", covers: ["a"], doneWhen: ["a"] }, { title: "B", covers: ["b"], doneWhen: ["b"] },
	] });
	for (const [workId, criterion] of [[first, "a"], [last, "b"]]) {
		await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
		await w.ok(DEV, "work.ack", { workId });
		const asks = criterion === "a" ? [] : [{ id: "finish", question: "Finish B?", options: [{ value: "finish" }] }];
		await w.ok(DEV, "work.report", { workId, report: report([criterion], asks) });
		await w.ok(HEAD, "work.check", { workId, accept: true });
	}
	assert.equal(w.item(parent).state, "hold");
	const decision = w.proposals().find(({ workId }) => workId === last);
	const { card, response } = await tap(f, decision.id, "finish");
	assert.equal(response.ok, true);
	assert.equal(w.item(last).state, "done");
	assert.equal(w.item(parent).state, "check");
	assert.equal(card.options[0].effectLine, `${w.item(last).id} 작업 완료`);
});

test("gate 8 finding 4: failed direct retirement can retry without replaying the answered card", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const first = await active(w, "First task");
	const second = await active(w, "Second task");
	const sid = w.item(first).sessionId;
	const failed = w.item(second).sessionId;
	const { proposalId } = await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", successor: "qa" });
	const card = await f.screen("live", proposalId);
	const { token } = await f.grant(card, "accept");
	const business = [w.registry(), w.items()];
	w.stopFails.add(failed);
	const answer = await f.submit(card, "accept", token, undefined, "retry-tap");
	assert.equal(answer.ok, true);
	assert.deepEqual([w.registry(), w.items()], business);
	assert.deepEqual([w.running.has(sid), w.running.has(failed)], [true, true]);
	const before = [...business, f.proposal(proposalId)];
	const failure = await f.execute(answer.result.directAction);
	assert.deepEqual([failure.ok, failure.code, failure.stoppedSessionIds, failure.failedSessionId], [false, "session_stop_failed", [sid], failed]);
	assert.deepEqual([w.registry(), w.items(), f.proposal(proposalId)], before);
	assert.deepEqual([w.running.has(sid), w.running.has(failed)], [false, true]);
	w.stopFails.delete(failed);
	assert.equal((await f.execute(answer.result.directAction)).ok, true);
	assert.deepEqual(w.stops, [sid, failed]);
	assert.deepEqual([w.item(first).assignee, w.item(second).assignee], ["qa", "qa"]);
	const dev = persona(w, "dev");
	assert.equal(dev.state, "retired");
	assert.equal(dev.successors.at(-1), "qa");
	assert.equal(card.options[0].effectLine, "답변만 기록");
	assert.equal((await f.submit(card, "accept", token)).ok, false);
});

test("gate 8 finding 5: a rework revision cannot replace again with resume", async (t) => {
	const f = await fixture(t);
	const workId = await active(f.w, "Held work");
	await f.w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
	const id = await f.open("rework", [option("again", "Try again", { workId })], { workId });
	assert.equal((await f.w.exec(HEAD, "proposal.revise", {
		proposalId: id, form: "short", options: [option("resume", "Resume", { workId })],
	})).code, "bad_revision");
	const { card, response } = await tap(f, id, "again");
	assert.equal(response.ok, true);
	assert.equal(f.w.item(workId).state, "active");
	assert.equal(card.options[0].effectLine, `${f.w.item(workId).id} 재개`);
});

test("gate 8 finding 6: stored stuck metadata outside args cannot be accepted", async (t) => {
	const f = await fixture(t);
	const workId = await order(f.w, { title: "Stuck route" });
	await f.w.ok(SYSTEM, "work.route", { workId });
	const subject = { type: "work", id: workId };
	const id = await f.open("stuck", [option("stop", "Stop", { workId, kind: "route", subject, dockets: ["d1", "d2", "d3"] })], { workId, subject });
	replaceOptions(f.w, f.proposal(id), [{ ...option("stop", "Stop", { workId }), kind: "route", subject, dockets: ["d1", "d2", "d3"] }]);
	const { response } = await tap(f, id, "stop");
	assert.equal(response.code, "bad_options");
	assert.equal(f.proposal(id).state, "open");
	assert.deepEqual(f.proposal(id).answers, []);
	assert.equal(f.w.item(workId).state, "routed");
});

for (const family of ["goal", "calendar"]) {
	test(`gate 8 finding 7: an already removed ${family} cannot settle a deletion`, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		let proposalId, choice;
		if (family === "goal") {
			await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
			({ proposalId } = await w.ok(HEAD, "goal.remove", { org: "vlay", id: GOAL.id }));
			await w.ok(OWNER, "goal.remove", { org: "vlay", id: GOAL.id });
			choice = "accept";
		} else {
			await w.ok(OWNER, "calendar.put", { item: slot("slot-a") });
			proposalId = await f.open("conflict", [option("drop", "Delete", { id: "slot-a" })]);
			await w.ok(OWNER, "calendar.remove", { id: "slot-a" });
			choice = "drop";
		}
		const { card, response } = await tap(f, proposalId, choice);
		assert.match(card.options[0].effectLine, /삭제/);
		assert.equal(response.code, "not_found");
		assert.equal(f.proposal(proposalId).state, "open");
		assert.deepEqual(f.proposal(proposalId).answers, []);
		if (family === "goal") assert.deepEqual((await w.kernel.query.state()).orgs[0].goals, []);
		else assert.deepEqual(w.kernel.query.calendar({}).items, []);
	});
}

test("gate 7 a second preissued grant cannot settle a completed proposal using the same command id", async (t) => {
	const f = await fixture(t);
	const id = await f.open("survey", [option("yes", "Yes")]);
	const card = await f.screen("org", id);
	const first = (await f.grant(card, "yes")).token;
	const second = (await f.grant(card, "yes")).token;
	assert.equal((await f.submit(card, "yes", first, undefined, "same-tap")).ok, true);
	assert.equal((await f.submit(card, "yes", second, undefined, "same-tap")).ok, false);
	assert.equal(f.proposal(id).answers.length, 1);
});

test("gate 7 hire approval alias cannot settle without its card grant", async (t) => {
	const f = await fixture(t);
	const personaId = "gate-designer";
	const { proposalId } = await f.w.ok(HEAD, "registry.hirePropose", { persona: { id: personaId, org: "vlay", name: personaId, role: "design" } });
	const card = await f.screen("org", proposalId);
	const submit = (commandId, confirm, id = personaId) => f.post("org", "cmd", {
		commandId, confirm, verb: "registry.hireApprove", args: { proposalId, revision: card.revision, personaId: id },
	});
	assert.equal((await submit("alias-keyboard")).code, "needs_tap");
	const { token } = await f.grant(card, "accept");
	assert.equal((await submit("alias-wrong-args", token, "qa")).ok, false);
	assert.equal(f.w.registry().personas.find(({ id }) => id === personaId).state, "proposed");
	assert.deepEqual(f.proposal(proposalId).answers, []);
	const receipt = await submit("alias-tap", (await f.grant(card, "accept")).token);
	assert.equal(receipt.ok, true);
	assert.equal((await submit("alias-replay", token)).ok, false);
	assert.equal(persona(f.w, personaId).state, "proposed");
	assert.equal((await f.execute(receipt.result.directAction)).ok, true);
	assert.equal(f.w.registry().personas.find(({ id }) => id === personaId).state, "active");
	assert.equal(f.proposal(proposalId).answers.length, 1);
});

for (const [verb, choice] of [["registry.reject", "reject"], ["registry.retireApprove", "accept"], ["registry.mergeApprove", "accept"]]) {
	test(`gate 7 ${verb} binds every grant to its own revision, choice and args`, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const isReject = verb === "registry.reject";
		const isMerge = verb === "registry.mergeApprove";
		const personaId = isReject ? "candidate-extra" : "dev";
		const { proposalId } = isReject
			? await w.ok(HEAD, "registry.hirePropose", { persona: { org: "vlay", id: personaId, name: personaId, role: "design" } })
			: isMerge ? await w.ok(OWNER, "registry.mergePropose", { from: personaId, into: "qa" })
				: await w.ok(OWNER, "registry.retirePropose", { personaId, successor: "qa" });
		const exact = isReject ? { kind: "hire", id: personaId } : isMerge ? { from: personaId, into: "qa" } : { personaId, successor: "qa" };
		const otherId = await f.open("survey", [option(choice, "Other")]);
		const other = await f.screen("org", otherId);
		const prior = await f.screen("org", proposalId);
		let serial = 0;
		const submit = ({ id, revision }, confirm, args = exact) => f.post("org", "cmd", {
			commandId: `settle-${++serial}`, confirm, verb, args: { proposalId: id, revision, ...args },
		});
		const before = w.registry();
		const rejected = async (card, token, args) => {
			assert.equal((await submit(card, token, args)).ok, false);
			assert.deepEqual(w.registry(), before);
			assert.deepEqual(f.proposal(proposalId).answers, []);
		};
		await rejected(prior);
		const stale = (await f.grant(prior, choice)).token;
		await f.revise(proposalId);
		const current = await f.screen("org", proposalId);
		assert.equal(current.options.find(({ value }) => value === choice).effectLine, "답변만 기록");
		await rejected(prior, stale);
		await rejected(current, (await f.grant(other, choice)).token);
		await rejected(current, (await f.grant(current, isReject ? "accept" : "reject")).token);
		await rejected(current, (await f.grant(current, choice)).token, { ...exact, extra: true });
		const parked = (await f.grant(current, choice)).token;
		await w.ok(OWNER, "proposal.later", { proposalId, when: w.clock });
		await rejected(current, parked);
		await w.ok(SYSTEM, "proposal.reopen", { proposalId });
		const fresh = await f.screen("org", proposalId);
		const { token } = await f.grant(fresh, choice);
		const receipt = await submit(fresh, token);
		assert.equal(receipt.ok, true);
		assert.equal((await submit(fresh, token)).ok, false);
		assert.deepEqual(w.registry(), before);
		if (!isReject) assert.equal((await f.execute(receipt.result.directAction)).ok, true);
		const persona = w.registry().personas.find(({ id }) => id === personaId);
		assert.equal(persona.state, isReject ? "proposed" : "retired");
		if (!isReject) assert.deepEqual(persona.successors, ["qa"]);
		assert.deepEqual(f.proposal(proposalId).answers.map(({ choice, revision }) => [choice, revision]), [[choice, current.revision]]);
	});
}

test("gate 7 a newer succession supersedes the old card without accepting it", async (t) => {
	const f = await fixture(t);
	const headId = f.w.registry().orgs[0].headId;
	const workId = await order(f.w, { title: "Head's open work" });
	await f.w.tick();
	await f.w.ok(HEAD, "work.assign", { workId, assignee: headId });
	const propose = (successor) => f.w.ok(OWNER, "registry.retirePropose", { personaId: headId, successor });
	const older = await propose("dev");
	const old = await f.screen("live", older.proposalId);
	const { token } = await f.grant(old, "accept");
	const newer = await propose("qa");
	assert.equal((await f.submit(old, "accept", token)).ok, false);
	assert.equal(f.w.registry().orgs[0].headId, headId);
	assert.equal(f.proposal(older.proposalId).state, "superseded");
	assert.deepEqual(f.proposal(older.proposalId).answers, []);
	const fresh = await f.screen("live", newer.proposalId);
	assert.equal(fresh.options[0].effectLine, "답변만 기록");
	const receipt = await f.submit(fresh, "accept", (await f.grant(fresh, "accept")).token);
	assert.equal(receipt.ok, true);
	assert.equal(f.w.registry().orgs[0].headId, headId);
	assert.equal(f.w.item(workId).assignee, headId);
	assert.equal(receipt.result.directAction.args.successor, "qa");
	assert.equal((await f.execute(receipt.result.directAction)).ok, true);
	assert.equal(f.w.registry().orgs[0].headId, "qa");
	assert.equal(f.w.item(workId).assignee, "qa");
});

test("gate 7 a failing direct merge leaves the recorded answer and registry unchanged", async (t) => {
	const f = await fixture(t);
	const { proposalId } = await f.w.ok(OWNER, "registry.mergePropose", { from: "dev", into: "qa" });
	const card = await f.screen("live", proposalId);
	const { token } = await f.grant(card, "accept");
	const { proposalId: retire } = await f.w.ok(OWNER, "registry.retirePropose", { personaId: "qa" });
	const retirement = await f.screen("org", retire);
	const retireAnswer = await f.submit(retirement, "accept", (await f.grant(retirement, "accept")).token);
	assert.equal(retireAnswer.ok, true);
	assert.equal((await f.execute(retireAnswer.result.directAction)).ok, true);
	const prior = f.w.registry();
	const receipt = await f.submit(card, "accept", token);
	assert.equal(receipt.ok, true);
	const answered = f.proposal(proposalId);
	const failure = await f.execute(receipt.result.directAction);
	assert.equal(failure.code, "bad_state");
	assert.match(failure.message, /qa|active/i);
	assert.deepEqual(f.w.registry(), prior);
	assert.equal(answered.state, "answered");
	assert.deepEqual(f.proposal(proposalId), answered);
});

test("gate 7 goal deletion has a distinct effect line and changes only the named goal", async (t) => {
	const f = await fixture(t);
	await f.w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const remove = await f.w.ok(HEAD, "goal.remove", { org: "vlay", id: GOAL.id });
	const update = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal: { ...GOAL, weight: 4 } });
	const deletion = await f.screen("live", remove.proposalId);
	const change = await f.screen("live", update.proposalId);
	assert.match(change.options[0].effectLine, /4/);
	assert.match(deletion.options[0].effectLine, /삭제/);
	assert.equal((await f.submit(deletion, "accept", (await f.grant(deletion, "accept")).token)).ok, true);
	assert.deepEqual((await f.w.kernel.query.state()).orgs[0].goals, []);
	assert.deepEqual(f.proposal(update.proposalId).answers, []);
});

for (const choice of ["again", "stop"]) {
	test(`gate 7 ${choice} affects only its own stuck subject`, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const ids = [await order(w, { title: "Task A" }), await order(w, { title: "Task B" })];
		for (const workId of ids) await w.ok(SYSTEM, "work.route", { workId });
		const events = w.events();
		const dockets = ids.flatMap((id) => Array.from({ length: 3 }, (_, i) => ({
			id: `${id}-${i}`, kind: "route", state: "failed", subject: { type: "work", id },
			facts: { since: events.find((event) => event.workId === id && event.type === "routed").seq },
		})));
		saveDockets(w, dockets);
		const plan = (proposals) => planDispatch({
			items: w.items(), events, dockets: w.dockets(), proposals, registry: w.registry(), usage: { orgs: {}, personas: {} },
			policy: DEFAULT_POLICY, nowMs: w.clock, memoryExists: () => true, running: new Set(), uuid: () => "10000000-0000-4000-8000-000000000001",
		});
		const choices = (id) => {
			const subject = { type: "work", id };
			const affected = dockets.filter((entry) => entry.subject.id === id).map((entry) => entry.id);
			return ["again", "stop"].map((value) => ({
				...option(value, value, { kind: "route", subject, dockets: affected, workId: id }),
				kind: "route", subject, dockets: affected,
			}));
		};
		const oldId = await f.open("stuck", choices(ids[0]), { workId: ids[0] });
		const proposalId = await f.open("stuck", choices(ids[1]), { workId: ids[1] });
		const shown = await f.screen("live", proposalId);
		assert.equal((await f.submit(shown, choice, (await f.grant(shown, choice)).token)).ok, true);
		const actions = plan([f.proposal(proposalId)]);
		assert.deepEqual(w.dockets().filter(({ state, kind }) => state === "queued" && kind === "route").map(({ subject }) => subject.id), choice === "again" ? [ids[1]] : []);
		assert.deepEqual(f.proposal(oldId).answers, []);
		const reopened = actions.filter(({ command }) => command?.verb === "proposal.open" && command.args.family === "stuck");
		assert.deepEqual(reopened.map(({ command }) => command.args.workId), [ids[0]]);
		assert.match(shown.options.find(({ value }) => value === choice).effectLine, new RegExp(ids[1]));
	});
}

for (const choice of ["accept", "reject"]) {
	test(`gate 7 ${choice} leaves its hold unchanged and never answers a related hire card`, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const personaId = "candidate";
		const id = await order(w, { title: "Waiting for hiring" });
		await w.ok(SYSTEM, "work.route", { workId: id });
		const { proposalId: related } = await w.ok(HEAD, "registry.hirePropose", { persona: { org: "vlay", id: personaId, name: "Candidate", role: "designer" }, workId: id });
		const options = approvalOptions({ personaId }, { kind: "hire", id: personaId });
		const shown = await f.screen("org", related);
		const { token } = await f.grant(shown, choice);
		assert.equal((await w.exec(SYSTEM, "proposal.open", { family: "hire", org: "vlay", effect, options, workId: id })).code, "pending_represented");
		assert.deepEqual(f.proposal(related).answers, []);
		assert.equal(w.item(id).hold.wake, related);
		const receipt = await f.submit(shown, choice, token);
		assert.equal(receipt.ok, true);
		assert.equal(w.item(id).hold.wake, related);
		assert.equal(w.dockets().filter(({ kind, personaId: target }) => kind === "onboard" && target === personaId).length, 0);
		if (choice === "accept") {
			assert.equal((await f.execute(receipt.result.directAction)).ok, true);
			assert.equal(w.item(id).hold, null);
		}
		assert.equal(w.dockets().filter(({ kind, personaId: target }) => kind === "onboard" && target === personaId).length, choice === "accept" ? 1 : 0);
	});
}

test("gate 7 a subsequent failed reassign rolls back the earlier resume", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await active(w, "Waiting task");
	await w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
	const before = w.item(workId);
	const proposalId = await f.open("rework", [option("reroute", "Reroute", { workId, assignee: "missing" })], { workId });
	const shown = await f.screen("live", proposalId);
	assert.equal((await f.submit(shown, "reroute", (await f.grant(shown, "reroute")).token)).ok, false);
	assert.deepEqual(w.item(workId), before);
	assert.deepEqual(f.proposal(proposalId).answers, []);
});

for (const [family, prepare] of Object.entries(cases)) {
	for (const page of ["live", "org"]) for (const value of values[family]) {
		test(`decision invariant /${page}: ${family}/${value}`, async (t) => {
			const f = await fixture(t);
			const { id, resultLine, action } = await prepare(f, value);
			const prior = await f.screen(page, id);
			await f.revise(id);
			const shown = await f.screen(page, id);
			assert.equal(shown.revision, prior.revision + 1);
			const chosen = shown.options.find((entry) => entry.value === value);
			const { token } = await f.grant(shown, value);
			const snapshot = () => [f.w.registry(), f.w.items(), f.w.dockets(), [...f.w.running]];
			const before = action && snapshot();
			const response = await f.submit(shown, value, token);
			assert.equal(response.ok, true, response.code);
			if (action) {
				assert.deepEqual(snapshot(), before);
				assert.equal(response.result.directAction.verb, action.verb);
				for (const [key, expected] of Object.entries(action.args)) {
					if (key !== "persona") assert.deepEqual(response.result.directAction.args[key], expected);
					else for (const [field, value] of Object.entries(expected)) assert.equal(response.result.directAction.args.persona[field], value);
				}
				if (value === "accept") assert.equal((await f.execute(response.result.directAction)).ok, true);
			}
			assert.equal(chosen.effectLine, await resultLine());
			assert.deepEqual(f.proposal(id).answers.map((answer) => [answer.revision, answer.choice, answer.via]), [[shown.revision, value, "screen"]]);
		});
	}
}

test("gate 6 option identity: report and revision reject duplicate or blank values; Continue is not Finish", async (t) => {
	const f = await fixture(t);
	const { w, open, screen, grant, submit } = f;
	const workId = await active(w, "Two report options");
	const send = (options) => w.exec(DEV, "work.report", { workId, report: report(["오타 없음"], [{ ...ask("reply"), options }]) });
	const finish = { value: "finish", label: "Finish" };
	const continueWork = { value: "continue", label: "Continue" };
	assert.equal((await send([finish, { ...continueWork, value: finish.value }])).code, "bad_options");
	assert.equal((await send([finish, { ...continueWork, value: " " }])).code, "bad_options");
	assert.equal((await send([finish, continueWork])).ok, true);
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const id = w.proposals().find((entry) => entry.workId === workId).id;
	const { code } = await w.exec(HEAD, "proposal.revise", { proposalId: id, form: "short", options: [finish, finish] });
	assert.equal(code, "bad_revision");
	await assert.rejects(open("survey", [{ value: "" }]), /bad_options/);
	const card = await screen("live", id);
	const choice = card.options.find(({ label }) => label === "Continue").value;
	assert.equal((await submit(card, choice, (await grant(card, choice)).token)).ok, true);
	assert.equal(w.item(workId).answers[0].choice, "continue");
	assert.notEqual(w.item(workId).state, "done");
});

test("gate 8: an old seeded offer is stale and the displayed $25 cap is applied", async (t) => {
	const f = await fixture(t);
	const opts = (usd) => [{ ...option("raise", `Apply $${usd}`, { id: "vlay", usd }), usd, scope: { id: "vlay" } }];
	const oldId = await f.open("budget", opts(50), { text: "Weekly limit $50" });
	const old = await f.screen("org", oldId);
	const { token } = await f.grant(old, "raise");
	const id = await f.open("budget", opts(25), { text: "Set weekly cap to $25" });
	fs.writeFileSync(path.join(f.w.home, "proposals", `${oldId}.json`), JSON.stringify({ ...f.proposal(oldId), state: "superseded" }));
	assert.equal(f.proposal(oldId).state, "superseded");
	assert.equal((await f.submit(old, "raise", token)).ok, false);
	assert.deepEqual(f.proposal(oldId).answers, []);
	const { card } = await f.tool("answer", { proposalId: id });
	assert.ok(card.lines.includes("Set weekly cap to $25"));
	const grant = await f.grant(card.decision, "raise");
	const result = await f.submit(card.decision, "raise", grant.token);
	const [org] = f.w.registry().orgs;
	assert.deepEqual([result.ok, org.budget.usd, card.decision.options[0].label], [true, 25, "Apply $25"]);
	assert.equal(card.decision.options[0].effectLine, `${org.id} 주간 한도 $${org.budget.usd}로 변경`);
});

test("gate 6 owner authority: keyboard answers and the old /org revision cannot settle", async (t) => {
	const f = await fixture(t);
	const id = await f.open("survey", [option("yes", "Yes")]);
	const reply = await f.post("org", "cmd", { commandId: "keyboard", verb: "proposal.answer", args: { proposalId: id, choice: "yes", via: "keyboard" } });
	assert.equal(reply.code, "needs_tap");
	const prior = await f.screen("org", id);
	const token = (await f.grant(prior, "yes")).token;
	await f.revise(id);
	assert.equal((await f.submit(prior, "yes", token)).ok, false);
	assert.deepEqual(f.proposal(id).answers, []);
});

test("gate 6 text decision: the screen grant commits the exact nonblank answer once", async (t) => {
	const f = await fixture(t);
	for (const page of ["live", "org"]) {
		const id = await f.open("survey", [], { question: "Which date works?" });
		const card = await f.screen(page, id);
		assert.deepEqual(card.options, []);
		assert.equal((await f.grant(card, null, "   ")).token, undefined);
		const text = "  Tuesday at 15:30  ";
		const { token } = await f.grant(card, null, text);
		assert.ok(token);
		assert.equal((await f.submit(card, null, token, text.trim())).ok, false);
		assert.equal((await f.submit(card, null, token, text)).ok, true);
		assert.equal(f.proposal(id).answers[0].text, text);
		assert.equal((await f.submit(card, null, token, text)).ok, false);
		assert.equal((await f.grant(card, null, text)).token, undefined);
	}
});

test("gate 6 Later: typed deferral closes the card and the old grant fails even after reopen", async (t) => {
	const f = await fixture(t);
	const id = await f.open("survey", [option("yes", "Yes")]);
	const shown = await f.screen("live", id);
	const unused = (await f.grant(shown, "yes")).token;
	const parked = (await f.grant(shown, "yes")).token;
	assert.equal((await f.turn("Later")).closedDecision, id);
	assert.equal(f.proposal(id).state, "parked");
	assert.equal((await f.submit(shown, "yes", parked)).ok, false);
	f.w.clock = f.proposal(id).nextAt;
	await f.w.ok(SYSTEM, "proposal.reopen", { proposalId: id });
	assert.equal((await f.submit(shown, "yes", unused)).ok, false);
	assert.deepEqual(f.proposal(id).answers, []);
	const current = await f.screen("live", id);
	assert.equal((await f.submit(current, "yes", (await f.grant(current, "yes")).token)).ok, true);
});

test("gate 6 speakable-only revision: next_item and answer expose the new condition in card and speech", async (t) => {
	const f = await fixture(t);
	const id = await f.open("survey", [option("yes", "Yes")]);
	const condition = "Only if the deposit is refunded.";
	await f.revise(id, { text: "", speakable: condition });
	for (const [name, args] of [["next_item", {}], ["answer", { proposalId: id }]]) {
		const result = await f.tool(name, args);
		assert.ok(result.card.lines.includes(condition));
		assert.ok(result.speech.includes(condition));
	}
});

test("gate 6 keyless: negation and instead revise, repeated quantities need restatement, whole cancel cancels", async (t) => {
	const f = await fixture(t);
	assert.equal((await f.turn("Book 2 tables for 2")).draft.revision, 1);
	assert.equal((await f.turn("make that 3")).draft.revision, 1);
	for (const [i, text] of ["Book 2 tables, no chairs", "Book the patio instead", "Book 1 patio table instead"].entries()) {
		const { draft } = await f.turn(text);
		assert.deepEqual([draft.revision, draft.body, draft.title], [i + 2, text, text]);
	}
	assert.equal((await f.turn("never mind")).draft, null);
	assert.deepEqual(f.w.items(), []);
});

test("gate 6 resume: restore every shown decision still open, not the last parked or settled card", async (t) => {
	const f = await fixture(t);
	const ids = [];
	for (let i = 0; i < 4; i += 1) {
		const id = await f.open("survey", [option("yes", `Yes ${i}`)]);
		ids.push(id);
		await f.screen("live", id);
	}
	const [first, second, third, last] = ids;
	await f.revise(first, { text: "Yes after revision" });
	const settled = await f.screen("live", third);
	await f.submit(settled, "yes", (await f.grant(settled, "yes")).token);
	await f.tool("later", { id: last });
	assert.deepEqual((await f.resume()).decisions.map((card) => [card.decision.id, card.decision.revision]), [[first, 2], [second, 1]]);
});
