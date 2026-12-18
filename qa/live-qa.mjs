import { seedPersona } from "../test/helpers/org-persona.mjs";
/* Browser QA for the live page (plan todo 34).
 *
 * Usage: bun qa/live-qa.mjs [screens dir]
 * Starts <app>/src/server.mjs (the checkout this file sits in) on port 4406 with temp inbox, org, agent and memory
 * homes, the fake voice vendor and the launch, tab, model and push sinks; every OMO_, SENPI_, PI_ and HERDR_
 * variable and both voice keys are removed from the child's environment first. Bun.WebView at 390x844 and
 * 1440x900, with a second view for competing claims. Every fake step after the first waits
 * in a timer slot the page hook holds, and the script releases the next slot with the event it wants.
 * With a screens dir, one picture per scenario and width goes there as 34-<scenario>-<width>.png.
 * Exit 0 only when every check passes; the server, the browser and the temp folder are gone at the end.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : null;
const PORT = 4406;
const base = `http://127.0.0.1:${PORT}`;
const POST = { "content-type": "application/json", "x-inbox": "1" };
const NARROW = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const WIDE = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
// A fake step with this delay is never run by the clock: the page hook keeps it until the script fires it.
const MANUAL_MS = 2 ** 30;
const MANUAL_STEPS = 400;
const OWNER_SID = "qa-owner-session";
const VOICES = ["webspeech", "openai-live", "gemini-live"];

const { openProposal } = await import(pathToFileURL(path.join(APP, "src", "org", "proposals.mjs")).href);
const { DEFAULT_POLICY, tzOffsetMin } = await import(pathToFileURL(path.join(APP, "src", "org", "policy.mjs")).href);
const { SCREEN_POINTER } = await import(pathToFileURL(path.join(APP, "src", "org", "digest.mjs")).href);

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
// JSON for code run in the page and for messages: the characters that could end a script or a line in it are escaped.
const UNSAFE = { "<": "\\u003C", ">": "\\u003E", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\0": "\\0", "\u2028": "\\u2028", "\u2029": "\\u2029" };
const fmt = (value) => String(JSON.stringify(value)).replace(/[<>\b\f\n\r\t\0\u2028\u2029]/g, (char) => UNSAFE[char]);

function portFree(port) {
	return new Promise((resolve) => {
		const probe = net.createServer();
		probe.once("error", () => resolve(false));
		probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
	});
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "live-qa-34-"));
const home = path.join(tmp, "inbox-home");
const orgHome = path.join(tmp, "org-home");
const memoryRoot = path.join(tmp, "memory");
const modelSink = path.join(tmp, "model-sink");
const launchSink = path.join(tmp, "launch.jsonl");
console.log("QA homes:", fmt({ home, orgHome, memoryRoot, agent: path.join(tmp, "agent") }));
for (const dir of [home, path.join(tmp, "agent"), memoryRoot, modelSink]) fs.mkdirSync(dir, { recursive: true });
if (OUT) fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(home, "config.json"), fmt({ v: 1, port: PORT, orgLaunch: { mode: "headless" }, publicBase: null, pcTailnetIps: [], owner: null }));
// What every child gets: the caller's environment without its omo, session, inbox and voice-key variables.
const clean = {};
for (const [key, value] of Object.entries(process.env)) {
	if (/^(OMO_|SENPI_|PI_|HERDR_|INBOX_)/i.test(key) || /^(OPENAI_API_KEY|GEMINI_API_KEY)$/i.test(key)) continue;
	clean[key] = value;
}
const env = Object.assign({ ...clean }, {
	OMO_INBOX_HOME: home,
	OMO_ORG_HOME: orgHome,
	OMO_CODING_AGENT_DIR: path.join(tmp, "agent"),
	INBOX_ORG_MEMORY_ROOT: memoryRoot,
	INBOX_LIVE_FAKE: "1",
	INBOX_ORG_LAUNCH_SINK: launchSink,
	INBOX_ORG_TAB_SINK: path.join(tmp, "tab.jsonl"),
	INBOX_ORG_MODEL_SINK: modelSink,
	INBOX_PUSH_SINK: path.join(tmp, "push.jsonl"),
	INBOX_NO_TAILSCALE: "1",
});

if (!(await portFree(PORT))) {
	console.log(`port ${PORT} is in use; nothing started`);
	fs.rmSync(tmp, { recursive: true, force: true });
	process.exit(1);
}

const listening = new Promise((resolve, reject) => {
	const timer = setTimeout(() => reject(new Error("server.json timeout")), 20000);
	const watcher = fs.watch(home, (_event, file) => {
		if (file !== "server.json") return;
		clearTimeout(timer);
		watcher.close();
		resolve();
	});
});
const server = Bun.spawn(["node", path.join(APP, "src", "server.mjs")], { cwd: APP, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
const view = new Bun.WebView({ width: NARROW.width, height: NARROW.height });
const ev = (expr) => view.evaluate(expr);
const cdp = (method, params) => view.cdp(method, params || {});

/** Resolves once `test` gives a truthy value: tried at once and again on every change under the temp folder. */
function until(test, what, ms = 15000) {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			watcher.close();
			clearTimeout(timer);
			if (error) reject(error);
			else resolve(value);
		};
		const run = async () => {
			try {
				const value = await test();
				if (value) finish(null, value);
			} catch (error) {
				finish(error);
			}
		};
		const watcher = fs.watch(tmp, { recursive: true }, () => void run());
		const timer = setTimeout(() => finish(new Error(`timeout: ${what}`)), ms);
		void run();
	});
}

// Waits for a page state: checked at once, then on every animation frame, with a bound.
const waitScript = (cond, what, ms = 10000) =>
	`new Promise((resolve, reject) => { const t0 = performance.now(); const tick = () => { let ok = false; try { ok = Boolean(${cond}); } catch {} if (ok) resolve(true); else if (performance.now() - t0 > ${ms}) reject(new Error(${fmt(`timeout: ${what}`)})); else requestAnimationFrame(tick); }; tick(); })`;
const waitFor = (cond, what, ms) => ev(waitScript(cond, what, ms));
const frames = () => ev(`new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);

// What every page logged, by the width it was logged at; an injected fault names the lines it may cause.
const logged = { 390: [], 1440: [] };
let width = NARROW.width;
let allowed = null;
async function harvest() {
	// Before the first navigation the view holds no page, so there is no console to read.
	if (here === null) return;
	let lines;
	try {
		lines = await ev(`[...(window.__errs || []), ...(window.__rejections || []).map((r) => "rejection: " + r), ...performance.getEntriesByType("resource").filter((e) => e.responseStatus >= 400).map((e) => "HTTP " + e.responseStatus + " " + new URL(e.name).pathname)]`);
		await ev(`(window.__errs && window.__errs.splice(0), window.__rejections && window.__rejections.splice(0), performance.clearResourceTimings(), true)`);
	} catch (error) {
		lines = [`console not read at ${here}: ${error && error.message ? error.message : error}`];
	}
	// /favicon.ico is asked for by the health page the QA uses to clear storage, never by /live.
	logged[width].push(...lines.filter((line) => !line.endsWith("/favicon.ico") && !(allowed && allowed.includes(line))));
}
let here = null;
async function go(url) {
	await harvest();
	here = url;
	await view.navigate(url);
}
async function resize(size) {
	await harvest();
	width = size.width;
	await cdp("Emulation.setDeviceMetricsOverride", size);
	await frames();
}

async function shot(name) {
	if (!OUT) return;
	await ev(`Promise.all(document.getAnimations().map((animation) => animation.finished)).then(() => true)`);
	const res = await cdp("Page.captureScreenshot", { format: "png" });
	fs.writeFileSync(path.join(OUT, `34-${name}-${width}.png`), Buffer.from(res.data, "base64"));
}

/** One picture per width of the state the scenario ends in; the talk goes on at the phone width. */
async function shots(name) {
	for (const size of [NARROW, WIDE]) {
		await resize(size);
		await shot(name);
	}
	await resize(NARROW);
}

// Runs before any page script: the fake vendor's held steps, what the page sent, the wake lock and the
// recording stubs of every way to a microphone or a speech service.
const HOOKS = `(() => {
	if (location.protocol !== "http:") return;
	window.__errs = [];
	window.__rejections = [];
	window.__sent = [];
	const error = console.error;
	console.error = (...args) => { window.__errs.push(args.map((arg) => (arg && arg.message) || String(arg)).join(" ")); error.apply(console, args); };
	addEventListener("error", (event) => window.__errs.push("error: " + event.message));
	addEventListener("unhandledrejection", (event) => window.__rejections.push(String((event.reason && event.reason.message) || event.reason)));

	const realSet = window.setTimeout.bind(window);
	const realClear = window.clearTimeout.bind(window);
	const slots = (window.__slots = []);
	let nextSlot = 1e9;
	window.setTimeout = (fn, ms, ...rest) => {
		if (ms !== ${MANUAL_MS}) return realSet(fn, ms, ...rest);
		const slot = { id: nextSlot++, fn, state: "armed" };
		slots.push(slot);
		return slot.id;
	};
	window.clearTimeout = (id) => {
		const slot = slots.find((entry) => entry.id === id);
		if (!slot) return realClear(id);
		if (slot.state === "armed") slot.state = "cleared";
	};
	const held = Array.from({ length: ${MANUAL_STEPS} }, () => ({ at: ${MANUAL_MS}, get event() { return window.__qaEvent; } }));
	window.__liveFakeScript = [{ at: 0, event: { type: "state", state: "listening" } }, ...held];
	window.__qaEmit = (event) => {
		const slot = slots.find((entry) => entry.state === "armed");
		if (!slot) throw new Error("no fake step is armed");
		slot.state = "fired";
		window.__qaEvent = event;
		slot.fn();
		return true;
	};

	const real = window.fetch.bind(window);
	// Retire the old document's long polls before the next scenario needs the same origin's sockets.
	const leaving = new AbortController();
	addEventListener("pagehide", () => leaving.abort(), { once: true });
	window.fetch = async (url, init) => {
		let body = null;
		try { body = init && init.body ? JSON.parse(init.body) : null; } catch {}
		const entry = { url: String(url), body, status: null, reply: null, open: true };
		if (body?.verb === "inquiry.heard") entry.spoken = window.__liveFake?.spoken?.at(-1);
		window.__sent.push(entry);
		if (body?.verb === "inquiry.heard" && window.__claimGate) await window.__claimGate.promise;
		if (sessionStorage.getItem("qa.hold") === entry.url) {
			entry.held = true;
			real(url, init).then((res) => { entry.status = res.status; entry.serverDone = true; }, () => { entry.serverDone = true; });
			return new Promise(() => {});
		}
		try {
			const watch = entry.url === "/api/live/inquiries" || entry.url === "/api/live/watch";
			const res = await real(url, watch ? { ...init, signal: AbortSignal.any([init.signal, leaving.signal]) } : init);
			entry.status = res.status;
			if (entry.url === "/api/org/cmd" || entry.url === "/api/live/turn" || entry.url === "/api/live/vendor" || entry.url === "/api/live/greet" || entry.url === "/api/live/inquiries") entry.reply = await res.clone().json();
			return res;
		} finally { entry.open = false; }
	};

	const media = (window.__media = { getUserMedia: 0, SpeechRecognition: 0, RTCPeerConnection: 0, WebSocket: 0 });
	const counted = (name, Base) => new Proxy(Base, { construct(target, args, newTarget) { media[name] += 1; return Reflect.construct(target, args, newTarget); } });
	if (navigator.mediaDevices) {
		const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
		navigator.mediaDevices.getUserMedia = (constraints) => { media.getUserMedia += 1; return ask(constraints); };
	}
	const Recognition = counted("SpeechRecognition", class { start() { window.__dictation = this; } stop() { this.onend?.(); } abort() { this.aborted = true; this.onend?.(); } });
	window.SpeechRecognition = Recognition;
	window.webkitSpeechRecognition = Recognition;
	window.RTCPeerConnection = counted("RTCPeerConnection", window.RTCPeerConnection);
	window.WebSocket = counted("WebSocket", window.WebSocket);

	const wake = (window.__wake = { requests: 0, releases: 0, sentinels: [] });
	Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { async request(type) {
		wake.requests += 1;
		const sentinel = new EventTarget();
		sentinel.type = type;
		sentinel.released = false;
		sentinel.release = async () => { if (sentinel.released) return; sentinel.released = true; wake.releases += 1; sentinel.dispatchEvent(new Event("release")); };
		wake.sentinels.push(sentinel);
		return sentinel;
	} } });
})()`;

async function api(method, route, body) {
	const res = await fetch(base + route, { method, headers: POST, body: body === undefined ? undefined : fmt(body) });
	return { status: res.status, body: await res.json() };
}
let commands = 0;
async function command(verb, args, extra = {}) {
	const out = await api("POST", "/api/org/cmd", { commandId: `qa-${++commands}`, verb, args, ...extra });
	if (out.body.ok !== true) throw new Error(`${verb} refused: ${fmt(out.body)}`);
	return out.body.result;
}
async function setPolicy(key, value) {
	const grant = await api("POST", "/api/org/confirm", { subject: { type: "policy", id: key }, choice: fmt(value) });
	return command("policy.set", { key, value }, { confirm: grant.body.token });
}
const orgState = async () => (await api("GET", "/api/org/state")).body;
const workItems = async () => (await api("GET", "/api/org/work")).body.items;
const proposalOf = async (id) => (await api("GET", "/api/org/proposals")).body.items.find((item) => item.id === id);
const conversation = async (id) => (await api("GET", `/api/live/conversation/${id}`)).body;
const draftFiles = () => (fs.existsSync(path.join(orgHome, "drafts")) ? fs.readdirSync(path.join(orgHome, "drafts")).length : 0);
const sinkRequests = () => fs.readdirSync(modelSink).filter((file) => /^\d+\.json$/.test(file)).map((file) => JSON.parse(fs.readFileSync(path.join(modelSink, file), "utf8")));
const sinkLines = () => (fs.existsSync(launchSink) ? fs.readFileSync(launchSink, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
const docketFiles = () => {
	const dir = path.join(orgHome, "dockets");
	return fs.existsSync(dir) ? fs.readdirSync(dir).map((file) => JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"))) : [];
};
/** A command from a persona's session, the way its CLI sends one. */
const asSession = (sessionId, verb, args) => api("POST", "/api/org/cmd", { commandId: `qa-${++commands}`, sessionId, verb, args });
const routeDocket = (workId) => until(() => docketFiles().find((entry) => entry.kind === "route" && entry.workId === workId && entry.sessionId && sinkLines().some((line) => line.sessionId === entry.sessionId)), "route docket launched");
const orderLaunch = (workId) => until(() => sinkLines().find((line) => line.message === `org-order ${workId}`), "order launch in the sink");
const messagesTo = async (sid, text) => (await api("GET", `/api/threads/${sid}`)).body.items.flatMap((item) => item.answers ?? []).filter((answer) => answer.payload?.text === text).length;

// ---------- the page ----------

async function visit(query = "") {
	await go("about:blank");
	await cdp("Emulation.setDeviceMetricsOverride", width === WIDE.width ? WIDE : NARROW);
	await go(`${base}/live${query}`);
	await waitFor(`!document.getElementById("vendor").hidden && !document.getElementById("talk").disabled && document.getElementById("rosterBody").getAttribute("aria-busy") === "false"`, "page ready");
}
/** A page with nothing remembered from the walk before it. */
async function fresh(query = "", size = NARROW) {
	await go(`${base}/api/health`);
	await ev(`(localStorage.clear(), sessionStorage.clear(), true)`);
	width = size.width;
	await visit(query);
}
const convId = () => ev(`localStorage.getItem("inbox.live.conv")`);
const chip = () => ev(`document.getElementById("phaseText").textContent`);
const waitChip = (text) => waitFor(`document.getElementById("phaseText").textContent === ${fmt(text)}`, `state ${text}`);
const fake = () => ev(`({ sent: window.__liveFake.sent, interrupts: window.__liveFake.interrupts, stops: window.__liveFake.stops })`);
const cmds = (verb) => ev(`window.__sent.filter((e) => e.url === "/api/org/cmd" && e.body.verb === ${fmt(verb)}).map((e) => ({ args: e.body.args, ok: e.reply && e.reply.ok, code: e.reply && e.reply.code }))`);
const waitCmd = (verb, count = 1) => waitFor(`window.__sent.filter((e) => e.url === "/api/org/cmd" && e.body.verb === ${fmt(verb)} && e.reply).length >= ${count}`, `command ${verb}`);
const cards = () => ev(`document.querySelectorAll("#log [data-card]").length`);
const draftCard = () => ev(`({ hidden: document.getElementById("draft").hidden, id: document.getElementById("draft").dataset.draft, revision: Number(document.getElementById("draft").dataset.revision), say: document.getElementById("draftSay").textContent, body: document.getElementById("draftBody").textContent })`);

async function point(selector) {
	return ev(`(() => { const el = document.querySelector(${fmt(selector)}); el.scrollIntoView({ block: "center" }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
}
const mouse = (type, at) => cdp("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
async function tap(selector) {
	const at = await point(selector);
	await mouse("mousePressed", at);
	await mouse("mouseReleased", at);
}
async function openRoster() {
	await ev(`(() => { const head = document.getElementById("rosterHead"); if (head.getAttribute("aria-expanded") !== "true") head.click(); return true; })()`);
	await frames();
}

let toolIds = 0;
/** One event from the fake vendor, as soon as a held step is armed. */
async function emit(event) {
	await waitFor(`window.__slots.some((slot) => slot.state === "armed")`, "fake step armed");
	await ev(`window.__qaEmit(${fmt(event)})`);
}
const stored = (role, text) => `window.__sent.some((e) => e.url === "/api/live/turns" && !e.open && e.status === 200 && e.body.role === ${fmt(role)} && e.body.text.endsWith(${fmt(text)}))`;
async function say(text) {
	await emit({ type: "user_text", text, final: true });
	await waitFor(stored("owner", text), `owner turn stored: ${text}`);
}
async function reply(text) {
	await emit({ type: "assistant_text", text, final: true });
	await waitFor(stored("assistant", text), `assistant turn stored: ${text}`);
}
async function callTool(name, args = {}) {
	const id = `qa-tool-${++toolIds}`;
	await emit({ type: "tool_call", id, name, args });
	await waitFor(`window.__liveFake.toolResults.some((entry) => entry.id === ${fmt(id)})`, `tool ${name}`, 20000);
	return ev(`window.__liveFake.toolResults.find((entry) => entry.id === ${fmt(id)}).result`);
}
async function startTalk() {
	await tap("#talk");
	await waitChip("듣는 중");
	// The greeting is asked for when the vendor first listens; the talk goes on once it is on the screen.
	await waitFor(`window.__sent.some((e) => e.url === "/api/live/greet" && !e.open && e.reply && (e.reply.say === "" || [...document.querySelectorAll("#log .msg.agent .bubble")].some((n) => n.textContent === e.reply.say)))`, "greeting settled");
}
async function type(text) {
	await ev(`(() => { const field = document.getElementById("text"); field.value = ${fmt(text)}; field.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
	await tap("#send");
}
const sentences = (text) => text.split(/(?<=[.?!…])\s+/).filter(Boolean);

// ---------- the organization ----------

let personas = {};
const RETIRED = "퇴직 담당";
async function setupOrg() {
	await command("registry.init", {
		chief: { id: "chief", name: "총괄비서" },
		orgs: [
			{ id: "shop", name: "상점", head: { id: "shop-head", name: "상점장" } },
			{ id: "dev", name: "개발", head: { id: "dev-head", name: "개발장" } },
		],
	});
	seedPersona(orgHome, { id: "care", org: "shop", name: "고객 담당", role: "고객 응대", mission: "문의에 답합니다", owns: ["support"] });
	seedPersona(orgHome, { id: "design", org: "dev", name: "디자인 담당", role: "디자인", mission: "화면과 인쇄물을 만듭니다", owns: ["design"] });
	seedPersona(orgHome, { id: "gone", org: "shop", name: RETIRED, role: "재고", mission: "재고를 셌니다", owns: ["stock"], state: "retired" });
	const state = await orgState();
	personas = Object.fromEntries(state.personas.map((persona) => [persona.id, persona]));
	// Every persona's memory is there, so a launch needs no onboarding first.
	for (const persona of state.personas) fs.mkdirSync(path.join(memoryRoot, "agents", persona.memoryId, "repo"), { recursive: true });
	// The sweep's one notice slot is free all through the run: quiet hours lie hours away from now, and the day's cap is high.
	const hour = Math.floor((Date.now() + tzOffsetMin(state.policy.tz) * 60000) / 3600000) % 24;
	const at = (shift) => `${String((hour + shift) % 24).padStart(2, "0")}:00`;
	await setPolicy("nudge.quiet", { from: at(6), to: at(7) });
	await setPolicy("nudge.maxPerDay", 100);
}

// ---------- scenarios ----------

async function s1(size) {
	const w = size.width;
	await fresh("", size);
	await startTalk();
	const id = await convId();
	const greeting = (await conversation(id)).turns.map((turn) => [turn.role, turn.text]);
	const shown = await ev(`[...document.querySelectorAll("#log .msg .bubble")].map((n) => n.textContent)`);
	check(`F5a ${w} before any owner turn the talk holds one assistant turn, the greeting with the chief's name, on the screen too`, greeting.length === 1 && greeting[0][0] === "assistant" && greeting[0][1].includes(personas.chief.name) && fmt(shown) === fmt([greeting[0][1]]), fmt({ greeting, shown }));
	await shots("F5a-greeting");
	await say("오늘 일정 알려 줘");
	await reply("오늘은 일정이 두 개 있습니다.");
	await say("첫 번째는 언제야");
	const turns = (await conversation(id)).turns.slice(1).map((turn) => [turn.role, turn.text]);
	const now = await chip();
	check(`S1 ${w} one tap starts the talk, and two owner turns with a reply between them pass with no further tap`, now === "듣는 중" && fmt(turns) === fmt([["owner", "오늘 일정 알려 줘"], ["assistant", "오늘은 일정이 두 개 있습니다."], ["owner", "첫 번째는 언제야"]]), fmt({ now, turns }));
	await shots("S1");
	return id;
}

async function s3(id) {
	const before = (await fake()).interrupts;
	await emit({ type: "assistant_text", text: "다음 주 일정은 화요일에", final: false });
	await waitChip("말하는 중");
	await say("잠깐만");
	await waitFor(`document.querySelector("#log .msg.agent.cut .state")?.textContent === "끊김"`, "reply marked cut");
	const turn = (await conversation(id)).turns.find((entry) => entry.role === "assistant" && entry.text === "다음 주 일정은 화요일에");
	const after = (await fake()).interrupts;
	check("S3 owner speech during a reply marks it interrupted on the page and on the server, and the fake records the stop", turn?.interrupted === true && after === before + 1 && (await chip()) === "듣는 중", fmt({ turn, before, after }));
	await shots("S3");
}

// GPT-Live's order: the vendor speaks the answer while the owner's question is still an interim transcript.
async function s3b(id) {
	const before = (await fake()).interrupts;
	const cutBefore = await ev(`document.querySelectorAll("#log .msg.agent.cut").length`);
	await emit({ type: "user_text", text: "무슨 결정", final: false });
	await emit({ type: "state", state: "speaking" });
	await emit({ type: "assistant_text", text: "확인해 볼게요.", final: false });
	await emit({ type: "assistant_text", text: " 결정이 네 건 있습니다.", final: false });
	await emit({ type: "assistant_text", text: "", final: true });
	await emit({ type: "state", state: "listening" });
	await waitFor(stored("assistant", "결정이 네 건 있습니다."), "answer stored");
	const turns = (await conversation(id)).turns.slice(-2).map((entry) => [entry.role, entry.text, entry.interrupted]);
	const after = (await fake()).interrupts;
	const cutAfter = await ev(`document.querySelectorAll("#log .msg.agent.cut").length`);
	check("S3b an answer that starts while its question is still being transcribed plays to its end: no stop, no 끊김, the question stored before it", after === before && cutAfter === cutBefore && fmt(turns) === fmt([["owner", "무슨 결정", false], ["assistant", "확인해 볼게요. 결정이 네 건 있습니다.", false]]), fmt({ before, after, cutBefore, cutAfter, turns }));
	await shots("S3b");
}

async function s4(id) {
	const text = "현수막 안내 링크는 https://example.com/hall-guide 로 넣어 줘";
	const before = (await fake()).interrupts;
	await emit({ type: "assistant_text", text: "행사장 후보를 정리하고", final: false });
	await waitChip("말하는 중");
	await type(text);
	await waitFor(stored("owner", text), "typed turn stored");
	const bubbles = await ev(`[...document.querySelectorAll("#log .msg.user .bubble")].map((n) => n.textContent)`);
	const seen = await fake();
	const server = (await conversation(id)).turns.filter((turn) => turn.text === text);
	check("S4 text typed during a reply stops the reply and appears verbatim in the transcript, on the server and at the vendor", bubbles.at(-1) === text && seen.sent.at(-1)?.text === text && seen.interrupts === before + 1 && server.length === 1 && server[0].via === "keyboard", fmt({ last: bubbles.at(-1), sent: seen.sent, server }));
	const result = await callTool("draft_instruction", { to: "고객 담당", title: "현수막 안내 링크 넣기", body: seen.sent.at(-1).text });
	await waitFor(`!document.getElementById("draft").hidden`, "draft card");
	const card = await draftCard();
	check("S4 the draft body holds the typed text with its URL verbatim", card.body === text && result.draft.body === text, fmt({ card, body: result.draft?.body }));
	await shots("S4");
}

let s2Draft = null;
async function s2() {
	await say("디자인 담당에게 업체 견적 15건 비교해서 18일까지 정리해 달라고 해");
	const result = await callTool("draft_instruction", { to: "디자인 담당", title: "견적 15건 정리", body: "업체 견적 15건을 비교해 표로 정리해 주세요.", due: "2026-12-18" });
	await waitFor(`document.getElementById("draft").dataset.draft === ${fmt(result.draft?.id)}`, "read-back card");
	const card = await draftCard();
	s2Draft = { result, card };
	check("S2 a spoken instruction with an addressee and a due date shows a read-back card with the name, the title and the date", result.ok === true && !card.hidden && card.say.includes("디자인 담당") && card.say.includes("견적 15건 정리") && card.say.includes("2026년 12월 18일"), fmt({ ok: result.ok, say: card.say }));
	await shots("S2");
}

async function s5() {
	const { result } = s2Draft;
	const draftId = result.draft.id;
	await reply(result.speech);
	const empty = async () => (await workItems()).length === 0;
	const noWords = await callTool("confirm_instruction", { draftId });
	check("S5 a confirm right after the read-back, with no owner speech, creates nothing", noWords.ok === false && noWords.code === "needs_tap" && (await empty()), fmt(noWords));
	await say("숫자가 몇이었지?");
	const question = await callTool("confirm_instruction", { draftId });
	check("S5 a question about the number is not a yes and creates nothing", question.ok === false && question.code === "needs_tap" && (await empty()), fmt(question));
	await say("네 아니 보내지 마");
	const negated = await callTool("confirm_instruction", { draftId });
	check("S5 an utterance with a negation marker requires a tap and creates nothing", negated.ok === false && negated.code === "needs_tap" && (await empty()), fmt(negated));
	await say("네 50으로 해 줘");
	const other = await callTool("confirm_instruction", { draftId });
	check("S5 a yes that names another number creates nothing", other.ok === false && other.code === "needs_tap" && (await empty()), fmt(other));
	const revised = await callTool("revise_instruction", { draftId, patch: { title: "견적 50건 정리", body: "업체 견적 50건을 비교해 표로 정리해 주세요." } });
	await waitFor(`Number(document.getElementById("draft").dataset.revision) === ${result.draft.revision + 1}`, "new revision on the card");
	const card = await draftCard();
	check("S5 the new revision's card and read-back hold 50 and no longer 15", card.id === draftId && card.say.includes("50") && !card.say.includes("15") && card.body.includes("50") && !card.body.includes("15") && revised.speech.includes("50") && !revised.speech.includes("15"), fmt({ card, speech: revised.speech }));
	await reply(revised.speech);
	await say("네");
	const refused = await callTool("confirm_instruction", { draftId });
	check("S5 a plain spoken yes leaves the card open and creates nothing", refused.code === "needs_tap" && await empty() && !(await draftCard()).hidden, fmt(refused));
	await tap("#draftSend");
	await waitFor(`document.getElementById("draft").hidden`, "card gone after tap");
	const items = await workItems();
	check("S5 the tap creates exactly one work item with the displayed revision", items.length === 1 && items[0].body.includes("50") && !items[0].body.includes("15"), fmt(items));
	await shots("S5");
}

const ROOT = "t-qa-fall";
async function s6(id) {
	await say("가을 행사 준비 이야기 하자");
	await callTool("topic", { move: "open", id: ROOT, title: "가을 행사 준비", question: "가을 행사를 어떻게 준비할까?" });
	const branch = await callTool("topic", { move: "branch", id: `${ROOT}-hall`, parent: ROOT, title: "행사장 대관" });
	await waitFor(`!document.getElementById("topic").hidden && [...document.querySelectorAll("#topicBody [data-topic]")].some((el) => el.textContent === "행사장 대관")`, "branch on the topic line");
	check("S6 a branch move shows the topic title on the topic line", (await ev(`document.getElementById("topicRoot").textContent`)) === "가을 행사를 어떻게 준비할까?" && branch.topic?.current?.title === "행사장 대관", fmt(branch.topic?.current));
	check("S6 the vendor receives a result whose speech names the branch's title", branch.speech.includes("행사장 대관"), fmt(branch.speech));
	const merged = await callTool("topic", { move: "merge", id: `${ROOT}-hall`, conclusion: "시청 강당을 빌린다", effect: "adopted" });
	const where = await callTool("where_are_we");
	check("S6 after a merge with a conclusion, where_are_we lists it under decided and the node leaves the open list", merged.ok === true && where.topic.decided.some((entry) => entry.title === "행사장 대관" && entry.conclusion === "시청 강당을 빌린다") && !where.topic.open.some((node) => node.id === `${ROOT}-hall`), fmt(where.topic.decided));
	check("S6 where_are_we shows the root question", where.topic.root.question === "가을 행사를 어떻게 준비할까?" && (await ev(`document.getElementById("topicRoot").textContent`)) === "가을 행사를 어떻게 준비할까?", fmt(where.topic.root));
	await callTool("topic", { move: "branch", id: `${ROOT}-page`, parent: ROOT, title: "안내 페이지" });
	await callTool("topic", { move: "branch", id: `${ROOT}-food`, parent: ROOT, title: "간식 준비" });
	await waitFor(`document.querySelectorAll("#topicBody [data-topic]").length === 2`, "two open rows");
	const rows = await ev(`({ sum: document.getElementById("topicSum").textContent, rows: [...document.querySelectorAll("#topicBody [data-topic]")].map((el) => el.dataset.topic) })`);
	check("S6 the open list shows only open nodes, with their count", rows.sum === "열린 갈래 2" && fmt(rows.rows) === fmt([`${ROOT}-page`, `${ROOT}-food`]), fmt(rows));
	await ev(`(() => { const head = document.getElementById("topicHead"); if (head.getAttribute("aria-expanded") !== "true") head.click(); return true; })()`);
	await frames();
	await tap(`#topicBody [data-topic="${ROOT}-page"]`);
	await waitFor(`document.querySelector('#topicBody [data-topic="${ROOT}-page"]').getAttribute("aria-current") === "true"`, "current mark");
	const current = (await conversation(id)).topic.current.id;
	const moved = await cmds("topic.move");
	check("S6 a tap on an open node makes it the current topic", current === `${ROOT}-page` && moved.length === 1 && moved[0].ok === true && moved[0].args.move === "resume", fmt({ current, moved }));
	await shots("S6");
}

async function s10() {
	const node = `${ROOT}-banner`;
	const key = `topic-${node}`;
	await callTool("topic", { move: "branch", id: node, parent: ROOT, title: "현수막 시안" });
	await callTool("topic", { move: "park", id: node, resume: { when: new Date(Date.now() - 60000).toISOString() } });
	await until(() => fs.existsSync(path.join(orgHome, "reminders", `${key}.json`)), "topic reminder from the sweep");
	const first = await callTool("next_item");
	const chief = personas.chief.name;
	check("S10 a parked topic past its resume time is the first next_item, and its speech starts with the sender's name", first.item?.kind === "reminder" && first.item?.id === key && first.speech.startsWith(chief), fmt({ item: first.item, speech: first.speech }));
	await emit({ type: "assistant_text", text: first.speech.slice(0, 6), final: false });
	await ev(`(window.dispatchEvent(new Event("offline")), true)`);
	await waitChip("오프라인");
	await ev(`(window.dispatchEvent(new Event("online")), true)`);
	await waitChip("듣는 중");
	const again = await callTool("next_item");
	check("S10 after a reply cut by a dropped connection, the same item is the first next_item again", again.item?.id === key && (await cmds("reminder.heard")).length === 0, fmt(again.item));
	await reply(again.speech);
	await waitCmd("reminder.heard");
	const heard = await cmds("reminder.heard");
	const after = await callTool("next_item");
	check("S10 the item is gone only after it was spoken to the end", heard.length === 1 && heard[0].ok === true && heard[0].args.key === key && after.item?.id !== key && !fs.existsSync(path.join(orgHome, "reminders", `${key}.json`)), fmt({ heard, after: after.item }));
	await shots("S10");
}

let s9Work = null;
async function s9() {
	await openRoster();
	const groups = await ev(`[...document.querySelectorAll("#rosterBody .group h2")].map((h) => h.textContent)`);
	check("S9 the status strip lists both organizations", groups.includes("상점") && groups.includes("개발"), fmt(groups));
	await tap(`#rosterBody [data-pick="persona"][data-id="care"]`);
	await waitFor(`document.getElementById("rosterSum").textContent.includes("고객 담당")`, "addressee picked");
	await say("안내문을 더 짧게 다듬어 달라고 해");
	const result = await callTool("draft_instruction", { title: "행사 안내문 다듬기", body: "행사 안내문을 더 짧게 다듬어 주세요." });
	await waitFor(`document.getElementById("draft").dataset.draft === ${fmt(result.draft?.id)}`, "draft card");
	const card = await draftCard();
	check("S9 a tap on a persona sets the addressee of the next draft", result.draft?.to?.personaId === "care" && card.say.includes("고객 담당"), fmt({ to: result.draft?.to, say: card.say }));
	await shots("S9-draft");
	await tap("#draftSend");
	await waitFor(`document.getElementById("draft").hidden`, "sent by the button");
	const item = await until(async () => (await workItems()).find((entry) => entry.title === "행사 안내문 다듬기"), "confirmed item");
	const docket = await routeDocket(item.id);
	const read = await api("GET", `/api/org/dockets/${docket.id}?session=${encodeURIComponent(docket.sessionId)}`);
	check("S9 the route docket's facts, read with its session id, name the picked persona as requested", read.status === 200 && read.body.facts?.work?.requested === "care", fmt({ status: read.status, work: read.body.facts?.work }));
	const assign = await asSession(docket.sessionId, "work.assign", { workId: item.id, assignee: "care" });
	const order = await orderLaunch(item.id);
	check("S9 the head (by the docket's session id) assigns it, and the launch sink holds an org-order line in that persona's home", assign.body.ok === true && path.resolve(order.cwd) === path.resolve(personas.care.home), fmt({ assign: assign.body.ok, cwd: order.cwd, home: personas.care.home }));
	s9Work = { id: item.id, head: docket.sessionId, order: order.sessionId };
	await shots("S9");
}

async function s7() {
	const workId = s9Work.id;
	const report = [
		`행사 안내문을 ${workId} 건으로 다듬었고 새 안내문은 https://example.com/notice/v2 에 올렸으며 비용은`,
		"| 인쇄비 | 칠만 원 |",
		"표와 같습니다. 문장은 절반으로 줄였습니다. 사진은 두 장만 남겼습니다. 내일 아침에 다시 확인하겠습니다.",
	].join("\n");
	const steps = [
		await asSession(s9Work.order, "work.ack", { workId }),
		await asSession(s9Work.order, "work.report", { workId, report: { summary: report, speakable: report, evidence: [], doneWhen: [], asks: [] } }),
		await asSession(s9Work.head, "work.check", { workId, accept: true }),
	].map((out) => out.body.ok);
	const before = await cards();
	const told = await callTool("next_item");
	await waitFor(`document.querySelectorAll("#log [data-card]").length === ${before + 1}`, "report card");
	const speech = told.speech;
	const spoken = sentences(speech);
	const clean = ["https://", "example.com", workId, "인쇄비", "칠만"].every((part) => !speech.includes(part));
	check("S7 a four-sentence report is spoken as at most two sentences without its URL, table row or work id", steps.every(Boolean) && told.item?.kind === "report" && told.item?.id === workId && spoken.length <= 2 && clean, fmt({ steps, item: told.item, speech }));
	check("S7 the spoken report begins with the sender's name and ends with the pointer to the screen", speech.startsWith(personas.care.name) && speech.endsWith(SCREEN_POINTER), fmt(speech));
	const shown = await ev(`[...document.querySelectorAll("#log [data-card]")].at(-1).querySelector(".card-lines").textContent`);
	check("S7 the card shows the full text", report.split("\n").every((line) => shown.includes(line)), fmt(shown));
	await reply(speech);
	await waitCmd("work.heard");
	const cardsBefore = await cards();
	const brief = await callTool("get_brief");
	await waitFor(`document.querySelectorAll("#log [data-card]").length > ${cardsBefore}`, "brief card");
	const added = (await cards()) - cardsBefore;
	check("S7 get_brief shows one card for the brief it speaks", brief.ok === true && added === 1 && Array.isArray(brief.card?.lines), fmt({ added, card: brief.card }));
	await shots("S7");
}

async function s11() {
	const cwd = path.join(tmp, "shop-site");
	fs.mkdirSync(cwd, { recursive: true });
	await api("GET", `/api/here?cwd=${encodeURIComponent(cwd)}&session=${OWNER_SID}`);
	await api("POST", `/api/threads/${OWNER_SID}/meta`, { cwd, title: "결제 화면 고치기" });
	await fresh();
	await openRoster();
	await waitFor(`document.querySelector('#rosterBody [data-pick="session"][data-id="${OWNER_SID}"]')`, "session line");
	await tap(`#rosterBody [data-pick="session"][data-id="${OWNER_SID}"]`);
	await waitFor(`document.getElementById("rosterSum").textContent.includes("결제 화면 고치기")`, "session picked");
	await startTalk();
	const id = await convId();
	const text = "저장 버튼도 눌리는지 확인해 줘";
	await say("결제 화면 세션에 저장 버튼도 확인해 달라고 전해 줘");
	const result = await callTool("say_to_session", { thread: "", text });
	await waitFor(`document.getElementById("draft").dataset.draft === ${fmt(result.draft?.id)}`, "session card");
	const card = await draftCard();
	const early = await messagesTo(OWNER_SID, text);
	check("S11 a tap on a session line, then a spoken sentence, shows a read-back card naming that session; nothing reaches the thread yet", result.draft?.to?.session === OWNER_SID && card.say.includes("결제 화면 고치기") && early === 0, fmt({ to: result.draft?.to, say: card.say, early }));
	await shots("S11-card");
	await reply(result.speech);
	await say("네");
	const refused = await callTool("confirm_instruction", { draftId: result.draft.id });
	check("S11 a spoken yes delivers nothing", refused.code === "needs_tap" && await messagesTo(OWNER_SID, text) === 0, fmt(refused));
	await tap("#draftSend");
	await waitFor(`document.getElementById("draft").hidden`, "message card gone after tap");
	const later = await messagesTo(OWNER_SID, text);
	check("S11 after the card tap the text is in the session's thread once", later === 1, fmt(later));
	await shots("S11");
	return id;
}

function writeProposal(input, id) {
	const proposal = openProposal(input, { now: Date.now(), makeId: () => id, policy: DEFAULT_POLICY });
	fs.mkdirSync(path.join(orgHome, "proposals"), { recursive: true });
	fs.writeFileSync(path.join(orgHome, "proposals", `${proposal.id}.json`), fmt(proposal));
	return proposal;
}

async function s12() {
	const label = "현수막 30만 원 결제";
	// The decision comes the way the kernel opens one: an ask in the report of S5's order, after the head accepts it.
	const item = (await workItems()).find((entry) => entry.title === "견적 50건 정리");
	const head = (await routeDocket(item.id)).sessionId;
	await asSession(head, "work.assign", { workId: item.id, assignee: "design" });
	const order = (await orderLaunch(item.id)).sessionId;
	const ask = { id: "a1", question: "현수막을 지금 주문할까요?", options: [{ value: "finish", label, why: "행사가 다음 주입니다", rec: true }, { value: "continue", label: "보류", why: "", rec: false }], effectKind: "spend", reversible: "yes" };
	const report = { summary: "견적 50건을 표로 정리했습니다.", speakable: "견적 50건을 표로 정리했습니다.", evidence: [], doneWhen: [], asks: [ask] };
	const steps = [
		await asSession(order, "work.ack", { workId: item.id }),
		await asSession(order, "work.report", { workId: item.id, report }),
		await asSession(head, "work.check", { workId: item.id, accept: true }),
	].map((out) => out.body.ok);
	const proposal = await until(async () => (await api("GET", `/api/org/proposals?workId=${item.id}`)).body.items.find((entry) => entry.family === "ask"), "ask opened");
	if (!steps.every(Boolean) || proposal.effect.kind !== "spend") throw new Error(`ask not opened: ${fmt({ steps, effect: proposal.effect })}`);
	await say("현수막 주문해");
	const answer = await callTool("answer", { proposalId: proposal.id, choice: "finish" });
	const selector = `[data-decision-confirm="${proposal.id}"][data-choice="finish"]`;
	await waitFor(`document.querySelector(${fmt(selector)})`, "decision card");
	const card = await ev(`document.querySelector(${fmt(selector)}).closest("[data-card]").textContent`);
	const open = (await proposalOf(proposal.id)).state;
	check("S12 a spoken answer leaves the decision open and shows both option buttons", answer.code === "needs_tap" && open === "open" && card.includes(label) && card.includes("보류") && card.includes(proposal.question), fmt({ code: answer.code, open, card }));
	await shots("S12");
	await tap(selector);
	const settled = await until(async () => { const p = await proposalOf(proposal.id); return p.state === "accepted" && p; }, "decision accepted after tap");
	check("S12 only the tap on that card accepts it", settled.answers.length === 1 && settled.answers[0].via === "screen", fmt(settled.answers));
}

async function s13() {
	const proposal = writeProposal({
		family: "budget", org: "shop", workId: null, question: "상점 예산을 올릴까요?", text: "상점 주간 예산을 150달러로 올릴지 정해 주세요.", speakable: "상점 주간 예산을 150달러로 올릴지 정해 주세요.",
		options: [{ value: "raise", label: "150달러로 올리기", args: { id: "shop", usd: 150 } }, { value: "wait", label: "기다리기" }],
		effect: { kind: "budget_change", reversible: "yes", withinGoal: true, withinBudget: false },
	}, "p-261208-qabudg");
	await say("예산 올려");
	const first = await callTool("answer", { proposalId: proposal.id, choice: "raise" });
	check("S13 a spoken answer to a budget change produces a card without settling", first.code === "needs_tap" && !!first.card && (await proposalOf(proposal.id)).state === "open", fmt(first));
	await reply(first.speech);
	await say("네 200달러로 해 줘");
	const other = await callTool("answer", { proposalId: proposal.id, choice: "wait" });
	const all = `[data-decision-confirm="${proposal.id}"]`;
	const cardInfo = () => ev(`(() => {
		const buttons = [...document.querySelectorAll(${fmt(all)})];
		return { choices: buttons.map((button) => button.dataset.choice), terms: buttons[0]?.closest("[data-card]").textContent };
	})()`);
	const before = await cardInfo();
	check("S13 naming a different option leaves one decision card with the current terms and both options", (await proposalOf(proposal.id)).state === "open" && other.speech.includes("기다리기") && fmt(before.choices) === fmt(["raise", "wait"]) && before.terms.includes(proposal.revisions[0].text), fmt(before));
	await say("네");
	check("S13 a spoken yes still leaves the decision open", (await proposalOf(proposal.id)).state === "open");
	const head = sinkLines().find((line) => line.cwd === personas["shop-head"].home);
	const revised = await asSession(head.sessionId, "proposal.revise", {
		proposalId: proposal.id, form: "short", text: "", speakable: "상점 주간 예산: 이번 주 상한은 그대로 150달러입니다.",
	});
	if (!revised.body.ok) throw new Error(fmt(revised.body));
	const newCard = await callTool("answer", { proposalId: proposal.id });
	check("S13 a speakable-only revision exposes the new wording in the card and speech", newCard.card.decision.revision === 2 && newCard.card.lines.includes("상점 주간 예산: 이번 주 상한은 그대로 150달러입니다.") && newCard.speech.includes("150달러"), fmt(newCard));
	const textDecision = writeProposal({ family: "survey", org: "shop", question: "Which date works?", effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true } }, "p-261208-qatext");
	const parked = writeProposal({ family: "survey", org: "shop", question: "Ask again later?", options: [{ value: "wait", label: "Wait" }], effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true } }, "p-261208-qapark");
	await callTool("answer", { proposalId: textDecision.id });
	await callTool("answer", { proposalId: parked.id });
	const parkedSelector = `[data-decision-confirm="${parked.id}"]`;
	await callTool("later", { id: parked.id });
	await waitFor(`!document.querySelector(${fmt(parkedSelector)})`, "the deferred decision leaves");
	const selector = `${all}[data-choice="raise"]`;
	await waitFor(`document.querySelector(${fmt(selector)})`, "budget answer card");
	await visit(`?c=${await convId()}`);
	await waitFor(`document.querySelector(${fmt(selector)})`, "restored budget card");
	const restored = await cardInfo();
	const textButton = `[data-decision-confirm="${textDecision.id}"]`;
	const field = `[data-card]:has(${textButton}) [data-decision-text]`;
	await waitFor(`document.querySelector(${fmt(field)})`, "restored optionless decision field");
	check("S13 reload restores both open cards with current wording, but not the parked card", fmt(restored.choices) === fmt(["raise", "wait"]) && restored.terms.includes("이번 주 상한은") && !restored.terms.includes("올릴지 정해 주세요") && !(await ev(`!!document.querySelector(${fmt(parkedSelector)})`)), fmt(restored));
	await waitChip("듣는 중");
	await shots("S13");
	const exact = "Tuesday 15:30";
	check("F: the decision has dictation instead of Later", await ev("!!document.querySelector('#log [data-dictate]') && !document.querySelector('#log [data-later]')"));
	const dictate = field.replace("[data-decision-text]", "[data-dictate]");
	await tap(dictate);
	await ev(`(() => { const result = [{ transcript: ${fmt(exact)} }]; result.isFinal = true; const r = window.__dictation; r.onresult({ resultIndex: 0, results: [result] }); })()`);
	check("F: dictated text is editable and has not answered the decision", await ev(`document.querySelector(${fmt(field)}).value`) === exact && (await proposalOf(textDecision.id)).state === "open");
	await tap(textButton);
	check("F: answering the card aborts its active microphone", await ev("window.__dictation.aborted === true"));
	const answeredText = await until(async () => (await proposalOf(textDecision.id)).answers[0], "exact text answer committed");
	check("S13 optionless decision commits exact text only on its button", answeredText.text === exact && answeredText.choice === null && answeredText.via === "screen", fmt(answeredText));
	await tap(selector);
	const after = await until(async () => { const p = await proposalOf(proposal.id); return p.state === "accepted" && p; }, "budget accepted after tap");
	await waitFor(`!document.querySelector(${fmt(selector)}) && [...document.querySelectorAll("#log .msg.sys")].some((node) => node.textContent === "답을 전했습니다")`, "browser acknowledged the budget decision");
	const shop = (await orgState()).orgs.find((entry) => entry.id === "shop");
	check("S13 the card tap accepts revision 2 and applies the displayed budget exactly once", after.answers.length === 1 && after.answers[0].revision === 2 && after.answers[0].via === "screen" && shop.budget.usd === 150, fmt({ state: after.state, budget: shop.budget }));
}

async function s15() {
	const before = (await fake()).interrupts;
	await emit({ type: "assistant_text", text: "예산은 이번 주부터 바뀝니다", final: false });
	await waitChip("말하는 중");
	await tap("#phase");
	await waitChip("듣는 중");
	const after = (await fake()).interrupts;
	const cut = await ev(`[...document.querySelectorAll("#log .msg.agent")].at(-1).classList.contains("cut")`);
	check("S15 a tap on the state chip during a reply stops it and the chip reads 듣는 중", after === before + 1 && cut, fmt({ before, after, cut }));
	await shots("S15");
}

async function s14(id) {
	await ev(`(window.__qaMark = "same page", true)`);
	const turns = await ev(`document.querySelectorAll("#log .msg:not(.card)").length`);
	await setPolicy("voice.allowed", []);
	await waitFor(`document.getElementById("vendor").textContent === "글자만" && window.__liveFake.stops === 1`, "typed after the allow list emptied");
	const seen = await ev(`({ mark: window.__qaMark, turns: document.querySelectorAll("#log .msg:not(.card)").length, stops: window.__liveFake.stops, vendor: document.getElementById("vendor").textContent, chip: document.getElementById("phaseText").textContent })`);
	check("S14 an emptied allow list stops the fake vendor without a reload or a new turn, and the talk goes on typed (글자만)", seen.mark === "same page" && seen.turns === turns && seen.stops === 1 && seen.vendor === "글자만", fmt(seen));
	await shots("S14-stopped");
	await visit(`?c=${id}`);
	await waitFor(`document.getElementById("vendor").textContent === "글자만" && window.__sent.some((e) => e.url === "/api/live/vendor" && e.reply)`, "typed after the reload");
	const media = await ev(`({ ...window.__media })`);
	const chosen = await ev(`({ vendors: window.__sent.filter((e) => e.url === "/api/live/vendor").map((e) => e.reply && e.reply.vendor), voice: window.__sent.filter((e) => e.url === "/api/live/watch" || e.url === "/api/live/session").length, fake: typeof window.__liveFake, label: document.getElementById("vendor").textContent })`);
	check("S14 after a reload the server names the text vendor, no voice vendor starts, and nothing reaches a microphone or a speech service", chosen.vendors.length > 0 && chosen.vendors.every((vendor) => vendor === "text") && chosen.voice === 0 && chosen.fake === "undefined" && chosen.label === "글자만" && Object.values(media).every((count) => count === 0), fmt({ chosen, media }));
	const drafts = draftFiles();
	await type("행사 현수막 문구를 정리해 줘");
	await waitFor(`!document.getElementById("draft").hidden && document.getElementById("draftSay").textContent !== ""`, "typed read-back");
	const card = await draftCard();
	check("S14 a typed instruction is still read back on the screen", card.say.includes("행사 현수막 문구를 정리해 줘") && draftFiles() === drafts + 1 && Object.values(await ev(`({ ...window.__media })`)).every((count) => count === 0), fmt(card));
	await shots("S14");
	await setPolicy("voice.allowed", VOICES);
}

const visibility = (state) => ev(`(Object.defineProperty(document, "visibilityState", { configurable: true, get: () => ${fmt(state)} }), document.dispatchEvent(new Event("visibilitychange")), true)`);

async function s8Talk() {
	await fresh("?hold=400");
	await startTalk();
	const wake = () => ev(`({ requests: window.__wake.requests, releases: window.__wake.releases, type: window.__wake.sentinels.at(-1)?.type })`);
	const first = await wake();
	await visibility("hidden");
	await visibility("visible");
	await waitFor(`window.__wake.requests === 2`, "second wake request");
	const second = await wake();
	check("S8 wake: a started talk keeps the screen on, and hidden then visible takes the lock again", first.requests === 1 && first.type === "screen" && second.requests === 2 && second.releases === 1, fmt({ first, second }));

	await ev(`(() => { const field = document.getElementById("text"); field.value = "주머니에서 눌린 글"; field.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
	const sendAt = await point("#send");
	await tap("#pocketOn");
	const userTurns = await ev(`document.querySelectorAll("#log .msg.user").length`);
	await mouse("mousePressed", sendAt);
	await mouse("mouseReleased", sendAt);
	const locked = await ev(`({ open: document.getElementById("pocket").open, field: document.getElementById("text").value, turns: document.querySelectorAll("#log .msg.user").length })`);
	check("S8 pocket: the lock swallows a tap on the send button", locked.open === true && locked.field === "주머니에서 눌린 글" && locked.turns === userTurns, fmt(locked));
	await shots("S8-pocket");
	await mouse("mousePressed", sendAt);
	await waitFor(`!document.getElementById("pocket").open`, "lifted by holding", 5000);
	await mouse("mouseReleased", sendAt);
	await frames();
	check("S8 pocket: holding lifts it and presses nothing under it", (await ev(`document.querySelectorAll("#log .msg.user").length`)) === userTurns);
	await ev(`(document.getElementById("text").value = "", true)`);

	const id = await convId();
	await say("고객 담당에게 문의 답장 서식을 만들어 달라고 해");
	const result = await callTool("draft_instruction", { to: "고객 담당", title: "문의 답장 서식 만들기", body: "자주 오는 문의에 쓸 답장 서식을 만들어 주세요." });
	await reply(result.speech);
	const before = await ev(`[...document.querySelectorAll("#log .msg:not(.card) .bubble")].map((n) => n.textContent)`);
	await tap("#talk");
	await waitChip("끝남");
	const ended = await wake();
	check("S8 wake: ending the talk releases the lock", ended.releases === ended.requests, fmt(ended));
	await visit(`?c=${id}`);
	const after = await ev(`({ turns: [...document.querySelectorAll("#log .msg:not(.card) .bubble")].map((n) => n.textContent), draft: document.getElementById("draft").hidden ? null : document.getElementById("draft").dataset.draft })`);
	check("S8 resume: a reload with ?c shows the earlier turns and the open draft", fmt(after.turns) === fmt(before) && after.draft === result.draft.id, fmt(after));
	await shots("S8-resumed");
}

async function s8Outbox() {
	await fresh();
	const lost = "행사장 견적 세 곳을 금요일까지 받아 줘";
	const drafts = draftFiles();
	await cdp("Network.enable");
	await cdp("Network.setBlockedURLs", { urls: ["*/api/live/turn", "*/api/live/turns"] });
	// The two lines the blocked turn routes cause: the outbox post and the typed vendor's own post fail.
	allowed = ["live: turn not stored Failed to fetch", "live: vendor error TypeError"];
	await type(lost);
	await waitFor(`document.querySelector("#log .msg.user .state.warn")`, "not delivered");
	const id = await convId();
	const kept = await ev(`JSON.parse(localStorage.getItem("inbox.live.outbox.${id}"))`);
	check("S8 a turn typed while the server cannot be reached is kept in the browser", kept.length === 1 && kept[0].turn.text === lost && kept[0].stored === false, fmt(kept));
	await go("about:blank");
	await cdp("Network.setBlockedURLs", { urls: [] });
	allowed = null;
	await visit();
	await waitFor(`localStorage.getItem("inbox.live.outbox.${id}") === null && !document.getElementById("draft").hidden`, "delivered after the reload");
	const owner = (await conversation(id)).turns.filter((turn) => turn.text === lost);
	const posts = await ev(`window.__sent.filter((e) => e.url === "/api/live/turn").length`);
	check("S8 after a reload it is posted exactly once and gives exactly one read-back draft", owner.length === 1 && posts === 1 && draftFiles() === drafts + 1 && (await conversation(id)).draft !== null, fmt({ owner: owner.length, posts, drafts: [drafts, draftFiles()] }));
	await shots("S8-outbox");

	const held = "견적서는 표로 정리해 줘";
	await ev(`(sessionStorage.setItem("qa.hold", "/api/live/turn"), true)`);
	await type(held);
	await waitFor(`window.__sent.some((e) => e.held && e.serverDone && e.body.text === ${fmt(held)})`, "held turn reached the server");
	const heldId = await ev(`window.__sent.find((e) => e.held).body.turnId`);
	await ev(`(sessionStorage.removeItem("qa.hold"), true)`);
	await visit(`?c=${id}`);
	await waitFor(`window.__sent.some((e) => e.url === "/api/live/turn" && !e.open && e.body.turnId === ${fmt(heldId)})`, "held turn sent again");
	const stored = (await conversation(id)).turns.filter((turn) => turn.text === held);
	check("S8 a turn whose answer was held back survives a reload made before any answer and is stored once", stored.length === 1 && stored[0].turnId === heldId && draftFiles() === drafts + 1, fmt({ stored, drafts: draftFiles() }));

	const draft = (await conversation(id)).draft;
	const change = "기한만 12월 20일로 바꿔 줘";
	fs.writeFileSync(path.join(modelSink, "answers.json"), fmt([
		fmt({ say: "", tool: { name: "revise_instruction", args: { draftId: draft.id, patch: { due: "2026-12-20" } } } }),
		fmt({ say: "기한을 바꿨습니다.", tool: null }),
	]));
	await type(change);
	await waitFor(`Number(document.getElementById("draft").dataset.revision) === ${draft.revision + 1}`, "revised draft");
	const request = sinkRequests().find((entry) => entry.prompt.includes(`owner: ${change}`));
	check("S8 the change request reaches the model with the draft's id and the earlier turns", request?.purpose === "intake" && request.prompt.includes(draft.id) && request.prompt.includes(lost) && request.prompt.includes(held), fmt(request && { purpose: request.purpose, prompt: request.prompt }));
	const after = (await conversation(id)).draft;
	check("S8 the scripted answer changes the due date of that same draft and no second draft appears", after.id === draft.id && after.revision === draft.revision + 1 && after.due === "2026-12-20" && draftFiles() === drafts + 1, fmt({ before: [draft.id, draft.revision, draft.due], after: [after.id, after.revision, after.due] }));
	await shots("S8");
}

async function sIdentity() {
	const text = "우리 팀은 어떻게 구성돼 있어";
	// Plain answers after the scripted ones of S8, so these turns and the next scenario's get a reply without a tool.
	const answers = JSON.parse(fs.readFileSync(path.join(modelSink, "answers.json"), "utf8"));
	fs.writeFileSync(path.join(modelSink, "answers.json"), fmt([...answers, fmt({ say: "팀은 두 개입니다.", tool: null }), fmt({ say: "알겠습니다.", tool: null })]));
	await fresh();
	await type(text);
	await waitFor(`window.__sent.some((e) => e.url === "/api/live/turn" && !e.open && e.body.text === ${fmt(text)})`, "roster question answered");
	const requests = sinkRequests().filter((entry) => entry.prompt.includes(`owner: ${text}`));
	const names = (await orgState()).personas.map((persona) => persona.name);
	const request = requests[0];
	const system = request?.systemPrompt;
	check("F5b the roster question reaches the model once, as the chief: no OmO in its system prompt, the chief and every active persona in its prompt, no retired one", requests.length === 1 && typeof system === "string" && system !== "" && !system.includes("OmO") && request.prompt.includes(personas.chief.name) && names.length === 5 && names.every((name) => request.prompt.includes(name)) && !names.includes(RETIRED) && !request.prompt.includes(RETIRED), fmt({ count: requests.length, names, prompt: request?.prompt }));
	await shots("F5b-roster");
}

// The QA server cannot reach a paid vendor, so the state a 402 leaves is seeded: a key, openai-live allowed, and the
// conversation's recorded fallback. The server's vendor choice then carries it, as it does after a real refusal.
async function sFallback() {
	const id = "qa-fallback";
	const keys = path.join(home, "live-keys.json");
	fs.writeFileSync(keys, fmt({ openai: "qa-dummy-key", gemini: null }));
	await setPolicy("voice.allowed", VOICES);
	fs.mkdirSync(path.join(home, "data", "live", id), { recursive: true });
	fs.writeFileSync(path.join(home, "data", "live", id, "state.json"), fmt({ fallback: { from: "openai-live", reason: "크레딧 없음", at: Date.now() } }));
	await fresh(`?c=${id}`);
	await startTalk();
	const seen = await ev(`(() => { const note = document.getElementById("fallbackNote"); return { text: note.textContent, shown: !note.hidden && note.getBoundingClientRect().height > 0, vendor: document.getElementById("vendor").textContent, choices: window.__sent.filter((e) => e.url === "/api/live/vendor").map((e) => e.reply && [e.reply.vendor, e.reply.fallback]), notice: !document.getElementById("notice").hidden }; })()`);
	const fromServer = seen.choices.length > 0 && seen.choices.every((choice) => choice && choice[1]?.from === "openai-live" && choice[1]?.reason === "크레딧 없음");
	check("F5c a conversation whose paid vendor failed with 402 shows the fallback line from the server's vendor choice, and the talk goes on with another vendor", fromServer && seen.shown && seen.text === "GPT-Live 시작 실패: 크레딧 없음" && ["브라우저 음성", "테스트"].includes(seen.vendor) && (await chip()) === "듣는 중" && !seen.notice, fmt(seen));
	await shots("F5c-fallback");
	fs.rmSync(keys);
}

async function handOver(intent) {
	await say(intent);
	const result = await callTool("ask_chief", { intent });
	if (!result.ok) throw new Error(`ask_chief refused: ${fmt(result)}`);
	// The fake doesn't improvise transcripts: return the actual tool speech as its final reply.
	await reply(result.speech);
	return until(() => docketFiles().find((d) => d.id === result.inquiry.id && d.state === "launched" &&
		d.sessionId && sinkLines().some((line) => line.sessionId === d.sessionId)), "chief inquiry launched");
}

const answerLines = ["금요일 오후를 권합니다.", `참석자 확인 번호: ${"A72B9C".repeat(16)}`, "목요일까지 참석 여부를 확인하세요."];
const holds = `window.__sent.filter((e) => e.url === "/api/live/inquiries")`;
const receipts = `window.__sent.filter((e) => e.body?.verb === "inquiry.heard")`;
const receiptLog = `${receipts}.map((e) => ({ args: e.body.args, ok: e.reply?.ok, spoken: e.spoken, ...e.reply?.result }))`;
function receiptFor(entry, docket, claim = false) {
	return entry.ok && entry.args.docketId === docket.id && entry.args.state === "answered" &&
		(claim ? entry.args.speak === true : !Object.hasOwn(entry.args, "speak") && entry.speak === false && Number.isFinite(entry.toldAt));
}

function voiced(receipts, docket, text) {
	return receipts.length === 2 && receiptFor(receipts[0], docket, true) && receipts[0].speak === true &&
		receipts[0].toldAt === null && receipts[0].spoken !== text && receiptFor(receipts[1], docket) && receipts[1].spoken === text;
}
const spoken = () => ev(`window.__liveFake.spoken ?? []`);
const transcript = () => ev(`({
	cards: document.querySelectorAll("#log [data-card]").length,
	agent: document.querySelectorAll("#log .agent[data-turn]").length,
	owner: document.querySelectorAll("#log .user[data-turn]").length
})`);

async function chiefAnswers(docket) {
	// The sink shares its cursor across conversations. Supply one summary per answer, replacing any unused replies.
	const answers = path.join(modelSink, "answers.json");
	const prior = JSON.parse(fs.readFileSync(answers, "utf8"));
	fs.writeFileSync(answers, fmt(Array(prior.length + 1).fill(answerLines[0])));
	const result = await asSession(docket.sessionId, "inquiry.answer", { docketId: docket.id, text: answerLines.join("\n") });
	if (!result.body.ok) throw new Error(`inquiry.answer ${result.status}: ${fmt(result.body)}`);
	await waitFor(`${holds}.some((e, i, all) => e.reply?.items.some((item) => item.id === ${fmt(docket.id)} && item.state === "answered") && all[i + 1])`, "answer delivered and hold renewed");
}

async function answerLog(docket) {
	const seen = await ev(`(() => {
		const cards = [...document.querySelectorAll("#log [data-card]")].filter((n) => n.querySelector(".card-title").textContent === "총괄의 답");
		const turns = [...document.querySelectorAll('#log .agent[data-turn="chief-${docket.id}-answered"] .bubble')];
		const box = cards[0]?.getBoundingClientRect();
		return {
			count: cards.length, lines: [...(cards[0]?.querySelectorAll(".card-lines li") ?? [])].map((n) => n.textContent),
			text: turns.length === 1 ? turns[0].textContent : "",
			scroll: document.documentElement.scrollWidth, left: box?.left, right: box?.right, width: box?.width
		};
	})()`);
	const complete = seen.count === 1 && fmt(seen.lines) === fmt([docket.facts.intent, ...answerLines]) && seen.text === `총괄의 답: ${answerLines[0]}`;
	return { ...seen, complete };
}

async function stoppedTalk(size) {
	await fresh("", size);
	await startTalk();
	const docket = await handOver("행사 날짜를 골라 줘");
	await tap("#talk");
	await waitChip("끝남");
	return docket;
}

async function hiddenChief(size) {
	const docket = await stoppedTalk(size);
	await visibility("hidden");
	await chiefAnswers(docket);
	// Eight animation frames give an immediate renewal loop a chance to produce extra requests.
	for (let i = 0; i < 4; i++) await frames();
	const requests = await ev(`(() => {
		const all = ${holds};
		const delivered = all.findIndex((e) => e.reply?.items.some((item) => item.id === ${fmt(docket.id)} && item.state === "answered"));
		return { renewals: all.length - delivered - 1, open: all.filter((e) => e.open).length };
	})()`);
	const hidden = await answerLog(docket);
	const early = await ev(receiptLog);
	await visibility("visible");
	await waitCmd("inquiry.heard");
	const visible = await ev(receiptLog);
	check(`S-d ${width} hidden answer keeps one hold and acknowledges only when visible`,
		hidden.complete && requests.renewals === 1 && requests.open === 1 && early.length === 0 &&
		visible.length === 1 && receiptFor(visible[0], docket), fmt({ hidden, requests, early, visible }));
}

async function hiddenRunningChief(size) {
	await fresh("", size);
	await startTalk();
	const docket = await handOver("숨은 화면에서 답을 기다립니다");
	await visibility("hidden");
	await ev("(window.__claimGate = Promise.withResolvers(), true)");
	await chiefAnswers(docket);
	await waitFor(`${receipts}.length === 1`, "hidden reservation");
	await emit({ type: "state", state: "speaking" });
	await ev("(window.__claimGate.resolve(), true)");
	await waitCmd("inquiry.heard");
	const busy = await ev(receiptLog);
	const answer = await answerLog(docket);
	await emit({ type: "state", state: "listening" });
	await waitCmd("inquiry.heard", 2);
	const delivered = await ev(receiptLog);
	check(`S-d-live ${width} hidden running talk acknowledges only after accepting speech`,
		answer.complete && busy.length === 1 && voiced(delivered, docket, answer.text) &&
		await ev(`document.visibilityState === "hidden"`) && (await spoken()).filter((line) => line === answer.text).length === 1,
		fmt({ busy, delivered }));
}

async function competingTalks() {
	await fresh();
	await startTalk();
	const docket = await handOver("두 화면에서 같은 답을 기다립니다");
	const id = await convId();
	const other = new Bun.WebView({ width: NARROW.width, height: NARROW.height });
	try {
		await other.navigate("about:blank");
		await other.cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOKS });
		await other.navigate(`${base}/api/health`);
		await other.evaluate(`sessionStorage.setItem("inbox.live.on", ${fmt(`${id} voice`)})`);
		await other.navigate(`${base}/live?c=${id}`);
		await other.evaluate(waitScript(`document.getElementById("phaseText").textContent === "듣는 중" &&
			window.__sent.some((e) => e.url === "/api/live/greet" && !e.open)`, "second talk"));
		const pages = [view, other];
		// Neither page may reach the kernel until both have the card and want to speak.
		for (const page of pages) await page.evaluate("(window.__claimGate = Promise.withResolvers(), true)");
		await chiefAnswers(docket);
		for (const page of pages) await page.evaluate(waitScript(`${receipts}.length && document.querySelector("#log [data-card]")`, "claim requested"));
		const speech = `window.__liveFake.spoken?.filter((line) => line.startsWith("총괄의 답: ")) ?? []`;
		const early = await Promise.all(pages.map((page) => page.evaluate(speech)));
		await Promise.all(pages.map((page) => page.evaluate("(window.__claimGate.resolve(), true)")));
		const results = await Promise.all(pages.map(async (page) => {
			await page.evaluate(waitScript(`${receipts}.length >= 2 && ${receipts}.every((e) => e.reply)`, "claim and visible receipt"));
			return page.evaluate(`({ heard: ${receiptLog}, said: ${speech}, errors: [...window.__errs, ...window.__rejections] })`);
		}));
		check("S-g two listening pages show both cards and only the grant holder speaks",
			!early.flat().length && results.every(({ heard, said, errors }) => !errors.length && heard.length === 2 &&
				receiptFor(heard[0], docket, true) && receiptFor(heard[1], docket) && said.length === Number(heard[0].speak)) &&
			fmt(results.flatMap(({ said }) => said)) === fmt([`총괄의 답: ${answerLines[0]}`]), fmt({ early, results }));
	} finally {
		await other.close();
	}
}

async function chiefRelay(size) {
	await fresh("", size);
	await startTalk();
	const id = await convId();
	const intent = "행사 일정을 검토해 줘";
	const docket = await handOver(intent);
	const inquiries = docketFiles().filter((d) => d.kind === "inquiry" && d.facts.convId === id);
	const shown = await ev(`[...document.querySelectorAll("#log .agent[data-turn] .bubble")].at(-1).textContent`);
	check(`S-a ${width} ask_chief shows the handover and opens one chief inquiry`, shown === `총괄에게 넘겼습니다: ${intent}` &&
		inquiries.length === 1 && inquiries[0].id === docket.id && docket.personaId === personas.chief.id && docket.facts.intent === intent, fmt({ shown, count: inquiries.length }));

	const before = await transcript();
	const said = await spoken();
	await chiefAnswers(docket);
	await waitCmd("inquiry.heard", 2);
	await frames();
	const after = await transcript();
	const answer = await answerLog(docket);
	const announced = (await spoken()).slice(said.length);
	const heard = await ev(receiptLog);
	const next = await ev(`(() => {
		const requests = ${holds};
		return requests[requests.findIndex((e) => e.reply?.items.some((item) => item.id === ${fmt(docket.id)} && item.state === "answered")) + 1].body;
	})()`);
	check(`S-b ${width} one full card and spoken line without another owner turn, heard once and held by key`,
		answer.complete && after.cards === before.cards && after.agent === before.agent + 1 && after.owner === before.owner &&
		fmt(announced) === fmt([answer.text]) && voiced(heard, docket, answer.text) &&
		next.convId === id && next.known?.includes(`${docket.id}:answered`) && answer.scroll === width && answer.width > 0 &&
		answer.left >= 0 && answer.right <= width, fmt({ before, after, answer, announced, heard, next }));
	await shot("S-b-chief");

	await visit(`?c=${id}`);
	await waitChip("듣는 중");
	await frames();
	const restored = await answerLog(docket);
	const replay = (await spoken()).filter((text) => text.startsWith("총괄의 답: "));
	const repeated = await ev(receiptLog);
	check(`S-c ${width} reload restores the answer without another announcement or receipt`,
		restored.complete && restored.text === answer.text && !replay.length && !repeated.length, fmt({ restored, replay, repeated }));
	await hiddenChief(size);
	await hiddenRunningChief(size);

	await fresh("", size);
	await startTalk();
	const pending = await handOver(intent);
	await emit({ type: "state", state: "speaking" });
	await waitChip("말하는 중");
	const initial = await spoken();
	await chiefAnswers(pending);
	await waitCmd("inquiry.heard");
	const during = await spoken();
	const phase = await chip();
	const queued = await answerLog(pending);
	await emit({ type: "state", state: "listening" });
	await waitChip("듣는 중");
	await waitCmd("inquiry.heard", 2);
	const receiptsAfter = await ev(receiptLog);
	const resumed = await spoken();
	check(`S-e ${width} chief speech waits until listening resumes`, queued.complete && phase === "말하는 중" &&
		receiptsAfter.length === 2 && receiptFor(receiptsAfter[0], pending) && receiptFor(receiptsAfter[1], pending, true) &&
		receiptsAfter[1].speak === true && fmt(during) === fmt(initial) && fmt(resumed) === fmt([...initial, queued.text]),
		fmt({ initial, phase, during, resumed, receiptsAfter }));

	const stopped = await stoppedTalk(size);
	const prior = await spoken();
	await chiefAnswers(stopped);
	await waitCmd("inquiry.heard");
	const silent = await answerLog(stopped);
	const final = await spoken();
	const silentReceipts = await ev(receiptLog);
	check(`S-f ${width} stopped talk shows the card and line silently`,
		silent.complete && await chip() === "끝남" && fmt(final) === fmt(prior) &&
		silentReceipts.length === 1 && receiptFor(silentReceipts[0], stopped), fmt({ silent, prior, final, silentReceipts }));
}

async function chiefOpenCard(size) {
	await fresh("", size);
	await startTalk();
	const id = await convId();
	const intent = "행사장을 물색해 줘";
	const docket = await handOver(intent);
	const cardList = `[...document.querySelectorAll("#log [data-card]")].map((n) => ({ title: n.querySelector(".card-title")?.textContent ?? "", lines: [...n.querySelectorAll(".card-lines li")].map((li) => li.textContent) }))`;
	const cardState = () => ev(cardList);
	const parseProgress = (line) => {
		const match = /^(\d{2}:\d{2}) (.*)$/s.exec(line ?? "");
		return match ? { clock: match[1], text: match[2] } : null;
	};
	await waitFor(`${cardList}.length === 1 && ${cardList}[0].title === "총괄이 하는 중" && JSON.stringify(${cardList}[0].lines) === ${fmt(JSON.stringify([intent]))}`, "open card launched");
	const initial = await cardState();
	check(`S-o-a ${width} after handOver the log holds one open card titled 총괄이 하는 중 with only the intent line`,
		initial.length === 1 && initial[0].title === "총괄이 하는 중" && fmt(initial[0].lines) === fmt([intent]) && docket.state === "launched", fmt(initial));

	const spokenBefore = (await spoken()).length;
	const turnsBefore = await ev(`document.querySelectorAll("#log .msg[data-turn]").length`);
	const progress1 = "견적처 세 곳을 추리는 중";
	const p1 = await asSession(docket.sessionId, "inquiry.progress", { docketId: docket.id, text: progress1 });
	if (!p1.body.ok) throw new Error(`inquiry.progress ${p1.status}: ${fmt(p1.body)}`);
	await waitFor(`${cardList}.length === 1 && ${cardList}[0].lines.length === 2 && ${cardList}[0].lines[1].endsWith(${fmt(` ${progress1}`)})`, "first progress line on the open card");
	await frames();
	const afterOne = await cardState();
	const first = parseProgress(afterOne[0]?.lines?.[1]);
	const spokenAfter = (await spoken()).length;
	const turnsAfter = await ev(`document.querySelectorAll("#log .msg[data-turn]").length`);
	check(`S-o-b ${width} one progress line updates the same open card without adding a card, a turn or speech`,
		afterOne.length === 1 && afterOne[0].title === "총괄이 하는 중" && !afterOne.some((card) => card.title === "총괄에게 넘김") &&
		afterOne[0].lines.length === 2 && afterOne[0].lines[0] === intent && first?.text === progress1 && /^\d{2}:\d{2}$/.test(first.clock) &&
		spokenAfter === spokenBefore && turnsAfter === turnsBefore, fmt({ afterOne, spokenBefore, spokenAfter, turnsBefore, turnsAfter }));

	const progress2 = "답 초안을 쓰는 중";
	const p2 = await asSession(docket.sessionId, "inquiry.progress", { docketId: docket.id, text: progress2 });
	if (!p2.body.ok) throw new Error(`inquiry.progress ${p2.status}: ${fmt(p2.body)}`);
	await waitFor(`${cardList}.length === 1 && ${cardList}[0].lines.length === 3 && ${cardList}[0].lines[2].endsWith(${fmt(` ${progress2}`)})`, "second progress line on the open card");
	await frames();
	const afterTwo = await cardState();
	const second = parseProgress(afterTwo[0]?.lines?.[2]);
	check(`S-o-c ${width} a second progress line updates the same card to three lines`,
		afterTwo.length === 1 && afterTwo[0].title === "총괄이 하는 중" && afterTwo[0].lines.length === 3 &&
		afterTwo[0].lines[0] === intent && parseProgress(afterTwo[0].lines[1])?.text === progress1 && second?.text === progress2 && /^\d{2}:\d{2}$/.test(second.clock), fmt({ afterTwo }));

	const overflow = await ev(`({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })`);
	check(`S-o-d ${width} the open card with two progress lines does not overflow horizontally`, overflow.scroll <= overflow.client, fmt(overflow));
	await shot("S-o-open");

	await visit(`?c=${id}`);
	await waitChip("듣는 중");
	await waitFor(`${cardList}.length === 1 && ${cardList}[0].title === "총괄이 하는 중" && ${cardList}[0].lines.length === 3`, "open card after reload");
	await frames();
	const restored = await cardState();
	check(`S-o-f ${width} reload restores the open card with the same lines`,
		restored.length === 1 && restored[0].title === "총괄이 하는 중" && fmt(restored[0].lines) === fmt(afterTwo[0].lines), fmt({ before: afterTwo, restored }));

	await chiefAnswers(docket);
	await waitCmd("inquiry.heard", 2);
	await frames();
	const finalCards = await cardState();
	const answer = await answerLog(docket);
	const openLeft = finalCards.filter((card) => card.title === "총괄이 하는 중").length;
	check(`S-o-g ${width} the answer replaces the open card with one 총괄의 답 card and the answer turn`,
		openLeft === 0 && answer.complete && fmt(finalCards.map((card) => card.title)) === fmt(["총괄의 답"]), fmt({ finalCards, answer }));
}

async function sStale() {
	await fresh();
	const id = await convId();
	const key = `inbox.live.outbox.${id}`;
	const at = Date.now() - 5 * 60000;
	const old = [1, 2, 3].map((n) => ({ turn: { turnId: `${id}-t${n}`, role: "owner", via: "speech", text: `오래된 말 ${n}`, final: true, interrupted: false, at }, stored: false, handled: false }));
	await ev(`(localStorage.setItem(${fmt(key)}, ${fmt(JSON.stringify(old))}), true)`);
	await visit(`?c=${id}`);
	await waitFor(`localStorage.getItem(${fmt(key)}) === null`, "old entries stored and dropped");
	const text = "지금 할 일 알려 줘";
	await type(text);
	await waitFor(`window.__sent.some((e) => e.url === "/api/live/turn" && !e.open && e.body.text === ${fmt(text)})`, "new turn answered");
	const sent = await ev(`window.__sent.filter((e) => e.url === "/api/live/turn").map((e) => e.body.text)`);
	const stored = (await conversation(id)).turns.filter((turn) => turn.text.startsWith("오래된 말")).length;
	check("F5d three unanswered speech entries 5 minutes old plus one new utterance make exactly one /api/live/turn request", fmt(sent) === fmt([text]) && stored === 3, fmt({ sent, stored }));
	await shots("F5d-stale");
}

try {
	await listening;
	const health = await (await fetch(`${base}/api/health`)).json();
	if (health.port !== PORT || health.pid !== server.pid) throw new Error(`not our server on ${PORT}: ${fmt(health)}, spawned pid ${server.pid}`);
	console.log(`server up: pid ${server.pid}, app ${APP}, temp ${tmp}`);
	await go("about:blank");
	await cdp("Page.addScriptToEvaluateOnNewDocument", { source: HOOKS });
	await setupOrg();

	const talk = await s1(NARROW);
	await s3(talk);
	await s3b(talk);
	await s4(talk);
	await s2();
	await s5();
	await s6(talk);
	await s10();
	await s9();
	await s7();
	const second = await s11();
	await s12();
	await s13();
	await s15();
	await s14(second);
	await s8Talk();
	await s8Outbox();
	await sIdentity();
	await sFallback();
	await sStale();
	await s1(WIDE);
	for (const size of [NARROW, WIDE]) await chiefRelay(size);
	for (const size of [NARROW, WIDE]) await chiefOpenCard(size);
	await competingTalks();
	await harvest();
} catch (error) {
	check("run completed", false, error && error.stack ? error.stack : String(error));
}
for (const [at, lines] of Object.entries(logged)) check(`S16 no console error at ${at}`, lines.length === 0, fmt(lines));

await view.close();
server.kill();
await server.exited;
// A process that still names this run's temp path is a leftover: it is reported and fails the run, never stopped here.
const lister = Bun.spawn(["powershell", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:QA_TMP) -and $_.ProcessId -ne $PID } | ForEach-Object { $_.ProcessId }"], { env: { ...clean, QA_TMP: tmp }, stdout: "pipe", stderr: "ignore" });
const strays = (await new Response(lister.stdout).text()).split(/\s+/).filter(Boolean).map(Number);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
check("cleanup: server and browser stopped, no leftover process, temp folder removed, port free", strays.length === 0 && !fs.existsSync(tmp) && (await portFree(PORT)), fmt({ server: server.pid, strays }));

const failed = checks.filter((item) => !item.ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
