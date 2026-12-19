import { seedPersona } from "./helpers/org-persona.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { surveyFixture } from "./helpers/org-observe.mjs";
import { OWNER, PLAN, REPORT, setup as setupKernel } from "./helpers/org-world.mjs";
import * as client from "../src/client.mjs";
import { runOrg } from "../src/org/cli.mjs";
import { planStartup } from "../src/org/startup.mjs";
import { createServer } from "../src/server.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "inbox.mjs");
const START = Date.UTC(2026, 11, 7, 1, 0);
const MIN = 60000;
const INIT = ["init", "--chief", "chief:총괄", "--org", "vlay:브이레이:vlay-head:조직장"];
const seedDev = (ctx, patch) => seedPersona(ctx.orgDir, { id: "dev", org: "vlay", name: "개발자", role: "developer", mission: "코드를 고칩니다", owns: ["code", "docs"], ...patch });
const PLAIN = { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true };
const LEARN = {
	preferences: [{ text: "짧은 보고", evidence: ["세션 3건"] }],
	corrections: [{ text: "아침 회의 없음", evidence: ["세션 1건"] }],
};
const PLACE = { week: "2026-12-14", placements: [{ org: "product", goalId: "w1", start: "2026-12-15T05:00:00Z", end: "2026-12-15T05:30:00Z" }] };

function fakeTimers(clock) {
	const timers = new Map();
	const waiters = [];
	let next = 1;
	return {
		timers,
		setTimer(fn, ms) {
			const id = next++;
			timers.set(id, { fn, at: clock.at + ms });
			for (const wake of waiters.splice(0)) wake();
			return id;
		},
		clearTimer(id) {
			timers.delete(id);
		},
		armed: () => new Promise((resolve) => waiters.push(resolve)),
	};
}

async function setup(t, { orgHome, at = START } = {}) {
	const tmp = makeTmpHome("org-cli-");
	const home = path.join(tmp.home, "inbox");
	const webDir = path.join(tmp.home, "web");
	const orgDir = orgHome ?? path.join(tmp.home, "org");
	const modelSink = path.join(tmp.home, "model");
	const launchSink = path.join(tmp.home, "launches.jsonl");
	fs.mkdirSync(webDir, { recursive: true });
	fs.mkdirSync(modelSink, { recursive: true });
	const clock = { at };
	const timers = fakeTimers(clock);
	const server = createServer({
		home,
		webDir,
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [], owner: null, orgLaunch: { mode: "headless" } },
		now: () => new Date(clock.at),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		env: {
			OMO_ORG_HOME: orgDir,
			INBOX_ORG_LAUNCH_SINK: launchSink,
			INBOX_ORG_MODEL_SINK: modelSink,
			INBOX_ORG_MEMORY_ROOT: path.join(tmp.home, "memory"),
			OMO_CODING_AGENT_DIR: path.join(tmp.home, "agent"),
		},
		fetchImpl: async () => new Response("", { status: 503 }),
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	const ctx = { tmp, home, orgDir, clock, timers, server, base: `http://127.0.0.1:${port}`, n: 0 };
	ctx.launches = () =>
		fs.existsSync(launchSink) ? fs.readFileSync(launchSink, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	return ctx;
}

async function org(ctx, argv, { session } = {}) {
	const lines = [];
	const errors = [];
	const code = await runOrg(argv, {
		call: (method, route, body) => client.api(method, route, body, { INBOX_URL: ctx.base }),
		out: (line) => lines.push(line),
		err: (line) => errors.push(line),
		env: { OMO_ORG_HOME: ctx.orgDir },
		cwd: ctx.tmp.home,
		readFile: (file) => fs.readFileSync(file, "utf8"),
		uuid: () => crypto.randomUUID(),
		sessionOf: () => ({ id: session ?? null }),
	});
	return { code, out: lines.join("\n"), err: errors.join("\n") };
}

/** The real `inbox` entry point, with only the session variables the case names. */
async function bin(ctx, args, sessionEnv = {}) {
	const env = { ...process.env, INBOX_NO_ENSURE: "1", INBOX_URL: ctx.base, OMO_INBOX_HOME: ctx.home, OMO_ORG_HOME: ctx.orgDir };
	delete env.INBOX_SESSION;
	delete env.PI_SESSION_ID;
	const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...sessionEnv }, windowsHide: true });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		stderr += chunk;
	});
	const [code] = await once(child, "close");
	return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function good(ctx, argv, options) {
	const result = await org(ctx, argv, options);
	assert.equal(result.code, 0, `${argv.join(" ")}: ${result.err}`);
	return result.out;
}

async function refused(ctx, argv, code, options) {
	const result = await org(ctx, argv, options);
	assert.deepEqual([result.code, result.err], [1, code], argv.join(" "));
}

const read = async (ctx, route) => (await client.api("GET", route, null, { INBOX_URL: ctx.base })).json;

/** A verb the CLI does not offer (drafting by voice, a head's or a role's proposal) goes to the route itself. */
async function post(ctx, verb, args, sessionId, confirm) {
	const { json } = await client.api("POST", "/api/org/cmd", { commandId: `t${++ctx.n}`, verb, args, sessionId, confirm }, { INBOX_URL: ctx.base });
	assert.equal(json.ok, true, `${verb}: ${json.code}`);
	return json.result;
}

function file(ctx, name, value) {
	fs.writeFileSync(path.join(ctx.tmp.home, name), JSON.stringify(value));
	return name;
}

const pendingTick = (ctx) => ctx.server.scheduler.pending().find((entry) => entry.key === "org:tick");

async function tick(ctx) {
	const entry = pendingTick(ctx);
	assert.ok(entry, "an org:tick is armed");
	for (const [id, timer] of [...ctx.timers.timers].reverse()) {
		if (timer.at !== entry.atMs) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
		if (!pendingTick(ctx)) break;
	}
	while (!pendingTick(ctx)) await ctx.timers.armed();
}

async function tickUntilLaunch(ctx, prefix) {
	const found = () => ctx.launches().findLast((line) => line.message.startsWith(prefix));
	for (let i = 0; i < 4 && !found(); i += 1) {
		ctx.clock.at += MIN;
		await tick(ctx);
	}
	assert.ok(found(), `a ${prefix} launch`);
	return { sessionId: found().sessionId, id: found().message.slice(prefix.length) };
}

/** Every persona's memory exists, so the planner sends no onboard dockets. */
function remember(ctx) {
	const { personas } = JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "registry.json"), "utf8"));
	for (const persona of personas) fs.mkdirSync(path.join(ctx.tmp.home, "memory", "agents", persona.memoryId, "repo"), { recursive: true });
}

async function order(ctx, doneWhen = ["오타 없음"]) {
	const { draft } = await post(ctx, "work.draft", { to: "개발자", title: "README 고치기", body: "오타를 고쳐 주세요", doneWhen, via: "voice" });
	const { json: { token } } = await client.api("POST", "/api/org/confirm", { subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" }, { INBOX_URL: ctx.base });
	return (await post(ctx, "work.confirm", { draftId: draft.id }, undefined, token)).workId;
}

function addSession(ctx, sessionId, personaId, workId) {
	fs.appendFileSync(path.join(ctx.orgDir, "sessions.jsonl"), `${JSON.stringify({ at: ctx.clock.at, sessionId, personaId, workId })}\n`);
}

test("org init and status list the organization; doctor reports its first run pending", async (t) => {
	const ctx = await setup(t);
	await refused(ctx, ["status"], "no_org");
	assert.equal(await good(ctx, INIT), `ok ${ctx.orgDir}`);
	const state = JSON.parse(await good(ctx, ["status", "--json"]));
	assert.deepEqual(state.orgs.map((entry) => [entry.id, entry.headId]), [["vlay", "vlay-head"]]);
	assert.deepEqual(state.personas.map((persona) => [persona.id, persona.kind]), [["chief", "chief"], ["vlay-head", "head"]]);

	seedDev(ctx);
	const rows = (await good(ctx, ["status"])).split("\n").map((line) => line.split("\t")[0]);
	assert.deepEqual(rows, ["vlay", "chief", "vlay-head", "dev"]);
	const doctor = JSON.parse(await good(ctx, ["doctor", "--json"]));
	assert.equal(doctor.ok, true, doctor.lines.join("\n"));
	assert.ok(doctor.lines.includes("ok memory dev: first run pending"), doctor.lines.join("\n"));
	for (const line of ["ok registry", "ok agents dev", "ok git", "ok policy"]) assert.ok(doctor.lines.includes(line), line);

	fs.writeFileSync(path.join(ctx.orgDir, "vlay", "dev", "AGENTS.md"), "# no marker\n");
	const broken = await org(ctx, ["doctor"]);
	assert.equal(broken.code, 1);
	assert.ok(broken.out.split("\n").includes("fail agents dev"), broken.out);
});

test("org skill lists the catalog, a persona and the owner change skills, and doctor checks them", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	seedDev(ctx);
	const presets = (await good(ctx, ["skill", "presets"])).split("\n").map((line) => line.split("\t"));
	const common = presets.find(([id]) => id === "common")[3].split(",");
	assert.ok(presets.some(([id]) => id === "dev"), presets.join("\n"));
	// The list runs in catalog order (by name); a preset keeps its own order.
	const marked = (out) => out.split("\n").filter((line) => line.startsWith("*\t")).map((line) => line.split("\t")[1]).sort();
	assert.deepEqual(marked(await good(ctx, ["skill", "list", "--persona", "dev"])), [...common].sort());

	addSession(ctx, "s-dev", "dev", null);
	assert.deepEqual(marked(await good(ctx, ["skill", "list"], { session: "s-dev" })), [...common].sort());
	assert.equal(await good(ctx, ["skill", "add", "worktree-flow"], { session: "s-dev" }), `ok dev ${common.length + 1}`);
	assert.equal(await good(ctx, ["skill", "add", "worktree-flow", "--persona", "dev"]), "ok dev unchanged");
	await refused(ctx, ["skill", "add", "nope", "--persona", "dev"], "bad_skill");
	await refused(ctx, ["skill", "preset", "nope", "--persona", "dev"], "bad_preset");
	await refused(ctx, ["skill", "add", "worktree-flow", "--persona", "chief"], "forbidden", { session: "s-dev" });
	const state = JSON.parse(await good(ctx, ["status", "--json"]));
	assert.deepEqual(state.personas.find(({ id }) => id === "dev").skills, [...common, "worktree-flow"]);
	const view = await read(ctx, "/api/org/skills?persona=dev");
	assert.deepEqual(view.mine, [...common, "worktree-flow"]);
	assert.deepEqual(view.problems, []);
	assert.deepEqual(JSON.parse(await good(ctx, ["skill", "list", "--persona", "dev", "--json"])).mine, [...common, "worktree-flow"]);
	assert.deepEqual(JSON.parse(await good(ctx, ["skill", "presets", "--json"])).find(({ id }) => id === "common").skills, common);

	const doctor = JSON.parse(await good(ctx, ["doctor", "--json"]));
	for (const line of ["ok skills", ...state.personas.map(({ id }) => `ok skills ${id}`)]) assert.ok(doctor.lines.includes(line), doctor.lines.join("\n"));
	const own = path.join(ctx.orgDir, "skills", "house-rules");
	fs.mkdirSync(own, { recursive: true });
	fs.writeFileSync(path.join(own, "SKILL.md"), "---\nname: house-rules\ndescription: 우리 규칙\n---\n# 우리 규칙\n");
	assert.equal(await good(ctx, ["skill", "add", "house-rules", "--persona", "dev"]), `ok dev ${common.length + 2}`);
	fs.rmSync(own, { recursive: true });
	const broken = await org(ctx, ["doctor"]);
	assert.equal(broken.code, 1);
	assert.ok(broken.out.split("\n").includes("fail skills dev: missing house-rules"), broken.out);

	// The route shows where a problem is in the catalog, never a folder of this machine.
	fs.writeFileSync(path.join(ctx.orgDir, "skills.json"), JSON.stringify({ v: 1, paths: ["gone"] }));
	const shown = await read(ctx, "/api/org/skills");
	assert.deepEqual(shown.problems, [{ code: "missing_path", path: "skills.json paths[0]" }]);
	const text = JSON.stringify(shown);
	for (const folder of [ctx.orgDir, ctx.tmp.home]) {
		assert.equal(text.includes(JSON.stringify(folder).slice(1, -1)) || text.includes(folder.replaceAll("\\", "/")), false, folder);
	}
});

test("an order runs through the CLI under the sessions the organization launched", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	seedDev(ctx);
	remember(ctx);
	const workId = await order(ctx);

	const route = await tickUntilLaunch(ctx, "org-docket ");
	const docket = JSON.parse(await good(ctx, ["docket", "show", route.id, "--json"], { session: route.sessionId }));
	assert.equal(docket.id, route.id);
	assert.ok(Object.keys(docket.facts).length > 0);
	await refused(ctx, ["docket", "show", route.id, "--json"], "forbidden", { session: "another-session" });
	assert.equal(await good(ctx, ["assign", workId, "--to", "dev"], { session: route.sessionId }), `ok ${workId} assigned`);
	assert.equal(await good(ctx, ["docket", "done", route.id, "--note", "배정"], { session: route.sessionId }), "ok");
	assert.equal((await read(ctx, `/api/org/dockets/${route.id}`)).result, "배정");

	const { sessionId } = await tickUntilLaunch(ctx, "org-order ");
	await refused(ctx, ["order", "ack", workId], "unknown_actor", { session: "nobody" });
	assert.equal((await read(ctx, `/api/org/work/${workId}`)).state, "assigned");
	const ack = await bin(ctx, ["org", "order", "ack", workId], { INBOX_SESSION: sessionId });
	assert.deepEqual([ack.code, ack.stdout, ack.stderr], [0, "ok", ""]);
	const acked = (await read(ctx, `/api/org/work/${workId}`)).events.find((event) => event.type === "acked");
	assert.equal(acked.by, "dev");
	assert.equal(JSON.parse(await good(ctx, ["order", "show", workId], { session: sessionId })).id, workId);
	await refused(ctx, ["order", "show", workId], "forbidden", { session: "nobody" });
	assert.equal(JSON.parse(await good(ctx, ["order", "show", workId, "--owner"], { session: "nobody" })).id, workId);

	const next = new Date(ctx.clock.at + 60 * MIN).toISOString();
	assert.equal(await good(ctx, ["order", "progress", workId, "--text", "빌드 중", "--next-check", next], { session: sessionId }), `ok ${workId} active`);
	assert.equal((await read(ctx, `/api/org/work/${workId}`)).nextCheck, ctx.clock.at + 60 * MIN);
	const report = { summary: "고침", evidence: [], doneWhen: [{ criterion: "오타 없음", met: true, evidence: "diff" }], asks: [] };
	await refused(ctx, ["order", "report", workId, "--file", file(ctx, "silent.json", report)], "bad_report", { session: sessionId });
	const full = file(ctx, "report.json", { ...report, speakable: "오타를 고쳤습니다." });
	assert.equal(await good(ctx, ["order", "report", workId, "--file", full], { session: sessionId }), `ok ${workId} check`);

	addSession(ctx, "sid-head", "vlay-head", workId);
	assert.equal(await good(ctx, ["check", workId, "--rework", "근거 부족"], { session: "sid-head" }), `ok ${workId} assigned`);
	await refused(ctx, ["pause"], "unknown_actor", { session: "nobody" });
	assert.equal(await good(ctx, ["pause", "--owner"], { session: "nobody" }), "ok paused");
	assert.equal(await good(ctx, ["resume"]), "ok running");
});

test("the head's, the chief's and a role's verbs reach their commands", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	seedDev(ctx);
	const workId = await order(ctx, ["a", "b"]);
	await tick(ctx);
	for (const [sessionId, personaId] of [["sid-head", "vlay-head"], ["sid-chief", "chief"], ["sid-dev", "dev"]]) addSession(ctx, sessionId, personaId, workId);
	const head = { session: "sid-head" };
	const dev = { session: "sid-dev" };
	const chief = { session: "sid-chief" };

	await good(ctx, ["assign", workId, "--to", "dev"], head);
	await good(ctx, ["order", "ack", workId], dev);
	assert.equal(await good(ctx, ["order", "coord", workId, "--need", "디자인", "--reason", "내 일이 아님"], dev), `ok ${workId} coord`);
	const children = file(ctx, "children.json", [{ title: "하나", covers: ["a"], doneWhen: ["a"] }, { title: "둘", covers: ["b"], doneWhen: ["b"] }]);
	assert.equal(await good(ctx, ["split", workId, "--file", children], head), `ok ${workId} hold`);
	assert.equal(await good(ctx, ["demand", workId, "--to", "vlay-head", "--defect", "late", "--want", "오늘"], chief), "ok");

	const ask = { family: "ask", org: "vlay", workId, question: "어느 쪽?", text: "어느 쪽?", speakable: "어느 쪽으로 할까요?", options: [{ value: "finish", label: "A", rec: true, args: { workId } }, { value: "continue", label: "B", args: { workId } }], effect: PLAIN };
	const { proposalId } = await post(ctx, "proposal.open", ask, "sid-dev");
	const revision = file(ctx, "revision.json", { text: "짧게", speakable: "짧게 묻습니다." });
	assert.equal(await good(ctx, ["propose-revise", proposalId, "--form", "short", "--file", revision], head), `ok ${proposalId} 2`);
	assert.equal(await good(ctx, ["decide", proposalId, "--to-owner"], chief), "ok");
	const proposal = () => read(ctx, "/api/org/proposals").then((body) => body.items.find((entry) => entry.id === proposalId));
	assert.equal((await proposal()).asked, "owner");
	await refused(ctx, ["decide", proposalId, "--choice", "finish", "--reason", "권장"], "forbidden", chief);
	assert.equal(await good(ctx, ["signal", proposalId, "busy"]), "ok");
	assert.deepEqual((await proposal()).silence.signals.map((signal) => signal.kind), ["busy"]);

	const goal = file(ctx, "goal.json", { id: "g1", period: "week", title: "출시", weight: 3 });
	assert.match(await good(ctx, ["goal", "set", "--org", "vlay", "--file", goal], head), /^ok p-/);
	await refused(ctx, ["open", workId], "bad_state");
});

test("the owner's verbs reach their commands and routes", async (t) => {
	const ctx = await setup(t);
	await good(ctx, [...INIT, "--thinking", "xhigh", "--paused"]);
	const state = () => read(ctx, "/api/org/state");
	const persona = async (id) => (await state()).personas.find((entry) => entry.id === id);
	assert.deepEqual([(await state()).paused, (await persona("chief")).thinking], [true, "xhigh"]);
	seedDev(ctx, { notOwns: ["billing"], runtime: "tab" });
	assert.deepEqual([(await persona("dev")).owns, (await persona("dev")).notOwns, (await persona("dev")).runtime], [["code", "docs"], ["billing"], "tab"]);

	assert.equal(await good(ctx, ["rename", "dev", "새 이름"]), "ok dev");
	assert.match(await good(ctx, ["update", "dev", "--file", file(ctx, "patch.json", { mission: "문서" })]), /^ok dev \d+$/);
	assert.equal(await good(ctx, ["budget", "set", "dev", "3"]), "ok");
	assert.deepEqual([(await persona("dev")).name, (await persona("dev")).mission, (await persona("dev")).budget.usd], ["새 이름", "문서", 3]);

	for (const verb of ["retire", "merge", "handover", "succession"]) {
		const result = await org(ctx, [verb]);
		assert.equal(result.code, 2);
		assert.ok(result.err.includes(`unknown verb ${verb}`));
	}

	const goal = file(ctx, "goal.json", { id: "g1", period: "week", title: "출시", weight: 3 });
	const goals = () => JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "vlay", "goals.json"), "utf8")).map((entry) => entry.id);
	await good(ctx, ["goal", "set", "--org", "vlay", "--file", goal]);
	assert.deepEqual(goals(), ["g1"]);
	await good(ctx, ["goal", "rm", "--org", "vlay", "g1"]);
	assert.deepEqual(goals(), []);

	const slot = file(ctx, "slot.json", { id: "c1", org: "vlay", title: "회의", start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z" });
	await good(ctx, ["calendar", "put", "--file", slot]);
	assert.deepEqual((await read(ctx, "/api/org/calendar")).items.map((entry) => entry.id), ["c1"]);
	assert.ok(JSON.parse(await good(ctx, ["export", "--org", "vlay"])).busy);
	await good(ctx, ["calendar", "rm", "c1"]);
	assert.deepEqual((await read(ctx, "/api/org/calendar")).items, []);

	assert.equal(await good(ctx, ["add-remote", "--id", "company", "--name", "회사", "--base", "https://pc2.invalid"]), "ok company");
	await refused(ctx, ["calendar", "sync", "--org", "company"], "fetch_failed");
	assert.ok((await good(ctx, ["metrics"])).split("\n").some((line) => line.startsWith("correction_ratio\t")));
	assert.equal(await good(ctx, ["improve", "show"]), "none");
	assert.equal(await good(ctx, ["improve", "run"]), "ok hold");
	await refused(ctx, ["improve", "rollback"], "bad_cycle");
});

test("improve run prints hold, started and running; show and rollback use the completed cycle", async (t) => {
	const hit = Promise.withResolvers();
	const release = Promise.withResolvers();
	const w = await setupKernel({ model: { async complete({ purpose }) {
		if (purpose === "gather") return { ok: true, text: "observations" };
		hit.resolve();
		await release.promise;
		return { ok: true, text: JSON.stringify({ target: "policy.nudge.minGapMin", change: 60, metric: "blocked_on_owner_ms", expect: "down", guardrails: [], rationale: "gap" }) };
	} } });
	t.after(w.cleanup);
	async function improve(action) {
		const lines = [];
		const code = await runOrg(["improve", action], {
			sessionOf: () => ({}), uuid: () => crypto.randomUUID(), out: (line) => lines.push(line), err: assert.fail,
			call: async (method, route, body) => ({ status: 200, json: method === "GET"
				? { items: w.kernel.query.cycles() } : await w.kernel.execute({ ...body, actor: OWNER }) }),
		});
		assert.equal(code, 0);
		return lines.join("\n");
	}
	assert.equal(await improve("run"), "ok hold");
	await w.ok(OWNER, "policy.set", { key: "improve.minEvents", value: 1, tap: true });
	w.clock += MIN;
	const started = improve("run");
	await hit.promise;
	assert.equal(w.commandLines().filter((line) => line.verb === "improve.run" && line.result).length, 2);
	assert.equal(await started, "ok started");
	assert.equal(await improve("run"), "ok running");
	assert.equal(await improve("show"), "none");
	release.resolve();
	await w.kernel.waitForImprovement();
	assert.equal(JSON.parse(await improve("show")).after, 60);
	assert.equal(await improve("rollback"), "ok 1");
	assert.equal(JSON.parse(await improve("show")).result, "rolled_back");
});

test("a usage error exits 2 with the usage and sends nothing", async () => {
	const sent = [];
	const run = async (argv) => {
		const errors = [];
		const code = await runOrg(argv, { call: async (...request) => sent.push(request), out: () => {}, err: (line) => errors.push(line), env: {}, cwd: ".", readFile: () => "not json", uuid: () => "u", sessionOf: () => ({ id: null }) });
		return [code, errors.join("\n").includes("org order show|ack <workId>")];
	};
	for (const argv of [
		[],
		["nope"],
		["order", "nope", "w-1"],
		["status", "extra"],
		["status", "--nope"],
		["hire", "--org", "vlay"],
		["retire", "dev", "--reason", " "],
		["retire", "dev", "--reason", "--owner"],
		["init", "--chief", "chief", "--org", "a:b:c:d"],
		["approve", "fire", "dev"],
		["check", "w-1"],
		["check", "w-1", "--accept", "--rework", "gap"],
		["decide", "p-1", "--choice", "a"],
		["budget", "set", "dev", "much"],
		["order", "progress", "w-1", "--text", "t", "--next-check", "soon"],
		["split", "w-1", "--file", "children.json"],
	]) {
		assert.deepEqual(await run(argv), [2, true], argv.join(" "));
	}
	assert.deepEqual(sent, []);
});

test("terminal structure approval and rejection send no commands", async () => {
	for (const command of ["approve", "reject"]) {
		const errors = [];
		const code = await runOrg([command, "hire", "designer"], { call: assert.fail, out: assert.fail, err: (line) => errors.push(line), env: {}, cwd: ".", uuid: () => "u", sessionOf: () => ({ id: null }) });
		assert.equal(code, 2);
		assert.match(errors.join("\n"), /usage:/);
	}
});

test("status shows what every organization and persona used of its cap, and the level", async () => {
	const state = {
		exists: true,
		paused: false,
		orgs: [{ id: "vlay", remote: null, budget: { usd: 25 }, usedUsd: 1.25, budgetLevel: "ok" }],
		personas: [{ id: "dev", state: "active", budget: { usd: 5 }, usedUsd: 4.5, budgetLevel: "warn" }],
	};
	const items = [{ org: "vlay", assignee: "dev", state: "active" }, { org: "vlay", assignee: "dev", state: "done" }];
	const run = async (argv) => {
		const lines = [];
		const call = async (method, route) => ({ status: 200, json: route === "/api/org/state" ? state : { items } });
		const code = await runOrg(argv, { call, out: (line) => lines.push(line), err: (line) => lines.push(line), env: {}, cwd: ".", readFile: () => "", uuid: () => "u", sessionOf: () => ({ id: null }) });
		return [code, lines];
	};
	assert.deepEqual(await run(["status"]), [0, ["vlay\trunning\topen 1\t1.25/25.00 USD ok", "dev\tactive\topen 1\t4.50/5.00 USD warn"]]);
	assert.deepEqual(await run(["status", "--json"]), [0, [JSON.stringify(state)]]);
});

test("the inbox CLI dispatches `org` and lists it in its usage", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	const status = await bin(ctx, ["org", "status", "--json"]);
	assert.equal(status.code, 0, status.stderr);
	assert.deepEqual(JSON.parse(status.stdout).orgs.map((entry) => entry.id), ["vlay"]);
	const unknown = await bin(ctx, ["org", "nope"]);
	assert.equal(unknown.code, 2);
	assert.ok(unknown.stderr.includes("org order show|ack <workId>"));
	assert.ok((await bin(ctx, ["help"])).stderr.includes("org order show|ack <workId>"));
});

test("`org` resolves its session as the CLI does: --session, then INBOX_SESSION, then PI_SESSION_ID", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	addSession(ctx, "sid-head", "vlay-head", "w-000000-abcdef");
	const pause = async (args, sessionEnv) => {
		const result = await bin(ctx, ["org", "pause", ...args], sessionEnv);
		return [result.code, result.stderr || result.stdout];
	};
	// A mapped session is the head, who may not pause; an unmapped one is nobody.
	assert.deepEqual(await pause([], { PI_SESSION_ID: "nobody" }), [1, "unknown_actor"]);
	assert.deepEqual(await pause([], { INBOX_SESSION: "sid-head", PI_SESSION_ID: "nobody" }), [1, "forbidden"]);
	assert.deepEqual(await pause(["--session", "sid-head"], { INBOX_SESSION: "nobody" }), [1, "forbidden"]);
	assert.deepEqual(await pause(["--owner"], { INBOX_SESSION: "nobody" }), [0, "ok paused"]);
});

async function runMapped(argv, { call = assert.fail, env = {}, readFile = assert.fail, fetchImpl, runImpl } = {}) {
	const lines = [];
	const errors = [];
	const code = await runOrg(argv, { call, env, readFile, cwd: ".", uuid: () => "u", sessionOf: () => ({ id: null }), fetchImpl, runImpl,
		out: (line) => lines.push(line), err: (line) => errors.push(line) });
	return { code, lines, errors };
}

for (const [argv, verb, args, result, line, input] of [
	[["init", "--chief", "chief:총괄"], "registry.init", { chief: { id: "chief", name: "총괄" }, orgs: [] }, { home: "org-home" }, "ok org-home"],
	[["survey", "report", "--file", "report.json"], "survey.report", { report: REPORT }, { surveyId: "s-1" }, "ok s-1", REPORT],
	[["consultant", "hire", "--name", "윤", "--mission", "계획"], "consultant.hire", { name: "윤", mission: "계획" }, { personaId: "c-1" }, "ok c-1"],
	[["plan", "propose", "--file", "plan.json"], "plan.propose", { plan: PLAN }, { proposalId: "p-1", revision: 2 }, "ok p-1 2", PLAN],
	[["team", "add", "--name", "제품", "--head", "윤", "--id", "product", "--budget", "45.5"], "team.add", { name: "제품", head: { name: "윤" }, id: "product", budget: 45.5 }, { orgId: "product", headId: "h-1" }, "ok product h-1"],
	[["team", "add", "--name", "제품", "--head", "윤"], "team.add", { name: "제품", head: { name: "윤" } }, { orgId: "t-1", headId: "h-1" }, "ok t-1 h-1"],
	[["team", "rename", "product", "개발"], "team.rename", { org: "product", name: "개발" }, { orgId: "product" }, "ok product"],
	[["team", "remove", "product"], "team.remove", { org: "product" }, { orgId: "product", headId: "h-1" }, "ok product"],
	[["startup", "resume"], "startup.resume", {}, { epoch: 2 }, "ok 2"],
	[["fire", "c-1"], "persona.fire", { personaId: "c-1" }, { personaId: "c-1" }, "ok c-1"],
	[["owner", "learn", "--file", "items.json"], "owner.learn", LEARN, { changed: true, added: 2, skipped: [] }, "ok 2 added", LEARN],
	[["owner", "learn", "--file", "pref.json"], "owner.learn", { preferences: LEARN.preferences }, { changed: false, added: 0, skipped: [] }, "ok unchanged", { preferences: LEARN.preferences }],
	[["owner", "forget", "--list", "corrections", "--text", "짧게"], "owner.forget", { list: "corrections", text: "짧게" }, { removed: true }, "ok"],
	[["week", "place", "--file", "plan.json"], "week.place", PLACE, { week: "2026-12-14", placements: 1, minutes: 30, unplaced: [] }, "ok 2026-12-14 1 placements 30 minutes", { ...PLACE, note: "ignored" }],
]) {
	test(`org ${argv.join(" ")} maps to ${verb} and prints its result`, async () => {
		const sent = [];
		const got = await runMapped(argv, {
			call: async (...request) => {
				sent.push(request);
				return { status: 200, json: { ok: true, result } };
			},
			readFile: input === undefined ? assert.fail : (file) => {
				assert.equal(file, path.resolve(argv.at(-1)));
				return JSON.stringify(input);
			},
		});
		assert.deepEqual(sent, [["POST", "/api/org/cmd", { commandId: "u", verb, args }]]);
		assert.deepEqual(got, { code: 0, lines: [line], errors: [] });
	});
}

const registryOf = (ctx) => JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "registry.json"), "utf8"));

test("org init without teams creates just the chief; status prints startup first", async (t) => {
	const ctx = await setup(t);
	assert.equal(await good(ctx, ["init", "--chief", "chief:총괄"]), `ok ${ctx.orgDir}`);
	const registry = registryOf(ctx);
	assert.equal(registry.personas.length, 1);
	assert.equal(registry.orgs.length, 0);
	const state = JSON.parse(await good(ctx, ["status", "--json"]));
	assert.deepEqual(state.orgs, []);
	assert.deepEqual(state.personas.map(({ id, kind }) => [id, kind]), [["chief", "chief"]]);
	const lines = (await good(ctx, ["status"])).split("\n");
	assert.deepEqual(lines[0].split("\t"), ["startup", "survey", "-", "round 1"]);
	assert.equal(lines[1].split("\t")[0], "chief");
});

test("org team add, rename and remove persist the team, charter and head lifecycle", async (t) => {
	const ctx = await setup(t);
	await good(ctx, ["init", "--chief", "chief:총괄"]);
	const before = registryOf(ctx).orgs.length;
	const [, orgId, headId] = (await good(ctx, ["team", "add", "--name", "제품", "--head", "윤"])).split(" ");
	const added = registryOf(ctx);
	assert.equal(added.orgs.length, before + 1);
	const team = added.orgs.find(({ id }) => id === orgId);
	assert.deepEqual([team.name, team.headId], ["제품", headId]);
	const heads = added.personas.filter((p) => p.org === orgId && p.kind === "head");
	assert.deepEqual(heads.map((p) => [p.id, p.name, p.state]), [[headId, "윤", "active"]]);

	await good(ctx, ["team", "rename", orgId, "개발본부"]);
	assert.equal(registryOf(ctx).orgs.find(({ id }) => id === orgId).name, "개발본부");
	assert.ok(fs.readFileSync(path.join(ctx.orgDir, orgId, "AGENTS.md"), "utf8").includes("개발본부"));

	await good(ctx, ["team", "remove", orgId]);
	const removed = registryOf(ctx);
	assert.equal(removed.orgs.some(({ id }) => id === orgId), false);
	assert.equal(removed.personas.find(({ id }) => id === headId).state, "retired");
});

test("org team remove includes all four busy lists in text and JSON", async () => {
	const lists = { workIds: ["w-1"], sessionIds: ["sid-1"], personaIds: ["role-1"], proposalIds: ["p-1"] };
	const json = { ok: false, code: "busy", ...lists };
	const call = async () => ({ status: 409, json });
	for (const flags of [[], ["--json"]]) {
		const { code, lines, errors } = await runMapped(["team", "remove", "product", ...flags], { call });
		assert.equal(code, 1);
		assert.deepEqual(lines, []);
		assert.match(errors[0], flags.length ? /^\{/ : /^busy \{/);
		assert.deepEqual(JSON.parse(flags.length ? errors[0] : errors[0].slice(5)), flags.length ? json : lists);
	}
});

test("org owner observe writes the summary and never calls the server", async (t) => {
	const tmp = makeTmpHome("org-cli-observe-");
	t.after(tmp.cleanup);
	const env = { OMO_ORG_HOME: path.join(tmp.home, "org"), INBOX_AGENT_DIR: path.join(tmp.home, "agent") };
	const sessionDir = path.join(env.INBOX_AGENT_DIR, "sessions", "fixture");
	const timestamp = new Date().toISOString();
	fs.mkdirSync(sessionDir, { recursive: true });
	fs.writeFileSync(path.join(sessionDir, "s.jsonl"), [
		{ type: "session", cwd: path.join(tmp.home, "project") },
		{ type: "message", timestamp, inputSource: "interactive", message: { role: "user", content: "test request" } },
	].map((row) => `${JSON.stringify(row)}\n`).join(""));
	const summaryPath = path.join(env.OMO_ORG_HOME, "office", "owner", "observe.json");
	const text = await runMapped(["owner", "observe"], { env });
	assert.deepEqual(text, { code: 0, lines: ["ok 1 sessions 1 messages 1 projects 0 sources 0 unavailable"], errors: [] });
	const json = await runMapped(["owner", "observe", "--json"], { env });
	assert.equal(json.code, 0);
	const summary = JSON.parse(json.lines[0]);
	assert.deepEqual(summary, JSON.parse(fs.readFileSync(summaryPath, "utf8")));
	assert.equal(summary.recent.projects[0].name, "project");
});

test("org inquiry answer sends the entire UTF-8 file and distinguishes refusal from a missing file", async (t) => {
	const tmp = makeTmpHome("org-inquiry-cli-");
	t.after(tmp.cleanup);
	const docketId = "k-261207-aaaaaa";
	const text = "금요일에 출시하세요.\n\n검증은 목요일까지입니다.\n";
	const file = path.join(tmp.home, "answer.txt");
	const argv = ["inquiry", "answer", docketId, "--file", file];
	const readFile = fs.promises.readFile;
	const missing = await runMapped(argv, { readFile });
	assert.deepEqual([missing.code, missing.lines], [2, []]);
	assert.match(missing.errors[0], /^usage: --file .*answer\.txt: ENOENT/);

	fs.writeFileSync(file, text);
	const sent = [];
	const call = async (...request) => {
		sent.push(request);
		return { status: 200, json: { ok: true, result: { docketId, state: "done" } } };
	};
	const result = await runMapped(argv, { call, readFile });
	assert.deepEqual(sent, [["POST", "/api/org/cmd", { commandId: "u", verb: "inquiry.answer", args: { docketId, text } }]]);
	assert.deepEqual(result, { code: 0, lines: [`ok ${docketId}`], errors: [] });
	const refuse = async () => ({ status: 400, json: { ok: false, code: "bad_state" } });
	assert.deepEqual(await runMapped(argv, { call: refuse, readFile }), { code: 1, lines: [], errors: ["bad_state"] });
});

test("org inquiry progress sends one line and prints the docket and the line's number", async () => {
	const docketId = "k-261207-aaaaaa";
	const text = "로그 (3개) 확인 중";
	const sent = [];
	const call = async (...request) => {
		sent.push(request);
		return { status: 200, json: { ok: true, result: { docketId, n: 3 } } };
	};
	const result = await runMapped(["inquiry", "progress", docketId, "--text", text], { call });
	assert.deepEqual(sent, [["POST", "/api/org/cmd", { commandId: "u", verb: "inquiry.progress", args: { docketId, text } }]]);
	assert.deepEqual(result, { code: 0, lines: [`ok ${docketId} 3`], errors: [] });
	const missing = await runMapped(["inquiry", "progress", docketId], { call });
	assert.equal(missing.code, 2);
	assert.match(missing.errors[0], /^usage: --text is required/);
});

test("a refused org week place prints the code and the index, and with --json the answer", async () => {
	const json = { ok: false, code: "overlap", message: "placement 2", index: 2 };
	const call = async () => ({ status: 409, json });
	const readFile = () => JSON.stringify(PLACE);
	assert.deepEqual(await runMapped(["week", "place", "--file", "plan.json"], { call, readFile }), { code: 1, lines: [], errors: ["overlap 2"] });
	const raw = await runMapped(["week", "place", "--file", "plan.json", "--json"], { call, readFile });
	assert.equal(raw.code, 1);
	assert.deepEqual(JSON.parse(raw.errors[0]), json);
});

test("a refused org plan propose prints the code and the place in the plan", async () => {
	const json = { ok: false, code: "bad_preset", message: "teams[0].roles[1]: bad_preset", path: "teams[0].roles[1]" };
	const call = async () => ({ status: 409, json });
	const readFile = () => JSON.stringify(PLAN);
	assert.deepEqual(await runMapped(["plan", "propose", "--file", "plan.json"], { call, readFile }), { code: 1, lines: [], errors: ["bad_preset teams[0].roles[1]"] });
});

test("org owner observe counts its sources and never shows a secret, the key, the machine or an argv element", async (t) => {
	const tmp = makeTmpHome("org-cli-sources-");
	t.after(tmp.cleanup);
	const key = "test-key-placeholder";
	const argv = ["C:/fake/remote-exec.exe", "exec", "--on", "pc-under-test", "--"];
	const env = { OMO_ORG_HOME: path.join(tmp.home, "org"), INBOX_AGENT_DIR: path.join(tmp.home, "agent"), SCREENPIPE_API_KEY: key };
	const sources = path.join(env.OMO_ORG_HOME, "office", "owner", "sources.json");
	fs.mkdirSync(path.dirname(sources), { recursive: true });
	fs.writeFileSync(sources, JSON.stringify({ v: 1, sources: [{ kind: "remote", id: "회사", argv }, { kind: "screen-here", id: "화면" }] }));
	const b64 = (text) => Buffer.from(text).toString("base64");
	// A name that holds a path is dropped whole; the plain program name is kept.
	const stdout = ["omo-screen 1", "title:QA-SECRET-TITLE", "url:https://secret.example/x", "cell:2:9:5",
		`app:9:${b64("C:\\QA-SECRET\\Notes.exe")}`, `app:5:${b64("Code.exe")}`, "end"].join("\n");
	const runImpl = async () => ({ code: 0, stdout, timedOut: false });
	const fetchImpl = async (url, init) => {
		assert.equal(init.headers.authorization, `Bearer ${key}`);
		return new Response(JSON.stringify({ error: `QA-SECRET ${url}` }), { status: 403 });
	};
	const got = await runMapped(["owner", "observe"], { env, runImpl, fetchImpl });
	assert.deepEqual(got, { code: 0, lines: ["ok 0 sessions 0 messages 0 projects 2 sources 1 unavailable"], errors: ["owner source 화면: refused"] });
	const json = await runMapped(["owner", "observe", "--json"], { env, runImpl, fetchImpl });
	for (const text of [...got.lines, ...got.errors, ...json.lines, ...json.errors]) {
		for (const secret of ["QA-SECRET", "secret.example", key, "127.0.0.1", ...argv]) assert.ok(!text.includes(secret), secret);
	}
	assert.deepEqual(JSON.parse(json.lines[0]).screens[0].apps, [{ name: "Code.exe", count: 5 }]);
});

test("org survey report rejects a file missing any required section", async (t) => {
	const ctx = await setup(t);
	await post(ctx, "registry.init", { chief: { id: "chief", name: "총괄" } });
	addSession(ctx, "survey-chief", "chief", null);
	for (const key of Object.keys(REPORT)) {
		await t.test(key, async () => {
			const report = { ...REPORT };
			delete report[key];
			await refused(ctx, ["survey", "report", "--file", file(ctx, `${key}.json`, report)], "bad_survey", { session: "survey-chief" });
		});
	}
});

test("org docket show reads survey projects and its seven-by-24 routine", async (t) => {
	const ctx = await setup(t);
	await post(ctx, "registry.init", { chief: { id: "chief", name: "총괄" } });
	remember(ctx);
	const table = Array.from({ length: 7 }, () => Array(24).fill(0));
	const project = { name: "owner-project", sessions: 1, ownerMessages: 1 };
	const observe = path.join(ctx.orgDir, "office", "owner", "observe.json");
	fs.mkdirSync(path.dirname(observe), { recursive: true });
	fs.writeFileSync(observe, JSON.stringify({ at: START, recent: { projects: [project] }, routine: { table } }));
	// Prequeue the survey, so a forced observer doesn't replace the test observation.
	const registry = JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "registry.json"), "utf8"));
	const { dockets: [docket] } = planStartup({ registry, proposals: [], dockets: [], state: null, nowMs: START });
	const dir = path.join(ctx.orgDir, "dockets");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `${docket.id}.json`), JSON.stringify(docket));
	const { id, sessionId } = await tickUntilLaunch(ctx, "org-docket ");
	const { kind, facts } = JSON.parse(await good(ctx, ["docket", "show", id, "--json"], { session: sessionId }));
	assert.equal(kind, "survey");
	assert.deepEqual(facts.recent.projects, [project]);
	assert.deepEqual(facts.routine.table, table);
});

test("org docket show prints the chief survey from three observed session files", async (t) => {
	const { w, survey } = await surveyFixture(t);
	const { sessionId } = w.launches.find(({ message }) => message === `org-docket ${survey.id}`);
	const ctx = await setup(t, { orgHome: w.home, at: w.clock });
	const { code, stdout, stderr } = await bin(ctx, ["org", "docket", "show", survey.id], { INBOX_SESSION: sessionId });
	assert.equal(code, 0, stderr);
	const { id, kind, facts: { recent, routine } } = JSON.parse(stdout);
	assert.equal(id, survey.id);
	assert.equal(kind, "survey");
	assert.equal(recent.projects.reduce((sum, { sessions }) => sum + sessions, 0), 3);
	assert.equal(routine.table.length, 7);
	assert.ok(routine.table.every((row) => row.length === 24));
	// Four owner messages fall inside the fixture's 30-day window; the fifth does not.
	assert.equal(routine.table.flat().reduce((sum, count) => sum + count, 0), 4);
});
