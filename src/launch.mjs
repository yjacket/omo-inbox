import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { withoutLiveSessionEnv } from "./org-launch.mjs";
import { homeDir } from "./paths.mjs";

// The server keeps every thread event in memory: ~1 KB of heap per event (125 MB at 121k events, #66). Its fatal-error
// report (src/server.mjs armDeathLog) leaves out the environment and network interfaces; on Node 24 only these flags do
// that, the runtime process.report properties do not reach a fatal-error report.
export const SERVER_NODE_ARGS = ["--max-semi-space-size=1", "--max-old-space-size=1024", "--report-exclude-env", "--report-exclude-network"];

export const START_LOCK = "server-start.lock";
export const START_LOCK_MS = 10 * 60_000;
// A lock with no readable owner this young is being written; a takeover guard this young is replacing a stale lock.
const START_LOCK_WRITE_MS = 10_000;
const PORT_PROBE_MS = 1000;
const RENAME_TRIES = 6;

/**
 * Whether something listens on `host:port`. The OS accepts the connection even while a server's event loop is busy,
 * so a slow server counts; a refusal or no answer within `timeoutMs` (Windows takes about 2 s to refuse) does not.
 */
export function portAccepts(port, { host = "127.0.0.1", timeoutMs = PORT_PROBE_MS } = {}) {
	return new Promise((resolve) => {
		const socket = net.connect({ host, port });
		const done = (open) => {
			socket.destroy();
			resolve(open);
		};
		socket.setTimeout(timeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

export function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function readStartLock(home) {
	const file = path.join(home, START_LOCK);
	try {
		return { text: fs.readFileSync(file, "utf8"), mtimeMs: fs.statSync(file).mtimeMs };
	} catch {
		return null;
	}
}

function holderOf(seen, home, now, isAlive) {
	if (!seen) return null;
	let lock = null;
	try {
		lock = JSON.parse(seen.text);
	} catch {
		// judged by age below
	}
	if (!Number.isInteger(lock?.pid) || lock.pid <= 0 || !Number.isFinite(lock?.startedMs)) {
		return now() - seen.mtimeMs < START_LOCK_WRITE_MS ? { pid: null, startedMs: seen.mtimeMs } : null;
	}
	if (now() - lock.startedMs >= START_LOCK_MS || !isAlive(lock.pid)) return null;
	let listening = null;
	try {
		listening = JSON.parse(fs.readFileSync(path.join(home, "server.json"), "utf8").replace(/^\uFEFF/, ""));
	} catch {
		// no server.json: nothing has listened yet
	}
	return listening?.pid === lock.pid ? null : { pid: lock.pid, startedMs: lock.startedMs };
}

/**
 * The server that is starting now: `<home>/server-start.lock` names a live pid, is under 10 minutes old, and
 * server.json does not name that pid yet (it has not listened). Null when no server is starting.
 */
export function startingServer(home, { now = Date.now, isAlive = pidAlive } = {}) {
	return holderOf(readStartLock(home), home, now, isAlive);
}

// A lock's text goes to a temporary file first, so a reader never sees a lock half written (#69 review).
function staged(file, text) {
	const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, text);
	return tmp;
}

/** Create `file` holding `text` in one step (a hard link), or false when it exists. */
function createLock(file, text) {
	const tmp = staged(file, text);
	try {
		fs.linkSync(tmp, file);
		return true;
	} catch (error) {
		if (error.code === "EEXIST") return false;
		// a file system without hard links: create it in place
		try {
			fs.writeFileSync(file, text, { flag: "wx" });
			return true;
		} catch (inPlace) {
			if (inPlace.code === "EEXIST") return false;
			throw inPlace;
		}
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

/** Replace `file` with `text` in one step (a rename over it): a reader sees the old text or the new one. */
function replaceLock(file, text) {
	const tmp = staged(file, text);
	try {
		for (let attempt = 1; ; attempt++) {
			try {
				fs.renameSync(tmp, file);
				return;
			} catch (error) {
				// Windows refuses a rename while a reader holds the file open for a moment
				if (attempt >= RENAME_TRIES || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
			}
		}
	} finally {
		fs.rmSync(tmp, { force: true });
	}
}

// Guards of stale locks replaced long ago decide nothing any more.
function pruneGuards(home, now) {
	let names = [];
	try {
		names = fs.readdirSync(home);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(`${START_LOCK}.`) || !name.endsWith(".take")) continue;
		try {
			if (now() - fs.statSync(path.join(home, name)).mtimeMs >= START_LOCK_MS) fs.rmSync(path.join(home, name), { force: true });
		} catch {
			// removed by another claimer
		}
	}
}

/**
 * Replace the stale lock `seen` with `text`, at most once per stale lock: only the claimer that creates its guard
 * `<home>/server-start.lock.<hash of the stale lock>.<k>.take` first replaces it. Another claimer's guard under 10 s
 * old means it is replacing the lock now ("busy" while the stale lock is still there); an older one died before it
 * did, and guard k + 1 decides. False when the lock is no longer the stale one.
 */
function takeOver(home, seen, text, now) {
	const file = path.join(home, START_LOCK);
	let named = false;
	try {
		named = Number.isInteger(JSON.parse(seen.text)?.pid);
	} catch {
		// an unreadable lock is told apart by its time
	}
	const id = crypto.createHash("sha256").update(seen.text).update(named ? "" : String(seen.mtimeMs)).digest("hex").slice(0, 16);
	for (let k = 0; k < 8; k++) {
		const guard = `${file}.${id}.${k}.take`;
		try {
			fs.writeFileSync(guard, String(process.pid), { flag: "wx" });
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
			let mtimeMs = 0;
			try {
				mtimeMs = fs.statSync(guard).mtimeMs;
			} catch {
				// pruned: as good as dead
			}
			if (now() - mtimeMs >= START_LOCK_WRITE_MS) continue;
			return readStartLock(home)?.text === seen.text ? "busy" : false;
		}
		if (readStartLock(home)?.text !== seen.text) return false;
		replaceLock(file, text);
		pruneGuards(home, now);
		return true;
	}
	return false;
}

/**
 * Take the start lock for `pid`, or return the server that is already starting. A lock whose pid is gone, that is
 * older than 10 minutes, or whose server already listens is stale and taken over, by one claimer only (takeOver).
 * A server passes `adopt`: its own pid and its launcher's. A live lock that names one of them is its own and is
 * rewritten to `pid`, keeping its start time; a launcher passes none, so a lock its own earlier launch holds still
 * holds it back. Every write replaces the whole lock in one step. A stale lock still there after three tries does not
 * hold the start back (null, as if taken).
 */
export function claimStart(home, { pid = process.pid, now = Date.now, isAlive = pidAlive, adopt = [] } = {}) {
	const file = path.join(home, START_LOCK);
	fs.mkdirSync(home, { recursive: true });
	const own = JSON.stringify({ pid, startedMs: now() });
	for (let attempt = 0; attempt < 3; attempt++) {
		if (createLock(file, own)) return null;
		const seen = readStartLock(home);
		if (!seen) continue;
		const holder = holderOf(seen, home, now, isAlive);
		if (holder && !adopt.includes(holder.pid)) return holder;
		if (holder) {
			if (holder.pid !== pid) replaceLock(file, JSON.stringify({ pid, startedMs: holder.startedMs }));
			return null;
		}
		const taken = takeOver(home, seen, own, now);
		if (taken === true) return null;
		if (taken === "busy") return { pid: null, startedMs: now() };
	}
	return startingServer(home, { now, isAlive });
}

// The launcher holds the lock under its own pid until the server's pid is known.
function handOver(home, from, to) {
	const file = path.join(home, START_LOCK);
	try {
		const lock = JSON.parse(fs.readFileSync(file, "utf8"));
		if (lock?.pid !== from) return;
		if (Number.isInteger(to) && to > 0) replaceLock(file, JSON.stringify({ pid: to, startedMs: lock.startedMs }));
		else fs.rmSync(file, { force: true });
	} catch {
		// a lock that is gone or unreadable is judged by its readers
	}
}

/** Remove the start lock when it names one of `pids` (a server leaving before it listens, or its launcher). */
export function releaseStart(home, pids) {
	for (const pid of pids) handOver(home, pid, null);
}

const WMI_TIMEOUT_MS = 30_000;

export const WMI_CREATE_SCRIPT =
	"$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; " +
	"$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=$env:INBOX_LAUNCH_CMD; CurrentDirectory=$env:INBOX_LAUNCH_CWD; ProcessStartupInformation=$si}; " +
	"'{0} {1}' -f $r.ReturnValue, $r.ProcessId";

// A detached child's 'error' (e.g. ENOENT) has no other listener, so it is swallowed here to keep
// the launch contract promise-shaped. Leave a breadcrumb so the failure is not invisible.
function logLaunchError(error, home) {
	try {
		const logs = path.join(home, "logs");
		fs.mkdirSync(logs, { recursive: true });
		fs.appendFileSync(path.join(logs, "launch.log"), `${new Date().toISOString()} ${error?.stack ?? error?.message ?? String(error)}\n`);
	} catch {
		// logging is best effort: it must never break the launch path
	}
}

function quoteArg(arg) {
	return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

function isNodeExe(execPath) {
	return /^node(\.exe)?$/i.test(path.basename(execPath));
}

function findNode(env, platform) {
	const pathValue = env.PATH ?? env.Path ?? "";
	for (const dir of pathValue.split(platform === "win32" ? ";" : ":")) {
		const candidate = path.join(dir, platform === "win32" ? "node.exe" : "node");
		if (dir && fs.existsSync(candidate)) return candidate;
	}
	throw new Error("Node executable not found on PATH for the omo-inbox server");
}

/**
 * Launch the server unless one is already starting: then `{ via: "starting", pid }` and nothing is launched.
 * Several sessions find the server down at once while it loads its threads; only the first one starts it.
 */
export function launchServer({ env: given = process.env, script = path.join(homeDir(given), "app", "src", "server.mjs"), execPath = process.execPath, platform = process.platform, spawnImpl = spawn, home = homeDir(given), now = Date.now, isAlive = pidAlive } = {}) {
	let holder = null;
	try {
		holder = claimStart(home, { now, isAlive });
	} catch (error) {
		// an unwritable lock must not stop the launch
		logLaunchError(error, home);
	}
	if (holder) return Promise.resolve({ via: "starting", pid: holder.pid });
	return launchUnlocked({ given, script, execPath, platform, spawnImpl, home }).then(
		(result) => {
			handOver(home, process.pid, result.pid);
			return result;
		},
		(error) => {
			handOver(home, process.pid, null);
			throw error;
		},
	);
}

function launchUnlocked({ given, script, execPath, platform, spawnImpl, home }) {
	// A server started from inside a live organization session must not inherit that session's own variables.
	const env = withoutLiveSessionEnv(given);
	// the server takes this launcher's start lock over as its own (claimStart's adopt)
	const args = [...SERVER_NODE_ARGS, script, "--launched-by", String(process.pid)];
	const resolveNode = () => (isNodeExe(execPath) ? execPath : findNode(env, platform));
	const spawnChild = (node, wmiError) => {
		const child = spawnImpl(node, args, { detached: true, stdio: "ignore", windowsHide: true, cwd: home, env });
		child.on?.("error", (error) => logLaunchError(error, home));
		child.unref?.();
		return { via: "spawn", pid: child.pid, ...(wmiError ? { wmiError } : {}) };
	};
	const sandboxed = Object.keys(env).some((key) => {
		const upper = key.toUpperCase();
		return upper.startsWith("OMO_INBOX_") || upper.startsWith("INBOX_");
	});
	if (platform !== "win32" || sandboxed) return Promise.resolve().then(() => spawnChild(resolveNode()));
	return new Promise((resolve, reject) => {
		let node;
		try {
			node = resolveNode();
		} catch (error) {
			reject(error);
			return;
		}
		let settled = false;
		let out = "";
		let timer;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(value);
		};
		let ps;
		try {
			ps = spawnImpl("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WMI_CREATE_SCRIPT], {
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
				env: { ...env, INBOX_LAUNCH_CMD: [node, ...args].map(quoteArg).join(" "), INBOX_LAUNCH_CWD: home },
			});
		} catch (error) {
			finish(spawnChild(node, `spawn: ${error.message}`));
			return;
		}
		timer = setTimeout(() => {
			ps.kill?.();
			finish(spawnChild(node, "wmi: timed out"));
		}, WMI_TIMEOUT_MS);
		timer.unref?.();
		ps.stdout?.on("data", (chunk) => {
			out += chunk;
		});
		ps.on("error", (error) => finish(spawnChild(node, `spawn: ${error.message}`)));
		ps.on("close", (code) => {
			const [returnValue, pid] = out.trim().split(/\s+/).map(Number);
			if (code === 0 && returnValue === 0 && pid > 0) finish({ via: "wmi", pid });
			else finish(spawnChild(node, `wmi: exit ${code}, output "${out.trim()}"`));
		});
	});
}
