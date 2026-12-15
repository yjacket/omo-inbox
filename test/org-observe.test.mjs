import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { buildRoutine, routineTable } from "../src/org/owner.mjs";
import { runObserve } from "../src/org/observe.mjs";
import { chiefOnly } from "./helpers/org-world.mjs";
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
	const scan = (nowMs = NOW, options = {}) => runObserve({ agentDir, home: orgHome, nowMs, ...options });
	return { orgHome, project, session, stored, scan };
}

test("only interactive and extension user messages count", async (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("one"), msg("interactive") +
		msg([{ type: "image" }, { text: "extension" }, { text: "second part" }], { inputSource: "extension" }) +
		msg("other source", { inputSource: "injected" }) + msg("other role", { role: "assistant" }) + msg(" "));
	assert.equal((await scan()).recent.ownerMessages, 2);
});

test("five injected texts and two real ones count two", async (t) => {
	const { project, session, scan } = fixture(t);
	const texts = [" <system-reminder", "\t<omo-context", "[omo-inbox] alert", "[REPORT] result", "org-order next", "hello", "there"];
	session("one", project("one"), texts.map((text) => msg(text)).join(""));
	assert.equal((await scan()).recent.ownerMessages, 2);
});

test("three session files are tallied in two projects", async (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("large"), msg("first") + msg("second", { at: AT + 2 }));
	session("two", project("small"), msg("first"));
	session("three/deep", project("large"), msg("first"));
	const { recent } = await scan();
	assert.equal(recent.sessions, 3);
	assert.equal(recent.ownerMessages, 4);
	assert.deepEqual(recent.projects, [
		{ key: project("large"), name: "large", sessions: 2, ownerMessages: 3, firstAt: AT, lastAt: AT + 2 },
		{ key: project("small"), name: "small", sessions: 1, ownerMessages: 1, firstAt: AT, lastAt: AT },
	]);
});

test("survey docket counts three session files by project and weekday-hour over 30 days", async (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("large"), msg("first") + msg("second", { at: NOW - 30 * DAY }));
	session("two", project("small"), msg("first") + msg("outside", { at: NOW - 31 * DAY }));
	session("three", project("large"), msg("first"));
	const w = await chiefOnly();
	t.after(w.cleanup);
	w.clock = NOW;
	w.writeSummary(await scan());
	await w.tick();
	const survey = w.dockets().find(({ kind }) => kind === "survey");
	const { recent, routine } = (await w.kernel.query.docket(survey.id)).facts;
	assert.equal(recent.projects.reduce((sum, p) => sum + p.sessions, 0), 3);
	assert.deepEqual(recent.projects.map((p) => [p.name, p.sessions, p.ownerMessages]), [["large", 2, 3], ["small", 1, 1]]);
	assert.equal(recent.ownerMessages, 4);
	assert.equal(routine.table.length, 7);
	assert.ok(routine.table.every((row) => row.length === 24));
	assert.equal(routine.table.flat().reduce((sum, count) => sum + count, 0), recent.ownerMessages);
});

test("with more than 30 projects 30 rows are listed and the totals and the routine still count every message", async (t) => {
	const { project, session, scan } = fixture(t);
	for (let i = 0; i < 31; i += 1) {
		session(`s${i}`, project(`p${String(i).padStart(2, "0")}`), msg("hello") + (i === 0 ? msg("again", { at: AT + 1 }) : ""));
	}
	const { recent, routine } = await scan();
	assert.equal(recent.projects.length, 30);
	assert.equal(recent.otherProjects, 1);
	assert.equal(recent.sessions, 31);
	assert.equal(recent.ownerMessages, 32);
	assert.equal(routine.ownerMessages, 32);
	assert.equal(routine.table.flat().reduce((sum, count) => sum + count, 0), 32);
});

test("the routine uses a 7×24 policy-local table starting on Monday", async (t) => {
	const { orgHome, project, session, scan } = fixture(t);
	fs.mkdirSync(orgHome, { recursive: true });
	fs.writeFileSync(path.join(orgHome, "policy.json"), JSON.stringify({ tz: "+06:30" }));
	session("one", project("one"), msg("Monday locally") + msg("Sunday locally", { at: AT - 60 * 60_000 }));
	const out = await scan();
	assert.equal(out.tz, "+06:30");
	assert.equal(out.routine.table.length, 7);
	assert.ok(out.routine.table.every((row) => row.length === 24));
	assert.equal(out.routine.table[0][0], 1);
	assert.equal(out.routine.table[6][23], 1);
	assert.equal(out.routine.table.flat().reduce((sum, n) => sum + n, 0), out.recent.ownerMessages);
});

test("the 30-day window excludes older messages and retains them for 35 days", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("one"), msg("within", { at: NOW - 30 * DAY }) +
		msg("too old", { at: NOW - 31 * DAY }) + msg("expired", { at: NOW - 36 * DAY }));
	assert.equal((await scan()).recent.ownerMessages, 1);
	assert.deepEqual(Object.values(stored("observe-state").files)[0].hits, [NOW - 30 * DAY, NOW - 31 * DAY]);
});

test("a state file that cannot be used is dropped and the sessions are read again", async (t) => {
	const { orgHome, project, session, scan } = fixture(t);
	session("one", project("one"), msg("hello"));
	const stateFile = path.join(orgHome, "office", "owner", "observe-state.json");
	for (const text of ["{ not json", JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, files: { "folder/one.jsonl": { size: 1 } }, screens: "none" })]) {
		await scan();
		fs.writeFileSync(stateFile, text);
		assert.equal((await scan()).recent.ownerMessages, 1, text);
	}
});

test("a second run on the same data at the same time rewrites neither the scan state nor the routine, and new data rewrites all", async (t) => {
	const { orgHome, project, session, scan } = fixture(t);
	const file = session("one", project("one"), msg("hello"));
	await scan();
	const dir = path.join(orgHome, "office", "owner");
	const names = fs.readdirSync(dir).sort();
	assert.deepEqual(names, ["observe-state.json", "observe.json", "routine.json"]);
	const old = new Date("2020-01-01T00:00:00Z");
	const backdate = () => names.forEach((name) => fs.utimesSync(path.join(dir, name), old, old));
	const written = () => names.filter((name) => fs.statSync(path.join(dir, name)).mtimeMs !== old.getTime());
	backdate();
	await scan();
	// observe.json is also the record of the run (how many files it read), so it alone is written again.
	assert.deepEqual(written(), ["observe.json"]);
	fs.appendFileSync(file, msg("again", { at: AT + 5 }));
	backdate();
	await scan();
	assert.deepEqual(written(), names);
});

test("a persona session under the org home is not counted", async (t) => {
	const { orgHome, session, scan } = fixture(t);
	session("one", path.join(orgHome, "office", "chief"), msg("private"));
	session("two", `${orgHome}-neighbor`, msg("owner"));
	assert.equal((await scan()).recent.ownerMessages, 1);
	assert.deepEqual((await scan()).recent.requests.map(({ request }) => request), ["owner"]);
});

test("requests contain each top-level session's first owner line, newest first and clipped", async (t) => {
	const { project, session, scan } = fixture(t);
	session("one", project("one"), msg(" one \n \t first ") + msg("not first", { at: AT + 30 }));
	session("two", project("two"), msg("x".repeat(230), { at: AT + 10 }));
	session("two/child", project("two"), msg("child", { at: AT + 50 }));
	assert.deepEqual((await scan()).recent.requests, [
		{ at: AT + 10, project: "two", request: "x".repeat(200) },
		{ at: AT, project: "one", request: "one first" },
	]);
});

test("runObserve writes its summary and incremental state, then reopens no unchanged session", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("one"), msg("data"));
	const out = await scan();
	assert.deepEqual(out, stored("observe"));
	assert.deepEqual(out.sources, [{ id: "here", kind: "sessions", files: 1, read: 1, state: "ok", reason: null }]);
	assert.equal(stored("observe-state").v, 1);
	assert.equal(Object.values(stored("observe-state").files).length, 1);
	const open = fs.openSync;
	const inspected = [];
	t.mock.method(fs, "openSync", (file, ...args) => {
		if (String(file).endsWith(".jsonl")) inspected.push(file);
		return open(file, ...args);
	});
	assert.deepEqual((await scan()).sources, [{ id: "here", kind: "sessions", files: 1, read: 0, state: "ok", reason: null }]);
	assert.deepEqual(inspected, []);
});

test("an appended owner line is read starting at the saved byte offset", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	const file = session("one", project("one"), msg("먼저"));
	await scan();
	const offset = Object.values(stored("observe-state").files)[0].offset;
	assert.equal(offset, fs.statSync(file).size);
	fs.appendFileSync(file, msg("next", { at: AT + 1 }));
	const read = fs.readSync;
	const positions = [];
	t.mock.method(fs, "readSync", (fd, buffer, start, length, position) => {
		if (position != null) positions.push(position);
		return read(fd, buffer, start, length, position);
	});
	assert.equal((await scan()).recent.ownerMessages, 2);
	assert.deepEqual(positions, [offset]);
});

test("a shrunk file is reparsed from zero", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	session("one", project("original"), msg("original text".repeat(40)) + msg("removed"));
	await scan();
	const file = session("one", project("new"), msg("new"));
	const out = await scan();
	assert.equal(out.recent.ownerMessages, 1);
	assert.deepEqual(out.recent.requests, [{ at: AT, project: "new", request: "new" }]);
	assert.equal(Object.values(stored("observe-state").files)[0].offset, fs.statSync(file).size);
});

test("a valid but unterminated line waits for its newline", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	const pending = msg("finish later");
	const file = session("one", project("one"), pending.slice(0, -1));
	assert.equal((await scan()).recent.ownerMessages, 0);
	assert.equal(Object.values(stored("observe-state").files)[0].offset, fs.statSync(file).size - Buffer.byteLength(pending) + 1);
	fs.appendFileSync(file, "\n");
	assert.equal((await scan()).recent.ownerMessages, 1);
});

test("an unseen session whose mtime predates the window is recorded but not opened", async (t) => {
	const { project, session, scan, stored } = fixture(t);
	const file = session("one", project("one"), msg("not opened"));
	const old = (NOW - 31 * DAY) / 1000;
	fs.utimesSync(file, old, old);
	const out = await scan();
	assert.equal(out.sources[0].read, 0);
	assert.deepEqual(Object.values(stored("observe-state").files)[0].hits, []);
});

test("a long ignored record and a UTF-8 owner line spanning chunks are read in bounded chunks", async (t) => {
	const { project, session, scan } = fixture(t);
	const cap = 1024 * 1024;
	session("one", project("one"), line({ type: "tool", payload: "x".repeat(cap) }) + msg("한".repeat(cap)));
	const read = fs.readSync;
	const requests = [];
	t.mock.method(fs, "readSync", (fd, buffer, start, length, position) => {
		if (position != null) requests.push(length);
		return read(fd, buffer, start, length, position);
	});
	assert.equal((await scan()).recent.requests[0].request, "한".repeat(200));
	assert.ok(requests.length > 1 && requests.every((n) => n <= cap));
});

const TZ = "+09:00";
const EXEC = "C:/fake/remote-exec.exe";
const MACHINE = "pc-under-test";
const KEY = "test-key-placeholder";
const ARGV = [EXEC, "exec", "--on", MACHINE, "--"];
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const lines = (...list) => list.join("\r\n") + "\r\n";
const GOOD = lines("omo-screen 1", "tz:540", "days:26", "cell:2:9:5", "cell:3:14:7", `app:5120:${b64("Code.exe")}`, "end");
const run = (stdout, more = {}) => async () => ({ code: 0, stdout, timedOut: false, ...more });

function ownerFixture(t, sources) {
	const fx = fixture(t);
	const owner = path.join(fx.orgHome, "office", "owner");
	fs.mkdirSync(owner, { recursive: true });
	fs.writeFileSync(path.join(fx.orgHome, "policy.json"), JSON.stringify({ tz: TZ }));
	fx.sources = (list) => fs.writeFileSync(path.join(owner, "sources.json"), JSON.stringify({ v: 1, sources: list }));
	if (sources) fx.sources(sources);
	fx.logs = [];
	fx.observe = (options = {}, nowMs = NOW) => fx.scan(nowMs, { env: {}, fetchImpl: assert.fail, runImpl: assert.fail, log: (line) => fx.logs.push(line), ...options });
	return fx;
}

const ownerDays = (count) => Array.from({ length: count }, (_, d) => [NOW - (d + 1) * DAY, NOW - (d + 1) * DAY - 3 * 3_600_000]).flat();

test("without a sources file the summary has source here only and the routine channel here", async (t) => {
	const { project, session, observe, stored } = ownerFixture(t);
	session("one", project("one"), msg("hello"));
	const out = await observe();
	assert.deepEqual(out.sources, [{ id: "here", kind: "sessions", files: 1, read: 1, state: "ok", reason: null }]);
	assert.deepEqual(out.screens, []);
	const routine = stored("routine");
	assert.deepEqual(Object.keys(routine.channels), ["here"]);
	assert.equal(routine.tz, TZ);
	assert.equal(routine.to, NOW);
});

test("a remote source becomes a routine channel next to here, each with a 7 by 24 table", async (t) => {
	const { project, session, observe, stored } = ownerFixture(t, [{ kind: "remote", id: "회사", argv: ARGV }]);
	session("one", project("one"), msg("hello"));
	const out = await observe({ runImpl: run(GOOD) });
	assert.deepEqual(out.sources.map(({ id, kind, state, reason }) => [id, kind, state, reason]), [["here", "sessions", "ok", null], ["회사", "remote", "ok", null]]);
	assert.equal(out.sources[1].at, NOW);
	const routine = stored("routine");
	assert.deepEqual(Object.keys(routine.channels), ["here", "회사"]);
	for (const { table } of Object.values(routine.channels)) {
		assert.equal(table.length, 7);
		assert.ok(table.every((row) => row.length === 24));
	}
	assert.equal(routine.channels["회사"].table[2][9], 5);
	assert.equal(routine.channels["회사"].activeDays, 26);
	assert.equal(routine.channels["회사"].total, 12);
});

test("eight days of owner messages give a known routine with the counted cells, hours and quiet run of buildRoutine", async (t) => {
	const { project, session, observe, stored } = ownerFixture(t);
	const hits = ownerDays(8);
	session("one", project("one"), hits.map((at) => msg("hi", { at })).join(""));
	await observe();
	const routine = stored("routine");
	const expected = buildRoutine({ channels: { here: hits }, nowMs: NOW, tz: TZ });
	assert.equal(routine.known, true);
	assert.deepEqual(routine.channels.here.table, routineTable(hits, TZ));
	assert.equal(routine.channels.here.total, 16);
	assert.deepEqual(routine.channels.here.hours, expected.channels.here.hours);
	assert.deepEqual(routine.quiet, expected.quiet);
	assert.deepEqual(routine, expected);
});

test("three days of owner messages give an unknown routine", async (t) => {
	const { project, session, observe, stored } = ownerFixture(t);
	session("one", project("one"), ownerDays(3).map((at) => msg("hi", { at })).join(""));
	await observe();
	assert.equal(stored("routine").known, false);
});

test("summary screens rows hold exactly id, apps, hours and days", async (t) => {
	const { observe } = ownerFixture(t, [{ kind: "remote", id: "회사", argv: ARGV }]);
	const out = await observe({ runImpl: run(GOOD) });
	assert.equal(out.screens.length, 1);
	assert.deepEqual(Object.keys(out.screens[0]), ["id", "apps", "hours", "days"]);
	const hours = new Array(24).fill(0);
	hours[9] = 5;
	hours[14] = 7;
	assert.deepEqual(out.screens[0], { id: "회사", apps: [{ name: "Code.exe", count: 5120 }], hours, days: 26 });
});

test("a source that times out is unavailable and the run still writes the summary and the routine", async (t) => {
	const { orgHome, observe, stored, logs } = ownerFixture(t, [{ kind: "remote", id: "회사", argv: ARGV, timeoutMs: 1000 }]);
	const calls = [];
	const out = await observe({ runImpl: async (...call) => { calls.push(call); return { code: null, stdout: "", timedOut: true }; } });
	assert.equal(calls[0][2].timeoutMs, 1000);
	assert.deepEqual(out.sources[1], { id: "회사", kind: "remote", state: "unavailable", reason: "timeout", at: NOW });
	assert.deepEqual(stored("observe"), out);
	assert.deepEqual(Object.keys(stored("routine").channels), ["here"]);
	assert.deepEqual(logs, ["owner source 회사: timeout"]);
	assert.ok(fs.existsSync(path.join(orgHome, "office", "owner", "observe-state.json")));
});

test("an invalid sources entry is logged by code and path and the others are read", async (t) => {
	const { observe, logs } = ownerFixture(t, [{ kind: "remote", id: "QA-SECRET", argv: [EXEC, "qa-secret"] }, { kind: "remote", id: "회사", argv: ARGV }]);
	const out = await observe({ runImpl: run(GOOD) });
	assert.deepEqual(out.sources.map(({ id }) => id), ["here", "회사"]);
	assert.deepEqual(logs, ["owner sources: id_is_machine sources[0].id"]);
});

test("PRIVACY: no stored file, log line or returned value holds a secret, the key, the machine name or an argv element", async (t) => {
	const { orgHome, project, session, observe, logs } = ownerFixture(t, [
		{ kind: "remote", id: "회사", argv: ARGV },
		{ kind: "screen-here", id: "화면" },
		{ kind: "remote", id: "거부", argv: [EXEC, "exec", "--on", "pc-refused", "--"] },
	]);
	session("one", project("one"), msg("hello"));
	const remoteOut = lines("omo-screen 1", "tz:540", "days:26", "title:QA-SECRET-TITLE", "url:https://secret.example/x", "text:QA-SECRET-TEXT",
		"cell:2:9:5", "cell:1:2:3:QA-SECRET-FIELD", `app:9:${b64("C:\\QA-SECRET-DIR\\Code.exe")}`, `QA-SECRET${"x".repeat(5000)}`, "end");
	const extra = { window_title: "QA-SECRET-TITLE", browser_url: "https://secret.example/path", text_content: "QA-SECRET-TEXT", element_name: "QA-SECRET-ELEMENT" };
	const fetchImpl = async (_url, init) => {
		const { query } = JSON.parse(init.body);
		const rows = query.includes("AS dow") ? [{ dow: 3, hour: 10, n: 2, ...extra }] : query.includes("AS days") ? [{ days: 4, ...extra }] : [{ name: "Code.exe", n: 2, ...extra }];
		return new Response(JSON.stringify(rows), { status: 200 });
	};
	const runImpl = async (_command, args) => ({ code: 0, stdout: args.includes("pc-refused") ? lines("error:refused") : remoteOut, timedOut: false });
	const out = await observe({ env: { SCREENPIPE_API_KEY: KEY }, fetchImpl, runImpl });
	assert.deepEqual(out.sources.map(({ state, reason }) => [state, reason]), [["ok", null], ["ok", null], ["ok", null], ["unavailable", "refused"]]);
	const secrets = ["QA-SECRET", "secret.example", "window_title", "browser_url", "text_content", "element_name", KEY, MACHINE, "pc-refused", ...ARGV, "remote-exec", "powershell", "EncodedCommand"];
	const texts = [["returned", JSON.stringify(out)], ["log", logs.join("\n")]];
	const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
	for (const file of walk(orgHome)) {
		if (path.relative(orgHome, file) !== path.join("office", "owner", "sources.json")) texts.push([file, fs.readFileSync(file, "utf8")]);
	}
	assert.ok(texts.length >= 6);
	for (const [where, text] of texts) for (const secret of secrets) assert.ok(!text.includes(secret), `${secret} in ${where}`);
});

test("a stored read stays when a later read is unavailable and a source taken out of the file loses its channel", async (t) => {
	const { observe, stored, sources } = ownerFixture(t, [{ kind: "remote", id: "회사", argv: ARGV }]);
	await observe({ runImpl: run(GOOD) });
	const first = stored("observe-state").screens["회사"];
	assert.deepEqual(Object.keys(first), ["table", "days", "apps", "at"]);
	assert.equal(first.at, NOW);
	const later = await observe({ runImpl: run(lines("error:refused")) }, NOW + DAY);
	assert.deepEqual(later.sources[1], { id: "회사", kind: "remote", state: "unavailable", reason: "refused", at: NOW + DAY });
	assert.deepEqual(stored("observe-state").screens["회사"], first);
	assert.deepEqual(Object.keys(stored("routine").channels), ["here", "회사"]);
	assert.equal(later.screens[0].id, "회사");
	sources([]);
	const gone = await observe({}, NOW + 2 * DAY);
	assert.deepEqual(stored("observe-state").screens, {});
	assert.deepEqual(Object.keys(stored("routine").channels), ["here"]);
	assert.deepEqual(gone.screens, []);
});

test("recent.lastAt is the newest owner message in the window, or null", async (t) => {
	const { project, session, observe } = ownerFixture(t);
	assert.equal((await observe()).recent.lastAt, null);
	session("one", project("one"), msg("a", { at: AT - 5 }) + msg("b", { at: AT + 7 }) + msg("old", { at: NOW - 31 * DAY }));
	session("two", project("two"), msg("c", { at: AT + 3 }));
	assert.equal((await observe()).recent.lastAt, AT + 7);
});
