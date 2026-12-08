import { classify, needsTap } from "./policy.mjs";
import { normalizeGoal } from "./goals.mjs";
import { OrgError } from "./store.mjs";

/**
 * Proposals to the owner and re-proposal in another form (plan todo 14). Pure:
 * no file access and no clock read; times arrive as epoch milliseconds.
 */

const FORMS = ["short", "split", "full", "timing", "medium", "default-veto"];
const FORM_BY_GUESS = {
	too_long: "short",
	unclear: "split",
	missing_info: "full",
	bad_time: "timing",
	low_priority: "timing",
	disagree: "split",
};
const UNKNOWN_ROTATION = ["short", "default-veto", "medium", "timing"];
const SIGNALS = ["heard_ratio", "asked_what", "asked_evidence", "busy", "snoozed", "low_priority", "disagree"];
const MINUTE_MS = 60 * 1000;

function fail(code, message) {
	throw new OrgError(code, message);
}

function latestRevision(proposal) {
	const revisions = proposal.revisions ?? [];
	return revisions[revisions.length - 1] ?? null;
}

export const optionsOf = (proposal) => proposal.options ?? [];

export function validateOptions(options) {
	if (options === undefined) return;
	if (!Array.isArray(options)) fail("bad_options", "options must be a list");
	const values = new Set();
	for (const option of options) {
		const value = option?.value;
		if (typeof value !== "string" || value.trim() === "" || values.has(value)) fail("bad_options", "option values must be non-blank and unique");
		values.add(value);
	}
}

function decisionOptions(family, options) {
	validateOptions(options);
	return (options ?? []).map((option) => ({
		...option,
		label: typeof option.label === "string" && option.label.trim() ? option.label : option.value,
		args: family === "goal" && option.value === "accept" && option.args?.verb === "goal.set"
			? { ...option.args, args: { ...option.args.args, goal: normalizeGoal(option.args.args?.goal) } }
			: structuredClone(option.args ?? null),
	}));
}

const target = (type, id) => typeof id === "string" && id.length > 0 ? { type, id } : fail("bad_options", "missing effect target");
const matches = (a, b) => a?.type === b?.type && a?.id === b?.id;
const exactArgs = (args, keys) => args !== null && typeof args === "object" &&
	Object.keys(args).length === keys.length && keys.every((key) => Object.hasOwn(args, key));
const OPTION_FAMILIES = new Set(["hire", "retire", "merge", "goal", "budget", "rework", "stuck", "conflict"]);
const STUCK_KIND = { route: "work", coord: "work", check: "work", decide: "proposal", onboard: "persona" };
export const REPORT_CHOICES = ["finish", "continue", "answer-only"];

function optionTarget(proposal, option) {
	const { value, args } = option;
	const { family, workId, org } = proposal;
	const bad = () => fail("bad_options", `invalid ${family} option ${value}`);
	const work = () => args?.workId === workId ? target("work", args.workId) : bad();
	const none = () => args === null ? null : bad();
	switch (family) {
		case "ask":
			return REPORT_CHOICES.includes(value) && exactArgs(args, ["workId"]) && !Object.hasOwn(option, "next") ? work() : bad();
		case "hire":
		case "retire":
		case "merge":
			if (!args) return bad();
			if (value === "reject" && exactArgs(args, ["kind", "id"]) && args.kind === family) return target("persona", args.id);
			if (value !== "accept") return bad();
			if (family === "hire" && exactArgs(args, ["personaId"])) return target("persona", args.personaId);
			if (family === "merge" && exactArgs(args, ["from", "into"]) && typeof args.into === "string") return target("persona", args.from);
			if (family === "retire" && exactArgs(args, ["personaId", "successor"]) &&
				(args.successor === null || typeof args.successor === "string")) return target("persona", args.personaId);
			return bad();
		case "goal":
			if (value === "reject") return none();
			if (value !== "accept" || !exactArgs(args, ["verb", "args"]) || args.args?.org !== org) return bad();
			if (args.verb === "goal.set" && exactArgs(args.args, ["org", "goal"])) return target("goal", args.args.goal?.id);
			if (args.verb === "goal.remove" && exactArgs(args.args, ["org", "id"])) return target("goal", args.args.id);
			return bad();
		case "budget":
			if (value === "wait") return none();
			return value === "raise" && exactArgs(args, ["id", "usd"]) && Number.isFinite(args.usd) && args.usd >= 0 ? target("budget", args.id) : bad();
		case "rework":
			if (value === "reroute" && exactArgs(args, ["workId", "assignee"]) && (args.assignee === null || typeof args.assignee === "string")) return work();
			return ["again", "cancel"].includes(value) && exactArgs(args, ["workId"]) ? work() : bad();
		case "stuck": {
			if (!["again", "stop", "cancel"].includes(value) || !exactArgs(args, ["kind", "subject", "dockets", "workId"]) ||
				!Array.isArray(args.dockets) || args.dockets.length === 0 || args.dockets.some((id) => typeof id !== "string") ||
				args.workId !== workId || !exactArgs(args.subject, ["type", "id"]) ||
				!Object.hasOwn(STUCK_KIND, args.kind) || args.subject.type !== STUCK_KIND[args.kind]) return bad();
			const subject = target(args.subject.type, args.subject.id);
			if (subject.type === "work" ? subject.id !== workId : value === "cancel") return bad();
			return subject;
		}
		case "conflict":
			if (value === "keep") return none();
			return value === "drop" && exactArgs(args, ["id"]) ? target("calendar", args.id) : bad();
		default: return none();
	}
}

export function validateDecision(proposal) {
	const options = optionsOf(proposal);
	validateOptions(options);
	if ((options.length === 0 && OPTION_FAMILIES.has(proposal.family)) ||
		proposal.revisions?.some((revision) => Object.hasOwn(revision, "options"))) fail("bad_options");
	for (const option of options) {
		if (!Object.hasOwn(option, "args")) fail("bad_options", "missing option arguments");
		const subject = optionTarget(proposal, option);
		if (subject && !matches(subject, proposal.subject)) fail("bad_options", "option target does not match the proposal subject");
	}
	if (proposal.family === "ask" && !matches(target("work", proposal.workId), proposal.subject)) fail("bad_options");
}

export function answeredOption(proposal) {
	const answer = proposal.answers.at(-1);
	return answer?.choice != null ? optionsOf(proposal).find((option) => option.value === answer.choice) : undefined;
}

export const REGISTRY_APPROVAL = { hire: "registry.hireApprove", retire: "registry.retireApprove", merge: "registry.mergeApprove" };

export function registryDecision(proposal, option) {
	const approve = Object.hasOwn(REGISTRY_APPROVAL, proposal.family) && REGISTRY_APPROVAL[proposal.family];
	if (!approve || !option?.args) return null;
	if (option.value === "accept") return { verb: approve, args: option.args };
	if (option.value === "reject" && option.args.kind === proposal.family) return { verb: "registry.reject", args: option.args };
	return null;
}

export function decisionEffectLine({ family, reportCloses }, option = { value: null, args: null }) {
	const { value, args } = option;
	if (!args) return value === null ? "답변만 기록" : "변경 없음";
	switch (family) {
		case "ask": return value === "answer-only" || reportCloses === false ? "답변만 기록" : `${args.workId} ${value === "finish" ? "작업 완료" : "작업 계속"}`;
		case "hire": return value === "accept" ? `${args.personaId} 채용` : `${args.id} 채용 거부`;
		case "retire": return value === "accept" ? `${args.personaId} 퇴임 · ${args.successor ? `후임자 ${args.successor} 지정` : "후임자 없음"}` : `${args.id} 퇴임 거부`;
		case "merge": return value === "accept" ? `${args.from}을(를) ${args.into}에 병합` : `${args.id} 병합 거부`;
		case "goal": {
			const target = args.args;
			if (args.verb === "goal.remove" && target?.id) return `${target.org} 목표 '${target.id}' 삭제`;
			if (args.verb === "goal.set" && target?.goal?.id) return `${target.org} 목표 '${target.goal.id}' 설정: ${JSON.stringify(target.goal)}`;
			return "적용할 수 없는 목표 변경";
		}
		case "budget": return value === "raise" ? `${args.id} 주간 한도 $${args.usd}로 변경` : "한도 유지";
		case "rework": return value === "reroute"
			? `${args.workId} 재개 후 ${args.assignee ?? "새 담당자"}에게 재배정`
			: `${args.workId} ${value === "cancel" ? "취소" : "재개"}`;
		case "stuck": return `${args.kind ?? ""} ${args.subject?.id ?? args.workId ?? ""} ${value === "again" ? "다시 실행" : value === "stop" ? "재시도 중지" : "취소"}`.trim();
		case "conflict": return value === "drop" ? `일정 '${args.id}' 삭제` : "일정 유지";
		default: return "선택지만 기록";
	}
}

export const displayOptions = (proposal) => optionsOf(proposal)
	.map((option) => ({ ...option, effectLine: decisionEffectLine(proposal, option) }));

export function displayDecision(proposal, reportCard) {
	if (!reportCard) return proposal;
	return { ...proposal, cardEpoch: reportCard.closeEpoch ?? reportCard.recordEpoch, reportCloses: reportCard.closeEpoch !== null };
}

function lastShown(proposal) {
	const revisions = proposal.revisions ?? [];
	for (let index = revisions.length - 1; index >= 0; index -= 1) {
		const shown = revisions[index].shown ?? [];
		if (shown.length > 0) return shown[shown.length - 1];
	}
	return null;
}

function shownCount(proposal) {
	return (proposal.revisions ?? []).reduce((count, revision) => count + (revision.shown ?? []).length, 0);
}

function shownTimes(proposal) {
	const times = [];
	for (const revision of proposal.revisions ?? []) {
		for (const entry of revision.shown ?? []) times.push(entry.at);
	}
	return times;
}

function formAllowed(proposal, form) {
	return form !== "default-veto" || (proposal.class === "auto" && defaultChoice(proposal) !== null);
}

function defaultChoice(proposal) {
	const options = optionsOf(proposal);
	const recommended = options.filter((option) => option.rec === true);
	const value = recommended.length === 1 ? recommended[0].value : null;
	return typeof value === "string" && value.trim() !== "" && options.filter((option) => option.value === value).length === 1 ? value : null;
}

export function openProposal(input, { now, makeId, policy }) {
	if (!input || typeof input !== "object") fail("bad_proposal", "a proposal input is required");
	if (typeof input.family !== "string" || input.family.length === 0) fail("bad_proposal", "the proposal names no family");
	if (typeof input.org !== "string" || input.org.length === 0) fail("bad_proposal", "the proposal names no organization");
	if (!input.effect || typeof input.effect !== "object") fail("bad_proposal", "the proposal needs an effect");
	const effect = {
		kind: input.effect.kind,
		reversible: input.effect.reversible,
		withinGoal: input.effect.withinGoal,
		withinBudget: input.effect.withinBudget,
	};
	const proposalClass = classify(effect, policy);
	const options = decisionOptions(input.family, input.options);
	const identity = { ...input, workId: input.workId ?? null };
	const targets = options.map((option) => optionTarget(identity, option));
	const subject = input.subject === undefined
		? targets.find(Boolean) ?? (input.family === "ask" ? target("work", identity.workId) : null)
		: structuredClone(input.subject);
	const proposal = {
		v: 1,
		id: makeId("p", now),
		family: input.family,
		org: input.org,
		workId: input.workId ?? null,
		subject,
		...(input.supersedes ? { supersedes: input.supersedes } : {}),
		question: input.question ?? "",
		options,
		effect,
		class: proposalClass,
		asked: proposalClass === "auto" ? "chief" : "owner",
		state: "open",
		revisions: [
			{
				n: 1,
				form: "full",
				text: input.text ?? "",
				speakable: input.speakable ?? "",
				shown: [],
			},
		],
		silence: { guess: "unknown", signals: [] },
		nextAt: null,
		answers: [],
	};
	validateDecision(proposal);
	return proposal;
}

export function guessSilence(obs) {
	const heard = obs?.heardRatio;
	if (typeof heard === "number" && heard < 0.5) return "too_long";
	if (obs?.askedWhat === true) return "unclear";
	if (obs?.askedEvidence === true) return "missing_info";
	if (obs?.busyNow === true || obs?.snoozed === true) return "bad_time";
	if (obs?.saidLowPriority === true) return "low_priority";
	if (obs?.saidDisagree === true) return "disagree";
	return "unknown";
}

export function observations(proposal) {
	const latest = new Map();
	for (const signal of proposal.silence?.signals ?? []) {
		if (latest.has(signal.kind)) latest.delete(signal.kind);
		latest.set(signal.kind, signal.value);
	}
	const heard = latest.get("heard_ratio");
	return {
		heardRatio: typeof heard === "number" ? heard : null,
		askedWhat: latest.get("asked_what") === true,
		askedEvidence: latest.get("asked_evidence") === true,
		busyNow: latest.get("busy") === true,
		snoozed: latest.get("snoozed") === true,
		saidLowPriority: latest.get("low_priority") === true,
		saidDisagree: latest.get("disagree") === true,
	};
}

export function nextForm(proposal, guess) {
	const last = lastShown(proposal)?.form ?? null;
	const mapped = guess === "unknown" || !FORM_BY_GUESS[guess]
		? UNKNOWN_ROTATION[shownCount(proposal) % UNKNOWN_ROTATION.length]
		: FORM_BY_GUESS[guess];
	const start = FORMS.indexOf(mapped);
	for (let step = 0; step < FORMS.length; step += 1) {
		const candidate = FORMS[(start + step) % FORMS.length];
		if (candidate !== last && formAllowed(proposal, candidate)) return candidate;
	}
	fail("bad_form", `${proposal.id} has no form to follow ${last}`);
}

export function demandFor(proposal, form, guess, headId) {
	return {
		to: headId,
		proposalId: proposal.id,
		form,
		defect: guess,
		want: `rewrite the proposal in the ${form} form because the owner showed ${guess}`,
	};
}

export function addRevision(proposal, wording, actor) {
	if (!actor || (actor.kind !== "head" && actor.kind !== "role")) {
		fail("forbidden", `${actor?.kind ?? "nobody"} may not revise a proposal`);
	}
	if (!isUnanswered(proposal)) fail("bad_state");
	if (Object.keys(wording).some((key) => !["proposalId", "question", "form", "text", "speakable"].includes(key))) {
		fail("bad_revision", "a revision can change only wording; only the retirement and merge re-proposal commands can replace a card");
	}
	const revision = latestRevision(proposal);
	const { form = revision?.form, text = revision?.text ?? "", speakable = revision?.speakable ?? "", question = proposal.question } = wording;
	const next = revision ? revision.n + 1 : 1;
	const revisions = [
		...(proposal.revisions ?? []),
		{ n: next, form, text, speakable, shown: [] },
	];
	const revised = { ...proposal, question, revisions };
	if (!FORMS.includes(form) || !formAllowed(revised, form)) fail("bad_form", `${form} is not available for this proposal`);
	return revised;
}

/** `nextNudgeAt(nowMs)` returns the earliest allowed nudge from now and
 * `pushesToday(shownTimes, nowMs)` counts today's pushes; the caller binds the
 * policy, time zone and last nudge into both. */
export function isDue(proposal, { nowMs, nextNudgeAt, pushesToday, maxPerDay }) {
	if (proposal.state !== "open") return false;
	if (proposal.nextAt != null && nowMs < proposal.nextAt) return false;
	if (pushesToday(shownTimes(proposal), nowMs) >= maxPerDay) return false;
	return nowMs >= nextNudgeAt(nowMs);
}

export function markShown(proposal, { at, via, nextAt, form }) {
	const revision = latestRevision(proposal);
	if (!revision) fail("bad_state", `${proposal.id} has no revision to show`);
	const shownForm = form ?? revision.form;
	if (!formAllowed(proposal, shownForm)) fail("bad_form", `${shownForm} is not available for this proposal`);
	const entry = { at, via, form: shownForm };
	const revisions = (proposal.revisions ?? []).map((item, index) =>
		index === (proposal.revisions ?? []).length - 1
			? { ...item, shown: [...(item.shown ?? []), entry] }
			: item,
	);
	return { ...proposal, revisions, nextAt: nextAt ?? proposal.nextAt };
}

export function addSignal(proposal, { kind, value }) {
	if (!SIGNALS.includes(kind)) fail("bad_signal", `${kind} is not a proposal signal`);
	const silence = proposal.silence ?? { guess: "unknown", signals: [] };
	const next = {
		guess: silence.guess,
		signals: [...(silence.signals ?? []), { kind, value }],
	};
	const withSignal = { ...proposal, silence: next };
	return { ...withSignal, silence: { ...next, guess: guessSilence(observations(withSignal)) } };
}

function validAnswer(proposal, choice, text) {
	if (text != null && typeof text !== "string") return false;
	const options = optionsOf(proposal);
	if (options.length === 0) return choice == null && typeof text === "string" && text.trim() !== "";
	return typeof choice === "string" && choice.trim() !== "" && options.filter((option) => option.value === choice).length === 1;
}

export function answer(proposal, { choice, text, via, tap }, { now, policy }) {
	if (!isUnanswered(proposal)) return { ok: false, code: "bad_state" };
	const proxy = via === "proxy";
	if (!proxy && via !== "default" && proposal.state !== "open") return { ok: false, code: "bad_state" };
	if (!proxy && via !== "default" && via !== "keyboard" && via !== "screen") return { ok: false, code: "needs_tap" };
	if ((via === "screen" || needsTap(proposal.effect, policy)) && tap !== true) return { ok: false, code: "needs_tap" };
	if (via === "default") {
		const expired = expireDefault(proposal, { nowMs: now, vetoMin: policy.nudge.vetoMin });
		return expired === proposal ? { ok: false, code: "forbidden" } : { ok: true, proposal: expired };
	}
	if (!validAnswer(proposal, choice, text)) return { ok: false, code: "bad_choice" };
	if (proxy && (proposal.class !== "auto" || proposal.asked !== "chief")) return { ok: false, code: "forbidden" };
	const revision = latestRevision(proposal);
	const entry = { choice: choice ?? null, text: text ?? null, via, at: now, revision: revision?.n ?? 0 };
	return {
		ok: true,
		proposal: {
			...proposal,
			state: "accepted",
			nextAt: null,
			answers: [...(proposal.answers ?? []), entry],
		},
	};
}

export function later(proposal, { when }, { nowMs, policy }) {
	if (!isUnanswered(proposal)) fail("bad_state", `${proposal.id} is ${proposal.state}`);
	const nextAt = when ?? nowMs + policy.nudge.laterMin * MINUTE_MS;
	return { ...proposal, state: "parked", nextAt, cardEpoch: (proposal.cardEpoch ?? 0) + 1 };
}

export function reopenDue(proposal, nowMs) {
	if (proposal.state !== "parked" || proposal.nextAt == null || nowMs < proposal.nextAt) return proposal;
	return { ...proposal, state: "open", nextAt: null };
}

export function isUnanswered(proposal) {
	return proposal.state === "open" || proposal.state === "parked";
}

export function escalate(proposal) {
	return { ...proposal, asked: "owner" };
}

export function expireDefault(proposal, { nowMs, vetoMin }) {
	if (proposal.state !== "open" || proposal.class !== "auto") return proposal;
	const revision = latestRevision(proposal);
	if (!revision || revision.form !== "default-veto") return proposal;
	const shown = (revision.shown ?? [])[revision.shown.length - 1];
	if (!shown || nowMs < shown.at + vetoMin * MINUTE_MS) return proposal;
	const choice = defaultChoice(proposal);
	if (choice === null) return proposal;
	const entry = { choice, text: null, via: "default", at: nowMs, revision: revision.n };
	return {
		...proposal,
		state: "accepted",
		nextAt: null,
		answers: [...(proposal.answers ?? []), entry],
	};
}

export function waitsForVeto(proposal) {
	return latestRevision(proposal)?.form === "default-veto" && formAllowed(proposal, "default-veto");
}
