import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { OWNER, setup } from "./helpers/org-world.mjs";

test("stored registry cards predating direct-action metadata cannot be shown or answered", async (t) => {
	const w = await setup();
	t.after(w.cleanup);
	for (const [index, family] of ["hire", "retire", "merge", "succession"].entries()) {
		const proposalId = `p-261207-old00${index}`;
		const file = path.join(w.home, "proposals", `${proposalId}.json`);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify({ id: proposalId, family, org: "vlay", state: "open", answers: [] }));
		const snapshot = () => [w.registry(), w.items(), w.dockets(), w.stops.slice(), fs.readFileSync(file, "utf8")];
		const before = snapshot();
		assert.deepEqual(w.kernel.query.proposals({ id: proposalId }), []);
		assert.equal((await w.exec(OWNER, "proposal.answer", { proposalId, choice: "accept", via: "screen" })).ok, false);
		assert.deepEqual(snapshot(), before);
	}
});
