import { spawn } from "node:child_process";

/**
 * Screen sources (contract G4 3.2, 3.3): the owner's Screenpipe on another machine (`remote`, through a command on
 * this PC) or on this one (`screen-here`). Only a 7 by 24 count table, a day count and application names with counts
 * leave this module. Every value is rebuilt from named fields; an answer is never spread or copied, and a failure is
 * a reason code, never a thrown error or a message.
 */

export const SOURCE_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,19}$/u;
export const SCREEN_WINDOW = "datetime(timestamp) >= datetime('now','-28 days') AND event_type IN ('click','scroll')";
export const SCREEN_QUERIES = {
	cells: `SELECT strftime('%w', timestamp, 'localtime') AS dow, strftime('%H', timestamp, 'localtime') AS hour, COUNT(*) AS n FROM ui_events WHERE ${SCREEN_WINDOW} GROUP BY dow, hour ORDER BY dow, hour LIMIT 200`,
	days: `SELECT COUNT(DISTINCT date(timestamp,'localtime')) AS days FROM ui_events WHERE ${SCREEN_WINDOW} LIMIT 1`,
	apps: `SELECT app_name AS name, COUNT(*) AS n FROM ui_events WHERE ${SCREEN_WINDOW} GROUP BY app_name ORDER BY n DESC LIMIT 20`,
};

// Fixed text: nothing is ever put into it. The key is read on the machine that owns it and only sent to its own Screenpipe.
export const REMOTE_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"$k = $env:SCREENPIPE_API_KEY",
	"if (-not $k) { 'error:no_key'; exit 0 }",
	"function Q($sql) {",
	"\t$r = Invoke-RestMethod -Uri 'http://127.0.0.1:3030/raw_sql' -Method Post -TimeoutSec 20 -ContentType 'application/json' -Headers @{ Authorization = 'Bearer ' + $k } -Body (@{ query = $sql } | ConvertTo-Json -Compress)",
	"\tif ($r -is [array]) { return $r }",
	"\tforeach ($p in 'rows', 'data', 'result') { if ($null -ne $r.$p) { return @($r.$p) } }",
	"\treturn @($r)",
	"}",
	"try {",
	`\t$w = "${SCREEN_WINDOW}"`,
	`\t$cells = Q "${SCREEN_QUERIES.cells.replace(SCREEN_WINDOW, "$w")}"`,
	`\t$days = Q "${SCREEN_QUERIES.days.replace(SCREEN_WINDOW, "$w")}"`,
	`\t$apps = Q "${SCREEN_QUERIES.apps.replace(SCREEN_WINDOW, "$w")}"`,
	"\t'omo-screen 1'",
	"\t'tz:' + [int][TimeZoneInfo]::Local.GetUtcOffset([DateTime]::Now).TotalMinutes",
	"\t'days:' + [int]@($days)[0].days",
	"\tforeach ($c in $cells) { 'cell:' + [int]$c.dow + ':' + [int]$c.hour + ':' + [int]$c.n }",
	"\tforeach ($a in $apps) { if ($a.name) { 'app:' + [int]$a.n + ':' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$a.name)) } }",
	"\t'end'",
	"} catch {",
	"\t$s = 0",
	"\ttry { $s = [int]$_.Exception.Response.StatusCode } catch { }",
	"\tif ($s -eq 401 -or $s -eq 403) { 'error:refused' } elseif ($s -gt 0) { 'error:bad_answer' } else { 'error:unreachable' }",
	"}",
].join("\n") + "\n";

const ENCODED_SCRIPT = Buffer.from(REMOTE_SCRIPT, "utf16le").toString("base64");
const REMOTE_TAIL = ["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_SCRIPT];
const DEFAULT_URL = "http://127.0.0.1:3030";
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SECRET_FIELDS = ["key", "token", "secret"];
const MAX_SOURCES = 8;
const MAX_STDOUT = 256 * 1024;
const MAX_LINE = 200;
const FETCH_TIMEOUT_MS = 15000;
const REASONS = new Set(["no_key", "refused", "unreachable", "bad_answer"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const zeroTable = () => Array.from({ length: 7 }, () => new Array(24).fill(0));

/** `{ sources, errors: [{ code, path }] }`; never throws. A path names the entry and field, never a value. */
export function readSources({ text }) {
	if (text === null || text === undefined) return { sources: [], errors: [] };
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		data = null;
	}
	if (!isObject(data) || data.v !== 1 || !Array.isArray(data.sources) || data.sources.length > MAX_SOURCES) {
		return { sources: [], errors: [{ code: "bad_sources", path: "$" }] };
	}
	const sources = [];
	const errors = [];
	const seen = new Set();
	data.sources.forEach((entry, index) => {
		const at = `sources[${index}]`;
		const refuse = (code, field) => errors.push({ code, path: field ? `${at}.${field}` : at });
		if (!isObject(entry)) return refuse("bad_source");
		const secret = SECRET_FIELDS.find((field) => Object.hasOwn(entry, field));
		if (secret) return refuse("bad_source", secret);
		const { kind, id } = entry;
		if (kind !== "remote" && kind !== "screen-here") return refuse("bad_source", "kind");
		if (typeof id !== "string" || !SOURCE_ID_RE.test(id)) return refuse("bad_id", "id");
		const folded = id.trim().toLowerCase();
		if (folded === "here") return refuse("reserved_id", "id");
		let source;
		if (kind === "remote") {
			const { argv, timeoutMs = 60000 } = entry;
			if (!Array.isArray(argv) || argv.length < 2 || argv.length > 16 ||
				!argv.every((part) => typeof part === "string" && part.trim() !== "" && /^[\x20-\x7e]+$/.test(part))) return refuse("bad_source", "argv");
			if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) return refuse("bad_source", "timeoutMs");
			// The id is the owner's name for the source and travels into records, charters and facts: no part of the command may be it.
			if (argv.some((part) => part.toLowerCase().split(/[@.:/\\=,\s]/).includes(folded))) return refuse("id_is_machine", "id");
			source = { kind, id, argv: [...argv], timeoutMs };
		} else {
			const url = loopbackOrigin(entry.url ?? DEFAULT_URL);
			if (!url) return refuse("bad_url", "url");
			source = { kind, id, url };
		}
		if (seen.has(folded)) return refuse("duplicate_id", "id");
		seen.add(folded);
		sources.push(source);
	});
	return { sources, errors };
}

function loopbackOrigin(text) {
	if (typeof text !== "string") return null;
	let url;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname) || url.username || url.password) return null;
	return url.origin;
}

/** The default `runImpl`: no window, stdout only, killed at its deadline or once stdout passes the cap. */
export function runCommand(command, args, { timeoutMs, spawnImpl = spawn, setTimer = setTimeout, clearTimer = clearTimeout }) {
	return new Promise((resolve) => {
		const chunks = [];
		let size = 0;
		let timedOut = false;
		let settled = false;
		let timer;
		const finish = (code, failed = false) => {
			if (settled) return;
			settled = true;
			clearTimer(timer);
			resolve({ code: failed ? null : code, stdout: failed ? "" : Buffer.concat(chunks).toString("utf8"), timedOut });
		};
		let child;
		try {
			child = spawnImpl(command, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		} catch {
			finish(null, true);
			return;
		}
		child.stdout.on("data", (chunk) => {
			if (size > MAX_STDOUT) return;
			const room = MAX_STDOUT + 1 - size;
			chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
			size += Math.min(chunk.length, room);
			if (size > MAX_STDOUT) child.kill();
		});
		child.on("error", () => finish(null, true));
		child.on("close", (code) => finish(code));
		timer = setTimer(() => {
			timedOut = true;
			child.kill();
			finish(null);
		}, timeoutMs);
	});
}

function unavailable(source, reason) {
	return { id: source.id, kind: source.kind, state: "unavailable", reason, table: zeroTable(), days: 0, apps: [] };
}

/** Moves each count by whole hours from the source zone into the policy zone, wrapping at the week's ends. */
function shifted(cells, shift) {
	const table = zeroTable();
	for (const { dow, hour, n } of cells) {
		const at = (((dow * 24 + hour + shift) % 168) + 168) % 168;
		table[Math.floor(at / 24)][at % 24] += n;
	}
	return table;
}

// A program name and nothing else: letters, digits, spaces and a few marks, with at most a trailing .exe or .app.
const APP_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _+#&'()-]*$/u;

/** A title, an address, a path or a file name is dropped whole: cutting one down would keep a part of it. */
function appName(raw) {
	if (typeof raw !== "string") return null;
	const name = raw.trim();
	const stem = name.replace(/\.(?:exe|app)$/i, "");
	return name.length <= 60 && APP_NAME_RE.test(stem) && !stem.includes(" - ") ? name : null;
}

function appList(entries) {
	const counts = new Map();
	for (const { name: raw, n } of entries) {
		const name = appName(raw);
		if (name !== null && Number.isSafeInteger(n) && n >= 0) counts.set(name, (counts.get(name) ?? 0) + n);
	}
	return [...counts].map(([name, count]) => ({ name, count }))
		.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, 20);
}

function result(source, { cells, days, apps }, sourceOffsetMin, tzOffsetMin) {
	const table = shifted(cells, Math.round((tzOffsetMin - sourceOffsetMin) / 60));
	if (!table.some((row) => row.some((count) => count > 0))) return unavailable(source, "no_events");
	return { id: source.id, kind: source.kind, state: "ok", reason: null, table, days, apps: appList(apps) };
}

const count = (value) => {
	const n = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value;
	return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/** Reads the remote script's lines; every line of another shape is dropped unread. */
function parseRemote(stdout) {
	if (typeof stdout !== "string" || Buffer.byteLength(stdout) > MAX_STDOUT) return { reason: "bad_answer" };
	let header = false;
	let end = false;
	let error = null;
	let tz = null;
	let days = 0;
	const cells = [];
	const apps = [];
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trim();
		if (line.length > MAX_LINE) continue;
		let m;
		if (line === "omo-screen 1") header = true;
		else if (line === "end") end = true;
		else if ((m = /^error:([a-z_]+)$/.exec(line))) error ??= m[1];
		else if ((m = /^tz:(-?\d{1,3})$/.exec(line)) && Math.abs(Number(m[1])) <= 840) tz = Number(m[1]);
		else if ((m = /^days:(\d{1,3})$/.exec(line)) && Number(m[1]) <= 400) days = Number(m[1]);
		else if ((m = /^cell:([0-6]):(\d{1,2}):(\d{1,15})$/.exec(line)) && Number(m[2]) <= 23) {
			cells.push({ dow: Number(m[1]), hour: Number(m[2]), n: Number(m[3]) });
		} else if ((m = /^app:(\d{1,15}):([A-Za-z0-9+/]+={0,2})$/.exec(line))) {
			apps.push({ name: Buffer.from(m[2], "base64").toString("utf8"), n: Number(m[1]) });
		}
	}
	if (error !== null) return { reason: REASONS.has(error) ? error : "bad_answer" };
	if (!header || !end) return { reason: "bad_answer" };
	return { read: { cells, days, apps }, tz };
}

async function observeRemote(source, { tzOffsetMin, runImpl }) {
	let run;
	try {
		run = await runImpl(source.argv[0], [...source.argv.slice(1), ...REMOTE_TAIL], { timeoutMs: source.timeoutMs });
	} catch {
		return unavailable(source, "unreachable");
	}
	if (run?.timedOut === true) return unavailable(source, "timeout");
	if (run?.code !== 0) return unavailable(source, "unreachable");
	const { reason, read, tz } = parseRemote(run.stdout);
	if (reason) return unavailable(source, reason);
	return result(source, read, tz ?? tzOffsetMin, tzOffsetMin);
}

class Unavailable extends Error {
	constructor(reason) {
		super(reason);
		this.reason = reason;
	}
}

async function rowsOf(source, key, query, fetchImpl) {
	let res;
	try {
		res = await fetchImpl(`${source.url}/raw_sql`, {
			method: "POST",
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			body: JSON.stringify({ query }),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Unavailable(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "unreachable");
	}
	if (res.status === 401 || res.status === 403) throw new Unavailable("refused");
	if (res.status !== 200) throw new Unavailable("bad_answer");
	let body;
	try {
		body = JSON.parse(await cappedText(res));
	} catch (error) {
		throw new Unavailable(error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "bad_answer");
	}
	const rows = Array.isArray(body) ? body : isObject(body) ? ["rows", "data", "result"].map((field) => body[field]).find(Array.isArray) : undefined;
	if (!rows) throw new Unavailable("bad_answer");
	return rows.filter(isObject);
}

/** The answer's text, read no further than the size a remote answer may have. */
async function cappedText(res) {
	const reader = res.body.getReader();
	const chunks = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return Buffer.concat(chunks).toString("utf8");
		size += value.byteLength;
		if (size > MAX_STDOUT) {
			await reader.cancel();
			throw new Unavailable("bad_answer");
		}
		chunks.push(value);
	}
}

async function observeHere(source, { nowMs, tzOffsetMin, env, fetchImpl }) {
	const key = env?.SCREENPIPE_API_KEY;
	if (typeof key !== "string" || key === "") return unavailable(source, "no_key");
	try {
		const cells = [];
		for (const row of await rowsOf(source, key, SCREEN_QUERIES.cells, fetchImpl)) {
			const dow = count(row.dow);
			const hour = count(row.hour);
			const n = count(row.n);
			if (dow !== null && dow <= 6 && hour !== null && hour <= 23 && n !== null) cells.push({ dow, hour, n });
		}
		const first = (await rowsOf(source, key, SCREEN_QUERIES.days, fetchImpl))[0];
		const days = Math.min(count(first?.days) ?? 0, 400);
		const apps = (await rowsOf(source, key, SCREEN_QUERIES.apps, fetchImpl)).map((row) => ({ name: row.name, n: count(row.n) }));
		return result(source, { cells, days, apps }, -new Date(nowMs).getTimezoneOffset(), tzOffsetMin);
	} catch (error) {
		return unavailable(source, error instanceof Unavailable ? error.reason : "bad_answer");
	}
}

/** One read of one source: `{ id, kind, state, reason, table, days, apps }`. Never throws. */
export async function observeScreen(source, { nowMs, tzOffsetMin, env, fetchImpl, runImpl }) {
	try {
		return source.kind === "remote" ?
			await observeRemote(source, { tzOffsetMin, runImpl }) :
			await observeHere(source, { nowMs, tzOffsetMin, env, fetchImpl });
	} catch {
		return unavailable(source, "bad_answer");
	}
}
