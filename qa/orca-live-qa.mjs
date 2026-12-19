#!/usr/bin/env bun
// Real check of live organization sessions in Orca (README "Organization", Launch), in an isolated home with a fake
// model, through the real launcher into real Orca tabs:
//   live: a tool result shows on the unmodified screen, owner input typed while it works is answered and kept in the
//         session file, it quits by itself with exit code 0, and its tab closes after the exit record, leaving no
//         failed-close record.
//   fail: a model request that fails makes `omo -p` exit 1, and the same failure in an Orca tab is recorded as code 1.
//   headless: without Orca, launched from Node as the server does, a session whose tool starts a console program ends
//         with exit code 0.
// No console window may open during the run.
// The real omo-inbox Run value and the 4387/4388 listeners must be the same afterwards.
// Usage: bun qa/orca-live-qa.mjs [--worktree <Orca selector>] [--evidence <dir>]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createOrgLauncher, planOrgLaunch } from "../src/org-launch.mjs";
import { watchConsoleWindows } from "./console-windows.mjs";

const repo = path.resolve(import.meta.dir, "..");
const { values } = parseArgs({ options: { worktree: { type: "string" }, evidence: { type: "string" } } });
const worktree = values.worktree ?? `path:${repo.replaceAll("\\", "/")}`;
const evidence = path.resolve(values.evidence ?? path.join(repo, ".omo", "orca-live", "evidence"));
const profile = process.env.USERPROFILE;
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const model = "fake/fake-1";
const live = "org-docket k-261219-qa0001";
const failing = "org-docket k-261219-qa0002";
const printed = "org-docket k-261219-qa0003";
const headless = "org-docket k-261219-qa0004";
const consoleChild = "qa-console-child";
const ownerLine = "추가 지시: 한 줄만 더";
const ownerReply = "추가 지시를 반영했습니다.";
// The tool prints this from character codes, so the text appears on screen only as the tool's result.
const marker = "QA_TOOL_RESULT_47";
const checks = [];

function check(name, ok, detail = "") {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

async function output(argv, options = {}) {
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, ...options });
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
	const state = { run: run.stdout.match(/omo-inbox\s+REG_\w+\s+(.+)$/m)?.[1]?.trim() ?? null, listeners: listeners.stdout.split(/\r?\n/).filter(Boolean).sort() };
	assert(state.run && state.listeners.length, `Could not record the real Run value and listeners: ${JSON.stringify(state)}`);
	return state;
}

/** Re-checks `probe` until it returns a value, at most every `everyMs`, up to `timeoutMs`. */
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
const consoleWatch = await watchConsoleWindows();
let consoleWindows = null;
const held = Promise.withResolvers();
const release = Promise.withResolvers();
const requests = [];
const toolResults = [];
function stream(delta, reason) {
	const chunk = (part, finish = null) => ({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fake-1", choices: [{ index: 0, delta: part, finish_reason: finish }] });
	const frames = [chunk({ role: "assistant" }), chunk(delta), chunk({}, reason)];
	return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
const reply = (text) => stream({ content: text }, "stop");
const toolCall = (id, name, args) => stream({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const textOf = (message) => typeof message?.content === "string" ? message.content
	: (message?.content ?? []).map((part) => part.text ?? "").join("");
const server = Bun.serve({
	hostname: "127.0.0.1", port: 0,
	async fetch(request) {
		if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("refused", { status: 403 });
		const body = await request.json();
		const users = body.messages.filter((message) => message.role === "user").map(textOf);
		const latest = body.messages.at(-1);
		requests.push({ users, latest: latest?.role });
		if (users[0]?.includes(failing) || users[0]?.includes(printed)) {
			return Response.json({ error: { message: "Invalid QA input", type: "invalid_request_error" } }, { status: 400 });
		}
		if (latest?.role === "tool") toolResults.push(textOf(latest));
		if (users[0]?.includes(headless)) {
			// A plain Bun.spawn of a console program: it opens a window unless the session's console has none.
			if (latest?.role === "user") return toolCall("call_qa_console", "eval", { language: "js", summary: "Running a console program",
				code: `const child = Bun.spawn(["cmd.exe", "/d", "/c", "echo ${consoleChild}"], { stdout: "pipe" }); print(await new Response(child.stdout).text());` });
			return reply("끝났습니다.");
		}
		if (!users[0]?.includes(live)) return reply("확인했습니다.");
		if (users.some((text) => text.includes(ownerLine))) return reply(ownerReply);
		if (latest?.role === "user") {
			const codes = [...marker].map((char) => char.charCodeAt(0)).join(",");
			return toolCall("call_qa_marker", "eval", { language: "js", summary: "Computing the QA marker", code: `print(String.fromCharCode(${codes}))` });
		}
		// Hold the reply after the tool result, so the screen can be read and the owner can type while it works.
		held.resolve();
		await release.promise;
		return reply("첫 답입니다.");
	},
});

const inbox = paths.OMO_INBOX_HOME;
const org = paths.OMO_ORG_HOME;
const attempts = path.join(inbox, "data", "org-attempts");
const open = new Set();
const screenOf = async (handle) => ((await orca("terminal", "read", "--terminal", handle, "--screen", "--limit", "200")).terminal?.tail ?? []).join("\n");
const receiptOf = (sessionId, kind) => {
	const latest = JSON.parse(fs.readFileSync(path.join(attempts, `${sessionId}.json`), "utf8"));
	const file = path.join(attempts, `${sessionId}.${latest.attempt}.${kind}.json`);
	return fs.existsSync(file) ? { ...JSON.parse(fs.readFileSync(file, "utf8")), mtimeMs: fs.statSync(file).mtimeMs } : null;
};
const tabGone = (handle) => until("the tab to close", async () => {
	const listed = await orca("terminal", "list", "--worktree", worktree);
	return !listed.terminals.some((terminal) => terminal.handle === handle);
}, { timeoutMs: 30000 });

async function launch(launcher, message) {
	const sessionId = randomUUID();
	const name = `orca-live-qa-${sessionId.slice(0, 8)}`;
	const launched = await launcher.launch({ runtime: "headless", cwd: path.join(org, "office", "chief"), sessionId, resume: false, model, thinking: "high", name, message, skills: [] });
	const listed = await orca("terminal", "list", "--worktree", worktree);
	const handle = listed.terminals.find((terminal) => terminal.title === name)?.handle ?? null;
	if (handle) open.add(handle);
	return { sessionId, name, launched, handle };
}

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
	// No retries, so a failed request is the last reply in both modes.
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ extensions: [path.join(repo, "extension", "omo-inbox.ts")], retry: { enabled: false } }));
	// A persona home holds charters, as a real one does.
	const cwd = path.join(org, "office", "chief");
	fs.mkdirSync(cwd, { recursive: true });
	for (const dir of [org, path.join(org, "office"), cwd]) fs.writeFileSync(path.join(dir, "AGENTS.md"), "# QA charter\n");
	const logs = [];
	// The Orca tab path itself, pinned: the default target would run in hc, which this QA does not isolate.
	const launcher = createOrgLauncher({ env, home: inbox, orgHome: org, orgLaunch: { worktree, target: "orca" }, closeTab: true, log: (line) => logs.push(line) });
	fs.mkdirSync(evidence, { recursive: true });

	// live
	const a = await launch(launcher, live);
	check("live: the launcher opens the session in an Orca tab named for it", a.launched.via === "orca" && Boolean(a.handle), JSON.stringify({ launched: a.launched, logs }));
	await Promise.race([held.promise, Bun.sleep(120000).then(() => { throw new Error("the live session never reached the held reply"); })]);
	const screen = await until("the tool result on screen", async () => {
		const text = await screenOf(a.handle);
		return text.includes(marker) ? text : null;
	}, { timeoutMs: 30000 });
	fs.writeFileSync(path.join(evidence, "screen-working.txt"), screen);
	check("live: the tab shows the session and a tool result without a keypress", screen.includes(live) && screen.includes(marker));
	await orca("terminal", "send", "--terminal", a.handle, "--text", ownerLine, "--enter");
	release.resolve();
	const exitA = await until("the live exit record", () => receiptOf(a.sessionId, "exit"), { timeoutMs: 120000 });
	const transcript = fs.readdirSync(path.join(agent, "sessions"), { recursive: true }).find((file) => String(file).endsWith(`_${a.sessionId}.jsonl`));
	const kept = transcript ? fs.readFileSync(path.join(agent, "sessions", String(transcript)), "utf8") : "";
	check("live: owner input typed while it works is answered and kept in the session file", kept.includes(ownerLine) && kept.includes(ownerReply));
	check("live: the session quits by itself with exit code 0", exitA.code === 0 && exitA.signal === null, JSON.stringify(exitA));
	const closedA = await tabGone(a.handle);
	if (closedA) open.delete(a.handle);
	const closeA = receiptOf(a.sessionId, "close");
	check("live: its tab closes after the exit record, with no failed-close record", closedA && closeA === null, JSON.stringify(closeA));

	// fail: the same failing provider, first as `omo -p`, then in an Orca tab.
	const print = planOrgLaunch({ runtime: "headless", cwd, sessionId: randomUUID(), resume: false, model, thinking: "high", name: "orca-live-qa-print", message: printed, skills: [] },
		{ env, exists: fs.existsSync, isDir: (dir) => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true });
	assert(!print.error, JSON.stringify(print));
	const printRun = await output([print.cmd, ...print.args], { cwd: print.cwd, env, windowsVerbatimArguments: print.verbatim === true });
	check("fail: `omo -p` exits 1 when its model request fails", printRun.code === 1, `${printRun.code} ${printRun.stderr.slice(-200)}`);
	const b = await launch(launcher, failing);
	check("fail: the launcher opens the failing session in an Orca tab", b.launched.via === "orca" && Boolean(b.handle), JSON.stringify(b.launched));
	const exitB = await until("the failing exit record", () => receiptOf(b.sessionId, "exit"), { timeoutMs: 120000 });
	check("fail: the Orca session's exit record has code 1, as print mode", exitB.code === 1 && exitB.signal === null, JSON.stringify(exitB));
	const closedB = await tabGone(b.handle);
	if (closedB) open.delete(b.handle);
	check("fail: its tab closes after the exit record", closedB && receiptOf(b.sessionId, "close") === null);

	// headless: launched from Node, as the inbox server runs, so the supervisor and the engine start the way they do there.
	const node = Bun.which("node", { PATH: env.PATH });
	const sessionId = randomUUID();
	const headlessSpec = { runtime: "headless", cwd, sessionId, resume: false, model, thinking: "high", name: "orca-live-qa-headless", message: headless, skills: [] };
	const launchCode = `const { createOrgLauncher } = await import(${JSON.stringify(pathToFileURL(path.join(repo, "src", "org-launch.mjs")).href)});
const launcher = createOrgLauncher(${JSON.stringify({ home: inbox, orgHome: org, orgLaunch: { mode: "headless" } })});
console.log(JSON.stringify(await launcher.launch(${JSON.stringify(headlessSpec)})));`;
	const launchedC = await output([node, "--input-type=module", "-e", launchCode], { env });
	check("headless: the launcher starts the session through its supervisor", JSON.parse(launchedC.stdout || "{}").via === "headless", launchedC.stdout || launchedC.stderr);
	const exitC = await until("the headless exit record", () => receiptOf(sessionId, "exit"), { timeoutMs: 120000 });
	check("headless: its tool ran a console program and the session ended with exit code 0", exitC.code === 0 && toolResults.some((text) => text.includes(consoleChild)), JSON.stringify(exitC));
} finally {
	release.resolve();
	for (const handle of open) {
		// Keep what the tab showed and the launch records before closing it, so a failure can be read afterwards.
		const read = await output(["orca", "terminal", "read", "--terminal", handle, "--screen", "--limit", "200", "--json"]);
		let tail = read.stdout;
		try {
			tail = (JSON.parse(read.stdout).result?.terminal?.tail ?? []).join("\n");
		} catch {
			// keep the raw output
		}
		fs.mkdirSync(evidence, { recursive: true });
		fs.writeFileSync(path.join(evidence, `screen-failure-${handle}.txt`), tail);
		console.log(`Tab ${handle} at failure:\n${tail.split("\n").slice(-40).join("\n")}`);
		await output(["orca", "terminal", "close", "--terminal", handle, "--tab", "--json"]);
	}
	if (fs.existsSync(attempts)) for (const file of fs.readdirSync(attempts)) console.log(`${file}: ${fs.readFileSync(path.join(attempts, file), "utf8").trim().slice(0, 200)}`);
	server.stop(true);
	consoleWindows = await consoleWatch.stop();
	check("no console window opened during the run", consoleWindows.length === 0, JSON.stringify(consoleWindows));
	const after = await realState();
	check("the real omo-inbox Run value and 4387/4388 listeners are unchanged", JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }).replaceAll(profile, "<USERPROFILE>"));
	const leftovers = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`$r='${root.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like "*$r*") } | Select-Object -ExpandProperty ProcessId`]);
	check("no process of this run is left", leftovers.code === 0 && !leftovers.stdout, leftovers.stdout || leftovers.stderr);
	if (!leftovers.stdout) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	else console.log(`Preserving ${root}`);
}
const failed = checks.filter(({ ok }) => !ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exitCode = failed ? 1 : 0;
