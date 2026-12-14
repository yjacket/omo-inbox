import crypto from "node:crypto";
import { makeId } from "./store.mjs";

const MAX_ROUNDS = 3;

function stageKind(stage, proposalId) {
	if (stage === "survey") return "survey";
	if (stage === "consult") return proposalId === null ? "consult" : "revise";
	return null;
}

function ofRoundKind(docket, kind, proposalId) {
	return kind !== null && docket.kind === kind && (kind !== "revise" || docket.subject?.id === proposalId);
}

export function startupView({ registry, proposals, dockets, state }) {
	const proposal = proposals.find(({ family, state }) => family === "orgplan" &&
		["open", "parked", "revising"].includes(state));
	const consultant = registry.personas.find(({ kind, state }) => kind === "consultant" && state === "active");
	let stage;
	if (proposal) stage = proposal.state === "revising" ? "consult" : "plan";
	else if (consultant) stage = "consult";
	else if (!registry.orgs.some(({ remote }) => remote == null)) stage = "survey";
	else if (state) stage = "done";
	else return null;
	const proposalId = proposal?.id ?? null;
	const kind = stageKind(stage, proposalId);
	const since = state?.since ?? null;
	const round = 1 + (since === null ? 0 : dockets.filter((docket) => ofRoundKind(docket, kind, proposalId) &&
		docket.createdAt >= since && (docket.state === "done" || docket.state === "failed")).length);
	return { stage, held: kind === null ? null : state?.held ?? null, epoch: state?.epoch ?? 1, since, round,
		consultantId: consultant?.id ?? null, proposalId };
}

export function planStartup({ registry, proposals, dockets, state, nowMs }) {
	let view = startupView({ registry, proposals, dockets, state });
	const out = { view, state: state ?? null, dockets: [], notices: [], observe: "daily" };
	if (!view) return out;
	if (!state) {
		state = { v: 1, epoch: 1, since: nowMs, held: null, noticed: {} };
		out.state = state;
		view = startupView({ registry, proposals, dockets, state });
		out.view = view;
	}
	const { stage, epoch, since, round, consultantId, proposalId } = view;
	const offer = (key, urgency, title, body) => {
		if (!Object.hasOwn(state.noticed, key)) out.notices.push({ key, urgency, title, body, href: "/org#startup" });
	};
	if (stage === "survey") offer(`startup:survey:${epoch}`, "soon", "조사 시작", "총괄비서가 최근 일을 조사합니다.");
	if (consultantId !== null) offer(`startup:consultant:${consultantId}`, "soon", "컨설턴트 합류", "컨설턴트가 조직안을 준비합니다.");

	const kind = stageKind(stage, proposalId);
	if (!view.held && kind !== null &&
		!dockets.some((docket) => ofRoundKind(docket, kind, proposalId) && ["queued", "launched"].includes(docket.state))) {
		if (round > MAX_ROUNDS) {
			out.state = { ...state, held: "stalled" };
			out.view = { ...view, held: "stalled" };
		} else {
			const personaId = kind === "survey" ?
				registry.personas.find(({ kind, state }) => kind === "chief" && state === "active")?.id : consultantId;
			if (personaId) {
				const subject = kind === "revise" ? { type: "proposal", id: proposalId } : { type: "startup", id: kind };
				const facts = { epoch, round };
				if (kind === "revise") facts.revision = proposals.find(({ id }) => id === proposalId).revisions.at(-1).n;
				// The date in makeId must be as stable as its hash, even across midnight.
				const digest = () => crypto.createHash("sha256").update(JSON.stringify([kind, epoch, since, round, subject.id])).digest();
				out.dockets.push({
					id: makeId("k", since, digest), kind, org: "office", personaId, subject,
					workId: null, proposalId: kind === "revise" ? proposalId : null, facts, attempt: 0,
					launchedAt: null, state: "queued", sessionId: null, createdAt: nowMs, result: null,
				});
				if (kind === "survey") out.observe = "force";
			}
		}
	}
	if (out.view.held === "stalled") offer(`startup:stalled:${epoch}`, "now", "시작 대기", "조직 시작을 다시 진행할 수 있습니다.");
	return out;
}
