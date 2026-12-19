/* Live conversation reducer: transcripts, barge-in, resume and the outbox.
 * Browser ES module with no imports and no DOM: every event moves state and
 * returns the effects the page must carry out.
 */

const INTERIM_FINAL_MS = 1500;
const SENDABLE = new Set(["listening", "speaking", "thinking"]);
// A sentence heard this long ago is not answered any more: the owner has moved on.
const STALE_SPEECH_MS = 60000;

function textOf(value) {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

function charCount(text) {
	return [...text].length;
}

function canSend(state) {
	return SENDABLE.has(state.phase);
}

function normalizeTurn(turn) {
	const source = turn && typeof turn === "object" ? turn : {};
	return {
		seq: Number.isInteger(source.seq) ? source.seq : null,
		role: source.role === "assistant" ? "assistant" : "owner",
		via: textOf(source.via) || (source.role === "assistant" ? "vendor" : "speech"),
		text: textOf(source.text),
		final: Boolean(source.final),
		interrupted: Boolean(source.interrupted),
		turnId: textOf(source.turnId),
		at: Number.isFinite(source.at) ? source.at : null,
	};
}

function normalizeOutbox(outbox) {
	if (!Array.isArray(outbox)) return [];
	const out = [];
	for (const entry of outbox) {
		if (!entry || typeof entry !== "object" || !entry.turn || !entry.turn.turnId) continue;
		out.push({ turn: normalizeTurn(entry.turn), stored: Boolean(entry.stored), handled: Boolean(entry.handled) });
	}
	return out;
}

/** Marks the speech entries older than STALE_SPEECH_MS handled, so they are never sent; true when one changed. */
function expireStale(state) {
	if (!(state.nowMs > 0)) return false;
	let changed = false;
	for (const entry of state.outbox) {
		if (entry.handled || entry.turn.via !== "speech") continue;
		// An entry without a time was saved before this rule: it belongs to the backlog that used to be sent again.
		const at = entry.turn.at;
		if (Number.isFinite(at) && state.nowMs - at <= STALE_SPEECH_MS) continue;
		entry.handled = true;
		changed = true;
	}
	if (changed) state.outbox = state.outbox.filter((entry) => !(entry.stored && entry.handled));
	return changed;
}

export function initialState(convId, options = {}) {
	const id = textOf(convId);
	const outbox = normalizeOutbox(options && options.outbox);
	const turns = [];
	const byId = new Map();
	for (const entry of outbox) {
		if (byId.has(entry.turn.turnId)) continue;
		const turn = { ...entry.turn };
		byId.set(turn.turnId, turn);
		turns.push(turn);
	}
	const state = {
		convId: id,
		phase: "idle",
		turns,
		pendingTools: [],
		draft: null,
		interim: null,
		cards: [],
		known: [],
		announcements: [],
		claiming: null,
		echoOf: null,
		paid: false,
		repliesOwed: 0,
		topic: null,
		wake: false,
		outbox: outbox.map((entry) => ({ turn: byId.get(entry.turn.turnId), stored: entry.stored, handled: entry.handled })),
		stopped: false,
		vendorRunning: false,
		restartVendor: false,
		speech: null,
		sendTried: [],
		turnCount: turns.length,
		nowMs: Number(options && options.nowMs) || 0,
	};
	expireStale(state);
	return state;
}

function cloneState(state) {
	const turns = state.turns.map((turn) => ({ ...turn }));
	const byId = new Map();
	for (const turn of turns) byId.set(turn.turnId, turn);
	const outbox = state.outbox.map((entry) => {
		const turn = entry.turn ? byId.get(entry.turn.turnId) || { ...entry.turn } : null;
		return { turn, stored: Boolean(entry.stored), handled: Boolean(entry.handled) };
	});
	return {
		...state,
		turns,
		pendingTools: state.pendingTools.map((tool) => ({ ...tool })),
		draft: state.draft ? { ...state.draft } : null,
		interim: state.interim ? { ...state.interim } : null,
		cards: state.cards.map((card) => ({ ...card })),
		topic: state.topic ? { ...state.topic } : null,
		outbox,
		speech: state.speech ? { item: { ...state.speech.item }, spoken: state.speech.spoken } : null,
		sendTried: [...state.sendTried],
	};
}

function nextTurnId(state, given) {
	if (typeof given === "string" && given !== "") return given;
	state.turnCount += 1;
	return `${state.convId}-t${state.turnCount}`;
}

function openAssistant(state) {
	for (let i = state.turns.length - 1; i >= 0; i -= 1) {
		const turn = state.turns[i];
		if (turn.role === "assistant" && turn.final === false && turn.interrupted === false) return turn;
	}
	return null;
}

function itemLength(item) {
	if (!item) return 0;
	if (Number.isFinite(item.length) && item.length > 0) return item.length;
	return charCount(textOf(item.text));
}

function flushHeard(state, effects) {
	const speech = state.speech;
	if (!speech) return;
	const length = itemLength(speech.item);
	state.speech = null;
	if (length <= 0) return;
	const ratio = Math.min(1, speech.spoken / length);
	effects.push({ type: "heard", item: { kind: speech.item.kind, id: speech.item.id }, ratio });
}

function bargeIn(state, effects) {
	const turn = openAssistant(state);
	if (state.phase !== "speaking") {
		if (!turn) return;
		turn.final = true;
		flushHeard(state, effects);
		return;
	}
	if (turn) turn.interrupted = true;
	effects.push({ type: "speak_stop" });
	flushHeard(state, effects);
	state.phase = "listening";
}

function emitPersist(state, effects) {
	effects.push({ type: "persist_outbox", outbox: state.outbox });
}

function emitPosts(state, effects) {
	for (const entry of state.outbox) {
		if (entry.stored) continue;
		effects.push({ type: "post_turn", turn: entry.turn });
	}
}

function sendTurn(state, effects, entry) {
	if (!canSend(state)) return;
	const turnId = entry.turn.turnId;
	if (state.sendTried.includes(turnId)) return;
	state.sendTried.push(turnId);
	effects.push({ type: "send_text", turnId, text: entry.turn.text });
}

function emitSends(state, effects) {
	if (!canSend(state)) return;
	if (expireStale(state)) emitPersist(state, effects);
	for (const entry of state.outbox) {
		if (entry.handled) continue;
		sendTurn(state, effects, entry);
	}
}

function restartVendor(state, effects) {
	state.restartVendor = false;
	state.vendorRunning = false;
	state.phase = "connecting";
	effects.push({ type: "reconnect", convId: state.convId });
}

function appendOwnerTurn(state, effects, options) {
	// An owner already heard talking barged in at the first words; closing that sentence cuts nothing.
	if (!options.heard) bargeIn(state, effects);
	const turn = {
		seq: null,
		role: "owner",
		via: options.via,
		text: options.text,
		final: true,
		interrupted: false,
		turnId: nextTurnId(state, options.turnId),
		at: state.nowMs,
	};
	state.turns.push(turn);
	const entry = { turn, stored: false, handled: options.via === "speech" && !options.needsSend };
	// An open interim already blocks offers. Count the utterance once, not each transcript delta.
	if (state.paid && entry.handled) state.repliesOwed += 1;
	state.outbox.push(entry);
	emitPersist(state, effects);
	effects.push({ type: "post_turn", turn });
	if (state.restartVendor) restartVendor(state, effects);
	if (!entry.handled) sendTurn(state, effects, entry);
	return turn;
}

function finalizeInterim(state, effects, extraText, extra) {
	const interim = state.interim;
	const text = textOf(extraText);
	const needsSend = Boolean(extra && extra.needsSend);
	const turnId = extra && typeof extra.turnId === "string" ? extra.turnId : undefined;
	if (!interim) {
		if (!text) return null;
		return appendOwnerTurn(state, effects, { text, via: "speech", turnId, needsSend });
	}
	state.interim = null;
	const combined = interim.text + text;
	if (!combined) return null;
	return appendOwnerTurn(state, effects, {
		text: combined,
		via: "speech",
		turnId: interim.turnId || turnId,
		needsSend: interim.needsSend || needsSend,
		heard: true,
	});
}

function endPaidTalk(state, effects) {
	state.echoOf = null;
	if (!state.paid) return;
	if (state.interim) finalizeInterim(state, effects, "");
	const turn = openAssistant(state);
	if (turn) turn.interrupted = true;
	state.repliesOwed = 0;
}

function handleVendorState(state, effects, vendor) {
	const name = textOf(vendor.state);
	if (name === "ended") {
		endPaidTalk(state, effects);
		state.vendorRunning = false;
		state.sendTried = [];
		if (vendor.reason === "idle" || vendor.reason === "limit") {
			state.phase = "idle";
			state.restartVendor = true;
			return;
		}
		if (vendor.reason === "user" || state.stopped) {
			state.phase = "ended";
			return;
		}
		state.phase = "reconnecting";
		emitPosts(state, effects);
		effects.push({ type: "reconnect", convId: state.convId });
		return;
	}
	const running = name === "connecting" || name === "listening" || name === "speaking" || name === "thinking";
	const previous = state.phase;
	state.phase = name;
	state.vendorRunning = running;
	if (!running) return;
	if (canSend(state) && previous !== name) emitSends(state, effects);
}

function handleUserText(state, effects, vendor) {
	// Late words don't stop playback, but the next transcript can no longer be attributed to the chief.
	if (vendor.late && state.echoOf) {
		const echo = openAssistant(state);
		if (echo) echo.final = true;
	}
	state.echoOf = null;
	const text = textOf(vendor.text);
	if (vendor.final) {
		finalizeInterim(state, effects, text, { needsSend: Boolean(vendor.needsSend), turnId: vendor.turnId });
		return;
	}
	// Words the vendor heard before the answer began are no barge-in, even when their transcript comes later.
	if (!vendor.late) bargeIn(state, effects);
	if (state.interim) {
		state.interim.text += text;
		state.interim.sinceMs = state.nowMs;
		if (vendor.turnId) state.interim.turnId = textOf(vendor.turnId);
		if (vendor.needsSend) state.interim.needsSend = true;
		return;
	}
	state.interim = {
		text,
		sinceMs: state.nowMs,
		turnId: typeof vendor.turnId === "string" ? vendor.turnId : null,
		needsSend: Boolean(vendor.needsSend),
	};
}

function handleAssistantText(state, effects, vendor) {
	if (state.interim) finalizeInterim(state, effects, "");
	const text = textOf(vendor.text);
	let turn = openAssistant(state);
	if (!turn && (text || !vendor.final)) {
		turn = {
			seq: null,
			role: "assistant",
			// The page shows chief turns but never posts them back to the server.
			via: state.echoOf ? "chief" : "vendor",
			...(state.echoOf ? { echoOf: state.echoOf } : {}),
			text: "",
			final: false,
			interrupted: false,
			turnId: nextTurnId(state),
		};
		state.turns.push(turn);
	}
	if (turn) turn.text += text;
	if (state.speech) state.speech.spoken += charCount(text);
	if (vendor.final) {
		if (turn) turn.final = true;
		state.echoOf = null;
		if (state.repliesOwed > 0) state.repliesOwed -= 1;
		state.phase = "listening";
		flushHeard(state, effects);
		return;
	}
	state.phase = "speaking";
}

function handleVendor(state, effects, vendor) {
	if (!vendor || typeof vendor !== "object") return;
	switch (vendor.type) {
		case "state":
			handleVendorState(state, effects, vendor);
			return;
		case "user_text":
			handleUserText(state, effects, vendor);
			return;
		case "assistant_text":
			handleAssistantText(state, effects, vendor);
			return;
		case "tool_call": {
			if (state.interim) finalizeInterim(state, effects, "");
			const id = textOf(vendor.id);
			const name = textOf(vendor.name);
			const args = vendor.args && typeof vendor.args === "object" ? vendor.args : {};
			state.pendingTools.push({ id, name, args });
			effects.push({ type: "call_tool", id, name, args });
			return;
		}
		case "interrupted": {
			const turn = openAssistant(state);
			if (turn) {
				turn.interrupted = true;
				// A cut echo ends here; a tap that cut nothing leaves an expected echo expected.
				if (turn.echoOf) state.echoOf = null;
			}
			flushHeard(state, effects);
			state.phase = "listening";
			return;
		}
		default:
	}
}

function handleTick(state, effects, event) {
	state.nowMs = Number(event.nowMs) || 0;
	const interim = state.interim;
	if (!interim) return;
	if (state.nowMs - interim.sinceMs < INTERIM_FINAL_MS) return;
	finalizeInterim(state, effects, "");
}

function handleVisibility(state, effects, event) {
	if (event.state === "visible") {
		state.wake = true;
		effects.push({ type: "wake_acquire" });
		return;
	}
	if (event.state !== "hidden") return;
	if (state.wake) {
		state.wake = false;
		effects.push({ type: "wake_release" });
	}
}

function handleNetwork(state, effects, event) {
	if (event.state === "lost") {
		state.phase = "reconnecting";
		state.vendorRunning = false;
		state.sendTried = [];
		return;
	}
	if (event.state !== "back") return;
	state.phase = "connecting";
	state.vendorRunning = false;
	state.sendTried = [];
	if (state.stopped) return;
	emitPosts(state, effects);
	effects.push({ type: "reconnect", convId: state.convId });
}

function findEntry(state, turnId) {
	for (const entry of state.outbox) {
		if (entry.turn && entry.turn.turnId === turnId) return entry;
	}
	return null;
}

function handlePostResult(state, effects, event) {
	if (event.ok === false) return;
	const entry = findEntry(state, event.turnId);
	if (!entry) return;
	entry.stored = true;
	if (Number.isInteger(event.seq)) entry.turn.seq = event.seq;
	if (entry.handled) state.outbox = state.outbox.filter((item) => item !== entry);
	emitPersist(state, effects);
}

function handleSendResult(state, effects, event) {
	const entry = findEntry(state, event.turnId);
	if (event.ok === false) {
		state.sendTried = state.sendTried.filter((turnId) => turnId !== event.turnId);
		return;
	}
	if (!entry || entry.handled) return;
	if (state.paid && state.sendTried.includes(event.turnId)) state.repliesOwed += 1;
	entry.handled = true;
	if (entry.stored) state.outbox = state.outbox.filter((item) => item !== entry);
	emitPersist(state, effects);
}

// The greeting is said only into a quiet talk: the vendor free to speak (`canAnnounce`), nothing owed, claimed, queued or
// echoing, the owner not speaking. A vendor that transcribes its own speech shows a greeting it says through that
// transcript, which is then its reply like any other; any other greeting is a turn on the screen only, never in the
// outbox, since the server stored it.
function handleGreeting(state, effects, event, canAnnounce) {
	const text = textOf(event.text);
	if (!text) return;
	const quiet = canAnnounce && state.phase === "listening" && !state.interim && !state.echoOf && !state.claiming && !state.announcements.length && !awaitingReply(state);
	if (!quiet || !event.transcribed) {
		state.turns.push({ seq: null, role: "assistant", via: "greet", text, final: true, interrupted: false, turnId: nextTurnId(state, event.turnId) });
	}
	if (quiet) effects.push({ type: "say", text });
}

/** The line under the chip for what a paid talk reported using (README "Live voice", Use); `null` parts are left out. */
export function usageLine({ seconds = null, tokens = null, contextRatio = null }) {
	const parts = [];
	if (seconds !== null) {
		const whole = Math.floor(seconds);
		parts.push(`음성 ${whole < 60 ? `${whole}초` : `${Math.floor(whole / 60)}분 ${whole % 60}초`}`);
	}
	if (tokens !== null) parts.push(`토큰 ${tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`}`);
	if (contextRatio !== null) parts.push(`맥락 ${Math.round(contextRatio * 100)}%`);
	return parts.join(" · ");
}

export function inquiryKey({ id, state }) {
	return `${id}:${state}`;
}

function keyId(key) {
	const colon = key.indexOf(":");
	return colon === -1 ? key : key.slice(0, colon);
}

function keyRank(key) {
	if (key.endsWith(":answered")) return 2e9;
	if (key.endsWith(":unanswered")) return 1e9;
	const parts = key.split(":");
	const n = Number(parts[2]);
	if (parts[1] === "launched" && Number.isFinite(n)) return 1 + n;
	return 0;
}

function chiefItem(state, effects, { item, restore }) {
	const key = typeof item.key === "string" ? item.key : inquiryKey(item);
	if (state.known.includes(key)) return false;
	const rank = keyRank(key);
	if (state.known.some((known) => keyId(known) === item.id && keyRank(known) >= rank)) return false;
	state.known = [...state.known, key];
	const { turnId, say, card } = item;
	state.cards = state.cards.filter((existing) => existing?.inquiry !== item.id);
	state.cards.push(card);
	effects.push({ type: "show_card", card });
	if (item.state !== "answered" && item.state !== "unanswered") return false;
	if (!state.turns.some((turn) => turn.turnId === turnId)) {
		state.turns.push({ seq: null, role: "assistant", via: "chief", text: say, final: true, interrupted: false, turnId });
	}
	if (!restore || item.told === false) effects.push({ type: "receipt", key, docketId: item.id, state: item.state });
	if (restore) return false;
	state.announcements = [...state.announcements, { key, text: say, turnId }];
	return true;
}

function awaitingReply(state) {
	// A paid write can reach the channel before its send_result reaches the reducer.
	return state.paid && (state.repliesOwed > 0 || state.outbox.some(({ handled, turn }) => !handled && state.sendTried.includes(turn.turnId)));
}

function offerAnnouncement(state, effects) {
	if (state.claiming || !state.vendorRunning || state.phase !== "listening" || state.interim || state.pendingTools.length) return;
	const first = state.announcements[0];
	if (!first || state.echoOf || awaitingReply(state)) return;
	if (first.granted) {
		effects.push({ type: "announce", key: first.key, text: first.text });
		return;
	}
	state.claiming = first.key;
	effects.push({ type: "claim", key: first.key });
}

function applyToolResult(state, effects, event) {
	const result = event.result && typeof event.result === "object" ? event.result : {};
	effects.push({ type: "tool_reply", id: event.id, result: event.result });
	if (Object.prototype.hasOwnProperty.call(result, "draft")) {
		state.draft = result.draft && typeof result.draft === "object" ? { ...result.draft } : null;
	}
	if (result.card && typeof result.card === "object") {
		const decision = result.card.decision;
		const prior = decision && state.cards.find((card) => card.decision?.id === decision.id);
		if (!prior || prior.decision.revision < decision.revision) {
			if (prior) state.cards = state.cards.filter((card) => card !== prior);
			state.cards.push(result.card);
			effects.push({ type: "show_card", card: result.card });
		}
	}
	if (result.closedDecision) {
		state.cards = state.cards.filter((card) => card.decision?.id !== result.closedDecision);
		effects.push({ type: "close_decision", id: result.closedDecision });
	}
	if (result.topic && typeof result.topic === "object") {
		state.topic = { ...result.topic };
	}
	if (result.item && typeof result.item === "object") {
		state.speech = {
			item: { kind: result.item.kind, id: result.item.id, length: charCount(textOf(result.speech)) },
			spoken: 0,
		};
	}
}

export function reduce(state, event, canAnnounce = true) {
	const next = cloneState(state);
	const effects = [];
	let offer = false;
	const type = event && event.type;
	// Any event may carry the page's clock; the reducer reads no clock of its own.
	if (event && Number.isFinite(event.nowMs)) next.nowMs = event.nowMs;
	switch (type) {
		case "start":
			next.stopped = false;
			next.phase = "connecting";
			emitPosts(next, effects);
			if (next.restartVendor) restartVendor(next, effects);
			next.wake = true;
			effects.push({ type: "wake_acquire" });
			break;
		case "vendor":
			if (state.paid && event.paid === false) endPaidTalk(next, effects);
			if (event.paid !== undefined) next.paid = event.paid;
			handleVendor(next, effects, event.event);
			// Barge-in also sets listening, but the owner's own turn is not a pause.
			offer = !event.event?.pendingSpeech && event.event?.type !== "user_text" &&
				(event.event?.type === "state" || state.phase !== next.phase ||
					(next.paid && event.event?.type === "assistant_text" && event.event.final));
			break;
		case "typed":
			next.echoOf = null;
			appendOwnerTurn(next, effects, {
				text: textOf(event.text),
				via: "keyboard",
				turnId: event.turnId,
				needsSend: false,
			});
			break;
		case "tool_result":
			next.pendingTools = next.pendingTools.filter((tool) => tool.id !== event.id);
			applyToolResult(next, effects, event);
			break;
		case "tick":
			handleTick(next, effects, event);
			break;
		case "visibility":
			handleVisibility(next, effects, event);
			break;
		case "network":
			handleNetwork(next, effects, event);
			break;
		case "post_result":
			handlePostResult(next, effects, event);
			break;
		case "send_result":
			handleSendResult(next, effects, event);
			break;
		case "greeting":
			handleGreeting(next, effects, event, canAnnounce);
			break;
		case "chief_item":
			offer = chiefItem(next, effects, event);
			break;
		case "inquiry_retry":
			offer = true;
			break;
		case "claim_result":
			if (next.claiming !== event.key) break;
			next.claiming = null;
			if (event.failed) break;
			if (event.stale || event.speak !== true) next.announcements = next.announcements.filter((entry) => entry.key !== event.key);
			else next.announcements = next.announcements.map((entry) => entry.key === event.key ? { ...entry, granted: true } : entry);
			offer = true;
			break;
		case "announce_result":
			if (event.taken) {
				effects.push({ type: "accepted", key: next.announcements[0].key });
				next.echoOf = event.echoes && !awaitingReply(next) ? next.announcements[0].turnId : null;
				next.announcements = next.announcements.slice(1);
			}
			break;
		case "chief_heard":
			if (event.stale) {
				next.announcements = next.announcements.filter((entry) => entry.key !== event.key);
				offer = true;
			} else next.announcements = next.announcements.map((entry) => entry.key === event.key ? { ...entry, heard: true } : entry);
			break;
		case "stop":
			endPaidTalk(next, effects);
			next.stopped = true;
			next.phase = "ended";
			next.wake = false;
			next.vendorRunning = false;
			next.sendTried = [];
			next.interim = null;
			next.draft = null;
			effects.push({ type: "wake_release" });
			break;
		default:
	}
	if (!next.vendorRunning) {
		if (next.announcements.length) next.announcements = next.announcements.filter((entry) => entry.granted || entry.key === next.claiming || !entry.heard);
	}
	if (offer && canAnnounce) offerAnnouncement(next, effects);
	return { state: next, effects };
}
