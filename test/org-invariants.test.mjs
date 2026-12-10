import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { planDispatch } from "../src/org/dispatch.mjs";
import { readback } from "../src/org/intake.mjs";
import { loadPolicy } from "../src/org/policy.mjs";
import { applyWork } from "../src/org/work.mjs";
import { activate, DEV, finishDockets, GOAL, HEAD, MIN, order, OWNER, report, setup, START, SYSTEM } from "./helpers/org-world.mjs";

test("regression: setting a persona cap to zero stops its first order", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const id = await order(w);
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId: id, assignee: DEV.personaId });
	await finishDockets(w, "route", id);
	await w.ok(OWNER, "budget.set", { id: DEV.personaId, usd: 0 });
	const before = w.launchCalls;
	await w.tick();
	assert.equal(w.launchCalls, before);
	assert.equal(w.item(id).hold.reason, "budget");
});

test("regression: the chief's read-back asks for a team or leader and cannot be sent", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { draft } = await w.ok(OWNER, "work.draft", { to: "총괄", title: "문서", body: "문서를 고쳐 주세요" });
	const response = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" });
	assert.equal(response.code, "chief_cannot_receive_work");
	assert.match(readback(draft, w.registry()), /팀이나 리더/);
	assert.equal(w.items().length, 0);
});

test("regression: an incomplete report is filed, returned for rework, and accepted only once evidenced", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const id = await order(w);
	await activate(w, id);
	const bad = { ...report(w.item(id).doneWhen), evidence: [], doneWhen: [{ criterion: w.item(id).doneWhen[0], met: true, evidence: false }] };
	await w.ok(DEV, "work.report", { workId: id, report: bad });
	assert.equal(w.item(id).state, "check");
	assert.equal(w.item(id).report.doneWhen[0].evidenceStatus, "invalid");
	assert.equal((await w.exec(HEAD, "work.check", { workId: id, accept: true })).code, "no_evidence");
	await w.ok(HEAD, "work.check", { workId: id, accept: false, gap: w.item(id).doneWhen[0] });
	assert.equal(w.item(id).state, "assigned");
	await w.ok(DEV, "work.ack", { workId: id });
	await w.ok(DEV, "work.report", { workId: id, report: report(w.item(id).doneWhen) });
	await w.ok(HEAD, "work.check", { workId: id, accept: true });
	assert.equal(w.item(id).state, "done");
});

test("regression: a failed first notice is retried and shown only once after delivery", async (t) => {
	const attempts = [];
	const delivered = [];
	const w = await setup({ notify: async (notice) => {
		attempts.push(notice.key);
		if (attempts.length === 1) throw new Error("offline");
		if (attempts.length === 2) return false;
		delivered.push(notice.key);
		return true;
	} });
	t.after(w.cleanup);
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
	const key = `proposal:${proposalId}`;
	const shown = () => w.proposals().find(({ id }) => id === proposalId).revisions.at(-1).shown;
	const first = await w.tick().then(() => null, (error) => error);
	assert.deepEqual(shown(), []);
	assert.equal(first, null);
	w.clock += MIN;
	await w.tick();
	assert.deepEqual(shown(), []);
	w.clock += MIN;
	await w.tick();
	w.clock += MIN;
	await w.tick();
	assert.deepEqual(attempts, [key, key, key]);
	assert.deepEqual(delivered, [key]);
	assert.deepEqual(shown().map(({ via }) => via), ["push"]);
});

const budgetScopes = [["persona", DEV.personaId], ["org", "vlay"], ["overall", "*"]];
const capStates = [["zero", 0, 0], ["at", 5, 5], ["over", 5, 6]];

test("launch invariant: every planned launch stops at every applicable weekly cap", async (t) => {
	const at = START - 60 * MIN;
	const work = { id: "w-261207-aaaaaa", org: "vlay", title: "문서", state: "assigned", assignee: "dev", sessionId: null, nextCheck: null };
	const event = { seq: 1, workId: work.id, at, type: "delivered", data: { resume: false } };
	const docket = { id: "k-261207-aaaaaa", org: "vlay", kind: "check", subject: { type: "work", id: work.id }, personaId: "vlay-head",
		workId: work.id, state: "queued", facts: {}, attempt: 0, sessionId: null };
	const onboard = { ...docket, kind: "onboard", subject: { type: "persona", id: "dev" }, personaId: "dev", workId: null };
	const resumedDocket = { state: "launched", attempt: 1, sessionId: "old-docket", launchedAt: at };
	const paths = [
		["new order", "dev", { items: [work] }, false],
		["assigned resume", "dev", { items: [{ ...work, sessionId: "old-work" }], events: [event] }, true],
		["active resume", "dev", { items: [{ ...work, state: "active", sessionId: "old-work" }], events: [event] }, true],
		["new route docket", "vlay-head", { items: [{ ...work, state: "routed", assignee: null }] }, false],
		["new check docket", "vlay-head", { items: [{ ...work, state: "check" }] }, false],
		["new coordination docket", "vlay-head", { items: [{ ...work, state: "coord" }] }, false],
		["new demand docket", "vlay-head", { events: [{ ...event, type: "demand", data: { to: "vlay-head" } }] }, false],
		["queued docket", "vlay-head", { dockets: [docket] }, false],
		["docket resume", "vlay-head", { dockets: [{ ...docket, ...resumedDocket }] }, true],
		["first-run onboarding", "dev", { items: [work], memoryExists: () => false }, false, "tab"],
		["queued onboarding", "dev", { dockets: [onboard] }, false, "tab"],
		["onboarding resume", "dev", { dockets: [{ ...onboard, ...resumedDocket }] }, true, "tab"],
		["chief decision docket", "chief", { proposals: [{ id: "p-261207-aaaaaa", org: "vlay", state: "open", asked: "chief", question: "결정" }] }, false],
	];
	for (const [name, personaId, input, resume, forcedRuntime] of paths) await t.test(name, () => {
		for (const runtime of ["tab", "headless"]) {
			const org = personaId === "chief" ? "office" : "vlay";
			const run = (scope, cap = 99, usd = 0) => {
				let seq = 0;
				return planDispatch({
					items: [], events: [], dockets: [], proposals: [], running: new Set(), memoryExists: () => true,
					...input,
					nowMs: START,
					uuid: () => `${(++seq).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`,
					registry: {
						orgs: [{ id: "vlay", name: "팀", headId: "vlay-head", budget: { usd: scope === "org" ? cap : 99 } }],
						personas: [["dev", "vlay", "role"], ["vlay-head", "vlay", "head"], ["chief", "office", "chief"]].map(([id, org, kind]) => ({
							id, org, kind, name: id, state: "active", runtime, budget: { usd: scope === "persona" && id === personaId ? cap : 99 },
						})),
					},
					usage: { personas: { [personaId]: usd }, orgs: { [org]: usd }, overall: usd },
					policy: loadPolicy({ budget: { overallUsd: scope === "overall" ? cap : null } }),
				});
			};
			const launches = (actions) => actions.filter(({ type }) => type === "launch");
			assert.deepEqual(launches(run()).map(({ spec }) => [spec.runtime, spec.resume]), [[forcedRuntime ?? runtime, resume]]);
			for (const [scope] of budgetScopes) {
				if (org === "office" && scope === "org") continue;
				for (const [state, cap, usd] of capStates) {
					const actions = run(scope, cap, usd);
					const label = `${runtime}/${scope}/${state}`;
					assert.equal(launches(actions).length, 0, label);
					assert.ok(actions.some(({ command }) => command?.args.family === "budget" &&
						command.args.options.some(({ scope: target }) => target?.type === scope)), label);
				}
			}
		}
	});
});

test("launch invariant: reopening in a tab uses the same caps and overall uses all teams' spend", async (t) => {
	for (const [scope, target] of budgetScopes) for (const [state, cap, usd] of capStates) await t.test(`${scope}/${state}`, async (t) => {
		const w = await setup({ biz: true });
		t.after(w.cleanup);
		const id = await order(w);
		const sessionId = await activate(w, id);
		w.running.delete(sessionId);
		const spender = scope === "overall" ? "biz-head" : "dev";
		const { memoryId } = w.registry().personas.find(({ id }) => id === spender);
		w.reflections.set(memoryId, [{ at: w.clock, tokens: usd * 500000 }]);
		await w.ok(OWNER, "budget.set", { id: target, usd: cap });
		const before = w.launchCalls;
		assert.equal((await w.exec(OWNER, "work.open", { workId: id })).code, `budget_${scope}`);
		assert.equal(w.launchCalls, before);
		await w.ok(OWNER, "budget.set", { id: target, usd: 99 });
		await w.ok(OWNER, "work.open", { workId: id });
		assert.equal(w.launches.at(-1).runtime, "tab");
		assert.equal(w.launches.at(-1).resume, true);
		assert.equal(w.launchCalls, before + 1);
	});
});

test("an overall zero cap is visible and a granted raise unblocks held work", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: DEV.personaId });
	await finishDockets(w, "route", workId);
	await w.ok(OWNER, "budget.set", { id: "*", usd: 0 });
	const before = w.launchCalls;
	await w.tick();
	assert.equal(w.launchCalls, before);
	assert.equal(w.item(workId).hold.reason, "budget");
	const [proposal] = w.proposals().filter(({ family }) => family === "budget");
	const target = proposal.options.find(({ value }) => value === "raise");
	assert.deepEqual(target.args, { id: "*", usd: 1 });
	await w.ok(OWNER, "proposal.answer", { proposalId: proposal.id, choice: "raise", via: "screen" });
	w.clock += MIN;
	await w.tick();
	assert.equal(w.launchCalls, before + 1);
});

test("launch invariant: recovery checks the current cap before replaying an unsettled launch", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: DEV.personaId });
	await finishDockets(w, "route", workId);
	w.crash = "before-launch";
	await w.tick();
	assert.ok(w.snapshot);
	w.restart();
	const { memoryId } = w.registry().personas.find(({ id }) => id === DEV.personaId);
	w.reflections.set(memoryId, [{ at: w.clock, tokens: 12500000 }]);
	const before = w.launchCalls;
	await w.tick();
	assert.equal(w.launchCalls, before);
	assert.equal(w.item(workId).hold.reason, "budget");
});

test("routing invariant: each addressee is refused or produces exactly one actionable outcome", async (t) => {
	const routes = [
		["chief name", "총괄", "chief_cannot_receive_work"],
		["chief id", "chief", "chief_cannot_receive_work"],
		["explicit chief", { org: "office", personaId: "chief" }, "chief_cannot_receive_work"],
		["leader", "조직장", "docket"],
		["role persona", "developer", "docket"],
		["role after leader assignment", "developer", "assignment"],
		["fired persona", "개발자", "incomplete"],
		["unknown", "없는 사람", "incomplete"],
		["none", undefined, "docket"],
		["legacy accepted in office", "개발자", "ask", "office"],
		["accepted with missing leader", "개발자", "ask", "vlay"],
	];
	for (const [name, to, expected, missingScope] of routes) await t.test(name, async (t) => {
		const w = await setup();
		t.after(w.cleanup);
		if (name === "fired persona") await w.ok(OWNER, "persona.fire", { personaId: DEV.personaId });
		const { draft } = await w.ok(OWNER, "work.draft", { to, title: "작업", body: "본문" });
		const accepted = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, tap: true, via: "screen" });
		const workId = accepted.result?.workId;
		if (missingScope === "office") {
			const item = { ...w.item(workId), org: "office", requested: "chief" };
			fs.writeFileSync(path.join(w.home, "ledger", "work", `${workId}.json`), JSON.stringify(item));
		} else if (missingScope === "vlay") {
			const registry = w.registry();
			registry.orgs[0].headId = "not-present";
			fs.writeFileSync(path.join(w.home, "registry.json"), JSON.stringify(registry));
		}
		for (const advance of [0, 46, 46]) {
			w.clock += advance * MIN;
			await w.tick();
			if (advance === 0 && expected === "assignment") {
				await w.ok(HEAD, "work.assign", { workId, assignee: DEV.personaId });
				await finishDockets(w, "route", workId);
			}
		}
		if (!["docket", "ask", "assignment"].includes(expected)) {
			assert.equal(accepted.code, expected);
			assert.deepEqual(w.items(), []);
			return;
		}
		assert.equal(accepted.ok, true);
		const dockets = w.dockets().filter(({ workId: id, kind, state }) => id === workId && kind === "route" && ["queued", "launched"].includes(state));
		const asks = w.proposals().filter(({ routeAsk, workId: id }) => routeAsk && id === workId);
		const outcomes = [...dockets.map(({ personaId }) => {
			assert.equal(personaId, HEAD.personaId);
			return "docket";
		}), ...asks.map(({ asked }) => {
			assert.equal(asked, "owner");
			return "ask";
		}), ...(w.item(workId).assignee ? ["assignment"] : [])];
		assert.deepEqual(outcomes, [expected]);
	});
});

test("completion invariant: report, leader acceptance, and final disposition agree on evidence", async (t) => {
	const shapes = [
		["false", { evidence: false }], ["null", { evidence: null }], ["empty string", { evidence: "" }],
		["whitespace", { evidence: "  " }], ["empty array", { evidence: [] }], ["empty object", { evidence: {} }],
		["missing field", {}], ["missing criterion", null], ["blank reference", { evidence: { ref: " " } }],
		["invalid list entry", { evidence: ["commit abc", false] }],
		["text", { evidence: "commit abc" }, true], ["reference", { evidence: { kind: "commit", ref: "abc" } }, true],
		["reference list", { evidence: ["commit abc", { kind: "commit", ref: "abc" }] }, true],
	];
	for (const [name, shape, valid] of shapes) await t.test(name, () => {
		const item = { id: "w-261207-aaaaaa", state: "active", org: "vlay", assignee: DEV.personaId, doneWhen: ["first", "second"] };
		const input = report(item.doneWhen);
		if (shape === null) input.doneWhen.pop();
		else input.doneWhen[1] = { criterion: "second", met: true, ...shape };
		const run = (item, verb, args, actor) => applyWork(item, { verb, args }, actor, { now: START, headOf: () => HEAD.personaId }).item;
		const submit = () => run(item, "report", { report: input }, DEV);
		const filed = submit();
		const check = () => run(filed, "check", { accept: true }, HEAD);
		const decide = () => run({ ...item, state: "decide", report: input }, "decide", {}, OWNER);
		assert.equal(filed.state, "check");
		if (valid) {
			assert.equal(filed.report.doneWhen[1].evidenceStatus, undefined);
			assert.equal(check().state, "done");
			assert.equal(decide().state, "done");
		} else {
			const status = shape?.evidence == null ? "missing" : "invalid";
			assert.equal(filed.report.doneWhen[1].evidenceStatus, status);
			for (const operation of [check, decide]) assert.throws(operation, { code: "no_evidence" });
		}
	});
});
