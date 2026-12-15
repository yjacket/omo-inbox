import { cardDictation, cardVendorInput, stopCardDictation } from "./live-vendors.js";

/*
 * 팀 (web/org.html). Reads the organization routes and draws eight sections. Every action is one owner
 * command posted to /api/org/cmd; text from the server enters the page as text nodes only.
 */

const POST_HEADERS = { "content-type": "application/json", "x-inbox": "1" };
const REFRESH_MS = 10000;
const MINUTE_MS = 60000;
// How long a placeholder stays unseen (--sk-delay): the board's first drawing waits no longer than that for its reads.
const FIRST_DRAW_MS = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--sk-delay"));

// A page cannot import src/org, so the server's enum values are repeated here as the keys of their labels.
const VENDORS = [
	{ kind: "webspeech", label: "브라우저 음성", to: "브라우저 음성 인식으로" },
	{ kind: "openai-live", label: "GPT-Live", to: "OpenAI로" },
	{ kind: "gemini-live", label: "Gemini", to: "Google로" },
];
const PERIODS = new Map([["quarter", "분기 목표"], ["month", "월간 목표"], ["week", "주간 목표"]]);
// An organization plan also names the year goals the team blocks leave out.
const PLAN_PERIODS = new Map([["year", "연간 목표"], ...PERIODS]);
const STAGES = [["survey", "조사"], ["consult", "컨설팅"], ["plan", "조직안"], ["done", "끝"]];
// How long the finished start-up stays on the board.
const DONE_SHOWN_MS = 24 * 60 * 60000;
const GOAL_STATES = { met: "달성", missed: "미달", dropped: "접음" };
const LEVELS = { ok: "정상", warn: "곧 한도", stop: "한도 도달" };
const KINDS = { chief: "총괄", head: "리더", consultant: "컨설턴트" };
const PROFILE_LISTS = [["preferences", "선호"], ["corrections", "정정"]];
// Why a source cannot be read, by the observer's reason code.
const SOURCE_REASONS = { no_key: "키 없음", refused: "키 거부", timeout: "응답 없음", unreachable: "연결 안 됨", bad_answer: "답을 읽지 못함", no_events: "기록 없음" };
const WORK_GROUPS = [
	["decide", "결정 대기"],
	["check", "점검 중"],
	["coord", "조율 중"],
	["active", "진행 중"],
	["assigned", "배정됨"],
	["routed", "배정 중"],
	["ready", "준비됨"],
	["intake", "접수"],
	["hold", "보류"],
	["done", "끝남"],
	["cancelled", "취소됨"],
];
const CLOSED_WORK = new Set(["done", "cancelled"]);
const REPORTED = new Set(["decide", "done"]);
const EVENTS = {
	created: "접수",
	confirmed: "확정",
	routed: "리더에게 전달",
	assigned: "배정",
	delivered: "실행",
	acked: "시작",
	progress: "진행",
	coord_requested: "조율 요청",
	coord_resolved: "조율 끝",
	reported: "보고",
	checked: "점검",
	demand: "재촉",
	decided: "결정",
	done: "끝",
	held: "보류",
	resumed: "재개",
	cancelled: "취소",
	reminded: "알림",
	overdue: "기한 넘김",
	split: "나눔",
	noted: "메모",
	reassigned: "다시 배정",
	heard: "들음",
	joined: "합침",
};
// The live page's words for the same effects.
const EFFECTS = { spend: "돈을 씀", irreversible: "되돌릴 수 없음", public: "외부로 나감" };
const REFUSALS = {
	banned_name: "쓸 수 없는 이름입니다",
	duplicate_name: "이미 있는 이름입니다",
	bad_name: "이름을 적어 주세요",
	bad_state: "이미 처리된 건입니다",
	exists: "이미 만들어져 있습니다",
	offline: "서버에 보내지 못했습니다",
	unknown_org: "없는 팀입니다",
	remote_persona: "원격 팀에는 채용할 수 없습니다",
	bad_job: "맡는 일을 한 줄로 적어 주세요",
	bad_budget: "주 예산은 0 이상이어야 합니다",
	bad_model: "선택할 수 없는 모델입니다",
	effort_floor: "선택할 수 없는 생각 깊이입니다",
	bad_preset: "선택할 수 없는 프리셋입니다",
	home_exists: "담당자의 홈이 이미 있습니다",
	not_fireable: "총괄과 리더는 해고할 수 없습니다",
	busy: "남은 일과 세션을 먼저 끝내 주세요",
	consultant_exists: "컨설턴트가 이미 있습니다",
	stale_card: "내용이 바뀌었습니다",
	stale_revision: "더 새 안이 있습니다",
	over_budget: "리더 예산이 팀 예산보다 큽니다",
	remote_org: "다른 PC의 팀입니다",
	publication_failed: "만들지 못했습니다 · 바뀐 것은 없습니다",
	bad_choice: "수정 요청 내용을 적어 주세요",
	not_found: "이미 없는 항목입니다",
	bad_goal: "목표 내용을 확인해 주세요",
	bad_profile: "지울 수 없는 항목입니다",
};

const URLS = {
	state: () => "/api/org/state",
	proposals: () => "/api/org/proposals",
	digest: () => "/api/org/digest",
	work: () => "/api/org/work",
	calendar: () => `/api/org/calendar?from=${encodeURIComponent(new Date().toISOString())}`,
	skills: () => "/api/org/skills",
};
const BOARD_READS = ["proposals", "digest", "work", "calendar", "skills"];

const data = { state: null, proposals: null, digest: null, work: null, calendar: null, skills: null };
const failed = new Set();
const asked = {};
const drawn = {};
const busy = new Set();
const refused = new Map();
const openPeople = new Set();
const fireReceipts = new Map();
const forgetReceipts = new Map();
const teamReceipts = new Map();
const openWork = new Set();
const openGroups = new Set();
const records = new Map();
const hearing = new Set();
let pendingHash = location.hash;
let renaming = null;
let firing = null;
let removingTeam = null;
let forgetting = null;
let timer = null;
let boardShown = false;
// The stylesheet's breakpoint for the aside beside the main column.
const wide = matchMedia("(min-width: 1024px)");

const $ = (id) => document.getElementById(id);

function h(tag, attrs, ...children) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs || {})) {
		if (value == null || value === false) continue;
		el.setAttribute(key, value === true ? "" : value);
	}
	for (const child of children.flat(Infinity)) {
		if (child == null || child === false) continue;
		el.append(child instanceof Node ? child : String(child));
	}
	return el;
}

// --- text -----------------------------------------------------------------------------------------------

function monthDay(date) {
	return `${date.getMonth() + 1}월 ${date.getDate()}일`;
}

function clock(date) {
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function stamp(ms) {
	const date = new Date(ms);
	return `${monthDay(date)} ${clock(date)}`;
}

function relativeTime(ms) {
	const minutes = Math.floor((Date.now() - ms) / MINUTE_MS);
	if (minutes < 1) return "방금";
	if (minutes < 60) return `${minutes}분 전`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}시간 전`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}일 전`;
	return monthDay(new Date(ms));
}

function span(ms) {
	const minutes = Math.floor(ms / MINUTE_MS);
	if (minutes < 60) return `${minutes}분`;
	const hours = Math.floor(minutes / 60);
	return hours < 24 ? `${hours}시간` : `${Math.floor(hours / 24)}일`;
}

function slot(item) {
	const start = new Date(item.start);
	const end = new Date(item.end);
	const sameDay = start.toDateString() === end.toDateString();
	return sameDay ? `${monthDay(start)} ${clock(start)}–${clock(end)}` : `${stamp(start)} – ${stamp(end)}`;
}

function usd(amount) {
	const cents = amount > 0 ? Math.max(0.01, Math.round(amount * 100) / 100) : 0;
	return `$${cents.toLocaleString("en-US", { minimumFractionDigits: Number.isInteger(cents) ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function refusalText(code) {
	return REFUSALS[code] ?? `처리하지 못했습니다 · ${code}`;
}

const personaOf = (id) => data.state.personas.find((persona) => persona.id === id);
const nameOf = (id) => personaOf(id)?.name ?? id;
const orgName = (id) => data.state.orgs.find((org) => org.id === id)?.name ?? id;
/** A preset by the catalog's name for it; its id stands in until the catalog is read and for a preset the catalog lacks. */
const presetName = (id) => data.skills?.presets.find((preset) => preset.id === id)?.name ?? id;

/** An event names who acted by persona id, or as owner or system. */
function actorName(by) {
	if (by === "owner") return "나";
	return by === "system" ? "시스템" : nameOf(by);
}

// --- requests -------------------------------------------------------------------------------------------

async function read(name) {
	const turn = (asked[name] = (asked[name] ?? 0) + 1);
	try {
		const res = await fetch(URLS[name](), { headers: { accept: "application/json" }, cache: "no-store" });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const body = await res.json();
		if (turn !== asked[name]) return;
		data[name] = body;
		failed.delete(name);
	} catch (error) {
		if (turn !== asked[name]) return;
		failed.add(name);
		console.error(`org: ${name} not loaded`, error);
	}
}

/**
 * The board is first shown whole: drawn section by section as each read answered, the sections pushed one another
 * down in the first frames. A read that takes longer than a placeholder stays unseen is not waited for.
 */
async function refresh() {
	await read("state");
	if (boardShown || !data.state?.exists) render();
	if (!data.state?.exists) return;
	const reads = Promise.all(
		BOARD_READS.map((name) =>
			read(name).then(() => {
				if (boardShown) render();
			}),
		),
	);
	if (!boardShown) {
		await Promise.race([reads, new Promise((resolve) => setTimeout(resolve, FIRST_DRAW_MS))]);
		boardShown = true;
		render();
	}
	await reads;
}

async function post(path, body) {
	let res;
	try {
		res = await fetch(path, { method: "POST", headers: POST_HEADERS, body: JSON.stringify(body) });
	} catch (error) {
		console.error(`org: ${path} not sent`, error);
		return { ok: false, code: "offline" };
	}
	// A body that is no JSON is reported by its status.
	const answer = await res.json().catch(() => null);
	if (answer !== null && typeof answer === "object" && (res.ok || typeof answer.code === "string")) return answer;
	return { ok: false, code: answer?.error ?? `http_${res.status}` };
}

function commandId() {
	return `page-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function command(verb, args, confirm) {
	return post("/api/org/cmd", confirm ? { commandId: commandId(), verb, args, confirm } : { commandId: commandId(), verb, args });
}

/** A command the server refuses with needs_tap is sent again with a token once the sheet is accepted; null when it is not. */
async function send(verb, args, tap) {
	const first = await command(verb, args);
	if (first.ok || first.code !== "needs_tap") return first;
	const token = await confirmTap(tap);
	return token === null ? null : command(verb, args, token);
}

/** One press, one request: the same action is not started again while it runs. */
async function run(key, task) {
	if (busy.has(key)) return;
	busy.add(key);
	refused.delete(key);
	render();
	let result = null;
	try {
		result = await task();
	} finally {
		busy.delete(key);
	}
	if (result !== null && !result.ok) refused.set(key, result.code);
	await refresh();
	return result;
}

function setStatus(el, code, receipt) {
	const details = [
		receipt?.workIds?.length ? `남은 업무: ${receipt.workIds.join(", ")}` : null,
		receipt?.sessionIds?.length ? `남은 세션: ${receipt.sessionIds.join(", ")}` : null,
		receipt?.personaIds?.length ? `남은 담당자: ${receipt.personaIds.join(", ")}` : null,
		receipt?.proposalIds?.length ? `남은 결정: ${receipt.proposalIds.join(", ")}` : null,
		receipt?.warnings?.length ? `완료 · 경고: ${receipt.warnings.join(", ")}` : null,
	];
	el.textContent = [code ? refusalText(code) : null, ...details].filter(Boolean).join(" · ");
	if (code) el.dataset.code = code;
	else delete el.dataset.code;
}

function noteLine(key) {
	const code = refused.get(key);
	return h("p", { class: "status is-error", role: "status", "data-code": code }, code ? refusalText(code) : null);
}

const lock = (key) => (busy.has(key) ? "true" : null);

// --- the confirm sheet ----------------------------------------------------------------------------------

/** The sheet names what the tap does; its button, labelled with the action, is the tap. */
function confirmTap({ title, lines, action, subject, revision, choice, text, cardEpoch }) {
	const sheet = $("confirmSheet");
	const ok = $("confirmOk");
	const cancel = $("confirmClose");
	$("confirmTitle").textContent = title;
	$("confirmLines").replaceChildren(...lines.map((line) => h("p", null, line)));
	ok.textContent = action;
	setStatus($("confirmStatus"), null);
	return new Promise((resolve) => {
		let asking = false;
		const done = (token) => {
			ok.removeEventListener("click", accept);
			cancel.removeEventListener("click", dismiss);
			sheet.removeEventListener("close", dismiss);
			sheet.removeEventListener("click", outside);
			if (sheet.open) sheet.close();
			resolve(token);
		};
		const dismiss = () => done(null);
		const outside = (event) => {
			if (event.target === sheet) done(null);
		};
		const accept = async () => {
			if (asking) return;
			asking = true;
			ok.setAttribute("aria-disabled", "true");
			const granted = await post("/api/org/confirm", { subject, revision, choice, text, cardEpoch });
			asking = false;
			ok.removeAttribute("aria-disabled");
			if (typeof granted.token === "string") done(granted.token);
			else setStatus($("confirmStatus"), granted.code);
		};
		ok.addEventListener("click", accept);
		cancel.addEventListener("click", dismiss);
		sheet.addEventListener("close", dismiss);
		sheet.addEventListener("click", outside);
		sheet.showModal();
		// Enter on a sheet that just opened must not accept it.
		$("confirmTitle").focus();
	});
}

/** What a decision's effect is, in words: the reason a tap is asked for. */
function effectsOf(effect) {
	const labels = [EFFECTS[effect.kind]];
	if (effect.reversible !== "yes" && effect.kind !== "irreversible") labels.push(EFFECTS.irreversible);
	return labels.filter(Boolean);
}

// --- actions --------------------------------------------------------------------------------------------

function answer(proposalId, revision, cardEpoch, choice, text) {
	const proposal = data.proposals.items.find((entry) => entry.id === proposalId);
	if (!proposal || (choice === null && !text?.trim())) return;
	const shown = proposal.revisions.find((entry) => entry.n === revision);
	const option = (shown?.options ?? proposal.options).find((entry) => entry.value === choice);
	const args = { proposalId, revision, choice, text, via: "screen" };
	const subject = { type: "proposal", id: proposalId };
	return run(`proposal:${proposalId}`, async () => {
		const policyTap = data.state.policy.decision.tap.includes(proposal.effect.kind) || proposal.effect.reversible !== "yes";
		const tap = {
			title: proposal.question,
			lines: [...proposalTerms(proposal.question, shown), option?.effectLine ?? proposal.textEffectLine, option?.why, text, effectsOf(proposal.effect).join(" · ")].filter(Boolean),
			action: option?.label ?? "답변 보내기",
			subject,
			revision,
			choice,
			text,
			cardEpoch,
		};
		const grant = policyTap ? { token: await confirmTap(tap) } : await post("/api/org/confirm", { subject, revision, choice, text, cardEpoch });
		if (!grant.token) return policyTap ? null : grant;
		return command("proposal.answer", args, grant.token);
	});
}

function setVendor(kind) {
	const vendor = VENDORS.find((entry) => entry.kind === kind);
	const allowed = data.state.policy.voice.allowed;
	const on = !allowed.includes(kind);
	const value = on ? [...allowed, kind] : allowed.filter((entry) => entry !== kind);
	return run("policy:voice.allowed", () =>
		send("policy.set", { key: "voice.allowed", value }, {
			title: vendor.label,
			lines: [on ? `말한 내용이 ${vendor.to} 나갑니다` : "이 업체로는 음성 대화를 하지 않습니다"],
			action: on ? "켜기" : "끄기",
			subject: { type: "policy", id: "voice.allowed" },
			choice: JSON.stringify(value),
		}),
	);
}

async function pause() {
	const result = await run("pause", () => command("kernel.pause", {}));
	// The 멈춤 line is the state and holds its undo, so it is what the owner sees next.
	if (result?.ok) $("resume").focus();
}

/** A form that is not redrawn: its button is locked while the command runs and the refusal lands in its status line. */
async function submit(key, button, status, task) {
	if (busy.has(key)) return null;
	busy.add(key);
	button.setAttribute("aria-disabled", "true");
	setStatus(status, null);
	const result = await task();
	busy.delete(key);
	button.removeAttribute("aria-disabled");
	setStatus(status, result.ok ? null : result.code, result);
	return result;
}

// --- 팀 -----------------------------------------------------------------------------------------------

/** What was used of the week's cap: a bar of the share, the two figures and the server's level in words. */
function budgetOf(entity) {
	const used = entity.usedUsd;
	const cap = entity.budget.usd;
	// A cap of 0 is reached by anything used at all: level() of src/org/budget.mjs.
	const share = cap > 0 ? Math.min(1, used / cap) : used > 0 ? 1 : 0;
	return h(
		"span",
		{ class: "budget", "data-level": entity.budgetLevel },
		h("span", { class: "bar", "aria-hidden": "true" }, share > 0 ? h("i", { style: `width:${(share * 100).toFixed(1)}%` }) : null),
		h("span", { "data-spent": true }, `${usd(used)} / 주 ${usd(cap)}`),
		h("span", { class: "level" }, LEVELS[entity.budgetLevel]),
	);
}

const fact = (label, value) => h("div", null, h("dt", null, label), h("dd", null, value));
const none = () => h("span", { class: "none" }, "없음");
const plainList = (entries) => (entries.length ? h("ul", { class: "plain" }, ...entries.map((entry) => h("li", null, entry))) : none());

/** A week goal's own minutes: the owner's time the week plan places for it. */
const ownTime = (goal) => (goal.period === "week" && goal.ownerMinutes > 0 ? `· 내 시간 ${goal.ownerMinutes}분` : null);

function goalLine(goal) {
	const parts = [goal.title, goal.target == null ? null : `(${goal.target})`, goal.due ? `~${monthDay(new Date(goal.due))}` : null, ownTime(goal)];
	return [parts.filter(Boolean).join(" "), GOAL_STATES[goal.state] ? [" ", h("span", { class: "chip chip-ended" }, GOAL_STATES[goal.state])] : null];
}

function goalTree(goals) {
	const visible = goals.filter((goal) => PERIODS.has(goal.period));
	if (!visible.length) return null;
	const order = [...PERIODS.keys()];
	const byId = new Map(visible.map((goal) => [goal.id, goal]));
	const children = new Map();
	for (const goal of visible) {
		const parent = byId.get(goal.parent);
		const key = parent && order.indexOf(parent.period) === order.indexOf(goal.period) - 1 ? parent.id : null;
		if (!children.has(key)) children.set(key, []);
		children.get(key).push(goal);
	}
	const render = (id) => children.has(id) ? h("ul", { class: "goal-tree" }, ...children.get(id).map((goal) =>
		h("li", { "data-goal": goal.id, "data-period": goal.period }, h("span", { class: "meta" }, PERIODS.get(goal.period)),
			" ", goalLine(goal), render(goal.id)),
	)) : null;
	return render(null);
}

function editSettings(title, key, fields, action, submitText = "저장") {
	const dialog = h("dialog", { class: "sheet", "aria-label": title });
	const status = h("p", { class: "status is-error", role: "status" });
	const save = h("button", { type: "submit", class: "btn" }, submitText);
	const close = h("button", { type: "button", class: "ctl" }, "닫기");
	const form = h("form", { class: "sheet-in" }, h("h2", null, title), ...fields.map(([label, input]) =>
		h("label", { class: "field" }, h("span", { class: "label" }, label), input)), status,
		h("div", { class: "sheet-row" }, save, close));
	close.addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", () => dialog.remove(), { once: true });
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const result = await submit(key, save, status, () => action(form.elements));
		if (!result?.ok) return;
		if (result.warnings?.length) save.disabled = true;
		else dialog.close();
		await refresh();
	});
	dialog.append(form);
	$("app").append(dialog);
	dialog.showModal();
}

function selectOf(name, entries, value) {
	const select = h("select", { name }, ...entries.map(([id, label]) => h("option", { value: id }, label)));
	if (entries.some(([id]) => id === value)) select.value = value;
	return select;
}

function openGoalSetup(orgId) {
	const org = data.state.orgs.find((entry) => entry.id === orgId && !entry.remote);
	if (!org) return;
	const title = h("input", { name: "title", required: true });
	const period = selectOf("period", [...PERIODS], "quarter");
	const minutes = h("input", { name: "ownerMinutes", type: "number", min: "1", max: "10080", step: "1", inputmode: "numeric" });
	editSettings(`${org.name} 목표 설정`, `goals:${org.id}`, [
		["기간", period],
		["목표", title],
		["내 시간(분)", minutes],
	], (fields) => {
		const text = fields.title.value.trim();
		if (!text) return { ok: false, code: "bad_goal" };
		const goal = { id: commandId(), title: text, period: fields.period.value, weight: 3 };
		// Only a week goal is planned in the owner's own time.
		if (goal.period === "week" && fields.ownerMinutes.valueAsNumber >= 1) goal.ownerMinutes = fields.ownerMinutes.valueAsNumber;
		return command("goal.set", { org: org.id, goal });
	});
	const field = minutes.closest("label");
	const showMinutes = () => {
		field.hidden = period.value !== "week";
	};
	period.addEventListener("input", showMinutes);
	showMinutes();
}

function openTeamRename(orgId) {
	const org = data.state.orgs.find((entry) => entry.id === orgId && !entry.remote);
	if (!org) return;
	editSettings(`${org.name} 이름 바꾸기`, `team-rename:${org.id}`, [
		["이름", h("input", { name: "name", required: true, autocomplete: "off", value: org.name })],
	], (fields) => command("team.rename", { org: org.id, name: fields.name.value.trim() }));
}

/** 없애기 asks inside the block, as 해고 does in a roster row; a refusal and its id lists stay in the block's status line. */
function teamControls(org, setup) {
	const key = `team-remove:${org.id}`;
	const attrs = { type: "button", class: "ctl", "aria-disabled": lock(key) };
	const status = h("p", { class: "status is-error", role: "status", "data-team-status": org.id });
	const receipt = teamReceipts.get(org.id);
	if (receipt) setStatus(status, receipt.code, receipt);
	return [
		h("div", { class: "row-actions" }, ...(removingTeam !== org.id
			? [
				setup,
				h("button", { type: "button", class: "ctl", "data-team-rename": org.id, "data-fk": `team-rename:${org.id}` }, "이름 바꾸기"),
				h("button", { ...attrs, "data-team-remove": org.id, "data-fk": key }, "없애기"),
			]
			: [
				h("span", null, `${org.name} 팀을 없앨까요?`),
				h("button", { ...attrs, "data-team-remove-confirm": org.id, "data-fk": key }, "없애기"),
				h("button", { ...attrs, "data-team-remove-cancel": org.id }, "취소"),
			])),
		status,
	];
}

async function removeTeam(id) {
	if (removingTeam !== id) return;
	const receipt = await confirmed(`team-remove:${id}`, teamReceipts, id, () => command("team.remove", { org: id }));
	if (!receipt) return;
	if (removingTeam === id) removingTeam = null;
	await refresh();
}

function drawOrgs() {
	const { orgs } = data.state;
	$("orgsSum").textContent = orgs.length ? `${orgs.length}개` : "";
	if (orgs.length === 0) return [h("p", { class: "empty" }, "팀이 없습니다")];
	return orgs.map((org) => {
		const facts = [];
		if (!org.remote) {
			facts.push(fact("리더", org.headId ? nameOf(org.headId) : none()));
			facts.push(fact("예산", budgetOf(org)));
		}
		const goals = goalTree(org.goals);
		const setup = goals ? null : h("button", { type: "button", class: "ctl", "data-goal-setup": org.id, "data-fk": `goals:${org.id}` }, "목표 설정");
		return h(
			"article",
			{ class: "block", "data-org": org.id },
			h("div", { class: "row-head" }, h("h3", null, org.name), org.remote ? h("span", { class: "chip chip-working" }, "다른 PC") : null),
			facts.length ? h("dl", { class: "facts" }, ...facts) : null,
			goals ? h("div", { class: "org-goals" }, goals) : null,
			org.remote ? null : teamControls(org, setup),
		);
	});
}

// --- 담당자 ---------------------------------------------------------------------------------------------

function openModel(personaId) {
	const persona = data.state.personas.find((entry) => entry.id === personaId && entry.state === "active");
	if (!persona) return;
	const { models, thinkingLevels } = data.state.modelOptions;
	const model = selectOf("model", [["", "기본 모델"], ...models.map((id) => [id, id])], persona.model ?? "");
	if (persona.model && !models.includes(persona.model)) {
		model.prepend(h("option", { value: persona.model, disabled: true }, `${persona.model} (사용할 수 없음)`));
		model.value = persona.model;
	}
	editSettings(`${persona.name} 모델 설정`, `model:${persona.id}`, [
		["모델", model],
		["사고 수준", selectOf("thinking", thinkingLevels.map((level) => [level, level]), persona.thinking)],
	], (fields) => command("registry.update", { personaId, patch: { model: fields.model.value || null, thinking: fields.thinking.value } }));
}

function openHire() {
	const { orgs, modelOptions, policy } = data.state;
	const teams = orgs.filter(({ remote }) => !remote).map(({ id, name }) => [id, name]);
	if (!teams.length) return;
	const { models, thinkingLevels } = modelOptions;
	// A catalog that could not be read leaves the field out, and the server gives the hire its default preset.
	const presets = (data.skills?.presets ?? []).map(({ id, name }) => [id, name]);
	editSettings("채용", "hire", [
		["팀", selectOf("org", teams)],
		["이름", h("input", { name: "name", required: true })],
		["맡는 일", h("input", { name: "job", required: true })],
		["모델", selectOf("model", [["", "기본 모델"], ...models.map((id) => [id, id])])],
		["생각 깊이", selectOf("thinking", thinkingLevels.map((level) => [level, level]), "high")],
		["주 예산 (USD)", h("input", { name: "budget", type: "number", min: "0", step: "any", required: true, value: policy.budget.seeds.role })],
		...(presets.length ? [["프리셋", selectOf("preset", presets, data.skills.defaults.role)]] : []),
	], (fields) => command("persona.hire", {
		org: fields.org.value, name: fields.name.value.trim(), job: fields.job.value.trim(),
		model: fields.model.value || undefined, thinking: fields.thinking.value, budget: fields.budget.valueAsNumber,
		preset: fields.preset?.value,
	}), "채용");
}

function fireControls(persona) {
	const id = persona.id;
	const key = `fire:${id}`;
	const attrs = { type: "button", class: "ctl", "aria-disabled": lock(key) };
	const status = h("p", { class: "status is-error", role: "status", "data-fire-status": id });
	const receipt = fireReceipts.get(id);
	if (receipt) setStatus(status, receipt.code, receipt);
	return [
		h("div", { class: "row-actions" }, ...(firing !== id
			? [h("button", { ...attrs, "data-fire": id, "data-fk": key }, "해고")]
			: [
				h("span", null, `${persona.name} 담당자를 해고할까요?`),
				h("button", { ...attrs, "data-fire-confirm": id, "data-fk": key }, "해고"),
				h("button", { ...attrs, "data-fire-cancel": id }, "취소"),
			])),
		status,
	];
}

/** The command of an inline confirm (해고, 없애기): sent once; a refusal is kept for the status line of its row. */
async function confirmed(key, receipts, id, task) {
	if (busy.has(key)) return null;
	busy.add(key);
	receipts.delete(id);
	render();
	const receipt = await task();
	busy.delete(key);
	if (receipt.ok) return receipt;
	receipts.set(id, receipt);
	render();
	return null;
}

async function firePersona(id) {
	if (firing !== id) return;
	setStatus($("peopleStatus"), null);
	const receipt = await confirmed(`fire:${id}`, fireReceipts, id, () => command("persona.fire", { personaId: id }));
	if (!receipt) return;
	if (firing === id) firing = null;
	setStatus($("peopleStatus"), null, receipt);
	await refresh();
}

/** A persona's skills by name, comma separated; a name keeps its comma and stays whole on its line (.skills). */
const skillList = (names) => h("span", { class: "id skills" }, ...names.map((name, index) => [index ? " " : null, h("span", null, index < names.length - 1 ? `${name},` : name)]));

function personRow(persona) {
	const key = `person:${persona.id}`;
	const facts = [
		h(
			"span",
			{ class: "row-head" },
			h("span", { class: "title" }, persona.name),
			KINDS[persona.kind] ? h("span", { class: "chip chip-working" }, KINDS[persona.kind]) : null,
			persona.state === "active" && !persona.memoryReady ? h("span", { class: "chip chip-working", "data-first-run": true }, "첫 가동 대기") : null,
		),
		h("span", { class: persona.running > 0 ? "side on" : "side" }, `실행 ${persona.running}`),
		h(
			"span",
			{ class: "meta" },
			persona.role !== persona.kind ? [h("span", { "data-role": true }, persona.role), " · "] : null,
			persona.model ? h("span", { class: "id" }, persona.model) : "기본 모델",
			` · ${persona.thinking}`,
		),
		budgetOf(persona),
	];
	const attrs = { class: "row person", "data-id": persona.id };
	return h(
		"details",
		{ ...attrs, open: openPeople.has(persona.id) },
		h("summary", { "data-fk": key }, ...facts),
		h(
			"div",
			{ class: "detail" },
			h("dl", { class: "facts", "data-skills": true }, fact("스킬", persona.skills.length ? skillList(persona.skills) : none())),
			h(
				"div",
				{ class: "row-actions" },
				h("button", { type: "button", class: "ctl", "data-rename": persona.id, "data-fk": `rename:${persona.id}` }, "이름 바꾸기"),
				persona.state === "active"
					? h("button", { type: "button", class: "ctl", "data-model": persona.id, "data-fk": `model:${persona.id}` }, "모델 설정")
					: null,
			),
			persona.kind === "role" || persona.kind === "consultant" ? fireControls(persona) : null,
			noteLine(key),
		),
	);
}

function drawPeople() {
	const { orgs } = data.state;
	const personas = data.state.personas.filter((persona) => persona.state === "active");
	$("peopleSum").textContent = `${personas.length}명`;
	// 채용 waits for the catalog's first answer, so its form is never opened before its presets are known.
	$("hire").disabled = !orgs.some(({ remote }) => !remote) || (data.skills === null && !failed.has("skills"));
	const place = (persona) => (persona.kind === "head" ? 0 : 1);
	const rowsOf = (list) => h("div", { class: "rows" }, ...list.map(personRow));
	const groups = [rowsOf(personas.filter((persona) => persona.kind === "chief" || persona.kind === "consultant"))];
	for (const org of orgs) {
		const members = personas.filter((persona) => persona.org === org.id).sort((left, right) => place(left) - place(right));
		if (members.length) groups.push(h("div", { class: "group" }, h("div", { class: "group-head" }, h("h3", null, org.name)), rowsOf(members)));
	}
	return groups;
}

const waiting = () => data.proposals.items.filter((proposal) => proposal.asked === "owner" && (proposal.state === "open" || proposal.state === "parked"));

function proposalTerms(question, revision) {
	return [...new Set([revision?.text, revision?.speakable].filter((line) => line?.trim() && line !== question))];
}

/** A plan's goals, each under its parent; a goal whose parent is not in the plan stands at the top. */
function planGoals(goals) {
	const ids = new Set(goals.map((goal) => goal.id));
	const children = new Map();
	for (const goal of goals) {
		const key = ids.has(goal.parent) ? goal.parent : null;
		if (!children.has(key)) children.set(key, []);
		children.get(key).push(goal);
	}
	const tree = (id) => children.has(id) ? h("ul", { class: "goal-tree" }, ...children.get(id).map((goal) =>
		h("li", { "data-plan-goal": goal.id }, h("span", { class: "meta" }, PLAN_PERIODS.get(goal.period) ?? goal.period), " ", goal.title, ownTime(goal) ? ` ${ownTime(goal)}` : null, tree(goal.id)),
	)) : null;
	return tree(null);
}

/** The preset a person starts with when the plan is accepted: the plan's, or its kind's (`defaults` of the catalog). */
function planPreset(person, kind) {
	const id = person.preset ?? data.skills?.defaults[kind];
	return id ? h("span", { class: "meta", "data-plan-preset": id }, ` · 프리셋 ${presetName(id)}`) : null;
}

/** An organization plan as the teams it makes: who leads each, its weekly budget, its people and its goals. */
function planView(plan) {
	return h(
		"div",
		{ class: "plan" },
		h("p", { class: "text" }, plan.summary),
		...plan.teams.map((team) => h(
			"section",
			{ class: "plan-team", "data-plan-team": team.id },
			h("h4", null, team.name),
			h(
				"dl",
				{ class: "facts" },
				fact("리더", h("span", { "data-plan-person": team.head.id }, team.head.name, planPreset(team.head, "head"))),
				fact("예산", `주 ${usd(team.budget)}`),
				team.finalGoals.length ? fact("최종 목표", plainList(team.finalGoals)) : null,
				team.roles.length
					? fact("담당자", h("ul", { class: "plain" }, ...team.roles.map((role) => h("li", { "data-plan-person": role.id }, role.name, h("span", { class: "meta" }, ` · ${role.job}`), planPreset(role, "role")))))
					: null,
				fact("목표", planGoals(team.goals) ?? none()),
			),
		)),
	);
}

function proposalCard(proposal, waitedMs) {
	const key = `proposal:${proposal.id}`;
	const revision = proposal.revisions.at(-1);
	const choices = proposal.options;
	const plan = proposal.family === "orgplan" ? proposal.plan : null;
	const terms = plan ? [] : proposalTerms(proposal.question, revision);
	const item = proposal.workId ? data.work?.items.find((entry) => entry.id === proposal.workId) : null;
	const meta = [
		proposal.org === "office" ? null : orgName(proposal.org),
		item?.title,
		waitedMs >= MINUTE_MS ? `${span(waitedMs)} 기다림` : null,
		proposal.state === "parked" ? `${stamp(proposal.nextAt)}에 다시` : null,
	].filter(Boolean);
	const options = [...choices].sort((left, right) => Number(right.rec === true) - Number(left.rec === true));
	const locked = lock(key) || proposal.state !== "open";
	const label = plan ? "수정 요청 내용" : options.length ? "답변 메모" : "답변";
	const input = h("textarea", { "data-decision-text": true, "data-fk": `text:${proposal.id}`, rows: "2", disabled: locked,
		"aria-label": label, placeholder: plan || !options.length ? label : "답변 메모 (선택)" });
	const dictate = locked ? null : cardDictation(input, {
		allowed: () => data.state.policy.voice.allowed.includes("webspeech"),
		vendorInput: () => cardVendorInput(data.state.inputVendors),
	});
	return h(
		"article",
		{ class: "row decision", id: proposal.id, "data-id": proposal.id, "data-family": proposal.family, "data-state": proposal.state, "data-revision": revision.n, "data-card-epoch": proposal.cardEpoch ?? 0 },
		h("h3", { class: "title" }, proposal.question),
		...terms.filter(Boolean).map((text) => h("p", { class: "text" }, text)),
		plan ? planView(plan) : null,
		h("div", { class: "row-head" }, ...effectsOf(proposal.effect).map((label) => h("span", { class: "chip chip-working", "data-effect": true }, label)), h("span", { class: "meta" }, meta.join(" · "))),
		h(
			"div",
			{ class: "opts" },
			...options.map((option) =>
				h(
					"button",
					{ type: "button", class: "opt", "data-choice": option.value, "data-fk": `opt:${proposal.id}:${option.value}`, "aria-disabled": locked },
					h("span", { class: "opt-label" }, option.label, option.rec ? h("span", { class: "chip rec" }, "추천") : null),
					option.effectLine ? h("span", { class: "why" }, option.effectLine) : null,
					option.why ? h("span", { class: "why" }, option.why) : null,
				),
			),
			options.length ? null : h("span", { class: "why" }, proposal.textEffectLine),
			options.length ? null : h("button", { type: "button", class: "ctl", "data-text-answer": true, "aria-disabled": locked }, "답변 보내기"),
		),
		h("div", { class: "row-actions" }, input, dictate),
		noteLine(key),
	);
}

/** The start-up as a line of its four stages; held, it waits for 다시 진행. */
function drawStartup(startup) {
	const now = STAGES.findIndex(([stage]) => stage === startup.stage);
	return [
		h("ol", { class: "steps" }, ...STAGES.map(([stage, label], index) =>
			h("li", { "data-step": index < now ? "past" : index === now ? "now" : "next", "aria-current": index === now ? "step" : null },
				index === now ? h("strong", { id: "startupStage", "data-stage": stage }, label) : label))),
		startup.held ? h("span", { class: "chip chip-needs", "data-held-chip": true }, "대기") : null,
		startup.held ? h("button", { type: "button", class: "btn", id: "startupResume", "data-fk": "startup", "aria-disabled": lock("startup") }, "다시 진행") : null,
		noteLine("startup"),
	].filter(Boolean);
}

function setCount(id, count) {
	$(id).textContent = String(count);
	$(id).hidden = count === 0;
}

function drawDecide() {
	const order = data.digest?.items ?? [];
	const place = new Map(order.map((entry, index) => [entry.proposalId, index]));
	const waits = new Map(data.state.waiting.map((entry) => [entry.id, entry.waitedMs]));
	const mine = waiting();
	const open = mine.filter((proposal) => proposal.state === "open").sort((left, right) => (place.get(left.id) ?? order.length) - (place.get(right.id) ?? order.length));
	const parked = mine.filter((proposal) => proposal.state === "parked").sort((left, right) => left.nextAt - right.nextAt);
	const oldest = Math.max(0, ...mine.map((proposal) => waits.get(proposal.id) ?? 0));
	$("decideSum").textContent = mine.length ? [`${mine.length}건`, oldest >= MINUTE_MS ? `가장 오래 ${span(oldest)}` : null].filter(Boolean).join(" · ") : "";
	setCount("decideCount", mine.length);
	if (mine.length === 0) return [h("p", { class: "empty" }, "기다리는 결정이 없습니다")];
	return [h("div", { class: "rows" }, ...[...open, ...parked].map((proposal) => proposalCard(proposal, waits.get(proposal.id) ?? 0)))];
}

// --- 일 -------------------------------------------------------------------------------------------------

const unheard = (item) => REPORTED.has(item.state) && item.report !== null && item.heardAt === null;
const criterionOf = (entry) => (typeof entry === "string" ? entry : entry.criterion);
const busyDetail = () => h("div", { class: "detail", "aria-busy": "true" }, h("p", { class: "meta" }, "불러오는 중"));

async function loadRecord(item) {
	// What was read of the item stays on screen while its newer revision is read.
	records.set(item.id, { rev: item.rev, item: records.get(item.id)?.item });
	let next;
	try {
		const res = await fetch(`/api/org/work/${encodeURIComponent(item.id)}`, { headers: { accept: "application/json" }, cache: "no-store" });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		next = { rev: item.rev, item: await res.json() };
	} catch (error) {
		console.error(`org: work ${item.id} not loaded`, error);
		next = { rev: item.rev, failed: true };
	}
	// A newer revision of the item has asked meanwhile: its answer is the one to show.
	if (records.get(item.id)?.rev !== item.rev) return;
	records.set(item.id, next);
	render();
}

function eventLine(event) {
	const label = event.type === "checked" ? (event.data.accept ? "점검 통과" : "되돌려 보냄") : (EVENTS[event.type] ?? event.type);
	return h("li", null, h("time", { datetime: new Date(event.at).toISOString() }, stamp(event.at)), h("span", null, `${label} · ${actorName(event.by)}`));
}

function workDetail(item) {
	if (records.get(item.id)?.rev !== item.rev) loadRecord(item);
	const record = records.get(item.id);
	if (record.failed) {
		return h("div", { class: "detail" }, h("div", { class: "notice", role: "status" }, h("span", null, "불러오지 못했습니다"), h("button", { type: "button", "data-record": item.id }, "다시 시도")));
	}
	const full = record.item;
	if (!full) return busyDetail();
	const report = full.report;
	const facts = [];
	if (full.why) facts.push(fact("이유", full.why));
	if (full.doneWhen.length) facts.push(fact("완료 조건", plainList(full.doneWhen.map(criterionOf))));
	return h(
		"div",
		{ class: "detail" },
		full.body ? h("p", { class: "text" }, full.body) : null,
		facts.length ? h("dl", { class: "facts" }, ...facts) : null,
		report
			? h(
					"section",
					{ "data-part": "report" },
					h("h4", null, "보고"),
					h("p", { class: "text" }, report.summary || report.speakable),
					report.doneWhen.length
						? h("ul", { class: "plain" }, ...report.doneWhen.map((entry) => h("li", null, `${entry.met ? "충족" : "미충족"} · ${criterionOf(entry)}`, entry.evidence ? [" · ", h("span", { class: "id" }, [entry.evidence].flat().join(", "))] : null)))
						: null,
				)
			: null,
		report && report.evidence.length
			? h("section", { "data-part": "evidence" }, h("h4", null, "근거"), h("ul", { class: "plain" }, ...report.evidence.map((entry) => h("li", null, `${entry.kind} `, h("span", { class: "id" }, entry.ref)))))
			: null,
		h("section", { "data-part": "events" }, h("h4", null, "기록"), h("ol", { class: "events" }, ...full.events.map(eventLine))),
		noteLine(`work:${item.id}`),
	);
}

function workRow(item) {
	const meta = [orgName(item.org), item.assignee ? nameOf(item.assignee) : null, item.due ? `기한 ${monthDay(new Date(item.due))}` : null].filter(Boolean);
	const open = openWork.has(item.id);
	return h(
		"details",
		{ class: "row work", id: item.id, "data-id": item.id, "data-state": item.state, "data-unheard": unheard(item), open },
		h(
			"summary",
			{ "data-fk": `work:${item.id}` },
			h("span", { class: "title" }, item.title || item.id),
			h("span", { class: "side" }, h("time", { datetime: new Date(item.updatedAt).toISOString() }, relativeTime(item.updatedAt)), unheard(item) ? h("span", { class: "dot", role: "img", "aria-label": "새 보고" }) : null),
			h("span", { class: "meta" }, meta.join(" · ")),
		),
		open ? workDetail(item) : null,
	);
}

function drawWork() {
	const { items } = data.work;
	$("workSum").textContent = items.length ? `열린 일 ${items.filter((item) => !CLOSED_WORK.has(item.state)).length}건` : "";
	if (items.length === 0) return [h("p", { class: "empty" }, "맡긴 일이 없습니다")];
	return WORK_GROUPS.flatMap(([state, label]) => {
		// The route answers by rank, and a group keeps that order.
		const list = items.filter((item) => item.state === state);
		if (list.length === 0) return [];
		const head = [h("h3", null, label), h("span", { class: "sum" }, String(list.length))];
		const rows = h("div", { class: "rows" }, ...list.map(workRow));
		if (!CLOSED_WORK.has(state)) return [h("div", { class: "group", "data-state": state }, h("div", { class: "group-head" }, ...head), rows)];
		// A closed group stays folded until it holds a report the owner has not heard.
		return [h("details", { class: "group", "data-state": state, open: list.some(unheard) || openGroups.has(state) }, h("summary", { class: "group-head", "data-fk": `group:${state}` }, ...head), rows)];
	});
}

function showRecord(id) {
	const item = data.work.items.find((entry) => entry.id === id);
	const row = $(id);
	row.querySelector(".detail")?.remove();
	row.append(workDetail(item));
	// Opening the row is hearing its report; a later report of the same item is heard again the same way.
	if (!unheard(item) || hearing.has(id)) return;
	hearing.add(id);
	command("work.heard", { workId: id })
		.then((result) => {
			if (!result.ok) refused.set(`work:${id}`, result.code);
			return refresh();
		})
		.finally(() => hearing.delete(id));
}

// --- 일정 -----------------------------------------------------------------------------------------------

function drawCalendar() {
	const items = [...data.calendar.items].sort((left, right) => Date.parse(left.start) - Date.parse(right.start));
	const pairs = data.calendar.conflicts;
	const clash = new Set(pairs.flatMap((pair) => [pair.a.id, pair.b.id]));
	$("calendarSum").textContent = items.length ? [`${items.length}건`, pairs.length ? `겹침 ${pairs.length}` : null].filter(Boolean).join(" · ") : "";
	$("calendarSum").dataset.clashes = String(pairs.length);
	if (items.length === 0) return [h("p", { class: "empty" }, "잡힌 일정이 없습니다")];
	return [
		h(
			"div",
			{ class: "rows" },
			...items.map((item) =>
				h(
					"div",
					// A chief item is the owner's own time, placed by the week plan.
					{ class: "row", "data-id": item.id, "data-clash": clash.has(item.id), "data-owner-time": item.source === "chief" },
					h(
						"div",
						{ class: "row-head" },
						h("span", { class: "title" }, item.title || "바쁜 시간"),
						item.source === "chief" ? h("span", { class: "chip chip-working" }, "내 시간") : null,
						clash.has(item.id) ? h("span", { class: "chip chip-blocked" }, "겹침") : null,
					),
					h("div", { class: "meta" }, `${slot(item)} · ${orgName(item.org)}`),
				),
			),
		),
	];
}

// --- 나 -------------------------------------------------------------------------------------------------

const profileKey = (list, text) => `forget:${list}:${text}`;

/** 삭제 asks inside the row, as 해고 does; a refusal stays in the row's status line. */
function profileRow(list, label, entry) {
	const id = profileKey(list, entry.text);
	const attrs = { type: "button", class: "ctl", "aria-disabled": lock(id) };
	const status = h("p", { class: "status is-error", role: "status" });
	const receipt = forgetReceipts.get(id);
	if (receipt) setStatus(status, receipt.code);
	return h(
		"div",
		{ class: "row", "data-profile-item": true, "data-list": list, "data-text": entry.text },
		h("div", { class: "row-head" }, h("span", { class: "chip chip-working" }, label), h("span", { class: "title", "data-profile-text": true }, entry.text)),
		forgetting === id ? null : h("span", { class: "side" }, h("button", { ...attrs, "data-forget": true, "data-fk": id }, "삭제")),
		entry.evidence.length
			? h("details", { class: "evidence" }, h("summary", null, `근거 ${entry.evidence.length}`), h("ul", { class: "plain" }, ...entry.evidence.map((line) => h("li", null, line))))
			: null,
		forgetting === id
			? h("div", { class: "row-actions" },
				h("span", null, "삭제할까요?"),
				h("button", { ...attrs, "data-forget-confirm": true, "data-fk": id }, "삭제"),
				h("button", { ...attrs, "data-forget-cancel": true }, "취소"))
			: null,
		status,
	);
}

async function forgetItem(list, text) {
	const id = profileKey(list, text);
	if (forgetting !== id) return;
	const receipt = await confirmed(id, forgetReceipts, id, () => command("owner.forget", { list, text }));
	if (!receipt) return;
	if (forgetting === id) forgetting = null;
	await refresh();
}

const meGroup = (title, ...body) => h("div", { class: "group" }, h("div", { class: "group-head" }, h("h3", null, title)), ...body);

/** The owner as the organization knows him: his routine, what the chief learned, where it was read, and the time that did not fit. */
function drawMe() {
	const { owner } = data.state;
	if (!owner) return [];
	const unplaced = owner.week.unplaced;
	const items = PROFILE_LISTS.flatMap(([list, label]) => owner.profile[list].map((entry) => profileRow(list, label, entry)));
	return [
		unplaced.length
			? h("p", { class: "meta", "data-unplaced": true }, `못 놓은 내 시간: ${unplaced.map((entry) => `${entry.title} ${entry.minutes}분`).join(", ")}`)
			: null,
		// Under its own heading an unknown routine reads 아직 모름; its labelled line is for the facts and the charter.
		meGroup("일과", owner.routine.known
			? h("ul", { class: "rows" }, ...owner.routine.lines.map((line) => h("li", { class: "row", "data-routine": true }, line)))
			: h("div", { class: "rows" }, h("div", { class: "row" }, h("span", { class: "none", "data-routine-none": true }, "아직 모름")))),
		meGroup("알게 된 것", items.length ? h("div", { class: "rows" }, ...items) : h("div", { class: "rows" }, h("div", { class: "row" }, h("span", { class: "none", "data-profile-none": true }, "없음")))),
		owner.sources.length
			? meGroup("자료원", h("div", { class: "rows" }, ...owner.sources.map((source) => {
				const usable = source.state === "ok";
				return h(
					"div",
					{ class: "row", "data-source": source.id },
					h("div", { class: "row-head" }, h("span", { class: "title" }, source.id === "here" ? "여기" : source.id)),
					h("span", { class: "side" }, h("span", { class: usable ? "chip chip-ok" : "chip chip-blocked" }, usable ? "사용 가능" : (SOURCE_REASONS[source.reason] ?? "사용 불가"))),
				);
			})))
			: null,
	].filter(Boolean);
}

// --- 개선 -----------------------------------------------------------------------------------------------

function pauseGroup() {
	if (data.state.paused) return [];
	return [
		h(
			"div",
			{ class: "group" },
			h("div", { class: "group-head" }, h("h3", null, "팀 전체")),
			h("div", { class: "rows" }, h("div", { class: "row ctl-row" }, h("span", { class: "title" }, "가동 중"), h("button", { type: "button", class: "ctl", "data-pause": true, "data-fk": "pause", "aria-disabled": lock("pause") }, "멈추기"))),
		),
		noteLine("pause"),
	];
}

function drawSettings() {
	const key = "policy:voice.allowed";
	const modelKey = "voice.brain.models";
	const modelAction = `policy:${modelKey}`;
	const { policy, modelOptions } = data.state;
	const { allowed, brain } = policy.voice;
	const [primary] = brain.models;
	const model = selectOf("voice-model", modelOptions.models.map((id) => [id, id]), primary);
	if (!modelOptions.models.includes(primary)) {
		model.prepend(h("option", { value: primary, disabled: true }, `${primary} (사용할 수 없음)`));
		model.value = primary;
	}
	// paint compares markup, so the policy selection must be an attribute as well as a value.
	model.selectedOptions[0].defaultSelected = true;
	model.dataset.fk = modelAction;
	if (busy.has(modelAction)) model.setAttribute("aria-disabled", "true");
	model.addEventListener("change", () => {
		const selected = model.value;
		model.value = primary;
		if (selected === primary || !modelOptions.models.includes(selected)) return;
		const value = [...new Set([selected, ...brain.models])];
		void run(modelAction, () => command("policy.set", { key: modelKey, value }));
	});
	return [
		h(
			"div",
			{ class: "group" },
			h("div", { class: "group-head" }, h("h3", null, "음성 업체")),
			h(
				"div",
				{ class: "rows" },
				...VENDORS.map((vendor) => {
					const on = allowed.includes(vendor.kind);
					const liveModel = data.state.liveModels?.[vendor.kind]?.model;
					return h(
						"label",
						{ class: "row ctl-row" },
						h("span", { class: "title" }, vendor.label, liveModel ? h("span", { class: "meta" }, ` · ${liveModel}`) : null),
						h(
							"span",
							{ class: "switch" },
							h("span", { class: "switch-off" }, "꺼짐"),
							h("span", { class: "switch-on" }, "켜짐"),
							h("input", { type: "checkbox", role: "switch", "data-vendor": vendor.kind, "data-fk": `vendor:${vendor.kind}`, checked: on, "aria-disabled": lock(key) }),
						),
					);
				}),
			),
		),
		noteLine(key),
		h("div", { class: "rows" },
			h("label", { class: "row" }, h("span", { class: "title" }, "브라우저 음성 모델"), model)),
		noteLine(modelAction),
		...pauseGroup(),
	];
}

// --- drawing --------------------------------------------------------------------------------------------

// The sections that have a read of their own; 팀, 담당자 and 설정 are drawn from the state.
const SECTIONS = [
	{ id: "decide", needs: ["proposals"], draw: drawDecide },
	{ id: "work", needs: ["work"], draw: drawWork },
	{ id: "calendar", needs: ["calendar"], draw: drawCalendar },
];

/** Replaces what a section shows only when it differs, and keeps the focus on the same control. */
function paint(id, nodes) {
	const body = $(`${id}Body`);
	const html = nodes.map((node) => node.outerHTML).join("");
	if (drawn[id] === html) {
		for (const button of body.querySelectorAll("[data-dictate]")) button.refreshDictation();
		return;
	}
	drawn[id] = html;
	const focused = body.contains(document.activeElement) ? document.activeElement.closest("[data-fk]") : null;
	body.setAttribute("aria-busy", "false");
	const replies = id === "decide" ? new Map([...body.querySelectorAll(".decision")].map((card) => [card.id, card])) : null;
	if (id === "decide") stopCardDictation(body);
	body.replaceChildren(...nodes);
	for (const card of body.querySelectorAll(".decision")) {
		const previous = replies?.get(card.id);
		if (!previous || previous.dataset.revision !== card.dataset.revision || previous.dataset.cardEpoch !== card.dataset.cardEpoch) continue;
		card.querySelector("[data-decision-text]").value = previous.querySelector("[data-decision-text]").value;
	}
	if (focused) body.querySelector(`[data-fk="${CSS.escape(focused.dataset.fk)}"]`)?.focus({ preventScroll: true });
}

/** A section keeps what it shows until its own read answers again; a failed read adds the notice above it. */
function renderSection({ id, needs, draw }) {
	const broken = needs.some((name) => failed.has(name));
	$(`${id}Error`).hidden = !broken;
	if (needs.every((name) => data[name] !== null)) return paint(id, draw());
	// The first read: its placeholder stays while it is pending and goes when it has failed.
	if (broken) $(`${id}Body`).replaceChildren();
	$(`${id}Body`).setAttribute("aria-busy", broken ? "false" : "true");
}

/** A link from a notice or the digest names a record: its row is opened and brought into view once it is drawn. */
function applyHash() {
	const target = pendingHash.length > 1 ? $(pendingHash.slice(1)) : null;
	if (!target) return;
	pendingHash = "";
	if (target.matches("details.work")) {
		const group = target.closest("details.group");
		if (group) group.open = true;
		target.open = true;
	}
	target.scrollIntoView({ block: "start" });
	if (target.matches(".row")) target.querySelector("summary, button")?.focus({ preventScroll: true });
}

/** Whether 내 결정 lists anything. Until the proposals are read the state's count stands in; it counts 채용·통폐합 제안 too. */
function deciding() {
	if (data.proposals === null) return data.state.openProposals > 0;
	return waiting().length > 0;
}

/** On one column 내 결정 leads the board while a decision waits; otherwise, and beside the aside, it heads the main column. */
function placeDecide() {
	const home = !wide.matches && deciding() ? $("cols") : $("main");
	const section = $("decide");
	if (section.parentElement === home) return;
	const focused = section.contains(document.activeElement) ? document.activeElement : null;
	home.prepend(section);
	focused?.focus({ preventScroll: true });
}

function render() {
	const state = data.state;
	const unknown = state === null && !failed.has("state");
	$("stateError").hidden = !failed.has("state");
	$("stateWait").hidden = !unknown;
	$("app").setAttribute("aria-busy", unknown ? "true" : "false");
	if (state === null) return;
	$("startForm").hidden = state.exists;
	$("board").hidden = !state.exists;
	if (!state.exists) {
		document.title = "팀";
		return;
	}
	document.title = state.openProposals > 0 ? `(${state.openProposals}) 팀` : "팀";
	$("paused").hidden = !state.paused;
	const startup = state.startup ?? null;
	const line = $("startup");
	line.hidden = startup === null || (startup.stage === "done" && !(Date.now() - startup.since <= DONE_SHOWN_MS));
	if (startup?.held) line.dataset.held = startup.held;
	else delete line.dataset.held;
	if (!line.hidden) paint("startup", drawStartup(startup));
	paint("orgs", drawOrgs());
	paint("people", drawPeople());
	paint("me", drawMe());
	paint("settings", drawSettings());
	placeDecide();
	for (const section of SECTIONS) renderSection(section);
	applyHash();
}

// --- 팀 만들기 ----------------------------------------------------------------------------------------

// A new organization holds the chief alone; its teams come from the plan the owner accepts.
$("startForm").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.target;
	const name = form.elements.chief.value.trim();
	if (!name) {
		setStatus($("startStatus"), "bad_name");
		form.elements.chief.focus();
		return;
	}
	const args = { chief: { id: "chief", name } };
	if (form.elements.confidential.checked) args.confidential = true;
	const result = await submit("start", $("startSubmit"), $("startStatus"), () => command("registry.init", args));
	if (result?.ok) await refresh();
});

function openRename(personaId) {
	renaming = personaId;
	const input = $("renameForm").elements.name;
	input.value = nameOf(personaId);
	setStatus($("renameStatus"), null);
	$("renameSheet").showModal();
	input.select();
}

$("renameForm").addEventListener("submit", async (event) => {
	event.preventDefault();
	const name = event.target.elements.name.value.trim();
	const result = await submit("rename", $("renameSubmit"), $("renameStatus"), () => command("registry.rename", { personaId: renaming, name }));
	if (!result?.ok) return;
	$("renameSheet").close();
	await refresh();
});

$("renameClose").addEventListener("click", () => $("renameSheet").close());
$("renameSheet").addEventListener("click", (event) => {
	if (event.target === event.currentTarget) event.currentTarget.close();
});

// --- the board's controls -------------------------------------------------------------------------------

$("app").addEventListener("click", (event) => {
	const hit = (selector) => event.target.closest(selector);
	if (hit(`[aria-disabled="true"]`)) {
		event.preventDefault();
		return;
	}
	if (hit("[data-retry]")) return void refresh();
	if (hit("#hire")) return openHire();
	const confirmFire = hit("[data-fire-confirm]");
	if (confirmFire) return void firePersona(confirmFire.dataset.fireConfirm);
	const fire = hit("[data-fire]");
	const cancelFire = hit("[data-fire-cancel]");
	if (fire || cancelFire) {
		firing = fire?.dataset.fire ?? null;
		if (cancelFire) fireReceipts.delete(cancelFire.dataset.fireCancel);
		return render();
	}
	const confirmRemove = hit("[data-team-remove-confirm]");
	if (confirmRemove) return void removeTeam(confirmRemove.dataset.teamRemoveConfirm);
	const remove = hit("[data-team-remove]");
	const cancelRemove = hit("[data-team-remove-cancel]");
	if (remove || cancelRemove) {
		removingTeam = remove?.dataset.teamRemove ?? null;
		if (cancelRemove) teamReceipts.delete(cancelRemove.dataset.teamRemoveCancel);
		return render();
	}
	const confirmForget = hit("[data-forget-confirm]");
	const forget = hit("[data-forget]");
	const cancelForget = hit("[data-forget-cancel]");
	const profileItem = (confirmForget ?? forget ?? cancelForget)?.closest("[data-profile-item]");
	if (confirmForget) return void forgetItem(profileItem.dataset.list, profileItem.dataset.text);
	if (forget || cancelForget) {
		const id = profileKey(profileItem.dataset.list, profileItem.dataset.text);
		forgetting = forget ? id : null;
		if (cancelForget) forgetReceipts.delete(id);
		return render();
	}
	const teamRename = hit("[data-team-rename]");
	if (teamRename) return openTeamRename(teamRename.dataset.teamRename);
	if (hit("#startupResume")) return void run("startup", () => command("startup.resume", {}));
	const setup = hit("[data-goal-setup]");
	if (setup) return openGoalSetup(setup.dataset.goalSetup);
	const option = hit(".opt, [data-text-answer]");
	if (option) {
		const card = option.closest("[data-id]");
		const text = card.querySelector("[data-decision-text]");
		// An answer that is only text, and a revision request, need the text: an empty field takes the focus instead.
		const needsText = option.matches("[data-text-answer]") || (option.dataset.choice === "revise" && card.dataset.family === "orgplan");
		if (needsText && !text.value.trim()) return text.focus();
		stopCardDictation(card);
		return void answer(card.dataset.id, Number(card.dataset.revision), Number(card.dataset.cardEpoch), option.dataset.choice ?? null, text?.value);
	}
	const model = hit("[data-model]");
	if (model) return openModel(model.dataset.model);
	const rename = hit("[data-rename]");
	if (rename) return openRename(rename.dataset.rename);
	if (hit("[data-pause]")) return void pause();
	const record = hit("[data-record]");
	if (record) {
		records.delete(record.dataset.record);
		return render();
	}
	const vendor = hit("[data-vendor]");
	if (vendor) {
		// The switch moves only when the server has taken the change.
		event.preventDefault();
		void setVendor(vendor.dataset.vendor);
	}
});

$("resume").addEventListener("click", async () => {
	const result = await submit("resume", $("resume"), $("resumeStatus"), () => command("kernel.resume", {}));
	if (result?.ok) await refresh();
});

/** `toggle` does not bubble, and a redrawn row that is open fires it again: only a change of the kept state acts. */
function keepOpen(body, rows, onOpen) {
	$(body).addEventListener(
		"toggle",
		(event) => {
			const node = event.target;
			if (!node.isConnected) return;
			const group = node.matches(".group");
			const kept = group ? openGroups : rows;
			const id = group ? node.dataset.state : node.dataset.id;
			if (!node.open) kept.delete(id);
			else if (!kept.has(id)) {
				kept.add(id);
				if (!group) onOpen?.(id);
			}
		},
		true,
	);
}

keepOpen("workBody", openWork, showRecord);
keepOpen("peopleBody", openPeople);

// What a form said about the last try goes once the owner changes it.
for (const [form, status] of [["startForm", "startStatus"], ["renameForm", "renameStatus"]]) {
	$(form).addEventListener("input", () => setStatus($(status), null));
}

// --- start ----------------------------------------------------------------------------------------------

window.addEventListener("pagehide", () => stopCardDictation($("decideBody")));

function startTimer() {
	stopTimer();
	timer = setInterval(() => {
		// A redraw under a running action or an open sheet would move the control the owner is using.
		if (document.visibilityState === "visible" && busy.size === 0 && !document.querySelector("dialog[open]")) void refresh();
	}, REFRESH_MS);
}

function stopTimer() {
	if (timer !== null) clearInterval(timer);
	timer = null;
}

document.addEventListener("visibilitychange", () => {
	if (document.visibilityState !== "visible") return stopTimer();
	void refresh();
	startTimer();
});

// Crossing the breakpoint changes where 내 결정 stands.
wide.addEventListener("change", render);

window.addEventListener("hashchange", () => {
	pendingHash = location.hash;
	applyHash();
	pendingHash = "";
});

// The service worker focuses an open page instead of loading it, so the notice's record comes as a message.
navigator.serviceWorker?.addEventListener("message", async (event) => {
	if (event.data?.type !== "goto") return;
	const { hash } = new URL(event.data.url);
	// The record may be newer than what is drawn.
	await refresh();
	location.hash = hash;
	// An unchanged hash fires no hashchange.
	pendingHash = hash;
	applyHash();
	pendingHash = "";
});

// A link to a record that is gone must not open another row later.
void refresh().then(() => {
	pendingHash = "";
});
if (document.visibilityState === "visible") startTimer();
