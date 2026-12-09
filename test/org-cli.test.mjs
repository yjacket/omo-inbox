import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import * as client from "../src/client.mjs";
import { runOrg } from "../src/org/cli.mjs";
import { createServer } from "../src/server.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "inbox.mjs");
const START = Date.UTC(2026, 11, 7, 1, 0);
const MIN = 60000;
const INIT = ["init", "--chief", "chief:총괄", "--org", "vlay:브이레이:vlay-head:조직장"];
const hire = (id, name) => ["hire", "--org", "vlay", "--id", id, "--name", name, "--role", "developer", "--mission", "코드를 고칩니다", "--owns", "code,docs"];
const PLAIN = { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true };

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

async function setup(t) {
	const tmp = makeTmpHome("org-cli-");
	const home = path.join(tmp.home, "inbox");
	const webDir = path.join(tmp.home, "web");
	const orgDir = path.join(tmp.home, "org");
	const modelSink = path.join(tmp.home, "model");
	const launchSink = path.join(tmp.home, "launches.jsonl");
	fs.mkdirSync(webDir, { recursive: true });
	fs.mkdirSync(modelSink, { recursive: true });
	const clock = { at: START };
	const timers = fakeTimers(clock);
	const server = createServer({
		home,
		webDir,
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [], owner: null },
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

test("org init and status list the organization; a hire is active and doctor reports its first run pending", async (t) => {
	const ctx = await setup(t);
	await refused(ctx, ["status"], "no_org");
	assert.equal(await good(ctx, INIT), `ok ${ctx.orgDir}`);
	const state = JSON.parse(await good(ctx, ["status", "--json"]));
	assert.deepEqual(state.orgs.map((entry) => [entry.id, entry.headId]), [["vlay", "vlay-head"]]);
	assert.deepEqual(state.personas.map((persona) => [persona.id, persona.kind]), [["chief", "chief"], ["vlay-head", "head"]]);

	assert.equal(await good(ctx, hire("dev", "개발자")), "ok dev active");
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

test("an order runs through the CLI under the sessions the organization launched", async (t) => {
	const ctx = await setup(t);
	await good(ctx, INIT);
	await good(ctx, hire("dev", "개발자"));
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
	await good(ctx, hire("dev", "개발자"));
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
	await good(ctx, [...hire("dev", "개발자"), "--not-owns", "billing", "--runtime", "tab"]);
	assert.deepEqual([(await persona("dev")).owns, (await persona("dev")).notOwns, (await persona("dev")).runtime], [["code", "docs"], ["billing"], "tab"]);

	assert.equal(await good(ctx, ["rename", "dev", "새 이름"]), "ok dev");
	assert.match(await good(ctx, ["update", "dev", "--file", file(ctx, "patch.json", { mission: "문서" })]), /^ok dev \d+$/);
	assert.equal(await good(ctx, ["budget", "set", "dev", "3"]), "ok");
	assert.deepEqual([(await persona("dev")).name, (await persona("dev")).mission, (await persona("dev")).budget.usd], ["새 이름", "문서", 3]);

	const candidate = (id) => file(ctx, `${id}.json`, { id, org: "vlay", name: id, role: "writer", mission: "글", owns: ["docs"] });
	assert.match(await good(ctx, ["hire-propose", "--file", candidate("writer")]), /^ok p-/);
	assert.match(await good(ctx, ["approve", "hire", "writer"]), /^답변만 기록 \(rev 1\)\nok writer answered\ninbox org hire --org 'vlay' --id 'writer'/);
	assert.equal((await persona("writer")).state, "proposed");
	assert.equal(await good(ctx, ["hire", "--org", "vlay", "--id", "writer", "--name", "writer", "--role", "writer", "--mission", "글", "--owns", "docs"]), "ok writer active");
	await good(ctx, ["hire-propose", "--file", candidate("extra")]);
	assert.match(await good(ctx, ["reject", "hire", "extra"]), /^답변만 기록 \(rev 1\)\nok extra answered\ninbox org hire --org 'vlay' --id 'extra'/);
	assert.equal((await persona("extra")).state, "proposed");
	assert.equal(await good(ctx, ["merge", "--from", "writer", "--into", "dev", "--reason", "겹침"]), "ok writer retired");
	assert.equal(await good(ctx, ["retire", "dev", "--reason", "끝"]), "ok dev retired");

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

test("gate 8 finding 2: terminal approval and rejection report the recorded answer rather than a registry change", async () => {
	const proposal = {
		id: "p-261207-aaaaaa", family: "hire", revisions: [{ n: 1 }],
		options: [{ value: "accept", args: { personaId: "designer" } }, { value: "reject", args: { kind: "hire", id: "designer" } }],
	};
	for (const command of ["approve", "reject"]) {
		const output = [];
		const call = async (method, route) => ({
			status: 200,
			json: route.startsWith("/api/org/proposals") ? { items: [proposal] } : route === "/api/org/confirm"
			? { token: "tap" } : { ok: true, result: { proposalId: proposal.id, state: "answered" } },
		});
		const code = await runOrg([command, "hire", "designer"], { call, out: (line) => output.push(line), err: assert.fail, env: {}, cwd: ".", uuid: () => "u", sessionOf: () => ({ id: null }) });
		assert.equal(code, 0);
		assert.deepEqual(output, ["답변만 기록 (rev 1)", "ok designer answered"]);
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
