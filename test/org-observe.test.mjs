import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { runObserve } from "../src/org/observe.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const AT = Date.parse("2026-12-13T18:00:00Z");
const DAY = 86_400_000;
const line = (record) => `${JSON.stringify(record)}\n`;
const msg = (text, { at = AT, role = "user", inputSource = "interactive" } = {}) =>
	line({ type: "message", timestamp: new Date(at).toISOString(), inputSource, message: { role, content: text } });

function fixture(t) {
	const { home, cleanup } = makeTmpHome("org-observe-");
	t.after(cleanup);
	const agentDir = path.join(home, "agent");
	const orgHome = path.join(home, "org");
	const project = (name) => path.join(home, "projects", name);
	const session = (name, cwd, body) => {
		const file = path.join(agentDir, "sessions", "folder", `${name}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, line({ type: "session", timestamp: new Date(AT).toISOString(), cwd }) + body);
		return file;
	};
	const stored = (name) => JSON.parse(fs.readFileSync(path.join(orgHome, "office", "owner", `${name}.json`), "utf8"));
	const scan = (nowMs = NOW) => runObserve({ agentDir, home: orgHome, nowMs });
	return { orgHome, project, session, stored, scan };
}

test("only interactive and extension user messages count", (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("one"), msg("interactive") +
		msg([{ type: "image" }, { text: "extension" }, { text: "second part" }], { inputSource: "extension" }) +
		msg("other source", { inputSource: "injected" }) + msg("other role", { role: "assistant" }) + msg(" "));
	assert.equal(scan().recent.ownerMessages, 2);
});

test("five injected texts and two real ones count two", (t) => {
	const { project, session, scan } = fixture(t);
	const texts = [" <system-reminder", "\t<omo-context", "[omo-inbox] alert", "[REPORT] result", "org-order next", "hello", "there"];
	session("one", project("one"), texts.map((text) => msg(text)).join(""));
	assert.equal(scan().recent.ownerMessages, 2);
});

test("three session files are tallied in two projects", (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("large"), msg("first") + msg("second", { at: AT + 2 }));
	session("two", project("small"), msg("first"));
	session("three/deep", project("large"), msg("first"));
	const { recent } = scan();
	assert.equal(recent.sessions, 3);
	assert.equal(recent.ownerMessages, 4);
	assert.deepEqual(recent.projects, [
		{ key: project("large"), name: "large", sessions: 2, ownerMessages: 3, firstAt: AT, lastAt: AT + 2 },
		{ key: project("small"), name: "small", sessions: 1, ownerMessages: 1, firstAt: AT, lastAt: AT },
	]);
});

test("with more than 30 projects 30 rows are listed and the totals and the routine still count every message", (t) => {
	const { project, session, scan } = fixture(t);
	for (let i = 0; i < 31; i += 1) {
		session(`s${i}`, project(`p${String(i).padStart(2, "0")}`), msg("hello") + (i === 0 ? msg("again", { at: AT + 1 }) : ""));
	}
	const { recent, routine } = scan();
	assert.equal(recent.projects.length, 30);
	assert.equal(recent.otherProjects, 1);
	assert.equal(recent.sessions, 31);
	assert.equal(recent.ownerMessages, 32);
	assert.equal(routine.ownerMessages, 32);
	assert.equal(routine.table.flat().reduce((sum, count) => sum + count, 0), 32);
});

test("the routine uses a 7×24 policy-local table starting on Monday", (t) => {
	const { orgHome, project, session, scan } = fixture(t);
	fs.mkdirSync(orgHome, { recursive: true });
	fs.writeFileSync(path.join(orgHome, "policy.json"), JSON.stringify({ tz: "+06:30" }));
	session("one", project("one"), msg("Monday locally") + msg("Sunday locally", { at: AT - 60 * 60_000 }));
	const out = scan();
	assert.equal(out.tz, "+06:30");
	assert.equal(out.routine.table.length, 7);
	assert.ok(out.routine.table.every((row) => row.length === 24));
	assert.equal(out.routine.table[0][0], 1);
	assert.equal(out.routine.table[6][23], 1);
	assert.equal(out.routine.table.flat().reduce((sum, n) => sum + n, 0), out.recent.ownerMessages);
});

test("the 30-day window excludes older messages and retains them for 35 days", (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("one"), msg("within", { at: NOW - 30 * DAY }) +
		msg("too old", { at: NOW - 31 * DAY }) + msg("expired", { at: NOW - 36 * DAY }));
	assert.equal(scan().recent.ownerMessages, 1);
	assert.deepEqual(Object.values(stored("observe-state").files)[0].hits, [NOW - 30 * DAY, NOW - 31 * DAY]);
});

test("a state file that cannot be used is dropped and the sessions are read again", (t) => {
	const { orgHome, project, session, scan } = fixture(t);
	session("one", project("one"), msg("hello"));
	const stateFile = path.join(orgHome, "office", "owner", "observe-state.json");
	for (const text of ["{ not json", JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, files: { "folder/one.jsonl": { size: 1 } } })]) {
		scan();
		fs.writeFileSync(stateFile, text);
		assert.equal(scan().recent.ownerMessages, 1, text);
	}
});

test("a persona session under the org home is not counted", (t) => {
	const { orgHome, session, scan } = fixture(t);
	session("one", path.join(orgHome, "office", "chief"), msg("private"));
	session("two", `${orgHome}-neighbor`, msg("owner"));
	assert.equal(scan().recent.ownerMessages, 1);
	assert.deepEqual(scan().recent.requests.map(({ request }) => request), ["owner"]);
});

test("requests contain each top-level session's first owner line, newest first and clipped", (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("one"), msg(" one \n \t first ") + msg("not first", { at: AT + 30 }));
	session("two", project("two"), msg("x".repeat(230), { at: AT + 10 }));
	session("two/child", project("two"), msg("child", { at: AT + 50 }));
	assert.deepEqual(scan().recent.requests, [
		{ at: AT + 10, project: "two", request: "x".repeat(200) },
		{ at: AT, project: "one", request: "one first" },
	]);
});

test("runObserve writes its summary and incremental state, then reopens no unchanged session", (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("one"), msg("data"));
	const out = scan();
	assert.deepEqual(out, stored("observe"));
	assert.deepEqual(out.sources, [{ id: "here", kind: "sessions", files: 1, read: 1 }]);
	assert.equal(stored("observe-state").v, 1);
	assert.equal(Object.values(stored("observe-state").files).length, 1);
	const open = fs.openSync;
	const inspected = [];
	t.mock.method(fs, "openSync", (file, ...args) => {
		if (String(file).endsWith(".jsonl")) inspected.push(file);
		return open(file, ...args);
	});
	assert.deepEqual(scan().sources, [{ id: "here", kind: "sessions", files: 1, read: 0 }]);
	assert.deepEqual(inspected, []);
});

test("an appended owner line is read starting at the saved byte offset", (t) => {
	const { project, session, scan, stored } = fixture(t);
	const file = session("one", project("one"), msg("먼저"));
	scan();
	const offset = Object.values(stored("observe-state").files)[0].offset;
	assert.equal(offset, fs.statSync(file).size);
	fs.appendFileSync(file, msg("next", { at: AT + 1 }));
	const read = fs.readSync;
	const positions = [];
	t.mock.method(fs, "readSync", (fd, buffer, start, length, position) => {
		if (position != null) positions.push(position);
		return read(fd, buffer, start, length, position);
	});
	assert.equal(scan().recent.ownerMessages, 2);
	assert.deepEqual(positions, [offset]);
});

test("a shrunk file is reparsed from zero", (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("original"), msg("original text".repeat(40)) + msg("removed"));
	scan();
	const file = session("one", project("new"), msg("new"));
	const out = scan();
	assert.equal(out.recent.ownerMessages, 1);
	assert.deepEqual(out.recent.requests, [{ at: AT, project: "new", request: "new" }]);
	assert.equal(Object.values(stored("observe-state").files)[0].offset, fs.statSync(file).size);
});

test("a valid but unterminated line waits for its newline", (t) => {
	const { project, session, scan, stored } = fixture(t);
	const pending = msg("finish later");
	const file = session("one", project("one"), pending.slice(0, -1));
	assert.equal(scan().recent.ownerMessages, 0);
	assert.equal(Object.values(stored("observe-state").files)[0].offset, fs.statSync(file).size - Buffer.byteLength(pending) + 1);
	fs.appendFileSync(file, "\n");
	assert.equal(scan().recent.ownerMessages, 1);
});

test("an unseen session whose mtime predates the window is recorded but not opened", (t) => {
	const { project, session, scan, stored } = fixture(t);
	const file = session("one", project("one"), msg("not opened"));
	const old = (NOW - 31 * DAY) / 1000;
	fs.utimesSync(file, old, old);
	const out = scan();
	assert.equal(out.sources[0].read, 0);
	assert.deepEqual(Object.values(stored("observe-state").files)[0].hits, []);
});

test("a long ignored record and a UTF-8 owner line spanning chunks are read in bounded chunks", (t) => {
	const { project, session, scan } = fixture(t);
	const cap = 1024 * 1024;
	session("one", project("one"), line({ type: "tool", payload: "x".repeat(cap) }) + msg("한".repeat(cap)));
	const read = fs.readSync;
	const requests = [];
	t.mock.method(fs, "readSync", (fd, buffer, start, length, position) => {
		if (position != null) requests.push(length);
		return read(fd, buffer, start, length, position);
	});
	assert.equal(scan().recent.requests[0].request, "한".repeat(200));
	assert.ok(requests.length > 1 && requests.every((n) => n <= cap));
});
