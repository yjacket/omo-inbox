import test from "node:test";
import assert from "node:assert/strict";
import { periodStart } from "../src/org/budget.mjs";
import { budgetCard } from "../src/org/dispatch.mjs";
import { buildRoutine } from "../src/org/owner.mjs";
import { busyOf, keptOf, ownerGoals, planInputs, proposeWeek, weekOf } from "../src/org/ownerweek.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { briefingOf, ownerView, planOwner, PROFILE_LIMITS } from "../src/org/proactive.mjs";

const TZ = "+09:00";
const H = 3600000;
const DAY = 24 * H;
/** Epoch ms of a local time at +09:00. */
const local = (month, day, hour, minute = 0) => Date.UTC(2026, month - 1, day, hour - 9, minute);
const NOW = local(12, 15, 14); // Tuesday 14:00; the week began Monday 2026-12-14.
const DAY_KEY = "2026-12-15";
const WEEK_KEY = "2026-12-14";

function samples(hours, days = 10, end = NOW) {
	const out = [];
	for (let d = 1; d <= days; d += 1) for (const hour of hours) out.push(local(12, 15, hour) - d * DAY);
	return out.filter((at) => at <= end);
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

// Active 09-22 here, quiet 23-08: the owner day of NOW starts and is due at 09:00.
const ROUTINE = buildRoutine({ channels: { here: samples(range(9, 22)) }, nowMs: NOW, tz: TZ });
// The company is active from 09, this PC only from 13: the day starts at 09, its briefing is due at 13.
const SPLIT = buildRoutine({ channels: { here: samples(range(13, 22)), company: samples(range(9, 22)) }, nowMs: NOW, tz: TZ });
const UNKNOWN = buildRoutine({ channels: { here: samples(range(9, 22), 3) }, nowMs: NOW, tz: TZ });

const CHIEF = { id: "chief", org: "office", kind: "chief", name: "총괄", state: "active", budget: { period: "week", usd: 30 } };
const REGISTRY = {
	v: 1,
	orgs: [{ id: "product", name: "Product", headId: "head-p", remote: null, budget: { period: "week", usd: 100 } }],
	personas: [CHIEF],
};
const GOALS = { product: [{ id: "w1", period: "week", title: "Draft the spec", target: null, due: null, state: "open", weight: 3, parent: null, ownerMinutes: 60, channel: "here" }] };
const REFUSAL = { scope: { type: "persona", id: "chief" }, org: "office", name: "총괄", cap: 30, used: 30 };

function input(extra = {}) {
	return {
		nowMs: NOW,
		policy: DEFAULT_POLICY,
		registry: REGISTRY,
		items: [],
		events: [],
		proposals: [],
		dockets: [],
		calendar: { v: 1, items: [] },
		goalsByOrg: {},
		routine: ROUTINE,
		summary: null,
		plan: null,
		duty: null,
		startup: null,
		budget: () => null,
		...extra,
	};
}

function docket(kind, extra = {}) {
	return { id: `k-261215-${kind.slice(0, 6).padEnd(6, "x")}`, kind, org: "office", personaId: "chief", subject: { type: "owner", id: kind },
		workId: null, proposalId: null, facts: {}, attempt: 0, launchedAt: null, state: "queued", sessionId: null, createdAt: NOW - H, result: null, ...extra };
}

function weekInputs(nowMs = NOW, routine = ROUTINE, calendar = { items: [] }) {
	const week = weekOf(nowMs, TZ);
	const goals = ownerGoals(REGISTRY, GOALS);
	return { week, goals, busy: busyOf(calendar, week), kept: keptOf(calendar, week, nowMs), inputs: planInputs({ week, goals, busy: busyOf(calendar, week), routine, limits: DEFAULT_POLICY.owner }) };
}

/** A weekplan docket of this week, made five minutes ago: the chief still has time to file. */
const openPlan = (extra = {}) => docket("weekplan", { facts: { week: WEEK_KEY }, createdAt: NOW - 5 * 60000, ...extra });
const ended = (out) => out.commands.filter(({ verb }) => verb === "docket.fail").map(({ args }) => args.docketId);

const material = (lastAt = NOW - H) => ({ summary: { recent: { lastAt } } });
const kinds = (out) => out.dockets.map((d) => d.kind);

function hasKey(value, key) {
	if (Array.isArray(value)) return value.some((entry) => hasKey(entry, key));
	if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k === key || hasKey(v, key));
	return false;
}

function proposal(extra = {}) {
	return { id: "p-261215-aaaaaa", family: "ask", asked: "owner", state: "open", question: "Ship it?", revisions: [{ n: 1, shown: [] }], ...extra };
}

function chiefItem(id, start, end, extra = {}) {
	return { id, org: "product", start: new Date(start).toISOString(), end: new Date(end).toISOString(), title: "Draft the spec", source: "chief", goalId: "w1", week: WEEK_KEY, ...extra };
}

function briefing(extra = {}) {
	return briefingOf({ nowMs: NOW, tz: TZ, day: { key: DAY_KEY, start: local(12, 15, 9), due: local(12, 15, 9) }, proposals: [], items: [], events: [],
		policy: DEFAULT_POLICY, placements: [], unplaced: [], startup: null, ...extra });
}

// ownerView

test("PROFILE_LIMITS carries the six profile limits", () => {
	assert.deepEqual(PROFILE_LIMITS, { items: 20, text: 160, evidence: 200, evidencePerItem: 10, perList: 60, forgotten: 50 });
});

test("ownerView has the routine lines and no table key at any depth; sources keep four fields", () => {
	const summary = { recent: { lastAt: NOW }, sources: [
		{ id: "here", kind: "sessions", state: "ok", reason: null, url: "http://127.0.0.1:1", table: [[1]] },
		{ id: "office", kind: "screen-remote" },
	] };
	const profile = { v: 1, preferences: [{ text: "short lines", evidence: ["m1"], extra: 1 }], corrections: [], forgotten: [{ list: "preferences", text: "x", at: 1 }], updatedAt: 5 };
	const view = ownerView({ routine: ROUTINE, summary, profile, plan: null, calendar: { items: [] }, goals: [], nowMs: NOW, policy: DEFAULT_POLICY });
	assert.equal(view.routine.known, true);
	assert.equal(view.routine.at, ROUTINE.to);
	assert.ok(view.routine.lines.some((line) => line.includes("09-22")));
	assert.deepEqual(view.routine.channels.map((c) => [c.id, c.total, c.activeDays]), [["here", ROUTINE.channels.here.total, 10]]);
	assert.equal(hasKey(view, "table"), false);
	assert.deepEqual(view.sources, [
		{ id: "here", kind: "sessions", state: "ok", reason: null },
		{ id: "office", kind: "screen-remote", state: "ok", reason: null },
	]);
	assert.deepEqual(view.profile, { preferences: [{ text: "short lines", evidence: ["m1"] }], corrections: [], updatedAt: 5 });
	assert.equal(view.now, "active");
	assert.deepEqual(view.day, { key: DAY_KEY, start: local(12, 15, 9), due: local(12, 15, 9) });
	const bare = ownerView({ routine: null, summary: null, profile: null, plan: null, calendar: null, goals: [], nowMs: NOW, policy: DEFAULT_POLICY });
	assert.equal(bare.now, "unknown");
	assert.deepEqual(bare.sources, []);
	assert.deepEqual(bare.routine.channels, []);
});

test("ownerView.now is quiet in the quiet run and other at an hour not active here", () => {
	const view = (routine, nowMs) => ownerView({ routine, summary: null, profile: null, plan: null, calendar: null, goals: [], nowMs, policy: DEFAULT_POLICY }).now;
	assert.equal(view(ROUTINE, local(12, 15, 3)), "quiet");
	assert.equal(view(SPLIT, local(12, 15, 10)), "other");
});

test("ownerView.week placements are this week's chief calendar items and unplaced the remainder", () => {
	const goals = ownerGoals(REGISTRY, GOALS);
	const calendar = { items: [
		chiefItem("own-b", local(12, 16, 10), local(12, 16, 10, 30)),
		{ id: "c-1", org: "product", start: new Date(local(12, 16, 9)).toISOString(), end: new Date(local(12, 16, 10)).toISOString(), title: "Meeting", source: "owner" },
		chiefItem("own-old", local(12, 9, 10), local(12, 9, 11), { week: "2026-12-07" }),
	] };
	const plan = { v: 1, week: WEEK_KEY, inputs: "x", filedAt: NOW - H, by: "chief", docketId: null };
	const { week } = ownerView({ routine: ROUTINE, summary: null, profile: null, plan, calendar, goals, nowMs: NOW, policy: DEFAULT_POLICY });
	assert.equal(week.key, WEEK_KEY);
	assert.equal(week.filedAt, NOW - H);
	assert.equal(week.by, "chief");
	assert.deepEqual(week.placements.map((p) => p.id), ["own-b"]);
	assert.deepEqual(Object.keys(week.placements[0]).sort(), ["end", "goalId", "id", "org", "start", "title"]);
	assert.deepEqual(week.unplaced, [{ org: "product", goalId: "w1", title: "Draft the spec", minutes: 30, reason: "no_time" }]);
	const other = ownerView({ routine: ROUTINE, summary: null, profile: null, plan: { ...plan, week: "2026-12-07" }, calendar, goals, nowMs: NOW, policy: DEFAULT_POLICY });
	assert.equal(other.week.filedAt, null);
	assert.equal(other.week.by, null);
});

// briefingOf

test("briefingOf: one waiting decision gives the decision line; nothing to say gives null", () => {
	assert.equal(briefing(), null);
	const out = briefing({ proposals: [
		proposal({ id: "p-2", question: "Second", revisions: [{ n: 1, shown: [{ at: NOW - 3 * H }] }] }),
		proposal({ id: "p-1", question: "First", state: "parked", revisions: [{ n: 1, shown: [{ at: NOW - H }] }] }),
		proposal({ id: "p-3", asked: "chief" }),
		proposal({ id: "p-4", state: "accepted" }),
	] });
	assert.equal(out.title.length > 0, true);
	const lines = out.body.split("\n");
	assert.equal(lines.length, 1);
	assert.match(lines[0], /\b2\D/);
	assert.ok(lines[0].includes("Second"));
	assert.ok(!lines[0].includes("First"));
	const never = briefing({ proposals: [proposal({ id: "p-9", question: "Later" }), proposal({ id: "p-8", question: "Sooner" })] });
	assert.ok(never.body.includes("Sooner"));
});

test("briefingOf lists today's owner time that has not ended", () => {
	const out = briefing({ placements: [
		{ title: "Ended", start: local(12, 15, 10), end: local(12, 15, 11) },
		{ title: "Later today", start: local(12, 15, 16), end: local(12, 15, 16, 30) },
		{ title: "Tomorrow", start: local(12, 16, 10), end: local(12, 16, 11) },
	] });
	assert.ok(out.body.includes("Later today"));
	assert.ok(out.body.includes("16:00-16:30"));
	assert.ok(!out.body.includes("Ended"));
	assert.ok(!out.body.includes("Tomorrow"));
});

test("briefingOf names every unplaced goal title", () => {
	const unplaced = ["Alpha", "Beta", "Gamma"].map((title, i) => ({ org: "product", goalId: `w${i}`, title, minutes: 30 * (i + 1), reason: "no_time" }));
	const out = briefing({ unplaced });
	for (const { title, minutes } of unplaced) assert.ok(out.body.includes(`${title} ${minutes}분`));
	// Fourteen goals with titles of 28 characters: every one in full with its minutes, none summed up as "외 N건".
	const many = Array.from({ length: 14 }, (_, i) => ({ org: "product", goalId: `g${i}`, title: `Goal-${String(i).padStart(2, "0")} longer than 24 chars`, minutes: 30 + i, reason: "no_time" }));
	const body = briefing({ unplaced: many }).body;
	for (const { title, minutes } of many) assert.ok(body.includes(`${title} ${minutes}분`), title);
	assert.doesNotMatch(body, /외 \d+건/);
});

test("briefingOf shortens titles evenly instead of leaving a goal out when the notice would be too long", () => {
	const many = Array.from({ length: 20 }, (_, i) => ({ org: "product", goalId: `g${i}`, title: `${String(i).padStart(2, "0")}-${"가".repeat(70)}`, minutes: 30, reason: "no_time" }));
	const waiting = briefing({ unplaced: many, proposals: [{ id: "p1", asked: "owner", state: "open", question: "조직안을 승인할까요?", revisions: [] }] });
	for (const body of [briefing({ unplaced: many }).body, waiting.body]) {
		assert.ok(body.length <= 500, String(body.length));
		for (const { title } of many) assert.ok(body.includes(`${title.slice(0, 4)}`), title);
		assert.equal(body.match(/ 30분/g).length, 20);
		assert.doesNotMatch(body, /외 \d+건/);
	}
});

const longToday = () => [16, 17, 18].map((hour, i) => ({ title: `${i}${"가".repeat(80)}`, start: local(12, 15, hour), end: local(12, 15, hour, 30) }));
const manyUnplaced = (count, title) => Array.from({ length: count }, (_, i) => ({ org: "product", goalId: `w${i}`, title: title(String(i).padStart(2, "0")), minutes: 30, reason: "no_time" }));

test("briefingOf keeps every unplaced goal in full next to today's own time with long titles", () => {
	const unplaced = manyUnplaced(27, (n) => `w${n}`);
	const body = briefing({ placements: longToday(), unplaced }).body;
	assert.ok(body.length <= 500, String(body.length));
	for (const { title, minutes } of unplaced) assert.ok(body.includes(`${title} ${minutes}분`), title);
	assert.match(body, /^오늘 내 시간: 16:00-16:30 /mu);
	assert.doesNotMatch(body, /외 \d+건/);
});

test("briefingOf shrinks the other lines to their counts before it would leave an unplaced goal out", () => {
	const unplaced = manyUnplaced(40, (n) => `${n}-goal`);
	const body = briefing({ placements: longToday(), unplaced, proposals: [proposal({ question: "나".repeat(60) })] }).body;
	assert.ok(body.length <= 500, String(body.length));
	for (const { title } of unplaced) assert.ok(body.includes(title.slice(0, 3)), title);
	assert.equal(body.match(/ 30분/g).length, 40);
	assert.match(body, /^결정 대기 1건$/mu);
	assert.match(body, /^오늘 내 시간 3건$/mu);
	assert.doesNotMatch(body, /외 \d+건/);
});

test("briefingOf gives the count, the minutes and how many are left when the unplaced goals cannot all be named", () => {
	const unplaced = manyUnplaced(80, (n) => `${n}-${"가".repeat(20)}`);
	const body = briefing({ unplaced, proposals: [proposal()] }).body;
	assert.ok(body.length <= 500, String(body.length));
	const line = body.split("\n").find((text) => text.startsWith("못 놓은 내 시간"));
	assert.ok(line.startsWith("못 놓은 내 시간 80건 2400분: 00-"), line.slice(0, 40));
	const named = line.match(/ 30분/g).length;
	assert.ok(named > 0 && named < 80, String(named));
	assert.ok(line.endsWith(` 외 ${80 - named}건`), line.slice(-20));
	for (let i = 0; i < named; i += 1) assert.ok(line.includes(`${String(i).padStart(2, "0")}-`));
});

test("briefingOf names every unplaced goal when short titles leave room for the long ones", () => {
	// 44 one-letter titles and 20 of 80 letters: a cut of three letters names all 64 within 500 characters.
	const unplaced = manyUnplaced(64, (n) => (Number(n) < 44 ? String.fromCharCode(0xac00 + Number(n)) : `${n}${"나".repeat(78)}`));
	const body = briefing({ unplaced }).body;
	assert.ok(body.length <= 500, String(body.length));
	assert.doesNotMatch(body, /외 \d+건/);
	const entries = body.slice("못 놓은 내 시간: ".length).split(", ");
	assert.equal(entries.length, 64);
	for (const [i, entry] of entries.entries()) assert.ok(entry.startsWith(unplaced[i].title.slice(0, 2)) && entry.endsWith(" 30분"), entry);
});

test("briefingOf over 3000 seeded inputs: the body fits and every unplaced goal is named or counted", () => {
	let state = 20261215;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	const upTo = (n) => Math.floor(next() * n);
	const word = (length) => Array.from({ length }, () => String.fromCharCode(0xac00 + upTo(2000))).join("");
	const head = "못 놓은 내 시간: ";
	const modes = new Set();
	for (let run = 0; run < 3000; run += 1) {
		const count = upTo(4) === 0 ? upTo(130) : upTo(30);
		const unplaced = Array.from({ length: count }, (_, i) => ({ org: "p", goalId: `g${i}`, title: word(1 + upTo(upTo(3) === 0 ? 100 : 20)), minutes: [5, 30, 90, 600, 10080][upTo(5)], reason: "no_time" }));
		const placements = Array.from({ length: upTo(6) }, (_, i) => ({ title: word(1 + upTo(200)), start: NOW + (i + 1) * 3600000, end: NOW + (i + 1) * 3600000 + 1800000 }));
		const proposals = Array.from({ length: upTo(3) }, (_, i) => proposal({ id: `p${i}`, question: word(1 + upTo(120)) }));
		const items = Array.from({ length: upTo(3) }, (_, i) => ({ id: `w${i}`, title: word(1 + upTo(200)), state: "hold", due: null, updatedAt: NOW }));
		const startup = upTo(2) ? { stage: ["survey", "consult", "plan"][upTo(3)], held: upTo(2) ? "rejected" : null } : null;
		const out = briefing({ unplaced, placements, proposals, items, startup });
		if (out === null) {
			assert.equal(count, 0, `run ${run}`);
			continue;
		}
		assert.ok(out.body.length <= 500, `run ${run}: ${out.body.length}`);
		const line = out.body.split("\n").find((text) => text.startsWith("못 놓은 내 시간"));
		if (count === 0) {
			assert.equal(line, undefined, `run ${run}`);
			continue;
		}
		// The room the other lines leave, as they stand in this body and as they would stand in full.
		const others = out.body.split("\n").filter((text) => text !== line);
		const room = 500 - others.reduce((sum, text) => sum + text.length + 1, 0);
		const fullOthers = briefing({ placements, proposals, items, startup })?.body ?? null;
		const fullRoom = fullOthers === null ? 500 : 500 - fullOthers.length - 1;
		const counted = fullOthers !== null && others.join("\n") !== fullOthers;
		const size = (cut) => head.length + unplaced.reduce((sum, { title, minutes }) => sum + Math.min(title.length, cut) + ` ${minutes}분`.length, 0) + 2 * (count - 1);
		if (line.startsWith(head)) {
			const entries = line.slice(head.length).split(", ");
			assert.equal(entries.length, count, `run ${run}`);
			for (const [i, entry] of entries.entries()) assert.ok(entry.endsWith(` ${unplaced[i].minutes}분`) && entry[0] === unplaced[i].title[0], `run ${run} entry ${i}`);
			const cuts = entries.map((entry, i) => entry.slice(0, -` ${unplaced[i].minutes}분`.length)).filter((shown, i) => shown !== unplaced[i].title).map((shown) => shown.length);
			modes.add(cuts.length === 0 ? "full" : "cut");
			// Titles are cut no further than needed: one letter more would not fit.
			if (cuts.length > 0) assert.ok(new Set(cuts).size === 1 && size(cuts[0] + 1) > room, `run ${run}: cut ${cuts[0]} is not the largest that fits`);
			// The other lines give way only when six-letter titles do not fit beside their full forms.
			if (counted) {
				assert.ok(size(6) > fullRoom, `run ${run}: the other lines were shrunk without need`);
				modes.add("counts");
			}
		} else {
			const found = /^못 놓은 내 시간 (\d+)건 (\d+)분: (.+?) 외 (\d+)건$/u.exec(line);
			assert.ok(found, `run ${run}: ${line.slice(0, 60)}`);
			const total = unplaced.reduce((sum, { minutes }) => sum + minutes, 0);
			assert.deepEqual([Number(found[1]), Number(found[2]), found[3].split(", ").length + Number(found[4])], [count, total, count], `run ${run}`);
			// Goals are summed up only when two-letter titles would not all fit beside the other lines' counts.
			assert.ok(size(2) > room, `run ${run}: ${count} goals were summed up although all fit`);
			// The named goals are the first ones, with titles of up to six letters, and the next one would not fit.
			const six = ({ title, minutes }) => `${title.length > 6 ? `${title.slice(0, 5)}…` : title} ${minutes}분`;
			const named = found[3].split(", ");
			assert.deepEqual(named, unplaced.slice(0, named.length).map(six), `run ${run}`);
			const left = count - named.length;
			const longer = line.length - ` 외 ${left}건`.length + `, ${six(unplaced[named.length])}`.length + (left > 1 ? ` 외 ${left - 1}건`.length : 0);
			assert.ok(left > 0 && longer > room, `run ${run}: one more goal would have fit`);
			modes.add("sum");
		}
	}
	assert.deepEqual([...modes].sort(), ["counts", "cut", "full", "sum"]);
});

test("briefingOf counts held, overdue and stale items as stalled", () => {
	const item = (id, state, extra = {}) => ({ id, org: "product", title: id, state, due: null, updatedAt: NOW - H, ...extra });
	const items = [
		item("held", "hold"),
		item("overdue", "routed", { due: new Date(NOW - H).toISOString() }),
		item("stale", "active"),
		item("fresh", "assigned"),
		item("finished", "done", { due: NOW - DAY }),
		item("dropped", "cancelled", { due: NOW - DAY }),
	];
	const events = [
		{ seq: 1, at: NOW - 30 * H, workId: "stale", type: "acked", data: {} },
		{ seq: 2, at: NOW - 2 * H, workId: "fresh", type: "assigned", data: {} },
	];
	const out = briefing({ items, events });
	const line = out.body.split("\n").find((l) => l.includes("held"));
	assert.match(line, /\b3건/);
});

test("briefingOf adds the start-up line only while the flow is not done, and never as the only line", () => {
	const view = (stage, held = null) => ({ stage, held, epoch: 1, since: NOW - DAY, round: 1, consultantId: null, proposalId: null });
	const lines = (startup) => briefing({ proposals: [proposal()], startup }).body.split("\n");
	const plain = lines(null);
	for (const [stage, held, label] of [["survey", null, "조사"], ["consult", "stalled", "컨설팅"], ["plan", null, "조직안"]]) {
		const withStage = lines(view(stage, held));
		assert.deepEqual(withStage.slice(0, -1), plain);
		assert.ok(withStage.at(-1).includes(label), withStage.at(-1));
	}
	assert.deepEqual(lines(view("done")), plain);
	// Every stage change has its own notice: the stage alone is nothing to brief the owner about.
	for (const stage of ["survey", "consult", "plan", "done"]) assert.equal(briefing({ startup: view(stage) }), null);
});

test("briefingOf keeps the body within 500 characters without cutting a line short or leaving a goal out", () => {
	const many = Array.from({ length: 12 }, (_, i) => ({ org: "p", goalId: `g${i}`, title: "x".repeat(40), minutes: 30, reason: "no_time" }));
	const items = [{ id: "a", title: "y".repeat(80), state: "hold", due: null, updatedAt: NOW }];
	const placements = [{ title: "w".repeat(200), start: local(12, 15, 16), end: local(12, 15, 17) }];
	const body = briefing({ unplaced: many, items, placements, proposals: [proposal({ question: "z".repeat(80) })] }).body;
	assert.ok(body.length <= 500, String(body.length));
	const lines = body.split("\n");
	assert.deepEqual(lines.map((line) => line.split(/[: ]/u)[0]), ["결정", "오늘", "못", "멈춘"]);
	assert.deepEqual([lines[0], lines[1], lines[3]], [`결정 대기 1건: ${"z".repeat(40)}`, `오늘 내 시간: 16:00-17:00 ${"w".repeat(40)}`, `멈춘 일 1건: ${"y".repeat(40)}`]);
	assert.equal(lines[2].match(/x+… 30분/gu).length, 12);
	// With no unplaced goal the three bounded lines are all of the body.
	assert.equal(briefing({ items, placements, proposals: [proposal({ question: "z".repeat(80) })] }).body, [lines[0], lines[1], lines[3]].join("\n"));
});

// Profile docket

test("new material and an unmarked owner day: one profile docket for the chief", () => {
	const out = planOwner(input(material()));
	assert.deepEqual(kinds(out), ["profile"]);
	const [d] = out.dockets;
	assert.equal(d.personaId, "chief");
	assert.equal(d.org, "office");
	assert.deepEqual(d.subject, { type: "owner", id: "profile" });
	assert.deepEqual(d.facts, { day: DAY_KEY, materialAt: NOW - H });
	assert.equal(d.state, "queued");
	assert.equal(d.createdAt, NOW);
	assert.match(d.id, /^k-261215-/);
	assert.deepEqual(out.duty.profile, { day: DAY_KEY, materialAt: NOW - H, docketId: d.id });
	assert.equal(out.duty.v, 1);
});

test("the same owner day again: no profile docket", () => {
	const duty = { v: 1, profile: { day: DAY_KEY, materialAt: NOW - 3 * H, docketId: "k-261215-aaaaaa" } };
	const out = planOwner(input({ ...material(NOW - H), duty }));
	assert.deepEqual(kinds(out), []);
	assert.deepEqual(out.duty.profile, duty.profile);
});

test("no newer owner message than the last docket saw: no profile docket", () => {
	const duty = { v: 1, profile: { day: "2026-12-14", materialAt: NOW - H, docketId: "k-261214-aaaaaa" } };
	assert.deepEqual(kinds(planOwner(input({ ...material(NOW - H), duty }))), []);
	assert.deepEqual(kinds(planOwner(input({ summary: null }))), []);
});

test("an open survey or profile docket of the chief: no profile docket", () => {
	assert.deepEqual(kinds(planOwner(input({ ...material(), dockets: [docket("survey", { subject: { type: "startup", id: "survey" } })] }))), []);
	assert.deepEqual(kinds(planOwner(input({ ...material(), dockets: [docket("profile", { state: "launched" })] }))), []);
	assert.deepEqual(kinds(planOwner(input({ ...material(), dockets: [docket("survey", { state: "done" })] }))), ["profile"]);
});

test("the next owner day with a newer message: one profile docket", () => {
	const first = planOwner(input(material()));
	const next = planOwner(input({ ...material(NOW + 20 * H), nowMs: NOW + DAY, duty: first.duty, dockets: [{ ...first.dockets[0], state: "done" }] }));
	assert.deepEqual(kinds(next), ["profile"]);
	assert.equal(next.duty.profile.day, "2026-12-16");
	assert.notEqual(next.dockets[0].id, first.dockets[0].id);
});

// Week plan

test("a stale plan, a known routine, budget free: one weekplan docket", () => {
	const out = planOwner(input({ goalsByOrg: GOALS }));
	const { inputs } = weekInputs();
	assert.deepEqual(kinds(out), ["weekplan"]);
	const [d] = out.dockets;
	assert.deepEqual(d.subject, { type: "owner", id: "weekplan" });
	assert.deepEqual(d.facts, { week: WEEK_KEY, inputs, reason: "week_start" });
	// makeId dates the id by the UTC date of week.start: Monday 00:00 at +09:00 is Sunday 15:00 UTC.
	assert.match(d.id, /^k-261213-/);
	assert.equal(out.file, null);
	assert.deepEqual(out.duty.weekplan, { day: DAY_KEY, inputs, docketId: d.id, failed: null });
	const changed = planOwner(input({ goalsByOrg: GOALS, plan: { v: 1, week: WEEK_KEY, inputs: "0".repeat(32), filedAt: NOW - DAY, by: "chief", docketId: null } }));
	assert.equal(changed.dockets[0].facts.reason, "changed");
	const lastWeek = planOwner(input({ goalsByOrg: GOALS, plan: { v: 1, week: "2026-12-07", inputs, filedAt: NOW - 8 * DAY, by: "chief", docketId: null } }));
	assert.equal(lastWeek.dockets[0].facts.reason, "week_start");
});

test("an open weekplan docket of this week younger than 30 minutes: nothing", () => {
	for (const state of ["queued", "launched"]) {
		for (const createdAt of [NOW - 5 * 60000, NOW - 30 * 60000 + 1]) {
			const out = planOwner(input({ goalsByOrg: GOALS, proposals: [proposal()], dockets: [openPlan({ state, createdAt })] }));
			assert.deepEqual([kinds(out), out.file, out.commands, out.notice], [[], null, [], null]);
		}
	}
});

test("a weekplan docket open for 30 minutes is ended and the system files, whatever its state", () => {
	for (const state of ["queued", "launched"]) {
		const old = openPlan({ state, createdAt: NOW - 30 * 60000 });
		const out = planOwner(input({ goalsByOrg: GOALS, proposals: [proposal()], dockets: [old] }));
		assert.deepEqual([kinds(out), ended(out), out.notice], [[], [old.id], null]);
		assert.ok(out.file.placements.length > 0);
	}
});

test("a weekplan docket of another week is ended and this week's docket is made", () => {
	const last = openPlan({ id: "k-261207-lastwk", facts: { week: "2026-12-07" } });
	const out = planOwner(input({ goalsByOrg: GOALS, dockets: [last] }));
	assert.deepEqual([kinds(out), ended(out), out.file], [["weekplan"], [last.id], null]);
});

test("a weekplan docket still open beside a plan that stands is ended, and the briefing waits for the tick after", () => {
	const { inputs } = weekInputs();
	const stands = { goalsByOrg: GOALS, proposals: [proposal()], plan: { v: 1, week: WEEK_KEY, inputs, filedAt: NOW - H, by: "system", docketId: null } };
	const late = openPlan({ state: "launched" });
	const out = planOwner(input({ ...stands, dockets: [late] }));
	assert.deepEqual([kinds(out), ended(out), out.file, out.notice], [[], [late.id], null, null]);
	const next = planOwner(input({ ...stands, dockets: [{ ...late, state: "failed" }], duty: out.duty }));
	assert.deepEqual([ended(next), next.file], [[], null]);
	assert.equal(next.notice.key, "owner:briefing");
});

test("the docket for these inputs ended without a filing: file holds the planner's placements and no docket is made", () => {
	const first = planOwner(input({ goalsByOrg: GOALS }));
	const ended = { ...first.dockets[0], state: "done" };
	const duty = { v: 1, weekplan: { ...first.duty.weekplan, day: "2026-12-14" } };
	const out = planOwner(input({ goalsByOrg: GOALS, dockets: [ended], duty }));
	const { week, goals, busy, kept, inputs } = weekInputs();
	const expected = proposeWeek({ goals, kept, routine: ROUTINE, busy, week, nowMs: NOW, tz: TZ, limits: DEFAULT_POLICY.owner }).placements;
	assert.deepEqual(kinds(out), []);
	assert.ok(expected.length > 0);
	assert.deepEqual(out.file, { week: WEEK_KEY, inputs, placements: expected });
	assert.deepEqual(out.duty.weekplan, duty.weekplan);
});

test("an unknown routine: file with no placement, no docket", () => {
	const out = planOwner(input({ goalsByOrg: GOALS, routine: UNKNOWN }));
	assert.deepEqual(kinds(out), []);
	assert.deepEqual(out.file, { week: WEEK_KEY, inputs: weekInputs(NOW, UNKNOWN).inputs, placements: [] });
});

test("a second change of the inputs on the same owner day: file, not a docket", () => {
	const duty = { v: 1, weekplan: { day: DAY_KEY, inputs: "1".repeat(32), docketId: "k-261214-aaaaaa", failed: null } };
	const plan = { v: 1, week: WEEK_KEY, inputs: "1".repeat(32), filedAt: NOW - H, by: "chief", docketId: "k-261214-aaaaaa" };
	const out = planOwner(input({ goalsByOrg: GOALS, duty, plan }));
	assert.deepEqual(kinds(out), []);
	assert.equal(out.file.inputs, weekInputs().inputs);
	assert.ok(out.file.placements.length > 0);
});

test("a filing refused for these inputs is not tried again", () => {
	const { inputs } = weekInputs();
	const duty = { v: 1, weekplan: { day: DAY_KEY, inputs, docketId: "k-261214-aaaaaa", failed: inputs } };
	const out = planOwner(input({ goalsByOrg: GOALS, duty }));
	assert.equal(out.file, null);
	assert.deepEqual(kinds(out), []);
});

test("a plan that is not stale: nothing; no goals and no future chief item: nothing", () => {
	const { inputs } = weekInputs();
	const plan = { v: 1, week: WEEK_KEY, inputs, filedAt: NOW - H, by: "chief", docketId: null };
	const fresh = planOwner(input({ goalsByOrg: GOALS, plan }));
	assert.deepEqual([kinds(fresh), fresh.file], [[], null]);
	const none = planOwner(input());
	assert.deepEqual([kinds(none), none.file], [[], null]);
	const past = planOwner(input({ calendar: { items: [chiefItem("own-a", local(12, 15, 10), local(12, 15, 10, 30))] } }));
	assert.deepEqual([kinds(past), past.file], [[], null]);
	const future = planOwner(input({ calendar: { items: [chiefItem("own-a", local(12, 16, 10), local(12, 16, 10, 30))] } }));
	assert.deepEqual(kinds(future), ["weekplan"]);
});

// Budget

test("the chief at budget stop: no docket of either kind, one budget card command, and file for a stale plan", () => {
	let calls = 0;
	const budget = () => {
		calls += 1;
		return REFUSAL;
	};
	const out = planOwner(input({ ...material(), goalsByOrg: GOALS, budget }));
	assert.equal(calls, 1);
	assert.deepEqual(kinds(out), []);
	assert.deepEqual(out.commands, [{ verb: "proposal.open", args: budgetCard(REFUSAL, periodStart(NOW, 540)) }]);
	assert.ok(out.file.placements.length > 0);
	assert.equal(out.duty?.profile, undefined);
	assert.equal(out.duty?.weekplan, undefined);
	// The docket the chief can no longer be asked to finish is ended with the system's filing.
	const open = openPlan({ state: "launched" });
	const waiting = planOwner(input({ goalsByOrg: GOALS, budget, dockets: [open] }));
	assert.ok(waiting.file.placements.length > 0);
	assert.deepEqual(waiting.commands.map(({ verb }) => verb), ["docket.fail", "proposal.open"]);
	assert.deepEqual(ended(waiting), [open.id]);
});

test("the budget card of this period already exists: no command", () => {
	const card = budgetCard(REFUSAL, periodStart(NOW, 540));
	const proposals = [{ ...card, id: "p-261215-bbbbbb", asked: "owner", class: "owner", state: "accepted", answers: [{ choice: "wait" }] }];
	const out = planOwner(input({ ...material(), goalsByOrg: GOALS, budget: () => REFUSAL, proposals }));
	assert.deepEqual(out.commands, []);
	const next = planOwner(input({ ...material(), goalsByOrg: GOALS, budget: () => REFUSAL, proposals, nowMs: NOW + 7 * DAY }));
	assert.equal(next.commands.length, 1);
});

test("budget is not called when no docket is wanted", () => {
	let calls = 0;
	const budget = () => {
		calls += 1;
		return REFUSAL;
	};
	const { inputs } = weekInputs();
	const plan = { v: 1, week: WEEK_KEY, inputs, filedAt: NOW - H, by: "chief", docketId: null };
	const out = planOwner(input({ goalsByOrg: GOALS, plan, budget }));
	planOwner(input({ goalsByOrg: GOALS, routine: UNKNOWN, budget }));
	assert.equal(calls, 0);
	assert.deepEqual(out.commands, []);
	planOwner(input({ ...material(), goalsByOrg: GOALS, budget: () => {
		calls += 1;
		return null;
	} }));
	assert.equal(calls, 1);
});

// Briefing

test("briefing: due, sendable, with content: the notice and a mark to apply", () => {
	const out = planOwner(input({ proposals: [proposal()] }));
	assert.equal(out.notice.key, "owner:briefing");
	assert.equal(out.notice.urgency, "soon");
	assert.equal(out.notice.href, "/org#me");
	assert.ok(out.notice.body.includes("Ship it?"));
	assert.equal(typeof out.notice.title, "string");
	assert.deepEqual(out.briefingMark, { day: DAY_KEY, at: NOW, sent: true });
	assert.equal(out.duty, null);
});

test("briefing: before due, or while a soon notice is blocked: nothing", () => {
	const early = planOwner(input({ routine: SPLIT, proposals: [proposal()], nowMs: local(12, 15, 10) }));
	assert.deepEqual([early.notice, early.briefingMark, early.duty], [null, null, null]);
	const late = planOwner(input({ proposals: [proposal()], nowMs: local(12, 15, 23, 30) }));
	assert.deepEqual([late.notice, late.briefingMark, late.duty], [null, null, null]);
	const due = planOwner(input({ routine: SPLIT, proposals: [proposal()], nowMs: local(12, 15, 13) }));
	assert.equal(due.notice.key, "owner:briefing");
});

test("briefing: the day is marked: nothing", () => {
	for (const sent of [true, false]) {
		const duty = { v: 1, briefing: { day: DAY_KEY, at: NOW - H, sent } };
		const out = planOwner(input({ proposals: [proposal()], duty }));
		assert.deepEqual([out.notice, out.briefingMark, out.duty], [null, null, duty]);
	}
	const yesterday = planOwner(input({ proposals: [proposal()], duty: { v: 1, briefing: { day: "2026-12-14", at: NOW - DAY, sent: true } } }));
	assert.equal(yesterday.notice.key, "owner:briefing");
});

test("briefing: nothing to say: the day is marked sent false and no notice is returned", () => {
	const out = planOwner(input());
	assert.equal(out.notice, null);
	assert.equal(out.briefingMark, null);
	assert.deepEqual(out.duty, { v: 1, briefing: { day: DAY_KEY, at: NOW, sent: false } });
});

test("briefing: the mark was not applied (delivery failed): the notice is offered again", () => {
	const first = planOwner(input({ proposals: [proposal()] }));
	const again = planOwner(input({ proposals: [proposal()], nowMs: NOW + H, duty: first.duty }));
	assert.equal(again.notice.key, "owner:briefing");
	assert.deepEqual(again.briefingMark, { day: DAY_KEY, at: NOW + H, sent: true });
});

test("the briefing names unplaced owner time from the calendar plan", () => {
	const calendar = { items: [chiefItem("own-a", local(12, 15, 10), local(12, 15, 10, 30))] };
	const plan = { v: 1, week: WEEK_KEY, inputs: weekInputs(NOW, ROUTINE, calendar).inputs, filedAt: NOW - H, by: "chief", unplaced: [] };
	const out = planOwner(input({ goalsByOrg: GOALS, calendar, plan }));
	assert.ok(out.notice.body.includes("Draft the spec 30분"));
});

// Identity and purity

test("an owner day earlier than the marked one repeats no docket and no briefing", () => {
	// A rebuilt routine can move the start of the owner's day back past a day that was already served.
	const later = "2026-12-16";
	const duty = { v: 1, profile: { day: later, materialAt: 0, docketId: "k" }, weekplan: { day: later, inputs: "old", docketId: "k", failed: null },
		briefing: { day: later, at: NOW, sent: true } };
	const out = planOwner(input({ ...material(), goalsByOrg: GOALS, proposals: [proposal()], duty }));
	assert.deepEqual([kinds(out), out.notice, out.duty], [[], null, duty]);
});

// The week plan and the briefing in one tick

/** What the kernel holds after it filed `out.file`: the placements in the calendar and the record of these inputs. */
function afterFiling(out, goalsByOrg) {
	const week = weekOf(NOW, TZ);
	const goals = ownerGoals(REGISTRY, goalsByOrg);
	const title = (goalId) => goals.find((goal) => goal.id === goalId).title;
	return {
		calendar: { v: 1, items: out.file.placements.map((p, i) => chiefItem(`c${i}`, p.start, p.end, { org: p.org, goalId: p.goalId, title: title(p.goalId) })) },
		plan: { v: 1, week: week.key, inputs: out.file.inputs, filedAt: NOW, by: "system", unplaced: [] },
	};
}

test("a briefing is not sent in the tick that files the week plan; the next tick's briefing shows the placed time and no unplaced line", () => {
	// Budget stop, an empty calendar and one 30-minute goal that fits today.
	const goalsByOrg = { product: [{ ...GOALS.product[0], ownerMinutes: 30 }] };
	const base = { goalsByOrg, budget: () => REFUSAL, proposals: [proposal()] };
	const first = planOwner(input(base));
	assert.equal(first.file.placements.length, 1);
	assert.deepEqual([first.notice, first.briefingMark, first.duty?.briefing], [null, null, undefined]);
	const second = planOwner(input({ ...base, ...afterFiling(first, goalsByOrg), duty: first.duty }));
	assert.equal(second.file, null);
	assert.equal(second.notice.key, "owner:briefing");
	assert.doesNotMatch(second.notice.body, /못 놓은 내 시간/u);
	if (first.file.placements[0].start < local(12, 16, 9)) assert.match(second.notice.body, /^오늘 내 시간: .*Draft the spec/mu);
});

test("a briefing is not sent while the chief's weekplan docket is being made or is open, and goes once the plan is filed", () => {
	const base = { goalsByOrg: GOALS, proposals: [proposal()] };
	const asked = planOwner(input(base));
	assert.deepEqual(kinds(asked), ["weekplan"]);
	assert.equal(asked.notice, null);
	const open = planOwner(input({ ...base, dockets: asked.dockets, duty: asked.duty }));
	assert.deepEqual([open.dockets.length, open.file, open.notice], [0, null, null]);
	const { inputs } = weekInputs();
	const filed = planOwner(input({ ...base, duty: asked.duty, plan: { v: 1, week: WEEK_KEY, inputs, filedAt: NOW, by: "chief", unplaced: [] } }));
	assert.equal(filed.notice.key, "owner:briefing");
	assert.match(filed.notice.body, /못 놓은 내 시간: Draft the spec 60분/u);
});

test("a week plan that could not be filed for these inputs does not hold the briefing", () => {
	const { inputs } = weekInputs();
	const out = planOwner(input({ goalsByOrg: GOALS, proposals: [proposal()], duty: { v: 1, weekplan: { day: DAY_KEY, inputs, docketId: "k-x", failed: inputs } } }));
	assert.equal(out.file, null);
	assert.equal(out.notice.key, "owner:briefing");
});

test("over 600 seeded states: a briefing goes only with a week plan that is settled for the inputs, and never in a tick that plans", () => {
	let state = 7;
	const upTo = (n) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * n);
	};
	const seen = new Set();
	for (let run = 0; run < 600; run += 1) {
		const goalsByOrg = upTo(4) === 0 ? {} : { product: [{ ...GOALS.product[0], ownerMinutes: [30, 60, 6000][upTo(3)] }] };
		const routine = upTo(5) === 0 ? UNKNOWN : ROUTINE;
		const week = weekOf(NOW, TZ);
		const goals = ownerGoals(REGISTRY, goalsByOrg);
		const calendar = { v: 1, items: upTo(3) === 0 && goals.length ? [chiefItem("c0", local(12, 15, 16), local(12, 15, 16, 30))] : [] };
		const inputs = planInputs({ week, goals, busy: busyOf(calendar, week), routine, limits: DEFAULT_POLICY.owner });
		const plan = [null, { v: 1, week: WEEK_KEY, inputs, filedAt: NOW - H, by: "system", unplaced: [] }, { v: 1, week: WEEK_KEY, inputs: "other", filedAt: NOW - H, by: "system", unplaced: [] }][upTo(3)];
		const weekplanDuty = [undefined, { day: DAY_KEY, inputs, docketId: "k-x", failed: null }, { day: DAY_KEY, inputs, docketId: "k-x", failed: inputs }, { day: "2026-12-14", inputs: "old", docketId: "k-y", failed: "old" }][upTo(4)];
		const dockets = [[], [], [openPlan({ state: "launched" })], [openPlan({ createdAt: NOW - H })], [openPlan({ facts: { week: "2026-12-07" } })]][upTo(5)];
		const writer = dockets.length > 0;
		const out = planOwner(input({
			goalsByOrg, routine, calendar, plan, dockets, proposals: [proposal()],
			duty: weekplanDuty ? { v: 1, weekplan: weekplanDuty } : null,
			budget: () => (upTo(3) === 0 ? REFUSAL : null),
		}));
		const need = goals.length > 0 || calendar.items.some((item) => Date.parse(item.start) >= NOW);
		const settled = !need || plan?.inputs === inputs || weekplanDuty?.failed === inputs;
		const plans = out.file !== null || kinds(out).includes("weekplan");
		if (plans) assert.equal(settled, false, `run ${run}: a settled week was planned again`);
		if (out.notice) {
			assert.ok(settled, `run ${run}: a briefing went while the week plan was not settled`);
			assert.equal(writer, false, `run ${run}: a briefing went while a weekplan docket could still replace the plan`);
			assert.equal(plans, false, `run ${run}`);
		} else if (routine === ROUTINE) assert.ok(!settled || writer, `run ${run}: a due briefing with a waiting decision was held although the week plan is settled and no docket is open`);
		// A docket is left open only while the chief may still file: the plan is not settled, the docket is of this week and young.
		if (writer && ended(out).length === 0) assert.ok(!settled && dockets[0].facts.week === WEEK_KEY && NOW - dockets[0].createdAt < 30 * 60000, `run ${run}: an obsolete docket was left open`);
		if (out.file !== null) assert.equal(ended(out).length, dockets.length, `run ${run}: the system filed beside an open docket`);
		seen.add(`${settled && !writer ? "settled" : "open"}:${out.notice ? "sent" : "held"}`);
	}
	assert.deepEqual([...seen].filter((kind) => kind !== "settled:held").sort(), ["open:held", "settled:sent"]);
});

test("over 300 seeded histories: once the inputs hold, the week settles with no docket open within the wait and two ticks, and a briefing never goes beside an open docket", () => {
	let state = 11;
	const upTo = (n) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * n);
	};
	const WAIT = 30 * 60000;
	const STEP = 5 * 60000;
	const isOpen = (entry) => entry.kind === "weekplan" && ["queued", "launched"].includes(entry.state);
	let briefed = 0;
	for (let run = 0; run < 300; run += 1) {
		const routine = upTo(6) === 0 ? UNKNOWN : ROUTINE;
		let nowMs = NOW;
		let dockets = [];
		let plan = null;
		let calendar = { v: 1, items: [] };
		let duty = null;
		let minutes = [30, 60, 6000][upTo(3)];
		let refuse = upTo(3) === 0;
		let made = 0;
		const world = () => {
			const goalsByOrg = { product: [{ ...GOALS.product[0], ownerMinutes: minutes }] };
			const week = weekOf(nowMs, TZ);
			const goals = ownerGoals(REGISTRY, goalsByOrg);
			const busy = busyOf(calendar, week);
			return { goalsByOrg, week, goals, busy, inputs: planInputs({ week, goals, busy, routine, limits: DEFAULT_POLICY.owner }) };
		};
		// What the kernel stores for a filing: the begun items stay, the future ones are replaced.
		const store = (placements, by, inputs) => {
			calendar = { v: 1, items: [
				...calendar.items.filter((item) => Date.parse(item.start) < nowMs),
				...placements.map((p) => chiefItem(`c${made++}`, p.start, p.end, { org: p.org, goalId: p.goalId })),
			] };
			plan = { v: 1, week: WEEK_KEY, inputs, filedAt: nowMs, by, docketId: null };
		};
		const tick = () => {
			const { goalsByOrg, inputs } = world();
			const settled = plan?.inputs === inputs || duty?.weekplan?.failed === inputs;
			const writers = dockets.filter(isOpen);
			const out = planOwner(input({ nowMs, goalsByOrg, routine, calendar, plan, dockets, duty, proposals: [proposal()], budget: () => (refuse ? REFUSAL : null) }));
			if (out.notice) {
				assert.ok(settled && writers.length === 0 && out.file === null && out.dockets.length === 0, `run ${run}: a briefing went beside an unsettled plan or an open docket`);
				briefed += 1;
			}
			const failed = new Set(ended(out));
			dockets = [...dockets.map((entry) => (failed.has(entry.id) ? { ...entry, state: "failed" } : entry)), ...out.dockets];
			duty = out.notice ? { v: 1, ...out.duty, briefing: out.briefingMark } : out.duty;
			if (out.file) {
				store(out.file.placements, "system", out.file.inputs);
				assert.equal(dockets.filter(isOpen).length, 0, `run ${run}: the system filed and a docket stayed open`);
			}
			if (settled) assert.equal(dockets.filter(isOpen).length, 0, `run ${run}: a docket stayed open beside a plan that stands`);
			return { settled: settled && writers.length === 0, out };
		};
		// A random history: goals change, the budget stops and frees, dockets launch, the chief files, time passes.
		for (let step = upTo(9); step > 0; step -= 1) {
			if (upTo(4) === 0) minutes = [30, 60, 90, 6000][upTo(4)];
			if (upTo(5) === 0) refuse = !refuse;
			if (upTo(2) === 0) dockets = dockets.map((entry) => (entry.state === "queued" ? { ...entry, state: "launched", sessionId: `s-${entry.id}` } : entry));
			const launched = dockets.find((entry) => isOpen(entry) && entry.state === "launched");
			if (launched && upTo(5) === 0) {
				const { week, goals, busy, inputs } = world();
				store(proposeWeek({ goals, kept: keptOf(calendar, week, nowMs), routine, busy, week, nowMs, tz: TZ, limits: DEFAULT_POLICY.owner }).placements, "chief", inputs);
				dockets = dockets.map((entry) => (entry.id === launched.id ? { ...entry, state: "done" } : entry));
			}
			nowMs += STEP * (1 + upTo(3));
			tick();
		}
		// From here nothing changes and no docket ever moves: within the wait and two ticks the week stands with no docket open.
		const served = duty?.briefing?.day >= DAY_KEY;
		let ticks = 0;
		for (;;) {
			nowMs += STEP;
			ticks += 1;
			const { settled, out } = tick();
			if (settled) {
				if (!served && routine === ROUTINE) assert.equal(out.notice?.key, "owner:briefing", `run ${run}: the week stands and no briefing went`);
				break;
			}
			assert.ok(ticks < WAIT / STEP + 2, `run ${run}: after ${ticks} ticks the week plan is still open`);
		}
	}
	assert.ok(briefed > 100, String(briefed));
});

test("the docket id is equal for an equal day, and for an equal week and inputs", () => {
	const a = planOwner(input(material()));
	const b = planOwner(input({ ...material(NOW + H), nowMs: NOW + 2 * H }));
	assert.equal(a.dockets[0].id, b.dockets[0].id);
	const c = planOwner(input({ goalsByOrg: GOALS }));
	const d = planOwner(input({ goalsByOrg: GOALS, nowMs: NOW + H }));
	assert.equal(c.dockets[0].id, d.dockets[0].id);
	const other = { product: [{ ...GOALS.product[0], ownerMinutes: 90 }] };
	assert.notEqual(planOwner(input({ goalsByOrg: other })).dockets[0].id, c.dockets[0].id);
});

test("equal inputs give deep-equal outputs and the inputs are unchanged", () => {
	const make = () => input({ ...material(), goalsByOrg: GOALS, proposals: [proposal()], duty: { v: 1, routineAt: ROUTINE.to },
		calendar: { v: 1, items: [chiefItem("own-a", local(12, 15, 10), local(12, 15, 10, 30))] }, budget: () => REFUSAL });
	const given = make();
	const { budget, ...plain } = given;
	const before = structuredClone(plain);
	const one = planOwner(given);
	const two = planOwner(make());
	assert.deepEqual(one, two);
	const { budget: _, ...after } = given;
	assert.deepEqual(after, before);
	assert.equal(typeof budget, "function");
	assert.equal(one.duty.routineAt, ROUTINE.to);
});
