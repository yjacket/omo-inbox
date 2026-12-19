import { chiefLines } from "./live-facts.mjs";
import { INQUIRY_MAX_MS, REASON_LINES, TALK_MAX, TALK_TEXT_MAX } from "./org/inquiry.mjs";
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
const ANSWER_PREFIX = "총괄의 답: ";
const LAST_ANSWER_MS = 24 * 60 * 60 * 1000;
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

/** "15시 12분", or "15시" on the hour, in the owner's time zone. */
function spokenTime(ms, tz) {
	const [hour, minute] = localIso(ms, tz).slice(11, 16).split(":").map(Number);
	return minute ? `${hour}시 ${minute}분` : `${hour}시`;
}

/**
 * The unanswered line names no request or progress text, only when the request was handed over, why it ended and how
 * far it got (README "Live voice"): free text stays on the card.
 */
function unansweredLine({ why, createdAt, last, nowMs, tz }) {
	const handed = `${spokenTime(createdAt, tz)}에 넘긴 요청`;
	const head = why === "overdue" ? `${handed}에 총괄이 ${INQUIRY_MAX_MS / 60000}분 안에 답하지 못했고`
		: why === "ended" ? `${handed}은 총괄 세션이 답 없이 끝났고`
		: `${handed}에 총괄이 아직 답하지 못했고`;
	if (!last) return `${head}, 진행 보고는 없었습니다.`;
	const minutes = Math.floor(Math.max(0, nowMs - last.at) / 60000);
	return `${head}, 진행 보고는 ${last.n}번, 마지막은 ${minutes < 1 ? "방금" : `${minutes}분 전`}입니다.`;
}

export function createLiveInquiry({
	org, command, now, resumeMs, watchMs, setTimer, clearTimer, model, policy, speak, refused, replyText,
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

	/**
	 * The newest answer the chief gave to a request of this talk in the last day, `{at, text}` or null: the short answer
	 * already said for it, else the answer without its evidence lines, so a talk begun after the resume window still has it.
	 */
	async function lastAnswer(convId) {
		const nowMs = now();
		const row = (await rowsFor(convId))
			.filter(({ state, answeredAt }) => state === "answered" && nowMs - answeredAt <= LAST_ANSWER_MS)
			.sort((a, b) => b.answeredAt - a.answeredAt)[0];
		if (!row) return null;
		const said = loadState(convId).inquiries?.[row.id];
		if (said?.state === "answered") return { at: row.answeredAt, text: said.say.startsWith(ANSWER_PREFIX) ? said.say.slice(ANSWER_PREFIX.length) : said.say };
		const body = withoutEvidence(row.text);
		return { at: row.answeredAt, text: speak(body.trim() ? body : POINTER) };
	}

	async function status(convId) {
		const lines = chiefLines(await org.query.state(), now(), { tz: policy().tz, last: await lastAnswer(convId) });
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

	/** An unanswered row's speech and card, built from the row as it is now: no stored or logged sentence is reused. */
	function unanswered({ id, intent, progress, reason, createdAt }) {
		const why = REASON_LINES[reason] ? reason : "silent";
		const last = progress?.at(-1);
		return {
			state: "unanswered", intent,
			say: unansweredLine({ why, createdAt, last, nowMs: now(), tz: policy().tz }),
			card: { title: "총괄의 답 없음", lines: [intent, REASON_LINES[why], ...(last ? [`마지막 진행: ${last.text}`] : [])], href: null, inquiry: id },
		};
	}

	async function make(row, recorded) {
		if (row.state !== "answered") return unanswered(row);
		const { id, intent, text } = row;
		let say = recorded?.text;
		if (say == null) {
			const body = withoutEvidence(text);
			say = body.trim() ? speak(`${ANSWER_PREFIX}${await shorten(body)}`) : speak(POINTER);
		}
		return { state: "answered", intent, say, card: { title: "총괄의 답", lines: [intent, ...answerLines(text).filter((line) => line.trim())], href: null, inquiry: id } };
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
		const ready = [];
		// Rows arrive newest first; the page reads requests oldest first.
		for (const row of [...rows].reverse()) {
			if (isOpen(row.state)) {
				if (!known.has(inquiryKey(row))) ready.push(() => openItem(row));
				continue;
			}
			if (row.toldAt !== null || known.has(inquiryKey(row))) continue;
			const result = await prepare(convId, row);
			if (result) ready.push(result.state === "unanswered" ? () => item(row.id, unanswered(row)) : () => result);
		}
		// Built after every awaited write: a shared or queued preparation may have finished well before this delivery,
		// and an unheard timeout is said as its row stands now.
		return ready.map((build) => build());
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

	return { ask, status, lastAnswer, backing, history, inquiries, inquiriesChanged, close };
}
