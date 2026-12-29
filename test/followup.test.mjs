import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import {
	ASK_BACK_RE, DISAGREE_RE, chooseForm, contract, countToday, decide, guess,
	autonomyAllowed, OWNER_ONLY_RE, ownerLatency, proceedTime, questionExpiry, reasonLine, signalsFor, why,
} from "../src/followup.mjs";

const MINUTE = 60000;
const NOW = Date.UTC(2026, 0, 5, 12);
const target = (extra = {}) => ({
	id: "q1", kind: "question", pushedAt: NOW - 30 * MINUTE, askedAt: NOW - 30 * MINUTE,
	text: "A question", open: true, answerRequired: false, recommended: "keep", reversible: true,
	usedForms: [], followupTimes: [], ...extra,
});
const ctx = (extra = {}) => ({ nowMs: NOW, events: [], latencyMin: 30, policy: { ...DEFAULT_POLICY, nudge: { ...DEFAULT_POLICY.nudge, quiet: null } }, logLines: [], viewingGuardMin: 2, ...extra });

test("signal phrases identify questions and disagreement", () => {
	assert.match("무슨 뜻인지 설명해", ASK_BACK_RE);
	assert.match("그게 아니야", DISAGREE_RE);
});

test("signals are scoped to actions after push and find latest view", () => {
	const item = target({ seq: 4 });
	const signals = signalsFor(item, [
		{ at: NOW - 40 * MINUTE, kind: "view", target: "q1" },
		{ at: NOW - 9 * MINUTE, kind: "read", target: "q1", readSeq: 3 },
		{ at: NOW - 8 * MINUTE, kind: "read", target: "q1", readSeq: 4 },
		{ at: NOW - 20 * MINUTE, kind: "activity", target: "other" },
		{ at: NOW - 7 * MINUTE, kind: "text", target: "q1", text: "무슨 뜻이야?" },
	], NOW);
	assert.equal(signals.viewedAt, NOW - 8 * MINUTE);
	assert.equal(signals.elsewhereAt, NOW - 20 * MINUTE);
	assert.equal(signals.askedWhat, true);
});

test("why order is viewed, elsewhere, then late", () => {
	assert.equal(why({ pushedAt: NOW - 40 * MINUTE, viewedAt: NOW - 5 * MINUTE + 1, elsewhereAt: NOW - 10 * MINUTE }, NOW, 15), "elsewhere");
	assert.equal(why({ pushedAt: NOW - 40 * MINUTE, viewedAt: NOW - 5 * MINUTE, elsewhereAt: NOW - 10 * MINUTE }, NOW, 15), "viewed");
	assert.equal(why({ pushedAt: NOW - 40 * MINUTE, elsewhereAt: NOW - 10 * MINUTE }, NOW, 15), "elsewhere");
	assert.equal(why({ pushedAt: NOW - 30 * MINUTE }, NOW, 30), "late");
});

test("open question late time is capped ten minutes before expiry, never under five", () => {
	const q = target({ pushedAt: NOW - 20 * MINUTE, askedAt: NOW - 20 * MINUTE, timeoutMs: 30 * MINUTE });
	assert.equal(why(q, NOW, 30), "late");
	assert.equal(why({ ...q, pushedAt: NOW - 4 * MINUTE }, NOW, 30), null);
});

test("guess table gives direct text signals precedence", () => {
	assert.equal(guess({ askedWhat: true, saidDisagree: true, long: true }, "viewed"), "unclear");
	assert.equal(guess({ saidDisagree: true }, "late"), "disagree");
	assert.equal(guess({ long: true }, "elsewhere"), "too_long");
	assert.equal(guess({}, "late"), "unknown");
});

test("form table rotates used forms and allows default-veto only for reversible threads with defaults", () => {
	assert.equal(chooseForm("too_long"), "short");
	assert.equal(chooseForm("unclear", ["split"]), "short");
	const thread = { kind: "thread", reversible: true, defaultText: "keep" };
	assert.equal(chooseForm("unknown", ["short"], thread), "default-veto");
	assert.equal(chooseForm("unknown", ["short"], { ...thread, reversible: false }), "medium");
	assert.equal(chooseForm("unknown", ["short"], { ...thread, defaultText: "  " }), "medium");
	for (const kind of ["question", "final-ask", "board"]) {
		assert.equal(chooseForm("unknown", ["short"], { kind, reversible: true, defaultText: "keep" }), "medium", kind);
	}
});

test("owner latency uses p75, clamps, and falls back under five samples", () => {
	assert.equal(ownerLatency([]), 30);
	assert.equal(ownerLatency([10, 20, 30, 40].map((v) => ({ pushedAt: 0, answeredAt: v * MINUTE }))), 30);
	assert.equal(ownerLatency([10, 20, 30, 40, 50].map((v) => ({ pushedAt: 0, answeredAt: v * MINUTE }))), 40);
	assert.equal(ownerLatency([1, 2, 3, 4, 500, 600, 700].map((v) => ({ pushedAt: 0, answeredAt: v * MINUTE }))), 120);
});

test("decide applies target and daily caps", () => {
	assert.equal(decide(target({ followupTimes: [NOW - 100 * MINUTE, NOW - 50 * MINUTE] }), ctx()).action, "none");
	assert.equal(decide(target({ followupTimes: [NOW - 50 * MINUTE] }), ctx()).action, "followup");
	assert.equal(decide(target(), ctx({ logLines: Array.from({ length: 6 }, (_, i) => JSON.stringify({ at: NOW - i, source: "dori" })) })).action, "wait");
});

test("quiet hours delay a due follow-up", () => {
	const policy = { ...DEFAULT_POLICY, nudge: { ...DEFAULT_POLICY.nudge, quiet: { from: "21:00", to: "22:00" } } };
	assert.equal(decide(target(), ctx({ policy })).action, "wait");
	assert.ok(decide(target(), ctx({ policy })).at > NOW);
});

test("viewing guard waits for two minutes after a view", () => {
	const item = target({ pushedAt: NOW - 10 * MINUTE });
	const result = decide(item, ctx({ events: [{ at: NOW - MINUTE, kind: "view", target: item.id }] }));
	assert.equal(result.action, "wait");
	assert.equal(result.at, NOW);
});

test("questions, finals and boards never use default-veto", () => {
	const q = target({ askedAt: NOW - 21 * MINUTE, timeoutMs: 30 * MINUTE, usedForms: ["short"] });
	assert.notEqual(decide(q, ctx()).form, "default-veto");
	const final = target({ kind: "final-ask", usedForms: ["short", "split", "full", "medium"] });
	assert.notEqual(decide(final, ctx()).form, "default-veto");
	const board = target({ kind: "board", usedForms: ["short", "split", "full", "medium"], reversible: true, defaultText: "keep" });
	assert.notEqual(decide(board, ctx()).form, "default-veto");
});

test("an old board without another signal is not due", () => {
	const board = target({ kind: "board", pushedAt: NOW - 2 * 60 * MINUTE });
	assert.equal(decide(board, ctx()).action, "none");
});

test("an eligible reversible thread gets default-veto for an unknown guess", () => {
	const thread = target({
		kind: "thread", pushedAt: NOW - 30 * MINUTE, reversible: true, defaultText: "keep",
		usedForms: ["short"],
	});
	assert.equal(decide(thread, ctx()).form, "default-veto");
});

test("shared log counts inbox and dori lines on the +09 owner day", () => {
	const offset = 9 * 60;
	const yesterday = NOW - 24 * 60 * MINUTE;
	const lines = [
		...Array.from({ length: 5 }, (_, i) => JSON.stringify({ at: NOW - i, source: "inbox" })),
		JSON.stringify({ at: yesterday, source: "dori" }),
	];
	assert.equal(countToday(lines, NOW, offset), 5);
	assert.equal(decide(target(), ctx({ logLines: lines })).action, "followup");
	assert.equal(decide(target(), ctx({ logLines: [...lines, JSON.stringify({ at: NOW, source: "dori" })] })).action, "wait");
});

test("question expiry uses its timeout or thirty-minute default", () => {
	assert.equal(questionExpiry(target()), NOW);
	assert.equal(questionExpiry(target({ timeoutMs: 60 * MINUTE })), NOW + 30 * MINUTE);
});

test("every reason line and default-veto suffix is exact", () => {
	const cases = [
		["unclear", "viewed", "split", "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요"],
		["too_long", "viewed", "short", "길어서 답하기 어려워 보여 짧게 줄였어요"],
		["unclear", "elsewhere", "split", "다른 일은 보시는데 이건 답이 없어서 쉽게 다시 정리했어요"],
		["too_long", "elsewhere", "short", "다른 일은 보시는데 이건 길어서 짧게 줄였어요"],
		["unclear", "askedWhat", "split", "물어보신 부분을 풀어서 다시 정리했어요"],
		["disagree", "disagree", "split", "권장안이 맞지 않아 보여 선택지를 나눠 다시 정리했어요"],
		["unknown", "late", "short", "답이 늦어져 결론부터 다시 정리했어요"],
	];
	for (const [g, w, form, expected] of cases) assert.equal(reasonLine(g, w, { form }), expected);
	assert.equal(reasonLine("unknown", "late", { form: "default-veto", defaultAt: NOW, defaultText: "유지" }), "답이 늦어져 결론부터 다시 정리했어요 답이 없으면 21:00에 유지로 진행해요.");
});

test("rewrite contracts include shared rules and each form instruction", () => {
	for (const form of ["short", "split", "full", "medium", "default-veto"]) {
		assert.match(contract(form, { defaultAt: NOW, defaultText: "유지" }), /결론 한 줄 먼저/);
	}
	assert.match(contract("short"), /세 문장 이내/);
	assert.match(contract("split"), /선택지별 영향과 선호 관계/);
	assert.match(contract("full"), /무엇을 왜 지금 정하는지 두 줄/);
	assert.match(contract("medium"), /결론, 배경 한 줄, 선택지별 영향/);
	assert.match(contract("default-veto", { defaultAt: NOW, defaultText: "유지" }), /답이 없으면 21:00에 유지로 진행합니다/);
});

test("an asked-back text gives the asked-what reason line", () => {
	const item = target({ kind: "final-ask", open: true });
	const result = decide(item, ctx({ events: [
		{ at: NOW - 20 * MINUTE, kind: "read", target: "q1", readSeq: 0 },
		{ at: NOW - 19 * MINUTE, kind: "text", target: "q1", text: "이게 뭐지?" },
	] }));
	assert.equal(result.action, "followup");
	assert.equal(result.guess, "unclear");
	assert.equal(result.reason, "물어보신 부분을 풀어서 다시 정리했어요");
});

test("an open question without askedAt counts its expiry from the push", () => {
	const item = target({ askedAt: undefined, pushedAt: NOW - 20 * MINUTE });
	assert.equal(why({ ...item, viewedAt: null, elsewhereAt: null }, NOW, 30), "late");
	assert.equal(why({ ...item, viewedAt: null, elsewhereAt: null }, NOW - MINUTE, 30), null);
});

test("shared log lines with ISO times count like epoch times", () => {
	const lines = [
		JSON.stringify({ at: new Date(NOW - 60 * MINUTE).toISOString(), source: "dori", target: "t1" }),
		JSON.stringify({ at: NOW - 30 * MINUTE, source: "inbox", target: "q2" }),
		"not json",
	];
	assert.equal(countToday(lines, NOW, 540), 2);
});

test("autonomy needs a declared kind the policy leaves to agents and no owner-only wording", () => {
	assert.equal(autonomyAllowed({ text: "README 문구 고치기" }), false);
	assert.equal(autonomyAllowed({ kind: "merge", text: "README 문구 고치기" }), false);
	assert.equal(autonomyAllowed({ kind: "deploy", text: "README 문구 고치기" }), false);
	assert.equal(autonomyAllowed({ kind: "spend", text: "테스트 더 돌리기" }), false);
	assert.equal(autonomyAllowed({ kind: "plain", text: "README 문구 고치기" }), true);
	assert.equal(autonomyAllowed({ kind: "plain", text: "main에 머지하고 배포" }), false);
	assert.equal(autonomyAllowed({ kind: "plain", text: "Restart the server" }), false);
	for (const text of ["make payment", "tag v2", "change account", "Remove the old file"]) {
		assert.equal(autonomyAllowed({ kind: "plain", text }), false, text);
	}
	for (const text of ["spend $100", "계좌에서 10만원 지출", "$100 결제 없이", "20 dollars", "송금하기", "10만원으로 고치기", "100원 아끼기", "3억 정도", "5,000원"]) {
		assert.equal(autonomyAllowed({ kind: "plain", text }), false, text);
	}
	assert.equal(autonomyAllowed({ kind: "plain", text: "README 문구를 짧게 고치기" }), true);
	const strict = { ...DEFAULT_POLICY, decision: { ...DEFAULT_POLICY.decision, owner: [...DEFAULT_POLICY.decision.owner, "plain"] } };
	assert.equal(autonomyAllowed({ kind: "plain", text: "README 문구 고치기" }, strict), false);
});

test("money amounts and purchase wording are refused across generated formats", () => {
	const mulberry32 = (seed) => () => {
		let value = seed += 0x6D2B79F5;
		value = Math.imul(value ^ value >>> 15, value | 1);
		value ^= value + Math.imul(value ^ value >>> 7, value | 61);
		return ((value ^ value >>> 14) >>> 0) / 4294967296;
	};
	const random = mulberry32(0x51A7E);
	const pick = (items) => items[Math.floor(random() * items.length)];
	const number = () => pick(["5", "100", "1,000", "10.5", "1 000"]);
	const spacing = () => " ".repeat(Math.floor(random() * 3));
	const unit = () => pick(["", "천", "만", "억", "조", "5천만"]);
	const amount = () => {
		const magnitude = unit();
		return `${number()}${magnitude ? spacing() + magnitude : ""}`;
	};
	const currencies = [
		["$", "sign"], ["₩", "sign"], ["€", "sign"], ["£", "sign"], ["¥", "sign"],
		["usd", "code"], ["krw", "code"], ["eur", "code"], ["jpy", "code"], ["gbp", "code"], ["cny", "code"],
		["원", "word"], ["달러", "word"], ["엔", "word"], ["유로", "word"], ["위안", "word"],
		["dollar", "word"], ["dollars", "word"], ["buck", "word"], ["bucks", "word"], ["euro", "word"], ["euros", "word"],
		["yen", "word"], ["won", "word"], ["pound", "word"], ["pounds", "word"],
	];
	const sentence = (text) => pick([`광고에 ${text} 쓰기`, `spend ${text} on ads`, `${text}로 맞추기`, `for ${text}`]);
	for (let i = 0; i < 2400; i++) {
		const value = amount();
		const [currency, type] = pick(currencies);
		const token = type === "code" && random() < 0.5 ? currency.toUpperCase() : currency;
		const before = random() < 0.5;
		// Signs and codes go before or after a number; currency words only after it, as they are written.
		const text = (type === "sign" || type === "code") && before ? `${token}${spacing()}${value}` : `${value}${spacing()}${token}`;
		assert.equal(autonomyAllowed({ kind: "plain", text: sentence(text) }), false, text);
	}
	for (const text of [
		"buy credits", "purchase a plan", "order a service", "subscribe now", "subscription renewal",
		"upgrade plan", "top up balance", "top-up balance", "recharge balance", "charge the card",
		"구매하기", "구입하기", "결제하기", "결재하기", "구독하기", "충전하기", "주문하기", "지불하기",
	]) assert.equal(autonomyAllowed({ kind: "plain", text }), false, text);
	for (const text of [
		"README 3단계로 나누기", "2026년 문구 고치기", "숫자 표기 없이 제목 2줄로",
		"테스트 5개 추가", "1280px 화면 정리", "v2 레이아웃 문구", "README 문구를 짧게 고치기",
		"README에 모바일 지원 2줄 추가", "로그 1만 줄 요약하기", "사원 목록 정리", "조원 명단 정리", "원인 3가지 쓰기",
		"지원 10개 언어", "1만 건 테스트", "원문 보기 2곳 고치기", "회원 3명 화면",
		"제목만 원래대로 되돌리기", "필요한 파일만 불러오기", "제목만 바꾸고 나머지는 유지", "나머지 문구 정리", "Change the order of the sections", "sort order of tabs", "in order to load faster", "재료 목록 정리", "이것만 원하는 대로 두기", "준비 단계 정리", "원본 파일만 보기", "10만 원본 줄 정리",
	]) assert.equal(autonomyAllowed({ kind: "plain", text }), true, text);
	// Amounts written with Korean numerals.
	for (const text of ["상품권 1만 원권 보내기", "서비스 이용료 내기", "수수료 내기", "switch to a paid plan", "order a new license", "place an order", "유료 플랜으로 전환", "광고에 5만 원치 쓰기", "main에 머지하기", "광고비 10만 집행", "광고비 쓰기", "예산 늘리기", "raise the budget", "서버비 줄이기", "만 원짜리", "10만 원에 맞추기", "광고에 만 원 쓰기", "광고에 십만 원 쓰기", "광고에 5백 원 쓰기", "오천원 쓰기", "삼억 원", "백만원 예산", "3억 5천만 원", "천 원짜리", "이십만 원"]) {
		assert.equal(autonomyAllowed({ kind: "plain", text }), false, text);
	}
	// A long number with no currency is judged quickly.
	const started = performance.now();
	assert.equal(OWNER_ONLY_RE.test(`${"1 2,3.".repeat(2000)}x`), false);
	assert.ok(performance.now() - started < 200);
});

test("a default posted in quiet hours counts as shown when they end and proceeds vetoMin after that", () => {
	const kst = (h, m = 0) => Date.UTC(2026, 0, 5, h - 9, m);
	assert.deepEqual(proceedTime(kst(14)), { shownAt: kst(14), proceedAt: kst(15) });
	assert.deepEqual(proceedTime(kst(25)), { shownAt: kst(32), proceedAt: kst(33) });
	const short = { ...DEFAULT_POLICY, nudge: { ...DEFAULT_POLICY.nudge, vetoMin: 90 } };
	assert.equal(proceedTime(kst(14), { policy: short }).proceedAt, kst(15, 30));
});

test("a default-veto follow-up repeats the proceed time already fixed for the thread, never a new one", () => {
	const thread = target({ kind: "thread", open: false, text: "draft로 갈까요?", defaultText: "draft", usedForms: ["short"], followupTimes: [NOW - 50 * MINUTE], pushedAt: NOW - 60 * MINUTE, askedAt: undefined });
	const fixed = decide({ ...thread, proceedAt: NOW + 20 * MINUTE }, ctx());
	assert.equal(fixed.form, "default-veto");
	const kst = (ms) => new Date(ms + 9 * 60 * MINUTE).toISOString().slice(11, 16);
	assert.ok(fixed.reason.endsWith(`답이 없으면 ${kst(NOW + 20 * MINUTE)}에 draft로 진행해요.`), fixed.reason);
	assert.ok(decide(thread, ctx()).reason.endsWith(`답이 없으면 ${kst(NOW + 60 * MINUTE)}에 draft로 진행해요.`));
});
