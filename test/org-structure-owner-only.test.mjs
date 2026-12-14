import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLive } from "../src/live.mjs";
import { createOrgGit } from "../src/org-git.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
import { runOrg } from "../src/org/cli.mjs";
import { createKernel } from "../src/org/kernel.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { CHIEF, DEV, GOAL, HEAD, OWNER, SYSTEM, activate, order, report, setup } from "./helpers/org-world.mjs";

const expected = {};
const s3prime = {};
const effect = { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true };
const artist = {
	id: "artist", org: "vlay", name: "Typed Artist", role: "design", mission: "Draw exactly this brief.",
	owns: ["sketches", "review, lead"], notOwns: ["publishing"], budget: { usd: 77, period: "week" },
};
const reason = "Typed owner reason";
const operations = {
	hire: { verb: "registry.hirePropose", args: { approve: true, persona: artist } },
	retire: { verb: "registry.retire", args: { personaId: "dev", successor: "qa", reason }, cli: ["retire", "dev", "--successor", "qa", "--reason", reason] },
	merge: { verb: "registry.merge", args: { from: "dev", into: "qa", reason }, cli: ["merge", "--from", "dev", "--into", "qa", "--reason", reason] },
	succession: { verb: "registry.retire", args: { personaId: HEAD.personaId, successor: "qa", reason }, cli: ["retire", HEAD.personaId, "--successor", "qa", "--reason", reason] },
};
const families = Object.keys(operations);
const structural = ({ family }) => families.includes(family);
const opt = (value, args = null) => ({ value, label: value, args });
const workFile = (w, id) => path.join(w.home, "ledger", "work", `${id}.json`);
const charterFile = (w, id) => path.join(w.homeOf(id), "AGENTS.md");
const row = (w, id) => w.registry().personas.find((p) => p.id === id);
const convId = "owner-only";

function bytes(file) {
	if (!fs.existsSync(file)) return null;
	if (!fs.statSync(file).isDirectory()) return fs.readFileSync(file, "base64");
	return Object.fromEntries(fs.readdirSync(file).sort().map((name) => [name, bytes(path.join(file, name))]));
}

function snapshot(w) {
	return {
		files: Object.fromEntries(["registry.json", "AGENTS.md", "vlay", "office", "ledger/work", "dockets", "proposals", "sessions.jsonl"]
			.map((name) => [name, bytes(path.join(w.home, name))])),
		events: w.events(), running: [...w.running].sort(), launches: [...w.launches], closes: [...w.closes], commits: [...w.commits],
	};
}

function refused(result) {
	assert.equal(result?.ok, false, JSON.stringify(result));
	assert.match(result.code, /\S/);
}

async function fixture(t) {
	const w = await setup();
	t.after(w.cleanup);
	const home = path.dirname(w.home);
	let seq = 0;
	let live;
	let http;
	const next = () => `owner-only-${++seq}`;
	function start() {
		live = createLive({
			home, org: w.kernel, now: () => w.clock, policy: () => DEFAULT_POLICY,
			model: { complete: async () => ({ ok: false, code: "offline" }) },
			speakable: (text) => text, inbox: {}, voiceText: () => "", log: () => {},
		});
		http = createOrgHttp({
			kernel: w.kernel, live, home, now: () => w.clock, allow: () => true,
			sendJson: (res, status, body) => Object.assign(res, { status, json: body }),
			readBody: async (req) => req.body,
		});
	}
	start();
	t.after(() => live.close());
	async function call(method, url, body) {
		const res = {};
		const parts = url.split("/");
		if (method === "GET") await http.handleGet(res, parts, new URLSearchParams(), "local");
		else await http.handlePost(res, { body }, parts, "local");
		assert.ok(res.json, `${method} ${url} returned no body`);
		return res;
	}
	const post = (url, body) => call("POST", `/api/${url}`, body).then((res) => res.json);
	const get = (url) => call("GET", `/api/${url}`).then((res) => res.json);
	const cmd = (verb, args, confirm) => post("org/cmd", { commandId: next(), verb, args, confirm });
	const show = (id) => post("live/tool", { id: next(), convId, name: "answer", args: { proposalId: id } });
	const grant = ({ id, revision, cardEpoch }, choice) => post("org/confirm", {
		subject: { type: "proposal", id }, revision, cardEpoch, choice,
	});
	const answer = ({ id, revision }, choice, token) => cmd("proposal.answer", { proposalId: id, revision, choice }, token);
	async function cli(argv) {
		const out = [];
		const err = [];
		const exit = await runOrg(argv, {
			call, out: (s) => out.push(s), err: (s) => err.push(s), env: {}, cwd: home,
			readFile: (file) => fs.promises.readFile(file, "utf8"), uuid: next, sessionOf: (_env, opts) => ({ id: opts.get("session") ?? null }),
		});
		return { exit, out, err };
	}
	return {
		w, home, call, cmd, cli, get, show, grant, answer,
		restart() { live.close(); w.restart(); start(); },
		auditWith(git) {
			live.close();
			w.kernel = createKernel({ home: w.home, now: () => w.clock, launcher: w.launcher, git, log: (line) => w.logs.push(line) });
			start();
		},
	};
}

function structureOffer(family) {
	const id = family === "hire" ? artist.id : family === "succession" ? HEAD.personaId : "dev";
	const accept = family === "hire" ? { personaId: id }
		: family === "retire" ? { personaId: id, successor: "qa" }
		: family === "merge" ? { from: id, into: "qa" } : null;
	return {
		family, org: "vlay", question: `Change ${family}?`, effect,
		subject: { type: "persona", id },
		options: [opt("accept", accept), opt("reject", family === "succession" ? null : { kind: family, id })],
	};
}

// A pre-upgrade registry with pending data but no matching card must not let
// system recreate a card. Seed directly, so this probe also runs after the fix.
function seedOldPending(w, family, workId) {
	const registry = w.registry();
	if (family === "hire") registry.personas.push({
		...row(w, "qa"), ...artist, home: w.homeOf(artist.id), memoryId: "artist-legacy",
		state: "proposed", pending: { workId, by: HEAD.personaId },
	});
	if (family === "retire") registry.personas.find(({ id }) => id === "dev").retirePending = { successor: "qa", reason };
	if (family === "merge") registry.personas.find(({ id }) => id === "dev").pendingMerge = { from: "dev", into: "qa", reason };
	fs.writeFileSync(path.join(w.home, "registry.json"), JSON.stringify(registry));
}

for (const actor of [OWNER, HEAD, DEV, CHIEF, SYSTEM]) {
	test(`proposal.open refuses orgplan from ${actor.kind} without business writes`, async (t) => {
		const { w } = await fixture(t);
		const before = snapshot(w);
		assert.equal((await w.exec(actor, "proposal.open", { family: "orgplan", org: "office", effect })).code, "structure_owner_only");
		assert.deepEqual(snapshot(w), before);
	});
}

for (const family of families) {
	for (const actor of [OWNER, HEAD, DEV, CHIEF, SYSTEM]) {
		test(`S1 proposal.open refuses ${family} from ${actor.kind} without business writes`, expected, async (t) => {
			const { w } = await fixture(t);
			const workId = await order(w);
			await activate(w, workId);
			const linked = family === "retire" || family === "merge" ? {} : { workId };
			if (actor === SYSTEM && family !== "succession") seedOldPending(w, family, workId);
			const before = snapshot(w);
			refused(await w.exec(actor, "proposal.open", { ...structureOffer(family), ...linked }));
			assert.deepEqual(snapshot(w), before);
		});
	}

	for (const actor of [OWNER, HEAD]) {
		test(`S1 legacy ${family} producer refuses ${actor.kind} without staging a card or registry change`, expected, async (t) => {
			const { w } = await fixture(t);
			const workId = await order(w);
			await w.ok(SYSTEM, "work.route", { workId });
			const before = snapshot(w);
			const { verb, args } = operations[family];
			refused(await w.exec(actor, family === "hire" ? verb : `${verb}Propose`,
				family === "hire" ? { persona: artist, workId } : args));
			assert.deepEqual(snapshot(w), before);
		});
	}
}

test("S1 persona CLI cannot create a hire card from a candidate file", expected, async (t) => {
	const f = await fixture(t);
	const workId = await order(f.w);
	await f.w.tick();
	const headSession = f.w.dockets().find((d) => d.workId === workId && d.kind === "route").sessionId;
	assert.ok(headSession);
	const file = path.join(f.home, "candidate.json");
	fs.writeFileSync(file, JSON.stringify(artist));
	const before = snapshot(f.w);
	const result = await f.cli(["hire-propose", "--session", headSession, "--file", file, "--work", workId]);
	assert.notEqual(result.exit, 0);
	assert.match(result.err.join("\n"), /\S/);
	assert.deepEqual(snapshot(f.w), before);
});

test("S1 generated head and route instructions do not prescribe proposing a hire or merge", expected, async (t) => {
	const { w } = await fixture(t);
	const head = fs.readFileSync(charterFile(w, HEAD.personaId), "utf8");
	const route = fs.readFileSync(path.join(w.home, "AGENTS.md"), "utf8").split("\n").find((line) => line.startsWith("- route:"));
	assert.match(head, /리더로서/);
	assert.ok(route, "the instructions still explain the route docket");
	assert.doesNotMatch(`${head}\n${route}`, /(?:채용|합치기|병합).{0,35}제안|propose.{0,35}(?:hir|merg)/i);
});

function seedOldCards(w) {
	fs.mkdirSync(path.join(w.home, "proposals"), { recursive: true });
	return families.map((family, i) => {
		const id = `p-261207-old00${i}`;
		const input = structureOffer(family);
		fs.writeFileSync(path.join(w.home, "proposals", `${id}.json`), JSON.stringify({
			...input, id, v: 1, workId: null, state: "open", class: "owner", asked: "owner",
			revisions: [{ n: 1, form: "full", text: input.question, speakable: input.question, shown: [] }],
			silence: { guess: "unknown", signals: [] }, nextAt: null, answers: [],
		}));
		return id;
	});
}

test("S1 /org proposals do not expose any saved structure card", expected, async (t) => {
	const f = await fixture(t);
	seedOldCards(f.w);
	await f.w.ok(SYSTEM, "proposal.open", { family: "budget", org: "vlay", question: "Keep this budget card", effect, options: [opt("wait")] });
	const { items } = await f.get("org/proposals");
	assert.ok(items.some(({ family }) => family === "budget"));
	assert.deepEqual(items.filter(structural).map(({ family }) => family), []);
});

test("S1 /live cannot show or resume any saved structure card", expected, async (t) => {
	const f = await fixture(t);
	const ids = seedOldCards(f.w);
	const shown = await Promise.all(ids.map((id) => f.show(id)));
	f.restart();
	const { decisions } = await f.get(`live/conversation/${convId}`);
	assert.deepEqual({
		shown: shown.map((result) => result.card?.decision?.id).filter(Boolean),
		resumed: decisions.map(({ decision }) => decision.id).filter((id) => ids.includes(id)),
	}, { shown: [], resumed: [] });
});

async function failedRouting(w) {
	const workId = await order(w, { to: "브이레이", title: "Translate archival inscriptions; no persona owns this" });
	await w.ok(SYSTEM, "work.route", { workId });
	const subject = { type: "work", id: workId };
	const since = w.events().findLast((event) => event.workId === workId).seq;
	const dockets = ["k-261207-r00000", "k-261207-r00001", "k-261207-r00002"];
	for (const id of dockets) await w.ok(SYSTEM, "docket.create", { docket: {
		id, kind: "route", org: "vlay", state: "failed", subject, personaId: HEAD.personaId, workId, facts: { since },
	} });
	return workId;
}

test("S2 no-fit routing remains unassigned and raises an owner ask, not a structure decision", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await failedRouting(w);
	const registry = bytes(path.join(w.home, "registry.json"));
	await w.tick();
	await w.tick();
	assert.deepEqual(bytes(path.join(w.home, "registry.json")), registry);
	assert.equal(w.item(workId).assignee, null);
	assert.equal(w.item(workId).sessionId, null);
	assert.deepEqual(w.proposals().filter(structural), []);
	const { items } = await f.get("org/proposals");
	assert.ok(items.some((p) => p.workId === workId && p.family === "ask" && p.asked === "owner" && p.question.trim()),
		"owner sees an ask about the same unassigned order, not only the stuck Retry/Stop card");
});

test("gate 11: escalating an auto report blocks chief disposition until the owner's displayed tap", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	await w.ok(OWNER, "goal.set", { org: "vlay", goal: GOAL });
	const workId = await order(w);
	await activate(w, workId, { goalId: GOAL.id });
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [{
		id: "continue", question: "Continue?", options: [{ value: "continue", label: "Continue" }],
	}]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [proposal] = w.proposals().filter((p) => p.workId === workId);
	assert.equal(proposal.asked, "chief");
	await w.tick();
	const { sessionId } = w.dockets().find((d) => d.kind === "decide" && d.proposalId === proposal.id);
	assert.ok(sessionId);
	await w.ok(CHIEF, "proposal.escalate", { proposalId: proposal.id });
	const before = snapshot(w);
	const bypass = await f.call("POST", "/api/org/cmd", { commandId: "chief-bypass", sessionId, verb: "work.decide", args: { workId, rework: false } });
	refused(bypass.json);
	refused(await w.exec(SYSTEM, "work.decide", { workId, rework: false }));
	assert.deepEqual(snapshot(w), before);
	const shown = (await f.show(proposal.id)).card.decision;
	assert.equal((await f.answer(shown, "continue")).code, "needs_tap");
	const { token } = await f.grant(shown, "continue");
	assert.ok(token);
	assert.equal((await f.answer(shown, "continue", token)).ok, true);
	assert.equal(w.item(workId).state, "assigned");
});

async function shownReport(f, choice) {
	const { w } = f;
	const workId = await order(w);
	await activate(w, workId);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], [{
		id: "question", question: `Report: ${choice}?`, options: [{ value: choice, label: choice }],
	}]) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const [record] = w.proposals().filter((p) => p.workId === workId);
	const shown = (await f.show(record.id)).card.decision;
	assert.equal(shown.id, record.id);
	return { workId, shown };
}

for (const [choice, state] of [["answer-only", "decide"], ["finish", "done"], ["continue", "assigned"]]) {
	test(`S5 kept report ${choice} still requires a displayed grant and applies once`, expected, async (t) => {
		const f = await fixture(t);
		const { workId, shown } = await shownReport(f, choice);
		assert.equal((await f.answer(shown, choice)).code, "needs_tap");
		const { token } = await f.grant(shown, choice);
		assert.ok(token);
		assert.equal((await f.answer(shown, choice, token)).ok, true);
		assert.equal(f.w.item(workId).state, state);
		assert.equal((await f.answer(shown, choice, token)).code, "needs_tap");
		assert.deepEqual(f.w.item(workId).answers.map((a) => [a.proposalId, a.choice]), [[shown.id, choice]]);
	});
}

test("S5 /live resumes only the shown current kept card after restart; old grants cannot settle", expected, async (t) => {
	const f = await fixture(t);
	const { shown } = await shownReport(f, "continue");
	const { token } = await f.grant(shown, "continue");
	assert.ok(token);
	await f.w.ok(HEAD, "proposal.revise", { proposalId: shown.id, form: "short", text: "Updated stored wording" });
	f.restart();
	const { decisions } = await f.get(`live/conversation/${convId}`);
	assert.deepEqual(decisions.map(({ decision }) => decision.id), [shown.id]);
	const [current] = decisions;
	assert.equal(current.decision.revision, shown.revision + 1);
	assert.notEqual(current.decision.cardEpoch, shown.cardEpoch);
	assert.ok(current.lines.includes("Updated stored wording"));
	assert.equal((await f.answer(shown, "continue", token)).code, "needs_tap");
	refused(await f.grant(shown, "continue"));
	assert.ok((await f.grant(current.decision, "continue")).token);
});

for (const choice of ["again", "stop"]) {
	test(`S5 kept stuck route ${choice} works without opening a structure proposal`, expected, async (t) => {
		const f = await fixture(t);
		const workId = await failedRouting(f.w);
		await f.w.tick();
		const record = f.w.proposals().find((p) => p.family === "stuck" && p.workId === workId);
		const shown = (await f.show(record.id)).card.decision;
		const { token } = await f.grant(shown, choice);
		assert.ok(token);
		assert.equal((await f.answer(shown, choice, token)).ok, true);
		assert.equal(f.w.dockets().filter((d) => d.workId === workId && d.kind === "route" && d.state === "queued").length, choice === "again" ? 1 : 0);
		assert.deepEqual(f.w.proposals().filter(structural), []);
	});
}

test("S5 kept budget raise, goal accept, and calendar drop still apply their displayed values", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const open = async (family, options) => (await w.ok(SYSTEM, "proposal.open", { family, org: "vlay", question: family, effect, options })).proposalId;
	const budget = await open("budget", [opt("raise", { id: "vlay", usd: 124.5 }), opt("wait")]);
	const goal = { id: "g1", title: "Typed goal", period: "week", weight: 3, target: 12 };
	const { proposalId } = await w.ok(HEAD, "goal.set", { org: "vlay", goal });
	const slot = { id: "conflict", org: "vlay", title: "Overlap", start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z" };
	await w.ok(OWNER, "calendar.put", { item: slot });
	const conflict = await open("conflict", [opt("keep"), opt("drop", { id: slot.id })]);
	for (const [id, choice] of [[budget, "raise"], [proposalId, "accept"], [conflict, "drop"]]) {
		const shown = (await f.show(id)).card.decision;
		const { token } = await f.grant(shown, choice);
		assert.ok(token);
		assert.equal((await f.answer(shown, choice, token)).ok, true);
		assert.equal((await f.answer(shown, choice, token)).code, "needs_tap");
	}
	assert.equal(w.registry().orgs[0].budget.usd, 124.5);
	const goals = JSON.parse(fs.readFileSync(path.join(w.home, "vlay", "goals.json"), "utf8"));
	assert.match(JSON.stringify(goals), /"target":12(?:[,}])/);
	assert.ok(!w.kernel.query.calendar({}).items.some(({ id }) => id === slot.id));
});
