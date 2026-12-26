/* Real-browser QA for 직접 입력 (issue #52): every question ends with 직접 입력, picking it opens a text field under the
 * question, the text survives a reload, the keyboard reaches it, a blank field stops the send, and a sent text arrives as
 * answers.<id> = "custom" with answerTexts.<id>. Desktop 1440 and phone 390.
 *
 * Usage: bun qa/custom-answer-qa.mjs [app dir, default the repo] [screenshot dir, default a new temp dir]
 * Starts <app>/src/server.mjs on a temp home outside the user folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and
 * OMO_INBOX_HOME all point there, an inbox `disabled` marker is written, the port is a free one) and drives Bun.WebView
 * through CDP. Exit 0 only when every check passes; the temp home is deleted at the end.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { framePng } from "./frame.mjs";

const APP = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const OUT = path.resolve(process.argv[3] || fs.mkdtempSync(path.join(process.env.TEMP || "C:/Windows/Temp", "inbox-qa-custom-")));
const POST = { "content-type": "application/json", "x-inbox": "1" };
fs.mkdirSync(OUT, { recursive: true });

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

const freePort = () =>
	new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});

const tmp = fs.mkdtempSync(path.join(process.platform === "win32" ? "C:/Windows/Temp" : "/tmp", "inbox-custom-"));
const home = path.join(tmp, "home");
const inboxHome = path.join(home, ".omo-inbox");
const src = path.join(tmp, "board");
fs.mkdirSync(inboxHome, { recursive: true });
fs.mkdirSync(src, { recursive: true });
const PORT = await freePort();
const base = `http://127.0.0.1:${PORT}`;
fs.writeFileSync(path.join(inboxHome, "disabled"), "disabled\n");
fs.writeFileSync(path.join(inboxHome, "config.json"), JSON.stringify({ v: 1, port: PORT, publicBase: null, pcTailnetIps: [], owner: null }));
fs.writeFileSync(path.join(src, "one.png"), framePng());
fs.writeFileSync(
	path.join(src, "board.json"),
	JSON.stringify({
		title: "직접 입력 QA",
		lead: "선택지 밖의 답을 질문 아래에 바로 씁니다.",
		sections: [{ title: "화면", cards: [{ badge: "1", title: "첫 화면", layout: "one", frames: [["첫 화면", "one.png"]] }] }],
		questions: [
			{ id: "q1", text: "메뉴는 어디에 둘까요?", options: [{ value: "left", label: "왼쪽", rec: true, why: "자주 쓰는 메뉴가 늘 보입니다" }, { value: "top", label: "위쪽" }] },
			{ id: "q2", text: "색은 무엇으로 할까요?", options: [{ value: "dark", label: "어둡게" }, { value: "light", label: "밝게" }] },
		],
	}),
);
const env = {};
for (const [key, value] of Object.entries(process.env)) if (!/^(OMO_|SENPI_|PI_|HERDR_)/i.test(key)) env[key] = value;
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local"), OMO_INBOX_HOME: inboxHome });
console.log(`isolated: HOME=${env.HOME} OMO_INBOX_HOME=${env.OMO_INBOX_HOME} port=${PORT} app=${APP}`);
if (/[\\/]Users[\\/]/i.test(home)) throw new Error(`temp home is inside a user folder: ${home}`);

const listening = new Promise((resolve, reject) => {
	const t = setTimeout(() => reject(new Error("server.json timeout")), 15000);
	const w = fs.watch(inboxHome, (_e, f) => {
		if (f === "server.json" && fs.existsSync(path.join(inboxHome, "server.json"))) {
			clearTimeout(t);
			w.close();
			resolve();
		}
	});
});
const server = Bun.spawn(["node", path.join(APP, "src", "server.mjs")], { cwd: APP, env, stdout: "ignore", stderr: "ignore" });
console.log(`spawned server pid ${server.pid}`);

const view = new Bun.WebView({ width: 1440, height: 900 });
const cdp = (m, p) => view.cdp(m, p || {});
const ev = (expr) => view.evaluate(expr);
// Runs a function in the page with its arguments passed as values, so no page code is ever built from strings.
const call = async (fn, ...args) => {
	const { result: global } = await cdp("Runtime.evaluate", { expression: "globalThis" });
	const res = await cdp("Runtime.callFunctionOn", { objectId: global.objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })), awaitPromise: true, returnByValue: true });
	if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
	return res.result.value;
};
const waitFor = async (check, args, ms, what) => {
	const t0 = performance.now();
	for (;;) {
		try {
			if ((await call(check, ...args)) === true) return true;
		} catch {
			// the page is between documents: ask again
		}
		if (performance.now() - t0 > ms) throw new Error(`timeout: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};
const settle = () => ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
const rectOf = (selector, index = 0) =>
	call(
		(sel, i) => {
			const n = document.querySelectorAll(sel)[i];
			n.scrollIntoView({ block: "center" });
			const r = n.getBoundingClientRect();
			return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
		},
		selector,
		index,
	);
const click = async (selector, index = 0) => {
	await settle();
	const { cx: x, cy: y } = await rectOf(selector, index);
	await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
	await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
	await settle();
};
const KEYS = { ArrowDown: 40, Tab: 9 };
const key = async (name) => {
	await cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code: name, windowsVirtualKeyCode: KEYS[name] });
	await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: KEYS[name] });
	await settle();
};
const type = async (text) => {
	await cdp("Input.insertText", { text });
	await settle();
};
const shot = async (name) => {
	const res = await cdp("Page.captureScreenshot", { format: "png" });
	const file = path.join(OUT, name);
	fs.writeFileSync(file, Buffer.from(res.data, "base64"));
	console.log(`saved ${file}`);
};
const READY = () => Boolean(window.__vb && window.__vb.rev > 0 && document.querySelectorAll("#questions .q").length === 2 && !document.getElementById("sendRow").hidden);
const open = async (id) => {
	await view.navigate(`${base}/p/${encodeURIComponent(id)}`);
	await waitFor(READY, [], 30000, "proposal page ready");
	await settle();
};
const submit = async (title) => {
	const res = await fetch(`${base}/api/proposals`, { method: "POST", headers: POST, body: JSON.stringify({ cwd: src, srcDir: src, title }) });
	const body = await res.json();
	if (!body.summary || !body.summary.id) throw new Error(`submit failed: ${res.status} ${JSON.stringify(body)}`);
	return body.summary.id;
};
const detail = async (id) => (await fetch(`${base}/api/p/${encodeURIComponent(id)}`)).json();
const field = (qi) => `#questions .q:nth-child(${qi + 1}) textarea[data-custom]`;
const customLabel = (qi) => `#questions .q:nth-child(${qi + 1}) .opts label:last-child`;
const fieldState = (qi) =>
	call((i) => {
		const n = document.querySelectorAll("#questions .q")[i].querySelector("textarea[data-custom]");
		return { hidden: n.hidden, shown: n.offsetHeight > 0, value: n.value, focused: document.activeElement === n, active: document.activeElement && (document.activeElement.value ?? null) };
	}, qi);
const saved = () => waitFor(() => document.getElementById("draftText").textContent === "저장됨" && !window.__vb.draft.dirty, [], 10000, "draft saved");

try {
	await listening;
	// CDP needs a page first
	await view.navigate(`${base}/`);
	await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
	const id = await submit("직접 입력 데스크톱");
	await open(id);

	const labels = await call(() => [...document.querySelectorAll("#questions .q")].map((q) => [...q.querySelectorAll(".opts label")].map((l) => l.textContent.trim())));
	check("each question ends with 직접 입력", labels.every((list) => list.at(-1) === "직접 입력" && list.length === 3), JSON.stringify(labels));
	const before = await fieldState(0);
	check("the field is hidden until 직접 입력 is picked", before.hidden && !before.shown, JSON.stringify(before));

	await click(customLabel(0));
	const picked = await fieldState(0);
	check("a tap on 직접 입력 opens its field and moves into it", !picked.hidden && picked.shown && picked.focused, JSON.stringify(picked));
	await type("메뉴를 접어 두고 필요할 때 펼칩니다");
	await saved();
	await click(customLabel(0));
	await shot("desktop-1440-custom.png");

	await ev("location.reload()");
	await waitFor(READY, [], 30000, "reloaded page ready");
	await settle();
	const restored = await fieldState(0);
	const checked = await call(() => document.querySelector('#questions input[name="q_q1"][value="custom"]').checked);
	check("a reload brings back 직접 입력 and its text", checked && !restored.hidden && restored.value === "메뉴를 접어 두고 필요할 때 펼칩니다", JSON.stringify(restored));

	// keyboard: focus q2's first option, arrow down twice to 직접 입력, the field opens without taking focus, Tab reaches it
	await call(() => {
		document.querySelector('#questions input[name="q_q2"]').focus();
		return true;
	});
	await key("ArrowDown");
	await key("ArrowDown");
	const arrowed = await fieldState(1);
	check("arrow keys pick 직접 입력 and open its field while focus stays on the option", !arrowed.hidden && !arrowed.focused && arrowed.active === "custom", JSON.stringify(arrowed));
	await key("Tab");
	const tabbed = await fieldState(1);
	check("Tab moves from 직접 입력 into its field", tabbed.focused, JSON.stringify(tabbed));

	// a blank field stops the send and points at it
	const eventsBefore = (await detail(id)).events.length;
	await click("#approveBtn");
	const blocked = await call(() => ({ status: document.getElementById("status").textContent, focused: document.activeElement === document.querySelectorAll("#questions textarea[data-custom]")[1] }));
	check("승인 with a blank 직접 입력 stops with the reason and moves to the field", blocked.status === "직접 입력 칸이 비어 있습니다." && blocked.focused, JSON.stringify(blocked));
	check("nothing was sent for the blank field", (await detail(id)).events.length === eventsBefore);

	await click(field(1));
	await type("  회색 바탕에 파란 강조  ");
	await click("#sendBtn");
	await waitFor(() => location.pathname === "/", [], 15000, "back to the inbox after the send");
	const sent = (await detail(id)).events.filter((event) => event.type === "feedback").at(-1);
	check(
		"재요청 carries both 직접 입력 answers with their trimmed texts",
		sent && JSON.stringify(sent.answers) === JSON.stringify({ q1: "custom", q2: "custom" }) && JSON.stringify(sent.answerTexts) === JSON.stringify({ q1: "메뉴를 접어 두고 필요할 때 펼칩니다", q2: "회색 바탕에 파란 강조" }),
		JSON.stringify(sent && { answers: sent.answers, answerTexts: sent.answerTexts }),
	);
	await open(id);
	const bubble = await call(() => [...document.querySelectorAll("li.ev.feedback li")].map((li) => li.textContent));
	check("대화 shows the sent text as 직접 입력: <text>", bubble.includes("메뉴는 어디에 둘까요?: 직접 입력: 메뉴를 접어 두고 필요할 때 펼칩니다"), JSON.stringify(bubble));

	// phone width
	await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
	const phoneId = await submit("직접 입력 폰");
	await open(phoneId);
	await click(customLabel(1));
	await type("밝게 하되 글자는 진하게");
	await click(customLabel(1));
	const fit = await call(() => {
		const q = document.querySelectorAll("#questions .q")[1];
		const n = q.querySelector("textarea[data-custom]").getBoundingClientRect();
		const opts = q.querySelector(".opts").getBoundingClientRect();
		return { scroll: document.documentElement.scrollWidth, width: innerWidth, fieldLeft: n.left, fieldRight: n.right, below: n.top >= opts.bottom };
	});
	check("on a 390 phone the field sits under the options inside the screen", fit.scroll <= fit.width && fit.fieldLeft >= 0 && fit.fieldRight <= fit.width && fit.below, JSON.stringify(fit));
	await call(() => {
		document.querySelectorAll("#questions .q")[1].scrollIntoView({ block: "center" });
		return true;
	});
	await settle();
	await shot("phone-390-custom.png");
} catch (error) {
	check("run completed", false, error && error.stack ? error.stack : String(error));
} finally {
	try {
		await view.close();
	} catch (error) {
		console.log(`browser close: ${error}`);
	}
	server.kill();
	await server.exited;
	fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	console.log(`cleanup: server pid ${server.pid} exited ${server.exitCode ?? server.signalCode}, browser closed, temp removed ${!fs.existsSync(tmp)}`);
}
const failedCount = checks.filter((c) => !c.ok).length;
console.log(`${checks.length - failedCount}/${checks.length} checks passed`);
process.exit(failedCount ? 1 : 0);
