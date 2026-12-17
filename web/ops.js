/*
 * 운영 현황 (web/ops.html): the sessions the organization runs, from GET /api/org/sessions. A value the server
 * couldn't read arrives as null and shows as 확인 안 됨; nothing here fills it in.
 */
const STATES = [["running", "진행 중"], ["waiting", "대기"], ["stopped", "멈춤"], ["done", "끝남"]];
const STATE_LABEL = Object.fromEntries(STATES);
const UNKNOWN = "확인 안 됨";
const DOCKET_KINDS = { onboard: "첫 준비", route: "배정", check: "검토", coord: "조율", revise: "고쳐 쓰기", demand: "요구", decide: "결정", consult: "컨설팅", survey: "조사", profile: "주인 파악", weekplan: "주간 계획" };
const REFRESH_MS = 30000;
const OFFICE = "office";

const $ = (id) => document.getElementById(id);
const view = { status: undefined, org: undefined };
let data = null;
let loading = false;

function h(tag, attrs, ...kids) {
	const node = document.createElement(tag);
	for (const [key, value] of Object.entries(attrs ?? {})) {
		if (value === null || value === undefined || value === false) continue;
		if (key === "class") node.className = value;
		else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
		else node.setAttribute(key, value === true ? "" : value);
	}
	for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) node.append(kid instanceof Node ? kid : String(kid));
	return node;
}

const stateKey = (status) => status ?? "unknown";
const state = (status) => h("span", { class: "state" }, h("span", { class: `dot ${stateKey(status)}`, "aria-hidden": "true" }), STATE_LABEL[status] ?? UNKNOWN);
const none = (text = UNKNOWN) => h("span", { class: "none" }, text);

const timeFmt = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayFmt = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric" });
function when(ms) {
	const at = new Date(ms);
	return at.toDateString() === new Date().toDateString() ? timeFmt.format(at) : `${dayFmt.format(at)} ${timeFmt.format(at)}`;
}

const kindOf = (session) => DOCKET_KINDS[session.docketKind] ?? session.docketKind;

function titleOf(session) {
	if (session.title) return session.title;
	if (session.docketKind) return `안건 · ${kindOf(session)}`;
	return UNKNOWN;
}

const teamKey = (session) => session.org ?? "";
const teamName = (session) => (session.org === OFFICE ? "총괄" : session.orgName ?? session.org ?? "팀 없음");

// A persona with no team is known to have none; a persona the registry lacks is not known at all.
function whoOf(session) {
	if (session.personaName === null) return `${session.personaId} · ${UNKNOWN}`;
	return `${session.personaName} · ${teamName(session)}`;
}

function worktreeChips(links, trees) {
	return h("span", { class: "wts" }, links.map((link) => {
		const tree = trees.get(link.path);
		const how = link.via === "cwd" ? "이 작업트리에서 실행" : "이 작업트리의 파일을 고침";
		const label = [h("span", { class: "branch" }, tree?.branch ?? "브랜치 없음"), h("span", { class: "repo" }, tree?.repo ?? link.path)];
		return tree?.url
			? h("a", { class: "wt", href: tree.url, target: "_blank", rel: "noopener", title: `${how} · GitHub에서 열기` }, label)
			: h("span", { class: "wt", title: how }, label);
	}));
}

function childTree(children, trees) {
	if (children === null) return none();
	if (children.length === 0) return none("없음");
	return h("ol", { class: "tree" }, children.map((child) => h("li", { class: "child" },
		h("div", { class: "line" }, state(child.status), h("span", { class: "ctitle" }, child.title ?? UNKNOWN)),
		child.worktrees.length > 0 ? worktreeChips(child.worktrees, trees) : null,
		child.children.length > 0 ? childTree(child.children, trees) : null,
	)));
}

function card(session, trees) {
	return h("li", { class: "card", id: `s-${session.sessionId}` },
		h("div", { class: "head" }, state(session.status), session.docketKind && session.title ? h("span", { class: "chip" }, kindOf(session)) : null, h("span", { class: "title" }, titleOf(session)), h("span", { class: "when" }, `${when(session.launchedAt)} 시작`)),
		h("div", { class: "meta" }, whoOf(session)),
		h("dl", { class: "facts" },
			h("dt", {}, "스레드"), h("dd", {}, session.name ?? none(), " ", h("span", { class: "id" }, session.sessionId.slice(0, 8))),
			h("dt", {}, "작업트리"), h("dd", {}, session.worktrees.length > 0 ? worktreeChips(session.worktrees, trees) : none()),
			h("dt", {}, "하위 세션"), h("dd", {}, childTree(session.children, trees)),
		),
	);
}

function toggle(key, value) {
	view[key] = view[key] === value ? undefined : value;
	render();
}

function renderFilters() {
	const inTeam = data.sessions.filter((session) => view.org === undefined || teamKey(session) === view.org);
	const unknown = inTeam.filter((session) => session.status === null).length;
	const counts = [...STATES, ...(unknown > 0 ? [[null, UNKNOWN]] : [])].map(([status, label]) => h("button", {
		type: "button", class: "count", "aria-pressed": String(view.status === status), onclick: () => toggle("status", status),
	}, h("span", { class: "n" }, inTeam.filter((session) => session.status === status).length), h("span", { class: "state" }, h("span", { class: `dot ${stateKey(status)}`, "aria-hidden": "true" }), label)));
	$("counts").replaceChildren(...counts);
	const teams = new Map(data.sessions.map((session) => [teamKey(session), teamName(session)]));
	$("teams").replaceChildren(
		h("button", { type: "button", class: "team", "aria-pressed": String(view.org === undefined), onclick: () => { view.org = undefined; render(); } }, "전체"),
		...[...teams].map(([key, name]) => h("button", { type: "button", class: "team", "aria-pressed": String(view.org === key), onclick: () => toggle("org", key) }, name)),
	);
}

function renderSessions(trees) {
	const shown = data.sessions.filter((session) => (view.org === undefined || teamKey(session) === view.org) && (view.status === undefined || session.status === view.status));
	$("sessions").replaceChildren(...shown.map((session) => card(session, trees)));
	$("sessionsSum").textContent = `최근 7일 · ${shown.length}개`;
	const empty = $("sessionsEmpty");
	empty.hidden = shown.length > 0;
	empty.textContent = data.sessions.length === 0 ? "최근 7일 동안 띄운 세션이 없습니다" : "조건에 맞는 세션이 없습니다";
}

function renderTrees(trees) {
	const sessions = new Map(data.sessions.map((session) => [session.sessionId, session]));
	const repos = new Map();
	for (const tree of trees.values()) repos.set(tree.repo, [...(repos.get(tree.repo) ?? []), tree]);
	const repoUrl = (list) => list.find((tree) => tree.url)?.url.replace(/\/tree\/.*$/, "") ?? null;
	const ext = (href, label = "GitHub") => href ? h("a", { class: "ext", href, target: "_blank", rel: "noopener" }, label) : null;
	const tied = [...repos].filter(([, list]) => list.some((tree) => tree.sessions.length > 0));
	const rest = [...repos].filter(([, list]) => list.every((tree) => tree.sessions.length === 0));
	const tie = (id) => {
		const session = sessions.get(id);
		return h("li", {}, h("a", { href: `#s-${id}`, onclick: () => { view.status = undefined; view.org = undefined; render(); } },
			h("span", { class: `dot ${stateKey(session?.status ?? null)}`, "aria-hidden": "true" }),
			h("span", {}, session ? `${session.personaName ?? session.personaId} · ${titleOf(session)}` : id.slice(0, 8))));
	};
	const blocks = tied.map(([repo, list]) => h("div", { class: "block" },
		h("h3", {}, repo, ext(repoUrl(list))),
		h("ul", { class: "trees" }, list.map((tree) => h("li", {},
			h("div", { class: "tline" }, h("span", { class: "branch" }, tree.branch ?? "브랜치 없음"), tree.main ? h("span", { class: "chip" }, "기본") : null, ext(tree.url, "브랜치")),
			h("div", { class: "where" }, tree.path),
			tree.sessions.length > 0 ? h("ul", { class: "ties" }, tree.sessions.map(tie)) : h("div", { class: "ties" }, none("연결된 세션 확인 안 됨")),
		))),
	));
	if (rest.length > 0) blocks.push(h("div", { class: "block" },
		h("h3", {}, "연결된 세션 확인 안 됨"),
		h("ul", { class: "others" }, rest.map(([repo, list]) => h("li", {},
			h("span", { class: "name" }, repo), h("span", { class: "branch" }, list.map((tree) => tree.branch ?? "브랜치 없음").join(", ")), ext(repoUrl(list)),
		))),
	));
	$("trees").replaceChildren(...blocks);
	$("treesSum").textContent = `${trees.size}개`;
}

function render() {
	const trees = new Map(data.worktrees.map((tree) => [tree.path, tree]));
	$("at").textContent = `${when(data.at)} 기준`;
	renderFilters();
	renderSessions(trees);
	renderTrees(trees);
	$("board").hidden = false;
}

async function load() {
	if (loading) return;
	loading = true;
	$("refresh").setAttribute("aria-busy", "true");
	try {
		const res = await fetch("/api/org/sessions", { headers: { accept: "application/json" }, cache: "no-store" });
		const body = await res.json().catch(() => null);
		if (res.status === 404 && body?.code === "no_org") {
			$("noOrg").hidden = false;
			$("error").hidden = true;
			return;
		}
		if (!res.ok || !body) throw new Error(`sessions ${res.status}`);
		data = body;
		$("error").hidden = true;
		render();
	} catch {
		$("error").hidden = false;
	} finally {
		loading = false;
		$("wait").hidden = true;
		$("app").setAttribute("aria-busy", "false");
		$("refresh").removeAttribute("aria-busy");
	}
}

$("refresh").addEventListener("click", load);
$("retry").addEventListener("click", load);
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") load();
});
setInterval(() => {
	if (document.visibilityState === "visible") load();
}, REFRESH_MS);
load();
