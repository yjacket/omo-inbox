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

// Freeze the supervisor at a file boundary before releasing the launch deadline.
export function stall(stage, pid) {
	return ({ prefix }, expire) => {
		fs.writeFileSync(`${prefix}.supervisor.json`, JSON.stringify({ pid }));
		fs.renameSync(`${prefix}.go`, `${prefix}.claimed`);
		if (stage === "spawning") fs.renameSync(`${prefix}.claimed`, `${prefix}.spawning`);
		expire();
	};
}

export function revokeAtClaim(t, prefix) {
	const rename = fs.renameSync;
	let supervisor;
	t.mock.method(fs, "renameSync", (from, to) => {
		rename(from, to);
		if (to === `${prefix}.claimed`) {
			supervisor = JSON.parse(fs.readFileSync(`${prefix}.supervisor.json`)).pid;
			rename(to, `${prefix}.cancelled`);
		}
	});
	return () => supervisor;
}
