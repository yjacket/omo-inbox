import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { BOUND, SERVER_NODE_ARGS, START_LOCK, launchServer, pidAlive, portAccepts, startingServer } from "./launch.mjs";
import { agentDir, layout, readConfig } from "./paths.mjs";
import { SERVE_PROXY, guard, parseServe, serveOff, serveOn, status } from "./tailscale.mjs";

export const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
export const RUN_VALUE = "omo-inbox";
export const RELOAD_HINT = "열린 omo 세션에서 /reload 하면 확장이 반영됩니다.";
export function runValueName(env = process.env) {
	return env.INBOX_RUN_VALUE || RUN_VALUE;
}

const APP_ENTRIES = ["bin", "src", "web", "extension", "skill", "rules", "org-skills", "package.json"];
const EXT_ENTRY = "omo-inbox.ts";
const EXT_DIR_NAME = "omo-inbox";
const EXT_INDEX = "index.ts";
// A server shutting down keeps its port until the work it started has settled (src/server.mjs close()).
const STOP_TIMEOUT_MS = 30_000;
// The server reads every thread event file before it listens; with ~100k files that takes a minute.
const SERVER_TIMEOUT_MS = 180_000;
const POLL_MS = 100;
// One health check or shutdown request: a busy server can hold a request for minutes (undici waits 300 s for headers).
const PROBE_MS = 2_000;

// ---- injectable defaults (never touched by tests, which pass fakes) -------------------------------

export function defaultReg(args) {
	const result = spawnSync("reg.exe", args, { windowsHide: true, encoding: "utf8", timeout: 15_000 });
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function defaultTailscale(args) {
	const result = spawnSync("tailscale", args, { windowsHide: true, encoding: "utf8", timeout: 15_000 });
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function defaultIsAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return true;
	return pidAlive(pid);
}

function resolve(opts) {
	const env = opts.env ?? process.env;
	return {
		env,
		repoRoot: opts.repoRoot ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
		userHome: opts.userHome ?? env.INBOX_USER_HOME ?? os.homedir(),
		execPath: opts.execPath ?? process.execPath,
		fetchImpl: opts.fetch ?? globalThis.fetch,
		now: opts.now ?? Date.now,
		sleep: opts.sleep ?? defaultSleep,
		isAlive: opts.isAlive ?? defaultIsAlive,
		portOpen: opts.portAccepts ?? ((port) => portAccepts(port)),
		probeMs: opts.probeMs ?? PROBE_MS,
		runners: {
			reg: opts.runners?.reg ?? defaultReg,
			tailscale: opts.runners?.tailscale ?? defaultTailscale,
			spawn: opts.runners?.spawn ?? spawn,
			git: opts.runners?.git ?? ((args, options) => spawnSync("git", args, { ...options, windowsHide: true, encoding: "utf8" })),
		},
	};
}

// ---- small fs helpers ----------------------------------------------------------------------------

function readText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Canonical form of a path for identity comparison: resolve symlinks/junctions when the path exists
 * (falling back to the plain resolve otherwise), and fold case on win32 where NTFS is
 * case-insensitive. A raw string compare misses `c:/users/.../app` and a junction into <home>/app.
 */
function canonicalPath(target) {
	let resolved;
	try {
		resolved = fs.realpathSync.native(target);
	} catch {
		resolved = path.resolve(target);
	}
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSamePath(a, b) {
	return canonicalPath(a) === canonicalPath(b);
}

export function writeIfChanged(file, text) {
	const current = readText(file);
	if (current === text) return "unchanged";
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	return "written";
}

export function readJsonSafe(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		return undefined;
	}
}

/** The desk home install reads to detect an active desk and takeover/handback act on (C1/C2). */
export function deskHomeDir(env = process.env, userHome = env.INBOX_USER_HOME || os.homedir()) {
	return env.INBOX_DESK_HOME || path.join(userHome, ".omo-desk");
}

/** An active desk: its bin exists and it is not disabled. Anything else leaves the field to inbox. */
export function deskActive(env = process.env, userHome = env.INBOX_USER_HOME || os.homedir()) {
	const home = deskHomeDir(env, userHome);
	return fs.existsSync(path.join(home, "app", "bin", "desk.mjs")) && !fs.existsSync(path.join(home, "disabled"));
}

/** C2: primary only when no active desk owns the machine; trial otherwise. */
export function installMode(env = process.env, userHome = env.INBOX_USER_HOME || os.homedir()) {
	return deskActive(env, userHome) ? "trial" : "primary";
}

/** The developer-install copy of the multi-file extension: <agent>/extensions/omo-inbox/. */
export function devExtensionDir(env = process.env) {
	return path.join(agentDir(env), "extensions", EXT_DIR_NAME);
}

/** The wave-1 single-file developer copy that the directory layout replaced. */
export function legacyExtensionFile(env = process.env) {
	return path.join(agentDir(env), "extensions", EXT_ENTRY);
}

export function filesEqual(a, b) {
	try {
		return fs.readFileSync(a).equals(fs.readFileSync(b));
	} catch {
		return false;
	}
}

function dirSnapshot(root) {
	if (!fs.existsSync(root)) return null;
	const files = {};
	const walk = (dir, rel) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			const key = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, key);
			else files[key] = fs.readFileSync(full);
		}
	};
	walk(root, "");
	return files;
}

export function sameDir(a, b) {
	const left = dirSnapshot(a);
	const right = dirSnapshot(b);
	if (left === null || right === null) return left === right;
	const keys = Object.keys(left).sort();
	if (keys.length !== Object.keys(right).length) return false;
	return keys.every((key) => key in right && Buffer.compare(left[key], right[key]) === 0);
}

export function syncDir(src, dst) {
	if (sameDir(src, dst)) return "unchanged";
	if (!fs.existsSync(src)) return "skipped";
	fs.rmSync(dst, { recursive: true, force: true });
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.cpSync(src, dst, { recursive: true });
	return "written";
}

export function removePath(file) {
	if (!fs.existsSync(file)) return "absent";
	fs.rmSync(file, { recursive: true, force: true });
	return "removed";
}

/**
 * The installed extension dir is byte-equal to the app copy when the entry file matches index.ts
 * and the inbox/ directory matches; sameDir on the whole dir would compare different file names.
 */
export function extensionDirMatches(srcDir, dstDir) {
	return filesEqual(path.join(srcDir, EXT_ENTRY), path.join(dstDir, EXT_INDEX)) &&
		sameDir(path.join(srcDir, "inbox"), path.join(dstDir, "inbox"));
}

/** index.ts keeps the entry's `./inbox/core.ts` import valid inside the copied directory. */
export function writeExtensionDir(srcDir, dstDir) {
	removePath(dstDir);
	fs.mkdirSync(dstDir, { recursive: true });
	fs.copyFileSync(path.join(srcDir, EXT_ENTRY), path.join(dstDir, EXT_INDEX));
	if (fs.existsSync(path.join(srcDir, "inbox"))) {
		fs.cpSync(path.join(srcDir, "inbox"), path.join(dstDir, "inbox"), { recursive: true });
	}
	return "written";
}

// ---- registry / launcher / config values ---------------------------------------------------------

export function runCommandValue(paths) {
	return `wscript.exe "${paths.launcher}"`;
}

export function launcherContent({ nodeExe, serverPath }) {
	return [
		'Set sh = CreateObject("WScript.Shell")',
		`sh.Run """${nodeExe}"" ${SERVER_NODE_ARGS.join(" ")} ""${serverPath}""", 0, False`,
		"",
	].join("\r\n");
}

export function readRunValue(regRunner, valueName = RUN_VALUE) {
	let result;
	try {
		result = regRunner(["query", RUN_KEY, "/v", valueName]);
	} catch {
		return undefined;
	}
	if (!result || result.status !== 0) return undefined;
	const line = String(result.stdout ?? "")
		.split(/\r?\n/)
		.find((candidate) => candidate.includes(valueName) && candidate.includes("REG_"));
	if (!line) return undefined;
	return line.replace(/^\s*\S+\s+REG_\w+\s+/, "").trim();
}

function updateConfig(env, patch) {
	const file = layout(env).config;
	const merged = { ...readConfig(env), ...patch };
	const text = `${JSON.stringify(merged, null, 2)}\n`;
	const current = readJsonSafe(file);
	if (current && isDeepStrictEqual(current, merged)) return "unchanged";
	return writeIfChanged(file, text);
}

// ---- health polling ------------------------------------------------------------------------------

// Only an answer that names omo-inbox is this server's health: another program can answer 200 on the port too (#73).
async function namesInbox(response) {
	const body = await Promise.resolve()
		.then(() => response.json())
		.catch(() => null);
	return body?.name === "omo-inbox";
}

async function healthOk(fetchImpl, port, probeMs = PROBE_MS) {
	try {
		const response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(probeMs) });
		return Boolean(response?.ok) && (await namesInbox(response));
	} catch {
		return false;
	}
}

/**
 * Wait until `check(msLeft)` is true: no check starts at or after the deadline (`deadline`, or `timeoutMs` from now), and
 * a check that ends after it does not count (#71 review). `msLeft` bounds the requests a check makes.
 */
async function waitUntil(check, { timeoutMs, now, sleep, deadline = now() + timeoutMs }) {
	for (;;) {
		const left = deadline - now();
		if (left <= 0) return false;
		if (await check(left)) return now() <= deadline;
		await sleep(POLL_MS);
	}
}

/**
 * What holds the configured port, from one health request bounded by `ms`: "inbox" (health answers), "busy" (an
 * omo-inbox 503 while it starts or shuts down, or no answer while the port accepts a connection), "foreign" (any other
 * HTTP answer), or "free" (nothing accepts a connection).
 */
async function probeServer(fetchImpl, portOpen, port, ms) {
	let response;
	try {
		response = await fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(Math.max(1, ms)) });
	} catch {
		return (await portOpen(port)) ? "busy" : "free";
	}
	if (response?.ok) return (await namesInbox(response)) ? "inbox" : "foreign";
	if (response?.status === 503) {
		const body = await Promise.resolve()
			.then(() => response.json())
			.catch(() => null);
		if (body?.error === "starting" || body?.error === "closing") return "busy";
	}
	return "foreign";
}

/** Ask the server on `port` to shut down and wait, up to 30 s in all, until nothing holds the port. */
async function stopServer({ fetchImpl, portOpen, port, now, sleep, probeMs }) {
	// one deadline for the request and the wait after it
	const deadline = now() + STOP_TIMEOUT_MS;
	try {
		await fetchImpl(`http://127.0.0.1:${port}/api/shutdown`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-inbox": "1" },
			body: "{}",
			signal: AbortSignal.timeout(Math.min(probeMs, STOP_TIMEOUT_MS)),
		});
	} catch {
		// the wait below is the source of truth
	}
	const check = async (left) => (await probeServer(fetchImpl, portOpen, port, Math.min(probeMs, left))) === "free";
	return waitUntil(check, { deadline, now, sleep });
}

function fileSize(file) {
	try {
		return fs.statSync(file).size;
	} catch {
		return 0;
	}
}

/** The last line the server appended to server.log since `offset`, without its timestamp. */
function lastLogLine(file, offset) {
	try {
		const text = fs.readFileSync(file).subarray(offset).toString("utf8");
		const line = text.split(/\r?\n/).filter((entry) => entry.trim()).at(-1);
		return line ? line.replace(/^\S+Z /, "") : null;
	} catch {
		return null;
	}
}

/**
 * Start the server and wait for health while the started process lives: `started:<pid>`, `exited (<why>)`
 * when the server setup started died first (the reason is its last new server.log line), or `health timeout ...`
 * at the limit. A server another launcher is starting is followed through the start lock instead.
 */
async function startServer({ env, l, port, fetchImpl, now, sleep, isAlive, runners, execPath }) {
	const logFile = path.join(l.logs, "server.log");
	const offset = fileSize(logFile);
	const launch = () => launchServer({ env, spawnImpl: runners.spawn, execPath, now, isAlive });
	// A server another launcher is already starting is waited for like our own.
	let launched = await launch();
	let exited = false;
	const settled = await waitUntil(async () => {
		if (launched.via === "starting") {
			// the other launcher hands the lock to its server once that pid is known
			const current = startingServer(l.home, { now, isAlive });
			if (current?.pid != null) launched = { via: "starting", pid: current.pid };
		}
		if (await healthOk(fetchImpl, port)) return true;
		// a lock with no readable owner yet names no pid to watch: read it again below
		if (!(launched.via === "starting" && launched.pid == null) && isAlive(launched.pid)) return false;
		// one more look: it may have exited because another omo-inbox already answers on the port
		if (await healthOk(fetchImpl, port)) return true;
		if (launched.via === "starting") {
			// That pid may be the other launcher, which handed the lock to its server and quit: follow the lock,
			// or start the server here when nothing is starting any more.
			const next = startingServer(l.home, { now, isAlive });
			launched = next ? { via: "starting", pid: next.pid } : await launch();
			return false;
		}
		exited = true;
		return true;
	}, { timeoutMs: SERVER_TIMEOUT_MS, now, sleep });
	if (settled && !exited) {
		// a followed server may have listened before its launcher handed the lock over: server.json names it
		const listening = launched.via === "starting" ? readJsonSafe(l.serverJson)?.pid : null;
		return { ok: true, text: `started:${Number.isInteger(listening) ? listening : launched.pid}` };
	}
	if (exited) return { ok: false, text: `exited (${lastLogLine(logFile, offset) ?? "no server.log line"})` };
	return { ok: false, text: `health timeout after ${SERVER_TIMEOUT_MS / 1000} s (pid ${launched.pid} still starting)` };
}

// ---- install -------------------------------------------------------------------------------------

export async function install(opts = {}) {
	const resolved = resolve(opts);
	const { env, userHome, execPath, fetchImpl, now, sleep, isAlive, portOpen, probeMs, runners } = resolved;
	const repoRoot = opts.repoRoot ?? resolved.repoRoot;
	const l = layout(env);
	if (opts.fromPackage) {
		const lock = path.join(l.home, "setup.lock");
		fs.mkdirSync(l.home, { recursive: true });
		let acquired = false;
		try {
			try {
				const fd = fs.openSync(lock, "wx");
				fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedMs: now() }));
				fs.closeSync(fd);
				acquired = true;
			} catch (error) {
				if (error.code !== "EEXIST") throw error;
				const holder = readJsonSafe(lock);
				let alive = false;
				if (Number.isInteger(holder?.pid) && holder.pid > 0) {
					try { process.kill(holder.pid, 0); alive = true; } catch {}
				}
				if (alive && Number.isFinite(holder?.startedMs) && now() - holder.startedMs < 10 * 60_000) {
					return { ok: true, lines: ["setup: locked"] };
				}
				fs.rmSync(lock, { force: true });
				const fd = fs.openSync(lock, "wx");
				fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedMs: now() }));
				fs.closeSync(fd);
				acquired = true;
			}
			const sourceFile = path.join(l.app, "source.json");
			const previous = readJsonSafe(sourceFile);
			if (previous?.channel === "checkout") return { ok: true, lines: ["setup: checkout install kept"] };
			const git = runners.git(["rev-parse", "HEAD"], { cwd: repoRoot });
			const sha = git.status === 0 ? String(git.stdout).trim() || null : null;
			if (previous?.channel === "package" && previous.sha === sha && isSamePath(previous.source, repoRoot) &&
				fs.existsSync(path.join(l.app, "src", "server.mjs"))) return { ok: true, lines: ["app: current"] };
			fs.rmSync(path.join(l.home, "disabled"), { force: true });
			const result = await install({ ...opts, fromPackage: false, repoRoot, packageInner: true });
			const state = result.ok
				? { sha, doneMs: now() }
				: { sha, failedMs: now(), error: result.lines.join("; ") };
			writeIfChanged(path.join(l.home, "setup-state.json"), `${JSON.stringify(state, null, 2)}\n`);
			fs.mkdirSync(l.app, { recursive: true });
			const metadata = {
				channel: "package",
				source: repoRoot,
				sha,
				version: readJsonSafe(path.join(repoRoot, "package.json"))?.version ?? null,
				installedMs: now(),
			};
			// A restored previous app keeps its own source.json, and a setup that stopped before it copied the app leaves it
			// untouched, so the next tick still sees the new sha as not installed (#71 review).
			if (!result.restored && !result.appUnchanged) writeIfChanged(sourceFile, `${JSON.stringify(metadata, null, 2)}\n`);
			fs.rmSync(path.join(l.home, "disabled"), { force: true });
			fs.mkdirSync(l.logs, { recursive: true });
			fs.appendFileSync(path.join(l.logs, "install.log"), `${now()} ${result.ok ? "done" : "failed"} ${sha ?? ""}\n`);
			return result;
		} finally {
			if (acquired) fs.rmSync(lock, { force: true });
		}
	}
	const lines = [];
	let ok = true;
	const fail = (reason) => {
		ok = false;
		return `failed:${reason}`;
	};
	const mode = installMode(env, userHome);

	// 1. app - refuse a non-repo source before anything is stopped or deleted, so a refused install
	// leaves a running server alone instead of shutting it down and exiting 1.
	if (!fs.existsSync(path.join(repoRoot, "src", "server.mjs")) || isSamePath(repoRoot, l.app)) {
		lines.push(`app: ${fail(`not a repo checkout ${repoRoot}`)}`);
		return { ok, lines };
	}

	// 0. stop - a running server must not serve a half-copied app. A busy server, or one still reading its threads, holds
	// the port without answering health in time (#71): it is waited for and stopped like any other, never left serving the
	// old app beside a copy started below. Stopped means the port is free as well. A port another program holds is left
	// alone; the server started below then names it.
	const port = readConfig(env).port;
	let found = "busy";
	const answered = async (left) => {
		found = await probeServer(fetchImpl, portOpen, port, Math.min(probeMs, left));
		return found !== "busy";
	};
	if (!(await waitUntil(answered, { timeoutMs: SERVER_TIMEOUT_MS, now, sleep }))) {
		lines.push(`stop: ${fail(`port ${port} is held but does not answer`)}`);
		return { ok, lines, appUnchanged: true };
	}
	if (found === "inbox") {
		const down = await stopServer({ fetchImpl, portOpen, port, now, sleep, probeMs });
		lines.push(`stop: ${down ? "stopped" : fail("server did not stop")}`);
		// a live server still holds <home>/app open - copying over it only produces EPERM noise.
		if (!down) return { ok, lines, appUnchanged: true };
	} else {
		lines.push("stop: skipped");
	}

	// 1. app - replace the copy wholesale (the source was validated up front). The old copy waits in
	// app.prev until the new server answers, so a server that dies on the new app can fall back to it.
	const prevApp = `${l.app}.prev`;
	fs.rmSync(prevApp, { recursive: true, force: true });
	let hasPrev = false;
	if (fs.existsSync(path.join(l.app, "src", "server.mjs"))) {
		try {
			fs.renameSync(l.app, prevApp);
			hasPrev = true;
		} catch {
			// a locked file inside keeps the old copy in place; it is deleted below as before
		}
	}
	fs.rmSync(l.app, { recursive: true, force: true });
	fs.mkdirSync(l.app, { recursive: true });
	for (const entry of APP_ENTRIES) {
		const src = path.join(repoRoot, entry);
		if (fs.existsSync(src)) fs.cpSync(src, path.join(l.app, entry), { recursive: true });
	}
	const missing = APP_ENTRIES.filter((entry) => !fs.existsSync(path.join(l.app, entry)));
	lines.push(missing.length === 0 ? "app: written" : `app: ${fail(`missing ${missing[0]}`)}`);

	// 1b. mode (C2) - trial leaves the skill and rule to desk, so desk keeps its own copies.
	lines.push(`mode: ${mode}`);

	// 2. launcher
	const launcher = launcherContent({ nodeExe: execPath, serverPath: path.join(l.app, "src", "server.mjs") });
	lines.push(`launcher: ${writeIfChanged(l.launcher, launcher)}`);

	// 3. autostart
	if (opts.noAutostart) {
		lines.push("autostart: skipped");
	} else {
		const wanted = runCommandValue(l);
		if (readRunValue(runners.reg, runValueName(env)) === wanted) {
			lines.push("autostart: unchanged");
		} else {
			const result = runners.reg(["add", RUN_KEY, "/v", runValueName(env), "/t", "REG_SZ", "/d", wanted, "/f"]);
			lines.push(`autostart: ${result.status === 0 ? "written" : fail(String(result.stderr ?? "").trim())}`);
		}
	}

	// 4. extension - a package install loads the app copy, so it keeps no developer copy at all.
	const extSrcDir = path.join(l.app, "extension");
	const extDir = devExtensionDir(env);
	if (opts.packageInner) {
		const dir = removePath(extDir);
		const legacy = removePath(legacyExtensionFile(env));
		lines.push(`extension: legacy ${dir === "removed" || legacy === "removed" ? "removed" : "absent"}`);
	} else if (!fs.existsSync(path.join(extSrcDir, EXT_ENTRY))) lines.push("extension: skipped");
	else if (extensionDirMatches(extSrcDir, extDir) && !fs.existsSync(legacyExtensionFile(env))) {
		lines.push("extension: unchanged");
	} else {
		removePath(legacyExtensionFile(env));
		fs.mkdirSync(path.dirname(extDir), { recursive: true });
		writeExtensionDir(extSrcDir, extDir);
		lines.push("extension: written");
	}

	// 5. skill - replace both skill homes with the app copy; trial writes neither (C2).
	const skillSrc = path.join(l.app, "skill");
	if (mode === "trial") lines.push("skill: skipped (trial)");
	else if (!fs.existsSync(skillSrc)) lines.push("skill: skipped");
	else {
		const statuses = [
			syncDir(skillSrc, path.join(userHome, ".agents", "skills", "visual-board")),
			syncDir(skillSrc, path.join(userHome, ".claude", "skills", "visual-board")),
		];
		lines.push(`skill: ${statuses.includes("written") ? "written" : "unchanged"}`);
	}

	// 6. rule
	const ruleSrc = path.join(l.app, "rules", "visual-board.md");
	const ruleDst = path.join(userHome, ".claude", "rules", "visual-board.md");
	if (mode === "trial") lines.push("rule: skipped (trial)");
	else if (!fs.existsSync(ruleSrc)) lines.push("rule: skipped");
	else {
		fs.mkdirSync(path.dirname(ruleDst), { recursive: true });
		lines.push(`rule: ${writeIfChanged(ruleDst, fs.readFileSync(ruleSrc, "utf8"))}`);
	}

	// 7. config from tailscale status (plus the mode C2 chose above)
	const ts = env.INBOX_NO_TAILSCALE === "1" ? { publicBase: null, pcTailnetIps: [], owner: null, dns: null } : status(runners.tailscale);
	lines.push(`config: ${updateConfig(env, { mode, publicBase: ts.publicBase, pcTailnetIps: ts.pcTailnetIps, owner: ts.owner })}`);

	// 8. tailscale serve on the tailnet port, guarded against disturbing 443.
	if (env.INBOX_NO_TAILSCALE === "1" || opts.noTailscale || ts.publicBase === null) {
		lines.push("tailscale: skipped");
	} else {
		const baseline = parseServe(runners.tailscale(["serve", "status", "--json"]));
		const already = baseline.Web?.[`${ts.dns}:4388`]?.Handlers?.["/"]?.Proxy === SERVE_PROXY;
		if (already) {
			const stored = updateConfig(env, { baseline443: { web: baseline.Web?.[`${ts.dns}:443`] ?? null, allowFunnel: baseline.AllowFunnel ?? {} } });
			lines.push(`tailscale: ${stored === "written" ? "written" : "unchanged"}`);
		} else {
			serveOn(runners.tailscale);
			const after = parseServe(runners.tailscale(["serve", "status", "--json"]));
			if (guard(baseline, after, ts.dns)) {
				updateConfig(env, { baseline443: { web: baseline.Web?.[`${ts.dns}:443`] ?? null, allowFunnel: baseline.AllowFunnel ?? {} } });
				lines.push("tailscale: written");
			} else {
				serveOff(runners.tailscale);
				lines.push(`tailscale: ${fail("443-guard")}`);
			}
		}
	}

	// 9. server - server.json belongs to the running server (src/server.mjs), not to install.
	const serverDeps = { env, l, port, fetchImpl, now, sleep, isAlive, runners, execPath };
	const started = await startServer(serverDeps);
	let restored = false;
	if (started.ok) lines.push(`server: ${started.text}`);
	else if (started.text.startsWith("exited") && hasPrev) {
		fs.rmSync(l.app, { recursive: true, force: true });
		fs.renameSync(prevApp, l.app);
		hasPrev = false;
		restored = true;
		const again = await startServer(serverDeps);
		lines.push(`server: ${fail(started.text)}; previous app restored, ${again.ok ? again.text : `failed:${again.text}`}`);
	} else lines.push(`server: ${fail(started.text)}`);
	if (hasPrev) fs.rmSync(prevApp, { recursive: true, force: true });

	lines.push(RELOAD_HINT);
	const sourceFile = path.join(l.app, "source.json");
	if (fs.existsSync(l.app) && !opts.packageInner && !restored) {
		const metadata = {
			channel: "checkout",
			source: repoRoot,
			sha: null,
			version: readJsonSafe(path.join(repoRoot, "package.json"))?.version ?? null,
			installedMs: now(),
		};
		writeIfChanged(sourceFile, `${JSON.stringify(metadata, null, 2)}\n`);
	}
	return { ok, lines, restored };
}

// ---- uninstall -----------------------------------------------------------------------------------

export async function uninstall(opts = {}) {
	const { env, userHome, fetchImpl, now, sleep, portOpen, probeMs, runners } = resolve(opts);
	const l = layout(env);
	const priorSource = readJsonSafe(path.join(l.app, "source.json"));
	const cwd = process.cwd();
	const appPath = canonicalPath(l.app);
	const cwdPath = canonicalPath(cwd);
	const movedCwd = cwdPath === appPath || cwdPath.startsWith(`${appPath}${path.sep}`);
	if (movedCwd) process.chdir(path.dirname(l.home));
	const disabled = priorSource?.channel === "package" || opts.disable;
	if (disabled) writeIfChanged(path.join(l.home, "disabled"), "disabled\n");
	const lines = [];
	let ok = true;
	const fail = (reason) => {
		ok = false;
		return `failed:${reason}`;
	};
	const cfg = readConfig(env);

	// A server that answers 503 while it shuts down, or is busy, still holds the port: it is stopped like one that answers.
	// One that does not stop in time keeps everything, so its app is never removed under it (#71 review). A port another
	// program holds means no omo-inbox server runs.
	const found = await probeServer(fetchImpl, portOpen, cfg.port, probeMs);
	if (found === "inbox" || found === "busy") {
		const down = await stopServer({ fetchImpl, portOpen, port: cfg.port, now, sleep, probeMs });
		lines.push(`server: ${down ? "stopped" : fail("server did not stop")}`);
		if (!down) return { ok, lines };
	} else {
		lines.push("server: not-running");
	}

	if (readRunValue(runners.reg, runValueName(env)) !== undefined) {
		const result = runners.reg(["delete", RUN_KEY, "/v", runValueName(env), "/f"]);
		lines.push(`autostart: ${result.status === 0 ? "removed" : fail(String(result.stderr ?? "").trim())}`);
	} else {
		lines.push("autostart: absent");
	}

	const extRemoved = [removePath(devExtensionDir(env)), removePath(legacyExtensionFile(env))];
	lines.push(`extension: ${extRemoved.includes("removed") ? "removed" : "absent"}`);
	// Trial never wrote the skill or the rule: those files belong to desk, so uninstall leaves them.
	if (cfg.mode === "trial") {
		lines.push("skill: skipped (trial)");
		lines.push("rule: skipped (trial)");
	} else {
		const skillDirs = [
			path.join(userHome, ".agents", "skills", "visual-board"),
			path.join(userHome, ".claude", "skills", "visual-board"),
		];
		lines.push(`skill: ${skillDirs.map(removePath).includes("removed") ? "removed" : "absent"}`);
		lines.push(`rule: ${removePath(path.join(userHome, ".claude", "rules", "visual-board.md"))}`);
	}

	if (env.INBOX_NO_TAILSCALE === "1" || opts.noTailscale || cfg.publicBase === null) {
		lines.push("tailscale: skipped");
	} else {
		const dns = status(runners.tailscale).dns;
		const baseline = parseServe(runners.tailscale(["serve", "status", "--json"]));
		serveOff(runners.tailscale);
		const after = parseServe(runners.tailscale(["serve", "status", "--json"]));
		if (guard(baseline, after, dns, { proxy: null })) lines.push("tailscale: off");
		else lines.push(`tailscale: ${fail("443-guard")}`);
	}

	removePath(`${l.app}.prev`);
	removePath(path.join(l.home, START_LOCK));
	removePath(path.join(l.home, BOUND));
	lines.push(`app: ${removePath(l.app)}`);
	lines.push(`launcher: ${removePath(l.launcher)}`);
	lines.push(`config: ${removePath(l.config)}`);
	lines.push(`serverJson: ${removePath(l.serverJson)}`);
	lines.push(`data kept: ${l.data}`);
	const result = { ok, lines };
	if (disabled) {
		fs.mkdirSync(l.home, { recursive: true });
		writeIfChanged(path.join(l.home, "disabled"), "disabled\n");
	}
	return result;
}

// ---- doctor --------------------------------------------------------------------------------------

export async function doctor(opts = {}) {
	const { env, userHome, execPath, fetchImpl, runners } = resolve(opts);
	const l = layout(env);
	const lines = [];
	let ok = true;
	const record = (name, good, detail) => {
		if (!good) ok = false;
		lines.push(good ? `${name}: ok` : `${name}: fail ${detail ?? ""}`.trimEnd());
	};
	const cfg = readConfig(env);

	record("health", await healthOk(fetchImpl, cfg.port), "no answer");
	record("run", readRunValue(runners.reg, runValueName(env)) === runCommandValue(l), "Run value differs");
	record("launcher", readText(l.launcher) === launcherContent({ nodeExe: execPath, serverPath: path.join(l.app, "src", "server.mjs") }), "content differs");
	const source = readJsonSafe(path.join(l.app, "source.json"));
	const noTailscale = env.INBOX_NO_TAILSCALE === "1" || opts.noTailscale;
	const extSrcDir = path.join(l.app, "extension");
	// A package install loads the app copy, so no developer copy may exist; a checkout install
	// owns the developer directory (and never the superseded single file).
	const extensionOk = source?.channel === "package"
		? filesEqual(path.join(extSrcDir, EXT_ENTRY), path.join(source.source, "extension", EXT_ENTRY)) &&
			!fs.existsSync(devExtensionDir(env)) && !fs.existsSync(legacyExtensionFile(env))
		: extensionDirMatches(extSrcDir, devExtensionDir(env)) && !fs.existsSync(legacyExtensionFile(env));
	record("extension", extensionOk, "differs from the app copy");
	// The skill and the rule exist only in primary mode: in trial mode they are desk's (C2).
	if (cfg.mode === "primary") {
		record(
			"skill",
			fs.existsSync(path.join(userHome, ".agents", "skills", "visual-board", "SKILL.md")) &&
				fs.existsSync(path.join(userHome, ".claude", "skills", "visual-board", "SKILL.md")),
			"missing",
		);
		record("rule", fs.existsSync(path.join(userHome, ".claude", "rules", "visual-board.md")), "missing");
		record(
			"takeover",
			fs.existsSync(path.join(l.home, "takeover.json")) || !deskActive(env, userHome),
			"no takeover record and an active desk",
		);
	}

	const ts = noTailscale ? { dns: null } : status(runners.tailscale);
	const serve = noTailscale ? {} : parseServe(runners.tailscale(["serve", "status", "--json"]));
	const proxy = ts.dns ? serve.Web?.[`${ts.dns}:4388`]?.Handlers?.["/"]?.Proxy : undefined;
	if (!noTailscale) {
		record("serve", proxy === SERVE_PROXY, "4388 handler missing");
		record("funnel", !(ts.dns && Object.prototype.hasOwnProperty.call(serve.AllowFunnel ?? {}, `${ts.dns}:4388`)), "AllowFunnel has a 4388 key");
	}
	const baseline443 = cfg.baseline443;
	if (!noTailscale) record(
		"baseline443",
		Boolean(baseline443) &&
			isDeepStrictEqual(serve.Web?.[`${ts.dns}:443`] ?? null, baseline443.web ?? null) &&
			isDeepStrictEqual(serve.AllowFunnel ?? {}, baseline443.allowFunnel ?? {}),
		"443 entry drifted from baseline",
	);
	return { ok, lines };
}
