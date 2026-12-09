import test from "node:test";
import assert from "node:assert/strict";
import { METRIC_BETTER, createTelemetry, metrics } from "../src/org/telemetry.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

function at(minute) {
	return new Date(2026, 11, 7, 9, minute).getTime();
}

test("a recorded event keeps only the telemetry fields", () => {
	const tmp = makeTmpHome("org-telemetry-");
	try {
		const telemetry = createTelemetry({ home: tmp.home, now: () => at(1) });
		const line = telemetry.record({
			event: "work.read_back",
			org: "acme",
			workId: "w-261207-abcdef",
			text: "the owner's words",
			measures: { useful: true },
		});
		assert.equal(line.event, "work.read_back");
		assert.equal(line.at, at(1));
		assert.equal(line.org, "acme");
		assert.deepEqual(line.measures, { useful: true });
		assert.equal("text" in line, false);

		const stored = telemetry.read(at(0), at(2));
		assert.equal(stored.length, 1);
		assert.equal("text" in stored[0], false);
		assert.equal(stored[0].seq, 1);

		telemetry.record({ event: "topic.park", org: "acme" });
		const again = telemetry.read(at(0), at(2));
		assert.equal(again.length, 2);
		assert.equal(again[1].seq, 2);
	} finally {
		tmp.cleanup();
	}
});

test("read filters by time across month files", () => {
	const tmp = makeTmpHome("org-telemetry-");
	try {
		const telemetry = createTelemetry({ home: tmp.home, now: () => at(1) });
		telemetry.record({ event: "topic.park", org: "acme", at: new Date(2026, 10, 30, 12).getTime() });
		telemetry.record({ event: "topic.resume", org: "acme", at: new Date(2026, 11, 1, 12).getTime() });
		const december = telemetry.read(new Date(2026, 11, 1).getTime(), new Date(2026, 11, 2).getTime());
		assert.equal(december.length, 1);
		assert.equal(december[0].event, "topic.resume");
		assert.equal(december[0].at, new Date(2026, 11, 1, 12).getTime());
	} finally {
		tmp.cleanup();
	}
});

test("an invalid event name or measure throws", () => {
	const tmp = makeTmpHome("org-telemetry-");
	try {
		const telemetry = createTelemetry({ home: tmp.home, now: () => at(1) });
		assert.throws(
			() => telemetry.record({ event: "Work.ReadBack" }),
			(error) => error instanceof Error && error.code === "bad_event",
		);
		assert.throws(
			() => telemetry.record({ event: "workread" }),
			(error) => error instanceof Error && error.code === "bad_event",
		);
		assert.throws(
			() => telemetry.record({ event: "work.read_back", measures: { utterances: "two" } }),
			(error) => error instanceof Error && error.code === "bad_measures",
		);
		assert.deepEqual(telemetry.read(0, at(2)), []);
	} finally {
		tmp.cleanup();
	}
});

test("metrics over twelve events match the hand-computed values", () => {
	const events = [
		{ event: "intake.confirmed", org: "acme" },
		{ event: "intake.revised", org: "acme" },
		{ event: "intake.confirmed", org: "acme" },
		{ event: "intake.revised", org: "acme" },
		{ event: "proposal.answered", org: "acme", reason: "accept", measures: { waitedMs: 1000 } },
		{ event: "proposal.answered", org: "acme", reason: "rework", measures: { waitedMs: 3000 } },
		{ event: "proposal.answered", org: "acme", reason: "accept", measures: { waitedMs: 2000 } },
		{ event: "topic.park", org: "acme" },
		{ event: "topic.resume", org: "acme" },
		{ event: "live.resumed", at: 9, measures: { utterances: 6 } },
		{ event: "budget.level", org: "acme", at: 10, to: "warn", measures: { ratio: 0.5 } },
		{ event: "budget.level", org: "acme", at: 11, to: "stop", measures: { ratio: 0.8 } },
	];
	assert.equal(events.length, 12);
	assert.deepEqual(metrics(events), {
		resume_utterances_median: 6,
		correction_ratio: 0.5,
		change_request_ratio: 1 / 3,
		parked_recall_rate: 1,
		proposal_acceptance_rate: 2 / 3,
		blocked_on_owner_ms: 6000,
		budget_burn: { acme: 0.8 },
	});
});

test("metrics over the median of two utterances and no answers", () => {
	const events = [
		{ event: "live.resumed", measures: { utterances: 9 } },
		{ event: "live.resumed", measures: { utterances: 5 } },
	];
	assert.equal(metrics(events).resume_utterances_median, 7);
	assert.equal(metrics(events).correction_ratio, null);
});

test("every metric has a direction and every direction names a metric", () => {
	assert.deepEqual(Object.keys(METRIC_BETTER).sort(), Object.keys(metrics([])).sort());
	for (const direction of Object.values(METRIC_BETTER)) assert.ok(direction === "up" || direction === "down");
});

test("metrics over an empty list are null for every ratio", () => {
	assert.deepEqual(metrics([]), {
		resume_utterances_median: null,
		correction_ratio: null,
		change_request_ratio: null,
		parked_recall_rate: null,
		proposal_acceptance_rate: null,
		blocked_on_owner_ms: 0,
		budget_burn: {},
	});
});
