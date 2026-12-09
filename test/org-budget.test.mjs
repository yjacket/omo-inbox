import assert from "node:assert/strict";
import test from "node:test";
import { canLaunch, level, periodStart, usageOf } from "../src/org/budget.mjs";

const WEEK_MS = 7 * 86400000;

test("level puts 0.79 at ok, 0.8 at warn and 1.0 at stop", () => {
	assert.deepEqual(level(79, 100), { ratio: 0.79, level: "ok" });
	assert.deepEqual(level(80, 100), { ratio: 0.8, level: "warn" });
	assert.deepEqual(level(100, 100), { ratio: 1, level: "stop" });
	assert.deepEqual(level(120, 100), { ratio: 1.2, level: "stop" });
});

test("periodStart is Monday 00:00 local and the next Monday starts a new week", () => {
	const sundayNight = Date.UTC(2026, 11, 6, 14, 59);
	const mondayMidnight = Date.UTC(2026, 11, 6, 15, 0);
	const sundayStart = periodStart(sundayNight, 540);
	const mondayStart = periodStart(mondayMidnight, 540);

	assert.equal(sundayStart, Date.UTC(2026, 10, 29, 15, 0));
	assert.equal(mondayStart, Date.UTC(2026, 11, 6, 15, 0));
	assert.equal(mondayStart - sundayStart, WEEK_MS);
	assert.equal(periodStart(Date.UTC(2026, 11, 9, 3, 0), 540), mondayStart);
	assert.equal(periodStart(Date.UTC(2026, 11, 7, 0, 0), 0), Date.UTC(2026, 11, 7, 0, 0));
});

test("usageOf sums the window, prices zero-cost sessions by tokens and skips a missing session", () => {
	const used = {
		zero: { usd: 0, tokens: 2000000 },
		paid: { usd: 1.5, tokens: 400 },
	};
	const calls = [];
	const readUsage = (sessionId, fromMs, toMs) => {
		calls.push([sessionId, fromMs, toMs]);
		return used[sessionId] ?? null;
	};
	const total = usageOf(["zero", "paid", "missing"], readUsage, 2, { fromMs: 1000, toMs: 2000 });

	assert.deepEqual(total, { usd: 5.5, tokens: 2000400 });
	assert.deepEqual(calls, [
		["zero", 1000, 2000],
		["paid", 1000, 2000],
		["missing", 1000, 2000],
	]);
	assert.deepEqual(usageOf(["missing"], readUsage, 2, { fromMs: 0, toMs: 1 }), { usd: 0, tokens: 0 });
});

test("canLaunch refuses a persona at stop, then its organization, and allows warn", () => {
	const persona = { budget: { period: "week", usd: 10 } };
	const org = { budget: { period: "week", usd: 5 } };

	assert.deepEqual(canLaunch({ persona, org, personaUsage: 10, orgUsage: 5 }), { ok: false, code: "budget_persona" });
	assert.deepEqual(canLaunch({ persona, org, personaUsage: 1, orgUsage: 5 }), { ok: false, code: "budget_org" });
	assert.deepEqual(canLaunch({ persona, org, personaUsage: 8.5, orgUsage: 4 }), { ok: true });
	assert.deepEqual(canLaunch({ persona, org, personaUsage: 0, orgUsage: 0 }), { ok: true });
});
