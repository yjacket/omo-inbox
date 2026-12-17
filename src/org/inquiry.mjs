import { MAX_BODY } from "../notices.mjs";
import { budgetAsked, budgetCard } from "./dispatch.mjs";
import { OrgError } from "./store.mjs";

export const INQUIRY_WAIT_MS = 600000;
export const INQUIRY_NOTICE_MS = 60000;
export const INQUIRY_OPEN_MAX = 3;
export const INTENT_MAX = 200;
export const TALK_MAX = 12;
export const TALK_TEXT_MAX = 300;
export const ANSWER_MAX = 8000;

const isOpen = (d) => d.state === "queued" || d.state === "launched";
const closedAt = (d) => d.answeredAt ?? d.endedAt ?? d.failedAt ?? 0;
const publicState = (d) => isOpen(d) ? d.state : d.state === "done" ? "answered" : "unanswered";
const fits = (text, max) => typeof text === "string" && [...text].length <= max;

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
	};
	return { existing: false, docket };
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
		case "inquiry.expire": {
			if (!isOpen(docket)) throw new OrgError("bad_state");
			const next = { ...docket, state: "failed", endedAt: at };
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
			if (nowMs - d.createdAt >= INQUIRY_WAIT_MS) commands.push({ verb: "inquiry.expire", args: { docketId: d.id } });
			continue;
		}
		if (d.toldAt !== null || d.noticedAt !== null || nowMs - closedAt(d) < INQUIRY_NOTICE_MS) continue;
		const { intent, convId } = d.facts;
		const answered = d.state === "done";
		// Reserve the answer preview first. Notices count UTF-16 units, not code points.
		const preview = answered ? `\n${[...d.result].slice(0, 120).join("")}` : "";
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
		}));
}

export function chiefView({ chief, nowMs, dockets }) {
	if (!chief) return null;
	const mine = dockets.filter((d) => d.personaId === chief.id);
	const open = mine.filter(isOpen).sort((a, b) => a.createdAt - b.createdAt)
		.map(({ id, kind, state, createdAt, launchedAt, facts }) =>
			({ id, kind, state, createdAt, launchedAt, intent: kind === "inquiry" ? facts.intent : null }));
	const recent = mine.filter((d) => d.kind === "inquiry" && !isOpen(d) && nowMs - closedAt(d) <= 30 * 60000)
		.sort((a, b) => closedAt(b) - closedAt(a)).slice(0, 5)
		.map((d) => ({ id: d.id, intent: d.facts.intent, state: publicState(d), at: closedAt(d) }));
	return { open, recent };
}
