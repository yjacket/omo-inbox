import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The proposal page's question form (web/board.js): every question ends with 직접 입력, whose text is the answer a send carries.
const source = fs.readFileSync(new URL("../web/board.js", import.meta.url), "utf8");
const take = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const page = vm.runInNewContext(`${take("const CUSTOM =", "const DRAFT_SAVE_MS")}
${take("function esc(", "function encPath(")}
${take("function questionHtml(", "function checkAnswers(")}
${take("function pickedAnswers(", "// ---------- conversation")}
({ questionHtml, pickedAnswers });`);
// The viewer's step to the previous or next picture, and when a one-finger swipe is one.
const nav = vm.runInNewContext(`${take("const SWIPE_PX =", "function vNatural(")}
({ stepTo, swipeStep });`);

const QUESTION = { id: "q1", text: "어느 쪽?", options: [{ value: "a", label: "A안" }, { value: "b", label: "B안", rec: true }] };

// The two lookups pickedAnswers makes: the checked radio of a question and its 직접 입력 field.
function form(picked, texts = {}) {
	return {
		querySelector(selector) {
			const radio = selector.match(/^input\[name="q_(.+)"\]:checked$/);
			if (radio) return picked[radio[1]] ? { value: picked[radio[1]] } : null;
			const field = selector.match(/^textarea\[data-custom="(.+)"\]$/);
			if (field) return field[1] in texts ? { value: texts[field[1]] } : null;
			throw new Error(`unexpected selector ${selector}`);
		},
	};
}

test("a question renders its options, then 직접 입력 and its hidden field", () => {
	const html = page.questionHtml(QUESTION);
	const values = [...html.matchAll(/<input type="radio" name="q_q1" value="([^"]+)">/g)].map((match) => match[1]);
	assert.deepEqual(values, ["a", "b", "custom"]);
	assert.match(html, /value="custom"><span>직접 입력<\/span><\/label><\/div><textarea class="custom-text" data-custom="q1" maxlength="2000" rows="2" hidden aria-label="어느 쪽\? 직접 입력"/);
});

test("the viewer steps through the pictures in order and stops at the first and the last", () => {
	assert.deepEqual([nav.stepTo(0, 3, 1), nav.stepTo(1, 3, 1), nav.stepTo(2, 3, 1)], [1, 2, -1]);
	assert.deepEqual([nav.stepTo(2, 3, -1), nav.stepTo(1, 3, -1), nav.stepTo(0, 3, -1)], [1, 0, -1]);
	assert.equal(nav.stepTo(0, 1, 1), -1);
	// a frame no longer on the page has no neighbours
	assert.equal(nav.stepTo(-1, 3, 1), -1);
});

test("a long sideways swipe steps (finger right = previous), a short or mostly vertical one does not", () => {
	assert.equal(nav.swipeStep(-80, 10), 1);
	assert.equal(nav.swipeStep(80, -10), -1);
	assert.equal(nav.swipeStep(-59, 0), 0);
	assert.equal(nav.swipeStep(-90, 70), 0);
	assert.equal(nav.swipeStep(0, 0), 0);
});

test("a send carries a picked 직접 입력 with its trimmed text, and names a blank one", () => {
	const questions = [QUESTION, { ...QUESTION, id: "q2" }, { ...QUESTION, id: "q3" }];
	const sent = page.pickedAnswers(questions, form({ q1: "custom", q2: "b" }, { q1: "  둘 다 아니고 C  ", q2: "안 고른 칸" }));
	assert.equal(JSON.stringify(sent), JSON.stringify({ answers: { q1: "custom", q2: "b" }, answerTexts: { q1: "둘 다 아니고 C" }, empty: null }));

	const blank = page.pickedAnswers(questions, form({ q1: "a", q2: "custom", q3: "custom" }, { q2: " ", q3: "" }));
	assert.equal(blank.empty, "q2");
	assert.equal(JSON.stringify(blank.answers), JSON.stringify({ q1: "a" }));
});

// The page's load and poll: the real init(), absorb(), poll() and markViewed() run in a vm context; the DOM, drawing and the draft
// are left out. Every request is listed; respond(url, init) answers each one as fetch would.
async function load(respond, search = "") {
	const requests = [];
	const seen = { loadError: null, polling: false, frames: 0 };
	const context = {
		id: "p1",
		window: {},
		location: { search },
		URLSearchParams,
		console: { error() {} },
		document: { visibilityState: "visible" },
		pollTimer: null,
		state: { rev: 0, revs: [], events: [], lastSeq: 0, latest: 0, default: null, closed: false, outcome: null },
		el: { defaultLine: { hidden: true, textContent: "" } },
		// A frame runs its callback on the next microtask; `seen.frames` counts them, so a request can tell what was painted.
		requestAnimationFrame(callback) {
			seen.frames += 1;
			queueMicrotask(callback);
		},
		fetch(url, init = {}) {
			const line = context.el.defaultLine;
			requests.push({ line: `${init.method ?? "GET"} ${url}`, headers: { ...init.headers }, body: init.body, screen: { hidden: line.hidden, text: line.textContent, frames: seen.frames } });
			return respond(url, init);
		},
		loadBoard() {},
		renderHeader() {},
		renderThread() {},
		// The real selectRev sets the revision on screen and calls markViewed; select() picks another revision the same way.
		selectRev(wanted) {
			if (wanted === context.state.rev) return;
			context.state.rev = wanted;
			context.markViewed();
		},
		restoreDraft() {},
		loadCaps() {},
		applyFresh() {},
		syncDraft() {},
		schedule() {
			seen.polling = true;
		},
		showLoadError(message) {
			seen.loadError = message;
		},
	};
	vm.createContext(context);
	vm.runInContext(`${take("const DEFAULT_HEADERS", "const EVENT_LABELS")}
${take("async function api(", "async function fetchText(")}
${take("function localTime(", "// Opening the Review")}
${take("function markViewed(", "async function init(")}
${take("async function init(", "el.sendBtn.addEventListener")}
${take("function absorb(", "function applyFresh(")}
${take("async function poll(", "function schedule(")}`, context);
	await vm.runInContext("init()", context);
	return { requests, seen, el: context.el, poll: () => vm.runInContext("poll()", context), select: (rev) => context.selectRev(rev) };
}

const answer = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const REVIEW = { summary: { id: "p1", status: "mine", outcome: null, rev: 1 }, revs: [{ n: 1 }], events: [], default: null, draft: null };
const VIEWED = "/api/p/p1/viewed";
const SHOWN = "/api/p/p1/shown";
const OFFER = "2026-12-30T00:30:00.000Z";
const viewedRevs = (page) => page.requests.filter((request) => request.line === `POST ${VIEWED}`).map((request) => JSON.parse(request.body).rev);
const POLL = "/api/p/p1?since=0";
// 2026-12-30 01:00 UTC is 10:00 in Asia/Seoul, the time the proceed line shows.
const PROCEED = "2026-12-30T01:00:00.000Z";
const A = { text: "A", kind: "plain" };
const B = { text: "B", kind: "plain" };
const REV2 = { ...REVIEW, summary: { ...REVIEW.summary, rev: 2 }, revs: [{ n: 1 }, { n: 2 }] };
// Lets the promise callbacks the page queued run; the mocks resolve at once, so no timer is involved.
const flush = () => new Promise((done) => setImmediate(done));
// The Review load answers with `review`, the viewed POST with `proceedAt`, and a poll with `next` when given.
function serve({ review, proceedAt = PROCEED, offer = null, next = null }) {
	return async (url) => {
		if (url === VIEWED) return answer(200, { ok: true, proceedAt, offer });
		if (url === SHOWN) return answer(200, { ok: true, proceedAt: PROCEED });
		if (url === POLL && next) return answer(200, next);
		return answer(200, review);
	};
}

test("opening a Review tells the server once that it was viewed, naming the revision it shows", async () => {
	const page = await load(serve({ review: REVIEW }));
	assert.equal(page.requests[0].line, "GET /api/p/p1");
	assert.equal(viewedRevs(page).filter((rev) => rev === 1).length, 1);
	assert.deepEqual(page.requests[1].headers, { "content-type": "application/json", "x-inbox": "1" });
	assert.equal(page.requests.some((request) => request.line === `POST ${SHOWN}`), false);
});

test("a Review with a default shows its proceed line with the exact text once the viewed response gives proceedAt", async () => {
	const page = await load(serve({ review: { ...REVIEW, default: A } }));
	await flush();
	assert.equal(page.el.defaultLine.hidden, false);
	assert.equal(page.el.defaultLine.textContent, "답이 없으면 10:00에 A로 진행해요.");
});

test("the proceed line stays hidden when the viewed response has no proceedAt", async () => {
	const page = await load(serve({ review: { ...REVIEW, default: A }, proceedAt: null }));
	await flush();
	assert.equal(page.el.defaultLine.hidden, true);
	assert.equal(page.el.defaultLine.textContent, "");
});

test("a poll that brings rev 2 posts the viewed for the revision on screen, and rev 2's default shows once the page moves to it", async () => {
	const page = await load(serve({ review: REVIEW, next: { ...REV2, default: B } }));
	await page.poll();
	await flush();
	assert.equal(viewedRevs(page).at(-1), 1);
	assert.equal(page.el.defaultLine.hidden, true);
	page.select(2);
	await flush();
	assert.equal(viewedRevs(page).at(-1), 2);
	assert.equal(page.el.defaultLine.textContent, "답이 없으면 10:00에 B로 진행해요.");
});

test("a poll that brings rev 2 without a default clears the line shown for rev 1", async () => {
	const page = await load(serve({ review: { ...REVIEW, default: A }, next: REV2 }));
	await flush();
	assert.equal(page.el.defaultLine.hidden, false);
	await page.poll();
	assert.equal(page.el.defaultLine.hidden, true);
	assert.equal(page.el.defaultLine.textContent, "");
	await flush();
	assert.equal(page.el.defaultLine.hidden, true);
});

test("a Review that does not load is not marked viewed, and a viewed POST that fails leaves the page as loaded", async () => {
	const missing = await load(async () => answer(404));
	assert.deepEqual(missing.requests.map((request) => request.line), ["GET /api/p/p1"]);
	assert.equal(missing.seen.polling, false);

	const refused = async (url) => answer(url === VIEWED ? 404 : 200, REVIEW);
	const offline = (url) => (url === VIEWED ? Promise.reject(new Error("offline")) : Promise.resolve(answer(200, REVIEW)));
	for (const respond of [refused, offline]) {
		const page = await load(respond);
		await flush();
		// One view per load, naming the revision on screen: the page's load sends no earlier one.
		assert.deepEqual(page.requests.map((request) => request.line), ["GET /api/p/p1", `POST ${VIEWED}`]);
		assert.deepEqual(JSON.parse(page.requests[1].body), { rev: 1 });
		assert.equal(page.seen.loadError, null);
		assert.equal(page.seen.polling, true);
	}
});

test("a viewed response with offer draws the line, confirms only after two painted frames with the drawn time, then redraws with the stored time", async () => {
	const page = await load(serve({ review: { ...REVIEW, default: A }, proceedAt: null, offer: OFFER }));
	await flush();
	const shown = page.requests.filter((request) => request.line === `POST ${SHOWN}`);
	assert.equal(shown.length, 1);
	assert.deepEqual(JSON.parse(shown[0].body), { rev: 1, source: "page", proceedAt: OFFER });
	// When the confirmation leaves, the offered line is on screen and has been through two frames.
	assert.deepEqual(shown[0].screen, { hidden: false, text: "답이 없으면 09:30에 A로 진행해요.", frames: 2 });
	assert.equal(page.el.defaultLine.hidden, false);
	assert.equal(page.el.defaultLine.textContent, "답이 없으면 10:00에 A로 진행해요.");
});

test("a confirmation whose answer is lost keeps the drawn line; a refused one removes it", async () => {
	const base = serve({ review: { ...REVIEW, default: A }, proceedAt: null, offer: OFFER });
	const lost = await load((url, init) => (url === SHOWN ? Promise.reject(new Error("offline")) : base(url, init)));
	await flush();
	assert.equal(lost.requests.filter((request) => request.line === `POST ${SHOWN}`).length, 1);
	assert.equal(lost.el.defaultLine.hidden, false);
	assert.equal(lost.el.defaultLine.textContent, "답이 없으면 09:30에 A로 진행해요.");
	const refused = await load((url, init) => (url === SHOWN ? Promise.resolve(answer(400, { error: "bad_input" })) : base(url, init)));
	await flush();
	assert.equal(refused.el.defaultLine.hidden, true);
	assert.equal(refused.el.defaultLine.textContent, "");
});

test("a viewed request that fails posts no shown and leaves the line hidden", async () => {
	const page = await load(async (url) => (url === VIEWED ? Promise.reject(new Error("offline")) : answer(200, { ...REVIEW, default: A })));
	await flush();
	assert.equal(page.requests.some((request) => request.line === `POST ${SHOWN}`), false);
	assert.equal(page.el.defaultLine.hidden, true);
	assert.equal(page.el.defaultLine.textContent, "");
});

test("a page on an older revision posts its own revision, draws no line and posts no shown", async () => {
	const page = await load(serve({ review: { ...REV2, default: A }, proceedAt: null }), "?rev=1");
	await flush();
	assert.equal(viewedRevs(page).at(-1), 1);
	assert.equal(page.requests.some((request) => request.line === `POST ${SHOWN}`), false);
	assert.equal(page.el.defaultLine.hidden, true);
});

test("the follow-up reason is shown only on the newest Review revision", () => {
	const renderHeader = take("function renderHeader()", "function renderTabs()");
	const title = { textContent: "" };
	const reason = { hidden: true, textContent: "" };
	const context = {
		state: {
			summary: { title: "배포 방식", product: { name: "제품", key: "제품" }, feature: { branch: "main" }, status: "mine", owner: null },
			rev: 2,
			latest: 2,
			followupReason: "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요",
			events: [],
		},
		el: { title, followupReason: reason, chips: { innerHTML: "" }, threadLink: null },
		document: {},
		STATUS_LABELS: { mine: "내 차례" },
		esc: (text) => text,
		chip: (key, value) => `${key}:${value}`,
		isReport: () => false,
		sessionStart: () => "",
	};
	vm.runInNewContext(`${renderHeader}; renderHeader();`, context);
	assert.equal(reason.hidden, false);
	assert.equal(reason.textContent, context.state.followupReason);
	context.state.rev = 1;
	vm.runInNewContext("renderHeader();", context);
	assert.equal(reason.hidden, true);
	assert.equal(reason.textContent, "");
});
