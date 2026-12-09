import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

test("gate 11: owner form DOM status shows refusals and successful warnings", async () => {
	const source = fs.readFileSync(new URL("../web/org.js", import.meta.url), "utf8");
	const take = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
	const submit = vm.runInNewContext(`${take("function setStatus(", "function noteLine(")}
${take("async function submit(", "// --- 팀")}
submit;`, { busy: new Set(), refusalText: (code) => code });
	const button = { setAttribute() {}, removeAttribute() {} };
	const status = { textContent: "", dataset: {} };
	await submit("model", button, status, async () => ({ ok: false, code: "effort_floor" }));
	const refusal = status.textContent;
	await submit("direct", button, status, async () => ({ ok: true, warnings: ["git_commit_failed"] }));
	assert.match(refusal, /effort_floor/);
	assert.match(status.textContent, /git_commit_failed/);
});
