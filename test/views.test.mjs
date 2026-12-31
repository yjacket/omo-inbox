import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createViews } from "../src/views.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

const T1 = new Date("2026-12-30T01:00:00.000Z");
const T2 = new Date("2026-12-30T02:00:00.000Z");

function clock(at) {
	return { set: (next) => (at = next), now: () => at };
}

test("mark stores the view time and all() and lastViewed() read it back", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const file = path.join(home, "data", "views.json");
		const c = clock(T1);
		const views = createViews({ file, now: c.now });
		assert.equal(views.mark("260930-abcd"), T1.toISOString());
		assert.equal(views.lastViewed("260930-abcd"), T1.toISOString());
		assert.equal(views.lastViewed("missing"), null);
		assert.deepEqual(views.all(), { "260930-abcd": T1.toISOString() });
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, views: { "260930-abcd": T1.toISOString() }, shown: {}, promised: {} });
	} finally {
		cleanup();
	}
});

test("a newer view replaces an older one", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const c = clock(T1);
		const views = createViews({ file: path.join(home, "data", "views.json"), now: c.now });
		views.mark("p1");
		c.set(T2);
		views.mark("p1");
		assert.equal(views.lastViewed("p1"), T2.toISOString());
	} finally {
		cleanup();
	}
});

test("an older view never replaces a newer one", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const c = clock(T2);
		const views = createViews({ file: path.join(home, "data", "views.json"), now: c.now });
		views.mark("p1");
		c.set(T1);
		assert.equal(views.mark("p1"), T2.toISOString());
		assert.equal(views.lastViewed("p1"), T2.toISOString());
	} finally {
		cleanup();
	}
});

test("a corrupt file reads as empty and the next mark replaces it", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const file = path.join(home, "data", "views.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, "{not json");
		const c = clock(T1);
		const views = createViews({ file, now: c.now });
		assert.deepEqual(views.all(), {});
		assert.equal(views.lastViewed("p1"), null);
		views.mark("p1");
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, views: { p1: T1.toISOString() }, shown: {}, promised: {} });
	} finally {
		cleanup();
	}
});

test("a file with an unknown version reads as empty", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const file = path.join(home, "data", "views.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ v: 2, views: { p1: T1.toISOString() } }));
		assert.deepEqual(createViews({ file }).all(), {});
	} finally {
		cleanup();
	}
});

test("a write leaves no temp file behind and survives a new instance", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const file = path.join(home, "data", "views.json");
		const c = clock(T1);
		createViews({ file, now: c.now }).mark("p1");
		assert.deepEqual(fs.readdirSync(path.dirname(file)), ["views.json"]);
		assert.equal(createViews({ file }).lastViewed("p1"), T1.toISOString());
	} finally {
		cleanup();
	}
});

test("the first shown time for a rev wins and a newer rev replaces it", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const views = createViews({ file: path.join(home, "data", "views.json") });
		assert.deepEqual(views.markShown("p1", 1, T1.toISOString(), "display", T2.toISOString()), { rev: 1, at: T1.toISOString(), source: "display", proceedAt: T2.toISOString() });
		assert.deepEqual(views.markShown("p1", 1, T2.toISOString(), "page"), { rev: 1, at: T1.toISOString(), source: "display", proceedAt: T2.toISOString() });
		assert.equal(views.shownAt("p1", 1), T1.toISOString());
		assert.deepEqual(views.markShown("p1", 2, T2.toISOString(), "page"), { rev: 2, at: T2.toISOString(), source: "page", proceedAt: null });
		assert.equal(views.shownAt("p1", 1), null);
		assert.equal(views.shownAt("p1", 2), T2.toISOString());
	} finally {
		cleanup();
	}
});

test("an older rev never replaces a newer shown record", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const views = createViews({ file: path.join(home, "data", "views.json") });
		views.markShown("p1", 2, T2.toISOString());
		assert.deepEqual(views.markShown("p1", 1, T1.toISOString()), { rev: 2, at: T2.toISOString(), source: "page", proceedAt: null });
		assert.equal(views.shownAt("p1", 2), T2.toISOString());
	} finally {
		cleanup();
	}
});

test("a file without shown reads as empty, and markShown keeps its views", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const file = path.join(home, "data", "views.json");
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ v: 1, views: { p1: T1.toISOString() } }));
		const views = createViews({ file });
		assert.equal(views.shownAt("p1", 1), null);
		views.markShown("p1", 1, T2.toISOString());
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, views: { p1: T1.toISOString() }, shown: { p1: { rev: 1, at: T2.toISOString(), source: "page", proceedAt: null } }, promised: {} });
	} finally {
		cleanup();
	}
});

test("markShown leaves the view times untouched", () => {
	const { home, cleanup } = makeTmpHome();
	try {
		const c = clock(T1);
		const views = createViews({ file: path.join(home, "data", "views.json"), now: c.now });
		views.mark("p1");
		views.markShown("p1", 1, T2.toISOString());
		assert.deepEqual(views.all(), { p1: T1.toISOString() });
		assert.equal(views.lastViewed("p1"), T1.toISOString());
	} finally {
		cleanup();
	}
});

test("a promised proceed time is kept per revision and read only for that revision", (t) => {
	const tmp = makeTmpHome("views-promised-");
	t.after(tmp.cleanup);
	const views = createViews({ file: path.join(tmp.home, "data", "views.json"), now: () => T1 });
	views.markPromised("p1", 2, T2.toISOString());
	assert.equal(views.promised("p1", 2), T2.toISOString());
	assert.equal(views.promised("p1", 1), null);
	assert.equal(views.promised("p2", 2), null);
});

test("shown and promised proceed times can be cleared independently", (t) => {
	const tmp = makeTmpHome("views-clear-");
	t.after(tmp.cleanup);
	const views = createViews({ file: path.join(tmp.home, "data", "views.json") });
	views.markShown("p1", 2, T1.toISOString(), "page", T2.toISOString());
	views.markPromised("p1", 2, T2.toISOString());
	views.clearShown("p1");
	assert.equal(views.shown("p1"), null);
	assert.equal(views.promised("p1", 2), T2.toISOString());
	views.clearPromised("p1");
	assert.equal(views.promised("p1", 2), null);
});
