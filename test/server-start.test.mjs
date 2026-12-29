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
});
