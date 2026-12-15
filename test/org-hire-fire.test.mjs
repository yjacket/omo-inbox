import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrgHttp } from "../src/org-http.mjs";
import { runOrg } from "../src/org/cli.mjs";
import { CONSULTANT_ORDER_CODE } from "../src/org/intake.mjs";
import { createKernel } from "../src/org/kernel.mjs";
import { memoryIdFor } from "../src/org/paths.mjs";
import { personaModelOptions } from "../src/org/registry.mjs";
import { appendJsonl, makeId } from "../src/org/store.mjs";
import { CHIEF, DEV, HEAD, OWNER, SYSTEM, activate, order, setup, world } from "./helpers/org-world.mjs";

const HIRE = { org: "vlay", name: "미래", job: "문서를 점검합니다" };

test("heads and roles hire neither kind; chief cannot hire roles", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	for (const actor of [HEAD, DEV, SYSTEM]) {
		for (const verb of ["consultant.hire", "persona.hire"]) assert.equal((await w.exec(actor, verb, HIRE)).code, "forbidden");
	}
	assert.equal((await w.exec(CHIEF, "persona.hire", HIRE)).code, "forbidden");
});

test("work.confirm refuses even a stored draft to the consultant", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { personaId } = await w.ok(OWNER, "consultant.hire", { name: "나래" });
	const { draft } = await w.ok(OWNER, "work.draft", { to: "개발자", title: "t", body: "b" });
	fs.writeFileSync(path.join(w.home, "drafts", `${draft.id}.json`), JSON.stringify({ ...draft, to: { org: "office", personaId }, requested: personaId }));
	const result = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, via: "screen", tap: true });
	assert.equal(result.code, "consultant_cannot_receive_work");
	assert.deepEqual(w.items(), []);
});

test("work.confirm refuses the consultant session but messages head and role sessions", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const consultant = await w.ok(OWNER, "consultant.hire", { name: "나래" });
	for (const { personaId } of [consultant, HEAD, DEV]) {
		const session = `session-${personaId}`;
		appendJsonl(path.join(w.home, "sessions.jsonl"), { personaId, sessionId: session });
		const { draft } = await w.ok(OWNER, "work.draft", { to: { session }, body: "진행 상황 알려 주세요" });
		const result = await w.exec(OWNER, "work.confirm", { draftId: draft.id, revision: draft.revision, via: "screen", tap: true });
		if (personaId === consultant.personaId) {
			assert.equal(result.code, CONSULTANT_ORDER_CODE);
			assert.equal(result.ok, false);
			assert.equal(result.result?.message, undefined);
			assert.equal(JSON.parse(fs.readFileSync(path.join(w.home, "drafts", `${draft.id}.json`), "utf8")).state, "draft");
		} else {
			assert.equal(result.ok, true);
			assert.deepEqual(result.result.message, { session, text: draft.body });
		}
	}
});

const model = personaModelOptions().models[0];
const modelAndThinking = { model, thinking: "xhigh" };
const find = (w, id) => w.registry().personas.find((row) => row.id === id);
const idFor = (w, commandId) => makeId("person", w.clock, () => crypto.createHash("sha256").update(`${commandId}\0${0}`).digest());

test("a fired persona's historical order stays readable but CLI open never resumes it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	w.running.delete(sessionId);
	await w.ok(OWNER, "work.cancel", { workId });
	await w.ok(OWNER, "persona.fire", { personaId: DEV.personaId });
	const item = w.kernel.query.workItem(workId);
	assert.equal(item.state, "cancelled");
	assert.equal(item.assignee, DEV.personaId);
	const launchCount = w.launchCalls;
	const out = [], err = [];
	const exit = await runOrg(["open", workId], {
		call: async (_method, _route, { commandId, verb, args }) => {
			const json = await w.exec(OWNER, verb, args, commandId);
			return { status: json.ok ? 200 : 409, json };
		},
		uuid: () => "cli-open-fired", env: {}, sessionOf: () => ({ id: null }),
		out: (line) => out.push(line), err: (line) => err.push(line),
	});
	assert.deepEqual({ exit, err, out, launches: w.launchCalls - launchCount }, { exit: 1, err: ["persona_fired"], out: [], launches: 0 });
	assert.deepEqual(w.kernel.query.workItem(workId), item);
});

test("a pending draft must be readdressed after its requested persona is fired", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { draft } = await w.ok(OWNER, "work.draft", {
		to: "개발자", title: "문서 수정", body: "문서를 고쳐 주세요", doneWhen: ["최신 문서"],
	});
	assert.equal(draft.requested, DEV.personaId);
	const earlierWorkId = await order(w);
	const earlier = w.item(earlierWorkId);
	assert.equal(earlier.requested, DEV.personaId);
	await w.ok(OWNER, "persona.fire", { personaId: DEV.personaId });
	const confirm = (revision) => w.exec(OWNER, "work.confirm", { draftId: draft.id, revision, via: "screen", tap: true });
	const refused = await confirm(draft.revision);
	assert.deepEqual({ ok: refused.ok, code: refused.code, items: w.items(), dockets: w.dockets() },
		{ ok: false, code: "persona_fired", items: [earlier], dockets: [] });
	const revised = await w.ok(OWNER, "work.revise", { draftId: draft.id, patch: { to: "검수자" } });
	const accepted = await confirm(revised.draft.revision);
	assert.equal(accepted.ok, true);
	await w.tick();
	const route = w.dockets().find(({ kind, workId }) => kind === "route" && workId === accepted.result.workId);
	assert.equal((await w.kernel.query.docket(route.id)).facts.work.requested, "qa");
	const earlierRoute = w.dockets().find(({ kind, workId }) => kind === "route" && workId === earlierWorkId);
	assert.equal((await w.kernel.query.docket(earlierRoute.id)).facts.work.requested, null);
	assert.equal(w.item(earlierWorkId).requested, DEV.personaId, "historical records retain their original recipient");
});

function snapshot(w) {
	return {
		registry: fs.readFileSync(path.join(w.home, "registry.json")),
		team: fs.readdirSync(path.join(w.home, "vlay")).sort(),
		items: w.items(), dockets: w.dockets(), launches: [...w.launches], stops: [...w.stops], closes: [...w.closes],
		commits: [...w.commits],
	};
}

test("init alone is enough: a hired role gets a unique home and charter and the leader can assign it", async (t) => {
	const w = world();
	t.after(w.cleanup);
	assert.equal((await w.kernel.init({
		chief: { id: "chief", name: "총괄" }, orgs: [{ id: "vlay", name: "제품", head: { id: HEAD.personaId, name: "리더" } }],
	})).ok, true);
	const args = { ...HIRE, ...modelAndThinking, budget: 32.5 };
	const { personaId } = await w.ok(OWNER, "persona.hire", args, "hire-at-init");
	assert.deepEqual(await w.ok(OWNER, "persona.hire", args, "hire-at-init"), { personaId });
	const persona = find(w, personaId);
	assert.deepEqual([persona.kind, persona.org, persona.state, persona.name, persona.owns, persona.model, persona.thinking, persona.budget],
		["role", "vlay", "active", HIRE.name, [HIRE.job], model, "xhigh", { period: "week", usd: 32.5 }]);
	assert.equal(persona.home, w.homeOf(personaId));
	assert.equal(persona.memoryId, memoryIdFor(persona.home));
	const charter = fs.readFileSync(path.join(persona.home, "AGENTS.md"), "utf8");
	for (const part of [HIRE.name, HIRE.job, model, "xhigh", HEAD.personaId]) assert.ok(charter.includes(part), part);
	assert.deepEqual(w.dockets(), []);
	assert.deepEqual(w.launches, []);
	const workId = await order(w, { to: HIRE.name });
	await w.tick();
	const route = w.dockets().find((entry) => entry.kind === "route" && entry.workId === workId);
	assert.ok((await w.kernel.query.docket(route.id)).facts.personas.some(({ id }) => id === personaId));
	await w.ok(HEAD, "work.assign", { workId, assignee: personaId });
	assert.equal(w.item(workId).assignee, personaId);
});

test("hire validates ownership, team, name, job, model, thinking, budget and home before changing them", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	await w.ok(OWNER, "registry.addRemote", { id: "far", name: "원격", base: "http://127.0.0.1:9799" });
	const existingPath = w.homeOf(idFor(w, "home-present"));
	fs.mkdirSync(existingPath);
	fs.writeFileSync(path.join(existingPath, "keep"), "original");
	const before = snapshot(w);
	for (const [patch, code, commandId] of [
		[{ org: "missing" }, "unknown_org"],
		[{ org: "far" }, "remote_persona"],
		[{ name: " Pepper " }, "banned_name"],
		[{ name: " 개발자 " }, "duplicate_name"],
		[{ name: "" }, "bad_name"],
		[{ job: "one\ntwo" }, "bad_job"],
		[{ model: "new/unlisted" }, "bad_model"],
		[{ thinking: "low" }, "effort_floor"],
		[{ budget: -1 }, "bad_budget"],
		[{}, "home_exists", "home-present"],
	]) {
		assert.equal((await w.exec(OWNER, "persona.hire", { ...HIRE, ...patch }, commandId)).code, code);
		assert.deepEqual(snapshot(w), before);
	}
	for (const actor of [CHIEF, HEAD, DEV, SYSTEM]) {
		assert.equal((await w.exec(actor, "persona.hire", HIRE)).code, "forbidden");
		assert.equal((await w.exec(actor, "persona.fire", { personaId: "dev" })).code, "forbidden");
	}
	assert.equal(fs.readFileSync(path.join(existingPath, "keep"), "utf8"), "original");
	assert.deepEqual(snapshot(w), before);
});

test("hire rolls back after an injected registry write failure and after a receipt write failure", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const before = snapshot(w);
	const rename = fs.renameSync;
	let sawPublishedHome = false;
	fs.renameSync = (from, to) => {
		if (to === path.join(w.home, "registry.json")) {
			sawPublishedHome = fs.existsSync(path.join(w.homeOf(idFor(w, "failed-write")), "AGENTS.md"));
			throw new Error("injected registry write failure");
		}
		return rename(from, to);
	};
	try {
		assert.equal((await w.exec(OWNER, "persona.hire", HIRE, "failed-write")).code, "publication_failed");
	} finally {
		fs.renameSync = rename;
	}
	assert.ok(sawPublishedHome);
	assert.deepEqual(snapshot(w), before);
	w.crashBeforeReceipt("failed-receipt");
	assert.equal((await w.exec(OWNER, "persona.hire", HIRE, "failed-receipt")).code, "publication_failed");
	assert.deepEqual(snapshot(w), before);
	w.restart();
	for (const id of ["failed-write", "failed-receipt"]) {
		assert.equal((await w.exec(OWNER, "persona.hire", HIRE, id)).code, "publication_failed");
		assert.deepEqual(snapshot(w), before);
	}
});

test("recovery rolls back a hire with no success receipt instead of completing it", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const before = snapshot(w);
	await w.ok(OWNER, "persona.hire", HIRE, "no-receipt");
	w.dropReceipt("no-receipt");
	w.restart();
	assert.equal((await w.exec(OWNER, "persona.hire", HIRE, "no-receipt")).code, "publication_failed");
	assert.deepEqual(snapshot(w), { ...before, commits: w.commits });
});

test("fire refuses the chief, leaders, missing roles and unfinished assigned work", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	const before = snapshot(w);
	for (const personaId of ["chief", HEAD.personaId]) {
		assert.equal((await w.exec(OWNER, "persona.fire", { personaId })).code, "not_fireable");
	}
	assert.equal((await w.exec(OWNER, "persona.fire", { personaId: "missing" })).code, "unknown_persona");
	const busy = await w.exec(OWNER, "persona.fire", { personaId: "dev" });
	assert.deepEqual([busy.code, busy.workIds, busy.sessionIds], ["busy", [workId], []]);
	assert.deepEqual(snapshot(w), before);
});

test("fire requires proven exit of every session attempt, even without unfinished work", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const [unproven, running] = ["unproven-session", "running-session"];
	for (const sessionId of [unproven, running]) appendJsonl(path.join(w.home, "sessions.jsonl"), { personaId: "dev", sessionId });
	w.running.add(running);
	w.launcher.sessionEvidence = (id) => id === unproven
		? { attempts: [{ terminal: false }, { terminal: true }] } : { attempts: [{ terminal: true }] };
	const before = snapshot(w);
	const fire = () => w.exec(OWNER, "persona.fire", { personaId: "dev" });
	const blocked = await fire();
	assert.deepEqual([blocked.code, blocked.workIds, blocked.sessionIds], ["busy", [], [running, unproven]]);
	assert.deepEqual(snapshot(w), before);
	w.running.clear();
	w.launcher.sessionEvidence = () => null;
	assert.deepEqual((await fire()).sessionIds, [running, unproven]);
	w.launcher.sessionEvidence = () => ({ attempts: [{ terminal: true }] });
	assert.equal((await fire()).ok, true);
	assert.deepEqual(snapshot(w).stops, before.stops);
	assert.deepEqual(snapshot(w).closes, before.closes);
	assert.deepEqual(snapshot(w).launches, before.launches);
	assert.deepEqual(w.kernel.query.actorForSession(running), DEV, "historical session IDs must not fall through to owner");
});

test("fire only removes roster access: home and memory survive, including through later scaffold runs", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const { personaId } = await w.ok(OWNER, "persona.hire", HIRE);
	const hired = find(w, personaId);
	assert.deepEqual([hired.budget.usd, hired.thinking, hired.model], [25, "high", null]);
	const memory = path.join(w.home, "memory-fixture", hired.memoryId);
	fs.mkdirSync(memory, { recursive: true });
	const charter = path.join(hired.home, "AGENTS.md");
	const memoryFile = path.join(memory, "notes");
	fs.appendFileSync(charter, "\nOwner notes\n");
	fs.writeFileSync(memoryFile, "Kept separately");
	const readKept = () => [charter, memoryFile].map((file) => fs.readFileSync(file));
	const kept = readKept();
	const before = snapshot(w);
	await w.ok(OWNER, "persona.fire", { personaId });
	assert.deepEqual(snapshot(w), { ...before, registry: snapshot(w).registry, commits: w.commits });
	assert.deepEqual(readKept(), kept);
	assert.ok(!(await w.kernel.query.state()).personas.some(({ id }) => id === personaId));
	assert.equal((await w.exec(OWNER, "work.draft", { to: { org: "vlay", personaId } })).code, "unknown_persona");
	await w.ok(OWNER, "registry.rename", { personaId: "qa", name: "검수" });
	const workId = await order(w);
	await w.tick();
	const route = w.dockets().find((entry) => entry.kind === "route" && entry.workId === workId);
	assert.ok(!(await w.kernel.query.docket(route.id)).facts.personas.some(({ id }) => id === personaId));
	assert.equal((await w.exec(HEAD, "work.assign", { workId, assignee: personaId })).ok, false);
	const replacement = await w.ok(OWNER, "persona.hire", HIRE);
	assert.notEqual(find(w, replacement.personaId).memoryId, hired.memoryId);
	assert.deepEqual(readKept(), kept);
});

test("HTTP and both CLI formats preserve the busy lists; a fire audit failure is only a warning", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const workId = await order(w);
	await w.tick();
	await w.ok(HEAD, "work.assign", { workId, assignee: "dev" });
	const sessionId = "outside-proof";
	appendJsonl(path.join(w.home, "sessions.jsonl"), { personaId: "dev", sessionId });
	const kernel = createKernel({
		home: w.home, now: () => w.clock, launcher: w.launcher, log: (line) => w.logs.push(line),
		git: { commit: async () => ({ ok: false, code: "commit_failed" }) },
	});
	const http = createOrgHttp({
		kernel, live: {}, home: w.home, now: () => w.clock, allow: () => true,
		sendJson: (res, status, json) => Object.assign(res, { status, json }), readBody: async ({ body }) => body,
	});
	let seq = 0;
	const uuid = () => `http-test-${++seq}`;
	const call = async (_method, route, body) => {
		const res = {};
		await http.handlePost(res, { body }, route.split("/"), "local");
		return res;
	};
	const post = (verb, args, extra) => call("POST", "/api/org/cmd", { verb, args, commandId: uuid(), ...extra });
	const cli = async (argv) => {
		const err = [], out = [];
		const exit = await runOrg(argv, { call, uuid, env: {}, sessionOf: () => ({ id: null }), err: (line) => err.push(line), out: (line) => out.push(line) });
		return { exit, err, out };
	};
	assert.equal((await post("persona.hire", HIRE, { sessionId, owner: true })).status, 403);
	assert.equal((await post("persona.fire", { personaId: "qa" }, { sessionId, owner: true })).status, 403);
	const busy = await post("persona.fire", { personaId: "dev" });
	const details = { workIds: [workId], sessionIds: [sessionId] };
	assert.equal(busy.status, 409);
	assert.deepEqual([busy.json.code, busy.json.workIds, busy.json.sessionIds], ["busy", details.workIds, details.sessionIds]);
	assert.deepEqual(await cli(["fire", "dev"]), { exit: 1, err: [`busy ${JSON.stringify(details)}`], out: [] });
	const json = await cli(["fire", "dev", "--json"]);
	assert.equal(json.exit, 1);
	assert.deepEqual(JSON.parse(json.err[0]), busy.json);
	const hired = await cli(["hire", "--org", "vlay", "--name", HIRE.name, "--job", HIRE.job, "--model", model, "--thinking", "max", "--budget", "27", "--json"]);
	assert.equal(hired.exit, 0, hired.err.join("\n"));
	const id = JSON.parse(hired.out[0]).result.personaId;
	assert.equal(find(w, id).budget.usd, 27);
	assert.deepEqual(await cli(["fire", id]), { exit: 0, err: ["git_commit_failed"], out: [`ok ${id}`] });
	const fired = await post("persona.fire", { personaId: "qa" });
	assert.equal(fired.status, 200);
	assert.deepEqual(fired.json, { ok: true, result: { personaId: "qa" }, warnings: ["git_commit_failed"] });
});
