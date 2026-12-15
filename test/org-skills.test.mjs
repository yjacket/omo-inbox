import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { VERBS } from "../src/org/cli.mjs";
import { APP_SKILLS, KIND_PRESETS, SKILL_LIMITS, catalogView, frontMatter, kindSkills, loadCatalog, presetFacts, skillDirs, skillsOf } from "../src/org/skills.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "org-skills-"));

function skill(root, name, { description = `${name} 설명`, frontName = name } = {}) {
	const dir = path.join(root, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${frontName}\ndescription: ${description}\n---\n# ${name}\n`);
	return dir;
}

function appWith(names, presets = [{ id: "common", name: "공통", for: "모두", skills: [names[0]] }]) {
	const root = tmp();
	for (const name of names) skill(root, name);
	fs.writeFileSync(path.join(root, "presets.json"), JSON.stringify({ v: 1, presets }));
	return root;
}

const codes = (catalog) => catalog.problems.map(({ code }) => code);

test("front matter takes name and description, quoted or as a block", () => {
	assert.deepEqual(frontMatter("---\nname: a-b\ndescription: \"말 \\\"따옴표\\\"\"\nother: x\n---\nbody"), { name: "a-b", description: "말 \"따옴표\"" });
	assert.deepEqual(frontMatter("---\nname: a-b\ndescription: >\n  첫 줄\n  둘째 줄\n---\n"), { name: "a-b", description: "첫 줄 둘째 줄" });
	assert.equal(frontMatter("# no front matter"), null);
});

test("the catalog reads app, home and paths in that order and the first of a name wins", () => {
	const appDir = appWith(["alpha", "beta"]);
	const home = tmp();
	skill(path.join(home, "skills"), "beta");
	skill(path.join(home, "skills"), "gamma");
	const extra = tmp();
	const single = skill(extra, "delta");
	const root = tmp();
	skill(root, "epsilon");
	skill(root, "gamma");
	fs.mkdirSync(path.join(root, "notes"));
	fs.writeFileSync(path.join(home, "skills.json"), JSON.stringify({ v: 1, paths: [single, root] }));
	const catalog = loadCatalog({ home, appDir });
	assert.deepEqual(catalog.skills.map(({ name, source }) => `${name}:${source}`), ["alpha:app", "beta:app", "gamma:home", "delta:path", "epsilon:path"]);
	assert.deepEqual(codes(catalog), ["duplicate_skill", "duplicate_skill"]);
	assert.equal(catalog.skills.find(({ name }) => name === "gamma").dir, path.join(home, "skills", "gamma"));
});

test("a malformed skill, an unsafe path and a missing path are reported and left out", () => {
	const appDir = appWith(["good"]);
	const home = tmp();
	const skills = path.join(home, "skills");
	skill(skills, "wrong-name", { frontName: "other" });
	skill(skills, "no-description", { description: "" });
	skill(skills, "Upper", {});
	const unsafe = tmp();
	const unsafeDir = skill(path.join(unsafe, "a(b)"), "fine");
	fs.writeFileSync(path.join(home, "skills.json"), JSON.stringify({ v: 1, paths: [unsafeDir, path.join(home, "nowhere")] }));
	const catalog = loadCatalog({ home, appDir });
	assert.deepEqual(catalog.skills.map(({ name }) => name), ["good"]);
	// A problem names its place in the catalog, never a folder on disk.
	assert.deepEqual(catalog.problems, [
		{ code: "bad_skill", path: "skills/Upper" },
		{ code: "bad_skill", path: "skills/no-description" },
		{ code: "bad_skill", path: "skills/wrong-name" },
		{ code: "bad_skill", path: "skills.json paths[0]" },
		{ code: "missing_path", path: "skills.json paths[1]" },
	]);
});

test("a relative entry of paths is read from the org home, and an app without presets.json says so", () => {
	const appDir = appWith(["good"]);
	const home = tmp();
	skill(path.join(home, "extra"), "near");
	fs.writeFileSync(path.join(home, "skills.json"), JSON.stringify({ v: 1, paths: ["extra"] }));
	const catalog = loadCatalog({ home, appDir });
	assert.deepEqual(catalog.skills.map(({ name, source }) => `${name}:${source}`), ["good:app", "near:path"]);
	assert.deepEqual(catalog.problems, []);
	fs.rmSync(path.join(appDir, "presets.json"));
	assert.deepEqual(loadCatalog({ home, appDir }).problems, [{ code: "bad_preset", path: "presets.json" }]);
});

test("the home skills folder is left alone when a local team an older version made holds it", () => {
	const appDir = appWith(["good"]);
	const home = tmp();
	skill(path.join(home, "skills"), "team-file");
	const names = () => loadCatalog({ home, appDir }).skills.map(({ name }) => name);
	assert.deepEqual(names(), ["good", "team-file"]);
	fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ v: 1, orgs: [{ id: "skills", remote: null }], personas: [] }));
	assert.deepEqual(names(), ["good"]);
	// A remote team has no folder on this PC.
	fs.writeFileSync(path.join(home, "registry.json"), JSON.stringify({ v: 1, orgs: [{ id: "skills", remote: { base: "http://other-pc:4387" } }], personas: [] }));
	assert.deepEqual(names(), ["good", "team-file"]);
});

test("a skills.json of the wrong shape is ignored whole", () => {
	const appDir = appWith(["good"]);
	for (const bad of ["{", JSON.stringify({ v: 2 }), JSON.stringify({ v: 1, paths: [1] }), JSON.stringify({ v: 1, extra: true })]) {
		const home = tmp();
		fs.writeFileSync(path.join(home, "skills.json"), bad);
		const catalog = loadCatalog({ home, appDir });
		assert.deepEqual(catalog.problems, [{ code: "bad_skills_config", path: "skills.json" }]);
		assert.deepEqual(catalog.skills.map(({ name }) => name), ["good"]);
	}
});

test("presets: a bad one is skipped, a taken id is a duplicate and an unknown skill is left out", () => {
	const appDir = appWith(["one", "two"], [
		{ id: "common", name: "공통", for: "모두", skills: ["one"] },
		{ id: "Bad", name: "x", for: "y", skills: ["one"] },
		{ id: "big", name: "큰", for: "많이", skills: Array.from({ length: SKILL_LIMITS.preset + 1 }, (_, i) => `s${i}`) },
	]);
	const home = tmp();
	fs.writeFileSync(path.join(home, "skills.json"), JSON.stringify({ v: 1, presets: [
		{ id: "common", name: "다시", for: "모두", skills: ["two"] },
		{ id: "mine", name: "내 것", for: "나", skills: ["two", "ghost", "one"] },
	] }));
	const catalog = loadCatalog({ home, appDir });
	assert.deepEqual(catalog.presets.map(({ id, source, skills }) => `${id}:${source}:${skills.join(",")}`), ["common:app:one", "mine:home:two,one"]);
	assert.deepEqual(catalog.problems, [
		{ code: "bad_preset", path: "presets.json presets[1]" },
		{ code: "bad_preset", path: "presets.json presets[2]" },
		{ code: "duplicate_preset", path: "skills.json presets[0]" },
		{ code: "missing_skill", path: "skills.json presets[1]: ghost" },
	]);
	assert.deepEqual(catalog.skills.map(({ name, presets }) => `${name}:${presets.join(",")}`), ["one:common,mine", "two:mine"]);
});

test("the catalog stops at its limit", () => {
	const names = Array.from({ length: SKILL_LIMITS.catalog + 1 }, (_, i) => `s${String(i).padStart(3, "0")}`);
	const catalog = loadCatalog({ appDir: appWith(names) });
	assert.equal(catalog.skills.length, SKILL_LIMITS.catalog);
	assert.deepEqual(codes(catalog), ["catalog_full"]);
});

test("a persona carries its own list, or its kind's app preset when the registry predates skills", () => {
	assert.deepEqual(skillsOf({ kind: "role", skills: ["b", "a"] }), ["b", "a"]);
	for (const [kind, preset] of Object.entries(KIND_PRESETS)) {
		const expected = loadCatalog().presets.find(({ id }) => id === preset).skills;
		assert.ok(expected.length > 0);
		assert.deepEqual(skillsOf({ kind }), expected);
		assert.deepEqual(kindSkills(kind), expected);
	}
	const appDir = appWith(["alpha", "beta"]);
	const catalog = loadCatalog({ appDir });
	assert.deepEqual(skillDirs({ kind: "role", skills: ["beta", "gone", "alpha"] }, catalog), {
		dirs: [path.join(appDir, "beta"), path.join(appDir, "alpha")],
		missing: ["gone"],
	});
});

test("the views carry no folder paths", () => {
	const catalog = loadCatalog({ appDir: appWith(["alpha"]) });
	assert.deepEqual(catalogView(catalog), {
		defaults: { chief: "chief", consultant: "consultant", head: "head", role: "common" },
		skills: [{ name: "alpha", description: "alpha 설명", source: "app", presets: ["common"] }],
		presets: [{ id: "common", name: "공통", for: "모두", source: "app", skills: ["alpha"] }],
		problems: [],
	});
	assert.deepEqual(presetFacts(catalog), [{ id: "common", name: "공통", for: "모두", skills: ["alpha"] }]);
});

// The app's own catalog (README, Organization, Skills).

const PRESET_IDS = ["common", "chief", "consultant", "head", "dev", "omo-maint", "service-ops", "backlog", "infra", "accounting", "bizplan", "marketing", "docs"];
const SECTIONS = ["## 언제", "## 절차", "## 결과물", "## 하지 않는 것", "## 확인"];
const FORBIDDEN = [
	["a key", /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/],
	["a tailnet host", /\.ts\.net\b/i],
	["an IP address", /\b(?:\d{1,3}\.){3}\d{1,3}\b/],
	["an email address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
	["a phone number", /\b01[016789]-?\d{3,4}-?\d{4}\b/],
	["a user folder", /[A-Z]:[\\/]Users[\\/]/i],
];
const appCatalog = loadCatalog();

test("the app catalog loads without a problem and ships its presets", () => {
	assert.deepEqual(appCatalog.problems, []);
	assert.deepEqual(appCatalog.presets.map(({ id }) => id), PRESET_IDS);
	const common = appCatalog.presets[0].skills;
	for (const preset of appCatalog.presets) {
		assert.ok(preset.skills.length <= SKILL_LIMITS.preset, preset.id);
		for (const name of common) assert.ok(preset.skills.includes(name), `${preset.id} lacks ${name}`);
	}
	for (const preset of Object.values(KIND_PRESETS)) assert.ok(PRESET_IDS.includes(preset));
	const folders = fs.readdirSync(APP_SKILLS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name).sort();
	assert.deepEqual(appCatalog.skills.map(({ name }) => name), folders);
	for (const entry of appCatalog.skills) assert.ok(entry.presets.length > 0, `${entry.name} is in no preset`);
});

const GLOBAL_FLAGS = ["session", "owner", "json"];

/** Each `inbox org ...` in the text as the CLI would parse it: its verb, or null, and the flags it names. */
function orgCommands(text) {
	return [...text.matchAll(/\binbox org ([^`\n]*)/g)].map(([, rest]) => {
		const words = rest.split(/\s+/);
		const two = `${words[0]} ${words[1]}`;
		const verb = Object.hasOwn(VERBS, two) ? two : Object.hasOwn(VERBS, words[0]) ? words[0] : null;
		const flags = [...rest.matchAll(/(?:^|\s)--([a-z][a-z-]*)/g)].map(([, flag]) => flag);
		return { text: rest.trim(), verb, flags };
	});
}

for (const entry of appCatalog.skills) {
	test(`skill ${entry.name}`, () => {
		// A checkout may turn line ends into CRLF; the rules are about the text.
		const text = fs.readFileSync(path.join(entry.dir, "SKILL.md"), "utf8").replace(/\r\n/g, "\n");
		const lines = text.split("\n");
		assert.ok(lines.length <= 200, `${lines.length} lines`);
		assert.match(entry.description, /[가-힣]/, "the description is Korean");
		const body = text.replace(/^---[\s\S]*?\n---\n/, "");
		assert.match(body, /^# \S/, "the body starts with a title");
		const heads = lines.filter((line) => line.startsWith("## "));
		const expected = heads.at(-1) === "## 출처" ? [...SECTIONS, "## 출처"] : SECTIONS;
		assert.deepEqual(heads, expected);
		for (const [what, pattern] of FORBIDDEN) assert.doesNotMatch(text, pattern, `it holds ${what}`);
		for (const command of orgCommands(text)) {
			assert.ok(command.verb, `inbox org ${command.text}: no CLI verb`);
			const { need = [], may = [], bool = [] } = VERBS[command.verb];
			for (const flag of command.flags) {
				assert.ok([...need, ...may, ...bool, ...GLOBAL_FLAGS].includes(flag), `inbox org ${command.text}: --${flag} is no flag of ${command.verb}`);
			}
		}
	});
}
