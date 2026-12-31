#!/usr/bin/env bun
// Real check of follow-ups (README "Follow-ups", "Board wake") in an isolated home with a fake model:
//   Final that asks: a live interactive omo session (in an isolated hc core) ends a turn with a question, and the owner
//   reads the thread without answering. The server writes a follow-up; the extension rewrites the card with the summary
//   model (its request carries the owner's preferences and the reason); the phone gets one "🙋 다시 정리했어요" push whose
//   body starts with the reason; the card shows the reason, 주의 and 대안; the session is told to restate the decision and
//   answers with a restated final.
//   Review default: an owner-only default is refused with exit 2; a plain one is stored, has no proceed time until shown,
//   and a page view sets it to the view time plus 60 minutes; the Review page shows the line.
// The follow-up waits on the real rules: 5 minutes after the read plus one 60 s sweep tick, so a run takes about 8 minutes.
// No console window may open, and the owner's Run values and 4387/4388 listeners must be unchanged.
// Usage: bun qa/followup-e2e-qa.mjs [--evidence <dir>]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { watchConsoleWindows } from "./console-windows.mjs";

const repo = path.resolve(import.meta.dir, "..");
const { values } = parseArgs({ options: { evidence: { type: "string" } } });
const evidence = path.resolve(values.evidence ?? path.join(repo, ".omo", "followup-e2e"));
const profile = process.env.USERPROFILE;
const runKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const token = "followup-e2e-7k2";
const checks = [];
const check = (name, ok, detail = "") => {
	checks.push({ name, ok });
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
};

async function output(argv, options = {}) {
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, ...options });
	const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}
const json = (text) => {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
};
// A view whose layout is exactly `width` CSS pixels wide (the window has a minimum width, so the viewport is emulated).
async function viewAt(width, url) {
	const view = new Bun.WebView({ width: Math.max(width, 800), height: 900 });
	// CDP needs a page session first; the emulation then holds for the next navigation.
	await view.navigate("about:blank");
	await view.cdp("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: width < 720 });
	await view.navigate(url);
	return view;
}

// Saves a screenshot after checking that both the layout and the image are `width` pixels wide.
async function capture(view, width, name) {
	const inner = await view.evaluate("innerWidth");
	const png = new Uint8Array(await (await view.screenshot()).arrayBuffer());
	const pngWidth = new DataView(png.buffer).getUint32(16);
	check(`${name} is ${width} px wide (layout ${inner}, image ${pngWidth})`, inner === width && pngWidth === width);
	await Bun.write(path.join(evidence, name), png);
}

async function until(name, probe, { timeoutMs = 90000, everyMs = 1000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value) return value;
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
		await Bun.sleep(everyMs);
	}
}
async function freePort() {
	const probe = net.createServer();
	await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const { port } = probe.address();
	await new Promise((resolve) => probe.close(resolve));
	return port;
}

const hcExe = Bun.which("hc");
const nodeExe = Bun.which("node");
const omoExe = Bun.which("omo");
assert(hcExe && nodeExe && omoExe, "Requires hc, node and omo on PATH");

const root = path.join(process.env.SystemRoot ?? "C:\\Windows", "Temp", `followup-e2e-${randomUUID()}`);
assert(!root.toLowerCase().startsWith(profile.toLowerCase()), "Refusing a run root under the real user profile");
const agent = path.join(root, "agent");
const paths = {
	HOME: path.join(root, "user"), USERPROFILE: path.join(root, "user"), APPDATA: path.join(root, "roaming"),
	LOCALAPPDATA: path.join(root, "local"), TEMP: path.join(root, "tmp"), TMP: path.join(root, "tmp"),
	OMO_INBOX_HOME: path.join(root, "inbox"), OMO_ORG_HOME: path.join(root, "org"),
	OMO_CODING_AGENT_DIR: agent, PI_CODING_AGENT_DIR: agent, SENPI_CODING_AGENT_DIR: agent,
};
console.log("Isolation paths:");
for (const [key, value] of Object.entries(paths)) {
	assert(!value.toLowerCase().startsWith(profile.toLowerCase()));
	console.log(`  ${key}=${value}`);
}
for (const dir of [...Object.values(paths), path.join(root, "hc-state"), path.join(root, "hc-config"), path.join(root, "hc-runtime")]) fs.mkdirSync(dir, { recursive: true });
const system = Object.fromEntries(["PATH", "SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATHEXT", "OS"]
	.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
const sink = path.join(root, "push-sink.jsonl");
const env = { ...system, ...paths, DO_NOT_TRACK: "1", INBOX_PUSH_SINK: sink };
const hcEnv = { ...env, HC_SESSION: `qafollowup${randomUUID().slice(0, 6)}`, XDG_STATE_HOME: path.join(root, "hc-state"), XDG_CONFIG_HOME: path.join(root, "hc-config"), XDG_RUNTIME_DIR: path.join(root, "hc-runtime") };
const ownerEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(HC_|HERDR_|OMO_|SENPI_|PI_|INBOX_)/i.test(key)));

async function realState() {
	const run = await output(["reg.exe", "query", runKey]);
	const listeners = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		"Get-NetTCPConnection -LocalPort 4387,4388 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.LocalPort,$_.OwningProcess }"]);
	const hc = json((await output([hcExe, "--json", "server", "status"], { env: ownerEnv })).stdout);
	const state = {
		run: run.stdout.split(/\r?\n/).filter((line) => /omo-(inbox|health)/.test(line)).map((line) => line.trim()).sort(),
		listeners: listeners.stdout.split(/\r?\n/).filter(Boolean).sort(),
		hcCore: hc?.core?.id ?? null,
	};
	assert(state.run.length && state.listeners.length, `Could not record the real state: ${JSON.stringify(state)}`);
	return state;
}

// The fake model: session turns carry tools; the extension's summary and follow-up requests do not.
const INITIAL = "배포 방식을 정해야 합니다. A안은 지금 바로 모두에게 배포하고, B안은 일부 사용자에게 먼저 배포합니다. 권장: A안, 가장 빠릅니다. A안과 B안 중 어느 쪽으로 할까요?";
const RESTATED = "다시 정리한 결정입니다. 결론: B안(일부에게 먼저 배포)을 권합니다. 문제가 보이면 바로 되돌릴 수 있어 '배포는 원복 가능하게' 원칙에 맞습니다. A안과 B안 중 어느 쪽으로 할까요?";
const SUMMARY = { kind: "question", headline: "배포 방식을 A안과 B안 중 골라 주세요", context: "시험 제품의 배포 방식을 정하는 중", body: "A안은 바로 모두에게 배포하고 B안은 일부 사용자에게 먼저 배포합니다.", ask: "A안과 B안 중 어느 쪽으로 할까요? 권장: A안, 가장 빠름", options: [], ifNoAnswer: null, terms: [], title: "배포 방식 결정" };
const FOLLOWUP = { ...SUMMARY, headline: "결론: 되돌리기 쉬운 B안을 권합니다", body: "A안은 한 번에 모두에게 배포하고, B안은 일부에게 먼저 배포해 문제가 보이면 바로 멈출 수 있습니다.", ask: "A안과 B안 중 어느 쪽으로 할까요? 권장: B안, 되돌리기 쉬움", conflict: "A안은 '배포는 원복 가능하게' 원칙을 해칩니다", alternative: "B안: 일부에게 먼저 배포해 바로 되돌릴 수 있게" };
const seen = { followupRequests: [], demands: [], sessionTurns: 0, turns: [] };
function stream(content) {
	const chunk = (part, finish = null) => ({ id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fake-1", choices: [{ index: 0, delta: part, finish_reason: finish }] });
	return new Response([chunk({ role: "assistant" }), chunk({ content }), chunk({}, "stop")].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } });
}
const textOf = (message) => typeof message?.content === "string" ? message.content : (message?.content ?? []).map((part) => part.text ?? "").join("");
const model = Bun.serve({
	hostname: "127.0.0.1", port: 0,
	async fetch(request) {
		if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response("refused", { status: 403 });
		const body = await request.json();
		const users = body.messages.filter((message) => message.role === "user").map(textOf);
		const system = body.messages.filter((message) => message.role === "system" || message.role === "developer").map(textOf).join("\n");
		if (Array.isArray(body.tools) && body.tools.length) {
			seen.sessionTurns += 1;
			// Everything after the model's last answer is this turn's input, whatever role the engine gives it.
			const lastAnswer = body.messages.findLastIndex((message) => message.role === "assistant");
			const input = body.messages.slice(lastAnswer + 1);
			seen.turns.push(input.map((message) => `${message.role}: ${textOf(message).slice(0, 300)}`).join("\n"));
			const latest = input.map(textOf).join("\n");
			if (latest.includes("[omo-inbox] 다시 정리할 결정")) {
				seen.demands.push(latest);
				return stream(RESTATED);
			}
			return stream(users.some((text) => text.includes(token)) && seen.sessionTurns === 1 ? INITIAL : "확인했습니다.");
		}
		const user = users.join("\n");
		if (user.includes("다시 정리하는 이유:")) {
			seen.followupRequests.push({ system, user });
			return stream(JSON.stringify(FOLLOWUP));
		}
		if (user.includes("요약할 원문:") || user.includes("이번 작업 구간")) return stream(JSON.stringify(SUMMARY));
		return stream("확인했습니다.");
	},
});

const inbox = paths.OMO_INBOX_HOME;
const org = paths.OMO_ORG_HOME;
const work = path.join(root, "work");
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const api = async (method, route, body) => {
	const response = await fetch(`${base}${route}`, { method, headers: { "content-type": "application/json", "x-inbox": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
	return { status: response.status, body: json(await response.text()) };
};
const cli = (...args) => output([nodeExe, path.join(repo, "bin", "inbox.mjs"), ...args], { env });
const kst = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(11, 16);
const realProfile = json(fs.readFileSync(path.join(profile, ".omo-org", "office", "owner", "profile.json"), "utf8"));
assert(realProfile?.preferences?.length, "the owner's profile has no preferences to check against");

const before = await realState();
const consoleWatch = await watchConsoleWindows();
let hcStarted = false;
let serverPid = null;
try {
	fs.mkdirSync(evidence, { recursive: true });
	fs.mkdirSync(work, { recursive: true });
	fs.writeFileSync(path.join(work, "AGENTS.md"), "# QA work\n");
	fs.writeFileSync(path.join(inbox, "config.json"), JSON.stringify({ v: 1, port, summary: { enabled: true, models: ["fake/fake-1"] } }));
	fs.mkdirSync(path.join(inbox, "push"), { recursive: true });
	fs.writeFileSync(path.join(inbox, "push", "subscriptions.json"), JSON.stringify([{ endpoint: "https://push.invalid/qa-phone", keys: { p256dh: "qa", auth: "qa" } }]));
	// Quiet hours far from now, so the follow-up rules can act during the run.
	const now = Date.now();
	fs.mkdirSync(path.join(org, "office", "owner"), { recursive: true });
	fs.writeFileSync(path.join(org, "policy.json"), JSON.stringify({ nudge: { quiet: { from: kst(now + 6 * 3600000), to: kst(now + 7 * 3600000) } } }));
	fs.writeFileSync(path.join(org, "office", "owner", "profile.json"), JSON.stringify(realProfile));
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { fake: {
		baseUrl: `http://127.0.0.1:${model.port}/v1`, api: "openai-completions", apiKey: "x",
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: false }, models: [{ id: "fake-1", contextWindow: 200000, maxTokens: 4096 }],
	} } }));
	fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ extensions: [path.join(repo, "extension", "omo-inbox.ts")], retry: { enabled: false } }));
	fs.mkdirSync(path.join(paths.HOME, ".omo"), { recursive: true });
	fs.writeFileSync(path.join(paths.HOME, ".omo", "omo.jsonc"), JSON.stringify({ telemetry: { enabled: false } }));

	// The server starts from the app installed under the inbox home: install this checkout's code there.
	for (const part of ["src", "web", "bin", "extension", "rules", "skill", "package.json"]) fs.cpSync(path.join(repo, part), path.join(inbox, "app", part), { recursive: true });
	const started = await cli("server", "start", "--json");
	const serverFile = path.join(inbox, "server.json");
	serverPid = json(started.stdout)?.pid ?? (fs.existsSync(serverFile) ? json(fs.readFileSync(serverFile, "utf8"))?.pid : null) ?? null;
	check("the isolated inbox server starts on its own port", started.code === 0 && (await api("GET", "/api/health")).body?.ok === true, started.stdout || started.stderr);

	const core = json((await output([hcExe, "--json", "server", "start"], { env: hcEnv })).stdout);
	hcStarted = Boolean(core?.core?.id);
	check("an isolated hc core starts, apart from the owner's", hcStarted && core.core.id !== before.hcCore);
	const ran = json((await output([hcExe, "--json", "run", "--bg", "--no-parent", "--no-notify", "--outlive-parent", "--rm", "--cwd", work,
		"--", omoExe, "--model", "fake/fake-1", `QA 시작 ${token}: 배포 방식을 물어봐 주세요`], { env: hcEnv })).stdout);
	check("an interactive omo session runs in it", typeof ran?.address === "string", JSON.stringify(ran));

	// 1. The session's final asks the owner.
	const found = await until("the final that asks", async () => {
		const list = (await api("GET", "/api/threads")).body;
		for (const row of list?.items ?? []) {
			const view = (await api("GET", `/api/threads/${encodeURIComponent(row.session)}`)).body;
			const item = view?.items?.find((entry) => ["turn", "done"].includes(entry.kind) && entry.status === "open" && entry.next?.state === "ask");
			if (item) return { sid: row.session, item, view };
		}
		return null;
	}, { timeoutMs: 240000, everyMs: 2000 });
	const { sid } = found;
	check("the session's final shows as a final that asks", Boolean(found.item), found.item.itemId);

	// 2. The owner reads it and does not answer.
	const lastSeq = Math.max(...found.view.events.map((event) => event.seq));
	const read = await api("POST", `/api/threads/${encodeURIComponent(sid)}/read`, { seq: lastSeq });
	const readAt = Date.now();
	check("the owner's read is recorded", read.status === 200, JSON.stringify(read.body));
	const itemOf = async () => (await api("GET", `/api/items/${encodeURIComponent(found.item.itemId)}`)).body;
	const followed = await until("the follow-up", async () => {
		const item = await itemOf();
		return item?.followups?.length ? item : null;
	}, { timeoutMs: 9 * 60000, everyMs: 5000 }).catch(async (error) => {
		// Keep what explains a missing follow-up: the item, the thread row and the server's own log.
		const item = await itemOf();
		const row = (await api("GET", "/api/threads")).body?.items?.find((entry) => entry.session === sid);
		const logs = path.join(inbox, "logs");
		const tail = fs.existsSync(logs) ? fs.readdirSync(logs).map((name) => `== ${name}\n${fs.readFileSync(path.join(logs, name), "utf8").split(/\r?\n/).slice(-60).join("\n")}`).join("\n") : "(no logs)";
		fs.writeFileSync(path.join(evidence, "followup-timeout.txt"), JSON.stringify({ item: { status: item?.status, kind: item?.kind, pushedAt: item?.pushedAt, createdAt: item?.createdAt, next: item?.next, followups: item?.followups }, row, readAt: new Date(readAt).toISOString(), lastSeq }, null, 1) + "\n" + tail);
		throw error;
	});
	const [first] = followed.followups;
	check("a follow-up comes after the 5-minute viewed rule, as viewed/split for a short final", first.why === "viewed" && first.form === "split" && Date.parse(first.at) - readAt >= 5 * 60000, JSON.stringify(first));
	check("the reason line is the viewed one", first.reason === "열어 보시고 답하기 어려워 보여서 쉽게 다시 정리했어요", first.reason);

	// The session restates the final: its next final is linked to it and carries the follow-up summary and push.
	const restated = await until("the session's restatement", async () => {
		if (!seen.demands.length) return null;
		const view = (await api("GET", `/api/threads/${encodeURIComponent(sid)}`)).body;
		const entry = view?.items?.find((candidate) => candidate.meta?.restates === found.item.itemId);
		if (!entry?.summary?.followup) return null;
		return (await api("GET", `/api/items/${encodeURIComponent(entry.itemId)}`)).body;
	}, { timeoutMs: 180000, everyMs: 2000 }).catch((error) => {
		const ext = path.join(inbox, "logs", "extension.log");
		fs.writeFileSync(path.join(evidence, "restatement-timeout.txt"), `session turns:\n${seen.turns.join("\n---\n")}\n\nextension log:\n${fs.existsSync(ext) ? fs.readFileSync(ext, "utf8").split(/\r?\n/).slice(-80).join("\n") : "(none)"}`);
		throw error;
	});
	const demand = seen.demands[0];
	fs.writeFileSync(path.join(evidence, "demand.txt"), demand);
	check("the session's request is titled with the card's headline", demand.includes(`[omo-inbox] 다시 정리할 결정: ${SUMMARY.headline} (`), demand.split("\n")[0]);
	check("the session is told to restate it (form, rules, no proceed time)", demand.includes(first.reason) && demand.includes("형태: split") && demand.includes("결론 한 줄 먼저") && demand.includes("진행 시각을 쓰지 마세요"));
	check("the session's next final is linked as the restatement with the follow-up reason", restated.meta?.restates === found.item.itemId && restated.meta?.followup?.reason === first.reason, JSON.stringify(restated.meta));
	const card = restated.summary.summary;
	check("the restatement's card is the follow-up rewrite with 주의 and 대안", restated.summary.followup?.reason === first.reason && card.conflict === FOLLOWUP.conflict && card.alternative === FOLLOWUP.alternative && card.headline === FOLLOWUP.headline, JSON.stringify(card));
	const request = seen.followupRequests[0];
	const preference = realProfile.preferences[0].text;
	const correction = realProfile.corrections?.at(-1)?.text;
	check("the rewrite request carries the reason, the rules and the owner's preferences and corrections", Boolean(request && request.user.includes(`다시 정리하는 이유: ${first.reason}`) && request.system.includes("결론 한 줄 먼저") && request.user.includes(preference.slice(0, 40)) && (!correction || request.user.includes(correction.slice(0, 40)))));

	// After the follow-up the phone gets exactly one push for this thread: the follow-up push for the restatement.
	const sinkLines = () => (fs.existsSync(sink) ? fs.readFileSync(sink, "utf8").split(/\r?\n/).filter(Boolean).map(json) : []).filter((line) => Date.parse(line?.at) >= Date.parse(first.at));
	const pushed = await until("the follow-up push", () => {
		const hits = sinkLines().filter((line) => line?.payload?.itemId === restated.itemId);
		return hits.length ? hits : null;
	}, { timeoutMs: 120000, everyMs: 2000 });
	const payload = pushed[0].payload;
	check("the phone gets one 🙋 다시 정리했어요 push whose body starts with the reason, opening the card only", pushed.length === 1 && payload.title.startsWith("🙋 다시 정리했어요") && payload.body.startsWith(first.reason) && payload.rec === undefined && JSON.stringify(payload.actions) === JSON.stringify([{ action: "open", title: "열기" }]), JSON.stringify(payload));
	// Absence has no event to wait for: watch one turn hold (30 s) plus margin, the window in which a later ordinary push
	// for this thread would replace the follow-up push on its tag (gate finding B12).
	await Bun.sleep(35000);
	const after = sinkLines().filter((line) => line?.payload?.tag === payload.tag);
	check("no ordinary push replaced it on the same tag", after.length === 1, JSON.stringify(after.map((line) => line.payload.title)));
	fs.writeFileSync(path.join(evidence, "push-sink.jsonl"), fs.readFileSync(sink, "utf8"));


	// The card on the phone page, at phone and desktop widths.
	for (const width of [390, 1280]) {
		await using view = await viewAt(width, `${base}/s/${encodeURIComponent(sid)}`);
		const shown = await until(`the card at ${width}px`, async () => {
			// From 720 px the thread page opens in the inbox split view, where the thread is a same-origin iframe.
			const text = await view.evaluate(`[document, ...[...document.querySelectorAll("iframe")].map((frame) => frame.contentDocument).filter(Boolean)].flatMap((doc) => [...doc.querySelectorAll(".reason, .conflict, .alternative")].map((node) => node.textContent)).join("\\n")`);
			return String(text).includes(first.reason) && String(text).includes("주의:") && String(text).includes("대안:") ? text : null;
		}, { timeoutMs: 30000, everyMs: 500 });
		check(`the card shows the reason, 주의 and 대안 at ${width}px`, Boolean(shown));
		await capture(view, width, `thread-${width}.png`);
	}

	// 3. A Review default.
	const boardDir = path.join(work, "board");
	fs.mkdirSync(boardDir, { recursive: true });
	fs.writeFileSync(path.join(boardDir, "board.json"), JSON.stringify({
		title: "README 문구 고치기", sections: [{ title: "화면", cards: [{ title: "문구", frames: [["지금", "screen.svg"]] }] }],
		questions: [{ id: "q1", text: "짧은 문구로 바꿀까요?", options: [{ value: "yes", label: "예" }, { value: "no", label: "아니요" }] }],
	}));
	fs.writeFileSync(path.join(boardDir, "screen.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#eee"/></svg>');
	const submitted = await output([nodeExe, path.join(repo, "bin", "inbox.mjs"), "submit", boardDir, "--title", "README 문구 고치기", "--session", sid], { env, cwd: work });
	const id = submitted.stdout.match(/^id: (\S+)/m)?.[1];
	check("a decision Review is submitted for the live session", submitted.code === 0 && Boolean(id), submitted.stdout || submitted.stderr);
	const refused = await output([nodeExe, path.join(repo, "bin", "inbox.mjs"), "revise", id, boardDir, "--default", "main에 머지하기", "--kind", "merge", "--session", sid], { env, cwd: work });
	check("an owner-only default is refused with exit 2 and the waiting message", refused.code === 2 && /오너만 정합니다/.test(refused.stdout + refused.stderr), `${refused.code} ${refused.stdout} ${refused.stderr}`);
	const plain = await output([nodeExe, path.join(repo, "bin", "inbox.mjs"), "revise", id, boardDir, "--default", "README 문구를 짧게 고치기", "--kind", "plain", "--session", sid], { env, cwd: work });
	check("a plain default is accepted", plain.code === 0, plain.stdout || plain.stderr);
	const waitingOf = async () => (await api("GET", `/api/here?cwd=${encodeURIComponent(work)}&session=${encodeURIComponent(sid)}`)).body?.waiting?.find((entry) => entry.id === id);
	const unseen = await waitingOf();
	check("before it is shown the Review has its default but no proceed time", unseen?.defaultText === "README 문구를 짧게 고치기" && unseen?.proceedAt === null, JSON.stringify(unseen));
	const viewed = await api("POST", `/api/p/${encodeURIComponent(id)}/viewed`, { rev: 2 });
	check("a page view starts nothing: it only offers the time to draw", viewed.body?.proceedAt === null && Boolean(viewed.body?.offer) && (await waitingOf())?.proceedAt === null, JSON.stringify(viewed.body));
	// The browser page itself confirms the default after painting its line; nothing here posts /shown.
	const openedAt = Date.now();
	let stored = null;
	for (const width of [390, 1280]) {
		await using view = await viewAt(width, `${base}/p/${encodeURIComponent(id)}`);
		if (!stored) {
			stored = await until("the page's own confirmation", async () => (await waitingOf())?.proceedAt ?? null, { timeoutMs: 30000, everyMs: 500 });
			const proceedMs = Date.parse(stored);
			check("the page confirms its drawn line and the proceed time is that view plus 60 minutes", proceedMs >= openedAt + 59 * 60000 && proceedMs <= Date.now() + 61 * 60000, stored);
		}
		const at = new Date(stored);
		const hhmm = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
		const line = await until(`the default line at ${width}px`, async () => {
			const text = String(await view.evaluate("[document, ...[...document.querySelectorAll('iframe')].map((frame) => frame.contentDocument).filter(Boolean)].map((doc) => doc.body ? doc.body.innerText : '').join('\\n')"));
			return text.includes(`답이 없으면 ${hhmm}에 README 문구를 짧게 고치기로 진행해요`) ? text : null;
		}, { timeoutMs: 30000, everyMs: 500 });
		check(`the Review page shows the stored proceed time ${hhmm} at ${width}px`, Boolean(line));
		await capture(view, width, `review-${width}.png`);
	}
	check("the wait list carries the same proceed time", (await waitingOf())?.proceedAt === stored);
} finally {
	if (hcStarted) await output([hcExe, "--json", "server", "stop"], { env: hcEnv });
	await cli("server", "stop");
	if (serverPid) await until("the isolated server to exit", async () => !(await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Get-Process -Id ${serverPid} -ErrorAction SilentlyContinue`])).stdout, { timeoutMs: 20000 }).catch(() => null);
	model.stop(true);
	const opened = await consoleWatch.stop();
	check("no console window opened during the run", opened.length === 0, JSON.stringify(opened));
	const after = await realState();
	check("the owner's Run values, 4387/4388 listeners and hc core are unchanged", JSON.stringify(after) === JSON.stringify(before), JSON.stringify({ before, after }).replaceAll(profile, "<USERPROFILE>"));
	const leftovers = await output(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		`$r='${root.replace(/'/g, "''")}'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like "*$r*") } | Select-Object -ExpandProperty ProcessId`]);
	check("no process of this run is left", leftovers.code === 0 && !leftovers.stdout, leftovers.stdout || leftovers.stderr);
	if (!leftovers.stdout) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	else console.log(`Preserving ${root}`);
}
const failedChecks = checks.filter(({ ok }) => !ok).length;
console.log(`${checks.length - failedChecks}/${checks.length} checks passed`);
process.exitCode = failedChecks ? 1 : 0;
