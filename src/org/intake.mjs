import { needsTap, utteranceVerdict } from "./policy.mjs";
import { OrgError } from "./store.mjs";

/**
 * Instruction intake (plan todo 13): resolve an addressee, keep a draft,
 * read it back, revise it, and confirm it only after a read-back and an
 * explicit yes. Pure: the caller supplies the registry, the clock and the id
 * maker.
 */

const DRAFT_FIELDS = ["to", "title", "body", "why", "doneWhen", "due", "reversible", "effectKind"];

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
	return registry.personas.filter((persona) => isActive(persona) && !orgById(registry, persona.org)?.remote).map(candidate);
}

function refuseRemote(registry, orgId) {
	const org = orgById(registry, orgId);
	if (org && org.remote) throw new OrgError("remote_org", `organization ${org.id} lives on another PC`);
}

function addressee(persona, requested) {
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
	const byName = registry.personas.filter((persona) => isActive(persona) && normalized(persona.name) === text);
	if (byName.length === 1) {
		refuseRemote(registry, byName[0].org);
		return addressee(byName[0], byName[0].id);
	}
	if (byName.length > 1) return { missing: true, candidates: byName.map(candidate) };
	const byRole = registry.personas.filter((persona) => isActive(persona) && normalized(persona.role) === text);
	if (byRole.length === 1) {
		refuseRemote(registry, byRole[0].org);
		return addressee(byRole[0], byRole[0].id);
	}
	if (byRole.length > 1) return { missing: true, candidates: byRole.map(candidate) };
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
	if (isPlain(to) && typeof to.session === "string" && to.session !== "") {
		return { to: { session: to.session, name: to.name ?? null }, requested: null };
	}
	if (isPlain(to) && typeof to.org === "string" && typeof to.personaId === "string") {
		if (!orgById(registry, to.org)) throw new OrgError("unknown_org", `organization ${to.org} is unknown`);
		refuseRemote(registry, to.org);
		const persona = registry.personas.find((item) => item.id === to.personaId && item.org === to.org && isActive(item));
		if (!persona) throw new OrgError("unknown_persona", `${to.personaId} is no active persona of ${to.org}`);
		return { to: { org: to.org, personaId: persona.id }, requested: persona.id };
	}
	const found = resolveTo(to, registry);
	if (found.missing) return { to: null, requested: null };
	return { to: { org: found.org, personaId: found.personaId }, requested: found.requested };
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
		readBackRevision: 0,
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

function dueText(due) {
	const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(due));
	if (match) return `${match[1]}년 ${Number(match[2])}월 ${Number(match[3])}일`;
	const date = new Date(due);
	if (Number.isNaN(date.getTime())) return String(due);
	return `${date.getUTCFullYear()}년 ${date.getUTCMonth() + 1}월 ${date.getUTCDate()}일`;
}

export function readback(draft, registry) {
	// One sentence each (speech keeps two at most), with no particle whose form depends on the last sound of a name, a title or a number.
	// A session gets the body alone, so that is what is read back, whatever the draft's title.
	if (typeof draft.to?.session === "string") return `${draft.to.name ?? draft.to.session}에게 보낼 말, "${draft.body}".`;
	const name = addresseeName(draft, registry);
	const due = draft.due ? `, 기한 ${dueText(draft.due)}` : "";
	const runs = String(draft.body ?? "").match(/\d+/g) ?? [];
	const digits = runs.length > 0 ? `, 숫자 ${runs.join(", ")}` : "";
	return `${name}에게 보낼 지시, "${draft.title}"${due}${digits}.`;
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

export function markReadBack(draft, revision) {
	return { ...draft, readBackRevision: revision };
}

export function confirm(draft, { utterance, tap, via }, policy) {
	const fail = (code) => ({ ok: false, code });
	if (draft.state !== "draft") return fail("bad_state");
	if (draft.missing.length > 0) return fail("incomplete");
	if (draft.readBackRevision !== draft.revision) return fail("not_read_back");
	const verdict = utteranceVerdict(utterance);
	if (verdict === "negated") return fail("negated");
	if (verdict && via !== "screen") return fail("not_affirmed");
	if (needsTap({ kind: draft.effectKind, reversible: draft.reversible }, policy) && tap !== true) return fail("needs_tap");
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
