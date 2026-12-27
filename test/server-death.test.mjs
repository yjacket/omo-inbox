import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { FATAL_REPORT, notePreviousEnd } from "../src/server.mjs";
import { SERVER_NODE_ARGS } from "../src/launch.mjs";

const SERVER = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "server.mjs")).href;

// #66: the server runs hidden with stdio ignored, so the only reason a death can leave is one the process writes itself.
async function runChild(home, body, nodeArgs = []) {
	const script = path.join(home, "child.mjs");
	fs.writeFileSync(script, `import { armDeathLog } from ${JSON.stringify(SERVER)};\narmDeathLog(process.argv[2]);\n${body}\n`);
	const child = spawn(process.execPath, [...nodeArgs, script, path.join(home, "logs")], { stdio: "ignore", windowsHide: true });
	const [code] = await once(child, "exit");
	return { pid: child.pid, code };
}

const readLog = (home) => fs.readFileSync(path.join(home, "logs", "server.log"), "utf8");

test("an exit writes its code to server.log", async () => {
	const tmp = makeTmpHome();
	try {
		const { pid, code } = await runChild(tmp.home, "process.exit(7);");
		assert.equal(code, 7);
		assert.match(readLog(tmp.home), new RegExp(`server pid ${pid} exit code 7\\n`));
	} finally {
		tmp.cleanup();
	}
});

test("running out of heap leaves Node's report, and the next start names the death in server.log", async () => {
	const tmp = makeTmpHome();
	try {
		const before = Date.now();
		const { pid, code } = await runChild(tmp.home, "const keep = [];\nfor (;;) keep.push(Array.from({ length: 10000 }, (_, i) => ({ i })));", [...SERVER_NODE_ARGS, "--max-old-space-size=16"]);
		assert.notEqual(code, 0);
		const reportFile = path.join(tmp.home, "logs", FATAL_REPORT);
		const report = JSON.parse(fs.readFileSync(reportFile, "utf8"));
		assert.equal(report.header.processId, pid);
		assert.match(report.header.event, /heap out of memory/);
		assert.equal(report.environmentVariables, undefined, "the report leaves the environment out");
		assert.equal(report.header.networkInterfaces, undefined, "and the network interfaces");
		assert.doesNotMatch(fs.existsSync(path.join(tmp.home, "logs", "server.log")) ? readLog(tmp.home) : "", /exit code/, "a fatal error ends the process before any exit handler runs");
		notePreviousEnd({ home: tmp.home, logsDir: path.join(tmp.home, "logs"), isAlive: () => false });
		const died = readLog(tmp.home).match(new RegExp(`server pid ${pid} died at (\\S+): .*heap out of memory \\(heap \\d+ MB of \\d+ MB; logs/fatal-report\\.prev\\.json\\)\\n`));
		assert.ok(died, readLog(tmp.home));
		const diedMs = Date.parse(died[1]);
		assert.ok(died[1].endsWith("Z") && diedMs >= before - 1000 && diedMs <= Date.now(), `the death time is UTC: ${died[1]}`);
		assert.equal(fs.existsSync(reportFile), false);
		assert.equal(JSON.parse(fs.readFileSync(path.join(tmp.home, "logs", "fatal-report.prev.json"), "utf8")).header.processId, pid);
	} finally {
		tmp.cleanup();
	}
});

test("a server.json server that is gone without an exit or died line is named once at the next start", () => {
	const tmp = makeTmpHome();
	try {
		const logsDir = path.join(tmp.home, "logs");
		fs.mkdirSync(logsDir);
		const serverJson = (pid) => fs.writeFileSync(path.join(tmp.home, "server.json"), JSON.stringify({ v: 1, name: "omo-inbox", port: 4387, pid, started: "2026-12-27T16:24:11.641Z" }));
		fs.writeFileSync(path.join(logsDir, "server.log"), "2026-12-27T16:20:00.000Z server pid 111 exit code 0\n");
		serverJson(111);
		notePreviousEnd({ home: tmp.home, logsDir, isAlive: () => false });
		serverJson(222);
		notePreviousEnd({ home: tmp.home, logsDir, isAlive: () => true });
		assert.equal(readLog(tmp.home).split("\n").filter(Boolean).length, 1, "an exit line or a live pid needs no other line");
		serverJson(333);
		notePreviousEnd({ home: tmp.home, logsDir, isAlive: () => false });
		assert.match(readLog(tmp.home), /server pid 333 \(listening since 2026-12-27T16:24:11\.641Z\) ended without a line: killed, or crashed outside JavaScript\n$/);
		notePreviousEnd({ home: tmp.home, logsDir, isAlive: () => false });
		assert.equal(readLog(tmp.home).split("\n").filter(Boolean).length, 2, "said once, not at every start");
	} finally {
		tmp.cleanup();
	}
});
