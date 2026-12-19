#!/usr/bin/env bun
// Real check of live organization sessions in Orca (README "Organization", Launch). One session goes through the real
// launcher into a real Orca tab, in an isolated home with a fake model: its screen shows in the tab, owner input sent
// while it works is answered in the same run, it quits once its work has settled with exit code 0, and its tab closes.
// The real omo-inbox Run value and the 4387/4388 listeners must be the same afterwards.
// Usage: bun qa/orca-live-qa.mjs [--worktree <Orca selector>] [--evidence <dir>]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createOrgLauncher } from "../src/org-launch.mjs";

const repo = path.resolve(import.meta.dir, "..");
const { values } = parseArgs({ options: { worktree: { type: "string" }, evidence: { type: "string" } } });
const worktree = values.worktree ?? `path:${repo.replaceAll("\\", "/")}`;
const evidence = path.resolve(values.evidence ?? path.join(repo, ".omo", "orca-live", "evidence"));
const profile = process.env.USERPROFILE;
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const model = "fake/fake-1";
const docket = "org-docket k-261219-qa0001";
const ownerLine = "추가 지시: 한 줄만 더";
const checks = [];

function check(name, ok, detail = "") {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

async function output(argv) {
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function orca(...args) {
	const result = await output(["orca", ...args, "--json"]);
	assert.equal(result.code, 0, `orca ${args.join(" ")}: ${result.stderr || result.stdout}`);
	return JSON.parse(result.stdout).result;
}

async function realState() {
	const run = await output(["reg.exe", "query", runKey, "/v", "omo-inbox"]);
	const listeners = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		"Get-NetTCPConnection -LocalPort 4387,4388 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.LocalPort,$_.OwningProcess }"]);
	return { run: run.stdout.match(/omo-inbox\s+REG_\w+\s+(.+)$/m)?.[1]?.trim() ?? null, listeners: listeners.stdout.split(/\r?\n/).filter(Boolean).sort() };
}

/** Waits for `probe` to return a value, re-checking on each wake or at most every `everyMs`, up to `timeoutMs`. */
async function until(name, probe, { timeoutMs = 90000, everyMs = 500 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
		await Bun.sleep(everyMs);
	}
}

const root = path.join(process.env.SystemRoot ?? "C:\\Windows", "Temp", `orca-live-qa-${randomUUID()}`);
assert(!root.toLowerCase().startsWith(profile.toLowerCase()), "Refusing a run root under the real user profile");
const agent = path.join(root, "agent");
const paths = {
	HOME: path.join(root, "user"), USERPROFILE: path.join(root, "user"), APPDATA: path.join(root, "roaming"),
	LOCALAPPDATA: path.join(root, "local"), TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp"),
	OMO_INBOX_HOME: path.join(root, "inbox"), OMO_ORG_HOME: path.join(root, "org"),
	OMO_CODING_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: agent,
};
console.log("Isolation paths:");
for (const [key, value] of Object.entries(paths)) {
	assert(!value.toLowerCase().startsWith(profile.toLowerCase()));
	console.log(`  ${key}=${value}`);
}
for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true });
const system = Object.fromEntries(["PATH", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS"]
	.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
// A real home has answered the first-run telemetry question; an isolated one opts out instead.
const env = { ...system, ...paths, DO_NOT_TRACK: "1" };

const before = await realState();
const requests = [];
let wake = () => {};
const firstHeld = Promise.withResolvers();
const releaseFirst = Promise.withResolvers();
function reply(text) {
	const chunk = (delta, reason = null) => ({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fake-1", choices: [{ index: 0, delta, finish_reason: reason }] });
	const frames = [chunk({ role: "assistant" }), chunk({ content: text }), chunk({}, "stop")];
	return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
const textOf = (message) => typeof message?.content === "string" ? message.content
	: (message?.content ?? []).map((part) => part.text ?? "").join("");
const server = Bun.serve({
	hostname: "127.0.0.1", port: 0,
	async fetch(request) {
		if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("refused", { status: 403 });
		const body = await request.json();
		const users = body.messages.filter((message) => message.role === "user").map(textOf);
		requests.push(users);
		wake();
		if (users.at(-1)?.includes(docket) && requests.filter((u) => u.at(-1)?.includes(docket)).length === 1) {
			firstHeld.resolve();
			await releaseFirst.promise;
			return reply("첫 답입니다.");
		}
		if (users.some((text) => text.includes(ownerLine))) return reply("추가 지시를 반영했습니다.");
		return reply("확인했습니다.");
	},
});

let handle = null;
const inbox = paths.OMO_INBOX_HOME;
try {
	// The inbox extension must not install itself or start a server from an isolated home.
	fs.writeFileSync(path.join(inbox, "disabled"), "");
	fs.writeFileSync(path.join(inbox, "config.json"), JSON.stringify({ v: 1, port: 4419 }));
	// The engine reads omo.jsonc next to its agent folder; a real home has already answered the first-run telemetry question.
	fs.mkdirSync(path.join(paths.HOME, ".omo"), { recursive: true });
	for (const dir of [path.join(paths.HOME, ".omo"), root]) fs.writeFileSync(path.join(dir, "omo.jsonc"), JSON.stringify({ telemetry: { enabled: false } }));
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: {
		baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "x",
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
		models: [{ id: "fake-1", contextWindow: 200000, maxTokens: 4096 }],
	} } }));
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ extensions: [path.join(repo, "extension", "omo-inbox.ts")] }));
	// A persona home holds charters, as a real one does.
	const org = paths.OMO_ORG_HOME;
	const cwd = path.join(org, "office", "chief");
	fs.mkdirSync(cwd, { recursive: true });
	for (const dir of [org, path.join(org, "office"), cwd]) fs.writeFileSync(path.join(dir, "AGENTS.md"), "# QA charter\n");

	const logs = [];
	const launcher = createOrgLauncher({ env, home: inbox, orgHome: org, orgLaunch: { worktree }, closeTab: true, log: (line) => logs.push(line) });
	const sessionId = randomUUID();
	const name = `orca-live-qa-${sessionId.slice(0, 8)}`;
	const launched = await launcher.launch({ runtime: "headless", cwd, sessionId, resume: false, model, thinking: "high", name, message: docket, skills: [] });
	check("the launcher opens the session in Orca", launched.via === "orca", JSON.stringify({ launched, logs }));
	const listed = await orca("terminal", "list", "--worktree", worktree);
	handle = listed.terminals.find((terminal) => terminal.title === name)?.handle ?? null;
	check("its tab is listed under the session's name", Boolean(handle), name);

	await Promise.race([firstHeld.promise, Bun.sleep(120000).then(() => { throw new Error("the engine never asked the model"); })]);
	const screen = await until("the session screen", async () => {
		const read = await orca("terminal", "read", "--terminal", handle, "--screen", "--limit", "200");
		const text = (read.terminal?.tail ?? []).join("\n");
		return text.includes(docket) ? text : null;
	}, { timeoutMs: 30000 });
	fs.mkdirSync(evidence, { recursive: true });
	fs.writeFileSync(path.join(evidence, "screen-working.txt"), screen);
	check("the tab shows the session's own screen while it works", screen.includes(docket));

	await orca("terminal", "send", "--terminal", handle, "--text", ownerLine, "--enter");
	releaseFirst.resolve();
	await until("the owner's line in a model request", () => requests.some((users) => users.some((text) => text.includes(ownerLine))), { timeoutMs: 60000 });
	check("owner input sent while it works is answered in the same run", true);

	const exit = await until("the exit receipt", () => {
		const latest = JSON.parse(fs.readFileSync(path.join(inbox, "data", "org-attempts", `${sessionId}.json`), "utf8"));
		const file = path.join(inbox, "data", "org-attempts", `${sessionId}.${latest.attempt}.exit.json`);
		return fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8"));
	}, { timeoutMs: 120000 });
	check("the session quits by itself once settled, with exit code 0", exit.code === 0, JSON.stringify(exit));
	const closed = await until("the tab to close", async () => {
		const now = await orca("terminal", "list", "--worktree", worktree);
		return !now.terminals.some((terminal) => terminal.handle === handle);
	}, { timeoutMs: 30000 });
	check("its tab closes after the exit receipt", closed);
	if (closed) handle = null;
} finally {
	releaseFirst.resolve();
	if (handle) {
		// Keep what the tab showed and the launch records before closing it, so a failure can be read afterwards.
		const read = await output(["orca", "terminal", "read", "--terminal", handle, "--screen", "--limit", "200", "--json"]);
		fs.mkdirSync(evidence, { recursive: true });
		let tail = read.stdout;
		try {
			tail = (JSON.parse(read.stdout).result?.terminal?.tail ?? []).join("\n");
		} catch {
			// keep the raw output
		}
		fs.writeFileSync(path.join(evidence, "screen-failure.txt"), tail);
		console.log(`Tab screen at failure:\n${tail.split("\n").slice(-40).join("\n")}`);
		const attempts = path.join(inbox, "data", "org-attempts");
		if (fs.existsSync(attempts)) for (const file of fs.readdirSync(attempts)) console.log(`${file}: ${fs.readFileSync(path.join(attempts, file), "utf8").slice(0, 300)}`);
		await output(["orca", "terminal", "close", "--terminal", handle, "--tab", "--json"]);
	}
	server.stop(true);
	const after = await realState();
	check("the real omo-inbox Run value and 4387/4388 listeners are unchanged", JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }).replaceAll(profile, "<USERPROFILE>"));
	const leftovers = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`$r='${root.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like "*$r*") } | Select-Object -ExpandProperty ProcessId`]);
	check("no process of this run is left", !leftovers.stdout, leftovers.stdout);
	if (!leftovers.stdout) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	else console.log(`Preserving ${root}`);
}
const failed = checks.filter(({ ok }) => !ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exitCode = failed ? 1 : 0;
