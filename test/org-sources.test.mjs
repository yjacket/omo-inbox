import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { REMOTE_SCRIPT, SCREEN_QUERIES, SCREEN_WINDOW, observeScreen, readSources, runCommand } from "../src/org/sources.mjs";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const KST = 540;
const EXEC = "C:/fake/remote-exec.exe";
const MACHINE = "pc-under-test";
const REMOTE = { kind: "remote", id: "회사", argv: [EXEC, "exec", "--on", MACHINE, "--"], timeoutMs: 60000 };
const HERE = { kind: "screen-here", id: "화면", url: "http://127.0.0.1:3030" };
const KEY = "test-key-placeholder";
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
const zero = () => Array.from({ length: 7 }, () => new Array(24).fill(0));
const output = (...lines) => lines.join("\r\n") + "\r\n";
const good = (...extra) => output("omo-screen 1", "tz:540", "days:26", "cell:2:9:5", "cell:3:14:7",
	`app:5120:${b64("Code.exe")}`, `app:3:${b64("chrome.exe")}`, ...extra, "end");
const remote = (stdout, more = {}) => observeScreen(REMOTE, {
	nowMs: NOW, tzOffsetMin: KST, env: {}, fetchImpl: assert.fail,
	runImpl: async () => ({ code: 0, stdout, timedOut: false, ...more }),
});
const sources = (list, v = 1) => readSources({ text: JSON.stringify({ v, sources: list }) });

test("readSources gives a remote and a screen-here source with their defaults", () => {
	const { sources: found, errors } = sources([
		{ kind: "remote", id: "회사", argv: [EXEC, "exec", "--on", MACHINE, "--"] },
		{ kind: "screen-here", id: "화면" },
	]);
	assert.deepEqual(errors, []);
	assert.deepEqual(found, [REMOTE, HERE]);
});

test("readSources of a missing file gives no source and no error", () => {
	assert.deepEqual(readSources({ text: null }), { sources: [], errors: [] });
	assert.deepEqual(readSources({ text: undefined }), { sources: [], errors: [] });
});

test("a broken sources file is bad_sources at $", () => {
	for (const text of ["{", "[]", JSON.stringify({ v: 2, sources: [] }), JSON.stringify({ v: 1, sources: {} }),
		JSON.stringify({ v: 1, sources: Array.from({ length: 9 }, (_, i) => ({ kind: "screen-here", id: `s${i}` })) })]) {
		assert.deepEqual(readSources({ text }), { sources: [], errors: [{ code: "bad_sources", path: "$" }] }, text);
	}
});

for (const [name, entry, code, at] of [
	["not an object", "secret-entry", "bad_source", "sources[1]"],
	["an unknown kind", { kind: "ftp", id: "기타" }, "bad_source", "sources[1].kind"],
	["a key field", { kind: "screen-here", id: "기타", key: "QA-SECRET-KEY" }, "bad_source", "sources[1].key"],
	["a token field", { kind: "screen-here", id: "기타", token: "QA-SECRET-KEY" }, "bad_source", "sources[1].token"],
	["a secret field", { kind: "screen-here", id: "기타", secret: "QA-SECRET-KEY" }, "bad_source", "sources[1].secret"],
	["a non-ASCII argv", { kind: "remote", id: "기타", argv: [EXEC, "QA-SECRET-집"] }, "bad_source", "sources[1].argv"],
	["a one-element argv", { kind: "remote", id: "기타", argv: [EXEC] }, "bad_source", "sources[1].argv"],
	["a blank argv element", { kind: "remote", id: "기타", argv: [EXEC, " "] }, "bad_source", "sources[1].argv"],
	["a timeout too short", { kind: "remote", id: "기타", argv: [EXEC, "exec"], timeoutMs: 999 }, "bad_source", "sources[1].timeoutMs"],
	["a timeout too long", { kind: "remote", id: "기타", argv: [EXEC, "exec"], timeoutMs: 120001 }, "bad_source", "sources[1].timeoutMs"],
	["a bad id", { kind: "screen-here", id: " QA-SECRET" }, "bad_id", "sources[1].id"],
	["a long id", { kind: "screen-here", id: "a".repeat(21) }, "bad_id", "sources[1].id"],
	["the reserved id", { kind: "screen-here", id: "Here" }, "reserved_id", "sources[1].id"],
	["a duplicate id", { kind: "screen-here", id: "first" }, "duplicate_id", "sources[1].id"],
	["an id equal to the machine", { kind: "remote", id: "QA-SECRET-PC", argv: [EXEC, "--on", "qa-secret-pc"] }, "id_is_machine", "sources[1].id"],
	["an id that is one part of a machine address", { kind: "remote", id: "QA-SECRET-PC", argv: [EXEC, "me@qa-secret-pc.tail.example"] }, "id_is_machine", "sources[1].id"],
	["an id given as an option value", { kind: "remote", id: "QA-SECRET-PC", argv: [EXEC, "--on=qa-secret-pc"] }, "id_is_machine", "sources[1].id"],
	["an id inside a command part that holds spaces", { kind: "remote", id: "QA-SECRET-PC", argv: [EXEC, "me@qa-secret-pc -p 22"] }, "id_is_machine", "sources[1].id"],
	["a remote url", { kind: "screen-here", id: "기타", url: "http://qa-secret.example:3030" }, "bad_url", "sources[1].url"],
	["an https url", { kind: "screen-here", id: "기타", url: "https://127.0.0.1:3030" }, "bad_url", "sources[1].url"],
	["a url that is no url", { kind: "screen-here", id: "기타", url: "QA-SECRET" }, "bad_url", "sources[1].url"],
]) {
	test(`readSources drops only an entry with ${name} and names its path, not its value`, () => {
		const { sources: found, errors } = sources([{ kind: "screen-here", id: "First" }, entry, { kind: "screen-here", id: "last", url: "http://localhost:4000/" }]);
		assert.deepEqual(errors, [{ code, path: at }]);
		assert.deepEqual(found.map(({ id }) => id), ["First", "last"]);
		assert.ok(!/QA-SECRET|qa-secret/i.test(JSON.stringify(errors)));
	});
}

test("every screen query reads only counts of ui_events and ends in a LIMIT", () => {
	assert.deepEqual(Object.keys(SCREEN_QUERIES), ["cells", "days", "apps"]);
	for (const query of Object.values(SCREEN_QUERIES)) {
		assert.match(query, /LIMIT \d+$/);
		assert.match(query, /FROM ui_events WHERE /);
		assert.ok(query.includes(SCREEN_WINDOW));
		for (const word of ["window", "title", "url", "text", "element", "ocr"]) assert.ok(!query.toLowerCase().includes(word), word);
	}
});

test("the remote script is fixed ASCII that holds the queries and never prints the key", () => {
	assert.match(REMOTE_SCRIPT, /^[\x09\x0a\x20-\x7e]+$/);
	assert.ok(REMOTE_SCRIPT.length < 2000);
	assert.ok(REMOTE_SCRIPT.includes("SCREENPIPE_API_KEY"));
	assert.ok(REMOTE_SCRIPT.includes(`$w = "${SCREEN_WINDOW}"`));
	for (const query of Object.values(SCREEN_QUERIES)) assert.ok(REMOTE_SCRIPT.includes(query.replace(SCREEN_WINDOW, "$w")), query);
	const keyLines = REMOTE_SCRIPT.split("\n").filter((line) => /\$k\b/.test(line)).map((line) => line.trim().replace(/-Body .*$/, ""));
	assert.deepEqual(keyLines, [
		"$k = $env:SCREENPIPE_API_KEY",
		"if (-not $k) { 'error:no_key'; exit 0 }",
		"$r = Invoke-RestMethod -Uri 'http://127.0.0.1:3030/raw_sql' -Method Post -TimeoutSec 20 -ContentType 'application/json' -Headers @{ Authorization = 'Bearer ' + $k } ",
	]);
});

test("a remote source runs its argv with the encoded script and its deadline", async () => {
	const calls = [];
	await observeScreen(REMOTE, { nowMs: NOW, tzOffsetMin: KST, env: {}, fetchImpl: assert.fail, runImpl: async (...call) => {
		calls.push(call);
		return { code: 0, stdout: good(), timedOut: false };
	} });
	assert.equal(calls.length, 1);
	const [command, args, options] = calls[0];
	assert.equal(command, EXEC);
	assert.deepEqual(args.slice(0, -1), ["exec", "--on", MACHINE, "--", "powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand"]);
	assert.match(args.at(-1), /^[A-Za-z0-9+/]+=*$/);
	assert.equal(Buffer.from(args.at(-1), "base64").toString("utf16le"), REMOTE_SCRIPT);
	assert.deepEqual(options, { timeoutMs: 60000 });
});

test("a well-formed remote answer gives the table, the day count and the application names", async () => {
	const table = zero();
	table[2][9] = 5;
	table[3][14] = 7;
	assert.deepEqual(await remote(good()), {
		id: "회사", kind: "remote", state: "ok", reason: null, table, days: 26,
		apps: [{ name: "Code.exe", count: 5120 }, { name: "chrome.exe", count: 3 }],
	});
});

test("PRIVACY: lines the script never asks for do not reach the result", async () => {
	const result = await remote(good("title:QA-SECRET-TITLE", "url:https://secret.example/x", "text:QA-SECRET-TEXT",
		"cell:1:2:3:QA-SECRET-FIELD", `cell:4:5:${"9".repeat(4991)}`, `QA-SECRET-LONG${"x".repeat(5000)}`, "error:QA-SECRET"));
	const json = JSON.stringify(result);
	for (const secret of ["QA-SECRET", "secret.example", "title", "url:", "text"]) assert.ok(!json.includes(secret), secret);
	assert.equal(result.state, "ok");
	assert.equal(result.table[1][2], 0);
	assert.equal(result.table[4][5], 0);
	assert.deepEqual(Object.keys(result), ["id", "kind", "state", "reason", "table", "days", "apps"]);
});

test("only a plain program name is kept: a path, a title, an address or a file name is dropped whole", async () => {
	const kept = ["Code.exe", "Google Chrome", "ms-teams.exe", "Notes.app"];
	const dropped = ["C:\\Users\\QA-SECRET\\Desktop\\QA-SECRET-salary.xlsx", "/usr/QA-SECRET/bin/slack", "QA-SECRET-salary.xlsx", "www.QA-SECRET.example - Login",
		"mailto:QA-SECRET@corp.example", "Inbox (3) - QA-SECRET@corp.example - Gmail", "QA-SECRET report - Word", "Notes\nQA-SECRET-SECOND",
		"https://QA-SECRET.example/app", "a".repeat(61), "   "];
	const names = [...dropped, ...kept];
	const result = await remote(output("omo-screen 1", "cell:0:0:1", ...names.map((name, i) => `app:${20 - i}:${b64(name)}`), "end"));
	assert.deepEqual(result.apps.map(({ name }) => name), kept);
	assert.ok(!JSON.stringify(result).includes("QA-SECRET"));
});

test("a remote table moves from the source zone into the policy zone, across midnight and the week's end", async () => {
	const result = await remote(output("omo-screen 1", "tz:480", "days:3", "cell:2:9:5", "cell:3:23:2", "cell:6:23:4", "end"));
	const table = zero();
	table[2][10] = 5;
	table[4][0] = 2;
	table[0][0] = 4;
	assert.deepEqual(result.table, table);
	const west = await observeScreen(REMOTE, { nowMs: NOW, tzOffsetMin: -180, env: {}, fetchImpl: assert.fail,
		runImpl: async () => ({ code: 0, stdout: output("omo-screen 1", "tz:540", "cell:0:5:1", "end"), timedOut: false }) });
	assert.equal(west.table[6][17], 1);
});

for (const [name, stdout, reason] of [
	["error:no_key", output("error:no_key"), "no_key"],
	["error:refused", output("error:refused"), "refused"],
	["error:unreachable", output("error:unreachable"), "unreachable"],
	["error:bad_answer", output("error:bad_answer"), "bad_answer"],
	["an unknown error code", output("error:melted"), "bad_answer"],
	["no end line", output("omo-screen 1", "cell:2:9:5"), "bad_answer"],
	["no header", output("cell:2:9:5", "end"), "bad_answer"],
	["a header and no cell", output("omo-screen 1", "days:3", "end"), "no_events"],
	["only zero cells", output("omo-screen 1", "cell:2:9:0", "end"), "no_events"],
	["an answer over 256 KB", good(`app:1:${"A".repeat(300 * 1024)}`), "bad_answer"],
]) {
	test(`remote ${name} is unavailable with ${reason}`, async () => {
		const result = await remote(stdout);
		assert.deepEqual(result, { id: "회사", kind: "remote", state: "unavailable", reason, table: zero(), days: 0, apps: [] });
	});
}

test("a remote command that timed out, failed or could not start is timeout or unreachable", async () => {
	assert.equal((await remote(good(), { timedOut: true, code: null })).reason, "timeout");
	assert.equal((await remote(good(), { code: 1 })).reason, "unreachable");
	assert.equal((await remote("", { code: null })).reason, "unreachable");
	const thrown = await observeScreen(REMOTE, { nowMs: NOW, tzOffsetMin: KST, env: {}, fetchImpl: assert.fail,
		runImpl: async () => { throw new Error(`spawn ${EXEC} ENOENT ${MACHINE}`); } });
	assert.deepEqual([thrown.state, thrown.reason], ["unavailable", "unreachable"]);
	assert.ok(!JSON.stringify(thrown).includes(MACHINE));
});

const OFFSET = -new Date(NOW).getTimezoneOffset();
function screenFetch({ status = 200, body, extra = {} } = {}) {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		if (body !== undefined) return new Response(body, { status });
		const { query } = JSON.parse(init.body);
		const rows = query === SCREEN_QUERIES.cells ? [{ dow: "1", hour: "08", n: 4, ...extra }, { dow: 5, hour: 22, n: "6", ...extra }] :
			query === SCREEN_QUERIES.days ? { data: [{ days: 12, ...extra }] } :
				{ rows: [{ name: "Code.exe", n: 9, ...extra }] };
		return new Response(JSON.stringify(rows), { status, headers: { "content-type": "application/json" } });
	};
	return { calls, fetchImpl };
}
const local = (fetchImpl, env = { SCREENPIPE_API_KEY: KEY }) =>
	observeScreen(HERE, { nowMs: NOW, tzOffsetMin: OFFSET, env, fetchImpl, runImpl: assert.fail });

test("screen-here without a key is no_key and requests nothing", async () => {
	const { calls, fetchImpl } = screenFetch();
	const result = await local(fetchImpl, {});
	assert.deepEqual([result.state, result.reason], ["unavailable", "no_key"]);
	assert.equal(calls.length, 0);
});

test("screen-here posts the three queries with the bearer and reads the rows", async () => {
	const { calls, fetchImpl } = screenFetch();
	const result = await local(fetchImpl);
	assert.deepEqual(calls.map(({ url, init }) => [url, init.method, init.headers.authorization, init.headers["content-type"], JSON.parse(init.body).query]),
		Object.values(SCREEN_QUERIES).map((query) => ["http://127.0.0.1:3030/raw_sql", "POST", `Bearer ${KEY}`, "application/json", query]));
	assert.ok(calls.every(({ init }) => init.signal instanceof AbortSignal));
	const table = zero();
	table[1][8] = 4;
	table[5][22] = 6;
	assert.deepEqual(result, { id: "화면", kind: "screen-here", state: "ok", reason: null, table, days: 12, apps: [{ name: "Code.exe", count: 9 }] });
	assert.ok(!JSON.stringify(result).includes(KEY));
});

test("screen-here maps 403, a deadline, a failed fetch and a non-JSON body to their reasons", async () => {
	assert.equal((await local(screenFetch({ status: 403, body: "{}" }).fetchImpl)).reason, "refused");
	assert.equal((await local(screenFetch({ status: 401, body: "{}" }).fetchImpl)).reason, "refused");
	assert.equal((await local(screenFetch({ status: 500, body: "{}" }).fetchImpl)).reason, "bad_answer");
	assert.equal((await local(screenFetch({ body: "<html>" }).fetchImpl)).reason, "bad_answer");
	assert.equal((await local(screenFetch({ body: JSON.stringify({ nothing: 1 }) }).fetchImpl)).reason, "bad_answer");
	assert.equal((await local(async () => { throw new DOMException("QA-SECRET timed out", "TimeoutError"); })).reason, "timeout");
	assert.equal((await local(async () => { throw new TypeError("fetch failed http://127.0.0.1:3030 QA-SECRET"); })).reason, "unreachable");
	assert.equal((await local(async () => new Response(JSON.stringify([]), { status: 200 }))).reason, "no_events");
});

test("PRIVACY: screen-here rows with window titles, URLs, text and element names give none of them", async () => {
	const extra = { window_title: "QA-SECRET-TITLE", browser_url: "https://secret.example/path", text_content: "QA-SECRET-TEXT", element_name: "QA-SECRET-ELEMENT" };
	const result = await local(screenFetch({ extra }).fetchImpl);
	assert.equal(result.state, "ok");
	const json = JSON.stringify(result);
	for (const secret of ["QA-SECRET", "secret.example", "window_title", "browser_url", "text_content", "element_name"]) assert.ok(!json.includes(secret), secret);
});

test("screen-here stops reading an answer that passes 256 KB and gives bad_answer", async () => {
	let sent = 0;
	const chunk = new Uint8Array(64 * 1024).fill(32);
	const fetchImpl = async () => new Response(new ReadableStream({
		pull(controller) {
			sent += 1;
			if (sent > 64) controller.close();
			else controller.enqueue(chunk);
		},
	}), { status: 200 });
	assert.equal((await local(fetchImpl)).reason, "bad_answer");
	assert.ok(sent < 16, `${sent} chunks of 64 KB were read`);
});

function fakeChild() {
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	child.killed = 0;
	child.kill = () => { child.killed += 1; };
	return child;
}

test("runCommand hides the window, reads stdout only and kills the command at its deadline", async () => {
	const child = fakeChild();
	const spawned = [];
	let timer;
	const running = runCommand(EXEC, ["exec"], {
		timeoutMs: 1234,
		spawnImpl: (...call) => { spawned.push(call); return child; },
		setTimer: (fn, ms) => { timer = { fn, ms }; return 7; },
		clearTimer: () => {},
	});
	assert.deepEqual(spawned, [[EXEC, ["exec"], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }]]);
	assert.equal(timer.ms, 1234);
	child.stdout.emit("data", Buffer.from("omo-screen 1\n"));
	timer.fn();
	assert.equal(child.killed, 1);
	assert.deepEqual(await running, { code: null, stdout: "omo-screen 1\n", timedOut: true });
});

test("runCommand resolves the exit code and a spawn failure as a failed command", async () => {
	const child = fakeChild();
	const cleared = [];
	const running = runCommand(EXEC, [], { timeoutMs: 1000, spawnImpl: () => child, setTimer: () => 9, clearTimer: (id) => cleared.push(id) });
	child.stdout.emit("data", Buffer.from("end\n"));
	child.emit("close", 0);
	assert.deepEqual(await running, { code: 0, stdout: "end\n", timedOut: false });
	assert.deepEqual(cleared, [9]);
	const failed = await runCommand(EXEC, [], { timeoutMs: 1000, spawnImpl: () => { throw new Error("ENOENT"); }, setTimer: () => 1, clearTimer: () => {} });
	assert.deepEqual(failed, { code: null, stdout: "", timedOut: false });
	const errored = fakeChild();
	const pending = runCommand(EXEC, [], { timeoutMs: 1000, spawnImpl: () => errored, setTimer: () => 1, clearTimer: () => {} });
	errored.emit("error", new Error("ENOENT"));
	assert.deepEqual(await pending, { code: null, stdout: "", timedOut: false });
});

test("runCommand stops reading and kills a command whose output passes the cap", async () => {
	const child = fakeChild();
	const running = runCommand(EXEC, [], { timeoutMs: 1000, spawnImpl: () => child, setTimer: () => 1, clearTimer: () => {} });
	child.stdout.emit("data", Buffer.alloc(300 * 1024, 65));
	assert.equal(child.killed, 1);
	child.emit("close", null);
	const { stdout } = await running;
	assert.ok(stdout.length > 256 * 1024 && stdout.length <= 256 * 1024 + 1);
});
