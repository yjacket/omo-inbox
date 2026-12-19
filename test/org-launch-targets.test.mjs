import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { superviseOrca } from "../src/org-launch.mjs";
import { hcExe, herdrExe, makeLaunchHome, nodeExe, omo, orca, orcaFixture, stall, worktree } from "./helpers/org-launch-home.mjs";

test("hc runs a live session as an hc terminal titled for it, in the omo-org space, removed when it ends", async (t) => {
	const { launcher, spec, calls, payload } = orcaFixture(t, { target: "hc" });
	const result = await launcher.launch(spec);
	assert.deepEqual(result, { via: "hc", pid: 77, address: "t7" });
	const run = calls.find(({ cmd }) => cmd === hcExe);
	const tail = run.args.slice(run.args.indexOf("--"));
	assert.deepEqual(run.args.slice(0, run.args.indexOf("--")), ["--json", "run", "--bg", "--no-parent", "--no-notify", "--outlive-parent", "--rm",
		"--cwd", spec.cwd.replaceAll("\\", "/"), "--label", `herdr.name=${spec.name}`, "--label", "space=omo-org"]);
	assert.deepEqual([tail[1], path.basename(tail[2]), tail[3]], [nodeExe, "org-launch.mjs", "--org-orca-supervisor"]);
	assert.equal(calls.some(({ cmd }) => cmd === orca), false, "no Orca tab");
	const { plan } = payload();
	assert.equal(plan.surface, "hc");
	assert.deepEqual(plan.env, { INBOX_ORG_EXIT_WHEN_SETTLED: "1" });
	assert.equal(plan.args.includes("-p"), false);
	assert.equal(launcher.sessionEvidence(spec.sessionId).runtime, "hc");
});

test("herdr runs a live session in a new tab of the omo-org workspace, through the pane's PowerShell", async (t) => {
	const { launcher, spec, calls, payload } = orcaFixture(t, { target: "herdr", herdrKnown: true });
	const result = await launcher.launch(spec);
	assert.deepEqual(result, { via: "herdr", pid: 77, pane: "w1:p2" });
	const herdr = calls.filter(({ cmd }) => cmd === herdrExe).map(({ args }) => args);
	assert.deepEqual(herdr[0], ["workspace", "list"]);
	assert.deepEqual(herdr[1], ["tab", "create", "--workspace", "w1", "--label", spec.name, "--cwd", spec.cwd.replaceAll("\\", "/"), "--no-focus"]);
	assert.deepEqual(herdr[2].slice(0, 3), ["pane", "run", "w1:p2"]);
	assert.match(herdr[2][3], /^& "C:\\bin\\node\.exe" "[^"]+org-launch\.mjs" --org-orca-supervisor [A-Za-z0-9_-]+$/);
	assert.equal(payload().plan.surface, "herdr");
	assert.equal(launcher.sessionEvidence(spec.sessionId).runtime, "herdr");
});

test("herdr creates the omo-org workspace once when it is missing and runs the first session in its pane", async (t) => {
	const { launcher, spec, calls } = orcaFixture(t, { target: "herdr" });
	assert.deepEqual(await launcher.launch(spec), { via: "herdr", pid: 77, pane: "w1:p1" });
	const herdr = calls.filter(({ cmd }) => cmd === herdrExe).map(({ args }) => args);
	assert.deepEqual(herdr[1], ["workspace", "create", "--label", "omo-org", "--cwd", spec.cwd.replaceAll("\\", "/"), "--no-focus"]);
	assert.deepEqual(herdr[2].slice(0, 3), ["pane", "run", "w1:p1"]);
});

test("herdr ids are herdr's own readable ones (wM:p1, w1:pA), not only digits", async (t) => {
	for (const ids of [["wM", "p1", "pA"], ["w1", "pA", "pB"]]) {
		const { launcher, spec, calls } = orcaFixture(t, { target: "herdr", herdrIds: ids });
		assert.deepEqual(await launcher.launch(spec), { via: "herdr", pid: 77, pane: `${ids[0]}:${ids[1]}` }, JSON.stringify(ids));
		assert.equal(calls.some(({ cmd }) => cmd === omo), false, "no headless fallback");
	}
});

test("concurrent first launches make one omo-org workspace; the later one opens a tab in it", async (t) => {
	const { launcher, spec, calls } = orcaFixture(t, { target: "herdr" });
	const results = await Promise.all([launcher.launch(spec), launcher.launch({ ...spec, sessionId: "87654321-abcd", message: "org-order w-def456" })]);
	assert.deepEqual(results.map(({ via, pane }) => [via, pane]), [["herdr", "w1:p1"], ["herdr", "w1:p2"]]);
	const herdr = calls.filter(({ cmd }) => cmd === herdrExe).map(({ args }) => args.slice(0, 2).join(" "));
	assert.deepEqual(herdr.filter((call) => call === "workspace create"), ["workspace create"]);
	assert.deepEqual(herdr.filter((call) => call === "tab create"), ["tab create"]);
});

test("orca+hc runs the session in hc and opens an Orca tab that only attaches to it and closes with it", async (t) => {
	const { launcher, spec, calls } = orcaFixture(t, { target: "orca+hc", env: { HC_SESSION: "qa-core", XDG_STATE_HOME: "C:\\qa\\it's" } });
	assert.deepEqual(await launcher.launch(spec), { via: "hc", pid: 77, address: "t7", view: "term_view" });
	const view = calls.find(({ cmd, args }) => cmd === orca && args[0] === "terminal");
	assert.deepEqual(view.args.slice(0, 7), ["terminal", "create", "--worktree", worktree, "--title", spec.name, "--command"]);
	assert.equal(view.args[7], `$env:HC_SESSION='qa-core'; $env:XDG_STATE_HOME='C:\\qa\\it''s'; & "${hcExe}" attach t7; exit`);
});

test("a view tab that fails to open is logged and the hc session still runs", async (t) => {
	const { launcher, spec, logs } = orcaFixture(t, { target: "orca+hc", viewFault: true });
	assert.deepEqual(await launcher.launch(spec), { via: "hc", pid: 77, address: "t7", view: null });
	assert.equal(logs.length, 1);
	assert.match(logs[0], /view/);
});

for (const [target, fault] of [["hc", "missing"], ["hc", "refuse"], ["herdr", "missing"], ["herdr", "refuse"]]) {
	test(`${target} ${fault === "missing" ? "missing" : "refusing"} falls back to one headless session with one logged reason`, async (t) => {
		const { launcher, spec, calls, logs } = orcaFixture(t, { target, [target === "hc" ? "hcFault" : "herdrFault"]: fault });
		assert.equal((await launcher.launch(spec)).via, "headless");
		assert.equal(calls.at(-1).cmd, omo);
		assert.equal(calls.at(-1).args[0], "-p");
		assert.equal(logs.length, 1);
		assert.match(logs[0], new RegExp(`${target} fallback`));
	});
}

for (const [value, name] of [["tmux", "tmux"], [null, "null"]]) {
	test(`an unknown target (${name}) is logged once and treated as orca`, async (t) => {
		const { launcher, spec, calls, logs } = orcaFixture(t, { mode: "orca", target: value });
		assert.equal((await launcher.launch(spec)).via, "orca");
		assert.equal((await launcher.launch({ ...spec, sessionId: "87654321-abcd", message: "org-order w-def456" })).via, "orca");
		assert.equal(calls.some(({ cmd }) => cmd === orca), true);
		assert.equal(logs.filter((line) => line.includes(`target ${JSON.stringify(value)}`)).length, 1);
	});
}

test("with no target a live session runs in hc and an Orca tab shows it, with nothing logged", async (t) => {
	for (const automatic of [false, true]) {
		const { launcher, spec, calls, logs } = orcaFixture(t, { omitTarget: true, automatic });
		assert.deepEqual(await launcher.launch(spec), { via: "hc", pid: 77, address: "t7", view: "term_view" }, `automatic ${automatic}`);
		assert.equal(calls.filter(({ cmd }) => cmd === hcExe).length, 1);
		assert.deepEqual(logs, []);
	}
});

for (const [hcFault, options] of [["missing", { omitTarget: true }], ["refuse", { target: "orca+hc" }]]) {
	test(`orca+hc whose hc is ${hcFault === "missing" ? "missing" : "refusing"} runs in the Orca tab itself and logs why once`, async (t) => {
		const { launcher, spec, calls, logs, payload } = orcaFixture(t, { ...options, hcFault });
		const result = await launcher.launch(spec);
		assert.equal(result.via, "orca");
		assert.equal(result.view, undefined, "no view tab: the Orca tab runs the session");
		assert.equal(payload().plan.surface, "orca");
		assert.equal(calls.filter(({ cmd, args }) => cmd === orca && args[1] === "create").length, 1);
		assert.equal(calls.some(({ cmd }) => cmd === omo), false, "no headless session");
		assert.equal(logs.length, 1);
		assert.match(logs[0], /hc fallback/);
		assert.equal(launcher.sessionEvidence(spec.sessionId).runtime, "orca");
	});
}

test("orca+hc with neither hc nor Orca runs one headless session and logs both reasons", async (t) => {
	const { launcher, spec, calls, logs } = orcaFixture(t, { omitTarget: true, hcFault: "missing", fault: "missing" });
	assert.equal((await launcher.launch(spec)).via, "headless");
	assert.equal(calls.filter(({ cmd }) => cmd === omo).length, 1);
	assert.equal(logs.length, 2);
	assert.match(logs[0], /hc fallback/);
	assert.match(logs[1], /orca fallback/);
});

test("orca+hc with hc but no Orca keeps the session in hc and logs only the view", async (t) => {
	const { launcher, spec, calls, logs } = orcaFixture(t, { omitTarget: true, automatic: true, fault: "missing" });
	assert.deepEqual(await launcher.launch(spec), { via: "hc", pid: 77, address: "t7", view: null });
	assert.equal(calls.some(({ cmd }) => cmd === omo), false, "no headless session");
	assert.equal(logs.length, 1);
	assert.match(logs[0], /view failed: missing_binary/);
});

test("a late hc start whose engine cannot be identified keeps the order pending: no second session under either id", async (t) => {
	// The supervisor is spawning when the deadline passes; its engine starts afterwards and stays alive, unreadable.
	const { launcher, restart, spec, calls, logs, payload } = orcaFixture(t, { omitTarget: true, deadline: stall("spawning", 77) });
	assert.equal((await launcher.launch(spec)).error, "launch_failed");
	const { prefix } = payload();
	const pending = path.join(path.dirname(prefix), `${spec.message}.pending.json`);
	fs.writeFileSync(`${prefix}.start.json`, JSON.stringify({ pid: 77 }));
	const before = calls.length;
	for (const sessionId of [spec.sessionId, "12345678-bbbb"]) {
		assert.equal((await restart({ pidCommandLine: async () => null }).launch({ ...spec, sessionId })).error, "launch_failed", sessionId);
	}
	assert.equal(calls.length, before, "no CLI call: no second engine");
	assert.equal(fs.existsSync(pending), true);
	assert.match(logs.at(-1), /hc failed: unidentified pid 77 /);
	// Once that engine's exit is recorded, the order launches again.
	fs.writeFileSync(`${prefix}.exit.json`, JSON.stringify({ pid: 77, code: 0 }));
	await restart({ pidCommandLine: async () => null }).launch({ ...spec, sessionId: "12345678-cccc" });
	assert.equal(calls.filter(({ cmd }) => cmd === hcExe).length, 2);
});

test("next.closeTab false keeps the orca+hc view tab once the session ends", async (t) => {
	const { launcher, spec, calls } = orcaFixture(t, { target: "orca+hc", closeTab: false });
	assert.equal((await launcher.launch(spec)).view, "term_view");
	const view = calls.find(({ cmd, args }) => cmd === orca && args[0] === "terminal");
	assert.equal(view.args[7], `& "${hcExe}" attach t7`);
});

test("a herdr session's supervisor closes its pane after the exit record; an hc session's closes nothing (hc removes it)", async (t) => {
	for (const [surface, env, closes] of [["herdr", { HERDR_PANE_ID: "w1:p2" }, ["--herdr", "w1:p2"]], ["hc", { HC_TERMINAL_ID: "t7" }, null]]) {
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
		const plan = { cmd: omo, args: ["--session-id", "12345678-abcd", "go"], cwd: home, env: { INBOX_ORG_EXIT_WHEN_SETTLED: "1" }, closeTab: true, surface };
		await superviseOrca({ prefix, plan, paths: {} }, { spawnImpl, env });
		spawned[0].child.emit("exit", 0, null);
		if (!closes) {
			assert.equal(spawned.length, 1, surface);
			continue;
		}
		assert.equal(spawned.length, 2);
		assert.equal(spawned[1].receipt, true, "the exit record comes first");
		assert.deepEqual(spawned[1].args.slice(1), ["--pid", String(process.pid), ...closes, "--receipt", `${prefix}.close.json`]);
	}
});

test("an exit record that cannot be written is also logged for the organization", async (t) => {
	const { home, cleanup } = makeLaunchHome();
	t.after(cleanup);
	const prefix = path.join(home, "attempt");
	const log = path.join(home, "logs", "org-sessions.log");
	fs.writeFileSync(`${prefix}.go`, "{}");
	const engine = Object.assign(new EventEmitter(), { pid: 77 });
	t.mock.method(console, "error", () => {});
	await superviseOrca({ prefix, plan: { cmd: omo, args: [], cwd: home, closeTab: true, surface: "hc" }, paths: {}, log }, { spawnImpl: () => engine, env: {} });
	fs.mkdirSync(`${prefix}.exit.json`);
	engine.emit("exit", 0, null);
	const line = JSON.parse(fs.readFileSync(log, "utf8"));
	assert.equal(line.prefix, prefix);
	assert.match(line.receipt, /EISDIR|EPERM|illegal operation/i);
});
