import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createServer } from "../src/server.mjs";
import { identityFor } from "../src/identity.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const WEB = path.resolve("web");
let revisionDir = 0;

function makeBoard(home, name = "board") {
	const dir = path.join(home, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "board.json"), JSON.stringify({
		title: "테스트 결정",
		sections: [{ title: "화면", cards: [{ title: "로그인", frames: [["화면", "screen.svg"]] }] }],
	}));
	fs.writeFileSync(path.join(dir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
	return dir;
}

async function setup(t, at) {
	const tmp = makeTmpHome("inbox-default-");
	const org = path.join(tmp.home, "org");
	fs.mkdirSync(org, { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ tz: "+09:00", nudge: { vetoMin: 60, quiet: "auto" } }));
	let now = at;
	const pushes = [];
	const server = createServer({
		home: tmp.home,
		webDir: WEB,
		port: 0,
		now: () => now,
		env: { ...process.env, OMO_ORG_HOME: org },
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [] },
		pusher: { publicKey: "", notify: async (message) => pushes.push(message), notifyOne: async () => {}, subscribe() {}, unsubscribe() {} },
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	const base = `http://127.0.0.1:${port}`;
	const dir = makeBoard(tmp.home);
	const identity = await identityFor(dir, {});
	const created = await fetch(`${base}/api/proposals`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-inbox": "1" },
		body: JSON.stringify({ cwd: dir, identity: { ...identity, session: { id: "owner", file: null } }, title: "결정", srcDir: dir }),
	});
	const proposalId = (await created.json()).summary.id;
	return {
		home: tmp.home,
		base,
		dir,
		id: proposalId,
		pushes,
		setNow: (value) => { now = value; },
		post: (route, body) => fetch(`${base}${route}`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-inbox": "1" },
			body: JSON.stringify(body),
		}),
	};
}

async function revise(ctx, extra = {}) {
	const dir = makeBoard(ctx.home, `r-${++revisionDir}`);
	return ctx.post(`/api/p/${ctx.id}/revise`, { srcDir: dir, default: "계속 진행", kind: "plain", ...extra });
}

test("default receipts use receipt time, page views stay immediate, and push acceptance records nothing", async (t) => {
	const ctx = await setup(t, new Date("2026-12-29T05:00:00.000Z"));
	const revised = await revise(ctx);
	assert.equal(revised.status, 200);
	const revision = (await revised.json()).summary.rev;
	const detail = await (await fetch(`${ctx.base}/api/p/${ctx.id}`, { headers: { "x-inbox": "1" } })).json();
	assert.deepEqual(detail.default, { text: "계속 진행", kind: "plain" });
	await Promise.resolve();
	await Promise.resolve();
	const push = ctx.pushes.find((message) => message.shown?.proposalId === ctx.id);
	assert.ok(push);
	assert.deepEqual(push.shown, { proposalId: ctx.id, rev: revision, proceedAt: "2026-12-29T06:00:00.000Z" });
	assert.match(push.body, /^답이 없으면 15:00에 계속 진행로 진행해요 /);
	assert.equal((await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.dir)}&session=owner`, { headers: { "x-inbox": "1" } })).json()).waiting[0].proceedAt, null);

	ctx.setNow(new Date("2026-12-29T05:10:00.000Z"));
	const receipt = await ctx.post(`/api/p/${ctx.id}/shown`, { rev: revision, source: "display" });
	assert.deepEqual(await receipt.json(), { ok: true, proceedAt: "2026-12-29T06:10:00.000Z" });
	const duplicateView = await ctx.post(`/api/p/${ctx.id}/viewed`, { rev: revision });
	assert.deepEqual(await duplicateView.json(), { ok: true, proceedAt: "2026-12-29T06:10:00.000Z", offer: null });
});

test("a 14:00 KST display receipt proceeds at 15:00 and an unshown default is null until viewed", async (t) => {
	const ctx = await setup(t, new Date("2026-12-29T05:00:00.000Z"));
	await revise(ctx);
	const revision = 2;
	await Promise.resolve();
	await Promise.resolve();
	const push = ctx.pushes.find((message) => message.shown?.proposalId === ctx.id);
	assert.match(push?.body ?? "", /^답이 없으면 15:00에/);
	assert.equal((await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.dir)}&session=owner`, { headers: { "x-inbox": "1" } })).json()).waiting[0].proceedAt, null);
	const display = await ctx.post(`/api/p/${ctx.id}/shown`, { rev: revision });
	assert.deepEqual(await display.json(), { ok: true, proceedAt: "2026-12-29T06:00:00.000Z" });
});

test("an unshown push proceeds only after the page view is reported", async (t) => {
	const ctx = await setup(t, new Date("2026-12-29T17:00:00.000Z"));
	await revise(ctx);
	const before = (await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.dir)}&session=owner`, { headers: { "x-inbox": "1" } })).json()).waiting[0];
	assert.equal(before.proceedAt, null);
	const viewed = await ctx.post(`/api/p/${ctx.id}/viewed`, { rev: 2 });
	assert.deepEqual(await viewed.json(), { ok: true, proceedAt: null, offer: "2026-12-29T18:00:00.000Z" });
	const page = await ctx.post(`/api/p/${ctx.id}/shown`, { rev: 2, source: "page" });
	assert.deepEqual(await page.json(), { ok: true, proceedAt: "2026-12-29T18:00:00.000Z" });
	const waiting = await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.dir)}&session=owner`, { headers: { "x-inbox": "1" } })).json();
	assert.equal(waiting.waiting[0].proceedAt, "2026-12-29T18:00:00.000Z");
});

test("quiet hours defer display receipts but not page views", async (t) => {
	const ctx = await setup(t, new Date("2026-12-29T17:00:00.000Z"));
	await revise(ctx);
	const revision = 2;
	const display = await ctx.post(`/api/p/${ctx.id}/shown`, { rev: revision, source: "display" });
	assert.deepEqual(await display.json(), { ok: true, proceedAt: "2026-12-30T00:00:00.000Z" });

	const other = await setup(t, new Date("2026-12-29T17:00:00.000Z"));
	await revise(other);
	const viewed = await other.post(`/api/p/${other.id}/viewed`, { rev: 2 });
	assert.deepEqual(await viewed.json(), { ok: true, proceedAt: null, offer: "2026-12-29T18:00:00.000Z" });
	const page = await other.post(`/api/p/${other.id}/shown`, { rev: 2, source: "page" });
	assert.deepEqual(await page.json(), { ok: true, proceedAt: "2026-12-29T18:00:00.000Z" });
});

test("owner-only defaults are rejected before the proposal revision is stored", async (t) => {
	const ctx = await setup(t, new Date("2026-12-29T05:00:00.000Z"));
	for (const extra of [{ kind: "merge" }, { kind: undefined }, { kind: "plain", default: "배포" }]) {
		const result = await revise(ctx, extra);
		assert.equal(result.status, 400);
		assert.equal((await result.json()).error, "owner_only");
	}
	const detail = await (await fetch(`${ctx.base}/api/p/${ctx.id}`, { headers: { "x-inbox": "1" } })).json();
	assert.equal(detail.summary.rev, 1);
	assert.equal(detail.events.some((event) => event.type === "revised"), false);
});
