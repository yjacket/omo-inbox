import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { initialState } from "../web/live-core.js";

test("a live roster refresh clears a fired recipient for both draft-addressing paths", async () => {
	const source = fs.readFileSync(new URL("../web/live.js", import.meta.url), "utf8");
	const page = source.slice(0, source.indexOf("// ---------- wiring ----------")).replace(/^import .+;\s*$/gm, "");
	class Element {
		firstElementChild = { textContent: "" };
		style = { setProperty() {} };
		setAttribute() {}
		append() {}
		addEventListener() {}
		contains() { return false; }
		replaceChildren() {}
		replaceWith() {}
	}
	const elements = new Map();
	const createElement = () => new Element();
	const document = {
		adoptedStyleSheets: [], body: createElement(),
		createElement, createElementNS: createElement,
		getElementById(id) {
			if (!elements.has(id)) elements.set(id, createElement());
			return elements.get(id);
		},
	};
	const org = { id: "team", name: "팀" };
	const persona = { id: "worker", org: org.id, name: "미래", kind: "role", state: "active", running: 0 };
	const leader = { ...persona, id: "leader", name: "리더", kind: "head" };
	const response = { exists: true, orgs: [org], personas: [leader, persona], personaSessions: [] };
	const fetch = async () => ({ ok: true, json: async () => structuredClone(response) });
	const run = new Function("document", "location", "localStorage", "navigator", "initialState", "fetch", "Node", "CSSStyleSheet", `${page}
		const wide = { matches: true };
		render = renderRoster;
		const revisions = [];
		toolResult = async (...args) => { revisions.push(args); return { draft: { id: "draft" } }; };
		return { pick, loadOrg, addressed, readdressed, revisions };
	`);
	const live = run(document, { search: "?c=roster-test" }, { getItem: () => null, setItem() {} }, { onLine: true },
		initialState, fetch, Element, class { replaceSync() {} });
	await live.loadOrg();
	await live.pick("persona", persona.id);
	assert.equal(elements.get("rosterSum").textContent, "받는 이 미래");
	response.personas = [leader];
	await live.loadOrg();
	const args = { to: leader.name, title: "문서" };
	const reply = { draft: { id: "draft" }, cards: [] };
	const addressed = live.addressed("draft_instruction", args);
	const updatedReply = await live.readdressed("turn", reply);
	assert.deepEqual({
		summary: elements.get("rosterSum").textContent,
		addressed,
		updatedReply,
		revisions: live.revisions,
	}, { summary: "", addressed: args, updatedReply: reply, revisions: [] });
});
