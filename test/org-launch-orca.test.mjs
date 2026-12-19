import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { superviseOrca } from "../src/org-launch.mjs";
import { jsonLines, order, setup } from "./helpers/org-world.mjs";
import { readConfig } from "../src/paths.mjs";
import { makeLaunchHome, omo, orca, orcaFixture as fixture, revokeAtClaim, stall, worktree } from "./helpers/org-launch-home.mjs";

for (const stage of ["claimed", "spawning"]) {
	test(`dead ${stage} supervisor leaves one headless engine and a terminal attempt`, async (t) => {
		const { launcher, spec, calls, logs, payload } = fixture(t, { deadline: stall(stage, 99) });
		assert.equal((await launcher.launch(spec)).via, "headless");
		assert.deepEqual(calls.map(({ cmd }) => cmd), [orca, omo]);
		assert.equal(logs.length, 1);
		assert.equal(fs.existsSync(`${payload().prefix}.claimed`), false);
		assert.equal(launcher.sessionEvidence(spec.sessionId).attempts.find((a) => a.runtime === "orca").terminal, true);
	});
}

test("live spawning supervisor without start refuses launch and retries even under a new dispatch ID", async (t) => {
	const { launcher, restart, spec, calls, logs } = fixture(t, { deadline: stall("spawning", 77) });
	assert.equal((await launcher.launch(spec)).error, "launch_failed");
	assert.equal(logs.length, 1);
	assert.equal(await launcher.isRunning(spec.sessionId), false);
	assert.equal(await launcher.stopProven(spec.sessionId), false);
	for (const sessionId of [spec.sessionId, "12345678-bbbb"]) {
		assert.equal((await restart().launch({ ...spec, sessionId })).error, "launch_failed");
	}
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
});

test("restart revokes a published ticket before replacing it and a late supervisor cannot spawn", async (t) => {
	const published = Promise.withResolvers();
	let old;
	let stillPublished;
	const { launcher, restart, spec, calls } = fixture(t, { deadline(session, expire) {
		if (!old) {
			old = session;
			published.resolve(expire);
		} else {
			stillPublished = fs.existsSync(`${old.prefix}.go`);
			expire();
		}
	} });
	const pending = launcher.launch(spec);
	const expire = await published.promise;
	try {
		assert.equal((await restart().launch(spec)).via, "headless");
		assert.equal(stillPublished, false);
		const spawnImpl = t.mock.fn(() => Object.assign(new EventEmitter(), { pid: 77 }));
		await superviseOrca(old, { spawnImpl, setTimer: (fn) => queueMicrotask(fn) });
		assert.equal(spawnImpl.mock.callCount(), 0);
	} finally {
		expire();
		await pending;
	}
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca, orca, omo]);
});

test("stopProven revokes a claimed ticket without triggering fallback", async (t) => {
	const claimed = Promise.withResolvers();
	const { launcher, spec, calls } = fixture(t, { deadline(session, expire) {
		stall("claimed", 77)(session, () => claimed.resolve(expire));
	} });
	const pending = launcher.launch(spec);
	const expire = await claimed.promise;
	const stopped = await launcher.stopProven(spec.sessionId);
	expire();
	const result = await pending;
	assert.equal(stopped, true);
	assert.equal(result.error, "launch_failed");
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
});

test("restart returns the existing started Orca engine without a new ticket", async (t) => {
	const { launcher, restart, spec, calls } = fixture(t);
	await launcher.launch(spec);
	const { attempt } = launcher.sessionEvidence(spec.sessionId);
	assert.deepEqual(await restart().launch({ ...spec, resume: true }), { via: "orca", pid: 77, attempt });
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
});

for (const state of ["dead", "reused", "exiting during lookup", "unidentified"]) {
	test(`resume launches once after an Orca PID is ${state}`, async (t) => {
		const { launcher, restart, spec, calls, payload } = fixture(t);
		await launcher.launch(spec);
		const { attempt, prefix } = launcher.sessionEvidence(spec.sessionId);
		const retry = restart({
			pidAlive: () => state !== "dead",
			pidCommandLine: async () => {
				if (state === "unidentified") return null;
				if (state === "exiting during lookup") fs.writeFileSync(`${prefix}.exit.json`, JSON.stringify({ pid: 77, code: 0 }));
				return state === "reused" ? "other.exe" : spec.sessionId;
			},
		});
		assert.equal((await retry.launch({ ...spec, resume: true })).via, "orca");
		assert.deepEqual(calls.map(({ cmd }) => cmd), [orca, orca]);
		assert.ok(payload().plan.args.includes("--session"));
		const current = retry.sessionEvidence(spec.sessionId);
		assert.notEqual(current.attempt, attempt);
		assert.equal(current.attempts.find((row) => row.attempt === attempt).terminal, state !== "unidentified");
	});
}

for (const state of ["dead", "reused", "live", "exited"]) {
	test(`new dispatch ID after a refused Orca launch: late start is ${state}`, async (t) => {
		const { launcher, restart, spec, calls, payload } = fixture(t, { deadline(session, expire) {
			if (calls.length === 1) return stall("spawning", 77)(session, expire);
			fs.writeFileSync(`${session.prefix}.start.json`, JSON.stringify({ pid: 88 }));
			expire();
		} });
		assert.equal((await launcher.launch(spec)).error, "launch_failed");
		const { prefix } = payload();
		const pending = path.join(path.dirname(prefix), `${spec.message}.pending.json`);
		assert.equal(fs.existsSync(pending), true);
		fs.writeFileSync(`${prefix}.start.json`, JSON.stringify({ pid: 77 }));
		if (state === "exited") fs.writeFileSync(`${prefix}.exit.json`, JSON.stringify({ pid: 77, code: 0 }));
		const sessionId = "12345678-bbbb-4444-8888-123456789abc";
		const retry = restart({
			pidAlive: () => state !== "dead",
			pidCommandLine: async () => state === "reused" ? sessionId : spec.sessionId,
		});
		const result = await retry.launch({ ...spec, sessionId });
		if (state === "live") {
			assert.equal(result.error, "launch_failed");
			assert.equal(fs.existsSync(pending), true);
			assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
			return;
		}
		assert.equal(result.pid, 88);
		assert.equal(fs.existsSync(pending), false);
		const later = restart({ pidCommandLine: async () => spec.sessionId });
		assert.equal(await later.isRunning(spec.sessionId), false);
		assert.equal(await later.stop(spec.sessionId), false);
		assert.equal(await later.stopProven(spec.sessionId), true);
		assert.deepEqual(calls.map(({ cmd }) => cmd), [orca, orca]);
	});
}

test("a supervisor revoked after claiming exits before spawning", async (t) => {
	const { home, cleanup } = makeLaunchHome();
	t.after(cleanup);
	const prefix = path.join(home, "attempt");
	fs.writeFileSync(`${prefix}.go`, "{}");
	const spawnImpl = t.mock.fn(() => Object.assign(new EventEmitter(), { pid: 77 }));
	const supervisor = revokeAtClaim(t, prefix);
	await superviseOrca({ prefix, plan: {} }, { spawnImpl });
	assert.equal(supervisor(), process.pid);
	assert.equal(fs.existsSync(`${prefix}.cancelled`), true);
	assert.equal(spawnImpl.mock.callCount(), 0);
});

for (const known of [false, true]) {
	test(`without orgLaunch, concurrent and later sessions share one ${known ? "registered" : "new"} folder`, async (t) => {
		const { launcher, spec, calls } = fixture(t, { automatic: true, known });
		assert.deepEqual(calls, []);
		const launch = (n) => launcher.launch({ ...spec, sessionId: `${spec.sessionId}${n}` });
		const first = await Promise.all([launch(1), launch(2)]);
		const later = await launch(3);
		assert.deepEqual([...first, later].map((result) => result.via), ["orca", "orca", "orca"]);
		const home = path.dirname(spec.cwd);
		const local = ["--environment", "local", "--json"];
		assert.deepEqual(calls.filter(({ args }) => args[0] !== "terminal").map(({ args }) => args), [
			["repo", "list", ...local],
			...known ? [] : [["repo", "add", "--path", home, "--kind", "folder", ...local]],
			["worktree", "list", "--repo", `path:${home}`, ...local],
		]);
		assert.deepEqual(calls.filter(({ args }) => args[0] === "terminal").map(({ args }) => args[3]), Array(3).fill("id:project::full"));
	});
}

test("Orca starts one live session in the persona home with the dispatch arguments, told to quit when settled and to close its tab", async (t) => {
	const { launcher, spec, calls, payload } = fixture(t, { mode: "orca" });
	const result = await launcher.launch(spec);
	assert.equal(result.via, "orca");
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
	const { args } = calls[0];
	assert.deepEqual(args, ["terminal", "create", "--worktree", worktree, "--title", spec.name, "--command", args[7], "--json"]);
	const { plan } = payload();
	assert.equal(path.resolve(plan.cwd), spec.cwd);
	assert.equal(plan.cmd, omo);
	assert.deepEqual(plan.args, ["--session-id", spec.sessionId, "--model", spec.model, "--thinking", spec.thinking, "--name", spec.name, spec.message]);
	assert.deepEqual(plan.env, { INBOX_ORG_EXIT_WHEN_SETTLED: "1" });
	assert.equal(plan.closeTab, true);
});

test("a live session gets the telemetry opt-out a headless run would inherit, and no other variable beyond the home overrides", async (t) => {
	const { launcher, spec, payload } = fixture(t, { mode: "orca", env: { DO_NOT_TRACK: "1", GITHUB_TOKEN: "secret" } });
	assert.equal((await launcher.launch(spec)).via, "orca");
	assert.equal(payload().paths.DO_NOT_TRACK, "1");
	assert.equal("GITHUB_TOKEN" in payload().paths, false);
});

test("next.closeTab false keeps the Orca tab of a live session", async (t) => {
	const { launcher, spec, payload } = fixture(t, { mode: "orca", closeTab: false });
	assert.equal((await launcher.launch(spec)).via, "orca");
	assert.equal(payload().plan.closeTab, false);
});

for (const [name, plan, env, closes] of [
	["closes its own tab after the exit receipt", { closeTab: true }, { ORCA_TERMINAL_HANDLE: "term_abc" }, true],
	["keeps the tab when the launcher says so", { closeTab: false }, { ORCA_TERMINAL_HANDLE: "term_abc" }, false],
	["closes nothing outside an Orca terminal", { closeTab: true }, {}, false],
]) {
	test(`the supervisor passes the plan's flag to the engine and ${name}`, async (t) => {
		const { home, cleanup } = makeLaunchHome();
		t.after(cleanup);
		const prefix = path.join(home, "attempt");
		fs.writeFileSync(`${prefix}.go`, "{}");
		const spawned = [];
		const spawnImpl = (cmd, args, opts) => {
			const child = Object.assign(new EventEmitter(), { pid: spawned.length ? 88 : 77, unref() {} });
			spawned.push({ cmd, args, opts, child, receipt: fs.existsSync(`${prefix}.exit.json`) });
			return child;
		};
		const session = { prefix, plan: { cmd: omo, args: ["--session-id", "12345678-abcd", "go"], cwd: home, env: { INBOX_ORG_EXIT_WHEN_SETTLED: "1" }, ...plan }, paths: {} };
		await superviseOrca(session, { spawnImpl, env });
		assert.equal(spawned.length, 1);
		assert.equal(spawned[0].opts.env.INBOX_ORG_EXIT_WHEN_SETTLED, "1");
		assert.equal(spawned[0].opts.env.INBOX_ORG_OUTCOME, `${prefix}.outcome.json`);
		spawned[0].child.emit("exit", 0, null);
		assert.deepEqual(JSON.parse(fs.readFileSync(`${prefix}.exit.json`, "utf8")), { pid: 77, code: 0, signal: null, error: null });
		if (!closes) {
			assert.equal(spawned.length, 1);
			return;
		}
		// The receipt comes first; the close waits for the supervisor itself to exit, then closes the whole tab.
		assert.equal(spawned.length, 2);
		const close = spawned[1];
		assert.deepEqual([close.cmd, path.basename(close.args[0]), ...close.args.slice(1)],
			[process.execPath, "close-tab.mjs", "--pid", String(process.pid), "--terminal", "term_abc", "--receipt", `${prefix}.close.json`]);
		assert.equal(close.receipt, true);
		assert.equal(close.opts.detached, true);
	});
}


function supervised(t, { env = { ORCA_TERMINAL_HANDLE: "term_abc" }, helper } = {}) {
	const { home, cleanup } = makeLaunchHome();
	t.after(cleanup);
	const prefix = path.join(home, "attempt");
	fs.writeFileSync(`${prefix}.go`, "{}");
	const spawned = [];
	const spawnImpl = (cmd, args, opts) => {
		if (spawned.length && helper === "throws") throw new Error("helper unavailable");
		const child = Object.assign(new EventEmitter(), { pid: spawned.length ? 88 : 77, unref() {} });
		spawned.push({ cmd, args, opts, child });
		return child;
	};
	const session = { prefix, plan: { cmd: omo, args: ["--session-id", "12345678-abcd", "go"], cwd: home, env: { INBOX_ORG_EXIT_WHEN_SETTLED: "1" }, closeTab: true }, paths: {} };
	const read = (kind) => fs.existsSync(`${prefix}.${kind}.json`) ? JSON.parse(fs.readFileSync(`${prefix}.${kind}.json`, "utf8")) : null;
	return { prefix, spawned, read, run: () => superviseOrca(session, { spawnImpl, env }) };
}

// Print mode returns 1 when the last reply failed or was cancelled; the live session always exits 0 itself.
for (const [name, outcome, exit, expected] of [
	["a failed last reply is recorded as code 1", { failed: true }, [0, null], { code: 1, signal: null }],
	["a finished last reply stays code 0", { failed: false }, [0, null], { code: 0, signal: null }],
	["no outcome keeps the engine's code", null, [0, null], { code: 0, signal: null }],
	["a nonzero exit keeps its own code", { failed: true }, [3, null], { code: 3, signal: null }],
	["a signal keeps its own record", { failed: true }, [null, "SIGTERM"], { code: null, signal: "SIGTERM" }],
]) {
	test(`the supervisor's exit record matches print mode: ${name}`, async (t) => {
		const { prefix, spawned, read, run } = supervised(t);
		await run();
		if (outcome) fs.writeFileSync(`${prefix}.outcome.json`, JSON.stringify(outcome));
		spawned[0].child.emit("exit", ...exit);
		assert.deepEqual(read("exit"), { pid: 77, ...expected, error: null });
	});
}

test("an exit record that cannot be written keeps the tab open with the error", async (t) => {
	const { prefix, spawned, read, run } = supervised(t);
	const errors = t.mock.method(console, "error", () => {});
	await run();
	fs.mkdirSync(`${prefix}.exit.json`);
	spawned[0].child.emit("exit", 0, null);
	assert.equal(spawned.length, 1, "no close after a failed receipt");
	assert.equal(read("close"), null);
	assert.equal(errors.mock.callCount(), 1);
	assert.match(errors.mock.calls[0].arguments[0], /exit receipt not written/);
});

for (const helper of ["throws", "errors"]) {
	test(`a close helper that ${helper === "throws" ? "cannot start" : "fails after starting"} is logged and recorded without touching the exit record`, async (t) => {
		const { spawned, read, run } = supervised(t, { helper });
		const errors = t.mock.method(console, "error", () => {});
		await run();
		spawned[0].child.emit("exit", 0, null);
		if (helper === "errors") spawned[1].child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
		assert.deepEqual(read("exit"), { pid: 77, code: 0, signal: null, error: null });
		assert.deepEqual(read("close"), { result: "helper_failed" });
		assert.equal(errors.mock.callCount(), 1);
		assert.match(errors.mock.calls[0].arguments[0], /org tab not closed/);
	});
}

for (const [fault, reason] of Object.entries({
	missing: "missing_binary", offline: "offline", nonzero: "exit_2",
	invalid: "invalid_output", empty: "invalid_output", timeout: "timeout",
})) {
	test(`Orca ${fault} logs one reason and permits only one headless session`, async (t) => {
		const { launcher, spec, calls, logs, payload } = fixture(t, { mode: "orca", fault });
		assert.equal((await launcher.launch(spec)).via, "headless");
		assert.deepEqual(calls.map(({ cmd }) => cmd), fault === "missing" ? [omo] : [orca, omo]);
		assert.equal(logs.length, 1);
		assert.ok(logs[0].includes(reason), logs[0]);
		// The fallback has no screen, so it stays a print session.
		assert.equal(calls.at(-1).args[0], "-p");
		if (payload()) assert.equal(fs.existsSync(`${payload().prefix}.go`), false);
		assert.equal(launcher.sessionEvidence(spec.sessionId).attempts.length, 1);
	});
}

for (const [fault, reason] of Object.entries({
	"list failed": "exit_3", "add failed": "exit_3", "list timeout": "timeout", "add timeout": "timeout",
	"list invalid": "invalid_output", "add invalid": "invalid_output", "add empty": "invalid_output", selector: "missing_selector",
})) {
	test(`automatic Orca ${fault} logs once and launches only one headless engine`, async (t) => {
		const { launcher, spec, logs, calls } = fixture(t, { automatic: true, fault });
		assert.equal((await launcher.launch(spec)).via, "headless");
		const count = fault === "selector" ? 3 : fault.startsWith("add") ? 2 : 1;
		assert.deepEqual(calls.map(({ cmd }) => cmd), [...Array(count).fill(orca), omo]);
		assert.equal(logs.length, 1);
		assert.ok(logs[0].includes(reason), logs[0]);
		assert.equal(launcher.sessionEvidence(spec.sessionId).attempts.length, 1);
	});
}

test("headless opts out even with a selector; omitting mode uses Orca", async (t) => {
	const direct = fixture(t, { mode: "headless" });
	assert.equal((await direct.launcher.launch(direct.spec)).via, "headless");
	assert.deepEqual(direct.calls.map(({ cmd }) => cmd), [omo]);
	assert.deepEqual(direct.logs, []);
	const implicit = fixture(t);
	assert.equal((await implicit.launcher.launch(implicit.spec)).via, "orca");
	assert.deepEqual(implicit.calls.map(({ args }) => args[0]), ["terminal"]);
});

test("dispatch records Orca and stopProven ends the verified engine, not the CLI", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { launcher, calls } = fixture(t, { orgHome: w.home });
	Object.assign(w.launcher, launcher);
	await order(w);
	await w.tick();
	const [record] = jsonLines(path.join(w.home, "sessions.jsonl"));
	assert.equal(record?.via, "orca");
	const rows = await w.kernel.query.sessions({ sinceMs: 60000, includeVia: true });
	assert.equal(rows.find((row) => row.sessionId === record.sessionId).via, "orca");
	assert.equal(await launcher.isRunning(record.sessionId), true);
	assert.equal(await launcher.stopProven(record.sessionId), true);
	assert.deepEqual(calls.at(-1), { cmd: "taskkill", args: ["/pid", "77", "/t", "/f"] });
	assert.equal(await launcher.isRunning(record.sessionId), false);
	assert.equal(launcher.sessionEvidence(record.sessionId).terminal, true);
});

test("temporary launcher homes opt out of real Orca", (t) => {
	const tmp = makeLaunchHome();
	t.after(tmp.cleanup);
	assert.equal(readConfig({ OMO_INBOX_HOME: tmp.home }).orgLaunch?.mode, "headless");
});
