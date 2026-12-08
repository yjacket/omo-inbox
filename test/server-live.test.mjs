import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";
import { createPusher } from "../src/push.mjs";
import { createVendor } from "../web/live-vendors.js";

const START = Date.UTC(2026, 11, 7, 1, 0);
const WATCH_MS = 25000;
const INIT = { chief: { id: "chief", name: "총괄" }, orgs: [{ id: "vlay", name: "브이레이", head: { id: "vlay-head", name: "조직장" } }] };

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

async function withServer(t, { keys } = {}) {
	const tmp = makeTmpHome("server-live-");
	const home = path.join(tmp.home, "inbox");
	fs.mkdirSync(home, { recursive: true });
	if (keys) fs.writeFileSync(path.join(home, "live-keys.json"), JSON.stringify(keys));
	const clock = { at: START };
	const timers = fakeTimers(clock);
	const fetches = [];
	const server = createServer({
		home,
		webDir: path.join(tmp.home, "web"),
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [] },
		now: () => new Date(clock.at),
		pusher: createPusher({ dir: path.join(home, "push"), sink: path.join(tmp.home, "push.jsonl"), now: () => clock.at }),
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		env: { OMO_ORG_HOME: path.join(tmp.home, "org"), INBOX_ORG_MODEL_SINK: tmp.home, INBOX_ORG_LAUNCH_SINK: path.join(tmp.home, "launches.jsonl") },
		fetchImpl: async (url, init = {}) => {
			fetches.push({ url, method: init.method ?? "GET" });
			return new Response(JSON.stringify({ name: "auth_tokens/eph-1" }), { status: 200, headers: { "content-type": "application/json" } });
		},
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	const base = `http://127.0.0.1:${port}`;
	return { tmp, home, clock, timers, server, fetches, base, n: 0 };
}

async function postJson(ctx, p, body) {
	const res = await fetch(ctx.base + p, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" }, body: JSON.stringify(body) });
	return { status: res.status, body: await res.json() };
}

/** Resolves once the server holds a watch open (its 25 s timer is armed). */
async function watchHeld(ctx) {
	while (![...ctx.timers.timers.values()].some((timer) => timer.ms === WATCH_MS)) await ctx.timers.armed();
}

function releaseWatches(ctx) {
	for (const [id, timer] of [...ctx.timers.timers]) {
		if (timer.ms !== WATCH_MS) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
	}
}

test("POST /api/live/vendor without a key chooses webspeech with its limits and contacts no vendor", async (t) => {
	const ctx = await withServer(t);
	const out = await postJson(ctx, "/api/live/vendor", { convId: "c1" });
	assert.equal(out.status, 200);
	assert.equal(out.body.vendor, "webspeech");
	assert.deepEqual(Object.keys(out.body.limits).sort(), ["idleEndMin", "maxSessionMin", "rate"]);
	assert.deepEqual(ctx.fetches, []);
});

test("a posted turn comes back in the conversation", async (t) => {
	const ctx = await withServer(t);
	const posted = await postJson(ctx, "/api/live/turns", { convId: "c2", turnId: "u1", role: "owner", via: "voice", text: "안녕", final: true });
	assert.equal(posted.status, 200);
	assert.equal(posted.body.seq, 1);
	const res = await fetch(`${ctx.base}/api/live/conversation/c2`);
	const conversation = await res.json();
	assert.deepEqual(conversation.turns.map((turn) => [turn.turnId, turn.role, turn.text]), [["u1", "owner", "안녕"]]);
	const bad = await postJson(ctx, "/api/live/turns", { convId: "../x", turnId: "u1", text: "a" });
	assert.equal(bad.status, 400);
	assert.equal(bad.body.code, "bad_conv");
});

test("a held watch is answered vendorAllowed:false right after policy.set takes its vendor off the allow list", async (t) => {
	const ctx = await withServer(t);
	assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: "i1", verb: "registry.init", args: INIT })).body.ok, true);
	const watch = postJson(ctx, "/api/live/watch", { convId: "w1", vendor: "webspeech" });
	await watchHeld(ctx);
	const value = ["gemini-live"];
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "policy", id: "voice.allowed" }, choice: JSON.stringify(value) })).body;
	const set = await postJson(ctx, "/api/org/cmd", { commandId: "p1", verb: "policy.set", args: { key: "voice.allowed", value }, confirm: token });
	assert.equal(set.body.ok, true);
	assert.deepEqual((await watch).body, { vendorAllowed: false });
});

test("closing the server answers a held watch and leaves no timer", async (t) => {
	const ctx = await withServer(t);
	const watch = postJson(ctx, "/api/live/watch", { convId: "w2", vendor: "webspeech" });
	await watchHeld(ctx);
	const closing = ctx.server.close();
	assert.deepEqual((await watch).body, { vendorAllowed: true });
	await closing;
	assert.deepEqual([...ctx.timers.timers.values()], []);
	assert.deepEqual(ctx.server.scheduler.pending(), []);
});

test("the gemini-live adapter reaches the vendor only through the server's fetch: no call for the choice, one token request for the start", async (t) => {
	const ctx = await withServer(t, { keys: { gemini: "test-gemini-key" } });
	const page = (url, init) => fetch(ctx.base + url, { ...init, headers: { ...init.headers, "x-inbox": "1" } });
	const choice = await postJson(ctx, "/api/live/vendor", { convId: "g1" });
	assert.equal(choice.body.vendor, "gemini-live");
	assert.deepEqual(ctx.fetches, []);

	const watch = postJson(ctx, "/api/live/watch", { convId: "g1", vendor: "gemini-live" });
	await watchHeld(ctx);
	const sockets = [];
	class StubSocket {
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			this.sent = [];
			sockets.push(this);
		}

		send(text) {
			this.sent.push(text);
		}

		close() {
			this.readyState = 3;
		}
	}
	class StubContext {
		constructor() {
			this.sampleRate = 48000;
			this.audioWorklet = { addModule: async () => {} };
		}

		createMediaStreamSource() {
			return { connect() {} };
		}

		close() {}
	}
	const vendor = createVendor("gemini-live", {
		fetch: page,
		now: () => 0,
		setTimer: () => 0,
		clearTimer: () => {},
		getUserMedia: async () => ({ getTracks: () => [] }),
		AudioContext: StubContext,
		AudioWorkletNode: class {
			constructor() {
				this.port = {};
			}

			disconnect() {}
		},
		WebSocket: StubSocket,
	});
	const errors = [];
	vendor.on((event) => {
		if (event.type === "error") errors.push(event.code);
	});
	await vendor.start({ convId: "g1", instructions: "", tools: [], voice: null, limits: choice.body.limits });
	assert.deepEqual(errors, []);
	assert.equal(ctx.fetches.length, 1);
	assert.match(ctx.fetches[0].url, /generativelanguage\.googleapis\.com\/.*auth_tokens/);
	assert.equal(ctx.fetches[0].method, "POST");
	assert.equal(sockets.length, 1);
	assert.match(sockets[0].url, /access_token=auth_tokens%2Feph-1$/);
	await vendor.stop();
	releaseWatches(ctx);
	assert.deepEqual((await watch).body, { vendorAllowed: true });
});
