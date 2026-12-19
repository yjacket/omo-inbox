/* Voice vendors behind one interface (Contracts VENDOR): fake, webspeech,
 * openai-live, gemini-live and text. Every browser API arrives through deps.
 */

import {
	mapOpenAiEvent,
	openAiToolResult,
	openAiTypedText,
	openAiAnnouncement,
	openAiSay,
	mapGeminiMessage,
	geminiToolResponse,
	geminiText,
	geminiAnnouncement,
	geminiSay,
	geminiInterrupt,
	geminiAudio,
	floatTo16kPcm,
	bytesToBase64,
} from "./live-proto.js";

const MINUTE_MS = 60000;
const REPLY_QUIET_MS = 1500;
const SPEECH_PAUSE_MS = 1500;
// How long a GPT-Live asked to close keeps its channel for session.closed and the final use.
const CLOSE_WAIT_MS = 3000;
const FAILED_LINE = "처리하지 못했습니다.";
const GEMINI_OUTPUT_RATE = 24000;
const SOCKET_OPEN = 1;
const PCM_PROCESSOR = "live-pcm";
const PCM_URL = new URL("./live-pcm.js", import.meta.url).href;
const MICROPHONE = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
const FATAL_RECOGNITION_ERRORS = new Set(["not-allowed", "service-not-allowed", "audio-capture"]);

const LISTENING = { type: "state", state: "listening" };
const SPEAKING = { type: "state", state: "speaking" };
const THINKING = { type: "state", state: "thinking" };
const CONNECTING = { type: "state", state: "connecting" };
const RECONNECTING = { type: "state", state: "reconnecting" };
const INTERRUPTED = { type: "interrupted" };

function ended(reason) {
	return reason ? { type: "state", state: "ended", reason } : { type: "state", state: "ended" };
}

function codeOf(error) {
	return error.code || error.name || "failed";
}

async function postJson(fetch, url, body) {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = await response.json();
	if (!response.ok || data.ok === false) {
		throw Object.assign(new Error(`${url} answered ${response.status}`), { code: data.code || `http_${response.status}` });
	}
	return data;
}

async function postTurn(deps, out, convId, text, turnId) {
	out.emit(THINKING);
	try {
		return await postJson(deps.fetch, "/api/live/turn", { convId, turnId, text });
	} catch (error) {
		out.emit({ type: "error", code: codeOf(error) });
		return null;
	}
}

function stopTracks(stream) {
	if (stream) for (const track of stream.getTracks()) track.stop();
}

function pauseTracks(stream) {
	const tracks = stream?.getAudioTracks().filter((track) => track.enabled) ?? [];
	for (const track of tracks) track.enabled = false;
	return () => { for (const track of tracks) track.enabled = true; };
}

function sessionLimits(deps, limits, end) {
	const max = deps.setTimer(() => end("limit"), limits.maxSessionMin * MINUTE_MS);
	let idle = null;
	function heard() {
		if (idle !== null) deps.clearTimer(idle);
		idle = deps.setTimer(() => end("idle"), limits.idleEndMin * MINUTE_MS);
	}
	heard();
	return {
		heard,
		clear() {
			deps.clearTimer(max);
			deps.clearTimer(idle);
		},
	};
}

function iceGathered(pc) {
	return new Promise((resolve) => {
		if (pc.iceGatheringState === "complete") return resolve();
		pc.addEventListener("icegatheringstatechange", function check() {
			if (pc.iceGatheringState !== "complete") return;
			pc.removeEventListener("icegatheringstatechange", check);
			resolve();
		});
	});
}

function koreanVoice(synthesis) {
	const voices = synthesis.getVoices().filter((voice) => /^ko\b/i.test(String(voice.lang).replace("_", "-")));
	return voices.find((voice) => voice.default) || voices.find((voice) => voice.localService) || voices[0] || null;
}

function fake(deps, out) {
	const record = { sent: [], toolResults: [], interrupts: 0, stops: 0 };
	globalThis.__liveFake = record;
	const timers = [];
	let running = false;

	function say(text) {
		(record.spoken ??= []).push(text);
		out.emit(SPEAKING);
		out.emit(LISTENING);
	}

	return {
		capabilities: { fullDuplex: true, bargeIn: true },
		async start() {
			running = true;
			for (const step of deps.script) timers.push(deps.setTimer(() => {
				if (step.event.state === "ended") running = false;
				out.emit(step.event);
			}, step.at));
		},
		async stop() {
			running = false;
			record.stops += 1;
			for (const timer of timers) deps.clearTimer(timer);
			out.emit(ended("user"));
		},
		interrupt() {
			record.interrupts += 1;
			out.emit(INTERRUPTED);
		},
		async sendText(text, turnId) {
			record.sent.push({ text, turnId });
			return true;
		},
		say,
		announce(text) {
			if (!running) return false;
			say(text);
			return true;
		},
		toolResult(id, result) {
			record.toolResults.push({ id, result });
		},
	};
}

function typedOnly(deps, out) {
	let convId = null;
	return {
		announce: () => false,
		capabilities: { fullDuplex: false, bargeIn: false },
		async start(options) {
			convId = options.convId;
			out.emit(LISTENING);
		},
		async stop() {
			out.emit(ended("user"));
		},
		interrupt() {
			out.emit(INTERRUPTED);
		},
		async sendText(text, turnId) {
			const reply = await postTurn(deps, out, convId, text, turnId);
			// A turn the server merged into a later one has no reply of its own.
			if (reply?.say) out.emit({ type: "assistant_text", text: reply.say, final: true });
			out.emit(LISTENING);
			return reply !== null;
		},
		toolResult() {},
	};
}

export function createKoreanRecognition(Recognition, { continuous, interimResults }) {
	const recognition = new Recognition();
	recognition.lang = "ko-KR";
	recognition.interimResults = interimResults;
	recognition.continuous = continuous;
	return recognition;
}

let dictating = null;

export function cardDictation(input, { allowed, playing = () => false, suspend = () => null, vendorInput = () => null } = {}) {
	const Recognition = globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
	const enabled = typeof allowed === "function" ? allowed : () => allowed;
	const button = document.createElement("button");
	const browserAllowed = () => Boolean(Recognition && enabled());
	button.type = "button";
	button.className = "ctl";
	button.dataset.dictate = "";
	button.textContent = "음성으로 답변";
	button.stopDictation = () => {
		if (dictating?.button === button) dictating.finish();
	};
	button.refreshDictation = () => {
		if (dictating?.button === button && !dictating.valid()) dictating.finish();
		button.hidden = playing() || input.disabled || (!browserAllowed() && !vendorInput());
	};
	button.refreshDictation();
	button.addEventListener("click", () => {
		if (dictating?.button === button) return button.stopDictation();
		if (dictating || playing() || input.disabled || !input.isConnected) return;
		const browser = browserAllowed();
		const source = browser ? null : vendorInput();
		if (!browser && !source) return;
		const valid = () => !playing() && input.isConnected && !input.disabled && (browser ? browserAllowed() : vendorInput()?.kind === source.kind && !!vendorInput());
		let stop = null;
		const resume = suspend();
		const active = { button, valid, finish() {
			if (dictating !== active) return;
			dictating = null;
			button.textContent = "음성으로 답변";
			try { stop?.(); } finally { resume?.(); }
		} };
		let appending = false;
		const text = (value, { delta = false } = {}) => {
			if (dictating !== active) return;
			if (!valid()) return active.finish();
			if (delta && appending) input.value += value;
			else if (value.trim()) input.value = [input.value.trim(), value.trimStart()].filter(Boolean).join(" ");
			appending = delta;
		};
		dictating = active;
		button.textContent = "음성 입력 끝내기";
		try {
			if (browser) {
				const recognition = createKoreanRecognition(Recognition, { continuous: true, interimResults: false });
				stop = () => recognition.abort?.();
				recognition.onend = recognition.onerror = active.finish;
				recognition.onresult = (event) => {
					for (let i = event.resultIndex; i < event.results.length; i += 1) {
						if (event.results[i].isFinal) text(event.results[i][0].transcript);
					}
				};
				recognition.start();
			} else {
				stop = source.start({ text, end: active.finish });
				if (dictating !== active) stop?.();
			}
		} catch {
			active.finish();
		}
	});
	return button;
}

export function cardVendorInput(kinds = []) {
	const kind = globalThis.navigator?.mediaDevices?.getUserMedia && kinds.find((id) => id === "openai-live"
		? globalThis.RTCPeerConnection && globalThis.Audio
		: id === "gemini-live" && globalThis.WebSocket && globalThis.AudioContext && globalThis.AudioWorkletNode);
	if (!kind) return null;
	return { kind, start({ text, end }) {
		const convId = `card-${globalThis.crypto.randomUUID()}`;
		const controller = new AbortController();
		const post = (url, init) => fetch(url, { ...init, signal: controller.signal, headers: { ...init.headers, "x-inbox": "1" } });
		const vendor = createVendor(kind, {
			fetch: post, now: Date.now, setTimer: setTimeout, clearTimer: clearTimeout,
			getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
			RTCPeerConnection: globalThis.RTCPeerConnection, Audio: globalThis.Audio,
			WebSocket: globalThis.WebSocket, AudioContext: globalThis.AudioContext, AudioWorkletNode: globalThis.AudioWorkletNode,
		});
		const unsubscribe = vendor.on((event) => {
			if (event.type === "user_text") text(event.text, { delta: true });
			if (event.type === "error" || event.state === "ended") end();
		});
		const claim = { convId, vendor: kind, dictation: true };
		void (async () => {
			if (!(await postJson(post, "/api/live/watch", { ...claim, ready: true })).vendorAllowed || controller.signal.aborted) return end();
			await vendor.start({ convId, dictation: true });
			while (!controller.signal.aborted) {
				if (!(await postJson(post, "/api/live/watch", claim)).vendorAllowed) return end();
			}
		})().catch(end);
		return () => {
			unsubscribe();
			controller.abort();
			void vendor.stop();
			void postJson((url, init) => fetch(url, { ...init, keepalive: true, headers: { ...init.headers, "x-inbox": "1" } }),
				"/api/live/end", { convId, dictation: true }).catch(() => {});
		};
	} };
}

export function stopCardDictation(root) {
	for (const button of root.querySelectorAll("[data-dictate]")) button.stopDictation();
}

function webSpeech(deps, out) {
	const synthesis = deps.speechSynthesis;
	let convId = null;
	let rate = 1;
	let recognition = null;
	const utterances = new Set();
	let cardActive = false;
	let listening = false;
	let aborting = false;
	let stopped = false;
	let fragments = [];
	let interim = false;
	let replies = 0;
	let timer = null;

	function canAnnounce() {
		return recognition && !stopped && !cardActive && !interim && !fragments.length && !replies && !utterances.size;
	}

	// Recognition can go quiet without producing any turn or changing the displayed phase.
	function quiet() {
		if (canAnnounce()) out.emit(LISTENING, true);
	}

	function flush() {
		if (timer !== null) deps.clearTimer(timer);
		timer = null;
		const text = fragments.join(" ");
		fragments = [];
		if (text && !stopped) out.emit({ type: "user_text", text, final: true, needsSend: true });
	}

	function listen() {
		if (stopped || listening || aborting || cardActive || utterances.size) return;
		recognition.start();
		listening = true;
	}

	function pause() {
		if (!listening) return;
		listening = false;
		aborting = true;
		recognition.abort();
	}

	function interrupt() {
		utterances.clear();
		synthesis.cancel();
		if (recognition) listen();
		out.emit(INTERRUPTED);
		out.emit(LISTENING);
	}

	function say(text) {
		if (!recognition || stopped) return false;
		const utterance = new deps.SpeechSynthesisUtterance(text);
		utterance.lang = "ko-KR";
		utterance.rate = rate;
		const voice = koreanVoice(synthesis);
		if (voice) utterance.voice = voice;
		utterance.onend = utterance.onerror = () => {
			if (!utterances.delete(utterance) || utterances.size || stopped) return;
			listen();
			out.emit(LISTENING);
		};
		utterances.add(utterance);
		pause();
		out.emit(SPEAKING);
		synthesis.speak(utterance);
		return true;
	}

	function stop(reason, code) {
		if (stopped) return;
		stopped = true;
		flush();
		utterances.clear();
		synthesis.cancel();
		pause();
		if (code) out.emit({ type: "error", code });
		out.emit(ended(reason));
	}

	return {
		capabilities: { fullDuplex: false, bargeIn: false },
		canAnnounce,
		playing: () => utterances.size > 0,
		async start(options) {
			convId = options.convId;
			rate = options.limits.rate;
			recognition = createKoreanRecognition(deps.SpeechRecognition, { continuous: true, interimResults: true });
			recognition.onresult = (event) => {
				if (!listening) return;
				const wasInterim = interim;
				// Non-final results form the tail of the current list and can disappear.
				interim = event.results.length > 0 && !event.results[event.results.length - 1].isFinal;
				for (let i = event.resultIndex; i < event.results.length; i += 1) {
					const result = event.results[i];
					const text = result[0].transcript.trim();
					if (!result.isFinal || !text) continue;
					// Android Chrome reports one sentence as growing results that are all final, often more than once:
					// a result that repeats or extends the one before it replaces it.
					const previous = fragments.at(-1);
					if (previous && text.startsWith(previous)) fragments[fragments.length - 1] = text;
					else fragments.push(text);
				}
				if (timer !== null) deps.clearTimer(timer);
				if (fragments.length) timer = deps.setTimer(flush, SPEECH_PAUSE_MS);
				else if (wasInterim && !interim) quiet();
			};
			recognition.onerror = (event) => {
				if (FATAL_RECOGNITION_ERRORS.has(event.error)) stop(undefined, event.error);
			};
			recognition.onend = () => {
				listening = false;
				aborting = false;
				const abandoned = interim && !fragments.length;
				interim = false;
				flush();
				listen();
				if (abandoned) quiet();
			};
			listen();
			out.emit(LISTENING);
		},
		async stop() {
			stop("user");
		},
		interrupt,
		suspendInput() {
			if (!recognition || stopped) return null;
			cardActive = true;
			pause();
			return () => {
				cardActive = false;
				listen();
				quiet();
			};
		},
		async sendText(text, turnId) {
			replies += 1;
			const reply = await postTurn(deps, out, convId, text, turnId);
			if (reply?.say) out.emit({ type: "assistant_text", text: reply.say, final: true, pendingSpeech: true });
			replies -= 1;
			if (reply?.say) say(reply.say);
			else if (!replies && !utterances.size && !stopped) out.emit(LISTENING, true);
			return reply !== null;
		},
		say,
		announce(text) {
			return canAnnounce() ? say(text) : false;
		},
		toolResult() {},
	};
}

function openAiLive(deps, out) {
	let pc = null;
	let channel = null;
	let stream = null;
	let audio = null;
	let guard = null;
	let done = false;
	let dictation = false;
	let gate = null;
	let anchorMs = null;
	let replyTimer = null;
	let replyStartMs = -Infinity;
	let ready = false;
	let closing = null;
	// The delegations GPT-Live has handed to its tool model and not yet finished.
	const working = new Set();
	const use = { seconds: null, contextRatio: null, tokens: null };

	function clearReply() {
		if (replyTimer !== null) deps.clearTimer(replyTimer);
		replyTimer = null;
	}

	function closePeer() {
		if (closing !== null) deps.clearTimer(closing);
		closing = null;
		if (pc) pc.close();
	}

	// The microphone and the sound stop at once; a session asked to close keeps its channel for session.closed and its final use.
	function release(closeSession) {
		if (guard) guard.clear();
		clearReply();
		if (audio) audio.muted = true;
		stopTracks(stream);
		if (closeSession && channel && channel.readyState === "open") {
			closing = deps.setTimer(closePeer, CLOSE_WAIT_MS);
			try {
				channel.send(JSON.stringify({ type: "session.close" }));
			} catch {
				// A channel that can't take the close has no session.closed to wait for.
				closePeer();
			}
			return;
		}
		closePeer();
	}

	function end(reason, code, closeSession = true) {
		if (done) return;
		done = true;
		release(closeSession);
		if (code) out.emit({ type: "error", code });
		out.emit(ended(reason));
	}

	function openGate() {
		gate = null;
		audio.muted = false;
	}

	// GPT-Live hears from session.started; a transcript that comes first proves it too.
	function becomeReady() {
		if (ready) return;
		ready = true;
		out.emit(LISTENING);
	}

	function useChanged({ type, ...change }) {
		Object.assign(use, change);
		out.emit({ type: "usage", ...use });
	}

	const addTokens = (tokens) => useChanged({ tokens: (use.tokens ?? 0) + tokens });

	function workChanged({ id, open, tokens, failed }) {
		const busy = working.size > 0;
		if (open) working.add(id);
		else working.delete(id);
		if (tokens !== undefined) addTokens(tokens);
		if (failed !== undefined) {
			out.emit({ type: "error", code: failed });
			send(openAiSay(FAILED_LINE));
		}
		if (busy !== working.size > 0) out.emit({ type: "working", busy: working.size > 0 });
	}

	function replyEnded() {
		replyTimer = null;
		if (gate) return openGate();
		out.emit({ type: "assistant_text", text: "", final: true });
		out.emit(LISTENING);
	}

	function replyContinues(raw) {
		clearReply();
		const audioLeftMs = anchorMs + raw.end_ms - deps.now();
		replyTimer = deps.setTimer(replyEnded, audioLeftMs > REPLY_QUIET_MS ? audioLeftMs : REPLY_QUIET_MS);
	}

	function receive(message) {
		const raw = JSON.parse(message.data);
		const events = mapOpenAiEvent(raw);
		// A session that is closing has only its use left to give: its final seconds and the tokens of work that still ends.
		if (done) {
			for (const event of events) {
				if (event.type === "usage") useChanged(event);
				else if (event.type === "work" && event.tokens !== undefined) addTokens(event.tokens);
			}
			if (raw.type === "session.closed") closePeer();
			return;
		}
		for (const event of events) {
			if (event.type === "state" && event.state === "ended") {
				end(event.reason, undefined, false);
				continue;
			}
			if (event.type === "ready") {
				becomeReady();
				continue;
			}
			if (event.type === "usage") {
				useChanged(event);
				continue;
			}
			if (event.type === "work") {
				workChanged(event);
				continue;
			}
			if (dictation && event.type !== "user_text" && event.type !== "error") continue;
			if (event.type === "user_text" || event.type === "assistant_text") becomeReady();
			if (event.type === "user_text") {
				guard?.heard();
				// Words begun before the latest answer started are the late end of its question: they neither cut it nor move the gate.
				if (raw.start_ms < replyStartMs) {
					out.emit({ ...event, late: true });
					continue;
				}
				if (gate) gate.ownerEndMs = raw.end_ms;
				out.emit(event);
				out.emit(LISTENING);
				continue;
			}
			if (event.type === "assistant_text") {
				if (gate && (gate.ownerEndMs === null || raw.start_ms < gate.ownerEndMs)) {
					replyContinues(raw);
					continue;
				}
				if (gate) {
					clearReply();
					openGate();
				}
				if (replyTimer === null) replyStartMs = raw.start_ms;
				replyContinues(raw);
				out.emit(SPEAKING);
				out.emit(event);
				continue;
			}
			out.emit(event);
		}
	}

	function send(message) {
		if (!channel || channel.readyState !== "open") return false;
		channel.send(JSON.stringify(message));
		return true;
	}

	return {
		suspendInput: () => pauseTracks(stream),
		echoesAnnouncements: true,
		playing: () => replyTimer !== null && !gate,
		capabilities: { fullDuplex: true, bargeIn: true },
		async start({ convId, dictation: card = false }) {
			dictation = card;
			out.emit(CONNECTING);
			try {
				stream = await deps.getUserMedia(MICROPHONE);
				if (done) return release(false);
				pc = new deps.RTCPeerConnection();
				audio = new deps.Audio();
				audio.autoplay = !dictation;
				audio.muted = dictation;
				pc.ontrack = (event) => {
					audio.srcObject = event.streams[0];
				};
				for (const track of stream.getTracks()) pc.addTrack(track, stream);
				channel = pc.createDataChannel("oai-events");
				channel.onmessage = receive;
				channel.onopen = () => {
					anchorMs = deps.now();
				};
				await pc.setLocalDescription(await pc.createOffer());
				await iceGathered(pc);
				if (done) return release(false);
				const answer = await postJson(deps.fetch, "/api/live/session", { convId, vendor: "openai-live", sdp: pc.localDescription.sdp, ...(dictation ? { dictation } : {}) });
				if (done) return release(false);
				await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
				guard = sessionLimits(deps, answer.limits, end);
			} catch (error) {
				end(undefined, codeOf(error), false);
			}
		},
		async stop() {
			end("user");
		},
		interrupt() {
			if (replyTimer !== null && !gate) {
				audio.muted = true;
				gate = { ownerEndMs: null };
			}
			out.emit(INTERRUPTED);
			out.emit(LISTENING);
		},
		async sendText(text) {
			if (gate) {
				clearReply();
				openGate();
			}
			return send(openAiTypedText(text));
		},
		say(text) {
			if (!done && !dictation) send(openAiSay(text));
		},
		announce(text) {
			if (done || dictation || !send(openAiAnnouncement(text))) return false;
			if (gate) {
				clearReply();
				openGate();
			}
			return true;
		},
		toolResult(id, result) {
			if (!openAiToolResult(id, result).every(send)) out.emit({ type: "error", code: "not_connected" });
		},
	};
}

function geminiLive(deps, out) {
	let convId = null;
	let socket = null;
	let stream = null;
	let context = null;
	let node = null;
	let guard = null;
	let handle = null;
	let done = false;
	let dictation = false;
	let gated = false;
	let playing = [];
	let playAt = 0;
	const toolNames = new Map();

	function flush() {
		for (const source of playing) source.stop();
		playing = [];
		playAt = 0;
	}

	function play(base64) {
		const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
		const samples = new Int16Array(bytes.buffer, 0, bytes.length >> 1);
		const buffer = context.createBuffer(1, samples.length, GEMINI_OUTPUT_RATE);
		const channel = buffer.getChannelData(0);
		for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 32768;
		const source = context.createBufferSource();
		source.buffer = buffer;
		source.connect(context.destination);
		source.onended = () => {
			playing = playing.filter((item) => item !== source);
			if (!playing.length && !done) out.emit(LISTENING);
		};
		playAt = Math.max(playAt, context.currentTime);
		source.start(playAt);
		playAt += buffer.duration;
		playing.push(source);
		out.emit(SPEAKING);
	}

	function send(message) {
		if (!socket || socket.readyState !== SOCKET_OPEN) return false;
		socket.send(JSON.stringify(message));
		return true;
	}

	function receive(message) {
		const content = message.serverContent || {};
		const replyEnds = content.turnComplete === true || content.interrupted === true;
		let away = false;
		for (const event of mapGeminiMessage(message)) {
			if (event.type === "resume_handle") handle = event.handle;
			else if (event.type === "ready") out.emit(LISTENING);
			else if (event.type === "state") away = true;
			else if (event.type === "interrupted") {
				flush();
				if (!gated) out.emit(event);
			} else {
				if (dictation && event.type !== "user_text") continue;
				if (event.type === "user_text") {
					guard?.heard();
					gated = false;
					// The microphone is off while an answer plays, so words transcribed now were said before it.
					if (playing.length) {
						out.emit({ ...event, late: true });
						continue;
					}
				}
				if (gated && (event.type === "audio" || event.type === "assistant_text")) continue;
				if (event.type === "audio") {
					play(event.data);
					continue;
				}
				if (event.type === "tool_call") toolNames.set(event.id, event.name);
				out.emit(event);
			}
		}
		if (replyEnds) gated = false;
		if (away) reconnect();
	}

	async function open() {
		const answer = await postJson(deps.fetch, "/api/live/session", { convId, vendor: "gemini-live", ...(dictation ? { dictation } : {}) });
		if (done) return answer;
		const frame = structuredClone(answer.setup);
		if (handle) frame.setup.sessionResumption = { ...frame.setup.sessionResumption, handle };
		const joiner = answer.wsUrl.includes("?") ? "&" : "?";
		const ws = new deps.WebSocket(`${answer.wsUrl}${joiner}access_token=${encodeURIComponent(answer.token)}`);
		ws.binaryType = "arraybuffer";
		// Gemini hears from its setupComplete, not from the open socket.
		ws.onopen = () => {
			ws.send(JSON.stringify(frame));
		};
		ws.onmessage = (event) => {
			if (ws === socket) receive(JSON.parse(typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data)));
		};
		ws.onclose = () => {
			if (ws === socket && !done) reconnect();
		};
		socket = ws;
		return answer;
	}

	function reconnect() {
		out.emit(RECONNECTING);
		const old = socket;
		socket = null;
		gated = false;
		old.close();
		open().catch((error) => end(undefined, codeOf(error)));
	}

	function release() {
		if (guard) guard.clear();
		flush();
		if (socket) socket.close();
		if (node) node.disconnect();
		stopTracks(stream);
		if (context) context.close();
	}

	function end(reason, code) {
		if (done) return;
		done = true;
		release();
		if (code) out.emit({ type: "error", code });
		out.emit(ended(reason));
	}

	return {
		suspendInput: () => pauseTracks(stream),
		echoesAnnouncements: true,
		playing: () => playing.length > 0,
		capabilities: { fullDuplex: false, bargeIn: false },
		async start(options) {
			convId = options.convId;
			dictation = options.dictation === true;
			out.emit(CONNECTING);
			try {
				stream = await deps.getUserMedia(MICROPHONE);
				if (done) return release();
				context = new deps.AudioContext();
				await context.audioWorklet.addModule(PCM_URL);
				if (done) return release();
				node = new deps.AudioWorkletNode(context, PCM_PROCESSOR);
				node.port.onmessage = (event) => {
					if (playing.length || done) return;
					const pcm = floatTo16kPcm(event.data, context.sampleRate);
					send(geminiAudio(bytesToBase64(new Uint8Array(pcm.buffer))));
				};
				context.createMediaStreamSource(stream).connect(node);
				const answer = await open();
				if (done) return release();
				guard = sessionLimits(deps, answer.limits, end);
			} catch (error) {
				end(undefined, codeOf(error));
			}
		},
		async stop() {
			end("user");
		},
		interrupt() {
			flush();
			gated = true;
			send(geminiInterrupt());
			out.emit(INTERRUPTED);
		},
		async sendText(text) {
			gated = false;
			return send(geminiText(text));
		},
		say(text) {
			if (!done && !dictation && send(geminiSay(text))) gated = false;
		},
		announce(text) {
			if (done || dictation || !send(geminiAnnouncement(text))) return false;
			gated = false;
			return true;
		},
		toolResult(id, result) {
			if (!send(geminiToolResponse(id, toolNames.get(id), result))) out.emit({ type: "error", code: "not_connected" });
		},
	};
}

const FACTORIES = {
	fake,
	webspeech: webSpeech,
	"openai-live": openAiLive,
	"gemini-live": geminiLive,
	text: typedOnly,
};

export function createVendor(kind, deps) {
	const factory = FACTORIES[kind];
	if (!factory) throw new Error(`unknown vendor kind: ${kind}`);
	const listeners = new Set();
	let state = null;
	const out = {
		emit(event, repeat = false) {
			if (event.type === "state") {
				if (event.state === state && !event.reason && !repeat) return;
				state = event.state;
			}
			for (const listener of listeners) listener(event);
		},
	};
	return {
		say() {},
		echoesAnnouncements: false,
		...factory(deps, out),
		on(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}
