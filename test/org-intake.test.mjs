import assert from "node:assert/strict";
import { test } from "node:test";
import { cancel, confirm, createDraft, markReadBack, readback, resolveTo, revise } from "../src/org/intake.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";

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

function readBack(draft) {
	return markReadBack(draft, draft.revision);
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

test("readback names the addressee, the title, the due date and every digit run of the body", () => {
	const draft = makeDraft({ due: "2026-12-10" });
	const line = readback(draft, makeRegistry());
	assert.ok(line.includes("Sora"));
	assert.ok(line.includes("Write the launch note"));
	assert.ok(line.includes("30"));
	assert.ok(line.includes("3"));
	assert.ok(line.includes("12월 10일"));
	assert.equal(line.match(/[.!?]/g).length, 1);
});

test("confirm before markReadBack gives not_read_back", () => {
	assert.equal(confirm(makeDraft(), { via: "screen" }, DEFAULT_POLICY).code, "not_read_back");
});

test("a revision after a read-back needs its own read-back before confirm", () => {
	let draft = readBack(makeDraft());
	assert.equal(confirm(draft, { via: "screen" }, DEFAULT_POLICY).ok, true);
	draft = revise(draft, { body: "50분 안에 정리해 주세요." }, { registry: makeRegistry() });
	assert.equal(draft.revision, 2);
	assert.equal(draft.readBackRevision, 1);
	assert.equal(confirm(draft, { via: "screen" }, DEFAULT_POLICY).code, "not_read_back");
	draft = markReadBack(draft, 2);
	const result = confirm(draft, { via: "screen" }, DEFAULT_POLICY);
	assert.equal(result.ok, true);
	assert.equal(result.work.body, "50분 안에 정리해 주세요.");
});

test("a draft with an unresolved field is incomplete and confirm returns incomplete first", () => {
	const untitled = makeDraft({ title: "" });
	assert.deepEqual(untitled.missing, ["title"]);
	assert.equal(confirm(readBack(untitled), { via: "screen" }, DEFAULT_POLICY).code, "incomplete");
	const unresolved = makeDraft({ to: "Nobody" });
	assert.deepEqual(unresolved.missing, ["to"]);
	assert.equal(unresolved.to, null);
	assert.equal(confirm(unresolved, { utterance: "아니", via: "voice" }, DEFAULT_POLICY).code, "incomplete");
});

test("a negation marker gives negated", () => {
	const draft = readBack(makeDraft());
	for (const utterance of ["아니, 취소", "no", "하지 마", "말고, 다시"]) {
		assert.equal(confirm(draft, { utterance, via: "voice" }, DEFAULT_POLICY).code, "negated", utterance);
	}
});

test("by voice an empty utterance, a question and a remark without an affirmative marker are not affirmed", () => {
	const draft = readBack(makeDraft());
	for (const utterance of ["", "   ", "정말 보낼까?", "알겠습니다", "그렇게 하겠습니다"]) {
		const result = confirm(draft, { utterance, via: "voice" }, DEFAULT_POLICY);
		assert.equal(result.ok, false, utterance);
		assert.equal(result.code, "not_affirmed", utterance);
		assert.equal(result.work, undefined);
	}
});

test("a yes that carries a new number is a correction, not a confirmation", () => {
	const draft = readBack(makeDraft());
	for (const utterance of ["네, 50으로 해", "yes, make it 50", "응, 다섯 명으로"]) {
		const result = confirm(draft, { utterance, via: "voice" }, DEFAULT_POLICY);
		assert.equal(result.ok, false, utterance);
		assert.equal(result.code, "not_affirmed", utterance);
		assert.equal(result.work, undefined);
	}
});

test("an affirmative utterance after a fresh read-back succeeds, and by screen no utterance is needed", () => {
	const draft = readBack(makeDraft());
	for (const utterance of ["응, 보내", "네", "yes", "그래, 보내 줘"]) {
		assert.equal(confirm(draft, { utterance, via: "voice" }, DEFAULT_POLICY).ok, true, utterance);
	}
	assert.equal(confirm(draft, { via: "screen" }, DEFAULT_POLICY).ok, true);
});

test("an utterance that is both negated and unaffirmed gives negated, and not_read_back wins over both", () => {
	const draft = readBack(makeDraft());
	assert.equal(confirm(draft, { utterance: "no", via: "voice" }, DEFAULT_POLICY).code, "negated");
	assert.equal(confirm(makeDraft(), { utterance: "no", via: "voice" }, DEFAULT_POLICY).code, "not_read_back");
});

test("a spend draft or a non-reversible draft needs a tap, and a plain reversible draft needs none", () => {
	const spend = readBack(makeDraft({ effectKind: "spend" }));
	assert.equal(confirm(spend, { via: "screen" }, DEFAULT_POLICY).code, "needs_tap");
	assert.equal(confirm(spend, { via: "screen", tap: true }, DEFAULT_POLICY).ok, true);
	const unknown = readBack(makeDraft({ reversible: "unknown" }));
	assert.equal(confirm(unknown, { via: "screen" }, DEFAULT_POLICY).code, "needs_tap");
	assert.equal(confirm(unknown, { via: "screen", tap: true }, DEFAULT_POLICY).ok, true);
	const plain = readBack(makeDraft({ effectKind: "plain", reversible: "yes" }));
	assert.equal(confirm(plain, { via: "screen" }, DEFAULT_POLICY).ok, true);
});

test("negated and not_affirmed come before needs_tap", () => {
	const spend = readBack(makeDraft({ effectKind: "spend" }));
	assert.equal(confirm(spend, { utterance: "아니, 취소", via: "voice" }, DEFAULT_POLICY).code, "negated");
	assert.equal(confirm(spend, { utterance: "알겠습니다", via: "voice" }, DEFAULT_POLICY).code, "not_affirmed");
});

test("confirm carries the resolved addressee and whether the owner named a persona", () => {
	const named = confirm(readBack(makeDraft()), { via: "screen" }, DEFAULT_POLICY);
	assert.deepEqual(named.work.to, { org: "acme", personaId: "sora" });
	assert.equal(named.work.requested, "sora");
	assert.equal(named.work.title, "Write the launch note");
	const byOrg = confirm(readBack(makeDraft({ to: "Acme" })), { via: "screen" }, DEFAULT_POLICY);
	assert.deepEqual(byOrg.work.to, { org: "acme", personaId: "mina" });
	assert.equal(byOrg.work.requested, null);
});

test("a draft addressed to a running session confirms into a message, not a work item", () => {
	const draft = readBack(
		createDraft({ to: { session: "sess-1" }, body: "build is ready" }, { now: NOW, makeId, registry: makeRegistry() }),
	);
	assert.deepEqual(draft.missing, []);
	assert.deepEqual(confirm(draft, { via: "screen" }, DEFAULT_POLICY), {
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

test("only a screen confirm goes without the owner's plain yes", () => {
	const draft = readBack(makeDraft());
	for (const via of [undefined, "keyboard"]) {
		assert.equal(confirm(draft, { utterance: "네, 50으로 해", via }, DEFAULT_POLICY).code, "not_affirmed", `${via}`);
		assert.equal(confirm(draft, { utterance: "네", via }, DEFAULT_POLICY).ok, true, `${via}`);
	}
	assert.equal(confirm(draft, { utterance: "", via: "screen" }, DEFAULT_POLICY).ok, true);
});

test("a draft that is no longer a draft gives bad_state before any other code", () => {
	const ready = cancel(readBack(makeDraft()));
	assert.equal(confirm(ready, { via: "screen" }, DEFAULT_POLICY).code, "bad_state");
	const incomplete = cancel(makeDraft({ title: "" }));
	assert.equal(confirm(incomplete, { utterance: "no", via: "voice" }, DEFAULT_POLICY).code, "bad_state");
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
