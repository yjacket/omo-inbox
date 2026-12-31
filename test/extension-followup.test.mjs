import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createDelivery } from "../extension/inbox/delivery.ts";
import { createInbox } from "../extension/inbox/core.ts";
import { createThreads } from "../src/threads.mjs";
import { createStore } from "../src/store.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const FOLLOW = { tier: "both", form: "split", why: "viewed", guess: "unclear", reason: "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요", contract: "결론 한 줄 먼저.\n선택지별 영향과 선호 관계." };

function counters() {
	let value = 0;
	return (length) => (++value).toString(36).padStart(length, "0").slice(-length);
}

test("real thread and board follow-up mailbox writers reach delivery callbacks intact", async (t) => {
	const { home, cleanup } = makeTmpHome("inbox-extension-followup-");
	t.after(cleanup);
	const threads = createThreads({ home, now: () => new Date("2026-10-24T12:00:00Z"), randomId: counters(), isLive: () => false, isRecent: () => false });
	const { item } = threads.createItem("s1", { kind: "question", policy: "needs-you" });
	threads.writeAnswerMailbox(item.itemId, null, { type: "followup", ...FOLLOW });

	const store = createStore({
		dataDir: path.join(home, "data"),
		inboxDir: path.join(home, "mailbox"),
		now: () => new Date("2026-10-24T12:00:00Z"),
		rand: counters(),
	});
	const srcDir = path.join(home, "source");
	fs.mkdirSync(srcDir, { recursive: true });
	fs.writeFileSync(path.join(srcDir, "index.html"), "<html></html>");
	fs.mkdirSync(path.join(home, "data"), { recursive: true });
	const board = store.create({
		identity: { product: { key: "p", name: "P" }, feature: { key: "f", branch: "main", worktree: "work" }, session: { id: "s1" } },
		title: "Review",
		srcDir,
		files: ["index.html"],
	});
	store.writeFollowupMailbox(board.summary.id, { ...FOLLOW, tier: "session" });
	const calls = [];
	const delivery = createDelivery({
		home,
		sessionId: "s1",
		getItem: async () => null,
		post: async () => ({ ok: true }),
		pi: {},
		followup: async (id) => calls.push({ type: "card", id }),
		demand: async (payload) => calls.push({ type: "session", payload }),
	});
	await delivery.drain();

	assert.deepEqual(calls, [
		{ type: "session", payload: { v: 1, type: "followup", proposalId: board.summary.id, ...FOLLOW, tier: "session" } },
		{ type: "card", id: item.itemId },
		{ type: "session", payload: { v: 1, type: "followup", itemId: item.itemId, ...FOLLOW } },
	]);
});

function boardHarness(waiting, { timeoutMinutes = 1, startAt = Date.parse("2026-10-24T12:00:00Z") } = {}) {
	const { home, cleanup } = makeTmpHome("inbox-board-wake-");
	let clock = startAt;
	let snapshot = waiting;
	let failure = null;
	const sent = [];
	const events = [];
	const handlers = new Map();
	const timers = [];
	const pi = {
		on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
		sendMessage(message, opts) { sent.push({ message, opts }); },
		events: { on() {}, emit(channel, data) { events.push({ channel, data }); } },
	};
	const ctx = {
		mode: "tui",
		cwd: "C:/work",
		hasUI: true,
		getAskUserSettings: () => ({ timeoutMinutes }),
		sessionManager: { getSessionId: () => "s1" },
		ui: { setStatus() {} },
	};
	const inbox = createInbox(pi, {
		home,
		env: { OMO_INBOX_HOME: home, INBOX_URL: "http://127.0.0.1:4387" },
		now: () => clock,
		timer: { setInterval(fn, ms) { const timer = { fn, ms }; timers.push(timer); return timer; }, clearInterval() {} },
		spawn: () => ({ on() {}, unref() {} }),
		fetch: async (url) => {
			if (String(url).includes("/api/here") && failure === "throw") throw new Error("fetch failed");
			if (String(url).includes("/api/here") && failure === "500") return { ok: false, status: 500, json: async () => ({}) };
			if (String(url).includes("/api/here")) return { ok: true, json: async () => ({ footer: "", waiting: snapshot }) };
			return { ok: true, json: async () => ({ items: [] }) };
		},
	});
	return {
		home, sent, events, cleanup,
		async start() { for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx); },
		async refresh() { await inbox.status(false); },
		advance(ms) { clock += ms; },
		setWaiting(value) { snapshot = value; },
		setFailure(value) { failure = value; },
		stop() { inbox.stop(); },
	};
}

const mine = (id, since, extra = {}) => ({ id, title: id, status: "mine", since, ...extra });

test("no-default board gets one no-answer notice at its window and stops counting", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const s = boardHarness([mine("b1", new Date(now).toISOString())], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(60_000);
	await s.refresh();
	assert.match(s.sent[0].message.content, /\[omo-inbox\] 답이 없습니다/);
	assert.doesNotMatch(s.sent[0].message.content, /답이 없으면.*진행/);
	assert.match(s.sent[0].message.content, /아직 진행하지 마세요/);
	assert.equal(s.events.filter((e) => e.channel === "wake_source_state").at(-1).data.activeCount, 0);
	await s.refresh();
	assert.equal(s.sent.length, 1);
});

test("shown default notifies once at proceedAt and not again after it passes", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const due = new Date(now + 60_000).toISOString();
	const s = boardHarness([mine("b2", new Date(now - 60_000).toISOString(), { defaultText: "권장안", proceedAt: due })], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(59_000);
	await s.refresh();
	assert.equal(s.sent.length, 0);
	s.advance(1_000);
	await s.refresh();
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0].message.content, /진행 시각입니다/);
	assert.match(s.sent[0].message.content, /보여 준 기본값\(.+\)으로 진행하고 .+ reply /);
	await s.refresh();
	assert.equal(s.sent.length, 1);
	s.setWaiting([]);
	await s.refresh();
	assert.equal(s.sent.length, 1);
});

test("unshown default gets one not-delivered notice and an already-past proceed time is suppressed at start", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const s = boardHarness([mine("b3", new Date(now).toISOString(), { defaultText: "권장안", proceedAt: null })], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(60_000);
	await s.refresh();
	assert.match(s.sent[0].message.content, /기본값이 아직 전달되지 않았습니다/);
	assert.match(s.sent[0].message.content, /진행하지 말고 오너의 답을 기다리세요/);
	await s.refresh();
	assert.equal(s.sent.length, 1);
	const past = boardHarness([mine("b4", new Date(now - 120_000).toISOString(), { defaultText: "권장안", proceedAt: new Date(now - 1).toISOString() })], { startAt: now });
	t.after(() => { past.stop(); past.cleanup(); });
	await past.start();
	await past.refresh();
	assert.equal(past.sent.length, 0);
});

test("a failed deadline refresh at proceedAt sends no proceed notice until a fresh read shows the board", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const due = new Date(now + 60_000).toISOString();
	const s = boardHarness([mine("b5", new Date(now - 60_000).toISOString(), { defaultText: "권장안", proceedAt: due })], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(60_000);
	for (const failure of ["throw", "500"]) {
		s.setFailure(failure);
		await s.refresh();
		assert.equal(s.sent.length, 0);
	}
	s.setFailure(null);
	await s.refresh();
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0].message.content, /진행 시각입니다/);
});

test("a successful refresh with an empty wait list after a failed one sends no proceed notice", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const due = new Date(now + 60_000).toISOString();
	const s = boardHarness([mine("b6", new Date(now - 60_000).toISOString(), { defaultText: "권장안", proceedAt: due })], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(60_000);
	s.setFailure("throw");
	await s.refresh();
	assert.equal(s.sent.length, 0);
	s.setFailure(null);
	s.setWaiting([]);
	await s.refresh();
	assert.equal(s.sent.length, 0);
});

test("an owner answer before proceedAt sends no proceed notice after proceedAt passes", async (t) => {
	const now = Date.parse("2026-10-24T12:00:00Z");
	const due = new Date(now + 60_000).toISOString();
	const s = boardHarness([mine("b7", new Date(now - 60_000).toISOString(), { defaultText: "권장안", proceedAt: due })], { startAt: now });
	t.after(() => { s.stop(); s.cleanup(); });
	await s.start();
	s.advance(30_000);
	s.setWaiting([]);
	await s.refresh();
	s.advance(30_000);
	await s.refresh();
	assert.equal(s.sent.length, 0);
});

