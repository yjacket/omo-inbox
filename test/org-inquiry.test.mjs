import assert from "node:assert/strict";
import test from "node:test";
import { validateNotice } from "../src/notices.mjs";
import { ORG_PRODUCER } from "../src/policy.mjs";
import { planDispatch } from "../src/org/dispatch.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import * as inquiry from "../src/org/inquiry.mjs";
import { changeInquiry, chiefView, conversationInquiries, inquiryFacts, planInquiries } from "../src/org/inquiry.mjs";

const MIN = 60000;
// What the owner reads and the bounds the README names, written out here rather than imported.
const SILENT = "10분 동안 소식 없음";
const OVERDUE = "30분 넘김";
const ENDED = "세션이 답 없이 끝남";
const WAIT = 10 * MIN;
const BOUND = 30 * MIN;
const nowMs = 86400000;
const facts = { convId: "a_b-3", intent: "plan it", talk: [] };
const queued = {
	id: "q", kind: "inquiry", personaId: "chief", facts, state: "queued",
	createdAt: nowMs - 600000, launchedAt: null, answeredAt: null, endedAt: null, toldAt: null, noticedAt: null, result: null,
};
const done = { ...queued, state: "done", answeredAt: nowMs - 60000, result: "가".repeat(120) + "!" };

test("handover normalizes intent, bounds talk and accepts only live IDs and roles", () => {
	const read = (patch) => inquiryFacts({ ...facts, ...patch });
	assert.deepEqual(read({ intent: "  plan\n\t it  ", via: "voice" }), facts);
	const turn = { role: "owner", text: "💡".repeat(300) };
	const full = { convId: "A".repeat(80), intent: "가".repeat(200), talk: Array(12).fill(turn) };
	assert.deepEqual(read(full), full);
	for (const patch of [
		{ convId: "" }, { convId: "/x" }, { convId: 1 }, { convId: "x".repeat(81) },
		{ intent: " " }, { intent: null }, { intent: "x".repeat(201) },
		{ talk: null }, { talk: Array(13).fill(turn) }, { talk: [null] }, { talk: [{ ...turn, role: "system" }] },
		{ talk: [{ role: "assistant", text: 2 }] }, { talk: [{ ...turn, text: turn.text + "!" }] },
	]) assert.equal(read(patch), null);
});

test("an open request ends ten minutes after its latest sign of life, and thirty minutes after it was made whatever comes", () => {
	const wait = WAIT;
	const max = BOUND;
	const launched = (patch) => ({ ...queued, state: "launched", ...patch });
	const said = (at) => [{ n: 1, text: "a", at }];
	const cases = [
		["made", { createdAt: nowMs - wait }, "silent"],
		["made-young", { createdAt: nowMs - wait + 1 }, null],
		["started", launched({ createdAt: nowMs - 2 * wait, launchedAt: nowMs - wait }), "silent"],
		["started-young", launched({ createdAt: nowMs - 2 * wait, launchedAt: nowMs - wait + 1 }), null],
		["reported", launched({ createdAt: nowMs - 2 * wait, launchedAt: nowMs - 2 * wait, progress: said(nowMs - wait) }), "silent"],
		["reported-young", launched({ createdAt: nowMs - 2 * wait, launchedAt: nowMs - 2 * wait, progress: said(nowMs - wait + 1) }), null],
		["overdue", launched({ createdAt: nowMs - max, launchedAt: nowMs - max, progress: said(nowMs - 1) }), "overdue"],
		["overdue-young", launched({ createdAt: nowMs - max + 1, launchedAt: nowMs - max + 1, progress: said(nowMs - 1) }), null],
		["overdue-silent", launched({ createdAt: nowMs - max, launchedAt: nowMs - max }), "overdue"],
	];
	const dockets = cases.map(([id, patch]) => ({ ...queued, ...patch, id }));
	assert.deepEqual(planInquiries({ nowMs, dockets }).commands,
		cases.filter(([, , reason]) => reason).map(([docketId, , reason]) => ({ verb: "inquiry.expire", args: { docketId, reason } })));
});

test("each unseen result has one linked notice at sixty seconds, timed from the latest answer", () => {
	const failed = { ...queued, state: "failed", endedAt: nowMs - 60000 };
	for (const [docket, state, title, preview] of [
		// Records from before reasons existed: a timeout was silence, a dispatch failure was the session ending.
		[failed, "unanswered", "총괄이 답하지 못했습니다", SILENT],
		// Ended by dispatch (its session died): timed from the failure, not from the epoch.
		[{ ...queued, state: "failed", failedAt: nowMs - 60000 }, "unanswered", "총괄이 답하지 못했습니다", ENDED],
		[{ ...done, endedAt: nowMs - 120000 }, "answered", "총괄의 답", "가".repeat(120)],
	]) {
		const dockets = [docket, { ...docket, id: "t", toldAt: nowMs }, { ...docket, id: "n", noticedAt: nowMs }];
		assert.deepEqual(planInquiries({ nowMs: nowMs - 1, dockets }).notices, []);
		const notices = planInquiries({ nowMs, dockets }).notices;
		assert.equal(notices.length, 1);
		const [{ docketId, notice: { body, ...notice } }] = notices;
		assert.equal(docketId, "q");
		assert.deepEqual(notice, { key: `inquiry:q:${state}`, title, urgency: "now", href: "/live?c=a_b-3" });
		assert.ok(body.startsWith(facts.intent));
		assert.equal(body.slice(facts.intent.length).trim(), preview);
	}
});

test("an unanswered notice names why it ended and the last progress line", () => {
	const progress = [{ n: 4, text: "로그 확인", at: nowMs - 70000 }, { n: 5, text: "원인 정리", at: nowMs - 65000 }];
	const docket = { ...queued, state: "failed", endedAt: nowMs - 60000, reason: "overdue", progress };
	const [{ notice }] = planInquiries({ nowMs, dockets: [docket] }).notices;
	assert.equal(notice.body, `${facts.intent}\n${OVERDUE}\n마지막 진행: 원인 정리`);
});

test("maximum astral requests keep a whole answer preview in a valid phone notice", () => {
	const intent = "💡".repeat(200);
	for (const letter of ["가", "🌎"]) {
		const docket = { ...done, facts: { ...facts, intent }, result: letter.repeat(8000) };
		const [{ notice }] = planInquiries({ nowMs, dockets: [docket] }).notices;
		const { key, href, ...fields } = notice;
		const checked = validateNotice({ v: 1, producer: ORG_PRODUCER, dedupeKey: key, url: href, ...fields });
		assert.equal(checked.ok, true, checked.errors?.join("; "));
		const [request, preview] = notice.body.split("\n");
		assert.ok(request && intent.startsWith(request));
		assert.ok(notice.body.isWellFormed());
		assert.equal(preview, letter.repeat(120));
	}
	const progress = [{ n: 1, text: "🌎".repeat(120), at: nowMs - 70000 }];
	const ended = { ...queued, facts: { ...facts, intent }, state: "failed", failedAt: nowMs - 60000, reason: "ended", progress };
	const [{ notice }] = planInquiries({ nowMs, dockets: [ended] }).notices;
	const { key, href, ...fields } = notice;
	const checked = validateNotice({ v: 1, producer: ORG_PRODUCER, dedupeKey: key, url: href, ...fields });
	assert.equal(checked.ok, true, checked.errors?.join("; "));
	const [request, reason, last] = notice.body.split("\n");
	assert.ok(request && intent.startsWith(request) && notice.body.isWellFormed());
	assert.deepEqual([reason, last], [ENDED, `마지막 진행: ${"🌎".repeat(120)}`]);
});

test("mixed docket order and unrelated kinds do not change which inquiries expire or notify", () => {
	const cases = {
		young: { ...queued, createdAt: nowMs - 599999 },
		bound: queued,
		overdue: { ...queued, state: "launched", createdAt: 1, launchedAt: 2 },
		early: { ...done, answeredAt: nowMs - 59999 },
		due: done,
		timeout: { ...queued, state: "failed", endedAt: nowMs - 61000 },
		dispatch: { ...queued, state: "failed", failedAt: nowMs - 60000 },
		told: { ...done, toldAt: nowMs },
		noticed: { ...done, noticedAt: nowMs },
		survey: { ...queued, kind: "survey" },
		profile: { ...done, kind: "profile" },
	};
	const dockets = Object.entries(cases).map(([id, docket]) => ({ ...docket, id }));
	let seed = 913;
	for (let run = 0; run < 500; run++) {
		for (let i = dockets.length - 1; i > 0; i--) {
			seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
			const j = Math.floor(seed / 4294967296 * (i + 1));
			[dockets[i], dockets[j]] = [dockets[j], dockets[i]];
		}
		const { commands, notices } = planInquiries({ nowMs, dockets });
		assert.deepEqual(commands.map(({ verb, args }) => `${verb}:${args.docketId}`).sort(),
			["inquiry.expire:bound", "inquiry.expire:overdue"]);
		assert.deepEqual(notices.map(({ docketId }) => docketId).sort(), ["dispatch", "due", "timeout"]);
	}
});

test("chief view orders open work and shows only the five newest results within thirty minutes", () => {
	const view = (dockets) => chiefView({ nowMs, chief: { id: "chief" }, dockets });
	const survey = { ...queued, id: "s", kind: "survey", state: "launched", createdAt: 1, launchedAt: 2 };
	const failed = { ...queued, state: "failed", endedAt: nowMs - 1800000 };
	const died = { ...queued, id: "f", state: "failed", failedAt: nowMs - 5 };
	assert.deepEqual(view([queued, survey, { ...queued, personaId: "head" }, failed, died,
		{ ...failed, id: "old", endedAt: failed.endedAt - 1 }, { ...done, kind: "survey" }]), {
		open: [
			{ id: "s", kind: "survey", state: "launched", createdAt: 1, launchedAt: 2, intent: null, progress: null },
			{ id: "q", kind: "inquiry", state: "queued", createdAt: queued.createdAt, launchedAt: null, intent: facts.intent, progress: null },
		],
		recent: [
			{ id: "f", state: "unanswered", reason: "ended", intent: facts.intent, at: died.failedAt },
			{ id: "q", state: "unanswered", reason: "silent", intent: facts.intent, at: failed.endedAt },
		],
	});
	const recent = view(Array.from({ length: 8 }, (_, i) => ({ ...done, id: String(i), answeredAt: done.answeredAt + i }))).recent;
	assert.deepEqual(recent.map(({ id }) => id), ["7", "6", "5", "4", "3"]);
});

const CHIEF_ACTOR = { kind: "chief", personaId: "chief" };
const working = { ...queued, state: "launched", sessionId: "s-1", launchedAt: nowMs - 500000, progress: [] };
const report = (docket, text, patch = {}) =>
	changeInquiry("inquiry.progress", docket, { at: nowMs, sessionId: "s-1", actor: CHIEF_ACTOR, args: { docketId: docket.id, text }, ...patch });

test("only the launched session reports progress: one trimmed line of at most 120 characters, the newest five kept", () => {
	for (const [docket, patch] of [
		[queued, {}],
		[working, { sessionId: "s-2" }],
		[working, { sessionId: null }],
		[working, { actor: { ...CHIEF_ACTOR, personaId: "other" } }],
		[{ ...working, state: "done" }, {}],
		[{ ...working, state: "failed", endedAt: nowMs - 1 }, {}],
	]) assert.throws(() => report(docket, "a", patch), { code: "bad_state" });
	for (const text of [
		"", "   ", "가".repeat(121), "a\nb", "a\tb", "a\u0000", "a\u2028b", "a\u2029b", 7, null,
		"확인 /tmp/a.csv", "https://h.invalid 확인", "C:\\x 확인", "`code` 확인", "a=b", "me@example.invalid", "README.md 읽기", "k-261208-aaaaaa 확인",
	]) {
		assert.throws(() => report(working, text), { code: "bad_progress" });
	}
	const longest = "💡".repeat(120);
	assert.deepEqual(report(working, `  ${longest} `), { next: { ...working, progress: [{ n: 1, text: longest, at: nowMs }] }, result: { docketId: "q", n: 1 } });
	let docket = working;
	for (let i = 1; i <= 7; i++) docket = report(docket, `step ${i}`).next;
	assert.deepEqual(docket.progress.map(({ n, text }) => [n, text]), [3, 4, 5, 6, 7].map((n) => [n, `step ${n}`]));
	assert.equal(docket.state, "launched");
	// A record from before progress existed starts at line one.
	const { progress: _, ...older } = working;
	assert.deepEqual(report(older, "a").next.progress, [{ n: 1, text: "a", at: nowMs }]);
});

test("expiry records its reason, and only silence or the thirty-minute bound can expire a request", () => {
	for (const reason of ["silent", "overdue"]) {
		const { next } = changeInquiry("inquiry.expire", working, { at: nowMs, args: { docketId: "q", reason } });
		assert.deepEqual([next.state, next.endedAt, next.reason], ["failed", nowMs, reason]);
	}
	for (const reason of [undefined, "ended", "x"]) {
		assert.throws(() => changeInquiry("inquiry.expire", working, { at: nowMs, args: { docketId: "q", reason } }), { code: "bad_inquiry" });
	}
});

test("a conversation's rows carry each request's progress and why an unanswered one ended", () => {
	const progress = [{ n: 1, text: "a", at: 5 }];
	const dockets = [
		{ ...working, id: "o", progress },
		{ ...queued, id: "s", state: "failed", endedAt: nowMs - 1 },
		{ ...queued, id: "x", state: "failed", failedAt: nowMs - 1 },
		{ ...queued, id: "v", state: "failed", endedAt: nowMs - 1, reason: "overdue", progress },
		{ ...done, id: "d", reason: "silent", endedAt: nowMs - 2 },
	];
	const rows = conversationInquiries({ convId: facts.convId, nowMs, dockets });
	assert.deepEqual(Object.fromEntries(rows.map(({ id, progress: lines, reason }) => [id, [lines, reason]])), {
		o: [progress, null], s: [[], "silent"], x: [[], "ended"], v: [progress, "overdue"], d: [[], null],
	});
});

test("chief view carries the last progress line of open work and why each ended request went unanswered", () => {
	const progress = [{ n: 1, text: "a", at: 5 }, { n: 2, text: "b", at: 6 }];
	const ended = { ...queued, id: "e", state: "failed", failedAt: nowMs - 1, reason: "ended", progress };
	const view = chiefView({ nowMs, chief: { id: "chief" }, dockets: [{ ...working, progress }, ended, done] });
	assert.deepEqual(view.open.map(({ id, progress: last }) => [id, last]), [["q", progress[1]]]);
	assert.deepEqual(view.recent.map(({ id, reason }) => [id, reason]), [["e", "ended"], ["q", null]]);
});

test("a request's limits are ten silent minutes and thirty minutes after it was made", () => {
	assert.deepEqual(inquiry.inquiryLimits(queued), { silentMin: 10, closesAt: queued.createdAt + 30 * MIN });
});

test("a follow-up's facts hold the newest three ended requests of its talk, answers whole, within thirty minutes before it", () => {
	const asked = { ...queued, id: "new", createdAt: nowMs };
	const answered = (id, at, patch = {}) => ({ ...done, id, createdAt: at - 5000, answeredAt: at, result: `answer ${id}`, ...patch });
	const shown = (dockets) => inquiry.earlierInquiries(asked, dockets).map(({ intent, state, answer, closedAt }) => [intent, state, answer, closedAt - nowMs]);
	const unanswered = { ...queued, id: "c", state: "failed", createdAt: nowMs - 200000, endedAt: nowMs - 3 * MIN };
	const noise = [
		asked,
		{ ...queued, id: "open", createdAt: nowMs - 5000 },
		answered("other", nowMs - MIN, { facts: { ...facts, convId: "else" } }),
		{ ...answered("survey", nowMs - MIN), kind: "survey" },
		answered("later", nowMs + MIN, { createdAt: nowMs + 1 }),
	];
	assert.deepEqual(shown([...noise, answered("a", nowMs - MIN), answered("b", nowMs - 2 * MIN), unanswered, answered("d", nowMs - 4 * MIN)]), [
		[facts.intent, "answered", "answer a", -MIN],
		[facts.intent, "answered", "answer b", -2 * MIN],
		[facts.intent, "unanswered", null, -3 * MIN],
	]);
	assert.deepEqual(shown([...noise, answered("edge", nowMs - 30 * MIN), answered("out", nowMs - 30 * MIN - 1)]), [[facts.intent, "answered", "answer edge", -30 * MIN]]);
	// As it stood when the follow-up was made: still open then is left out even if answered since; expired before and answered
	// since is unanswered without the answer; read later the list is the same.
	const stillOpen = answered("open-then", nowMs + MIN, { createdAt: nowMs - 5 * MIN });
	const expiredThen = { ...answered("expired-then", nowMs + 2 * MIN, { createdAt: nowMs - 20 * MIN }), endedAt: nowMs - 2 * MIN };
	assert.deepEqual(shown([...noise, stillOpen, expiredThen]), [[facts.intent, "unanswered", null, -2 * MIN]]);
});

test("seeded lifecycles: every open request ends exactly at ten silent minutes, the thirty-minute bound, or a second proven end", () => {
	let seed = 4242;
	const draw = (n) => {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	const chief = {
		id: "chief", org: "office", kind: "chief", name: "chief", model: null, thinking: "high", runtime: "headless",
		home: "C:/org/office/chief", memoryId: "chief-mem", budget: { period: "week", usd: 10 }, state: "active",
	};
	const registry = {
		v: 1,
		orgs: [{ id: "office", name: "Office", headId: null, budget: { period: "week", usd: 100 }, remote: null }],
		personas: [chief],
		bannedNames: [],
	};
	let counter = 0;
	const uuid = () => `00000000-0000-4000-8000-${(++counter).toString(16).padStart(12, "0")}`;
	const reasonCounts = { silent: 0, overdue: 0, ended: 0 };
	let relaunchedRuns = 0;
	for (let run = 0; run < 400; run++) {
		let docket = {
			id: "k-261218-aaaaaa", kind: "inquiry", org: "office", personaId: chief.id,
			subject: { type: "owner", id: "inquiry" }, workId: null, proposalId: null,
			facts: { convId: "a_b-3", intent: "plan it", talk: [] },
			attempt: 1, launchedAt: 0, state: "launched", sessionId: "s-1", createdAt: 0,
			result: null, answeredAt: null, endedAt: null, failedAt: null, toldAt: null, noticedAt: null, spokenAt: null,
			progress: [], reason: null,
		};
		let status = "running";
		let lastSign = 0;
		let now = 0;
		let relaunched = false;
		const observe = () => {
			const expected = now >= BOUND ? "overdue" : now - lastSign >= WAIT ? "silent" : null;
			const { commands, notices } = planInquiries({ nowMs: now, dockets: [docket] });
			if (expected) {
				assert.equal(commands.length, 1, `run ${run}: one expiry at ${now}`);
				assert.deepEqual([commands[0].verb, commands[0].args.docketId, commands[0].args.reason], ["inquiry.expire", docket.id, expected]);
				assert.deepEqual(notices, []);
				docket = changeInquiry("inquiry.expire", docket, { at: now, args: commands[0].args }).next;
				assert.deepEqual([docket.state, docket.reason, docket.endedAt, docket.failedAt], ["failed", expected, now, null]);
				if (expected === "overdue") assert.equal(now, BOUND, `run ${run}: overdue at ${now}`);
				else {
					assert.equal(now, lastSign + WAIT, `run ${run}: silent at ${now}`);
					assert.equal(now - lastSign, WAIT);
					assert.ok(now < BOUND, `run ${run}: silent at or after the bound`);
				}
				reasonCounts[expected] += 1;
				return;
			}
			assert.deepEqual(commands, [], `run ${run}: open at ${now} with a sign of life at ${lastSign}`);
			const running = new Set(status === "running" ? [docket.sessionId] : []);
			const ended = new Set(status === "proven-ended" ? [docket.sessionId] : []);
			const actions = planDispatch({
				items: [], events: [], dockets: [docket], proposals: [], registry,
				usage: { personas: {}, orgs: {} }, policy: DEFAULT_POLICY, nowMs: now, uuid,
				memoryExists: () => true, running, ended,
			});
			const mine = actions.filter((action) =>
				(action.type === "launch" && action.docketId === docket.id) ||
				(action.type === "command" && action.command.args?.docketId === docket.id));
			assert.equal(actions.length, mine.length, `run ${run}: unexpected dispatch actions at ${now}`);
			if (status === "proven-ended") {
				assert.equal(mine.length, 1, `run ${run}: one action after a proven end at ${now}`);
				if (docket.attempt >= 2) {
					const [fail] = mine;
					assert.equal(fail.type, "command");
					assert.deepEqual([fail.command.verb, fail.command.args.docketId], ["docket.fail", docket.id]);
					docket = { ...docket, state: "failed", failedAt: now, reason: "ended" };
					assert.deepEqual([docket.state, docket.reason, docket.failedAt, docket.endedAt], ["failed", "ended", now, null]);
					assert.ok(now < BOUND && now - lastSign < WAIT, `run ${run}: ended instead of expiring at ${now}`);
					reasonCounts.ended += 1;
				} else {
					const [launch] = mine;
					assert.equal(launch.type, "launch");
					assert.deepEqual([launch.spec.resume, launch.spec.sessionId], [true, docket.sessionId]);
					docket = { ...docket, state: "launched", attempt: docket.attempt + 1, launchedAt: now, sessionId: launch.spec.sessionId };
					status = "running";
					lastSign = now;
					relaunched = true;
				}
			} else {
				assert.deepEqual(mine, [], `run ${run}: dispatched without a proven end at ${now} (${status})`);
			}
			if (docket.state === "launched") {
				assert.ok(now < BOUND, `run ${run}: still open at the bound`);
				assert.ok(now - lastSign < WAIT, `run ${run}: still open after ten silent minutes`);
				assert.equal(docket.reason, null);
			}
			assert.equal(lastSign, Math.max(0, docket.launchedAt ?? 0, docket.progress.at(-1)?.at ?? 0), `run ${run}: last sign`);
		};
		for (;;) {
			const t = now + (1 + draw(4)) * MIN;
			const deadline = Math.min(lastSign + WAIT, BOUND);
			if (deadline <= t) {
				now = deadline;
				observe();
				assert.equal(docket.state, "failed", `run ${run}: open at deadline ${now}`);
				break;
			}
			now = t;
			const roll = draw(10);
			if (roll < 4) {
				if (status === "running") {
					docket = changeInquiry("inquiry.progress", docket, {
						at: now, sessionId: docket.sessionId, actor: CHIEF_ACTOR, args: { docketId: docket.id, text: "x" },
					}).next;
					lastSign = now;
				}
			} else if (roll < 7) status = "proven-ended";
			else if (roll === 7) status = "no-receipt";
			else if (roll === 8) status = "sink";
			observe();
			if (docket.state === "failed") break;
		}
		if (relaunched) relaunchedRuns += 1;
	}
	assert.ok(reasonCounts.silent > 0, "silent reason occurred");
	assert.ok(reasonCounts.overdue > 0, "overdue reason occurred");
	assert.ok(reasonCounts.ended > 0, "ended reason occurred");
	assert.ok(relaunchedRuns >= 100, `at least 100 runs relaunched, got ${relaunchedRuns}`);
});

test("a line said as written is plain: dates, ratios, ranges and marks pass; links, paths, code, ids and secrets never do", () => {
	for (const text of [
		"12/19(토) 확정", "평점 4.8/5점", "3~5일", "e.g. U.S. v2.0 3.5배", "**자료 확인.** 일정 검토?", "👍🏽 𠮷田 가\u0301", "검토...? 다음",
		"출시 일정과 QA 기록을 확인하는 중", "단계: 검토 & 정리 100%", "「확인했습니다。」 정리합니다。", "가격 10?20",
		"3.5ms 걸림", "확인했습니다.승인 대기입니다.", "U.S.는", "비밀번호 변경 확인", "2026.12.19", "No.1", "10x2배", "deadbeef", "a.m. 회의",
		"비용 2,000,000원 정산 완료", "검토 (*) 승인", "확인했습니다.👍 다음 단계입니다.", "【확인했습니다.】 승인 대기", "e.g.자료",
		"검토했습니다.한국어 번역을 시작합니다.", "1차 검토 PASS: 다음 단계", "확인했습니다.3건 남았습니다.", "1.5GB 받음", "검토 \" * \" 승인",
	]) assert.equal(inquiry.plainText(text), true, text);
	for (const text of [
		"확인 /tmp/a.csv", "https://h.invalid", "www.example 확인", "C:\\x", "`code`", "a=b", "me@x", "README.md 확인", "Node.js 확인",
		"k-261208-aaaaaa 확인", "261219-5sx2", "deadbeef12", "password: hunter2", "A/B 테스트", "12 /19", "h.invalid/?q=기밀LEAK",
		"승인(/tmp/a.csv)", "~/LEAK", "../LEAK", "\\\\server\\share", "sk-abcdefghijklmnop1234", "report_k-261208-aaaaaa_v2", "a".repeat(40),
		"급여명세서.pdf 확인", "사내.한국 확인", "확인 main.c 완료", "확인 .env 완료", "백업 backup.7z 확인", "확인 파일.xlsx 완료", "급여명세서.pdf를 확인",
		"비밀번호: 1234 확인", "확인 API key: TESTONLY 완료", "API key: TESTONLY", "암호：abc", "확인 abcdefgh+ijklmn 완료", "확인 0xDEADBEEF 완료", "PIN: 0000", "e.g.QA",
		"백업 2026.7z 확인", "확인 1.c 완료", "**비밀번호**: 1234", "사내.한국",
	]) assert.equal(inquiry.plainText(text), false, text);
});

test("seeded lines: any link, path, code, id or secret anywhere in otherwise plain words is refused as progress", () => {
	let seed = 909;
	const draw = (n) => {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	const WORDS = ["자료", "일정", "검토", "12/19", "4.8/5점", "3~5일", "e.g.", "v2.0", "U.S.", "𠮷田", "👍🏽", "(토)", "「확인」", "?", "。", "**"];
	const TECHNICAL = [
		"https://h.invalid/a?q=LEAK", "http://localhost/LEAK", "www.h.invalid", "/srv/LEAK", "/tmp/a.csv。", "(/data/x/year=2026/month=LEAK)",
		"C:\\x\\LEAK", "C:/x/LEAK", "~/LEAK", "../LEAK", "./LEAK", "\\\\server\\share\\LEAK", "`LEAK`", "```LEAK```", "pwd=`LEAK`",
		"password=LEAK", "passwd: LEAK", "LEAK@h.invalid", "LEAK.md", "h.invalid?q=LEAK", "k-261208-aaaaaa", "w-261208-bbbbbb_결과",
		"261219-5sx2", "deadbeefcafe12", "sk-abcdefghijklmnopqrst", "x".repeat(32), "A/B", "q=LEAK",
	];
	const at = Date.UTC(2026, 11, 8);
	for (let run = 0; run < 500; run++) {
		const words = Array.from({ length: 1 + draw(8) }, () => WORDS[draw(WORDS.length)]);
		// Glued plain words can form a dotted name (e.g.v2.0), so the plain side is spaced.
		const plain = words.join(" ");
		const marked = [...words];
		marked.splice(draw(words.length + 1), 0, TECHNICAL[draw(TECHNICAL.length)]);
		const text = marked.join(draw(2) ? " " : "").slice(0, 120);
		assert.equal(inquiry.plainText(plain), true, plain);
		if (!TECHNICAL.some((token) => text.includes(token))) continue;
		const docket = { ...queued, state: "launched", sessionId: "s", progress: [] };
		assert.throws(() => changeInquiry("inquiry.progress", docket, { at, sessionId: "s", actor: CHIEF_ACTOR, args: { docketId: docket.id, text } }),
			{ code: "bad_progress" }, text);
	}
});
