import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { ID_RE, isId, memoryIdFor, orgHome, orgPaths, personaHome } from "../src/org/paths.mjs";
import { OrgError, appendJsonl, makeId, readJson, readJsonl, writeJsonIfChanged } from "../src/org/store.mjs";

test("orgHome prefers OMO_ORG_HOME", () => {
	assert.equal(orgHome({ OMO_ORG_HOME: "C:/org" }, "C:/home/u", "C:/tmp/inbox"), "C:/org");
});

test("orgHome takes the default inbox home written in another letter case as the default one", { skip: process.platform !== "win32" }, () => {
	assert.equal(orgHome({}, "C:/Home/U", "c:/home/u/.omo-inbox"), path.join("C:/Home/U", ".omo-org"));
});

test("orgHome uses <home>/.omo-org for the default inbox home", () => {
	assert.equal(orgHome({}, "C:/home/u"), path.join("C:/home/u", ".omo-org"));
	assert.equal(orgHome({ OMO_INBOX_HOME: path.join("C:/home/u", ".omo-inbox") }, "C:/home/u"), path.join("C:/home/u", ".omo-org"));
	assert.equal(orgHome({}, "C:/home/u", path.join("C:/home/u", ".omo-inbox")), path.join("C:/home/u", ".omo-org"));
});

test("orgHome uses <inbox home>/org for a non-default inbox home", () => {
	assert.equal(orgHome({ OMO_INBOX_HOME: "C:/tmp/inbox" }, "C:/home/u"), path.join("C:/tmp/inbox", "org"));
	assert.equal(orgHome({}, "C:/home/u", "C:/tmp/inbox"), path.join("C:/tmp/inbox", "org"));
});

test("orgPaths holds every fixed path and the parameterized record paths", () => {
	const home = "C:/org-home";
	const p = orgPaths(home);
	assert.equal(p.home, home);
	assert.equal(p.registry, path.join(home, "registry.json"));
	assert.equal(p.policy, path.join(home, "policy.json"));
	assert.equal(p.voice, path.join(home, "voice.md"));
	assert.equal(p.agents, path.join(home, "AGENTS.md"));
	assert.equal(p.chiefAgents, path.join(home, "office", "chief", "AGENTS.md"));
	assert.equal(p.calendar, path.join(home, "calendar.json"));
	assert.equal(p.workFile("w-260607-aaaaaa"), path.join(home, "ledger", "work", "w-260607-aaaaaa.json"));
	assert.equal(p.eventsFile("2026-12"), path.join(home, "ledger", "events-2026-12.jsonl"));
	assert.equal(p.commandsFile("2026-12"), path.join(home, "ledger", "commands-2026-12.jsonl"));
	assert.equal(p.draftFile("d-260607-aaaaaa"), path.join(home, "drafts", "d-260607-aaaaaa.json"));
	assert.equal(p.docketFile("k-260607-aaaaaa"), path.join(home, "dockets", "k-260607-aaaaaa.json"));
	assert.equal(p.proposalFile("p-260607-aaaaaa"), path.join(home, "proposals", "p-260607-aaaaaa.json"));
	assert.equal(p.reminderFile("r1"), path.join(home, "reminders", "r1.json"));
	assert.equal(p.topicsEvents, path.join(home, "topics", "events.jsonl"));
	assert.equal(p.telemetryFile("2026-12"), path.join(home, "telemetry", "2026-12.jsonl"));
	assert.equal(p.improveState, path.join(home, "improve", "state.json"));
	assert.equal(p.improveCycle(3), path.join(home, "improve", "cycles", "3.json"));
	assert.equal(p.importFile("acme"), path.join(home, "imports", "acme.json"));
	assert.equal(p.orgAgents("acme"), path.join(home, "acme", "AGENTS.md"));
	assert.equal(p.orgGoals("acme"), path.join(home, "acme", "goals.json"));
	assert.equal(p.sessions, path.join(home, "sessions.jsonl"));
	assert.equal(p.paused, path.join(home, "paused"));
	assert.equal(p.auditLast, path.join(home, "audit-last.json"));
	assert.equal(p.gitignore, path.join(home, ".gitignore"));
});

test("personaHome gives a role its org folder and the chief office/chief", () => {
	assert.equal(personaHome("C:/org", "acme", "writer"), path.join("C:/org", "acme", "writer"));
	assert.equal(personaHome("C:/org", "office", "chief"), path.join("C:/org", "office", "chief"));
	assert.equal(personaHome("C:/org", "office", "someone"), path.join("C:/org", "office", "chief"));
});

test("personaHome separates a consultant's office home from the chief's", () => {
	assert.equal(personaHome("C:/org", "office", "someone", "chief"), path.join("C:/org", "office", "chief"));
	assert.equal(personaHome("C:/org", "office", "advisor", "consultant"), path.join("C:/org", "office", "advisor"));
});

test("orgPaths locates startup state, survey reports, and owner observations", () => {
	const home = "C:/org";
	const p = orgPaths(home);
	assert.equal(p.startup, path.join(home, "office", "startup.json"));
	assert.equal(p.surveys, path.join(home, "office", "survey"));
	assert.equal(p.surveyFile("s-260607-aaaaaa"), path.join(p.surveys, "s-260607-aaaaaa.json"));
	assert.equal(p.observe, path.join(home, "office", "owner", "observe.json"));
	assert.equal(p.observeState, path.join(home, "office", "owner", "observe-state.json"));
});

test("orgPaths locates the owner's sources, profile, routine, duty and week plan under office/owner", () => {
	const home = "C:/org";
	const p = orgPaths(home);
	const owner = path.join(home, "office", "owner");
	assert.equal(p.sources, path.join(owner, "sources.json"));
	assert.equal(p.profile, path.join(owner, "profile.json"));
	assert.equal(p.routine, path.join(owner, "routine.json"));
	assert.equal(p.duty, path.join(owner, "duty.json"));
	assert.equal(p.weekplan, path.join(owner, "weekplan.json"));
});

test("memoryIdFor resolves the dir and appends eight hex digits of its sha256", () => {
	assert.equal(memoryIdFor("C:\\dev\\omo\\omo-inbox", path.win32.resolve), "omo-inbox-e1215aaf");
});

test("isId accepts the contracted org and persona ids only", () => {
	assert.equal(ID_RE.source, "^[a-z][a-z0-9-]{1,30}$");
	assert.equal(isId("chief"), true);
	assert.equal(isId("a1"), true);
	assert.equal(isId("a"), false);
	assert.equal(isId("A"), false);
	assert.equal(isId("a b"), false);
	assert.equal(isId("a".repeat(40)), false);
	assert.equal(isId(7), false);
});

test("readJson returns the fallback only for a missing file and rejects broken JSON", () => {
	const tmp = makeTmpHome();
	try {
		assert.deepEqual(readJson(path.join(tmp.home, "none.json"), { v: 0 }), { v: 0 });
		const broken = path.join(tmp.home, "broken.json");
		fs.writeFileSync(broken, "{broken");
		assert.throws(() => readJson(broken, { v: 0 }), (error) => {
			assert.equal(error instanceof OrgError, true);
			assert.equal(error.code, "bad_json");
			assert.match(error.message, /broken\.json/);
			return true;
		});
		const good = path.join(tmp.home, "good.json");
		fs.writeFileSync(good, JSON.stringify({ v: 1 }));
		assert.deepEqual(readJson(good, { v: 0 }), { v: 1 });
	} finally {
		tmp.cleanup();
	}
});

test("writeJsonIfChanged writes 2-space JSON once and leaves no tmp file", () => {
	const tmp = makeTmpHome();
	try {
		const file = path.join(tmp.home, "nested", "value.json");
		assert.equal(writeJsonIfChanged(file, { a: 1 }), true);
		assert.equal(fs.readFileSync(file, "utf8"), "{\n  \"a\": 1\n}\n");
		assert.equal(fs.existsSync(`${file}.tmp`), false);
		assert.equal(writeJsonIfChanged(file, { a: 1 }), false);
		assert.equal(writeJsonIfChanged(file, { a: 2 }), true);
		assert.equal(readJson(file).a, 2);
	} finally {
		tmp.cleanup();
	}
});

test("appendJsonl numbers lines 1, 2 and continues at 3 after a read", () => {
	const tmp = makeTmpHome();
	try {
		const file = path.join(tmp.home, "ledger", "events-2026-12.jsonl");
		assert.equal(appendJsonl(file, { at: "t", type: "created" }).seq, 1);
		assert.equal(appendJsonl(file, { at: "t", type: "confirmed" }).seq, 2);
		const first = readJsonl(file);
		assert.equal(first.records.length, 2);
		assert.equal(first.torn, false);
		assert.equal(appendJsonl(file, { at: "t", type: "routed" }).seq, 3);
		assert.equal(appendJsonl(file, { at: "t", type: "assigned" }, { seq: 10 }).seq, 10);
		assert.equal(appendJsonl(file, { at: "t", type: "acked" }).seq, 11);
		assert.deepEqual(readJsonl(file).records.map((r) => r.seq), [1, 2, 3, 10, 11]);
	} finally {
		tmp.cleanup();
	}
});

test("readJsonl keeps the full records and reports a torn final line", () => {
	const tmp = makeTmpHome();
	try {
		const file = path.join(tmp.home, "events.jsonl");
		fs.writeFileSync(file, "{\"seq\":1}\n{\"seq\":2}\n{\"seq\":");
		const result = readJsonl(file);
		assert.deepEqual(result.records, [{ seq: 1 }, { seq: 2 }]);
		assert.equal(result.torn, true);
	} finally {
		tmp.cleanup();
	}
});

test("appendJsonl with an explicit seq does not parse completed lines", () => {
	const tmp = makeTmpHome();
	try {
		const file = path.join(tmp.home, "events.jsonl");
		fs.writeFileSync(file, "not json\n");
		const line = appendJsonl(file, { at: "t", type: "created" }, { seq: 42 });
		assert.equal(line.seq, 42);
		assert.equal(fs.readFileSync(file, "utf8"), "not json\n" + JSON.stringify(line) + "\n");
	} finally {
		tmp.cleanup();
	}
});

test("appendJsonl repairs only an unterminated tail and keeps a valid final record without a newline", () => {
	const tmp = makeTmpHome();
	try {
		const file = path.join(tmp.home, "events.jsonl");
		fs.writeFileSync(file, "{\"seq\":1}\n{\"seq\":");
		appendJsonl(file, { type: "created" }, { seq: 3 });
		assert.deepEqual(readJsonl(file), { records: [{ seq: 1 }, { type: "created", seq: 3 }], torn: false });
		fs.writeFileSync(file, "{\"seq\":4}");
		assert.equal(appendJsonl(file, { type: "created" }).seq, 5);
		assert.deepEqual(readJsonl(file).records.map(({ seq }) => seq), [4, 5]);

		const corrupt = "{\"seq\":1}\n{\"seq\":\n{\"seq\":3}";
		fs.writeFileSync(file, corrupt);
		assert.throws(() => readJsonl(file), { code: "bad_jsonl" });
		assert.throws(() => appendJsonl(file, { type: "created" }), { code: "bad_jsonl" });
		assert.equal(fs.readFileSync(file, "utf8"), corrupt);
	} finally {
		tmp.cleanup();
	}
});

test("makeId formats prefix-YYMMDD-xxxxxx from the clock and rand", () => {
	const at = Date.UTC(2026, 11, 7, 23, 30);
	assert.equal(makeId("w", at, () => Buffer.alloc(6, 0)), "w-261207-aaaaaa");
	assert.equal(makeId("w", Date.UTC(2026, 5, 7), () => Buffer.alloc(6, 0)), "w-260607-aaaaaa");
	assert.match(makeId("w", at), /^w-261207-[a-z0-9]{6}$/);
});

test("OrgError is an Error that carries its code", () => {
	const error = new OrgError("stale", "rev is stale");
	assert.equal(error instanceof Error, true);
	assert.equal(error.name, "OrgError");
	assert.equal(error.code, "stale");
	assert.equal(error.message, "rev is stale");
});
