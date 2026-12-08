import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_BANNED_NAMES, createRegistry } from "../src/org/registry.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const SEEDS = { org: 100, head: 15, role: 25, chief: 10 };
const [BANNED_KO, BANNED_LATIN] = DEFAULT_BANNED_NAMES;
const BANNED_UPPER = BANNED_LATIN.toUpperCase();
const BANNED_MIXED = BANNED_UPPER[0] + BANNED_LATIN.slice(1);

function setup(t) {
	const tmp = makeTmpHome("org-registry-");
	t.after(tmp.cleanup);
	const home = path.join(tmp.home, "org");
	const registry = createRegistry({ home, now: () => 1_765_000_000_000, seeds: SEEDS });
	return { home, registry };
}

function initOrg(registry) {
	return registry.init({
		chief: { id: "chief-1", name: "Jin" },
		orgs: [{ id: "acme", name: "Acme", head: { id: "acme-head", name: "Mina" }, finalGoals: ["grow"] }],
		model: "fake/fake-1",
		thinking: "high",
	});
}

function codeOf(fn) {
	try {
		fn();
	} catch (error) {
		return error.code;
	}
	return null;
}

function activeHeads(registry, org) {
	return registry.personasOf(org).filter((persona) => persona.kind === "head" && persona.state === "active");
}

test("init writes a registry that validates clean", (t) => {
	const { home, registry } = setup(t);
	initOrg(registry);
	const loaded = createRegistry({ home, now: () => 1, seeds: SEEDS }).load();
	assert.deepEqual(registry.validate(loaded), []);
	assert.equal(loaded.v, 1);
	assert.equal(loaded.rev, 1);
	assert.equal(loaded.orgs.length, 1);
	assert.equal(loaded.personas.length, 2);
	const head = loaded.personas.find((persona) => persona.id === "acme-head");
	assert.equal(head.state, "active");
	assert.equal(head.kind, "head");
	assert.equal(head.home, path.join(home, "acme", "acme-head"));
	const onDisk = JSON.parse(fs.readFileSync(path.join(home, "registry.json"), "utf8"));
	assert.deepEqual(onDisk, loaded);
});

test("the id office is reserved for the chief's home", (t) => {
	for (const args of [
		{ chief: { id: "office", name: "Jin" }, orgs: [{ id: "acme", name: "Acme", head: { id: "acme-head", name: "Mina" } }] },
		{ chief: { id: "chief-1", name: "Jin" }, orgs: [{ id: "office", name: "Acme", head: { id: "acme-head", name: "Mina" } }] },
		{ chief: { id: "chief-1", name: "Jin" }, orgs: [{ id: "acme", name: "Acme", head: { id: "office", name: "Mina" } }] },
	]) {
		const attempt = setup(t);
		assert.equal(codeOf(() => attempt.registry.init(args)), "reserved_id");
		assert.equal(attempt.registry.load(), null);
	}
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.addRemote({ id: "office", name: "Far", base: "http://127.0.0.1:4409" })), "reserved_id");
	registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	registry.hireApprove("writer");
	const loaded = registry.load();
	const orgDraft = structuredClone(loaded);
	orgDraft.orgs[0].id = "office";
	assert.deepEqual(registry.validate(orgDraft).filter((error) => error.code === "reserved_id"), [{ code: "reserved_id", path: "orgs[0].id" }]);
	const personaDraft = structuredClone(loaded);
	personaDraft.personas.find((persona) => persona.id === "writer").id = "office";
	assert.deepEqual(registry.validate(personaDraft).filter((error) => error.code === "reserved_id"), [{ code: "reserved_id", path: "personas[2].id" }]);
});

test("a refused init leaves nothing behind and the same instance can retry", (t) => {
	const { home, registry } = setup(t);
	const refused = (args) => codeOf(() => registry.init(args));
	assert.equal(registry.load(), null);
	assert.equal(refused({
		chief: { id: "chief-1", name: BANNED_MIXED },
		orgs: [{ id: "acme", name: "Acme", head: { id: "acme-head", name: "Mina" } }],
	}), "banned_name");
	assert.equal(fs.existsSync(path.join(home, "registry.json")), false);
	assert.equal(refused({
		chief: { id: "office", name: "Jin" },
		orgs: [{ id: "acme", name: "Acme", head: { id: "acme-head", name: "Mina" } }],
	}), "reserved_id");
	assert.equal(fs.existsSync(path.join(home, "registry.json")), false);
	const written = initOrg(registry);
	assert.deepEqual(registry.load(), written);
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("a refused hirePropose leaves the stored registry unchanged", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const before = structuredClone(registry.load());
	assert.equal(codeOf(() => registry.hirePropose({ id: "bad-one", org: "acme", name: BANNED_UPPER })), "banned_name");
	assert.deepEqual(registry.load(), before);
	assert.equal(registry.get("bad-one"), null);
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("budgets without an explicit value take the seeds, never zero", (t) => {
	const { registry } = setup(t);
	const initial = initOrg(registry);
	assert.deepEqual(initial.orgs[0].budget, { period: "week", usd: 100 });
	assert.deepEqual(initial.personas.find((persona) => persona.kind === "chief").budget, { period: "week", usd: 10 });
	assert.deepEqual(initial.personas.find((persona) => persona.kind === "head").budget, { period: "week", usd: 15 });
	const role = registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	assert.deepEqual(role.budget, { period: "week", usd: 25 });
	registry.hireApprove("writer");
	const paid = registry.hirePropose({ id: "editor", org: "acme", name: "Nari", budget: { period: "week", usd: 40 } });
	assert.deepEqual(paid.budget, { period: "week", usd: 40 });
	const remote = registry.addRemote({ id: "branch", name: "Branch", base: "http://127.0.0.1:4409" });
	assert.deepEqual(remote.budget, { period: "week", usd: 100 });
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("a banned name returns banned_name in either script or case", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.hirePropose({ id: "bad-one", org: "acme", name: BANNED_KO })), "banned_name");
	assert.equal(codeOf(() => registry.hirePropose({ id: "bad-two", org: "acme", name: BANNED_UPPER })), "banned_name");
	assert.equal(codeOf(() => registry.rename("acme-head", BANNED_MIXED)), "banned_name");
});

test("thinking medium on a role returns effort_floor", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const persona = { id: "writer", org: "acme", name: "Sora", thinking: "medium" };
	assert.equal(codeOf(() => registry.hirePropose(persona)), "effort_floor");
	registry.hirePropose({ ...persona, thinking: "high" });
	registry.hireApprove("writer");
	assert.equal(codeOf(() => registry.update("writer", { thinking: "medium" })), "effort_floor");
});

test("a duplicate id is refused", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.hirePropose({ id: "acme-head", org: "acme", name: "Other" })), "duplicate_id");
	assert.equal(codeOf(() => registry.hirePropose({ id: "acme", org: "acme", name: "Other" })), "duplicate_id");
	assert.equal(codeOf(() => registry.addRemote({ id: "acme", name: "Far", base: "http://127.0.0.1:4409" })), "duplicate_id");
});

test("rename keeps memoryId and the computed home", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const hired = registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	registry.hireApprove("writer");
	const memoryId = hired.memoryId;
	const home = hired.home;
	const renamed = registry.rename("writer", "Sora Two");
	assert.equal(renamed.name, "Sora Two");
	assert.equal(renamed.memoryId, memoryId);
	assert.equal(renamed.home, home);
	assert.equal(codeOf(() => registry.rename("acme-head", "sora two")), "duplicate_name");
});

test("retireApprove retires, keeps the home and links successor and predecessor", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	registry.hireApprove("writer");
	registry.hirePropose({ id: "writer-two", org: "acme", name: "Nari" });
	registry.hireApprove("writer-two");
	const before = registry.get("writer");
	const home = before.home;
	registry.retirePropose("writer", { successor: "writer-two", reason: "handover" });
	const retired = registry.retireApprove("writer");
	assert.equal(retired.state, "retired");
	assert.equal(retired.home, home);
	assert.deepEqual(retired.successors, ["writer-two"]);
	assert.deepEqual(registry.get("writer-two").predecessors, ["writer"]);
	assert.equal(registry.head("acme").id, "acme-head");
});

test("a second head for one organization is refused", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.hirePropose({ id: "second-head", org: "acme", name: "Other", kind: "head" })), "head_exists");
	assert.equal(activeHeads(registry, "acme").length, 1);
});

test("addRemote creates an organization without a head that validates clean", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const org = registry.addRemote({ id: "branch", name: "Branch", base: "http://127.0.0.1:4409" });
	assert.equal(org.headId, null);
	assert.equal(org.remote.base, "http://127.0.0.1:4409");
	assert.equal(registry.head("branch"), null);
	assert.deepEqual(registry.personasOf("branch"), []);
	assert.deepEqual(registry.validate(registry.load()), []);
	assert.equal(codeOf(() => registry.hirePropose({ id: "far-role", org: "branch", name: "Far" })), "remote_persona");
});

test("addRemote refuses a base with a path, query or fragment", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.addRemote({ id: "pathy", name: "Pathy", base: "http://127.0.0.1:4409/api" })), "bad_base");
	assert.equal(codeOf(() => registry.addRemote({ id: "query", name: "Query", base: "http://127.0.0.1:4409?x=1" })), "bad_base");
	assert.equal(codeOf(() => registry.addRemote({ id: "frag", name: "Frag", base: "http://127.0.0.1:4409#x" })), "bad_base");
	assert.equal(registry.load().orgs.length, 1);
});

test("update refuses a patch containing id or home and applies allowed fields", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	registry.hireApprove("writer");
	assert.equal(codeOf(() => registry.update("writer", { id: "other" })), "bad_field");
	assert.equal(codeOf(() => registry.update("writer", { home: "/tmp/other" })), "bad_field");
	assert.equal(codeOf(() => registry.update("writer", { org: "other" })), "bad_field");
	const updated = registry.update("writer", { mission: "write", owns: ["docs"] });
	assert.equal(updated.mission, "write");
	assert.deepEqual(updated.owns, ["docs"]);
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("retiring a head needs a successor and keeps exactly one head", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hirePropose({ id: "branch-manager", org: "acme", name: "Nari" });
	registry.hireApprove("branch-manager");
	assert.equal(activeHeads(registry, "acme").length, 1);
	assert.equal(codeOf(() => registry.retirePropose("acme-head", { reason: "away" })), "successor_required");
	registry.retirePropose("acme-head", { successor: "branch-manager", reason: "away" });
	registry.retireApprove("acme-head");
	const heads = activeHeads(registry, "acme");
	assert.equal(heads.length, 1);
	assert.equal(heads[0].id, "branch-manager");
	assert.equal(registry.head("acme").id, "branch-manager");
	assert.equal(registry.get("acme-head").state, "retired");
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("reject clears a proposed hire, retire or merge", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hirePropose({ id: "writer", org: "acme", name: "Sora" }, { kind: "owner", personaId: "chief-1" }, { workId: "w-1" });
	assert.equal(registry.get("writer").pending.workId, "w-1");
	registry.reject("hire", "writer");
	assert.equal(registry.get("writer"), null);
	registry.hirePropose({ id: "writer-two", org: "acme", name: "Nari" });
	registry.hireApprove("writer-two");
	registry.retirePropose("writer-two", {});
	registry.reject("retire", "writer-two");
	assert.equal(registry.get("writer-two").state, "active");
	assert.equal(registry.get("writer-two").retirePending, undefined);
	registry.mergePropose({ from: "writer-two", into: "acme-head", reason: "same work" });
	registry.reject("merge", "writer-two");
	assert.equal(registry.get("writer-two").state, "active");
	assert.equal(registry.get("writer-two").pendingMerge, undefined);
});

test("mergeApprove retires from and links it to into", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hirePropose({ id: "writer", org: "acme", name: "Sora" });
	registry.hireApprove("writer");
	registry.mergePropose({ from: "writer", into: "acme-head", reason: "same work" });
	const retired = registry.mergeApprove({ from: "writer", into: "acme-head" });
	assert.equal(retired.state, "retired");
	assert.deepEqual(retired.successors, ["acme-head"]);
	assert.deepEqual(registry.get("acme-head").predecessors, ["writer"]);
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("every mutation increments rev", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(registry.load().rev, 1);
	registry.addRemote({ id: "branch", name: "Branch", base: "http://127.0.0.1:4409" });
	assert.equal(registry.load().rev, 2);
	registry.rename("acme-head", "Mina Two");
	assert.equal(registry.load().rev, 3);
});

test("setOrgBudget sets an organization's cap, validates it and bumps rev", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const org = registry.setOrgBudget("acme", { period: "week", usd: 250 });
	assert.equal(org.budget.usd, 250);
	const loaded = registry.load();
	assert.equal(loaded.orgs[0].budget.usd, 250);
	assert.equal(loaded.rev, 2);
	assert.deepEqual(registry.validate(loaded), []);
	assert.equal(codeOf(() => registry.setOrgBudget("acme", { period: "month", usd: 1 })), "bad_budget");
	assert.equal(codeOf(() => registry.setOrgBudget("acme", { period: "week", usd: -1 })), "bad_budget");
	assert.equal(codeOf(() => registry.setOrgBudget("nowhere", { period: "week", usd: 1 })), "unknown_org");
	assert.equal(registry.load().orgs[0].budget.usd, 250);
});
