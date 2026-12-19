import { redact, redactSecrets } from "./redact.mjs";
import { stripCode } from "./summary.mjs";

// The brief: three short parts written to be read on the phone or heard (README "Brief").
const PART_LIMIT = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_WINDOW_MS = 2 * DAY_MS;
const FINAL_ASK_WINDOW_MS = 7 * DAY_MS;
const NOTICES_SID = "_notices";
const TITLE_LIMIT = 24;
const DETAIL_LIMIT = 60;
const DEFER_LIMIT = 80;
const NO_TITLE = "이름 없는 세션";

// A CJK sentence mark ends what came before it even with no space after, so no value or path runs on into the words.
const CJK_MARK = /([。！？、，])(?=[^\s)\]}”’」』>])/g;
// Speech reads text piece by piece, a piece being what lies between spaces or CJK sentence marks: its openers, its
// core, then its closers and sentence marks.
const PIECE = /(?<=^|[\s。！？、，])([(\[{"'“‘「『<]*)([^\s。！？、，]*?)([)\]}"'”’」』>.,;:!?…]*)(?=[\s。！？、，]|$)/gu;
// Words joined by slashes are read: A/B, 1/2, 2026/12/19, TCP/IP.
const WORDS_BY_SLASHES = /^[\p{L}\p{N}\p{M}]+(?:\/[\p{L}\p{N}\p{M}]+)*$/u;
// A word glued after a technical core is still read, "/tmp/a.csv를" keeps 를; never a part after a slash.
const GLUED_WORD = /(?<=[!-~])(?<![\\/])(?=[^\x00-\x7F])[\p{L}\p{N}\p{M}]+$/u;

/** Each piece whose core is a link, a path or anything else holding a slash or a backslash goes whole, with its pairs. */
function withoutTechnicalPieces(text) {
	return text.replace(PIECE, (piece, open, core, close) => {
		if (!/[\\/]/.test(core) || /^[\\/]+$/.test(core) || WORDS_BY_SLASHES.test(core)) return piece;
		const glued = GLUED_WORD.exec(core)?.[0] ?? "";
		return ` ${glued}${close.replace(/[)\]}"'”’」』>]/g, "")}`;
	});
}
const UNSPEAKABLE = [
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
	/\b[id]-\d{6}-[a-z0-9]{6}\b/gi,
	/\b\d{6}-[a-z0-9]{4}\b/gi,
	/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi,
	/[|*#>`]+/g,
];

const ASK_LABEL = { question: "질문", permission: "권한 요청" };
const STOP_PREFIX = { blocked: "막힘", stalled: "진행 없음", aborted: "중단함" };

const LETTERS = new Intl.Segmenter("ko", { granularity: "grapheme" });

/** The text cut between whole letters to at most `limit` UTF-16 units, the ellipsis included; "" when no letter fits. */
export function clipLetters(text, limit) {
	if (text.length <= limit) return text;
	let kept = "";
	for (const { segment } of LETTERS.segment(text)) {
		if (kept.length + segment.length + 1 > limit) break;
		kept += segment;
	}
	kept = kept.trimEnd();
	return kept ? `${kept}…` : "";
}

/** Session text made fit to hear: no secrets, paths, URLs, ids, code or table marks, one line, clipped. */
/** Whether text holds anything to hear: a letter or a number. */
export const speaks = (text) => /[\p{L}\p{N}]/u.test(text);

export function speakable(text, limit) {
	// Each thing goes whole before anything can cut it: credentials with their whole value, then code, then every piece
	// holding a link or a path, and the long-token mask last.
	const raw = (typeof text === "string" ? text : "").replace(CJK_MARK, "$1 ");
	let value = redact(withoutTechnicalPieces(stripCode(redactSecrets(raw))));
	for (const pattern of UNSPEAKABLE) value = value.replace(pattern, " ");
	value = value.replace(/\uFFFD+/gu, " ")
		.replace(/\s+/g, " ").trim()
		.replace(/^[,;:\s]+|[,;:\s]+$/g, "");
	if (!speaks(value)) return "";
	return clipLetters(value, limit);
}

function sentence(text) {
	return text && !/[.?!…]$/.test(text) ? `${text}.` : text;
}

export function waitText(sinceIso, nowMs) {
	const since = Date.parse(sinceIso);
	const minutes = Number.isFinite(since) ? Math.floor(Math.max(0, nowMs - since) / 60000) : 0;
	if (minutes < 1) return "방금";
	if (minutes < 60) return `${minutes}분째`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}시간째`;
	return `${Math.floor(hours / 24)}일째`;
}

function monthDay(iso) {
	const at = new Date(iso);
	return Number.isNaN(at.getTime()) ? "" : `${at.getMonth() + 1}월 ${at.getDate()}일`;
}

function productName(product) {
	if (typeof product !== "string" || !product) return "";
	return product.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

function titleOf(title) {
	return speakable(title, TITLE_LIMIT) || NO_TITLE;
}

function threadHref(sid, itemId) {
	return `/s/${encodeURIComponent(sid)}${itemId ? `#${encodeURIComponent(itemId)}` : ""}`;
}

const headlineOf = (item) => item?.summary?.summary?.headline ?? null;
const askOf = (item) => item?.summary?.summary?.ask ?? null;
const isStalled = (item) => item?.meta?.stalled === true || item?.meta?.episode?.closeReason === "stalled";

// Trim broken summary fragments only in session status headlines, not in an ask or note.
const statusHeadline = (headline) => (headline ?? "").split(/[,;:](?:\s+[,;:])+/u, 1)[0];

/** One row's state and detail: 멈춤 / 결정 기다림 / 진행 중 / 끝남 (README "Brief"). */
function sessionLine(row, board) {
	const final = row.nextItem;
	const next = final?.next;
	const finalAsk = !row.askingItem && !board && (next?.state === "ask" || next?.state === "plan");
	const stop = next?.state === "blocked" || final?.kind === "blocked" ? "blocked"
		: next?.state === "stalled" || isStalled(final) ? "stalled" : null;
	let needsOwner = false;
	let state;
	let detail;
	if (row.askingItem || board || finalAsk) {
		state = "decision";
		needsOwner = true;
		detail = row.askingItem
			? askOf(row.askingItem) || headlineOf(row.askingItem)
			: board?.title ?? (next?.state === "ask" ? askOf(row.nextItem) || next.reason : next?.reason);
	} else if (stop) {
		state = "stopped";
		needsOwner = true;
		detail = `${STOP_PREFIX[stop]}: ${statusHeadline(headlineOf(final))}`;
	} else if (row.status === "working" && row.newestItem?.meta?.episode?.closeReason === "aborted") {
		state = "stopped";
		detail = `${STOP_PREFIX.aborted}: ${statusHeadline(headlineOf(row.newestItem))}`;
	} else if (row.status === "working" && (
		!["turn", "done"].includes(row.newest?.kind) || row.activityAt > row.newest.at
	)) {
		state = "working";
		detail = row.newest?.headline ? `지금: ${statusHeadline(row.newest.headline)}` : "";
	} else {
		state = "ended";
		detail = row.next?.label && row.next.state !== "done" ? `다음: ${row.next.label}` : statusHeadline(headlineOf(row.newestItem));
	}
	return { state, needsOwner, finalAsk, detail: speakable(detail, DETAIL_LIMIT) };
}

const STATE_LABEL = { decision: "결정 기다림", stopped: "멈춤", working: "진행 중", ended: "끝남" };
const STATE_ORDER = ["decision", "stopped", "working", "ended"];

function sessionsPart(sessions, boards, nowMs) {
	const boardByOwner = new Map();
	for (const board of boards) if (board.owner) boardByOwner.set(board.owner, board);
	const counts = { decision: 0, stopped: 0, working: 0, ended: 0 };
	const recent = [];
	let older = 0;
	let olderAsks = 0;
	for (const row of sessions) {
		if (row.hidden || row.session === NOTICES_SID) continue;
		const { state, needsOwner, finalAsk, detail } = sessionLine(row, boardByOwner.get(row.session));
		const at = Math.max(...[row.newest?.at, row.activityAt].map(Date.parse).filter(Number.isFinite));
		if (finalAsk && Number.isFinite(at) && nowMs - at > FINAL_ASK_WINDOW_MS) {
			olderAsks++;
			continue;
		}
		if (!needsOwner && nowMs - at > RECENT_WINDOW_MS) {
			if (Number.isFinite(at)) older++;
			continue;
		}
		counts[state]++;
		const item = { text: [`${titleOf(row.title)}, ${STATE_LABEL[state]}.`, sentence(detail)].filter(Boolean).join(" "), href: threadHref(row.session), product: row.product ?? null };
		recent.push({ state, at, item });
	}
	recent.sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || b.at - a.at);
	const items = recent.map(({ item }) => item);
	const tally = STATE_ORDER.filter((state) => counts[state] > 0).map((state) => `${STATE_LABEL[state]} ${counts[state]}`);
	let lead = items.length ? [`세션 ${items.length}개`, ...tally].join(", ") : null;
	if (older) lead = `${lead ?? "없음"}. 그 밖에 오래된 세션 ${older}개`;
	if (olderAsks) lead = `${lead ?? "없음"}. 오래된 질문 ${olderAsks}개`;
	return { key: "sessions", title: "지금 상태", lead, items };
}

function decisionsPart(boards, asks, nowMs) {
	const entries = [
		...boards.map((board) => ({
			since: board.since,
			text: `Review, ${sentence(speakable(board.title, TITLE_LIMIT) || "제목 없음")} ${waitText(board.since, nowMs)}.`,
			href: `/p/${encodeURIComponent(board.id)}`,
			product: board.product ?? null,
		})),
		...asks.map((item) => {
			const detail = speakable(askOf(item) || headlineOf(item) || "", DETAIL_LIMIT);
			return {
				since: item.createdAt,
				text: [`${ASK_LABEL[item.kind]}, ${titleOf(item.threadTitle)}.`, sentence(detail), `${waitText(item.createdAt, nowMs)}.`].filter(Boolean).join(" "),
				href: threadHref(item.session, item.itemId),
				product: item.product ?? null,
			};
		}),
	].sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
	return { key: "decisions", title: "내 결정 기다림", lead: entries.length ? `${entries.length}건` : null, items: entries.map(({ text, href, product }) => ({ text, href, product })) };
}

function deferredPart(deferred) {
	const items = deferred.map((entry) => {
		const where = [productName(entry.product), titleOf(entry.threadTitle), monthDay(entry.at)].filter(Boolean).join(", ");
		return { text: `${sentence(speakable(entry.text, DEFER_LIMIT))} ${where}.`, href: threadHref(entry.session), product: entry.product ?? null, deferId: entry.deferId };
	});
	return { key: "deferred", title: "미뤄 둔 일", lead: items.length ? `${items.length}건` : null, items };
}

/**
 * Builds the brief from threads.briefFacts() and store.waitingOnOwner(). Same text for every surface:
 * each part's line, then `- <item>` lines (at most PART_LIMIT, then `- 외 N건.`).
 */
export function buildBrief({ facts, boards = [], now = new Date() } = {}) {
	const nowMs = now.getTime();
	const all = [
		sessionsPart(facts?.sessions ?? [], boards, nowMs),
		decisionsPart(boards, facts?.asks ?? [], nowMs),
		deferredPart(facts?.deferred ?? []),
	];
	const lines = [];
	const parts = all.map(({ key, title, lead, items }) => {
		const line = `${title}: ${lead ?? "없음"}.`;
		const shown = items.slice(0, PART_LIMIT);
		const more = items.length - shown.length;
		lines.push(line, ...shown.map((item) => `- ${item.text}`));
		if (more > 0) lines.push(`- 외 ${more}건.`);
		return { key, title, line, items: shown, more };
	});
	return { at: now.toISOString(), parts, text: lines.join("\n") };
}
