#!/usr/bin/env bun
// Real check of the launch targets (README "Launch", orgLaunch.target) in an isolated home with a fake model:
//   hc:      an isolated hc core runs the session; its screen shows a tool result, owner input sent with `hc send` is
//            answered, it quits with exit code 0, and its terminal is removed; a failing model request records code 1.
//   herdr:   an isolated herdr session runs it in the omo-org workspace; same screen, input and exit; its pane closes.
//   orca+hc: the default (no target): the hc session plus an Orca tab attached to it; input typed in the Orca tab
//            reaches it; when it ends the hc terminal is removed and the Orca tab closes by itself. Without hc on PATH
//            the default runs in the Orca tab itself.
// Launches run from Node with the isolated environment, as the inbox server does. No console window may open, and the
// owner's real hc core, default herdr session, omo-inbox Run value and 4387/4388 listeners must be unchanged.
// Usage: bun qa/launch-targets-qa.mjs [--worktree <Orca selector>] [--evidence <dir>]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { watchConsoleWindows } from "./console-windows.mjs";

const repo = path.resolve(import.meta.dir, "..");
const { values } = parseArgs({ options: { worktree: { type: "string" }, evidence: { type: "string" } } });
const worktree = values.worktree ?? `path:${repo.replaceAll("\\", "/")}`;
const evidence = path.resolve(values.evidence ?? path.join(repo, ".omo", "launch-target", "evidence"));
const profile = process.env.USERPROFILE;
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const model = "fake/fake-1";
const ownerLine = "추가 지시: 한 줄만 더";
const ownerReply = "추가 지시를 반영했습니다.";
const marker = "QA_TOOL_RESULT_48";
const tokens = { hc: "org-docket k-261219-hc0001", herdr: "org-docket k-261219-hd0001", orcahc: "org-docket k-261219-oh0001", nohc: "org-docket k-261219-nh0001" };
const failing = { hc: "org-docket k-261219-hf0001", herdr: "org-docket k-261219-hf0002", orcahc: "org-docket k-261219-hf0003" };
const checks = [];
const check = (name, ok, detail = "") => {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

async function output(argv, options = {}) {
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, ...options });
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}
const json = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
};
async function until(name, probe, { timeoutMs = 90000, everyMs = 500 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
		await Bun.sleep(everyMs);
	}
}

const hcExe = Bun.which("hc");
const herdrExe = Bun.which("herdr");
const nodeExe = Bun.which("node");
const orcaExe = Bun.which("orca");
assert(hcExe && herdrExe && nodeExe && orcaExe, "Requires hc, herdr, node and orca on PATH");

const root = path.join(process.env.SystemRoot ?? "C:\\Windows", "Temp", `targets-qa-${randomUUID()}`);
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
for (const dir of [...Object.values(paths), path.join(root, "hc-state"), path.join(root, "hc-config"), path.join(root, "hc-runtime"), path.join(root, "herdr-config")]) fs.mkdirSync(dir, { recursive: true });
const system = Object.fromEntries(["PATH", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS"]
	.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
const env = { ...system, ...paths, DO_NOT_TRACK: "1" };
const hcSession = `qatargets${randomUUID().slice(0, 6)}`;
const hcEnv = { ...env, HC_SESSION: hcSession, XDG_STATE_HOME: path.join(root, "hc-state"), XDG_CONFIG_HOME: path.join(root, "hc-config"), XDG_RUNTIME_DIR: path.join(root, "hc-runtime") };
const herdrSession = `qatargets${randomUUID().slice(0, 6)}`;
const herdrEnv = { ...env, HERDR_SESSION: herdrSession, XDG_CONFIG_HOME: path.join(root, "herdr-config") };
// The real hc core and herdr default session, seen with the owner's own environment.
const ownerEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HC_|HERDR_|OMO_|SENPI_|PI_|INBOX_)/i.test(key)));

async function realState() {
	const run = await output(["reg.exe", "query", runKey, "/v", "omo-inbox"]);
	const listeners = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		"Get-NetTCPConnection -LocalPort 4387,4388 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.LocalPort,$_.OwningProcess }"]);
	const hc = json((await output([hcExe, "--json", "server", "status"], { env: ownerEnv })).stdout);
	const herdr = await output([herdrExe, "workspace", "list"], { env: ownerEnv });
	const state = {
		run: run.stdout.match(/omo-inbox\s+REG_\w+\s+(.+)$/m)?.[1]?.trim() ?? null,
		listeners: listeners.stdout.split(/\r?\n/).filter(Boolean).sort(),
		hcCore: hc?.core?.id ?? null, hcHolder: hc?.holder?.pid ?? null,
		herdrWorkspaces: (json(herdr.stdout)?.result?.workspaces ?? []).map(({ workspace_id: id, label }) => `${id}:${label}`).sort(),
	};
	assert(state.run && state.listeners.length && state.hcCore, `Could not record the real state: ${JSON.stringify(state)}`);
	return state;
}

const before = await realState();
const consoleWatch = await watchConsoleWindows();
const holds = new Map(Object.keys(tokens).map((key) => [tokens[key], { held: Promise.withResolvers(), release: Promise.withResolvers() }]));
const toolResults = [];
function stream(delta, reason) {
	const chunk = (part, finish = null) => ({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fake-1", choices: [{ index: 0, delta: part, finish_reason: finish }] });
	return new Response([chunk({ role: "assistant" }), chunk(delta), chunk({}, reason)].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } });
}
const textOf = (message) => typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
const server = Bun.serve({
	hostname: "127.0.0.1", port: 0,
	async fetch(request) {
		if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("refused", { status: 403 });
		const body = await request.json();
		const users = body.messages.filter((message) => message.role === "user").map(textOf);
		const latest = body.messages.at(-1);
		if (latest?.role === "tool") toolResults.push(textOf(latest));
		if (Object.values(failing).some((token) => users[0]?.includes(token))) return Response.json({ error: { message: "Invalid QA input", type: "invalid_request_error" } }, { status: 400 });
		const token = Object.values(tokens).find((value) => users[0]?.includes(value));
		if (!token) return stream({ content: "확인했습니다." }, "stop");
		if (users.some((text) => text.includes(ownerLine))) return stream({ content: ownerReply }, "stop");
		if (latest?.role === "user") {
			const codes = [...marker].map((char) => char.charCodeAt(0)).join(",");
			return stream({ tool_calls: [{ index: 0, id: "call_qa_marker", type: "function", function: { name: "eval", arguments: JSON.stringify({ language: "js", summary: "Computing the QA marker", code: `print(String.fromCharCode(${codes}))` }) } }] }, "tool_calls");
		}
		const { held, release } = holds.get(token);
		held.resolve();
		await release.promise;
		return stream({ content: "첫 답입니다." }, "stop");
	},
});

const inbox = paths.OMO_INBOX_HOME;
const org = paths.OMO_ORG_HOME;
const attempts = path.join(inbox, "data", "org-attempts");
const cwd = path.join(org, "office", "chief");
const receiptOf = (sessionId, kind) => {
	const latest = json(fs.readFileSync(path.join(attempts, `${sessionId}.json`), "utf8"));
	const file = path.join(attempts, `${sessionId}.${latest.attempt}.${kind}.json`);
	return fs.existsSync(file) ? json(fs.readFileSync(file, "utf8")) : null;
};
const sessionFile = (sessionId) => {
	const file = fs.readdirSync(path.join(agent, "sessions"), { recursive: true }).find((name) => String(name).endsWith(`_${sessionId}.jsonl`));
	return file ? fs.readFileSync(path.join(agent, "sessions", String(file)), "utf8") : "";
};

// Launch the way the inbox server does: from Node, with the server's environment.
// No target is the default (orca+hc).
async function launch(target, token, launchEnv) {
	const sessionId = randomUUID();
	const spec = { runtime: "headless", cwd, sessionId, resume: false, model, thinking: "high", name: `targets-qa-${target ?? "default"}`, message: token, skills: [] };
	const code = `const { createOrgLauncher } = await import(${JSON.stringify(pathToFileURL(path.join(repo, "src", "org-launch.mjs")).href)});
const launcher = createOrgLauncher(${JSON.stringify({ home: inbox, orgHome: org, orgLaunch: { target, worktree }, closeTab: true })});
console.log(JSON.stringify(await launcher.launch(${JSON.stringify(spec)})));`;
	const result = await output([nodeExe, "--input-type=module", "-e", code], { env: launchEnv });
	return { sessionId, result: json(result.stdout.split(/\r?\n/).at(-1)) ?? { stderr: result.stderr } };
}

async function liveScenario(name, token, { start, screen, send, gone }) {
	const { sessionId, result } = await start();
	check(`${name}: the launcher starts the live session there`, Boolean(result.via), JSON.stringify(result));
	await Promise.race([holds.get(token).held.promise, Bun.sleep(120000).then(() => { throw new Error(`${name}: the session never reached the held reply`); })]);
	const shown = await until(`${name} screen`, async () => {
		const text = await screen(result);
		return text.includes(marker) ? text : null;
	}, { timeoutMs: 30000 });
	check(`${name}: its screen shows the session and a tool result without a keypress`, shown.includes(token) || shown.includes(marker));
	fs.mkdirSync(evidence, { recursive: true });
	fs.writeFileSync(path.join(evidence, `${name.replace("+", "-").replaceAll(" ", "-")}-screen.txt`), shown);
	await send(result, ownerLine);
	holds.get(token).release.resolve();
	const exit = await until(`${name} exit record`, () => receiptOf(sessionId, "exit"), { timeoutMs: 120000 });
	const kept = sessionFile(sessionId);
	check(`${name}: owner input is answered and kept in the session file`, kept.includes(ownerLine) && kept.includes(ownerReply));
	check(`${name}: it quits by itself with exit code 0`, exit.code === 0 && exit.signal === null, JSON.stringify(exit));
	check(`${name}: its surface is gone afterwards, with no failed-close record`, await until(`${name} gone`, () => gone(result), { timeoutMs: 30000 }) && receiptOf(sessionId, "close") === null);
	return result;
}

// The same target with a model request that fails: the session runs there, records code 1 as omo -p, and its surface goes.
async function failingScenario(name, start, identity, gone) {
	const { sessionId, result } = await start();
	const exit = await until(`${name} failing exit record`, () => receiptOf(sessionId, "exit"), { timeoutMs: 120000 });
	check(`${name}: a failing model request runs there and records exit code 1, as omo -p`, identity(result) && exit.code === 1 && exit.pid === result.pid, JSON.stringify({ result, exit }));
	check(`${name}: the failing session's surface is gone afterwards`, await until(`${name} failing gone`, () => gone(result), { timeoutMs: 30000 }));
}

const hc = (args, extra = {}) => output([hcExe, ...args], { env: { ...hcEnv, ...extra } });
const herdr = (args) => output([herdrExe, "--session", herdrSession, ...args], { env: herdrEnv });
const orca = async (...args) => json((await output([orcaExe, ...args, "--json"])).stdout)?.result;
let herdrServer = null;
let hcStarted = false;
try {
	fs.writeFileSync(path.join(inbox, "disabled"), "");
	fs.writeFileSync(path.join(inbox, "config.json"), JSON.stringify({ v: 1, port: 4419 }));
	fs.mkdirSync(path.join(paths.HOME, ".omo"), { recursive: true });
	for (const dir of [path.join(paths.HOME, ".omo"), root]) fs.writeFileSync(path.join(dir, "omo.jsonc"), JSON.stringify({ telemetry: { enabled: false } }));
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: {
		baseUrl: `http://127.0.0.1:${server.port}/v1`, api: "openai-completions", apiKey: "x",
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "fake-1", contextWindow: 200000, maxTokens: 4096 }],
	} } }));
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ extensions: [path.join(repo, "extension", "omo-inbox.ts")], retry: { enabled: false } }));
	fs.mkdirSync(cwd, { recursive: true });
	for (const dir of [org, path.join(org, "office"), cwd]) fs.writeFileSync(path.join(dir, "AGENTS.md"), "# QA charter\n");

	// hc
	const started = json((await hc(["--json", "server", "start"])).stdout);
	hcStarted = Boolean(started?.core?.id);
	check("hc: an isolated core starts, apart from the owner's", hcStarted && started.core.id !== before.hcCore, JSON.stringify({ isolated: started?.core?.id, real: before.hcCore }));
	// Gone only on a well-formed list that lacks it; a failed or unreadable list proves nothing.
	const hcGone = async ({ address }) => {
		const listed = await hc(["--json", "ls", "--all"]);
		const terminals = json(listed.stdout)?.terminals;
		return listed.code === 0 && Array.isArray(terminals) && !terminals.some((terminal) => terminal.address === address);
	};
	const orcaGone = async ({ view }) => {
		const listed = await output([orcaExe, "terminal", "list", "--worktree", worktree, "--json"]);
		const terminals = json(listed.stdout)?.result?.terminals;
		return listed.code === 0 && Array.isArray(terminals) && !terminals.some((terminal) => terminal.handle === view);
	};
	const herdrGone = async ({ pane }) => {
		const listed = await herdr(["pane", "list"]);
		const panes = json(listed.stdout)?.result?.panes;
		return listed.code === 0 && Array.isArray(panes) && !panes.some((entry) => entry.pane_id === pane);
	};
	await liveScenario("hc", tokens.hc, {
		start: () => launch("hc", tokens.hc, hcEnv),
		screen: async ({ address }) => (await hc(["read", address])).stdout,
		send: ({ address }, text) => hc(["send", address, text]),
		gone: hcGone,
	});
	await failingScenario("hc", () => launch("hc", failing.hc, hcEnv), (result) => result.via === "hc" && Boolean(result.address), hcGone);

	// orca+hc: the view tab is opened through the Orca CLI, which finds the running app through its own variable.
	const viewEnv = { ...hcEnv, ORCA_USER_DATA_PATH: process.env.ORCA_USER_DATA_PATH ?? path.join(process.env.APPDATA, "orca") };
	const orcahc = await liveScenario("orca+hc", tokens.orcahc, {
		start: () => launch(undefined, tokens.orcahc, viewEnv),
		screen: async ({ view }) => ((await orca("terminal", "read", "--terminal", view, "--screen", "--limit", "200"))?.terminal?.tail ?? []).join("\n"),
		send: ({ view }, text) => output([orcaExe, "terminal", "send", "--terminal", view, "--text", text, "--enter", "--json"]),
		gone: async (result) => await hcGone(result) && await orcaGone(result),
	});
	check("orca+hc: it is the default, and the Orca tab only attaches; it closes by itself when the hc session ends", orcahc.via === "hc" && Boolean(orcahc.view));
	// The default where hc is not installed: the session runs in the Orca tab itself.
	const noHcPath = env.PATH.split(";").filter((dir) => dir && !fs.existsSync(path.join(dir, "hc.exe"))).join(";");
	const nohc = await liveScenario("default without hc", tokens.nohc, {
		start: () => launch(undefined, tokens.nohc, { ...viewEnv, PATH: noHcPath }),
		screen: async ({ handle }) => ((await orca("terminal", "read", "--terminal", handle, "--screen", "--limit", "200"))?.terminal?.tail ?? []).join("\n"),
		send: ({ handle }, text) => output([orcaExe, "terminal", "send", "--terminal", handle, "--text", text, "--enter", "--json"]),
		gone: ({ handle }) => orcaGone({ view: handle }),
	});
	check("default without hc: it runs in the Orca tab itself", nohc.via === "orca" && Boolean(nohc.handle) && nohc.view === undefined, JSON.stringify(nohc));
	await failingScenario("orca+hc", () => launch("orca+hc", failing.orcahc, viewEnv), (result) => result.via === "hc" && Boolean(result.address) && Boolean(result.view),
		async (result) => await hcGone(result) && await orcaGone(result));

	// herdr
	herdrServer = Bun.spawn([herdrExe, "--session", herdrSession, "server"], { env: herdrEnv, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
	await until("the isolated herdr server", async () => (await herdr(["workspace", "list"])).code === 0, { timeoutMs: 20000, everyMs: 250 });
	await liveScenario("herdr", tokens.herdr, {
		start: () => launch("herdr", tokens.herdr, herdrEnv),
		screen: async ({ pane }) => (await herdr(["pane", "read", pane])).stdout,
		send: ({ pane }, text) => herdr(["pane", "run", pane, text]),
		gone: herdrGone,
	});
	await failingScenario("herdr", () => launch("herdr", failing.herdr, herdrEnv), (result) => result.via === "herdr" && Boolean(result.pane), herdrGone);
} finally {
	for (const { release } of holds.values()) release.resolve();
	if (herdrServer) {
		await herdr(["server", "stop"]);
		await Promise.race([herdrServer.exited, Bun.sleep(5000)]);
		await output([herdrExe, "session", "delete", herdrSession], { env: herdrEnv });
	}
	if (hcStarted) await hc(["--json", "server", "stop"]);
	server.stop(true);
	const opened = await consoleWatch.stop();
	check("no console window opened during the run", opened.length === 0, JSON.stringify(opened));
	const after = await realState();
	check("the owner's hc core, default herdr session, Run value and 4387/4388 listeners are unchanged", JSON.stringify(after) === JSON.stringify(before),
		JSON.stringify({ before, after }).replaceAll(profile, "<USERPROFILE>"));
	if (fs.existsSync(attempts)) for (const file of fs.readdirSync(attempts)) if (/\.(exit|close)\.json$/.test(file)) console.log(`${file}: ${fs.readFileSync(path.join(attempts, file), "utf8").trim()}`);
	const leftovers = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`$r='${root.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like "*$r*") } | Select-Object -ExpandProperty ProcessId`]);
	check("no process of this run is left", leftovers.code === 0 && !leftovers.stdout, leftovers.stdout || leftovers.stderr);
	if (!leftovers.stdout) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	else console.log(`Preserving ${root}`);
}
const failedChecks = checks.filter(({ ok }) => !ok).length;
console.log(`${checks.length - failedChecks}/${checks.length} checks passed`);
process.exitCode = failedChecks ? 1 : 0;
