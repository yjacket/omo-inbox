import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { speakable as scrub } from "../src/brief.mjs";
import { claimsWithoutTool, createLive, loadKeys, toolSchemas, vendorFor } from "../src/live.mjs";
import { cancel, confirm, createDraft, readback, revise } from "../src/org/intake.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { answer } from "../src/org/proposals.mjs";
import { OrgError } from "../src/org/store.mjs";
import { initialState, reduce } from "../web/live-core.js";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

test("a card voice session uses an allowed vendor without conversation tools or context", async (t) => {
	const ctx = setup({ keys: { openai: OPENAI_KEY, gemini: GEMINI_KEY }, voice: { allowed: ["openai-live", "gemini-live"] } });
	t.after(ctx.cleanup);
	assert.deepEqual(ctx.live.inputVendors(), ["openai-live", "gemini-live"]);
	for (const vendor of ctx.live.inputVendors()) {
		const claim = { convId: `card-${vendor}`, vendor, dictation: true };
		assert.deepEqual(await ctx.live.watch({ ...claim, ready: true }), { vendorAllowed: true });
		const session = await ctx.live.session({ ...claim, sdp: "v=0 offer" });
		if (vendor === "openai-live") {
			const sessionConfig = ctx.fetches.at(-1).body.session;
			assert.deepEqual(sessionConfig.delegation.responses.tools, []);
			assert.match(sessionConfig.instructions, /transcribe only/);
		} else {
			assert.equal(Object.hasOwn(session.setup.setup, "tools"), false);
			assert.deepEqual(session.setup.setup.inputAudioTranscription, {});
		}
		assert.equal(ctx.live.sessionEnded(claim), true);
		assert.deepEqual((await ctx.live.conversation(claim.convId)).turns, []);
	}
});

const LIVE_TOOLS = ["get_brief", "org_status", "org_overview", "draft_instruction", "revise_instruction", "confirm_instruction", "cancel_instruction", "next_item", "answer", "later", "topic", "where_are_we", "say_to_session", "show", "proposal_signal", "ask_chief", "chief_status"];
const START = Date.UTC(2026, 11, 8, 1, 0, 0);
const MINUTE = 60 * 1000;
const OPENAI_KEY = "sk-test-openai-0123456789abcdefXYZ";
const GEMINI_KEY = "test-gemini-key";
const REGISTRY = {
	v: 1,
	orgs: [{ id: "dev", name: "개발", headId: "lead", finalGoals: [], budget: { period: "week", usd: 100 }, remote: null }],
	personas: [{ id: "lead", org: "dev", kind: "head", name: "한결", role: "개발 팀장", state: "active" }],
	bannedNames: [],
};
/** What org.query.state() answers: a chief, a head and one role persona. */
const ORG_STATE = {
	paused: false,
	orgs: [{ id: "dev", name: "개발", headId: "lead", finalGoals: [], goals: [{ id: "g-1", title: "출시", state: "open" }] }],
	personas: [
		{ id: "chief", org: "office", kind: "chief", name: "단비", mission: "소유자를 돕는다", owns: [], running: false },
		{ id: "lead", org: "dev", kind: "head", name: "한결", mission: "", owns: [], running: false },
		{ id: "ui", org: "dev", kind: "role", name: "새봄", mission: "", owns: ["화면"], running: false },
	],
	counts: { active: 2, done: 1 },
	openProposals: 1,
};

/** `deliver` stands for the server's facade, which sends a confirmed session message itself. */
function fakeOrg({ on = true, deliver = () => true } = {}) {
	const drafts = new Map();
	const created = [];
	const commands = [];
	const proposals = new Map([
		["p-261208-spend1", { id: "p-261208-spend1", state: "open", question: "이대로 할까요?", revisions: [{ n: 1 }], effect: { kind: "spend", reversible: "yes" }, options: [{ value: "raise", label: "올리기" }] }],
		["p-261208-merge1", {
			id: "p-261208-merge1", state: "open", question: "이대로 할까요?", revisions: [{ n: 1 }], effect: { kind: "merge", reversible: "yes" },
			options: [{ value: "merge", label: "두 팀 합치기" }, { value: "keep", label: "그대로 두기" }],
		}],
	]);
	const digest = [{ id: "w-261208-aaaaaa", kind: "report", speakable: "한결: 끝났습니다.", card: { title: "보고", lines: ["끝"] } }];
	const personaSessions = new Set(["sid-persona"]);
	let next = 0;
	const ok = (result) => ({ ok: true, result });
	const handlers = {
		"inquiry.open": () => ok({ docketId: "k-261208-aaaaaa", state: "queued", existing: false }),
		"work.draft": (args) => {
			const draft = createDraft(args, { now: START, makeId: (prefix) => `${prefix}-261208-${String((next += 1)).padStart(6, "0")}`, registry: REGISTRY });
			drafts.set(draft.id, draft);
			return ok({ draft });
		},
		"work.revise": (args) => {
			const draft = revise(drafts.get(args.draftId), args.patch, { registry: REGISTRY });
			drafts.set(draft.id, draft);
			return ok({ draft });
		},
		"work.confirm": (args) => {
			const draft = drafts.get(args.draftId);
			const verdict = confirm(draft, { utterance: args.utterance, tap: args.tap, via: args.via }, DEFAULT_POLICY);
			if (!verdict.ok) return verdict;
			drafts.set(draft.id, { ...draft, state: "confirmed" });
			if (verdict.work) created.push(verdict.work);
			return ok(verdict.work ? { workId: "w-261208-bbbbbb" } : { message: verdict.message, delivered: deliver(verdict.message) });
		},
		"work.cancel": (args) => {
			drafts.set(args.draftId, cancel(drafts.get(args.draftId)));
			return ok({});
		},
		"proposal.answer": (args) => {
			const { proposal, ...verdict } = answer(proposals.get(args.proposalId), args, { now: START, policy: DEFAULT_POLICY });
			if (proposal) proposals.set(args.proposalId, proposal);
			return verdict.ok ? ok({}) : verdict;
		},
	};
	return {
		drafts, created, commands, proposals, personaSessions, digest,
		exists: () => on,
		execute: async (command) => {
			commands.push(command);
			return handlers[command.verb](command.args);
		},
		query: {
			proposals: ({ id }) => [proposals.get(id)].filter(Boolean),
			state: () => ORG_STATE,
			digest: () => digest.slice(0, 1),
			actorForSession: (sessionId) => (personaSessions.has(sessionId) ? { kind: "head", personaId: "lead" } : null),
			whereAreWe: () => ({ current: { title: "출시" }, open: [], parked: [] }),
			inquiries: () => [],
		},
	};
}

function setup({ keys = {}, env = {}, voice = {}, config = {}, model, fetchImpl, on = true, speakable = (text, max) => text.slice(0, max), titles = { "sid-free": "빌드 서버" } } = {}) {
	const { home, cleanup } = makeTmpHome("live-test-");
	const clock = { ms: START };
	const timers = [];
	const fetches = [];
	const sends = [];
	const completes = [];
	const logs = [];
	const box = { policy: { ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, ...voice } } };
	// The key file as the server reads it at every call: a test changes it in place.
	const keyFile = { openai: null, gemini: null, ...keys };
	const org = fakeOrg({ on, deliver: (message) => (sends.push(message), true) });
	const fetchFake = fetchImpl ?? (async (url, init) => {
		fetches.push({ url, init, body: JSON.parse(init.body) });
		const answer = url.includes("auth_tokens") ? { name: "auth_tokens/eph-1" } : { session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } };
		return { ok: true, status: 200, json: async () => answer };
	});
	const live = createLive({
		home,
		now: () => clock.ms,
		fetchImpl: fetchFake,
		keys: () => keyFile,
		config,
		env,
		policy: () => box.policy,
		org,
		inbox: { brief: async () => ({ text: "세션: 2건." }), title: async (session) => titles[session] ?? null },
		model: model ?? { complete: async (request) => (completes.push(request), { ok: false, code: "unavailable" }) },
		speakable,
		voiceText: () => "음성 비서 규칙",
		log: (line) => logs.push(line),
		setTimer: (fn, ms) => {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer: (timer) => {
			timer.cleared = true;
		},
	});
	return { live, home, cleanup, clock, timers, fetches, sends, completes, logs, box, org, keyFile };
}

let turnNo = 0;
async function start(ctx, convId, vendor, extra = {}) {
	ctx.live.watch({ convId, vendor });
	return ctx.live.session({ convId, vendor, ...extra });
}

// A stream whose page watches once a minute.
function stream(ctx, convId, vendor, ms) {
	for (let left = ms; left > 0; left -= MINUTE) {
		ctx.clock.ms += Math.min(left, MINUTE);
		ctx.live.watch({ convId, vendor });
	}
}

const say = (live, convId, role, text) => live.appendTurn({ convId, turnId: `t${(turnNo += 1)}`, role, via: role === "owner" ? "speech" : "vendor", text, final: true });

async function draftAndRead(ctx, convId, args) {
	const result = await ctx.live.tool({ convId, id: `call-${(turnNo += 1)}`, name: "draft_instruction", args });
	await say(ctx.live, convId, "assistant", result.speech);
	return result;
}

test("loadKeys reads the key file first, then the env vars", () => {
	const keys = loadKeys({ home: "/h", env: { OPENAI_API_KEY: "env-o", GEMINI_API_KEY: "env-g" }, read: (file) => (file.endsWith("live-keys.json") ? JSON.stringify({ openai: "file-o" }) : null) });
	assert.deepEqual(keys, { openai: "file-o", gemini: "env-g" });
	assert.deepEqual(loadKeys({ home: "/h", env: {}, read: () => null }), { openai: null, gemini: null });
});

test("toolSchemas declares every LIVE TOOL", () => {
	assert.deepEqual(toolSchemas().map((tool) => tool.name), LIVE_TOOLS);
	for (const tool of toolSchemas()) assert.equal(tool.parameters.type, "object");
});

test("vendorFor picks by key, allow list, fake flag and metered minutes", () => {
	const policy = (voice) => ({ ...DEFAULT_POLICY, voice: { ...DEFAULT_POLICY.voice, ...voice } });
	const both = { openai: "o", gemini: "g" };
	assert.equal(vendorFor({}, { openai: null, gemini: null }, {}, policy({}), 0), "webspeech");
	assert.equal(vendorFor({}, both, {}, policy({}), 0), "openai-live");
	assert.equal(vendorFor({}, { openai: null, gemini: "g" }, {}, policy({}), 0), "gemini-live");
	assert.equal(vendorFor({}, both, { INBOX_LIVE_FAKE: "1" }, policy({}), 0), "fake");
	assert.equal(vendorFor({}, both, { INBOX_LIVE_FAKE: "1" }, policy({ allowed: [] }), 0), "text");
	assert.equal(vendorFor({ live: { vendor: "gemini-live" } }, both, {}, policy({}), 0), "gemini-live");
	assert.equal(vendorFor({}, both, {}, policy({ allowed: ["gemini-live", "webspeech"] }), 0), "gemini-live");
	assert.equal(vendorFor({}, both, {}, policy({}), 120), "webspeech");
	assert.equal(vendorFor({}, both, {}, policy({ allowed: ["openai-live"] }), 120), "text");
});

test("choose answers the vendor and the limits and contacts nobody", async () => {
	const none = setup();
	assert.deepEqual(await none.live.choose({ convId: "c1" }), { vendor: "webspeech", limits: { idleEndMin: 5, rate: 1, maxSessionMin: 120 }, fallback: null });
	none.cleanup();
	const empty = setup({ keys: { openai: OPENAI_KEY, gemini: GEMINI_KEY }, voice: { allowed: [] } });
	assert.equal((await empty.live.choose({ convId: "c1" })).vendor, "text");
	assert.equal(empty.fetches.length, 0);
	empty.cleanup();
	const speech = setup({ keys: { openai: OPENAI_KEY }, voice: { allowed: ["webspeech"] } });
	assert.equal((await speech.live.choose({ convId: "c1" })).vendor, "webspeech");
	assert.deepEqual(await speech.live.session({ convId: "c1", vendor: "webspeech" }), { vendor: "webspeech", limits: { idleEndMin: 5, rate: 1, maxSessionMin: 120 } });
	assert.equal(speech.fetches.length, 0);
	speech.cleanup();
});

test("openai-live posts one session with the tools and the SDP and returns the answer SDP", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY } });
	const answer = await start(ctx, "c1", "openai-live", { sdp: "v=0 offer" });
	assert.equal(ctx.fetches.length, 1);
	const [call] = ctx.fetches;
	assert.equal(call.url, "https://api.openai.com/v1/live/sessions");
	assert.equal(call.init.headers.authorization, `Bearer ${OPENAI_KEY}`);
	assert.equal(call.body.session.model, "gpt-live-1.1");
	assert.equal(call.body.session.audio.output.voice, "noeul");
	assert.equal(call.body.session.delegation.responses.model, "gpt-6-luna");
	assert.deepEqual(call.body.session.delegation.responses.tools.map((tool) => tool.name), LIVE_TOOLS);
	assert.equal(call.body.transport.sdp, "v=0 offer");
	assert.equal(answer.sdp, "v=0 answer");
	assert.equal(JSON.stringify(answer).includes(OPENAI_KEY), false);
	ctx.cleanup();
});

test("openai-live without sdp answers need_sdp and fetches nothing; a stale vendor answers vendor_changed", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY } });
	ctx.live.watch({ convId: "c1", vendor: null });
	await assert.rejects(ctx.live.session({ convId: "c1", vendor: "openai-live" }), { code: "need_sdp" });
	await assert.rejects(ctx.live.session({ convId: "c1", vendor: "gemini-live" }), { code: "vendor_changed" });
	assert.equal(ctx.fetches.length, 0);
	ctx.cleanup();
});

test("gemini-live makes exactly one token request and returns a setup frame", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const answer = await start(ctx, "c1", "gemini-live");
	assert.equal(ctx.fetches.length, 1);
	const [call] = ctx.fetches;
	assert.equal(call.url, "https://generativelanguage.googleapis.com/v1beta/auth_tokens");
	assert.equal(call.init.headers["x-goog-api-key"], GEMINI_KEY);
	assert.equal(call.body.uses, 1);
	assert.equal(Date.parse(call.body.newSessionExpireTime), START + MINUTE);
	assert.equal(answer.token, "auth_tokens/eph-1");
	assert.match(answer.wsUrl, /^wss:\/\/generativelanguage\.googleapis\.com\//);
	assert.equal(Object.keys(answer.setup)[0], "setup");
	assert.equal(answer.setup.setup.model, "models/gemini-4-live");
	assert.deepEqual(answer.setup.setup.tools[0].functionDeclarations.map((tool) => tool.name), LIVE_TOOLS);
	for (const key of ["inputAudioTranscription", "outputAudioTranscription", "sessionResumption", "contextWindowCompression"]) assert.ok(answer.setup.setup[key]);
	ctx.cleanup();
});

test("a fetch error holding the key yields a message without the key", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY }, fetchImpl: async () => { throw new Error(`refused for key ${OPENAI_KEY}`); } });
	const error = await start(ctx, "c1", "openai-live", { sdp: "v=0" }).catch((caught) => caught);
	assert.ok(error instanceof OrgError);
	assert.equal(error.code, "vendor_unreachable");
	assert.equal(error.message.includes(OPENAI_KEY), false);
	assert.equal(ctx.logs.some((line) => line.includes(OPENAI_KEY)), false);
	ctx.cleanup();
});

test("two paid sessions on one day: the second gets maxSessionMin minus the first one's elapsed minutes", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const first = await start(ctx, "c1", "gemini-live");
	assert.equal(first.limits.maxSessionMin, 120);
	stream(ctx, "c1", "gemini-live", 10 * MINUTE);
	const second = await start(ctx, "c2", "gemini-live");
	assert.equal(second.limits.maxSessionMin, 110);
	const stored = JSON.parse(fs.readFileSync(path.join(ctx.home, "data", "live", "sessions.json"), "utf8")).sessions;
	assert.equal(stored.length, 2);
	ctx.cleanup();
});

test("a day whose metered minutes reached the cap answers webspeech, else text", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	await start(ctx, "c1", "gemini-live");
	ctx.clock.ms += 120 * MINUTE;
	assert.equal(ctx.live.sessionEnded({ convId: "c1" }), true);
	assert.equal((await ctx.live.choose({ convId: "c2" })).vendor, "webspeech");
	ctx.box.policy = { ...ctx.box.policy, voice: { ...ctx.box.policy.voice, allowed: ["gemini-live"] } };
	assert.equal((await ctx.live.choose({ convId: "c2" })).vendor, "text");
	ctx.cleanup();
});

test("draft_instruction calls the org facade and reads the draft back", async () => {
	const ctx = setup();
	const result = await ctx.live.tool({ convId: "c1", id: "call-a", name: "draft_instruction", args: { title: "배포 점검", body: "배포를 점검해", tap: true } });
	assert.equal(result.ok, true);
	const [command] = ctx.org.commands;
	assert.equal(command.verb, "work.draft");
	assert.deepEqual(command.actor, { kind: "owner", personaId: null });
	assert.equal(command.args.via, "voice");
	assert.equal("tap" in command.args, false);
	const draft = ctx.org.drafts.get(result.draft.id);
	assert.ok(result.speech.startsWith(readback(draft, REGISTRY)));
	ctx.cleanup();
});

test("confirm_instruction requires the card without and after a spoken yes", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const drafted = await ctx.live.tool({ convId: "c1", id: "d1", name: "draft_instruction", args: { title: "배포", body: "점검해" } });
	const confirm = (id) => ctx.live.tool({ convId: "c1", id, name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	await say(ctx.live, "c1", "assistant", drafted.speech);
	assert.equal((await confirm("early")).code, "needs_tap");
	await say(ctx.live, "c1", "owner", "네");
	assert.equal((await confirm("after")).code, "needs_tap");
	assert.equal(ctx.org.created.length, 0);
	assert.equal((await ctx.live.conversation("c1")).draft.id, drafted.draft.id);
});

test("a confirm with a new number creates nothing and leaves the draft unchanged", async () => {
	const ctx = setup();
	const drafted = await draftAndRead(ctx, "c1", { title: "회의", body: "3시에 회의 잡아" });
	const before = structuredClone(ctx.org.drafts.get(drafted.draft.id));
	await say(ctx.live, "c1", "owner", "응 5시로");
	const result = await ctx.live.tool({ convId: "c1", id: "call-n", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	assert.equal(result.code, "needs_tap");
	assert.equal(ctx.org.created.length, 0);
	assert.deepEqual(ctx.org.drafts.get(drafted.draft.id), before);
	ctx.cleanup();
});

const storedSessions = (ctx) => JSON.parse(fs.readFileSync(path.join(ctx.home, "data", "live", "sessions.json"), "utf8")).sessions;

test("a paid session starts only while the page's watch is alive, and its entry is seen from the start", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const begin = () => ctx.live.session({ convId: "c1", vendor: "gemini-live" });
	await assert.rejects(begin(), { code: "no_watch" });
	ctx.live.watch({ convId: "c1", vendor: null });
	ctx.clock.ms += 91 * 1000;
	await assert.rejects(begin(), { code: "no_watch" });
	assert.equal(ctx.fetches.length, 0);
	assert.equal(fs.existsSync(path.join(ctx.home, "data", "live", "sessions.json")), false);
	ctx.live.watch({ convId: "c1", vendor: null });
	ctx.clock.ms += 90 * 1000;
	await begin();
	assert.equal(ctx.fetches.length, 1);
	const [entry] = storedSessions(ctx);
	assert.equal(entry.lastSeenAt, entry.startedAt);
	ctx.cleanup();
});

test("a connect that fails costs no more than the time up to the last watch", async () => {
	for (const vendor of ["gemini-live", null]) {
		const ctx = setup({ keys: { gemini: GEMINI_KEY } });
		ctx.live.watch({ convId: "c1", vendor });
		await ctx.live.session({ convId: "c1", vendor: "gemini-live" });
		ctx.clock.ms += 180 * MINUTE;
		assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 120, String(vendor));
		ctx.cleanup();
	}
});

test("a start after a pause counts the two streams and not the pause", async () => {
	for (const pause of [30, 180]) {
		const ctx = setup({ keys: { gemini: GEMINI_KEY } });
		await start(ctx, "c1", "gemini-live");
		stream(ctx, "c1", "gemini-live", 10 * MINUTE);
		ctx.clock.ms += pause * MINUTE;
		ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
		assert.deepEqual(await ctx.live.choose({ convId: "c1" }), { vendor: "gemini-live", limits: { idleEndMin: 5, rate: 1, maxSessionMin: 110 }, fallback: null }, String(pause));
		await ctx.live.session({ convId: "c1", vendor: "gemini-live" });
		stream(ctx, "c1", "gemini-live", 5 * MINUTE);
		assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 105, String(pause));
		assert.deepEqual(storedSessions(ctx).map((entry) => entry.endedAt), [START + 10 * MINUTE, null]);
		ctx.cleanup();
	}
});

test("a reconnect reuses a fresh entry, and an end reported on the first sighting after a pause leaves the pause out", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	await start(ctx, "c1", "gemini-live");
	stream(ctx, "c1", "gemini-live", 10 * MINUTE);
	await start(ctx, "c1", "gemini-live");
	assert.equal(storedSessions(ctx).length, 1);
	ctx.clock.ms += 30 * MINUTE;
	ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
	ctx.live.sessionEnded({ convId: "c1" });
	assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 110);
	ctx.cleanup();
});

test("an ended session is measured by the server clock, whatever the caller passes", async () => {
	for (const extra of [{ minutes: 0 }, {}]) {
		const ctx = setup({ keys: { gemini: GEMINI_KEY } });
		await start(ctx, "c1", "gemini-live");
		ctx.clock.ms += 119 * MINUTE;
		assert.equal(ctx.live.sessionEnded({ convId: "c1", ...extra }), true);
		assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 1, JSON.stringify(extra));
		assert.equal(storedSessions(ctx)[0].endedAt, START + 119 * MINUTE);
		ctx.cleanup();
	}
});

test("a session last seen over 90 seconds ago counts up to that sighting and is not ended", async () => {
	const cases = [
		{ name: "seen 30 minutes ago", quietMs: 30 * MINUTE, left: 100 },
		{ name: "seen 30 seconds ago", quietMs: MINUTE / 2, left: 99 },
	];
	for (const { name, quietMs, left } of cases) {
		const ctx = setup({ keys: { gemini: GEMINI_KEY } });
		await start(ctx, "c1", "gemini-live");
		stream(ctx, "c1", "gemini-live", 20 * MINUTE);
		ctx.clock.ms += quietMs;
		assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, left, name);
		assert.equal(storedSessions(ctx)[0].endedAt, null, name);
		ctx.cleanup();
	}
});

test("a watch after a gap counts the gap and everything after it", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const watch = () => ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
	await start(ctx, "c1", "gemini-live");
	watch();
	ctx.clock.ms += 100 * 1000;
	assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 120);
	watch();
	ctx.clock.ms += 50 * MINUTE;
	watch();
	assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 68);
	ctx.cleanup();
});

test("a session over midnight counts today's part only and can still be ended", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const localMidnight = Date.UTC(2026, 11, 8, 15, 0, 0);
	ctx.clock.ms = localMidnight - 10 * MINUTE;
	await start(ctx, "c1", "gemini-live");
	stream(ctx, "c1", "gemini-live", 40 * MINUTE);
	assert.equal((await start(ctx, "c2", "gemini-live")).limits.maxSessionMin, 90);
	assert.equal(ctx.live.sessionEnded({ convId: "c1" }), true);
	assert.equal((await ctx.live.choose({ convId: "c3" })).limits.maxSessionMin, 90);
	ctx.cleanup();
});

test("sessions.json drops a session that ended before the current local day", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	await start(ctx, "c1", "gemini-live");
	ctx.clock.ms += MINUTE;
	ctx.live.sessionEnded({ convId: "c1" });
	ctx.clock.ms += 24 * 60 * MINUTE;
	await start(ctx, "c2", "gemini-live");
	assert.deepEqual(storedSessions(ctx).map((entry) => entry.convId), ["c2"]);
	ctx.cleanup();
});

test("an entry whose computed end was yesterday is dropped, an open one seen a moment ago stays", async () => {
	for (const seen of [true, false]) {
		const ctx = setup({ keys: { gemini: GEMINI_KEY } });
		await start(ctx, "c1", "gemini-live");
		if (seen) {
			ctx.clock.ms += MINUTE;
			ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
		}
		ctx.clock.ms += 24 * 60 * MINUTE;
		await start(ctx, "c2", "gemini-live");
		assert.deepEqual(storedSessions(ctx).map((entry) => entry.convId), ["c2"], `seen ${seen}`);
		ctx.cleanup();
	}
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	const localMidnight = Date.UTC(2026, 11, 8, 15, 0, 0);
	ctx.clock.ms = localMidnight - MINUTE;
	await start(ctx, "c1", "gemini-live");
	ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
	ctx.clock.ms = localMidnight + MINUTE / 3;
	await start(ctx, "c2", "gemini-live");
	assert.deepEqual(storedSessions(ctx).map((entry) => entry.convId), ["c1", "c2"]);
	ctx.cleanup();
});

test("a paid watch on a conversation without an entry starts one whose minutes count", async () => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	ctx.live.watch({ convId: "c0", vendor: "webspeech" });
	ctx.live.watch({ convId: "c1", vendor: "gemini-live" });
	assert.deepEqual(storedSessions(ctx).map((entry) => [entry.convId, entry.vendor, entry.startedAt, entry.maxSessionMin]), [["c1", "gemini-live", START, 120]]);
	stream(ctx, "c1", "gemini-live", 10 * MINUTE);
	assert.equal((await ctx.live.choose({ convId: "c2" })).limits.maxSessionMin, 110);
	assert.equal(storedSessions(ctx).length, 1);
	ctx.cleanup();
});

test("a policy time zone that is no offset is refused with bad_tz", async () => {
	const ctx = setup();
	ctx.box.policy = { ...ctx.box.policy, tz: "Asia/Seoul" };
	await assert.rejects(ctx.live.choose({ convId: "c1" }), { code: "bad_tz" });
	ctx.cleanup();
});

test("answer on a spend proposal returns needs_tap and the proposal stays open", async () => {
	const ctx = setup();
	const result = await ctx.live.tool({ convId: "c1", id: "call-d", name: "answer", args: { proposalId: "p-261208-spend1", choice: "raise", tap: true } });
	assert.equal(result.code, "needs_tap");
	assert.equal(typeof result.speech, "string");
	assert.equal(ctx.org.proposals.get("p-261208-spend1").state, "open");
	assert.equal(ctx.org.commands.length, 0);
	ctx.cleanup();
});

test("with no organization the org tools return org_off", async () => {
	const ctx = setup({ on: false });
	for (const name of ["org_status", "draft_instruction", "next_item", "answer", "where_are_we", "say_to_session"]) {
		const result = await ctx.live.tool({ convId: "c1", id: `off-${name}`, name, args: { title: "a", body: "b", proposalId: "p", thread: "s", text: "t" } });
		assert.equal(result.code, "org_off", name);
	}
	assert.equal((await ctx.live.tool({ convId: "c1", id: "brief", name: "get_brief", args: {} })).ok, true);
	assert.equal(ctx.org.commands.length, 0);
	ctx.cleanup();
});

test("next_item hands the same item over twice without an acknowledgement and issues no command", async () => {
	const ctx = setup();
	const first = await ctx.live.tool({ convId: "c1", id: "n1", name: "next_item", args: {} });
	const second = await ctx.live.tool({ convId: "c1", id: "n2", name: "next_item", args: {} });
	assert.deepEqual(first.item, { kind: "report", id: "w-261208-aaaaaa" });
	assert.deepEqual(second.item, first.item);
	assert.equal(ctx.org.commands.length, 0);
	ctx.cleanup();
});

test("say_to_session delivers nothing before the draft is confirmed and refuses a persona's session", async () => {
	const ctx = setup();
	const persona = await ctx.live.tool({ convId: "c1", id: "s0", name: "say_to_session", args: { thread: "sid-persona", text: "안녕" } });
	assert.equal(persona.code, "persona_session");
	const drafted = await ctx.live.tool({ convId: "c1", id: "s1", name: "say_to_session", args: { thread: "sid-free", text: "빌드 다시 돌려" } });
	assert.equal(drafted.ok, true);
	assert.equal(ctx.sends.length, 0);
	await say(ctx.live, "c1", "assistant", drafted.speech);
	assert.equal(ctx.sends.length, 0);
	await say(ctx.live, "c1", "owner", "응");
	const done = await ctx.live.tool({ convId: "c1", id: "s2", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	assert.equal(done.code, "needs_tap");
	assert.deepEqual(ctx.sends, []);
	ctx.cleanup();
});

test("a persona's session cannot be addressed by a draft, a revision or a confirm", async () => {
	const ctx = setup();
	const call = (id, name, args) => ctx.live.tool({ convId: "c1", id, name, args });
	const direct = await call("p0", "draft_instruction", { to: { session: "sid-persona" }, title: "", body: "안녕" });
	assert.equal(direct.code, "persona_session");
	assert.equal(ctx.org.drafts.size, 0);
	assert.equal(ctx.org.commands.length, 0);
	const drafted = await draftAndRead(ctx, "c1", { to: { session: "sid-free" }, title: "", body: "빌드 3번 돌려" });
	const before = structuredClone(ctx.org.drafts.get(drafted.draft.id));
	const revised = await call("p1", "revise_instruction", { draftId: drafted.draft.id, patch: { to: { session: "sid-persona" } } });
	assert.equal(revised.code, "persona_session");
	assert.deepEqual(ctx.org.drafts.get(drafted.draft.id), before);
	assert.equal(ctx.org.commands.some((command) => command.verb === "work.revise"), false);
	ctx.org.personaSessions.add("sid-free");
	await say(ctx.live, "c1", "owner", "응");
	const confirmed = await call("p2", "confirm_instruction", { draftId: drafted.draft.id });
	assert.equal(confirmed.code, "needs_tap");
	assert.equal(ctx.org.commands.some((command) => command.verb === "work.confirm"), false);
	assert.equal(ctx.sends.length, 0);
	ctx.cleanup();
});

const unspaced = (text) => text.replace(/\s+/g, "");
const THREE_SENTENCES = "빌드 돌려. 로그 확인해. 결과 알려줘.";

test("a three-sentence session message is spoken whole and a yes sends nothing", async () => {
	const ctx = setup();
	const drafted = await ctx.live.tool({ convId: "c1", id: "w0", name: "say_to_session", args: { thread: "sid-free", text: THREE_SENTENCES } });
	assert.ok(unspaced(drafted.speech).includes(unspaced(THREE_SENTENCES)));
	await say(ctx.live, "c1", "assistant", drafted.speech);
	await say(ctx.live, "c1", "owner", "응");
	for (const id of ["w1", "w2"]) await ctx.live.tool({ convId: "c1", id, name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	assert.deepEqual(ctx.sends, []);
	ctx.cleanup();
});

test("a typed turn answers a session message with its whole read-back, whatever the model says", async () => {
	for (const modelSay of ["", "이렇게 보낼까요?"]) {
		const replies = [{ say: "", tool: { name: "say_to_session", args: { thread: "sid-free", text: THREE_SENTENCES } } }, { say: modelSay, tool: null }];
		const ctx = setup({ model: { complete: async () => ({ ok: true, text: JSON.stringify(replies.shift()) }) } });
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "전해 줘" });
		assert.ok(unspaced(answer.say).includes(unspaced(THREE_SENTENCES)), modelSay);
		ctx.cleanup();
	}
});

test("a session message voice cannot carry whole needs a tap and is not sent", async () => {
	const cases = [
		{ name: "longer than maxChars", options: { voice: { maxChars: 20 } }, body: THREE_SENTENCES + "\n끝나면 다시 알려줘." },
		{ name: "the scrub removes a part", options: { speakable: scrub }, body: "https://example.com/build 열어 봐" },
	];
	for (const { name, options, body } of cases) {
		const ctx = setup(options);
		const drafted = await ctx.live.tool({ convId: "c1", id: "l0", name: "say_to_session", args: { thread: "sid-free", text: body } });
		await say(ctx.live, "c1", "assistant", body);
		await say(ctx.live, "c1", "owner", "응");
		const result = await ctx.live.tool({ convId: "c1", id: "l1", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
		assert.equal(result.ok, false, name);
		assert.equal(result.code, "needs_tap", name);
		for (const answered of [drafted, result]) {
			assert.equal(answered.card, undefined, name);
			assert.equal(answered.draft.body, body, name);
			assert.ok(answered.draft.readback.includes(body), name);
		}
		assert.equal(ctx.org.commands.some((command) => command.verb === "work.confirm"), false, name);
		assert.equal(ctx.sends.length, 0, name);
		ctx.cleanup();
	}
});

test("the server names a session by its title, on the draft and on a new addressee", async () => {
	const ctx = setup({ titles: { "sid-free": "빌드 서버", "sid-docs": "문서 정리" } });
	const call = (id, name, args) => ctx.live.tool({ convId: "c1", id, name, args });
	const drafted = await call("n0", "draft_instruction", { to: { session: "sid-free", name: "모델이 지은 이름" }, title: "", body: "다시 돌려" });
	assert.deepEqual(drafted.draft.to, { session: "sid-free", name: "빌드 서버" });
	assert.ok(drafted.speech.includes("빌드 서버"));
	assert.equal(drafted.speech.includes("sid-free"), false);
	const revised = await call("n1", "revise_instruction", { draftId: drafted.draft.id, patch: { to: { session: "sid-docs" } } });
	assert.deepEqual(revised.draft.to, { session: "sid-docs", name: "문서 정리" });
	assert.ok(revised.speech.includes("문서 정리"));
	ctx.cleanup();
});

test("a session voice cannot name needs a tap and its draft names it by id", async () => {
	for (const titles of [{}, { "sid-free": "https://example.com/x" }]) {
		const ctx = setup({ titles, speakable: scrub });
		const drafted = await ctx.live.tool({ convId: "c1", id: "u0", name: "say_to_session", args: { thread: "sid-free", text: "다시 돌려" } });
		await say(ctx.live, "c1", "assistant", "다시 돌려");
		await say(ctx.live, "c1", "owner", "응");
		const result = await ctx.live.tool({ convId: "c1", id: "u1", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
		assert.equal(result.code, "needs_tap");
		assert.equal(result.card, undefined);
		assert.equal(result.draft.body, "다시 돌려");
		if (!titles["sid-free"]) assert.ok(result.draft.readback.includes("sid-free"));
		assert.equal(ctx.sends.length, 0);
		ctx.cleanup();
	}
});

test("a typed turn answers a persona draft with the server's read-back", async () => {
	const replies = [{ say: "", tool: { name: "draft_instruction", args: { title: "배포 점검", body: "배포를 점검해" } } }, { say: "이렇게 보낼까요?", tool: null }];
	const ctx = setup({ model: { complete: async () => ({ ok: true, text: JSON.stringify(replies.shift()) }) } });
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "점검 시켜" });
	assert.ok(answer.say.startsWith(readback(ctx.org.drafts.get(answer.draft.id), REGISTRY)));
	ctx.cleanup();
});

function decisions(ctx) {
	const id = "p-261208-merge1";
	let calls = 0;
	const ask = (choice, args = {}) => ctx.live.tool({ convId: "c1", id: `q${(calls += 1)}`, name: "answer", args: { proposalId: id, choice, ...args } });
	const hear = async (text) => {
		await say(ctx.live, "c1", "assistant", text);
		await say(ctx.live, "c1", "owner", "네");
	};
	return { ask, hear, confirm: (choice) => ask(choice, { confirmed: true }), proposal: () => ctx.org.proposals.get(id) };
}

test("a decision answer is a presentation of the option, not a command", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const { ask, hear, confirm, proposal } = decisions(ctx);
	const shown = await ask("merge");
	assert.equal(shown.code, "needs_tap");
	assert.deepEqual(shown.card.decision.options.map(({ value }) => value), ["merge", "keep"]);
	assert.ok(shown.speech.includes("두 팀 합치기"));
	await hear(shown.speech);
	assert.equal((await confirm("merge")).code, "needs_tap");
	assert.equal(proposal().state, "open");
	assert.equal(ctx.org.commands.length, 0);
});

test("a session message without a body is never read back", async () => {
	const ctx = setup();
	const drafted = await ctx.live.tool({ convId: "c1", id: "e0", name: "say_to_session", args: { thread: "sid-free", text: "" } });
	await say(ctx.live, "c1", "assistant", "무엇을 보낼까요?");
	await say(ctx.live, "c1", "owner", "응");
	const result = await ctx.live.tool({ convId: "c1", id: "e1", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	assert.equal(result.code, "needs_tap");
	assert.equal(ctx.sends.length, 0);
	ctx.cleanup();
});

const LINKED_TITLE = "행사 포스터 https://example.com/poster 시안 두 개 만들어 줘";

test("a persona draft whose read-back the scrub would alter needs a tap and is never confirmed by voice", async () => {
	const ctx = setup({ speakable: scrub });
	const drafted = await ctx.live.tool({ convId: "c1", id: "k0", name: "draft_instruction", args: { title: LINKED_TITLE, body: "1안과 2안" } });
	assert.equal(drafted.code, "needs_tap");
	assert.equal(drafted.card, undefined);
	assert.ok(drafted.draft.readback.includes(LINKED_TITLE));
	assert.equal(drafted.draft.body, "1안과 2안");
	assert.equal(drafted.speech.includes("행사 포스터"), false);
	await say(ctx.live, "c1", "assistant", drafted.draft.readback);
	await say(ctx.live, "c1", "owner", "응");
	const result = await ctx.live.tool({ convId: "c1", id: "k1", name: "confirm_instruction", args: { draftId: drafted.draft.id } });
	assert.equal(result.ok, false);
	assert.equal(result.code, "needs_tap");
	assert.equal(result.speech, drafted.speech);
	assert.equal(result.card, undefined);
	assert.deepEqual(result.draft, drafted.draft);
	assert.deepEqual(ctx.org.commands.map((command) => command.verb), ["work.draft"]);
	assert.equal(ctx.org.created.length, 0);
	const revised = await ctx.live.tool({ convId: "c1", id: "k3", name: "revise_instruction", args: { draftId: drafted.draft.id, patch: { body: "3안" } } });
	assert.equal(revised.code, "needs_tap");
	assert.equal(revised.card, undefined);
	assert.equal(revised.speech, drafted.speech);
	assert.equal(revised.draft.body, "3안");
	ctx.cleanup();
});

test("a typed instruction voice cannot say in full is answered with the screen pointer and the draft alone", async () => {
	const ctx = setup({ speakable: scrub });
	const text = "행사 https://example.com/ref 포스터 만들어 줘";
	const opened = await ctx.live.turn({ convId: "c1", turnId: "u1", text });
	assert.equal(opened.say.includes("행사"), false);
	assert.deepEqual(opened.cards, []);
	assert.equal(opened.draft.body, text);
	assert.ok(opened.draft.readback.includes(text));
	await ctx.live.appendTurn({ convId: "c1", turnId: "a1", role: "assistant", via: "vendor", text: opened.say, final: true });
	const yes = await ctx.live.turn({ convId: "c1", turnId: "u2", text: "응" });
	assert.equal(yes.say, opened.say);
	assert.deepEqual(yes.cards, []);
	assert.deepEqual(yes.draft, opened.draft);
	assert.deepEqual(ctx.org.commands.map((command) => command.verb), ["work.draft"]);
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

const THREE_PART_TITLE = "포스터 만들어. 두 개로. 금요일까지.";

function instruction(ctx, title) {
	let calls = 0;
	const call = (name, args) => ctx.live.tool({ convId: "c1", id: `i${(calls += 1)}`, name, args });
	const yesAfter = async (heard, draftId) => {
		await say(ctx.live, "c1", "assistant", heard);
		await say(ctx.live, "c1", "owner", "응");
		return call("confirm_instruction", { draftId });
	};
	return { draft: () => call("draft_instruction", { title, body: "부탁해" }), yesAfter };
}

test("a title of three sentences is read back whole and a yes leaves the draft", async () => {
	const ctx = setup();
	const { draft, yesAfter } = instruction(ctx, THREE_PART_TITLE);
	const drafted = await draft();
	assert.ok(drafted.speech.includes(THREE_PART_TITLE));
	assert.equal((await yesAfter(drafted.speech, drafted.draft.id)).code, "needs_tap");
	await yesAfter(drafted.speech, drafted.draft.id);
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

test("an instruction whose read-back is longer than maxChars needs a tap and a yes creates nothing", async () => {
	const ctx = setup({ voice: { maxChars: 40 } });
	const title = "행사장 대관 계약하고 음향 장비와 출장 뷔페 견적까지 모두 받아 오기";
	const { draft, yesAfter } = instruction(ctx, title);
	const drafted = await draft();
	assert.equal(drafted.code, "needs_tap");
	assert.equal(drafted.card, undefined);
	assert.ok(drafted.draft.readback.includes(title));
	const result = await yesAfter(drafted.draft.readback, drafted.draft.id);
	assert.equal(result.code, "needs_tap");
	assert.equal(ctx.org.commands.some((command) => command.verb === "work.confirm"), false);
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

test("a session message needs a tap when the whole sentence, not only its body, is too long", async () => {
	const body = "캐시 지우고 다시 돌려";
	const ctx = setup({ voice: { maxChars: body.length + 2 } });
	const drafted = await ctx.live.tool({ convId: "c1", id: "z0", name: "say_to_session", args: { thread: "sid-free", text: body } });
	assert.equal(drafted.code, "needs_tap");
	ctx.cleanup();
});

test("a decision whose read-back voice cannot carry needs a tap, also on the yes", async () => {
	const ctx = setup({ voice: { maxChars: 5 } });
	const { ask, hear, confirm, proposal } = decisions(ctx);
	const asked = await ask("merge");
	assert.equal(asked.code, "needs_tap");
	assert.deepEqual(asked.card.decision.options.map(({ label }) => label), ["두 팀 합치기", "그대로 두기"]);
	assert.equal(asked.card.decision.id, proposal().id);
	await hear(asked.card.lines.join("\n"));
	const result = await confirm("merge");
	assert.equal(result.code, "needs_tap");
	assert.deepEqual(result.card, asked.card);
	assert.equal(proposal().state, "open");
	ctx.cleanup();
});

test("G5 card identity: naming different options leaves one decision with both buttons", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const { ask, proposal } = decisions(ctx);
	const first = await ask("merge");
	const second = await ask("keep");
	let state = initialState("c1");
	for (const [id, result] of [["a", first], ["b", second]]) state = reduce(state, { type: "tool_result", id, result }).state;
	assert.equal(state.cards.length, 1);
	assert.deepEqual(state.cards[0].decision.options.map(({ value }) => value), ["merge", "keep"]);
	assert.match(second.speech, /그대로 두기/);
	assert.deepEqual(ctx.org.commands, []);
	assert.equal(proposal().state, "open");
});

test("G5 displayed terms: next_item and answer show the latest revision's exact terms", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const { ask, proposal } = decisions(ctx);
	const p = proposal();
	p.question = "Proceed?";
	p.revisions[0].text = "Limit 50";
	ctx.org.digest.unshift({ id: p.id, kind: "ask", speakable: "Old summary", card: { title: p.question, lines: ["Limit 50"] } });
	const first = await ctx.live.tool({ convId: "c1", id: "next", name: "next_item", args: {} });
	p.revisions.push({ n: 2, text: "Limit 100" });
	const second = await ask("merge");
	assert.deepEqual(second.card.lines, ["Limit 100"]);
	assert.deepEqual(first.card.lines, ["Limit 50"]);
	assert.equal(first.card.decision.revision, 1);
	assert.equal(second.card.title, "Proceed?");
	assert.equal(second.card.decision.revision, 2);
});

test("G5 resume: reload the current open proposal, not the earlier spoken option or terms", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const { ask, proposal } = decisions(ctx);
	await ask("merge");
	const p = proposal();
	p.revisions.push({ n: 2, text: "Limit 100" });
	const { decision } = await ctx.live.conversation("c1");
	assert.equal(decision?.decision.revision, 2);
	assert.deepEqual(decision.lines, ["Limit 100"]);
	p.state = "accepted";
	assert.equal((await ctx.live.conversation("c1")).decision, null);
});

test("G5 deadline: the spoken and card read-backs include local time, offset and completion conditions", async (t) => {
	const ctx = setup({ speakable: scrub });
	t.after(ctx.cleanup);
	for (const [i, [due, expected]] of [
		["2026-12-10T15:30:00+09:00", "2026년 12월 10일 15:30"],
		["2026-12-10T15:30:00-05:00", "2026년 12월 10일 15:30 (UTC-05:00)"],
	].entries()) {
		const { draft, speech } = await ctx.live.tool({ convId: "c1", id: `dated-${i}`, name: "draft_instruction", args: { title: "Temperature -5", body: "Not above -5", due, doneWhen: ["Not before -2"] } });
		assert.ok(speech.includes(expected), speech);
		assert.ok(speech.includes("Not before -2"), speech);
		assert.equal(draft.deadline, expected);
		assert.ok(draft.readback.includes(expected));
	}
});

test("G5 quantity: keyless numeric corrections preserve signs, decimals and grouping in draft and speech", async (t) => {
	const ctx = setup({ speakable: scrub });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "t0", text: "Temperature 0.5" });
	for (const [i, value] of ["-.25", "-0.5", "+3", "1,000"].entries()) {
		const { draft, say } = await ctx.live.turn({ convId: "c1", turnId: `t${i + 1}`, text: `make it ${value}` });
		assert.equal(draft.body, `Temperature ${value}`);
		assert.equal(draft.revision, i + 2);
		assert.ok(say.includes(`Temperature ${value}`), say);
	}
	assert.equal(ctx.org.created.length, 0);
});

test("G5 correction: keyless restatements replace title and body without treating agenda words as a cancellation", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const turn = (convId, turnId, text) => ctx.live.turn({ convId, turnId, text });
	for (const [i, text] of ["Book the patio instead", "Book 1 table", "안건과 안내를 정리해"].entries()) {
		const conv = `restating${i}`;
		await turn(conv, "one", "Book 2 tables for 4");
		assert.equal((await turn(conv, "ambiguous", "make that 3")).draft.revision, 1);
		const { draft } = await turn(conv, "restated", text);
		assert.deepEqual([draft?.revision, draft?.title, draft?.body], [2, text, text]);
	}
	await turn("numeric", "one", "Book 2 tables");
	assert.equal((await turn("numeric", "three", "make that three")).draft.body, "Book 3 tables");
	assert.equal((await turn("numeric", "cancel", "취소")).draft, null);
});

test("appended turns come back from conversation, and a repeated turnId is stored once", async () => {
	const ctx = setup();
	const first = await ctx.live.appendTurn({ convId: "c1", turnId: "x1", role: "owner", via: "speech", text: "안녕", final: true });
	const again = await ctx.live.appendTurn({ convId: "c1", turnId: "x1", role: "owner", via: "speech", text: "안녕", final: true });
	const second = await ctx.live.appendTurn({ convId: "c1", turnId: "x2", role: "assistant", via: "vendor", text: "네", final: true });
	assert.deepEqual(first, { seq: 1, vendorAllowed: true });
	assert.equal(again.seq, 1);
	assert.equal(second.seq, 2);
	const view = await ctx.live.conversation("c1");
	assert.deepEqual(view.turns.map((turn) => [turn.seq, turn.turnId, turn.text]), [[1, "x1", "안녕"], [2, "x2", "네"]]);
	assert.equal(view.topic.current.title, "출시");
	ctx.cleanup();
});

test("a successful prose reply is spoken without a draft or card", async (t) => {
	const ctx = setup({ model: answering([], { text: "  저는 한결입니다.  " }) });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "네 이름이 뭐야" });
	assert.deepEqual(answer, { say: "저는 한결입니다.", draft: null, cards: [] });
	assert.deepEqual(ctx.org.commands, []);
});

for (const [name, text, expected] of [
	["a reply that holds two JSON objects speaks the first one", '{"say":"하나","tool":null} {"say":"둘","tool":null}', "하나"],
	["a JSON reply that was cut off speaks what its say holds", '{"say":"안녕하세요, 저는', "안녕하세요, 저는"],
	["a JSON reply with a stray comma speaks its say", '```json\n{"say":"네.","tool":null,}\n```', "네."],
	["a prose reply that repeats the format reminder speaks only its own words", "저는 한결입니다.\n[출력 지시] 위 대화에 직접 답하지 말고", "저는 한결입니다."],
	["a reminder repeated on the same line after the prose is left out", "안녕하세요. [출력 지시] 위 대화에 직접 답하지 말고", "안녕하세요."],
	["a prose reply that holds braces and no reply key is spoken as it is", "중괄호 {a} 는 기호입니다.", "중괄호 {a} 는 기호입니다."],
	["a bracketed count remains in speech", "[3건] 새 요청입니다.", "[3건] 새 요청입니다."],
	["a bracketed name remains in speech", JSON.stringify({ say: "[민지] 보고입니다." }), "[민지] 보고입니다."],
	["an object without a reply key is not the reply: the one after it is", '{"note":1} {"say":"네.","tool":null}', "네."],
]) {
	test(name, async (t) => {
		const ctx = setup({ model: answering([], { text }) });
		t.after(ctx.cleanup);
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "안녕" });
		assert.deepEqual(answer, { say: expected, draft: null, cards: [] });
	});
}

test("a reply that repeats the whole reminder before its JSON still runs as that JSON", async (t) => {
	const ctx = setup({ model: { complete: async ({ prompt }) => ({ ok: true, text: `${prompt.split("\n").at(-1)}\n{"say":"네.","tool":null}` }) } });
	t.after(ctx.cleanup);
	assert.deepEqual(await ctx.live.turn({ convId: "c1", turnId: "u1", text: "안녕" }), { say: "네.", draft: null, cards: [] });
});

test("a JSON tool call after prose that holds a brace still runs its tool", async (t) => {
	const replies = ['{이름} 말이죠 {"say":"","tool":{"name":"org_overview","args":{}}}', '{"say":"끝.","tool":null}'];
	const ctx = setup({ model: { complete: async () => ({ ok: true, text: replies.shift() }) } });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "팀 보여 줘" });
	assert.deepEqual([answer.say, answer.cards.length, replies.length], ["끝.", 1, 0]);
});

test("a broken JSON reply with nothing to say is never read out as JSON and is not silence", async (t) => {
	for (const text of ['{"tool":null,}', '{"say":"","tool":{"name":"next_item","args":{', "[출력 지시] 위 대화에 직접 답하지 말고"]) {
		const ctx = setup({ model: answering([], { text }) });
		t.after(ctx.cleanup);
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "안녕" });
		assert.ok(answer.say.length > 0, text);
		for (const mark of ["{", "}", "tool", "[출력 지시]"]) assert.equal(answer.say.includes(mark), false, `${mark} in ${answer.say}`);
		assert.deepEqual([answer.draft, answer.cards], [null, []]);
	}
});

test("turn with an unavailable model leaves the open draft on a yes", async () => {
	const ctx = setup();
	const opened = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "배포를 점검해" });
	assert.ok(opened.draft.id.startsWith("d-"));
	assert.ok(opened.say.includes("배포를 점검해"));
	await ctx.live.appendTurn({ convId: "c1", turnId: "a1", role: "assistant", via: "vendor", text: opened.say, final: true });
	const done = await ctx.live.turn({ convId: "c1", turnId: "u2", text: "네" });
	assert.deepEqual(done.draft, opened.draft);
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

test("turn called twice with one turnId creates one draft and returns the same answer", async () => {
	const ctx = setup();
	const first = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "배포를 점검해" });
	const again = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "배포를 점검해" });
	assert.deepEqual(again, first);
	assert.equal(ctx.org.commands.filter((command) => command.verb === "work.draft").length, 1);
	assert.equal((await ctx.live.conversation("c1")).turns.filter((turn) => turn.turnId === "u1").length, 1);
	ctx.cleanup();
});

test("turn shapes a five-sentence model answer to at most two sentences", async () => {
	const ctx = setup({ model: { complete: async () => ({ ok: true, text: JSON.stringify({ say: "하나입니다. 둘입니다. 셋입니다. 넷입니다. 다섯입니다.", tool: null }) }) } });
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "어때" });
	assert.equal(answer.say, "하나입니다. 둘입니다.");
	ctx.cleanup();
});

test("ask_chief ends a typed turn with the handoff line and no second model call", async (t) => {
	const requests = [];
	const intent = "출시 일정 검토";
	const text = JSON.stringify({ say: "", tool: { name: "ask_chief", args: { intent } } });
	const ctx = setup({ model: answering(requests, { text }) });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "출시 언제 할지 검토해 줘" });
	assert.equal(answer.say, `총괄에게 넘겼습니다: ${intent}`);
	assert.equal(requests.length, 1);
});

test("only sentence-final handovers and completed drafts claim a tool result", () => {
	for (const [say, ...expected] of [
		["총괄에게 14:30 회의 검토를 부탁했습니다.", "handover"],
		["총괄에게 3.5시간 배정을 요청했습니다.", "handover"],
		["총괄에게 “출시? 다음 주!” 검토를 부탁했어요.", "handover"],
		["총괄에게 일정, 예산 검토를 요청했어요.", "handover"],
		["제가 총괄한테 넘길게요.", "handover"],
		["저는 총괄께 전달했습니다．", "handover"],
		["총괄에게 계획이 일과에 맞는지 검토를 부탁했습니다.", "handover"],
		["이 요청은 총괄에게 넘겼습니다.", "handover"],
		["오늘은 총괄에게 넘겼습니다.", "handover"],
		["초안을 새로이 작성했습니다.", "draft"],
		["총괄에게 “초안을 준비했습니다.” 검토를 요청했습니다.", "handover"],
		["초안을 작성했어요? 총괄에게 부탁했습니다.", "handover"],
		["총괄에게 넘겼습니다: 초안을 준비했습니다.", "handover", "draft"],
		["총괄에게 넘겼습니다. 초안을 준비했습니다.", "handover", "draft"],
		["초안을 만들었어요\n총괄께 요청했어요！", "draft", "handover"],
		["초안은 내가 준비했어요: 배포 계획", "draft"],
		["그 초안은 제가 작성했습니다.", "draft"],
		["총괄에게 검토를 부탁했습니다.", "handover"],
		["총괄에게 넘기겠습니다.", "handover"],
		["총괄께 전달했어요.", "handover"],
		["총괄에게 맡겼어요!", "handover"],
		["총괄에게 요청했습니다", "handover"],
		["총괄에게 넘겼습니다: 일정 검토", "handover"],
		["지시 초안을 만들었습니다. 카드를 눌러 주세요.", "draft"],
		["초안을 작성했어요.", "draft"],
		["초안을 준비했습니다.", "draft"],
		["총괄에게 넘길까요?"],
		["총괄에게 전달했어요?"],
		["아까 총괄에게 부탁했던 요청은 답이 왔습니다."],
		["총괄에게 넘길 수 있습니다."],
		["총괄에게 넘기지 못했습니다."],
		["총괄에게 물을까요? 개발팀에 요청했습니다."],
		["초안을 작성할 수 있어요."],
		["초안을 작성했어요？"],
		["총괄에게 안 넘겼습니다."],
		["총괄에게 검토를 부탁하지 않았습니다."],
		["초안을 못 만들었어요."],
		["총괄에게 넘겼습니다:일정 검토"],
		["총괄에게 넘겼습니다, 라고 말했어요."],
		["서준이 총괄에게 검토를 부탁했습니다."],
		["민지는 총괄께 요청했어요."],
		["팀장이 총괄한테 넘겼습니다: 배포"],
		["그 초안은 민지가 작성했습니다."],
		["초안은 민지가 직접 작성했습니다."],
		["민지가 초안을 준비했습니다."],
		["총괄에게 넘긴 요청은 검토 중입니다."],
		["총괄에게 물었습니다． 팀에 요청했습니다."],
		["팀은 두 개입니다."],
		["총괄에게 부탁했습니다만 아직 답이 없습니다.", "handover"],
		["총괄에게 요청했고, 답을 기다리는 중입니다.", "handover"],
		["총괄에게 넘겼으니 곧 답이 올 거예요.", "handover"],
		["총괄에게 넘겼다고 서준이 말했습니다."],
		["아까 총괄에게 넘겼던 건은 끝났습니다."],
		["제가 이 부분은 총괄에게 넘겼습니다.", "handover"],
		["이 부분은 총괄에게 넘겼습니다.", "handover"],
		["상황이 급해서 총괄에게 넘겼습니다.", "handover"],
		["민지가 지시 초안을 작성했습니다."],
		["민지가 그 초안을 작성했습니다."],
		["개발은 총괄에게 검토를 요청했습니다."],
		["외주 디자이너가 초안을 작성했습니다."],
		["팀장님께서 총괄에게 전달했습니다."],
		["제가 민지 대신 지시 초안을 작성했습니다.", "draft"],
	]) assert.deepEqual(claimsWithoutTool(say, ["서준", "민지", "개발"]), new Set(expected), say);
});

for (const [say, open, missing] of [
	["총괄에게 14:30 회의 검토를 부탁했습니다.", null, ["ask_chief"]],
	["총괄에게 3.5시간 배정을 요청했습니다.", null, ["ask_chief"]],
	["총괄에게 넘겼습니다. 초안을 준비했습니다.", "inquiry", ["draft_instruction"]],
	["초안을 작성했어요. 총괄께 전달했어요.", "draft", ["ask_chief"]],
	["총괄에게 맡겼어요. 초안을 만들었어요.", null, ["ask_chief", "draft_instruction"]],
]) {
	test(`one correction names only missing tools (${open ?? "nothing"} open): ${say}`, async (t) => {
		const requests = [];
		const ctx = setup({ model: answering(requests, { text: JSON.stringify({ say, tool: null }) }) });
		t.after(ctx.cleanup);
		ctx.org.query.inquiries = () => open === "inquiry" ? [{ state: "queued" }] : [];
		if (open === "draft") await draftAndRead(ctx, "c1", { title: "배포", body: "점검해" });
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "어떻게 됐어?" });
		assert.equal(requests.length, 2);
		assert.equal(answer.say, "처리하지 못했습니다.");
		assert.deepEqual(new Set(requests[1].prompt.match(/ask_chief|draft_instruction/g)), new Set(missing));
	});
}

test("a repeated hand-over statement stands only when a request of this talk ended in the last 30 minutes", async (t) => {
	const say = "네, 총괄에게 넘겼습니다. 답도 왔습니다.";
	// As the org gives them: an answered request carries when it was answered and the answer.
	const row = (askedMinAgo, closedMinAgo, state = "answered") => ({
		id: "k1", state, createdAt: START - askedMinAgo * 60000, closedAt: START - closedMinAgo * 60000,
		...(state === "answered" ? { answeredAt: START - closedMinAgo * 60000, text: "금요일입니다." } : {}),
	});
	// The third row was failed by dispatch 27 minutes ago, 31 minutes after it was asked: its close time decides, not its age.
	for (const [rows, expected] of [[[row(5, 1)], say], [[row(90, 40)], "처리하지 못했습니다."], [[row(31, 27, "unanswered")], say], [[], "처리하지 못했습니다."]]) {
		const requests = [];
		const ctx = setup({ model: answering(requests, { text: JSON.stringify({ say, tool: null }) }) });
		t.after(ctx.cleanup);
		ctx.org.query.inquiries = () => rows;
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "아까 그거 총괄한테 넘겼어?" });
		assert.equal(answer.say, expected);
		assert.equal(requests.length, 2);
		assert.deepEqual(ctx.org.commands, []);
	}
});

test("a fact label used as a word keeps the word, and an answer that shapes to no speech is asked again", async (t) => {
	for (const [replies, expected, calls] of [
		[[JSON.stringify({ say: "[총괄]에는 현재 하는 일이 없습니다.", tool: null })], "총괄에는 현재 하는 일이 없습니다.", 1],
		[[JSON.stringify({ say: "[총괄]: 검토 중입니다.", tool: null })], "검토 중입니다.", 1],
		[[JSON.stringify({ say: " \n ", tool: null }), JSON.stringify({ say: "팀은 두 개입니다.", tool: null })], "팀은 두 개입니다.", 2],
		[[JSON.stringify({ say: "[총괄]", tool: null }), JSON.stringify({ say: " ", tool: null })], "처리하지 못했습니다.", 2],
	]) {
		const requests = [];
		const ctx = setup({ model: { complete: async (request) => {
			requests.push(request);
			return { ok: true, text: replies.shift(), ms: 1 };
		} } });
		t.after(ctx.cleanup);
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "총괄은 뭐 해?" });
		assert.equal(answer.say, expected);
		assert.equal(requests.length, calls);
	}
});

test("an empty answer with no tool is asked again once and is never silence", async (t) => {
	for (const [second, expected] of [[JSON.stringify({ say: "", tool: null }), "처리하지 못했습니다."], [JSON.stringify({ say: "팀은 두 개입니다.", tool: null }), "팀은 두 개입니다."]]) {
		const replies = [JSON.stringify({ say: "", tool: null }), second];
		const requests = [];
		const ctx = setup({ model: { complete: async (request) => {
			requests.push(request);
			return { ok: true, text: replies.shift(), ms: 1 };
		} } });
		t.after(ctx.cleanup);
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "팀이 몇 개야?" });
		assert.equal(answer.say, expected);
		assert.equal(requests.length, 2);
	}
});

test("an explicit first person is a claim whatever stands before the chief, and a named colleague's draft is a report", async (t) => {
	for (const [say, expected, calls] of [
		["제가 이 부분은 총괄에게 넘겼습니다.", "처리하지 못했습니다.", 2],
		["새봄이 지시 초안을 작성했습니다.", "새봄이 지시 초안을 작성했습니다.", 1],
		["한결은 그 초안을 작성했습니다.", "한결은 그 초안을 작성했습니다.", 1],
	]) {
		const requests = [];
		const ctx = setup({ model: answering(requests, { text: JSON.stringify({ say, tool: null }) }) });
		t.after(ctx.cleanup);
		ctx.org.query.inquiries = () => [];
		const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "어떻게 됐어?" });
		assert.equal(answer.say, expected);
		assert.equal(requests.length, calls);
	}
});

test("a tool that says nothing followed by an empty answer still ends in words, and the tool runs once", async (t) => {
	const replies = [JSON.stringify({ say: "", tool: { name: "show", args: { title: "일정", lines: ["금요일"] } } }), JSON.stringify({ say: "", tool: null })];
	const requests = [];
	const ctx = setup({ model: { complete: async (request) => {
		requests.push(request);
		return { ok: true, text: replies.shift() ?? JSON.stringify({ say: "", tool: null }), ms: 1 };
	} } });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "일정 보여 줘" });
	assert.equal(answer.say, "처리했습니다.");
	assert.equal(answer.cards.length, 1);
	assert.equal(requests.length, 2);
});

test("a report of another person's draft is spoken without correction", async (t) => {
	const say = "그 초안은 민지가 작성했습니다.";
	const requests = [];
	const ctx = setup({ model: answering(requests, { text: JSON.stringify({ say, tool: null }) }) });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "초안은 누가 작성했어?" });
	assert.equal(answer.say, say);
	assert.equal(requests.length, 1);
});

test("a similar completed inquiry elsewhere cannot back a handover: one correction opens one inquiry", async (t) => {
	const intent = "이번 주 계획 검토";
	const previous = { id: "old", intent, state: "answered", at: START };
	const replies = [
		"총괄에게 이번 주 계획을 일과와 비교해 검토하고 개선점을 제안해 달라고 부탁했습니다.",
		JSON.stringify({ tool: { name: "ask_chief", args: { intent } } }),
		"네.",
	];
	const requests = [];
	const ctx = setup({ model: { complete: async (request) => {
		requests.push(request);
		return { ok: true, text: replies.shift(), ms: 500 };
	} } });
	t.after(ctx.cleanup);
	ctx.org.query.state = () => ({ ...ORG_STATE, chief: { open: [], recent: [previous] } });
	ctx.org.query.inquiries = ({ convId }) => convId === "other" ? [previous] : [];
	const answer = await ctx.live.turn({ convId: "new", turnId: "u1", text: "이번 주 계획 검토해 줘" });
	assert.deepEqual(ctx.org.commands.map(({ verb, args }) => [verb, args.convId, args.intent]), [["inquiry.open", "new", intent]]);
	assert.equal(answer.say, `총괄에게 넘겼습니다: ${intent}`);
	assert.equal(requests.length, 2);
	await ctx.live.turn({ convId: "new", turnId: "u2", text: "고마워" });
	assert.match(requests[2].prompt, /모델 1\.0초, 호출 2번/);
});

test("a repeated unsupported draft claim fails after one correction", async (t) => {
	const requests = [];
	const text = JSON.stringify({ say: "지시 초안을 만들었습니다. 카드를 눌러 주세요." });
	const ctx = setup({ model: answering(requests, { text }) });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "지시 초안 만들어 줘" });
	assert.equal(answer.say, "처리하지 못했습니다.");
	assert.equal(requests.length, 2);
});

test("a correction retains earlier tool results and can report that nothing was done", async (t) => {
	const replies = [JSON.stringify({ tool: { name: "get_brief" } }), "초안을 준비했습니다."];
	const ctx = setup({ model: { complete: async ({ prompt }) => ({
		ok: true, text: replies.shift() ?? (prompt.includes("세션: 2건.") ? "아직 만들지 않았습니다." : "모르겠습니다."),
	}) } });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "브리핑 보고 초안 만들어 줘" });
	assert.equal(answer.say, "아직 만들지 않았습니다.");
});

test("an answer that starts with a fact block's label is said without the label", async (t) => {
	const text = JSON.stringify({ say: "[총괄] 계획을 검토하고 있어요.", tool: null });
	const ctx = setup({ model: answering([], { text }) });
	t.after(ctx.cleanup);
	const answer = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "총괄은 뭐 해?" });
	assert.equal(answer.say, "계획을 검토하고 있어요.");
});

test("turn runs at most two tool hops", async (t) => {
	const requests = [];
	const reply = JSON.stringify({ say: "", tool: { name: "next_item", args: {} } });
	const ctx = setup({ model: answering(requests, { text: reply }) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "다음" });
	assert.equal(requests.length, 3);
	for (const { prompt } of requests) assert.match(prompt.split("\n").at(-1), /\{"say":/);
});

test("fallback: a yes with a new number makes a new revision but does not confirm it", async () => {
	const ctx = setup();
	const opened = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "3시에 회의 잡아" });
	await ctx.live.appendTurn({ convId: "c1", turnId: "a1", role: "assistant", via: "vendor", text: opened.say, final: true });
	const renumbered = await ctx.live.turn({ convId: "c1", turnId: "u2", text: "응 5시로" });
	assert.equal(renumbered.draft.revision, 2);
	assert.equal(renumbered.draft.body.includes("3"), false);
	assert.ok(renumbered.draft.body.includes("5"));
	assert.equal(renumbered.say.includes("3"), false);
	assert.equal(renumbered.draft.readback.includes("3"), false);
	assert.equal(ctx.org.created.length, 0);
	const early = await ctx.live.turn({ convId: "c1", turnId: "u3", text: "응" });
	assert.equal(ctx.org.created.length, 0);
	assert.notEqual(early.draft, null);
	await ctx.live.appendTurn({ convId: "c1", turnId: "a2", role: "assistant", via: "vendor", text: renumbered.say, final: true });
	await ctx.live.turn({ convId: "c1", turnId: "u4", text: "응" });
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

test("fallback: a draft holding two numbers is left unchanged and the restated instruction replaces its body", async () => {
	const ctx = setup();
	const opened = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "3시에 2명 불러" });
	await ctx.live.appendTurn({ convId: "c1", turnId: "a1", role: "assistant", via: "vendor", text: opened.say, final: true });
	const held = await ctx.live.turn({ convId: "c1", turnId: "u2", text: "응 5시로" });
	assert.equal(held.draft.revision, 1);
	assert.equal(held.draft.body, "3시에 2명 불러");
	assert.equal(ctx.org.created.length, 0);
	const restated = await ctx.live.turn({ convId: "c1", turnId: "u3", text: "5시에 2명 불러" });
	assert.equal(restated.draft.revision, 2);
	assert.equal(restated.draft.body, "5시에 2명 불러");
	assert.equal(ctx.org.created.length, 0);
	ctx.cleanup();
});

test("keyless typed go ahead leaves the displayed draft and creates nothing", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const opened = await ctx.live.turn({ convId: "c1", turnId: "u1", text: "배포 점검" });
	await ctx.live.appendTurn({ convId: "c1", turnId: "a1", role: "assistant", via: "text", text: opened.say, final: true });
	const turn = { convId: "c1", turnId: "u2", text: "go ahead" };
	const held = await ctx.live.turn(turn);
	assert.deepEqual(await ctx.live.turn(turn), held);
	assert.deepEqual(held.draft, opened.draft);
	assert.equal(ctx.org.created.length, 0);
});

test("a resumed conversation gives session instructions and the turn prompt the same block", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY } });
	const drafted = await draftAndRead(ctx, "c1", { title: "배포 점검", body: "배포를 점검해" });
	await say(ctx.live, "c1", "owner", "잠깐 다른 얘기");
	await start(ctx, "c1", "openai-live", { sdp: "v=0" });
	const { instructions } = ctx.fetches[0].body.session;
	assert.ok(instructions.includes(drafted.draft.id));
	assert.ok(instructions.includes("잠깐 다른 얘기"));
	await ctx.live.turn({ convId: "c1", turnId: "u9", text: "계속" });
	const block = instructions.slice(instructions.indexOf("[이어지는 대화]"));
	assert.ok(block.length > 0);
	assert.ok(ctx.completes[0].prompt.includes(block));
	ctx.cleanup();
});

test("watch answers false at once when the vendor leaves the allow list and true when the timer fires", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY } });
	const pending = ctx.live.watch({ convId: "c1", vendor: "openai-live" });
	assert.equal(ctx.timers[0].ms, 25000);
	ctx.box.policy = { ...ctx.box.policy, voice: { ...ctx.box.policy.voice, allowed: ["webspeech"] } };
	ctx.live.policyChanged();
	assert.deepEqual(await pending, { vendorAllowed: false });
	assert.equal(ctx.timers[0].cleared, true);
	const kept = ctx.live.watch({ convId: "c1", vendor: "webspeech" });
	ctx.live.policyChanged();
	ctx.timers[1].fn();
	assert.deepEqual(await kept, { vendorAllowed: true });
	ctx.cleanup();
});

test("draftClosed clears that draft from every conversation that holds it and leaves other drafts", async () => {
	const ctx = setup();
	const draft = (convId, body) => ctx.live.tool({ convId, id: `d-${convId}`, name: "draft_instruction", args: { to: "한결", title: "정리", body } });
	const first = await draft("k1", "문서를 정리해 주세요");
	const second = await draft("k2", "로그를 정리해 주세요");
	await ctx.live.draftClosed(first.draft.id);
	assert.equal((await ctx.live.conversation("k1")).draft, null);
	assert.equal((await ctx.live.conversation("k2")).draft.id, second.draft.id);
	ctx.cleanup();
});

test("close answers every held watch with the current choice and clears its timer", async () => {
	const ctx = setup({ keys: { openai: OPENAI_KEY } });
	const held = ctx.live.watch({ convId: "c1", vendor: "openai-live" });
	const other = ctx.live.watch({ convId: "c2", vendor: "openai-live" });
	ctx.box.policy = { ...ctx.box.policy, voice: { ...ctx.box.policy.voice, allowed: ["webspeech"] } };
	ctx.live.close();
	assert.deepEqual(await held, { vendorAllowed: false });
	assert.deepEqual(await other, { vendorAllowed: false });
	assert.deepEqual(ctx.timers.map((timer) => timer.cleared), [true, true]);
	ctx.cleanup();
});

// --- contract G2 section D -------------------------------------------------------------------------------

const answering = (requests, extra = {}) => ({ complete: async (request) => (requests.push(request), { ok: true, text: JSON.stringify({ say: "네.", tool: null }), model: "m", ms: 0, warm: true, ...extra }) });
const roleLines = (block) => block.split("\n").filter((line) => /^(?:owner|assistant): /.test(line));
const resumeOf = (prompt) => prompt.slice(prompt.indexOf("[이어지는 대화]")).split("\n\n")[0];

test("D1 a key written after the start changes the next choose", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	assert.equal((await ctx.live.choose({ convId: "c1" })).vendor, "webspeech");
	ctx.keyFile.openai = OPENAI_KEY;
	assert.equal((await ctx.live.choose({ convId: "c1" })).vendor, "openai-live");
	assert.deepEqual(ctx.live.inputVendors(), ["openai-live"]);
});

test("D2 a turn asks the warm brain with the static system prompt, the policy models and the facts", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "안녕" });
	assert.equal(requests.length, 1);
	const [request] = requests;
	const { models, thinking } = DEFAULT_POLICY.voice.brain;
	assert.deepEqual([request.purpose, request.warm, request.models, request.thinking, request.system], ["intake", true, models, thinking, undefined]);
	assert.ok(request.systemPrompt.startsWith("음성 비서 규칙\n\n"));
	assert.ok(request.systemPrompt.startsWith(`음성 비서 규칙\n\n${JSON.stringify(toolSchemas())}\n\n`));
	assert.match(request.systemPrompt.split("\n").at(-1), /\{"say":/);
	const [provider, model] = models[0].split("/");
	for (const name of ["단비", "한결", "새봄", "개발", `${model} (${provider})`]) assert.ok(request.prompt.includes(name), name);
	assert.equal(request.prompt.split("\n").at(-2), "owner: 안녕");
	assert.match(request.prompt.split("\n").at(-1), /\{"say":/);
	assert.equal(request.systemPrompt.includes("단비"), false);
});

test("D3 the brain rules point the model at the facts block by its headers", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "너 이름이 뭐야" });
	const rules = requests[0].systemPrompt.split(JSON.stringify(toolSchemas())).at(-1);
	for (const header of ["[나]", "[조직]", "[실행]", "next_item"]) assert.ok(rules.includes(header), header);
});

test("D4 org_overview shows the roster card and is refused without an organization", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const shown = await ctx.live.tool({ convId: "c1", id: "o1", name: "org_overview", args: {} });
	assert.equal(shown.ok, true);
	assert.equal(shown.card.title, "팀");
	assert.ok(shown.card.lines.some((line) => line.includes("한결") && line.includes("새봄")));
	// The spoken result carries the names too: on a voice call the card alone answers nothing.
	for (const name of ["한결", "새봄"]) assert.ok(shown.speech.includes(name), name);
	const off = setup({ on: false });
	t.after(off.cleanup);
	assert.equal((await off.live.tool({ convId: "c1", id: "o1", name: "org_overview", args: {} })).code, "org_off");
});

test("D5 the second turn's facts hold the first turn's wait, model time and call count", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests, { ms: 1500 }) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "하나" });
	assert.equal(requests[0].prompt.includes("1.5"), false);
	await ctx.live.turn({ convId: "c1", turnId: "u2", text: "둘" });
	assert.ok(requests[1].prompt.includes("1.5"), requests[1].prompt);
	assert.match(requests[1].prompt, /0\.0[^\n]*1\.5[^\n]*1/);
});

test("D6 five queued turns of one conversation make one brain call that carries every text", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	const texts = ["첫째말", "둘째말", "셋째말", "넷째말", "다섯째말"];
	const answers = await Promise.all(texts.map((text, i) => ctx.live.turn({ convId: "c1", turnId: `m${i}`, text })));
	assert.ok(requests.length <= 2, String(requests.length));
	for (const answer of answers.slice(0, 4)) assert.deepEqual([answer.merged, answer.say, answer.cards], [true, "", []]);
	assert.equal(answers[4].merged, undefined);
	assert.equal(answers[4].say, "네.");
	assert.equal(requests.at(-1).prompt.split("\n").at(-2), `owner: ${texts.join(" ")}`);
	assert.deepEqual(await ctx.live.turn({ convId: "c1", turnId: "m0", text: "첫째말" }), answers[0]);
	const owners = (await ctx.live.conversation("c1")).turns.filter((turn) => turn.role === "owner").map((turn) => turn.text);
	assert.deepEqual(owners, texts);
});

test("D6 a turn sent twice while it waits is one turn with one answer", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	const sent = { convId: "c1", turnId: "d1", text: "첫 질문" };
	const [first, again] = await Promise.all([ctx.live.turn(sent), ctx.live.turn(sent)]);
	assert.deepEqual([first.merged, first.say], [undefined, "네."]);
	assert.deepEqual(again, first);
	assert.equal(requests.length, 1);
});

test("D6 a retry of an answered turn does not merge away the turn that waits before it", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	const done = await ctx.live.turn({ convId: "c1", turnId: "a1", text: "하나" });
	const [second, retry] = await Promise.all([ctx.live.turn({ convId: "c1", turnId: "a2", text: "둘" }), ctx.live.turn({ convId: "c1", turnId: "a1", text: "하나" })]);
	assert.deepEqual([second.merged, second.say], [undefined, "네."]);
	assert.deepEqual(retry, done);
	assert.equal(requests.length, 2);
});

test("D6 the texts merged turns carry are answered by the retry when the answering turn fails", async (t) => {
	const requests = [];
	const answers = answering(requests);
	let down = true;
	const model = {
		complete: async (request) => {
			if (!down) return answers.complete(request);
			down = false;
			throw new Error("brain down");
		},
	};
	const ctx = setup({ model });
	t.after(ctx.cleanup);
	const turns = ["가", "나", "다"].map((text, i) => ({ convId: "c1", turnId: `k${i}`, text }));
	const settled = await Promise.allSettled(turns.map((turn) => ctx.live.turn(turn)));
	assert.deepEqual(settled.map((result) => result.status), ["fulfilled", "fulfilled", "rejected"]);
	const retry = await ctx.live.turn(turns[2]);
	assert.equal(retry.say, "네.");
	const { prompt } = requests.at(-1);
	assert.equal(prompt.split("\n").at(-2), "owner: 가 나 다");
	assert.deepEqual(roleLines(resumeOf(prompt)), []);
});

test("D6 thirteen turns queued at once, as in the owner's phone log, get at most two brain calls and two replies", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	const texts = [..."가나다라마바사아자차카타파"].map((syllable) => `${syllable}말씀`);
	const answers = await Promise.all(texts.map((text, i) => ctx.live.turn({ convId: "c1", turnId: `b${i}`, text })));
	assert.ok(requests.length <= 2, String(requests.length));
	assert.ok(answers.filter((answer) => answer.say !== "").length <= 2);
	assert.ok(answers.filter((answer) => answer.merged === true).length >= 11);
	for (const text of texts) assert.ok(requests.some((request) => request.prompt.includes(text)), text);
});

test("D7 the resume block holds only turns of the last 30 minutes", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	for (const text of ["옛말1", "옛말2", "옛말3"]) await say(ctx.live, "c1", "owner", text);
	ctx.clock.ms += 2 * MINUTE;
	await say(ctx.live, "c1", "owner", "29분 전");
	ctx.clock.ms += 29 * MINUTE;
	await say(ctx.live, "c1", "owner", "새말");
	await ctx.live.turn({ convId: "c1", turnId: "r1", text: "지금" });
	assert.deepEqual(roleLines(resumeOf(ctx.completes[0].prompt)), ["owner: 29분 전", "owner: 새말"]);
});

for (const [scenario, live, model, backend] of [
	["defaults", {}, "gpt-live-1.1", "gpt-6-luna"],
	["overrides", { openaiModel: "custom-live", openaiBackendModel: "custom-tools" }, "custom-live", "custom-tools"],
]) {
	test(`D8 GPT-Live ${scenario} match the instructions while typed turns keep the server brain`, async (t) => {
		const ctx = setup({ keys: { openai: OPENAI_KEY }, config: { live } });
		t.after(ctx.cleanup);
		await start(ctx, "c1", "openai-live", { sdp: "v=0" });
		const { session } = ctx.fetches[0].body;
		assert.equal(session.model, model);
		assert.equal(session.delegation.responses.model, backend);
		await ctx.live.turn({ convId: "c1", turnId: "typed", text: "안녕" });
		assert.ok(ctx.completes[0].prompt.includes("음성: GPT-Live\n두뇌 모델: gpt-6-luna-fast (chatgpt-subscription), 생각 깊이 off"));
		assert.ok(session.instructions.includes(`두뇌 모델: ${model} (OpenAI)\n도구 처리 모델: ${backend} (OpenAI)`), session.instructions);
		assert.doesNotMatch(session.instructions, /gpt-6-luna-fast|생각 깊이/);
	});
}

test("D8 Gemini setup and instructions share the configured live model", async (t) => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY }, config: { live: { geminiModel: "custom-gemini" } } });
	t.after(ctx.cleanup);
	const answer = await start(ctx, "c1", "gemini-live");
	const frame = answer.setup.setup;
	assert.equal(frame.model, "models/custom-gemini");
	assert.match(frame.systemInstruction.parts[0].text, /음성: Gemini\n두뇌 모델: custom-gemini \(Google\)\n/);
});

test("D8 a paid start answered 402 records the fallback, leaves the vendor out for 10 minutes and never shows the key", async (t) => {
	const ctx = setup({ keys: { openai: OPENAI_KEY }, fetchImpl: async () => ({ ok: false, status: 402, json: async () => ({ error: `no credit on ${OPENAI_KEY}` }) }) });
	t.after(ctx.cleanup);
	const error = await start(ctx, "c1", "openai-live", { sdp: "v=0" }).catch((caught) => caught);
	assert.equal(error.code, "vendor_refused");
	assert.equal(error.message.includes(OPENAI_KEY), false);
	const chosen = await ctx.live.choose({ convId: "c1" });
	assert.deepEqual([chosen.vendor, chosen.fallback], ["webspeech", { from: "openai-live", reason: "크레딧 없음" }]);
	assert.deepEqual((await ctx.live.choose({ convId: "c2" })).fallback, null);
	assert.equal((await ctx.live.choose({ convId: "c2" })).vendor, "openai-live");
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "왜 안 돼" });
	assert.ok(ctx.completes[0].prompt.includes("크레딧 없음"));
	ctx.clock.ms += 10 * MINUTE + 1;
	assert.deepEqual(await ctx.live.choose({ convId: "c1" }).then(({ vendor, fallback }) => [vendor, fallback]), ["openai-live", null]);
	assert.equal(ctx.logs.some((line) => line.includes(OPENAI_KEY)), false);
});

test("D8 a talk that fell back keeps its browser-voice watch open", async (t) => {
	const ctx = setup({ keys: { openai: OPENAI_KEY }, fetchImpl: async () => ({ ok: false, status: 402, json: async () => ({}) }) });
	t.after(ctx.cleanup);
	await start(ctx, "c1", "openai-live", { sdp: "v=0" }).catch(() => {});
	assert.equal((await ctx.live.choose({ convId: "c1" })).vendor, "webspeech");
	const held = ctx.live.watch({ convId: "c1", vendor: "webspeech" });
	const open = () => Promise.race([held, Promise.resolve("open")]);
	assert.equal(await open(), "open");
	ctx.live.policyChanged();
	assert.equal(await open(), "open");
	ctx.live.close();
	assert.deepEqual(await held, { vendorAllowed: true });
});

test("D8 a talk that fell back keeps its replacement past the 10 minutes, and its next choice tries the paid vendor again", async (t) => {
	const ctx = setup({ keys: { openai: OPENAI_KEY }, fetchImpl: async () => ({ ok: false, status: 402, json: async () => ({}) }) });
	t.after(ctx.cleanup);
	await start(ctx, "c1", "openai-live", { sdp: "v=0" }).catch(() => {});
	assert.equal((await ctx.live.choose({ convId: "c1" })).vendor, "webspeech");
	ctx.clock.ms += 10 * MINUTE + 1;
	assert.equal((await say(ctx.live, "c1", "owner", "계속 말한다")).vendorAllowed, true);
	const held = ctx.live.watch({ convId: "c1", vendor: "webspeech" });
	assert.equal(await Promise.race([held, Promise.resolve("open")]), "open");
	ctx.live.close();
	assert.deepEqual(await held, { vendorAllowed: true });
	assert.deepEqual(await ctx.live.choose({ convId: "c1" }).then(({ vendor, fallback }) => [vendor, fallback]), ["openai-live", null]);
});

test("D8 the fallback reason follows the vendor's status", async (t) => {
	const answers = { 401: "키가 맞지 않음", 403: "키가 맞지 않음", 429: "크레딧 없음", 500: "연결 실패", none: "연결 실패" };
	for (const [status, reason] of Object.entries(answers)) {
		const fetchImpl = async () => {
			if (status === "none") throw new Error(`down ${GEMINI_KEY}`);
			return { ok: false, status: Number(status), json: async () => ({}) };
		};
		const ctx = setup({ keys: { gemini: GEMINI_KEY }, fetchImpl });
		t.after(ctx.cleanup);
		await start(ctx, "c1", "gemini-live").catch(() => {});
		assert.deepEqual((await ctx.live.choose({ convId: "c1" })).fallback, { from: "gemini-live", reason }, status);
		assert.equal(ctx.logs.some((line) => line.includes(GEMINI_KEY)), false);
	}
});

test("D9 greet speaks the chief's greeting and only that it listens after a recent turn", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const first = await ctx.live.greet({ convId: "c1" });
	assert.ok(first.say.includes("단비"));
	assert.deepEqual(await ctx.live.greet({ convId: "c1" }), { say: "말씀하세요." });
	ctx.clock.ms += 11 * MINUTE;
	const again = await ctx.live.greet({ convId: "c1" });
	assert.equal(again.say, first.say);
	const turns = (await ctx.live.conversation("c1")).turns.map((turn) => [turn.turnId, turn.role, turn.via, turn.text]);
	assert.deepEqual(turns, [["c1-g1", "assistant", "greet", first.say], ["c1-g2", "assistant", "greet", "말씀하세요."], ["c1-g3", "assistant", "greet", first.say]]);
	const off = setup({ on: false });
	t.after(off.cleanup);
	assert.ok((await off.live.greet({ convId: "c1" })).say.length > 0);
});

test("D10 paid vendor instructions hold the voice text, the facts and the resume block in that order", async (t) => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	t.after(ctx.cleanup);
	await say(ctx.live, "c1", "owner", "이전 말");
	const session = await start(ctx, "c1", "gemini-live");
	const text = session.setup.setup.systemInstruction.parts[0].text;
	assert.ok(text.startsWith("음성 비서 규칙\n\n"));
	const at = ["단비", "새봄", "[이어지는 대화]", "이전 말"].map((part) => text.indexOf(part));
	assert.ok(at.every((index, i) => index > 0 && (i === 0 || index > at[i - 1])), JSON.stringify(at));
});

test("paid vendor facts hold the talk's newest chief answer after the resume window", async (t) => {
	const ctx = setup({ keys: { gemini: GEMINI_KEY } });
	t.after(ctx.cleanup);
	ctx.org.query.state = () => ({ ...ORG_STATE, chief: { open: [], recent: [] } });
	// Answered 31 minutes before START (10:00 in +09:00): out of the resume window, still the talk's last answer.
	const row = { id: "k-261208-aaaaaa", intent: "일정", state: "answered", createdAt: START - 35 * MINUTE, answeredAt: START - 31 * MINUTE, toldAt: START - 31 * MINUTE, text: "금요일 오후를 권합니다." };
	ctx.org.query.inquiries = ({ convId }) => (convId === "c1" ? [row] : []);
	const text = (await start(ctx, "c1", "gemini-live")).setup.setup.systemInstruction.parts[0].text;
	assert.ok(text.includes("[총괄]\n하는 일: 없음\n마지막 답 (09:29): 금요일 오후를 권합니다."), text);
	const other = (await start(ctx, "c2", "gemini-live")).setup.setup.systemInstruction.parts[0].text;
	assert.equal(other.includes("마지막 답"), false);
});

test("greet warms once with the same system prompt, models and thinking as the next turn", async (t) => {
	const warms = [];
	const completes = [];
	const ctx = setup({ model: { ...answering(completes), warm: (request) => warms.push(request) } });
	t.after(ctx.cleanup);
	await ctx.live.greet({ convId: "c1" });
	assert.equal(warms.length, 1);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "안녕" });
	assert.equal(completes.length, 1);
	for (const field of ["systemPrompt", "models", "thinking"]) assert.deepEqual(warms[0][field], completes[0][field], field);
});

test("greet with store false leaves the greeting for a vendor that stores its own transcript of it", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	const first = await ctx.live.greet({ convId: "c1", store: false });
	assert.ok(first.say.includes("단비"));
	assert.deepEqual((await ctx.live.conversation("c1")).turns, []);
	await say(ctx.live, "c1", "assistant", first.say);
	assert.deepEqual(await ctx.live.greet({ convId: "c1", store: false }), { say: "말씀하세요." });
	assert.deepEqual((await ctx.live.conversation("c1")).turns.map((turn) => [turn.role, turn.text]), [["assistant", first.say]]);
});

test("greet still warms when a recent turn makes it say only that it listens", async (t) => {
	const warms = [];
	const ctx = setup({ model: { warm: (request) => warms.push(request) } });
	t.after(ctx.cleanup);
	await say(ctx.live, "c1", "owner", "안녕");
	ctx.clock.ms += 9 * MINUTE;
	assert.deepEqual(await ctx.live.greet({ convId: "c1" }), { say: "말씀하세요." });
	assert.equal(warms.length, 1);
});

test("greet works when the model has no warm function", async (t) => {
	const ctx = setup();
	t.after(ctx.cleanup);
	assert.match((await ctx.live.greet({ convId: "c1" })).say, /단비/);
});

test("greet answers without waiting for warm to settle", async (t) => {
	let called = false;
	const pending = new Promise(() => {});
	const ctx = setup({ model: { warm: () => { called = true; return pending; } } });
	t.after(ctx.cleanup);
	assert.match((await ctx.live.greet({ convId: "c1" })).say, /단비/);
	assert.equal(called, true);
});

for (const [kind, warm] of [
	["a throw", () => { throw new Error("warm failed"); }],
	["a rejection", () => Promise.reject(new Error("warm failed"))],
]) {
	test(`greet ignores ${kind} from warm`, async (t) => {
		let called = false;
		const ctx = setup({ model: { warm: () => { called = true; return warm(); } } });
		t.after(ctx.cleanup);
		assert.match((await ctx.live.greet({ convId: "c1" })).say, /단비/);
		assert.equal(called, true);
		assert.deepEqual(ctx.logs, []);
	});
}

test("the brain's owner rule comes before its final two format lines", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "My routine?" });
	const lines = requests[0].systemPrompt.split("\n");
	assert.ok(lines[lines.length - 3].includes("[소유자]"));
});

test("the system prompt still ends with the format marker and JSON prefix", async (t) => {
	const requests = [];
	const ctx = setup({ model: answering(requests) });
	t.after(ctx.cleanup);
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "My routine?" });
	assert.match(requests[0].systemPrompt.split("\n").at(-1), /^\[[^\]]+\].*\{"say":"/);
});

test("the per-turn prompt ends with the same format reminder after each tool hop", async (t) => {
	const requests = [];
	const reply = JSON.stringify({ say: "", tool: { name: "get_brief", args: {} } });
	const ctx = setup({ model: answering(requests, { text: reply }) });
	t.after(ctx.cleanup);
	ctx.org.query.state = () => ({
		...ORG_STATE,
		owner: { routine: { lines: ["Owner routine sample"] }, now: "active", day: { start: START }, profile: {}, week: {} },
	});
	await ctx.live.turn({ convId: "c1", turnId: "u1", text: "My routine?" });
	assert.equal(requests.length, 3);
	for (const { prompt, systemPrompt } of requests) {
		assert.ok(prompt.includes("Owner routine sample"));
		assert.equal(prompt.split("\n").at(-1), systemPrompt.split("\n").at(-1));
	}
});
