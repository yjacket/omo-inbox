import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

// The thread page's 설정 sheet (web/thread.js, README "Switches"): both rows, the highlighted segment, and the POSTs they send.
const source = fs.readFileSync(new URL("../web/thread.js", import.meta.url), "utf8");
const take = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

// What the sheet uses of the DOM: attributes, classes, children, listeners, and selectors of the form .cls or [attr="value"].
class El {
	constructor(tag) {
		this.tag = tag;
		this.attrs = {};
		this.children = [];
		this.listeners = new Map();
		this.removed = false;
	}

	setAttribute(name, value) {
		this.attrs[name] = String(value);
	}

	append(...nodes) {
		this.children.push(...nodes);
	}

	replaceChildren(...nodes) {
		this.children = nodes;
	}

	remove() {
		this.removed = true;
	}

	focus() {}

	addEventListener(type, listener) {
		this.listeners.set(type, [...(this.listeners.get(type) || []), listener]);
	}

	// Runs the click listeners and resolves once their chains settle, the way a real tap's handlers finish.
	dispatch(type) {
		return Promise.all((this.listeners.get(type) || []).map((listener) => listener({ type, currentTarget: this, target: this })));
	}

	get classList() {
		const names = () => (this.attrs.class || "").split(" ").filter(Boolean);
		const write = (list) => {
			this.attrs.class = list.join(" ");
		};
		return {
			add: (...add) => write([...new Set([...names(), ...add])]),
			remove: (...drop) => write(names().filter((name) => !drop.includes(name))),
			toggle: (name, on) => (on ? this.classList.add(name) : this.classList.remove(name)),
			contains: (name) => names().includes(name),
		};
	}

	get textContent() {
		return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
	}

	set textContent(value) {
		this.children = [String(value)];
	}

	matches(selector) {
		return [...selector.matchAll(/\.([\w-]+)|\[([\w-]+)="([^"]*)"\]/g)].every(([, cls, attr, value]) => (cls ? this.classList.contains(cls) : this.attrs[attr] === value));
	}

	*descendants() {
		for (const child of this.children) {
			if (child instanceof El) {
				yield child;
				yield* child.descendants();
			}
		}
	}

	querySelector(selector) {
		return [...this.descendants()].find((el) => el.matches(selector)) || null;
	}

	querySelectorAll(selector) {
		return [...this.descendants()].filter((el) => el.matches(selector));
	}
}

// A fresh page per test: the GET and POST replies the test sets, and every request the sheet makes.
function harness({ get, post }) {
	const body = new El("body");
	const document = {
		body,
		activeElement: null,
		createElement: (tag) => new El(tag),
		addEventListener() {},
		removeEventListener() {},
		contains: () => true,
	};
	const requests = { gets: [], posts: [] };
	const context = {
		Node: El,
		document,
		console,
		apiThread: "/api/threads/s1",
		fetch: async (path) => {
			requests.gets.push(path);
			return get;
		},
		postJson: async (path, sent) => {
			// the page builds its body in the vm realm; a JSON copy compares as the plain data it sends
			requests.posts.push({ path, body: JSON.parse(JSON.stringify(sent)) });
			return post;
		},
		readJson: async (res) => res.body,
	};
	const page = vm.runInNewContext(`${take("function h(tag", "// 원문 보기 Markdown")}
${take("function closeSheet(", "// Every sheet:")}
${take("// ---------- 설정", "\tfunction reopenSession()")}
({ openSettings });`, context);
	const sheet = () => body.children.find((node) => !node.removed && node.attrs.class === "sheet");
	return {
		open: page.openSettings,
		requests,
		body,
		sheet,
		segment: (key, choice) => sheet().querySelector(`[data-setting="${key}"][data-value="${choice}"]`),
		lit: (key) => ["policy", "on", "off"].filter((choice) => sheet().querySelector(`[data-setting="${key}"][data-value="${choice}"]`).attrs["aria-pressed"] === "true"),
	};
}

const reply = (body) => ({ ok: true, status: 200, body });
const failure = { ok: false, status: 500, body: null };

test("the 설정 sheet shows both rows, each with the highlighted segment for its {on, source}", async () => {
	const cases = [
		[{ on: true, source: "policy" }, "policy", "공통(켬)"],
		[{ on: false, source: "policy" }, "policy", "공통(끔)"],
		[{ on: true, source: "session", policy: false }, "on", "공통(끔)"],
		[{ on: false, source: "session", policy: true }, "off", "공통(켬)"],
	];
	for (const [value, lit, policyText] of cases) {
		const page = harness({ get: reply({ rewrite: value, autoProceed: value }) });
		await page.open();
		assert.deepEqual(page.requests.gets, ["/api/threads/s1/followup"]);
		assert.deepEqual(page.sheet().querySelectorAll(".setting-label").map((label) => label.textContent), ["다시 정리", "자율 진행"]);
		for (const key of ["rewrite", "autoProceed"]) {
			assert.deepEqual(page.lit(key), [lit], `${key} for ${JSON.stringify(value)}`);
			assert.equal(page.segment(key, "policy").textContent, policyText);
			assert.equal(page.segment(key, "on").textContent, "켬");
			assert.equal(page.segment(key, "off").textContent, "끔");
		}
	}
});

test("choosing 끔 on 다시 정리 posts {\"rewrite\":false} and redraws from the reply", async () => {
	const page = harness({
		get: reply({ rewrite: { on: true, source: "policy" }, autoProceed: { on: true, source: "policy" } }),
		post: reply({ rewrite: { on: false, source: "session" }, autoProceed: { on: true, source: "policy" } }),
	});
	await page.open();
	await page.segment("rewrite", "off").dispatch("click");
	assert.deepEqual(page.requests.posts, [{ path: "/api/threads/s1/followup", body: { rewrite: false } }]);
	assert.deepEqual(page.lit("rewrite"), ["off"]);
});

test("choosing 공통 posts {\"rewrite\":null}", async () => {
	const page = harness({
		get: reply({ rewrite: { on: false, source: "session" }, autoProceed: { on: true, source: "policy" } }),
		post: reply({ rewrite: { on: true, source: "policy" }, autoProceed: { on: true, source: "policy" } }),
	});
	await page.open();
	await page.segment("rewrite", "policy").dispatch("click");
	assert.deepEqual(page.requests.posts, [{ path: "/api/threads/s1/followup", body: { rewrite: null } }]);
	assert.deepEqual(page.lit("rewrite"), ["policy"]);
});

test("a failed POST shows the error and keeps the previous highlight", async () => {
	const page = harness({
		get: reply({ rewrite: { on: true, source: "policy" }, autoProceed: { on: true, source: "policy" } }),
		post: failure,
	});
	await page.open();
	await page.segment("rewrite", "off").dispatch("click");
	assert.deepEqual(page.lit("rewrite"), ["policy"]);
	const status = page.sheet().querySelector(".status");
	assert.equal(status.textContent, "바꾸지 못했습니다.");
	assert.equal(status.classList.contains("error"), true);
});

test("the sheet closes on its 닫기 button and on a tap on the dim", async () => {
	const page = harness({ get: reply({ rewrite: { on: true, source: "policy" }, autoProceed: { on: true, source: "policy" } }) });
	await page.open();
	await page.sheet().querySelector('[data-sheet="close"]').dispatch("click");
	assert.equal(page.sheet(), undefined);

	await page.open();
	await page.body.children.find((node) => node.attrs["data-sheet"] === "dim" && !node.removed).dispatch("click");
	assert.equal(page.sheet(), undefined);
});
