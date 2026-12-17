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

function fixture(t, { mode, fault, orgHome, automatic, known } = {}) {
	const tmp = makeLaunchHome("org-orca-");
	t.after(tmp.cleanup);
	const folder = { id: "project", kind: "folder", path: orgHome ?? path.dirname(tmp.home) };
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
			if (args[0] !== "terminal") {
				if (fault === `${args[1]} timeout`) return [...timers][0]();
				if (fault === `${args[1]} failed`) return child.emit("close", 3);
				const root = { path: folder.path, id: "project::full", hostId: "local", isMainWorktree: true };
				let result = { repos: known ? [folder] : [] };
				if (args[1] === "add") result = fault === "add empty" ? {} : { repo: folder };
				if (args[0] === "worktree") result = { worktrees: fault ? [] : [root] };
				child.stdout.emit("data", fault === `${args[1]} invalid` ? "oops" : JSON.stringify({ ok: true, result }));
				return child.emit("close", 0);
			}
			const session = JSON.parse(Buffer.from(args[7].split(" ").at(-1), "base64url"));
			payload = session;
			if (fault === "timeout") return [...timers][0]();
			if (fault === "offline") return child.emit("error", new Error("offline"));
			child.stdout.emit("data", fault === "invalid" ? "oops" : fault === "empty" ? '{"result":{}}' : reply);
			child.emit("close", fault === "nonzero" ? 2 : 0);
			if (!fault) {
				const watch = fs.watch(path.dirname(session.prefix), () => {
					if (!fs.existsSync(`${session.prefix}.go`)) return;
					fs.renameSync(`${session.prefix}.go`, `${session.prefix}.claimed`);
					watch.close();
					fs.writeFileSync(`${session.prefix}.start.json`, JSON.stringify({ pid: 77 }));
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
		home: tmp.home, orgHome: folder.path, env: { PATH: "C:\\bin;" },
		...automatic ? {} : { orgLaunch: { mode, worktree } },
		exists: (file) => file === omo || (file === orca && fault !== "missing"),
		spawnImpl, log: (line) => logs.push(line), pidAlive: (pid) => pid === 77,
		pidCommandLine: async () => payload.plan.args.join(" "),
		setTimer: (fn) => { timers.add(fn); return fn; }, clearTimer: (fn) => timers.delete(fn),
	});
	return { launcher, spec, logs, calls, payload: () => payload };
}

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
	missing: "missing_binary", offline: "offline", nonzero: "exit_2",
	invalid: "invalid_output", empty: "invalid_output", timeout: "timeout",
})) {
	test(`Orca ${fault} logs one reason and permits only one headless session`, async (t) => {
		const { launcher, spec, calls, logs, payload } = fixture(t, { mode: "orca", fault });
		assert.equal((await launcher.launch(spec)).via, "headless");
		assert.deepEqual(calls.map(({ cmd }) => cmd), fault === "missing" ? [omo] : [orca, omo]);
		assert.equal(logs.length, 1);
		assert.ok(logs[0].includes(reason), logs[0]);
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
