import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInbox } from "../extension/inbox/core.ts";

const session = "s-followup";

async function setup({ child = false, response, fetchError = false } = {}) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "inbox-followup-switch-"));
	const home = path.join(root, "home");
	const commands = new Map();
	const calls = [];
	const handlers = new Map();
	const pi = {
		on(name, handler) { handlers.set(name, handler); },
		registerCommand(name, config) { commands.set(name, config); },
	};
	const ctx = {
		mode: "tui",
		hasUI: true,
		sessionManager: {
			getSessionId: () => session,
			getParentSessionId: () => child ? "parent" : null,
		},
		ui: { notify(text) { calls.push({ type: "notify", text }); } },
	};
	const handle = createInbox(pi, {
		home,
		source: root,
		agentDir: path.join(root, "agent"),
		packageMode: true,
		env: {},
		fetch: async (url, options = {}) => {
			calls.push({ type: "fetch", url: String(url), options });
			if (fetchError) throw new Error("offline");
			return {
				ok: true,
				status: 200,
				json: async () => response,
			};
		},
		timer: { setInterval: () => 1, clearInterval() {} },
	});
	await handlers.get("session_start")({}, ctx);
	const command = commands.get("followup");
	calls.length = 0;
	return {
		calls,
		async run(args) { await command.handler(args, ctx); },
		close() { handle.stop(); return fs.rm(root, { recursive: true, force: true }); },
	};
}

function state(rewrite, rewriteSource, autoProceed, proceedSource) {
	return {
		rewrite: { on: rewrite, source: rewriteSource },
		autoProceed: { on: autoProceed, source: proceedSource },
	};
}

test("followup command prints all switch state/source combinations", async (t) => {
	const cases = [
		[true, "policy", true, "policy", "다시 정리: 켬(공통) · 자율 진행: 켬(공통)"],
		[true, "policy", false, "session", "다시 정리: 켬(공통) · 자율 진행: 끔(이 세션)"],
		[false, "session", true, "policy", "다시 정리: 끔(이 세션) · 자율 진행: 켬(공통)"],
		[false, "session", false, "session", "다시 정리: 끔(이 세션) · 자율 진행: 끔(이 세션)"],
	];
	for (const [rewrite, rewriteSource, proceed, proceedSource, expected] of cases) {
		await t.test(expected, async () => {
			const s = await setup({ response: state(rewrite, rewriteSource, proceed, proceedSource) });
			await s.run("");
			assert.deepEqual(s.calls.filter((call) => call.type === "notify").map((call) => call.text), [expected]);
			await s.close();
		});
	}
});

test("followup command POSTs each switch form exactly", async (t) => {
	for (const [args, body] of [
		["rewrite on", { rewrite: true }],
		["rewrite off", { rewrite: false }],
		["rewrite policy", { rewrite: null }],
		["proceed on", { autoProceed: true }],
		["proceed off", { autoProceed: false }],
		["proceed policy", { autoProceed: null }],
	]) {
		await t.test(args, async () => {
			const s = await setup({ response: state(true, "session", false, "policy") });
			await s.run(args);
			const post = s.calls.find((call) => call.type === "fetch");
			assert.equal(post.options.method, "POST");
			assert.equal(post.url, `http://127.0.0.1:4387/api/threads/${session}/followup`);
			assert.deepEqual(JSON.parse(post.options.body), body);
			await s.close();
		});
	}
});

test("followup command reports usage for bad arguments", async () => {
	const s = await setup();
	await s.run("rewrite maybe");
	assert.deepEqual(s.calls.filter((call) => call.type === "notify").map((call) => call.text), ["사용법: /followup [rewrite|proceed] [on|off|policy]"]);
	await s.close();
});

test("followup command avoids server calls in child sessions", async () => {
	const s = await setup({ child: true });
	await s.run("");
	assert.deepEqual(s.calls.filter((call) => call.type === "notify").map((call) => call.text), ["이 세션은 inbox에 올라가지 않습니다"]);
	assert.equal(s.calls.some((call) => call.type === "fetch"), false);
	await s.close();
});

test("followup command reports server errors", async () => {
	const s = await setup({ fetchError: true });
	await s.run("");
	assert.deepEqual(s.calls.filter((call) => call.type === "notify").map((call) => call.text), ["inbox 서버에 연결하지 못했습니다"]);
	await s.close();
});
