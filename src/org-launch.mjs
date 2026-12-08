import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { RUNTIMES, THINKING_LEVELS } from "./org/registry.mjs";
import { readJson, writeJsonIfChanged } from "./org/store.mjs";
import { SID_RE, omoPathFor, pathExists, runAttempts, safePath, safeTitle, wtPathFor } from "./reopen.mjs";

const MESSAGE_RE = /^org-(order|docket) [a-z0-9-]{3,40}$/;
const MODEL_RE = /^[A-Za-z0-9._\/:-]{1,80}$/;
const CMD_UNSAFE_RE = /[<>()&|^%!"]/;
const STDERR_TAIL = 2000;
const COMMAND_LINE_TIMEOUT_MS = 5000;

function isDirectory(p) {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function appendLine(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.appendFileSync(file, text);
}

function processAlive(pid, kill) {
	try {
		kill(pid, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		if (error.code === "EPERM") return true;
		throw error;
	}
}

function isBelow(parent, child) {
	// path.relative resolves both sides and, on Windows, ignores case.
	const relative = path.relative(parent, child);
	return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Resolves to null when the command line cannot be read, which leaves the process unidentified.
function readCommandLine(pid, { spawnImpl, setTimer, clearTimer, log }) {
	return new Promise((resolve) => {
		let out = "";
		let timer;
		const finish = (value) => {
			clearTimer(timer);
			resolve(value);
		};
		const failed = (error) => {
			log(`org command line of ${pid} failed ${error.message}`);
			finish(null);
		};
		let child;
		try {
			child = spawnImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		} catch (error) {
			failed(error);
			return;
		}
		child.stdout.on("data", (chunk) => { out += chunk; });
		child.on("error", failed);
		child.on("close", (code) => finish(code === 0 && out.trim() ? out.trim() : null));
		timer = setTimer(() => {
			child.kill();
			failed(new Error("timeout"));
		}, COMMAND_LINE_TIMEOUT_MS);
	});
}

function checkSpec(spec, isDir) {
	const { runtime, sessionId, resume, model, thinking, message } = spec;
	if (!RUNTIMES.includes(runtime)) return { error: "bad_runtime" };
	if (typeof message !== "string" || !MESSAGE_RE.test(message)) return { error: "bad_message" };
	if (typeof sessionId !== "string" || !SID_RE.test(sessionId)) return { error: "bad_sid" };
	const cwd = safePath(spec.cwd);
	if (!cwd || !isDir(cwd)) return { error: "cwd_missing" };
	if (!THINKING_LEVELS.includes(thinking)) return { error: "bad_thinking" };
	if (model !== null && (typeof model !== "string" || !MODEL_RE.test(model))) return { error: "bad_model" };
	const name = safeTitle(spec.name);
	const args = [resume ? "--session" : "--session-id", sessionId, ...(model === null ? [] : ["--model", model]), "--thinking", thinking, "--name", name, message];
	return { runtime, cwd, name, args };
}

export function planOrgLaunch(spec, { env, exists, isDir }) {
	const checked = checkSpec(spec, isDir);
	if (checked.error) return checked;
	const { runtime, cwd, name, args } = checked;
	const omo = omoPathFor(env, exists);
	if (!omo) return { error: "no_launcher" };
	const shim = /\.cmd$/i.test(omo);
	if (shim && CMD_UNSAFE_RE.test(name)) return { error: "unsafe_name" };
	if (runtime === "tab") {
		const wt = wtPathFor(env, exists);
		if (!wt) return { error: "no_launcher" };
		return { runtime, cwd, cmd: wt, args: ["-w", "org", "new-tab", "-d", cwd, "--title", name, omo, ...args] };
	}
	if (!shim) return { runtime, cwd, cmd: omo, args: ["-p", ...args] };
	// Node refuses to spawn a batch file itself; every argument was checked above, so quoting each one is enough.
	const line = [omo, "-p", ...args].map((arg) => `"${arg}"`).join(" ");
	return { runtime, cwd, cmd: env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function createOrgLauncher({ env = process.env, home, orgHome, exists = pathExists, isDir = isDirectory, spawnImpl = spawn, appendFile = appendLine, kill = process.kill, pidAlive = (pid) => processAlive(pid, kill), pidCommandLine, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, now = Date.now }) {
	const commandLineOf = pidCommandLine ?? ((pid) => readCommandLine(pid, { spawnImpl, setTimer, clearTimer, log }));
	const handles = new Map();
	const logFile = path.join(home, "logs", "org-sessions.log");
	const runFile = (sessionId) => path.join(home, "data", "org-runs", `${sessionId}.json`);
	const forget = (sessionId) => fs.rmSync(runFile(sessionId), { force: true });

	function startHeadless(plan, sessionId) {
		let child;
		try {
			child = spawnImpl(plan.cmd, plan.args, { cwd: plan.cwd, env, detached: true, windowsHide: true, windowsVerbatimArguments: plan.verbatim === true, stdio: ["ignore", "ignore", "pipe"] });
		} catch (error) {
			log(`org launch ${sessionId} failed ${error.message}`);
			return { error: "launch_failed" };
		}
		child.on("error", (error) => log(`org launch ${sessionId} failed ${error.message}`));
		if (!child.pid) return { error: "launch_failed" };
		let stderr = "";
		child.stderr.setEncoding?.("utf8");
		child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
		handles.set(sessionId, child);
		writeJsonIfChanged(runFile(sessionId), { pid: child.pid, startedAt: now() });
		// "exit" ends the run; "close" can come later and is when all of stderr has arrived.
		child.on("exit", () => {
			if (handles.get(sessionId) !== child) return;
			handles.delete(sessionId);
			forget(sessionId);
		});
		child.on("close", (code) => {
			try {
				appendFile(logFile, `${JSON.stringify({ at: now(), sessionId, code, stderr })}\n`);
			} catch (error) {
				log(`org session log ${sessionId} failed ${error.message}`);
			}
		});
		child.unref?.();
		child.stderr.unref?.();
		return { via: "headless", pid: child.pid };
	}

	// null: not running. `verified` says the pid is known to be this session, so it may be killed.
	async function findRun(sessionId) {
		if (typeof sessionId !== "string" || !SID_RE.test(sessionId)) return null;
		const held = handles.get(sessionId);
		if (held) return { pid: held.pid, verified: true };
		const run = readJson(runFile(sessionId), null);
		if (run === null) return null;
		if (Number.isInteger(run.pid) && run.pid > 0 && pidAlive(run.pid)) {
			const commandLine = await commandLineOf(run.pid);
			// A launch during the wait replaced the run file that was read above.
			const started = handles.get(sessionId);
			if (started) return { pid: started.pid, verified: true };
			if (commandLine === null) return { pid: run.pid, verified: false };
			if (commandLine.includes(sessionId)) return { pid: run.pid, verified: true };
		}
		// The process is gone or its pid now belongs to another program.
		forget(sessionId);
		return null;
	}

	return {
		async launch(spec) {
			const checked = checkSpec(spec, isDir);
			if (checked.error) return checked;
			if (!isBelow(orgHome, checked.cwd)) return { error: "bad_cwd" };
			const sink = env.INBOX_ORG_LAUNCH_SINK || (spec.runtime === "tab" && env.INBOX_ORG_TAB_SINK);
			if (sink) {
				appendFile(sink, `${JSON.stringify(spec)}\n`);
				return { via: "sink" };
			}
			const plan = planOrgLaunch(spec, { env, exists, isDir });
			if (plan.error) return plan;
			if (plan.runtime === "headless") return startHeadless(plan, spec.sessionId);
			const result = await runAttempts([{ via: "wt", cmd: plan.cmd, args: plan.args }], { spawnImpl });
			if (result.ok) return { via: "wt", pid: null };
			log(`org launch ${spec.sessionId} failed ${JSON.stringify(result.tried)}`);
			return { error: "launch_failed" };
		},
		async isRunning(sessionId) {
			return (await findRun(sessionId)) !== null;
		},
		async stop(sessionId) {
			const run = await findRun(sessionId);
			if (!run?.verified) return false;
			const stopped = await runAttempts([{ via: "taskkill", cmd: "taskkill", args: ["/pid", String(run.pid), "/t", "/f"] }], { spawnImpl, setTimer, clearTimer });
			if (!stopped.ok) log(`org stop ${sessionId} failed ${JSON.stringify(stopped.tried)}`);
			return stopped.ok;
		},
	};
}
