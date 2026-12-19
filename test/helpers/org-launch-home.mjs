import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import * as orgLaunch from "../../src/org-launch.mjs";

const { createOrgLauncher, superviseOrca } = orgLaunch;
import { makeTmpHome } from "./tmp-home.mjs";

// Other fixtures need an empty directory, including tests of missing config.
export function makeLaunchHome(prefix) {
	const tmp = makeTmpHome(prefix);
	const config = { orgLaunch: { mode: "headless" } };
	fs.writeFileSync(path.join(tmp.home, "config.json"), JSON.stringify(config));
	return { ...tmp, config };
}

// Freeze the supervisor at a file boundary before releasing the launch deadline.
export function stall(stage, pid) {
	return ({ prefix }, expire) => {
		fs.writeFileSync(`${prefix}.supervisor.json`, JSON.stringify({ pid }));
		fs.renameSync(`${prefix}.go`, `${prefix}.claimed`);
		if (stage === "spawning") fs.renameSync(`${prefix}.claimed`, `${prefix}.spawning`);
		expire();
	};
}

export function revokeAtClaim(t, prefix) {
	const rename = fs.renameSync;
	let supervisor;
	t.mock.method(fs, "renameSync", (from, to) => {
		rename(from, to);
		if (to === `${prefix}.claimed`) {
			supervisor = JSON.parse(fs.readFileSync(`${prefix}.supervisor.json`)).pid;
			rename(to, `${prefix}.cancelled`);
		}
	});
	return () => supervisor;
}

export const worktree = "path:C:/QA project";
export const omo = "C:\\bin\\omo.exe";
export const orca = "C:\\bin\\orca.exe";
const reply = JSON.stringify({ ok: true, result: { terminal: { handle: "term_qa" } } });

export function orcaFixture(t, { mode, fault, orgHome, automatic, known, deadline, closeTab, env: extraEnv = {} } = {}) {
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
		if (args?.[1] === "--org-headless-supervisor") {
			// The real headless supervisor runs in this process; the engine it starts is the call recorded.
			const supervisor = Object.assign(new EventEmitter(), { pid: 43, unref() {} });
			orgLaunch.superviseHeadless(JSON.parse(Buffer.from(args[2], "base64url")), { spawnImpl, now: () => 1 }).then((code) => supervisor.emit("exit", code, null));
			return supervisor;
		}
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
			if (!fault && !deadline) {
				const supervisor = superviseOrca(session, {
					spawnImpl: () => Object.assign(new EventEmitter(), { pid: 77 }),
					setTimer: (fn) => fn, clearTimer: () => {},
				});
				t.after(() => supervisor);
			}
		});
		return child;
	};
	const spec = {
		runtime: "headless", cwd: tmp.home, sessionId: "12345678-abcd", resume: false,
		model: "fake/test", thinking: "high", name: "Head Report", message: "org-order w-abc123",
	};
	const restart = ({ pidAlive = (pid) => pid === 77, pidCommandLine = async () => payload.plan.args.join(" ") } = {}) => createOrgLauncher({
		home: tmp.home, orgHome: folder.path, env: { PATH: "C:\\bin;", ...extraEnv },
		...automatic ? {} : { orgLaunch: { mode, worktree } },
		...closeTab === undefined ? {} : { closeTab },
		exists: (file) => file === omo || (file === orca && fault !== "missing"),
		spawnImpl, log: (line) => logs.push(line), pidAlive, pidCommandLine,
		setTimer: (fn, ms) => {
			timers.add(fn);
			if (deadline && ms === 5000) deadline(payload, fn);
			return fn;
		}, clearTimer: (fn) => timers.delete(fn),
	});
	return { launcher: restart(), restart, spec, logs, calls, payload: () => payload };
}
