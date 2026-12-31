import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createFollowupSweep } from "../src/followup-sweep.mjs";
import { createThreads } from "../src/threads.mjs";
import { createStore } from "../src/store.mjs";
import { createViews } from "../src/views.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const MINUTE = 60000;
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const policy = { tz: "+00:00", nudge: { minGapMin: 45, maxPerDay: 6, vetoMin: 60, quiet: null } };

function fixture({ items = ["question"], boards = [], logCount = 0, hidden = false, routine = null, live = () => true } = {}) {
	const temp = makeTmpHome("followup-sweep-");
	let at = NOW - 50 * MINUTE;
	const now = () => new Date(at);
	const threads = createThreads({ home: temp.home, now, isLive: () => true });
	const store = createStore({ dataDir: path.join(temp.home, "data"), inboxDir: path.join(temp.home, "mailbox"), now });
	const views = createViews({ file: path.join(temp.home, "data", "views.json"), now });
	threads.setMeta("session-a", { hidden });
	const created = items.map((kind, index) => {
		const item = threads.createItem("session-a", {
			kind,
			policy: kind === "question" || kind === "permission" ? "needs-you" : "quiet",
			raw: kind === "question" ? { request: { askedAt: at, timeoutMs: 60 * MINUTE } } : { text: "최종 답" },
		}).item;
		threads.markPushed(item.itemId, at);
		if (kind === "turn") threads.setNext(item.itemId, { state: "ask" });
		if (kind === "question" && index > 0) at += 1000;
		return item;
	});
	const orgHomeDir = path.join(temp.home, "org");
	const log = path.join(orgHomeDir, "office", "owner", "followups.jsonl");
	if (logCount) {
		fs.mkdirSync(path.dirname(log), { recursive: true });
		fs.writeFileSync(log, Array.from({ length: logCount }, () => JSON.stringify({ at: new Date(NOW).toISOString(), source: "dori", target: "other" })).join("\n") + "\n");
	}
	const boardIds = boards.map(({ kind = "decision", title = "선택" }, index) => {
		const srcDir = path.join(temp.home, `board-src-${index}`);
		fs.mkdirSync(srcDir, { recursive: true });
		fs.writeFileSync(path.join(srcDir, "board.json"), JSON.stringify({
			title, sections: [{ title: "화면", cards: [{ title: "카드", frames: [["프레임", "screen.svg"]] }] }],
			questions: [{ id: "q1", text: "어떻게 할까요?", options: [{ value: "yes", label: "예" }, { value: "no", label: "아니요" }] }],
		}));
		fs.writeFileSync(path.join(srcDir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
		const result = store.create({
			identity: {
				product: { key: "test", name: "테스트", remote: null },
				feature: { key: `test#${index}`, branch: "test", worktree: temp.home },
				session: { id: "session-a", file: null },
			},
			title, srcDir, files: ["board.json", "screen.svg"], force: true, kind,
		});
		return result.summary.id;
	});
	const lockClock = { at: 0, pauses: 0 };
	const sweep = createFollowupSweep({
		home: temp.home, threads, store, views, live,
		loadPolicy: () => policy, loadRoutine: () => routine,
		nowMs: () => at,
		orgHomeDir,
		// The shared-log lock waits on this clock, never on real time.
		lockWait: { waitMs: 100, clock: () => lockClock.at, pause: (ms) => { lockClock.at += ms; lockClock.pauses += 1; } },
	});
	return {
		temp, threads, store, views, sweep, created, boardIds, orgHomeDir, log, lockClock,
		setTime(value) { at = value; },
	};
}

function itemOf(f, index = 0) {
	return f.threads.getThread("session-a").items[index];
}

test("viewed question creates a card action and records it", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.setTime(NOW);
	const [action] = f.sweep.tick();
	assert.equal(action.kind, "question");
	assert.equal(action.tier, "card");
	assert.equal(action.why, "viewed");
	assert.equal(action.request, undefined);
	assert.equal(itemOf(f).followups.length, 1);
	assert.match(fs.readFileSync(f.log, "utf8"), /"source":"inbox"/);
});

test("rewrite off skips that session without a follow-up record", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	const second = f.threads.createItem("session-b", {
		kind: "question",
		policy: "needs-you",
		raw: { request: { askedAt: NOW - 50 * MINUTE, timeoutMs: 60 * MINUTE } },
	}).item;
	f.threads.markPushed(second.itemId, NOW - 50 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.threads.markRead("session-b", 99);
	f.setTime(NOW);
	const sweep = createFollowupSweep({
		home: f.temp.home, threads: f.threads, store: f.store, views: f.views, live: () => true,
		loadPolicy: () => policy, nowMs: () => NOW, orgHomeDir: f.orgHomeDir,
		switchLookup: (sid) => ({ rewrite: { on: sid !== "session-a" } }),
	});
	const actions = sweep.tick();
	assert.deepEqual(actions.map((action) => action.session), ["session-b"]);
	assert.deepEqual(itemOf(f).followups, []);
	assert.equal(f.threads.getItem(second.itemId).followups.length, 1);
});

test("final ask skipped by another answer creates a session-only action", (t) => {
	const f = fixture({ items: ["turn", "question"] });
	t.after(f.temp.cleanup);
	const turn = itemOf(f);
	f.setTime(NOW - 20 * MINUTE);
	f.threads.answer(itemOf(f, 1).itemId, { text: "아직 모르겠어요" }, { text: "아직 모르겠어요" });
	f.setTime(NOW);
	const [action] = f.sweep.tick();
	assert.equal(action.targetId, turn.itemId);
	assert.equal(action.kind, "final-ask");
	assert.equal(action.tier, "session");
	assert.equal(action.request, undefined);
});

test("a restating item shares its source follow-up count and forms", (t) => {
	const f = fixture({ items: [] });
	t.after(f.temp.cleanup);
	const source = f.threads.createItem("session-a", {
		kind: "question", policy: "needs-you", raw: { request: { askedAt: NOW - 60 * MINUTE, timeoutMs: 60 * MINUTE } },
	}).item;
	f.threads.markPushed(source.itemId, NOW - 50 * MINUTE);
	f.threads.addFollowup(source.itemId, { at: new Date(NOW - 50 * MINUTE).toISOString(), why: "late", guess: "too_long", form: "short", reason: "첫째", tier: "card" });
	f.threads.close(source.itemId, "resolved");
	const restated = f.threads.createItem("session-a", {
		kind: "question", policy: "needs-you", raw: { request: { askedAt: NOW - 60 * MINUTE, timeoutMs: 60 * MINUTE } },
		meta: { restates: source.itemId },
	}).item;
	f.threads.markPushed(restated.itemId, NOW - 50 * MINUTE);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.setTime(NOW);
	const actions = f.sweep.tick();
	const action = actions.find((entry) => entry.targetId === restated.itemId);
	assert.equal(action.targetId, restated.itemId);
	assert.equal(action.form, "split");
	assert.equal(f.threads.getItem(restated.itemId).followups.length, 1);
	assert.equal(actions.filter((entry) => entry.targetId === restated.itemId).length, 1);
	assert.equal(f.sweep.tick().some((entry) => entry.targetId === restated.itemId), false);
});

test("two restatements inherit the whole chain's follow-up limit", (t) => {
	const f = fixture({ items: [] });
	t.after(f.temp.cleanup);
	let previous = null;
	let total = 0;
	for (const [offset, nextOffset] of [[0, 7], [7, 53], [53, 99]]) {
		const item = f.threads.createItem("session-a", {
			kind: "turn", policy: "quiet", raw: { text: "최종 답" },
			...(previous ? { meta: { restates: previous.itemId } } : {}),
		}).item;
		f.threads.setNext(item.itemId, { state: "ask" });
		f.threads.markPushed(item.itemId, NOW + offset * MINUTE);
		if (previous) f.threads.close(previous.itemId, "resolved");
		f.setTime(NOW + (nextOffset - 6) * MINUTE);
		f.threads.markRead("session-a", 99);
		f.setTime(NOW + nextOffset * MINUTE);
		const actions = f.sweep.tick().filter((entry) => entry.targetId === item.itemId);
		if (nextOffset === 99) assert.equal(actions.length, 0);
		else assert.equal(actions.length, 1, `sweep at +${nextOffset}`);
		total += f.threads.getItem(item.itemId).followups?.length ?? 0;
		previous = item;
	}
	assert.equal(total, 2);
});

test("latency uses the newest 60 answers by answer time", (t) => {
	const f = fixture({ items: [] });
	t.after(f.temp.cleanup);
	for (let i = 0; i < 60; i++) {
		const item = f.threads.createItem("session-a", { kind: "question", policy: "needs-you", raw: {} }).item;
		f.threads.markPushed(item.itemId, NOW - 20 * MINUTE);
		f.setTime(NOW);
		f.threads.answer(item.itemId, { text: "ok" }, { text: "ok" });
	}
	const fReviews = fixture({ items: [], boards: Array.from({ length: 60 }, () => ({})) });
	t.after(fReviews.temp.cleanup);
	for (const id of fReviews.boardIds) {
		fReviews.setTime(NOW - 90 * MINUTE);
		fReviews.store.revise(id, { srcDir: path.join(fReviews.temp.home, `board-src-${fReviews.boardIds.indexOf(id)}`), files: ["board.json", "screen.svg"], session: { id: "session-a" } });
		fReviews.setTime(NOW - 75 * MINUTE);
		fReviews.store.feedback(id, { rev: 2, verdict: "approve" });
	}
	const mixedLatency = createFollowupSweep({
		home: f.temp.home, threads: f.threads, store: fReviews.store, views: f.views,
		live: () => true, loadPolicy: () => policy, nowMs: () => NOW, orgHomeDir: f.orgHomeDir,
	});
	assert.equal(mixedLatency.latency(), 20);
});

test("question length and captured askedAt use the original request", (t) => {
	const f = fixture({ items: [] });
	t.after(f.temp.cleanup);
	const item = f.threads.createItem("session-a", {
		kind: "question", policy: "needs-you",
		raw: { request: { askedAt: NOW - 61 * MINUTE, timeoutMs: 60 * MINUTE, questions: [{ id: "q1", header: "Header", question: "q".repeat(602), options: [{ label: "A" }, { label: "B" }], multiSelect: false }] } },
	}).item;
	f.threads.markPushed(item.itemId, NOW - 10 * MINUTE);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.setTime(NOW);
	const [action] = f.sweep.tick();
	assert.equal(action.guess, "too_long");
	assert.equal(action.form, "short");
	assert.equal(action.targetId, item.itemId);
	const late = fixture({ items: [] });
	t.after(late.temp.cleanup);
	const lateItem = late.threads.createItem("session-a", {
		kind: "question", policy: "needs-you",
		raw: { request: { askedAt: NOW - 61 * MINUTE, timeoutMs: 60 * MINUTE } },
	}).item;
	late.threads.markPushed(lateItem.itemId, NOW - 10 * MINUTE);
	late.setTime(NOW);
	assert.equal(late.sweep.tick().find((entry) => entry.targetId === lateItem.itemId)?.why, "late");
});

test("a viewed decision Review with a hidden owner thread is excluded", (t) => {
	const f = fixture({ items: [], boards: [{}], live: (session) => session === "session-a" });
	t.after(f.temp.cleanup);
	const id = f.boardIds[0];
	f.setTime(NOW - 6 * MINUTE);
	f.views.mark(id);
	f.threads.setMeta("session-a", { hidden: true });
	f.setTime(NOW);
	assert.deepEqual(f.sweep.tick(), []);
});

test("viewed mine board creates a session action", (t) => {
	const f = fixture({ items: [], boards: [{}] });
	t.after(f.temp.cleanup);
	const id = f.boardIds[0];
	f.setTime(NOW - 6 * MINUTE);
	f.views.mark(id);
	f.setTime(NOW);
	const [action] = f.sweep.tick();
	assert.equal(action.kind, "board");
	assert.equal(action.tier, "session");
	assert.ok(fs.existsSync(path.join(f.temp.home, "data", "board-followups.json")));
});

test("hidden threads, report boards, and permissions are excluded", (t) => {
	const f = fixture({ hidden: true, items: ["permission", "question"], boards: [{ kind: "report" }] });
	t.after(f.temp.cleanup);
	assert.deepEqual(f.sweep.targets(), []);
});

test("quiet hours suppress due actions", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	const quiet = { ...policy, nudge: { ...policy.nudge, quiet: { from: "11:00", to: "13:00" } } };
	const sweep = createFollowupSweep({ home: f.temp.home, threads: f.threads, store: f.store, views: f.views, live: () => true, loadPolicy: () => quiet, nowMs: () => NOW, orgHomeDir: f.orgHomeDir });
	assert.deepEqual(sweep.tick(), []);
});

test("third follow-up is suppressed", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	const id = itemOf(f).itemId;
	f.threads.addFollowup(id, { at: new Date(NOW - 120 * MINUTE).toISOString(), why: "viewed", guess: "unclear", form: "short", reason: "첫째", tier: "card" });
	f.threads.addFollowup(id, { at: new Date(NOW - 60 * MINUTE).toISOString(), why: "viewed", guess: "unclear", form: "split", reason: "둘째", tier: "card" });
	assert.deepEqual(f.sweep.tick(), []);
});

test("closed timed-out question is excluded", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	f.threads.close(itemOf(f).itemId, "expired");
	assert.deepEqual(f.sweep.targets(), []);
});

test("board past latency without another signal is not due", (t) => {
	const f = fixture({ items: [], boards: [{}] });
	t.after(f.temp.cleanup);
	assert.deepEqual(f.sweep.tick(), []);
});

test("closed decision boards contribute revised push-to-feedback latency", (t) => {
	const f = fixture({ items: [], boards: [{}, {}, {}, {}, {}] });
	t.after(f.temp.cleanup);
	for (const id of f.boardIds) {
		f.setTime(NOW - 30 * MINUTE);
		f.store.revise(id, { srcDir: path.join(f.temp.home, `board-src-${f.boardIds.indexOf(id)}`), files: ["board.json", "screen.svg"], session: { id: "session-a" } });
		f.setTime(NOW - 10 * MINUTE);
		f.store.feedback(id, { rev: 2, verdict: "approve" });
		f.store.close(id, { summary: "완료" });
	}
	assert.equal(f.sweep.latency(), 20);
});

test("six shared log entries today suppress another action", (t) => {
	const f = fixture({ logCount: 6 });
	t.after(f.temp.cleanup);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.setTime(NOW);
	assert.deepEqual(f.sweep.tick(), []);
	assert.equal(itemOf(f).followups?.length ?? 0, 0);
});

test("a held fresh shared-log lock prevents recording and returning an action", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 99);
	f.setTime(NOW);
	const lock = path.join(path.dirname(f.log), "followups.lock");
	fs.mkdirSync(lock, { recursive: true });
	fs.utimesSync(lock, new Date(NOW), new Date(NOW));
	f.lockClock.at = NOW;
	assert.deepEqual(f.sweep.tick(), []);
	assert.equal(itemOf(f).followups?.length ?? 0, 0);
	assert.ok(f.lockClock.pauses >= 4, "the sweep waited for the lock before giving up");
	assert.equal(fs.existsSync(f.log) && fs.readFileSync(f.log, "utf8").trim() !== "", false);
});

test("a thread read from before the item was shown is not a view of it", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markRead("session-a", 0);
	f.setTime(NOW);
	const [action] = f.sweep.tick();
	assert.equal(action.why, "late");
});

test("answering another Review that is no longer waiting counts as acting elsewhere", (t) => {
	const f = fixture({ boards: [{}] });
	t.after(f.temp.cleanup);
	f.setTime(NOW - 15 * MINUTE);
	f.store.feedback(f.boardIds[0], { rev: 1, verdict: "approve" });
	f.setTime(NOW);
	const action = f.sweep.tick().find((entry) => entry.kind === "question");
	assert.equal(action.why, "elsewhere");
});

test("an owner answer in another session counts as acting elsewhere", (t) => {
	const f = fixture();
	t.after(f.temp.cleanup);
	f.setTime(NOW - 15 * MINUTE);
	const other = f.threads.createItem("session-b", { kind: "turn", policy: "quiet", raw: { text: "다른 세션" } }).item;
	f.threads.answer(other.itemId, { text: "좋아요" }, { text: "좋아요" });
	f.setTime(NOW);
	const action = f.sweep.tick().find((entry) => entry.targetId === f.created[0].itemId);
	assert.equal(action.why, "elsewhere");
});

test("a read that covered the item before its push is a view of it", (t) => {
	const f = fixture({ items: ["turn"] });
	t.after(f.temp.cleanup);
	f.setTime(NOW - 7 * MINUTE);
	const item = f.threads.createItem("session-a", { kind: "turn", policy: "quiet", raw: { text: "다시 묻는 최종 답" } }).item;
	f.threads.setNext(item.itemId, { state: "ask" });
	f.threads.markRead("session-a", 99);
	f.setTime(NOW - 6 * MINUTE);
	f.threads.markPushed(item.itemId, NOW - 6 * MINUTE);
	f.setTime(NOW);
	const action = f.sweep.tick().find((entry) => entry.targetId === item.itemId);
	assert.equal(action?.why, "viewed");
});

test("a Review view from before its last revise is not a view of the revision", (t) => {
	const f = fixture({ items: [], boards: [{}] });
	t.after(f.temp.cleanup);
	const id = f.boardIds[0];
	f.setTime(NOW - 20 * MINUTE);
	f.views.mark(id);
	f.setTime(NOW - 15 * MINUTE);
	const src = path.join(f.temp.home, "board-src-0");
	f.store.revise(id, { srcDir: src, files: ["board.json", "screen.svg"] });
	f.setTime(NOW);
	assert.deepEqual(f.sweep.tick(), []);
});
