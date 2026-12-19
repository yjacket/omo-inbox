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
const unanswered = { id, intent, state: "unanswered", toldAt: null, text: null };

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
		id, key: `${id}:unanswered`, intent, state: "unanswered", turnId: `chief-${id}-unanswered`, say: `총괄이 아직 답하지 못했습니다: ${intent}.`,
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

test("unanswered speech and card carry the reason and the last progress", async (t) => {
	const ctx = setup(t);
	const progress = [{ n: 1, text: "자료 확인", at: ctx.ms }];
	ctx.rows.push(
		{ id: "a", intent, state: "unanswered", toldAt: null, text: null, reason: "overdue", progress },
		{ id: "b", intent, state: "unanswered", toldAt: null, text: null, reason: "ended", progress },
		{ id: "c", intent, state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [] },
	);
	const { items } = await ctx.live.inquiries({ convId });
	const byId = new Map(items.map((item) => [item.id, item]));
	assert.equal(byId.get("a").say, `총괄이 30분 안에 답하지 못했습니다: ${intent}; 마지막 진행: 자료 확인.`);
	assert.deepEqual(byId.get("a").card, { title: "총괄의 답 없음", lines: [intent, "30분 넘김", "마지막 진행: 자료 확인"], href: null, inquiry: "a" });
	assert.equal(byId.get("b").say, `총괄 세션이 답 없이 끝났습니다: ${intent}; 마지막 진행: 자료 확인.`);
	assert.deepEqual(byId.get("b").card.lines, [intent, "세션이 답 없이 끝남", "마지막 진행: 자료 확인"]);
	assert.equal(byId.get("c").say, `총괄이 아직 답하지 못했습니다: ${intent}.`);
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

test("stored cards without inquiry regain it in history and inquiries", async (t) => {
	const ctx = setup(t);
	const stored = {
		state: "unanswered", intent, say: `총괄이 아직 답하지 못했습니다: ${intent}`,
		card: { title: "총괄의 답 없음", lines: [intent, "10분 동안 소식 없음"], href: null },
	};
	const dir = path.join(ctx.home, "data", "live", convId);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ inquiries: { [id]: stored } }));
	ctx.rows.push({ id, intent, state: "unanswered", toldAt: null, text: null });
	const { items } = await ctx.live.inquiries({ convId });
	assert.equal(items[0].card.inquiry, id);
	assert.deepEqual(items[0].card, { ...stored.card, inquiry: id });
	const view = await ctx.live.conversation(convId);
	assert.equal(view.inquiries[0].card.inquiry, id);
});

// setup() speaks through createLive, so these go through the real shaper and speakable.
test("an unanswered line is one sentence the shaper keeps whole: questions, marks and ids drop nothing", async (t) => {
	for (const [n, [request, last, said]] of [
		["출시 일정은?", "승인 여부 확인?", "총괄이 아직 답하지 못했습니다: 출시 일정은; 마지막 진행: 승인 여부 확인."],
		["**자료 확인.** 일정 검토", "기록 확인", "총괄이 아직 답하지 못했습니다: 자료 확인, 일정 검토; 마지막 진행: 기록 확인."],
		["일정 k-261208-aaaaaa 확인", "기록 확인", "총괄이 아직 답하지 못했습니다: 일정 확인; 마지막 진행: 기록 확인."],
		["자료 확인. 일정 검토", "A | B | C 비교 중", "총괄이 아직 답하지 못했습니다: 자료 확인, 일정 검토; 마지막 진행: A B C 비교 중."],
		["링크 https://example.invalid/k-261208-aaaaaa?token=ABCD 확인", "결과 k-261208-bbbbbb 정리", "총괄이 아직 답하지 못했습니다: 링크 확인; 마지막 진행: 결과 정리."],
		["경로 /home/k-261208-aaaaaa/PRIVATE 확인", "기록 /srv/k-261208-bbbbbb/PRIVATE 정리", "총괄이 아직 답하지 못했습니다: 경로 확인; 마지막 진행: 기록 정리."],
	].entries()) {
		const ctx = setup(t);
		ctx.rows.push({ id: `k${n}`, intent: request, state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [{ n: 1, text: last, at: ctx.ms }] });
		const { items } = await ctx.live.inquiries({ convId });
		assert.equal(items[0].say, said);
		assert.deepEqual(items[0].card.lines, [request, "10분 동안 소식 없음", `마지막 진행: ${last}`]);
	}
});

test("seeded requests and progress lines at limits from 40 to 280: the reason is heard whole, the last progress from its start, nothing unspeakable", async (t) => {
	let seed = 3301;
	const draw = (n) => {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	const WORDS = ["자료", "일정", "검토", "견적", "기록", "확인", "승인", "출시", "3.5배", "v2", "𠮷田", "👍🏽", "가\u0301", "U.S.", "e.g."];
	const MARKS = [".", "?", "!", "…", "。", "！", "？", "**", "#", "|", ">", ",", ";", ":", "- ", "(", ")", "\"", "“", "”", "[", "]", "...?", ".?!", "...!"];
	// Every unsafe form carries LEAK or an org id, and neither may ever be heard.
	const UNSAFE = [
		"https://example.invalid/k-261208-aaaaaa?q=LEAK", "http://example.invalid/LEAK", "/home/k-261208-aaaaaa/LEAK", "/srv/LEAK.txt",
		"C:\\x\\k-261208-aaaaaa\\LEAK", "C:/x/k-261208-aaaaaa/LEAK", "`k-261208-aaaaaa LEAK`", "```LEAK```",
		"k-261208-aaaaaa", "w-261208-bbbbbb", "(k-261208-aaaaaa)", "\"w-261208-bbbbbb\"",
		"password=/srv/config/LEAK", "pwd=`LEAK`", "password=ab!/srv/path?LEAK", "`LEAK https://intranet/abcdefghijklmnopqrstuvwxyz`",
		"/data/warehouse/transactions/year=2026/month=LEAK", "/home/users/archive//LEAK", "(k-261208-aaaaaa?)", "(“k-261208-aaaaaa?”)",
	];
	const REASONS = { silent: "총괄이 아직 답하지 못했습니다", overdue: "총괄이 30분 안에 답하지 못했습니다", ended: "총괄 세션이 답 없이 끝났습니다" };
	const piece = (count, max) => {
		const tokens = [];
		for (let i = 0; i < count; i++) {
			const roll = draw(10);
			tokens.push(roll < 5 ? WORDS[draw(WORDS.length)] : roll < 8 ? MARKS[draw(MARKS.length)] : UNSAFE[draw(UNSAFE.length)]);
			if ([...tokens.join(" ")].length > max) tokens.pop();
		}
		return tokens.length ? tokens.join(" ") : WORDS[0];
	};
	for (const maxChars of [40, 48, 52, 60, 80, 120, 200, 280]) {
		const ctx = setup(t, { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, maxChars } });
		const runs = [];
		for (let run = 0; run < 40; run++) {
			const request = piece(1 + draw(30), 200);
			const last = draw(5) === 0 ? null : piece(1 + draw(15), 120);
			const reason = Object.keys(REASONS)[draw(3)];
			runs.push({ id: `k${run}`, last, reason });
			ctx.rows.push({ id: `k${run}`, intent: request, state: "unanswered", toldAt: null, text: null, reason, progress: last ? [{ n: 1, text: last, at: ctx.ms }] : [] });
		}
		const { items } = await ctx.live.inquiries({ convId });
		const byId = new Map(items.map((entry) => [entry.id, entry]));
		for (const { id: rowId, last, reason } of runs) {
			const { say } = byId.get(rowId);
			const where = `${maxChars} ${rowId}: ${say}`;
			assert.ok(say.isWellFormed() && say.length <= maxChars && say.startsWith(REASONS[reason]), where);
			assert.ok(!/LEAK|[wtpdk]-\d{6}-[a-z0-9]{6}|[?？]|화면에서 보세요/.test(say), where);
			assert.ok(!/\(\s*\)|"\s*"|“\s*”|\[\s*\]/.test(say), where);
			if (!last) continue;
			// Every word the speech rules keep is heard in order, up to where the progress had to be cut.
			const heard = say.slice(say.indexOf("마지막 진행: "));
			const cut = heard.includes("…");
			let from = 0;
			const kept = speakable(last, Infinity).replace(/[wtpdk]-\d{6}-[a-z0-9]{6}/g, " ");
			const words = /[\p{L}\p{N}]/u.test(kept) ? kept.split(/\s+/).filter((token) => WORDS.includes(token)) : [];
			// From 160 the reason and any progress fit whole, so leaving the progress out is a failure there.
			if (!say.includes("마지막 진행: ")) {
				assert.ok(maxChars < 160 || words.length === 0, where);
				continue;
			}
			for (const word of words) {
				const at = heard.indexOf(word.replace(/\.$/, ""), from);
				if (at < 0) {
					assert.ok(cut, `${where} (missing ${word})`);
					break;
				}
				from = at + word.length - 1;
			}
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

test("at any speech limit from the exact fit up, the whole last progress is heard and the request takes only the room left", async (t) => {
	const prefix = "총괄이 아직 답하지 못했습니다";
	const request = "출시 일정 검토";
	const last = "기록 확인";
	const bare = `${prefix}; 마지막 진행: ${last}.`;
	const whole = `${prefix}: ${request}; 마지막 진행: ${last}.`;
	for (let maxChars = bare.length; maxChars <= whole.length + 1; maxChars++) {
		const ctx = setup(t, { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, maxChars } });
		ctx.rows.push({ id: "k", intent: request, state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [{ n: 1, text: last, at: ctx.ms }] });
		const { items: [{ say }] } = await ctx.live.inquiries({ convId });
		const where = `${maxChars}: ${say}`;
		assert.ok(say.length <= maxChars && say.endsWith(`; 마지막 진행: ${last}.`) && say.startsWith(prefix), where);
		const room = maxChars - `${prefix}: `.length - `; 마지막 진행: ${last}.`.length;
		if (room >= request.length) assert.equal(say, whole, where);
		else if (room >= 2) assert.match(say, new RegExp(`^${prefix}: \\S.*…; `), where);
		else assert.equal(say, bare, where);
	}
});

test("a request of astral letters is cut only between whole letters, or left out with its colon", async (t) => {
	const prefix = "총괄이 아직 답하지 못했습니다";
	const request = "𠮷田 검토";
	const last = "기록 확인";
	const bare = `${prefix}; 마지막 진행: ${last}.`;
	const whole = `${prefix}: ${request}; 마지막 진행: ${last}.`;
	for (let maxChars = bare.length; maxChars <= whole.length; maxChars++) {
		const ctx = setup(t, { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, maxChars } });
		ctx.rows.push({ id: "k", intent: request, state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [{ n: 1, text: last, at: ctx.ms }] });
		const { items: [{ say }] } = await ctx.live.inquiries({ convId });
		const where = `${maxChars}: ${JSON.stringify(say)}`;
		assert.ok(say.isWellFormed() && say.length <= maxChars && say.endsWith(`; 마지막 진행: ${last}.`), where);
		assert.ok(say === bare || say === whole || /^총괄이 아직 답하지 못했습니다: 𠮷.*…; /u.test(say), where);
	}
});

test("review five: links and paths around ids, sentence ends, empty shells and tiny limits, said exactly", async (t) => {
	const said = async (request, last, voice = {}, reason = "silent") => {
		const ctx = setup(t, { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, ...voice } });
		ctx.rows.push({ id: "k", intent: request, state: "unanswered", toldAt: null, text: null, reason, progress: last ? [{ n: 1, text: last, at: ctx.ms }] : [] });
		const { items: [item] } = await ctx.live.inquiries({ convId });
		assert.deepEqual(item.card.lines.slice(0, 1), [request]);
		return item.say;
	};
	const silent = "총괄이 아직 답하지 못했습니다";
	assert.equal(await said("일정", "확인 https://intranet/k-261208-aaaaaa/record?token=LEAK 완료"), `${silent}: 일정; 마지막 진행: 확인 완료.`);
	assert.equal(await said("확인 /src/k-261208-aaaaaa/ABC012/file.PRIVATE 완료", "기록 확인"), `${silent}: 확인 완료; 마지막 진행: 기록 확인.`);
	assert.equal(await said("검토。정리！다음？대기", "「확인했습니다。」 정리합니다。"), `${silent}: 검토, 정리, 다음, 대기; 마지막 진행: 「확인했습니다」, 정리합니다.`);
	assert.equal(await said("가격 10?20", "가격 10？20"), `${silent}: 가격 10, 20; 마지막 진행: 가격 10, 20.`);
	assert.equal(await said("기록 1234?abcd 확인", "3.5배 v2.0 U.S. 확인"), `${silent}: 기록 1234, abcd 확인; 마지막 진행: 3.5배 v2.0 U.S, 확인.`);
	assert.equal(await said("“k-261208-aaaaaa”", "(k-261208-aaaaaa)"), `${silent}.`);
	assert.equal(await said("확인 k-261208-aaaaaa_결과 검토", "기록 확인"), `${silent}: 확인 결과 검토; 마지막 진행: 기록 확인.`);
	for (const voice of [{ maxChars: 53 }, { maxChars: 53, maxSentences: 1 }, { maxSentences: 1 }]) {
		assert.ok((await said("확인 k-261208-aaaaaa_결과 검토", "기록 확인", voice)).endsWith("; 마지막 진행: 기록 확인."));
		assert.ok((await said("암호 password=", "기록 확인", voice)).endsWith("; 마지막 진행: 기록 확인."));
	}
	assert.ok((await said("검토", "검토 password=", { maxSentences: 1 })).startsWith(`${silent}: 검토`));
	const long = await said(`${"가".repeat(114)} k-261208-aaaaaa_결과 검토`, "나".repeat(120));
	assert.ok(long.endsWith(`; 마지막 진행: ${"나".repeat(120)}.`) && long.length <= DEFAULT_POLICY.voice.maxChars, long);
	// Whatever part of a quoted request fits holds a letter, or the request goes with its colon.
	const bare = `${silent}; 마지막 진행: 𠮷田 검토.`;
	for (let maxChars = bare.length; maxChars <= bare.length + 14; maxChars++) {
		const line = await said("“𠮷田 검토”", "𠮷田 검토", { maxChars });
		assert.ok(line.isWellFormed() && line.endsWith("; 마지막 진행: 𠮷田 검토."), `${maxChars}: ${line}`);
		const request = line.startsWith(`${silent}: `) ? line.slice(silent.length + 2, line.indexOf("; 마지막 진행")) : "";
		assert.ok(request === "" || /[\p{L}\p{N}]/u.test(request), `${maxChars}: ${line}`);
	}
});

test("review five: a failed shortening says the answer scrubbed whole, never a cut id or a link tail", async (t) => {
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

test("review six: credentials, code holding links, partitioned paths and mixed sentence ends go whole and leave the rest", async (t) => {
	const silent = "총괄이 아직 답하지 못했습니다";
	const said = async (last, voice = {}) => {
		const ctx = setup(t, { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, ...voice } });
		ctx.rows.push({ id: "k", intent: "일정", state: "unanswered", toldAt: null, text: null, reason: "silent", progress: [{ n: 1, text: last, at: ctx.ms }] });
		const { items: [item] } = await ctx.live.inquiries({ convId });
		assert.deepEqual(item.card.lines.at(-1), `마지막 진행: ${last}`);
		return item.say;
	};
	for (const [last, heard] of [
		["password=/srv/config/key 승인", "승인"],
		["password=https://host/file 승인", "승인"],
		["pwd=`pin` 승인", "승인"],
		["pwd=`pin` 실패, 재시도 필요", "실패, 재시도 필요"],
		["password=ab!/srv/path?LEAK 승인", "승인"],
		["password=ab`cd`LEAK 승인", "승인"],
		["확인 `LEAK https://intranet/abcdefghijklmnopqrstuvwxyz` 완료", "확인 완료"],
		["확인 `https://intranet/abcdefghijklmnopqrstuvwxyz` 승인 거절 `LEAK` 완료", "확인 승인 거절 완료"],
		["확인 /data/warehouse/transactions/year=2026/month=LEAK 완료", "확인 완료"],
		["확인 /var/lib/archives/tenant/k-261208-aaaaaa/vendor=LEAK 완료", "확인 완료"],
		["확인 /home/users/reports/project/archive//LEAK 완료", "확인 완료"],
		["검토...? 다음", "검토, 다음"],
		["일정 확인.?! 승인 대기", "일정 확인, 승인 대기"],
		["대기...!", "대기"],
		// An id with only marks around it goes with its brackets.
		["검토 (k-261208-aaaaaa?) 완료", "검토 완료"],
		// Review seven: a path inside brackets goes with them; a CJK sentence mark ends a path and the words after it stay.
		["확인 (/data/xxxxx/year=2026/month=LEAK) 완료", "확인 완료"],
		["/tmp/a.csv。승인", "승인"],
		["pwd=`LEAK`의！자료, 확인", "자료, 확인"],
		["보고 k-261208-aaaaaa_LEAK 정리", "보고 정리"],
		// An emoji is something to hear, so its quotes stay.
		["검토 \" ？ . 👍🏽 \" 완료", "검토 \", 👍🏽 \" 완료"],
	]) assert.equal(await said(last), `${silent}: 일정; 마지막 진행: ${heard}.`, last);
	const fits = `${silent}; 마지막 진행: 검토, 승인 대기 중입니다.`;
	assert.equal(fits.length, 41);
	assert.equal(await said("검토...? 승인 대기 중입니다", { maxChars: 41 }), fits);
	for (const last of ["검토 (“k-261208-aaaaaa?”) 승인 대기 중입니다", "검토 (k-261208-aaaaaa?) 승인 대기 중입니다"]) {
		assert.equal(await said(last, { maxChars: 41 }), `${silent}; 마지막 진행: 검토 승인 대기 중입니다.`, last);
	}
});
