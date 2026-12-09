import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

export class OrgError extends Error {
	constructor(code, message, extra) {
		super(message);
		this.name = "OrgError";
		this.code = code;
		if (extra) Object.assign(this, extra);
	}
}

export function readJson(file, fallback) {
	let raw;
	try {
		raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
	} catch (error) {
		if (error.code === "ENOENT") return fallback;
		throw error;
	}
	try {
		return JSON.parse(raw);
	} catch {
		throw new OrgError("bad_json", `${file} is not valid JSON`);
	}
}

export function writeJsonIfChanged(file, value) {
	return writeTextIfChanged(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readText(file, fallback) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return fallback;
		throw error;
	}
}

export function writeTextIfChanged(file, text) {
	if (readText(file, null) === text) return false;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp`;
	try {
		fs.writeFileSync(tmp, text);
		fs.renameSync(tmp, file);
	} catch (error) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			// The published path is unchanged even when the failed temp cannot be cleaned.
		}
		throw error;
	}
	return true;
}

export function appendJsonl(file, record, { seq } = {}) {
	const raw = readText(file, "");
	let next = 1;
	const tail = raw !== "" && !raw.endsWith("\n");
	const parsed = seq === undefined || tail ? parseJsonl(file, raw) : null;
	if (seq === undefined) {
		const { records } = parsed;
		const last = records.length ? Number(records[records.length - 1].seq) : 0;
		next = Number.isFinite(last) ? last + 1 : 1;
	}
	const line = { ...record, seq: seq ?? next };
	const text = `${JSON.stringify(line)}\n`;
	if (tail) {
		// Do not turn an unterminated fragment into a corrupt interior line.
		writeTextIfChanged(file, jsonlPrefix(raw, parsed.torn) + text);
	} else {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, text);
	}
	return line;
}

export function readJsonl(file) {
	return parseJsonl(file, readText(file, ""));
}

export function jsonlPrefix(raw, torn) {
	if (torn) return raw.slice(0, raw.lastIndexOf("\n") + 1);
	return raw && !raw.endsWith("\n") ? raw + "\n" : raw;
}

function parseJsonl(file, raw) {
	if (!raw) return { records: [], torn: false };
	const lines = raw.split("\n");
	const trailing = lines.pop();
	const records = lines.map((line, index) => {
		try {
			return JSON.parse(line);
		} catch {
			throw new OrgError("bad_jsonl", `line ${index + 1} of ${file} is not JSON`);
		}
	});
	let torn = false;
	if (trailing) {
		try {
			records.push(JSON.parse(trailing));
		} catch {
			torn = true;
		}
	}
	return { records, torn };
}

export function makeId(prefix, nowMs, rand = crypto.randomBytes) {
	const at = new Date(nowMs);
	const yy = String(at.getUTCFullYear() % 100).padStart(2, "0");
	const mm = String(at.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(at.getUTCDate()).padStart(2, "0");
	const bytes = Buffer.from(rand(6));
	let tail = "";
	for (let index = 0; index < 6; index += 1) tail += ID_CHARS[bytes[index] % ID_CHARS.length];
	return `${prefix}-${yy}${mm}${dd}-${tail}`;
}
