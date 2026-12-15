import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";

export const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;

export function isId(value) {
	return typeof value === "string" && ID_RE.test(value);
}

export function orgHome(env = process.env, homedir = os.homedir, inboxHome) {
	if (env.OMO_ORG_HOME) return env.OMO_ORG_HOME;
	const base = typeof homedir === "function" ? homedir() : homedir;
	const inbox = inboxHome ?? env.OMO_INBOX_HOME ?? path.join(base, ".omo-inbox");
	if (path.relative(inbox, path.join(base, ".omo-inbox")) === "") return path.join(base, ".omo-org");
	return path.join(inbox, "org");
}

export function orgPaths(home) {
	return {
		home,
		registry: path.join(home, "registry.json"),
		policy: path.join(home, "policy.json"),
		voice: path.join(home, "voice.md"),
		agents: path.join(home, "AGENTS.md"),
		office: path.join(home, "office"),
		chief: path.join(home, "office", "chief"),
		chiefAgents: path.join(home, "office", "chief", "AGENTS.md"),
		startup: path.join(home, "office", "startup.json"),
		surveys: path.join(home, "office", "survey"),
		surveyFile: (id) => path.join(home, "office", "survey", `${id}.json`),
		observe: path.join(home, "office", "owner", "observe.json"),
		observeState: path.join(home, "office", "owner", "observe-state.json"),
		sources: path.join(home, "office", "owner", "sources.json"),
		profile: path.join(home, "office", "owner", "profile.json"),
		routine: path.join(home, "office", "owner", "routine.json"),
		duty: path.join(home, "office", "owner", "duty.json"),
		weekplan: path.join(home, "office", "owner", "weekplan.json"),
		calendar: path.join(home, "calendar.json"),
		ledger: path.join(home, "ledger"),
		workFile: (id) => path.join(home, "ledger", "work", `${id}.json`),
		eventsFile: (month) => path.join(home, "ledger", `events-${month}.jsonl`),
		commandsFile: (month) => path.join(home, "ledger", `commands-${month}.jsonl`),
		drafts: path.join(home, "drafts"),
		draftFile: (id) => path.join(home, "drafts", `${id}.json`),
		dockets: path.join(home, "dockets"),
		docketFile: (id) => path.join(home, "dockets", `${id}.json`),
		proposals: path.join(home, "proposals"),
		proposalFile: (id) => path.join(home, "proposals", `${id}.json`),
		reminders: path.join(home, "reminders"),
		reminderFile: (key) => path.join(home, "reminders", `${key}.json`),
		topics: path.join(home, "topics"),
		topicsEvents: path.join(home, "topics", "events.jsonl"),
		telemetry: path.join(home, "telemetry"),
		telemetryFile: (month) => path.join(home, "telemetry", `${month}.jsonl`),
		improve: path.join(home, "improve"),
		improveState: path.join(home, "improve", "state.json"),
		improveCycle: (n) => path.join(home, "improve", "cycles", `${n}.json`),
		imports: path.join(home, "imports"),
		importFile: (org) => path.join(home, "imports", `${org}.json`),
		orgAgents: (org) => path.join(home, org, "AGENTS.md"),
		orgGoals: (org) => path.join(home, org, "goals.json"),
		sessions: path.join(home, "sessions.jsonl"),
		paused: path.join(home, "paused"),
		auditLast: path.join(home, "audit-last.json"),
		gitignore: path.join(home, ".gitignore"),
	};
}

export function personaHome(home, org, id, kind) {
	// The chief secretary lives at office/chief whatever its persona id is.
	if (org === "office" && kind !== "consultant") return path.join(home, "office", "chief");
	return path.join(home, org, id);
}

export function memoryIdFor(dir, resolve = path.resolve) {
	const full = resolve(dir);
	const base = full.split(/[\\/]/).filter(Boolean).pop() ?? "";
	const hex = crypto.createHash("sha256").update(full).digest("hex").slice(0, 8);
	return `${base}-${hex}`;
}
