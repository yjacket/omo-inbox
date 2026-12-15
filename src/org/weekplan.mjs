import { isActive, isDominant, isQuiet } from "./owner.mjs";
import { tzOffsetMin } from "./policy.mjs";

/**
 * Places the week goals that need the owner's own time into his routine (see owner.mjs): only where the goal's
 * channel is active, never in a quiet hour, never where another channel is busier, never over the calendar, and
 * within the daily limit. Pure: every value is passed in.
 */

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function compareGoals(a, b) {
	return (a.due ?? Infinity) - (b.due ?? Infinity)
		|| b.weight - a.weight
		|| (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function overlaps(start, end, ranges) {
	return ranges.some((range) => start < range.end && range.start < end);
}

/** Every clock hour the slot touches is the channel's own time: active, not quiet, and no other channel busier. */
function usable(routine, channel, start, end) {
	for (let at = start; at < end; at = (Math.floor(at / HOUR_MS) + 1) * HOUR_MS) {
		if (!isActive(routine, channel, at) || isQuiet(routine, at) || !isDominant(routine, channel, at)) return false;
	}
	return true;
}

export function planWeek({ goals, routine, busy, weekStartMs, nowMs, tz, ownerMinutesPerDay = 90, slotMinutes = 30 }) {
	const placements = [];
	const unplaced = [];
	const ordered = [...goals].sort(compareGoals);
	function leaveUnplaced(goal, minutes, reason) {
		unplaced.push({ goalId: goal.id, title: goal.title, minutes, reason });
	}
	if (!routine.known) {
		for (const goal of ordered) leaveUnplaced(goal, goal.ownerMinutes, "unknown_routine");
		return { placements, unplaced };
	}

	const offset = tzOffsetMin(tz) * MINUTE_MS;
	const slotMs = slotMinutes * MINUTE_MS;
	const first = Math.max(weekStartMs, nowMs);
	const weekEnd = weekStartMs + 7 * DAY_MS;
	const slots = [];
	for (let day = Math.floor((first + offset) / DAY_MS) * DAY_MS - offset; day < weekEnd; day += DAY_MS) {
		const firstSlot = day + Math.max(0, Math.ceil((first - day) / slotMs)) * slotMs;
		for (let start = firstSlot; start < day + DAY_MS && start + slotMs <= weekEnd; start += slotMs) {
			const end = start + slotMs;
			if (!overlaps(start, end, busy)) slots.push({ start, end, day });
		}
	}

	const minutesByDay = new Map();
	for (const goal of ordered) {
		if (!Object.hasOwn(routine.channels, goal.channel)) {
			leaveUnplaced(goal, goal.ownerMinutes, "unknown_channel");
			continue;
		}
		let remaining = goal.ownerMinutes;
		let previous;
		for (const { start, end, day } of slots) {
			if (goal.due != null && end > goal.due) break;
			const nextMinutes = (minutesByDay.get(day) ?? 0) + slotMinutes;
			if (nextMinutes > ownerMinutesPerDay || overlaps(start, end, placements)
				|| !usable(routine, goal.channel, start, end)) continue;
			minutesByDay.set(day, nextMinutes);
			if (previous?.end === start) {
				previous.end = end;
			} else {
				previous = { goalId: goal.id, org: goal.org, title: goal.title, start, end };
				placements.push(previous);
			}
			remaining -= slotMinutes;
			if (remaining <= 0) break;
		}
		if (remaining > 0) leaveUnplaced(goal, remaining, "no_time");
	}
	placements.sort((a, b) => a.start - b.start);
	return { placements, unplaced };
}
