import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { RUN_KEY, RUN_VALUE, doctor, install, uninstall } from "../src/install.mjs";
import { guard, serveOff, serveOn, status } from "../src/tailscale.mjs";

const DNS = "host.tailnet.ts.net";
const PROXY = "http://127.0.0.1:4387";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256Tree(root) {
	const out = {};
	const walk = (dir, rel) => {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			const key = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, key);
			else out[key] = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
		}
	};
	walk(root, "");
	return out;
}

/** A fixture repo root with every entry install copies. */
function makeRepo(root) {
	const repo = path.join(root, "repo");
	for (const dir of ["bin", "src", "web", "extension", path.join("extension", "inbox"), path.join("skill", "example"), "rules", "org-skills"]) {
		fs.mkdirSync(path.join(repo, dir), { recursive: true });
	}
	fs.writeFileSync(path.join(repo, "bin", "inbox.mjs"), "#!/usr/bin/env node\n");
	fs.writeFileSync(path.join(repo, "src", "server.mjs"), "export {};\n");
	fs.writeFileSync(path.join(repo, "web", "targets.json"), "[]\n");
	fs.writeFileSync(path.join(repo, "extension", "omo-inbox.ts"), "export const x = 1;\n");
	fs.writeFileSync(path.join(repo, "extension", "inbox", "core.ts"), "export const core = 1;\n");
	fs.writeFileSync(path.join(repo, "skill", "SKILL.md"), "# visual-board\n");
	fs.writeFileSync(path.join(repo, "skill", "example", "board.json"), "{}\n");
	fs.writeFileSync(path.join(repo, "rules", "visual-board.md"), "# rules\n");
	fs.mkdirSync(path.join(repo, "org-skills", "owner-report"), { recursive: true });
	fs.writeFileSync(path.join(repo, "org-skills", "owner-report", "SKILL.md"), "# owner-report\n");
	fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "omo-inbox", version: "0.1.0" }));
	return repo;
}

/** In-memory HKCU Run store behind a reg.exe-shaped runner. */
function fakeReg() {
	const values = new Map();
	const calls = [];
	const runner = (args) => {
		calls.push(args);
		const valueName = args.includes("/v") ? args[args.indexOf("/v") + 1] : undefined;
		if (args[0] === "query") {
			if (!values.has(valueName)) return { status: 1, stdout: "", stderr: "" };
			return { status: 0, stdout: `\r\n${RUN_KEY}\r\n    ${valueName}    REG_SZ    ${values.get(valueName)}\r\n\r\n`, stderr: "" };
		}
		if (args[0] === "add") {
			values.set(valueName, args[args.indexOf("/d") + 1]);
			return { status: 0, stdout: "", stderr: "" };
		}
		if (args[0] === "delete") {
			values.delete(valueName);
			return { status: 0, stdout: "", stderr: "" };
		}
		return { status: 1, stdout: "", stderr: `unexpected reg ${args.join(" ")}` };
	};
	return { runner, calls, values };
}

/** A tailscale stub whose serve state mutates exactly as `breakAfter` says. */
function fakeTailscale({ running = true, breakAfter = null } = {}) {
	const state = {
		web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "https://127.0.0.1:443" } } } },
		allowFunnel: {},
		tcp: { "443": { TCPForward: "127.0.0.1:443" } },
		off: 0,
	};
	const calls = [];
	const runner = (args) => {
		calls.push(args);
		if (args[0] === "status" && args[1] === "--json") {
			return {
				status: 0,
				stdout: JSON.stringify({
					BackendState: running ? "Running" : "Stopped",
					Self: { DNSName: `${DNS}.`, TailscaleIPs: ["100.1.2.3", "fd7a::1"], UserID: 42 },
					User: { "42": { LoginName: "me@example.com" } },
				}),
				stderr: "",
			};
		}
		if (args[0] === "serve" && args[1] === "status") {
			return { status: 0, stdout: JSON.stringify({ Web: state.web, AllowFunnel: state.allowFunnel, TCP: state.tcp }), stderr: "" };
		}
		if (args[0] === "serve" && args.includes("--bg")) {
			state.web[`${DNS}:4388`] = { Handlers: { "/": { Proxy: PROXY } } };
			if (breakAfter === "web443") state.web[`${DNS}:443`] = { Handlers: {} };
			if (breakAfter === "funnel") state.allowFunnel[`${DNS}:4388`] = true;
			if (breakAfter === "proxy") state.web[`${DNS}:4388`] = { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } };
			return { status: 0, stdout: "", stderr: "" };
		}
		if (args[0] === "serve" && args.includes("off")) {
			state.off += 1;
			delete state.web[`${DNS}:4388`];
			return { status: 0, stdout: "", stderr: "" };
		}
		return { status: 1, stdout: "", stderr: `unexpected tailscale ${args.join(" ")}` };
	};
	return { runner, calls, state };
}

/** The health answer of a running omo-inbox server. */
const healthy = () => ({ ok: true, status: 200, json: async () => ({ ok: true, name: "omo-inbox" }) });

/** A child_process.spawn fake for launchServer's detached path. */
function fakeSpawn(onSpawn) {
	const calls = [];
	const impl = (cmd, args, options) => {
		calls.push({ cmd, args, options });
		onSpawn?.();
		return { pid: 4321, unref() {} };
	};
	return { impl, calls };
}

/** The server answers 403 unless a shutdown carries postGuard's two headers, and keeps running. */
function fakeFetch({ stubborn = false } = {}) {
	const state = { healthy: false };
	const calls = [];
	const impl = async (url, init) => {
		calls.push({ url, init });
		if (url.endsWith("/api/health")) {
			if (!state.healthy) throw new Error("ECONNREFUSED");
			return healthy();
		}
		if (url.endsWith("/api/shutdown")) {
			const headers = init?.headers ?? {};
			const guarded = init?.method === "POST" && String(headers["content-type"]).startsWith("application/json") && headers["x-inbox"] === "1";
			if (!guarded) return { ok: false, status: 403, json: async () => ({ ok: false }) };
			if (!stubborn) state.healthy = false;
			return { ok: true, json: async () => ({ ok: true }) };
		}
		throw new Error(`unexpected fetch ${url}`);
	};
	return { impl, calls, state };
}

function setup({ stubborn = false } = {}) {
	const tmp = makeTmpHome();
	const home = path.join(tmp.home, "home");
	const userHome = path.join(tmp.home, "user");
	const agent = path.join(tmp.home, "agent");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(userHome, { recursive: true });
	const repo = makeRepo(tmp.home);
	const env = { OMO_INBOX_HOME: home, OMO_CODING_AGENT_DIR: agent };
	const reg = fakeReg();
	const ts = fakeTailscale();
	const fetch = fakeFetch({ stubborn });
	const spawn = fakeSpawn(() => {
		fetch.state.healthy = true;
	});
	const opts = {
		env,
		repoRoot: repo,
		userHome,
		runners: { reg: reg.runner, tailscale: ts.runner, spawn: spawn.impl },
		fetch: fetch.impl,
		// the fake pids (4321) must never be judged by the real process table
		isAlive: () => false,
		// nor the configured port by whatever listens on this machine's 4387
		portAccepts: async () => false,
	};
	return { tmp, home, userHome, agent, repo, env, reg, ts, fetch, spawn, opts };
}

function lineFor(lines, step) {
	return lines.find((line) => line.startsWith(`${step}:`));
}

test("fresh install writes every step and copies the app", async () => {
	const s = setup();
	try {
		const { ok, lines } = await install(s.opts);
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "stop"), "stop: skipped");
		assert.equal(lineFor(lines, "app"), "app: written");
		assert.equal(lineFor(lines, "mode"), "mode: primary");
		assert.equal(lineFor(lines, "launcher"), "launcher: written");
		assert.equal(lineFor(lines, "autostart"), "autostart: written");
		assert.equal(lineFor(lines, "extension"), "extension: written");
		assert.equal(lineFor(lines, "skill"), "skill: written");
		assert.equal(lineFor(lines, "rule"), "rule: written");
		assert.equal(lineFor(lines, "config"), "config: written");
		assert.equal(lineFor(lines, "tailscale"), "tailscale: written");
		assert.equal(lineFor(lines, "server"), "server: started:4321");
		assert.equal(lines.at(-1), "열린 omo 세션에서 /reload 하면 확장이 반영됩니다.");

		assert.ok(fs.existsSync(path.join(s.home, "app", "src", "server.mjs")));
		assert.ok(fs.existsSync(path.join(s.home, "app", "package.json")));
		assert.equal(fs.readFileSync(path.join(s.home, "app", "org-skills", "owner-report", "SKILL.md"), "utf8"), "# owner-report\n");
		assert.ok(fs.existsSync(path.join(s.agent, "extensions", "omo-inbox", "index.ts")));
		assert.ok(fs.existsSync(path.join(s.agent, "extensions", "omo-inbox", "inbox", "core.ts")));
		assert.equal(fs.existsSync(path.join(s.agent, "extensions", "omo-inbox.ts")), false);
		assert.ok(fs.existsSync(path.join(s.userHome, ".agents", "skills", "visual-board", "SKILL.md")));
		assert.ok(fs.existsSync(path.join(s.userHome, ".agents", "skills", "visual-board", "example", "board.json")));
		assert.ok(fs.existsSync(path.join(s.userHome, ".claude", "skills", "visual-board", "SKILL.md")));
		assert.ok(fs.existsSync(path.join(s.userHome, ".claude", "rules", "visual-board.md")));

		const launcher = fs.readFileSync(path.join(s.home, "launch-hidden.vbs"), "utf8");
		assert.ok(launcher.startsWith('Set sh = CreateObject("WScript.Shell")\r\n'));
		assert.ok(launcher.includes("--max-semi-space-size=1 --max-old-space-size=1024 --report-exclude-env --report-exclude-network"));
		assert.ok(launcher.endsWith('", 0, False\r\n'));
		assert.equal(s.reg.values.get(RUN_VALUE), `wscript.exe "${path.join(s.home, "launch-hidden.vbs")}"`);

		const config = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
		assert.equal(config.publicBase, `https://${DNS}:4388`);
		assert.deepEqual(config.pcTailnetIps, ["100.1.2.3", "fd7a::1"]);
		assert.equal(config.owner, "me@example.com");
		assert.deepEqual(config.baseline443, {
			web: { Handlers: { "/": { Proxy: "https://127.0.0.1:443" } } },
			allowFunnel: {},
		});
		// server.json belongs to the running server, so install must not write one.
		assert.equal(fs.existsSync(path.join(s.home, "server.json")), false);
	} finally {
		s.tmp.cleanup();
	}
});

test("a second install reports unchanged except app and server", async () => {
	const s = setup();
	try {
		await install(s.opts);
		const { ok, lines } = await install(s.opts);
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "stop"), "stop: stopped");
		assert.equal(lineFor(lines, "app"), "app: written");
		assert.equal(lineFor(lines, "launcher"), "launcher: unchanged");
		assert.equal(lineFor(lines, "autostart"), "autostart: unchanged");
		assert.equal(lineFor(lines, "extension"), "extension: unchanged");
		assert.equal(lineFor(lines, "skill"), "skill: unchanged");
		assert.equal(lineFor(lines, "rule"), "rule: unchanged");
		assert.equal(lineFor(lines, "config"), "config: unchanged");
		assert.equal(lineFor(lines, "tailscale"), "tailscale: unchanged");
		assert.equal(lineFor(lines, "server"), "server: started:4321");
		assert.equal(s.ts.state.off, 0);

		const shutdown = s.fetch.calls.find((call) => call.url.endsWith("/api/shutdown"));
		assert.equal(shutdown.init.method, "POST");
		assert.equal(shutdown.init.headers["content-type"], "application/json");
		assert.equal(shutdown.init.headers["x-inbox"], "1");
		assert.equal(shutdown.init.body, "{}");
	} finally {
		s.tmp.cleanup();
	}
});

test("a server that ignores shutdown aborts before the app dir is touched", async () => {
	const s = setup({ stubborn: true });
	try {
		s.fetch.state.healthy = true;
		let clock = 0;
		const opts = { ...s.opts, now: () => (clock += 1000), sleep: async () => {} };
		const { ok, lines } = await install(opts);
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "stop"), "stop: failed:server did not stop");
		assert.equal(lines.some((line) => line.startsWith("app:")), false);
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		s.tmp.cleanup();
	}
});

// #71: a busy server, or one still reading its threads, holds the port without answering health in time. Setup skipped
// stopping it, copied the app under it and started a copy beside it, which left at once, so setup failed.
test("a server that holds the port but does not answer health yet is waited for and stopped, and stopped means its port is free", async () => {
	const s = setup();
	try {
		let clock = 0;
		let held = true;
		let shutdownAt = null;
		const fetch = async (url, init) => {
			// the old server answers once it has read its threads (60 s), and keeps its port 3 s after a shutdown
			if (url.endsWith("/api/health") && shutdownAt === null) return clock >= 60_000 ? healthy() : Promise.reject(new Error("timeout"));
			if (url.endsWith("/api/shutdown")) shutdownAt = clock;
			return s.fetch.impl(url, init);
		};
		const portAccepts = async () => {
			if (shutdownAt !== null && clock - shutdownAt >= 3000) held = false;
			return held;
		};
		let copiedWhileHeld = null;
		const spawn = (cmd, args, options) => {
			copiedWhileHeld = held;
			return s.spawn.impl(cmd, args, options);
		};
		const { ok, lines } = await install({
			...s.opts,
			fetch,
			portAccepts,
			runners: { ...s.opts.runners, spawn },
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
		});
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "stop"), "stop: stopped");
		assert.equal(s.spawn.calls.length, 1);
		assert.equal(copiedWhileHeld, false, "the new server was started while the old one still held the port");
		assert.equal(lineFor(lines, "server"), "server: started:4321");
	} finally {
		s.tmp.cleanup();
	}
});

// #71 review: a busy server can hold a health request for minutes (undici waits 300 s for headers)
test("setup bounds each health check, so a server that holds the request does not hold setup past its limit", { timeout: 30000 }, async () => {
	const s = setup();
	try {
		let clock = 0;
		const holding = (url, init) => new Promise((resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal.reason)));
		const { ok, lines } = await install({ ...s.opts, fetch: holding, portAccepts: async () => true, probeMs: 1, now: () => (clock += 10_000), sleep: async () => {} });
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "stop"), "stop: failed:port 4387 is held but does not answer");
	} finally {
		s.tmp.cleanup();
	}
});

// #71 review: a server shutting down answers 503 and keeps its port until its work has settled
test("uninstall stops a server that holds the port without answering health before it removes the app", async () => {
	const s = setup();
	try {
		await install(s.opts);
		let clock = 0;
		let shutdowns = 0;
		const fetch = async (url) => {
			// it answers 503 closing until it has let go of the port, 3 s later
			if (clock >= 3000) throw new Error("ECONNREFUSED");
			if (url.endsWith("/api/shutdown")) shutdowns++;
			return { ok: false, status: 503, json: async () => ({ error: "closing" }) };
		};
		const { ok, lines } = await uninstall({ ...s.opts, fetch, portAccepts: async () => clock < 3000, now: () => clock, sleep: async (ms) => { clock += ms; } });
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: stopped");
		assert.equal(shutdowns, 1);
		assert.ok(clock >= 3000, "the app was removed while the server still held the port");
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
	} finally {
		s.tmp.cleanup();
	}
});

test("uninstall leaves everything in place when a server that holds the port does not stop in time", async () => {
	const s = setup();
	try {
		await install(s.opts);
		let clock = 0;
		const fetch = async () => ({ ok: false, status: 503, json: async () => ({ error: "starting" }) });
		const { ok, lines } = await uninstall({ ...s.opts, fetch, portAccepts: async () => true, now: () => clock, sleep: async (ms) => { clock += ms; } });
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "server"), "server: failed:server did not stop");
		assert.equal(lines.length, 1, lines.join("\n"));
		for (const kept of ["app", "config.json", "launch-hidden.vbs"]) assert.ok(fs.existsSync(path.join(s.home, kept)), `${kept} was removed`);
		assert.equal(s.reg.values.has(RUN_VALUE), true);
	} finally {
		s.tmp.cleanup();
	}
});

test("uninstall sends no shutdown to another program that holds the port and answers health with its own error", async () => {
	const s = setup();
	try {
		await install(s.opts);
		let shutdowns = 0;
		const fetch = async (url) => {
			if (url.endsWith("/api/shutdown")) shutdowns++;
			return { ok: false, status: 404, json: async () => ({ name: "other-service" }) };
		};
		const { ok, lines } = await uninstall({ ...s.opts, fetch, portAccepts: async () => true });
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: not-running");
		assert.equal(shutdowns, 0);
	} finally {
		s.tmp.cleanup();
	}
});

// #71 review: a check that starts after the limit, or ends after it, must not let setup go on
test("setup counts no health answer that comes after its 180 s limit and starts no check past it", async () => {
	const s = setup();
	try {
		let clock = 0;
		const starts = [];
		let shutdowns = 0;
		const fetch = async (url) => {
			if (url.endsWith("/api/shutdown")) {
				shutdowns++;
				return { ok: true };
			}
			starts.push(clock);
			// every check takes 1.99 s; the server would answer only after the limit
			clock += 1990;
			if (clock > 180_000) return healthy();
			throw new Error("timeout");
		};
		const { ok, lines } = await install({ ...s.opts, fetch, portAccepts: async () => true, now: () => clock, sleep: async (ms) => { clock += ms; } });
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "stop"), "stop: failed:port 4387 is held but does not answer");
		assert.equal(shutdowns, 0);
		assert.ok(starts.every((at) => at < 180_000), `a check started at ${starts.at(-1)}`);
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
	} finally {
		s.tmp.cleanup();
	}
});

// #71 review 3: time that passes between the shutdown request and the wait after it still counts against the 30 s
test("uninstall counts the time around its shutdown request against the 30 s it waits, and keeps everything after it", async () => {
	const s = setup();
	try {
		await install(s.opts);
		let clock = 0;
		let held = true;
		let posted = false;
		let pause = false;
		let checks = 0;
		// a 20 ms gap right after the first clock reading that follows the shutdown request
		const now = () => {
			const at = clock;
			if (pause) {
				clock += 20;
				pause = false;
			}
			return at;
		};
		const fetch = async (url, init) => {
			if (init?.method === "POST") {
				posted = true;
				clock += 1990;
				pause = true;
				return { ok: true };
			}
			if (!posted) return healthy();
			checks += 1;
			if (checks <= 13) {
				clock += 1990;
				return healthy();
			}
			if (checks === 14) {
				clock += 730;
				return healthy();
			}
			// the port would be free only after the limit
			clock += 1;
			held = false;
			throw new Error("ECONNREFUSED");
		};
		const { ok, lines } = await uninstall({ ...s.opts, fetch, now, portAccepts: async () => held, sleep: async (ms) => { clock += ms; } });
		assert.equal(ok, false, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: failed:server did not stop");
		assert.equal(checks, 14, "a check started after the limit");
		assert.ok(fs.existsSync(path.join(s.home, "app")));
	} finally {
		s.tmp.cleanup();
	}
});

// #73: health counted any 2xx, so setup and uninstall sent shutdown to another program that answers 200 on the port
test("setup and uninstall send no shutdown to another program that answers health 200 with its own name", async () => {
	const s = setup();
	try {
		await install(s.opts);
		let shutdowns = 0;
		const fetch = async (url) => {
			if (url.endsWith("/api/shutdown")) shutdowns++;
			return { ok: true, status: 200, json: async () => ({ ok: true, name: "other-service" }) };
		};
		let clock = 0;
		const opts = { ...s.opts, fetch, portAccepts: async () => true, now: () => clock, sleep: async (ms) => { clock += ms; }, runners: { ...s.opts.runners, spawn: () => ({ pid: 4321, unref() {} }) } };
		const setupResult = await install(opts);
		assert.equal(lineFor(setupResult.lines, "stop"), "stop: skipped");
		const removed = await uninstall(opts);
		assert.equal(lineFor(removed.lines, "server"), "server: not-running");
		assert.equal(shutdowns, 0);
	} finally {
		s.tmp.cleanup();
	}
});

test("a port that stays held without a health answer fails the stop and touches nothing", async () => {
	const s = setup();
	try {
		let clock = 0;
		const { ok, lines } = await install({
			...s.opts,
			portAccepts: async () => true,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
			},
		});
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "stop"), "stop: failed:port 4387 is held but does not answer");
		assert.equal(lines.some((line) => line.startsWith("app:")), false);
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		s.tmp.cleanup();
	}
});

// #60: with ~100k thread event files the server needs about a minute before it listens.
test("a server still loading after 10 s is waited for while its process lives", async () => {
	const s = setup();
	try {
		let clock = 0;
		let launchedAt = null;
		const fetch = async (url, init) => {
			if (url.endsWith("/api/health") && launchedAt !== null && clock - launchedAt >= 60_000) return healthy();
			return s.fetch.impl(url, init);
		};
		const spawn = (cmd, args, options) => {
			launchedAt = clock;
			return { pid: 4321, unref() {}, cmd, args, options };
		};
		const { ok, lines } = await install({
			...s.opts,
			runners: { ...s.opts.runners, spawn },
			fetch,
			now: () => clock,
			sleep: async (ms) => { clock += ms; },
			isAlive: (pid) => pid === 4321,
		});
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: started:4321");
	} finally {
		s.tmp.cleanup();
	}
});

test("a server that never answers while alive fails with the limit and its pid", async () => {
	const s = setup();
	try {
		let clock = 0;
		const { ok, lines } = await install({
			...s.opts,
			runners: { ...s.opts.runners, spawn: () => ({ pid: 4321, unref() {} }) },
			now: () => clock,
			sleep: async (ms) => { clock += ms; },
			isAlive: () => true,
		});
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "server"), "server: failed:health timeout after 180 s (pid 4321 still starting)");
		assert.ok(fs.existsSync(path.join(s.home, "app", "src", "server.mjs")));
	} finally {
		s.tmp.cleanup();
	}
});

test("a new server that exits names its server.log reason and the previous app is restored and started", async () => {
	const s = setup();
	try {
		await install(s.opts);
		const oldServer = fs.readFileSync(path.join(s.home, "app", "src", "server.mjs"), "utf8");
		fs.writeFileSync(path.join(s.repo, "src", "server.mjs"), "export const broken = 1;\n");
		const logFile = path.join(s.home, "logs", "server.log");
		fs.mkdirSync(path.dirname(logFile), { recursive: true });
		fs.writeFileSync(logFile, "2026-12-26T00:00:00.000Z an older line\n");
		const alive = new Set();
		let nextPid = 500;
		const spawn = (cmd, args) => {
			const pid = nextPid++;
			if (fs.readFileSync(args.find((arg) => arg.endsWith("server.mjs")), "utf8") === oldServer) {
				alive.add(pid);
				s.fetch.state.healthy = true;
			} else {
				fs.appendFileSync(logFile, "2026-12-27T00:00:00.000Z port 4387 is held by another process\n");
			}
			return { pid, unref() {} };
		};
		const { ok, lines } = await install({
			...s.opts,
			runners: { ...s.opts.runners, spawn },
			sleep: async () => {},
			isAlive: (pid) => alive.has(pid),
		});
		assert.equal(ok, false);
		assert.equal(lineFor(lines, "server"), "server: failed:exited (port 4387 is held by another process); previous app restored, started:501");
		assert.equal(fs.readFileSync(path.join(s.home, "app", "src", "server.mjs"), "utf8"), oldServer);
		assert.equal(fs.existsSync(path.join(s.home, "app.prev")), false);
	} finally {
		s.tmp.cleanup();
	}
});

// #66: setup meets another session's launch; that launcher hands the start lock to its server and quits.
test("setup follows the server another launcher is starting after that launcher quits, and starts none itself", async () => {
	const s = setup();
	try {
		let clock = 1_000_000;
		const alive = new Set([7001]);
		const lock = path.join(s.home, "server-start.lock");
		fs.writeFileSync(lock, JSON.stringify({ pid: 7001, startedMs: clock }));
		let polls = 0;
		const { ok, lines } = await install({
			...s.opts,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				polls += 1;
				if (polls === 1) {
					fs.writeFileSync(lock, JSON.stringify({ pid: 7002, startedMs: 1_000_000 }));
					alive.delete(7001);
					alive.add(7002);
				}
				if (polls === 30) s.fetch.state.healthy = true;
			},
			isAlive: (pid) => alive.has(pid),
		});
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: started:7002");
		assert.equal(s.spawn.calls.length, 0);
		assert.equal(fs.existsSync(path.join(s.home, "app.prev")), false, "the new app stays");
	} finally {
		s.tmp.cleanup();
	}
});

test("setup names the server, not its launcher, when the server answers while the launcher still runs", async () => {
	const s = setup();
	try {
		let clock = 1_000_000;
		const lock = path.join(s.home, "server-start.lock");
		fs.writeFileSync(lock, JSON.stringify({ pid: 7001, startedMs: clock }));
		let polls = 0;
		const { ok, lines } = await install({
			...s.opts,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				polls += 1;
				if (polls === 1) fs.writeFileSync(lock, JSON.stringify({ pid: 7002, startedMs: 1_000_000 }));
				if (polls === 3) s.fetch.state.healthy = true;
			},
			isAlive: (pid) => pid === 7001 || pid === 7002,
		});
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: started:7002");
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		s.tmp.cleanup();
	}
});

test("setup starts the server itself when the launcher it waited for quit without starting one", async () => {
	const s = setup();
	try {
		let clock = 1_000_000;
		const alive = new Set([7001]);
		const lock = path.join(s.home, "server-start.lock");
		fs.writeFileSync(lock, JSON.stringify({ pid: 7001, startedMs: clock }));
		const { ok, lines } = await install({
			...s.opts,
			now: () => clock,
			sleep: async (ms) => {
				clock += ms;
				alive.delete(7001);
			},
			isAlive: (pid) => alive.has(pid) || pid === 4321,
		});
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "server"), "server: started:4321");
		assert.equal(s.spawn.calls.length, 1);
	} finally {
		s.tmp.cleanup();
	}
});

test("--no-autostart and --no-tailscale are reported skipped", async () => {
	const s = setup();
	try {
		const { ok, lines } = await install({ ...s.opts, noAutostart: true, noTailscale: true });
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "autostart"), "autostart: skipped");
		assert.equal(lineFor(lines, "tailscale"), "tailscale: skipped");
		assert.equal(s.reg.values.size, 0);
		const config = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
		assert.equal(config.publicBase, `https://${DNS}:4388`);
		assert.equal(config.baseline443, undefined);
	} finally {
		s.tmp.cleanup();
	}
});

test("a tailscale that is not Running yields null config and skips serve", async () => {
	const s = setup();
	try {
		s.ts = fakeTailscale({ running: false });
		const opts = { ...s.opts, runners: { ...s.opts.runners, tailscale: s.ts.runner } };
		const { ok, lines } = await install(opts);
		assert.equal(ok, true, lines.join("\n"));
		const config = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
		assert.equal(config.publicBase, null);
		assert.deepEqual(config.pcTailnetIps, []);
		assert.equal(config.owner, null);
		assert.equal(lineFor(lines, "tailscale"), "tailscale: skipped");
		assert.equal(s.ts.state.off, 0);
	} finally {
		s.tmp.cleanup();
	}
});

for (const [name, breakAfter] of [["the 443 Web entry", "web443"], ["an AllowFunnel 4388 key", "funnel"]]) {
	test(`guarding against a change to ${name} rolls 4388 back and reports failed:443-guard`, async () => {
		const s = setup();
		try {
			s.ts = fakeTailscale({ breakAfter });
			const opts = { ...s.opts, runners: { ...s.opts.runners, tailscale: s.ts.runner } };
			const { ok, lines } = await install(opts);
			assert.equal(ok, false);
			assert.equal(lineFor(lines, "tailscale"), "tailscale: failed:443-guard");
			assert.equal(s.ts.state.off, 1);
			const config = JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8"));
			assert.equal(config.baseline443, undefined);
		} finally {
			s.tmp.cleanup();
		}
	});
}

test("install without repoRoot copies the repo the module lives in, not the cwd", async () => {
	const s = setup();
	const cwd = process.cwd();
	try {
		const { repoRoot, ...opts } = s.opts;
		const decoy = path.join(s.tmp.home, "cwd-decoy");
		fs.mkdirSync(decoy, { recursive: true });
		process.chdir(decoy);
		const { ok, lines } = await install(opts);
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "app"), "app: written");
		assert.ok(fs.existsSync(path.join(s.home, "app", "src", "server.mjs")), lines.join("\n"));
		assert.ok(fs.existsSync(path.join(s.home, "app", "package.json")));
	} finally {
		process.chdir(cwd);
		s.tmp.cleanup();
	}
});

test("a repoRoot that is not a repo checkout is refused without touching the app dir", async () => {
	const s = setup();
	try {
		const app = path.join(s.home, "app");
		fs.mkdirSync(app, { recursive: true });
		fs.writeFileSync(path.join(app, "keep.txt"), "keep\n");
		const empty = path.join(s.tmp.home, "empty");
		fs.mkdirSync(empty, { recursive: true });
		const { ok, lines } = await install({ ...s.opts, repoRoot: empty });
		assert.equal(ok, false);
		assert.ok(lines.includes(`app: failed:not a repo checkout ${empty}`), lines.join("\n"));
		assert.equal(fs.readFileSync(path.join(app, "keep.txt"), "utf8"), "keep\n");
	} finally {
		s.tmp.cleanup();
	}
});

test("a repoRoot equal to <home>/app is refused so install cannot delete its own source", async () => {
	const s = setup();
	try {
		const app = path.join(s.home, "app");
		fs.mkdirSync(app, { recursive: true });
		fs.writeFileSync(path.join(app, "keep.txt"), "keep\n");
		const { ok, lines } = await install({ ...s.opts, repoRoot: app });
		assert.equal(ok, false);
		assert.ok(lines.includes(`app: failed:not a repo checkout ${app}`), lines.join("\n"));
		assert.equal(fs.readFileSync(path.join(app, "keep.txt"), "utf8"), "keep\n");
	} finally {
		s.tmp.cleanup();
	}
});

test("a refused repoRoot never stops or writes over a running server", async () => {
	const s = setup();
	try {
		s.fetch.state.healthy = true;
		const app = path.join(s.home, "app");
		fs.mkdirSync(app, { recursive: true });
		fs.writeFileSync(path.join(app, "keep.txt"), "keep\n");
		const { ok, lines } = await install({ ...s.opts, repoRoot: app });
		assert.equal(ok, false);
		assert.ok(lines.includes(`app: failed:not a repo checkout ${app}`), lines.join("\n"));
		// the refused install must not have reached step 0 at all.
		assert.equal(s.fetch.calls.some((call) => call.url.endsWith("/api/shutdown")), false);
		assert.equal(s.fetch.calls.some((call) => call.url.endsWith("/api/health")), false);
		assert.equal(fs.readFileSync(path.join(app, "keep.txt"), "utf8"), "keep\n");
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		s.tmp.cleanup();
	}
});

/** Flip the case of the first ASCII letter so a win32 path names the same directory. */
function swapCase(target) {
	const at = target.search(/[a-zA-Z]/);
	if (at === -1) return target;
	const ch = target[at];
	const flipped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
	return target.slice(0, at) + flipped + target.slice(at + 1);
}

/** Make <home>/app look like a real checkout, so a refusal can only come from the path guard. */
function seedAppCheckout(app) {
	fs.mkdirSync(path.join(app, "src"), { recursive: true });
	fs.writeFileSync(path.join(app, "src", "server.mjs"), "export {};\n");
	fs.writeFileSync(path.join(app, "keep.txt"), "keep\n");
}

test("a repoRoot naming <home>/app in a different letter case is refused before any shutdown", async (t) => {
	if (process.platform !== "win32") {
		t.skip("case-insensitive path identity is a win32 property");
		return;
	}
	const s = setup();
	try {
		const app = path.join(s.home, "app");
		seedAppCheckout(app);
		s.fetch.state.healthy = true;
		const repoRoot = swapCase(app);
		assert.notEqual(repoRoot, app);
		const { ok, lines } = await install({ ...s.opts, repoRoot });
		assert.equal(ok, false);
		assert.ok(lines.includes(`app: failed:not a repo checkout ${repoRoot}`), lines.join("\n"));
		assert.equal(s.fetch.calls.some((call) => call.url.endsWith("/api/shutdown")), false);
		assert.equal(s.fetch.calls.some((call) => call.url.endsWith("/api/health")), false);
		assert.equal(fs.readFileSync(path.join(app, "keep.txt"), "utf8"), "keep\n");
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		s.tmp.cleanup();
	}
});

test("a repoRoot reached through a junction into <home>/app is refused before any shutdown", async (t) => {
	const s = setup();
	const link = path.join(s.tmp.home, "app-link");
	try {
		const app = path.join(s.home, "app");
		seedAppCheckout(app);
		try {
			fs.symlinkSync(app, link, "junction");
		} catch (error) {
			// e.g. a locked-down Windows box where reparse points are unavailable.
			t.skip(`junction unavailable: ${error.message}`);
			return;
		}
		s.fetch.state.healthy = true;
		const { ok, lines } = await install({ ...s.opts, repoRoot: link });
		assert.equal(ok, false);
		assert.ok(lines.includes(`app: failed:not a repo checkout ${link}`), lines.join("\n"));
		assert.equal(s.fetch.calls.some((call) => call.url.endsWith("/api/shutdown")), false);
		assert.equal(fs.readFileSync(path.join(app, "keep.txt"), "utf8"), "keep\n");
		assert.equal(s.spawn.calls.length, 0);
	} finally {
		fs.rmSync(link, { recursive: true, force: true });
		s.tmp.cleanup();
	}
});

test("uninstall removes extension, skill, rule and Run value, and keeps data", async () => {
	const s = setup();
	try {
		await install(s.opts);
		fs.mkdirSync(path.join(s.home, "data", "proposals"), { recursive: true });
		fs.writeFileSync(path.join(s.home, "data", "keep.json"), "{}\n");
		assert.equal(fs.existsSync(path.join(s.home, "server-start.lock")), true, "the install's launch left its start lock");
		fs.writeFileSync(path.join(s.home, "server-bound.json"), JSON.stringify({ pid: 4321, port: 4387, boundMs: 1 }));
		const { ok, lines } = await uninstall(s.opts);
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(fs.existsSync(path.join(s.home, "server-start.lock")), false);
		assert.equal(fs.existsSync(path.join(s.home, "server-bound.json")), false);
		assert.equal(lineFor(lines, "server"), "server: stopped");
		assert.equal(lineFor(lines, "autostart"), "autostart: removed");
		assert.equal(lineFor(lines, "extension"), "extension: removed");
		assert.equal(lineFor(lines, "skill"), "skill: removed");
		assert.equal(lineFor(lines, "rule"), "rule: removed");
		assert.equal(lineFor(lines, "tailscale"), "tailscale: off");
		assert.equal(lineFor(lines, "app"), "app: removed");
		assert.ok(lines.some((line) => line === `data kept: ${path.join(s.home, "data")}`));

		assert.equal(s.reg.values.has(RUN_VALUE), false);
		assert.equal(fs.existsSync(path.join(s.agent, "extensions", "omo-inbox")), false);
		assert.equal(fs.existsSync(path.join(s.agent, "extensions", "omo-inbox.ts")), false);
		assert.equal(fs.existsSync(path.join(s.userHome, ".agents", "skills", "visual-board")), false);
		assert.equal(fs.existsSync(path.join(s.userHome, ".claude", "skills", "visual-board")), false);
		assert.equal(fs.existsSync(path.join(s.userHome, ".claude", "rules", "visual-board.md")), false);
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
		assert.equal(fs.existsSync(path.join(s.home, "launch-hidden.vbs")), false);
		assert.equal(fs.existsSync(path.join(s.home, "config.json")), false);
		assert.equal(fs.existsSync(path.join(s.home, "server.json")), false);
		assert.deepEqual(fs.readFileSync(path.join(s.home, "data", "keep.json"), "utf8"), "{}\n");
	} finally {
		s.tmp.cleanup();
	}
});

test("an isolated install has no runtime file importing QA and an uninstall keeps stored report data", async () => {
	const s = setup();
	const opts = {
		...s.opts,
		repoRoot: REPO_ROOT,
		noAutostart: true,
		noTailscale: true,
		env: { ...s.env, INBOX_NO_TAILSCALE: "1" },
	};
	try {
		const { ok, lines } = await install(opts);
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "app"), "app: written");

		// A QA path is scaffolding: no runtime module or page script may import one.
		const importQa = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["'][^"']*\bqa\//;
		for (const dir of ["src", "web"]) {
			for (const name of fs.readdirSync(path.join(s.home, "app", dir))) {
				if (!/\.(?:mjs|js)$/.test(name)) continue;
				assert.equal(importQa.test(fs.readFileSync(path.join(s.home, "app", dir, name), "utf8")), false, `${dir}/${name} imports a QA path`);
			}
		}

		// Records live under <home>/data and must survive a data-preserving uninstall/reinstall.
		const id = "19191919-1919-4919-8919-191919191919";
		const records = path.join(s.home, "data", "issues", "records", id, "evidence", "19191919-1919-4919-8919-191919191920");
		fs.mkdirSync(records, { recursive: true });
		fs.writeFileSync(path.join(s.home, "data", "issues", "records", id, "record.json"), JSON.stringify({ id, description: "설치 보존 확인" }));
		fs.writeFileSync(path.join(records, "image.png"), Buffer.from([137, 80, 78, 71, 19, 19]));
		for (const dir of [path.join("data", "proposals"), path.join("data", "threads"), "mailbox"]) {
			fs.mkdirSync(path.join(s.home, dir), { recursive: true });
			fs.writeFileSync(path.join(s.home, dir, "marker.json"), JSON.stringify({ dir }));
		}
		fs.mkdirSync(path.join(s.home, "data", "reports", id), { recursive: true });
		fs.writeFileSync(path.join(s.home, "data", "reports", id, "report.json"), JSON.stringify({ id, description: "설치 보존 확인" }));
		const before = sha256Tree(path.join(s.home, "data", "issues"));
		const beforeReports = sha256Tree(path.join(s.home, "data", "reports"));
		const isolationBefore = ["data/proposals", "data/threads", "mailbox"].map((dir) => sha256Tree(path.join(s.home, dir)));

		const removed = await uninstall(opts);
		assert.equal(removed.ok, true, removed.lines.join("\n"));
		assert.equal(lineFor(removed.lines, "app"), "app: removed");
		assert.equal(fs.existsSync(path.join(s.home, "app")), false);
		assert.deepEqual(sha256Tree(path.join(s.home, "data", "issues")), before);
		assert.deepEqual(sha256Tree(path.join(s.home, "data", "reports")), beforeReports);
		assert.deepEqual(["data/proposals", "data/threads", "mailbox"].map((dir) => sha256Tree(path.join(s.home, dir))), isolationBefore);

		const again = await install(opts);
		assert.equal(again.ok, true, again.lines.join("\n"));
		assert.deepEqual(sha256Tree(path.join(s.home, "data", "issues")), before);
		assert.deepEqual(sha256Tree(path.join(s.home, "data", "reports")), beforeReports);
		assert.deepEqual(["data/proposals", "data/threads", "mailbox"].map((dir) => sha256Tree(path.join(s.home, dir))), isolationBefore);
	} finally {
		s.tmp.cleanup();
	}
});

test("doctor passes after install and fails a missing extension copy", async () => {
	const s = setup();
	try {
		await install(s.opts);
		const good = await doctor(s.opts);
		assert.equal(good.ok, true, good.lines.join("\n"));
		assert.ok(good.lines.every((line) => line.includes(": ok")), good.lines.join("\n"));

		fs.rmSync(path.join(s.agent, "extensions", "omo-inbox"), { recursive: true });
		const bad = await doctor(s.opts);
		assert.equal(bad.ok, false);
		assert.ok(bad.lines.some((line) => line.startsWith("extension: fail")), bad.lines.join("\n"));
	} finally {
		s.tmp.cleanup();
	}
});

// ---- task 19: modes (C2), the trial skill/rule skip and the takeover record ----------------------

/** A desk install that install can detect: its bin exists until a test writes `disabled`. */
function deskSeam(root) {
	const home = path.join(root, "desk");
	fs.mkdirSync(path.join(home, "app", "bin"), { recursive: true });
	fs.writeFileSync(path.join(home, "app", "bin", "desk.mjs"), "export {};\n");
	return home;
}

test("an active desk selects trial, which writes no skill or rule", async () => {
	const s = setup();
	const deskHome = deskSeam(s.tmp.home);
	const env = { ...s.env, INBOX_DESK_HOME: deskHome };
	try {
		const { ok, lines } = await install({ ...s.opts, env });
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "mode"), "mode: trial");
		assert.equal(lineFor(lines, "skill"), "skill: skipped (trial)");
		assert.equal(lineFor(lines, "rule"), "rule: skipped (trial)");
		assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, "config.json"), "utf8")).mode, "trial");
		assert.equal(fs.existsSync(path.join(s.userHome, ".agents", "skills", "visual-board")), false);
		assert.equal(fs.existsSync(path.join(s.userHome, ".claude", "rules", "visual-board.md")), false);

		// a disabled desk leaves the field to inbox
		fs.writeFileSync(path.join(deskHome, "disabled"), "disabled\n");
		const primary = await install({ ...s.opts, env });
		assert.equal(primary.ok, true, primary.lines.join("\n"));
		assert.equal(lineFor(primary.lines, "mode"), "mode: primary");
		assert.equal(lineFor(primary.lines, "skill"), "skill: written");
		assert.equal(lineFor(primary.lines, "rule"), "rule: written");
	} finally {
		s.tmp.cleanup();
	}
});

test("uninstall in trial mode leaves desk's skill and rule alone", async () => {
	const s = setup();
	const deskHome = deskSeam(s.tmp.home);
	const env = { ...s.env, INBOX_DESK_HOME: deskHome };
	try {
		await install({ ...s.opts, env });
		fs.mkdirSync(path.join(s.userHome, ".agents", "skills", "visual-board"), { recursive: true });
		fs.writeFileSync(path.join(s.userHome, ".agents", "skills", "visual-board", "SKILL.md"), "desk\n");
		fs.mkdirSync(path.join(s.userHome, ".claude", "rules"), { recursive: true });
		fs.writeFileSync(path.join(s.userHome, ".claude", "rules", "visual-board.md"), "desk rule\n");
		const { ok, lines } = await uninstall({ ...s.opts, env });
		assert.equal(ok, true, lines.join("\n"));
		assert.equal(lineFor(lines, "skill"), "skill: skipped (trial)");
		assert.equal(lineFor(lines, "rule"), "rule: skipped (trial)");
		assert.equal(fs.readFileSync(path.join(s.userHome, ".agents", "skills", "visual-board", "SKILL.md"), "utf8"), "desk\n");
		assert.equal(fs.readFileSync(path.join(s.userHome, ".claude", "rules", "visual-board.md"), "utf8"), "desk rule\n");
	} finally {
		s.tmp.cleanup();
	}
});

test("doctor checks skill and rule only in primary mode", async () => {
	const s = setup();
	const deskHome = deskSeam(s.tmp.home);
	const env = { ...s.env, INBOX_DESK_HOME: deskHome };
	const configFile = path.join(s.home, "config.json");
	try {
		await install({ ...s.opts, env });
		const trial = await doctor({ ...s.opts, env });
		assert.equal(trial.ok, true, trial.lines.join("\n"));
		assert.equal(trial.lines.some((line) => line.startsWith("skill:")), false, trial.lines.join("\n"));
		assert.equal(trial.lines.some((line) => line.startsWith("rule:")), false, trial.lines.join("\n"));
		assert.equal(trial.lines.some((line) => line.startsWith("takeover:")), false, trial.lines.join("\n"));

		// primary with an active desk and no takeover record is a fail; the record settles it
		const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
		fs.writeFileSync(configFile, JSON.stringify({ ...config, mode: "primary" }));
		const bad = await doctor({ ...s.opts, env });
		assert.equal(bad.ok, false);
		assert.equal(lineFor(bad.lines, "takeover"), "takeover: fail no takeover record and an active desk");
		fs.writeFileSync(path.join(s.home, "takeover.json"), "{}\n");
		const recorded = await doctor({ ...s.opts, env });
		assert.equal(lineFor(recorded.lines, "takeover"), "takeover: ok");
	} finally {
		s.tmp.cleanup();
	}
});

test("tailscale.status parses a Running tailnet and nulls a stopped one", () => {
	const running = fakeTailscale();
	assert.deepEqual(status(running.runner), {
		publicBase: `https://${DNS}:4388`,
		pcTailnetIps: ["100.1.2.3", "fd7a::1"],
		owner: "me@example.com",
		dns: DNS,
	});
	const stopped = fakeTailscale({ running: false });
	assert.deepEqual(status(stopped.runner), { publicBase: null, pcTailnetIps: [], owner: null, dns: null });
	assert.deepEqual(status(() => ({ status: 1, stdout: "", stderr: "not found" })), { publicBase: null, pcTailnetIps: [], owner: null, dns: null });
});

test("tailscale.serveOn and serveOff issue the contracted commands", () => {
	const ts = fakeTailscale();
	serveOn(ts.runner);
	serveOff(ts.runner);
	assert.deepEqual(ts.calls[0], ["serve", "--bg", "--https=4388", PROXY]);
	assert.deepEqual(ts.calls[1], ["serve", "--https=4388", "off"]);
});

test("tailscale.guard accepts a preserved 443 and rejects drift", () => {
	const baseline = { Web: { [`${DNS}:443`]: { Handlers: {} } }, AllowFunnel: {}, TCP: { "443": { TCPForward: "x" } } };
	const after = {
		Web: { [`${DNS}:443`]: { Handlers: {} }, [`${DNS}:4388`]: { Handlers: { "/": { Proxy: PROXY } } } },
		AllowFunnel: {},
		TCP: { "443": { TCPForward: "x" } },
	};
	assert.equal(guard(baseline, after, DNS), true);
	assert.equal(guard(baseline, after, DNS, { proxy: null }), true);
	const webDrift = { ...after, Web: { ...after.Web, [`${DNS}:443`]: { Handlers: { "/": { Proxy: "x" } } } } };
	assert.equal(guard(baseline, webDrift, DNS), false);
	const funnelDrift = { ...after, AllowFunnel: { [`${DNS}:4388`]: true } };
	assert.equal(guard(baseline, funnelDrift, DNS), false);
	const tcpDrift = { ...after, TCP: {} };
	assert.equal(guard(baseline, tcpDrift, DNS), false);
	const proxyDrift = { ...after, Web: { ...after.Web, [`${DNS}:4388`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9" } } } } };
	assert.equal(guard(baseline, proxyDrift, DNS), false);
});
