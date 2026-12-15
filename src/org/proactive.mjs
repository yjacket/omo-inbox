import crypto from "node:crypto";
import { periodStart } from "./budget.mjs";
import { budgetAsked, budgetCard } from "./dispatch.mjs";
import { isQuiet, routineSummary } from "./owner.mjs";
import { busyOf, keptOf, ownerGoals, planInputs, proposeWeek, remainderOf, weekOf } from "./ownerweek.mjs";
import { tzOffsetMin as offsetOfTz } from "./policy.mjs";
import { isUnanswered } from "./proposals.mjs";
import { nextNudgeAt, ownerDay } from "./schedule.mjs";
import { makeId } from "./store.mjs";

/**
 * The chief's proactive duties (G4 contract 5.5). Pure: the caller passes the
 * records, the policy, the time and a budget probe, and applies what comes back.
 */

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const OPEN_DOCKET = new Set(["queued", "launched"]);
const ENDED_WORK = new Set(["done", "cancelled"]);
const BUSY_WORK = new Set(["assigned", "active"]);
const STARTUP_LABELS = { survey: "조사", consult: "컨설팅", plan: "조직안" };
const BODY_MAX = 500;
/** How long the chief has to file the week from the moment its weekplan docket is made. */
const WEEKPLAN_WAIT_MS = 30 * MINUTE_MS;

const TITLE_MIN = 6;

const cutTitle = (title, cut) => (title.length > cut ? `${title.slice(0, cut - 1)}…` : title);

/**
 * Every unplaced goal by title with its minutes, in at most `room` characters. Titles longer than the cut are cut to
 * it, and the cut is the largest that fits (a short title leaves its room to the long ones), never under `least`
 * characters. `null` when even that does not fit.
 */
function unplacedLine(unplaced, room, least) {
	const head = "못 놓은 내 시간: ";
	const fixed = head.length + unplaced.reduce((sum, { minutes }) => sum + ` ${minutes}분`.length, 0) + 2 * (unplaced.length - 1);
	const size = (cut) => fixed + unplaced.reduce((sum, { title }) => sum + Math.min(title.length, cut), 0);
	if (size(least) > room) return null;
	// The size grows with the cut, so the largest cut that fits is found by halving.
	let cut = least;
	let high = unplaced.reduce((longest, { title }) => Math.max(longest, title.length), least);
	while (cut < high) {
		const middle = Math.ceil((cut + high) / 2);
		if (size(middle) <= room) cut = middle;
		else high = middle - 1;
	}
	return head + unplaced.map(({ title, minutes }) => `${cutTitle(title, cut)} ${minutes}분`).join(", ");
}

/** More unplaced goals than `room` can name: their count and minutes, the goals that fit, and how many are left. */
function unplacedSum(unplaced, room) {
	const total = unplaced.reduce((sum, { minutes }) => sum + minutes, 0);
	let text = `못 놓은 내 시간 ${unplaced.length}건 ${total}분`;
	let shown = 0;
	for (const { title, minutes } of unplaced) {
		const next = `${text}${shown ? ", " : ": "}${cutTitle(title, TITLE_MIN)} ${minutes}분`;
		const left = unplaced.length - shown - 1;
		if (next.length + (left ? ` 외 ${left}건`.length : 0) > room) break;
		text = next;
		shown += 1;
	}
	return shown > 0 && shown < unplaced.length ? `${text} 외 ${unplaced.length - shown}건` : text;
}

export const PROFILE_LIMITS = Object.freeze({ items: 20, text: 160, evidence: 200, evidencePerItem: 10, perList: 60, forgotten: 50 });

const atMs = (value) => typeof value === "string" ? Date.parse(value) : value;
const sha256 = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest();
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** This week's chief calendar items, by start, with their stored ISO times. */
function weekItems(calendar, week) {
	return (calendar?.items ?? []).filter((item) => item.source === "chief" && item.week === week.key)
		.toSorted((a, b) => atMs(a.start) - atMs(b.start));
}

const asPlacement = ({ org, goalId, title, start, end }) => ({ org, goalId, title, start: atMs(start), end: atMs(end) });

function nowOf(routine, nowMs) {
	if (routine?.known !== true) return "unknown";
	if (isQuiet(routine, nowMs)) return "quiet";
	const hour = new Date(nowMs + offsetOfTz(routine.tz) * MINUTE_MS).getUTCHours();
	return routine.channels.here?.hours?.[hour] ? "active" : "other";
}

const profileItems = (list) => (list ?? []).map(({ text, evidence }) => ({ text, evidence }));

/** `state.owner` (3.12). `goals` is `ownerGoals(registry, goalsByOrg)`. */
export function ownerView({ routine, summary, profile, plan, calendar, goals, nowMs, policy }) {
	const week = weekOf(nowMs, policy.tz);
	const items = weekItems(calendar, week);
	const record = plan?.week === week.key ? plan : null;
	return {
		routine: {
			known: routine?.known === true,
			at: routine?.to ?? null,
			lines: routineSummary(routine ?? { known: false }),
			quiet: routine?.quiet ?? null,
			channels: Object.entries(routine?.channels ?? {})
				.map(([id, { total, activeDays, hours, weekdays }]) => ({ id, total, activeDays, hours, weekdays })),
		},
		now: nowOf(routine, nowMs),
		day: ownerDay({ nowMs, quiet: policy.nudge.quiet, routine, tzOffsetMin: offsetOfTz(policy.tz) }),
		sources: (summary?.sources ?? []).map(({ id, kind, state, reason }) => ({ id, kind, state: state ?? "ok", reason: reason ?? null })),
		profile: { preferences: profileItems(profile?.preferences), corrections: profileItems(profile?.corrections), updatedAt: profile?.updatedAt ?? 0 },
		week: {
			key: week.key,
			start: week.start,
			end: week.end,
			filedAt: record?.filedAt ?? null,
			by: record?.by ?? null,
			placements: items.map(({ id, org, goalId, title, start, end }) => ({ id, org, goalId, title, start, end })),
			unplaced: remainderOf({ placements: items.map(asPlacement), goals, routine, limits: policy.owner }),
		},
	};
}

/** The daily briefing (3.10): `{ title, body }`, or `null` when no line has anything. */
export function briefingOf({ nowMs, tz, day, proposals, items, events, policy, placements, unplaced, startup }) {
	const offset = offsetOfTz(tz) * MINUTE_MS;
	const hhmm = (ms) => new Date(ms + offset).toISOString().slice(11, 16);
	const listed = (entries, max, show) => entries.slice(0, max).map(show).join(", ")
		+ (entries.length > max ? ` 외 ${entries.length - max}건` : "");
	// Each line but the unplaced one (null here) has a short form, its count, which leaves room when the unplaced goals need it.
	const parts = [];

	const waiting = proposals.filter((proposal) => proposal.asked === "owner" && isUnanswered(proposal));
	if (waiting.length > 0) {
		const firstShown = (proposal) => Math.min(...(proposal.revisions ?? []).flatMap((revision) => (revision.shown ?? []).map(({ at }) => at)));
		// Never shown is Infinity; two of them compare as NaN and fall to the id.
		const [first] = waiting.toSorted((a, b) => firstShown(a) - firstShown(b) || byId(a, b));
		parts.push({ full: `결정 대기 ${waiting.length}건: ${first.question.slice(0, 40)}`, short: `결정 대기 ${waiting.length}건` });
	}

	const today = placements.map(asPlacement)
		.filter(({ start, end }) => start >= day.start && start < day.start + DAY_MS && end > nowMs)
		.toSorted((a, b) => a.start - b.start);
	if (today.length > 0) {
		parts.push({
			full: `오늘 내 시간: ${listed(today, 3, ({ start, end, title }) => `${hhmm(start)}-${hhmm(end)} ${title.slice(0, 40)}`)}`,
			short: `오늘 내 시간 ${today.length}건`,
		});
	}

	if (unplaced.length > 0) parts.push(null);

	const newest = new Map();
	for (const event of events) newest.set(event.workId, Math.max(newest.get(event.workId) ?? -Infinity, event.at));
	const staleBefore = nowMs - policy.audit.staleHours * HOUR_MS;
	const stalled = items.filter((item) => !ENDED_WORK.has(item.state) && (
		item.state === "hold"
		|| (item.due != null && atMs(item.due) < nowMs)
		|| (BUSY_WORK.has(item.state) && (newest.get(item.id) ?? item.updatedAt) < staleBefore)));
	if (stalled.length > 0) parts.push({ full: `멈춘 일 ${stalled.length}건: ${stalled[0].title.slice(0, 40)}`, short: `멈춘 일 ${stalled.length}건` });

	// Every stage change of the start-up has its own notice: its line goes with a briefing, it never makes one.
	if (parts.length === 0) return null;
	if (startup && startup.stage !== "done") {
		const line = `조직 준비: ${STARTUP_LABELS[startup.stage]}${startup.held ? " (대기)" : ""}`;
		parts.push({ full: line, short: line });
	}

	// No unplaced goal is left out without the line saying so: it takes the room the other lines leave, then the room
	// their counts leave. The other lines are bounded, so the body stays within BODY_MAX.
	const title = "오늘 브리핑";
	const body = (form, unplacedText) => parts.map((part) => part?.[form] ?? unplacedText).join("\n");
	if (unplaced.length === 0) return { title, body: body("full") };
	const roomWith = (form) => BODY_MAX - parts.reduce((sum, part) => sum + (part ? part[form].length + 1 : 0), 0);
	const roomy = unplacedLine(unplaced, roomWith("full"), TITLE_MIN);
	if (roomy !== null) return { title, body: body("full", roomy) };
	const tight = roomWith("short");
	return { title, body: body("short", unplacedLine(unplaced, tight, 2) ?? unplacedSum(unplaced, tight)) };
}

/** One tick of the chief's proactive duties (5.5). `budget` is called at most once. */
export function planOwner({ nowMs, policy, registry, items, events, proposals, dockets, calendar, goalsByOrg, routine, summary, plan, duty, startup, budget }) {
	const { tz } = policy;
	const tzOffsetMin = offsetOfTz(tz);
	const { quiet } = policy.nudge;
	const day = ownerDay({ nowMs, quiet, routine, tzOffsetMin });
	const chief = registry.personas.find((persona) => persona.kind === "chief" && persona.state === "active") ?? null;
	const open = (kind) => chief !== null && dockets.some((docket) => docket.kind === kind && docket.personaId === chief.id && OPEN_DOCKET.has(docket.state));
	let probed = false;
	let refusal = null;
	const blocked = () => {
		if (!probed) {
			probed = true;
			refusal = budget();
		}
		return refusal;
	};
	// A rebuilt routine can move the start of the owner's day back, so a mark of a later day also counts as served.
	const served = (mark) => mark?.day >= day.key;
	const out = { duty: duty ?? null, dockets: [], commands: [], file: null, notice: null, briefingMark: null };
	const mark = (key, value) => {
		out.duty = { ...(out.duty ?? { v: 1 }), [key]: value };
	};
	const newDocket = (kind, id, facts) => ({
		id, kind, org: "office", personaId: chief.id, subject: { type: "owner", id: kind }, workId: null, proposalId: null, facts,
		attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: nowMs, result: null,
	});

	// Profile: once an owner day, only for material newer than the last docket saw.
	const material = summary?.recent?.lastAt ?? 0;
	if (chief !== null && material > (duty?.profile?.materialAt ?? 0) && !served(duty?.profile)
		&& !open("profile") && !open("survey") && blocked() === null) {
		const id = makeId("k", day.start, () => sha256(["profile", day.key]));
		out.dockets.push(newDocket("profile", id, { day: day.key, materialAt: material }));
		mark("profile", { day: day.key, materialAt: material, docketId: id });
	}

	// Week plan: ask the chief when it can judge, else the system files the planner's own proposal.
	const week = weekOf(nowMs, tz);
	const goals = ownerGoals(registry, goalsByOrg, tz);
	const cal = calendar ?? { items: [] };
	const busy = busyOf(cal, week);
	const kept = keptOf(cal, week, nowMs);
	const limits = policy.owner;
	const current = weekItems(cal, week);
	const inputs = planInputs({ week, goals, busy, routine, limits });
	const record = plan?.week === week.key ? plan : null;
	const need = goals.length > 0 || current.some((item) => atMs(item.start) >= nowMs);
	// Settled: the week plan was filed, or could not be filed, for the inputs as they are now.
	const settled = !need || record?.inputs === inputs || duty?.weekplan?.failed === inputs;
	// An open weekplan docket is the chief's leave to replace the plan. It is waited for only while it is of this week
	// and younger than the wait, whatever its state; every other open one is ended, so the wait has an end and nothing
	// can replace a plan that stands.
	const writers = chief === null ? [] : dockets.filter((docket) => docket.kind === "weekplan" && docket.personaId === chief.id && OPEN_DOCKET.has(docket.state));
	const end = (list) => {
		for (const docket of list) out.commands.push({ verb: "docket.fail", args: { docketId: docket.id } });
	};
	if (settled) end(writers);
	else {
		const id = makeId("k", week.start, () => sha256(["weekplan", week.key, inputs]));
		const mine = writers.filter((docket) => docket.facts?.week === week.key);
		const waiting = mine.length > 0 && mine.every((docket) => nowMs - docket.createdAt < WEEKPLAN_WAIT_MS);
		const want = mine.length === 0 && chief !== null && routine?.known === true && !served(duty?.weekplan) && !dockets.some((docket) => docket.id === id);
		if ((waiting || want) && blocked() === null) {
			end(writers.filter((docket) => !mine.includes(docket)));
			if (want) {
				out.dockets.push(newDocket("weekplan", id, { week: week.key, inputs, reason: record ? "changed" : "week_start" }));
				mark("weekplan", { day: day.key, inputs, docketId: id, failed: null });
			}
		} else {
			end(writers);
			const { placements } = proposeWeek({ goals, kept, routine, busy, week, nowMs, tz, limits });
			out.file = { week: week.key, inputs, placements };
		}
	}

	// Budget: the existing card, once a period, when a docket above was withheld for it.
	if (refusal !== null) {
		const period = periodStart(nowMs, tzOffsetMin);
		if (!budgetAsked(proposals, refusal.scope, period)) out.commands.push({ verb: "proposal.open", args: budgetCard(refusal, period) });
	}

	// Briefing: once an owner day, when a non-urgent notice may go. It waits for a settled week plan with no weekplan
	// docket open, so own time is never reported from a calendar that a plan of this tick or the chief can still change.
	if (settled && writers.length === 0 && !served(duty?.briefing) && nowMs >= day.due
		&& nextNudgeAt({ nowMs, quiet, tzOffsetMin, routine, urgency: "soon" }) <= nowMs) {
		const placements = (cal.items ?? []).filter((item) => item.source === "chief");
		const unplaced = remainderOf({ placements: current.map(asPlacement), goals, routine, limits });
		const briefing = briefingOf({ nowMs, tz, day, proposals, items, events, policy, placements, unplaced, startup });
		if (briefing === null) mark("briefing", { day: day.key, at: nowMs, sent: false });
		else {
			out.notice = { key: "owner:briefing", urgency: "soon", ...briefing, href: "/org#me" };
			out.briefingMark = { day: day.key, at: nowMs, sent: true };
		}
	}
	return out;
}
