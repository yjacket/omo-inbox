import { level } from "./budget.mjs";
import { earlierInquiries, inquiryLimits } from "./inquiry.mjs";
import { localIso } from "./ownerweek.mjs";
import { classify } from "./policy.mjs";
import { PROFILE_LIMITS } from "./proactive.mjs";
import { isStructureDecision, optionsOf } from "./proposals.mjs";

/**
 * Who may run which command, the chief's proxy decisions and the facts a docket
 * session works from (plan todo 21). Pure: the caller supplies the records.
 */

const OWNER_ANSWERS_SHOWN = 20;
const NOT_OWNER_VIAS = new Set(["proxy", "default"]);

const always = () => true;
const ownOrg = (context) => context.isHead === true;
const assignee = (context) => context.isAssignee === true;
const docketPersona = (context) => context.isDocketPersona === true;
const self = (context) => context.isSelf === true;
const autoClass = (context) => context.proposalClass === "auto";
const askFamily = (context) => context.family === "ask";

const OWNER = { owner: always };
const SYSTEM = { system: always };
const OWNER_SYSTEM = { owner: always, system: always };
const OWNER_HEAD = { owner: always, head: ownOrg };
const HEAD = { head: ownOrg };
const ASSIGNEE = { role: assignee, head: assignee };
const HOLD = { owner: always, head: ownOrg, chief: always, system: always };

/** verb -> {actor kind: condition on the context}; a kind that is not listed may not run the verb. */
export const VERBS_BY_ACTOR = {
	"registry.init": OWNER,
	"registry.addRemote": OWNER,
	"registry.rename": OWNER,
	"registry.update": OWNER,
	"persona.hire": OWNER,
	"persona.fire": OWNER,
	"persona.skills": { owner: always, chief: self, head: self, role: self, consultant: self },
	"survey.report": { chief: always },
	"consultant.hire": { owner: always, chief: always },
	"plan.propose": { consultant: always },
	"team.add": OWNER,
	"team.rename": OWNER,
	"team.remove": OWNER,
	"startup.resume": OWNER,
	"work.draft": OWNER,
	"work.revise": OWNER,
	"work.confirm": OWNER,
	"work.cancel": OWNER,
	"work.route": SYSTEM,
	"work.deliver": SYSTEM,
	"work.remind": SYSTEM,
	"work.overdue": SYSTEM,
	"work.reassign": SYSTEM,
	"work.join": SYSTEM,
	"work.assign": HEAD,
	"work.split": HEAD,
	"work.check": HEAD,
	"work.ack": ASSIGNEE,
	"work.progress": ASSIGNEE,
	"work.coord": ASSIGNEE,
	"work.report": ASSIGNEE,
	"work.note": { head: ownOrg, role: always, chief: always },
	"work.demand": { chief: always, system: always },
	"work.heard": OWNER,
	"work.open": OWNER,
	"reminder.heard": OWNER,
	"work.decide": { owner: always, chief: autoClass, system: autoClass },
	"work.hold": HOLD,
	"work.resume": HOLD,
	"proposal.open": { head: (context) => ownOrg(context) && askFamily(context), role: (context) => assignee(context) && askFamily(context), system: (context) => context.family !== "orgplan" && !isStructureDecision(context.family) },
	"proposal.revise": { head: ownOrg, role: assignee },
	"proposal.answer": {
		owner: always,
		chief: (context) => context.family !== "orgplan" && autoClass(context) && context.asked === "chief",
		system: (context) => context.family !== "orgplan" && context.defaultExpiry === true,
	},
	"proposal.later": OWNER,
	"proposal.signal": OWNER,
	"proposal.shown": OWNER_SYSTEM,
	"proposal.reopen": SYSTEM,
	"proposal.escalate": { chief: always },
	"topic.move": OWNER,
	"goal.set": OWNER_HEAD,
	"goal.remove": OWNER_HEAD,
	"owner.learn": { chief: always },
	"owner.forget": OWNER,
	"week.place": { chief: always, system: always },
	"calendar.put": OWNER_HEAD,
	"calendar.remove": OWNER_HEAD,
	"calendar.import": SYSTEM,
	"calendar.sync": OWNER,
	"budget.set": {
		owner: always,
		head: (context) => ownOrg(context) && context.personaBudget === true && context.withinOrgBudget === true,
	},
	"policy.set": OWNER,
	"improve.run": OWNER_SYSTEM,
	"improve.rollback": OWNER_SYSTEM,
	"kernel.pause": OWNER_SYSTEM,
	"kernel.resume": OWNER,
	"inquiry.open": OWNER,
	"inquiry.answer": { chief: always },
	"inquiry.progress": { chief: always },
	"inquiry.expire": SYSTEM,
	"inquiry.heard": OWNER,
	"inquiry.noticed": SYSTEM,
	"docket.done": { chief: docketPersona, head: docketPersona, role: docketPersona, consultant: docketPersona },
	"docket.create": SYSTEM,
	"docket.launched": SYSTEM,
	"docket.fail": SYSTEM,
	"telemetry.record": OWNER_SYSTEM,
};

export function checkActor(verb, actor, context) {
	const rules = Object.hasOwn(VERBS_BY_ACTOR, verb) ? VERBS_BY_ACTOR[verb] : {};
	return Object.hasOwn(rules, actor.kind) && rules[actor.kind](context) ? true : "forbidden";
}

/** `item` is null for a proposal that names no work item. */
export function proxyDecision({ item, proposal, choice, reason, registry, usage }, policy) {
	if (proposal.class !== "auto" || proposal.asked !== "chief") return { ok: false, code: "needs_owner" };
	const scopes = [
		[usage.orgs, registry.orgs.find((org) => org.id === proposal.org)],
		[usage.personas, registry.personas.find((persona) => persona.id === item?.assignee)],
	];
	// The chief's office is no registered organization and an item may have no assignee yet.
	const withinBudget = scopes.every(([used, record]) => !record || level(used[record.id] ?? 0, record.budget.usd).level !== "stop");
	if (classify({ ...proposal.effect, withinBudget }, policy) !== "auto") return { ok: false, code: "needs_owner" };
	const option = optionsOf(proposal).find((entry) => entry.value === choice);
	if (!option) return { ok: false, code: "bad_choice" };
	const chief = registry.personas.find((persona) => persona.kind === "chief");
	const label = option.label ?? choice;
	const id = `proxy-${proposal.id}`;
	return {
		ok: true,
		command: {
			commandId: id,
			actor: { kind: "chief", personaId: chief.id },
			verb: "proposal.answer",
			args: { proposalId: proposal.id, choice, via: "proxy", reason },
		},
		afterReport: {
			id,
			kind: "reminder",
			org: proposal.org,
			from: { personaId: chief.id, name: chief.name },
			// The digest puts the sender's name in front; the decision comes first so that a clipped speech keeps it.
			speakable: `대신 정했습니다, 답은 ${label}. 질문: ${proposal.question}`,
			card: { title: proposal.question, lines: [label, reason].filter(Boolean), href: `/org#${proposal.id}` },
			workId: proposal.workId,
			proposalId: proposal.id,
		},
	};
}

const workFacts = ({ id, title, body, why, doneWhen, due, requested, assignee: holder, state }) =>
	({ id, title, body, why, doneWhen, due, requested, assignee: holder, state });

function activePersonas({ docket, registry, usage, running }) {
	return registry.personas
		.filter((persona) => persona.org === docket.org && persona.state === "active")
		.map(({ id, name, role, mission, owns, notOwns, budget }) => ({
			id,
			name,
			role,
			mission,
			owns,
			notOwns,
			budgetLevel: level(usage.personas[id] ?? 0, budget.usd).level,
			running: running[id] ?? 0,
		}));
}

const screenFacts = (summary) => (summary?.screens ?? []).map(({ id, apps, hours }) =>
	({ id, apps: apps.map(({ name, count }) => ({ name, count })), hours }));
const profileItems = (items) => (items ?? []).map(({ text, evidence }) => ({ text, evidence }));
const profileTexts = (owner) => ({
	preferences: (owner?.profile?.preferences ?? []).map(({ text }) => text),
	corrections: (owner?.profile?.corrections ?? []).map(({ text }) => text),
});
const routineFacts = (owner) => ({ known: owner?.routine?.known === true, lines: owner?.routine?.lines ?? [] });

function consultFacts({ survey, registry, policy, modelOptions, limits, previous, owner, presets }) {
	return {
		survey: survey ?? null,
		registry: {
			orgs: registry.orgs.map(({ id, name, headId, finalGoals, budget, remote }) =>
				({ id, name, headId, finalGoals, budget, remote })),
			personas: registry.personas.filter(({ state }) => state !== "retired")
				.map(({ id, org, kind, name, role, mission, owns, model, thinking, budget }) =>
					({ id, org, kind, name, role, mission, owns, model, thinking, budget })),
			bannedNames: registry.bannedNames,
		},
		seeds: policy.budget.seeds,
		models: modelOptions,
		limits,
		presets: presets ?? [],
		previous: previous ?? null,
		owner: {
			routine: owner?.routine?.lines ?? [],
			...profileTexts(owner),
			channels: (owner?.routine?.channels ?? []).map(({ id }) => id),
		},
	};
}

const FACTS = {
	inquiry({ docket, owner, dockets }) {
		const { intent, talk } = docket.facts;
		return {
			intent, talk, askedAt: docket.createdAt, limits: inquiryLimits(docket), earlier: earlierInquiries(docket, dockets),
			routine: routineFacts(owner), profile: profileTexts(owner),
		};
	},
	profile({ docket, summary, owner }) {
		return {
			day: docket.facts.day,
			observedAt: summary?.at ?? null,
			recent: summary?.recent ?? null,
			screens: screenFacts(summary),
			routine: {
				...routineFacts(owner),
				quiet: owner?.routine?.quiet ?? null,
				channels: (owner?.routine?.channels ?? []).map(({ id, total, activeDays, hours, weekdays }) =>
					({ id, total, activeDays, hours, weekdays })),
			},
			sources: (owner?.sources ?? []).map(({ id, kind, state, reason }) =>
				({ id, kind, state: state ?? "ok", reason: reason ?? null })),
			profile: {
				preferences: profileItems(owner?.profile?.preferences),
				corrections: profileItems(owner?.profile?.corrections),
				forgotten: owner?.profile?.forgotten ?? [],
			},
			limits: PROFILE_LIMITS,
		};
	},
	weekplan({ docket, registry, owner, week, goals, busy, proposal, current, limits, tz }) {
		const iso = (at) => localIso(typeof at === "string" ? Date.parse(at) : at, tz);
		const interval = ({ start, end }) => ({ start: iso(start), end: iso(end) });
		const placement = ({ org, goalId, title, start, end }) => ({ org, goalId, title, ...interval({ start, end }) });
		return {
			week: { key: week.key, ...interval(week) },
			reason: docket.facts.reason,
			limits: { minutesPerDay: limits.minutesPerDay, slotMinutes: limits.slotMinutes },
			goals: goals.map(({ org, id, title, ownerMinutes, channel, due, weight }) => ({
				org, orgName: registry.orgs.find((team) => team.id === org)?.name ?? org,
				id, title, ownerMinutes, channel, due: due == null ? null : iso(due), weight,
			})),
			routine: routineFacts(owner),
			busy: busy.map(({ start, end, title }) => ({ ...interval({ start, end }), title })),
			proposal: {
				placements: proposal.placements.map(placement),
				unplaced: proposal.unplaced.map(({ org, goalId, title, minutes, reason }) => ({ org, goalId, title, minutes, reason })),
			},
			current: current.map(placement),
			...profileTexts(owner),
		};
	},
	survey({ docket, observe, summary = observe, owner, threads, registry }) {
		const { epoch, round } = docket.facts;
		return {
			epoch,
			round,
			observedAt: summary?.at ?? null,
			recent: summary?.recent ?? null,
			// This PC's own message counts by weekday and hour (checklist B02); a screen source gives only the rows of `screens`.
			routine: summary?.routine ?? null,
			screens: screenFacts(summary),
			owner: { routine: owner?.routine?.lines ?? [] },
			threads: threads ?? [],
			roster: {
				teams: registry.orgs.filter(({ remote }) => remote == null).length,
				personas: registry.personas.filter(({ state }) => state === "active").map(({ id, kind, name }) => ({ id, kind, name })),
			},
		};
	},
	consult: consultFacts,
	onboard({ docket, registry }) {
		const { id, org, kind, name, role, mission, owns, notOwns, budget } =
			registry.personas.find((persona) => persona.id === docket.personaId);
		return {
			persona: { id, org, kind, name, role, mission, owns, notOwns, budget },
		};
	},
	route(context) {
		const goals = context.goals.filter((goal) => goal.state === "open").map(({ id, title, period, weight }) => ({ id, title, period, weight }));
		const work = workFacts(context.item);
		if (context.registry.personas.some(({ id, state }) => id === work.requested && state === "retired")) work.requested = null;
		return { work, personas: activePersonas(context), goals };
	},
	check({ item, reworkRounds }) {
		return { work: workFacts(item), report: item.report, reworkRounds };
	},
	coord(context) {
		const { item, events } = context;
		const { need, reason } = events.findLast((event) => event.workId === item.id && event.type === "coord_requested").data;
		return { work: workFacts(item), request: { need, reason }, personas: activePersonas(context) };
	},
	demand(context) {
		const { docket, registry, item, events, goals } = context;
		const personas = activePersonas(context);
		if (docket.subject.type === "work") {
			const { defect, want } = events.find((event) => event.seq === docket.facts.eventSeq).data;
			return { subject: { type: "work", ...workFacts(item) }, defect, want, personas };
		}
		const { id, name, finalGoals, budget } = registry.orgs.find((org) => org.id === docket.subject.id);
		// The sweep asks an organization with measurements, not with a sentence: budget scope or idle goal ids.
		const { defect, scope, ratio, period, goals: goalIds } = docket.facts;
		const measured = defect === "idle" ? { goals: goals.filter((goal) => goalIds.includes(goal.id)) } : { scope, ratio, period };
		return { subject: { type: "org", id, name, finalGoals, budget }, defect, want: null, ...measured, personas };
	},
	revise(context) {
		const { docket, proposal } = context;
		if (proposal?.family === "orgplan") {
			const { revision } = docket.facts;
			return {
				...consultFacts(context),
				proposalId: proposal.id,
				revision,
				plan: proposal.plan,
				ownerText: proposal.answers.findLast((answer) => answer.choice === "revise" && answer.revision === revision)?.text ?? null,
			};
		}
		const { form, defect, want } = docket.facts;
		return { proposal, form, silence: defect, want };
	},
	decide({ proposal, proposals, policy }) {
		// A conflict proposal quotes the other organization's schedule, so its answer stays out.
		const ownerAnswers = proposals
			.filter((other) => other.org === proposal.org && other.family !== "conflict")
			.flatMap(({ question, effect, answers }) =>
				answers
					.filter((entry) => !NOT_OWNER_VIAS.has(entry.via))
					.map(({ choice, text, at }) => ({ question, effectKind: effect.kind, choice, text, at })))
			.sort((left, right) => left.at - right.at)
			.slice(-OWNER_ANSWERS_SHOWN);
		return { proposal, decision: policy.decision, ownerAnswers };
	},
};

/**
 * Everything the docket's session needs without another read. `context` holds the
 * docket and registry, and per kind: usage and running ({personaId: count}) for a
 * persona list, item and events, reworkRounds, goals of the organization,
 * proposal, proposals and policy, or the start-up observation and plan context.
 */
export function docketFacts(kind, context) {
	return FACTS[kind](context);
}
