import { OrgError } from "./store.mjs";

/** Resolve an addressee, prepare and revise a draft, and confirm it only from its card. */

const DRAFT_FIELDS = ["to", "title", "body", "why", "doneWhen", "due", "reversible", "effectKind"];
export const CHIEF_ORDER_CODE = "chief_cannot_receive_work";
export const CONSULTANT_ORDER_CODE = "consultant_cannot_receive_work";
const CHIEF_ORDER_READBACK = "총괄은 작업 지시를 받지 않습니다. 팀이나 리더를 골라 주세요.";
const CONSULTANT_ORDER_READBACK = "컨설턴트는 작업 지시를 받지 않습니다. 팀이나 리더를 골라 주세요.";

function normalized(value) {
	return String(value ?? "").trim().toLowerCase();
}

function isPlain(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActive(persona) {
	return persona.state === "active";
}

function orgById(registry, id) {
	return registry.orgs.find((org) => org.id === id) ?? null;
}

function localOrgs(registry) {
	return registry.orgs.filter((org) => !org.remote);
}

function activeHead(registry, org) {
	return registry.personas.find((persona) => persona.org === org.id && persona.kind === "head" && isActive(persona)) ?? null;
}

function candidate(persona) {
	return { org: persona.org, personaId: persona.id, name: persona.name };
}

function selectable(registry) {
	return registry.personas.filter((persona) => persona.kind !== "chief" && persona.kind !== "consultant" && isActive(persona) && !orgById(registry, persona.org)?.remote).map(candidate);
}

function refuseRemote(registry, orgId) {
	const org = orgById(registry, orgId);
	if (org && org.remote) throw new OrgError("remote_org", `organization ${org.id} lives on another PC`);
}

function addressee(persona, requested) {
	if (persona.kind === "chief") return { missing: true, code: CHIEF_ORDER_CODE };
	if (persona.kind === "consultant") return { missing: true, code: CONSULTANT_ORDER_CODE };
	return { org: persona.org, personaId: persona.id, requested };
}

export function resolveTo(to, registry) {
	const text = normalized(to);
	if (text === "") {
		const orgs = localOrgs(registry);
		if (orgs.length === 1) {
			const head = activeHead(registry, orgs[0]);
			if (head) return addressee(head, null);
		}
		const candidates = orgs.map((org) => activeHead(registry, org)).filter((head) => head !== null).map(candidate);
		return { missing: true, candidates };
	}
	for (const field of ["name", "role"]) {
		const matches = registry.personas.filter((persona) => isActive(persona) && normalized(persona[field]) === text);
		const eligible = matches.length > 1 ? matches.filter((persona) => persona.kind !== "consultant") : matches;
		if (eligible.length === 1) {
			refuseRemote(registry, eligible[0].org);
			return addressee(eligible[0], eligible[0].id);
		}
		if (eligible.length > 1) return { missing: true, candidates: eligible.map(candidate) };
	}
	const org = registry.orgs.find((item) => normalized(item.name) === text) ?? null;
	if (org) {
		if (org.remote) throw new OrgError("remote_org", `organization ${org.id} lives on another PC`);
		const head = activeHead(registry, org);
		if (head) return addressee(head, null);
		return { missing: true, candidates: [] };
	}
	return { missing: true, candidates: selectable(registry) };
}

function resolveAddressee(to, registry) {
	const chief = registry.personas.find((persona) => persona.kind === "chief");
	if (chief && ((isPlain(to) && to.org === chief.org && to.personaId === chief.id) || normalized(to) === chief.id)) {
		return { to: null, requested: null, refusal: CHIEF_ORDER_CODE };
	}
	if (registry.personas.some((persona) => persona.kind === "consultant" &&
		((isPlain(to) && to.org === "office" && to.personaId === persona.id) || normalized(to) === persona.id))) {
		return { to: null, requested: null, refusal: CONSULTANT_ORDER_CODE };
	}
	if (isPlain(to) && typeof to.session === "string" && to.session !== "") {
		return { to: { session: to.session, name: to.name ?? null }, requested: null, refusal: null };
	}
	if (isPlain(to) && typeof to.org === "string" && typeof to.personaId === "string") {
		if (!orgById(registry, to.org)) throw new OrgError("unknown_org", `organization ${to.org} is unknown`);
		refuseRemote(registry, to.org);
		const persona = registry.personas.find((item) => item.id === to.personaId && item.org === to.org && isActive(item));
		if (!persona) throw new OrgError("unknown_persona", `${to.personaId} is no active persona of ${to.org}`);
		return { to: { org: to.org, personaId: persona.id }, requested: persona.id, refusal: null };
	}
	const found = resolveTo(to, registry);
	if (found.missing) return { to: null, requested: null, refusal: found.code ?? null };
	return { to: { org: found.org, personaId: found.personaId }, requested: found.requested, refusal: null };
}

function missingOf(draft) {
	if (draft.to && typeof draft.to.session === "string") return normalized(draft.body) === "" ? ["body"] : [];
	const gaps = [];
	if (!draft.to || typeof draft.to.personaId !== "string") gaps.push("to");
	if (normalized(draft.title) === "") gaps.push("title");
	if (normalized(draft.body) === "") gaps.push("body");
	return gaps;
}

export function createDraft(args = {}, { now, makeId, registry }) {
	if (!isPlain(args)) throw new OrgError("bad_draft", "draft arguments must be an object");
	const draft = {
		id: makeId("d", now),
		to: null,
		title: typeof args.title === "string" ? args.title : "",
		body: typeof args.body === "string" ? args.body : "",
		why: typeof args.why === "string" ? args.why : null,
		doneWhen: Array.isArray(args.doneWhen) ? args.doneWhen.slice() : [],
		due: args.due ?? null,
		reversible: args.reversible ?? "yes",
		effectKind: args.effectKind ?? "plain",
		missing: [],
		revision: 1,
		state: "draft",
		requested: null,
	};
	Object.assign(draft, resolveAddressee(args.to, registry));
	draft.missing = missingOf(draft);
	return draft;
}

function addresseeName(draft, registry) {
	const persona = draft.to && registry ? registry.personas.find((item) => item.id === draft.to.personaId) : null;
	if (persona) return persona.name;
	const org = draft.to && registry ? orgById(registry, draft.to.org) : null;
	if (org) return org.name;
	return "담당자";
}

export function dueText(due, tz = "+09:00") {
	const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))? *(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(String(due));
	if (!match) return String(due);
	const [, year, month, day, hour, minute, second, zone] = match;
	const date = `${year}년 ${Number(month)}월 ${Number(day)}일`;
	if (hour === undefined) return date;
	const offset = zone?.toUpperCase() === "Z" ? "+00:00" : zone?.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
	const time = `${hour}:${minute}${second && !/^00(?:\.0+)?$/.test(second) ? `:${second}` : ""}`;
	return `${date} ${time}${offset && offset !== tz ? ` (UTC${offset})` : ""}`;
}

export function readback(draft, registry, tz) {
	if (draft.refusal === CHIEF_ORDER_CODE) return CHIEF_ORDER_READBACK;
	if (draft.refusal === CONSULTANT_ORDER_CODE) return CONSULTANT_ORDER_READBACK;
	// One sentence each, with no particle whose form depends on the last sound of a name, a title or a number.
	// A session gets the body alone, so that is what is read back, whatever the draft's title.
	if (typeof draft.to?.session === "string") return `${draft.to.name ?? draft.to.session}에게 보낼 말, "${draft.body}".`;
	const name = addresseeName(draft, registry);
	const due = draft.due ? `, 기한 ${dueText(draft.due, tz)}` : "";
	const body = draft.body === draft.title ? "" : `, "${draft.body}"`;
	const done = draft.doneWhen?.length ? `, 완료 조건 ${draft.doneWhen.join("; ")}` : "";
	return `${name}에게 보낼 지시, "${draft.title}"${body}${done}${due}.`;
}

export function revise(draft, patch, { registry }) {
	const next = { ...draft };
	for (const key of DRAFT_FIELDS) {
		if (!isPlain(patch) || !Object.prototype.hasOwnProperty.call(patch, key)) continue;
		const value = patch[key];
		if (key === "to") Object.assign(next, resolveAddressee(value, registry));
		else if (key === "doneWhen") next.doneWhen = Array.isArray(value) ? value.slice() : [];
		else next[key] = value;
	}
	next.revision = draft.revision + 1;
	next.missing = missingOf(next);
	return next;
}

export function confirm(draft, { tap, via }) {
	const fail = (code) => ({ ok: false, code });
	if (via !== "screen" || tap !== true) return fail("needs_tap");
	if (draft.state !== "draft") return fail("bad_state");
	if (draft.refusal) return fail(draft.refusal);
	if (draft.missing.length > 0) return fail("incomplete");
	if (draft.to && typeof draft.to.session === "string") {
		return { ok: true, message: { session: draft.to.session, text: draft.body } };
	}
	return {
		ok: true,
		work: {
			to: draft.to,
			title: draft.title,
			body: draft.body,
			why: draft.why,
			doneWhen: draft.doneWhen.slice(),
			due: draft.due,
			reversible: draft.reversible,
			requested: draft.requested,
		},
	};
}

export function cancel(draft) {
	return { ...draft, state: "cancelled" };
}
