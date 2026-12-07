import test from "node:test";
import assert from "node:assert/strict";
import { buildExport, toSlots, validateImport } from "../src/org/export.mjs";

const NOW = Date.parse("2026-03-02T12:00:00Z");
const POLICY = { export: { titles: false, pullMin: 30 }, confidential: false };

function slot(start, end, title) {
	const value = { start, end };
	if (title !== undefined) value.title = title;
	return value;
}

function exported(overrides = {}) {
	return {
		v: 1,
		at: "2026-03-02T12:00:00.000Z",
		org: "acme",
		busy: [slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z")],
		counts: { open: 0, overdue: 0, waitingOwner: 0 },
		...overrides,
	};
}

test("titles false exports the organization's slots without a title key", () => {
	const calendar = {
		v: 1,
		items: [
			{ id: "a", org: "acme", start: "2026-03-02T00:00:00Z", end: "2026-03-02T01:00:00Z", title: "Acme standup" },
			{ id: "b", org: "studio", start: "2026-03-02T02:00:00Z", end: "2026-03-02T03:00:00Z", title: "Studio review" },
		],
	};
	const value = buildExport({ calendar, items: [], proposals: [], org: "acme", policy: POLICY, nowMs: NOW });
	assert.deepEqual(value, {
		v: 1,
		at: "2026-03-02T12:00:00.000Z",
		org: "acme",
		busy: [{ start: "2026-03-02T00:00:00Z", end: "2026-03-02T01:00:00Z" }],
		counts: { open: 0, overdue: 0, waitingOwner: 0 },
	});
	assert.equal("title" in value.busy[0], false);
});

test("titles on in a home that is not confidential exports each slot's title", () => {
	const calendar = {
		v: 1,
		items: [{ id: "a", org: "acme", start: "2026-03-02T00:00:00Z", end: "2026-03-02T01:00:00Z", title: "Acme standup" }],
	};
	const value = buildExport({
		calendar,
		items: [],
		proposals: [],
		org: "acme",
		policy: { export: { titles: true }, confidential: false },
		nowMs: NOW,
	});
	assert.deepEqual(value.busy, [slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "Acme standup")]);
});

test("a confidential home with export.titles true still exports no title anywhere", () => {
	const title = "Acme confidential acquisition";
	const calendar = {
		v: 1,
		items: [{ id: "a", org: "acme", start: "2026-03-02T00:00:00Z", end: "2026-03-02T01:00:00Z", title }],
	};
	const value = buildExport({
		calendar,
		items: [],
		proposals: [],
		org: "acme",
		policy: { export: { titles: true }, confidential: true },
		nowMs: NOW,
	});
	assert.equal("title" in value.busy[0], false);
	assert.equal(JSON.stringify(value).includes(title), false);
});

test("counts cover open, overdue and owner-waiting records of that organization only", () => {
	const items = [
		{ org: "acme", state: "ready", due: "2026-03-01T00:00:00Z" },
		{ org: "acme", state: "hold", due: "2026-03-05T00:00:00Z" },
		{ org: "acme", state: "active", due: null },
		{ org: "acme", state: "done", due: "2026-03-01T00:00:00Z" },
		{ org: "acme", state: "cancelled", due: null },
		{ org: "studio", state: "ready", due: "2026-03-01T00:00:00Z" },
	];
	const proposals = [
		{ org: "acme", state: "open", asked: "owner" },
		{ org: "acme", state: "open", asked: "chief" },
		{ org: "acme", state: "parked", asked: "owner" },
		{ org: "acme", state: "accepted", asked: "owner" },
		{ org: "studio", state: "open", asked: "owner" },
	];
	const value = buildExport({ calendar: { v: 1, items: [] }, items, proposals, org: "acme", policy: POLICY, nowMs: NOW });
	assert.deepEqual(value.counts, { open: 3, overdue: 1, waitingOwner: 1 });
});

test("validateImport refuses an unknown notes key, a non-ISO start and a title when titles are not allowed", () => {
	const codes = (value, options) => validateImport(value, options).map((error) => error.code);

	assert.deepEqual(
		codes(exported({ busy: [{ ...slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z"), notes: "secret" }] })),
		["unknown_key"],
	);
	assert.deepEqual(codes(exported({ notes: "secret" })), ["unknown_key"]);
	assert.deepEqual(
		codes(exported({ busy: [slot("tomorrow morning", "2026-03-02T01:00:00Z")] })),
		["bad_time"],
	);
	assert.deepEqual(
		codes(exported({ busy: [slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "Acme standup")] })),
		["title_not_allowed"],
	);
	assert.deepEqual(
		validateImport(exported({ busy: [slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "Acme standup")] }), {
			allowTitles: true,
		}),
		[],
	);
});

test("validateImport refuses more than 500 slots and a string longer than 40 characters", () => {
	const many = Array.from({ length: 501 }, () => slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z"));
	assert.deepEqual(
		validateImport(exported({ busy: many })).map((error) => error.code),
		["too_many_slots"],
	);
	assert.deepEqual(
		validateImport(exported({ busy: [slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z", "x".repeat(41))] }), {
			allowTitles: true,
		}).map((error) => error.code),
		["too_long"],
	);
});

test("toSlots marks every item as import for the given organization and keeps ids across imports", () => {
	const value = exported({
		busy: [
			slot("2026-03-02T00:00:00Z", "2026-03-02T01:00:00Z"),
			slot("2026-03-03T09:00:00+09:00", "2026-03-03T10:00:00+09:00"),
		],
	});
	const first = toSlots(value, "studio");
	const second = toSlots(value, "studio");
	assert.equal(first.length, 2);
	assert.deepEqual(first, second);
	for (const item of first) {
		assert.equal(item.org, "studio");
		assert.equal(item.source, "import");
	}
	assert.deepEqual(
		first.map((item) => [item.start, item.end]),
		[
			["2026-03-02T00:00:00.000Z", "2026-03-02T01:00:00.000Z"],
			["2026-03-03T00:00:00.000Z", "2026-03-03T01:00:00.000Z"],
		],
	);
	const other = toSlots(value, "acme");
	assert.notEqual(first[0].id, other[0].id);
});
