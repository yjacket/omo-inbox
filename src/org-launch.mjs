import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { RUNTIMES, THINKING_LEVELS } from "./org/registry.mjs";
import { readJson, writeJsonIfChanged } from "./org/store.mjs";
import { SID_RE, findExecutable, hcPathFor, herdrPathFor, omoPathFor, orcaPathFor, pathExists, runAttempts, safePath, safeTitle, wtPathFor } from "./reopen.mjs";

const MESSAGE_RE = /^org-(order|docket) [a-z0-9-]{3,40}$/;
const MODEL_RE = /^[A-Za-z0-9._\/:-]{1,80}$/;
const CMD_UNSAFE_RE = /[<>()&|^%!"]/;
const STDERR_TAIL = 2000;
const COMMAND_LINE_TIMEOUT_MS = 5000;
const EXIT_RECEIPT_TIMEOUT_MS = 5000;
// How long a headless supervisor waits for the rest of stderr after the engine exits; a process the engine started can
// hold the pipe open for much longer.
const STDERR_GRACE_MS = 5000;
const SUPERVISOR = fileURLToPath(import.meta.url);
const CLOSE_TAB = fileURLToPath(new URL("../bin/close-tab.mjs", import.meta.url));
// The inbox extension reads this to quit where `omo -p` would: once the session's work has settled.
export const SETTLED_EXIT = "INBOX_ORG_EXIT_WHEN_SETTLED";
const OUTCOME = "INBOX_ORG_OUTCOME";
// Where a live session runs (README "Launch"): `orca+hc` runs in hc and adds an Orca tab that attaches to it.
const TARGETS = new Set(["orca", "hc", "herdr", "orca+hc"]);
// Live attempts go through the supervisor ticket (go -> claimed -> spawning); the runtime names the surface.
const LIVE_RUNTIMES = new Set(["orca", "hc", "herdr"]);
// The hc location an attach must reach when the server uses its own core (QA); a real server has none of these.
const HC_LOCATION = ["HC_SESSION", "HC_SOCKET", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR"];
const ORG_SPACE = "omo-org";
// herdr numbers workspaces and panes in readable base32 (w1, wM, p1, pA).
export const HERDR_PANE_RE = /^w[0-9A-Za-z]{1,13}:p[0-9A-Za-z]{1,13}$/;

/** A live session's own variables belong to its engine alone; anything else it starts gets an env without them. */
export function withoutLiveSessionEnv(env) {
	const own = new Set([SETTLED_EXIT, OUTCOME]);
	const keys = Object.keys(env).filter((key) => own.has(key.toUpperCase()));
	if (!keys.length) return env;
	const rest = { ...env };
	for (const key of keys) delete rest[key];
	return rest;
}

function supervise(prefix, { cmd, args, cwd, verbatim, env: extra, closeTab, surface = "orca" }, { env, spawnImpl = spawn, log } = {}) {
	let child;
	const start = (pid) => writeJsonIfChanged(`${prefix}.start.json`, { pid });
	const closed = (result) => writeJsonIfChanged(`${prefix}.close.json`, { result });
	const end = (pid, code, signal, error) => {
		// A live session always exits 0 itself; print mode returns 1 when its last reply failed or was cancelled.
		let failed = false;
		try {
			failed = code === 0 && readJson(`${prefix}.outcome.json`, null)?.failed === true;
		} catch (readError) {
			console.error(`org session outcome not read: ${readError.message}`);
		}
		const recorded = failed ? 1 : code;
		try {
			writeJsonIfChanged(`${prefix}.exit.json`, { pid, code: recorded, signal, error });
		} catch (writeError) {
			// Without a receipt the tab or pane stays open, showing this error; the organization log keeps it too.
			console.error(`org tab exit receipt not written: ${writeError.message}`);
			if (log) {
				try {
					appendLine(log, `${JSON.stringify({ at: Date.now(), prefix, receipt: writeError.message })}\n`);
				} catch (logError) {
					console.error(`org session log not written: ${logError.message}`);
				}
			}
			return recorded;
		}
		// After the receipt: close-tab waits for this supervisor to exit, then closes its own Orca tab or herdr pane and
		// records a close that did not happen. hc removes its terminal by itself (`--rm`).
		const own = surface === "herdr" ? env?.HERDR_PANE_ID && ["--herdr", env.HERDR_PANE_ID]
			: surface === "orca" ? env?.ORCA_TERMINAL_HANDLE && ["--terminal", env.ORCA_TERMINAL_HANDLE] : null;
		if (!closeTab || !own) return recorded;
		const helperFailed = (closeError) => {
			console.error(`org tab not closed: ${closeError.message}`);
			closed("helper_failed");
		};
		try {
			const helper = spawnImpl(process.execPath, [CLOSE_TAB, "--pid", String(process.pid), ...own, "--receipt", `${prefix}.close.json`],
				{ detached: true, stdio: "ignore", windowsHide: true, env });
			helper?.once?.("error", helperFailed);
			helper?.unref?.();
		} catch (closeError) {
			helperFailed(closeError);
		}
		return recorded;
	};
	const engineEnv = extra ? { ...env, ...extra, [OUTCOME]: `${prefix}.outcome.json` } : env;
	try {
		child = spawnImpl(cmd, args, { cwd, env: engineEnv, stdio: "inherit", windowsVerbatimArguments: verbatim === true });
	} catch (error) {
		start(null);
		end(null, null, null, error.code ?? "spawn_failed");
		return;
	}
	start(child.pid ?? null);
	child.once("error", (error) => {
		if (!child.pid) end(null, null, null, error.code ?? "spawn_failed");
	});
	child.once("exit", (code, signal) => {
		process.exitCode = end(child.pid, code, signal, null) ?? 1;
	});
}

/**
 * A headless session's supervisor. The server starts it detached, so it has no console and outlives a server restart.
 * It starts the engine attached (`windowsHide`, no inherited stdio), which gives the engine a console with no window;
 * everything the engine starts shares that console, so no window opens. A detached engine would have no console, and
 * each console program it started would open a visible one. Resolves with the engine's exit code.
 */
export function superviseHeadless({ prefix, plan, log: logFile, sessionId }, { spawnImpl = spawn, env = process.env, now = Date.now, appendFile = appendLine, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
	return new Promise((resolve) => {
		const notStarted = (error) => {
			writeJsonIfChanged(`${prefix}.start.json`, { pid: null });
			writeJsonIfChanged(`${prefix}.exit.json`, { pid: null, code: null, signal: null, error });
			resolve(1);
		};
		let child;
		try {
			child = spawnImpl(plan.cmd, plan.args, { cwd: plan.cwd, env, windowsHide: true, windowsVerbatimArguments: plan.verbatim === true, stdio: ["ignore", "ignore", "pipe"] });
		} catch (error) {
			notStarted(error.code ?? "spawn_failed");
			return;
		}
		child.once("error", (error) => {
			if (!child.pid) notStarted(error.code ?? "spawn_failed");
		});
		if (!child.pid) return;
		writeJsonIfChanged(`${prefix}.start.json`, { pid: child.pid });
		let stderr = "";
		child.stderr.setEncoding?.("utf8");
		child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-STDERR_TAIL); });
		let receipt = null;
		let timer;
		let finished = false;
		const finish = (code) => {
			if (finished) return;
			finished = true;
			clearTimer(timer);
			child.stderr.destroy?.();
			appendFile(logFile, `${JSON.stringify({ at: now(), sessionId, code, stderr, ...receipt ? { receipt } : {} })}\n`);
			resolve(code ?? 1);
		};
		// "exit" ends the run and writes its record; "close" can come later and is when all of stderr has arrived.
		child.once("exit", (code, signal) => {
			try {
				writeJsonIfChanged(`${prefix}.exit.json`, { pid: child.pid, code, signal: signal ?? null, error: null });
			} catch (error) {
				// No record to wait behind: end now, so the launcher stops holding the engine at once.
				receipt = error.message;
				finish(code);
				return;
			}
			timer = setTimer(() => finish(code), STDERR_GRACE_MS);
		});
		child.once("close", (code) => finish(code));
	});
}

function waitForFile(dir, ready, { setTimer = setTimeout, clearTimer = clearTimeout, timeout = EXIT_RECEIPT_TIMEOUT_MS, until } = {}) {
	return new Promise((resolve) => {
		let timer;
		let settled = false;
		const done = (value) => {
			if (settled) return;
			settled = true;
			watch.close();
			clearTimer(timer);
			resolve(value);
		};
		const check = () => {
			if (ready()) done(true);
		};
		const watch = fs.watch(dir, check);
		watch.once("error", () => done(false));
		timer = setTimer(() => done(false), timeout);
		// `until` settles the wait at once with a last look, e.g. when the process that would write the file is gone.
		void until?.then(() => done(ready()));
		check();
	});
}

function moveTicket(prefix, from, to) {
	try {
		fs.renameSync(`${prefix}.${from}`, `${prefix}.${to}`);
		return true;
	} catch (error) {
		if (error.code === "ENOENT") return false;
		throw error;
	}
}

// Only a successful CLI reply releases a ticket. Revocation competes with
// each rename; once spawning, the launcher must check the supervisor.
/** The live session supervisor for every surface: an Orca tab, an hc terminal or a herdr pane. */
export async function superviseOrca({ prefix, plan, paths, log }, { spawnImpl, setTimer, clearTimer, env = process.env } = {}) {
	const ready = () => fs.existsSync(`${prefix}.go`) || fs.existsSync(`${prefix}.cancelled`);
	if (!await waitForFile(path.dirname(prefix), ready, { timeout: 20000, setTimer, clearTimer })) return;
	if (!fs.existsSync(`${prefix}.go`)) return;
	try {
		fs.writeFileSync(`${prefix}.supervisor.json`, JSON.stringify({ pid: process.pid }), { flag: "wx" });
	} catch (error) {
		if (error.code === "EEXIST") return;
		throw error;
	}
	if (!moveTicket(prefix, "go", "claimed")) return;
	if (!moveTicket(prefix, "claimed", "spawning")) return;
	supervise(prefix, plan, { env: { ...env, ...paths }, spawnImpl, log });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
	const [mode, prefix, verbatim, cmd, ...args] = process.argv.slice(2);
	if (mode === "--org-tab-supervisor") supervise(prefix, { cmd, args, verbatim: verbatim === "1" });
	if (mode === "--org-orca-supervisor") await superviseOrca(JSON.parse(Buffer.from(prefix, "base64url")));
	if (mode === "--org-headless-supervisor") process.exitCode = await superviseHeadless(JSON.parse(Buffer.from(prefix, "base64url")));
}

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
	// The persona's skill folders (README, Organization, Skills); each must be an absolute folder.
	const skills = spec.skills ?? [];
	if (!Array.isArray(skills) || skills.some((dir) => typeof dir !== "string" || !path.isAbsolute(dir) || !isDir(dir))) return { error: "bad_skill" };
	const args = [resume ? "--session" : "--session-id", sessionId, ...(model === null ? [] : ["--model", model]), "--thinking", thinking, "--name", name,
		...skills.flatMap((dir) => ["--skill", dir]), message];
	return { runtime, cwd, name, skills, args };
}

/** `interactive` drops `-p`: the engine draws its own screen in the terminal it runs in. */
export function planOrgLaunch(spec, { env, exists, isDir }, { interactive = false } = {}) {
	const checked = checkSpec(spec, isDir);
	if (checked.error) return checked;
	const { runtime, cwd, name, skills, args } = checked;
	const omo = omoPathFor(env, exists);
	if (!omo) return { error: "no_launcher" };
	const shim = /\.cmd$/i.test(omo);
	if (shim && CMD_UNSAFE_RE.test(name)) return { error: "unsafe_name" };
	if (shim && skills.some((dir) => CMD_UNSAFE_RE.test(dir))) return { error: "bad_skill" };
	if (runtime === "tab") {
		const wt = wtPathFor(env, exists);
		if (!wt) return { error: "no_launcher" };
		return { runtime, cwd, cmd: wt, args: ["-w", "org", "new-tab", "-d", cwd, "--title", name, omo, ...args] };
	}
	const print = interactive ? [] : ["-p"];
	if (!shim) return { runtime, cwd, cmd: omo, args: [...print, ...args] };
	// Node refuses to spawn a batch file itself; every argument was checked above, so quoting each one is enough.
	const line = [omo, ...print, ...args].map((arg) => `"${arg}"`).join(" ");
	return { runtime, cwd, cmd: env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

export function createOrgLauncher({ env: given = process.env, home, orgHome, orgLaunch, closeTab = true, exists = pathExists, isDir = isDirectory, spawnImpl = spawn, appendFile = appendLine, kill = process.kill, pidAlive = (pid) => processAlive(pid, kill), pidCommandLine, setTimer = setTimeout, clearTimer = clearTimeout, log = () => {}, now = Date.now }) {
	const env = withoutLiveSessionEnv(given);
	// Only an omitted target is the default; any other value, null included, is named in the log.
	let target = orgLaunch?.target === undefined ? "orca+hc" : orgLaunch.target;
	if (!TARGETS.has(target)) {
		log(`org launch target ${JSON.stringify(target)} unknown; using orca`);
		target = "orca";
	}
	const worktree = typeof orgLaunch?.worktree === "string" ? orgLaunch.worktree.trim() : "";
	const commandLineOf = pidCommandLine ?? ((pid) => readCommandLine(pid, { spawnImpl, setTimer, clearTimer, log }));
	const handles = new Map();
	const attemptHandles = new Map();
	const logFile = path.join(home, "logs", "org-sessions.log");
	const runFile = (sessionId) => path.join(home, "data", "org-runs", `${sessionId}.json`);
	const forget = (sessionId) => fs.rmSync(runFile(sessionId), { force: true });
	const root = path.join(home, "data", "org-attempts");
	const latestFile = (id) => path.join(root, `${id}.json`);
	const prefixOf = (id, attempt) => path.join(root, `${id}.${attempt}`);
	const receiptOf = (prefix, kind) => readJson(`${prefix}.${kind}.json`, null);

	function newAttempt(sessionId, runtime, attempt = randomUUID()) {
		const prefix = prefixOf(sessionId, attempt);
		writeJsonIfChanged(`${prefix}.attempt.json`, { attempt, runtime });
		writeJsonIfChanged(latestFile(sessionId), { attempt, runtime });
		return prefix;
	}

	function readAttemptAt(sessionId, attempt) {
		const prefix = prefixOf(sessionId, attempt);
		const record = receiptOf(prefix, "attempt") ?? { attempt };
		return { ...record, attempt, prefix, start: receiptOf(prefix, "start"), exit: receiptOf(prefix, "exit") };
	}

	function readAttempt(sessionId) {
		if (typeof sessionId !== "string" || !SID_RE.test(sessionId)) return null;
		const current = readJson(latestFile(sessionId), null);
		if (!current || !SID_RE.test(current.attempt)) return null;
		return { ...readAttemptAt(sessionId, current.attempt), ...current };
	}

	function allAttempts(sessionId) {
		const latest = readAttempt(sessionId);
		if (!latest) return [];
		const ids = new Set();
		for (const file of fs.readdirSync(root)) {
			if (!file.startsWith(`${sessionId}.`)) continue;
			const attempt = file.slice(sessionId.length + 1).split(".")[0];
			if (SID_RE.test(attempt)) ids.add(attempt);
		}
		ids.add(latest.attempt);
		return [...ids].map((id) => id === latest.attempt ? latest : readAttemptAt(sessionId, id));
	}

	function terminal({ start, exit, endedPid }) {
		if (!start) return false;
		if (Number.isInteger(endedPid) && endedPid === start.pid) return true;
		if (!exit || start.pid !== exit.pid) return false;
		return start.pid === null ? typeof exit.error === "string" : Number.isInteger(exit.code) || typeof exit.signal === "string";
	}

	async function identify(sessionId, pid) {
		if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return null;
		const line = await commandLineOf(pid);
		if (line === null) return { pid, verified: false };
		return line.includes(sessionId) ? { pid, verified: true } : null;
	}

	function reconcileOrca(prefix, runtime = "orca") {
		let start = receiptOf(prefix, "start");
		if (!start) {
			const revoked = moveTicket(prefix, "go", "cancelled") || moveTicket(prefix, "claimed", "cancelled");
			const spawning = !revoked && fs.existsSync(`${prefix}.spawning`);
			const pid = spawning && receiptOf(prefix, "supervisor")?.pid;
			const uncertain = spawning && (!Number.isInteger(pid) || pid <= 0 || pidAlive(pid));
			// A supervisor that exited may have published a receipt before dying.
			start = receiptOf(prefix, "start");
			if (!start) {
				if (uncertain) return { error: "launch_failed", reason: "supervisor_spawning" };
				// A supervisor dying between OS spawn and the start receipt is indistinguishable from one that never spawned.
				const reason = spawning ? "supervisor_died" : "supervisor_timeout";
				writeJsonIfChanged(`${prefix}.start.json`, { pid: null });
				writeJsonIfChanged(`${prefix}.exit.json`, { pid: null, error: reason });
				return { reason };
			}
		}
		if (start.pid === null) return { reason: "supervisor_spawn" };
		if (!Number.isInteger(start.pid) || start.pid <= 0) return { error: "launch_failed", reason: "invalid_start" };
		return { via: runtime, pid: start.pid };
	}

	// A refused first dispatch stays queued. Its next tick can pick a new
	// session ID, so remember an unresolved spawn by the validated order too.
	const pendingFile = (message) => path.join(root, `${message}.pending.json`);

	function refuseLive(spec, attempt, reason, runtime) {
		if (reason !== "revoked") writeJsonIfChanged(pendingFile(spec.message), { sessionId: spec.sessionId, attempt });
		log(`org launch ${spec.sessionId} ${runtime} failed: ${reason} ${attempt}`);
		return { error: "launch_failed", attempt };
	}

	async function priorLaunch({ sessionId, message }) {
		const pending = readJson(pendingFile(message), null);
		const attempts = allAttempts(sessionId);
		const other = pending && pending.sessionId !== sessionId ? readAttemptAt(pending.sessionId, pending.attempt) : null;
		if (other) attempts.push(other);
		let existing;
		for (const attempt of attempts) {
			if (terminal(attempt)) continue;
			const { prefix, runtime, start } = attempt;
			if (LIVE_RUNTIMES.has(runtime)) {
				const id = attempt === other ? pending.sessionId : sessionId;
				const outcome = reconcileOrca(prefix, runtime);
				if (outcome.error) {
					existing = refuseLive({ sessionId: id, message }, attempt.attempt, outcome.reason, runtime);
					continue;
				}
				if (!outcome.via) continue;
				const run = await identify(id, outcome.pid);
				if (terminal(readAttemptAt(id, attempt.attempt))) continue;
				if (!run) {
					// Remember the ended identity without inventing a supervisor exit code.
					writeJsonIfChanged(`${prefix}.attempt.json`, { attempt: attempt.attempt, runtime, endedPid: outcome.pid });
					continue;
				}
				if (!run.verified) {
					// The pending start's engine is alive but its command line cannot be read: keep the order waiting rather
					// than start a second session; it launches again once that engine is gone or identified.
					if (pending?.attempt === attempt.attempt) existing = refuseLive({ sessionId: id, message }, attempt.attempt, `unidentified pid ${outcome.pid}`, runtime);
					continue;
				}
				if (attempt === other) existing = refuseLive({ sessionId: id, message }, attempt.attempt, "prior_session", runtime);
				else existing ??= { ...outcome, attempt: attempt.attempt };
			} else if (Number.isInteger(start?.pid) && start.pid > 0) {
				if (!attemptHandles.has(prefix) && !await identify(sessionId, start.pid)) continue;
				existing ??= { via: runtime === "tab" ? "wt" : runtime, pid: start.pid, attempt: attempt.attempt };
			}
		}
		if (pending && !existing) fs.rmSync(pendingFile(message), { force: true });
		return existing;
	}

	async function orca(cmd, args) {
		const flags = worktree ? ["--json"] : ["--environment", "local", "--json"];
		const result = await runAttempts([{ via: "orca", cmd, args: [...args, ...flags] }], { spawnImpl, setTimer, clearTimer });
		if (!result.ok) {
			const [failure] = result.tried;
			return { reason: failure.error ?? `exit_${failure.code}` };
		}
		const reply = JSON.parse(result.output);
		if (reply.ok !== true || typeof reply.result !== "object" || Array.isArray(reply.result)) return { reason: "invalid_output" };
		return { value: reply.result };
	}

	async function resolveFolder(cmd) {
		const dir = path.resolve(orgHome);
		const matches = (row) => typeof row?.path === "string" && path.isAbsolute(row.path) && path.relative(dir, row.path) === "";
		const listed = await orca(cmd, ["repo", "list"]);
		if (listed.reason) return listed;
		const { repos } = listed.value;
		if (!Array.isArray(repos) || repos.some((row) => typeof row?.path !== "string" || !row.path)) return { reason: "invalid_output" };
		if (!repos.some(matches)) {
			const added = await orca(cmd, ["repo", "add", "--path", dir, "--kind", "folder"]);
			if (added.reason) return added;
			const { repo } = added.value;
			if (!repo || typeof repo !== "object" || Array.isArray(repo) || !Object.keys(repo).length) return { reason: "invalid_output" };
		}
		// A folder project root has a full worktree ID, not a native folder: selector.
		const roots = await orca(cmd, ["worktree", "list", "--repo", `path:${dir}`]);
		if (roots.reason) return roots;
		const { worktrees } = roots.value;
		if (!Array.isArray(worktrees)) return { reason: "invalid_output" };
		const rows = worktrees.filter((row) => matches(row) && row.hostId === "local" && row.isMainWorktree);
		const id = rows.length === 1 && rows[0].id;
		if (typeof id !== "string" || !/^.+::.+$/.test(id)) return { reason: "missing_selector" };
		return { selector: `id:${id}` };
	}

	// One launcher per organization. Share discovery even across simultaneous first launches.
	let folder;
	async function orcaTarget() {
		const cmd = orcaPathFor(env, exists);
		if (!cmd) return { reason: "missing_binary" };
		const pending = worktree ? null : (folder ??= resolveFolder(cmd));
		const found = pending ? await pending : { selector: worktree };
		if (found.reason && folder === pending) folder = null;
		return found.reason ? found : { cmd, selector: found.selector, pending };
	}

	async function cli(via, cmd, args) {
		const result = await runAttempts([{ via, cmd, args }], { spawnImpl, setTimer, clearTimer });
		if (!result.ok) {
			const [failure] = result.tried;
			return { reason: failure.error ?? `exit_${failure.code}` };
		}
		try {
			return { value: result.output ? JSON.parse(result.output) : {} };
		} catch {
			return { reason: "invalid_output" };
		}
	}

	// Each surface starts the same supervisor command and answers with the ticket it is known by.
	const surfaces = {
		async orca({ command, title }) {
			const where = await orcaTarget();
			if (where.reason) return where;
			const result = await orca(where.cmd, ["terminal", "create", "--worktree", where.selector, "--title", title, "--command", `node "${command.script}" --org-orca-supervisor ${command.payload}`]);
			if (result.reason) {
				if (folder === where.pending) folder = null;
				return result;
			}
			const created = result.value;
			const handle = created.terminal?.handle ?? created.handle ?? created.terminalHandle;
			return typeof handle === "string" && /^term_[\w-]+$/.test(handle) ? { ticket: { handle } } : { reason: "invalid_output" };
		},
		async hc({ command, title, cwd }) {
			const hc = hcPathFor(env, exists);
			if (!hc) return { reason: "missing_binary" };
			const result = await cli("hc", hc, ["--json", "run", "--bg", "--no-parent", "--no-notify", "--outlive-parent", "--rm", "--cwd", cwd,
				"--label", `herdr.name=${title}`, "--label", `space=${ORG_SPACE}`, "--", command.node, command.script, "--org-orca-supervisor", command.payload]);
			if (result.reason) return result;
			const address = result.value.address;
			return typeof address === "string" && /^[a-z0-9][a-z0-9_.-]{0,31}$/.test(address) ? { ticket: { address } } : { reason: "invalid_output" };
		},
		async herdr({ command, title, cwd }) {
			const herdr = herdrPathFor(env, exists);
			if (!herdr) return { reason: "missing_binary" };
			// The pane runs PowerShell; the paths are quoted, and a path PowerShell would read as code is refused.
			if ([command.node, command.script].some((part) => /["$`]/.test(part))) return { reason: "unsafe_supervisor_path" };
			// One at a time: herdr labels a workspace after creating it and never refuses a second `omo-org`.
			const turn = herdrTurn.then(() => openHerdrPane(herdr, title, cwd));
			herdrTurn = turn.then(() => {}, () => {});
			const opened = await turn;
			if (opened.reason) return opened;
			const { pane } = opened;
			const ran = await cli("herdr", herdr, ["pane", "run", pane, `& "${command.node}" "${command.script}" --org-orca-supervisor ${command.payload}`]);
			return ran.reason ? ran : { ticket: { pane } };
		},
	};

	let herdrTurn = Promise.resolve();
	async function openHerdrPane(herdr, title, cwd) {
		const listed = await cli("herdr", herdr, ["workspace", "list"]);
		if (listed.reason) return listed;
		const home = listed.value.result?.workspaces?.find((workspace) => workspace.label === ORG_SPACE)?.workspace_id;
		const opened = await cli("herdr", herdr, home
			? ["tab", "create", "--workspace", home, "--label", title, "--cwd", cwd, "--no-focus"]
			: ["workspace", "create", "--label", ORG_SPACE, "--cwd", cwd, "--no-focus"]);
		if (opened.reason) return opened;
		const pane = opened.value.result?.root_pane?.pane_id;
		return typeof pane === "string" && HERDR_PANE_RE.test(pane) ? { pane } : { reason: "invalid_output" };
	}

	async function startLive(plan, sessionId, title, runtime) {
		const script = safePath(SUPERVISOR);
		if (!script || script.includes("!")) return { reason: "unsafe_supervisor_path" };
		const attempt = randomUUID();
		const prefix = prefixOf(sessionId, attempt);
		fs.mkdirSync(root, { recursive: true });
		// The surface starts its own shell or program. Carry only home overrides and the telemetry opt-out a headless run
		// would inherit, never credentials or shell arguments.
		const paths = Object.fromEntries(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR",
			"OMO_INBOX_HOME", "OMO_ORG_HOME", "OMO_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR",
			"INBOX_AGENT_DIR", "INBOX_USER_HOME", "INBOX_ORG_MEMORY_ROOT", "DO_NOT_TRACK"].filter((key) => env[key]).map((key) => [key, env[key]]));
		const payload = Buffer.from(JSON.stringify({ prefix, plan: { ...plan, surface: runtime }, paths, log: logFile })).toString("base64url");
		const node = findExecutable(["node.exe", "node"], env, exists) ?? process.execPath;
		const opened = await surfaces[runtime]({ command: { node, script, payload }, title, cwd: plan.cwd });
		if (opened.reason) return opened;
		newAttempt(sessionId, runtime, attempt);
		writeJsonIfChanged(`${prefix}.go`, opened.ticket);
		await waitForFile(root, () => fs.existsSync(`${prefix}.start.json`), { setTimer, clearTimer });
		if (fs.existsSync(`${prefix}.cancelled`)) return { error: "launch_failed", reason: "revoked", attempt };
		const outcome = reconcileOrca(prefix, runtime);
		return outcome.via ? { ...outcome, ...opened.ticket } : { ...outcome, attempt };
	}

	// orca+hc: an Orca tab that only shows the hc terminal; it ends with it (unless closeTab is off), and closing it leaves
	// the session in hc.
	async function openView(address, title, sessionId) {
		const where = await orcaTarget();
		const hc = hcPathFor(env, exists);
		const location = HC_LOCATION.filter((key) => env[key]).map((key) => `$env:${key}='${env[key].replaceAll("'", "''")}'; `).join("");
		const result = where.reason ? where : await orca(where.cmd, ["terminal", "create", "--worktree", where.selector, "--title", title,
			"--command", `${location}& "${hc}" attach ${address}${closeTab ? "; exit" : ""}`]);
		const handle = result.value?.terminal?.handle ?? result.value?.handle ?? null;
		if (!handle) log(`org launch ${sessionId} view failed: ${result.reason ?? "invalid_output"}`);
		return handle;
	}

	async function startHeadless(plan, sessionId) {
		const prefix = newAttempt(sessionId, "headless");
		const notStarted = (error) => {
			writeJsonIfChanged(`${prefix}.start.json`, { pid: null });
			writeJsonIfChanged(`${prefix}.exit.json`, { pid: null, code: null, signal: null, error });
		};
		const payload = Buffer.from(JSON.stringify({ prefix, plan, log: logFile, sessionId })).toString("base64url");
		let supervisor;
		try {
			// The supervisor (superviseHeadless) writes the start and exit receipts; no console of its own, no window.
			supervisor = spawnImpl(process.execPath, [SUPERVISOR, "--org-headless-supervisor", payload], { cwd: plan.cwd, env, detached: true, windowsHide: true, stdio: "ignore" });
		} catch (error) {
			notStarted(error.code ?? "spawn_failed");
			log(`org launch ${sessionId} failed ${error.message}`);
			return { error: "launch_failed" };
		}
		let exited = false;
		const ended = new Promise((resolve) => {
			supervisor.once("error", (error) => {
				log(`org launch ${sessionId} failed ${error.message}`);
				exited = true;
				resolve();
			});
			supervisor.once("exit", () => {
				exited = true;
				resolve();
			});
		});
		if (!supervisor.pid) {
			notStarted("spawn_failed");
			return { error: "launch_failed" };
		}
		supervisor.unref?.();
		await waitForFile(root, () => fs.existsSync(`${prefix}.start.json`), { setTimer, clearTimer, timeout: 20000, until: ended });
		const start = readJson(`${prefix}.start.json`, null);
		if (!start) {
			if (!exited) supervisor.kill?.();
			notStarted(exited ? "supervisor_died" : "supervisor_timeout");
			log(`org launch ${sessionId} failed: no start receipt`);
			return { error: "launch_failed" };
		}
		if (!Number.isInteger(start.pid) || start.pid <= 0) return { error: "launch_failed" };
		// The engine's pid is the session's, as before: stop ends its tree, and a new server finds it by command line.
		const held = { pid: start.pid, prefix, attempt: path.basename(prefix).slice(sessionId.length + 1) };
		handles.set(sessionId, held);
		attemptHandles.set(prefix, held);
		writeJsonIfChanged(runFile(sessionId), { pid: start.pid, startedAt: now() });
		void ended.then(() => retire(sessionId, held));
		return { via: "headless", pid: start.pid };
	}

	function retire(sessionId, held) {
		attemptHandles.delete(held.prefix);
		if (handles.get(sessionId) !== held) return;
		handles.delete(sessionId);
		forget(sessionId);
	}

	// A held engine runs until its exit record or until its process is gone: the supervisor writes the record when the
	// engine exits, which can be long before the supervisor itself ends (it still drains stderr), and a failed write
	// leaves no record at all.
	function heldRun(sessionId) {
		const held = handles.get(sessionId);
		if (!held || (!terminal(readAttemptAt(sessionId, held.attempt)) && pidAlive(held.pid))) return held ?? null;
		retire(sessionId, held);
		return null;
	}

	// null: not running. `verified` says the pid is known to be this session, so it may be killed.
	async function findRun(sessionId) {
		if (typeof sessionId !== "string" || !SID_RE.test(sessionId)) return null;
		const held = heldRun(sessionId);
		if (held) return { pid: held.pid, verified: true };
		const attempt = readAttempt(sessionId);
		if (attempt?.runtime === "tab" || LIVE_RUNTIMES.has(attempt?.runtime)) {
			if (terminal(attempt)) return null;
			const run = await identify(sessionId, attempt.start?.pid);
			if (!run || (LIVE_RUNTIMES.has(attempt.runtime) && !run.verified)) return null;
			const current = readAttempt(sessionId);
			return current?.attempt === attempt.attempt && !terminal(current) ? run : null;
		}
		const run = readJson(runFile(sessionId), null);
		if (run === null) return null;
		const identified = await identify(sessionId, run.pid);
		// A launch during the wait replaced the run file that was read above.
		const started = heldRun(sessionId);
		if (started) return { pid: started.pid, verified: true };
		if (identified) return identified;
		// The process is gone or its pid now belongs to another program.
		forget(sessionId);
		return null;
	}

	return {
		async launch(spec) {
			const checked = checkSpec(spec, isDir);
			if (checked.error) return checked;
			if (!isBelow(orgHome, checked.cwd)) return { error: "bad_cwd" };
			const prior = await priorLaunch(spec);
			if (prior) return prior;
			const sink = env.INBOX_ORG_LAUNCH_SINK || (spec.runtime === "tab" && env.INBOX_ORG_TAB_SINK);
			if (sink) {
				appendFile(sink, `${JSON.stringify(spec)}\n`);
				const prefix = newAttempt(spec.sessionId, spec.runtime);
				writeJsonIfChanged(`${prefix}.start.json`, { pid: null });
				writeJsonIfChanged(`${prefix}.exit.json`, { pid: null, code: null, signal: null, error: "launch_sink" });
				return { via: "sink" };
			}
			const plan = planOrgLaunch(spec, { env, exists, isDir });
			if (plan.error) return plan;
			if (plan.runtime === "headless") {
				if (orgLaunch?.mode !== "headless") {
					// The target shows the session's own screen; it quits by itself once its work settles and then its surface goes.
					const live = { ...planOrgLaunch(spec, { env, exists, isDir }, { interactive: true }), env: { [SETTLED_EXIT]: "1" }, closeTab };
					// orca+hc runs in hc with an Orca tab that shows it; without hc it runs in the Orca tab itself.
					for (const runtime of target === "orca+hc" ? ["hc", "orca"] : [target]) {
						const result = await startLive(live, spec.sessionId, checked.name, runtime);
						if (result.via === "hc" && target === "orca+hc") return { ...result, view: await openView(result.address, checked.name, spec.sessionId) };
						if (result.via) return result;
						if (result.error) return refuseLive(spec, result.attempt, result.reason, runtime);
						log(`org launch ${spec.sessionId} ${runtime} fallback: ${result.reason}`);
					}
				}
				return startHeadless(plan, spec.sessionId);
			}
			const prefix = newAttempt(spec.sessionId, "tab");
			const [omo, ...engineArgs] = plan.args.slice(7);
			const shim = /\.cmd$/i.test(omo);
			const engine = shim ? env.ComSpec ?? "cmd.exe" : omo;
			const args = shim ? ["/d", "/s", "/c", `"${[omo, ...engineArgs].map((arg) => `"${arg}"`).join(" ")}"`] : engineArgs;
			const result = await runAttempts([{
				via: "wt", cmd: plan.cmd, args: [...plan.args.slice(0, 7), process.execPath, SUPERVISOR, "--org-tab-supervisor", prefix, shim ? "1" : "0", engine, ...args],
			}], { spawnImpl: (cmd, args, opts) => spawnImpl(cmd, args, { ...opts, env }), setTimer, clearTimer });
			if (result.ok) return { via: "wt", pid: null };
			log(`org launch ${spec.sessionId} failed ${JSON.stringify(result.tried)}`);
			return { error: "launch_failed" };
		},
		async isRunning(sessionId) {
			return (await findRun(sessionId)) !== null;
		},
		sessionEvidence(sessionId) {
			const current = readAttempt(sessionId);
			return current ? { ...current, terminal: terminal(current),
				attempts: allAttempts(sessionId).map((attempt) => ({ ...attempt, terminal: terminal(attempt) })) } : null;
		},
		async stopProven(sessionId, { detailed = false } = {}) {
			const attempted = new Set();
			const alreadyEnded = new Set();
			for (const attempt of allAttempts(sessionId)) {
				attempted.add(attempt.attempt);
				if (terminal(attempt)) {
					alreadyEnded.add(attempt.attempt);
					continue;
				}
				const pid = LIVE_RUNTIMES.has(attempt.runtime) && !attempt.start
					? reconcileOrca(attempt.prefix, attempt.runtime).pid : attempt.start?.pid;
				const held = attemptHandles.get(attempt.prefix);
				if (held && held.pid === pid) {
					if (!pidAlive(pid)) continue;
				} else {
					// A restarted headless launcher cannot create the missing exit receipt.
					if (!(attempt.runtime === "tab" || LIVE_RUNTIMES.has(attempt.runtime)) || !(await identify(sessionId, pid))?.verified) continue;
				}
				if (terminal(readAttemptAt(sessionId, attempt.attempt))) continue;
				const stopped = await runAttempts([{ via: "taskkill", cmd: "taskkill", args: ["/pid", String(pid), "/t", "/f"] }], { spawnImpl, setTimer, clearTimer });
				if (stopped.ok) await waitForFile(root, () => terminal(readAttemptAt(sessionId, attempt.attempt)), { setTimer, clearTimer });
			}
			const missingAttemptIds = [];
			const stoppedAttemptIds = [];
			for (const attempt of allAttempts(sessionId)) {
				if (!terminal(attempt)) missingAttemptIds.push(attempt.attempt);
				else if (!alreadyEnded.has(attempt.attempt)) stoppedAttemptIds.push(attempt.attempt);
			}
			const ok = attempted.size > 0 && missingAttemptIds.length === 0;
			if (detailed || (!ok && attempted.size > 1)) return { ok, missingAttemptIds, stoppedAttemptIds };
			return ok;
		},
		async stop(sessionId) {
			const attempt = readAttempt(sessionId);
			if (LIVE_RUNTIMES.has(attempt?.runtime) && !attempt.start) {
				const outcome = reconcileOrca(attempt.prefix, attempt.runtime);
				if (!outcome.via) return !outcome.error && terminal(readAttemptAt(sessionId, attempt.attempt));
			}
			const run = await findRun(sessionId);
			if (!run?.verified) return false;
			const stopped = await runAttempts([{ via: "taskkill", cmd: "taskkill", args: ["/pid", String(run.pid), "/t", "/f"] }], { spawnImpl, setTimer, clearTimer });
			if (!stopped.ok) log(`org stop ${sessionId} failed ${JSON.stringify(stopped.tried)}`);
			return stopped.ok;
		},
	};
}
