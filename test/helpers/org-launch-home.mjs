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
export const hcExe = "C:\\bin\\hc.exe";
export const herdrExe = "C:\\bin\\herdr.exe";
export const nodeExe = "C:\\bin\\node.exe";
const reply = JSON.stringify({ ok: true, result: { terminal: { handle: "term_qa" } } });

// Tests name their target; `target: "orca"` keeps the Orca tab tests on that path, and `omitTarget` exercises the default.
export function orcaFixture(t, { mode, fault, orgHome, automatic, known, deadline, closeTab, env: extraEnv = {}, target = "orca", omitTarget, hcFault, herdrFault, viewFault, herdrKnown, herdrIds = ["w1", "p1", "p2"] } = {}) {
	const tmp = makeLaunchHome("org-orca-");
	t.after(tmp.cleanup);
	const folder = { id: "project", kind: "folder", path: orgHome ?? path.dirname(tmp.home) };
	const calls = [];
	const logs = [];
	const timers = new Set();
	let payload;
	const supervised = (session) => {
		payload = session;
		const supervisor = superviseOrca(session, {
			spawnImpl: () => Object.assign(new EventEmitter(), { pid: 77 }),
			setTimer: (fn) => fn, clearTimer: () => {},
		});
		t.after(() => supervisor);
	};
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
		if (cmd === hcExe) {
			queueMicrotask(() => {
				if (hcFault === "refuse") {
					child.stderr.emit("data", "core unavailable");
					return child.emit("close", 1);
				}
				child.stdout.emit("data", JSON.stringify({ address: "t7", name: null, state: "live", pid: 50 }));
				child.emit("close", 0);
				// With a deadline the test drives the supervisor, as it does for an Orca tab.
				const session = JSON.parse(Buffer.from(args.at(-1), "base64url"));
				if (deadline) payload = session;
				else supervised(session);
			});
			return child;
		}
		if (cmd === herdrExe) {
			queueMicrotask(() => {
				const [noun, verb] = args;
				if (herdrFault === "refuse") return child.emit("close", 1);
				let result = {};
				// herdr keeps the workspaces it made, as the real server does, so a later list finds them.
				const [workspace, firstPane, nextPane] = herdrIds;
				if (noun === "workspace" && verb === "list") result = { type: "workspace_list", workspaces: herdrKnown ? [{ workspace_id: workspace, label: "omo-org" }] : [] };
				if (noun === "workspace" && verb === "create") {
					herdrKnown = true;
					result = { workspace: { workspace_id: workspace }, tab: { tab_id: `${workspace}:t1` }, root_pane: { pane_id: `${workspace}:${firstPane}` } };
				}
				if (noun === "tab" && verb === "create") result = { tab: { tab_id: `${workspace}:t2` }, root_pane: { pane_id: `${workspace}:${nextPane}` } };
				if (noun !== "pane") child.stdout.emit("data", JSON.stringify({ id: `cli:${noun}:${verb}`, result }));
				child.emit("close", 0);
				if (noun === "pane" && verb === "run") supervised(JSON.parse(Buffer.from(args.at(-1).match(/--org-orca-supervisor ([A-Za-z0-9_-]+)/)[1], "base64url")));
			});
			return child;
		}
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
			if (/ attach t7(; exit)?$/.test(args[7])) {
				// The orca+hc view tab: it only shows the hc terminal.
				if (viewFault) return child.emit("close", 2);
				child.stdout.emit("data", JSON.stringify({ ok: true, result: { terminal: { handle: "term_view" } } }));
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
		...automatic && omitTarget ? {} : { orgLaunch: { ...automatic ? {} : { mode, worktree }, ...omitTarget ? {} : { target } } },
		...closeTab === undefined ? {} : { closeTab },
		exists: (file) => file === omo || file === nodeExe || (file === orca && fault !== "missing")
			|| (file === hcExe && hcFault !== "missing") || (file === herdrExe && herdrFault !== "missing"),
		spawnImpl, log: (line) => logs.push(line), pidAlive, pidCommandLine,
		setTimer: (fn, ms) => {
			timers.add(fn);
			if (deadline && ms === 5000) deadline(payload, fn);
			return fn;
		}, clearTimer: (fn) => timers.delete(fn),
	});
	return { launcher: restart(), restart, spec, logs, calls, payload: () => payload };
}
