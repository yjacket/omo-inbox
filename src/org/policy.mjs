/**
 * Decision policy and tunable defaults (plan todo 11). Pure: the caller
 * supplies the policy reader; nothing here touches the file system or a clock.
 */

import { OrgError } from "./store.mjs";

// The quiet window used while the routine is unknown. Version 1 stored it in every home as the default.
export const FIXED_QUIET = Object.freeze({ from: "23:00", to: "08:00" });

export const DEFAULT_POLICY = {
	v: 2,
	tz: "+09:00",
	confidential: false,
	decision: {
		owner: ["spend", "irreversible", "public", "hire", "retire", "merge", "goal_change", "budget_change"],
		tap: ["spend", "irreversible", "public"],
	},
	nudge: {
		minGapMin: 45,
		maxPerDay: 6,
		vetoMin: 60,
		laterMin: 180,
		parkedDays: 2,
		quiet: "auto",
	},
	followup: { rewrite: true, autoProceed: true },
	voice: {
		maxSentences: 2,
		maxQuestions: 1,
		maxChars: 280,
		rate: 1,
		idleEndMin: 5,
		maxMinutesPerDay: 120,
		allowed: ["webspeech", "openai-live", "gemini-live"],
		brain: {
			models: ["chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-sonnet-5", "anthropic-subscription/claude-haiku-4-5"],
			thinking: "off",
		},
	},
	audit: { sweepMin: 15, ackTimeoutMin: 10, staleHours: 24, reworkRounds: 3 },
	dispatch: { maxRunning: 3 },
	improve: {
		stableAfter: 3,
		exploreEvery: 4,
		minEvents: 20,
		models: {
			gather: ["anthropic-subscription/claude-sonnet-5", "chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-haiku-4-5"],
			decide: ["anthropic-subscription/claude-fable-5-2", "chatgpt-subscription/gpt-6.2-astra", "anthropic-subscription/claude-opus-5-5"],
		},
	},
	export: { titles: false, pullMin: 30 },
	budget: { usdPerMTok: 2, overallUsd: null, seeds: { org: 100, head: 15, role: 25, chief: 30, consultant: 30 } },
	owner: { minutesPerDay: 90, slotMinutes: 30 },
	model: { maxCallsPerHour: 120 },
};

export const INVARIANT_KEYS = ["decision", "export", "confidential", "voice.allowed"];

// Leaves whose change is a public effect, and the lists that set what needs a tap or an owner, so that floor
// cannot be lowered by voice: only a write of the leaf itself, with a tap, changes them.
const TAPPED_KEYS = ["voice.allowed", "export.titles", "decision.tap", "decision.owner"];
const NEGATIVE = /(?<![\p{L}\p{M}\p{N}_])(?:안|말고|아니(?:요)?|취소(?:해|하세요|해줘)?|하지\s+마(?:요|세요)?|no|don['’]t)(?![\p{L}\p{M}\p{N}_])/iu;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function merge(defaults, value) {
	const out = structuredClone(defaults);
	if (!isPlain(value)) return out;
	for (const key of Object.keys(value)) {
		const next = value[key];
		if (next === undefined) continue;
		if (isPlain(out[key]) && isPlain(next)) out[key] = merge(out[key], next);
		else out[key] = structuredClone(next);
	}
	return out;
}

export function loadPolicy(read) {
	const value = typeof read === "function" ? read() : read;
	return merge(DEFAULT_POLICY, value);
}

/**
 * A stored policy of an older version brought to this one; the same object when there is nothing to do.
 * Version 1 stored the fixed quiet window as its default, so that exact window becomes "auto". A window the owner
 * chose, and any window stored at version 2, stays.
 */
export function migratePolicy(stored) {
	if (!isPlain(stored) || stored.v !== 1) return stored;
	const next = structuredClone(stored);
	next.v = 2;
	const quiet = next.nudge?.quiet;
	if (isPlain(quiet) && quiet.from === FIXED_QUIET.from && quiet.to === FIXED_QUIET.to) next.nudge.quiet = "auto";
	return next;
}

export function validatePolicy(policy) {
	const errors = [];
	const gap = policy?.nudge?.minGapMin;
	if (!Number.isFinite(gap) || gap < 5) errors.push({ code: "min_gap", path: "nudge.minGapMin" });
	const quiet = policy?.nudge?.quiet;
	if (quiet !== "auto" && quiet !== null &&
		!(isPlain(quiet) && [quiet.from, quiet.to].every((time) => typeof time === "string" && HHMM.test(time)))) {
		errors.push({ code: "bad_quiet", path: "nudge.quiet" });
	}
	const { minutesPerDay, slotMinutes } = policy?.owner ?? {};
	if (!Number.isInteger(minutesPerDay) || minutesPerDay < 0 || minutesPerDay > 1440) {
		errors.push({ code: "bad_owner_time", path: "owner.minutesPerDay" });
	}
	if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 120 || 1440 % slotMinutes !== 0) {
		errors.push({ code: "bad_owner_time", path: "owner.slotMinutes" });
	}
	const models = policy?.improve?.models;
	for (const key of ["gather", "decide"]) {
		const list = models?.[key];
		if (!Array.isArray(list) || list.some((id) => typeof id !== "string" || id.trim() === "" || id !== id.trim())) {
			errors.push({ code: "bad_models", path: `improve.models.${key}` });
		}
	}
	const brain = policy?.voice?.brain;
	const brainModels = brain?.models;
	if (!Array.isArray(brainModels) || brainModels.length === 0 || brainModels.some((id) => typeof id !== "string" || id.trim() === "" || id !== id.trim())) {
		errors.push({ code: "bad_models", path: "voice.brain.models" });
	}
	if (!["off", "minimal", "low", "medium", "high"].includes(brain?.thinking)) errors.push({ code: "bad_thinking", path: "voice.brain.thinking" });
	const seeds = policy?.budget?.seeds;
	const overallUsd = policy?.budget?.overallUsd;
	if (overallUsd != null && (!Number.isFinite(overallUsd) || overallUsd < 0)) errors.push({ code: "bad_budget", path: "budget.overallUsd" });
	if (seeds !== undefined) {
		if (!isPlain(seeds)) errors.push({ code: "bad_seed", path: "budget.seeds" });
		else {
			for (const kind of Object.keys(seeds)) {
				const amount = seeds[kind];
				if (!Number.isFinite(amount) || amount <= 0) errors.push({ code: "bad_seed", path: `budget.seeds.${kind}` });
			}
		}
	}
	return errors;
}

// Keyless cancellation interprets negation; it is not an approval classifier.
export function hasNegation(text) {
	return NEGATIVE.test(text);
}

/** Minutes east of UTC of a policy time zone such as "+09:00". */
export function tzOffsetMin(tz) {
	const match = typeof tz === "string" ? /^([+-])(\d{2}):([0-5]\d)$/.exec(tz) : null;
	if (!match) throw new OrgError("bad_tz", `not a time zone offset: ${tz}`);
	return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

export function classify(effect, policy) {
	const kind = effect?.kind;
	const inOwner = policy.decision.owner.includes(kind);
	if (inOwner || effect?.reversible !== "yes" || effect?.withinGoal === false || effect?.withinBudget === false) return "owner";
	return "auto";
}

export function needsTap(effect, policy) {
	const kind = effect?.kind;
	// A tapped policy key needs a tap whatever the tap list says, so that list cannot switch off its own protection.
	return effect?.alwaysTap === true || policy.decision.tap.includes(kind) || effect?.reversible !== "yes";
}

export function policyFor({ confidential } = {}) {
	const policy = merge(DEFAULT_POLICY, {});
	if (confidential) {
		policy.confidential = true;
		policy.voice.allowed = [];
	}
	return policy;
}

export function policyChangeEffect(policy, key) {
	if (TAPPED_KEYS.includes(key)) return { kind: "public", reversible: "yes", withinGoal: true, withinBudget: true, alwaysTap: true };
	return { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true };
}

/** The tapped leaves whose effective value differs between two loaded policies. */
export function tappedChanges(before, after) {
	const leaf = (policy, key) => JSON.stringify(key.split(".").reduce((value, part) => value?.[part], policy));
	return TAPPED_KEYS.filter((key) => leaf(before, key) !== leaf(after, key));
}

export function validatePolicyChange(policy, key) {
	if (key === "confidential") return [{ code: "fixed", path: "confidential" }];
	return [];
}
