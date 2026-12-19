import test from "node:test";
import assert from "node:assert/strict";
import { checkActor, docketFacts, proxyDecision, VERBS_BY_ACTOR } from "../src/org/chief.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { PROFILE_LIMITS } from "../src/org/proactive.mjs";

const NOW = Date.UTC(2026, 11, 9, 3, 0, 0);
const CHIEF = { kind: "chief", personaId: "chief" };
const HEAD = { kind: "head", personaId: "head-a" };
const ROLE = { kind: "role", personaId: "role-a" };
const CONSULTANT = { kind: "consultant", personaId: "advisor" };
const OWNER = { kind: "owner", personaId: null };
const SYSTEM = { kind: "system", personaId: null };
/** Every condition satisfied, so that only the actor kind can refuse. */
const ALL = {
	isAssignee: true,
	isHead: true,
	isDocketPersona: true,
	proposalClass: "auto",
	asked: "chief",
	family: "ask",
	approve: false,
	defaultExpiry: true,
	personaBudget: true,
	withinOrgBudget: true,
};

function persona(id, org, extra = {}) {
	return {
		id,
		org,
		kind: "role",
		name: `name of ${id}`,
		role: "analyst",
		mission: `mission of ${id}`,
		owns: [`owns of ${id}`],
		notOwns: [],
		budget: { period: "week", usd: 25 },
		state: "active",
		predecessors: [],
		successors: [],
		...extra,
	};
}

const REGISTRY = {
	v: 1,
	orgs: [
		{ id: "acme", name: "Acme", headId: "head-a", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null },
		{ id: "zeta", name: "Zeta", headId: "head-z", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null },
	],
	personas: [
		persona("chief", "office", { kind: "chief" }),
		persona("head-a", "acme", { kind: "head" }),
		persona("role-a", "acme", { predecessors: ["role-old", "role-z"] }),
		persona("role-old", "acme", { state: "retired", successors: ["role-a"] }),
		persona("head-z", "zeta", { kind: "head" }),
		persona("role-z", "zeta", { successors: ["role-a"] }),
	],
	bannedNames: [],
};

const USAGE = { personas: { "role-a": 21 }, orgs: {} };

const ITEM = {
	id: "w-261209-aaaaaa",
	org: "acme",
	title: "title",
	body: "body",
	why: "why",
	doneWhen: ["first", "second"],
	due: "2026-12-11T09:00:00+09:00",
	requested: "role-a",
	assignee: "role-a",
	state: "check",
	report: {
		summary: "summary",
		speakable: "speakable",
		evidence: [{ kind: "file", ref: "a.txt" }, { kind: "url", ref: "b" }],
		doneWhen: [{ criterion: "first", met: true, evidence: "a.txt" }, { criterion: "second", met: false, evidence: null }],
		asks: [],
	},
};

function proposal(extra = {}) {
	return {
		v: 1,
		id: "p-261209-aaaaaa",
		family: "ask",
		org: "acme",
		workId: ITEM.id,
		question: "question",
		options: [{ value: "yes", label: "label yes", rec: true }],
		effect: { kind: "plain", reversible: "yes", withinGoal: true, withinBudget: true },
		class: "auto",
		asked: "chief",
		state: "open",
		revisions: [{ n: 1, form: "full", text: "text", speakable: "speakable", shown: [] }],
		answers: [],
		...extra,
	};
}

const proxy = (extra = {}, { item = ITEM, usage = USAGE, choice = "yes" } = {}) =>
	proxyDecision({ item, proposal: proposal(extra), choice, reason: "reason", registry: REGISTRY, usage }, DEFAULT_POLICY);

test("VERBS_BY_ACTOR lists the actor kinds of the Contracts for every verb", () => {
	const table = {
		owner: "registry.init registry.addRemote registry.rename registry.update persona.hire persona.fire team.add team.rename team.remove startup.resume work.draft work.revise work.confirm work.cancel work.heard work.open reminder.heard proposal.later proposal.signal topic.move calendar.sync policy.set kernel.resume owner.forget inquiry.open inquiry.heard",
		"owner head": "goal.set goal.remove calendar.put calendar.remove budget.set",
		system: "work.route work.deliver work.remind work.overdue work.reassign work.join proposal.reopen calendar.import docket.create docket.launched docket.fail inquiry.expire inquiry.noticed",
		head: "work.assign work.split work.check",
		"head role": "work.ack work.progress work.coord work.report proposal.revise",
		"chief head role": "work.note",
		"chief consultant head role": "docket.done",
		"chief owner": "consultant.hire",
		consultant: "plan.propose",
		"chief system": "work.demand week.place",
		"chief owner system": "work.decide proposal.answer",
		"chief head owner system": "work.hold work.resume",
		"head role system": "proposal.open",
		"owner system": "proposal.shown improve.run improve.rollback kernel.pause telemetry.record",
		chief: "proposal.escalate survey.report owner.learn inquiry.answer inquiry.progress",
		"chief consultant head owner role": "persona.skills",
	};
	const expected = Object.fromEntries(
		Object.entries(table).flatMap(([kinds, verbs]) => verbs.split(" ").map((verb) => [verb, kinds.split(" ").sort()])),
	);
	const actual = Object.fromEntries(Object.entries(VERBS_BY_ACTOR).map(([verb, rules]) => [verb, Object.keys(rules).sort()]));
	assert.deepEqual(actual, expected);
});

for (const [verb, allowed] of [
	["owner.learn", [CHIEF]], ["owner.forget", [OWNER]], ["week.place", [CHIEF, SYSTEM]],
]) {
	test(`${verb} authorizes only its specified actors`, () => {
		for (const actor of [CHIEF, OWNER, SYSTEM, HEAD, ROLE, CONSULTANT]) {
			assert.equal(checkActor(verb, actor, {}), allowed.includes(actor) ? true : "forbidden", actor.kind);
		}
	});
}

test("the chief may hire a consultant but not a role", () => {
	assert.equal(checkActor("consultant.hire", CHIEF, {}), true);
	assert.equal(checkActor("persona.hire", CHIEF, ALL), "forbidden");
});

test("heads and roles may not hire roles or consultants", () => {
	for (const actor of [HEAD, ROLE]) {
		for (const verb of ["persona.hire", "consultant.hire"]) assert.equal(checkActor(verb, actor, ALL), "forbidden");
	}
});

test("only the consultant proposes a plan and only the chief files a survey", () => {
	for (const actor of [OWNER, CHIEF, CONSULTANT, HEAD, ROLE, SYSTEM]) {
		assert.equal(checkActor("plan.propose", actor, {}), actor === CONSULTANT ? true : "forbidden");
		assert.equal(checkActor("survey.report", actor, {}), actor === CHIEF ? true : "forbidden");
	}
});

test("a consultant may finish only its own docket", () => {
	assert.equal(checkActor("docket.done", CONSULTANT, { isDocketPersona: true }), true);
	assert.equal(checkActor("docket.done", CONSULTANT, { isDocketPersona: false }), "forbidden");
});

test("the system cannot open an orgplan and only the owner may answer it", () => {
	const orgplan = { ...ALL, family: "orgplan", proposalClass: "owner", asked: "owner" };
	assert.equal(checkActor("proposal.open", SYSTEM, orgplan), "forbidden");
	for (const actor of [OWNER, CHIEF, CONSULTANT, HEAD, ROLE, SYSTEM]) {
		assert.equal(checkActor("proposal.answer", actor, orgplan), actor === OWNER ? true : "forbidden");
	}
});

test("the chief does no concrete work and drafts no proposals", () => {
	for (const verb of ["work.report", "work.assign", "proposal.revise", "proposal.open"]) {
		assert.equal(checkActor(verb, CHIEF, ALL), "forbidden", verb);
	}
	assert.equal(checkActor("proposal.escalate", CHIEF, ALL), true);
});

test("a role assigns nothing and an unknown verb is refused", () => {
	assert.equal(checkActor("work.assign", ROLE, ALL), "forbidden");
	assert.equal(checkActor("work.nothing", OWNER, ALL), "forbidden");
	assert.equal(checkActor("constructor", OWNER, ALL), "forbidden");
});

test("each condition refuses when its part of the context is missing", () => {
	const cases = [
		["work.assign", HEAD, { isHead: false }],
		["goal.set", HEAD, { isHead: false }],
		["work.report", ROLE, { isAssignee: false }],
		["work.report", HEAD, { isAssignee: false }],
		["work.note", HEAD, { isHead: false }],
		["docket.done", ROLE, { isDocketPersona: false }],
		["work.decide", CHIEF, { proposalClass: "owner" }],
		["work.decide", SYSTEM, { proposalClass: "owner" }],
		["proposal.answer", CHIEF, { proposalClass: "owner" }],
		["proposal.answer", CHIEF, { asked: "owner" }],
		["proposal.answer", SYSTEM, { defaultExpiry: false }],
		["proposal.open", ROLE, { family: "hire" }],
		["proposal.open", ROLE, { isAssignee: false }],
		["proposal.revise", ROLE, { isAssignee: false }],
		["proposal.open", HEAD, { family: "goal" }],
		["proposal.open", HEAD, { isHead: false }],
		["budget.set", HEAD, { personaBudget: false }],
		["budget.set", HEAD, { withinOrgBudget: false }],
	];
	for (const [verb, actor, missing] of cases) {
		assert.equal(checkActor(verb, actor, ALL), true, `${verb} ${actor.kind}`);
		assert.equal(checkActor(verb, actor, { ...ALL, ...missing }), "forbidden", `${verb} ${actor.kind} ${JSON.stringify(missing)}`);
	}
	assert.equal(checkActor("registry.hirePropose", HEAD, { ...ALL, approve: true }), "forbidden");
	assert.equal(checkActor("work.decide", OWNER, { proposalClass: "owner" }), true);
});

test("system opens a proposal of family ask and budget but not structure", () => {
	assert.equal(checkActor("proposal.open", SYSTEM, { family: "ask" }), true);
	assert.equal(checkActor("proposal.open", SYSTEM, { family: "budget" }), true);
	for (const family of ["hire", "retire", "merge", "succession"]) assert.equal(checkActor("proposal.open", SYSTEM, { family }), "forbidden");
});

test("a reversible in-goal in-budget effect is answered by the chief and reported afterwards", () => {
	const result = proxy();
	assert.equal(result.ok, true);
	assert.deepEqual(result.command.actor, CHIEF);
	assert.equal(result.command.verb, "proposal.answer");
	assert.equal(typeof result.command.commandId, "string");
	const { proposalId, choice, via, reason } = result.command.args;
	assert.deepEqual([proposalId, choice, via, reason], ["p-261209-aaaaaa", "yes", "proxy", "reason"]);
	const { kind, org, from, workId, card } = result.afterReport;
	assert.deepEqual([kind, org, from.personaId, workId, result.afterReport.proposalId], ["reminder", "acme", "chief", ITEM.id, proposalId]);
	assert.ok(result.afterReport.speakable.length > 0);
	assert.deepEqual(card.lines, ["label yes", "reason"]);
});

test("an effect that needs the owner is not proxied", () => {
	for (const effect of [{ kind: "spend" }, { reversible: "unknown" }, { withinGoal: false }]) {
		assert.deepEqual(proxy({ effect: { ...proposal().effect, ...effect } }), { ok: false, code: "needs_owner" }, JSON.stringify(effect));
	}
});

test("the current budget level decides, not the stored flag", () => {
	const stopped = [
		{ personas: {}, orgs: { acme: 100 } },
		{ personas: { "role-a": 25 }, orgs: {} },
	];
	for (const usage of stopped) assert.deepEqual(proxy({}, { usage }), { ok: false, code: "needs_owner" });
	assert.equal(proxy({ workId: null }, { item: null }).ok, true);
	assert.equal(proxy({ workId: null }, { item: null, usage: stopped[0] }).ok, false);
});

test("a proposal that already belongs to the owner is not proxied, whatever the budget now says", () => {
	const owners = [
		{ class: "owner", asked: "owner", effect: { ...proposal().effect, withinBudget: false } },
		{ class: "owner", asked: "chief" },
		{ class: "auto", asked: "owner" },
	];
	for (const extra of owners) {
		assert.deepEqual(proxy(extra, { usage: { personas: {}, orgs: {} } }), { ok: false, code: "needs_owner" }, JSON.stringify(extra));
	}
	assert.deepEqual(proxy(owners[0], { choice: "nothing" }), { ok: false, code: "needs_owner" });
});

test("a choice that is not one of the options is refused", () => {
	for (const choice of ["nothing", "label yes", undefined]) {
		const result = proxyDecision(
			{ item: ITEM, proposal: proposal(), choice, reason: "reason", registry: REGISTRY, usage: USAGE },
			DEFAULT_POLICY,
		);
		assert.deepEqual(result, { ok: false, code: "bad_choice" }, `${choice}`);
	}
});

function context(kind, extra = {}) {
	return {
		docket: { kind, org: "acme", personaId: "head-a", subject: { type: "work", id: ITEM.id }, facts: {}, ...extra },
		registry: REGISTRY,
		usage: USAGE,
		running: { "role-a": 2, "role-z": 1 },
		item: ITEM,
		events: [
			{ seq: 1, workId: ITEM.id, type: "coord_requested", data: { need: "need", reason: "reason" } },
			{ seq: 2, workId: ITEM.id, type: "demand", data: { to: "head-a", defect: "stale", want: "want" } },
		],
		reworkRounds: 2,
		goals: [{ id: "g1", title: "goal one" }, { id: "g2", title: "goal two" }],
		policy: DEFAULT_POLICY,
	};
}

const facts = (kind, extra, more = {}) => docketFacts(kind, { ...context(kind, extra), ...more });

const STARTUP_REGISTRY = {
	orgs: [
		{ ...REGISTRY.orgs[0], private: true },
		{ id: "remote", name: "Remote", headId: null, finalGoals: [], budget: null, remote: { pc: "other" } },
	],
	personas: [
		persona("chief", "office", { kind: "chief", model: null, thinking: "high" }),
		persona("advisor", "office", { kind: "consultant", model: "decide-model", thinking: "xhigh" }),
		persona("old", "office", { kind: "consultant", state: "retired" }),
	],
	bannedNames: ["Banned"],
};
const CONSULT_CONTEXT = {
	registry: STARTUP_REGISTRY,
	survey: { id: "s-261209-aaaaaa", report: { summary: "Recent work" } },
	modelOptions: { models: ["decide-model"], thinkingLevels: ["high", "xhigh"] },
	limits: { teams: 8 },
	previous: { proposalId: "p-261209-bbbbbb", revision: 1, choice: "reject", ownerText: null, plan: { v: 1 } },
	presets: [{ id: "head", name: "리더", for: "팀 리더", skills: ["work-routing"] }],
};

test("survey facts carry observation, threads and the current local roster", () => {
	const observe = { at: NOW, recent: { projects: [{ name: "Acme" }] }, routine: { ownerMessages: 1, table: [[1]] } };
	const threads = [{ title: "Open thread", product: "Acme", status: "open", at: NOW }];
	const docket = { facts: { epoch: 2, round: 3 } };
	const expected = {
		epoch: 2, round: 3, observedAt: NOW, recent: observe.recent, routine: observe.routine, threads,
		screens: [], owner: { routine: [] },
		roster: { teams: 1, personas: [
			{ id: "chief", kind: "chief", name: "name of chief" },
			{ id: "advisor", kind: "consultant", name: "name of advisor" },
		] },
	};
	assert.deepEqual(facts("survey", docket, { registry: STARTUP_REGISTRY, observe, threads }), expected);
	assert.deepEqual(facts("survey", docket, { registry: STARTUP_REGISTRY, observe: null, threads }), {
		...expected, observedAt: null, recent: null, routine: null,
	});
});

test("consult facts project the registry and carry survey, policy and previous plan", () => {
	const [chief, advisor] = STARTUP_REGISTRY.personas;
	const projected = (p) => ({
		id: p.id, org: p.org, kind: p.kind, name: p.name, role: p.role, mission: p.mission,
		owns: p.owns, model: p.model, thinking: p.thinking, budget: p.budget,
	});
	assert.deepEqual(facts("consult", {}, CONSULT_CONTEXT), {
		survey: CONSULT_CONTEXT.survey,
		registry: { orgs: [REGISTRY.orgs[0], STARTUP_REGISTRY.orgs[1]], personas: [projected(chief), projected(advisor)], bannedNames: ["Banned"] },
		seeds: DEFAULT_POLICY.budget.seeds, models: CONSULT_CONTEXT.modelOptions,
		limits: CONSULT_CONTEXT.limits, previous: CONSULT_CONTEXT.previous, presets: CONSULT_CONTEXT.presets,
		owner: { routine: [], preferences: [], corrections: [], channels: [] },
	});
	assert.equal(facts("consult", {}, { ...CONSULT_CONTEXT, survey: null, previous: null }).survey, null);
	assert.equal(facts("consult", {}, { ...CONSULT_CONTEXT, survey: null, previous: null }).previous, null);
});

const OWNER_CONTEXT = {
	routine: { known: true, lines: ["Owner routine sample"], quiet: [false], channels: [{ id: "studio", total: 7, activeDays: 7, hours: [true], weekdays: [true] }] },
	sources: [{ id: "studio", kind: "screen-here", state: "ok", reason: null }],
	profile: {
		preferences: [{ text: "Focus blocks", evidence: ["session one"] }],
		corrections: [{ text: "No early calls", evidence: ["session two"] }],
		forgotten: ["Old habit"],
	},
};
const SCREEN = { id: "studio", apps: [{ name: "Editor", count: 2 }], hours: [2] };

test("profile facts describe the observation, routine, sources and profile", () => {
	const day = "2026-12-09";
	const summary = { at: NOW, recent: { projects: [{ name: "Acme" }] }, screens: [SCREEN] };
	assert.deepEqual(facts("profile", { facts: { day, materialAt: NOW - 1 } }, { summary, owner: OWNER_CONTEXT }), {
		day, observedAt: NOW, recent: summary.recent, screens: [SCREEN],
		routine: OWNER_CONTEXT.routine, sources: OWNER_CONTEXT.sources, profile: OWNER_CONTEXT.profile, limits: PROFILE_LIMITS,
	});
});

test("observer facts project screen and source rows without leaking extra keys", () => {
	const extra = { window: "fixture", url: "fixture", argv: ["fixture"], table: [[999999]] };
	const summary = { screens: [{ ...SCREEN, ...extra, apps: [{ ...SCREEN.apps[0], ...extra }] }] };
	const owner = {
		...OWNER_CONTEXT,
		routine: { ...OWNER_CONTEXT.routine, channels: OWNER_CONTEXT.routine.channels.map((channel) => ({ ...channel, ...extra })) },
		sources: [{ ...OWNER_CONTEXT.sources[0], ...extra }],
	};
	for (const kind of ["profile", "survey"]) {
		const output = facts(kind, {}, { summary, owner });
		assert.deepEqual(output.screens, [SCREEN], kind);
		assert.doesNotMatch(JSON.stringify(output), /"(window|url|argv|table)"|999999/, kind);
	}
	assert.deepEqual(facts("profile", {}, { summary, owner }).sources, OWNER_CONTEXT.sources);
});

test("weekplan facts carry goals, limits, proposal and current slots in the policy offset", () => {
	const week = { key: "2026-12-07", start: NOW, end: NOW + 7 * 86400000 };
	const slot = { org: "acme", goalId: "w1", title: "Quiet planning", start: NOW, end: NOW + 1800000 };
	const displaySlot = { ...slot, start: "2026-12-09T12:00:00.000+09:00", end: "2026-12-09T12:30:00.000+09:00" };
	const goal = { org: slot.org, id: slot.goalId, title: slot.title, ownerMinutes: 60, channel: "studio", due: slot.end, weight: 1 };
	const unplaced = [{ org: slot.org, goalId: slot.goalId, title: slot.title, minutes: 30, reason: "no_time" }];
	const limits = { minutesPerDay: 90, slotMinutes: 30 };
	const busy = [{ start: new Date(NOW).toISOString(), end: slot.end, title: "Meeting" }];
	const result = facts("weekplan", { facts: { reason: "changed" } }, {
		owner: OWNER_CONTEXT, week, limits, busy, proposal: { placements: [slot], unplaced },
		goals: [goal, { ...goal, id: "w2", due: null }], current: [{ ...slot, start: new Date(NOW).toISOString(), id: "own-a" }], tz: "+09:00",
	});
	assert.deepEqual(result, {
		week: { key: week.key, start: displaySlot.start, end: "2026-12-16T12:00:00.000+09:00" },
		reason: "changed", limits, goals: [
			{ ...goal, orgName: "Acme", due: displaySlot.end }, { ...goal, id: "w2", orgName: "Acme", due: null },
		],
		routine: { known: true, lines: OWNER_CONTEXT.routine.lines },
		busy: [{ start: displaySlot.start, end: displaySlot.end, title: busy[0].title }],
		proposal: { placements: [displaySlot], unplaced }, current: [displaySlot],
		preferences: ["Focus blocks"], corrections: ["No early calls"],
	});
});

test("survey facts include screen aggregates and owner routine lines", () => {
	const result = facts("survey", {}, { summary: { screens: [SCREEN] }, owner: OWNER_CONTEXT });
	assert.deepEqual({ screens: result.screens, owner: result.owner }, { screens: [SCREEN], owner: { routine: OWNER_CONTEXT.routine.lines } });
});

for (const kind of ["consult", "revise"]) {
	test(`${kind} orgplan facts carry only the owner profile texts, routine lines and channel ids`, () => {
		const result = facts(kind, { facts: { revision: 1 } }, {
			...CONSULT_CONTEXT, owner: OWNER_CONTEXT, proposal: proposal({ family: "orgplan" }),
		});
		assert.deepEqual(result.owner, {
			routine: OWNER_CONTEXT.routine.lines, preferences: ["Focus blocks"], corrections: ["No early calls"], channels: ["studio"],
		});
	});
}

test("orgplan revise facts carry the plan and owner text; head revise facts are unchanged", () => {
	const plan = { v: 1, teams: [] };
	const current = proposal({ family: "orgplan", plan, answers: [
		{ choice: "revise", text: "first answer", revision: 1 },
		{ choice: "revise", text: "second answer", revision: 2 },
	] });
	const docket = { proposalId: current.id, facts: { epoch: 1, round: 2, revision: 2 } };
	assert.deepEqual(facts("revise", docket, { ...CONSULT_CONTEXT, proposal: current }), {
		...facts("consult", {}, CONSULT_CONTEXT), proposalId: current.id, revision: 2, plan, ownerText: "second answer",
	});
	const other = proposal();
	assert.deepEqual(facts("revise", { facts: { form: "short", defect: "too_long", want: "shorter" } }, { proposal: other }), {
		proposal: other, form: "short", silence: "too_long", want: "shorter",
	});
});

function answered(n, extra = {}, via = "screen") {
	return proposal({
		id: `p-261209-${String(n).padStart(6, "0")}`,
		question: `question ${n}`,
		answers: [{ choice: `choice ${n}`, text: null, via, at: NOW + n, revision: 1 }],
		...extra,
	});
}

const HISTORY = [
	...Array.from({ length: 22 }, (_, n) => answered(n)),
	answered(30, {}, "proxy"),
	answered(31, {}, "default"),
	answered(32, { family: "conflict", question: "zeta slot" }),
	answered(33, { org: "zeta", question: "zeta question", workId: "w-261209-zzzzzz" }),
];

const everyKind = () => ({
	onboard: facts("onboard", { personaId: "role-a", subject: { type: "persona", id: "role-a" } }),
	route: facts("route"),
	check: facts("check"),
	coord: facts("coord"),
	demand: facts("demand", { facts: { eventSeq: 2 } }),
	revise: facts("revise", { facts: { form: "short", defect: "too_long", want: "want" } }, { proposal: proposal() }),
	decide: facts("decide", {}, { proposal: proposal(), proposals: HISTORY }),
});

test("docketFacts of one organization holds nothing of another", () => {
	for (const [kind, result] of Object.entries(everyKind())) {
		assert.doesNotMatch(JSON.stringify(result), /zeta|head-z|role-z|w-261209-zzzzzz/, kind);
	}
});

test("route, coord and demand facts list the active personas with what each owns", () => {
	const all = everyKind();
	for (const kind of ["route", "coord", "demand"]) {
		const { personas } = all[kind];
		assert.deepEqual(personas.map((entry) => entry.id), ["head-a", "role-a"], kind);
		assert.deepEqual(personas[1].owns, ["owns of role-a"], kind);
		assert.deepEqual([personas[1].budgetLevel, personas[1].running, personas[0].running], ["warn", 2, 0], kind);
	}
	assert.equal(all.route.work.requested, "role-a");
	assert.deepEqual(all.route.work.doneWhen, ITEM.doneWhen);
	assert.deepEqual(all.coord.request, { need: "need", reason: "reason" });
	assert.deepEqual([all.demand.subject.type, all.demand.subject.id, all.demand.defect, all.demand.want], ["work", ITEM.id, "stale", "want"]);
});

test("onboard, check, revise and decide facts carry what each session acts on", () => {
	const all = everyKind();
	assert.equal(all.onboard.persona.id, "role-a");
	assert.deepEqual(all.check.report, ITEM.report);
	assert.equal(all.check.reworkRounds, 2);
	assert.deepEqual([all.revise.proposal.revisions.length, all.revise.form, all.revise.silence], [1, "short", "too_long"]);
	assert.deepEqual(all.decide.proposal.options, proposal().options);
	assert.deepEqual(all.decide.proposal.effect, proposal().effect);
	assert.deepEqual(all.decide.decision, DEFAULT_POLICY.decision);
	assert.deepEqual(all.decide.ownerAnswers.map((entry) => entry.choice), Array.from({ length: 20 }, (_, n) => `choice ${n + 2}`));
});

test("a demand on the organization carries the sweep's defect and its measurements", () => {
	const subject = { type: "org", id: "acme" };
	const idle = facts("demand", { subject, facts: { defect: "idle", goals: ["g2"] } });
	assert.deepEqual([idle.subject.type, idle.subject.id, idle.defect], ["org", "acme", "idle"]);
	assert.deepEqual(idle.goals.map((goal) => goal.id), ["g2"]);
	const measured = { defect: "budget", scope: { type: "persona", id: "role-a" }, ratio: 0.84, period: NOW };
	const budget = facts("demand", { subject, facts: measured });
	assert.deepEqual([budget.defect, budget.scope, budget.ratio, budget.period], ["budget", measured.scope, 0.84, NOW]);
	assert.equal(budget.personas.length, 2);
});

test("route facts carry the organization's open goals", () => {
	const goals = [
		{ id: "g1", title: "goal one", period: "week", weight: 3, state: "open", target: null, due: null, parent: null },
		{ id: "g2", title: "goal two", period: "year", weight: 5, state: "met", target: null, due: null, parent: null },
	];
	assert.deepEqual(facts("route", {}, { goals }).goals, [{ id: "g1", title: "goal one", period: "week", weight: 3 }]);
});
