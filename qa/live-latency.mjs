// Measures the kept-alive voice brain against the real model through the installed omo (contract G2 section C).
// Run by hand: node qa/live-latency.mjs [model]
// 11 short turns; the first one starts the child and is left out of the median. Exits 0 when the median is <= 2500 ms.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createBrain } from "../src/org-brain.mjs";

const MODEL = process.argv[2] ?? "chatgpt-subscription/gpt-6-luna-fast";
const LIMIT_MS = 2500;
const SYSTEM = "너는 소유자의 총괄비서다. 한국어로 한 문장만 짧게 답한다.";
const QUESTIONS = ["안녕?", "오늘 기분 어때?", "1 더하기 1은?", "하늘은 무슨 색이야?", "물은 몇 도에서 끓어?", "한 주는 며칠이야?", "고양이는 다리가 몇 개야?", "서울은 어느 나라 수도야?", "3 곱하기 4는?", "봄 다음 계절은?", "고마워."];

let proc = null;
const brain = createBrain({
	env: process.env,
	exists: fs.existsSync,
	spawnImpl: (...args) => {
		proc = spawn(...args);
		return proc;
	},
});

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// On Windows an installed shim can start the real engine as its own child; that one must stop too.
function descendants(pid) {
	if (process.platform !== "win32") return [];
	const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { $_.ProcessId }`], { encoding: "utf8", windowsHide: true });
	return out.split(/\s+/).filter(Boolean).map(Number);
}

const warmMs = [];
let failed = false;
let pid = null;
let below = [];
for (const [index, question] of QUESTIONS.entries()) {
	const result = await brain.ask({ systemPrompt: SYSTEM, prompt: question, model: MODEL, thinking: "off", timeoutMs: 60000 });
	if (index === 0) {
		pid = proc?.pid ?? null;
		below = pid ? descendants(pid) : [];
		console.log(`child pid ${pid}${below.length ? ` (its children ${below.join(", ")})` : ""}`);
	}
	if (!result.ok) {
		console.log(`turn ${index + 1} failed ${result.code}`);
		failed = true;
		break;
	}
	console.log(`turn ${index + 1} ${result.ms} ms warm=${result.warm} ${JSON.stringify(result.text)}`);
	if (index > 0) warmMs.push(result.ms);
}

const exited = proc && proc.exitCode === null && proc.signalCode === null ? new Promise((resolve) => proc.once("exit", resolve)) : Promise.resolve();
brain.close();
await exited;
// The engine under a shim sees its stdin close and exits on its own a moment later; wait up to 10 s for each pid.
const closedAt = Date.now();
for (const [label, each] of [["pid", pid], ...below.map((extra) => ["child pid", extra])]) {
	if (!each) continue;
	while (alive(each) && Date.now() - closedAt < 10000) await new Promise((resolve) => setTimeout(resolve, 100));
	if (alive(each)) failed = true;
	console.log(`after close: ${label} ${each} ${alive(each) ? "STILL RUNNING after 10 s" : `gone (${Date.now() - closedAt} ms)`}`);
}

if (failed || warmMs.length === 0) process.exit(1);
const sorted = [...warmMs].sort((a, b) => a - b);
const middle = sorted.length / 2;
const median = Math.round(sorted.length % 2 ? sorted[Math.floor(middle)] : (sorted[middle - 1] + sorted[middle]) / 2);
console.log(`median ${median} ms over ${warmMs.length} warm turns`);
process.exit(median <= LIMIT_MS ? 0 : 1);
