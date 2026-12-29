import fs from "node:fs";
import path from "node:path";
import { countToday } from "./followup.mjs";

const LOCK_WAIT_MS = 2000;
const LOCK_STALE_MS = 10_000;
const PAUSE_MS = 25;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * Appends `entry` to the shared follow-up log only while today's lines are under `max`, holding the lock directory both
 * apps take (README "Follow-ups"), so omo-inbox and the Dori thread watcher together never pass the daily limit.
 * Returns whether the line was written. A lock that stays taken past `waitMs` means no reservation: no follow-up.
 */
export function reserveFollowup(file, entry, { max, nowMs, tzOffsetMin, waitMs = LOCK_WAIT_MS, clock = Date.now, pause = sleep } = {}) {
	const lock = path.join(path.dirname(file), `${path.basename(file, ".jsonl")}.lock`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const deadline = clock() + waitMs;
	for (;;) {
		try {
			fs.mkdirSync(lock);
			break;
		} catch (error) {
			if (error.code !== "EEXIST") throw error;
		}
		if (lockIsStale(lock, clock())) continue;
		if (clock() >= deadline) return false;
		pause(PAUSE_MS);
	}
	try {
		const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean) : [];
		if (countToday(lines, nowMs, tzOffsetMin) >= max) return false;
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`);
		return true;
	} finally {
		fs.rmSync(lock, { recursive: true, force: true });
	}
}

/** A lock left by a process that died mid-reservation: removed so the next try can take it. */
function lockIsStale(lock, nowMs) {
	let stat;
	try {
		stat = fs.statSync(lock);
	} catch (error) {
		// Released between our mkdir and this stat: the next mkdir takes it.
		if (error.code === "ENOENT") return true;
		throw error;
	}
	if (nowMs - stat.mtimeMs <= LOCK_STALE_MS) return false;
	fs.rmSync(lock, { recursive: true, force: true });
	return true;
}
