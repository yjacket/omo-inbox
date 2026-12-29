import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// The newest owner view of each Review page, kept apart from proposal events (see README "Follow-ups").
// A corrupt or unknown file reads as empty; a write goes to a temp file that is then renamed over the target.
export function createViews({ file, now = () => new Date() } = {}) {
	function load() {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
			if (parsed && parsed.v === 1 && parsed.views && typeof parsed.views === "object" && !Array.isArray(parsed.views)) {
				return parsed.views;
			}
		} catch {
			// missing or corrupt file reads as no views
		}
		return {};
	}

	function save(views) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ v: 1, views }));
		fs.renameSync(tmp, file);
	}

	return {
		// Records the view at `now()` unless a newer view is already stored; returns the stored time.
		mark(proposalId) {
			const views = load();
			const at = now().toISOString();
			const known = views[proposalId];
			if (known && Date.parse(known) >= Date.parse(at)) return known;
			views[proposalId] = at;
			save(views);
			return at;
		},
		lastViewed(proposalId) {
			return load()[proposalId] ?? null;
		},
		all() {
			return load();
		},
	};
}
