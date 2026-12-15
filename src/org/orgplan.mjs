import crypto from "node:crypto";
import { renderOrg, renderPersona } from "./charter.mjs";
import { normalizeGoal } from "./goals.mjs";
import { createRegistry, personaModelOptions } from "./registry.mjs";
import { KIND_PRESETS } from "./skills.mjs";
import { OrgError } from "./store.mjs";

/**
 * The organization plan a consultant files with `plan.propose` and the changes
 * its acceptance applies. Pure: no clock, no random id, no file write; the
 * registry checks run on an in-memory copy, so a plan that validates is a plan
 * the registry accepts.
 */

export const PLAN_LIMITS = {
	teams: 8,
	roles: 10,
	goals: 30,
	name: 40,
	job: 120,
	mission: 400,
	goalTitle: 80,
	summary: 600,
	finalGoals: 5,
	finalGoal: 120,
};

const PLAN_KEYS = new Set(["v", "summary", "teams"]);
const TEAM_KEYS = new Set(["id", "name", "finalGoals", "budget", "head", "roles", "goals"]);
const HEAD_KEYS = new Set(["id", "name", "mission", "model", "thinking", "budget", "preset"]);
const ROLE_KEYS = new Set([...HEAD_KEYS, "job"]);
const GOAL_KEYS = new Set(["id", "period", "title", "weight", "parent", "target", "due", "ownerMinutes", "channel"]);
const PARENT_PERIOD = { year: null, quarter: "year", month: "quarter", week: "month" };
// The order of the checks; the first error after sorting is the one a verb answers with.
const CODE_ORDER = [
	"bad_plan", "no_team", "no_head", "bad_id", "reserved_id", "duplicate_id", "bad_name", "banned_name",
	"duplicate_name", "bad_job", "bad_model", "effort_floor", "bad_preset", "bad_budget", "over_budget", "no_goal",
	"bad_goal", "bad_period", "bad_weight", "bad_parent", "home_exists",
];

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const trim = (value) => (typeof value === "string" ? value.trim() : value);
const isBudget = (value) => Number.isFinite(value) && value >= 0;
const tooLong = (value, limit) => typeof value === "string" && value.trim().length > limit;

function inMemoryRegistry(data, { home, at = 0, policy, exists, catalog }) {
	const draft = structuredClone(data);
	const store = { readJson: () => draft, writeJsonIfChanged() {} };
	const registry = createRegistry({ home, now: () => at, store, seeds: policy.budget.seeds, modelOptions: personaModelOptions(policy), exists, catalog });
	return { draft, registry };
}

function shapeErrors(plan, seeds) {
	const errors = [];
	const add = (code, path) => errors.push({ code, path });
	if (!isObject(plan)) return [{ code: "bad_plan", path: "" }];
	for (const key of Object.keys(plan)) if (!PLAN_KEYS.has(key)) add("bad_plan", key);
	if (plan.v !== 1) add("bad_plan", "v");
	if (typeof plan.summary !== "string" || plan.summary.trim() === "" || tooLong(plan.summary, PLAN_LIMITS.summary)) add("bad_plan", "summary");
	if (!Array.isArray(plan.teams) || plan.teams.length === 0) {
		add("no_team", "teams");
		return errors;
	}
	if (plan.teams.length > PLAN_LIMITS.teams) add("bad_plan", "teams");
	plan.teams.forEach((team, index) => {
		const at = `teams[${index}]`;
		if (!isObject(team)) return add("bad_plan", at);
		for (const key of Object.keys(team)) if (!TEAM_KEYS.has(key)) add("bad_plan", `${at}.${key}`);
		if (typeof team.name !== "string" || tooLong(team.name, PLAN_LIMITS.name)) add("bad_plan", `${at}.name`);
		if (team.finalGoals !== undefined && (!Array.isArray(team.finalGoals) || team.finalGoals.length > PLAN_LIMITS.finalGoals ||
			team.finalGoals.some((goal) => typeof goal !== "string" || goal.trim() === "" || tooLong(goal, PLAN_LIMITS.finalGoal)))) {
			add("bad_plan", `${at}.finalGoals`);
		}
		if (!isBudget(team.budget)) add("bad_budget", `${at}.budget`);
		const people = [];
		if (!isObject(team.head)) add("no_head", `${at}.head`);
		else people.push([team.head, `${at}.head`, HEAD_KEYS]);
		if (team.roles !== undefined && (!Array.isArray(team.roles) || team.roles.length > PLAN_LIMITS.roles)) add("bad_plan", `${at}.roles`);
		const roles = Array.isArray(team.roles) ? team.roles : [];
		roles.forEach((role, roleIndex) => {
			if (!isObject(role)) add("bad_plan", `${at}.roles[${roleIndex}]`);
			else people.push([role, `${at}.roles[${roleIndex}]`, ROLE_KEYS]);
		});
		for (const [person, path, keys] of people) {
			for (const key of Object.keys(person)) if (!keys.has(key)) add("bad_plan", `${path}.${key}`);
			if (typeof person.name !== "string" || tooLong(person.name, PLAN_LIMITS.name)) add("bad_plan", `${path}.name`);
			if (person.mission !== undefined && (typeof person.mission !== "string" || tooLong(person.mission, PLAN_LIMITS.mission))) add("bad_plan", `${path}.mission`);
			if (person.model != null && typeof person.model !== "string") add("bad_plan", `${path}.model`);
			if (person.thinking !== undefined && typeof person.thinking !== "string") add("bad_plan", `${path}.thinking`);
			if (person.preset !== undefined && typeof person.preset !== "string") add("bad_plan", `${path}.preset`);
			if (keys === ROLE_KEYS && tooLong(person.job, PLAN_LIMITS.job)) add("bad_plan", `${path}.job`);
			const required = keys === ROLE_KEYS;
			if ((required || person.budget !== undefined) && !isBudget(person.budget)) add("bad_budget", `${path}.budget`);
		}
		const headBudget = isObject(team.head) ? team.head.budget ?? seeds.head : 0;
		const spent = [headBudget, ...roles.map((role) => role?.budget)];
		if (isBudget(team.budget) && spent.every(isBudget) && spent.reduce((sum, usd) => sum + usd, 0) > team.budget) add("over_budget", `${at}.budget`);
		if (team.goals !== undefined && (!Array.isArray(team.goals) || team.goals.length > PLAN_LIMITS.goals)) add("bad_plan", `${at}.goals`);
		const goals = Array.isArray(team.goals) ? team.goals : [];
		if (goals.length === 0) add("no_goal", `${at}.goals`);
		const byId = new Map();
		const valid = [];
		goals.forEach((goal, goalIndex) => {
			const path = `${at}.goals[${goalIndex}]`;
			if (!isObject(goal)) return add("bad_plan", path);
			for (const key of Object.keys(goal)) if (!GOAL_KEYS.has(key)) add("bad_plan", `${path}.${key}`);
			const id = trim(goal.id);
			if (typeof id !== "string" || id === "") return add("bad_id", `${path}.id`);
			if (byId.has(id)) add("duplicate_id", `${path}.id`);
			if (typeof goal.title === "string" && tooLong(goal.title, PLAN_LIMITS.goalTitle)) add("bad_plan", `${path}.title`);
			if (typeof goal.title === "string" && goal.title.trim() === "") return add("bad_goal", `${path}.title`);
			let normal;
			try {
				normal = normalizeGoal({ ...goal, id, title: trim(goal.title), parent: trim(goal.parent) });
			} catch (error) {
				if (!(error instanceof OrgError)) throw error;
				return add(error.code, path);
			}
			if (goal.title === undefined) return add("bad_goal", `${path}.title`);
			if (!byId.has(id)) byId.set(id, normal);
			valid.push([normal, path]);
		});
		for (const [goal, path] of valid) {
			const want = PARENT_PERIOD[goal.period];
			const parent = goal.parent === null ? null : byId.get(goal.parent);
			const ok = want === null
				? goal.parent === null
				: goal.period === "quarter" && goal.parent === null
					? true
					: parent !== undefined && parent !== null && parent.period === want;
			if (!ok) add("bad_parent", `${path}.parent`);
		}
	});
	return errors;
}

function registryErrors(plan, { registry: data, policy, home, exists, catalog }) {
	const errors = [];
	const { registry } = inMemoryRegistry(data, { home, policy, exists, catalog });
	const attempt = (path, run) => {
		try {
			run();
			return true;
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			errors.push({ code: error.code, path });
			return false;
		}
	};
	plan.teams.forEach((team, index) => {
		const at = `teams[${index}]`;
		if (!attempt(at, () => registry.addTeam(teamInput(team)))) return;
		team.roles.forEach((role, roleIndex) => {
			attempt(`${at}.roles[${roleIndex}]`, () => registry.hire(roleInput(team, role)));
		});
	});
	return errors;
}

function teamInput(team) {
	const { id, name, finalGoals, budget, head } = team;
	return { id, name, finalGoals, budget, head: { ...head } };
}

function roleInput(team, role) {
	const { id, name, job, mission, model, thinking, budget, preset } = role;
	// hire keeps its own model check, which reads a missing model as "the default".
	return { id, org: team.id, name, job, mission, model: model ?? undefined, thinking, budget, preset };
}

const rank = (code) => {
	const index = CODE_ORDER.indexOf(code);
	return index < 0 ? CODE_ORDER.length : index;
};

export function validatePlan(plan, { registry, policy, home, exists, catalog }) {
	const seeds = policy.budget.seeds;
	const errors = shapeErrors(plan, seeds);
	// The registry pass needs well-formed input; a malformed plan answers with its shape errors only.
	if (!errors.some(({ code }) => code === "bad_plan" || code === "no_team")) {
		const normal = normalizePlan(plan, { seeds });
		normal.teams = normal.teams.filter((_, index) => isObject(plan.teams[index].head));
		errors.push(...registryErrors(normal, { registry, policy, home, exists, catalog }));
	}
	return errors
		.map((error, index) => ({ error, index }))
		.sort((a, b) => rank(a.error.code) - rank(b.error.code) || a.index - b.index)
		.map(({ error }) => error);
}

function normalizePerson(person, seed) {
	return {
		id: trim(person.id),
		name: trim(person.name),
		mission: trim(person.mission) ?? "",
		model: trim(person.model) ?? null,
		thinking: person.thinking ?? "high",
		budget: person.budget ?? seed,
		// Absent stays absent, so a plan without presets keeps its digest.
		...(person.preset === undefined ? {} : { preset: trim(person.preset) }),
	};
}

export function normalizePlan(plan, { seeds }) {
	return {
		v: plan.v,
		summary: trim(plan.summary),
		teams: plan.teams.map((team) => ({
			id: trim(team.id),
			name: trim(team.name),
			finalGoals: (team.finalGoals ?? []).map(trim),
			budget: team.budget,
			head: isObject(team.head) ? normalizePerson(team.head, seeds.head) : null,
			roles: (team.roles ?? []).map((role) => {
				const { id, name, mission, model, thinking, budget, preset } = normalizePerson(role, role.budget);
				return { id, name, job: trim(role.job), mission, model, thinking, budget, ...(preset === undefined ? {} : { preset }) };
			}),
			goals: (team.goals ?? []).map((goal) => ({
				id: trim(goal.id),
				period: goal.period,
				title: trim(goal.title),
				weight: goal.weight,
				parent: trim(goal.parent) ?? null,
				target: goal.target ?? null,
				due: goal.due ?? null,
				...(Object.hasOwn(goal, "ownerMinutes") ? { ownerMinutes: goal.ownerMinutes } : {}),
				...(Object.hasOwn(goal, "channel") ? { channel: goal.channel } : {}),
			})),
		})),
	};
}

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
	return value;
}

/** Digest of a normalized plan; key order does not matter. */
export function planDigest(plan) {
	return crypto.createHash("sha256").update(JSON.stringify(canonical(plan))).digest("hex").slice(0, 32);
}

export function planCounts(plan) {
	const teams = plan.teams ?? [];
	return {
		teams: teams.length,
		people: teams.reduce((sum, team) => sum + (team.head ? 1 : 0) + (team.roles ?? []).length, 0),
		goals: teams.reduce((sum, team) => sum + (team.goals ?? []).length, 0),
	};
}

function goalTree(goals) {
	const ids = new Set(goals.map((goal) => goal.id));
	const seen = new Set();
	const out = [];
	const visit = (goal, depth) => {
		if (seen.has(goal)) return;
		seen.add(goal);
		out.push([goal, depth]);
		for (const child of goals) if (child.parent === goal.id && child !== goal) visit(child, depth + 1);
	};
	for (const goal of goals) if (goal.parent == null || !ids.has(goal.parent)) visit(goal, 0);
	for (const goal of goals) visit(goal, 0);
	return out;
}

// The preset a person starts with when the plan is accepted: the plan's, or its kind's.
const presetNote = (person, kind) => (person ? ` · 프리셋 ${person.preset ?? KIND_PRESETS[kind]}` : "");

export function planLines(plan) {
	const lines = [plan.summary];
	for (const team of plan.teams ?? []) {
		lines.push(`${team.name} · 리더 ${team.head?.name ?? "없음"}${presetNote(team.head, "head")} · 주 $${team.budget}`);
		if ((team.finalGoals ?? []).length > 0) lines.push(`  최종 목표: ${team.finalGoals.join(", ")}`);
		for (const role of team.roles ?? []) lines.push(`  ${role.name}: ${role.job}${presetNote(role, "role")}`);
		for (const [goal, depth] of goalTree(team.goals ?? [])) {
			const ownTime = goal.period === "week" && goal.ownerMinutes > 0 ? ` · 내 시간 ${goal.ownerMinutes}분` : "";
			lines.push(`${"  ".repeat(depth + 1)}목표: ${goal.title}${ownTime}`);
		}
	}
	return lines;
}

export function planWording(plan) {
	const { teams, people, goals } = planCounts(plan);
	return {
		question: `조직안: 팀 ${teams}개, ${people}명, 목표 ${goals}개`,
		text: planLines(plan).join("\n"),
		speakable: `조직안이 왔습니다. 팀 ${teams}개에 ${people}명입니다.`,
	};
}

/**
 * The files and registry that accepting `plan` writes. Throws the registry's
 * OrgError when it refuses a team or a persona. Equal input gives deep-equal
 * output, and nothing given is mutated.
 */
export function planChanges(plan, { registry: data, policy, home, at, cli, retire = null, exists, catalog }) {
	const { draft, registry } = inMemoryRegistry(data, { home, at, policy, exists, catalog });
	const added = [];
	for (const team of plan.teams) {
		const { org, head } = registry.addTeam(teamInput(team));
		const roles = (team.roles ?? []).map((role) => registry.hire(roleInput(team, role)));
		added.push({ team, org, people: [head, ...roles] });
	}
	const leaving = retire ? draft.personas.find((persona) => persona.id === retire) : null;
	if (leaving?.state === "active") registry.fire(retire);
	draft.rev = (Number(data.rev) || 0) + 1;
	const invalid = registry.validate(draft);
	if (invalid.length > 0) throw new OrgError(invalid[0].code, `plan: ${invalid[0].path}: ${invalid[0].code}`);

	const writes = [];
	const dirs = [];
	const created = { orgs: [], personas: [], goals: 0 };
	for (const { team, people } of added) {
		const org = draft.orgs.find((item) => item.id === team.id);
		writes.push([`${org.id}/AGENTS.md`, { text: renderOrg(org, { cli }) }]);
		const goals = (team.goals ?? []).map(normalizeGoal);
		if (goals.length > 0) writes.push([`${org.id}/goals.json`, { json: goals }]);
		dirs.push(org.id);
		created.orgs.push(org.id);
		created.goals += goals.length;
		for (const { id } of people) {
			const persona = draft.personas.find((item) => item.id === id);
			writes.push([`${org.id}/${id}/AGENTS.md`, { text: renderPersona({ ...persona, predecessorMemory: [] }, org, { cli }) }]);
			dirs.push(`${org.id}/${id}`);
			created.personas.push(id);
		}
	}
	writes.push(["registry.json", { json: draft }]);
	return {
		registry: draft,
		writes,
		dirs,
		stage: `.plan-${planDigest(plan).slice(0, 12)}`,
		commit: writes.map(([key]) => key),
		created,
	};
}
