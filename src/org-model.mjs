import fs from "node:fs";
import path from "node:path";
import { omoPathFor } from "./reopen.mjs";

/**
 * The organization's fast model seam (plan todo 25). Every call is one tool-less `omo -p` run against a temp file
 * that holds the system text and the prompt, so a model answers from an attached file and nothing in the prompt
 * reaches argv or a log line. Models are tried in order; a timeout or a non-zero exit moves to the next one.
 * A `warm` request first asks the kept-alive `brain` (src/org-brain.mjs) and falls back to the one-shot runs.
 */

export const GUARD_FLAGS = ["--no-session", "-ne", "-ns", "-nc", "--no-tools"];
export const TOOLLESS_ENV = {
	PI_OPENAI_IMAGE_GEN: "0",
	PI_OPENAI_WEB_SEARCH: "0",
	PI_ANTHROPIC_WEB_SEARCH: "0",
	PI_WEBFETCH: "0",
};

export const DEFAULT_FAST = ["anthropic-subscription/claude-sonnet-5", "chatgpt-subscription/gpt-6-luna-fast", "anthropic-subscription/claude-haiku-4-5"];

const INSTRUCTION = "Follow the attached file and answer with nothing else.";
const WINDOW_MS = 60 * 60 * 1000;
const modelOrder = (models) => Array.isArray(models) && models.length ? models : DEFAULT_FAST;

export function createOrgModel({ env = {}, exists = fs.existsSync, spawnImpl, tmpDir, writeFile = fs.writeFileSync, removeFile = (file) => fs.rmSync(file, { force: true }), setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, maxCallsPerHour = 120, brain = null, log = () => {} } = {}) {
	let sequence = 0;
	const calls = [];
	const sinks = new Map();

	function sinkAnswer(folder, request) {
		const state = sinks.get(folder) ?? { count: 0, next: 0 };
		sinks.set(folder, state);
		state.count += 1;
		writeFile(path.join(folder, `${state.count}.json`), `${JSON.stringify(request, null, 2)}\n`);
		let answers;
		try {
			answers = JSON.parse(fs.readFileSync(path.join(folder, "answers.json"), "utf8"));
		} catch {
			answers = [];
		}
		const entry = Array.isArray(answers) ? answers[state.next] : undefined;
		if (entry === undefined || entry === null) return { ok: false, code: "unavailable" };
		state.next += 1;
		if (typeof entry === "string") return { ok: true, text: entry, model: request.models[0] ?? null, ms: 0, warm: false };
		if (entry.ok === false) return { ok: false, code: entry.code ?? "unavailable" };
		return { ok: true, text: String(entry.text ?? ""), model: entry.model ?? request.models[0] ?? null, ms: 0, warm: false };
	}

	function attempt(omo, { model, file, thinking, timeoutMs, systemPrompt }) {
		return new Promise((resolve) => {
			const startedAt = now();
			let settled = false;
			let timer = null;
			let child = null;
			let output = "";
			const settle = (ok) => {
				if (settled) return;
				settled = true;
				clearTimer(timer);
				const result = ok && output.trim() ? { ok: true, text: output.trim(), model } : { ok: false };
				log(`org-model ${model} ${now() - startedAt}ms ${result.ok ? "ok" : "failed"}`);
				resolve(result);
			};
			try {
				const identity = systemPrompt ? ["--system-prompt", systemPrompt] : [];
				child = spawnImpl(omo, ["-p", ...GUARD_FLAGS, "--model", model, "--thinking", thinking, ...identity, `@${file}`, INSTRUCTION], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"], env: { ...env, ...TOOLLESS_ENV } });
			} catch (error) {
				log(`org-model ${model} spawn failed ${error?.message ?? error}`);
				resolve({ ok: false });
				return;
			}
			child.stdout?.on("data", (chunk) => {
				output += String(chunk);
			});
			child.on("error", () => settle(false));
			child.on("close", (code) => settle(code === 0));
			timer = setTimer(() => {
				if (settled) return;
				settled = true;
				clearTimer(timer);
				try {
					child.kill();
				} catch {
					// the child was already gone
				}
				log(`org-model ${model} ${now() - startedAt}ms timed out`);
				resolve({ ok: false });
			}, timeoutMs);
		});
	}

	async function complete(request = {}) {
		const { purpose, thinking = "low", timeoutMs = 60000 } = request;
		const models = modelOrder(request.models);
		const at = now();
		while (calls.length && calls[0] <= at - WINDOW_MS) calls.shift();
		// The limit is the policy's at this call, so a changed policy.json counts at once.
		const limit = typeof maxCallsPerHour === "function" ? maxCallsPerHour() : maxCallsPerHour;
		if (calls.length >= limit) {
			log(`org-model rate limit ${purpose ?? ""} ${limit}/h`);
			return { ok: false, code: "rate" };
		}
		calls.push(at);
		const { systemPrompt } = request;
		const warm = request.warm === true;
		if (env.INBOX_ORG_MODEL_SINK) return sinkAnswer(env.INBOX_ORG_MODEL_SINK, { purpose, systemPrompt, system: request.system, prompt: request.prompt, models, thinking, timeoutMs, warm });
		if (warm && brain) {
			const answer = await brain.ask({ systemPrompt, prompt: [request.system, request.prompt].filter(Boolean).join("\n\n"), model: models[0], thinking, timeoutMs });
			if (answer.ok) return answer;
		}
		const omo = omoPathFor(env, exists);
		if (!omo) {
			log(`org-model unavailable ${purpose ?? ""}`);
			return { ok: false, code: "unavailable" };
		}
		const file = path.join(tmpDir, `org-model-${++sequence}.md`);
		try {
			writeFile(file, [request.system, request.prompt].filter(Boolean).join("\n\n"));
		} catch (error) {
			log(`org-model temp file failed ${error?.message ?? error}`);
			return { ok: false, code: "unavailable" };
		}
		try {
			for (const model of models) {
				const result = await attempt(omo, { model, file, thinking, timeoutMs, systemPrompt });
				if (result.ok) return { ...result, ms: now() - at, warm: false };
			}
			return { ok: false, code: "unavailable" };
		} finally {
			removeFile(file);
		}
	}

	function warm({ systemPrompt, models, thinking = "low" } = {}) {
		if (env.INBOX_ORG_MODEL_SINK) return;
		return brain?.warm?.({ systemPrompt, model: modelOrder(models)[0], thinking });
	}

	return { complete, warm };
}
