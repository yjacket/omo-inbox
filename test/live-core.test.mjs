import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mapGeminiMessage } from "../web/live-proto.js";
import { initialState, reduce } from "../web/live-core.js";
import * as core from "../web/live-core.js";

function types(effects) {
	return effects.map((effect) => effect.type);
}

function only(effects, type) {
	return effects.filter((effect) => effect.type === type);
}

function started(convId = "conv-1") {
	return reduce(initialState(convId), { type: "start" }).state;
}

function listening(convId = "conv-1") {
	return reduce(started(convId), { type: "vendor", event: { type: "state", state: "listening" } }).state;
}

function speakPartial(state, text) {
	return reduce(state, { type: "vendor", event: { type: "assistant_text", text, final: false } }).state;
}

test("start enters connecting and acquires the wake lock", () => {
	const { state, effects } = reduce(initialState("conv-1"), { type: "start" });
	assert.equal(state.phase, "connecting");
	assert.deepEqual(types(effects), ["wake_acquire"]);
	assert.equal(state.wake, true);
});

test("a final user_text adds one owner turn and one post_turn", () => {
	const { state, effects } = reduce(started(), {
		type: "vendor",
		event: { type: "user_text", text: "make a plan", final: true },
	});
	assert.equal(state.turns.length, 1);
	const turn = state.turns[0];
	assert.equal(turn.role, "owner");
	assert.equal(turn.via, "speech");
	assert.equal(turn.text, "make a plan");
	assert.equal(turn.final, true);
	assert.equal(only(effects, "post_turn").length, 1);
	assert.equal(state.outbox.length, 1);
	assert.equal(state.outbox[0].handled, true);
	assert.equal(state.outbox[0].stored, false);
});

test("two user_text deltas stay interim and finalize at a tick 1500 ms after the last one", () => {
	let state = reduce(started(), { type: "tick", nowMs: 1000 }).state;
	state = reduce(state, { type: "vendor", event: { type: "user_text", text: "first ", final: false } }).state;
	assert.equal(state.interim.sinceMs, 1000);
	assert.equal(state.turns.length, 0);

	state = reduce(state, { type: "tick", nowMs: 2000 }).state;
	state = reduce(state, { type: "vendor", event: { type: "user_text", text: "second", final: false } }).state;
	assert.equal(state.interim.text, "first second");
	assert.equal(state.interim.sinceMs, 2000);

	const early = reduce(state, { type: "tick", nowMs: 3499 });
	assert.equal(early.state.turns.length, 0);
	assert.equal(only(early.effects, "post_turn").length, 0);

	const late = reduce(early.state, { type: "tick", nowMs: 3500 });
	assert.equal(late.state.turns.length, 1);
	assert.equal(late.state.turns[0].role, "owner");
	assert.equal(late.state.turns[0].text, "first second");
	assert.equal(late.state.interim, null);
	const posts = only(late.effects, "post_turn");
	assert.equal(posts.length, 1);
	assert.equal(posts[0].turn.text, "first second");
});

test("a final user_text appends its text to the open interim and closes it", () => {
	let state = reduce(started(), { type: "vendor", event: { type: "user_text", text: "hello ", final: false } }).state;
	const closed = reduce(state, { type: "vendor", event: { type: "user_text", text: "world", final: true } });
	assert.equal(closed.state.turns.length, 1);
	assert.equal(closed.state.turns[0].text, "hello world");
	assert.equal(closed.state.interim, null);

	state = reduce(started(), { type: "vendor", event: { type: "user_text", text: "only interim", final: false } }).state;
	const empty = reduce(state, { type: "vendor", event: { type: "user_text", text: "", final: true } });
	assert.equal(empty.state.turns.length, 1);
	assert.equal(empty.state.turns[0].text, "only interim");
});

test("user_text during speaking barges in: speak_stop and an interrupted assistant turn", () => {
	let state = started();
	state = speakPartial(state, "Here is what I found");
	const { state: next, effects } = reduce(state, {
		type: "vendor",
		event: { type: "user_text", text: "wait", final: true },
	});
	assert.ok(types(effects).includes("speak_stop"));
	const assistant = next.turns.find((turn) => turn.role === "assistant");
	assert.equal(assistant.interrupted, true);
	assert.equal(next.turns.filter((turn) => turn.role === "owner").length, 1);
});

test("typed text during speaking appends a verbatim keyboard turn and one send_text", () => {
	let state = started();
	state = speakPartial(state, "assistant words");
	const { state: next, effects } = reduce(state, { type: "typed", text: "Stop, do this instead", turnId: "turn-k" });
	const owner = next.turns.find((turn) => turn.role === "owner");
	assert.equal(owner.text, "Stop, do this instead");
	assert.equal(owner.via, "keyboard");
	assert.equal(owner.turnId, "turn-k");
	const sends = only(effects, "send_text");
	assert.equal(sends.length, 1);
	assert.equal(sends[0].turnId, "turn-k");
	assert.equal(sends[0].text, "Stop, do this instead");
});

test("an owner text while a reply without a final is open and the phase is listening closes that reply first", () => {
	let state = speakPartial(listening(), "partial reply");
	state = reduce(state, { type: "vendor", event: { type: "state", state: "listening" } }).state;
	const { state: next, effects } = reduce(state, { type: "typed", text: "next thing", turnId: "turn-c1" });
	assert.deepEqual(next.turns.map((turn) => [turn.role, turn.final, turn.interrupted]), [["assistant", true, false], ["owner", true, false]]);
	assert.equal(types(effects).includes("speak_stop"), false);
	const after = speakPartial(next, "new reply");
	assert.equal(after.turns.length, 3);
	assert.equal(after.turns[2].role, "assistant");
	assert.equal(after.turns[2].text, "new reply");
});

test("the same owner text while the phase is speaking marks the open reply interrupted", () => {
	const state = speakPartial(listening(), "partial reply");
	const { state: next, effects } = reduce(state, { type: "typed", text: "next thing", turnId: "turn-c2" });
	assert.deepEqual(next.turns.map((turn) => [turn.role, turn.interrupted]), [["assistant", true], ["owner", false]]);
	assert.ok(types(effects).includes("speak_stop"));
	assert.equal(speakPartial(next, "new reply").turns.length, 3);
});

test("an assistant_text while an interim is open closes the owner turn first", () => {
	let state = reduce(started(), { type: "vendor", event: { type: "user_text", text: "unfinished idea", final: false } }).state;
	const { state: next, effects } = reduce(state, {
		type: "vendor",
		event: { type: "assistant_text", text: "reply", final: false },
	});
	assert.equal(next.turns.length, 2);
	assert.equal(next.turns[0].role, "owner");
	assert.equal(next.turns[0].text, "unfinished idea");
	assert.equal(next.turns[0].final, true);
	assert.equal(next.turns[1].role, "assistant");
	assert.equal(next.interim, null);
	const posts = only(effects, "post_turn");
	assert.equal(posts.length, 1);
	assert.equal(posts[0].turn.role, "owner");
});

test("a tool_call while an interim is open closes the owner turn first", () => {
	let state = reduce(started(), { type: "vendor", event: { type: "user_text", text: "half said", final: false } }).state;
	const { state: next, effects } = reduce(state, {
		type: "vendor",
		event: { type: "tool_call", id: "call-0", name: "get_brief", args: {} },
	});
	assert.equal(next.turns.length, 1);
	assert.equal(next.turns[0].role, "owner");
	assert.equal(next.turns[0].text, "half said");
	assert.equal(only(effects, "post_turn").length, 1);
	assert.equal(only(effects, "call_tool").length, 1);
});

test("the owner's sentence closed by the first words of its answer cuts nothing, and words said during the answer still do", () => {
	// GPT-Live reports speaking before the reply's first transcript, while the question is still interim.
	const asked = reduce(listening(), { type: "vendor", event: { type: "user_text", text: "무슨 결정", final: false } }).state;
	const speaking = reduce(asked, { type: "vendor", event: { type: "state", state: "speaking" } }).state;
	const { state: next, effects } = reduce(speaking, { type: "vendor", event: { type: "assistant_text", text: "확인", final: false } });
	assert.equal(types(effects).includes("speak_stop"), false);
	assert.deepEqual(next.turns.map((turn) => [turn.role, turn.text, turn.interrupted]), [["owner", "무슨 결정", false], ["assistant", "확인", false]]);
	assert.equal(next.phase, "speaking");
	const cut = reduce(next, { type: "vendor", event: { type: "user_text", text: "잠깐", final: false } });
	assert.ok(types(cut.effects).includes("speak_stop"));
	assert.equal(cut.state.turns[1].interrupted, true);
});

test("a tick or a tool call that closes the owner's sentence while its answer already plays cuts nothing", () => {
	// Gemini plays the reply's audio before its transcript.
	let asked = reduce(listening(), { type: "tick", nowMs: 1000 }).state;
	asked = reduce(asked, { type: "vendor", event: { type: "user_text", text: "팀 보여 줘", final: false } }).state;
	const speaking = reduce(asked, { type: "vendor", event: { type: "state", state: "speaking" } }).state;
	for (const event of [{ type: "tick", nowMs: 2500 }, { type: "vendor", event: { type: "tool_call", id: "call-1", name: "org_overview", args: {} } }]) {
		const { state: next, effects } = reduce(speaking, event);
		assert.equal(types(effects).includes("speak_stop"), false, event.type);
		assert.deepEqual(next.turns.map((turn) => [turn.role, turn.text]), [["owner", "팀 보여 줘"]]);
		assert.equal(next.phase, "speaking");
	}
});

test("a typed turn during reconnect waits for a sendable vendor state, then sends once", () => {
	const typed = reduce(started(), { type: "typed", text: "queued while connecting", turnId: "turn-q" });
	assert.equal(typed.state.phase, "connecting");
	assert.equal(only(typed.effects, "send_text").length, 0);
	assert.equal(only(typed.effects, "post_turn").length, 1);
	assert.equal(typed.state.outbox.length, 1);
	assert.equal(typed.state.outbox[0].handled, false);

	const connecting = reduce(typed.state, { type: "vendor", event: { type: "state", state: "connecting" } });
	assert.equal(only(connecting.effects, "send_text").length, 0);

	const live = reduce(connecting.state, { type: "vendor", event: { type: "state", state: "listening" } });
	const sends = only(live.effects, "send_text");
	assert.equal(sends.length, 1);
	assert.equal(sends[0].turnId, "turn-q");

	const again = reduce(live.state, { type: "vendor", event: { type: "state", state: "listening" } });
	assert.equal(only(again.effects, "send_text").length, 0);
});

test("a failed send_result makes the turn sent again at the next change into a sendable state", () => {
	let state = listening();
	const typed = reduce(state, { type: "typed", text: "retry me", turnId: "turn-r" });
	assert.equal(only(typed.effects, "send_text").length, 1);

	const failed = reduce(typed.state, { type: "send_result", turnId: "turn-r", ok: false });
	assert.equal(only(failed.effects, "send_text").length, 0);
	assert.equal(only(failed.effects, "persist_outbox").length, 0);
	assert.equal(failed.state.outbox.length, 1);

	const thinking = reduce(failed.state, { type: "vendor", event: { type: "state", state: "thinking" } });
	const sends = only(thinking.effects, "send_text");
	assert.equal(sends.length, 1);
	assert.equal(sends[0].turnId, "turn-r");

	const next = reduce(thinking.state, { type: "vendor", event: { type: "state", state: "speaking" } });
	assert.equal(only(next.effects, "send_text").length, 0);
});

test("network back reconnects with the same convId, keeps the turns and sends nothing on its own", () => {
	let state = started();
	state = reduce(state, { type: "vendor", event: { type: "user_text", text: "kept", final: true } }).state;
	state = reduce(state, { type: "network", state: "lost" }).state;
	const { state: next, effects } = reduce(state, { type: "network", state: "back" });
	const reconnects = only(effects, "reconnect");
	assert.equal(reconnects.length, 1);
	assert.equal(reconnects[0].convId, "conv-1");
	assert.equal(next.convId, "conv-1");
	assert.equal(next.turns.length, 1);
	assert.equal(next.turns[0].text, "kept");
	assert.equal(only(effects, "send_text").length, 0);

	const listeningAgain = reduce(next, { type: "vendor", event: { type: "state", state: "listening" } });
	assert.equal(only(listeningAgain.effects, "send_text").length, 0);
});

test("stop releases the wake lock", () => {
	const { state, effects } = reduce(started(), { type: "stop" });
	assert.deepEqual(types(effects), ["wake_release"]);
	assert.equal(state.wake, false);
	assert.equal(state.phase, "ended");
});

test("visibility visible acquires and hidden releases the wake lock, and an unknown state does nothing", () => {
	const visible = reduce(started(), { type: "visibility", state: "visible" });
	assert.ok(types(visible.effects).includes("wake_acquire"));
	const hidden = reduce(visible.state, { type: "visibility", state: "hidden" });
	assert.ok(types(hidden.effects).includes("wake_release"));
	assert.equal(hidden.state.wake, false);
	const unknown = reduce(started(), { type: "visibility" });
	assert.deepEqual(types(unknown.effects), []);
});

test("no alternative input shapes: bare vendor payloads, visible and status fallbacks do nothing", () => {
	const bare = reduce(started(), { type: "vendor", text: "bare", final: true });
	assert.deepEqual(types(bare.effects), []);
	assert.equal(bare.state.turns.length, 0);
	const nested = reduce(started(), { type: "vendor", vendor: { type: "user_text", text: "wrong slot", final: true } });
	assert.deepEqual(types(nested.effects), []);
	assert.equal(nested.state.turns.length, 0);
	const network = reduce(started(), { type: "network", status: "back" });
	assert.deepEqual(types(network.effects), []);
	const visible = reduce(started(), { type: "visibility", state: "visible" }).state;
	const fallback = reduce(visible, { type: "visibility", visible: false });
	assert.deepEqual(types(fallback.effects), []);
	assert.equal(fallback.state.wake, true);
});

test("an interrupted reply that was speaking a proposal emits heard with a ratio below 1", () => {
	let state = listening();
	state = reduce(state, {
		type: "tool_result",
		id: "call-p",
		result: { ok: true, speech: "The proposal is ready to accept.", item: { kind: "proposal", id: "p-1" } },
	}).state;
	state = speakPartial(state, "The proposal is ");
	const { effects } = reduce(state, {
		type: "vendor",
		event: { type: "user_text", text: "stop", final: true },
	});
	const heard = only(effects, "heard");
	assert.equal(heard.length, 1);
	assert.deepEqual(heard[0].item, { kind: "proposal", id: "p-1" });
	assert.ok(heard[0].ratio > 0);
	assert.ok(heard[0].ratio < 1);
});

test("a reply that spoke a reminder to its end emits heard ratio 1; a cut one is lower", () => {
	const words = "Take a break.";
	let state = listening();
	state = reduce(state, {
		type: "tool_result",
		id: "call-r",
		result: { ok: true, speech: words, item: { kind: "reminder", id: "r-1" } },
	}).state;
	state = speakPartial(state, words);
	const full = reduce(state, { type: "vendor", event: { type: "assistant_text", text: "", final: true } });
	const heardFull = only(full.effects, "heard");
	assert.equal(heardFull.length, 1);
	assert.equal(heardFull[0].item.kind, "reminder");
	assert.equal(heardFull[0].item.id, "r-1");
	assert.equal(heardFull[0].ratio, 1);

	let cutState = listening();
	cutState = reduce(cutState, {
		type: "tool_result",
		id: "call-r2",
		result: { ok: true, speech: "Take a long break now", item: { kind: "reminder", id: "r-2" } },
	}).state;
	cutState = speakPartial(cutState, "Take");
	const cut = reduce(cutState, { type: "vendor", event: { type: "interrupted" } });
	const heardCut = only(cut.effects, "heard");
	assert.equal(heardCut.length, 1);
	assert.ok(heardCut[0].ratio < 1);
});

test("a turn whose post failed is emitted again after network back, once, with the same turnId", () => {
	let state = started();
	state = reduce(state, {
		type: "vendor",
		event: { type: "user_text", text: "post me", final: true },
	}).state;
	const turnId = state.outbox[0].turn.turnId;
	const failed = reduce(state, { type: "post_result", turnId, ok: false });
	assert.equal(failed.state.outbox.length, 1);
	assert.equal(only(failed.effects, "post_turn").length, 0);

	state = reduce(failed.state, { type: "network", state: "lost" }).state;
	const back = reduce(state, { type: "network", state: "back" });
	const posts = only(back.effects, "post_turn");
	assert.equal(posts.length, 1);
	assert.equal(posts[0].turn.turnId, turnId);
	assert.ok(types(back.effects).indexOf("post_turn") < types(back.effects).indexOf("reconnect"));
});

test("a state restored with a stored outbox emits those turns first", () => {
	const outbox = [
		{
			turn: { turnId: "turn-restored", role: "owner", via: "keyboard", text: "typed before reload", final: true, interrupted: false },
			stored: false,
			handled: false,
		},
	];
	const restored = initialState("conv-r", { outbox });
	assert.equal(restored.turns.length, 1);
	const { state, effects } = reduce(restored, { type: "start" });
	const names = types(effects);
	assert.equal(names[0], "post_turn");
	assert.equal(effects[0].turn.turnId, "turn-restored");
	assert.ok(names.indexOf("post_turn") < names.indexOf("wake_acquire"));
	assert.equal(state.convId, "conv-r");
});

test("a state restored with a turn that was never answered posts it again with the same turnId", () => {
	const outbox = [
		{
			turn: { turnId: "turn-never", role: "owner", via: "speech", text: "unanswered", final: true, interrupted: false },
			stored: false,
			handled: true,
		},
	];
	const restored = initialState("conv-n", { outbox });
	const { state, effects } = reduce(restored, { type: "network", state: "back" });
	const posts = only(effects, "post_turn");
	assert.equal(posts.length, 1);
	assert.equal(posts[0].turn.turnId, "turn-never");
	assert.equal(state.outbox.length, 1);
});

test("a vendor ended with idle or limit emits no reconnect, and the next typed text restarts it", () => {
	for (const reason of ["idle", "limit"]) {
		const state = reduce(started(), { type: "vendor", event: { type: "state", state: "ended", reason } });
		assert.equal(state.state.phase, "idle");
		assert.equal(only(state.effects, "reconnect").length, 0);
		assert.equal(state.state.convId, "conv-1");

		const typed = reduce(state.state, { type: "typed", text: "start again", turnId: "turn-f" });
		const reconnects = only(typed.effects, "reconnect");
		assert.equal(reconnects.length, 1);
		assert.equal(reconnects[0].convId, "conv-1");
		assert.equal(only(typed.effects, "send_text").length, 0);
		assert.equal(typed.state.convId, "conv-1");

		const live = reduce(typed.state, { type: "vendor", event: { type: "state", state: "listening" } });
		assert.equal(only(live.effects, "send_text").length, 1);
		assert.equal(only(live.effects, "send_text")[0].turnId, "turn-f");
	}
});

test("a turn is in the outbox and persisted in the same step as its post_turn, before any post_result", () => {
	const { state, effects } = reduce(started(), {
		type: "vendor",
		event: { type: "user_text", text: "persist me", final: true },
	});
	const names = types(effects);
	assert.ok(names.includes("persist_outbox"));
	assert.ok(names.includes("post_turn"));
	assert.ok(names.indexOf("persist_outbox") < names.indexOf("post_turn"));
	assert.equal(state.outbox.length, 1);
	const turnId = state.outbox[0].turn.turnId;
	assert.equal(only(effects, "post_result").length, 0);

	const stored = reduce(state, { type: "post_result", turnId, seq: 7, ok: true });
	assert.equal(stored.state.outbox.length, 0);
	assert.equal(stored.state.turns[0].seq, 7);
	assert.ok(types(stored.effects).includes("persist_outbox"));
});

test("a typed turn whose send failed and post succeeded stays out and gets only send_text once after resume", () => {
	let state = listening();
	state = reduce(state, { type: "typed", text: "send me", turnId: "turn-h" }).state;
	const posted = reduce(state, { type: "post_result", turnId: "turn-h", seq: 3, ok: true });
	assert.equal(posted.state.outbox.length, 1);
	assert.equal(posted.state.outbox[0].stored, true);
	assert.equal(posted.state.outbox[0].handled, false);

	const unsent = reduce(posted.state, { type: "send_result", turnId: "turn-h", ok: false });
	assert.equal(unsent.state.outbox.length, 1);
	assert.equal(unsent.state.outbox[0].handled, false);

	state = reduce(unsent.state, { type: "network", state: "lost" }).state;
	const back = reduce(state, { type: "network", state: "back" });
	assert.equal(only(back.effects, "post_turn").length, 0);
	assert.equal(only(back.effects, "send_text").length, 0);

	const running = reduce(back.state, { type: "vendor", event: { type: "state", state: "listening" } });
	const sends = only(running.effects, "send_text");
	assert.equal(sends.length, 1);
	assert.equal(sends[0].turnId, "turn-h");
	assert.equal(running.state.outbox.length, 1);

	const done = reduce(running.state, { type: "send_result", turnId: "turn-h", ok: true });
	assert.equal(done.state.outbox.length, 0);
	assert.ok(types(done.effects).includes("persist_outbox"));
});

test("a final user_text carrying needsSend sends while listening and stays out until its send_result succeeds", () => {
	const sent = reduce(listening(), {
		type: "vendor",
		event: { type: "user_text", text: "deliver this", final: true, needsSend: true },
	});
	const sends = only(sent.effects, "send_text");
	assert.equal(sends.length, 1);
	const turnId = sent.state.outbox[0].turn.turnId;
	assert.equal(sends[0].turnId, turnId);
	assert.equal(sent.state.outbox.length, 1);
	assert.equal(sent.state.outbox[0].handled, false);

	const posted = reduce(sent.state, { type: "post_result", turnId, seq: 9, ok: true });
	assert.equal(posted.state.outbox.length, 1);

	const handled = reduce(posted.state, { type: "send_result", turnId, ok: true });
	assert.equal(handled.state.outbox.length, 0);
});

test("a tool call and its result emit call_tool and tool_reply", () => {
	const call = reduce(started(), {
		type: "vendor",
		event: { type: "tool_call", id: "call-1", name: "get_brief", args: {} },
	});
	assert.equal(only(call.effects, "call_tool").length, 1);
	assert.equal(call.state.pendingTools.length, 1);
	const reply = reduce(call.state, { type: "tool_result", id: "call-1", result: { ok: true } });
	assert.deepEqual(only(reply.effects, "tool_reply")[0], { type: "tool_reply", id: "call-1", result: { ok: true } });
	assert.equal(reply.state.pendingTools.length, 0);
});

test("a tool_result sets the draft, clears it with null, shows a card, sets the topic and starts the heard count", () => {
	const applied = reduce(started(), {
		type: "tool_result",
		id: "call-2",
		result: {
			ok: true,
			speech: "Hello there",
			draft: { id: "d-1", title: "Draft" },
			card: { title: "Card" },
			topic: { id: "t-1" },
			item: { kind: "report", id: "d-9" },
		},
	});
	assert.equal(applied.state.draft.id, "d-1");
	assert.equal(applied.state.cards.length, 1);
	assert.equal(applied.state.topic.id, "t-1");
	assert.equal(applied.state.speech.item.length, 11);
	const shown = only(applied.effects, "show_card");
	assert.equal(shown.length, 1);
	assert.equal(shown[0].card.title, "Card");

	const cleared = reduce(applied.state, { type: "tool_result", id: "call-3", result: { ok: true, speech: "", draft: null } });
	assert.equal(cleared.state.draft, null);

	const typedOnly = reduce(started(), { type: "typed", text: "typed turn", turnId: "turn-d" });
	assert.equal(typedOnly.state.draft, null);
});

test("the show tool's card comes from its result, once; the topic tool no longer sets the topic", () => {
	const shown = reduce(started(), {
		type: "vendor",
		event: { type: "tool_call", id: "call-4", name: "show", args: { title: "Status", lines: ["ok"] } },
	});
	assert.equal(only(shown.effects, "show_card").length, 0);
	assert.equal(shown.state.cards.length, 0);
	const result = reduce(shown.state, { type: "tool_result", id: "call-4", result: { ok: true, speech: "", card: { title: "Status", lines: ["ok"], href: null } } });
	const cards = only(result.effects, "show_card");
	assert.equal(cards.length, 1);
	assert.equal(cards[0].card.title, "Status");
	assert.equal(result.state.cards.length, 1);

	const topic = reduce(started(), {
		type: "vendor",
		event: { type: "tool_call", id: "call-5", name: "topic", args: { move: "open", title: "T" } },
	});
	assert.equal(topic.state.topic, null);
});

const T0 = 1_000_000;
const MIN = 60_000;

/** Three owner sentences heard while the vendor was not ready, each still waiting to be sent. */
function queuedSpeech(count, atMs) {
	let state = reduce(initialState("conv-s"), { type: "tick", nowMs: atMs }).state;
	state = reduce(state, { type: "start" }).state;
	for (let i = 0; i < count; i += 1) {
		state = reduce(state, { type: "vendor", event: { type: "user_text", text: `old ${i}`, final: true, needsSend: true } }).state;
	}
	return state;
}

function speechEntry(turnId, at) {
	return { turn: { turnId, role: "owner", via: "speech", text: turnId, final: true, interrupted: false, at }, stored: false, handled: false };
}

test("three speech entries 5 minutes old are marked handled, never sent, and one new utterance sends once", () => {
	const queued = queuedSpeech(3, T0);
	assert.equal(queued.outbox.filter((entry) => !entry.handled).length, 3);
	const live = reduce(queued, { type: "vendor", event: { type: "state", state: "listening" }, nowMs: T0 + 5 * MIN });
	const spoken = reduce(live.state, { type: "vendor", event: { type: "user_text", text: "new one", final: true, needsSend: true }, nowMs: T0 + 5 * MIN });
	const sends = [...only(live.effects, "send_text"), ...only(spoken.effects, "send_text")];
	assert.equal(sends.length, 1);
	assert.equal(sends[0].text, "new one");
	assert.deepEqual(spoken.state.outbox.filter((entry) => entry.turn.text.startsWith("old")).map((entry) => entry.handled), [true, true, true]);
	assert.ok(types(live.effects).includes("persist_outbox"));
});

test("a speech entry 59 s old is still sent", () => {
	const queued = queuedSpeech(1, T0);
	const live = reduce(queued, { type: "vendor", event: { type: "state", state: "listening" }, nowMs: T0 + 59_000 });
	const sends = only(live.effects, "send_text");
	assert.equal(sends.length, 1);
	assert.equal(sends[0].text, "old 0");
});

test("a queued speech entry 61 s old is marked handled and not sent", () => {
	const queued = queuedSpeech(1, T0);
	assert.equal(queued.outbox[0].handled, false);
	const live = reduce(queued, { type: "vendor", event: { type: "state", state: "listening" }, nowMs: T0 + 61_000 });
	assert.equal(only(live.effects, "send_text").length, 0);
	assert.deepEqual(live.state.outbox.map((entry) => entry.handled), [true]);
});

test("a restored outbox with three speech entries 5 minutes old sends only the new utterance", () => {
	const outbox = [speechEntry("conv-o-t1", T0), speechEntry("conv-o-t2", T0), speechEntry("conv-o-t3", T0)];
	const restored = initialState("conv-o", { outbox, nowMs: T0 + 5 * MIN });
	assert.deepEqual(restored.outbox.map((entry) => entry.handled), [true, true, true]);
	const started = reduce(restored, { type: "start" });
	const live = reduce(started.state, { type: "vendor", event: { type: "state", state: "listening" }, nowMs: T0 + 5 * MIN });
	const spoken = reduce(live.state, { type: "vendor", event: { type: "user_text", text: "new one", final: true, needsSend: true }, nowMs: T0 + 5 * MIN });
	const sends = [...only(started.effects, "send_text"), ...only(live.effects, "send_text"), ...only(spoken.effects, "send_text")];
	assert.equal(sends.length, 1);
	assert.equal(sends[0].text, "new one");
	const fresh = initialState("conv-o", { outbox: [speechEntry("conv-o-t4", T0)], nowMs: T0 + 59_000 });
	assert.equal(only(reduce(reduce(fresh, { type: "start" }).state, { type: "vendor", event: { type: "state", state: "listening" }, nowMs: T0 + 59_000 }).effects, "send_text").length, 1);
});

test("a greeting adds one final assistant turn under the given id and is not in the outbox", () => {
	const { state, effects } = reduce(listening(), { type: "greeting", text: "총괄비서입니다. 말씀하세요.", turnId: "conv-1-greet" });
	assert.deepEqual(state.turns.map((turn) => [turn.role, turn.via, turn.final, turn.turnId]), [["assistant", "greet", true, "conv-1-greet"]]);
	assert.equal(state.outbox.length, 0);
	assert.deepEqual(effects, [{ type: "say", text: "총괄비서입니다. 말씀하세요." }]);
	assert.equal(reduce(listening(), { type: "greeting", text: "" }).state.turns.length, 0);
});

const chief = {
	id: "k1", state: "answered", turnId: "chief-k1-answered", intent: "일정", say: "총괄의 답: 내일입니다.",
	card: { title: "총괄의 답", lines: ["일정", "내일입니다.", "오전입니다."], href: null },
};
const arrival = { type: "chief_item", item: chief };
const pause = { type: "vendor", event: { type: "state", state: "listening" } };
const grant = { type: "claim_result", key: "k1:answered", speak: true };
const echo = { type: "announce_result", taken: true, echoes: true };
const second = { type: "chief_item", item: { ...chief, id: "k2", turnId: "chief-k2-answered", say: "두 번째" } };

test("a chief item shows one card and one server-stored assistant turn even on redelivery", () => {
	const { state, effects } = reduce(listening(), arrival);
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [chief.card]);
	assert.deepEqual(state.turns.map(({ role, via, text, final, turnId }) => [role, via, text, final, turnId]),
		[["assistant", "chief", chief.say, true, chief.turnId]]);
	assert.deepEqual(only(effects, "post_turn"), []);
	assert.deepEqual(state.outbox, []);
	assert.deepEqual(state.known, ["k1:answered"]);
	assert.deepEqual(reduce(state, arrival), { state, effects: [] });
});

test("a late chief answer adds a card, final line and speech independent of the timeout receipt", () => {
	const timeout = {
		...chief, state: "unanswered", turnId: "chief-k1-unanswered", say: "아직 답하지 못했습니다.",
		card: { title: "총괄의 답 없음", lines: ["일정"], href: null },
	};
	const event = { type: "chief_item", item: timeout };
	const first = reduce(initialState("idle"), event).state;
	const { state, effects } = reduce(first, arrival);
	assert.deepEqual(state.cards.map(({ title }) => title), [timeout.card.title, chief.card.title]);
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [chief.card]);
	assert.deepEqual(state.turns.map(({ role, final, turnId, text }) => [role, final, turnId, text]), [
		["assistant", true, timeout.turnId, timeout.say], ["assistant", true, chief.turnId, chief.say],
	]);
	assert.deepEqual(first.known, ["k1:unanswered"]);
	assert.deepEqual(reduce(first, event), { state: first, effects: [] });
	assert.deepEqual(state.known, ["k1:unanswered", "k1:answered"]);
	assert.deepEqual(reduce(state, arrival), { state, effects: [] });
	assert.deepEqual(state.announcements.map(({ text }) => text), [timeout.say, chief.say]);
	const heard = reduce(state, { type: "chief_heard", key: "k1:unanswered" }).state;
	assert.deepEqual(heard.announcements.map(({ text }) => text), [chief.say]);
});

test("chief speech waits for a clear listening pause and retries only until taken", () => {
	const thinking = { type: "vendor", event: { type: "state", state: "thinking" } };
	const blocked = [
		initialState("idle"), speakPartial(listening(), "reply"), reduce(listening(), thinking).state,
		reduce(listening(), { type: "vendor", event: { type: "user_text", text: "wait", final: false } }).state,
		reduce(listening(), { type: "vendor", event: { type: "tool_call", id: "open" } }).state,
	];
	const offer = [{ type: "announce", key: "k1:answered", text: chief.say }];
	const request = reduce(listening(), arrival);
	assert.deepEqual(only(request.effects, "claim"), [{ type: "claim", key: grant.key }]);
	assert.deepEqual(only(request.effects, "announce"), []);
	assert.deepEqual(reduce(request.state, pause).effects, []);
	for (const state of blocked) {
		const queued = reduce(state, arrival);
		assert.deepEqual(only(queued.effects, "announce"), []);
		assert.deepEqual(only(queued.effects, "claim"), []);
		assert.deepEqual(queued.state.announcements.map(({ text }) => text), [chief.say]);
	}
	const granted = reduce(request.state, grant);
	assert.deepEqual(granted.effects, offer);
	const declined = reduce(granted.state, { type: "announce_result", taken: false });
	assert.deepEqual(declined.effects, []);
	const retry = reduce(reduce(declined.state, thinking).state, pause);
	assert.deepEqual(retry.effects, offer);
	const taken = reduce(retry.state, { type: "announce_result", taken: true });
	assert.deepEqual(only(reduce(taken.state, pause).effects, "announce"), []);
});

for (const result of [{ speak: false }, { stale: true, speak: false }]) {
	test(`a ${result.stale ? "stale" : "denied"} claim skips only its speech and releases the next item`, () => {
		const first = reduce(listening(), arrival);
		const queued = reduce(first.state, second);
		assert.deepEqual(types(queued.effects), ["show_card", "receipt"]);
		const next = reduce(queued.state, { ...grant, ...result });
		assert.deepEqual(next.effects, [{ type: "claim", key: "k2:answered" }]);
		assert.equal(next.state.cards.length, 2);
		assert.deepEqual(next.state.turns.map((turn) => turn.text), [chief.say, second.item.say]);
	});
}

test("a failed claim retries on renewal and a grant waits through the browser reply", () => {
	const failed = reduce(reduce(listening(), arrival).state, { type: "claim_result", key: grant.key, failed: true });
	assert.deepEqual(failed.effects, []);
	const retry = reduce(failed.state, { type: "inquiry_retry" });
	assert.deepEqual(retry.effects, [{ type: "claim", key: grant.key }]);
	const thinking = reduce(retry.state, { type: "vendor", event: { type: "state", state: "thinking" } });
	const granted = reduce(thinking.state, grant);
	assert.deepEqual(granted.effects, []);
	const reply = reduce(granted.state, { type: "vendor", event: { type: "assistant_text", final: true, text: "답", pendingSpeech: true } });
	assert.deepEqual(reply.effects, []);
	assert.deepEqual(reduce(reply.state, pause).effects, [{ type: "announce", key: grant.key, text: chief.say }]);
});

for (const [name, events] of [
	["disconnect", [{ type: "network", state: "lost" }, { type: "network", state: "back" }]],
	["stop after visible receipt", [{ type: "chief_heard", key: grant.key }, { type: "stop" }, { type: "start" }]],
]) {
	test(`a hidden grant survives ${name} and acknowledges only acceptance`, () => {
		const hidden = reduce(listening(), { type: "visibility", state: "hidden" });
		const request = reduce(hidden.state, arrival);
		assert.deepEqual(types(request.effects), ["show_card", "receipt", "claim"]);
		const busy = reduce(request.state, grant, false);
		assert.deepEqual(busy.effects, []);
		let state = busy.state;
		for (const event of events) {
			const next = reduce(state, event);
			assert.deepEqual(only(next.effects, "accepted"), []);
			state = next.state;
		}
		const resumed = reduce(state, pause);
		assert.deepEqual(resumed.effects, [{ type: "announce", key: grant.key, text: chief.say }]);
		assert.deepEqual(reduce(resumed.state, { type: "announce_result", taken: false }).effects, []);
		assert.deepEqual(reduce(resumed.state, echo).effects, [{ type: "accepted", key: grant.key }]);
	});
}

function paidListening() {
	return reduce(started(), { ...pause, paid: true }).state;
}

function paidTrace() {
	const page = readFileSync(new URL("../web/live.js", import.meta.url), "utf8");
	const noteTurns = new Function("state", "posted", "postTurn", "seen", "log", `
		const resumedUtterances = null;
		${page.slice(page.indexOf("function noteTurns()"), page.indexOf("function runEffect("))}
		noteTurns();
	`);
	const posted = new Set();
	const seen = new Set();
	const log = [];
	const posts = [];
	let state = paidListening();
	function step(event) {
		const out = reduce(state, event);
		state = out.state;
		noteTurns(state, posted, (turn) => posts.push(turn.text), seen, log);
		return out.effects;
	}
	function wire(serverContent) {
		return mapGeminiMessage({ serverContent })
			.flatMap((event) => step({ type: "vendor", event }));
	}
	function reply(text) {
		return wire({ outputTranscription: { text }, turnComplete: true });
	}
	function send(text) {
		const [effect] = only(step({ type: "typed", text }), "send_text");
		step({ type: "send_result", turnId: effect.turnId, ok: true });
	}
	return { step, wire, reply, send, posts, posted, log, get turns() { return state.turns; } };
}

test("a greeting said by a vendor that transcribes its speech is shown and posted once, through that transcript", () => {
	const trace = paidTrace();
	const { step, reply, posts } = trace;
	trace.posted.add("conv-1-greet");
	assert.deepEqual(only(step({ type: "greeting", text: "단비입니다.", turnId: "conv-1-greet", transcribed: true }), "say"), [{ type: "say", text: "단비입니다." }]);
	assert.deepEqual(trace.turns, []);
	reply("단비입니다.");
	assert.deepEqual(trace.turns.map((turn) => [turn.via, turn.text]), [["vendor", "단비입니다."]]);
	assert.deepEqual(posts, ["단비입니다."]);
	assert.equal(trace.log.length, 1);
});

test("a greeting from a vendor that doesn't transcribe is a turn of its own, stored by the server and said", () => {
	const trace = paidTrace();
	trace.posted.add("conv-1-greet");
	assert.deepEqual(only(trace.step({ type: "greeting", text: "단비입니다.", turnId: "conv-1-greet", transcribed: false }), "say"), [{ type: "say", text: "단비입니다." }]);
	assert.deepEqual(trace.turns.map((turn) => [turn.via, turn.turnId]), [["greet", "conv-1-greet"]]);
	assert.deepEqual(trace.posts, []);
});

test("a greeting is only shown, never said, while the vendor can't speak or anything waits to be said or answered", () => {
	const greeting = { type: "greeting", text: "말씀하세요.", turnId: "conv-1-greet", transcribed: true };
	const owed = reduce(reduce(paidListening(), { type: "typed", text: "팀이 몇 개야?" }).state, { type: "send_result", turnId: "conv-1-t1", ok: true }).state;
	const queued = reduce(paidListening(), { type: "chief_item", item: chief }).state;
	const speaking = reduce(paidListening(), { type: "vendor", event: { type: "assistant_text", text: "네", final: false }, paid: true }).state;
	const hearing = reduce(paidListening(), { type: "vendor", event: { type: "user_text", text: "저기", final: false }, paid: true }).state;
	let echoing = paidListening();
	for (const event of [arrival, grant, echo]) echoing = reduce(echoing, event).state;
	assert.equal(echoing.echoOf, chief.turnId);
	for (const [name, state, canAnnounce] of [["owed", owed, true], ["queued", queued, true], ["speaking", speaking, true], ["hearing", hearing, true], ["echoing", echoing, true], ["busy vendor", paidListening(), false]]) {
		const out = reduce(state, greeting, canAnnounce);
		assert.deepEqual([out.state.turns.at(-1).via, out.state.turns.at(-1).text], ["greet", "말씀하세요."], name);
		assert.deepEqual(only(out.effects, "say"), [], name);
		assert.equal(out.state.echoOf, state.echoOf, name);
	}
});

test("an expected echo stays expected through a tap that cut nothing and ends when its speech is cut", () => {
	let state = paidListening();
	for (const event of [arrival, grant, echo]) state = reduce(state, event).state;
	state = reduce(state, { type: "vendor", event: { type: "interrupted" }, paid: true }).state;
	assert.equal(state.echoOf, chief.turnId);
	state = reduce(state, { type: "vendor", event: { type: "assistant_text", text: "내일", final: false }, paid: true }).state;
	state = reduce(state, { type: "vendor", event: { type: "interrupted" }, paid: true }).state;
	assert.equal(state.echoOf, null);
	assert.deepEqual(only(reduce(state, second).effects, "claim"), [{ type: "claim", key: "k2:answered" }]);
});

test("in every interleaving of up to four steps a greeting is said only into a quiet talk, shown or said, and an echo ends only with its own speech or the owner", () => {
	const owes = (state) => state.repliesOwed > 0 || state.outbox.some(({ handled, turn }) => !handled && state.sendTried.includes(turn.turnId));
	const paid = (event) => ({ type: "vendor", paid: true, event });
	const openTurn = (state) => state.turns.findLast((turn) => turn.role === "assistant" && !turn.final && !turn.interrupted);
	let n = 0;
	// Each step as the page makes it; null where the step can't happen in that state.
	function make(state, kind) {
		n += 1;
		switch (kind) {
			case "greet-transcribed": return [{ type: "greeting", text: "말씀하세요.", turnId: `g${n}`, transcribed: true }, true];
			case "greet-local": return [{ type: "greeting", text: "말씀하세요.", turnId: `g${n}`, transcribed: false }, true];
			case "greet-busy-vendor": return [{ type: "greeting", text: "말씀하세요.", turnId: `g${n}`, transcribed: true }, false];
			case "typed": return [{ type: "typed", text: "질문" }, true];
			case "owner-words": return [paid({ type: "user_text", text: "저기", final: false }), true];
			case "owner-done": return [paid({ type: "user_text", text: "요", final: true }), true];
			case "reply-part": return [paid({ type: "assistant_text", text: "네", final: false }), true];
			case "reply-end": return [paid({ type: "assistant_text", text: "", final: true }), true];
			case "tap": return [paid({ type: "interrupted" }), true];
			case "chief-answer": return [{ type: "chief_item", item: { ...chief, id: `k${n}`, turnId: `chief-k${n}-answered`, say: "총괄의 답" } }, true];
			case "claim-granted": return state.claiming ? [{ type: "claim_result", key: state.claiming, speak: true }, true] : null;
			default: throw new Error(kind);
		}
	}
	const KINDS = ["greet-transcribed", "greet-local", "greet-busy-vendor", "typed", "owner-words", "owner-done", "reply-part", "reply-end", "tap", "chief-answer", "claim-granted"];
	let checked = 0;
	let echoTaps = 0;
	function walk(state, depth, path) {
		if (depth === 0) return;
		for (const kind of KINDS) {
			const made = make(state, kind);
			if (!made) continue;
			const [event, canAnnounce] = made;
			const out = reduce(state, event, canAnnounce);
			const where = [...path, kind].join(" > ");
			const said = only(out.effects, "say");
			if (event.type === "greeting") {
				const quiet = canAnnounce && state.phase === "listening" && !state.interim && !state.echoOf && !state.claiming && !state.announcements.length && !owes(state);
				assert.equal(said.length, quiet ? 1 : 0, `${where}: said only when quiet`);
				assert.equal(out.state.turns.length > state.turns.length, !quiet || !event.transcribed, `${where}: shown unless its transcript will show it`);
			} else assert.deepEqual(said, [], `${where}: only a greeting is said`);
			if (state.echoOf && kind === "tap") echoTaps += 1;
			if (state.echoOf && !out.state.echoOf && event.type === "vendor") {
				const own = event.event.type === "user_text" || (event.event.type === "assistant_text" && event.event.final) || (event.event.type === "interrupted" && Boolean(openTurn(state)?.echoOf));
				assert.ok(own, `${where}: an echo ends only with its own speech or the owner`);
			}
			checked += 1;
			// The page: a granted announcement is said and taken; a typed turn is sent.
			let next = out.state;
			for (const effect of out.effects) {
				if (effect.type === "announce") next = reduce(next, { type: "announce_result", taken: true, echoes: true }).state;
				if (effect.type === "send_text") next = reduce(next, { type: "send_result", turnId: effect.turnId, ok: true }).state;
			}
			walk(next, depth - 1, [...path, kind]);
		}
	}
	let echoing = paidListening();
	for (const event of [arrival, grant, echo]) echoing = reduce(echoing, event).state;
	const owed = reduce(reduce(paidListening(), { type: "typed", text: "팀이 몇 개야?" }).state, { type: "send_result", turnId: "conv-1-t1", ok: true }).state;
	for (const [name, start] of [["quiet", paidListening()], ["echoing", echoing], ["owed", owed]]) walk(start, 4, [name]);
	assert.ok(checked > 30000 && echoTaps > 200, `checked ${checked} steps, ${echoTaps} taps while an echo was expected`);
});

test("the use line shows the reported parts only, voice time in minutes and seconds and tokens in thousands from 1000", () => {
	assert.equal(core.usageLine({ seconds: 12 }), "음성 12초");
	assert.equal(core.usageLine({ seconds: 192, tokens: 18240, contextRatio: 0.424 }), "음성 3분 12초 · 토큰 18.2k · 맥락 42%");
	assert.equal(core.usageLine({ seconds: 60.9, tokens: 999, contextRatio: null }), "음성 1분 0초 · 토큰 999");
	assert.equal(core.usageLine({ tokens: 1000 }), "토큰 1.0k");
	assert.equal(core.usageLine({ seconds: null, tokens: null, contextRatio: 0.07 }), "맥락 7%");
});

test("a paid typed reply is posted before the chief echo is shown without reposting", () => {
	const trace = paidTrace();
	const { step, reply, posts } = trace;
	trace.send("팀이 몇 개야?");
	const item = { ...chief, say: "금요일" };
	assert.deepEqual(types(step({ type: "chief_item", item })), ["show_card", "receipt"]);
	assert.deepEqual(reply("두 개예요."), [{ type: "claim", key: grant.key }]);
	assert.deepEqual(posts, ["두 개예요."]);
	assert.deepEqual(step(grant), [{ type: "announce", key: grant.key, text: item.say }]);
	step(echo);
	reply(item.say);
	assert.equal(trace.turns.at(-1).echoOf, chief.turnId);
	assert.equal(trace.turns.at(-1).text, item.say);
	assert.deepEqual(posts, ["두 개예요."]);
});

const friday = { ...arrival, item: { ...chief, say: "금요일" } };
const nextWeek = { ...second, item: { ...second.item, say: "다음 주" } };

test("both paid replies post before the queued chief echo", () => {
	const trace = paidTrace();
	const { step, send, reply, posts } = trace;
	send("지금 몇 시야?");
	send("팀이 몇 개야?");
	assert.deepEqual(types(step(friday)), ["show_card", "receipt"]);
	assert.deepEqual(reply("두 시예요."), []);
	assert.deepEqual(reply("두 개예요."), [{ type: "claim", key: grant.key }]);
	assert.deepEqual(step(grant), [{ type: "announce", key: grant.key, text: "금요일" }]);
	step(echo);
	reply("금요일");
	assert.deepEqual(posts, ["두 시예요.", "두 개예요."]);
	assert.deepEqual(trace.turns.filter((turn) => turn.echoOf).map((turn) => [turn.text, turn.echoOf]), [["금요일", chief.turnId]]);
});

test("owner speech cancels a paid echo and each utterance gets one posted reply", () => {
	const { step, wire, reply, posts } = paidTrace();
	step(friday);
	step(grant);
	step(echo);
	wire({ inputTranscription: { text: "지금 " } });
	wire({ inputTranscription: { text: "몇 시야?" } });
	step({ type: "tick", nowMs: 1500 });
	wire({ inputTranscription: { text: "팀이 몇 개야?" } });
	step({ type: "tick", nowMs: 3000 });
	assert.deepEqual(types(step(nextWeek)), ["show_card", "receipt"]);
	assert.deepEqual(reply("두 시예요."), []);
	assert.deepEqual(reply("두 개예요."), [{ type: "claim", key: "k2:answered" }]);
	assert.deepEqual(posts, ["두 시예요.", "두 개예요."]);
});

test("vendor end closes an unfinished paid reply and clears the remaining debt", () => {
	const { step, send, wire, reply, posts } = paidTrace();
	send("지금 몇 시야?");
	send("팀이 몇 개야?");
	wire({ outputTranscription: { text: "두 시" } });
	step({ type: "vendor", event: { type: "state", state: "ended", reason: "idle" } });
	step({ type: "start" });
	step({ ...pause, paid: true });
	assert.deepEqual(only(step(friday), "claim"), [{ type: "claim", key: grant.key }]);
	step({ ...grant, speak: false });
	reply("새 대화");
	assert.deepEqual(posts, ["두 시", "새 대화"]);
});

test("stop during a paid echo keeps the next talk's reply separate", () => {
	const { step, wire, reply, posts } = paidTrace();
	step(friday);
	step(grant);
	step(echo);
	wire({ outputTranscription: { text: "금요" } });
	step({ type: "stop" });
	step({ type: "start" });
	step({ ...pause, paid: true });
	reply("새 대화");
	assert.deepEqual(posts, ["새 대화"]);
});

test("a replacement vendor cannot echo the previous paid announcement", () => {
	const { step, posts } = paidTrace();
	step(friday);
	step(grant);
	step(echo);
	step({ ...pause, paid: false });
	step({ type: "vendor", paid: false, event: { type: "assistant_text", text: "일반 답", final: true } });
	assert.deepEqual(posts, ["일반 답"]);
});

test("late owner words separate an open paid echo from the next reply without cutting audio", () => {
	const { step, wire, reply, posts } = paidTrace();
	step(friday);
	step(grant);
	step(echo);
	wire({ outputTranscription: { text: "금요" } });
	const [event] = mapGeminiMessage({ serverContent: { inputTranscription: { text: "지금 몇 시야?" } } });
	assert.deepEqual(step({ type: "vendor", event: { ...event, late: true } }), []);
	reply("두 시예요.");
	assert.deepEqual(posts, ["두 시예요."]);
});

test("unanswered paid speech holds an in-flight grant through a pause until the next talk", () => {
	const request = reduce(paidListening(), arrival);
	const [event] = mapGeminiMessage({ serverContent: { inputTranscription: { text: "질문" } } });
	const owner = reduce(request.state, { type: "vendor", event, nowMs: 1 });
	const final = reduce(owner.state, { type: "tick", nowMs: 1600 });
	const reserved = reduce(final.state, grant);
	assert.deepEqual(reserved.effects, []);
	assert.deepEqual(reduce(reserved.state, pause).effects, []);
	assert.deepEqual(reserved.state.cards, [chief.card]);
	const stopped = reduce(reserved.state, { type: "stop" });
	const restarted = reduce(stopped.state, { type: "start" });
	assert.deepEqual(reduce(restarted.state, { ...pause, paid: true }).effects, [{ type: "announce", key: grant.key, text: chief.say }]);
});

test("a paid send blocks a grant immediately but a failed send owes no reply", () => {
	const request = reduce(paidListening(), arrival);
	const typed = reduce(request.state, { type: "typed", text: "질문" });
	const [send] = only(typed.effects, "send_text");
	const reserved = reduce(typed.state, grant);
	assert.deepEqual(reserved.effects, []);
	const failed = reduce(reserved.state, { type: "send_result", turnId: send.turnId, ok: false });
	assert.deepEqual(reduce(failed.state, pause).effects, [{ type: "announce", key: grant.key, text: chief.say }]);
});

function announced() {
	return reduce(reduce(reduce(listening(), arrival).state, grant).state, echo).state;
}

test("only the next paid transcript is shown as an echo of the stored chief turn", () => {
	const partial = speakPartial(announced(), "총괄");
	const done = reduce(partial, { type: "vendor", event: { type: "assistant_text", final: true, text: "의 답" } });
	const turn = done.state.turns.at(-1);
	assert.deepEqual([turn.text, turn.via, turn.echoOf], ["총괄의 답", "chief", chief.turnId]);
	assert.equal(speakPartial(done.state, "다음").turns.at(-1).via, "vendor");
});

for (const [name, event] of [
	["owner words", { type: "vendor", event: { type: "user_text", text: "네", final: false } }],
	["typed text", { type: "typed", text: "네" }],
	["stop", { type: "stop" }],
	["vendor end", { type: "vendor", event: { type: "state", state: "ended", reason: "idle" } }],
]) {
	test(`${name} ends the paid echo expectation`, () => {
		const expecting = announced();
		assert.equal(speakPartial(expecting, "답").turns.at(-1).via, "chief");
		const after = reduce(expecting, event);
		const reply = speakPartial(reduce(after.state, pause).state, "일반 답");
		assert.equal(reply.turns.at(-1).via, "vendor");
	});
}

test("a retry waits for the complete first paid echo before offering the second", () => {
	const trace = paidTrace();
	const { step, wire, reply, posts } = trace;
	step(friday);
	assert.deepEqual(types(step(nextWeek)), ["show_card", "receipt"]);
	assert.deepEqual(step(grant), [{ type: "announce", key: grant.key, text: "금요일" }]);
	step(echo);
	assert.deepEqual(step({ type: "inquiry_retry" }), []);
	wire({ outputTranscription: { text: "금요일" } });
	assert.deepEqual(step(pause), []);
	assert.deepEqual(wire({ turnComplete: true }), [{ type: "claim", key: "k2:answered" }]);
	assert.deepEqual(step({ ...grant, key: "k2:answered" }), [{ type: "announce", key: "k2:answered", text: "다음 주" }]);
	step(echo);
	reply("다음 주");
	assert.deepEqual(trace.turns.filter((turn) => turn.echoOf).map((turn) => [turn.text, turn.echoOf]), [
		["금요일", chief.turnId], ["다음 주", second.item.turnId],
	]);
	assert.deepEqual(posts, []);
});

test("restored chief items show cards and lines without replaying speech or duplicating saved turns", () => {
	const inquiries = [{ ...chief, told: false }, { ...chief, id: "k2", told: true, turnId: "chief-k2-answered", say: "다음 답", card: { title: "둘째" } }];
	let state = initialState("resume");
	state.turns.push({ role: "assistant", via: "chief", turnId: chief.turnId, text: chief.say, final: true });
	const cards = [];
	for (const item of inquiries) {
		const restored = reduce(state, { type: "chief_item", item, restore: true });
		assert.deepEqual(only(restored.effects, "receipt"), item.told ? [] : [{ type: "receipt", key: grant.key, docketId: "k1", state: "answered" }]);
		cards.push(...only(restored.effects, "show_card").map(({ card }) => card));
		state = restored.state;
	}
	assert.deepEqual(cards, inquiries.map(({ card }) => card));
	assert.deepEqual(state.turns.map(({ text }) => text), inquiries.map(({ say }) => say));
	assert.deepEqual(state.known, ["k1:answered", "k2:answered"]);
	assert.deepEqual(state.announcements, []);
	assert.deepEqual(only(reduce(state, pause).effects, "announce"), []);
});

function openItem(id, state, n, extra = {}) {
	const launched = state === "launched";
	return {
		id,
		key: `${id}:${state}:${n}`,
		state,
		intent: `요청 ${id}`,
		createdAt: T0 + n,
		...(launched ? { launchedAt: T0 + n + 1 } : {}),
		progress: [{ n, text: `진행 ${n}`, at: T0 + n }],
		card: { title: launched ? "총괄이 하는 중" : "총괄에게 넘김", lines: [`요청 ${id}`, `진행 ${n}`], href: null, inquiry: id },
		...extra,
	};
}

test("an open item shows one card and makes no turn, receipt or announcement", () => {
	const item = openItem("o1", "queued", 0);
	const { state, effects } = reduce(listening(), { type: "chief_item", item });
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [item.card]);
	assert.deepEqual(types(effects), ["show_card"]);
	assert.deepEqual(state.cards, [item.card]);
	assert.deepEqual(state.turns, []);
	assert.deepEqual(state.announcements, []);
	assert.deepEqual(state.known, [item.key]);
});

test("a launched:2 update after launched:1 replaces the card and keeps one card for the id", () => {
	const first = openItem("o2", "launched", 1);
	const second = openItem("o2", "launched", 2);
	const startedWithFirst = reduce(listening(), { type: "chief_item", item: first });
	const { state, effects } = reduce(startedWithFirst.state, { type: "chief_item", item: second });
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [second.card]);
	assert.deepEqual(types(effects), ["show_card"]);
	assert.deepEqual(state.cards, [second.card]);
	assert.deepEqual(state.known, [first.key, second.key]);
});

test("stale open items (launched:1 after launched:2, queued:0 after launched:2) are ignored with no effects", () => {
	const launched2 = openItem("o3", "launched", 2);
	const launched1 = openItem("o3", "launched", 1);
	const pending = openItem("o3", "queued", 0);
	const first = reduce(listening(), { type: "chief_item", item: launched2 });
	assert.deepEqual(only(first.effects, "show_card").map(({ card }) => card), [launched2.card]);
	assert.deepEqual(first.state.cards, [launched2.card]);
	assert.deepEqual(first.state.known, [launched2.key]);
	for (const stale of [launched1, pending]) {
		assert.equal(first.state.known.includes(stale.key), false);
		const result = reduce(first.state, { type: "chief_item", item: stale });
		assert.deepEqual(result.effects, []);
		assert.deepEqual(result.state, first.state);
	}
});

test("a stale unanswered item after the answered item is ignored and keeps the answer card", () => {
	const timeout = {
		...chief, state: "unanswered", turnId: "chief-k1-unanswered", told: false,
		say: "아직 답하지 못했습니다.",
		card: { title: "총괄의 답 없음", lines: ["일정"], href: null, inquiry: "k1" },
	};
	const answered = reduce(listening(), arrival).state;
	assert.deepEqual(answered.cards, [chief.card]);
	assert.deepEqual(answered.announcements.map(({ key }) => key), ["k1:answered"]);
	const stale = reduce(answered, { type: "chief_item", item: timeout });
	assert.deepEqual(stale, { state: answered, effects: [] });
	assert.deepEqual(stale.state.cards, [chief.card]);
	assert.deepEqual(stale.state.announcements.map(({ key }) => key), ["k1:answered"]);
});

test("a stale unanswered item after an answered item restored from history is ignored without a receipt", () => {
	const restored = reduce(listening(), { type: "chief_item", item: { ...chief, told: false }, restore: true });
	assert.deepEqual(restored.state.cards, [chief.card]);
	assert.deepEqual(restored.state.known, ["k1:answered"]);
	const timeout = {
		...chief, state: "unanswered", turnId: "chief-k1-unanswered", told: false,
		say: "아직 답하지 못했습니다.",
		card: { title: "총괄의 답 없음", lines: ["일정"], href: null, inquiry: "k1" },
	};
	const stale = reduce(restored.state, { type: "chief_item", item: timeout });
	assert.deepEqual(stale, { state: restored.state, effects: [] });
	assert.deepEqual(restored.state.cards, [chief.card]);
	assert.deepEqual(restored.state.announcements, []);
});

test("an open item after the closed item of the same id is ignored", () => {
	const closed = { ...chief, id: "o4", key: "o4:answered", card: { ...chief.card, inquiry: "o4" } };
	const state = reduce(listening(), { type: "chief_item", item: closed }).state;
	for (const late of [openItem("o4", "queued", 0), openItem("o4", "launched", 2)]) {
		const result = reduce(state, { type: "chief_item", item: late });
		assert.deepEqual(result.effects, []);
		assert.deepEqual(result.state, state);
	}
});

test("a closed item replaces its open card and still produces the turn, receipt and announcement", () => {
	const open = openItem("o5", "launched", 1);
	const closed = { ...chief, id: "o5", key: "o5:answered", turnId: "chief-o5-answered", say: "끝났습니다.", card: { ...chief.card, inquiry: "o5" } };
	const afterOpen = reduce(listening(), { type: "chief_item", item: open });
	const { state, effects } = reduce(afterOpen.state, { type: "chief_item", item: closed });
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [closed.card]);
	assert.deepEqual(state.cards, [closed.card]);
	assert.deepEqual(state.turns.map(({ role, via, turnId, text }) => [role, via, turnId, text]), [["assistant", "chief", closed.turnId, closed.say]]);
	assert.deepEqual(only(effects, "receipt"), [{ type: "receipt", key: "o5:answered", docketId: "o5", state: "answered" }]);
	assert.deepEqual(state.announcements.map(({ key, text }) => [key, text]), [["o5:answered", closed.say]]);
});

test("a restored open item shows its card without a receipt or announcement", () => {
	const item = openItem("o6", "launched", 1);
	const { state, effects } = reduce(initialState("resume-open"), { type: "chief_item", item, restore: true });
	assert.deepEqual(only(effects, "show_card").map(({ card }) => card), [item.card]);
	assert.deepEqual(types(effects), ["show_card"]);
	assert.deepEqual(state.cards, [item.card]);
	assert.deepEqual(state.turns, []);
	assert.deepEqual(state.announcements, []);
});

test("two different open requests keep two cards", () => {
	const first = openItem("o7", "queued", 0);
	const second = openItem("o8", "launched", 1);
	let state = reduce(listening(), { type: "chief_item", item: first }).state;
	state = reduce(state, { type: "chief_item", item: second }).state;
	assert.deepEqual(state.cards, [first.card, second.card]);
});

test("a vendor never sends tool_result, so the vendor handler ignores one", () => {
	const { state, effects } = reduce(started(), {
		type: "vendor",
		event: { type: "tool_result", id: "call-6", result: { ok: true } },
	});
	assert.deepEqual(types(effects), []);
	assert.equal(state.pendingTools.length, 0);
});
