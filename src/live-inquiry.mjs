import { chiefLines } from "./live-facts.mjs";
import { INQUIRY_MAX_MS, plainText, REASON_LINES, TALK_MAX, TALK_TEXT_MAX } from "./org/inquiry.mjs";
import { localIso } from "./org/ownerweek.mjs";

export const INQUIRY_TOOLS = [
	["ask_chief", "Hand a question needing judgement, planning or research to the chief's own session. Returns at once; the answer comes later.", { intent: { type: "string" } }, ["intent"]],
	["chief_status", "What the chief's own session works on now and what it finished.", {}],
];

const REFUSALS = {
	no_chief: "총괄이 없습니다.",
	paused: "팀이 멈춰 있어 총괄에게 넘길 수 없습니다.",
	chief_budget: "총괄의 예산이 다 차서 넘길 수 없습니다.",
	inquiry_limit: "총괄이 처리 중인 요청이 세 건이라 더 넘길 수 없습니다.",
};

const chiefTurnId = (id, state) => `chief-${id}-${state}`;
const isOpen = (state) => state === "queued" || state === "launched";
const EVIDENCE = /^\s*근거\s*:/;
// Every mandatory line break an answer can carry: CRLF, then LF, VT, FF, CR, NEL and the Unicode line and paragraph separators.
const LINE_BREAK = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;
const POINTER = "총괄의 답이 카드에 있습니다.";
const LETTERS = new Intl.Segmenter("ko", { granularity: "grapheme" });
const CLOSERS = "\"'”’)\\]」』】）》〉";
// A run holding any of these ends a sentence, spaced or not, and goes as one: between two values it leaves a comma.
const TERMINAL = new RegExp(`[.?!…。？！]*[?!…。？！][.?!…。？！]*([${CLOSERS}]*)`, "gu");
// A period ends one before a space or the end, or after a Korean word or a mark even with no space (했습니다.3건): a
// decimal has a number before its dot, so 3.5, v2.0 and the inner dot of U.S stay.
const PERIOD = new RegExp(`\\.+([${CLOSERS}]*)(?=\\s|$)|(?<=[^\\x00-\\x7F])\\.+([${CLOSERS}]*)`, "gu");
// A pair holding nothing to hear once marks are out: (*), 「**」, (?).
const HOLLOW_PAIR = new RegExp([
	"\\([^()\\p{L}\\p{N}\\p{Extended_Pictographic}]*\\)", "\\[[^[\\]\\p{L}\\p{N}\\p{Extended_Pictographic}]*\\]",
	"[“‘「『【（《〈][^“”‘’「」『』【】（）《》〈〉\\p{L}\\p{N}\\p{Extended_Pictographic}]*[”’」』】）》〉]",
].join("|"), "gu");
// Quotes that open and close alike pair in order, so the gap between two quoted words is never taken for a pair.
const SAME_QUOTES = /"([^"]*)"|'([^']*)'/g;
const HEARD = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
const speaks = (text) => /[\p{L}\p{N}]/u.test(text);

/** The page's key for a request in one state; an open request's key also moves with each progress line. */
function inquiryKey(row) {
	if (!isOpen(row.state)) return `${row.id}:${row.state}`;
	return `${row.id}:${row.state}:${row.progress.at(-1)?.n ?? 0}`;
}

const item = (id, stored) => ({
	id, turnId: chiefTurnId(id, stored.state), ...stored, key: inquiryKey({ id, state: stored.state }),
	card: { ...stored.card, inquiry: id },
});

const answerLines = (text) => text.split(LINE_BREAK);

/** The chief's evidence lines are for the card; the spoken answer leaves them out. */
function withoutEvidence(text) {
	return answerLines(text).filter((line) => !EVIDENCE.test(line)).join("\n");
}

/** Plain text as one clause: marks out, its sentence ends turned into commas, no question left; "" with nothing to hear. */
function clause(text, speakable) {
	const said = withoutHollowPairs(withoutHollowPairs(text).replace(/[*#|>]+/g, " "))
		.replace(TERMINAL, "$1, ").replace(PERIOD, "$1$2, ");
	// Only the commas made here or spaced as separators are tidied: 2,000,000 keeps its own.
	const tidy = withoutHollowPairs(speakable(said, Infinity)).replace(/\s+(?=,)/gu, "").replace(/,(?:\s*,)+/gu, ",")
		.replace(/\s{2,}/gu, " ").replace(/^[,;:\s]+|[,;:\s]+$/gu, "");
	return speaks(tidy) ? tidy : "";
}

function withoutHollowPairs(text) {
	let out = text;
	// Nested pairs empty one level at a time: "[ (*) ]".
	for (let before = ""; before !== out;) {
		before = out;
		out = out.replace(HOLLOW_PAIR, " ").replace(SAME_QUOTES, (pair, double, single) => (HEARD.test(double ?? single) ? pair : " "));
	}
	return out;
}

/** The clause cut between whole letters to fit with its ellipsis, or "" when what fits holds nothing to hear. */
function fit(said, room) {
	if (said.length <= room) return said;
	let kept = "";
	for (const { segment } of LETTERS.segment(said)) {
		if (kept.length + segment.length + 1 > room) break;
		kept += segment;
	}
	kept = kept.replace(/[,;:\s]+$/u, "");
	return speaks(kept) ? `${kept}…` : "";
}

/** One sentence: the reason, the request fitted to the room left, and the last progress, cut only when nothing else gives. */

function unansweredLine(prefix, request, last, maxChars) {
	// Only when the reason and the progress alone pass the limit is the progress cut, between whole letters.
	const shown = fit(last, maxChars - `${prefix}; 마지막 진행: .`.length);
	const tail = shown ? `; 마지막 진행: ${shown}.` : ".";
	// The request takes what room is left; with no letter of it fitting it goes, colon and all.
	const fitted = fit(request, maxChars - `${prefix}: `.length - tail.length);
	return fitted ? `${prefix}: ${fitted}${tail}` : `${prefix}${tail}`;
}

export function createLiveInquiry({
	org, command, now, resumeMs, watchMs, setTimer, clearTimer, model, policy, speak, speakable, refused, replyText,
	serial, loadState, saveState, readTurns, record,
}) {
	const held = new Set();
	const inFlight = new Map();
	const rowsFor = (convId) => org.exists() ? org.query.inquiries({ convId }) : [];

	/** What a statement about a hand-over can refer to: a request of this talk that is still open, one that ended inside the resume window ("recent"), or nothing. */
	async function backing(convId) {
		const rows = await rowsFor(convId);
		if (rows.some(({ state }) => isOpen(state))) return "open";
		const from = now() - resumeMs;
		return rows.some(({ closedAt, createdAt }) => (closedAt ?? createdAt) >= from) ? "recent" : "none";
	}

	function openItem(row) {
		const { progress } = row;
		const { tz } = policy();
		return {
			id: row.id, key: inquiryKey(row), state: row.state, intent: row.intent,
			createdAt: row.createdAt, launchedAt: row.launchedAt, progress,
			card: {
				title: row.state === "queued" ? "총괄에게 넘김" : "총괄이 하는 중",
				lines: [row.intent, ...progress.map(({ at, text }) => `${localIso(at, tz).slice(11, 16)} ${text}`)],
				href: null, inquiry: row.id,
			},
		};
	}

	async function history(convId, state) {
		const rows = await rowsFor(convId);
		const byId = new Map(rows.map((row) => [row.id, row]));
		const closed = Object.entries(state.inquiries ?? {}).map(([id, stored]) => {
			const row = byId.get(id);
			const told = !row || (row.state === stored.state && row.toldAt != null);
			return { ...item(id, stored), told };
		});
		const open = rows.filter((row) => isOpen(row.state)).sort((a, b) => a.createdAt - b.createdAt).map(openItem);
		return [...closed, ...open];
	}

	async function ask(convId, id, intent) {
		const from = now() - resumeMs;
		const talk = readTurns(convId).filter((turn) => turn.final && turn.at >= from).slice(-TALK_MAX)
			.map(({ role, text }) => ({ role, text: [...text].slice(0, TALK_TEXT_MAX).join("") }));
		const opened = await command(convId, id, "inquiry.open", { convId, intent, talk });
		if (!opened.ok) return refused(opened.code, REFUSALS[opened.code]);
		const prefix = opened.result.existing ? "이미 총괄에게 넘긴 요청입니다" : "총괄에게 넘겼습니다";
		return { ok: true, speech: speak(`${prefix}: ${intent}`), inquiry: { id: opened.result.docketId } };
	}

	async function status() {
		const lines = chiefLines(await org.query.state(), now());
		return { ok: true, speech: speak(lines.join("\n")), lines };
	}

	async function shorten(text) {
		const { models, thinking } = policy().voice.brain;
		let reply;
		try {
			reply = await model.complete({
				purpose: "inquiry", models, thinking,
				systemPrompt: "총괄의 답을 말로 전할 한두 문장으로 줄이세요. 결론부터 말하고 숫자와 이름은 그대로 두며 내용을 보태지 마세요. 요약문만 출력하세요.",
				prompt: text,
			});
		} catch {
			return speak(text);
		}
		const short = reply?.ok && typeof reply.text === "string" ? replyText(reply.text) : null;
		return (typeof short === "string" && speak(short)) || speak(text);
	}

	async function make({ id, state, intent, text, progress, reason }, recorded) {
		const answered = state === "answered";
		const why = REASON_LINES[reason] ? reason : "silent";
		const last = progress?.at(-1)?.text;
		let say = recorded?.text;
		if (say == null) {
			if (answered) {
				const body = withoutEvidence(text);
				say = body.trim() ? speak(`총괄의 답: ${await shorten(body)}`) : speak(POINTER);
			} else {
				const prefix = why === "overdue" ? `총괄이 ${INQUIRY_MAX_MS / 60000}분 안에 답하지 못했습니다`
					: why === "ended" ? `총괄 세션이 답 없이 끝났습니다`
					: `총괄이 아직 답하지 못했습니다`;
				// A progress line is plain by its own rule; the request is said only when it is plain too. The line is built
				// to fit, so no shaping pass runs over it.
				const request = plainText(intent) ? clause(intent, speakable) : "";
				say = unansweredLine(prefix, request, last ? clause(last, speakable) : "", policy().voice.maxChars);
			}
		}
		const title = answered ? "총괄의 답" : "총괄의 답 없음";
		const lines = answered
			? [intent, ...answerLines(text).filter((line) => line.trim())]
			: [intent, REASON_LINES[why], ...(last ? [`마지막 진행: ${last}`] : [])];
		return { state, intent, say, card: { title, lines, href: null, inquiry: id } };
	}

	function prepare(convId, row) {
		const { id } = row;
		const key = `${id}:${row.state}`;
		if (inFlight.has(key)) return inFlight.get(key);
		const saved = loadState(convId).inquiries?.[id];
		if (saved?.state === row.state) return item(id, saved);
		if (saved?.state === "answered") return null;

		// A crash after the append but before saveState leaves the canonical speech in the log.
		const turnId = chiefTurnId(id, row.state);
		const recorded = readTurns(convId).find((turn) => turn.turnId === turnId);
		// Share the work through persistence. Only the write joins the owner's turn queue.
		const work = make(row, recorded).then((stored) => serial(convId, () => {
			const state = loadState(convId);
			state.inquiries ??= {};
			// A newer query may have finished while this timeout waited for the queue.
			if (state.inquiries[id]?.state === "answered") return null;
			if (!recorded) record(convId, { turnId, role: "assistant", via: "chief", text: stored.say, final: true });
			state.inquiries[id] = stored;
			saveState(convId, state);
			return item(id, stored);
		})).finally(() => inFlight.delete(key));
		inFlight.set(key, work);
		return work;
	}

	async function deliver(convId, known) {
		const rows = await rowsFor(convId);
		const items = [];
		// Rows arrive newest first; the page reads requests oldest first.
		for (const row of [...rows].reverse()) {
			if (isOpen(row.state)) {
				if (!known.has(inquiryKey(row))) items.push(openItem(row));
				continue;
			}
			if (row.toldAt !== null || known.has(inquiryKey(row))) continue;
			const result = await prepare(convId, row);
			if (result) items.push(result);
		}
		return items;
	}

	// Register before querying so a concurrent answer cannot fall between the read and the wait.
	function inquiries({ convId, known }) {
		const keys = new Set(Array.isArray(known) && known.every((key) =>
			typeof key === "string" && /^[A-Za-z0-9_-]+:(answered|unanswered|(queued|launched):\d{1,6})$/.test(key)) ? known : []);
		return new Promise((resolve, reject) => {
			// loadState goes through live's convDir validator before any hold is registered.
			loadState(convId);
			const entry = {
				settle(items, error) {
					if (!held.delete(entry)) return;
					clearTimer(timer);
					if (error) reject(error);
					else resolve({ items });
				},
				async check() {
					try {
						const items = await deliver(convId, keys);
						if (items.length) entry.settle(items);
					} catch (error) {
						entry.settle([], error);
					}
				},
			};
			const timer = setTimer(() => entry.settle([]), watchMs);
			held.add(entry);
			entry.check();
		});
	}

	function inquiriesChanged() {
		return Promise.all([...held].map((entry) => entry.check()));
	}

	function close() {
		for (const entry of held) entry.settle([]);
	}

	return { ask, status, backing, history, inquiries, inquiriesChanged, close };
}
