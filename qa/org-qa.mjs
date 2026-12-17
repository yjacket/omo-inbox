#!/usr/bin/env bun
import { buildRoutine } from "../src/org/owner.mjs";
import { seedPersona } from "../test/helpers/org-persona.mjs";
/*
 * Browser QA for the organization page (plan todo 35): bun qa/org-qa.mjs [screens dir]
 *
 * Starts this checkout's src/server.mjs on port 4407 (and, for S6, a second one on 4409 that plays the other PC) with
 * temp inbox, org, agent and memory homes, the launch, tab, model and push sinks and the fake voice vendor; the
 * caller's OMO_, SENPI_, PI_, HERDR_ and INBOX_ variables and both voice keys never reach them. One Bun.WebView drives
 * /org at 390x844 and 1440x900. State is seeded only through /api/org/cmd and files of the temp org home; usage is
 * written as session transcripts into the temp agent dir. Ends with `N/N checks passed` and exits 0 only when every
 * check passed. Both servers are stopped by the pids this script spawned and the temp folders are removed.
 * With a screens dir, one picture per scenario and width is written there as 35-<scenario>-<width>.png.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const APP = path.resolve(import.meta.dir, "..");
const SCREENS = process.argv[2] ? path.resolve(process.argv[2]) : null;
const PORT = 4407;
const REMOTE_PORT = 4409;
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const DESK = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const SIZES = [PHONE, DESK];
const POST = { "content-type": "application/json", "x-inbox": "1" };
const SECTION_TITLES = ["팀", "담당자", "내 결정", "일", "일정", "나", "설정"];
const HOUR = 3600000;
// JSON for code run in the page and for messages: the characters that could end a script or a line in it are escaped.
const UNSAFE = { "<": "\\u003C", ">": "\\u003E", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const fmt = (value) => String(JSON.stringify(value)).replace(/[<>\b\f\n\r\t\0\u2028\u2029]/g, (char) => UNSAFE[char]);
const at = (hours) => new Date(Date.now() + hours * HOUR).toISOString();

// The rejected example name lives only in the registry's list.

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok: Boolean(ok) });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

function portFree(port) {
	return new Promise((resolve) => {
		const probe = net.createServer();
		probe.once("error", () => resolve(false));
		probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
	});
}

for (const port of [PORT, REMOTE_PORT]) {
	if (!(await portFree(port))) {
		console.log(`port ${port} is already taken; nothing was started`);
		process.exit(1);
	}
}

// The caller's keys and OMO_, SENPI_, PI_, HERDR_ and INBOX_ variables reach no process this script starts.
const filteredEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMO_|SENPI_|PI_|HERDR_|INBOX_)/i.test(key) && !/^(OPENAI_API_KEY|GEMINI_API_KEY)$/i.test(key)));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "org-qa-"));
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const jsonLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);

// Runs in the page before its own script: records the requests it makes and every error it logs.
const INJECT = `(() => {
	window.SpeechRecognition = class { start() { window.__dictation = this; } stop() { this.onend?.(); } };
	window.__requests = [];
	window.__errors = [];
	const error = console.error.bind(console);
	console.error = (...args) => { window.__errors.push(args.map(String).join(" ")); error(...args); };
	window.addEventListener("error", (event) => window.__errors.push("uncaught: " + event.message));
	window.addEventListener("unhandledrejection", (event) => window.__errors.push("unhandled: " + String(event.reason)));
	const real = window.fetch.bind(window);
	window.fetch = async (input, init = {}) => {
		const url = typeof input === "string" ? input : input.url;
		const entry = { method: (init.method || "GET").toUpperCase(), url, body: init.body ? JSON.parse(init.body) : null, status: null, answer: null };
		window.__requests.push(entry);
		const res = await real(input, init);
		entry.status = res.status;
		entry.answer = await res.clone().json().catch(() => null);
		return res;
	};
})()`;

/** A server of this checkout on its own temp homes; nothing of the caller's environment that names a home, a key or a hook. */
function startServer(name, port) {
	const root = path.join(tmp, name);
	const dirs = { root, home: path.join(root, "inbox"), org: path.join(root, "org"), agent: path.join(root, "agent"), memory: path.join(root, "memory"), modelSink: path.join(root, "model") };
	for (const dir of [dirs.home, dirs.agent, dirs.memory, dirs.modelSink]) fs.mkdirSync(dir, { recursive: true });
	dirs.launchSink = path.join(root, "launch.jsonl");
	dirs.tabSink = path.join(root, "tab.jsonl");
	dirs.pushSink = path.join(root, "push.jsonl");
	fs.writeFileSync(path.join(dirs.home, "config.json"), JSON.stringify({ v: 1, port, orgLaunch: { mode: "headless" }, publicBase: null, pcTailnetIps: [], owner: null }));
	const env = Object.assign(filteredEnv(), {
		OMO_INBOX_HOME: dirs.home,
		OMO_ORG_HOME: dirs.org,
		OMO_CODING_AGENT_DIR: dirs.agent,
		INBOX_ORG_MEMORY_ROOT: dirs.memory,
		INBOX_ORG_LAUNCH_SINK: dirs.launchSink,
		INBOX_ORG_TAB_SINK: dirs.tabSink,
		INBOX_ORG_MODEL_SINK: dirs.modelSink,
		INBOX_PUSH_SINK: dirs.pushSink,
		INBOX_LIVE_FAKE: "1",
	});
	const proc = Bun.spawn(["node", path.join(APP, "src", "server.mjs")], { cwd: APP, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
	return { name, port, base: `http://127.0.0.1:${port}`, proc, dirs, sent: 0 };
}

async function until(probe, what, ms = 20000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timeout: ${what}`);
		await Bun.sleep(50);
	}
}

async function ready(server) {
	await until(() => fs.existsSync(path.join(server.dirs.home, "server.json")), `server.json of ${server.name}`);
	const health = await (await fetch(`${server.base}/api/health`)).json();
	if (health.port !== server.port || health.pid !== server.proc.pid) throw new Error(`not our server on ${server.port}: ${fmt(health)}, spawned pid ${server.proc.pid}`);
	console.log(`${server.name} up on ${server.port} (spawned pid ${server.proc.pid}), temp ${server.dirs.root}`);
}

async function stop(server) {
	if (server.proc.exitCode !== null || server.proc.signalCode !== null) return;
	server.proc.kill();
	await server.proc.exited;
}

/**
 * Live processes whose command line holds the run's temp path, or that are a server this script spawned or a child of
 * one, as "<pid> <command line>" lines. The query gets the path through its environment, so its own command line does
 * not match; it only reads, and no pid it lists is stopped here.
 */
async function leftovers(pids) {
	const script = "$t = $env:QA_TEMP; $p = $env:QA_PIDS -split ','; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and (($_.CommandLine -and $_.CommandLine.Contains($t)) -or ($p -contains [string]$_.ProcessId) -or ($p -contains [string]$_.ParentProcessId)) } | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }";
	const query = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { env: { ...filteredEnv(), QA_TEMP: tmp, QA_PIDS: pids.join(",") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [out, err, code] = await Promise.all([new Response(query.stdout).text(), new Response(query.stderr).text(), query.exited]);
	if (code !== 0) throw new Error(`the process query failed (${code}): ${err.trim()}`);
	return out.split(/\r?\n/).filter((line) => line.trim() !== "");
}

const main = startServer("main", PORT);
let remote = null;
const A = main.base;

async function cmd(server, verb, args, extra = {}) {
	const res = await fetch(`${server.base}/api/org/cmd`, { method: "POST", headers: POST, body: JSON.stringify({ commandId: `qa-${server.name}-${++server.sent}`, verb, args, ...extra }) });
	return { status: res.status, body: await res.json() };
}
async function ok(server, verb, args, extra) {
	const out = await cmd(server, verb, args, extra);
	if (!out.body.ok) throw new Error(`${verb} refused: ${out.body.code} ${out.body.message ?? ""}`);
	return out.body.result;
}
const get = async (route, base = A) => (await fetch(base + route)).json();
const orgDir = main.dirs.org;
const sessions = () => jsonLines(path.join(orgDir, "sessions.jsonl"));
const sessionOf = (match, what) => until(() => sessions().findLast(match)?.sessionId, what);
const launches = () => jsonLines(main.dirs.launchSink);
const dockets = () =>
	fs.existsSync(path.join(orgDir, "dockets"))
		? fs.readdirSync(path.join(orgDir, "dockets")).flatMap((name) => {
				try {
					return [readJson(path.join(orgDir, "dockets", name))];
				} catch {
					// A record still being written is no docket yet.
					return [];
				}
			})
		: [];
const item = (workId) => get(`/api/org/work/${workId}`);
const personaById = async (id) => (await get("/api/org/state")).personas.find((persona) => persona.id === id);
const registryNow = () => readJson(path.join(orgDir, "registry.json"));

function memoryFor(id) {
	const persona = registryNow().personas.find((entry) => entry.id === id);
	fs.mkdirSync(path.join(main.dirs.memory, "agents", persona.memoryId, "repo"), { recursive: true });
}

/** One assistant message with this cost, in the transcript the usage reader finds for the session. */
function spend(sessionId, usd) {
	const dir = path.join(main.dirs.agent, "sessions", "qa");
	fs.mkdirSync(dir, { recursive: true });
	const line = { type: "message", timestamp: new Date(Date.now() - 1000).toISOString(), message: { role: "assistant", usage: { totalTokens: 1000, cost: { total: usd } } } };
	fs.writeFileSync(path.join(dir, `usage_${sessionId}.jsonl`), `${JSON.stringify(line)}\n`);
}

async function order(to, title, body, doneWhen) {
	const { draft } = await ok(main, "work.draft", { to, title, body, doneWhen, via: "voice" });
	const refused = await cmd(main, "work.confirm", { draftId: draft.id, utterance: "응", via: "voice" });
	if (refused.body.code !== "needs_tap") throw new Error(`voice confirmed an order: ${JSON.stringify(refused.body)}`);
	const res = await fetch(`${A}/api/org/confirm`, { method: "POST", headers: POST, body: JSON.stringify({ subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" }) });
	const { token } = await res.json();
	return (await ok(main, "work.confirm", { draftId: draft.id }, { confirm: token })).workId;
}

/** The head assigns the routed order from its own session; resolves with that session. */
async function assign(workId, assignee, head, goalId) {
	await until(async () => (await item(workId)).state === "routed", `${workId} routed`);
	const headSession = await sessionOf((entry) => entry.personaId === head, `a session of ${head}`);
	await ok(main, "work.assign", { workId, assignee, ...(goalId ? { goalId } : {}) }, { sessionId: headSession });
	return headSession;
}

/** Order, assignment and acknowledgement; with a report also the report and the head's accepting check. */
async function work(to, assignee, head, title, report) {
	const workId = await order(to, title, `${title} 부탁합니다`, ["끝남"]);
	const headSession = await assign(workId, assignee, head);
	const session = await sessionOf((entry) => entry.workId === workId, `the order session of ${workId}`);
	await ok(main, "work.ack", { workId }, { sessionId: session });
	if (report) {
		await ok(main, "work.report", { workId, report }, { sessionId: session });
		await ok(main, "work.check", { workId, accept: true }, { sessionId: headSession });
	}
	return { workId, session, headSession };
}

/**
 * A tick that started after every command so far has run: an order confirmed now is routed and its route docket
 * launched only by such a tick, and a launch the earlier commands should not cause would be written in it or before.
 */
const MARKS = ["가", "나", "다", "라", "마"];
let marks = 0;
async function tickRan() {
	const workId = await order("보라", `표시용 확인 ${MARKS[marks++]}`, "틱 표시용 지시입니다", ["끝남"]);
	try {
		const docket = await until(() => dockets().find((entry) => entry.kind === "route" && entry.workId === workId && entry.state === "launched"), `the marker route docket of ${workId} launches`);
		await until(() => launches().some((line) => line.message === `org-docket ${docket.id}`), `the marker launch line of ${workId}`);
	} catch (error) {
		const marker = await item(workId);
		const state = await get("/api/org/state");
		const { usedUsd, budget, budgetLevel } = state.orgs.find(({ id }) => id === marker.org) ?? {};
		const leader = state.personas.find(({ id }) => id === marker.head);
		const related = dockets().filter((entry) => entry.workId === workId);
		console.error("Marker diagnosis", fmt({ workId, state: marker.state, requested: marker.requested, head: marker.head,
			org: marker.org, usedUsd, budget, budgetLevel, paused: state.paused, related,
			launched: dockets().filter((entry) => entry.state === "launched").map((entry) => [entry.id, entry.kind, entry.personaId, entry.sessionId]),
			leader: leader && { usedUsd: leader.usedUsd, budget: leader.budget, budgetLevel: leader.budgetLevel, memoryReady: leader.memoryReady } }));
		const log = path.join(main.dirs.home, "logs", "server.log");
		if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").trimEnd().split("\n").slice(-12).join("\n"));
		throw error;
	}
}

const ask = (id, question, options, effectKind) => ({ id, question, options: options.map(([label, why, rec, value]) => ({ value, label, why, rec })), effectKind, reversible: "yes" });
const SURVEY = {
	summary: "최근 한 달은 출시와 영업 준비", speakable: "출시와 영업 준비가 많았습니다.",
	projects: [{ name: "app", what: "출시 준비" }],
	findings: [{ claim: "출시 일정이 촉박함", evidence: [{ kind: "project", ref: "app" }] }],
};
// The plan makes the ids the rest of the run uses; 제품 gets only a year goal, so its 목표 설정 button still shows.
const orgPlan = (weekTitle, withRoles = false) => ({
	v: 1, summary: "두 팀으로 시작",
	teams: [
		{
			id: "org-1", name: "제품", budget: 100, finalGoals: ["첫 출시"], head: { id: "head-1", name: "지호" },
			roles: withRoles ? [{ id: "plan-role-1", name: "은서", job: "품질 관리", budget: 25 }] : [],
			goals: [{ id: "y-1", period: "year", title: "정식 출시", weight: 5 }],
		},
		{
			id: "org-2", name: "사업", budget: 100, finalGoals: ["첫 계약"], head: { id: "head-2", name: "서연" },
			roles: withRoles ? [{ id: "plan-role-2", name: "태오", job: "제휴 지원", budget: 25 }] : [],
			goals: [
				{ id: "q-2", period: "quarter", title: "파트너 계약", weight: 4 },
				{ id: "m-2", period: "month", title: "제안서 보내기", weight: 3, parent: "q-2" },
				{ id: "w-2", period: "week", title: weekTitle, weight: 2, parent: "m-2", ownerMinutes: 30 },
			],
		},
	],
});
const report = (summary, asks = []) => ({ summary, speakable: summary, evidence: [{ kind: "commit", ref: "a1b2c3d" }], doneWhen: [{ criterion: "끝남", met: true, evidence: "commit a1b2c3d" }], asks });

// ===== the browser ====================================================================================

const view = new Bun.WebView({ width: DESK.width, height: DESK.height });
const ev = (expr) => view.evaluate(expr);
const cdp = (method, params = {}) => view.cdp(method, params);
const browserErrors = [];
// Every error any page of the run logged, by the width it was loaded at; never cleared.
const runErrors = { 390: [], 1440: [] };
const payload = (event) => event.data ?? event.detail ?? event.params ?? {};
view.addEventListener("Runtime.exceptionThrown", (event) => browserErrors.push({ source: "exception", text: fmt(payload(event)).slice(0, 300), url: "" }));
view.addEventListener("Log.entryAdded", (event) => {
	const entry = payload(event).entry;
	if (entry?.level === "error") browserErrors.push({ source: entry.source, text: entry.text, url: entry.url ?? "" });
});
// The refusals the contract answers with 409 and the page shows in place; the browser logs each as a failed load.
const REFUSALS = new Set(["banned_name", "duplicate_name", "needs_tap", "busy", "stale_revision"]);
const REFUSING = ["/api/org/cmd", "/api/org/confirm"];

const waitFor = (cond, what, ms = 15000) =>
	ev(`new Promise((resolve, reject) => { const t0 = performance.now(); const tick = () => { let ok = false; try { ok = Boolean(${cond}); } catch {} if (ok) resolve(true); else if (performance.now() - t0 > ${ms}) reject(new Error(${fmt(`timeout: ${what}`)})); else setTimeout(tick, 25); }; tick(); })`);
const boardDrawn = () => waitFor(`!document.getElementById("board").hidden && [...document.querySelectorAll("#board .sec-body")].every((body) => body.getAttribute("aria-busy") !== "true")`, "the board is drawn");
const posts = async (from = 0) => (await ev("window.__requests")).filter((entry) => entry.method === "POST").slice(from);
/** The page's own errors and the browser's, less one failed-load line for each refusal the page received and showed. */
async function pageErrors() {
	let excused = (await ev("window.__requests || []")).filter((entry) => entry.status === 409 && REFUSALS.has(entry.answer?.code)).length;
	const logged = browserErrors.filter((entry) => {
		const refusal = entry.source === "network" && REFUSING.some((route) => entry.url.endsWith(route)) && entry.text.includes("status of 409");
		if (refusal && excused > 0) {
			excused -= 1;
			return false;
		}
		return true;
	});
	return [...(await ev("window.__errors || []")), ...logged.map((entry) => `${entry.source}: ${entry.text} ${entry.url}`)];
}
const exists = (selector) => ev(`document.querySelector(${fmt(selector)}) !== null`);
/** The 나 section as drawn, with the state.owner the page drew it from (its last state answer). */
const meDrawn = () => ev(`(() => {
	const me = document.getElementById("me");
	const body = document.getElementById("meBody");
	const all = (selector) => (body ? [...body.querySelectorAll(selector)] : []);
	const state = window.__requests.findLast((entry) => entry.url === "/api/org/state" && entry.answer)?.answer ?? null;
	const numeric = me ? [...me.querySelectorAll("*")].filter((node) => node.children.length >= 24 && [...node.children].every((cell) => /^\\s*\\d+\\s*$/.test(cell.textContent))).length : 0;
	return {
		owner: state?.owner ?? null,
		title: document.getElementById("meTitle")?.textContent ?? null,
		nav: document.querySelector('.jump a[href="#me"]')?.textContent ?? null,
		shown: me ? me.getBoundingClientRect().height > 0 : false,
		routine: all("[data-routine]").map((node) => node.textContent),
		routineNone: body?.querySelector("[data-routine-none]")?.textContent ?? null,
		items: all("[data-profile-item]").map((node) => ({ list: node.dataset.list, text: node.querySelector("[data-profile-text]")?.textContent ?? null, remove: node.querySelector("[data-forget]")?.textContent ?? null })),
		none: body?.querySelector("[data-profile-none]")?.textContent ?? null,
		sources: all("[data-source]").map((node) => ({ id: node.dataset.source, text: node.textContent })),
		unplaced: body?.querySelector("[data-unplaced]")?.textContent ?? null,
		tables: me ? me.querySelectorAll("table").length : 0,
		numeric,
		overflow: document.documentElement.scrollWidth > innerWidth,
	};
})()`);
/** A part of a scenario whose failure is its own check and does not end the run. */
async function part(name, task) {
	try {
		await task();
	} catch (error) {
		check(name, false, error && error.message ? error.message : String(error));
	}
}
const setValue = (selector, value) => ev(`(() => { const el = document.querySelector(${fmt(selector)}); el.value = ${fmt(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);

async function click(selector) {
	await ev(`document.querySelector(${fmt(selector)}).scrollIntoView({ block: "center" })`);
	await view.click(selector);
}

let size = DESK;
let loadedWidth = null;
async function resize(next) {
	size = next;
	await cdp("Emulation.setDeviceMetricsOverride", next);
	// A page hears of its new width in the next frame.
	await ev("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
}
async function keepErrors() {
	if (loadedWidth !== null) runErrors[loadedWidth].push(...(await pageErrors()));
}
let loads = 0;
async function open(next, hash = "") {
	await keepErrors();
	await resize(next);
	browserErrors.length = 0;
	loadedWidth = next.width;
	await view.navigate(`${A}/org?qa=${++loads}${hash}`);
	await waitFor("Array.isArray(window.__requests) && document.getElementById('app') !== null", "the page script");
}

async function shot(scenario, selector) {
	if (!SCREENS) return;
	await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 0 });
	const clip = selector
		? await ev(`(() => {
			const { left, top, width, height } = document.querySelector(${fmt(selector)}).getBoundingClientRect();
			return { x: left + scrollX, y: top + scrollY, width, height };
		})()`)
		: await ev("({ x: 0, y: 0, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })");
	const res = await cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...clip, scale: 1 } });
	fs.writeFileSync(path.join(SCREENS, `35-${scenario}-${size.width}.png`), Buffer.from(res.data, "base64"));
}

/** The board as it now stands at both widths, phone then desktop; ends at the phone width. */
async function shotBoth(scenario) {
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await shot(scenario);
	}
	await open(PHONE);
	await boardDrawn();
}

try {
	if (SCREENS) fs.mkdirSync(SCREENS, { recursive: true });
	await ready(main);
	await view.navigate(`${A}/api/health`);
	await cdp("Runtime.enable");
	await cdp("Log.enable");
	await cdp("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });

	// ===== S1: the start form creates the chief alone and the organization starts itself =============
	console.log("\n== S1 start form and start-up");
	for (const next of SIZES) {
		await open(next);
		await waitFor("!document.getElementById('startForm').hidden", "the start form");
		const form = await ev(`(() => {
			const nonText = ["hidden", "button", "submit", "reset", "checkbox", "radio", "range", "color", "file"];
			const controls = [...document.querySelectorAll("#startForm input, #startForm textarea, #startForm [contenteditable]")];
			const textEntries = controls.filter((control) => control.matches("input") ? !nonText.includes(control.type)
				: control.matches("textarea") || control.isContentEditable);
			return { textEntries: textEntries.length, rows: document.querySelector("#addOrg, #orgRows") !== null };
		})()`);
		check(`A02 ${next.width}: the start form has one text-entry control and no team rows`, form.textEntries === 1 && !form.rows, fmt(form));
		await shot("s1-start");
	}
	await open(PHONE);
	await waitFor("!document.getElementById('startForm').hidden", "the start form");
	await setValue("#startForm input[name=chief]", "하늘");
	await click("#startSubmit");
	await boardDrawn();
	const inits = (await posts()).filter((entry) => entry.body.verb === "registry.init");
	const init = inits[0];
	check("S1: 만들기 posts one registry.init with the chief's name and no team, and is accepted", inits.length === 1 && init.status === 200 && init.body.args.chief.name === "하늘" && !init.body.args.orgs?.length, fmt(init && { status: init.status, args: init.body.args }));
	const created = await get("/api/org/state");
	check("S1: the state holds the chief alone", created.exists && created.orgs.length === 0 && fmt(created.personas.map((persona) => persona.kind)) === fmt(["chief"]), fmt(created.personas.map((persona) => [persona.id, persona.kind])));

	// 나 before anything is known: an unknown routine, no profile, nothing to place.
	const meEmpty = [];
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		meEmpty.push({ width: next.width, ...(await meDrawn()) });
	}
	check("I10 me empty: at 390 and 1440 an unknown routine with empty lists draws 아직 모름 under 일과 and no routine line, 없음, the sources it has and no unplaced line, and nothing breaks", meEmpty.every((entry) => entry.owner?.routine.known === false && entry.owner.profile.preferences.length === 0 && entry.owner.profile.corrections.length === 0 && entry.owner.week.unplaced.length === 0
		&& entry.shown && entry.routine.length === 0 && entry.routineNone === "아직 모름" && entry.items.length === 0 && entry.none === "없음" && fmt(entry.sources.map((source) => source.id)) === fmt(entry.owner.sources.map((source) => source.id))
		&& entry.unplaced === null && entry.tables === 0 && entry.numeric === 0 && !entry.overflow), fmt(meEmpty.map(({ owner, ...rest }) => ({ ...rest, known: owner?.routine.known, lines: owner?.routine.lines }))));

	// Notices at any hour and as many a day as the run makes.
	await ok(main, "policy.set", { key: "nudge.quiet", value: null });
	await ok(main, "policy.set", { key: "nudge.maxPerDay", value: 1000 });
	const startupNow = async () => (await get("/api/org/state")).startup;
	const stageLine = () => ev(`(() => {
		const line = document.getElementById("startup");
		const stage = document.getElementById("startupStage");
		return { hidden: line.hidden, stage: stage?.dataset.stage ?? null, text: stage?.textContent ?? null, held: line.dataset.held ?? null,
			chip: line.querySelector("[data-held-chip]")?.textContent ?? null, resume: document.getElementById("startupResume")?.textContent ?? null };
	})()`);
	/** The stage line at both widths once the server is at that stage; ends at the desktop width. */
	async function stageAt(stage, label, scenario) {
		await until(async () => (await startupNow())?.stage === stage, `the ${stage} stage`);
		const lines = [];
		for (const next of SIZES) {
			await open(next);
			await boardDrawn();
			await waitFor(`document.getElementById("startupStage")?.dataset.stage === ${fmt(stage)}`, `the ${stage} stage line`);
			lines.push(await stageLine());
			if (scenario) await shot(scenario);
		}
		check(`A07 ${stage}: at 390 and 1440 the stage line shows ${label} without 대기 or 다시 진행`, lines.every((line) => !line.hidden && line.stage === stage && line.text === label && line.held === null && line.chip === null && line.resume === null), fmt(lines));
	}
	await stageAt("survey", "조사");

	// Held, as three fruitless rounds leave it: written once the tick has stored the state and sent the survey notice.
	const startupFile = path.join(orgDir, "office", "startup.json");
	await until(() => fs.existsSync(startupFile) && Object.keys(readJson(startupFile).noticed).length > 0, "the stored start-up state with its survey notice");
	writeJson(startupFile, { ...readJson(startupFile), held: "stalled" });
	await until(async () => (await startupNow())?.held === "stalled", "the held start-up");
	const heldLines = [];
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		heldLines.push(await stageLine());
		await shot("s1-held");
	}
	check("A07 held: at 390 and 1440 the stage line shows 조사 with the 대기 chip and 다시 진행", heldLines.every((line) => !line.hidden && line.stage === "survey" && line.text === "조사" && line.held === "stalled" && line.chip === "대기" && line.resume === "다시 진행"), fmt(heldLines));
	await open(PHONE);
	await boardDrawn();
	let mark = (await posts()).length;
	await click("#startupResume");
	await waitFor("document.getElementById('startupResume') === null", "다시 진행 leaves");
	let made = await posts(mark);
	const resumedStartup = await startupNow();
	check("A07 held: 다시 진행 posts one startup.resume and the flow is no longer held", made.length === 1 && made[0].body.verb === "startup.resume" && made[0].status === 200 && resumedStartup.held === null && resumedStartup.epoch === 2 && (await stageLine()).text === "조사", fmt({ made: made.map((entry) => [entry.body.verb, entry.status]), resumedStartup }));

	/** An onboarding docket launched before the persona's memory folder existed is finished from its own session. */
	async function finishOnboarding(personaId) {
		const onboard = dockets().find((entry) => entry.kind === "onboard" && entry.personaId === personaId && entry.state === "launched");
		const onboardSession = onboard && sessions().findLast((entry) => entry.docketId === onboard.id)?.sessionId;
		if (onboardSession) await ok(main, "docket.done", { docketId: onboard.id }, { sessionId: onboardSession });
	}
	/** The launched docket of this kind for the persona and its session, past its onboarding. */
	async function docketSession(personaId, kind, what) {
		memoryFor(personaId);
		return until(async () => {
			await finishOnboarding(personaId);
			const docket = dockets().find((entry) => entry.kind === kind && entry.personaId === personaId && entry.state === "launched");
			const session = docket && sessions().findLast((entry) => entry.docketId === docket.id)?.sessionId;
			return session ? { docket, session } : null;
		}, what);
	}
	const survey = await docketSession("chief", "survey", "the chief's survey docket launches");
	check("S1: the chief's survey docket is launched with its launch line", launches().some((line) => line.message === `org-docket ${survey.docket.id}`), survey.docket.id);
	await ok(main, "survey.report", { report: SURVEY }, { sessionId: survey.session });
	const { personaId: consultantId } = await ok(main, "consultant.hire", { name: "윤슬" }, { sessionId: survey.session });
	check("S1: the chief's consultant hire closes its survey docket", dockets().find((entry) => entry.id === survey.docket.id)?.state === "done");
	await stageAt("consult", "컨설팅");
	await open(PHONE);
	await boardDrawn();
	const consultantRow = await ev(`(() => {
		const first = document.querySelector("#peopleBody > .rows");
		const row = first?.querySelector(${fmt(`[data-id="${consultantId}"]`)});
		return row ? { kind: row.querySelector(".chip")?.textContent ?? null, fire: row.querySelector(${fmt(`[data-fire="${consultantId}"]`)}) !== null, chief: first.querySelector('[data-id="chief"]') !== null } : null;
	})()`);
	check("S1: the consultant row stands in the first roster group with the chief, as 컨설턴트, with the fire control", consultantRow?.kind === "컨설턴트" && consultantRow.fire && consultantRow.chief, fmt(consultantRow));

	const consult = await docketSession(consultantId, "consult", "the consultant's consult docket launches");
	// The owner's own preset stands in the catalog beside the app's.
	const skillsFile = path.join(orgDir, "skills.json");
	const ownPreset = { id: "qa-ops", name: "운영 확장", for: "운영 담당", skills: ["service-health-check"] };
	writeJson(skillsFile, { v: 1, presets: [ownPreset] });
	const catalog = await get("/api/org/skills");
	const presetOf = (id) => catalog.presets.find((preset) => preset.id === id);
	const proposedPlan = orgPlan("후보 목록", true);
	// One role names an app preset and one head the owner's; the other head and role name none.
	proposedPlan.teams[0].roles[0].preset = "dev";
	proposedPlan.teams[1].head.preset = ownPreset.id;
	const { proposalId: planId } = await ok(main, "plan.propose", { plan: proposedPlan }, { sessionId: consult.session });
	await stageAt("plan", "조직안");
	const planCard = `#decideBody .decision[data-family="orgplan"]`;
	const planWords = proposedPlan.teams.flatMap((team) => [
		team.name, team.head.name, ...team.roles.map((role) => role.name),
		...team.finalGoals, ...team.goals.map((goal) => goal.title),
	]);
	const planPeople = proposedPlan.teams.flatMap((team) => [team.head.id, ...team.roles.map((role) => role.id)]);
	// The card names a preset by the catalog's name once the page has read the catalog.
	const presetsNamed = () => waitFor(`document.querySelector(${fmt(`${planCard} [data-plan-preset="dev"]`)})?.textContent.includes(${fmt(presetOf("dev").name)})`, "the preset names on the plan card");
	const planDrawn = [];
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await waitFor(`document.querySelector(${fmt(planCard)}) !== null`, "the organization plan card");
		await presetsNamed();
		planDrawn.push(await ev(`(() => {
			const card = document.querySelector(${fmt(planCard)});
			const ids = (attr, key) => [...card.querySelectorAll("[" + attr + "]")].map((node) => node.dataset[key]);
			return { width: innerWidth, missingWords: ${fmt(planWords)}.filter((word) => !card.textContent.includes(word)),
				teams: ids("data-plan-team", "planTeam"), people: ids("data-plan-person", "planPerson"),
				goals: [...card.querySelectorAll("[data-plan-goal]")].map((node) => [node.dataset.planGoal, node.parentElement.closest("[data-plan-goal]")?.dataset.planGoal ?? null]),
				placeholder: card.querySelector("[data-decision-text]").placeholder, overflow: document.documentElement.scrollWidth > innerWidth };
		})()`));
		// A goal's own line, without the goals listed under it.
		planDrawn.at(-1).ownTime = await ev(`[...document.querySelectorAll(${fmt(`${planCard} [data-plan-goal]`)})].map((node) => {
			const own = node.cloneNode(true);
			own.querySelector(".goal-tree")?.remove();
			return [node.dataset.planGoal, own.textContent];
		}).filter(([, line]) => line.includes("내 시간"))`);
		planDrawn.at(-1).presets = await ev(`[...document.querySelectorAll(${fmt(`${planCard} [data-plan-person]`)})].map((node) => [node.dataset.planPerson, node.querySelector("[data-plan-preset]")?.textContent ?? null])`);
		await shot("s1-plan");
		await shot("skills-plan", planCard);
	}
	check("plan preset: at 390 and 1440 the plan card shows 프리셋 with the name /api/org/skills gives for every person: the plan's preset on the role and the head it gives one, the kind's (리더 head, 담당자 common) on the other two",
		presetOf("dev").name !== "dev" && planDrawn.every((entry) => fmt(entry.presets) === fmt([["head-1", ` · 프리셋 ${presetOf("head").name}`], ["plan-role-1", ` · 프리셋 ${presetOf("dev").name}`], ["head-2", ` · 프리셋 ${ownPreset.name}`], ["plan-role-2", ` · 프리셋 ${presetOf("common").name}`]])), fmt(planDrawn.map((entry) => entry.presets)));
	check("I10 plan minutes: at 390 and 1440 the organization-plan card shows 내 시간 30분 on its week goal only", planDrawn.every((entry) => entry.ownTime.length === 1 && entry.ownTime[0][0] === "w-2" && entry.ownTime[0][1].includes("내 시간 30분")), fmt(planDrawn.map((entry) => entry.ownTime)));
	check("D03: at 390 and 1440 the plan card lists every team, person and final goal, with each structured goal under its parent",
		fmt(planDrawn.map((entry) => entry.width)) === fmt([390, 1440])
		&& planDrawn.every((entry) => entry.missingWords.length === 0 && fmt(entry.teams) === fmt(["org-1", "org-2"]) && fmt(entry.people) === fmt(planPeople)
			&& fmt(entry.goals) === fmt([["y-1", null], ["q-2", null], ["m-2", "q-2"], ["w-2", "m-2"]]) && entry.placeholder === "수정 요청 내용" && !entry.overflow), fmt(planDrawn));
	const direct = await cmd(main, "proposal.answer", { proposalId: planId, revision: 1, choice: "accept", via: "screen" });
	check("D04: proposal.answer without a confirm token is needs_tap", direct.body.code === "needs_tap", fmt(direct.body));

	// The owner's preset leaves the catalog while the card that names it waits.
	writeJson(skillsFile, { v: 1 });
	const lostFromCatalog = !(await get("/api/org/skills")).presets.some((preset) => preset.id === ownPreset.id);
	const lost = [];
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await presetsNamed();
		lost.push(await ev(`document.querySelector(${fmt(`${planCard} [data-plan-person="head-2"] [data-plan-preset]`)})?.textContent ?? null`));
	}
	check("plan preset: at 390 and 1440 a preset the catalog no longer has shows its id", lostFromCatalog && lost.length === 2 && lost.every((text) => text === ` · 프리셋 ${ownPreset.id}`), fmt({ lostFromCatalog, lost }));
	writeJson(skillsFile, { v: 1, presets: [ownPreset] });

	await open(PHONE);
	await boardDrawn();
	mark = (await posts()).length;
	await click(`${planCard} [data-choice="revise"]`);
	const guard = await ev(`document.activeElement === document.querySelector(${fmt(`${planCard} [data-decision-text]`)})`);
	check("revise guard: 수정 요청 with an empty field sends nothing and focuses the field", guard && (await posts(mark)).length === 0, fmt({ guard, made: (await posts(mark)).length }));
	const ownerText = "사업팀 주간 목표를 더 구체적으로";
	await setValue(`${planCard} [data-decision-text]`, ownerText);
	await click(`${planCard} [data-choice="revise"]`);
	await waitFor(`document.querySelector(${fmt(planCard)}) === null`, "the revised card leaves");
	made = await posts(mark);
	const revising = (await get("/api/org/proposals")).items.find((entry) => entry.id === planId);
	check("revise: 수정 요청 with text grants and sends the text, and the plan goes back to the consultant", made.length === 2 && made[0].url === "/api/org/confirm" && made[0].body.choice === "revise" && made[0].body.text === ownerText && made[1].body.confirm === made[0].answer.token && made[1].status === 200 && revising.state === "revising", fmt({ made: made.map((entry) => [entry.url, entry.body.verb, entry.status]), state: revising.state }));
	const revise = await docketSession(consultantId, "revise", "the consultant's revise docket launches");
	// Keep the accepted revision head-only for the onboarding and hire scenarios below.
	await ok(main, "plan.propose", { plan: orgPlan("후보 열 곳 연락") }, { sessionId: revise.session });
	await stageAt("plan", "조직안");

	// A card still showing revision 1 is tapped after revision 2 arrived.
	await open(PHONE);
	await boardDrawn();
	await waitFor(`document.querySelector(${fmt(planCard)})?.dataset.revision === "2"`, "revision 2 on the card");
	await ev(`(() => { document.querySelector(${fmt(planCard)}).dataset.revision = "1"; return true; })()`);
	mark = (await posts()).length;
	await click(`${planCard} [data-choice="accept"]`);
	await waitFor(`document.querySelector(${fmt(`${planCard} .status[data-code]`)}) !== null`, "the stale refusal on the card");
	made = await posts(mark);
	const staleLine = await ev(`document.querySelector(${fmt(`${planCard} .status[data-code]`)}).dataset.code`);
	check("stale tap: accept on a card of revision 1 is refused stale_revision, nothing is answered and no team is made", made.length === 1 && made[0].url === "/api/org/confirm" && made[0].status === 409 && made[0].answer.code === "stale_revision" && staleLine === "stale_revision" && (await get("/api/org/state")).orgs.length === 0, fmt({ made: made.map((entry) => [entry.url, entry.status, entry.answer?.code]), staleLine }));

	await open(PHONE);
	await boardDrawn();
	await waitFor(`document.querySelector(${fmt(planCard)})?.dataset.revision === "2" && document.querySelector(${fmt(planCard)}).textContent.includes("후보 열 곳 연락")`, "revision 2 drawn");
	mark = (await posts()).length;
	await click(`${planCard} [data-choice="accept"]`);
	await waitFor(`document.querySelector(${fmt(planCard)}) === null`, "the accepted card leaves");
	made = await posts(mark);
	check("D05: 승인 posts one grant and one proposal.answer with its token, accepted", made.length === 2 && made[0].url === "/api/org/confirm" && made[0].body.revision === 2 && made[1].body.verb === "proposal.answer" && made[1].body.confirm === made[0].answer.token && made[1].status === 200, fmt(made.map((entry) => [entry.url, entry.body.verb, entry.status])));
	// The heads the plan made get their memory, so no onboarding session of theirs holds a launch slot.
	for (const id of ["head-1", "head-2"]) {
		memoryFor(id);
		await until(async () => {
			await finishOnboarding(id);
			return !dockets().some((entry) => entry.kind === "onboard" && entry.personaId === id && (entry.state === "queued" || entry.state === "launched"));
		}, `no open onboarding of ${id}`);
	}
	const createdOrgs = await get("/api/org/state");
	check("D05: the state holds both teams of the plan and their heads", fmt(createdOrgs.orgs.map((org) => [org.id, org.name, org.headId])) === fmt([["org-1", "제품", "head-1"], ["org-2", "사업", "head-2"]]) && fmt(createdOrgs.personas.map((persona) => persona.kind)) === fmt(["chief", "head", "head"]), fmt({ orgs: createdOrgs.orgs.map((org) => org.id), personas: createdOrgs.personas.map((persona) => [persona.id, persona.kind]) }));
	await stageAt("done", "끝", "s1-done");

	// ===== E05: a team block renames and removes its team ============================================
	console.log("\n== E05 team block");
	await ok(main, "team.add", { id: "org-3", name: "지원", head: { id: "head-3", name: "누리" } });
	const sea = await ok(main, "persona.hire", { org: "org-3", name: "바다", job: "응대", budget: 25 });
	const teamBlock = '#orgsBody [data-org="org-3"]';
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await shot("e5");
	}
	await open(PHONE);
	await boardDrawn();
	const teamButtons = await ev(`[...document.querySelectorAll(${fmt(`${teamBlock} [data-team-rename], ${teamBlock} [data-team-remove]`)})].map((node) => node.textContent)`);
	check("E05: a local team block has 이름 바꾸기 and 없애기", fmt(teamButtons) === fmt(["이름 바꾸기", "없애기"]), fmt(teamButtons));
	mark = (await posts()).length;
	await click(`${teamBlock} [data-team-rename]`);
	await waitFor("document.querySelector('dialog[open] [name=name]')?.value === '지원'", "the team rename sheet");
	await setValue("dialog[open] [name=name]", "고객 지원");
	await click("dialog[open] [type=submit]");
	await waitFor(`!document.querySelector("dialog[open]") && document.querySelector(${fmt(`${teamBlock} h3`)}).textContent === "고객 지원"`, "the renamed team block");
	const renames = (await posts(mark)).filter((entry) => entry.body.verb === "team.rename");
	const teamCharter = path.join(orgDir, "org-3", "AGENTS.md");
	await until(() => fs.readFileSync(teamCharter, "utf8").includes("고객 지원"), "the renamed team charter", 5000).catch(() => false);
	check("E05: 이름 바꾸기 sends one team.rename and the block and the team charter show the new name", renames.length === 1 && renames[0].status === 200 && fmt(renames[0].body.args) === fmt({ org: "org-3", name: "고객 지원" }) && fs.readFileSync(teamCharter, "utf8").includes("고객 지원"), fmt(renames.map((entry) => [entry.status, entry.body.args])));
	mark = (await posts()).length;
	await click(`${teamBlock} [data-team-remove]`);
	check("E05: 없애기 asks inside the block, not in a dialog", await ev(`document.querySelector(${fmt(`${teamBlock} [data-team-remove-confirm]`)})?.textContent === "없애기" && !document.querySelector("dialog[open]")`));
	await click(`${teamBlock} [data-team-remove-confirm]`);
	await waitFor(`document.querySelector(${fmt(`${teamBlock} [data-team-status][data-code]`)}) !== null`, "the busy line of the team");
	const busyLine = await ev(`document.querySelector(${fmt(`${teamBlock} [data-team-status]`)}).textContent`);
	made = await posts(mark);
	check("E05: removing a team with an active role is refused busy and its status line names the role", made.length === 1 && made[0].body.verb === "team.remove" && made[0].status === 409 && made[0].answer.code === "busy" && busyLine.includes(sea.personaId) && (await get("/api/org/state")).orgs.length === 3, fmt({ made: made.map((entry) => [entry.body.verb, entry.status, entry.answer?.code]), busyLine }));
	for (const next of SIZES) {
		await resize(next);
		await shot("e5-busy", teamBlock);
	}
	await resize(PHONE);
	await ok(main, "persona.fire", { personaId: sea.personaId });
	await open(PHONE);
	await boardDrawn();
	mark = (await posts()).length;
	await click(`${teamBlock} [data-team-remove]`);
	await click(`${teamBlock} [data-team-remove-confirm]`);
	await waitFor(`document.querySelector(${fmt(teamBlock)}) === null`, "the removed team block leaves");
	made = await posts(mark);
	const afterRemove = await get("/api/org/state");
	check("E05: confirming 없애기 sends one team.remove; the block is gone, two teams remain and the head is off the roster", made.length === 1 && made[0].body.verb === "team.remove" && fmt(made[0].body.args) === fmt({ org: "org-3" }) && made[0].status === 200 && afterRemove.orgs.length === 2 && !afterRemove.personas.some((persona) => persona.id === "head-3") && !(await exists('#peopleBody [data-id="head-3"]')), fmt({ made: made.map((entry) => [entry.body.verb, entry.status]), orgs: afterRemove.orgs.map((org) => org.id) }));

	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		const titles = await ev("[...document.querySelectorAll('#board .sec > .sec-head h2')].map((node) => node.textContent)");
		check(`S1 ${next.width}: the seven sections appear`, fmt(titles) === fmt(SECTION_TITLES), fmt(titles));
		await shot("s1");
	}

	// Every seeded persona has its memory.
	for (const id of ["chief", "head-1", "head-2"]) memoryFor(id);

	// Empty teams can set a goal and the owner can add and remove a role.
	await open(PHONE);
	await boardDrawn();
	check("A: the heading says 팀 2개", await ev("document.querySelector('#orgsTitle').textContent === '팀' && document.querySelector('#orgsSum').textContent === '2개'"));
	check("A: roster uses 총괄 and 리더", await ev("/총괄/.test(document.querySelector('#peopleBody').textContent) && /리더/.test(document.querySelector('#peopleBody').textContent)"));
	check("D: hire is present; the old structure actions and status badges do not render", await ev("document.querySelector('#hire').textContent === '채용' && !document.querySelector('#changes, [data-retire], [data-links]') && !/퇴임|승계|활동 중|내보냄/.test(document.querySelector('#board').textContent)"));
	// The form at both widths; at the phone width it stays open for the hire that follows.
	const presetField = [];
	for (const next of [DESK, PHONE]) {
		await open(next);
		await boardDrawn();
		await waitFor("!document.getElementById('hire').disabled", "채용 takes a press");
		await click("#hire");
		presetField.push(await ev(`(() => {
			const select = document.querySelector("dialog[open] select[name=preset]");
			return { width: innerWidth, labels: [...document.querySelectorAll("dialog[open] .label")].map((node) => node.textContent),
				options: select ? [...select.options].map((option) => [option.value, option.textContent]) : null,
				value: select?.value ?? null, chosen: select?.selectedOptions[0]?.textContent ?? null, overflow: document.documentElement.scrollWidth > innerWidth };
		})()`));
		// The sheet is fixed: at the top of the page its box is where the picture is cut.
		await ev("(() => { scrollTo(0, 0); return true; })()");
		await shot("skills-hire", "dialog[open]");
		if (next === DESK) await click("dialog[open] button[type=button]");
	}
	check("hire preset: at 390 and 1440 the form ends with 프리셋, listing every preset of /api/org/skills by its name with 공통 chosen",
		presetField.length === 2 && presetField.every((entry) => entry.labels.at(-1) === "프리셋" && fmt(entry.options) === fmt(catalog.presets.map(({ id, name }) => [id, name])) && entry.options.some(([id]) => id === ownPreset.id)
			&& entry.value === "common" && entry.chosen === "공통" && !entry.overflow), fmt(presetField));
	check("Hire opens the local team and model form with a $25 weekly default", await ev("document.querySelector('dialog[open] h2').textContent === '채용' && document.querySelector('dialog[open] select[name=org]').options.length === 2 && document.querySelector('dialog[open] select[name=model]').options.length > 1 && document.querySelector('dialog[open] [name=budget]').value === '25'"));
	await setValue("dialog[open] [name=org]", "org-2");
	await setValue("dialog[open] [name=name]", "새나");
	await setValue("dialog[open] [name=job]", "문서 확인");
	await setValue("dialog[open] [name=thinking]", "xhigh");
	await click("dialog[open] [type=submit]");
	await waitFor("!document.querySelector('dialog[open]') && document.querySelector('#peopleBody').textContent.includes('새나')", "the hired roster row");
	const hired = (await get("/api/org/state")).personas.find(({ name }) => name === "새나");
	check("Hire posts the form, adds one role in the selected team and writes the charter", hired?.org === "org-2" && hired.kind === "role" && hired.thinking === "xhigh" && hired.budget.usd === 25 && fs.readFileSync(path.join(hired.home, "AGENTS.md"), "utf8").includes("문서 확인"));
	const hirePost = (await posts()).find(({ body }) => body.verb === "persona.hire");
	check("hire preset: 채용 with 프리셋 untouched sends preset common and the role starts with the skills of 공통", hirePost?.status === 200 && hirePost.body.args.preset === "common" && fmt(hired?.skills) === fmt(presetOf("common").skills), fmt({ args: hirePost?.body.args, skills: hired?.skills }));
	const fireRow = `#peopleBody [data-id="${hired.id}"]`;
	await click(`${fireRow} summary`);
	await click(`${fireRow} [data-fire]`);
	check("Fire asks for confirmation inside the expanded row, not a dialog", await ev(`document.querySelector(${fmt(`${fireRow}[open] [data-fire-confirm]`)})?.textContent === '해고' && !document.querySelector('dialog[open]')`));
	await click(`${fireRow} [data-fire-cancel]`);
	check("Cancelling does not send a fire command", !(await posts()).some(({ body }) => body.verb === "persona.fire"));
	await click(`${fireRow} [data-fire]`);
	await click(`${fireRow} [data-fire-confirm]`);
	await waitFor(`!document.querySelector(${fmt(fireRow)})`, "the fired role leaving the roster");
	const firePost = (await posts()).find(({ body }) => body.verb === "persona.fire");
	check("Confirm fires exactly the selected role and leaves its home", firePost?.status === 200 && firePost.body.args.personaId === hired.id && !(await personaById(hired.id)) && fs.existsSync(path.join(hired.home, "AGENTS.md")));

	// A role hired with a chosen preset, and the 스킬 line of every roster row.
	console.log("\n== skills in the roster");
	await open(DESK);
	await boardDrawn();
	await waitFor("!document.getElementById('hire').disabled", "채용 takes a press");
	await click("#hire");
	await setValue("dialog[open] [name=org]", "org-1");
	await setValue("dialog[open] [name=name]", "다솜");
	await setValue("dialog[open] [name=job]", "화면 개발");
	await setValue("dialog[open] [name=preset]", "dev");
	await click("dialog[open] [type=submit]");
	await waitFor("!document.querySelector('dialog[open]') && document.querySelector('#peopleBody').textContent.includes('다솜')", "the roster row of the second hire");
	const devPost = (await posts()).find(({ body }) => body.verb === "persona.hire");
	const dasom = (await get("/api/org/state")).personas.find(({ name }) => name === "다솜");
	check("hire preset: choosing 개발 sends preset dev and the role starts with the skills of that preset", devPost?.status === 200 && devPost.body.args.preset === "dev" && dasom?.org === "org-1" && fmt(dasom.skills) === fmt(presetOf("dev").skills), fmt({ args: devPost?.body.args, skills: dasom?.skills }));
	const skillRow = `#peopleBody [data-id="${dasom.id}"]`;
	const byId = ([left], [right]) => left.localeCompare(right);
	const roster = (await get("/api/org/state")).personas.filter((persona) => persona.state === "active");
	const rosterSkills = roster.map((persona) => [persona.id, "스킬", persona.skills.join(", ")]).sort(byId);
	const skillLines = [];
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await click(`${skillRow} summary`);
		skillLines.push(await ev(`(() => {
			const shown = document.querySelector(${fmt(`${skillRow}[open] [data-skills] dd`)});
			// A name drawn on one line is one piece of text.
			const pieces = (name) => {
				const range = document.createRange();
				range.selectNodeContents(name);
				return range.getClientRects().length;
			};
			return {
				width: innerWidth,
				rows: [...document.querySelectorAll("#peopleBody .person")].map((row) => [row.dataset.id, row.querySelector(".detail [data-skills] dt")?.textContent ?? null, row.querySelector(".detail [data-skills] dd")?.textContent ?? null]),
				shown: shown ? shown.getBoundingClientRect().height > 0 : false,
				pieces: shown ? [...shown.querySelectorAll(".skills > span")].map(pieces) : [],
				overflow: document.documentElement.scrollWidth > innerWidth,
			};
		})()`));
		await shot("skills-row", skillRow);
	}
	check("skills row: at 390 and 1440 every 담당자 row (총괄, 리더, a role) has a 스킬 line listing the persona's skills of the state, comma separated; the expanded row shows it with every name whole on one line, and nothing overflows sideways",
		["chief", "head", "role"].every((kind) => roster.some((persona) => persona.kind === kind)) && rosterSkills.every(([, , text]) => text !== "")
			&& skillLines.length === 2 && skillLines.every((entry) => fmt(entry.rows.sort(byId)) === fmt(rosterSkills) && entry.shown
				&& entry.pieces.length === dasom.skills.length && entry.pieces.every((count) => count === 1) && !entry.overflow), fmt({ rosterSkills, skillLines }));
	// The same role with every skill taken away; the last page is the phone's, as the steps below expect.
	await ok(main, "persona.skills", { personaId: dasom.id, preset: ownPreset.id });
	await ok(main, "persona.skills", { personaId: dasom.id, remove: ownPreset.skills[0] });
	const emptied = [];
	for (const next of [DESK, PHONE]) {
		await open(next);
		await boardDrawn();
		emptied.push(await ev(`document.querySelector(${fmt(`${skillRow} [data-skills] dd`)})?.textContent ?? null`));
	}
	check("skills row: at 390 and 1440 a persona left without a skill shows 없음", (await personaById(dasom.id)).skills.length === 0 && emptied.length === 2 && emptied.every((text) => text === "없음"), fmt(emptied));
	await ok(main, "persona.fire", { personaId: dasom.id });

	await click('[data-goal-setup="org-1"]');
	check("B: setup opens the selected team's form", await ev("document.querySelector('dialog[open] h2').textContent === '제품 목표 설정'"));
	await setValue('dialog[open] [name=title]', '분기 출시');
	await click('dialog[open] [type=submit]');
	await waitFor("document.querySelector('[data-org=org-1] [data-goal]') !== null", "new quarterly goal");
	check("B: saving targets only the selected team", (await get("/api/org/state")).orgs.find(({ id }) => id === "org-1").goals.some(({ title }) => title === "분기 출시"));
	const minseo = "role-1";
	seedPersona(orgDir, { id: minseo, org: "org-1", name: "민서", role: "프론트엔드" });
	await open(PHONE);
	await boardDrawn();
	const personRow = (id) => ev(`(() => { const row = document.querySelector('#peopleBody [data-id="${id}"]'); if (!row) return null; return { name: row.querySelector('.title').textContent, role: row.querySelector('[data-role]')?.textContent ?? null, effort: row.querySelector('.meta').textContent, first: row.querySelector('[data-first-run]') !== null, links: row.querySelector('[data-links]')?.textContent ?? null, state: row.dataset.state }; })()`);
	const fresh = await personRow(minseo);
	check("S3: the row shows the name, the role, the effort and 첫 가동 대기 while its memory folder does not exist", fresh.name === "민서" && fresh.role === "프론트엔드" && fresh.effort.endsWith("기본 모델 · high") && fresh.first && (await personaById(minseo)).memoryReady === false, fmt(fresh));
	for (const next of SIZES) {
		await resize(next);
		await shot("s3");
	}
	memoryFor(minseo);
	await open(PHONE);
	await boardDrawn();
	check("S3: once its memory folder exists the row no longer shows 첫 가동 대기", (await personRow(minseo)).first === false && (await personaById(minseo)).memoryReady === true);

	// Seed the other personas of the run, each with its memory.
	const team = [
		["role-2", "org-1", "도윤", "백엔드"],
		["role-3", "org-2", "하람", "영업"],
		["role-4", "org-2", "가온", "영업"],
		["role-5", "org-2", "나래", "문서"],
		["role-6", "org-2", "다온", "문서"],
		["role-7", "org-2", "보라", "운영"],
	];
	for (const [id, org, name, role] of team) {
		seedPersona(orgDir, { id, org, name, role, mission: `${role}을 맡습니다`, owns: [role] });
		memoryFor(id);
	}

	// ===== S10: a done report not yet heard ==========================================================
	console.log("\n== S10 unheard report");
	const typo = await work("민서", minseo, "head-1", "가입 화면 오타 고치기", report("오타 세 곳을 고쳤습니다."));
	await until(async () => (await item(typo.workId)).state === "done", "the report item is done");
	const notices = async (workId) => {
		const res = await fetch(`${A}/api/threads/_notices`);
		if (!res.ok) return [];
		return (await res.json()).items.filter((entry) => JSON.stringify(entry).includes(`/org#${workId}`));
	};
	await until(async () => (await notices(typo.workId)).length > 0, "the report notice");
	await open(PHONE);
	await boardDrawn();
	const unheardRow = await ev(`(() => { const row = document.querySelector('#workBody [data-id="${typo.workId}"]'); return { unheard: row.hasAttribute('data-unheard'), dot: row.querySelector('.dot') !== null, groupOpen: row.closest('details.group').open }; })()`);
	check("S10: the done report not yet heard is marked as new in an open group", unheardRow.unheard && unheardRow.dot && unheardRow.groupOpen, fmt(unheardRow));
	check("S10: the report produced exactly one notice", (await notices(typo.workId)).length === 1, String((await notices(typo.workId)).length));
	for (const next of SIZES) {
		await resize(next);
		await shot("s10");
	}
	await resize(PHONE);
	mark = (await posts()).length;
	await click(`#workBody [data-id="${typo.workId}"] > summary`);
	await until(async () => (await item(typo.workId)).heardAt !== null, "the report is heard");
	await waitFor(`!document.querySelector('#workBody [data-id="${typo.workId}"]').hasAttribute('data-unheard')`, "the new mark leaves");
	const heard = (await posts(mark)).filter((entry) => entry.body.verb === "work.heard");
	check("S10: opening its row sends work.heard once and marks it heard", heard.length === 1 && heard[0].status === 200 && heard[0].body.args.workId === typo.workId, fmt(heard.map((entry) => entry.status)));

	// ===== S4: waiting decisions, an answer by tap and one that needs the confirm sheet ===============
	console.log("\n== S4 decisions");
	const decision = await work("보라", "role-7", "head-2", "서버 응답 줄이기", report("서버가 한 대라 느립니다.", [
		ask("notice", "점검 공지를 올릴까요?", [["공지 올리기", "고객이 미리 압니다", true, "continue"], ["올리지 않기", "조용히 진행합니다", false, "finish"]], "plain"),
		ask("server", "서버를 한 대 더 살까요?", [["한 대 더 사기", "월 40달러가 더 듭니다", true, "continue"], ["지금 그대로", "응답이 느린 채로 둡니다", false, "finish"]], "spend"),
	]));
	const asksOf = async (workId) => (await get("/api/org/proposals")).items.filter((proposal) => proposal.family === "ask" && proposal.workId === workId);
	const pair = await until(async () => {
		const list = await asksOf(decision.workId);
		return list.length === 2 ? list : null;
	}, "two ask proposals");
	// The sweep after the check shows one of them; its first showing is moved three hours back.
	const shownOne = await until(async () => (await asksOf(decision.workId)).find((proposal) => proposal.revisions.some((revision) => revision.shown.length > 0)), "a shown ask");
	const proposalFile = path.join(orgDir, "proposals", `${shownOne.id}.json`);
	const backdated = readJson(proposalFile);
	backdated.revisions.find((revision) => revision.shown.length > 0).shown[0].at = Date.now() - 3 * HOUR;
	writeJson(proposalFile, backdated);
	const plain = pair.find((proposal) => proposal.effect.kind === "plain");
	const tap = pair.find((proposal) => proposal.effect.kind === "spend");
	await open(PHONE);
	await boardDrawn();
	const waitingState = await get("/api/org/state");
	const sum = await ev("({ count: document.getElementById('decideCount').textContent, sum: document.getElementById('decideSum').textContent, cards: document.querySelectorAll('#decideBody .decision').length })");
	check("S4: 내 결정 shows the number of waiting decisions and the oldest wait", sum.count === "2" && sum.cards === 2 && sum.sum === "2건 · 가장 오래 3시간" && waitingState.oldestWaitMs >= 3 * HOUR && waitingState.oldestWaitMs < 4 * HOUR, fmt({ sum, oldestWaitMs: waitingState.oldestWaitMs }));
	for (const next of SIZES) {
		await resize(next);
		await shot("s4");
	}
	await resize(PHONE);
	mark = (await posts()).length;
	await click(`#decideBody [data-id="${plain.id}"] .opt[data-choice="continue"]`);
	await waitFor(`document.getElementById(${fmt(plain.id)}) === null`, "the answered card leaves");
	made = await posts(mark);
	const plainNow = (await get("/api/org/proposals")).items.find((proposal) => proposal.id === plain.id);
	check("S4: every listed option obtains a grant for the shown revision and records exactly its value", made.length === 2 && made[0].url === "/api/org/confirm" && made[0].body.choice === "continue" && made[1].body.confirm === made[0].answer.token && made[1].body.args.revision === made[0].body.revision && made[1].status === 200 && plainNow.state === "accepted" && plainNow.answers.length === 1 && plainNow.answers[0].choice === "continue", fmt({ posts: made.map((entry) => [entry.url, entry.body.verb, entry.status]), answers: plainNow.answers }));
	mark = (await posts()).length;
	await click(`#decideBody [data-id="${tap.id}"] .opt[data-choice="continue"]`);
	await waitFor("document.getElementById('confirmSheet').open", "the confirm sheet");
	made = await posts(mark);
	const stillOpen = (await get("/api/org/proposals")).items.find((proposal) => proposal.id === tap.id);
	check("S4: a spend option opens the warning sheet without sending a command or grant", made.length === 0 && stillOpen.state === "open", fmt(made.map((entry) => [entry.url, entry.status, entry.answer?.code])));
	await click("#confirmOk");
	await waitFor(`document.getElementById(${fmt(tap.id)}) === null`, "the confirmed card leaves");
	made = await posts(mark);
	const tapNow = (await get("/api/org/proposals")).items.find((proposal) => proposal.id === tap.id);
	check(
		"S4: accepting the sheet asks a token for that choice and the answer with it is accepted as a screen tap",
		made.length === 2 && made[0].url === "/api/org/confirm" && made[0].body.choice === "continue" && made[1].body.confirm === made[0].answer.token && made[1].body.args.revision === made[0].body.revision && made[1].status === 200 && tapNow.state === "accepted" && tapNow.answers.at(-1).via === "screen",
		fmt(made.map((entry) => [entry.url, entry.status])),
	);
	const textWork = await work("보라", "role-7", "head-2", "날짜 묻기", report("날짜를 정해 주세요.", [ask("date", "Which date works?", [], "plain")]));
	const textProposal = await until(async () => (await asksOf(textWork.workId))[0], "optionless proposal");
	await open(PHONE);
	await boardDrawn();
	const textCard = `#decideBody [data-id="${textProposal.id}"]`;
	const text = "Tuesday 15:30";
	check("F: board cards have dictation and no Later", await exists(`${textCard} [data-dictate]`) && !(await exists(`${textCard} [data-later]`)));
	const dictationMark = (await posts()).length;
	await click(`${textCard} [data-dictate]`);
	await ev(`(() => { const result = [{ transcript: ${fmt(text)} }]; result.isFinal = true; const r = window.__dictation; r.onresult({ resultIndex: 0, results: [result] }); r.onend(); })()`);
	check("F: board dictation fills the field without posting", await ev(`document.querySelector(${fmt(`${textCard} [data-decision-text]`)}).value`) === text && (await posts(dictationMark)).length === 0);
	await shot("s4-text");
	mark = (await posts()).length;
	await click(`${textCard} [data-text-answer]`);
	await waitFor(`!document.querySelector(${fmt(textCard)})`, "text decision removed");
	const textPosts = await posts(mark);
	const textResult = (await item(textWork.workId)).answers[0];
	check("S4: the optionless card grants and records the exact text of the explicit answer", textPosts[0]?.url === "/api/org/confirm" && textPosts[0].body.text === text && textPosts[1]?.body.args.revision === textPosts[0].body.revision && textResult?.text === text && textResult.choice === null && textResult.via === "screen", fmt({ textPosts, textResult }));

	const budgetFile = readJson(path.join(orgDir, "registry.json"));
	const budgetOrg = budgetFile.orgs.find(({ id }) => id === "org-2");
	const capOptions = (usd) => [{ value: "raise", label: "한도 적용", args: { id: budgetOrg.id, usd } }];
	const budget = (id, usd, supersedes) => ({
		v: 1, id, family: "budget", org: budgetOrg.id, workId: null, subject: { type: "budget", id: budgetOrg.id }, supersedes, question: "주간 한도를 바꿀까요?",
		options: capOptions(usd), effect: { kind: "spend", reversible: "yes", withinGoal: true, withinBudget: false },
		class: "owner", asked: "owner", state: "open", revisions: [{ n: 1, form: "full", text: `$${usd}`, speakable: "", shown: [] }],
		silence: { guess: "unknown", signals: [] }, nextAt: null, answers: [],
	});
	const previous = budget("p-000000-qacap1", 50);
	const { id: budgetId, ...newer } = budget("p-000000-qacap2", 25, previous.id);
	writeJson(path.join(orgDir, "proposals", `${previous.id}.json`), { ...previous, state: "superseded" });
	writeJson(path.join(orgDir, "proposals", `${budgetId}.json`), { ...newer, id: budgetId });
	await ok(main, "proposal.revise", { proposalId: budgetId, form: "full", text: "새 $25 한도" }, { sessionId: textWork.headSession });
	await open(PHONE);
	await boardDrawn();
	const budgetButton = `[data-id="${budgetId}"] [data-choice="raise"]`;
	const displayed = await ev(`document.querySelector(${fmt(budgetButton)})?.textContent`);
	await shot("s4-revised-budget");
	await click(budgetButton);
	await waitFor("document.getElementById('confirmSheet').open", "the revised budget confirm sheet");
	await click("#confirmOk");
	await waitFor(`document.getElementById(${fmt(budgetId)}) === null`, "the revised budget card leaves");
	const stored = readJson(path.join(orgDir, "registry.json")).orgs.find(({ id }) => id === budgetOrg.id).budget.usd;
	check("S4: tapping the replacement budget stores its $25 cap, not the superseded $50", displayed?.includes("$25") && budgetOrg.budget.usd !== 25 && stored === 25, fmt({ displayed, stored }));
	await ok(main, "budget.set", { id: budgetOrg.id, usd: budgetOrg.budget.usd });

	// ===== S9: a report with two asks =================================================================
	console.log("\n== S9 two asks");
	const twoAsks = await work("보라", "role-7", "head-2", "안내 문구 다듬기", report("문구 초안을 만들었습니다.", [
		ask("tone", "안내 문구를 짧게 바꿀까요?", [["짧게 바꾸기", "읽기 쉬워집니다", true, "continue"], ["그대로 두기", "지금과 같습니다", false, "finish"]], "plain"),
		ask("color", "버튼 색을 바꿀까요?", [["파란색", "눈에 잘 띕니다", true, "continue"], ["회색 유지", "지금과 같습니다", false, "finish"]], "plain"),
	]));
	const [first, second] = await until(async () => {
		const list = await asksOf(twoAsks.workId);
		return list.length === 2 ? list : null;
	}, "two ask proposals of S9");
	const ordersOf = (workId) => launches().filter((line) => line.message === `org-order ${workId}`);
	const baseline = ordersOf(twoAsks.workId).length;
	await open(PHONE);
	await boardDrawn();
	await shot("s9");
	await resize(DESK);
	await shot("s9");
	await resize(PHONE);
	const answerOn = async (proposal) => {
		const choice = proposal.options.find((option) => option.rec).value;
		await click(`#decideBody [data-id="${proposal.id}"] .opt[data-choice="${choice}"]`);
		await waitFor(`document.getElementById(${fmt(proposal.id)}) === null`, `the card of ${proposal.id} leaves`);
		await until(async () => (await get("/api/org/proposals")).items.find((entry) => entry.id === proposal.id).state === "accepted", `${proposal.id} accepted`);
	};
	await answerOn(first);
	await tickRan();
	const afterFirst = await item(twoAsks.workId);
	check("S9: after the first answer and a tick that started after it, the item is still in decide and the launch sink holds no new line for it", afterFirst.state === "decide" && afterFirst.answers.length === 1 && ordersOf(twoAsks.workId).length === baseline, fmt({ state: afterFirst.state, answers: afterFirst.answers.length, lines: ordersOf(twoAsks.workId).length - baseline }));
	await answerOn(second);
	await until(() => ordersOf(twoAsks.workId).length > baseline, "the resume line of the assignee");
	await tickRan();
	const afterSecond = await item(twoAsks.workId);
	const resumed = ordersOf(twoAsks.workId).slice(baseline);
	check("S9: after the second answer the item is assigned with both answers", afterSecond.state === "assigned" && afterSecond.answers.length === 2 && fmt(afterSecond.answers.map((entry) => entry.choice).sort()) === fmt(["continue", "continue"]), fmt({ state: afterSecond.state, answers: afterSecond.answers.map((entry) => entry.choice) }));
	check("S9: after one more tick the launch sink still has exactly one resume line, for the assignee's session", resumed.length === 1 && resumed[0].resume === true && resumed[0].sessionId === twoAsks.session && resumed[0].cwd === (await personaById("role-7")).home, fmt(resumed));

	// ===== S12: goals by period and the rank they give ================================================
	console.log("\n== S12 goals");
	for (const [id, period, weight, title] of [["g-year", "year", 5, "유료 고객 백 곳"], ["g-quarter", "quarter", 4, "결제 붙이기"], ["g-month", "month", 3, "온보딩 다듬기"], ["g-week", "week", 2, "가입 화면 고치기"]]) {
		await ok(main, "goal.set", { org: "org-2", goal: { id, period, weight, title, parent: { quarter: "g-year", month: "g-quarter", week: "g-month" }[period] ?? null } });
	}
	const unmapped = await order("보라", "문서 정리하기", "문서를 정리해 주세요", ["끝남"]);
	await assign(unmapped, "role-7", "head-2");
	const mapped = await order("보라", "결제 화면 만들기", "결제 화면을 만들어 주세요", ["끝남"]);
	await assign(mapped, "role-7", "head-2", "g-year");
	await until(async () => (await item(mapped)).state === "assigned" && (await item(unmapped)).state === "assigned", "both items assigned");
	await open(PHONE);
	await boardDrawn();
	const goalsDrawn = await ev("document.querySelector('[data-org=org-2]').textContent");
	check("B: goals follow their parent links as quarter → month → week", await exists('[data-goal="g-quarter"] [data-goal="g-month"] [data-goal="g-week"]'));
	check("B: annual and final goals are not displayed", !/유료 고객 백 곳|최종 목표|연 목표/.test(goalsDrawn));
	const ranked = (await get("/api/org/work")).items.map((entry) => entry.id);
	const drawnOrder = await ev("[...document.querySelectorAll('#workBody .group[data-state=assigned] .work')].map((row) => row.dataset.id)");
	check("S12: in 일 the item mapped to the weight-5 goal ranks above the unmapped one, as the server ranks them", drawnOrder.indexOf(mapped) !== -1 && drawnOrder.indexOf(mapped) < drawnOrder.indexOf(unmapped) && ranked.indexOf(mapped) < ranked.indexOf(unmapped), fmt({ page: drawnOrder, mapped, unmapped }));
	for (const next of SIZES) {
		await resize(next);
		await shot("s12");
	}
	await resize(PHONE);

	// S7 keeps the same screenshot name for the owner's follow-up review.
	await click('#peopleBody [data-id="role-1"] summary');
	await click('[data-model="role-1"]');
	check("C: model and thinking level are editable", await ev("document.querySelector('dialog[open] select[name=model]').options.length > 1 && document.querySelector('dialog[open] select[name=thinking]').value === 'high'"));
	const model = await ev("document.querySelector('dialog[open] select[name=model]').options[1].value");
	await setValue('dialog[open] [name=model]', model);
	await setValue('dialog[open] [name=thinking]', 'xhigh');
	await click('dialog[open] [type=submit]');
	await waitFor("!document.querySelector('dialog[open]')", "model saved");
	const changed = await personaById(minseo);
	check("C: the saved choice is persisted", changed.model === model && changed.thinking === "xhigh", fmt(changed));
	fs.mkdirSync(path.join(orgDir, "improve", "cycles"), { recursive: true });
	writeJson(path.join(orgDir, "improve", "cycles", "1.json"), { target: "policy.nudge.minGapMin", before: 45, after: 60 });
	check("E: metrics and cycles remain available but the board has no improvement UI", Object.hasOwn(await get("/api/org/metrics"), "correction_ratio") && (await get("/api/org/cycles")).items.length >= 1 && !(await exists("#improve, [href='#improve']")));
	await shotBoth("s7");

	// ===== S11: a voice vendor switch changes the policy only through the confirm sheet ===============
	console.log("\n== S11 voice vendor switch");
	const allowed = () => readJson(path.join(orgDir, "policy.json")).voice.allowed;
	mark = (await posts()).length;
	await click('#settingsBody input[data-vendor="openai-live"]');
	await waitFor("document.getElementById('confirmSheet').open", "the confirm sheet for the policy");
	made = await posts(mark);
	check("S11: the switch is refused with needs_tap, the policy is unchanged and the confirm sheet opens", made.length === 1 && made[0].body.verb === "policy.set" && made[0].status === 409 && made[0].answer.code === "needs_tap" && allowed().includes("openai-live") && (await ev("document.querySelector('#settingsBody input[data-vendor=\"openai-live\"]').checked")) === true, fmt(made.map((entry) => [entry.body.verb, entry.status])));
	for (const next of SIZES) {
		await resize(next);
		await shot("s11");
	}
	await resize(PHONE);
	await click("#confirmClose");
	await waitFor("!document.getElementById('confirmSheet').open", "the sheet closes");
	check("S11: closing the sheet leaves policy.voice.allowed as it was", allowed().includes("openai-live") && (await posts(mark)).length === 1);
	await waitFor(`document.querySelector('#settingsBody input[data-vendor="openai-live"]').getAttribute("aria-disabled") !== "true"`, "the switch unlocks after dismissal");
	mark = (await posts()).length;
	await click('#settingsBody input[data-vendor="openai-live"]');
	await waitFor("document.getElementById('confirmSheet').open", "the confirm sheet again");
	await click("#confirmOk");
	await waitFor("!document.getElementById('confirmSheet').open && document.querySelector('#settingsBody input[data-vendor=\"openai-live\"]').checked === false", "the switch follows the policy");
	made = await posts(mark);
	check("S11: once the sheet is accepted policy.voice.allowed no longer holds the vendor", fmt(allowed()) === fmt(["webspeech", "gemini-live"]) && made.some((entry) => entry.url === "/api/org/confirm") && made.at(-1).status === 200, fmt(made.map((entry) => [entry.url, entry.status])));

	console.log("\n== S12 conversation model");
	const voiceModel = "#settingsBody select[name=voice-model]";
	const voiceModelNode = `document.querySelector(${fmt(voiceModel)})`;
	const voiceModels = [];
	for (const next of SIZES) {
		await open(next, "#settings");
		await boardDrawn();
		const labels = await ev(`(() => {
			const title = (field) => field?.closest("label").querySelector(".title").innerText.trim();
			const vendor = (kind) => title(document.querySelector('#settingsBody input[data-vendor="' + kind + '"]'));
			return {
				model: title(${voiceModelNode}), openai: vendor("openai-live"), gemini: vendor("gemini-live"),
				overflow: document.documentElement.scrollWidth > innerWidth,
			};
		})()`);
		check(`S12 ${next.width}: browser voice selector and paid model labels fit without sideways overflow`,
			labels.model === "브라우저 음성 모델" && labels.openai === "GPT-Live · gpt-live-1.1" && labels.gemini === "Gemini · gemini-4-live" && !labels.overflow, fmt(labels));
		const { modelOptions, policy } = await get("/api/org/state");
		const before = policy.voice.brain.models;
		const chosen = modelOptions.models.find((id) => id !== before[0]);
		const selected = await ev(`${voiceModelNode}?.value ?? null`);
		if (!chosen || selected !== before[0]) {
			voiceModels.push({ width: next.width, before: before[0], selected, chosen, ok: false });
			continue;
		}

		await ev(`(() => {
			const select = ${voiceModelNode};
			select.value = ${fmt(chosen)};
			select.dispatchEvent(new Event("change", { bubbles: true }));
			return true;
		})()`);
		await waitFor("window.__requests.some((entry) => entry.body?.args?.key === 'voice.brain.models' && entry.answer !== null)", "the conversation model command answers");
		const stored = readJson(path.join(orgDir, "policy.json")).voice.brain.models;
		await open(next, "#settings");
		await boardDrawn();
		const reloaded = await ev(`${voiceModelNode}?.value ?? null`);
		const expected = [chosen, ...new Set(before.filter((id) => id !== chosen))];
		voiceModels.push({ width: next.width, chosen, stored, reloaded, ok: fmt(stored) === fmt(expected) && reloaded === chosen });
		await shot("s12-settings", "#settings");
	}
	check("S12: choosing a conversation model changes the primary in policy.json and survives reload at both widths", voiceModels.every((entry) => entry.ok), fmt(voiceModels));

	// ===== S13 and S14: a stale item, a paused organization and 재개 ===================================
	console.log("\n== S13 stale item, S14 pause");
	const stale = await work("보라", "role-7", "head-2", "백업 점검하기");
	await ok(main, "work.progress", { workId: stale.workId, text: "절반 했습니다" }, { sessionId: stale.session });
	await open(PHONE);
	await boardDrawn();
	mark = (await posts()).length;
	await click("#settingsBody [data-pause]");
	await waitFor("!document.getElementById('paused').hidden", "the 멈춤 line");
	made = await posts(mark);
	const pausedLine = await ev("({ text: document.querySelector('#paused strong').textContent, button: document.getElementById('resume').textContent })");
	check("S14: 멈추기 pauses the organization and the page shows 멈춤 with 재개", made.length === 1 && made[0].body.verb === "kernel.pause" && made[0].status === 200 && fs.existsSync(path.join(orgDir, "paused")) && pausedLine.text === "멈춤" && pausedLine.button === "재개", fmt({ made: made.map((entry) => [entry.body.verb, entry.status]), pausedLine }));
	const sinkBefore = launches().length;
	const waiting = await order("보라", "회의록 올리기", "회의록을 올려 주세요", ["끝남"]);
	// A paused tick leaves no trace: the state is read after a second accepted owner command, which armed one more tick.
	await ok(main, "kernel.pause", {});
	await open(PHONE);
	await boardDrawn();
	await waitFor(`document.querySelector('#workBody .group[data-state=ready] [data-id="${waiting}"]') !== null`, "the order waits in 준비됨");
	check("S14: an order confirmed while paused, read after a second accepted owner command armed one more tick, stays ready, gets no docket and launches nothing", (await item(waiting)).state === "ready" && !dockets().some((docket) => docket.workId === waiting) && launches().length === sinkBefore, fmt({ state: (await item(waiting)).state, lines: launches().length - sinkBefore }));
	for (const next of SIZES) {
		await resize(next);
		await shot("s14");
	}
	await resize(PHONE);
	// While nothing ticks, the stale item's record is moved 25 hours back.
	const ledger = path.join(orgDir, "ledger");
	for (const name of fs.readdirSync(ledger).filter((entry) => /^events-\d{4}-\d{2}\.jsonl$/.test(entry))) {
		const file = path.join(ledger, name);
		const lines = jsonLines(file).map((event) => (event.workId === stale.workId ? { ...event, at: event.at - 25 * HOUR } : event));
		fs.writeFileSync(file, lines.map((event) => `${JSON.stringify(event)}\n`).join(""));
	}
	mark = (await posts()).length;
	await click("#resume");
	await waitFor("document.getElementById('paused').hidden", "the 멈춤 line leaves");
	made = await posts(mark);
	const routeDocket = await until(() => dockets().find((docket) => docket.kind === "route" && docket.workId === waiting && docket.state === "launched"), "the route docket of the waiting order launches");
	const head2 = await personaById("head-2");
	check("S14: 재개 resumes the organization and the waiting order is routed and its docket launched", made.length === 1 && made[0].body.verb === "kernel.resume" && !fs.existsSync(path.join(orgDir, "paused")) && launches().some((line) => line.message === `org-docket ${routeDocket.id}` && line.cwd === head2.home), fmt(made.map((entry) => [entry.body.verb, entry.status])));
	const demand = await until(async () => (await item(stale.workId)).events.find((event) => event.type === "demand" && event.data.defect === "stale"), "the stale demand");
	check("S13: the item whose last progress is 25 hours old gets a demand to its head recorded in its events", demand.data.to === "head-2", fmt(demand.data));
	// The demand docket is planned by the next tick, which the next accepted command arms.
	await ok(main, "kernel.resume", {});
	const demandDocket = await until(() => dockets().find((docket) => docket.kind === "demand" && docket.workId === stale.workId && docket.facts.eventSeq === demand.seq && docket.state === "launched"), "the demand docket launches");
	const demandLines = launches().filter((line) => line.message === `org-docket ${demandDocket.id}`);
	check("S13: the sink holds one demand docket launch line for the head", demandLines.length === 1 && demandLines[0].cwd === head2.home && demandDocket.personaId === "head-2", fmt(demandLines));

	// ===== S6: the other PC's schedule without titles ================================================
	console.log("\n== S6 remote schedule");
	remote = startServer("remote", REMOTE_PORT);
	await ready(remote);
	const remoteInit = await cmd(remote, "registry.init", { chief: { id: "chief", name: "하늘" }, orgs: [{ id: "lab", name: "연구소", head: { id: "lab-head", name: "수아" } }], confidential: true });
	const remotePolicyFile = path.join(remote.dirs.org, "policy.json");
	const remotePolicy = readJson(remotePolicyFile);
	remotePolicy.export.titles = true;
	writeJson(remotePolicyFile, remotePolicy);
	const secret = "비밀 협상 준비";
	const busyStart = at(30);
	const busyEnd = at(31);
	await ok(remote, "calendar.put", { item: { id: "lab-1", org: "lab", start: busyStart, end: busyEnd, title: secret } });
	const exportText = await (await fetch(`${remote.base}/api/org/export?org=lab`)).text();
	const exported = JSON.parse(exportText);
	check("S6: the other PC's home was created confidential", remoteInit.body.ok === true && readJson(remotePolicyFile).confidential === true, fmt(remoteInit.body));
	// Control: the same export from a home that is not confidential, with titles allowed, carries the title.
	const localTitle = "출시 회의";
	await ok(main, "calendar.put", { item: { id: "cal-local", org: "org-1", start: at(30.5), end: at(32), title: localTitle } });
	const titles = { key: "export.titles", value: true };
	const grant = await (await fetch(`${A}/api/org/confirm`, { method: "POST", headers: POST, body: JSON.stringify({ subject: { type: "policy", id: titles.key }, choice: JSON.stringify(titles.value) }) })).json();
	await ok(main, "policy.set", titles, { confirm: grant.token });
	const controlText = await (await fetch(`${A}/api/org/export?org=org-1`)).text();
	check("S6 control: the export of a home that is not confidential, with export.titles true, carries the title", readJson(path.join(orgDir, "policy.json")).confidential === false && JSON.parse(controlText).busy.some((slot) => slot.title === localTitle), controlText);
	check("S6: the confidential home's real export answer, with the same export.titles true, has the busy slot but no title key and no word of the title", exported.busy.length === 1 && !exportText.includes('"title"') && secret.split(" ").every((word) => !exportText.includes(word)), exportText);
	await ok(main, "registry.addRemote", { id: "lab", name: "연구소", base: remote.base });
	const imported = await until(async () => (await get("/api/org/calendar")).items.find((entry) => entry.org === "lab"), "the imported slot");
	check("S6: after add-remote and one tick the busy slot is in the first server's calendar without a title", imported.source === "import" && !Object.hasOwn(imported, "title") && Date.parse(imported.start) === Date.parse(busyStart) && Date.parse(imported.end) === Date.parse(busyEnd), fmt(imported));
	const clashes = (await get("/api/org/calendar")).conflicts;
	check("S6: the imported slot overlaps the local item as one conflict", clashes.length === 1 && fmt([clashes[0].a.id, clashes[0].b.id].sort()) === fmt([imported.id, "cal-local"].sort()), fmt(clashes.map((pair) => [pair.a.id, pair.b.id])));
	await open(PHONE);
	await boardDrawn();
	const calendarDrawn = await ev("({ clash: [...document.querySelectorAll('#calendarBody [data-clash]')].map((row) => row.dataset.id).sort(), pairs: document.getElementById('calendarSum').dataset.clashes, text: document.getElementById('calendarBody').textContent })");
	check("S6: 일정 marks that pair as the one conflict and shows no word of the remote title", fmt(calendarDrawn.clash) === fmt([imported.id, "cal-local"].sort()) && calendarDrawn.pairs === "1" && secret.split(" ").every((word) => !calendarDrawn.text.includes(word)), fmt(calendarDrawn));
	for (const next of SIZES) {
		await resize(next);
		await shot("s6");
	}
	await resize(PHONE);
	await stop(remote);
	check("S6: the second server is stopped and port 4409 is free", await portFree(REMOTE_PORT));

	// ===== S5: budgets at 85 and 100 percent ==========================================================
	console.log("\n== S5 budgets");
	const resumable = await work("민서", minseo, "head-1", "접근성 점검");
	const head1 = await personaById("head-1");
	const minseoNow = await personaById(minseo);
	const head1Session = sessions().find((entry) => entry.personaId === "head-1").sessionId;
	// 100% of the role's cap, 85% of the head's, and the organization's cap set to their sum.
	spend(resumable.session, minseoNow.budget.usd);
	spend(head1Session, head1.budget.usd * 0.85);
	const homes = new Set([minseoNow.home, head1.home]);
	const sinkMark = launches().length;
	const stopLines = () => launches().slice(sinkMark).filter((line) => homes.has(line.cwd));
	await ok(main, "budget.set", { id: "org-1", usd: minseoNow.budget.usd + head1.budget.usd * 0.85 });
	const levels = await get("/api/org/state");
	const levelOf = (id) => [...levels.orgs, ...levels.personas].find((entry) => entry.id === id).budgetLevel;
	check("S5: the state reports the role at stop, the head at warn and the organization at stop", levelOf(minseo) === "stop" && levelOf("head-1") === "warn" && levelOf("org-1") === "stop", fmt([levelOf(minseo), levelOf("head-1"), levelOf("org-1")]));
	const held = await order("민서", "다국어 문구 넣기", "문구를 번역해 넣어 주세요", ["끝남"]);
	await until(async () => (await item(held)).state === "routed", `${held} routed`);
	await ok(main, "work.assign", { workId: held, assignee: minseo }, { sessionId: head1Session });
	await until(async () => (await item(held)).state === "hold", "the new order is held");
	const delivered = (await item(resumable.workId)).events.findLast((event) => event.type === "delivered");
	await ok(main, "work.progress", { workId: resumable.workId, text: "확인할 때가 됐습니다", nextCheck: delivered.at + 1 }, { sessionId: resumable.session });
	await until(async () => (await item(resumable.workId)).state === "hold", "the resumable session is held");
	const heldItem = await item(held);
	const resumableItem = await item(resumable.workId);
	check("S5: at 100 percent the stop persona's new order is held for the budget", heldItem.hold?.reason === "budget" && heldItem.assignee === minseo, fmt(heldItem.hold));
	check("S5: the resumable session of that persona is held for the budget instead of resumed", resumableItem.hold?.reason === "budget" && resumableItem.sessionId === resumable.session, fmt(resumableItem.hold));
	const queued = dockets().filter((docket) => docket.personaId === "head-1" && docket.state === "queued");
	check("S5: a docket of the organization's head stays queued, never launched", queued.some((docket) => docket.kind === "route" && docket.workId === held && docket.attempt === 0), fmt(queued.map((docket) => [docket.kind, docket.workId, docket.attempt])));
	check("S5: the stop persona and the head produced zero launch lines in the sink", stopLines().length === 0, fmt(stopLines()));
	const budgetProposals = (await get("/api/org/proposals")).items.filter((proposal) => proposal.family === "budget" && proposal.state === "open");
	check("S5: a budget proposal appears for the owner", budgetProposals.length >= 1 && budgetProposals.every((proposal) => proposal.asked === "owner"), fmt(budgetProposals.map((proposal) => [proposal.options[0].scope, proposal.asked])));
	await open(PHONE);
	await boardDrawn();
	const budgetsDrawn = await ev(`({
		role: document.querySelector('#peopleBody [data-id="${minseo}"] .budget')?.dataset.level,
		roleWord: document.querySelector('#peopleBody [data-id="${minseo}"] .budget .level')?.textContent,
		head: document.querySelector('#peopleBody [data-id="head-1"] .budget')?.dataset.level,
		headWord: document.querySelector('#peopleBody [data-id="head-1"] .budget .level')?.textContent,
		org: document.querySelector('#orgsBody [data-org="org-1"] .budget')?.dataset.level,
		card: document.querySelector('#decideBody .decision[data-family="budget"]') !== null,
	})`);
	check("S5: the page shows the warn state at 85 percent and the stop state at 100 percent", budgetsDrawn.role === "stop" && budgetsDrawn.roleWord === "한도 도달" && budgetsDrawn.head === "warn" && budgetsDrawn.headWord === "곧 한도" && budgetsDrawn.org === "stop", fmt(budgetsDrawn));
	check("S5: 내 결정 shows the budget proposal", budgetsDrawn.card);
	for (const next of SIZES) {
		await resize(next);
		await shot("s5");
	}
	await resize(PHONE);

	// ===== S16: 나, what the chief learned and the owner's own time ==================================
	console.log("\n== S16 owner");
	const ownerDir = path.join(orgDir, "office", "owner");
	const observeFile = path.join(ownerDir, "observe.json");
	// The observer child of the survey docket has written its run, so it does not overwrite these fixtures for a day.
	await until(() => fs.existsSync(observeFile), "the observer's summary", 60000);
	// In the last hours of the local week no slot is left, so the policy moves to -03:00 as the engine QA does.
	const policyFile = path.join(orgDir, "policy.json");
	const weekLeftHours = (tz) => {
		const [, sign, hh, mm] = /^([+-])(\d\d):(\d\d)$/.exec(tz);
		const local = new Date(Date.now() + (sign === "-" ? -1 : 1) * (Number(hh) * 60 + Number(mm)) * 60000);
		const daysIn = (local.getUTCDay() + 6) % 7;
		const msIn = ((daysIn * 24 + local.getUTCHours()) * 60 + local.getUTCMinutes()) * 60000;
		return (7 * 24 * HOUR - msIn) / HOUR;
	};
	if (weekLeftHours(readJson(policyFile).tz) < 3) await ok(main, "policy.set", { key: "tz", value: "-03:00" });
	const tz = readJson(policyFile).tz;
	const samples = Array.from({ length: 8 * 24 }, (_, index) => Date.now() - (index + 1) * HOUR);
	writeJson(path.join(ownerDir, "routine.json"), buildRoutine({ channels: { here: samples }, nowMs: Date.now(), tz }));
	const observed = readJson(observeFile);
	const here = observed.sources?.find((source) => source.id === "here") ?? { id: "here", kind: "sessions", files: 0, read: 0 };
	writeJson(observeFile, { ...observed, sources: [
		{ ...here, state: "ok", reason: null },
		{ id: "qa-office", kind: "remote", state: "ok", reason: null, at: Date.now() },
		{ id: "qa-bad", kind: "screen-here", state: "unavailable", reason: "timeout", at: Date.now() },
	] });
	const sourceText = (entry, id) => entry.sources.find((source) => source.id === id)?.text ?? "";

	await part("I10 me: the 나 section draws", async () => {
		const meAt = [];
		for (const next of SIZES) {
			await open(next);
			await boardDrawn();
			meAt.push({ width: next.width, ...(await meDrawn()) });
		}
		check("I10 me section: at 390 and 1440 #me shows with the title 나 and the nav links it", meAt.every((entry) => entry.shown && entry.title === "나" && entry.nav === "나"), fmt(meAt.map(({ width, title, nav, shown }) => ({ width, title, nav, shown }))));
		check("I10 me routine: at 390 and 1440 the routine lines are state.owner.routine.lines and no table or row of 24 numbers is drawn", meAt.every((entry) => entry.owner?.routine.known === true && entry.routine.length > 0 && fmt(entry.routine) === fmt(entry.owner.routine.lines) && entry.tables === 0 && entry.numeric === 0), fmt(meAt.map(({ width, routine, tables, numeric, owner }) => ({ width, routine, lines: owner?.routine.lines, tables, numeric }))));
		check("I10 me sources: here reads 여기 and 사용 가능, qa-office 사용 가능, qa-bad 응답 없음, and no reason code shows", meAt.every((entry) => fmt(entry.sources.map((source) => source.id)) === fmt(["here", "qa-office", "qa-bad"])
			&& sourceText(entry, "here").includes("여기") && sourceText(entry, "here").includes("사용 가능") && sourceText(entry, "qa-office").includes("사용 가능") && sourceText(entry, "qa-bad").includes("응답 없음")
			&& !entry.sources.some((source) => /timeout|unavailable|\bok\b/.test(source.text))), fmt(meAt.map(({ width, sources }) => ({ width, sources }))));
	});

	const learnedItems = {
		preferences: [{ text: "오전 회의는 피하기", evidence: ["세션 3건: 오전 일정을 미룸"] }, { text: "보고는 짧게", evidence: ["세션 2건: 요약을 다시 요청"] }],
		corrections: [{ text: "금요일은 가볍게", evidence: ["금요일 메시지 9건"] }],
	};
	const profileFile = path.join(ownerDir, "profile.json");
	await part("I10 me profile: what the chief learned is drawn", async () => {
		const chiefSession = sessions().findLast((entry) => entry.personaId === "chief")?.sessionId;
		const learned = await cmd(main, "owner.learn", learnedItems, { sessionId: chiefSession });
		const drawnItems = [];
		for (const next of SIZES) {
			await open(next);
			await boardDrawn();
			drawnItems.push({ width: next.width, items: (await meDrawn()).items });
		}
		const texts = [...learnedItems.preferences, ...learnedItems.corrections].map((entry) => entry.text);
		check("I10 me profile: after the chief's owner.learn, at 390 and 1440 three [data-profile-item] rows show their text and 삭제", learned.status === 200 && learned.body.result?.added === 3 && drawnItems.every((entry) => entry.items.length === 3 && fmt(entry.items.map((row) => row.text).sort()) === fmt([...texts].sort()) && entry.items.every((row) => row.remove === "삭제")), fmt({ learned: learned.body, drawnItems }));
	});

	await part("I10 me forget: 삭제 removes an item", async () => {
		await open(PHONE);
		await boardDrawn();
		const row = '#meBody [data-profile-item][data-list="preferences"]';
		const target = await ev(`document.querySelector(${fmt(row)}).dataset.text`);
		mark = (await posts()).length;
		await click(`${row} [data-forget]`);
		const asked = await ev(`({ confirm: document.querySelector(${fmt(`${row} [data-forget-confirm]`)})?.textContent ?? null, dialog: document.querySelector("dialog[open]") !== null })`);
		const before = (await posts(mark)).length;
		await click(`${row} [data-forget-confirm]`);
		await waitFor(`![...document.querySelectorAll("#meBody [data-profile-item]")].some((node) => node.dataset.text === ${fmt(target)})`, "the forgotten row leaves");
		made = await posts(mark);
		const profile = readJson(profileFile);
		check("I10 me forget: 삭제 asks inline with no dialog and posts nothing; its confirm sends one owner.forget, the row is gone and profile.json no longer lists it", asked.confirm === "삭제" && !asked.dialog && before === 0 && made.length === 1 && made[0].body.verb === "owner.forget" && fmt(made[0].body.args) === fmt({ list: "preferences", text: target }) && made[0].status === 200
			&& !profile.preferences.some((entry) => entry.text === target) && profile.forgotten.some((entry) => entry.text === target), fmt({ target, asked, before, made: made.map((entry) => [entry.body.verb, entry.body.args, entry.status]) }));
	});

	const formTitle = "설계 검토";
	await part("I10 goal form: 내 시간(분)", async () => {
		// 목표 설정 shows on a team without a quarter, month or week goal.
		for (const goal of (await get("/api/org/state")).orgs.find((org) => org.id === "org-1").goals.filter((entry) => entry.period !== "year")) {
			await ok(main, "goal.remove", { org: "org-1", id: goal.id });
		}
		for (const next of [DESK, PHONE]) {
			await open(next);
			await boardDrawn();
			await click('[data-goal-setup="org-1"]');
			await setValue("dialog[open] [name=period]", "week");
			await setValue("dialog[open] [name=title]", formTitle);
			await setValue("dialog[open] [name=ownerMinutes]", "30");
			// The sheet is fixed: at the top of the page its box is where the picture is cut.
			await ev("(() => { scrollTo(0, 0); return true; })()");
			await shot("me-goal-form", "dialog[open]");
			if (next === DESK) await click("dialog[open] button[type=button]");
		}
		mark = (await posts()).length;
		await click("dialog[open] [type=submit]");
		await waitFor("!document.querySelector('dialog[open]') && document.querySelector('[data-org=org-1] [data-goal]') !== null", "the week goal line");
		made = (await posts(mark)).filter((entry) => entry.body.verb === "goal.set");
		const line = await ev("document.querySelector('[data-org=org-1] [data-goal]').textContent");
		check("I10 goal form: 주간 목표 with 내 시간(분) 30 sends one goal.set whose goal has ownerMinutes 30, and the goal line shows 내 시간 30분", made.length === 1 && made[0].status === 200 && made[0].body.args.goal.period === "week" && made[0].body.args.goal.ownerMinutes === 30 && made[0].body.args.goal.title === formTitle && line.includes(formTitle) && line.includes("내 시간 30분"), fmt({ made: made.map((entry) => [entry.status, entry.body.args]), line }));
	});

	await part("I10 placement: the chief's placements in 일정", async () => {
		const weekplan = await docketSession("chief", "weekplan", "the chief's weekplan docket launches");
		await until(() => launches().some((line) => line.message === `org-docket ${weekplan.docket.id}`), "the launch line of the weekplan docket");
		const { facts } = await get(`/api/org/dockets/${weekplan.docket.id}?session=${encodeURIComponent(weekplan.session)}`);
		const placements = facts.proposal.placements.map(({ org, goalId, start, end }) => ({ org, goalId, start, end }));
		const filed = await cmd(main, "week.place", { week: facts.week.key, placements }, { sessionId: weekplan.session });
		const state = await get("/api/org/state");
		const chiefItems = (await get("/api/org/calendar")).items.filter((entry) => entry.source === "chief");
		const teamName = (id) => state.orgs.find((org) => org.id === id)?.name;
		const rows = [];
		for (const next of SIZES) {
			await open(next);
			await boardDrawn();
			rows.push({ width: next.width, rows: await ev(`[...document.querySelectorAll("#calendarBody [data-owner-time]")].map((row) => ({ id: row.dataset.id, chip: [...row.querySelectorAll(".chip")].map((chip) => chip.textContent), title: row.querySelector(".title")?.textContent ?? null, meta: row.querySelector(".meta")?.textContent ?? null }))`) });
			await shot("me-calendar", "#calendar");
		}
		const matches = (row) => {
			const entry = chiefItems.find((candidate) => candidate.id === row.id);
			return entry && row.chip.includes("내 시간") && row.title === entry.title && row.meta?.includes(teamName(entry.org));
		};
		check("I10 placement: the chief's week.place with the proposal is accepted and at 390 and 1440 each placement is a [data-owner-time] row with 내 시간, its goal title and its team", filed.status === 200 && placements.length > 0 && chiefItems.length === placements.length && chiefItems.every((entry) => entry.goalId && entry.week === facts.week.key)
			&& rows.every((entry) => entry.rows.length === placements.length && entry.rows.every(matches)), fmt({ filed: filed.body, placements: placements.length, chiefItems: chiefItems.map(({ id, org, goalId, title }) => ({ id, org, goalId, title })), rows }));
	});

	await part("I10 unplaced: the line names what did not fit", async () => {
		const bigTitle = "긴 자료 정리";
		await ok(main, "goal.set", { org: "org-1", goal: { id: "qa-owner-big", period: "week", title: bigTitle, weight: 2, ownerMinutes: 6000 } });
		await ok(main, "goal.set", { org: "org-1", goal: { id: "qa-owner-bigger", period: "week", title: "오래된 기록 분류", weight: 2, ownerMinutes: 7000 } });
		const unplaced = await until(async () => {
			const { owner } = await get("/api/org/state");
			const entries = owner.week.unplaced;
			return ["qa-owner-big", "qa-owner-bigger"].every((id) => entries.some(({ goalId }) => goalId === id)) && entries;
		}, "both long goals are unplaced");
		const expected = unplaced.map(({ title, minutes }) => `${title} ${minutes}분`);
		const lines = [];
		for (const next of SIZES) {
			await open(next);
			await boardDrawn();
			const drawnMe = await meDrawn();
			const missing = expected.filter((text) => !drawnMe.unplaced?.includes(text));
			lines.push({ width: next.width, unplaced: drawnMe.unplaced, missing, overflow: drawnMe.overflow, routine: drawnMe.routine.length });
			await shot("me", "#me");
		}
		check("I10 unplaced: at 390 and 1440 [data-unplaced] names every unplaced goal and its remaining minutes without sideways overflow", lines.every((entry) => entry.unplaced?.startsWith("못 놓은 내 시간: ") && entry.unplaced.includes(bigTitle) && entry.missing.length === 0 && !entry.overflow), fmt(lines));
		check("I10 width: at 390 the page does not scroll sideways with 나 drawn", lines[0].width === 390 && lines[0].routine > 0 && !lines[0].overflow, fmt(lines[0]));
	});

	// ===== S15: no console error at either width =====================================================
	console.log("\n== S15 console errors");
	check("S10: the report still has exactly one notice after every later tick of the run", (await notices(typo.workId)).length === 1);
	for (const next of SIZES) {
		await open(next);
		await boardDrawn();
		await shot("s15");
		await keepErrors();
		loadedWidth = null;
		check(`S15 ${next.width}: no page of the run at this width logged a console error`, runErrors[next.width].length === 0, fmt(runErrors[next.width]));
	}
} catch (error) {
	check("the run reached its end", false, error && error.stack ? error.stack : String(error));
} finally {
	await view.close();
	await stop(main);
	if (remote) await stop(remote);
	console.log(`cleanup: pids ${[main.proc.pid, remote?.proc.pid].filter(Boolean).join(", ")} stopped, browser closed${SCREENS ? `; pictures in ${SCREENS}` : ""}`);
}

try {
	const left = await leftovers([main.proc.pid, remote?.proc.pid].filter(Boolean));
	check("teardown: no process of the run is left (none holds the temp path, none is a spawned server or its child)", left.length === 0, fmt(left));
} catch (error) {
	check("teardown: no process of the run is left (none holds the temp path, none is a spawned server or its child)", false, error.message);
}
let removal = null;
try {
	fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
} catch (error) {
	removal = error;
}
check("teardown: every temp folder of the run is removed", removal === null && !fs.existsSync(tmp), removal ? `${tmp}: ${removal.message}` : tmp);
check("teardown: ports 4407 and 4409 are free", (await portFree(PORT)) && (await portFree(REMOTE_PORT)));
const failed = checks.filter((entry) => !entry.ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
