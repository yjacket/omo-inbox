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

// The page's load: init() with the real api() and markViewed(). Boards, drawing and the draft are left out; every request it
// makes is listed, and respond(url) answers each one as fetch would.
async function load(respond) {
	const requests = [];
	const seen = { loadError: null, polling: false };
	const noop = () => {};
	await vm.runInNewContext(`${take("const DEFAULT_HEADERS", "const EVENT_LABELS")}
${take("async function api(", "async function fetchText(")}
${take("function markViewed(", "el.sendBtn.addEventListener")}
init();`, {
		id: "p1",
		window: {},
		location: { search: "" },
		URLSearchParams,
		console: { error() {} },
		state: { revs: [], events: [], latest: 1 },
		fetch(url, init = {}) {
			requests.push({ line: `${init.method ?? "GET"} ${url}`, headers: { ...init.headers }, body: init.body });
			return respond(url);
		},
		absorb: noop,
		loadBoard: noop,
		renderHeader: noop,
		renderThread: noop,
		selectRev: noop,
		restoreDraft: noop,
		loadCaps: noop,
		schedule: () => {
			seen.polling = true;
		},
		showLoadError: (message) => {
			seen.loadError = message;
		},
	});
	return { requests, ...seen };
}

const answer = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const REVIEW = { summary: { id: "p1", status: "mine", outcome: null }, default: null, draft: null };
const VIEWED = "/api/p/p1/viewed";

test("a default Review has a hidden proceed line above the board", () => {
	assert.match(source, /el\.defaultLine = document\.createElement\("p"\);[\s\S]*el\.lead\.after\(el\.defaultLine\);/);
	assert.match(source, /el\.defaultLine\.hidden = true/);
	assert.match(source, /답이 없으면 \$\{localTime\(result\.proceedAt\)\}에 \$\{state\.default\.text\}로 진행해요/);
});

test("opening a Review tells the server once that it was viewed, after the Review loaded", async () => {
	const page = await load(async (url) => answer(200, url === VIEWED ? { ok: true } : REVIEW));
	assert.deepEqual(page.requests.map((request) => request.line), ["GET /api/p/p1", `POST ${VIEWED}`]);
	assert.deepEqual(page.requests[1].headers, { "content-type": "application/json", "x-inbox": "1" });
	assert.equal(page.requests[1].body, "{}");
});

test("a Review that does not load is not marked viewed, and a viewed POST that fails leaves the page as loaded", async () => {
	const missing = await load(async () => answer(404));
	assert.deepEqual(missing.requests.map((request) => request.line), ["GET /api/p/p1"]);
	assert.equal(missing.polling, false);

	const refused = async (url) => answer(url === VIEWED ? 404 : 200, REVIEW);
	const offline = (url) => (url === VIEWED ? Promise.reject(new Error("offline")) : Promise.resolve(answer(200, REVIEW)));
	for (const respond of [refused, offline]) {
		const page = await load(respond);
		assert.equal(page.requests.length, 2);
		assert.equal(page.loadError, null);
		assert.equal(page.polling, true);
	}
});
