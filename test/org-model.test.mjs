// Organization model seam (plan todo 25): fake spawn, injected timers and clock, no real model or wall clock.
// Run: node --test test/org-model.test.mjs
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { DEFAULT_FAST, GUARD_FLAGS, createOrgModel } from "../src/org-model.mjs";

// The contract's exact flags: pinned here so a loosened GUARD_FLAGS fails this file, not silently follows it.
const FLAGS = ["--no-session", "-ne", "-ns", "-nc", "--no-tools"];
const SONNET = DEFAULT_FAST[0];
const LUNA = DEFAULT_FAST[1];
const ENV = { PATH: path.join("C:", "fake-bin") };
const EXISTS = () => true;

function fakeSpawn(plan) {
	const calls = [];
	const impl = (cmd, args, options) => {
		const call = { cmd, args, options };
		calls.push(call);
		const step = plan(call, calls.length) ?? {};
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.kill = () => {
			call.killed = true;
		};
		if (step.error !== undefined) process.nextTick(() => child.emit("error", step.error));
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

function fakeTimers() {
	const timers = [];
	let next = 1;
	return {
		timers,
		setTimer(fn, ms) {
			const timer = { id: next++, fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer(timer) {
			if (timer) timer.cleared = true;
		},
	};
}

function model(overrides = {}) {
	return createOrgModel({ env: ENV, exists: EXISTS, tmpDir: "", log: () => {}, ...overrides });
}

test("complete runs one tool-less omo run on the attached file and returns its text", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const logs = [];
		const spawn = fakeSpawn(() => ({ close: 0, out: "  hello from the model  " }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home, log: (line) => logs.push(line) });
		const result = await seam.complete({ purpose: "intake", system: "SYSTEM TEXT", prompt: "PROMPT TEXT", models: [SONNET] });
		assert.deepEqual(GUARD_FLAGS, FLAGS);
		assert.deepEqual(result, { ok: true, text: "hello from the model", model: SONNET });
		assert.equal(spawn.calls.length, 1);
		const call = spawn.calls[0];
		for (const flag of FLAGS) assert.ok(call.args.includes(flag), `argv is missing ${flag}`);
		assert.ok(call.args.includes("-p"));
		assert.equal(call.args[call.args.indexOf("--model") + 1], SONNET);
		assert.equal(call.args[call.args.indexOf("--thinking") + 1], "low");
		const attached = call.args.find((arg) => arg.startsWith("@"));
		assert.match(attached, /^@.+org-model-\d+\.md$/);
		const file = attached.slice(1);
		assert.equal(result.text, "hello from the model");
		assert.equal(fs.existsSync(file), false);
		assert.equal(spawn.calls.length, 1);
		assert.equal(call.killed, undefined);
		assert.ok(logs.some((line) => line.includes(SONNET)));
		assert.ok(logs.some((line) => /ms/.test(line)));
		for (const line of logs) {
			assert.ok(!line.includes("PROMPT TEXT"), `log leaked the prompt: ${line}`);
			assert.ok(!line.includes("SYSTEM TEXT"), `log leaked the system text: ${line}`);
		}
	} finally {
		tmp.cleanup();
	}
});

test("a failing model falls through to the next one and its text wins", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const spawn = fakeSpawn((call, n) => (n === 1 ? { close: 1, out: "ignored garbage" } : { close: 0, out: "second answer" }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home });
		const result = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET, LUNA] });
		assert.deepEqual(result, { ok: true, text: "second answer", model: LUNA });
		assert.equal(spawn.calls.length, 2);
		assert.equal(spawn.calls[0].args[spawn.calls[0].args.indexOf("--model") + 1], SONNET);
		assert.equal(spawn.calls[1].args[spawn.calls[1].args.indexOf("--model") + 1], LUNA);
		for (const call of spawn.calls) assert.equal(fs.existsSync(call.args.find((arg) => arg.startsWith("@")).slice(1)), false);
	} finally {
		tmp.cleanup();
	}
});

test("an exit 0 with empty output counts as a failure", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const spawn = fakeSpawn(() => ({ close: 0, out: "   " }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home });
		const result = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] });
		assert.deepEqual(result, { ok: false, code: "unavailable" });
	} finally {
		tmp.cleanup();
	}
});

test("a timer firing kills the child, removes the temp file and tries the next model", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const clock = fakeTimers();
		const spawn = fakeSpawn((call, n) => (n === 1 ? {} : { close: 0, out: "after the timeout" }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
		const pending = seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET, LUNA], timeoutMs: 60000 });
		assert.equal(clock.timers.length, 1);
		assert.equal(clock.timers[0].ms, 60000);
		clock.timers[0].fn();
		const result = await pending;
		assert.deepEqual(result, { ok: true, text: "after the timeout", model: LUNA });
		assert.equal(spawn.calls[0].killed, true);
		assert.equal(spawn.calls.length, 2);
		assert.equal(clock.timers[0].cleared, true);
		const file = spawn.calls[0].args.find((arg) => arg.startsWith("@")).slice(1);
		assert.equal(fs.existsSync(file), false);
	} finally {
		tmp.cleanup();
	}
});

test("every model failing answers unavailable and removes the temp file", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const spawn = fakeSpawn(() => ({ close: 3, out: "boom" }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home });
		const result = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET, LUNA] });
		assert.deepEqual(result, { ok: false, code: "unavailable" });
		assert.equal(spawn.calls.length, 2);
		const file = spawn.calls[0].args.find((arg) => arg.startsWith("@")).slice(1);
		assert.equal(fs.existsSync(file), false);
	} finally {
		tmp.cleanup();
	}
});

test("a numeric maxCallsPerHour limits the calls of the hour", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const spawn = fakeSpawn(() => ({ close: 0, out: "ok" }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home, now: () => 1_000_000, maxCallsPerHour: 2 });
		for (let n = 0; n < 2; n += 1) assert.equal((await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] })).ok, true);
		assert.deepEqual(await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] }), { ok: false, code: "rate" });
		assert.equal(spawn.calls.length, 2);
	} finally {
		tmp.cleanup();
	}
});

test("the 121st call inside one hour answers rate without a spawn, and the hour frees the next", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		let clock = 1_000_000;
		const spawn = fakeSpawn(() => ({ close: 0, out: "ok" }));
		const seam = model({ spawnImpl: spawn.impl, tmpDir: tmp.home, now: () => clock });
		for (let n = 0; n < 120; n += 1) {
			const result = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] });
			assert.equal(result.ok, true, `call ${n + 1}`);
		}
		assert.equal(spawn.calls.length, 120);
		const over = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] });
		assert.deepEqual(over, { ok: false, code: "rate" });
		assert.equal(spawn.calls.length, 120);
		clock += 60 * 60 * 1000;
		const later = await seam.complete({ purpose: "intake", system: "s", prompt: "p", models: [SONNET] });
		assert.deepEqual(later, { ok: true, text: "ok", model: SONNET });
		assert.equal(spawn.calls.length, 121);
	} finally {
		tmp.cleanup();
	}
});

test("the model sink records each request and answers from answers.json in order", async () => {
	const tmp = makeTmpHome("org-model-");
	try {
		const sink = path.join(tmp.home, "sink");
		fs.mkdirSync(sink);
		fs.writeFileSync(path.join(sink, "answers.json"), JSON.stringify(["first answer", "second answer"]));
		const spawn = fakeSpawn(() => ({ close: 0, out: "never spawned" }));
		const seam = model({ env: { ...ENV, INBOX_ORG_MODEL_SINK: sink }, spawnImpl: spawn.impl, tmpDir: path.join(tmp.home, "tmp") });
		const first = await seam.complete({ purpose: "intake", system: "SYS", prompt: "PROMPT ONE", models: [SONNET] });
		assert.deepEqual(first, { ok: true, text: "first answer", model: SONNET });
		const second = await seam.complete({ purpose: "intake", system: "SYS", prompt: "PROMPT TWO", models: [LUNA] });
		assert.deepEqual(second, { ok: true, text: "second answer", model: LUNA });
		const third = await seam.complete({ purpose: "intake", system: "SYS", prompt: "PROMPT THREE", models: [SONNET] });
		assert.deepEqual(third, { ok: false, code: "unavailable" });
		assert.equal(spawn.calls.length, 0);
		const one = JSON.parse(fs.readFileSync(path.join(sink, "1.json"), "utf8"));
		const two = JSON.parse(fs.readFileSync(path.join(sink, "2.json"), "utf8"));
		assert.equal(one.prompt, "PROMPT ONE");
		assert.equal(two.prompt, "PROMPT TWO");
		assert.ok(fs.existsSync(path.join(sink, "3.json")));
	} finally {
		tmp.cleanup();
	}
});
