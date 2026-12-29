import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createThreads } from "../src/threads.mjs";
import { safeSegment } from "../src/paths.mjs";

const SID = "s1";
const QUESTION = { kind: "question", policy: "needs-you" };
const FOLLOW = { tier: "card", form: "split", why: "viewed", guess: "unclear", reason: "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요", contract: "결론 한 줄 먼저.\n선택지별 영향과 선호 관계." };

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
	return { home, cleanup, threads: createThreads(options) };
}

function mailboxFiles(home, itemId) {
	const dir = path.join(home, "mailbox", safeSegment(SID));
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir).filter((name) => name.startsWith(`${itemId}-`));
}

test("a follow-up mailbox file round-trips every field", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	const file = env.threads.writeAnswerMailbox(item.itemId, null, { type: "followup", ...FOLLOW });

	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, type: "followup", itemId: item.itemId, ...FOLLOW });
});

test("a follow-up with an unknown tier, form, why, guess or an empty reason throws bad_input", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	const write = (patch) => () => env.threads.writeAnswerMailbox(item.itemId, null, { type: "followup", ...FOLLOW, ...patch });

	assert.throws(write({ tier: "first" }), { code: "bad_input" });
	assert.throws(write({ form: "long" }), { code: "bad_input" });
	assert.throws(write({ why: "late-ish" }), { code: "bad_input" });
	assert.throws(write({ guess: "maybe" }), { code: "bad_input" });
	assert.throws(write({ reason: "" }), { code: "bad_input" });
	assert.throws(write({ reason: "가".repeat(301) }), { code: "bad_input" });
	assert.throws(write({ contract: "" }), { code: "bad_input" });
	assert.throws(write({ contract: undefined }), { code: "bad_input" });
	assert.deepEqual(mailboxFiles(env.home, item.itemId), []);
});

test("two quick follow-up writes for one item replace each other", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	env.threads.writeAnswerMailbox(item.itemId, null, { type: "followup", ...FOLLOW });
	const second = { ...FOLLOW, why: "late", guess: "unknown", form: "short", reason: "답이 늦어져 결론부터 다시 정리했어요" };
	const file = env.threads.writeAnswerMailbox(item.itemId, null, { type: "followup", ...second });

	assert.equal(mailboxFiles(env.home, item.itemId).length, 1);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, type: "followup", itemId: item.itemId, ...second });
});

test("an explain mailbox file keeps its shape", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	const file = env.threads.writeAnswerMailbox(item.itemId, null, { type: "explain" });

	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, type: "explain", itemId: item.itemId });
	assert.match(path.basename(file), new RegExp(`^${item.itemId}-\\d{6}-[a-z0-9]{6}\\.json$`));
});

test("the item summary view carries the followup of a rewritten card, null otherwise", (t) => {
	const env = setup();
	t.after(env.cleanup);
	const { item } = env.threads.createItem(SID, QUESTION);
	env.threads.addSummary(item.itemId, { headline: "첫 요약" });
	assert.equal(env.threads.getItem(item.itemId).summary.followup, null);

	env.threads.addSummary(item.itemId, { headline: "다시 정리" }, "model", null, false, FOLLOW);
	assert.deepEqual(env.threads.getItem(item.itemId).summary.followup, FOLLOW);
});
