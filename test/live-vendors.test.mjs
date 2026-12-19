import test from "node:test";
import assert from "node:assert/strict";
import { cardDictation, createVendor } from "../web/live-vendors.js";
import * as proto from "../web/live-proto.js";
import { initialState, reduce } from "../web/live-core.js";

const LIMITS = { idleEndMin: 5, maxSessionMin: 30, rate: 1 };

function turn() {
	return new Promise((resolve) => setImmediate(resolve));
}

function fakeClock() {
	let now = 0;
	let nextId = 1;
	const timers = new Map();
	return {
		now: () => now,
		setTimer(fn, ms) {
			const id = nextId;
			nextId += 1;
			timers.set(id, { fn, at: now + ms });
			return id;
		},
		clearTimer(id) {
			timers.delete(id);
		},
		advance(ms) {
			const until = now + ms;
			for (;;) {
				let due = null;
				for (const [id, timer] of timers) {
					if (timer.at <= until && (!due || timer.at < due.timer.at)) due = { id, timer };
				}
				if (!due) break;
				timers.delete(due.id);
				now = due.timer.at;
				due.timer.fn();
			}
			now = until;
		},
	};
}

function fakeFetch(answers) {
	const calls = [];
	async function fetch(url, init) {
		calls.push({ url, body: JSON.parse(init.body) });
		const answer = answers[url] || { status: 404, body: { ok: false, code: "not_found" } };
		const { status, body } = typeof answer === "function" ? answer() : answer;
		return { ok: status < 400, status, json: async () => body };
	}
	return { fetch, calls };
}

function makeStream() {
	const tracks = [{ enabled: true, stopped: false, stop() { this.stopped = true; } }];
	return { tracks, getTracks: () => tracks, getAudioTracks: () => tracks };
}

function deps(overrides = {}) {
	const clock = fakeClock();
	const touched = [];
	const base = {
		clock,
		touched,
		now: clock.now,
		setTimer: clock.setTimer,
		clearTimer: clock.clearTimer,
		fetch: async () => {
			touched.push("fetch");
			throw new Error("unexpected fetch");
		},
		getUserMedia: async () => {
			touched.push("getUserMedia");
			throw new Error("unexpected getUserMedia");
		},
		RTCPeerConnection: class {
			constructor() {
				touched.push("RTCPeerConnection");
			}
		},
		WebSocket: class {
			constructor() {
				touched.push("WebSocket");
			}
		},
		SpeechRecognition: class {
			constructor() {
				touched.push("SpeechRecognition");
			}
		},
		AudioContext: class {
			constructor() {
				touched.push("AudioContext");
			}
		},
		speechSynthesis: null,
		script: [],
	};
	return { ...base, ...overrides };
}

function collect(vendor) {
	const events = [];
	vendor.on((event) => events.push(event));
	return events;
}

class FakePeer {
	static last = null;
	static holdIce = false;

	constructor() {
		FakePeer.last = this;
		this.channels = [];
		this.tracks = [];
		this.listeners = new Map();
		this.iceGatheringState = "new";
		this.closed = false;
	}

	addTrack(track) {
		this.tracks.push(track);
	}

	createDataChannel(label) {
		const channel = {
			label,
			readyState: "connecting",
			sent: [],
			send(data) {
				this.sent.push(JSON.parse(data));
			},
			open() {
				this.readyState = "open";
				this.onopen();
			},
			receive(message) {
				this.onmessage({ data: JSON.stringify(message) });
			},
		};
		this.channels.push(channel);
		return channel;
	}

	async createOffer() {
		return { type: "offer", sdp: "offer-sdp" };
	}

	async setLocalDescription(description) {
		this.localDescription = description;
		this.iceGatheringState = "gathering";
	}

	addEventListener(type, fn) {
		this.listeners.set(type, fn);
		if (!FakePeer.holdIce) Promise.resolve().then(() => this.finishIce());
	}

	finishIce() {
		this.iceGatheringState = "complete";
		this.listeners.get("icegatheringstatechange")();
	}

	removeEventListener(type) {
		this.listeners.delete(type);
	}

	async setRemoteDescription(description) {
		this.remoteDescription = description;
	}

	close() {
		this.closed = true;
	}
}

class FakeAudio {
	static last = null;

	constructor() {
		FakeAudio.last = this;
		this.muted = false;
	}
}

function openAiDeps(net) {
	return deps({ fetch: net.fetch, getUserMedia: async () => makeStream(), RTCPeerConnection: FakePeer, Audio: FakeAudio });
}

async function startOpenAi({ open = true } = {}) {
	const net = fakeFetch({ "/api/live/session": { status: 200, body: { vendor: "openai-live", sdp: "answer-sdp", limits: LIMITS } } });
	const microphone = [];
	const d = deps({
		fetch: net.fetch,
		getUserMedia: async (constraints) => {
			microphone.push(constraints);
			return makeStream();
		},
		RTCPeerConnection: FakePeer,
		Audio: FakeAudio,
	});
	const vendor = createVendor("openai-live", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c1", instructions: "", tools: [], voice: null, limits: LIMITS });
	const peer = FakePeer.last;
	const channel = peer.channels[0];
	if (open) channel.open();
	return { vendor, events, peer, channel, net, microphone, clock: d.clock };
}

test("openai-live start opens oai-events, posts the offer with convId and kind, and applies the answer", async () => {
	const { peer, net, microphone } = await startOpenAi();
	assert.deepEqual(peer.channels.map((channel) => channel.label), ["oai-events"]);
	assert.equal(microphone[0].audio.echoCancellation, true);
	assert.equal(microphone[0].audio.noiseSuppression, true);
	assert.equal(microphone[0].audio.autoGainControl, true);
	assert.equal(net.calls.length, 1);
	assert.equal(net.calls[0].url, "/api/live/session");
	assert.deepEqual(net.calls[0].body, { convId: "c1", vendor: "openai-live", sdp: "offer-sdp" });
	assert.deepEqual(peer.remoteDescription, { type: "answer", sdp: "answer-sdp" });
});

test("openai-live maps a function_call to tool_call and toolResult sends two messages", async () => {
	const { vendor, events, channel } = await startOpenAi();
	channel.receive({
		type: "response.event",
		event: { type: "response.output_item.done", item: { type: "function_call", call_id: "call-1", name: "get_brief", arguments: "{}" } },
	});
	assert.deepEqual(events.filter((event) => event.type === "tool_call"), [{ type: "tool_call", id: "call-1", name: "get_brief", args: {} }]);
	vendor.toolResult("call-1", { ok: true, speech: "x" });
	assert.deepEqual(channel.sent.map((message) => message.type), ["response.item.create", "response.create"]);
	assert.equal(channel.sent[0].item.call_id, "call-1");
});

test("openai-live sendText resolves true on an open channel and false before it opens", async () => {
	const { vendor, channel } = await startOpenAi();
	assert.equal(await vendor.sendText("hello", "t1"), true);
	assert.equal(channel.sent.at(-1).type, "session.thinking.append");
	channel.readyState = "closing";
	assert.equal(await vendor.sendText("hello", "t2"), false);
});

test("openai-live announces once only on an open channel in a running talk", async () => {
	const { vendor, channel } = await startOpenAi({ open: false });
	assert.equal(vendor.announce("early"), false);
	assert.deepEqual(channel.sent, []);
	channel.open();
	assert.equal(vendor.announce("x"), true);
	assert.deepEqual(channel.sent, [proto.openAiAnnouncement("x")]);
	channel.receive({ type: "session.closed" });
	assert.equal(vendor.announce("late"), false);
	assert.deepEqual(channel.sent, [proto.openAiAnnouncement("x")]);
});

test("openai-live ends itself with reason idle after idleEndMin without owner speech", async () => {
	const { events, channel, peer, clock } = await startOpenAi();
	clock.advance(4 * 60000);
	channel.receive({ type: "session.input_transcript.delta", delta: "hi" });
	clock.advance(4 * 60000);
	assert.equal(events.some((event) => event.state === "ended"), false);
	clock.advance(60000);
	assert.deepEqual(events.filter((event) => event.state === "ended"), [{ type: "state", state: "ended", reason: "idle" }]);
	assert.equal(channel.sent.at(-1).type, "session.close");
	assert.equal(peer.closed, false);
	clock.advance(3000);
	assert.equal(peer.closed, true);
});

test("openai-live ends itself with reason limit after maxSessionMin", async () => {
	const { events, channel, clock } = await startOpenAi();
	for (let minute = 0; minute < 30; minute += 4) {
		clock.advance(4 * 60000);
		channel.receive({ type: "session.input_transcript.delta", delta: "." });
	}
	assert.deepEqual(events.filter((event) => event.state === "ended"), [{ type: "state", state: "ended", reason: "limit" }]);
});

function assistantTexts(events) {
	return events.filter((event) => event.type === "assistant_text" && event.text).map((event) => event.text);
}

test("openai-live interrupt drops the rest of the reply and lets the next reply through", async () => {
	const { vendor, events, channel } = await startOpenAi();
	const audio = FakeAudio.last;
	channel.receive({ type: "session.output_transcript.delta", delta: "Hel", start_ms: 1000, end_ms: 1200 });
	vendor.interrupt();
	assert.equal(audio.muted, true);
	channel.receive({ type: "session.output_transcript.delta", delta: "lo", start_ms: 1200, end_ms: 1400 });
	channel.receive({ type: "session.input_transcript.delta", delta: "wait", start_ms: 1300, end_ms: 2000 });
	channel.receive({ type: "session.output_transcript.delta", delta: " there", start_ms: 1400, end_ms: 1600 });
	assert.deepEqual(assistantTexts(events), ["Hel"]);
	assert.equal(audio.muted, true);
	channel.receive({ type: "session.output_transcript.delta", delta: "Next", start_ms: 2500, end_ms: 2700 });
	assert.deepEqual(assistantTexts(events), ["Hel", "Next"]);
	assert.equal(audio.muted, false);
});

function finals(events) {
	return events.filter((event) => event.type === "assistant_text" && event.final).length;
}

function outputDelta(delta, startMs, endMs) {
	return { type: "session.output_transcript.delta", delta, start_ms: startMs, end_ms: endMs };
}

function inputDelta(delta, startMs, endMs) {
	return { type: "session.input_transcript.delta", delta, start_ms: startMs, end_ms: endMs };
}

/** The page's loop (web/live.js): vendor events go through the reducer one at a time, and a speak_stop interrupts the vendor. */
function wire(vendor) {
	const page = { state: reduce(initialState("c1"), { type: "start" }).state, stops: 0 };
	const queue = [];
	let draining = false;
	vendor.on((event) => {
		queue.push(event);
		if (draining) return;
		draining = true;
		while (queue.length) {
			const next = reduce(page.state, { type: "vendor", event: queue.shift() });
			page.state = next.state;
			for (const effect of next.effects) {
				if (effect.type !== "speak_stop") continue;
				page.stops += 1;
				vendor.interrupt();
			}
		}
		draining = false;
	});
	return page;
}

const turnsOf = (page, role) => page.state.turns.filter((entry) => entry.role === role);

test("openai-live keeps the microphone enabled and owner speech interrupts playback", async () => {
	const { vendor, events, channel, peer } = await startOpenAi();
	assert.deepEqual(vendor.capabilities, { fullDuplex: true, bargeIn: true });
	channel.receive(outputDelta("Hello", 0, 4000));
	assert.equal(vendor.playing(), true);
	assert.equal(peer.tracks[0].enabled, true);
	channel.receive({ type: "session.input_transcript.delta", delta: "wait", start_ms: 500, end_ms: 800 });
	let state = reduce(initialState("c1"), { type: "start" }).state;
	for (const event of events) {
		const next = reduce(state, { type: "vendor", event });
		state = next.state;
		if (next.effects.some((effect) => effect.type === "speak_stop")) vendor.interrupt();
	}
	assert.equal(FakeAudio.last.muted, true);
	assert.equal(vendor.playing(), false);
	assert.equal(peer.tracks[0].enabled, true);
});

test("openai-live ends a reply once its audio has played and the deltas stopped, with one final and then listening", async () => {
	const { events, channel, clock } = await startOpenAi();
	channel.receive(outputDelta("Hello", 0, 4000));
	clock.advance(3999);
	assert.equal(finals(events), 0);
	clock.advance(1);
	assert.deepEqual(events.slice(-2), [{ type: "assistant_text", text: "", final: true }, { type: "state", state: "listening" }]);
	channel.receive(outputDelta("Again", 4000, 4200));
	clock.advance(1499);
	assert.equal(finals(events), 1);
	clock.advance(1);
	assert.equal(finals(events), 2);
	let state = reduce(initialState("c1"), { type: "start" }).state;
	for (const event of events) state = reduce(state, { type: "vendor", event }).state;
	assert.deepEqual(state.turns.map((turn) => [turn.role, turn.text, turn.final]), [["assistant", "Hello", true], ["assistant", "Again", true]]);
	assert.equal(state.phase, "listening");
});

test("openai-live sendText after an interrupt opens the gate for the next reply", async () => {
	const { vendor, events, channel } = await startOpenAi();
	channel.receive(outputDelta("Old", 0, 200));
	vendor.interrupt();
	assert.equal(FakeAudio.last.muted, true);
	assert.equal(await vendor.sendText("typed", "t9"), true);
	channel.receive(outputDelta("New", 300, 500));
	assert.deepEqual(assistantTexts(events), ["Old", "New"]);
	assert.equal(FakeAudio.last.muted, false);
});

test("openai-live an interrupted reply ends without a final and the gate opens for the next reply", async () => {
	const { vendor, events, channel, clock } = await startOpenAi();
	channel.receive(outputDelta("Old", 0, 200));
	vendor.interrupt();
	channel.receive(outputDelta(" tail", 200, 400));
	clock.advance(1500);
	assert.equal(finals(events), 0);
	assert.equal(FakeAudio.last.muted, false);
	channel.receive(outputDelta("New", 3000, 3200));
	assert.deepEqual(assistantTexts(events), ["Old", "New"]);
});

test("openai-live emits owner speech before the listening state", async () => {
	const { events, channel } = await startOpenAi();
	channel.receive(outputDelta("Talking", 0, 200));
	channel.receive({ type: "session.input_transcript.delta", delta: "wait", start_ms: 100, end_ms: 300 });
	const at = events.findIndex((event) => event.type === "user_text");
	assert.deepEqual(events[at + 1], { type: "state", state: "listening" });
});

test("openai-live: pieces of a question that arrive after its answer started never cut it, in any order; words begun during the answer do", async () => {
	let seed = 1;
	const pick = (n) => {
		seed = (seed * 48271) % 2147483647;
		return seed % n;
	};
	for (let run = 0; run < 200; run += 1) {
		const barge = run % 2 === 1;
		const { vendor, channel, clock } = await startOpenAi();
		const page = wire(vendor);
		const question = Array.from({ length: 1 + pick(4) }, (_, i) => inputDelta(`q${i} `, i * 400, i * 400 + 300));
		const answer = Array.from({ length: 2 + pick(4) }, (_, i) => outputDelta(`a${i} `, 2000 + i * 300, 2300 + i * 300));
		const early = 1 + pick(question.length);
		const rest = answer.slice(1);
		let at = 0;
		for (const piece of question.slice(early)) {
			at += pick(rest.length - at + 1);
			rest.splice(at, 0, piece);
			at += 1;
		}
		// The owner talks over the answer until after its last words, so the server stops it there.
		if (barge) rest.splice(pick(rest.length + 1), 0, inputDelta("잠깐 ", 2100, 5000));
		const sequence = [...question.slice(0, early), answer[0], ...rest];
		for (const message of sequence) channel.receive(message);
		const label = `run ${run}: ${sequence.map((message) => message.delta.trim()).join(" ")}`;
		const heard = [answer[0], ...rest.slice(0, rest.findIndex((message) => message.delta === "잠깐 "))].filter((message) => message.type === "session.output_transcript.delta");
		if (barge) {
			assert.equal(page.stops, 1, label);
			assert.equal(FakeAudio.last.muted, true, label);
			assert.deepEqual(turnsOf(page, "assistant").map((entry) => [entry.text, entry.interrupted]), [[heard.map((message) => message.delta).join(""), true]], label);
			continue;
		}
		clock.advance(10000);
		assert.equal(page.stops, 0, label);
		assert.equal(FakeAudio.last.muted, false, label);
		assert.deepEqual(turnsOf(page, "assistant").map((entry) => [entry.text, entry.final, entry.interrupted]), [[answer.map((message) => message.delta).join(""), true, false]], label);
		assert.equal(turnsOf(page, "owner").map((entry) => entry.text).join(""), question.map((message) => message.delta).join(""), label);
	}
});

test("openai-live stop during ICE gathering creates no session", async () => {
	const net = fakeFetch({ "/api/live/session": { status: 200, body: { vendor: "openai-live", sdp: "answer-sdp", limits: LIMITS } } });
	FakePeer.holdIce = true;
	try {
		const vendor = createVendor("openai-live", openAiDeps(net));
		const starting = vendor.start({ convId: "c7", limits: LIMITS });
		await turn();
		assert.equal(FakePeer.last.iceGatheringState, "gathering");
		await vendor.stop();
		FakePeer.last.finishIce();
		await starting;
		assert.equal(net.calls.length, 0);
	} finally {
		FakePeer.holdIce = false;
	}
});

test("openai-live stop sends session.close, stops the microphone and sound at once and closes the peer at session.closed with its final use", async () => {
	const { vendor, events, channel, peer } = await startOpenAi();
	await vendor.stop();
	assert.equal(channel.sent.at(-1).type, "session.close");
	assert.equal(peer.tracks[0].stopped, true);
	assert.equal(FakeAudio.last.muted, true);
	assert.equal(peer.closed, false);
	assert.deepEqual(events.at(-1), { type: "state", state: "ended", reason: "user" });
	channel.receive({ type: "session.input_transcript.delta", delta: "late" });
	channel.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 75 } });
	assert.equal(peer.closed, true);
	assert.deepEqual(events.at(-1), { type: "usage", seconds: 75, contextRatio: null, tokens: null });
	assert.equal(events.filter((event) => event.state === "ended").length, 1);
	assert.equal(events.some((event) => event.type === "user_text"), false);
});

test("openai-live adds the tokens of delegated work that ends while it closes", async () => {
	const { vendor, events, channel } = await startOpenAi();
	channel.receive({ type: "session.started" });
	channel.receive({ type: "response.event", delegation_id: "a", event: { type: "response.completed", response: { usage: { input_tokens: 12, output_tokens: 2 } } } });
	channel.receive({ type: "session.delegation.created", delegation: { id: "b" } });
	await vendor.stop();
	channel.receive({ type: "response.event", delegation_id: "b", event: { type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 3 } } } });
	channel.receive({ type: "session.closed", reason: "close_requested", usage: { seconds: 80 } });
	assert.deepEqual(events.at(-1), { type: "usage", seconds: 80, contextRatio: null, tokens: 117 });
	assert.equal(events.filter((event) => event.type === "working").length, 1);
});

test("openai-live closes the peer at once when the channel can't take session.close", async () => {
	const { vendor, events, channel, peer, clock } = await startOpenAi();
	channel.send = () => {
		throw Object.assign(new Error("send queue is full"), { name: "OperationError" });
	};
	await vendor.stop();
	assert.equal(peer.closed, true);
	assert.deepEqual(events.at(-1), { type: "state", state: "ended", reason: "user" });
	clock.advance(3000);
	assert.equal(peer.closed, true);
});

test("openai-live closes the peer 3 seconds after session.close when session.closed never comes", async () => {
	const { vendor, peer, clock } = await startOpenAi();
	await vendor.stop();
	clock.advance(2999);
	assert.equal(peer.closed, false);
	clock.advance(1);
	assert.equal(peer.closed, true);
});

test("openai-live listens only from session.started, or from a transcript that comes before it", async () => {
	const first = await startOpenAi();
	assert.equal(first.events.some((event) => event.state === "listening"), false);
	first.channel.receive({ type: "session.started", session: { id: "live_1" } });
	assert.deepEqual(first.events.map((event) => event.state), ["connecting", "listening"]);
	const second = await startOpenAi();
	second.channel.receive({ type: "session.input_transcript.delta", delta: "여보세요", start_ms: 0, end_ms: 400 });
	assert.deepEqual(second.events.map((event) => event.type === "state" ? event.state : event.type), ["connecting", "listening", "user_text"]);
});

test("openai-live says a line through its instructions, never in card dictation or after it ended", async () => {
	const { vendor, channel } = await startOpenAi();
	vendor.say("단비입니다.");
	assert.deepEqual(channel.sent, [proto.openAiSay("단비입니다.")]);
	await vendor.stop();
	vendor.say("다시");
	assert.equal(channel.sent.at(-1).type, "session.close");
	const card = createVendor("openai-live", openAiDeps(fakeFetch({ "/api/live/session": { status: 200, body: { vendor: "openai-live", sdp: "answer-sdp", limits: LIMITS } } })));
	await card.start({ convId: "card-test", dictation: true });
	const cardChannel = FakePeer.last.channels[0];
	cardChannel.open();
	card.say("단비입니다.");
	assert.deepEqual(cardChannel.sent, []);
});

test("openai-live is working until every delegation it opened ends and sums the delegated tokens into its use", async () => {
	const { events, channel } = await startOpenAi();
	channel.receive({ type: "session.started" });
	channel.receive({ type: "session.delegation.created", delegation: { id: "d1", type: "delegation", target: "responses" } });
	channel.receive({ type: "response.event", delegation_id: "d2", event: { type: "response.created" } });
	channel.receive({ type: "response.event", delegation_id: "d1", event: { type: "response.completed", response: { usage: { input_tokens: 1000, output_tokens: 200 } } } });
	assert.deepEqual(events.filter((event) => event.type === "working"), [{ type: "working", busy: true }]);
	channel.receive({ type: "session.usage.updated", usage: { seconds: 61 }, context_window: { usage_ratio: 0.1 } });
	channel.receive({ type: "response.event", delegation_id: "d2", event: { type: "response.completed", response: { usage: { input_tokens: 50, output_tokens: 5 } } } });
	assert.deepEqual(events.filter((event) => event.type === "working"), [{ type: "working", busy: true }, { type: "working", busy: false }]);
	assert.deepEqual(events.filter((event) => event.type === "usage"), [
		{ type: "usage", seconds: null, contextRatio: null, tokens: 1200 },
		{ type: "usage", seconds: 61, contextRatio: 0.1, tokens: 1200 },
		{ type: "usage", seconds: 61, contextRatio: 0.1, tokens: 1255 },
	]);
});

test("openai-live turns a failed delegated response into an error and asks GPT-Live to say the failure line", async () => {
	const { events, channel } = await startOpenAi();
	channel.receive({ type: "session.started" });
	channel.receive({ type: "session.delegation.created", delegation: { id: "d1" } });
	channel.receive({ type: "response.event", delegation_id: "d1", event: { type: "response.failed", response: { error: { code: "server_error" } } } });
	assert.deepEqual(events.filter((event) => event.type === "error"), [{ type: "error", code: "server_error" }]);
	assert.deepEqual(channel.sent, [proto.openAiSay("처리하지 못했습니다.")]);
	assert.deepEqual(events.filter((event) => event.type === "working").at(-1), { type: "working", busy: false });
});

test("openai-live ends with the reason GPT-Live closed the session for, after its final use", async () => {
	const { events, channel, peer } = await startOpenAi();
	channel.receive({ type: "session.closed", reason: "expired", usage: { seconds: 30 } });
	assert.deepEqual(events.slice(-2), [{ type: "usage", seconds: 30, contextRatio: null, tokens: null }, { type: "state", state: "ended", reason: "expired" }]);
	assert.equal(peer.closed, true);
	assert.equal(channel.sent.some((message) => message.type === "session.close"), false);
});

class FakeSocket {
	static all = [];

	constructor(url) {
		this.url = url;
		this.sent = [];
		this.readyState = 0;
		FakeSocket.all.push(this);
	}

	send(data) {
		this.sent.push(JSON.parse(data));
	}

	open() {
		this.readyState = 1;
		this.onopen();
	}

	receive(message) {
		this.onmessage({ data: JSON.stringify(message) });
	}

	close() {
		this.readyState = 3;
		if (this.onclose) this.onclose({});
	}
}

class FakeAudioContext {
	static last = null;

	constructor() {
		FakeAudioContext.last = this;
		this.sampleRate = 48000;
		this.currentTime = 0;
		this.destination = {};
		this.sources = [];
		this.modules = [];
		this.audioWorklet = { addModule: async (url) => this.modules.push(url) };
	}

	createMediaStreamSource() {
		return { connect() {} };
	}

	createBuffer(channels, length, rate) {
		const data = new Float32Array(length);
		return { duration: length / rate, getChannelData: () => data };
	}

	createBufferSource() {
		const source = { stopped: false, connect() {}, start() {}, stop() { this.stopped = true; } };
		this.sources.push(source);
		return source;
	}

	close() {}
}

class FakeWorkletNode {
	constructor(context, name) {
		context.node = this;
		this.name = name;
		this.port = {};
	}

	disconnect() {}
}

async function startGemini({ open = true } = {}) {
	FakeSocket.all = [];
	let microphone;
	let n = 0;
	const net = fakeFetch({
		"/api/live/session": () => {
			n += 1;
			return { status: 200, body: { vendor: "gemini-live", token: `tok${n}`, wsUrl: "wss://example.invalid/live", setup: { setup: { model: "models/m", sessionResumption: {} } }, limits: LIMITS } };
		},
	});
	const d = deps({
		fetch: net.fetch,
		getUserMedia: async (constraints) => {
			microphone = constraints.audio;
			return makeStream();
		},
		AudioContext: FakeAudioContext,
		AudioWorkletNode: FakeWorkletNode,
		WebSocket: FakeSocket,
	});
	const vendor = createVendor("gemini-live", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c2", instructions: "", tools: [], voice: null, limits: LIMITS });
	if (open) FakeSocket.all[0].open();
	return { vendor, events, net, clock: d.clock, microphone };
}

test("gemini-live posts convId and kind, opens the socket with the token and sends setup first", async () => {
	const { net, microphone } = await startGemini();
	assert.deepEqual(microphone, { echoCancellation: true, noiseSuppression: true, autoGainControl: true });
	assert.deepEqual(net.calls[0].body, { convId: "c2", vendor: "gemini-live" });
	const socket = FakeSocket.all[0];
	assert.match(socket.url, /^wss:\/\/example\.invalid\/live\?access_token=tok1$/);
	assert.deepEqual(Object.keys(socket.sent[0]), ["setup"]);
});

test("gemini-live listens only from setupComplete and says a line as a user turn", async () => {
	const { vendor, events } = await startGemini();
	const socket = FakeSocket.all[0];
	assert.equal(events.some((event) => event.state === "listening"), false);
	socket.receive({ setupComplete: {} });
	assert.deepEqual(events.map((event) => event.state), ["connecting", "listening"]);
	vendor.say("단비입니다.");
	assert.deepEqual(socket.sent.slice(1), [proto.geminiSay("단비입니다.")]);
	await vendor.stop();
	vendor.say("다시");
	assert.deepEqual(socket.sent.slice(1), [proto.geminiSay("단비입니다.")]);
});

test("gemini-live announces once only on an open socket in a running talk", async () => {
	const { vendor } = await startGemini({ open: false });
	const socket = FakeSocket.all[0];
	assert.equal(vendor.announce("early"), false);
	assert.deepEqual(socket.sent, []);
	socket.open();
	assert.equal(vendor.announce("x"), true);
	assert.deepEqual(socket.sent.slice(1), [proto.geminiAnnouncement("x")]);
	await vendor.stop();
	assert.equal(vendor.announce("late"), false);
	assert.deepEqual(socket.sent.slice(1), [proto.geminiAnnouncement("x")]);
});

test("gemini-live reconnects with the stored handle after goAway", async () => {
	const { events } = await startGemini();
	const first = FakeSocket.all[0];
	first.receive({ sessionResumptionUpdate: { newHandle: "h-1", resumable: true } });
	first.receive({ goAway: { timeLeft: "5s" } });
	await turn();
	assert.equal(FakeSocket.all.length, 2);
	const second = FakeSocket.all[1];
	second.open();
	assert.equal(second.sent[0].setup.sessionResumption.handle, "h-1");
	assert.ok(events.some((event) => event.state === "reconnecting"));
});

test("gemini-live does not reconnect after stop", async () => {
	const { vendor, events, net } = await startGemini();
	await vendor.stop();
	FakeSocket.all[0].close();
	await turn();
	assert.equal(FakeSocket.all.length, 1);
	assert.equal(net.calls.length, 1);
	assert.equal(events.some((event) => event.state === "reconnecting"), false);
	assert.deepEqual(events.at(-1), { type: "state", state: "ended", reason: "user" });
});

test("gemini-live sends no microphone frames until the last queued source ends", async () => {
	const { vendor } = await startGemini();
	assert.equal(vendor.capabilities.bargeIn, false);
	const socket = FakeSocket.all[0];
	const context = FakeAudioContext.last;
	const frame = () => context.node.port.onmessage({ data: new Float32Array(480) });
	const part = { inlineData: { data: "AAAAAA==" } };
	socket.receive({ serverContent: { modelTurn: { parts: [part, part] } } });
	context.sources[0].onended();
	frame();
	assert.equal(socket.sent.length, 1);
	context.sources[1].onended();
	frame();
	assert.equal(socket.sent.length, 2);
});

test("gemini-live interrupted empties the playback queue and emits interrupted", async () => {
	const { events } = await startGemini();
	const socket = FakeSocket.all[0];
	const chunk = Buffer.from(new Int16Array([1, 2, 3, 4]).buffer).toString("base64");
	socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: chunk } }, { inlineData: { data: chunk } }] } } });
	const context = FakeAudioContext.last;
	assert.equal(context.sources.length, 2);
	socket.receive({ serverContent: { interrupted: true } });
	assert.deepEqual(context.sources.map((source) => source.stopped), [true, true]);
	assert.ok(events.some((event) => event.type === "interrupted"));
});

test("gemini-live interrupt drops the rest of the reply, asks the server to stop, and plays the next reply", async () => {
	const { vendor, events } = await startGemini();
	const socket = FakeSocket.all[0];
	const context = FakeAudioContext.last;
	const chunk = Buffer.from(new Int16Array([1, 2]).buffer).toString("base64");
	socket.receive({ serverContent: { outputTranscription: { text: "A" }, modelTurn: { parts: [{ inlineData: { data: chunk } }] } } });
	vendor.interrupt();
	assert.deepEqual(socket.sent.at(-1), { clientContent: { turnComplete: false } });
	assert.deepEqual(context.sources.map((source) => source.stopped), [true]);
	socket.receive({ serverContent: { outputTranscription: { text: "B" }, modelTurn: { parts: [{ inlineData: { data: chunk } }] } } });
	assert.deepEqual(assistantTexts(events), ["A"]);
	assert.equal(context.sources.length, 1);
	socket.receive({ serverContent: { interrupted: true } });
	socket.receive({ serverContent: { turnComplete: true } });
	assert.equal(events.filter((event) => event.type === "interrupted").length, 1);
	socket.receive({ serverContent: { outputTranscription: { text: "C" }, modelTurn: { parts: [{ inlineData: { data: chunk } }] } } });
	assert.deepEqual(assistantTexts(events), ["A", "C"]);
	assert.deepEqual(context.sources.map((source) => source.stopped), [true, false]);
});

test("gemini-live opens the gate at the owner's next speech or typed text without a server end", async () => {
	const chunk = Buffer.from(new Int16Array([1, 2]).buffer).toString("base64");
	const reply = (text) => ({ serverContent: { outputTranscription: { text }, modelTurn: { parts: [{ inlineData: { data: chunk } }] } } });
	for (const resume of ["speech", "typed"]) {
		const { vendor, events } = await startGemini();
		const socket = FakeSocket.all[0];
		const context = FakeAudioContext.last;
		socket.receive(reply("A"));
		vendor.interrupt();
		if (resume === "speech") socket.receive({ serverContent: { inputTranscription: { text: "wait" } } });
		else assert.equal(await vendor.sendText("typed", "t1"), true);
		socket.receive(reply("C"));
		assert.deepEqual(assistantTexts(events), ["A", "C"], resume);
		assert.deepEqual(context.sources.map((source) => source.stopped), [true, false], resume);
	}
});

test("gemini-live: owner words transcribed while an answer plays were said before it and never cut it", async () => {
	const { vendor } = await startGemini();
	const page = wire(vendor);
	const socket = FakeSocket.all[0];
	const context = FakeAudioContext.last;
	const chunk = Buffer.from(new Int16Array([1, 2]).buffer).toString("base64");
	socket.receive({ serverContent: { inputTranscription: { text: "팀 " } } });
	socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: chunk } }] } } });
	socket.receive({ serverContent: { inputTranscription: { text: "보여 줘" } } });
	socket.receive({ serverContent: { outputTranscription: { text: "화면에 띄웠습니다." } } });
	assert.equal(page.stops, 0);
	assert.deepEqual(context.sources.map((source) => source.stopped), [false]);
	assert.equal(socket.sent.some((message) => message.clientContent), false);
	assert.deepEqual(page.state.turns.map((entry) => [entry.role, entry.text, entry.interrupted]), [["owner", "팀 보여 줘", false], ["assistant", "화면에 띄웠습니다.", false]]);
});

test("gemini-live toolResult sends a toolResponse and sendText a realtime text", async () => {
	const { vendor } = await startGemini();
	const socket = FakeSocket.all[0];
	socket.receive({ toolCall: { functionCalls: [{ id: "f1", name: "next_item", args: {} }] } });
	vendor.toolResult("f1", { ok: true });
	assert.deepEqual(socket.sent.at(-1).toolResponse.functionResponses[0], { id: "f1", name: "next_item", response: { result: { ok: true } } });
	assert.equal(await vendor.sendText("hi", "t1"), true);
	assert.deepEqual(socket.sent.at(-1), { realtimeInput: { text: "hi" } });
});

test("gemini-live ends itself with reason idle after idleEndMin", async () => {
	const { events, clock } = await startGemini();
	clock.advance(5 * 60000);
	assert.deepEqual(events.filter((event) => event.state === "ended"), [{ type: "state", state: "ended", reason: "idle" }]);
});

class FakeRecognition {
	static last = null;

	constructor() {
		FakeRecognition.last = this;
		this.starts = 0;
	}

	start() {
		this.starts += 1;
	}

	abort() {
		if (this.onend) this.onend();
	}
}

class FakeUtterance {
	constructor(text) {
		this.text = text;
	}
}

function fakeSynthesis() {
	return {
		speaking: false,
		cancels: 0,
		spoken: [],
		getVoices: () => [{ lang: "en-US" }, { lang: "ko-KR", default: true, name: "ko" }],
		speak(utterance) {
			this.spoken.push(utterance);
			this.speaking = true;
		},
		cancel() {
			this.cancels += 1;
			this.speaking = false;
		},
	};
}

async function startWebSpeech(answers = { "/api/live/turn": { status: 200, body: { say: "네", cards: [], draft: null } } }) {
	const net = fakeFetch(answers);
	const synthesis = fakeSynthesis();
	const d = deps({ fetch: net.fetch, SpeechRecognition: FakeRecognition, speechSynthesis: synthesis, SpeechSynthesisUtterance: FakeUtterance });
	const vendor = createVendor("webspeech", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c3", instructions: "", tools: [], voice: null, limits: LIMITS });
	return { vendor, events, net, synthesis, recognition: FakeRecognition.last, clock: d.clock };
}

test("webspeech listens in Korean with interim results and restarts after end until stopped", async () => {
	const { vendor, recognition } = await startWebSpeech();
	assert.equal(recognition.lang, "ko-KR");
	assert.equal(recognition.interimResults, true);
	assert.equal(recognition.starts, 1);
	recognition.onend();
	assert.equal(recognition.starts, 2);
	await vendor.stop();
	recognition.onend();
	assert.equal(recognition.starts, 2);
	assert.equal(vendor.capabilities.fullDuplex, false);
});

test("webspeech joins three finals after 1500 ms without interim or final results", async () => {
	const { events, recognition, clock } = await startWebSpeech();
	recognition.onresult(speechResult("보고서"));
	clock.advance(900);
	recognition.onresult({ resultIndex: 0, results: [[{ transcript: "써" }]] });
	clock.advance(900);
	recognition.onresult(speechResult(" 써"));
	clock.advance(900);
	recognition.onresult(speechResult("줘"));
	clock.advance(1499);
	assert.equal(events.some((event) => event.needsSend), false);
	clock.advance(1);
	assert.deepEqual(events.filter((event) => event.type === "user_text"), [{ type: "user_text", text: "보고서 써 줘", final: true, needsSend: true }]);
});

const MODEL_QUESTION = "너는 어떤 모델이냐";
const MODEL_STEPS = ["너는", "너는 어떤", MODEL_QUESTION];
// Five turns of the owner's phone log (2026-12-15), as the word counts of their successive finals: each final
// repeats or extends the one before it.
const LOG_WORDS = ["하나", "둘", "셋", "넷", "다섯", "여섯", "일곱", "여덟"];
const LOG_SHAPES = { 55: [1, 1, 2, 2, 3], 59: [1, 2, 2, 3, 3, 3, 3, 3, 3, 4, 5, 8], 61: [1, 1, 1, 1, 2, 3, 4], 63: [1, 1, 1, 2, 2, 3, 3, 5], 69: [1, 1, 2, 3] };
const LOG_CASES = Object.entries(LOG_SHAPES).flatMap(([seq, counts]) => [false, true].map((growing) => [
	`phone log turn ${seq}${growing ? " as a growing list" : ""}`,
	counts.map((count) => LOG_WORDS.slice(0, count).join(" ")),
	growing,
	LOG_WORDS.slice(0, counts.at(-1)).join(" "),
]));

for (const [name, parts, growing, expected] of [
	["growing result list", MODEL_STEPS, true, MODEL_QUESTION],
	["single result per event", MODEL_STEPS, false, MODEL_QUESTION],
	["separate pieces", ["너는", "어떤", "모델이냐"], false, MODEL_QUESTION],
	["repeated results", ["너는", "너는", "너는 어떤", "너는 어떤", MODEL_QUESTION], false, MODEL_QUESTION],
	["a shorter sentence after a longer one is kept", ["네 맞아요", "네"], false, "네 맞아요 네"],
	["organization question", ["현재", "현재 내", "현재 내 조직", "현재 내 조직 구성에 대해서 말해 줘 봐"], true, "현재 내 조직 구성에 대해서 말해 줘 봐"],
	["name question", ["네", "네 이름이 뭐야"], false, "네 이름이 뭐야"],
	...LOG_CASES,
]) {
	test(`webspeech flushes one transcript: ${name}`, async () => {
		const { events, recognition, clock } = await startWebSpeech();
		const results = parts.map((part) => speechResult(part).results[0]);
		for (const [index, result] of results.entries()) {
			// The shapes the owner's phone log allows: one result rewritten in place, or a growing list whose
			// event also reports the result before the new one again.
			recognition.onresult(growing ? { resultIndex: Math.max(0, index - 1), results: results.slice(0, index + 1) } : { resultIndex: 0, results: [result] });
		}
		clock.advance(1500);
		const spoken = events.filter((event) => event.type === "user_text");
		assert.deepEqual(spoken.map((event) => event.text), [expected]);
		const words = spoken[0].text.split(" ");
		assert.ok(words.every((word, i) => i === 0 || word !== words[i - 1]));
	});
}

test("webspeech flushes on recognition end without a duplicate timer send", async () => {
	const { events, recognition, clock } = await startWebSpeech();
	recognition.onresult(speechResult("안녕"));
	recognition.onend();
	assert.equal(events.at(-1).text, "안녕");
	clock.advance(1500);
	assert.equal(events.filter((event) => event.needsSend).length, 1);
});

test("webspeech sendText posts the turnId to /api/live/turn and speaks the reply in a Korean voice", async () => {
	const { vendor, net, synthesis, events } = await startWebSpeech();
	assert.equal(await vendor.sendText("안녕", "turn-7"), true);
	assert.deepEqual(net.calls[0], { url: "/api/live/turn", body: { convId: "c3", turnId: "turn-7", text: "안녕" } });
	assert.equal(synthesis.spoken.length, 1);
	assert.equal(synthesis.spoken[0].text, "네");
	assert.equal(synthesis.spoken[0].voice.lang, "ko-KR");
	assert.ok(events.some((event) => event.type === "assistant_text" && event.final && event.text === "네"));
});

test("webspeech say uses reply playback without posting a turn", async () => {
	const { vendor, net, synthesis, recognition, events, clock } = await startWebSpeech();
	let aborts = 0;
	recognition.abort = () => {
		aborts += 1;
		recognition.onend();
	};
	vendor.say("말씀하세요.");
	assert.equal(aborts, 1);
	assert.equal(recognition.starts, 1);
	assert.equal(synthesis.spoken.length, 1);
	assert.equal(synthesis.spoken[0].text, "말씀하세요.");
	assert.equal(synthesis.spoken[0].voice.lang, "ko-KR");
	assert.deepEqual(events.slice(1), [{ type: "state", state: "speaking" }]);
	recognition.onresult(speechResult("잔향"));
	synthesis.spoken[0].onend();
	clock.advance(1500);
	assert.equal(recognition.starts, 2);
	assert.deepEqual(events.slice(1), [{ type: "state", state: "speaking" }, { type: "state", state: "listening" }]);
	assert.deepEqual(net.calls, []);
});

for (const stage of ["interim", "buffered final", "browser turn"]) {
	test(`webspeech defers an announcement during ${stage} until the whole reply ends`, async () => {
		const { vendor, recognition, synthesis, clock, events } = await startWebSpeech();
		let reply;
		const offers = [];
		vendor.on((event) => {
			if (event.type === "user_text") reply = vendor.sendText(event.text, "owner");
			if (event.type === "assistant_text" || event.state === "listening") offers.push(vendor.announce("총괄"));
		});
		recognition.onresult({ resultIndex: 0, results: [[{ transcript: "질" }]] });
		if (stage === "interim") assert.equal(vendor.announce("총괄"), false);
		recognition.onresult(speechResult("질문"));
		if (stage === "buffered final") assert.equal(vendor.announce("총괄"), false);
		clock.advance(1500);
		if (stage === "browser turn") assert.equal(vendor.announce("총괄"), false);
		assert.equal(await reply, true);
		assert.equal(vendor.announce("총괄"), false);
		assert.deepEqual(events.filter((event) => event.needsSend).map((event) => event.text), ["질문"]);
		assert.deepEqual(synthesis.spoken.map((line) => line.text), ["네"]);
		synthesis.spoken[0].onend();
		assert.deepEqual(offers, [false, true]);
		assert.deepEqual(synthesis.spoken.map((line) => line.text), ["네", "총괄"]);
		assert.equal(synthesis.cancels, 0);
	});
}

test("webspeech offers a fresh pause when an interim ends without an owner turn", async () => {
	const { vendor, recognition, events } = await startWebSpeech();
	recognition.onresult({ resultIndex: 0, results: [[{ transcript: "어" }]] });
	recognition.onend();
	assert.deepEqual(events.map((event) => event.state), ["listening", "listening"]);
	assert.equal(vendor.announce("총괄"), true);
});

test("only paid voice adapters expect an announcement transcript", () => {
	for (const kind of ["openai-live", "gemini-live", "webspeech", "fake", "text"]) {
		assert.equal(createVendor(kind, deps()).echoesAnnouncements, kind === "openai-live" || kind === "gemini-live", kind);
	}
});

test("webspeech announces verbatim with recognition paused until playback ends", async () => {
	const { vendor, recognition, synthesis, events, net } = await startWebSpeech();
	assert.equal(vendor.announce("답입니다."), true);
	assert.deepEqual(synthesis.spoken.map((utterance) => utterance.text), ["답입니다."]);
	assert.equal(events.at(-1).state, "speaking");
	assert.equal(recognition.starts, 1);
	recognition.onresult(speechResult("잔향"));
	synthesis.spoken[0].onend();
	assert.equal(recognition.starts, 2);
	assert.equal(events.at(-1).state, "listening");
	await vendor.stop();
	assert.equal(vendor.announce("late"), false);
	assert.equal(synthesis.spoken.length, 1);
	assert.deepEqual(net.calls, []);
});

test("webspeech says nothing for a turn the server merged into a later one and goes on listening", async () => {
	const { vendor, synthesis, recognition, events } = await startWebSpeech({ "/api/live/turn": { status: 200, body: { say: "", cards: [], merged: true, draft: null } } });
	assert.equal(await vendor.sendText("지금", "t1"), true);
	assert.equal(synthesis.spoken.length, 0);
	assert.equal(recognition.starts, 1);
	assert.deepEqual(events.slice(1), [{ type: "state", state: "thinking" }, { type: "state", state: "listening" }]);
});

test("webspeech ignores its own speech and late finals until abort completes", async () => {
	const { vendor, synthesis, recognition, events, clock } = await startWebSpeech();
	recognition.abort = () => {};
	await vendor.sendText("안녕", "t1");
	recognition.onspeechstart?.();
	recognition.onresult(speechResult("네"));
	synthesis.spoken[0].onend();
	recognition.onresult(speechResult("잔향"));
	recognition.onend();
	clock.advance(1500);
	assert.equal(events.some((event) => event.type === "user_text"), false);
	assert.equal(synthesis.cancels, 0);
	assert.equal(vendor.capabilities.bargeIn, false);
	assert.equal(recognition.starts, 2);
});

test("webspeech restarts only after speech ends, errors or is cancelled", async () => {
	const { vendor, synthesis, recognition } = await startWebSpeech();
	for (const finish of ["onend", "onerror", "interrupt"]) {
		const before = recognition.starts;
		await vendor.sendText("안녕", finish);
		assert.equal(recognition.starts, before);
		if (finish === "interrupt") vendor.interrupt();
		else synthesis.spoken.at(-1)[finish]();
		assert.equal(recognition.starts, before + 1);
	}
});

test("webspeech interrupt cancels the speech and emits interrupted", async () => {
	const { vendor, synthesis, events } = await startWebSpeech();
	vendor.interrupt();
	assert.equal(synthesis.cancels, 1);
	assert.deepEqual(events.filter((event) => event.type === "interrupted"), [{ type: "interrupted" }]);
});

test("webspeech sendText resolves false when the POST fails", async () => {
	const { vendor, events } = await startWebSpeech({ "/api/live/turn": { status: 500, body: { ok: false, code: "boom" } } });
	assert.equal(await vendor.sendText("안녕", "t1"), false);
	assert.ok(events.some((event) => event.type === "error" && event.code === "boom"));
});

test("text start touches no microphone, recognition, peer or socket and sendText posts the turnId", async () => {
	const net = fakeFetch({ "/api/live/turn": { status: 200, body: { say: "답", cards: [], draft: null } } });
	const d = deps({ fetch: net.fetch });
	const vendor = createVendor("text", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c4", instructions: "", tools: [], voice: null, limits: LIMITS });
	assert.deepEqual(d.touched, []);
	assert.equal(await vendor.sendText("할 일", "turn-1"), true);
	assert.deepEqual(net.calls, [{ url: "/api/live/turn", body: { convId: "c4", turnId: "turn-1", text: "할 일" } }]);
	assert.deepEqual(d.touched, []);
	assert.ok(events.some((event) => event.type === "assistant_text" && event.text === "답" && event.final));
	vendor.interrupt();
	assert.deepEqual(events.at(-1), { type: "interrupted" });
});

test("webspeech sends the same short answer again when it is said after a pause", async () => {
	const { events, recognition, clock } = await startWebSpeech();
	recognition.onresult(speechResult("네"));
	clock.advance(1500);
	recognition.onresult(speechResult("네"));
	clock.advance(1500);
	assert.deepEqual(events.filter((event) => event.type === "user_text").map((event) => event.text), ["네", "네"]);
});

test("text shows no reply for a turn the server merged into a later one", async () => {
	const net = fakeFetch({ "/api/live/turn": { status: 200, body: { say: "", cards: [], merged: true, draft: null } } });
	const vendor = createVendor("text", deps({ fetch: net.fetch }));
	const events = collect(vendor);
	await vendor.start({ convId: "c4", limits: LIMITS });
	assert.equal(await vendor.sendText("지금", "t1"), true);
	assert.deepEqual(events.slice(1), [{ type: "state", state: "thinking" }, { type: "state", state: "listening" }]);
});

test("text sendText resolves false when the POST fails", async () => {
	const net = fakeFetch({ "/api/live/turn": { status: 503, body: { ok: false, code: "down" } } });
	const vendor = createVendor("text", deps({ fetch: net.fetch }));
	await vendor.start({ convId: "c5", limits: LIMITS });
	assert.equal(await vendor.sendText("x", "t1"), false);
});

test("fake replays its script through the injected timer and records calls on __liveFake", async () => {
	const d = deps({
		script: [
			{ at: 100, event: { type: "state", state: "listening" } },
			{ at: 500, event: { type: "user_text", text: "안녕", final: true } },
		],
	});
	const vendor = createVendor("fake", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c6", limits: LIMITS });
	assert.equal(events.length, 0);
	d.clock.advance(100);
	assert.deepEqual(events, [{ type: "state", state: "listening" }]);
	d.clock.advance(400);
	assert.equal(events.length, 2);
	assert.equal(await vendor.sendText("typed", "t1"), true);
	vendor.toolResult("call-9", { ok: true });
	assert.deepEqual(globalThis.__liveFake, { sent: [{ text: "typed", turnId: "t1" }], toolResults: [{ id: "call-9", result: { ok: true } }], interrupts: 0, stops: 0 });
	vendor.interrupt();
	assert.deepEqual(events.at(-1), { type: "interrupted" });
});

test("fake say emits the playback states without sending a turn", async () => {
	const d = deps({ script: [{ at: 0, event: { type: "state", state: "listening" } }] });
	const vendor = createVendor("fake", d);
	const events = collect(vendor);
	await vendor.start({ convId: "c6", limits: LIMITS });
	d.clock.advance(0);
	vendor.say("말씀하세요.");
	d.clock.advance(0);
	assert.deepEqual(events.slice(1), [{ type: "state", state: "speaking" }, { type: "state", state: "listening" }]);
	assert.deepEqual(globalThis.__liveFake.sent, []);
	assert.deepEqual(d.touched, []);
});

test("text declines announcements without emitting or sending anything", async () => {
	const d = deps();
	const vendor = createVendor("text", d);
	await vendor.start({ convId: "c4" });
	const events = collect(vendor);
	assert.equal(vendor.announce("x"), false);
	assert.deepEqual(events, []);
	assert.deepEqual(d.touched, []);
});

test("fake records announcements alongside greetings only during a talk", async () => {
	const vendor = createVendor("fake", deps());
	const events = collect(vendor);
	assert.equal(vendor.announce("early"), false);
	await vendor.start();
	vendor.say("안녕");
	assert.equal(vendor.announce("답"), true);
	await vendor.stop();
	assert.equal(vendor.announce("late"), false);
	assert.deepEqual(globalThis.__liveFake.spoken, ["안녕", "답"]);
	assert.deepEqual(globalThis.__liveFake.sent, []);
	assert.deepEqual(events.map((event) => event.state), ["speaking", "listening", "speaking", "listening", "ended"]);
});

for (const kind of ["text", "openai-live", "gemini-live"]) {
	test(`${kind} say is a no-op`, () => {
		const d = deps();
		const vendor = createVendor(kind, d);
		const events = collect(vendor);
		assert.doesNotThrow(() => vendor.say("말씀하세요."));
		assert.deepEqual(events, []);
		assert.deepEqual(d.touched, []);
	});
}

test("fake counts interrupt calls on __liveFake", async () => {
	const vendor = createVendor("fake", deps());
	await vendor.start({ convId: "c8", limits: LIMITS });
	vendor.interrupt();
	vendor.interrupt();
	assert.equal(globalThis.__liveFake.interrupts, 2);
	assert.equal(globalThis.__liveFake.stops, 0);
});

test("fake counts stop calls on __liveFake", async () => {
	const vendor = createVendor("fake", deps());
	await vendor.start({ convId: "c9", limits: LIMITS });
	await vendor.stop();
	assert.equal(globalThis.__liveFake.stops, 1);
	await vendor.stop();
	assert.equal(globalThis.__liveFake.stops, 2);
	assert.equal(globalThis.__liveFake.interrupts, 0);
});

test("every kind emits interrupted on interrupt", async () => {
	const { vendor: openai, events: openaiEvents } = await startOpenAi();
	openai.interrupt();
	assert.ok(openaiEvents.some((event) => event.type === "interrupted"));
	const { vendor: gemini, events: geminiEvents } = await startGemini();
	gemini.interrupt();
	assert.ok(geminiEvents.some((event) => event.type === "interrupted"));
});

function dictationDom(t, Recognition) {
	const originals = [globalThis.document, globalThis.SpeechRecognition, globalThis.webkitSpeechRecognition];
	t.after(() => {
		[globalThis.document, globalThis.SpeechRecognition, globalThis.webkitSpeechRecognition] = originals;
	});
	globalThis.SpeechRecognition = Recognition;
	globalThis.webkitSpeechRecognition = undefined;
	globalThis.document = { createElement: () => ({ dataset: {}, isConnected: true, getAttribute: () => null, addEventListener(type, action) { this[type] = action; } }) };
}

const cardField = () => ({ value: "", disabled: false, isConnected: true });
const speechResult = (transcript) => ({ resultIndex: 0, results: [Object.assign([{ transcript }], { isFinal: true })] });

test("card dictation stops during playback and cannot restart or insert late speech", async (t) => {
	dictationDom(t, FakeRecognition);
	const { vendor, recognition, synthesis } = await startWebSpeech();
	const input = cardField();
	const button = cardDictation(input, { allowed: true, playing: vendor.playing, suspend: vendor.suspendInput });
	vendor.on(button.refreshDictation);
	button.click();
	const card = FakeRecognition.last;
	await vendor.sendText("안녕", "t1");
	assert.equal(button.hidden, true);
	assert.equal(button.textContent, "음성으로 답변");
	card.onresult(speechResult("네"));
	assert.equal(input.value, "");
	button.click();
	assert.equal(FakeRecognition.last, card);
	assert.equal(recognition.starts, 1);
	synthesis.spoken[0].onend();
	assert.equal(recognition.starts, 2);
	assert.equal(button.hidden, false);
});

test("re-review 12: card dictation discards late speech on permission loss or removal and releases input", (t) => {
	const runs = [];
	class Recognition {
		start() { runs.push(this); }
		abort() { this.aborted = true; }
	}
	dictationDom(t, Recognition);
	let allowed = true;
	let resumed = 0;
	const first = cardField();
	const button = cardDictation(first, { allowed: () => allowed, suspend: () => () => { resumed += 1; } });
	button.click();
	const delayed = runs[0].onresult;
	allowed = false;
	delayed(speechResult("do not insert"));
	assert.equal(first.value, "");
	assert.equal(runs[0].aborted, true);
	assert.equal(resumed, 1);
	allowed = true;
	button.click();
	runs[1].onresult(speechResult("keep this draft"));
	assert.equal(first.value, "keep this draft");
	const late = runs[1].onresult;
	button.stopDictation();
	first.isConnected = false;
	late(speechResult("do not append"));
	assert.equal(first.value, "keep this draft");
	assert.equal(resumed, 2);
	cardDictation(cardField(), { allowed: true }).click();
	assert.equal(runs.length, 3);
	runs[2].onend();
});

test("re-review 12: a vendor-only card can dictate without browser speech and stops with the card", (t) => {
	dictationDom(t, undefined);
	const input = cardField();
	let transcript;
	let stopped = 0;
	const button = cardDictation(input, { allowed: false, vendorInput: () => ({ start({ text }) {
		transcript = text;
		return () => { stopped += 1; };
	} }) });
	assert.ok(button && !button.hidden);
	button.click();
	transcript("vendor draft");
	assert.equal(input.value, "vendor draft");
	button.stopDictation();
	transcript("stale text");
	assert.equal(input.value, "vendor draft");
	assert.equal(stopped, 1);
});

test("OpenAI card transport exposes user transcript only, mutes output and releases its peer", async () => {
	const net = fakeFetch({ "/api/live/session": { status: 200, body: { vendor: "openai-live", sdp: "answer-sdp", limits: LIMITS } } });
	const vendor = createVendor("openai-live", openAiDeps(net));
	const events = collect(vendor);
	await vendor.start({ convId: "card-test", dictation: true });
	const peer = FakePeer.last;
	const channel = peer.channels[0];
	channel.open();
	channel.receive({ type: "session.input_transcript.delta", delta: "card text" });
	channel.receive({ type: "session.output_transcript.delta", delta: "not the answer" });
	channel.receive({ type: "response.event", event: { type: "response.output_item.done", item: { type: "function_call", name: "answer" } } });
	assert.deepEqual(events.filter(({ type }) => type !== "state"), [{ type: "user_text", text: "card text", final: false }]);
	assert.equal(FakeAudio.last.muted, true);
	assert.equal(net.calls[0].body.dictation, true);
	await vendor.stop();
	channel.receive({ type: "session.closed" });
	assert.equal(peer.closed, true);
});
