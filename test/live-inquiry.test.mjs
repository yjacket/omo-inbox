import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { speakable } from "../src/brief.mjs";
import { createLive } from "../src/live.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const convId = "talk";
const intent = "출시 계획 검토";
const id = "k-261208-aaaaaa";
const ask = { convId, id: "call", name: "ask_chief", args: { intent } };
const answered = { id, intent, state: "answered", toldAt: null, text: "가".repeat(3000) };
// Handed over at 08:45 in the policy's +09:00, a quarter of an hour before setup()'s clock.
const unanswered = { id, intent, state: "unanswered", toldAt: null, text: null, createdAt: Date.UTC(2026, 11, 7, 23, 45) };

function setup(t, policy = DEFAULT_POLICY) {
	const { home, cleanup } = makeTmpHome("live-inquiry-");
	t.after(cleanup);
	const queried = Promise.withResolvers();
	const ctx = {
		home, ms: Date.UTC(2026, 11, 8), timers: [], commands: [], calls: [], rows: [], queried: queried.promise,
		chief: { open: [], recent: [] },
		open: { ok: true, result: { docketId: id, existing: false, state: "queued" } },
		complete: () => ({ ok: true, text: "금요일 출시입니다." }),
	};
	ctx.start = () => createLive({
		home, now: () => ctx.ms, policy: () => policy, speakable,
		org: {
			exists: () => ctx.open !== null,
			execute: async (command) => {
				ctx.commands.push(command);
				return ctx.open;
			},
			query: {
				whereAreWe: () => null,
				state: async () => ({ personas: [{ kind: "chief", model: "model" }], chief: ctx.chief }),
				inquiries: async (args) => {
					queried.resolve(args);
					return ctx.rows.slice();
				},
			},
		},
		model: { complete: async (request) => {
			ctx.calls.push(request);
			return ctx.complete();
		} },
		setTimer(fn, ms) {
			const timer = { fn, ms, cleared: false };
			ctx.timers.push(timer);
			return timer;
		},
		clearTimer(timer) {
			timer.cleared = true;
		},
	});
	ctx.live = ctx.start();
	return ctx;
}

test("ask_chief sends one owner command with the last twelve bounded final turns", async (t) => {
	const { live, commands } = setup(t);
	for (let i = 0; i < 13; i++) {
		await live.appendTurn({ convId, turnId: String(i), role: i === 12 ? "assistant" : "owner", text: i === 12 ? "🌙".repeat(400) : String(i), final: true });
	}
	await live.appendTurn({ convId, turnId: "partial", text: "partial", final: false });
	const reply = await live.tool(ask);
	assert.deepEqual(reply, { ok: true, speech: `총괄에게 넘겼습니다: ${intent}`, inquiry: { id } });
	assert.deepEqual(await live.tool(ask), reply);
	const talk = Array.from({ length: 11 }, (_, i) => ({ role: "owner", text: String(i + 1) }));
	talk.push({ role: "assistant", text: "🌙".repeat(300) });
	assert.deepEqual(commands, [{
		actor: { kind: "owner", personaId: null }, commandId: "live-talk-call", verb: "inquiry.open",
		args: { convId, intent, via: "voice", talk },
	}]);
});

test("ask_chief leaves out old turns and identifies an existing request", async (t) => {
	const ctx = setup(t);
	ctx.open.result.existing = true;
	await ctx.live.appendTurn({ convId, turnId: "old", text: "old", final: true });
	ctx.ms += 1800001;
	assert.deepEqual(await ctx.live.tool(ask), { ok: true, speech: `이미 총괄에게 넘긴 요청입니다: ${intent}`, inquiry: { id } });
	assert.deepEqual(ctx.commands[0].args.talk, []);
});

test("ask_chief speaks the reason for each refusal", async (t) => {
	const ctx = setup(t);
	for (const [code, speech] of Object.entries({
		no_chief: "총괄이 없습니다.",
		paused: "팀이 멈춰 있어 총괄에게 넘길 수 없습니다.",
		chief_budget: "총괄의 예산이 다 차서 넘길 수 없습니다.",
		inquiry_limit: "총괄이 처리 중인 요청이 세 건이라 더 넘길 수 없습니다.",
		bad_inquiry: "처리하지 못했습니다.",
		org_off: "팀이 아직 없습니다.",
	})) {
		ctx.open = code === "org_off" ? null : { ok: false, code };
		assert.deepEqual(await ctx.live.tool({ ...ask, id: code }), { ok: false, code, speech });
	}
});

test("chief_status keeps all requests beyond the speech limit and refuses without an organization", async (t) => {
	const ctx = setup(t);
	const first = "가".repeat(200);
	const second = "나".repeat(200);
	ctx.chief.open.push(
		{ state: "queued", kind: "inquiry", intent: first, createdAt: ctx.ms - 120000 },
		{ state: "launched", kind: "inquiry", intent: second, launchedAt: ctx.ms - 60000 },
	);
	ctx.chief.recent.push({ state: "answered", intent, at: ctx.ms }, { state: "unanswered", reason: "silent", intent: "예산", at: ctx.ms - 60000 });
	const status = { convId, name: "chief_status", id: "on" };
	const { ok, lines, speech } = await ctx.live.tool(status);
	assert.equal(ok, true);
	assert.deepEqual(lines, [
		"본 세션 모델: model", `기다리는 일: 요청 "${first}" (2분째)`, `하는 일: 요청 "${second}" (1분째)`,
		`끝난 요청: "${intent}" 답함 (0분 전)`, "끝난 요청: \"예산\" 답하지 못함, 10분 동안 소식 없음 (1분 전)",
	]);
	assert.ok(speech.includes(`기다리는 일: 요청 "${first}" (2분째)`));
	assert.ok(speech.length <= DEFAULT_POLICY.voice.maxChars);
	ctx.open = null;
	assert.deepEqual(await ctx.live.tool({ ...status, id: "off" }), { ok: false, code: "org_off", speech: "팀이 아직 없습니다." });
});

test("chief_status ends with the talk's newest answer of the last day, also after the resume window", async (t) => {
	const ctx = setup(t);
	const status = (n) => ctx.live.tool({ convId, name: "chief_status", id: `s${n}` });
	// Answered at 08:20 in +09:00, 40 minutes before the clock; an older one, one of the day before and an unanswered one are not it.
	ctx.rows.push(
		{ ...answered, answeredAt: ctx.ms - 40 * 60000, text: "금요일에 출시합니다.\n근거: 일정표" },
		{ ...answered, id: "k-261207-bbbbbb", answeredAt: ctx.ms - 50 * 60000, text: "이전 답" },
		{ ...answered, id: "k-261207-cccccc", answeredAt: ctx.ms - 25 * 3600000, text: "어제 답" },
		{ ...unanswered, id: "k-261207-dddddd" },
	);
	assert.deepEqual((await status(1)).lines.slice(-2), ["하는 일: 없음", "마지막 답 (08:20): 금요일에 출시합니다."]);
	// Once its short answer is made, that is what the line holds, without its "총괄의 답: ".
	await ctx.live.inquiries({ convId, known: [] });
	assert.equal((await status(2)).lines.at(-1), "마지막 답 (08:20): 금요일 출시입니다.");
	ctx.rows.splice(0, 2);
	assert.equal((await status(3)).lines.at(-1), "하는 일: 없음");
});

test("a bad conversation id rejects before registering a hold or timer", async (t) => {
	const ctx = setup(t);
	await assert.rejects(ctx.live.inquiries({ convId: "../bad" }), { code: "bad_conv" });
	assert.deepEqual(await ctx.live.inquiriesChanged(), []);
	assert.deepEqual(ctx.timers, []);
});

test("open and heard inquiries stay pending until the watch timeout", async (t) => {
	const ctx = setup(t);
	ctx.rows.push({ ...answered, toldAt: ctx.ms }, { ...unanswered, state: "launched", progress: [] });
	const pending = ctx.live.inquiries({ convId, known: [`${id}:launched:0`] });
	assert.deepEqual(await ctx.queried, { convId });
	await ctx.live.inquiriesChanged();
	assert.equal(await Promise.race([pending, "pending"]), "pending");
	assert.equal(ctx.timers[0].ms, 25000);
	ctx.timers[0].fn();
	assert.deepEqual(await pending, { items: [] });
});

test("a known untold answer waits through notifications until timeout without shortening or recording again", async (t) => {
	const ctx = setup(t);
	ctx.rows.push({ ...answered, text: "금요일" });
	const key = `${id}:answered`;
	const first = await ctx.live.inquiries({ convId });
	assert.equal(first.items[0].id, id);
	const pending = ctx.live.inquiries({ convId, known: [key] });
	await ctx.live.inquiriesChanged();
	assert.equal(await Promise.race([pending, "pending"]), "pending");
	ctx.timers.at(-1).fn();
	assert.deepEqual(await pending, { items: [] });
	for (const known of [[], key, [key, null], [key, "invalid"]]) {
		assert.deepEqual(await ctx.live.inquiries({ convId, known }), first);
	}
	assert.equal(ctx.calls.length, 1);
	assert.equal((await ctx.live.conversation(convId)).turns.length, 1);
});

test("an answer wakes the page and is shortened and recorded once across retries and restart", async (t) => {
	const ctx = setup(t);
	ctx.complete = () => ({ ok: true, text: `금요일입니다. ${"나".repeat(400)}. 셋.` });
	const pending = ctx.live.inquiries({ convId });
	await ctx.queried;
	ctx.rows.push(answered);
	ctx.live.inquiriesChanged();
	const second = ctx.live.inquiries({ convId });
	const response = await pending;
	const say = speakable(`총괄의 답: 금요일입니다. ${"나".repeat(400)}`, DEFAULT_POLICY.voice.maxChars);
	const card = { title: "총괄의 답", lines: [intent, answered.text], href: null, inquiry: id };
	assert.deepEqual(response.items, [{ id, key: `${id}:answered`, intent, state: "answered", turnId: `chief-${id}-answered`, say, card }]);
	assert.deepEqual(await second, response);
	ctx.live.close();
	const restarted = ctx.start();
	assert.deepEqual(await restarted.inquiries({ convId }), response);
	assert.equal(ctx.calls.length, 1);
	assert.ok(ctx.calls[0].prompt.includes(answered.text));
	const view = await restarted.conversation(convId);
	assert.deepEqual(view.inquiries, [{ ...response.items[0], told: false }]);
	assert.deepEqual(view.turns.map(({ turnId, role, via, text, final }) => [turnId, role, via, text, final]), [[`chief-${id}-answered`, "assistant", "chief", say, true]]);
});

test("a recorded chief turn repairs a missing card without shortening again", async (t) => {
	const ctx = setup(t);
	const say = "총괄의 답: 목요일입니다.";
	const turnId = `chief-${id}-answered`;
	await ctx.live.appendTurn({ convId, turnId, role: "assistant", via: "chief", text: say, final: true });
	ctx.live.close();
	ctx.rows.push(answered);
	const restarted = ctx.start();
	const { items } = await restarted.inquiries({ convId });
	assert.equal(items[0].say, say);
	assert.equal(ctx.calls.length, 0);
	const view = await restarted.conversation(convId);
	assert.deepEqual(view.inquiries.map((item) => [item.turnId, item.say, item.card.lines]), [[turnId, say, [intent, answered.text]]]);
	assert.deepEqual(view.turns.map((turn) => turn.text), [say]);
});

test("racing deliveries share one shortening without blocking an owner turn", async (t) => {
	const ctx = setup(t);
	const started = Promise.withResolvers();
	const reply = Promise.withResolvers();
	ctx.complete = () => {
		started.resolve();
		return reply.promise;
	};
	ctx.rows.push(answered);
	const first = ctx.live.inquiries({ convId });
	await started.promise;
	const second = ctx.live.inquiries({ convId });
	const changed = ctx.live.inquiriesChanged();
	const owner = ctx.live.appendTurn({ convId, turnId: "next", role: "owner", text: "계속", final: true });
	const beforeReply = await Promise.race([owner, new Promise((resolve) => setImmediate(resolve, "blocked"))]);
	reply.resolve({ ok: true, text: "금요일입니다." });
	await changed;
	assert.equal(beforeReply.seq, 1);
	assert.equal(ctx.calls.length, 1);
	assert.deepEqual(await first, await second);
	assert.deepEqual((await ctx.live.conversation(convId)).turns.map(({ role }) => role), ["owner", "assistant"]);
});

test("throwing or empty shortening falls back to shaped speech and keeps full cards oldest first", async (t) => {
	const ctx = setup(t);
	const text = "하나.\r\n \r\n둘. 셋.";
	ctx.rows.push({ ...answered, id: "new", text }, { ...answered, text });
	ctx.complete = () => {
		if (ctx.calls.length === 1) throw new Error("offline");
		return { ok: true, text: " " };
	};
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(ctx.calls.length, 2);
	assert.deepEqual(items.map((item) => item.say), ["총괄의 답: 하나. 둘.", "총괄의 답: 하나. 둘."]);
	for (const item of items) assert.deepEqual(item.card.lines, [intent, "하나.", "둘. 셋."]);
	assert.deepEqual((await ctx.live.conversation(convId)).inquiries.map((item) => item.id), [id, "new"]);
});

test("the answer label survives the voice question limit", async (t) => {
	const ctx = setup(t);
	ctx.rows.push(answered);
	ctx.complete = () => ({ ok: true, text: "언제요? 금요일인가요?" });
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(items[0].say, "총괄의 답: 금요일인가요?");
});

test("a restored timeout does not inherit the late answer's receipt, and missing rows need no receipt", async (t) => {
	const ctx = setup(t);
	ctx.rows.push(unanswered);
	await ctx.live.inquiries({ convId });
	const told = async () => (await ctx.live.conversation(convId)).inquiries[0].told;
	ctx.rows[0] = { ...answered, toldAt: ctx.ms };
	assert.equal(await told(), false);
	ctx.rows.pop();
	assert.equal(await told(), true);
	ctx.open = null;
	ctx.rows.push(unanswered);
	assert.equal(await told(), true);
});

test("a late answer wakes a page holding the timeout and records both assistant turns but only the latest item", async (t) => {
	const ctx = setup(t);
	ctx.rows.push(unanswered);
	const first = await ctx.live.inquiries({ convId });
	assert.deepEqual(first.items, [{
		id, key: `${id}:unanswered`, intent, state: "unanswered", turnId: `chief-${id}-unanswered`, say: "8시 45분에 넘긴 요청에 총괄이 아직 답하지 못했고, 진행 보고는 없었습니다.",
		card: { title: "총괄의 답 없음", lines: [intent, "10분 동안 소식 없음"], href: null, inquiry: id },
	}]);
	assert.equal(ctx.calls.length, 0);
	const pending = ctx.live.inquiries({ convId, known: [`${id}:unanswered`] });
	await ctx.live.inquiriesChanged();
	assert.equal(await Promise.race([pending, "pending"]), "pending");
	ctx.rows[0] = answered;
	await ctx.live.inquiriesChanged();
	const late = await pending;
	assert.equal(late.items[0].state, "answered");
	assert.equal(late.items[0].turnId, `chief-${id}-answered`);
	assert.equal(late.items[0].say, "총괄의 답: 금요일 출시입니다.");
	assert.equal(ctx.calls.length, 1);
	const view = await ctx.live.conversation(convId);
	assert.deepEqual(view.inquiries, [{ ...late.items[0], told: false }]);
	assert.deepEqual(view.turns.map(({ turnId, role, text, final }) => [turnId, role, text, final]), [
		[`chief-${id}-unanswered`, "assistant", first.items[0].say, true],
		[`chief-${id}-answered`, "assistant", late.items[0].say, true],
	]);
});

test("close releases a held inquiry request and clears its timer", async (t) => {
	const ctx = setup(t);
	const held = ctx.live.inquiries({ convId });
	await ctx.queried;
	ctx.live.close();
	assert.deepEqual(await held, { items: [] });
	assert.equal(ctx.timers[0].cleared, true);
});

test("open requests come back oldest first as cards and never call the model or touch the log", async (t) => {
	const ctx = setup(t, { ...DEFAULT_POLICY, tz: "+09:00" });
	const progress = [
		{ n: 1, text: "조사 중", at: Date.UTC(2026, 11, 8, 0, 5) },
		{ n: 2, text: "정리 중", at: Date.UTC(2026, 11, 8, 0, 9) },
	];
	const queued = { id: "k-1", intent: "하나", state: "queued", createdAt: ctx.ms, launchedAt: null, progress: [], toldAt: null, text: null };
	const launched = { id: "k-2", intent: "둘", state: "launched", createdAt: ctx.ms + 1, launchedAt: ctx.ms + 2, progress, toldAt: null, text: null };
	ctx.rows.push(launched, queued);
	const { items } = await ctx.live.inquiries({ convId });
	assert.deepEqual(items, [
		{ id: "k-1", key: "k-1:queued:0", state: "queued", intent: "하나", createdAt: ctx.ms, launchedAt: null, progress: [],
			card: { title: "총괄에게 넘김", lines: ["하나"], href: null, inquiry: "k-1" } },
		{ id: "k-2", key: "k-2:launched:2", state: "launched", intent: "둘", createdAt: ctx.ms + 1, launchedAt: ctx.ms + 2, progress,
			card: { title: "총괄이 하는 중", lines: ["둘", "09:05 조사 중", "09:09 정리 중"], href: null, inquiry: "k-2" } },
	]);
	assert.equal(ctx.calls.length, 0);
	assert.deepEqual((await ctx.live.conversation(convId)).turns, []);
});

test("known open keys hold the request and an invalid known list falls back to empty", async (t) => {
	const ctx = setup(t, { ...DEFAULT_POLICY, tz: "+09:00" });
	const row = { id: "k-1", intent, state: "launched", createdAt: ctx.ms, launchedAt: ctx.ms, progress: [{ n: 3, text: "중", at: ctx.ms }], toldAt: null, text: null };
	ctx.rows.push(row);
	assert.deepEqual(await ctx.live.inquiries({ convId, known: ["k-1:launched:abc"] }), { items: [{
		id: "k-1", key: "k-1:launched:3", state: "launched", intent, createdAt: ctx.ms, launchedAt: ctx.ms, progress: row.progress,
		card: { title: "총괄이 하는 중", lines: [intent, "09:00 중"], href: null, inquiry: "k-1" },
	}] });
	const pending = ctx.live.inquiries({ convId, known: ["k-1:launched:3", "k-1:answered"] });
	await ctx.live.inquiriesChanged();
	assert.equal(await Promise.race([pending, "pending"]), "pending");
	ctx.timers.at(-1).fn();
	assert.deepEqual(await pending, { items: [] });
});

test("history appends current open rows after stored closed items", async (t) => {
	const ctx = setup(t);
	ctx.rows.push(answered);
	await ctx.live.inquiries({ convId });
	const open = { id: "k-2", intent: "다음", state: "launched", createdAt: ctx.ms + 1, launchedAt: ctx.ms + 2, progress: [], toldAt: null, text: null };
	ctx.rows.push(open);
	const view = await ctx.live.conversation(convId);
	assert.deepEqual(view.inquiries.map((item) => [item.id, item.key, item.told, item.card.inquiry]), [
		[id, `${id}:answered`, false, id],
		["k-2", "k-2:launched:0", undefined, "k-2"],
	]);
	assert.deepEqual(view.inquiries[1], {
		id: "k-2", key: "k-2:launched:0", state: "launched", intent: "다음", createdAt: ctx.ms + 1, launchedAt: ctx.ms + 2, progress: [],
		card: { title: "총괄이 하는 중", lines: ["다음"], href: null, inquiry: "k-2" },
	});
	ctx.open = null;
	assert.deepEqual((await ctx.live.conversation(convId)).inquiries.map((item) => item.id), [id]);
});

test("unanswered speech names the hand-over time, the reason and how far it got, and the card keeps the request and the last progress", async (t) => {
	const ctx = setup(t);
	const MIN = 60000;
	const reported = (n, at) => [{ n: n - 1, text: "일정표 읽기", at: at - MIN }, { n, text: "자료 확인", at }];
	ctx.rows.push(
		{ id: "a", intent, state: "unanswered", toldAt: null, text: null, reason: "overdue", progress: reported(7, ctx.ms - 3 * MIN), createdAt: Date.UTC(2026, 11, 7, 23, 30) },
		{ id: "b", intent, state: "unanswered", toldAt: null, text: null, reason: "ended", progress: reported(2, ctx.ms - 59999), createdAt: Date.UTC(2026, 11, 7, 23, 0) },
		{ id: "c", intent, state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [], createdAt: Date.UTC(2026, 11, 7, 23, 52) },
	);
	const { items } = await ctx.live.inquiries({ convId });
	const byId = new Map(items.map((item) => [item.id, item]));
	assert.equal(byId.get("a").say, "8시 30분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고, 진행 보고는 7번, 마지막은 3분 전입니다.");
	assert.deepEqual(byId.get("a").card, { title: "총괄의 답 없음", lines: [intent, "30분 넘김", "마지막 진행: 자료 확인"], href: null, inquiry: "a" });
	assert.equal(byId.get("b").say, "8시에 넘긴 요청은 총괄 세션이 답 없이 끝났고, 진행 보고는 2번, 마지막은 방금입니다.");
	assert.deepEqual(byId.get("b").card.lines, [intent, "세션이 답 없이 끝남", "마지막 진행: 자료 확인"]);
	assert.equal(byId.get("c").say, "8시 52분에 넘긴 요청에 총괄이 아직 답하지 못했고, 진행 보고는 없었습니다.");
	assert.deepEqual(byId.get("c").card.lines, [intent, "10분 동안 소식 없음"]);
	assert.equal(byId.get("c").key, "c:unanswered");
});

test("answered speech drops evidence lines while the card keeps the whole answer", async (t) => {
	const ctx = setup(t);
	const text = "금요일입니다.\n근거: 커밋 abc\n  근거 : 다른\n둘째 줄";
	ctx.rows.push({ ...answered, text });
	ctx.complete = () => ({ ok: true, text: "금요일입니다." });
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(ctx.calls[0].prompt, "금요일입니다.\n둘째 줄");
	assert.equal(items[0].say, "총괄의 답: 금요일입니다.");
	assert.deepEqual(items[0].card.lines, [intent, "금요일입니다.", "근거: 커밋 abc", "  근거 : 다른", "둘째 줄"]);
});

test("an answer that is only evidence lines points to the card without calling the model", async (t) => {
	const ctx = setup(t);
	const text = "근거: 하나\n \n근거: 둘";
	ctx.rows.push({ ...answered, text });
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(ctx.calls.length, 0);
	assert.equal(items[0].say, "총괄의 답이 카드에 있습니다.");
	assert.deepEqual(items[0].card.lines, [intent, "근거: 하나", "근거: 둘"]);
});

test("a failing shortening model falls back to the answer without evidence lines", async (t) => {
	const ctx = setup(t);
	const text = "금요일입니다.\n근거: 커밋 abc\n둘째 줄";
	ctx.rows.push({ ...answered, text });
	ctx.complete = () => {
		throw new Error("offline");
	};
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(ctx.calls.length, 1);
	assert.equal(items[0].say, "총괄의 답: 금요일입니다. 둘째 줄");
	assert.deepEqual(items[0].card.lines, [intent, "금요일입니다.", "근거: 커밋 abc", "둘째 줄"]);
});

test("an unheard timeout saved by an older build is said again from the row, and its stored card regains the request id", async (t) => {
	const ctx = setup(t);
	const stored = {
		state: "unanswered", intent, say: `총괄이 아직 답하지 못했습니다: ${intent}`,
		card: { title: "총괄의 답 없음", lines: [intent, "10분 동안 소식 없음"], href: null },
	};
	const dir = path.join(ctx.home, "data", "live", convId);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ inquiries: { [id]: stored } }));
	ctx.rows.push(unanswered);
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(items[0].say, "8시 45분에 넘긴 요청에 총괄이 아직 답하지 못했고, 진행 보고는 없었습니다.");
	assert.deepEqual(items[0].card, { ...stored.card, inquiry: id });
	const view = await ctx.live.conversation(convId);
	assert.equal(view.inquiries[0].card.inquiry, id);
});

test("an unheard timeout whose sentence only the log holds is said from the row, and no second turn is written", async (t) => {
	const ctx = setup(t);
	await ctx.live.appendTurn({ convId, turnId: `chief-${id}-unanswered`, role: "assistant", text: `총괄이 아직 답하지 못했습니다: ${intent}`, final: true });
	ctx.rows.push(unanswered);
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(items[0].say, "8시 45분에 넘긴 요청에 총괄이 아직 답하지 못했고, 진행 보고는 없었습니다.");
	const view = await ctx.live.conversation(convId);
	assert.equal(view.turns.filter(({ turnId }) => turnId === `chief-${id}-unanswered`).length, 1);
});

test("a timeout delivered again before anyone heard it says the progress age at the new delivery", async (t) => {
	const ctx = setup(t);
	ctx.rows.push({ ...unanswered, reason: "overdue", progress: [{ n: 7, text: "자료 확인", at: ctx.ms - 59999 }] });
	const first = await ctx.live.inquiries({ convId });
	assert.equal(first.items[0].say, "8시 45분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고, 진행 보고는 7번, 마지막은 방금입니다.");
	ctx.ms += 120001;
	const again = await ctx.live.inquiries({ convId, known: [] });
	assert.equal(again.items[0].say, "8시 45분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고, 진행 보고는 7번, 마지막은 3분 전입니다.");
	assert.equal(again.items[0].turnId, first.items[0].turnId);
	const view = await ctx.live.conversation(convId);
	assert.equal(view.turns.filter(({ turnId }) => turnId === `chief-${id}-unanswered`).length, 1);
});

test("seeded requests and progress lines never reach the unanswered line: it says the time, the reason and the count in one fixed form", async (t) => {
	let seed = 4401;
	const draw = (n) => {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	const PIECES = ["자료", "LEAK", "https://example.invalid/LEAK", "/srv/LEAK", "C:\\LEAK", "`LEAK`", "k-261208-aaaaaa", "비밀번호: LEAK", "출시?", "**", "3.5배", "𠮷田", "👍🏽"];
	const text = () => Array.from({ length: 1 + draw(8) }, () => PIECES[draw(PIECES.length)]).join(draw(2) ? " " : "");
	const FORM = /^(\d{1,2})시(?: (\d{1,2})분)?에 넘긴 요청(?:에 총괄이 아직 답하지 못했고|에 총괄이 30분 안에 답하지 못했고|은 총괄 세션이 답 없이 끝났고), (?:진행 보고는 없었습니다|진행 보고는 (\d+)번, 마지막은 (?:방금|(\d+)분 전)입니다)\.$/;
	const HEAD = { silent: "에 총괄이 아직", overdue: "에 총괄이 30분 안에", ended: "은 총괄 세션이" };
	for (const tz of ["+09:00", "+00:00", "-05:30"]) {
		const ctx = setup(t, { ...DEFAULT_POLICY, tz });
		const runs = [];
		for (let run = 0; run < 60; run++) {
			const createdAt = ctx.ms - (1 + draw(30)) * 60000 - draw(60000);
			const count = draw(4) ? 1 + draw(9) : 0;
			const lastAt = ctx.ms - draw(20 * 60000);
			const progress = count ? [{ n: count, text: text(), at: lastAt }] : [];
			const reason = Object.keys(HEAD)[draw(3)];
			const row = { id: `k${run}`, intent: text(), state: "unanswered", toldAt: null, text: null, reason, progress, createdAt };
			runs.push(row);
			ctx.rows.push(row);
		}
		const { items } = await ctx.live.inquiries({ convId });
		const byId = new Map(items.map((item) => [item.id, item]));
		const offset = { "+09:00": 540, "+00:00": 0, "-05:30": -330 }[tz] * 60000;
		for (const { id: rowId, intent: request, reason, progress, createdAt } of runs) {
			const { say, card } = byId.get(rowId);
			const where = `${tz} ${rowId}: ${say}`;
			const form = FORM.exec(say);
			assert.ok(form && say.includes(HEAD[reason]), where);
			const local = new Date(createdAt + offset);
			assert.deepEqual([Number(form[1]), Number(form[2] ?? 0)], [local.getUTCHours(), local.getUTCMinutes()], where);
			assert.equal(form[2] === undefined, local.getUTCMinutes() === 0, where);
			if (progress.length) {
				assert.equal(Number(form[3]), progress[0].n, where);
				const minutes = Math.floor((ctx.ms - progress[0].at) / 60000);
				assert.equal(form[4] === undefined ? 0 : Number(form[4]), minutes, where);
				assert.equal(form[4] === undefined, minutes < 1, where);
			} else assert.equal(form[3], undefined, where);
			assert.deepEqual(card.lines, [request, card.lines[1], ...(progress.length ? [`마지막 진행: ${progress[0].text}`] : [])], where);
		}
	}
});

test("evidence after any line end stays out of the model and the fallback speech, and the card keeps every line", async (t) => {
	for (const end of ["\n", "\r\n", "\r", "\v", "\f", "\u0085", "\u2028", "\u2029"]) {
		const ctx = setup(t);
		ctx.complete = () => ({ ok: false });
		ctx.rows.push({ ...answered, text: `금요일${end}근거: SECRET-FILE` });
		const { items } = await ctx.live.inquiries({ convId });
		assert.equal(ctx.calls[0].prompt, "금요일", JSON.stringify(end));
		assert.equal(items[0].say, "총괄의 답: 금요일");
		assert.deepEqual(items[0].card.lines, [intent, "금요일", "근거: SECRET-FILE"]);
	}
});

test("a failed shortening says the answer through the usual speech rules, never a cut id or a link tail", async (t) => {
	for (const [text, check] of [
		[`${"k-261208-aaaaaa ".repeat(19)}완료`, (say) => say.startsWith("총괄의 답: 완료")],
		[`${"가".repeat(254)} k-261208-aaaaaa 완료`, (say) => !say.includes("k-261208")],
		// The id inside the link is something left unsaid, so the screen pointer follows, as on main.
		["확인 https://intranet/k-261208-aaaaaa/record?token=LEAK 완료", (say) => say === "총괄의 답: 확인 완료 나머지는 화면에서 보세요."],
		[`안내 k-261208-aaaaaa ${"𠮷".repeat(130)}`, (say) => say.isWellFormed() && !say.includes("k-261208")],
	]) {
		const ctx = setup(t);
		ctx.complete = () => ({ ok: false });
		ctx.rows.push({ ...answered, text });
		const { items: [item] } = await ctx.live.inquiries({ convId });
		assert.ok(check(item.say) && !/LEAK|k-261208-/.test(item.say), item.say);
	}
});

test("a renewed watch that shares a preparation still waiting behind the owner's turn says the age at its own delivery", async (t) => {
	const ctx = setup(t);
	ctx.rows.push({ ...unanswered, reason: "overdue", progress: [{ n: 7, text: "자료 확인", at: ctx.ms - 55000 }] });
	// A hand-over still waiting on the organization holds this conversation's queue, as an owner turn would.
	const started = Promise.withResolvers();
	const handed = Promise.withResolvers();
	ctx.open = { then(resolve, reject) {
		started.resolve();
		handed.promise.then(resolve, reject);
	} };
	const tool = ctx.live.tool(ask);
	await started.promise;
	const first = ctx.live.inquiries({ convId });
	await ctx.queried;
	ctx.ms += 6100;
	const renewed = ctx.live.inquiries({ convId });
	handed.resolve({ ok: true, result: { docketId: "k-261208-bbbbbb", existing: false, state: "queued" } });
	await tool;
	const [a, b] = await Promise.all([first, renewed]);
	for (const { items } of [a, b]) {
		assert.equal(items[0].say, "8시 45분에 넘긴 요청에 총괄이 30분 안에 답하지 못했고, 진행 보고는 7번, 마지막은 1분 전입니다.");
	}
	const view = await ctx.live.conversation(convId);
	assert.equal(view.turns.filter(({ turnId }) => turnId === `chief-${id}-unanswered`).length, 1);
});
