import path from "node:path";
import { parseArgs } from "node:util";
import { renderPersona } from "./charter.mjs";
import { orgHome, orgPaths } from "./paths.mjs";
import { DEFAULT_POLICY, loadPolicy, validatePolicy } from "./policy.mjs";
import { decisionEffectLine, optionsOf } from "./proposals.mjs";
import { createRegistry } from "./registry.mjs";

/**
 * `inbox org` (plan todo 28): each verb builds one COMMAND for POST /api/org/cmd or reads a GET route.
 * The server decides who the caller is; this module only passes the session id and `--owner` on.
 */

export const ORG_USAGE = [
	"org init --chief <id>:<name> --org <id>:<name>:<headId>:<headName> [--org ...] [--model id] [--thinking level] [--confidential] [--paused]",
	"org status | doctor | metrics | pause | resume",
	"org hire --org o --id i --name n --role r --mission m --owns a,b [--not-owns a,b] [--thinking level] [--model id] [--runtime r] [--work workId]",
	"org hire-propose --file persona.json [--work workId]",
	"org approve|reject hire|retire|merge <id>",
	"org rename <id> <name> | update <personaId> --file patch.json",
	"org retire <id> --reason t [--successor id] | merge --from id --into id --reason t",
	"org order show|ack <workId>",
	"org order progress <workId> --text t [--next-check iso] | coord <workId> --need t --reason t | report <workId> --file report.json",
	"org docket show <id> | done <id> [--note t]",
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
const KINDS = new Set(["hire", "retire", "merge"]);

class Usage extends Error {}

class Refused extends Error {
	constructor(res) {
		super(res.status === 0 ? "server unreachable" : (res.json?.code ?? res.json?.error ?? `status ${res.status}`));
		this.exit = res.status === 0 ? 3 : 1;
	}
}

const ok = () => "ok";
const okProposal = (result) => `ok ${result.proposalId}`;
const okWork = (result) => `ok ${result.workId} ${result.state}`;
const list = (text) => text.split(",").map((entry) => entry.trim()).filter(Boolean);

function parts(text, count, flag) {
	const found = text.split(":");
	if (found.length !== count || found.some((part) => part.trim() === "")) throw new Usage(`--${flag} needs ${count} parts joined by ":"`);
	return found;
}

function kindOf(value) {
	if (!KINDS.has(value)) throw new Usage(`${value} is not hire, retire or merge`);
	return value;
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

// pos: positional count; need: flags with a value that must be given; may: optional ones; bool: switches.
function directCommand({ verb, args }) {
	const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
	const flag = (name, value) => value == null ? "" : ` --${name} ${quote(value)}`;
	if (verb === "registry.retire") return `inbox org retire ${quote(args.personaId)}${flag("successor", args.successor)}${flag("reason", args.reason)}`;
	if (verb === "registry.merge") return `inbox org merge${flag("from", args.from)}${flag("into", args.into)}${flag("reason", args.reason)}`;
	const { persona } = args;
	return `inbox org hire${flag("org", persona.org)}${flag("id", persona.id)}${flag("name", persona.name)}${flag("role", persona.role)}${flag("mission", persona.mission ?? "")}${flag("owns", persona.owns?.join(",") ?? "")}${flag("not-owns", persona.notOwns?.join(","))}${flag("model", persona.model)}${flag("thinking", persona.thinking)}${flag("runtime", persona.runtime)}${flag("work", args.workId)}`;
}

async function settleApproval(c, choice) {
	const [kind, id] = [kindOf(c.pos[0]), c.pos[1]];
	const { items } = await c.get(`/api/org/proposals?family=${kind}&state=open`);
	for (const proposal of items) {
		const choices = optionsOf(proposal);
		if (choices.find((option) => option.value === "reject")?.args?.id !== id) continue;
		const option = choices.find((entry) => entry.value === choice);
		if (!option) continue;
		const proposalId = proposal.id;
		const revision = proposal.revisions.at(-1).n;
		const cardEpoch = proposal.cardEpoch ?? 0;
		c.out(`${decisionEffectLine(proposal, option)} (rev ${revision})`);
		const { token } = await c.confirm({ subject: { type: "proposal", id: proposalId }, choice, revision, cardEpoch });
		return c.command("proposal.answer", { proposalId, revision, choice }, (result) =>
			`ok ${id} ${result.state}${result.directAction ? `\n${directCommand(result.directAction)}` : ""}`, token);
	}
	throw new Refused({ status: 404, json: { code: "not_found" } });
}

const VERBS = {
	init: {
		need: ["chief", "org"],
		may: ["model", "thinking"],
		bool: ["confidential", "paused"],
		many: "org",
		run(c) {
			const [chiefId, chiefName] = parts(c.opts.chief, 2, "chief");
			const orgs = c.opts.org.map((text) => {
				const [id, name, headId, headName] = parts(text, 4, "org");
				return { id, name, head: { id: headId, name: headName } };
			});
			const args = { chief: { id: chiefId, name: chiefName }, orgs, ...given(c.opts, { model: "model", thinking: "thinking", confidential: "confidential", paused: "paused" }) };
			return c.command("registry.init", args, (result) => `ok ${result.home}`);
		},
	},
	status: { run: status },
	doctor: { run: doctor },
	hire: {
		need: ["org", "id", "name", "role", "mission", "owns"],
		may: ["not-owns", "thinking", "model", "runtime", "work"],
		run(c) {
			const persona = given(c.opts, { org: "org", id: "id", name: "name", role: "role", mission: "mission", thinking: "thinking", model: "model", runtime: "runtime" });
			persona.owns = list(c.opts.owns);
			if (c.opts["not-owns"] !== undefined) persona.notOwns = list(c.opts["not-owns"]);
			return c.command("registry.hirePropose", { approve: true, persona, ...given(c.opts, { work: "workId" }) }, (result) => `ok ${result.personaId} ${result.state}`);
		},
	},
	"hire-propose": {
		need: ["file"],
		may: ["work"],
		async run(c) {
			const args = { persona: await c.file(), ...given(c.opts, { work: "workId" }) };
			return c.command("registry.hirePropose", args, okProposal);
		},
	},
	approve: {
		pos: 2,
		run: (c) => settleApproval(c, "accept"),
	},
	reject: {
		pos: 2,
		run: (c) => settleApproval(c, "reject"),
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
	retire: {
		pos: 1,
		need: ["reason"],
		may: ["successor"],
		run: (c) => c.command("registry.retire", { personaId: c.pos[0], ...given(c.opts, { reason: "reason", successor: "successor" }) }, (result) => `ok ${result.personaId} ${result.state}`),
	},
	merge: {
		need: ["from", "into", "reason"],
		run: (c) => c.command("registry.merge", given(c.opts, { from: "from", into: "into", reason: "reason" }), (result) => `ok ${result.personaId} ${result.state}`),
	},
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
		may: ["note"],
		run: (c) => c.command("docket.done", { docketId: c.pos[0], ...given(c.opts, { note: "note" }) }, ok),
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
	"improve run": { run: (c) => c.command("improve.run", {}, (result) => `ok ${result.cycleId ?? result.result}`) },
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

export async function runOrg(argv, { call, out, err, env, cwd, readFile, uuid, sessionOf }) {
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
			session,
			readFile,
			async get(route) {
				const res = await call("GET", route);
				if (res.status !== 200) throw new Refused(res);
				return res.json;
			},
			async confirm(args) {
				const res = await call("POST", "/api/org/confirm", args);
				if (res.status !== 200 || !res.json?.token) throw new Refused(res);
				return res.json;
			},
			async command(verb, args, line, confirm) {
				const body = { commandId: uuid(), verb, args };
				if (confirm) body.confirm = confirm;
				if (session) body.sessionId = session;
				if (opts.owner) body.owner = true;
				const res = await call("POST", "/api/org/cmd", body);
				if (res.status !== 200 || res.json?.ok !== true) throw new Refused(res);
				c.out(opts.json ? JSON.stringify(res.json) : await line(res.json.result));
			},
			async file() {
				try {
					return JSON.parse(await readFile(path.resolve(cwd, opts.file)));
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
