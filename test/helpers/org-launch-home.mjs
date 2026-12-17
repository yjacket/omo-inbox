import fs from "node:fs";
import path from "node:path";
import { makeTmpHome } from "./tmp-home.mjs";

// Other fixtures need an empty directory, including tests of missing config.
export function makeLaunchHome(prefix) {
	const tmp = makeTmpHome(prefix);
	const config = { orgLaunch: { mode: "headless" } };
	fs.writeFileSync(path.join(tmp.home, "config.json"), JSON.stringify(config));
	return { ...tmp, config };
}
