import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { orgPaths } from "./org/paths.mjs";

const AUTHOR = ["-c", "user.name=omo-org", "-c", "user.email=omo-org@localhost"];
const COMMAND_TIMEOUT_MS = 3000;

// Anchored at the root, so an organization whose id equals a record folder keeps its definition files tracked.
function ignoreText(home) {
	const paths = orgPaths(home);
	const folders = ["ledger", "drafts", "dockets", "proposals", "reminders", "topics", "telemetry", "imports"];
	// The owner's profile is tracked; the rest of office/owner and the start-up state are records.
	const files = ["calendar", "auditLast", "sessions", "paused", "startup", "sources", "observe", "observeState", "routine", "duty", "weekplan"];
	const line = (key) => `/${path.relative(home, paths[key]).replaceAll("\\", "/")}`;
	return [...folders.map((key) => `${line(key)}/`), ...files.map(line)].join("\n") + "\n";
}

export function createOrgGit({ home, spawnImpl = spawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
	// The explicit git dir keeps a missing or inherited GIT_DIR from reaching a repository around the org home.
	const base = ["--git-dir", path.join(home, ".git"), "--work-tree", home];
	// A path such as `:/` is a file name, never pathspec magic that reaches other files.
	const env = { ...process.env, GIT_LITERAL_PATHSPECS: "1" };

	function run(args) {
		return new Promise((resolve) => {
			let out = "";
			let timer;
			let settled = false;
			const finish = (result) => {
				if (settled) return;
				settled = true;
				clearTimer(timer);
				resolve(result);
			};
			const unavailable = () => finish({ ok: false, code: "git_unavailable" });
			let child;
			try {
				child = spawnImpl("git", [...base, ...args], { cwd: home, env, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
			} catch {
				unavailable();
				return;
			}
			child.stdout.on("data", (chunk) => { out += chunk; });
			child.on("error", unavailable);
			child.on("close", (status) => finish(status === 0 ? { ok: true, out: out.trim() } : { ok: false, code: "git_failed", status }));
			timer = setTimer(() => {
				finish({ ok: false, code: "git_timeout" });
				child.kill();
			}, COMMAND_TIMEOUT_MS);
		});
	}

	const refused = ({ code }) => ({ ok: false, code });

	/**
	 * Writes the ignore file when it differs. A home an older version made gets the lines of the newer records, and
	 * lines the owner added stay, after ours.
	 */
	function ignore() {
		if (!fs.existsSync(path.join(home, ".git"))) return false;
		const file = orgPaths(home).gitignore;
		const ours = ignoreText(home);
		const had = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
		const known = new Set(ours.split("\n"));
		const added = had.split(/\r?\n/).filter((line) => line.trim() && !known.has(line));
		const text = ours + added.map((line) => `${line}\n`).join("");
		if (had === text) return false;
		fs.writeFileSync(file, text);
		return true;
	}

	return {
		async init() {
			fs.mkdirSync(home, { recursive: true });
			const made = await run(["init", "--quiet"]);
			if (!made.ok) return refused(made);
			ignore();
			return { ok: true, sha: null };
		},
		ignore,
		async commit(message, paths) {
			// An empty path list would make git take everything that is staged.
			if (!paths.length) return { ok: true, sha: null };
			const added = await run(["add", "--", ...paths]);
			if (!added.ok) return refused(added);
			const diff = await run(["diff", "--cached", "--quiet", "--", ...paths]);
			if (diff.ok) return { ok: true, sha: null };
			if (diff.status !== 1) return refused(diff);
			const committed = await run([...AUTHOR, "commit", "--quiet", "-m", message, "--", ...paths]);
			if (!committed.ok) return refused(committed);
			const head = await run(["rev-parse", "HEAD"]);
			return head.ok ? { ok: true, sha: head.out } : refused(head);
		},
	};
}
