import test from "node:test";
import assert from "node:assert/strict";
import { conflicts, importSlots, nextNudgeAt, pushesToday, putItem, removeItem } from "../src/org/schedule.mjs";
import * as schedule from "../src/org/schedule.mjs";

const TZ = 540;
const QUIET = { from: "23:00", to: "08:00" };
const EMPTY = { v: 1, items: [] };

function item(id, org, start, end, source = "owner") {
	return { id, org, start, end, title: id, source };
}

test("putItem replaces an item with the same id and removeItem drops it", () => {
	const first = putItem(EMPTY, item("a", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z"));
	assert.equal(first.items.length, 1);
	assert.equal(EMPTY.items.length, 0);
	const moved = putItem(first, item("a", "acme", "2026-03-02T02:00:00Z", "2026-03-02T03:00:00Z"));
	assert.equal(moved.items.length, 1);
	assert.equal(moved.items[0].start, "2026-03-02T02:00:00Z");
	const removed = removeItem(moved, "a");
	assert.deepEqual(removed.items, []);
	assert.equal(moved.items.length, 1);
});

test("two overlapping items of different organizations are one conflict and touching items are none", () => {
	const calendar = putItem(
		putItem(EMPTY, item("a", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z")),
		item("b", "studio", "2026-03-02T00:30:00Z", "2026-03-02T01:30:00Z"),
	);
	const pairs = conflicts(calendar);
	assert.equal(pairs.length, 1);
	assert.deepEqual([pairs[0].a.id, pairs[0].b.id], ["a", "b"]);
	const touching = putItem(calendar, item("c", "studio", "2026-03-02T01:30:00Z", "2026-03-02T02:30:00Z"));
	assert.equal(conflicts(touching).length, 1);
	assert.equal(conflicts(putItem(EMPTY, item("d", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z"))).length, 0);
});

test("importSlots replaces only imported items of that organization", () => {
	let calendar = putItem(EMPTY, item("own", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "owner"));
	calendar = putItem(calendar, item("old-acme", "acme", "2026-03-02T02:00:00Z", "2026-03-02T03:00:00Z", "import"));
	calendar = putItem(calendar, item("old-studio", "studio", "2026-03-02T04:00:00Z", "2026-03-02T05:00:00Z", "import"));
	const next = importSlots(calendar, "acme", [
		{ id: "new-acme", start: "2026-03-02T06:00:00Z", end: "2026-03-02T07:00:00Z", title: "busy" },
	]);
	assert.deepEqual(
		next.items.map((entry) => entry.id).sort(),
		["new-acme", "old-studio", "own"],
	);
	const added = next.items.find((entry) => entry.id === "new-acme");
	assert.equal(added.org, "acme");
	assert.equal(added.source, "import");
	assert.equal(conflicts(calendar).length, 0);
	assert.equal(calendar.items.length, 3);
});

test("nextNudgeAt at 23:30 local returns 08:00 next day", () => {
	const at = nextNudgeAt({
		nowMs: Date.parse("2026-03-01T14:30:00Z"),
		lastNudgeAt: null,
		minGapMin: 45,
		quiet: QUIET,
		tzOffsetMin: TZ,
		busy: [],
	});
	assert.equal(at, Date.parse("2026-03-01T23:00:00Z"));
});

test("nextNudgeAt 10 minutes after the last nudge returns last + 45 minutes", () => {
	const at = nextNudgeAt({
		nowMs: Date.parse("2026-03-01T01:10:00Z"),
		lastNudgeAt: "2026-03-01T01:00:00Z",
		minGapMin: 45,
		quiet: QUIET,
		tzOffsetMin: TZ,
		busy: [],
	});
	assert.equal(at, Date.parse("2026-03-01T01:45:00Z"));
});

test("a busy slot pushes the time to the slot's end", () => {
	const at = nextNudgeAt({
		nowMs: Date.parse("2026-03-02T00:00:00Z"),
		lastNudgeAt: null,
		minGapMin: 45,
		quiet: QUIET,
		tzOffsetMin: TZ,
		busy: [{ start: "2026-03-01T23:50:00Z", end: "2026-03-02T01:00:00Z" }],
	});
	assert.equal(at, Date.parse("2026-03-02T01:00:00Z"));
});

test("pushesToday counts the local day of tzOffsetMin, not the machine day", () => {
	const count = pushesToday(
		[
			"2026-03-01T00:10:00Z",
			"2026-02-28T14:50:00Z",
			"2026-03-01T15:10:00Z",
		],
		Date.parse("2026-03-01T14:30:00Z"),
		TZ,
	);
	assert.equal(count, 1);
});

const local = (time, day = "02") => Date.parse(`2026-03-${day}T${time}:00+09:00`);
const mask = (isSet) => Array.from({ length: 24 }, (_, hour) => isSet(hour));
const routine = {
	known: true,
	tz: "+09:00",
	quiet: mask((hour) => hour >= 6 && hour < 13),
	channels: { here: { hours: mask((hour) => hour === 4 || hour >= 13), weekdays: Array(7).fill(false) } },
};
const auto = (time, options = {}) => nextNudgeAt({ nowMs: local(time), quiet: "auto", tzOffsetMin: TZ, ...options });

test("auto without a routine keeps the fixed quiet window", () => {
	assert.equal(auto("23:30"), local("08:00", "03"));
	assert.deepEqual(schedule.FIXED_QUIET, QUIET);
});

test("an urgent notice waits for the end of the routine quiet run", () => {
	assert.equal(auto("06:35", { routine }), local("13:00"));
});

test("an urgent notice at an active 04:00 stays put", () => {
	assert.equal(auto("04:00", { routine }), local("04:00"));
});

test("an inactive nonquiet hour holds a soon notice but not an urgent one", () => {
	assert.equal(auto("05:30", { routine, urgency: "soon" }), local("13:00"));
	assert.equal(auto("05:30", { routine, urgency: "now" }), local("05:30"));
});

test("a soon notice can go in an active hour on an inactive weekday", () => {
	assert.equal(auto("14:30", { routine, urgency: "soon" }), local("14:30"));
});

test("a fixed quiet window wins over a known routine", () => {
	assert.equal(auto("04:00", { quiet: QUIET, routine }), local("08:00"));
});

test("null quiet never holds a notice even in a quiet routine hour", () => {
	assert.equal(auto("06:30", { quiet: null, routine, urgency: "soon" }), local("06:30"));
});

test("a soon notice falls back to fixed quiet when here has no active hours", () => {
	const inactive = { ...routine, channels: { here: { hours: mask(() => false) } } };
	assert.equal(auto("04:00", { routine: inactive, urgency: "soon" }), local("08:00"));
});

test("auto with no here channel falls back to fixed quiet", () => {
	assert.equal(auto("04:00", { routine: { ...routine, channels: {} } }), local("08:00"));
});

test("auto falls back rather than looping on an all-quiet routine", () => {
	assert.equal(auto("04:00", { routine: { ...routine, quiet: mask(() => true) } }), local("08:00"));
});

test("a quiet setting other than auto, a window or no quiet is bad_quiet", () => {
	assert.throws(() => auto("12:00", { quiet: "night" }), { code: "bad_quiet" });
	assert.throws(() => auto("12:00", { quiet: 0 }), { code: "bad_quiet" });
});

test("a busy slot is rechecked against routine hours in the routine zone", () => {
	const zoned = { ...routine, tz: "+08:30", quiet: mask((hour) => hour === 6 || hour === 7) };
	const busy = [{ start: local("06:00"), end: local("07:20") }];
	assert.equal(auto("06:00", { routine: zoned, busy }), local("08:30"));
});

test("ownerDay belongs to the latest end of the 06–12 quiet run", () => {
	const day = (time) => schedule.ownerDay({ nowMs: local(time), quiet: "auto", routine, tzOffsetMin: TZ });
	const start = local("13:00");
	const yesterday = local("13:00", "01");
	assert.deepEqual(day("15:00"), { key: "2026-03-02", start, due: start });
	assert.deepEqual(day("02:00"), { key: "2026-03-01", start: yesterday, due: yesterday });
});

test("ownerDay can begin before the first active hour here", () => {
	const twoChannels = { ...routine, quiet: mask((hour) => hour >= 6 && hour < 9) };
	const day = schedule.ownerDay({ nowMs: local("15:00"), quiet: "auto", routine: twoChannels, tzOffsetMin: TZ });
	assert.deepEqual(day, { key: "2026-03-02", start: local("09:00"), due: local("13:00") });
});

test("ownerDay with a fixed window begins at the latest end of the window", () => {
	const day = schedule.ownerDay({ nowMs: local("07:00"), quiet: QUIET, routine, tzOffsetMin: TZ });
	const start = local("08:00", "01");
	assert.deepEqual(day, { key: "2026-03-01", start, due: start });
});

test("ownerDay with no quiet time begins at local midnight", () => {
	for (const quiet of [null, { from: "08:30", to: "08:30" }]) {
		const day = schedule.ownerDay({ nowMs: local("07:00"), quiet, routine, tzOffsetMin: TZ });
		const start = local("00:00");
		assert.deepEqual(day, { key: "2026-03-02", start, due: start });
	}
});

test("putItem accepts a chief placement", () => {
	const slot = item("a", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "chief");
	assert.deepEqual(putItem(EMPTY, slot).items, [slot]);
});

test("putItem still refuses unknown sources", () => {
	const slot = item("a", "acme", "2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "boss");
	assert.throws(() => putItem(EMPTY, slot), { code: "bad_source" });
});
