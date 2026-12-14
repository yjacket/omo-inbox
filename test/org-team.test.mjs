import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { CHIEF, DEV, HEAD, OWNER, SYSTEM, chiefOnly, order, setup } from "./helpers/org-world.mjs";

const team = { id: "product", name: "제품", head: { id: "lead", name: "지호" }, finalGoals: ["출시"] };
const org = team.id;
const charter = (w, ...parts) => fs.readFileSync(path.join(w.home, org, ...parts, "AGENTS.md"), "utf8");

async function added(t) {
	const w = await chiefOnly();
	t.after(w.cleanup);
	assert.deepEqual(await w.ok(OWNER, "team.add", team), { orgId: org, headId: team.head.id });
	return w;
}

test("team.add creates both charters and head in one commit", async (t) => {
	const w = await added(t);
	assert.equal(w.registry().orgs[0].headId, team.head.id);
	assert.deepEqual(w.registry().personas.map((p) => p.kind), ["chief", "head"]);
	assert.ok(charter(w).includes(team.finalGoals[0]));
	assert.ok(charter(w, team.head.id).includes(team.head.name));
	assert.equal(w.commits.length, 2);
	assert.deepEqual(w.commits.at(-1).paths.sort(), ["product/AGENTS.md", "product/lead/AGENTS.md", "registry.json"]);
});

test("team.add generates missing ids", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	const result = await w.ok(OWNER, "team.add", { name: team.name, head: { name: team.head.name } });
	assert.match(result.orgId, /^team-/);
	assert.match(result.headId, /^person-/);
});

test("team.add forwards validation failures without publication", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	for (const [patch, code] of [[{ head: null }, "no_head"], [{ id: "ledger" }, "reserved_id"], [{ budget: 1 }, "over_budget"]]) {
		assert.equal((await w.exec(OWNER, "team.add", { ...team, ...patch })).code, code);
	}
	assert.deepEqual(w.registry().orgs, []);
	assert.equal(w.commits.length, 1);
});

test("team.add rolls back a failed registry write", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	const before = w.registry();
	const rename = fs.renameSync;
	fs.renameSync = (from, to) => {
		if (to === path.join(w.home, "registry.json")) throw new Error("injected");
		return rename(from, to);
	};
	try {
		assert.equal((await w.exec(OWNER, "team.add", team)).code, "publication_failed");
	} finally {
		fs.renameSync = rename;
	}
	assert.deepEqual(w.registry(), before);
	assert.ok(!fs.existsSync(path.join(w.home, org)));
	assert.ok(!fs.readdirSync(w.home).some((name) => name.startsWith(".plan-")));
});

test("team.rename refreshes charter facts", async (t) => {
	const w = await added(t);
	const name = "개발";
	assert.deepEqual(await w.ok(OWNER, "team.rename", { org, name }), { orgId: org });
	assert.equal(w.registry().orgs[0].name, name);
	assert.ok(charter(w).includes(name));
	assert.ok(!charter(w).includes(team.name));
	assert.deepEqual(w.commits.at(-1).paths.sort(), ["product/AGENTS.md", "registry.json"]);
});

test("team.remove retires the head and preserves folders", async (t) => {
	const w = await added(t);
	const before = [charter(w), charter(w, team.head.id)];
	const docket = { id: "k-261207-queued", org, personaId: team.head.id, kind: "onboard", state: "queued" };
	await w.ok(SYSTEM, "docket.create", { docket });
	assert.deepEqual(await w.ok(OWNER, "team.remove", { org }), { orgId: org, headId: team.head.id });
	assert.deepEqual(w.registry().orgs, []);
	assert.equal(w.registry().personas.find((p) => p.id === team.head.id).state, "retired");
	assert.equal(w.dockets()[0].state, "failed");
	assert.deepEqual([charter(w), charter(w, team.head.id)], before);
	assert.equal((await w.exec(OWNER, "team.add", { ...team, head: { name: "새 리더" } })).code, "home_exists");
});

test("team.add refuses the name of the pause flag and the organization keeps running", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	const result = await w.exec(OWNER, "team.add", { ...team, id: "paused" });
	assert.equal(result.code, "reserved_id");
	assert.equal((await w.kernel.query.state()).paused, false);
});

test("removing the last team starts the start-up again as a new epoch with its own notice", async (t) => {
	const w = await chiefOnly();
	t.after(w.cleanup);
	await w.tick();
	assert.deepEqual(w.notices.map((notice) => notice.key), ["startup:survey:1"]);
	await w.ok(OWNER, "team.add", team);
	await w.ok(OWNER, "team.remove", { org });
	await w.tick();
	const { stage, epoch, round, held } = (await w.kernel.query.state()).startup;
	assert.deepEqual([stage, epoch, round, held], ["survey", 2, 1, null]);
	assert.deepEqual(w.notices.map((notice) => notice.key), ["startup:survey:1", "startup:survey:2"]);
});

test("removing the last team starts a survey", async (t) => {
	const w = await added(t);
	await w.ok(OWNER, "team.remove", { org });
	await w.tick();
	assert.deepEqual(w.dockets().map((d) => d.kind), ["survey"]);
});

test("team.remove reports active roles", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const before = w.registry();
	const result = await w.exec(OWNER, "team.remove", { org: "vlay" });
	assert.deepEqual([result.code, result.personaIds], ["busy", ["dev", "qa"]]);
	assert.deepEqual(w.registry(), before);
});

test("team.remove reports open work", async (t) => {
	const w = await added(t);
	const workId = await order(w, { to: team.head.name });
	const before = w.registry();
	const result = await w.exec(OWNER, "team.remove", { org });
	assert.deepEqual([result.code, result.workIds, result.personaIds, result.proposalIds, result.sessionIds], ["busy", [workId], [], [], []]);
	assert.deepEqual(w.registry(), before);
});

test("team.remove lists parked proposals and unproven head sessions", async (t) => {
	const w = await added(t);
	const { proposalId } = await w.ok(SYSTEM, "proposal.open", { family: "survey", org,
		effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true } });
	await w.ok(OWNER, "proposal.later", { proposalId });
	await w.ok(SYSTEM, "docket.create", { docket: { id: "k-261207-closed", org, personaId: team.head.id, sessionId: "unknown", state: "done" } });
	const result = await w.exec(OWNER, "team.remove", { org });
	assert.deepEqual([result.code, result.proposalIds, result.sessionIds], ["busy", [proposalId], ["unknown"]]);
});

test("team verbs and startup.resume are owner-only", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	for (const actor of [CHIEF, HEAD, DEV, SYSTEM]) {
		for (const verb of ["team.add", "team.rename", "team.remove", "startup.resume"]) {
			assert.equal((await w.exec(actor, verb, { org: "vlay" })).code, "forbidden");
		}
	}
});
