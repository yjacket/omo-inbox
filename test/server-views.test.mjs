import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";
import { createStore } from "../src/store.mjs";

const START = Date.parse("2026-10-17T00:00:00Z");
const TAILNET = { "x-forwarded-for": "100.64.0.50", "tailscale-user-login": "owner@example.com" };
const UNKNOWN = { "x-forwarded-for": "100.64.0.77" };

async function withServer(t) {
	const tmp = makeTmpHome("inbox-views-");
	const srcDir = path.join(tmp.home, "board");
	fs.mkdirSync(srcDir, { recursive: true });
	fs.writeFileSync(path.join(srcDir, "board.json"), JSON.stringify({ title: "선택", sections: [{ title: "화면", cards: [{ title: "카드", frames: [["프레임", "screen.svg"]] }] }] }));
	fs.writeFileSync(path.join(srcDir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
	const { summary } = createStore({ dataDir: path.join(tmp.home, "data"), inboxDir: path.join(tmp.home, "mailbox"), now: () => new Date(START) }).create({
		identity: { product: { key: "test", name: "시험", remote: null }, feature: { key: "test#1", branch: "test", worktree: tmp.home }, session: { id: "s1", file: null } },
		title: "선택", srcDir, files: ["board.json", "screen.svg"], force: true,
	});
	const server = createServer({
		home: tmp.home,
		webDir: path.join(tmp.home, "web"),
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: ["100.64.0.9"] },
		now: () => new Date(START),
		setTimer: () => 0,
		clearTimer: () => {},
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	return { home: tmp.home, base: `http://127.0.0.1:${port}`, id: summary.id };
}

function viewed(ctx, headers, id = ctx.id) {
	return fetch(`${ctx.base}/api/p/${id}/viewed`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-inbox": "1", ...headers },
		body: "{}",
	});
}

test("POST /api/p/<id>/viewed with feedback access records the view in views.json", async (t) => {
	const ctx = await withServer(t);
	const res = await viewed(ctx, TAILNET);
	assert.equal(res.status, 200);
	assert.deepEqual(await res.json(), { ok: true, proceedAt: null, offer: null });
	const saved = JSON.parse(fs.readFileSync(path.join(ctx.home, "data", "views.json"), "utf8"));
	assert.equal(saved.views[ctx.id], new Date(START).toISOString());
});

test("POST /api/p/<id>/viewed without feedback access is 403 and writes no views.json", async (t) => {
	const ctx = await withServer(t);
	const res = await viewed(ctx, UNKNOWN);
	assert.equal(res.status, 403);
	assert.equal(fs.existsSync(path.join(ctx.home, "data", "views.json")), false);
});

test("POST /api/p/<id>/viewed for an unknown Review is 404 and writes no views.json", async (t) => {
	const ctx = await withServer(t);
	const res = await viewed(ctx, TAILNET, "p-missing");
	assert.equal(res.status, 404);
	assert.equal(fs.existsSync(path.join(ctx.home, "data", "views.json")), false);
});
