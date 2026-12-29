import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { homeDir } from "../src/paths.mjs";
import { SERVER_NODE_ARGS, START_LOCK, claimStart, launchServer, startingServer } from "../src/launch.mjs";

function fakeSpawn(plan) {
	const calls = [];
	const impl = (cmd, args, options) => {
		const call = { cmd, args, options };
		calls.push(call);
		const step = plan(call, calls.length) ?? {};
		const child = new EventEmitter();
		child.pid = step.pid;
		child.stdout = new EventEmitter();
		child.stderr = new EventEmitter();
		child.kill = () => {
			call.killed = true;
		};
		child.unref = () => {
			call.unrefed = true;
		};
		if (step.error !== undefined) {
			process.nextTick(() => child.emit("error", step.error));
		}
		if (step.close !== undefined) {
			process.nextTick(() => {
				if (step.out !== undefined) child.stdout.emit("data", step.out);
				child.emit("close", step.close);
			});
		}
		return child;
	};
	return { impl, calls };
}

test("an OMO_INBOX_ env key keeps the plain detached spawn with the server node args", async () => {
	const tmp = makeTmpHome();
	try {
		const env = { OMO_INBOX_HOME: tmp.home };
		const fake = fakeSpawn(() => ({ pid: 4321 }));
		const result = await launchServer({ env, platform: "win32", spawnImpl: fake.impl });
		assert.equal(result.via, "spawn");
		assert.equal(result.pid, 4321);
		assert.equal(fake.calls.length, 1);
		const [call] = fake.calls;
		assert.equal(call.cmd, process.execPath);
		assert.deepEqual(call.args, [...SERVER_NODE_ARGS, path.join(tmp.home, "app", "src", "server.mjs"), "--launched-by", String(process.pid)]);
		assert.equal(call.options.detached, true);
		assert.equal(call.options.stdio, "ignore");
		assert.equal(call.options.windowsHide, true);
		assert.equal(call.options.cwd, homeDir(env));
		assert.equal(call.options.env, env);
		assert.equal(call.unrefed, true);
	} finally {
		tmp.cleanup();
	}
});

test("win32 without INBOX_/OMO_INBOX_ env creates the process through WMI", async () => {
	const tmp = makeTmpHome();
	try {
		const fake = fakeSpawn(() => ({ out: "0 1234\n", close: 0 }));
		const env = {};
		const result = await launchServer({ env, platform: "win32", home: tmp.home, spawnImpl: fake.impl });
		assert.deepEqual(result, { via: "wmi", pid: 1234 });
		assert.equal(fake.calls.length, 1);
		const [call] = fake.calls;
		assert.equal(call.cmd, "powershell.exe");
		assert.deepEqual(call.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
		assert.match(call.args[3], /INBOX_LAUNCH_CMD/);
		assert.match(call.args[3], /Win32_Process/);
		assert.match(call.options.env.INBOX_LAUNCH_CMD, /--max-semi-space-size=1/);
		assert.match(call.options.env.INBOX_LAUNCH_CMD, /--max-old-space-size=1024/);
		assert.match(call.options.env.INBOX_LAUNCH_CMD, new RegExp(`server\\.mjs"? --launched-by ${process.pid}$`));
		assert.equal(call.options.env.INBOX_LAUNCH_CWD, tmp.home);
	} finally {
		tmp.cleanup();
	}
});

test("a WMI failure falls back to the plain spawn and reports wmiError", async () => {
	const tmp = makeTmpHome();
	try {
		const fake = fakeSpawn((call) => (call.cmd === "powershell.exe" ? { out: "9 0\n", close: 0 } : { pid: 777 }));
		const env = {};
		const result = await launchServer({ env, platform: "win32", home: tmp.home, spawnImpl: fake.impl });
		assert.equal(result.via, "spawn");
		assert.equal(result.pid, 777);
		assert.equal(typeof result.wmiError, "string");
		assert.equal(fake.calls.length, 2);
		assert.equal(fake.calls[1].cmd, process.execPath);
		assert.deepEqual(fake.calls[1].args.slice(0, SERVER_NODE_ARGS.length), SERVER_NODE_ARGS);
		assert.equal(fake.calls[1].options.detached, true);
		assert.equal(fake.calls[1].options.cwd, tmp.home);
	} finally {
		tmp.cleanup();
	}
});

test("a child 'error' event stays caught and the spawn result still resolves", async () => {
	const tmp = makeTmpHome();
	try {
		const fake = fakeSpawn(() => ({ pid: 55, error: new Error("spawn boom") }));
		const result = await launchServer({ env: {}, home: tmp.home, platform: "linux", spawnImpl: fake.impl });
		assert.equal(result.via, "spawn");
		assert.equal(result.pid, 55);
		await new Promise((resolve) => setImmediate(resolve));
	} finally {
		tmp.cleanup();
	}
});

test("a child 'error' event is appended to <home>/logs/launch.log", async () => {
	const tmp = makeTmpHome();
	try {
		const env = { OMO_INBOX_HOME: tmp.home };
		const fake = fakeSpawn(() => ({ pid: 55, error: new Error("spawn boom") }));
		const result = await launchServer({ env, platform: "linux", spawnImpl: fake.impl });
		assert.equal(result.via, "spawn");
		await new Promise((resolve) => setImmediate(resolve));
		const log = fs.readFileSync(path.join(tmp.home, "logs", "launch.log"), "utf8");
		assert.match(log, /spawn boom/);
	} finally {
		tmp.cleanup();
	}
});

test("a non-win32 platform uses the plain spawn without powershell", async () => {
	const tmp = makeTmpHome();
	try {
		const fake = fakeSpawn(() => ({ pid: 99 }));
		const script = "/srv/inbox/src/server.mjs";
		const result = await launchServer({ env: {}, home: tmp.home, platform: "linux", script, spawnImpl: fake.impl });
		assert.equal(result.via, "spawn");
		assert.equal(fake.calls.length, 1);
		assert.equal(fake.calls[0].cmd, process.execPath);
		assert.deepEqual(fake.calls[0].args, [...SERVER_NODE_ARGS, script, "--launched-by", String(process.pid)]);
	} finally {
		tmp.cleanup();
	}
});

// #66: every session finds the server down while it reads its threads; only the first launch may start one.
test("launches while a server is starting start nothing and name the starting pid", async () => {
	const tmp = makeTmpHome();
	try {
		const env = { OMO_INBOX_HOME: tmp.home };
		const fake = fakeSpawn(() => ({ pid: 4321 }));
		const isAlive = (pid) => pid === 4321 || pid === process.pid;
		const results = await Promise.all([1, 2, 3, 4].map(() => launchServer({ env, platform: "win32", spawnImpl: fake.impl, isAlive })));
		assert.equal(fake.calls.length, 1);
		assert.deepEqual(results[0], { via: "spawn", pid: 4321 });
		for (const result of results.slice(1)) assert.deepEqual(result, { via: "starting", pid: process.pid }, "the launcher holds the lock until the server's pid is known");
		const lock = JSON.parse(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8"));
		assert.equal(lock.pid, 4321);
		assert.deepEqual(await launchServer({ env, platform: "win32", spawnImpl: fake.impl, isAlive }), { via: "starting", pid: 4321 });
		assert.equal(fake.calls.length, 1);
		assert.deepEqual(startingServer(tmp.home, { isAlive }), { pid: 4321, startedMs: lock.startedMs });
	} finally {
		tmp.cleanup();
	}
});

test("the start lock is taken over once its server listens, its pid is gone or it is 10 minutes old", async () => {
	const tmp = makeTmpHome();
	try {
		const env = { OMO_INBOX_HOME: tmp.home };
		let nextPid = 100;
		const fake = fakeSpawn(() => ({ pid: ++nextPid }));
		let clock = 1_000_000;
		const now = () => clock;
		const dead = new Set();
		const isAlive = (pid) => !dead.has(pid);
		const launch = () => launchServer({ env, platform: "linux", spawnImpl: fake.impl, now, isAlive });
		assert.deepEqual(await launch(), { via: "spawn", pid: 101 });
		assert.deepEqual(await launch(), { via: "starting", pid: 101 });
		fs.writeFileSync(path.join(tmp.home, "server.json"), JSON.stringify({ v: 1, name: "omo-inbox", port: 4387, pid: 101 }));
		assert.deepEqual(await launch(), { via: "spawn", pid: 102 }, "a server that listens no longer holds the lock");
		dead.add(102);
		assert.deepEqual(await launch(), { via: "spawn", pid: 103 }, "a dead starter frees the lock");
		clock += 10 * 60_000 - 1;
		assert.deepEqual(await launch(), { via: "starting", pid: 103 });
		clock += 1;
		assert.deepEqual(await launch(), { via: "spawn", pid: 104 }, "a lock 10 minutes old is stale");
		assert.equal(fake.calls.length, 4);
	} finally {
		tmp.cleanup();
	}
});

test("a start lock with no readable owner holds launches for 10 s, and a launch that fails gives the lock back", async () => {
	const tmp = makeTmpHome();
	try {
		const env = { OMO_INBOX_HOME: tmp.home };
		const lock = path.join(tmp.home, START_LOCK);
		fs.writeFileSync(lock, "");
		const written = 1_700_000_000_000;
		fs.utimesSync(lock, written / 1000, written / 1000);
		const fake = fakeSpawn(() => ({ pid: 4321 }));
		const at = (ms) => launchServer({ env, platform: "linux", spawnImpl: fake.impl, now: () => ms, isAlive: () => true });
		assert.deepEqual(await at(written + 9_999), { via: "starting", pid: null });
		assert.equal(fake.calls.length, 0);
		assert.deepEqual(await at(written + 10_000), { via: "spawn", pid: 4321 });
		fs.rmSync(lock);
		await assert.rejects(launchServer({ env: { OMO_INBOX_HOME: tmp.home, PATH: "" }, platform: "win32", execPath: "C:/omo/omo.exe", spawnImpl: fake.impl }), /Node executable not found/);
		assert.equal(fs.existsSync(lock), false, "a launch that never started a server leaves no lock behind");
	} finally {
		tmp.cleanup();
	}
});

// #69 review: the started server reads the lock while its launcher hands it over, and must find one of the two.
test("a reader never finds the start lock empty while the launcher hands it to its server or the server takes it over", async () => {
	const tmp = makeTmpHome();
	const lock = path.join(tmp.home, START_LOCK);
	const { writeFileSync, renameSync } = fs;
	const seen = [];
	const look = () => seen.push(startingServer(tmp.home, { isAlive: () => true })?.pid);
	// every change of the lock is looked at in its worst moment: a write between its truncation and its text
	fs.writeFileSync = (file, data, ...rest) => {
		if (file !== lock) return writeFileSync(file, data, ...rest);
		writeFileSync(file, "");
		look();
		return writeFileSync(file, data, ...rest);
	};
	fs.renameSync = (from, to) => {
		if (to !== lock) return renameSync(from, to);
		look();
		renameSync(from, to);
		look();
	};
	try {
		const fake = fakeSpawn(() => ({ pid: 4321 }));
		assert.deepEqual(await launchServer({ env: { OMO_INBOX_HOME: tmp.home }, platform: "linux", spawnImpl: fake.impl }), { via: "spawn", pid: 4321 });
		fs.writeFileSync = writeFileSync;
		writeFileSync(lock, JSON.stringify({ pid: process.pid, startedMs: Date.now() }));
		fs.writeFileSync = (file, data, ...rest) => {
			if (file !== lock) return writeFileSync(file, data, ...rest);
			writeFileSync(file, "");
			look();
			return writeFileSync(file, data, ...rest);
		};
		assert.equal(claimStart(tmp.home, { pid: 4321, adopt: [4321, process.pid], isAlive: () => true }), null, "the server takes its launcher's lock over");
	} finally {
		fs.writeFileSync = writeFileSync;
		fs.renameSync = renameSync;
		tmp.cleanup();
	}
	for (const pid of seen) assert.ok(pid === process.pid || pid === 4321, `a reader found the lock naming ${pid}`);
	assert.ok(seen.length >= 2, `the lock was looked at ${seen.length} times`);
});

// #69 review: claimers that read one stale lock at once; only one may go on to start a server.
test("a stale start lock is taken over by one claimer only, however their steps interleave", () => {
	const tmp = makeTmpHome();
	const lock = path.join(tmp.home, START_LOCK);
	const claim = (pid) => claimStart(tmp.home, { pid, adopt: [pid], isAlive: (p) => p !== 99 });
	fs.writeFileSync(lock, JSON.stringify({ pid: 99, startedMs: Date.now() }));
	const { renameSync } = fs;
	const results = {};
	// B claims once A has judged the lock stale and is about to move or replace it; C claims right after
	fs.renameSync = (from, to) => {
		fs.renameSync = renameSync;
		results.B = claim(102);
		renameSync(from, to);
		results.C = claim(103);
	};
	try {
		results.A = claim(101);
		const proceeded = Object.entries(results).filter(([, holder]) => holder === null).map(([name]) => name);
		assert.equal(proceeded.length, 1, `claimers that may start: ${proceeded.join(", ")}`);
		assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).pid, { A: 101, B: 102, C: 103 }[proceeded[0]], "the lock names the one that goes on");
	} finally {
		fs.renameSync = renameSync;
		tmp.cleanup();
	}
});

test("a live organization session's own variables never reach a server it starts, and alone keep the WMI launch", async () => {
	const tmp = makeTmpHome();
	try {
		const fake = fakeSpawn(() => ({ out: "0 1234\n", close: 0 }));
		const env = { inbox_org_exit_when_settled: "1", INBOX_ORG_OUTCOME: "C:/x/s.a1.outcome.json", PATH: "C:/bin" };
		assert.deepEqual(await launchServer({ env, platform: "win32", home: tmp.home, spawnImpl: fake.impl }), { via: "wmi", pid: 1234 });
		assert.deepEqual(Object.keys(fake.calls[0].options.env).filter((key) => /^INBOX_ORG_/i.test(key)), []);
		const plain = fakeSpawn(() => ({ pid: 4321 }));
		await launchServer({ env: { ...env, OMO_INBOX_HOME: tmp.home }, platform: "win32", spawnImpl: plain.impl, isAlive: () => false });
		assert.deepEqual(Object.keys(plain.calls[0].options.env).filter((key) => /^INBOX_ORG_/i.test(key)), []);
	} finally {
		tmp.cleanup();
	}
});
