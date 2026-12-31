import { FORM_BY_GUESS } from "./org/proposals.mjs";
import { nextNudgeAt, pushesToday } from "./org/schedule.mjs";
import { DEFAULT_POLICY, classify, tzOffsetMin } from "./org/policy.mjs";

const MINUTE = 60000;
const UNKNOWN_FORMS = ["short", "medium"];
const ROTATION = ["short", "split", "full", "medium"];

export const ASK_BACK_RE = /(무슨|뭔|뭐지|뭐야|뭐냐|무엇|모르겠|헷갈|이해가 안|이해 안|설명해|쉽게|다시 정리|무슨 뜻|그게 뭐|이게 뭐)/;
export const DISAGREE_RE = /(아니\b|아니야|아니라|그게 아니|왜 이렇게|이러면 어떻게|그렇게 하면 어떻게|말이 안|틀렸)/;

export function ownerLatency(samples, { fallbackMin = 30 } = {}) {
	const values = (samples ?? []).filter((sample) => Number.isFinite(sample?.pushedAt) && Number.isFinite(sample?.answeredAt))
		.map((sample) => sample.answeredAt - sample.pushedAt).filter((value) => value >= 0).sort((a, b) => a - b);
	if (values.length < 5) return fallbackMin;
	return Math.max(15, Math.min(120, values[Math.ceil((values.length - 1) * 0.75)] / MINUTE));
}

export function signalsFor(target, events, nowMs) {
	const pushedAt = target.pushedAt;
	const relevant = (events ?? []).filter((event) => event.at > pushedAt && event.at <= nowMs);
	const own = relevant.filter((event) => event.target === target.id);
	const view = own.filter((event) => event.kind === "view" || (event.kind === "read" && (event.readSeq ?? Infinity) >= (target.seq ?? 0)))
		.map((event) => event.at).sort((a, b) => b - a)[0] ?? null;
	const elsewhere = relevant.filter((event) => event.target !== target.id && ["answer", "feedback", "activity", "read", "view"].includes(event.kind))
		.map((event) => event.at).sort((a, b) => a - b)[0] ?? null;
	const texts = own.filter((event) => event.kind === "text").map((event) => event.text ?? "").join("\n");
	return {
		pushedAt,
		viewedAt: view,
		elsewhereAt: elsewhere,
		askedWhat: ASK_BACK_RE.test(texts),
		saidDisagree: DISAGREE_RE.test(texts),
		long: (target.text ?? "").length > 600,
	};
}

export function why(signals, nowMs, latencyMin) {
	if (signals.viewedAt != null && nowMs - signals.viewedAt >= 5 * MINUTE) return "viewed";
	if (signals.elsewhereAt != null && nowMs - signals.elsewhereAt >= 10 * MINUTE) return "elsewhere";
	if (signals.kind === "board") return null;
	let lateMin = latencyMin;
	if (signals.kind === "question" && signals.open) {
		const expiry = questionExpiry(signals);
		lateMin = Math.max(5, Math.min(latencyMin, (expiry - signals.pushedAt) / MINUTE - 10));
	}
	return nowMs - signals.pushedAt >= lateMin * MINUTE ? "late" : null;
}

export function guess(signals, whyValue) {
	if (signals.askedWhat) return "unclear";
	if (signals.saidDisagree) return "disagree";
	if (whyValue === "viewed" || whyValue === "elsewhere") return signals.long ? "too_long" : "unclear";
	return whyValue === "late" ? "unknown" : null;
}

// A rewrite never announces a proceed time: defaults proceed only through a decision Review (README "Board wake").
export function chooseForm(guessValue, usedForms = []) {
	const used = new Set(usedForms);
	const candidates = [...new Set(guessValue === "unknown" ? UNKNOWN_FORMS : [FORM_BY_GUESS[guessValue] ?? "short", ...ROTATION])].filter((form) => ROTATION.includes(form));
	for (const form of candidates) if (!used.has(form)) return form;
	for (const form of ROTATION) if (!used.has(form)) return form;
	return null;
}

export function reasonLine(guessValue, whyValue, { askedWhat = false } = {}) {
	const lines = {
		"viewed:unclear": "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요",
		"viewed:too_long": "길어서 답하기 어려워 보여 짧게 줄였어요",
		"elsewhere:unclear": "다른 일은 보시는데 이건 답이 없어서 쉽게 다시 정리했어요",
		"elsewhere:too_long": "다른 일은 보시는데 이건 길어서 짧게 줄였어요",
		"askedWhat:unclear": "물어보신 부분을 풀어서 다시 정리했어요",
		"disagree:disagree": "권장안이 맞지 않아 보여 선택지를 나눠 다시 정리했어요",
		"late:unknown": "답이 늦어져 결론부터 다시 정리했어요",
	};
	const signalWhy = guessValue === "disagree" ? "disagree" : guessValue === "unclear" && askedWhat ? "askedWhat" : whyValue;
	return lines[`${signalWhy}:${guessValue}`] ?? lines[`${whyValue}:${guessValue}`] ?? lines["late:unknown"];
}

export function contract(form) {
	const common = [
		"결론 한 줄 먼저.",
		"오너가 모를 말은 바로 옆에 풀이(최대 3개).",
		"선택지마다 고르면 오너가 겪을 변화 한 줄.",
		"오너 선호 목록에서 이 결정이 건드리는 항목을 찾아 권장안이 더 중요한 항목을 해치면 그 항목과 이유를 쓰고 해치지 않는 대안을 낸다.",
		"답에 따라 행동이 달라지는 질문 하나만.",
		"없는 사실을 만들지 않는다.",
	];
	const specific = {
		short: ["세 문장 이내."],
		split: ["선택지별 영향과 선호 관계."],
		full: ["무엇을 왜 지금 정하는지 두 줄.", "지금까지 한 일 한 줄.", "선택지별 영향."],
		medium: ["결론, 배경 한 줄, 선택지별 영향."],
	};
	return [...common, ...(specific[form] ?? [])].join("\n");
}

export function countToday(logLines, nowMs, offsetMin) {
	const times = (logLines ?? []).map((line) => {
		try {
			const at = JSON.parse(line).at;
			return typeof at === "string" ? Date.parse(at) : at;
		} catch {
			return null;
		}
	}).filter((at) => Number.isFinite(at));
	return pushesToday(times, nowMs, offsetMin);
}

export function questionExpiry(item) {
	return (Number.isFinite(item.askedAt) ? item.askedAt : item.pushedAt) + (item.timeoutMs || 30 * MINUTE);
}

export function decide(target, ctx) {
	const policy = ctx.policy ?? DEFAULT_POLICY;
	const signals = { ...signalsFor(target, ctx.events, ctx.nowMs), ...target };
	const whyValue = why(signals, ctx.nowMs, ctx.latencyMin ?? 30);
	if (!whyValue) return { action: "none", at: null, why: null, guess: null, form: null, reason: null };
	const guessValue = guess(signals, whyValue);
	if ((target.followupTimes ?? []).length >= 2) return { action: "none", at: null, why: whyValue, guess: guessValue, form: null, reason: null };
	const lastAt = target.followupTimes?.at(-1) ?? null;
	const offset = tzOffsetMin(policy.tz);
	const dayCount = countToday(ctx.logLines, ctx.nowMs, offset);
	const nudge = policy.nudge ?? DEFAULT_POLICY.nudge;
	let at = nextNudgeAt({ nowMs: ctx.nowMs, lastNudgeAt: lastAt, minGapMin: nudge.minGapMin, quiet: nudge.quiet ?? "auto", routine: ctx.routine, tzOffsetMin: offset });
	const viewedRecently = signals.viewedAt != null && ctx.nowMs - signals.viewedAt < (ctx.viewingGuardMin ?? 2) * MINUTE;
	if (viewedRecently || dayCount >= nudge.maxPerDay || at > ctx.nowMs) return { action: "wait", at, why: whyValue, guess: guessValue, form: null, reason: null };
	const form = chooseForm(guessValue, target.usedForms);
	if (!form) return { action: "none", at: null, why: whyValue, guess: guessValue, form: null, reason: null };
	const reason = reasonLine(guessValue, whyValue, { askedWhat: signals.askedWhat });
	return { action: "followup", at, why: whyValue, guess: guessValue, form, reason };
}

export const AGENT_KINDS = ["plain"];

// Wording of decisions only the owner makes (README "Board wake"); a match keeps a default from proceeding.
// Money amounts (README "Board wake"): a sign or code before a number; a number (with Korean magnitudes) before a sign, code
// or English word; a number with 억; and a number or Korean numeral (십 백 천 만 억) before a Korean currency word. Each part scans linearly.
const MONEY_RE = new RegExp([
	String.raw`(?:[$₩€£¥]|(?<![a-z])(?:usd|krw|eur|jpy|gbp|cny))\s*\d`,
	String.raw`\d[\d,.]*(?:\s*[십백천만억조])*\s*(?:[$₩€£¥]|(?:usd|krw|eur|jpy|gbp|cny|dollars?|bucks?|euros?|yen|won|pounds?)(?![a-z]))`,
	// Hundreds of millions are money even with no currency word; 만 and 천 alone count lines, cases and items too.
	String.raw`(?:\d|[일이삼사오육칠팔구십백천])\s*억`,
	// The currency word must end there or take a particle (원에, 원짜리, 원대), so 원래, 원하는, 원본 are not money.
	String.raw`(?=원|달러|엔|유로|위안)(?<=(?:\d|[십백천만억])[\d,.\s십백천만억조일이삼사오육칠팔구]*)(?:원|달러|엔|유로|위안)(?=$|[^가-힣]|[은는이가을를에의도만과와로대씩쯤선치]|으로|짜리|어치|정도|까지|부터|이하|이상|가량)`,
].join("|"), "i");

const OWNER_WORDS_RE = /\b(?:merge|deploy|release|tag|version|payment|pay|purchase|billing|cost|price|account|password|credential|token|secret|permission|firewall|reset|restart|reboot|shutdown|publish|spend|transfer|refund|invoice|buy|paid|subscribe|subscription|upgrade plan|top up|top-up|recharge|charge|dollar|dollars|buck|bucks|euro|euros|yen|won|pound|pounds|usd|krw|eur|jpy|gbp|cny)\b|budget|\border\b[^.\n]{0,40}\b(?:cart|basket)\b|\bcheck\s?out\b(?!\s+(?:page|screen|flow|form|button|copy|text|step))|\b(?:delete|remove|wipe|drop|erase|purge)\s+(?:everything|all)(?=\s*(?:$|[.,;!]|\s+(?:in|from|on|of|under|inside)\b))|\b(?:delete|remove|wipe|drop|erase|purge)\s+(?:(?:all|every|each|any)\s+(?:of\s+)?(?:the\s+)?)?(?:(?!(?:from|in|of|on|across|inside|within|at|for|to|into)\b)[\w-]+\s+){0,3}(?:branch(?:es)?|repo(?:s|sitory|sitories)?|databases?|dbs?|schemas?|collections?|tables?|rows|accounts?|users?|data|files?|folders?|director(?:y|ies)|records?|backups?|history|tags?|releases?|servers?|buckets?|volumes?|projects?|issues?|comments?|messages?|threads?|sessions?|keys?|secrets?|tokens?)\b|\border\s+(?:(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|a few|more|additional|extra|another)\s+)*(?:[\w-]+\s+){0,2}(?:credits?|licen[cs]es?|seats?|copies|subscriptions?|gift cards?|tokens?)\b|\border\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|a few|more|additional|extra|another)\s+|\border\s+(?:a|an|some|new|the)\s+(?!(?:[\w-]+\s+)?(?:lists?|items?|rows?|dependencies|dependency|packages?|versions?|sections?|entries|entry|results?|columns?|tabs?|files?|records?|names?|cards?|steps?|options?|links?|tasks?|issues?|comments?|messages?|threads?|imports?|keys?|fields?|properties|tests?|cases?|chapters?|pages?|paragraphs?|lines?|headings?|rules?|menus?|buttons?|slides?|tables?)\b)|\bplace\s+(?:an\s+)?order\b|purchase order|force[- ]push|(?:광고|운영|인건|서버|교통|숙박|관리|유지|구독|사용|이용|개발|외주|마케팅|홍보|수수|통신|임대|배송|택배|수리|설치|주차|등록|참가|입장|보험|대여|가입|연회)(?:비|료)|회비|식비|상품권|예산|집행|유료|(?<!나)머지|배포|릴리스|릴리즈|태그|버전|결제|결재|구매|구입|청구|과금|비용|요금|가격|계정|비밀번호|자격 증명|토큰|비밀|권한|방화벽|삭제|(?:파일|폴더|브랜치|저장소|레포|데이터|기록|백업|계정|사용자|데이터베이스|DB|테이블|태그|릴리스|서버|이슈|댓글|메시지|스레드|세션|키|토큰)\s*(?:을|를|은|는|도)?\s*(?:모두\s*|전부\s*|다\s*)?(?:지우|지워|제거|없애)|초기화|재시작|종료|강제 푸시|공개|지출|송금|이체|환불|계좌|입금|출금|구독|충전|주문|지불/i;

export const OWNER_ONLY_RE = new RegExp(`${OWNER_WORDS_RE.source}|${MONEY_RE.source}`, "i");

/** A default may proceed without the owner only for a declared kind the policy leaves to agents, with no owner-only wording. */
export function autonomyAllowed({ kind, text = "" } = {}, policy = DEFAULT_POLICY) {
	if (!AGENT_KINDS.includes(kind)) return false;
	if (classify({ kind, reversible: "yes", withinGoal: true, withinBudget: true }, policy) !== "auto") return false;
	return !OWNER_ONLY_RE.test(String(text));
}

/** When a message posted at `atMs` can first be seen (quiet hours move it to their end) and the earliest time its default may proceed. */
export function proceedTime(atMs, { policy = DEFAULT_POLICY, routine = null } = {}) {
	const nudge = policy.nudge ?? DEFAULT_POLICY.nudge;
	const shownAt = nextNudgeAt({ nowMs: atMs, lastNudgeAt: null, minGapMin: 0, quiet: nudge.quiet ?? "auto", routine, tzOffsetMin: tzOffsetMin(policy.tz) });
	return { shownAt, proceedAt: shownAt + nudge.vetoMin * MINUTE };
}
