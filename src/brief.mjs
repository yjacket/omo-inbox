import { redact } from "./redact.mjs";
import { stripPaths } from "./summary.mjs";

// The brief: three short parts written to be read on the phone or heard (README "Brief").
const PART_LIMIT = 5;
const ENDED_WINDOW_MS = 24 * 60 * 60 * 1000;
const NOTICES_SID = "_notices";
const TITLE_LIMIT = 24;
const DETAIL_LIMIT = 60;
const DEFER_LIMIT = 80;
const NO_TITLE = "이름 없는 세션";

// URLs go first: stripPaths would take their path and leave `https:/` behind.
const URL_PATTERN = /\bhttps?:\/\/\S+/gi;
const UNSPEAKABLE = [
	/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
	/\b[id]-\d{6}-[a-z0-9]{6}\b/gi,
	/\b\d{6}-[a-z0-9]{4}\b/gi,
	/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi,
	/[|*#>`]+/g,
];

const ASK_LABEL = { question: "질문", permission: "권한 요청" };
const STOP_PREFIX = { blocked: "막힘", stalled: "진행 없음", aborted: "중단함" };

/** Session text made fit to hear: no secrets, paths, URLs, ids, code or table marks, one line, clipped. */
export function speakable(text, limit) {
	let value = stripPaths(redact(typeof text === "string" ? text : "").replace(URL_PATTERN, " "));
	for (const pattern of UNSPEAKABLE) value = value.replace(pattern, " ");
	value = value.replace(/\s+/g, " ").trim();
	return value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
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

/** One row's state and detail: 멈춤 / 결정 기다림 / 진행 중 / 끝남 (README "Brief"). */
function sessionLine(row) {
	const waiting = row.waitingItem;
	let state;
	let detail;
	if (row.status === "needs-you" && waiting && (waiting.kind === "blocked" || isStalled(waiting))) {
		state = "stopped";
		detail = `${STOP_PREFIX[waiting.kind === "blocked" ? "blocked" : "stalled"]}: ${headlineOf(waiting) ?? ""}`;
	} else if (row.status === "working" && row.newestItem?.meta?.episode?.closeReason === "aborted") {
		state = "stopped";
		detail = `${STOP_PREFIX.aborted}: ${headlineOf(row.newestItem) ?? ""}`;
	} else if (row.status === "needs-you" && row.askingItem) {
		state = "decision";
		detail = askOf(row.askingItem) || headlineOf(row.askingItem) || row.newest?.headline || "";
	} else if (row.status === "working") {
		state = "working";
		detail = row.newest?.headline ? `지금: ${row.newest.headline}` : "";
	} else {
		state = "ended";
		detail = row.next?.label ? `다음: ${row.next.label}` : (row.newest?.headline ?? "");
	}
	return { state, detail: speakable(detail, DETAIL_LIMIT).replace(/:$/, "") };
}

const STATE_LABEL = { decision: "결정 기다림", stopped: "멈춤", working: "진행 중", ended: "끝남" };
const STATE_ORDER = ["decision", "stopped", "working", "ended"];

function sessionsPart(sessions, nowMs) {
	const shown = sessions.filter((row) => {
		if (row.hidden || row.session === NOTICES_SID) return false;
		if (row.status !== "ended") return true;
		const at = Date.parse(row.newest?.at ?? "");
		return Number.isFinite(at) && nowMs - at < ENDED_WINDOW_MS;
	});
	const counts = { decision: 0, stopped: 0, working: 0, ended: 0 };
	const items = shown.map((row) => {
		const { state, detail } = sessionLine(row);
		counts[state]++;
		return { text: [`${titleOf(row.title)}, ${STATE_LABEL[state]}.`, sentence(detail)].filter(Boolean).join(" "), href: threadHref(row.session), product: row.product ?? null };
	});
	const tally = STATE_ORDER.filter((state) => counts[state] > 0).map((state) => `${STATE_LABEL[state]} ${counts[state]}`);
	return { key: "sessions", title: "지금 상태", lead: items.length ? [`세션 ${items.length}개`, ...tally].join(", ") : null, items };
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
		sessionsPart(facts?.sessions ?? [], nowMs),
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
