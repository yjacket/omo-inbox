import fs from "node:fs";
import path from "node:path";
import { ASK_BACK_RE, DISAGREE_RE, decide, ownerLatency } from "./followup.mjs";
import { reserveFollowup } from "./followup-log.mjs";
import { DEFAULT_POLICY, tzOffsetMin } from "./org/policy.mjs";
import { orgHome } from "./org/paths.mjs";

const atMs = (value) => typeof value === "number" ? value : Date.parse(value);

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
	} catch {
		return fallback;
	}
}

function readLines(file) {
	try {
		return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
	} catch {
		return [];
	}
}

export function createFollowupSweep({
	home, threads, store, views, live = () => false, loadPolicy = () => DEFAULT_POLICY, switchLookup = () => ({ rewrite: { on: true }, autoProceed: { on: true } }),
	loadRoutine = () => null, nowMs = Date.now, orgHomeDir, lockWait = {},
} = {}) {
	const ownerHome = orgHomeDir ?? orgHome(process.env, undefined, home);
	const sharedLog = path.join(ownerHome, "office", "owner", "followups.jsonl");
	const boardFile = path.join(home, "data", "board-followups.json");
	const boardEvents = (id) => store.get(id).events;

	function targets() {
		const out = [];
		for (const row of threads.list()) {
			if (row.hidden || row.session === "_notices" || !live(row.session)) continue;
			const view = threads.getThread(row.session);
			// An item view has no seq; its `item` event's seq tells whether a thread read covered it.
			const seqOf = new Map(view.events.filter((event) => event.type === "item").map((event) => [event.itemId, event.seq]));
			for (const item of view.items) {
				if (item.status !== "open") continue;
				item.seq = seqOf.get(item.itemId);
				if (item.kind === "question") out.push({ ...item, id: item.itemId, session: row.session });
				else if (["turn", "blocked", "done"].includes(item.kind) && item.next?.state === "ask") {
					out.push({ ...item, id: item.itemId, kind: "final-ask", session: row.session });
				}
			}
		}
		for (const board of store.waitingOnOwner?.() ?? []) {
			const summary = store.get(board.id).summary;
			if (summary.kind !== "decision" || threads.list().find((row) => row.session === board.owner)?.hidden || !live(board.owner)) continue;
			out.push({ ...board, kind: "board", session: board.owner, text: board.title, pushedAt: board.since });
		}
		return out;
	}

	function events() {
		const rows = [];
		for (const row of threads.list()) {
			if (row.hidden || row.session === "_notices") continue;
			for (const event of threads.getThread(row.session).events) {
				if (event.type === "activity" && event.cause !== "owner") continue;
				if (!["read", "answer", "activity"].includes(event.type)) continue;
				rows.push({
					...event,
					kind: event.type,
					session: row.session,
					target: event.itemId ?? row.session,
					text: event.text ?? event.payload?.text ?? "",
				});
			}
		}
		// Every Review, not only the waiting ones: answering another Review is acting elsewhere.
		for (const board of store.list({ status: "all" })) {
			for (const event of boardEvents(board.id)) {
				if (event.type === "feedback") rows.push({ ...event, kind: "feedback", target: board.id });
			}
			const viewed = views?.lastViewed?.(board.id);
			if (viewed) rows.push({ kind: "view", target: board.id, at: viewed });
		}
		return rows;
	}

	function latency() {
		const samples = [];
		for (const row of threads.list()) {
			if (row.hidden || row.session === "_notices") continue;
			for (const item of threads.getThread(row.session).items) {
				if (item.kind !== "question") continue;
				for (const answer of item.answers ?? []) {
					samples.push({ pushedAt: atMs(item.pushedAt ?? item.createdAt), answeredAt: atMs(answer.at) });
				}
			}
		}
		for (const board of store.list({ status: "all" })) {
			if (board.kind !== "decision") continue;
			const history = boardEvents(board.id);
			const pushed = history.findLast((event) => ["submitted", "revised"].includes(event.type));
			const answer = history.find((event) => event.type === "feedback" && pushed && event.seq > pushed.seq);
			if (pushed && answer) samples.push({ pushedAt: atMs(pushed.at), answeredAt: atMs(answer.at) });
		}
		return ownerLatency(samples.sort((a, b) => a.answeredAt - b.answeredAt).slice(-60));
	}

	function tick() {
		const now = nowMs();
		const policy = loadPolicy() ?? DEFAULT_POLICY;
		const routine = loadRoutine();
		const lines = readLines(sharedLog);
		const records = readJson(boardFile, { v: 1, boards: {} });
		const ownerEvents = events();
		const latencyMin = latency();
		const actions = [];
		for (const target of targets()) {
			if (!switchLookup(target.session, policy).rewrite.on) continue;
			const pushedAt = atMs(target.pushedAt ?? target.createdAt);
			if (!Number.isFinite(pushedAt)) continue;
			const prior = target.kind === "board" ? (records.boards?.[target.id] ?? []) : (() => {
				const history = [...(target.followups ?? [])];
				const seen = new Set([target.id]);
				let id = target.meta?.restates;
				for (let hops = 0; id && hops < 10 && !seen.has(id); hops++) {
					seen.add(id);
					const previous = threads.getItem(id);
					if (!previous) break;
					history.push(...(previous.followups ?? []));
					id = previous.meta?.restates;
				}
				return history;
			})();
			const relevant = ownerEvents.filter((event) => atMs(event.at) > pushedAt);
			if (target.kind === "board" && relevant.some((event) => event.kind === "feedback" && event.target === target.id)) continue;
			const text = relevant.filter((event) => event.session === target.session && event.kind === "answer").map((event) => event.text).join("\n");
			// A read that covered the item is a view even before its push: the card was on screen. A Review view counts only after its
			// last submit or revise, so a look at an older revision is not a look at this one.
			const ownView = target.kind !== "board" && ownerEvents.findLast((event) => event.kind === "read" && event.session === target.session && (event.readSeq ?? 0) >= (target.seq ?? 0));
			const boardView = target.kind === "board" ? atMs(views?.lastViewed?.(target.id)) : NaN;
			const viewedAt = target.kind === "board" ? (boardView >= pushedAt ? boardView : null) : ownView ? atMs(ownView.at) : null;
			const elsewhereAt = relevant.filter((event) =>
				(event.session !== target.session || event.target !== target.id) &&
				["answer", "feedback", "activity", "read", "view"].includes(event.kind),
			).map((event) => atMs(event.at)).sort((a, b) => a - b)[0];
			const questionsText = target.raw?.request?.questions?.map((question) => [question?.header, question?.question].filter(Boolean).join(": ")).join("\n");
			const ownText = target.kind === "question" ? questionsText : target.kind === "final-ask" ? target.raw?.final ?? target.raw?.text : target.title;
			const result = decide({
				...target,
				pushedAt,
				viewedAt: Number.isFinite(viewedAt) ? viewedAt : null,
				elsewhereAt: Number.isFinite(elsewhereAt) ? elsewhereAt : null,
				askedWhat: ASK_BACK_RE.test(text),
				saidDisagree: DISAGREE_RE.test(text),
				long: String(ownText ?? "").length > 600,
				open: target.kind === "question",
				askedAt: atMs(target.raw?.request?.askedAt ?? target.createdAt),
				timeoutMs: target.raw?.request?.timeoutMs ?? target.raw?.timeoutMs,
				followupTimes: prior.map((entry) => entry.at),
				usedForms: prior.map((entry) => entry.form),
			}, { nowMs: now, latencyMin, policy, routine, logLines: lines });
			if (result.action !== "followup") continue;
			const record = { at: new Date(now).toISOString(), why: result.why, guess: result.guess, form: result.form, reason: result.reason };
			if (!reserveFollowup(sharedLog, { at: record.at, source: "inbox", target: target.id }, {
				max: policy.nudge.maxPerDay, nowMs: now, tzOffsetMin: tzOffsetMin(policy.tz), ...lockWait,
			})) continue;
			const tier = target.kind === "question" ? "card" : "session";
			const action = {
				targetId: target.id, kind: target.kind, session: target.session, tier,
				why: result.why, guess: result.guess, form: result.form, reason: result.reason,
			};
			// A Review's follow-ups live beside its proposal; an item's (a question or a final) on the item.
			if (target.kind === "board") {
				records.boards[target.id] = [...(records.boards[target.id] ?? []), record];
				fs.mkdirSync(path.dirname(boardFile), { recursive: true });
				const temp = `${boardFile}.${process.pid}.tmp`;
				fs.writeFileSync(temp, JSON.stringify(records));
				fs.renameSync(temp, boardFile);
			} else {
				threads.addFollowup(target.id, { ...result, tier });
			}
			lines.push(JSON.stringify({ at: record.at, source: "inbox", target: target.id }));
			actions.push(action);
		}
		return actions;
	}

	return { targets, events, latency, tick };
}
