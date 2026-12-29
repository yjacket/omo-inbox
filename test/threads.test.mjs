import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createThreads, statusOfItem } from "../src/threads.mjs";
import { safeSegment } from "../src/paths.mjs";

const SID = "s1";
const SID2 = "s2";
const SUPERSEDED = ["turn", "blocked", "done", "progress", "board"];
const KEPT = ["question", "permission", "notice"];

function clock(startMs = Date.parse("2026-10-04T12:00:00.000Z")) {
	let step = 0;
	return () => new Date(startMs + step++ * 60_000);
}

function counter() {
	let n = 0;
	return (len) => {
		n++;
		return n.toString(36).padStart(len, "0").slice(-len);
	};
}

function setup({ now = clock(), ...options } = {}) {
	const { home, cleanup } = makeTmpHome();
	const live = new Set();
	const recent = new Set();
	const threads = createThreads({
		home,
		now,
		randomId: counter(),
		isLive: (sid) => live.has(sid),
		isRecent: (sid) => recent.has(sid),
		...options,
	});
	return {
		home,
		cleanup,
		threads,
		restart: (extra = {}) => createThreads({ home, now, isLive: (sid) => live.has(sid), isRecent: (sid) => recent.has(sid), ...options, ...extra }),
		setLive: (sid, value) => (value ? live.add(sid) : live.delete(sid)),
		setRecent: (sid, value) => (value ? recent.add(sid) : recent.delete(sid)),
	};
}

function codeOf(fn) {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return null;
}

function mailboxDir(home, sid) {
	return path.join(home, "mailbox", safeSegment(sid));
}

function eventFiles(home, sid) {
	return fs.readdirSync(path.join(home, "data", "threads", safeSegment(sid), "events")).sort();
}

test("dedupe returns created:false for an open item with the same key", () => {
	const { home, cleanup, threads } = setup();
	try {
		const first = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		assert.equal(first.created, true);
		const again = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		assert.equal(again.created, false);
		assert.equal(again.item.itemId, first.item.itemId);
		assert.equal(threads.getThread(SID).items.length, 1);
		assert.equal(eventFiles(home, SID).filter((name) => name.endsWith("-item.json")).length, 1);
		assert.equal(codeOf(() => threads.createItem(SID, { policy: "needs-you" })).code, "bad_input");
	} finally {
		cleanup();
	}
});

test("activity supersedes turn/blocked/done/progress/board but never question, permission or notice", () => {
	const { cleanup, threads } = setup();
	try {
		const kinds = [...SUPERSEDED, ...KEPT];
		const ids = kinds.map((kind) => threads.createItem(SID, { kind, policy: "needs-you" }).item.itemId);
		const result = threads.activity(SID, "agent-start");
		assert.equal(result.superseded, SUPERSEDED.length);
		kinds.forEach((kind, index) => {
			const item = threads.getItem(ids[index]);
			if (SUPERSEDED.includes(kind)) {
				assert.equal(item.status, "closed", `${kind} should be superseded`);
				assert.equal(item.closedReason, "superseded");
			} else {
				assert.equal(item.status, "open", `${kind} should stay open`);
			}
		});
		assert.equal(threads.activity(SID, "terminal-input").superseded, 0);
		assert.equal(threads.activity(SID, "agent-start").superseded, 0);
	} finally {
		cleanup();
	}
});

test("answer on a closed item throws code closed with its reason", () => {
	const { cleanup, threads } = setup();
	try {
		const id = threads.createItem(SID, { kind: "turn", policy: "needs-you" }).item.itemId;
		threads.close(id, "superseded", null);
		const error = codeOf(() => threads.answer(id, { text: "hello" }));
		assert.ok(error);
		assert.equal(error.code, "closed");
		assert.equal(error.reason, "superseded");
		assert.equal(codeOf(() => threads.answer("i-000000-zzzzzz", {})).code, "not_found");
		assert.equal(codeOf(() => threads.getItem("i-000000-zzzzzz")).code, "not_found");
	} finally {
		cleanup();
	}
});

test("item status walks open -> answered -> delivered, and derived statusOfItem agrees", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		assert.equal(item.status, "open");
		const sent = threads.answer(item.itemId, { text: "go" });
		assert.equal(threads.getItem(item.itemId).status, "answered");
		assert.deepEqual(threads.getItem(item.itemId).deliveredIds, []);
		threads.delivered(item.itemId, sent.deliveryId, "message");
		assert.equal(threads.getItem(item.itemId).status, "delivered");
		assert.deepEqual(threads.getItem(item.itemId).deliveredIds, [sent.deliveryId]);

		const itemEvents = threads.getThread(SID).events.filter((event) => event.type === "item" || event.itemId === item.itemId);
		assert.equal(statusOfItem(itemEvents), "delivered");

		const stale = [{ type: "item", itemId: "x", kind: "question", createdAt: "2026-10-04T12:00:00.000Z" }];
		assert.equal(statusOfItem(stale, new Date("2026-10-05T11:00:00.000Z")), "open");
		assert.equal(statusOfItem(stale, new Date("2026-10-05T12:00:00.000Z")), "closed");
		assert.equal(statusOfItem([...stale, { type: "closed", itemId: "x", reason: "cancelled" }]), "closed");
	} finally {
		cleanup();
	}
});

test("question items older than 24 h are reported closed with reason expired", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const question = threads.createItem(SID, { kind: "question", policy: "needs-you" }).item;
		assert.equal(threads.getItem(question.itemId).status, "open");
		const later = restart({ now: () => new Date(Date.parse(question.createdAt) + 25 * 60 * 60 * 1000) });
		const aged = later.getItem(question.itemId);
		assert.equal(aged.status, "closed");
		assert.equal(aged.closedReason, "expired");
		assert.equal(later.list()[0].status, "ended");
		assert.equal(codeOf(() => later.answer(question.itemId, { text: "late" })).code, "closed");
	} finally {
		cleanup();
	}
});

test("list sorts needs-you first (oldest waiting first), then working, then ended, with counts", () => {
	const { cleanup, threads, setLive } = setup();
	try {
		threads.setMeta("old", { firstRequest: "old request" });
		const old = threads.createItem("old", { kind: "question", policy: "needs-you" }).item;
		threads.addSummary(old.itemId, { headline: "질문", context: "", body: "기다립니다", ask: null });

		threads.setMeta("new", { firstRequest: "new request" });
		threads.createItem("new", { kind: "question", policy: "needs-you" });

		threads.setMeta("busy", { firstRequest: "busy request" });
		setLive("busy", true);
		threads.createItem("busy", { kind: "progress", policy: "progress" });

		threads.setMeta("gone", { firstRequest: "gone request" });
		threads.createItem("gone", { kind: "turn", policy: "quiet" });

		const rows = threads.list();
		assert.deepEqual(rows.map((row) => row.session), ["old", "new", "busy", "gone"]);
		assert.deepEqual(rows.map((row) => row.status), ["needs-you", "needs-you", "working", "ended"]);
		assert.equal(rows[0].title, "요청: old request");
		assert.equal(rows[0].newest.kind, "question");
		assert.equal(rows[0].newest.itemId, threads.getThread("old").items[0].itemId);
		assert.ok(rows[0].waitingSince < rows[1].waitingSince);
		assert.deepEqual(threads.counts(), { needsYou: 2, working: 1, ended: 1, hidden: 0 });
		assert.equal(threads.list({ status: "needs-you" }).length, 2);
		assert.equal(threads.list({ status: "working" })[0].session, "busy");
		assert.equal(threads.list({ status: "ended" }).length, 1);
		assert.equal(codeOf(() => threads.list({ status: "bogus" })).code, "bad_input");

		threads.setMeta("busy", { title: "바쁜 세션", titleSource: "summary" });
		assert.equal(threads.list({ status: "working" })[0].title, "바쁜 세션");
	} finally {
		cleanup();
	}
});

test("thread status uses liveness and whether open items still ask", () => {
	const { cleanup, threads, setLive, setRecent } = setup();
	try {
		const liveFyi = threads.createItem("live-fyi", { kind: "turn", policy: "needs-you" }).item;
		setLive("live-fyi", true);
		threads.addSummary(liveFyi.itemId, { headline: "보고", context: "", body: "끝", ask: null });
		assert.equal(threads.list().find((row) => row.session === "live-fyi").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "live-fyi").off, false);
		setLive("live-fyi", false);
		assert.equal(threads.list().find((row) => row.session === "live-fyi").status, "ended");
		assert.equal(threads.counts().needsYou, 0);

		const asked = threads.createItem("asked", { kind: "turn", policy: "needs-you" }).item;
		threads.addSummary(asked.itemId, { headline: "작업", context: "", body: "완료", ask: "폴더를 직접 지워 주세요" });
		assert.equal(threads.list().find((row) => row.session === "asked").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "asked").off, true);

		threads.createItem("question", { kind: "question", policy: "needs-you" });
		assert.equal(threads.list().find((row) => row.session === "question").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "question").off, true);

		threads.createItem("_notices", { kind: "notice", policy: "needs-you" });
		assert.equal(threads.getThread("_notices").thread.status, "needs-you");
		assert.equal(threads.getThread("_notices").thread.off, false);

		const recentFyi = threads.createItem("recent-fyi", { kind: "turn", policy: "needs-you" }).item;
		setRecent("recent-fyi", true);
		const recentRow = threads.list().find((row) => row.session === "recent-fyi");
		assert.equal(recentRow.status, "needs-you");
		assert.equal(recentRow.live, true);
		assert.equal(recentRow.off, false);
		threads.close(recentFyi.itemId, "superseded");
		assert.equal(threads.list().find((row) => row.session === "recent-fyi").status, "working");
	} finally {
		cleanup();
	}
});

test("stalled finals and legacy final text remain needs-you when the session is off", () => {
	const { cleanup, threads } = setup();
	try {
		const stalled = threads.createItem("stalled", {
			kind: "turn",
			policy: "needs-you",
			raw: { final: "완료" },
			meta: { stalled: true },
		}).item;
		threads.addSummary(stalled.itemId, { headline: "완료", context: "", body: "완료", ask: null });
		assert.equal(threads.list().find((row) => row.session === "stalled").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "stalled").off, true);

		const stalledEpisode = threads.createItem("stalled-episode", {
			kind: "turn",
			policy: "needs-you",
			raw: { final: "완료" },
			meta: { episode: { closeReason: "stalled" } },
		}).item;
		threads.addSummary(stalledEpisode.itemId, { headline: "완료", context: "", body: "완료", ask: null });
		assert.equal(threads.list().find((row) => row.session === "stalled-episode").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "stalled-episode").off, true);

		const todo = threads.createItem("legacy-todo", {
			kind: "turn",
			policy: "needs-you",
			raw: { final: "…남은 폴더 정리는 다른 세션을 닫은 뒤 직접 실행해야 해요." },
		}).item;
		// a model summary from before ask carried to-dos: the to-do sits in its headline, ask is null
		threads.addSummary(todo.itemId, { headline: "폴더 정리는 다른 세션 닫은 뒤 직접 실행해야 해요", context: "", body: "이름 바꾸기는 세션을 닫은 뒤 실행하면 됩니다.", ask: null });
		assert.equal(threads.list().find((row) => row.session === "legacy-todo").status, "needs-you");
		assert.equal(threads.list().find((row) => row.session === "legacy-todo").off, true);

		// a model summary that says the work is done wins over a stray "?" or advice at the end of the raw text
		const doneReport = threads.createItem("model-done", {
			kind: "done",
			policy: "needs-you",
			raw: { final: "릴리스 초안을 썼습니다. 거기서 `git add -A`는 피하셔야 합니다. 링크: https://example.test/a?b=1" },
		}).item;
		threads.addSummary(doneReport.itemId, { headline: "릴리스 초안과 개발 사이트 준비 완료", context: "", body: "릴리스 노트 두 벌을 쓰고 개발 사이트를 띄웠습니다.", ask: null });
		assert.equal(threads.list().find((row) => row.session === "model-done").status, "ended");

		// without a model summary, the end of the final text decides
		const heuristicTodo = threads.createItem("heuristic-todo", {
			kind: "turn",
			policy: "needs-you",
			raw: { final: "정리했습니다. 남은 폴더는 직접 지워 주세요." },
		}).item;
		threads.addSummary(heuristicTodo.itemId, { headline: "정리했습니다", context: "", body: "", ask: null }, "heuristic");
		assert.equal(threads.list().find((row) => row.session === "heuristic-todo").status, "needs-you");

		const fyi = threads.createItem("legacy-fyi", { kind: "turn", policy: "needs-you", raw: { text: "두 작업 모두 끝났습니다." } }).item;
		threads.addSummary(fyi.itemId, { headline: "완료", context: "", body: "완료", ask: null });
		assert.equal(threads.list().find((row) => row.session === "legacy-fyi").status, "ended");
	} finally {
		cleanup();
	}
});

test("hidden and sessionFile metadata persist across a rebuild", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		threads.setMeta(SID, { hidden: true, sessionFile: "C:/x/s.jsonl" });
		const row = threads.list().find((entry) => entry.session === SID);
		assert.equal(row.hidden, true);
		assert.equal(threads.counts().hidden, 1);
		assert.equal(threads.counts().needsYou, 0);
		assert.equal(restart().list().find((entry) => entry.session === SID).hidden, true);
		assert.equal(restart().getThread(SID).thread.sessionFile, "C:/x/s.jsonl");
		assert.ok(item.itemId);
	} finally {
		cleanup();
	}
});

test("ended rows sort newest first", () => {
	const { cleanup, threads } = setup();
	try {
		threads.createItem(SID, { kind: "turn", policy: "quiet" });
		threads.createItem(SID2, { kind: "turn", policy: "quiet" });
		assert.deepEqual(threads.list().map((row) => row.session), [SID2, SID]);
	} finally {
		cleanup();
	}
});

test("unread counts only new non-progress items and clears after markRead", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		assert.equal(threads.list()[0].unread, 1);
		threads.markRead(SID, 1);
		assert.equal(threads.list()[0].unread, 0);

		// Machine events never make a read thread unread again.
		threads.answer(item.itemId, { text: "ok" });
		threads.addSummary(item.itemId, { headline: "요약", context: "맥락", body: "본문" });
		threads.activity(SID, "agent-start");
		threads.cache(SID, 1770000000000, 300);
		assert.equal(threads.list()[0].unread, 0);
		assert.equal(restart().list()[0].unread, 0);

		// A progress item is not a messenger message either.
		threads.createItem(SID, { kind: "progress", policy: "progress" });
		assert.equal(threads.list()[0].unread, 0);

		// A new item is unread until the next read marker.
		threads.createItem(SID, { kind: "blocked", policy: "needs-you" });
		assert.equal(threads.list()[0].unread, 1);
		threads.markRead(SID, 99);
		assert.equal(threads.list()[0].unread, 0);
	} finally {
		cleanup();
	}
});

test("answer writes the mailbox file at the C5 path with its content", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, {
			kind: "question",
			policy: "needs-you",
			raw: { request: { requestId: "r-1", questions: [] } },
		});
		const sent = threads.answer(item.itemId, { answers: { q1: { selected: ["A"] } } }, { via: "phone", client: "127.0.0.1", ua: "ua", deliveryId: "d-1" });
		const expected = path.join(mailboxDir(home, SID), `${item.itemId}-${String(sent.seq).padStart(6, "0")}.json`);
		assert.equal(sent.mailbox, expected);
		const payload = JSON.parse(fs.readFileSync(expected, "utf8"));
		assert.equal(payload.v, 1);
		assert.equal(payload.type, "item-answer");
		assert.equal(payload.itemId, item.itemId);
		assert.equal(payload.kind, "question");
		assert.equal(payload.deliveryId, "d-1");
		assert.equal(payload.requestId, "r-1");
		assert.deepEqual(payload.payload, { answers: { q1: { selected: ["A"] } } });
		assert.equal(payload.text, null);
		assert.equal(threads.getItem(item.itemId).answers[0].via, "phone");
		assert.equal(threads.getItem(item.itemId).answers[0].ua, "ua");

		const explain = threads.writeAnswerMailbox(item.itemId, null, { type: "explain" });
		assert.deepEqual(JSON.parse(fs.readFileSync(explain, "utf8")), { v: 1, type: "explain", itemId: item.itemId });
		const again = threads.writeAnswerMailbox(item.itemId, null, { type: "explain" });
		assert.notEqual(again, explain, "two explains get distinct mailbox files");
		assert.deepEqual(JSON.parse(fs.readFileSync(again, "utf8")), { v: 1, type: "explain", itemId: item.itemId });
	} finally {
		cleanup();
	}
});

test("an identical resend reuses the undelivered answer's deliveryId; a different payload does not", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		const first = threads.answer(item.itemId, { text: "계속해" });
		const again = threads.answer(item.itemId, { text: "계속해" });
		assert.equal(again.deliveryId, first.deliveryId);
		assert.equal(again.seq, first.seq);
		assert.equal(again.mailbox, first.mailbox);
		assert.equal(again.reused, true);
		assert.equal(threads.getItem(item.itemId).answers.length, 1, "no duplicate answer event");
		assert.equal(fs.readdirSync(mailboxDir(home, SID)).filter((name) => name.endsWith(".json")).length, 1);

		const different = threads.answer(item.itemId, { text: "멈춰" });
		assert.notEqual(different.deliveryId, first.deliveryId);
		assert.equal(threads.getItem(item.itemId).answers.length, 2);

		// Once the session acked it, an identical payload is a genuinely new answer.
		threads.delivered(item.itemId, first.deliveryId, "message");
		threads.delivered(item.itemId, different.deliveryId, "message");
		const afterAck = threads.answer(item.itemId, { text: "계속해" });
		assert.notEqual(afterAck.deliveryId, first.deliveryId);
	} finally {
		cleanup();
	}
});

test("permission answers carry the dialog id and the comment becomes the text", () => {
	const { home, cleanup, threads } = setup();
	try {
		const permission = threads.createItem(SID, { kind: "permission", policy: "needs-you", raw: { dialog: { id: "dg-1", title: "t", options: [] } } }).item;
		const sent = threads.answer(permission.itemId, { choice: "Allow once" }, { deliveryId: "d-2" });
		const file = path.join(mailboxDir(home, SID), `${permission.itemId}-${String(sent.seq).padStart(6, "0")}.json`);
		const payload = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(payload.dialogId, "dg-1");
		assert.equal(payload.kind, "permission");
		assert.deepEqual(payload.payload, { choice: "Allow once" });

		const question = threads.createItem(SID2, { kind: "question", policy: "needs-you" }).item;
		const withText = threads.answer(question.itemId, { comment: "다시 해 주세요" });
		const text = JSON.parse(fs.readFileSync(path.join(mailboxDir(home, SID2), `${question.itemId}-${String(withText.seq).padStart(6, "0")}.json`), "utf8"));
		assert.equal(text.text, "다시 해 주세요");
		assert.equal(text.requestId, undefined);
	} finally {
		cleanup();
	}
});

test("a new store instance rebuilds items, summaries, answers, cache and read state from disk", () => {
	const { cleanup, threads, restart, setLive } = setup();
	try {
		threads.setMeta(SID, { cwd: "C:/dev/x", firstRequest: "do the thing", product: "omo-inbox", branch: "main" });
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		threads.addSummary(item.itemId, { headline: "요약", context: "맥락", body: "본문", title: "제목" }, "model", "cheap-model", false);
		const sent = threads.answer(item.itemId, { text: "go" });
		threads.delivered(item.itemId, sent.deliveryId, "message", null);
		threads.bridge(item.itemId, "live");
		threads.cache(SID, 1770000000000, 300);
		threads.markRead(SID, threads.getThread(SID).events.at(-1).seq);
		setLive(SID, true);

		const restarted = restart();
		const thread = restarted.getThread(SID);
		assert.equal(thread.thread.title, "제목");
		assert.equal(thread.thread.titleSource, "summary");
		assert.equal(thread.thread.cwd, "C:/dev/x");
		assert.equal(thread.thread.product, "omo-inbox");
		assert.equal(thread.thread.status, "working");
		assert.equal(thread.thread.cacheUntil, 1770000000000);
		assert.equal(thread.items.length, 1);
		assert.equal(thread.items[0].status, "delivered");
		assert.equal(thread.items[0].bridge, "live");
		assert.equal(thread.items[0].summary.summary.headline, "요약");
		assert.equal(thread.items[0].summary.model, "cheap-model");
		assert.equal(thread.items[0].answers.length, 1);
		assert.equal(restarted.list()[0].unread, 0);
		assert.equal(restarted.list()[0].title, "제목");
		assert.equal(restarted.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" }).created, false);
		assert.equal(restarted.getThread(SID, 1e9).events.length, 0);
		assert.ok(restarted.getThread(SID, 0).events.length > 0);
		assert.equal(restarted.counts().working, 1);
	} finally {
		cleanup();
	}
});

test("a corrupt event file is skipped by the rebuild with no throw", () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		const dir = path.join(home, "data", "threads", safeSegment(SID), "events");
		fs.writeFileSync(path.join(dir, "999999-broken.json"), "{ this is not json");
		fs.writeFileSync(path.join(dir, "999998-half.json.tmp-1-abcd"), "{}");
		let restarted;
		assert.doesNotThrow(() => {
			restarted = restart();
		});
		assert.equal(restarted.getItem(item.itemId).status, "open");
		assert.equal(restarted.activity(SID, "agent-start").superseded, 1);
		assert.equal(threads.activity(SID, "agent-start").superseded, 1);
	} finally {
		cleanup();
	}
});

// #68: one read per thread instead of one per event file.
function askMany(threads, n, from = 0, sid = SID) {
	for (let i = from; i < from + n; i++) threads.createItem(sid, { kind: "question", policy: "needs-you", dedupeKey: `q:${sid}:${i}` });
}

const noPause = async () => {};
const threadDir = (home, sid = SID) => path.join(home, "data", "threads", safeSegment(sid));
const packFile = (home, sid = SID) => path.join(threadDir(home, sid), "events.pack.json");

/** The record itself: every event file of the thread, sorted by seq, then name. */
function fromFiles(home, sid = SID) {
	const dir = path.join(threadDir(home, sid), "events");
	const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith(".json") && !name.includes(".tmp-")) : [];
	return names
		.map((name) => [name, JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))])
		.sort(([nameA, x], [nameB, y]) => x.seq - y.seq || (nameA < nameB ? -1 : 1))
		.map(([, event]) => event);
}

/** Run `fn` while reads of the event files in `failing` throw EBUSY, as a file a scanner holds open; `missed.reads` counts them. */
function withReadsFailing(failing, fn, missed = { reads: 0 }) {
	const { readFileSync } = fs;
	fs.readFileSync = (file, ...rest) => {
		if (failing.has(path.basename(String(file)))) {
			missed.reads++;
			throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
		}
		return readFileSync(file, ...rest);
	};
	try {
		return fn();
	} finally {
		fs.readFileSync = readFileSync;
	}
}

test("a restart reads a packed thread from its pack and the event files it does not name, as the files alone give it", async () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		askMany(threads, 60);
		assert.equal(await threads.pack({ pause: noPause }), 1);
		const packed = JSON.parse(fs.readFileSync(packFile(home), "utf8"));
		assert.equal(packed.v, 2);
		assert.equal(packed.names.length, 60);
		askMany(threads, 3, 60);
		assert.deepEqual(restart().getThread(SID, 0).events, fromFiles(home));
		assert.equal(fromFiles(home).length, 63);
		// a file the pack names is not read again: the pack is its copy
		const named = path.join(threadDir(home), "events", packed.names[0]);
		const original = fs.readFileSync(named, "utf8");
		fs.writeFileSync(named, "{ not json");
		assert.equal(restart().getThread(SID, 0).events.length, 63);
		fs.writeFileSync(named, original);
	} finally {
		cleanup();
	}
});

test("a pack cut short, of another version, naming a file that is gone or twice, or whose event and name disagree counts as none", async () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		askMany(threads, 55);
		assert.equal(await threads.pack({ pause: noPause }), 1);
		const file = packFile(home);
		const whole = fs.readFileSync(file, "utf8");
		const stored = JSON.parse(whole);
		const expected = fromFiles(home);
		const bad = {
			"cut short by a write that died": whole.slice(0, Math.floor(whole.length / 2)),
			"another version": JSON.stringify({ ...stored, v: 1 }),
			"a name with no event": JSON.stringify({ ...stored, names: [...stored.names, "000099-item.json"] }),
			"a file that is gone": JSON.stringify({ ...stored, names: stored.names.map((name, at) => (at === 1 ? "000002-gone.json" : name)) }),
			"one file twice": JSON.stringify({ ...stored, names: stored.names.map((name, at) => (at === 1 ? stored.names[0] : name)) }),
			"an event that is not its file's": JSON.stringify({ ...stored, events: stored.events.map((event, at) => (at === 1 ? { ...event, seq: 7 } : event)) }),
			"a hole": JSON.stringify({ ...stored, events: stored.events.map((event, at) => (at === 1 ? null : event)) }),
		};
		// a write that died leaves its temporary file too, which nothing reads
		fs.writeFileSync(`${file}.tmp-1-abcd`, whole);
		for (const [why, text] of Object.entries(bad)) {
			fs.writeFileSync(file, text);
			const reread = restart();
			assert.deepEqual(reread.getThread(SID, 0).events, expected, why);
			assert.equal(await reread.pack({ pause: noPause }), 1, `${why}: a thread whose pack is no pack is packed again`);
			assert.deepEqual(restart().getThread(SID, 0).events, expected, `${why}: packed again`);
		}
	} finally {
		cleanup();
	}
});

// #69 review: a start that could not read an event file must neither pack over it nor give its seq to a new event.
test("an event file a start could not read stays outside the pack, is read at the next start, and its seq is not given again", async () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		askMany(threads, 4);
		for (const pick of [1, -1]) {
			// every file is read from disk this time: the one picked is the second, then the last
			fs.rmSync(packFile(home), { force: true });
			const names = fs.readdirSync(path.join(threadDir(home), "events")).sort();
			const failing = names.at(pick);
			const partial = withReadsFailing(new Set([failing]), () => restart());
			assert.equal(partial.getThread(SID, 0).events.length, fromFiles(home).length - 1, `${failing} was not read`);
			askMany(partial, 1, 100 + fromFiles(home).length);
			assert.equal(await partial.pack({ pause: noPause }), 1);
			assert.ok(!JSON.parse(fs.readFileSync(packFile(home), "utf8")).names.includes(failing), `the pack names ${failing}, which it never read`);
			const seqs = fromFiles(home).map((event) => event.seq);
			assert.equal(new Set(seqs).size, seqs.length, `a seq was given twice: ${seqs}`);
			assert.deepEqual(restart().getThread(SID, 0).events, fromFiles(home));
		}
	} finally {
		cleanup();
	}
});

test("two instances packing one thread in turn leave a pack a restart reads, and a packed thread is packed again once 50 of its events are outside it", async () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		assert.equal(await threads.pack({ pause: noPause }), 0, "no thread has events");
		askMany(threads, 1);
		askMany(threads, 1, 0, SID2);
		assert.equal(await threads.pack({ pause: noPause }), 2, "a thread with no pack is packed whatever its size");
		assert.equal(await threads.pack({ pause: noPause }), 0, "nothing new to pack");
		askMany(threads, 49, 1);
		assert.equal(await threads.pack({ pause: noPause }), 0, "49 events outside the pack");
		askMany(threads, 1, 50);
		const other = restart();
		const [a, b] = await Promise.all([threads.pack({ pause: noPause }), other.pack({ pause: noPause })]);
		assert.deepEqual([a, b], [1, 1], "both instances pack the 50 events outside the pack");
		assert.deepEqual(restart().getThread(SID, 0).events, fromFiles(home));
		assert.equal(await threads.pack({ pause: noPause }), 0, "the pack holds every event again");
	} finally {
		cleanup();
	}
});

// The invariant behind both: whatever was packed, and whichever event files a start could not read, a start that reads
// them all gives exactly the event files' events, and no two event files share a seq.
test("seeded runs of writes, packs and starts that miss event files always restart to exactly the event files", async () => {
	const SIDS = ["p", "q", "r"];
	// mulberry32, seeded: the same run every time
	let state = 0x2c1;
	const rand = (n) => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	const seen = { compared: 0, packsAfterMissedRead: 0, missedReads: 0, repacks: 0 };
	const { home, cleanup } = setup();
	let key = 0;
	// one clock and one id source across starts, as one machine has
	const now = clock();
	const randomId = counter();
	try {
		let live = createThreads({ home, now, randomId });
		for (let round = 0; round < 60; round++) {
			for (const sid of SIDS) {
				const n = rand(40);
				for (let i = 0; i < n; i++) {
					if (rand(4) === 0) live.activity(sid, "agent-start");
					else live.createItem(sid, { kind: "question", policy: "needs-you", dedupeKey: `k${key++}` });
				}
			}
			const failing = new Set();
			if (rand(2) === 0) {
				for (const sid of SIDS) {
					const dir = path.join(threadDir(home, sid), "events");
					const names = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
					if (names.length && rand(2) === 0) failing.add(names[rand(3) === 0 ? names.length - 1 : rand(names.length)]);
				}
			}
			// a picked file that its thread's pack names is never read, so it is not missed: count the reads that failed
			const missed = { reads: 0 };
			live = withReadsFailing(failing, () => createThreads({ home, now, randomId }), missed);
			seen.missedReads += missed.reads;
			if (rand(3) !== 0) {
				const packed = await live.pack({ pause: noPause });
				if (missed.reads && packed) seen.packsAfterMissedRead++;
				if (packed && round > 0) seen.repacks++;
			}
			if (missed.reads === 0) {
				for (const sid of SIDS) assert.deepEqual(live.getThread(sid, 0)?.events ?? [], fromFiles(home, sid), `round ${round} ${sid}`);
				seen.compared++;
			}
			for (const sid of SIDS) {
				const seqs = fromFiles(home, sid).map((event) => event.seq);
				assert.equal(new Set(seqs).size, seqs.length, `round ${round} ${sid}: a seq was given twice`);
			}
		}
		const final = createThreads({ home, now, randomId });
		for (const sid of SIDS) assert.deepEqual(final.getThread(sid, 0).events, fromFiles(home, sid));
		// the run must have reached the states the invariant is about
		assert.ok(seen.compared >= 10 && seen.packsAfterMissedRead >= 5 && seen.missedReads >= 10 && seen.repacks >= 5, JSON.stringify(seen));
	} finally {
		cleanup();
	}
});

test("notice dedupe supersedes the previous open notice and keeps the new one open", () => {
	const { cleanup, threads } = setup();
	try {
		const first = threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "health:x" });
		assert.equal(first.created, true);
		assert.equal(threads.getThread("_notices").thread.title, "알림");
		assert.equal(threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "health:y" }).created, true);
		const second = threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "health:x" });
		assert.equal(second.created, true);
		assert.notEqual(second.item.itemId, first.item.itemId);
		assert.equal(threads.getItem(first.item.itemId).status, "closed");
		assert.equal(threads.getItem(first.item.itemId).closedReason, "superseded");
		assert.equal(threads.getItem(second.item.itemId).status, "open");
		assert.equal(threads.getThread("_notices").items.length, 3);
	} finally {
		cleanup();
	}
});

test("bridge state and dropped deliveries are reported on the item", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		assert.equal(item.bridge, null);
		threads.bridge(item.itemId, "live");
		assert.equal(threads.getItem(item.itemId).bridge, "live");
		threads.bridge(item.itemId, "detached");
		assert.equal(threads.getItem(item.itemId).bridge, "detached");
		const sent = threads.answer(item.itemId, { comment: "ok" });
		const updated = threads.delivered(item.itemId, sent.deliveryId, "dropped", "terminal won");
		assert.equal(updated.status, "delivered");
		assert.deepEqual(updated.deliveredIds, [sent.deliveryId]);
	} finally {
		cleanup();
	}
});

test("a closed turn:/line:/episode: key re-post returns the same item, created:false", () => {
	const { home, cleanup, threads } = setup();
	try {
		const turn = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		threads.close(turn.item.itemId, "superseded");
		const turnAgain = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		assert.equal(turnAgain.created, false);
		assert.equal(turnAgain.item.itemId, turn.item.itemId);
		assert.equal(turnAgain.item.status, "closed");

		const line = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" });
		threads.close(line.item.itemId, "session-closed");
		const lineAgain = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" });
		assert.equal(lineAgain.created, false);
		assert.equal(lineAgain.item.itemId, line.item.itemId);

		const final = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "episode:s1:e1:done:m1", meta: { episode: { key: "e:s1:1" } } });
		threads.close(final.item.itemId, "superseded");
		const finalAgain = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "episode:s1:e1:done:m1" });
		assert.equal(finalAgain.created, false);
		assert.equal(finalAgain.item.itemId, final.item.itemId);

		assert.equal(threads.getThread(SID).items.length, 3);
		assert.equal(eventFiles(home, SID).filter((name) => name.endsWith("-item.json")).length, 3);
	} finally {
		cleanup();
	}
});

test("a notice re-posted after its item closed still creates a new item", () => {
	const { cleanup, threads } = setup();
	try {
		const first = threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "health:x" });
		threads.close(first.item.itemId, "expired");
		const second = threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "health:x" });
		assert.equal(second.created, true);
		assert.notEqual(second.item.itemId, first.item.itemId);
		assert.equal(threads.getItem(first.item.itemId).status, "closed");
		assert.equal(threads.getItem(second.item.itemId).status, "open");
		assert.equal(threads.getThread("_notices").items.length, 2);
	} finally {
		cleanup();
	}
});

test("agent-start supersedes lines and finals, keeps questions, and the closed keys stay deduped", () => {
	const { cleanup, threads } = setup();
	try {
		const line = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1", meta: { episode: { key: "e:s1:1" } } });
		const final = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "episode:s1:e1:done:m1", meta: { episode: { key: "e:s1:1" } } });
		const question = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		assert.equal(threads.activity(SID, "agent-start").superseded, 2);
		assert.equal(threads.getItem(line.item.itemId).closedReason, "superseded");
		assert.equal(threads.getItem(final.item.itemId).closedReason, "superseded");
		assert.equal(threads.getItem(question.item.itemId).status, "open");
		assert.equal(threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" }).created, false);
		assert.equal(threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "episode:s1:e1:done:m1" }).created, false);
	} finally {
		cleanup();
	}
});

test("closeSession closes an open line as session-closed", () => {
	const { cleanup, threads } = setup();
	try {
		const line = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" });
		const question = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		assert.equal(threads.closeSession(SID), 2);
		assert.equal(threads.getItem(line.item.itemId).status, "closed");
		assert.equal(threads.getItem(line.item.itemId).closedReason, "session-closed");
		assert.equal(threads.getItem(question.item.itemId).closedReason, "session-closed");
		assert.equal(threads.closeSession(SID), 0);
	} finally {
		cleanup();
	}
});

test("unread counts ignore progress lines, including before any read marker", () => {
	const { cleanup, threads } = setup();
	try {
		threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" });
		threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m2" });
		assert.equal(threads.list()[0].unread, 0);
		threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		assert.equal(threads.list()[0].unread, 1);
	} finally {
		cleanup();
	}
});

test("episodeItems returns every status in createdAt order", () => {
	const { cleanup, threads } = setup();
	try {
		const first = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1", meta: { episode: { key: "e:s1:1", seq: 1 } } });
		threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m9", meta: { episode: { key: "e:s1:2" } } });
		const closed = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m2", meta: { episode: { key: "e:s1:1", seq: 2 } } });
		threads.close(closed.item.itemId, "superseded");
		const final = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "episode:s1:e1:done:m3", meta: { episode: { key: "e:s1:1", closeReason: "done" } } });
		const items = threads.episodeItems(SID, "e:s1:1");
		assert.deepEqual(items.map((item) => item.itemId), [first.item.itemId, closed.item.itemId, final.item.itemId]);
		assert.deepEqual(items.map((item) => item.status), ["open", "closed", "open"]);
		assert.deepEqual(threads.episodeItems(SID, "missing"), []);
	} finally {
		cleanup();
	}
});

test("state events surface on the item, latest wins, and survive a restart", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "progress", policy: "progress", dedupeKey: "line:s1:m1" });
		assert.equal(item.state, null);
		threads.setItemState(item.itemId, { state: "waiting", reasons: ["terminal-monitors"], boards: [{ id: "b1", title: "보드", url: "https://example.test/b" }] });
		const waiting = threads.getItem(item.itemId);
		assert.deepEqual(waiting.state, { state: "waiting", reasons: ["terminal-monitors"], boards: [{ id: "b1", title: "보드", url: "https://example.test/b" }] });
		threads.setItemState(item.itemId, { state: "resumed" });
		assert.deepEqual(threads.getItem(item.itemId).state, { state: "resumed", reasons: [], boards: [] });
		assert.deepEqual(restart().getItem(item.itemId).state, { state: "resumed", reasons: [], boards: [] });
		assert.ok(threads.getThread(SID).events.some((event) => event.type === "state" && event.itemId === item.itemId));
	} finally {
		cleanup();
	}
});

test("activity stores its cause (default owner) and the cause survives a restart", () => {
	const { cleanup, threads, restart } = setup();
	try {
		threads.activity(SID, "agent-start");
		threads.activity(SID, "agent-start", "system");
		const activities = threads.getThread(SID).events.filter((event) => event.type === "activity");
		assert.deepEqual(activities.map((event) => event.cause), ["owner", "system"]);
		const restarted = restart().getThread(SID).events.filter((event) => event.type === "activity");
		assert.deepEqual(restarted.map((event) => event.cause), ["owner", "system"]);
	} finally {
		cleanup();
	}
});

test("markPushed records pushedAt and survives a restart", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:0" });
		assert.equal(item.pushedAt, null);
		threads.markPushed(item.itemId, "2026-10-04T12:00:00.000Z");
		assert.equal(threads.getItem(item.itemId).pushedAt, "2026-10-04T12:00:00.000Z");
		threads.markPushed(item.itemId, Date.parse("2026-10-04T12:01:00.000Z"));
		assert.equal(threads.getItem(item.itemId).pushedAt, "2026-10-04T12:01:00.000Z");
		assert.equal(restart().getItem(item.itemId).pushedAt, "2026-10-04T12:01:00.000Z");
		assert.ok(threads.getThread(SID).events.some((event) => event.type === "pushed" && event.itemId === item.itemId));
	} finally {
		cleanup();
	}
});

test("markPushed with suppressed sets pushSuppressed on the item and keeps pushedAt", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you", dedupeKey: "turn:s1:1:7" });
		assert.equal(threads.getItem(item.itemId).pushSuppressed, undefined);
		threads.markPushed(item.itemId, undefined, { suppressed: true });
		const view = threads.getItem(item.itemId);
		assert.equal(view.pushSuppressed, true);
		assert.ok(view.pushedAt);
	} finally {
		cleanup();
	}
});

function nextVerdict(overrides = {}) {
	return {
		v: 1,
		state: "plan",
		reason: "계획 p1 실행 대기",
		actions: [{ id: "new-session", kind: "new-session", label: "새 세션에서 실행", primary: true, prompt: "/skill:ulw-execute p1" }],
		warnings: [],
		facts: { git: null, plan: { slug: "p1", path: "p1.md", root: "C:/x", open: true }, watch: 0 },
		source: "heuristic",
		at: "2026-10-04T12:00:00.000Z",
		...overrides,
	};
}

test("setNext dedupes by everything except at and the item view carries the verdict", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		assert.equal(item.next, null);
		assert.equal(threads.setNext(item.itemId, nextVerdict()), true);
		assert.deepEqual(threads.getItem(item.itemId).next, nextVerdict());
		assert.equal(threads.setNext(item.itemId, nextVerdict({ at: "2026-10-04T13:00:00.000Z" })), false);
		assert.equal(threads.getItem(item.itemId).next.at, "2026-10-04T12:00:00.000Z");
		assert.equal(eventFiles(home, SID).filter((name) => name.endsWith("-next.json")).length, 1);
		assert.equal(threads.setNext(item.itemId, nextVerdict({ state: "ship" })), true);
		assert.equal(threads.getItem(item.itemId).next.state, "ship");
		assert.equal(codeOf(() => threads.setNext("i-000000-zzzzzz", nextVerdict())).code, "not_found");
	} finally {
		cleanup();
	}
});

test("row.next labels done, plan and ship on open needs-you rows and hides ask", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		assert.equal(threads.list()[0].next, null);
		threads.setNext(item.itemId, nextVerdict({ state: "done" }));
		assert.deepEqual(threads.list()[0].next, { state: "done", label: "할 일 없음" });
		threads.setNext(item.itemId, nextVerdict({ state: "plan" }));
		assert.deepEqual(threads.list()[0].next, { state: "plan", label: "실행 대기" });
		threads.setNext(item.itemId, nextVerdict({ state: "ship" }));
		assert.deepEqual(threads.list()[0].next, { state: "ship", label: "마무리 남음" });
		threads.setNext(item.itemId, nextVerdict({ state: "ask" }));
		assert.equal(threads.list()[0].next, null);
	} finally {
		cleanup();
	}
});

test("an ended row uses only plan or ship from its actionable closed final", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		threads.setNext(item.itemId, nextVerdict());
		threads.closeSession(SID);
		assert.equal(threads.list()[0].status, "ended");
		assert.deepEqual(threads.list()[0].next, { state: "plan", label: "실행 대기" });
		threads.setNext(item.itemId, nextVerdict({ state: "done" }));
		assert.equal(threads.list()[0].next, null);
		threads.setNext(item.itemId, nextVerdict({ state: "ship" }));
		assert.deepEqual(threads.list()[0].next, { state: "ship", label: "마무리 남음" });
	} finally {
		cleanup();
	}
});

test("actionableFinal requires the newest needs-you final closed as session-closed with no newer item or handoff", () => {
	const { cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		threads.closeSession(SID);
		assert.equal(threads.actionableFinal(SID).itemId, item.itemId);

		threads.createItem(SID, { kind: "question", policy: "needs-you" });
		assert.equal(threads.actionableFinal(SID), null);

		const superseded = threads.createItem(SID2, { kind: "turn", policy: "needs-you" }).item;
		threads.close(superseded.itemId, "superseded");
		assert.equal(threads.actionableFinal(SID2), null);

		const handed = threads.createItem("s3", { kind: "done", policy: "needs-you" }).item;
		threads.close(handed.itemId, "session-closed");
		assert.equal(threads.actionableFinal("s3").itemId, handed.itemId);
		threads.addHandoff("s3", { itemId: handed.itemId, to: "s4", via: "orca", status: "connected", slug: "p1" });
		assert.equal(threads.actionableFinal("s3"), null);

		const quietFinal = threads.createItem("s5", { kind: "turn", policy: "needs-you" }).item;
		threads.close(quietFinal.itemId, "session-closed");
		assert.equal(threads.actionableFinal("s5").itemId, quietFinal.itemId);
		threads.createItem("s5", { kind: "turn", policy: "quiet", raw: { synthetic: true } });
		assert.equal(threads.actionableFinal("s5"), null);
		assert.equal(threads.actionableFinal("missing"), null);
	} finally {
		cleanup();
	}
});

test("providerActions keeps the latest list per producer, attaches the producer and drops an empty list", () => {
	const { cleanup, threads } = setup();
	try {
		threads.setActions(SID, "alpha", [{ id: "a1", kind: "continue", label: "이어서", primary: false, prompt: "계속해" }]);
		threads.setActions(SID, "beta", [{ id: "p:b1", kind: "run", label: "실행", primary: false }]);
		threads.setActions(SID, "alpha", [{ id: "a2", kind: "continue", label: "다시", primary: false, prompt: "다시 해" }]);
		assert.deepEqual(threads.providerActions(SID), [
			{ id: "a2", kind: "continue", label: "다시", primary: false, prompt: "다시 해", producer: "alpha" },
			{ id: "p:b1", kind: "run", label: "실행", primary: false, producer: "beta" },
		]);
		assert.deepEqual(threads.getThread(SID).thread.actions, threads.providerActions(SID));
		threads.setActions(SID, "beta", []);
		assert.deepEqual(threads.providerActions(SID).map((action) => action.id), ["a2"]);
		assert.deepEqual(threads.providerActions("missing"), []);
	} finally {
		cleanup();
	}
});

test("answerControl answers the item and writes exactly the control contract", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "question", policy: "needs-you" });
		const sent = threads.answerControl(item.itemId, { action: "close", label: "세션 닫기", producer: "p1", key: "k1" });
		const file = path.join(home, "control", safeSegment(SID), `${sent.deliveryId}.json`);
		const control = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.deepEqual(control, {
			v: 1,
			type: "session-control",
			action: "close",
			itemId: item.itemId,
			deliveryId: sent.deliveryId,
			issuedAt: control.issuedAt,
			producer: "p1",
			key: "k1",
		});
		assert.equal(typeof control.issuedAt, "string");
		assert.ok(!Number.isNaN(Date.parse(control.issuedAt)));
		const answered = threads.getItem(item.itemId);
		assert.equal(answered.status, "answered");
		assert.deepEqual(answered.answers.at(-1).payload, { action: "close", text: "세션 닫기" });
	} finally {
		cleanup();
	}
});

test("answerAction bubbles the owner's answer and delivers it without a control file", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		const sent = threads.answerAction(item.itemId, { action: "new-session", label: "새 세션에서 실행", detail: "launched" });
		const answered = threads.getItem(item.itemId);
		assert.equal(answered.status, "delivered");
		assert.deepEqual(answered.answers.at(-1).payload, { action: "new-session", text: "새 세션에서 실행" });
		assert.deepEqual(answered.deliveredIds, [sent.deliveryId]);
		const delivered = threads.getThread(SID).events.filter((event) => event.type === "delivered" && event.deliveryId === sent.deliveryId);
		assert.equal(delivered.length, 1);
		assert.equal(delivered[0].how, "control");
		assert.equal(delivered[0].detail, "launched");
		assert.equal(fs.existsSync(path.join(home, "control", safeSegment(SID), `${sent.deliveryId}.json`)), false);
	} finally {
		cleanup();
	}
});

test("writeControl writes the control file without an answer event", () => {
	const { home, cleanup, threads } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		const before = threads.getThread(SID).events.length;
		const sent = threads.writeControl(SID, { itemId: item.itemId, action: "run" });
		assert.equal(threads.getThread(SID).events.length, before);
		assert.equal(threads.getItem(item.itemId).status, "open");
		assert.deepEqual(threads.getItem(item.itemId).answers, []);
		const control = JSON.parse(fs.readFileSync(path.join(home, "control", safeSegment(SID), `${sent.deliveryId}.json`), "utf8"));
		assert.deepEqual(Object.keys(control).sort(), ["action", "deliveryId", "issuedAt", "itemId", "type", "v"]);
		assert.equal(control.action, "run");
	} finally {
		cleanup();
	}
});

test("a control for an unsafe session id lands under its safe segment", () => {
	const sid = "a/b:c";
	const { home, cleanup, threads } = setup();
	try {
		const sent = threads.writeControl(sid, { itemId: "i-000000-aaaaaa", action: "run" });
		assert.equal(safeSegment(sid), "a_b_c");
		const dir = path.join(home, "control", safeSegment(sid));
		assert.deepEqual(fs.readdirSync(path.join(home, "control")), [safeSegment(sid)]);
		const file = path.join(dir, `${sent.deliveryId}.json`);
		const control = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(control.itemId, "i-000000-aaaaaa");
		assert.equal(control.action, "run");
	} finally {
		cleanup();
	}
});

test("closeSession accepts a custom reason and closeOffline closes by owner without extra writes", () => {
	const { cleanup, threads } = setup();
	try {
		const a = threads.createItem(SID, { kind: "progress", policy: "progress" }).item;
		const b = threads.createItem(SID, { kind: "question", policy: "needs-you" }).item;
		assert.equal(threads.closeSession(SID, "handed-off"), 2);
		assert.equal(threads.getItem(a.itemId).closedReason, "handed-off");
		assert.equal(threads.getItem(b.itemId).closedReason, "handed-off");
		assert.equal(threads.closeSession(SID, "handed-off"), 0);

		const c = threads.createItem(SID2, { kind: "turn", policy: "needs-you" }).item;
		threads.close(c.itemId, "superseded");
		const before = threads.getThread(SID2).events.length;
		assert.equal(threads.closeOffline(SID2), 0);
		assert.equal(threads.getThread(SID2).events.length, before);
		assert.equal(threads.closeOffline("missing"), 0);

		threads.createItem("s3", { kind: "question", policy: "needs-you" });
		threads.createItem("s3", { kind: "progress", policy: "progress" });
		assert.equal(threads.closeOffline("s3"), 2);
		for (const item of threads.getThread("s3").items) assert.equal(item.closedReason, "closed-by-owner");
	} finally {
		cleanup();
	}
});

test("handoffFrom returns the latest handoff after a fresh createThreads rebuild", () => {
	const { cleanup, threads, restart } = setup();
	try {
		const { item } = threads.createItem(SID, { kind: "done", policy: "needs-you" });
		threads.addHandoff(SID, { itemId: item.itemId, to: "target", via: "orca", status: "launching", slug: "p1" });
		threads.addHandoff(SID, { itemId: item.itemId, to: "target", via: "wt", status: "connected", slug: "p2" });
		assert.deepEqual(threads.handoffFrom("target"), { sid: SID, itemId: item.itemId, via: "wt", status: "connected", slug: "p2" });
		assert.equal(threads.handoffFrom("missing"), null);
		const view = threads.getThread(SID).thread.handoff;
		assert.deepEqual({ to: view.to, via: view.via, status: view.status, slug: view.slug }, { to: "target", via: "wt", status: "connected", slug: "p2" });
		assert.equal(typeof view.at, "string");

		const restarted = restart();
		assert.deepEqual(restarted.handoffFrom("target"), { sid: SID, itemId: item.itemId, via: "wt", status: "connected", slug: "p2" });
		assert.equal(restarted.getThread(SID).thread.handoff.slug, "p2");
	} finally {
		cleanup();
	}
});

test("executes persists on a meta post and an older thread.json reads null", () => {
	const { home, cleanup, threads, restart } = setup();
	try {
		threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		assert.equal(threads.getThread(SID).thread.executes, null);
		threads.setMeta(SID, { executes: "p1" });
		assert.equal(threads.getThread(SID).thread.executes, "p1");
		assert.equal(restart().getThread(SID).thread.executes, "p1");

		const file = path.join(home, "data", "threads", safeSegment(SID), "thread.json");
		const older = JSON.parse(fs.readFileSync(file, "utf8"));
		delete older.executes;
		fs.writeFileSync(file, JSON.stringify(older));
		assert.equal(restart().getThread(SID).thread.executes, null);
	} finally {
		cleanup();
	}
});

test("every write is atomic: only parsable json files remain, with no tmp suffix", () => {
	const { home, cleanup, threads } = setup();
	try {
		threads.createItem(SID, { kind: "turn", policy: "needs-you" });
		threads.setMeta(SID, { title: "T", ended: null });
		threads.cache(SID, 1, 2);
		const dir = path.join(home, "data", "threads", safeSegment(SID));
		const files = [...eventFiles(home, SID).map((name) => path.join(dir, "events", name)), path.join(dir, "thread.json")];
		for (const file of files) {
			assert.ok(!file.includes(".tmp-"), `tmp left behind: ${file}`);
			assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, "utf8")));
		}
		assert.ok(eventFiles(home, SID).every((name) => /^\d{6}-[a-z]+\.json$/.test(name)));
	} finally {
		cleanup();
	}
});

// #16: /api/here lists every thread; building each item must not scan the whole thread's events again.
test("listing threads reads an event's itemId at most once per event, not once per item", () => {
	const { cleanup, threads, restart } = setup();
	try {
		for (let i = 0; i < 40; i++) {
			const { item } = threads.createItem(SID, { kind: "progress", policy: "fyi" });
			threads.addSummary(item.itemId, { headline: `h${i}` });
		}
		for (const view of [threads, restart()]) {
			const events = view.getThread(SID).events;
			let reads = 0;
			for (const event of events) {
				const value = event.itemId;
				Object.defineProperty(event, "itemId", { get: () => (reads++, value), enumerable: true, configurable: true });
			}
			view.list();
			view.getThread(SID);
			assert.ok(reads <= events.length, `${reads} itemId reads for ${events.length} events`);
		}
	} finally {
		cleanup();
	}
});
