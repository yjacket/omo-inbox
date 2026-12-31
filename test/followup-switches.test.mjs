import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createFollowupSwitches } from "../src/followup-switches.mjs";
import { DEFAULT_POLICY, loadPolicy } from "../src/org/policy.mjs";
import { makeTmpHome } from "./helpers/tmp-home.mjs";

test("session switches persist, clear to policy, and report their source", (t) => {
	const temp = makeTmpHome("followup-switches-");
	t.after(temp.cleanup);
	const file = path.join(temp.home, "data", "followup-switches.json");
	const switches = createFollowupSwitches({ file });
	const policy = loadPolicy({ followup: { rewrite: false } });
	assert.deepEqual(switches.get("s1"), {});
	assert.deepEqual(switches.effective("s1", policy), {
		rewrite: { on: false, source: "policy", policy: false },
		autoProceed: { on: true, source: "policy", policy: true },
	});
	switches.set("s1", { rewrite: true, autoProceed: false });
	assert.deepEqual(switches.get("s1"), { rewrite: true, autoProceed: false });
	assert.deepEqual(switches.effective("s1", policy), {
		rewrite: { on: true, source: "session", policy: false },
		autoProceed: { on: false, source: "session", policy: true },
	});
	switches.set("s1", { rewrite: null });
	assert.deepEqual(switches.effective("s1", policy).rewrite, { on: false, source: "policy", policy: false });
	assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.endsWith(".tmp")), false);
	assert.deepEqual(createFollowupSwitches({ file }).get("s1"), { autoProceed: false });
});

test("a corrupt switch file reads as empty", (t) => {
	const temp = makeTmpHome("followup-switches-corrupt-");
	t.after(temp.cleanup);
	const file = path.join(temp.home, "data", "followup-switches.json");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "{broken");
	const switches = createFollowupSwitches({ file });
	assert.deepEqual(switches.get("s1"), {});
	assert.equal(switches.effective("s1", DEFAULT_POLICY).rewrite.on, true);
});
