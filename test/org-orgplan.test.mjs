import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRegistry, personaModelOptions } from "../src/org/registry.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { scaffold } from "../src/org/charter.mjs";
import {
	normalizePlan,
	PLAN_LIMITS,
	planChanges,
	planCounts,
	planDigest,
	planLines,
	planWording,
	validatePlan,
} from "../src/org/orgplan.mjs";

const HOME = path.resolve("orgplan-test-home");
const AT = Date.UTC(2026, 11, 15, 9, 0, 0);
const CLI = "inbox";
const SEEDS = DEFAULT_POLICY.budget.seeds;
const never = () => false;

function baseRegistry({ consultant = true } = {}) {
	let data = null;
	const store = { readJson: () => (data ? structuredClone(data) : null), writeJsonIfChanged: (_file, value) => { data = structuredClone(value); } };
	const registry = createRegistry({ home: HOME, now: () => AT - 1000, store, seeds: SEEDS, modelOptions: personaModelOptions(DEFAULT_POLICY), exists: never });
	registry.init({ chief: { id: "chief", name: "총괄" } });
	if (consultant) registry.hireConsultant({ id: "advisor", name: "도윤", model: DEFAULT_POLICY.improve.models.decide[0] });
	return data;
}

const PLAN = {
	v: 1,
	summary: "제품과 성장 두 팀으로 시작합니다",
	teams: [
		{
			id: "product",
			name: "제품",
			finalGoals: ["첫 출시"],
			budget: 100,
			head: { id: "product-head", name: "지호", mission: "", model: null, thinking: "high", budget: 15 },
			roles: [{ id: "frontend", name: "민서", job: "화면 구현", mission: "", model: null, thinking: "high", budget: 25 }],
			goals: [
				{ id: "y1", period: "year", title: "제품 출시", weight: 3, parent: null, target: null, due: null },
				{ id: "q1", period: "quarter", title: "베타 공개", weight: 3, parent: "y1", target: null, due: null },
				{ id: "m1", period: "month", title: "화면 완성", weight: 2, parent: "q1", target: null, due: null },
				{ id: "w1", period: "week", title: "로그인 화면", weight: 2, parent: "m1", target: null, due: null },
			],
		},
		{
			id: "growth",
			name: "성장",
			finalGoals: [],
			budget: 60,
			head: { id: "growth-head", name: "서연", budget: 15 },
			goals: [{ id: "q1", period: "quarter", title: "사용자 100명", weight: 4, parent: null, target: null, due: null }],
		},
	],
};

const plan = () => structuredClone(PLAN);
const ctx = (extra = {}) => ({ registry: baseRegistry(), policy: DEFAULT_POLICY, home: HOME, exists: never, ...extra });
const codes = (candidate, extra) => validatePlan(candidate, ctx(extra)).map((error) => error.code);
const firstCode = (candidate, extra) => codes(candidate, extra)[0];
const normalized = () => normalizePlan(plan(), { seeds: SEEDS });
const changes = (extra = {}) => planChanges(normalized(), { registry: baseRegistry(), policy: DEFAULT_POLICY, home: HOME, at: AT, cli: CLI, retire: "advisor", exists: never, ...extra });

test("the fixture plan validates", () => {
	assert.deepEqual(validatePlan(plan(), ctx()), []);
	assert.deepEqual(validatePlan(normalized(), ctx()), []);
});

test("no_team, no_head, duplicate_name, banned_name, over_budget, bad_parent each refuse", () => {
	const noTeam = plan();
	noTeam.teams = [];
	assert.equal(firstCode(noTeam), "no_team");
	const missingTeams = plan();
	delete missingTeams.teams;
	assert.equal(firstCode(missingTeams), "no_team");

	const noHead = plan();
	delete noHead.teams[1].head;
	assert.equal(firstCode(noHead), "no_head");

	const sameTeamName = plan();
	sameTeamName.teams[1].name = " 제품 ";
	assert.equal(firstCode(sameTeamName), "duplicate_name");
	const samePersonName = plan();
	samePersonName.teams[1].head.name = "민서";
	assert.equal(firstCode(samePersonName), "duplicate_name");
	const takenByRegistry = plan();
	takenByRegistry.teams[0].roles[0].name = "총괄";
	assert.equal(firstCode(takenByRegistry), "duplicate_name");

	const banned = plan();
	banned.teams[0].head.name = "Pepper";
	assert.equal(firstCode(banned), "banned_name");

	const over = plan();
	over.teams[0].roles[0].budget = 86;
	assert.equal(firstCode(over), "over_budget");

	const orphanWeek = plan();
	orphanWeek.teams[0].goals[3].parent = null;
	assert.equal(firstCode(orphanWeek), "bad_parent");
});

test("a week goal without a month parent and a month goal without a quarter parent are bad_parent; a parent of the wrong period too", () => {
	const cases = [
		(p) => { p.teams[0].goals[3].parent = "nope"; },
		(p) => { p.teams[0].goals[3].parent = "q1"; },
		(p) => { p.teams[0].goals[2].parent = null; },
		(p) => { p.teams[0].goals[2].parent = "y1"; },
		(p) => { p.teams[0].goals[1].parent = "m1"; },
		(p) => { p.teams[0].goals[0].parent = "q1"; },
		// A parent in another team does not count.
		(p) => { p.teams[1].goals.push({ id: "m9", period: "month", title: "다른 팀 부모", weight: 1, parent: "y1", target: null, due: null }); },
	];
	for (const [index, change] of cases.entries()) {
		const candidate = plan();
		change(candidate);
		assert.equal(firstCode(candidate), "bad_parent", `case ${index}`);
	}
});

test("bad_id, reserved_id, duplicate_id and an id already in the registry refuse", () => {
	const badTeam = plan();
	badTeam.teams[0].id = "Product";
	assert.equal(firstCode(badTeam), "bad_id");
	const badRole = plan();
	badRole.teams[0].roles[0].id = "a";
	assert.equal(firstCode(badRole), "bad_id");
	const blankGoal = plan();
	blankGoal.teams[1].goals[0].id = " ";
	assert.equal(firstCode(blankGoal), "bad_id");

	const reservedTeam = plan();
	reservedTeam.teams[0].id = "ledger";
	assert.equal(firstCode(reservedTeam), "reserved_id");
	const reservedPersona = plan();
	reservedPersona.teams[0].roles[0].id = "office";
	assert.equal(firstCode(reservedPersona), "reserved_id");

	const twice = plan();
	twice.teams[1].head.id = "frontend";
	assert.equal(firstCode(twice), "duplicate_id");
	const goalTwice = plan();
	goalTwice.teams[0].goals[1].id = "y1";
	assert.equal(firstCode(goalTwice), "duplicate_id");
	const inRegistry = plan();
	inRegistry.teams[0].roles[0].id = "advisor";
	assert.equal(firstCode(inRegistry), "duplicate_id");
});

test("a team without a goal is no_goal; nine teams are bad_plan", () => {
	const noGoal = plan();
	noGoal.teams[1].goals = [];
	assert.equal(firstCode(noGoal), "no_goal");

	const nine = plan();
	nine.teams = Array.from({ length: PLAN_LIMITS.teams + 1 }, (_, index) => ({
		id: `team-${index}`, name: `팀${index}`, budget: 50,
		head: { id: `head-${index}`, name: `리더${index}` },
		goals: [{ id: "q1", period: "quarter", title: "목표", weight: 1, parent: null, target: null, due: null }],
	}));
	assert.equal(firstCode(nine), "bad_plan");

	for (const change of [
		(p) => { p.v = 2; },
		(p) => { p.summary = "  "; },
		(p) => { p.extra = 1; },
		(p) => { p.teams[0].head.color = "red"; },
		(p) => { p.summary = "x".repeat(PLAN_LIMITS.summary + 1); },
	]) {
		const candidate = plan();
		change(candidate);
		assert.equal(firstCode(candidate), "bad_plan");
	}
	assert.equal(validatePlan(null, ctx())[0].code, "bad_plan");
});

test("planDigest ignores key order and changes with a name", () => {
	const base = normalized();
	const reverse = (value) => Array.isArray(value) ? value.map(reverse)
		: value && typeof value === "object" ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverse(item)])) : value;
	const reordered = reverse(base);
	assert.notDeepEqual(Object.keys(reordered.teams[0].head), Object.keys(base.teams[0].head));
	const shuffled = { teams: base.teams.map((team) => Object.fromEntries(Object.entries(team).reverse())), summary: base.summary, v: base.v };
	assert.match(planDigest(base), /^[0-9a-f]{32}$/);
	assert.equal(planDigest(shuffled), planDigest(base));
	assert.equal(planDigest(reordered), planDigest(base));
	const renamed = normalized();
	renamed.teams[0].name = "제품팀";
	assert.notEqual(planDigest(renamed), planDigest(base));
});

test("planLines holds every team name, person name and goal title", () => {
	const lines = planLines(normalized());
	const text = lines.join("\n");
	assert.ok(lines.includes(PLAN.summary));
	for (const name of ["제품", "성장", "지호", "서연", "민서", "화면 구현"]) assert.ok(text.includes(name), name);
	for (const team of PLAN.teams) for (const goal of team.goals) assert.ok(text.includes(goal.title), goal.title);
	const at = (title) => lines.findIndex((line) => line.includes(title));
	assert.ok(at("제품 출시") < at("베타 공개") && at("베타 공개") < at("화면 완성") && at("화면 완성") < at("로그인 화면"));
	const wording = planWording(normalized());
	assert.equal(wording.text, lines.join("\n"));
	assert.equal(typeof wording.question, "string");
	assert.ok(wording.question.length > 0 && wording.speakable.length > 0);
	assert.deepEqual(planCounts(normalized()), { teams: 2, people: 3, goals: 5 });
});

test("normalizePlan trims strings, keeps known fields and fills defaults", () => {
	const raw = plan();
	raw.teams[1].name = "  성장 ";
	const out = normalizePlan(raw, { seeds: SEEDS });
	assert.equal(out.teams[1].name, "성장");
	assert.deepEqual(out.teams[1].roles, []);
	assert.deepEqual(out.teams[1].head, { id: "growth-head", name: "서연", mission: "", model: null, thinking: "high", budget: 15 });
	const noBudget = plan();
	delete noBudget.teams[1].head.budget;
	assert.equal(normalizePlan(noBudget, { seeds: SEEDS }).teams[1].head.budget, SEEDS.head);
	assert.deepEqual(Object.keys(out).sort(), ["summary", "teams", "v"]);
});

test("planChanges holds every team, head and role in the registry, the goals per team and every charter path", () => {
	const result = changes();
	assert.deepEqual(Object.keys(result).sort(), ["commit", "created", "dirs", "registry", "stage", "writes"]);
	const { registry, writes } = result;
	const keys = writes.map(([key]) => key);
	assert.deepEqual(keys, [
		"product/AGENTS.md",
		"product/goals.json",
		"product/product-head/AGENTS.md",
		"product/frontend/AGENTS.md",
		"growth/AGENTS.md",
		"growth/goals.json",
		"growth/growth-head/AGENTS.md",
		"registry.json",
	]);
	assert.deepEqual(result.commit, keys);
	assert.deepEqual(result.dirs, ["product", "product/product-head", "product/frontend", "growth", "growth/growth-head"]);
	assert.equal(result.stage, `.plan-${planDigest(normalized()).slice(0, 12)}`);
	assert.deepEqual(result.created, { orgs: ["product", "growth"], personas: ["product-head", "frontend", "growth-head"], goals: 5 });

	assert.deepEqual(writes.at(-1)[1], { json: registry });
	assert.deepEqual(registry.orgs, [
		{ id: "product", name: "제품", headId: "product-head", finalGoals: ["첫 출시"], budget: { period: "week", usd: 100 }, remote: null },
		{ id: "growth", name: "성장", headId: "growth-head", finalGoals: [], budget: { period: "week", usd: 60 }, remote: null },
	]);
	const byId = Object.fromEntries(registry.personas.map((persona) => [persona.id, persona]));
	assert.equal(byId["product-head"].kind, "head");
	assert.equal(byId["product-head"].org, "product");
	assert.equal(byId.frontend.kind, "role");
	assert.deepEqual(byId.frontend.owns, ["화면 구현"]);
	assert.deepEqual(byId.frontend.budget, { period: "week", usd: 25 });
	assert.equal(byId.frontend.model, null);
	for (const id of ["product-head", "frontend", "growth-head"]) {
		assert.equal(byId[id].createdAt, AT);
		assert.equal(byId[id].home, path.join(HOME, byId[id].org, id));
	}
	assert.equal(registry.rev, baseRegistry().rev + 1);
	assert.deepEqual(createRegistry({ home: HOME, seeds: SEEDS, store: { readJson: () => structuredClone(registry), writeJsonIfChanged() {} } }).validate(registry), []);

	const goals = Object.fromEntries(writes.filter(([key]) => key.endsWith("goals.json")).map(([key, value]) => [key, value.json]));
	assert.deepEqual(goals["product/goals.json"].map((goal) => goal.id), ["y1", "q1", "m1", "w1"]);
	assert.deepEqual(goals["growth/goals.json"], [{ id: "q1", period: "quarter", title: "사용자 100명", target: null, due: null, state: "open", weight: 4, parent: null }]);
	for (const [key, value] of writes) {
		if (key.endsWith("AGENTS.md")) assert.equal(typeof value.text, "string", key);
	}
});

test("planChanges without goals writes no goals.json", () => {
	const one = { v: 1, summary: "팀 추가", teams: [{ id: "ops", name: "운영", finalGoals: [], budget: 100, head: { id: "ops-head", name: "하늘" }, roles: [], goals: [] }] };
	const result = planChanges(one, { registry: baseRegistry(), policy: DEFAULT_POLICY, home: HOME, at: AT, cli: CLI, retire: null, exists: never });
	assert.deepEqual(result.writes.map(([key]) => key), ["ops/AGENTS.md", "ops/ops-head/AGENTS.md", "registry.json"]);
	assert.deepEqual(result.created, { orgs: ["ops"], personas: ["ops-head"], goals: 0 });
	assert.equal(result.registry.personas.find((persona) => persona.id === "ops-head").budget.usd, SEEDS.head);
});

test("planChanges throws the registry's refusal", () => {
	const taken = normalized();
	taken.teams[0].head.name = "도윤";
	assert.throws(() => planChanges(taken, { registry: baseRegistry(), policy: DEFAULT_POLICY, home: HOME, at: AT, cli: CLI, retire: "advisor", exists: never }), { code: "duplicate_name" });
	assert.throws(() => changes({ exists: (file) => file === path.join(HOME, "growth") }), { code: "home_exists" });
});

test("planChanges retires the named consultant and keeps its record", () => {
	const before = baseRegistry().personas.find((persona) => persona.id === "advisor");
	const after = changes().registry.personas.find((persona) => persona.id === "advisor");
	assert.equal(after.state, "retired");
	assert.equal(after.rev, before.rev + 1);
	assert.equal(after.home, before.home);
	assert.equal(after.memoryId, before.memoryId);
	assert.equal(changes({ retire: null }).registry.personas.find((persona) => persona.id === "advisor").state, "active");
});

test("planChanges gives deep-equal output for equal input and leaves its input unchanged", () => {
	const input = normalized();
	const registry = baseRegistry();
	const frozenPlan = structuredClone(input);
	const frozenRegistry = structuredClone(registry);
	const args = { registry, policy: DEFAULT_POLICY, home: HOME, at: AT, cli: CLI, retire: "advisor", exists: never };
	const first = planChanges(input, args);
	const second = planChanges(input, args);
	assert.deepEqual(first, second);
	assert.deepEqual(input, frozenPlan);
	assert.deepEqual(registry, frozenRegistry);
	assert.notEqual(first.registry, registry);
});

test("scaffold over the result writes nothing", () => {
	const files = new Map();
	const io = {
		exists: (file) => files.has(file),
		read: (file) => files.get(file),
		write: (file, text) => files.set(file, text),
	};
	const base = baseRegistry();
	scaffold({ home: HOME, registry: base, cli: CLI, ...io });
	const result = changes();
	for (const [key, value] of result.writes) {
		files.set(path.join(HOME, ...key.split("/")), value.text ?? `${JSON.stringify(value.json, null, 2)}\n`);
	}
	const written = [];
	scaffold({ home: HOME, registry: result.registry, cli: CLI, ...io, write: (file) => written.push(file) });
	assert.deepEqual(written, []);
});

function withOwnerTime(goalIndex = 3) {
	const candidate = plan();
	Object.assign(candidate.teams[0].goals[goalIndex], { ownerMinutes: 45, channel: "회사" });
	return candidate;
}

test("validatePlan accepts owner time and a named channel on a week goal", () => {
	assert.deepEqual(validatePlan(withOwnerTime(), ctx()), []);
});

test("validatePlan refuses owner time and channel on a month goal with bad_goal", () => {
	assert.deepEqual(validatePlan(withOwnerTime(2), ctx())[0], { code: "bad_goal", path: "teams[0].goals[2]" });
});

test("normalizePlan retains the owner-time fields", () => {
	const goal = normalizePlan(withOwnerTime(), { seeds: SEEDS }).teams[0].goals[3];
	assert.equal(goal.ownerMinutes, 45);
	assert.equal(goal.channel, "회사");
});

test("planLines shows the owner minute value beside its goal title", () => {
	const candidate = normalizePlan(withOwnerTime(), { seeds: SEEDS });
	const { title, ownerMinutes } = candidate.teams[0].goals[3];
	const line = planLines(candidate).find((entry) => entry.includes(title));
	assert.ok(line.endsWith(`${ownerMinutes ?? 45}분`));
});

test("planDigest changes independently with the owner minutes and channel", () => {
	const candidate = withOwnerTime();
	const digest = (value) => planDigest(normalizePlan(value, { seeds: SEEDS }));
	const original = digest(candidate);
	candidate.teams[0].goals[3].ownerMinutes = 60;
	assert.notEqual(digest(candidate), original);
	candidate.teams[0].goals[3].ownerMinutes = 45;
	candidate.teams[0].goals[3].channel = "here";
	assert.notEqual(digest(candidate), original);
});

test("accepting a normalized plan writes the owner-time fields into goals.json", () => {
	const candidate = normalizePlan(withOwnerTime(), { seeds: SEEDS });
	const { writes } = planChanges(candidate, { ...ctx(), at: AT, cli: CLI });
	const { json } = writes.find(([key]) => key === "product/goals.json")[1];
	assert.equal(json[3].ownerMinutes, 45);
	assert.equal(json[3].channel, "회사");
});
