import { MAX_BODY } from "../notices.mjs";
import { redact } from "../redact.mjs";
import { budgetAsked, budgetCard } from "./dispatch.mjs";
import { OrgError } from "./store.mjs";

/** An open request with no sign of life (made, session start, progress) for this long ends as unanswered. */
export const INQUIRY_WAIT_MS = 600000;
/** However much progress comes, an open request ends this long after it was made. */
export const INQUIRY_MAX_MS = 1800000;
export const INQUIRY_NOTICE_MS = 60000;
export const PROGRESS_MAX = 120;
export const PROGRESS_KEEP = 5;
// What speech never reads, so a line said as written holds none of it (README "Chief"): links, a slash not between two
// numbers (paths), backslashes, code marks, assignments and addresses, ids, hex runs, secret labels and long ASCII runs.
const TECHNICAL = [
	/:\/\/|\bwww\./i,
	/[\\`=@]/,
	/(?<!\d)\/|\/(?!\d)/,
	// Ids count wherever they stand, even glued to a word or a number.
	/[a-z]-\d{6}-[a-z0-9]{6}|\d{6}-[a-z0-9]{4}/i,
	// After a number, 0x is read as times (10x2) unless four or more hex digits follow.
	/(?<!\d)0x[0-9a-f]+|0x[0-9a-f]{4,}|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}/i,
	/(?:pass(?:word|wd|code)|pwd|pin|token|secret|credential|(?:api|access|private|secret)[\s_-]*key|비밀\s*번호|비번|암호|패스워드|토큰|(?:인증|비밀|api|액세스)\s*키)[\s*_#|>]*[:：]|bearer\s+\S/iu,
	/(?:sk-|ghp_|github_pat_|xox[abp]-|AKIA)[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{6,}/,
	/[!-~]{15,}/,
];
// A word, then a dot and what follows it; the lookbehind starts the stem at a word's start.
const DOTTED = /(?=(?<![\p{L}\p{N}_-])([\p{L}\p{N}_-]*)\.([\p{L}\p{N}_-]+))/gu;
const EXTENSION = /^(?:[A-Za-z][A-Za-z0-9]*|(\d+[A-Za-z][A-Za-z0-9]*))(?![A-Za-z0-9])/;
// Extensions that start with a number, so a number before them is a file name and not a value with a unit (3.5ms).
const NUMBER_LED_EXTENSION = /^(?:7z|3gp|3g2|3ds|3mf)/i;
// A Korean sentence ends on one of these, so a dot after it and 한국 starts a sentence, not the 한국 domain.
const SENTENCE_END = /[다요죠음함됨임까니네군오]$/u;

/**
 * A file or a domain: main.c, 1.c, .env, backup.7z, 2026.7z, 급여명세서.pdf, 사내.한국. Not an abbreviation (one letter, a
 * dot, one letter: e.g., U.S., a.m.), a number (3.5, 2026.12.19, v2.0), a value with a unit (3.5ms) or a Korean sentence
 * end before a word (했습니다.승인, 했습니다.한국어).
 */
function dottedName(text) {
	for (const [, stem, after] of text.matchAll(DOTTED)) {
		if ((after.startsWith("한국") && !SENTENCE_END.test(stem)) || NUMBER_LED_EXTENSION.test(after)) return true;
		const ext = EXTENSION.exec(after);
		if (!ext) continue;
		if (stem === "") return true;
		if (ext[1] && !/\p{L}/u.test(stem)) continue;
		if (/^\p{L}$/u.test(stem) && ext[0].length === 1) continue;
		return true;
	}
	return false;
}

/** Text speech can say as written: nothing technical and nothing redaction would hide. */
export const plainText = (text) => redact(text) === text && !dottedName(text) && !TECHNICAL.some((pattern) => pattern.test(text));
export const EARLIER_MAX = 3;
/** How far back the chief's ended requests and a follow-up's earlier answers reach. */
export const RECENT_MS = 1800000;
/** Why an unanswered request ended, as the owner reads and hears it. */
export const REASON_LINES = {
	silent: `${INQUIRY_WAIT_MS / 60000}분 동안 소식 없음`,
	overdue: `${INQUIRY_MAX_MS / 60000}분 넘김`,
	ended: "세션이 답 없이 끝남",
};
export const INQUIRY_OPEN_MAX = 3;
export const INTENT_MAX = 200;
export const TALK_MAX = 12;
export const TALK_TEXT_MAX = 300;
export const ANSWER_MAX = 8000;

const isOpen = (d) => d.state === "queued" || d.state === "launched";
const closedAt = (d) => d.answeredAt ?? d.endedAt ?? d.failedAt ?? 0;
const publicState = (d) => isOpen(d) ? d.state : d.state === "done" ? "answered" : "unanswered";
const fits = (text, max) => typeof text === "string" && [...text].length <= max;
/** Records from before reasons existed: a timeout was silence, a dispatch failure its session ending. */
const reasonOf = (d) => d.state !== "failed" ? null : d.reason ?? (d.endedAt != null ? "silent" : "ended");
const lastSign = (d) => Math.max(d.createdAt, d.launchedAt ?? 0, d.progress?.at(-1)?.at ?? 0);
const progressOf = (d) => (d.progress ?? []).map(({ n, text, at }) => ({ n, text, at }));

/** The only fields of a voice handover that can enter a docket. */
export function inquiryFacts({ convId, intent, talk }) {
	if (typeof convId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(convId) || typeof intent !== "string") return null;
	const normalized = intent.trim().replace(/\s+/gu, " ");
	if (!normalized || !fits(normalized, INTENT_MAX) || !Array.isArray(talk) || talk.length > TALK_MAX) return null;
	for (const turn of talk) {
		if (!["owner", "assistant"].includes(turn?.role) || !fits(turn.text, TALK_TEXT_MAX)) return null;
	}
	return { convId, intent: normalized, talk: talk.map(({ role, text }) => ({ role, text })) };
}

export function openInquiry(args, { id, at, chief, paused, dockets, refusal, proposals, period }) {
	const facts = inquiryFacts(args);
	if (!facts) throw new OrgError("bad_inquiry");
	const open = dockets.filter((d) => d.kind === "inquiry" && isOpen(d));
	const existing = open.find((d) => d.facts.convId === facts.convId && d.facts.intent === facts.intent);
	if (existing) return { existing: true, docket: existing };
	if (paused) throw new OrgError("paused");
	if (!chief) throw new OrgError("no_chief");
	if (refusal) return { card: budgetAsked(proposals, refusal.scope, period) ? null : budgetCard(refusal, period) };
	if (open.length >= INQUIRY_OPEN_MAX) throw new OrgError("inquiry_limit");
	const docket = {
		id, kind: "inquiry", org: "office", personaId: chief.id, subject: { type: "owner", id: "inquiry" },
		workId: null, proposalId: null, facts, attempt: 0, launchedAt: null, state: "queued", sessionId: null,
		createdAt: at, result: null, answeredAt: null, endedAt: null, failedAt: null, toldAt: null, noticedAt: null, spokenAt: null,
		progress: [], reason: null,
	};
	return { existing: false, docket };
}

export const inquiryLimits = (docket) => ({ silentMin: INQUIRY_WAIT_MS / 60000, closesAt: docket.createdAt + INQUIRY_MAX_MS });

/** How a request stood just before `t`: answered or unanswered and since when, or null while it was still open. */
function endedBefore(d, t) {
	if (d.answeredAt != null && d.answeredAt < t) return { state: "answered", answer: d.result, closedAt: d.answeredAt };
	const ended = d.endedAt ?? d.failedAt;
	return ended != null && ended < t ? { state: "unanswered", answer: null, closedAt: ended } : null;
}

/**
 * What a follow-up builds on: the requests of the same talk as they stood when it was made, ended at most RECENT_MS
 * before, newest first. Read at any later time the list stays the same.
 */
export function earlierInquiries(docket, dockets) {
	const from = docket.createdAt - RECENT_MS;
	return dockets.filter((d) => d.kind === "inquiry" && d.facts.convId === docket.facts.convId)
		.map((d) => ({ intent: d.facts.intent, ...endedBefore(d, docket.createdAt) }))
		.filter(({ closedAt: at }) => at >= from)
		.sort((a, b) => b.closedAt - a.closedAt).slice(0, EARLIER_MAX);
}

/** Only expiry sets endedAt. Dispatch failure does not grant permission to file late. */
export function changeInquiry(verb, docket, { at, sessionId, actor, args }) {
	if (docket?.kind !== "inquiry") throw new OrgError(verb === "inquiry.expire" ? "bad_state" : "not_found");
	const docketId = docket.id;
	switch (verb) {
		case "inquiry.answer": {
			const late = docket.state === "failed" && docket.endedAt != null && docket.answeredAt === null;
			if (!sessionId || docket.sessionId !== sessionId || actor.personaId !== docket.personaId ||
				(docket.state !== "launched" && !late)) throw new OrgError("bad_state");
			if (!fits(args.text, ANSWER_MAX) || !args.text.trim()) throw new OrgError("bad_answer");
			const next = { ...docket, state: "done", result: args.text, answeredAt: at, toldAt: null, noticedAt: null, spokenAt: null };
			return { next, result: { docketId, state: next.state } };
		}
		case "inquiry.progress": {
			if (!sessionId || docket.sessionId !== sessionId || actor.personaId !== docket.personaId || docket.state !== "launched") {
				throw new OrgError("bad_state");
			}
			const text = typeof args.text === "string" ? args.text.trim() : "";
			if (!text || !fits(text, PROGRESS_MAX) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) || !plainText(text)) throw new OrgError("bad_progress");
			const n = (docket.progress?.at(-1)?.n ?? 0) + 1;
			const progress = [...(docket.progress ?? []), { n, text, at }].slice(-PROGRESS_KEEP);
			return { next: { ...docket, progress }, result: { docketId, n } };
		}
		case "inquiry.expire": {
			if (!isOpen(docket)) throw new OrgError("bad_state");
			if (args.reason !== "silent" && args.reason !== "overdue") throw new OrgError("bad_inquiry");
			const next = { ...docket, state: "failed", endedAt: at, reason: args.reason };
			return { next, result: { docketId, state: next.state } };
		}
		case "inquiry.heard": {
			if (!["answered", "unanswered"].includes(args.state)) throw new OrgError("bad_inquiry");
			if (isOpen(docket)) throw new OrgError("bad_state");
			if (args.state !== publicState(docket)) {
				return { next: docket, result: { docketId, toldAt: null, speak: false, stale: true } };
			}
			const toldAt = args.speak === true ? docket.toldAt : docket.toldAt ?? at;
			const speak = args.speak === true && docket.spokenAt == null;
			const next = speak || toldAt !== docket.toldAt
				? { ...docket, toldAt, spokenAt: speak ? at : docket.spokenAt }
				: docket;
			return { next, result: { docketId, toldAt, speak } };
		}
		case "inquiry.noticed":
			return { next: { ...docket, noticedAt: at }, result: { docketId } };
		default:
			throw new OrgError("bad_verb");
	}
}

export function planInquiries({ nowMs, dockets }) {
	const commands = [];
	const notices = [];
	for (const d of dockets) {
		if (d.kind !== "inquiry") continue;
		if (isOpen(d)) {
			const reason = nowMs - d.createdAt >= INQUIRY_MAX_MS ? "overdue" : nowMs - lastSign(d) >= INQUIRY_WAIT_MS ? "silent" : null;
			if (reason) commands.push({ verb: "inquiry.expire", args: { docketId: d.id, reason } });
			continue;
		}
		if (d.toldAt !== null || d.noticedAt !== null || nowMs - closedAt(d) < INQUIRY_NOTICE_MS) continue;
		const { intent, convId } = d.facts;
		const answered = d.state === "done";
		// Reserve the preview first. Notices count UTF-16 units, not code points.
		const last = d.progress?.at(-1)?.text;
		const preview = answered ? `\n${[...d.result].slice(0, 120).join("")}`
			: `\n${REASON_LINES[reasonOf(d)]}${last ? `\n마지막 진행: ${last}` : ""}`;
		const request = intent.slice(0, MAX_BODY - preview.length).replace(/[\uD800-\uDBFF]$/, "");
		const notice = {
			key: `inquiry:${d.id}:${publicState(d)}`, urgency: "now",
			title: answered ? "총괄의 답" : "총괄이 답하지 못했습니다",
			body: request + preview,
			href: `/live?c=${convId}`,
		};
		notices.push({ docketId: d.id, notice });
	}
	return { commands, notices };
}

export function conversationInquiries({ convId, nowMs, dockets }) {
	return dockets.filter((d) => d.kind === "inquiry" && d.facts.convId === convId && nowMs - d.createdAt <= 86400000)
		.sort((a, b) => b.createdAt - a.createdAt)
		.map((d) => ({
			id: d.id, intent: d.facts.intent, state: publicState(d), createdAt: d.createdAt, launchedAt: d.launchedAt,
			answeredAt: d.answeredAt, endedAt: d.endedAt, closedAt: isOpen(d) ? null : closedAt(d), toldAt: d.toldAt, text: d.result,
			progress: progressOf(d), reason: reasonOf(d),
		}));
}

export function chiefView({ chief, nowMs, dockets }) {
	if (!chief) return null;
	const mine = dockets.filter((d) => d.personaId === chief.id);
	const open = mine.filter(isOpen).sort((a, b) => a.createdAt - b.createdAt)
		.map(({ id, kind, state, createdAt, launchedAt, facts, progress }) =>
			({ id, kind, state, createdAt, launchedAt, intent: kind === "inquiry" ? facts.intent : null, progress: progress?.at(-1) ?? null }));
	const recent = mine.filter((d) => d.kind === "inquiry" && !isOpen(d) && nowMs - closedAt(d) <= RECENT_MS)
		.sort((a, b) => closedAt(b) - closedAt(a)).slice(0, 5)
		.map((d) => ({ id: d.id, intent: d.facts.intent, state: publicState(d), reason: reasonOf(d), at: closedAt(d) }));
	return { open, recent };
}
