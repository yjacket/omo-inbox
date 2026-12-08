import test from "node:test";
import assert from "node:assert/strict";
import {
	classify,
	DEFAULT_POLICY,
	hasNumber,
	INVARIANT_KEYS,
	loadPolicy,
	needsTap,
	policyChangeEffect,
	policyFor,
	tappedChanges,
	tzOffsetMin,
	utteranceVerdict,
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
	assert.equal(DEFAULT_POLICY.v, 1);
	assert.equal(DEFAULT_POLICY.tz, "+09:00");
	assert.equal(DEFAULT_POLICY.confidential, false);
	assert.deepEqual(DEFAULT_POLICY.decision.owner, ["spend", "irreversible", "public", "hire", "retire", "merge", "goal_change", "budget_change"]);
	assert.deepEqual(DEFAULT_POLICY.decision.tap, ["spend", "irreversible", "public"]);
	assert.deepEqual(DEFAULT_POLICY.voice.allowed, ["webspeech", "openai-live", "gemini-live"]);
	assert.deepEqual(DEFAULT_POLICY.improve.models.gather, ["anthropic-subscription/claude-sonnet-5", "chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-haiku-4-5"]);
	assert.deepEqual(DEFAULT_POLICY.improve.models.decide, ["anthropic-subscription/claude-fable-5-2", "chatgpt-subscription/gpt-6.2-astra", "anthropic-subscription/claude-opus-5-5"]);
	assert.equal(DEFAULT_POLICY.budget.usdPerMTok, 2);
	assert.deepEqual(DEFAULT_POLICY.budget.seeds, { org: 100, head: 15, role: 25, chief: 10 });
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
	assert.deepEqual(loaded.budget.seeds, { org: 100, head: 15, role: 25, chief: 10 });
	assert.deepEqual(loadPolicy({}), DEFAULT_POLICY);
	assert.deepEqual(validatePolicy(DEFAULT_POLICY), []);
	for (const bad of [0, -1, "10", null]) {
		const errors = validatePolicy(loadPolicy({ budget: { seeds: { head: bad } } }));
		assert.equal(errors.length, 1, `seed ${JSON.stringify(bad)}`);
		assert.equal(errors[0].code, "bad_seed");
		assert.equal(errors[0].path, "budget.seeds.head");
	}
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

test("utteranceVerdict returns null for a whole utterance of assent phrases", () => {
	const spoken = [...ASSENT, "네 네", "보내줘", "그렇게해주세요", "확정해줘", "  OK  ", "Go ahead!", "네.", "응, 보내", "그래, 보내 줘", "응 그래 맞아 좋아", "응 그래 … 맞아 좋아"];
	for (const utterance of spoken) assert.equal(utteranceVerdict(utterance), null, utterance);
});

test("utteranceVerdict refuses a yes with any other word in it", () => {
	for (const utterance of ["네 보내지 마세요", "네 백만 원으로", "네 근데 내일로", "ok but tomorrow", "yes please later"]) {
		assert.equal(utteranceVerdict(utterance), "not_affirmed", utterance);
	}
	assert.equal(utteranceVerdict("응 아니 잠깐"), "negated");
});

test("utteranceVerdict returns negated for a negation marker", () => {
	for (const utterance of ["아니", "no", "하지 마", "말고, 다시", "Don't"]) {
		assert.equal(utteranceVerdict(utterance), "negated", utterance);
	}
});

test("utteranceVerdict returns not_affirmed for each reason", () => {
	const cases = {
		empty: ["", "   ", undefined, null],
		question: ["네?", "좋아 보낼까", "yes?", "어？", "네？"],
		fiveWords: ["응 그래 맞아 좋아 좋아", "yes—go ahead, send it."],
		symbol: ["Go ahead, send it ❓", "그래, 그렇게 해 주세요 🛑", "네 :("],
		noMarker: ["알겠습니다"],
		digit: ["네, 50으로 해"],
		numberWord: ["응 다섯 명", "yes Five"],
		otherWord: ["응 그래 맞아 좋아 좋아 내일"],
	};
	for (const [reason, utterances] of Object.entries(cases)) {
		for (const utterance of utterances) assert.equal(utteranceVerdict(utterance), "not_affirmed", `${reason}: ${utterance}`);
	}
});

test("utteranceVerdict prefers negated when both apply", () => {
	for (const utterance of ["아니야?", "no, 50", "아니 그건 그렇게 하면 곤란해"]) {
		assert.equal(utteranceVerdict(utterance), "negated", utterance);
	}
});

test("hasNumber is true for a digit or a number word", () => {
	for (const text of ["5", "응 5시로", "응 다섯 명", "두 개", "yes Five", "ten"]) assert.equal(hasNumber(text), true, text);
	for (const text of ["", "네", "ok", "someone", "다섯시"]) assert.equal(hasNumber(text), false, text);
});

test("tzOffsetMin reads a signed offset and refuses anything else", () => {
	assert.equal(tzOffsetMin("+09:00"), 540);
	assert.equal(tzOffsetMin("-05:30"), -330);
	assert.equal(tzOffsetMin("+00:00"), 0);
	for (const bad of ["09:00", "+9:00", "+0900", "+09:60", "Z", "Asia/Seoul", "", " +09:00", undefined, null, 540, ["+09:00"]]) {
		assert.throws(() => tzOffsetMin(bad), { name: "OrgError", code: "bad_tz" }, String(bad));
	}
});
