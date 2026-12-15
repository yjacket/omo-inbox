import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSessionFacts } from "../src/org-http.mjs";
import { activate, DEV, HEAD, order, report, setup } from "./helpers/org-world.mjs";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const line = (record) => `${JSON.stringify(record)}\n`;

test("/ops status follows the process first, then the work item, and drops what is old and stopped", async () => {
	const w = await setup();
	const workId = await order(w);
	const sessionId = await activate(w, workId);
	const rows = () => w.kernel.query.sessions({ sinceMs: DAY });
	const status = async () => (await rows()).find((entry) => entry.sessionId === sessionId)?.status;

	const row = (await rows()).find((entry) => entry.sessionId === sessionId);
	assert.equal(Number.isFinite(row.launchedAt), true);
	assert.deepEqual({ ...row, launchedAt: 0 }, {
		sessionId, personaId: "dev", personaName: "개발자", org: "vlay", orgName: "브이레이", launchedAt: 0,
		workId, docketId: null, docketKind: null, title: "README 고치기", status: "running",
	});
	const route = (await rows()).find((entry) => entry.docketKind === "route");
	assert.deepEqual([route.personaId, route.workId, route.title], ["vlay-head", null, "README 고치기"]);

	w.running.delete(sessionId);
	assert.equal(await status(), "stopped");
	await w.ok(DEV, "work.progress", { workId, text: "빌드를 기다립니다", nextCheck: w.clock + HOUR });
	assert.equal(await status(), "waiting");
	w.clock += 2 * HOUR;
	assert.equal(await status(), "stopped");
	await w.ok(DEV, "work.report", { workId, report: report(["오타 없음"]) });
	assert.equal(await status(), "waiting");
	await w.ok(HEAD, "work.check", { workId, accept: true });
	assert.equal(await status(), "done");
	w.running.clear();
	assert.equal((await rows()).find((entry) => entry.docketKind === "route").status, "done");

	w.clock += 2 * DAY;
	assert.equal(await status(), undefined);
});

test("/ops ties a worktree to a session only by a folder that runs in it or a file written there", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "ops-facts-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const agentDir = path.join(root, "agent");
	const orgDir = path.join(root, "org");
	const cwd = path.join(orgDir, "vlay", "dev");
	const repo = path.join(root, "repos", "app");
	const feature = path.join(root, "repos", "app-wt-x");
	const review = path.join(root, "repos", "app-wt-review");
	const sid = "11111111-1111-4111-8111-111111111111";
	const child = "22222222-2222-4222-8222-222222222222";
	const gone = "33333333-3333-4333-8333-333333333333";

	const sessions = path.join(agentDir, "sessions", "--vlay-dev--");
	fs.mkdirSync(sessions, { recursive: true });
	fs.writeFileSync(path.join(sessions, `2026-12-15T00-00-00-000Z_${sid}.jsonl`), [
		line({ type: "session", id: sid, cwd }),
		line({ type: "session_info", name: "개발자 README" }),
		line({ type: "message", message: { role: "assistant", content: [
			{ type: "toolCall", name: "read", arguments: { path: path.join(repo, "README.md") } },
			{ type: "toolCall", name: "edit", arguments: { path: path.join(feature, "README.md") } },
		] } }),
	].join(""));
	const tasks = path.join(cwd, ".omo", "senpi-task", "tasks");
	fs.mkdirSync(tasks, { recursive: true });
	fs.writeFileSync(path.join(tasks, "st_a.json"), JSON.stringify({
		task_id: "st_a", status: "completed", parent_session_id: sid, child_session_id: child, task_summary: "README 검토",
		created_at: "2026-12-15T00:01:00.000Z", spawn_spec: JSON.stringify({ version: 1, cwd: review }),
	}));
	fs.writeFileSync(path.join(tasks, "st_b.json"), JSON.stringify({
		task_id: "st_b", status: "running", parent_session_id: child, child_session_id: null, name: "seek", created_at: "2026-12-15T00:02:00.000Z",
	}));

	const asked = [];
	const runGit = async (args) => {
		asked.push(args[1]);
		if (args.includes("worktree")) {
			return { code: 0, stdout: `worktree ${repo}\nHEAD aaa\nbranch refs/heads/main\n\nworktree ${feature}\nHEAD bbb\nbranch refs/heads/feat/x\n\nworktree ${review}\nHEAD ccc\ndetached\n\n` };
		}
		return { code: 0, stdout: "git@github.com:acme/app.git\n" };
	};
	const facts = createSessionFacts({ agentDir, orgDir, runGit });
	const out = await facts([{ sessionId: sid, status: "running" }, { sessionId: gone, status: "stopped" }]);

	assert.deepEqual(out.sessions, [
		{
			sessionId: sid, status: "running", name: "개발자 README", cwd, worktrees: [{ path: feature, via: "edit" }],
			children: [{
				taskId: "st_a", sessionId: child, title: "README 검토", status: "done", cwd: review, worktrees: [{ path: review, via: "cwd" }],
				children: [{ taskId: "st_b", sessionId: null, title: "seek", status: "running", cwd: null, worktrees: [], children: [] }],
			}],
		},
		{ sessionId: gone, status: "stopped", name: null, cwd: null, worktrees: [], children: null },
	]);
	assert.deepEqual(out.worktrees, [
		{ path: repo, repo: "acme/app", branch: "main", main: true, url: "https://github.com/acme/app/tree/main", sessions: [] },
		{ path: feature, repo: "acme/app", branch: "feat/x", main: false, url: "https://github.com/acme/app/tree/feat/x", sessions: [sid] },
		{ path: review, repo: "acme/app", branch: null, main: false, url: "https://github.com/acme/app", sessions: [sid] },
	]);
	assert.deepEqual([...new Set(asked)], [review]);
});
