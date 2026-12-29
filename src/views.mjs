import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// The newest owner view of each Review page, and the revision whose default was first shown, kept apart from proposal events (see README "Follow-ups", "Board wake").
// A corrupt or unknown file reads as empty; a write goes to a temp file that is then renamed over the target.
export function createViews({ file, now = () => new Date() } = {}) {
	function load() {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
			if (parsed && parsed.v === 1 && parsed.views && typeof parsed.views === "object" && !Array.isArray(parsed.views)) {
				const shown = parsed.shown && typeof parsed.shown === "object" && !Array.isArray(parsed.shown) ? parsed.shown : {};
				return { views: parsed.views, shown };
			}
		} catch {
			// missing or corrupt file reads as no views
		}
		return { views: {}, shown: {} };
	}

	function save(data) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify({ v: 1, views: data.views, shown: data.shown }));
		fs.renameSync(tmp, file);
	}

	return {
		// Records the view at `now()` unless a newer view is already stored; returns the stored time.
		mark(proposalId) {
			const data = load();
			const at = now().toISOString();
			const known = data.views[proposalId];
			if (known && Date.parse(known) >= Date.parse(at)) return known;
			data.views[proposalId] = at;
			save(data);
			return at;
		},
		lastViewed(proposalId) {
			return load().views[proposalId] ?? null;
		},
		// Records that `rev`'s default was shown at `at` with the proceed time fixed then: the first time for a rev wins, a newer rev
		// replaces an older one. Returns the stored `{rev, at, source, proceedAt}`.
		markShown(proposalId, rev, at, source = "page", proceedAt = null) {
			const data = load();
			const known = data.shown[proposalId];
			if (known && known.rev >= rev) return known;
			data.shown[proposalId] = { rev, at, source, proceedAt };
			save(data);
			return data.shown[proposalId];
		},
		shown(proposalId) {
			return load().shown[proposalId] ?? null;
		},
		shownAt(proposalId, rev) {
			const known = load().shown[proposalId];
			return known && known.rev === rev ? known.at : null;
		},
		all() {
			return load().views;
		},
	};
}
