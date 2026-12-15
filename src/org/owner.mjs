import { tzOffsetMin } from "./policy.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const PROFILE_LISTS = ["preferences", "corrections"];

const HOUR_MS = 60 * 60 * 1000;

function offsetMs(tz) {
	return tzOffsetMin(tz) * 60000;
}

function countTable(samples, offset) {
	const table = Array.from({ length: 7 }, () => Array(24).fill(0));
	for (const at of samples) {
		const local = new Date(at + offset);
		table[local.getUTCDay()][local.getUTCHours()] += 1;
	}
	return table;
}

/** Counts samples into [weekday 0-6, 0 = Sunday][hour 0-23] of local time. */
export function routineTable(samples, tz) {
	return countTable(samples, offsetMs(tz));
}

function sum(values) {
	return values.reduce((total, count) => total + count, 0);
}

function hourlyCount(table, hour) {
	return table.reduce((total, row) => total + row[hour], 0);
}

function quietHours(channels, known) {
	const quiet = Array(24).fill(false);
	if (!known) return quiet;
	const inactive = quiet.map((_, hour) => !channels.some(({ hours }) => hours[hour]));
	let start = 0;
	let length = 0;
	for (let hour = 0; hour < 24; hour += 1) {
		let run = 0;
		while (run < 24 && inactive[(hour + run) % 24]) run += 1;
		if (run > length) {
			start = hour;
			length = run;
		}
	}
	for (let i = 0; i < length; i += 1) quiet[(start + i) % 24] = true;
	return quiet;
}

export function buildRoutine({ channels, nowMs, tz, days = 28, minDays = 7, hourShare = 0.25, dayShare = 0.5 }) {
	const offset = offsetMs(tz);
	const from = nowMs - days * DAY_MS;
	const byChannel = Object.fromEntries(Object.entries(channels).map(([id, samples]) => {
		let total, activeDays, table;
		const input = samples?.table;
		if (!Array.isArray(samples) && Array.isArray(input) && input.length === 7
			&& Number.isInteger(samples.activeDays) && samples.activeDays >= 0
			&& [...input].every((row) => Array.isArray(row) && row.length === 24
				&& [...row].every((count) => Number.isFinite(count) && count >= 0))) {
			table = input;
			total = sum(table.map(sum));
			activeDays = samples.activeDays;
		} else {
			const recent = Array.isArray(samples) ? samples.filter((at) => from <= at && at <= nowMs) : [];
			total = recent.length;
			activeDays = new Set(recent.map((at) => Math.floor((at + offset) / DAY_MS))).size;
			table = countTable(recent, offset);
		}
		const hourly = Array.from({ length: 24 }, (_, hour) => hourlyCount(table, hour));
		const hourlyThreshold = hourShare * Math.max(...hourly);
		const dailyThreshold = dayShare * (total / 7);
		const hours = hourly.map((count) => total > 0 && count >= hourlyThreshold);
		const weekdays = table.map((row) => total > 0 && sum(row) >= dailyThreshold);
		return [id, { total, activeDays, table, hours, weekdays }];
	}));
	const known = (byChannel.here?.activeDays ?? 0) >= minDays;
	return { v: 1, tz, from, to: nowMs, known, channels: byChannel, quiet: quietHours(Object.values(byChannel), known) };
}

/** Where each local clock hour touched by [start, end) begins inside it: the start, then every local hour boundary. */
export function clockHours(routine, start, end) {
	const offset = offsetMs(routine.tz);
	const out = [];
	for (let at = start; at < end; at = (Math.floor((at + offset) / HOUR_MS) + 1) * HOUR_MS - offset) out.push(at);
	return out;
}

export function isActive(routine, channel, atMs) {
	if (!Object.hasOwn(routine.channels, channel)) return false;
	const { weekdays, hours } = routine.channels[channel];
	const local = new Date(atMs + offsetMs(routine.tz));
	return weekdays[local.getUTCDay()] && hours[local.getUTCHours()];
}

export function isQuiet(routine, atMs) {
	const local = new Date(atMs + offsetMs(routine.tz));
	return routine.quiet[local.getUTCHours()];
}

function leads(routine, channel, hour) {
	if (!Object.hasOwn(routine.channels, channel)) return false;
	const share = ({ table, total }) => total === 0 ? 0 : hourlyCount(table, hour) / total;
	const ownShare = share(routine.channels[channel]);
	return Object.values(routine.channels).every((entry) => ownShare >= share(entry));
}

export function isDominant(routine, channel, atMs) {
	return leads(routine, channel, new Date(atMs + offsetMs(routine.tz)).getUTCHours());
}

/** For each of the 24 clock hours, whether no other channel has a larger share of its own activity then. */
export function dominantHours(routine, channel) {
	return Array.from({ length: 24 }, (_, hour) => leads(routine, channel, hour));
}

function hourRanges(hours) {
	const ranges = [];
	const pad = (hour) => String(hour).padStart(2, "0");
	for (let hour = 0; hour < hours.length; hour += 1) {
		if (!hours[hour]) continue;
		const start = hour;
		while (hours[hour + 1]) hour += 1;
		ranges.push(`${start === hour ? pad(start) : `${pad(start)}-${pad(hour)}`}시`);
	}
	return ranges.join(", ");
}

export function routineSummary(routine) {
	if (!routine.known) return ["일과: 아직 모름"];
	const lines = [];
	for (const [id, { total, hours }] of Object.entries(routine.channels)) {
		if (total > 0) lines.push(`활동 시간대(${id === "here" ? "여기" : id}): ${hourRanges(hours)}`);
	}
	if (routine.quiet.some(Boolean)) lines.push(`조용한 시간대: ${hourRanges(routine.quiet)}`);
	return lines;
}

/** A profile text as it is stored: one line, trimmed, with single spaces. */
export const profileText = (text) => text.normalize("NFC").trim().replace(/\s+/g, " ");
/** Texts with one key are one item, whatever their spacing or case. */
export const profileKey = (text) => profileText(text).toLowerCase();

/** Whether a stored routine holds every part its readers use. */
export function usableRoutine(routine) {
	const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
	const flags = (list, length) => Array.isArray(list) && list.length === length && list.every((flag) => typeof flag === "boolean");
	if (!isObject(routine) || typeof routine.known !== "boolean" || !Number.isFinite(routine.to) || !flags(routine.quiet, 24) || !isObject(routine.channels)) return false;
	try {
		offsetMs(routine.tz);
	} catch {
		// tzOffsetMin throws for anything that is no offset.
		return false;
	}
	return Object.values(routine.channels).every((channel) => isObject(channel) && Number.isFinite(channel.total) && Number.isInteger(channel.activeDays)
		&& flags(channel.hours, 24) && flags(channel.weekdays, 7) && Array.isArray(channel.table) && channel.table.length === 7
		&& channel.table.every((row) => Array.isArray(row) && row.length === 24 && row.every(Number.isFinite)));
}

export function validateProfile(profile) {
	const errors = [];
	if (profile?.v !== 1) errors.push({ code: "bad_profile", path: "v" });
	if (!Number.isFinite(profile?.updatedAt)) errors.push({ code: "bad_profile", path: "updatedAt" });
	for (const key of PROFILE_LISTS) {
		const list = profile?.[key];
		if (!Array.isArray(list)) {
			errors.push({ code: "bad_profile", path: key });
			continue;
		}
		for (const [index, item] of list.entries()) {
			const { text, evidence } = item ?? {};
			const path = `${key}[${index}]`;
			if (typeof text !== "string" || text.trim() === "" || /[\r\n\u2028\u2029]/.test(text)) {
				errors.push({ code: "bad_text", path: `${path}.text` });
			}
			if (!Array.isArray(evidence) || evidence.length === 0
				|| [...evidence].some((ref) => typeof ref !== "string" || ref === "")) {
				errors.push({ code: "no_evidence", path: `${path}.evidence` });
			}
		}
	}
	return errors;
}

export function mergeProfile(old, fresh) {
	const merged = { ...old };
	let changed = false;
	for (const key of PROFILE_LISTS) {
		const items = [...old[key]];
		for (const item of fresh[key]) {
			const index = items.findIndex(({ text }) => profileKey(text) === profileKey(item.text));
			if (index === -1) {
				items.push({ ...item, evidence: [...new Set(item.evidence)] });
				changed = true;
			} else {
				const prior = items[index];
				const evidence = new Set(prior.evidence);
				const before = evidence.size;
				for (const ref of item.evidence) evidence.add(ref);
				if (evidence.size > before) {
					items[index] = { ...prior, evidence: [...evidence] };
					changed = true;
				}
			}
		}
		merged[key] = items;
	}
	return changed ? { ...merged, updatedAt: fresh.updatedAt } : old;
}
