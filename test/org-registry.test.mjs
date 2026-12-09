import { seedPersona } from "./helpers/org-persona.mjs";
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
	const { home, registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.addRemote({ id: "office", name: "Far", base: "http://127.0.0.1:4409" })), "reserved_id");
	seedPersona(home, { id: "writer", org: "acme", name: "Sora" });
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

test("budgets without an explicit value take the seeds, never zero", (t) => {
	const { registry } = setup(t);
	const initial = initOrg(registry);
	assert.deepEqual(initial.orgs[0].budget, { period: "week", usd: 100 });
	assert.deepEqual(initial.personas.find((persona) => persona.kind === "chief").budget, { period: "week", usd: 10 });
	assert.deepEqual(initial.personas.find((persona) => persona.kind === "head").budget, { period: "week", usd: 15 });
	const remote = registry.addRemote({ id: "branch", name: "Branch", base: "http://127.0.0.1:4409" });
	assert.deepEqual(remote.budget, { period: "week", usd: 100 });
	assert.deepEqual(registry.validate(registry.load()), []);
});

test("a banned name returns banned_name in either script or case", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.rename("acme-head", BANNED_MIXED)), "banned_name");
});

test("thinking medium on a persona returns effort_floor", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.update("acme-head", { thinking: "medium" })), "effort_floor");
});

test("a duplicate id is refused", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.equal(codeOf(() => registry.addRemote({ id: "acme", name: "Far", base: "http://127.0.0.1:4409" })), "duplicate_id");
});

test("rename keeps memoryId and the computed home", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const original = registry.get("acme-head");
	const memoryId = original.memoryId;
	const home = original.home;
	const renamed = registry.rename("acme-head", "Sora Two");
	assert.equal(renamed.name, "Sora Two");
	assert.equal(renamed.memoryId, memoryId);
	assert.equal(renamed.home, home);
	assert.equal(codeOf(() => registry.rename("chief-1", "sora two")), "duplicate_name");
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
	assert.equal(codeOf(() => registry.update("acme-head", { id: "other" })), "bad_field");
	assert.equal(codeOf(() => registry.update("acme-head", { home: "/tmp/other" })), "bad_field");
	assert.equal(codeOf(() => registry.update("acme-head", { org: "other" })), "bad_field");
	const updated = registry.update("acme-head", { mission: "write", owns: ["docs"] });
	assert.equal(updated.mission, "write");
	assert.deepEqual(updated.owns, ["docs"]);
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
