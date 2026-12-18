import path from "node:path";
import { parseArgs } from "node:util";
import { agentDir } from "../paths.mjs";
import { renderPersona } from "./charter.mjs";
import { runObserve } from "./observe.mjs";
import { orgHome, orgPaths } from "./paths.mjs";
import { DEFAULT_POLICY, loadPolicy, validatePolicy } from "./policy.mjs";
import { createRegistry } from "./registry.mjs";
import { loadCatalog, skillOf, skillsOf } from "./skills.mjs";

/**
 * `inbox org` (plan todo 28): each verb builds one COMMAND for POST /api/org/cmd or reads a GET route.
 * The server decides who the caller is; this module only passes the session id and `--owner` on.
 */

export const ORG_USAGE = [
	"org init --chief <id>:<name> [--org <id>:<name>:<headId>:<headName> ...] [--model id] [--thinking level] [--confidential] [--paused]",
	"org status | doctor | metrics | pause | resume",
	"org owner observe",
	"org owner learn --file items.json | forget --list <preferences|corrections> --text <text>",
	"org week place --file plan.json",
	"org inquiry answer <docketId> --file answer.txt | progress <docketId> --text <one line>",
	"org survey report --file report.json",
	"org consultant hire --name <name> [--mission <text>]",
	"org plan propose --file plan.json",
	"org team add --name <name> --head <name> [--id <id>] [--budget <usd>]",
	"org team rename <orgId> <name> | remove <orgId>",
	"org startup resume",
	"org rename <id> <name> | update <personaId> --file patch.json",
	"org hire --org <orgId> --name <name> --job <one line> [--model id] [--thinking level] [--budget USD/week] [--preset id]",
	"org skill list [--persona id] | presets",
	"org skill add <name> | remove <name> | preset <id> [--persona id]",
	"org fire <personaId>",
	"org order show|ack <workId>",
	"org order progress <workId> --text t [--next-check iso] | coord <workId> --need t --reason t | report <workId> --file report.json",
	"org docket show <id> | done <id> [--note t] [--ask question]",
	"org assign <workId> --to personaId [--goal goalId] | split <workId> --file children.json",
	"org check <workId> --accept | --rework gap",
	"org demand <workId> --to headId --defect d --want t",
	"org decide <proposalId> --choice v --reason t | --to-owner",
	"org propose-revise <proposalId> --form f --file revision.json | signal <proposalId> <kind>",
	"org goal set --org o --file goal.json | rm --org o <goalId>",
	"org budget set <orgOrPersonaId> <usd>",
	"org calendar put --file item.json | rm <id> | sync --org o",
	"org export --org o | add-remote --id i --name n --base scheme://host:port",
	"org improve run|show|rollback",
	"org open <workId>",
	"org ... [--owner] [--session id] [--json]",
];

const CLOSED_WORK = new Set(["done", "cancelled"]);

class Usage extends Error {}

class Refused extends Error {
	constructor(res, json = false) {
		super(res.status === 0 ? "server unreachable" : (res.json?.code ?? res.json?.error ?? `status ${res.status}`));
		if (res.json?.code === "busy") {
			const { workIds, sessionIds, personaIds, proposalIds } = res.json;
			this.message = json ? JSON.stringify(res.json) : `busy ${JSON.stringify({ workIds, sessionIds, personaIds, proposalIds })}`;
		} else if (Number.isInteger(res.json?.index)) {
			// The position of the first placement that broke a rule, so the filer can fix that one.
			this.message = json ? JSON.stringify(res.json) : `${res.json.code} ${res.json.index}`;
		} else if (typeof res.json?.path === "string") {
			// The place in the plan that broke a rule, so the consultant can fix that field.
			this.message = json ? JSON.stringify(res.json) : `${res.json.code} ${res.json.path}`;
		}
		this.exit = res.status === 0 ? 3 : 1;
	}
}

const ok = () => "ok";
const okProposal = (result) => `ok ${result.proposalId}`;
const okWork = (result) => `ok ${result.workId} ${result.state}`;

function parts(text, count, flag) {
	const found = text.split(":");
	if (found.length !== count || found.some((part) => part.trim() === "")) throw new Usage(`--${flag} needs ${count} parts joined by ":"`);
	return found;
}

/** The given flags under the names the command uses; an absent flag stays absent. */
function given(opts, names) {
	return Object.fromEntries(Object.entries(names).filter(([flag]) => opts[flag] !== undefined).map(([flag, key]) => [key, opts[flag]]));
}

async function show(c, route) {
	const query = c.session && !c.opts.owner ? `?session=${encodeURIComponent(c.session)}` : "";
	const record = await c.get(`/api/org/${route}/${encodeURIComponent(c.pos[0])}${query}`);
	c.out(JSON.stringify(record, null, c.opts.json ? undefined : 2));
}

const spent = (record) => `${record.usedUsd.toFixed(2)}/${record.budget.usd.toFixed(2)} USD ${record.budgetLevel}`;

async function status(c) {
	const state = await c.get("/api/org/state");
	if (!state.exists) throw new Refused({ status: 404, json: { code: "no_org" } });
	if (c.opts.json) return c.out(JSON.stringify(state));
	const open = (await c.get("/api/org/work")).items.filter((item) => !CLOSED_WORK.has(item.state));
	if (state.startup) {
		const { stage, held, round } = state.startup;
		c.out(`startup\t${stage}\t${held ?? "-"}\tround ${round}`);
	}
	for (const org of state.orgs) {
		const count = open.filter((item) => item.org === org.id).length;
		const where = org.remote ? "remote" : state.paused ? "paused" : "running";
		c.out(`${org.id}\t${where}\topen ${count}\t${spent(org)}`);
	}
	for (const persona of state.personas) {
		const count = open.filter((item) => item.assignee === persona.id).length;
		c.out(`${persona.id}\t${persona.state}\topen ${count}\t${spent(persona)}`);
	}
}

async function doctor(c) {
	const home = orgHome(c.env);
	const P = orgPaths(home);
	const lines = [];
	let passed = true;
	const report = (good, line) => {
		passed &&= good;
		lines.push(`${good ? "ok" : "fail"} ${line}`);
	};
	// A file that cannot be read or parsed is a failed check, reported with its reason.
	const attempt = async (name, run) => {
		try {
			return await run();
		} catch (error) {
			report(false, `${name}: ${error.code ?? error.message}`);
			return null;
		}
	};
	const checked = (name, errors) => {
		report(errors.length === 0, errors.length === 0 ? name : `${name}: ${errors.map((error) => `${error.code} ${error.path}`).join(", ")}`);
		return errors.length === 0;
	};

	const registry = await attempt("registry", async () => {
		const data = JSON.parse(await c.readFile(P.registry));
		return checked("registry", createRegistry({ home, seeds: DEFAULT_POLICY.budget.seeds }).validate(data)) ? data : null;
	});
	const catalog = await attempt("skills", async () => {
		const loaded = loadCatalog({ home });
		const problems = loaded.problems.map(({ code, path: where }) => `${code} ${where}`);
		report(problems.length === 0, problems.length === 0 ? "skills" : `skills: ${problems.join(", ")}`);
		return loaded;
	});
	for (const persona of catalog ? registry?.personas.filter((entry) => entry.state !== "retired") ?? [] : []) {
		const missing = skillsOf(persona).filter((name) => !skillOf(catalog, name));
		report(missing.length === 0, missing.length === 0 ? `skills ${persona.id}` : `skills ${persona.id}: missing ${missing.join(", ")}`);
	}
	for (const persona of registry?.personas.filter((entry) => entry.state !== "retired") ?? []) {
		const name = `agents ${persona.id}`;
		await attempt(name, async () => {
			const org = registry.orgs.find((entry) => entry.id === persona.org);
			const marker = renderPersona(persona, org, { cli: "" }).split("\n", 1)[0];
			report((await c.readFile(path.join(persona.home, "AGENTS.md"))).startsWith(marker), name);
		});
	}
	await attempt("git", async () => {
		await c.readFile(path.join(home, ".git", "HEAD"));
		report(true, "git");
	});
	await attempt("policy", async () => checked("policy", validatePolicy(loadPolicy(JSON.parse(await c.readFile(P.policy))))));
	// The server knows where durable memory lives, so its state answers this check.
	await attempt("memory", async () => {
		const state = await c.get("/api/org/state");
		for (const persona of (state.personas ?? []).filter((entry) => entry.state !== "retired")) {
			report(true, `memory ${persona.id}${persona.memoryReady ? "" : ": first run pending"}`);
		}
	});

	if (c.opts.json) c.out(JSON.stringify({ ok: passed, lines }));
	else for (const line of lines) c.out(line);
	return passed ? 0 : 1;
}

/** One `persona.skills` change; without `--persona` the server takes the persona of the calling session. */
function skillChange(op) {
	return {
		pos: 1,
		may: ["persona"],
		run: (c) => c.command("persona.skills", { ...given(c.opts, { persona: "personaId" }), [op]: c.pos[0] },
			(result) => `ok ${result.personaId} ${result.unchanged ? "unchanged" : result.skills.length}`),
	};
}

// pos: positional count; need: flags with a value that must be given; may: optional ones; bool: switches.
export const VERBS = {
	init: {
		need: ["chief"],
		may: ["org", "model", "thinking"],
		bool: ["confidential", "paused"],
		many: "org",
		run(c) {
			const [chiefId, chiefName] = parts(c.opts.chief, 2, "chief");
			const orgs = (c.opts.org ?? []).map((text) => {
				const [id, name, headId, headName] = parts(text, 4, "org");
				return { id, name, head: { id: headId, name: headName } };
			});
			const args = { chief: { id: chiefId, name: chiefName }, orgs, ...given(c.opts, { model: "model", thinking: "thinking", confidential: "confidential", paused: "paused" }) };
			return c.command("registry.init", args, (result) => `ok ${result.home}`);
		},
	},
	status: { run: status },
	doctor: { run: doctor },
	"owner observe": {
		async run(c) {
			const summary = await runObserve({ agentDir: agentDir(c.env), home: orgHome(c.env), env: c.env, log: c.err, ...c.deps });
			const { sessions, ownerMessages, projects } = summary.recent;
			// The first source is this PC's sessions; the rest are the screen sources of the sources file.
			const screens = summary.sources.slice(1);
			const down = screens.filter(({ state }) => state !== "ok").length;
			c.out(c.opts.json ? JSON.stringify(summary) :
				`ok ${sessions} sessions ${ownerMessages} messages ${projects.length} projects ${screens.length} sources ${down} unavailable`);
		},
	},
	"owner learn": {
		need: ["file"],
		async run(c) {
			const items = await c.file();
			const args = Object.fromEntries(["preferences", "corrections"].filter((list) => items?.[list] !== undefined).map((list) => [list, items[list]]));
			return c.command("owner.learn", args, (result) => (result.changed ? `ok ${result.added} added` : "ok unchanged"));
		},
	},
	"owner forget": {
		need: ["list", "text"],
		run: (c) => c.command("owner.forget", given(c.opts, { list: "list", text: "text" }), ok),
	},
	"week place": {
		need: ["file"],
		async run(c) {
			const { week, placements } = await c.file();
			return c.command("week.place", { week, placements }, (result) => `ok ${result.week} ${result.placements} placements ${result.minutes} minutes`);
		},
	},
	"inquiry answer": {
		pos: 1,
		need: ["file"],
		run: async (c) => c.command("inquiry.answer", { docketId: c.pos[0], text: await c.text() }, (result) => `ok ${result.docketId}`),
	},
	"inquiry progress": {
		pos: 1,
		need: ["text"],
		run: (c) => c.command("inquiry.progress", { docketId: c.pos[0], text: c.opts.text }, (result) => `ok ${result.docketId} ${result.n}`),
	},
	"survey report": {
		need: ["file"],
		run: async (c) => c.command("survey.report", { report: await c.file() }, (result) => `ok ${result.surveyId}`),
	},
	"consultant hire": {
		need: ["name"],
		may: ["mission"],
		run: (c) => c.command("consultant.hire", given(c.opts, { name: "name", mission: "mission" }), (result) => `ok ${result.personaId}`),
	},
	"plan propose": {
		need: ["file"],
		run: async (c) => c.command("plan.propose", { plan: await c.file() }, (result) => `ok ${result.proposalId} ${result.revision}`),
	},
	"team add": {
		need: ["name", "head"],
		may: ["id", "budget"],
		run(c) {
			const budget = c.opts.budget === undefined ? undefined : Number(c.opts.budget);
			if (budget !== undefined && (!Number.isFinite(budget) || budget < 0)) throw new Usage("--budget needs a non-negative USD amount");
			const args = { ...given(c.opts, { name: "name", id: "id" }), head: { name: c.opts.head }, ...(budget === undefined ? {} : { budget }) };
			return c.command("team.add", args, (result) => `ok ${result.orgId} ${result.headId}`);
		},
	},
	"team rename": {
		pos: 2,
		run: (c) => c.command("team.rename", { org: c.pos[0], name: c.pos[1] }, (result) => `ok ${result.orgId}`),
	},
	"team remove": {
		pos: 1,
		run: (c) => c.command("team.remove", { org: c.pos[0] }, (result) => `ok ${result.orgId}`),
	},
	"startup resume": { run: (c) => c.command("startup.resume", {}, (result) => `ok ${result.epoch}`) },
	hire: {
		need: ["org", "name", "job"],
		may: ["model", "thinking", "budget", "preset"],
		run(c) {
			const budget = c.opts.budget === undefined ? undefined : Number(c.opts.budget);
			if (budget !== undefined && (!Number.isFinite(budget) || budget < 0)) throw new Usage("--budget needs a non-negative USD amount");
			const args = { ...given(c.opts, { org: "org", name: "name", job: "job", model: "model", thinking: "thinking", preset: "preset" }), budget };
			return c.command("persona.hire", args, (result) => `ok ${result.personaId}`);
		},
	},
	fire: {
		pos: 1,
		run: (c) => c.command("persona.fire", { personaId: c.pos[0] }, (result) => `ok ${result.personaId}`),
	},
	rename: {
		pos: 2,
		run: (c) => c.command("registry.rename", { personaId: c.pos[0], name: c.pos[1] }, (result) => `ok ${result.personaId}`),
	},
	update: {
		pos: 1,
		need: ["file"],
		run: async (c) => c.command("registry.update", { personaId: c.pos[0], patch: await c.file() }, (result) => `ok ${result.personaId} ${result.rev}`),
	},
	"skill list": {
		may: ["persona"],
		async run(c) {
			const query = c.opts.persona !== undefined ? `?persona=${encodeURIComponent(c.opts.persona)}`
				: c.session && !c.opts.owner ? `?session=${encodeURIComponent(c.session)}` : "";
			const catalog = await c.get(`/api/org/skills${query}`);
			if (c.opts.json) return c.out(JSON.stringify(catalog));
			const mine = new Set(catalog.mine ?? []);
			for (const skill of catalog.skills) {
				c.out([mine.has(skill.name) ? "*" : "-", skill.name, skill.source, skill.presets.join(",") || "-", skill.description].join("\t"));
			}
		},
	},
	"skill presets": {
		async run(c) {
			const { presets } = await c.get("/api/org/skills");
			if (c.opts.json) return c.out(JSON.stringify(presets));
			for (const preset of presets) c.out([preset.id, preset.name, preset.source, preset.skills.join(",")].join("\t"));
		},
	},
	"skill add": skillChange("add"),
	"skill remove": skillChange("remove"),
	"skill preset": skillChange("preset"),
	"order show": { pos: 1, run: (c) => show(c, "work") },
	"order ack": { pos: 1, run: (c) => c.command("work.ack", { workId: c.pos[0] }, ok) },
	"order progress": {
		pos: 1,
		need: ["text"],
		may: ["next-check"],
		run(c) {
			// A record keeps its times as epoch milliseconds; the flag takes the ISO time a person or an agent writes.
			const next = c.opts["next-check"];
			const nextCheck = next === undefined ? undefined : Date.parse(next);
			if (Number.isNaN(nextCheck)) throw new Usage("--next-check needs an ISO time");
			return c.command("work.progress", { workId: c.pos[0], ...given(c.opts, { text: "text" }), ...(nextCheck === undefined ? {} : { nextCheck }) }, okWork);
		},
	},
	"order coord": {
		pos: 1,
		need: ["need", "reason"],
		run: (c) => c.command("work.coord", { workId: c.pos[0], ...given(c.opts, { need: "need", reason: "reason" }) }, okWork),
	},
	"order report": {
		pos: 1,
		need: ["file"],
		run: async (c) => c.command("work.report", { workId: c.pos[0], report: await c.file() }, okWork),
	},
	"docket show": { pos: 1, run: (c) => show(c, "dockets") },
	"docket done": {
		pos: 1,
		may: ["note", "ask"],
		run: (c) => c.command("docket.done", { docketId: c.pos[0], ...given(c.opts, { note: "note", ask: "ask" }) }, ok),
	},
	assign: {
		pos: 1,
		need: ["to"],
		may: ["goal"],
		run: (c) => c.command("work.assign", { workId: c.pos[0], ...given(c.opts, { to: "assignee", goal: "goalId" }) }, okWork),
	},
	split: {
		pos: 1,
		need: ["file"],
		run: async (c) => c.command("work.split", { workId: c.pos[0], children: await c.file() }, okWork),
	},
	check: {
		pos: 1,
		may: ["rework"],
		bool: ["accept"],
		run(c) {
			const { accept = false, rework } = c.opts;
			if (accept === (rework !== undefined)) throw new Usage("check takes --accept or --rework <gap>");
			return c.command("work.check", { workId: c.pos[0], accept, ...given(c.opts, { rework: "gap" }) }, okWork);
		},
	},
	demand: {
		pos: 1,
		need: ["to", "defect", "want"],
		run: (c) => c.command("work.demand", { workId: c.pos[0], ...given(c.opts, { to: "to", defect: "defect", want: "want" }) }, ok),
	},
	decide: {
		pos: 1,
		may: ["choice", "reason"],
		bool: ["to-owner"],
		run(c) {
			const { choice, reason } = c.opts;
			const proposalId = c.pos[0];
			if (c.opts["to-owner"]) {
				if (choice !== undefined || reason !== undefined) throw new Usage("--to-owner takes no --choice or --reason");
				return c.command("proposal.escalate", { proposalId }, ok);
			}
			if (choice === undefined || reason === undefined) throw new Usage("decide takes --choice and --reason, or --to-owner");
			return c.command("proposal.answer", { proposalId, choice, reason }, ok);
		},
	},
	"propose-revise": {
		pos: 1,
		need: ["form", "file"],
		async run(c) {
			const proposalId = c.pos[0];
			const args = { ...(await c.file()), proposalId, form: c.opts.form };
			return c.command("proposal.revise", args, async () => {
				const { items } = await c.get("/api/org/proposals");
				return `ok ${proposalId} ${items.find((proposal) => proposal.id === proposalId).revisions.at(-1).n}`;
			});
		},
	},
	signal: { pos: 2, run: (c) => c.command("proposal.signal", { proposalId: c.pos[0], signal: c.pos[1] }, ok) },
	"goal set": {
		need: ["org", "file"],
		run: async (c) => c.command("goal.set", { org: c.opts.org, goal: await c.file() }, (result) => (result.proposalId ? okProposal(result) : "ok")),
	},
	"goal rm": {
		pos: 1,
		need: ["org"],
		run: (c) => c.command("goal.remove", { org: c.opts.org, id: c.pos[0] }, (result) => (result.proposalId ? okProposal(result) : "ok")),
	},
	"budget set": {
		pos: 2,
		run(c) {
			const usd = Number(c.pos[1]);
			if (c.pos[1].trim() === "" || !Number.isFinite(usd)) throw new Usage(`${c.pos[1]} is not an amount`);
			return c.command("budget.set", { id: c.pos[0], usd }, ok);
		},
	},
	"calendar put": { need: ["file"], run: async (c) => c.command("calendar.put", { item: await c.file() }, ok) },
	"calendar rm": { pos: 1, run: (c) => c.command("calendar.remove", { id: c.pos[0] }, ok) },
	"calendar sync": { need: ["org"], run: (c) => c.command("calendar.sync", { org: c.opts.org }, ok) },
	export: {
		need: ["org"],
		run: async (c) => c.out(JSON.stringify(await c.get(`/api/org/export?org=${encodeURIComponent(c.opts.org)}`))),
	},
	"add-remote": {
		need: ["id", "name", "base"],
		run: (c) => c.command("registry.addRemote", given(c.opts, { id: "id", name: "name", base: "base" }), (result) => `ok ${result.orgId}`),
	},
	metrics: {
		async run(c) {
			const found = await c.get("/api/org/metrics");
			if (c.opts.json) return c.out(JSON.stringify(found));
			for (const [name, value] of Object.entries(found)) c.out(`${name}\t${JSON.stringify(value)}`);
		},
	},
	"improve run": { run: (c) => c.command("improve.run", {}, (result) => `ok ${result.result}`) },
	"improve show": {
		async run(c) {
			const last = (await c.get("/api/org/cycles")).items.at(-1);
			if (c.opts.json) return c.out(JSON.stringify(last ?? null));
			c.out(last ? JSON.stringify(last, null, 2) : "none");
		},
	},
	"improve rollback": {
		async run(c) {
			const last = (await c.get("/api/org/cycles")).items.at(-1);
			return c.command("improve.rollback", { cycleId: last?.n }, (result) => `ok ${result.cycleId}`);
		},
	},
	open: { pos: 1, run: (c) => c.command("work.open", { workId: c.pos[0] }, (result) => `ok ${result.via}`) },
	pause: { run: (c) => c.command("kernel.pause", {}, () => "ok paused") },
	resume: { run: (c) => c.command("kernel.resume", {}, () => "ok running") },
};

function parse(argv) {
	const [first, second] = argv;
	const two = `${first} ${second}`;
	const name = Object.hasOwn(VERBS, two) ? two : Object.hasOwn(VERBS, first ?? "") ? first : null;
	if (!name) throw new Usage(first === undefined ? "a verb is required" : `unknown verb ${first}`);
	const spec = VERBS[name];
	const { pos = 0, need = [], may = [], bool = [], many } = spec;
	const options = {};
	for (const flag of [...need, ...may, "session"]) options[flag] = { type: "string", multiple: flag === many };
	for (const flag of [...bool, "owner", "json"]) options[flag] = { type: "boolean" };
	let parsed;
	try {
		parsed = parseArgs({ args: argv.slice(name.split(" ").length), options, allowPositionals: true, strict: true });
	} catch (error) {
		throw new Usage(error.message);
	}
	const { values, positionals } = parsed;
	if (positionals.length !== pos) throw new Usage(`${name} takes ${pos} argument(s)`);
	for (const flag of need) if (values[flag] === undefined) throw new Usage(`--${flag} is required`);
	for (const [flag, value] of Object.entries(values)) {
		if ([value].flat().some((entry) => typeof entry === "string" && entry.trim() === "")) throw new Usage(`--${flag} needs a value`);
	}
	return { spec, opts: values, pos: positionals };
}

/** `fetchImpl` and `runImpl` reach only `owner observe`'s screen sources; absent, it uses its defaults. */
export async function runOrg(argv, { call, out, err, env, cwd, readFile, uuid, sessionOf, fetchImpl, runImpl }) {
	try {
		const { spec, opts, pos } = parse(argv);
		const session = sessionOf(env, new Map(opts.session === undefined ? [] : [["session", opts.session]])).id;
		const c = {
			opts,
			pos,
			env,
			// A verb's return value is its exit code, so a print never hands one back.
			out: (line) => {
				out(line);
			},
			err: (line) => {
				err(line);
			},
			deps: Object.fromEntries(Object.entries({ fetchImpl, runImpl }).filter(([, value]) => value !== undefined)),
			session,
			readFile,
			async get(route) {
				const res = await call("GET", route);
				if (res.status !== 200) throw new Refused(res);
				return res.json;
			},
			async command(verb, args, line) {
				const body = { commandId: uuid(), verb, args };
				if (session) body.sessionId = session;
				if (opts.owner) body.owner = true;
				const res = await call("POST", "/api/org/cmd", body);
				if (res.status !== 200 || res.json?.ok !== true) throw new Refused(res, opts.json);
				c.out(opts.json ? JSON.stringify(res.json) : await line(res.json.result));
				if (!opts.json) for (const warning of res.json.warnings ?? []) err(warning);
			},
			async file() {
				try {
					return JSON.parse(await readFile(path.resolve(cwd, opts.file)));
				} catch (error) {
					throw new Usage(`--file ${opts.file}: ${error.message}`);
				}
			},
			async text() {
				try {
					return await readFile(path.resolve(cwd, opts.file), "utf8");
				} catch (error) {
					throw new Usage(`--file ${opts.file}: ${error.message}`);
				}
			},
		};
		return (await spec.run(c)) ?? 0;
	} catch (error) {
		if (error instanceof Usage) {
			err([`usage: ${error.message}`, ...ORG_USAGE.map((line) => `  ${line}`)].join("\n"));
			return 2;
		}
		if (error instanceof Refused) {
			err(error.message);
			return error.exit;
		}
		throw error;
	}
}
