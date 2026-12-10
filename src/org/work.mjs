import { OrgError } from "./store.mjs";

/**
 * Work order reducer (plan todo 6). Pure: no file access and no clock read; the
 * caller supplies `now`, personas, heads, children and id makers.
 */

const OPEN_STATES = ["intake", "ready", "routed", "assigned", "active", "coord", "check", "decide"];
const EVENT_STATES = [...OPEN_STATES, "hold"];
const ASSIGN_FROM = ["routed", "coord", "check", "decide", "active"];

export function createItem(draft, { now, makeId: nextId } = {}) {
	if (!draft || typeof draft !== "object") throw new OrgError("bad_draft", "a draft object is required");
	const org = draft.to?.org ?? draft.org;
	if (typeof org !== "string" || org.length === 0) throw new OrgError("bad_draft", "the draft names no organization");
	const at = now;
	const id = nextId("w", at);
	return {
		v: 1,
		id,
		org,
		goalId: draft.goalId ?? null,
		topicId: draft.topicId ?? null,
		title: draft.title ?? "",
		body: draft.body ?? "",
		why: draft.why ?? null,
		doneWhen: Array.isArray(draft.doneWhen) ? draft.doneWhen.slice() : [],
		due: draft.due ?? null,
		reversible: draft.reversible ?? "unknown",
		from: draft.from ?? null,
		requested: draft.requested ?? draft.to?.personaId ?? null,
		head: null,
		assignee: null,
		sessionId: null,
		state: "intake",
		rev: 1,
		nextCheck: null,
		parent: null,
		report: null,
		answers: [],
		heardAt: null,
		children: [],
		hold: null,
		createdAt: at,
		updatedAt: at,
	};
}

export function applyWork(item, command, actor, ctx) {
	if (!item || typeof item !== "object") throw new OrgError("bad_state", "no work item to apply a command to");
	if (!command || typeof command !== "object") throw new OrgError("bad_verb", "a command object is required");
	if (!actor || typeof actor !== "object") throw new OrgError("forbidden", "an actor is required");
	if (command.expectRev !== undefined && command.expectRev !== null && command.expectRev !== item.rev) {
		throw new OrgError("stale", `${item.id} is at rev ${item.rev}`);
	}
	const handler = HANDLERS[command.verb];
	if (!handler) throw new OrgError("bad_verb", `unknown work verb ${command.verb}`);
	return handler(item, command.args ?? {}, actor, { ...(ctx ?? {}), command });
}

// --- guards ----------------------------------------------------------------

function fail(code, message) {
	throw new OrgError(code, message);
}

function samePersona(left, right) {
	return typeof left === "string" && typeof right === "string" && left === right;
}

function headId(ctx, org) {
	const head = typeof ctx.headOf === "function" ? ctx.headOf(org) : null;
	if (head && typeof head === "object") return head.id ?? null;
	return head ?? null;
}

function requireKind(actor, kinds) {
	if (!kinds.includes(actor.kind)) fail("forbidden", `${actor.kind} may not run this command`);
}

function requireState(item, states) {
	if (!states.includes(item.state)) fail("bad_state", `${item.id} is ${item.state}`);
}

function requireHead(item, actor, ctx) {
	if (actor.kind !== "head" || !samePersona(actor.personaId, headId(ctx, item.org))) {
		fail("forbidden", `only the head of ${item.org} may run this command`);
	}
}

function requireAssigned(item, actor) {
	if ((actor.kind !== "role" && actor.kind !== "head") || !samePersona(actor.personaId, item.assignee)) {
		fail("forbidden", `only the assignee may run this command`);
	}
}

function requireOpen(item) {
	requireState(item, EVENT_STATES);
}

function mayProxy(ctx) {
	return typeof ctx.mayProxy === "function" ? ctx.mayProxy() === true : ctx.mayProxy === true;
}

function nowOf(ctx) {
	return ctx.now;
}

function criterionOf(entry) {
	if (typeof entry === "string") return entry;
	return entry && typeof entry.criterion === "string" ? entry.criterion : null;
}

function makeChildId(ctx) {
	return (prefix) => ctx.makeId(prefix, nowOf(ctx));
}

// --- commit ----------------------------------------------------------------

function commit(item, actor, command, ctx, nextEvents, changes, created = []) {
	const at = nowOf(ctx);
	const next = { ...item, ...changes, rev: item.rev + 1, updatedAt: at };
	const events = nextEvents.map(([type, data]) => ({
		at,
		workId: item.id,
		type,
		by: actor.personaId ?? actor.kind,
		commandId: ctx.command?.commandId ?? command?.commandId ?? null,
		data: data ?? {},
	}));
	return { item: next, events, created };
}

// --- handlers --------------------------------------------------------------

const HANDLERS = {
	confirm(item, args, actor, ctx) {
		requireKind(actor, ["owner"]);
		requireState(item, ["intake"]);
		return commit(item, actor, args.command ?? {}, ctx, [["confirmed", {}]], { state: "ready" });
	},
	route(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireState(item, ["ready"]);
		const head = headId(ctx, item.org);
		return commit(item, actor, args.command ?? {}, ctx, [["routed", { head }]], { state: "routed", head });
	},
	assign(item, args, actor, ctx) {
		requireHead(item, actor, ctx);
		requireState(item, ASSIGN_FROM);
		const assignee = args.assignee;
		const persona = typeof args.assignee === "string" && typeof ctx.personas === "function" ? ctx.personas(assignee) : null;
		if (!persona || persona.state !== "active" || persona.org !== item.org) {
			fail("bad_assignee", `${assignee} is not an active persona of ${item.org}`);
		}
		const events = [];
		if (item.state === "coord") events.push(["coord_resolved", { from: "coord", to: assignee }]);
		const keepsSession = samePersona(item.assignee, assignee);
		const changes = { state: "assigned", assignee, sessionId: keepsSession ? item.sessionId : null };
		if (args.goalId !== undefined) changes.goalId = args.goalId;
		events.push(["assigned", { assignee, from: item.state }]);
		return commit(item, actor, args.command ?? {}, ctx, events, changes);
	},
	deliver(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireState(item, ["assigned", "active"]);
		const sessionId = typeof args.sessionId === "string" ? args.sessionId : item.sessionId;
		return commit(item, actor, args.command ?? {}, ctx, [["delivered", { sessionId, resume: args.resume === true }]], {
			state: item.state,
			sessionId,
		});
	},
	ack(item, args, actor, ctx) {
		requireAssigned(item, actor);
		if (item.state === "active") return { item, events: [], created: [] };
		requireState(item, ["assigned"]);
		return commit(item, actor, args.command ?? {}, ctx, [["acked", {}]], { state: "active" });
	},
	progress(item, args, actor, ctx) {
		requireAssigned(item, actor);
		requireState(item, ["active"]);
		const changes = { state: "active" };
		if (Object.prototype.hasOwnProperty.call(args, "nextCheck")) {
			// The planner compares this time with the clock, so it is epoch milliseconds like every time of a record.
			changes.nextCheck = args.nextCheck ?? null;
			if (changes.nextCheck !== null && !Number.isFinite(changes.nextCheck)) fail("bad_next_check", "nextCheck must be epoch milliseconds or null");
		}
		return commit(item, actor, args.command ?? {}, ctx, [["progress", { text: args.text ?? null, nextCheck: changes.nextCheck ?? item.nextCheck }]], changes);
	},
	coord(item, args, actor, ctx) {
		requireAssigned(item, actor);
		requireState(item, ["active"]);
		const data = { need: args.need ?? null, reason: args.reason ?? null };
		return commit(item, actor, args.command ?? {}, ctx, [["coord_requested", data]], { state: "coord" });
	},
	report(item, args, actor, ctx) {
		requireAssigned(item, actor);
		requireState(item, ["active"]);
		const report = validateReport(item, args.report);
		return commit(item, actor, args.command ?? {}, ctx, [["reported", { report }]], {
			state: "check",
			report,
			heardAt: null,
		});
	},
	check(item, args, actor, ctx) {
		requireHead(item, actor, ctx);
		requireState(item, ["check"]);
		const report = item.report;
		if (args.accept === true) {
			requireEvidence(item, report);
			const asks = Array.isArray(report.asks) ? report.asks : [];
			const state = asks.length > 0 ? "decide" : "done";
			const events = [["checked", { accept: true }]];
			if (state === "done") events.push(["done", {}]);
			return commit(item, actor, args.command ?? {}, ctx, events, { state });
		}
		return commit(item, actor, args.command ?? {}, ctx, [["checked", { accept: false, gap: args.gap ?? null }]], {
			state: "assigned",
		});
	},
	decide(item, args, actor, ctx) {
		requireState(item, ["decide"]);
		const proxied = (actor.kind === "chief" || actor.kind === "system") && mayProxy(ctx);
		if (actor.kind !== "owner" && !proxied) fail("forbidden", `${actor.kind} may not decide for the owner`);
		const rework = args.rework === true;
		if (!rework) requireEvidence(item, item.report);
		const events = [["decided", { rework }]];
		if (!rework) events.push(["done", {}]);
		return commit(item, actor, args.command ?? {}, ctx, events, { state: rework ? "assigned" : "done" });
	},
	hold(item, args, actor, ctx) {
		requireState(item, OPEN_STATES);
		if (actor.kind !== "owner" && actor.kind !== "chief" && actor.kind !== "system") requireHead(item, actor, ctx);
		const hold = { reason: args.reason ?? null, wake: args.wake ?? null, from: item.state };
		return commit(item, actor, args.command ?? {}, ctx, [["held", hold]], { state: "hold", hold });
	},
	resume(item, args, actor, ctx) {
		requireState(item, ["hold"]);
		if (actor.kind !== "owner" && actor.kind !== "chief" && actor.kind !== "system") requireHead(item, actor, ctx);
		const from = item.hold?.from ?? null;
		if (!from) fail("bad_state", `${item.id} has no remembered state`);
		return commit(item, actor, args.command ?? {}, ctx, [["resumed", { from }]], { state: from, hold: null });
	},
	cancel(item, args, actor, ctx) {
		requireKind(actor, ["owner"]);
		requireState(item, EVENT_STATES);
		return commit(item, actor, args.command ?? {}, ctx, [["cancelled", {}]], { state: "cancelled" });
	},
	demand(item, args, actor, ctx) {
		requireKind(actor, ["chief", "system"]);
		requireOpen(item);
		return commit(item, actor, args.command ?? {}, ctx, [["demand", addressed(args)]], {});
	},
	remind(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireOpen(item);
		return commit(item, actor, args.command ?? {}, ctx, [["reminded", addressed(args)]], {});
	},
	overdue(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireOpen(item);
		return commit(item, actor, args.command ?? {}, ctx, [["overdue", addressed(args)]], {});
	},
	note(item, args, actor, ctx) {
		requireKind(actor, ["head", "role", "chief"]);
		if (actor.kind === "head") requireHead(item, actor, ctx);
		requireOpen(item);
		return commit(item, actor, args.command ?? {}, ctx, [["noted", addressed(args)]], {});
	},
	heard(item, args, actor, ctx) {
		requireKind(actor, ["owner"]);
		requireState(item, ["decide", "done"]);
		return commit(item, actor, args.command ?? {}, ctx, [["heard", {}]], { heardAt: nowOf(ctx) });
	},
	split(item, args, actor, ctx) {
		requireHead(item, actor, ctx);
		requireState(item, ["routed", "coord"]);
		const specs = Array.isArray(args.children) ? args.children : [];
		const criteria = item.doneWhen.map(criterionOf);
		if (specs.length === 0) fail("bad_split", "a split needs at least one child");
		for (const criterion of criteria) {
			const covered = specs.some((spec) => (spec.covers ?? []).map(criterionOf).includes(criterion));
			if (!covered) fail("bad_split", `no child covers ${criterion}`);
		}
		const at = nowOf(ctx);
		const id = makeChildId(ctx);
		const entries = specs.map((spec) => ({ id: id("w"), covers: (spec.covers ?? []).map(criterionOf) }));
		const created = specs.map((spec, index) => ({
			v: 1,
			id: entries[index].id,
			org: item.org,
			goalId: item.goalId,
			topicId: item.topicId,
			title: spec.title ?? "",
			body: spec.body ?? "",
			why: spec.why ?? item.why,
			doneWhen: Array.isArray(spec.doneWhen) ? spec.doneWhen.slice() : [],
			due: spec.due ?? item.due,
			reversible: spec.reversible ?? item.reversible,
			from: item.from,
			requested: item.requested,
			head: item.head,
			assignee: null,
			sessionId: null,
			state: "routed",
			rev: 1,
			nextCheck: null,
			parent: item.id,
			report: null,
			answers: [],
			heardAt: null,
			children: [],
			hold: null,
			createdAt: at,
			updatedAt: at,
		}));
		const hold = { reason: "split", wake: null, from: item.state };
		return commit(
			item,
			actor,
			args.command ?? {},
			ctx,
			[["split", { children: entries }]],
			{ state: "hold", hold, children: entries },
			created,
		);
	},
	join(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireState(item, ["hold"]);
		const entries = Array.isArray(item.children) ? item.children : [];
		if (entries.length === 0) fail("bad_state", `${item.id} is not a split parent`);
		const kids = typeof ctx.children === "function" ? ctx.children(item) : [];
		if (!Array.isArray(kids)) fail("bad_state", "children are unavailable");
		const byId = new Map(kids.map((child) => [child.id, child]));
		const open = entries.filter((entry) => {
			const child = byId.get(entry.id);
			return !child || (child.state !== "done" && child.state !== "cancelled");
		});
		if (open.length > 0) fail("bad_state", "a child is still open");
		const doneWhen = item.doneWhen.map((criterion) => {
			const label = criterionOf(criterion);
			const covering = entries.filter((entry) => entry.covers.includes(label));
			const ids = covering.map((entry) => entry.id);
			const met = ids.length > 0 && covering.every((entry) => byId.get(entry.id)?.state === "done");
			return { criterion: label, met, evidence: ids };
		});
		const speakable = entries
			.map((entry) => byId.get(entry.id)?.report?.speakable)
			.filter((text) => typeof text === "string" && text.trim().length > 0)
			.join(" ")
			.trim();
		const report = {
			summary: item.title,
			speakable,
			evidence: entries.map((entry) => ({ kind: "work", ref: entry.id })),
			doneWhen,
			asks: [],
		};
		return commit(item, actor, args.command ?? {}, ctx, [["joined", { children: entries.map((entry) => entry.id) }]], {
			state: "check",
			hold: null,
			report,
			heardAt: null,
		});
	},
	reassign(item, args, actor, ctx) {
		requireKind(actor, ["system"]);
		requireState(item, [...OPEN_STATES, "hold"]);
		if (!item.assignee) fail("bad_state", `${item.id} has no assignee`);
		const successor = args.assignee ?? null;
		if (successor) {
			const persona = typeof ctx.personas === "function" ? ctx.personas(successor) : null;
			if (!persona || persona.state !== "active" || persona.org !== item.org) {
				fail("bad_assignee", `${successor} is not an active persona of ${item.org}`);
			}
		}
		const from = item.assignee;
		return commit(item, actor, args.command ?? {}, ctx, [["reassigned", { from, to: successor }]], {
			state: successor ? "assigned" : "routed",
			assignee: successor,
			sessionId: null,
			hold: null,
		});
	},
};

function addressed(args) {
	if (typeof args.to !== "string" || args.to.length === 0) fail("bad_args", "the event needs a persona to address");
	const { to, ...rest } = args;
	return { to, ...rest };
}

function validateReport(item, report) {
	if (!report || typeof report !== "object") fail("bad_report", "a report object is required");
	if (typeof report.speakable !== "string" || report.speakable.trim().length === 0) {
		fail("bad_report", "the report needs a speakable sentence");
	}
	const submitted = Array.isArray(report.doneWhen) ? report.doneWhen.slice() : [];
	const doneWhen = item.doneWhen.map((condition) => {
		const criterion = criterionOf(condition);
		const index = submitted.findIndex((entry) => entry != null && criterionOf(entry) === criterion);
		const entry = index < 0 ? null : submitted.splice(index, 1)[0];
		const result = { criterion, met: entry?.met === true };
		if (entry?.evidence !== undefined) result.evidence = entry.evidence;
		if (!hasEvidence(result.evidence)) result.evidenceStatus = result.evidence == null ? "missing" : "invalid";
		return result;
	});
	return {
		summary: typeof report.summary === "string" ? report.summary : "",
		speakable: report.speakable,
		evidence: Array.isArray(report.evidence) ? report.evidence.slice() : [],
		doneWhen,
		asks: Array.isArray(report.asks) ? report.asks.slice() : [],
	};
}

function requireEvidence(item, report) {
	const doneWhen = report?.doneWhen;
	const criteria = item.doneWhen.map(criterionOf);
	if (!Array.isArray(doneWhen) || doneWhen.length !== criteria.length) {
		fail("no_evidence", "the report needs evidence for every criterion");
	}
	const pending = Array.from(doneWhen);
	for (const criterion of criteria) {
		const index = pending.findIndex((entry) => entry != null && criterionOf(entry) === criterion);
		const entry = pending[index];
		if (entry?.met !== true || !hasEvidence(entry.evidence)) {
			fail("no_evidence", `the report does not substantiate ${criterion}`);
		}
		pending.splice(index, 1);
	}
}

function isEvidenceRef(value) {
	const ref = typeof value === "string" ? value : value?.ref;
	return typeof ref === "string" && ref.trim().length > 0;
}

function hasEvidence(value) {
	return Array.isArray(value) ? value.length > 0 && Array.from(value).every(isEvidenceRef) : isEvidenceRef(value);
}
