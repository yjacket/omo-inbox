import fs from "node:fs";
import path from "node:path";
import { agentDir as defaultAgentDir } from "../paths.mjs";
import { orgHome, orgPaths } from "./paths.mjs";
import { buildRoutine } from "./owner.mjs";
import { loadPolicy, tzOffsetMin } from "./policy.mjs";
import { observeScreen, readSources, runCommand } from "./sources.mjs";
import { OrgError, readJson, writeJsonIfChanged } from "./store.mjs";

const DAY = 86_400_000;
const WINDOW_DAYS = 30;
const RETENTION_DAYS = 35;
const CHUNK_BYTES = 1024 * 1024;
// Most lines are tool output: only a session header or a line that names its input source is decoded.
const SESSION_START = Buffer.from("{\"type\":\"session\"");
const INPUT_SOURCE = Buffer.from("\"inputSource\"");
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const INJECTED = [
	"<system-reminder", "<omo-", "[omo-inbox]", "[REPORT]", "[LEAD]", "Tool result", "[tool output]",
	"Reply language:", "<recalled-memory", "<environment_context", "[Answer to question", "org-order ", "org-docket ",
];

function *sessionFiles(dir, relative = "") {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error.code === "ENOENT") return;
		throw error;
	}
	for (const entry of entries) {
		const file = path.join(dir, entry.name);
		const key = relative ? `${relative}/${entry.name}` : entry.name;
		if (entry.isDirectory()) yield *sessionFiles(file, key);
		else if (relative && entry.isFile() && entry.name.endsWith(".jsonl")) {
			yield { file, key, top: !relative.includes("/") };
		}
	}
}

function inside(home, cwd) {
	if (!cwd) return false;
	const relative = path.relative(home, cwd);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function consume(entry, line, firstLine, home, retainFrom) {
	if (firstLine ? !line.subarray(0, SESSION_START.length).equals(SESSION_START) : !line.includes(INPUT_SOURCE)) return false;
	let record;
	try {
		record = JSON.parse(line.toString("utf8"));
	} catch {
		return false;
	}
	if (firstLine) {
		if (record.type === "session" && typeof record.cwd === "string") entry.cwd = record.cwd;
		return inside(home, entry.cwd);
	}
	const { type, inputSource, timestamp, message } = record;
	if (!entry.cwd || type !== "message" || message?.role !== "user" ||
		(inputSource !== "interactive" && inputSource !== "extension") ||
		typeof timestamp !== "string" || !ISO_INSTANT.test(timestamp)) return false;
	const at = Date.parse(timestamp);
	if (!Number.isFinite(at)) return false;
	const { content } = message;
	const text = typeof content === "string" ? content :
		Array.isArray(content) ? content.find((part) => typeof part?.text === "string")?.text : null;
	const trimmed = text?.trimStart();
	if (!trimmed || INJECTED.some((prefix) => trimmed.startsWith(prefix))) return false;
	if (!entry.first) entry.first = { at, request: trimmed.trimEnd().replace(/\s+/g, " ").slice(0, 200) };
	if (at >= retainFrom) entry.hits.push(at);
	return false;
}

function scanFile(file, entry, home, retainFrom) {
	const fd = fs.openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, entry.size - entry.offset));
		const fragments = [];
		let position = entry.offset;
		while (position < entry.size) {
			const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, entry.size - position), position);
			if (n === 0) break;
			const chunk = buffer.subarray(0, n);
			let start = 0;
			for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
				const part = chunk.subarray(start, end);
				start = end + 1;
				const line = fragments.length ? Buffer.concat([...fragments, part]) : part;
				fragments.length = 0;
				const firstLine = entry.offset === 0;
				entry.offset = position + end + 1;
				if (consume(entry, line, firstLine, home, retainFrom)) return;
			}
			if (start < n) fragments.push(Buffer.from(chunk.subarray(start)));
			position += n;
		}
	} finally {
		fs.closeSync(fd);
	}
}

function summarize(files, home, from, to, offsetMin) {
	const projects = new Map();
	const requests = [];
	for (const { cwd, top, first, hits } of Object.values(files)) {
		if (!cwd || inside(home, cwd)) continue;
		const name = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd;
		if (top && first && first.at >= from && first.at <= to) {
			requests.push({ at: first.at, project: name, request: first.request });
		}
		let project = projects.get(cwd);
		let counted = false;
		for (const at of hits) {
			if (at < from || at > to) continue;
			if (!project) {
				project = { key: cwd, name, sessions: 0, ownerMessages: 0, firstAt: at, lastAt: at, hours: new Array(168).fill(0) };
				projects.set(cwd, project);
			}
			counted = true;
			project.ownerMessages++;
			project.firstAt = Math.min(project.firstAt, at);
			project.lastAt = Math.max(project.lastAt, at);
			const local = new Date(at + offsetMin * 60_000);
			project.hours[((local.getUTCDay() + 6) % 7) * 24 + local.getUTCHours()]++;
		}
		if (counted) project.sessions++;
	}
	const table = Array.from({ length: 7 }, () => new Array(24).fill(0));
	// The 30 busiest projects are listed; the totals and the routine count every project.
	const recent = {
		sessions: 0, ownerMessages: 0, projects: [], otherProjects: 0,
		requests: requests.sort((a, b) => b.at - a.at).slice(0, 20),
		lastAt: projects.size ? Math.max(...[...projects.values()].map(({ lastAt }) => lastAt)) : null,
	};
	for (const { hours, ...project } of [...projects.values()].sort((a, b) => b.ownerMessages - a.ownerMessages)) {
		if (recent.projects.length < 30) recent.projects.push(project);
		else recent.otherProjects += 1;
		recent.sessions += project.sessions;
		recent.ownerMessages += project.ownerMessages;
		hours.forEach((count, i) => { table[Math.floor(i / 24)][i % 24] += count; });
	}
	return { recent, routine: { ownerMessages: recent.ownerMessages, table } };
}

function readText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		// A sources file that exists but cannot be read is a broken file (`bad_sources`), never a failed run.
		return error.code === "ENOENT" ? null : "";
	}
}

const isTable = (table) => Array.isArray(table) && table.length === 7 &&
	table.every((row) => Array.isArray(row) && row.length === 24 && row.every((n) => Number.isFinite(n) && n >= 0));

/** The stored last good read of a source, rebuilt field by field; anything else is no read. */
function storedRead(entry) {
	if (entry === null || typeof entry !== "object" || !isTable(entry.table) || !Number.isInteger(entry.days) ||
		!Array.isArray(entry.apps) || !Number.isFinite(entry.at)) return null;
	const apps = entry.apps.filter((app) => typeof app?.name === "string" && Number.isFinite(app.count)).map(({ name, count }) => ({ name, count }));
	return { table: entry.table.map((row) => [...row]), days: entry.days, apps, at: entry.at };
}

/** What the last run kept, per session file and per screen source. A state file or an entry that cannot be used is dropped: it is read again. */
function priorState(file) {
	let prior;
	try {
		prior = readJson(file, null);
	} catch (error) {
		if (!(error instanceof OrgError)) throw error;
		prior = null;
	}
	const part = (key) => prior?.v === 1 && prior[key] !== null && typeof prior[key] === "object" ? prior[key] : {};
	const usable = ([, entry]) => entry !== null && typeof entry === "object" && [entry.size, entry.mtimeMs, entry.offset].every(Number.isFinite)
		&& typeof entry.cwd === "string" && Array.isArray(entry.hits);
	return { files: Object.fromEntries(Object.entries(part("files")).filter(usable)), screens: part("screens") };
}

export async function runObserve({
	agentDir = defaultAgentDir(), home = orgHome(), nowMs = Date.now(),
	env = process.env, fetchImpl = globalThis.fetch, runImpl = runCommand, log = () => {},
} = {}) {
	const paths = orgPaths(home);
	const { tz } = loadPolicy(() => readJson(paths.policy, null));
	const offsetMin = tzOffsetMin(tz);
	const from = nowMs - WINDOW_DAYS * DAY;
	const retainFrom = nowMs - RETENTION_DAYS * DAY;
	const prior = priorState(paths.observeState);
	const files = {};
	const source = { id: "here", kind: "sessions", files: 0, read: 0 };
	const sessions = [...sessionFiles(path.join(agentDir, "sessions"))].sort((a, b) => a.key.localeCompare(b.key));
	for (const { file, key, top } of sessions) {
		try {
			const { size, mtimeMs } = fs.statSync(file);
			const old = Object.hasOwn(prior.files, key) ? prior.files[key] : null;
			const unchanged = old && size === old.size && mtimeMs === old.mtimeMs;
			const entry = unchanged || (old && size > old.size) ?
				{ ...old, size, mtimeMs, top, hits: old.hits.filter((at) => at >= retainFrom) } :
				{ size, mtimeMs, offset: 0, cwd: "", top, first: null, hits: [] };
			if (!unchanged && (old || mtimeMs >= from) && entry.offset < size && !inside(home, entry.cwd)) {
				scanFile(file, entry, home, retainFrom);
				source.read++;
			}
			files[key] = entry;
			source.files++;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}

	// Each source in turn, each bounded by its own deadline. A source that fails is a reason code; it keeps its last good read.
	const { sources: configured, errors } = readSources({ text: readText(paths.sources) });
	for (const { code, path: at } of errors) log(`owner sources: ${code} ${at}`);
	const screens = {};
	const sources = [{ ...source, state: "ok", reason: null }];
	for (const entry of configured) {
		const read = await observeScreen(entry, { nowMs, tzOffsetMin: offsetMin, env, fetchImpl, runImpl });
		if (read.state === "ok") {
			screens[entry.id] = { table: read.table, days: read.days, apps: read.apps, at: nowMs };
		} else {
			const kept = Object.hasOwn(prior.screens, entry.id) ? storedRead(prior.screens[entry.id]) : null;
			if (kept) screens[entry.id] = kept;
			log(`owner source ${entry.id}: ${read.reason}`);
		}
		sources.push({ id: entry.id, kind: entry.kind, state: read.state, reason: read.reason, at: nowMs });
	}

	const here = Object.values(files).filter(({ cwd }) => cwd && !inside(home, cwd)).flatMap(({ hits }) => hits);
	const channels = { here };
	for (const [id, { table, days }] of Object.entries(screens)) channels[id] = { table, activeDays: days };
	const routine = buildRoutine({ channels, nowMs, tz });
	const summary = { v: 1, at: nowMs, tz, windowDays: WINDOW_DAYS, from, to: nowMs, sources,
		...summarize(files, home, from, nowMs, offsetMin),
		screens: Object.entries(screens).map(([id, { table, days, apps }]) => ({
			id, apps, hours: Array.from({ length: 24 }, (_, hour) => table.reduce((sum, row) => sum + row[hour], 0)), days,
		})) };
	writeJsonIfChanged(paths.observeState, { v: 1, files, screens });
	writeJsonIfChanged(paths.routine, routine);
	writeJsonIfChanged(paths.observe, summary);
	return summary;
}
