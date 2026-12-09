import test from "node:test";
import assert from "node:assert/strict";
import { conflicts, importSlots, nextNudgeAt, pushesToday, putItem, removeItem } from "../src/org/schedule.mjs";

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
