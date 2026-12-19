#!/usr/bin/env node
import { writeJsonIfChanged } from "../src/org/store.mjs";
import { orcaPathFor, pathExists } from "../src/reopen.mjs";
import { closeTabAfterExit } from "../src/tabclose.mjs";

function parseArgs(argv) {
	const options = { pid: null, terminal: null, receipt: null };
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--pid") options.pid = argv[++index];
		else if (arg === "--terminal") options.terminal = argv[++index];
		else if (arg === "--receipt") options.receipt = argv[++index];
	}
	return options;
}

const options = parseArgs(process.argv.slice(2));
const pid = Number(options.pid);
let result;
if (!Number.isInteger(pid) || pid <= 0 || typeof options.terminal !== "string") result = "bad_args";
else {
	const orcaPath = orcaPathFor(process.env, pathExists);
	result = orcaPath ? await closeTabAfterExit({ pid, terminal: options.terminal, orcaPath }) : "no_orca";
}
// This helper runs detached with no output, so the receipt is where a close that did not happen is seen. A closed tab
// takes this helper with it, so a successful close leaves no receipt: the tab is gone.
if (result !== "closed" && typeof options.receipt === "string") writeJsonIfChanged(options.receipt, { result });
process.exitCode = result === "closed" ? 0 : 1;
