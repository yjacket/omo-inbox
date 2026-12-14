import assert from "node:assert/strict";
import test from "node:test";
import { greetingText, liveFacts, overviewCard, overviewSpeech } from "../src/live-facts.mjs";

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
