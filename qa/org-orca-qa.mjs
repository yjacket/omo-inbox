#!/usr/bin/env bun
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createOrgLauncher } from "../src/org-launch.mjs";
import { planDispatch } from "../src/org/dispatch.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { readConfig } from "../src/paths.mjs";

const model = "fake/fake-1";
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value));

// The terminal belongs to the desktop, not the test. Never inherit the desktop's
// credentials, agent dirs or model defaults in the actual engine.
function engine() {
	const args = process.argv.slice(3);
	assert.equal(args[0], "-p");
	assert.equal(args[args.indexOf("--model") + 1], model);
	const { exe, env } = JSON.parse(fs.readFileSync(path.join(process.cwd(), "engine.json")));
	const child = spawnSync(exe, args, { env, stdio: "inherit", timeout: 60000 });
	if (child.error) throw child.error;
	process.exitCode = child.status ?? 1;
}

function orca(...args) {
	const output = execFileSync("orca.exe", [...args, "--environment", "local", "--json"], {
		encoding: "utf8", timeout: 15000, maxBuffer: 16000000, stdio: ["ignore", "pipe", "pipe"],
	});
	const response = JSON.parse(output);
	assert.equal(response.ok, true, response.error?.code);
	return response.result;
}

const setups = () => orca("project", "setups", "--host", "local").setups;
const list = (dir) => orca("terminal", "list", "--worktree", `path:${dir}`, "--include-visual-layouts");

function findTab(result, title) {
	const tab = (node) => {
		if (!node || typeof node !== "object") return;
		if (node.title === title && node.tabId) return node.tabId;
		return Object.values(node).map(tab).find(Boolean);
	};
	const id = tab(result.visualLayouts);
	return id && result.terminals.find((row) => row.tabId === id)?.handle;
}

function sandbox(root, origin) {
	const agent = path.join(root, "agent");
	const env = Object.fromEntries(["PATH", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS",
		"PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"].map((key) => [key, process.env[key]]));
	const dirs = {
		HOME: path.join(root, "user"), USERPROFILE: path.join(root, "user"),
		APPDATA: path.join(root, "roaming"), LOCALAPPDATA: path.join(root, "local"),
		OMO_INBOX_HOME: path.join(root, "inbox"), OMO_ORG_HOME: path.join(root, "org"),
		OMO_CODING_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: agent,
		TEMP: path.join(root, "tmp"),
	};
	for (const dir of new Set(Object.values(dirs))) fs.mkdirSync(dir);
	Object.assign(env, dirs, {
		TMP: dirs.TEMP, TMPDIR: dirs.TEMP, INBOX_AGENT_DIR: agent, INBOX_USER_HOME: dirs.HOME,
		INBOX_NO_ENSURE: "1", INBOX_NO_TAILSCALE: "1", DO_NOT_TRACK: "1", TERM: "xterm-256color",
		HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: "127.0.0.1",
	});
	fs.mkdirSync(path.join(env.HOME, ".omo"));
	json(path.join(env.HOME, ".omo", "omo.jsonc"), { telemetry: { enabled: false } });
	json(path.join(agent, "models.json"), { providers: { fake: {
		baseUrl: `${origin}/v1`, api: "openai-completions", apiKey: "x",
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
		models: [{ id: "fake-1", contextWindow: 200000, maxTokens: 4096 }],
	} } });
	const home = path.join(env.OMO_ORG_HOME, "chief");
	fs.mkdirSync(home);
	const exe = Bun.which("omo.exe");
	assert.ok(exe, "omo.exe required");
	json(path.join(home, "engine.json"), { exe, env });
	fs.writeFileSync(path.join(root, "omo.cmd"), `@echo off\r\nnode "${import.meta.filename}" --engine %*\r\n`);
	return { home, env: { ...env, PATH: `${root};${env.PATH}` } };
}

function dispatch(home) {
	const chief = { id: "chief", kind: "chief", name: "QA", org: "office", state: "active", home,
		model, thinking: "high", runtime: "headless", budget: { usd: 1 } };
	const item = { id: "w-qa-orca", state: "assigned", assignee: chief.id, title: `Orca ${randomUUID().slice(0, 18)}` };
	const actions = planDispatch({
		items: [item], dockets: [], events: [], proposals: [], registry: { personas: [chief], orgs: [] },
		usage: { personas: {}, orgs: {} }, policy: DEFAULT_POLICY, nowMs: Date.now(),
		uuid: randomUUID, memoryExists: () => true, running: new Set(),
	});
	assert.equal(actions.length, 1);
	assert.equal(actions[0].type, "launch");
	return actions[0].spec;
}

async function check() {
	if (!Bun.which("orca.exe")) return console.log("SKIP Orca unavailable");
	let before;
	try {
		before = setups();
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return console.log("SKIP Orca setup list unavailable (is Orca running?)");
	}
	const root = fs.mkdtempSync("C:/Windows/Temp/org-orca-");
	const dir = path.join(root, "org");
	const owned = () => setups().find((row) => row.kind === "folder" && path.relative(row.path, dir) === "" &&
		!before.some((old) => old.id === row.id || path.relative(old.path, dir) === ""));
	const requests = [];
	const provider = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		async fetch(request) {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") return new Response(null, { status: 403 });
			const body = await request.json();
			requests.push(body);
			const frames = [{ role: "assistant" }, { content: "QA complete." }, {}].map((delta, index) => ({
				id: "qa", object: "chat.completion.chunk", created: 1, model: "fake-1",
				choices: [{ index: 0, delta, finish_reason: index === 2 ? "stop" : null }],
			}));
			return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
				{ headers: { "content-type": "text/event-stream" } });
		},
	});
	let handle;
	let spec;
	try {
		const { home, env } = sandbox(root, provider.url.origin);
		assert.ok(!before.some((row) => path.relative(row.path, dir) === ""));
		spec = dispatch(home);
		let registration = "";
		const launcher = createOrgLauncher({
			// The Orca tab path itself, pinned: the default target would run in hc, which this QA does not isolate.
			env, home: env.OMO_INBOX_HOME, orgHome: env.OMO_ORG_HOME, ...readConfig(env), orgLaunch: { ...readConfig(env).orgLaunch, target: "orca" }, log: console.log,
			spawnImpl(cmd, args, options) {
				const child = spawn(cmd, args, options);
				if (args[0] === "repo" && args[1] === "add") child.stdout.on("data", (chunk) => { registration += chunk; });
				return child;
			},
		});
		const result = await launcher.launch(spec);
		handle = result.handle;
		const setup = owned();
		assert.ok(setup);
		const added = JSON.parse(registration);
		assert.equal(added.ok, true);
		console.log(`PASS repo add result keys: ${Object.keys(added.result).join(", ")}`);
		console.log(`PASS registered setup ${setup.id} repo ${setup.repoId} at ${dir}`);
		assert.equal(result.via, "orca");
		assert.ok(handle);
		console.log(`PASS created ${handle} for ${spec.sessionId}`);
		const listed = list(dir);
		assert.equal(findTab(listed, spec.name), handle);
		console.log(`PASS workspace ${listed.terminals.find((row) => row.handle === handle).worktreeId}`);
		console.log(`PASS listed ${spec.name} ${handle}`);
		const evidence = () => launcher.sessionEvidence(spec.sessionId);
		await new Promise((resolve, reject) => {
			const watch = fs.watch(path.dirname(evidence().prefix), inspect);
			const timer = setTimeout(() => { watch.close(); reject(new Error("engine exit timeout")); }, 75000);
			function inspect() {
				if (!evidence().terminal) return;
				watch.close();
				clearTimeout(timer);
				resolve();
			}
			inspect();
		});
		assert.equal(evidence().exit.code, 0);
		assert.ok(requests.some((body) => body.model === "fake-1" && JSON.stringify(body.messages).includes(spec.message)));
		console.log("PASS fake provider received the order and the session exited");
	} finally {
		provider.stop(true);
		try {
			const setup = owned();
			if (setup) {
				try {
					const rows = list(dir);
					handle ??= spec && findTab(rows, spec.name);
					if (handle && rows.terminals.some((row) => row.handle === handle)) {
						orca("terminal", "close", "--terminal", handle);
						assert.ok(!list(dir).terminals.some((row) => row.handle === handle));
						console.log(`PASS closed ${handle}`);
					}
				} finally {
					// Folder roots cannot be removed by worktree rm. Discard only this run's saved setup.
					orca("project", "setup-delete", "--setup", setup.id, "--host", "local", "--force");
					assert.ok(!setups().some((row) => row.id === setup.id));
					assert.ok(!orca("repo", "list").repos.some((row) => row.id === setup.repoId));
					console.log(`PASS removed setup ${setup.id} repo ${setup.repoId}`);
				}
			}
		} finally {
			fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		}
	}
}

try {
	if (process.argv[2] === "--engine") engine();
	else await check();
} catch (error) {
	console.error(`FAIL ${error.message}`);
	process.exitCode = 1;
}
