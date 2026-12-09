/*
 * 조직 (web/org.html). Reads the organization routes and draws eight sections. Every action is one owner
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
const PERIODS = [["year", "연 목표"], ["quarter", "분기 목표"], ["month", "월 목표"], ["week", "주 목표"]];
const GOAL_STATES = { met: "달성", missed: "미달", dropped: "접음" };
const LEVELS = { ok: "정상", warn: "곧 한도", stop: "한도 도달" };
const KINDS = { chief: "총괄비서", head: "조직장" };
const PERSONA_STATES = {
	proposed: ["승인 대기", "chip-needs"],
	active: ["활동 중", "chip-working"],
	draining: ["정리 중", "chip-working"],
	retired: ["내보냄", "chip-ended"],
};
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
const CHANGE_FAMILIES = new Set(["hire", "retire", "merge", "succession"]);
const EVENTS = {
	created: "접수",
	confirmed: "확정",
	routed: "조직장에게 전달",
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
const CYCLE_RESULTS = { kept: ["유지", "chip-ok"], rolled_back: ["되돌림", "chip-ended"], diverged: ["이후 바뀜", "chip-ended"] };
// The live page's words for the same effects.
const EFFECTS = { spend: "돈을 씀", irreversible: "되돌릴 수 없음", public: "외부로 나감" };
const REFUSALS = {
	banned_name: "쓸 수 없는 이름입니다",
	duplicate_name: "이미 있는 이름입니다",
	bad_name: "이름을 적어 주세요",
	no_names: "이름을 모두 적어 주세요",
	no_role: "이름과 역할을 적어 주세요",
	bad_state: "이미 처리된 건입니다",
	exists: "이미 만들어져 있습니다",
	offline: "서버에 보내지 못했습니다",
};

const URLS = {
	state: () => "/api/org/state",
	proposals: () => "/api/org/proposals",
	digest: () => "/api/org/digest",
	work: () => "/api/org/work",
	calendar: () => `/api/org/calendar?from=${encodeURIComponent(new Date().toISOString())}`,
	metrics: () => "/api/org/metrics",
	cycles: () => "/api/org/cycles",
};
const BOARD_READS = ["proposals", "digest", "work", "calendar", "metrics", "cycles"];

const data = { state: null, proposals: null, digest: null, work: null, calendar: null, metrics: null, cycles: null };
const failed = new Set();
const asked = {};
const drawn = {};
const busy = new Set();
const refused = new Map();
const openPeople = new Set();
const openWork = new Set();
const openGroups = new Set();
const records = new Map();
const hearing = new Set();
let pendingHash = location.hash;
let renaming = null;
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

function percent(ratio) {
	return typeof ratio === "number" ? `${Math.round(ratio * 100)}%` : null;
}

/** Dollars to the cent, without the cents when there are none. Anything used reads as at least a cent, as its bar shows. */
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

function setStatus(el, code) {
	el.textContent = code ? refusalText(code) : "";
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

function openDirect(action) {
	const { verb, args } = action;
	const hire = verb === "registry.hirePropose";
	const merge = verb === "registry.merge";
	if (!hire && !merge && verb !== "registry.retire") return;
	const title = hire ? "직접 채용" : merge ? "직접 병합" : "직접 퇴임 · 승계";
	const persona = args.persona ?? {};
	const fields = hire ? [
		["org", "조직 ID", persona.org], ["id", "페르소나 ID", persona.id], ["name", "이름", persona.name],
		["role", "역할", persona.role], ["mission", "임무", persona.mission], ["owns", "맡는 일 (쉼표로 구분)", persona.owns?.join(", ")],
		["notOwns", "맡지 않는 일 (쉼표로 구분)", persona.notOwns?.join(", ")], ["model", "모델", persona.model],
		["thinking", "사고 수준", persona.thinking], ["runtime", "실행 방식", persona.runtime], ["workId", "연결 작업 ID", args.workId],
	] : merge ? [["from", "합칠 페르소나 ID", args.from], ["into", "받을 페르소나 ID", args.into], ["reason", "이유", args.reason]]
		: [["personaId", "퇴임할 페르소나 ID", args.personaId], ["successor", "후임 페르소나 ID", args.successor], ["reason", "이유", args.reason]];
	const dialog = h("dialog", { class: "sheet", id: "directSheet", "aria-labelledby": "directTitle" });
	const status = h("p", { class: "status is-error", role: "status", id: "directStatus" });
	const submitButton = h("button", { type: "submit", class: "btn", id: "directSubmit" }, "실행");
	const closeButton = h("button", { type: "button", class: "ctl" }, "닫기");
	const form = h("form", { class: "sheet-in", id: "directForm" }, h("h2", { id: "directTitle" }, title),
		...fields.map(([name, label, value]) => h("label", { class: "field" }, h("span", { class: "label" }, label),
			h("input", { type: "text", name, value: value ?? "", autocomplete: "off" }))),
		status, h("div", { class: "sheet-row" }, submitButton, closeButton));
	closeButton.addEventListener("click", () => dialog.close());
	form.addEventListener("submit", async (event) => {
		event.preventDefault();
		const typed = Object.fromEntries(fields.map(([name]) => [name, form.elements[name].value]));
		let input = typed;
		if (hire) {
			const { workId, ...spec } = typed;
			for (const name of ["owns", "notOwns"]) spec[name] = spec[name].split(",").map((value) => value.trim()).filter(Boolean);
			for (const name of ["thinking", "runtime"]) if (!spec[name]) delete spec[name];
			input = { approve: true, persona: { ...persona, ...spec }, ...(workId ? { workId } : {}) };
		} else if (!merge) {
			input.successor ||= null;
		}
		const result = await submit("direct", submitButton, status, () => command(verb, input));
		if (result?.ok) {
			dialog.close();
			await refresh();
		}
	});
	dialog.addEventListener("close", () => dialog.remove(), { once: true });
	dialog.append(form);
	$("app").append(dialog);
	dialog.showModal();
}

async function pause() {
	const result = await run("pause", () => command("kernel.pause", {}));
	// The 멈춤 line is the state and holds its undo, so it is what the owner sees next.
	if (result?.ok) $("resume").focus();
}

/** The number after the highest one taken: by the registry, retired personas included, and by a proposal, which still names a rejected hire. */
function freeId(prefix) {
	const ids = [
		...data.state.orgs.map((org) => org.id),
		...data.state.personas.map((persona) => persona.id),
		...(data.proposals?.items ?? []).flatMap((proposal) => proposal.options.map((option) => option.args?.personaId ?? "")),
	];
	const numbers = ids.map((id) => new RegExp(`^${prefix}-(\\d+)$`).exec(id)).filter(Boolean).map((match) => Number(match[1]));
	return `${prefix}-${Math.max(0, ...numbers) + 1}`;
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
	if (!result.ok) setStatus(status, result.code);
	return result;
}

// --- 조직 -----------------------------------------------------------------------------------------------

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

function goalLine(goal) {
	const parts = [goal.title, goal.target == null ? null : `(${goal.target})`, goal.due ? `~${monthDay(new Date(goal.due))}` : null];
	return [parts.filter(Boolean).join(" "), GOAL_STATES[goal.state] ? [" ", h("span", { class: "chip chip-ended" }, GOAL_STATES[goal.state])] : null];
}

function drawOrgs() {
	const { orgs } = data.state;
	$("orgsSum").textContent = orgs.length ? `${orgs.length}곳` : "";
	if (orgs.length === 0) return [h("p", { class: "empty" }, "조직이 없습니다")];
	return orgs.map((org) => {
		const facts = [];
		if (!org.remote) {
			facts.push(fact("조직장", org.headId ? nameOf(org.headId) : none()));
			facts.push(fact("예산", budgetOf(org)));
		}
		facts.push(fact("최종 목표", plainList(org.finalGoals)));
		for (const [period, label] of PERIODS) {
			const goals = org.goals.filter((goal) => goal.period === period);
			if (goals.length) facts.push(fact(label, plainList(goals.map(goalLine))));
		}
		if (org.goals.length === 0) facts.push(fact("목표", none()));
		return h(
			"article",
			{ class: "block", "data-org": org.id },
			h("div", { class: "row-head" }, h("h3", null, org.name), org.remote ? h("span", { class: "chip chip-working" }, "다른 PC") : null),
			h("dl", { class: "facts" }, ...facts),
		);
	});
}

// --- 담당자 ---------------------------------------------------------------------------------------------

function personRow(persona) {
	const key = `person:${persona.id}`;
	const [stateLabel, stateChip] = PERSONA_STATES[persona.state];
	const pending = persona.retirePending ? "내보내기 승인 대기" : persona.pendingMerge ? "통폐합 승인 대기" : null;
	const links = [
		persona.predecessors.length ? `전임 ${persona.predecessors.map(nameOf).join(", ")}` : null,
		persona.successors.length ? `후임 ${persona.successors.map(nameOf).join(", ")}` : null,
	].filter(Boolean);
	const facts = [
		h(
			"span",
			{ class: "row-head" },
			h("span", { class: "title" }, persona.name),
			KINDS[persona.kind] ? h("span", { class: "chip chip-working" }, KINDS[persona.kind]) : null,
			h("span", { class: `chip ${stateChip}` }, stateLabel),
			persona.state === "active" && !persona.memoryReady ? h("span", { class: "chip chip-working", "data-first-run": true }, "첫 가동 대기") : null,
			pending ? h("span", { class: "chip chip-needs", "data-pending": true }, pending) : null,
		),
		h("span", { class: persona.running > 0 ? "side on" : "side" }, `실행 ${persona.running}`),
		h(
			"span",
			{ class: "meta" },
			persona.role !== persona.kind ? [h("span", { "data-role": true }, persona.role), " · "] : null,
			persona.model ? h("span", { class: "id" }, persona.model) : "기본 모델",
			` · ${persona.thinking}`,
		),
		persona.state === "retired" ? null : budgetOf(persona),
		links.length ? h("span", { class: "meta", "data-links": true }, links.join(" · ")) : null,
	];
	const attrs = { class: "row person", "data-id": persona.id, "data-state": persona.state };
	// A persona that has left has nothing to act on, so its row does not open.
	if (persona.state === "retired") return h("div", attrs, ...facts);
	return h(
		"details",
		{ ...attrs, open: openPeople.has(persona.id) },
		h("summary", { "data-fk": key }, ...facts),
		h(
			"div",
			{ class: "detail" },
			h(
				"div",
				{ class: "row-actions" },
				h("button", { type: "button", class: "ctl", "data-rename": persona.id, "data-fk": `rename:${persona.id}` }, "이름 바꾸기"),
				persona.kind === "role" && persona.state === "active" && !pending
					? h("button", { type: "button", class: "ctl", "data-retire": persona.id, "data-fk": `retire:${persona.id}`, "aria-disabled": lock(key) }, "내보내기")
					: null,
			),
			noteLine(key),
		),
	);
}

function drawPeople() {
	const { orgs, personas } = data.state;
	$("peopleSum").textContent = `${personas.filter((persona) => persona.state !== "retired").length}명`;
	const place = (persona) => (persona.state === "retired" ? 2 : persona.kind === "head" ? 0 : 1);
	const rowsOf = (list) => h("div", { class: "rows" }, ...list.map(personRow));
	const groups = [rowsOf(personas.filter((persona) => persona.kind === "chief"))];
	for (const org of orgs) {
		const members = personas.filter((persona) => persona.org === org.id).sort((left, right) => place(left) - place(right));
		if (members.length) groups.push(h("div", { class: "group" }, h("div", { class: "group-head" }, h("h3", null, org.name)), rowsOf(members)));
	}
	return groups;
}

function drawHireOrgs() {
	const local = data.state.orgs.filter((org) => !org.remote);
	const select = $("hireOrg");
	const signature = JSON.stringify(local.map((org) => [org.id, org.name]));
	if (select.dataset.signature !== signature) {
		const chosen = select.value;
		select.replaceChildren(...local.map((org) => h("option", { value: org.id }, org.name)));
		select.dataset.signature = signature;
		if (local.some((org) => org.id === chosen)) select.value = chosen;
	}
	$("hireOrgField").hidden = local.length < 2;
	$("hire").hidden = local.length === 0;
}

// --- 내 결정, 채용·통폐합 제안 ---------------------------------------------------------------------------

const waiting = () => data.proposals.items.filter((proposal) => proposal.asked === "owner" && (proposal.state === "open" || proposal.state === "parked"));

function changeDetail(proposal, options) {
	const args = options.find((option) => option.value === "accept")?.args ?? {};
	const persona = personaOf(args.personaId ?? args.from);
	if (!persona) return null;
	if (proposal.family === "hire") return [persona.role, persona.mission].filter(Boolean).join(" · ");
	return null;
}

function proposalTerms(question, revision) {
	return [...new Set([revision?.text, revision?.speakable].filter((line) => line?.trim() && line !== question))];
}

function proposalCard(proposal, waitedMs) {
	const key = `proposal:${proposal.id}`;
	const change = CHANGE_FAMILIES.has(proposal.family);
	const revision = proposal.revisions.at(-1);
	const choices = proposal.options;
	const terms = proposalTerms(proposal.question, revision);
	if (change) terms.push(changeDetail(proposal, choices));
	const item = proposal.workId ? data.work?.items.find((entry) => entry.id === proposal.workId) : null;
	const meta = [
		orgName(proposal.org),
		item?.title,
		waitedMs >= MINUTE_MS ? `${span(waitedMs)} 기다림` : null,
		proposal.state === "parked" ? `${stamp(proposal.nextAt)}에 다시` : null,
	].filter(Boolean);
	const options = [...choices].sort((left, right) => Number(right.rec === true) - Number(left.rec === true));
	const locked = lock(key) || proposal.state !== "open";
	return h(
		"article",
		{ class: "row decision", id: proposal.id, "data-id": proposal.id, "data-family": proposal.family, "data-state": proposal.state, "data-revision": revision.n, "data-card-epoch": proposal.cardEpoch ?? 0 },
		h("h3", { class: "title" }, proposal.question),
		...terms.filter(Boolean).map((text) => h("p", { class: "text" }, text)),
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
					option.why && !change ? h("span", { class: "why" }, option.why) : null,
				),
			),
			options.length ? null : h("input", { type: "text", "data-decision-text": true, "data-fk": `text:${proposal.id}`, "aria-label": "답변", placeholder: "답변" }),
			options.length ? null : h("span", { class: "why" }, proposal.textEffectLine),
			options.length ? null : h("button", { type: "button", class: "ctl", "data-text-answer": true, "aria-disabled": locked }, "답변 보내기"),
		),
		!change && proposal.state === "open"
			? h("div", { class: "row-actions" }, h("button", { type: "button", class: "ctl", "data-later": proposal.id, "data-fk": `later:${proposal.id}`, "aria-disabled": lock(key) }, "나중에"))
			: null,
		proposal.state === "answered" && proposal.directAction ? h("div", { class: "row-actions" },
			h("span", {}, "답변을 기록했습니다."),
			h("button", { class: "ctl", type: "button", "data-direct-proposal": proposal.id }, "직접 실행 양식 열기")) : null,
		noteLine(key),
	);
}

function setCount(id, count) {
	$(id).textContent = String(count);
	$(id).hidden = count === 0;
}

function drawDecide() {
	const order = data.digest?.items ?? [];
	const place = new Map(order.map((entry, index) => [entry.proposalId, index]));
	const waits = new Map(data.state.waiting.map((entry) => [entry.id, entry.waitedMs]));
	const mine = waiting().filter((proposal) => !CHANGE_FAMILIES.has(proposal.family));
	const open = mine.filter((proposal) => proposal.state === "open").sort((left, right) => (place.get(left.id) ?? order.length) - (place.get(right.id) ?? order.length));
	const parked = mine.filter((proposal) => proposal.state === "parked").sort((left, right) => left.nextAt - right.nextAt);
	const oldest = Math.max(0, ...mine.map((proposal) => waits.get(proposal.id) ?? 0));
	$("decideSum").textContent = mine.length ? [`${mine.length}건`, oldest >= MINUTE_MS ? `가장 오래 ${span(oldest)}` : null].filter(Boolean).join(" · ") : "";
	setCount("decideCount", mine.length);
	if (mine.length === 0) return [h("p", { class: "empty" }, "기다리는 결정이 없습니다")];
	return [h("div", { class: "rows" }, ...[...open, ...parked].map((proposal) => proposalCard(proposal, waits.get(proposal.id) ?? 0)))];
}

function drawChanges() {
	const list = data.proposals.items.filter((proposal) => (proposal.state === "answered" || waiting().includes(proposal)) && CHANGE_FAMILIES.has(proposal.family));
	$("changesSum").textContent = list.length ? `${list.length}건` : "";
	setCount("changesCount", list.length);
	if (list.length === 0) return [h("p", { class: "empty" }, "제안이 없습니다")];
	return [h("div", { class: "rows" }, ...list.map((proposal) => proposalCard(proposal, 0)))];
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
					{ class: "row", "data-id": item.id, "data-clash": clash.has(item.id) },
					h("div", { class: "row-head" }, h("span", { class: "title" }, item.title || "바쁜 시간"), clash.has(item.id) ? h("span", { class: "chip chip-blocked" }, "겹침") : null),
					h("div", { class: "meta" }, `${slot(item)} · ${orgName(item.org)}`),
				),
			),
		),
	];
}

// --- 개선 -----------------------------------------------------------------------------------------------

function changeOf(cycle) {
	const show = (value) => (typeof value === "string" ? value : JSON.stringify(value));
	const texts = typeof cycle.before === "string" && typeof cycle.after === "string" && cycle.before.length + cycle.after.length > 80;
	return texts ? `${cycle.before.length}자 → ${cycle.after.length}자` : `${show(cycle.before)} → ${show(cycle.after)}`;
}

function cycleRow(cycle) {
	const key = `cycle:${cycle.n}`;
	const [label, chip] = CYCLE_RESULTS[cycle.result] ?? ["평가 중", "chip-working"];
	return h(
		"div",
		{ class: "row", "data-cycle": cycle.n, "data-result": cycle.result },
		h("div", { class: "row-head" }, h("span", { class: "title" }, `주기 ${cycle.n}`), h("span", { class: `chip ${chip}` }, label)),
		h("div", { class: "meta" }, h("span", { class: "id" }, cycle.target), ` ${changeOf(cycle)}`),
		cycle.result === undefined || cycle.result === "kept"
			? h("div", { class: "row-actions" }, h("button", { type: "button", class: "ctl", "data-rollback": cycle.n, "data-fk": `rollback:${cycle.n}`, "aria-disabled": lock(key) }, "되돌리기"))
			: null,
		noteLine(key),
	);
}

function drawImprove() {
	const metrics = data.metrics;
	const burn = Object.entries(metrics.budget_burn);
	const rows = [
		["다시 이어갈 때 말한 횟수", metrics.resume_utterances_median === null ? null : `${metrics.resume_utterances_median}번`, "resume_utterances_median"],
		["지시 고침 비율", percent(metrics.correction_ratio), "correction_ratio"],
		["결정 재요청 비율", percent(metrics.change_request_ratio), "change_request_ratio"],
		["세워 둔 주제 재개율", percent(metrics.parked_recall_rate), "parked_recall_rate"],
		["제안 수락률", percent(metrics.proposal_acceptance_rate), "proposal_acceptance_rate"],
		["내 답을 기다린 시간", span(metrics.blocked_on_owner_ms), "blocked_on_owner_ms"],
		...(burn.length ? burn.map(([org, ratio]) => [`예산 소진 · ${orgName(org)}`, percent(ratio), "budget_burn"]) : [["예산 소진", null, "budget_burn"]]),
	];
	const cycles = [...data.cycles.items].sort((left, right) => right.n - left.n);
	$("improveSum").textContent = cycles.length ? `주기 ${cycles.length}번` : "";
	return [
		h(
			"div",
			{ class: "group" },
			h("div", { class: "group-head" }, h("h3", null, "지표")),
			h(
				"dl",
				{ class: "rows" },
				...rows.map(([label, value, name]) =>
					h("div", { class: "row kv", "data-metric": name }, h("dt", null, label), h("dd", null, value ?? [h("span", { class: "none", "aria-hidden": "true" }, "–"), h("span", { class: "vh" }, "값 없음")])),
				),
			),
		),
		h(
			"div",
			{ class: "group" },
			h("div", { class: "group-head" }, h("h3", null, "개선 주기")),
			cycles.length ? h("div", { class: "rows" }, ...cycles.map(cycleRow)) : h("p", { class: "empty" }, "개선 주기가 아직 없습니다"),
		),
	];
}

// --- 설정 -----------------------------------------------------------------------------------------------

/** 멈추기, while the organization runs. Paused, the 멈춤 line above the board is the state and holds 재개. */
function pauseGroup() {
	if (data.state.paused) return [];
	return [
		h(
			"div",
			{ class: "group" },
			h("div", { class: "group-head" }, h("h3", null, "조직 전체")),
			h("div", { class: "rows" }, h("div", { class: "row ctl-row" }, h("span", { class: "title" }, "가동 중"), h("button", { type: "button", class: "ctl", "data-pause": true, "data-fk": "pause", "aria-disabled": lock("pause") }, "멈추기"))),
		),
		noteLine("pause"),
	];
}

function drawSettings() {
	const key = "policy:voice.allowed";
	const allowed = data.state.policy.voice.allowed;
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
					return h(
						"label",
						{ class: "row ctl-row" },
						h("span", { class: "title" }, vendor.label),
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
		...pauseGroup(),
	];
}

// --- drawing --------------------------------------------------------------------------------------------

// The sections that have a read of their own; 조직, 담당자 and 설정 are drawn from the state.
const SECTIONS = [
	{ id: "decide", needs: ["proposals"], draw: drawDecide },
	{ id: "work", needs: ["work"], draw: drawWork },
	{ id: "calendar", needs: ["calendar"], draw: drawCalendar },
	{ id: "changes", needs: ["proposals"], draw: drawChanges },
	{ id: "improve", needs: ["metrics", "cycles"], draw: drawImprove },
];

/** Replaces what a section shows only when it differs, and keeps the focus on the same control. */
function paint(id, nodes) {
	const body = $(`${id}Body`);
	const html = nodes.map((node) => node.outerHTML).join("");
	if (drawn[id] === html) return;
	drawn[id] = html;
	const focused = body.contains(document.activeElement) ? document.activeElement.closest("[data-fk]") : null;
	body.setAttribute("aria-busy", "false");
	body.replaceChildren(...nodes);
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
	return waiting().some((proposal) => !CHANGE_FAMILIES.has(proposal.family));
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
		document.title = "조직";
		if (orgRows().length === 0) addOrgRow();
		return;
	}
	document.title = state.openProposals > 0 ? `(${state.openProposals}) 조직` : "조직";
	$("paused").hidden = !state.paused;
	drawHireOrgs();
	paint("orgs", drawOrgs());
	paint("people", drawPeople());
	paint("settings", drawSettings());
	placeDecide();
	for (const section of SECTIONS) renderSection(section);
	const requested = new URLSearchParams(location.search).get("direct");
	const action = requested && data.proposals?.items.find(({ id, state }) => id === requested && state === "answered")?.directAction;
	if (action && !$("directSheet")) {
		const url = new URL(location.href);
		url.searchParams.delete("direct");
		history.replaceState(null, "", url);
		openDirect(action);
	}
	applyHash();
}

// --- 조직 만들기 ----------------------------------------------------------------------------------------

const orgRows = () => [...$("orgRows").querySelectorAll("[data-row]")];

function labelOrgRows() {
	const rows = orgRows();
	rows.forEach((row, index) => {
		const [org, head, remove] = row.children;
		org.setAttribute("aria-label", `조직 ${index + 1} 이름`);
		head.setAttribute("aria-label", `조직 ${index + 1} 조직장 이름`);
		remove.setAttribute("aria-label", `조직 ${index + 1} 빼기`);
	});
	$("orgRows").toggleAttribute("data-single", rows.length === 1);
}

function addOrgRow() {
	const row = h(
		"div",
		{ class: "org-row", "data-row": true },
		h("input", { type: "text", name: "orgName", autocomplete: "off" }),
		h("input", { type: "text", name: "headName", autocomplete: "off" }),
		h("button", { type: "button", class: "ctl", "data-remove": true }, "빼기"),
	);
	$("orgRows").append(row);
	labelOrgRows();
	return row;
}

$("addOrg").addEventListener("click", () => addOrgRow().firstElementChild.focus());

$("orgRows").addEventListener("click", (event) => {
	const remove = event.target.closest("[data-remove]");
	if (!remove) return;
	remove.closest("[data-row]").remove();
	labelOrgRows();
	$("addOrg").focus();
});

$("startForm").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.target;
	const rows = orgRows().map((row) => [row.children[0], row.children[1]]);
	const empty = [form.elements.chief, ...rows.flat()].find((input) => input.value.trim() === "");
	if (empty) {
		setStatus($("startStatus"), "no_names");
		empty.focus();
		return;
	}
	const args = {
		chief: { id: "chief", name: form.elements.chief.value.trim() },
		orgs: rows.map(([org, head], index) => ({ id: `org-${index + 1}`, name: org.value.trim(), head: { id: `head-${index + 1}`, name: head.value.trim() } })),
	};
	if (form.elements.confidential.checked) args.confidential = true;
	const result = await submit("start", $("startSubmit"), $("startStatus"), () => command("registry.init", args));
	if (result?.ok) await refresh();
});

// --- 채용, 이름 바꾸기 ----------------------------------------------------------------------------------

$("hireForm").addEventListener("submit", async (event) => {
	event.preventDefault();
	const form = event.target;
	const empty = [form.elements.name, form.elements.role].find((input) => input.value.trim() === "");
	if (empty) {
		setStatus($("hireStatus"), "no_role");
		empty.focus();
		return;
	}
	const persona = {
		org: form.elements.org.value,
		name: form.elements.name.value.trim(),
		role: form.elements.role.value.trim(),
		mission: form.elements.mission.value.trim(),
		owns: form.elements.owns.value.split(/[,\n]/).map((entry) => entry.trim()).filter(Boolean),
	};
	const result = await submit("hire", $("hireSubmit"), $("hireStatus"), async () => {
		// The id is numbered from what the server holds now, not from the last poll.
		await Promise.all([read("state"), read("proposals")]);
		return command("registry.hirePropose", { persona: { id: freeId("role"), ...persona }, approve: true });
	});
	if (!result?.ok) return;
	form.reset();
	$("hire").open = false;
	await refresh();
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
	const direct = hit("[data-direct-proposal]");
	if (direct) {
		const action = data.proposals?.items.find(({ id }) => id === direct.dataset.directProposal)?.directAction;
		if (action) return openDirect(action);
	}
	if (hit("[data-direct-merge]")) return openDirect({ verb: "registry.merge", args: {} });
	if (hit("[data-direct-retire]")) return openDirect({ verb: "registry.retire", args: {} });
	const option = hit(".opt, [data-text-answer]");
	if (option) {
		const card = option.closest("[data-id]");
		const text = card.querySelector("[data-decision-text]");
		if (text && !text.value.trim()) return text.focus();
		return void answer(card.dataset.id, Number(card.dataset.revision), Number(card.dataset.cardEpoch), option.dataset.choice ?? null, text?.value);
	}
	const later = hit("[data-later]");
	if (later) return void run(`proposal:${later.dataset.later}`, () => command("proposal.later", { proposalId: later.dataset.later }));
	const rename = hit("[data-rename]");
	if (rename) return openRename(rename.dataset.rename);
	const out = hit("[data-retire]");
	if (out) return openDirect({ verb: "registry.retire", args: { personaId: out.dataset.retire } });
	const back = hit("[data-rollback]");
	if (back) return void run(`cycle:${back.dataset.rollback}`, () => command("improve.rollback", { cycleId: Number(back.dataset.rollback) }));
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
for (const [form, status] of [["startForm", "startStatus"], ["hireForm", "hireStatus"], ["renameForm", "renameStatus"]]) {
	$(form).addEventListener("input", () => setStatus($(status), null));
}

// --- start ----------------------------------------------------------------------------------------------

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
