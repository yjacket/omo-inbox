import crypto from "node:crypto";
import { periodStart } from "./budget.mjs";
import { clockHours, dominantHours, isActive, isDominant, isQuiet } from "./owner.mjs";
import { tzOffsetMin } from "./policy.mjs";
import { planWeek } from "./weekplan.mjs";

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const atMs = (value) => typeof value === "string" ? Date.parse(value) : value;
const digest = (value, length) => crypto.createHash("sha256").update(value).digest("hex").slice(0, length);
const localDay = (ms, offset) => Math.floor((ms + offset) / DAY_MS) * DAY_MS - offset;
const overlaps = (a, b) => a.start < b.end && b.start < a.end;
const inGoal = (placement, goal) => placement.org === goal.org && placement.goalId === goal.id;
const goalMinutes = (goal, placements) => placements.reduce((sum, p) => sum + (inGoal(p, goal) ? (p.end - p.start) / MINUTE_MS : 0), 0);
const minutesIn = (range, placements) => placements.reduce((sum, p) => sum
	+ (overlaps(range, p) ? (Math.min(range.end, p.end) - Math.max(range.start, p.start)) / MINUTE_MS : 0), 0);
const roundedMinutes = (goal, slotMinutes) => Math.ceil(goal.ownerMinutes / slotMinutes) * slotMinutes;

export function localIso(ms, tz) {
	const offset = tzOffsetMin(tz) * MINUTE_MS;
	return new Date(ms + offset).toISOString().replace(/Z$/, tz);
}

export function weekOf(nowMs, tz) {
	const start = periodStart(nowMs, tzOffsetMin(tz));
	return { key: localIso(start, tz).slice(0, 10), start, end: start + 7 * DAY_MS };
}

/** A goal's due as an instant. A date without a time lasts until that local day ends. */
function dueMs(due, tz) {
	if (typeof due === "string" && /^\d{4}-\d{2}-\d{2}$/.test(due)) return Date.parse(`${due}T00:00:00Z`) + DAY_MS - tzOffsetMin(tz) * MINUTE_MS;
	return atMs(due) ?? null;
}

export function ownerGoals(registry, goalsByOrg, tz) {
	return registry.orgs.flatMap(({ id: org, remote }) => remote == null
		? (goalsByOrg[org] ?? []).filter((g) => g.state === "open" && g.period === "week" && g.ownerMinutes >= 1)
			.map(({ id, title, channel, ownerMinutes, due, weight }) => ({ id, org, channel, title, ownerMinutes, due: dueMs(due, tz), weight }))
		: []);
}

export function busyOf(calendar, week) {
	return calendar.items.filter((item) => item.source !== "chief")
		.map(({ start, end }) => ({ start: atMs(start), end: atMs(end) }))
		.filter((range) => overlaps(range, week))
		.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function keptOf(calendar, week, nowMs) {
	return calendar.items.filter((item) => item.source === "chief" && item.week === week.key && atMs(item.start) < nowMs)
		.map(({ org, goalId, start, end }) => ({ org, goalId, start: atMs(start), end: atMs(end) }));
}

/**
 * Everything the judgement of a placement reads (`checkPlacements`): the week is planned again when any of it changes,
 * and not when only the size of the routine's counts does.
 */
export function planInputs({ week, goals, busy, routine, limits }) {
	return digest(JSON.stringify([
		week.key, week.start,
		goals.map((g) => [g.org, g.id, g.title, g.ownerMinutes, g.channel, g.due, g.weight]),
		busy.map((b) => [b.start, b.end]),
		routine?.known === true
			? [routine.tz, routine.quiet, Object.keys(routine.channels).sort().map((id) => {
				const { hours, weekdays } = routine.channels[id];
				return [id, hours, weekdays, dominantHours(routine, id)];
			})]
			: null,
		[limits.minutesPerDay, limits.slotMinutes],
	]), 32);
}

export function remainderOf({ placements, goals, routine, limits }) {
	return goals.flatMap((goal) => {
		const minutes = roundedMinutes(goal, limits.slotMinutes) - goalMinutes(goal, placements);
		if (minutes <= 0) return [];
		const reason = routine?.known !== true ? "unknown_routine"
			: !Object.hasOwn(routine.channels, goal.channel) ? "unknown_channel" : "no_time";
		return [{ org: goal.org, goalId: goal.id, title: goal.title, minutes, reason }];
	});
}

export function placementItems({ placements, goals, week }) {
	return placements.map(({ org, goalId, start, end }) => ({
		id: `own-${digest([week.key, org, goalId, start].join("\0"), 12)}`,
		org,
		start: new Date(start).toISOString(),
		end: new Date(end).toISOString(),
		title: goals.find((goal) => goal.org === org && goal.id === goalId).title,
		source: "chief",
		goalId,
		week: week.key,
	}));
}

function reduceGoals(goals, placements) {
	return goals.map((goal) => ({ ...goal, ownerMinutes: goal.ownerMinutes - goalMinutes(goal, placements) }))
		.filter((goal) => goal.ownerMinutes > 0);
}

export function proposeWeek({ goals, kept, routine, busy, week, nowMs, tz, limits }) {
	const start = localDay(nowMs, tzOffsetMin(tz) * MINUTE_MS);
	const end = start + DAY_MS;
	const usedToday = minutesIn({ start, end }, kept);
	const remaining = reduceGoals(goals, kept);
	const plan = (overrides) => planWeek({
		goals: remaining, routine: routine ?? { known: false },
		// A kept placement may have started before now but still occupy future slots.
		busy: [...busy, ...kept],
		weekStartMs: week.start, nowMs, tz, ownerMinutesPerDay: limits.minutesPerDay, slotMinutes: limits.slotMinutes,
		...overrides,
	}).placements;
	let placements;
	if (usedToday === 0) {
		placements = plan();
	} else {
		const today = plan({
			goals: remaining.map((goal) => ({ ...goal, due: Math.min(goal.due ?? Infinity, end) })),
			ownerMinutesPerDay: Math.max(0, limits.minutesPerDay - usedToday),
		});
		placements = [...today, ...plan({
			nowMs: end, busy: [...busy, ...kept, ...today], goals: reduceGoals(remaining, today),
		})];
	}
	return { placements, unplaced: remainderOf({ placements: [...kept, ...placements], goals, routine, limits }) };
}

export function checkPlacements({ placements, kept, goals, routine, busy, week, nowMs, tz, limits }) {
	if (!Array.isArray(placements) || placements.length > 200) return [{ code: "bad_placement", index: 0 }];
	const offset = tzOffsetMin(tz) * MINUTE_MS;
	const slotMs = limits.slotMinutes * MINUTE_MS;
	const earlier = [...kept];
	const errors = [];
	function check(p) {
		const { start, end } = p;
		if (start < week.start || end > week.end) return "bad_week";
		const goal = goals.find((g) => inGoal(p, g));
		if (!goal) return "unknown_goal";
		if (start < nowMs) return "in_past";
		if (goal.due != null && end > goal.due) return "past_due";
		if (routine?.known !== true) return "unknown_routine";
		const { channel } = goal;
		if (!Object.hasOwn(routine.channels, channel)) return "unknown_channel";
		const hours = clockHours(routine, start, end);
		if (hours.some((at) => !isActive(routine, channel, at))) return "not_active";
		if (hours.some((at) => isQuiet(routine, at))) return "quiet_hour";
		if (hours.some((at) => !isDominant(routine, channel, at))) return "not_dominant";
		if (busy.some((range) => overlaps(p, range)) || earlier.some((range) => overlaps(p, range))) return "overlap";
		for (let day = localDay(start, offset); day < end; day += DAY_MS) {
			if (minutesIn({ start: day, end: day + DAY_MS }, [...earlier, p]) > limits.minutesPerDay) return "over_day";
		}
		if (goalMinutes(goal, [...earlier, p]) > roundedMinutes(goal, limits.slotMinutes)) return "over_goal";
		return null;
	}
	for (const [index, p] of placements.entries()) {
		if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.org !== "string" || typeof p.goalId !== "string"
			|| !Number.isFinite(p.start) || !Number.isFinite(p.end) || p.start >= p.end
			|| (p.start + offset) % slotMs !== 0 || (p.end + offset) % slotMs !== 0) {
			errors.push({ code: "bad_placement", index });
			continue;
		}
		const code = check(p);
		if (code) errors.push({ code, index });
		earlier.push(p);
	}
	return errors;
}
