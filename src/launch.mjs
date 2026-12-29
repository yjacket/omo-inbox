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
// Written only by the server that holds the port (#71): no launcher or other copy can change or remove it.
export const BOUND = "server-bound.json";
export const START_LOCK_MS = 10 * 60_000;
// A lock with no readable owner this young is another launcher between creating and writing it.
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
	return listeningPid(home) === lock.pid ? null : { pid: lock.pid, startedMs: lock.startedMs };
}

function listeningPid(home) {
	try {
		return JSON.parse(fs.readFileSync(path.join(home, "server.json"), "utf8").replace(/^\uFEFF/, ""))?.pid ?? null;
	} catch {
		// no server.json: nothing has listened yet
		return null;
	}
}

function readBound(home) {
	try {
		return JSON.parse(fs.readFileSync(path.join(home, BOUND), "utf8"));
	} catch {
		return null;
	}
}

/** The server that holds the port and is still reading its threads, from `<home>/server-bound.json`. */
function boundServer(home, now, isAlive) {
	const bound = readBound(home);
	if (!Number.isInteger(bound?.pid) || bound.pid <= 0 || !Number.isFinite(bound?.boundMs)) return null;
	if (now() - bound.boundMs >= START_LOCK_MS || !isAlive(bound.pid)) return null;
	return listeningPid(home) === bound.pid ? null : { pid: bound.pid, startedMs: bound.boundMs };
}

/**
 * The server that is starting now: `<home>/server-bound.json` or else `<home>/server-start.lock` names a live pid,
 * under 10 minutes old, that server.json does not name yet (it has not listened). Null when no server is starting.
 */
export function startingServer(home, { now = Date.now, isAlive = pidAlive } = {}) {
	return boundServer(home, now, isAlive) ?? holderOf(readStartLock(home), home, now, isAlive);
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

// Move a stale lock aside; one a racing launcher created in its place between our read and the move goes back.
function dropStale(home, staleText) {
	const file = path.join(home, START_LOCK);
	const aside = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.stale`;
	try {
		fs.renameSync(file, aside);
	} catch {
		return;
	}
	try {
		if (fs.readFileSync(aside, "utf8") !== staleText) fs.linkSync(aside, file);
	} catch {
		// another lock is in place again, or the fresh one could not be restored
	} finally {
		fs.rmSync(aside, { force: true });
	}
}

/**
 * Take the start lock for `pid`, or return the server that is already starting. A lock whose pid is gone,
 * that is older than 10 minutes, or whose server already listens is stale and taken over. A stale lock that
 * cannot be moved aside after three tries does not hold the start back (null, as if taken). The lock only keeps
 * launchers from starting copies that would leave at once: the port decides which server runs (src/server.mjs).
 */
export function claimStart(home, { pid = process.pid, now = Date.now, isAlive = pidAlive, trustBound = true } = {}) {
	const file = path.join(home, START_LOCK);
	fs.mkdirSync(home, { recursive: true });
	// a server that already holds the port is starting, whatever happened to the lock
	const bound = trustBound ? boundServer(home, now, isAlive) : null;
	if (bound) return bound;
	for (let attempt = 0; attempt < 3; attempt++) {
		if (createLock(file, JSON.stringify({ pid, startedMs: now() }))) return null;
		const seen = readStartLock(home);
		const holder = holderOf(seen, home, now, isAlive);
		if (holder) return holder;
		if (seen) dropStale(home, seen.text);
	}
	return trustBound ? startingServer(home, { now, isAlive }) : holderOf(readStartLock(home), home, now, isAlive);
}

/**
 * The server that bound `port` records it in server-bound.json before it reads a thread. Only the port's holder writes
 * this file, so it names that server whatever launchers do to the start lock (#71).
 */
export function markBound(home, port, { pid = process.pid, now = Date.now } = {}) {
	fs.mkdirSync(home, { recursive: true });
	replaceLock(path.join(home, BOUND), JSON.stringify({ pid, port, boundMs: now() }));
}

/**
 * The server that bound the port also names itself in the start lock while it reads its threads, whoever held it, so the
 * lock no longer counts once that server listens. Launchers may still remove it; server-bound.json is the record.
 */
export function holdStart(home, { pid = process.pid, now = Date.now } = {}) {
	fs.mkdirSync(home, { recursive: true });
	replaceLock(path.join(home, START_LOCK), JSON.stringify({ pid, startedMs: now() }));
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

// One argument of a Windows command line as CommandLineToArgvW reads it back: backslashes are literal except before a
// quote, so the ones before a quote (and before the closing quote) are doubled and the quote itself is escaped.
function quoteArg(arg) {
	if (!/[\s"]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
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
export async function launchServer({ env: given = process.env, script = path.join(homeDir(given), "app", "src", "server.mjs"), execPath = process.execPath, platform = process.platform, spawnImpl = spawn, home = homeDir(given), now = Date.now, isAlive = pidAlive } = {}) {
	// server-bound.json counts only while its port is held: a pid can outlive its server and be reused (#71 review)
	const bound = boundServer(home, now, isAlive) ? readBound(home) : null;
	const trustBound = bound ? await portAccepts(bound.port) : true;
	let holder = null;
	try {
		holder = claimStart(home, { now, isAlive, trustBound });
	} catch (error) {
		// an unwritable lock must not stop the launch
		logLaunchError(error, home);
	}
	if (holder) return { via: "starting", pid: holder.pid };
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
	// a started server that cannot bind the port removes the lock this launcher took for it (releaseStart)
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
