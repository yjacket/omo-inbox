import test from "node:test";
import assert from "node:assert/strict";
import { planWeek } from "../src/org/weekplan.mjs";

const TZ = "+09:00";
const SLOT_MS = 30 * 60000;
const DAY_MS = 24 * 60 * 60000;

function at(day, time) {
	return Date.parse(`2026-12-${day}T${time}:00${TZ}`);
}

const WEEK_START = at(14, "00:00");

function channel(counts, activeDays = [0, 1, 2, 3, 4, 5, 6]) {
	const hours = Array.from({ length: 24 }, (_, hour) => hour in counts);
	const weekdays = Array.from({ length: 7 }, (_, day) => activeDays.includes(day));
	const table = weekdays.map((active) => hours.map((_, hour) => active ? (counts[hour] ?? 0) : 0));
	const total = table.flat().reduce((sum, count) => sum + count, 0);
	return { total, activeDays: activeDays.length, table, hours, weekdays };
}

function routine(overrides = {}) {
	return {
		v: 1, tz: TZ, from: WEEK_START - 28 * DAY_MS, to: WEEK_START,
		known: true,
		channels: { here: channel({ 21: 1, 22: 1 }) },
		quiet: Array.from({ length: 24 }, (_, hour) => hour >= 2 && hour <= 8),
		...overrides,
	};
}

function goal(id, overrides = {}) {
	return { id, org: "studio", channel: "here", title: `Goal ${id}`, ownerMinutes: 60, due: null, weight: 1, ...overrides };
}

function plan(goals, overrides = {}) {
	return planWeek({ goals, routine: routine(), busy: [], weekStartMs: WEEK_START, nowMs: WEEK_START, tz: TZ, ...overrides });
}

function placement(g, start, end) {
	return { goalId: g.id, org: g.org, title: g.title, start, end };
}

function remainder(g, minutes, reason) {
	return { goalId: g.id, title: g.title, minutes, reason };
}

test("merges adjacent slots of one goal into a single placement", () => {
	const g = goal("a");
	assert.deepEqual(plan([g]), {
		placements: [placement(g, at(14, "21:00"), at(14, "22:00"))],
		unplaced: [],
	});
});

test("uses only the channel's active hours on its active weekdays", () => {
	const here = channel({ 21: 1, 22: 1 }, [1, 3, 5]);
	const { placements } = plan([goal("a", { ownerMinutes: 180 })], {
		routine: routine({ channels: { here } }),
	});
	assert.equal(placements.length, 2);
	for (const { start, end } of placements) {
		for (let slot = start; slot < end; slot += SLOT_MS) {
			const local = new Date(slot + 9 * 60 * 60000);
			assert.ok(here.hours[local.getUTCHours()]);
			assert.ok(here.weekdays[local.getUTCDay()]);
		}
	}
});

test("skips quiet hours even when the channel is active then", () => {
	const g = goal("a");
	const { placements } = plan([g], {
		routine: routine({ channels: { here: channel({ 8: 1, 21: 1, 22: 1 }) } }),
	});
	assert.deepEqual(placements, [placement(g, at(14, "21:00"), at(14, "22:00"))]);
});

test("skips a busy item but can start at its end", () => {
	const g = goal("a");
	const { placements } = plan([g], { busy: [{ start: at(14, "21:00"), end: at(14, "22:00") }] });
	assert.deepEqual(placements, [placement(g, at(14, "22:00"), at(14, "23:00"))]);
});

test("skips an hour when another channel has a larger share of its total", () => {
	const g = goal("a");
	const { placements } = plan([g], {
		routine: routine({ channels: { here: channel({ 21: 2, 22: 2 }), office: channel({ 21: 1 }) } }),
	});
	assert.deepEqual(placements, [placement(g, at(14, "22:00"), at(14, "23:00"))]);
});

test("shares the per-day owner budget across goals", () => {
	const a = goal("a");
	const b = goal("b");
	assert.deepEqual(plan([a, b], { ownerMinutesPerDay: 60 }).placements, [
		placement(a, at(14, "21:00"), at(14, "22:00")),
		placement(b, at(15, "21:00"), at(15, "22:00")),
	]);
});

test("orders competing goals by due, then descending weight, then ascending id", () => {
	const monday = at(14, "23:00");
	const tuesday = at(15, "23:00");
	for (const [a, b, winner] of [
		[goal("a", { due: tuesday, weight: 5 }), goal("b", { due: monday }), "b"],
		[goal("a", { weight: 5 }), goal("b", { due: monday }), "b"],
		[goal("a", { due: tuesday }), goal("b", { due: tuesday, weight: 5 }), "b"],
		[goal("a", { due: tuesday }), goal("b", { due: tuesday }), "a"],
	]) {
		const goals = winner === "a" ? [b, a] : [a, b];
		const first = plan(goals).placements[0];
		assert.equal(first.start, at(14, "21:00"));
		assert.equal(first.goalId, winner);
	}
});

test("keeps partial placements through the due time and reports the remaining minutes", () => {
	const g = goal("a", { due: at(14, "21:30") });
	assert.deepEqual(plan([g]), {
		placements: [placement(g, at(14, "21:00"), at(14, "21:30"))],
		unplaced: [remainder(g, 30, "no_time")],
	});
});

test("fills the available week and reports the exact unplaced minutes", () => {
	const g = goal("a", { ownerMinutes: 650 });
	assert.deepEqual(plan([g]), {
		placements: Array.from({ length: 7 }, (_, day) => placement(g, at(14 + day, "21:00"), at(14 + day, "22:30"))),
		unplaced: [remainder(g, 20, "no_time")],
	});
});

test("leaves every goal unplaced when the routine is unknown", () => {
	const a = goal("a");
	const b = goal("b", { channel: "missing", ownerMinutes: 45 });
	assert.deepEqual(plan([a, b], { routine: routine({ known: false }) }), {
		placements: [],
		unplaced: [remainder(a, 60, "unknown_routine"), remainder(b, 45, "unknown_routine")],
	});
});

test("uses the only active weekday if it has not passed", () => {
	const g = goal("a");
	const limited = routine({ channels: { here: channel({ 21: 1, 22: 1 }, [3]) } });
	assert.deepEqual(plan([g], { routine: limited }), {
		placements: [placement(g, at(16, "21:00"), at(16, "22:00"))],
		unplaced: [],
	});
	assert.deepEqual(plan([g], { routine: limited, nowMs: at(17, "00:00") }), {
		placements: [],
		unplaced: [remainder(g, 60, "no_time")],
	});
});

test("leaves a goal unplaced when its channel is missing", () => {
	const g = goal("a", { channel: "office" });
	assert.deepEqual(plan([g]), {
		placements: [],
		unplaced: [remainder(g, 60, "unknown_channel")],
	});
});

test("rounds a goal's owner time up to whole slots", () => {
	const g = goal("a", { ownerMinutes: 45 });
	assert.deepEqual(plan([g]), {
		placements: [placement(g, at(14, "21:00"), at(14, "22:00"))],
		unplaced: [],
	});
});

test("a slot that reaches into an inactive clock hour is not used in a zone with a half-hour offset", () => {
	const zone = "+05:30";
	const weekStart = Date.parse(`2026-12-14T00:00:00${zone}`);
	const base = { busy: [], weekStartMs: weekStart, nowMs: weekStart, tz: zone, ownerMinutesPerDay: 90, slotMinutes: 90 };
	const zoned = (hours) => ({ v: 1, tz: zone, from: weekStart - 28 * DAY_MS, to: weekStart, known: true, channels: { here: channel(hours) }, quiet: Array(24).fill(false) });
	// Slots of 90 minutes from local midnight: 09:00 to 10:30 touches the hours 9 and 10.
	const half = planWeek({ ...base, goals: [goal("a", { ownerMinutes: 90 })], routine: zoned({ 9: 1 }) });
	assert.deepEqual([half.placements.length, half.unplaced.map(({ minutes }) => minutes)], [0, [90]]);
	const whole = planWeek({ ...base, goals: [goal("a", { ownerMinutes: 90 })], routine: zoned({ 9: 1, 10: 1 }) });
	assert.equal(whole.placements.length, 1);
});
