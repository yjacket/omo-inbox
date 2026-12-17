import assert from "node:assert/strict";
import test from "node:test";
import { chiefView, inquiryFacts, planInquiries } from "../src/org/inquiry.mjs";

const nowMs = 86400000;
const facts = { convId: "a_b-3", intent: "plan it", talk: [] };
const queued = {
	id: "q", kind: "inquiry", personaId: "chief", facts, state: "queued",
	createdAt: nowMs - 600000, launchedAt: null, answeredAt: null, endedAt: null, toldAt: null, noticedAt: null, result: null,
};
const done = { ...queued, state: "done", answeredAt: nowMs - 60000, result: "가".repeat(120) + "!" };

test("handover normalizes intent, bounds talk and accepts only live IDs and roles", () => {
	const read = (patch) => inquiryFacts({ ...facts, ...patch });
	assert.deepEqual(read({ intent: "  plan\n\t it  ", via: "voice" }), facts);
	const turn = { role: "owner", text: "💡".repeat(300) };
	const full = { convId: "A".repeat(80), intent: "가".repeat(200), talk: Array(12).fill(turn) };
	assert.deepEqual(read(full), full);
	for (const patch of [
		{ convId: "" }, { convId: "/x" }, { convId: 1 }, { convId: "x".repeat(81) },
		{ intent: " " }, { intent: null }, { intent: "x".repeat(201) },
		{ talk: null }, { talk: Array(13).fill(turn) }, { talk: [null] }, { talk: [{ ...turn, role: "system" }] },
		{ talk: [{ role: "assistant", text: 2 }] }, { talk: [{ ...turn, text: turn.text + "!" }] },
	]) assert.equal(read(patch), null);
});

test("expiration includes exactly ten minutes for queued and launched inquiries", () => {
	const dockets = [queued, { ...queued, id: "l", state: "launched", launchedAt: nowMs - 1 }];
	assert.deepEqual(planInquiries({ nowMs: nowMs - 1, dockets }).commands, []);
	assert.deepEqual(planInquiries({ nowMs, dockets }).commands, ["q", "l"].map((docketId) => ({ verb: "inquiry.expire", args: { docketId } })));
});

test("each unseen result has one linked notice at sixty seconds, timed from the latest answer", () => {
	const failed = { ...queued, state: "failed", endedAt: nowMs - 60000 };
	for (const [docket, state, title] of [
		[failed, "unanswered", "총괄이 답하지 못했습니다"],
		// Ended by dispatch (its session died): timed from the failure, not from the epoch.
		[{ ...queued, state: "failed", failedAt: nowMs - 60000 }, "unanswered", "총괄이 답하지 못했습니다"],
		[{ ...done, endedAt: nowMs - 120000 }, "answered", "총괄의 답"],
	]) {
		const dockets = [docket, { ...docket, id: "t", toldAt: nowMs }, { ...docket, id: "n", noticedAt: nowMs }];
		assert.deepEqual(planInquiries({ nowMs: nowMs - 1, dockets }).notices, []);
		const notices = planInquiries({ nowMs, dockets }).notices;
		assert.equal(notices.length, 1);
		const [{ docketId, notice: { body, ...notice } }] = notices;
		assert.equal(docketId, "q");
		assert.deepEqual(notice, { key: `inquiry:q:${state}`, title, urgency: "now", href: "/live?c=a_b-3" });
		assert.ok(body.startsWith(facts.intent));
		assert.equal(body.slice(facts.intent.length).trim(), state === "answered" ? "가".repeat(120) : "");
	}
});

test("500 seeded docket sets expire and notify all and only eligible inquiries once", () => {
	let seed = 913;
	const pick = (n) => {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	for (let run = 0; run < 500; run++) {
		const expire = [];
		const notify = [];
		const dockets = Array.from({ length: pick(32) }, (_, i) => {
			const id = String(i);
			const kind = pick(3) ? "inquiry" : "survey";
			const state = ["queued", "launched", "failed", "done"][pick(4)];
			const age = pick(1200000);
			const delay = pick(120000);
			const toldAt = pick(3) ? null : nowMs;
			const noticedAt = pick(3) ? null : nowMs;
			const closed = ["failed", "done"].includes(state);
			if (kind === "inquiry" && !closed && age >= 600000) expire.push(id);
			if (kind === "inquiry" && closed && !toldAt && !noticedAt && delay >= 60000) notify.push(id);
			return {
				...queued, id, kind, state, toldAt, noticedAt, createdAt: nowMs - age,
				answeredAt: state === "done" ? nowMs - delay : null, result: state === "done" ? "ok" : null,
				endedAt: state === "failed" ? nowMs - delay : null,
			};
		});
		const { commands, notices } = planInquiries({ nowMs, dockets });
		assert.deepEqual(commands, expire.map((docketId) => ({ verb: "inquiry.expire", args: { docketId } })));
		assert.deepEqual(notices.map(({ docketId }) => docketId), notify);
	}
});

test("chief view orders open work and shows only the five newest results within thirty minutes", () => {
	const view = (dockets) => chiefView({ nowMs, chief: { id: "chief" }, dockets });
	const survey = { ...queued, id: "s", kind: "survey", state: "launched", createdAt: 1, launchedAt: 2 };
	const failed = { ...queued, state: "failed", endedAt: nowMs - 1800000 };
	const died = { ...queued, id: "f", state: "failed", failedAt: nowMs - 5 };
	assert.deepEqual(view([queued, survey, { ...queued, personaId: "head" }, failed, died,
		{ ...failed, id: "old", endedAt: failed.endedAt - 1 }, { ...done, kind: "survey" }]), {
		open: [
			{ id: "s", kind: "survey", state: "launched", createdAt: 1, launchedAt: 2, intent: null },
			{ id: "q", kind: "inquiry", state: "queued", createdAt: queued.createdAt, launchedAt: null, intent: facts.intent },
		],
		recent: [
			{ id: "f", state: "unanswered", intent: facts.intent, at: died.failedAt },
			{ id: "q", state: "unanswered", intent: facts.intent, at: failed.endedAt },
		],
	});
	const recent = view(Array.from({ length: 8 }, (_, i) => ({ ...done, id: String(i), answeredAt: done.answeredAt + i }))).recent;
	assert.deepEqual(recent.map(({ id }) => id), ["7", "6", "5", "4", "3"]);
});
