import fs from "node:fs";
import path from "node:path";
import { runObserve } from "../../src/org/observe.mjs";
import { chiefOnly } from "./org-world.mjs";
import { makeTmpHome } from "./tmp-home.mjs";

export const NOW = Date.parse("2026-12-14T12:00:00Z");
export const AT = Date.parse("2026-12-13T18:00:00Z");
export const DAY = 86_400_000;
export const line = (record) => `${JSON.stringify(record)}\n`;
export const msg = (text, { at = AT, role = "user", inputSource = "interactive" } = {}) =>
	line({ type: "message", timestamp: new Date(at).toISOString(), inputSource, message: { role, content: text } });

export function fixture(t) {
	const { home, cleanup } = makeTmpHome("org-observe-");
	t.after(cleanup);
	const agentDir = path.join(home, "agent");
	const orgHome = path.join(home, "org");
	const project = (name) => path.join(home, "projects", name);
	const session = (name, cwd, body) => {
		const file = path.join(agentDir, "sessions", "folder", `${name}.jsonl`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, line({ type: "session", timestamp: new Date(AT).toISOString(), cwd }) + body);
		return file;
	};
	const stored = (name) => JSON.parse(fs.readFileSync(path.join(orgHome, "office", "owner", `${name}.json`), "utf8"));
	const scan = (nowMs = NOW, options = {}) => runObserve({ agentDir, home: orgHome, nowMs, ...options });
	return { orgHome, project, session, stored, scan };
}

export async function surveyFixture(t) {
	const { project, session, scan } = fixture(t);
	session("one", project("large"), msg("first") + msg("second", { at: NOW - 30 * DAY }));
	session("two", project("small"), msg("first") + msg("outside", { at: NOW - 31 * DAY }));
	session("three", project("large"), msg("first"));
	const w = await chiefOnly();
	t.after(w.cleanup);
	w.clock = NOW;
	w.writeSummary(await scan());
	await w.tick();
	const survey = w.dockets().find(({ kind }) => kind === "survey");
	return { w, survey };
}
