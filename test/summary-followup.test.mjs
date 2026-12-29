import test from "node:test";
import assert from "node:assert/strict";
import { buildFollowupRequest, finalizeSummary, validateFollowup } from "../src/summary.mjs";

const THREAD = {
	title: "요약 모듈",
	product: "omo-inbox",
	branch: "main",
	firstRequest: "요약 모듈을 만들어 주세요",
	lastRequest: "후속 요약도 붙여 주세요",
};
const ITEM = { kind: "question", raw: { text: "진행할까요?" } };
const CONTRACT = "결론 한 줄 먼저. 짧게 세 문장 이내.";
const REASON = "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요";
const FAKE_TOKEN = "sk-testtoken1234567890abcdef";

function summaryJson(extra = {}) {
	return JSON.stringify({
		kind: "question",
		headline: "진행 여부를 정해 주세요",
		context: "요약 모듈 작업 중",
		body: "본문입니다",
		ask: "진행할까요?",
		options: [],
		ifNoAnswer: null,
		terms: [],
		title: null,
		next: null,
		...extra,
	});
}

function profileLines(user) {
	const lines = user.split("\n");
	const start = lines.indexOf("오너 선호:") + 1;
	const out = [];
	for (const line of lines.slice(start)) {
		if (!line.startsWith("- ")) break;
		out.push(line);
	}
	return out;
}

test("buildFollowupRequest sends every owner preference up to 200, each clipped to 160 characters", () => {
	const real = Array.from({ length: 60 }, (_, i) => `선호 ${i} ${"가".repeat(200)}`);
	const all = profileLines(buildFollowupRequest(ITEM, THREAD, { contractText: CONTRACT, profile: real, reason: REASON }).user);
	assert.equal(all.length, 60);
	assert.ok(all[55].startsWith("- 선호 55 "), "a preference past the 40th still reaches the model");
	for (const line of all) assert.ok(line.length <= 2 + 160, `line too long: ${line.length}`);
	const huge = Array.from({ length: 230 }, (_, i) => `선호 ${i}`);
	const capped = profileLines(buildFollowupRequest(ITEM, THREAD, { contractText: CONTRACT, profile: huge, reason: REASON }).user);
	assert.equal(capped.length, 200);
	assert.ok(!capped.some((line) => line.startsWith("- 선호 200")));
});

test("buildFollowupRequest returns the followup purpose with the summary base user and the reason line", () => {
	const request = buildFollowupRequest(ITEM, THREAD, { contractText: CONTRACT, profile: ["짧은 답 선호"], reason: REASON });
	assert.deepEqual(Object.keys(request).sort(), ["maxTokens", "purpose", "system", "user"]);
	assert.equal(request.purpose, "followup");
	assert.equal(request.maxTokens, 700);
	assert.ok(request.user.includes(THREAD.firstRequest));
	assert.ok(request.user.includes("오너 선호:\n- 짧은 답 선호"));
	assert.ok(request.user.endsWith(`다시 정리하는 이유: ${REASON}`));
	assert.ok(request.system.includes(CONTRACT));
	assert.match(request.system, /conflict/);
	assert.match(request.system, /alternative/);
});

test("question follow-ups accept their own recommendation and omit the session recommendation line", () => {
	const item = {
		kind: "question",
		raw: { request: { questions: [{ options: [{ label: "A안 (권장)" }, { label: "B안" }] }] } },
	};
	const request = buildFollowupRequest(item, THREAD);
	assert.doesNotMatch(request.system, /원문의 선택지 label에 "\(권장\)"/);
	assert.match(request.system, /alternative/);

	const rewritten = validateFollowup(summaryJson({ headline: "B안을 권합니다", ask: "권장: B안" }), item);
	assert.equal(rewritten.headline, "B안을 권합니다");
	assert.equal(finalizeSummary(rewritten, { ...item, meta: { followup: { form: "split" } } }).body, "본문입니다");
	const original = finalizeSummary(rewritten, item);
	assert.match(original.body, /^권장: A안\./);

	const noRecommendation = { kind: "question", raw: { request: { questions: [{ options: [{ label: "A안" }, { label: "B안" }] }] } } };
	assert.ok(validateFollowup(summaryJson({ headline: "B안을 권합니다", ask: "권장: B안" }), noRecommendation));
});

test("buildFollowupRequest redacts a token-shaped string in the contract, the profile and the reason", () => {
	const request = buildFollowupRequest(ITEM, THREAD, {
		contractText: `계약 ${FAKE_TOKEN}`,
		profile: [`토큰 ${FAKE_TOKEN}`],
		reason: `이유 ${FAKE_TOKEN}`,
	});
	assert.ok(!request.system.includes(FAKE_TOKEN));
	assert.ok(!request.user.includes(FAKE_TOKEN));
	assert.ok(request.system.includes("…"));
	assert.ok(request.user.includes("…"));
});

test("validateFollowup clips conflict and alternative to 120 characters and leaves them null when absent", () => {
	const long = "가".repeat(200);
	const withBoth = validateFollowup(summaryJson({ conflict: long, alternative: "대안 한 줄" }), ITEM);
	assert.equal(withBoth.conflict.length, 120);
	assert.ok(withBoth.conflict.endsWith("…"));
	assert.equal(withBoth.alternative, "대안 한 줄");

	const without = validateFollowup(summaryJson(), ITEM);
	assert.equal(without.conflict, null);
	assert.equal(without.alternative, null);
	assert.equal(without.headline, "진행 여부를 정해 주세요");
});

test("validateFollowup returns null when the base summary is invalid", () => {
	assert.equal(validateFollowup("이건 JSON이 아님", ITEM), null);
});
