import { REASON_LINES } from "./org/inquiry.mjs";
import { tzOffsetMin } from "./org/policy.mjs";

/**
 * What the voice brain is told before every turn: who is speaking, the organization as it is now, how this
 * conversation runs, and the local time. Pure: every value is passed in.
 */

const VENDOR_LABEL = { webspeech: "브라우저 음성", "openai-live": "GPT-Live", "gemini-live": "Gemini", text: "글자만", fake: "테스트" };
const PAID_STATE = { in_use: () => "사용 중", off: () => "꺼짐", no_key: () => "키 없음", failed: (reason) => `시작 실패(${reason})`, ready: () => "쓸 수 있음" };
const WEEKDAY = ["일", "월", "화", "수", "목", "금", "토"];
const STARTUP_STAGE = { survey: "조사", consult: "컨설팅", plan: "조직안", done: "끝" };
const OWNER_NOW = { active: "활동 시간대", quiet: "조용한 시간대", other: "그 밖" };
const DAY_MS = 24 * 60 * 60 * 1000;
export const FACT_LABELS = {
	self: "[나]", organization: "[조직]", chief: "[총괄]", owner: "[소유자]", runtime: "[실행]", time: "[시각]",
};

const chiefOf = (state) => state.personas.find((persona) => persona.kind === "chief");
const CHIEF_KIND_LABEL = {
	survey: "시작 조사",
	profile: "소유자 프로필 정리",
	weekplan: "주간 계획",
	onboard: "헌장 읽기",
	decide: "결정 검토",
};

function modelDisplayName(model) {
	const slash = model.lastIndexOf("/");
	return slash < 0 ? model : `${model.slice(slash + 1)} (${model.slice(0, slash)})`;
}

function teamLine(org, personas) {
	// A team that runs on another PC has no people here.
	if (org.remote) return `팀 ${org.name}: 다른 PC`;
	const head = personas.find((persona) => persona.id === org.headId);
	const roles = personas
		.filter((persona) => persona.org === org.id && persona.kind === "role")
		.map((persona) => (persona.owns[0] ? `${persona.name}(${persona.owns[0]})` : persona.name));
	const goals = org.goals.filter((goal) => goal.state === "open").map((goal) => goal.title);
	const members = roles.length ? `담당자 ${roles.join(", ")}` : "담당자 없음";
	const aims = goals.length ? `목표 ${goals.join(", ")}` : "목표 없음";
	return `팀 ${org.name}: 리더 ${head.name}, ${members}; ${aims}`;
}

function organizationLines(state) {
	if (!state) return ["팀이 아직 없습니다."];
	const { startup } = state;
	const consultant = state.personas.find((persona) => persona.kind === "consultant");
	const openWork = Object.entries(state.counts)
		.filter(([key]) => key !== "done" && key !== "cancelled")
		.reduce((sum, [, count]) => sum + count, 0);
	return [
		`상태: ${state.paused ? "멈춤" : "가동 중"}`,
		...(startup ? [`시작 단계: ${STARTUP_STAGE[startup.stage]}${startup.held ? " (대기)" : ""}`] : []),
		`팀 ${state.orgs.length}개, 총괄 포함 재직 ${state.personas.length}명`,
		...(consultant ? [`컨설턴트: ${consultant.name}`] : []),
		...state.orgs.map((org) => teamLine(org, state.personas)),
		`열린 일 ${openWork}건, 기다리는 결정 ${state.openProposals}건`,
	];
}

/** "HH:MM" of an instant in the policy time zone. */
function hhmm(ms, tz) {
	return new Date(ms + tzOffsetMin(tz) * 60 * 1000).toISOString().slice(11, 16);
}

function dateLine(nowMs, tz) {
	const at = new Date(nowMs + tzOffsetMin(tz) * 60 * 1000);
	const pad = (n) => String(n).padStart(2, "0");
	const date = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
	return `${date} ${WEEKDAY[at.getUTCDay()]} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} (${tz})`;
}

function ownerLines({ routine, now, day, profile, week }, nowMs, tz) {
	const lines = [...routine.lines];
	if (Object.hasOwn(OWNER_NOW, now)) lines.push(`지금: ${OWNER_NOW[now]}`);
	for (const [key, label] of [["preferences", "선호"], ["corrections", "정정"]]) {
		for (const { text } of (profile[key] ?? []).slice(-5)) lines.push(`${label}: ${text.slice(0, 80)}`);
	}

	const today = (week.placements ?? [])
		.map(({ start, end, title }) => ({ start: Date.parse(start), end: Date.parse(end), title }))
		.filter(({ start, end }) => start >= day.start && start < day.start + DAY_MS && end > nowMs)
		.slice(0, 5);
	if (today.length) lines.push(`오늘 내 시간: ${today.map(({ start, end, title }) => `${hhmm(start, tz)}-${hhmm(end, tz)} ${title}`).join(", ")}`);
	if (week.unplaced?.length) lines.push(`못 놓은 내 시간: ${week.unplaced.map(({ title, minutes }) => `${title} ${minutes}분`).join(", ")}`);
	return lines;
}

export function liveFacts({ state, runtime, timing, nowMs, tz, lastAnswer = null }) {
	const lines = [FACT_LABELS.self];
	if (state) {
		const chief = chiefOf(state);
		lines.push(`이름: ${chief.name}`, "역할: 소유자의 총괄비서");
		if (chief.mission) lines.push(`임무: ${chief.mission}`);
	} else {
		lines.push("역할: 소유자의 음성비서");
	}
	lines.push(FACT_LABELS.organization, ...organizationLines(state));
	if (state?.chief != null) lines.push(FACT_LABELS.chief, ...chiefLines(state, nowMs, { tz, last: lastAnswer }));
	// The owner's name is not stored anywhere: saying so keeps the brain from lending him its own.
	if (state?.owner) lines.push(FACT_LABELS.owner, "이름: 모름", ...ownerLines(state.owner, nowMs, tz));
	lines.push(FACT_LABELS.runtime, `음성: ${VENDOR_LABEL[runtime.vendor]}`);
	if (runtime.liveModel) {
		const { model, backend } = runtime.liveModel;
		const provider = runtime.vendor === "openai-live" ? "OpenAI" : "Google";
		lines.push(`두뇌 모델: ${model} (${provider})`);
		if (backend != null) lines.push(`도구 처리 모델: ${backend} (${provider})`);
	} else {
		const { model, thinking } = runtime.brain;
		lines.push(`두뇌 모델: ${modelDisplayName(model)}, 생각 깊이 ${thinking}`);
	}
	for (const { kind, state: paidState, reason } of runtime.paid) lines.push(`${VENDOR_LABEL[kind]}: ${PAID_STATE[paidState](reason)}`);
	if (timing) {
		const seconds = (ms) => (ms / 1000).toFixed(1);
		lines.push(`직전 답: 대기 ${seconds(timing.waitMs)}초, 모델 ${seconds(timing.modelMs)}초, 호출 ${timing.calls}번`);
	}
	lines.push(FACT_LABELS.time, dateLine(nowMs, tz));
	return lines.join("\n");
}

/** `last` is the newest answer the chief gave to a request of this talk, `{at, text}`, or null; `tz` places its time. */
export function chiefLines(state, nowMs, { tz, last = null } = {}) {
	if (state?.chief == null) return [];
	const lines = [];
	const chief = chiefOf(state);
	if (typeof chief?.model === "string") {
		const depth = typeof chief.thinking === "string" ? `, 생각 깊이 ${chief.thinking}` : "";
		lines.push(`본 세션 모델: ${modelDisplayName(chief.model)}${depth}`);
	}
	const labelOf = (kind, intent) => (kind === "inquiry" ? `요청 "${intent}"` : (CHIEF_KIND_LABEL[kind] ?? kind));
	const minutesSince = (time) => Math.max(0, Math.floor((nowMs - time) / 60000));
	if (state.chief.open.length === 0) lines.push("하는 일: 없음");
	for (const entry of state.chief.open) {
		if (entry.state === "launched") {
			const said = entry.progress ? `, 진행 ${entry.progress.n}번, 마지막 "${entry.progress.text}" (${minutesSince(entry.progress.at)}분 전)` : "";
			lines.push(`하는 일: ${labelOf(entry.kind, entry.intent)} (${minutesSince(entry.launchedAt)}분째)${said}`);
		} else if (entry.state === "queued") lines.push(`기다리는 일: ${labelOf(entry.kind, entry.intent)} (${minutesSince(entry.createdAt)}분째)`);
	}
	for (const entry of state.chief.recent) {
		const result = entry.state === "answered" ? "답함" : `답하지 못함, ${REASON_LINES[entry.reason]}`;
		lines.push(`끝난 요청: "${entry.intent}" ${result} (${minutesSince(entry.at)}분 전)`);
	}
	if (last) lines.push(`마지막 답 (${hhmm(last.at, tz)}): ${last.text}`);
	return lines;
}

/** What the chief says first when a talk starts. */
export function greetingText({ state }) {
	if (!state) return "음성비서입니다. 말씀하세요.";
	const { name } = chiefOf(state);
	if (state.paused) return `${name}입니다. 조직이 멈춰 있습니다.`;
	if (state.openProposals > 0) return `${name}입니다. 결정 ${state.openProposals}건이 기다립니다.`;
	if (state.startup?.stage === "survey" || state.startup?.stage === "consult") return `${name}입니다. 조직을 구성 중입니다.`;
	return `${name}입니다. 말씀하세요.`;
}

/** The roster card for the screen. */
export function overviewCard(state) {
	return { title: "팀", lines: organizationLines(state) };
}

/** The roster as one spoken sentence: every team with its leader and its members by name. */
export function overviewSpeech(state) {
	if (state.orgs.length === 0) return "팀이 아직 없습니다.";
	const teams = state.orgs.map((org) => {
		if (org.remote) return `${org.name} 다른 PC`;
		const head = state.personas.find((persona) => persona.id === org.headId);
		const roles = state.personas.filter((persona) => persona.org === org.id && persona.kind === "role").map((persona) => persona.name);
		return `${org.name} 리더 ${head.name}${roles.length ? `, 담당자 ${roles.join(", ")}` : ""}`;
	});
	return `팀 구성: ${teams.join("; ")}.`;
}
