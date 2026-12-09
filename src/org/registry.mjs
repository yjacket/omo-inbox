import fs from "node:fs";
import path from "node:path";
import { DEFAULT_FAST } from "../org-model.mjs";
import { DEFAULT_POLICY } from "./policy.mjs";
import { ID_RE, memoryIdFor, personaHome } from "./paths.mjs";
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
const PERSONA_KINDS = ["chief", "head", "role"];
const PERIODS = ["week"];
const RESERVED_IDS = new Set(["office"]);

function checkReserved(id) {
	if (RESERVED_IDS.has(id)) fail("reserved_id", `id: ${id} is reserved for the chief's home`);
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

export function createRegistry({ home, now = Date.now, store, seeds, modelOptions = personaModelOptions() } = {}) {
	if (!home) throw new Error("createRegistry: home is required");
	if (!isPlainObject(seeds)) throw new Error("createRegistry: seeds are required");
	for (const kind of ["org", ...PERSONA_KINDS]) {
		if (typeof seeds[kind] !== "number" || !Number.isFinite(seeds[kind]) || seeds[kind] < 0) {
			throw new Error(`createRegistry: seeds.${kind} must be a non-negative number`);
		}
	}
	const root = path.resolve(home);
	const budgetSeeds = { org: seeds.org, head: seeds.head, role: seeds.role, chief: seeds.chief };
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

	function checkIdFree(id, reg = registry) {
		if (!ID_RE.test(String(id ?? ""))) fail("bad_id", `id: ${id} does not match the id pattern`);
		checkReserved(id);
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

	function buildPersona(input, org, kind) {
		const homePath = personaHome(root, org, input.id);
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
		checkThinking(input.thinking ?? "high");
		if (input.runtime !== undefined && !RUNTIMES.includes(input.runtime)) fail("bad_runtime", `runtime: ${input.runtime} is unknown`);
		if (input.budget !== undefined) checkBudget(input.budget);
	}

	function init(args = {}) {
		if (registry === null) load();
		if (registry !== null) fail("exists", "registry.json already exists");
		if (!isPlainObject(args.chief) || !Array.isArray(args.orgs)) fail("bad_init", "init: chief and orgs are required");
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
		for (const org of args.orgs) {
			if (!isPlainObject(org)) fail("bad_init", "init: each organization must be an object");
			if (!ID_RE.test(String(org.id ?? ""))) fail("bad_id", `id: ${org.id} does not match the id pattern`);
			checkReserved(org.id);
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
		for (const org of args.orgs) {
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
			if (RESERVED_IDS.has(org.id)) errors.push({ code: "reserved_id", path: `${at}.id` });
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
			const chiefOrg = persona.kind === "chief" && persona.org === "office";
			const org = orgById.get(persona.org) ?? (chiefOrg ? { id: "office", remote: null } : null);
			if (!org) {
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
			if (!RUNTIMES.includes(persona.runtime)) errors.push({ code: "bad_runtime", path: `${at}.runtime` });
			if (org) {
				const expectedHome = personaHome(root, persona.org, persona.id);
				if (persona.home !== expectedHome) errors.push({ code: "bad_home", path: `${at}.home` });
				if (persona.memoryId !== memoryIdFor(expectedHome)) errors.push({ code: "bad_memory", path: `${at}.memoryId` });
				if (!chiefOrg) {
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

	function hire({ id, org: orgId, name, job, model, thinking, budget }) {
		ensure();
		const org = orgOf(orgId);
		if (org.remote) fail("remote_persona", `organization ${orgId} is remote`);
		if (typeof job !== "string" || !job.trim() || /[\r\n\u2028\u2029]/.test(job)) fail("bad_job", "job must be one non-empty line");
		if (model !== undefined && !modelOptions.models.includes(model)) fail("bad_model", "model: must be an available model");
		if (thinking !== undefined) checkThinking(thinking);
		if (budget !== undefined && !Number.isFinite(budget)) fail("bad_budget", "budget: must be a finite number");
		const input = { id, name, owns: [job.trim()], model, thinking, ...(budget === undefined ? {} : { budget: { period: "week", usd: budget } }) };
		checkPersonaInput(input);
		const persona = buildPersona(input, orgId, "role");
		if (fs.lstatSync(persona.home, { throwIfNoEntry: false })) fail("home_exists", "persona home already exists");
		registry.personas.push(persona);
		persist();
		return persona;
	}

	function fire(id) {
		ensure();
		const persona = personaOf(id);
		if (persona.kind !== "role" || persona.state !== "active") fail("not_fireable", `persona ${id} is not an active role`);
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

	function addRemote({ id, name, base } = {}) {
		ensure();
		checkIdFree(id);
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
		fire,
		rename,
		update,
		addRemote,
		setOrgBudget,
		get,
		head,
		personasOf,
	};
}
