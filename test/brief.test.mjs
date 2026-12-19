import test from "node:test";
import assert from "node:assert/strict";
import { makeTmpHome } from "./helpers/tmp-home.mjs";
import { createThreads } from "../src/threads.mjs";
import { buildBrief, speakable } from "../src/brief.mjs";

const START = Date.parse("2026-12-06T09:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

function setup(t, live = []) {
	const tmp = makeTmpHome("inbox-brief-");
	t.after(() => tmp.cleanup());
	const clock = { at: START };
	const liveSet = new Set(live);
	const threads = createThreads({ home: tmp.home, now: () => new Date(clock.at), isLive: (sid) => liveSet.has(sid) });
	return { home: tmp.home, clock, threads, liveSet };
}

function item(threads, sid, kind, { policy = "needs-you", headline = null, ask = null, meta = null, key } = {}) {
	const { item: created } = threads.createItem(sid, { kind, policy, dedupeKey: key ?? null, raw: { text: headline ?? "" }, meta });
	if (headline || ask) threads.addSummary(created.itemId, { headline, ask }, "model");
	return created;
}

const partOf = (brief, key) => brief.parts.find((part) => part.key === key);

test("each session gets its state and detail: 결정 기다림, 멈춤 (막힘, 중단함), 진행 중, 끝남", (t) => {
	const s = setup(t, ["ask", "blocked", "aborted", "busy"]);
	s.threads.setMeta("ask", { title: "브리핑 카드", product: "github.com/yjacket/omo-inbox" });
	item(s.threads, "ask", "question", { headline: "카드 위치", ask: "카드를 어디에 둘까요?" });
	item(s.threads, "ask", "board", { headline: "새 Review · 카드 모양" });
	s.threads.setMeta("blocked", { title: "배포 준비" });
	item(s.threads, "blocked", "blocked", { headline: "토큰이 없어 막혔습니다" });
	s.threads.setMeta("aborted", { title: "점검 작업" });
	item(s.threads, "aborted", "turn", { policy: "quiet", headline: "로그를 읽던 중", meta: { episode: { key: "e:1", closeReason: "aborted" } } });
	s.threads.setMeta("busy", { title: "테스트 정리" });
	item(s.threads, "busy", "progress", { policy: "progress", headline: "테스트를 돌리는 중" });
	s.threads.setMeta("gone", { title: "끝난 일" });
	item(s.threads, "gone", "done", { policy: "fyi", headline: "모두 끝냈습니다" });

	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START + 5 * MIN) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 5개, 결정 기다림 1, 멈춤 2, 진행 중 1, 끝남 1.");
	const texts = sessions.items.map((entry) => entry.text);
	assert.ok(texts.includes("브리핑 카드, 결정 기다림. 카드를 어디에 둘까요?"), texts.join("\n"));
	assert.ok(texts.includes("배포 준비, 멈춤. 막힘: 토큰이 없어 막혔습니다."), texts.join("\n"));
	assert.ok(texts.includes("점검 작업, 멈춤. 중단함: 로그를 읽던 중."), texts.join("\n"));
	assert.ok(texts.includes("테스트 정리, 진행 중. 지금: 테스트를 돌리는 중."), texts.join("\n"));
	assert.ok(texts.includes("끝난 일, 끝남. 모두 끝냈습니다."), texts.join("\n"));
	const card = sessions.items.find((entry) => entry.text.startsWith("브리핑 카드"));
	assert.deepEqual([card.href, card.product], ["/s/ask", "github.com/yjacket/omo-inbox"]);
});

test("live turns and completed goals without a pending ask count as 끝남", (t) => {
	const s = setup(t, ["turn", "goal"]);
	s.threads.setMeta("turn", { title: "끝난 작업" });
	const turn = item(s.threads, "turn", "turn", { headline: "테스트가 통과했습니다", meta: { episode: { key: "e:1", closeReason: "needs-you" } } });
	s.threads.setNext(turn.itemId, { state: "done" });
	s.threads.setMeta("goal", { title: "완료된 목표" });
	item(s.threads, "goal", "done", { headline: "목표를 달성했습니다", meta: { episode: { key: "e:2", closeReason: "done" } } });

	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 2개, 끝남 2.");
	assert.deepEqual(sessions.items.map((entry) => entry.text).sort(), [
		"끝난 작업, 끝남. 테스트가 통과했습니다.",
		"완료된 목표, 끝남. 목표를 달성했습니다.",
	]);
});

test("a stalled needs-you turn counts as 멈춤", (t) => {
	const s = setup(t, ["stalled"]);
	s.threads.setMeta("stalled", { title: "진행하던 목표" });
	item(s.threads, "stalled", "turn", {
		headline: "목표를 이어가지 못했습니다",
		meta: { stalled: true, episode: { key: "e:1", closeReason: "stalled" } },
	});

	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 1개, 멈춤 1.");
	assert.equal(sessions.items[0].text, "진행하던 목표, 멈춤. 진행 없음: 목표를 이어가지 못했습니다.");
});

test("only visible, inactive threads older than 48 h count toward the old-session summary", (t) => {
	const s = setup(t, ["shown"]);
	s.threads.setMeta("shown", { title: "보이는 세션" });
	item(s.threads, "shown", "progress", { policy: "progress", headline: "일하는 중" });
	s.clock.at = START - 49 * 60 * MIN;
	s.threads.setMeta("hid", { title: "숨긴 세션", hidden: true });
	item(s.threads, "hid", "progress", { policy: "progress", headline: "숨김" });
	s.threads.createItem("_notices", { kind: "notice", policy: "fyi", dedupeKey: "n:1", raw: { text: "공지" } });
	s.threads.setMeta("old", { title: "오래된 세션" });
	item(s.threads, "old", "done", { policy: "fyi", headline: "어제 끝남" });
	s.clock.at = START;

	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 1개, 진행 중 1. 그 밖에 오래된 세션 1개.");
	assert.deepEqual(sessions.items.map((entry) => entry.text), ["보이는 세션, 진행 중. 지금: 일하는 중."]);
	assert.equal(sessions.more, 0);
	assert.ok(brief.text.startsWith(`${sessions.line}\n`));
});

test("old blocked and stalled finals stay visible but an old abort does not", (t) => {
	const s = setup(t, ["abort"]);
	s.clock.at = START - 8 * DAY;
	s.threads.setMeta("blocked", { title: "배포 차단" });
	const blocked = item(s.threads, "blocked", "blocked", { headline: "토큰 확인이 필요합니다." });
	s.threads.setNext(blocked.itemId, { state: "blocked" });
	s.threads.setMeta("stalled", { title: "멈춘 목표" });
	const stalled = item(s.threads, "stalled", "turn", { headline: "검증이 멈췄습니다." });
	s.threads.setNext(stalled.itemId, { state: "stalled" });
	s.threads.setMeta("abort", { title: "중단한 작업" });
	item(s.threads, "abort", "turn", { policy: "quiet", headline: "로그를 읽던 중", meta: { episode: { closeReason: "aborted" } } });
	s.clock.at = START;
	const sessions = partOf(buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) }), "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 2개, 멈춤 2. 그 밖에 오래된 세션 1개.");
	assert.deepEqual(sessions.items.map((entry) => entry.text), [
		"배포 차단, 멈춤. 막힘: 토큰 확인이 필요합니다.",
		"멈춘 목표, 멈춤. 진행 없음: 검증이 멈췄습니다.",
	]);
});

test("completed reviews and reports are not decisions; an open next verdict can be", (t) => {
	const s = setup(t, ["publish", "plan"]);
	s.threads.setMeta("publish", { title: "공개 저장소 게시" });
	item(s.threads, "publish", "board", { headline: "공개 저장소 게시와 검증을 마쳤습니다." });
	const report = item(s.threads, "publish", "turn", { headline: "공개 저장소 게시와 검증을 마쳤습니다." });
	s.threads.setNext(report.itemId, { state: "done" });
	s.threads.setMeta("plan", { title: "계획 검토" });
	const plan = item(s.threads, "plan", "turn", { headline: "계획을 작성했습니다." });
	s.threads.setNext(plan.itemId, { state: "plan", reason: "계획 실행 대기" });
	const sessions = partOf(buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) }), "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 2개, 결정 기다림 1, 끝남 1.");
	assert.deepEqual(sessions.items.map((entry) => entry.text), [
		"계획 검토, 결정 기다림. 계획 실행 대기.",
		"공개 저장소 게시, 끝남. 공개 저장소 게시와 검증을 마쳤습니다.",
	]);
});

test("old inert waiting rows are counted, but a pending decision board has no age cutoff", (t) => {
	const s = setup(t, ["cache-old"]);
	s.clock.at = START - 8 * DAY;
	s.threads.setMeta("cache-old", { title: "캐시 만료 검증 시나리오 수정" });
	item(s.threads, "cache-old", "board", { headline: "세션 닫은 뒤 확인을 마쳤습니다." });
	s.threads.setMeta("review", { title: "승인할 작업" });
	const boards = [{ owner: "review", id: "261203-abcd", title: "레이아웃 선택", since: new Date(s.clock.at).toISOString() }];
	s.clock.at = START - 47 * 60 * MIN;
	s.threads.setMeta("recent", { title: "최근에 끝낸 일" });
	item(s.threads, "recent", "done", { policy: "fyi", headline: "완료했습니다." });
	const brief = buildBrief({ facts: s.threads.briefFacts(), boards, now: new Date(START) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 2개, 결정 기다림 1, 끝남 1. 그 밖에 오래된 세션 1개.");
	assert.deepEqual(sessions.items.map((entry) => entry.text), [
		"승인할 작업, 결정 기다림. 레이아웃 선택.",
		"최근에 끝낸 일, 끝남. 완료했습니다.",
	]);
	const decisions = partOf(brief, "decisions");
	assert.equal(decisions.line, "내 결정 기다림: 1건.");
	assert.deepEqual(decisions.items.map(({ text, href }) => [text, href]), [
		["Review, 레이아웃 선택. 8일째.", "/p/261203-abcd"],
	]);
});

test("eight-day-old final asks become one count, a six-day-old ask stays listed", (t) => {
	const s = setup(t);
	s.clock.at = START - 8 * DAY;
	const oldAsk = item(s.threads, "old-ask", "turn", { ask: "어느 쪽을 고를까요?" });
	s.threads.setNext(oldAsk.itemId, { state: "ask" });
	const oldPlan = item(s.threads, "old-plan", "turn", { headline: "계획을 작성했습니다." });
	s.threads.setNext(oldPlan.itemId, { state: "plan", reason: "계획 실행 대기" });
	item(s.threads, "old-done", "done", { policy: "fyi", headline: "완료했습니다." });

	s.clock.at = START - 6 * DAY;
	s.threads.setMeta("recent-ask", { title: "변경 범위" });
	const turn = item(s.threads, "recent-ask", "turn", { headline: "두 선택지가 있습니다." });
	s.threads.setNext(turn.itemId, { state: "ask", reason: "답을 기다립니다" });
	s.clock.at = START;

	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(s.clock.at) });
	const sessions = partOf(brief, "sessions");
	assert.equal(sessions.line, "지금 상태: 세션 1개, 결정 기다림 1. 그 밖에 오래된 세션 1개. 오래된 질문 2개.");
	assert.deepEqual(sessions.items.map((entry) => entry.text), ["변경 범위, 결정 기다림. 답을 기다립니다."]);
	assert.equal(sessions.more, 0);
	assert.equal(partOf(brief, "decisions").line, "내 결정 기다림: 없음.");
});

test("a final ask stays listed at seven days since the latest item", (t) => {
	const s = setup(t);
	s.clock.at = START - 8 * DAY;
	const turn = item(s.threads, "reply", "turn", { ask: "계속할까요?" });
	s.threads.setNext(turn.itemId, { state: "ask" });
	s.clock.at = START - 7 * DAY;
	item(s.threads, "reply", "progress", { policy: "progress", headline: "확인 중" });

	const at = (ms) => {
		s.clock.at = ms;
		return partOf(buildBrief({ facts: s.threads.briefFacts(), now: new Date(ms) }), "sessions");
	};
	assert.equal(at(START).line, "지금 상태: 세션 1개, 결정 기다림 1.");
	const later = at(START + 1);
	assert.equal(later.line, "지금 상태: 없음. 오래된 질문 1개.");
	assert.deepEqual(later.items, []);
});

test("an open question in brief facts has no brief age cutoff; the inbox still expires it", (t) => {
	const s = setup(t);
	s.clock.at = START - 8 * DAY;
	s.threads.setMeta("question", { title: "작업 범위" });
	item(s.threads, "question", "question", { ask: "어디까지 할까요?" });
	// The renderer receives an already open question, without changing the inbox's 24 h expiry policy.
	const openFacts = s.threads.briefFacts();
	const result = buildBrief({ facts: openFacts, now: new Date(START) });
	assert.deepEqual(partOf(result, "sessions").items.map((entry) => entry.text), ["작업 범위, 결정 기다림. 어디까지 할까요?"]);
	assert.equal(partOf(result, "decisions").line, "내 결정 기다림: 1건.");
	s.clock.at = START;
	const expired = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	assert.deepEqual(partOf(expired, "sessions").items, []);
	assert.equal(partOf(expired, "sessions").line, "지금 상태: 없음. 그 밖에 오래된 세션 1개.");
	assert.equal(partOf(expired, "decisions").line, "내 결정 기다림: 없음.");
});

test("recent owner activity makes an older session working until its new turn finishes", (t) => {
	const s = setup(t, ["work"]);
	s.clock.at = START - 60 * 60 * MIN;
	s.threads.setMeta("work", { title: "검증 이어가기" });
	item(s.threads, "work", "turn", { policy: "fyi", headline: "이전 점검을 마쳤습니다." });
	const sessions = () => partOf(buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) }), "sessions");
	s.clock.at = START - 5 * MIN;
	s.threads.activity("work", "agent-start", "system");
	assert.deepEqual(sessions().items, []);
	s.threads.activity("work", "terminal-input", "owner");
	assert.deepEqual(sessions().items.map((entry) => entry.text), ["검증 이어가기, 진행 중. 지금: 이전 점검을 마쳤습니다."]);
	s.clock.at = START;
	item(s.threads, "work", "turn", { policy: "fyi", headline: "다시 점검했습니다." });
	assert.deepEqual(sessions().items.map((entry) => entry.text), ["검증 이어가기, 끝남. 다시 점검했습니다."]);
});

test("brief titles never read the first prompt and speech discards broken separators", (t) => {
	const s = setup(t);
	s.threads.setMeta("tips", { firstRequest: "ulw set goal and work on the following" });
	item(s.threads, "tips", "done", { policy: "fyi", headline: "omo-tips-translate , : the \"Want the full story on any tip?…" });
	s.threads.setMeta("summary", { firstRequest: "Do not read this prompt" });
	const done = item(s.threads, "summary", "done", { policy: "fyi", headline: "확인을 마쳤습니다." });
	s.threads.addSummary(done.itemId, { title: "검증 작업", headline: "확인을 마쳤습니다." }, "model");
	const { items } = partOf(buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) }), "sessions");
	const tips = items.find((entry) => entry.href === "/s/tips");
	assert.equal(tips.text, "이름 없는 세션, 끝남. omo-tips-translate.");
	assert.equal(items.find((entry) => entry.href === "/s/summary").text, "검증 작업, 끝남. 확인을 마쳤습니다.");
});

test("a stored title may start with 요청 and legitimate question and note text keep separator chains", (t) => {
	const s = setup(t);
	s.threads.setMeta("work", { title: "요청: 작업 범위" });
	item(s.threads, "work", "question", { ask: "구분자 , : 뒤도 검사할까요?" });
	s.threads.defer("work", "구분자 , : 뒤도 확인하기");
	const result = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	assert.equal(partOf(result, "sessions").items[0].text, "요청: 작업 범위, 결정 기다림. 구분자 , : 뒤도 검사할까요?");
	assert.equal(partOf(result, "decisions").items[0].text, "질문, 요청: 작업 범위. 구분자 , : 뒤도 검사할까요? 방금.");
	assert.equal(partOf(result, "deferred").items[0].text, `구분자 , : 뒤도 확인하기. 요청: 작업 범위, ${new Date(START).getMonth() + 1}월 ${new Date(START).getDate()}일.`);
});

test("decisions list Reviews and open questions oldest first with their wait, at most 5 then 외 N건", (t) => {
	const s = setup(t, ["q"]);
	s.threads.setMeta("q", { title: "질문 세션", product: "dir/q-app" });
	for (let i = 0; i < 5; i++) {
		s.clock.at = START + i * 10 * MIN;
		item(s.threads, "q", "question", { headline: `질문 ${i}`, ask: `${i}번을 고를까요?` });
	}
	s.clock.at = START + 3 * 60 * MIN;
	const answered = item(s.threads, "q", "question", { headline: "답한 질문" });
	s.threads.answer(answered.itemId, { text: "A" });
	const boards = [{ id: "261206-abcd", title: "카드 모양", product: "github.com/example/app", since: new Date(START - 2 * 60 * MIN).toISOString() }];

	const brief = buildBrief({ facts: s.threads.briefFacts(), boards, now: new Date(START + 3 * 60 * MIN) });
	const decisions = partOf(brief, "decisions");
	assert.equal(decisions.line, "내 결정 기다림: 6건.");
	assert.equal(decisions.items.length, 5);
	assert.equal(decisions.more, 1);
	assert.deepEqual(decisions.items[0], { text: "Review, 카드 모양. 5시간째.", href: "/p/261206-abcd", product: "github.com/example/app" });
	assert.equal(decisions.items[1].product, "dir/q-app");
	assert.equal(decisions.items[1].text, "질문, 질문 세션. 0번을 고를까요? 3시간째.");
	assert.match(decisions.items[1].href, /^\/s\/q#i-\d{6}-[a-z0-9]{6}$/);
	assert.equal(decisions.items[4].text, "질문, 질문 세션. 3번을 고를까요? 2시간째.");
	assert.match(brief.text, /\n- 외 1건\.\n미뤄 둔 일: 없음\.$/);
});

test("deferred items outlive the session, leave on undefer and survive a rebuild", (t) => {
	const s = setup(t);
	s.threads.setMeta("work", { title: "음성 브리핑", product: "github.com/yjacket/omo-inbox" });
	const first = s.threads.defer("work", "  음성으로 읽어 주기 붙이기 ");
	const second = s.threads.defer("work", "폰 알림 문구 다듬기");
	assert.match(first.deferId, /^d-\d{6}-[a-z0-9]{6}$/);
	s.threads.closeSession("work");

	const again = createThreads({ home: s.home, now: () => new Date(s.clock.at) });
	const brief = buildBrief({ facts: again.briefFacts(), now: new Date(START) });
	const deferred = partOf(brief, "deferred");
	assert.equal(deferred.line, "미뤄 둔 일: 2건.");
	assert.deepEqual(deferred.items[0], {
		text: `음성으로 읽어 주기 붙이기. omo-inbox, 음성 브리핑, ${new Date(START).getMonth() + 1}월 ${new Date(START).getDate()}일.`,
		href: "/s/work",
		product: "github.com/yjacket/omo-inbox",
		deferId: first.deferId,
	});

	assert.deepEqual(again.undefer(first.deferId), { deferId: first.deferId, already: false });
	assert.deepEqual(again.undefer(first.deferId, "session"), { deferId: first.deferId, already: true });
	assert.deepEqual(buildBrief({ facts: again.briefFacts(), now: new Date(START) }).parts[2].items.map((entry) => entry.deferId), [second.deferId]);
	assert.throws(() => again.undefer("d-000000-nothere"), { code: "not_found" });
	assert.throws(() => again.defer("work", "   "), { code: "bad_input" });
	assert.throws(() => again.defer("work", "가".repeat(301)), { code: "bad_input" });
});

test("spoken text drops paths, URLs, ids, code and table marks and keeps the same lines as the parts", (t) => {
	assert.equal(speakable("C:\\dev\\repo\\a.mjs 를 고쳤고 `npm test` | 통과 https://x.test/y i-261206-abc123 261206-abcd 3f9a2c1e", 60), "를 고쳤고 통과");
	assert.equal(speakable("가".repeat(70), 60), `${"가".repeat(59)}…`);
	const s = setup(t);
	const brief = buildBrief({ facts: s.threads.briefFacts(), now: new Date(START) });
	assert.equal(brief.text, "지금 상태: 없음.\n내 결정 기다림: 없음.\n미뤄 둔 일: 없음.");
	assert.deepEqual(brief.parts.map((part) => [part.key, part.title, part.items.length, part.more]), [
		["sessions", "지금 상태", 0, 0],
		["decisions", "내 결정 기다림", 0, 0],
		["deferred", "미뤄 둔 일", 0, 0],
	]);
});

test("speakable cuts a long text only between whole letters, the ellipsis within the limit", () => {
	assert.equal(speakable("가나다라", 3), "가나…");
	assert.equal(speakable("𠮷𠮷𠮷", 4), "𠮷…");
	assert.equal(speakable("𠮷田𠮷田", 5), "𠮷田…");
	assert.equal(speakable("가👍🏽나", 5), "가…");
	assert.equal(speakable("𠮷𠮷", 2), "");
	for (let limit = 0; limit <= 12; limit++) {
		const said = speakable("𠮷田 👍🏽 가\u0301 검토", limit);
		assert.ok(said.isWellFormed() && said.length <= limit, `${limit}: ${JSON.stringify(said)}`);
	}
});

test("speakable drops a token that starts as a path whole and keeps a slash or a pair of words joined by one", () => {
	assert.equal(speakable("확인 /data/year=2026/month=LEAK 완료", Infinity), "확인 완료");
	assert.equal(speakable("확인 ~/x/LEAK ../y/LEAK C:\\x\\LEAK 완료", Infinity), "확인 완료");
	assert.equal(speakable("50 / 50, A/B 테스트", Infinity), "50 / 50, A/B 테스트");
	// A path inside brackets or quotes goes with them; a CJK sentence mark or a word glued after it stays.
	assert.equal(speakable("확인 (/data/xxxxx/year=2026/month=LEAK) 완료", Infinity), "확인 완료");
	assert.equal(speakable("확인 「C:\\x\\LEAK」 “https://h.invalid/a?q=LEAK” 완료", Infinity), "확인 완료");
	assert.equal(speakable("/tmp/a.csv。승인", Infinity), "。 승인");
	assert.equal(speakable("pwd=`LEAK`의！자료, password=x、확인", Infinity), "… 자료, … 확인");
	assert.equal(speakable("승인、'passwd: LEAK', 확인", Infinity), "승인、 '… 확인");
	assert.equal(speakable("/tmp/a.csv를 확인, https://h.invalid/LEAK에서 승인", Infinity), "를 확인, 에서 승인");
	assert.equal(speakable("/srv/a.csv값=LEAK /home/사용자/LEAK 완료", Infinity), "완료");
});
