import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrgHttp } from "../src/org-http.mjs";
import { normalizeGoal } from "../src/org/goals.mjs";
import { routineSummary } from "../src/org/owner.mjs";
import { PLAN_LIMITS, planDigest } from "../src/org/orgplan.mjs";
import { personaModelOptions } from "../src/org/registry.mjs";
import { CHIEF, MIN, OWNER, PLAN, REPORT, SYSTEM, chiefOnly, mtimes, setup } from "./helpers/org-world.mjs";

const byKind = (w, kind) => w.dockets().filter((d) => d.kind === kind);
const state = async (w) => (await w.kernel.query.state()).startup;
const hire = { name: "나래", mission: "설계" };

async function start(t, options) {
	const w = await chiefOnly(options);
	t.after(w.cleanup);
	return w;
}

test("first tick launches the chief survey", async (t) => {
	const w = await start(t);
	await w.tick();
	assert.deepEqual(w.dockets().map((d) => [d.kind, d.state, d.personaId]), [["survey", "launched", CHIEF.personaId]]);
	assert.deepEqual(w.launches.map((l) => l.message), [`org-docket ${w.dockets()[0].id}`]);
	assert.deepEqual(w.observes, [{ force: true }]);
});

test("three ticks leave one survey docket", async (t) => {
	const w = await start(t);
	for (let i = 0; i < 3; i++) await w.tick();
	assert.equal(byKind(w, "survey").length, 1);
	assert.deepEqual(w.observes.map(({ force }) => force), [true, false, false]);
});

test("a local team skips startup", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	for (let i = 0; i < 3; i++) await w.tick();
	assert.equal(byKind(w, "survey").length, 0);
	assert.equal(w.startup(), null);
	assert.equal(await state(w), null);
	assert.deepEqual(w.observes, Array(3).fill({ force: false }));
});

test("paused chief-only ticks do nothing", async (t) => {
	const w = await start(t, { paused: true });
	for (let i = 0; i < 3; i++) await w.tick();
	assert.deepEqual([w.dockets(), w.observes, w.notices, w.startup()], [[], [], [], null]);
	assert.equal((await w.exec(CHIEF, "survey.report", { report: REPORT })).code, "paused");
});

test("survey facts read the latest observation and open threads", async (t) => {
	const w = await start(t);
	await w.tick();
	const facts = async () => (await w.kernel.query.docket(w.dockets()[0].id)).facts;
	assert.equal((await facts()).recent, null);
	const recent = { projects: [{ name: "app" }] };
	const routine = { table: Array.from({ length: 7 }, () => Array(24).fill(0)) };
	w.writeSummary({ at: w.clock, recent, routine });
	w.threads.push({ title: "app", product: "app", status: "working", at: w.clock });
	assert.deepEqual(await facts(), { recent, routine, screens: [], owner: { routine: routineSummary({ known: false }) }, observedAt: w.clock, threads: w.threads, epoch: 1, round: 1,
		roster: { teams: 0, personas: [{ id: "chief", kind: "chief", name: "총괄" }] } });
	assert.equal((await state(w)).observedAt, w.clock);
});

test("invalid survey reports write nothing", async (t) => {
	const w = await start(t);
	await w.tick();
	const before = w.commits.length;
	for (const patch of [
		...Object.keys(REPORT).map((key) => ({ [key]: undefined })),
		{ findings: [{ claim: "x", evidence: [] }] },
		...["text", "OCR", "Url"].map((key) => ({ extra: [{ [key]: "x" }] })),
	]) assert.equal((await w.exec(CHIEF, "survey.report", { report: { ...REPORT, ...patch } })).code, "bad_survey");
	assert.deepEqual(w.surveys(), []);
	assert.equal(w.commits.length, before);
});

test("survey.report requires the chief's launched docket", async (t) => {
	const w = await start(t);
	assert.equal((await w.exec(CHIEF, "survey.report", { report: REPORT })).code, "bad_state");
	await w.tick();
	assert.equal((await w.exec(OWNER, "survey.report", { report: REPORT })).code, "forbidden");
	assert.deepEqual(w.surveys(), []);
});

test("valid survey files one record and one commit", async (t) => {
	const w = await start(t);
	await w.tick();
	const before = w.commits.length;
	const { surveyId } = await w.ok(CHIEF, "survey.report", { report: REPORT });
	assert.match(surveyId, /^s-\d{6}-[a-z0-9]{6}$/);
	assert.deepEqual(w.surveys(), [{ v: 1, id: surveyId, by: "chief", at: w.clock, epoch: 1, docketId: w.dockets()[0].id, report: REPORT }]);
	assert.deepEqual(w.commits.slice(before).map((c) => c.paths), [[`office/survey/${surveyId}.json`]]);
	assert.equal((await state(w)).surveyId, surveyId);
});

async function hired(t) {
	const w = await start(t);
	await w.tick();
	await w.ok(CHIEF, "survey.report", { report: REPORT });
	w.clock += MIN;
	const { personaId } = await w.ok(CHIEF, "consultant.hire", hire);
	return { w, actor: { kind: "consultant", personaId } };
}

test("chief hires the policy consultant and closes the survey", async (t) => {
	const { w, actor } = await hired(t);
	const { policy } = await w.kernel.query.state();
	const p = w.registry().personas.find(({ id }) => id === actor.personaId);
	assert.deepEqual([p.kind, p.model, p.thinking, p.mission, p.home, p.budget.usd],
		["consultant", policy.improve.models.decide[0], "xhigh", hire.mission, w.homeOf(p.id, "office"), policy.budget.seeds.consultant]);
	assert.ok(fs.readFileSync(path.join(p.home, "AGENTS.md"), "utf8").includes(p.name));
	assert.equal(w.dockets()[0].state, "done");
	assert.equal(w.startup().since, w.clock);
});

test("chief hire requires a launched survey and a report for that round", async (t) => {
	const w = await start(t);
	const attempt = () => w.exec(CHIEF, "consultant.hire", hire);
	assert.equal((await attempt()).code, "bad_state");
	await w.tick();
	assert.equal((await attempt()).code, "no_survey");
	await w.ok(CHIEF, "survey.report", { report: REPORT });
	await w.ok(CHIEF, "docket.done", { docketId: w.dockets()[0].id });
	await w.tick();
	assert.equal((await attempt()).code, "no_survey");
});

test("a local team blocks a chief hire even after filing", async (t) => {
	const w = await start(t);
	await w.tick();
	await w.ok(CHIEF, "survey.report", { report: REPORT });
	await w.ok(OWNER, "team.add", { name: "제품", head: { name: "지호" } });
	assert.equal((await w.exec(CHIEF, "consultant.hire", hire)).code, "bad_state");
});

test("second consultant is refused", async (t) => {
	const { w } = await hired(t);
	for (const actor of [OWNER, CHIEF]) assert.equal((await w.exec(actor, "consultant.hire", hire)).code, "consultant_exists");
});

async function consulting(t) {
	const result = await hired(t);
	await result.w.tick();
	return result;
}

test("the first tick after hire creates one consult docket with the stored survey", async (t) => {
	const { w } = await hired(t);
	const [survey] = w.surveys();
	assert.ok(survey);
	await w.tick();
	const consult = byKind(w, "consult");
	assert.equal(consult.length, 1);
	assert.ok(["queued", "launched"].includes(consult[0].state));
	assert.deepEqual((await w.kernel.query.docket(consult[0].id)).facts.survey, survey);
});

test("consult docket carries the stored survey and policy facts", async (t) => {
	const { w, actor } = await consulting(t);
	await w.tick();
	const consult = byKind(w, "consult");
	assert.equal(consult.length, 1);
	const { facts, sessionId } = await w.kernel.query.docket(consult[0].id);
	assert.deepEqual(w.kernel.query.actorForSession(sessionId), actor);
	const { policy } = await w.kernel.query.state();
	assert.deepEqual(facts.survey, w.surveys()[0]);
	assert.deepEqual(facts.registry.bannedNames, w.registry().bannedNames);
	assert.deepEqual(facts.seeds, policy.budget.seeds);
	assert.deepEqual(facts.models, personaModelOptions(policy));
	assert.deepEqual(facts.limits, PLAN_LIMITS);
	assert.equal(facts.previous, null);
});

test("a fruitless survey gets a new round", async (t) => {
	const w = await start(t);
	await w.tick();
	await w.ok(CHIEF, "docket.done", { docketId: w.dockets()[0].id });
	await w.tick();
	assert.deepEqual(byKind(w, "survey").map((d) => d.facts.round).sort(), [1, 2]);
});

test("three fruitless rounds hold until owner resumes", async (t) => {
	const w = await start(t);
	assert.equal((await w.exec(OWNER, "startup.resume", {})).code, "bad_state");
	for (let round = 1; round <= 3; round++) {
		await w.tick();
		const docket = w.dockets().find((d) => d.facts.round === round);
		await w.ok(CHIEF, "docket.done", { docketId: docket.id });
		w.clock += MIN;
	}
	const afterThird = w.allNotices.length;
	await w.tick();
	await w.tick();
	assert.equal(w.allNotices.slice(afterThird).filter(({ key }) => key.startsWith("startup:")).length, 1);
	assert.equal(byKind(w, "survey").length, 3);
	assert.equal(w.startup().held, "stalled");
	assert.equal(w.noticesFor("startup:stalled:1").length, 1);
	assert.equal(w.dockets().length, 3);
	assert.deepEqual(await w.ok(OWNER, "startup.resume", {}), { epoch: 2 });
	await w.tick();
	assert.equal(w.dockets().length, 4);
	assert.deepEqual(w.dockets().find((d) => d.state === "launched").facts, { epoch: 2, round: 1 });
});

test("plan.propose needs a launched consultant docket", async (t) => {
	const { w, actor } = await hired(t);
	assert.equal((await w.exec(actor, "plan.propose", { plan: PLAN })).code, "bad_state");
	await w.tick();
	for (const other of [CHIEF, OWNER]) assert.equal((await w.exec(other, "plan.propose", { plan: PLAN })).code, "forbidden");
	await w.ok(OWNER, "kernel.pause", {});
	assert.equal((await w.exec(actor, "plan.propose", { plan: PLAN })).code, "paused");
});

test("invalid plans preserve the launched consult docket", async (t) => {
	const { w, actor } = await consulting(t);
	const [team, other] = PLAN.teams;
	for (const [code, teams] of [
		["no_team", []], ["no_head", [{ ...team, head: null }]], ["duplicate_name", [team, { ...other, name: team.name }]],
		["banned_name", [{ ...team, name: "pepper" }]], ["over_budget", [{ ...team, budget: 1 }]],
		["bad_parent", [{ ...team, goals: team.goals.slice(-1) }]],
	]) {
		assert.equal((await w.exec(actor, "plan.propose", { plan: { ...PLAN, teams } })).code, code);
		assert.deepEqual(w.proposals(), []);
		assert.equal(byKind(w, "consult")[0].state, "launched");
	}
	// The refusal names the place in the plan, so the consultant can fix that field.
	const refused = await w.exec(actor, "plan.propose", { plan: { ...PLAN, teams: [team, { ...other, head: { ...other.head, preset: "nope" } }] } });
	assert.deepEqual([refused.code, refused.path], ["bad_preset", "teams[1]"]);
});

async function proposed(t) {
	const { w, actor } = await consulting(t);
	const result = await w.ok(actor, "plan.propose", { plan: PLAN });
	return { w, actor, result, card: w.proposals()[0] };
}

test("one owner orgplan card closes the consult docket", async (t) => {
	const { w, actor, result, card } = await proposed(t);
	assert.deepEqual(result, { proposalId: card.id, revision: 1 });
	assert.equal(w.proposals().length, 1);
	assert.deepEqual([card.family, card.asked, card.class, card.planBy, card.surveyId], ["orgplan", "owner", "owner", actor.personaId, w.surveys()[0].id]);
	assert.deepEqual(card.options.map((o) => o.value), ["accept", "revise", "reject"]);
	assert.equal(card.subject.id, planDigest(card.plan));
	assert.equal(byKind(w, "consult")[0].state, "done");
});

test("a second plan while the card waits is plan_open", async (t) => {
	const { w, actor, card } = await proposed(t);
	assert.equal((await w.exec(actor, "plan.propose", { plan: PLAN })).code, "plan_open");
	assert.deepEqual(w.proposals(), [card]);
});

test("all orgplan choices require a screen tap", async (t) => {
	const { w, card } = await proposed(t);
	for (const choice of ["accept", "revise", "reject"]) {
		for (const via of ["voice", "keyboard", "screen"]) {
			assert.equal((await w.exec(OWNER, "proposal.answer", { proposalId: card.id, choice, revision: 1, via, text: "내용" })).code, "needs_tap");
		}
	}
	assert.deepEqual(w.proposals(), [card]);
});

// Exercise the real one-use grant without opening a listening socket.
async function grant(w, card, choice, text) {
	const http = createOrgHttp({
		kernel: w.kernel, live: {}, home: w.home, now: () => w.clock, allow: () => true,
		sendJson: (res, status, json) => Object.assign(res, { status, json }), readBody: async ({ body }) => body,
	});
	const post = async (route, body) => {
		const res = {};
		await http.handlePost(res, { body }, ["", "api", "org", route], "local");
		return res.json;
	};
	const { revision, cardEpoch } = w.kernel.query.cardView(card);
	const { token } = await post("confirm", { subject: { type: "proposal", id: card.id }, revision, choice, text, cardEpoch });
	assert.ok(token);
	return () => post("cmd", { commandId: `tap-${choice}-${revision}`, verb: "proposal.answer", confirm: token,
		args: { proposalId: card.id, revision, choice, text } });
}

test("registry change after showing makes accept stale_card", async (t) => {
	const { w, card } = await proposed(t);
	const accept = await grant(w, card, "accept");
	await w.ok(OWNER, "registry.rename", { personaId: "chief", name: "새 총괄" });
	assert.equal((await accept()).code, "stale_card");
	assert.deepEqual(w.proposals(), [card]);
	assert.deepEqual(w.registry().orgs, []);
});

test("tap accept publishes all teams, goals and charters", async (t) => {
	const { w, card } = await proposed(t);
	const accept = await grant(w, card, "accept");
	w.clock += 1;
	assert.deepEqual(await accept(), { ok: true, result: { proposalId: card.id, choice: "accept", state: "accepted",
		effect: { orgs: ["product", "ops"], personas: ["product-head", "frontend", "ops-head"], goals: 5 } } });
	assert.equal((await accept()).code, "needs_tap");
	const { orgs, personas } = w.registry();
	assert.equal(orgs.length, 2);
	assert.equal(personas.length, 5);
	for (const team of PLAN.teams) {
		const org = orgs.find((o) => o.id === team.id);
		assert.deepEqual([org.name, org.headId, org.finalGoals, org.budget.usd], [team.name, team.head.id, team.finalGoals, team.budget]);
		const file = (...parts) => fs.readFileSync(path.join(w.home, team.id, ...parts), "utf8");
		assert.ok(file("AGENTS.md").includes(team.finalGoals[0]));
		assert.deepEqual(JSON.parse(file("goals.json")), team.goals.map(normalizeGoal));
		for (const person of [team.head, ...team.roles ?? []]) {
			const p = personas.find((p) => p.id === person.id);
			assert.deepEqual([p.kind, p.org, p.state, p.createdAt], [person.job ? "role" : "head", team.id, "active", w.clock]);
			assert.ok(file(person.id, "AGENTS.md").includes(person.name));
		}
	}
	assert.ok(!fs.readdirSync(w.home).some((name) => name.startsWith(".plan-")));
});

test("accept commits definitions exactly once", async (t) => {
	const { w, card } = await proposed(t);
	const before = w.commits.length;
	await w.ok(OWNER, "proposal.answer", { proposalId: card.id, choice: "accept", via: "screen" });
	assert.deepEqual(w.commits.slice(before).map(({ paths }) => paths.sort()), [[
		"ops/AGENTS.md", "ops/goals.json", "ops/ops-head/AGENTS.md", "product/AGENTS.md", "product/frontend/AGENTS.md",
		"product/goals.json", "product/product-head/AGENTS.md", "registry.json",
	]]);
});

test("accept retires the consultant, fails active dockets and keeps its home", async (t) => {
	const { w, actor, card } = await proposed(t);
	for (const status of ["queued", "launched"]) {
		const docket = { ...byKind(w, "consult")[0], id: `k-261207-${status.slice(0, 6)}`, state: status };
		await w.ok(SYSTEM, "docket.create", { docket });
	}
	await w.ok(OWNER, "proposal.answer", { proposalId: card.id, choice: "accept", via: "screen" });
	assert.equal(w.registry().personas.find((p) => p.id === actor.personaId).state, "retired");
	assert.ok(fs.existsSync(path.join(w.homeOf(actor.personaId, "office"), "AGENTS.md")));
	assert.deepEqual(byKind(w, "consult").map((d) => d.state).sort(), ["done", "failed", "failed"]);
	assert.equal((await w.exec(actor, "plan.propose", { plan: PLAN })).code, "forbidden");
});

// The command journal must grow on refusal. Compare all business bytes and directories.
function tree(dir) {
	return Object.fromEntries(fs.readdirSync(dir, { withFileTypes: true })
		.filter(({ name }) => name !== "telemetry" && !name.startsWith("commands-"))
		.map(({ name }) => {
			const file = path.join(dir, name);
			return [name, fs.statSync(file).isDirectory() ? tree(file) : fs.readFileSync(file)];
		}));
}

for (const target of ["registry.json", "ops", "office/startup.json", "product/frontend/AGENTS.md"]) {
	test(`accept rolls back a failed move to ${target}`, async (t) => {
		const { w, card } = await proposed(t);
		const before = tree(w.home);
		const commits = w.commits.length;
		const accept = await grant(w, card, "accept");
		w.clock += MIN;
		const rename = fs.renameSync;
		let hit = false;
		fs.renameSync = (from, to) => {
			if (!hit && to.endsWith(path.sep + path.normalize(target))) {
				hit = true;
				throw new Error("injected move failure");
			}
			return rename(from, to);
		};
		try {
			assert.equal((await accept()).code, "publication_failed");
		} finally {
			fs.renameSync = rename;
		}
		assert.ok(hit);
		assert.deepEqual(tree(w.home), before);
		assert.deepEqual(w.proposals(), [card]);
		assert.equal(w.commits.length, commits);
	});
}

test("failed success receipt rolls back and persists refusal", async (t) => {
	const { w, card } = await proposed(t);
	const before = tree(w.home);
	const answer = () => w.exec(OWNER, "proposal.answer", { proposalId: card.id, choice: "accept", via: "screen" }, "receipt");
	w.crashBeforeReceipt("receipt");
	assert.equal((await answer()).code, "publication_failed");
	assert.deepEqual(tree(w.home), before);
	w.restart();
	assert.equal((await answer()).code, "publication_failed");
	assert.deepEqual(tree(w.home), before);
});

test("restart undoes an applied plan without a receipt", async (t) => {
	const { w, card } = await proposed(t);
	const before = tree(w.home);
	w.clock += MIN;
	const args = { proposalId: card.id, choice: "accept", via: "screen" };
	await w.ok(OWNER, "proposal.answer", args, "lost");
	w.dropReceipt("lost");
	w.restart();
	assert.equal((await w.exec(OWNER, "proposal.answer", args, "lost")).code, "publication_failed");
	assert.deepEqual(tree(w.home), before);
	const retry = await grant(w, card, "accept");
	assert.equal((await retry()).ok, true);
});

const revise = (card) => ({ proposalId: card.id, via: "screen", choice: "revise", text: "팀 축소" });

test("blank revision request is bad_choice", async (t) => {
	const { w, card } = await proposed(t);
	assert.equal((await w.exec(OWNER, "proposal.answer", { ...revise(card), text: "  " })).code, "bad_choice");
	assert.deepEqual(w.proposals(), [card]);
});

test("revise sends one docket with owner text", async (t) => {
	const { w, card, actor } = await proposed(t);
	const result = await w.ok(OWNER, "proposal.answer", revise(card));
	assert.equal(result.state, "revising");
	assert.equal(w.proposals()[0].state, "revising");
	assert.equal((await w.kernel.query.state()).waiting.length, 0);
	await w.tick();
	const d = await w.kernel.query.docket(result.effect.docketId);
	assert.equal(byKind(w, "revise").length, 1);
	assert.deepEqual([d.personaId, d.facts.plan, d.facts.ownerText, d.facts.revision], [actor.personaId, card.plan, revise(card).text, 1]);
});

async function revised(t) {
	const { w, card, actor } = await proposed(t);
	await w.ok(OWNER, "proposal.answer", revise(card));
	await w.tick();
	const result = await w.ok(actor, "plan.propose", { plan: { ...PLAN, teams: PLAN.teams.slice(0, 1) } });
	return { w, card, result };
}

test("revision two reopens the same card with a new digest", async (t) => {
	const { w, card, result } = await revised(t);
	assert.deepEqual(result, { proposalId: card.id, revision: 2 });
	assert.equal(w.proposals().length, 1);
	const [next] = w.proposals();
	assert.deepEqual([next.state, next.cardEpoch, next.revisions.length, next.plan.teams.length], ["open", 1, 2, 1]);
	assert.notEqual(next.subject.id, card.subject.id);
	assert.equal(next.options[0].args.digest, planDigest(next.plan));
	assert.equal(byKind(w, "revise")[0].state, "done");
});

test("revision one after revision two is stale_revision", async (t) => {
	const { w, card } = await revised(t);
	const args = { proposalId: card.id, revision: 1, cardEpoch: 1, choice: "accept", via: "screen", tap: true };
	assert.equal((await w.exec(OWNER, "proposal.answer", args)).code, "stale_revision");
	assert.deepEqual(w.registry().orgs, []);
});

test("firing the consultant during a revision reopens the card", async (t) => {
	const { w, actor, card } = await proposed(t);
	await w.ok(OWNER, "proposal.answer", revise(card));
	await w.tick();
	const fire = () => w.exec(OWNER, "persona.fire", { personaId: actor.personaId });
	assert.equal((await fire()).code, "busy");
	w.running.clear();
	assert.ok((await fire()).ok);
	const [next] = w.proposals();
	assert.deepEqual([next.state, next.cardEpoch, next.plan], ["open", 1, card.plan]);
	assert.equal(byKind(w, "revise")[0].state, "failed");
	assert.equal((await w.exec(OWNER, "proposal.answer", { ...revise(card), cardEpoch: 1 })).code, "bad_state");
	const accept = await grant(w, next, "accept");
	assert.equal((await accept()).ok, true);
});

test("reject leaves only the chief reminder and holds until resume", async (t) => {
	const { w, card } = await proposed(t);
	const registry = () => fs.readFileSync(path.join(w.home, "registry.json"));
	const before = registry();
	await w.ok(OWNER, "proposal.answer", { proposalId: card.id, choice: "reject", via: "screen", text: "다시" });
	await w.tick();
	assert.deepEqual(registry(), before);
	for (const { id } of PLAN.teams) assert.ok(!fs.existsSync(path.join(w.home, id)));
	assert.deepEqual(w.reminders().map((r) => [r.key, r.from.personaId]), [["startup-rejected", "chief"]]);
	assert.equal((await state(w)).held, "rejected");
	assert.equal(byKind(w, "consult").length, 1);
	w.clock += MIN;
	await w.ok(OWNER, "startup.resume", {});
	await w.tick();
	assert.deepEqual(w.reminders(), []);
	const next = byKind(w, "consult").find((d) => d.state === "launched");
	assert.deepEqual((await w.kernel.query.docket(next.id)).facts.previous, {
		proposalId: card.id, revision: 1, choice: "reject", ownerText: "다시", plan: card.plan,
	});
});

test("startup state follows survey, consult, plan and done", async (t) => {
	const w = await start(t);
	await w.tick();
	assert.equal((await state(w)).stage, "survey");
	await w.ok(CHIEF, "survey.report", { report: REPORT });
	const { personaId } = await w.ok(CHIEF, "consultant.hire", hire);
	assert.equal((await state(w)).stage, "consult");
	assert.equal((await state(w)).consultantId, personaId);
	await w.tick();
	const { proposalId } = await w.ok({ kind: "consultant", personaId }, "plan.propose", { plan: PLAN });
	assert.equal((await state(w)).stage, "plan");
	assert.equal((await state(w)).proposalId, proposalId);
	await w.ok(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" });
	assert.equal((await state(w)).stage, "done");
});

test("one notice each for survey, consultant and plan", async (t) => {
	const { w, actor, card } = await proposed(t);
	await w.tick();
	w.restart();
	for (let i = 0; i < 3; i++) await w.tick();
	assert.deepEqual(w.notices.map((n) => n.key), ["startup:survey:1", `startup:consultant:${actor.personaId}`, `proposal:${card.id}`]);
});

test("quiet hours defer the survey notice", async (t) => {
	const w = await start(t);
	w.clock = Date.UTC(2026, 11, 7, 15);
	await w.tick();
	assert.deepEqual(w.notices, []);
	assert.deepEqual(w.startup().noticed, {});
	w.clock += 8 * 60 * MIN;
	await w.tick();
	assert.equal(w.noticesFor("startup:survey:1").length, 1);
});

test("only confirmed notice delivery is marked", async (t) => {
	let calls = 0;
	const w = await start(t, { notify: async () => ++calls === 2 });
	await w.tick();
	assert.deepEqual(w.startup().noticed, {});
	await w.tick();
	await w.tick();
	assert.equal(calls, 2);
	assert.equal(w.startup().noticed["startup:survey:1"], w.clock);
});

test("an unchanged second survey tick writes no file", async (t) => {
	const w = await start(t);
	await w.tick();
	const before = mtimes(w.home);
	await w.tick();
	assert.deepEqual(mtimes(w.home), before);
});
