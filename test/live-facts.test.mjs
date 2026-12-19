import assert from "node:assert/strict";
import test from "node:test";
import { chiefLines, greetingText, liveFacts, overviewCard, overviewSpeech } from "../src/live-facts.mjs";

const NOW = Date.UTC(2026, 11, 14, 6, 4); // 2026-12-14 15:04 KST, Monday
const TZ = "+09:00";

function makeState(over = {}) {
	return {
		paused: false,
		orgs: [{
			id: "dev",
			name: "개발팀",
			headId: "head1",
			finalGoals: ["제품"],
			goals: [
				{ id: "g1", title: "출시", state: "open" },
				{ id: "g2", title: "정리", state: "done" },
			],
		}],
		personas: [
			{ id: "chief", org: "office", kind: "chief", name: "한별", mission: "소유자를 돕는다", owns: [], running: 0 },
			{ id: "head1", org: "dev", kind: "head", name: "민수", owns: ["총괄"], running: 0 },
			{ id: "p1", org: "dev", kind: "role", name: "지은", owns: ["작성", "검토"], running: 1 },
		],
		counts: { open: 2, doing: 1, done: 4, cancelled: 1 },
		openProposals: 0,
		...over,
	};
}

function makeRuntime(over = {}) {
	return {
		vendor: "webspeech",
		brain: { model: "m1", thinking: "off" },
		paid: [
			{ kind: "openai-live", state: "in_use", reason: null },
			{ kind: "gemini-live", state: "ready", reason: null },
		],
		...over,
	};
}

const TIMING = { waitMs: 1200, modelMs: 3450, calls: 2 };

test("liveFacts distinguishes live models from the server brain on the same vendor", () => {
	const execution = (vendor, liveModel) => {
		const runtime = makeRuntime({ vendor, liveModel, brain: { model: "provider/server", thinking: "low" } });
		const text = liveFacts({ state: makeState(), runtime, timing: TIMING, nowMs: NOW, tz: TZ });
		return text.split("[실행]\n")[1].split("\n[시각]")[0].split("\n");
	};
	const tail = ["GPT-Live: 사용 중", "Gemini: 쓸 수 있음", "직전 답: 대기 1.2초, 모델 3.5초, 호출 2번"];
	assert.deepEqual(execution("openai-live"), ["음성: GPT-Live", "두뇌 모델: server (provider), 생각 깊이 low", ...tail]);
	assert.deepEqual(execution("openai-live", { model: "gpt-live-1.1", backend: "gpt-6-luna" }), [
		"음성: GPT-Live", "두뇌 모델: gpt-live-1.1 (OpenAI)", "도구 처리 모델: gpt-6-luna (OpenAI)", ...tail,
	]);
	assert.deepEqual(execution("gemini-live", { model: "gemini-4-live" }), ["음성: Gemini", "두뇌 모델: gemini-4-live (Google)", ...tail]);
});

test("liveFacts prints the chief name, role and mission", () => {
	const text = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	const lines = text.split("\n");
	const at = lines.indexOf("[나]");
	assert.equal(lines[at + 1], "이름: 한별");
	assert.equal(lines[at + 2], "역할: 소유자의 총괄비서");
	assert.equal(lines[at + 3], "임무: 소유자를 돕는다");
	assert.equal(text.includes("임무:"), true);
});

test("liveFacts omits the mission line when the chief mission is empty", () => {
	const state = makeState();
	state.personas[0].mission = "";
	const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.equal(text.includes("임무:"), false);
});

test("liveFacts lists the head and every role with its first owns entry", () => {
	const state = makeState();
	state.personas.push({ id: "p2", org: "dev", kind: "role", name: "도윤", owns: ["테스트"], running: 0 });
	const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	const lines = text.split("\n");
	assert.ok(lines.includes("팀 개발팀: 리더 민수, 담당자 지은(작성), 도윤(테스트); 목표 출시"));
	assert.ok(lines.includes("팀 1개, 총괄 포함 재직 4명"));
});

test("liveFacts says 담당자 없음 and 목표 없음 when empty", () => {
	const state = makeState();
	state.personas = state.personas.filter((persona) => persona.kind !== "role");
	state.orgs[0].goals = [{ id: "g2", title: "정리", state: "done" }];
	const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.ok(text.split("\n").includes("팀 개발팀: 리더 민수, 담당자 없음; 목표 없음"));
});

test("liveFacts names a team on another PC without a leader", () => {
	const state = makeState();
	state.orgs.push({ id: "remote", name: "회사", headId: null, finalGoals: [], goals: [], remote: { base: "https://pc2.invalid" } });
	const lines = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ }).split("\n");
	assert.ok(lines.includes("팀 회사: 다른 PC"));
	assert.ok(lines.includes("팀 2개, 총괄 포함 재직 3명"));
});

test("liveFacts shows the organization state line", () => {
	const running = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.ok(running.includes("\n상태: 가동 중\n"));
	const paused = liveFacts({ state: makeState({ paused: true }), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.ok(paused.includes("\n상태: 멈춤\n"));
});

test("liveFacts counts open work leaving out done and cancelled", () => {
	const state = makeState({ counts: { open: 1, doing: 2, done: 10, cancelled: 5 } });
	const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.ok(text.includes("열린 일 3건, 기다리는 결정 0건"));
});

test("liveFacts puts the model name before its optional provider", () => {
	for (const [model, expected] of [["a/b/luna", "luna (a/b)"], ["luna", "luna"]]) {
		const runtime = makeRuntime({ brain: { model, thinking: "off" } });
		const text = liveFacts({ state: null, runtime, nowMs: NOW, tz: TZ });
		assert.ok(text.split("\n").includes(`두뇌 모델: ${expected}, 생각 깊이 off`));
	}
});

test("liveFacts renders each of the five paid states", () => {
	const cases = [
		["in_use", null, "GPT-Live: 사용 중"],
		["off", null, "GPT-Live: 꺼짐"],
		["no_key", null, "GPT-Live: 키 없음"],
		["failed", "크레딧 없음", "GPT-Live: 시작 실패(크레딧 없음)"],
		["ready", null, "GPT-Live: 쓸 수 있음"],
	];
	for (const [state, reason, line] of cases) {
		const runtime = makeRuntime({
			paid: [
				{ kind: "openai-live", state, reason },
				{ kind: "gemini-live", state, reason },
			],
		});
		const text = liveFacts({ state: makeState(), runtime, timing: null, nowMs: NOW, tz: TZ });
		assert.ok(text.includes(line), `${state}: ${line}`);
		assert.ok(text.includes(line.replace("GPT-Live", "Gemini")), `gemini ${state}`);
	}
});

test("liveFacts includes voice, brain model and paid state in the same facts text", () => {
	const runtime = makeRuntime({ paid: [{ kind: "openai-live", state: "in_use", reason: null }] });
	const lines = liveFacts({ state: makeState(), runtime, nowMs: NOW, tz: TZ }).split("\n");
	for (const expected of ["음성: 브라우저 음성", "두뇌 모델: m1, 생각 깊이 off", "GPT-Live: 사용 중"]) {
		assert.ok(lines.includes(expected), `Missing runtime line: ${expected}`);
	}
});

test("liveFacts includes the timing line only when timing is present", () => {
	const withTiming = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: TIMING, nowMs: NOW, tz: TZ });
	assert.ok(withTiming.includes("직전 답: 대기 1.2초, 모델 3.5초, 호출 2번"));
	const without = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.equal(without.includes("직전 답:"), false);
});

test("liveFacts prints the date line for a fixed now and tz", () => {
	const text = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.ok(text.endsWith("[시각]\n2026-12-14 월 15:04 (+09:00)"));
	const other = liveFacts({ state: makeState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: "-05:00" });
	assert.ok(other.endsWith("2026-12-14 월 01:04 (-05:00)"));
});

test("liveFacts renders the no-organization output", () => {
	const text = liveFacts({ state: null, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	const lines = text.split("\n");
	const me = lines.indexOf("[나]");
	assert.equal(lines[me + 1], "역할: 소유자의 음성비서");
	assert.equal(text.includes("이름:"), false);
	const org = lines.indexOf("[조직]");
	assert.equal(lines[org + 1], "팀이 아직 없습니다.");
});

test("greetingText handles no organization, paused, waiting decisions and plain", () => {
	assert.equal(greetingText({ state: null }), "음성비서입니다. 말씀하세요.");
	assert.equal(greetingText({ state: makeState({ paused: true, openProposals: 3 }) }), "한별입니다. 조직이 멈춰 있습니다.");
	assert.equal(greetingText({ state: makeState({ openProposals: 2 }) }), "한별입니다. 결정 2건이 기다립니다.");
	assert.equal(greetingText({ state: makeState() }), "한별입니다. 말씀하세요.");
});

test("overviewCard lines equal the organization lines of liveFacts", () => {
	const state = makeState();
	const card = overviewCard(state);
	const lines = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ }).split("\n");
	const start = lines.indexOf("[조직]") + 1;
	const end = lines.indexOf("[실행]");
	assert.equal(card.title, "팀");
	assert.deepEqual(card.lines, lines.slice(start, end));
	assert.deepEqual(overviewCard(null).lines, ["팀이 아직 없습니다."]);
});

test("overviewSpeech names every team, its leader and its members in roster order on one line", () => {
	const state = makeState();
	state.personas.push({ id: "p2", org: "dev", kind: "role", name: "도윤", owns: ["테스트"], running: 0 });
	state.orgs.push({ id: "remote", name: "회사", headId: null, finalGoals: [], goals: [], remote: { base: "https://pc2.invalid" } });
	const speech = overviewSpeech(state);
	const at = ["개발팀", "민수", "지은", "도윤", "회사"].map((name) => speech.indexOf(name));
	assert.ok(at.every((index, i) => index >= 0 && (i === 0 || index > at[i - 1])), speech);
	assert.equal(speech.includes("\n"), false);
	const empty = overviewSpeech(makeState({ orgs: [] }));
	assert.ok(empty.length > 0 && !["민수", "지은"].some((name) => empty.includes(name)));
});

for (const [stage, label, held] of [
	["survey", "조사", null], ["consult", "컨설팅", "stalled"], ["plan", "조직안", null], ["done", "끝", null],
]) {
	test(`liveFacts labels the ${stage} startup stage in the organization block`, () => {
		const state = makeState({ startup: { stage, held } });
		const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
		const lines = text.split("[조직]\n")[1].split("[실행]\n")[0].split("\n");
		const line = lines.find((entry) => entry.startsWith("시작 단계:"));
		assert.equal(line, `시작 단계: ${label}${held ? " (대기)" : ""}`);
	});
}

test("liveFacts names the consultant on the roster", () => {
	const state = makeState({ startup: { stage: "consult", held: null } });
	state.personas.push({ id: "consultant-1", org: "office", kind: "consultant", name: "도윤" });
	const text = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ });
	assert.match(text, /^컨설턴트: 도윤$/m);
});

test("greeting says the organization is being set up during survey and consult after higher-priority greetings", () => {
	const greet = (stage, over) => greetingText({ state: makeState({ startup: { stage }, ...over }) });
	const plain = (over) => greetingText({ state: makeState(over) });
	for (const stage of ["survey", "consult"]) {
		assert.notEqual(greet(stage), plain());
		assert.equal(greet(stage, { paused: true, openProposals: 2 }), plain({ paused: true, openProposals: 2 }));
		assert.equal(greet(stage, { openProposals: 2 }), plain({ openProposals: 2 }));
	}
	for (const stage of ["plan", "done"]) assert.equal(greet(stage), plain());
});

const OWNER = {
	routine: { lines: ["Studio routine sample", "Quiet routine sample"] },
	now: "active",
	day: { start: Date.UTC(2026, 11, 14, 4) }, // 13:00 in the policy zone
	profile: {
		preferences: Array.from({ length: 6 }, (_, i) => ({ text: `Preference<${i}>${"x".repeat(100)}` })),
		corrections: Array.from({ length: 6 }, (_, i) => ({ text: `Correction<${i}>${"y".repeat(100)}` })),
	},
	week: {
		placements: [
			{ title: "BeforeOwnerDay", start: "2026-12-14T03:30:00Z", end: "2026-12-14T07:00:00Z" },
			{ title: "EndedAtNow", start: "2026-12-14T05:00:00Z", end: new Date(NOW).toISOString() },
			{ title: "CurrentSlot", start: "2026-12-14T06:00:00Z", end: "2026-12-14T06:30:00Z" },
			...Array.from({ length: 5 }, (_, i) => ({
				title: `Upcoming<${i}>`, start: `2026-12-14T${7 + i < 10 ? "0" : ""}${7 + i}:00:00Z`,
				end: `2026-12-14T${7 + i < 10 ? "0" : ""}${7 + i}:30:00Z`,
			})),
			{ title: "NextOwnerDay", start: "2026-12-15T04:00:00Z", end: "2026-12-15T04:30:00Z" },
		],
		unplaced: [{ title: "UnplacedSample", minutes: 45, reason: "no_time" }],
	},
};
const render = (state) => liveFacts({ state, runtime: makeRuntime(), nowMs: NOW, tz: TZ });
const ownerBlock = (text) => {
	const lines = text.split("\n");
	const first = lines.indexOf("[소유자]");
	assert.ok(first > lines.indexOf("[조직]") && first < lines.indexOf("[실행]"));
	// The block opens with the owner's name line, which says the name is not stored; what follows is returned.
	assert.equal(lines[first + 1], "이름: 모름");
	return lines.slice(first + 2, lines.indexOf("[실행]"));
};

test("the owner block opens with the name line and then the supplied routine lines", () => {
	assert.deepEqual(ownerBlock(render(makeState({ owner: OWNER }))).slice(0, 2), OWNER.routine.lines);
});

test("live facts distinguish the three known owner activity states and omit unknown", () => {
	const block = (now) => ownerBlock(render(makeState({ owner: { ...OWNER, now } })));
	const unknown = block("unknown");
	const at = OWNER.routine.lines.length;
	const labels = ["active", "quiet", "other"].map((now) => {
		const known = block(now);
		assert.equal(known.length, unknown.length + 1);
		assert.deepEqual(known.slice(at + 1), unknown.slice(at));
		return known[at];
	});
	assert.equal(new Set(labels).size, 3);
});

test("live facts use only the five newest preferences and corrections, clipped to 80 characters each", () => {
	const text = ownerBlock(render(makeState({ owner: OWNER }))).join("\n");
	for (const list of [OWNER.profile.preferences, OWNER.profile.corrections]) {
		assert.equal(text.includes(list[0].text.slice(0, 13)), false);
		for (const { text: value } of list.slice(-5)) {
			assert.ok(text.includes(value.slice(0, 80)));
			assert.equal(text.includes(value.slice(0, 81)), false);
		}
	}
});

test("live facts name only the first five not-ended placements starting in the owner day", () => {
	const text = ownerBlock(render(makeState({ owner: OWNER }))).join("\n");
	assert.ok(text.includes("15:00-15:30 CurrentSlot"));
	for (const i of [0, 1, 2, 3]) assert.ok(text.includes(`Upcoming<${i}>`));
	for (const title of ["BeforeOwnerDay", "EndedAtNow", "Upcoming<4>", "NextOwnerDay"]) assert.equal(text.includes(title), false, title);
});

test("live facts name the unplaced goals and remaining minutes", () => {
	const text = ownerBlock(render(makeState({ owner: OWNER }))).join("\n");
	assert.ok(text.includes("UnplacedSample 45"));
	assert.equal(text.includes(OWNER.week.unplaced[0].reason), false);
});

test("old and absent organization states have no owner marker; adding the owner leaves other blocks unchanged", () => {
	const legacy = render(makeState());
	assert.equal(legacy.includes("[소유자]"), false);
	assert.equal(render(null).includes("[소유자]"), false);
	const augmented = render(makeState({ owner: OWNER }));
	assert.equal(augmented.replace(/\[소유자\]\n[\s\S]*?(?=\[실행\])/, ""), legacy);
});

test("live facts never render the owner routine count table, channel counts or screen rows", () => {
	const state = makeState({ owner: OWNER });
	const extras = {
		...OWNER, screens: [{ apps: [{ name: "RawAppName", count: 985123 }] }],
		routine: { ...OWNER.routine, table: [[985124]], channels: [{ id: "RawChannelId", total: 985125 }] },
	};
	assert.equal(render(makeState({ owner: extras })), render(state));
});

function makeChiefState() {
	const state = makeState();
	state.personas[0] = { ...state.personas[0], model: "anthropic-subscription/claude-opus-5-5", thinking: "high" };
	state.chief = {
		open: [
			{ id: "k-1", kind: "inquiry", state: "launched", createdAt: NOW - 200000, launchedAt: NOW - 130000, intent: "이번 주 일정 검토",
				progress: { n: 2, text: "캘린더를 읽는 중", at: NOW - 70000 } },
			{ id: "k-2", kind: "profile", state: "queued", createdAt: NOW - 60000, launchedAt: null, intent: null, progress: null },
			{ id: "k-5", kind: "inquiry", state: "launched", createdAt: NOW - 50000, launchedAt: NOW - 40000, intent: "견적 비교", progress: null },
		],
		recent: [
			{ id: "k-3", intent: "예산 점검", state: "answered", reason: null, at: NOW - 180000 },
			{ id: "k-4", intent: "채용 의견", state: "unanswered", reason: "ended", at: NOW - 60000 },
			{ id: "k-6", intent: "광고 점검", state: "unanswered", reason: "overdue", at: NOW - 120000 },
		],
	};
	return state;
}

const CHIEF_LINES = [
	"본 세션 모델: claude-opus-5-5 (anthropic-subscription), 생각 깊이 high",
	'하는 일: 요청 "이번 주 일정 검토" (2분째), 진행 2번, 마지막 "캘린더를 읽는 중" (1분 전)',
	"기다리는 일: 소유자 프로필 정리 (1분째)",
	'하는 일: 요청 "견적 비교" (0분째)',
	'끝난 요청: "예산 점검" 답함 (3분 전)',
	'끝난 요청: "채용 의견" 답하지 못함, 세션이 답 없이 끝남 (1분 전)',
	'끝난 요청: "광고 점검" 답하지 못함, 30분 넘김 (2분 전)',
];

test("the [총괄] block names the chief session's model, what it works on with minutes, and ended requests", () => {
	const lines = liveFacts({ state: makeChiefState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ }).split("\n");
	const at = lines.indexOf("[총괄]");
	assert.ok(at > lines.indexOf("[조직]") && at < lines.indexOf("[실행]"));
	assert.deepEqual(lines.slice(at, at + 1 + CHIEF_LINES.length), ["[총괄]", ...CHIEF_LINES]);
});

test("the [총괄] block ends with the talk's newest answer at its time in the policy zone", () => {
	const last = { at: NOW - 40 * 60000, text: "금요일 출시를 권합니다." };
	const lines = liveFacts({ state: makeChiefState(), runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ, lastAnswer: last }).split("\n");
	const at = lines.indexOf("[총괄]");
	assert.deepEqual(lines.slice(at + 1, at + 2 + CHIEF_LINES.length), [...CHIEF_LINES, "마지막 답 (14:24): 금요일 출시를 권합니다."]);
	assert.equal(chiefLines(makeChiefState(), NOW, { tz: "+00:00", last }).at(-1), "마지막 답 (05:24): 금요일 출시를 권합니다.");
});

test("with nothing open the [총괄] block says so", () => {
	const state = makeChiefState();
	state.chief = { open: [], recent: [] };
	const lines = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ }).split("\n");
	const at = lines.indexOf("[총괄]");
	assert.ok(at >= 0);
	assert.deepEqual(lines.slice(at, at + 3), ["[총괄]", CHIEF_LINES[0], "하는 일: 없음"]);
});

test("without state.chief there is no [총괄] block", () => {
	for (const chief of [null, undefined]) {
		const state = { ...makeChiefState(), chief };
		const lines = liveFacts({ state, runtime: makeRuntime(), timing: null, nowMs: NOW, tz: TZ }).split("\n");
		assert.equal(lines.includes("[총괄]"), false);
	}
});

test("chiefLines is exported and gives the same lines without the header", () => {
	const state = makeChiefState();
	assert.deepEqual(chiefLines(state, NOW), CHIEF_LINES);
	assert.deepEqual(chiefLines({ ...state, chief: null }, NOW), []);
	const noModel = makeChiefState();
	noModel.personas[0] = { ...noModel.personas[0], model: null };
	assert.deepEqual(chiefLines(noModel, NOW), CHIEF_LINES.slice(1));
	const noDepth = makeChiefState();
	noDepth.personas[0] = { ...noDepth.personas[0], thinking: undefined };
	assert.equal(chiefLines(noDepth, NOW)[0], CHIEF_LINES[0].replace(/, 생각 깊이 .*$/u, ""));
});
