import test from "node:test";
import assert from "node:assert/strict";
import {
	openAiAnnouncement,
	geminiAnnouncement,
	mapOpenAiEvent,
	openAiToolResult,
	openAiTypedText,
	mapGeminiMessage,
	geminiToolResponse,
	geminiText,
	geminiInterrupt,
	geminiAudio,
	floatTo16kPcm,
	bytesToBase64,
} from "../web/live-proto.js";

test("GPT-Live input transcript delta is a non-final user text", () => {
	const event = mapOpenAiEvent({ type: "session.input_transcript.delta", delta: "What is", start_ms: 1000, end_ms: 1200 });
	assert.deepEqual(event, [{ type: "user_text", text: "What is", final: false }]);
});

test("GPT-Live output transcript delta is a non-final assistant text", () => {
	const event = mapOpenAiEvent({ type: "session.output_transcript.delta", delta: "It is" });
	assert.deepEqual(event, [{ type: "assistant_text", text: "It is", final: false }]);
});

test("a response.event function_call yields a tool_call with parsed arguments", () => {
	const event = mapOpenAiEvent({
		type: "response.event",
		delegation_id: "item_9tA2cB6n2V8c4X1z7Q5r9",
		event: {
			type: "response.output_item.done",
			item: {
				type: "function_call",
				name: "get_brief",
				call_id: "call_123",
				arguments: JSON.stringify({ org: "vlay", limit: 3 }),
			},
		},
	});
	assert.deepEqual(event, [{ type: "tool_call", id: "call_123", name: "get_brief", args: { org: "vlay", limit: 3 } }]);
});

test("a response.item.done that is not a function call maps to nothing", () => {
	const event = mapOpenAiEvent({
		type: "response.event",
		event: { type: "response.output_item.done", item: { type: "message", id: "msg_1" } },
	});
	assert.deepEqual(event, []);
});

test("session.closed maps to an ended state with no reason so the core reconnects", () => {
	assert.deepEqual(mapOpenAiEvent({ type: "session.closed", usage: { minutes: 4 } }), [
		{ type: "state", state: "ended" },
	]);
});

test("a GPT-Live error event carries its code", () => {
	const event = mapOpenAiEvent({
		type: "error",
		error: { type: "invalid_request_error", code: "immutable_field_update", message: "no" },
	});
	assert.deepEqual(event, [{ type: "error", code: "immutable_field_update" }]);
});

test("unmapped GPT-Live events map to an empty array", () => {
	assert.deepEqual(mapOpenAiEvent({ type: "session.started", session: { id: "live_123" } }), []);
	assert.deepEqual(mapOpenAiEvent(null), []);
});

test("openAiToolResult returns exactly two messages in order", () => {
	const messages = openAiToolResult("call_123", { status: "confirmed", order_id: "order_123" });
	assert.equal(messages.length, 2);
	assert.deepEqual(messages[0], {
		type: "response.item.create",
		item: {
			type: "function_call_output",
			call_id: "call_123",
			output: JSON.stringify({ status: "confirmed", order_id: "order_123" }),
		},
	});
	assert.deepEqual(messages[1], { type: "response.create" });
});

test("openAiTypedText appends thinking with no delegation", () => {
	assert.deepEqual(openAiTypedText("I'm not feeling great."), {
		type: "session.thinking.append",
		delegation_id: null,
		content: "I'm not feeling great.",
	});
});

test("GPT-Live announces the chief answer as undelegated commentary", () => {
	assert.deepEqual(openAiAnnouncement("첫 \"답\"\n다음"), {
		type: "session.commentary.append",
		delegation_id: null,
		content: "[총괄의 답] 첫 \"답\"\n다음",
	});
});

test("Gemini announces the chief answer as one complete user turn", () => {
	assert.deepEqual(geminiAnnouncement("첫 \"답\"\n다음"), {
		clientContent: {
			turns: [{ role: "user", parts: [{ text: "[총괄의 답] 첫 \"답\"\n다음" }] }],
			turnComplete: true,
		},
	});
});

test("Gemini input transcription maps to a non-final user text", () => {
	assert.deepEqual(mapGeminiMessage({ serverContent: { inputTranscription: { text: "hello" } } }), [
		{ type: "user_text", text: "hello", final: false },
	]);
});

test("Gemini output transcription maps to a non-final assistant text", () => {
	assert.deepEqual(mapGeminiMessage({ serverContent: { outputTranscription: { text: "hi there" } } }), [
		{ type: "assistant_text", text: "hi there", final: false },
	]);
});

test("Gemini interrupted maps to interrupted", () => {
	assert.deepEqual(mapGeminiMessage({ serverContent: { interrupted: true } }), [{ type: "interrupted" }]);
});

test("Gemini turnComplete maps to an empty final assistant text", () => {
	assert.deepEqual(mapGeminiMessage({ serverContent: { turnComplete: true } }), [
		{ type: "assistant_text", text: "", final: true },
	]);
});

test("Gemini inline audio parts map to audio events", () => {
	const message = {
		serverContent: {
			modelTurn: {
				parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }],
			},
		},
	};
	assert.deepEqual(mapGeminiMessage(message), [{ type: "audio", data: "AAAA" }]);
});

test("a Gemini toolCall with two functionCalls yields two tool_calls", () => {
	const message = {
		toolCall: {
			functionCalls: [
				{ id: "call_a", name: "org_status", args: { org: "vlay" } },
				{ id: "call_b", name: "next_item", args: {} },
			],
		},
	};
	assert.deepEqual(mapGeminiMessage(message), [
		{ type: "tool_call", id: "call_a", name: "org_status", args: { org: "vlay" } },
		{ type: "tool_call", id: "call_b", name: "next_item", args: {} },
	]);
});

test("Gemini goAway maps to reconnecting", () => {
	assert.deepEqual(mapGeminiMessage({ goAway: { timeLeft: "5s" } }), [{ type: "state", state: "reconnecting" }]);
});

test("Gemini session resumption yields a resume handle", () => {
	assert.deepEqual(mapGeminiMessage({ sessionResumptionUpdate: { resumable: true, newHandle: "handle-1" } }), [
		{ type: "resume_handle", handle: "handle-1" },
	]);
	assert.deepEqual(mapGeminiMessage({ sessionResumptionUpdate: { resumable: false, newHandle: "" } }), []);
	assert.deepEqual(mapGeminiMessage({ sessionResumptionUpdate: { resumable: false, newHandle: "stale" } }), []);
});

test("Gemini tool response wraps the result as the docs show", () => {
	assert.deepEqual(geminiToolResponse("call_a", "org_status", { ok: true }), {
		toolResponse: { functionResponses: [{ id: "call_a", name: "org_status", response: { result: { ok: true } } }] },
	});
});

test("Gemini typed text goes to realtimeInput", () => {
	assert.deepEqual(geminiText("hello"), { realtimeInput: { text: "hello" } });
});

test("Gemini microphone audio is 16 kHz PCM", () => {
	assert.deepEqual(geminiAudio("AAAA"), {
		realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } },
	});
});

test("floatTo16kPcm of 48000 samples at 48 kHz returns 16000 samples", () => {
	const input = new Float32Array(48000);
	for (let i = 0; i < input.length; i += 1) input[i] = i / 48000;
	const pcm = floatTo16kPcm(input, 48000);
	assert.equal(pcm.length, 16000);
	assert.ok(pcm instanceof Int16Array);
	assert.equal(pcm[0], 0);
	assert.equal(pcm[1], 2);
});

test("floatTo16kPcm keeps 16 kHz samples and clamps out-of-range values", () => {
	const pcm = floatTo16kPcm(new Float32Array([0.5, -1, 2, -2]), 16000);
	assert.deepEqual(Array.from(pcm), [16384, -32767, 32767, -32767]);
});

test("geminiInterrupt is a client content message that starts no generation", () => {
	assert.deepEqual(geminiInterrupt(), { clientContent: { turnComplete: false } });
});

test("bytesToBase64 encodes bytes without padding mistakes", () => {
	assert.equal(bytesToBase64(new Uint8Array([0, 1, 2])), "AAEC");
	assert.equal(bytesToBase64(new Uint8Array([77, 97, 110])), "TWFu");
	assert.equal(bytesToBase64(new Uint8Array([77, 97])), "TWE=");
	assert.equal(bytesToBase64(new Uint8Array([])), "");
});
