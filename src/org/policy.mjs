/**
 * Decision policy and tunable defaults (plan todo 11). Pure: the caller
 * supplies the policy reader; nothing here touches the file system or a clock.
 */

import { OrgError } from "./store.mjs";

export const DEFAULT_POLICY = {
	v: 1,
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
		quiet: { from: "23:00", to: "08:00" },
	},
	voice: {
		maxSentences: 2,
		maxQuestions: 1,
		maxChars: 280,
		rate: 1,
		idleEndMin: 5,
		maxMinutesPerDay: 120,
		allowed: ["webspeech", "openai-live", "gemini-live"],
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
	budget: { usdPerMTok: 2, seeds: { org: 100, head: 15, role: 25, chief: 10 } },
	model: { maxCallsPerHour: 120 },
};

export const INVARIANT_KEYS = ["decision", "export", "confidential", "voice.allowed"];

const AFFIRMATIVE = ["응", "네", "예", "그래", "맞아", "보내", "좋아", "yes", "ok"];
const NEGATIVE = ["안", "말고", "아니", "취소", "하지 마", "no", "don't"];
const NUMBER_WORDS = [
	"하나", "둘", "셋", "넷", "다섯", "여섯", "일곱", "여덟", "아홉", "열",
	"스물", "서른", "마흔", "쉰", "예순", "일흔", "여든", "아흔",
	"두", "세", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
];
const QUESTION_ENDINGS = ["까", "까요", "나요", "냐", "니", "죠", "는지", "인지", "가요", "어때", "어때요"];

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

export function validatePolicy(policy) {
	const errors = [];
	const gap = policy?.nudge?.minGapMin;
	if (!Number.isFinite(gap) || gap < 5) errors.push({ code: "min_gap", path: "nudge.minGapMin" });
	const seeds = policy?.budget?.seeds;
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

function words(text) {
	return text.split(/[^A-Za-z0-9가-힣]+/).filter((token) => token !== "");
}

function hasWord(text, word) {
	// Letters and apostrophes only, so the word needs no escaping inside the pattern.
	if (/^[a-z']+$/i.test(word)) return new RegExp(`\\b${word}\\b`, "i").test(text);
	return words(text).some((token) => token === word || (word.length >= 2 && token.startsWith(word)));
}

/** True for a digit or a number word. */
export function hasNumber(text) {
	return /\d/.test(text) || words(text.toLowerCase()).some((token) => NUMBER_WORDS.includes(token));
}

/** Minutes east of UTC of a policy time zone such as "+09:00". */
export function tzOffsetMin(tz) {
	const match = typeof tz === "string" ? /^([+-])(\d{2}):([0-5]\d)$/.exec(tz) : null;
	if (!match) throw new OrgError("bad_tz", `not a time zone offset: ${tz}`);
	return (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
}

/** null for a plain yes, else why the utterance is not one. */
export function utteranceVerdict(utterance) {
	const text = String(utterance ?? "").trim();
	const lower = text.toLowerCase();
	if (NEGATIVE.some((marker) => lower.includes(marker))) return "negated";
	const plainYes =
		!text.includes("?") &&
		!QUESTION_ENDINGS.some((ending) => text.endsWith(ending)) &&
		AFFIRMATIVE.some((marker) => hasWord(text, marker)) &&
		!hasNumber(text) &&
		text.split(/\s+/).length <= 4;
	return plainYes ? null : "not_affirmed";
}

export function classify(effect, policy) {
	const kind = effect?.kind;
	const inOwner = policy.decision.owner.includes(kind);
	if (inOwner || effect?.reversible !== "yes" || effect?.withinGoal === false || effect?.withinBudget === false) return "owner";
	return "auto";
}

export function needsTap(effect, policy) {
	const kind = effect?.kind;
	return policy.decision.tap.includes(kind) || effect?.reversible !== "yes";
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
	const kind = key === "voice.allowed" || key === "export.titles" ? "public" : "plain";
	return { kind, reversible: "yes", withinGoal: true, withinBudget: true };
}

export function validatePolicyChange(policy, key) {
	if (key === "confidential") return [{ code: "fixed", path: "confidential" }];
	return [];
}
