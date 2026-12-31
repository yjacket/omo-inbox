import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { contract } from "../src/followup.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";
import { identityFor } from "../src/identity.mjs";
import { safeSegment } from "../src/paths.mjs";

// 11:00 in the owner's time zone, outside the quiet hours.
const START = Date.parse("2026-10-17T02:00:00Z");
const MINUTE = 60_000;
const TAILNET = { "x-forwarded-for": "100.64.0.50", "tailscale-user-login": "owner@example.com" };
const PREFIX = "🙋 다시 정리했어요: ";
const VIEWED = "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요";

async function withServer(t, { tmp = makeTmpHome("inbox-followup-"), clock = { at: START }, cleanup = true } = {}) {
	const pushes = [];
	const intervals = [];
	const timers = [];
	const server = createServer({
		home: tmp.home,
		webDir: path.join(tmp.home, "web"),
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [] },
		env: { ...process.env, OMO_ORG_HOME: path.join(tmp.home, "org") },
		now: () => new Date(clock.at),
		setTimer: (fn) => timers.push(fn),
		clearTimer: () => {},
		setEvery(fn, ms) {
			const handle = { fn, ms, cleared: false, unrefed: false, unref: () => (handle.unrefed = true) };
			intervals.push(handle);
			return handle;
		},
		clearEvery: (handle) => (handle.cleared = true),
		pusher: { publicKey: "k", subscribe() {}, unsubscribe() {}, notifyOne: async () => {}, notify: async (payload) => pushes.push(payload) },
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		if (cleanup) tmp.cleanup();
	});
	const ctx = { tmp, home: tmp.home, server, clock, pushes, intervals, timers, base: `http://127.0.0.1:${port}` };
	// One sweep `minutes` after START, with the session live at that moment.
	ctx.tickAt = async (minutes, session = "s1") => {
		clock.at = START + minutes * MINUTE;
		await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(tmp.home)}&session=${session}`);
		intervals[0].fn();
	};
	return ctx;
}

async function post(ctx, p, body, headers = {}) {
	const res = await fetch(ctx.base + p, {
		method: "POST",
		headers: { "content-type": "application/json", "x-inbox": "1", ...headers },
		body: JSON.stringify(body),
	});
	const out = { status: res.status, body: await res.json() };
	await ctx.server.drain();
	return out;
}

async function getItem(ctx, itemId, headers = {}) {
	return (await fetch(`${ctx.base}/api/items/${itemId}`, { headers })).json();
}

const modelText = (extra = {}) =>
	JSON.stringify({
		kind: "question",
		headline: "저장 방식을 정해 주세요",
		context: "저장 작업 중",
		body: "A안은 빠르고 B안은 느립니다",
		ask: "A안으로 할까요?",
		options: [],
		ifNoAnswer: null,
		terms: [],
		title: null,
		next: null,
		...extra,
	});

/** An open question the phone was told about at START and the owner viewed a minute later. */
async function viewedQuestion(ctx, recommended = true) {
	await post(ctx, "/api/threads/s1/meta", { title: "저장 방식", cwd: ctx.home });
	const { body } = await post(ctx, "/api/threads/s1/items", {
		kind: "question",
		policy: "needs-you",
		dedupeKey: "q:r1",
		raw: {
			request: {
				requestId: "r1",
				questions: [{ id: "q1", header: "방식", question: "어느 쪽으로 할까요?", options: [{ label: recommended ? "A안 (권장)" : "A안", description: "빠름" }, { label: "B안", description: "느림" }], multiSelect: false }],
				waitForAnswer: true,
				required: false,
				timeoutMs: 60 * MINUTE,
				askedAt: START,
			},
		},
		meta: null,
	});
	const itemId = body.item.itemId;
	ctx.server.threads.markPushed(itemId);
	ctx.clock.at = START + MINUTE;
	await post(ctx, "/api/threads/s1/read", { seq: 99 }, TAILNET);
	return itemId;
}

function mailbox(ctx, session = "s1") {
	const dir = path.join(ctx.home, "mailbox", safeSegment(session));
	return fs.existsSync(dir) ? fs.readdirSync(dir).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))) : [];
}

function makeBoard(ctx, name) {
	const dir = path.join(ctx.home, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "board.json"),
		JSON.stringify({
			title: "테스트 보드",
			sections: [{ title: "화면", cards: [{ title: name, frames: [["로그인 화면", "screen.svg"]] }] }],
			questions: [{ id: "q1", text: "어떻게?", options: [{ value: "a", label: "A안" }, { value: "b", label: "B안" }] }],
		}),
	);
	fs.writeFileSync(path.join(dir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
	return dir;
}

async function submitBoard(ctx, name) {
	const srcDir = makeBoard(ctx, name);
	const identity = await identityFor(srcDir, {});
	const { body } = await post(ctx, "/api/proposals", { identity: { ...identity, session: { id: "s1", file: null } }, title: `보드 ${name}`, srcDir, force: true });
	return body.summary.id;
}

test("the sweep runs on one unref'd 60 s interval that close clears", async (t) => {
	const ctx = await withServer(t);
	assert.equal(ctx.intervals.length, 1);
	assert.equal(ctx.intervals[0].ms, 60_000);
	assert.equal(ctx.intervals[0].unrefed, true);
	await ctx.server.close();
	assert.equal(ctx.intervals[0].cleared, true);
});

test("a viewed question gets one mailbox file, then one push for its follow-up summary", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx);
	await ctx.tickAt(4);
	assert.deepEqual(mailbox(ctx), []);
	await ctx.tickAt(7);
	await ctx.tickAt(8);
	assert.deepEqual(mailbox(ctx), [{ v: 1, type: "followup", itemId, tier: "card", form: "split", why: "viewed", guess: "unclear", reason: VIEWED, contract: contract("split") }]);
	assert.deepEqual(ctx.pushes, []);

	const invalid = await post(ctx, `/api/items/${itemId}/summary`, { text: "not json", followup: true });
	assert.equal(invalid.body.ok, false);
	assert.equal("repairRequest" in invalid.body, false);
	const rewrite = await post(ctx, `/api/items/${itemId}/summary`, {
		text: modelText({ headline: "B안을 권합니다", ask: "권장: B안", conflict: "A안은 원복 원칙을 해칩니다", alternative: "B안" }),
		model: "m",
		followup: true,
	});
	assert.equal(rewrite.body.ok, true);
	assert.equal(rewrite.body.summary.headline, "B안을 권합니다");
	const rewritten = (await getItem(ctx, itemId)).summary.summary;
	assert.doesNotMatch(rewritten.body, /권장:\s*A안/);
	assert.equal(ctx.pushes.length, 1);
	assert.deepEqual((await getItem(ctx, itemId)).summary.followup, { form: "split", why: "viewed", guess: "unclear", reason: VIEWED });
	assert.equal(ctx.pushes[0].body, `${VIEWED} B안을 권합니다 권장: B안`);
	assert.equal(ctx.pushes[0].itemId, itemId);
});

test("a question without a session recommendation accepts a newly recommended option", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx, false);
	await ctx.tickAt(7);
	const result = await post(ctx, `/api/items/${itemId}/summary`, {
		text: modelText({ headline: "B안을 권합니다", ask: "권장: B안" }),
		model: "m",
		followup: true,
	});
	assert.equal(result.body.ok, true);
	assert.equal(ctx.pushes.length, 1);
});

test("the item carries its follow-up request for the session only, until the rewrite is stored", async (t) => {
	const ctx = await withServer(t);
	const owner = path.join(ctx.home, "org", "office", "owner");
	fs.mkdirSync(owner, { recursive: true });
	fs.writeFileSync(
		path.join(owner, "profile.json"),
		JSON.stringify({ v: 1, updatedAt: START, preferences: [{ text: "간결한 답을 좋아함", evidence: ["e1"] }], corrections: [{ text: "표는 싫어함", evidence: ["e2"] }] }),
	);
	const itemId = await viewedQuestion(ctx);
	assert.equal("followupRequest" in (await getItem(ctx, itemId)), false);
	await ctx.tickAt(7);
	const { followupRequest } = await getItem(ctx, itemId);
	assert.equal(followupRequest.purpose, "followup");
	assert.ok(followupRequest.user.includes("- 간결한 답을 좋아함\n- 표는 싫어함"));
	assert.ok(followupRequest.user.includes(VIEWED));
	assert.equal("followupRequest" in (await getItem(ctx, itemId, TAILNET)), false);
	await post(ctx, `/api/items/${itemId}/summary`, { text: modelText(), followup: true });
	assert.equal("followupRequest" in (await getItem(ctx, itemId)), false);
});

test("a restarted server still has the request and never pushes a stored rewrite again", async (t) => {
	const tmp = makeTmpHome("inbox-followup-");
	const clock = { at: START };
	const first = await withServer(t, { tmp, clock, cleanup: false });
	const itemId = await viewedQuestion(first);
	await first.tickAt(7);
	await first.server.close();
	const second = await withServer(t, { tmp, clock, cleanup: false });
	assert.equal((await getItem(second, itemId)).followupRequest.purpose, "followup");
	await post(second, `/api/items/${itemId}/summary`, { text: modelText(), followup: true });
	assert.equal(second.pushes.length, 1);
	await second.server.close();
	const third = await withServer(t, { tmp, clock });
	await post(third, `/api/items/${itemId}/summary`, { text: modelText(), followup: true });
	assert.deepEqual(third.pushes, []);
});

test("a plain summary never uses the follow-up title, and a follow-up post without a follow-up is refused", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx);
	const refused = await post(ctx, `/api/items/${itemId}/summary`, { text: modelText(), followup: true });
	assert.equal(refused.status, 409);
	assert.equal(refused.body.error, "no_followup");
	await ctx.tickAt(7);
	const plain = await post(ctx, `/api/items/${itemId}/summary`, { text: modelText(), simpler: true });
	assert.equal(plain.body.ok, true);
	assert.deepEqual(ctx.pushes, []);
});

test("an answered question or a hidden thread gets no follow-up push", async (t) => {
	for (const settle of [
		(ctx, itemId) => post(ctx, `/api/items/${itemId}/close`, { reason: "answered" }),
		(ctx) => post(ctx, "/api/threads/s1/hide", { hidden: true }, TAILNET),
	]) {
		const ctx = await withServer(t);
		const itemId = await viewedQuestion(ctx);
		await ctx.tickAt(7);
		assert.equal(mailbox(ctx).length, 1);
		assert.equal((await settle(ctx, itemId)).status, 200);
		assert.equal((await post(ctx, `/api/items/${itemId}/summary`, { text: modelText(), followup: true })).body.ok, true);
		assert.deepEqual(ctx.pushes, []);
	}
});

test("a Review revised within 30 minutes of its session follow-up uses the follow-up title, others keep theirs", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "one");
	const other = await submitBoard(ctx, "two");
	ctx.clock.at = START + MINUTE;
	await post(ctx, `/api/p/${id}/viewed`, {}, TAILNET);
	await ctx.tickAt(7);
	assert.deepEqual(mailbox(ctx), [{ v: 1, type: "followup", proposalId: id, tier: "session", form: "split", why: "viewed", guess: "unclear", reason: VIEWED, contract: contract("split") }]);
	ctx.pushes.length = 0;
	ctx.clock.at = START + 37 * MINUTE;
	await post(ctx, `/api/p/${id}/revise`, { srcDir: makeBoard(ctx, "one-r2"), note: "짧게 고쳤습니다" });
	await post(ctx, `/api/p/${other}/revise`, { srcDir: makeBoard(ctx, "two-r2") });
	ctx.clock.at += MINUTE;
	await post(ctx, `/api/p/${id}/revise`, { srcDir: makeBoard(ctx, "one-r3") });
	assert.deepEqual(ctx.pushes.map(({ title }) => title), [`${PREFIX}보드 one`, "수정본 2 · 보드 two", "수정본 3 · 보드 one"]);
	assert.equal(ctx.pushes[0].body, `${VIEWED} 짧게 고쳤습니다`);
});

test("a follow-up push only opens the card: no one-tap answer for the old recommendation", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx);
	await ctx.tickAt(7);
	await post(ctx, `/api/items/${itemId}/summary`, { text: modelText({ headline: "A안을 권합니다", ask: "A안으로 할까요?", conflict: "A안은 원복 원칙을 해칩니다", alternative: "B안" }), model: "m", followup: true });
	const pushed = ctx.pushes.filter((entry) => String(entry.title).startsWith(PREFIX));
	assert.equal(pushed.length, 1);
	assert.equal(pushed[0].rec, undefined);
	assert.deepEqual(pushed[0].actions, [{ action: "open", title: "열기" }]);
});

test("the session's next final after a session follow-up is its restatement: link, follow-up summary and follow-up push", async (t) => {
	const ctx = await withServer(t);
	await post(ctx, "/api/threads/s1/meta", { title: "배포 방식", cwd: ctx.home });
	const first = (await post(ctx, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:m1", raw: { final: "A안과 B안 중 어느 쪽으로 할까요?" }, meta: null })).body.item.itemId;
	ctx.server.threads.markPushed(first);
	ctx.clock.at = START + 7 * MINUTE;
	ctx.server.threads.addFollowup(first, { why: "viewed", guess: "unclear", form: "split", reason: VIEWED, tier: "session" });
	ctx.clock.at = START + 8 * MINUTE;
	const created = (await post(ctx, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:m2", raw: { final: "다시 정리한 결정입니다. B안을 권합니다. 어느 쪽으로 할까요?" }, meta: null })).body;
	const restated = created.item.itemId;
	assert.equal(created.item.meta.restates, first);
	assert.equal(created.item.meta.followup.reason, VIEWED);
	assert.equal(created.summaryRequest.purpose, "followup");
	assert.match(created.summaryRequest.system, /결론 한 줄 먼저/);
	await post(ctx, `/api/items/${restated}/summary`, { text: modelText({ headline: "결론: B안을 권합니다", conflict: "A안은 원복 원칙을 해칩니다", alternative: "B안: 일부만 먼저" }), model: "m" });
	const item = await getItem(ctx, restated);
	assert.equal(item.summary.followup.reason, VIEWED);
	assert.equal(item.summary.summary.conflict, "A안은 원복 원칙을 해칩니다");
	for (const fire of ctx.timers.splice(0)) fire();
	await ctx.server.drain();
	const pushed = ctx.pushes.filter((entry) => entry.itemId === restated);
	assert.equal(pushed.length, 1);
	assert.ok(pushed[0].title.startsWith(PREFIX));
	assert.ok(pushed[0].body.startsWith(VIEWED));
	assert.equal(pushed[0].rec, undefined);
	const later = (await post(ctx, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:m3", raw: { final: "다른 일입니다." }, meta: null })).body.item;
	assert.equal(later.meta?.restates, undefined);
});

test("a Review default is refused for its shown title and under the loaded org policy", async (t) => {
	const ctx = await withServer(t);
	const srcDir = makeBoard(ctx, "deploy-order");
	const identity = await identityFor(srcDir, {});
	const id = (await post(ctx, "/api/proposals", { identity: { ...identity, session: { id: "s1", file: null } }, title: "배포 순서 정하기", srcDir, force: true })).body.summary.id;
	const titled = await post(ctx, `/api/p/${id}/revise`, { srcDir, default: "문구를 짧게 고치기", kind: "plain", session: "s1" });
	assert.deepEqual([titled.status, titled.body.error], [400, "owner_only"]);
	const other = await submitBoard(ctx, "wording");
	fs.mkdirSync(path.join(ctx.home, "org"), { recursive: true });
	fs.writeFileSync(path.join(ctx.home, "org", "policy.json"), JSON.stringify({ decision: { owner: ["spend", "irreversible", "public", "hire", "retire", "merge", "goal_change", "budget_change", "plain"], tap: ["spend", "irreversible", "public"] } }));
	const refused = await post(ctx, `/api/p/${other}/revise`, { srcDir: path.join(ctx.home, "wording"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" });
	assert.deepEqual([refused.status, refused.body.error], [400, "owner_only"]);
});

test("a Review view marks a default shown only for the newest revision the page names", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "views-rev");
	assert.equal((await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "views-rev"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" })).status, 200);
	assert.equal((await post(ctx, `/api/p/${id}/viewed`, { rev: 1 }, TAILNET)).body.proceedAt, null);
	assert.equal((await post(ctx, `/api/p/${id}/viewed`, {}, TAILNET)).body.proceedAt, null);
	const offered = (await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET)).body;
	assert.equal(offered.proceedAt, null);
	assert.equal(Date.parse(offered.offer), START + 60 * MINUTE);
	const shown = (await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "page" }, TAILNET)).body.proceedAt;
	assert.equal(Date.parse(shown), START + 60 * MINUTE);
	assert.equal((await post(ctx, `/api/p/${id}/shown`, { rev: 1, source: "page" }, TAILNET)).status, 400);
});

test("a stored proceed time does not move when vetoMin changes afterwards", async (t) => {
	const ctx = await withServer(t);
	const policy = path.join(ctx.home, "org", "policy.json");
	fs.mkdirSync(path.dirname(policy), { recursive: true });
	fs.writeFileSync(policy, JSON.stringify({ tz: "+09:00", nudge: { vetoMin: 60, quiet: "auto" } }));
	const id = await submitBoard(ctx, "views-policy");
	assert.equal((await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "views-policy"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" })).status, 200);
	const first = (await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "page" }, TAILNET)).body.proceedAt;
	assert.equal(Date.parse(first), START + 60 * MINUTE);
	fs.writeFileSync(policy, JSON.stringify({ tz: "+09:00", nudge: { vetoMin: 90, quiet: "auto" } }));
	assert.equal((await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "page" }, TAILNET)).body.proceedAt, first);
	assert.equal((await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET)).body.proceedAt, first);
});

test("a viewed final that asks gets a session follow-up on the item, through the sweep, and its next final is the restatement", async (t) => {
	const ctx = await withServer(t);
	await post(ctx, "/api/threads/s1/meta", { title: "배포 방식", cwd: ctx.home });
	const first = (await post(ctx, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:m1", raw: { final: "A안과 B안 중 어느 쪽으로 할까요?" }, meta: null })).body.item.itemId;
	ctx.server.threads.markPushed(first);
	ctx.server.threads.setNext(first, { state: "ask" });
	ctx.clock.at = START + MINUTE;
	await post(ctx, "/api/threads/s1/read", { seq: 99 }, TAILNET);
	await ctx.tickAt(7);
	const item = await getItem(ctx, first);
	assert.equal(item.followups.length, 1);
	assert.equal(item.followups[0].tier, "session");
	assert.deepEqual(mailbox(ctx).map((entry) => [entry.type, entry.itemId, entry.tier]), [["followup", first, "session"]]);
	assert.equal(fs.existsSync(path.join(ctx.home, "data", "board-followups.json")), false);
	const restated = (await post(ctx, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:m2", raw: { final: "다시 정리한 결정입니다." }, meta: null })).body.item;
	assert.equal(restated.meta.restates, first);
});

test("a display receipt never stores a time earlier than the one its push promised, even after the policy is lowered", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "promise");
	const org = path.join(ctx.home, "org");
	fs.mkdirSync(org, { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 90 } }));
	assert.equal((await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "promise"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" })).status, 200);
	const pushed = ctx.pushes.find((entry) => entry.shown?.proposalId === id);
	assert.equal(pushed.shown.proceedAt, new Date(START + 90 * MINUTE).toISOString());
	assert.match(pushed.body, /^답이 없으면 12:30에/);
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 60 } }));
	ctx.clock.at = START + MINUTE;
	const receipt = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "display", proceedAt: pushed.shown.proceedAt }, TAILNET);
	assert.equal(receipt.body.proceedAt, new Date(START + 90 * MINUTE).toISOString());
	const here = await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.home)}&session=s1`)).json();
	assert.equal(here.waiting.find((entry) => entry.id === id).proceedAt, new Date(START + 90 * MINUTE).toISOString());
});

test("a page that confirms first still never stores or shows a time earlier than the phone push promised", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "promise-page");
	const org = path.join(ctx.home, "org");
	fs.mkdirSync(org, { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 90 } }));
	await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "promise-page"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" });
	const promised = new Date(START + 90 * MINUTE).toISOString();
	assert.equal(ctx.pushes.find((entry) => entry.shown?.proposalId === id).shown.proceedAt, promised);
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 60 } }));
	ctx.clock.at = START + MINUTE;
	const viewed = await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET);
	assert.equal(viewed.body.offer, promised);
	const page = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "page", proceedAt: viewed.body.offer }, TAILNET);
	assert.equal(page.body.proceedAt, promised);
	const phone = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "display", proceedAt: promised }, TAILNET);
	assert.equal(phone.body.proceedAt, promised);
	const legacy = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "display" }, TAILNET);
	assert.equal(legacy.body.proceedAt, promised);
});

test("a display receipt without a time, arriving first after the policy was lowered, still stores the promised time", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "promise-legacy");
	const org = path.join(ctx.home, "org");
	fs.mkdirSync(org, { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 90 } }));
	await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "promise-legacy"), default: "문구를 짧게 고치기", kind: "plain", session: "s1" });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { vetoMin: 60 } }));
	ctx.clock.at = START + MINUTE;
	const receipt = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "display" }, TAILNET);
	assert.equal(receipt.body.proceedAt, new Date(START + 90 * MINUTE).toISOString());
});

test("a Review revised after its session follow-up pushes and returns the reason only for that revision", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "followup-reason");
	ctx.clock.at = START + MINUTE;
	await post(ctx, `/api/p/${id}/viewed`, { rev: 1 }, TAILNET);
	await ctx.tickAt(7);
	ctx.clock.at = START + 10 * MINUTE;
	const revised = await post(ctx, `/api/p/${id}/revise`, { srcDir: makeBoard(ctx, "followup-reason-r2"), note: "짧게 고쳤습니다", session: "s1" });
	assert.equal(revised.status, 200);
	assert.equal(ctx.pushes.at(-1).title, `${PREFIX}보드 followup-reason`);
	assert.ok(ctx.pushes.at(-1).body.startsWith(`${VIEWED} `));
	assert.ok(ctx.pushes.at(-1).body.endsWith("짧게 고쳤습니다"));
	const latest = await (await fetch(`${ctx.base}/api/p/${id}`)).json();
	assert.equal(latest.followupReason, VIEWED);

	ctx.clock.at = START + 41 * MINUTE;
	await post(ctx, `/api/p/${id}/revise`, { srcDir: makeBoard(ctx, "followup-reason-r3"), note: "다시 수정" });
	const olderFollowupRevision = await (await fetch(`${ctx.base}/api/p/${id}`)).json();
	assert.equal(olderFollowupRevision.followupReason, undefined);
});

test("a Review follow-up reason precedes its default line and location in the push", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "followup-default");
	ctx.clock.at = START + MINUTE;
	await post(ctx, `/api/p/${id}/viewed`, { rev: 1 }, TAILNET);
	await ctx.tickAt(7);
	ctx.clock.at = START + 10 * MINUTE;
	const srcDir = makeBoard(ctx, "followup-default-r2");
	const revised = await post(ctx, `/api/p/${id}/revise`, { srcDir, default: "문구를 짧게 고치기", kind: "plain", session: "s1" });
	assert.equal(revised.status, 200);
	assert.equal(ctx.pushes.at(-1).body, `${VIEWED} 답이 없으면 12:10에 문구를 짧게 고치기로 진행해요 followup-default · -`);
});

test("a later follow-up demand does not hide the reason of the Review revision that answered the earlier one", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "reason-kept");
	ctx.clock.at = START + MINUTE;
	await post(ctx, `/api/p/${id}/viewed`, { rev: 1 }, TAILNET);
	await ctx.tickAt(7);
	ctx.clock.at = START + 10 * MINUTE;
	await post(ctx, `/api/p/${id}/revise`, { srcDir: makeBoard(ctx, "reason-kept-r2"), note: "짧게 고쳤습니다", session: "s1" });
	ctx.clock.at = START + 11 * MINUTE;
	await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET);
	const records = path.join(ctx.home, "data", "board-followups.json");
	const data = JSON.parse(fs.readFileSync(records, "utf8"));
	data.boards[id].push({ at: new Date(START + 52 * MINUTE).toISOString(), why: "viewed", guess: "unclear", form: "short", reason: "길어서 답하기 어려워 보여 짧게 줄였어요" });
	fs.writeFileSync(records, JSON.stringify(data));
	ctx.clock.at = START + 53 * MINUTE;
	const latest = await (await fetch(`${ctx.base}/api/p/${id}`)).json();
	assert.equal(latest.followupReason, VIEWED);
});

test("the first rewrite of a question with a marked recommendation stores only the rewrite's recommendation", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx);
	await ctx.tickAt(7);
	const posted = await post(ctx, `/api/items/${itemId}/summary`, { text: modelText({ headline: "B안을 권합니다", body: "B안을 권합니다.", ask: "B안으로 할까요? 권장: B안", conflict: "A안은 원복 원칙을 해칩니다", alternative: "A안은 나중에" }), model: "m", followup: true });
	assert.equal(posted.body.ok, true);
	const item = await getItem(ctx, itemId);
	assert.ok(item.summary.followup);
	assert.equal(item.summary.summary.body.includes("권장: A안"), false, item.summary.summary.body);
});

test("asking a rewritten question card to be simpler keeps it a follow-up with no session recommendation inserted", async (t) => {
	const ctx = await withServer(t);
	const itemId = await viewedQuestion(ctx);
	await ctx.tickAt(7);
	await post(ctx, `/api/items/${itemId}/summary`, { text: modelText({ headline: "B안을 권합니다", body: "B안은 되돌리기 쉽습니다.", ask: "B안으로 할까요? 권장: B안", conflict: "A안은 원복 원칙을 해칩니다", alternative: "A안은 나중에" }), model: "m", followup: true });
	const simpler = await post(ctx, `/api/items/${itemId}/summary`, { text: modelText({ headline: "B안이 쉬워요", body: "B안은 되돌리기 쉬워요.", ask: "B안으로 할까요? 권장: B안", conflict: "A안은 원복이 어려워요", alternative: "A안은 나중에" }), model: "m", simpler: true });
	assert.equal(simpler.body.ok, true);
	const item = await getItem(ctx, itemId);
	assert.ok(item.summary.followup, "still a follow-up summary");
	assert.equal(item.summary.summary.body.includes("권장: A안"), false, item.summary.summary.body);
	assert.equal(item.summary.summary.conflict, "A안은 원복이 어려워요");
});

test("follow-up API inherits policy and accepts only boolean or null overrides", async (t) => {
	const ctx = await withServer(t);
	const route = "/api/threads/s1/followup";
	const get = async () => (await fetch(ctx.base + route)).json();
	assert.deepEqual(await get(), {
		rewrite: { on: true, source: "policy", policy: true },
		autoProceed: { on: true, source: "policy", policy: true },
	});
	const saved = await post(ctx, route, { rewrite: false }, TAILNET);
	assert.equal(saved.status, 200);
	assert.deepEqual(saved.body.rewrite, { on: false, source: "session", policy: true });
	const cleared = await post(ctx, route, { rewrite: null }, TAILNET);
	assert.deepEqual(cleared.body.rewrite, { on: true, source: "policy", policy: true });
	assert.equal((await post(ctx, route, { autoProceed: "off" }, TAILNET)).status, 400);
	assert.equal((await post(ctx, route, { unknown: false }, TAILNET)).body.error, "bad_input");
	const org = path.join(ctx.home, "org");
	fs.mkdirSync(org, { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ followup: { rewrite: false } }));
	assert.deepEqual((await get()).rewrite, { on: false, source: "policy", policy: false });
});

test("auto-proceed off refuses a default before storing the Review revision", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "proceed-off-revise");
	await post(ctx, "/api/threads/s1/followup", { autoProceed: false }, TAILNET);
	const refused = await post(ctx, `/api/p/${id}/revise`, {
		srcDir: makeBoard(ctx, "proceed-off-revise-r2"),
		default: "문구를 짧게 고치기",
		kind: "plain",
		session: "s1",
	});
	assert.equal(refused.status, 400);
	assert.deepEqual(refused.body, { error: "auto_proceed_off" });
	assert.equal((await (await fetch(`${ctx.base}/api/p/${id}`)).json()).summary.rev, 1);
});

test("turning auto-proceed off clears Review times until a new confirmation", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "proceed-off-times");
	const revised = await post(ctx, `/api/p/${id}/revise`, {
		srcDir: makeBoard(ctx, "proceed-off-times-r2"),
		default: "문구를 짧게 고치기",
		kind: "plain",
		session: "s1",
	});
	assert.equal(revised.status, 200);
	const promised = ctx.pushes.find((entry) => entry.shown?.proposalId === id).shown.proceedAt;
	const shown = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "display", proceedAt: promised }, TAILNET);
	assert.equal(shown.body.proceedAt, promised);
	const off = await post(ctx, "/api/threads/s1/followup", { autoProceed: false }, TAILNET);
	assert.deepEqual(off.body.autoProceed, { on: false, source: "session", policy: true });
	const viewedOff = await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET);
	assert.equal(viewedOff.body.proceedAt, null);
	assert.equal(viewedOff.body.offer, null);
	const hereOff = await (await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.home)}&session=s1`)).json();
	assert.equal(hereOff.waiting.find((entry) => entry.id === id)?.proceedAt, null);
	await post(ctx, "/api/threads/s1/followup", { autoProceed: true }, TAILNET);
	const viewedOn = await post(ctx, `/api/p/${id}/viewed`, { rev: 2 }, TAILNET);
	assert.equal(viewedOn.body.proceedAt, null);
	assert.ok(viewedOn.body.offer);
	const confirmed = await post(ctx, `/api/p/${id}/shown`, { rev: 2, source: "page", proceedAt: viewedOn.body.offer }, TAILNET);
	assert.equal(confirmed.body.proceedAt, viewedOn.body.offer);
});

test("a revise without --session still follows the Review owner's autoProceed switch", async (t) => {
	const ctx = await withServer(t);
	const id = await submitBoard(ctx, "switch-owner");
	assert.equal((await post(ctx, "/api/threads/s1/followup", { autoProceed: false }, TAILNET)).status, 200);
	const refused = await post(ctx, `/api/p/${id}/revise`, { srcDir: path.join(ctx.home, "switch-owner"), default: "문구를 짧게 고치기", kind: "plain" });
	assert.deepEqual([refused.status, refused.body.error], [400, "auto_proceed_off"]);
});

test("the session itself can set its switches from the machine, as the /followup command does", async (t) => {
	const ctx = await withServer(t);
	const set = await post(ctx, "/api/threads/s1/followup", { rewrite: false });
	assert.equal(set.status, 200);
	assert.deepEqual(set.body.rewrite, { on: false, source: "session", policy: true });
	const read = await (await fetch(`${ctx.base}/api/threads/s1/followup`)).json();
	assert.deepEqual(read, { rewrite: { on: false, source: "session", policy: true }, autoProceed: { on: true, source: "policy", policy: true } });
});
