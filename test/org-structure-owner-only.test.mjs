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
	assert.match(head, /조직장으로서/);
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

async function assigned(w, id, title) {
	const workId = await order(w, { title });
	if (id !== HEAD.personaId) return { workId, sessionId: await activate(w, workId, { assignee: id }) };
	await w.ok(SYSTEM, "work.route", { workId });
	await w.ok(HEAD, "work.assign", { workId, assignee: id });
	await w.tick();
	await w.ok(HEAD, "work.ack", { workId });
	return { workId, sessionId: w.item(workId).sessionId };
}

function failPublication(t, matches, code) {
	let hit = false;
	const mocks = ["renameSync", "mkdirSync", "writeFileSync"].map((method) => {
		const original = fs[method];
		return t.mock.method(fs, method, (...args) => {
			const target = path.resolve(String(args[method === "renameSync" ? 1 : 0]));
			if (!hit && matches(target, method)) {
				hit = true;
				throw Object.assign(new Error(`injected ${code} publishing ${target}`), { code, path: target, syscall: method });
			}
			return original(...args);
		});
	});
	return { hit: () => hit, restore: () => mocks.forEach((mock) => mock.mock.restore()) };
}

{
	const family = "hire";
	for (const [i, step] of ["home directory", "persona charter", "registry", "onboarding"].entries()) {
		const code = i % 2 === 0 ? "EACCES" : "EPERM";
		test(`S3 ${family} rolls back ${code} publishing ${step}`, expected, async (t) => {
			const f = await fixture(t);
			const { w } = f;
			const { verb, args } = operations[family];
			const first = await order(w);
			await w.ok(SYSTEM, "work.route", { workId: first });
			const destinations = {
				registry: path.join(w.home, "registry.json"),
				"home directory": w.homeOf(artist.id),
				"persona charter": charterFile(w, artist.id),
			};
			const before = snapshot(w);
			const oldDockets = new Set(w.dockets().map(({ id }) => `${id}.json`));
			const fault = failPublication(t, (dest, method) => step === "onboarding"
				? method !== "mkdirSync" && path.dirname(dest) === path.join(w.home, "dockets") &&
					/^k-.*\.json$/.test(path.basename(dest)) && !oldDockets.has(path.basename(dest))
				: dest === destinations[step], code);
			let result;
			let thrown;
			try {
				result = await f.cmd(verb, { ...args, workId: first });
			} catch (error) {
				thrown = error;
			} finally {
				fault.restore();
			}
			assert.ok(fault.hit(), `the fixture must reach ${step}, got ${JSON.stringify(result)}`);
			assert.equal(thrown?.code ?? thrown?.message, undefined, "return a coded refusal, do not throw");
			refused(result);
			assert.deepEqual(snapshot(w), before);
			w.restart();
			refused(await w.exec(OWNER, "test.recoveryProbe", {}));
			assert.deepEqual(snapshot(w), before, "recovery must not finish a refused structure command");
		});
	}
}

for (const family of families) {
	test(`S3 direct ${family} rejects invalid owner input and then applies the exact valid input without a card`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { verb, args } = operations[family];
		const invalid = family === "hire" ? { ...args, persona: { ...artist, org: "absent" } }
			: family === "merge" ? { ...args, into: "absent" } : { ...args, successor: "absent" };
		const before = snapshot(w);
		refused(await f.cmd(verb, invalid));
		assert.deepEqual(snapshot(w), before);
		const result = await f.cmd(verb, args);
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.deepEqual(w.proposals().filter(structural), []);
		if (family === "hire") {
			const stored = row(w, artist.id);
			assert.equal(stored.state, "active");
			for (const [key, value] of Object.entries(artist)) assert.deepEqual(stored[key], value, key);
			assert.ok(fs.readFileSync(charterFile(w, artist.id), "utf8").includes(artist.mission));
		} else {
			const source = args.from ?? args.personaId;
			const successor = args.into ?? args.successor;
			assert.equal(row(w, source).state, "retired");
			assert.deepEqual(row(w, source).successors, [successor]);
			assert.ok(row(w, successor).predecessors.includes(source));
			assert.equal(w.registry().orgs[0].headId, family === "succession" ? successor : HEAD.personaId);
		}
	});
}

for (const family of families) {
	test(`S3 CLI direct ${family} uses the owner's typed values without a proposal`, expected, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { args, cli } = operations[family];
		const argv = cli ?? ["hire", "--org", artist.org, "--id", artist.id, "--name", artist.name,
			"--role", artist.role, "--mission", artist.mission, "--owns", "sketches,review", "--not-owns", "publishing"];
		const { exit, out, err } = await f.cli([...argv, "--json"]);
		assert.equal(exit, 0, err.join("\n"));
		assert.equal(JSON.parse(out[0]).ok, true);
		assert.deepEqual(w.proposals().filter(structural), []);
		if (family === "hire") {
			const saved = row(w, artist.id);
			assert.equal(saved.mission, artist.mission);
			assert.equal(saved.name, artist.name);
			assert.deepEqual(saved.owns, ["sketches", "review"]);
			assert.deepEqual(saved.notOwns, artist.notOwns);
		} else {
			const source = args.from ?? args.personaId;
			const chosen = args.into ?? args.successor;
			assert.equal(row(w, source).state, "retired");
			assert.deepEqual(row(w, source).successors, [chosen]);
			if (family === "succession") assert.equal(w.registry().orgs[0].headId, chosen);
		}
	});
}

const removals = families.filter((family) => family !== "hire");

async function assignedWithoutLaunch(w, assignee) {
	const workId = await order(w);
	await w.ok(SYSTEM, "work.route", { workId });
	await w.ok(HEAD, "work.assign", { workId, assignee });
	assert.equal(w.item(workId).sessionId, null);
	return workId;
}

function noSessionEffects(w) {
	const before = [w.launchCalls, w.stops.length, w.closes.length];
	let stops = 0;
	w.stopThrough = () => { stops += 1; return true; };
	return () => assert.deepEqual([w.launchCalls, w.stops.length, w.closes.length, stops], [...before, 0]);
}

function busy(result, { sessionIds = [], workIds = [] }) {
	refused(result);
	assert.equal(result.code, "busy");
	assert.deepEqual([...result.sessionIds].sort(), [...sessionIds].sort());
	assert.deepEqual([...result.workIds].sort(), [...workIds].sort());
}

function sessionAttempts(w, sessionId, attempts) {
	w.launcher.sessionEvidence = (id) => {
		const seen = id === sessionId ? attempts : [{ attempt: "other-ended", terminal: true }];
		return { ...seen.at(-1), attempts: seen };
	};
}

for (const family of removals) {
	const { verb, args, cli } = operations[family];
	const source = args.from ?? args.personaId;
	const successor = args.into ?? args.successor;

	for (const assignee of [source, successor]) {
		test(`S3' ${family} refuses unfinished ${assignee === source ? "source" : "target"} work without a session`, s3prime, async (t) => {
			const f = await fixture(t);
			const workId = await assignedWithoutLaunch(f.w, assignee);
			const before = snapshot(f.w);
			const checkEffects = noSessionEffects(f.w);
			busy(await f.cmd(verb, args), { workIds: [workId] });
			assert.deepEqual(snapshot(f.w), before);
			checkEffects();
		});
	}

	for (const hasHeartbeat of [true, false]) {
		test(`S3' ${family} refuses ${hasHeartbeat ? "a live session" : "an earlier unproven attempt despite a later exit receipt"} after work ends`, s3prime, async (t) => {
			const f = await fixture(t);
			const { w } = f;
			const { workId, sessionId } = await assigned(w, source, "Closed work with session evidence");
			await w.ok(OWNER, "work.cancel", { workId });
			assert.equal(w.item(workId).state, "cancelled");
			const attempts = [{ attempt: "first-without-exit", terminal: false }];
			if (hasHeartbeat) w.running.add(sessionId);
			else attempts.push({ attempt: "later-with-exit", terminal: true });
			sessionAttempts(w, sessionId, attempts);
			const before = snapshot(w);
			const checkEffects = noSessionEffects(w);
			busy(await f.cmd(verb, args), { sessionIds: [sessionId] });
			assert.deepEqual(snapshot(w), before);
			checkEffects();
		});
	}

	test(`S3' ${family} accepts closed work and proven ended sessions without moving them`, s3prime, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { workId, sessionId } = await assigned(w, source, "Closed work with proven exit");
		await w.ok(OWNER, "work.cancel", { workId });
		sessionAttempts(w, sessionId, [{ attempt: "exited", terminal: true }]);
		const work = w.items();
		const sessionLog = bytes(path.join(w.home, "sessions.jsonl"));
		const checkEffects = noSessionEffects(w);
		assert.equal((await f.cmd(verb, args)).ok, true);
		assert.equal(row(w, source).state, "retired");
		assert.deepEqual(w.items(), work);
		assert.deepEqual(bytes(path.join(w.home, "sessions.jsonl")), sessionLog);
		checkEffects();
	});

	for (const json of [false, true]) {
		test(`S4 ${family} CLI ${json ? "--json" : "text"} reports the HTTP busy details`, s3prime, async (t) => {
			const f = await fixture(t);
			const { workId, sessionId } = await assigned(f.w, source, "Busy with an active order");
			sessionAttempts(f.w, sessionId, [{ attempt: "active", terminal: false }]);
			const before = snapshot(f.w);
			const checkEffects = noSessionEffects(f.w);
			const http = await f.cmd(verb, args);
			busy(http, { sessionIds: [sessionId], workIds: [workId] });
			const result = await f.cli(json ? [...cli, "--json"] : cli);
			assert.equal(result.exit, 1);
			const lines = [...result.out, ...result.err];
			if (json) {
				assert.equal(lines.length, 1, "one JSON refusal record");
				assert.deepEqual(JSON.parse(lines[0]), http);
			} else {
				for (const detail of [http.code, ...http.sessionIds, ...http.workIds]) {
					assert.ok(lines.join("\n").includes(detail), `CLI text includes ${detail}`);
				}
			}
			assert.deepEqual(snapshot(f.w), before);
			checkEffects();
		});
	}
}

function auditFault(w, fault) {
	let deadline;
	let attempts = 0;
	const git = createOrgGit({
		home: w.home,
		setTimer(fn) { deadline = fn; return fn; },
		clearTimer() {},
		spawnImpl(_cmd, args) {
			const child = new EventEmitter();
			child.stdout = new EventEmitter();
			child.kill = () => true;
			queueMicrotask(() => {
				if (!args.includes("commit")) return child.emit("close", args.includes("diff") ? 1 : 0);
				attempts += 1;
				if (fault === "timeout") deadline();
				else child.emit("error", Object.assign(new Error("audit commit denied"), { code: "EACCES" }));
			});
			return child;
		},
	});
	return { git, attempts: () => attempts };
}

for (const family of families) {
	for (const fault of ["denied", "timeout"]) {
		test(`S3' ${family} succeeds with a visible HTTP and CLI audit warning when commit is ${fault}`, s3prime, async (t) => {
			const { verb, args, cli } = operations[family];
			const id = args.from ?? args.personaId ?? artist.id;
			const argv = cli ?? ["hire", "--org", artist.org, "--id", artist.id, "--name", artist.name,
				"--role", artist.role, "--mission", artist.mission, "--owns", "sketches"];
			const diagnostics = [];
			for (const channel of ["HTTP", "CLI JSON", "CLI text"]) {
				const f = await fixture(t);
				const audit = auditFault(f.w, fault);
				f.auditWith(audit.git);
				let output;
				if (channel === "HTTP") {
					const res = await f.call("POST", "/api/org/cmd", { commandId: "audit-fault", verb, args });
					assert.equal(res.status, 200);
					assert.equal(res.json.ok, true);
					output = res.json.warnings;
				} else {
					const json = channel === "CLI JSON";
					const res = await f.cli(json ? [...argv, "--json"] : argv);
					assert.equal(res.exit, 0);
					if (json) {
						const body = JSON.parse(res.out[0]);
						assert.equal(body.ok, true);
						output = body.warnings;
					} else output = [...res.out, ...res.err].join("\n");
				}
				assert.equal(audit.attempts(), 1, `${channel} reached the actual commit step`);
				assert.equal(row(f.w, id).state, family === "hire" ? "active" : "retired");
				diagnostics.push(output);
			}
			const [http, json, text] = diagnostics;
			assert.ok(http?.includes("git_commit_failed"), "HTTP success must include the audit warning");
			assert.deepEqual(json, http);
			assert.match(text, /git_commit_failed/);
		});
	}
}

test("S3' a busy retirement never exposes or replays success while exit is unproven", s3prime, async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const { verb, args } = operations.retire;
	const { workId, sessionId } = await assigned(w, "dev", "Running order during a direct request");
	sessionAttempts(w, sessionId, [{ attempt: "still-running", terminal: false }]);
	const before = snapshot(w);
	const command = { commandId: "observe-retirement", verb, args };
	let entered;
	let release;
	const called = new Promise((resolve) => { entered = resolve; });
	const held = new Promise((resolve) => { release = resolve; });
	w.stopThrough = () => { entered(true); return held; };
	const pending = f.call("POST", "/api/org/cmd", command);
	let observed;
	let replay;
	let calledStop;
	try {
		calledStop = await Promise.race([called, pending.then(() => false)]);
		observed = { state: (await f.get("org/state")).personas.find(({ id }) => id === "dev").state, assignee: w.item(workId).assignee };
		replay = await w.make().execute({ ...command, actor: OWNER });
	} finally {
		release({ ok: false, missingAttemptIds: ["still-running"] });
	}
	const receipt = (await pending).json;
	assert.deepEqual(observed, { state: "active", assignee: "dev" }, "readers must never see tentative retirement");
	assert.notEqual(replay.ok, true, "fresh kernel must never replay an unproved retirement as success");
	assert.equal(calledStop, false, "busy checks do not call the stop seam");
	busy(receipt, { sessionIds: [sessionId], workIds: [workId] });
	busy(replay, { sessionIds: [sessionId], workIds: [workId] });
	assert.deepEqual(snapshot(w), before);
});

async function closedOrder(w, source) {
	const workId = await assignedWithoutLaunch(w, source);
	await w.ok(OWNER, "work.cancel", { workId });
	assert.equal(w.item(workId).state, "cancelled");
	return workId;
}

async function recoverConsistently(f, source, workBefore) {
	f.restart();
	refused(await f.w.exec(OWNER, "test.recoveryProbe", {})); // Serializes behind journal recovery.
	const retired = new Set(f.w.registry().personas.filter(({ state }) => state === "retired").map(({ id }) => id));
	assert.ok(!f.w.items().some((item) => !["done", "cancelled"].includes(item.state) && retired.has(item.assignee)));
	assert.deepEqual(f.w.items(), workBefore, "recovery must not move work to execute a structure command");
	const p = row(f.w, source);
	if (p.state === "retired") {
		assert.deepEqual(p.successors, ["qa"]);
		assert.ok(row(f.w, "qa").predecessors.includes(source));
	}
	return p.state;
}

function ioFault(t, method, predicate) {
	const original = fs[method];
	let hits = 0;
	const mock = t.mock.method(fs, method, (...args) => {
		if (!hits && predicate(...args)) {
			hits += 1;
			throw Object.assign(new Error(`injected EACCES: ${method}`), { code: "EACCES" });
		}
		return original(...args);
	});
	return { hits: () => hits, restore: () => mock.mock.restore() };
}

for (const family of removals) {
	for (const target of ["registry", "successor charter"]) {
		test(`S3' idle ${family} refuses a ${target} write failure and recovers consistently`, s3prime, async (t) => {
			const f = await fixture(t);
			const { w } = f;
			const { verb, args } = operations[family];
			const source = args.from ?? args.personaId;
			await closedOrder(w, source);
			const work = w.items();
			const checkEffects = noSessionEffects(w);
			const file = target === "registry" ? path.join(w.home, "registry.json") : charterFile(w, "qa");
			const fault = failPublication(t, (dest, method) => dest === file && method !== "mkdirSync", "EACCES");
			let receipt;
			try {
				receipt = await f.cmd(verb, args);
			} finally {
				fault.restore();
			}
			assert.ok(fault.hit());
			refused(receipt);
			await recoverConsistently(f, source, work);
			checkEffects();
		});
	}
}

for (const phase of ["cleanup", "rollback"]) {
	test(`S3' retirement ${phase} I/O fault is contained and the journal recovers consistently`, s3prime, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { verb, args } = operations.retire;
		await closedOrder(w, "dev");
		const work = w.items();
		const before = snapshot(w);
		const checkEffects = noSessionEffects(w);
		const registry = path.join(w.home, "registry.json");
		const journal = path.join(w.home, "ledger", "commands-2026-12.jsonl");
		let primary = false;
		let secondary = false;
		const rename = fs.renameSync;
		const faults = phase === "cleanup"
			? ["rmSync", "unlinkSync"].map((method) => ioFault(t, method, (file) => {
				if (secondary || path.relative(w.home, String(file)).startsWith("..") || !String(file).endsWith(".bak")) return false;
				secondary = true;
				return true;
			}))
			: [ioFault(t, "appendFileSync", (file) => {
				if (!primary && file === journal) { primary = true; return true; }
				return false;
			}), { restore: () => renameMock.mock.restore() }];
		const renameMock = phase === "rollback" ? t.mock.method(fs, "renameSync", (src, dst) => {
			if ((!primary && dst === journal) || (primary && !secondary && dst === registry && String(src).endsWith(".bak"))) {
				if (primary) secondary = true;
				else primary = true;
				throw Object.assign(new Error("injected EACCES: renameSync"), { code: "EACCES" });
			}
			return rename(src, dst);
		}) : null;
		let receipt;
		let exception;
		try {
			receipt = await f.cmd(verb, args);
		} catch (error) {
			exception = error;
		} finally {
			for (const fault of faults) fault.restore();
		}
		const state = await recoverConsistently(f, "dev", work);
		assert.equal(exception, undefined, "I/O failure must not escape the command as an exception");
		if (phase === "rollback") assert.equal(primary, true, "force the failed publication that formerly needed rollback");
		// A forward-only journal need not create or remove legacy backup files.
		if (primary || secondary) {
			refused(receipt);
			if (state === "active") assert.deepEqual(snapshot(w), before);
		} else {
			assert.equal(receipt.ok, true);
			assert.equal(state, "retired");
		}
		checkEffects();
	});
}

test("pre-gate: a published hire reports backup cleanup failure as a replayable warning", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const workId = await order(w);
	await w.ok(SYSTEM, "work.route", { workId });
	const { verb, args } = operations.hire;
	const hire = () => f.call("POST", "/api/org/cmd", { commandId: "hire-cleanup", verb, args: { ...args, workId } });
	const fault = ioFault(t, "rmSync", (file) => path.dirname(file).startsWith(w.home) && path.basename(file).endsWith(".bak"));
	let first;
	try {
		first = await hire();
	} finally {
		fault.restore();
	}
	assert.equal(fault.hits(), 1);
	assert.equal(row(w, artist.id).state, "active");
	assert.ok(fs.existsSync(charterFile(w, artist.id)));
	assert.equal(w.dockets().filter(({ kind, personaId }) => kind === "onboard" && personaId === artist.id).length, 1);
	f.restart();
	const replay = await hire();
	assert.deepEqual([first.status, first.json.ok, first.json.warnings, replay.status, replay.json.ok, replay.json.warnings],
		[200, true, ["cleanup_failed"], 200, true, ["cleanup_failed"]]);
	assert.deepEqual(replay, first);
});

for (const phase of ["intent", "receipt"]) {
	test(`pre-gate: restart can append after a torn retirement ${phase} without applying the refused request`, async (t) => {
		const f = await fixture(t);
		const { w } = f;
		const { verb, args } = operations.retire;
		const commandId = `short-${phase}`;
		const journal = path.join(w.home, "ledger", "commands-2026-12.jsonl");
		const retire = () => f.call("POST", "/api/org/cmd", { commandId, verb, args });
		const append = fs.appendFileSync;
		let hit = false;
		const fault = t.mock.method(fs, "appendFileSync", (file, data, ...rest) => {
			if (!hit && file === journal && typeof data === "string" && data.includes(`"commandId":"${commandId}"`) &&
				Object.hasOwn(JSON.parse(data), phase === "intent" ? "intent" : "result")) {
				hit = true;
				append(file, data.slice(0, 32), ...rest);
				throw Object.assign(new Error("short journal write"), { code: "EACCES" });
			}
			return append(file, data, ...rest);
		});
		try {
			assert.equal((await retire()).json.code, "publication_failed");
		} finally {
			fault.mock.restore();
		}
		assert.ok(hit);
		f.restart();
		const replay = await retire();
		const later = await f.cmd(operations.hire.verb, operations.hire.args);
		assert.deepEqual([replay.status, replay.json.code, later.ok], [409, "publication_failed", true], JSON.stringify({ replay, later }));
		assert.equal(row(w, "dev").state, "active");
		assert.equal(w.commandLines().filter(({ commandId: id, result }) => id === commandId && result?.ok).length, 0);
		assert.equal((await f.cmd(verb, args)).ok, true, "a new owner command can still retire the persona");
		assert.equal(row(w, "dev").state, "retired");
	});
}

test("pre-gate: a short successor charter write leaves the original readable and a fresh command replaces it", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const { verb, args } = operations.retire;
	const file = charterFile(w, "qa");
	const original = fs.readFileSync(file, "utf8");
	const memoryId = row(w, "dev").memoryId;
	const retire = () => f.call("POST", "/api/org/cmd", { commandId: "short-charter", verb, args });
	const write = fs.writeFileSync;
	let hit = false;
	const fault = t.mock.method(fs, "writeFileSync", (target, text, ...rest) => {
		if (!hit && (target === file || target === `${file}.tmp`)) {
			hit = true;
			write(target, text.slice(0, 32), ...rest);
			throw Object.assign(new Error("short charter write"), { code: "EACCES" });
		}
		return write(target, text, ...rest);
	});
	try {
		assert.equal((await retire()).json.code, "publication_failed");
	} finally {
		fault.mock.restore();
	}
	assert.ok(hit);
	const afterFault = fs.readFileSync(file, "utf8");
	f.restart();
	assert.equal((await retire()).json.code, "publication_failed");
	assert.equal(fs.readFileSync(file, "utf8"), original);
	assert.equal((await f.cmd(verb, args)).ok, true);
	const recovered = fs.readFileSync(file, "utf8");
	assert.deepEqual([afterFault === original, recovered.includes(memoryId), recovered.length > 32], [true, true, true]);
	assert.equal(row(w, "dev").state, "retired");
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

test("gate 11: refused idle retirement restores the charter and is never applied by restart", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const before = snapshot(w);
	const registry = path.join(w.home, "registry.json");
	const { verb, args } = operations.retire;
	const retire = () => f.call("POST", "/api/org/cmd", { commandId: "refused-retirement", verb, args });
	const fault = ioFault(t, "renameSync", (_from, to) => to === registry);
	let refusal;
	try {
		refusal = await retire();
	} finally {
		fault.restore();
	}
	assert.equal(fault.hits(), 1);
	assert.equal(refusal.json.code, "publication_failed");
	const after = snapshot(w);
	f.restart();
	assert.equal((await f.cmd("kernel.pause", {})).ok, true);
	assert.deepEqual({ after, restarted: snapshot(w), replay: await retire() }, { after: before, restarted: before, replay: refusal });
});

test("gate 11: direct hire replaces generated facts without overwriting authored charter text", async (t) => {
	const f = await fixture(t);
	const { w } = f;
	const file = charterFile(w, artist.id);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const preserved = "# Owner's handling rules\n\nKeep these instructions.\n";
	fs.writeFileSync(file, preserved);
	const { verb, args } = operations.hire;
	assert.equal((await f.cmd(verb, args)).ok, true);
	assert.ok(fs.readFileSync(file, "utf8").startsWith(preserved));
	assert.match(fs.readFileSync(file, "utf8"), /Draw exactly this brief/);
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
