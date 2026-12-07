import test from "node:test";
import assert from "node:assert/strict";
import { applyMove, openList, say, tree, whereAreWe } from "../src/org/topics.mjs";

function open(id, title, question = `${title}?`) {
	return { move: "open", id, title, question };
}

test("open creates an open root with its question", () => {
	const events = [applyMove([], open("t-1", "device", "기기를 어떻게 작게 유지하나?"))];
	assert.equal(events[0].seq, 1);
	assert.equal(events[0].parent, null);
	const roots = tree(events);
	assert.equal(roots.length, 1);
	assert.equal(roots[0].id, "t-1");
	assert.equal(roots[0].state, "open");
	assert.equal(roots[0].question, "기기를 어떻게 작게 유지하나?");
	assert.deepEqual(roots[0].children, []);
});

test("branch attaches an open child to an open parent", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "voice vendor" }));
	const roots = tree(events);
	assert.equal(roots[0].children.length, 1);
	assert.equal(roots[0].children[0].id, "t-2");
	assert.equal(roots[0].children[0].state, "open");
	const here = whereAreWe(events, "t-1");
	assert.equal(here.root.id, "t-1");
	assert.equal(here.current.id, "t-1");
	assert.deepEqual(here.open.map((node) => node.id), ["t-2"]);
});

test("branch needs an open parent", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "merge", id: "t-1", conclusion: "done", effect: "adopted" }));
	assert.throws(
		() => applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "late" }),
		(error) => error instanceof Error && error.code === "parent_not_open",
	);
	assert.throws(
		() => applyMove(events, { move: "branch", id: "t-3", title: "orphan" }),
		(error) => error instanceof Error && error.code === "missing_parent",
	);
});

test("merge marks the child and leaves the parent open with the conclusion listed", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "vendor" }));
	events.push(
		applyMove(events, {
			move: "merge",
			id: "t-2",
			parent: "t-1",
			conclusion: "openai-live stays",
			effect: "adopted",
		}),
	);
	const roots = tree(events);
	assert.equal(roots[0].state, "open");
	const child = roots[0].children[0];
	assert.equal(child.state, "merged");
	assert.equal(child.conclusion, "openai-live stays");
	assert.equal(child.effect, "adopted");
	const here = whereAreWe(events, "t-1");
	assert.deepEqual(here.decided, [{ title: "vendor", conclusion: "openai-live stays" }]);
	assert.deepEqual(here.open, []);
});

test("merge refuses without a conclusion or an effect", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "vendor" }));
	assert.throws(
		() => applyMove(events, { move: "merge", id: "t-2", effect: "adopted" }),
		(error) => error instanceof Error && error.code === "missing_conclusion",
	);
	assert.throws(
		() => applyMove(events, { move: "merge", id: "t-2", conclusion: "keep it" }),
		(error) => error instanceof Error && error.code === "missing_effect",
	);
});

test("park needs a resume field and resume reopens the node", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "vendor" }));
	assert.throws(
		() => applyMove(events, { move: "park", id: "t-2", resume: { linked: null } }),
		(error) => error instanceof Error && error.code === "missing_resume",
	);
	events.push(applyMove(events, { move: "park", id: "t-2", resume: { when: "2027-01-02" } }));
	assert.deepEqual(whereAreWe(events, "t-1").parked.map((node) => node.id), ["t-2"]);
	events.push(applyMove(events, { move: "resume", id: "t-2" }));
	assert.equal(whereAreWe(events, "t-1").parked.length, 0);
	assert.deepEqual(whereAreWe(events, "t-1").open.map((node) => node.id), ["t-2"]);
	assert.throws(
		() => applyMove(events, { move: "resume", id: "t-1" }),
		(error) => error instanceof Error && error.code === "not_parked",
	);
});

test("close is refused while a child is open and succeeds after the merge", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "vendor" }));
	assert.throws(
		() => applyMove(events, { move: "close", id: "t-1" }),
		(error) => error instanceof Error && error.code === "open_child",
	);
	events.push(
		applyMove(events, { move: "merge", id: "t-2", parent: "t-1", conclusion: "keep it", effect: "adopted" }),
	);
	events.push(applyMove(events, { move: "close", id: "t-1" }));
	assert.equal(tree(events)[0].state, "closed");
});

test("promote detaches a node to root with promotedFrom and a root cannot be promoted", () => {
	const events = [applyMove([], open("t-1", "device"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "voice vendor" }));
	events.push(applyMove(events, { move: "promote", id: "t-2" }));
	const roots = tree(events);
	const promoted = roots.find((node) => node.id === "t-2");
	assert.equal(promoted.parent, null);
	assert.equal(promoted.promotedFrom, "t-1");
	assert.deepEqual(openList(events).map((node) => node.id), ["t-1", "t-2"]);
	assert.equal(whereAreWe(events, "t-2").root.id, "t-2");
	assert.throws(
		() => applyMove(events, { move: "promote", id: "t-2" }),
		(error) => error instanceof Error && error.code === "already_root",
	);
});

test("whereAreWe with no current id lands on the newest topic", () => {
	const events = [applyMove([], open("t-1", "device", "기기를 어떻게 작게 유지하나?"))];
	events.push(applyMove(events, { move: "branch", id: "t-2", parent: "t-1", title: "vendor" }));
	assert.equal(whereAreWe(events).current.id, "t-2");
	assert.throws(
		() => whereAreWe(events, "t-9"),
		(error) => error instanceof Error && error.code === "unknown_topic",
	);
});

test("say names the branch title, the parked title and the root question", () => {
	const node = { title: "voice vendor" };
	const root = { question: "기기를 어떻게 작게 유지하나?" };
	assert.equal(say("branch", node, root).includes("voice vendor"), true);
	assert.equal(say("parked", node, root).includes("voice vendor"), true);
	assert.equal(say("back", node, root).includes("기기를 어떻게 작게 유지하나?"), true);
});
