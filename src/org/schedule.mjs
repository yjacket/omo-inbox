import { OrgError } from "./store.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCES = new Set(["owner", "head", "import"]);

function fail(code, message) {
	throw new OrgError(code, message);
}

function toMs(value, what = "time") {
	const ms = typeof value === "number" ? value : Date.parse(value);
	if (!Number.isFinite(ms)) fail("bad_time", `${what} is not an ISO instant`);
	return ms;
}

function zone(tzOffsetMin) {
	const offset = Number(tzOffsetMin);
	if (!Number.isFinite(offset)) fail("bad_zone", "tzOffsetMin must be a number of minutes");
	return offset;
}

function itemsOf(calendar) {
	return Array.isArray(calendar?.items) ? calendar.items : [];
}

function withItems(calendar, items) {
	return { ...(calendar ?? {}), v: calendar?.v ?? 1, items };
}

function checkItem(item) {
	if (!item || typeof item.id !== "string" || !item.id) fail("missing_id", "a calendar item needs an id");
	if (typeof item.org !== "string" || !item.org) fail("missing_org", `calendar item ${item.id} needs an org`);
	const start = toMs(item.start, `start of ${item.id}`);
	const end = toMs(item.end, `end of ${item.id}`);
	if (start >= end) fail("bad_slot", `calendar item ${item.id} ends before it starts`);
	if (item.source != null && !SOURCES.has(item.source)) fail("bad_source", `calendar item ${item.id} has source ${item.source}`);
	return { start, end };
}

function minuteOfDay(value) {
	const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ""));
	if (!match) fail("bad_quiet", `quiet hour ${value} is not HH:MM`);
	return Number(match[1]) * 60 + Number(match[2]);
}

function isQuiet(minute, quiet) {
	if (quiet.from === quiet.to) return false;
	if (quiet.from < quiet.to) return minute >= quiet.from && minute < quiet.to;
	return minute >= quiet.from || minute < quiet.to;
}

function leaveQuiet(at, quiet, offset) {
	const local = at + offset * 60000;
	const dayStart = Math.floor(local / DAY_MS) * DAY_MS;
	if (!isQuiet((local - dayStart) / 60000, quiet)) return at;
	let end = dayStart + quiet.to * 60000;
	if (end <= local) end += DAY_MS;
	return end - offset * 60000;
}

/** The calendar is `{v:1, items:[{id, org, start, end, title, source}]}`; instants are ISO strings. */
export function putItem(calendar, item) {
	checkItem(item);
	const items = itemsOf(calendar);
	const index = items.findIndex((entry) => entry.id === item.id);
	const next = index === -1 ? [...items, item] : items.map((entry, at) => (at === index ? item : entry));
	return withItems(calendar, next);
}

export function removeItem(calendar, id) {
	return withItems(calendar, itemsOf(calendar).filter((entry) => entry.id !== id));
}

/** Every pair of items whose half-open `[start, end)` ranges overlap, sorted by start then id. */
export function conflicts(calendar) {
	const items = [...itemsOf(calendar)].sort((a, b) => {
		const byStart = toMs(a.start) - toMs(b.start);
		if (byStart !== 0) return byStart;
		return String(a.id).localeCompare(String(b.id));
	});
	const ranges = items.map((entry) => checkItem(entry));
	const pairs = [];
	for (let left = 0; left < items.length; left += 1) {
		for (let right = left + 1; right < items.length; right += 1) {
			if (ranges[left].start < ranges[right].end && ranges[right].start < ranges[left].end) {
				pairs.push({ a: items[left], b: items[right] });
			}
		}
	}
	return pairs;
}

/** Replaces the imported slots of one organization and keeps every other item. */
export function importSlots(calendar, org, slots) {
	const kept = itemsOf(calendar).filter((entry) => !(entry.org === org && entry.source === "import"));
	const added = (slots ?? []).map((slot) => {
		const item = { ...slot, org, source: "import" };
		checkItem(item);
		return item;
	});
	return withItems(calendar, [...kept, ...added]);
}

/**
 * The earliest instant at or after now that is minGapMin after the last nudge and outside
 * the quiet hours and every busy slot. Returned as epoch milliseconds.
 */
export function nextNudgeAt({ nowMs, lastNudgeAt, minGapMin, quiet, tzOffsetMin, busy }) {
	const offset = zone(tzOffsetMin);
	const gapMs = Math.max(0, Number(minGapMin ?? 0) || 0) * 60000;
	let at = toMs(nowMs, "nowMs");
	if (lastNudgeAt != null) at = Math.max(at, toMs(lastNudgeAt, "lastNudgeAt") + gapMs);
	const hours = quiet ? { from: minuteOfDay(quiet.from), to: minuteOfDay(quiet.to) } : null;
	const slots = (busy ?? []).map((slot) => ({
		start: toMs(slot.start, "busy start"),
		end: toMs(slot.end, "busy end"),
	}));
	for (;;) {
		const before = at;
		if (hours) at = leaveQuiet(at, hours, offset);
		for (const slot of slots) {
			if (at >= slot.start && at < slot.end) at = slot.end;
		}
		if (at === before) return at;
	}
}

/** How many of the shown times fall on the local day of nowMs. */
export function pushesToday(shownTimes, nowMs, tzOffsetMin) {
	const offset = zone(tzOffsetMin);
	const day = Math.floor((toMs(nowMs, "nowMs") + offset * 60000) / DAY_MS);
	let count = 0;
	for (const shown of shownTimes ?? []) {
		const at = toMs(shown, "shown time");
		if (Math.floor((at + offset * 60000) / DAY_MS) === day) count += 1;
	}
	return count;
}
