/**
 * Weekly budget metering and the launch gate (plan todo 10). Pure: the caller
 * supplies the clock offset and the session usage reader.
 */

const DAY_MS = 86400000;

export function periodStart(nowMs, tzOffsetMin) {
	const offsetMs = tzOffsetMin * 60000;
	const local = new Date(nowMs + offsetMs);
	const sinceMonday = (local.getUTCDay() + 6) % 7;
	const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
	return midnight - sinceMonday * DAY_MS - offsetMs;
}

export function usageOf(sessionIds, readUsage, usdPerMTok, { fromMs, toMs }) {
	const total = { usd: 0, tokens: 0 };
	for (const sessionId of sessionIds ?? []) {
		const used = readUsage(sessionId, fromMs, toMs);
		if (!used) continue;
		const tokens = Number(used.tokens) || 0;
		const usd = Number(used.usd) || 0;
		total.tokens += tokens;
		total.usd += usd === 0 ? (tokens * usdPerMTok) / 1000000 : usd;
	}
	return total;
}

export function level(usage, cap) {
	const ratio = cap > 0 ? usage / cap : usage > 0 ? Infinity : 0;
	if (ratio >= 1) return { ratio, level: "stop" };
	if (ratio >= 0.8) return { ratio, level: "warn" };
	return { ratio, level: "ok" };
}

export function canLaunch({ persona, org, personaUsage, orgUsage }) {
	if (level(personaUsage, persona.budget.usd).level === "stop") return { ok: false, code: "budget_persona" };
	if (level(orgUsage, org.budget.usd).level === "stop") return { ok: false, code: "budget_org" };
	return { ok: true };
}
