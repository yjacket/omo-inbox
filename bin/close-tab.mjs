#!/usr/bin/env node
import { writeJsonIfChanged } from "../src/org/store.mjs";
import { findExecutable, orcaPathFor, pathExists } from "../src/reopen.mjs";
import { closePaneAfterExit, closeTabAfterExit } from "../src/tabclose.mjs";

function parseArgs(argv) {
	const options = { pid: null, terminal: null, herdr: null, receipt: null };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--pid") options.pid = argv[++index];
		else if (arg === "--terminal") options.terminal = argv[++index];
		else if (arg === "--herdr") options.herdr = argv[++index];
		else if (arg === "--receipt") options.receipt = argv[++index];
	}
	return options;
}

async function close(pid, { terminal, herdr }) {
	if (typeof herdr === "string") {
		const herdrPath = findExecutable(["herdr.exe", "herdr"], process.env, pathExists);
		return herdrPath ? closePaneAfterExit({ pid, pane: herdr, herdrPath }) : "no_herdr";
	}
	if (typeof terminal !== "string") return "bad_args";
	const orcaPath = orcaPathFor(process.env, pathExists);
	return orcaPath ? closeTabAfterExit({ pid, terminal, orcaPath }) : "no_orca";
}

const options = parseArgs(process.argv.slice(2));
const pid = Number(options.pid);
const result = Number.isInteger(pid) && pid > 0 ? await close(pid, options) : "bad_args";
// This helper runs detached with no output, so the receipt is where a close that did not happen is seen. A closed tab
// or pane takes this helper with it, so a successful close leaves no receipt: the tab or pane is gone.
if (result !== "closed" && typeof options.receipt === "string") writeJsonIfChanged(options.receipt, { result });
process.exitCode = result === "closed" ? 0 : 1;
