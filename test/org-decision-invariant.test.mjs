import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { createLive } from "../src/live.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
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
	const revise = (proposalId, options, extra) =>
		w.ok(HEAD, "proposal.revise", { proposalId, form: "full", text: "Revised terms", options, ...extra });
	const screen = async (page, id) => {
		if (page === "live") return (await tool("answer", { proposalId: id })).card.decision;
		const item = (await get("org", "proposals")).items.find((entry) => entry.id === id);
		const { n, options } = item.revisions.at(-1);
		return { id, revision: n, options: options ?? item.options, cardEpoch: item.cardEpoch ?? 0 };
	};
	const grant = ({ id, revision, cardEpoch }, choice, text) =>
		post("org", "confirm", { subject: { type: "proposal", id }, revision, cardEpoch, choice, text });
	const submit = ({ id, revision }, choice, token, text, commandId = `tap-${++next}`) =>
		post("org", "cmd", { commandId, verb: "proposal.answer", args: { proposalId: id, revision, choice, text, via: "screen" }, confirm: token });
	return { w, get, post, proposal, tool, turn, resume, open, revise, screen, grant, submit };
}

async function active(w, title) {
	const id = await order(w, { title });
	await activate(w, id);
	return id;
}

const slot = (id) => ({ id, org: "vlay", start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z", title: id });
const notice = (choice, args) => [choice, args];
const approvalOptions = (accept, reject) => [option("accept", "Approve", accept), option("reject", "Reject", reject)];
const approvalEffect = (family, options) => ({
	accept: [[`registry.${family}Approve`, options[0].args]],
	reject: [["registry.reject", options[1].args]],
});

const cases = {
	async ask({ w }) {
		const workId = await active(w, "Report");
		const question = ask("decision");
		await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [question]) });
		await w.ok(HEAD, "work.check", { workId, accept: true });
		const id = w.proposals().find((item) => item.workId === workId).id;
		const options = [option("decision-0", "Finish now", { next: "done" }), option("decision-1", "Continue now", { next: "continue" })];
		return { id, options, effects: {
			"decision-0": [["work.decide", { workId, done: true }]],
			"decision-1": [["work.decide", { workId, rework: true }]],
		}, verify(choice) {
			assert.equal(w.item(workId).answers.length, 1);
			assert.equal(w.item(workId).answers[0].next, choice.args.next);
		} };
	},
	async hire({ w, open }) {
		const p = (id) => ({ persona: { id, org: "vlay", name: id, role: "design" } });
		await w.ok(HEAD, "registry.hirePropose", p("old-designer"));
		await w.ok(HEAD, "registry.hirePropose", p("new-designer"));
		const options = approvalOptions({ personaId: "new-designer" }, { kind: "hire", id: "new-designer" });
		const id = await open("hire", approvalOptions({ personaId: "old-designer" }, { kind: "hire", id: "old-designer" }));
		return { id, options, effects: approvalEffect("hire", options), verify(choice) {
			const state = (id) => w.registry().personas.find((item) => item.id === id)?.state;
			assert.equal(state("old-designer"), "proposed");
			assert.equal(state("new-designer"), choice.value === "accept" ? "active" : undefined);
		} };
	},
	async retire({ w, open }) {
		await w.ok(OWNER, "registry.retirePropose", { personaId: "dev", reason: "Hand off" });
		await w.ok(OWNER, "registry.retirePropose", { personaId: "qa", reason: "Role completed" });
		const options = approvalOptions({ personaId: "qa" }, { kind: "retire", id: "qa" });
		const id = await open("retire", approvalOptions({ personaId: "dev" }, { kind: "retire", id: "dev" }));
		return { id, options, effects: approvalEffect("retire", options), verify(choice) {
			const qa = w.registry().personas.find((item) => item.id === "qa");
			assert.equal(qa.state, choice.value === "accept" ? "retired" : "active");
			assert.equal(w.registry().personas.find((item) => item.id === "dev").state, "active");
		} };
	},
	async merge({ w, open }) {
		await w.ok(OWNER, "registry.mergePropose", { from: "dev", into: "qa" });
		await w.ok(OWNER, "registry.mergePropose", { from: "qa", into: "dev" });
		const options = approvalOptions({ from: "qa", into: "dev" }, { kind: "merge", id: "qa" });
		const id = await open("merge", approvalOptions({ from: "dev", into: "qa" }, { kind: "merge", id: "dev" }));
		return { id, options, effects: approvalEffect("merge", options), verify(choice) {
			const qa = w.registry().personas.find((item) => item.id === "qa");
			assert.equal(qa.state, choice.value === "accept" ? "retired" : "active");
			assert.equal(w.registry().personas.find((item) => item.id === "dev").state, "active");
		} };
	},
	async goal({ w, open }) {
		const old = { org: "vlay", goal: { ...GOAL, weight: 1 } };
		const revised = { org: "vlay", goal: { ...GOAL, weight: 4 } };
		const choose = (args) => approvalOptions({ verb: "goal.set", args }, null);
		return {
			id: await open("goal", choose(old)), options: choose(revised), effects: { accept: [["goal.set", revised]] },
			async verify(choice) {
				const { orgs } = await w.kernel.query.state();
				assert.deepEqual(orgs[0].goals.map((item) => item.weight), choice.value === "accept" ? [4] : []);
			},
		};
	},
	async budget({ w, open }) {
		const id = await open("budget", [option("raise", "$50", { id: "vlay", usd: 50 }), option("wait", "Wait")]);
		const changed = { id: "vlay", usd: 25 };
		const before = w.registry().orgs[0].budget.usd;
		return {
			id, options: [option("raise", "$25", changed), option("wait", "Wait until next week")],
			effects: { raise: [["budget.set", changed]] },
			verify(choice) { assert.equal(w.registry().orgs[0].budget.usd, choice.value === "raise" ? 25 : before); },
		};
	},
	async rework({ w, open }) {
		const first = await active(w, "Older task");
		const workId = await active(w, "Revised task");
		await w.ok(SYSTEM, "work.hold", { workId, reason: "rework" });
		const choices = (id) => [option("again", "Resume", { workId: id }), option("reroute", "Reassign", { workId: id, assignee: null }), option("cancel", "Cancel", { workId: id })];
		return { id: await open("rework", choices(first), { workId: first }), options: choices(workId), effects: {
			again: [["work.resume", { workId }]],
			reroute: [["work.resume", { workId }], ["work.reassign", { workId, assignee: null }]],
			cancel: [["work.cancel", { workId }]],
		}, verify(choice) {
			assert.equal(w.item(first).state, "active");
			assert.notEqual(w.item(workId).state, "hold");
			if (choice.value === "cancel") assert.equal(w.item(workId).state, "cancelled");
			if (choice.value === "reroute") assert.equal(w.item(workId).assignee, null);
		} };
	},
	async stuck({ w, open }) {
		const first = await active(w, "Older task");
		const workId = await active(w, "Revised task");
		const choices = (id) => [option("again", "Try again", { workId: id }), option("stop", "Stop"), option("cancel", "Cancel", { workId: id })];
		return { id: await open("stuck", choices(first), { workId: first }), options: choices(workId), effects: {
			cancel: [["work.cancel", { workId }]],
		}, verify(choice) {
			assert.equal(w.item(first).state, "active");
			assert.equal(w.item(workId).state, choice.value === "cancel" ? "cancelled" : "active");
		} };
	},
	async conflict({ w, open }) {
		for (const id of ["slot-a", "slot-b"]) await w.ok(OWNER, "calendar.put", { item: slot(id) });
		const choices = (id) => [option("keep", "Keep"), option("drop", `Remove ${id}`, { id })];
		return { id: await open("conflict", choices("slot-a")), options: choices("slot-b"), effects: {
			drop: [["calendar.remove", { id: "slot-b" }]],
		}, verify(choice) {
			assert.deepEqual(w.kernel.query.calendar({}).items.map((item) => item.id), choice.value === "drop" ? ["slot-a"] : ["slot-a", "slot-b"]);
		} };
	},
};

const values = {
	ask: ["decision-0", "decision-1"], hire: ["accept", "reject"], retire: ["accept", "reject"],
	merge: ["accept", "reject"], goal: ["accept", "reject"], budget: ["raise", "wait"],
	rework: ["again", "reroute", "cancel"], stuck: ["again", "stop", "cancel"], conflict: ["keep", "drop"],
};

for (const [family, prepare] of Object.entries(cases)) {
	for (const page of ["live", "org"]) for (const value of values[family]) {
		test(`decision invariant /${page}: ${family}/${value}`, async (t) => {
			const f = await fixture(t);
			const { w, proposal, open, revise, screen, grant, submit } = f;
			const { id, options, effects, verify } = await prepare(f);
			const chosen = options.find((entry) => entry.value === value);
			const other = options.find((entry) => entry.value !== value).value;
			const wrongId = await open("survey", options);
			const prior = await screen(page, id);
			const older = (await grant(prior, value)).token;
			assert.ok(older);
			await revise(id, options);
			const current = await screen(page, id);
			assert.equal(current.revision, prior.revision + 1);
			assert.deepEqual(current.options.map(({ value, label }) => [value, label]), options.map(({ value, label }) => [value, label]));
			assert.deepEqual(proposal(id).revisions.at(-1).options.map(({ args }) => args), options.map(({ args }) => args));
			const currentToken = (await grant(current, value)).token;
			assert.ok(currentToken);
			const snapshot = () => ({ registry: w.registry(), work: w.items(), calendar: w.kernel.query.calendar({}) });
			const baseline = snapshot();
			const refused = async (pending, selected, token, commandId) => {
				assert.equal((await submit(pending, selected, token, undefined, commandId)).ok, false);
				assert.deepEqual(snapshot(), baseline);
				assert.deepEqual(proposal(id).answers, []);
				assert.deepEqual(proposal(wrongId).answers, []);
			};
			await refused(prior, value, older);
			await refused(current, other, currentToken);
			await refused({ ...current, id: wrongId }, value, currentToken);
			await w.ok(OWNER, "proposal.later", { proposalId: id, when: w.clock });
			const start = w.commandLines().length;
			const parkedToken = (await grant(current, value)).token;
			assert.equal(parkedToken, undefined);
			await refused(current, value, currentToken);
			await w.ok(SYSTEM, "proposal.reopen", { proposalId: id });
			const shown = await screen(page, id);
			const fresh = (await grant(shown, value)).token;
			assert.ok(fresh);
			assert.equal((await submit(shown, value, fresh, undefined, "chosen-tap")).ok, true);
			assert.equal((await submit(shown, value, fresh, undefined, "chosen-tap")).ok, false);
			assert.equal((await submit(shown, value, fresh)).ok, false);
			assert.deepEqual(proposal(id).answers.map((answer) => [answer.revision, answer.choice, answer.via]), [[shown.revision, value, "screen"]]);
			assert.deepEqual(proposal(wrongId).answers, []);
			const applied = w.commandLines().slice(start);
			const calls = applied.filter((entry) => entry.intent && entry.commandId.startsWith("chosen-tap:"));
			const parent = applied.find((entry) => entry.commandId === "chosen-tap" && entry.intent);
			assert.deepEqual(parent.intent.then.map(({ verb, args }) => notice(verb, verb === "work.decide" && args.rework ? { workId: args.workId, rework: args.rework } : args)), effects[value] ?? []);
			assert.equal(calls.length, parent.intent.then.length);
			for (const { commandId } of calls) assert.equal(applied.filter((entry) => entry.commandId === commandId && entry.result?.ok).length, 1);
			await verify(chosen);
		});
	}
}

test("gate 6 option identity: report and revision reject duplicate or blank values; Continue is not Finish", async (t) => {
	const f = await fixture(t);
	const { w, open, screen, grant, submit } = f;
	const workId = await active(w, "Two report options");
	const send = (options) => w.exec(DEV, "work.report", { workId, report: report(["오타 없음"], [{ ...ask("reply"), options }]) });
	const finish = { value: "finish", label: "Finish", next: "done" };
	const continueWork = { value: "continue", label: "Continue", next: "continue" };
	assert.equal((await send([finish, { ...continueWork, value: finish.value }])).code, "bad_options");
	assert.equal((await send([finish, { ...continueWork, value: " " }])).code, "bad_options");
	assert.equal((await send([finish, continueWork])).ok, true);
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const id = w.proposals().find((entry) => entry.workId === workId).id;
	const { code } = await w.exec(HEAD, "proposal.revise", { proposalId: id, form: "short", options: [finish, finish] });
	assert.equal(code, "bad_options");
	await assert.rejects(open("survey", [{ value: "" }]), /bad_options/);
	const card = await screen("live", id);
	const choice = card.options.find(({ label }) => label === "Continue").value;
	assert.equal((await submit(card, choice, (await grant(card, choice)).token)).ok, true);
	assert.equal(w.item(workId).answers[0].next, "continue");
	assert.notEqual(w.item(workId).state, "done");
});

test("gate 6 money: the $25 button applies $25, not the original $50", async (t) => {
	const f = await fixture(t);
	const opts = (usd) => [{ ...option("raise", `Apply $${usd}`, { id: "vlay", usd }), usd, scope: { id: "vlay" } }];
	const id = await f.open("budget", opts(50), { text: "Weekly limit $50" });
	await f.revise(id, opts(25), { text: "Set weekly cap to $25" });
	const { card } = await f.tool("answer", { proposalId: id });
	assert.ok(card.lines.includes("Set weekly cap to $25"));
	const grant = await f.grant(card.decision, "raise");
	const result = await f.submit(card.decision, "raise", grant.token);
	assert.deepEqual([result.ok, f.w.registry().orgs[0].budget.usd, card.decision.options[0].label], [true, 25, "Apply $25"]);
});

test("gate 6 owner authority: keyboard answers and the old /org revision cannot settle", async (t) => {
	const f = await fixture(t);
	const id = await f.open("survey", [option("yes", "Yes")]);
	const reply = await f.post("org", "cmd", { commandId: "keyboard", verb: "proposal.answer", args: { proposalId: id, choice: "yes", via: "keyboard" } });
	assert.equal(reply.code, "needs_tap");
	const prior = await f.screen("org", id);
	const token = (await f.grant(prior, "yes")).token;
	await f.revise(id, [option("yes", "Yes, revised")]);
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
	await f.revise(id, undefined, { text: "", speakable: condition });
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
	await f.revise(first, [option("yes", "Yes after revision")]);
	const settled = await f.screen("live", third);
	await f.submit(settled, "yes", (await f.grant(settled, "yes")).token);
	await f.tool("later", { id: last });
	assert.deepEqual((await f.resume()).decisions.map((card) => [card.decision.id, card.decision.revision]), [[first, 2], [second, 1]]);
});
