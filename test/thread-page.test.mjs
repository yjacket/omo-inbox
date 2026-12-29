import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The thread page's agent bubble (web/thread.js): a follow-up rewrite shows its own recommendation and preserves conflict/alternative.
const source = fs.readFileSync(new URL("../web/thread.js", import.meta.url), "utf8");
const take = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

// What h() uses of the DOM: an element keeps its attributes and its children in order.
class Element {
	constructor(tag) {
		this.tag = tag;
		this.attrs = {};
		this.children = [];
	}

	setAttribute(name, value) {
		this.attrs[name] = String(value);
	}

	append(child) {
		this.children.push(child);
	}

	get textContent() {
		return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
	}
}

const page = vm.runInNewContext(`${take("const POLL_MS", "function answerText(")}
({ agentBubble });`, {
	Node: Element,
	document: { createElement: (tag) => new Element(tag), getElementById: () => null },
	location: { pathname: "/s/s1" },
	window: {},
});

const REASON = "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요";
const FOLLOWUP = { form: "split", why: "viewed", guess: "unclear", reason: REASON };
const CONFLICT = "아침 접속 속도가 우선이라는 선호를 해칩니다.";
const ALTERNATIVE = "7일 지난 것만 지우면 아침 속도는 그대로입니다.";

// A waiting final as GET /api/threads/<sid> lists it: followup sits beside the summary and is null unless it is a follow-up rewrite.
function final(fields = {}, followup = null) {
	const summary = { headline: "캐시를 어떻게 지울지 정해 주세요", context: "이미지 캐시 용량 줄이기", body: "매일 새벽에 전부 지우면 가장 간단합니다.", ask: "어느 쪽으로 진행할까요?", ...fields };
	return {
		itemId: "i-1",
		kind: "turn",
		policy: "needs-you",
		status: "open",
		createdAt: "2026-10-04T12:00:00.000Z",
		raw: { text: "캐시 정리 방식 두 가지를 비교했습니다." },
		summary: { summary, source: "model", model: null, simpler: false, followup },
		answers: [],
	};
}

// The bubble's parts in order, each as [class, text].
function parts(item) {
	const [bubble] = page.agentBubble(item, false).children;
	return bubble.children.map((node) => [node.attrs.class, node.textContent]);
}

const classes = (item) => parts(item).map(([name]) => name);
const textOf = (item, name) => parts(item).find(([part]) => part === name)[1];

test("a follow-up summary says why the card changed above the headline, and no other summary shows a reason", () => {
	const rewritten = final({}, FOLLOWUP);
	assert.deepEqual(classes(rewritten), ["head", "reason", "headline", "context", "body", "ask", "foot", "raw"]);
	assert.equal(textOf(rewritten, "reason"), REASON);

	// the first summary, or a 더 쉽게 summary that replaced a follow-up one: the same card without the line
	assert.deepEqual(classes(final()), ["head", "headline", "context", "body", "ask", "foot", "raw"]);
	// an item whose summary has not arrived yet
	assert.deepEqual(classes({ ...final(), summary: null }), ["head", "headline", "foot", "raw"]);
});

test("주의 and 대안 sit under the body and above the ask, each only when the summary has it", () => {
	const both = final({ conflict: CONFLICT, alternative: ALTERNATIVE }, FOLLOWUP);
	assert.deepEqual(classes(both), ["head", "reason", "headline", "context", "body", "conflict", "alternative", "ask", "foot", "raw"]);
	assert.equal(textOf(both, "conflict"), `주의: ${CONFLICT}`);
	assert.equal(textOf(both, "alternative"), `대안: ${ALTERNATIVE}`);

	assert.deepEqual(classes(final({ conflict: null, alternative: ALTERNATIVE }, FOLLOWUP)), ["head", "reason", "headline", "context", "body", "alternative", "ask", "foot", "raw"]);
	assert.deepEqual(classes(final({ conflict: null, alternative: null }, FOLLOWUP)), ["head", "reason", "headline", "context", "body", "ask", "foot", "raw"]);
});

test("follow-up question options hide the session recommendation while original options keep it", () => {
	const question = (followup) => ({
		...final({}),
		kind: "question",
		raw: { request: { questions: [{ id: "q1", question: "어느 쪽?", options: [{ label: "A안 (권장)" }, { label: "B안" }] }] } },
		summary: { summary: { headline: "어느 쪽?", body: "설명", options: [] }, followup },
	});
	const labels = (item) => {
		const [bubble] = page.agentBubble(item, false).children;
		const question = bubble.children.find((node) => node.attrs.class === "question");
		const opts = question.children.find((node) => node.attrs.class === "opts");
		return opts.children.map((node) => node.textContent);
	};
	const answers = (item) => {
		const [bubble] = page.agentBubble(item, false).children;
		const question = bubble.children.find((node) => node.attrs.class === "question");
		return question.children.find((node) => node.attrs.class === "opts").children.map((node) => node.attrs["data-label"]);
	};
	// What a tap answers stays the session's own option label.
	assert.deepEqual(answers(question(FOLLOWUP)), ["A안 (권장)", "B안"]);
	const followupLabels = labels(question(FOLLOWUP));
	assert.deepEqual(followupLabels, ["A안", "B안"]);
	assert.ok(!followupLabels.some((label) => label.includes("★") || label.includes("(권장)")));
	const originalLabels = labels(question(null));
	assert.ok(originalLabels.includes("★권장A안 (권장)"));
});

test("a rewritten question card shows the rewrite's ask, where its recommendation is", () => {
	const item = {
		...final({}),
		kind: "question",
		raw: { request: { questions: [{ id: "q1", question: "어느 쪽?", options: [{ label: "A안 (권장)" }, { label: "B안" }] }] } },
		summary: { summary: { headline: "결론: 되돌리기 쉬운 쪽", body: "A안은 빠르고 B안은 되돌리기 쉽습니다.", ask: "A안과 B안 중 어느 쪽으로 할까요? 권장: B안, 되돌리기 쉬움", options: [] }, followup: FOLLOWUP },
	};
	const [bubble] = page.agentBubble(item, false).children;
	assert.ok(bubble.children.some((node) => node && node.attrs && node.attrs.class === "ask" && node.textContent.includes("권장: B안")));
	const original = { ...item, summary: { ...item.summary, followup: null } };
	const [plain] = page.agentBubble(original, false).children;
	assert.equal(plain.children.some((node) => node && node.attrs && node.attrs.class === "ask"), false);
});

test("a rewritten question card drops every recommendation marker from its options, labels and descriptions", () => {
	const item = {
		...final({}),
		kind: "question",
		raw: { request: { questions: [{ id: "q1", question: "Which?", options: [{ label: "A (Recommended)", description: "권장: 가장 빠름" }, { label: "B", description: "되돌리기 쉬움" }] }] } },
		summary: { summary: { headline: "B is safer", body: "B can be undone.", ask: "A or B? 권장: B", options: [] }, followup: FOLLOWUP },
	};
	const [bubble] = page.agentBubble(item, false).children;
	const opts = bubble.children.find((node) => node.attrs && node.attrs.class === "question").children.find((node) => node.attrs.class === "opts");
	const texts = opts.children.map((node) => node.textContent).join(" | ");
	assert.equal(/Recommended|권장|추천|★/.test(texts), false, texts);
	assert.deepEqual(opts.children.map((node) => node.attrs["data-label"]), ["A (Recommended)", "B"]);
});

test("a rewritten question card strips recommendation markers in any bracket or separator form", () => {
	const item = {
		...final({}),
		kind: "question",
		raw: { request: { questions: [{ id: "q1", question: "어느 쪽?", options: [{ label: "A안 [추천]" }, { label: "B안 - 권장" }, { label: "C안【권장】" }] }] } },
		summary: { summary: { headline: "B안이 안전해요", body: "B안은 되돌리기 쉽습니다.", ask: "어느 쪽으로 할까요? 권장: B안", options: [] }, followup: FOLLOWUP },
	};
	const [bubble] = page.agentBubble(item, false).children;
	const opts = bubble.children.find((node) => node.attrs && node.attrs.class === "question").children.find((node) => node.attrs.class === "opts");
	assert.deepEqual(opts.children.map((node) => node.textContent), ["A안", "B안", "C안"]);
	assert.deepEqual(opts.children.map((node) => node.attrs["data-label"]), ["A안 [추천]", "B안 - 권장", "C안【권장】"]);
});

test("a rewritten card keeps option words that only contain a marker, like 추천순 or a lone 추천", () => {
	const item = {
		...final({}),
		kind: "question",
		raw: { request: { questions: [{ id: "q1", question: "정렬은?", options: [{ label: "추천순" }, { label: "추천" }, { label: "최신순 (권장)" }] }] } },
		summary: { summary: { headline: "최신순이 나아요", body: "최신 글이 먼저 보입니다.", ask: "어느 정렬로 할까요? 권장: 최신순", options: [] }, followup: FOLLOWUP },
	};
	const [bubble] = page.agentBubble(item, false).children;
	const opts = bubble.children.find((node) => node.attrs && node.attrs.class === "question").children.find((node) => node.attrs.class === "opts");
	assert.deepEqual(opts.children.map((node) => node.textContent), ["추천순", "추천", "최신순"]);
});
