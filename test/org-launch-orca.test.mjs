import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrgLauncher } from "../src/org-launch.mjs";
import { jsonLines, order, setup } from "./helpers/org-world.mjs";
import { readConfig } from "../src/paths.mjs";
import { makeLaunchHome } from "./helpers/org-launch-home.mjs";

const worktree = "path:C:/QA project";
const omo = "C:\\bin\\omo.exe";
const orca = "C:\\bin\\orca.exe";
const handle = "term_qa";
const reply = JSON.stringify({ ok: true, result: { terminal: { handle } } });

function fixture(t, { mode, fault, orgHome } = {}) {
	const tmp = makeLaunchHome("org-orca-");
	t.after(tmp.cleanup);
	const calls = [];
	const logs = [];
	const timers = new Set();
	let payload;
	const spawnImpl = (cmd, args) => {
		const child = Object.assign(new EventEmitter(), {
			pid: 42, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => queueMicrotask(() => child.emit("close", 1)),
		});
		calls.push({ cmd, args });
		if (cmd === omo) return child;
		queueMicrotask(() => {
			if (cmd === "taskkill") {
				fs.writeFileSync(`${payload.prefix}.exit.json`, JSON.stringify({ pid: 77, code: 1 }));
				return child.emit("close", 0);
			}
			payload = JSON.parse(Buffer.from(args[7].split(" ").at(-1), "base64url"));
			if (fault === "timeout") return [...timers][0]();
			if (fault === "offline") return child.emit("error", new Error("offline"));
			child.stdout.emit("data", fault === "invalid" ? "oops" : fault === "empty" ? '{"result":{}}' : reply);
			child.emit("close", fault === "nonzero" ? 2 : 0);
			if (!fault) {
				const watch = fs.watch(path.dirname(payload.prefix), () => {
					if (!fs.existsSync(`${payload.prefix}.go`)) return;
					fs.renameSync(`${payload.prefix}.go`, `${payload.prefix}.claimed`);
					watch.close();
					fs.writeFileSync(`${payload.prefix}.start.json`, JSON.stringify({ pid: 77 }));
				});
				watch.unref();
				t.after(() => watch.close());
			}
		});
		return child;
	};
	const spec = {
		runtime: "headless", cwd: tmp.home, sessionId: "12345678-abcd", resume: false,
		model: "fake/test", thinking: "high", name: "Head Report", message: "org-order w-abc123",
	};
	const launcher = createOrgLauncher({
		home: tmp.home, orgHome: orgHome ?? path.dirname(tmp.home), env: { PATH: "C:\\bin;" },
		orgLaunch: { mode, worktree: fault === "selector" ? undefined : worktree },
		exists: (file) => file === omo || (file === orca && fault !== "missing"),
		spawnImpl, log: (line) => logs.push(line), pidAlive: (pid) => pid === 77,
		pidCommandLine: async () => payload.plan.args.join(" "),
		setTimer: (fn) => { timers.add(fn); return fn; }, clearTimer: (fn) => timers.delete(fn),
	});
	return { launcher, spec, logs, calls, payload: () => payload };
}

test("Orca starts one print session in the persona home with the dispatch arguments", async (t) => {
	const { launcher, spec, calls, payload } = fixture(t, { mode: "orca" });
	const result = await launcher.launch(spec);
	assert.equal(result.via, "orca");
	assert.deepEqual(calls.map(({ cmd }) => cmd), [orca]);
	const { args } = calls[0];
	assert.deepEqual(args, ["terminal", "create", "--worktree", worktree, "--title", spec.name, "--command", args[7], "--json"]);
	const { plan } = payload();
	assert.equal(path.resolve(plan.cwd), spec.cwd);
	assert.equal(plan.cmd, omo);
	assert.deepEqual(plan.args, ["-p", "--session-id", spec.sessionId, "--model", spec.model, "--thinking", spec.thinking, "--name", spec.name, spec.message]);
});

for (const [fault, reason] of Object.entries({
	missing: "missing_binary", selector: "missing_selector", offline: "offline", nonzero: "exit_2",
	invalid: "invalid_output", empty: "invalid_output", timeout: "timeout",
})) {
	test(`Orca ${fault} logs one reason and permits only one headless session`, async (t) => {
		const { launcher, spec, calls, logs, payload } = fixture(t, { mode: "orca", fault });
		assert.equal((await launcher.launch(spec)).via, "headless");
		assert.deepEqual(calls.map(({ cmd }) => cmd), ["missing", "selector"].includes(fault) ? [omo] : [orca, omo]);
		assert.equal(logs.length, 1);
		assert.ok(logs[0].includes(reason), logs[0]);
		if (payload()) assert.equal(fs.existsSync(`${payload().prefix}.go`), false);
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
