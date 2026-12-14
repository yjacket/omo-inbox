import test from "node:test";
import assert from "node:assert/strict";
import {
	addRevision,
	addSignal,
	answer,
	demandFor,
	escalate,
	expireDefault,
	guessSilence,
	isDue,
	isUnanswered,
	later,
	markShown,
	nextForm,
	nextPlanRevision,
	observations,
	openOrgplan,
	openProposal,
	reopenDue,
	sendBack,
	validateDecision,
	displayOptions,
} from "../src/org/proposals.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";

const restate = addRevision;
const NOW = Date.UTC(2026, 0, 5, 9, 0, 0);
const makeId = (prefix) => `${prefix}-test`;
const MINUTE = 60 * 1000;

const OWNER_EFFECT = { kind: "budget_change", reversible: "yes", withinGoal: true, withinBudget: true };
const AUTO_EFFECT = { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true };

function proposal(effect = OWNER_EFFECT, extra = {}) {
	return openProposal(
		{
			family: "survey",
			org: "acme",
			workId: "w-test",
			question: "Which budget?",
			options: [
				{ value: "raise", label: "raise the cap", rec: true },
				{ value: "wait", label: "wait for next week" },
			],
			effect,
			text: "full text",
			speakable: "full speech",
			...extra,
		},
		{ now: NOW, makeId, policy: DEFAULT_POLICY },
	);
}

const HEAD = { kind: "head", personaId: "lee" };
const CHIEF = { kind: "chief", personaId: "cho" };

test("openProposal takes its class from the effect and revision 1 is full", () => {
	const owner = proposal();
	assert.equal(owner.id, "p-test");
	assert.equal(owner.v, 1);
	assert.equal(owner.class, "owner");
	assert.equal(owner.asked, "owner");
	assert.equal(owner.state, "open");
	assert.equal(owner.nextAt, null);
	assert.deepEqual(owner.answers, []);
	assert.equal(owner.revisions.length, 1);
	assert.deepEqual(owner.revisions[0], { n: 1, form: "full", text: "full text", speakable: "full speech", shown: [] });
	assert.deepEqual(owner.silence, { guess: "unknown", signals: [] });

	const auto = proposal(AUTO_EFFECT);
	assert.equal(auto.class, "auto");
	assert.equal(auto.asked, "chief");
});

test("guessSilence maps every observation and lets a low heard ratio win", () => {
	assert.equal(guessSilence({ heardRatio: 0.4 }), "too_long");
	assert.equal(guessSilence({ heardRatio: 0.5 }), "unknown");
	assert.equal(guessSilence({ heardRatio: 0.2, askedWhat: true }), "too_long");
	assert.equal(guessSilence({ askedWhat: true }), "unclear");
	assert.equal(guessSilence({ askedEvidence: true }), "missing_info");
	assert.equal(guessSilence({ busyNow: true }), "bad_time");
	assert.equal(guessSilence({ snoozed: true }), "bad_time");
	assert.equal(guessSilence({ saidLowPriority: true }), "low_priority");
	assert.equal(guessSilence({ saidDisagree: true }), "disagree");
	assert.equal(guessSilence({}), "unknown");
});

test("observations rebuilds the guess input from the stored signals", () => {
	const cases = [
		[{ kind: "heard_ratio", value: 0.25 }, "too_long"],
		[{ kind: "asked_what", value: true }, "unclear"],
		[{ kind: "asked_evidence", value: true }, "missing_info"],
		[{ kind: "busy", value: true }, "bad_time"],
		[{ kind: "snoozed", value: true }, "bad_time"],
		[{ kind: "low_priority", value: true }, "low_priority"],
		[{ kind: "disagree", value: true }, "disagree"],
		[{ kind: "busy", value: false }, "unknown"],
	];
	for (const [signal, guess] of cases) {
		const p = addSignal(proposal(), signal);
		assert.equal(guessSilence(observations(p)), guess, signal.kind);
		assert.equal(p.silence.guess, guess);
	}
	const latest = addSignal(addSignal(proposal(), { kind: "busy", value: true }), { kind: "busy", value: false });
	assert.equal(guessSilence(observations(latest)), "unknown");
	const ratio = addSignal(proposal(), { kind: "heard_ratio", value: 0.2 });
	assert.equal(observations(ratio).heardRatio, 0.2);
	assert.equal(observations(ratio).askedWhat, false);
	assert.throws(() => addSignal(proposal(), { kind: "mood", value: true }), (error) => error.code === "bad_signal");
});

test("nextForm never repeats the last shown form over six unknown rounds", () => {
	let p = proposal(AUTO_EFFECT);
	let last = null;
	for (let round = 0; round < 6; round += 1) {
		const form = nextForm(p, "unknown");
		assert.ok(["short", "split", "full", "timing", "medium", "default-veto"].includes(form));
		assert.notEqual(form, last, `round ${round}`);
		assert.equal(markShown(p, { at: NOW + round, via: "push", form }).revisions.at(-1).shown.at(-1).form, form);
		p = markShown(p, { at: NOW + round, via: "push", form });
		last = form;
	}
	assert.ok(["short", "default-veto", "medium", "timing"].includes(last));
});

test("default-veto is never chosen for a class owner proposal", () => {
	let p = proposal(OWNER_EFFECT);
	const guesses = ["too_long", "unclear", "missing_info", "bad_time", "low_priority", "disagree", "unknown"];
	for (let round = 0; round < 8; round += 1) {
		for (const guess of guesses) {
			assert.notEqual(nextForm(p, guess), "default-veto", `${guess} in round ${round}`);
		}
		p = markShown(p, { at: NOW + round, via: "push", form: nextForm(p, "unknown") });
	}
});

test("after a timing shown a low_priority guess moves to another form", () => {
	const p = markShown(proposal(), { at: NOW, via: "push", form: "timing" });
	assert.notEqual(nextForm(p, "low_priority"), "timing");
});

test("addRevision accepts a head or role and refuses a chief", () => {
	const p = proposal();
	const byHead = restate(p, { form: "short", text: "short text", speakable: "short speech" }, HEAD);
	assert.equal(byHead.revisions.length, 2);
	assert.deepEqual(byHead.revisions[1], { n: 2, form: "short", text: "short text", speakable: "short speech", shown: [] });
	const byRole = restate(p, { form: "split", text: "a", speakable: "b" }, { kind: "role", personaId: "kim" });
	assert.equal(byRole.revisions[1].form, "split");
	for (const actor of [CHIEF, { kind: "owner" }, { kind: "system" }]) {
		assert.throws(
			() => addRevision(p, { form: "short", text: "x", speakable: "y" }, actor),
			(error) => error.code === "forbidden",
		);
	}
	assert.throws(() => restate(p, { form: "poem", text: "x", speakable: "y" }, HEAD), (error) => error.code === "bad_form");
});

test("demandFor names the head, proposal, form and defect", () => {
	const p = proposal();
	const demand = demandFor(p, "short", "too_long", "lee");
	assert.equal(demand.to, "lee");
	assert.equal(demand.proposalId, "p-test");
	assert.equal(demand.form, "short");
	assert.equal(demand.defect, "too_long");
});

test("isDue honours nextAt, the daily cap and the nudge function", () => {
	const p = { ...proposal(), nextAt: NOW + 1000 };
	const deps = { nowMs: NOW + 2000, nextNudgeAt: () => NOW + 2000, pushesToday: () => 0, maxPerDay: 6 };
	assert.equal(isDue(p, deps), true);
	assert.equal(isDue(p, { ...deps, nowMs: NOW + 500 }), false);
	assert.equal(isDue(p, { ...deps, pushesToday: () => 6 }), false);
	assert.equal(isDue(p, { ...deps, nextNudgeAt: () => NOW + 3000 }), false);
	assert.equal(isDue({ ...p, state: "parked" }, deps), false);
	const shown = markShown(p, { at: NOW + 1500, via: "push" });
	assert.equal(isDue(shown, deps), true);
});

test("markShown records the form and the next nudge time", () => {
	const p = proposal();
	const shown = markShown(p, { at: NOW, via: "push", nextAt: NOW + 5000 });
	assert.deepEqual(shown.revisions[0].shown, [{ at: NOW, via: "push", form: "full" }]);
	assert.equal(shown.nextAt, NOW + 5000);
	const timed = markShown(p, { at: NOW, via: "reminder", form: "timing" });
	assert.equal(timed.revisions[0].shown.at(-1).form, "timing");
	assert.equal(timed.nextAt, null);
});

test("a spend answer is refused without a tap on every channel and accepted with one", () => {
	const p = proposal({ kind: "spend", reversible: "no", withinGoal: true, withinBudget: true });
	for (const via of ["voice", "screen", "keyboard"]) {
		assert.deepEqual(answer(p, { choice: "raise", via }, { now: NOW, policy: DEFAULT_POLICY }), { ok: false, code: "needs_tap" });
	}
	assert.equal(p.state, "open");
	assert.equal(p.answers.length, 0);
	const accepted = answer(p, { choice: "raise", via: "screen", tap: true }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.proposal.state, "accepted");
	assert.equal(accepted.proposal.answers.length, 1);
	assert.equal(accepted.proposal.answers[0].choice, "raise");
});

test("a reversible budget answer with a note requires the exact option and a tap", () => {
	const p = proposal();
	assert.equal(answer(p, { choice: "raise", via: "voice", confirmed: true, utterance: "네" }, DEPS).code, "needs_tap");
	assert.equal(p.state, "open");
	const accepted = answer(p, { choice: "raise", text: "to ninety", via: "screen", tap: true }, DEPS);
	assert.deepEqual(accepted.proposal.answers, [{ choice: "raise", text: "to ninety", via: "screen", at: NOW, revision: 1 }]);
});

test("an answer with no listed choice and no text decides nothing on any channel", () => {
	const p = proposal();
	for (const via of ["screen", "keyboard"]) {
		for (const input of [{}, { text: "   " }, { text: "내일 다시" }, { choice: "nope" }, { choice: "" }]) {
			const out = answer(p, { ...input, via, tap: true }, { now: NOW, policy: DEFAULT_POLICY });
			assert.deepEqual([out.ok, out.code], [false, via === "screen" ? "bad_choice" : "needs_tap"], `${via} ${JSON.stringify(input)}`);
		}
	}
	const openText = proposal(OWNER_EFFECT, { options: [] });
	assert.equal(answer(openText, { text: "내일 다시", via: "screen", tap: true }, DEPS).ok, true);
});

test("a screen answer is accepted at once", () => {
	const p = proposal();
	const accepted = answer(p, { choice: "wait", via: "screen", tap: true }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.proposal.state, "accepted");
	assert.equal(accepted.proposal.answers[0].via, "screen");
});

test("later parks with an explicit or the policy's default time", () => {
	const p = proposal();
	const policy = { nudge: { laterMin: 180 } };
	const parked = later(p, {}, { nowMs: NOW, policy });
	assert.equal(parked.state, "parked");
	assert.equal(parked.nextAt, NOW + 180 * MINUTE);
	assert.equal(p.state, "open");
	assert.equal(later(p, { when: NOW + 4000 }, { nowMs: NOW, policy }).nextAt, NOW + 4000);
});

test("reopenDue reopens only at or after nextAt", () => {
	const parked = later(proposal(), { when: NOW + 5000 }, { nowMs: NOW, policy: { nudge: { laterMin: 180 } } });
	assert.equal(reopenDue(parked, NOW + 4999).state, "parked");
	const open = reopenDue(parked, NOW + 5000);
	assert.equal(open.state, "open");
	assert.equal(open.nextAt, null);
	assert.equal(reopenDue(proposal(), NOW + 5000).state, "open");
});

test("isUnanswered is true for open and parked proposals", () => {
	const p = proposal();
	assert.equal(isUnanswered(p), true);
	assert.equal(isUnanswered({ ...p, state: "parked" }), true);
	assert.equal(isUnanswered({ ...p, state: "accepted" }), false);
	assert.equal(isUnanswered({ ...p, state: "rejected" }), false);
	assert.equal(isUnanswered({ ...p, state: "superseded" }), false);
});

test("escalate hands a proposal to the owner without changing its class", () => {
	const auto = escalate(proposal(AUTO_EFFECT));
	assert.equal(auto.asked, "owner");
	assert.equal(auto.class, "auto");
	const owner = escalate(proposal());
	assert.equal(owner.asked, "owner");
	assert.equal(owner.class, "owner");
});

test("expireDefault accepts only a shown default-veto of an auto proposal after vetoMin", () => {
	const auto = restate(proposal(AUTO_EFFECT), { form: "default-veto", text: "veto text", speakable: "veto speech" }, HEAD);
	const shown = markShown(auto, { at: NOW, via: "push" });
	const vetoMin = 60;
	assert.equal(expireDefault(shown, { nowMs: NOW + vetoMin * MINUTE - 1, vetoMin }).state, "open");
	const expired = expireDefault(shown, { nowMs: NOW + vetoMin * MINUTE, vetoMin });
	assert.equal(expired.state, "accepted");
	assert.equal(expired.answers.length, 1);
	assert.equal(expired.answers[0].via, "default");
	assert.equal(expired.answers[0].choice, "raise");
	assert.equal(expired.answers[0].revision, 2);

	assert.throws(() => restate(proposal(OWNER_EFFECT), { form: "default-veto" }, HEAD), { code: "bad_form" });

	const full = markShown(proposal(AUTO_EFFECT), { at: NOW, via: "push" });
	assert.equal(expireDefault(full, { nowMs: NOW + 10 * vetoMin * MINUTE, vetoMin }).state, "open");
	const unshown = restate(proposal(AUTO_EFFECT), { form: "default-veto", text: "t", speakable: "s" }, HEAD);
	assert.equal(expireDefault(unshown, { nowMs: NOW + 10 * vetoMin * MINUTE, vetoMin }).state, "open");
});

const DEPS = { now: NOW, policy: DEFAULT_POLICY };

test("an owner cannot answer from an implicit channel", () => {
	for (const via of [undefined, "push", "phone"]) {
		const result = answer(proposal(), { choice: "raise", via }, DEPS);
		assert.deepEqual(result, { ok: false, code: "needs_tap" });
	}
	assert.deepEqual(answer(proposal(), { choice: "raise", via: "keyboard" }, DEPS), { ok: false, code: "needs_tap" });
});

test("a proxy answer is accepted at once only on an auto proposal that the chief was asked", () => {
	const proxied = { choice: "raise", via: "proxy" };
	const accepted = answer(proposal(AUTO_EFFECT), proxied, DEPS);
	assert.equal(accepted.ok, true);
	assert.equal(accepted.proposal.state, "accepted");
	assert.deepEqual(accepted.proposal.answers, [{ choice: "raise", text: null, via: "proxy", at: NOW, revision: 1 }]);
	for (const p of [proposal(), escalate(proposal(AUTO_EFFECT)), { ...proposal(), asked: "chief" }]) {
		assert.deepEqual(answer(p, proxied, DEPS), { ok: false, code: "forbidden" }, `${p.class} ${p.asked}`);
	}
	const spend = proposal({ kind: "spend", reversible: "no", withinGoal: true, withinBudget: true });
	assert.deepEqual(answer(spend, proxied, DEPS), { ok: false, code: "needs_tap" });
});

test("a settled proposal takes no answer and no postponement", () => {
	for (const state of ["accepted", "rejected", "superseded"]) {
		const p = { ...proposal(), state };
		const before = structuredClone(p);
		assert.deepEqual(answer(p, { choice: "wait", via: "screen", tap: true }, DEPS), { ok: false, code: "bad_state" }, state);
		assert.throws(() => later(p, {}, { nowMs: NOW, policy: DEFAULT_POLICY }), (error) => error.code === "bad_state", state);
		assert.deepEqual(p, before);
	}
	const parked = { ...proposal(), state: "parked" };
	assert.deepEqual(answer(parked, { choice: "wait", via: "screen", tap: true }, DEPS), { ok: false, code: "bad_state" });
	assert.equal(later(parked, {}, { nowMs: NOW, policy: DEFAULT_POLICY }).state, "parked");
});

const PLAN = {
	v: 1,
	summary: "한 팀으로 시작합니다",
	teams: [{
		id: "product", name: "제품", finalGoals: [], budget: 100,
		head: { id: "product-head", name: "지호", mission: "", model: null, thinking: "high", budget: 15 },
		roles: [{ id: "frontend", name: "민서", job: "화면 구현", mission: "", model: null, thinking: "high", budget: 25 }],
		goals: [{ id: "q1", period: "quarter", title: "베타 공개", weight: 3, parent: null, target: null, due: null }],
	}],
};

function orgplan(digest = "a".repeat(32)) {
	return openOrgplan(
		{ plan: PLAN, digest, question: "조직안", text: "lines", speakable: "speech", by: "advisor", surveyId: "s-1" },
		{ now: NOW, makeId, policy: DEFAULT_POLICY },
	);
}

const revising = () => sendBack(answer(orgplan(), { choice: "revise", text: "팀을 줄여 주세요", via: "screen", tap: true }, DEPS).proposal);

test("openOrgplan: class owner, asked owner, three options, the digest as subject", () => {
	const p = orgplan();
	assert.equal(p.family, "orgplan");
	assert.equal(p.org, "office");
	assert.equal(p.workId, null);
	assert.equal(p.class, "owner");
	assert.equal(p.asked, "owner");
	assert.equal(p.state, "open");
	assert.deepEqual(p.subject, { type: "orgplan", id: "a".repeat(32) });
	assert.deepEqual(p.options.map((option) => [option.value, option.args]), [["accept", { digest: "a".repeat(32) }], ["revise", null], ["reject", null]]);
	assert.ok(p.options.every((option) => !Object.hasOwn(option, "rec")));
	assert.deepEqual(p.effect, { kind: "hire", reversible: "yes", withinGoal: false, withinBudget: true });
	assert.deepEqual(p.revisions, [{ n: 1, form: "full", text: "lines", speakable: "speech", shown: [] }]);
	assert.deepEqual(p.plan, PLAN);
	assert.notEqual(p.plan, PLAN);
	assert.equal(p.planBy, "advisor");
	assert.equal(p.surveyId, "s-1");
	assert.equal(p.openedAt, NOW);
	assert.equal(p.id, "p-test");
	const lines = displayOptions(p).map((option) => option.effectLine);
	assert.ok(lines.every((line) => typeof line === "string" && line.length > 0));
	assert.ok(lines[0].includes("1"));
});

test("openProposal refuses family orgplan", () => {
	assert.throws(() => proposal(OWNER_EFFECT, { family: "orgplan", org: "office", options: [] }), { code: "structure_owner_only" });
});

test("validateDecision refuses an accept option whose digest differs from the subject", () => {
	const p = orgplan();
	assert.doesNotThrow(() => validateDecision(p));
	const moved = { ...p, options: p.options.map((option) => option.value === "accept" ? { ...option, args: { digest: "b".repeat(32) } } : option) };
	assert.throws(() => validateDecision(moved), { code: "bad_options" });
	const extra = { ...p, options: p.options.map((option) => option.value === "accept" ? { ...option, args: { digest: p.subject.id, more: 1 } } : option) };
	assert.throws(() => validateDecision(extra), { code: "bad_options" });
	const rejectArgs = { ...p, options: p.options.map((option) => option.value === "reject" ? { ...option, args: {} } : option) };
	assert.throws(() => validateDecision(rejectArgs), { code: "bad_options" });
	const unknown = { ...p, options: [...p.options, { value: "maybe", label: "m", args: null }] };
	assert.throws(() => validateDecision(unknown), { code: "bad_options" });
});

test("sendBack sets revising and isUnanswered is false", () => {
	const p = revising();
	assert.equal(p.state, "revising");
	assert.equal(p.nextAt, null);
	assert.equal(isUnanswered(p), false);
	assert.equal(p.answers.at(-1).choice, "revise");
	assert.throws(() => sendBack(orgplan()), { code: "bad_state" });
	const rejected = answer(orgplan(), { choice: "reject", via: "screen", tap: true }, DEPS).proposal;
	assert.throws(() => sendBack(rejected), { code: "bad_state" });
});

test("nextPlanRevision reopens with revision n+1, the new digest and a higher cardEpoch", () => {
	const before = revising();
	const digest = "c".repeat(32);
	const plan = { ...PLAN, summary: "고친 안" };
	const next = nextPlanRevision(before, { plan, digest, question: "조직안 2", text: "lines 2", speakable: "speech 2" });
	assert.equal(next.state, "open");
	assert.equal(next.nextAt, null);
	assert.equal(next.id, before.id);
	assert.equal(next.question, "조직안 2");
	assert.deepEqual(next.plan, plan);
	assert.deepEqual(next.subject, { type: "orgplan", id: digest });
	assert.deepEqual(next.options.find((option) => option.value === "accept").args, { digest });
	assert.deepEqual(next.revisions.at(-1), { n: 2, form: "full", text: "lines 2", speakable: "speech 2", shown: [] });
	assert.equal(next.cardEpoch, (before.cardEpoch ?? 0) + 1);
	assert.equal(isUnanswered(next), true);
	assert.equal(answer(next, { choice: "accept", via: "screen", tap: true }, DEPS).proposal.answers.at(-1).revision, 2);
});

test("nextPlanRevision refuses a proposal that is not revising", () => {
	const wording = { plan: PLAN, digest: "c".repeat(32), question: "q", text: "t", speakable: "s" };
	for (const p of [orgplan(), answer(orgplan(), { choice: "accept", via: "screen", tap: true }, DEPS).proposal]) {
		assert.throws(() => nextPlanRevision(p, wording), { code: "bad_state" });
	}
});

test("an answer by voice or keyboard is needs_tap for each of the three options", () => {
	const p = orgplan();
	for (const choice of ["accept", "revise", "reject"]) {
		for (const via of ["voice", "keyboard"]) {
			assert.deepEqual(answer(p, { choice, text: "네", via }, DEPS), { ok: false, code: "needs_tap" }, `${choice} ${via}`);
		}
		assert.deepEqual(answer(p, { choice, via: "screen" }, DEPS), { ok: false, code: "needs_tap" }, `${choice} untapped`);
	}
	assert.equal(p.state, "open");
});

function vetoProposal() {
	return restate(proposal(AUTO_EFFECT), { form: "default-veto", text: "veto", speakable: "veto" }, HEAD);
}

test("the veto window runs from the last showing of the default-veto revision", () => {
	const first = markShown(vetoProposal(), { at: NOW, via: "push" });
	const again = markShown(first, { at: NOW + 45 * MINUTE, via: "push", form: "timing" });
	assert.equal(expireDefault(again, { nowMs: NOW + 104 * MINUTE, vetoMin: 60 }).state, "open");
	assert.equal(expireDefault(again, { nowMs: NOW + 105 * MINUTE, vetoMin: 60 }).state, "accepted");
});

test("the default channel is accepted only after the veto window of a shown default-veto", () => {
	const shown = markShown(vetoProposal(), { at: NOW, via: "push" });
	const end = NOW + DEFAULT_POLICY.nudge.vetoMin * MINUTE;
	// The choice sent with this channel is ignored: the recommended option is stored.
	const byDefault = { choice: "wait", via: "default" };
	const after = { now: end, policy: DEFAULT_POLICY };
	const accepted = answer(shown, byDefault, after);
	assert.equal(accepted.ok, true);
	assert.equal(accepted.proposal.state, "accepted");
	assert.deepEqual(accepted.proposal.answers, [{ choice: "raise", text: null, via: "default", at: end, revision: 2 }]);
	assert.deepEqual(answer(accepted.proposal, byDefault, after), { ok: false, code: "bad_state" });

	const forbidden = { ok: false, code: "forbidden" };
	assert.deepEqual(answer(shown, byDefault, { now: end - 1, policy: DEFAULT_POLICY }), forbidden);
	assert.deepEqual(answer(markShown(proposal(AUTO_EFFECT), { at: NOW, via: "push" }), byDefault, after), forbidden);
	assert.deepEqual(answer(vetoProposal(), byDefault, after), forbidden);
	assert.deepEqual(answer({ ...shown, class: "owner" }, byDefault, after), forbidden);
});

test("a default-veto revision that was never shown never expires", () => {
	const unshown = vetoProposal();
	assert.deepEqual(unshown.revisions.at(-1).shown, []);
	assert.equal(expireDefault(unshown, { nowMs: NOW + 1_000_000 * MINUTE, vetoMin: 60 }).state, "open");
});

test("G5 veto: legacy missing defaults stay open and new default-veto forms require a declared option", () => {
	const form = { form: "default-veto", text: "veto text", speakable: "veto speech" };
	const p = proposal(AUTO_EFFECT);
	const shown = markShown(restate(p, form, HEAD), { at: NOW, via: "push" });
	const expiry = { nowMs: NOW + 60 * MINUTE, vetoMin: 60 };
	for (const options of [[], [{ value: "raise" }], [{ value: "raise", rec: true }, { value: "wait", rec: true }]]) {
		const legacy = { ...shown, options };
		assert.equal(expireDefault(legacy, expiry).state, "open");
		assert.throws(() => addRevision(proposal(AUTO_EFFECT, { options }), form, HEAD), { code: "bad_form" });
	}
	assert.equal(expireDefault({ ...shown, options: [...p.options].reverse() }, expiry).answers[0].choice, "raise");
});
