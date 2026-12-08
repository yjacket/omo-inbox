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
	observations,
	openProposal,
	reopenDue,
} from "../src/org/proposals.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";

const NOW = Date.UTC(2026, 0, 5, 9, 0, 0);
const makeId = (prefix) => `${prefix}-test`;
const MINUTE = 60 * 1000;

const OWNER_EFFECT = { kind: "budget_change", reversible: "yes", withinGoal: true, withinBudget: true };
const AUTO_EFFECT = { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true };

function proposal(effect = OWNER_EFFECT, extra = {}) {
	return openProposal(
		{
			family: "ask",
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
	assert.equal(owner.pendingAnswer, null);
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
	const byHead = addRevision(p, { form: "short", text: "short text", speakable: "short speech" }, HEAD);
	assert.equal(byHead.revisions.length, 2);
	assert.deepEqual(byHead.revisions[1], { n: 2, form: "short", text: "short text", speakable: "short speech", shown: [] });
	const byRole = addRevision(p, { form: "split", text: "a", speakable: "b" }, { kind: "role", personaId: "kim" });
	assert.equal(byRole.revisions[1].form, "split");
	for (const actor of [CHIEF, { kind: "owner" }, { kind: "system" }]) {
		assert.throws(
			() => addRevision(p, { form: "short", text: "x", speakable: "y" }, actor),
			(error) => error.code === "forbidden",
		);
	}
	assert.throws(() => addRevision(p, { form: "poem", text: "x", speakable: "y" }, HEAD), (error) => error.code === "bad_form");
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

test("a voice answer on a reversible budget_change is read back and needs an explicit yes", () => {
	const p = proposal();
	const first = answer(p, { choice: "raise", via: "voice" }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(first.ok, false);
	assert.equal(first.code, "needs_readback");
	assert.match(first.readback, /raise the cap/);
	assert.equal(first.proposal.state, "open");
	assert.equal(first.proposal.pendingAnswer.choice, "raise");
	assert.equal(first.proposal.pendingAnswer.revision, 1);
	const pending = first.proposal;

	for (const bad of ["", "응, 얼마였지?", "아니, 하지 마", "응 그래 근데 다음 주에", "네 올리지 마세요", "네, 50으로 해"]) {
		const refused = answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: bad }, { now: NOW, policy: DEFAULT_POLICY });
		assert.equal(refused.ok, false, bad);
		assert.ok(["not_affirmed", "negated"].includes(refused.code), `${bad} -> ${refused.code}`);
	}
	assert.equal(answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: "아니" }, { now: NOW, policy: DEFAULT_POLICY }).code, "negated");
	assert.equal(answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: "" }, { now: NOW, policy: DEFAULT_POLICY }).code, "not_affirmed");
	assert.equal(answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: "얼마였지?" }, { now: NOW, policy: DEFAULT_POLICY }).code, "not_affirmed");

	const other = answer(pending, { choice: "wait", via: "voice", confirmed: true, utterance: "네" }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(other.code, "needs_readback");

	const accepted = answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: "네, 좋아요" }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(accepted.ok, true);
	assert.equal(accepted.proposal.state, "accepted");
	assert.equal(accepted.proposal.pendingAnswer, null);
	assert.equal(accepted.proposal.answers.length, 1);
	assert.deepEqual(
		{ choice: accepted.proposal.answers[0].choice, via: accepted.proposal.answers[0].via, at: accepted.proposal.answers[0].at },
		{ choice: "raise", via: "voice", at: NOW },
	);
});

test("a confirmation after a new revision must be read back again", () => {
	const p = proposal();
	const pending = answer(p, { choice: "raise", via: "voice" }, { now: NOW, policy: DEFAULT_POLICY }).proposal;
	const revised = addRevision(pending, { form: "short", text: "short", speakable: "short" }, HEAD);
	const refused = answer(revised, { choice: "raise", via: "voice", confirmed: true, utterance: "네" }, { now: NOW, policy: DEFAULT_POLICY });
	assert.equal(refused.code, "needs_readback");
	assert.equal(answer(pending, { choice: "raise", via: "voice", confirmed: true, utterance: "네" }, { now: NOW, policy: DEFAULT_POLICY }).ok, true);
	assert.equal(
		answer(p, { choice: "raise", via: "voice", confirmed: true, utterance: "네" }, { now: NOW, policy: DEFAULT_POLICY }).code,
		"needs_readback",
	);
});

test("an answer with no listed choice and no text decides nothing on any channel", () => {
	const p = proposal();
	for (const via of ["screen", "keyboard", "voice"]) {
		for (const input of [{}, { text: "   " }, { choice: "nope" }, { choice: "" }]) {
			const out = answer(p, { ...input, via, tap: true }, { now: NOW, policy: DEFAULT_POLICY });
			assert.deepEqual([out.ok, out.code], [false, "bad_choice"], `${via} ${JSON.stringify(input)}`);
		}
	}
	assert.equal(answer(p, { text: "내일 다시", via: "screen" }, { now: NOW, policy: DEFAULT_POLICY }).ok, true);
});

test("a screen answer is accepted at once", () => {
	const p = proposal();
	const accepted = answer(p, { choice: "wait", via: "screen" }, { now: NOW, policy: DEFAULT_POLICY });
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
	const auto = addRevision(proposal(AUTO_EFFECT), { form: "default-veto", text: "veto text", speakable: "veto speech" }, HEAD);
	const shown = markShown(auto, { at: NOW, via: "push" });
	const vetoMin = 60;
	assert.equal(expireDefault(shown, { nowMs: NOW + vetoMin * MINUTE - 1, vetoMin }).state, "open");
	const expired = expireDefault(shown, { nowMs: NOW + vetoMin * MINUTE, vetoMin });
	assert.equal(expired.state, "accepted");
	assert.equal(expired.answers.length, 1);
	assert.equal(expired.answers[0].via, "default");
	assert.equal(expired.answers[0].choice, "raise");
	assert.equal(expired.answers[0].revision, 2);

	const owner = addRevision(proposal(OWNER_EFFECT), { form: "default-veto", text: "veto", speakable: "veto" }, HEAD);
	const ownerShown = markShown(owner, { at: NOW, via: "push" });
	assert.equal(expireDefault(ownerShown, { nowMs: NOW + 10 * vetoMin * MINUTE, vetoMin }).state, "open");

	const full = markShown(proposal(AUTO_EFFECT), { at: NOW, via: "push" });
	assert.equal(expireDefault(full, { nowMs: NOW + 10 * vetoMin * MINUTE, vetoMin }).state, "open");
	const unshown = addRevision(proposal(AUTO_EFFECT), { form: "default-veto", text: "t", speakable: "s" }, HEAD);
	assert.equal(expireDefault(unshown, { nowMs: NOW + 10 * vetoMin * MINUTE, vetoMin }).state, "open");
});

const DEPS = { now: NOW, policy: DEFAULT_POLICY };

test("an answer from any channel but screen or keyboard is read back first", () => {
	for (const via of [undefined, "push", "phone"]) {
		const result = answer(proposal(), { choice: "raise", via }, DEPS);
		assert.equal(result.code, "needs_readback", `${via}`);
		assert.equal(result.proposal.state, "open");
		assert.equal(result.proposal.pendingAnswer.choice, "raise");
	}
	assert.equal(answer(proposal(), { choice: "raise", via: "keyboard" }, DEPS).ok, true);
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

test("a confirmation must carry the text that was read back", () => {
	const pending = answer(proposal(), { text: "raise to ten", via: "voice" }, DEPS).proposal;
	const confirmed = { via: "voice", confirmed: true, utterance: "네" };
	assert.equal(answer(pending, { ...confirmed, text: "raise to ninety" }, DEPS).code, "needs_readback");
	assert.equal(answer(pending, confirmed, DEPS).code, "bad_choice");
	const accepted = answer(pending, { ...confirmed, text: "raise to ten" }, DEPS);
	assert.equal(accepted.proposal.answers[0].text, "raise to ten");
});

test("a settled proposal takes no answer and no postponement", () => {
	for (const state of ["accepted", "rejected", "superseded"]) {
		const p = { ...proposal(), state };
		const before = structuredClone(p);
		assert.deepEqual(answer(p, { choice: "wait", via: "screen" }, DEPS), { ok: false, code: "bad_state" }, state);
		assert.throws(() => later(p, {}, { nowMs: NOW, policy: DEFAULT_POLICY }), (error) => error.code === "bad_state", state);
		assert.deepEqual(p, before);
	}
	const parked = { ...proposal(), state: "parked" };
	assert.equal(answer(parked, { choice: "wait", via: "screen" }, DEPS).ok, true);
	assert.equal(later(parked, {}, { nowMs: NOW, policy: DEFAULT_POLICY }).state, "parked");
});

function vetoProposal() {
	return addRevision(proposal(AUTO_EFFECT), { form: "default-veto", text: "veto", speakable: "veto" }, HEAD);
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

test("a spoken answer with a choice and free text reads both back", () => {
	const proposal = {
		v: 1, id: "p-261208-readbk", family: "ask", org: "acme", workId: null, question: "q",
		options: [{ value: "raise", label: "raise the cap" }],
		effect: { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true },
		class: "auto", asked: "owner", pendingAnswer: null, state: "open",
		revisions: [{ n: 1, form: "full", text: "t", speakable: "s", shown: [] }],
		silence: { guess: "unknown", signals: [] }, nextAt: null, answers: [],
	};
	const first = answer(proposal, { choice: "raise", text: "to ninety a week", via: "voice" }, DEPS);
	assert.equal(first.code, "needs_readback");
	assert.ok(first.readback.includes("raise the cap"));
	assert.ok(first.readback.includes("to ninety a week"));
});
