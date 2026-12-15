import assert from "node:assert/strict";
import test from "node:test";
import { planWeek } from "../src/org/weekplan.mjs";
import {
	busyOf, checkPlacements, keptOf, localIso, ownerGoals, placementItems, planInputs, proposeWeek, remainderOf, weekOf,
} from "../src/org/ownerweek.mjs";

const tz = "+09:00";
const limits = { minutesPerDay: 90, slotMinutes: 30 };
const at = (day, time) => Date.parse(`2026-12-${day}T${time}:00${tz}`);
const iso = (day, time) => new Date(at(day, time)).toISOString();
const week = { key: "2026-12-14", start: at(14, "00:00"), end: at(21, "00:00") };

function channel(counts) {
	const row = Array.from({ length: 24 }, (_, hour) => counts[hour] ?? 0);
	return {
		total: 7 * row.reduce((n, count) => n + count, 0), activeDays: 7,
		table: Array.from({ length: 7 }, () => [...row]), hours: row.map(Boolean), weekdays: Array(7).fill(true),
	};
}

function routine(channels = { here: channel({ 21: 1, 22: 1 }) }) {
	const quiet = Array(24).fill(false);
	quiet[8] = true;
	return { known: true, tz, channels, quiet, to: week.start };
}

const goal = (extra) => ({ id: "g", org: "studio", title: "Practice", ownerMinutes: 60, channel: "here", due: null, weight: 1, ...extra });
const slot = (day, from, to, extra) => ({ org: "studio", goalId: "g", start: at(day, from), end: at(day, to), ...extra });
const narrow = slot(14, "21:00", "21:30");
const args = (extra) => ({ goals: [goal()], kept: [], routine: routine(), busy: [], week, nowMs: week.start, tz, limits, ...extra });

function calendarItem(day, from, to, source, extra) {
	return { start: iso(day, from), end: iso(day, to), source, org: "studio", goalId: "g", week: week.key, ...extra };
}

test("weekOf starts at Monday midnight in the supplied offset", () => {
	assert.deepEqual(weekOf(at(17, "12:00"), tz), week);
	assert.equal(weekOf(week.start - 1, tz).end, week.start);
	assert.equal(weekOf(week.end, tz).key, "2026-12-21");
});

test("localIso preserves the instant and renders the policy offset", () => {
	const ms = Date.parse("2026-12-14T00:00:00.123Z");
	assert.equal(localIso(ms, "-03:30"), "2026-12-13T20:30:00.123-03:30");
	assert.equal(localIso(ms, "+05:45"), "2026-12-14T05:45:00.123+05:45");
});

test("ownerGoals filters to open weeks with owner time in local org and file order", () => {
	const registry = { orgs: [{ id: "studio", remote: null }, { id: "away", remote: {} }, { id: "second" }] };
	const open = { ...goal(), state: "open", period: "week" };
	const goalsByOrg = {
		second: [{ ...open, org: "unused", id: "last" }],
		away: [open],
		studio: [
			{ ...open, id: "met", state: "met" }, { ...open, id: "month", period: "month" },
			{ ...open, id: "no-time", ownerMinutes: 0 }, { ...open, due: iso(15, "23:00") }, { ...open, id: "next" },
		],
	};
	assert.deepEqual(ownerGoals(registry, goalsByOrg), [
		goal({ due: at(15, "23:00") }), goal({ id: "next" }), goal({ org: "second", id: "last" }),
	]);
});

test("a date-only due lasts until that local day ends in the given zone; an instant stays as it is", () => {
	const registry = { orgs: [{ id: "studio", remote: null }] };
	const open = { ...goal(), state: "open", period: "week" };
	const due = (value, tz) => ownerGoals(registry, { studio: [{ ...open, due: value }] }, tz)[0].due;
	assert.equal(due("2026-12-18", "+09:00"), Date.parse("2026-12-19T00:00:00+09:00"));
	assert.equal(due("2026-12-18", "-05:00"), Date.parse("2026-12-19T00:00:00-05:00"));
	assert.equal(due("2026-12-18T10:00:00+09:00", "+09:00"), Date.parse("2026-12-18T10:00:00+09:00"));
	assert.equal(due(Date.parse("2026-12-18T01:00:00Z"), "+09:00"), Date.parse("2026-12-18T01:00:00Z"));
	assert.equal(due(null, "+09:00"), null);
});

test("busyOf sorts overlapping non-chief intervals, including imported slots", () => {
	const calendar = { items: [
		calendarItem(16, "12:00", "14:00", "manual"),
		calendarItem(14, "21:00", "22:00", "chief"),
		calendarItem(16, "12:00", "13:00", "import"),
		calendarItem(13, "21:00", "22:00", "manual"),
		{ ...calendarItem(14, "00:00", "01:00", "import"), start: iso(13, "23:00") },
		calendarItem(21, "00:00", "01:00", "manual"),
	] };
	assert.deepEqual(busyOf(calendar, week), [
		{ start: at(13, "23:00"), end: at(14, "01:00") },
		{ start: at(16, "12:00"), end: at(16, "13:00") },
		{ start: at(16, "12:00"), end: at(16, "14:00") },
	]);
});

test("keptOf only keeps already-begun chief items of this week", () => {
	const calendar = { items: [
		calendarItem(14, "21:00", "21:30", "chief"),
		calendarItem(14, "21:00", "21:30", "manual"),
		calendarItem(14, "22:00", "22:30", "chief"),
		calendarItem(14, "21:00", "21:30", "chief", { week: "2026-12-07" }),
	] };
	assert.deepEqual(keptOf(calendar, week, at(14, "22:00")), [narrow]);
});

test("planInputs is stable for equal values and ignores routine age and counts", () => {
	const base = args();
	const altered = structuredClone(base);
	altered.routine.to++;
	altered.routine.channels.here.table[0][21]++;
	altered.routine.channels.here.total++;
	assert.match(planInputs(base), /^[0-9a-f]{32}$/);
	assert.equal(planInputs(base), planInputs(structuredClone(base)));
	assert.equal(planInputs(base), planInputs(altered));
});

for (const [name, change] of [
	["minutes", (input) => { input.goals[0].ownerMinutes++; }],
	["busy time", (input) => { input.busy.push(narrow); }],
	["activity flag", (input) => { input.routine.channels.here.hours[22] = false; }],
	["limit", (input) => { input.limits.slotMinutes = 15; }],
]) {
	test(`planInputs changes with ${name}`, () => {
		const base = args();
		const changed = structuredClone(base);
		change(changed);
		assert.notEqual(planInputs(base), planInputs(changed));
	});
}

function originalPlan(input) {
	return planWeek({
		...input, weekStartMs: input.week.start, ownerMinutesPerDay: input.limits.minutesPerDay, slotMinutes: input.limits.slotMinutes,
	});
}

test("proposeWeek matches the existing planner's placements when nothing is kept", () => {
	const input = args();
	assert.deepEqual(proposeWeek(input), originalPlan(input));
});

const withKept = args({
	nowMs: at(14, "22:00"), goals: [goal({ ownerMinutes: 120 })], kept: [slot(14, "21:00", "22:00")],
});

test("proposeWeek leaves only 30 minutes today after keeping 60 of today's 90", () => {
	const { placements } = proposeWeek(withKept);
	assert.deepEqual(placements, [
		{ ...slot(14, "22:00", "22:30"), title: "Practice" },
		{ ...slot(15, "21:00", "21:30"), title: "Practice" },
	]);
});

test("proposeWeek clears a goal whose minutes are all covered by kept time", () => {
	assert.deepEqual(proposeWeek({ ...withKept, goals: [goal()] }), { placements: [], unplaced: [] });
});

const fixtures = [
	["one goal", args()],
	["two channels", args({
		routine: routine({ here: channel({ 21: 1 }), office: channel({ 22: 1 }) }),
		goals: [goal(), goal({ org: "another", channel: "office" })],
	})],
	["busy week", args({ busy: [slot(14, "21:00", "22:30"), slot(15, "21:00", "21:30")] })],
	["kept minutes", withKept],
	["due date", args({ goals: [goal({ due: at(14, "21:30") })] })],
];

for (const [name, input] of fixtures) {
	test(`checkPlacements accepts the proposed placements with ${name}`, () => {
		const { placements } = proposeWeek(input);
		assert.ok(placements.length > 0);
		assert.deepEqual(checkPlacements({ ...input, placements }), []);
	});
}

test("checkPlacements accepts every placement from planWeek itself", () => {
	for (const [, input] of fixtures.filter(([, input]) => input.kept.length === 0)) {
		const { placements } = originalPlan(input);
		assert.ok(placements.length > 0);
		assert.deepEqual(checkPlacements({ ...input, placements }), []);
	}
});

for (const [name, code, placement, other] of [
	["off-grid time", "bad_placement", slot(14, "21:10", "21:30")],
	["outside this week", "bad_week", slot(21, "21:00", "21:30")],
	["unrecognized org and goal pair", "unknown_goal", { ...narrow, org: "another" }],
	["start before now", "in_past", narrow, { nowMs: narrow.start + 1 }],
	["end past due", "past_due", narrow, { goals: [goal({ due: narrow.end - 1 })] }],
	["unknown routine", "unknown_routine", narrow, { routine: undefined }],
	["unknown channel", "unknown_channel", narrow, { goals: [goal({ channel: "another" })] }],
	["inactive clock hour touched", "not_active", slot(14, "22:30", "23:30")],
	["quiet clock hour", "quiet_hour", slot(14, "08:00", "08:30"), { routine: routine({ here: channel({ 8: 1 }) }) }],
	["other channel is dominant", "not_dominant", narrow, { routine: routine({ here: channel({ 21: 1, 22: 1 }), office: channel({ 21: 1 }) }) }],
	["overlap with busy time", "overlap", narrow, { busy: [narrow] }],
	["overlap with kept time", "overlap", narrow, { kept: [narrow] }],
	["daily capacity including kept time", "over_day", slot(14, "22:00", "23:00"), { ...withKept }],
	["rounded goal capacity", "over_goal", slot(14, "21:00", "22:30"), { goals: [goal({ ownerMinutes: 31 })] }],
]) {
	test(`checkPlacements refuses ${name}`, () => {
		assert.deepEqual(checkPlacements(args({ ...other, placements: [placement] })), [{ code, index: 0 }]);
	});
}

test("checkPlacements indexes overlap with an earlier filed placement", () => {
	assert.deepEqual(checkPlacements(args({ placements: [narrow, narrow] })), [{ code: "overlap", index: 1 }]);
});

test("checkPlacements refuses a filing longer than 200 placements at index zero", () => {
	assert.deepEqual(checkPlacements(args({ placements: Array(201).fill(narrow) })), [{ code: "bad_placement", index: 0 }]);
});

test("checkPlacements allows moving a slot from 21:00 to another usable hour at 22:00", () => {
	assert.deepEqual(checkPlacements(args({ placements: [slot(14, "22:00", "22:30")] })), []);
});

test("checkPlacements permits an end exactly at the exclusive week boundary", () => {
	const input = args({ routine: routine({ here: channel({ 23: 1 }) }) });
	assert.deepEqual(checkPlacements({ ...input, placements: [slot(20, "23:30", "24:00")] }), []);
});

test("remainderOf reports rounded minutes still missing for each org and goal", () => {
	const goals = [goal({ ownerMinutes: 45 }), goal({ org: "another", channel: "absent", title: "Study", ownerMinutes: 25 })];
	assert.deepEqual(remainderOf(args({ placements: [narrow], goals })), [
		{ org: "studio", goalId: "g", title: "Practice", minutes: 30, reason: "no_time" },
		{ org: "another", goalId: "g", title: "Study", minutes: 30, reason: "unknown_channel" },
	]);
});

test("remainderOf prioritizes unknown routine over unknown channel", () => {
	const goals = [goal({ channel: "absent" })];
	assert.deepEqual(remainderOf(args({ goals, placements: [], routine: null })), [
		{ org: "studio", goalId: "g", title: "Practice", minutes: 60, reason: "unknown_routine" },
	]);
});

test("placementItems produces reproducible chief calendar items using the goal title", () => {
	const input = args({ placements: [{ ...narrow, title: "Do not use filing title" }] });
	const [item] = placementItems(input);
	assert.match(item.id, /^own-[0-9a-f]{12}$/);
	assert.deepEqual(placementItems(input), [{
		id: item.id, org: "studio", goalId: "g", start: iso(14, "21:00"), end: iso(14, "21:30"),
		title: "Practice", source: "chief", week: week.key,
	}]);
	assert.equal(placementItems(input)[0].id, item.id);
});

for (const [name, hours, quietHour, code, office] of [
	["an inactive clock hour", { 9: 1 }, null, "not_active"],
	["a quiet clock hour", { 9: 1, 10: 1 }, 10, "quiet_hour"],
	["a clock hour in which another channel is busier", { 9: 1, 10: 1 }, null, "not_dominant", { 10: 5 }],
]) {
	test(`checkPlacements refuses a placement that reaches into ${name} in a zone with a half-hour offset`, () => {
		const zone = "+05:30";
		const local = (time) => Date.parse(`2026-12-14T${time}:00${zone}`);
		const quiet = Array(24).fill(false);
		if (quietHour !== null) quiet[quietHour] = true;
		const zoneWeek = weekOf(local("12:00"), zone);
		const input = {
			goals: [goal({ ownerMinutes: 90 })], kept: [], busy: [], week: zoneWeek, nowMs: zoneWeek.start, tz: zone, limits,
			routine: { known: true, tz: zone, channels: { here: channel(hours), ...(office ? { office: channel(office) } : {}) }, quiet, to: zoneWeek.start },
		};
		// 09:00 to 10:30 touches the local hours 9 and 10; hour 9 alone is fine.
		assert.deepEqual(checkPlacements({ ...input, placements: [{ org: "studio", goalId: "g", start: local("09:00"), end: local("10:00") }] }), []);
		assert.deepEqual(checkPlacements({ ...input, placements: [{ org: "studio", goalId: "g", start: local("09:00"), end: local("10:30") }] }).map((error) => error.code), [code]);
	});
}

test("planInputs changes when another channel's share makes a booked hour no longer the goal channel's own", () => {
	// 21h and 22h every day: here 5/5 throughout; the office moves from 4/6 to 6/4. No active or quiet flag changes.
	const before = routine({ here: channel({ 21: 5, 22: 5 }), office: channel({ 21: 4, 22: 6 }) });
	const after = routine({ here: channel({ 21: 5, 22: 5 }), office: channel({ 21: 6, 22: 4 }) });
	const booked = [slot(14, "21:00", "21:30")];
	assert.deepEqual(checkPlacements(args({ routine: before, placements: booked })), []);
	assert.deepEqual(checkPlacements(args({ routine: after, placements: booked })).map((error) => error.code), ["not_dominant"]);
	const inputs = (value) => planInputs({ week, goals: [goal()], busy: [], routine: value, limits });
	assert.notEqual(inputs(before), inputs(after));
});

test("over 400 seeded routine pairs: equal planInputs means every placement is judged the same, and counts that change no judgement keep planInputs", () => {
	let state = 20261215;
	const upTo = (n) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * n);
	};
	const goals = [goal({ id: "g" }), goal({ id: "o", channel: "office" })];
	const drawn = () => Object.fromEntries([19, 20, 21, 22].filter(() => upTo(4) > 0).map((hour) => [hour, 1 + upTo(6)]));
	const made = (here, office, quietHour) => {
		const quiet = Array(24).fill(false);
		if (quietHour !== null) quiet[quietHour] = true;
		return { known: true, tz, channels: { here: channel(here), office: channel(office) }, quiet, to: week.start };
	};
	// The verdict of a half-hour placement at every hour of the week's first two days, for a goal of each channel.
	const verdicts = (value) => goals.flatMap(({ id }) => [14, 15].flatMap((day) => Array.from({ length: 24 }, (_, hour) => {
		const start = at(day, `${String(hour).padStart(2, "0")}:00`);
		return checkPlacements({ placements: [{ org: "studio", goalId: id, start, end: start + 30 * 60000 }], kept: [], goals, routine: value, busy: [], week, nowMs: week.start, tz, limits })[0]?.code ?? "ok";
	})));
	const inputs = (value) => planInputs({ week, goals, busy: [], routine: value, limits });
	let changed = 0;
	let same = 0;
	for (let run = 0; run < 400; run += 1) {
		const here = drawn();
		const office = drawn();
		const quietHour = upTo(3) === 0 ? 19 + upTo(4) : null;
		const first = made(here, office, quietHour);
		// A second routine with some counts moved, sometimes a flag too.
		const moved = { ...office };
		for (const hour of Object.keys(moved)) if (upTo(2) === 0) moved[hour] = 1 + upTo(6);
		if (upTo(5) === 0) delete moved[Object.keys(moved)[0]];
		const second = made(here, moved, upTo(6) === 0 ? null : quietHour);
		const differs = JSON.stringify(verdicts(first)) !== JSON.stringify(verdicts(second));
		if (differs) {
			assert.notEqual(inputs(first), inputs(second), `run ${run}: a judgement changed and planInputs did not`);
			changed += 1;
		} else same += 1;
		// Every count three times as large changes no flag and no share: nothing is planned again for it.
		const triple = (counts) => Object.fromEntries(Object.entries(counts).map(([hour, count]) => [hour, count * 3]));
		assert.equal(inputs(made(triple(here), triple(office), quietHour)), inputs(first), `run ${run}: planInputs follows the size of the counts`);
	}
	assert.ok(changed > 40 && same > 40, `${changed} changed, ${same} same`);
});
