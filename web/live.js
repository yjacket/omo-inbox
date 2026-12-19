/* Live page (plan todos 29 and 32): one conversation with the voice assistant. live-core.js holds the state
 * and says what has to happen; this file carries it out against the server, the vendor from live-vendors.js
 * and the DOM. Every piece of conversation text becomes a text node through h(); nothing is parsed as
 * HTML. A button locks before its first await, so a double tap acts once. The conversation outlives the
 * page: its id and its outbox are kept in the browser, its turns on the server.
 */
import { initialState, reduce, usageLine } from "./live-core.js";
import { cardDictation, cardVendorInput, createVendor, stopCardDictation } from "./live-vendors.js";

const POST_HEADERS = { "content-type": "application/json", "x-inbox": "1" };
const WIDE = "(min-width: 960px)";
const NEAR_BOTTOM_PX = 160;
const ROSTER_REFRESH_MS = 15000;
const SKELETON_DELAY_MS = 400;
const TICK_MS = 250;
const POST_TIMEOUT_MS = 10000;
const REQUEST_TIMEOUT_MS = 60000;
const WATCH_RETRY_MS = 5000;
const MINUTE_MS = 60000;
const POCKET_HOLD_MS = 1500;
const CONV_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CONV_KEY = "inbox.live.conv";
// Kept per tab: a reload goes on talking the way it was (voice or typed), while a page opened anew never opens
// the microphone by itself.
const ON_KEY = "inbox.live.on";
// Whether the server last offered a voice talk here: the page knows the place of 주머니 잠금 before it asks again.
const VOICE_KEY = "inbox.live.voice";
const HEARD = { report: ["work.heard", "workId"], reminder: ["reminder.heard", "key"], ask: ["proposal.shown", "proposalId"] };
const SVG_NS = "http://www.w3.org/2000/svg";
const CHECK = "M20 6 9 17l-5-5";
const VENDOR_LABEL = { webspeech: "브라우저 음성", "openai-live": "GPT-Live", "gemini-live": "Gemini", text: "글자만", fake: "테스트" };
const PAID = new Set(["openai-live", "gemini-live"]);
const PHASE_LABEL = {
	idle: "대기 중",
	connecting: "연결 중",
	listening: "듣는 중",
	typing: "대화 중",
	speaking: "말하는 중",
	thinking: "생각 중",
	reconnecting: "다시 연결 중",
	ended: "끝남",
	blocked: "마이크 막힘",
	offline: "오프라인",
};
const RUNNING = new Set(["listening", "speaking", "thinking"]);
// These states add their seconds once they last COUNT_FROM_MS: a wait the owner can see the length of.
const COUNTED = new Set(["connecting", "thinking"]);
const COUNT_FROM_MS = 3000;
const SECOND_MS = 1000;
// Telemetry keeps ids and enums only: a vendor's reason or code outside this shape is recorded as "other".
const TELEMETRY_VALUE = /^[a-z0-9_.-]{1,64}$/;
const telemetryValue = (value) => (TELEMETRY_VALUE.test(String(value)) ? String(value) : "other");
const MIC_REFUSED = new Set(["not-allowed", "service-not-allowed", "audio-capture", "NotAllowedError", "NotFoundError", "NotReadableError", "SecurityError"]);
const EFFECT_LABEL = { spend: "돈을 씀", irreversible: "되돌릴 수 없음", public: "외부로 나감" };
const MISSING_LABEL = { to: "받는 이 없음", title: "제목 없음", body: "내용 없음" };
const SESSION_STATUS = { "needs-you": "내 차례", working: "진행 중" };
const KIND_LABEL = { chief: "총괄", head: "리더" };
const LOAD_FAILED_TEXT = "불러오지 못했습니다";
const FAILED_TEXT = "보내지 못했습니다";
const SENDING_TEXT = "보내는 중";

const els = Object.fromEntries(
	[
		"phase", "phaseText", "vendor", "usage", "fallbackNote", "topic", "topicHead", "topicRoot", "topicSum", "topicBody", "rosterHead", "rosterSum", "rosterBody",
		"room", "log", "empty", "notice", "retry", "draft", "draftSay", "draftFlags", "draftBody", "draftFacts", "draftStatus", "draftSend",
		"draftEdit", "draftCancel", "talk", "compose", "text", "send", "sheet", "sheetForm", "sheetTitle", "sheetLines", "sheetFields",
		"sheetStatus", "sheetOk", "sheetClose",
	].map((id) => [id, document.getElementById(id)]),
);

const START_FAILED_TEXT = els.notice.firstElementChild.textContent;

function randomId() {
	return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const params = new URLSearchParams(location.search);
const earlier = [params.get("c"), localStorage.getItem(CONV_KEY)].find((id) => id && CONV_RE.test(id));
const convId = earlier || `c-${randomId()}`;
localStorage.setItem(CONV_KEY, convId);
const OUTBOX_KEY = `inbox.live.outbox.${convId}`;
// The QA shortens the hold with ?hold=<ms>; the flag cannot lengthen it.
const holdMs = Math.min(Number(params.get("hold")) || POCKET_HOLD_MS, POCKET_HOLD_MS);
const speechRecognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;

let state = initialState(convId, { outbox: JSON.parse(localStorage.getItem(OUTBOX_KEY) || "[]"), nowMs: Date.now() });
// An earlier conversation is read back from the server before anything can be said in it.
let restoring = earlier !== undefined;
let restoreFailed = false;
let vendor = null;
let vendorSince = 0;
let watching = null;
let resumedUtterances = null;
let wakeWanted = false;
let wakeAsking = false;
let wakeLock = null;
let pocketLocked = false;
// 주머니 잠금 keeps its place beside the button whenever a talk started there would be a voice one, so the button is
// the same box before, during and after a talk.
let voiceOffered = localStorage.getItem(VOICE_KEY) !== "0";
let holdTimer = null;
let vendorKind = null;
// The vendor has delegated work open (GPT-Live's tool model): the chip shows 생각 중 while it listens.
let vendorBusy = false;
// How often the running vendor connected anew by itself (Gemini after goAway or a dropped socket).
let reconnects = 0;
// What the latest vendor run reported using, and that run: its final use may come after it ended.
let use = null;
let useFrom = null;
let shownName = null;
let shownSince = 0;
let phaseTicker = null;
let unsubscribe = null;
let run = 0;
let starting = false;
let listened = false;
// A talk greets once, when its first vendor listens; a paid vendor that fails before that is replaced once.
let greetPending = false;
let paidRetried = false;
// The paid vendor the server left out after it failed to start, with why: { from, reason } or null.
let fallback = null;
let micRefused = false;
let startFailed = false;
let offline = !navigator.onLine;
let addressee = null;
let org = { status: "pending" };
let sessions = { status: "pending" };
// Stays true when a later read of the organization fails.
let organized = false;
let topicBusy = false;
let slow = false;
let draftBusy = false;
let draftError = "";
let sheetRun = null;
let ticker = null;
let chain = Promise.resolve();
let calls = 0;

const queue = [];
let draining = false;
const log = [];
const nodes = new Map();
let interimNode = null;
const seen = new Set();
const posted = new Set();
const deliveries = new Map();
const unsent = new Set();
const pageCalls = new Set();
const commandIds = new Map();
const signatures = {};

// Every piece of conversation text goes through here as a text node; nothing is parsed as HTML.
function h(tag, attrs, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs || {})) {
		if (value == null || value === false) continue;
		el.setAttribute(key, value === true ? "" : value);
	}
	for (const child of children.flat()) {
		if (child == null || child === false) continue;
		el.append(child instanceof Node ? child : String(child));
	}
	return el;
}

function icon(d) {
	const svg = document.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", "icon");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const path = document.createElementNS(SVG_NS, "path");
	path.setAttribute("d", d);
	svg.append(path);
	return svg;
}

function postJson(path, body, signal) {
	return fetch(path, { method: "POST", headers: POST_HEADERS, body: JSON.stringify(body), signal });
}

/** A background post; `keepalive` lets it outlive the page. */
async function leave(path, body) {
	try {
		const res = await fetch(path, { method: "POST", headers: POST_HEADERS, body: JSON.stringify(body), keepalive: true });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return true;
	} catch (error) {
		console.error(`live: ${body.verb || path} not recorded`, error);
		return false;
	}
}

function orgCommand(verb, args) {
	return { commandId: `page-${convId}-${randomId()}`, verb, args };
}

/** A command about what the owner heard or how the talk went. */
function report(verb, args) {
	void leave("/api/org/cmd", orgCommand(verb, args));
}

// Telemetry belongs to the organization: without one there is nowhere to record it.
function telemetry(event, fields) {
	if (organized) report("telemetry.record", { event, convId, ...fields });
}

async function getJson(path) {
	const res = await fetch(path, { headers: { accept: "application/json" }, cache: "no-store" });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return res.json();
}

function safeHref(url) {
	const value = typeof url === "string" ? url : "";
	return (value.startsWith("/") && !value.startsWith("//")) || value.startsWith("https://") ? value : null;
}

function changed(key, value) {
	const signature = JSON.stringify(value);
	if (signatures[key] === signature) return false;
	signatures[key] = signature;
	return true;
}

function conversationOn() {
	return state.phase !== "idle" && state.phase !== "ended";
}

function onMark(typedOnly) {
	return `${convId} ${typedOnly ? "text" : "voice"}`;
}

// ---------- the core: events in, effects out ----------

function dispatch(event) {
	queue.push({ nowMs: Date.now(), ...event });
	if (draining) return;
	draining = true;
	try {
		while (queue.length > 0) {
			// After an idle or time-limit end, what comes next resumes the talk, the owner's turn that wakes it included.
			if (state.restartVendor) resumedUtterances ??= 0;
			const canAnnounce = vendor !== null && vendorKind !== "text" && !vendor.playing?.() && (vendor.canAnnounce?.() ?? true);
			const out = reduce(state, queue.shift(), canAnnounce);
			state = out.state;
			noteTurns();
			for (const effect of out.effects) runEffect(effect);
		}
	} finally {
		draining = false;
	}
	// History must not clear the tab's resume marker before restore reads it.
	if (restoring) {
		if (restoreFailed) render();
		return;
	}
	// The core releases the screen on a stop; a talk the vendor ended by itself (idle, time limit) ends here.
	if (conversationOn()) sessionStorage.setItem(ON_KEY, onMark(vendorKind === "text"));
	else {
		sessionStorage.removeItem(ON_KEY);
		releaseWake();
	}
	render();
}

// The core keeps the assistant's turns out of its outbox: a closed one is stored from here, before the owner's
// next turn, because the server counts a read-back only from the assistant's own finished turn.
function noteTurns() {
	for (const turn of state.turns) {
		if (!seen.has(turn.turnId)) {
			seen.add(turn.turnId);
			log.push({ kind: "turn", id: turn.turnId });
			if (turn.role === "owner" && resumedUtterances !== null) resumedUtterances += 1;
		}
		if (turn.role !== "assistant" || turn.via === "chief" || posted.has(turn.turnId) || !turn.text || !(turn.final || turn.interrupted)) continue;
		posted.add(turn.turnId);
		postTurn(turn);
	}
}

function runEffect(effect) {
	switch (effect.type) {
		case "post_turn":
			postTurn(effect.turn);
			return;
		case "send_text":
			void sendText(effect);
			return;
		case "call_tool":
			void callTool(effect);
			return;
		case "tool_reply":
			if (!pageCalls.delete(effect.id) && vendor) vendor.toolResult(effect.id, effect.result);
			return;
		case "speak_stop":
			if (vendor) vendor.interrupt();
			return;
		case "say":
			if (vendor) vendor.say(effect.text);
			return;
		case "reconnect":
			restart();
			return;
		case "show_card":
			if (effect.card.decision) removeCard((entry) => entry.card?.decision?.id === effect.card.decision.id);
			if (effect.card.inquiry) removeCard((entry) => entry.card?.inquiry === effect.card.inquiry);
			log.push({ kind: "card", card: effect.card });
			return;
		case "close_decision":
			removeCard((entry) => entry.card?.decision?.id === effect.id);
			return;
		case "receipt":
			deliveries.set(effect.key, { args: { docketId: effect.docketId, state: effect.state } });
			return;
		case "claim":
			void recordInquiry(effect.key, true);
			return;
		case "accepted":
			acknowledgeInquiry(effect.key, true);
			return;
		case "announce": {
			const taken = vendor && !vendor.playing?.() && vendor.announce(effect.text);
			// A synchronous vendor may already have queued its next listening event.
			queue.unshift({ type: "announce_result", taken, echoes: vendor?.echoesAnnouncements });
			return;
		}
		case "wake_acquire":
			wakeWanted = true;
			void acquireWake();
			return;
		case "wake_release":
			releaseWake();
			return;
		case "heard":
			heard(effect);
			return;
		case "persist_outbox":
			if (effect.outbox.length) localStorage.setItem(OUTBOX_KEY, JSON.stringify(effect.outbox));
			else localStorage.removeItem(OUTBOX_KEY);
			return;
		default:
	}
}

/** An item said to its end is acknowledged; a decision cut short keeps how much of it was heard. */
function heard({ item, ratio }) {
	if (ratio >= 1) {
		if (!Object.hasOwn(HEARD, item.kind)) return;
		const [verb, key] = HEARD[item.kind];
		report(verb, { [key]: item.id, ...(item.kind === "ask" ? { via: "voice" } : {}) });
	} else if (item.kind === "ask") {
		report("proposal.signal", { proposalId: item.id, signal: { kind: "heard_ratio", value: ratio } });
	}
}

/** The first tool call that works after a resume says how many things the owner had to say to get there. */
function resumeSettled() {
	if (resumedUtterances === null) return;
	telemetry("live.resumed", { measures: { utterances: resumedUtterances } });
	resumedUtterances = null;
}

/** One request at a time, in the order the talk produced them: the server's log and its tools see that same order. */
function inOrder(task) {
	const done = chain.then(task);
	chain = done.catch(() => {});
	return done;
}

function postTurn(turn) {
	const body = { convId, turnId: turn.turnId, role: turn.role, via: turn.via, text: turn.text, final: turn.final, interrupted: turn.interrupted };
	void inOrder(async () => {
		let seq;
		try {
			const res = await postJson("/api/live/turns", body, AbortSignal.timeout(POST_TIMEOUT_MS));
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const stored = await res.json();
			seq = stored.seq;
			if (stored.vendorAllowed === false) goTyped();
		} catch (error) {
			console.error("live: turn not stored", error);
			if (turn.role === "assistant") posted.delete(turn.turnId);
			else dispatch({ type: "post_result", turnId: turn.turnId, ok: false });
			return;
		}
		if (turn.role !== "assistant") dispatch({ type: "post_result", turnId: turn.turnId, ok: true, seq });
	});
}

async function sendText({ turnId, text }) {
	const target = vendor;
	let ok = false;
	try {
		ok = target !== null && (await target.sendText(text, turnId));
	} catch (error) {
		console.error("live: text not delivered", error);
	}
	if (ok) unsent.delete(turnId);
	else unsent.add(turnId);
	dispatch({ type: "send_result", turnId, ok });
}

/**
 * The chief's first words of a talk, said by the vendor run that asked for them. A vendor that transcribes its own speech
 * stores the greeting it says as its reply, so the server keeps it only for the others.
 */
async function greet() {
	const target = vendor;
	const connection = reconnects;
	const transcribed = target?.echoesAnnouncements === true;
	let say = "";
	try {
		const res = await inOrder(() => postJson("/api/live/greet", transcribed ? { convId, store: false } : { convId }, AbortSignal.timeout(POST_TIMEOUT_MS)));
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		say = (await res.json()).say;
	} catch (error) {
		console.error("live: greeting failed", error);
		return;
	}
	// A greeting that comes back after its run ended, was replaced or connected anew is for no one.
	if (!say || vendor === null || vendor !== target || reconnects !== connection) return;
	const turnId = `${convId}-greet-${randomId()}`;
	posted.add(turnId);
	dispatch({ type: "greeting", text: say, turnId, transcribed });
}

// Store earlier turns before running a tool.
async function toolResult(id, name, args) {
	try {
		const res = await inOrder(() => postJson("/api/live/tool", { convId, id, name, args }, AbortSignal.timeout(REQUEST_TIMEOUT_MS)));
		const result = await res.json();
		if (result.ok) resumeSettled();
		return result;
	} catch (error) {
		console.error("live: tool call failed", error);
		return { ok: false, code: "failed" };
	}
}

async function callTool({ id, name, args }) {
	const asked = addressed(name, args);
	const result = await toolResult(id, name, asked);
	if (asked !== args && result.draft) addressee = null;
	dispatch({ type: "tool_result", id, result });
}

/** A tool the page calls itself (a button, not the assistant): its result moves the state and is not passed to the vendor. */
async function pageTool(name, args) {
	const id = pageCallId();
	const result = await toolResult(id, name, args);
	pageResult(result, id);
	return result;
}

function pageCallId() {
	calls += 1;
	return `page-${randomId()}-${calls}`;
}

function pageResult(result, id = pageCallId()) {
	pageCalls.add(id);
	dispatch({ type: "tool_result", id, result });
}

function note(text) {
	log.push({ kind: "sys", text });
	render();
}

// ---------- the addressee picked in the roster ----------

function toArg(target) {
	return target.type === "persona" ? { org: target.org, personaId: target.id } : { session: target.id };
}

function addressed(name, args) {
	if (!addressee) return args;
	if (name === "draft_instruction") return { ...args, to: toArg(addressee) };
	if (name === "say_to_session" && addressee.type === "session") return { ...args, thread: addressee.id };
	return args;
}

// The keyless brain drafts on the server, so a picked addressee is put on its new draft before the reply is said.
async function readdressed(turnId, reply) {
	if (!addressee || !reply.draft || reply.draft.id === state.draft?.id) return reply;
	const result = await toolResult(`${turnId}-to`, "revise_instruction", { draftId: reply.draft.id, patch: { to: toArg(addressee) } });
	if (!result.draft) return reply;
	addressee = null;
	return { ...reply, say: result.speech, draft: result.draft, cards: result.card ? [...reply.cards, result.card] : reply.cards };
}

async function pick(type, id) {
	if (addressee && addressee.type === type && addressee.id === id) {
		addressee = null;
		render();
		return;
	}
	if (type === "persona") {
		const persona = org.data?.personas.find((entry) => entry.id === id && entry.state === "active");
		if (!persona) return;
		addressee = { type, id, org: persona.org, name: persona.name };
	} else {
		addressee = { type, id, name: sessionTitle(sessions.rows.find((row) => row.session === id)) };
	}
	// On a narrow screen the open roster covers the talk: the pick stays readable in its closed line.
	if (!wide.matches) setFold(els.rosterHead, false);
	render();
	const draft = state.draft;
	if (!draft || draftBusy) return;
	await withDraft(async () => {
		const result = await pageTool("revise_instruction", { draftId: draft.id, patch: { to: toArg(addressee) } });
		if (!result.draft) return "바꾸지 못했습니다";
		addressee = null;
		return "";
	});
}

// ---------- the vendor ----------

function vendorDeps() {
	return {
		fetch: liveFetch,
		now: () => Date.now(),
		setTimer: (fn, ms) => setTimeout(fn, ms),
		clearTimer: (id) => clearTimeout(id),
		script: globalThis.__liveFakeScript || [],
		getUserMedia: (constraints) => (navigator.mediaDevices ? navigator.mediaDevices.getUserMedia(constraints) : Promise.reject(new DOMException("no microphone here", "NotAllowedError"))),
		RTCPeerConnection: globalThis.RTCPeerConnection,
		WebSocket: globalThis.WebSocket,
		AudioContext: globalThis.AudioContext,
		AudioWorkletNode: globalThis.AudioWorkletNode,
		Audio: globalThis.Audio,
		SpeechRecognition: speechRecognition,
		SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
		speechSynthesis: globalThis.speechSynthesis,
	};
}

/** The fetch the vendors use: the inbox's POST header, and for a typed turn its draft and cards, which no vendor event carries. */
async function liveFetch(url, init) {
	const request = { ...init, headers: { ...init.headers, "x-inbox": "1" } };
	if (url !== "/api/live/turn") return fetch(url, request);
	const response = await inOrder(() => fetch(url, { ...request, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }));
	if (!response.ok) return response;
	const { turnId } = JSON.parse(init.body);
	const answer = await response.json();
	// A turn the server folded into a later one has no answer of its own: no card, draft or topic to take in.
	if (answer.merged === true) return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
	const reply = await readdressed(turnId, answer);
	// A typed or keyless turn runs its tools on the server: a new card or a changed draft is one that worked,
	// and the topic may have moved.
	if (reply.cards.length > 0 || reply.draft?.id !== state.draft?.id || reply.draft?.revision !== state.draft?.revision) resumeSettled();
	pageResult({ draft: reply.draft, card: reply.cards[0] });
	for (const card of reply.cards.slice(1)) pageResult({ card });
	if (reply.closedDecision) pageResult({ closedDecision: reply.closedDecision });
	if (organized) void refreshTopic();
	return new Response(JSON.stringify(reply), { headers: { "content-type": "application/json" } });
}

async function chooseVendor() {
	const res = await postJson("/api/live/vendor", { convId });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const choice = await res.json();
	// A browser without speech recognition cannot run the keyless voice: the talk goes on typed.
	const hears = speechRecognition && globalThis.speechSynthesis;
	const kind = choice.vendor === "webspeech" && !hears ? "text" : choice.vendor;
	fallback = choice.fallback ?? null;
	voiceOffered = kind !== "text";
	localStorage.setItem(VOICE_KEY, voiceOffered ? "1" : "0");
	return { ...choice, vendor: kind };
}

/** Every vendor run ends here, a failed start too, so each is reported exactly once, with why it ended. */
function vendorEnded(why) {
	// The server's metering of the session ends here, with or without an organization.
	void leave("/api/live/end", { convId });
	telemetry("live.session_ended", { to: vendorKind, reason: telemetryValue(why), measures: { minutes: Math.round(((Date.now() - vendorSince) / MINUTE_MS) * 100) / 100 } });
}

function releaseVendor(why) {
	if (vendor) vendorEnded(why);
	stopWatch();
	vendor = null;
	vendorBusy = false;
	if (unsubscribe) unsubscribe();
	unsubscribe = null;
}

function dropVendor() {
	const old = vendor;
	releaseVendor("stop");
	if (old) old.stop().catch((error) => console.error("live: vendor stop failed", error));
}

/** Starts the vendor the server names, or the typed one when a kind is given; a start that was overtaken does nothing. */
async function startVendor(kind) {
	run += 1;
	const mine = run;
	starting = true;
	listened = false;
	micRefused = false;
	startFailed = false;
	dropVendor();
	render();
	let choice;
	try {
		choice = kind ? { vendor: kind, limits: null } : await chooseVendor();
	} catch (error) {
		if (mine !== run) return;
		console.error("live: vendor choice failed", error);
		failStart();
		return;
	}
	if (mine !== run) return;
	starting = false;
	vendorKind = choice.vendor;
	const created = createVendor(choice.vendor, vendorDeps());
	vendor = created;
	vendorSince = Date.now();
	use = null;
	useFrom = created;
	// Kept past the run's end: a closing GPT-Live still brings its final use.
	created.on((event) => {
		if (event.type !== "usage" || useFrom !== created) return;
		use = event;
		renderBand();
	});
	// Before the start: the server refuses a paid session that nobody watches.
	if (choice.vendor !== "text") void watchVendor(choice.vendor);
	unsubscribe = created.on((event) => {
		if (vendor === created) onVendorEvent(event);
	});
	render();
	try {
		await created.start({ convId, instructions: "", tools: [], voice: null, limits: choice.limits });
	} catch (error) {
		console.error("live: vendor start failed", error);
		if (vendor === created) onVendorEvent({ type: "state", state: "ended" });
	}
}

function failStart() {
	starting = false;
	startFailed = !micRefused;
	dispatch({ type: "stop" });
	dropVendor();
	render();
}

// A vendor that ended before it ever listened failed to start. A paid one is chosen again once, since the server
// now leaves it out; any other is not started again by itself.
function restart() {
	if (starting) return;
	if (!micRefused && !listened && PAID.has(vendorKind) && !paidRetried) {
		paidRetried = true;
		void startVendor();
		return;
	}
	if (micRefused || !listened) failStart();
	else resumeVendor();
}

/** The vendor again, for the same conversation; a typed talk stays typed. */
function resumeVendor() {
	resumedUtterances ??= 0;
	// A talk woken by typing after an idle end gets no wake_acquire from the core.
	wakeWanted = true;
	void acquireWake();
	void startVendor(vendorKind === "text" ? "text" : undefined);
}

/** One request stays open while a voice vendor runs: it tells the server the page is there, and the page when that vendor is no longer allowed. */
async function watchVendor(kind) {
	const mine = new AbortController();
	watching = mine;
	while (!mine.signal.aborted) {
		try {
			const res = await postJson("/api/live/watch", { convId, vendor: kind }, mine.signal);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			if ((await res.json()).vendorAllowed === false && !mine.signal.aborted) goTyped();
		} catch (error) {
			if (mine.signal.aborted) return;
			console.error("live: watch failed", error);
			await new Promise((resolve) => setTimeout(resolve, WATCH_RETRY_MS));
		}
	}
}

function stopWatch() {
	if (watching) watching.abort();
	watching = null;
}

async function recordInquiry(key, speak) {
	const delivery = deliveries.get(key);
	// Reuse a claim id after a lost response: a fresh command would lose an already granted voice.
	const command = speak
		? (delivery.claim ??= orgCommand("inquiry.heard", { ...delivery.args, speak: true }))
		: orgCommand("inquiry.heard", delivery.args);
	if (speak) delivery.claiming = true;
	else delivery.sending = true;
	let result;
	try {
		const res = await fetch("/api/org/cmd", {
			method: "POST", headers: POST_HEADERS, body: JSON.stringify(command), keepalive: true, signal: AbortSignal.timeout(POST_TIMEOUT_MS),
		});
		const body = await res.json();
		if (!res.ok || !body.ok) throw new Error(body.code || `HTTP ${res.status}`);
		result = body.result;
		if (!speak || result.stale) delivery.done = true;
	} catch (error) {
		console.error("live: inquiry.heard not recorded", error);
	} finally {
		if (speak) delivery.claiming = false;
		else delivery.sending = false;
	}
	if (speak) {
		dispatch({ type: "claim_result", key, speak: result?.speak, stale: result?.stale, failed: !result });
		acknowledgeInquiry(key);
	} else if (result) dispatch({ type: "chief_heard", key, stale: result.stale });
}

function acknowledgeInquiry(key, accepted = false) {
	const delivery = deliveries.get(key);
	if (delivery.done) return;
	if (accepted || document.visibilityState === "visible") delivery.perceived = true;
	if (delivery.perceived && !delivery.sending && !delivery.claiming) void recordInquiry(key, false);
}

function acknowledgeInquiries() {
	if (state.announcements.length) dispatch({ type: "inquiry_retry" });
	for (const key of deliveries.keys()) acknowledgeInquiry(key);
}

// Independent of the microphone. Start the first hold alongside resume, but apply history first.
async function watchInquiries(resume) {
	for (;;) {
		let items;
		try {
			const res = await postJson("/api/live/inquiries", { convId, known: state.known }, AbortSignal.timeout(REQUEST_TIMEOUT_MS));
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			items = (await res.json()).items;
		} catch (error) {
			console.error("live: inquiry watch failed", error);
			await new Promise((resolve) => setTimeout(resolve, WATCH_RETRY_MS));
			continue;
		}
		await resume;
		for (const item of items) dispatch({ type: "chief_item", item });
		acknowledgeInquiries();
	}
}

/** The vendor is no longer allowed: its microphone and connection close at once and the talk goes on typed. */
function goTyped() {
	if (!vendor || vendorKind === "text") return;
	if (state.phase === "speaking") dispatch({ type: "vendor", event: { type: "interrupted" } });
	void startVendor("text");
}

// ---------- keeping the screen awake ----------

// A browser without the wake lock shows nothing about it; the talk works the same.
async function acquireWake() {
	if (!navigator.wakeLock || wakeLock || wakeAsking) return;
	wakeAsking = true;
	try {
		const sentinel = await navigator.wakeLock.request("screen");
		if (!wakeWanted) {
			await sentinel.release();
			return;
		}
		wakeLock = sentinel;
		sentinel.addEventListener("release", () => {
			// A release the page did not ask for: the lock is taken again while the talk is on the screen.
			if (wakeLock !== sentinel) return;
			wakeLock = null;
			if (wakeWanted && conversationOn() && document.visibilityState === "visible") void acquireWake();
		});
	} catch (error) {
		console.error("live: screen not kept awake", error);
	} finally {
		wakeAsking = false;
	}
}

function releaseWake() {
	wakeWanted = false;
	const sentinel = wakeLock;
	wakeLock = null;
	if (sentinel) sentinel.release().catch((error) => console.error("live: wake lock not released", error));
}

// ---------- the pocket lock ----------

// The control and its dark layer are made here, with the page's tokens. The layer is a modal dialog, so
// nothing under it can be touched or reached by the keyboard until it is held.
const pocketStyle = new CSSStyleSheet();
pocketStyle.replaceSync(`
	.talk-row { display: flex; gap: var(--s2); }
	.talk-row .talk { flex: 1; min-width: 0; }
	.talk-row .pocket-on { min-height: var(--talk-h); padding: 0 var(--s3); font-size: var(--fs-cap); }
	.pocket {
		--pocket-bg: rgb(0 0 0);
		--pocket-ink: rgb(255 255 255 / 0.62);
		--pocket-line: rgb(255 255 255 / 0.18);
		inline-size: 100%;
		block-size: 100%;
		max-inline-size: none;
		max-block-size: none;
		margin: 0;
		padding: 0;
		border: 0;
		background: var(--pocket-bg);
		color: var(--pocket-ink);
		touch-action: none;
		user-select: none;
		-webkit-touch-callout: none;
	}
	.pocket[open] { display: grid; place-content: center; justify-items: center; gap: var(--s3); }
	.pocket:focus-visible { outline: 0; }
	.pocket p { font-size: var(--fs-row); font-weight: 600; }
	.pocket-bar { inline-size: calc(4 * var(--tap)); block-size: var(--s1); overflow: hidden; border-radius: var(--r-pill); background: var(--pocket-line); }
	.pocket-bar::after { content: ""; display: block; block-size: 100%; background: var(--pocket-ink); transform: scaleX(0); transform-origin: left; }
	.pocket[data-holding] .pocket-bar::after { transform: scaleX(1); transition: transform var(--hold) linear; }
	/* the bar is the progress of the hold: it keeps moving when the page's other motion is taken out */
	@media (prefers-reduced-motion: reduce) {
		.pocket[data-holding] .pocket-bar::after { transition: transform var(--hold) linear !important; }
	}
`);
document.adoptedStyleSheets = [...document.adoptedStyleSheets, pocketStyle];

const pocketButton = h("button", { type: "button", class: "btn ghost pocket-on", id: "pocketOn", disabled: true }, "주머니 잠금");
const pocket = h("dialog", { class: "pocket", id: "pocket", "aria-label": "주머니 잠금" }, h("p", null, "길게 눌러 풀기"), h("div", { class: "pocket-bar", "aria-hidden": "true" }));
pocket.style.setProperty("--hold", `${holdMs}ms`);
const talkRow = h("div", { class: "talk-row" });
els.talk.replaceWith(talkRow);
talkRow.append(els.talk, pocketButton);
document.body.append(pocket);

function lockPocket() {
	pocketLocked = true;
	if (pocket.open) pocket.close();
	pocket.showModal();
}

function endHold() {
	clearTimeout(holdTimer);
	holdTimer = null;
	delete pocket.dataset.holding;
}

function startHold() {
	if (holdTimer !== null) return;
	pocket.dataset.holding = "true";
	holdTimer = setTimeout(() => {
		endHold();
		pocketLocked = false;
		pocket.close();
	}, holdMs);
}

pocketButton.addEventListener("click", lockPocket);
pocket.addEventListener("pointerdown", (event) => {
	if (event.isPrimary) startHold();
});
for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
	pocket.addEventListener(type, (event) => {
		if (event.isPrimary) endHold();
	});
}
pocket.addEventListener("keydown", (event) => {
	event.preventDefault();
	if (!event.repeat && (event.key === "Enter" || event.key === " ")) startHold();
});
pocket.addEventListener("keyup", endHold);
pocket.addEventListener("contextmenu", (event) => event.preventDefault());
pocket.addEventListener("cancel", (event) => event.preventDefault());
// A browser may close a dialog on a second back gesture whatever the page says: a locked page locks again.
// The event comes after the close, so a layer that is open again by then is left alone.
pocket.addEventListener("close", () => {
	endHold();
	if (pocketLocked && !pocket.open) pocket.showModal();
});

function onVendorEvent(event) {
	if (event.type === "usage") return;
	if (event.type === "working") {
		vendorBusy = event.busy;
		render();
		return;
	}
	if (event.type === "error") {
		if (MIC_REFUSED.has(event.code)) micRefused = true;
		else {
			console.error("live: vendor error", event.code);
			// A start that fails is told by the notice and the fallback line; an error of a running talk gets its own line.
			if (listened) {
				log.push({ kind: "sys", text: `${VENDOR_LABEL[vendorKind]} 오류: ${event.code}` });
				telemetry("live.vendor_error", { to: vendorKind, reason: telemetryValue(event.code) });
			}
		}
		render();
		return;
	}
	if (event.type === "state") {
		if (RUNNING.has(event.state)) listened = true;
		if (event.state === "reconnecting") reconnects += 1;
		if (event.state === "ended") releaseVendor(event.reason ?? "lost");
	}
	dispatch({ type: "tick", nowMs: Date.now() });
	dispatch({ type: "vendor", event, paid: PAID.has(vendorKind) });
	if (state.interim && ticker === null) ticker = setInterval(tick, TICK_MS);
	if (greetPending && event.type === "state" && event.state === "listening") {
		greetPending = false;
		void greet();
	}
}

// The core closes an owner's unfinished sentence by its own clock, which these ticks move.
function tick() {
	dispatch({ type: "tick", nowMs: Date.now() });
	if (state.interim) return;
	clearInterval(ticker);
	ticker = null;
}

function startConversation() {
	if (restoring) return;
	greetPending = true;
	paidRetried = false;
	dispatch({ type: "start" });
	if (!starting) void startVendor();
}

function endConversation() {
	run += 1;
	starting = false;
	greetPending = false;
	addressee = null;
	dispatch({ type: "stop" });
	dropVendor();
	render();
}

function submitText() {
	const text = els.text.value.trim();
	if (!text || restoring) return;
	els.text.value = "";
	els.send.disabled = true;
	dispatch({ type: "typed", text });
	if (vendor || starting) return;
	startTyped();
}

function startTyped() {
	dispatch({ type: "start" });
	if (!starting) void startVendor("text");
}

// ---------- resume ----------

/** The core's state with what the server holds: its turns, the open draft, the topic, and any turn only the outbox has. */
function restored(saved) {
	const turns = saved.turns.map(({ seq, role, via, text, final, interrupted, turnId }) => ({ seq, role, via, text, final, interrupted, turnId }));
	const stored = new Map(turns.map((turn) => [turn.turnId, turn]));
	// A stored turn keeps the time it was said, which tells the core whether it is still worth sending.
	const outbox = state.outbox
		.map((entry) => (stored.has(entry.turn.turnId) ? { ...entry, turn: Object.assign(stored.get(entry.turn.turnId), { at: entry.turn.at }), stored: true } : entry))
		.filter((entry) => !(entry.stored && entry.handled));
	const all = [...turns, ...state.turns.filter((turn) => !stored.has(turn.turnId))];
	// The core numbers new turns on from here: a number used twice would be taken by the server for the earlier turn.
	const turnCount = all.reduce((most, turn) => Math.max(most, Number(/-t(\d+)$/.exec(turn.turnId)?.[1] ?? 0)), all.length);
	return { ...state, turns: all, outbox, turnCount, draft: saved.draft, topic: saved.topic, cards: saved.decisions ?? [] };
}

async function restore() {
	restoreFailed = false;
	render();
	let saved;
	try {
		saved = await getJson(`/api/live/conversation/${convId}`);
	} catch (error) {
		console.error("live: conversation not loaded", error);
		restoreFailed = true;
		render();
		return;
	}
	state = restored(saved);
	for (const turn of saved.turns) if (turn.role === "assistant") posted.add(turn.turnId);
	noteTurns();
	for (const card of state.cards) runEffect({ type: "show_card", card });
	for (const item of saved.inquiries ?? []) dispatch({ type: "chief_item", item, restore: true });
	restoring = false;
	if (saved.turns.length > 0) resumedUtterances = 0;
	els.send.disabled = els.text.value.trim() === "";
	render();
	acknowledgeInquiries();
	els.room.scrollTop = els.room.scrollHeight;
	const was = sessionStorage.getItem(ON_KEY);
	if (was === onMark(false)) startConversation();
	// What was typed and never reached the assistant is delivered now, with no microphone.
	else if (was === onMark(true) || state.outbox.some((entry) => !entry.handled)) startTyped();
	else for (const entry of state.outbox) postTurn(entry.turn);
}

// ---------- the read-back card ----------

async function withDraft(action) {
	draftBusy = true;
	draftError = "";
	render();
	try {
		draftError = await action();
	} catch (error) {
		console.error("live: draft action failed", error);
		draftError = FAILED_TEXT;
	} finally {
		draftBusy = false;
		render();
	}
}

/** A command that needs the owner's tap: a one-time token for exactly this subject, revision and choice, then the command. */
async function tapCommand(subject, revision, choice, verb, args, cardEpoch) {
	const grant = await postJson("/api/org/confirm", { subject, revision, choice, ...(subject.type === "proposal" ? { text: args.text, cardEpoch } : {}) });
	if (!grant.ok) return { ok: false };
	const { token } = await grant.json();
	const key = JSON.stringify([subject, revision, choice, args.text, cardEpoch]);
	if (!commandIds.has(key)) commandIds.set(key, `page-${convId}-${randomId()}`);
	const res = await postJson("/api/org/cmd", { commandId: commandIds.get(key), verb, args, confirm: token });
	const body = await res.json();
	// A refusal is kept under its command id, so the next try needs a new one; a lost answer is asked again with the same.
	if (!body.ok) commandIds.delete(key);
	return body;
}

/** 보내기: the card is the read-back of the revision it shows. Answers "" when the draft was sent, else what to show. */
async function sendDraft(draft) {
	const done = await tapCommand({ type: "draft", id: draft.id }, draft.revision, "confirm", "work.confirm", { draftId: draft.id });
	if (!done.ok) return FAILED_TEXT;
	// The server delivers a message to a session itself, once. One that did not arrive stays readable, beside the way to that session.
	const { message, delivered } = done.result;
	if (delivered === false) {
		pageResult({ draft: null, card: { title: `${FAILED_TEXT} · ${draft.to.name ?? draft.to.session}`, lines: message.text.split("\n"), href: `/s/${encodeURIComponent(message.session)}`, failed: true } });
	} else {
		pageResult({ draft: null });
		note("보냈습니다");
	}
	return "";
}

async function cancelDraft() {
	const draft = state.draft;
	const result = await pageTool("cancel_instruction", { draftId: draft.id });
	return result.ok ? "" : "취소하지 못했습니다";
}

function openEdit() {
	const draft = state.draft;
	const toSession = typeof draft.to?.session === "string";
	const title = toSession ? null : h("input", { type: "text", value: draft.title });
	const body = h("textarea", { rows: "4" });
	body.value = draft.body;
	openSheet({
		title: "지시 고치기",
		fields: [title ? h("label", { class: "field" }, "제목", title) : null, h("label", { class: "field" }, "내용", body)],
		ok: "고치기",
		focus: body,
		async run() {
			const patch = title ? { title: title.value, body: body.value } : { body: body.value };
			const result = await pageTool("revise_instruction", { draftId: draft.id, patch });
			return result.draft ? "" : "고치지 못했습니다";
		},
	});
}

function flagsOf(draft) {
	const flags = draft.missing.map((key) => ({ text: MISSING_LABEL[key], gap: true }));
	if (EFFECT_LABEL[draft.effectKind]) flags.push({ text: EFFECT_LABEL[draft.effectKind] });
	if (draft.reversible === "no" && draft.effectKind !== "irreversible") flags.push({ text: EFFECT_LABEL.irreversible });
	if (draft.reversible === "unknown") flags.push({ text: "되돌릴 수 있는지 모름" });
	return flags;
}

// ---------- the sheet ----------

function openSheet({ title, lines = [], fields = [], ok, focus, run: action }) {
	els.sheetTitle.textContent = title;
	els.sheetLines.replaceChildren(...lines.map((line) => h("p", { "data-user-content": true }, line)));
	els.sheetFields.replaceChildren(...fields.filter(Boolean));
	els.sheetFields.hidden = fields.length === 0;
	els.sheetStatus.textContent = "";
	els.sheetOk.textContent = ok;
	els.sheetOk.disabled = false;
	sheetRun = action;
	if (!els.sheet.open) els.sheet.showModal();
	(focus || els.sheetTitle).focus();
	// A sheet opened over a locked page would be on top of the lock.
	if (pocketLocked) lockPocket();
}

async function runSheet() {
	const action = sheetRun;
	if (!action || els.sheetOk.disabled) return;
	els.sheetOk.disabled = true;
	els.sheetStatus.classList.remove("error");
	els.sheetStatus.textContent = SENDING_TEXT;
	let error;
	try {
		error = await action();
	} catch (cause) {
		console.error("live: sheet action failed", cause);
		error = FAILED_TEXT;
	}
	if (sheetRun !== action) return;
	if (!error) {
		els.sheet.close();
		return;
	}
	els.sheetStatus.classList.add("error");
	els.sheetStatus.textContent = error;
	els.sheetOk.disabled = false;
}

function removeCard(matches) {
	const index = log.findIndex(matches);
	if (index === -1) return;
	const [entry] = log.splice(index, 1);
	const node = nodes.get(entry);
	if (node) {
		stopCardDictation(node);
		node.remove();
	}
	nodes.delete(entry);
}

// Each button closes over the option and the proposal revision displayed on this card.
function decisionButtons({ id, revision, cardEpoch, textEffectLine, options }) {
	const status = h("span", { role: "status" });
	const input = h("textarea", { rows: "2", "data-decision-text": true,
		"aria-label": options.length ? "답변 메모" : "답변", placeholder: options.length ? "답변 메모 (선택)" : "답변" });
	const dictate = cardDictation(input, {
		playing: () => vendor?.playing?.() ?? state.phase === "speaking",
		allowed: () => org.data?.policy?.voice?.allowed?.includes("webspeech"),
		vendorInput: () => cardVendorInput(org.data?.inputVendors),
		suspend: () => vendor?.suspendInput?.(),
	});
	const choices = options.length ? options : [{ value: null, label: "답변 보내기", effectLine: textEffectLine }];
	const buttons = choices.map(({ value, label, effectLine }) => {
		const button = h("button", { type: "button", "data-decision-confirm": id, "data-choice": value }, label, effectLine ? h("span", { class: "effect-line" }, ` · ${effectLine}`) : null);
		button.addEventListener("click", async () => {
			const text = input?.value;
			if (value === null && !text.trim()) {
				input.focus();
				return;
			}
			dictate.stopDictation();
			for (const entry of buttons) entry.disabled = true;
			input.disabled = true;
			dictate.refreshDictation();
			status.textContent = SENDING_TEXT;
			try {
				const result = await tapCommand({ type: "proposal", id }, revision, value, "proposal.answer", { proposalId: id, revision, choice: value, text, via: "screen" }, cardEpoch);
				if (result.ok) {
					pageResult({ closedDecision: id });
					note("답을 전했습니다");
					return;
				}
			} catch (error) {
				console.error("live: decision not confirmed", error);
			}
			status.textContent = FAILED_TEXT;
			for (const entry of buttons) entry.disabled = false;
			input.disabled = false;
			dictate.refreshDictation();
		});
		return button;
	});
	return h("div", { class: "card-foot" }, input, dictate, ...buttons, status);
}
// ---------- the roster ----------

async function loadOrg() {
	try {
		const data = await getJson("/api/org/state");
		org = { status: "ok", data };
		organized = data.exists;
		if (addressee?.type === "persona" && !data.personas?.some(({ id, state }) => id === addressee.id && state === "active")) {
			addressee = null;
		}
	} catch (error) {
		console.error("live: organization not loaded", error);
		org = { status: "error" };
	}
	render();
}

async function loadSessions() {
	try {
		sessions = { status: "ok", rows: (await getJson("/api/threads")).items };
	} catch (error) {
		console.error("live: sessions not loaded", error);
		sessions = { status: "error" };
	}
	render();
}

function sessionTitle(row) {
	return row.title || `세션 ${row.session.slice(0, 8)}`;
}

// Until the organization is read there is no telling which sessions are a persona's, so none is listed.
function ownSessions() {
	if (sessions.status !== "ok" || org.status !== "ok") return [];
	const personas = new Set(org.data.personaSessions);
	return sessions.rows.filter((row) => row.live && !row.hidden && !personas.has(row.session));
}

function personaStat(persona) {
	if (persona.budgetLevel === "stop") return { text: "예산 한도 도달", warn: true };
	if (persona.running > 0) return { text: `실행 ${persona.running}` };
	if (!persona.memoryReady) return { text: "첫 가동 대기" };
	return null;
}

function rowBody(name, detail, stat) {
	return [
		icon(CHECK),
		h("span", { class: "who" }, h("span", { class: "name", "data-user-content": true }, name), detail ? [" ", h("span", { class: "role", "data-user-content": true }, detail)] : null),
		stat ? h("span", { class: `stat${stat.warn ? " warn" : ""}` }, stat.text) : null,
	];
}

function pickRow(type, id, body) {
	const picked = addressee !== null && addressee.type === type && addressee.id === id;
	return h("li", null, h("button", { type: "button", class: "row", "aria-pressed": picked ? "true" : "false", "data-pick": type, "data-id": id }, body));
}

function personaRow(persona) {
	const part = KIND_LABEL[persona.kind] || persona.role;
	const body = rowBody(persona.name, part === persona.name ? "" : part, personaStat(persona));
	return persona.state === "active" && persona.kind !== "chief" ? pickRow("persona", persona.id, body) : h("li", { class: "row quiet" }, body);
}

function failedRow(what) {
	return h("p", { class: "plain error" }, LOAD_FAILED_TEXT, h("button", { type: "button", class: "link", "data-retry": what }, "다시 시도"));
}

function rosterNodes(own) {
	const out = [];
	if (org.status === "pending") {
		if (slow) out.push(h("div", { class: "sk", "aria-hidden": "true" }, h("div", { class: "sk-bar" }), h("div", { class: "sk-bar" })));
	} else if (org.status === "error") {
		out.push(h("section", { class: "group" }, h("h2", null, "팀"), failedRow("org")));
	} else if (!org.data.exists) {
		out.push(h("p", { class: "plain" }, "팀이 아직 없습니다"));
	} else {
		const shown = org.data.personas.filter((persona) => persona.state === "active");
		const chief = shown.filter((persona) => persona.kind === "chief");
		if (chief.length) out.push(h("section", { class: "group" }, h("ul", null, chief.map(personaRow))));
		for (const entry of org.data.orgs) {
			const members = shown.filter((persona) => persona.org === entry.id).sort((a, b) => Number(b.kind === "head") - Number(a.kind === "head"));
			const head = h("h2", { "data-user-content": true }, entry.name, entry.remote ? h("span", { class: "chip chip-ended" }, "다른 PC") : null);
			out.push(h("section", { class: "group" }, head, h("ul", null, members.map(personaRow))));
		}
	}
	if (sessions.status === "error") {
		out.push(h("section", { class: "group" }, h("h2", null, "세션"), failedRow("sessions")));
	} else if (own.length) {
		// A folder outside git has the branch "-".
		const where = (row) => [row.product, row.branch === "-" ? null : row.branch].filter(Boolean).join(" · ");
		const rows = own.map((row) => pickRow("session", row.session, rowBody(sessionTitle(row), where(row), SESSION_STATUS[row.status] ? { text: SESSION_STATUS[row.status] } : null)));
		out.push(h("section", { class: "group" }, h("h2", null, "세션"), h("ul", null, rows)));
	}
	out.push(h("div", { class: "roster-foot" }, h("a", { class: "link", href: "/org" }, "팀 열기")));
	return out;
}

// ---------- render ----------

function shownPhase() {
	if (offline) return "offline";
	if (micRefused) return "blocked";
	if (conversationOn() && (state.pendingTools.length > 0 || (vendorBusy && state.phase === "listening"))) return "thinking";
	if (state.phase === "ended" && startFailed) return "idle";
	if (state.phase === "listening" && vendorKind === "text") return "typing";
	return state.phase;
}

function renderBand() {
	const shown = shownPhase();
	const on = conversationOn();
	els.phase.dataset.phase = shown;
	if (shown !== shownName) {
		shownName = shown;
		shownSince = Date.now();
	}
	const waited = Date.now() - shownSince;
	const counted = COUNTED.has(shown);
	els.phaseText.textContent = counted && waited >= COUNT_FROM_MS ? `${PHASE_LABEL[shown]} ${Math.floor(waited / SECOND_MS)}초` : PHASE_LABEL[shown];
	if (counted && phaseTicker === null) phaseTicker = setInterval(renderBand, SECOND_MS);
	else if (!counted && phaseTicker !== null) {
		clearInterval(phaseTicker);
		phaseTicker = null;
	}
	els.usage.hidden = use === null;
	els.usage.textContent = use === null ? "" : usageLine(use);
	els.phase.disabled = !(vendor && RUNNING.has(state.phase));
	if (shown === "speaking") els.phase.setAttribute("aria-label", "말하는 중, 답 끊기");
	else els.phase.removeAttribute("aria-label");
	els.vendor.hidden = vendorKind === null;
	els.vendor.textContent = vendorKind === null ? "" : VENDOR_LABEL[vendorKind];
	els.fallbackNote.hidden = fallback === null;
	els.fallbackNote.textContent = fallback === null ? "" : `${VENDOR_LABEL[fallback.from]} 시작 실패: ${fallback.reason}`;
	els.talk.textContent = on ? "대화 끝내기" : "대화 시작";
	els.talk.dataset.on = on ? "true" : "false";
	els.talk.disabled = restoring;
	// A typed talk is read on the screen, so it is not carried in a pocket: the lock is off until a voice talk runs.
	pocketButton.hidden = !voiceOffered;
	pocketButton.disabled = !on || vendorKind === "text";
	els.notice.hidden = !(startFailed || restoreFailed);
	els.notice.firstElementChild.textContent = restoreFailed ? LOAD_FAILED_TEXT : START_FAILED_TEXT;
}

function turnNode(turn) {
	return h("article", { class: `msg ${turn.role === "owner" ? "user" : "agent"}`, "data-turn": turn.turnId }, h("div", { class: "bubble", "data-user-content": true }));
}

function updateTurn(node, turn) {
	const bubble = node.firstChild;
	if (bubble.textContent !== turn.text) bubble.textContent = turn.text;
	node.classList.toggle("cut", turn.interrupted);
	const text = turn.role === "assistant" ? (turn.interrupted ? "끊김" : "") : unsent.has(turn.turnId) ? FAILED_TEXT : "";
	let line = node.querySelector(".state");
	if (!text) {
		if (line) line.remove();
		return;
	}
	if (!line) {
		line = h("div", { class: "state" });
		node.append(line);
	}
	line.classList.toggle("warn", turn.role === "owner");
	line.textContent = text;
}

function cardNode(card) {
	const lines = Array.isArray(card.lines) ? card.lines.filter((line) => String(line).trim() !== "") : [];
	const href = safeHref(card.href);
	const open = href ? h("div", { class: "card-foot" }, h("a", href.startsWith("/") ? { class: "link", href } : { class: "link", href, target: "_blank", rel: "noopener noreferrer" }, "열기")) : null;
	return h(
		"article",
		{ class: "msg agent card", "data-card": true },
		h("div", { class: "bubble" }, h("p", { class: card.failed ? "card-title error" : "card-title", "data-user-content": true }, card.title), lines.length ? h("ul", { class: "card-lines", "data-user-content": true }, lines.map((line) => h("li", null, line))) : null, card.decision ? decisionButtons(card.decision) : open),
	);
}

function renderLog() {
	const stick = els.room.scrollHeight - els.room.scrollTop - els.room.clientHeight <= NEAR_BOTTOM_PX;
	const turns = new Map(state.turns.map((turn) => [turn.turnId, turn]));
	for (const entry of log) {
		let node = nodes.get(entry);
		if (!node) {
			if (entry.kind === "turn") node = turnNode(turns.get(entry.id));
			else if (entry.kind === "card") node = cardNode(entry.card);
			else node = h("article", { class: "msg sys" }, h("div", { class: "line" }, entry.text));
			nodes.set(entry, node);
			els.log.append(node);
		}
		if (entry.kind === "turn") updateTurn(node, turns.get(entry.id));
		const dictate = node.querySelector("[data-dictate]");
		dictate?.refreshDictation();
	}
	const hearing = state.interim ? state.interim.text : "";
	if (hearing) {
		if (!interimNode) interimNode = h("article", { class: "msg user interim" }, h("div", { class: "bubble", "data-user-content": true }));
		interimNode.firstChild.textContent = hearing;
		els.log.append(interimNode);
	} else if (interimNode) {
		interimNode.remove();
		interimNode = null;
	}
	els.empty.hidden = restoring || log.length > 0 || hearing !== "";
	if (stick) els.room.scrollTop = els.room.scrollHeight;
}

function renderDraft() {
	const draft = state.draft;
	if (!changed("draft", [draft, draftBusy, draftError])) return;
	els.draft.hidden = !draft;
	if (!draft) return;
	const toSession = typeof draft.to?.session === "string";
	els.draft.dataset.draft = draft.id;
	els.draft.dataset.revision = draft.revision;
	els.draftSay.textContent = draft.readback;
	els.draftFlags.replaceChildren(...flagsOf(draft).map((flag) => h("span", { class: `chip ${flag.gap ? "chip-blocked" : "chip-working"}` }, flag.text)));
	// A message to a session is read back whole, so its text is already in the sentence above.
	els.draftBody.hidden = toSession || !draft.body;
	els.draftBody.textContent = draft.body;
	const facts = [];
	if (draft.due) facts.push(h("dt", null, "기한"), h("dd", { "data-user-content": true }, draft.deadline ?? draft.due));
	if (draft.why) facts.push(h("dt", null, "이유"), h("dd", { "data-user-content": true }, draft.why));
	if (draft.doneWhen.length) facts.push(h("dt", null, "완료 조건"), h("dd", { "data-user-content": true }, h("ul", null, draft.doneWhen.map((line) => h("li", null, line)))));
	els.draftFacts.replaceChildren(...facts);
	els.draftStatus.classList.toggle("error", !draftBusy && draftError !== "");
	els.draftStatus.textContent = draftBusy ? SENDING_TEXT : draftError;
	els.draftSend.disabled = draftBusy || draft.missing.length > 0;
	els.draftEdit.disabled = draftBusy;
	els.draftCancel.disabled = draftBusy;
}

function renderTopic() {
	const topic = state.topic;
	if (!changed("topic", topic ? [topic.root.question, topic.current.id, topic.open.map((node) => [node.id, node.title])] : null)) return;
	els.topic.hidden = !topic;
	if (!topic) return;
	els.topicRoot.textContent = topic.root.question;
	els.topicSum.textContent = `열린 갈래 ${topic.open.length}`;
	els.topicHead.disabled = topic.open.length === 0;
	const rows = topic.open.map((node) =>
		h("li", null, h("button", { type: "button", class: "row", "data-topic": node.id, "aria-current": node.id === topic.current.id ? "true" : null }, icon(CHECK), h("span", { class: "name", "data-user-content": true }, node.title))),
	);
	const focused = els.topicBody.contains(document.activeElement) ? document.activeElement.dataset.topic : null;
	els.topicBody.replaceChildren(h("ul", null, rows));
	if (focused) els.topicBody.querySelector(`[data-topic="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

// ---------- the topic ----------

/** The topic line as the server has it now. */
async function refreshTopic() {
	try {
		const { topic } = await getJson(`/api/live/conversation/${convId}`);
		pageResult({ topic });
	} catch (error) {
		console.error("live: topic not loaded", error);
	}
}

/** A tap on an open branch makes it the one being talked about. */
async function returnTo(id) {
	if (topicBusy) return;
	topicBusy = true;
	try {
		const res = await postJson("/api/org/cmd", orgCommand("topic.move", { move: "resume", id }));
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
	} catch (error) {
		console.error("live: topic not changed", error);
		note("바꾸지 못했습니다");
	}
	await refreshTopic();
	topicBusy = false;
}

function renderRoster() {
	const own = ownSessions();
	if (!changed("roster", [org, sessions.status, own, addressee, slow])) return;
	const working = org.status === "ok" && org.data.exists ? org.data.personas.reduce((sum, persona) => sum + persona.running, 0) : 0;
	const paused = org.status === "ok" && org.data.exists && org.data.paused;
	els.rosterSum.textContent = [paused ? "멈춤" : null, addressee ? `받는 이 ${addressee.name}` : working > 0 ? `실행 ${working}` : null].filter(Boolean).join(" · ");
	els.rosterBody.setAttribute("aria-busy", org.status === "pending" || sessions.status === "pending" ? "true" : "false");
	const focused = els.rosterBody.contains(document.activeElement) ? document.activeElement.dataset : null;
	els.rosterBody.replaceChildren(...rosterNodes(own));
	if (!focused) return;
	const again = [...els.rosterBody.querySelectorAll("button")].find((button) => button.dataset.pick === focused.pick && button.dataset.id === focused.id && button.dataset.retry === focused.retry);
	if (again) again.focus({ preventScroll: true });
}

function render() {
	renderBand();
	renderLog();
	renderDraft();
	renderTopic();
	renderRoster();
}

// ---------- wiring ----------

function setFold(head, open) {
	head.setAttribute("aria-expanded", open ? "true" : "false");
}

const wide = window.matchMedia(WIDE);

function applyWide() {
	setFold(els.topicHead, wide.matches);
	setFold(els.rosterHead, wide.matches);
}

for (const head of [els.topicHead, els.rosterHead]) {
	head.addEventListener("click", () => setFold(head, head.getAttribute("aria-expanded") !== "true"));
}
wide.addEventListener("change", applyWide);

els.talk.addEventListener("click", (event) => {
	// The second click of a double tap would undo the first.
	if (event.detail > 1) return;
	if (conversationOn()) endConversation();
	else startConversation();
});
els.retry.addEventListener("click", () => {
	if (restoreFailed) void restore();
	else startConversation();
});
els.phase.addEventListener("click", () => {
	if (vendor) vendor.interrupt();
});

els.text.addEventListener("input", () => {
	els.send.disabled = restoring || els.text.value.trim() === "";
});
els.compose.addEventListener("submit", (event) => {
	event.preventDefault();
	submitText();
});
els.text.addEventListener("keydown", (event) => {
	if (event.key !== "Enter" || event.shiftKey || event.isComposing || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
	event.preventDefault();
	submitText();
});

els.draftSend.addEventListener("click", () => {
	const draft = state.draft;
	if (draft && !draftBusy) void withDraft(() => sendDraft(draft));
});
els.draftCancel.addEventListener("click", () => {
	if (!draftBusy) void withDraft(cancelDraft);
});
els.draftEdit.addEventListener("click", openEdit);

els.sheetForm.addEventListener("submit", (event) => {
	event.preventDefault();
	void runSheet();
});
els.sheetClose.addEventListener("click", () => els.sheet.close());
els.sheet.addEventListener("close", () => {
	sheetRun = null;
});

els.topicBody.addEventListener("click", (event) => {
	const row = event.target.closest("[data-topic]");
	if (row) void returnTo(row.dataset.topic);
});

els.rosterBody.addEventListener("click", (event) => {
	const retry = event.target.closest("[data-retry]");
	if (retry) {
		void (retry.dataset.retry === "org" ? loadOrg() : loadSessions());
		return;
	}
	const row = event.target.closest("[data-pick]");
	if (row) void pick(row.dataset.pick, row.dataset.id);
});

window.addEventListener("offline", () => {
	offline = true;
	if (conversationOn()) dispatch({ type: "network", state: "lost" });
	else render();
});
window.addEventListener("online", () => {
	offline = false;
	if (conversationOn()) dispatch({ type: "network", state: "back" });
	else render();
});

function loadRoster() {
	void loadOrg();
	void loadSessions();
}

document.addEventListener("visibilitychange", () => {
	acknowledgeInquiries();
	if (conversationOn()) dispatch({ type: "visibility", state: document.visibilityState });
	if (document.visibilityState !== "visible") return;
	loadRoster();
	if (organized && !restoring) void refreshTopic();
});
// A page that is left, kept for the back button or not, holds no microphone; coming back to it starts again.
window.addEventListener("pagehide", () => {
	stopCardDictation(els.log);
	dropVendor();
});
window.addEventListener("pageshow", (event) => {
	if (event.persisted && conversationOn()) resumeVendor();
});
setInterval(() => {
	if (document.visibilityState === "visible") loadRoster();
}, ROSTER_REFRESH_MS);
setTimeout(() => {
	slow = true;
	render();
}, SKELETON_DELAY_MS);

applyWide();
render();
loadRoster();
void watchInquiries(restoring ? restore() : null);
// The vendor in use is shown before the talk starts; nothing is contacted and no microphone is opened for it.
chooseVendor().then(
	(choice) => {
		if (vendor || starting) return;
		vendorKind = choice.vendor;
		render();
	},
	(error) => console.error("live: vendor choice failed", error),
);
