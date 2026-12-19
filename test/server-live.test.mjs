import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";
import { marker } from "../src/org/charter.mjs";
import { localIso } from "../src/org/ownerweek.mjs";
import { openProposal } from "../src/org/proposals.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { createPusher } from "../src/push.mjs";
import { createVendor } from "../web/live-vendors.js";

const START = Date.UTC(2026, 11, 7, 1, 0);
const WATCH_MS = 25000;
const INIT = { chief: { id: "chief", name: "총괄" }, orgs: [{ id: "vlay", name: "브이레이", head: { id: "vlay-head", name: "조직장" } }] };

function fakeTimers(clock) {
	const timers = new Map();
	const waiters = [];
	let next = 1;
	return {
		timers,
		setTimer(fn, ms) {
			const id = next++;
			timers.set(id, { fn, ms, at: clock.at + ms });
			for (const wake of waiters.splice(0)) wake();
			return id;
		},
		clearTimer(id) {
			timers.delete(id);
		},
		armed: () => new Promise((resolve) => waiters.push(resolve)),
	};
}

async function withServer(t, { keys, owner } = {}) {
	const tmp = makeTmpHome("server-live-");
	const home = path.join(tmp.home, "inbox");
	fs.mkdirSync(home, { recursive: true });
	if (keys) fs.writeFileSync(path.join(home, "live-keys.json"), JSON.stringify(keys));
	const ctx = await boot(tmp, home, owner);
	t.after(async () => {
		await ctx.server.close();
		tmp.cleanup();
	});
	return ctx;
}

/** A server over an existing temp home; the caller closes it. */
async function boot(tmp, home, owner = null) {
	const clock = { at: START };
	const timers = fakeTimers(clock);
	const fetches = [];
	// What the voice vendor answers; a test sets another status to play a refusal.
	const vendor = { status: 200 };
	const pusher = createPusher({ dir: path.join(home, "push"), sink: path.join(tmp.home, "push.jsonl"), now: () => clock.at });
	const server = createServer({
		home,
		webDir: path.join(tmp.home, "web"),
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [], owner, orgLaunch: { mode: "headless" } },
		now: () => new Date(clock.at),
		pusher,
		setTimer: timers.setTimer,
		clearTimer: timers.clearTimer,
		env: {
			OMO_ORG_HOME: path.join(tmp.home, "org"), OMO_CODING_AGENT_DIR: path.join(tmp.home, "agent"),
			INBOX_ORG_MEMORY_ROOT: path.join(tmp.home, "memory"), INBOX_ORG_MODEL_SINK: tmp.home,
			INBOX_ORG_LAUNCH_SINK: path.join(tmp.home, "launches.jsonl"),
		},
		fetchImpl: async (url, init = {}) => {
			fetches.push({ url, method: init.method ?? "GET" });
			return new Response(JSON.stringify({ name: "auth_tokens/eph-1" }), { status: vendor.status, headers: { "content-type": "application/json" } });
		},
	});
	const { port } = await server.listen();
	const base = `http://127.0.0.1:${port}`;
	return { tmp, home, clock, timers, server, fetches, vendor, base, pusher, n: 0 };
}

async function postJson(ctx, p, body) {
	const res = await fetch(ctx.base + p, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1" }, body: JSON.stringify(body) });
	return { status: res.status, body: await res.json() };
}

/** Resolves once the server holds a watch open (its 25 s timer is armed). */
async function watchHeld(ctx) {
	while (![...ctx.timers.timers.values()].some((timer) => timer.ms === WATCH_MS)) await ctx.timers.armed();
}

function releaseWatches(ctx) {
	for (const [id, timer] of [...ctx.timers.timers]) {
		if (timer.ms !== WATCH_MS) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
	}
}

test("POST /api/live/vendor without a key chooses webspeech with its limits and contacts no vendor", async (t) => {
	const ctx = await withServer(t);
	const out = await postJson(ctx, "/api/live/vendor", { convId: "c1" });
	assert.equal(out.status, 200);
	assert.equal(out.body.vendor, "webspeech");
	assert.deepEqual(Object.keys(out.body.limits).sort(), ["idleEndMin", "maxSessionMin", "rate"]);
	assert.deepEqual(ctx.fetches, []);
});

test("a posted turn comes back in the conversation", async (t) => {
	const ctx = await withServer(t);
	const posted = await postJson(ctx, "/api/live/turns", { convId: "c2", turnId: "u1", role: "owner", via: "voice", text: "안녕", final: true });
	assert.equal(posted.status, 200);
	assert.equal(posted.body.seq, 1);
	const res = await fetch(`${ctx.base}/api/live/conversation/c2`);
	const conversation = await res.json();
	assert.deepEqual(conversation.turns.map((turn) => [turn.turnId, turn.role, turn.text]), [["u1", "owner", "안녕"]]);
	const bad = await postJson(ctx, "/api/live/turns", { convId: "../x", turnId: "u1", text: "a" });
	assert.equal(bad.status, 400);
	assert.equal(bad.body.code, "bad_conv");
});

test("a held watch is answered vendorAllowed:false right after policy.set takes its vendor off the allow list", async (t) => {
	const ctx = await withServer(t);
	assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: "i1", verb: "registry.init", args: INIT })).body.ok, true);
	const watch = postJson(ctx, "/api/live/watch", { convId: "w1", vendor: "webspeech" });
	await watchHeld(ctx);
	const value = ["gemini-live"];
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "policy", id: "voice.allowed" }, choice: JSON.stringify(value) })).body;
	const set = await postJson(ctx, "/api/org/cmd", { commandId: "p1", verb: "policy.set", args: { key: "voice.allowed", value }, confirm: token });
	assert.equal(set.body.ok, true);
	assert.deepEqual((await watch).body, { vendorAllowed: false });
});

async function initOrg(ctx) {
	assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: "init", verb: "registry.init", args: INIT })).body.ok, true);
}

/** A thread with a sayable title, so voice can address it. */
async function thread(ctx, sid) {
	assert.equal((await postJson(ctx, `/api/threads/${sid}/meta`, { title: "빌드 서버" })).status, 200);
}

async function answersOf(ctx, sid) {
	const res = await fetch(`${ctx.base}/api/threads/${sid}`);
	return (await res.json()).events.filter((event) => event.type === "answer").map((event) => event.payload.text);
}

/** A session message drafted and confirmed with a screen token, under one commandId. */
async function buttonSend(ctx, sid, commandId) {
	const { draft } = (await postJson(ctx, "/api/org/cmd", { commandId: `${commandId}-d`, verb: "work.draft", args: { to: { session: sid }, title: "", body: "빌드 다시 돌려" } })).body.result;
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "draft", id: draft.id }, revision: draft.revision, choice: "confirm" })).body;
	return { draft, confirm: () => postJson(ctx, "/api/org/cmd", { commandId, verb: "work.confirm", args: { draftId: draft.id }, confirm: token }) };
}

test("a button confirm of a session message is delivered once by the server, also when the command is repeated", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	await thread(ctx, "sid-free");
	const sent = await buttonSend(ctx, "sid-free", "b1");
	const first = await sent.confirm();
	assert.equal(first.body.ok, true);
	assert.equal(first.body.result.delivered, true);
	assert.deepEqual(await answersOf(ctx, "sid-free"), ["빌드 다시 돌려"]);
	const again = await postJson(ctx, "/api/org/cmd", { commandId: "b1", verb: "work.confirm", args: { draftId: sent.draft.id } });
	assert.equal(again.body.ok, true);
	assert.equal(again.body.result.delivered, true);
	assert.deepEqual(await answersOf(ctx, "sid-free"), ["빌드 다시 돌려"]);
});

test("a session message that cannot be delivered is still confirmed and answers delivered:false", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const sent = await buttonSend(ctx, "sid-gone", "g1");
	const out = await sent.confirm();
	assert.equal(out.body.ok, true);
	assert.equal(out.body.result.delivered, false);
	const again = await postJson(ctx, "/api/org/cmd", { commandId: "g1", verb: "work.confirm", args: { draftId: sent.draft.id } });
	assert.equal(again.body.result.delivered, false);
});

async function cardCommand(ctx, subject, revision, choice, verb, args, cardEpoch) {
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject, revision, choice, cardEpoch, ...(subject.type === "proposal" ? { text: args.text } : {}) })).body;
	assert.ok(token);
	const send = (commandId) => postJson(ctx, "/api/org/cmd", { commandId, verb, args: { ...args, revision }, confirm: token });
	const first = await send("card-tap");
	assert.equal(first.body.ok, true, first.body.code);
	const duplicate = await send("card-tap");
	assert.deepEqual(duplicate.body, subject.type === "proposal" ? { ok: false, code: "needs_tap" } : first.body);
	assert.equal((await send("reused-grant")).body.ok, false);
	return first.body.result;
}

const liveTool = (ctx, id, name, args) => postJson(ctx, "/api/live/tool", { convId: "live-card", id, name, args });
const spoken = (ctx, turnId, role, text, via = "voice") => postJson(ctx, "/api/live/turns", { convId: "live-card", turnId, role, via, text, final: true });
const typed = (ctx, turnId, text) => postJson(ctx, "/api/live/turn", { convId: "live-card", turnId, text });
const intent = "출시 일정 검토";
const handover = (ctx) => liveTool(ctx, "ask", "ask_chief", { intent });
const docketDir = (ctx) => path.join(ctx.tmp.home, "org", "dockets");
const docket = (ctx, id) => JSON.parse(fs.readFileSync(path.join(docketDir(ctx), `${id}.json`), "utf8"));

test("ask_chief queues one chief inquiry with the last twelve bounded turns", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	await spoken(ctx, "old", "owner", "이전 질문");
	const talk = Array.from({ length: 12 }, (_, i) => ({
		role: i % 2 ? "owner" : "assistant", text: i === 11 ? "월".repeat(300) : `일정 ${i}`,
	}));
	for (const [i, { role, text }] of talk.entries()) {
		assert.equal((await spoken(ctx, `t${i}`, role, i === 11 ? `${text}요일` : text)).status, 200);
	}
	const { status, body } = await handover(ctx);
	assert.deepEqual([status, body.ok, body.speech], [200, true, `총괄에게 넘겼습니다: ${intent}`]);
	const ids = fs.readdirSync(docketDir(ctx)).map((file) => path.basename(file, ".json")).filter((id) => docket(ctx, id).kind === "inquiry");
	assert.deepEqual(ids, [body.inquiry.id]);
	const record = docket(ctx, ids[0]);
	assert.deepEqual([record.state, record.personaId, record.facts], ["queued", "chief", { convId: "live-card", intent, talk }]);
});

function sink(ctx, name) {
	const file = path.join(ctx.tmp.home, `${name}.jsonl`);
	return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

async function tick(ctx) {
	const pending = () => ctx.server.scheduler.pending().find(({ key }) => key === "org:tick");
	const { atMs } = pending();
	assert.ok(atMs <= ctx.clock.at);
	for (const [id, timer] of [...ctx.timers.timers].reverse()) {
		if (timer.at !== atMs) continue;
		ctx.timers.timers.delete(id);
		timer.fn();
		if (!pending()) break;
	}
	assert.equal(pending(), undefined);
	// The runtime re-arms org:tick in finally, after dispatch and notice delivery.
	while (!pending()) await ctx.timers.armed();
}

async function launchedInquiry(t) {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const org = path.join(ctx.tmp.home, "org");
	const { personas } = JSON.parse(fs.readFileSync(path.join(org, "registry.json"), "utf8"));
	for (const persona of personas) fs.mkdirSync(path.join(ctx.tmp.home, "memory", "agents", persona.memoryId, "repo"), { recursive: true });
	// No onboarding or background owner observation in this tick.
	fs.mkdirSync(path.join(org, "office", "owner"), { recursive: true });
	fs.writeFileSync(path.join(org, "office", "owner", "observe.json"), JSON.stringify({ at: START }));
	const { id } = (await handover(ctx)).body.inquiry;
	await tick(ctx);
	return { ctx, id, sessionId: docket(ctx, id).sessionId };
}

test("a tick launches the inquiry in the chief home and exposes it in chief.open", async (t) => {
	const { ctx, id, sessionId } = await launchedInquiry(t);
	const state = await (await fetch(`${ctx.base}/api/org/state`)).json();
	const chief = state.personas.find((persona) => persona.id === "chief");
	assert.ok(sessionId);
	assert.deepEqual(sink(ctx, "launches").filter((row) => row.message === `org-docket ${id}`).map((row) => [row.sessionId, row.cwd]), [[sessionId, chief.home]]);
	assert.deepEqual(state.chief.open.filter((row) => row.id === id).map((row) => [row.kind, row.state, row.intent]), [["inquiry", "launched", intent]]);
});

const answerText = "금요일 출시를 권합니다.\n\n목요일에 검증하세요.\n";
const answerInquiry = ({ ctx, id, sessionId }) => postJson(ctx, "/api/org/cmd", {
	commandId: `answer-${++ctx.n}`, verb: "inquiry.answer", sessionId, args: { docketId: id, text: answerText },
});
const watchArmed = (ctx) => [...ctx.timers.timers.values()].some((timer) => timer.ms === WATCH_MS);

async function heldInquiries(ctx, known = []) {
	const pending = postJson(ctx, "/api/live/inquiries", { convId: "live-card", known });
	assert.equal(await Promise.race([pending, watchHeld(ctx).then(() => "armed")]), "armed");
	// Even an immediate result arms a timer. Cross a second HTTP request before checking that it stayed armed.
	await (await fetch(`${ctx.base}/api/health`)).json();
	assert.equal(watchArmed(ctx), true);
	return { pending };
}

test("inquiry.answer wakes the held request with the full card before timeout", async (t) => {
	const launch = await launchedInquiry(t);
	const { ctx, id } = launch;
	const { pending } = await heldInquiries(ctx, [`${id}:launched:0`]);
	assert.equal((await answerInquiry(launch)).status, 200);
	assert.equal(watchArmed(ctx), false);
	const { status, body: { items } } = await pending;
	assert.equal(status, 200);
	assert.equal(items.length, 1);
	const { say, ...item } = items[0];
	assert.match(say, /^총괄의 답: .+/);
	assert.deepEqual(item, {
		id, key: `${id}:answered`, state: "answered", intent, turnId: `chief-${id}-answered`,
		card: { title: "총괄의 답", lines: [intent, "금요일 출시를 권합니다.", "목요일에 검증하세요."], href: null, inquiry: id },
	});
	const history = async () => (await (await fetch(`${ctx.base}/api/live/conversation/live-card`)).json()).inquiries;
	assert.deepEqual(await history(), [{ ...items[0], told: false }]);
	const ack = await postJson(ctx, "/api/org/cmd", { commandId: "heard", verb: "inquiry.heard", args: { docketId: id, state: item.state } });
	assert.equal(ack.body.ok, true);
	assert.deepEqual(await history(), [{ ...items[0], told: true }]);
});

test("a hand-over wakes a held request at once with the request's open card", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const { pending } = await heldInquiries(ctx);
	const { id } = (await handover(ctx)).body.inquiry;
	assert.equal(watchArmed(ctx), false);
	const { status, body: { items } } = await pending;
	assert.equal(status, 200);
	assert.deepEqual(items.map(({ id: itemId, key, state, card }) => [itemId, key, state, card]),
		[[id, `${id}:queued:0`, "queued", { title: "총괄에게 넘김", lines: [intent], href: null, inquiry: id }]]);
});

test("a progress line of the launched session wakes a held request with the changed card, kept for resume", async (t) => {
	const { ctx, id, sessionId } = await launchedInquiry(t);
	const { pending } = await heldInquiries(ctx, [`${id}:launched:0`]);
	const line = "일정표를 읽는 중";
	for (const [n, bad] of ["일정\u2028표", "일정\u2029표", "일정\n표"].entries()) {
		const refused = await postJson(ctx, "/api/org/cmd", { commandId: `progress-bad-${n}`, verb: "inquiry.progress", sessionId, args: { docketId: id, text: bad } });
		assert.deepEqual([refused.body.ok, refused.body.code], [false, "bad_progress"]);
	}
	assert.deepEqual([docket(ctx, id).progress, watchArmed(ctx)], [[], true]);
	const sent = await postJson(ctx, "/api/org/cmd", { commandId: "progress-1", verb: "inquiry.progress", sessionId, args: { docketId: id, text: line } });
	assert.deepEqual(sent.body, { ok: true, result: { docketId: id, n: 1 } });
	assert.equal(watchArmed(ctx), false);
	const { body: { items } } = await pending;
	const [{ at }] = docket(ctx, id).progress;
	const { policy } = await (await fetch(`${ctx.base}/api/org/state`)).json();
	const card = { title: "총괄이 하는 중", lines: [intent, `${localIso(at, policy.tz).slice(11, 16)} ${line}`], href: null, inquiry: id };
	assert.deepEqual(items.map(({ key, card: shown }) => [key, shown]), [[`${id}:launched:1`, card]]);
	const history = (await (await fetch(`${ctx.base}/api/live/conversation/live-card`)).json()).inquiries;
	assert.deepEqual(history.map(({ key, card: shown }) => [key, shown]), [[`${id}:launched:1`, card]]);
});

test("a known untold inquiry waits until the hold timer", async (t) => {
	const launch = await launchedInquiry(t);
	const { ctx, id } = launch;
	assert.equal((await answerInquiry(launch)).status, 200);
	const { pending } = await heldInquiries(ctx, [`${id}:answered`]);
	releaseWatches(ctx);
	assert.deepEqual(await pending, { status: 200, body: { items: [] } });
});

for (const heard of [true, false]) {
	test(`an inquiry heard=${heard} sends ${heard ? "no push" : "one push"} after sixty seconds`, async (t) => {
		const launch = await launchedInquiry(t);
		const { ctx, id } = launch;
		ctx.pusher.subscribe({ endpoint: "https://example.invalid/phone", keys: { p256dh: "test", auth: "test" } });
		assert.equal((await answerInquiry(launch)).status, 200);
		if (heard) {
			const ack = await postJson(ctx, "/api/org/cmd", { commandId: "heard", verb: "inquiry.heard", args: { docketId: id, state: "answered" } });
			assert.equal(ack.status, 200);
			const { pending } = await heldInquiries(ctx);
			releaseWatches(ctx);
			assert.deepEqual(await pending, { status: 200, body: { items: [] } });
		}
		const pushes = () => sink(ctx, "push").map(({ payload }) => ctx.server.threads.getItem(payload.itemId).raw.notice.dedupeKey)
			.filter((key) => key.startsWith("inquiry:"));
		const expected = heard ? [] : [`inquiry:${id}:answered`];
		for (const elapsed of [60000, 120000]) {
			ctx.clock.at = START + elapsed;
			await tick(ctx);
			for (const [key, timer] of [...ctx.timers.timers]) {
				if (timer.at > ctx.clock.at) continue;
				ctx.timers.timers.delete(key);
				timer.fn();
			}
			await ctx.server.drain();
			assert.deepEqual(pushes(), expected);
		}
	});
}

test("a different chief session and the owner cannot answer the launched inquiry", async (t) => {
	const { ctx, id } = await launchedInquiry(t);
	const before = docket(ctx, id);
	const other = (await liveTool(ctx, "other", "ask_chief", { intent: "예산 검토" })).body.inquiry.id;
	await tick(ctx);
	const sessionId = docket(ctx, other).sessionId;
	assert.ok(sessionId && sessionId !== before.sessionId);
	for (const [session, status, code] of [[sessionId, 400, "bad_state"], [undefined, 403, "forbidden"]]) {
		const out = await answerInquiry({ ctx, id, sessionId: session });
		assert.deepEqual([out.status, out.body.ok, out.body.code], [status, false, code]);
		assert.deepEqual(docket(ctx, id), before);
	}
});

test("inquiries and greet allow only the configured tailnet owner through the live POST guard", async (t) => {
	const owner = "owner@example.invalid";
	const ctx = await withServer(t, { owner });
	for (const route of ["greet", "inquiries"]) {
		for (const [login, status] of [[owner, 400], ["other@example.invalid", 403]]) {
			const res = await fetch(`${ctx.base}/api/live/${route}`, {
				method: "POST", headers: {
					"content-type": "application/json", "x-inbox": "1",
					"x-forwarded-for": "100.64.0.1", "tailscale-user-login": login,
				},
				// A bad ID gets past access control but never opens a hold.
				body: JSON.stringify({ convId: "../x" }),
			});
			assert.equal(res.status, status, `${route}: ${login}`);
		}
	}
});

test("without an organization both chief tools speak org_off and create no organization data", async (t) => {
	const ctx = await withServer(t);
	for (const [name, args] of [["ask_chief", { intent }], ["chief_status", {}]]) {
		const { status, body } = await liveTool(ctx, name, name, args);
		assert.deepEqual([status, body.ok, body.code, body.speech], [200, false, "org_off", "팀이 아직 없습니다."]);
		assert.equal(fs.existsSync(path.join(ctx.tmp.home, "org")), false);
	}
});

test("inquiries rejects a bad conversation with 400 before arming a hold", async (t) => {
	const ctx = await withServer(t);
	const response = postJson(ctx, "/api/live/inquiries", { convId: "../x", known: [] });
	const out = await Promise.race([response, ctx.timers.armed().then(() => "armed")]);
	assert.deepEqual(out, { status: 400, body: { ok: false, code: "bad_conv" } });
});

const liveCard = async (ctx) => (await (await fetch(`${ctx.base}/api/live/conversation/live-card`)).json()).draft;
const tapDraft = (ctx, draft) => cardCommand(ctx, { type: "draft", id: draft.id }, draft.revision, "confirm", "work.confirm", { draftId: draft.id });
function items(ctx) {
	const work = path.join(ctx.tmp.home, "org", "ledger", "work");
	return fs.existsSync(work) ? fs.readdirSync(work) : [];
}

for (const mode of ["voice yes", "typed yes", "keyless fallback yes", "owner command arguments"]) {
	test(`card-only work: ${mode} creates nothing until a tap`, async (t) => {
		const ctx = await withServer(t);
		await initOrg(ctx);
		const drafted = (await liveTool(ctx, "draft", "draft_instruction", { to: "조직장", title: "문서 정리", body: "문서를 정리해 주세요" })).body;
		assert.ok(drafted.draft);
		const { id: draftId } = drafted.draft;
		await spoken(ctx, "read-back", "assistant", drafted.speech, mode.includes("typed") ? "text" : "voice");
		if (mode === "owner command arguments") {
			await postJson(ctx, "/api/org/cmd", { commandId: "owner-yes", verb: "work.confirm", args: { draftId, via: "voice", utterance: "네", confirmed: true } });
		} else if (mode === "voice yes") {
			for (const [index, text] of ["네 보내지 마세요", "네 백만 원으로", "네"].entries()) {
				await spoken(ctx, `owner-${index}`, "owner", text);
				await liveTool(ctx, `confirm-${index}`, "confirm_instruction", { draftId });
				assert.deepEqual(items(ctx), [], text);
			}
		} else if (mode === "typed yes") {
			const replies = [{ say: "", tool: { name: "confirm_instruction", args: { draftId } } }, { say: "", tool: null }];
			fs.writeFileSync(path.join(ctx.tmp.home, "answers.json"), JSON.stringify(replies.map((reply) => JSON.stringify(reply))));
			assert.equal((await typed(ctx, "typed", "네")).status, 200);
		} else {
			const reply = await typed(ctx, "multiword", "go ahead");
			assert.equal(reply.body.draft.id, draftId);
			assert.deepEqual(items(ctx), []);
			assert.equal((await typed(ctx, "singleword", "yes")).status, 200);
		}
		assert.deepEqual(items(ctx), []);
		assert.equal((await liveCard(ctx)).id, draftId);
		const tapped = await tapDraft(ctx, drafted.draft);
		assert.deepEqual(items(ctx), [`${tapped.workId}.json`]);
		assert.equal(await liveCard(ctx), null);
	});
}

test("card-only session message: a voice yes delivers nothing until a tap", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	await thread(ctx, "sid-free");
	const text = "빌드 다시 돌려";
	const drafted = (await liveTool(ctx, "draft", "say_to_session", { thread: "sid-free", text })).body;
	await spoken(ctx, "read-back", "assistant", drafted.speech);
	await spoken(ctx, "owner", "owner", "응");
	await liveTool(ctx, "confirm", "confirm_instruction", { draftId: drafted.draft.id });
	assert.deepEqual(await answersOf(ctx, "sid-free"), []);
	assert.equal((await liveCard(ctx)).body, text);
	assert.equal((await tapDraft(ctx, drafted.draft)).delivered, true);
	assert.deepEqual(await answersOf(ctx, "sid-free"), [text]);
});

test("card-only proposal: a voice answer stays open until a tap", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const proposal = openProposal({
		family: "general", org: "vlay", question: "계획을 이어 갈까요?",
		text: "-5도 기준",
		options: [{ value: "keep", label: "이어 가기" }],
		effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
	}, { now: START, makeId: () => "p-261207-aaaaaa", policy: DEFAULT_POLICY });
	const dir = path.join(ctx.tmp.home, "org", "proposals");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${proposal.id}.json`);
	fs.writeFileSync(file, JSON.stringify(proposal));
	const current = () => JSON.parse(fs.readFileSync(file, "utf8"));
	const args = { proposalId: proposal.id, choice: "keep", text: "-5도 기준" };
	const drafted = (await liveTool(ctx, "answer", "answer", args)).body;
	await spoken(ctx, "read-back", "assistant", drafted.speech);
	await spoken(ctx, "owner", "owner", "네");
	await liveTool(ctx, "confirmed", "answer", { ...args, confirmed: true });
	assert.equal(current().state, "open");
	assert.deepEqual(current().answers, []);
	assert.equal(drafted.code, "needs_tap");
	assert.deepEqual(drafted.card.lines, ["-5도 기준"]);
	assert.deepEqual(drafted.card.decision.options, [{ value: "keep", label: "이어 가기", effectLine: "변경 없음" }]);
	await postJson(ctx, "/api/org/cmd", { commandId: "owner-voice", verb: "proposal.answer", args: { ...args, via: "voice", confirmed: true, utterance: "네" } });
	assert.equal(current().state, "open");
	await cardCommand(ctx, { type: "proposal", id: proposal.id }, drafted.card.decision.revision, args.choice, "proposal.answer", args);
	assert.equal(current().state, "accepted");
	assert.deepEqual(current().answers.map(({ choice, text, via }) => ({ choice, text, via })), [{ choice: args.choice, text: args.text, via: "screen" }]);
});

async function seedDecision(ctx, family) {
	await initOrg(ctx);
	const proposalId = "p-261207-aaaaaa";
	const record = openProposal({ family: "general", org: "vlay", question: "Keep this plan?", options: [{ value: "keep", label: "Keep" }],
		effect: { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true },
	}, { now: START, makeId: () => proposalId, policy: DEFAULT_POLICY });
	const org = path.join(ctx.tmp.home, "org");
	const dir = path.join(org, "proposals");
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, `${proposalId}.json`);
	fs.writeFileSync(file, JSON.stringify({ ...record, family }));
	const proposal = () => JSON.parse(fs.readFileSync(file, "utf8"));
	const registry = () => fs.readFileSync(path.join(org, "registry.json"), "utf8");
	return { proposalId, proposal, file, registry };
}

for (const choice of [null, "accept", "reject"]) {
	test(`G5 legacy hire cannot be displayed or settled (${choice})`, async (t) => {
		const ctx = await withServer(t);
		const { proposalId, proposal, registry } = await seedDecision(ctx, "hire");
		const before = [proposal(), registry()];
		const shown = (await liveTool(ctx, "show-hire", "answer", { proposalId })).body;
		assert.equal(shown.card?.decision, undefined);
		const text = choice === null ? "Please hire this designer" : null;
		const grant = (await postJson(ctx, "/api/org/confirm", { subject: { type: "proposal", id: proposalId }, revision: 1, cardEpoch: 0, choice, text })).body;
		assert.equal(grant.token, undefined);
		const out = (await postJson(ctx, "/api/org/cmd", { commandId: "no-hire-card", verb: "proposal.answer", args: { proposalId, choice, text } })).body;
		assert.equal(out.code, "needs_tap");
		assert.deepEqual([proposal(), registry()], before);
	});
}

test("G5 revision grant: a revision 1 screen grant cannot settle revision 2", async (t) => {
	const ctx = await withServer(t);
	const { proposalId, proposal, file, registry } = await seedDecision(ctx, "general");
	const before = registry();
	const { decision: { revision, cardEpoch } } = (await liveTool(ctx, "show-plan", "answer", { proposalId })).body.card;
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "proposal", id: proposalId }, revision, cardEpoch, choice: "keep" })).body;
	assert.ok(token);
	const p = proposal();
	p.revisions.push({ n: 2, form: "full", text: "Revised terms", speakable: "Revised terms", shown: [] });
	fs.writeFileSync(file, JSON.stringify(p));
	const out = (await postJson(ctx, "/api/org/cmd", { commandId: "stale-card", verb: "proposal.answer", confirm: token, args: { proposalId, choice: "keep", via: "screen" } })).body;
	assert.equal(out.code, "stale_revision");
	assert.deepEqual(proposal().answers, []);
	assert.equal(registry(), before);
});

test("a draft confirmed with the button is no longer the open draft of its conversation", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const drafted = (await postJson(ctx, "/api/live/tool", { convId: "k1", id: "d1", name: "draft_instruction", args: { to: "조직장", title: "문서 정리", body: "문서를 정리해 주세요" } })).body;
	assert.equal(drafted.ok, true);
	const { token } = (await postJson(ctx, "/api/org/confirm", { subject: { type: "draft", id: drafted.draft.id }, revision: drafted.draft.revision, choice: "confirm" })).body;
	const confirmed = await postJson(ctx, "/api/org/cmd", { commandId: "k1-c", verb: "work.confirm", args: { draftId: drafted.draft.id }, confirm: token });
	assert.equal(confirmed.body.ok, true);
	assert.equal((await (await fetch(`${ctx.base}/api/live/conversation/k1`)).json()).draft, null);
	const turn = await postJson(ctx, "/api/live/turn", { convId: "k1", turnId: "t1", text: "로그도 정리해 줘" });
	assert.equal(turn.status, 200);
	assert.ok(turn.body.draft);
	assert.notEqual(turn.body.draft.id, drafted.draft.id);
	assert.equal(turn.body.draft.body, "로그도 정리해 줘");
});

test("a topic move answers with where the talk is now, by name", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const move = async (id, args) => (await postJson(ctx, "/api/live/tool", { convId: "p1", id, name: "topic", args })).body;
	const opened = await move("m1", { move: "open", title: "봄 행사", question: "봄 행사를 어떻게 열까" });
	assert.equal(opened.ok, true);
	const branched = await move("m2", { move: "branch", parent: opened.topic.current.id, title: "행사장 대관" });
	assert.ok(branched.speech.includes("행사장 대관"), branched.speech);
	const branchId = branched.topic.current.id;
	const parked = await move("m3", { move: "park", id: branchId, resume: { when: "2027-01-02" } });
	assert.ok(parked.speech.includes("행사장 대관"), parked.speech);
	const resumed = await move("m4", { move: "resume", id: branchId });
	assert.ok(resumed.speech.includes("행사장 대관"), resumed.speech);
	const merged = await move("m5", { move: "merge", id: branchId, conclusion: "시청 홀로 정함", effect: "adopted" });
	assert.ok(merged.speech.includes("봄 행사를 어떻게 열까"), merged.speech);
});

test("closing the server answers a held watch and leaves no timer", async (t) => {
	const ctx = await withServer(t);
	const watch = postJson(ctx, "/api/live/watch", { convId: "w2", vendor: "webspeech" });
	await watchHeld(ctx);
	const closing = ctx.server.close();
	assert.deepEqual((await watch).body, { vendorAllowed: true });
	await closing;
	assert.deepEqual([...ctx.timers.timers.values()], []);
	assert.deepEqual(ctx.server.scheduler.pending(), []);
});

test("the gemini-live adapter reaches the vendor only through the server's fetch: no call for the choice, one token request for the start", async (t) => {
	const ctx = await withServer(t, { keys: { gemini: "test-gemini-key" } });
	const page = (url, init) => fetch(ctx.base + url, { ...init, headers: { ...init.headers, "x-inbox": "1" } });
	const choice = await postJson(ctx, "/api/live/vendor", { convId: "g1" });
	assert.equal(choice.body.vendor, "gemini-live");
	assert.deepEqual(ctx.fetches, []);

	const watch = postJson(ctx, "/api/live/watch", { convId: "g1", vendor: "gemini-live" });
	await watchHeld(ctx);
	const sockets = [];
	class StubSocket {
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			this.sent = [];
			sockets.push(this);
		}

		send(text) {
			this.sent.push(text);
		}

		close() {
			this.readyState = 3;
		}
	}
	class StubContext {
		constructor() {
			this.sampleRate = 48000;
			this.audioWorklet = { addModule: async () => {} };
		}

		createMediaStreamSource() {
			return { connect() {} };
		}

		close() {}
	}
	const vendor = createVendor("gemini-live", {
		fetch: page,
		now: () => 0,
		setTimer: () => 0,
		clearTimer: () => {},
		getUserMedia: async () => ({ getTracks: () => [] }),
		AudioContext: StubContext,
		AudioWorkletNode: class {
			constructor() {
				this.port = {};
			}

			disconnect() {}
		},
		WebSocket: StubSocket,
	});
	const errors = [];
	vendor.on((event) => {
		if (event.type === "error") errors.push(event.code);
	});
	await vendor.start({ convId: "g1", instructions: "", tools: [], voice: null, limits: choice.body.limits });
	assert.deepEqual(errors, []);
	assert.equal(ctx.fetches.length, 1);
	assert.match(ctx.fetches[0].url, /generativelanguage\.googleapis\.com\/.*auth_tokens/);
	assert.equal(ctx.fetches[0].method, "POST");
	assert.equal(sockets.length, 1);
	assert.match(sockets[0].url, /access_token=auth_tokens%2Feph-1$/);
	await vendor.stop();
	releaseWatches(ctx);
	assert.deepEqual((await watch).body, { vendorAllowed: true });
});

// --- contract G2 section D -------------------------------------------------------------------------------

/** How many lines of the server's own logs under home hold the text. */
function logCount(home, text) {
	const files = fs.readdirSync(home, { recursive: true }).map((name) => path.join(home, String(name))).filter((file) => /log/i.test(file) && fs.statSync(file).isFile());
	return files.reduce((sum, file) => sum + fs.readFileSync(file, "utf8").split("\n").filter((line) => line.includes(text)).length, 0);
}

test("D1 the keys file is read at every vendor choice and a bad file is logged once per change", async (t) => {
	const ctx = await withServer(t);
	const vendor = async () => {
		const out = await postJson(ctx, "/api/live/vendor", { convId: "k1" });
		assert.equal(out.status, 200);
		return out.body.vendor;
	};
	assert.equal(await vendor(), "webspeech");
	const file = path.join(ctx.home, "live-keys.json");
	fs.writeFileSync(file, JSON.stringify({ gemini: "test-gemini-key" }));
	assert.equal(await vendor(), "gemini-live");
	fs.writeFileSync(file, "{ not json");
	for (let i = 0; i < 3; i += 1) assert.equal(await vendor(), "webspeech");
	assert.equal(logCount(ctx.home, "live keys not loaded"), 1);
	fs.writeFileSync(file, "{ still not json");
	assert.equal(await vendor(), "webspeech");
	assert.equal(logCount(ctx.home, "live keys not loaded"), 2);
	assert.deepEqual(ctx.fetches, []);
});

test("D8 a paid start refused for no credit makes the next choice fall back and that talk keeps its browser-voice watch", async (t) => {
	const ctx = await withServer(t, { keys: { gemini: "test-gemini-key" } });
	ctx.vendor.status = 402;
	const choose = async () => (await postJson(ctx, "/api/live/vendor", { convId: "f1" })).body;
	assert.equal((await choose()).vendor, "gemini-live");
	const paidWatch = postJson(ctx, "/api/live/watch", { convId: "f1", vendor: "gemini-live" });
	await watchHeld(ctx);
	const refused = await postJson(ctx, "/api/live/session", { convId: "f1", vendor: "gemini-live" });
	assert.deepEqual([refused.status, refused.body.code], [502, "vendor_refused"]);
	const next = await choose();
	assert.deepEqual([next.vendor, next.fallback], ["webspeech", { from: "gemini-live", reason: "크레딧 없음" }]);
	assert.equal(JSON.stringify([refused.body, next]).includes("test-gemini-key"), false);
	releaseWatches(ctx);
	await paidWatch;
	// The talk goes on with browser voice, also after the failed vendor's 10 minutes.
	ctx.clock.at += 11 * 60 * 1000;
	const kept = postJson(ctx, "/api/live/watch", { convId: "f1", vendor: "webspeech" });
	assert.equal(await Promise.race([kept.then((answer) => answer.body), ctx.timers.armed().then(() => "held")]), "held");
	releaseWatches(ctx);
	assert.deepEqual((await kept).body, { vendorAllowed: true });
});

test("D2 a typed turn reaches the model as the chief: own system prompt, warm, the roster in the prompt", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	assert.equal((await postJson(ctx, "/api/live/turn", { convId: "id1", turnId: "u1", text: "우리 팀은 어떻게 구성돼 있어" })).status, 200);
	const requests = fs.readdirSync(ctx.tmp.home).filter((name) => /^\d+\.json$/.test(name)).map((name) => JSON.parse(fs.readFileSync(path.join(ctx.tmp.home, name), "utf8")));
	const intake = requests.filter((request) => request.purpose === "intake");
	assert.equal(intake.length, 1);
	const [request] = intake;
	assert.equal(request.warm, true);
	assert.equal(request.systemPrompt.includes("OmO"), false);
	for (const name of ["총괄", "조직장", "브이레이"]) assert.ok(request.prompt.includes(name), name);
	assert.deepEqual(request.models, DEFAULT_POLICY.voice.brain.models);
});

test("D9 POST /api/live/greet answers the chief's greeting once and a bad conversation id with 400", async (t) => {
	const ctx = await withServer(t);
	await initOrg(ctx);
	const first = await postJson(ctx, "/api/live/greet", { convId: "gr1" });
	assert.equal(first.status, 200);
	assert.ok(first.body.say.includes("총괄"), first.body.say);
	assert.deepEqual((await postJson(ctx, "/api/live/greet", { convId: "gr1" })).body, { say: "말씀하세요." });
	const conversation = await (await fetch(`${ctx.base}/api/live/conversation/gr1`)).json();
	assert.deepEqual(conversation.turns.map((turn) => [turn.turnId, turn.role, turn.via, turn.text]), [["gr1-g1", "assistant", "greet", first.body.say], ["gr1-g2", "assistant", "greet", "말씀하세요."]]);
	const bad = await postJson(ctx, "/api/live/greet", { convId: "../x" });
	assert.deepEqual([bad.status, bad.body.code], [400, "bad_conv"]);
});

test("the runtime start brings the ignore file of an older organization home up to date", async (t) => {
	const tmp = makeTmpHome("server-live-");
	const home = path.join(tmp.home, "inbox");
	fs.mkdirSync(home, { recursive: true });
	let ctx = null;
	t.after(async () => {
		await ctx?.server.close();
		tmp.cleanup();
	});
	const ignore = path.join(tmp.home, "org", ".gitignore");
	ctx = await boot(tmp, home);
	await initOrg(ctx);
	await ctx.server.close();
	const fresh = fs.readFileSync(ignore, "utf8");
	// The home as an older version left it: no line for the records under office.
	fs.writeFileSync(ignore, fresh.split("\n").filter((line) => !line.startsWith("/office/")).join("\n"));
	assert.notEqual(fs.readFileSync(ignore, "utf8"), fresh);
	ctx = await boot(tmp, home);
	// Kernel commands run one at a time, so a refused command answers after the start's work.
	assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: "x1", verb: "no.such.verb", args: {} })).body.code, "bad_verb");
	assert.equal(fs.readFileSync(ignore, "utf8"), fresh);
});

test("the runtime start moves a version 1 policy to version 2 with one commit and leaves a version 2 policy alone", async (t) => {
	const tmp = makeTmpHome("server-live-");
	const home = path.join(tmp.home, "inbox");
	fs.mkdirSync(home, { recursive: true });
	let ctx = null;
	t.after(async () => {
		await ctx?.server.close();
		tmp.cleanup();
	});
	const orgDir = path.join(tmp.home, "org");
	const file = path.join(orgDir, "policy.json");
	const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
	const commits = () => Number(execFileSync("git", ["-C", orgDir, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
	const store = (value) => {
		fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
		execFileSync("git", ["-C", orgDir, "-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "--quiet", "-m", "stored policy", "--", "policy.json"]);
	};
	// Kernel commands run one at a time, so a refused command answers after the start's work.
	const settled = async (id) => assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: id, verb: "no.such.verb", args: {} })).body.code, "bad_verb");
	const window = { from: "23:00", to: "08:00" };
	ctx = await boot(tmp, home);
	await initOrg(ctx);
	await ctx.server.close();
	// The home as version 1 left it: the fixed window stored as its default.
	store({ ...read(), v: 1, nudge: { ...read().nudge, quiet: window } });
	const made = commits();
	ctx = await boot(tmp, home);
	await settled("x1");
	assert.deepEqual([read().v, read().nudge.quiet, commits()], [2, "auto", made + 1]);
	await ctx.server.close();
	// The same window chosen in version 2 is the owner's choice.
	store({ ...read(), nudge: { ...read().nudge, quiet: window } });
	const kept = commits();
	ctx = await boot(tmp, home);
	await settled("x2");
	assert.deepEqual([read().v, read().nudge.quiet, commits()], [2, window, kept]);
});

test("D11 the runtime start rewrites an older voice.md with one commit and a start with nothing to change commits nothing", async (t) => {
	const tmp = makeTmpHome("server-live-");
	const home = path.join(tmp.home, "inbox");
	fs.mkdirSync(home, { recursive: true });
	let ctx = null;
	t.after(async () => {
		await ctx?.server.close();
		tmp.cleanup();
	});
	const orgDir = path.join(tmp.home, "org");
	const voice = path.join(orgDir, "voice.md");
	const commits = () => Number(execFileSync("git", ["-C", orgDir, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
	// Kernel commands run one at a time, so a refused command answers after the start's scaffold.
	const settled = async () => {
		ctx.n += 1;
		assert.equal((await postJson(ctx, "/api/org/cmd", { commandId: `x${ctx.n}`, verb: "no.such.verb", args: {} })).body.code, "bad_verb");
	};
	ctx = await boot(tmp, home);
	await initOrg(ctx);
	await ctx.server.close();
	// The home as an older version left it: its voice.md at layer version 1, committed.
	fs.writeFileSync(voice, "<!-- omo-org layer=voice v=1 id=voice -->\n# 옛 규칙\n");
	execFileSync("git", ["-C", orgDir, "-c", "core.autocrlf=false", "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "--quiet", "-m", "old voice", "--", "voice.md"]);
	const made = commits();
	ctx = await boot(tmp, home);
	await settled();
	assert.equal(fs.readFileSync(voice, "utf8").split("\n")[0], marker("voice", "voice"));
	assert.equal(commits(), made + 1);
	await ctx.server.close();
	ctx = await boot(tmp, home);
	await settled();
	assert.equal(commits(), made + 1);
});
