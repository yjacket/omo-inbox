import { FORMS, FORM_BY_GUESS } from "./org/proposals.mjs";
import { nextNudgeAt, pushesToday } from "./org/schedule.mjs";
import { DEFAULT_POLICY, classify, tzOffsetMin } from "./org/policy.mjs";

const MINUTE = 60000;
const UNKNOWN_FORMS = ["short", "default-veto", "medium"];
const ROTATION = ["short", "split", "full", "medium", "default-veto"];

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

export function chooseForm(guessValue, usedForms = [], { kind, reversible = false, defaultText } = {}) {
	const hasDefault = kind === "thread" && typeof defaultText === "string" && defaultText.trim() !== "";
	const eligible = (form) => form !== "default-veto" || (kind === "thread" && reversible === true && hasDefault);
	const used = new Set(usedForms);
	let candidates = guessValue === "unknown" ? UNKNOWN_FORMS : [FORM_BY_GUESS[guessValue] ?? "short", ...ROTATION];
	candidates = [...new Set(candidates)];
	for (const form of candidates) if (eligible(form) && !used.has(form)) return form;
	for (const form of ROTATION) if (eligible(form) && !used.has(form)) return form;
	return null;
}

function hhmm(at, offset) {
	return new Date(at + offset * MINUTE).toISOString().slice(11, 16);
}

export function reasonLine(guessValue, whyValue, { form, askedWhat = false, defaultAt, defaultText, tzOffset = 540 } = {}) {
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
	let line = lines[`${signalWhy}:${guessValue}`] ?? lines[`${whyValue}:${guessValue}`] ?? lines["late:unknown"];
	if (form === "default-veto" && defaultAt != null) line += ` 답이 없으면 ${hhmm(defaultAt, tzOffset)}에 ${defaultText}로 진행해요.`;
	return line;
}

export function contract(form, { defaultAt, defaultText, tzOffset = 540 } = {}) {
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
		"default-veto": [`답이 없으면 ${defaultAt == null ? "정해진 시각" : hhmm(defaultAt, tzOffset)}에 ${defaultText ?? "정해진 기본값"}로 진행합니다(되돌릴 수 있음).`, "다르면 무엇을 말하면 되는지."],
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
	const form = chooseForm(guessValue, target.usedForms, {
		kind: target.kind,
		reversible: target.reversible === true,
		defaultText: target.defaultText,
	});
	if (!form) return { action: "none", at: null, why: whyValue, guess: guessValue, form: null, reason: null };
	// A default already shown with its time keeps that time: a follow-up never promises another (README "Follow-ups").
	const defaultAt = form === "default-veto" ? (Number.isFinite(target.proceedAt) ? target.proceedAt : ctx.nowMs + nudge.vetoMin * MINUTE) : null;
	const reason = reasonLine(guessValue, whyValue, { form, askedWhat: signals.askedWhat, defaultAt, defaultText: target.defaultText ?? target.recommended, tzOffset: offset });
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

const OWNER_WORDS_RE = /\b(?:merge|deploy|release|tag|version|payment|pay|purchase|billing|cost|price|account|password|credential|token|secret|permission|firewall|delete|remove|wipe|reset|restart|reboot|shutdown|publish|spend|transfer|refund|invoice|buy|paid|subscribe|subscription|upgrade plan|top up|top-up|recharge|charge|dollar|dollars|buck|bucks|euro|euros|yen|won|pound|pounds|usd|krw|eur|jpy|gbp|cny)\b|budget|\border\s+(?:a|an|some|more|new|extra|credits?|licen[cs]es?|seats?|copies)\b|\bplace\s+(?:an\s+)?order\b|purchase order|force[- ]push|(?:광고|운영|인건|서버|교통|숙박|관리|유지|구독|사용|이용|개발|외주|마케팅|홍보|수수|통신|임대)비|회비|식비|가입비|(?:이용|사용|수수|구독|가입|연회)료|상품권|예산|집행|유료|(?<!나)머지|배포|릴리스|릴리즈|태그|버전|결제|결재|구매|구입|청구|과금|비용|요금|가격|계정|비밀번호|자격 증명|토큰|비밀|권한|방화벽|삭제|지우|제거|초기화|재시작|종료|강제 푸시|공개|지출|송금|이체|환불|계좌|입금|출금|구독|충전|주문|지불/i;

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
