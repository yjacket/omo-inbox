import assert from "node:assert/strict";
import { test } from "node:test";
import { ALLOWED_TARGETS, applyCycle, isDue, planCycle, prepareCycle, rollback, validateChange } from "../src/org/improve.mjs";
import { loadPolicy } from "../src/org/policy.mjs";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1);
const METRICS = { correction_ratio: 0.5, change_request_ratio: 0.2, proposal_acceptance_rate: 0.6, budget_burn: { dev: 0.4 } };

const events = (count, at) => Array.from({ length: count }, () => ({ at, event: "work.confirm", org: "dev" }));
const answerFor = (change = {}) => ({ target: "policy.nudge.minGapMin", change: 60, metric: "correction_ratio", expect: "down", guardrails: ["change_request_ratio"], rationale: "r", ...change });

function world(answers = []) {
	const files = new Map([
		["policy.json", loadPolicy({})],
		["voice.md", "voice\n"],
		["AGENTS.md", "all\n"],
		["dev/AGENTS.md", "dev\n"],
	]);
	const writes = [];
	const commits = [];
	const calls = [];
	return {
		files,
		writes,
		commits,
		calls,
		policy: loadPolicy({}),
		read: (file, fallback) => (files.has(file) ? structuredClone(files.get(file)) : fallback),
		write: (file, value) => {
			writes.push(file);
			files.set(file, structuredClone(value));
		},
		git: {
			commit: async (message, paths) => {
				commits.push(paths);
				return { ok: true, sha: `sha${commits.length}` };
			},
		},
		model: {
			complete: async (request) => {
				calls.push(request);
				if (request.purpose === "gather") return { ok: true, text: "observations" };
				const answer = answers.shift();
				return { ok: true, text: typeof answer === "string" ? answer : JSON.stringify(answer) };
			},
		},
	};
}

async function run(w, { state, metrics = METRICS, now = T0, records = events(20, now - 1) }) {
	const { model, read, write, git } = w;
	const policy = read("policy.json");
	const plan = prepareCycle({ state, metrics, records, model, policy, read, now });
	if (plan.result === "hold") return plan;
	return applyCycle(await plan.think(), { state, policy: read("policy.json"), read, write, git });
}

const gap = (w) => w.files.get("policy.json").nudge.minGapMin;

test("isDue: daily after 24 hours, weekly after 7 days, at once when never run", () => {
	assert.equal(isDue({}, T0), true);
	assert.equal(isDue({ cadence: "daily", lastRunAt: T0 }, T0 + DAY - 1), false);
	assert.equal(isDue({ cadence: "daily", lastRunAt: T0 }, T0 + DAY), true);
	assert.equal(isDue({ cadence: "weekly", lastRunAt: T0 }, T0 + 7 * DAY - 1), false);
	assert.equal(isDue({ cadence: "weekly", lastRunAt: T0 }, T0 + 7 * DAY), true);
});

test("planCycle: cycle 4 explores, its neighbours do not", () => {
	const policy = loadPolicy({});
	const plan = (cycle) => planCycle({ state: { cycle }, metrics: METRICS, policy });
	assert.deepEqual(plan(3), { cycleId: 4, explore: true });
	assert.deepEqual(plan(2), { cycleId: 3, explore: false });
	assert.deepEqual(plan(4), { cycleId: 5, explore: false });
});

test("validateChange: only listed targets, never an invariant, only a usable value", () => {
	const policy = loadPolicy({});
	const codes = (target, change) => validateChange({ target, change }, policy).map((error) => error.code);
	assert.deepEqual(ALLOWED_TARGETS, ["policy.nudge.*", "policy.voice.*", "policy.audit.*", "voice.md", "AGENTS.md", "<org>/AGENTS.md"]);
	for (const [target, change] of [["policy.nudge.maxPerDay", 4], ["policy.voice.rate", 1.2], ["policy.audit.staleHours", 48], ["voice.md", "x"], ["AGENTS.md", "x"], ["dev/AGENTS.md", "x"]]) {
		assert.deepEqual(codes(target, change), [], target);
	}
	for (const target of ["policy.decision", "policy.decision.tap", "policy.export.titles", "policy.confidential", "policy.voice.allowed", "policy.voice.allowed.0"]) {
		assert.deepEqual(codes(target, 1), ["invariant"], target);
	}
	for (const target of ["policy.budget.usdPerMTok", "policy.improve.minEvents", "registry.json", "dev/coder/AGENTS.md", "../AGENTS.md", "dev/goals.json"]) {
		assert.deepEqual(codes(target, 1), ["target_not_allowed"], target);
	}
	assert.deepEqual(codes("policy.nudge.unknown", 1), ["bad_value"]);
	assert.deepEqual(codes("policy.nudge.maxPerDay", "4"), ["bad_value"]);
	assert.deepEqual(codes("voice.md", ""), ["bad_value"]);
	assert.deepEqual(codes("policy.nudge.minGapMin", 1), ["min_gap"]);
});

test("the improvement loop can change the start of a stored fixed window", () => {
	const policy = loadPolicy({ nudge: { quiet: { from: "23:00", to: "08:00" } } });
	assert.deepEqual(validateChange({ target: "policy.nudge.quiet.from", change: "22:00" }, policy), []);
});

test("the improvement loop cannot set a fixed start while quiet is auto", () => {
	const policy = loadPolicy({ nudge: { quiet: "auto" } });
	assert.deepEqual(validateChange({ target: "policy.nudge.quiet.from", change: "22:00" }, policy).map(({ code }) => code), ["bad_value"]);
});

test("the improvement loop cannot replace auto with another string", () => {
	const policy = loadPolicy({ nudge: { quiet: "auto" } });
	assert.deepEqual(validateChange({ target: "policy.nudge.quiet", change: "off" }, policy).map(({ code }) => code), ["bad_quiet"]);
});

test("a change is applied, committed alone and stored with its baseline", async () => {
	const w = world([answerFor({ guardrails: ["change_request_ratio", "budget_burn.dev"] })]);
	const outcome = await run(w, {});
	assert.equal(outcome.result, "changed");
	assert.equal(gap(w), 60);
	assert.deepEqual(w.commits, [["policy.json"]]);
	assert.deepEqual(w.files.get("improve/cycles/1.json"), {
		target: "policy.nudge.minGapMin",
		before: 45,
		after: 60,
		commit: "sha1",
		metric: "correction_ratio",
		expect: "down",
		guardrails: ["change_request_ratio", "budget_burn.dev"],
		baseline: { correction_ratio: 0.5, change_request_ratio: 0.2, "budget_burn.dev": 0.4 },
	});
	assert.deepEqual(w.files.get("improve/state.json"), { v: 1, cycle: 1, cadence: "daily", stableRun: 0, active: 1, lastRunAt: T0 });
});

test("the gather call uses the cheap models, the decide call the top models at thinking max", async () => {
	const w = world([answerFor()]);
	await run(w, {});
	const [gather, decide] = w.calls;
	assert.deepEqual([gather.purpose, decide.purpose], ["gather", "decide"]);
	assert.deepEqual(gather.models, w.policy.improve.models.gather);
	assert.deepEqual(decide.models, w.policy.improve.models.decide);
	assert.equal(decide.thinking, "max");
	assert.equal(decide.timeoutMs, 600000);
	assert.equal(JSON.parse(gather.prompt).records.length, 20);
	assert.equal(JSON.parse(decide.prompt).current.files["dev/AGENTS.md"], "dev\n");
});

test("the fourth cycle asks the decide model to explore", async () => {
	const w = world([answerFor()]);
	const outcome = await run(w, { state: { cycle: 3 } });
	assert.equal(outcome.cycleId, 4);
	assert.equal(JSON.parse(w.calls[1].prompt).explore, true);
});

test("three kept cycles switch the cadence to weekly", async () => {
	const w = world([
		answerFor(),
		answerFor({ target: "voice.md", change: "shorter\n" }),
		answerFor({ target: "AGENTS.md", change: "clearer\n" }),
		answerFor({ target: "dev/AGENTS.md", change: "dev two\n" }),
	]);
	let state;
	const seen = [];
	for (let n = 0; n < 4; n += 1) {
		const outcome = await run(w, { state, now: T0 + n * DAY, metrics: { ...METRICS, correction_ratio: 0.5 - n * 0.1 } });
		state = outcome.state;
		seen.push([outcome.evaluation?.result ?? null, state.stableRun, state.cadence]);
	}
	assert.deepEqual(seen, [[null, 0, "daily"], ["kept", 1, "daily"], ["kept", 2, "daily"], ["kept", 3, "weekly"]]);
	assert.equal(gap(w), 60);
});

for (const [name, guardrail, worse] of [
	["a rising lower-is-better guardrail", "change_request_ratio", 0.3],
	["a falling higher-is-better guardrail", "proposal_acceptance_rate", 0.5],
]) {
	test(`${name} restores that one target, commits that one path and resets stableRun`, async () => {
		const w = world([answerFor({ guardrails: [guardrail] }), "not json"]);
		const first = await run(w, {});
		const writtenBefore = w.writes.length;
		const outcome = await run(w, {
			state: { ...first.state, stableRun: 3, cadence: "weekly" },
			now: T0 + 7 * DAY,
			metrics: { ...METRICS, correction_ratio: 0.3, [guardrail]: worse },
		});
		assert.equal(outcome.evaluation.result, "rolled_back");
		assert.equal(gap(w), 45);
		assert.deepEqual(w.commits.slice(1), [["policy.json"]]);
		assert.deepEqual(w.writes.slice(writtenBefore).filter((file) => !file.startsWith("improve/")), ["policy.json"]);
		assert.deepEqual([outcome.state.stableRun, outcome.state.cadence, outcome.state.active], [0, "daily", null]);
		assert.equal(JSON.parse(w.calls.at(-1).prompt).current.policy.nudge.minGapMin, 60);
	});
}

test("a policy key the stored file lacks is changed from the default the model was shown", async () => {
	const w = world([answerFor({ target: "policy.nudge.laterMin", change: 200 })]);
	// The file as an older version stored it; the kernel hands the cycle the policy with the defaults filled in.
	delete w.files.get("policy.json").nudge.laterMin;
	const policy = () => loadPolicy(w.read("policy.json"));
	const plan = prepareCycle({ state: undefined, metrics: METRICS, records: events(20, T0 - 1), model: w.model, policy: policy(), read: w.read, now: T0 });
	const out = await applyCycle(await plan.think(), { state: undefined, policy: policy(), read: w.read, write: w.write, git: w.git });
	assert.equal(out.result, "changed");
	assert.deepEqual([out.cycle.before, out.cycle.after, w.files.get("policy.json").nudge.laterMin], [180, 200, 200]);
});

test("a rollback makes a proposal about the same target stale", async () => {
	const w = world([answerFor(), answerFor({ change: 75 })]);
	const first = await run(w, {});
	const out = await run(w, { state: first.state, now: T0 + DAY });
	assert.equal(out.evaluation.result, "rolled_back");
	assert.equal(out.result, "no_change");
	assert.equal(gap(w), 45);
	assert.equal(w.commits.length, 2);
});

test("validation sees a legacy value restored by rollback, not the valid pre-rollback policy", async () => {
	const w = world([answerFor(), answerFor({ target: "policy.audit.staleHours", change: 72 })]);
	const first = await run(w, {});
	w.files.get("improve/cycles/1.json").before = 1;
	const out = await run(w, { state: first.state, now: T0 + DAY });
	assert.equal(out.evaluation.result, "rolled_back");
	assert.equal(gap(w), 1);
	assert.equal(out.result, "no_change");
	assert.equal(w.commits.length, 2);
});

for (const target of ["voice.md", "qa/AGENTS.md"]) {
	test(`a changed or unseen file is never overwritten: ${target}`, async () => {
		const w = world([answerFor({ target, change: "replace" })]);
		w.files.set(target, "original");
		const complete = w.model.complete;
		w.model.complete = (request) => {
			if (request.purpose === "decide") {
				assert.equal(JSON.parse(request.prompt).current.files[target], target === "voice.md" ? "original" : undefined);
				w.files.set(target, "owner edit");
			}
			return complete(request);
		};
		assert.equal((await run(w, {})).result, "no_change");
		assert.equal(w.files.get(target), "owner edit");
		assert.deepEqual(w.commits, []);
	});
}

test("a target metric that did not move as expected is rolled back", async () => {
	const w = world([answerFor(), "not json"]);
	const first = await run(w, {});
	const outcome = await run(w, { state: first.state, now: T0 + DAY });
	assert.equal(outcome.evaluation.result, "rolled_back");
	assert.equal(gap(w), 45);
});

test("a target edited since the cycle is left as it is with result diverged", async () => {
	const w = world([answerFor(), "not json"]);
	const first = await run(w, {});
	w.files.get("policy.json").nudge.minGapMin = 90;
	const writtenBefore = w.writes.length;
	assert.deepEqual(await rollback(first.cycle, w), { result: "diverged" });
	assert.equal(w.writes.length, writtenBefore);
	const outcome = await run(w, { state: { ...first.state, stableRun: 2 }, now: T0 + DAY });
	assert.equal(outcome.evaluation.result, "diverged");
	assert.equal(outcome.state.stableRun, 0);
	assert.equal(gap(w), 90);
	assert.equal(w.commits.length, 1);
});

for (const target of ["policy.decision", "policy.voice.allowed"]) {
	test(`a decide answer targeting ${target} yields no_change`, async () => {
		const w = world([answerFor({ target, change: [] })]);
		const policyBefore = structuredClone(w.files.get("policy.json"));
		const outcome = await run(w, {});
		assert.equal(outcome.result, "no_change");
		assert.deepEqual(w.files.get("policy.json"), policyBefore);
		assert.equal(w.commits.length, 0);
		assert.deepEqual(w.writes, ["improve/state.json"]);
	});
}

test("unusable model output yields no_change", async () => {
	for (const answer of [
		"I would raise the gap",
		"null",
		answerFor({ expect: "sideways" }),
		answerFor({ guardrails: "none" }),
		answerFor({ metric: "parked_recall_rate" }),
		answerFor({ change: 45 }),
		answerFor({ target: "qa/AGENTS.md", change: "new\n" }),
	]) {
		const w = world([answer]);
		const outcome = await run(w, {});
		assert.equal(outcome.result, "no_change", JSON.stringify(answer));
		assert.equal(w.commits.length, 0);
		assert.equal(outcome.state.active, null);
		assert.equal(outcome.state.cycle, 1);
	}
});

test("an unavailable model yields no_change", async () => {
	const w = world();
	w.model = { complete: async () => ({ ok: false, code: "unavailable" }) };
	assert.equal((await run(w, {})).result, "no_change");
	assert.equal(w.commits.length, 0);
});

test("fewer than 20 new telemetry events yields hold, with no model call and no write", async () => {
	const w = world([answerFor()]);
	const state = { v: 1, cycle: 1, cadence: "daily", stableRun: 0, active: 1, lastRunAt: T0 };
	const records = [...events(30, T0 - 1), ...events(19, T0 + 1), { at: T0 + 1, type: "progress", workId: "w-1" }];
	const outcome = await run(w, { state, records, now: T0 + DAY });
	assert.equal(outcome.result, "hold");
	assert.deepEqual(outcome.state, state);
	assert.equal(w.calls.length, 0);
	assert.equal(w.writes.length, 0);
});

test("a failed commit takes the change back and reports the git code", async () => {
	const w = world([answerFor()]);
	w.git = { commit: async () => ({ ok: false, code: "git_failed" }) };
	await assert.rejects(run(w, {}), { code: "git_failed" });
	assert.equal(gap(w), 45);
	assert.equal(w.files.has("improve/cycles/1.json"), false);
});
