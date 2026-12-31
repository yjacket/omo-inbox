import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export function createFollowupSwitches({ file } = {}) {
	function load() {
		try {
			const value = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
			return value && value.v === 1 && value.sessions && typeof value.sessions === "object" && !Array.isArray(value.sessions)
				? value.sessions
				: {};
		} catch {
			return {};
		}
	}

	function get(sid) {
		return load()[sid] ?? {};
	}

	function set(sid, patch) {
		const sessions = load();
		const current = { ...(sessions[sid] ?? {}) };
		for (const key of ["rewrite", "autoProceed"]) {
			if (!(key in patch)) continue;
			if (patch[key] === null) delete current[key];
			else current[key] = patch[key];
		}
		if (Object.keys(current).length) sessions[sid] = current;
		else delete sessions[sid];
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
		fs.writeFileSync(temp, JSON.stringify({ v: 1, sessions }));
		fs.renameSync(temp, file);
		return current;
	}

	function effective(sid, policy) {
		const override = get(sid);
		return Object.fromEntries(["rewrite", "autoProceed"].map((key) => {
			const common = policy?.followup?.[key] !== false;
			return [key, typeof override[key] === "boolean" ? { on: override[key], source: "session", policy: common } : { on: common, source: "policy", policy: common }];
		}));
	}

	return { get, set, effective };
}
