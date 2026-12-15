import assert from "node:assert/strict";
import test from "node:test";
import { validateReport } from "../src/org/survey.mjs";

const REPORT = {
	summary: "Recent work spans two projects.",
	speakable: "Two projects.",
	projects: [{ name: "inbox", what: "Owner activity" }],
	findings: [{ claim: "Requests recur", evidence: [{ kind: "session", ref: "session-1", note: "Recent" }] }],
};

for (const field of ["summary", "speakable", "projects", "findings"]) {
	test(`a survey without ${field} is refused`, () => {
		const report = { ...REPORT };
		delete report[field];
		assert.deepEqual(validateReport(report), [{ code: "bad_survey", path: field }]);
	});
}

test("a finding needs nonempty evidence", () => {
	const report = structuredClone(REPORT);
	report.findings[0].evidence = [];
	assert.deepEqual(validateReport(report), [{ code: "bad_survey", path: "findings.0.evidence" }]);
});

for (const key of ["text", "TEXT", "ocr", "OCR", "url", "Url", "URL"]) {
	test(`a survey cannot include ${key} at the top level`, () => {
		assert.deepEqual(validateReport({ ...REPORT, [key]: "data" }), [{ code: "bad_survey", path: key }]);
	});
	test(`a survey cannot include ${key} even in nested extra fields`, () => {
		const report = { ...REPORT, extra: [{ details: { [key]: "data" } }] };
		assert.deepEqual(validateReport(report), [{ code: "bad_survey", path: `extra.0.details.${key}` }]);
	});
}

test("a complete report has no error", () => {
	assert.deepEqual(validateReport(REPORT), []);
});

test("survey shape, evidence kinds, counts and explicit length limits are enforced", () => {
	const report = {
		summary: "s".repeat(2001), speakable: "s".repeat(401),
		projects: Array.from({ length: 31 }, () => ({ name: " ", what: "one\ntwo" })),
		findings: Array.from({ length: 41 }, () => ({ claim: " ", evidence: [{ kind: "unknown", ref: "" }] })),
	};
	const errors = validateReport(report);
	assert.ok(errors.every(({ code }) => code === "bad_survey"));
	for (const path of ["summary", "speakable", "projects", "projects.0.name", "projects.0.what",
		"findings", "findings.0.claim", "findings.0.evidence.0.kind", "findings.0.evidence.0.ref"]) {
		assert.ok(errors.some((error) => error.path === path), path);
	}
	assert.deepEqual(validateReport([]), [{ code: "bad_survey", path: "report" }]);
});
