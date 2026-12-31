import test from "node:test";
import assert from "node:assert/strict";
import {
	classify,
	DEFAULT_POLICY,
	INVARIANT_KEYS,
	loadPolicy,
	migratePolicy,
	needsTap,
	policyChangeEffect,
	policyFor,
	tappedChanges,
	tzOffsetMin,
	hasNegation,
	validatePolicy,
	validatePolicyChange,
} from "../src/org/policy.mjs";

const KINDS = ["plain", "budget_change", "spend", "public"];
const REVERSIBLE = ["yes", "no", "unknown"];
const FLAGS = [true, false];

test("classify and needsTap over every kind, reversible and flag combination", () => {
	for (const kind of KINDS) {
		for (const reversible of REVERSIBLE) {
			for (const withinGoal of FLAGS) {
				for (const withinBudget of FLAGS) {
					const effect = { kind, reversible, withinGoal, withinBudget };
					const expectedClass = kind === "plain" && reversible === "yes" && withinGoal && withinBudget ? "auto" : "owner";
					assert.equal(classify(effect, DEFAULT_POLICY), expectedClass, `classify ${JSON.stringify(effect)}`);
					const expectedTap = kind === "spend" || kind === "public" || reversible !== "yes";
					assert.equal(needsTap(effect, DEFAULT_POLICY), expectedTap, `needsTap ${JSON.stringify(effect)}`);
				}
			}
		}
	}
});

test("budget_change is the owner's but not a tap", () => {
	const effect = { kind: "budget_change", reversible: "yes", withinGoal: true, withinBudget: true };
	assert.equal(classify(effect, DEFAULT_POLICY), "owner");
	assert.equal(needsTap(effect, DEFAULT_POLICY), false);
});

test("loadPolicy fills missing keys from the defaults", () => {
	assert.deepEqual(DEFAULT_POLICY.followup, { rewrite: true, autoProceed: true });
	assert.deepEqual(loadPolicy({}), DEFAULT_POLICY);
	assert.deepEqual(loadPolicy(() => ({})), DEFAULT_POLICY);
	const partial = loadPolicy(() => ({ nudge: { minGapMin: 60 }, voice: { allowed: [] } }));
	assert.equal(partial.nudge.minGapMin, 60);
	assert.equal(partial.nudge.maxPerDay, DEFAULT_POLICY.nudge.maxPerDay);
	assert.deepEqual(partial.nudge.quiet, DEFAULT_POLICY.nudge.quiet);
	assert.deepEqual(partial.voice.allowed, []);
	assert.equal(partial.voice.maxChars, DEFAULT_POLICY.voice.maxChars);
	assert.equal(partial.improve.models.decide.length, 3);
});

test("loadPolicy returns a fresh copy", () => {
	const loaded = loadPolicy({});
	loaded.voice.allowed.push("text");
	assert.deepEqual(DEFAULT_POLICY.voice.allowed, ["webspeech", "openai-live", "gemini-live"]);
});

test("DEFAULT_POLICY holds the fixed decision and model values", () => {
	assert.equal(DEFAULT_POLICY.v, 2);
	assert.equal(DEFAULT_POLICY.tz, "+09:00");
	assert.equal(DEFAULT_POLICY.confidential, false);
	assert.deepEqual(DEFAULT_POLICY.decision.owner, ["spend", "irreversible", "public", "hire", "retire", "merge", "goal_change", "budget_change"]);
	assert.deepEqual(DEFAULT_POLICY.decision.tap, ["spend", "irreversible", "public"]);
	assert.deepEqual(DEFAULT_POLICY.voice.allowed, ["webspeech", "openai-live", "gemini-live"]);
	assert.deepEqual(DEFAULT_POLICY.improve.models.gather, ["anthropic-subscription/claude-sonnet-5", "chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-haiku-4-5"]);
	assert.deepEqual(DEFAULT_POLICY.improve.models.decide, ["anthropic-subscription/claude-fable-5-2", "chatgpt-subscription/gpt-6.2-astra", "anthropic-subscription/claude-opus-5-5"]);
	assert.equal(DEFAULT_POLICY.budget.usdPerMTok, 2);
	assert.deepEqual(DEFAULT_POLICY.budget.seeds, { org: 100, head: 15, role: 25, chief: 30, consultant: 30 });
	assert.equal(DEFAULT_POLICY.model.maxCallsPerHour, 120);
});

test("policyFor marks a confidential home and allows no voice vendor", () => {
	const open = policyFor({});
	assert.deepEqual(open, DEFAULT_POLICY);
	const closed = policyFor({ confidential: true });
	assert.equal(closed.confidential, true);
	assert.deepEqual(closed.voice.allowed, []);
	assert.deepEqual(closed.decision, DEFAULT_POLICY.decision);
	assert.equal(DEFAULT_POLICY.confidential, false);
});

test("policy changes name their effect and the confidential key is fixed", () => {
	const policy = loadPolicy({});
	const publicEffect = policyChangeEffect(policy, "voice.allowed");
	assert.equal(publicEffect.kind, "public");
	assert.equal(needsTap(publicEffect, policy), true);
	assert.equal(needsTap(policyChangeEffect(policy, "export.titles"), policy), true);
	// The lists that set what needs a tap and who decides are tapped too, so voice cannot lower that floor.
	assert.equal(needsTap(policyChangeEffect(policy, "decision.tap"), policy), true);
	assert.equal(needsTap(policyChangeEffect(policy, "decision.owner"), policy), true);
	// Also under a tap list the owner has narrowed: the protected keys keep their tap.
	const narrowed = loadPolicy({ decision: { ...policy.decision, tap: ["spend", "irreversible"] } });
	for (const key of ["voice.allowed", "export.titles", "decision.tap", "decision.owner"]) assert.equal(needsTap(policyChangeEffect(narrowed, key), narrowed), true, key);
	assert.equal(needsTap(policyChangeEffect(narrowed, "nudge.minGapMin"), narrowed), false);
	assert.deepEqual(tappedChanges(policy, loadPolicy({ decision: { ...policy.decision, tap: [] } })), ["decision.tap"]);
	const plainEffect = policyChangeEffect(policy, "nudge.minGapMin");
	assert.equal(plainEffect.kind, "plain");
	assert.equal(needsTap(plainEffect, policy), false);
	assert.equal(needsTap(policyChangeEffect(policy, "voice.maxChars"), policy), false);

	assert.deepEqual(validatePolicyChange(policy, "nudge.minGapMin"), []);
	assert.deepEqual(validatePolicyChange(policy, "voice.allowed"), []);
	const refused = validatePolicyChange(policy, "confidential");
	assert.equal(refused.length, 1);
	assert.equal(refused[0].code, "fixed");
	assert.equal(refused[0].path, "confidential");
});

test("validatePolicy refuses a nudge gap below five minutes", () => {
	assert.deepEqual(validatePolicy(DEFAULT_POLICY), []);
	const tight = loadPolicy({ nudge: { minGapMin: 4 } });
	const errors = validatePolicy(tight);
	assert.equal(errors.length, 1);
	assert.equal(errors[0].path, "nudge.minGapMin");
	assert.deepEqual(validatePolicy(loadPolicy({ nudge: { minGapMin: 5 } })), []);
});

test("budget seeds are filled in and must be positive numbers", () => {
	const loaded = loadPolicy({ budget: { usdPerMTok: 3 } });
	assert.equal(loaded.budget.usdPerMTok, 3);
	assert.deepEqual(loaded.budget.seeds, { org: 100, head: 15, role: 25, chief: 30, consultant: 30 });
	assert.deepEqual(loadPolicy({}), DEFAULT_POLICY);
	assert.deepEqual(validatePolicy(DEFAULT_POLICY), []);
	for (const bad of [0, -1, "10", null]) {
		const errors = validatePolicy(loadPolicy({ budget: { seeds: { head: bad } } }));
		assert.equal(errors.length, 1, `seed ${JSON.stringify(bad)}`);
		assert.equal(errors[0].code, "bad_seed");
		assert.equal(errors[0].path, "budget.seeds.head");
	}
});

test("a stored four-seed policy gets the missing consultant seed without changing stored amounts", () => {
	const stored = { budget: { seeds: { org: 70, head: 12, role: 21, chief: 10 } } };
	assert.deepEqual(loadPolicy(stored).budget.seeds, { ...stored.budget.seeds, consultant: 30 });
});

test("INVARIANT_KEYS names what the improvement loop may never change", () => {
	assert.deepEqual(INVARIANT_KEYS, ["decision", "export", "confidential", "voice.allowed"]);
});

test("needsTap reads the tap list of the given policy", () => {
	const effect = { kind: "hire", reversible: "yes", withinGoal: true, withinBudget: true };
	assert.equal(needsTap(effect, DEFAULT_POLICY), false);
	const edited = loadPolicy({ decision: { tap: [...DEFAULT_POLICY.decision.tap, "hire"] } });
	assert.equal(needsTap(effect, edited), true);
});

test("classify reads the owner list of the given policy", () => {
	const effect = { kind: "hire", reversible: "yes", withinGoal: true, withinBudget: true };
	assert.equal(classify(effect, DEFAULT_POLICY), "owner");
	const edited = loadPolicy({ decision: { owner: DEFAULT_POLICY.decision.owner.filter((kind) => kind !== "hire") } });
	assert.equal(classify(effect, edited), "auto");
});

const ASSENT = [
	"네", "예", "응", "어", "그래", "그래요", "좋아", "좋아요", "좋습니다", "맞아", "맞아요", "맞습니다", "보내", "보내 줘", "보내 주세요",
	"확정", "확정해 줘", "그렇게 해", "그렇게 해 주세요", "yes", "yeah", "yep", "ok", "okay", "sure", "go ahead", "send it",
];

test("keyless cancel recognizes negation without treating a yes as a cancellation", () => {
	for (const text of ["아니", "하지 마", "no", "취소해 줘"]) assert.equal(hasNegation(text), true);
	for (const text of ["go ahead", "yes", "notebook", "응"]) assert.equal(hasNegation(text), false);
});

test("voice.brain default holds the conversation models and thinking off", () => {
	assert.deepEqual(DEFAULT_POLICY.voice.brain, {
		models: ["chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-sonnet-5", "anthropic-subscription/claude-haiku-4-5"],
		thinking: "off",
	});
});

test("loadPolicy keeps a stored voice.brain and fills the default when absent", () => {
	const kept = loadPolicy({ voice: { brain: { models: ["anthropic-subscription/claude-sonnet-5"], thinking: "low" } } });
	assert.deepEqual(kept.voice.brain, { models: ["anthropic-subscription/claude-sonnet-5"], thinking: "low" });
	const partial = loadPolicy({ voice: { brain: { thinking: "low" } } });
	assert.deepEqual(partial.voice.brain.models, DEFAULT_POLICY.voice.brain.models);
	assert.equal(partial.voice.brain.thinking, "low");
	const absent = loadPolicy({ voice: { allowed: [] } });
	assert.deepEqual(absent.voice.brain, DEFAULT_POLICY.voice.brain);
});

test("validatePolicy checks voice.brain models and thinking", () => {
	assert.deepEqual(validatePolicy(loadPolicy({ voice: { brain: { models: ["a/b", "c/d"], thinking: "off" } } })), []);
	assert.deepEqual(validatePolicy(loadPolicy({ voice: { brain: { thinking: "low" } } })), []);
	for (const thinking of ["off", "minimal", "low", "medium", "high"]) {
		assert.deepEqual(validatePolicy(loadPolicy({ voice: { brain: { thinking } } })), [], thinking);
	}
	for (const models of [[], "a/b", 7, ["a/b", ""], [""], [1]]) {
		const errors = validatePolicy(loadPolicy({ voice: { brain: { models } } }));
		assert.equal(errors.length, 1, JSON.stringify(models));
		assert.equal(errors[0].code, "bad_models");
		assert.equal(errors[0].path, "voice.brain.models");
	}
	const bad = validatePolicy(loadPolicy({ voice: { brain: { thinking: "banana" } } }));
	assert.equal(bad.length, 1);
	assert.equal(bad[0].path, "voice.brain.thinking");
});

test("voice.brain keys need no tap", () => {
	const policy = loadPolicy({});
	for (const key of ["voice.brain.models", "voice.brain.thinking"]) {
		assert.equal(policyChangeEffect(policy, key).kind, "plain", key);
		assert.equal(needsTap(policyChangeEffect(policy, key), policy), false, key);
	}
	const changed = loadPolicy({ voice: { brain: { models: ["a/b"], thinking: "low" } } });
	assert.deepEqual(tappedChanges(policy, changed), []);
});

test("tzOffsetMin reads a signed offset and refuses anything else", () => {
	assert.equal(tzOffsetMin("+09:00"), 540);
	assert.equal(tzOffsetMin("-05:30"), -330);
	assert.equal(tzOffsetMin("+00:00"), 0);
	for (const bad of ["09:00", "+9:00", "+0900", "+09:60", "Z", "Asia/Seoul", "", " +09:00", undefined, null, 540, ["+09:00"]]) {
		assert.throws(() => tzOffsetMin(bad), { name: "OrgError", code: "bad_tz" }, String(bad));
	}
});

test("the default policy follows the routine", () => {
	assert.equal(DEFAULT_POLICY.nudge.quiet, "auto");
});

test("the default policy sets 90 owner minutes with 30-minute slots", () => {
	assert.deepEqual(DEFAULT_POLICY.owner, { minutesPerDay: 90, slotMinutes: 30 });
});

test("migratePolicy moves a version 1 policy to version 2 once: only the window version 1 stored as its default becomes auto", () => {
	const v1 = (quiet) => ({ v: 1, tz: "+09:00", nudge: { minGapMin: 45, quiet } });
	const window = { from: "23:00", to: "08:00" };
	const input = v1(window);
	assert.deepEqual(migratePolicy(input), { v: 2, tz: "+09:00", nudge: { minGapMin: 45, quiet: "auto" } });
	assert.deepEqual(input, v1(window));
	assert.deepEqual(migratePolicy(v1({ from: "22:00", to: "07:00" })), { v: 2, tz: "+09:00", nudge: { minGapMin: 45, quiet: { from: "22:00", to: "07:00" } } });
	assert.deepEqual(migratePolicy(v1(null)), { v: 2, tz: "+09:00", nudge: { minGapMin: 45, quiet: null } });
	// A window chosen in version 2 stays, and a new policy is not version 1.
	const chosen = { v: 2, nudge: { quiet: window } };
	assert.equal(migratePolicy(chosen), chosen);
	const fresh = loadPolicy({});
	assert.equal(migratePolicy(fresh), fresh);
	for (const other of [null, "x", { nudge: { quiet: window } }]) assert.equal(migratePolicy(other), other);
});

test("old policies gain owner defaults without losing a stored fixed window", () => {
	const quiet = { from: "21:30", to: "06:15" };
	const loaded = loadPolicy({ nudge: { quiet } });
	assert.deepEqual(loaded.owner, { minutesPerDay: 90, slotMinutes: 30 });
	assert.deepEqual(loaded.nudge.quiet, quiet);
	assert.deepEqual(validatePolicy(loaded), []);
});

test("validatePolicy only accepts auto, null or a window with two HH:MM strings", () => {
	for (const quiet of ["night", false, { from: "24:00", to: "08:00" }, { from: ["23:00"], to: "08:00" }]) {
		assert.deepEqual(validatePolicy(loadPolicy({ nudge: { quiet } })), [{ code: "bad_quiet", path: "nudge.quiet" }]);
	}
	assert.deepEqual(validatePolicy(loadPolicy({ nudge: { quiet: null } })), []);
});

test("validatePolicy requires an owner slot between 5 and 120 minutes that divides a day", () => {
	for (const slotMinutes of [7, 4, 121, 7.5, "30"]) {
		assert.deepEqual(validatePolicy(loadPolicy({ owner: { slotMinutes } })), [{ code: "bad_owner_time", path: "owner.slotMinutes" }]);
	}
	for (const slotMinutes of [5, 120]) assert.deepEqual(validatePolicy(loadPolicy({ owner: { slotMinutes } })), []);
});

test("validatePolicy requires an integer owner time limit from zero to 1440 minutes", () => {
	for (const minutesPerDay of [-1, 1441, 1.5, "90"]) {
		assert.deepEqual(validatePolicy(loadPolicy({ owner: { minutesPerDay } })), [{ code: "bad_owner_time", path: "owner.minutesPerDay" }]);
	}
	for (const minutesPerDay of [0, 1440]) assert.deepEqual(validatePolicy(loadPolicy({ owner: { minutesPerDay } })), []);
});
