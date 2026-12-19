import { EventEmitter } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closePaneAfterExit, closeTabAfterExit } from "../src/tabclose.mjs";

function fakeSpawn({ code = 0, error = null } = {}) {
	const calls = [];
	const impl = (cmd, args, options) => {
		const child = new EventEmitter();
		calls.push({ cmd, args, options, child });
		process.nextTick(() => {
			if (error) child.emit("error", error);
			else child.emit("close", code);
		});
		return child;
	};
	return { calls, impl };
}

function aliveSequence(values) {
	const queue = [...values];
	return () => (queue.length > 1 ? queue.shift() : queue[0]);
}

const immediate = async () => {};

test("closes the Orca tab once the process exits with the exact argv", async () => {
	const fake = fakeSpawn({ code: 0 });
	const waits = [];
	const result = await closeTabAfterExit({
		pid: 1234,
		terminal: "term_abc-1.2:3",
		orcaPath: "C:/bin/orca.exe",
		isAlive: aliveSequence([true, true, false]),
		wait: async (ms) => { waits.push(ms); },
		spawnImpl: fake.impl,
	});
	assert.equal(result, "closed");
	assert.deepEqual(waits, [200, 200]);
	assert.equal(fake.calls.length, 1);
	assert.equal(fake.calls[0].cmd, "C:/bin/orca.exe");
	assert.deepEqual(fake.calls[0].args, ["terminal", "close", "--terminal", "term_abc-1.2:3", "--tab", "--json"]);
	assert.deepEqual(fake.calls[0].options, { windowsHide: true, stdio: "ignore" });
});

test("still alive past the deadline returns timeout without spawning", async () => {
	const fake = fakeSpawn();
	let waits = 0;
	const result = await closeTabAfterExit({
		pid: 1234,
		terminal: "term_abc",
		orcaPath: "C:/bin/orca.exe",
		isAlive: () => true,
		wait: async () => { waits += 1; },
		spawnImpl: fake.impl,
		intervalMs: 200,
		maxWaitMs: 400,
	});
	assert.equal(result, "timeout");
	assert.equal(waits, 2);
	assert.equal(fake.calls.length, 0);
});

test("rejects a handle with terminal syntax", async () => {
	const fake = fakeSpawn();
	const result = await closeTabAfterExit({
		pid: 1234,
		terminal: "a b",
		orcaPath: "C:/bin/orca.exe",
		isAlive: () => false,
		wait: immediate,
		spawnImpl: fake.impl,
	});
	assert.equal(result, "bad_terminal");
	assert.equal(fake.calls.length, 0);
	for (const bad of ["", "a".repeat(121), "a;b", 'a"b']) {
		assert.equal(await closeTabAfterExit({ pid: 1, terminal: bad, orcaPath: "orca", isAlive: () => false, wait: immediate, spawnImpl: fake.impl }), "bad_terminal");
	}
});

test("non-zero exit or spawn error returns failed", async () => {
	const nonzero = fakeSpawn({ code: 1 });
	assert.equal(await closeTabAfterExit({
		pid: 1234, terminal: "term_abc", orcaPath: "orca",
		isAlive: () => false, wait: immediate, spawnImpl: nonzero.impl,
	}), "failed");
	const erroring = fakeSpawn({ error: new Error("spawn ENOENT") });
	assert.equal(await closeTabAfterExit({
		pid: 1234, terminal: "term_abc", orcaPath: "orca",
		isAlive: () => false, wait: immediate, spawnImpl: erroring.impl,
	}), "failed");
	const throwing = () => { throw new Error("spawn ENOENT"); };
	assert.equal(await closeTabAfterExit({
		pid: 1234, terminal: "term_abc", orcaPath: "orca",
		isAlive: () => false, wait: immediate, spawnImpl: throwing,
	}), "failed");
});

const closeTab = fileURLToPath(new URL("../bin/close-tab.mjs", import.meta.url));

async function runCloseTab(args, env) {
	const child = spawn(process.execPath, [closeTab, ...args], { env, stdio: "ignore", windowsHide: true });
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", resolve);
	});
}

for (const [name, args, result] of [
	["Orca is missing", ["--pid", "2147483646", "--terminal", "term_abc"], "no_orca"],
	["its arguments are invalid", ["--pid", "zero", "--terminal", "term_abc"], "bad_args"],
]) {
	test(`close-tab records why it did not close when ${name}`, async (t) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "close-tab-"));
		t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
		const receipt = path.join(dir, "attempt.close.json");
		const env = { SystemRoot: process.env.SystemRoot, PATH: "", LOCALAPPDATA: dir };
		assert.equal(await runCloseTab([...args, "--receipt", receipt], env), 1);
		assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")), { result });
	});
}

test("closes a herdr pane once the process exits with the exact argv, and refuses anything that is not a pane id", async () => {
	const fake = fakeSpawn({ code: 0 });
	const result = await closePaneAfterExit({ pid: 1234, pane: "w1:p2", herdrPath: "C:\\bin\\herdr.exe", isAlive: aliveSequence([true, false]), wait: immediate, spawnImpl: fake.impl });
	assert.equal(result, "closed");
	assert.deepEqual(fake.calls.map(({ cmd, args, options }) => [cmd, args, options]), [["C:\\bin\\herdr.exe", ["pane", "close", "w1:p2"], { windowsHide: true, stdio: "ignore" }]]);
	assert.equal(await closePaneAfterExit({ pid: 1234, pane: "w1:p2; rm", herdrPath: "x", spawnImpl: fake.impl }), "bad_pane");
});

test("close-tab records why it did not close a herdr pane when herdr is missing", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "close-tab-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const receipt = path.join(dir, "attempt.close.json");
	assert.equal(await runCloseTab(["--pid", "2147483646", "--herdr", "w1:p2", "--receipt", receipt], { SystemRoot: process.env.SystemRoot, PATH: "", LOCALAPPDATA: dir }), 1);
	assert.deepEqual(JSON.parse(fs.readFileSync(receipt, "utf8")), { result: "no_herdr" });
});
