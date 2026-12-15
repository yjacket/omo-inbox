import test from "node:test";
import assert from "node:assert/strict";
import { contribution, rank, removeGoal, setGoal } from "../src/org/goals.mjs";

function goal(id, period, weight) {
	return { id, period, title: `${id} goal`, target: "a result", due: 2000, state: "open", weight, parent: null };
}

function item(id, patch = {}) {
	return {
		id,
		org: "acme",
		goalId: null,
		parent: null,
		due: 1500,
		createdAt: 100,
		...patch,
	};
}

test("setGoal adds a goal and replaces one with the same id without mutating the list", () => {
	const goals = [];
	const added = setGoal(goals, goal("g-1", "year", 5));
	assert.equal(goals.length, 0);
	assert.equal(added.length, 1);
	assert.deepEqual(added[0], goal("g-1", "year", 5));

	const next = setGoal(added, goal("g-1", "quarter", 3));
	assert.equal(next.length, 1);
	assert.equal(next[0].period, "quarter");
	assert.equal(next[0].weight, 3);
	assert.equal(added[0].period, "year");
});

test("setGoal defaults state to open and keeps a supplied state", () => {
	const added = setGoal([], { id: "g-1", period: "month", weight: 2 });
	assert.equal(added[0].state, "open");
	const met = setGoal(added, { id: "g-2", period: "week", weight: 1, state: "met" });
	assert.equal(met[1].state, "met");
});

test("setGoal refuses weight 6 and an unknown period", () => {
	assert.throws(
		() => setGoal([], goal("g-1", "year", 6)),
		(error) => error instanceof Error && error.code === "bad_weight",
	);
	assert.throws(
		() => setGoal([], goal("g-1", "decade", 3)),
		(error) => error instanceof Error && error.code === "bad_period",
	);
});

test("removeGoal removes by id and leaves the rest", () => {
	const goals = [goal("g-1", "year", 4), goal("g-2", "month", 2)];
	assert.deepEqual(removeGoal(goals, "g-1").map((entry) => entry.id), ["g-2"]);
	assert.deepEqual(removeGoal(goals, "g-9").map((entry) => entry.id), ["g-1", "g-2"]);
	assert.equal(goals.length, 2);
});

test("contribution reports critical, direct, support and unmapped", () => {
	const goals = [goal("g-1", "year", 5), goal("g-2", "month", 3)];
	const parent = item("w-1", { goalId: "g-2" });
	const parentOf = (child) => (child.parent === parent.id ? parent : null);
	assert.equal(contribution(item("w-2", { goalId: "g-1" }), goals, parentOf), "critical");
	assert.equal(contribution(item("w-2", { goalId: "g-2" }), goals, parentOf), "direct");
	assert.equal(contribution(item("w-2", { parent: "w-1" }), goals, parentOf), "support");
	assert.equal(contribution(item("w-2"), goals, parentOf), "unmapped");
	assert.equal(contribution(item("w-2", { goalId: "g-9" }), goals, parentOf), "direct");
});

test("rank orders overdue first, then contribution, then due, then createdAt, then id", () => {
	const goalsByOrg = { acme: [goal("g-1", "year", 5), goal("g-2", "month", 2)] };
	const items = [
		item("w-5", { due: 1050, createdAt: 50 }),
		item("w-2", { goalId: "g-1", due: 1500, createdAt: 20 }),
		item("w-4", { parent: "w-3", due: 1100, createdAt: 40 }),
		item("w-1", { due: 500, createdAt: 10 }),
		item("w-6", { goalId: "g-1", due: 1400, createdAt: 60 }),
		item("w-3", { goalId: "g-2", due: 1200, createdAt: 30 }),
	];
	const ranked = rank(items, { goalsByOrg, nowMs: 1000 });
	assert.deepEqual(ranked.map((entry) => entry.id), ["w-1", "w-6", "w-2", "w-3", "w-4", "w-5"]);
	assert.equal(items[0].id, "w-5");
});

test("two equal items order by id", () => {
	const tied = [
		item("w-b", { due: 1200, createdAt: 100 }),
		item("w-a", { due: 1200, createdAt: 100 }),
	];
	assert.deepEqual(rank(tied, { goalsByOrg: {}, nowMs: 1000 }).map((entry) => entry.id), ["w-a", "w-b"]);
});

test("an unmapped item ranks after a support item and due null sorts last", () => {
	const goalsByOrg = { acme: [goal("g-1", "year", 5)] };
	const parent = item("w-1", { goalId: "g-1", due: 1100 });
	const items = [
		item("w-9", { due: null, createdAt: 1 }),
		item("w-3", { parent: "w-1", due: 1400 }),
		item("w-2", { due: 1300 }),
		parent,
	];
	assert.deepEqual(rank(items, { goalsByOrg, nowMs: 1000 }).map((entry) => entry.id), ["w-1", "w-3", "w-2", "w-9"]);
});

test("an ISO due orders like its instant", () => {
	const items = [
		item("w-late", { due: "2026-12-20", createdAt: 1 }),
		item("w-soon", { due: "2026-12-09T09:00:00+09:00", createdAt: 2 }),
		item("w-none", { due: null, createdAt: 3 }),
	];
	const ranked = rank(items, { goalsByOrg: {}, nowMs: Date.UTC(2026, 11, 8) });
	assert.deepEqual(ranked.map((entry) => entry.id), ["w-soon", "w-late", "w-none"]);
});

test("rank looks a parent up among the items and only its own organization's goals", () => {
	const goalsByOrg = { acme: [goal("g-1", "year", 5)] };
	const items = [
		item("w-2", { org: "other", goalId: "g-1", due: 1100 }),
		item("w-1", { goalId: "g-1", due: 1200 }),
	];
	assert.deepEqual(rank(items, { goalsByOrg, nowMs: 1000 }).map((entry) => entry.id), ["w-1", "w-2"]);
});

test("a week goal keeps owner minutes and defaults its channel to here", () => {
	const week = goal("g-1", "week", 3);
	assert.deepEqual(setGoal([], { ...week, ownerMinutes: 60 }), [{ ...week, ownerMinutes: 60, channel: "here" }]);
});

test("a week goal keeps a named source and accepts 10080 minutes", () => {
	const week = { ...goal("g-1", "week", 3), ownerMinutes: 10080, channel: "회사 2" };
	assert.deepEqual(setGoal([], week), [week]);
});

for (const ownerMinutes of [0, null]) {
	test(`ownerMinutes ${ownerMinutes} preserves the old goal shape and key order`, () => {
		const week = goal("g-1", "week", 3);
		const [normalized] = setGoal([], { ...week, ownerMinutes });
		assert.deepEqual(normalized, week);
		assert.deepEqual(Object.keys(normalized), Object.keys(week));
	});
}

for (const [name, patch] of [
	["negative minutes", { ownerMinutes: -5 }],
	["fractional minutes", { ownerMinutes: 1.5 }],
	["string minutes", { ownerMinutes: "60" }],
	["minutes over one week", { ownerMinutes: 10081 }],
	["owner time on a month goal", { period: "month", ownerMinutes: 30 }],
	["a channel on a month goal", { period: "month", channel: "here" }],
	["a channel without minutes", { channel: "here" }],
	["a channel with zero minutes", { ownerMinutes: 0, channel: "here" }],
	["a channel with an invalid id", { ownerMinutes: 30, channel: "#office" }],
]) {
	test(`setGoal refuses ${name}`, () => {
		assert.throws(() => setGoal([], { ...goal("g-1", "week", 3), ...patch }), { code: "bad_goal" });
	});
}
