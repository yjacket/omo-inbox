import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { routineSummary } from "../src/org/owner.mjs";
import { localIso, ownerGoals, proposeWeek, weekOf } from "../src/org/ownerweek.mjs";
import { ownerView, PROFILE_LIMITS } from "../src/org/proactive.mjs";
import { CHIEF, DEV, GOAL, HEAD, MIN, OWNER, PLAN, REPORT, ROUTINE, START, SUMMARY, SYSTEM, chiefOnly, mtimes, setup } from "./helpers/org-world.mjs";

const DAY = 1440 * MIN;
const WEEK = weekOf(START, ROUTINE.tz);
const pref = { text: "목록 우선", evidence: ["request-1"] };
const fix = { text: "단위 표시", evidence: ["request-2"] };
const learn = { preferences: [pref], corrections: [fix] };
const profile = { v: 1, ...learn, forgotten: [], updatedAt: START };
const charter = (w) => fs.readFileSync(path.join(w.home, "office/chief/AGENTS.md"), "utf8");
const byKind = (w, kind) => w.dockets().filter((d) => d.kind === kind);
const facts = async (w, kind) => (await w.kernel.query.docket(byKind(w, kind)[0].id)).facts;
const goal = (w, patch) => w.ok(OWNER, "goal.set", { org: "vlay", goal: { ...GOAL, ownerMinutes: 60, ...patch } });
const waiting = (w) => w.ok(HEAD, "goal.set", { org: "vlay", goal: GOAL });
const slot = (from = 0, to = from + 30) => ({ org: "vlay", goalId: GOAL.id, start: START + from * MIN, end: START + to * MIN });
/** The chief as the session its launched weekplan docket runs in. */
const planner = (w) => ({ ...CHIEF, sessionId: byKind(w, "weekplan").find((d) => d.state === "launched")?.sessionId });
const place = (w, placements, actor = CHIEF) => w.ok(actor === CHIEF ? planner(w) : actor, "week.place", { week: WEEK.key, placements });
const busy = { id: "meeting", org: "vlay", title: "회의", start: START + 60 * MIN, end: START + 90 * MIN };
const briefings = (w) => w.noticesFor("owner:briefing");
const threeTicks = async (w) => {
	for (let i = 0; i < 3; i++) await w.tick();
};
async function start(t, make = setup, options) {
	const w = await make(options);
	t.after(w.cleanup);
	return w;
}
async function planning(t) {
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	await goal(w);
	await w.tick();
	return w;
}

test("owner.learn commits the evidenced profile and chief charter together", async (t) => {
	const w = await start(t);
	const before = w.commits.length;
	assert.deepEqual(await w.ok(CHIEF, "owner.learn", learn), { changed: true, added: 2, skipped: [] });
	assert.deepEqual(w.profile(), profile);
	assert.deepEqual(w.commits.slice(before).map((c) => c.paths.sort()), [["office/chief/AGENTS.md", "office/owner/profile.json"]]);
	for (const item of [pref, fix]) assert.ok(charter(w).includes(item.text));
});

const ownerFile = (w, name) => path.join(w.home, "office", "owner", name);
function plant(w, name, text) {
	fs.mkdirSync(path.dirname(ownerFile(w, name)), { recursive: true });
	fs.writeFileSync(ownerFile(w, name), text);
}

for (const [name, text] of [
	["is not JSON", "{ not json"],
	["holds a list that is no list", JSON.stringify({ v: 1, preferences: "x", corrections: [], updatedAt: 1 })],
	["holds an item without evidence", JSON.stringify({ v: 1, preferences: [{ text: "목록 우선", evidence: [] }], corrections: [], updatedAt: 1 })],
]) {
	test(`a profile file that ${name} counts as absent, is logged once and is never overwritten`, async (t) => {
		const w = await start(t);
		plant(w, "profile.json", text);
		w.writeRoutine(ROUTINE);
		await threeTicks(w);
		const state = await w.kernel.query.state();
		assert.equal(state.paused, false);
		assert.deepEqual([state.owner.profile.preferences, state.owner.profile.corrections], [[], []]);
		assert.equal((await w.exec(CHIEF, "owner.learn", learn)).code, "bad_profile");
		assert.equal((await w.exec(OWNER, "owner.forget", { list: "preferences", text: pref.text })).code, "bad_profile");
		assert.equal(fs.readFileSync(ownerFile(w, "profile.json"), "utf8"), text);
		assert.equal(w.logs.filter((line) => line.includes("office/owner/profile.json")).length, 1);
	});
}

for (const [name, text] of [
	["is not JSON", "{ not json"],
	["lacks its channels", JSON.stringify({ v: 1, tz: "+09:00", to: START, known: true, quiet: null })],
	["holds a short hour list", JSON.stringify({ ...ROUTINE, channels: { here: { ...ROUTINE.channels.here, hours: [true] } } })],
]) {
	test(`a routine file that ${name} counts as an unknown routine and the ticks go on`, async (t) => {
		const w = await start(t);
		await goal(w);
		plant(w, "routine.json", text);
		await threeTicks(w);
		const state = await w.kernel.query.state();
		assert.deepEqual([state.paused, state.owner.routine.known, state.owner.now], [false, false, "unknown"]);
		assert.equal(w.logs.filter((line) => line.includes("office/owner/routine.json")).length, 1);
	});
}

for (const [name, value] of [
	["sources that are no list", { v: 1, at: 1, sources: "x" }],
	["a source that is no object", { v: 1, at: 1, sources: [null] }],
	["a screen row without its applications", { v: 1, at: 1, screens: [{ id: "work" }] }],
]) {
	test(`an observation file with ${name} counts as absent for the state and for docket facts`, async (t) => {
		const w = await start(t, chiefOnly);
		plant(w, "observe.json", JSON.stringify(value));
		await threeTicks(w);
		const state = await w.kernel.query.state();
		assert.deepEqual([state.paused, state.owner.sources, state.startup.observedAt], [false, [], null]);
		assert.equal((await w.kernel.query.docket(byKind(w, "survey")[0].id)).facts.observedAt, null);
		assert.equal(w.logs.filter((line) => line.includes("office/owner/observe.json")).length, 1);
	});
}

test("the same learn with more references than an item keeps changes nothing the second time", async (t) => {
	const w = await start(t);
	const evidence = Array.from({ length: 12 }, (_, i) => `e${i}`);
	const args = { preferences: [{ text: pref.text, evidence }] };
	assert.equal((await w.ok(CHIEF, "owner.learn", args)).changed, true);
	const commits = w.commits.length;
	assert.deepEqual(await w.ok(CHIEF, "owner.learn", args), { changed: false, added: 0, skipped: [] });
	assert.equal(w.commits.length, commits);
	assert.deepEqual(w.profile().preferences, [{ text: pref.text, evidence: evidence.slice(-10) }]);
});

test("a learned text is stored trimmed with single spaces, and the same words in another spacing or case are one item", async (t) => {
	const w = await start(t);
	await w.ok(CHIEF, "owner.learn", { preferences: [{ text: "  Lists   first ", evidence: ["r1"] }] });
	assert.deepEqual(w.profile().preferences, [{ text: "Lists first", evidence: ["r1"] }]);
	assert.deepEqual(await w.ok(CHIEF, "owner.learn", { preferences: [{ text: "lists first", evidence: ["r2"] }] }), { changed: true, added: 0, skipped: [] });
	assert.deepEqual(w.profile().preferences, [{ text: "Lists first", evidence: ["r1", "r2"] }]);
});

test("a forgotten text does not come back in another spacing or case", async (t) => {
	const w = await start(t);
	await w.ok(CHIEF, "owner.learn", { preferences: [{ text: "No early calls", evidence: ["r1"] }] });
	await w.ok(OWNER, "owner.forget", { list: "preferences", text: "no  early calls " });
	assert.deepEqual(w.profile().preferences, []);
	const again = await w.ok(CHIEF, "owner.learn", { preferences: [{ text: " NO early  calls", evidence: ["r2"] }] });
	assert.deepEqual([again.changed, again.added, again.skipped.length], [false, 0, 1]);
	assert.deepEqual(w.profile().preferences, []);
});

test("owner.learn merges evidence and retains only the newest ten", async (t) => {
	const w = await start(t);
	w.writeProfile(profile);
	const evidence = Array.from({ length: 12 }, (_, i) => `e${i}`);
	const result = await w.ok(CHIEF, "owner.learn", { preferences: [{ text: pref.text, evidence }] });
	assert.deepEqual(result, { changed: true, added: 0, skipped: [] });
	assert.deepEqual(w.profile().preferences, [{ text: pref.text, evidence: evidence.slice(-10) }]);
});

test("owner.learn repeated later leaves profile and charter mtimes and commits unchanged", async (t) => {
	const w = await start(t);
	await w.ok(CHIEF, "owner.learn", learn);
	const before = mtimes(w.home);
	const count = w.commits.length;
	w.clock += DAY;
	assert.deepEqual(await w.ok(CHIEF, "owner.learn", learn), { changed: false, added: 0, skipped: [] });
	const after = mtimes(w.home);
	for (const file of ["office/owner/profile.json", "office/chief/AGENTS.md"]) {
		assert.equal(after[path.join(w.home, file)], before[path.join(w.home, file)]);
	}
	assert.equal(w.commits.length, count);
});

for (const [label, args, code] of [
	["missing evidence", { preferences: [{ text: pref.text }] }, "no_evidence"],
	["blank evidence", { preferences: [{ ...pref, evidence: [" "] }] }, "no_evidence"],
	["long evidence", { corrections: [{ ...fix, evidence: ["x".repeat(201)] }] }, "no_evidence"],
	["URL evidence", { preferences: [{ ...pref, evidence: ["://"] }] }, "no_evidence"],
	["URL text", { corrections: [{ ...fix, text: "://" }] }, "bad_text"],
	["long text", { preferences: [{ ...pref, text: "x".repeat(161) }] }, "bad_text"],
	["unknown field", { ...learn, forgotten: [] }, "bad_profile"],
	["too many items", { preferences: Array(20).fill(pref), corrections: [fix] }, "bad_profile"],
]) {
	test(`owner.learn refuses ${label} without writing a profile`, async (t) => {
		const w = await start(t);
		const before = w.commits.length;
		assert.equal((await w.exec(CHIEF, "owner.learn", args)).code, code);
		assert.equal(w.profile(), null);
		assert.equal(w.commits.length, before);
	});
}

test("owner.learn refuses an overflowing list without losing an old entry", async (t) => {
	const w = await start(t);
	const old = { ...profile, preferences: Array.from({ length: 60 }, (_, i) => ({ ...pref, text: `p${i}` })) };
	w.writeProfile(old);
	assert.equal((await w.exec(CHIEF, "owner.learn", learn)).code, "profile_full");
	assert.deepEqual(w.profile(), old);
});

test("owner.forget commits removal, clears charter and prevents relearning in that list", async (t) => {
	const w = await start(t);
	await w.ok(CHIEF, "owner.learn", learn);
	const count = w.commits.length;
	const args = { list: "preferences", text: pref.text };
	w.clock += MIN;
	assert.deepEqual(await w.ok(OWNER, "owner.forget", args), { removed: true });
	assert.deepEqual(w.profile(), { ...profile, preferences: [], forgotten: [{ ...args, at: w.clock }], updatedAt: w.clock });
	assert.ok(!charter(w).includes(pref.text));
	assert.deepEqual(await w.ok(CHIEF, "owner.learn", learn), { changed: false, added: 0, skipped: [pref.text] });
	assert.equal(w.commits.length, count + 1);
	assert.deepEqual(w.profile().preferences, []);
});

test("owner.forget requires the owner, a supported list and matching text", async (t) => {
	const w = await start(t);
	const args = { list: "corrections", text: pref.text };
	assert.equal((await w.exec(CHIEF, "owner.forget", args)).code, "forbidden");
	assert.equal((await w.exec(OWNER, "owner.forget", args)).code, "not_found");
	assert.equal((await w.exec(OWNER, "owner.forget", { ...args, list: "forgotten" })).code, "bad_profile");
});

test("owner.learn is chief only, including against an active consultant", async (t) => {
	const w = await start(t);
	const { personaId } = await w.ok(OWNER, "consultant.hire", { name: "나래", mission: "설계" });
	for (const actor of [OWNER, HEAD, DEV, SYSTEM, { kind: "consultant", personaId }]) {
		assert.equal((await w.exec(actor, "owner.learn", learn)).code, "forbidden");
	}
});

test("paused owner duties create no files, notices or dockets and refuse chief writes", async (t) => {
	const w = await start(t, setup, { paused: true });
	w.writeRoutine(ROUTINE);
	w.writeSummary(SUMMARY);
	await goal(w);
	const before = mtimes(w.home);
	await threeTicks(w);
	assert.deepEqual(mtimes(w.home), before);
	assert.deepEqual([w.dockets(), w.allNotices, w.duty()], [[], [], null]);
	for (const verb of ["owner.learn", "week.place"]) assert.equal((await w.exec(CHIEF, verb, {})).code, "paused");
});

test("goal.set keeps weekly owner minutes but rejects monthly owner time", async (t) => {
	const w = await start(t);
	await goal(w);
	const [stored] = (await w.kernel.query.state()).orgs[0].goals;
	assert.deepEqual([stored.ownerMinutes, stored.channel], [60, "here"]);
	assert.equal((await w.exec(OWNER, "goal.set", { org: "vlay", goal: { ...GOAL, period: "month", ownerMinutes: 10 } })).code, "bad_goal");
});

test("profile launches same tick and needs a new owner day and newer material across restart", async (t) => {
	const w = await start(t);
	w.writeSummary(SUMMARY);
	await w.tick();
	const [d] = byKind(w, "profile");
	assert.deepEqual([d.personaId, d.state, d.facts.materialAt], ["chief", "launched", SUMMARY.recent.lastAt]);
	assert.equal(w.duty().profile.docketId, d.id);
	await w.ok(CHIEF, "docket.done", { docketId: d.id });
	w.restart();
	w.writeSummary({ ...SUMMARY, recent: { ...SUMMARY.recent, lastAt: START } });
	await threeTicks(w);
	assert.equal(byKind(w, "profile").length, 1);
	w.clock += DAY;
	w.writeSummary(SUMMARY);
	await w.tick();
	assert.equal(byKind(w, "profile").length, 1);
	w.writeSummary({ ...SUMMARY, recent: { ...SUMMARY.recent, lastAt: w.clock } });
	await threeTicks(w);
	assert.equal(byKind(w, "profile").length, 2);
});

test("an open survey prevents a profile docket", async (t) => {
	const w = await start(t, chiefOnly);
	w.writeSummary(SUMMARY);
	await threeTicks(w);
	assert.deepEqual(w.dockets().map((d) => d.kind), ["survey"]);
});

test("refreshCharters and changed routine ticks only commit changed owner lines", async (t) => {
	const w = await start(t);
	w.writeProfile(profile);
	w.writeRoutine(ROUTINE);
	const before = w.commits.length;
	await w.kernel.refreshCharters();
	for (const line of [...routineSummary(ROUTINE), pref.text, fix.text]) assert.ok(charter(w).includes(line));
	await w.kernel.refreshCharters();
	await w.tick();
	w.writeRoutine({ ...ROUTINE, to: START + MIN });
	await w.tick();
	assert.equal(w.commits.length, before + 1);
	const changed = structuredClone(ROUTINE);
	changed.channels.here.hours[10] = false;
	w.writeRoutine(changed);
	await w.tick();
	assert.ok(charter(w).includes(routineSummary(changed)[0]));
	assert.equal(w.commits.length, before + 2);
});

test("a second tick over unchanged owner duties writes no file", async (t) => {
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	w.writeSummary(SUMMARY);
	await w.tick();
	const before = mtimes(w.home);
	await w.tick();
	assert.deepEqual(mtimes(w.home), before);
});

test("weekplan launches once per week and digest and projects the fresh proposal in local time", async (t) => {
	const w = await planning(t);
	w.writeProfile(profile);
	await threeTicks(w);
	const [d] = byKind(w, "weekplan");
	assert.equal(byKind(w, "weekplan").length, 1);
	assert.equal(d.state, "launched");
	assert.equal(d.facts.inputs, w.duty().weekplan.inputs);
	await w.ok(OWNER, "calendar.put", { item: busy });
	w.clock += 30 * MIN;
	const f = await facts(w, "weekplan");
	const { orgs, policy } = await w.kernel.query.state();
	const goals = ownerGoals(w.registry(), { vlay: orgs[0].goals });
	const expected = proposeWeek({ goals, kept: [], routine: ROUTINE, busy: [busy], week: WEEK, nowMs: w.clock, tz: policy.tz, limits: policy.owner });
	const local = ({ start, end, ...rest }) => ({ ...rest, start: localIso(start, policy.tz), end: localIso(end, policy.tz) });
	assert.deepEqual(f.proposal, { ...expected, placements: expected.placements.map(local) });
	assert.deepEqual(f.week, local(WEEK));
	assert.deepEqual(f.busy, [local({ title: busy.title, start: busy.start, end: busy.end })]);
	assert.deepEqual(f.goals, goals.map((g) => ({ ...g, orgName: orgs[0].name })));
	assert.deepEqual([f.reason, f.current, f.limits, f.preferences, f.corrections], ["week_start", [], policy.owner, [pref.text], [fix.text]]);
	assert.deepEqual(f.routine, { known: true, lines: routineSummary(ROUTINE) });
	privateFieldsAbsent(f);
});

test("week.place files the chief proposal, closes its docket and records the current inputs", async (t) => {
	const w = await planning(t);
	const [d] = byKind(w, "weekplan");
	const { proposal } = await facts(w, "weekplan");
	const count = w.commits.length;
	assert.deepEqual(await place(w, proposal.placements), { week: WEEK.key, placements: proposal.placements.length, minutes: 60, unplaced: [] });
	assert.deepEqual(w.plan(), { v: 1, week: WEEK.key, inputs: d.facts.inputs, filedAt: START, by: "chief", docketId: d.id });
	assert.deepEqual(byKind(w, "weekplan"), [{ ...d, state: "done", result: "week.place" }]);
	assert.equal(w.calendar().items.length, proposal.placements.length);
	for (const item of w.calendar().items) assert.deepEqual([item.source, item.goalId, item.week], ["chief", GOAL.id, WEEK.key]);
	assert.equal(w.commits.length, count);
	w.restart();
	w.clock += DAY;
	await w.tick();
	assert.equal(byKind(w, "weekplan").length, 1);
	await goal(w, { ownerMinutes: 90 });
	await threeTicks(w);
	const next = byKind(w, "weekplan").find((entry) => entry.id !== d.id);
	assert.equal(next.facts.reason, "changed");
	assert.notEqual(next.facts.inputs, d.facts.inputs);
	assert.equal(byKind(w, "weekplan").length, 2);
	assert.equal((await facts(w, "weekplan")).current.length, proposal.placements.length);
});

test("week.place accepts a moved slot, then replaces future items but keeps begun ones", async (t) => {
	const w = await planning(t);
	await place(w, [slot(60), slot(120)]);
	const [begun, future] = w.calendar().items;
	assert.equal(Date.parse(begun.start), slot(60).start);
	w.clock += 75 * MIN;
	const result = await place(w, [slot(150)], SYSTEM);
	assert.deepEqual(result.unplaced, []);
	assert.deepEqual(w.calendar().items[0], begun);
	assert.ok(!w.calendar().items.some((item) => item.id === future.id));
	assert.equal(Date.parse(w.calendar().items[1].start), slot(150).start);
});

test("week.place requires a launched weekplan for the chief and excludes head, role and owner", async (t) => {
	const w = await start(t);
	const args = { week: WEEK.key, placements: [] };
	for (const actor of [HEAD, DEV, OWNER]) assert.equal((await w.exec(actor, "week.place", args)).code, "forbidden");
	assert.equal((await w.exec(CHIEF, "week.place", args)).code, "bad_state");
	assert.equal((await w.exec(SYSTEM, "week.place", { ...args, week: "old" })).code, "bad_week");
});

for (const [code, placement, patch] of [
	["bad_placement", slot(1)],
	["bad_week", slot(7 * 1440)],
	["unknown_goal", { ...slot(), goalId: "missing" }],
	["in_past", slot(-30)],
	["past_due", slot(), { due: START }],
	["unknown_routine", slot()],
	["unknown_channel", slot(), { channel: "missing" }],
	["not_active", slot(13 * 60)],
	["quiet_hour", slot()],
	["not_dominant", slot()],
	["overlap", slot(60)],
	["over_day", slot(0, 120)],
	["over_goal", slot(0, 90)],
]) {
	test(`week.place rechecks ${code} without changing business files`, async (t) => {
		const w = await planning(t);
		const routine = structuredClone(ROUTINE);
		if (code === "unknown_routine") routine.known = false;
		if (code === "quiet_hour") routine.quiet[10] = true;
		if (code === "not_dominant") {
			const other = structuredClone(routine.channels.here);
			other.table = other.table.map((row) => row.map((n, h) => h === 10 ? n : 0));
			other.total = 10;
			routine.channels.work = other;
		}
		w.writeRoutine(routine);
		if (patch) await goal(w, patch);
		w.writeCalendar({ v: 1, items: [code === "overlap" ? busy : { ...busy, start: START + DAY, end: START + DAY + MIN }] });
		const bytes = () => fs.readFileSync(path.join(w.home, "calendar.json"));
		const before = bytes();
		const dockets = w.dockets();
		const answer = await w.exec(planner(w), "week.place", { week: WEEK.key, placements: [placement] });
		assert.deepEqual([answer.ok, answer.code, answer.index], [false, code, 0]);
		assert.deepEqual(bytes(), before);
		assert.deepEqual(w.dockets(), dockets);
		assert.equal(w.plan(), null);
	});
}

test("week.place refuses the whole batch at the first broken index and replays that refusal", async (t) => {
	const w = await planning(t);
	const args = { week: WEEK.key, placements: [slot(), slot(), null] };
	const answer = await w.exec(planner(w), "week.place", args, "invalid");
	assert.deepEqual([answer.code, answer.index], ["overlap", 1]);
	w.restart();
	assert.deepEqual(await w.exec(planner(w), "week.place", args, "invalid"), answer);
	assert.equal(fs.existsSync(path.join(w.home, "calendar.json")), false);
	assert.equal(w.plan(), null);
});

test("a weekplan ended without filing gets the system proposal on the next tick", async (t) => {
	const w = await planning(t);
	await w.ok(CHIEF, "docket.done", { docketId: byKind(w, "weekplan")[0].id });
	await w.tick();
	assert.equal(w.plan().by, "system");
	assert.equal(w.plan().docketId, null);
	assert.ok(w.calendar().items.length);
});

test("unknown routine gets an empty system plan and unknown_routine remainder", async (t) => {
	const w = await start(t);
	await goal(w);
	await w.tick();
	assert.equal(byKind(w, "weekplan").length, 0);
	assert.deepEqual(w.calendar().items, []);
	assert.equal(w.plan().by, "system");
	assert.equal((await w.kernel.query.state()).owner.week.unplaced[0].reason, "unknown_routine");
});

test("the system files again when the week's inputs return to an earlier value", async (t) => {
	const w = await start(t);
	await goal(w);
	await w.tick();
	const first = w.plan().inputs;
	await w.ok(OWNER, "calendar.put", { item: busy });
	await w.tick();
	assert.notEqual(w.plan().inputs, first);
	await w.ok(OWNER, "calendar.remove", { id: busy.id });
	w.clock += MIN;
	await w.tick();
	assert.equal(w.plan().inputs, first);
});

test("a start-up in progress alone sends no briefing", async (t) => {
	const w = await start(t, chiefOnly);
	await threeTicks(w);
	assert.equal(byKind(w, "survey").length, 1);
	assert.deepEqual(briefings(w), []);
});

test("after today's docket is used, a conflicting owner slot triggers system replanning", async (t) => {
	const w = await planning(t);
	await place(w, [slot(60, 120)]);
	await w.ok(OWNER, "calendar.put", { item: busy });
	await threeTicks(w);
	assert.equal(w.plan().by, "system");
	assert.equal(byKind(w, "weekplan").length, 1);
	assert.deepEqual(w.kernel.query.calendar().conflicts, []);
	assert.ok(w.calendar().items.some((item) => item.source === "chief"));
});

test("removing a chief item leaves its minutes unplaced without refiling", async (t) => {
	const w = await planning(t);
	await place(w, [slot(60, 120)]);
	await w.ok(OWNER, "calendar.remove", { id: w.calendar().items[0].id });
	await w.tick();
	const { week } = (await w.kernel.query.state()).owner;
	assert.deepEqual(week.placements, []);
	assert.equal(week.unplaced[0].minutes, 60);
});

test("spent budget withholds both chief duties, files as system and asks once per period", async (t) => {
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	w.writeSummary(SUMMARY);
	await goal(w);
	await w.ok(OWNER, "budget.set", { id: "chief", usd: 0 });
	await threeTicks(w);
	assert.deepEqual([...byKind(w, "weekplan"), ...byKind(w, "profile")], []);
	assert.equal(w.plan().by, "system");
	assert.ok(w.calendar().items.length);
	const cards = () => w.kernel.query.proposals({ family: "budget" });
	assert.equal(cards().length, 1);
	assert.equal(cards()[0].options[0].scope.id, "chief");
	w.clock += 7 * DAY;
	await threeTicks(w);
	assert.equal(cards().length, 2);
});

test("waiting decision gives one briefing per owner day across restart", async (t) => {
	const w = await start(t);
	const { proposalId } = await waiting(w);
	await w.tick();
	assert.deepEqual(w.allNotices.map((notice) => notice.key), ["owner:briefing", `proposal:${proposalId}`]);
	assert.equal(briefings(w).length, 1);
	assert.deepEqual(w.duty().briefing, { day: WEEK.key, sent: true, at: START });
	w.restart();
	await w.tick();
	assert.equal(briefings(w).length, 1);
	w.clock += DAY;
	await w.tick();
	assert.equal(briefings(w).length, 2);
});

test("a thrown briefing delivery leaves the other notice delivered and retries only the briefing", async (t) => {
	let attempts = 0;
	const w = await start(t, setup, { notifyBriefing: async () => {
		if (++attempts === 1) throw new Error("offline");
		return true;
	} });
	const { proposalId } = await waiting(w);
	await threeTicks(w);
	assert.deepEqual(w.allNotices.map((notice) => notice.key), ["owner:briefing", `proposal:${proposalId}`, "owner:briefing"]);
	assert.equal(w.duty().briefing.sent, true);
});

test("briefing refused by notify remains unmarked until confirmed", async (t) => {
	const w = await start(t);
	await waiting(w);
	w.notifyRefuses = 1;
	await w.tick();
	assert.equal(briefings(w).length, 1);
	assert.equal(w.duty()?.briefing, undefined);
	await w.tick();
	assert.equal(briefings(w).length, 2);
	assert.equal(w.duty().briefing.sent, true);
});

test("an empty briefing marks the day without sending", async (t) => {
	const w = await start(t);
	await threeTicks(w);
	assert.deepEqual(briefings(w), []);
	assert.deepEqual(w.duty().briefing, { day: WEEK.key, sent: false, at: START });
});

test("more minutes than fit in the week: the briefing waits for the chief's week plan, then names every unplaced goal", async (t) => {
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	const titles = ["초안", "완성"];
	for (const title of titles) await goal(w, { title, id: title, ownerMinutes: 10080 });
	await w.tick();
	// The chief's weekplan docket is open: nothing is reported as unplaced before its plan is filed.
	assert.equal(byKind(w, "weekplan").length, 1);
	assert.deepEqual(briefings(w), []);
	const { proposal } = await facts(w, "weekplan");
	await place(w, proposal.placements);
	await w.tick();
	assert.equal(briefings(w).length, 1);
	const { unplaced } = (await w.kernel.query.state()).owner.week;
	assert.deepEqual(unplaced.map(({ title }) => title).sort(), [...titles].sort());
	for (const { title, minutes } of unplaced) assert.ok(briefings(w)[0].body.includes(`${title} ${minutes}분`), title);
});

test("the tick that files the system's week plan sends no briefing; the next one reports no goal as unplaced", async (t) => {
	// The chief is at its budget stop, the calendar is empty and one 30-minute goal fits the week.
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	await goal(w, { ownerMinutes: 30 });
	await w.ok(OWNER, "budget.set", { id: "chief", usd: 0 });
	await w.tick();
	assert.equal(w.plan().by, "system");
	assert.equal(w.calendar().items.length, 1);
	assert.deepEqual(briefings(w), []);
	assert.equal(w.duty()?.briefing, undefined);
	await w.tick();
	assert.equal(briefings(w).length, 1);
	assert.doesNotMatch(briefings(w)[0].body, /못 놓은 내 시간/u);
	assert.deepEqual((await w.kernel.query.state()).owner.week.unplaced, []);
	assert.equal(w.duty().briefing.sent, true);
});

test("a weekplan docket whose session never files is ended after 30 minutes: the system files, and the next tick sends the briefing", async (t) => {
	const w = await start(t);
	w.writeRoutine(ROUTINE);
	await goal(w);
	await waiting(w);
	await w.tick();
	const [d] = byKind(w, "weekplan");
	assert.equal(d.state, "launched");
	w.clock += 29 * MIN;
	await threeTicks(w);
	assert.deepEqual([byKind(w, "weekplan")[0].state, w.plan(), briefings(w).length], ["launched", null, 0]);
	w.clock += MIN;
	await w.tick();
	assert.deepEqual([byKind(w, "weekplan")[0].state, w.plan().by, briefings(w).length], ["failed", "system", 0]);
	assert.ok(w.calendar().items.length > 0);
	await w.tick();
	assert.equal(briefings(w).length, 1);
	assert.doesNotMatch(briefings(w)[0].body, /못 놓은 내 시간/u);
});

test("at the chief's budget stop its open weekplan docket is ended with the system's filing, and that session can no longer file, also not through a later docket", async (t) => {
	const w = await planning(t);
	const [first] = byKind(w, "weekplan");
	const old = { ...CHIEF, sessionId: first.sessionId };
	const { proposal } = await facts(w, "weekplan");
	await w.ok(OWNER, "budget.set", { id: "chief", usd: 0 });
	await w.tick();
	assert.deepEqual([byKind(w, "weekplan")[0].state, w.plan().by], ["failed", "system"]);
	const stored = JSON.stringify(w.calendar());
	const late = await w.exec(old, "week.place", { week: WEEK.key, placements: proposal.placements });
	assert.deepEqual([late.ok, late.code], [false, "bad_state"]);
	assert.equal(JSON.stringify(w.calendar()), stored);
	// The next owner day a changed goal gets a new docket in a new session: the old session cannot file through it.
	await w.ok(OWNER, "budget.set", { id: "chief", usd: 30 });
	w.clock += DAY;
	await goal(w, { ownerMinutes: 90 });
	await threeTicks(w);
	const next = byKind(w, "weekplan").find((entry) => entry.id !== first.id);
	assert.equal(next.state, "launched");
	assert.notEqual(next.sessionId, first.sessionId);
	const fresh = (await w.kernel.query.docket(next.id)).facts.proposal.placements;
	const through = await w.exec(old, "week.place", { week: WEEK.key, placements: fresh });
	assert.deepEqual([through.ok, through.code], [false, "bad_state"]);
	const unnamed = await w.exec(CHIEF, "week.place", { week: WEEK.key, placements: fresh });
	assert.deepEqual([unnamed.ok, unnamed.code], [false, "bad_state"]);
	await place(w, fresh);
	assert.deepEqual([w.plan().by, w.plan().docketId], ["chief", next.id]);
});

function privateFieldsAbsent(value) {
	assert.doesNotMatch(JSON.stringify(value), /"table"|"argv"|"url"|"window"|"ocr"|excluded-field/);
}
function observed(w) {
	const summary = structuredClone(SUMMARY);
	for (const row of [summary, summary.sources[1], summary.screens[0], summary.screens[0].apps[0]]) {
		for (const field of ["window", "url", "ocr", "argv", "key", "table"]) row[field] = "excluded-field";
	}
	w.writeSummary(summary);
	w.writeRoutine(ROUTINE);
	w.writeProfile({ ...profile, forgotten: [{ list: "preferences", text: "삭제", at: START }] });
}

for (const exists of [false, true]) {
	test(`state.owner is exactly ownerView with owner records present: ${exists}`, async (t) => {
		const w = await start(t);
		if (exists) observed(w);
		const { owner, policy } = await w.kernel.query.state();
		assert.deepEqual(owner, ownerView({
			routine: exists ? ROUTINE : null, summary: exists ? SUMMARY : null, profile: w.profile(),
			plan: null, calendar: w.calendar(), goals: [], nowMs: START, policy,
		}));
		privateFieldsAbsent(owner);
	});
}

const screens = SUMMARY.screens.map(({ id, apps, hours }) => ({ id, apps, hours }));
test("profile facts include recent material, routine and forgotten texts without private fields", async (t) => {
	const w = await start(t);
	observed(w);
	await waiting(w);
	await w.tick();
	const f = await facts(w, "profile");
	const state = await w.kernel.query.state();
	assert.deepEqual(f, {
		day: WEEK.key, observedAt: START, recent: SUMMARY.recent, screens, sources: state.owner.sources,
		routine: { known: true, lines: routineSummary(ROUTINE), quiet: ROUTINE.quiet, channels: state.owner.routine.channels },
		profile: { ...learn, forgotten: ["삭제"] }, limits: PROFILE_LIMITS,
	});
	privateFieldsAbsent([state, f, w.dockets(), w.allNotices]);
});

test("survey projects screens and routine lines separately from the local message table", async (t) => {
	const w = await start(t, chiefOnly);
	observed(w);
	await w.tick();
	const { routine, ...f } = await facts(w, "survey");
	assert.deepEqual(routine, SUMMARY.routine);
	assert.deepEqual(f.owner, { routine: routineSummary(ROUTINE) });
	assert.deepEqual(f.screens, screens);
	privateFieldsAbsent(f);
});

for (const kind of ["consult", "revise"]) {
	test(`orgplan ${kind} includes only routine lines, channel ids and profile texts for owner`, async (t) => {
		const w = await start(t, chiefOnly);
		observed(w);
		await w.tick();
		await w.ok(CHIEF, "survey.report", { report: REPORT });
		const { personaId } = await w.ok(CHIEF, "consultant.hire", { name: "나래", mission: "설계" });
		await w.tick();
		if (kind === "revise") {
			const { proposalId } = await w.ok({ kind: "consultant", personaId }, "plan.propose", { plan: PLAN });
			await w.ok(OWNER, "proposal.answer", { proposalId, via: "screen", choice: "revise", text: "축소" });
			await w.tick();
		}
		const f = await facts(w, kind);
		assert.deepEqual(f.owner, { routine: routineSummary(ROUTINE), channels: ["here"], preferences: [pref.text], corrections: [fix.text] });
		privateFieldsAbsent(f);
	});
}
