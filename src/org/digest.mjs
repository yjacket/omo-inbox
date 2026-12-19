/**
 * Worker feedback made fit to hear (plan todo 15). Pure: the text scrub and the
 * work ranking are passed in.
 */
import { speaks } from "../brief.mjs";

export const SCREEN_POINTER = "나머지는 화면에서 보세요.";

const LIST_ITEMS_SPOKEN = 3;
const LIST_MARK = /^\s*(?:[-*+•]|\d+[.)])\s+/;
// Bounded by anything but a letter or digit, so `_k-…_` and `k-…_결과` count as ids too.
const ORG_ID = /(?<![A-Za-z0-9])[wtpdk]-\d{6}-[a-z0-9]{6}(?![A-Za-z0-9])/g;
// An id goes with what underscores join to it in ASCII (`report_k-…_v2`); a word in another script after `_` stays.
const ORG_ID_WITH_UNDERSCORES = new RegExp(`(?:[A-Za-z0-9-]*_)*${ORG_ID.source}(?:_[A-Za-z0-9-]*)*`, "g");
// Ids go after speakable, which drops links, paths and code whole: cutting an id out first would split them and leave the rest heard.
// A pair holding no letter, number or emoji, as a removed id or moved punctuation can leave: "( )", "(“, ”)".
const HOLLOW_PAIR = /\([^()\p{L}\p{N}\p{Extended_Pictographic}]*\)|\[[^[\]\p{L}\p{N}\p{Extended_Pictographic}]*\]|"[^"\p{L}\p{N}\p{Extended_Pictographic}]*"|“[^“”\p{L}\p{N}\p{Extended_Pictographic}]*”|'[^'\p{L}\p{N}\p{Extended_Pictographic}]*'|「[^「」\p{L}\p{N}\p{Extended_Pictographic}]*」|『[^『』\p{L}\p{N}\p{Extended_Pictographic}]*』/gu;
function withoutHollowPairs(text) {
	let out = text;
	// Nested pairs empty one level at a time: "[ (k-…) ]".
	for (let before = ""; before !== out;) {
		before = out;
		out = out.replace(HOLLOW_PAIR, " ");
	}
	return out;
}
function withoutOrgIds(text) {
	return withoutHollowPairs(text.replace(ORG_ID_WITH_UNDERSCORES, " ")).replace(/\s{2,}/g, " ").replace(/^[,;:\s]+|[,;:\s]+$/g, "");
}
const SENTENCE_BREAK = /(?<=[.?!…。？！]["'”’)\]]*)\s+/;
const CLOSERS = "\"'”’)\\]」』";
// A run holding any of these ends a sentence, spaced or not, and goes as one: between two values it leaves a comma.
const TERMINAL = new RegExp(`[.?!…。？！]*[?!…。？！][.?!…。？！]*([${CLOSERS}]*)`, "gu");
// A period ends one only before a space or the end: 3.5, v2.0 and U.S inside stay.
const PERIOD = new RegExp(`\\.+([${CLOSERS}]*)(?=\\s|$)`, "gu");
const QUESTION = /[?？]["'”’)\]]*$/;

const isTableLine = (line) => line.trimStart().startsWith("|") || line.split("|").length > 2;

/** Drops what cannot be heard while the text still has its lines. */
function heardLines(text) {
	const kept = [];
	let dropped = false;
	let listed = 0;
	for (const line of text.split(/\r?\n/)) {
		if (isTableLine(line)) {
			dropped = true;
			continue;
		}
		const mark = LIST_MARK.exec(line);
		if (mark) {
			listed += 1;
			if (listed > LIST_ITEMS_SPOKEN) {
				dropped = true;
				continue;
			}
		} else if (line.trim() !== "") {
			listed = 0;
		}
		// The marker goes too: "1." would otherwise count as a sentence.
		const body = mark ? line.slice(mark[0].length) : line;
		if (body.search(ORG_ID) !== -1) dropped = true;
		kept.push(body);
	}
	return { text: kept.join("\n"), dropped };
}

/**
 * Text as one clause that shapeSpeech keeps whole inside a longer sentence: no organization id, what speakable leaves
 * (no table marks, so no line reads as a table), its sentence ends turned into commas and no question mark left.
 */
export function spokenClause(text, speakable) {
	const clause = withoutHollowPairs(withoutOrgIds(speakable(text, Infinity)).replace(TERMINAL, "$1, ").replace(PERIOD, "$1, "))
		.replace(/\s*,[\s,]*/gu, ", ")
		.replace(/^[,;:\s]+|[,;:\s]+$/gu, "");
	return speaks(clause) ? clause : "";
}

export function shapeSpeech(text, { maxSentences, maxQuestions, maxChars, speakable }) {
	const heard = heardLines(text);
	// The pointer takes one of the allowed sentences, and its characters and the space before it.
	const sentenceRoom = heard.dropped ? maxSentences - 1 : maxSentences;
	const charRoom = heard.dropped ? maxChars - SCREEN_POINTER.length - 1 : maxChars;
	// Scrubbed whole first and ids out before the scrub runs again with the limit, so its cut never splits what it would remove.
	const scrubbed = speakable(withoutOrgIds(speakable(heard.text, Infinity)), charRoom);
	const clipped = scrubbed.endsWith("…") && !heard.text.trimEnd().endsWith("…");
	const sentences = scrubbed.split(SENTENCE_BREAK).filter(Boolean);
	const questions = sentences.filter((sentence) => QUESTION.test(sentence));
	const surplus = new Set(questions.slice(0, Math.max(0, questions.length - maxQuestions)));
	const kept = sentences.filter((sentence) => !surplus.has(sentence)).slice(0, sentenceRoom);
	const overflow = heard.dropped || clipped || kept.length < sentences.length;
	if (heard.dropped) kept.push(SCREEN_POINTER);
	return { speech: kept.join(" "), overflow };
}

/** The persona that speaks: the one named, else the organization's head, else the chief. */
function speaker(registry, personaId, orgId) {
	const byId = (id) => registry.personas.find((persona) => persona.id === id && persona.state !== "retired");
	const persona = byId(personaId)
		?? byId(registry.orgs.find((org) => org.id === orgId)?.headId)
		?? registry.personas.find((entry) => entry.kind === "chief");
	return { personaId: persona.id, name: persona.name };
}

/** The screen holds the full text, and the spoken source too when the full text lacks it. */
function cardLines(full, spoken) {
	return (full.includes(spoken) ? full : [full, spoken].filter(Boolean).join("\n")).split(/\r?\n/);
}

/** `rank(items)` returns the work items in order; the caller binds the goals and the time into it. */
export function buildDigest({ items, proposals, reminders, registry, policy, rank, speakable }) {
	const ranked = rank(items);
	const position = new Map(ranked.map((item, index) => [item.id, index]));
	const placeOf = (proposal) => position.get(proposal.workId) ?? ranked.length;

	function entry({ id, kind, org, personaId, text, card, workId, proposalId }) {
		const from = speaker(registry, personaId, org);
		const { speech } = shapeSpeech(text, { ...policy.voice, speakable });
		return { id, kind, org, from, speakable: [from.name, speech].filter(Boolean).join(": "), card, workId, proposalId };
	}

	const asks = proposals
		.filter((proposal) => proposal.state === "open" && proposal.asked === "owner")
		.sort((left, right) => placeOf(left) - placeOf(right))
		.map((proposal) => {
			const revision = proposal.revisions.at(-1);
			return entry({
				id: proposal.id,
				kind: "ask",
				org: proposal.org,
				personaId: items.find((item) => item.id === proposal.workId)?.assignee,
				text: revision.speakable,
				card: { title: proposal.question, lines: cardLines(revision.text, revision.speakable), href: `/org#${proposal.id}` },
				workId: proposal.workId,
				proposalId: proposal.id,
			});
		});

	const reports = ranked
		.filter((item) => (item.state === "decide" || item.state === "done") && !item.heardAt)
		.map((item) => entry({
			id: item.id,
			kind: "report",
			org: item.org,
			personaId: item.assignee,
			text: item.report.speakable,
			card: { title: item.title, lines: cardLines(item.report.summary, item.report.speakable), href: `/org#${item.id}` },
			workId: item.id,
			proposalId: null,
		}));

	const reminded = reminders.map((reminder) => entry({
		id: reminder.key,
		kind: "reminder",
		org: reminder.org,
		personaId: reminder.from?.personaId,
		text: reminder.speakable,
		card: reminder.card,
		workId: null,
		proposalId: null,
	}));

	return [...asks, ...reports, ...reminded];
}
