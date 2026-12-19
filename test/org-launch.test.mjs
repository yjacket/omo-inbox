import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import * as orgLaunch from "../src/org-launch.mjs";
import { makeLaunchHome as makeTmpHome } from "./helpers/org-launch-home.mjs";

const SID = "01a251cf-27c2-7026-ba08-666d36ea5b73";
const WT = "C:\\bin\\wt.exe";
const OMO = "C:\\bin\\omo.exe";
const SHIM = "C:\\bin\\omo.cmd";

function fakeChild(pid) {
	const child = new EventEmitter();
	child.pid = pid;
	child.stderr = new EventEmitter();
	return child;
}

const OWN_LINE = `C:\\bin\\omo.exe -p --session-id ${SID}`;

function setup(t, { env = {}, files = [WT, OMO], pidAlive = () => false, pidCommandLine = async () => OWN_LINE, exitCode = 0 } = {}) {
	const tmp = makeTmpHome("org-launch-");
	t.after(tmp.cleanup);
	const spawned = [];
	const supervisors = [];
	const spawnImpl = (cmd, args, options) => {
		if (args?.[1] === "--org-headless-supervisor") {
			// The real supervisor runs in this process, so the engine it starts is recorded in `spawned`.
			const supervisor = fakeChild(9000);
			supervisors.push({ cmd, args, options, child: supervisor });
			orgLaunch.superviseHeadless(JSON.parse(Buffer.from(args[2], "base64url")), { spawnImpl, env: options.env, now: () => 1000 })
				.then((code) => supervisor.emit("exit", code, null));
			return supervisor;
		}
		const child = fakeChild(4242);
		spawned.push({ cmd, args, options, child });
		// A tab attempt is awaited until wt closes; the listeners are attached right after spawn returns.
		if (cmd === WT || cmd === "taskkill") queueMicrotask(() => child.emit("close", exitCode));
		return child;
	};
	const deps = { ...tmp.config, env: { PATH: "C:\\bin;", ...env }, home: tmp.home, orgHome: path.dirname(tmp.home), exists: (p) => files.includes(p), spawnImpl, pidAlive, pidCommandLine, now: () => 1000 };
	const spec = (extra) => ({ runtime: "tab", cwd: tmp.home, sessionId: SID, resume: false, model: "provider/model-1", thinking: "high", name: "Head", message: "org-order w-261207-abc123", ...extra });
	const plan = (extra) => orgLaunch.planOrgLaunch(spec(extra), { env: deps.env, exists: deps.exists, isDir: () => true });
	return { home: tmp.home, deps, launcher: orgLaunch.createOrgLauncher(deps), spawned, supervisors, spec, plan, runFile: path.join(tmp.home, "data", "org-runs", `${SID}.json`) };
}

test("a tab spec opens a tab in the org window with the message last", async (t) => {
	const { launcher, spawned, spec, home } = setup(t);
	assert.deepEqual(await launcher.launch(spec()), { via: "wt", pid: null });
	assert.equal(spawned.length, 1);
	assert.equal(spawned[0].cmd, WT);
	assert.deepEqual(spawned[0].args.slice(0, 8), ["-w", "org", "new-tab", "-d", home.replaceAll("\\", "/"), "--title", "Head", process.execPath]);
	assert.match(spawned[0].args[8], /org-launch\.mjs$/);
	assert.equal(spawned[0].args[9], "--org-tab-supervisor");
	assert.deepEqual(spawned[0].args.slice(11), ["0", OMO,
		"--session-id", SID, "--model", "provider/model-1", "--thinking", "high", "--name", "Head", "org-order w-261207-abc123"]);
});

test("resume uses --session and a null model leaves the pair out", (t) => {
	const { plan } = setup(t);
	const { args } = plan({ resume: true, model: null, message: "org-docket k-261207-abc123" });
	assert.ok(args.includes("--session"));
	assert.ok(!args.includes("--session-id"));
	assert.ok(!args.includes("--model"));
	assert.equal(args.at(-1), "org-docket k-261207-abc123");
});

test("a failed wt call is reported", async (t) => {
	const { launcher, spec } = setup(t, { exitCode: 1 });
	assert.deepEqual(await launcher.launch(spec()), { error: "launch_failed" });
});

test("bad specs are refused and nothing is spawned", async (t) => {
	const { launcher, spawned, spec } = setup(t);
	const cases = [
		[{ message: "org-order x; rm" }, "bad_message"],
		[{ message: "org-order abc; rm" }, "bad_message"],
		[{ thinking: "low" }, "bad_thinking"],
		[{ sessionId: undefined }, "bad_sid"],
		[{ cwd: "relative/dir" }, "cwd_missing"],
		[{ model: "a b" }, "bad_model"],
		[{ runtime: "window" }, "bad_runtime"],
	];
	for (const [extra, error] of cases) assert.deepEqual(await launcher.launch(spec(extra)), { error });
	assert.equal(spawned.length, 0);
});

test("missing executables give no_launcher", async (t) => {
	const { launcher, spec } = setup(t, { files: [OMO] });
	assert.deepEqual(await launcher.launch(spec()), { error: "no_launcher" });
});

test("a .cmd omo refuses a name that cmd would break", async (t) => {
	const { launcher, spawned, spec } = setup(t, { files: [WT, SHIM] });
	assert.deepEqual(await launcher.launch(spec({ name: "Head (dev)" })), { error: "unsafe_name" });
	assert.deepEqual(await launcher.launch(spec({ name: "Head (dev)", runtime: "headless" })), { error: "unsafe_name" });
	assert.equal(spawned.length, 0);
});

test("a headless .cmd omo runs through cmd with every argument quoted", (t) => {
	const { plan } = setup(t, { files: [SHIM], env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" } });
	const result = plan({ runtime: "headless", model: null });
	assert.equal(result.cmd, "C:\\Windows\\System32\\cmd.exe");
	assert.equal(result.verbatim, true);
	assert.deepEqual(result.args, ["/d", "/s", "/c",
		String.raw`""C:\bin\omo.cmd" "-p" "--session-id" "01a251cf-27c2-7026-ba08-666d36ea5b73" "--thinking" "high" "--name" "Head" "org-order w-261207-abc123""`]);
});

test("the launch sink records one line and spawns nothing", async (t) => {
	const tmp = makeTmpHome("org-sink-");
	t.after(tmp.cleanup);
	const sink = path.join(tmp.home, "launch.jsonl");
	const { launcher, spawned, spec } = setup(t, { env: { INBOX_ORG_LAUNCH_SINK: sink }, files: [] });
	assert.deepEqual(await launcher.launch(spec({ runtime: "headless" })), { via: "sink" });
	const lines = fs.readFileSync(sink, "utf8").trimEnd().split("\n");
	assert.equal(lines.length, 1);
	assert.deepEqual(JSON.parse(lines[0]), spec({ runtime: "headless", cwd: JSON.parse(lines[0]).cwd }));
	assert.deepEqual(await launcher.launch(spec({ thinking: "low" })), { error: "bad_thinking" });
	assert.equal(fs.readFileSync(sink, "utf8").trimEnd().split("\n").length, 1);
	assert.equal(spawned.length, 0);
});

test("the tab sink takes tab specs only", async (t) => {
	const tmp = makeTmpHome("org-sink-");
	t.after(tmp.cleanup);
	const sink = path.join(tmp.home, "tabs.jsonl");
	const { launcher, spawned, spec } = setup(t, { env: { INBOX_ORG_TAB_SINK: sink } });
	assert.deepEqual(await launcher.launch(spec()), { via: "sink" });
	assert.equal(JSON.parse(fs.readFileSync(sink, "utf8")).runtime, "tab");
	assert.equal(spawned.length, 0);
	assert.deepEqual(await launcher.launch(spec({ runtime: "headless" })), { via: "headless", pid: 4242 });
	assert.equal(spawned.length, 1);
	assert.equal(fs.readFileSync(sink, "utf8").trimEnd().split("\n").length, 1);
});

test("a headless run goes through its own supervisor and is recorded until it exits, then logged with the end of stderr", async (t) => {
	const { launcher, spawned, supervisors, spec, runFile, home } = setup(t, { pidAlive: () => true });
	assert.deepEqual(await launcher.launch(spec({ runtime: "headless" })), { via: "headless", pid: 4242 });
	// The supervisor has no console (detached); the engine it starts gets a console with no window, which everything
	// the engine starts shares, so no window opens.
	assert.equal(supervisors.length, 1, "one supervisor");
	const [supervisor] = supervisors;
	assert.deepEqual([supervisor.cmd, path.basename(supervisor.args[0]), supervisor.args[1]], [process.execPath, "org-launch.mjs", "--org-headless-supervisor"]);
	assert.deepEqual([supervisor.options.detached, supervisor.options.windowsHide, supervisor.options.stdio], [true, true, "ignore"]);
	const [{ cmd, args, options, child }] = spawned;
	assert.equal(cmd, OMO);
	assert.equal(args[0], "-p");
	assert.equal(args.at(-1), "org-order w-261207-abc123");
	assert.equal(options.cwd, home.replaceAll("\\", "/"));
	assert.equal(options.detached, undefined);
	assert.equal(options.windowsHide, true);
	assert.deepEqual(options.stdio, ["ignore", "ignore", "pipe"]);
	assert.deepEqual(JSON.parse(fs.readFileSync(runFile, "utf8")), { pid: 4242, startedAt: 1000 });
	assert.equal(await launcher.isRunning(SID), true);

	child.stderr.emit("data", "a".repeat(1500));
	child.stderr.emit("data", "b".repeat(1500));
	child.emit("exit", 3);
	const ended = once(supervisor.child, "exit");
	child.emit("close", 3);
	await ended;
	const attempts = path.join(home, "data", "org-attempts");
	const exitFile = fs.readdirSync(attempts).find((name) => name.endsWith(".exit.json"));
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(attempts, exitFile), "utf8")), { pid: 4242, code: 3, signal: null, error: null });
	assert.equal(fs.existsSync(runFile), false);
	assert.equal(await launcher.isRunning(SID), false);
	const entry = JSON.parse(fs.readFileSync(path.join(home, "logs", "org-sessions.log"), "utf8"));
	assert.equal(entry.sessionId, SID);
	assert.equal(entry.code, 3);
	assert.equal(entry.stderr, "a".repeat(500) + "b".repeat(1500));
});

test("an engine that has exited is not running even while its stderr stays open, and stop sends nothing", async (t) => {
	const { launcher, spawned, supervisors, spec, runFile } = setup(t, { pidAlive: () => true });
	await launcher.launch(spec({ runtime: "headless" }));
	// A process the engine started can keep its stderr open long after the engine itself ends.
	spawned[0].child.emit("exit", 0, null);
	assert.equal(await launcher.isRunning(SID), false);
	assert.equal(await launcher.stop(SID), false);
	assert.equal(spawned.some(({ cmd }) => cmd === "taskkill"), false);
	assert.equal(fs.existsSync(runFile), false);
	const ended = once(supervisors[0].child, "exit");
	spawned[0].child.emit("close", 0);
	await ended;
});

test("an engine whose exit record could not be written is not running either, and stop sends nothing", async (t) => {
	const { launcher, spawned, supervisors, spec, runFile } = setup(t, { pidAlive: () => false });
	await launcher.launch(spec({ runtime: "headless" }));
	const rename = fs.renameSync;
	t.mock.method(fs, "renameSync", (from, to) => {
		if (String(to).endsWith(".exit.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
		return rename(from, to);
	});
	const ended = once(supervisors[0].child, "exit");
	spawned[0].child.emit("exit", 0, null);
	assert.equal(await launcher.isRunning(SID), false);
	assert.equal(await launcher.stop(SID), false);
	assert.equal(spawned.some(({ cmd }) => cmd === "taskkill"), false);
	assert.equal(fs.existsSync(runFile), false);
	// The supervisor ends at once, without waiting for stderr, and logs why there is no record.
	await ended;
});

test("a live session's own variables never reach the sessions a launcher starts", async (t) => {
	const live = { INBOX_ORG_EXIT_WHEN_SETTLED: "1", inbox_org_outcome: "C:/x/s.a1.outcome.json" };
	const { launcher, spawned, supervisors, spec } = setup(t, { env: live });
	await launcher.launch(spec({ runtime: "headless" }));
	await launcher.launch(spec({ runtime: "tab", sessionId: "01a251cf-27c2-7026-ba08-666d36ea5b74" }));
	const leaked = (env) => Object.keys(env ?? {}).filter((key) => /^INBOX_ORG_/i.test(key));
	assert.deepEqual(leaked(supervisors[0].options.env), []);
	assert.deepEqual(leaked(spawned[0].options.env), []);
	assert.deepEqual(leaked(spawned.find(({ cmd }) => cmd === WT).options.env), []);
});

test("a spawn that yields no process is an error and leaves no run", async (t) => {
	const { deps, spec, runFile } = setup(t);
	const failing = orgLaunch.createOrgLauncher({ ...deps, spawnImpl: () => fakeChild(undefined) });
	assert.deepEqual(await failing.launch(spec({ runtime: "headless" })), { error: "launch_failed" });
	const throwing = orgLaunch.createOrgLauncher({ ...deps, spawnImpl: () => { throw new Error("EINVAL"); } });
	assert.deepEqual(await throwing.launch(spec({ runtime: "headless" })), { error: "launch_failed" });
	assert.equal(fs.existsSync(runFile), false);
});

test("a new launcher follows the recorded pid", async (t) => {
	let alive = true;
	const asked = [];
	const { launcher, deps, spec, runFile } = setup(t, { pidAlive: (pid) => { asked.push(pid); return alive; } });
	await launcher.launch(spec({ runtime: "headless" }));
	const restarted = orgLaunch.createOrgLauncher(deps);
	assert.equal(await restarted.isRunning(SID), true);
	assert.deepEqual(asked, [4242]);
	alive = false;
	assert.equal(await restarted.isRunning(SID), false);
	assert.equal(fs.existsSync(runFile), false);
});

test("stop ends the tree of a recorded pid only", async (t) => {
	const { launcher, deps, spawned, spec } = setup(t, { pidAlive: () => true });
	assert.equal(await launcher.stop(SID), false);
	assert.equal(spawned.length, 0);
	await launcher.launch(spec({ runtime: "headless" }));
	assert.equal(await launcher.stop(SID), true);
	assert.equal(await orgLaunch.createOrgLauncher(deps).stop(SID), true);
	assert.equal(await launcher.stop("01a251cf-0000-7000-8000-000000000000"), false);
	assert.deepEqual(spawned.slice(1).map(({ cmd, args }) => [cmd, ...args]), [["taskkill", "/pid", "4242", "/t", "/f"], ["taskkill", "/pid", "4242", "/t", "/f"]]);
});

test("a held child is its own process without reading a command line", async (t) => {
	const asked = [];
	const { launcher, spawned, spec } = setup(t, { pidAlive: () => true, pidCommandLine: async (pid) => { asked.push(pid); return "other.exe"; } });
	await launcher.launch(spec({ runtime: "headless" }));
	assert.equal(await launcher.isRunning(SID), true);
	assert.equal(await launcher.stop(SID), true);
	assert.equal(spawned.at(-1).cmd, "taskkill");
	assert.deepEqual(asked, []);
});

// A run file left by an earlier server whose pid is alive, seen by a new launcher.
async function restartedOver(t, commandLine) {
	const asked = [];
	const context = setup(t, { pidAlive: () => true, pidCommandLine: async (pid) => { asked.push(pid); return commandLine; } });
	await context.launcher.launch(context.spec({ runtime: "headless" }));
	context.spawned.length = 0;
	return { ...context, asked, restarted: orgLaunch.createOrgLauncher(context.deps) };
}

test("after a restart a pid whose command line names the session is running and can be stopped", async (t) => {
	const { restarted, spawned, asked, runFile } = await restartedOver(t, OWN_LINE);
	assert.equal(await restarted.isRunning(SID), true);
	assert.equal(await restarted.stop(SID), true);
	assert.deepEqual(spawned.map(({ cmd, args }) => [cmd, ...args]), [["taskkill", "/pid", "4242", "/t", "/f"]]);
	assert.deepEqual(asked, [4242, 4242]);
	assert.equal(fs.existsSync(runFile), true);
});

test("after a restart a pid taken by another program is not the session and is left alone", async (t) => {
	const { restarted, deps, spawned, runFile } = await restartedOver(t, "C:\\Windows\\explorer.exe");
	const run = fs.readFileSync(runFile);
	assert.equal(await restarted.isRunning(SID), false);
	assert.equal(fs.existsSync(runFile), false);
	assert.equal(await restarted.stop(SID), false);
	fs.writeFileSync(runFile, run);
	assert.equal(await orgLaunch.createOrgLauncher(deps).stop(SID), false);
	assert.equal(fs.existsSync(runFile), false);
	assert.equal(spawned.length, 0);
});

test("after a restart an unreadable command line counts as running and nothing is killed", async (t) => {
	const { restarted, spawned, runFile } = await restartedOver(t, null);
	assert.equal(await restarted.isRunning(SID), true);
	assert.equal(await restarted.stop(SID), false);
	assert.equal(fs.existsSync(runFile), true);
	assert.equal(spawned.length, 0);
});

// A restarted launcher that keeps the default pidAlive, over a run file for pid 4242.
async function withKill(t, kill) {
	const { launcher, deps, spec, runFile } = setup(t);
	await launcher.launch(spec({ runtime: "headless" }));
	const { pidAlive, ...rest } = deps;
	return { restarted: orgLaunch.createOrgLauncher({ ...rest, kill }), runFile };
}

const killError = (code) => () => { throw Object.assign(new Error(code), { code }); };

test("by default a pid that takes signal 0 is alive", async (t) => {
	const sent = [];
	const { restarted } = await withKill(t, (...args) => { sent.push(args); return true; });
	assert.equal(await restarted.isRunning(SID), true);
	assert.deepEqual(sent, [[4242, 0]]);
});

test("by default ESRCH means the process is gone", async (t) => {
	const { restarted, runFile } = await withKill(t, killError("ESRCH"));
	assert.equal(await restarted.isRunning(SID), false);
	assert.equal(fs.existsSync(runFile), false);
});

test("by default EPERM means the process is alive", async (t) => {
	const { restarted, runFile } = await withKill(t, killError("EPERM"));
	assert.equal(await restarted.isRunning(SID), true);
	assert.equal(fs.existsSync(runFile), true);
});

test("by default any other kill error reaches the caller", async (t) => {
	const { restarted, runFile } = await withKill(t, killError("EINVAL"));
	await assert.rejects(restarted.isRunning(SID), { code: "EINVAL" });
	await assert.rejects(restarted.stop(SID), { code: "EINVAL" });
	assert.equal(fs.existsSync(runFile), true);
});

test("the default command line reader asks PowerShell and gives up after five seconds", async (t) => {
	const { launcher, deps, spec } = setup(t, { pidAlive: () => true });
	await launcher.launch(spec({ runtime: "headless" }));
	const { pidCommandLine, ...rest } = deps;
	const calls = [];
	const timers = [];
	const cleared = [];
	let answer;
	const restarted = orgLaunch.createOrgLauncher({
		...rest,
		spawnImpl: (cmd, args) => {
			const child = fakeChild(cmd === "taskkill" ? 1 : 77);
			child.stdout = new EventEmitter();
			child.kill = () => { child.killed = true; };
			calls.push({ cmd, args, child });
			queueMicrotask(() => cmd === "taskkill" ? child.emit("close", 0) : answer(child));
			return child;
		},
		setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
		clearTimer: (id) => cleared.push(id),
	});

	answer = (child) => { child.stdout.emit("data", `${OWN_LINE}\r\n`); child.emit("close", 0); };
	assert.equal(await restarted.isRunning(SID), true);
	assert.equal(calls[0].cmd, "powershell.exe");
	assert.deepEqual(calls[0].args, ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Process -Filter 'ProcessId = 4242').CommandLine"]);
	assert.equal(timers[0].ms, 5000);
	assert.deepEqual(cleared, [1]);

	// Each of these leaves the command line unknown: still running, never killed.
	for (const unknown of [
		() => timers.at(-1).fn(),
		(child) => child.emit("close", 0),
		(child) => { child.stdout.emit("data", "partial"); child.emit("close", 1); },
		(child) => child.emit("error", new Error("ENOENT")),
	]) {
		answer = unknown;
		assert.equal(await restarted.stop(SID), false);
		assert.equal(await restarted.isRunning(SID), true);
	}
	assert.equal(calls[1].child.killed, true);
	assert.ok(calls.every(({ cmd }) => cmd === "powershell.exe"));
});

test("a cwd outside the organization home is refused before anything is spawned", async (t) => {
	const { deps, spawned, spec, home } = setup(t);
	const orgHome = path.join(home, "org");
	const launcher = orgLaunch.createOrgLauncher({ ...deps, orgHome, isDir: () => true });
	for (const cwd of ["C:/Windows", `${orgHome}-other`, `${orgHome}/../elsewhere`, home, orgHome, `${orgHome}/`, `${orgHome}/dev/..`]) {
		for (const runtime of ["tab", "headless"]) assert.deepEqual(await launcher.launch(spec({ cwd, runtime })), { error: "bad_cwd" });
	}
	assert.equal(spawned.length, 0);
	assert.deepEqual(await launcher.launch(spec({ cwd: path.join(orgHome, "dev", "head") })), { via: "wt", pid: null });
});

test("Windows compares the cwd with the organization home without case", { skip: process.platform !== "win32" }, async (t) => {
	const { deps, spec, home } = setup(t);
	const launcher = orgLaunch.createOrgLauncher({ ...deps, orgHome: home.toLowerCase(), isDir: () => true });
	assert.deepEqual(await launcher.launch(spec({ cwd: path.join(home.toUpperCase(), "dev") })), { via: "wt", pid: null });
});

test("the headless supervisor starts the engine on a console with no window, writes its receipts and logs the end of stderr", async (t) => {
	const tmp = makeTmpHome("org-headless-");
	t.after(tmp.cleanup);
	const attempts = path.join(tmp.home, "data", "org-attempts");
	fs.mkdirSync(attempts, { recursive: true });
	const prefix = path.join(attempts, `${SID}.a1`);
	const log = path.join(tmp.home, "logs", "org-sessions.log");
	const engine = fakeChild(5151);
	let started;
	const done = orgLaunch.superviseHeadless({ prefix, plan: { cmd: OMO, args: ["-p", "go"], cwd: tmp.home }, log, sessionId: SID },
		{ spawnImpl: (cmd, args, options) => { started = { cmd, args, options }; return engine; }, env: { A: "1" }, now: () => 7 });
	assert.deepEqual([started.cmd, started.args], [OMO, ["-p", "go"]]);
	assert.deepEqual([started.options.detached, started.options.windowsHide, started.options.stdio, started.options.env, started.options.cwd],
		[undefined, true, ["ignore", "ignore", "pipe"], { A: "1" }, tmp.home]);
	assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.start.json`, "utf8")), { pid: 5151 });
	engine.stderr.emit("data", "boom");
	engine.emit("exit", 2, null);
	engine.emit("close", 2);
	assert.equal(await done, 2);
	assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.exit.json`, "utf8")), { pid: 5151, code: 2, signal: null, error: null });
	assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), { at: 7, sessionId: SID, code: 2, stderr: "boom" });
});

test("a headless supervisor that cannot start the engine records why", async (t) => {
	const tmp = makeTmpHome("org-headless-");
	t.after(tmp.cleanup);
	const prefix = path.join(tmp.home, `${SID}.a1`);
	const done = orgLaunch.superviseHeadless({ prefix, plan: { cmd: OMO, args: ["-p"], cwd: tmp.home }, log: path.join(tmp.home, "org.log"), sessionId: SID },
		{ spawnImpl: () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); } });
	assert.equal(await done, 1);
	assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.start.json`, "utf8")), { pid: null });
	assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.exit.json`, "utf8")), { pid: null, code: null, signal: null, error: "ENOENT" });
});

test("a supervisor that dies before the engine starts fails the launch with a reason", async (t) => {
	const { deps, spec, runFile, home } = setup(t);
	const launcher = orgLaunch.createOrgLauncher({ ...deps, spawnImpl: () => {
		const supervisor = fakeChild(9001);
		queueMicrotask(() => supervisor.emit("exit", 1, null));
		return supervisor;
	} });
	assert.deepEqual(await launcher.launch(spec({ runtime: "headless" })), { error: "launch_failed" });
	const attempts = path.join(home, "data", "org-attempts");
	const exitFile = fs.readdirSync(attempts).find((name) => name.endsWith(".exit.json"));
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(attempts, exitFile), "utf8")), { pid: null, code: null, signal: null, error: "supervisor_died" });
	assert.equal(fs.existsSync(runFile), false);
});

test("the headless supervisor ends a bounded time after the engine exits even when its stderr stays open", async (t) => {
	const tmp = makeTmpHome("org-headless-");
	t.after(tmp.cleanup);
	const prefix = path.join(tmp.home, `${SID}.a1`);
	const log = path.join(tmp.home, "org.log");
	const engine = fakeChild(5252);
	let destroyed = false;
	engine.stderr.destroy = () => { destroyed = true; };
	const timers = [];
	const done = orgLaunch.superviseHeadless({ prefix, plan: { cmd: OMO, args: ["-p"], cwd: tmp.home }, log, sessionId: SID },
		{ spawnImpl: () => engine, now: () => 9, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
	engine.stderr.emit("data", "late");
	engine.emit("exit", 0, null);
	assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.exit.json`, "utf8")), { pid: 5252, code: 0, signal: null, error: null });
	assert.deepEqual(timers.map(({ ms }) => ms), [5000]);
	timers[0].fn();
	assert.equal(await done, 0);
	assert.equal(destroyed, true);
	assert.deepEqual(JSON.parse(fs.readFileSync(log, "utf8")), { at: 9, sessionId: SID, code: 0, stderr: "late" });
});
