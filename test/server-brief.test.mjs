import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";

const START = Date.parse("2026-12-06T09:00:00Z");
const TAILNET = { "x-forwarded-for": "100.64.0.50", "tailscale-user-login": "owner@example.com" };

async function withServer(t) {
	const tmp = makeTmpHome("inbox-brief-server-");
	const server = createServer({
		home: tmp.home,
		webDir: tmp.home,
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [], owner: "owner@example.com", summary: { enabled: false } },
		now: () => new Date(START),
		setTimer: () => 0,
		clearTimer: () => {},
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	return `http://127.0.0.1:${port}`;
}

async function post(base, route, body, headers = {}) {
	const res = await fetch(base + route, {
		method: "POST",
		headers: { "content-type": "application/json", "x-inbox": "1", ...headers },
		body: JSON.stringify(body),
	});
	return { status: res.status, body: await res.json() };
}

async function brief(base, headers = {}) {
	const res = await fetch(`${base}/api/brief`, { headers });
	return { status: res.status, body: await res.json() };
}

test("a session records a deferred item, the phone reads it in the brief and closes it", async (t) => {
	const base = await withServer(t);
	assert.equal((await post(base, "/api/threads/s1/meta", { title: "브리핑 작업" })).status, 200);

	assert.deepEqual(await post(base, "/api/threads/s1/deferred", { text: "음성 붙이기" }, TAILNET), { status: 403, body: { error: "forbidden" } });
	assert.deepEqual(await post(base, "/api/threads/s1/deferred", { text: " " }), { status: 400, body: { error: "bad_input" } });
	const created = await post(base, "/api/threads/s1/deferred", { text: "음성 붙이기" });
	assert.equal(created.status, 200);
	assert.match(created.body.deferId, /^d-\d{6}-[a-z0-9]{6}$/);

	const before = await brief(base, TAILNET);
	assert.equal(before.status, 200);
	const deferred = before.body.parts.find((part) => part.key === "deferred");
	assert.equal(deferred.line, "미뤄 둔 일: 1건.");
	assert.equal(deferred.items[0].deferId, created.body.deferId);
	assert.equal(deferred.items[0].href, "/s/s1");
	assert.match(before.body.text, /\n미뤄 둔 일: 1건\.\n- 음성 붙이기\. 브리핑 작업, \d+월 \d+일\.$/);
	assert.equal(before.body.at, new Date(START).toISOString());

	assert.deepEqual(await post(base, `/api/deferred/${created.body.deferId}/done`, {}, TAILNET), { status: 200, body: { ok: true } });
	assert.deepEqual(await post(base, `/api/deferred/${created.body.deferId}/done`, {}), { status: 200, body: { ok: true } });
	assert.deepEqual(await post(base, "/api/deferred/d-000000-nothere/done", {}), { status: 404, body: { error: "not_found" } });
	assert.deepEqual(await post(base, `/api/deferred/${created.body.deferId}/done`, { by: "robot" }), { status: 400, body: { error: "bad_input" } });
	const after = await brief(base);
	assert.equal(after.body.parts.find((part) => part.key === "deferred").line, "미뤄 둔 일: 없음.");
});

test("a question waiting on the owner shows as a decision with a link to its message", async (t) => {
	const base = await withServer(t);
	await post(base, "/api/threads/s2/meta", { title: "질문 세션" });
	const created = await post(base, "/api/threads/s2/items", {
		kind: "question",
		policy: "needs-you",
		dedupeKey: "q:1",
		raw: { request: { requestId: "r1", questions: [{ id: "q1", header: "방식", question: "어느 쪽으로 할까요?", options: [{ label: "A" }, { label: "B" }] }] } },
		meta: null,
	});
	assert.equal(created.status, 200);
	const { body } = await brief(base);
	const decisions = body.parts.find((part) => part.key === "decisions");
	assert.equal(decisions.line, "내 결정 기다림: 1건.");
	assert.equal(decisions.items[0].href, `/s/s2#${created.body.item.itemId}`);
	assert.match(decisions.items[0].text, /^질문, 질문 세션\. .+ 방금\.$/);
});
