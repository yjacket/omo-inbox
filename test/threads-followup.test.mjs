import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createThreads } from "../src/threads.mjs";
import { safeSegment } from "../src/paths.mjs";

const SID = "s1";
const QUESTION = { kind: "question", policy: "needs-you" };
const FOLLOW = { why: "viewed", guess: "unclear", form: "split", reason: "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요", tier: "first" };
const LATE = { why: "late", guess: "unknown", form: "short", reason: "답이 늦어져 결론부터 다시 정리했어요", tier: "second" };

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

function setup() {
	const { home, cleanup } = makeTmpHome();
	const options = { home, now: clock(), randomId: counter(), isLive: () => false, isRecent: () => false };
	return { home, cleanup, threads: createThreads(options), restart: () => createThreads(options) };
}

function withoutStamp({ seq, at, ...rest }) {
	return rest;
}

function summaryEvents(home) {
	const dir = path.join(home, "data", "threads", safeSegment(SID), "events");
	return fs
		.readdirSync(dir)
		.filter((name) => name.endsWith("-summary.json"))
		.sort()
		.map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
}

test("addFollowup records followups that item reads list oldest first", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	env.threads.addFollowup(item.itemId, FOLLOW);
	env.threads.addFollowup(item.itemId, LATE);

	const expected = [
		{ type: "followup", itemId: item.itemId, ...FOLLOW },
		{ type: "followup", itemId: item.itemId, ...LATE },
	];
	assert.deepEqual(env.threads.followupsOf(item.itemId).map(withoutStamp), expected);
	assert.deepEqual(env.threads.getItem(item.itemId).followups.map(withoutStamp), expected);
});

test("addSummary stores the followup meta on its summary event only when given", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	env.threads.addSummary(item.itemId, { headline: "첫 요약" });
	env.threads.addSummary(item.itemId, { headline: "다시 정리" }, "model", null, false, FOLLOW);

	const [plain, withFollowup] = summaryEvents(env.home);
	assert.equal("followup" in plain, false);
	assert.deepEqual(withFollowup.followup, FOLLOW);
	assert.deepEqual(env.threads.getItem(item.itemId).followups, []);
});

test("followups survive a restart and a pack", async (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	env.threads.addFollowup(item.itemId, FOLLOW);
	env.threads.addFollowup(item.itemId, LATE);
	const before = env.threads.followupsOf(item.itemId).map(withoutStamp);
	assert.deepEqual(before, [{ type: "followup", itemId: item.itemId, ...FOLLOW }, { type: "followup", itemId: item.itemId, ...LATE }]);

	assert.deepEqual(env.restart().followupsOf(item.itemId).map(withoutStamp), before);
	assert.equal(await env.threads.pack({ pause: () => {} }), 1);
	assert.deepEqual(env.restart().followupsOf(item.itemId).map(withoutStamp), before);
});
