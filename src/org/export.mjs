import crypto from "node:crypto";

const TOP_KEYS = ["v", "at", "org", "busy", "counts"];
const SLOT_KEYS = ["start", "end", "title"];
const COUNT_KEYS = ["open", "overdue", "waitingOwner"];
const MAX_SLOTS = 500;
const MAX_STRING = 40;
const CLOSED_STATES = new Set(["done", "cancelled"]);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isIso(value) {
	return typeof value === "string" && ISO_RE.test(value) && Number.isFinite(Date.parse(value));
}

function isPlain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkLong(errors, value, path) {
	if (typeof value === "string" && value.length > MAX_STRING) errors.push({ code: "too_long", path });
}

/**
 * The schedule and counts another PC may see for one organization. A title is
 * added only when the exporting home allows titles and is not confidential.
 */
export function buildExport({ calendar, items, proposals, org, policy, nowMs }) {
	const withTitles = policy?.export?.titles === true && policy?.confidential !== true;
	const busy = calendar.items
		.filter((entry) => entry.org === org)
		.map((entry) => {
			const slot = { start: entry.start, end: entry.end };
			if (withTitles && typeof entry.title === "string") slot.title = entry.title;
			return slot;
		});
	const own = items.filter((item) => item.org === org);
	const open = own.filter((item) => !CLOSED_STATES.has(item.state));
	const overdue = open.filter((item) => item.due != null && Date.parse(item.due) < nowMs);
	const waitingOwner = proposals.filter(
		(proposal) => proposal.org === org && proposal.state === "open" && proposal.asked === "owner",
	);
	return {
		v: 1,
		at: new Date(nowMs).toISOString(),
		org,
		busy,
		counts: { open: open.length, overdue: overdue.length, waitingOwner: waitingOwner.length },
	};
}

/** Error codes `{code, path}` for a fetched export; an empty list means it may be applied. */
export function validateImport(value, { allowTitles = false } = {}) {
	const errors = [];
	if (!isPlain(value)) return [{ code: "bad_shape", path: "$" }];
	for (const key of Object.keys(value)) {
		if (!TOP_KEYS.includes(key)) errors.push({ code: "unknown_key", path: key });
	}
	if (value.v !== 1) errors.push({ code: "bad_shape", path: "v" });
	checkLong(errors, value.org, "org");
	checkLong(errors, value.at, "at");
	if (!Array.isArray(value.busy)) {
		errors.push({ code: "bad_shape", path: "busy" });
	} else {
		if (value.busy.length > MAX_SLOTS) errors.push({ code: "too_many_slots", path: "busy" });
		value.busy.forEach((slot, index) => {
			const path = `busy.${index}`;
			if (!isPlain(slot)) {
				errors.push({ code: "bad_shape", path });
				return;
			}
			for (const key of Object.keys(slot)) {
				if (!SLOT_KEYS.includes(key)) errors.push({ code: "unknown_key", path: `${path}.${key}` });
			}
			for (const field of ["start", "end"]) {
				if (!isIso(slot[field])) errors.push({ code: "bad_time", path: `${path}.${field}` });
			}
			if (Object.hasOwn(slot, "title")) {
				if (!allowTitles) errors.push({ code: "title_not_allowed", path: `${path}.title` });
				else checkLong(errors, slot.title, `${path}.title`);
			}
		});
	}
	if (!isPlain(value.counts)) {
		errors.push({ code: "bad_shape", path: "counts" });
	} else {
		for (const key of Object.keys(value.counts)) {
			if (!COUNT_KEYS.includes(key)) errors.push({ code: "unknown_key", path: `counts.${key}` });
		}
		for (const key of COUNT_KEYS) {
			const count = value.counts[key];
			if (!Number.isInteger(count) || count < 0) errors.push({ code: "bad_shape", path: `counts.${key}` });
		}
	}
	return errors;
}

/** Calendar items of `org` for an accepted export; the same slot keeps its id on re-import. */
export function toSlots(value, org) {
	return value.busy.map((slot) => {
		const start = new Date(Date.parse(slot.start)).toISOString();
		const end = new Date(Date.parse(slot.end)).toISOString();
		const digest = crypto.createHash("sha256").update(`${org}\0${start}\0${end}`).digest("hex").slice(0, 12);
		const item = { id: `imp-${org}-${digest}`, org, start, end, source: "import" };
		if (typeof slot.title === "string") item.title = slot.title;
		return item;
	});
}
