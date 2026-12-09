import fs from "node:fs";
import path from "node:path";
import { renderPersona } from "../../src/org/charter.mjs";
import { memoryIdFor, personaHome } from "../../src/org/paths.mjs";

// Seed only test/QA homes; roster creation is no longer a product command.
export function seedPersona(root, details, { cli = "inbox" } = {}) {
	const file = path.join(root, "registry.json");
	const registry = JSON.parse(fs.readFileSync(file, "utf8"));
	const home = personaHome(root, details.org, details.id);
	const persona = { kind: "role", role: "role", mission: "", owns: [], notOwns: [], model: null, thinking: "high",
		runtime: "headless", budget: { period: "week", usd: 25 }, state: "active", rev: 1, predecessors: [], successors: [],
		createdAt: 0, ...details, home, memoryId: memoryIdFor(home) };
	registry.personas.push(persona);
	registry.rev += 1;
	fs.writeFileSync(file, JSON.stringify(registry, null, 2) + "\n");
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "AGENTS.md"), renderPersona(persona, registry.orgs.find(({ id }) => id === details.org), { cli }));
	return persona;
}
