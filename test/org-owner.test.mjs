import assert from "node:assert/strict";
import test from "node:test";
import { clockHours,
	buildRoutine, isActive, isDominant, isQuiet, mergeProfile, routineSummary, routineTable, validateProfile,
} from "../src/org/owner.mjs";

const tz = "+09:00";
const dayMs = 86400000;
const firstDay = Date.parse("2026-11-18T00:00:00+09:00");
const nowMs = Date.parse("2026-12-15T23:59:59.999+09:00");
const measuredCounts = [25, 10, 15, 8, 6, 20, 1, 0, 5, 1, 2, 2, 1, 13, 15, 12, 8, 13, 10, 10, 13, 11, 9, 3];

function at(day, hour) {
	return firstDay + day * dayMs + (hour * 60 + 30) * 60000;
}

function everyDay(hours, days = 28) {
	return Array.from({ length: days }, (_, day) => hours.map((hour) => at(day, hour))).flat();
}

function routine(channels, options) {
	return buildRoutine({ channels, nowMs, tz, ...options });
}

function measuredRoutine() {
	let day = 0;
	const here = measuredCounts.flatMap((count, hour) => Array.from({ length: count }, () => at(day++ % 28, hour)));
	return routine({ here });
}

function marked(flags) {
	return flags.flatMap((flag, index) => flag ? [index] : []);
}

test("routineTable bins an instant by local weekday and hour", () => {
	const sample = Date.parse("2026-12-15T05:30:00+09:00");
	assert.equal(routineTable([sample], tz)[2][5], 1);
	assert.equal(routineTable([sample], "+00:00")[1][20], 1);
});

test("routineTable counts every sample, including repeated instants", () => {
	const samples = [at(0, 4), at(0, 4), at(4, 4), at(4, 5)];
	const table = routineTable(samples, tz);
	assert.equal(table.length, 7);
	assert.ok(table.every((row) => row.length === 24));
	assert.equal(table.flat().reduce((total, count) => total + count, 0), samples.length);
});

test("buildRoutine counts only samples within the inclusive lookback window", () => {
	const from = nowMs - 2 * dayMs;
	const result = routine({ here: [from - 1, from, nowMs, nowMs + 1] }, { days: 2 });
	assert.equal(result.from, from);
	assert.equal(result.to, nowMs);
	assert.equal(result.channels.here.total, 2);
	assert.deepEqual(result.channels.here.table, routineTable([from, nowMs], tz));
});

test("known requires seven distinct local dates on here", () => {
	const office = everyDay([12], 7);
	const six = routine({ here: everyDay([0, 23], 6), office });
	const seven = routine({ here: everyDay([0, 23], 7), office });
	assert.equal(six.channels.here.activeDays, 6);
	assert.equal(six.known, false);
	assert.equal(seven.channels.here.activeDays, 7);
	assert.equal(seven.known, true);
});

test("clockHours gives the start and every local hour boundary inside a range, also in a zone with a half-hour offset", () => {
	const utc = (time) => Date.parse(`2026-12-14T${time}:00Z`);
	// 09:00 to 10:30 at +05:30 is 03:30Z to 05:00Z: local hours 9 and 10 begin at 03:30Z and 04:30Z.
	assert.deepEqual(clockHours({ tz: "+05:30" }, utc("03:30"), utc("05:00")), [utc("03:30"), utc("04:30")]);
	// 09:40 to 10:20 at +09:00: hour 9 from the start, hour 10 from 10:00.
	assert.deepEqual(clockHours({ tz: "+09:00" }, utc("00:40"), utc("01:20")), [utc("00:40"), utc("01:00")]);
	assert.deepEqual(clockHours({ tz: "+09:00" }, utc("00:00"), utc("00:30")), [utc("00:00")]);
});

test("the synthetic owner's quiet time is the longest inactive run", () => {
	const result = routine({ here: everyDay([4, 5, 21, 22]) });
	assert.deepEqual(marked(result.channels.here.hours), [4, 5, 21, 22]);
	assert.deepEqual(result.channels.here.weekdays, Array(7).fill(true));
	assert.deepEqual(marked(result.quiet), [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
	assert.equal(isQuiet(result, at(0, 6)), true);
	assert.equal(isQuiet(result, at(0, 5)), false);
});

test("the measured owner has the expected active hours and quiet run", () => {
	const result = measuredRoutine();
	assert.deepEqual(marked(result.channels.here.hours), [0, 1, 2, 3, 5, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
	assert.deepEqual(marked(result.quiet), [6, 7, 8, 9, 10, 11, 12]);
});

test("a weekday below half the mean daily count is inactive", () => {
	const samples = everyDay([20, 21, 22, 23]).filter((sample) =>
		Math.floor((sample - firstDay) / dayMs) % 7 !== 2 || sample === at(9, 20));
	const result = routine({ here: samples });
	assert.deepEqual(result.channels.here.weekdays, [true, true, true, true, true, false, true]);
});

test("two channels keep separate tables and determine shared quiet and dominance", () => {
	const here = everyDay([21, 22, 23]);
	const office = everyDay([9, 10, 11, 12, 13, 14, 15, 16, 17]);
	const result = routine({ here, office });
	assert.deepEqual(result.channels.here.table, routineTable(here, tz));
	assert.deepEqual(result.channels.office.table, routineTable(office, tz));
	assert.deepEqual(marked(result.quiet), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
	assert.equal(isDominant(result, "here", at(0, 10)), false);
	assert.equal(isDominant(result, "office", at(0, 10)), true);
});

test("isActive requires both an active weekday and a known channel", () => {
	const samples = everyDay([21]).filter((sample) => Math.floor((sample - firstDay) / dayMs) % 7 !== 2);
	const result = routine({ here: samples });
	assert.equal(isActive(result, "here", at(0, 21)), true);
	assert.equal(isActive(result, "here", at(2, 21)), false);
	assert.equal(isActive(result, "missing", at(0, 21)), false);
});

test("routineSummary labels the unknown and measured routines in Korean", () => {
	assert.deepEqual(routineSummary(routine({ here: [] })), ["일과: 아직 모름"]);
	assert.deepEqual(routineSummary(measuredRoutine()), [
		"활동 시간대(여기): 00-03시, 05시, 13-22시",
		"조용한 시간대: 06-12시",
	]);
});

test("validateProfile requires one-line text and evidence", () => {
	const profile = {
		v: 1,
		preferences: [{ text: "Prefer concise notices", evidence: ["session:1"] }],
		corrections: [{ text: "Use local time", evidence: ["session:2"] }],
		updatedAt: at(0, 0),
	};
	assert.deepEqual(validateProfile(profile), []);
	assert.deepEqual(validateProfile({ ...profile, corrections: [{ text: "Use local time" }] }), [
		{ code: "no_evidence", path: "corrections[0].evidence" },
	]);
	assert.deepEqual(validateProfile({ ...profile, preferences: [{ text: "First line\nSecond line", evidence: ["session:1"] }] }), [
		{ code: "bad_text", path: "preferences[0].text" },
	]);
});

test("mergeProfile appends unique evidence and new items, updating time only on change", () => {
	const old = {
		v: 1,
		preferences: [{ text: "Prefer concise notices", evidence: ["session:1"] }],
		corrections: [],
		updatedAt: at(0, 0),
	};
	assert.deepEqual(mergeProfile(old, old), old);
	assert.deepEqual(mergeProfile(old, { ...old, updatedAt: at(1, 0) }), old);
	const fresh = {
		...old,
		preferences: [
			{ text: "Prefer concise notices", evidence: ["session:1", "session:2", "session:2"] },
			{ text: "Use local time", evidence: ["session:3"] },
		],
		updatedAt: at(1, 0),
	};
	assert.deepEqual(mergeProfile(old, fresh), {
		...fresh,
		preferences: [
			{ text: "Prefer concise notices", evidence: ["session:1", "session:2"] },
			{ text: "Use local time", evidence: ["session:3"] },
		],
	});
});

test("a table channel derives the same totals and activity as the original samples", () => {
	const here = everyDay([9, 21, 21, 22]);
	const result = routine({ here, office: { table: routineTable(here, tz), activeDays: 28 } });
	const activity = ({ total, hours, weekdays }) => ({ total, hours, weekdays });
	assert.deepEqual(activity(result.channels.office), activity(result.channels.here));
});

test("a table channel keeps its table and given distinct-day count outside the instant filter", () => {
	const table = routineTable(everyDay([9]), tz);
	const { here } = routine({ here: { table, activeDays: 22 } }, { days: 1 }).channels;
	assert.strictEqual(here.table, table);
	assert.equal(here.activeDays, 22);
	assert.equal(here.total, 28);
});

const zeroTable = () => Array.from({ length: 7 }, () => Array(24).fill(0));
for (const [name, corrupt] of [
	["six rows", (table) => { table.pop(); }],
	["negative count", (table) => { table[1][2] = -1; }],
	["string count", (table) => { table[1][2] = "2"; }],
	["missing cell", (table) => { delete table[1][2]; }],
]) {
	test(`a table with ${name} becomes an empty channel`, () => {
		const table = zeroTable();
		corrupt(table);
		const result = routine({ here: { table, activeDays: 21 } });
		assert.deepEqual(result, routine({ here: [] }));
	});
}

function companyChannel() {
	// The contract gives rounded marginals, not the individual counts. Reproduce the marginals.
	const hourly = [7, 7, 7, 5, 1, 1, 1, 0, 0, 4, 3, 2, 5, 6, 6, 8, 6, 5, 8, 4, 4, 3, 5, 4];
	return { table: [4, 6, 19, 21, 23, 21, 6].map((day) => hourly.map((hour) => hour * day)), activeDays: 26 };
}

test("the measured company's hour and weekday shares determine when its channel is active", () => {
	const { office } = routine({ here: [], office: companyChannel() }).channels;
	assert.deepEqual(marked(office.hours), [0, 1, 2, 3, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
	assert.deepEqual(marked(office.weekdays), [2, 3, 4, 5]);
});

test("quiet time is the longest run inactive in both the instant and table channels", () => {
	const here = everyDay([0, 1, 2, 3, 5, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22]);
	const result = routine({ here, office: companyChannel() });
	assert.deepEqual(marked(result.quiet), [6, 7, 8]);
});

test("dominance compares each table's share of its own total, not the raw counts", () => {
	const office = { table: zeroTable(), activeDays: 14 };
	for (const row of office.table) {
		row[21] = 100;
		row[22] = 100;
	}
	const result = routine({ here: everyDay([21]), office });
	assert.equal(isDominant(result, "here", at(0, 21)), true);
	assert.equal(isDominant(result, "office", at(0, 21)), false);
});
