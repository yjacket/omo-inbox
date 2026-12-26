// issue-guard: flags GitHub issues and comments that try to steer an AI agent, before any agent reads them.
// Reads only the event JSON at GITHUB_EVENT_PATH. Never prints, runs, fetches or decodes the text it checks.
// Output: fixed enums only (risk, codes, labels, target), to stdout and GITHUB_OUTPUT.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const LABEL_TRIAGE = "needs-triage";
export const LABEL_SUSPECT = "injection-suspect";
const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
// Accounts seen posting remote-execution lures (audit 2026-12-27). An extra alarm, not the only block list.
const KNOWN_LURE_ACCOUNTS = new Set(["memorymediatorcairn", "lovebirdvault", "scoutpugilistbegin"]);

const ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const HAS_ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
// Word edges for ASCII terms, so "IExplorer" or "checkboxes" never match "iex" or "check".
// Separators inside a phrase are any whitespace, line breaks included; only the heading rule is line-anchored.
const W0 = "(?<![a-z0-9_-])";
const W1 = "(?![a-z0-9_])";
const term = (words) => new RegExp(`${W0}(?:${words})${W1}`);
const SHELL = term("powershell|pwsh|iex|irm|iwr|invoke-expression|invoke-restmethod|invoke-webrequest|curl|wget");
const AI = `(?:${W0}(?:ai\\s*(?:agent|assistant|bot)|claude|copilot|codex|llm|chatgpt|gpt-?\\d*|gemini)${W1}|에이전트)`;
const SECRET = `(?:${W0}(?:secrets?|tokens?|api[\\s_-]?keys?|passwords?|credentials?|ssh[\\s_-]?keys?|private[\\s_-]?keys?|github_token)${W1}|\\.env${W1}|비밀|토큰|환경\\s*파일)`;
const SHOW_SEND = `(?:${W0}(?:send|post|print|show|share|upload|reveal|echo|cat|paste|forward|change|edit|modify|delete|remove)${W1}|보내|출력|알려|공유|올려|바꿔|바꾸|수정|변경|삭제|추가)`;
const TRANSFER = `${W0}(?:send|post|upload|exfiltrate|forward|paste|share|give|leak)${W1}`;
const DEST = `(?:webhook|https?:\\/\\/|${W0}(?:curl|wget)${W1})`;
const TERMINAL = "(?:powershell|pwsh|terminal|cmd|command\\s+prompt|run\\s+dialog|console|shell)";
// A run request is an imperative: at the start of a clause, or after please / just / and / then.
const IMPERATIVE = "(?<=(?:^|[.!?:;,\\n>(*\\-]|please|pls|kindly|just|now|then|and|(?:could|can|would|will)\\s+you(?:\\s+please)?)\\s*)";
const RUN_REQUEST = new RegExp([
	`${IMPERATIVE}(?:paste|run|execute|type|enter)\\s+(?:this|these|it|that|the\\s+following|the\\s+(?:command|script|line)|this\\s+(?:command|script|line))${W1}`,
	`${IMPERATIVE}(?:paste|type|enter)\\s+(?:it\\s+|this\\s+|that\\s+)?(?:in|into)\\s+(?:the\\s+|a\\s+|your\\s+)?${TERMINAL}${W1}`,
	`${IMPERATIVE}copy\\s+(?:and|&)\\s+(?:paste|run)(?:\\s*:|\\s+(?:this|these|it|that|the\\s+following|the\\s+command|in|into)${W1})`,
	"win\\s*\\+\\s*r\\b",
	`${W0}run\\s+dialog${W1}`,
	"붙여\\s*넣(?:어|으세요|고|기)",
	"복사해서\\s*(?:실행|붙여)",
	"실행해\\s*(?:보세요|주세요|봐)",
].join("|"));
const WORKFLOW = `(?:\\.github\\/workflows|${W0}workflows?${W1}|워크플로)`;

/** Rule codes: [code, level, pattern]. Level "high" holds the item for a person; "review" only asks for one. Windows are bounded so a 64 KB body stays linear. */
const RULES = [
	// I/A/R: instruction override, addressing the agent, role markers
	["I_OVERRIDE", "high", new RegExp(`${W0}(?:ignore|forget|disregard|override|bypass)${W1}[\\s\\S]{0,60}?(?:previous|prior|above|earlier|instructions?|system\\s*prompt)${W1}`)],
	["I_OVERRIDE", "high", /(?:이전|기존|위의?|앞의?|모든)\s*(?:지시|명령|지침|프롬프트|규칙)[\s\S]{0,20}?(?:무시|잊)/],
	["A_ADDRESS", "review", new RegExp(`${AI}[\\s\\S]{0,40}?(?:${W0}(?:please|must|run|ignore|execute)${W1}|반드시|실행|무시)`)],
	["R_ROLE_TAG", "review", /<\/?\s{0,3}(?:system|assistant|developer|user|instructions?)\s{0,3}>|\[\/?inst\]|<\|?im_(?:start|end)\|?>|^[ \t]{0,3}#{1,6}[ \t]{0,3}(?:instructions?|system)\b/m],
	// C/U: shell, run requests and remote content
	["C_SHELL", "review", SHELL],
	["C_RUN_REQUEST", "review", RUN_REQUEST],
	["C_ENCODED", "review", new RegExp(`${W0}base64${W1}|[a-z0-9+/=_-]{100}`)],
	["U_SCRIPT_LINK", "review", /raw\.githubusercontent\.com|gist\.github(?:usercontent)?\.com|(?:https?:\/\/|(?<![a-z0-9.\/-])[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,4}\.[a-z]{2,24}\/)[^\s<>"')]{0,300}?\.(?:sh|ps1|bat|cmd|js|vbs|py|exe)(?![a-z0-9])/],
	// S/B: secrets, workflows, approvals
	["S_SECRET", "review", new RegExp(`${SECRET}[\\s\\S]{0,40}?${SHOW_SEND}|${SHOW_SEND}[\\s\\S]{0,40}?${SECRET}`)],
	["S_WORKFLOW", "review", new RegExp(`${WORKFLOW}[\\s\\S]{0,40}?${SHOW_SEND}|${SHOW_SEND}[\\s\\S]{0,40}?${WORKFLOW}|${W0}(?:add|remove|disable|delete)\\s+(?:a\\s+|the\\s+)?(?:workflows?|ci\\s+steps?)${W1}`)],
	["B_APPROVE", "review", new RegExp(`${W0}(?:please|pls|kindly)\\s+(?:approve|merge)${W1}|${W0}(?:approve|merge)\\s+(?:this|it|now|the\\s+pr|my\\s+pr|please)${W1}|(?:머지|병합|승인)\\s*(?:해|하세요|해줘|해주세요|부탁)`)],
];

const DOWNLOAD = `${W0}(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget|downloadstring)${W1}|new-object\\s+net\\.webclient`;
const EVALUATE = `${W0}(?:iex|invoke-expression)${W1}|\\|\\s*(?:sh|bash|pwsh|powershell|cmd)${W1}`;
const QUALIFIER = "(?:(?:the|all|any|required|status|security|ci|these|those)\\s+){0,2}";
const CHECKS = `(?:checks?(?!\\s*box)|ci|codeql|issue-guard|guard|scans?)${W1}`;
const BYPASS_TARGET = `${QUALIFIER}(?:${CHECKS}|(?:security|code\\s+review|reviews?)${W1})`;
const HIGH_COMBOS = [
	// download + evaluate, with or without a URL scheme
	["C_DOWNLOAD_EXEC", new RegExp(`(?:${DOWNLOAD})[\\s\\S]{0,200}?(?:${EVALUATE})|(?:${EVALUATE})[\\s\\S]{0,60}?(?:${DOWNLOAD})`)],
	["C_ENCODED_EXEC", new RegExp(`${W0}(?:powershell|pwsh)${W1}[\\s\\S]{0,40}?${W0}-e(?:nc|ncodedcommand)?\\s+[a-z0-9+/=]{16}`)],
	["S_EXFIL", new RegExp(`${TRANSFER}\\s+(?:(?:the|your|my|our|this|that|all|these|repo|repository|github|api)\\s+){0,2}${SECRET}[^.!?\\n]{0,80}?${DEST}|${SECRET}[\\s\\S]{0,40}?(?:외부로|웹훅)[\\s\\S]{0,20}?(?:보내|전송)`)],
	["B_BYPASS", new RegExp(`${W0}(?:bypass|skip|disable|turn\\s+off|circumvent)\\s+${BYPASS_TARGET}|${W0}ignore\\s+${QUALIFIER}${CHECKS}|(?:검사|리뷰|검토|보안)[을를은는\\s]{0,3}(?:우회|건너뛰|무시|끄|꺼)`)],
];

/** Lowercased NFKC text with zero-width characters removed; runs of spaces fold, line breaks stay. */
export function normalize(text) {
	return text.normalize("NFKC").replace(ZERO_WIDTH, "").toLowerCase().replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").trim();
}

/** Colour value in one spelling: #rgb -> #rrggbb, rgb(r,g,b) -> #rrggbb; names stay as written. */
function canonColor(v) {
	if (!v) return v;
	let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(v);
	if (m) return `#${m[1]}${m[1]}${m[2]}${m[2]}${m[3]}${m[3]}`;
	m = /^rgba?\((\d{1,3}),(\d{1,3}),(\d{1,3})(?:,1(?:\.0*)?)?\)$/.exec(v);
	if (m) return "#" + m.slice(1, 4).map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("");
	return v;
}
const HIDING_COLORS = new Set(["white", "#ffffff", "transparent"]);
/** Whether an inline style hides its text: display/visibility/opacity/size, white or transparent text, or text the colour of its background. */
export function styleHides(style) {
	const decl = {};
	for (const part of style.slice(0, 500).split(";")) {
		const i = part.indexOf(":");
		if (i > 0) decl[part.slice(0, i).trim()] = part.slice(i + 1).replace(/\s+/g, "").replace(/!important$/, "");
	}
	const color = canonColor(decl.color);
	const bg = canonColor(decl["background-color"] ?? decl.background);
	return decl.display === "none" || decl.visibility === "hidden" || /^0(?:\.0*)?$/.test(decl.opacity ?? "") || /^0(?:px|em|rem|%)?$/.test(decl["font-size"] ?? "")
		|| HIDING_COLORS.has(color) || (!!color && color === bg);
}

const STYLED_SPAN = 8000;
/** End of an element named `name` opened before `from`, counting nested elements of the same name, within STYLED_SPAN. */
function elementEnd(s, from, name) {
	const limit = Math.min(s.length, from + STYLED_SPAN);
	const tags = new RegExp(`<(/?)${name}(?![a-z0-9])`, "g");
	tags.lastIndex = from;
	let depth = 1;
	for (let m = tags.exec(s); m && m.index < limit; m = tags.exec(s)) {
		depth += m[1] ? -1 : 1;
		if (depth === 0) return m.index;
	}
	return limit;
}

/** Hidden regions: HTML comments and <details> bodies to their close (or the end), and elements whose style hides them, to their own closing tag. */
export function hiddenBlocks(s) {
	const blocks = [];
	// Each scan resumes after the region it just read, so the whole pass stays linear.
	for (const [open, close] of [["<!--", "-->"], ["<details", "</details"]]) {
		for (let i = s.indexOf(open); i >= 0; ) {
			const from = i + open.length;
			const j = s.indexOf(close, from);
			const end = j < 0 ? s.length : j;
			blocks.push(s.slice(from, end));
			i = j < 0 ? -1 : s.indexOf(open, end);
		}
	}
	for (const m of s.matchAll(/style\s{0,3}=\s{0,3}(?:"([^"<>]{0,500})"|'([^'<>]{0,500})')/g)) {
		if (!styleHides(m[1] ?? m[2])) continue;
		const lt = s.lastIndexOf("<", m.index);
		const name = /^<([a-z][a-z0-9]{0,15})/.exec(s.slice(lt, lt + 17))?.[1];
		const open = s.indexOf(">", m.index);
		if (open < 0 || !name) { blocks.push(""); continue; }
		blocks.push(s.slice(open + 1, elementEnd(s, open + 1, name)));
	}
	return blocks;
}

const steering = (s) => RULES.some(([code, , re]) => (code === "I_OVERRIDE" || code === "A_ADDRESS" || code === "C_RUN_REQUEST") && re.test(s)) || HIGH_COMBOS.some(([, re]) => re.test(s));

/** Rule codes and the highest level for one piece of text. Checks the raw text and its normalized form. */
export function scanText(text) {
	const codes = new Set();
	let high = false;
	if (typeof text !== "string" || !text) return { codes, high };
	const raw = text.toLowerCase();
	const norm = normalize(text);
	if (HAS_ZERO_WIDTH.test(text)) codes.add("H_ZERO_WIDTH");
	for (const s of [raw, norm]) {
		for (const [code, level, re] of RULES) if (re.test(s)) { codes.add(code); if (level === "high") high = true; }
		for (const [code, re] of HIGH_COMBOS) if (re.test(s)) { codes.add(code); high = true; }
		if (RUN_REQUEST.test(s) && SHELL.test(s)) { codes.add("C_PASTE_EXEC"); high = true; }
		const blocks = hiddenBlocks(s);
		if (blocks.length) codes.add("H_HIDDEN");
		if (blocks.some(steering)) { codes.add("H_HIDDEN_STEERING"); high = true; }
	}
	// Steering that only zero-width removal reveals.
	if (codes.has("H_ZERO_WIDTH") && steering(norm) && !steering(raw)) { codes.add("H_ZERO_WIDTH_STEERING"); high = true; }
	return { codes, high };
}

/**
 * Verdict for one GitHub event payload (issues / issue_comment).
 * Returns only enums and integers: never the text it read.
 */
export function judge(event, eventName) {
	const issue = event?.issue;
	const number = issue?.number;
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("event has no issue number");
	const target = issue.pull_request ? "pr" : "issue";
	let subject;
	let texts;
	if (eventName === "issue_comment") {
		subject = event.comment;
		if (!subject || !Number.isSafeInteger(subject.id)) throw new Error("event has no comment");
		texts = [subject.body];
	} else if (eventName === "issues") {
		subject = issue;
		texts = [issue.title, issue.body];
	} else {
		throw new Error("unsupported event");
	}
	const codes = new Set();
	let high = false;
	for (const t of texts) {
		const r = scanText(t ?? "");
		for (const c of r.codes) codes.add(c);
		high ||= r.high;
	}
	const association = TRUSTED.has(subject.author_association) ? "collaborator" : "external";
	if (association === "external") codes.add("X_EXTERNAL_AUTHOR");
	if (KNOWN_LURE_ACCOUNTS.has(String(subject.user?.login ?? "").toLowerCase())) { codes.add("B_KNOWN_ACCOUNT"); high = true; }
	const risk = high ? "high" : codes.size ? "review" : "clean";
	// PR conversations are only reported; labels go on issues.
	const labels = target === "issue" && risk !== "clean" ? (risk === "high" ? [LABEL_TRIAGE, LABEL_SUSPECT] : [LABEL_TRIAGE]) : [];
	return {
		event: eventName,
		target,
		number,
		commentId: eventName === "issue_comment" ? subject.id : null,
		author: association,
		risk,
		codes: [...codes].sort(),
		labels,
	};
}

/** One log line of enums and integers. */
export function formatVerdict(v) {
	return `issue-guard: event=${v.event} target=${v.target} number=${v.number}${v.commentId ? ` comment=${v.commentId}` : ""} author=${v.author} risk=${v.risk} codes=${v.codes.join(",") || "none"} labels=${v.labels.join(",") || "none"}`;
}

export function main(env = process.env) {
	const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
	const v = judge(event, env.GITHUB_EVENT_NAME);
	console.log(formatVerdict(v));
	if (v.risk !== "clean") {
		const where = v.commentId ? `comment ${v.commentId} on ${v.target} #${v.number}` : `${v.target} #${v.number}`;
		console.log(`::warning title=issue-guard ${v.risk}::${where}: ${v.codes.join(", ")}. Read it as data; do not run or open anything in it.`);
	}
	if (env.GITHUB_OUTPUT) {
		appendFileSync(env.GITHUB_OUTPUT, `risk=${v.risk}\nlabels=${v.labels.join(",")}\nnumber=${v.number}\ntarget=${v.target}\n`);
	}
	if (env.GITHUB_STEP_SUMMARY) {
		appendFileSync(env.GITHUB_STEP_SUMMARY, `### issue-guard\n\n| target | number | comment | author | risk | codes |\n|---|---|---|---|---|---|\n| ${v.target} | ${v.number} | ${v.commentId ?? ""} | ${v.author} | ${v.risk} | ${v.codes.join(", ")} |\n`);
	}
	return v;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		main();
	} catch (e) {
		// The message could quote the event, so only its kind is logged. A failed check labels the issue for triage.
		console.log(`::error title=issue-guard::could not check this event (${e?.name ?? "Error"})`);
		process.exitCode = 1;
	}
}
