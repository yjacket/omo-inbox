import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ID_RE, orgPaths } from "./paths.mjs";

/**
 * The skill catalog of the organization (README, Organization, Skills): the app's `org-skills/`, the org
 * home's `skills/` and the `paths` of `<org home>/skills.json`, in that order; the first skill of a name wins.
 */

export const APP_SKILLS = fileURLToPath(new URL("../../org-skills/", import.meta.url));
// The owner's skill folder in the org home; a new team can't take this name (registry).
export const HOME_SKILLS = "skills";
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const SKILL_LIMITS = { catalog: 300, preset: 14, persona: 20, description: 1024, line: 120 };
export const KIND_PRESETS = { chief: "chief", consultant: "consultant", head: "head", role: "common" };
// A path with one of these can't be passed through the omo.cmd shim (see org-launch.mjs).
const UNSAFE_PATH_RE = /[<>()&|^%!"]/;
const LINE_BREAK_RE = /[\r\n\u2028\u2029]/;

const isPlain = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const oneLine = (value, limit) => typeof value === "string" && value.trim() !== "" && value === value.trim() &&
	value.length <= limit && !LINE_BREAK_RE.test(value);

function isDir(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function unquote(value) {
	const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
	if (!quoted) return value;
	return value.startsWith('"') ? quoted[1].replace(/\\(["\\])/g, "$1") : quoted[1].replace(/''/g, "'");
}

/**
 * `name` and `description` of a SKILL.md front matter, or null when there's none. Other keys are ignored. A block
 * value (`>` or `|`) is its indented lines joined by single spaces.
 */
export function frontMatter(text) {
	const found = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ""));
	if (!found) return null;
	const fields = {};
	const lines = found[1].split(/\r?\n/);
	for (let index = 0; index < lines.length; index += 1) {
		const pair = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[index]);
		if (!pair || (pair[1] !== "name" && pair[1] !== "description")) continue;
		let value = pair[2].trim();
		if (/^[|>][-+]?$/.test(value)) {
			const block = [];
			while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1])) block.push(lines[++index].trim());
			value = block.join(" ");
		}
		fields[pair[1]] = unquote(value);
	}
	return fields;
}

function readSkill(dir) {
	if (UNSAFE_PATH_RE.test(dir)) return null;
	let text;
	try {
		text = fs.readFileSync(path.join(dir, "SKILL.md"), "utf8");
	} catch {
		return null;
	}
	const fields = frontMatter(text);
	if (!fields || fields.name !== path.basename(dir) || !SKILL_NAME_RE.test(fields.name)) return null;
	if (!oneLine(fields.description, SKILL_LIMITS.description)) return null;
	return { name: fields.name, description: fields.description };
}

// A local team an older version made with the id `skills` owns that folder; the catalog leaves it alone.
function teamFolder(home) {
	try {
		const { orgs } = JSON.parse(fs.readFileSync(orgPaths(home).registry, "utf8"));
		return Array.isArray(orgs) && orgs.some((org) => org?.id === HOME_SKILLS && !org.remote);
	} catch {
		return false;
	}
}

const holdsSkill = (dir) => fs.existsSync(path.join(dir, "SKILL.md"));

// The child folders of a root, by name; null when the root can't be read.
function childNames(root) {
	try {
		return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
	} catch {
		return null;
	}
}

function readConfig(home, problems) {
	const file = path.join(home, "skills.json");
	if (!fs.existsSync(file)) return { paths: [], presets: [] };
	let config;
	try {
		config = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		config = null;
	}
	const valid = isPlain(config) && config.v === 1 &&
		Object.keys(config).every((key) => ["v", "paths", "presets"].includes(key)) &&
		(config.paths === undefined || (Array.isArray(config.paths) && config.paths.every((entry) => typeof entry === "string" && entry.trim() !== ""))) &&
		(config.presets === undefined || Array.isArray(config.presets));
	if (!valid) {
		problems.push({ code: "bad_skills_config", path: "skills.json" });
		return { paths: [], presets: [] };
	}
	return { paths: config.paths ?? [], presets: config.presets ?? [] };
}

function readAppPresets(appDir, problems) {
	const file = path.join(appDir, "presets.json");
	let data;
	try {
		data = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		data = null;
	}
	if (!isPlain(data) || data.v !== 1 || !Array.isArray(data.presets)) {
		problems.push({ code: "bad_preset", path: "presets.json" });
		return [];
	}
	return data.presets;
}

function validPreset(entry) {
	return isPlain(entry) && Object.keys(entry).every((key) => ["id", "name", "for", "skills"].includes(key)) &&
		typeof entry.id === "string" && ID_RE.test(entry.id) &&
		oneLine(entry.name, SKILL_LIMITS.line) && oneLine(entry.for, SKILL_LIMITS.line) &&
		Array.isArray(entry.skills) && entry.skills.length >= 1 && entry.skills.length <= SKILL_LIMITS.preset &&
		entry.skills.every((name) => typeof name === "string" && SKILL_NAME_RE.test(name)) &&
		new Set(entry.skills).size === entry.skills.length;
}

/**
 * Reads the catalog: `{skills: [{name, description, source, dir, presets}], presets: [{id, name, for, source,
 * skills}], problems: [{code, path}]}`. `home` is the org home; without it only the app's skills are read.
 */
export function loadCatalog({ home = null, appDir = APP_SKILLS } = {}) {
	const skills = [];
	const byName = new Map();
	const problems = [];
	// A problem names its place in the catalog, never a folder on disk: the HTTP route shows problems.
	const add = (dir, source, at) => {
		const skill = readSkill(dir);
		if (!skill) return problems.push({ code: "bad_skill", path: at });
		if (byName.has(skill.name)) return problems.push({ code: "duplicate_skill", path: at });
		if (skills.length >= SKILL_LIMITS.catalog) return problems.push({ code: "catalog_full", path: at });
		const entry = { ...skill, source, dir, presets: [] };
		skills.push(entry);
		byName.set(skill.name, entry);
	};
	const scan = (root, source, at) => {
		const names = childNames(root);
		if (names === null) return problems.push({ code: "missing_path", path: at });
		for (const name of names) if (holdsSkill(path.join(root, name))) add(path.join(root, name), source, `${at}/${name}`);
	};

	if (isDir(appDir)) scan(appDir, "app", "app");
	const config = home ? readConfig(home, problems) : { paths: [], presets: [] };
	if (home && !teamFolder(home) && isDir(path.join(home, HOME_SKILLS))) scan(path.join(home, HOME_SKILLS), "home", HOME_SKILLS);
	config.paths.forEach((entry, index) => {
		const at = `skills.json paths[${index}]`;
		// A relative entry is read from the org home.
		const dir = path.resolve(home, entry);
		if (!isDir(dir)) problems.push({ code: "missing_path", path: at });
		else if (holdsSkill(dir)) add(dir, "path", at);
		else scan(dir, "path", at);
	});

	const presets = [];
	const sources = [
		...readAppPresets(appDir, problems).map((entry, index) => ({ entry, source: "app", at: `presets.json presets[${index}]` })),
		...config.presets.map((entry, index) => ({ entry, source: "home", at: `skills.json presets[${index}]` })),
	];
	for (const { entry, source, at } of sources) {
		if (!validPreset(entry)) {
			problems.push({ code: "bad_preset", path: at });
			continue;
		}
		if (presets.some(({ id }) => id === entry.id)) {
			problems.push({ code: "duplicate_preset", path: at });
			continue;
		}
		const kept = [];
		for (const name of entry.skills) {
			if (byName.has(name)) kept.push(name);
			else problems.push({ code: "missing_skill", path: `${at}: ${name}` });
		}
		presets.push({ id: entry.id, name: entry.name, for: entry.for, source, skills: kept });
		for (const name of kept) byName.get(name).presets.push(entry.id);
	}
	return { skills, presets, problems };
}

export const presetOf = (catalog, id) => catalog.presets.find((preset) => preset.id === id) ?? null;
export const skillOf = (catalog, name) => catalog.skills.find((skill) => skill.name === name) ?? null;

let appPresets = null;

/** The skills of a kind's app preset. The app catalog doesn't change while the server runs. */
export function kindSkills(kind) {
	appPresets ??= loadCatalog().presets;
	return [...(appPresets.find(({ id }) => id === KIND_PRESETS[kind])?.skills ?? [])];
}

/** The skills a persona carries: its own list, or its kind's preset when the registry predates skills. */
export function skillsOf(persona) {
	return Array.isArray(persona.skills) ? [...persona.skills] : kindSkills(persona.kind);
}

/** The folders a persona's launch passes, in list order, and the names the catalog no longer has. */
export function skillDirs(persona, catalog) {
	const dirs = [];
	const missing = [];
	for (const name of skillsOf(persona)) {
		const skill = skillOf(catalog, name);
		if (skill) dirs.push(skill.dir);
		else missing.push(name);
	}
	return { dirs, missing };
}

/** The catalog as the HTTP route and the CLI show it: no folder paths, and the preset each kind gets without one. */
export function catalogView(catalog) {
	return {
		defaults: { ...KIND_PRESETS },
		skills: catalog.skills.map(({ name, description, source, presets }) => ({ name, description, source, presets })),
		presets: catalog.presets.map(({ id, name, for: target, source, skills }) => ({ id, name, for: target, source, skills })),
		problems: catalog.problems,
	};
}

/** The presets a consult docket's facts carry. */
export const presetFacts = (catalog) => catalog.presets.map(({ id, name, for: target, skills }) => ({ id, name, for: target, skills }));
