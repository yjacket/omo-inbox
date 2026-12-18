import test from "node:test";
import assert from "node:assert/strict";

import { speakable } from "../src/brief.mjs";
import { SCREEN_POINTER, buildDigest, shapeSpeech } from "../src/org/digest.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";

const identity = (text) => text.replace(/\s+/g, " ").trim();
const shape = (text, scrub = identity) => shapeSpeech(text, { ...DEFAULT_POLICY.voice, speakable: scrub });

const WORK_ID = "w-261207-abc123";

const registry = {
	orgs: [{ id: "lab", headId: "lead" }],
	personas: [
		{ id: "chief", org: "office", kind: "chief", name: "Dana" },
		{ id: "lead", org: "lab", kind: "head", name: "Morgan" },
		{ id: "maker", org: "lab", kind: "role", name: "Riley" },
	],
};

const work = (id, state, extra = {}) => ({
	id,
	org: "lab",
	title: id,
	state,
	assignee: "maker",
	heardAt: null,
	report: { summary: "Full summary.", speakable: "It is finished." },
	...extra,
});

const proposal = (id, extra = {}) => ({
	id,
	org: "lab",
	workId: null,
	question: "Which one?",
	state: "open",
	asked: "owner",
	revisions: [{ n: 1, text: "Old text.", speakable: "Old words." }, { n: 2, text: "New text.", speakable: "Pick one." }],
	...extra,
});

const reminder = {
	key: "due-1",
	at: 1,
	org: "lab",
	from: { personaId: "chief" },
	speakable: "One thing is due.",
	card: { title: "Due", lines: ["One thing"], href: "/org#due-1" },
};

const digest = (input) => buildDigest({
	items: [],
	proposals: [],
	reminders: [],
	registry,
	policy: DEFAULT_POLICY,
	rank: (items) => items,
	speakable,
	...input,
});

test("three sentences become two with overflow", () => {
	assert.deepEqual(shape("One. Two. Three."), { speech: "One. Two.", overflow: true });
	assert.deepEqual(shape("One. Version 2.5 works."), { speech: "One. Version 2.5 works.", overflow: false });
});

test("two questions keep only the last one", () => {
	assert.deepEqual(shape("First? Second?"), { speech: "Second?", overflow: true });
	assert.deepEqual(shape("First? Fact. Second?"), { speech: "Fact. Second?", overflow: true });
});

test("the injected scrub runs whole first, then again with the policy's maxChars, and that result is spoken", () => {
	const limits = [];
	const { speech } = shape("See https://example.com/a now.", (text, limit) => {
		limits.push(limit);
		return identity(text.replace(/https?:\/\/\S+/g, ""));
	});
	assert.deepEqual(limits, [Infinity, DEFAULT_POLICY.voice.maxChars]);
	assert.ok(!speech.includes("http"));
});

test("a text clipped by the scrub counts as overflow", () => {
	assert.equal(shape("word ".repeat(DEFAULT_POLICY.voice.maxChars), speakable).overflow, true);
});

test("the screen pointer takes the place of the last allowed sentence", () => {
	const text = "요약입니다.\n| 이름 | 값 |\n자세히는 https://ex.com/a 보세요. 셋째.";
	const { speech, overflow } = shape(text, speakable);
	const sentences = speech.split(/(?<=[.?!…])\s+/);
	assert.equal(overflow, true);
	assert.ok(sentences.length <= DEFAULT_POLICY.voice.maxSentences);
	assert.equal(sentences.at(-1), SCREEN_POINTER);
	assert.deepEqual(shapeSpeech(text, { ...DEFAULT_POLICY.voice, maxSentences: 1, speakable }), { speech: SCREEN_POINTER, overflow: true });
});

test("the screen pointer counts toward maxChars", () => {
	const { maxChars } = DEFAULT_POLICY.voice;
	const { speech } = shape(`${"word ".repeat(maxChars / 5 - 1)}end.\n| cell |`, speakable);
	assert.ok(speech.length <= maxChars);
	assert.ok(speech.endsWith(SCREEN_POINTER));
});

test("only three lines of one list are spoken, and the next list starts over", () => {
	const { speech, overflow } = shape("1. alpha\n2. bravo\n\n3. charlie\n4. delta\nThen\n- echo");
	assert.equal(overflow, true);
	assert.equal(speech, `alpha bravo charlie Then echo ${SCREEN_POINTER}`);
});

test("table cells and organization ids are not spoken but stay on the card", () => {
	const text = `The result of ${WORK_ID} follows\n| item | cellvalue |\nand it passed.`;
	const [spoken] = digest({ items: [work(WORK_ID, "done", { report: { summary: "", speakable: text } })] });
	assert.ok(!spoken.speakable.includes("cellvalue"));
	assert.ok(!spoken.speakable.includes(WORK_ID));
	assert.ok(spoken.speakable.endsWith(SCREEN_POINTER));
	assert.deepEqual(spoken.card.lines, text.split("\n"));
});

test("proposals come before reports before reminders, and heard or unasked records are skipped", () => {
	const result = digest({
		items: [
			work("w-low", "done"),
			work("w-heard", "done", { heardAt: 5 }),
			work("w-active", "active"),
			work("w-high", "decide"),
		],
		proposals: [
			proposal("p-none"),
			proposal("p-low", { workId: "w-low" }),
			proposal("p-chief", { asked: "chief" }),
			proposal("p-parked", { state: "parked" }),
			proposal("p-high", { workId: "w-high" }),
		],
		reminders: [reminder],
		rank: (items) => [...items].reverse(),
	});
	assert.deepEqual(result.map((item) => [item.kind, item.id]), [
		["ask", "p-high"],
		["ask", "p-low"],
		["ask", "p-none"],
		["report", "w-high"],
		["report", "w-low"],
		["reminder", "due-1"],
	]);
});

test("each digest item names its sender first and carries the DIGEST fields", () => {
	const result = digest({
		items: [work("w-one", "done")],
		proposals: [proposal("p-one")],
		reminders: [reminder],
	});
	assert.deepEqual(result.map((item) => item.from), [
		{ personaId: "lead", name: "Morgan" },
		{ personaId: "maker", name: "Riley" },
		{ personaId: "chief", name: "Dana" },
	]);
	for (const item of result) assert.ok(item.speakable.startsWith(item.from.name));
	const [ask, report, reminded] = result;
	assert.ok(ask.speakable.endsWith("Pick one."));
	assert.deepEqual(ask.card.lines, ["New text.", "Pick one."]);
	assert.deepEqual([ask.card.href, ask.workId, ask.proposalId], ["/org#p-one", null, "p-one"]);
	assert.deepEqual([report.card.href, report.workId, report.proposalId], ["/org#w-one", "w-one", null]);
	assert.deepEqual(reminded.card, reminder.card);
});

test("an id inside a link or a path never leaves the rest of it to be heard, and an id on its own still is dropped", () => {
	const linked = shape("결과는 https://example.invalid/w-261207-abc123?token=ABCD 에 있습니다.", speakable);
	assert.deepEqual(linked, { speech: `결과는 에 있습니다. ${SCREEN_POINTER}`, overflow: true });
	const pathed = shape("파일은 /home/w-261207-abc123/PRIVATE 와 C:\\Users\\w-261207-abc123\\PRIVATE 에 있습니다.", speakable);
	assert.ok(!pathed.speech.includes("PRIVATE") && !pathed.speech.includes("w-261207"), pathed.speech);
	const bare = shape(`일감 ${WORK_ID} 확인했습니다.`, speakable);
	assert.deepEqual(bare, { speech: `일감 확인했습니다. ${SCREEN_POINTER}`, overflow: true });
});
