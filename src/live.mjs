import fs from "node:fs";
import path from "node:path";
import { FACT_LABELS, greetingText, liveFacts, overviewCard, overviewSpeech } from "./live-facts.mjs";
import { createLiveInquiry, INQUIRY_TOOLS } from "./live-inquiry.mjs";
import { redact } from "./redact.mjs";
import { shapeSpeech } from "./org/digest.mjs";
import { dueText, readback } from "./org/intake.mjs";
import { hasNegation, tzOffsetMin } from "./org/policy.mjs";
import { decisionEffectLine, displayOptions } from "./org/proposals.mjs";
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
const PAID = ["openai-live", "gemini-live"];
const KEY_OF = { "openai-live": "openai", "gemini-live": "gemini" };
const ORDER = ["openai-live", "gemini-live", "webspeech"];
const WATCH_MS = 25 * 1000;
const TOKEN_START_MS = 60 * 1000;
const TOKEN_LIFE_MS = 30 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// A page that is still there calls watch every WATCH_MS.
const UNSEEN_MS = 90 * 1000;
const RESUME_TURNS = 20;
const RESUME_MS = 30 * MINUTE_MS;
const GREET_QUIET_MS = 10 * MINUTE_MS;
// A paid vendor whose start failed is left out of its conversation until the first choice this long after.
const FALLBACK_MS = 10 * MINUTE_MS;
const MAX_HOPS = 2;
const TITLE_CHARS = 40;
const CONV_RE = /^[A-Za-z0-9_-]{1,80}$/;
const OWNER = { kind: "owner", personaId: null };

const SPEECH = {
	org_off: "팀이 아직 없습니다.",
	needs_tap: "화면의 카드를 눌러 확인해 주세요.",
	persona_session: "그 세션에는 이렇게 보낼 수 없습니다.",
	cancelled: "초안을 취소했습니다.",
	done: "처리했습니다.",
	nothing: "새로 전할 것이 없습니다.",
	failed: "처리하지 못했습니다.",
	listening: "말씀하세요.",
};

const REPLY_FORMAT = "[출력 지시] 위 대화에 직접 답하지 말고 반드시 JSON 객체 하나를 작성하세요. 첫 글자부터 {\"say\":\" 로 시작하세요.";
// The reminder's first token marks a line of it wherever the model repeats it.
const REPLY_MARK = REPLY_FORMAT.slice(0, REPLY_FORMAT.indexOf("]") + 1);
const BRAIN_RULES = [
	"## 서버 응답 생성 규칙",
	"입력은 대화 기록입니다. 마지막 owner 발화에 대한 음성 합성용 JSON을 만드세요. assistant 기록은 이미 읽은 말이며 출력 양식이 아닙니다.",
	"[나], [조직], [총괄], [소유자], [실행], [시각]과 도구 결과로 답하고, 거기 없는 것은 모른다고 하세요. 원인, 숫자, 이름을 지어내지 않습니다.",
	"이름과 역할은 [나]에 적힌 그대로이고, 다른 비서나 모델이라고 하지 않습니다. 모델을 물으면 두뇌 모델 줄의 괄호 앞 이름을 그대로 말하세요.",
	"총괄 본 세션의 모델을 물으면 [총괄]의 본 세션 모델 줄에서 답하세요.",
	"[나]는 당신(총괄비서)이고 [소유자]는 지금 말하는 상대입니다. 상대를 부를 때 [나]의 이름을 쓰지 않습니다. [소유자]의 이름이 모름이면 이름 없이 말합니다.",
	"느리다고 하거나 왜 느렸는지 물으면 [실행]의 직전 답 줄에 적힌 대기와 모델 시간을 초 숫자 그대로 말하고, 원인은 기록에 없으니 모른다고 말합니다. 직전 답 줄이 없으면 걸린 시간도 모른다고 말합니다.",
	"이미지 생성, 파일 생성과 웹 검색은 금지합니다. next_item은 소식, 보고, 기다리는 일을 요청할 때만 씁니다.",
	"조직 구성을 물으면 [조직]의 팀, 리더, 담당자 이름을 직접 말하세요. org_overview는 화면에 보여 달라고 할 때 씁니다.",
	"도구가 필요하면 {\"say\":\"\",\"tool\":{\"name\":\"도구명\",\"args\":{}}}을 출력하고 도구 결과로 다시 답하세요.",
	"소유자의 일과, 선호, 본인 시간은 [소유자]에서 답하세요.",
	"일반 문장은 오류입니다. 설명과 코드 블록 없이 다음 JSON의 say 값만 짧은 한국어 답변으로 바꿔 출력하세요: {\"say\":\"답변\",\"tool\":null}",
	REPLY_FORMAT,
].join("\n");

const str = { type: "string" };
const TOOLS = [
	["get_brief", "The inbox brief: sessions, waiting decisions and deferred work.", {}],
	["org_status", "The organization's state: open work and waiting decisions.", { org: str }],
	["org_overview", "Show the teams, their leaders, members and goals on the screen.", {}],
	["draft_instruction", "Draft an instruction for a persona; the result is read back to the owner.", {
		to: str, title: str, body: str, why: str, doneWhen: { type: "array", items: str }, due: str,
		reversible: { type: "string", enum: ["yes", "no", "unknown"] }, effectKind: str,
	}, ["title", "body"]],
	["revise_instruction", "Change fields of the open draft; the new revision is read back.", { draftId: str, patch: { type: "object" } }, ["draftId", "patch"]],
	["confirm_instruction", "Tell the owner to tap the draft card; never sends anything.", { draftId: str }, ["draftId"]],
	["cancel_instruction", "Drop the open draft.", { draftId: str }, ["draftId"]],
	["next_item", "The next report, decision or reminder to tell the owner.", {}],
	["answer", "Show the current decision card and name the option the owner mentioned, if any. Only a tap on an option answers it.", { proposalId: str, choice: str }, ["proposalId"]],
	["later", "Defer a decision to a time.", { id: str, when: str }, ["id"]],
	["topic", "Move in the topic tree.", {
		move: { type: "string", enum: ["open", "branch", "merge", "park", "resume", "close", "promote"] },
		id: str, parent: str, title: str, question: str, conclusion: str,
		effect: { type: "string", enum: ["adopted", "rejected", "conditional", "info", "deferred"] }, resume: { type: "object" },
	}, ["move"]],
	["where_are_we", "The current topic, its open branches and what is parked.", {}],
	["say_to_session", "Draft a message to an inbox session; only the card sends it.", { thread: str, text: str }, ["thread", "text"]],
	["show", "Show a card on the screen.", { title: str, lines: { type: "array", items: str }, href: str }, ["title", "lines"]],
	["proposal_signal", "Record how the owner reacted to a decision.", { proposalId: str, signal: str }, ["proposalId", "signal"]],
	...INQUIRY_TOOLS,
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

// What the owner is told when a paid vendor did not start, by the vendor's HTTP status.
function fallbackReason(status) {
	if (status === 401 || status === 403) return "키가 맞지 않음";
	if (status === 402 || status === 429) return "크레딧 없음";
	return "연결 실패";
}

function masked(text, key) {
	return redact(key ? text.split(key).join("…") : text);
}

/** The JSON object that starts at `start`, or null. */
function objectAt(text, start) {
	let depth = 0;
	let quoted = false;
	for (let i = start; i < text.length; i += 1) {
		const char = text[i];
		if (quoted) {
			if (char === "\\") i += 1;
			else if (char === "\"") quoted = false;
		} else if (char === "\"") quoted = true;
		else if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth > 0) continue;
			try {
				const value = JSON.parse(text.slice(start, i + 1));
				return isPlain(value) ? value : null;
			} catch {
				return null;
			}
		}
	}
	return null;
}

/** The reply object of a model answer: the first JSON object that holds `say` or `tool`. Text around it is left out. */
export function parseReply(text) {
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
		const value = objectAt(text, start);
		if (value && (Object.hasOwn(value, "say") || Object.hasOwn(value, "tool"))) return value;
	}
	return null;
}

/** What an answer without a reply object says: prose as it is, a broken reply object only through its `say`, never its raw text. */
function looseSay(text) {
	if (!/"(?:say|tool)"\s*:/.test(text)) return text.trim();
	const said = /"say"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(text)?.[1] ?? "";
	try {
		return JSON.parse(`"${said}"`).trim();
	} catch {
		return "";
	}
}

/** An answer never starts with the label of a fact block such as `[총괄]`: that is a heading of the facts, not speech. */
function unlabeled(say) {
	if (typeof say !== "string") return say;
	const text = say.trimStart();
	const label = Object.values(FACT_LABELS).find((value) => text.startsWith(value));
	if (!label) return say;
	const rest = text.slice(label.length);
	// A heading ("[총괄] …") goes; a label used as a word ("[총괄]에는 …") keeps the word without its brackets.
	return /^(?:[\s:：]|$)/u.test(rest) ? rest.replace(/^[\s:：]+/u, "") : label.slice(1, -1) + rest;
}

const FIRST_PERSON = /(?:^|\s)(?:제가|저는|내가|나는|저희가|저희는|우리가|우리는)(?=\s|$)/u;
const ROLE_END = /(?:팀장|리더|담당자|팀원|직원|컨설턴트|님|씨)$/u;
// Abstract subjects and adverbs in 이 that name nobody who acted.
const NO_ACTOR = /^(?:이것|그것|저것|무엇|뭐|상황|문제|계획|일정|요청|질문|내용|안건|건|부분|답|결과|시간|초안|검토|작업|같|많|깊|굳|새로|일일)$/u;
const CONNECTIVE = /(?:서|고|니|니까|면|지만|는데|며|도록|해)$/u;

/**
 * Who the words before a statement's object name as its actor: the speaker, someone else, or nobody.
 * A heuristic over particles, not a parser: a name of the organization counts with any particle, another word only
 * with a subject particle, and a subject followed by a connective belongs to a clause of its own ("상황이 급해서 …").
 */
function actorIn(prefix, actors) {
	if (FIRST_PERSON.test(prefix)) return "self";
	const words = prefix.trim().split(/\s+/u).filter(Boolean);
	for (const [index, word] of words.entries()) {
		const [, stem, particle] = /^(.+?)(께서|이|가|은|는)$/u.exec(word) ?? [];
		if (!stem) continue;
		const known = actors.includes(stem) || ROLE_END.test(stem);
		if (!known && (particle === "은" || particle === "는" || NO_ACTOR.test(stem))) continue;
		if (words.slice(index + 1).some((later) => CONNECTIVE.test(later))) continue;
		return "other";
	}
	return null;
}

export function claimsWithoutTool(say, actors = []) {
	const claims = new Set();
	// Quoted titles can contain sentence punctuation or even a whole claim.
	const text = say.replace(/“[^”\r\n]*”|‘[^’\r\n]*’|"[^"\r\n]*"|'[^'\r\n]*'|「[^」\r\n]*」|『[^』\r\n]*』/gu, "…");
	for (const part of text.split(/[\r\n]|(?<=[.!?．。！？])(?=\s|$)/u)) {
		// Keep question marks so even "전달했어요?" is not a receipt.
		const sentence = part.trim().replace(/[.!．。！]+$/u, "").trimEnd();
		const verbs = /(?:(?<draft>(?:만들었|작성했|준비했)(?:습니다|어요))|(?:넘겼|넘기겠|(?:부탁|전달|요청)했|맡겼)(?:습니다|어요)|넘길게요)(?=$|: )|(?:넘겼|(?:부탁|전달|요청)했|맡겼)(?:습니다만|지만|는데|으니까|으니|고|으며)(?=[\s,])/gu;
		for (const verb of sentence.matchAll(verbs)) {
			const before = sentence.slice(0, verb.index);
			if (/\s(?:안|못)\s*$/u.test(before)) continue;
			if (verb.groups.draft) {
				if (before.includes("초안") && actorIn(before, actors) !== "other") claims.add("draft");
			} else {
				// A subject inside the request itself ("총괄에게 계획이 맞는지 …") is not the one handing it over.
				const chief = before.search(/총괄(?:에게|께|한테)/u);
				if (chief >= 0 && actorIn(before.slice(0, chief), actors) !== "other") claims.add("handover");
			}
		}
	}
	return claims;
}

const numberPattern = /[+−-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)/g;
const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const numberCorrection = /^(?:make (?:it|that)|change (?:it|that) to)\s+([a-z]+)[.!]?$/i;
const assent = /^(?:yes|yep|ok(?:ay)?|go ahead|sure|네|예|응|그래|좋아요)[.!。]*$/iu;
const cancelTurn = /^(?:취소|그만|됐어|cancel|never mind)$/iu;
const laterTurn = /^(?:later|나중에)[.!。]*$/iu;
const numbersIn = (text) => String(text).match(numberPattern) ?? [];
const unspaced = (text) => String(text).replace(/\s+/g, "");
const isSessionMessage = (draft) => typeof draft?.to?.session === "string";

export function createLive({ home, now, fetchImpl, keys, config, env, policy, org, inbox, model, speakable, voiceText, log, setTimer, clearTimer }) {
	const liveDir = path.join(home, "data", "live");
	const sessionsFile = path.join(liveDir, "sessions.json");
	const watchers = new Set();
	const watchedAt = new Map();
	const queues = new Map();
	// Per conversation: the turn ids whose work has not started, in call order, and the owner texts merged turns carry
	// on. `asked` holds every turn that is queued or being answered, so a second send of it is that same turn.
	const waiting = new Map();
	const carried = new Map();
	const asked = new Map();

	function convDir(convId) {
		if (typeof convId !== "string" || !CONV_RE.test(convId)) throw new OrgError("bad_conv", "bad conversation id");
		return path.join(liveDir, convId);
	}
	const turnsFile = (convId) => path.join(convDir(convId), "events.jsonl");
	const stateFile = (convId) => path.join(convDir(convId), "state.json");
	const readTurns = (convId) => readJsonl(turnsFile(convId)).records;

	function loadState(convId) {
		const state = { vendor: null, draft: null, tools: {}, turns: {}, ...readJson(stateFile(convId), {}) };
		if (!state.decisions) {
			state.decisions = {};
			for (const result of Object.values(state.tools)) {
				if (result.card?.decision) state.decisions[result.card.decision.id] = 0;
				if (result.closedDecision) delete state.decisions[result.closedDecision];
			}
		}
		return state;
	}

	function serial(convId, task) {
		convDir(convId);
		const run = (queues.get(convId) ?? Promise.resolve()).then(task);
		queues.set(convId, run.then(() => {}, () => {}));
		return run;
	}

	const speak = (text) => shapeSpeech(String(text ?? ""), { ...policy().voice, speakable }).speech;
	const refused = (code, text = SPEECH[code] ?? SPEECH.failed) => ({ ok: false, code, speech: speak(text) });
	const relay = createLiveInquiry({
		org, command, now, resumeMs: RESUME_MS, watchMs: WATCH_MS, setTimer, clearTimer, model, policy, speak, refused,
		replyText: (text) => parseReply(text)?.say ?? looseSay(text),
		serial, loadState, readTurns, record, saveState: (convId, state) => writeJsonIfChanged(stateFile(convId), state),
	});

	// A read-back is never shortened: the whole sentence, scrubbed only, or null when voice cannot carry it
	// (longer than maxChars, or altered by the scrub).
	function wholeSpeech(sentence) {
		const heard = speakable(sentence, Infinity);
		return heard.length <= policy().voice.maxChars && unspaced(heard) === unspaced(sentence) ? heard : null;
	}

	function cardSpeech(readback) {
		return wholeSpeech(`${readback} ${SPEECH.needs_tap}`) ?? speak(SPEECH.needs_tap);
	}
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

	/**
	 * The vendor for a conversation. Its state, when given, leaves out the paid vendor that failed to start there;
	 * choose() forgets that failure after FALLBACK_MS, so a talk that runs on the replacement keeps it until then.
	 */
	function choice(state = null) {
		const nowMs = now();
		const voice = policy().voice;
		const used = usedMinutes(nowMs);
		const fallback = state?.fallback ?? null;
		const usable = { ...keys() };
		if (fallback) usable[KEY_OF[fallback.from]] = null;
		return {
			vendor: vendorFor(config, usable, env, policy(), used),
			limits: { idleEndMin: voice.idleEndMin, rate: voice.rate, maxSessionMin: Math.max(0, Math.floor(voice.maxMinutesPerDay - used)) },
			fallback: fallback ? { from: fallback.from, reason: fallback.reason } : null,
		};
	}

	function models() {
		const live = config.live ?? {};
		return {
			"openai-live": { model: live.openaiModel ?? "gpt-live-1.1", backend: live.openaiBackendModel ?? "gpt-6-luna" },
			"gemini-live": { model: live.geminiModel ?? "gemini-4-live" },
		};
	}

	function inputVendors() {
		if (env.INBOX_LIVE_FAKE === "1" || usedMinutes(now()) >= policy().voice.maxMinutesPerDay) return [];
		const { allowed } = policy().voice;
		const current = keys();
		return PAID.filter((kind) => allowed.includes(kind) && Boolean(current[KEY_OF[kind]]));
	}

	/** How each paid vendor stands for this conversation, for the facts block. */
	function paidOf(state) {
		const { allowed } = policy().voice;
		const current = keys();
		const { fallback } = state;
		return PAID.map((kind) => {
			if (fallback?.from === kind) return { kind, state: "failed", reason: fallback.reason };
			if (state.vendor === kind) return { kind, state: "in_use", reason: null };
			if (!allowed.includes(kind)) return { kind, state: "off", reason: null };
			return { kind, state: current[KEY_OF[kind]] ? "ready" : "no_key", reason: null };
		});
	}

	async function orgState() {
		return org.exists() ? org.query.state() : null;
	}

	async function factsFor(convId, state, vendor, liveModel) {
		const { voice, tz } = policy();
		const runtime = { vendor, liveModel, paid: paidOf(state) };
		if (!liveModel) runtime.brain = { model: voice.brain.models[0], thinking: voice.brain.thinking };
		const lastAnswer = org.exists() ? await relay.lastAnswer(convId) : null;
		return liveFacts({ state: await orgState(), runtime, timing: state.timing ?? null, nowMs: now(), tz, lastAnswer });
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

	function sessionEnded({ convId, dictation }) {
		if (dictation === true) watchedAt.delete(convId);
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
		// The status stays on the error so the fallback reason can be told; the key is in neither.
		if (!response.ok) throw Object.assign(new OrgError("vendor_refused", `vendor answered ${response.status}`), { status: response.status });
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

	// Only the last RESUME_MS of talk is carried; `skip` leaves out turns the owner line already holds.
	async function resumeBlock(convId, state, skip = new Set()) {
		const from = now() - RESUME_MS;
		const turns = readTurns(convId).filter((turn) => turn.final && turn.at >= from && !skip.has(turn.turnId)).slice(-RESUME_TURNS);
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

	async function drafted(state, result) {
		if (!result.ok) return refused(result.code);
		const draft = result.result.draft;
		const { tz } = policy();
		const text = readback(draft, await registryOf(), tz);
		state.draft = { ...draft, readback: text, deadline: draft.due ? dueText(draft.due, tz) : null };
		state.restate = null;
		if (draft.refusal) return { ...refused(draft.refusal, text), draft: state.draft };
		const heard = isSessionMessage(draft) && !draft.to.name ? null : wholeSpeech(`${text} ${SPEECH.needs_tap}`);
		return heard === null ? { ...refused("needs_tap"), draft: state.draft } : { ok: true, speech: heard, draft: state.draft };
	}

	async function decisionCard(id, epoch) {
		if (!id || !org.exists()) return null;
		const [record] = await org.query.proposals({ id });
		if (!record || record.state !== "open") return null;
		const view = org.query.cardView?.(record, epoch);
		const proposal = view ? { ...record, cardEpoch: view.cardEpoch, reportCloses: view.reportCloses } : record;
		const revision = proposal.revisions.at(-1);
		const cardEpoch = proposal.cardEpoch ?? 0;
		if (epoch !== undefined && epoch !== cardEpoch) return null;
		const terms = [...new Set([revision.text, revision.speakable].filter((line) => line?.trim() && line !== proposal.question))];
		return {
			title: proposal.question,
			lines: terms.flatMap((term) => term.split("\n")),
			href: `/org#${id}`,
			decision: { id, revision: revision.n, cardEpoch, textEffectLine: decisionEffectLine(proposal), options: displayOptions(proposal).map(({ value, label, effectLine }) => ({ value, label, effectLine })) },
		};
	}

	async function showDecision(state, id, choice) {
		const card = await decisionCard(id);
		if (!card) return refused("not_found");
		delete state.decisions[id];
		state.decisions[id] = card.decision.cardEpoch;
		const named = card.decision.options.find((option) => option.value === choice);
		const readBack = [card.title, ...card.lines, named ? `말씀하신 선택지: ${named.label}.` : ""].filter(Boolean).join(" ");
		return { ...refused("needs_tap"), speech: cardSpeech(readBack), card };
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
			case "ask_chief":
				return relay.ask(convId, id, args.intent);
			case "chief_status":
				return relay.status(convId);
			case "org_status": {
				const status = await org.query.state();
				const open = Object.entries(status.counts ?? {}).filter(([key]) => key !== "done" && key !== "cancelled").reduce((sum, [, count]) => sum + count, 0);
				return { ok: true, speech: speak(`열린 일 ${open}건, 답을 기다리는 결정 ${status.openProposals ?? 0}건입니다.`) };
			}
			case "org_overview": {
				// The names are spoken too: on a voice call the card alone answers nothing.
				const roster = await org.query.state();
				return { ok: true, speech: speak(`${overviewSpeech(roster)} 화면에도 띄웠습니다.`), card: overviewCard(roster) };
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
				return { ...refused("needs_tap"), ...(state.draft?.id === args.draftId ? { draft: state.draft } : {}) };
			case "cancel_instruction": {
				const result = await command(convId, id, "work.cancel", { draftId: args.draftId });
				if (!result.ok) return refused(result.code);
				if (state.draft?.id === args.draftId) state.draft = null;
				return { ok: true, speech: speak(SPEECH.cancelled), draft: state.draft };
			}
			case "next_item": {
				const [item] = await org.query.digest({ limit: 1 });
				if (!item) return { ok: true, speech: speak(SPEECH.nothing) };
				if (item.kind === "ask") {
					const shown = await showDecision(state, item.id);
					return { ...shown, item: { kind: item.kind, id: item.id } };
				}
				return { ok: true, speech: speak(item.speakable), card: item.card, item: { kind: item.kind, id: item.id } };
			}
			case "answer":
				return showDecision(state, args.proposalId, args.choice);
			case "later": {
				const result = await plain(convId, id, "proposal.later", { proposalId: args.id, when: args.when });
				if (result.ok) delete state.decisions[args.id];
				return result.ok ? { ...result, closedDecision: args.id } : result;
			}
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

	function record(convId, turn) {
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
		return line.seq;
	}

	function vendorAllowed(vendor, state = null) {
		return vendor === null || choice(state).vendor === vendor;
	}

	async function renumber(convId, state, turnId, said) {
		const draft = state.draft;
		// The read-back title often mirrors the body; repeated quantities within either field are still ambiguous.
		const fields = [draft.title, draft.body, ...draft.doneWhen].map(numbersIn);
		const held = new Set(fields.flat());
		if (held.size === 1 && fields.every((numbers) => numbers.length <= 1) && said.length === 1) {
			const swap = (value) => String(value ?? "").replace(numberPattern, () => said[0]);
			const patch = { title: swap(draft.title), body: swap(draft.body), doneWhen: draft.doneWhen.map(swap) };
			return runTool(convId, state, { id: `${turnId}-renumber`, name: "revise_instruction", args: { draftId: draft.id, patch } });
		}
		state.restate = draft.id;
		return { ok: false, code: "restate", speech: speak("지시를 처음부터 다시 말씀해 주세요.") };
	}

	async function fallback(convId, state, turnId, text) {
		const call = (name, args) => runTool(convId, state, { id: `${turnId}-fallback`, name, args });
		const title = text.split("\n")[0].slice(0, TITLE_CHARS);
		const words = text.trim();
		if (laterTurn.test(words)) {
			for (const [id, epoch] of Object.entries(state.decisions).reverse()) {
				if (await decisionCard(id, epoch)) return call("later", { id });
			}
		}
		if (assent.test(words)) return refused("needs_tap");
		if (!state.draft) return call("draft_instruction", { title, body: text });
		const draftId = state.draft.id;
		if (cancelTurn.test(words)) return call("cancel_instruction", { draftId });
		const revise = () => call("revise_instruction", { draftId, patch: { title, body: text } });
		if (state.restate === draftId || hasNegation(words) || /\binstead\b/iu.test(words)) return revise();
		const number = numberWords.indexOf(numberCorrection.exec(words)?.[1]?.toLowerCase());
		const said = number === -1 ? numbersIn(text) : [String(number)];
		if (said.length) {
			if (number !== -1 || words === said[0] || /^(?:make (?:it|that)|change (?:it|that) to|응|네|예)\s/iu.test(words)) return renumber(convId, state, turnId, said);
			return revise();
		}
		return refused("needs_tap");
	}

	function brainRequest() {
		const systemPrompt = [voiceText(), JSON.stringify(toolSchemas()), BRAIN_RULES].join("\n\n");
		const { models, thinking } = policy().voice.brain;
		return { systemPrompt, models, thinking };
	}

	/** Answers one owner text; `timing` gathers the brain's calls and their milliseconds. */
	/** The names a report can be about: the organization's personas and teams. */
	async function actorNames() {
		if (!org.exists()) return [];
		const { personas = [], orgs = [] } = await org.query.state();
		return [...personas, ...orgs].map(({ name }) => name).filter((name) => typeof name === "string" && name);
	}

	async function brain(convId, state, turnId, text, context, timing) {
		const request = brainRequest();
		let prompt = [...context, `owner: ${text}`].filter(Boolean).join("\n\n");
		const cards = [];
		let last = null;
		let corrected = false;
		let closedDecision;
		const result = (say) => ({ say, cards, ...(closedDecision ? { closedDecision } : {}) });
		for (let hop = 0; ; ) {
			const reply = await model.complete({ purpose: "intake", ...request, prompt: `${prompt}\n${REPLY_FORMAT}`, warm: true });
			timing.calls += 1;
			timing.modelMs += reply.ms ?? 0;
			if (!reply.ok) {
				if (corrected) return result(speak(SPEECH.failed));
				if (hop === 0) last = await fallback(convId, state, turnId, text);
				if (last?.card) cards.push(last.card);
				closedDecision = last?.closedDecision ?? closedDecision;
				return result(last?.speech || speak(last?.ok ? SPEECH.done : SPEECH.failed));
			}
			// The model may repeat the reminder it was given; from its first token to the end of that line is never part of its answer.
			const written = reply.text.split("\n").map((line) => line.split(REPLY_MARK)[0]).join("\n");
			const parsed = parseReply(written);
			const say = unlabeled(parsed ? parsed.say : looseSay(written));
			const wanted = isPlain(parsed?.tool) && typeof parsed.tool.name === "string" ? parsed.tool : null;
			if (!wanted || hop === MAX_HOPS) {
				// What will be heard decides: an answer that shapes to no speech is as empty as no answer.
				const spoken = typeof say === "string" ? speak(say).trim() : "";
				if (spoken) {
					const claims = claimsWithoutTool(say, /총괄(?:에게|께|한테)|초안/u.test(say) ? await actorNames() : []);
					// A hand-over statement is true with an open request of this talk, may mean one that just ended, and is false with none.
					const backing = claims.has("handover") ? await relay.backing(convId) : "open";
					const noDraft = claims.has("draft") && !state.draft;
					const missing = [...(backing === "open" ? [] : ["ask_chief"]), ...(noDraft ? ["draft_instruction"] : [])];
					if (!missing.length) return result(spoken);
					if (corrected) return result(!noDraft && backing === "recent" ? spoken : speak(SPEECH.failed));
					corrected = true;
					prompt += `\n${missing.join(", ")} 도구를 호출하지 않았습니다. 지금 호출하거나 하지 않았다고 분명히 말하세요. 이미 끝난 요청을 말한 것이면 그렇게 말하세요.`;
					continue;
				}
				// Nothing to say: the tool's own words. Without any, silence is never an answer: an empty reply object is asked
				// again once, and a reply that was no JSON object and held no words is a failure at once.
				// After a tool the model is not asked again (the tool must not run twice): its words, or that it was done.
				if (last) return result(last.speech || speak(last.ok ? SPEECH.done : SPEECH.failed));
				if (!parsed || corrected) return result(speak(SPEECH.failed));
				corrected = true;
				prompt += "\n답이 비어 있습니다. 도구를 호출하거나 한 문장으로 답하세요.";
				continue;
			}
			last = await runTool(convId, state, { id: `${turnId}-${hop}`, name: wanted.name, args: wanted.args });
			hop += 1;
			if (last.card) cards.push(last.card);
			closedDecision = last.closedDecision ?? closedDecision;
			if (wanted.name === "ask_chief" || last.draft || last.code === "needs_tap" || last.closedDecision) return result(last.speech);
			prompt += `\n\ntool ${wanted.name}: ${JSON.stringify(last)}`;
		}
	}

	function choose({ convId }) {
		return serial(convId, () => {
			const state = loadState(convId);
			if (state.fallback && now() - state.fallback.at >= FALLBACK_MS) delete state.fallback;
			const current = choice(state);
			state.vendor = current.vendor;
			writeJsonIfChanged(stateFile(convId), state);
			return current;
		});
	}

	function session({ vendor, sdp, convId, dictation }) {
		return serial(convId, async () => {
			const state = loadState(convId);
			if (PAID.includes(vendor)) {
				// No stream starts for a page that is not there to be metered.
				if (!(now() - watchedAt.get(convId) <= UNSEEN_MS)) throw new OrgError("no_watch", "a paid session needs a live watch");
				closePaused(convId);
			}
			const current = choice(state);
			if (dictation === true ? !inputVendors().includes(vendor) : vendor !== current.vendor) throw new OrgError("vendor_changed", "the vendor is no longer the current choice");
			if (vendor === "openai-live" && (typeof sdp !== "string" || sdp === "")) throw new OrgError("need_sdp", "openai-live needs an SDP offer");
			state.vendor = vendor;
			writeJsonIfChanged(stateFile(convId), state);
			const { limits } = current;
			if (!PAID.includes(vendor)) return { vendor, limits };
			const liveModel = models()[vendor];
			const instructions = dictation === true ? "Listen and transcribe only. Do not answer or call any tools." : [voiceText(), await factsFor(convId, state, vendor, liveModel), await resumeBlock(convId, state)].filter(Boolean).join("\n\n");
			const key = keys()[KEY_OF[vendor]];
			let answer;
			try {
				answer = await paidStart(vendor, { instructions, sdp, dictation, liveModel, key, limits });
			} catch (error) {
				if (error.code === "vendor_refused" || error.code === "vendor_unreachable") {
					state.fallback = { from: vendor, reason: fallbackReason(error.status), at: now() };
					writeJsonIfChanged(stateFile(convId), state);
				}
				throw error;
			}
			if (dictation === true && (!watchedAt.has(convId) || !inputVendors().includes(vendor))) {
				throw new OrgError("vendor_changed", "card voice input ended during setup");
			}
			mint(convId, vendor, limits.maxSessionMin);
			return answer;
		});
	}

	/** Mints the paid vendor's short-lived session; the key goes to the vendor and nowhere else. */
	async function paidStart(vendor, { instructions, sdp, dictation, liveModel, key, limits }) {
		if (vendor === "openai-live") {
			const tools = dictation === true ? [] : toolSchemas().map((tool) => ({ type: "function", ...tool }));
			const result = await post(OPENAI_SESSIONS_URL, { authorization: `Bearer ${key}` }, {
				session: {
					model: liveModel.model,
					instructions,
					audio: { output: { voice: config.live?.openaiVoice ?? "noeul" } },
					delegation: { type: "responses", responses: { model: liveModel.backend, instructions, tools, tool_choice: "auto" } },
				},
				transport: { type: "webrtc", sdp },
			}, key);
			return { vendor, sdp: result.transport.sdp, limits };
		}
		const nowMs = now();
		const result = await post(GEMINI_TOKENS_URL, { "x-goog-api-key": key }, {
			uses: 1,
			expireTime: new Date(nowMs + TOKEN_LIFE_MS).toISOString(),
			newSessionExpireTime: new Date(nowMs + TOKEN_START_MS).toISOString(),
		}, key);
		const setup = {
			setup: {
				model: `models/${liveModel.model}`,
				generationConfig: { responseModalities: ["AUDIO"] },
				systemInstruction: { parts: [{ text: instructions }] },
				...(dictation === true ? {} : { tools: [{ functionDeclarations: toolSchemas() }] }),
				inputAudioTranscription: {},
				outputAudioTranscription: {},
				sessionResumption: {},
				contextWindowCompression: { slidingWindow: {} },
			},
		};
		return { vendor, token: result.name, wsUrl: GEMINI_WS_URL, setup, limits };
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
			const seq = record(turn.convId, turn);
			return { seq, vendorAllowed: vendorAllowed(state.vendor, state) };
		});
	}

	/**
	 * One owner turn. A turn whose work starts while later turns of its conversation still wait for an answer is
	 * merged: it is recorded, answers `merged` without a brain call, and its text is carried on, so the last waiting
	 * turn answers everything once. Its timing is kept for the next turn's facts.
	 */
	function turn({ convId, turnId, text }) {
		convDir(convId);
		const key = `${convId}\n${turnId}`;
		if (asked.has(key)) return asked.get(key);
		const calledAt = now();
		waiting.set(convId, [...(waiting.get(convId) ?? []), turnId]);
		const work = serial(convId, async () => {
			const behind = waiting.get(convId).filter((id) => id !== turnId);
			if (behind.length) waiting.set(convId, behind);
			else waiting.delete(convId);
			const state = loadState(convId);
			if (state.turns[turnId]) return state.turns[turnId];
			const carry = carried.get(convId) ?? [];
			// A turn sent again after its answer waits for nothing, so it merges no one.
			if (behind.some((id) => !state.turns[id])) {
				record(convId, { turnId, role: "owner", via: "text", text, final: true });
				carried.set(convId, [...carry, { turnId, text }]);
				const answer = { say: "", cards: [], merged: true, draft: state.draft };
				state.turns[turnId] = answer;
				writeJsonIfChanged(stateFile(convId), state);
				return answer;
			}
			const timing = { waitMs: now() - calledAt, modelMs: 0, calls: 0 };
			const block = await resumeBlock(convId, state, new Set([turnId, ...carry.map((entry) => entry.turnId)]));
			// A talk that never chose a vendor came in as typed text.
			const facts = await factsFor(convId, state, state.vendor ?? "text");
			record(convId, { turnId, role: "owner", via: "text", text, final: true });
			const said = [...carry.map((entry) => entry.text), text].join(" ");
			const answer = { ...await brain(convId, state, turnId, said, [facts, block], timing), draft: state.draft };
			state.turns[turnId] = answer;
			state.timing = timing;
			writeJsonIfChanged(stateFile(convId), state);
			// Let go only now: a turn whose answer failed still carries these texts when it is sent again.
			carried.delete(convId);
			return answer;
		}).finally(() => asked.delete(key));
		asked.set(key, work);
		return work;
	}

	/**
	 * What the chief says first: only that it listens when the talk had a turn in the last GREET_QUIET_MS. `store: false`
	 * leaves it unrecorded, for a vendor that stores its own transcript of it.
	 */
	function greet({ convId, store }) {
		return serial(convId, async () => {
			// Enqueue startup even for a silent greeting, without making the greeting wait on it.
			Promise.resolve().then(() => model.warm?.(brainRequest())).catch(() => {});
			const turns = readTurns(convId);
			const recent = turns.some((line) => now() - line.at < GREET_QUIET_MS);
			const say = recent ? SPEECH.listening : speak(greetingText({ state: await orgState() }));
			if (store !== false) {
				const n = turns.filter((line) => line.via === "greet").length + 1;
				record(convId, { turnId: `${convId}-g${n}`, role: "assistant", via: "greet", text: say, final: true });
			}
			return { say };
		});
	}

	function watch({ convId, vendor, dictation, ready }) {
		convDir(convId);
		const card = dictation === true;
		if (card && !inputVendors().includes(vendor)) return Promise.resolve({ vendorAllowed: false });
		watchedAt.set(convId, now());
		if (!card || ready !== true) markSeen(convId, vendor);
		if (card && ready === true) return Promise.resolve({ vendorAllowed: true });
		if (!card && !vendorAllowed(vendor, loadState(convId))) return Promise.resolve({ vendorAllowed: false });
		return new Promise((resolve) => {
			const entry = { convId, vendor, card, settle: null };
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

	// A held watch is judged by its own conversation: one that fell back from a paid vendor keeps its browser voice.
	const stillAllowed = (entry) => (entry.card ? inputVendors().includes(entry.vendor) : vendorAllowed(entry.vendor, loadState(entry.convId)));

	function policyChanged() {
		for (const entry of [...watchers]) {
			if (!stillAllowed(entry)) entry.settle({ vendorAllowed: false });
		}
	}

	// A server that stops answers every held watch at once, so none keeps its connection open.
	function close() {
		relay.close();
		for (const entry of [...watchers]) entry.settle({ vendorAllowed: stillAllowed(entry) });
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
					state.draft = null;
					writeJsonIfChanged(stateFile(convId), state);
				}),
			),
		);
	}

	async function conversation(convId) {
		const state = loadState(convId);
		// The conversation remembers IDs it showed; the stored proposal supplies today's view.
		const shown = new Set(Object.values(state.tools).map(({ card }) => card?.decision?.id).filter(Boolean));
		for (const id of Object.keys(state.decisions)) shown.add(id);
		const decisions = (await Promise.all([...shown].map((id) => decisionCard(id)))).filter(Boolean);
		const inquiries = await relay.history(convId, state);
		return { turns: readTurns(convId), inquiries, draft: state.draft, topic: await topicOf(), decisions, decision: decisions.at(-1) ?? null };
	}

	const { inquiries, inquiriesChanged } = relay;
	return { choose, inputVendors, models, session, sessionEnded, tool, appendTurn, turn, greet, watch, policyChanged, draftClosed, conversation, inquiries, inquiriesChanged, close };
}
