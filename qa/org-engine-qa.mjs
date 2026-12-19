#!/usr/bin/env bun
import { marker } from "../src/org/charter.mjs";
import { orgPaths } from "../src/org/paths.mjs";
import { loadCatalog, skillOf } from "../src/org/skills.mjs";
import { watchConsoleWindows } from "./console-windows.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const repo = path.resolve(import.meta.dir, "..");
const port = 4408;
const endpoint = `http://127.0.0.1:${port}`;
const model = "fake/fake-1";
const lab = "qa-lab";
const headId = "qa-head";
const firstId = "qa-first";
const secondId = "qa-second";
const chiefId = "qa-chief";
const inquiryAnswer = "금요일에 출시하세요.\n목요일에 QA를 마치세요.\n";
const inquiryProgress = "출시 일정과 QA 기록을 확인하는 중";
const criteria = ["Prepare the fixture", "Record the result"];
const reviseText = "Name the week goal after the release check.";
const surveyReport = {
	summary: "The owner is preparing the QA app release.", speakable: "QA 앱 출시를 준비 중입니다.",
	projects: [{ name: "qa-app", what: "QA app release" }],
	findings: [{ claim: "Release work needs a QA team", evidence: [{ kind: "project", ref: "qa-app" }] }],
};
// The plan builds the team and people the E checks already use.
const planFor = (weekTitle) => ({
	v: 1, summary: "One QA team runs the release fixtures.",
	teams: [{
		id: lab, name: "QA Lab", budget: 100, finalGoals: ["QA fixtures pass"],
		head: { id: headId, name: "QA Head", model, thinking: "high", budget: 15 },
		roles: [
			{ id: firstId, name: "QA First", job: "Run QA fixtures", model, budget: 25 },
			{ id: secondId, name: "QA Second", job: "Take coordinated QA fixtures", model, budget: 25 },
		],
		goals: [
			{ id: "q1", period: "quarter", title: "QA release quarter", weight: 3 },
			{ id: "m1", period: "month", title: "QA release month", weight: 3, parent: "q1" },
			{ id: "w1", period: "week", title: weekTitle, weight: 2, parent: "m1" },
		],
	}],
});
const planTitles = (plan) => plan.teams.flatMap((team) => [team.name, team.head.name, ...team.roles.map(({ name }) => name), ...team.goals.map(({ title }) => title)]);
const reflectionReply = "QA reflection complete.";
const FACTS_PROMPT = "Extract durable facts from this payload";
// The owner's sources (contract 3.2-3.5): a fake Screenpipe on this PC and a fake remote command, each planting marker
// strings the organization must never store or show.
const screenKey = "qa-screen-key";
const machine = "QA-MACHINE";
const secrets = { title: "QA-SECRET-TITLE", url: "https://qa-secret.example/path", text: "QA-SECRET-TEXT", element: "QA-SECRET-ELEMENT" };
const privateMarkers = [secrets.title, "qa-secret.example", secrets.text, secrets.element, screenKey, machine, "fake-herdr"];
const remoteHours = Array.from({ length: 15 }, (_, i) => i + 6);
const screenHours = Array.from({ length: 9 }, (_, i) => i + 9);
const learned = {
	preferences: [{ text: "QA-PREF-ALPHA short status lines first", evidence: ["qa-app: 224 owner messages"] }],
	corrections: [{ text: "QA-CORR-BETA no meetings before noon", evidence: ["qa-office: QA-Office.exe 600"] }],
};
const ownGoal = { id: "qa-own", period: "week", title: "QA owner focus", weight: 2, parent: "m1", ownerMinutes: 60 };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const modelHosts = ["openai.com", "chatgpt.com", "anthropic.com", "claude.ai", "generativelanguage.googleapis.com",
	"openrouter.ai", "api.x.ai", "api.mistral.ai", "groq.com", "api.deepseek.com", "api.cohere.ai"];
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const windows = process.platform === "win32";
const inherited = (name) => Object.entries(process.env).find(([key]) => windows ? key.toUpperCase() === name.toUpperCase() : key === name)?.[1];
const profile = path.resolve(windows ? inherited("USERPROFILE") : os.homedir());

function within(parent, target) {
	const rel = path.relative(parent, target);
	return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realTarget(target) {
	const tail = [];
	let ancestor = target;
	while (!fs.existsSync(ancestor)) {
		tail.unshift(path.basename(ancestor));
		const parent = path.dirname(ancestor);
		assert.notEqual(parent, ancestor);
		ancestor = parent;
	}
	return path.join(fs.realpathSync.native(ancestor), ...tail);
}

function isolation() {
	const { values } = parseArgs({ options: { "run-root": { type: "string" }, "inquiry-orca": { type: "string" } } });
	const base = windows ? path.join(inherited("SystemRoot"), "Temp") : os.tmpdir();
	const requestedRoot = path.resolve(values["run-root"] ?? path.join(base, `org-engine-qa-${randomUUID()}`));
	assert(!within(profile, requestedRoot), "Refusing run root under the real user profile");
	const root = realTarget(requestedRoot);
	assert(!within(realTarget(profile), root), "Refusing run root resolving under the real user profile");
	assert(!fs.existsSync(root), "Refusing pre-existing run root");
	const agent = path.join(root, "agent");
	const paths = {
		HOME: path.join(root, "user"),
		USERPROFILE: path.join(root, "user"),
		APPDATA: path.join(root, "roaming"),
		LOCALAPPDATA: path.join(root, "local"),
		TEMP: path.join(root, "tmp"),
		OMO_INBOX_HOME: path.join(root, "inbox"),
		OMO_ORG_HOME: path.join(root, "org"),
		OMO_CODING_AGENT_DIR: agent,
		PI_CODING_AGENT_DIR: agent,
		SENPI_CODING_AGENT_DIR: agent,
	};
	assert(Object.values(paths).every((dir) => within(root, dir) && !within(realTarget(profile), dir)));
	console.log("Isolation paths:");
	for (const [key, value] of Object.entries(paths)) console.log(`  ${key}=${value}`);
	const system = Object.fromEntries(
		["PATH", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"]
			.flatMap((key) => inherited(key) === undefined ? [] : [[key, inherited(key)]]),
	);
	const inquiryOrca = values["inquiry-orca"] ?? null;
	// The Orca CLI finds the running app through its runtime file under the real APPDATA. Only Orca CLI calls get that
	// location (ORCA_USER_DATA_PATH, Orca's own variable); sessions keep the isolated environment.
	const orcaData = inquiryOrca ? inherited("ORCA_USER_DATA_PATH") ?? path.join(inherited("APPDATA"), "orca") : null;
	return { root, paths, env: { ...system, ...paths, TMP: paths.TEMP, TMPDIR: paths.TEMP }, inquiryOrca, orcaData };
}

function json(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

function readLines(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
	const lines = text.split("\n");
	lines.pop();
	return lines.filter(Boolean).map((line) => JSON.parse(line));
}

function readJson(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

function list(dir) {
	try {
		return fs.readdirSync(dir);
	} catch (error) {
		if (error.code === "ENOENT") return [];
		throw error;
	}
}

async function serverMain({ url, home, webDir, port, config, engine, model, orcaData }) {
	const { default: cp } = await import("node:child_process");
	const { default: fs } = await import("node:fs");
	const { default: http } = await import("node:http");
	const { default: path } = await import("node:path");
	const { syncBuiltinESMExports } = await import("node:module");
	const send = (kind, data) => console.log(JSON.stringify({ kind, ...data }));
	const spawn = cp.spawn;
	cp.spawn = function (exe, args, opts) {
		// A headless session starts through its supervisor; the record names the engine run it will start, and its
		// pid is the supervisor's, whose tree holds the engine.
		const supervised = args?.[1] === "--org-headless-supervisor" ? JSON.parse(Buffer.from(args[2], "base64url")).plan : null;
		const run = supervised ?? { cmd: exe, args, cwd: opts?.cwd };
		if (run.cmd === engine) {
			if (run.args[0] !== "-p" || run.args[run.args.indexOf("--model") + 1] !== model) throw new Error("Refusing unsafe headless engine arguments");
		}
		const orcaCli = orcaData && /^orca(\.exe)?$/i.test(path.basename(exe));
		const child = spawn.call(this, exe, args, orcaCli ? { ...opts, env: { ...opts?.env ?? process.env, ORCA_USER_DATA_PATH: orcaData } } : opts);
		if (child.pid) {
			send("spawn", { pid: child.pid, exe: run.cmd, args: run.args, cwd: run.cwd });
			child.once("exit", (code) => send("exit", { pid: child.pid, code }));
		}
		return child;
	};
	const controlRoot = path.join(home, "control");
	const rename = fs.renameSync;
	fs.renameSync = function (from, to) {
		const control = typeof to === "string" && to.endsWith(".json") && path.dirname(path.dirname(to)) === controlRoot
			? JSON.parse(fs.readFileSync(from, "utf8")) : null;
		const result = rename.call(this, from, to);
		if (control?.type === "session-control" && control.action === "close") {
			send("close", { sessionId: path.basename(path.dirname(to)), deliveryId: control.deliveryId });
		}
		return result;
	};
	syncBuiltinESMExports();
	const emit = http.Server.prototype.emit;
	http.Server.prototype.emit = function (event, req, res) {
		if (event === "request") {
			const url = new URL(req.url, "http://127.0.0.1");
			const read = req.method === "GET" && url.searchParams.has("session") && /^\/api\/org\/(?:dockets|work)\/[^/]+$/.test(url.pathname);
			const command = req.method === "POST" && url.pathname === "/api/org/cmd";
			if (read || command) {
				const chunks = [];
				if (command) req.on("data", (chunk) => chunks.push(chunk));
				let body;
				const end = res.end;
				res.end = function (chunk, ...args) {
					body = chunk;
					return end.call(this, chunk, ...args);
				};
				res.once("finish", () => {
					const response = body ? JSON.parse(body) : {};
					if (read) send("read", { url: req.url, status: res.statusCode, state: response.state });
					else {
						const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
						const { sessionId, commandId, verb, args } = payload;
						send("command", { sessionId, commandId, verb, workId: args?.workId, status: res.statusCode, ok: response.ok });
					}
				});
			}
		}
		return emit.apply(this, arguments);
	};
	const { createServer } = await import(url);
	const server = createServer({ home, webDir, port, config });
	const address = await server.listen();
	send("listening", address);
	// `--inquiry-orca`: the QA switches launches between Orca and headless with one line each; the launcher reads the mode
	// at each launch from this same object.
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (text) => {
		for (const mode of text.split(/\r?\n/).filter((line) => line === "orca" || line === "headless")) {
			config.orgLaunch.mode = mode;
			send("mode", { mode });
		}
	});
	await new Promise((resolve) => process.once("SIGTERM", resolve));
	await server.close();
}

function streamingReply(tool, id, reflection = false) {
	const chunk = (delta, reason = null, usage) => ({
		id, object: "chat.completion.chunk", created: 1, model: model.split("/")[1],
		choices: usage ? [] : [{ index: 0, delta, finish_reason: reason }],
		...(usage ? { usage } : {}),
	});
	const frames = [chunk({ role: "assistant" })];
	if (tool) {
		frames.push(chunk({ tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: {
			name: tool.name, arguments: JSON.stringify(tool.args),
		} }] }));
	} else {
		frames.push(chunk({ content: reflection ? reflectionReply : "QA complete." }));
	}
	const outputTokens = reflection ? 17 : 16;
	frames.push(chunk({}, tool ? "tool_calls" : "stop"),
		chunk({}, null, { prompt_tokens: 24, completion_tokens: outputTokens, total_tokens: 24 + outputTokens }));
	return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

function evalCall(commands, summary) {
	// Pass argv directly to Node, so CLI text and paths do not become shell syntax.
	return { name: "eval", args: {
		language: "js", summary,
		code: `for (const argv of ${JSON.stringify(commands)}) {
	const child = Bun.spawn(argv, { cwd: process.cwd(), env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	if (code !== 0) throw new Error(\`CLI exit \${code}: \${err}\`);
	const text = out.trim();
	if (argv.includes("--json")) {
		print((text.match(/[\\s\\S]{1,400}/g) ?? []).map((part) => "qa-cli:" + part).join("\\n"));
	} else {
		print(text);
	}
}`,
	} };
}

function tryCall(commands, summary) {
	// Like evalCall, but a refused command is data: each command prints its exit code and its output lines.
	return { name: "eval", args: {
		language: "js", summary,
		code: `for (const [index, argv] of ${JSON.stringify(commands)}.entries()) {
	const child = Bun.spawn(argv, { cwd: process.cwd(), env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	print(["qa-try " + index + " " + code, ...(out + "\\n" + err).split(/\\r?\\n/).filter(Boolean).map((line) => "qa-out " + index + " " + line)].join("\\n"));
}`,
	} };
}

function tryOutcome(message, index) {
	const lines = textOf(message).split(/\r?\n/);
	const head = lines.find((line) => line.startsWith(`qa-try ${index} `));
	assert(head, `No outcome of try ${index}: ${textOf(message).slice(0, 400)}`);
	const prefix = `qa-out ${index} `;
	return { code: Number(head.split(" ")[2]), lines: lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)) };
}

function filesUnder(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile()).map((file) => path.join(file.parentPath, file.name));
}

function textOf(message) {
	return typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
}

const LAUNCH_TOKEN = /^org-(?:docket k|order w)-[a-z0-9-]+$/;
const textParts = (message) => (typeof message?.content === "string" ? [message.content] : (message?.content ?? []).map(({ text }) => text));
const blocksOf = (parts) => JSON.stringify(parts.map((part) => part?.slice(0, 240)));

function launchToken(message) {
	const parts = textParts(message);
	// The engine inserts its own context and first-launch guidance as separate text blocks.
	const tokens = parts.filter((text) => LAUNCH_TOKEN.test(text));
	assert.equal(tokens.length, 1, `Expected one stand-alone launch token in the user message (blocks: ${blocksOf(parts)})`);
	return tokens[0];
}

/** Since omo 5.1.135 the engine adds user messages of its own at tool boundaries (task guidance in an `<omo-...>` block). They are not prompts. */
function isEngineNotice(message) {
	if (message.role !== "user") return false;
	const parts = textParts(message);
	if (parts.some((text) => LAUNCH_TOKEN.test(text))) return false;
	assert(parts.length > 0 && parts.every((text) => /^<omo-[a-z-]+>/.test(text ?? "")), `Unexpected user message without a launch token (blocks: ${blocksOf(parts)})`);
	return true;
}

function reflectionAttachment(message, memoryRoot) {
	const parts = typeof message?.content === "string" ? [message.content] : (message?.content ?? []).map(({ text }) => text);
	const attachments = parts.flatMap((part) => [...(part ?? "").matchAll(/(?:^|\n)<file name="([^"\r\n]*[\\/]reflection-task\.md)">/g)]);
	if (!attachments.length) return null;
	assert.equal(attachments.length, 1);
	const file = path.resolve(attachments[0][1]);
	const agents = path.join(memoryRoot, "agents");
	assert(within(agents, file), "Reflection attachment is outside isolated memory");
	const [identity, runtime, reflection, runs, run, name] = path.relative(agents, file).split(path.sep);
	assert(runtime === "runtime" && reflection === "reflection" && runs === "runs" && run && name === "reflection-task.md");
	return { file, identity };
}

function cliRecord(result, id) {
	const text = textOf(result);
	const chunks = text.split("\n").filter((line) => line.startsWith("qa-cli:")).map((line) => line.slice("qa-cli:".length));
	assert(chunks.length, `No CLI JSON record for ${id}: ${JSON.stringify(result.content)}`);
	const record = JSON.parse(chunks.join(""));
	assert.equal(record.id, id);
	return record;
}

function memoryCall(sentinel) {
	return { name: "memory", args: {
		command: "create", file_path: `reference/${sentinel}.md`, description: "QA memory sentinel",
		file_text: sentinel, reason: "Record QA sentinel", source: "agent",
	} };
}

function mentionsFile(dir, sentinel) {
	return fs.existsSync(dir) && fs.readdirSync(dir, { recursive: true, withFileTypes: true })
		.some((file) => file.isFile() && fs.readFileSync(path.join(file.parentPath, file.name)).includes(sentinel));
}

function transcriptFiles(dir) {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((file) => file.isFile() && file.name.endsWith(".jsonl"))
		.map((file) => path.join(file.parentPath, file.name));
}

function assistantTurns(file) {
	return readLines(file).filter(({ message }) => message?.role === "assistant" && message.usage);
}

function modelHost(host) {
	return modelHosts.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function requestTarget(request, origin) {
	const raw = request.method === "CONNECT" && !request.url.includes("://") ? `https://${request.url}` : request.url;
	const url = URL.canParse(raw) ? new URL(raw) : null;
	const host = (url?.hostname || "unknown").toLowerCase().replace(/\.$/, "");
	return {
		allowed: request.method === "POST" && url?.origin === origin && url.pathname === "/v1/chat/completions" && !url.search,
		method: request.method,
		host,
		port: Number(url?.port || (url?.protocol === "https:" ? 443 : url?.protocol === "http:" ? 80 : 0)),
		modelHost: modelHost(host),
	};
}

class InboxIsolationError extends Error {}

function assertInboxHasNoRunMarkers(home, startedAt, { sessionIds, docketIds, workIds, root }) {
	const needles = [
		...sessionIds.map((id) => ["session ID", id]),
		...docketIds.map((id) => ["docket ID", id]),
		...workIds.map((id) => ["work ID", id]),
		...[...new Set([root, root.replaceAll("\\", "/"), JSON.stringify(root).slice(1, -1)])].map((value) => ["run root", value]),
	].map(([kind, value]) => [kind, value.toLowerCase()]);
	const names = sessionIds.map((id) => id.toLowerCase());
	const problem = (file, finding) => new InboxIsolationError(`Real inbox: ${JSON.stringify(path.relative(home, file) || ".")} (${finding})`);
	function read(file, operation) {
		try {
			return operation();
		} catch (error) {
			// Live inbox writers can remove an entry between enumeration and the read.
			if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
			throw problem(file, `read failed: ${error.code ?? "unknown"}`);
		}
	}
	function visit(dir) {
		for (const entry of read(dir, () => fs.readdirSync(dir, { withFileTypes: true })) ?? []) {
			const file = path.join(dir, entry.name);
			if (names.some((id) => entry.name.toLowerCase().includes(id))) throw problem(file, "session ID in name");
			if (entry.isDirectory()) visit(file);
			if (!entry.isFile()) continue;
			const stat = read(file, () => fs.lstatSync(file));
			if (!stat?.isFile() || stat.mtimeMs < startedAt) continue;
			const text = read(file, () => fs.readFileSync(file, "utf8"))?.toLowerCase();
			if (text === undefined) continue;
			const marker = needles.find(([, value]) => text.includes(value));
			if (marker) throw problem(file, `${marker[0]} in contents`);
		}
	}
	visit(home);
}

async function runQa({ root, paths, env, inquiryOrca, orcaData }) {
	const startedAt = Date.now();
	const realInbox = path.join(profile, ".omo-inbox");
	const inbox = paths.OMO_INBOX_HOME;
	const org = paths.OMO_ORG_HOME;
	const agent = paths.OMO_CODING_AGENT_DIR;
	const memory = path.join(paths.HOME, ".omo", "memory");
	const tabsFile = path.join(root, "tabs.jsonl");
	const modelSink = path.join(root, "model-sink");
	const events = new EventEmitter();
	const serverRecords = [];
	const requests = [];
	const reflections = [];
	const factsRequests = [];
	const calls = new Map();
	const refused = new Map();
	const spawned = new Map();
	const processReceipt = [];
	let traceOrder = 0;
	const children = new Map();
	const P = orgPaths(org);
	// The run's policy zone puts its clock at 01:xx local: inside the quiet run of the seeded routine (23-03) and, once the
	// owner's early hours are added at S6, inside his active hours. "Local" below always means this zone.
	let offsetHours = ((1 - new Date().getUTCHours()) % 24 + 24) % 24;
	if (offsetHours > 12) offsetHours -= 24;
	const tz = `${offsetHours < 0 ? "-" : "+"}${String(Math.abs(offsetHours)).padStart(2, "0")}:00`;
	const tzMs = offsetHours * HOUR;
	const local = (ms) => new Date(ms + tzMs);
	const localMidnight = Math.floor((Date.now() + tzMs) / DAY) * DAY - tzMs;
	const profileRun = {};
	const weekRun = {};
	const snapshot = (file) => fs.existsSync(file) ? { mtimeMs: fs.statSync(file).mtimeMs, text: fs.readFileSync(file, "utf8") } : null;
	const fakeRemote = path.join(root, "fake-herdr.mjs");
	const slowStarted = path.join(root, "slow-started");
	const slowRelease = path.join(root, "slow-release");
	const screenRequests = [];
	let screenServer;
	let fault;
	let engineServer;
	let watcher;
	let before;
	let consoleWatch = null;
	let consoleWindows = null;
	let serverTail = "";
	let tabTail = "";
	const refusals = () => [...refused.values()];
	const wake = () => events.emit("change");
	const fail = (error) => { fault ??= error; wake(); };
	const recordSpawn = (record) => {
		const running = { ...record, stopped: false };
		spawned.set(record.pid, running);
		processReceipt.push(running);
		return running;
	};
	const engine = Bun.which("omo", { PATH: env.PATH });
	const node = Bun.which("node", { PATH: env.PATH });
	assert(engine && node, "Requires omo and Node on PATH");
	assert(!/\.(cmd|bat)$/i.test(engine), "Requires a direct omo executable, not a batch shim");
	const cli = path.join(repo, "bin", "inbox.mjs");
	const callCli = (args, summary) => evalCall(args.map((argv) => [node, cli, "org", ...argv]), summary);
	const workEvents = (id) => list(path.join(org, "ledger")).filter((name) => /^events-.*\.jsonl$/.test(name))
		.flatMap((name) => readLines(path.join(org, "ledger", name))).filter((event) => event.workId === id);
	const sessionLog = () => readLines(path.join(org, "sessions.jsonl"));
	let launchMode = null;
	const orcaCli = Bun.which("orca", { PATH: env.PATH });
	async function orcaTerminals() {
		const result = await output([orcaCli, "terminal", "list", "--worktree", inquiryOrca, "--json"], { ORCA_USER_DATA_PATH: orcaData });
		assert.equal(result.code, 0, result.stderr || result.stdout || `orca terminal list exited ${result.code}`);
		return JSON.parse(result.stdout).result.terminals;
	}
	// Follows the tab the launcher opened for the next Orca launch, named by that launch's own receipt, until it closes,
	// keeping each screen read. No other tab is read or closed.
	const attemptsDir = () => path.join(inbox, "data", "org-attempts");
	const spawningReceipts = () => list(attemptsDir()).filter((name) => name.endsWith(".spawning"));
	async function watchOrcaTab(known) {
		const deadline = Date.now() + 240_000;
		let handle = null;
		const screens = [];
		const cli = { ORCA_USER_DATA_PATH: orcaData };
		while (Date.now() < deadline) {
			if (!handle) {
				const receipt = spawningReceipts().find((name) => !known.has(name));
				handle = receipt ? readJson(path.join(attemptsDir(), receipt))?.handle ?? null : null;
			}
			if (handle) {
				const terminals = await orcaTerminals();
				if (!terminals.some((terminal) => terminal.handle === handle)) return { handle, screens, gone: true };
				const read = await output([orcaCli, "terminal", "read", "--terminal", handle, "--screen", "--limit", "200", "--json"], cli);
				if (read.code === 0) screens.push((JSON.parse(read.stdout).result.terminal?.tail ?? []).join("\n"));
			}
			await Bun.sleep(300);
		}
		if (handle) await output([orcaCli, "terminal", "close", "--terminal", handle, "--tab", "--json"], cli);
		return { handle, screens, gone: false };
	}
	function verifyRealInbox(stage) {
		const sessions = new Set(sessionLog().map(({ sessionId }) => sessionId));
		for (const { sessionId } of readLines(tabsFile)) sessions.add(sessionId);
		for (const { kind, exe, args } of serverRecords) {
			if (kind !== "spawn" || exe !== engine) continue;
			const flag = args.findIndex((arg) => arg === "--session" || arg === "--session-id");
			if (flag !== -1) sessions.add(args[flag + 1]);
		}
		for (const { file } of reflections) {
			for (const transcript of transcriptFiles(path.dirname(file))) {
				const session = readLines(transcript).find(({ type }) => type === "session");
				if (session?.id) sessions.add(session.id);
			}
		}
		const recordIds = (dir, prefix) => list(dir).filter((name) => name.startsWith(`${prefix}-`) && name.endsWith(".json"))
			.map((name) => path.basename(name, ".json"));
		const docketIds = recordIds(path.join(org, "dockets"), "k");
		const workIds = recordIds(path.join(org, "ledger", "work"), "w");
		assertInboxHasNoRunMarkers(realInbox, startedAt, { sessionIds: [...sessions], docketIds, workIds, root });
		console.log(`Real inbox isolation (${stage}): no matches for ${sessions.size} session IDs, ${docketIds.length} docket IDs, ${workIds.length} work IDs or the run path`);
	}
	const personaOf = (id) => readJson(path.join(org, "registry.json")).personas.find((item) => item.id === id);
	const expectedReceipt = new Set();
	const pass = (id, description) => {
		const label = typeof id === "number" ? `E${id}` : id;
		assert(!expectedReceipt.has(label));
		expectedReceipt.add(label);
		console.log(`PASS ${label}: ${description}`);
	};
	function reportFor(record, resumed) {
		const file = path.join(root, `${record.id}-report.json`);
		const report = { summary: "Fixture checked.", speakable: "완료했습니다.", evidence: [], asks: [],
			doneWhen: record.doneWhen.map((criterion, index) => {
				const met = resumed || !record.title.startsWith("rework:") || index < record.doneWhen.length - 1;
				return { criterion, met, evidence: met ? "QA fixture" : "" };
			}) };
		json(file, report);
		const checkpointRead = resumed && record.title.startsWith("wait:") ? [["order", "show", record.id, "--json"]] : [];
		return { report, args: [["order", "ack", record.id], ...checkpointRead, ["order", "report", record.id, "--file", file]] };
	}
	const check = (label, test) => new Promise((resolve, reject) => {
		let pending = false;
		let again = false;
		let finished = false;
		const timeout = setTimeout(() => finish(new Error(`Timed out: ${label}\nRefused egress: ${JSON.stringify(refusals())}\nServer: ${serverTail}\nTab: ${tabTail}`)), 30_000);
		function finish(error, value) {
			finished = true;
			clearTimeout(timeout);
			events.off("change", tryRead);
			if (error) reject(error);
			else resolve(value);
		}
		async function tryRead() {
			if (pending) {
				again = true;
				return;
			}
			pending = true;
			try {
				do {
					again = false;
					if (fault) throw fault;
					const value = await test();
					if (!finished && value) finish(null, value);
				} while (again && !finished);
			} catch (error) {
				finish(error);
			} finally {
				pending = false;
			}
		}
		events.on("change", tryRead);
		tryRead();
	});
	const spawn = (args, options) => {
		const child = Bun.spawn(args, { env, stdin: "ignore", stderr: "pipe", stdout: "pipe", windowsHide: true, ...options });
		const receipt = recordSpawn({ pid: child.pid, exe: path.basename(args[0]) });
		children.set(child.pid, child);
		child.exited.then((code) => {
			Object.assign(receipt, { stopped: true, code, exitOrder: ++traceOrder });
			wake();
		});
		return child;
	};
	async function output(args, extraEnv = {}) {
		const child = spawn(args, { cwd: root, timeout: 10_000, env: { ...env, ...extraEnv } });
		const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
		return { code, stdout: stdout.trim(), stderr: stderr.trim() };
	}
	const powershell = (code) => output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", code]);
	async function registry() {
		if (!windows) return null;
		const result = await output(["reg.exe", "query", runKey, "/v", "omo-inbox"]);
		const match = result.stdout.match(/^\s*omo-inbox\s+(REG_\w+)\s+(.+)\s*$/mi);
		assert(result.code === 0 && match, "Could not record the real HKCU Run value");
		return { type: match[1], data: match[2].trimEnd() };
	}
	async function listeners() {
		if (!windows) return null;
		const result = await powershell("Get-NetTCPConnection -LocalPort 4387,4388 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.LocalPort,$_.OwningProcess }");
		assert(!result.stderr, result.stderr);
		return result.stdout.split(/\r?\n/).filter(Boolean).sort();
	}
	async function restoreIfChanged(original, observed) {
		if (JSON.stringify(original) === JSON.stringify(observed)) return;
		const result = await output(["reg.exe", "add", runKey, "/v", "omo-inbox", "/t", original.type, "/d", original.data, "/f"]);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(await registry(), original);
		throw new Error("BLOCKED: the real omo-inbox Run value changed during the tab run; restored and verified original value");
	}
	async function stop(pid) {
		if (!spawned.has(pid) || spawned.get(pid).stopped) return;
		if (windows) await output(["taskkill.exe", "/pid", String(pid), "/t", "/f"]);
		else children.get(pid)?.kill();
		await children.get(pid)?.exited;
	}
	async function api(route, body, timeoutMs = 10_000) {
		if (fault) throw fault;
		const response = await fetch(endpoint + route, {
			...(body ? { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" }, body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(timeoutMs),
		});
		const data = await response.json();
		assert(response.ok, `${route}: ${response.status} ${JSON.stringify(data)}`);
		return data;
	}
	const cmd = async (verb, args) => (await api("/api/org/cmd", { commandId: randomUUID(), verb, args })).result;
	const status = () => api("/api/org/state");
	const docketRecord = (id) => api(`/api/org/dockets/${id}`);
	const workRecord = (id) => api(`/api/org/work/${id}`);
	async function openOrder(title, personaId) {
		const { draft } = await cmd("work.draft", { to: { org: lab, personaId }, title, body: "Complete the QA fixture.",
			why: "Verify real engine organization routing.", doneWhen: criteria, reversible: "yes" });
		const { token } = await api("/api/org/confirm", { subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" });
		const { result: { workId } } = await api("/api/org/cmd", { commandId: randomUUID(), verb: "work.confirm", args: { draftId: draft.id }, confirm: token });
		return workId;
	}
	function startTab(spec) {
		assert.equal(spec.model, model);
		assert.equal(spec.runtime, "tab");
		assert(within(org, spec.cwd) && /^org-docket k-[a-z0-9-]+$/.test(spec.message));
		return spawn([engine, "--no-extensions", "--no-approve", "--no-skills", "--no-prompt-templates", "--offline",
			"-e", path.join(repo, "extension", "omo-inbox.ts"), "--session-id", spec.sessionId,
			"--model", model, "--thinking", spec.thinking, "--name", spec.name, spec.message],
		{
			cwd: spec.cwd,
			terminal: { cols: 120, rows: 40, data: (_terminal, data) => {
				tabTail = (tabTail + Buffer.from(data).toString()).slice(-1600);
				wake();
			} },
		});
	}
	async function onboard(id, { first = false } = {}) {
		const home = path.resolve(personaOf(id).home);
		const spec = await check(`onboarding tab for ${id}`, () => readLines(tabsFile).find((entry) => path.resolve(entry.cwd) === home));
		const docketId = spec.message.split(" ")[1];
		assert.equal((await docketRecord(docketId)).kind, "onboard");
		const tab = startTab(spec);
		const read = await check(`persona ${id} docket show`, () => serverRecords.find((r) =>
			r.kind === "read" && r.url === `/api/org/dockets/${docketId}?session=${spec.sessionId}` && r.status === 200));
		if (first) {
			assert.deepEqual(await registry(), before.run);
			console.log(`First tab ${tab.pid}: ${JSON.stringify(read)}`);
			verifyRealInbox("first tab");
		}
		await check(`onboard docket done for ${id}`, async () => (await docketRecord(docketId)).state === "done");
		const persona = personaOf(id);
		const memoryFile = path.join(memory, "agents", persona.memoryId, "repo", "reference", `onboard-${id}.md`);
		assert.match(fs.readFileSync(memoryFile, "utf8"), new RegExp(`onboard-${id}`));
		const threadEvents = path.join(inbox, "data", "threads", spec.sessionId, "events");
		await check(`onboarding thread item for ${id}`, () => list(threadEvents).some((name) =>
			name.endsWith(".json") && readJson(path.join(threadEvents, name))?.type === "item"));
		assert.equal(tab.exitCode, null, `E5: ${id} tab exited before the closing tick`);
		await cmd("telemetry.record", { event: "qa.tick" });
		const exit = await check(`onboarding PTY for ${id} exits via inbox close`, () => spawned.get(tab.pid).stopped && spawned.get(tab.pid));
		const close = serverRecords.find((record) => record.kind === "close" && record.sessionId === spec.sessionId);
		assert(close && close.order < exit.exitOrder, `E5: no server close control for ${id} before the tab exited`);
		assert.equal(exit.code, 0);
		console.log(`Onboarding ${id}: memory written, docket done, close ${close.deliveryId} preceded tab ${tab.pid} exit`);
		return spec;
	}
	fs.mkdirSync(root);
	try {
		for (const dir of new Set(Object.values(paths))) fs.mkdirSync(dir, { recursive: true });
		before = { run: await registry(), listeners: await listeners() };
		// Nothing this run starts may open a console window (the owner's screen stays quiet).
		consoleWatch = await watchConsoleWindows();
		watcher = fs.watch(root, { recursive: true }, wake);
		watcher.on("error", fail);
		engineServer = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			async fetch(request) {
				const { allowed, method, host, port, modelHost } = requestTarget(request, engineServer.url.origin);
				if (!allowed) {
					const safeHost = host.endsWith(".ts.net") ? "<machine>.<tailnet>.ts.net" : host;
					const key = JSON.stringify([method, safeHost, port]);
					const previous = refused.get(key);
					refused.set(key, { method, host: safeHost, port, count: (previous?.count ?? 0) + 1 });
					if (modelHost) fail(new Error(`BLOCKED: refused model provider ${safeHost}:${port}`));
					return new Response("QA egress refused", { status: 403 });
				}
				try {
					const body = await request.json();
					assert.equal(body.model, model.split("/")[1]);
					const users = body.messages.filter((message) => message.role === "user");
					const attachment = reflectionAttachment(users[0], memory);
					if (attachment) {
						const system = body.messages.filter(({ role }) => role === "system").map(textOf).join("\n");
						reflections.push({ ...attachment, system });
						wake();
						return streamingReply(null, `reflection_${reflections.length}`, true);
					}
					// An interactive session (I1 in Orca) also runs the engine's facts extraction, which print mode only queues.
					if (users.some((message) => textOf(message).includes(FACTS_PROMPT))) {
						factsRequests.push({ cwd: textOf(users[0]).match(/<cwd>([^<]+)<\/cwd>/)?.[1] ?? null });
						wake();
						return streamingReply(null, `facts_${factsRequests.length}`);
					}
					const messages = body.messages.filter((message) => !isEngineNotice(message));
					const prompts = messages.filter((message) => message.role === "user");
					const first = launchToken(prompts[0]);
					const user = prompts.at(-1);
					const token = launchToken(user);
					assert.equal(first, token, "Session carried different initial and current launch tokens");
					const resumed = prompts.length > 1;
					const [, subject, subjectId] = /^org-(docket|order) ([a-z0-9-]+)$/.exec(token);
					const latest = messages.at(-1);
					const entry = { messages: body.messages, tools: body.tools, token, latest, first, resumed };
					requests.push(entry);
					assert(body.tools.some((tool) => tool.function?.name === "eval"), "First persona did not offer eval");
					const id = String(requests.length);
					let tool = null;
					let action = null;
					if (latest === user) {
						action = "show";
						tool = callCli([[subject, "show", subjectId, "--json"]], "Read organization record");
					} else if (latest.role === "tool") {
						const prior = calls.get(latest.tool_call_id);
						assert(prior?.action, `No scripted action for tool result ${latest.tool_call_id}: ${JSON.stringify(latest.content).slice(0, 1300)}`);
						if (prior?.action === "show") {
							const record = cliRecord(latest, subjectId);
							entry.record = record;
							const done = ["docket", "done", record.id];
							if (record.kind === "onboard") {
								action = "onboard-memory";
								tool = memoryCall(`onboard-${record.facts.persona.id}`);
							} else if (record.kind === "route") {
								const { work, personas } = record.facts;
								const target = personas.find((persona) => persona.id === work.requested);
								assert(target, "Route facts omitted requested assignee");
								action = "assign";
								tool = callCli([["assign", work.id, "--to", target.id], done], "Assign order and close route docket");
							} else if (record.kind === "check") {
								const { work, report } = record.facts;
								const unmet = report.doneWhen.find((result) => result.met !== true);
								action = "check";
								const decision = unmet ? ["--rework", unmet.criterion] : ["--accept"];
								tool = callCli([["check", work.id, ...decision], done], "Check report and close check docket");
							} else if (record.kind === "survey") {
								const file = path.join(root, `${record.id}-survey.json`);
								json(file, surveyReport);
								action = "survey";
								tool = callCli([["owner", "observe"], ["survey", "report", "--file", file], ["consultant", "hire", "--name", "QA Consultant"], done],
									"File the survey, hire the consultant and close the survey docket");
							} else if (record.kind === "consult" || (record.kind === "revise" && record.facts.plan)) {
								const file = path.join(root, `${record.id}-plan.json`);
								json(file, planFor(record.kind === "consult" ? "QA release week" : "QA release check week"));
								action = record.kind === "consult" ? "consult" : "revise-plan";
								tool = callCli([["plan", "propose", "--file", file], done], "File the organization plan and close the docket");
							} else if (record.kind === "profile") {
								const file = path.join(root, `${record.id}-learn.json`);
								json(file, learned);
								profileRun.facts = record.facts;
								action = "profile-learn";
								tool = callCli([["owner", "learn", "--file", file]], "File what was learned about the owner");
							} else if (record.kind === "inquiry") {
								const file = path.join(root, `${record.id}-answer.txt`);
								action = "inquiry";
								tool = evalCall([
									[node, "-e", "require('node:fs').writeFileSync(process.argv[1], process.argv[2])", file, inquiryAnswer],
									[node, cli, "org", "inquiry", "progress", record.id, "--text", inquiryProgress],
									[node, cli, "org", "inquiry", "answer", record.id, "--file", file],
								], "Report progress, write the chief's answer and file it from this docket's session");
							} else if (record.kind === "weekplan") {
								const { week, proposal } = record.facts;
								const placements = proposal.placements.map(({ org: team, goalId, start, end }) => ({ org: team, goalId, start, end }));
								// The chief moves one placement into the first quiet hour still ahead in this week.
								const quiet = readJson(P.routine).quiet;
								let slot = Math.ceil(Date.now() / HOUR) * HOUR + HOUR;
								while (!quiet[local(slot).getUTCHours()]) slot += HOUR;
								assert(slot + 30 * MINUTE <= Date.parse(week.end), "No quiet hour left in this week");
								const moved = { org: lab, goalId: ownGoal.id, start: new Date(slot).toISOString(), end: new Date(slot + 30 * MINUTE).toISOString() };
								const bad = path.join(root, `${record.id}-moved.json`);
								json(bad, { week: week.key, placements: [...placements, moved] });
								json(path.join(root, `${record.id}-week.json`), { week: week.key, placements });
								Object.assign(weekRun, { facts: record.facts, placements, moved, movedIndex: placements.length,
									before: { calendar: snapshot(P.calendar), plan: snapshot(P.weekplan) } });
								action = "weekplan-moved";
								tool = tryCall([[node, cli, "org", "week", "place", "--file", bad]], "File the week plan with one placement moved into a quiet hour");
							} else if (record.kind === "demand") {
								// The accepted plan gave the team goals, so its head is asked what the goals demand; the fixture asks nothing.
								action = "demand";
								tool = callCli([done], "Close the goal demand docket");
							} else if (record.kind === "coord") {
								const { work, personas } = record.facts;
								const next = personas.find((persona) => persona.id !== record.personaId && persona.id !== work.assignee);
								assert(next, "Coord facts omitted the alternate assignee");
								action = "coordinate";
								tool = callCli([["assign", work.id, "--to", next.id], done], "Reassign order and close coordination docket");
							} else if (subject === "order") {
								const ack = ["order", "ack", record.id];
								if (record.title.startsWith("coord:") && record.assignee === record.requested) {
									action = "request-coordinate";
									tool = callCli([ack, ["order", "coord", record.id, "--need", "Other role", "--reason", "Route the fixture to its specialist"]],
										"Acknowledge order and request coordination");
								} else if (record.title.startsWith("memo:")) {
									action = "order-memory";
									tool = memoryCall(`order-${record.id}`);
								} else if (record.title.startsWith("wait:") && !resumed) {
									const due = Date.now() - 1;
									assert(due >= record.updatedAt, "Checkpoint must follow the initial delivery");
									action = "wait";
									tool = callCli([ack, ["order", "progress", record.id, "--text", "Checkpoint reached", "--next-check", new Date(due).toISOString()]],
										"Acknowledge order and schedule a passed checkpoint");
								} else {
									const { report, args } = reportFor(record, resumed);
									action = "report";
									tool = callCli(args, "Acknowledge and report order");
									entry.report = report;
								}
							} else assert.fail(`Unexpected docket kind ${record.kind}`);
						} else if (prior?.action === "onboard-memory") {
							assert(!/^(?:error|failed)\b/i.test(textOf(latest)), textOf(latest));
							action = "done";
							tool = callCli([["docket", "done", prior.record.id]], "Finish onboarding docket");
						} else if (prior?.action === "profile-learn") {
							profileRun.learn = textOf(latest);
							profileRun.first = snapshot(P.profile);
							action = "profile-again";
							tool = callCli([["owner", "learn", "--file", path.join(root, `${prior.record.id}-learn.json`)]], "File the same items again");
						} else if (prior?.action === "profile-again") {
							profileRun.again = textOf(latest);
							profileRun.second = snapshot(P.profile);
							const file = path.join(root, `${prior.record.id}-bare.json`);
							json(file, { preferences: [{ text: "QA-PREF-GAMMA without evidence", evidence: [] }] });
							action = "profile-bare";
							tool = tryCall([[node, cli, "org", "owner", "learn", "--file", file]], "File an item without evidence");
						} else if (prior?.action === "profile-bare") {
							profileRun.bare = tryOutcome(latest, 0);
							profileRun.third = snapshot(P.profile);
							action = "profile-done";
							tool = callCli([["docket", "done", prior.record.id]], "Finish the profile docket");
						} else if (prior?.action === "weekplan-moved") {
							weekRun.refused = tryOutcome(latest, 0);
							weekRun.after = { calendar: snapshot(P.calendar), plan: snapshot(P.weekplan) };
							action = "weekplan-file";
							tool = callCli([["week", "place", "--file", path.join(root, `${prior.record.id}-week.json`)]], "File the proposed week plan");
						} else if (prior?.action === "order-memory") {
							assert(!/^(?:error|failed)\b/i.test(textOf(latest)), textOf(latest));
							const { report, args } = reportFor(prior.record, resumed);
							action = "report";
							tool = callCli(args, "Acknowledge and report after saving memory");
							entry.report = report;
						} else {
							assert(textOf(latest).split("\n").some((line) => /^ok(?: |$)/.test(line)), `CLI action ${prior.action} failed: ${JSON.stringify(latest.content)}`);
						}
						if (!entry.record) entry.record = prior?.record;
					}
					entry.action = action;
					calls.set(`call_${id}`, { action, record: entry.record });
					wake();
					return streamingReply(tool, id);
				} catch (error) {
					fail(error);
					return new Response("Invalid fake provider request", { status: 400 });
				}
			},
		});
		const fake = engineServer.url.origin;
		fs.mkdirSync(modelSink);
		// Owner sessions outside the org home: one file a day, two messages in each given local hour. They give the observer's
		// summary its project for the chief's survey and the routine its channel here.
		const days = (n) => Array.from({ length: n }, (_, i) => i + 1);
		function seedOwner(name, dayList, hours) {
			let count = 0;
			for (const day of dayList) {
				const times = hours.flatMap((hour) => [10, 40].map((minute) => localMidnight - day * DAY + hour * HOUR + minute * MINUTE));
				const file = path.join(agent, "sessions", "qa-app", `${name}-${day}.jsonl`);
				fs.mkdirSync(path.dirname(file), { recursive: true });
				fs.writeFileSync(file, [
					{ type: "session", version: 3, engineVersion: "qa", id: randomUUID(), timestamp: new Date(times[0]).toISOString(), cwd: path.join(root, "projects", "qa-app") },
					...times.map((at) => ({ type: "message", timestamp: new Date(at).toISOString(), inputSource: "interactive",
						message: { role: "user", content: [{ type: "text", text: "Prepare the QA app release" }] } })),
				].map((line) => `${JSON.stringify(line)}\n`).join(""));
				count += times.length;
			}
			return count;
		}
		const seeded = seedOwner("qa-owner", days(28), [4, 5, 21, 22]);

		// Fake Screenpipe of this PC: answers the three fixed queries with counts, and every row also carries a window
		// title, a URL, screen text and an element name the observer must drop.
		const machineOffset = -new Date().getTimezoneOffset();
		const screenShift = Math.round((offsetHours * 60 - machineOffset) / 60);
		const planted = { window_title: secrets.title, browser_url: secrets.url, text_content: secrets.text, element_name: secrets.element };
		screenServer = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/health") return Response.json({ status: "healthy" });
				const body = request.method === "POST" ? await request.json().catch(() => ({})) : {};
				const query = typeof body.query === "string" ? body.query : "";
				const bearer = request.headers.get("authorization") === `Bearer ${screenKey}`;
				screenRequests.push({ method: request.method, path: url.pathname, bearer, query });
				if (url.pathname !== "/raw_sql") return new Response("not found", { status: 404 });
				if (!bearer) return new Response("forbidden", { status: 403 });
				if (!/\bLIMIT\s+\d+/i.test(query)) return new Response("LIMIT required", { status: 400 });
				if (/COUNT\(DISTINCT/i.test(query)) return Response.json([{ days: 28, ...planted }]);
				if (/GROUP BY dow/i.test(query)) {
					// Rows are in this machine's zone; the observer moves them into the policy zone.
					return Response.json(Array.from({ length: 7 }, (_, dow) => screenHours.map((hour) => ({
						dow: String(dow), hour: String(((hour - screenShift) % 24 + 24) % 24).padStart(2, "0"), n: 20, ...planted,
					}))).flat());
				}
				if (/app_name AS name/i.test(query)) return Response.json([{ name: "QA-Screen.exe", n: 900, ...planted }, { name: secrets.url, n: 5 }]);
				return new Response("unknown query", { status: 400 });
			},
		});

		// Fake remote command: checks the transport, answers in the fixed format mixed with lines it was never asked for,
		// and on its first call waits (on a file event, not a timer) until the script releases it.
		const b64 = (text) => Buffer.from(text, "utf8").toString("base64");
		const remoteLines = [
			"omo-screen 1", `title:${secrets.title}`, `tz:${offsetHours * 60}`, "days:28",
			...Array.from({ length: 7 }, (_, dow) => remoteHours.map((hour) => `cell:${dow}:${hour}:30`)).flat(),
			`url:${secrets.url}`, `cell:1:2:3:${secrets.element}`,
			`app:600:${b64("QA-Office.exe")}`, `app:7:${b64(`C:\\${secrets.title}\\QA-Tool.exe`)}`, `app:3:${b64(secrets.url)}`,
			`text:${secrets.text}`, "end",
		];
		fs.writeFileSync(fakeRemote, `import fs from "node:fs";
import path from "node:path";
const [exec, on, target, dash, shell, noProfile, nonInteractive, encoded, script, ...rest] = process.argv.slice(2);
const ok = exec === "exec" && on === "--on" && dash === "--" && shell === "powershell.exe" && noProfile === "-NoProfile" &&
	nonInteractive === "-NonInteractive" && encoded === "-EncodedCommand" && script && rest.length === 0;
const text = ok ? Buffer.from(script, "base64").toString("utf16le") : "";
if (!text.includes("ui_events") || !text.includes("SCREENPIPE_API_KEY")) process.exit(1);
if (target !== ${JSON.stringify(machine)}) {
	console.log("error:refused");
	process.exit(0);
}
const release = ${JSON.stringify(slowRelease)};
if (!fs.existsSync(release)) {
	await new Promise((resolve) => {
		const watcher = fs.watch(path.dirname(release), () => {
			if (fs.existsSync(release)) watcher.close(), resolve();
		});
		fs.writeFileSync(${JSON.stringify(slowStarted)}, "");
		if (fs.existsSync(release)) watcher.close(), resolve();
	});
}
console.log(${JSON.stringify(remoteLines.join("\n"))});
`);
		// The owner's sources file, before init creates the rest of the home. It holds no key.
		json(P.sources, { v: 1, sources: [
			{ kind: "remote", id: "qa-office", argv: [node, fakeRemote, "exec", "--on", machine, "--"], timeoutMs: 60000 },
			{ kind: "screen-here", id: "qa-screen", url: `http://127.0.0.1:${screenServer.port}` },
		] });
		Object.assign(env, {
			INBOX_ORG_TAB_SINK: tabsFile,
			INBOX_ORG_MODEL_SINK: modelSink,
			INBOX_NO_ENSURE: "1",
			INBOX_NO_TAILSCALE: "1",
			INBOX_AGENT_DIR: agent,
			INBOX_USER_HOME: paths.HOME,
			TERM: "xterm-256color",
			DO_NOT_TRACK: "1",
			HTTP_PROXY: fake, HTTPS_PROXY: fake,
			NO_PROXY: `127.0.0.1:${port},127.0.0.1:${engineServer.port},127.0.0.1:${screenServer.port}`,
			SCREENPIPE_API_KEY: screenKey,
		});
		// `--inquiry-orca` runs I1 in an Orca tab; the target is pinned so no launch reaches the owner's hc core.
		const config = { v: 1, port, orgLaunch: { mode: "headless", target: "orca", ...inquiryOrca ? { worktree: inquiryOrca } : {} }, summary: { enabled: false } };
		json(path.join(inbox, "config.json"), config);
		json(path.join(inbox, "app", "source.json"), { channel: "checkout", source: repo });
		const engineConfig = { telemetry: { enabled: false } };
		json(path.join(paths.HOME, ".omo", "omo.jsonc"), engineConfig);
		json(path.join(agent, "models.json"), { providers: { fake: {
			baseUrl: `${fake}/v1`, api: "openai-completions", apiKey: "x",
			compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
			models: [{ id: model.split("/")[1], contextWindow: 200000, maxTokens: 4096 }],
		} } });
		const opts = { url: pathToFileURL(path.join(repo, "src", "server.mjs")).href, home: inbox, webDir: path.join(repo, "web"), port, config, engine, model, orcaData };
		const server = spawn([node, "--input-type=module", "-e", `await (${serverMain})(${JSON.stringify(opts)})`], { cwd: root, stdin: inquiryOrca ? "pipe" : "ignore" });
		launchMode = async (mode) => {
			server.stdin.write(`${mode}\n`);
			server.stdin.flush();
			const seen = serverRecords.filter((record) => record.kind === "mode").length;
			await check(`launch mode ${mode}`, () => serverRecords.filter((record) => record.kind === "mode").length > seen);
		};
		void (async () => {
			let pending = "";
			for await (const chunk of server.stdout.pipeThrough(new TextDecoderStream())) {
				pending += chunk;
				const lines = pending.split("\n");
				pending = lines.pop();
				for (const line of lines) {
					const record = JSON.parse(line);
					record.order = ++traceOrder;
					serverRecords.push(record);
					if (record.kind === "spawn") recordSpawn(record);
					if (record.kind === "exit") Object.assign(spawned.get(record.pid), { stopped: true, code: record.code });
				}
				wake();
			}
		})().catch(fail);
		void (async () => {
			for await (const chunk of server.stderr.pipeThrough(new TextDecoderStream())) serverTail = (serverTail + chunk).slice(-2000);
		})().catch(fail);
		await check("isolated server listening", () => serverRecords.find((r) => r.kind === "listening"));
		const git = Bun.which("git", { PATH: env.PATH });
		assert(git, "Requires git on PATH");
		const gitOut = async (...args) => {
			const result = await output([git, "-C", org, ...args]);
			assert.equal(result.code, 0, result.stderr);
			return result.stdout;
		};
		// The owner routine and profile commits land on their own schedule (after each observer run, from the chief's
		// profile docket); the step counts below leave them out and P5 counts the profile commit itself.
		const ownerSubjects = new Set(["owner routine", "owner profile"]);
		const commits = async () => (await gitOut("log", "--format=%s")).split(/\r?\n/).filter((subject) => subject && !ownerSubjects.has(subject)).length;
		const registryNow = () => readJson(path.join(org, "registry.json"));
		const dockets = () => list(path.join(org, "dockets")).filter((name) => name.endsWith(".json")).map((name) => readJson(path.join(org, "dockets", name)));
		const orgplans = async () => (await api("/api/org/proposals?family=orgplan")).items;
		const stage = async () => (await status()).startup?.stage;
		async function post(route, body) {
			const response = await fetch(endpoint + route, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" },
				body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
			return { status: response.status, body: await response.json() };
		}
		const noticeDir = path.join(inbox, "data", "threads", "_notices", "events");
		const notices = (key) => list(noticeDir).filter((name) => name.endsWith(".json")).map((name) => readJson(path.join(noticeDir, name)))
			.filter((event) => event?.type === "item" && event.dedupeKey === `omo-org:${key}`).length;
		// The turn after a scripted CLI action carries that action's output; its CLI calls have all returned.
		const followUp = (action) => requests.find(({ latest }) => latest.role === "tool" && calls.get(latest.tool_call_id)?.action === action);
		const scopedRead = (docketId, sessionId) => serverRecords.some((record) => record.kind === "read" && record.status === 200 &&
			record.url === `/api/org/dockets/${docketId}?session=${sessionId}`);

		// Paused until the run's zone is set, so the first tick and the observer already read it.
		await cmd("registry.init", { chief: { id: chiefId, name: "QA Chief" }, model, paused: true });
		await cmd("policy.set", { key: "tz", value: tz });
		await cmd("policy.set", { key: "improve.models.decide", value: [model] });
		assert.equal(readJson(P.policy).nudge.quiet, "auto");
		await cmd("kernel.resume", {});
		const initial = registryNow();
		assert.deepEqual(initial.personas.map(({ id, kind }) => [id, kind]), [[chiefId, "chief"]]);
		assert.equal(initial.orgs.length, 0);
		assert.equal(await stage(), "survey");
		pass("S1", "init with the chief alone stores one persona and no team; startup.stage is survey");

		const surveyDocket = await check("survey docket for the chief", () => dockets().find(({ kind, personaId }) => kind === "survey" && personaId === chiefId));
		const observers = () => serverRecords.filter(({ kind, args }) => kind === "spawn" && args?.at(-2) === "owner" && args.at(-1) === "observe");
		const slowChild = await check("the observer child is reading the slow remote source", () => fs.existsSync(slowStarted) && observers()[0]);
		const healthStart = performance.now();
		const health = await fetch(endpoint + "/api/health", { signal: AbortSignal.timeout(1000) });
		const healthMs = performance.now() - healthStart;
		assert(health.ok && healthMs < 1000, `H08: health answered ${health.status} after ${healthMs} ms`);
		assert(!serverRecords.some(({ kind, pid }) => kind === "exit" && pid === slowChild.pid), "H08: the observer finished before the health check");
		fs.writeFileSync(slowRelease, "");
		pass("H08", `GET /api/health answered ${health.status} in ${Math.round(healthMs)} ms while observer PID ${slowChild.pid} waited on the slow remote source`);
		const observerExit = await check("server observer child exits", () => {
			const [child] = observers();
			return child && serverRecords.find(({ kind, pid }) => kind === "exit" && pid === child.pid);
		});
		assert.equal(observers().length, 1);
		assert.equal(observerExit.code, 0);
		assert.equal(readJson(path.join(org, "office", "owner", "observe.json"))?.v, 1);
		assert.equal(dockets().filter(({ kind }) => kind === "survey").length, 1);
		pass("S2", `one survey docket ${surveyDocket.id} for the chief; observer PID ${observerExit.pid} exited 0 and wrote observe.json`);

		const hoursOf = (mask) => mask.flatMap((on, hour) => on ? [hour] : []);
		const total = (table) => table.flat().reduce((a, b) => a + b, 0);
		const routine = readJson(P.routine);
		assert.deepEqual([routine.known, routine.tz, Object.keys(routine.channels).sort()], [true, tz, ["here", "qa-office", "qa-screen"]]);
		assert.deepEqual([routine.channels.here.table.length, routine.channels.here.table.every((row) => row.length === 24)], [7, true]);
		assert.equal(total(routine.channels.here.table), seeded, "P1: channel here does not count every seeded message");
		assert.deepEqual(hoursOf(routine.channels.here.hours), [4, 5, 21, 22]);
		assert.deepEqual([hoursOf(routine.channels["qa-office"].hours), hoursOf(routine.channels["qa-screen"].hours)], [remoteHours, screenHours]);
		// The quiet mask is one circular run of hours active in no channel, as long as the longest such run.
		const idle = Array.from({ length: 24 }, (_, hour) => !Object.values(routine.channels).some(({ hours }) => hours[hour]));
		const runFrom = (hour, mask) => {
			let n = 0;
			while (n < 24 && mask[(hour + n) % 24]) n += 1;
			return n;
		};
		const longest = Math.max(...idle.map((_, hour) => runFrom(hour, idle)));
		const quietHours = hoursOf(routine.quiet);
		assert(longest > 0 && quietHours.length === longest && quietHours.every((hour) => idle[hour]) &&
			quietHours.some((hour) => runFrom(hour, routine.quiet) === longest), `P1: quiet ${quietHours} is not the longest idle run (${longest})`);
		assert(routine.quiet[local(Date.now()).getUTCHours()], "P1: the run's clock is not inside the quiet run");
		pass("P1", `routine known in ${tz}: here counts all ${seeded} seeded messages, active ${hoursOf(routine.channels.here.hours)}; quiet ${quietHours} is the longest run idle in every channel`);
		console.log(`Routine receipt ${JSON.stringify(routine)}`);

		const observed = readJson(P.observe);
		assert.deepEqual(observed.sources.map(({ id, kind, state, reason }) => [id, kind, state, reason]),
			[["here", "sessions", "ok", null], ["qa-office", "remote", "ok", null], ["qa-screen", "screen-here", "ok", null]]);
		assert.deepEqual(observed.screens.map(({ id }) => id), ["qa-office", "qa-screen"]);
		for (const row of observed.screens) assert.deepEqual(Object.keys(row).sort(), ["apps", "days", "hours", "id"]);
		// Only plain program names are kept: the remote name with a path and both URL-shaped names are absent.
		assert.deepEqual(observed.screens.map(({ apps }) => apps.map(({ name }) => name)), [["QA-Office.exe"], ["QA-Screen.exe"]]);
		const dataRequests = screenRequests.filter(({ path: route }) => route !== "/health");
		assert(dataRequests.length >= 3 && dataRequests.every(({ method, path: route, bearer, query }) => method === "POST" && route === "/raw_sql" && bearer &&
			/\bLIMIT\s+\d+/i.test(query) && /\bui_events\b/.test(query) && !/window|title|url|text|element|ocr/i.test(query)),
			`P2: a Screenpipe request asked for more than counts: ${JSON.stringify(dataRequests.map(({ path: route, bearer }) => [route, bearer]))}`);
		pass("P2", `observe.json has here, qa-office and qa-screen ok with screens rows of id, apps, hours, days; ${dataRequests.length} Screenpipe reads were bearer /raw_sql with a LIMIT`);
		await check("a tick read the known routine", () => readJson(P.duty)?.routineAt === readJson(P.routine)?.to);
		assert.equal((await status()).owner.now, "quiet");
		const commitsAtSurvey = await commits();

		await onboard(chiefId, { first: true });
		pass("S3", "the chief's onboarding tab saved memory, finished its docket and exited via inbox close");

		const surveyTurn = await check("chief files the survey and hires the consultant", () => followUp("survey"));
		const surveyFacts = surveyTurn.record.facts;
		assert(surveyFacts.recent?.projects?.some(({ name }) => name === "qa-app"), `S4: survey facts lack the seeded project: ${JSON.stringify(surveyFacts.recent)}`);
		assert.equal(surveyFacts.routine?.table?.length, 7);
		assert(scopedRead(surveyDocket.id, surveyTurn.record.sessionId), "S4: no scoped read of the survey docket by its session");
		const surveyFiles = list(path.join(org, "office", "survey")).filter((name) => name.endsWith(".json"));
		assert.equal(surveyFiles.length, 1);
		const surveyRecord = readJson(path.join(org, "office", "survey", surveyFiles[0]));
		assert.deepEqual([surveyRecord.by, surveyRecord.docketId, surveyRecord.report], [chiefId, surveyDocket.id, surveyReport]);
		assert.equal(await commits(), commitsAtSurvey + 2, "S4: survey report and hire must add exactly two commits");
		const consultants = registryNow().personas.filter(({ kind }) => kind === "consultant");
		assert.equal(consultants.length, 1);
		const consultant = consultants[0];
		assert.deepEqual([consultant.state, consultant.org, consultant.model, consultant.thinking, path.resolve(consultant.home)],
			["active", "office", model, "xhigh", path.resolve(org, "office", consultant.id)]);
		assert.equal((await docketRecord(surveyDocket.id)).state, "done");
		assert.equal(await stage(), "consult");
		pass("S4", `the chief read recent work and the 7x24 routine, filed ${surveyRecord.id} and hired ${consultant.id} in two commits`);

		await onboard(consultant.id);
		pass("S5", "the consultant's onboarding tab saved memory, finished its docket and exited via inbox close");

		const consultTurn = await check("consultant files the plan", () => followUp("consult"));
		const consultDocket = consultTurn.record;
		assert.deepEqual([consultDocket.kind, consultDocket.personaId, consultDocket.facts.survey?.id], ["consult", consultant.id, surveyRecord.id]);
		assert(scopedRead(consultDocket.id, consultDocket.sessionId), "S6: no scoped read of the consult docket by its session");
		const [opened, ...moreCards] = await orgplans();
		assert(opened && moreCards.length === 0, "S6: expected exactly one orgplan proposal");
		assert.deepEqual([opened.asked, opened.state, opened.planBy, opened.revisions.length], ["owner", "open", consultant.id, 1]);
		for (const title of planTitles(planFor("QA release week"))) assert(opened.revisions[0].text.includes(title), `S6: card text lacks ${title}`);
		assert.equal(await stage(), "plan");
		const consultLaunch = serverRecords.find(({ kind, exe, args }) => kind === "spawn" && exe === engine && args.includes(`org-docket ${consultDocket.id}`));
		assert.equal(consultLaunch?.args[consultLaunch.args.indexOf("--thinking") + 1], "xhigh");
		pass("S6", `the consultant read the stored survey and opened one owner orgplan ${opened.id} listing every team, person and goal`);
		const noticeItems = () => list(noticeDir).filter((name) => name.endsWith(".json")).filter((name) => readJson(path.join(noticeDir, name))?.type === "item").length;
		assert.equal(noticeItems(), 0, "P3: a notice reached the inbox inside the quiet hours");
		assert.equal(readJson(P.duty)?.briefing, undefined, "P3: the briefing day was marked inside the quiet hours");
		pass("P3", "nudge.quiet auto with the clock inside the quiet run: the survey and consultant notices and the plan card waited; no notice reached the inbox");

		// The owner also works at 01-03 local: his day begins and the held notices and the briefing may go.
		const seededEarly = seedOwner("qa-owner-early", days(27), [1, 2, 3]);
		const reobserved = await output([node, cli, "org", "owner", "observe"]);
		assert.equal(reobserved.code, 0, reobserved.stderr);
		const dayRoutine = readJson(P.routine);
		assert.equal(total(dayRoutine.channels.here.table), seeded + seededEarly);
		assert(dayRoutine.channels.here.hours[local(Date.now()).getUTCHours()] && !dayRoutine.quiet[local(Date.now()).getUTCHours()]);
		await cmd("telemetry.record", { event: "qa.tick" });
		const noticeKeys = [`startup:survey:1`, `startup:consultant:${consultant.id}`, `proposal:${opened.id}`];
		// A start-up notice is offered only while its stage lasts (src/org/startup.mjs:49-50): the survey notice held in the
		// quiet hours is gone with its stage, the consultant notice and the plan card go once the owner's day begins.
		await check("one notice each for consultant and plan, none for the past survey stage", () =>
			noticeKeys.map(notices).join() === "0,1,1");
		await check("one owner briefing", () => notices("owner:briefing") === 1);
		const briefed = readJson(P.duty).briefing;
		const ownerDay = (await status()).owner.day;
		assert.deepEqual([briefed.sent, briefed.day], [true, ownerDay.key]);
		assert(ownerDay.due <= briefed.at, "P4: the briefing went before the owner day's due time");
		pass("P4", `after the owner's day began (due ${new Date(ownerDay.due).toISOString()}) with plan card ${opened.id} waiting, owner:briefing reached the inbox once`);

		const cardShape = ({ state, answers, revisions, plan, cardEpoch }) => ({ state, answers, revisions: revisions.length, plan, cardEpoch });
		const reviseArgs = { proposalId: opened.id, revision: 1, choice: "revise", text: reviseText };
		const untapped = await post("/api/org/cmd", { commandId: randomUUID(), verb: "proposal.answer", args: reviseArgs });
		assert.deepEqual([untapped.status, untapped.body.code], [409, "needs_tap"]);
		const [unchanged] = await orgplans();
		assert.deepEqual(cardShape(unchanged), cardShape(opened));
		pass("S7", "an owner answer without a confirm grant is 409 needs_tap and the card is unchanged");

		const reviseGrant = await api("/api/org/confirm", { subject: { type: "proposal", id: opened.id }, revision: 1, choice: "revise", text: reviseText, cardEpoch: unchanged.cardEpoch });
		const revising = await api("/api/org/cmd", { commandId: randomUUID(), verb: "proposal.answer", args: reviseArgs, confirm: reviseGrant.token });
		assert.equal(revising.result.state, "revising");
		const reviseDockets = dockets().filter(({ kind, personaId }) => kind === "revise" && personaId === consultant.id);
		assert.equal(reviseDockets.length, 1);
		const reviseTurn = await check("consultant files revision 2", () => followUp("revise-plan"));
		assert.deepEqual([reviseTurn.record.id, reviseTurn.record.facts.ownerText], [reviseDockets[0].id, reviseText]);
		const cards = await orgplans();
		const second = cards[0];
		assert.deepEqual([cards.length, second.id, second.state, second.revisions.length], [1, opened.id, "open", 2]);
		pass("S8", `a tapped revise made the card revising with one revise docket ${reviseDockets[0].id}; the consultant read the owner text and reopened it as revision 2`);

		const stale = await post("/api/org/confirm", { subject: { type: "proposal", id: opened.id }, revision: 1, choice: "accept", cardEpoch: second.cardEpoch });
		assert.deepEqual([stale.status, stale.body.code], [409, "stale_revision"]);
		pass("S9", "a grant request for revision 1 after revision 2 is 409 stale_revision");

		const commitsBeforeAccept = await commits();
		const acceptGrant = await api("/api/org/confirm", { subject: { type: "proposal", id: opened.id }, revision: 2, choice: "accept", cardEpoch: second.cardEpoch });
		const acceptCommand = { commandId: randomUUID(), verb: "proposal.answer", args: { proposalId: opened.id, revision: 2, choice: "accept" } };
		const accepted = await post("/api/org/cmd", { ...acceptCommand, confirm: acceptGrant.token });
		assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
		assert.deepEqual([accepted.body.result.state, accepted.body.result.choice], ["accepted", "accept"]);
		const built = registryNow();
		assert.deepEqual(built.orgs.map(({ id, headId: head, remote }) => [id, head, remote]), [[lab, headId, null]]);
		const stateOf = (id) => built.personas.find((persona) => persona.id === id);
		assert.deepEqual([headId, firstId, secondId].map((id) => [stateOf(id)?.kind, stateOf(id)?.state]), [["head", "active"], ["role", "active"], ["role", "active"]]);
		assert.equal(stateOf(consultant.id).state, "retired");
		assert(fs.existsSync(consultant.home), "S10: the retired consultant's home must stay");
		assert.equal(readJson(path.join(org, lab, "goals.json"))?.length, 3);
		for (const dir of [lab, `${lab}/${headId}`, `${lab}/${firstId}`, `${lab}/${secondId}`]) {
			assert(fs.existsSync(path.join(org, dir, "AGENTS.md")), `S10: missing charter ${dir}/AGENTS.md`);
		}
		assert.equal(await commits(), commitsBeforeAccept + 1, "S10: accept must add exactly one commit");
		assert(!list(org).some((name) => name.startsWith(".plan-")), "S10: a .plan- stage folder remains");
		assert.equal(await stage(), "done");
		console.log(`Registry receipt ${JSON.stringify({ orgs: built.orgs.map(({ id, name, headId: head }) => ({ id, name, headId: head })), personas: built.personas.map(({ id, kind, org: team, state }) => ({ id, kind, org: team, state })) })}`);
		// A tapped card command is used once: sent again it is refused and changes nothing.
		const replay = await post("/api/org/cmd", acceptCommand);
		assert.deepEqual([replay.status, replay.body.code], [409, "needs_tap"]);
		assert.deepEqual(registryNow(), built, "S10: a repeated accept changed the registry");
		assert.equal(await commits(), commitsBeforeAccept + 1, "S10: a repeated accept added a commit");
		pass("S10", "tap accept built the team, head, roles, goals and charters in one commit, retired the consultant, stage done; the same command sent again is refused and changes nothing");

		const skills = ["isolated-run", "deterministic-tests"];
		json(path.join(org, "skills.json"), { v: 1, presets: [{ id: "qa", name: "QA", for: "QA fixtures", skills }] });
		await cmd("persona.skills", { personaId: firstId, preset: "qa" });
		assert.deepEqual(personaOf(firstId).skills, skills);
		const workId = await openOrder("Engine fixture", firstId);
		const headTab = await onboard(headId);
		const roleTab = await onboard(firstId);
		const route = await check("route docket obtained through CLI", () => requests.find(({ record, action }) =>
			action === "assign" && record.workId === workId));
		const systemOf = (request) => request.messages.filter((message) => message.role === "system").map(textOf).join("\n");
		const routeStart = requests.find(({ token }) => token === route.token);
		const head = personaOf(headId);
		for (const [layer, id, kind] of [["global", "global"], ["org", lab], ["persona", headId, "head"]]) {
			assert(systemOf(routeStart).includes(marker(layer, id, kind)), `E1: missing ${marker(layer, id, kind)}`);
		}
		assert(systemOf(routeStart).includes(`AGENT_ID: ${head.memoryId}`));
		pass(1, "head route request contains all three charters and the head memory ID");
		const role = personaOf(firstId);
		const ord = await check("role order request", () => requests.find(({ token }) => token === `org-order ${workId}`));
		const launched = await check("role order launch", () => serverRecords.find((record) =>
			record.kind === "spawn" && record.args.includes(`org-order ${workId}`)));
		assert.equal(path.resolve(launched.cwd), path.resolve(role.home));
		assert(systemOf(ord).includes(marker("persona", firstId, "role")));
		assert(systemOf(ord).includes(`AGENT_ID: ${role.memoryId}`),
			`E2: expected AGENT_ID ${role.memoryId}; the first role order request has ${(systemOf(ord).match(/AGENT_ID: \S+/g) ?? []).join(", ") || "none"} (${requests.filter(({ token }) => token === ord.token).length} requests for it)`);
		pass(2, "headless role order ran in its home with its charter and memory ID");
		const catalog = loadCatalog();
		const chosen = skills.map((name) => skillOf(catalog, name));
		assert.equal(launched.exe, engine);
		const folders = launched.args.flatMap((arg, index) => arg === "--skill" ? [launched.args[index + 1]] : []);
		assert.deepEqual(folders, chosen.map(({ dir }) => dir));
		console.log(`E13 args ${JSON.stringify(launched.args)}`);
		const system = systemOf(ord);
		const listing = system.match(/<available_skills>[\s\S]*?<\/available_skills>/)?.[0];
		assert(listing, `E13: no skill listing: ${system.split("\n").filter((line) => line.includes("org-skills")).join("\n")}`);
		for (const { name, description } of chosen) {
			const entry = listing.match(/<skill>[\s\S]*?<\/skill>/g)?.find((item) => item.includes(`<name>${name}</name>`));
			assert(entry?.includes(`<description>${description}</description>`), `E13: missing ${name} or description in ${listing}`);
			console.log(`E13 prompt ${entry}`);
		}
		// The engine can abbreviate the org-skills root as r0/ in <location>.
		assert(!system.replaceAll("\\", "/").includes("org-skills/owner-report"), "E13: default owner-report skill leaked into the order");
		assert(!listing.includes("<name>owner-report</name>") && !listing.replaceAll("\\", "/").includes("/owner-report/SKILL.md"),
			"E13: default owner-report skill appeared in the engine listing");
		pass(13, "the role order passed its skill folders in order and the engine listed each name and description without owner-report");
		const checked = await check("check docket reads reported order", () => requests.find(({ action, record }) =>
			action === "check" && record.workId === workId));
		const prepared = requests.find(({ action, record }) => action === "report" && record.id === workId);
		assert.equal(checked.record.facts.work.state, "check");
		assert.deepEqual(checked.record.facts.report, prepared.report);
		pass(3, "head check docket saw the work in check with the prepared report");
		const tools = ord.tools.map(({ function: definition }) => definition.name);
		for (const name of ["eval", "task", "memory"]) assert(tools.includes(name), `Order request omitted ${name}`);
		pass(9, "role request offers eval, task, and memory");

		const waitDone = (id) => check(`work ${id} reaches done`, async () => (await workRecord(id)).state === "done");
		const launches = (id) => serverRecords.filter(({ kind, args }) => kind === "spawn" && args.includes(`org-order ${id}`));
		const ended = (record) => check(`PID ${record.pid} exits on its own`, () => spawned.get(record.pid)?.stopped && spawned.get(record.pid));
		const sessionIdOf = (record) => record.args[record.args.findIndex((arg) => arg === "--session-id" || arg === "--session") + 1];
		const assertResume = (id) => {
			const [first, resume, ...extra] = launches(id);
			assert(first && resume && !extra.length, "Expected exactly one launch and one resume");
			assert(first.args.includes("--session-id") && resume.args.includes("--session"), "Resume must use --session");
			assert(!resume.args.includes("--session-id"), "Resume must not use --session-id");
			assert.equal(resume.args[resume.args.indexOf("--session") + 1], sessionIdOf(first));
			return resume;
		};
		await waitDone(workId);
		const appended = `QA charter change ${randomUUID()}`;
		fs.appendFileSync(path.join(org, lab, "AGENTS.md"), `\n${appended}\n`);
		const memoId = await openOrder("memo: Durable fixture", firstId);
		const nextStarted = await check("next engine request includes updated charter", () =>
			requests.find(({ token }) => token === `org-order ${memoId}`));
		assert(systemOf(nextStarted).includes(appended));
		pass(8, "next order request includes the appended organization charter line");
		await waitDone(memoId);
		assert(mentionsFile(path.join(memory, "agents", role.memoryId, "repo"), `order-${memoId}`), "Order sentinel is missing from durable memory");
		assert(!mentionsFile(path.join(memory, "transient-runs"), `order-${memoId}`), "Order sentinel leaked into transient memory");
		const coordId = await openOrder("coord: Route to the second role", firstId);
		const secondTab = await onboard(secondId);
		for (const [personaId, tab] of [[headId, headTab], [firstId, roleTab], [secondId, secondTab]]) {
			assert.equal(sessionLog().find((session) => session.personaId === personaId).sessionId, tab.sessionId);
		}
		pass(5, "all three first launches were onboard tabs that exited via inbox close; memo stayed durable");
		await waitDone(coordId);
		const coordWork = await workRecord(coordId);
		assert.equal(coordWork.assignee, secondId);
		assert(workEvents(coordId).some((event) => event.type === "coord_resolved" && event.by === headId && event.data.to === secondId));
		const [coordFirst, coordSecond, ...extra] = launches(coordId);
		assert(coordFirst && coordSecond && !extra.length);
		assert.notEqual(sessionIdOf(coordFirst), sessionIdOf(coordSecond));
		assert.equal(path.resolve(coordSecond.cwd), path.resolve(personaOf(secondId).home));
		pass(10, "head coordination moved the order to a new session in the second role's home");

		const reworkId = await openOrder("rework: Fix the final criterion", firstId);
		const reworkFirst = await check("first rework launch", () => launches(reworkId)[0]);
		await ended(reworkFirst);
		await check("head sends incomplete report back", () => workEvents(reworkId).some((event) =>
			event.type === "checked" && event.by === headId && !event.data.accept));
		await cmd("telemetry.record", { event: "qa.tick" });
		await waitDone(reworkId);
		assertResume(reworkId);
		const reports = workEvents(reworkId).filter(({ type }) => type === "reported");
		assert.equal(reports.length, 2);
		assert.deepEqual(reports.map((event) => event.data.report.doneWhen.map(({ met }) => met)), [[true, false], [true, true]]);
		pass(11, "head returned incomplete work, then the same session resumed and completed it");

		const waitId = await openOrder("wait: Expired checkpoint", firstId);
		const waitFirst = await check("first checkpoint launch", () => launches(waitId)[0]);
		const waitExit = await ended(waitFirst);
		assert.equal(waitExit.code, 0);
		const beforeResume = await workRecord(waitId);
		assert.equal(beforeResume.state, "active");
		assert(Number.isInteger(beforeResume.nextCheck) && beforeResume.nextCheck < Date.now());
		assert.equal(launches(waitId).length, 1, "E12: expected one launch after the first exit and before the tick trigger");
		await cmd("telemetry.record", { event: "qa.tick" });
		await check("resumed checkpoint order was checked", () => requests.find(({ action, record }) =>
			action === "check" && record.workId === waitId));
		const waitResume = assertResume(waitId);
		const waitSession = sessionIdOf(waitResume);
		const waitCmd = (verb) => serverRecords.find((record) => record.kind === "command" && record.verb === verb &&
			record.workId === waitId && record.sessionId === waitSession && record.order > waitResume.order &&
			record.status === 200 && record.ok === true);
		const activeAck = waitCmd("work.ack");
		const report = waitCmd("work.report");
		assert(activeAck && report, "E12: resumed CLI acknowledgement and report must both succeed");
		const preReport = serverRecords.find((record) => record.kind === "read" &&
			record.url === `/api/org/work/${waitId}?session=${waitSession}` && record.status === 200 &&
			record.order > activeAck.order && record.order < report.order);
		assert.equal(preReport?.state, "active", "E12: expected active work after the resumed acknowledgement and before the report");
		const eventsAfterWait = workEvents(waitId);
		const acks = eventsAfterWait.filter(({ type }) => type === "acked");
		const progress = eventsAfterWait.find(({ type }) => type === "progress");
		const delivered = eventsAfterWait.find(({ type, data }) => type === "delivered" && data.resume);
		assert.equal(acks.length, 1, "E12: repeated active acknowledgement must be a no-op in the ledger");
		assert(progress && delivered && acks[0].seq < progress.seq && progress.seq < delivered.seq);
		assert(eventsAfterWait.some(({ type, data }) => type === "reported" && data.report.doneWhen.every(({ met }) => met)));
		pass(12, "expired checkpoint resumed after the first process exited; active ack and report succeeded");
		await waitDone(waitId);
		const waitEngines = () => check("headless persona sessions finish", () =>
			processReceipt.filter(({ kind, exe }) => kind === "spawn" && exe === engine).every(({ stopped }) => stopped));
		await waitEngines();

		const state = await status();
		const files = transcriptFiles(path.join(agent, "sessions"));
		const tokensOf = (turns) => turns.reduce((sum, { message }) => sum + message.usage.totalTokens, 0);
		function usageOf(personaId) {
			const sessions = sessionLog().filter((row) => row.personaId === personaId);
			const transcripts = new Map([...new Set(sessions.map(({ sessionId }) => sessionId))].map((sessionId) => {
				const matches = files.filter((file) => file.endsWith(`_${sessionId}.jsonl`));
				assert.equal(matches.length, 1, `Expected one transcript of ${sessionId}`);
				return [sessionId, matches[0]];
			}));
			const turns = new Map([...transcripts].map(([id, file]) => [id, assistantTurns(file)]));
			for (const [id, rows] of turns) assert(rows.length > 0, `No model usage for ${id}`);
			return { sessions, transcripts, turns };
		}
		const roleUsage = usageOf(firstId);
		assert(roleUsage.sessions.some(({ docketId }) => docketId) &&
			roleUsage.sessions.some(({ workId: id }) => id === workId));
		const roleTurns = [...roleUsage.turns.values()].flat();
		assert(roleTurns.every(({ message }) => message.usage.cost.total === 0));
		const rate = state.policy.budget.usdPerMTok;
		const tokenUsd = (tokens) => tokens * rate / 1e6;
		const assertUsd = (observed, expected) =>
			assert(Math.abs(observed - expected) <= 16 * Number.EPSILON * expected, `Expected ${expected} USD, measured ${observed}`);
		const charged = (snapshot, id) => snapshot.personas.find((persona) => persona.id === id);
		const budget = charged(state, firstId);
		const parentId = sessionIdOf(launched);
		assert(tokenUsd(tokensOf(roleUsage.turns.get(parentId))) < budget.budget.usd);

		const isReflection = ({ message }) => textOf(message) === reflectionReply;
		const roleReflectionFiles = transcriptFiles(path.join(memory, "agents", role.memoryId, "runtime", "reflection", "runs"));
		const roleReflectionTurns = roleReflectionFiles.flatMap(assistantTurns);
		const sessionTokens = tokensOf(roleTurns);
		const reflectionTokens = tokensOf(roleReflectionTurns);
		const roleTokens = sessionTokens + reflectionTokens;
		const reflectionRequests = reflections.filter(({ identity }) => identity === role.memoryId).length;
		const replies = roleReflectionTurns.filter(isReflection);
		const seen = new Set(roleTurns.map(({ timestamp, message }) => JSON.stringify([timestamp, message])));
		let duplicateTurns = 0;
		for (const { timestamp, message } of roleReflectionTurns) {
			const key = JSON.stringify([timestamp, message]);
			if (seen.has(key)) duplicateTurns += 1;
			seen.add(key);
		}
		const describeFile = (file, turns) => ({ file: path.relative(root, file), tokens: tokensOf(turns) });
		console.log(`E4 usage receipt ${JSON.stringify({
			sessionFiles: [...roleUsage.transcripts].map(([id, file]) => describeFile(file, roleUsage.turns.get(id))),
			reflectionFiles: roleReflectionFiles.map((file) => describeFile(file, assistantTurns(file))),
			sessionTokens, reflectionTokens, reflectionRequests, recordedReflectionReplies: replies.length, duplicateTurns,
			expectedUsd: tokenUsd(roleTokens), usedUsd: budget.usedUsd,
		})}`);
		assertUsd(budget.usedUsd, tokenUsd(roleTokens));
		assert(reflectionTokens > 0, "E4 must exercise real reflection usage for the role");
		assert(roleReflectionTurns.every(({ message }) => message.usage.cost.total === 0));
		assert.equal(duplicateTurns, 0, "Reflection accounting includes a copied assistant turn");
		assert.equal(replies.length, reflectionRequests, "Role reflection requests and stored replies differ");
		assert.equal(replies.length, roleReflectionTurns.length, "Reflection run includes non-reflection usage");
		const reflectionUsage = transcriptFiles(root).filter((file) => fs.readFileSync(file, "utf8").includes(reflectionReply))
			.flatMap((file) => assistantTurns(file).filter(isReflection)
				.map(({ message }) => ({ file: path.relative(root, file), tokens: message.usage.totalTokens })));
		// The registry, not state.personas: the consultant is retired by now and still reflects on its sessions.
		const identityFor = (identity) => registryNow().personas.find(({ memoryId }) => memoryId === identity);
		for (const { identity, system } of reflections) {
			const persona = identityFor(identity);
			assert(persona && sessionLog().some(({ personaId }) => personaId === persona.id),
				"Reflection does not identify an organization-launched persona");
			const turns = [...usageOf(persona.id).turns.values()].flat();
			console.log(`Reflection identity ${JSON.stringify({ persona: persona.id, memoryId: identity,
				globalCharter: system.includes(marker("global", "global")),
				orgCharter: system.includes(marker("org", persona.org)),
				personaCharter: system.includes(marker("persona", persona.id, persona.kind)),
				agentId: system.includes(`AGENT_ID: ${identity}`),
				directReflectionTokens: tokensOf(turns.filter(isReflection)),
				directTranscriptUsd: tokenUsd(tokensOf(turns)), usedUsd: charged(state, persona.id)?.usedUsd ?? null })}`);
		}
		console.log(`Reflection usage files ${JSON.stringify(reflectionUsage)}`);

		const childTokens = Math.floor((budget.budget.usd - budget.usedUsd) * 1e6 / rate) + 1;
		const store = path.join(role.home, ".omo", "senpi-task");
		const taskId = "t_qa_budget";
		const childId = randomUUID();
		json(path.join(store, "tasks", `${taskId}.json`), { task_id: taskId, parent_session_id: parentId, child_session_id: childId });
		const childDir = path.join(store, "children", taskId, "sessions", taskId);
		fs.mkdirSync(childDir, { recursive: true });
		fs.writeFileSync(path.join(childDir, `qa_${childId}.jsonl`), `${JSON.stringify({
			type: "message", message: { role: "assistant", usage: { totalTokens: childTokens, cost: { total: 0 } } },
		})}\n`);
		const stopped = charged(await status(), firstId);
		assertUsd(stopped.usedUsd, tokenUsd(roleTokens + childTokens));
		assert(stopped.usedUsd > stopped.budget.usd);
		assert.equal(stopped.budgetLevel, "stop");
		const heldId = await openOrder("Budget fixture is held", firstId);
		const held = await check("next order is held by the persona budget", async () => {
			const work = await workRecord(heldId);
			return work.state === "hold" && work;
		});
		assert.equal(held.hold.reason, "budget");
		assert.equal(launches(heldId).length, 0);
		pass(4, `${sessionTokens} session + ${reflectionTokens} reflection tokens match usage; the task child puts the persona over cap and holds the next order`);
		await waitEngines();

		for (const [actions, verb, kind] of [[["assign", "coordinate"], "work.assign", "dockets"], [["report"], "work.report", "work"]]) {
			const turns = requests.filter((turn) => actions.includes(turn.action));
			const commands = serverRecords.filter((record) => record.kind === "command" && record.verb === verb &&
				record.status === 200 && record.ok === true);
			assert(commands.length > 0);
			assert.equal(turns.length, commands.length);
			const previous = new Map();
			for (const turn of turns) {
				const id = turn.record.id;
				const session = turn.record.sessionId;
				const fromShow = textOf(turn.latest).startsWith("qa-cli:") || (verb === "work.report" &&
					requests.slice(0, requests.indexOf(turn)).some((prior) => prior.token === turn.token &&
						prior.action === "order-memory" && textOf(prior.latest).startsWith("qa-cli:")));
				assert(fromShow);
				const command = commands.find((record) => record.order > (previous.get(session) ?? 0) && record.sessionId === session &&
					record.workId === (kind === "work" ? id : turn.record.workId));
				assert(command, `E7: missing successful ${verb} for ${session}`);
				const launch = serverRecords.findLast((record) => record.kind === "spawn" && record.exe === engine &&
					record.order < command.order && sessionIdOf(record) === session);
				assert(launch && serverRecords.some((record) => record.kind === "read" && record.status === 200 &&
					record.url === `/api/org/${kind}/${id}?session=${session}` && launch.order < record.order &&
					record.order < command.order), `E7: ${verb} for ${session} has no preceding scoped CLI read in this run`);
				previous.set(session, command.order);
			}
		}
		pass(7, "provider trace and server log prove CLI reads before assignment and reporting");
		const tokensLaunched = new Set([
			...readLines(tabsFile).map(({ message }) => message),
			...serverRecords.filter(({ kind, exe }) => kind === "spawn" && exe === engine).map(({ args }) => args.at(-1)),
		]);
		assert(requests.length > 0 && requests.every(({ first }) => tokensLaunched.has(first)));
		assert(reflections.every(({ identity }) => identityFor(identity)));
		assert(!refusals().some((record) => record.host === engineServer.url.hostname && record.port === engineServer.port),
			"E6: refused request to the fake provider's own origin");
		assert(!refusals().some(({ host }) => modelHost(host)));
		assert(!fault, fault?.message);
		pass(6, `${requests.length} fixed-token persona requests and ${reflections.length} engine reflections; no other request kind`);
		// The plan card may be shown again for revision 2; the start-up notices are sent once per epoch and consultant.
		assert.deepEqual(noticeKeys.slice(0, 2).map(notices), [0, 1], "S11: a survey notice or a second consultant notice was sent");
		pass("S11", `after the quiet hours one notice each for ${noticeKeys.slice(1).join(", ")} and none for the past survey stage; still none and one at the end`);

		// The chief's profile docket ran while the start-up went on.
		await check("the chief finished its profile docket", () => followUp("profile-done"));
		const profileDockets = dockets().filter(({ kind, personaId }) => kind === "profile" && personaId === chiefId);
		assert.equal(profileDockets.length, 1);
		assert.equal(profileDockets[0].state, "done");
		assert(profileRun.facts.recent && profileRun.facts.routine?.lines?.length, "P5: profile facts lack the recent work or the routine");
		for (const row of profileRun.facts.screens) assert.deepEqual(Object.keys(row).sort(), ["apps", "hours", "id"]);
		const profileFile = readJson(P.profile);
		assert.deepEqual([profileFile.preferences, profileFile.corrections], [learned.preferences, learned.corrections]);
		assert.match(profileRun.learn, /^ok 2 added$/m);
		const profileCommits = (await gitOut("log", "--format=%H %s", "--", "office/owner/profile.json")).split(/\r?\n/).filter(Boolean);
		assert.equal(profileCommits.length, 1, `P5: ${profileCommits.length} commits name profile.json`);
		assert.match(profileRun.again, /^ok unchanged$/m);
		assert.deepEqual(profileRun.second, profileRun.first, "P5: the identical filing rewrote profile.json");
		assert(profileRun.bare.code !== 0 && profileRun.bare.lines.includes("no_evidence"), `P5: an item without evidence was not refused: ${JSON.stringify(profileRun.bare)}`);
		assert.deepEqual(profileRun.third, profileRun.first, "P5: the refused filing changed profile.json");
		pass("P5", `one profile docket ${profileDockets[0].id}: two evidenced items in profile.json and commit ${profileCommits[0].split(" ")[0]}; the identical filing was unchanged; an item without evidence was no_evidence`);
		console.log(`Profile receipt ${JSON.stringify(readJson(P.profile))}`);

		const ownerState = (await status()).owner;
		const charter = fs.readFileSync(P.chiefAgents, "utf8");
		assert(ownerState.routine.lines.length > 0 && charter.includes(ownerState.routine.lines.join(" / ")), "P6: the chief's charter lacks the owner routine line");
		for (const { text } of [...learned.preferences, ...learned.corrections]) assert(charter.includes(text), `P6: the chief's charter lacks ${text}`);
		pass("P6", "the chief's AGENTS.md holds the routine lines of state.owner and the learned preference and correction");

		const sunk = new Set(list(modelSink));
		const ask = `QA-LIVE-ASK ${randomUUID()}`;
		await post("/api/live/turn", { convId: "qa-live", turnId: "qa-live-1", text: ask });
		const liveRequest = list(modelSink).filter((name) => !sunk.has(name) && name.endsWith(".json")).map((name) => readJson(path.join(modelSink, name)))
			.find((request) => JSON.stringify(request).includes(ask));
		assert(liveRequest, "P7: no model request of the live turn reached the sink");
		const livePrompt = [liveRequest.systemPrompt, liveRequest.system, liveRequest.prompt].filter((part) => typeof part === "string").join("\n");
		assert(livePrompt.includes("[소유자]"), "P7: the live facts lack the owner block");
		for (const line of ownerState.routine.lines) assert(livePrompt.includes(line), `P7: the live facts lack the routine line ${line}`);
		assert(livePrompt.includes(learned.preferences[0].text), "P7: the live facts lack the preference");
		pass("P7", "the live turn's model request carries the [소유자] block with the routine lines and the preference");

		// Week plan: the owner's own time for a week goal, around a calendar item of his, within 30 minutes a day.
		await cmd("policy.set", { key: "owner.minutesPerDay", value: 30 });
		const busyStart = Math.ceil(Date.now() / (30 * MINUTE)) * 30 * MINUTE + 30 * MINUTE;
		const busy = { id: "qa-owner-busy", org: lab, title: "QA owner meeting", start: new Date(busyStart).toISOString(), end: new Date(busyStart + 2 * HOUR).toISOString() };
		await cmd("calendar.put", { item: busy });
		const goalFile = path.join(root, "qa-own-goal.json");
		json(goalFile, ownGoal);
		const goalSet = await output([node, cli, "org", "goal", "set", "--org", lab, "--file", goalFile]);
		assert.deepEqual([goalSet.code, goalSet.stdout], [0, "ok"], goalSet.stderr);
		const weekDocket = await check("a weekplan docket for the chief", () => dockets().find(({ kind, personaId }) => kind === "weekplan" && personaId === chiefId));
		await check("the chief files the week plan", () => followUp("weekplan-file"));
		const moved = local(Date.parse(weekRun.moved.start)).getUTCHours();
		assert(weekRun.refused.code !== 0 && weekRun.refused.lines.includes(`not_active ${weekRun.movedIndex}`),
			`P8: the moved filing was not refused at its index: ${JSON.stringify(weekRun.refused)}`);
		assert.deepEqual(weekRun.after, weekRun.before, "P8: the refused filing changed calendar.json or weekplan.json");
		pass("P8", `a filing with placement ${weekRun.movedIndex} moved into quiet hour ${moved} was refused "not_active ${weekRun.movedIndex}" and changed no file`);

		assert.equal(dockets().filter(({ kind }) => kind === "weekplan").length, 1);
		await check("the weekplan docket is done", async () => (await docketRecord(weekDocket.id)).state === "done");
		const planRecord = readJson(P.weekplan);
		assert.deepEqual([planRecord.by, planRecord.docketId, planRecord.week], [chiefId, weekDocket.id, weekRun.facts.week.key]);
		const weekRoutine = readJson(P.routine);
		const here = weekRoutine.channels.here;
		const chiefItems = readJson(P.calendar).items.filter(({ source }) => source === "chief");
		assert(chiefItems.length > 0, "P9: no placement was filed");
		assert.deepEqual(chiefItems.map(({ org: team, goalId, start, end }) => [team, goalId, Date.parse(start), Date.parse(end)]).sort(),
			weekRun.placements.map(({ org: team, goalId, start, end }) => [team, goalId, Date.parse(start), Date.parse(end)]).sort());
		const perDay = new Map();
		for (const item of chiefItems) {
			const [start, end] = [Date.parse(item.start), Date.parse(item.end)];
			assert.deepEqual([item.org, item.goalId, item.title, item.week], [lab, ownGoal.id, ownGoal.title, weekRun.facts.week.key]);
			for (let t = start; t < end; t = Math.floor(t / HOUR) * HOUR + HOUR) {
				const at = local(t);
				assert(here.hours[at.getUTCHours()] && here.weekdays[at.getUTCDay()], `P9: ${item.start} is outside an active hour of here`);
				assert(!weekRoutine.quiet[at.getUTCHours()], `P9: ${item.start} is in a quiet hour`);
			}
			assert(end <= busyStart || start >= busyStart + 2 * HOUR, `P9: ${item.start} overlaps the owner's calendar item`);
			const dayKey = Math.floor((start + tzMs) / DAY);
			perDay.set(dayKey, (perDay.get(dayKey) ?? 0) + (end - start) / MINUTE);
		}
		assert([...perDay.values()].every((minutes) => minutes <= 30), `P9: a local day holds more than 30 owner minutes: ${JSON.stringify([...perDay])}`);
		pass("P9", `goal set through the CLI led to weekplan docket ${weekDocket.id}; the chief filed ${chiefItems.length} chief placements inside active, non-quiet hours of here, clear of the owner's item, at most 30 minutes a day`);
		console.log(`Calendar receipt ${JSON.stringify(chiefItems)}`);

		const convId = "qa-inquiry";
		const intent = "QA 앱 출시 날짜를 추천해 주세요";
		const askChief = (id) => api("/api/live/tool", { convId, id, name: "ask_chief", args: { intent } });
		let orcaTab = null;
		if (inquiryOrca) {
			// A real home loads the inbox extension as an installed package; here it is loaded from the checkout.
			const settingsFile = path.join(agent, "settings.json");
			json(settingsFile, { ...readJson(settingsFile) ?? {}, extensions: [path.join(repo, "extension", "omo-inbox.ts")] });
			await launchMode("orca");
			orcaTab = watchOrcaTab(new Set(spawningReceipts()));
		}
		const handover = await askChief("launch");
		assert.deepEqual([handover.ok, handover.speech], [true, `총괄에게 넘겼습니다: ${intent}`]);
		const { id: inquiryId } = handover.inquiry;
		const tab = orcaTab && await orcaTab;
		const answerTurn = await check("chief files the inquiry answer", () => followUp("inquiry"));
		const inquiry = answerTurn.record;
		let viaOrca = "";
		if (tab) {
			await launchMode("headless");
			const latest = readJson(path.join(inbox, "data", "org-attempts", `${inquiry.sessionId}.json`));
			const receipt = (kind) => readJson(path.join(inbox, "data", "org-attempts", `${inquiry.sessionId}.${latest.attempt}.${kind}.json`));
			assert.equal(latest.runtime, "orca");
			assert.equal(readJson(path.join(inbox, "data", "org-attempts", `${inquiry.sessionId}.${latest.attempt}.spawning`))?.handle, tab.handle);
			// The tab is bound to this launch by its receipt; its screen scrolls, so the prompt and the CLI result can be on
			// different reads of it.
			const prompted = tab.screens.find((screen) => screen.includes(`org-docket ${inquiryId}`));
			const answered = tab.screens.find((screen) => screen.includes(`ok ${inquiryId}`));
			assert(prompted && answered, `I1: the Orca tab never showed ${prompted ? "the CLI result" : "the inquiry"} in ${tab.screens.length} reads: ${tab.screens.at(-1)?.slice(-1200)}`);
			fs.mkdirSync(path.join(repo, ".omo", "orca-live", "evidence"), { recursive: true });
			fs.writeFileSync(path.join(repo, ".omo", "orca-live", "evidence", "inquiry-screen-prompt.txt"), prompted);
			fs.writeFileSync(path.join(repo, ".omo", "orca-live", "evidence", "inquiry-screen-result.txt"), answered);
			assert.deepEqual(receipt("exit"), { pid: receipt("start").pid, code: 0, signal: null, error: null });
			assert.deepEqual([tab.gone, receipt("close")], [true, null]);
			viaOrca = ` in Orca tab ${tab.handle} (its screen showed the inquiry and the CLI result, exit code 0, tab closed)`;
		}
		assert.deepEqual([inquiry.id, inquiry.personaId, inquiry.state, inquiry.facts.intent], [inquiryId, chiefId, "launched", intent]);
		assert(scopedRead(inquiryId, inquiry.sessionId));
		assert.deepEqual([inquiry.facts.limits, inquiry.facts.earlier], [{ silentMin: 10, closesAt: inquiry.createdAt + 30 * MINUTE }, []]);
		for (const verb of ["inquiry.progress", "inquiry.answer"]) {
			assert(serverRecords.some((r) => r.kind === "command" && r.verb === verb && r.sessionId === inquiry.sessionId && r.ok), `no ${verb} from the session`);
		}
		const printed = textOf(answerTurn.latest).split(/\r?\n/);
		assert(printed.includes(`ok ${inquiryId} 1`) && printed.includes(`ok ${inquiryId}`), printed.join(" | "));
		const answered = await docketRecord(inquiryId);
		assert.deepEqual([answered.state, answered.result, answered.progress.map(({ n, text }) => [n, text])], ["done", inquiryAnswer, [[1, inquiryProgress]]]);
		const hold = () => api("/api/live/inquiries", { convId, known: [] }, 35_000);
		const { items } = await hold();
		assert.equal(items.length, 1);
		assert.deepEqual([items[0].id, items[0].state, items[0].turnId], [inquiryId, "answered", `chief-${inquiryId}-answered`]);
		assert.deepEqual(items[0].card.lines, [intent, ...inquiryAnswer.trimEnd().split("\n")]);
		await cmd("inquiry.heard", { docketId: inquiryId, state: "answered" });
		assert.deepEqual(await hold(), { items: [] });
		pass("I1", `chief read ${inquiryId} with its limits, reported one progress line and filed its full answer through the CLI${viaOrca}, and the next hold after inquiry.heard returned no items`);

		await cmd("budget.set", { id: chiefId, usd: 0 });
		const beforeRefusal = dockets().map(({ id }) => id).sort();
		const denied = await askChief("over-budget");
		assert.deepEqual([denied.ok, denied.code], [false, "chief_budget"]);
		assert.deepEqual(dockets().map(({ id }) => id).sort(), beforeRefusal);
		pass("I2", "a zero chief budget refused ask_chief with chief_budget and created no docket");

		// Privacy: no planted marker anywhere the run stored, logged, sent or committed.
		const found = [];
		const scan = (where, text) => {
			for (const needle of privateMarkers) if (text.includes(needle)) found.push(`${where}: ${needle}`);
		};
		for (const file of filesUnder(root)) {
			if (file === fakeRemote) continue;
			let text;
			try {
				text = fs.readFileSync(file, "latin1");
			} catch (error) {
				// An engine database can drop its -shm/-wal file between the listing and the read.
				if (error.code === "ENOENT") continue;
				throw error;
			}
			// Node's compile cache keeps the compiled fake remote command itself (its string constants), known by its release path.
			if (file.includes(`${path.sep}node-compile-cache${path.sep}`) && text.includes(slowRelease)) continue;
			// The sources file names the remote command, as the owner wrote it; it still holds no key and no screen data.
			if (file === P.sources) {
				for (const needle of [secrets.title, "qa-secret.example", secrets.text, secrets.element, screenKey]) if (text.includes(needle)) found.push(`sources.json: ${needle}`);
			} else scan(path.relative(root, file), text);
		}
		scan("git log -p", await gitOut("log", "-p"));
		scan("provider requests", JSON.stringify(requests.map(({ messages }) => messages)));
		scan("server stderr", serverTail);
		scan("state", JSON.stringify(await status()));
		assert.deepEqual(found, [], `P10: planted markers leaked: ${found.join("; ")}`);
		pass("P10", `no window title, URL, screen text, element, key, machine name or remote command in ${filesUnder(root).length - 2} run files, git history, provider requests, server output or state`);

		assert.equal(notices("owner:briefing"), 1, "P11: a second owner briefing reached the inbox");
		pass("P11", "still exactly one owner:briefing notice at the end of the run");
		assert.equal(expectedReceipt.size, 38);
	} catch (error) {
		if (error instanceof InboxIsolationError) throw error;
		console.error(`Recent fake turns: ${JSON.stringify(requests.slice(-5).map(({ token, action, latest }) =>
			({ token, action, role: latest.role, toolId: latest.tool_call_id, result: latest.role === "tool" ? textOf(latest).slice(0, 360) : undefined })))}`);
		const serverLog = path.join(inbox, "logs", "server.log");
		if (fs.existsSync(serverLog)) console.error(`Inbox server diagnostics:\n${fs.readFileSync(serverLog, "utf8").slice(-4500)}`);
		for (const record of serverRecords.filter((r) => r.kind === "spawn" && r.exe === engine).slice(-4)) {
			console.error(`Launcher diagnostic: PID ${record.pid} ${JSON.stringify(record.args)}`);
		}
		throw error;
	} finally {
		watcher?.close();
		for (const pid of [...spawned.keys()].reverse()) await stop(pid);
		engineServer?.stop(true);
		screenServer?.stop(true);
		if (fault) {
			const engineLog = readLines(path.join(inbox, "logs", "org-sessions.log"));
			console.error(`Headless session diagnostics: ${JSON.stringify(engineLog.slice(-4))}`);
		}
		console.log(`Egress receipt ${JSON.stringify({ personaRequests: requests.length, reflectionRequests: reflections.length, factsRequests: factsRequests.length, refused: refusals() })}`);
		consoleWindows = await consoleWatch?.stop() ?? null;
		console.log(`Window receipt ${JSON.stringify({ watched: consoleWindows !== null, opened: consoleWindows ?? [] })}`);
		try {
			if (before) {
				const after = { run: await registry(), listeners: await listeners() };
				const redact = ({ run, listeners }) => ({ run: run && { ...run, data: run.data.replace(profile, "<USERPROFILE>") }, listeners });
				console.log(`Real-state receipt ${JSON.stringify({ before: redact(before), after: redact(after) })}`);
				await restoreIfChanged(before.run, after.run);
				assert.deepEqual(after.listeners, before.listeners);
				verifyRealInbox("teardown");
			}
		} finally {
			if (windows) {
				const result = await powershell(`$me=$PID; $r='${root.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $me -and ($_.CommandLine -like "*$r*" -or $_.CommandLine -like ("*" + $r.Replace('\\','/') + "*")) } | Select-Object -ExpandProperty ProcessId`);
				if (result.code !== 0 || result.stdout) {
					console.error(`Preserving run folder ${root}; leftover PIDs: ${result.stdout || "(none reported)"}`);
					assert.fail(`Leftover-process scan failed: ${result.stderr || result.stdout || result.code}`);
				}
			}
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
			console.log(`Process receipt ${JSON.stringify(processReceipt.map(({ pid, exe, stopped, code }) => ({ pid, exe: path.basename(exe), stopped, code })))}; run folder removed=${!fs.existsSync(root)}`);
		}
	}
	assert.deepEqual(consoleWindows, [], `W1: console windows opened during the run: ${JSON.stringify(consoleWindows)}`);
	console.log(`${expectedReceipt.size}/38 checks passed; no console window opened`);
}

try {
	await runQa(isolation());
} catch (error) {
	console.error(error.message);
	if (!(error instanceof InboxIsolationError)) console.error(error.stack);
	process.exitCode = 1;
}
