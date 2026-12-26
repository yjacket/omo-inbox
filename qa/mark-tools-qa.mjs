/* Real-browser QA for the 표시하기 drawing tools (web/board.js + web/proposal.html): 네모, 동그라미, 화살표, 번호, 글자,
 * 되돌리기 and 지우기 in the viewer, the draft, the send, and what the session gets (feedback message, `inbox show`, the
 * whole-frame picture).
 *
 * Usage: bun qa/mark-tools-qa.mjs [--app <repo>, default the repo] [--port 4411] [--save <dir>, default a new temp dir]
 * Starts <app>/src/server.mjs on a temp OMO_INBOX_HOME, submits two boards owned by a fake session, then drives one
 * Bun.WebView: phone pass (390x844, touch) and desktop pass (1440x900, mouse). Exit 0 only when every check passes.
 * Page code is a fixed function sent with CDP Runtime.callFunctionOn; values travel only as its arguments.
 * The temp dir is deleted at the end; screenshots and the session's pictures stay in the save dir.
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
const PORT = Number(opt("--port", "4411"));
const SAVE = opt("--save", null) ?? fs.mkdtempSync(path.join(os.tmpdir(), "inbox-qa-tools-"));
const POST_HEADERS = { "content-type": "application/json", "x-inbox": "1" };
const LABEL = "흐름 화면";
const SESSION = "qa-tools-session";
const TOL = 0.02;

const checks = [];
function check(name, ok, detail) {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
const near = (a, b) => Math.abs(a - b) <= TOL;
const fmt = (o) => JSON.stringify(o, (_k, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v));

/** Runs in the page: a flow-like frame with two items, A and B, to point at. */
function drawFrame(w, h) {
	const c = document.createElement("canvas");
	c.width = w;
	c.height = h;
	const g = c.getContext("2d");
	g.fillStyle = "#f4f6fa";
	g.fillRect(0, 0, w, h);
	g.strokeStyle = "#1f2a44";
	g.lineWidth = 6;
	g.fillStyle = "#1f2a44";
	g.font = "bold 72px sans-serif";
	for (const [x, label] of [
		[0.12, "A 항목"],
		[0.58, "B 위치"],
	]) {
		g.strokeRect(x * w, 0.35 * h, 0.3 * w, 0.25 * h);
		g.fillText(label, x * w + 60, 0.5 * h);
	}
	return c.toDataURL("image/png");
}

function pngSize(file) {
	const buf = fs.readFileSync(file);
	return { png: buf.readUInt32BE(0) === 0x89504e47, w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), bytes: buf.length };
}

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-qa-tools-"));
	const home = path.join(tmp, "home");
	const srcDir = path.join(tmp, "board");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(srcDir, { recursive: true });
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ v: 1, port: PORT, publicBase: null, pcTailnetIps: [], owner: null }));
	fs.mkdirSync(SAVE, { recursive: true });
	console.log(`app: ${APP}\ntemp: ${tmp}\nport: ${PORT}\nsave: ${SAVE}`);

	const base = `http://127.0.0.1:${PORT}`;
	const view = new Bun.WebView({ width: 1440, height: 900 });
	let server = null;
	const cdp = (method, params) => view.cdp(method, params || {});
	/** Calls fn in the page with plain-data arguments and returns its (awaited) value. */
	const call = async (fn, ...values) => {
		const { result } = await cdp("Runtime.evaluate", { expression: "window" });
		const out = await cdp("Runtime.callFunctionOn", {
			functionDeclaration: fn.toString(),
			objectId: result.objectId,
			arguments: values.map((value) => ({ value })),
			returnByValue: true,
			awaitPromise: true,
		});
		if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text);
		return out.result.value;
	};
	// The page's CSP has no unsafe-eval, so the condition is asked again from here until it holds or the deadline passes.
	const waitFor = async (fn, ms, what) => {
		const t0 = performance.now();
		while (performance.now() - t0 < ms) {
			try {
				if (await call(fn)) return true;
			} catch {
				// a document mid-navigation: ask again
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error(`timeout: ${what}`);
	};
	const settle = () => call(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));
	const touch = (type, points) => cdp("Input.dispatchTouchEvent", { type, touchPoints: points });
	const mouse = (type, x, y, extra = {}) => cdp("Input.dispatchMouseEvent", { type, x, y, ...extra });
	const shots = [];
	const shot = async (name) => {
		const res = await cdp("Page.captureScreenshot", { format: "png" });
		const file = path.join(SAVE, name);
		fs.writeFileSync(file, Buffer.from(res.data, "base64"));
		shots.push(file);
		console.log(`saved ${file}`);
	};
	const rest = () => new Promise((resolve) => setTimeout(resolve, 150));
	const rectOf = (selector) =>
		call((sel) => {
			const r = document.querySelector(sel).getBoundingClientRect();
			return { l: r.left, t: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
		}, selector);
	/** Screen point for a fraction of the viewer's picture. */
	const at = async (fx, fy) => {
		const i = await rectOf("#vImg");
		return { x: i.l + fx * i.w, y: i.t + fy * i.h };
	};
	const marks = () =>
		call(() =>
			window.__vb.marks.map((m) => ({ tool: m.tool || "box", x: m.x, y: m.y, w: m.w, h: m.h, x2: m.x2, y2: m.y2, text: m.text, comment: m.comment })),
		);
	const viewerState = () =>
		call(() => {
			const v = window.__vb.viewer;
			const tools = [...document.querySelectorAll("#vTools [data-tool]")].map((b) => ({ tool: b.dataset.tool, label: b.getAttribute("aria-label"), pressed: b.getAttribute("aria-pressed") }));
			return {
				open: v.open,
				drawing: v.drawing,
				tool: v.tool,
				toolsShown: !document.getElementById("vTools").hidden,
				tools,
				undoDisabled: document.getElementById("vUndo").disabled,
				sheet: !document.getElementById("vSheet").hidden,
				num: document.getElementById("vNum").textContent,
				field: document.getElementById("vNote").placeholder,
				note: document.getElementById("vNote").value,
				focused: document.activeElement && document.activeElement.id,
				selected: v.selected ? v.selected.tool || "box" : null,
				overflow: Math.max(document.documentElement.scrollWidth, document.getElementById("viewer").scrollWidth) - innerWidth,
			};
		});

	// ----- input, by pointer kind -----
	let kind = "touch";
	async function tap(x, y) {
		if (kind === "touch") {
			await touch("touchStart", [{ x, y, id: 0 }]);
			await touch("touchEnd", []);
		} else {
			await mouse("mouseMoved", x, y);
			await mouse("mousePressed", x, y, { button: "left", buttons: 1, clickCount: 1 });
			await mouse("mouseReleased", x, y, { button: "left", buttons: 0, clickCount: 1 });
		}
		await settle();
	}
	async function drag(a, b, steps = 8) {
		if (kind === "touch") {
			await touch("touchStart", [{ x: a.x, y: a.y, id: 0 }]);
			for (let i = 1; i <= steps; i++) await touch("touchMove", [{ x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps, id: 0 }]);
			await rest();
			await touch("touchEnd", []);
		} else {
			await mouse("mouseMoved", a.x, a.y);
			await mouse("mousePressed", a.x, a.y, { button: "left", buttons: 1, clickCount: 1 });
			for (let i = 1; i <= steps; i++) await mouse("mouseMoved", a.x + ((b.x - a.x) * i) / steps, a.y + ((b.y - a.y) * i) / steps, { button: "left", buttons: 1 });
			await mouse("mouseReleased", b.x, b.y, { button: "left", buttons: 0, clickCount: 1 });
		}
		await settle();
	}
	const press = async (selector) => {
		const r = await rectOf(selector);
		await tap(r.cx, r.cy);
	};
	const pick = (tool) => press(`#vTools [data-tool="${tool}"]`);
	const type = async (text) => {
		await cdp("Input.insertText", { text });
		await settle();
	};

	async function submit(title) {
		const identity = {
			product: { key: "local/qa", name: "qa", remote: null },
			feature: { key: "local/qa#main", branch: "main", worktree: srcDir },
			session: { id: SESSION, file: null },
			cwd: srcDir,
		};
		const res = await fetch(`${base}/api/proposals`, { method: "POST", headers: POST_HEADERS, body: JSON.stringify({ cwd: srcDir, srcDir, title, identity }) });
		const body = await res.json();
		if (!body.summary) throw new Error(`submit failed: ${res.status} ${JSON.stringify(body)}`);
		return body.summary.id;
	}
	async function openPage(id, phone) {
		if (phone) {
			await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
			await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
		} else {
			await cdp("Emulation.setTouchEmulationEnabled", { enabled: false });
			await cdp("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		}
		kind = phone ? "touch" : "mouse";
		await view.navigate(`${base}/p/${encodeURIComponent(id)}`);
		await waitFor(() => document.querySelectorAll(".frame canvas").length === 1 && document.querySelector(".frame canvas").width > 0, 40000, "frame sized");
	}
	async function openViewer() {
		await call(() => document.querySelector(".frame").scrollIntoView({ block: "center" }));
		await call(() => new Promise((r) => setTimeout(r, 300)));
		const f = await rectOf(".frame canvas");
		await tap(f.cx, f.t + f.h * 0.9);
		await waitFor(() => window.__vb.viewer.open, 4000, "viewer open");
	}
	// A sent page navigates away, and an evaluate can't be awaited across that, so the arrival is polled from here.
	const waitPath = async (want, ms) => {
		const t0 = performance.now();
		while (performance.now() - t0 < ms) {
			try {
				if ((await call(() => location.pathname)) === want) return true;
			} catch {
				// the old document went away mid-navigation: ask again
			}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return false;
	};
	/** After a send: the stored event, the session's message file, `inbox show` and the pictures. */
	async function received(id, prefix) {
		const stored = await (await fetch(`${base}/api/p/${encodeURIComponent(id)}`)).json();
		const event = (stored.events || []).find((e) => e.type === "feedback");
		const folder = path.join(home, "data", "proposals", id);
		const boxDir = path.join(home, "mailbox", SESSION);
		const file = fs.existsSync(boxDir) ? fs.readdirSync(boxDir).find((name) => name.startsWith(id)) : null;
		const message = file ? JSON.parse(fs.readFileSync(path.join(boxDir, file), "utf8")).text : "";
		const cli = Bun.spawn(["node", path.join(APP, "bin", "inbox.mjs"), "show", id], {
			env: { ...process.env, INBOX_URL: base, OMO_INBOX_HOME: home, INBOX_NO_ENSURE: "1" },
			stdout: "pipe",
			stderr: "pipe",
		});
		const show = await new Response(cli.stdout).text();
		await cli.exited;
		const pictures = [];
		for (const view of (event && event.views) || []) {
			const src = path.join(folder, view.image);
			const dest = path.join(SAVE, `${prefix}-view-${path.basename(view.image)}`);
			fs.copyFileSync(src, dest);
			pictures.push({ ...pngSize(src), saved: dest });
		}
		for (const mark of (event && event.marks) || []) {
			if (mark.crop) fs.copyFileSync(path.join(folder, mark.crop), path.join(SAVE, `${prefix}-crop-${path.basename(mark.crop)}`));
		}
		fs.writeFileSync(path.join(SAVE, `${prefix}-message.txt`), `${message}\n\n--- inbox show ---\n${show}`);
		return { event, message, show, pictures };
	}

	try {
		await view.navigate("about:blank");
		const dataUrl = await call(drawFrame, 1600, 1000);
		fs.writeFileSync(path.join(srcDir, "flow.png"), Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
		fs.writeFileSync(path.join(srcDir, "board.json"), JSON.stringify({ title: "tools qa", sections: [{ title: "화면", cards: [{ title: "흐름", layout: "one", frames: [[LABEL, "flow.png"]] }] }] }));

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
		server = Bun.spawn(["node", path.join(APP, "src", "server.mjs")], { cwd: APP, env: { ...process.env, OMO_INBOX_HOME: home }, stdout: "pipe", stderr: "pipe" });
		await listening;
		const health = await (await fetch(`${base}/api/health`)).json();
		console.log(`server up: ${fmt(health)} (spawned pid ${server.pid})`);
		// Safety: every POST below must hit the server this script started on its temp home, never the live one.
		if (health.port !== PORT || health.pid !== server.pid) throw new Error(`not our server on ${PORT}: ${fmt(health)}, spawned pid ${server.pid}`);
		const phoneId = await submit("tools phone");

		// ===== phone pass: 390x844, touch =====
		await openPage(phoneId, true);
		await openViewer();
		const v0 = await viewerState();
		await press("#vDraw");
		const v1 = await viewerState();
		check(
			"(1) 표시하기 shows the tool row: 네모 picked, then 동그라미 화살표 번호 글자, 되돌리기 off",
			!v0.toolsShown && v1.drawing && v1.toolsShown && v1.tools.map((t) => t.label).join(" ") === "네모 동그라미 화살표 번호 글자" && v1.tools[0].pressed === "true" && v1.undoDisabled && v1.overflow <= 0,
			fmt({ before: v0.toolsShown, after: v1 }),
		);
		await shot("390-tools.png");

		await pick("ellipse");
		await drag(await at(0.12, 0.3), await at(0.44, 0.66));
		await pick("arrow");
		await drag(await at(0.42, 0.48), await at(0.6, 0.48));
		await pick("pin");
		await tap(...Object.values(await at(0.9, 0.2)));
		await pick("text");
		await tap(...Object.values(await at(0.6, 0.75)));
		const vText = await viewerState();
		await type("B 아래로");
		const m1 = await marks();
		const want = [
			{ tool: "ellipse", x: 0.12, y: 0.3, w: 0.32, h: 0.36 },
			{ tool: "arrow", x: 0.42, y: 0.48, x2: 0.6, y2: 0.48 },
			{ tool: "pin", x: 0.9, y: 0.2 },
			{ tool: "text", x: 0.6, y: 0.75, text: "B 아래로" },
		];
		const same = (got, exp) => got && Object.entries(exp).every(([k, v]) => (typeof v === "number" ? near(got[k], v) : got[k] === v));
		check(
			"(2) one finger draws 동그라미 and 화살표 by dragging and places 번호 and 글자 by tapping, each where it was put (+-2%), drawing stays on",
			m1.length === 4 && want.every((exp, i) => same(m1[i], exp)) && vText.drawing,
			fmt(m1),
		);
		check("(3) a new 글자 mark opens its field as 글자 with the cursor in it", vText.selected === "text" && vText.sheet && vText.field === "글자" && vText.focused === "vNote" && vText.num === "4", fmt(vText));

		// select the arrow by tapping its line, and give it a note
		await tap(...Object.values(await at(0.51, 0.48)));
		const vArrow = await viewerState();
		await press("#vNote");
		await type("A를 B로 옮기기");
		const m2 = await marks();
		check("(4) a tap on the arrow selects it; its field is 의견 and the note stays on the mark", vArrow.selected === "arrow" && vArrow.num === "2" && vArrow.field === "의견" && m2[1].comment === "A를 B로 옮기기", fmt({ vArrow, comment: m2[1].comment }));

		// 되돌리기 takes back the newest mark; 지우기 removes the selected one
		await pick("box");
		await drag(await at(0.05, 0.05), await at(0.3, 0.2));
		const afterBox = (await marks()).length;
		await press("#vUndo");
		const afterUndo = await marks();
		await pick("pin");
		await tap(...Object.values(await at(0.1, 0.9)));
		const afterPin = (await marks()).length;
		await press("#vDel");
		const afterDel = await marks();
		const vEnd = await viewerState();
		check(
			"(5) 되돌리기 removes the newest mark, 지우기 removes the selected one; the four others stay",
			afterBox === 5 && afterUndo.length === 4 && afterPin === 5 && afterDel.length === 4 && afterDel.map((m) => m.tool).join() === "ellipse,arrow,pin,text" && !vEnd.undoDisabled,
			fmt({ afterBox, afterUndo: afterUndo.length, afterPin, afterDel: afterDel.map((m) => m.tool) }),
		);
		await tap(...Object.values(await at(0.6, 0.75)));
		await shot("390-viewer-marks.png");
		check("(6) no horizontal overflow at 390 with the tool row and sheet", (await viewerState()).overflow <= 0, String((await viewerState()).overflow));

		await press("#vClose");
		await waitFor(() => !window.__vb.viewer.open, 4000, "viewer closed");
		const list = await call(() => [...document.querySelectorAll("#marks .mark")].map((m) => ({ head: m.querySelector("b").textContent, field: m.querySelector("textarea").placeholder, value: m.querySelector("textarea").value })));
		check(
			"(7) the 표시한 곳 list names each mark's tool, and the 글자 mark's field holds its text",
			list.length === 4 && list[0].head.endsWith("동그라미") && list[1].head.endsWith("화살표") && list[1].value === "A를 B로 옮기기" && list[3].field === "글자" && list[3].value === "B 아래로",
			fmt(list),
		);
		await call(() => document.getElementById("marksCard").scrollIntoView({ block: "start" }));
		await settle();
		await shot("390-list.png");

		// the draft keeps the tools
		await waitFor(() => document.getElementById("draftText").textContent === "저장됨", 10000, "draft saved");
		const draft = (await (await fetch(`${base}/api/p/${encodeURIComponent(phoneId)}`)).json()).draft;
		check("(8) the saved draft keeps each mark's tool and shape", (draft.marks || []).map((m) => m.tool).join() === "ellipse,arrow,pin,text" && draft.marks[1].x2 > 0 && draft.marks[3].text === "B 아래로", fmt(draft.marks));

		// send, then what the session gets
		await call(() => document.getElementById("sendBtn").click());
		const left = await waitPath("/", 30000);
		const got = await received(phoneId, "390");
		const lines = got.message.split("\n");
		check(
			"(9) the feedback message gives each mark's tool and place in percent, the text, the note and a whole-frame picture",
			left &&
				lines.some((l) => /^표시 1 \(흐름 화면\) 동그라미 x 1[12]-4[45]%, y (29|30|31)-6[67]% \| 그림: /.test(l)) &&
				lines.some((l) => /^표시 2 \(흐름 화면\) 화살표 \(4[123]%, 4[789]%\) -> \(6[01]%, 4[789]%\): A를 B로 옮기기 \| 그림: /.test(l)) &&
				lines.some((l) => /^표시 3 \(흐름 화면\) 번호 \((89|90|91)%, (19|20|21)%\)/.test(l)) &&
				lines.some((l) => /^표시 4 \(흐름 화면\) 글자 "B 아래로" \(6[01]%, 7[456]%\)/.test(l)) &&
				lines.some((l) => /^전체 그림 \(흐름 화면, 표시 1, 2, 3, 4\): .+crops\/\d{6}-v1\.png$/.test(l)),
			got.message,
		);
		check(
			"(10) inbox show prints the same lines, and the stored event has tool, where and one view",
			got.show.includes("  표시 2 (흐름 화면) 화살표") && got.show.includes("  전체 그림 (흐름 화면, 표시 1, 2, 3, 4)") && got.event.marks.map((m) => m.tool).join() === "ellipse,arrow,pin,text" && got.event.marks.every((m) => m.where) && got.event.views.length === 1,
			fmt({ marks: got.event.marks.map(({ n, tool, where, text }) => ({ n, tool, where, text })), views: got.event.views }),
		);
		check("(11) the whole-frame picture is a PNG of the frame at 1600 px wide", got.pictures.length === 1 && got.pictures[0].png && got.pictures[0].w === 1600 && got.pictures[0].h === 1000, fmt(got.pictures));

		await openPage(phoneId, true);
		await waitFor(() => document.querySelector("#thread .ev.feedback figcaption"), 15000, "feedback in thread");
		const captions = await call(() => [...document.querySelectorAll("#thread .ev.feedback figcaption")].map((f) => f.textContent));
		check("(12) the conversation shows each mark with its tool", captions.length === 4 && captions[1].includes("화살표") && captions[3].includes('"B 아래로"'), fmt(captions));
		await call(() => document.querySelector("#thread .ev.feedback").scrollIntoView({ block: "start" }));
		await settle();
		await shot("390-thread.png");

		// ===== desktop pass: 1440x900, mouse =====
		const deskId = await submit("tools desktop");
		await openPage(deskId, false);
		await openViewer();
		await press("#vDraw");
		await pick("ellipse");
		await drag(await at(0.14, 0.38), await at(0.4, 0.58));
		await pick("arrow");
		await drag(await at(0.42, 0.48), await at(0.58, 0.48));
		await pick("pin");
		await tap(...Object.values(await at(0.75, 0.3)));
		await pick("text");
		await tap(...Object.values(await at(0.6, 0.72)));
		const dText = await viewerState();
		await pick("box");
		await drag(await at(0.58, 0.33), await at(0.9, 0.62));
		const dMarks = await marks();
		check(
			"(13) PC: the mouse draws 동그라미, 화살표, 네모 and places 번호 and 글자; a new 글자 mark takes the keyboard",
			dMarks.map((m) => m.tool).join() === "ellipse,arrow,pin,text,box" && dText.focused === "vNote" && dText.field === "글자",
			fmt({ tools: dMarks.map((m) => m.tool), dText }),
		);
		// an empty 글자 mark stops the send
		await call(() => document.getElementById("vClose").click());
		await waitFor(() => !window.__vb.viewer.open, 4000, "viewer closed");
		await call(() => document.getElementById("sendBtn").click());
		await settle();
		const stopped = await call(() => ({ status: document.getElementById("status").textContent, path: location.pathname, focused: document.activeElement && document.activeElement.getAttribute("aria-label") }));
		check("(14) a 글자 mark without text stops the send with 글자 칸이 비어 있습니다. and moves to its field", stopped.status === "글자 칸이 비어 있습니다." && stopped.path.startsWith("/p/") && stopped.focused === "글자", fmt(stopped));
		await type("여기로");
		await openViewer();
		await press("#vDraw");
		await shot("1440-viewer-marks.png");
		await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
		await waitFor(() => !window.__vb.viewer.open, 4000, "viewer closed by Esc");
		await call(() => document.getElementById("marksCard").scrollIntoView({ block: "start" }));
		await settle();
		await shot("1440-list.png");
		await call(() => document.getElementById("sendBtn").click());
		const deskLeft = await waitPath("/", 30000);
		const deskGot = await received(deskId, "1440");
		check(
			"(15) PC send: five marks with their tools reach the session with one whole-frame picture",
			deskLeft && deskGot.event.marks.map((m) => m.tool).join() === "ellipse,arrow,pin,text,box" && deskGot.event.marks[3].text === "여기로" && deskGot.pictures.length === 1 && deskGot.message.includes("전체 그림 (흐름 화면, 표시 1, 2, 3, 4, 5)"),
			deskGot.message,
		);
		console.log(`screenshots: ${shots.join(", ")}`);
	} finally {
		let serverNote = "no server";
		if (server) {
			server.kill();
			await server.exited;
			serverNote = `server pid ${server.pid} stopped`;
		}
		view.close();
		fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		console.log(`cleanup: ${serverNote}; browser closed; deleted ${tmp} (still exists: ${fs.existsSync(tmp)})`);
	}
}

try {
	await main();
} catch (error) {
	check("run completed", false, error && error.stack ? error.stack : String(error));
}
const failed = checks.filter((c) => !c.ok).length;
console.log(`${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
