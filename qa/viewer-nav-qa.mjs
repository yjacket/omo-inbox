/* Real-browser QA for stepping between pictures in the omo-inbox frame viewer (web/board.js + web/proposal.html, issue #62):
 * the 이전/다음 buttons, the ← → keys, a one-finger swipe, the `n / total` place, stopping at both ends, 표시하기 kept on,
 * and a mark made on one picture still there (and saved) after stepping away and back. The .mmd diagram is one of the steps.
 * A last pass goes through a proxy on port+1 that holds b.png or flow.mmd until released: a picture still loading when it is
 * stepped to gets its real size once it arrives, and a diagram rendered while the viewer is open becomes one more step.
 *
 * Usage: bun qa/viewer-nav-qa.mjs [--app <repo>, default the repo] [--port 4412] [--save <dir>, default a new temp dir]
 * Starts <app>/src/server.mjs on a temp home (HOME, USERPROFILE, APPDATA, LOCALAPPDATA and OMO_INBOX_HOME all inside it,
 * OMO_/SENPI_/PI_/HERDR_ variables dropped), submits a board with two PNG frames and one .mmd frame, then drives one
 * Bun.WebView: phone pass (390x844, touch) and desktop pass (1440x900, mouse and keys). Exit 0 only when every check passes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (flag, fallback) => {
	const i = args.indexOf(flag);
	return i === -1 ? fallback : args[i + 1];
};
const APP = path.resolve(opt("--app", path.join(path.dirname(fileURLToPath(import.meta.url)), "..")));
const PORT = Number(opt("--port", "4412"));
const SAVE = opt("--save", null) ?? fs.mkdtempSync(path.join(os.tmpdir(), "inbox-qa-nav-"));
const POST_HEADERS = { "content-type": "application/json", "x-inbox": "1" };
const A = "첫 화면";
const B = "둘째 화면";
const M = "흐름 도식";

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
const fmt = (o) => JSON.stringify(o, (_k, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v));

/** Runs in the page: a screenshot-like frame, its header in the given color so each picture is told apart at a glance. */
function drawFrame(w, h, title, hue) {
	const c = document.createElement("canvas");
	c.width = w;
	c.height = h;
	const g = c.getContext("2d");
	g.fillStyle = "#f4f6fa";
	g.fillRect(0, 0, w, h);
	g.fillStyle = `hsl(${hue}, 60%, 40%)`;
	g.fillRect(0, 0, w, 120);
	g.fillStyle = "#fff";
	g.font = "bold 64px sans-serif";
	g.fillText(title, 40, 84);
	for (let i = 0; i < 3; i++) {
		g.fillStyle = "#fff";
		g.fillRect(40 + i * 520, 180, 480, 560);
		g.fillStyle = `hsl(${hue + i * 40}, 65%, 60%)`;
		g.fillRect(60 + i * 520, 200, 440, 180);
	}
	return c.toDataURL("image/png");
}

function cleanEnv(tmp) {
	const env = {};
	for (const [k, v] of Object.entries(process.env)) if (!/^(OMO_|SENPI_|PI_|HERDR_)/i.test(k)) env[k] = v;
	for (const k of ["HOME", "USERPROFILE"]) env[k] = path.join(tmp, "user");
	env.APPDATA = path.join(tmp, "user", "AppData", "Roaming");
	env.LOCALAPPDATA = path.join(tmp, "user", "AppData", "Local");
	env.OMO_INBOX_HOME = path.join(tmp, "home");
	for (const k of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) fs.mkdirSync(env[k], { recursive: true });
	return env;
}

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-qa-nav-"));
	const env = cleanEnv(tmp);
	const home = env.OMO_INBOX_HOME;
	const srcDir = path.join(tmp, "board");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(srcDir, { recursive: true });
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ v: 1, port: PORT, publicBase: null, pcTailnetIps: [], owner: null }));
	console.log(`app: ${APP}\ntemp: ${tmp}\nport: ${PORT}\nsave: ${SAVE}\nHOME=${env.HOME} USERPROFILE=${env.USERPROFILE} APPDATA=${env.APPDATA} LOCALAPPDATA=${env.LOCALAPPDATA} OMO_INBOX_HOME=${home}`);
	if (/[\\/]Users[\\/]/i.test(env.USERPROFILE) && !env.USERPROFILE.startsWith(tmp)) throw new Error("USERPROFILE is not the temp folder");
	fs.mkdirSync(SAVE, { recursive: true });

	const base = `http://127.0.0.1:${PORT}`;
	const view = new Bun.WebView({ width: 1440, height: 900 });
	let server = null;
	let proxy = null;
	const cdp = (method, params) => view.cdp(method, params || {});
	const ev = (expr) => view.evaluate(expr);
	const waitFor = (cond, ms = 15000, what = cond) =>
		ev(
			`new Promise((resolve, reject) => { const t0 = performance.now(); const tick = () => { let ok = false; try { ok = Boolean(${cond}); } catch {} if (ok) resolve(true); else if (performance.now() - t0 > ${ms}) reject(new Error(${JSON.stringify("timeout: " + what)})); else setTimeout(tick, 25); }; tick(); })`,
		);
	const stable = () => ev("new Promise((resolve) => { let last = -1; let n = 0; const f = () => { if (scrollY === last) { if (++n >= 12) return resolve(true); } else { n = 0; last = scrollY; } requestAnimationFrame(f); }; f(); })");
	const settle = () => ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))");
	const touch = (type, points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points });
	const mouse = (type, x, y, extra = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, ...extra });
	const key = async (k, code, vk) => {
		await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk });
		await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
		await settle();
	};
	const right = () => key("ArrowRight", "ArrowRight", 39);
	const left = () => key("ArrowLeft", "ArrowLeft", 37);
	const shots = [];
	const shot = async (name) => {
		const res = await cdp("Page.captureScreenshot", { format: "png" });
		const file = path.join(SAVE, name);
		fs.writeFileSync(file, Buffer.from(res.data, "base64"));
		shots.push(file);
		console.log(`saved ${file}`);
	};
	// What the viewer shows now: the picture, the place, both buttons, 표시하기, the scale and the marks drawn for this picture.
	const S = () =>
		ev(
			"(() => { const v = window.__vb.viewer; const $ = (i) => document.getElementById(i); const vis = (n) => !n.hidden && n.getBoundingClientRect().width > 0; return { open: v.open, label: v.label, pos: vis($('vPos')) ? $('vPos').textContent : null, prev: vis($('vPrev')) ? !$('vPrev').disabled : null, next: vis($('vNext')) ? !$('vNext').disabled : null, drawing: v.drawing, tool: v.tool, scale: v.scale, src: $('vImg').src.slice(-20), light: $('viewer').classList.contains('light'), marks: window.__vb.marks.map((m) => m.frame), here: window.__vb.marks.filter((m) => m.frame === v.label).length }; })()",
		);
	const rectOf = (selector) =>
		ev(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 }; })()`);
	const imgRect = () => rectOf("#vImg");
	const rest = () => new Promise((resolve) => setTimeout(resolve, 150));
	async function tap(x, y) {
		await touch("touchStart", [{ x, y, id: 0 }]);
		await touch("touchEnd", []);
		await settle();
	}
	async function drag(x0, y0, x1, y1, steps = 8) {
		await touch("touchStart", [{ x: x0, y: y0, id: 0 }]);
		for (let i = 1; i <= steps; i++) await touch("touchMove", [{ x: x0 + ((x1 - x0) * i) / steps, y: y0 + ((y1 - y0) * i) / steps, id: 0 }]);
		await rest();
		await touch("touchEnd", []);
		await settle();
	}
	async function pinch(cx, cy, d0, d1, steps = 8) {
		const pts = (d) => [
			{ x: cx - d, y: cy, id: 0 },
			{ x: cx + d, y: cy, id: 1 },
		];
		await touch("touchStart", pts(d0));
		for (let i = 1; i <= steps; i++) await touch("touchMove", pts(d0 + ((d1 - d0) * i) / steps));
		await rest();
		await touch("touchEnd", []);
		await settle();
	}
	async function mouseDrag(x0, y0, x1, y1) {
		await mouse("mouseMoved", x0, y0);
		await mouse("mousePressed", x0, y0, { button: "left", buttons: 1, clickCount: 1 });
		await mouse("mouseMoved", (x0 + x1) / 2, (y0 + y1) / 2, { button: "left", buttons: 1 });
		await mouse("mouseMoved", x1, y1, { button: "left", buttons: 1 });
		await mouse("mouseReleased", x1, y1, { button: "left", buttons: 0, clickCount: 1 });
		await settle();
	}
	async function mouseClick(x, y) {
		await mouse("mouseMoved", x, y);
		await mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: 1 });
		await mouse("mouseReleased", x, y, { button: "left", buttons: 0, clickCount: 1 });
		await settle();
	}

	try {
		await view.navigate("about:blank");
		await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		for (const [file, title, hue] of [["a.png", "First screen", 210], ["b.png", "Second screen", 20]]) {
			const dataUrl = await ev(`(${drawFrame.toString()})(1600, 800, ${JSON.stringify(title)}, ${hue})`);
			fs.writeFileSync(path.join(srcDir, file), Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
		}
		fs.writeFileSync(path.join(srcDir, "flow.mmd"), "flowchart LR\n  A[입력] --> B[검사] --> C[저장]\n");
		fs.writeFileSync(
			path.join(srcDir, "board.json"),
			JSON.stringify({
				title: "viewer nav qa",
				sections: [
					{
						title: "화면",
						cards: [
							{ title: "두 화면", layout: "two", frames: [[A, "a.png"], [B, "b.png"]] },
							{ title: "흐름", layout: "one", diagram: true, frames: [[M, "flow.mmd"]] },
						],
					},
				],
			}),
		);

		const listening = new Promise((resolve, reject) => {
			const signal = AbortSignal.timeout(15000);
			const watcher = fs.watch(home, (_e, file) => {
				if (file === "server.json" && fs.existsSync(path.join(home, "server.json"))) {
					watcher.close();
					resolve();
				}
			});
			signal.addEventListener("abort", () => {
				watcher.close();
				reject(new Error("server.json did not appear"));
			});
		});
		server = Bun.spawn(["node", path.join(APP, "src", "server.mjs")], { cwd: APP, env, stdout: "pipe", stderr: "pipe" });
		await listening;
		const health = await (await fetch(`${base}/api/health`)).json();
		console.log(`server up: ${fmt(health)} (spawned pid ${server.pid})`);
		if (health.port !== PORT || health.pid !== server.pid) throw new Error(`not our server on ${PORT}: ${fmt(health)}, spawned pid ${server.pid}`);
		const created = await fetch(`${base}/api/proposals`, { method: "POST", headers: POST_HEADERS, body: JSON.stringify({ cwd: srcDir, srcDir, title: "viewer nav qa" }) });
		const createdBody = await created.json();
		const id = createdBody.summary && createdBody.summary.id;
		if (!id) throw new Error(`submit failed: ${created.status} ${JSON.stringify(createdBody)}`);
		console.log(`proposal ${id}`);
		const ready = "document.querySelectorAll('.frame canvas').length === 3 && [...document.querySelectorAll('.frame canvas')].every((c) => c.width > 0)";

		// ===== phone pass =====
		await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
		await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
		await view.navigate(`${base}/p/${encodeURIComponent(id)}`);
		await waitFor(ready, 40000, "three frames sized");
		const top = await ev("document.querySelector('.frame').getBoundingClientRect().top + scrollY");
		await ev(`window.scrollTo(0, ${Math.max(0, top - 300)})`);
		await stable();
		const fa = await rectOf(".frame");
		await tap(fa.cx, fa.cy);
		await waitFor("window.__vb.viewer.open", 4000, "viewer open");
		const p1 = await S();
		check("(1) phone: the first picture opens at 1 / 3, 이전 off, 다음 on", p1.label === A && p1.pos === "1 / 3" && p1.prev === false && p1.next === true, fmt(p1));

		// a mark on the first picture with 표시하기 on
		const dr = await rectOf("#vDraw");
		await tap(dr.cx, dr.cy);
		const ia = await imgRect();
		await drag(ia.l + ia.w * 0.3, ia.t + ia.h * 0.4, ia.l + ia.w * 0.6, ia.t + ia.h * 0.8);
		const p2 = await S();
		check("(2) phone: 표시하기 on, a drag on the first picture makes its mark", p2.drawing && p2.marks.length === 1 && p2.marks[0] === A, fmt(p2));
		await shot("nav-390-first-marked.png");

		// 다음 button: second picture, drawing and its tool kept, the mark stays on the first
		const nb = await rectOf("#vNext");
		await tap(nb.cx, nb.cy);
		const p3 = await S();
		check("(3) phone: 다음 shows the second picture at 2 / 3, 표시하기 and 네모 kept, fitted, the first picture's mark kept", p3.label === B && p3.pos === "2 / 3" && p3.prev && p3.next && p3.drawing && p3.tool === "box" && p3.scale === 1 && p3.here === 0 && p3.marks.length === 1 && p3.src.endsWith("b.png"), fmt(p3));
		await shot("nav-390-second.png");

		// with a drag tool drawing, one finger draws instead of swiping
		const ib = await imgRect();
		await drag(ib.l + ib.w * 0.8, ib.t + ib.h * 0.5, ib.l + ib.w * 0.2, ib.t + ib.h * 0.6);
		const p4 = await S();
		check("(4) phone: while 네모 draws, a sideways drag makes a mark and does not step", p4.label === B && p4.marks.length === 2 && p4.here === 1, fmt(p4));

		// drawing off: a swipe left steps to the diagram, the last one
		await tap(dr.cx, dr.cy);
		const st = await rectOf("#vStage");
		await drag(st.cx + 120, st.cy, st.cx - 120, st.cy + 10);
		const p5 = await S();
		check("(5) phone: drawing off, a swipe left steps to the .mmd diagram at 3 / 3, 다음 off", p5.label === M && p5.pos === "3 / 3" && p5.next === false && p5.prev === true && p5.light, fmt(p5));
		await shot("nav-390-diagram-last.png");
		await drag(st.cx + 120, st.cy, st.cx - 120, st.cy);
		const p6 = await S();
		check("(6) phone: a swipe left on the last picture stays there", p6.label === M && p6.pos === "3 / 3", fmt(p6));

		// a short or mostly vertical swipe does nothing
		await drag(st.cx + 25, st.cy, st.cx - 25, st.cy);
		await drag(st.cx, st.cy - 120, st.cx - 70, st.cy + 120);
		const p7 = await S();
		check("(7) phone: a short swipe and a mostly vertical one do not step", p7.label === M, fmt(p7));

		// zoomed in, a sideways drag pans and does not step
		await drag(st.cx - 120, st.cy, st.cx + 120, st.cy);
		const p8a = await S();
		await pinch(st.cx, st.cy, 25, 110);
		const zoomed = await S();
		const iz0 = await imgRect();
		await drag(st.cx + 100, st.cy, st.cx - 100, st.cy);
		const iz1 = await imgRect();
		const p8 = await S();
		check("(8) phone: a swipe right steps back to 2 / 3; zoomed in, a sideways drag pans instead of stepping", p8a.label === B && p8a.pos === "2 / 3" && zoomed.scale > 1.5 && p8.label === B && Math.abs(iz1.l - iz0.l) > 40, fmt({ p8a: p8a.pos, scale: zoomed.scale, left: [iz0.l, iz1.l], label: p8.label }));

		// back to the first with 이전: its mark is drawn again; the draft has both marks saved on the server
		const pb = await rectOf("#vPrev");
		await tap(pb.cx, pb.cy);
		const p9 = await S();
		await waitFor("document.getElementById('draftText') && document.getElementById('draftText').textContent === '저장됨'", 8000, "draft saved").catch(() => {});
		const draftFile = fs.readdirSync(home, { recursive: true }).find((rel) => String(rel).endsWith("draft.json") && String(rel).includes(id));
		const saved = draftFile ? JSON.parse(fs.readFileSync(path.join(home, String(draftFile)), "utf8")) : {};
		const savedFrames = (saved.marks || []).map((m) => m.frame);
		check("(9) phone: 이전 shows the first picture fitted at 1 / 3 with its mark, and draft.json holds both marks", p9.label === A && p9.pos === "1 / 3" && p9.prev === false && p9.scale === 1 && p9.here === 1 && savedFrames.length === 2 && savedFrames.includes(A) && savedFrames.includes(B), fmt({ p9, savedFrames }));
		await shot("nav-390-back-first.png");
		await ev("history.back()");
		await waitFor("!window.__vb.viewer.open", 4000, "closed by back").catch(() => {});
		const pc = await ev("({ open: window.__vb.viewer.open, path: location.pathname })");
		check("(10) phone: one back closes the viewer after stepping (stepping adds no history entries)", !pc.open && pc.path === `/p/${id}`, fmt(pc));

		// ===== desktop pass =====
		await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
		await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		await view.navigate(`${base}/p/${encodeURIComponent(id)}`);
		await waitFor(ready, 40000, "three frames sized (desktop)");
		await waitFor("window.__vb.marks.length === 2", 8000, "draft loaded").catch(() => {});
		const second = await ev("(() => { const f = document.querySelectorAll('.frame')[1]; f.scrollIntoView({ block: 'center' }); return true; })()");
		await stable();
		const fb = await ev("(() => { const r = document.querySelectorAll('.frame')[1].getBoundingClientRect(); return { cx: r.left + r.width / 2, cy: r.top + r.height * 0.25 }; })()");
		await mouseClick(fb.cx, fb.cy);
		await waitFor("window.__vb.viewer.open", 4000, "viewer open (desktop)");
		const d1 = await S();
		check("(11) PC: a click on the second picture opens it at 2 / 3 with both buttons on and its mark from the draft", second && d1.label === B && d1.pos === "2 / 3" && d1.prev && d1.next && d1.here === 1, fmt(d1));
		await shot("nav-1440-second.png");
		await right();
		const d2 = await S();
		await right();
		const d3 = await S();
		check("(12) PC: → steps to the diagram at 3 / 3, → again stays", d2.label === M && d2.pos === "3 / 3" && d3.label === M, fmt({ d2, d3 }));
		await shot("nav-1440-diagram-last.png");
		await left();
		await left();
		await left();
		const d4 = await S();
		check("(13) PC: ← three times stops at the first picture, 1 / 3", d4.label === A && d4.pos === "1 / 3" && d4.prev === false, fmt(d4));

		// a mouse drag at fit with drawing off is no swipe
		const sd = await rectOf("#vStage");
		await mouseDrag(sd.cx + 150, sd.cy, sd.cx - 150, sd.cy);
		const d5 = await S();
		check("(14) PC: a sideways mouse drag does not step", d5.label === A, fmt(d5));

		// the arrows move the caret while typing in the mark's field
		await ev("document.getElementById('vDraw').click()");
		const ia2 = await imgRect();
		await mouseDrag(ia2.l + ia2.w * 0.62, ia2.t + ia2.h * 0.2, ia2.l + ia2.w * 0.85, ia2.t + ia2.h * 0.45);
		const fo = await ev("document.activeElement && document.activeElement.id");
		await cdp("Input.insertText", { text: "여기 버튼" });
		await left();
		await right();
		const d6 = await S();
		check("(15) PC: with the mark's field focused, ← and → stay on the picture", fo === "vNote" && d6.label === A && d6.here === 2, fmt({ fo, d6 }));
		await shot("nav-1440-first-typing.png");

		// the 다음 button by mouse, then Esc
		await ev("document.getElementById('viewer').focus()");
		const nd = await rectOf("#vNext");
		await mouseClick(nd.cx, nd.cy);
		const d7 = await S();
		check("(16) PC: 다음 by mouse steps to 2 / 3 with 표시하기 still on", d7.label === B && d7.pos === "2 / 3" && d7.drawing, fmt(d7));
		await key("Escape", "Escape", 27);
		const d8 = await ev("({ open: window.__vb.viewer.open, marks: window.__vb.marks.length })");
		check("(17) PC: Esc closes the viewer after stepping, all three marks kept", !d8.open && d8.marks === 3, fmt(d8));
		// leaving with an unsaved draft would ask first
		await waitFor("document.getElementById('draftText').textContent === '저장됨'", 8000, "draft saved before leaving");

		// ===== late loading, through a proxy that holds a chosen file until this script releases it =====
		const gates = new Map();
		const hold = (name) => {
			let release;
			const held = new Promise((resolve) => {
				release = resolve;
			});
			gates.set(name, { held, release });
		};
		proxy = Bun.serve({
			port: PORT + 1,
			hostname: "127.0.0.1",
			idleTimeout: 60,
			async fetch(req) {
				const u = new URL(req.url);
				for (const [name, gate] of gates) if (u.pathname.endsWith(name)) await gate.held;
				const headers = new Headers(req.headers);
				headers.delete("host");
				const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
				const res = await fetch(`${base}${u.pathname}${u.search}`, { method: req.method, headers, body });
				const out = new Headers(res.headers);
				out.delete("content-encoding");
				out.delete("content-length");
				return new Response(res.body, { status: res.status, headers: out });
			},
		});
		const late = `http://127.0.0.1:${PORT + 1}/p/${encodeURIComponent(id)}`;
		const openFrame = async (i) => {
			const r = await ev(`(() => { const f = document.querySelectorAll('.frame')[${i}]; f.scrollIntoView({ block: 'center' }); const c = f.querySelector('canvas').getBoundingClientRect(); return { cx: c.left + c.width / 2, cy: c.top + c.height / 2 }; })()`);
			await mouseClick(r.cx, r.cy);
			await waitFor("window.__vb.viewer.open", 4000, `viewer open on frame ${i}`);
		};

		hold("b.png");
		await view.navigate(late);
		await waitFor("document.querySelectorAll('.frame img')[0].naturalWidth > 0 && document.querySelectorAll('.frame canvas')[0].width > 0", 40000, "first picture loaded through the proxy");
		await openFrame(0);
		await ev("document.getElementById('vNext').click()");
		await settle();
		const l0 = await S();
		const bLoading = await ev("document.querySelectorAll('.frame img')[1].naturalWidth");
		gates.get("b.png").release();
		await waitFor("document.getElementById('vImg').naturalWidth > 0 && document.querySelectorAll('.frame img')[1].naturalWidth > 0", 15000, "b.png arrived");
		await settle();
		const lr = await imgRect();
		check("(18) a picture still loading when stepped to gets its real 2:1 size once it arrives", l0.label === B && bLoading === 0 && Math.abs(lr.w / lr.h - 2) < 0.05, fmt({ label: l0.label, bLoading, w: lr.w, h: lr.h }));
		await shot("nav-1440-late-picture.png");
		await key("Escape", "Escape", 27);

		gates.clear();
		// flow.mmd was fetched through the proxy above; a cached copy would skip the gate
		await cdp("Network.enable");
		await cdp("Network.setCacheDisabled", { cacheDisabled: true });
		hold("flow.mmd");
		await view.navigate("about:blank");
		await view.navigate(late);
		await waitFor("document.querySelectorAll('.frame canvas').length === 2 && [...document.querySelectorAll('.frame img')].every((i) => i.naturalWidth > 0)", 40000, "both pictures loaded, diagram held");
		await openFrame(1);
		const m0 = await S();
		gates.get("flow.mmd").release();
		await waitFor("document.querySelectorAll('.frame canvas').length === 3", 40000, "diagram rendered");
		await settle();
		const m1 = await S();
		check("(19) a diagram rendered while the viewer is open becomes the next step: 2 / 2 turns into 2 / 3 with 다음 on", m0.label === B && m0.pos === "2 / 2" && m0.next === false && m1.pos === "2 / 3" && m1.next === true, fmt({ before: m0.pos, after: m1.pos, next: m1.next }));
		await ev("document.getElementById('vNext').click()");
		await settle();
		const m2 = await S();
		check("(19) 다음 then shows the late diagram at 3 / 3", m2.label === M && m2.pos === "3 / 3", fmt(m2));
		await key("Escape", "Escape", 27);
	} finally {
		let serverNote = "no server";
		if (server) {
			server.kill();
			await server.exited;
			serverNote = `server pid ${server.pid} stopped (exit ${server.exitCode ?? server.signalCode})`;
		}
		if (proxy) proxy.stop(true);
		await view.close();
		fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		console.log(`cleanup: ${serverNote}; browser closed; deleted ${tmp} (still exists: ${fs.existsSync(tmp)})`);
	}
	console.log(`screenshots:\n${shots.join("\n")}`);
}

try {
	await main();
} catch (error) {
	check("run completed", false, error && error.stack ? error.stack : String(error));
}
const failed = checks.filter((c) => !c.ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
