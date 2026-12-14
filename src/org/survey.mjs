const EVIDENCE_KINDS = new Set(["session", "thread", "project", "count", "file", "commit", "memory"]);
const FORBIDDEN_KEYS = new Set(["text", "ocr", "url"]);

function object(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateReport(report) {
	const errors = [];
	const refuse = (path) => errors.push({ code: "bad_survey", path });
	const string = (value, path, { max = Infinity, oneLine = false } = {}) => {
		if (typeof value !== "string" || !value.trim() || value.length > max ||
			(oneLine && /[\r\n\u2028\u2029]/.test(value))) refuse(path);
	};
	const list = (value, path, max, item) => {
		if (!Array.isArray(value) || value.length === 0) {
			refuse(path);
			return;
		}
		if (value.length > max) refuse(path);
		value.forEach((entry, index) => item(entry, `${path}.${index}`));
	};
	if (!object(report)) {
		refuse("report");
		return errors;
	}
	string(report.summary, "summary", { max: 2000 });
	string(report.speakable, "speakable", { max: 400 });
	list(report.projects, "projects", 30, (project, at) => {
		if (!object(project)) {
			refuse(at);
			return;
		}
		string(project.name, `${at}.name`);
		string(project.what, `${at}.what`, { oneLine: true });
	});
	list(report.findings, "findings", 40, (finding, at) => {
		if (!object(finding)) {
			refuse(at);
			return;
		}
		string(finding.claim, `${at}.claim`, { oneLine: true });
		list(finding.evidence, `${at}.evidence`, Infinity, (evidence, at) => {
			if (!object(evidence)) {
				refuse(at);
				return;
			}
			if (!EVIDENCE_KINDS.has(evidence.kind)) refuse(`${at}.kind`);
			string(evidence.ref, `${at}.ref`);
			if (evidence.note !== undefined && typeof evidence.note !== "string") refuse(`${at}.note`);
		});
	});
	const pending = [[report, ""]];
	const visited = new WeakSet();
	while (pending.length) {
		const [value, at] = pending.pop();
		if (value === null || typeof value !== "object" || visited.has(value)) continue;
		visited.add(value);
		for (const [key, child] of Object.entries(value)) {
			const path = at ? `${at}.${key}` : key;
			if (FORBIDDEN_KEYS.has(key.toLowerCase())) refuse(path);
			pending.push([child, path]);
		}
	}
	return errors;
}
