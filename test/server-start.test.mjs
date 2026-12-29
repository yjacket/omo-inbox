// #69: the port decides which copy is the server; one that cannot bind it leaves before it reads a single thread.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { START_LOCK } from "../src/launch.mjs";
import { safeSegment } from "../src/paths.mjs";
import { createServer } from "../src/server.mjs";
import { createThreads } from "../src/threads.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "src", "server.mjs");
const WITNESS = pathToFileURL(path.join(HERE, "helpers", "thread-read-witness.mjs")).href;
const WEB = path.join(HERE, "..", "web");

async function listening(server) {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return server.address().port;
}

async function freePort() {
	const probe = net.createServer();
	const port = await listening(probe);
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

function serverJsonPid(home) {
	try {
		return JSON.parse(fs.readFileSync(path.join(home, "server.json"), "utf8")).pid;
	} catch {
		return null;
	}
}

/**
 * Start `node src/server.mjs` on `home`; `outcome` is its exit code, or "listened" once server.json names it.
 * The watch is set before the spawn, so neither event can be missed. `stop` ends a server that is still running.
 */
function startServer(home, args = []) {
	let child;
	const outcome = new Promise((resolve) => {
		const watcher = fs.watch(home, () => {
			if (serverJsonPid(home) !== child?.pid) return;
			watcher.close();
			resolve("listened");
		});
		child = spawn(process.execPath, ["--import", WITNESS, SERVER, ...args], {
			env: { ...process.env, OMO_INBOX_HOME: home, INBOX_TEST_WITNESS: path.join(home, "threads-read") },
			stdio: "ignore",
			windowsHide: true,
		});
		child.once("exit", (code) => {
			watcher.close();
			resolve(code);
		});
	});
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill();
		await exited;
	};
	return { child, outcome, stop };
}

function writeConfig(home, port) {
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ v: 1, port, publicBase: null, pcTailnetIps: [], owner: null }));
}

const logOf = (home) => fs.readFileSync(path.join(home, "logs", "server.log"), "utf8");
// the witness preload records the pid of every server that reads a directory under data/threads
const readThreads = (home) => {
	const file = path.join(home, "threads-read");
	return new Set(fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((line) => Number(line.split(" ")[0])) : []);
};

// accepts connections, never answers HTTP: a server busy reading its threads
async function busyPort(t) {
	const busy = net.createServer((socket) => socket.destroy());
	const port = await listening(busy);
	t.after(() => new Promise((resolve) => busy.close(resolve)));
	return port;
}

test("a server started while a server holds the port leaves at once, reads no thread and removes its launcher's lock", async (t) => {
	const tmp = makeTmpHome("inbox-start-port-");
	const port = await busyPort(t);
	writeConfig(tmp.home, port);
	fs.writeFileSync(path.join(tmp.home, "server.json"), JSON.stringify({ v: 1, name: "omo-inbox", port, pid: process.pid }));
	// the launcher (this test process) took the lock for the copy it starts
	fs.writeFileSync(path.join(tmp.home, START_LOCK), JSON.stringify({ pid: process.pid, startedMs: Date.now() }));
	const run = startServer(tmp.home, ["--launched-by", String(process.pid)]);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 0);
	const log = logOf(tmp.home);
	assert.match(log, new RegExp(`port ${port} is held by server pid ${process.pid}; this copy exits`));
	assert.doesNotMatch(log, /listening on/);
	assert.equal(readThreads(tmp.home).size, 0, "it read no thread");
	assert.equal(fs.existsSync(path.join(tmp.home, START_LOCK)), false, "the lock its launcher took for it is gone");
});

test("a server started while another one holds the port and is still reading its threads leaves at once and leaves that one's lock alone", async (t) => {
	const tmp = makeTmpHome("inbox-start-lock-");
	writeConfig(tmp.home, await busyPort(t));
	const lock = JSON.stringify({ pid: process.pid, startedMs: Date.now() });
	fs.writeFileSync(path.join(tmp.home, START_LOCK), lock);
	const run = startServer(tmp.home);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 0);
	assert.match(logOf(tmp.home), new RegExp(`is held by server pid ${process.pid}, still starting; this copy exits`));
	assert.equal(readThreads(tmp.home).size, 0, "it read no thread");
	assert.equal(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8"), lock);
});

test("a server that binds the port names itself in the start lock its launcher took, then reads its threads", async (t) => {
	const tmp = makeTmpHome("inbox-start-adopt-");
	writeConfig(tmp.home, await freePort());
	fs.writeFileSync(path.join(tmp.home, START_LOCK), JSON.stringify({ pid: process.pid, startedMs: Date.now() }));
	const run = startServer(tmp.home, ["--launched-by", String(process.pid)]);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, "listened");
	assert.deepEqual([...readThreads(tmp.home)], [run.child.pid], "the witness sees the server read its threads");
	assert.equal(JSON.parse(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8")).pid, run.child.pid);
	const bound = JSON.parse(fs.readFileSync(path.join(tmp.home, "server-bound.json"), "utf8"));
	assert.deepEqual([bound.pid, bound.port], [run.child.pid, JSON.parse(fs.readFileSync(path.join(tmp.home, "config.json"), "utf8")).port]);
});

// #71: a launcher may remove the start lock of a server that is still reading (releaseStart, or a stale-lock takeover),
// and that server may fail to rewrite it; server-bound.json, which only the port's holder writes, still names it.
test("a server started beside one that holds the port and is still reading leaves at once from server-bound.json when no start lock is left", async (t) => {
	const tmp = makeTmpHome("inbox-start-bound-");
	const port = await busyPort(t);
	writeConfig(tmp.home, port);
	fs.writeFileSync(path.join(tmp.home, "server-bound.json"), JSON.stringify({ pid: process.pid, port, boundMs: Date.now() }));
	const run = startServer(tmp.home);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 0);
	assert.match(logOf(tmp.home), new RegExp(`port ${port} is held by server pid ${process.pid}, still starting; this copy exits`));
	assert.equal(readThreads(tmp.home).size, 0, "it read no thread");
	assert.equal(fs.existsSync(path.join(tmp.home, START_LOCK)), false);
});

// #69 review 3: a port freed while a request it took can still write lets the next server write the same seq.
test("a server shutting down keeps its port until no request it took can still write, and a body that comes after writes nothing", async (t) => {
	const tmp = makeTmpHome("inbox-close-");
	const bound = http.createServer();
	const port = await listening(bound);
	const server = createServer({ home: tmp.home, webDir: WEB, port, config: { v: 1, port, publicBase: null, pcTailnetIps: [], owner: null }, httpServer: bound });
	await server.listen();
	const socket = net.connect(port, "127.0.0.1");
	socket.on("error", () => {});
	t.after(async () => {
		socket.destroy();
		await server.close();
		tmp.cleanup();
	});
	// the server has the request once its headers are in; its body is not complete yet
	const taken = new Promise((resolve) => bound.once("request", resolve));
	const body = JSON.stringify({ source: "terminal-input" });
	socket.write(`POST /api/threads/s1/activity HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nx-inbox: 1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 5)}`);
	await taken;
	const closed = server.close();
	socket.write(body.slice(5));
	await closed;
	const events = path.join(tmp.home, "data", "threads", safeSegment("s1"), "events");
	assert.deepEqual(fs.existsSync(events) ? fs.readdirSync(events) : [], [], "the request wrote an event while or after the port was given up");
	const again = net.createServer();
	await new Promise((resolve, reject) => again.once("error", reject).listen(port, "127.0.0.1", resolve));
	await new Promise((resolve) => again.close(resolve));
});

function deferred() {
	let resolve;
	const promise = new Promise((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

// Timers the test fires itself: `run(maxMs)` fires those set for at most maxMs, `run()` every one still armed.
function manualTimers() {
	const armed = new Map();
	let next = 0;
	return {
		setTimer: (fn, ms) => {
			next += 1;
			armed.set(next, { fn, ms });
			return next;
		},
		clearTimer: (id) => armed.delete(id),
		run(maxMs = Infinity) {
			const due = [...armed].filter(([, timer]) => timer.ms <= maxMs);
			for (const [id] of due) armed.delete(id);
			for (const [, timer] of due) timer.fn();
			return due.length;
		},
	};
}

// Bind `port` the way the next server would: resolves once bound (then closed again), rejects with EADDRINUSE while held.
function bindOnce(port) {
	return new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
	});
}

const eventsOf = (home, sid) => {
	const dir = path.join(home, "data", "threads", safeSegment(sid), "events");
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
};

// `held` are the deferreds the test holds work on: a failed assertion must not leave close() waiting on them.
async function closingServer(t, tmp, options = {}, held = []) {
	const bound = http.createServer();
	const port = await listening(bound);
	const server = createServer({ home: tmp.home, webDir: WEB, port, config: { v: 1, port, publicBase: null, pcTailnetIps: [], owner: null }, httpServer: bound, ...options });
	await server.listen();
	t.after(async () => {
		for (const gate of held) gate.resolve();
		await server.close();
		tmp.cleanup();
	});
	return { server, port, bound, base: `http://127.0.0.1:${port}` };
}

const post = (base, route, body = {}) => fetch(base + route, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" }, body: JSON.stringify(body) });

// #71: work no request drives (a push being sent, the stall watchdog) must not write after the port is free.
test("a server shutting down keeps its port while a push it is sending can still mark its item, and no timer it set writes once it closed", async (t) => {
	const tmp = makeTmpHome("inbox-close-push-");
	// an open episode of a live session: the server arms its stall watchdog when it listens
	const seeded = createThreads({ home: tmp.home });
	seeded.createItem("s1", { kind: "progress", policy: "fyi", meta: { episode: { key: "e:s1:1", opener: 1 } } });
	fs.writeFileSync(path.join(tmp.home, "data", "live.json"), JSON.stringify({ s1: Date.now() }));
	const sending = deferred();
	const sent = deferred();
	const pusher = { publicKey: "k", subscribe() {}, unsubscribe() {}, list: () => [], notifyOne: async () => ({ delivered: true }), notify: () => (sent.resolve(), sending.promise) };
	const timers = manualTimers();
	const { server, port, base } = await closingServer(t, tmp, { pusher, setTimer: timers.setTimer, clearTimer: timers.clearTimer }, [sending]);
	const res = await post(base, "/api/threads/s2/items", { kind: "question", policy: "needs-you", raw: { text: "어떻게 할까요?" } });
	assert.equal(res.status, 200);
	// the push hold-off and the summary wait are short timers; the stall watchdog is an hour away
	for (let round = 0; round < 5 && timers.run(10 * 60_000) > 0; round++);
	await sent.promise;
	const closed = server.close();
	await assert.rejects(bindOnce(port), { code: "EADDRINUSE" }, "the port was given up while a push could still mark its item");
	sending.resolve([]);
	await closed;
	assert.ok(eventsOf(tmp.home, "s2").some((name) => name.endsWith("-pushed.json")), "the push marked its item before the port went");
	const before = [eventsOf(tmp.home, "s1"), eventsOf(tmp.home, "s2")];
	timers.run();
	assert.deepEqual([eventsOf(tmp.home, "s1"), eventsOf(tmp.home, "s2")], before, "a timer wrote after the server closed");
	assert.throws(() => server.threads.activity("s1", "agent-start"), { code: "closing" });
	await bindOnce(port);
});

// #71: a next-action computation a request started settles before the port goes, not after.
test("a server shutting down keeps its port until a next-action computation it started has settled", async (t) => {
	const tmp = makeTmpHome("inbox-close-next-");
	const reached = deferred();
	const hold = deferred();
	const { server, port, base } = await closingServer(t, tmp, {
		onNextComputed: () => {
			reached.resolve();
			return hold.promise;
		},
	}, [hold]);
	const res = await post(base, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", raw: { text: "끝났습니다" } });
	assert.equal(res.status, 200);
	await reached.promise;
	const closed = server.close();
	await assert.rejects(bindOnce(port), { code: "EADDRINUSE" }, "the port was given up while a next computation was still running");
	hold.resolve();
	await closed;
	await bindOnce(port);
});

// #71 review: work that never ends (a remote fetch with no deadline) must not hold the port past drainMs; it can no
// longer write a thread once the port is free.
test("a server shutting down gives up its port after drainMs when work never settles, and that work can no longer write", async (t) => {
	const tmp = makeTmpHome("inbox-close-cap-");
	const reached = deferred();
	const timers = manualTimers();
	const { server, port, base } = await closingServer(t, tmp, {
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		drainMs: 5000,
		onNextComputed: () => {
			reached.resolve();
			return new Promise(() => {});
		},
	});
	const res = await post(base, "/api/threads/s1/items", { kind: "turn", policy: "needs-you", raw: { text: "끝났습니다" } });
	assert.equal(res.status, 200);
	await reached.promise;
	const closed = server.close();
	await assert.rejects(bindOnce(port), { code: "EADDRINUSE" }, "the port went before drainMs");
	// the drain cap is the only timer of that length: firing it ends the wait
	assert.ok(timers.run(5000) >= 1);
	await closed;
	await bindOnce(port);
	assert.throws(() => server.threads.activity("s1", "agent-start"), { code: "closing" });
	assert.match(fs.readFileSync(path.join(tmp.home, "logs", "server.log"), "utf8"), /shutdown: work still running after 5000 ms can no longer write threads/);
});

// #73: shutdown cancels the timers first and then waits for the requests it is handling; one of them created an item
// and armed its push again, so the closed server still pushed.
test("a request still being handled when shutdown begins arms no timer, so a closed server pushes nothing", async (t) => {
	const tmp = makeTmpHome("inbox-close-rearm-");
	const timers = manualTimers();
	const pushed = [];
	const pusher = { publicKey: "k", subscribe() {}, unsubscribe() {}, list: () => [], notifyOne: async () => ({ delivered: true }), notify: async (message) => (pushed.push(message), []) };
	const { server, bound, base } = await closingServer(t, tmp, { pusher, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
	let closed = null;
	// shutdown begins the moment the request's body is in, before its handler goes on to create the item
	bound.once("request", (req) => req.once("end", () => (closed = server.close())));
	const res = await post(base, "/api/threads/s1/items", { kind: "question", policy: "needs-you", raw: { text: "어떻게 할까요?" } });
	assert.equal(res.status, 200);
	assert.ok(closed, "shutdown began while the request was handled");
	await closed;
	assert.deepEqual(server.scheduler.pending(), [], "a timer was armed after shutdown began");
	for (let round = 0; round < 3; round++) timers.run();
	assert.deepEqual(pushed, []);
});

// #73: proposals and drafts are written beside the next server just like threads, so they are sealed with them.
test("a server that has shut down takes no more proposal or draft writes", async (t) => {
	const tmp = makeTmpHome("inbox-close-store-");
	const { server } = await closingServer(t, tmp);
	await server.close();
	assert.throws(() => server.store.reply("260101-abcd", { text: "늦은 답" }), { code: "closing" });
	assert.throws(() => server.store.saveDraft("260101-abcd", { base: 0, rev: 1 }), { code: "closing" });
});

// #71 (gate review 4 of #70 checked this by hand): a complete request still being handled holds the port; new ones get 503.
test("a server shutting down answers a new request 503 and keeps its port until a complete request it is handling has answered", async (t) => {
	const tmp = makeTmpHome("inbox-close-held-");
	createThreads({ home: tmp.home }).createItem("s1", { kind: "question", policy: "needs-you" });
	const reached = deferred();
	const launched = deferred();
	const reopener = {
		reopen: () => {
			reached.resolve();
			return launched.promise;
		},
		launch: async () => ({ ok: false, error: "launch_failed" }),
	};
	const { server, port, base } = await closingServer(t, tmp, { reopener }, [{ resolve: () => launched.resolve({ ok: false, error: "launch_failed" }) }]);
	const handled = post(base, "/api/threads/s1/reopen");
	await reached.promise;
	const closed = server.close();
	const late = await fetch(`${base}/api/health`);
	assert.equal(late.status, 503);
	assert.deepEqual(await late.json(), { error: "closing" });
	await assert.rejects(bindOnce(port), { code: "EADDRINUSE" });
	launched.resolve({ ok: true, via: "wt" });
	const answer = await handled;
	assert.equal(answer.status, 200);
	assert.deepEqual(await answer.json(), { ok: true, via: "wt" });
	await closed;
	await bindOnce(port);
});

test("a server whose config port is 0 leaves without reading threads: every copy would get a port of its own", async (t) => {
	const tmp = makeTmpHome("inbox-start-zero-");
	writeConfig(tmp.home, 0);
	const run = startServer(tmp.home);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 1);
	assert.match(logOf(tmp.home), /config port 0 is not a fixed port 1-65535; this copy exits/);
	assert.equal(readThreads(tmp.home).size, 0, "it read no thread");
});

test("a copy beside a foreign process on the port exits 3 even while its own launcher holds the start lock", async (t) => {
	const tmp = makeTmpHome("inbox-start-foreign-");
	const foreign = http.createServer((req, res) => res.end(JSON.stringify({ ok: true, name: "other" })));
	const port = await listening(foreign);
	t.after(() => new Promise((resolve) => foreign.close(resolve)));
	writeConfig(tmp.home, port);
	fs.writeFileSync(path.join(tmp.home, START_LOCK), JSON.stringify({ pid: process.pid, startedMs: Date.now() }));
	const run = startServer(tmp.home, ["--launched-by", String(process.pid)]);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 3);
	assert.match(logOf(tmp.home), new RegExp(`port ${port} is held by another process`));
	assert.equal(fs.existsSync(path.join(tmp.home, START_LOCK)), false, "the lock its launcher took for it is gone");
});

test("of three servers started at once on one home, one reads its threads and listens and the other two leave without reading", async (t) => {
	const tmp = makeTmpHome("inbox-start-three-");
	writeConfig(tmp.home, await freePort());
	const runs = [startServer(tmp.home), startServer(tmp.home), startServer(tmp.home)];
	t.after(async () => {
		for (const run of runs) await run.stop();
		tmp.cleanup();
	});
	const outcomes = await Promise.all(runs.map((run) => run.outcome));
	const winners = runs.filter((run, at) => outcomes[at] === "listened");
	assert.equal(winners.length, 1, `outcomes ${outcomes}`);
	assert.deepEqual(outcomes.filter((outcome) => outcome !== "listened"), [0, 0]);
	assert.deepEqual([...readThreads(tmp.home)], [winners[0].child.pid], "only the server that listens read threads");
	const log = logOf(tmp.home);
	for (const run of runs.filter((run) => run !== winners[0])) assert.match(log, new RegExp(`server pid ${run.child.pid} exit code 0`));
	assert.equal((log.match(/this copy exits/g) ?? []).length, 2, log);
	assert.equal(JSON.parse(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8")).pid, winners[0].child.pid);
	assert.equal(JSON.parse(fs.readFileSync(path.join(tmp.home, "server-bound.json"), "utf8")).pid, winners[0].child.pid);
});
