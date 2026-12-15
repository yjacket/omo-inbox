import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createOrgGit } from "../src/org-git.mjs";
import { rollback } from "../src/org/improve.mjs";
import { orgPaths } from "../src/org/paths.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { appendJsonl, readJson, writeJsonIfChanged } from "../src/org/store.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

async function setup(t) {
	const tmp = makeTmpHome("org-git-");
	t.after(tmp.cleanup);
	const home = path.join(tmp.home, "org");
	const git = createOrgGit({ home });
	assert.deepEqual(await git.init(), { ok: true, sha: null });
	const run = (...args) => execFileSync("git", ["-C", home, ...args], { encoding: "utf8" }).trim();
	const put = (relative, text) => {
		const file = path.join(home, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	};
	return { home, git, run, put, paths: orgPaths(home) };
}

test("init leaves only definition files for git to see", async (t) => {
	const { run, put, paths } = await setup(t);
	assert.ok(fs.existsSync(paths.gitignore));
	const records = ["ledger/work/w-1.json", "drafts/d-1.json", "dockets/k-1.json", "proposals/p-1.json", "reminders/r.json",
		"topics/events.jsonl", "telemetry/2026-12.jsonl", "imports/dev.json", "calendar.json", "audit-last.json", "sessions.jsonl", "paused"];
	const definitions = ["registry.json", "policy.json", "voice.md", "AGENTS.md", "office/chief/AGENTS.md", "dev/goals.json", "drafts-team/AGENTS.md", "dev/topics/AGENTS.md", "improve/state.json"];
	for (const file of [...records, ...definitions]) put(file, "x\n");
	const seen = run("status", "--porcelain", "--untracked-files=all").split("\n").map((line) => line.slice(3));
	assert.deepEqual(seen.sort(), [".gitignore", ...definitions].sort());
});

test("a new home ignores the seven untracked owner files and can commit the owner profile", async (t) => {
	const { git, run, put, paths } = await setup(t);
	const ignored = ["/office/startup.json", "/office/owner/sources.json", "/office/owner/observe.json", "/office/owner/observe-state.json",
		"/office/owner/routine.json", "/office/owner/duty.json", "/office/owner/weekplan.json"];
	const lines = fs.readFileSync(paths.gitignore, "utf8").split("\n");
	for (const line of ignored) assert.ok(lines.includes(line), line);
	assert.ok(!lines.some((line) => line.includes("profile")));
	for (const line of ignored) put(line.slice(1), "{}\n");
	put("office/owner/profile.json", "{}\n");
	assert.deepEqual(run("status", "--porcelain", "--untracked-files=all").split("\n").map((entry) => entry.slice(3)).sort(),
		[".gitignore", "office/owner/profile.json"]);
	const done = await git.commit("owner profile", ["office/owner/profile.json"]);
	assert.equal(done.ok, true);
	assert.equal(run("show", "--name-only", "--format=", "HEAD"), "office/owner/profile.json");
});

test("ignore brings the ignore file of an older home up to date once, and does nothing without a repository", async (t) => {
	const { git, run, put, paths } = await setup(t);
	const fresh = fs.readFileSync(paths.gitignore, "utf8");
	// The file as an older version wrote it: no line for the owner's records.
	fs.writeFileSync(paths.gitignore, "/ledger/\n/paused\n");
	put("office/owner/sources.json", "{}");
	assert.match(run("status", "--porcelain", "--untracked-files=all"), /sources\.json/);
	assert.equal(git.ignore(), true);
	assert.equal(fs.readFileSync(paths.gitignore, "utf8"), fresh);
	assert.doesNotMatch(run("status", "--porcelain", "--untracked-files=all"), /sources\.json/);
	assert.equal(git.ignore(), false);
	const bare = makeTmpHome("org-git-none-");
	t.after(bare.cleanup);
	assert.equal(createOrgGit({ home: path.join(bare.home, "org") }).ignore(), false);
	assert.equal(fs.existsSync(path.join(bare.home, "org", ".gitignore")), false);
});

test("ignore keeps the lines the owner added to the ignore file, after its own", async (t) => {
	const { git, paths } = await setup(t);
	const fresh = fs.readFileSync(paths.gitignore, "utf8");
	fs.writeFileSync(paths.gitignore, "/ledger/\n/notes/\n\n*.bak\n");
	assert.equal(git.ignore(), true);
	assert.equal(fs.readFileSync(paths.gitignore, "utf8"), `${fresh}/notes/\n*.bak\n`);
	assert.equal(git.ignore(), false);
});

test("a commit holds only the named paths, and no change gives no commit", async (t) => {
	const { git, run, put } = await setup(t);
	put("policy.json", "{}\n");
	put("voice.md", "voice\n");
	put("ledger/work/w-1.json", "{}\n");
	put("ledger/events-2026-12.jsonl", "{}\n");
	run("add", "voice.md");
	const done = await git.commit("policy", ["policy.json"]);
	assert.equal(done.ok, true);
	assert.equal(done.sha, run("rev-parse", "HEAD"));
	assert.equal(run("show", "--name-only", "--format=", "HEAD"), "policy.json");
	assert.equal(run("log", "-1", "--format=%an <%ae> %cn"), "omo-org <omo-org@localhost> omo-org");
	assert.deepEqual(await git.commit("again", ["policy.json"]), { ok: true, sha: null });
	assert.deepEqual(await git.commit("nothing", []), { ok: true, sha: null });
	assert.equal(run("rev-list", "--count", "HEAD"), "1");
});

test("a path that looks like pathspec magic is only a file name", async (t) => {
	const { git, run, put } = await setup(t);
	put("policy.json", "{}\n");
	put("voice.md", "voice\n");
	assert.equal((await git.commit("created", ["policy.json", "voice.md"])).ok, true);
	put("policy.json", "{\"a\":1}\n");
	put("voice.md", "changed\n");
	assert.deepEqual(await git.commit("magic", [":/"]), { ok: false, code: "git_failed" });
	assert.equal(run("rev-list", "--count", "HEAD"), "1");
});

test("a git that fails or cannot start answers with a code", async (t) => {
	const { git, home } = await setup(t);
	assert.deepEqual(await git.commit("missing", ["nope.json"]), { ok: false, code: "git_failed" });
	const spawnImpl = () => {
		const child = new EventEmitter();
		child.stdout = new EventEmitter();
		queueMicrotask(() => child.emit("error", new Error("ENOENT")));
		return child;
	};
	assert.deepEqual(await createOrgGit({ home, spawnImpl }).init(), { ok: false, code: "git_unavailable" });
});

test("a stuck definitions git subprocess is killed and returns a coded result at the injected deadline", async (t) => {
	const tmp = makeTmpHome("org-git-timeout-");
	t.after(tmp.cleanup);
	const child = new EventEmitter();
	child.stdout = new EventEmitter();
	let fire;
	let killed = 0;
	child.kill = () => { killed += 1; };
	const git = createOrgGit({
		home: tmp.home,
		spawnImpl: () => child,
		setTimer(fn, ms) {
			assert.equal(ms, 3000);
			fire = fn;
			return 1;
		},
		clearTimer(id) { assert.equal(id, 1); },
	});
	const pending = git.commit("retire dev", ["registry.json"]);
	assert.equal(typeof fire, "function", "git must arm its deadline before awaiting the process");
	fire();
	assert.deepEqual(await pending, { ok: false, code: "git_timeout" });
	assert.equal(killed, 1);
});

test("rollback restores one policy key and leaves later records as they are", async (t) => {
	const { home, git, run, put, paths } = await setup(t);
	const read = (relative, fallback) => readJson(path.join(home, relative), fallback);
	const write = (relative, value) => writeJsonIfChanged(path.join(home, relative), value);
	const before = DEFAULT_POLICY.nudge.minGapMin;
	const policy = structuredClone(DEFAULT_POLICY);
	write("policy.json", policy);
	await git.commit("created", ["policy.json", ".gitignore"]);
	policy.nudge.minGapMin = before + 15;
	write("policy.json", policy);
	const changed = await git.commit("improve cycle 1", ["policy.json"]);
	assert.equal(changed.ok, true);

	put("ledger/work/w-1.json", "{\"id\":\"w-1\"}\n");
	appendJsonl(paths.eventsFile("2026-12"), { workId: "w-1", type: "created" });
	policy.nudge.maxPerDay += 1;
	write("policy.json", policy);
	const files = [paths.workFile("w-1"), paths.eventsFile("2026-12")];
	const bytes = files.map((file) => fs.readFileSync(file));
	const commits = Number(run("rev-list", "--count", "HEAD"));

	const cycle = { target: "policy.nudge.minGapMin", before, after: before + 15, commit: changed.sha };
	const result = await rollback(cycle, { read, write, git });
	assert.equal(result.result, "rolled_back");
	assert.equal(result.commit, run("rev-parse", "HEAD"));
	assert.deepEqual(files.map((file) => fs.readFileSync(file)), bytes);
	assert.deepEqual(read("policy.json"), { ...policy, nudge: { ...policy.nudge, minGapMin: before } });
	assert.equal(Number(run("rev-list", "--count", "HEAD")), commits + 1);
});
