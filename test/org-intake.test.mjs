import assert from "node:assert/strict";
import { test } from "node:test";
import { cancel, confirm, createDraft, readback, resolveTo, revise } from "../src/org/intake.mjs";

const NOW = 1_765_000_000_000;

function makeId(prefix, nowMs) {
	return `${prefix}-${nowMs}`;
}

function makeRegistry() {
	return {
		v: 1,
		orgs: [
			{ id: "acme", name: "Acme", headId: "mina", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null },
			{
				id: "branch",
				name: "Branch",
				headId: null,
				finalGoals: [],
				budget: { period: "week", usd: 100 },
				remote: { base: "http://127.0.0.1:4409" },
			},
		],
		personas: [
			{ id: "chief-1", org: "office", kind: "chief", name: "Jin", role: "chief", state: "active" },
			{ id: "advisor", org: "office", kind: "consultant", name: "Ara", role: "consultant", state: "active" },
			{ id: "mina", org: "acme", kind: "head", name: "Mina", role: "head", state: "active" },
			{ id: "sora", org: "acme", kind: "role", name: "Sora", role: "writer", state: "active" },
			{ id: "nari", org: "acme", kind: "role", name: "Nari", role: "writer", state: "active" },
			{ id: "dana", org: "acme", kind: "role", name: "Dana", role: "editor", state: "active" },
		],
		bannedNames: [],
	};
}

function makeDraft(args = {}, registry = makeRegistry()) {
	return createDraft(
		{ to: "Sora", title: "Write the launch note", body: "30분 안에 3쪽으로 정리해 주세요.", ...args },
		{ now: NOW, makeId, registry },
	);
}

function codeOf(fn) {
	try {
		fn();
	} catch (error) {
		return error.code;
	}
	return null;
}

test("resolveTo matches a persona name, a unique role, and an organization's head", () => {
	const registry = makeRegistry();
	assert.deepEqual(resolveTo("Sora", registry), { org: "acme", personaId: "sora", requested: "sora" });
	assert.deepEqual(resolveTo("  editor ", registry), { org: "acme", personaId: "dana", requested: "dana" });
	assert.deepEqual(resolveTo("Acme", registry), { org: "acme", personaId: "mina", requested: null });
});

test("two personas with the same role give candidates", () => {
	const found = resolveTo("writer", makeRegistry());
	assert.equal(found.missing, true);
	assert.deepEqual(found.candidates.map((item) => item.personaId).sort(), ["nari", "sora"]);
});

test("one organization and no addressee gives its head", () => {
	const registry = makeRegistry();
	registry.orgs = registry.orgs.filter((org) => org.id === "acme");
	assert.deepEqual(resolveTo(undefined, registry), { org: "acme", personaId: "mina", requested: null });
	registry.orgs.push({ id: "studio", name: "Studio", headId: "hana", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null });
	registry.personas.push({ id: "hana", org: "studio", kind: "head", name: "Hana", role: "head", state: "active" });
	const found = resolveTo(undefined, registry);
	assert.equal(found.missing, true);
	assert.deepEqual(found.candidates.map((item) => item.personaId).sort(), ["hana", "mina"]);
});

test("an addressee in a remote organization gives remote_org", () => {
	assert.equal(codeOf(() => resolveTo("Branch", makeRegistry())), "remote_org");
});

test("a draft addressed to the consultant by name is refused", () => {
	const registry = makeRegistry();
	const draft = makeDraft({ to: " Ara " }, registry);
	assert.deepEqual([draft.to, draft.requested, draft.refusal, draft.missing], [
		null, null, "consultant_cannot_receive_work", ["to"],
	]);
	assert.notEqual(readback(draft, registry), readback(makeDraft({ to: "Nobody" }, registry), registry));
});

test("a structured consultant addressee or consultant id gives the same refusal", () => {
	for (const to of [{ org: "office", personaId: "advisor" }, " ADVISOR "]) {
		const draft = makeDraft({ to });
		assert.deepEqual([draft.to, draft.requested, draft.refusal], [null, null, "consultant_cannot_receive_work"]);
	}
});

test("the consultant is not a candidate even when sharing a role label", () => {
	const registry = makeRegistry();
	assert.deepEqual(resolveTo("Nobody", registry).candidates.map(({ personaId }) => personaId), ["mina", "sora", "nari", "dana"]);
	registry.personas.find(({ id }) => id === "sora").role = "consultant";
	assert.deepEqual(resolveTo("consultant", registry), { org: "acme", personaId: "sora", requested: "sora" });
});

test("confirmation refuses a draft addressed to the consultant", () => {
	assert.deepEqual(confirm(makeDraft({ to: "Ara" }), { via: "screen", tap: true }), {
		ok: false, code: "consultant_cannot_receive_work",
	});
});

test("readback names the addressee, the title, the due date and the full body", () => {
	const draft = makeDraft({ due: "2026-12-10" });
	const line = readback(draft, makeRegistry());
	assert.ok(line.includes("Sora"));
	assert.ok(line.includes("Write the launch note"));
	assert.ok(line.includes("30"));
	assert.ok(line.includes("3"));
	assert.ok(line.includes("12월 10일"));
	assert.ok(line.includes(draft.body));
});

test("readback preserves the signed measurement from the body", () => {
	const draft = makeDraft({ title: "온도 확인", body: "온도 -5도" });
	const line = readback(draft, makeRegistry());
	assert.deepEqual(line.match(/[+-]?\d+/g)?.map(Number), [-5]);
});

test("every work draft requires a screen tap, regardless of words or effect", () => {
	for (const effectKind of ["plain", "spend", "public"]) {
		const draft = makeDraft({ effectKind });
		for (const via of [undefined, "voice", "keyboard"]) {
			for (const utterance of ["", "응", "no", "네, 50으로 해", "정말 보낼까?"]) {
				assert.deepEqual(confirm(draft, { via, tap: true, utterance }), { ok: false, code: "needs_tap" });
			}
		}
		assert.equal(confirm(draft, { via: "screen" }).code, "needs_tap");
		assert.equal(confirm(draft, { via: "screen", tap: true }).ok, true);
	}
});

test("a tap does not confirm a draft with an unresolved field", () => {
	for (const draft of [makeDraft({ title: "" }), makeDraft({ to: "Nobody" })]) {
		assert.deepEqual(confirm(draft, { via: "screen", tap: true }), { ok: false, code: "incomplete" });
	}
});

test("confirm carries the resolved addressee and whether the owner named a persona", () => {
	const named = confirm(makeDraft(), { via: "screen", tap: true });
	assert.deepEqual(named.work.to, { org: "acme", personaId: "sora" });
	assert.equal(named.work.requested, "sora");
	assert.equal(named.work.title, "Write the launch note");
	const byOrg = confirm(makeDraft({ to: "Acme" }), { via: "screen", tap: true });
	assert.deepEqual(byOrg.work.to, { org: "acme", personaId: "mina" });
	assert.equal(byOrg.work.requested, null);
});

test("a draft addressed to a running session confirms into a message, not a work item", () => {
	const draft = createDraft({ to: { session: "sess-1" }, body: "build is ready" }, { now: NOW, makeId, registry: makeRegistry() });
	assert.deepEqual(draft.missing, []);
	assert.deepEqual(confirm(draft, { via: "screen", tap: true }), {
		ok: true,
		message: { session: "sess-1", text: "build is ready" },
	});
});

test("cancel ends a draft", () => {
	const draft = makeDraft();
	assert.equal(cancel(draft).state, "cancelled");
	assert.equal(draft.state, "draft");
});

function revised(draft, to) {
	return revise(draft, { to }, { registry: makeRegistry() });
}

test("revising the addressee moves requested with it", () => {
	const draft = makeDraft();
	const toPersona = revised(draft, { org: "acme", personaId: "dana" });
	assert.deepEqual(toPersona.to, { org: "acme", personaId: "dana" });
	assert.equal(toPersona.requested, "dana");
	const toOrg = revised(draft, "Acme");
	assert.deepEqual(toOrg.to, { org: "acme", personaId: "mina" });
	assert.equal(toOrg.requested, null);
	const toSession = revised(draft, { session: "sess-1" });
	assert.deepEqual(toSession.to, { session: "sess-1", name: null });
	assert.equal(toSession.requested, null);
});

test("a revised addressee in a remote organization gives remote_org", () => {
	assert.equal(codeOf(() => revised(makeDraft(), { org: "branch", personaId: "sora" })), "remote_org");
});

test("a revised free-text addressee is resolved, and an unresolved one is missing", () => {
	const named = revised(makeDraft(), "Dana");
	assert.deepEqual(named.to, { org: "acme", personaId: "dana" });
	assert.equal(named.requested, "dana");
	const unresolved = revised(makeDraft(), "Nobody");
	assert.equal(unresolved.to, null);
	assert.equal(unresolved.requested, null);
	assert.deepEqual(unresolved.missing, ["to"]);
});

test("an addressee object must name an active persona of a known local organization", () => {
	const registry = makeRegistry();
	registry.personas.push({ id: "old", org: "acme", kind: "role", name: "Old", role: "analyst", state: "retired" });
	for (const personaId of ["old", "ghost", "chief-1"]) {
		const to = { org: "acme", personaId };
		assert.equal(codeOf(() => makeDraft({ to }, registry)), "unknown_persona", personaId);
		assert.equal(codeOf(() => revise(makeDraft(), { to }, { registry })), "unknown_persona", personaId);
	}
	assert.equal(codeOf(() => makeDraft({ to: { org: "ghost", personaId: "sora" } })), "unknown_org");
});

test("an organization whose head is not active resolves to nobody", () => {
	const registry = makeRegistry();
	registry.personas.find((persona) => persona.id === "mina").state = "retired";
	assert.deepEqual(resolveTo("Acme", registry), { missing: true, candidates: [] });
	assert.deepEqual(resolveTo(undefined, registry), { missing: true, candidates: [] });
});

test("a draft that is no longer a draft gives bad_state before any other code", () => {
	const ready = cancel(makeDraft());
	assert.equal(confirm(ready, { via: "screen", tap: true }).code, "bad_state");
	const incomplete = cancel(makeDraft({ title: "" }));
	assert.equal(confirm(incomplete, { via: "screen", tap: true }).code, "bad_state");
});

test("the read-back of a session message carries the session's name and the body, whatever its title", () => {
	for (const title of ["", "Rebuild"]) {
		const message = makeDraft({ to: { session: "sid-7f3a", name: "빌드 서버" }, title, body: "빌드 다시 돌려" });
		assert.deepEqual(message.to, { session: "sid-7f3a", name: "빌드 서버" });
		const sentence = readback(message, makeRegistry());
		assert.ok(sentence.includes("빌드 서버"), title);
		assert.ok(sentence.includes("빌드 다시 돌려"), title);
		assert.equal(sentence.includes("sid-7f3a"), false, title);
	}
	const unnamed = makeDraft({ to: { session: "sid-7f3a" }, title: "", body: "빌드 다시 돌려" });
	assert.deepEqual(unnamed.to, { session: "sid-7f3a", name: null });
	assert.ok(readback(unnamed, makeRegistry()).includes("sid-7f3a"));
});
