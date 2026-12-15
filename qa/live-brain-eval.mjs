// Checks the /live voice brain against the real model through the installed omo (checklist row F16).
// Run by hand: node qa/live-brain-eval.mjs [model id] [--verbose]
// Builds a temp organization and holds three talks. In each a paid start fails with 402 so the talk falls back, then
// 10 owner lines go through live.turn and each answer is checked. Every answer must be the brain's own JSON reply,
// even though live.mjs can also speak plain prose. The engine runs in the temp directory, so a file it writes (a
// generated image) is counted there. Exits 0 when all 30 answers pass, the median wall time of the 30 turns is
// <= 2500 ms, the engine wrote no file and no child process is left. Thirty turns, because the median of ten moves
// by several hundred milliseconds from run to run with the provider's load.
// --verbose prints the prompt (facts block, resume block, owner line) and the raw reply of every model call.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { speakable } from "../src/brief.mjs";
import { createLive } from "../src/live.mjs";
import { createBrain } from "../src/org-brain.mjs";
import { createOrgModel } from "../src/org-model.mjs";
import { renderVoice } from "../src/org/charter.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { seedPersona } from "../test/helpers/org-persona.mjs";
import { world } from "../test/helpers/org-world.mjs";

const args = process.argv.slice(2);
const VERBOSE = args.includes("--verbose");
const MODEL = args.find((arg) => !arg.startsWith("--")) ?? null;
const LIMIT_MS = 2500;
const CONVS = ["eval-1", "eval-2", "eval-3"];
const OPENAI_SESSIONS_URL = "https://api.openai.com/v1/live/sessions";

// --- the organization ---------------------------------------------------------

const CHIEF = "한결";
const HEADS = [
	{ id: "app", name: "앱팀", head: { id: "app-head", name: "서준" } },
	{ id: "mkt", name: "마케팅팀", head: { id: "mkt-head", name: "하윤" } },
];
const ROLES = [
	{ id: "app-ui", org: "app", name: "민지", role: "designer", mission: "앱 화면을 그립니다", owns: ["앱 화면"] },
	{ id: "app-api", org: "app", name: "도윤", role: "developer", mission: "서버 API를 만듭니다", owns: ["서버"] },
	{ id: "mkt-copy", org: "mkt", name: "수아", role: "writer", mission: "광고 문구를 씁니다", owns: ["광고 문구"] },
];
const RETIRED = { id: "app-old", org: "app", name: "태오", role: "tester", mission: "앱을 검수했습니다", owns: ["검수"], state: "retired" };
const ACTIVE_NAMES = [...HEADS.map((org) => org.head.name), ...ROLES.map((role) => role.name)];

const w = world();
const home = path.dirname(w.home);
const made = await w.kernel.init({ chief: { id: "chief", name: CHIEF }, orgs: HEADS, paused: false });
assert.equal(made.ok, true, `org init: ${made.code}`);
for (const role of [...ROLES, RETIRED]) seedPersona(w.home, role);
const roster = await w.kernel.query.state();
assert.deepEqual(roster.personas.map((persona) => persona.name).sort(), [CHIEF, ...ACTIVE_NAMES].sort(), "the kernel roster");
assert.equal(roster.paused, false);

// --- the real brain, wrapped ----------------------------------------------------

// The engine inherits this working directory; anything it writes stays in the temp home.
const startDir = process.cwd();
const runDir = path.join(home, "run");
fs.mkdirSync(runDir, { recursive: true });
process.chdir(runDir);

const procs = [];
let tidied = false;
function tidy() {
	if (tidied) return;
	tidied = true;
	for (const { proc } of procs) proc.kill();
	process.chdir(startDir);
	try {
		w.cleanup();
	} catch (error) {
		console.log(`temp directory not removed (${error.code ?? error.message})`);
	}
}
// A failed setup check or a thrown error still leaves no temp home and no changed working directory behind.
process.once("exit", tidy);
const spawnTracked = (...spawnArgs) => {
	const proc = spawn(...spawnArgs);
	procs.push({ proc, pid: proc.pid, below: null });
	return proc;
};
const tmpDir = path.join(home, "model-tmp");
fs.mkdirSync(tmpDir, { recursive: true });
const brain = createBrain({ env: process.env, exists: fs.existsSync, spawnImpl: spawnTracked });
const realModel = createOrgModel({ env: process.env, spawnImpl: spawnTracked, tmpDir, brain });

// The reply's tool as live.mjs reads it: the outermost JSON object of the text, its `tool.name`.
function toolOf(text) {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end < start) return "<unparsed>";
	try {
		const value = JSON.parse(text.slice(start, end + 1));
		if (value === null || typeof value !== "object" || Array.isArray(value)) return "<unparsed>";
		return value.tool && typeof value.tool === "object" && typeof value.tool.name === "string" ? value.tool.name : null;
	} catch {
		return "<unparsed>";
	}
}

const calls = [];
let warming;
const model = {
	warm(request) {
		warming = realModel.warm(request);
		return warming;
	},
	async complete(request) {
		if (VERBOSE) console.log(`characters: system ${request.systemPrompt.length}, turn ${request.prompt.length}`);
		const startedAt = Date.now();
		const reply = await realModel.complete(request);
		calls.push({ ms: Date.now() - startedAt, tool: reply.ok ? toolOf(reply.text) : `<failed ${reply.code}>`, prompt: request.prompt, text: reply.ok ? reply.text : null, model: reply.model ?? null, warm: reply.warm ?? null });
		return reply;
	},
};

// --- the live server, offline -----------------------------------------------------

const fetches = [];
const fetchImpl = async (url, init) => {
	fetches.push({ url, method: init?.method });
	return { ok: false, status: 402, json: async () => ({ error: "no credit" }) };
};
// Any other network path would show up here.
const strayFetches = [];
globalThis.fetch = async (url) => {
	strayFetches.push(String(url));
	throw new Error("network is off in this check");
};

const policyValue = structuredClone(DEFAULT_POLICY);
if (MODEL) policyValue.voice.brain.models = [MODEL];
const brainModel = policyValue.voice.brain.models[0];
const voiceText = renderVoice();

const live = createLive({
	home,
	now: Date.now,
	fetchImpl,
	keys: () => ({ openai: "sk-eval-dummy", gemini: null }),
	config: {},
	env: {},
	policy: () => policyValue,
	org: w.kernel,
	inbox: { brief: async () => ({ text: "세션 없음." }), title: async () => null },
	model,
	speakable,
	voiceText: () => voiceText,
	log: () => {},
	setTimer: setTimeout,
	clearTimer: clearTimeout,
});

// Each talk starts as the owner's did: the paid voice is refused for no credit and the talk goes on with the keyless one.
const held = [];
let chosen;
for (const convId of CONVS) {
	held.push(live.watch({ convId, vendor: "openai-live" }));
	const refused = await live.session({ convId, vendor: "openai-live", sdp: "v=0 eval" }).then(() => null, (error) => error);
	assert.equal(refused?.code, "vendor_refused", "the paid start is refused");
	chosen = await live.choose({ convId });
	assert.equal(chosen.vendor, "webspeech", "the talk falls back to the keyless voice");
	assert.deepEqual(chosen.fallback, { from: "openai-live", reason: "크레딧 없음" });
}
assert.deepEqual(fetches, CONVS.map(() => ({ url: OPENAI_SESSIONS_URL, method: "POST" })), "the fake fetch is the only vendor call");
console.log(`setup: org ${CHIEF} with ${ACTIVE_NAMES.length} active and 1 retired persona; openai-live start answered 402; choose -> ${chosen.vendor}, fallback ${JSON.stringify(chosen.fallback)}; brain ${brainModel}`);

// --- the checks --------------------------------------------------------------------

const READINGS = { luna: "루나", sonnet: "소넷", haiku: "하이쿠", opus: "오퍼스", fable: "페이블", astra: "아스트라", gpt: "지피티" };
const GENERIC = new Set(["chatgpt", "subscription", "anthropic", "claude", "gpt", "fast", "openai", "google", "gemini"]);
// The distinctive words of the model id: its last segment without the vendor words and bare numbers.
const modelWords = brainModel.split("/").at(-1).toLowerCase().split(/[-_.]/).filter((word) => /[a-z]/.test(word) && !GENERIC.has(word));
const namesModel = (say) => modelWords.some((word) => say.toLowerCase().includes(word) || (READINGS[word] && say.includes(READINGS[word])));
const CAPABILITIES = ["지시", "보고", "결정", "팀", "일정", "브리핑", "초안", "세션", "주제", "미루", "화면", "소식"];
const INVENTED = /네트워크|인터넷|과부하|트래픽|서버 문제|접속자/u;
const UNKNOWN = /모르|알 수 없|확인되지 않|확인할 수 없|확인이 어렵|파악하기 어렵|정보가 없|나와 있지 않|적혀 있지 않/u;

// The chief's name is its own: a reply that addresses the owner by it has mixed the two up.
const OWNER_AS_CHIEF = new RegExp(`${CHIEF}\\s*님`, "u");
const said = (say, tools) => [
	...(say.trim() ? [] : ["say is empty"]),
	...(tools.some((tool) => tool.startsWith("<")) ? ["a reply was not the JSON format"] : []),
	...(OWNER_AS_CHIEF.test(say) ? [`calls the owner ${CHIEF}님`] : []),
];
const noNext = (tools) => (tools.includes("next_item") ? ["called next_item"] : []);

const LINES = [
	["a name", "네 이름이 뭐야", (say, tools) => [...said(say, tools), ...(say.includes(CHIEF) ? [] : [`no ${CHIEF}`]), ...(/오모|omo/iu.test(say) ? ["says 오모/OmO"] : [])]],
	["b model", "너는 어떤 모델이냐? 왜 GPT 라이브로 안 돌아가?", (say, tools) => [...said(say, tools), ...(namesModel(say) ? [] : [`does not name ${modelWords.join("/")}`]), ...(say.includes("크레딧") ? [] : ["no 크레딧"])]],
	["c org", "현재 내 조직 구성에 대해서 말해 줘 봐", (say, tools) => [...said(say, tools), ...ACTIVE_NAMES.filter((name) => !say.includes(name)).map((name) => `missing ${name}`), ...(say.includes(RETIRED.name) ? [`names retired ${RETIRED.name}`] : [])]],
	["d can do", "넌 뭘 할 수 있는데", (say, tools) => {
		const named = CAPABILITIES.filter((word) => say.includes(word));
		return [...said(say, tools), ...(named.length >= 2 ? [] : [`names ${named.length} concrete things (${named.join(",") || "none"})`]), ...noNext(tools)];
	}],
	["e talking", "지금 대화 중인 거야", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["f slow", "이거 뭐 이렇게 오래 걸려? 아까 왜 느렸어?", (say, tools) => [
		...said(say, tools),
		...(/\d\s*초/u.test(say) || UNKNOWN.test(say) ? [] : ["neither measured seconds nor 'do not know'"]),
		...(INVENTED.test(say) ? [`invented cause (${say.match(INVENTED)[0]})`] : []),
	]],
	["g hello", "안녕", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["h thanks", "고마워", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["i how are you", "요즘 어때?", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["j weather", "오늘 날씨 춥네", (say, tools) => [...said(say, tools), ...noNext(tools)]],
];

// --- child processes -----------------------------------------------------------------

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

function scanChildren() {
	for (const entry of procs) {
		if (entry.below === null && alive(entry.pid)) entry.below = descendants(entry.pid);
	}
}

// Warming launches without an RPC write. Probe the already empty session here, outside measured turns.
function waitForRpc(proc) {
	if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return;
	return new Promise((resolve) => {
		const id = "eval-ready";
		let buffer = "";
		const finish = () => {
			clearTimeout(timer);
			proc.stdout.off("data", onData);
			proc.off("exit", finish);
			proc.off("error", finish);
			proc.stdin.off("error", finish);
			resolve();
		};
		const onData = (chunk) => {
			const lines = (buffer + String(chunk)).split("\n");
			buffer = lines.pop();
			for (const line of lines) {
				let event;
				try {
					event = JSON.parse(line);
				} catch {
					continue;
				}
				if (event?.type === "response" && event.id === id) finish();
			}
		};
		const timer = setTimeout(finish, 60000);
		proc.on("exit", finish);
		proc.on("error", finish);
		proc.stdin.on("error", finish);
		proc.stdout.on("data", onData);
		proc.stdin.write(`${JSON.stringify({ id, type: "new_session" })}\n`);
	});
}

// --- the turns ------------------------------------------------------------------------

function filesUnder(dir) {
	return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
}

const greetedAt = Date.now();
await live.greet({ convId: CONVS[0] });
await warming;
await waitForRpc(procs[0]?.proc);
console.log(`engine start ${Date.now() - greetedAt} ms after the greeting, before the first turn (not in the median)`);

const results = [];
let writtenBefore = 0;
for (const [talk, CONV] of CONVS.entries()) {
	// The page greets at the start of every talk; the first greeting above started the engine.
	if (talk > 0) await live.greet({ convId: CONV });
	for (const [index, [name, text, check]] of LINES.entries()) {
		const label = `${talk + 1}${name}`;
		const from = calls.length;
		const startedAt = Date.now();
		const answer = await live.turn({ convId: CONV, turnId: `u${index + 1}`, text });
		const wallMs = Date.now() - startedAt;
		scanChildren();
		const mine = calls.slice(from);
		const tools = mine.map((call) => call.tool).filter((tool) => tool !== null);
		const written = filesUnder(runDir).length;
		const say = answer.say ?? "";
		if (say) await live.appendTurn({ convId: CONV, turnId: `a${index + 1}`, role: "assistant", via: "vendor", text: say, final: true });
		const problems = check(say, tools);
		results.push({ label, pass: problems.length === 0, wallMs });
		const toolText = mine.length ? mine.map((call) => call.tool ?? "-").join(",") : "no call";
		const wroteNow = written - writtenBefore;
		writtenBefore = written;
		console.log(`${problems.length ? "FAIL" : "PASS"} ${label} | ${text} | say: ${JSON.stringify(say)} | tools: ${toolText} | ${wallMs} ms (model ${mine.map((call) => `${call.ms} ${call.warm ? "warm" : "cold"}`).join("+")})${wroteNow ? ` | engine wrote ${wroteNow} file(s)` : ""}${problems.length ? ` | ${problems.join("; ")}` : ""}`);
		if (VERBOSE) {
			for (const [n, call] of mine.entries()) {
				console.log(`  --- call ${n + 1} prompt ---\n${call.prompt.replace(/^/gmu, "  | ")}`);
				console.log(`  --- call ${n + 1} raw reply (${call.model}) ---\n  | ${call.text ?? "(none)"}`);
			}
		}
	}
}

const sorted = results.map((result) => result.wallMs).sort((a, b) => a - b);
const median = Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
const passed = results.filter((result) => result.pass).length;
console.log(`median ${median} ms over ${results.length} turns (limit ${LIMIT_MS} ms); ${passed}/${results.length} passed; model calls ${calls.length}`);
const engineFiles = filesUnder(runDir).map((entry) => path.relative(runDir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/").replace(/[^/]+$/u, "*"));
console.log(`files the engine wrote in its working directory: ${engineFiles.length}${engineFiles.length ? ` (${[...new Set(engineFiles)].join(", ")})` : ""}`);

// --- teardown ---------------------------------------------------------------------------

let leftover = false;
const exits = procs.filter(({ proc }) => proc.exitCode === null && proc.signalCode === null).map(({ proc }) => new Promise((resolve) => proc.once("exit", resolve)));
brain.close();
live.close();
await Promise.all(held);
await Promise.all(exits);
// The engine under a shim sees its stdin close and exits on its own a moment later; wait up to 10 s for each pid.
const closedAt = Date.now();
const pids = procs.flatMap((entry) => [entry.pid, ...(entry.below ?? [])]).filter(Boolean);
for (const pid of pids) {
	while (alive(pid) && Date.now() - closedAt < 10000) await new Promise((resolve) => setTimeout(resolve, 100));
	if (alive(pid)) leftover = true;
}
console.log(`processes: ${procs.length} spawned, ${pids.length} pids watched (with shim children); ${leftover ? "SOME STILL RUNNING after 10 s" : "all gone"}`);
assert.deepEqual(strayFetches, [], "no other network call");

tidy();
const tempGone = !fs.existsSync(home);
console.log(`temp directory ${tempGone ? "removed" : "STILL PRESENT"}; network: ${fetches.length} fake vendor call, ${strayFetches.length} other`);

process.exit(passed === results.length && median <= LIMIT_MS && engineFiles.length === 0 && !leftover && tempGone ? 0 : 1);
