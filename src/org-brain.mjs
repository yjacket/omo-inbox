import fs from "node:fs";
import { TOOLLESS_ENV } from "./org-model.mjs";
import { omoPathFor } from "./reopen.mjs";

/**
 * The kept-alive voice brain (contract G2 section C). One `omo --mode rpc` child starts at the greeting and answers
 * the voice turns. The child speaks newline-delimited JSON: a `prompt` command streams `text_delta`
 * events until `agent_end`. Right after each answer the child is told `new_session`, so every ask starts from an empty
 * conversation and the next prompt goes out without waiting for that reset. Asks are served one at a time. Any failure kills the child and answers unavailable; the caller decides what next.
 * Only the model name, milliseconds and the outcome reach the log.
 */

const UNAVAILABLE = { ok: false, code: "unavailable" };

export function createBrain({ env = {}, exists = fs.existsSync, spawnImpl, idleMs = 10 * 60 * 1000, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, log = () => {} } = {}) {
	let child = null;
	let idle = null;
	let queue = Promise.resolve();
	let sequence = 0;
	let closed = false;

	function stop(target) {
		if (!target || target.dead) return;
		target.dead = true;
		if (child === target) child = null;
		try {
			target.proc.kill();
		} catch {
			// the process was already gone
		}
		target.fail?.();
	}

	function launch({ model, thinking, systemPrompt, key }) {
		const omo = omoPathFor(env, exists);
		if (!omo) return null;
		let proc;
		try {
			proc = spawnImpl(omo, ["--mode", "rpc", "--no-session", "-ne", "-ns", "-nc", "--no-tools", "--model", model, "--thinking", thinking, "--system-prompt", systemPrompt], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: { ...env, ...TOOLLESS_ENV } });
		} catch (error) {
			log(`org-brain ${model} spawn failed ${error?.code ?? "error"}`);
			return null;
		}
		const target = { proc, key, fresh: true, whenFresh: null, dead: false, onEvent: null, fail: null };
		let buffer = "";
		proc.stdout.on("data", (chunk) => {
			const lines = (buffer + String(chunk)).split("\n");
			buffer = lines.pop();
			for (const line of lines) {
				let event;
				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}
				if (event && typeof event === "object") receive(target, event);
			}
		});
		const gone = () => {
			if (target.dead) return;
			stop(target);
		};
		proc.on("exit", gone);
		proc.on("error", gone);
		proc.stdin.on("error", gone);
		return target;
	}

	function send(target, message) {
		try {
			target.proc.stdin.write(`${JSON.stringify({ id: `b${++sequence}`, ...message })}\n`);
		} catch {
			stop(target);
		}
	}

	function receive(target, event) {
		if (event.type === "response" && event.success === false) return stop(target);
		if (event.type === "response" && event.command === "new_session") {
			target.fresh = true;
			const begin = target.whenFresh;
			target.whenFresh = null;
			begin?.();
			return;
		}
		target.onEvent?.(event);
	}

	function acquire({ model, thinking, systemPrompt }) {
		clearTimer(idle);
		idle = null;
		const key = JSON.stringify([model, thinking, systemPrompt]);
		if (child && child.key !== key) stop(child);
		child ??= launch({ model, thinking, systemPrompt, key });
		if (!child) log(`org-brain ${model} unavailable`);
		return child;
	}

	async function serve({ systemPrompt = "", prompt = "", model, thinking = "off", timeoutMs = 60000 }) {
		// After close() nothing starts again: an ask that still waited answers unavailable.
		if (closed) return UNAVAILABLE;
		const startedAt = now();
		const previous = child;
		const target = acquire({ model, thinking, systemPrompt });
		if (!target) return UNAVAILABLE;
		const warm = target === previous;
		const result = await new Promise((resolve) => {
			let text = "";
			let timer = null;
			const finish = (value) => {
				target.onEvent = null;
				target.fail = null;
				target.whenFresh = null;
				clearTimer(timer);
				resolve(value);
			};
			target.fail = () => finish(UNAVAILABLE);
			const begin = () => {
				target.fresh = false;
				send(target, { type: "prompt", message: prompt });
			};
			target.onEvent = (event) => {
				if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
					text += String(event.assistantMessageEvent.delta ?? "");
					return;
				}
				if (event.type !== "agent_end") return;
				finish(text.trim() ? { ok: true, text: text.trim(), model, ms: now() - startedAt, warm } : UNAVAILABLE);
				// The conversation is forgotten while the owner listens to the answer.
				send(target, { type: "new_session" });
			};
			timer = setTimer(() => stop(target), timeoutMs);
			if (target.fresh) begin();
			else target.whenFresh = begin;
		});
		log(`org-brain ${model} ${now() - startedAt}ms ${result.ok ? `ok ${warm ? "warm" : "cold"}` : "failed"}`);
		// A failed child is already gone; a healthy one stops after idleMs without an ask.
		armIdle();
		return result;
	}

	function armIdle() {
		if (!child) return;
		const target = child;
		idle = setTimer(() => {
			idle = null;
			stop(target);
		}, idleMs);
	}

	function enqueue(task, failed) {
		const run = queue.then(task).catch(() => {
			if (child) stop(child);
			return failed;
		});
		queue = run;
		return run;
	}

	function ask(request = {}) {
		return enqueue(() => serve(request), UNAVAILABLE);
	}

	function warm(request = {}) {
		return enqueue(() => {
			if (closed) return;
			const { model, thinking = "off", systemPrompt = "" } = request;
			acquire({ model, thinking, systemPrompt });
			armIdle();
		});
	}

	function close() {
		closed = true;
		clearTimer(idle);
		idle = null;
		if (child) stop(child);
	}

	return { ask, warm, close };
}
