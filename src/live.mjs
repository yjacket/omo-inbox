import fs from "node:fs";
import path from "node:path";
import { redact } from "./redact.mjs";
import { shapeSpeech } from "./org/digest.mjs";
import { readback } from "./org/intake.mjs";
import { hasNumber, tzOffsetMin, utteranceVerdict } from "./org/policy.mjs";
import { OrgError, appendJsonl, readJson, readJsonl, writeJsonIfChanged } from "./org/store.mjs";
import { say as topicSay } from "./org/topics.mjs";

/**
 * Live voice on the server (plan todo 26): picks the voice vendor, mints its short-lived session, runs the
 * LIVE TOOLS against the organization and inbox facades, keeps the conversation log, and answers typed turns
 * with the keyless brain. Keys stay here: they never reach a return value, an error message or a log line.
 */

const OPENAI_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";
const GEMINI_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
const GEMINI_WS_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
// Responses delegation: "Start with gpt-6-luna" (developers.openai.com/api/docs/guides/live-delegation).
const OPENAI_BACKEND_MODEL = "gpt-6-luna";
const PAID = ["openai-live", "gemini-live"];
const ORDER = ["openai-live", "gemini-live", "webspeech"];
const WATCH_MS = 25 * 1000;
const TOKEN_START_MS = 60 * 1000;
const TOKEN_LIFE_MS = 30 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// A page that is still there calls watch every WATCH_MS.
const UNSEEN_MS = 90 * 1000;
const RESUME_TURNS = 20;
const MAX_HOPS = 2;
const TITLE_CHARS = 40;
const CONV_RE = /^[A-Za-z0-9_-]{1,80}$/;
const OWNER = { kind: "owner", personaId: null };

const SPEECH = {
	org_off: "조직이 아직 없습니다.",
	needs_tap: "화면의 카드를 눌러 확인해 주세요.",
	not_affirmed: "읽어 드린 내용이 맞으면 네라고만 말씀해 주세요.",
	revise_number: "숫자가 바뀌었다면 revise_instruction으로 고친 뒤 다시 읽어 주세요.",
	restate: "지시를 처음부터 다시 말씀해 주세요.",
	negated: "보내지 않았습니다. 무엇을 바꿀까요?",
	persona_session: "그 세션에는 이렇게 보낼 수 없습니다.",
	sent: "보냈습니다.",
	unsent: "확인했지만 세션에 전하지 못했습니다.",
	cancelled: "초안을 취소했습니다.",
	answered: "답을 전했습니다.",
	done: "처리했습니다.",
	nothing: "새로 전할 것이 없습니다.",
	failed: "처리하지 못했습니다.",
};

const BRAIN_RULES = [
	"Answer with one JSON object and nothing else: {\"say\": string, \"tool\": null | {\"name\": string, \"args\": object}}.",
	"`say` is what the voice assistant says to the owner in Korean. Call a tool only when the owner's words need one.",
	"After a tool runs you get its result and answer again. The tools follow as JSON-schema function declarations.",
].join("\n");

const str = { type: "string" };
const TOOLS = [
	["get_brief", "The inbox brief: sessions, waiting decisions and deferred work.", {}],
	["org_status", "The organization's state: open work and waiting decisions.", { org: str }],
	["draft_instruction", "Draft an instruction for a persona; the result is read back to the owner.", {
		to: str, title: str, body: str, why: str, doneWhen: { type: "array", items: str }, due: str,
		reversible: { type: "string", enum: ["yes", "no", "unknown"] }, effectKind: str,
	}, ["title", "body"]],
	["revise_instruction", "Change fields of the open draft; the new revision is read back.", { draftId: str, patch: { type: "object" } }, ["draftId", "patch"]],
	["confirm_instruction", "Send the draft after the owner said yes to its read-back.", { draftId: str }, ["draftId"]],
	["cancel_instruction", "Drop the open draft.", { draftId: str }, ["draftId"]],
	["next_item", "The next report, decision or reminder to tell the owner.", {}],
	["answer", "Answer a decision.", { proposalId: str, choice: str, text: str, confirmed: { type: "boolean" } }, ["proposalId"]],
	["later", "Defer a decision to a time.", { id: str, when: str }, ["id"]],
	["topic", "Move in the topic tree.", {
		move: { type: "string", enum: ["open", "branch", "merge", "park", "resume", "close", "promote"] },
		id: str, parent: str, title: str, question: str, conclusion: str,
		effect: { type: "string", enum: ["adopted", "rejected", "conditional", "info", "deferred"] }, resume: { type: "object" },
	}, ["move"]],
	["where_are_we", "The current topic, its open branches and what is parked.", {}],
	["say_to_session", "Draft a message to an inbox session; it is sent after the read-back and a yes.", { thread: str, text: str }, ["thread", "text"]],
	["show", "Show a card on the screen.", { title: str, lines: { type: "array", items: str }, href: str }, ["title", "lines"]],
	["proposal_signal", "Record how the owner reacted to a decision.", { proposalId: str, signal: str }, ["proposalId", "signal"]],
];
const TOOL_NAMES = TOOLS.map(([name]) => name);

export function loadKeys({ home, env, read }) {
	const raw = read(path.join(home, "live-keys.json"));
	let file = {};
	if (raw !== null) {
		try {
			file = JSON.parse(raw);
		} catch {
			throw new OrgError("bad_keys", "live-keys.json is not valid JSON");
		}
	}
	return { openai: file.openai || env.OPENAI_API_KEY || null, gemini: file.gemini || env.GEMINI_API_KEY || null };
}

export function toolSchemas() {
	return TOOLS.map(([name, description, properties, required = []]) => ({ name, description, parameters: { type: "object", properties, required } }));
}

export function vendorFor(config, keys, env, policy, usedMinutes) {
	const allowed = policy.voice.allowed;
	if (allowed.length === 0) return "text";
	if (env.INBOX_LIVE_FAKE === "1") return "fake";
	const metered = usedMinutes >= policy.voice.maxMinutesPerDay;
	const keyOf = { "openai-live": keys.openai, "gemini-live": keys.gemini };
	const usable = (kind) => allowed.includes(kind) && (!PAID.includes(kind) || (Boolean(keyOf[kind]) && !metered));
	const wanted = config.live?.vendor;
	if (wanted === "text") return "text";
	if (wanted && usable(wanted)) return wanted;
	return ORDER.find(usable) ?? "text";
}

function dayStart(nowMs, tz) {
	const offset = tzOffsetMin(tz) * MINUTE_MS;
	return Math.floor((nowMs + offset) / DAY_MS) * DAY_MS - offset;
}

function isPlain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function masked(text, key) {
	return redact(key ? text.split(key).join("…") : text);
}

function parseReply(text) {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end < start) return null;
	try {
		const value = JSON.parse(text.slice(start, end + 1));
		return isPlain(value) ? value : null;
	} catch {
		return null;
	}
}

function tokenHas(text, verdict) {
	return String(text).split(/\s+/).filter(Boolean).some((token) => utteranceVerdict(token) === verdict);
}

const numbersIn = (text) => String(text).match(/\d+/g) ?? [];
const unspaced = (text) => String(text).replace(/\s+/g, "");

const isSessionMessage = (draft) => typeof draft?.to?.session === "string";
const bare = (text) => text.replace(/[\s\p{P}\p{S}]+/gu, "");
// A read-back is the server's own speech said inside the turn, spacing and punctuation aside.
const readsBack = (text, speech) => bare(speech) !== "" && bare(text).includes(bare(speech));

export function createLive({ home, now, fetchImpl, keys, config, env, policy, org, inbox, model, speakable, voiceText, log, setTimer, clearTimer }) {
	const liveDir = path.join(home, "data", "live");
	const sessionsFile = path.join(liveDir, "sessions.json");
	const watchers = new Set();
	const watchedAt = new Map();
	const queues = new Map();

	function convDir(convId) {
		if (typeof convId !== "string" || !CONV_RE.test(convId)) throw new OrgError("bad_conv", "bad conversation id");
		return path.join(liveDir, convId);
	}
	const turnsFile = (convId) => path.join(convDir(convId), "events.jsonl");
	const stateFile = (convId) => path.join(convDir(convId), "state.json");
	const readTurns = (convId) => readJsonl(turnsFile(convId)).records;

	function loadState(convId) {
		return { vendor: null, draft: null, pending: null, readBack: null, restate: null, tools: {}, turns: {}, ...readJson(stateFile(convId), {}) };
	}

	function serial(convId, task) {
		convDir(convId);
		const run = (queues.get(convId) ?? Promise.resolve()).then(task);
		queues.set(convId, run.then(() => {}, () => {}));
		return run;
	}

	const speak = (text) => shapeSpeech(String(text ?? ""), { ...policy().voice, speakable }).speech;
	const refused = (code, text = SPEECH[code] ?? SPEECH.failed) => ({ ok: false, code, speech: speak(text) });

	// A read-back is never shortened: the whole sentence, scrubbed only, or null when voice cannot carry it
	// (longer than maxChars, or altered by the scrub).
	function wholeSpeech(sentence) {
		const heard = speakable(sentence, Infinity);
		return heard.length <= policy().voice.maxChars && unspaced(heard) === unspaced(sentence) ? heard : null;
	}

	// A session message takes the screen also when voice has no name to say for its session.
	const needsScreen = (draft) => wholeSpeech(draft.readback) === null || (isSessionMessage(draft) && !draft.to.name);

	// What is said for a draft. It never has a card: the page's draft panel is the card of a draft.
	const readbackSpeech = (draft) => (needsScreen(draft) ? speak(SPEECH.needs_tap) : wholeSpeech(draft.readback));

	function readSessions() {
		return readJson(sessionsFile, { sessions: [] }).sessions;
	}

	// Where an entry's metered time stops: its reported end, else where a pause not yet confirmed began, else its
	// last sighting once that is old, else now. Computed on every read, so that later sightings count a gap again.
	function endOf(entry, nowMs) {
		const unseen = nowMs - entry.lastSeenAt > UNSEEN_MS;
		const end = entry.endedAt ?? entry.resumedFrom ?? (unseen ? entry.lastSeenAt : nowMs);
		return Math.min(end, entry.startedAt + entry.maxSessionMin * MINUTE_MS);
	}

	const lastOpen = (sessions, convId) => sessions.findLast((entry) => entry.convId === convId && entry.endedAt === null);

	function writeSessions(sessions) {
		const nowMs = now();
		const from = dayStart(nowMs, policy().tz);
		writeJsonIfChanged(sessionsFile, { sessions: sessions.filter((entry) => endOf(entry, nowMs) >= from) });
	}

	function usedMinutes(nowMs) {
		const from = dayStart(nowMs, policy().tz);
		const today = (entry) => Math.max(0, endOf(entry, nowMs) - Math.max(entry.startedAt, from));
		return readSessions().reduce((sum, entry) => sum + today(entry), 0) / MINUTE_MS;
	}

	function choice() {
		const nowMs = now();
		const voice = policy().voice;
		const used = usedMinutes(nowMs);
		return {
			vendor: vendorFor(config, keys, env, policy(), used),
			limits: { idleEndMin: voice.idleEndMin, rate: voice.rate, maxSessionMin: Math.max(0, Math.floor(voice.maxMinutesPerDay - used)) },
		};
	}

	function newEntry(convId, vendor, maxSessionMin) {
		const nowMs = now();
		return { convId, vendor, startedAt: nowMs, lastSeenAt: nowMs, resumedFrom: null, maxSessionMin, endedAt: null };
	}

	// One un-ended entry per conversation: a reconnect keeps it, any other start ends it where it was last seen.
	function mint(convId, vendor, maxSessionMin) {
		const sessions = readSessions();
		const entry = lastOpen(sessions, convId);
		if (entry) {
			if (entry.vendor === vendor && now() - entry.startedAt < entry.maxSessionMin * MINUTE_MS) return;
			entry.endedAt = entry.lastSeenAt;
		}
		sessions.push(newEntry(convId, vendor, maxSessionMin));
		writeSessions(sessions);
	}

	// A start after a pause: the old stream had stopped, so it ends where it was last seen before the pause.
	function closePaused(convId) {
		const sessions = readSessions();
		const entry = lastOpen(sessions, convId);
		if (!entry || entry.resumedFrom === null) return;
		entry.endedAt = entry.resumedFrom;
		writeSessions(sessions);
	}

	function sessionEnded({ convId }) {
		const sessions = readSessions();
		const entry = lastOpen(sessions, convId);
		if (!entry) return false;
		entry.endedAt = entry.resumedFrom ?? now();
		writeSessions(sessions);
		return true;
	}

	function markSeen(convId, vendor) {
		const sessions = readSessions();
		const entry = lastOpen(sessions, convId);
		if (!entry) {
			// A paid stream that is still watched is metered, also after its entry was dropped.
			if (!PAID.includes(vendor)) return;
			sessions.push(newEntry(convId, vendor, choice().limits.maxSessionMin));
		} else {
			const nowMs = now();
			// The first sighting after a pause may be a page about to start anew: the pause counts once another follows.
			if (entry.resumedFrom !== null) entry.resumedFrom = null;
			else if (nowMs - entry.lastSeenAt > UNSEEN_MS) entry.resumedFrom = entry.lastSeenAt;
			entry.lastSeenAt = nowMs;
		}
		writeSessions(sessions);
	}

	async function post(url, headers, body, key) {
		let response;
		try {
			response = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
		} catch (error) {
			const message = masked(String(error?.message ?? error), key);
			log(`live vendor request failed: ${message}`);
			throw new OrgError("vendor_unreachable", message);
		}
		if (!response.ok) throw new OrgError("vendor_refused", `vendor answered ${response.status}`);
		return response.json();
	}

	async function registryOf() {
		const state = await org.query.state();
		return { orgs: state.orgs, personas: state.personas };
	}

	// What is said after a topic move: where the talk is now, by name.
	function topicSpeech(args, topic) {
		if (args.move === "branch" || args.move === "resume") return topicSay("branch", topic.current);
		if (args.move === "park") return topicSay("parked", topic.parked.find((node) => node.id === args.id));
		// After a merge or a close the talk is back at the topic that is current now, unless that one was closed itself.
		if ((args.move === "merge" || args.move === "close") && topic.current.state === "open") return topicSay("back", null, topic.current);
		return SPEECH.done;
	}

	async function topicOf() {
		if (!org.exists()) return null;
		try {
			return await org.query.whereAreWe();
		} catch (error) {
			if (error.code === "unknown_topic") return null;
			throw error;
		}
	}

	async function resumeBlock(convId, state) {
		const turns = readTurns(convId).filter((turn) => turn.final).slice(-RESUME_TURNS);
		if (!turns.length && !state.draft) return "";
		const lines = ["[이어지는 대화]", ...turns.map((turn) => `${turn.role}: ${turn.text}`)];
		if (state.draft) {
			const { id, revision, to, title, body, why, doneWhen, due, reversible, effectKind } = state.draft;
			lines.push(`열린 초안: ${JSON.stringify({ id, revision, to, title, body, why, doneWhen, due, reversible, effectKind })}`);
		}
		const topic = await topicOf();
		if (topic) lines.push(`주제: ${topic.current.title}`);
		return lines.join("\n");
	}

	function command(convId, suffix, verb, args) {
		const { tap, ...rest } = args;
		return org.execute({ commandId: `live-${convId}-${suffix}`, actor: OWNER, verb, args: { ...rest, via: "voice" } });
	}

	// The server, never the model, says what a session is called.
	async function named(to) {
		return typeof to?.session === "string" ? { session: to.session, name: await inbox.title(to.session) } : to;
	}

	// Every command that drafts, changes or sends to an addressee goes through here: a persona's session is none.
	async function addressed(to, convId, suffix, verb, args) {
		if (typeof to?.session === "string" && (await org.query.actorForSession(to.session))) return { ok: false, code: "persona_session" };
		return command(convId, suffix, verb, args);
	}

	function ownerWords(convId, state, subject) {
		if (!state.readBack || state.readBack.subject !== subject) return null;
		const after = readTurns(convId).filter((turn) => turn.role === "owner" && turn.final && turn.seq > state.readBack.seq);
		return after.length ? after.at(-1).text : null;
	}

	async function drafted(state, result) {
		if (!result.ok) return refused(result.code);
		const draft = result.result.draft;
		const text = readback(draft, await registryOf());
		state.draft = { ...draft, readback: text };
		const speech = readbackSpeech(state.draft);
		// A draft that voice cannot carry has no speech that would count.
		const screen = needsScreen(state.draft);
		state.pending = { subject: `draft:${draft.id}`, draftId: draft.id, revision: draft.revision, speech: screen ? "" : speech };
		state.readBack = null;
		state.restate = null;
		return { ...(screen ? { ok: false, code: "needs_tap" } : { ok: true }), speech, draft: state.draft };
	}

	async function confirmDraft(convId, state, id, draftId) {
		const subject = `draft:${draftId}`;
		if (state.draft?.id === draftId && needsScreen(state.draft)) return { ok: false, code: "needs_tap", speech: readbackSpeech(state.draft), draft: state.draft };
		// The refusal speaks the read-back itself, so that saying it counts.
		if (state.readBack?.subject !== subject) return state.draft ? { ok: false, code: "not_read_back", speech: readbackSpeech(state.draft) } : refused("not_read_back");
		const words = ownerWords(convId, state, subject);
		if (words === null) return refused("not_affirmed");
		const result = await addressed(state.draft.to, convId, id, "work.confirm", { draftId, utterance: words });
		if (!result.ok) {
			const numbered = result.code === "not_affirmed" && hasNumber(words);
			return refused(result.code, numbered ? SPEECH.revise_number : SPEECH[result.code]);
		}
		state.draft = null;
		state.pending = null;
		state.readBack = null;
		// The org facade delivers a session message itself and says whether it arrived.
		return { ok: true, speech: speak(result.result.delivered === false ? SPEECH.unsent : SPEECH.sent), draft: null };
	}

	// The decision's own sentence is what has to be heard: whole, and only for the answer it was made for.
	function askReadBack(state, subject, sentence, proposalId) {
		// A yes heard before this question answers nothing, even to the same choice: the proposal may have changed.
		if (state.readBack?.subject === subject) state.readBack = null;
		if (!sentence) {
			if (state.pending?.subject === subject) state.pending = null;
			return refused("not_read_back", SPEECH.failed);
		}
		const heard = wholeSpeech(sentence);
		if (heard === null) {
			// No speech counts for it; the card is kept so that a yes gets the same answer.
			// The card leads to the decision on the organization page, where it can be answered.
			const card = { title: "결정 확인", lines: sentence.split(/\r?\n/), href: `/org#${proposalId}` };
			state.pending = { subject, speech: "", card };
			return { ...refused("needs_tap"), card };
		}
		state.pending = { subject, speech: heard };
		return { ok: false, code: "needs_readback", speech: heard };
	}

	async function answerProposal(convId, state, id, args) {
		const subject = `proposal:${JSON.stringify([args.proposalId, args.choice ?? null, args.text ?? null])}`;
		const payload = { proposalId: args.proposalId, choice: args.choice, text: args.text };
		if (args.confirmed === true) {
			if (state.pending?.subject === subject && state.pending.card) return { ...refused("needs_tap"), card: state.pending.card };
			if (state.readBack?.subject !== subject) return state.pending?.subject === subject ? { ok: false, code: "not_read_back", speech: state.pending.speech } : refused("not_read_back");
			const words = ownerWords(convId, state, subject);
			if (words === null) return refused("not_affirmed");
			Object.assign(payload, { confirmed: true, utterance: words });
		}
		const result = await command(convId, id, "proposal.answer", payload);
		if (result.ok) return { ok: true, speech: speak(SPEECH.answered) };
		return result.code === "needs_readback" ? askReadBack(state, subject, result.readback, args.proposalId) : refused(result.code);
	}

	async function plain(convId, id, verb, args, text = SPEECH.done) {
		const result = await command(convId, id, verb, args);
		return result.ok ? { ok: true, speech: speak(text) } : refused(result.code);
	}

	async function runTool(convId, state, { id, name, args }) {
		if (state.tools[id]) return state.tools[id];
		const result = await toolResult(convId, state, id, name, isPlain(args) ? args : {});
		state.tools[id] = result;
		return result;
	}

	async function toolResult(convId, state, id, name, args) {
		if (!TOOL_NAMES.includes(name)) return refused("bad_tool");
		if (name === "get_brief") {
			const brief = await inbox.brief();
			return { ok: true, speech: speak(brief.text), card: { title: "브리핑", lines: brief.text.split("\n") } };
		}
		if (name === "show") return { ok: true, speech: "", card: { title: args.title, lines: args.lines, href: args.href ?? null } };
		if (!org.exists()) return refused("org_off");
		switch (name) {
			case "org_status": {
				const status = await org.query.state();
				const open = Object.entries(status.counts ?? {}).filter(([key]) => key !== "done" && key !== "cancelled").reduce((sum, [, count]) => sum + count, 0);
				return { ok: true, speech: speak(`열린 일 ${open}건, 답을 기다리는 결정 ${status.openProposals ?? 0}건입니다.`) };
			}
			case "draft_instruction": {
				const to = await named(args.to);
				return drafted(state, await addressed(to, convId, id, "work.draft", { ...args, to }));
			}
			case "revise_instruction": {
				const to = await named(args.patch?.to);
				// A patch without an addressee must stay without the key: revise resolves any `to` it finds.
				const patch = to === undefined ? args.patch : { ...args.patch, to };
				return drafted(state, await addressed(to, convId, id, "work.revise", { draftId: args.draftId, patch }));
			}
			case "confirm_instruction":
				return confirmDraft(convId, state, id, args.draftId);
			case "cancel_instruction": {
				const result = await command(convId, id, "work.cancel", { draftId: args.draftId });
				if (!result.ok) return refused(result.code);
				Object.assign(state, { draft: null, pending: null, readBack: null, restate: null });
				return { ok: true, speech: speak(SPEECH.cancelled), draft: null };
			}
			case "next_item": {
				const [item] = await org.query.digest({ limit: 1 });
				if (!item) return { ok: true, speech: speak(SPEECH.nothing) };
				return { ok: true, speech: speak(item.speakable), card: item.card, item: { kind: item.kind, id: item.id } };
			}
			case "answer":
				return answerProposal(convId, state, id, args);
			case "later":
				return plain(convId, id, "proposal.later", { proposalId: args.id, when: args.when });
			case "topic": {
				const result = await command(convId, id, "topic.move", args);
				if (!result.ok) return refused(result.code);
				const topic = await topicOf();
				return { ok: true, speech: speak(topicSpeech(args, topic)), topic };
			}
			case "where_are_we": {
				const topic = await topicOf();
				if (!topic) return { ok: true, speech: speak(SPEECH.nothing), topic: null };
				return { ok: true, speech: speak(`지금은 ${topic.current.title} 이야기입니다. 열린 갈래 ${topic.open.length}개, 미뤄 둔 것 ${topic.parked.length}개입니다.`), topic };
			}
			case "say_to_session": {
				const to = await named({ session: args.thread });
				return drafted(state, await addressed(to, convId, id, "work.draft", { to, title: "", body: args.text }));
			}
			case "proposal_signal":
				return plain(convId, id, "proposal.signal", { proposalId: args.proposalId, signal: args.signal });
		}
	}

	async function markReadBack(convId, state, seq) {
		const { pending } = state;
		if (pending.draftId) {
			const result = await command(convId, `readback-${seq}`, "work.readBack", { draftId: pending.draftId, revision: pending.revision });
			if (!result.ok) {
				log(`live read-back of ${pending.draftId} refused: ${result.code}`);
				return;
			}
		}
		state.readBack = { subject: pending.subject, revision: pending.revision ?? null, seq };
		state.pending = null;
	}

	async function record(convId, state, turn) {
		if (typeof turn.turnId !== "string" || turn.turnId === "" || typeof turn.text !== "string") throw new OrgError("bad_turn", "a turn needs turnId and text");
		const file = turnsFile(convId);
		const prior = readJsonl(file).records.find((line) => line.turnId === turn.turnId);
		if (prior) return prior.seq;
		const line = appendJsonl(file, {
			at: now(),
			turnId: turn.turnId,
			role: turn.role === "assistant" ? "assistant" : "owner",
			via: turn.via ?? null,
			text: turn.text,
			final: turn.final === true,
			interrupted: turn.interrupted === true,
		});
		const { pending } = state;
		if (line.role === "assistant" && line.final && !line.interrupted && pending && readsBack(line.text, pending.speech)) await markReadBack(convId, state, line.seq);
		return line.seq;
	}

	function vendorAllowed(vendor) {
		return vendor === null || choice().vendor === vendor;
	}

	async function renumber(convId, state, turnId, text) {
		const draft = state.draft;
		const held = new Set(numbersIn([draft.title, draft.body, ...draft.doneWhen].join("\n")));
		const said = numbersIn(text);
		if (held.size === 1 && said.length === 1) {
			const swap = (value) => String(value ?? "").replace(/\d+/g, said[0]);
			const patch = { title: swap(draft.title), body: swap(draft.body), doneWhen: draft.doneWhen.map(swap) };
			return runTool(convId, state, { id: `${turnId}-renumber`, name: "revise_instruction", args: { draftId: draft.id, patch } });
		}
		state.restate = draft.id;
		return refused("restate");
	}

	async function fallback(convId, state, turnId, text) {
		const call = (name, args) => runTool(convId, state, { id: `${turnId}-fallback`, name, args });
		if (!state.draft) return call("draft_instruction", { title: text.split("\n")[0].slice(0, TITLE_CHARS), body: text });
		const draftId = state.draft.id;
		if (tokenHas(text, "negated")) return call("cancel_instruction", { draftId });
		if (state.restate === draftId && !tokenHas(text, null)) return call("revise_instruction", { draftId, patch: { body: text } });
		if (!tokenHas(text, null)) return { ok: false, code: "not_affirmed", speech: readbackSpeech(state.draft) };
		const result = await call("confirm_instruction", { draftId });
		if (result.ok || result.code !== "not_affirmed" || state.readBack?.subject !== `draft:${draftId}`) return result;
		return renumber(convId, state, turnId, text);
	}

	async function brain(convId, state, turnId, text, block) {
		const system = [voiceText(), BRAIN_RULES, JSON.stringify(toolSchemas())].join("\n\n");
		let prompt = [block, `owner: ${text}`].filter(Boolean).join("\n\n");
		const cards = [];
		let last = null;
		for (let hop = 0; ; hop += 1) {
			const reply = await model.complete({ purpose: "intake", system, prompt });
			const parsed = reply.ok ? parseReply(reply.text) : null;
			if (!parsed) {
				if (hop === 0) last = await fallback(convId, state, turnId, text);
				if (last?.card) cards.push(last.card);
				return { say: last?.speech ?? "", cards };
			}
			const wanted = isPlain(parsed.tool) && typeof parsed.tool.name === "string" ? parsed.tool : null;
			if (!wanted || hop === MAX_HOPS) {
				// Only the server's own speech counts as a read-back, so the model's words never take its place.
				const verbatim = last?.draft || ["not_read_back", "needs_readback", "needs_tap"].includes(last?.code);
				const own = !verbatim && typeof parsed.say === "string" && parsed.say;
				return { say: own ? speak(parsed.say) : last?.speech ?? "", cards };
			}
			last = await runTool(convId, state, { id: `${turnId}-${hop}`, name: wanted.name, args: wanted.args });
			if (last.card) cards.push(last.card);
			prompt += `\n\ntool ${wanted.name}: ${JSON.stringify(last)}`;
		}
	}

	function choose({ convId }) {
		return serial(convId, () => {
			const state = loadState(convId);
			const current = choice();
			state.vendor = current.vendor;
			writeJsonIfChanged(stateFile(convId), state);
			return current;
		});
	}

	function session({ vendor, sdp, convId }) {
		return serial(convId, async () => {
			const state = loadState(convId);
			if (PAID.includes(vendor)) {
				// No stream starts for a page that is not there to be metered.
				if (!(now() - watchedAt.get(convId) <= UNSEEN_MS)) throw new OrgError("no_watch", "a paid session needs a live watch");
				closePaused(convId);
			}
			const current = choice();
			if (vendor !== current.vendor) throw new OrgError("vendor_changed", "the vendor is no longer the current choice");
			if (vendor === "openai-live" && (typeof sdp !== "string" || sdp === "")) throw new OrgError("need_sdp", "openai-live needs an SDP offer");
			state.vendor = vendor;
			writeJsonIfChanged(stateFile(convId), state);
			const { limits } = current;
			if (!PAID.includes(vendor)) return { vendor, limits };
			const instructions = [voiceText(), await resumeBlock(convId, state)].filter(Boolean).join("\n\n");
			const live = config.live ?? {};
			let answer;
			if (vendor === "openai-live") {
				const tools = toolSchemas().map((tool) => ({ type: "function", ...tool }));
				const result = await post(OPENAI_SESSIONS_URL, { authorization: `Bearer ${keys.openai}` }, {
					session: {
						model: live.openaiModel ?? "gpt-live-1.1",
						instructions,
						audio: { output: { voice: live.openaiVoice ?? "noeul" } },
						delegation: { type: "responses", responses: { model: live.openaiBackendModel ?? OPENAI_BACKEND_MODEL, instructions, tools, tool_choice: "auto" } },
					},
					transport: { type: "webrtc", sdp },
				}, keys.openai);
				answer = { vendor, sdp: result.transport.sdp, limits };
			} else {
				const nowMs = now();
				const result = await post(GEMINI_TOKENS_URL, { "x-goog-api-key": keys.gemini }, {
					uses: 1,
					expireTime: new Date(nowMs + TOKEN_LIFE_MS).toISOString(),
					newSessionExpireTime: new Date(nowMs + TOKEN_START_MS).toISOString(),
				}, keys.gemini);
				const setup = {
					setup: {
						model: `models/${live.geminiModel ?? "gemini-4-live"}`,
						generationConfig: { responseModalities: ["AUDIO"] },
						systemInstruction: { parts: [{ text: instructions }] },
						tools: [{ functionDeclarations: toolSchemas() }],
						inputAudioTranscription: {},
						outputAudioTranscription: {},
						sessionResumption: {},
						contextWindowCompression: { slidingWindow: {} },
					},
				};
				answer = { vendor, token: result.name, wsUrl: GEMINI_WS_URL, setup, limits };
			}
			mint(convId, vendor, limits.maxSessionMin);
			return answer;
		});
	}

	function tool({ convId, id, name, args }) {
		return serial(convId, async () => {
			const state = loadState(convId);
			const result = await runTool(convId, state, { id, name, args });
			writeJsonIfChanged(stateFile(convId), state);
			return result;
		});
	}

	function appendTurn(turn) {
		return serial(turn.convId, async () => {
			const state = loadState(turn.convId);
			const seq = await record(turn.convId, state, turn);
			writeJsonIfChanged(stateFile(turn.convId), state);
			return { seq, vendorAllowed: vendorAllowed(state.vendor) };
		});
	}

	function turn({ convId, turnId, text }) {
		return serial(convId, async () => {
			const state = loadState(convId);
			if (state.turns[turnId]) return state.turns[turnId];
			const block = await resumeBlock(convId, state);
			await record(convId, state, { turnId, role: "owner", via: "text", text, final: true });
			const { say, cards } = await brain(convId, state, turnId, text, block);
			const answer = { say, cards, draft: state.draft };
			state.turns[turnId] = answer;
			writeJsonIfChanged(stateFile(convId), state);
			return answer;
		});
	}

	function watch({ convId, vendor }) {
		convDir(convId);
		watchedAt.set(convId, now());
		markSeen(convId, vendor);
		if (!vendorAllowed(vendor)) return Promise.resolve({ vendorAllowed: false });
		return new Promise((resolve) => {
			const entry = { vendor, settle: null };
			const timer = setTimer(() => {
				watchers.delete(entry);
				resolve({ vendorAllowed: true });
			}, WATCH_MS);
			entry.settle = (value) => {
				clearTimer(timer);
				watchers.delete(entry);
				resolve(value);
			};
			watchers.add(entry);
		});
	}

	function policyChanged() {
		const current = choice().vendor;
		for (const entry of [...watchers]) if (entry.vendor !== current) entry.settle({ vendorAllowed: false });
	}

	// A server that stops answers every held watch at once, so none keeps its connection open.
	function close() {
		for (const entry of [...watchers]) entry.settle({ vendorAllowed: vendorAllowed(entry.vendor) });
	}

	/** A draft confirmed or cancelled outside the conversation is no longer the open draft of any conversation. */
	function draftClosed(draftId) {
		let convIds;
		try {
			convIds = fs.readdirSync(liveDir).filter((name) => CONV_RE.test(name));
		} catch (error) {
			if (error.code === "ENOENT") return Promise.resolve();
			throw error;
		}
		return Promise.all(
			convIds.map((convId) =>
				serial(convId, () => {
					const state = loadState(convId);
					if (state.draft?.id !== draftId) return;
					Object.assign(state, { draft: null, pending: null, readBack: null, restate: null });
					writeJsonIfChanged(stateFile(convId), state);
				}),
			),
		);
	}

	async function conversation(convId) {
		const state = loadState(convId);
		return { turns: readTurns(convId), draft: state.draft, topic: await topicOf() };
	}

	return { choose, session, sessionEnded, tool, appendTurn, turn, watch, policyChanged, draftClosed, conversation, close };
}
