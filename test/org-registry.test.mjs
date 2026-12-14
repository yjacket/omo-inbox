import { seedPersona } from "./helpers/org-persona.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_BANNED_NAMES, createRegistry } from "../src/org/registry.mjs";
import { memoryIdFor } from "../src/org/paths.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const SEEDS = { org: 100, head: 15, role: 25, chief: 10 };
const CONSULTANT = { id: "advisor", name: "Sora", mission: "Propose an organization", model: DEFAULT_POLICY.improve.models.decide[0] };
const TEAM = { id: "lab", name: " Lab ", finalGoals: ["discover"], budget: 40, head: { id: "lab-head", name: "Hana", mission: "Lead the lab", model: null, budget: 20 } };
const [BANNED_KO, BANNED_LATIN] = DEFAULT_BANNED_NAMES;
const BANNED_UPPER = BANNED_LATIN.toUpperCase();
const BANNED_MIXED = BANNED_UPPER[0] + BANNED_LATIN.slice(1);

function setup(t, options) {
	const tmp = makeTmpHome("org-registry-");
	t.after(tmp.cleanup);
	const home = path.join(tmp.home, "org");
	const registry = createRegistry({ home, now: () => 1_765_000_000_000, seeds: SEEDS, ...options });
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

test("init without organizations stores only the chief", (t) => {
	const { registry } = setup(t);
	const chief = { id: "chief-1", name: "Jin" };
	registry.init({ chief });
	const stored = registry.load();
	assert.deepEqual(stored.orgs, []);
	assert.deepEqual(stored.personas.map(({ id, kind }) => [id, kind]), [[chief.id, "chief"]]);
	assert.deepEqual(registry.validate(stored), []);
});

test("init with multiple organizations stores each head", (t) => {
	const { registry } = setup(t);
	const orgs = [
		{ id: "acme", name: "Acme", head: { id: "acme-head", name: "Mina" } },
		{ id: "lab", name: "Lab", head: { id: "lab-head", name: "Sora" } },
	];
	registry.init({ chief: { id: "chief-1", name: "Jin" }, orgs });
	const stored = registry.load();
	assert.deepEqual(stored.orgs.map(({ id, headId }) => [id, headId]), orgs.map(({ id, head }) => [id, head.id]));
	assert.deepEqual(stored.personas.filter(({ kind }) => kind === "head").map(({ id, org }) => [id, org]),
		orgs.map(({ id, head }) => [head.id, id]));
});

test("record-folder ids are reserved for local and remote organizations", (t) => {
	const { registry } = setup(t);
	const chief = { id: "chief-1", name: "Jin" };
	assert.throws(() => registry.init({
		chief,
		orgs: [{ id: "ledger", name: "Archive", head: { id: "archivist", name: "Mina" } }],
	}), { code: "reserved_id" });
	const stored = initOrg(registry);
	assert.throws(() => registry.addRemote({ id: "drafts", name: "Archive", base: "http://127.0.0.1:4409" }), { code: "reserved_id" });
	assert.throws(() => registry.addTeam({ id: "paused", name: "Pause", head: { id: "pause-head", name: "Rae" } }), { code: "reserved_id" });
	stored.orgs[0].id = "ledger";
	assert.ok(registry.validate(stored).some(({ code, path }) => code === "reserved_id" && path === "orgs[0].id"));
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

test("hireConsultant stores an office advisor with its own home, model, effort, and seed", (t) => {
	const { home, registry } = setup(t, { seeds: { ...SEEDS, consultant: 30 } });
	initOrg(registry);
	const persona = registry.hireConsultant(CONSULTANT);
	const expectedHome = path.join(home, "office", CONSULTANT.id);
	assert.deepEqual(persona, {
		...CONSULTANT,
		org: "office", kind: "consultant", role: "consultant", owns: ["조직안"], notOwns: [],
		thinking: "xhigh", runtime: "headless", home: expectedHome, memoryId: memoryIdFor(expectedHome),
		budget: { period: "week", usd: 30 }, state: "active", rev: 1, predecessors: [], successors: [], createdAt: 1_765_000_000_000,
	});
	const stored = registry.load();
	assert.deepEqual(registry.get(CONSULTANT.id), persona);
	assert.deepEqual(registry.validate(stored), []);
	assert.equal(registry.head("office").kind, "chief");
});

test("hireConsultant falls back to the role seed for four-seed callers", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	assert.deepEqual(registry.hireConsultant(CONSULTANT).budget, { period: "week", usd: SEEDS.role });
});

test("a second consultant is refused until the first is retired", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	registry.hireConsultant(CONSULTANT);
	const next = { ...CONSULTANT, id: "next-advisor" };
	assert.throws(() => registry.hireConsultant(next), { code: "consultant_exists" });
	registry.fire(CONSULTANT.id);
	assert.equal(registry.hireConsultant(next).id, next.id);
});

test("validate reports one_consultant for two active office consultants", (t) => {
	const { home, registry } = setup(t);
	const stored = initOrg(registry);
	const chief = registry.head("office");
	for (const [id, name] of [["advisor", "Sora"], ["next-advisor", "Hana"]]) {
		const advisorHome = path.join(home, "office", id);
		stored.personas.push({ ...chief, id, name, kind: "consultant", home: advisorHome, memoryId: memoryIdFor(advisorHome) });
	}
	assert.deepEqual(registry.validate(stored), [{ code: "one_consultant", path: "personas" }]);
});

test("fire retires a consultant but not the chief or a head", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const hired = registry.hireConsultant(CONSULTANT);
	const { home, memoryId, rev } = hired;
	assert.deepEqual(registry.fire(hired.id), { ...hired, home, memoryId, rev: rev + 1, state: "retired" });
	for (const id of [hired.id, "chief-1", "acme-head"]) {
		assert.throws(() => registry.fire(id), { code: "not_fireable" });
	}
	assert.equal(registry.head("office").state, "active");
	assert.equal(registry.head("acme").state, "active");
});

test("addTeam adds the organization and its active head in one revision", (t) => {
	const { home, registry } = setup(t);
	initOrg(registry);
	const { org, head } = registry.addTeam(TEAM);
	assert.deepEqual(org, {
		id: "lab", name: "Lab", headId: "lab-head", finalGoals: ["discover"],
		budget: { period: "week", usd: 40 }, remote: null,
	});
	assert.deepEqual(head.budget, { period: "week", usd: 20 });
	assert.equal(head.mission, TEAM.head.mission);
	assert.equal(head.home, path.join(home, "lab", "lab-head"));
	assert.equal(head.model, null);
	const stored = registry.load();
	assert.equal(stored.rev, 2);
	assert.deepEqual(registry.get(org.id), org);
	assert.deepEqual(registry.head(org.id), head);
	assert.deepEqual(registry.validate(stored), []);
});

for (const [code, patch] of [
	["duplicate_name", { name: " aCME " }],
	["banned_name", { name: BANNED_MIXED }],
	["bad_name", { name: " " }],
	["bad_id", { id: "../lab" }],
	["reserved_id", { id: "ledger" }],
	["duplicate_id", { id: "acme" }],
	["duplicate_id", { head: { ...TEAM.head, id: TEAM.id } }],
	["bad_budget", { budget: Infinity }],
	["bad_budget", { head: { ...TEAM.head, budget: -1 } }],
	["over_budget", { budget: 19 }],
	["bad_model", { head: { ...TEAM.head, model: "unavailable/model" } }],
	["effort_floor", { head: { ...TEAM.head, thinking: "medium" } }],
	["no_head", { head: undefined }],
	["home_exists", {}],
]) {
	test(`addTeam refuses ${code} (${Object.keys(patch).join(", ") || "existing folder"}) without mutation`, (t) => {
		const checked = [];
		const { home, registry } = setup(t, { exists: (file) => { checked.push(file); return code === "home_exists"; } });
		const before = structuredClone(initOrg(registry));
		const file = path.join(home, "registry.json");
		const bytes = fs.readFileSync(file, "utf8");
		assert.throws(() => registry.addTeam({ ...TEAM, ...patch }), { code });
		assert.equal(registry.get(TEAM.id), null);
		assert.equal(registry.get(TEAM.head.id), null);
		assert.equal(fs.readFileSync(file, "utf8"), bytes);
		assert.deepEqual(registry.load(), before);
		if (code === "home_exists") assert.deepEqual(checked, [path.join(home, TEAM.id)]);
	});
}

test("renameTeam changes the stored name without changing the head", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const before = structuredClone(registry.head("acme"));
	assert.equal(registry.renameTeam("acme", " New name ").name, "New name");
	assert.equal(registry.load().orgs[0].name, "New name");
	assert.deepEqual(registry.head("acme"), before);
});

for (const [code, name] of [["duplicate_name", " bRANCH "], ["banned_name", BANNED_MIXED]]) {
	test(`renameTeam refuses ${code} without mutation`, (t) => {
		const { registry } = setup(t);
		initOrg(registry);
		registry.addRemote({ id: "branch", name: "Branch", base: "http://127.0.0.1:4409" });
		const before = structuredClone(registry.load());
		assert.throws(() => registry.renameTeam("acme", name), { code });
		assert.deepEqual(registry.load(), before);
	});
}

test("removeTeam removes the team, retires its head, and preserves its home", (t) => {
	const { registry } = setup(t);
	const initial = structuredClone(initOrg(registry));
	const original = initial.personas[1];
	fs.mkdirSync(original.home, { recursive: true });
	const { org, head } = registry.removeTeam("acme");
	assert.deepEqual(org, initial.orgs[0]);
	assert.deepEqual(head, { ...original, state: "retired", rev: original.rev + 1 });
	assert.deepEqual(registry.load().orgs, []);
	assert.deepEqual(registry.get(original.id), head);
	assert.equal(fs.existsSync(original.home), true);
});

test("removeTeam refuses a team with an active role without mutation", (t) => {
	const { home, registry } = setup(t);
	initOrg(registry);
	registry.hire({ id: "writer", org: "acme", name: "Sora", job: "Write docs" });
	const before = structuredClone(registry.load());
	const file = path.join(home, "registry.json");
	const bytes = fs.readFileSync(file, "utf8");
	assert.throws(() => registry.removeTeam("acme"), { code: "busy", personaIds: ["writer"] });
	assert.deepEqual(registry.get("acme"), before.orgs[0]);
	assert.equal(registry.head("acme").state, "active");
	assert.equal(fs.readFileSync(file, "utf8"), bytes);
	assert.deepEqual(registry.load(), before);
});

test("validate accepts a retired head whose organization was removed", (t) => {
	const { registry } = setup(t);
	const stored = initOrg(registry);
	stored.orgs = [];
	stored.personas[1].state = "retired";
	assert.deepEqual(registry.validate(stored), []);
});

test("hire persists a given role mission", (t) => {
	const { registry } = setup(t);
	initOrg(registry);
	const mission = "Keep the docs accurate";
	registry.hire({ id: "writer", org: "acme", name: "Sora", job: "Write docs", mission });
	registry.load();
	assert.equal(registry.get("writer").mission, mission);
});

test("hire and hireConsultant check the prospective persona homes through exists", (t) => {
	const checked = [];
	const { home, registry } = setup(t, { exists: (file) => { checked.push(file); return true; } });
	initOrg(registry);
	assert.throws(() => registry.hire({ id: "writer", org: "acme", name: "Sora", job: "Write docs" }), { code: "home_exists" });
	assert.throws(() => registry.hireConsultant(CONSULTANT), { code: "home_exists" });
	assert.deepEqual(checked, [path.join(home, "acme", "writer"), path.join(home, "office", CONSULTANT.id)]);
});
