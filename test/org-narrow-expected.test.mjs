import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLive } from "../src/live.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
import { createOrgLauncher } from "../src/org-launch.mjs";
import { planDispatch } from "../src/org/dispatch.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { DEV, GOAL, HEAD, OWNER, SYSTEM, activate, jsonLines, order, report, setup } from "./helpers/org-world.mjs";

const expected = {};
const effect = { kind: "plain", reversible: "yes", withinGoal: false, withinBudget: true };
const artist = { id: "artist", org: "vlay", name: "Artist", role: "design", mission: "Draw sketches", owns: ["sketches"] };
const writer = { id: "writer", org: "vlay", name: "Writer", role: "writing", mission: "Write drafts", owns: ["drafts"] };
const slot = { id: "conflict", org: "vlay", title: "Overlap", start: "2026-12-08T01:00:00Z", end: "2026-12-08T02:00:00Z" };
const option = (value, args = null, label = value) => ({ value, label, args });
const byId = (rows, id) => rows.find((row) => row.id === id);

function tree(dir) {
	return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
		.map((entry) => {
			const file = path.join(dir, entry.name);
			return [entry.name, entry.isDirectory() ? tree(file) : fs.readFileSync(file, "base64")];
		});
}

async function fixture(t) {
	const w = await setup({ biz: true });
	t.after(w.cleanup);
	const home = path.dirname(w.home);
	const convId = "narrowed";
	let http;
	let live;
	let seq = 0;
	function start() {
		live = createLive({
			home, org: w.kernel, now: () => w.clock, policy: () => DEFAULT_POLICY,
			model: { complete: async () => ({ ok: false, code: "offline" }) },
			speakable: (text) => text, inbox: {}, voiceText: () => "", log: () => {},
		});
		http = createOrgHttp({
			kernel: w.kernel, live, home, now: () => w.clock, allow: () => true,
			sendJson: (res, status, body) => Object.assign(res, { status, body }),
			readBody: async (req) => req.body,
		});
	}
	start();
	t.after(() => live.close());
	const get = async (...parts) => {
		const res = {};
		await http.handleGet(res, ["", "api", ...parts], new URLSearchParams(), "local");
		assert.ok(res.body, `GET ${parts.join("/")} returned no body`);
		return res.body;
	};
	const post = async (api, route, body) => {
		const res = {};
		await http.handlePost(res, { body }, ["", "api", api, route], "local");
		assert.ok(res.body, `POST ${api}/${route} returned no body`);
		return res.body;
	};
	const cmd = (verb, args, confirm, commandId = `http-${++seq}`) => post("org", "cmd", { verb, args, confirm, commandId });
	const open = (family, options, extra) => w.ok(SYSTEM, "proposal.open", {
		family, options, effect, org: "vlay", question: `Question for ${family}`, ...extra,
	}).then(({ proposalId }) => proposalId);
	const card = async (id, page = "org") => {
		if (page === "live") {
			const shown = await post("live", "tool", { id: `show-${++seq}`, convId, name: "answer", args: { proposalId: id } });
			assert.equal(shown.card?.decision?.id, id);
			return shown.card.decision;
		}
		const record = byId((await get("org", "proposals")).items, id);
		assert.ok(record, `card ${id} is listed`);
		return { ...record, revision: record.revisions.at(-1).n };
	};
	const grant = (c, choice, text, epoch = { cardEpoch: c.cardEpoch }) => post("org", "confirm", {
		subject: { type: "proposal", id: c.id }, revision: c.revision, choice, text, ...epoch,
	});
	const answer = (c, choice, token, text) => cmd("proposal.answer", {
		proposalId: c.id, revision: c.revision, choice, text, via: "screen",
	}, token);
	const tap = async (c, choice, text) => {
		const { token } = await grant(c, choice, text);
		assert.ok(token, `shown choice ${choice} can receive a grant`);
		return { token, receipt: await answer(c, choice, token, text) };
	};
	await w.ok(OWNER, "registry.hirePropose", { approve: true, persona: { id: "bystander", org: "vlay", name: "Bystander", role: "role" } });
	const bystander = await order(w, { title: "Unrelated work" });
	const bystanderSession = await activate(w, bystander, { assignee: "bystander" });
	// Routing is finished; only the unrelated assignee's session stays live.
	for (const docket of w.dockets().filter(({ kind, workId }) => kind === "route" && workId === bystander)) w.running.delete(docket.sessionId);
	const sessions = () => jsonLines(path.join(w.home, "sessions.jsonl"));
	const snapshot = (excludeProposal) => ({
		registry: w.registry(), work: w.items(), dockets: w.dockets(),
		proposals: w.proposals().filter(({ id }) => id !== excludeProposal),
		sessions: sessions(), running: [...w.running], stops: [...w.stops], closes: [...w.closes],
		homes: ["vlay", "biz"].map((id) => tree(path.join(w.home, id))),
		commits: [...w.commits], launches: w.launches.slice(),
	});
	const control = w.item(bystander);
	const checkBystander = () => {
		assert.deepEqual(w.item(bystander), control);
		assert.ok(w.running.has(bystanderSession));
		assert.ok(!w.stops.includes(bystanderSession) && !w.closes.includes(bystanderSession));
	};
	return {
		w, home, cmd, open, card, grant, answer, tap, snapshot, sessions, checkBystander,
		persona: (id) => byId(w.registry().personas, id),
		proposal: (id) => byId(w.proposals(), id),
		resume: () => get("live", "conversation", convId),
		restart: () => { live.close(); w.restart(); start(); },
	};
}

function refused(receipt) {
	assert.equal(receipt.ok, false, JSON.stringify(receipt));
	assert.equal(typeof receipt.code, "string");
	assert.ok(receipt.code.length > 0);
}

async function targetWork(w) {
	const workId = await order(w, { title: "Target work" });
	const sessionId = await activate(w, workId);
	return { workId, sessionId };
}

const removal = {
	retire: { direct: "registry.retire", args: { personaId: "dev", successor: "qa", reason: "Retirement proposed" } },
	merge: { direct: "registry.merge", args: { from: "dev", into: "qa", reason: "Merge proposed" } },
	succession: { direct: "registry.retire", args: { personaId: HEAD.personaId, successor: "dev", reason: "Handover proposed" } },
};
const hire = { direct: "registry.hirePropose", args: { persona: artist, approve: true } };

test("N1 a prior epoch of an unchanged budget proposal cannot grant or record an answer", expected, async (t) => {
	const f = await fixture(t);
	const id = await f.open("budget", [option("wait")]);
	const card = await f.card(id);
	const { token } = await f.grant(card, "wait");
	assert.ok(token);
	await f.w.ok(OWNER, "proposal.later", { proposalId: id });
	f.w.clock = f.proposal(id).nextAt;
	await f.w.ok(SYSTEM, "proposal.reopen", { proposalId: id });
	const fresh = await f.card(id);
	assert.equal(fresh.revision, card.revision);
	assert.notEqual(fresh.cardEpoch, card.cardEpoch);
	const before = f.snapshot();
	const oldGrant = await f.grant(card, "wait");
	assert.equal(oldGrant.token, undefined, JSON.stringify(oldGrant));
	refused(await f.answer(card, "wait", token));
	assert.deepEqual(f.snapshot(), before);
});

test("N1 a budget answer grant requires the epoch the owner was shown", expected, async (t) => {
	const f = await fixture(t);
	const id = await f.open("budget", [option("wait")]);
	const card = await f.card(id);
	const before = f.snapshot();
	const receipt = await f.grant(card, "wait", undefined, {});
	assert.equal(receipt.token, undefined, JSON.stringify(receipt));
	refused(receipt);
	assert.deepEqual(f.snapshot(), before);
});

const typedArtist = { ...artist, name: "Typed Artist", mission: "Design the typed brief", owns: ["illustrations", "layouts"] };

test("control direct hire applies the typed owner input and writes a charter without a card", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const before = w.proposals();
	const receipt = await f.cmd(hire.direct, { approve: true, persona: typedArtist });
	assert.equal(receipt.ok, true, JSON.stringify(receipt));
	assert.equal(receipt.result.personaId, typedArtist.id);
	const { state, name, mission, owns } = f.persona(typedArtist.id);
	assert.deepEqual({ state, name, mission, owns }, { state: "active", name: typedArtist.name, mission: typedArtist.mission, owns: typedArtist.owns });
	const charter = fs.readFileSync(path.join(w.homeOf(typedArtist.id), "AGENTS.md"), "utf8");
	assert.ok(charter.includes(typedArtist.mission) && charter.includes("layouts"));
	assert.deepEqual(w.proposals(), before);
	f.checkBystander();
});

test("N2 direct hire with EEXIST leaves no persona, work change, home changes, or onboarding docket", expected, async (t) => {
	const f = await fixture(t);
	const blocked = f.w.homeOf(typedArtist.id);
	fs.writeFileSync(blocked, "Occupied by a file");
	const before = f.snapshot();
	const receipt = await f.cmd(hire.direct, { approve: true, persona: typedArtist });
	assert.deepEqual({
		ok: receipt.ok, coded: typeof receipt.code === "string" && receipt.code.length > 0,
		persona: f.persona(typedArtist.id), occupied: fs.readFileSync(blocked, "utf8"),
		onboarding: f.w.dockets().filter(({ kind, personaId }) => kind === "onboard" && personaId === typedArtist.id),
	}, { ok: false, coded: true, persona: undefined, occupied: "Occupied by a file", onboarding: [] });
	assert.deepEqual(f.snapshot(), before);
});

for (const family of ["retire", "merge", "succession"]) {
	const { direct, args } = removal[family];
	const typedArgs = { ...args, reason: `Typed ${family} reason` };
	test(`control ${family} owner operation applies the typed target without a card tap`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { workId, sessionId } = family === "succession" ? {} : await targetWork(w);
		if (workId) await w.ok(OWNER, "work.cancel", { workId });
		const cards = w.proposals();
		const receipt = await w.exec(OWNER, direct, typedArgs);
		assert.equal(receipt.ok, true, JSON.stringify(receipt));
		const source = typedArgs.from ?? typedArgs.personaId;
		const target = typedArgs.into ?? typedArgs.successor;
		assert.equal(receipt.result.personaId, source);
		assert.equal(f.persona(source).state, "retired");
		assert.deepEqual(f.persona(source).successors, [target]);
		assert.ok(f.persona(target).predecessors.includes(source));
		assert.deepEqual(w.proposals(), cards);
		if (family === "succession") {
			assert.equal(byId(w.registry().orgs, "vlay").headId, target);
			assert.equal(f.persona(target).kind, "head");
		} else {
			assert.equal(w.item(workId).assignee, "dev");
			assert.equal(w.item(workId).state, "cancelled");
			assert.deepEqual(w.stops, [sessionId]);
			assert.ok(!w.running.has(sessionId));
		}
		f.checkBystander();
	});

	test(`N2 direct ${family} applies owner input without staging a proposal`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { workId, sessionId } = family === "succession" ? {} : await targetWork(w);
		if (workId) await w.ok(OWNER, "work.cancel", { workId });
		const before = w.proposals();
		const receipt = await f.cmd(direct, typedArgs);
		assert.equal(receipt.ok, true, JSON.stringify(receipt));
		const source = typedArgs.from ?? typedArgs.personaId;
		const target = typedArgs.into ?? typedArgs.successor;
		assert.equal(f.persona(source).state, "retired");
		assert.deepEqual(f.persona(source).successors, [target]);
		assert.ok(f.persona(target).predecessors.includes(source));
		assert.deepEqual(w.proposals(), before);
		if (family === "succession") {
			assert.equal(byId(w.registry().orgs, "vlay").headId, target);
			assert.equal(f.persona(target).kind, "head");
		} else {
			assert.equal(w.item(workId).assignee, "dev");
			assert.equal(w.item(workId).state, "cancelled");
			assert.ok(!w.running.has(sessionId));
		}
		f.checkBystander();
	});
}

for (const family of ["retire", "merge"]) {
	test(`N2 ${family} needs exit receipts for both overlapping launch attempts`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const wt = "C:\\fake\\wt.exe";
		const omo = "C:\\fake\\omo.exe";
		const prefixes = [];
		const alive = new Set();
		const launch = createOrgLauncher({
			home: f.home, orgHome: w.home, env: { PATH: "C:\\fake;" }, now: () => w.clock,
			exists: (file) => [wt, omo].includes(file), pidAlive: (pid) => alive.has(pid),
			pidCommandLine: () => `omo --session ${sessionId}`,
			setTimer: (fn) => { const timer = { cancelled: false }; queueMicrotask(() => { if (!timer.cancelled) fn(); }); return timer; },
			clearTimer: (timer) => { timer.cancelled = true; },
			spawnImpl(cmd, args) {
				const child = new EventEmitter();
				if (cmd === wt) prefixes.push(args[args.indexOf("--org-tab-supervisor") + 1]);
				else assert.equal(cmd, "taskkill");
				queueMicrotask(() => child.emit("close", 0));
				return child;
			},
		});
		const fake = { ...w.launcher };
		let sessionId;
		w.launcher.launch = (spec) => spec.runtime === "tab" && spec.message.startsWith("org-order") ? launch.launch(spec) : fake.launch(spec);
		w.launcher.isRunning = (id) => id === sessionId ? launch.isRunning(id) : fake.isRunning(id);
		w.launcher.sessionEvidence = (id) => id === sessionId ? launch.sessionEvidence(id) : fake.sessionEvidence(id);
		await w.ok(OWNER, "registry.update", { personaId: "dev", patch: { runtime: "tab" } });
		const target = await targetWork(w);
		sessionId = target.sessionId;
		// Windows Terminal has acknowledged launch one, but its supervisor has not reported start.
		await w.ok(OWNER, "work.open", { workId: target.workId });
		assert.equal(prefixes.length, 2);
		assert.equal(f.sessions().filter((entry) => entry.sessionId === sessionId).length, 2);
		const [first, second] = prefixes;
		assert.notEqual(first, second);
		alive.add(301);
		fs.writeFileSync(`${first}.start.json`, JSON.stringify({ pid: 301 }));
		fs.writeFileSync(`${second}.start.json`, JSON.stringify({ pid: 302 }));
		fs.writeFileSync(`${second}.exit.json`, JSON.stringify({ pid: 302, code: 0, signal: null, error: null }));

		const { direct, args } = removal[family];
		const before = f.snapshot();
		const receipt = await w.exec(OWNER, direct, args);
		assert.equal(receipt.code, "busy", JSON.stringify(receipt));
		refused(receipt);
		assert.deepEqual(receipt.sessionIds, [sessionId]);
		assert.deepEqual(receipt.workIds, [target.workId]);
		assert.deepEqual(w.stops, []);
		assert.equal(fs.existsSync(`${first}.exit.json`), false);
		assert.deepEqual(f.snapshot(), before);
		f.checkBystander();
	});
}

for (const family of ["retire", "merge", "succession"]) {
	test(`N2 direct ${family} refuses a retired target without staging a partial operation`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { direct, args } = removal[family];
		const target = args.into ?? args.successor;
		const retireTarget = { personaId: target, successor: null, reason: "Unavailable target" };
		await w.ok(OWNER, "registry.retire", retireTarget);
		const before = f.snapshot();
		const receipt = await f.cmd(direct, args);
		refused(receipt);
		assert.deepEqual(f.snapshot(), before);
		assert.ok(!["bad_verb", "no_pending", "needs_tap", "not_found"].includes(receipt.code),
			`the direct verb must validate an existing retired target, not refuse a missing command, proposal or grant: ${receipt.code}`);
	});
}

async function checked(f, choices) {
	const { w } = f;
	const { workId } = await targetWork(w);
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"], choices.map((choice, i) => ({
		id: `q${i}`, question: `Question ${i}`, options: [{ value: choice, label: `Displayed ${choice}` }],
	}))) });
	await w.ok(HEAD, "work.check", { workId, accept: true });
	const cards = w.proposals().filter((entry) => entry.workId === workId).sort((a, b) => a.question.localeCompare(b.question));
	assert.equal(cards.length, choices.length);
	return { workId, cards };
}

for (const verb of ["proposal.answer", "work.decide"]) {
	test(`N3 HTTP ${verb} cannot settle with caller-supplied tap fields or an invalid grant`, expected, async (t) => {
		const f = await fixture(t);
		const { workId, cards: [{ id }] } = await checked(f, ["continue"]);
		const targetId = id;
		const card = await f.card(targetId, "live");
		const before = f.snapshot();
		const args = {
			proposalId: targetId, workId, revision: card.revision, cardEpoch: card.cardEpoch,
			choice: "continue", tap: true, tapGrant: true, via: "screen",
		};
		for (const token of [undefined, "not-an-issued-grant"]) {
			const receipt = await f.cmd(verb, args, token);
			assert.equal(receipt.code, "needs_tap", JSON.stringify(receipt));
			refused(receipt);
			assert.deepEqual(f.snapshot(), before);
		}
		assert.equal(f.w.item(workId).state, "decide");
		assert.deepEqual(f.proposal(targetId).answers, []);
	});
}

test("N3 revision-only confirm cannot turn a displayed record-only report into a closing offer", expected, async (t) => {
	const f = await fixture(t);
	const { workId, cards: [a, b] } = await checked(f, ["finish", "continue"]);
	const cached = await f.card(b.id, "live");
	assert.match(cached.options[0].effectLine, /답변만 기록/);
	assert.equal((await f.tap(await f.card(a.id), "finish")).receipt.ok, true);
	assert.equal(f.w.item(workId).state, "decide");
	const fresh = await f.card(b.id, "live");
	assert.equal(fresh.revision, cached.revision);
	assert.notEqual(fresh.cardEpoch, cached.cardEpoch);
	const before = f.snapshot();
	const omitted = await f.grant(cached, "continue", undefined, {});
	assert.equal(omitted.token, undefined, JSON.stringify(omitted));
	refused(omitted);
	assert.deepEqual(f.snapshot(), before);
	assert.equal((await f.tap(fresh, "continue")).receipt.ok, true);
	assert.equal(f.w.item(workId).state, "assigned");
	assert.deepEqual(f.w.item(workId).answers.map(({ choice }) => choice), ["finish", "continue"]);
	f.checkBystander();
});

const kept = [
	["ask", async (f) => {
		const { workId, cards: [{ id }] } = await checked(f, ["answer-only"]);
		return { id, choice: "answer-only", verify() {
			assert.equal(f.w.item(workId).state, "decide");
			assert.deepEqual(f.w.item(workId).answers.map((a) => [a.proposalId, a.choice]), [[id, "answer-only"]]);
		} };
	}],
	...["finish", "continue"].map((choice) => [`report ${choice}`, async (f) => {
		const { workId, cards: [{ id }] } = await checked(f, [choice]);
		return { id, choice, verify() {
			const item = f.w.item(workId);
			assert.equal(item.state, choice === "finish" ? "done" : "assigned");
			assert.deepEqual(item.answers.map((a) => [a.proposalId, a.choice]), [[id, choice]]);
		} };
	}]),
	["budget", async (f) => {
		const id = await f.open("budget", [option("raise", { id: "vlay", usd: 25 }), option("wait")]);
		return { id, choice: "raise", verify: () => assert.equal(byId(f.w.registry().orgs, "vlay").budget.usd, 25) };
	}],
	["goal", async (f) => {
		const { proposalId: id } = await f.w.ok(HEAD, "goal.set", { org: "vlay", goal: { ...GOAL, target: 12 } });
		return { id, choice: "accept", verify() {
			const goals = JSON.parse(fs.readFileSync(path.join(f.w.home, "vlay", "goals.json"), "utf8"));
			assert.match(JSON.stringify(goals), /"target":12(?:[,}])/);
		} };
	}],
	["calendar conflict", async (f) => {
		await f.w.ok(OWNER, "calendar.put", { item: slot });
		const id = await f.open("conflict", [option("keep"), option("drop", { id: slot.id })]);
		return { id, choice: "drop", verify: () => assert.ok(!byId(f.w.kernel.query.calendar({}).items, slot.id)) };
	}],
	...["again", "stop"].map((choice) => [`stuck ${choice}`, async (f) => {
		const { w } = f;
		const workId = await order(w, { title: "Stuck routing" });
		await w.ok(SYSTEM, "work.route", { workId });
		const subject = { type: "work", id: workId };
		const since = w.events().findLast((event) => event.workId === workId).seq;
		const ids = ["k-261207-r00000", "k-261207-r00001", "k-261207-r00002"];
		for (const id of ids) {
			await w.ok(SYSTEM, "docket.create", { docket: {
				id, kind: "route", org: "vlay", state: "failed", subject, personaId: HEAD.personaId, workId, facts: { since },
			} });
		}
		const args = { kind: "route", subject, workId, dockets: ids };
		const id = await f.open("stuck", [option("again", args), option("stop", args)], { workId, subject });
		const match = (d) => d?.kind === "route" && d?.subject?.id === workId;
		const next = (proposals) => planDispatch({
			items: w.items(), events: w.events(), dockets: w.dockets().filter(({ id }) => !ids.includes(id)),
			proposals, registry: w.registry(), usage: { orgs: {}, personas: {} }, policy: DEFAULT_POLICY,
			nowMs: w.clock, memoryExists: () => true, running: w.running, uuid: () => "10000000-0000-4000-8000-000000000001",
		}).filter(({ docket }) => match(docket));
		return { id, choice, verify() {
			assert.equal(w.dockets().filter((d) => match(d) && d.state === "queued").length, choice === "again" ? 1 : 0);
			if (choice === "stop") {
				assert.equal(next(w.proposals()).length, 0);
				assert.equal(next(w.proposals().filter((p) => p.id !== id)).length, 1);
			}
		} };
	}]),
];

for (const [name, prepare] of kept) {
	test(`control kept ${name} card applies its displayed result once`, expected, async (t) => {
		const f = await fixture(t);
		const { id, choice, text, verify } = await prepare(f);
		const c = await f.card(id, "live");
		const { token, receipt } = await f.tap(c, choice, text);
		assert.equal(receipt.ok, true, JSON.stringify(receipt));
		verify();
		const after = f.snapshot();
		refused(await f.answer(c, choice, token, text));
		assert.deepEqual(f.proposal(id).answers.map(({ choice, revision }) => [choice, revision]), [[choice, c.revision]]);
		assert.deepEqual(f.snapshot(), after);
		f.checkBystander();
	});
}

for (const revise of [false, true]) {
	test(`N4 live resume restores shown open decisions after restart${revise ? " at their current revision" : ""}`, expected, async (t) => {
		const f = await fixture(t);
		const { cards: [aRecord, bRecord, settledRecord, notShownRecord] } = await checked(f, ["continue", "finish", "answer-only", "finish"]);
		const { id: a } = aRecord;
		const { id: b } = bRecord;
		const { id: settled } = settledRecord;
		const { id: notShown } = notShownRecord;
		const originals = [];
		for (const id of [a, b, settled]) originals.push(await f.card(id, "live"));
		assert.deepEqual((await f.resume()).decisions.map((c) => c.decision.id).sort(), [a, b, settled].sort());
		assert.equal((await f.tap(originals[2], "answer-only")).receipt.ok, true);
		if (revise) {
			await f.w.ok(HEAD, "proposal.revise", { proposalId: a, form: "short", text: "New wording from disk" });
			assert.notEqual(f.proposal(a).revisions.at(-1).n, originals[0].revision);
		}
		const before = f.snapshot();
		f.restart();
		const resumed = (await f.resume()).decisions;
		assert.deepEqual(resumed.map((c) => c.decision.id).sort(), [a, b].sort(),
			`exclude answered ${settled} and never-shown ${notShown}`);
		for (const c of resumed) {
			const p = f.proposal(c.decision.id);
			assert.equal(c.decision.revision, p.revisions.at(-1).n);
			assert.deepEqual(c.decision.options.map(({ value }) => value), p.options.map(({ value }) => value));
			if (revise && p.id === a) assert.ok(c.lines.includes("New wording from disk"));
		}
		assert.deepEqual(f.snapshot(), before);
	});
}

for (const family of ["hire", "retire", "merge", "succession"]) {
	test(`N5 direct ${family} changes only its typed targets and not any card`, expected, async (t) => {
		const f = await fixture(t);
		const action = family === "hire" ? hire : removal[family];
		const args = family === "hire" ? { ...action.args, persona: typedArtist } : action.args;
		const cards = f.w.proposals();
		const receipt = await f.cmd(action.direct, args, undefined, `perform-${family}`);
		assert.equal(receipt.ok, true, JSON.stringify(receipt));
		assert.deepEqual(f.w.proposals(), cards);
		if (family === "hire") {
			assert.equal(f.persona(typedArtist.id).mission, typedArtist.mission);
			assert.equal(f.persona(typedArtist.id).state, "active");
			assert.ok(fs.existsSync(path.join(f.w.homeOf(typedArtist.id), "AGENTS.md")));
		} else {
			assert.equal(f.persona(args.from ?? args.personaId).state, "retired");
		}
		f.checkBystander();
	});
}

test("N5 two candidates cannot stage offers on the same routed order", expected, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await order(w, { title: "No fit for this order" });
	await w.ok(SYSTEM, "work.route", { workId });
	const before = f.snapshot();
	for (const persona of [artist, writer]) refused(await w.exec(HEAD, hire.direct, { persona, workId }));
	assert.deepEqual(f.snapshot(), before);
	assert.equal(w.item(workId).assignee, null);
	f.checkBystander();
});
