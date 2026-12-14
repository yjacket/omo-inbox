import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as charter from "../src/org/charter.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const cli = "node C:/tools/inbox-cli.mjs";
const org = { id: "dev", name: "개발", headId: "dev-head", finalGoals: ["출시"], budget: { period: "week", usd: 10 }, remote: null };
const persona = {
	id: "writer", org: "dev", kind: "role", name: "작가", role: "문서", mission: "설명서를 쓴다",
	owns: ["README", "도움말"], notOwns: ["코드"], model: null, thinking: "high", runtime: "headless",
	budget: { period: "week", usd: 1 }, state: "active", rev: 1, predecessors: [], successors: [], createdAt: "2026-01-01T00:00:00Z",
};
const head = { ...persona, id: "dev-head", kind: "head", name: "책임", owns: ["계획"] };
const chief = { ...persona, id: "chief", org: "office", kind: "chief", name: "실장", owns: ["감사"] };
const consultant = { ...chief, id: "advisor", kind: "consultant", role: "consultant", name: "자문", owns: ["조직안"] };
const { FACTS_START, FACTS_END, renderGlobal, renderOrg, renderPersona, renderVoice, scaffold } = charter;

function firstLine(text) {
	return text.split("\n")[0];
}

test("each render starts with its layer marker and id", () => {
	assert.equal(firstLine(renderGlobal({ cli })), "<!-- omo-org layer=global v=1 id=global -->");
	assert.equal(firstLine(renderOrg(org, { cli })), "<!-- omo-org layer=org v=2 id=dev -->");
	assert.equal(firstLine(renderPersona(persona, org, { cli })), "<!-- omo-org layer=persona v=1 id=writer -->");
	assert.equal(firstLine(renderVoice()), "<!-- omo-org layer=voice v=2 id=voice -->");
});

test("the chief charter renders the survey and consultant hire commands from cli", () => {
	const text = renderPersona(chief, null, { cli });
	for (const command of ["docket show <id>", "owner observe", "survey report --file <file>", "consultant hire --name <name>", "docket done <id>"]) {
		assert.ok(text.includes(`${cli} org ${command}`), command);
	}
	assert.equal(firstLine(text), "<!-- omo-org layer=persona v=2 id=chief -->");
});

test("the consultant charter renders the plan command and the consultant marker", () => {
	const text = renderPersona(consultant, null, { cli });
	assert.ok(text.includes(`${cli} org plan propose --file <file>`));
	assert.ok(text.includes("ownerText"));
	assert.equal(firstLine(text), "<!-- omo-org layer=persona v=1 id=advisor -->");
	assert.equal(firstLine(text), charter.marker("persona", consultant.id, consultant.kind));
});

test("the role and head charter bytes are unchanged", () => {
	for (const [p, checksum] of [
		[persona, "4b14457be13969d3e8731a5ee11acad67c12ea3f10b3d2fa0df37317674bc3ed"],
		[head, "4a314ecd066eece1efed3794d48e47501b8468db68734a0c7c94192e79b75f54"],
	]) {
		assert.equal(createHash("sha256").update(renderPersona(p, org, { cli })).digest("hex"), checksum);
	}
});

test("a team's name is present only in the facts block", () => {
	const text = renderOrg(org, { cli });
	const start = text.indexOf(FACTS_START);
	const end = text.indexOf(FACTS_END, start);
	assert.ok(text.slice(start, end).includes(org.name));
	assert.equal((text.slice(0, start) + text.slice(end)).includes(org.name), false);
});

test("persona text carries name, mission and every owns entry", () => {
	const text = renderPersona(persona, org, { cli });
	for (const s of [persona.name, persona.mission, ...persona.owns]) assert.ok(text.includes(s), s);
});

test("global layer carries the cli string verbatim", () => {
	assert.ok(renderGlobal({ cli }).includes(`${cli} org order show`));
	assert.ok(renderGlobal({ cli }).includes(`${cli} org docket done`));
});

test("voice layer names the live tools and result codes it relies on", () => {
	const text = renderVoice();
	for (const id of ["draft_instruction", "confirm_instruction", "revise_instruction", "next_item", "topic", "where_are_we", "needs_tap", "speech"]) {
		assert.ok(text.includes("`" + id + "`"), id);
	}
});

function fsIo() {
	const writes = [];
	return {
		writes,
		exists: (f) => fs.existsSync(f),
		read: (f) => fs.readFileSync(f, "utf8"),
		write: (f, t) => {
			writes.push(f);
			fs.mkdirSync(path.dirname(f), { recursive: true });
			fs.writeFileSync(f, t);
		},
	};
}

test("scaffold creates the consultant charter under office and skips a retired consultant", (t) => {
	const { home, cleanup } = makeTmpHome("org-charter-");
	t.after(cleanup);
	const active = { ...consultant, home: path.join(home, "office", consultant.id) };
	const retired = { ...consultant, id: "retired-advisor", home: path.join(home, "office", "retired-advisor"), state: "retired" };
	const io = fsIo();
	scaffold({ home, registry: { orgs: [], personas: [chief, active, retired] }, cli, ...io });
	const file = path.join(active.home, "AGENTS.md");
	assert.equal(io.read(file), renderPersona({ ...active, predecessorMemory: [] }, null, { cli }));
	assert.equal(firstLine(io.read(file)), "<!-- omo-org layer=persona v=1 id=advisor -->");
	assert.equal(io.exists(path.join(retired.home, "AGENTS.md")), false);
});

test("scaffold writes missing files, updates only facts, keeps same facts untouched", (t) => {
	const { home, cleanup } = makeTmpHome("org-charter-");
	t.after(cleanup);
	const registry = { v: 1, orgs: [org], personas: [chief, head, persona], bannedNames: [] };
	const io = fsIo();
	const first = scaffold({ home, registry, cli, ...io });
	const file = path.join(home, "dev", "writer", "AGENTS.md");
	assert.equal(io.writes.length, 6);
	assert.ok(fs.existsSync(path.join(home, "office", "chief", "AGENTS.md")));
	assert.equal(first[file], "created");

	const edited = fs.readFileSync(file, "utf8") + "\n소유자가 덧붙인 줄\n";
	fs.writeFileSync(file, edited);
	const io2 = fsIo();
	const same = scaffold({ home, registry, cli, ...io2 });
	assert.equal(io2.writes.length, 0);
	assert.equal(same[file], "kept");
	assert.equal(fs.readFileSync(file, "utf8"), edited);

	const changed = { ...registry, personas: [chief, head, { ...persona, mission: "도움말을 고친다" }] };
	const io3 = fsIo();
	const res = scaffold({ home, registry: changed, cli, ...io3 });
	assert.deepEqual(io3.writes, [file]);
	assert.equal(res[file], "updated");
	const after = fs.readFileSync(file, "utf8");
	assert.ok(after.includes("도움말을 고친다"));
	assert.ok(after.endsWith("\n소유자가 덧붙인 줄\n"));
	const start = after.indexOf("<!-- org:facts:start -->");
	assert.equal(after.slice(0, start), edited.slice(0, start));
});

test("D11 a charter file with a lower layer version is rewritten whole, the same version keeps the facts-only merge", (t) => {
	const { home, cleanup } = makeTmpHome("org-charter-");
	t.after(cleanup);
	const registry = { v: 1, orgs: [org], personas: [chief, head, persona], bannedNames: [] };
	scaffold({ home, registry, cli, ...fsIo() });
	const voice = path.join(home, "voice.md");
	const agents = path.join(home, "AGENTS.md");
	const team = path.join(home, org.id, "AGENTS.md");
	const chiefFile = path.join(home, "office", "chief", "AGENTS.md");
	fs.writeFileSync(voice, "<!-- omo-org layer=voice v=1 id=voice -->\n# 옛 규칙\n");
	fs.writeFileSync(team, `<!-- omo-org layer=org v=1 id=dev -->\n# ${org.name}\n`);
	fs.writeFileSync(chiefFile, "<!-- omo-org layer=persona v=1 id=chief -->\n# 옛 규칙\n");
	const ownerLine = "\n소유자가 덧붙인 줄\n";
	fs.writeFileSync(agents, fs.readFileSync(agents, "utf8") + ownerLine);
	const io = fsIo();
	const results = scaffold({ home, registry, cli, ...io });
	assert.deepEqual(io.writes, [voice, team, chiefFile]);
	assert.equal(results[voice], "updated");
	assert.equal(fs.readFileSync(voice, "utf8"), renderVoice());
	assert.equal(fs.readFileSync(team, "utf8"), renderOrg(org, { cli }));
	assert.equal(fs.readFileSync(chiefFile, "utf8"), renderPersona({ ...chief, predecessorMemory: [] }, null, { cli }));
	assert.equal(results[agents], "kept");
	assert.ok(fs.readFileSync(agents, "utf8").endsWith(ownerLine));
	const again = fsIo();
	scaffold({ home, registry, cli, ...again });
	assert.deepEqual(again.writes, []);
});
