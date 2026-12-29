// #69: a server that cannot be the server leaves before it reads a single thread, and frees the start lock it took.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { START_LOCK } from "../src/launch.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, "..", "src", "server.mjs");
const WITNESS = pathToFileURL(path.join(HERE, "helpers", "thread-read-witness.mjs")).href;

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
// the witness preload records each directory the server reads under data/threads
const readThreads = (home) => fs.existsSync(path.join(home, "threads-read"));

test("a server started while a busy server holds the port leaves at once and frees the start lock it took", async (t) => {
	const tmp = makeTmpHome("inbox-start-port-");
	// accepts connections, never answers HTTP: the listening server is busy
	const busy = net.createServer((socket) => socket.destroy());
	const port = await listening(busy);
	writeConfig(tmp.home, port);
	fs.writeFileSync(path.join(tmp.home, "server.json"), JSON.stringify({ v: 1, name: "omo-inbox", port, pid: process.pid }));
	const run = startServer(tmp.home);
	t.after(async () => {
		await run.stop();
		await new Promise((resolve) => busy.close(resolve));
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 0);
	const log = logOf(tmp.home);
	assert.match(log, new RegExp(`port ${port} is held by server pid ${process.pid}; this copy exits`));
	assert.doesNotMatch(log, /listening on/);
	assert.equal(readThreads(tmp.home), false, "it read no thread");
	assert.equal(fs.existsSync(path.join(tmp.home, START_LOCK)), false, "the start lock it took is gone");
});

test("a server started while another one is still starting leaves at once and leaves that one's lock alone", async (t) => {
	const tmp = makeTmpHome("inbox-start-lock-");
	writeConfig(tmp.home, await freePort());
	const lock = JSON.stringify({ pid: process.pid, startedMs: Date.now() });
	fs.writeFileSync(path.join(tmp.home, START_LOCK), lock);
	const run = startServer(tmp.home);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, 0);
	assert.match(logOf(tmp.home), new RegExp(`server pid ${process.pid} is starting; this copy exits`));
	assert.equal(readThreads(tmp.home), false, "it read no thread");
	assert.equal(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8"), lock);
});

test("a server takes over the start lock of the launcher that started it", async (t) => {
	const tmp = makeTmpHome("inbox-start-adopt-");
	writeConfig(tmp.home, await freePort());
	const startedMs = Date.now();
	fs.writeFileSync(path.join(tmp.home, START_LOCK), JSON.stringify({ pid: process.pid, startedMs }));
	const run = startServer(tmp.home, ["--launched-by", String(process.pid)]);
	t.after(async () => {
		await run.stop();
		tmp.cleanup();
	});
	assert.equal(await run.outcome, "listened");
	assert.equal(readThreads(tmp.home), true, "the witness sees a server that reads its threads");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp.home, START_LOCK), "utf8")), { pid: run.child.pid, startedMs });
});
