import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { HEAD, OWNER, setup } from "./helpers/org-world.mjs";

test("a stored registry card predating direct-action metadata can still be answered and performed separately", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	const persona = { id: "artist", org: "vlay", name: "Artist", role: "design", mission: "Make sketches", owns: ["sketches"] };
	const retire = { personaId: "dev", successor: "qa", reason: "Typed reason" };
	const merge = { from: "qa", into: "dev", reason: "Merge reason" };
	for (const [actor, stage, input, direct] of [
		[HEAD, "registry.hirePropose", { persona }, "registry.hirePropose"],
		[OWNER, "registry.retirePropose", retire, "registry.retire"],
		[OWNER, "registry.mergePropose", merge, "registry.merge"],
	]) {
		const { proposalId } = await w.ok(actor, stage, input);
		const file = path.join(w.home, "proposals", `${proposalId}.json`);
		const { offeredAction, ...old } = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.ok(offeredAction);
		fs.writeFileSync(file, JSON.stringify(old));
		const before = [w.registry(), w.items(), w.dockets(), w.stops.slice()];
		const { state, directAction } = await w.ok(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" });
		assert.equal(state, "answered");
		assert.deepEqual([w.registry(), w.items(), w.dockets(), w.stops], before);
		assert.equal(directAction.verb, direct);
		if (stage === "registry.hirePropose") {
			const { id, org, name, role, mission, owns } = directAction.args.persona;
			assert.deepEqual({ id, org, name, role, mission, owns }, persona);
			assert.equal(directAction.args.approve, true);
		} else {
			assert.deepEqual(directAction.args, input);
		}
	}
	const { id, directAction } = w.proposals().find(({ family }) => family === "hire");
	await w.ok(OWNER, directAction.verb, directAction.args);
	assert.equal(w.proposals().find((proposal) => proposal.id === id).state, "closed");
});
