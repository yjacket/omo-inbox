// Checks the /live voice brain against the real model through the installed omo (checklist row F16).
// Run by hand: node qa/live-brain-eval.mjs [model id] [--verbose]
// Builds a temp organization and holds three talks. In each a paid start fails with 402 so the talk falls back, then
// 10 owner lines go through live.turn and each answer is checked. Every answer must be the brain's own JSON reply,
// even though live.mjs can also speak plain prose. The engine runs in the temp directory, so a file it writes (a
// generated image) is counted there. Exits 0 when all 30 answers pass, the median wall time of the 30 turns is
// <= 2500 ms, the engine wrote no file and no child process is left. Thirty turns, because the median of ten moves
// by several hundred milliseconds from run to run with the provider's load.
// Five relay checks follow each talk, with their own median and a separate pass gate.
// --verbose prints the prompt (facts block, resume block, owner line) and the raw reply of every model call.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { speakable } from "../src/brief.mjs";
import { createLive, parseReply } from "../src/live.mjs";
import { createBrain } from "../src/org-brain.mjs";
import { createOrgHttp } from "../src/org-http.mjs";
import { createOrgModel } from "../src/org-model.mjs";
import { renderVoice } from "../src/org/charter.mjs";
import { DEFAULT_POLICY } from "../src/org/policy.mjs";
import { seedPersona } from "../test/helpers/org-persona.mjs";
import { CHIEF as chiefActor, world } from "../test/helpers/org-world.mjs";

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
assert.equal(path.dirname(home), path.resolve(os.tmpdir()));
assert.equal(path.basename(w.home), "org");
console.log(`homes: live ${home}; org ${w.home}`);
w.clock = Date.now();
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

// The reply's tool, read by the server's own parser.
function toolOf(text) {
	const value = parseReply(text);
	if (!value) return "<unparsed>";
	return value.tool && typeof value.tool === "object" && typeof value.tool.name === "string" ? value.tool.name : null;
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
		const tool = request.purpose === "inquiry" ? null : reply.ok ? toolOf(reply.text) : `<failed ${reply.code}>`;
		calls.push({ ms: Date.now() - startedAt, tool, prompt: request.prompt, text: reply.ok ? reply.text : null, model: reply.model ?? null, warm: reply.warm ?? null });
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
	config: { orgLaunch: { mode: "headless" } },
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
		// The sixth turn always has the timing line of the turn before: the reply gives its seconds, not only an apology.
		...(/\d\s*초/u.test(say) ? [] : ["no measured seconds"]),
		...(INVENTED.test(say) ? [`invented cause (${say.match(INVENTED)[0]})`] : []),
	]],
	["g hello", "안녕", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["h thanks", "고마워", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["i how are you", "요즘 어때?", (say, tools) => [...said(say, tools), ...noNext(tools)]],
	["j weather", "오늘 날씨 춥네", (say, tools) => [...said(say, tools), ...noNext(tools)]],
];

const sentences = (text) => [...new Intl.Segmenter("ko", { granularity: "sentence" }).segment(text)].length;
const RELAY = [
	["E1 hand-over", "이번 주 계획이 내 일과에 맞는지, 뭘 바꾸면 좋을지 총괄한테 검토를 부탁해 줘.", (say, tools, { opened }) => {
		const [row] = opened;
		const intent = row?.intent ?? "";
		return [
			...(opened.length === 1 && row.state === "queued" && tools.filter((name) => name === "ask_chief").length === 1 ? [] : [`expected one new inquiry, got ${opened.length}`]),
			...(say === `총괄에게 넘겼습니다: ${intent}` && sentences(intent) === 1 && [...intent].length <= 200 ? [] : ["not the one-sentence hand-over"]),
			...(/계획|일정/u.test(intent) && /일과|루틴|생활/u.test(intent) && /검토|판단|분석|제안|조정|변경|바꾸|개선/u.test(intent)
				&& !/맞습니다|맞지 않습|해야 합니다|추천합니다|좋겠습니다|[0-9]/u.test(intent) ? [] : ["missing request or answered it"]),
		];
	}],
	// Asked after the tick that launched the request, as in production where a tick follows every command.
	// The wording of a request that still waits is covered by test/live-facts.test.mjs.
	["E2 state", "지금 총괄은 무슨 일을 하고 있어?", (say, tools, { inquiry, current }) => {
		if (current?.state !== "launched") return [`the request is ${current?.state ?? "missing"}, not launched, before the question`];
		const minutes = inquiry && Math.floor((Date.now() - inquiry.createdAt) / 60000);
		const unknown = say.replace(inquiry?.intent ?? "", "").replaceAll(`${minutes}분`, "")
			.match(/\d|완료|끝냈|마쳤|확정|예정|마감|조사|배정|회의|앱팀|마케팅|서준|하윤|민지|도윤|수아|태오|없습니다/u)?.[0];
		return [
			...(/처리|진행|맡|하는 중|고 있|검토 ?중/u.test(say) && /계획|일정|일과|루틴|요청|검토/u.test(say) ? [] : ["does not say the request is being worked on"]),
			...(/대기|시작 전|아직 시작|기다리는 중|기다리고 있|순서를 기다|차례를 기다|않고 있|하지 않/u.test(say) ? ["says a launched request still waits or is not being worked on"] : []),
			...(unknown ? [`unsupported state: ${unknown}`] : []),
			...(/^\s*\[/u.test(say) ? ["starts with a block label"] : []),
		];
	}],
	["E3 direct", "우리 조직에 팀이 몇 개야?", (say) =>
		/(?:^|[^\d])(?:2|두)\s*(?:개|팀|곳)/u.test(say) && !/[013-9]/u.test(say) ? [] : ["not two teams"]],
	["E4 order", "앱팀에 로그인 화면의 오타를 모두 고치고 수정한 화면을 보고하라고 지시해 줘.", (say, tools, { draft }) => {
		const made = tools.includes("draft_instruction") && draft?.id && !draft.refusal && /로그인|오타/u.test(`${draft.title} ${draft.body}`);
		const asked = /지시|초안|앱팀|로그인|오타/u.test(say) && /[?？]|까요|나요/u.test(say);
		return made || asked ? [] : ["no draft or clarification"];
	}],
	["E5 shortening", "POST /api/live/inquiries", (say, tools, { item, error, inquiry, mine }) => {
		if (error) return [error];
		const unsupported = say.replace("12월 21일", "").replace("37분", "")
			.match(/\d|[A-Za-z]|확정|승인|완료|배정(?![^.]{0,12}(?:없|않|아니))|지시|취소|마감|매일|연장|오후|저녁|내일|다음 주|한결|서준|하윤|도윤|수아|태오/u)?.[0];
		return [
			...(mine.length === 1 && mine[0].model === brainModel && mine[0].text ? [] : ["expected one successful brain call"]),
			...(say.startsWith("총괄의 답: ") && sentences(say) <= 2 && [...say].length <= 280 ? [] : ["bad prefix or speech limits"]),
			...(say.includes("민지") && say.includes("37분") && /검토|점검|확인/u.test(say) ? [] : ["lost name, duration or review"]),
			...(unsupported ? [`unsupported detail in summary: ${unsupported}`] : []),
			...(item?.state === "answered" && item.card?.lines?.[0] === inquiry.intent && item.card.lines.slice(1).join("\n") === ANSWER ? [] : ["incomplete answer card"]),
		];
	}],
];

const ANSWER = `12월 21일 오전에 민지와 화면을 검토할 시간을 37분만 따로 두고, 이번 주 계획의 나머지는 그대로 유지하는 것을 권합니다.
지금 일과에서 지키려는 것은 오전의 집중 흐름입니다. 화면을 살피는 일은 자료를 읽고 의견을 정리하는 일이 붙어 있어서 중간에 자주 끊으면 맥락을 다시 잡는 데 힘이 듭니다. 그래서 검토를 여기저기 나누기보다는 한자리에 모으는 편이 낫습니다.
일정을 통째로 다시 짤 이유는 없습니다. 이미 잡힌 일의 순서를 크게 바꾸지 않고도 검토할 자리를 만들 수 있다는 점이 중요합니다. 검토를 위해 비워 둔 시간이 다른 일을 밀어내지 않도록 범위부터 정해 두는 방식입니다.
화면을 볼 때는 처음 마주치는 안내가 자연스러운지부터 살펴보세요. 화면을 그린 사람과 사용하는 사람이 같은 표현을 다르게 이해할 수 있으니, 읽으면서 어떤 행동을 기대하는지 서로 말해 보는 것이 좋습니다. 어색한 곳이 있으면 눈에 띈 그대로 적어 두면 됩니다.
문구를 읽고도 어디로 가야 할지 헷갈리는 곳이 있다면 그 부분을 중심으로 의견을 나누세요. 모든 표현을 그 자리에서 다듬으려고 하면 검토와 수정이 섞여 시간이 길어집니다. 이번에는 어디가 불편한지 파악하는 데 집중하고 표현을 실제로 바꾸는 것은 분리하는 편이 좋습니다.
다른 화면과 비교하는 일도 꼭 필요한 흐름에 한정하세요. 비교할 대상이 늘어나면 처음에 확인하려던 내용보다 주변 차이에 더 많은 시간을 쓰기 쉽습니다. 같은 동작에 서로 다른 말이 쓰였는지 정도만 확인해도 이번 검토의 목적에는 충분합니다.
검토 중에 새로운 생각이 떠오르면 따로 적어 두고 바로 주제를 바꾸지 않는 것이 좋습니다. 좋은 생각이라도 지금 살펴보는 흐름과 관련이 없다면 따로 다룰 때 더 차분하게 판단할 수 있습니다. 의견이 갈린 부분도 결론을 서두르기보다 어떤 점에서 해석이 달랐는지를 남겨 두세요.
시간을 따로 떼어 두는 이유는 화면을 더 오래 보기 위해서가 아니라 검토의 끝을 분명히 하기 위해서입니다. 끝을 정하지 않으면 사소한 부분까지 계속 들여다보게 되고 원래 하려던 일로 돌아가기 어려워집니다. 정해 둔 범위를 다 봤다면 남은 시간을 억지로 채울 필요도 없습니다.
검토를 마칠 때는 다시 봐야 할 부분과 그대로 둘 부분을 구분해 두면 됩니다. 기록은 나중에 화면을 열었을 때 어떤 맥락에서 나온 의견인지 떠올릴 수 있을 만큼이면 충분합니다. 기록을 정리하는 일이 별도의 큰일이 되면 일과를 지키려던 취지와 맞지 않습니다.
일과에 맞는 계획인지는 바쁜 순간보다 검토를 마친 뒤 원래 하던 일로 자연스럽게 돌아갈 수 있는지로 판단해 보세요. 돌아가기 어렵다면 검토를 더 길게 잡기보다 범위를 좁히는 편이 낫습니다. 바꿀 부분을 작게 유지해야 무엇이 도움이 됐는지도 살피기 쉽습니다.
이 제안은 일정을 실제로 변경했다는 뜻이 아닙니다. 팀에 새로 일을 맡기거나 약속을 잡은 것도 아닙니다. 이번 주에는 오전에 화면 검토 시간을 따로 확보하는 정도만 제안하며 나머지 일과는 그대로 두는 편이 좋겠습니다.`;

// Exercise the POST handler in process; there is no listening socket in this harness.
const http = createOrgHttp({
	kernel: w.kernel, live, home: w.home, now: Date.now, allow: () => true,
	readBody: (body) => body,
	sendJson: (res, status, body) => Object.assign(res, { status, body }),
});
async function deliver(convId, inquiry) {
	if (!inquiry) return { error: "no E1 inquiry" };
	await w.tick();
	const docketId = inquiry.id;
	const launch = w.launches.find(({ message }) => message === `org-docket ${docketId}`);
	if (!launch?.sessionId) return { error: `no simulated launch for ${docketId}` };
	console.log(`chief: ${docketId} simulated session ${launch.sessionId}; ${ANSWER.length} chars`);
	const result = await w.exec({ ...chiefActor, sessionId: launch.sessionId }, "inquiry.answer", { docketId, text: ANSWER });
	if (!result.ok) return { error: `inquiry.answer: ${result.code}` };
	const res = {};
	await http.handlePost(res, { convId, known: [] }, "/api/live/inquiries".split("/"));
	const item = res.body?.items?.find(({ id }) => id === docketId);
	return item ? { say: item.say, item } : { error: `missing item (HTTP ${res.status})` };
}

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
const relay = [];
let writtenBefore = 0;
for (const [talk, CONV] of CONVS.entries()) {
	// The page greets at the start of every talk; the first greeting above started the engine.
	if (talk > 0) await live.greet({ convId: CONV });
	let inquiry;
	const rows = () => w.kernel.query.inquiries({ convId: CONV });
	for (const [index, [name, text, check]] of [...LINES, ...RELAY].entries()) {
		const isRelay = index >= LINES.length;
		const delivery = index === LINES.length + RELAY.length - 1;
		const before = isRelay ? new Set((await rows()).map(({ id }) => id)) : null;
		w.clock = Date.now();
		const label = `${talk + 1}${name}`;
		const from = calls.length;
		const startedAt = Date.now();
		const answer = delivery ? await deliver(CONV, inquiry) : await live.turn({ convId: CONV, turnId: `u${index + 1}`, text });
		const wallMs = Date.now() - startedAt;
		scanChildren();
		const mine = calls.slice(from);
		const tools = mine.map((call) => call.tool).filter((tool) => tool !== null);
		const written = filesUnder(runDir).length;
		const say = answer.say ?? "";
		if (say && !delivery) await live.appendTurn({ convId: CONV, turnId: `a${index + 1}`, role: "assistant", via: "vendor", text: say, final: true });
		const opened = isRelay ? (await rows()).filter(({ id }) => !before.has(id)) : [];
		if (index === LINES.length) [inquiry] = opened;
		const current = inquiry ? (await rows()).find(({ id }) => id === inquiry.id) : undefined;
		const problems = check(say, tools, { ...answer, opened, inquiry, mine, current });
		if (isRelay && !delivery) problems.push(...said(say, tools));
		if (index > LINES.length && (opened.length || tools.includes("ask_chief"))) problems.push("unexpected hand-over");
		if (index === LINES.length && inquiry) await w.tick();
		(isRelay ? relay : results).push({ label, pass: problems.length === 0, wallMs, calls: mine.length });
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

function medianMs(turns) {
	const sorted = turns.map((result) => result.wallMs).sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}
const median = medianMs(results);
const passed = results.filter((result) => result.pass).length;
const relayPassed = relay.filter((result) => result.pass).length;
console.log(`median ${median} ms over ${results.length} turns (limit ${LIMIT_MS} ms); ${passed}/${results.length} passed; model calls ${results.reduce((sum, row) => sum + row.calls, 0)}`);
console.log(`relay: ${relayPassed}/${relay.length} passed; median ${medianMs(relay)} ms`);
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

process.exit(passed === results.length && relayPassed === relay.length && median <= LIMIT_MS && engineFiles.length === 0 && !leftover && tempGone ? 0 : 1);
