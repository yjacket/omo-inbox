import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBrief, speakable } from "./brief.mjs";
import { createLive, loadKeys } from "./live.mjs";
import { noticeItemInput, validateNotice } from "./notices.mjs";
import { createOrgGit } from "./org-git.mjs";
import { createBrain } from "./org-brain.mjs";
import { createOrgLauncher } from "./org-launch.mjs";
import { createOrgModel } from "./org-model.mjs";
import { renderVoice } from "./org/charter.mjs";
import { createKernel } from "./org/kernel.mjs";
import { orgHome, orgPaths } from "./org/paths.mjs";
import { ORG_PRODUCER } from "./policy.mjs";
import { loadPolicy } from "./org/policy.mjs";
import { decisionEffectLine, displayOptions } from "./org/proposals.mjs";
import { personaModelOptions } from "./org/registry.mjs";
import { runCommand } from "./org/sources.mjs";
import { OrgError, readJson, readJsonl, writeJsonIfChanged } from "./org/store.mjs";

/**
 * The organization and live routes of the inbox server (plan todo 27), and the runtime behind them: the kernel with
 * its launcher, git, model seam and inbox adapters, the live module, the confirm tokens and the tick timer.
 */

// The installed server never runs on fakes: these reach the new modules only from a home other than the default one.
export const QA_HOOKS = ["INBOX_ORG_LAUNCH_SINK", "INBOX_ORG_TAB_SINK", "INBOX_ORG_MODEL_SINK", "INBOX_LIVE_FAKE"];

const TICK_MS = 60 * 1000;
// A page holding /api/live/inquiries hears of these at once; expiry, launch and failure come with the tick.
const INQUIRY_CHANGES = new Set(["inquiry.open", "inquiry.progress", "inquiry.answer"]);
const OBSERVE_MS = 24 * 60 * 60 * 1000;
const INBOX_BIN = fileURLToPath(new URL("../bin/inbox.mjs", import.meta.url));
const TOKEN_MS = 2 * 60 * 1000;
const FAILED_TICKS = 3;
const OWNER = { kind: "owner", personaId: null };
const NOTICES = "_notices";
const GEMINI_ORIGIN = "wss://generativelanguage.googleapis.com";
const LIVE_POSTS = new Set(["vendor", "session", "tool", "turns", "turn", "greet", "watch", "inquiries", "end"]);
const STATUS = { forbidden: 403, unknown_actor: 403, not_found: 404, no_org: 404, vendor_unreachable: 502, vendor_refused: 502 };

const liveCsp = (csp) => `${csp.replace("connect-src 'self'", `connect-src 'self' ${GEMINI_ORIGIN}`)}; media-src 'self' blob:`;
const PAGES = { live: { file: "live.html", csp: liveCsp }, org: { file: "org.html", csp: liveCsp }, ops: { file: "ops.html" } };
// /ops lists the sessions launched this long ago or still running.
const OPS_WINDOW_MS = 7 * 86_400_000;
// A screen confirms a draft or a proposal at the revision its card showed; a policy change has no revision.
const REVISED = new Set(["draft", "proposal"]);
const CONFIRMABLE = new Set([...REVISED, "policy"]);

function isPlain(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function statusOf(code) {
	return STATUS[code] ?? (code.startsWith("bad_") ? 400 : 409);
}

// The engine writes the files the usage reader reads while it runs: one it cannot read is skipped, never fatal.
function listDir(dir) {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

// A name from a task record is used only when it cannot lead out of its folder.
function plainName(value) {
	return typeof value === "string" && value !== "" && value !== "." && value !== ".." && path.basename(value) === value;
}

function readText(file) {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

export function moduleEnv(env, home, homedir = os.homedir) {
	// path.relative compares the way the platform does: case-insensitively on Windows.
	if (path.relative(path.resolve(home), path.resolve(homedir(), ".omo-inbox")) !== "") return env;
	const out = { ...env };
	for (const key of QA_HOOKS) delete out[key];
	return out;
}

export function agentDirOf(env, homedir = os.homedir) {
	return env.OMO_CODING_AGENT_DIR || env.PI_CODING_AGENT_DIR || env.SENPI_CODING_AGENT_DIR || path.join(homedir(), ".omo", "agent");
}

// --- session usage, read the way omo-health's tasks.mjs finds sessions and their task children -----------------

/** omo-task's project folder name: `<basename>-<sha256(realpath)[0..12]>`. */
function projectStoreName(cwd) {
	const resolved = path.resolve(cwd);
	let real = resolved;
	try {
		real = fs.realpathSync.native(resolved);
	} catch {
		real = resolved;
	}
	return `${path.basename(real).replace(/[^\p{L}\p{N}._-]/gu, "_") || "root"}-${crypto.createHash("sha256").update(real).digest("hex").slice(0, 12)}`;
}

/** omo-task's own rule: anything but a plain (dot-less) folder is a record, or a folder holding one. */
function hasRecordEntries(dir) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		return error.code !== "ENOENT" && error.code !== "ENOTDIR";
	}
	return entries.some((entry) => !(entry.isDirectory() && !entry.name.includes(".")) || hasRecordEntries(path.join(dir, entry.name)));
}

function taskStore(cwd, agentDir) {
	const local = path.join(path.resolve(cwd), ".omo", "senpi-task");
	let stat;
	try {
		stat = fs.statSync(local, { throwIfNoEntry: false });
	} catch {
		stat = undefined;
	}
	if (stat && (!stat.isDirectory() || hasRecordEntries(local))) return local;
	return path.join(agentDir, "projects", projectStoreName(cwd), "senpi-task");
}

// A line still being written is not an entry yet; a file that cannot be read has none.
function readEntries(file) {
	let text;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	return text.split("\n").filter(Boolean).flatMap((line) => {
		try {
			return [JSON.parse(line)];
		} catch {
			return [];
		}
	});
}

// A record still being written is no task yet.
function readTask(file) {
	try {
		const task = JSON.parse(fs.readFileSync(file, "utf8"));
		return isPlain(task) && plainName(task.task_id) && (task.child_session_id == null || plainName(task.child_session_id)) ? task : null;
	} catch {
		return null;
	}
}

function sessionFile(agentDir, sessionId) {
	const root = path.join(agentDir, "sessions");
	for (const folder of listDir(root)) {
		const name = listDir(path.join(root, folder)).find((entry) => entry.endsWith(`_${sessionId}.jsonl`));
		if (name) return path.join(root, folder, name);
	}
	return null;
}

/** The file named for the child session, else the folder's only transcript. */
function childFile(store, taskId, childSessionId) {
	const dir = path.join(store, "children", taskId, "sessions", taskId);
	const names = listDir(dir).filter((name) => name.endsWith(".jsonl"));
	if (childSessionId && childSessionId !== taskId) {
		const exact = names.find((name) => name.endsWith(`_${childSessionId}.jsonl`));
		return exact ? path.join(dir, exact) : null;
	}
	return names.length === 1 ? path.join(dir, names[0]) : null;
}

function addUsage(total, entries, fromMs, toMs) {
	for (const entry of entries) {
		const usage = entry?.message?.role === "assistant" ? entry.message.usage : null;
		if (!isPlain(usage)) continue;
		if (entry.timestamp !== undefined) {
			const at = typeof entry.timestamp === "number" ? entry.timestamp : Date.parse(entry.timestamp);
			if (!(at >= fromMs && at <= toMs)) continue;
		}
		total.usd += Number(usage.cost?.total) || 0;
		total.tokens += Number(usage.totalTokens) || 0;
	}
}

export function createUsageReader(agentDir) {
	return (sessionId, fromMs, toMs) => {
		const file = sessionFile(agentDir, sessionId);
		if (!file) return null;
		const entries = readEntries(file);
		const total = { usd: 0, tokens: 0 };
		addUsage(total, entries, fromMs, toMs);
		const cwd = entries.find((entry) => entry.type === "session")?.cwd;
		if (typeof cwd !== "string") return total;
		const store = taskStore(cwd, agentDir);
		const tasks = listDir(path.join(store, "tasks"))
			.filter((name) => name.endsWith(".json"))
			.map((name) => readTask(path.join(store, "tasks", name)))
			.filter(Boolean);
		const parents = new Set([sessionId]);
		const counted = new Set();
		for (let grew = true; grew; ) {
			grew = false;
			for (const task of tasks) {
				if (counted.has(task.task_id) || !parents.has(task.parent_session_id)) continue;
				counted.add(task.task_id);
				grew = true;
				parents.add(task.child_session_id ?? task.task_id);
				const child = childFile(store, task.task_id, task.child_session_id);
				if (child) addUsage(total, readEntries(child), fromMs, toMs);
			}
		}
		return total;
	};
}

// --- sessions of /ops: what transcripts, task stores and git show about each session -------------------------

const TASK_STATUS = { running: "running", queued: "waiting", pending: "waiting", completed: "done", cancelled: "stopped", error: "stopped", failed: "stopped", lost: "stopped" };
const WRITE_TOOLS = new Set(["edit", "write"]);
const GITHUB_REMOTE = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/;
const GIT_TIMEOUT_MS = 10000;

function isInside(dir, file) {
	const rel = path.relative(dir, file);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/** The worktrees `git worktree list --porcelain` prints, the main one first. */
function parseWorktrees(text) {
	return text.split(/\r?\n\r?\n/).map((block) => {
		const lines = block.split(/\r?\n/);
		const field = (key) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
		const ref = field("branch");
		return { path: field("worktree"), branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref, bare: lines.includes("bare") };
	}).filter((entry) => entry.path && !entry.bare);
}

/**
 * What /ops shows beside the ledger: each session's thread name, folder, task tree and the worktrees tied to them.
 * A transcript is parsed again only when its size or time changed.
 */
export function createSessionFacts({ agentDir, orgDir, runGit = (args) => runCommand("git", args, { timeoutMs: GIT_TIMEOUT_MS }) }) {
	const transcripts = new Map();

	function transcript(file) {
		let stat;
		try {
			stat = fs.statSync(file);
		} catch {
			return null;
		}
		const hit = transcripts.get(file);
		if (hit?.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.facts;
		const facts = { name: null, cwd: null, wrote: [] };
		for (const entry of readEntries(file)) {
			if (entry.type === "session" && typeof entry.cwd === "string") facts.cwd = entry.cwd;
			if (entry.type === "session_info" && typeof entry.name === "string") facts.name = entry.name;
			if (entry.type !== "message" || !Array.isArray(entry.message?.content)) continue;
			for (const part of entry.message.content) {
				const target = part?.type === "toolCall" && WRITE_TOOLS.has(part.name) ? part.arguments?.path ?? part.arguments?.file_path : null;
				if (typeof target !== "string") continue;
				if (path.isAbsolute(target)) facts.wrote.push(target);
				else if (facts.cwd) facts.wrote.push(path.resolve(facts.cwd, target));
			}
		}
		transcripts.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, facts });
		return facts;
	}

	/** The task tree below a session, or null when its task store can't be read. */
	function taskTree(sessionId, cwd) {
		const store = taskStore(cwd, agentDir);
		let names;
		try {
			names = fs.readdirSync(path.join(store, "tasks"));
		} catch (error) {
			return error.code === "ENOENT" ? [] : null;
		}
		const tasks = names.filter((name) => name.endsWith(".json")).map((name) => readTask(path.join(store, "tasks", name))).filter(Boolean);
		const seen = new Set();
		const below = (parentId) => tasks
			.filter((task) => task.parent_session_id === parentId && !seen.has(task.task_id))
			.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
			.map((task) => {
				seen.add(task.task_id);
				const spec = typeof task.spawn_spec === "string" ? parseJson(task.spawn_spec) : task.spawn_spec;
				const file = childFile(store, task.task_id, task.child_session_id);
				const facts = file ? transcript(file) : null;
				return {
					taskId: task.task_id,
					sessionId: task.child_session_id ?? null,
					title: task.task_summary ?? task.name ?? task.description ?? null,
					status: TASK_STATUS[task.status] ?? null,
					cwd: (typeof spec?.cwd === "string" ? spec.cwd : facts?.cwd) ?? null,
					wrote: facts?.wrote ?? [],
					children: task.child_session_id ? below(task.child_session_id) : [],
				};
			});
		return below(sessionId);
	}

	/** The cached checkouts and the repositories of these folders outside the org home, with all their worktrees. */
	async function worktreeIndex(folders) {
		const cache = path.join(agentDir, "git");
		const roots = new Set();
		for (const host of listDir(cache)) {
			for (const owner of listDir(path.join(cache, host))) {
				for (const repo of listDir(path.join(cache, host, owner))) roots.add(path.join(cache, host, owner, repo));
			}
		}
		for (const folder of folders) if (!isInside(orgDir, folder)) roots.add(folder);
		const listed = await Promise.all([...roots].map(async (root) => {
			const list = await runGit(["-C", root, "worktree", "list", "--porcelain"]);
			if (list.code !== 0) return [];
			const remote = await runGit(["-C", root, "remote", "get-url", "origin"]);
			const slug = remote.code === 0 ? GITHUB_REMOTE.exec(remote.stdout.trim())?.[1] ?? null : null;
			const trees = parseWorktrees(list.stdout);
			return trees.map((tree, index) => ({
				path: path.resolve(tree.path),
				repo: slug ?? path.basename(path.resolve(trees[0].path)),
				branch: tree.branch,
				main: index === 0,
				url: slug && tree.branch ? `https://github.com/${slug}/tree/${tree.branch.split("/").map(encodeURIComponent).join("/")}` : slug ? `https://github.com/${slug}` : null,
				sessions: [],
			}));
		}));
		const byPath = new Map();
		for (const tree of listed.flat()) if (![...byPath.keys()].some((known) => path.relative(known, tree.path) === "")) byPath.set(tree.path, tree);
		return [...byPath.values()].sort((a, b) => a.repo.localeCompare(b.repo) || Number(b.main) - Number(a.main) || String(a.branch).localeCompare(String(b.branch)));
	}

	return async function sessionFacts(rows) {
		const sessions = rows.map((row) => {
			const file = sessionFile(agentDir, row.sessionId);
			const facts = file ? transcript(file) : null;
			const cwd = facts?.cwd ?? null;
			return { ...row, name: facts?.name ?? null, cwd, wrote: facts?.wrote ?? [], children: cwd ? taskTree(row.sessionId, cwd) : null };
		});
		const folders = new Set();
		const collect = (node) => {
			if (node.cwd) folders.add(node.cwd);
			for (const child of node.children ?? []) collect(child);
		};
		sessions.forEach(collect);
		const worktrees = await worktreeIndex(folders);
		const holder = (file) => worktrees.filter((tree) => isInside(tree.path, file)).sort((a, b) => b.path.length - a.path.length)[0] ?? null;
		// A worktree is tied only by a folder that runs inside it or a file written there; it lists the root session.
		const tie = (node, rootId) => {
			const links = new Map();
			const add = (file, via) => {
				const tree = file ? holder(file) : null;
				if (!tree) return;
				if (!links.has(tree.path)) links.set(tree.path, via);
				if (!tree.sessions.includes(rootId)) tree.sessions.push(rootId);
			};
			add(node.cwd, "cwd");
			for (const file of node.wrote) add(file, "edit");
			const { wrote, ...rest } = node;
			return { ...rest, children: node.children && node.children.map((child) => tie(child, rootId)), worktrees: [...links].map(([where, via]) => ({ path: where, via })) };
		};
		return { sessions: sessions.map((session) => tie(session, session.sessionId)), worktrees };
	};
}

// --- memory reflection usage: the engine's own runs for a persona, outside its sessions --------------------------

// Only real folders and files are walked, so a link never leads out of the runs folder.
function transcriptsBelow(dir) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	return entries.flatMap((entry) => {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) return transcriptsBelow(full);
		return entry.isFile() && entry.name.endsWith(".jsonl") ? [full] : [];
	});
}

export function createMemoryUsageReader(memoryRoot) {
	return (memoryId, fromMs, toMs) => {
		if (!plainName(memoryId)) return null;
		const runs = path.join(memoryRoot, "agents", memoryId, "runtime", "reflection", "runs");
		try {
			if (!fs.lstatSync(runs).isDirectory()) return null;
		} catch {
			return null;
		}
		const total = { usd: 0, tokens: 0 };
		for (const file of transcriptsBelow(runs)) addUsage(total, readEntries(file), fromMs, toMs);
		return total;
	};
}

// --- routes -----------------------------------------------------------------------------------------------

export function createOrgHttp({ kernel, live, webDir, sendJson, sendPage, readBody, allow, home, now, sessionFacts }) {
	const P = orgPaths(home);
	const tokens = new Map();

	async function answer(res, run) {
		try {
			const { status = 200, body } = await run();
			sendJson(res, status, body);
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			sendJson(res, statusOf(error.code), { ok: false, code: error.code });
		}
	}

	const forbidden = (res) => sendJson(res, 403, { error: "forbidden" });
	const missing = { status: 404, body: { ok: false, code: "not_found" } };

	/** A session reads a record only when it was launched for it, or for a docket about that work item. */
	function belongs(sessionId, { workId, docketId }) {
		const launched = readJsonl(P.sessions).records.filter((entry) => entry.sessionId === sessionId);
		if (docketId) return launched.some((entry) => entry.docketId === docketId);
		return launched.some((entry) => entry.workId === workId || (entry.docketId && readJson(P.docketFile(entry.docketId), null)?.workId === workId));
	}

	async function getApi(parts, query) {
		if (parts[2] === "live") return { body: await live.conversation(parts[4]) };
		const [, , , what, id] = parts;
		if (what === "state" && parts.length === 4) {
			if (!kernel.exists()) return { body: { exists: false } };
			const state = await kernel.query.state();
			const modelOptions = personaModelOptions(state.policy);
			return { body: { exists: true, ...state, modelOptions, inputVendors: live.inputVendors?.() ?? [], liveModels: live.models?.() ?? {} } };
		}
		if (!kernel.exists()) return { status: 404, body: { ok: false, code: "no_org" } };
		const q = (key) => query.get(key) ?? undefined;
		const filter = (keys) => Object.fromEntries(keys.filter((key) => query.has(key)).map((key) => [key, query.get(key)]));
		if (parts.length === 5 && (what === "work" || what === "dockets")) {
			const session = query.get("session");
			const record = what === "work" ? { workId: id } : { docketId: id };
			if (session !== null && !belongs(session, record)) return { status: 403, body: { ok: false, code: "forbidden" } };
			const found = what === "work" ? kernel.query.workItem(id) : await kernel.query.docket(id);
			return found ? { body: found } : missing;
		}
		if (parts.length !== 4) return missing;
		switch (what) {
			case "work":
				return { body: { items: kernel.query.work(filter(["state", "org", "assignee"])) } };
			case "topics":
				return { body: kernel.query.topics() };
			case "digest": {
				const limit = Number.parseInt(q("limit") ?? "", 10);
				return { body: { items: kernel.query.digest(Number.isInteger(limit) ? { limit } : {}) } };
			}
			case "proposals":
				return { body: { items: kernel.query.proposals(filter(["state", "org", "workId", "family"])).map((record) => {
					const view = kernel.query.cardView?.(record);
					const proposal = view ? { ...record, cardEpoch: view.cardEpoch, reportCloses: view.reportCloses } : record;
					return { ...proposal, cardEpoch: proposal.cardEpoch ?? 0, textEffectLine: decisionEffectLine(proposal), options: displayOptions(proposal) };
				}) } };
			case "calendar":
				return { body: kernel.query.calendar({ from: q("from"), to: q("to") }) };
			case "export":
				return { body: kernel.query.export(q("org")) };
			case "metrics": {
				const from = Number(q("from"));
				const to = Number(q("to"));
				return { body: kernel.query.metrics({ from: Number.isFinite(from) ? from : undefined, to: Number.isFinite(to) ? to : undefined }) };
			}
			case "cycles":
				return { body: { items: kernel.query.cycles() } };
			case "sessions":
				return { body: { at: now(), ...(await sessionFacts(await kernel.query.sessions({ sinceMs: OPS_WINDOW_MS, includeVia: true }))) } };
			case "skills":
				return { body: kernel.query.skills({ session: q("session"), persona: q("persona") }) };
			default:
				return missing;
		}
	}

	async function handleGet(res, parts, query, access) {
		const page = parts.length === 2 && Object.hasOwn(PAGES, parts[1]) ? PAGES[parts[1]] : null;
		const api = parts[1] === "api" && (parts[2] === "org" || (parts[2] === "live" && parts[3] === "conversation" && parts.length === 5));
		if (!page && !api) return false;
		if (!allow(access, "read")) return forbidden(res);
		if (page) return sendPage(res, path.join(webDir, page.file), page.csp);
		return answer(res, () => getApi(parts, query));
	}

	function prune() {
		const at = now();
		for (const [token, grant] of tokens) if (grant.expiresAt <= at) tokens.delete(token);
	}

	/** What a tap on the screen confirms for this command. */
	function claimOf(verb, args) {
		if (verb === "work.confirm") return { type: "draft", id: args.draftId, choice: "confirm" };
		if (verb === "proposal.answer") return { type: "proposal", id: args.proposalId, revision: args.revision, choice: args.choice ?? null, text: args.text ?? null };
		if (verb === "policy.set") return { type: "policy", id: args.key, revision: null, choice: JSON.stringify(args.value) };
		return null;
	}

	/** The one-time grant this command redeems, removed from the store when it matches. */
	function redeem(token, verb, args) {
		prune();
		const grant = typeof token === "string" ? tokens.get(token) : undefined;
		const claim = grant ? claimOf(verb, args) : null;
		if (!claim || grant.type !== claim.type || grant.id !== claim.id || grant.choice !== claim.choice || grant.text !== (claim.text ?? null)) return null;
		if (claim.revision !== undefined && grant.revision !== claim.revision) return null;
		tokens.delete(token);
		return grant;
	}

	function actorFor(body, access) {
		if (access !== "local" || body.sessionId == null) return OWNER;
		const actor = kernel.query.actorForSession(body.sessionId);
		if (actor) return actor;
		return body.owner === true ? OWNER : null;
	}

	async function command(body, access) {
		const actor = actorFor(body, access);
		if (!actor) return { status: 403, body: { ok: false, code: "unknown_actor" } };
		let { tap, cardEpoch, alias, tapGrant, reportEpoch, precondition, ...args } = isPlain(body.args) ? body.args : {};
		let verb = body.verb;
		if (actor.kind === "owner" && verb === "work.decide") {
			const { proposalId, workId, revision, rework } = args;
			const [record] = kernel.query.proposals({ id: proposalId });
			if (record?.family !== "ask" || record.workId !== workId || (rework !== undefined && typeof rework !== "boolean")) {
				return { status: 409, body: { ok: false, code: "needs_tap" } };
			}
			args = { proposalId, revision, choice: rework === true ? "continue" : "finish" };
			verb = "proposal.answer";
		}
		const grant = actor.kind === "owner" ? redeem(body.confirm, verb, args) : null;
		if (actor.kind === "owner" && verb === "proposal.answer" && !grant) return { status: 409, body: { ok: false, code: "needs_tap" } };
		if (!grant && args.via === "screen" && verb !== "proposal.answer") delete args.via;
		// The kernel checks the granted revision again when the command runs, after anything queued before it.
		if (grant) Object.assign(args, { tap: true, via: "screen" }, REVISED.has(grant.type) ? { revision: grant.revision } : {});
		if (grant?.type === "proposal") Object.assign(args, {
			cardEpoch: grant.cardEpoch, precondition: grant.precondition, tapGrant: true,
		});
		// A persona's command names its session: the kernel ties what a docket allows to the session launched for it.
		const result = await kernel.execute({ commandId: body.commandId, actor, verb, args, ...(actor.personaId ? { sessionId: body.sessionId } : {}) });
		// A conversation whose open draft was settled here must not take the next words as an answer to it.
		const settledDraft = result.ok && (verb === "work.confirm" || verb === "work.cancel") && result.result?.draftId;
		if (settledDraft) await live.draftClosed(settledDraft);
		return { status: result.ok ? 200 : statusOf(result.code), body: result };
	}

	function confirmToken(body) {
		const { subject, revision = null, choice, text = null } = body;
		const proposal = subject?.type === "proposal";
		const answer = typeof choice === "string" || (proposal && choice === null && typeof text === "string" && text.trim() !== "");
		const shape = isPlain(subject) && CONFIRMABLE.has(subject.type) && typeof subject.id === "string" && answer && (text === null || (proposal && typeof text === "string"));
		if (!shape || (REVISED.has(subject.type) ? !Number.isInteger(revision) : revision !== null)) {
			return { status: 400, body: { ok: false, code: "bad_confirm" } };
		}
		let cardEpoch;
		let precondition;
		if (proposal) {
			const [record] = kernel.query.proposals({ id: subject.id });
			if (!record || record.state !== "open") return { status: 409, body: { ok: false, code: "bad_state" } };
			cardEpoch = record.cardEpoch ?? 0;
			if (revision !== record.revisions.at(-1)?.n) {
				return { status: 409, body: { ok: false, code: "stale_revision" } };
			}
			const current = kernel.query.cardView?.(record);
			if (current && !Number.isInteger(body.cardEpoch)) {
				return { status: 409, body: { ok: false, code: "stale_card", message: "the displayed cardEpoch is required" } };
			}
			if (current) {
				const view = kernel.query.cardView(record, body.cardEpoch);
				if (!view) return { status: 409, body: { ok: false, code: "stale_card", message: `decision target proposal ${record.id} card is outdated; show it again` } };
				const fingerprint = view.fingerprints.find(([value]) => value === choice)?.[1];
				if (fingerprint) precondition = { fingerprint, reportCloses: view.reportCloses };
			} else if (body.cardEpoch !== undefined && body.cardEpoch !== cardEpoch) {
				return { status: 409, body: { ok: false, code: "stale_revision" } };
			}
		}
		prune();
		const token = crypto.randomBytes(18).toString("base64url");
		const expiresAt = now() + TOKEN_MS;
		tokens.set(token, { type: subject.type, id: subject.id, revision, choice, text, cardEpoch, precondition, expiresAt });
		return { body: { token, expiresAt } };
	}

	async function handlePost(res, req, parts, access) {
		const orgRoute = parts[1] === "api" && parts[2] === "org" && parts.length === 4 && (parts[3] === "cmd" || parts[3] === "confirm");
		const liveRoute = parts[1] === "api" && parts[2] === "live" && parts.length === 4 && LIVE_POSTS.has(parts[3]);
		if (!orgRoute && !liveRoute) return false;
		if (!allow(access, "feedback")) return forbidden(res);
		const body = await readBody(req);
		if (parts[3] === "confirm" || (liveRoute && parts[3] === "end")) {
			if (body.sessionId !== undefined || body.session !== undefined) return forbidden(res);
			// The end of a voice session is the live module's own record, with or without an organization.
			if (parts[3] === "end") return answer(res, () => ({ body: { ok: true, ended: live.sessionEnded({ convId: body.convId, dictation: body.dictation === true }) } }));
			return answer(res, () => confirmToken(body));
		}
		if (parts[3] === "cmd") return answer(res, () => command(body, access));
		const run = {
			vendor: () => live.choose(body),
			session: () => live.session(body),
			tool: () => live.tool(body),
			turns: () => live.appendTurn(body),
			turn: () => live.turn(body),
			greet: () => live.greet(body),
			watch: () => live.watch(body),
			inquiries: () => live.inquiries(body),
		}[parts[3]];
		return answer(res, async () => ({ body: await run() }));
	}

	return { handleGet, handlePost };
}

// --- the runtime the server wires ---------------------------------------------------------------------------

export function createOrgRuntime({
	home,
	env,
	fetchImpl,
	now,
	setTimer,
	clearTimer,
	scheduler,
	threads,
	store,
	addItem,
	sendToSession,
	isLive,
	cli,
	config,
	webDir,
	sendJson,
	sendPage,
	readBody,
	allow,
	log,
	homedir = os.homedir,
	spawnImpl = spawn,
}) {
	const orgDir = orgHome(env, homedir, home);
	const P = orgPaths(orgDir);
	const hooksEnv = moduleEnv(env, home, homedir);
	const memoryRoot = env.INBOX_ORG_MEMORY_ROOT || path.join(homedir(), ".omo", "memory");
	const launcher = createOrgLauncher({ env: hooksEnv, home, orgHome: orgDir, orgLaunch: config?.orgLaunch, closeTab: config?.next?.closeTab !== false, setTimer, clearTimer, log, now });
	const policy = () => loadPolicy(readJson(P.policy, {}));
	// The kept-alive voice brain; it stops itself when idle and with the server.
	const brain = createBrain({ env: hooksEnv, spawnImpl: spawn, setTimer, clearTimer, now, log });
	const model = createOrgModel({ env: hooksEnv, spawnImpl: spawn, tmpDir: os.tmpdir(), setTimer, clearTimer, now, maxCallsPerHour: () => policy().model.maxCallsPerHour, brain, log });
	let observer = null;
	let lastObserveStart;

	function observeOwner({ force }) {
		if (closed || observer) return;
		const at = now();
		if (lastObserveStart === undefined) {
			try {
				lastObserveStart = readJson(P.observe, null)?.at ?? 0;
			} catch (error) {
				log(`org owner observe summary not loaded: ${error.message}`);
				lastObserveStart = 0;
			}
		}
		if (!force && at - lastObserveStart < OBSERVE_MS) return;
		try {
			const child = spawnImpl(process.execPath, [INBOX_BIN, "org", "owner", "observe"], {
				env: { ...env, OMO_ORG_HOME: orgDir, INBOX_AGENT_DIR: agentDirOf(env, homedir) },
				windowsHide: true,
				stdio: "ignore",
			});
			observer = child;
			lastObserveStart = at;
			child.once("error", (error) => {
				if (observer === child) observer = null;
				log(`org owner observe spawn failed: ${error.message}`);
			});
			child.once("exit", (code, signal) => {
				if (observer === child) observer = null;
				log(`org owner observe exited ${code ?? signal}`);
				poke();
			});
		} catch (error) {
			log(`org owner observe spawn failed: ${error.message}`);
		}
	}

	async function notify(notice) {
		const fields = { v: 1, producer: ORG_PRODUCER, dedupeKey: notice.key, title: notice.title, body: notice.body, urgency: notice.urgency, url: notice.href };
		const checked = validateNotice(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null)));
		if (!checked.ok) {
			log(`notice ${notice.key} refused: ${checked.errors.join("; ")}`);
			return false;
		}
		addItem(NOTICES, noticeItemInput(checked.notice, now()));
		return true;
	}

	async function closeSession(sessionId) {
		let view;
		try {
			view = threads.getThread(sessionId);
		} catch (error) {
			if (error.code === "not_found") return false;
			throw error;
		}
		const newest = view.items.filter((item) => item.status === "open").at(-1);
		if (!newest) return false;
		threads.writeControl(sessionId, { itemId: newest.itemId, action: "close" });
		return true;
	}

	async function readFeedback(sinceMs) {
		return store.list({ status: "all" }).flatMap((summary) =>
			store
				.get(summary.id)
				.events.filter((event) => event.type === "feedback" && Date.parse(event.at) > sinceMs)
				.map((event) => ({ at: Date.parse(event.at), source: "review", proposalId: summary.id, verdict: event.verdict, text: event.comment })),
		);
	}

	const core = createKernel({
		home: orgDir,
		now,
		launcher,
		model,
		notify,
		speakable,
		readUsage: createUsageReader(agentDirOf(env, homedir)),
		readMemoryUsage: createMemoryUsageReader(memoryRoot),
		memoryExists: (memoryId) => fs.existsSync(path.join(memoryRoot, "agents", memoryId, "repo")),
		isRunning: async (sessionId) => (await launcher.isRunning(sessionId)) || isLive(sessionId),
		closeSession,
		stopSession: (sessionId) => launcher.stopProven(sessionId, { detailed: true }),
		readFeedback,
		observeOwner,
		readThreads: () => threads.list()
			.filter((row) => !row.hidden && row.status !== "ended" && row.session !== NOTICES && !personaSession(row.session))
			.slice(0, 30)
			.map(({ title, product, status, newest }) => ({ title, product, status, at: newest?.at ?? null })),
		fetch: fetchImpl,
		git: createOrgGit({ home: orgDir, setTimer, clearTimer }),
		log,
		cli,
	});

	// One tick at a time: a request during a tick runs one more right after it.
	let ticking = false;
	let again = false;
	let failures = 0;
	let closed = false;
	let inFlight = Promise.resolve();
	const arm = (atMs) => {
		if (!closed) scheduler.schedule("org:tick", atMs, runTick);
	};

	function pause() {
		fs.writeFileSync(P.paused, "");
		return notify({ key: "org:paused", urgency: "now", title: "팀이 멈췄습니다", body: "팀 점검이 세 번 연속 실패해 멈췄습니다. 로그를 확인한 뒤 다시 시작해 주세요." });
	}

	function runTick() {
		if (ticking) {
			again = true;
			return;
		}
		ticking = true;
		inFlight = core
			.tick()
			.then(
				() => {
					failures = 0;
				},
				(error) => {
					failures += 1;
					log(`tick failed (${failures} in a row): ${error && error.stack ? error.stack : error}`);
					if (failures === FAILED_TICKS) return pause();
				},
			)
			.catch((error) => log(`pausing after failed ticks failed: ${error && error.stack ? error.stack : error}`))
			.finally(() => {
				live.inquiriesChanged();
				ticking = false;
				const next = again;
				again = false;
				arm(next ? now() : now() + TICK_MS);
			});
	}

	function poke() {
		if (ticking) again = true;
		else arm(now());
	}

	/**
	 * The one place a confirmed session message is delivered, whichever way it was confirmed. The record is written
	 * before the send, so a replay or a crash in between never sends it twice; a failed send is reported, not retried.
	 */
	const deliveredFile = (draftId) => path.join(home, "data", "org-delivered", `${draftId}.json`);
	async function deliver(draftId, { session, text }) {
		const file = deliveredFile(draftId);
		const known = readJson(file, null);
		if (known) return known.delivered;
		writeJsonIfChanged(file, { draftId, session, delivered: false });
		try {
			await sendToSession(session, text);
		} catch (error) {
			log(`message of ${draftId} to ${session} not delivered: ${error && error.code ? error.code : error}`);
			return false;
		}
		writeJsonIfChanged(file, { draftId, session, delivered: true });
		return true;
	}

	let live = null;
	const kernel = {
		exists: core.exists,
		query: core.query,
		tick: core.tick,
		async init(args) {
			const result = await core.init(args);
			if (result.ok) poke();
			return result;
		},
		async execute(command) {
			const result = await core.execute(command);
			if (!result.ok) return result;
			poke();
			if (command.verb === "policy.set") live.policyChanged();
			if (INQUIRY_CHANGES.has(command.verb)) live.inquiriesChanged();
			const message = command.verb === "work.confirm" ? result.result?.message : undefined;
			if (!message) return result;
			return { ...result, result: { ...result.result, delivered: await deliver(result.result.draftId, message) } };
		},
	};

	// live-keys.json is read at every vendor choice, so a key written while the server runs counts at once. A file
	// that cannot be read as keys gives none and is logged once until its text changes.
	let badKeys = null;
	function keys() {
		try {
			const found = loadKeys({ home, env, read: readText });
			badKeys = null;
			return found;
		} catch (error) {
			if (!(error instanceof OrgError)) throw error;
			const text = readText(path.join(home, "live-keys.json"));
			if (text !== badKeys) log(`live keys not loaded: ${error.code}`);
			badKeys = text;
			return { openai: null, gemini: null };
		}
	}

	live = createLive({
		home,
		now,
		fetchImpl,
		keys,
		config,
		env: hooksEnv,
		policy,
		org: kernel,
		inbox: {
			brief: async () => buildBrief({ facts: threads.briefFacts(), boards: store.waitingOnOwner(), now: new Date(now()) }),
			async title(session) {
				try {
					const { thread } = threads.getThread(session);
					return thread.titleSource ? thread.title : null;
				} catch (error) {
					if (error.code === "not_found") return null;
					throw error;
				}
			},
		},
		model,
		speakable,
		voiceText: () => readText(P.voice) ?? renderVoice(),
		log,
		setTimer,
		clearTimer,
	});

	if (core.exists()) {
		arm(now() + TICK_MS);
		// An existing home gets this version's charter text (a newer voice.md) without a registry change.
		core.refreshCharters().catch((error) => log(`charter refresh failed: ${error && error.stack ? error.stack : error}`));
	}

	/**
	 * A persona's session is never pushed to the phone; an org home that cannot be read must not stop the inbox's own
	 * pushes, so a failed lookup answers false and is logged once until a lookup works again.
	 */
	let lookupFailed = false;
	function personaSession(sessionId) {
		try {
			const found = core.query.actorForSession(sessionId) !== null;
			lookupFailed = false;
			return found;
		} catch (error) {
			if (!lookupFailed) log(`persona lookup of ${sessionId} failed: ${error && error.stack ? error.stack : error}`);
			lookupFailed = true;
			return false;
		}
	}

	/** No tick is armed after this, also not by one in flight; resolves once that tick and every command already queued have finished. */
	function close() {
		if (closed) return inFlight;
		closed = true;
		scheduler.cancel("org:tick");
		observer?.kill();
		live.close();
		brain.close();
		inFlight = Promise.all([inFlight, core.close()]);
		return inFlight;
	}

	const sessionFacts = createSessionFacts({ agentDir: agentDirOf(env, homedir), orgDir });
	const http = createOrgHttp({ kernel, live, webDir, sendJson, sendPage, readBody, allow, home: orgDir, now, sessionFacts });
	return { http, personaSession, firedSession: core.query.firedSession, closeSession, close, home: orgDir };
}
