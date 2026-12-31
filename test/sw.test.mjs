import test from "node:test";
import assert from "node:assert/strict";
import { handleClick, reportShown } from "../web/sw.js";

const ITEM_ID = "i-260101-abc123";
const URL = "https://inbox.example.ts.net/s/01a14658-5241-79c1-a5c6-fc15b8380a83#i-260101-abc123";
const DATA = { url: URL, itemId: ITEM_ID };

test("reportShown posts once only when the push payload includes a shown proposal", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		return { ok: true };
	};
	assert.equal(await reportShown({ title: "plain" }, fetchImpl), false);
	assert.equal(calls.length, 0);
	assert.equal(await reportShown({ shown: { proposalId: "p1", rev: 2, proceedAt: "2026-12-30T02:30:00.000Z" } }, fetchImpl), true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "/api/p/p1/shown");
	assert.deepEqual(calls[0].init.headers, { "content-type": "application/json", "x-inbox": "1" });
	assert.deepEqual(JSON.parse(calls[0].init.body), { rev: 2, source: "display", proceedAt: "2026-12-30T02:30:00.000Z" });
});

function clientsStub() {
	const opened = [];
	return {
		opened,
		client: {
			matchAll: async () => [],
			openWindow: async (url) => {
				opened.push(url);
				return null;
			},
		},
	};
}

test("a close action POSTs the control once and opens nothing on 2xx", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		return { ok: true, status: 200 };
	};
	const clients = clientsStub();
	const result = await handleClick(DATA, "close", fetchImpl, clients.client);

	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, `/api/items/${ITEM_ID}/action`);
	assert.equal(calls[0].init.method, "POST");
	assert.deepEqual(calls[0].init.headers, { "content-type": "application/json", "x-inbox": "1" });
	assert.deepEqual(JSON.parse(calls[0].init.body), { action: "close" });
	assert.equal(clients.opened.length, 0);
	assert.equal(result.opened, false);
});

test("a close action that fails (409) opens the thread like a plain click", async () => {
	const calls = [];
	const fetchImpl = async (url, init) => {
		calls.push({ url, init });
		return { ok: false, status: 409 };
	};
	const clients = clientsStub();
	const result = await handleClick(DATA, "close", fetchImpl, clients.client);

	assert.equal(calls.length, 1);
	assert.deepEqual(clients.opened, [URL]);
	assert.equal(result.opened, true);
});

test("a close action that throws opens the thread", async () => {
	const clients = clientsStub();
	const result = await handleClick(DATA, "close", async () => {
		throw new Error("offline");
	}, clients.client);

	assert.deepEqual(clients.opened, [URL]);
	assert.equal(result.opened, true);
});

// The service worker's scope is the origin of the notification's URL.
const SCOPE = URL.slice(0, URL.indexOf("/s/") + 1);

function openWindowAt(url, { refuses = false } = {}) {
	const posted = [];
	return {
		url,
		posted,
		focus: async () => {
			if (refuses) throw new Error("not focusable");
		},
		postMessage: (message) => posted.push(message),
	};
}

test("a click whose target page is already open focuses it and posts goto with the fragment", async () => {
	const other = openWindowAt(`${SCOPE}live`);
	const org = openWindowAt(`${SCOPE}org#w-0`);
	const clients = clientsStub();
	const result = await handleClick({ url: "/org#w-1" }, "", undefined, { ...clients.client, scope: SCOPE, matchAll: async () => [other, org] });

	assert.deepEqual(org.posted, [{ type: "goto", url: `${SCOPE}org#w-1` }]);
	assert.deepEqual(other.posted, []);
	assert.deepEqual(clients.opened, []);
	assert.equal(result.focused, true);
});

test("a click with no open window opens the url", async () => {
	const clients = clientsStub();
	const result = await handleClick({ url: "/org#w-1" }, "", undefined, { ...clients.client, scope: SCOPE });

	assert.deepEqual(clients.opened, [`${SCOPE}org#w-1`]);
	assert.equal(result.focused, false);
});

test("a window that refuses focus gets no goto and the url is opened", async () => {
	const org = openWindowAt(`${SCOPE}org`, { refuses: true });
	const clients = clientsStub();
	await handleClick({ url: "/org#w-1" }, "", undefined, { ...clients.client, scope: SCOPE, matchAll: async () => [org] });

	assert.deepEqual(org.posted, []);
	assert.deepEqual(clients.opened, [`${SCOPE}org#w-1`]);
});
