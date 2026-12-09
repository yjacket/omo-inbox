#!/usr/bin/env bun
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
const criteria = ["Prepare the fixture", "Record the result"];
const reflectionReply = "QA reflection complete.";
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
	const { values } = parseArgs({ options: { "run-root": { type: "string" } } });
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
	return { root, paths, env: { ...system, ...paths, TMP: paths.TEMP, TMPDIR: paths.TEMP } };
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

async function serverMain({ url, home, webDir, port, config, engine, model }) {
	const { default: cp } = await import("node:child_process");
	const { default: fs } = await import("node:fs");
	const { default: http } = await import("node:http");
	const { default: path } = await import("node:path");
	const { syncBuiltinESMExports } = await import("node:module");
	const send = (kind, data) => console.log(JSON.stringify({ kind, ...data }));
	const spawn = cp.spawn;
	cp.spawn = function (exe, args, opts) {
		if (exe === engine) {
			if (args[0] !== "-p" || args[args.indexOf("--model") + 1] !== model) throw new Error("Refusing unsafe headless engine arguments");
		}
		const child = spawn.call(this, exe, args, opts);
		if (child.pid) {
			send("spawn", { pid: child.pid, exe, args, cwd: opts?.cwd });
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

function textOf(message) {
	return typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
}

function launchToken(message) {
	const parts = typeof message?.content === "string" ? [message.content] : (message?.content ?? []).map(({ text }) => text);
	// The engine inserts its own context and first-launch guidance as separate text blocks.
	const tokens = parts.filter((text) => /^org-(?:docket k|order w)-[a-z0-9-]+$/.test(text));
	assert.equal(tokens.length, 1, `Expected one stand-alone launch token in the user message (blocks: ${JSON.stringify(parts.map((part) => part?.slice(0, 240)))})`);
	return tokens[0];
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

async function runQa({ root, paths, env }) {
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
	const calls = new Map();
	const refused = new Map();
	const spawned = new Map();
	const processReceipt = [];
	let traceOrder = 0;
	const children = new Map();
	let fault;
	let engineServer;
	let watcher;
	let before;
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
		assert(!expectedReceipt.has(id));
		expectedReceipt.add(id);
		console.log(`PASS E${id}: ${description}`);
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
		const child = Bun.spawn(args, { env, stdin: "ignore", stderr: "pipe", stdout: "pipe", ...options });
		const receipt = recordSpawn({ pid: child.pid, exe: path.basename(args[0]) });
		children.set(child.pid, child);
		child.exited.then((code) => {
			Object.assign(receipt, { stopped: true, code, exitOrder: ++traceOrder });
			wake();
		});
		return child;
	};
	async function output(args) {
		const child = spawn(args, { cwd: root, timeout: 10_000 });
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
	async function api(route, body) {
		if (fault) throw fault;
		const response = await fetch(endpoint + route, {
			...(body ? { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" }, body: JSON.stringify(body) } : {}),
			signal: AbortSignal.timeout(10_000),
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
		const spec = await check(`onboarding tab for ${id}`, () => readLines(tabsFile).find((entry) => path.basename(entry.cwd) === id));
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
	async function hire(id, name) {
		const { proposalId } = await cmd("registry.hirePropose", { persona: { id, org: lab, kind: "role", name, model } });
		const { items: cards } = await api("/api/org/proposals");
		const card = cards.find(({ id }) => id === proposalId);
		assert.ok(card);
		const revision = card.revisions.at(-1).n;
		const { token } = await api("/api/org/confirm", { subject: { type: "proposal", id: proposalId }, revision, cardEpoch: card.cardEpoch, choice: "accept" });
		const { result } = await api("/api/org/cmd", { commandId: randomUUID(), verb: "proposal.answer", args: { proposalId, revision, choice: "accept" }, confirm: token });
		assert.equal(result.state, "answered");
		assert.equal(personaOf(id).state, "proposed");
		assert.equal(result.directAction.verb, "registry.hirePropose");
		await api("/api/org/cmd", { commandId: randomUUID(), ...result.directAction });
	}
	fs.mkdirSync(root);
	try {
		for (const dir of new Set(Object.values(paths))) fs.mkdirSync(dir, { recursive: true });
		before = { run: await registry(), listeners: await listeners() };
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
					const first = launchToken(users[0]);
					const user = users.at(-1);
					const token = launchToken(user);
					assert.equal(first, token, "Session carried different initial and current launch tokens");
					const resumed = users.length > 1;
					const [, subject, subjectId] = /^org-(docket|order) ([a-z0-9-]+)$/.exec(token);
					const latest = body.messages.at(-1);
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
			NO_PROXY: `127.0.0.1:${port},127.0.0.1:${engineServer.port}`,
		});
		const config = { v: 1, port, summary: { enabled: false } };
		json(path.join(inbox, "config.json"), config);
		json(path.join(inbox, "app", "source.json"), { channel: "checkout", source: repo });
		const engineConfig = { telemetry: { enabled: false } };
		json(path.join(paths.HOME, ".omo", "omo.jsonc"), engineConfig);
		json(path.join(agent, "models.json"), { providers: { fake: {
			baseUrl: `${fake}/v1`, api: "openai-completions", apiKey: "x",
			compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
			models: [{ id: model.split("/")[1], contextWindow: 200000, maxTokens: 4096 }],
		} } });
		const opts = { url: pathToFileURL(path.join(repo, "src", "server.mjs")).href, home: inbox, webDir: path.join(repo, "web"), port, config, engine, model };
		const server = spawn([node, "--input-type=module", "-e", `await (${serverMain})(${JSON.stringify(opts)})`], { cwd: root });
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
		await cmd("registry.init", { chief: { id: "qa-chief", name: "QA Chief" }, orgs: [
			{ id: lab, name: "QA Lab", head: { id: headId, name: "QA Head" } },
		], model });
		await hire(firstId, "QA First");
		const roleTab = await onboard(firstId, { first: true });
		await hire(secondId, "QA Second");
		const secondTab = await onboard(secondId);
		const workId = await openOrder("Engine fixture", firstId);
		const headTab = await onboard(headId);
		const route = await check("route docket obtained through CLI", () => requests.find(({ record, action }) =>
			action === "assign" && record.workId === workId));
		const systemOf = (request) => request.messages.filter((message) => message.role === "system").map(textOf).join("\n");
		const routeStart = requests.find(({ token }) => token === route.token);
		const head = personaOf(headId);
		for (const [layer, id] of [["global", "global"], ["org", lab], ["persona", headId]]) {
			assert(systemOf(routeStart).includes(`<!-- omo-org layer=${layer} v=1 id=${id} -->`));
		}
		assert(systemOf(routeStart).includes(`AGENT_ID: ${head.memoryId}`));
		pass(1, "head route request contains all three charters and the head memory ID");
		const role = personaOf(firstId);
		const ord = await check("role order request", () => requests.find(({ token }) => token === `org-order ${workId}`));
		const launched = await check("role order launch", () => serverRecords.find((record) =>
			record.kind === "spawn" && record.args.includes(`org-order ${workId}`)));
		assert.equal(path.resolve(launched.cwd), path.resolve(role.home));
		assert(systemOf(ord).includes(`<!-- omo-org layer=persona v=1 id=${firstId} -->`));
		assert(systemOf(ord).includes(`AGENT_ID: ${role.memoryId}`));
		pass(2, "headless role order ran in its home with its charter and memory ID");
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
		const marker = `QA charter change ${randomUUID()}`;
		fs.appendFileSync(path.join(org, lab, "AGENTS.md"), `\n${marker}\n`);
		const memoId = await openOrder("memo: Durable fixture", firstId);
		const nextStarted = await check("next engine request includes updated charter", () =>
			requests.find(({ token }) => token === `org-order ${memoId}`));
		assert(systemOf(nextStarted).includes(marker));
		pass(8, "next order request includes the appended organization charter line");
		await waitDone(memoId);
		assert(mentionsFile(path.join(memory, "agents", role.memoryId, "repo"), `order-${memoId}`), "Order sentinel is missing from durable memory");
		assert(!mentionsFile(path.join(memory, "transient-runs"), `order-${memoId}`), "Order sentinel leaked into transient memory");
		for (const [personaId, tab] of [[headId, headTab], [firstId, roleTab], [secondId, secondTab]]) {
			assert.equal(sessionLog().find((session) => session.personaId === personaId).sessionId, tab.sessionId);
		}
		pass(5, "all three first launches were onboard tabs that exited via inbox close; memo stayed durable");

		const coordId = await openOrder("coord: Route to the second role", firstId);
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
		const identityFor = (identity) => state.personas.find(({ memoryId }) => memoryId === identity);
		for (const { identity, system } of reflections) {
			const persona = identityFor(identity);
			assert(persona && sessionLog().some(({ personaId }) => personaId === persona.id),
				"Reflection does not identify an organization-launched persona");
			const turns = [...usageOf(persona.id).turns.values()].flat();
			console.log(`Reflection identity ${JSON.stringify({ persona: persona.id, memoryId: identity,
				globalCharter: system.includes("<!-- omo-org layer=global v=1 id=global -->"),
				orgCharter: system.includes(`<!-- omo-org layer=org v=1 id=${persona.org} -->`),
				personaCharter: system.includes(`<!-- omo-org layer=persona v=1 id=${persona.id} -->`),
				agentId: system.includes(`AGENT_ID: ${identity}`),
				directReflectionTokens: tokensOf(turns.filter(isReflection)),
				directTranscriptUsd: tokenUsd(tokensOf(turns)), usedUsd: charged(state, persona.id).usedUsd })}`);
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
		assert.equal(expectedReceipt.size, 12);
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
		if (fault) {
			const engineLog = readLines(path.join(inbox, "logs", "org-sessions.log"));
			console.error(`Headless session diagnostics: ${JSON.stringify(engineLog.slice(-4))}`);
		}
		console.log(`Egress receipt ${JSON.stringify({ personaRequests: requests.length, reflectionRequests: reflections.length, refused: refusals() })}`);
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
	console.log(`${expectedReceipt.size}/12 checks passed`);
}

try {
	await runQa(isolation());
} catch (error) {
	console.error(error.message);
	if (!(error instanceof InboxIsolationError)) console.error(error.stack);
	process.exitCode = 1;
}
