const cropJoin = (dir, file) => (!dir ? file : dir.endsWith("/") ? `${dir}${file}` : `${dir}/${file}`);

// `custom` is every question's 직접 입력 option; its typed text is the answer.
export const answerLabel = (question, value, text) => {
	if (value === "custom" && typeof text === "string") return `직접 입력: ${text}`;
	const option = question?.options?.find((o) => o.value === value);
	return option ? option.label : value;
};

const answerLine = (board, answers, texts) => {
	const questions = Array.isArray(board?.questions) ? board.questions : [];
	return Object.entries(answers ?? {})
		.map(([qid, value]) => {
			const question = questions.find((q) => q.id === qid);
			return `${question ? question.text : qid} -> ${answerLabel(question, value, texts?.[qid])}`;
		})
		.join("; ");
};

const revLabel = (summary, rev) => (summary?.kind === "report" ? `갱신 ${rev}` : `${rev}안`);

export const MARK_TOOL_LABELS = { box: "네모", ellipse: "동그라미", arrow: "화살표", pin: "번호", text: "글자" };

const pct = (value) => `${Math.round(value * 100)}%`;
const point = (x, y) => `(${pct(x)}, ${pct(y)})`;

/** A mark's place in percent of its frame, from the top-left corner. A mark without `tool` is a box. */
export function markWhere(mark) {
	const tool = mark.tool ?? "box";
	if (tool === "arrow") return `${point(mark.x, mark.y)} -> ${point(mark.x2, mark.y2)}`;
	if (tool === "pin" || tool === "text") return point(mark.x, mark.y);
	return `x ${Math.round(mark.x * 100)}-${pct(mark.x + mark.w)}, y ${Math.round(mark.y * 100)}-${pct(mark.y + mark.h)}`;
}

/** One mark as the feedback message and `inbox show` print it. */
export function markLine(mark, cropDir) {
	const tool = mark.tool ?? "box";
	let line = `표시 ${mark.n} (${mark.frame}) ${MARK_TOOL_LABELS[tool] ?? tool} `;
	if (tool === "text") line += `${JSON.stringify(mark.text ?? "")} `;
	line += markWhere(mark);
	if (mark.comment) line += `: ${mark.comment}`;
	if (mark.crop) line += ` | 그림: ${cropJoin(cropDir, mark.crop)}`;
	return line;
}

/** One marked frame drawn whole with its marks. */
export function viewLine(view, cropDir) {
	return `전체 그림 (${view.frame}, 표시 ${view.marks.join(", ")}): ${cropJoin(cropDir, view.image)}`;
}

const verdictLabel = (verdict) => (verdict === "approve" ? "승인" : verdict === "ack" ? "확인" : "재요청");

export function feedbackMessage({ summary, board, event, url, cropDir, cli }) {
	const lines = [
		`[omo-inbox] 의견이 왔습니다: ${summary.title} (${summary.id}, ${revLabel(summary, event.rev)}, #${event.seq})`,
		`판단: ${verdictLabel(event.verdict)}`,
	];
	const answers = answerLine(board, event.answers, event.answerTexts);
	if (answers) lines.push(`답: ${answers}`);
	if (event.comment) lines.push(`전체 의견: ${event.comment}`);
	for (const mark of event.marks ?? []) lines.push(markLine(mark, cropDir));
	for (const view of event.views ?? []) lines.push(viewLine(view, cropDir));
	if (event.rev < summary.rev) {
		lines.push(`현재 안은 ${revLabel(summary, summary.rev)}입니다 (이 의견은 ${revLabel(summary, event.rev)} 기준)`);
	}
	if (url) lines.push(`보기: ${url}`);
	if (event.verdict === "change") {
		lines.push(`처리: ${cli} show ${summary.id} 로 전체를 읽고 ${cli} revise 로 수정안을 올리세요. 재요청은 승인이 아닙니다: 확정하거나 작업을 시작하지 마세요.`);
	} else {
		lines.push(`처리: ${cli} show ${summary.id} 로 전체를 읽고 ${cli} reply / revise / close 로 답하세요.`);
	}
	return lines.join("\n");
}

export function pendingNotice(items, cli) {
	if (!items || items.length === 0) return null;
	const lines = [`[omo-inbox] 이 워크트리에 답을 기다리는 Review가 ${items.length}건 있습니다.`];
	for (const item of items) {
		lines.push(`- ${item.title} (${item.id}) ${item.url} -> ${cli} show ${item.id}`);
	}
	return lines.join("\n");
}

// IS-16: `🙋 N` counts sessions waiting on the user, `🤖 M` counts this session's boards waiting on the session.
// A zero side is left out; the extension shows `Inbox 서버 꺼짐` itself when the server is down.
export function footerText({ waiting, boards }) {
	return [waiting ? `🙋 ${waiting}` : "", boards ? `🤖 ${boards}` : ""].filter(Boolean).join(" ");
}
