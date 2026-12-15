import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FAST } from "../org-model.mjs";
import { DEFAULT_POLICY } from "./policy.mjs";
import { ID_RE, memoryIdFor, orgPaths, personaHome } from "./paths.mjs";
import { HOME_SKILLS, KIND_PRESETS, SKILL_LIMITS, SKILL_NAME_RE, presetOf } from "./skills.mjs";
import { OrgError, readJson, writeJsonIfChanged } from "./store.mjs";

export const DEFAULT_BANNED_NAMES = ["페퍼", "pepper"];
export const THINKING_LEVELS = ["high", "xhigh", "max"];
export function personaModelOptions(policy = DEFAULT_POLICY) {
	const { gather, decide } = policy.improve?.models ?? {};
	const valid = (list) => Array.isArray(list) ? list.filter((id) => typeof id === "string" && id.trim() !== "" && id === id.trim()) : [];
	return { models: [...new Set([...DEFAULT_FAST, ...valid(gather), ...valid(decide)])], thinkingLevels: THINKING_LEVELS };
}

export const RUNTIMES = ["tab", "headless"];
export const PERSONA_STATES = ["proposed", "active", "draining", "retired"];
const UPDATE_FIELDS = new Set(["mission", "owns", "notOwns", "model", "thinking", "runtime", "budget"]);
const PERSONA_KINDS = ["chief", "head", "role", "consultant"];
const PERIODS = ["week"];
const RESERVED_IDS = new Set(["office"]);
// A team's folder may not take a name the org home itself keeps at its top level (office, ledger, paused, ...).
export const RESERVED_ORG_IDS = new Set([
	...RESERVED_IDS,
	...Object.values(orgPaths("")).filter((file) => typeof file === "string").map((file) => file.split(path.sep)[0]).filter((name) => ID_RE.test(name)),
]);
// A new organization can't take the owner's skill folder either; one an older version made keeps its id.
const NEW_TEAM_RESERVED = new Set([...RESERVED_ORG_IDS, HOME_SKILLS]);

function checkReserved(id, reserved = RESERVED_IDS) {
	if (reserved.has(id)) fail("reserved_id", `id: ${id} is reserved`);
}

function isPlainObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(code, message, extra) {
	throw new OrgError(code, message, extra);
}

function normalized(name) {
	return String(name ?? "").trim().toLowerCase();
}

function checkName(name, bannedNames, label = "name") {
	if (typeof name !== "string" || name.trim() === "") fail("bad_name", `${label}: must be a non-empty string`);
	const key = normalized(name);
	for (const banned of bannedNames) {
		if (normalized(banned) === key) fail("banned_name", `${label}: "${name}" is on the banned list`);
	}
}

function checkThinking(thinking) {
	if (!THINKING_LEVELS.includes(thinking)) fail("effort_floor", `thinking: ${thinking} is below the floor`);
}

function checkBudget(budget) {
	if (!isPlainObject(budget) || !PERIODS.includes(budget.period) || typeof budget.usd !== "number" || budget.usd < 0) {
		fail("bad_budget", "budget: must be {period:\"week\", usd:>=0}");
	}
}

function checkBase(base) {
	if (typeof base !== "string" || base.trim() === "") fail("bad_base", "base: must be scheme://host:port");
	let url;
	try {
		url = new URL(base);
	} catch {
		fail("bad_base", `base: ${base} is not a URL`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") fail("bad_base", "base: must be http or https");
	if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
		fail("bad_base", "base: must hold no path, query or fragment");
	}
	if (url.username || url.password) fail("bad_base", "base: must hold no credentials");
	return `${url.protocol}//${url.host}`;
}

export function createRegistry({
	home, now = Date.now, store, seeds, modelOptions = personaModelOptions(), catalog = null,
	exists = (file) => Boolean(fs.lstatSync(file, { throwIfNoEntry: false })),
} = {}) {
	if (!home) throw new Error("createRegistry: home is required");
	if (!isPlainObject(seeds)) throw new Error("createRegistry: seeds are required");
	for (const kind of ["org", "chief", "head", "role"]) {
		if (typeof seeds[kind] !== "number" || !Number.isFinite(seeds[kind]) || seeds[kind] < 0) {
			throw new Error(`createRegistry: seeds.${kind} must be a non-negative number`);
		}
	}
	const root = path.resolve(home);
	const budgetSeeds = { org: seeds.org, head: seeds.head, role: seeds.role, chief: seeds.chief, consultant: seeds.consultant ?? seeds.role };
	const clock = typeof now === "function" ? now : Date.now;
	const io = store ?? { readJson, writeJsonIfChanged };
	const registryPath = path.join(root, "registry.json");
	let registry = null;

	function ensure() {
		if (registry === null) load();
		if (registry === null) fail("no_registry", "registry.json does not exist");
		return registry;
	}

	function load() {
		const found = io.readJson(registryPath, null);
		registry = found && typeof found === "object" ? found : null;
		return registry;
	}

	function persist() {
		registry.rev = (Number(registry.rev) || 0) + 1;
		io.writeJsonIfChanged(registryPath, registry);
		return registry;
	}

	function orgOf(id) {
		const org = registry.orgs.find((item) => item.id === id);
		if (!org) fail("unknown_org", `organization ${id} is unknown`);
		return org;
	}

	function personaOf(id) {
		const persona = registry.personas.find((item) => item.id === id);
		if (!persona) fail("unknown_persona", `persona ${id} is unknown`);
		return persona;
	}

	function activeHead(org) {
		return registry.personas.find((item) => item.org === org && item.kind === "head" && item.state === "active") ?? null;
	}

	function checkIdFree(id, reg = registry, reserved = RESERVED_IDS) {
		if (typeof id !== "string" || !ID_RE.test(id)) fail("bad_id", `id: ${id} does not match the id pattern`);
		checkReserved(id, reserved);
		if (reg.personas.some((item) => item.id === id) || reg.orgs.some((item) => item.id === id)) {
			fail("duplicate_id", `id: ${id} is already used`);
		}
	}

	function checkPersonaNameFree(name, selfId, reg = registry) {
		const key = normalized(name);
		if (reg.personas.some((item) => item.state === "active" && item.id !== selfId && normalized(item.name) === key)) {
			fail("duplicate_name", `name: "${name}" is already used`);
		}
	}

	function checkOrgNameFree(name, selfId, reg = registry) {
		const key = normalized(name);
		if (reg.orgs.some((item) => item.id !== selfId && normalized(item.name) === key)) {
			fail("duplicate_name", `name: "${name}" is already used`);
		}
	}

	// A new persona stores the skills of a preset; a registry without a catalog (validation only) stores none.
	function startingSkills(preset, kind) {
		const id = preset ?? KIND_PRESETS[kind];
		if (preset !== undefined && (typeof preset !== "string" || !catalog)) fail("bad_preset", `preset: ${preset} is unknown`);
		if (!catalog) return undefined;
		const found = presetOf(catalog, id);
		if (!found) fail("bad_preset", `preset: ${id} is unknown`);
		return [...found.skills];
	}

	function buildPersona(input, org, kind) {
		const homePath = personaHome(root, org, input.id, kind);
		const skills = startingSkills(input.preset, kind);
		return {
			id: input.id,
			org,
			kind,
			name: input.name.trim(),
			role: typeof input.role === "string" ? input.role : kind,
			mission: typeof input.mission === "string" ? input.mission : "",
			owns: Array.isArray(input.owns) ? [...input.owns] : [],
			notOwns: Array.isArray(input.notOwns) ? [...input.notOwns] : [],
			model: typeof input.model === "string" && input.model !== "" ? input.model : null,
			thinking: input.thinking ?? "high",
			runtime: input.runtime ?? "headless",
			home: homePath,
			memoryId: memoryIdFor(homePath),
			budget: isPlainObject(input.budget) ? { ...input.budget } : { period: "week", usd: budgetSeeds[kind] },
			...(skills === undefined ? {} : { skills }),
			state: input.state ?? "active",
			rev: 1,
			predecessors: [],
			successors: [],
			createdAt: clock(),
		};
	}

	function checkPersonaInput(input) {
		checkIdFree(input.id);
		checkName(input.name, registry.bannedNames);
		checkPersonaNameFree(input.name);
		checkThinking(input.thinking === undefined ? "high" : input.thinking);
		if (input.runtime !== undefined && !RUNTIMES.includes(input.runtime)) fail("bad_runtime", `runtime: ${input.runtime} is unknown`);
		if (input.budget !== undefined) checkBudget(input.budget);
	}

	function init(args = {}) {
		if (registry === null) load();
		if (registry !== null) fail("exists", "registry.json already exists");
		const orgs = args.orgs ?? [];
		if (!isPlainObject(args.chief) || !Array.isArray(orgs)) fail("bad_init", "init: expected a chief and optional organizations");
		const bannedNames = [...DEFAULT_BANNED_NAMES];
		const thinking = args.thinking ?? "high";
		checkThinking(thinking);
		const model = typeof args.model === "string" && args.model !== "" ? args.model : null;
		const draft = { v: 1, rev: 0, orgs: [], personas: [], bannedNames };

		const chief = { ...args.chief, kind: "chief", thinking, model };
		checkIdFree(chief.id, draft);
		checkName(chief.name, bannedNames);
		checkPersonaNameFree(chief.name, undefined, draft);
		const orgIds = new Set();
		for (const org of orgs) {
			if (!isPlainObject(org)) fail("bad_init", "init: each organization must be an object");
			if (!ID_RE.test(String(org.id ?? ""))) fail("bad_id", `id: ${org.id} does not match the id pattern`);
			checkReserved(org.id, NEW_TEAM_RESERVED);
			if (orgIds.has(org.id) || org.id === chief.id) fail("duplicate_id", `id: ${org.id} is already used`);
			orgIds.add(org.id);
			checkName(org.name, bannedNames, "organization name");
			checkOrgNameFree(org.name, undefined, draft);
			if (!isPlainObject(org.head)) fail("bad_init", `init: organization ${org.id} needs a head`);
			if (!ID_RE.test(String(org.head.id ?? ""))) fail("bad_id", `id: ${org.head.id} does not match the id pattern`);
			checkReserved(org.head.id);
			if (orgIds.has(org.head.id) || org.head.id === chief.id) fail("duplicate_id", `id: ${org.head.id} is already used`);
			orgIds.add(org.head.id);
			checkName(org.head.name, bannedNames);
			checkPersonaNameFree(org.head.name, undefined, draft);
		}

		draft.personas.push(buildPersona(chief, "office", "chief"));
		for (const org of orgs) {
			const finalGoals = Array.isArray(org.finalGoals) ? [...org.finalGoals] : [];
			const budget = { period: "week", usd: budgetSeeds.org };
			draft.orgs.push({ id: org.id, name: org.name.trim(), headId: org.head.id, finalGoals, budget, remote: null });
			draft.personas.push(buildPersona({ ...org.head, thinking, model }, org.id, "head"));
		}
		const errors = validate(draft);
		if (errors.length > 0) fail(errors[0].code, `init: ${errors[0].path}: ${errors[0].code}`);
		registry = draft;
		return persist();
	}

	function validate(candidate) {
		const errors = [];
		const reg = candidate;
		if (!isPlainObject(reg)) return [{ code: "bad_registry", path: "" }];
		if (reg.v !== 1) errors.push({ code: "bad_version", path: "v" });
		if (!Array.isArray(reg.orgs)) errors.push({ code: "bad_orgs", path: "orgs" });
		if (!Array.isArray(reg.personas)) errors.push({ code: "bad_personas", path: "personas" });
		if (!Array.isArray(reg.bannedNames)) errors.push({ code: "bad_banned_names", path: "bannedNames" });
		if (errors.length > 0) return errors;
		const bannedNames = reg.bannedNames;
		const ids = new Set();
		const orgNames = new Set();
		const personaNames = new Set();
		const orgById = new Map();
		const personasByOrg = new Map();

		reg.orgs.forEach((org, index) => {
			const at = `orgs[${index}]`;
			if (!isPlainObject(org)) {
				errors.push({ code: "bad_org", path: at });
				return;
			}
			if (!ID_RE.test(String(org.id ?? ""))) errors.push({ code: "bad_id", path: `${at}.id` });
			if (RESERVED_ORG_IDS.has(org.id)) errors.push({ code: "reserved_id", path: `${at}.id` });
			if (ids.has(org.id)) errors.push({ code: "duplicate_id", path: `${at}.id` });
			ids.add(org.id);
			orgById.set(org.id, org);
			if (typeof org.name !== "string" || org.name.trim() === "") {
				errors.push({ code: "bad_name", path: `${at}.name` });
			} else {
				if (bannedNames.some((banned) => normalized(banned) === normalized(org.name))) {
					errors.push({ code: "banned_name", path: `${at}.name` });
				}
				if (orgNames.has(normalized(org.name))) errors.push({ code: "duplicate_name", path: `${at}.name` });
				orgNames.add(normalized(org.name));
			}
			if (!Array.isArray(org.finalGoals)) errors.push({ code: "bad_goals", path: `${at}.finalGoals` });
			if (!isPlainObject(org.budget) || org.budget.period !== "week" || typeof org.budget.usd !== "number") {
				errors.push({ code: "bad_budget", path: `${at}.budget` });
			}
			const remote = org.remote;
			if (remote !== null && remote !== undefined) {
				if (!isPlainObject(remote) || typeof remote.base !== "string") {
					errors.push({ code: "bad_base", path: `${at}.remote.base` });
				}
				if (org.headId !== null) errors.push({ code: "bad_head", path: `${at}.headId` });
			}
		});

		reg.personas.forEach((persona, index) => {
			const at = `personas[${index}]`;
			if (!isPlainObject(persona)) {
				errors.push({ code: "bad_persona", path: at });
				return;
			}
			if (!ID_RE.test(String(persona.id ?? ""))) errors.push({ code: "bad_id", path: `${at}.id` });
			if (RESERVED_IDS.has(persona.id)) errors.push({ code: "reserved_id", path: `${at}.id` });
			if (ids.has(persona.id)) errors.push({ code: "duplicate_id", path: `${at}.id` });
			ids.add(persona.id);
			if (!PERSONA_KINDS.includes(persona.kind)) errors.push({ code: "bad_kind", path: `${at}.kind` });
			if (!PERSONA_STATES.includes(persona.state)) errors.push({ code: "bad_state", path: `${at}.state` });
			const officePersona = ["chief", "consultant"].includes(persona.kind) && persona.org === "office";
			const org = officePersona ? { id: "office", remote: null } : orgById.get(persona.org);
			if (!org) {
				if (persona.state !== "retired") errors.push({ code: "unknown_org", path: `${at}.org` });
			} else if (persona.kind === "consultant" && !officePersona) {
				errors.push({ code: "unknown_org", path: `${at}.org` });
			} else if (org.remote) {
				errors.push({ code: "remote_persona", path: `${at}.org` });
			}
			if (typeof persona.name !== "string" || persona.name.trim() === "") {
				errors.push({ code: "bad_name", path: `${at}.name` });
			} else {
				if (bannedNames.some((banned) => normalized(banned) === normalized(persona.name))) {
					errors.push({ code: "banned_name", path: `${at}.name` });
				}
				if (persona.state === "active") {
					if (personaNames.has(normalized(persona.name))) errors.push({ code: "duplicate_name", path: `${at}.name` });
					personaNames.add(normalized(persona.name));
				}
			}
			if (!THINKING_LEVELS.includes(persona.thinking)) errors.push({ code: "effort_floor", path: `${at}.thinking` });
			const { skills } = persona;
			if (skills !== undefined && (!Array.isArray(skills) || skills.length > SKILL_LIMITS.persona || new Set(skills).size !== skills.length ||
				skills.some((name) => typeof name !== "string" || !SKILL_NAME_RE.test(name)))) {
				errors.push({ code: "bad_skills", path: `${at}.skills` });
			}
			if (!RUNTIMES.includes(persona.runtime)) errors.push({ code: "bad_runtime", path: `${at}.runtime` });
			if ((org || persona.state === "retired") && typeof persona.org === "string" && typeof persona.id === "string") {
				const expectedHome = personaHome(root, persona.org, persona.id, persona.kind);
				if (persona.home !== expectedHome) errors.push({ code: "bad_home", path: `${at}.home` });
				if (persona.memoryId !== memoryIdFor(expectedHome)) errors.push({ code: "bad_memory", path: `${at}.memoryId` });
				if (org && !officePersona) {
					const list = personasByOrg.get(persona.org) ?? [];
					list.push(persona);
					personasByOrg.set(persona.org, list);
				}
			}
			if (!Array.isArray(persona.predecessors)) errors.push({ code: "bad_links", path: `${at}.predecessors` });
			if (!Array.isArray(persona.successors)) errors.push({ code: "bad_links", path: `${at}.successors` });
		});

		const chiefs = reg.personas.filter((persona) => isPlainObject(persona) && persona.kind === "chief");
		if (chiefs.length !== 1) errors.push({ code: "one_chief", path: "personas" });
		const consultants = reg.personas.filter((persona) => isPlainObject(persona) && persona.kind === "consultant" && persona.state === "active");
		if (consultants.length > 1) errors.push({ code: "one_consultant", path: "personas" });

		reg.orgs.forEach((org, index) => {
			if (!isPlainObject(org) || org.remote) return;
			const heads = (personasByOrg.get(org.id) ?? []).filter((persona) => persona.kind === "head" && persona.state === "active");
			if (heads.length !== 1) {
				errors.push({ code: "one_head", path: `orgs[${index}].headId` });
			} else if (org.headId !== heads[0].id) {
				errors.push({ code: "bad_head", path: `orgs[${index}].headId` });
			}
		});
		return errors;
	}

	function hire({ id, org: orgId, name, job, mission, model, thinking, budget, preset }) {
		ensure();
		const org = orgOf(orgId);
		if (org.remote) fail("remote_persona", `organization ${orgId} is remote`);
		if (typeof job !== "string" || !job.trim() || /[\r\n\u2028\u2029]/.test(job)) fail("bad_job", "job must be one non-empty line");
		if (model !== undefined && !modelOptions.models.includes(model)) fail("bad_model", "model: must be an available model");
		if (thinking !== undefined) checkThinking(thinking);
		if (budget !== undefined && !Number.isFinite(budget)) fail("bad_budget", "budget: must be a finite number");
		const input = { id, name, mission, owns: [job.trim()], model, thinking, preset, ...(budget === undefined ? {} : { budget: { period: "week", usd: budget } }) };
		checkPersonaInput(input);
		const persona = buildPersona(input, orgId, "role");
		if (exists(persona.home)) fail("home_exists", "persona home already exists");
		registry.personas.push(persona);
		persist();
		return persona;
	}

	function hireConsultant({ id, name, mission, model }) {
		ensure();
		if (registry.personas.some((persona) => persona.kind === "consultant" && persona.state === "active")) {
			fail("consultant_exists", "an active consultant already exists");
		}
		const input = { id, name, mission, model, thinking: "xhigh", owns: ["조직안"] };
		checkPersonaInput(input);
		if (!modelOptions.models.includes(model)) fail("bad_model", "model: must be an available model");
		const persona = buildPersona(input, "office", "consultant");
		if (exists(persona.home)) fail("home_exists", "persona home already exists");
		registry.personas.push(persona);
		persist();
		return persona;
	}

	function fire(id) {
		ensure();
		const persona = personaOf(id);
		if (!["role", "consultant"].includes(persona.kind) || persona.state !== "active") {
			fail("not_fireable", `persona ${id} is not an active role or consultant`);
		}
		// Keep the identity for historical work and session authorization, not as a member of the team.
		persona.state = "retired";
		persona.rev += 1;
		persist();
		return persona;
	}

	function rename(id, name) {
		ensure();
		const persona = personaOf(id);
		if (persona.state === "retired") fail("unknown_persona", `persona ${id} is not on the roster`);
		checkName(name, registry.bannedNames);
		checkPersonaNameFree(name, id);
		persona.name = name.trim();
		persona.rev += 1;
		persist();
		return persona;
	}

	function update(id, patch) {
		ensure();
		if (!isPlainObject(patch)) fail("bad_patch", "update: patch must be an object");
		for (const key of Object.keys(patch)) {
			if (!UPDATE_FIELDS.has(key)) fail("bad_field", `patch: ${key} cannot be changed`);
		}
		const persona = personaOf(id);
		if (persona.state === "retired") fail("unknown_persona", `persona ${id} is not on the roster`);
		if (patch.thinking !== undefined) checkThinking(patch.thinking);
		if (patch.runtime !== undefined && !RUNTIMES.includes(patch.runtime)) fail("bad_runtime", `runtime: ${patch.runtime} is unknown`);
		if (patch.budget !== undefined) checkBudget(patch.budget);
		if (patch.owns !== undefined && !Array.isArray(patch.owns)) fail("bad_owns", "owns: must be an array");
		if (patch.notOwns !== undefined && !Array.isArray(patch.notOwns)) fail("bad_owns", "notOwns: must be an array");
		if (patch.model !== undefined && patch.model !== null && !modelOptions.models.includes(patch.model)) fail("bad_model", "model: must be an available model or null");
		if (patch.mission !== undefined && typeof patch.mission !== "string") fail("bad_mission", "mission: must be a string");
		for (const [key, value] of Object.entries(patch)) {
			persona[key] = key === "budget" ? { ...value } : Array.isArray(value) ? [...value] : value;
		}
		persona.rev += 1;
		persist();
		return persona;
	}

	function setOrgBudget(orgId, budget) {
		ensure();
		const org = orgOf(orgId);
		checkBudget(budget);
		org.budget = { ...budget };
		persist();
		return org;
	}

	function addTeam({ id, name, finalGoals = [], budget = budgetSeeds.org, head }) {
		ensure();
		if (!isPlainObject(head)) fail("no_head", `organization ${id} needs a head`);
		checkIdFree(id, registry, NEW_TEAM_RESERVED);
		checkName(name, registry.bannedNames, "organization name");
		checkOrgNameFree(name);
		const { id: headId, name: headName, mission, model, thinking, preset, budget: headBudget = budgetSeeds.head } = head;
		if (headId === id) fail("duplicate_id", `id: ${id} is already used`);
		const input = { id: headId, name: headName, mission, model, thinking, preset, budget: { period: "week", usd: headBudget } };
		checkPersonaInput(input);
		if (model != null && !modelOptions.models.includes(model)) fail("bad_model", "model: must be an available model or null");
		if (!Number.isFinite(budget) || budget < 0 || !Number.isFinite(headBudget)) fail("bad_budget", "budget: must be a finite non-negative number");
		if (headBudget > budget) fail("over_budget", "the head budget exceeds the organization budget");
		if (exists(path.join(root, id))) fail("home_exists", "organization home already exists");
		const org = { id, name: name.trim(), headId, finalGoals: Array.isArray(finalGoals) ? [...finalGoals] : [], budget: { period: "week", usd: budget }, remote: null };
		const persona = buildPersona(input, id, "head");
		registry.orgs.push(org);
		registry.personas.push(persona);
		persist();
		return { org, head: persona };
	}

	function setSkills(id, skills) {
		ensure();
		const persona = personaOf(id);
		if (persona.state === "retired") fail("unknown_persona", `persona ${id} is not on the roster`);
		if (skills.length > SKILL_LIMITS.persona) fail("too_many_skills", `skills: at most ${SKILL_LIMITS.persona}`);
		persona.skills = [...skills];
		persona.rev += 1;
		persist();
		return persona;
	}

	function renameTeam(orgId, name) {
		ensure();
		const org = orgOf(orgId);
		checkName(name, registry.bannedNames, "organization name");
		checkOrgNameFree(name, orgId);
		org.name = name.trim();
		persist();
		return org;
	}

	function removeTeam(orgId) {
		ensure();
		const org = orgOf(orgId);
		if (org.remote) fail("remote_org", `organization ${orgId} is remote`);
		const personaIds = registry.personas
			.filter((persona) => persona.org === orgId && persona.kind === "role" && persona.state === "active")
			.map((persona) => persona.id);
		if (personaIds.length > 0) fail("busy", `organization ${orgId} has active roles`, { personaIds });
		const head = personaOf(org.headId);
		head.state = "retired";
		head.rev += 1;
		registry.orgs = registry.orgs.filter((item) => item !== org);
		persist();
		return { org, head };
	}

	function addRemote({ id, name, base } = {}) {
		ensure();
		checkIdFree(id, registry, NEW_TEAM_RESERVED);
		checkName(name, registry.bannedNames, "organization name");
		checkOrgNameFree(name);
		const canonicalBase = checkBase(base);
		const org = {
			id,
			name: name.trim(),
			headId: null,
			finalGoals: [],
			budget: { period: "week", usd: budgetSeeds.org },
			remote: { base: canonicalBase },
		};
		registry.orgs.push(org);
		persist();
		return org;
	}

	function get(id) {
		ensure();
		return registry.personas.find((persona) => persona.id === id) ?? registry.orgs.find((org) => org.id === id) ?? null;
	}

	function head(org) {
		ensure();
		if (org === "office") return registry.personas.find((persona) => persona.kind === "chief") ?? null;
		const record = registry.orgs.find((item) => item.id === org);
		if (!record || record.remote) return null;
		return activeHead(org);
	}

	function personasOf(org) {
		ensure();
		return registry.personas.filter((persona) => persona.org === org);
	}

	return {
		load,
		validate,
		init,
		hire,
		hireConsultant,
		fire,
		rename,
		update,
		setSkills,
		addTeam,
		renameTeam,
		removeTeam,
		addRemote,
		setOrgBudget,
		get,
		head,
		personasOf,
	};
}
