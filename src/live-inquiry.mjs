import { chiefLines } from "./live-facts.mjs";
import { TALK_MAX, TALK_TEXT_MAX } from "./org/inquiry.mjs";

export const INQUIRY_TOOLS = [
	["ask_chief", "Hand a question needing judgement, planning or research to the chief's own session. Returns at once; the answer comes later.", { intent: { type: "string" } }, ["intent"]],
	["chief_status", "What the chief's own session works on now and what it finished.", {}],
];

const REFUSALS = {
	no_chief: "총괄이 없습니다.",
	paused: "팀이 멈춰 있어 총괄에게 넘길 수 없습니다.",
	chief_budget: "총괄의 예산이 다 차서 넘길 수 없습니다.",
	inquiry_limit: "총괄이 처리 중인 요청이 세 건이라 더 넘길 수 없습니다.",
};

const item = (id, stored) => ({ id, turnId: `chief-${id}`, ...stored });

export function storedInquiries(state) {
	return Object.entries(state.inquiries ?? {}).map(([id, stored]) => item(id, stored));
}

// A late answer keeps the original turn id. The log is append-only; use the latest saved speech for that turn.
export function inquiryTurns(turns, state) {
	if (!state.inquiries) return turns;
	return turns.map((turn) => {
		const stored = turn.via === "chief" && state.inquiries[turn.turnId.slice("chief-".length)];
		return stored ? { ...turn, text: stored.say } : turn;
	});
}

export function createLiveInquiry({
	org, command, now, resumeMs, watchMs, setTimer, clearTimer, model, policy, speak, refused, replyText,
	serial, loadState, saveState, readTurns, record,
}) {
	const held = new Set();

	async function ask(convId, id, intent) {
		const from = now() - resumeMs;
		const talk = readTurns(convId).filter((turn) => turn.final && turn.at >= from).slice(-TALK_MAX)
			.map(({ role, text }) => ({ role, text: [...text].slice(0, TALK_TEXT_MAX).join("") }));
		const opened = await command(convId, id, "inquiry.open", { convId, intent, talk });
		if (!opened.ok) return refused(opened.code, REFUSALS[opened.code]);
		const prefix = opened.result.existing ? "이미 총괄에게 넘긴 요청입니다" : "총괄에게 넘겼습니다";
		return { ok: true, speech: speak(`${prefix}: ${intent}`), inquiry: { id: opened.result.docketId } };
	}

	async function status() {
		return { ok: true, speech: speak(chiefLines(await org.query.state(), now()).join("\n")) };
	}

	async function shorten(text) {
		const { models, thinking } = policy().voice.brain;
		let reply;
		try {
			reply = await model.complete({
				purpose: "inquiry", models, thinking,
				systemPrompt: "총괄의 답을 말로 전할 한두 문장으로 줄이세요. 결론부터 말하고 숫자와 이름은 그대로 두며 내용을 보태지 마세요. 요약문만 출력하세요.",
				prompt: text,
			});
		} catch {
			return speak(text);
		}
		const short = reply?.ok && typeof reply.text === "string" ? replyText(reply.text) : null;
		return (typeof short === "string" && speak(short)) || speak(text);
	}

	async function make({ state, intent, text }) {
		const answered = state === "answered";
		const say = speak(answered ? `총괄의 답: ${await shorten(text)}` : `총괄이 아직 답하지 못했습니다: ${intent}`);
		const title = answered ? "총괄의 답" : "총괄의 답 없음";
		const lines = answered ? [intent, ...text.split(/\r?\n/).filter((line) => line.trim())] : [intent];
		return { state, intent, say, card: { title, lines, href: null } };
	}

	async function deliver(convId) {
		if (!org.exists()) return [];
		const rows = await org.query.inquiries({ convId });
		const closed = rows.filter(({ state, toldAt }) => toldAt === null && (state === "answered" || state === "unanswered"));
		if (!closed.length) return [];
		const state = loadState(convId);
		state.inquiries ??= {};
		const items = [];
		for (const row of closed.reverse()) {
			const { id } = row;
			if (state.inquiries[id]?.state !== row.state) {
				const stored = await make(row);
				record(convId, { turnId: `chief-${id}`, role: "assistant", via: "chief", text: stored.say, final: true });
				state.inquiries[id] = stored;
				saveState(convId, state);
			}
			items.push(item(id, state.inquiries[id]));
		}
		return items;
	}

	// Register before querying so a concurrent answer cannot fall between the read and the wait.
	// Only the check runs in the conversation queue: an idle page must never block an owner turn.
	function inquiries({ convId }) {
		return new Promise((resolve, reject) => {
			const entry = {
				settle(items, error) {
					if (!held.delete(entry)) return;
					clearTimer(timer);
					if (error) reject(error);
					else resolve({ items });
				},
				async check() {
					try {
						const items = await serial(convId, () => held.has(entry) ? deliver(convId) : []);
						if (items.length) entry.settle(items);
					} catch (error) {
						entry.settle([], error);
					}
				},
			};
			const timer = setTimer(() => entry.settle([]), watchMs);
			held.add(entry);
			entry.check();
		});
	}

	function inquiriesChanged() {
		return Promise.all([...held].map((entry) => entry.check()));
	}

	function close() {
		for (const entry of held) entry.settle([]);
	}

	return { ask, status, inquiries, inquiriesChanged, close };
}
