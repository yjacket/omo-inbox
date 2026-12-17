import { seedPersona } from "./helpers/org-persona.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { PLAN } from "./helpers/org-world.mjs";
import { createServer } from "../src/server.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { createPusher } from "../src/push.mjs";
import { createScheduler } from "../src/policy.mjs";
import { createThreads } from "../src/threads.mjs";
import { QA_HOOKS, createMemoryUsageReader, createOrgHttp, createOrgRuntime, createUsageReader, moduleEnv } from "../src/org-http.mjs";

const START = Date.UTC(2026, 11, 7, 1, 0);
const MIN = 60000;
const TAILNET = { "x-forwarded-for": "100.64.0.50", "tailscale-user-login": "owner@example.com" };
const PC = { "x-forwarded-for": "100.64.0.9" };
const INIT = { chief: { id: "chief", name: "총괄" }, orgs: [{ id: "vlay", name: "브이레이", head: { id: "vlay-head", name: "조직장" } }] };
const DEV = { id: "dev", org: "vlay", name: "개발자", role: "developer", mission: "코드를 고칩니다", owns: ["code"] };

function fakeTimers(clock) {
	const timers = new Map();
	const waiters = [];
	let next = 1;
	return {
		timers,
		setTimer(fn, ms) {
			const id = next++;
			timers.set(id, { fn, ms, at: clock.at + ms });
			for (const wake of waiters.splice(0)) wake();
			return id;
		},
		clearTimer(id) {
			timers.delete(id);
		},
		armed: () => new Promise((resolve) => waiters.push(resolve)),
	};
}

function subscription() {
	const ecdh = crypto.createECDH("prime256v1");
	ecdh.generateKeys();
	return {
		endpoint: "https://push.example.invalid/send/abc",
		keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
	};
}

function jsonLines(file) {
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

/** `tmp` reuses the homes of an earlier server, as a restart does. */
async function withOrg(t, { env = {}, orgHome = true, config = {}, fetchImpl, tmp: reused } = {}) {
	const tmp = reused ?? makeTmpHome("server-org-");
	const home = path.join(tmp.home, "inbox");
	const webDir = path.join(tmp.home, "web");
	fs.mkdirSync(webDir, { recursive: true });
	for (const name of ["live.html", "org.html", "inbox.html"]) fs.writeFileSync(path.join(webDir, name), `<!doctype html><html><head></head><body>${name}</body></html>`);
	const clock = { at: START };
	const timers = fakeTimers(clock);
	const launchSink = path.join(tmp.home, "launches.jsonl");
	const modelSink = path.join(tmp.home, "model");
	fs.mkdirSync(modelSink, { recursive: true });
	const pushSink = path.join(tmp.home, "push-sink.jsonl");
	const pusher = createPusher({ dir: path.join(home, "push"), sink: pushSink, now: () => clock.at });
	pusher.subscribe(subscription());
	const fetches = [];
	const serverEnv = {
		INBOX_ORG_LAUNCH_SINK: launchSink,
		INBOX_ORG_MODEL_SINK: modelSink,
		INBOX_ORG_MEMORY_ROOT: path.join(tmp.home, "memory"),
		OMO_CODING_AGENT_DIR: path.join(tmp.home, "agent"),
		...(orgHome ? { OMO_ORG_HOME: path.join(tmp.home, "org") } : {}),
		...env,
	};
	const server = createServer({
		home,
		webDir,
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: ["100.64.0.9"], orgLaunch: { mode: "headless" }, ...config },
		now: () => new Date(clock.at),
		pusher,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		env: serverEnv,
		fetchImpl:
			fetchImpl ??
			(async (url, init = {}) => {
				fetches.push({ url, method: init.method ?? "GET" });
				return new Response("", { status: 503 });
			}),
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		if (!reused) tmp.cleanup();
	});
	const orgDir = orgHome ? path.join(tmp.home, "org") : path.join(home, "org");
	const ctx = { tmp, home, orgDir, clock, timers, server, fetches, launchSink, pushSink, base: `http://127.0.0.1:${port}`, n: 0 };
	ctx.launches = () => jsonLines(launchSink);
	ctx.pushes = () => jsonLines(pushSink);
	return ctx;
}

function post(ctx, p, body, headers = {}) {
	return fetch(ctx.base + p, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1", ...headers }, body: JSON.stringify(body) });
}

async function postJson(ctx, p, body, headers = {}) {
	const res = await post(ctx, p, body, headers);
	return { status: res.status, body: await res.json() };
}

async function getJson(ctx, p, headers = {}) {
	const res = await fetch(ctx.base + p, { headers });
	return { status: res.status, body: await res.json() };
}

function cmd(ctx, verb, args, extra = {}, headers = {}) {
	return postJson(ctx, "/api/org/cmd", { commandId: `c${++ctx.n}`, verb, args, ...extra }, headers);
}

async function ok(ctx, verb, args, extra = {}) {
	const out = await cmd(ctx, verb, args, extra);
	assert.equal(out.body.ok, true, `${verb}: ${out.body.code} ${out.body.message}`);
	return out.body.result;
}

const pendingTick = (ctx) => ctx.server.scheduler.pending().find((entry) => entry.key === "org:tick");

/** Fires the armed org:tick timer. */
function fire(ctx) {
	const entry = pendingTick(ctx);
	assert.ok(entry, "an org:tick is armed");
	for (const [id, timer] of [...ctx.timers.timers].reverse()) {
		if (timer.at !== entry.atMs) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
		if (!pendingTick(ctx)) break;
	}
}

/** Fires the armed org:tick timer and waits until the tick has finished and armed the next one. */
async function tick(ctx) {
	fire(ctx);
	while (!pendingTick(ctx)) await ctx.timers.armed();
}

/** Every persona's memory exists, so the planner sends no onboard dockets. */
async function initOrg(ctx, extra = {}) {
	await ok(ctx, "registry.init", { ...INIT, ...extra });
	seedPersona(ctx.orgDir, DEV);
	const { personas } = JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "registry.json"), "utf8"));
	for (const persona of personas) fs.mkdirSync(path.join(ctx.tmp.home, "memory", "agents", persona.memoryId, "repo"), { recursive: true });
}

async function order(ctx, { to = "개발자", title = "README 고치기" } = {}) {
	const { draft } = await ok(ctx, "work.draft", { to, title, body: "오타를 고쳐 주세요", doneWhen: ["오타 없음"], via: "voice" });
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" })).body;
	const { workId } = await ok(ctx, "work.confirm", { draftId: draft.id }, { confirm: token });
	return workId;
}

/** Ticks (a minute apart) until the launch sink holds a line with that message. */
async function tickUntilLaunch(ctx, pattern) {
	const found = () => ctx.launches().findLast((line) => pattern.test(line.message));
	for (let i = 0; i < 4 && !found(); i += 1) {
		ctx.clock.at += MIN;
		await tick(ctx);
	}
	assert.ok(found(), `a launch matching ${pattern}`);
	return found();
}

function addSession(ctx, record) {
	fs.appendFileSync(path.join(ctx.orgDir, "sessions.jsonl"), `${JSON.stringify({ at: ctx.clock.at, ...record })}\n`);
}

test("Bora's marker routes and launches for the second team's leader after its cap is restored", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx, { orgs: [...INIT.orgs, { id: "org-2", name: "사업", head: { id: "head-2", name: "서연" } }] });
	seedPersona(ctx.orgDir, { id: "role-7", org: "org-2", name: "보라", role: "운영", mission: "운영", owns: ["운영"] });
	const state = async () => (await getJson(ctx, "/api/org/state")).body;
	const team = async () => (await state()).orgs.find(({ id }) => id === "org-2");
	const { budget } = await team();
	await ok(ctx, "budget.set", { id: "org-2", usd: 25 });
	await ok(ctx, "budget.set", { id: "org-2", usd: budget.usd });
	await ok(ctx, "budget.set", { id: INIT.orgs[0].id, usd: 0 });
	assert.equal((await team()).usedUsd, 0);
	assert.equal((await team()).budgetLevel, "ok");

	const workId = await order(ctx, { to: "보라", title: "표시용 확인 가" });
	await tick(ctx);
	const { body: work } = await getJson(ctx, `/api/org/work/${workId}`);
	assert.equal(work.state, "routed");
	assert.equal(work.requested, "role-7");
	assert.equal(work.head, "head-2");
	const docketDir = path.join(ctx.orgDir, "dockets");
	const docket = fs.readdirSync(docketDir).filter((name) => name.endsWith(".json"))
		.map((name) => JSON.parse(fs.readFileSync(path.join(docketDir, name), "utf8")))
		.find((entry) => entry.workId === workId && entry.kind === "route");
	assert.equal(docket?.state, "launched");
	const launch = jsonLines(path.join(ctx.orgDir, "sessions.jsonl")).find((entry) => entry.docketId === docket.id);
	assert.equal(launch?.personaId, "head-2");
	assert.equal(ctx.launches().filter(({ message }) => message === `org-docket ${docket.id}`).length, 1);
});

test("state is exists:false before init; an owner init answers exists:true and arms an immediate tick", async (t) => {
	const ctx = await withOrg(t);
	assert.deepEqual((await getJson(ctx, "/api/org/state")).body, { exists: false });
	assert.equal(pendingTick(ctx), undefined);
	await ok(ctx, "registry.init", INIT);
	const state = (await getJson(ctx, "/api/org/state")).body;
	assert.equal(state.exists, true);
	assert.deepEqual(state.orgs.map((org) => org.id), ["vlay"]);
	assert.equal(pendingTick(ctx).atMs, ctx.clock.at);
	assert.ok(fs.existsSync(path.join(ctx.orgDir, "registry.json")));
});

test("org state exposes live models even without keys", async (t) => {
	const ctx = await withOrg(t);
	await ok(ctx, "registry.init", INIT);
	const { body } = await getJson(ctx, "/api/org/state");
	assert.deepEqual(body.liveModels, {
		"openai-live": { model: "gpt-live-1.1", backend: "gpt-6-luna" },
		"gemini-live": { model: "gemini-4-live" },
	});
});

test("org state returns empty live models for a facade without models", async (t) => {
	const { home, cleanup } = makeTmpHome("org-state-");
	t.after(cleanup);
	const http = createOrgHttp({
		home,
		kernel: { exists: () => true, query: { state: () => ({ policy: DEFAULT_POLICY }) } },
		live: {},
		allow: () => true,
		sendJson: (res, status, body) => Object.assign(res, { status, body }),
	});
	const res = {};
	await http.handleGet(res, ["", "api", "org", "state"], new URLSearchParams(), "local");
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.liveModels, {});
});

test("a server on a temp inbox home without OMO_ORG_HOME keeps its organization in <inbox home>/org", async (t) => {
	const ctx = await withOrg(t, { orgHome: false });
	await ok(ctx, "registry.init", INIT);
	assert.ok(fs.existsSync(path.join(ctx.home, "org", "registry.json")));
});

test("the default inbox home keeps the QA hooks out whatever the case of its path on Windows", { skip: process.platform !== "win32" }, () => {
	const env = Object.fromEntries(QA_HOOKS.map((key) => [key, "1"]));
	assert.deepEqual(moduleEnv(env, "c:/users/me/.omo-inbox", () => "C:/Users/me"), {});
});

test("the QA hooks reach the new modules only from a home other than the default inbox home", () => {
	const env = Object.fromEntries(QA_HOOKS.map((key) => [key, "1"]));
	const homedir = () => path.join("C:", "Users", "someone");
	const stripped = moduleEnv({ ...env, KEEP: "x" }, path.join(homedir(), ".omo-inbox"), homedir);
	assert.deepEqual(Object.keys(stripped), ["KEEP"]);
	assert.deepEqual(moduleEnv(env, path.join(homedir(), "tmp-inbox"), homedir), env);
});

test("with no owner configured the organization and live routes serve the local class only", async (t) => {
	const ctx = await withOrg(t);
	for (const headers of [TAILNET, PC]) {
		assert.equal((await fetch(`${ctx.base}/api/org/state`, { headers })).status, 403);
		assert.equal((await fetch(`${ctx.base}/org`, { headers })).status, 403);
		assert.equal((await post(ctx, "/api/live/session", { convId: "c1", vendor: "webspeech" }, headers)).status, 403);
	}
	assert.equal((await fetch(`${ctx.base}/api/org/state`)).status, 200);
	assert.equal((await fetch(`${ctx.base}/org`)).status, 200);
	const session = await postJson(ctx, "/api/live/session", { convId: "c1", vendor: "webspeech" });
	assert.equal(session.status, 200);
	assert.equal(session.body.vendor, "webspeech");
});

test("with an owner configured the tailnet reaches the organization routes", async (t) => {
	const ctx = await withOrg(t, { config: { owner: "owner@example.com" } });
	assert.equal((await fetch(`${ctx.base}/api/org/state`, { headers: TAILNET })).status, 200);
});

test("a POST without x-inbox is refused", async (t) => {
	const ctx = await withOrg(t);
	const res = await fetch(`${ctx.base}/api/org/cmd`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ commandId: "x", verb: "registry.init", args: INIT }) });
	assert.equal(res.status, 403);
	assert.equal(fs.existsSync(path.join(ctx.orgDir, "registry.json")), false);
});

test("only /live and /org carry voice vendor CSP", async (t) => {
	const ctx = await withOrg(t);
	for (const page of ["/live", "/org"]) {
		const res = await fetch(ctx.base + page);
		assert.equal(res.status, 200);
		assert.ok(res.headers.get("content-security-policy").includes("connect-src 'self' wss://generativelanguage.googleapis.com"));
		assert.match(res.headers.get("content-security-policy"), /media-src 'self' blob:/);
	}
	const inbox = await fetch(ctx.base + "/");
	assert.equal(inbox.status, 200);
	assert.doesNotMatch(inbox.headers.get("content-security-policy"), /generativelanguage/);
});

test("after a draft, read-back and confirm the org:tick is due at once and firing it once appends a launch line", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	await order(ctx);
	assert.equal(pendingTick(ctx).atMs, ctx.clock.at);
	assert.deepEqual(ctx.launches(), []);
	await tick(ctx);
	assert.equal(ctx.launches().length, 1);
});

test("actors come from the request and dockets answer only their own sessions", async (t) => {
	const ctx = await withOrg(t, { config: { owner: "owner@example.com" } });
	await initOrg(ctx);
	const workId = await order(ctx);
	const launch = await tickUntilLaunch(ctx, /^org-docket /);
	const docketId = launch.message.replace("org-docket ", "");
	assert.equal(ctx.launches()[0].message, launch.message);

	const own = await getJson(ctx, `/api/org/dockets/${docketId}?session=${launch.sessionId}`);
	assert.equal(own.status, 200);
	assert.equal(own.body.id, docketId);
	assert.ok(own.body.facts && typeof own.body.facts === "object");
	addSession(ctx, { sessionId: "sid-dev", personaId: "dev", workId: "w-000000-other0" });
	assert.equal((await getJson(ctx, `/api/org/dockets/${docketId}?session=sid-dev`)).status, 403);
	assert.equal((await getJson(ctx, `/api/org/work/${workId}?session=${launch.sessionId}`)).status, 200);
	assert.equal((await getJson(ctx, `/api/org/work/${workId}?session=sid-dev`)).status, 403);
	assert.equal((await getJson(ctx, `/api/org/work/${workId}`)).body.id, workId);

	const fromTailnet = await cmd(ctx, "work.ack", { workId }, { sessionId: launch.sessionId }, TAILNET);
	assert.equal(fromTailnet.body.code, "forbidden");
	const telemetry = fs.readdirSync(path.join(ctx.orgDir, "telemetry")).flatMap((name) => jsonLines(path.join(ctx.orgDir, "telemetry", name)));
	assert.deepEqual(telemetry.filter((line) => line.event === "work.ack").map((line) => [line.actor, line.reason]), [["owner", "forbidden"]]);
	const claimed = await cmd(ctx, "work.draft", { to: "개발자", title: "하나 더", body: "확인해 주세요", via: "voice" }, { sessionId: launch.sessionId, owner: true });
	assert.equal(claimed.body.code, "forbidden");
	const drafted = fs.readdirSync(path.join(ctx.orgDir, "telemetry")).flatMap((name) => jsonLines(path.join(ctx.orgDir, "telemetry", name))).filter((line) => line.event === "work.draft");
	assert.deepEqual(drafted.map((line) => [line.actor, line.reason]).at(-1), ["head", "forbidden"]);
	const unmapped = await cmd(ctx, "work.note", { workId, text: "메모" }, { sessionId: "nobody" });
	assert.equal(unmapped.status, 403);
	assert.equal(unmapped.body.code, "unknown_actor");
	const system = await cmd(ctx, "work.route", { workId }, { actor: { kind: "system", personaId: null } });
	assert.equal(system.body.code, "forbidden");
});

test("a paused organization refuses a persona's command with 409 paused and accepts the owner's", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	await order(ctx);
	await tick(ctx);
	const launch = await tickUntilLaunch(ctx, /^org-docket /);
	fs.writeFileSync(path.join(ctx.orgDir, "paused"), "");
	const persona = await cmd(ctx, "docket.done", { docketId: launch.message.replace("org-docket ", "") }, { sessionId: launch.sessionId });
	assert.equal(persona.status, 409);
	assert.equal(persona.body.code, "paused");
	const owner = await cmd(ctx, "work.draft", { to: "개발자", title: "하나 더", body: "확인해 주세요", via: "voice" });
	assert.equal(owner.body.ok, true);
});

test("a tap counts only through an unused confirm token for the same subject, revision and choice", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const draftArgs = { to: "개발자", title: "결제", body: "도메인을 사 주세요", effectKind: "spend", via: "voice" };
	const { draft } = await ok(ctx, "work.draft", draftArgs);
	const bare = await cmd(ctx, "work.confirm", { draftId: draft.id, utterance: "응", tap: true, via: "screen" });
	assert.equal(bare.body.code, "needs_tap");

	const issue = (body) => postJson(ctx, "/api/org/confirm", body);
	const other = (await issue({ subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "cancel" })).body.token;
	assert.equal((await cmd(ctx, "work.confirm", { draftId: draft.id, utterance: "응" }, { confirm: other })).body.code, "needs_tap");

	const early = (await issue({ subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" })).body.token;
	const { draft: revised } = await ok(ctx, "work.revise", { draftId: draft.id, patch: { body: "도메인 두 개를 사 주세요" }, via: "voice" });
	assert.ok(revised.revision > draft.revision);
	const stale = await cmd(ctx, "work.confirm", { draftId: draft.id }, { confirm: early });
	assert.equal(stale.body.code, "stale_revision");

	const good = (await issue({ subject: { type: "draft", id: draft.id }, revision: revised.revision, choice: "confirm" })).body;
	assert.equal(good.expiresAt, ctx.clock.at + 2 * MIN);
	assert.equal((await cmd(ctx, "work.confirm", { draftId: draft.id }, { confirm: good.token })).body.ok, true);

	const value = ["webspeech"];
	const policy = (await issue({ subject: { type: "policy", id: "voice.allowed" }, choice: JSON.stringify(value) })).body.token;
	assert.equal((await cmd(ctx, "policy.set", { key: "voice.allowed", value }, { confirm: policy })).body.ok, true);
	assert.equal((await cmd(ctx, "policy.set", { key: "voice.allowed", value }, { confirm: policy })).body.code, "needs_tap");

	assert.equal((await issue({ subject: { type: "draft", id: draft.id }, revision: 1, choice: "confirm", sessionId: "sid-1" })).status, 403);
});

test("model.maxCallsPerHour of policy.json limits the model seam at each call", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const sink = path.join(ctx.tmp.home, "model");
	const calls = () => fs.readdirSync(sink).filter((name) => /^\d+\.json$/.test(name)).length;
	const turn = async (turnId) => assert.equal((await postJson(ctx, "/api/live/turn", { convId: "m1", turnId, text: "문서를 정리해 주세요" })).status, 200);
	await ok(ctx, "policy.set", { key: "model.maxCallsPerHour", value: 2 });
	const start = calls();
	for (const turnId of ["t1", "t2", "t3"]) await turn(turnId);
	assert.equal(calls() - start, 2);
	await ok(ctx, "policy.set", { key: "model.maxCallsPerHour", value: 120 });
	await turn("t4");
	assert.equal(calls() - start, 3);
});

test("a draft or proposal token needs its revision, so a token cannot confirm a later revision", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const { draft } = await ok(ctx, "work.draft", { to: "개발자", title: "결제", body: "도메인을 사 주세요", effectKind: "spend", via: "voice" });
	const asked = await postJson(ctx, "/api/org/confirm", { subject: { type: "draft", id: draft.id }, choice: "confirm" });
	assert.equal(asked.status, 400);
	assert.equal(asked.body.code, "bad_confirm");
	await ok(ctx, "work.revise", { draftId: draft.id, patch: { body: "도메인 두 개를 사 주세요" }, via: "voice" });
	const confirmed = await cmd(ctx, "work.confirm", { draftId: draft.id }, { confirm: asked.body.token });
	assert.equal(confirmed.body.code, "needs_tap");
	const work = path.join(ctx.orgDir, "ledger", "work");
	assert.deepEqual(fs.existsSync(work) ? fs.readdirSync(work) : [], []);
	const proposal = await postJson(ctx, "/api/org/confirm", { subject: { type: "proposal", id: "p-261207-abcdef" }, revision: "1", choice: "accept" });
	assert.equal(proposal.status, 400);
	assert.equal(proposal.body.code, "bad_confirm");
});

test("closing the server while a tick runs leaves nothing armed in the scheduler", async (t) => {
	let reached;
	const fetched = new Promise((resolve) => {
		reached = resolve;
	});
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	const ctx = await withOrg(t, {
		fetchImpl: async () => {
			reached();
			await held;
			return new Response("", { status: 503 });
		},
	});
	await initOrg(ctx);
	await ok(ctx, "registry.addRemote", { id: "remote", name: "다른 PC", base: "https://pc2.invalid" });
	fire(ctx);
	await fetched;
	const closing = ctx.server.close();
	release();
	await closing;
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(ctx.server.scheduler.pending(), []);
});

/** A paid voice session of conversation m1, metered from now on (the watch of a paid vendor opens its entry). */
async function meteredSession(ctx) {
	assert.deepEqual((await postJson(ctx, "/api/live/watch", { convId: "m1", vendor: "gemini-live" })).body, { vendorAllowed: false });
	const entry = () => JSON.parse(fs.readFileSync(path.join(ctx.home, "data", "live", "sessions.json"), "utf8")).sessions.find((session) => session.convId === "m1");
	const left = async () => (await postJson(ctx, "/api/live/vendor", { convId: "m2" })).body.limits.maxSessionMin;
	assert.equal(entry().endedAt, null);
	return { entry, left };
}

/** /api/live/end stops the minutes: later time no longer counts against the day. */
async function endStopsMinutes(ctx) {
	const session = await meteredSession(ctx);
	ctx.clock.at += 10 * MIN;
	const out = await postJson(ctx, "/api/live/end", { convId: "m1" });
	assert.equal(out.status, 200);
	assert.deepEqual(out.body, { ok: true, ended: true });
	assert.equal(session.entry().endedAt, ctx.clock.at);
	const left = await session.left();
	ctx.clock.at += 10 * MIN;
	assert.equal(await session.left(), left);
	assert.deepEqual((await postJson(ctx, "/api/live/end", { convId: "m1" })).body, { ok: true, ended: false });
}

test("POST /api/live/end closes a voice session without an organization", async (t) => {
	const ctx = await withOrg(t);
	assert.deepEqual((await getJson(ctx, "/api/org/state")).body, { exists: false });
	await endStopsMinutes(ctx);
});

test("POST /api/live/end closes a voice session with an organization and refuses a body naming a session", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	assert.equal((await postJson(ctx, "/api/live/end", { convId: "m1", sessionId: "sid-1" })).status, 403);
	await endStopsMinutes(ctx);
});

test("a telemetry.record of live.session_ended only records telemetry and leaves the voice session open", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const session = await meteredSession(ctx);
	await ok(ctx, "telemetry.record", { event: "live.session_ended", convId: "m1", to: "gemini-live", measures: { minutes: 1 } });
	assert.equal(session.entry().endedAt, null);
});

test("an org home that cannot be read never stops the inbox's own pushes and is logged once", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	fs.mkdirSync(path.join(ctx.orgDir, "sessions.jsonl"));
	for (const key of ["q1", "q2"]) {
		const out = await postJson(ctx, "/api/threads/sid-x/items", { kind: "question", policy: "needs-you", dedupeKey: key, raw: { text: "어떻게 할까요?" } });
		assert.equal(out.status, 200);
		assert.ok(ctx.server.scheduler.pending().some((entry) => entry.key === `item:${out.body.item.id}`));
	}
	const log = fs.readFileSync(path.join(ctx.home, "logs", "server.log"), "utf8");
	assert.equal(log.split("\n").filter((line) => line.includes("persona lookup")).length, 1);
});

test("a persona's item stays push-suppressed and unarmed after a restart", async (t) => {
	const first = await withOrg(t);
	await initOrg(first);
	addSession(first, { sessionId: "sid-persona", personaId: "dev", workId: "w-000000-abcdef" });
	const item = (await postJson(first, "/api/threads/sid-persona/items", { kind: "question", policy: "needs-you", dedupeKey: "q1", raw: { text: "어떻게 할까요?" } })).body.item;
	await postJson(first, "/api/threads/sid-persona/cache", { warmUntil: first.clock.at + 60 * MIN, ttlSec: 3600 });
	await first.server.close();
	const second = await withOrg(t, { tmp: first.tmp });
	assert.ok((await getJson(second, `/api/items/${item.id}`)).body.pushSuppressed);
	assert.ok(second.server.scheduler.pending().every((entry) => !entry.key.includes(item.id)));
});

test("a confidential home's whole flow reaches the network only for remote export GETs and offers the text vendor", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx, { confidential: true });
	await ok(ctx, "registry.addRemote", { id: "remote", name: "다른 PC", base: "https://pc2.invalid" });
	await order(ctx);
	await tick(ctx);
	ctx.clock.at += MIN;
	await tick(ctx);
	const vendor = await postJson(ctx, "/api/live/vendor", { convId: "conf1" });
	assert.equal(vendor.body.vendor, "text");
	const turn = await postJson(ctx, "/api/live/turn", { convId: "conf1", turnId: "t1", text: "내일 회의 준비해 줘" });
	assert.equal(turn.status, 200);
	assert.ok(ctx.fetches.length >= 1);
	for (const call of ctx.fetches) {
		assert.equal(call.method, "GET");
		assert.ok(call.url.startsWith("https://pc2.invalid/api/org/export"), call.url);
	}
});

test("an item of a persona's session is push-suppressed and sends neither its push nor a cache reminder; another session's item does", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	addSession(ctx, { sessionId: "sid-persona", personaId: "dev", workId: "w-000000-abcdef" });
	const item = (sid, key) => postJson(ctx, `/api/threads/${sid}/items`, { kind: "question", policy: "needs-you", dedupeKey: key, raw: { text: "어떻게 할까요?" } });
	const persona = (await item("sid-persona", "q1")).body.item;
	const other = (await item("sid-other", "q2")).body.item;
	assert.ok((await getJson(ctx, `/api/items/${persona.id}`)).body.pushSuppressed);
	for (const sid of ["sid-persona", "sid-other"]) await postJson(ctx, `/api/threads/${sid}/cache`, { warmUntil: ctx.clock.at + 60 * MIN, ttlSec: 3600 });
	const cacheKeys = ctx.server.scheduler.pending().filter((entry) => entry.key.startsWith("cache:")).map((entry) => entry.key);
	assert.ok(cacheKeys.every((key) => !key.includes(persona.id)));
	assert.ok(cacheKeys.some((key) => key.includes(other.id)));
	ctx.clock.at += 61 * MIN;
	for (const [id, timer] of [...ctx.timers.timers]) {
		if (ctx.server.scheduler.pending().some((entry) => entry.key === "org:tick" && entry.atMs === timer.at)) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
	}
	await ctx.server.drain();
	await new Promise((resolve) => setImmediate(resolve));
	const pushes = ctx.pushes();
	assert.ok(pushes.length >= 1);
	assert.ok(pushes.every((line) => !JSON.stringify(line).includes(persona.id) && !JSON.stringify(line).includes("sid-persona")));
});

test("deferring one of two asks and answering the other keeps the item in decide; the deferred one comes back open with one notice", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const workId = await order(ctx);
	await tick(ctx);
	const route = await tickUntilLaunch(ctx, /^org-docket /);
	const asHead = { sessionId: route.sessionId };
	await ok(ctx, "work.assign", { workId, assignee: "dev" }, asHead);
	await ok(ctx, "docket.done", { docketId: route.message.replace("org-docket ", "") }, asHead);
	const orderLaunch = await tickUntilLaunch(ctx, new RegExp(`^org-order ${workId}$`));
	const asDev = { sessionId: orderLaunch.sessionId };
	await ok(ctx, "work.ack", { workId }, asDev);
	const ask = (id) => ({ id, question: `${id} 어떻게 할까요?`, options: [{ value: "continue", label: "계속", why: "이유", rec: true }, { value: "finish", label: "끝", why: "이유", rec: false }], effectKind: "plain", reversible: "yes" });
	const report = { summary: "고쳤습니다", speakable: "오타를 고쳤습니다.", evidence: [{ kind: "commit", ref: "abc" }], doneWhen: [{ criterion: "오타 없음", met: true, evidence: "commit abc" }], asks: [ask("a1"), ask("a2")] };
	await ok(ctx, "work.report", { workId, report }, asDev);
	await ok(ctx, "work.check", { workId, accept: true }, asHead);
	const asks = (await getJson(ctx, `/api/org/proposals?workId=${workId}&family=ask`)).body.items;
	assert.equal(asks.length, 2);
	const [first, second] = asks;
	await tick(ctx);
	await tick(ctx);

	ctx.clock.at += 20 * MIN;
	const choice = first.options[0].value;
	const revision = first.revisions.at(-1).n;
	const grant = { subject: { type: "proposal", id: first.id }, revision, choice };
	assert.equal((await postJson(ctx, "/api/org/confirm", grant)).body.code, "stale_card");
	const { token } = (await postJson(ctx, "/api/org/confirm", { ...grant, cardEpoch: first.cardEpoch })).body;
	assert.ok(token);
	const answered = (await postJson(ctx, "/api/org/cmd", { commandId: "tap-first-ask", verb: "proposal.answer", args: { proposalId: first.id, revision, choice }, confirm: token })).body;
	assert.equal(answered.ok, true, answered.code);
	const when = ctx.clock.at + 90 * MIN;
	await ok(ctx, "proposal.later", { proposalId: second.id, when });
	await tick(ctx);
	assert.equal((await getJson(ctx, `/api/org/work/${workId}`)).body.state, "decide");

	ctx.clock.at = when + MIN;
	await tick(ctx);
	await tick(ctx);
	const open = (await getJson(ctx, "/api/org/proposals?state=open")).body.items;
	assert.ok(open.some((proposal) => proposal.id === second.id));
	const notices = (await getJson(ctx, "/api/threads/_notices")).body.items.filter((entry) => entry.dedupeKey === `omo-org:proposal:${second.id}` && Date.parse(entry.createdAt) >= when);
	assert.equal(notices.length, 1);
	assert.equal((await getJson(ctx, `/api/org/work/${workId}`)).body.state, "decide");
});

test("closeSession writes a close control for the newest open item and nothing for a thread without one", async (t) => {
	const tmp = makeTmpHome("org-close-");
	t.after(tmp.cleanup);
	const now = () => new Date(START);
	const threads = createThreads({ home: tmp.home, now, isLive: () => false, isRecent: () => false });
	const runtime = createOrgRuntime({
		home: tmp.home,
		env: { OMO_ORG_HOME: path.join(tmp.home, "org") },
		fetchImpl: async () => {
			throw new Error("offline");
		},
		now: () => START,
		setTimer: () => 0,
		clearTimer: () => {},
		scheduler: createScheduler({ now: () => START, setTimer: () => 0, clearTimer: () => {} }),
		threads,
		store: {},
		addItem: () => {},
		sendToSession: () => {},
		isLive: () => false,
		cli: "node inbox.mjs",
		config: {},
		webDir: tmp.home,
		sendJson: () => {},
		sendPage: () => {},
		readBody: async () => ({}),
		allow: () => true,
		log: () => {},
	});
	threads.createItem("sid-open", { kind: "turn", policy: "quiet", raw: { text: "a" } });
	const newest = threads.createItem("sid-open", { kind: "turn", policy: "needs-you", raw: { text: "b" } }).item;
	const closed = threads.createItem("sid-closed", { kind: "turn", policy: "quiet", raw: { text: "c" } }).item;
	threads.close(closed.itemId, "done");
	assert.equal(await runtime.closeSession("sid-open"), true);
	const controls = (sid) => {
		const dir = path.join(tmp.home, "control", sid);
		return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))) : [];
	};
	assert.deepEqual(controls("sid-open").map((control) => [control.action, control.itemId]), [["close", newest.itemId]]);
	assert.equal(await runtime.closeSession("sid-closed"), false);
	assert.deepEqual(controls("sid-closed"), []);
	assert.equal(await runtime.closeSession("sid-none"), false);
});

test("readUsage sums the window and adds the task children of that session only", (t) => {
	const tmp = makeTmpHome("org-usage-");
	t.after(tmp.cleanup);
	const agentDir = path.join(tmp.home, "agent");
	const cwd = path.join(tmp.home, "persona");
	const entry = (at, usd, tokens) => ({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", usage: { totalTokens: tokens, cost: { total: usd } } } });
	const writeLines = (file, lines) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
	};
	writeLines(path.join(agentDir, "sessions", "--persona--", "2026-12-07T01-00-00-000Z_sid-main.jsonl"), [
		{ type: "session", id: "sid-main", cwd },
		entry(START + MIN, 1, 100),
		entry(START - 10 * MIN, 50, 5000),
		{ type: "message", message: { role: "assistant", usage: { totalTokens: 10, cost: { total: 0.5 } } } },
		{ type: "message", timestamp: new Date(START).toISOString(), message: { role: "user", usage: { totalTokens: 999, cost: { total: 9 } } } },
	]);
	const store = path.join(cwd, ".omo", "senpi-task");
	writeLines(path.join(store, "tasks", "t-1.json"), [{ task_id: "t-1", parent_session_id: "sid-main", child_session_id: "child-1" }]);
	writeLines(path.join(store, "tasks", "t-2.json"), [{ task_id: "t-2", parent_session_id: "sid-else", child_session_id: "child-2" }]);
	writeLines(path.join(store, "children", "t-1", "sessions", "t-1", "2026-12-07T01-01-00-000Z_child-1.jsonl"), [{ type: "session", id: "child-1", cwd }, entry(START + 2 * MIN, 2, 200)]);
	writeLines(path.join(store, "children", "t-2", "sessions", "t-2", "2026-12-07T01-01-00-000Z_child-2.jsonl"), [{ type: "session", id: "child-2", cwd }, entry(START + 2 * MIN, 7, 700)]);
	const read = createUsageReader(agentDir);
	assert.deepEqual(read("sid-main", START, START + 60 * MIN), { usd: 3.5, tokens: 310 });
	assert.equal(read("sid-missing", START, START + MIN), null);
});

/** A session of a persona at <tmp>/persona with one assistant entry worth 1 usd and 100 tokens. */
function usageFixture(t) {
	const tmp = makeTmpHome("org-usage-");
	t.after(tmp.cleanup);
	const agentDir = path.join(tmp.home, "agent");
	const cwd = path.join(tmp.home, "persona");
	const store = path.join(cwd, ".omo", "senpi-task");
	const entry = { type: "message", timestamp: new Date(START + MIN).toISOString(), message: { role: "assistant", usage: { totalTokens: 100, cost: { total: 1 } } } };
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	const lines = (records) => records.map((record) => JSON.stringify(record)).join("\n") + "\n";
	write(path.join(agentDir, "sessions", "--persona--", "2026-12-07T01-00-00-000Z_sid-main.jsonl"), lines([{ type: "session", id: "sid-main", cwd }, entry]));
	return { read: createUsageReader(agentDir), cwd, store, entry, write, lines };
}

test("readUsage skips a task record or a session file it cannot parse or read", (t) => {
	const f = usageFixture(t);
	f.write(path.join(f.store, "tasks", "t1.json"), '{"task_id":');
	f.write(path.join(f.store, "tasks", "t2.json"), JSON.stringify({ task_id: "t2", parent_session_id: "sid-main" }));
	fs.mkdirSync(path.join(f.store, "children", "t2", "sessions", "t2", "2026-12-07T01-01-00-000Z_t2.jsonl"), { recursive: true });
	assert.deepEqual(f.read("sid-main", START, START + 60 * MIN), { usd: 1, tokens: 100 });
});

test("readUsage never follows a task id out of its store", (t) => {
	const f = usageFixture(t);
	f.write(path.join(f.store, "tasks", "t3.json"), JSON.stringify({ task_id: "../../x", parent_session_id: "sid-main" }));
	f.write(path.join(f.cwd, ".omo", "x", "2026-12-07T01-01-00-000Z_outside.jsonl"), f.lines([f.entry]));
	assert.deepEqual(f.read("sid-main", START, START + 60 * MIN), { usd: 1, tokens: 100 });
});

test("readMemoryUsage sums the reflection runs of one persona and nothing else", (t) => {
	const tmp = makeTmpHome("org-memory-");
	t.after(tmp.cleanup);
	const root = path.join(tmp.home, "memory");
	const runs = (memoryId) => path.join(root, "agents", memoryId, "runtime", "reflection", "runs");
	const entry = (at, usd, tokens) => JSON.stringify({ type: "message", timestamp: new Date(at).toISOString(), message: { role: "assistant", usage: { totalTokens: tokens, cost: { total: usd } } } });
	const write = (file, text) => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	const name = "2026-12-07T01-00-00-000Z_run.jsonl";
	write(path.join(runs("dev-1"), "reflection-run-1", name), `${entry(START + MIN, 1, 100)}\n${entry(START - 10 * MIN, 50, 5000)}\n`);
	write(path.join(runs("dev-1"), "reflection-run-2", name), `${entry(START + 2 * MIN, 2, 200)}\n`);
	write(path.join(runs("dev-1"), "reflection-run-3", name), entry(START + MIN, 9, 900).slice(0, 40));
	fs.mkdirSync(path.join(runs("dev-1"), "reflection-run-4", name), { recursive: true });
	write(path.join(runs("qa-1"), "reflection-run-1", name), `${entry(START + MIN, 7, 700)}\n`);
	// Beside the runs folder, behind a link inside it, and where "../x" would lead: none of these is a run.
	write(path.join(root, "agents", "dev-1", "runtime", "reflection", name), `${entry(START + MIN, 30, 3000)}\n`);
	write(path.join(tmp.home, "elsewhere", name), `${entry(START + MIN, 40, 4000)}\n`);
	fs.symlinkSync(path.join(tmp.home, "elsewhere"), path.join(runs("dev-1"), "linked"), "junction");
	write(path.join(root, "x", "runtime", "reflection", "runs", "reflection-run-1", name), `${entry(START + MIN, 60, 6000)}\n`);
	const read = createMemoryUsageReader(root);
	assert.deepEqual(read("dev-1", START, START + 60 * MIN), { usd: 3, tokens: 300 });
	assert.equal(read("../x", START, START + 60 * MIN), null);
	assert.equal(read("head-1", START, START + 60 * MIN), null);
	fs.mkdirSync(path.dirname(runs("linked-1")), { recursive: true });
	fs.symlinkSync(path.join(tmp.home, "elsewhere"), runs("linked-1"), "junction");
	assert.equal(read("linked-1", START, START + 60 * MIN), null);
});

test("HTTP removed structure verbs are unknown and do not publish anything", async (t) => {
	const ctx = await withOrg(t);
	await initOrg(ctx);
	const registryFile = path.join(ctx.orgDir, "registry.json");
	const before = fs.readFileSync(registryFile, "utf8");
	const ledger = path.join(ctx.orgDir, "ledger");
	const snapshot = () => (fs.existsSync(ledger) ? fs.readdirSync(ledger) : []).filter((name) => name.startsWith("commands-")).map((name) => fs.readFileSync(path.join(ledger, name), "utf8"));
	const receipts = snapshot();
	for (const verb of ["registry.hirePropose", "registry.retire", "registry.merge", "registry.handover", "registry.succession"]) {
		const { body } = await cmd(ctx, verb, { personaId: DEV.id }, { commandId: "registry-init" });
		assert.equal(body.code, "bad_verb", verb);
	}
	assert.equal(fs.readFileSync(registryFile, "utf8"), before);
	assert.deepEqual(snapshot(), receipts);
});

test("GET org state carries the startup survey view", async (t) => {
	const ctx = await withOrg(t);
	await ok(ctx, "registry.init", { chief: INIT.chief });
	const { status, body } = await getJson(ctx, "/api/org/state");
	assert.equal(status, 200);
	assert.deepEqual(body.startup, { stage: "survey", held: null, epoch: 1, since: null, round: 1,
		consultantId: null, proposalId: null, surveyId: null, observedAt: null });
});

function observation(ctx, at) {
	const file = path.join(ctx.orgDir, "office", "owner", "observe.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ at }));
}

async function openOrgplan(t) {
	const ctx = await withOrg(t);
	await ok(ctx, "registry.init", { chief: INIT.chief });
	observation(ctx, ctx.clock.at);
	const { personaId } = await ok(ctx, "consultant.hire", { name: "현우" });
	const { personas } = JSON.parse(fs.readFileSync(path.join(ctx.orgDir, "registry.json"), "utf8"));
	for (const persona of personas) fs.mkdirSync(path.join(ctx.tmp.home, "memory", "agents", persona.memoryId, "repo"), { recursive: true });
	const launch = await tickUntilLaunch(ctx, /^org-docket /);
	const { proposalId } = await ok(ctx, "plan.propose", { plan: PLAN }, { sessionId: launch.sessionId });
	const displayed = async () => {
		const { body } = await getJson(ctx, "/api/org/proposals?family=orgplan");
		assert.deepEqual(body.items.map(({ id }) => id), [proposalId]);
		return body.items[0];
	};
	const grant = (choice, revision, cardEpoch, text) => postJson(ctx, "/api/org/confirm", {
		subject: { type: "proposal", id: proposalId }, choice, revision, cardEpoch, text,
	});
	return { ctx, launch, personaId, proposalId, displayed, grant };
}

test("an orgplan answer requires the confirm token for the displayed card", async (t) => {
	const { ctx, proposalId, displayed, grant } = await openOrgplan(t);
	const card = await displayed();
	assert.deepEqual(card.plan.teams.map(({ id }) => id), PLAN.teams.map(({ id }) => id));
	assert.equal(typeof card.openedAt, "number");
	const args = { proposalId, revision: 1, choice: "accept" };
	const bare = await cmd(ctx, "proposal.answer", args);
	assert.equal(bare.status, 409);
	assert.equal(bare.body.code, "needs_tap");
	const { status, body: { token } } = await grant("accept", 1, card.cardEpoch);
	assert.equal(status, 200);
	assert.equal((await ok(ctx, "proposal.answer", args, { confirm: token })).state, "accepted");
});

test("an orgplan confirm grant for revision one is stale after revision two", async (t) => {
	const { ctx, proposalId, displayed, grant } = await openOrgplan(t);
	const first = await displayed();
	const text = "목표를 바꿔 주세요";
	const { body: { token } } = await grant("revise", 1, first.cardEpoch, text);
	const { effect: { docketId } } = await ok(ctx, "proposal.answer", { proposalId, revision: 1, choice: "revise", text }, { confirm: token });
	const launch = await tickUntilLaunch(ctx, new RegExp(`^org-docket ${docketId}$`));
	assert.equal((await ok(ctx, "plan.propose", { plan: PLAN }, { sessionId: launch.sessionId })).revision, 2);
	const stale = await grant("accept", 1, (await displayed()).cardEpoch);
	assert.equal(stale.status, 409);
	assert.equal(stale.body.code, "stale_revision");
});

test("an active consultant session can file a plan but the retired session cannot act", async (t) => {
	const { ctx, launch, personaId, proposalId, displayed, grant } = await openOrgplan(t);
	const card = await displayed();
	assert.equal(card.planBy, personaId);
	const { body: { token } } = await grant("accept", 1, card.cardEpoch);
	await ok(ctx, "proposal.answer", { proposalId, revision: 1, choice: "accept" }, { confirm: token });
	const refused = await cmd(ctx, "docket.done", { docketId: launch.message.slice("org-docket ".length) }, { sessionId: launch.sessionId });
	assert.equal(refused.status, 403);
	assert.equal(refused.body.code, "forbidden");
});

function startupRuntime(t, { rows = [], spawnImpl = assert.fail } = {}) {
	const tmp = makeTmpHome("org-startup-runtime-");
	const orgDir = path.join(tmp.home, "org");
	const agentDir = path.join(tmp.home, "agent");
	const env = { OMO_ORG_HOME: orgDir, OMO_CODING_AGENT_DIR: agentDir,
		INBOX_ORG_MEMORY_ROOT: path.join(tmp.home, "memory"), INBOX_ORG_LAUNCH_SINK: path.join(tmp.home, "launches.jsonl") };
	const ctx = { orgDir, agentDir, env, clock: { at: START }, logs: [] };
	let next;
	let atMs;
	let armed;
	let commandId = 0;
	let response;
	const runtime = createOrgRuntime({
		home: tmp.home, env, now: () => ctx.clock.at, homedir: () => tmp.home, spawnImpl,
		setTimer: setTimeout, clearTimer: clearTimeout,
		scheduler: {
			schedule(_key, at, fn) {
				next = fn;
				atMs = at;
				armed?.();
			},
			cancel() { next = undefined; },
		},
		threads: { list: () => rows }, store: { list: () => [] }, addItem: () => {},
		isLive: () => false, cli: "inbox", config: { orgLaunch: { mode: "headless" } }, webDir: tmp.home,
		sendJson: (_res, status, body) => { response = { status, body }; },
		readBody: async (body) => body, allow: () => true, log: (line) => ctx.logs.push(line),
	});
	t.after(async () => {
		await runtime.close();
		tmp.cleanup();
	});
	return Object.assign(ctx, {
		close: runtime.close,
		armedAt: () => atMs,
		async tick() {
			assert.ok(next);
			await new Promise((resolve) => { armed = resolve; next(); });
			armed = undefined;
		},
		async cmd(verb, args) {
			await runtime.http.handlePost(null, { verb, args, commandId: `rt${++commandId}` }, ["", "api", "org", "cmd"], "local");
			assert.equal(response.status, 200, JSON.stringify(response.body));
			return response.body.result;
		},
		async get(...route) {
			await runtime.http.handleGet(null, ["", "api", "org", ...route], new URLSearchParams(), "local");
			assert.equal(response.status, 200);
			return response.body;
		},
	});
}

test("runtime projects only the first 30 visible non-persona threads into survey facts", async (t) => {
	const eligible = Array.from({ length: 32 }, (_, i) => ({
		session: `open-${i}`, title: `일 ${i}`, product: "제품", status: "working",
		...(i === 1 ? {} : { newest: { at: START - i } }),
	}));
	const rows = [
		{ session: "hidden", hidden: true }, { session: "ended", status: "ended" },
		{ session: "_notices" }, { session: "sid-chief" }, ...eligible,
	];
	const ctx = startupRuntime(t, { rows, spawnImpl: () => Object.assign(new EventEmitter(), { kill() {} }) });
	await ctx.cmd("registry.init", { chief: INIT.chief });
	addSession(ctx, { sessionId: "sid-chief", personaId: "chief" });
	await ctx.tick();
	const dir = path.join(ctx.orgDir, "dockets");
	const survey = fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))).find(({ kind }) => kind === "survey");
	const { facts } = await ctx.get("dockets", survey.id);
	assert.deepEqual(facts.threads, eligible.slice(0, 30).map(({ title, product, status, newest }) => ({ title, product, status, at: newest?.at ?? null })));
});

test("runtime spawns the checkout observer on a fresh survey and throttles from its start", async (t) => {
	const DAY = 24 * 60 * MIN;
	const calls = [];
	const children = [];
	let kills = 0;
	const ctx = startupRuntime(t, {
		spawnImpl: (...args) => {
			calls.push(args);
			const child = Object.assign(new EventEmitter(), { kill: () => { kills += 1; } });
			children.push(child);
			return child;
		},
	});
	await ctx.cmd("registry.init", { chief: INIT.chief });
	observation(ctx, START - MIN); // Force despite a fresh on-disk sample.
	await ctx.tick();
	assert.deepEqual(calls, [[process.execPath, [fileURLToPath(new URL("../bin/inbox.mjs", import.meta.url)), "org", "owner", "observe"], {
		env: { ...ctx.env, OMO_ORG_HOME: ctx.orgDir, INBOX_AGENT_DIR: ctx.agentDir }, windowsHide: true, stdio: "ignore",
	}]]);
	ctx.clock.at = START + DAY;
	await ctx.tick();
	assert.equal(calls.length, 1, "no overlap even when another run is due");
	children[0].emit("exit", 0, null);
	assert.equal(ctx.armedAt(), ctx.clock.at);
	assert.ok(ctx.logs.some((line) => line.includes("org owner observe") && line.includes("0")));
	await ctx.tick();
	assert.equal(calls.length, 2);
	children[1].emit("exit", 0, null);
	ctx.clock.at += DAY - 1;
	await ctx.tick();
	assert.equal(calls.length, 2, "less than a day since the second start");
	ctx.clock.at += 1;
	await ctx.tick();
	assert.equal(calls.length, 3);
	await ctx.close();
	assert.equal(kills, 1);
});

test("the runtime answers and ticks while an observer child that never exits is running", async (t) => {
	const calls = [];
	const ctx = startupRuntime(t, {
		spawnImpl: (...args) => {
			calls.push(args);
			return Object.assign(new EventEmitter(), { kill() {} });
		},
	});
	await ctx.cmd("registry.init", { chief: INIT.chief });
	observation(ctx, START - MIN);
	await ctx.tick();
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0][1].slice(1), ["org", "owner", "observe"]);
	// The bound only turns a blocked runtime into a failure; nothing here waits on it.
	const bounded = (promise) => {
		let timer;
		return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("runtime blocked by the observer")), 1000); })])
			.finally(() => clearTimeout(timer));
	};
	assert.equal((await bounded(ctx.get("state"))).exists, true);
	ctx.clock.at += MIN;
	await bounded(ctx.tick());
	assert.equal(calls.length, 1);
});

test("runtime seeds the daily observer throttle from the observation file", async (t) => {
	let calls = 0;
	const ctx = startupRuntime(t, { spawnImpl: () => { calls += 1; throw new Error("spawn unavailable"); } });
	await ctx.cmd("registry.init", INIT);
	observation(ctx, START);
	await ctx.tick();
	assert.equal(calls, 0);
	ctx.clock.at += 24 * 60 * MIN;
	await ctx.tick();
	assert.equal(calls, 1);
	assert.ok(ctx.logs.some((line) => line.includes("spawn unavailable")));
	assert.ok(!ctx.logs.some((line) => line.includes("tick failed")));
});
