import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { reserveFollowup } from "../src/followup-log.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const NOW = Date.parse("2026-12-30T03:00:00.000Z");
const options = { max: 6, nowMs: NOW, tzOffsetMin: 540 };
const line = (source, target, at = NOW) => JSON.stringify({ at: new Date(at).toISOString(), source, target });

function logIn(t, lines = []) {
	const tmp = makeTmpHome("followup-log-");
	t.after(tmp.cleanup);
	const file = path.join(tmp.home, "office", "owner", "followups.jsonl");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	if (lines.length) fs.writeFileSync(file, `${lines.join("\n")}\n`);
	return { file, lock: path.join(path.dirname(file), "followups.lock"), read: () => fs.readFileSync(file, "utf8").trim().split("\n") };
}

test("a reservation under the daily limit appends the line and releases the lock", (t) => {
	const log = logIn(t, [line("dori", "t1")]);
	assert.equal(reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "inbox", target: "q1" }, options), true);
	assert.equal(log.read().length, 2);
	assert.equal(fs.existsSync(log.lock), false);
});

test("the two apps share one limit: five inbox lines leave one slot for the watcher, then none", (t) => {
	const log = logIn(t, Array.from({ length: 5 }, (_, i) => line("inbox", `q${i}`)));
	assert.equal(reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "dori", target: "t1" }, options), true);
	assert.equal(reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "inbox", target: "q9" }, options), false);
	assert.equal(log.read().length, 6);
});

test("yesterday's lines in the owner's time zone do not count", (t) => {
	const yesterday = Date.parse("2026-12-29T14:00:00.000Z");
	const log = logIn(t, Array.from({ length: 6 }, (_, i) => line("inbox", `q${i}`, yesterday)));
	assert.equal(reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "inbox", target: "q9" }, options), true);
});

test("a lock another app holds makes the reservation wait, then fail closed", (t) => {
	const log = logIn(t);
	fs.mkdirSync(log.lock);
	fs.utimesSync(log.lock, new Date(NOW), new Date(NOW));
	let clock = NOW;
	const pauses = [];
	const reserved = reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "dori", target: "t1" }, {
		...options, waitMs: 100, clock: () => clock, pause: (ms) => { pauses.push(ms); clock += ms; },
	});
	assert.equal(reserved, false);
	assert.ok(pauses.length >= 4);
	assert.equal(fs.existsSync(log.file) && fs.readFileSync(log.file, "utf8").trim() !== "", false);
	assert.equal(fs.existsSync(log.lock), true, "another app's lock is left alone");
});

test("a lock left behind by a dead process is cleared after ten seconds", (t) => {
	const log = logIn(t);
	fs.mkdirSync(log.lock);
	const old = new Date(NOW - 60_000);
	fs.utimesSync(log.lock, old, old);
	let clock = NOW;
	assert.equal(reserveFollowup(log.file, { at: new Date(NOW).toISOString(), source: "inbox", target: "q1" }, { ...options, waitMs: 100, clock: () => clock, pause: (ms) => { clock += ms; } }), true);
	assert.equal(log.read().length, 1);
});
