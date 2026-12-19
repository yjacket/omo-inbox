/* Wire mappings for GPT-Live's oai-events data channel and Gemini Live's
 * WebSocket JSON: vendor messages in, contract VENDOR events and client
 * messages out. Browser ES module with no imports; every function is pure.
 */

export const CHIEF_ANSWER_PREFIX = "[총괄의 답] ";
// What a paid vendor is asked to say as it is (the greeting, the failure line) starts with this request.
export const SAY_AS_IS = "지금 바로 아래 문장을 그대로 말하고 소유자의 말을 기다리세요.\n";
const WORK_OPEN = new Set(["response.created", "response.in_progress"]);
const WORK_DONE = new Set(["response.completed", "response.failed", "response.incomplete"]);
const PCM_RATE = 16000;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function parseArguments(value) {
	if (value && typeof value === "object") return value;
	if (typeof value !== "string" || value === "") return {};
	try {
		const parsed = JSON.parse(value);
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}

const amount = (value) => (Number.isFinite(value) && value >= 0 ? value : null);

/** GPT-Live's running use in a usage or close event, or null when it reports none. */
function usageOf(event) {
	const seconds = amount(event.usage?.seconds);
	const contextRatio = amount(event.context_window?.usage_ratio);
	if (seconds === null && contextRatio === null) return null;
	return { type: "usage", ...(seconds === null ? {} : { seconds }), ...(contextRatio === null ? {} : { contextRatio }) };
}

/** The input and output tokens of one finished delegated response, or null without a usage. */
function tokensOf(usage) {
	const input = amount(usage?.input_tokens);
	const output = amount(usage?.output_tokens);
	return input === null && output === null ? null : (input ?? 0) + (output ?? 0);
}

/** A nested Responses lifecycle event as a change of the delegated work: opened, or done with its tokens or failure. */
function workOf(inner, id) {
	if (WORK_OPEN.has(inner.type)) return id === null ? [] : [{ type: "work", id, open: true }];
	const response = inner.response && typeof inner.response === "object" ? inner.response : {};
	const done = { type: "work", id, open: false };
	if (inner.type === "response.completed") {
		const tokens = tokensOf(response.usage);
		if (tokens !== null) done.tokens = tokens;
	}
	if (inner.type === "response.failed") {
		const code = response.error?.code;
		done.failed = typeof code === "string" && code !== "" ? code : "failed";
	}
	return [done];
}

export function mapOpenAiEvent(event) {
	if (!event || typeof event !== "object") return [];
	if (event.type === "session.started") return [{ type: "ready" }];
	if (event.type === "session.usage.updated") return [usageOf(event)].filter(Boolean);
	if (event.type === "session.delegation.created") {
		const id = event.delegation?.id;
		return typeof id === "string" && id !== "" ? [{ type: "work", id, open: true }] : [];
	}
	if (event.type === "session.input_transcript.delta") {
		return [{ type: "user_text", text: String(event.delta ?? ""), final: false }];
	}
	if (event.type === "session.output_transcript.delta") {
		return [{ type: "assistant_text", text: String(event.delta ?? ""), final: false }];
	}
	if (event.type === "response.event") {
		const inner = event.event;
		if (!inner || typeof inner !== "object") return [];
		if (WORK_OPEN.has(inner.type) || WORK_DONE.has(inner.type)) {
			return workOf(inner, typeof event.delegation_id === "string" && event.delegation_id !== "" ? event.delegation_id : null);
		}
		if (inner.type !== "response.output_item.done") return [];
		const item = inner.item;
		if (!item || item.type !== "function_call") return [];
		return [{ type: "tool_call", id: item.call_id, name: item.name, args: parseArguments(item.arguments) }];
	}
	if (event.type === "session.closed") {
		const ended = typeof event.reason === "string" && event.reason !== "" ? { type: "state", state: "ended", reason: event.reason } : { type: "state", state: "ended" };
		return [usageOf(event), ended].filter(Boolean);
	}
	if (event.type === "error") {
		const error = event.error || {};
		return [{ type: "error", code: error.code || error.type || "error" }];
	}
	return [];
}

export function openAiToolResult(callId, result) {
	const output = typeof result === "string" ? result : JSON.stringify(result ?? null);
	return [
		{ type: "response.item.create", item: { type: "function_call_output", call_id: callId, output } },
		{ type: "response.create" },
	];
}

export function openAiTypedText(text) {
	return { type: "session.thinking.append", delegation_id: null, content: text };
}

export function openAiSay(text) {
	return { type: "session.instructions.append", delegation_id: null, content: SAY_AS_IS + text };
}

export function openAiAnnouncement(text) {
	return { type: "session.commentary.append", delegation_id: null, content: CHIEF_ANSWER_PREFIX + text };
}

export function mapGeminiMessage(message) {
	const events = [];
	if (!message || typeof message !== "object") return events;
	if (message.setupComplete) events.push({ type: "ready" });
	const content = message.serverContent;
	if (content && typeof content === "object") {
		if (content.inputTranscription && typeof content.inputTranscription.text === "string") {
			events.push({ type: "user_text", text: content.inputTranscription.text, final: false });
		}
		if (content.outputTranscription && typeof content.outputTranscription.text === "string") {
			events.push({ type: "assistant_text", text: content.outputTranscription.text, final: false });
		}
		if (content.interrupted === true) events.push({ type: "interrupted" });
		if (content.turnComplete === true) events.push({ type: "assistant_text", text: "", final: true });
		const parts = content.modelTurn && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
		for (const part of parts) {
			if (part && part.inlineData && typeof part.inlineData.data === "string") {
				events.push({ type: "audio", data: part.inlineData.data });
			}
		}
	}
	const calls = message.toolCall && Array.isArray(message.toolCall.functionCalls) ? message.toolCall.functionCalls : [];
	for (const call of calls) {
		const args = call && call.args && typeof call.args === "object" ? call.args : {};
		events.push({ type: "tool_call", id: call.id, name: call.name, args });
	}
	if (message.goAway) events.push({ type: "state", state: "reconnecting" });
	const update = message.sessionResumptionUpdate;
	if (update && update.resumable !== false && typeof update.newHandle === "string" && update.newHandle !== "") {
		events.push({ type: "resume_handle", handle: update.newHandle });
	}
	return events;
}

export function geminiToolResponse(id, name, result) {
	return { toolResponse: { functionResponses: [{ id, name, response: { result } }] } };
}

export function geminiText(text) {
	return { realtimeInput: { text } };
}

export function geminiAnnouncement(text) {
	const turns = [{ role: "user", parts: [{ text: CHIEF_ANSWER_PREFIX + text }] }];
	return { clientContent: { turns, turnComplete: true } };
}

export function geminiSay(text) {
	return { clientContent: { turns: [{ role: "user", parts: [{ text: SAY_AS_IS + text }] }], turnComplete: true } };
}

export function geminiInterrupt() {
	return { clientContent: { turnComplete: false } };
}

export function geminiAudio(base64) {
	return { realtimeInput: { audio: { data: base64, mimeType: "audio/pcm;rate=16000" } } };
}

export function floatTo16kPcm(float32, inRate) {
	const input = float32 || [];
	const rate = Number(inRate) > 0 ? Number(inRate) : PCM_RATE;
	const step = rate / PCM_RATE;
	const length = Math.floor(input.length / step);
	const out = new Int16Array(length);
	for (let i = 0; i < length; i += 1) {
		const at = i * step;
		const left = Math.floor(at);
		const right = Math.min(left + 1, input.length - 1);
		const mix = at - left;
		let value = Number(input[left]);
		if (left !== right) value = value * (1 - mix) + Number(input[right]) * mix;
		if (!Number.isFinite(value)) value = 0;
		if (value > 1) value = 1;
		if (value < -1) value = -1;
		out[i] = Math.round(value * 32767);
	}
	return out;
}

export function bytesToBase64(bytes) {
	const data = bytes || [];
	let out = "";
	for (let i = 0; i < data.length; i += 3) {
		const a = data[i] & 0xff;
		const b = i + 1 < data.length ? data[i + 1] & 0xff : 0;
		const c = i + 2 < data.length ? data[i + 2] & 0xff : 0;
		out += BASE64[a >> 2];
		out += BASE64[((a & 3) << 4) | (b >> 4)];
		out += i + 1 < data.length ? BASE64[((b & 15) << 2) | (c >> 6)] : "=";
		out += i + 2 < data.length ? BASE64[c & 63] : "=";
	}
	return out;
}
