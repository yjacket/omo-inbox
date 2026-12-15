// Kept-alive voice brain (contract G2 section C): fake rpc child, injected timers and clock, no real model or wall clock.
// Run: node --test test/org-brain.test.mjs
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { omoPathFor } from "../src/reopen.mjs";
import { createBrain } from "../src/org-brain.mjs";
import { createOrgModel } from "../src/org-model.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const ENV = { PATH: path.join("C:", "fake-bin") };
const EXISTS = () => true;
const MODEL = "chatgpt-subscription/gpt-6-luna-fast";
const OTHER = "anthropic-subscription/claude-sonnet-5";
const SYSTEM = "SECRET SYSTEM TEXT";
const PROMPT = "SECRET PROMPT TEXT";

// Each child records what the brain wrote to its stdin; `reply(child, msg)` scripts its answers (or leaves them manual).
function fakeOmo(reply = () => {}) {
	const fake = new EventEmitter();
	fake.children = [];
	fake.impl = (cmd, args, options) => {
		const child = new EventEmitter();
		Object.assign(child, { cmd, args, options, sent: [], killed: false, killCalls: 0, pid: 4000 + fake.children.length });
		child.stdin = new EventEmitter();
		child.stdin.write = (data) => {
			for (const line of String(data).split("\n").filter(Boolean)) {
				const msg = JSON.parse(line);
				child.sent.push(msg);
				fake.emit("sent", child, msg);
				reply(child, msg);
			}
			return true;
		};
		child.stdout = new EventEmitter();
		child.kill = () => {
			child.killCalls += 1;
			child.killed = true;
		};
		child.line = (value) => child.stdout.emit("data", `${typeof value === "string" ? value : JSON.stringify(value)}\n`);
		fake.children.push(child);
		return child;
	};
	return fake;
}

const ok = (command) => ({ type: "response", command, success: true });
const delta = (text) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });

// Answers new_session at once and a prompt with `answer: <message>` split in two deltas.
function autoReply(child, msg) {
	process.nextTick(() => {
		if (msg.type === "new_session") return child.line(ok("new_session"));
		child.line(ok("prompt"));
		child.line(delta("answer: "));
		child.line(delta(msg.message));
		child.line({ type: "agent_end" });
	});
}

function fakeTimers() {
	const timers = [];
	return {
		timers,
		setTimer(fn, ms) {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer(timer) {
			if (timer) timer.cleared = true;
		},
		live(ms) {
			return timers.filter((timer) => timer.ms === ms && !timer.cleared);
		},
	};
}

function brain(fake, overrides = {}) {
	return createBrain({ env: ENV, exists: EXISTS, spawnImpl: fake.impl, ...overrides });
}

const ask = (b, extra = {}) => b.ask({ systemPrompt: SYSTEM, prompt: PROMPT, model: MODEL, thinking: "off", timeoutMs: 20000, ...extra });
const warm = (b, extra = {}) => b.warm({ systemPrompt: SYSTEM, model: MODEL, thinking: "off", ...extra });

test("warm launches the same rpc child as an ask, without writing to stdin", async (t) => {
	const fake = fakeOmo(autoReply);
	const cold = fakeOmo(autoReply);
	const b = brain(fake);
	const other = brain(cold);
	t.after(() => { b.close(); other.close(); });
	await warm(b);
	await ask(other);
	assert.equal(fake.children.length, 1);
	const { cmd, args, options, sent } = fake.children[0];
	assert.deepEqual({ cmd, args, options }, { cmd: cold.children[0].cmd, args: cold.children[0].args, options: cold.children[0].options });
	assert.deepEqual(sent, []);
});

test("the first ask after a warm reuses the child and answers warm", async (t) => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake, { now: () => 0 });
	t.after(b.close);
	const starting = warm(b);
	const answer = ask(b);
	await starting;
	assert.deepEqual(await answer, { ok: true, text: `answer: ${PROMPT}`, model: MODEL, ms: 0, warm: true });
	assert.equal(fake.children.length, 1);
});

test("warm with a running child of the same key starts nothing", async (t) => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake);
	t.after(b.close);
	await ask(b);
	await warm(b);
	assert.equal(fake.children.length, 1);
	assert.equal(fake.children[0].killed, false);
});

test("warm with a different key replaces the running child", async (t) => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake);
	t.after(b.close);
	await ask(b);
	await warm(b, { model: OTHER });
	assert.equal(fake.children.length, 2);
	assert.equal(fake.children[0].killed, true);
	assert.equal(fake.children[1].args[fake.children[1].args.indexOf("--model") + 1], OTHER);
	assert.deepEqual(fake.children[1].sent, []);
});

test("warm arms the idle timer for an unused child", async (t) => {
	const fake = fakeOmo();
	const clock = fakeTimers();
	const b = brain(fake, { idleMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	t.after(b.close);
	await warm(b);
	const idle = clock.live(5000);
	assert.equal(idle.length, 1);
	assert.equal(fake.children[0].killed, false);
	idle[0].fn();
	assert.equal(fake.children[0].killed, true);
});

test("warm after close starts nothing", async () => {
	const fake = fakeOmo();
	const b = brain(fake);
	b.close();
	await warm(b);
	assert.equal(fake.children.length, 0);
});

test("warm without omo on the path does not spawn or throw", async () => {
	const fake = fakeOmo();
	const b = brain(fake, { exists: () => false, env: { PATH: "" } });
	await warm(b);
	assert.equal(fake.children.length, 0);
});

test("the first ask launches one rpc child with the exact arguments and answers the joined deltas cold", async () => {
	let clock = 100;
	const fake = fakeOmo((child, msg) => {
		if (msg.type !== "prompt") return;
		process.nextTick(() => {
			child.line(ok("prompt"));
			child.line(delta("안녕"));
			child.line(delta("하세요"));
			clock = 350;
			child.line({ type: "agent_end" });
		});
	});
	const b = brain(fake, { now: () => clock, env: { ...ENV, PI_OPENAI_IMAGE_GEN: "1" } });
	const result = await ask(b);
	b.close();
	assert.deepEqual(result, { ok: true, text: "안녕하세요", model: MODEL, ms: 250, warm: false });
	assert.equal(fake.children.length, 1);
	const child = fake.children[0];
	assert.equal(child.cmd, omoPathFor(ENV, EXISTS));
	assert.deepEqual(child.args, ["--mode", "rpc", "--no-session", "-ne", "-ns", "-nc", "--no-tools", "--model", MODEL, "--thinking", "off", "--system-prompt", SYSTEM]);
	assert.deepEqual(child.options, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: {
		...ENV, PI_OPENAI_IMAGE_GEN: "0", PI_OPENAI_WEB_SEARCH: "0", PI_ANTHROPIC_WEB_SEARCH: "0", PI_WEBFETCH: "0",
	} });
	assert.deepEqual(child.sent.map((msg) => msg.type), ["prompt", "new_session"]);
	assert.equal(child.sent[0].message, PROMPT);
	assert.equal(typeof child.sent[0].id, "string");
});

test("new_session goes out right after an answer and the next prompt waits for its success", async () => {
	const fake = fakeOmo();
	const b = brain(fake);
	let sent = once(fake, "sent");
	const first = ask(b, { prompt: "one" });
	let [child, msg] = await sent;
	assert.equal(msg.type, "prompt");
	child.line(ok("prompt"));
	child.line(delta("first"));
	child.line({ type: "agent_end" });
	assert.equal((await first).warm, false);
	// The reset was written with the answer, before any second ask.
	assert.deepEqual(child.sent.map((entry) => entry.type), ["prompt", "new_session"]);

	const second = ask(b, { prompt: "two" });
	// Nothing more is written until new_session succeeds.
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(child.sent.map((entry) => entry.type), ["prompt", "new_session"]);
	sent = once(fake, "sent");
	child.line(ok("new_session"));
	[, msg] = await sent;
	assert.equal(msg.type, "prompt");
	assert.equal(msg.message, "two");
	child.line(ok("prompt"));
	child.line(delta("second"));
	child.line({ type: "agent_end" });
	const result = await second;
	assert.equal(result.ok, true);
	assert.equal(result.text, "second");
	assert.equal(result.warm, true);
	assert.equal(fake.children.length, 1);
	assert.equal(child.killed, false);
	b.close();
});

test("two concurrent asks are served strictly one after another", async () => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake);
	const [one, two] = await Promise.all([ask(b, { prompt: "one" }), ask(b, { prompt: "two" })]);
	assert.equal(one.text, "answer: one");
	assert.equal(two.text, "answer: two");
	assert.equal(one.warm, false);
	assert.equal(two.warm, true);
	assert.equal(fake.children.length, 1);
	assert.deepEqual(fake.children[0].sent.map((msg) => msg.type + (msg.message ? `:${msg.message}` : "")), ["prompt:one", "new_session", "prompt:two", "new_session"]);
	b.close();
});

test("a prompt that comes after the reset finished goes out at once", async () => {
	const fake = fakeOmo();
	const b = brain(fake);
	let sent = once(fake, "sent");
	const first = ask(b, { prompt: "one" });
	const [child] = await sent;
	child.line(ok("prompt"));
	child.line(delta("first"));
	child.line({ type: "agent_end" });
	await first;
	child.line(ok("new_session"));

	sent = once(fake, "sent");
	const second = ask(b, { prompt: "two" });
	const [, msg] = await sent;
	assert.equal(msg.type, "prompt");
	assert.equal(msg.message, "two");
	child.line(ok("prompt"));
	child.line(delta("second"));
	child.line({ type: "agent_end" });
	assert.equal((await second).text, "second");
	b.close();
});

test("a reset that fails kills the child and the next ask starts a new one", async () => {
	const fake = fakeOmo((child, msg) => {
		process.nextTick(() => {
			if (msg.type === "new_session") return child.line({ type: "response", command: "new_session", success: false, error: "bad" });
			child.line(ok("prompt"));
			child.line(delta("fine"));
			child.line({ type: "agent_end" });
		});
	});
	const b = brain(fake);
	assert.equal((await ask(b)).text, "fine");
	await new Promise((resolve) => process.nextTick(resolve));
	assert.equal(fake.children[0].killed, true);
	const next = await ask(b);
	assert.equal(next.warm, false);
	assert.equal(fake.children.length, 2);
	b.close();
});

test("a changed model, thinking or system prompt kills the old child and starts a new one", async () => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake);
	assert.equal((await ask(b)).warm, false);
	const changes = [{ model: OTHER }, { model: OTHER, thinking: "low" }, { model: OTHER, thinking: "low", systemPrompt: "OTHER SYSTEM" }];
	for (const [index, change] of changes.entries()) {
		const result = await ask(b, change);
		assert.equal(result.ok, true);
		assert.equal(result.warm, false);
		assert.equal(fake.children.length, index + 2);
		assert.equal(fake.children[index].killed, true);
		assert.equal(fake.children[index + 1].killed, false);
	}
	const last = fake.children[3].args;
	assert.equal(last[last.indexOf("--model") + 1], OTHER);
	assert.equal(last[last.indexOf("--thinking") + 1], "low");
	assert.equal(last[last.indexOf("--system-prompt") + 1], "OTHER SYSTEM");
	assert.deepEqual(fake.children[3].sent.map((msg) => msg.type), ["prompt", "new_session"]);
	b.close();
});

for (const [name, fail] of [
	["the child exiting", (child) => child.emit("exit", 1)],
	["the child erroring", (child) => child.emit("error", new Error("EPIPE"))],
	["a success:false response", (child) => child.line({ type: "response", command: "prompt", success: false, error: "bad" })],
]) {
	test(`${name} answers unavailable, kills the child and the next ask starts a new one`, async () => {
		let failing = true;
		const fake = fakeOmo((child, msg) => {
			if (failing) return process.nextTick(() => fail(child));
			autoReply(child, msg);
		});
		const b = brain(fake);
		assert.deepEqual(await ask(b), { ok: false, code: "unavailable" });
		assert.equal(fake.children[0].killed, true);
		failing = false;
		const next = await ask(b);
		assert.equal(next.ok, true);
		assert.equal(next.warm, false);
		assert.equal(fake.children.length, 2);
		b.close();
	});
}

test("the timeout answers unavailable and kills the child", async () => {
	const fake = fakeOmo();
	const clock = fakeTimers();
	const b = brain(fake, { setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	const sent = once(fake, "sent");
	const pending = ask(b, { timeoutMs: 7000 });
	await sent;
	const timeouts = clock.live(7000);
	assert.equal(timeouts.length, 1);
	timeouts[0].fn();
	assert.deepEqual(await pending, { ok: false, code: "unavailable" });
	assert.equal(fake.children[0].killed, true);
	b.close();
});

test("the idle timer kills the child after idleMs and the next ask starts cold", async () => {
	const fake = fakeOmo(autoReply);
	const clock = fakeTimers();
	const b = brain(fake, { idleMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	await ask(b);
	assert.equal(clock.live(20000).length, 0);
	const idle = clock.live(5000);
	assert.equal(idle.length, 1);
	assert.equal(fake.children[0].killed, false);
	idle[0].fn();
	assert.equal(fake.children[0].killed, true);
	const next = await ask(b);
	assert.equal(next.warm, false);
	assert.equal(fake.children.length, 2);
	b.close();
});

test("close kills the child and clears the idle timer", async () => {
	const fake = fakeOmo(autoReply);
	const clock = fakeTimers();
	const b = brain(fake, { idleMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	await ask(b);
	const [idle] = clock.live(5000);
	b.close();
	assert.equal(fake.children[0].killed, true);
	assert.equal(idle.cleared, true);
});

test("close answers the asks that still wait as unavailable and starts nothing again", async () => {
	const fake = fakeOmo(autoReply);
	const clock = fakeTimers();
	const b = brain(fake, { idleMs: 5000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
	const sent = once(fake, "sent");
	const first = ask(b, { prompt: "one" });
	const second = ask(b, { prompt: "two" });
	await sent;
	b.close();
	assert.deepEqual(await first, { ok: false, code: "unavailable" });
	assert.deepEqual(await second, { ok: false, code: "unavailable" });
	assert.equal(fake.children.length, 1);
	assert.equal(fake.children[0].killed, true);
	assert.deepEqual(clock.timers.filter((timer) => !timer.cleared), []);
});

test("non-JSON lines, split chunks and unknown events are ignored", async () => {
	const fake = fakeOmo((child) => {
		process.nextTick(() => {
			child.line("omo starting up...");
			child.line({ type: "extension_ui_request", method: "notify" });
			child.line(ok("prompt"));
			child.line({ type: "turn_start" });
			child.line({ type: "message_start" });
			child.line({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "hmm" } });
			const whole = JSON.stringify(delta("split answer"));
			child.stdout.emit("data", whole.slice(0, 20));
			child.stdout.emit("data", `${whole.slice(20)}\r\n`);
			child.line({ type: "agent_end" });
		});
	});
	const b = brain(fake);
	const result = await ask(b);
	assert.equal(result.ok, true);
	assert.equal(result.text, "split answer");
	b.close();
});

test("no omo on the path answers unavailable without spawning", async () => {
	const fake = fakeOmo(autoReply);
	const b = brain(fake, { exists: () => false, env: { PATH: "" } });
	assert.deepEqual(await ask(b), { ok: false, code: "unavailable" });
	assert.equal(fake.children.length, 0);
});

test("the log carries model and outcome but never the prompt, system text or path", async () => {
	const logs = [];
	let failing = false;
	const fake = fakeOmo((child, msg) => {
		if (failing) return process.nextTick(() => child.emit("exit", 1));
		autoReply(child, msg);
	});
	const b = brain(fake, { log: (line) => logs.push(line) });
	await ask(b);
	await ask(b);
	failing = true;
	await ask(b);
	b.close();
	assert.ok(logs.some((line) => line.includes(MODEL) && /\d+ms/.test(line)));
	const omo = omoPathFor(ENV, EXISTS);
	for (const line of logs) {
		assert.ok(!line.includes(PROMPT), `log leaked the prompt: ${line}`);
		assert.ok(!line.includes(SYSTEM), `log leaked the system text: ${line}`);
		assert.ok(!line.includes(omo), `log leaked the path: ${line}`);
	}
});

function spawnWithOneShot(fake, record) {
	return (cmd, args, options) => {
		if (args.includes("rpc")) return fake.impl(cmd, args, options);
		record(args);
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		child.kill = () => {};
		process.nextTick(() => {
			child.stdout.emit("data", "one-shot answer");
			child.emit("close", 0);
		});
		return child;
	};
}

test("a warm brain whose process is killed is answered through the one-shot run", async (t) => {
	const tmp = makeTmpHome("org-brain-");
	t.after(tmp.cleanup);
	const fake = fakeOmo((child) => process.nextTick(() => child.emit("exit", 1)));
	const oneShots = [];
	const spawnImpl = spawnWithOneShot(fake, (args) => oneShots.push(args));
	const model = createOrgModel({ env: ENV, exists: EXISTS, spawnImpl, tmpDir: tmp.home, now: () => 0, brain: brain(fake), log: () => {} });
	const result = await model.complete({ purpose: "intake", warm: true, systemPrompt: SYSTEM, prompt: PROMPT, models: [MODEL], thinking: "off" });
	assert.deepEqual(result, { ok: true, text: "one-shot answer", model: MODEL, ms: 0, warm: false });
	assert.equal(fake.children.length, 1);
	assert.equal(fake.children[0].killed, true);
	assert.equal(oneShots.length, 1);
	assert.equal(oneShots[0][0], "-p");
});

test("when the reused warm child exits on a later ask, only that turn runs one-shot once", async (t) => {
	const tmp = makeTmpHome("org-brain-");
	t.after(tmp.cleanup);
	const later = "later prompt";
	const fake = fakeOmo((child, msg) => {
		if (msg.type === "prompt" && msg.message === later) {
			process.nextTick(() => {
				child.line(ok("prompt"));
				child.line(delta("unfinished warm answer"));
				child.emit("exit", 1);
			});
		} else {
			autoReply(child, msg);
		}
	});
	const oneShots = [];
	const spawnImpl = spawnWithOneShot(fake, (args) => {
		const fileArg = args.find((arg) => arg.startsWith("@"));
		oneShots.push([args[0], readFileSync(fileArg.slice(1), "utf8")]);
	});
	const { setTimer, clearTimer } = fakeTimers();
	const keptAlive = brain(fake, { setTimer, clearTimer, now: () => 0 });
	t.after(keptAlive.close);
	const model = createOrgModel({ env: ENV, exists: EXISTS, spawnImpl, tmpDir: tmp.home, now: () => 0, setTimer, clearTimer, brain: keptAlive, log: () => {} });
	const request = { purpose: "intake", warm: true, systemPrompt: SYSTEM, models: [MODEL], thinking: "off" };
	await model.warm(request);
	assert.deepEqual(await model.complete({ ...request, prompt: PROMPT }), { ok: true, text: `answer: ${PROMPT}`, model: MODEL, ms: 0, warm: true });
	assert.deepEqual(oneShots, []);
	assert.deepEqual(await model.complete({ ...request, prompt: later }), { ok: true, text: "one-shot answer", model: MODEL, ms: 0, warm: false });
	assert.equal(fake.children.length, 1);
	assert.deepEqual(fake.children[0].sent.filter(({ type }) => type === "prompt").map(({ message }) => message), [PROMPT, later]);
	assert.deepEqual(oneShots, [["-p", later]]);
});

test("the default idle timer stops the child after 600000 ms with one kill call", async (t) => {
	const fake = fakeOmo(autoReply);
	const { timers, setTimer, clearTimer } = fakeTimers();
	const b = brain(fake, { setTimer, clearTimer });
	t.after(b.close);
	const answer = await ask(b);
	assert.equal(answer.ok, true);
	const [child] = fake.children;
	const active = timers.filter((timer) => !timer.cleared);
	assert.deepEqual(active.map(({ ms }) => ms), [600000]);
	assert.equal(child.killCalls, 0);
	active[0].fn();
	assert.equal(child.killCalls, 1);
});
