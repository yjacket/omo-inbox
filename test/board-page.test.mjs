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

test("a send carries a picked 직접 입력 with its trimmed text, and names a blank one", () => {
	const questions = [QUESTION, { ...QUESTION, id: "q2" }, { ...QUESTION, id: "q3" }];
	const sent = page.pickedAnswers(questions, form({ q1: "custom", q2: "b" }, { q1: "  둘 다 아니고 C  ", q2: "안 고른 칸" }));
	assert.equal(JSON.stringify(sent), JSON.stringify({ answers: { q1: "custom", q2: "b" }, answerTexts: { q1: "둘 다 아니고 C" }, empty: null }));

	const blank = page.pickedAnswers(questions, form({ q1: "a", q2: "custom", q3: "custom" }, { q2: " ", q3: "" }));
	assert.equal(blank.empty, "q2");
	assert.equal(JSON.stringify(blank.answers), JSON.stringify({ q1: "a" }));
});
