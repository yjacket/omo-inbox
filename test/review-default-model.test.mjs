import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createServer } from "../src/server.mjs";
import { identityFor } from "../src/identity.mjs";
import { proceedTime } from "../src/followup.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";

// The Review default invariant (README "Board wake"), checked against a reference model over random sequences:
// /api/here gives a proceed time only for the newest revision's default, only after a page or display confirmation of
// that revision, fixed at that confirmation (a later policy change never moves it); a view, an older revision, a
// refused default or feedback never starts one.
const START = Date.parse("2026-10-17T02:00:00Z");
const MINUTE = 60_000;
const TAILNET = { "x-forwarded-for": "100.64.0.50", "tailscale-user-login": "owner@example.com" };

function mulberry32(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

async function withServer(t) {
	const tmp = makeTmpHome("review-model-");
	const clock = { at: START };
	const server = createServer({
		home: tmp.home,
		webDir: path.join(tmp.home, "web"),
		port: 0,
		config: { v: 1, port: 0, publicBase: null, pcTailnetIps: [] },
		env: { ...process.env, OMO_ORG_HOME: path.join(tmp.home, "org") },
		now: () => new Date(clock.at),
		setTimer: () => 0,
		clearTimer: () => {},
		setEvery: () => ({ unref() {} }),
		clearEvery: () => {},
		pusher: { publicKey: "k", subscribe() {}, unsubscribe() {}, notifyOne: async () => {}, notify: async () => {} },
	});
	const { port } = await server.listen();
	t.after(async () => {
		await server.close();
		tmp.cleanup();
	});
	const base = `http://127.0.0.1:${port}`;
	const post = async (route, body, headers = {}) => {
		const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json", "x-inbox": "1", ...headers }, body: JSON.stringify(body) });
		const out = { status: res.status, body: await res.json() };
		await server.drain();
		return out;
	};
	return { home: tmp.home, clock, base, post };
}

function board(home) {
	const dir = path.join(home, "board");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "board.json"), JSON.stringify({
		title: "문구 고치기",
		sections: [{ title: "화면", cards: [{ title: "문구", frames: [["지금", "screen.svg"]] }] }],
		questions: [{ id: "q1", text: "짧게 바꿀까요?", options: [{ value: "a", label: "예" }, { value: "b", label: "아니요" }] }],
	}));
	fs.writeFileSync(path.join(dir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
	return dir;
}

const OPS = ["revise-default", "revise-none", "revise-owner", "view-newest", "view-old", "confirm-page", "confirm-old", "confirm-display", "feedback", "policy", "advance"];

test("over random sequences the Review proceed time follows the shown-default invariant", async (t) => {
	const seen = Object.fromEntries(OPS.map((op) => [op, 0]));
	const counts = { accepted: 0, refused: 0, proceedObserved: 0, unmovedAfterPolicy: 0 };
	for (let seed = 1; seed <= 30; seed++) {
		const rand = mulberry32(seed);
		const ctx = await withServer(t);
		const srcDir = board(ctx.home);
		const orgDir = path.join(ctx.home, "org");
		fs.mkdirSync(orgDir, { recursive: true });
		let vetoMin = 60;
		const writePolicy = () => fs.writeFileSync(path.join(orgDir, "policy.json"), JSON.stringify({ nudge: { vetoMin } }));
		writePolicy();
		const identity = await identityFor(srcDir, {});
		const submitted = await ctx.post("/api/proposals", { identity: { ...identity, session: { id: "s1", file: null } }, title: "문구 고치기", srcDir, force: true });
		const id = submitted.body.summary.id;
		// The model.
		let newest = 1;
		let lastEvent = { type: "submitted", withDefault: false };
		let shown = null;
		// The proceed time each revise push promised: its send time plus vetoMin then; no confirmation stores an earlier one.
		let promised = null;
		for (let step = 0; step < 14; step++) {
			const op = OPS[Math.floor(rand() * OPS.length)];
			seen[op] += 1;
			const defaultActive = lastEvent.type === "revised" && lastEvent.withDefault;
			if (op === "revise-default" || op === "revise-none" || op === "revise-owner") {
				const body = { srcDir, session: "s1", ...(op === "revise-none" ? {} : { default: op === "revise-owner" ? "main에 머지하기" : "문구를 짧게 고치기", kind: "plain" }) };
				const res = await ctx.post(`/api/p/${id}/revise`, body);
				if (op === "revise-owner") assert.equal(res.status, 400, `seed ${seed} step ${step}: owner-only default refused`);
				else {
					assert.equal(res.status, 200);
					newest += 1;
					lastEvent = { type: "revised", withDefault: op === "revise-default" };
					promised = op === "revise-default" ? ctx.clock.at + vetoMin * MINUTE : null;
				}
			} else if (op === "view-newest" || op === "view-old") {
				const rev = op === "view-newest" ? newest : Math.max(1, newest - 1);
				const res = await ctx.post(`/api/p/${id}/viewed`, { rev }, TAILNET);
				const stored = shown && shown.rev === newest && defaultActive ? shown.proceedAt : null;
				assert.equal(res.body.proceedAt, stored, `seed ${seed} step ${step}: a view reports the stored time only`);
				const offers = defaultActive && !stored && rev === newest;
				assert.equal(res.body.offer !== null, offers, `seed ${seed} step ${step}: an offer only for an unshown newest default`);
				if (offers) assert.equal(res.body.offer, new Date(Math.max(ctx.clock.at + vetoMin * MINUTE, promised)).toISOString(), `seed ${seed} step ${step}: the offer is never earlier than the push promise`);
			} else if (op === "confirm-page" || op === "confirm-old" || op === "confirm-display") {
				const rev = op === "confirm-old" ? Math.max(1, newest - 1) : newest;
				const source = op === "confirm-display" ? "display" : "page";
				const res = await ctx.post(`/api/p/${id}/shown`, { rev, source }, TAILNET);
				const counts_ = defaultActive && rev === newest;
				assert.equal(res.status, counts_ ? 200 : 400, `seed ${seed} step ${step}: only the newest shown default can be confirmed`);
				if (counts_) {
					counts.accepted += 1;
					if (!shown || shown.rev < newest) {
						const policy = { ...DEFAULT_POLICY, nudge: { ...DEFAULT_POLICY.nudge, vetoMin } };
						const rule = source === "display" ? proceedTime(ctx.clock.at, { policy, routine: null }).proceedAt : ctx.clock.at + vetoMin * MINUTE;
						shown = { rev: newest, proceedAt: new Date(Math.max(rule, promised)).toISOString() };
					}
					assert.equal(res.body.proceedAt, shown.proceedAt, `seed ${seed} step ${step}: the first confirmation wins`);
				} else counts.refused += 1;
			} else if (op === "feedback") {
				const res = await ctx.post(`/api/p/${id}/feedback`, { rev: newest, verdict: "change", comment: "다시" }, TAILNET);
				assert.equal(res.status, 200);
				lastEvent = { type: "feedback", withDefault: false };
			} else if (op === "policy") {
				vetoMin = vetoMin === 60 ? 90 : 60;
				writePolicy();
				if (shown && shown.rev === newest && defaultActive) counts.unmovedAfterPolicy += 1;
			} else {
				ctx.clock.at += Math.ceil(rand() * 30) * MINUTE;
			}
			const here = await fetch(`${ctx.base}/api/here?cwd=${encodeURIComponent(ctx.home)}&session=s1`);
			const entry = (await here.json()).waiting?.find((item) => item.id === id);
			const active = lastEvent.type === "revised" && lastEvent.withDefault;
			const expected = active && shown && shown.rev === newest ? shown.proceedAt : null;
			assert.equal(entry?.proceedAt ?? null, expected, `seed ${seed} step ${step} after ${op}: /api/here proceed time`);
			if (expected) counts.proceedObserved += 1;
		}
	}
	// Not vacuous: every kind of step ran and each outcome showed up.
	for (const op of OPS) assert.ok(seen[op] >= 15, `${op} ran ${seen[op]} times`);
	assert.ok(counts.accepted >= 15 && counts.refused >= 15, JSON.stringify(counts));
	assert.ok(counts.proceedObserved >= 20 && counts.unmovedAfterPolicy >= 3, JSON.stringify(counts));
});
