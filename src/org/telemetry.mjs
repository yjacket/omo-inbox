import fs from "node:fs";
import path from "node:path";
import { orgPaths } from "./paths.mjs";
import { OrgError, appendJsonl as storeAppend, readJsonl as storeRead } from "./store.mjs";

const EVENT_RE = /^[a-z_]+\.[a-z_]+$/;
const FIELDS = ["org", "actor", "workId", "topicId", "proposalId", "convId", "from", "to", "reason"];

function fail(code, message) {
	throw new OrgError(code, message);
}

function monthOf(ms) {
	const at = new Date(ms);
	return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`;
}

function cleanMeasures(measures) {
	const out = {};
	for (const [key, value] of Object.entries(measures ?? {})) {
		if (typeof value === "number" || typeof value === "boolean") out[key] = value;
		else fail("bad_measures", `measure ${key} must be a number or a boolean`);
	}
	return out;
}

function later(left, right) {
	const byAt = (left.at ?? 0) - (right.at ?? 0);
	if (byAt !== 0) return byAt > 0;
	return (left.seq ?? 0) - (right.seq ?? 0);
}

function ratio(part, whole) {
	return whole > 0 ? part / whole : null;
}

function median(values) {
	if (!values.length) return null;
	const sorted = values.slice().sort((left, right) => left - right);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid];
	return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function createTelemetry({ home, now = Date.now, store } = {}) {
	if (!home) fail("no_home", "telemetry needs an org home");
	const paths = orgPaths(home);
	const append = store?.appendJsonl ?? storeAppend;
	const readLines = store?.readJsonl ?? storeRead;

	function record(event) {
		if (!event || typeof event !== "object") fail("bad_event", "a telemetry event object is required");
		if (typeof event.event !== "string" || !EVENT_RE.test(event.event)) {
			fail("bad_event", `bad event name ${String(event.event)}`);
		}
		const at = event.at ?? now();
		const line = { at, event: event.event };
		for (const field of FIELDS) {
			if (event[field] !== undefined) line[field] = event[field];
		}
		line.measures = cleanMeasures(event.measures);
		return append(paths.telemetryFile(monthOf(at)), line);
	}

	function read(fromMs, toMs) {
		const from = Number.isFinite(fromMs) ? fromMs : -Infinity;
		const to = Number.isFinite(toMs) ? toMs : Infinity;
		let names = [];
		try {
			names = fs.readdirSync(paths.telemetry);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		const events = [];
		for (const name of names.filter((entry) => entry.endsWith(".jsonl")).sort()) {
			for (const line of readLines(path.join(paths.telemetry, name)).records) {
				if (Number.isFinite(line.at) && line.at >= from && line.at <= to) events.push(line);
			}
		}
		events.sort((left, right) => later(left, right) ? 1 : later(right, left) ? -1 : 0);
		return events;
	}

	return { record, read, metrics };
}

/** Which way each entry of `metrics()` improves. */
export const METRIC_BETTER = {
	resume_utterances_median: "down",
	correction_ratio: "down",
	change_request_ratio: "down",
	parked_recall_rate: "up",
	proposal_acceptance_rate: "up",
	blocked_on_owner_ms: "down",
	budget_burn: "down",
};

export function metrics(events) {
	const list = Array.isArray(events) ? events : [];
	let confirmed = 0;
	let revised = 0;
	let answered = 0;
	let rework = 0;
	let accept = 0;
	let parks = 0;
	let resumes = 0;
	let waited = 0;
	const utterances = [];
	const levels = new Map();
	for (const event of list) {
		if (!event || typeof event !== "object") continue;
		const measures = event.measures ?? {};
		if (event.event === "live.resumed") {
			if (typeof measures.utterances === "number") utterances.push(measures.utterances);
		} else if (event.event === "intake.confirmed") {
			confirmed += 1;
		} else if (event.event === "intake.revised") {
			revised += 1;
		} else if (event.event === "proposal.answered") {
			answered += 1;
			if (event.reason === "rework") rework += 1;
			if (event.reason === "accept") accept += 1;
			if (typeof measures.waitedMs === "number") waited += measures.waitedMs;
		} else if (event.event === "topic.park") {
			parks += 1;
		} else if (event.event === "topic.resume") {
			resumes += 1;
		} else if (event.event === "budget.level" && event.org) {
			const prior = levels.get(event.org);
			if (!prior || later(event, prior.event)) levels.set(event.org, { ratio: measures.ratio ?? null, event });
		}
	}
	const budget_burn = {};
	for (const [org, entry] of levels) budget_burn[org] = entry.ratio;
	return {
		resume_utterances_median: median(utterances),
		correction_ratio: ratio(revised, confirmed + revised),
		change_request_ratio: ratio(rework, answered),
		parked_recall_rate: ratio(resumes, parks),
		proposal_acceptance_rate: ratio(accept, answered),
		blocked_on_owner_ms: waited,
		budget_burn,
	};
}
