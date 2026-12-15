import { createHash } from "node:crypto";
import { level, periodStart } from "./budget.mjs";
import { tzOffsetMin as offsetOfTz } from "./policy.mjs";
import { demandFor, expireDefault, guessSilence, isDue, isUnanswered, nextForm, observations, waitsForVeto } from "./proposals.mjs";
import { conflicts, nextNudgeAt, pushesToday } from "./schedule.mjs";
import { makeId } from "./store.mjs";
import { tree } from "./topics.mjs";

/**
 * Chief secretary audit sweep (plan todo 20). Pure and model-free: the caller
 * supplies the records and the time, applies what is returned and passes the
 * returned `last` to the next sweep.
 */

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const CLOSED = new Set(["done", "cancelled"]);
const NO_REMINDER = new Set([...CLOSED, "check", "decide"]);
const BUSY = new Set(["assigned", "active", "check"]);
const ACTIVITY = new Set(["acked", "progress", "resumed"]);
const REWRITTEN_FORMS = new Set(["short", "split", "full", "default-veto"]);

const digestOf = (value) => createHash("sha256").update(JSON.stringify(value)).digest();

export function sweep({ items, events, proposals, dockets, topics, goalsByOrg, calendar, usage, registry, policy, nowMs, last, routine }) {
	const out = { commands: [], dockets: [], notices: [], reminders: [], telemetry: [] };
	const issued = { ...last?.issued };
	const { minGapMin, maxPerDay, vetoMin, parkedDays, quiet } = policy.nudge;
	const tzOffsetMin = offsetOfTz(policy.tz);
	const staleMs = policy.audit.staleHours * HOUR_MS;
	const pushes = (last?.pushes ?? []).filter((at) => pushesToday([at], nowMs, tzOffsetMin) === 1);
	const blocked = (urgency) => nextNudgeAt({ nowMs, quiet, tzOffsetMin, routine, urgency }) > nowMs;
	const held = { now: blocked("now"), soon: blocked("soon") };
	const personas = new Map(registry.personas.map((persona) => [persona.id, persona]));
	const orgs = new Map(registry.orgs.map((org) => [org.id, org]));
	const chief = registry.personas.find((persona) => persona.kind === "chief");
	const headOf = (orgId) => {
		const head = personas.get(orgs.get(orgId)?.headId);
		return head?.state === "active" && head.kind === "head" && head.org === orgId ? head.id : null;
	};
	const itemById = new Map(items.map((item) => [item.id, item]));
	const history = new Map(items.map((item) => [item.id, []]));
	for (const event of events) history.get(event.workId)?.push(event);

	const speaker = (personaId, orgId) => {
		const persona = personas.get(personaId) ?? personas.get(orgs.get(orgId)?.headId) ?? chief;
		return { personaId: persona.id, name: persona.name };
	};

	const command = (verb, args) => {
		const commandId = `audit-${digestOf([nowMs, verb, args]).toString("hex").slice(0, 32)}`;
		out.commands.push({ commandId, actor: { kind: "system", personaId: null }, verb, args });
	};

	const docket = (kind, { org, subject, workId = null, proposalId = null, facts }) => {
		out.dockets.push({
			id: makeId("k", nowMs, () => digestOf([nowMs, kind, subject, facts])),
			kind,
			org,
			personaId: orgs.get(org).headId,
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
		});
	};

	// The notices that want this sweep's one slot. `record` runs only for the one sent, so a later sweep offers the others again.
	const candidates = [];
	const offer = (key, urgency, title, body, href, shownAt, record) => {
		candidates.push({ notice: { key, urgency, title: title.slice(0, 80), body: body.slice(0, 500), href }, shownAt, record });
	};

	const showingTimes = (proposal) => proposal.revisions.flatMap((entry) => entry.shown.map((showing) => showing.at));

	const offerProposal = (proposal, revision, record) => {
		// 0 stands for never shown, which goes before every real showing.
		const shownAt = Math.max(0, ...showingTimes(proposal));
		offer(`proposal:${proposal.id}`, "now", proposal.question, revision.speakable, `/org#${proposal.id}`, shownAt, record);
	};

	const shown = (proposal, via, form) => {
		const minGap = form === "default-veto" ? Math.max(minGapMin, vetoMin) : minGapMin;
		const nextAt = nextNudgeAt({ nowMs, lastNudgeAt: nowMs, minGapMin: minGap, quiet, tzOffsetMin, routine, urgency: "now" });
		command("proposal.shown", { proposalId: proposal.id, at: nowMs, via, nextAt, form });
	};

	const nudge = (proposal, revision) => {
		const revising = dockets.filter((entry) => entry.kind === "revise" && entry.subject.id === proposal.id);
		if (revising.some((entry) => entry.state === "queued" || entry.state === "launched")) return;
		const lastNudgeAt = Math.max(...showingTimes(proposal), ...revising.map((entry) => entry.createdAt));
		const due = isDue(proposal, {
			nowMs,
			maxPerDay,
			nextNudgeAt: (at) => nextNudgeAt({ nowMs: at, lastNudgeAt, minGapMin, quiet, tzOffsetMin, routine, urgency: "now" }),
			pushesToday: (times, at) => pushesToday(times, at, tzOffsetMin),
		});
		if (!due) return;
		const guess = guessSilence(observations(proposal));
		// The first reminder after a legacy veto showing must actually reach the owner.
		let form = revision.shown.at(-1)?.form === "default-veto" ? "medium" : nextForm(proposal, guess);
		if (REWRITTEN_FORMS.has(form)) {
			const headId = headOf(proposal.org);
			if (proposal.family !== "conflict" && headId) {
				docket("revise", {
					org: proposal.org,
					subject: { type: "proposal", id: proposal.id },
					workId: proposal.workId,
					proposalId: proposal.id,
					facts: demandFor(proposal, form, guess, headId),
				});
				return;
			}
			// Conflicts and notices without a leader cannot be rewritten by a head.
			form = revision.shown.at(-1).form === "timing" ? "medium" : "timing";
		} else if (form === "medium" && revision.shown.at(-1).via === "push") {
			out.reminders.push({
				key: `proposal-${proposal.id}`,
				at: nowMs,
				org: proposal.org,
				from: speaker(itemById.get(proposal.workId)?.assignee, proposal.org),
				speakable: revision.speakable,
				card: { title: proposal.question, lines: [revision.text || revision.speakable], href: `/org#${proposal.id}` },
			});
			shown(proposal, "voice", form);
			return;
		}
		offerProposal(proposal, revision, () => shown(proposal, "push", form));
	};

	for (const proposal of proposals) {
		const expired = proposal.asked === "chief" ? expireDefault(proposal, { nowMs, vetoMin }) : proposal;
		if (expired !== proposal) {
			command("proposal.answer", { proposalId: proposal.id, choice: expired.answers.at(-1).choice, via: "default" });
			continue;
		}
		const revision = proposal.revisions.at(-1);
		if (proposal.state === "parked") {
			if (proposal.nextAt > nowMs) continue;
			const reopen = () => command("proposal.reopen", { proposalId: proposal.id });
			if (proposal.asked === "chief") reopen();
			else {
				offerProposal(proposal, revision, () => {
					reopen();
					shown(proposal, "push", revision.shown.at(-1)?.form ?? revision.form);
				});
			}
		} else if (proposal.state === "open" && proposal.asked === "owner") {
			if (revision.shown.length === 0) {
				offerProposal(proposal, revision, () => shown(proposal, "push", revision.form === "default-veto" && !waitsForVeto(proposal) ? "full" : revision.form));
			} else if (!waitsForVeto(proposal)) {
				// A shown default-veto waits out its window: another showing would move its deadline.
				nudge(proposal, revision);
			}
		}
	}

	for (const item of items) {
		const list = history.get(item.id);
		const head = headOf(item.org);
		const due = item.due == null ? null : Date.parse(item.due);

		if (head && item.state === "active") {
			const since = list.findLast((event) => ACTIVITY.has(event.type))?.at ?? item.createdAt;
			const key = `stale:${item.id}`;
			if (nowMs - since >= staleMs && !(nowMs - issued[key] < staleMs)) {
				issued[key] = nowMs;
				command("work.demand", { workId: item.id, to: head, defect: "stale", want: "진행 기록이 끊겼습니다. 지금 상태와 다음 확인 시각을 받아 주세요." });
			}
		}

		if (due !== null && due > nowMs && due - nowMs <= DAY_MS && item.assignee && !NO_REMINDER.has(item.state)) {
			const key = `remind:${item.id}:${item.due}`;
			if (!issued[key]) {
				issued[key] = nowMs;
				command("work.remind", { workId: item.id, to: item.assignee, due: item.due });
			}
		}

		if (due !== null && due <= nowMs && !CLOSED.has(item.state)) {
			const key = `overdue:${item.id}:${item.due}`;
			if (!issued[key]) {
				issued[key] = nowMs;
				command("work.overdue", { workId: item.id, to: head, due: item.due });
				if (head) command("work.demand", { workId: item.id, to: head, defect: "overdue", want: "기한이 지났습니다. 회복 날짜와 대안을 내 주세요." });
			}
		}

		if (item.state === "hold" && item.hold.wake != null && item.hold.wake <= nowMs) command("work.resume", { workId: item.id });

		if ((item.state === "decide" || item.state === "done") && item.report && !item.heardAt) {
			const key = `report:${item.id}`;
			const report = list.findLast((event) => event.type === "reported" || event.type === "joined")?.seq ?? 0;
			if (issued[key] !== report) {
				const { name } = speaker(item.assignee, item.org);
				offer(key, "soon", item.title, `${name}: ${item.report.speakable}`, `/org#${item.id}`, 0, () => {
					issued[key] = report;
				});
			}
		}
	}

	const period = periodStart(nowMs, tzOffsetMin);
	const scopes = [
		...registry.orgs.map((org) => ({ type: "org", id: org.id, org: org.id, used: usage.orgs[org.id], cap: org.budget.usd })),
		...registry.personas
			.filter((persona) => persona.state === "active")
			.map((persona) => ({ type: "persona", id: persona.id, org: persona.org, used: usage.personas[persona.id], cap: persona.budget.usd })),
	];
	for (const { type, id, org, used, cap } of scopes) {
		// The chief's office and a remote organization have no head here to tell.
		if (!headOf(org)) continue;
		const { level: reached, ratio } = level(used ?? 0, cap);
		const key = `budget:${type}:${id}`;
		if (reached !== "warn" || issued[key] === period) continue;
		issued[key] = period;
		docket("demand", { org, subject: { type: "org", id: org }, facts: { defect: "budget", scope: { type, id }, ratio, period } });
	}

	const conflictKey = ({ a, b }) => `conflict:${[a.id, b.id].sort().join("|")}`;
	const clashes = conflicts(calendar).filter(({ a, b }) => a.org !== b.org);
	for (const clash of clashes) {
		const { a, b } = clash;
		const key = conflictKey(clash);
		if (issued[key]) continue;
		issued[key] = nowMs;
		// A slot without a title (a busy slot taken from another PC) is named by its organization, never by its id.
		const nameOf = (slot) => slot.title || `${registry.orgs.find((entry) => entry.id === slot.org).name} 쪽`;
		const first = nameOf(a);
		const second = nameOf(b);
		const speakable = `일정이 겹칩니다: ${first} 그리고 ${second}. 둘 다 둘까요, ${second} 일정을 뺄까요?`;
		command("proposal.open", {
			family: "conflict",
			org: b.org,
			workId: null,
			question: speakable,
			text: `${speakable} (${a.org} ${a.start} - ${a.end}, ${b.org} ${b.start} - ${b.end})`,
			speakable,
			options: [
				{ value: "keep", label: "그대로 두기", why: "두 일정을 모두 남깁니다", rec: true },
				{ value: "drop", label: `${second} 빼기`, why: "겹침이 없어집니다", rec: false, args: { id: b.id } },
			],
			// Outside the goal makes the class owner: only the owner chooses between organizations.
			effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
		});
	}

	for (const org of registry.orgs) {
		if (!headOf(org.id)) continue;
		const goals = (goalsByOrg[org.id] ?? []).filter((goal) => goal.state === "open");
		const own = items.filter((item) => item.org === org.id);
		if (goals.length === 0 || own.some((item) => BUSY.has(item.state))) continue;
		const since = Math.max(0, ...own.flatMap((item) => history.get(item.id).map((event) => event.at)));
		const key = `idle:${org.id}`;
		if (nowMs - since < staleMs || nowMs - issued[key] < staleMs) continue;
		issued[key] = nowMs;
		docket("demand", { org: org.id, subject: { type: "org", id: org.id }, facts: { defect: "idle", goals: goals.map((goal) => goal.id) } });
	}

	const fulfilled = (linked) => {
		if (linked.type === "work") return itemById.get(linked.id)?.state === "done";
		const state = proposals.find((entry) => entry.id === linked.id)?.state;
		return state === "accepted" || state === "rejected";
	};
	const nodes = tree(topics);
	// The walk appends each node's children to the list it is walking.
	for (const node of nodes) {
		nodes.push(...node.children);
		if (node.state !== "parked") continue;
		const park = topics.findLast((event) => event.move === "park" && event.id === node.id);
		const key = `topic:${node.id}`;
		const mark = issued[key]?.seq === park.seq ? issued[key] : null;
		const { when, linked } = node.resume;
		const timed = Boolean(when || linked);
		if (timed) {
			if (mark || !((when && Date.parse(when) <= nowMs) || (linked && fulfilled(linked)))) continue;
		} else if (nowMs - (mark?.at ?? park.at) < parkedDays * DAY_MS) {
			continue;
		}
		const speakable = `세워 둔 "${node.title}" 갈래를 다시 볼 때입니다.`;
		const remind = () => {
			issued[key] = { seq: park.seq, at: nowMs };
			out.reminders.push({
				key: `topic-${node.id}`,
				at: nowMs,
				org: chief.org,
				from: { personaId: chief.id, name: chief.name },
				speakable,
				card: { title: node.title, lines: [node.question, node.resume.condition].filter(Boolean), href: "/live" },
			});
		};
		if (timed) offer(key, "soon", node.title, speakable, "/live", 0, remind);
		else remind();
	}

	// One per sweep: never shown first, then urgent, then shown longest ago; the stable sort keeps the sweep's order.
	const sendable = candidates.filter((candidate) => !held[candidate.notice.urgency === "now" ? "now" : "soon"]);
	let chosen;
	if (sendable.length > 0 && pushesToday(pushes, nowMs, tzOffsetMin) < maxPerDay) {
		const seen = (candidate) => Number(candidate.shownAt > 0);
		const urgent = (candidate) => Number(candidate.notice.urgency === "now");
		[chosen] = sendable.sort((a, b) => seen(a) - seen(b) || urgent(b) - urgent(a) || a.shownAt - b.shownAt);
		out.notices.push(chosen.notice);
	}

	// The owner has been waited on since a decision was first shown to him; a deferred one still waits.
	const waiting = proposals.filter((proposal) => proposal.asked === "owner" && isUnanswered(proposal));
	const today = new Date(nowMs + tzOffsetMin * MINUTE_MS).toISOString().slice(0, 10);
	let blockedDay = last?.blockedDay ?? null;
	if (waiting.length > 0 && blockedDay !== today) {
		const waitedMs = waiting.reduce((sum, proposal) => {
			const first = proposal.revisions.flatMap((revision) => revision.shown)[0];
			return first ? sum + nowMs - first.at : sum;
		}, 0);
		out.telemetry.push({ at: nowMs, event: "owner.blocked", measures: { waitedMs, count: waiting.length } });
		blockedDay = today;
	}

	// A mark lives only as long as its subject, so the stored state does not grow for ever.
	const subjects = new Set([
		...items.flatMap(({ id, due }) => [`stale:${id}`, `report:${id}`, `remind:${id}:${due}`, `overdue:${id}:${due}`]),
		...registry.orgs.flatMap(({ id }) => [`budget:org:${id}`, `idle:${id}`]),
		...registry.personas.map(({ id }) => `budget:persona:${id}`),
		...clashes.map(conflictKey),
		...nodes.map(({ id }) => `topic:${id}`),
	]);
	return {
		notices: out.notices,
		finish(delivered) {
			if (chosen && delivered === true) {
				pushes.push(nowMs);
				chosen.record();
			}
			const kept = Object.fromEntries(Object.entries(issued).filter(([key]) => subjects.has(key)));
			return { ...out, last: { issued: kept, pushes, blockedDay } };
		},
	};
}
