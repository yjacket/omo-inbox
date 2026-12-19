import { spawn } from "node:child_process";

const TERMINAL_RE = /^[A-Za-z0-9_:.-]{1,120}$/;
// herdr numbers workspaces and panes in readable base32 (w1, wM, p1, pA).
const PANE_RE = /^w[0-9A-Za-z]{1,13}:p[0-9A-Za-z]{1,13}$/;

function defaultIsAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function defaultWait(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function closeTabAfterExit({ pid, terminal, orcaPath, ...waiting }) {
	if (typeof terminal !== "string" || !TERMINAL_RE.test(terminal)) return "bad_terminal";
	return runAfterExit(pid, orcaPath, ["terminal", "close", "--terminal", terminal, "--tab", "--json"], waiting);
}

/** A herdr pane: the herdr CLI reaches the pane's own server through the pane's environment. */
export async function closePaneAfterExit({ pid, pane, herdrPath, ...waiting }) {
	if (typeof pane !== "string" || !PANE_RE.test(pane)) return "bad_pane";
	return runAfterExit(pid, herdrPath, ["pane", "close", pane], waiting);
}

async function runAfterExit(pid, cmd, args, { isAlive = defaultIsAlive, wait = defaultWait, spawnImpl = spawn, intervalMs = 200, maxWaitMs = 30000 }) {
	let waited = 0;
	while (isAlive(pid)) {
		if (waited >= maxWaitMs) return "timeout";
		await wait(intervalMs);
		waited += intervalMs;
	}
	return new Promise((resolve) => {
		let child;
		let settled = false;
		const finish = (value) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		try {
			child = spawnImpl(cmd, args, { windowsHide: true, stdio: "ignore" });
		} catch {
			return finish("failed");
		}
		child.on("error", () => finish("failed"));
		child.on("close", (code) => finish(code === 0 ? "closed" : "failed"));
	});
}
