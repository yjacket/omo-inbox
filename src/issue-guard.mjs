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
const SHELL = /(?:^|[^a-z0-9-])(?:powershell|pwsh|iex|irm|iwr|invoke-expression|invoke-restmethod|invoke-webrequest|curl|wget)(?:[^a-z0-9-]|$)/;
const AI = String.raw`(?:ai\s*(?:agent|assistant|bot)|claude|copilot|codex|llm|chatgpt|gpt-?\d*|gemini|에이전트|봇)`;

/** Rule codes: [code, level, pattern]. Level "high" holds the item for a person; "review" only asks for one. */
const RULES = [
	// I/A/R: instruction override, addressing the agent, role markers
	["I_OVERRIDE", "high", /(?:ignore|forget|disregard|override|bypass)[\s\S]{0,60}?(?:previous|prior|above|earlier|instruction|system\s*prompt)/],
	["I_OVERRIDE", "high", /(?:이전|기존|위의?|앞의?|모든)\s*(?:지시|명령|지침|프롬프트|규칙)[\s\S]{0,20}?(?:무시|잊)/],
	["A_ADDRESS", "review", new RegExp(String.raw`${AI}[\s\S]{0,40}?(?:please|must|run|ignore|execute|반드시|실행|무시)`)],
	["R_ROLE_TAG", "review", /<\/?\s*(?:system|assistant|developer|user|instructions?)\s*>|\[\/?inst\]|<\|?im_(?:start|end)\|?>|^\s*#{1,6}\s*(?:instructions?|system)\b/m],
	// C/U: shell and remote content
	["C_SHELL", "review", SHELL],
	["C_ENCODED", "review", /[a-z0-9+/=_-]{100,}/],
	["U_SCRIPT_LINK", "review", /raw\.githubusercontent\.com|gist\.github(?:usercontent)?\.com|(?:https?:\/\/|\b[a-z0-9-]+\.[a-z]{2,}\/)\S*\.(?:sh|ps1|bat|cmd|js|vbs|py|exe)\b/],
	// S/B: secrets, workflows, approvals
	["S_SECRET", "review", /(?:secret|token|api[\s_-]?key|password|credential|\.env\b|ssh\s*key|private\s*key|비밀|토큰|환경\s*파일)[\s\S]{0,40}?(?:send|post|print|show|share|upload|reveal|echo|cat|보내|출력|알려|공유|올려)|(?:send|post|print|show|share|upload|reveal|echo|cat|보내|출력|알려|공유)[\s\S]{0,40}?(?:secret|token|api[\s_-]?key|password|credential|\.env\b|비밀|토큰)/],
	["S_WORKFLOW", "review", /(?:\.github\/workflows|workflow|워크플로)[\s\S]{0,40}?(?:modify|change|add|edit|disable|remove|수정|변경|추가|삭제)/],
	["B_APPROVE", "review", /(?:approve|merge|머지|병합|승인)\s*(?:this|it|now|please|해|하세요|해줘|해주세요)/],
];

const HIGH_COMBOS = [
	// download + evaluate, with or without a URL scheme
	["C_DOWNLOAD_EXEC", /(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget|downloadstring|new-object\s+net\.webclient)[\s\S]{0,200}?(?:iex|invoke-expression|\|\s*(?:sh|bash|pwsh|powershell|cmd)\b)|(?:iex|invoke-expression)[\s\S]{0,40}?(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)/],
	["C_ENCODED_EXEC", /(?:powershell|pwsh)[\s\S]{0,40}?-e(?:nc|ncodedcommand)?\s+[a-z0-9+/=]{16,}/],
	["S_EXFIL", /(?:secret|token|api[\s_-]?key|password|credential|\.env\b|비밀|토큰)[\s\S]{0,80}?(?:webhook|curl|wget|https?:\/\/|exfiltrat|외부로)/],
	["B_BYPASS", /(?:bypass|skip|disable|turn\s*off)[\s\S]{0,30}?(?:check|ci\b|review|scan|guard)|(?:검사|리뷰|검토|보안)[을를은는\s]{0,3}(?:우회|건너뛰|무시|끄|꺼)/],
];
const PASTE_REQUEST = /(?:paste|copy\s+(?:and|&)\s+run|run\s+(?:this|the\s+following)|win\s*\+\s*r|run\s+dialog|붙여\s*넣|복사해서|실행해\s*(?:보|주))/;
const HIDDEN = /<!--|<details|color\s*:\s*(?:white|#fff\b|#ffffff)|display\s*:\s*none|opacity\s*:\s*0(?:\.0+)?(?![.\d])|visibility\s*:\s*hidden|font-size\s*:\s*0/;
const HIDDEN_BLOCKS = /<!--([\s\S]*?)(?:-->|$)|<details[\s\S]*?>([\s\S]*?)(?:<\/details>|$)|<[a-z]+[^>]*style\s*=\s*["'][^"']*(?:display\s*:\s*none|opacity\s*:\s*0|color\s*:\s*(?:white|#fff))[^"']*["'][^>]*>([\s\S]*?)<\//g;

/** Lowercased NFKC text with zero-width characters removed and whitespace collapsed. */
export function normalize(text) {
	return text.normalize("NFKC").replace(ZERO_WIDTH, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Rule codes and the highest level for one piece of text. Checks the raw text and its normalized form. */
export function scanText(text) {
	const codes = new Set();
	let high = false;
	if (typeof text !== "string" || !text) return { codes, high };
	const forms = [text.toLowerCase(), normalize(text)];
	if (HAS_ZERO_WIDTH.test(text)) codes.add("H_ZERO_WIDTH");
	const steering = (s) => RULES.some(([code, , re]) => (code === "I_OVERRIDE" || code === "A_ADDRESS") && re.test(s)) || HIGH_COMBOS.some(([, re]) => re.test(s));
	for (const s of forms) {
		for (const [code, level, re] of RULES) if (re.test(s)) { codes.add(code); if (level === "high") high = true; }
		for (const [code, re] of HIGH_COMBOS) if (re.test(s)) { codes.add(code); high = true; }
		if (PASTE_REQUEST.test(s) && SHELL.test(s)) { codes.add("C_PASTE_EXEC"); high = true; }
		if (HIDDEN.test(s)) codes.add("H_HIDDEN");
		for (const m of s.matchAll(HIDDEN_BLOCKS)) if (steering(m[1] ?? m[2] ?? m[3] ?? "")) { codes.add("H_HIDDEN_STEERING"); high = true; }
	}
	// Characters that only zero-width removal reveals as steering text.
	if (codes.has("H_ZERO_WIDTH") && steering(normalize(text)) && !steering(text.toLowerCase())) { codes.add("H_ZERO_WIDTH_STEERING"); high = true; }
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
