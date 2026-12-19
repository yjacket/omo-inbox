import { canLaunch, OVERALL_BUDGET_ID, periodStart } from "./budget.mjs";
import { tzOffsetMin } from "./policy.mjs";
import { answeredOption, isUnanswered, optionsOf } from "./proposals.mjs";
import { makeId } from "./store.mjs";

/**
 * Dispatch planner (plan todo 16). Pure: the caller supplies the records, the
 * policy, the time, a uuid maker and the two launcher observations, and applies
 * the returned actions in order.
 */

const OPEN_DOCKET = new Set(["queued", "launched"]);
const ENDED_DOCKET = new Set(["done", "failed"]);
const STUCK_LIMIT = 3;
const SAME_STATE_EVENTS = new Set(["delivered", "progress", "demand", "reminded", "overdue", "noted", "heard"]);
const ADDRESSED_EVENTS = new Set(["demand", "reminded", "noted"]);
// `reassigned` hands the item to a new session, so it restarts the count as an assign does.
const ANSWERING_EVENTS = new Set(["acked", "progress", "reported", "assigned", "reassigned"]);

const sameSubject = (a, b) => a.type === b.type && a.id === b.id;
const appliesTo = ({ kind, subject }, option) => option?.args?.kind === kind && option.args.subject && sameSubject(subject, option.args.subject);

function retryBarrier(kind, subject, events, dockets, proposals) {
	const matching = dockets.filter((docket) => docket.kind === kind && sameSubject(subject, docket.subject));
	const since = subject.type === "work" ? events.findLast((event) => !SAME_STATE_EVENTS.has(event.type))?.seq ?? null : null;
	const settled = proposals.filter((proposal) => proposal.family === "stuck" && proposal.state === "accepted")
		.map(answeredOption).filter((option) => appliesTo({ kind, subject }, option));
	const restarted = new Set(settled.filter(({ value }) => value === "again").flatMap(({ args }) => args.dockets ?? []));
	return {
		active: matching.some((docket) => OPEN_DOCKET.has(docket.state)),
		stopped: settled.some(({ value }) => value === "stop"),
		since,
		fruitless: matching.filter((docket) => ENDED_DOCKET.has(docket.state) && (docket.facts.since ?? null) === since && !restarted.has(docket.id))
			.map(({ id }) => id),
	};
}

export function canChangeRetryBarrier(args, events, dockets, proposals) {
	const { active, stopped, fruitless } = retryBarrier(args.kind, args.subject, events, dockets, proposals);
	return !active && !stopped && fruitless.length >= STUCK_LIMIT &&
		new Set(args.dockets).size === args.dockets.length && args.dockets.every((id) => fruitless.includes(id)) &&
		fruitless.length - args.dockets.length < STUCK_LIMIT;
}

/** Rule 15's verdict for one persona: `null`, or the refused scope with its cap and usage. `orgs` is `registry.orgs`. */
export function budgetRefusal(persona, { orgs, usage, policy, chief }) {
	const org = orgs.find((entry) => entry.id === persona.org);
	const personaUsage = usage.personas[persona.id] ?? 0;
	const orgUsage = usage.orgs[persona.org] ?? 0;
	const overallCap = policy.budget.overallUsd;
	const overallUsage = usage.overall ?? 0;
	const verdict = canLaunch({ persona, org, personaUsage, orgUsage, overallCap, overallUsage });
	if (verdict.ok) return null;
	if (verdict.code === "budget_overall") {
		return { scope: { type: "overall", id: OVERALL_BUDGET_ID }, org: chief.org, name: "전체", cap: overallCap, used: overallUsage };
	}
	return verdict.code === "budget_persona"
		? { scope: { type: "persona", id: persona.id }, org: persona.org, name: persona.name, cap: persona.budget.usd, used: personaUsage }
		: { scope: { type: "org", id: org.id }, org: org.id, name: org.name, cap: org.budget.usd, used: orgUsage };
}

/** Whether a budget card for this scope and budget period was already opened, whatever its state. */
export function budgetAsked(proposals, scope, period) {
	return proposals.some((proposal) => {
		if (proposal.family !== "budget") return false;
		const raise = optionsOf(proposal).find((option) => option.value === "raise");
		return raise?.period === period && raise.scope?.type === scope.type && raise.scope.id === scope.id;
	});
}

/** The `proposal.open` args of the budget card (raise or wait) for one refusal. */
export function budgetCard({ scope, org, name, cap, used }, period) {
	const usd = Math.max(Math.floor(used) + 1, Math.ceil(used + cap));
	const speakable = `${name}의 이번 주 예산 ${cap}달러를 다 썼습니다. 상한을 ${usd}달러로 올릴까요, 다음 주까지 기다릴까요?`;
	return {
		family: "budget",
		org,
		workId: null,
		question: speakable,
		text: speakable,
		speakable,
		options: [
			{ value: "raise", label: `상한을 ${usd}달러로 올리기`, why: "멈춘 일이 바로 다시 시작됩니다", rec: false, args: { id: scope.id, usd }, scope, period },
			{ value: "wait", label: "다음 주까지 기다리기", why: "추가 비용이 없습니다", rec: true },
		],
		effect: { kind: "budget_change", reversible: "yes", withinGoal: true, withinBudget: false },
	};
}

/** `ended` holds the inquiry sessions the kernel proved ended without an answer. */
export function planDispatch({ items, events, dockets, proposals, registry, usage, policy, nowMs, uuid, memoryExists, running, ended = new Set() }) {
	const personas = new Map(registry.personas.map((persona) => [persona.id, persona]));
	const orgs = new Map(registry.orgs.map((org) => [org.id, org]));
	const chief = registry.personas.find((persona) => persona.kind === "chief");
	const headOf = (orgId) => {
		const head = personas.get(orgs.get(orgId)?.headId);
		return head?.state === "active" && head.kind === "head" && head.org === orgId ? head : null;
	};
	const ackMs = policy.audit.ackTimeoutMin * 60000;
	const history = new Map(items.map((item) => [item.id, []]));
	for (const event of events) history.get(event.workId)?.push(event);

	// Only a session that an item or a launched docket holds takes a slot.
	const occupied = new Set();
	for (const { sessionId } of [...items, ...dockets.filter((docket) => docket.state === "launched")]) {
		if (running.has(sessionId)) occupied.add(sessionId);
	}
	let slots = policy.dispatch.maxRunning - occupied.size;

	const actions = [];
	const queue = dockets.filter((docket) => docket.state === "queued");
	const onboarding = new Set(dockets.filter((docket) => docket.kind === "onboard" && OPEN_DOCKET.has(docket.state)).map((docket) => docket.personaId));
	const refused = new Map();

	const command = (verb, args) => {
		actions.push({ type: "command", command: { commandId: uuid(), actor: { kind: "system", personaId: null }, verb, args } });
	};

	const addDocket = (kind, { org, personaId, subject, workId = null, proposalId = null, facts = {} }) => {
		const docket = {
			id: makeId("k", nowMs, () => Buffer.from(uuid().replaceAll("-", ""), "hex")),
			kind,
			org,
			personaId,
			subject,
			workId,
			proposalId,
			facts,
			attempt: 0,
			launchedAt: null,
			state: "queued",
			sessionId: null,
			createdAt: nowMs,
			result: null,
		};
		actions.push({ type: "docket", docket });
		queue.push(docket);
	};

	/** Rules 3, 9, 10, 12 and 1 create through here, so that rule 18 holds for each. */
	const ensureDocket = (kind, fields, title) => {
		const { subject } = fields;
		const { active, stopped, since, fruitless } = retryBarrier(kind, subject, history.get(subject.id) ?? [], dockets, proposals);
		const barriers = proposals.filter((proposal) => proposal.family === "stuck");
		if (active || stopped) return;
		if (fruitless.length < STUCK_LIMIT) {
			addDocket(kind, { ...fields, facts: { since } });
			return;
		}
		if (barriers.some((proposal) => isUnanswered(proposal) && optionsOf(proposal).some((option) =>
			appliesTo({ kind, subject }, option) && option.args.dockets?.some((id) => fruitless.includes(id))))) return;
		openStuck(kind, fields, title, fruitless);
		if (kind === "route" && !proposals.some((p) => p.routeAsk && p.workId === fields.workId)) {
			command("proposal.open", { family: "ask", routeAsk: true, org: fields.org, workId: fields.workId,
				question: `${title}: 기존 담당자를 정하지 못했습니다. 지시를 어떻게 조정할까요?` });
		}
	};

	const openStuck = (kind, { org, subject, workId = null }, title, counted) => {
		const args = { kind, subject, dockets: counted, workId };
		const options = [
			{ value: "again", label: "다시 시도", why: "횟수를 처음부터 다시 셉니다", rec: true, args },
			{ value: "stop", label: "그만두기", why: "이 대상에는 같은 일을 더 맡기지 않습니다", rec: false, args },
		];
		if (subject.type === "work") options.push({ value: "cancel", label: "지시 취소", why: "지시 자체를 닫습니다", rec: false, args });
		const speakable = `${title}: 같은 처리를 ${STUCK_LIMIT}번 맡겼지만 진전이 없습니다. 어떻게 할까요?`;
		command("proposal.open", {
			family: "stuck",
			org,
			workId,
			question: speakable,
			text: `${speakable} (${kind} ${subject.type} ${subject.id})`,
			speakable,
			options,
			// Outside the goal makes the class owner: the chief must not answer this one.
			effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
		});
	};

	const budgetOf = (persona) => budgetRefusal(persona, { orgs: registry.orgs, usage, policy, chief });

	/** Rules 15, 1 and 14 for one wanted launch: "launch", "budget" or "wait". */
	const admit = (persona, kind) => {
		const refusal = budgetOf(persona);
		if (refusal) {
			refused.set(`${refusal.scope.type}:${refusal.scope.id}`, refusal);
			return "budget";
		}
		if (kind !== "onboard" && (onboarding.has(persona.id) || !memoryExists(persona.memoryId))) {
			if (!onboarding.has(persona.id)) {
				onboarding.add(persona.id);
				ensureDocket("onboard", { org: persona.org, personaId: persona.id, subject: { type: "persona", id: persona.id } }, persona.name);
			}
			return "wait";
		}
		if (slots <= 0) return "wait";
		slots -= 1;
		return "launch";
	};

	const launch = (persona, { runtime, sessionId, resume, name, message }, target) => {
		actions.push({
			type: "launch",
			spec: { runtime, cwd: persona.home, sessionId, resume, model: persona.model, thinking: persona.thinking, name, message },
			...target,
		});
	};

	const launchDocket = (docket, resume) => {
		const persona = personas.get(docket.personaId);
		if (persona?.state !== "active") return;
		if (retryBarrier(docket.kind, docket.subject, history.get(docket.subject?.id) ?? [], dockets, proposals).stopped) return;
		if (admit(persona, docket.kind) !== "launch") return;
		launch(
			persona,
			{
				runtime: docket.kind === "onboard" ? "tab" : persona.runtime,
				sessionId: resume ? docket.sessionId : uuid(),
				resume,
				name: `${persona.name} ${docket.kind}`,
				message: `org-docket ${docket.id}`,
			},
			{ docketId: docket.id },
		);
	};

	const workDocket = (kind, item) => {
		const head = headOf(item.org);
		if (!head) {
			if (kind === "route" && !proposals.some((p) => p.routeAsk && p.workId === item.id)) command("proposal.open", { family: "ask", routeAsk: true, org: item.org, workId: item.id,
				question: `${item.title}: 맡길 팀이나 리더를 찾지 못했습니다. 어느 팀이나 리더에게 맡길까요?` });
			return;
		}
		const fields = { org: item.org, personaId: head.id, subject: { type: "work", id: item.id }, workId: item.id };
		ensureDocket(kind, fields, item.title);
	};

	// Rule 2.
	for (const item of items) if (item.state === "ready") command("work.route", { workId: item.id });

	// Rule 3.
	for (const item of items) if (item.state === "routed") workDocket("route", item);

	// Rules 4 to 8.
	for (const item of items) {
		if (item.state !== "assigned" && item.state !== "active") continue;
		if (item.sessionId && running.has(item.sessionId)) continue;
		const list = history.get(item.id);
		if (item.state === "active" || item.sessionId) {
			const answered = list.findLast((event) => ANSWERING_EVENTS.has(event.type))?.seq ?? 0;
			const since = list.filter((event) => event.seq > answered);
			if (since.filter((event) => event.type === "delivered" && event.data.resume).length >= 2) {
				const head = headOf(item.org);
				if (head && !since.some((event) => event.type === "demand" && event.data.defect === "silent")) {
					command("work.demand", { workId: item.id, to: head.id, defect: "silent", want: "맡은 세션이 보고 없이 끝났습니다. 다시 배정하거나 막힌 곳을 확인하세요." });
				}
				continue;
			}
			const wanted = item.state === "active" ? activeWantsResume(item, list, nowMs, ackMs) : assignedWantsResume(item, list, nowMs, ackMs);
			if (!wanted) continue;
		}
		const persona = personas.get(item.assignee);
		if (persona?.state !== "active") continue;
		const verdict = admit(persona);
		if (verdict === "budget") command("work.hold", { workId: item.id, reason: "budget" });
		if (verdict !== "launch") continue;
		launch(
			persona,
			{
				runtime: persona.runtime,
				sessionId: item.sessionId ?? uuid(),
				resume: Boolean(item.sessionId),
				name: `${persona.name} ${item.title.slice(0, 24)}`,
				message: `org-order ${item.id}`,
			},
			{ workId: item.id },
		);
	}

	// Rules 9 and 10.
	for (const kind of ["coord", "check"]) {
		for (const item of items) if (item.state === kind) workDocket(kind, item);
	}

	// Rule 11: one docket per demand event, whatever became of it.
	const demanded = new Set(dockets.filter((docket) => docket.kind === "demand").map((docket) => docket.facts.eventSeq));
	for (const event of events) {
		if (event.type !== "demand" || demanded.has(event.seq)) continue;
		const head = personas.get(event.data.to);
		if (head?.kind !== "head") continue;
		addDocket("demand", { org: head.org, personaId: head.id, subject: { type: "work", id: event.workId }, workId: event.workId, facts: { eventSeq: event.seq } });
	}

	// Rule 12.
	for (const proposal of proposals) {
		if (proposal.state !== "open" || proposal.asked !== "chief") continue;
		const fields = { org: proposal.org, personaId: chief.id, subject: { type: "proposal", id: proposal.id }, workId: proposal.workId, proposalId: proposal.id };
		ensureDocket("decide", fields, proposal.question);
	}

	// Rule 13. The queue also receives onboard dockets that rule 1 adds while it is walked.
	for (const docket of queue) launchDocket(docket, false);

	// Rule 16.
	for (const item of items) {
		if (item.state !== "hold" || item.hold.reason !== "budget") continue;
		const persona = personas.get(item.assignee);
		if (persona?.state === "active" && !budgetOf(persona)) command("work.resume", { workId: item.id });
	}

	// Rule 17. An inquiry acts only on a proven end: its progress may be the only sign its session lives, and silence ends it anyway.
	for (const docket of dockets) {
		if (docket.state !== "launched" || running.has(docket.sessionId)) continue;
		if (docket.kind === "inquiry" ? !ended.has(docket.sessionId) : nowMs - docket.launchedAt < ackMs) continue;
		if (docket.attempt >= 2) command("docket.fail", { docketId: docket.id });
		else launchDocket(docket, true);
	}

	// Rule 15: one proposal for each refused persona or organization in each budget period.
	if (refused.size > 0) {
		const period = periodStart(nowMs, tzOffsetMin(policy.tz));
		for (const refusal of refused.values()) {
			if (!budgetAsked(proposals, refusal.scope, period)) command("proposal.open", budgetCard(refusal, period));
		}
	}

	return actions;
}

/** Rules 5 and 6. */
function assignedWantsResume(item, list, nowMs, ackMs) {
	const delivery = list.findLast((event) => event.type === "delivered");
	const call = list.findLast(
		(event) =>
			event.type === "assigned" ||
			event.type === "resumed" ||
			(event.type === "checked" && !event.data.accept) ||
			(event.type === "decided" && event.data.rework) ||
			(ADDRESSED_EVENTS.has(event.type) && event.data.to === item.assignee),
	);
	if (!delivery || call?.seq > delivery.seq) return true;
	return nowMs - delivery.at >= ackMs && !list.some((event) => event.type === "acked" && event.seq > delivery.seq);
}

/** Rule 7. */
function activeWantsResume(item, list, nowMs, ackMs) {
	const delivery = list.findLast((event) => event.type === "delivered");
	if (item.nextCheck !== null && item.nextCheck < nowMs && !(delivery?.at > item.nextCheck)) return true;
	if (list.some((event) => ADDRESSED_EVENTS.has(event.type) && event.data.to === item.assignee && event.seq > (delivery?.seq ?? 0))) return true;
	return !(item.nextCheck > nowMs) && nowMs - list.at(-1).at >= ackMs;
}
