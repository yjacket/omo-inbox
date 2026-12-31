import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createStore } from "../src/store.mjs";
import { safeSegment } from "../src/paths.mjs";

const PRODUCT = { key: "github.com/acme/app", name: "App", remote: null };
const FEATURE_KEY = "github.com/acme/app#main";

function clock() {
	const base = new Date(2026, 9, 4, 12, 0, 0).getTime();
	let step = 0;
	return () => new Date(base + step++ * 60_000);
}

function identity(worktree, session = "s1") {
	return {
		product: PRODUCT,
		feature: { key: FEATURE_KEY, branch: "main", worktree },
		session: session === null ? null : { id: session, file: null },
		cwd: worktree,
	};
}

function setup() {
	const { home, cleanup } = makeTmpHome();
	const src = fs.mkdtempSync(path.join(home, "src-"));
	fs.writeFileSync(path.join(src, "board.json"), JSON.stringify({ title: "B", sections: [] }));
	const inboxDir = path.join(home, "mailbox");
	const store = createStore({ dataDir: path.join(home, "data"), inboxDir, now: clock() });
	return { home, cleanup, inboxDir, store, src };
}

test("a revise with a default stays mine and the default shows on the waiting Review", () => {
	const { home, cleanup, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		const revised = store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "  지금 안을 유지  ", defaultKind: "keep" });
		assert.equal(revised.status, "mine");
		assert.deepEqual(store.get(id).events.at(-1).default, { text: "지금 안을 유지", kind: "keep" });
		const item = store.waitingOnOwner().find((row) => row.id === id);
		assert.deepEqual(
			{ defaultText: item.defaultText, defaultKind: item.defaultKind, defaultRev: item.defaultRev },
			{ defaultText: "지금 안을 유지", defaultKind: "keep", defaultRev: 2 },
		);
	} finally {
		cleanup();
	}
});

test("waitingFor shows the newest revised default, and a feedback after it shows none", () => {
	const { home, cleanup, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "A", defaultKind: "keep" });
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "B", defaultKind: "reroute" });
		const shown = store.waitingFor("s1").find((row) => row.id === id);
		assert.equal(shown.status, "mine");
		assert.deepEqual(
			{ defaultText: shown.defaultText, defaultKind: shown.defaultKind, defaultRev: shown.defaultRev },
			{ defaultText: "B", defaultKind: "reroute", defaultRev: 3 },
		);

		const { event } = store.feedback(id, { rev: 3, verdict: "change", comment: "다르게", answers: {}, marks: [] });
		store.writeInbox("s1", { proposalId: id, seq: event.seq, rev: 3, verdict: "change", comment: "다르게" });
		const after = store.waitingFor("s1").find((row) => row.id === id);
		assert.equal(after.status, "theirs");
		assert.deepEqual(
			{ defaultText: after.defaultText, defaultKind: after.defaultKind, defaultRev: after.defaultRev },
			{ defaultText: null, defaultKind: null, defaultRev: null },
		);
	} finally {
		cleanup();
	}
});

test("a default is stored only when trimmed it is 1 to 200 characters", () => {
	const { home, cleanup, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "a".repeat(201), defaultKind: "keep" });
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "   ", defaultKind: "keep" });
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "b".repeat(200), defaultKind: "keep" });
		const revised = store.get(id).events.filter((event) => event.type === "revised");
		assert.equal(revised.length, 3);
		assert.equal("default" in revised[0], false);
		assert.equal("default" in revised[1], false);
		assert.deepEqual(revised[2].default, { text: "b".repeat(200), kind: "keep" });
	} finally {
		cleanup();
	}
});

test("a default without a non-empty kind is not stored", () => {
	const { home, cleanup, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "A" });
		store.revise(id, { srcDir: src, files: ["board.json"], defaultText: "A", defaultKind: "   " });
		const revised = store.get(id).events.filter((event) => event.type === "revised");
		assert.equal("default" in revised[0], false);
		assert.equal("default" in revised[1], false);
		const item = store.waitingOnOwner().find((row) => row.id === id);
		assert.deepEqual({ defaultText: item.defaultText, defaultKind: item.defaultKind, defaultRev: item.defaultRev }, { defaultText: null, defaultKind: null, defaultRev: null });
	} finally {
		cleanup();
	}
});

test("writeFollowupMailbox writes the payload into the owner's mailbox folder", () => {
	const { home, cleanup, inboxDir, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		const payload = { tier: "board", form: "short", why: "late", guess: "unknown", reason: "답이 늦어져 결론부터 다시 정리했어요", contract: "결론 한 줄 먼저.\n세 문장 이내." };
		assert.equal(store.writeFollowupMailbox(id, payload), true);
		const file = path.join(inboxDir, safeSegment("s1"), `${id}-000002.json`);
		assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { v: 1, type: "followup", proposalId: id, ...payload });
	} finally {
		cleanup();
	}
});

test("writeFollowupMailbox returns false and writes nothing for a proposal with no owner", () => {
	const { home, cleanup, inboxDir, store, src } = setup();
	try {
		const id = store.create({ identity: identity(home, null), title: "B", srcDir: src, files: ["board.json"] }).summary.id;
		assert.equal(store.writeFollowupMailbox(id, { tier: "board", form: "short", why: "late", guess: "unknown", reason: "r" }), false);
		assert.equal(fs.existsSync(inboxDir), false);
	} finally {
		cleanup();
	}
});
