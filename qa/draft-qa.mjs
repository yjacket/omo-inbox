/* Real-browser QA for the Review draft (issue #28): boxes, notes, the comment and picked options survive a reload and a
 * browser restart, two tabs never overwrite each other silently, a failed save or send keeps the draft, a new revision
 * leaves it alone, and a confirmed send clears what it carried.
 *
 * Usage: bun qa/draft-qa.mjs [app dir, default the repo] [screenshot dir, default a new temp dir] [screenshot prefix]
 * Starts <app>/src/server.mjs on a temp home outside the user folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and
 * OMO_INBOX_HOME all point there, an inbox `disabled` marker is written, the port is a free one) and drives Bun.WebView
 * through CDP. Against an app without the draft (the code before the fix) it still draws, types, reloads and takes the
 * screenshots, and the restore checks fail. Exit 0 only when every check passes; the temp home is deleted at the end.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { framePng } from "./frame.mjs";

const APP = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const OUT = path.resolve(process.argv[3] || fs.mkdtempSync(path.join(process.env.TEMP || "C:/Windows/Temp", "inbox-qa-draft-")));
const PREFIX = process.argv[4] || "";
const POST = { "content-type": "application/json", "x-inbox": "1" };
const SAVED = "저장됨";
const RESTORED = "초안을 불러왔습니다.";
const FAILED = "저장하지 못했습니다.";
const CONFLICT = "다른 창에서 고친 초안이 있습니다.";
const SEND_FAILED = "보내지 못했습니다.";
fs.mkdirSync(OUT, { recursive: true });

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
const fmt = (o) => JSON.stringify(o, (_k, v) => (typeof v === "number" ? Math.round(v * 10000) / 10000 : v));

const freePort = () =>
	new Promise((resolve, reject) => {
		const probe = net.createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});

// The temp root sits outside the user folder, and the child environment is built from scratch.
const tmp = fs.mkdtempSync(path.join(process.platform === "win32" ? "C:/Windows/Temp" : "/tmp", "inbox-draft-"));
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
fs.writeFileSync(path.join(src, "two.png"), framePng(1200, 900));
fs.writeFileSync(
	path.join(src, "board.json"),
	JSON.stringify({
		title: "초안 QA",
		lead: "표시와 메모가 다시 열어도 남는지 봅니다.",
		sections: [
			{
				title: "화면",
				cards: [
					{ badge: "1", title: "첫 화면", layout: "one", frames: [["첫 화면", "one.png"]] },
					{ badge: "2", title: "둘째 화면", layout: "one", frames: [["둘째 화면", "two.png"]] },
				],
			},
		],
		questions: [
			{
				id: "q1",
				text: "어느 쪽으로 할까요?",
				options: [
					{ value: "a", label: "가", rec: true },
					{ value: "b", label: "나" },
				],
			},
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

let view = new Bun.WebView({ width: 1440, height: 900 });
const views = [view];
const evIn = (v, expr) => v.evaluate(expr);
const ev = (expr) => evIn(view, expr);
const cdpIn = (v, m, p) => v.cdp(m, p || {});
const cdp = (m, p) => cdpIn(view, m, p);
// Runs a function in the page with its arguments passed as values, so no page code is ever built from strings.
const callIn = async (v, fn, ...args) => {
	const { result: global } = await cdpIn(v, "Runtime.evaluate", { expression: "globalThis" });
	const res = await cdpIn(v, "Runtime.callFunctionOn", { objectId: global.objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })), awaitPromise: true, returnByValue: true });
	if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
	return res.result.value;
};
const call = (fn, ...args) => callIn(view, fn, ...args);
// Polls from here until check (a page function) returns true, within ms.
const waitIn = async (v, check, args, ms, what) => {
	const t0 = performance.now();
	for (;;) {
		try {
			if ((await callIn(v, check, ...args)) === true) return true;
		} catch {
			// the page is between documents: ask again
		}
		if (performance.now() - t0 > ms) throw new Error(`timeout: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
};
const waitFor = (check, args, ms, what) => waitIn(view, check, args, ms, what);
const textIs = (id, text, clean) => document.getElementById(id).textContent === text && (!clean || !window.__vb.draft.dirty);
// two animation frames: the page has handled the input and painted
const settleIn = (v) => evIn(v, "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
const settle = () => settleIn(view);
const stable = () => ev("new Promise((resolve) => { let last = -1; let n = 0; const f = () => { if (scrollY === last) { if (++n >= 12) return resolve(true); } else { n = 0; last = scrollY; } requestAnimationFrame(f); }; f(); })");
const clickIn = async (v, x, y) => {
	await cdpIn(v, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
	await cdpIn(v, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
	await cdpIn(v, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
	await settleIn(v);
};
const click = (x, y) => clickIn(view, x, y);
const drag = async (from, to) => {
	await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: from.x, y: from.y });
	await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: from.x, y: from.y, button: "left", buttons: 1, clickCount: 1 });
	for (let i = 1; i <= 6; i++) {
		const x = from.x + ((to.x - from.x) * i) / 6;
		const y = from.y + ((to.y - from.y) * i) / 6;
		await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
	}
	await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: to.x, y: to.y, button: "left", buttons: 0, clickCount: 1 });
	await settle();
};
const rectIn = (v, selector, index = 0) =>
	callIn(
		v,
		(sel, i) => {
			const r = document.querySelectorAll(sel)[i].getBoundingClientRect();
			return { l: r.left, t: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
		},
		selector,
		index,
	);
const rectOf = (selector, index) => rectIn(view, selector, index);
const scrollTo = (sel, i) => document.querySelectorAll(sel)[i].scrollIntoView({ block: "center" });
const bringIn = async (selector, index = 0) => {
	await call(scrollTo, selector, index);
	await stable();
};
const typeInto = async (v, selector, text, index = 0) => {
	await callIn(v, scrollTo, selector, index);
	await settleIn(v);
	const r = await rectIn(v, selector, index);
	await clickIn(v, r.cx, r.cy);
	await callIn(
		v,
		(sel, i) => {
			const n = document.querySelectorAll(sel)[i];
			n.focus();
			n.setSelectionRange(n.value.length, n.value.length);
			return true;
		},
		selector,
		index,
	);
	await cdpIn(v, "Input.insertText", { text });
	await settleIn(v);
};
const shotIn = async (v, name) => {
	const res = await cdpIn(v, "Page.captureScreenshot", { format: "png" });
	const file = path.join(OUT, `${PREFIX}${name}`);
	fs.writeFileSync(file, Buffer.from(res.data, "base64"));
	console.log(`saved ${file}`);
};
const shot = (name) => shotIn(view, name);
const phone = (v = view) => cdpIn(v, "Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
const desktop = (v = view) => cdpIn(v, "Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
const READY = () => Boolean(window.__vb && window.__vb.rev > 0 && document.querySelectorAll(".frame canvas").length === 2 && [...document.querySelectorAll(".frame canvas")].every((c) => c.width > 0) && !document.getElementById("sendRow").hidden);
const openIn = async (v, id) => {
	await v.navigate(`${base}/p/${encodeURIComponent(id)}`);
	await waitIn(v, READY, [], 30000, "proposal page ready");
	await settleIn(v);
};
const open = (id) => openIn(view, id);
// A real reload of the same document; the old one is told apart by a flag it carries.
const reload = async ({ leave = false } = {}) => {
	await ev("window.__beforeReload = true");
	// the owner confirmed the leave prompt: the unsent changes are already in localStorage, so the page lets go without asking
	if (leave) await ev("window.__vb.draft.dirty = false");
	await cdp("Page.reload", {});
	const t0 = performance.now();
	while (performance.now() - t0 < 30000) {
		try {
			if ((await call(() => !window.__beforeReload)) === true && (await call(READY)) === true) break;
		} catch {
			// the old document went away mid-navigation: ask again
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	await waitFor(READY, [], 5000, "reloaded page ready");
	await settle();
};
const waitPath = async (want, ms) => {
	const t0 = performance.now();
	while (performance.now() - t0 < ms) {
		try {
			if ((await ev("location.pathname")) === want) return true;
		} catch {
			// mid-navigation
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return false;
};
const pageState = (v = view) =>
	evIn(
		v,
		`(() => {
			const vb = window.__vb;
			const text = document.getElementById("draftText");
			const picked = document.querySelector("#questions input:checked");
			return {
				marks: vb.marks.map((m) => ({ rev: m.rev, frame: m.frame, x: m.x, y: m.y, w: m.w, h: m.h, comment: m.comment })),
				list: [...document.querySelectorAll("#marks textarea")].map((t) => t.value),
				comment: document.getElementById("comment").value,
				picked: picked ? picked.value : null,
				draftText: text ? text.textContent : null,
				draftShown: text ? !document.getElementById("draftState").hidden : false,
				loadBtn: Boolean(document.getElementById("draftLoad")) && !document.getElementById("draftLoad").hidden,
				keepBtn: Boolean(document.getElementById("draftKeep")) && !document.getElementById("draftKeep").hidden,
				dirty: vb.draft ? vb.draft.dirty : null,
				tabs: [...document.querySelectorAll("#tabs button")].map((b) => b.textContent),
			};
		})()`,
	);
const serverDraft = async (id) => (await (await fetch(`${base}/api/p/${encodeURIComponent(id)}`)).json()).draft;
const sameMarks = (a, b) => a.length === b.length && a.every((m, i) => m.rev === b[i].rev && m.frame === b[i].frame && m.comment === b[i].comment && ["x", "y", "w", "h"].every((k) => Math.abs(m[k] - b[i][k]) < 1e-9));
// beforeunload as the browser fires it: true when the page asks to stay.
const leaveBlocked = (v = view) => evIn(v, "(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; })()");
const failDraftSaves = "(() => { window.__realFetch = window.__realFetch || window.fetch; window.fetch = (url, init) => String(url).endsWith('/draft') ? Promise.reject(new TypeError('offline')) : window.__realFetch.call(window, url, init); return true; })()";
const failFeedback = "(() => { window.__realFetch = window.__realFetch || window.fetch; window.fetch = (url, init) => String(url).endsWith('/feedback') ? Promise.resolve(new Response('{\"error\":\"forced\"}', { status: 500, headers: { 'content-type': 'application/json' } })) : window.__realFetch.call(window, url, init); return true; })()";
const RESTORE_FETCH = "(() => { if (window.__realFetch) window.fetch = window.__realFetch; return true; })()";
const submit = async (title) => {
	const res = await fetch(`${base}/api/proposals`, { method: "POST", headers: POST, body: JSON.stringify({ cwd: src, srcDir: src, title }) });
	const body = await res.json();
	if (!body.summary || !body.summary.id) throw new Error(`submit failed: ${res.status} ${JSON.stringify(body)}`);
	return body.summary.id;
};

// Two inline boxes, a note on the first in the 표시한 곳 list, a third box drawn in the viewer with its note written in
// the viewer sheet, the overall comment and option 나.
async function editEverything() {
	for (const [index, from, to] of [
		[0, [0.15, 0.2], [0.45, 0.5]],
		[1, [0.55, 0.3], [0.85, 0.7]],
	]) {
		await bringIn(".frame canvas", index);
		const r = await rectOf(".frame canvas", index);
		await drag({ x: r.l + r.w * from[0], y: r.t + r.h * from[1] }, { x: r.l + r.w * to[0], y: r.t + r.h * to[1] });
	}
	await typeInto(view, "#marks textarea", "첫 메모: 버튼이 작습니다", 0);
	await bringIn(".frame canvas", 1);
	const second = await rectOf(".frame canvas", 1);
	await click(second.l + second.w * 0.2, second.t + second.h * 0.2);
	await waitFor(() => !document.getElementById("viewer").hidden, [], 5000, "viewer open");
	const draw = await rectOf("#vDraw");
	await click(draw.cx, draw.cy);
	const stage = await rectOf("#vStage");
	await drag({ x: stage.l + stage.w * 0.3, y: stage.t + stage.h * 0.25 }, { x: stage.l + stage.w * 0.45, y: stage.t + stage.h * 0.4 });
	await waitFor(() => !document.getElementById("vSheet").hidden, [], 5000, "viewer sheet");
	await typeInto(view, "#vNote", "확대해서 쓴 메모");
	await ev("document.getElementById('vClose').click()");
	await settle();
	await typeInto(view, "#comment", "전체 의견 초안");
	await bringIn("#questions .opts label", 1);
	const option = await rectOf("#questions .opts label", 1);
	await click(option.cx, option.cy);
}

const withDraft = async () => (await ev("Boolean(document.getElementById('draftState'))")) === true;

try {
	await listening;
	const health = await (await fetch(`${base}/api/health`)).json();
	if (health.port !== PORT || health.pid !== server.pid) throw new Error(`not our server on ${PORT}: ${fmt(health)}, spawned pid ${server.pid}`);
	console.log(`server up: ${fmt(health)}`);
	const idA = await submit("초안 QA");
	const idB = await submit("초안 QA 개정");
	const idC = await submit("초안 QA 두 탭 전송");
	console.log(`proposals ${idA} ${idB} ${idC}`);

	// ===== desktop 1440: write everything, then reload =====
	// a view has no CDP session before its first navigation
	await view.navigate("about:blank");
	await desktop();
	await open(idA);
	const hasDraft = await withDraft();
	console.log(`draft ui present: ${hasDraft}`);
	await editEverything();
	// without the draft (the code before the fix) there is nothing to wait for: the page holds the edits only in memory
	if (hasDraft) await waitFor(textIs, ["draftText", SAVED, true], 10000, "saved");
	const written = await pageState();
	check("(d1) three boxes on two frames with notes from the list and the viewer, the comment and option 나 are on the page", written.marks.length === 3 && new Set(written.marks.map((m) => m.frame)).size === 2 && written.marks[0].comment === "첫 메모: 버튼이 작습니다" && written.marks[2].comment === "확대해서 쓴 메모" && written.comment === "전체 의견 초안" && written.picked === "b", fmt(written));
	check("(d1) the indicator says 저장됨 once the server has the draft", written.draftShown && written.draftText === SAVED, fmt({ text: written.draftText, shown: written.draftShown }));
	await bringIn("#decideCard");
	await shot("desktop-1-written.png");

	await reload();
	const reloaded = await pageState();
	check("(d2) after a reload the boxes come back with the same frames, regions and notes", sameMarks(reloaded.marks, written.marks), fmt({ before: written.marks, after: reloaded.marks }));
	check("(d2) after a reload the comment and option 나 come back and the list shows the notes", reloaded.comment === written.comment && reloaded.picked === "b" && reloaded.list[0] === "첫 메모: 버튼이 작습니다" && reloaded.list[2] === "확대해서 쓴 메모", fmt(reloaded));
	check("(d2) the indicator says the draft was restored", reloaded.draftShown && reloaded.draftText === RESTORED, fmt(reloaded.draftText));
	await bringIn("#marksCard");
	await shot("desktop-2-reloaded-marks.png");
	await bringIn("#decideCard");
	await shot("desktop-3-reloaded-decide.png");

	// ===== a new browser (another device or a restart: nothing in localStorage of this one matters) =====
	await view.close();
	views.length = 0;
	// cleanup of this view is done; the new one below takes its place
	view = new Bun.WebView({ width: 390, height: 844 });
	views.push(view);
	await view.navigate("about:blank");
	await phone();
	await open(idA);
	const restarted = await pageState();
	check("(d3) a new browser on a phone opens the same draft: boxes, regions, notes, comment and option", sameMarks(restarted.marks, written.marks) && restarted.comment === written.comment && restarted.picked === "b", fmt(restarted));
	await bringIn("#marksCard");
	await shot("phone-1-reopened-marks.png");
	await bringIn("#decideCard");
	await shot("phone-2-reopened-decide.png");
	await desktop();

	if (!hasDraft) throw new Error("no draft UI in this app: the remaining checks need it");

	// ===== two tabs =====
	const other = new Bun.WebView({ width: 1440, height: 900 });
	views.push(other);
	await other.navigate("about:blank");
	await desktop(other);
	await openIn(other, idA);
	check("(d4) fetch override in tab B", (await evIn(other, failDraftSaves)) === true);
	await typeInto(other, "#comment", " / B탭");
	await waitIn(other, textIs, ["draftText", FAILED, false], 10000, "failed");
	const failed = await pageState(other);
	check("(d4) a save that cannot reach the server says 저장하지 못했습니다., and leaving the page is warned", failed.draftText === FAILED && failed.dirty === true && (await leaveBlocked(other)) === true, fmt({ text: failed.draftText, dirty: failed.dirty }));
	await evIn(other, "document.getElementById('decideCard').scrollIntoView({ block: 'center' })");
	await settleIn(other);
	await shotIn(other, "desktop-4-save-failed.png");

	await typeInto(view, "#comment", " / A탭");
	await waitFor(textIs, ["draftText", SAVED, true], 10000, "A saved");
	const aSaved = await serverDraft(idA);
	check("(d5) tab A saves its comment", aSaved.comment === "전체 의견 초안 / A탭", fmt(aSaved.comment));
	check("(d5) with everything saved, leaving tab A is not warned", (await leaveBlocked(view)) === false);

	await evIn(other, RESTORE_FETCH);
	await typeInto(other, "#comment", "!");
	await waitIn(other, textIs, ["draftText", CONFLICT, false], 10000, "conflict");
	const conflict = await pageState(other);
	const afterConflict = await serverDraft(idA);
	check("(d6) tab B, behind tab A's save, shows the conflict with 불러오기 and 덮어쓰기 and keeps its own text on screen", conflict.draftText === CONFLICT && conflict.loadBtn && conflict.keepBtn && conflict.comment === "전체 의견 초안 / B탭!", fmt(conflict));
	check("(d6) the server still holds tab A's draft: nothing was overwritten", afterConflict.comment === "전체 의견 초안 / A탭" && afterConflict.v === aSaved.v, fmt({ comment: afterConflict.comment, v: afterConflict.v }));
	await evIn(other, "document.getElementById('decideCard').scrollIntoView({ block: 'center' })");
	await settleIn(other);
	await shotIn(other, "desktop-5-conflict.png");
	const load = await rectIn(other, "#draftLoad");
	await clickIn(other, load.cx, load.cy);
	const loaded = await pageState(other);
	check("(d6) 불러오기 puts tab A's draft into tab B", loaded.comment === "전체 의견 초안 / A탭" && loaded.dirty === false && !loaded.loadBtn && sameMarks(loaded.marks, written.marks), fmt(loaded));
	views.splice(views.indexOf(other), 1);
	await other.close();

	// ===== a failed send keeps the draft, a confirmed one clears what it carried =====
	check("(d7) feedback override", (await ev(failFeedback)) === true);
	await bringIn("#sendRow");
	const send1 = await rectOf("#sendBtn");
	await click(send1.cx, send1.cy);
	await waitFor(textIs, ["status", SEND_FAILED, false], 5000, "send failed");
	const keptAfterFail = await serverDraft(idA);
	check("(d7) a failed send stays on the page and the server draft keeps the comment and the three boxes", (await ev("location.pathname")) === `/p/${idA}` && keptAfterFail.comment === "전체 의견 초안 / A탭" && keptAfterFail.marks.length === 3, fmt({ comment: keptAfterFail.comment, marks: keptAfterFail.marks.length }));
	await ev(RESTORE_FETCH);
	const send2 = await rectOf("#sendBtn");
	// this click leaves the page, so nothing is awaited on the old document after it
	await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: send2.cx, y: send2.cy, button: "left", buttons: 1, clickCount: 1 });
	await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: send2.cx, y: send2.cy, button: "left", buttons: 0, clickCount: 1 });
	const atInbox = await waitPath("/", 5000);
	const cleared = await serverDraft(idA);
	const local = await call((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), `inbox.draft.${idA}.`);
	check("(d7) a confirmed send goes to the inbox and clears what it carried: no comment, no answers, no boxes of revision 1, nothing left in localStorage", atInbox && cleared.comment === null && Object.keys(cleared.answers).length === 0 && cleared.marks.length === 0 && local.length === 0, fmt({ atInbox, cleared, local }));

	// ===== a new revision leaves the draft alone =====
	await open(idB);
	await bringIn(".frame canvas", 0);
	const r0 = await rectOf(".frame canvas", 0);
	await drag({ x: r0.l + r0.w * 0.2, y: r0.t + r0.h * 0.2 }, { x: r0.l + r0.w * 0.5, y: r0.t + r0.h * 0.6 });
	await typeInto(view, "#marks textarea", "1안에 쓴 메모", 0);
	await typeInto(view, "#comment", "개정 전에 쓴 의견");
	await waitFor(textIs, ["draftText", SAVED, true], 10000, "B saved");
	const beforeRevise = await serverDraft(idB);
	const revise = await fetch(`${base}/api/p/${encodeURIComponent(idB)}/revise`, { method: "POST", headers: POST, body: JSON.stringify({ srcDir: src, note: "2안", session: null }) });
	const afterRevise = await serverDraft(idB);
	check("(d8) revising the Review leaves the server draft as it was", revise.status === 200 && afterRevise.v === beforeRevise.v && afterRevise.rev === 1 && afterRevise.marks.length === 1 && afterRevise.marks[0].rev === 1, fmt({ status: revise.status, beforeRevise, afterRevise }));
	await open(idB);
	const revised = await pageState();
	check("(d8) reopened on 2안: the comment is back, the 1안 box is kept on its own revision and its tab says so", revised.comment === "개정 전에 쓴 의견" && revised.marks.length === 1 && revised.marks[0].rev === 1 && revised.marks[0].comment === "1안에 쓴 메모" && revised.tabs.some((t) => t.includes("1안") && t.includes("표시 1")), fmt(revised));
	await ev("window.scrollTo(0, 0)");
	await settle();
	await shot("desktop-6-revised-tabs.png");

	// ===== this browser kept changes it never saved, and the server moved on meanwhile =====
	const serverNow = await serverDraft(idB);
	const stale = { base: serverNow.v - 1, dirty: true, draft: { rev: 2, comment: "저장 못 한 의견", answers: {}, marks: serverNow.marks } };
	await call((key, value) => localStorage.setItem(`${key}.${sessionStorage.getItem("inbox.tab")}`, value), `inbox.draft.${idB}`, JSON.stringify(stale));
	await reload();
	const openedStale = await pageState();
	check("(d9) opening with unsaved changes behind the server shows them with the conflict choice, and the server keeps its draft", openedStale.comment === "저장 못 한 의견" && openedStale.draftText === CONFLICT && openedStale.loadBtn && (await serverDraft(idB)).comment === serverNow.comment, fmt({ openedStale, server: serverNow.comment }));
	await typeInto(view, "#comment", "!");
	// the page still holds unsent changes, so it would ask before leaving: answer as the owner pressing 나가기
	await reload({ leave: true });
	const again = await pageState();
	check("(d9) typing more and reloading still asks: the server draft is not overwritten", again.draftText === CONFLICT && (await serverDraft(idB)).comment === serverNow.comment && (await serverDraft(idB)).v === serverNow.v, fmt({ again: again.draftText, server: await serverDraft(idB) }));
	await bringIn("#draftKeep");
	const keepAt = await rectOf("#draftKeep");
	await click(keepAt.cx, keepAt.cy);
	await waitFor(textIs, ["draftText", SAVED, false], 10000, "kept");
	const kept = await serverDraft(idB);
	check("(d9) 덮어쓰기 saves this browser's text over the server draft", kept.comment === "저장 못 한 의견!" && kept.v === serverNow.v + 1, fmt({ comment: kept.comment, v: kept.v }));

	// ===== a send never clears what another tab saved after this page's version =====
	// Each page's poll is held, so it cannot pick up the other tab's save: the 3 s window the send must survive.
	const holdPoll = () => {
		window.__realFetch = window.__realFetch || window.fetch;
		window.fetch = (url, init) => (String(url).includes("?since=") ? new Promise(() => {}) : window.__realFetch.call(window, url, init));
		return true;
	};
	const feedbackCount = async (id) => ((await (await fetch(`${base}/api/p/${encodeURIComponent(id)}`)).json()).events || []).filter((e) => e.type === "feedback").length;
	await open(idC);
	await call(holdPoll);
	await typeInto(view, "#comment", "A탭이 보내는 의견");
	await waitFor(textIs, ["draftText", SAVED, true], 10000, "C saved by A");
	const tabB = new Bun.WebView({ width: 1440, height: 900 });
	views.push(tabB);
	await tabB.navigate("about:blank");
	await desktop(tabB);
	await openIn(tabB, idC);
	await callIn(tabB, holdPoll);
	await typeInto(tabB, "#comment", " / B탭이 더 쓴 것");
	await waitIn(tabB, textIs, ["draftText", SAVED, true], 10000, "C saved by B");
	const bSaved = await serverDraft(idC);
	await bringIn("#sendRow");
	const sendA = await rectOf("#sendBtn");
	await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: sendA.cx, y: sendA.cy, button: "left", buttons: 1, clickCount: 1 });
	await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: sendA.cx, y: sendA.cy, button: "left", buttons: 0, clickCount: 1 });
	const aLeft = await waitPath("/", 5000);
	const afterA = await serverDraft(idC);
	check("(d10) tab A sends from the version before tab B's save: the send lands and tab B's saved draft stays whole", aLeft && (await feedbackCount(idC)) === 1 && afterA.v === bSaved.v && afterA.comment === "A탭이 보내는 의견 / B탭이 더 쓴 것", fmt({ aLeft, bSaved, afterA }));

	await open(idC);
	await call(holdPoll);
	await typeInto(tabB, "#comment", "!");
	await waitIn(tabB, textIs, ["draftText", SAVED, true], 10000, "C saved by B again");
	await typeInto(view, "#comment", "?");
	await waitFor(textIs, ["draftText", CONFLICT, false], 10000, "A conflict");
	const locked = await call(() => ({ send: document.getElementById("sendBtn").disabled, approve: document.getElementById("approveBtn").disabled }));
	await call(() => {
		document.getElementById("sendBtn").click();
		document.getElementById("approveBtn").click();
		return true;
	});
	const stillOne = await feedbackCount(idC);
	check("(d10) while the conflict notice is open, 재요청 and 승인 are off and pressing them sends nothing", locked.send && locked.approve && stillOne === 1 && (await call(() => location.pathname)) === `/p/${idC}`, fmt({ locked, stillOne }));
	await bringIn("#decideCard");
	await shot("desktop-7-conflict-send-off.png");
	const loadC = await rectOf("#draftLoad");
	await click(loadC.cx, loadC.cy);
	const unlocked = await call(() => !document.getElementById("sendBtn").disabled);
	check("(d10) after 불러오기 the send buttons are on again", unlocked === true);
	views.splice(views.indexOf(tabB), 1);
	await tabB.close();
} catch (error) {
	check("run completed", false, error && error.stack ? error.stack : String(error));
} finally {
	for (const v of views) {
		try {
			await v.close();
		} catch (error) {
			console.log(`browser close: ${error}`);
		}
	}
	server.kill();
	await server.exited;
	fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	console.log(`cleanup: server pid ${server.pid} exited ${server.exitCode ?? server.signalCode}, browsers closed, temp removed ${!fs.existsSync(tmp)}`);
}
const failedCount = checks.filter((c) => !c.ok).length;
console.log(`${checks.length - failedCount}/${checks.length} checks passed`);
process.exit(failedCount ? 1 : 0);
