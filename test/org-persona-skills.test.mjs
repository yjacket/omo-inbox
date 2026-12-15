import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { planOrgLaunch } from "../src/org-launch.mjs";
import { runOrg } from "../src/org/cli.mjs";
import { normalizePlan, planChanges, planLines, validatePlan } from "../src/org/orgplan.mjs";
import { memoryIdFor, personaHome } from "../src/org/paths.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { createRegistry } from "../src/org/registry.mjs";
import { APP_SKILLS, HOME_SKILLS, loadCatalog } from "../src/org/skills.mjs";
import { CHIEF, DEV, HEAD, OWNER, QA, SYSTEM, activate, order, setup, world } from "./helpers/org-world.mjs";

// The persona side of README, Organization, Skills.

const app = loadCatalog();
const preset = (id) => [...app.presets.find((entry) => entry.id === id).skills];
const folders = (names) => names.map((name) => path.join(APP_SKILLS, name));
const persona = (w, id) => w.registry().personas.find((entry) => entry.id === id);
const team = (w) => w.registry().orgs[0].id;
const outside = (id, count) => app.skills.map(({ name }) => name).filter((name) => !preset(id).includes(name)).slice(0, count);

function homeSkill(w, name) {
	const dir = path.join(w.home, "skills", name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} 설명\n---\n# ${name}\n`);
	return dir;
}

test("a new persona stores its preset's skills, and its kind's preset without one", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	assert.deepEqual(persona(w, "chief").skills, preset("chief"));
	assert.deepEqual(persona(w, HEAD.personaId).skills, preset("head"));
	const { personaId: picked } = await w.ok(OWNER, "persona.hire", { org: team(w), name: "미래", job: "서비스 개발", preset: "dev" });
	assert.deepEqual(persona(w, picked).skills, preset("dev"));
	const { personaId: plain } = await w.ok(OWNER, "persona.hire", { org: team(w), name: "보통", job: "문서 정리" });
	assert.deepEqual(persona(w, plain).skills, preset("common"));
	const { personaId: advisor } = await w.ok(OWNER, "consultant.hire", { name: "하늘" });
	assert.deepEqual(persona(w, advisor).skills, preset("consultant"));
	const { headId } = await w.ok(OWNER, "team.add", { name: "운영", head: { name: "누리" } });
	assert.deepEqual(persona(w, headId).skills, preset("head"));
	const before = fs.readFileSync(path.join(w.home, "registry.json"), "utf8");
	assert.equal((await w.exec(OWNER, "persona.hire", { org: team(w), name: "없음", job: "x", preset: "nope" })).code, "bad_preset");
	assert.equal(fs.readFileSync(path.join(w.home, "registry.json"), "utf8"), before);
});

test("only the owner and the persona itself change a persona's skills", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	for (const actor of [QA, HEAD, CHIEF, SYSTEM]) {
		assert.equal((await w.exec(actor, "persona.skills", { personaId: "dev", add: "worktree-flow" })).code, "forbidden", actor.kind);
	}
	assert.equal(persona(w, "dev").skills, undefined);
	assert.deepEqual((await w.ok(DEV, "persona.skills", { add: "worktree-flow" })).skills, [...preset("common"), "worktree-flow"]);
	const removed = await w.ok(OWNER, "persona.skills", { personaId: "dev", remove: "cost-guard" });
	const expected = [...preset("common").filter((name) => name !== "cost-guard"), "worktree-flow"];
	assert.deepEqual(removed.skills, expected);
	assert.deepEqual(persona(w, "dev").skills, expected);
	const [extra] = outside("chief", 1);
	assert.deepEqual((await w.ok(CHIEF, "persona.skills", { add: extra })).skills, [...preset("chief"), extra]);
});

test("add, remove and preset change the list; refusals and no-ops write nothing", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	assert.deepEqual((await w.ok(OWNER, "persona.skills", { personaId: "dev", preset: "dev" })).skills, preset("dev"));
	const registry = () => fs.readFileSync(path.join(w.home, "registry.json"), "utf8");
	const before = registry();
	const commits = w.commits.length;
	for (const [args, code] of [
		[{ personaId: "dev", add: "nope" }, "bad_skill"],
		[{ personaId: "dev", preset: "nope" }, "bad_preset"],
		[{ personaId: "dev" }, "bad_args"],
		[{ personaId: "dev", add: "worktree-flow", remove: "cost-guard" }, "bad_args"],
		[{ add: "worktree-flow" }, "bad_args"],
		[{ personaId: "ghost", add: "worktree-flow" }, "unknown_persona"],
	]) {
		assert.equal((await w.exec(OWNER, "persona.skills", args)).code, code, JSON.stringify(args));
	}
	for (const args of [{ add: "worktree-flow" }, { remove: "ad-performance" }, { preset: "dev" }]) {
		const result = await w.ok(OWNER, "persona.skills", { personaId: "dev", ...args });
		assert.deepEqual(result, { personaId: "dev", skills: preset("dev"), unchanged: true });
	}
	assert.equal(registry(), before);
	assert.equal(w.commits.length, commits);

	const extra = outside("dev", 8);
	for (const name of extra.slice(0, 7)) await w.ok(OWNER, "persona.skills", { personaId: "dev", add: name });
	assert.equal(persona(w, "dev").skills.length, 20);
	assert.equal((await w.exec(OWNER, "persona.skills", { personaId: "dev", add: extra[7] })).code, "too_many_skills");

	await w.ok(OWNER, "persona.fire", { personaId: "qa" });
	assert.equal((await w.exec(OWNER, "persona.skills", { personaId: "qa", add: "worktree-flow" })).code, "unknown_persona");
});

test("a change commits the registry and the persona's charter facts together", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(DEV, "persona.skills", { add: "worktree-flow" });
	const last = w.commits.at(-1);
	assert.equal(last.message, "skills dev");
	assert.deepEqual(last.paths.map((entry) => entry.replaceAll("\\", "/")).sort(), ["registry.json", `${team(w)}/dev/AGENTS.md`]);
	const charter = fs.readFileSync(path.join(w.homeOf("dev"), "AGENTS.md"), "utf8");
	assert.ok(charter.includes(`- 스킬: ${[...preset("common"), "worktree-flow"].join(", ")}\n`), charter);
});

test("a launch passes each skill folder in list order and leaves out one the catalog lost", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const mine = homeSkill(w, "house-rules");
	await w.ok(OWNER, "persona.skills", { personaId: "dev", preset: "dev" });
	await w.ok(OWNER, "persona.skills", { personaId: "dev", add: "house-rules" });
	const first = await order(w);
	await activate(w, first);
	const head = w.launches.find((spec) => spec.cwd === w.homeOf(HEAD.personaId, team(w)));
	assert.deepEqual(head.skills, folders(preset("head")));
	const dev = w.launches.find((spec) => spec.message === `org-order ${first}`);
	assert.deepEqual(dev.skills, [...folders(preset("dev")), mine]);

	fs.rmSync(mine, { recursive: true });
	const second = await order(w, { title: "두 번째" });
	await activate(w, second);
	const again = w.launches.find((spec) => spec.message === `org-order ${second}`);
	assert.deepEqual(again.skills, folders(preset("dev")));
	assert.ok(w.logs.includes("org skill dev house-rules missing"), w.logs.join("\n"));
});

test("the state and the catalog query give each persona its skills", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const state = await w.kernel.query.state();
	const of = (id) => state.personas.find((entry) => entry.id === id).skills;
	assert.deepEqual(of("dev"), preset("common"));
	assert.deepEqual(of("chief"), preset("chief"));
	const sessionId = "01a251cf-27c2-7026-ba08-666d36ea5b73";
	fs.appendFileSync(path.join(w.home, "sessions.jsonl"), `${JSON.stringify({ sessionId, personaId: "dev" })}\n`);
	const view = w.kernel.query.skills({ session: sessionId });
	assert.deepEqual(view.mine, preset("common"));
	assert.deepEqual(view.skills.map(({ name }) => name), app.skills.map(({ name }) => name));
	assert.equal(view.skills.some((skill) => Object.hasOwn(skill, "dir")), false);
	assert.deepEqual(w.kernel.query.skills({ persona: HEAD.personaId }).mine, preset("head"));
	assert.equal(w.kernel.query.skills({}).mine, null);
	await w.ok(OWNER, "persona.fire", { personaId: "qa" });
	assert.equal(w.kernel.query.skills({ persona: "qa" }).mine, null);
});

test("the consult docket's facts carry the presets", async (t) => {
	const w = world();
	t.after(w.cleanup);
	assert.equal((await w.kernel.init({ chief: { id: "chief", name: "총괄" } })).ok, true);
	await w.ok(OWNER, "consultant.hire", { name: "가온" });
	await w.tick();
	const docket = w.dockets().find((entry) => entry.kind === "consult");
	assert.ok(docket, JSON.stringify(w.dockets().map(({ kind }) => kind)));
	const { presets } = (await w.kernel.query.docket(docket.id)).facts;
	assert.equal(presets.length, 13);
	assert.deepEqual(presets[0], { id: "common", name: "공통", for: "모든 페르소나", skills: ["owner-report", "owner-ask", "evidence-first", "privacy-guard", "cost-guard"] });
	assert.ok(presets.every((entry) => Object.keys(entry).join() === "id,name,for,skills"), JSON.stringify(presets));
});

test("a plan's head and roles take a preset; an unknown one is refused and an absent one stays absent", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const plan = {
		v: 1, summary: "서비스 팀",
		teams: [{
			id: "svc", name: "서비스", budget: 100, finalGoals: ["서비스가 끊기지 않는다"],
			head: { id: "svc-head", name: "누리", preset: "head" },
			roles: [
				{ id: "svc-run", name: "새봄", job: "서비스 점검", budget: 25, preset: "service-ops" },
				{ id: "svc-misc", name: "단비", job: "대기 정리", budget: 25 },
			],
			goals: [{ id: "q1", period: "quarter", title: "공백 없음", weight: 5, parent: null, target: null, due: null }],
		}],
	};
	const options = { registry: w.registry(), policy: DEFAULT_POLICY, home: w.home, catalog: app, exists: () => false };
	assert.deepEqual(validatePlan(plan, options), []);
	const normal = normalizePlan(plan, { seeds: DEFAULT_POLICY.budget.seeds });
	assert.equal(Object.hasOwn(normal.teams[0].roles[1], "preset"), false);
	const bare = structuredClone(plan);
	delete bare.teams[0].head.preset;
	assert.equal(Object.hasOwn(normalizePlan(bare, { seeds: DEFAULT_POLICY.budget.seeds }).teams[0].head, "preset"), false);
	assert.equal(normal.teams[0].roles[0].preset, "service-ops");
	// The plan's text names the preset each person starts with, the kind's when the plan gives none.
	assert.deepEqual(planLines(normal).filter((line) => line.includes("프리셋")), ["서비스 · 리더 누리 · 프리셋 head · 주 $100", "  새봄: 서비스 점검 · 프리셋 service-ops", "  단비: 대기 정리 · 프리셋 common"]);
	const none = structuredClone(plan);
	delete none.teams[0].head.preset;
	delete none.teams[0].roles[0].preset;
	assert.deepEqual(planLines(normalizePlan(none, { seeds: DEFAULT_POLICY.budget.seeds })).filter((line) => line.includes("프리셋")), ["서비스 · 리더 누리 · 프리셋 head · 주 $100", "  새봄: 서비스 점검 · 프리셋 common", "  단비: 대기 정리 · 프리셋 common"]);
	const changes = planChanges(normal, { ...options, at: 0, cli: "inbox" });
	const [, written] = [...changes.writes].find(([key]) => key === "registry.json");
	const skillsOf = (id) => written.json.personas.find((entry) => entry.id === id).skills;
	assert.deepEqual(skillsOf("svc-head"), preset("head"));
	assert.deepEqual(skillsOf("svc-run"), preset("service-ops"));
	assert.deepEqual(skillsOf("svc-misc"), preset("common"));
	const wrong = structuredClone(plan);
	wrong.teams[0].roles[0].preset = "nope";
	assert.deepEqual(validatePlan(wrong, options), [{ code: "bad_preset", path: "teams[0].roles[0]" }]);
	wrong.teams[0].roles[0].preset = 3;
	assert.deepEqual(validatePlan(wrong, options).map(({ code }) => code), ["bad_plan"]);
});

test("a new team can't take the owner's skill folder, and a team an older version made keeps it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	assert.equal((await w.exec(OWNER, "team.add", { id: HOME_SKILLS, name: "스킬 팀", head: { name: "여름" } })).code, "reserved_id");
	assert.equal(fs.existsSync(path.join(w.home, HOME_SKILLS)), false);
	const plan = {
		v: 1, summary: "스킬 팀",
		teams: [{ id: HOME_SKILLS, name: "스킬 팀", budget: 100, head: { id: "sk-head", name: "가을" }, roles: [],
			goals: [{ id: "q1", period: "quarter", title: "시작", weight: 3, parent: null, target: null, due: null }] }],
	};
	const options = { registry: w.registry(), policy: DEFAULT_POLICY, home: w.home, catalog: app, exists: () => false };
	assert.deepEqual(validatePlan(plan, options).map(({ code }) => code), ["reserved_id"]);
	const fresh = world();
	t.after(fresh.cleanup);
	const made = await fresh.kernel.init({ chief: { id: "chief", name: "총괄" }, orgs: [{ id: HOME_SKILLS, name: "스킬 팀", head: { id: "sk-head", name: "겨울" } }] });
	assert.equal(made.code, "reserved_id");
	// A registry an older version wrote with a team of that id still validates.
	const old = structuredClone(w.registry());
	const headHome = personaHome(w.home, HOME_SKILLS, "sk-head", "head");
	old.orgs.push({ id: HOME_SKILLS, name: "스킬 팀", headId: "sk-head", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null });
	old.personas.push({ ...old.personas.find(({ kind }) => kind === "head"), id: "sk-head", org: HOME_SKILLS, name: "가을", home: headHome, memoryId: memoryIdFor(headHome) });
	assert.deepEqual(createRegistry({ home: w.home, seeds: DEFAULT_POLICY.budget.seeds }).validate(old), []);
});

test("a launch spec turns each skill folder into --skill before the message", () => {
	const deps = { env: { PATH: "C:\\bin;" }, exists: (p) => p === "C:\\bin\\omo.exe", isDir: () => true };
	const spec = { runtime: "headless", cwd: "C:\\org\\team\\dev", sessionId: "01a251cf-27c2-7026-ba08-666d36ea5b73", resume: false, model: null, thinking: "high", name: "개발자", message: "org-order w-261207-abc123" };
	const planned = planOrgLaunch({ ...spec, skills: ["C:\\skills\\a", "C:\\skills\\b"] }, deps);
	assert.deepEqual(planned.args.slice(-5), ["--skill", "C:\\skills\\a", "--skill", "C:\\skills\\b", "org-order w-261207-abc123"]);
	assert.equal(planOrgLaunch(spec, deps).args.includes("--skill"), false);
	assert.deepEqual(planOrgLaunch({ ...spec, skills: ["relative\\a"] }, deps), { error: "bad_skill" });
	assert.deepEqual(planOrgLaunch({ ...spec, skills: ["C:\\skills\\a"] }, { ...deps, isDir: (p) => p !== "C:\\skills\\a" }), { error: "bad_skill" });
	const shim = { ...deps, exists: (p) => p === "C:\\bin\\omo.cmd" };
	assert.deepEqual(planOrgLaunch({ ...spec, skills: ["C:\\skills (old)\\a"] }, shim), { error: "bad_skill" });
});

function cli(answers) {
	const calls = [];
	const lines = [];
	const call = async (method, route, body) => {
		calls.push({ method, route, body });
		return answers(method, route, body);
	};
	const run = (argv, { session = null } = {}) => runOrg(argv, {
		call, out: (line) => lines.push(line), err: (line) => lines.push(`err ${line}`), env: {}, cwd: ".", readFile: async () => "",
		uuid: () => "u1", sessionOf: () => ({ id: session }),
	});
	return { calls, lines, run };
}

test("org skill list, presets, add, remove and preset reach the catalog route and persona.skills", async () => {
	const catalog = {
		skills: [{ name: "owner-report", description: "보고", source: "app", presets: ["common"] }, { name: "mine", description: "내 것", source: "home", presets: [] }],
		presets: [{ id: "common", name: "공통", for: "모두", source: "app", skills: ["owner-report"] }],
		problems: [],
		mine: ["owner-report"],
	};
	const c = cli((method, route, body) => (method === "GET" ? { status: 200, json: catalog }
		: { status: 200, json: { ok: true, result: body.args.preset === "common" ? { personaId: "dev", skills: ["owner-report"], unchanged: true } : { personaId: "dev", skills: ["owner-report", "mine"] } } }));
	assert.equal(await c.run(["skill", "list"], { session: "s-1" }), 0);
	assert.deepEqual(c.lines.splice(0), ["*\towner-report\tapp\tcommon\t보고", "-\tmine\thome\t-\t내 것"]);
	assert.equal(c.calls.at(-1).route, "/api/org/skills?session=s-1");
	await c.run(["skill", "list", "--persona", "dev", "--owner"]);
	assert.equal(c.calls.at(-1).route, "/api/org/skills?persona=dev");
	await c.run(["skill", "presets"]);
	assert.deepEqual(c.lines.splice(0).at(-1), "common\t공통\tapp\towner-report");
	assert.equal(await c.run(["skill", "add", "mine"], { session: "s-1" }), 0);
	assert.deepEqual(c.calls.at(-1).body, { commandId: "u1", verb: "persona.skills", args: { add: "mine" }, sessionId: "s-1" });
	assert.deepEqual(c.lines.splice(0), ["ok dev 2"]);
	await c.run(["skill", "remove", "mine", "--persona", "dev", "--owner"]);
	assert.deepEqual(c.calls.at(-1).body.args, { personaId: "dev", remove: "mine" });
	await c.run(["skill", "preset", "common", "--persona", "dev", "--owner"]);
	assert.deepEqual(c.lines.splice(0).at(-1), "ok dev unchanged");
	await c.run(["hire", "--org", "team", "--name", "미래", "--job", "개발", "--preset", "dev", "--owner"]);
	assert.equal(c.calls.at(-1).body.args.preset, "dev");
});
