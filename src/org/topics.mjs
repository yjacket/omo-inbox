import { OrgError } from "./store.mjs";

const EFFECTS = new Set(["adopted", "rejected", "conditional", "info", "deferred"]);
const MOVES = new Set(["open", "branch", "merge", "park", "resume", "close", "promote"]);

function fail(code, message) {
	throw new OrgError(code, message);
}

function requireNode(nodes, id) {
	const node = nodes.get(id);
	if (!node) fail("unknown_topic", `topic ${id} does not exist`);
	return node;
}

function requireTitle(event) {
	if (!event.title) fail("missing_title", `topic ${event.id} needs a title`);
}

function apply(event, nodes, order) {
	if (!MOVES.has(event.move)) fail("bad_move", `unknown move ${event.move}`);
	if (!event.id) fail("missing_id", "a topic move needs an id");
	if (event.move === "open" || event.move === "branch") {
		if (nodes.has(event.id)) fail("duplicate_topic", `topic ${event.id} already exists`);
	}
	if (event.move === "open") {
		requireTitle(event);
		nodes.set(event.id, {
			id: event.id,
			parent: null,
			title: event.title,
			question: event.question ?? event.title,
			state: "open",
			conclusion: null,
			effect: null,
			resume: null,
			promotedFrom: null,
			children: [],
		});
		order.push(event.id);
		return;
	}
	if (event.move === "branch") {
		requireTitle(event);
		if (!event.parent) fail("missing_parent", `branch ${event.id} needs a parent`);
		const parent = requireNode(nodes, event.parent);
		if (parent.state !== "open") fail("parent_not_open", `topic ${event.parent} is ${parent.state}`);
		const child = {
			id: event.id,
			parent: event.parent,
			title: event.title,
			question: event.question ?? event.title,
			state: "open",
			conclusion: null,
			effect: null,
			resume: null,
			promotedFrom: null,
			children: [],
		};
		nodes.set(event.id, child);
		parent.children.push(child);
		order.push(event.id);
		return;
	}
	const node = requireNode(nodes, event.id);
	if (event.move === "merge") {
		if (node.state !== "open") fail("not_open", `topic ${event.id} is ${node.state}`);
		if (!event.conclusion) fail("missing_conclusion", `merge of ${event.id} needs a conclusion`);
		if (!event.effect) fail("missing_effect", `merge of ${event.id} needs an effect`);
		if (!EFFECTS.has(event.effect)) fail("bad_effect", `unknown effect ${event.effect}`);
		node.state = "merged";
		node.conclusion = event.conclusion;
		node.effect = event.effect;
		return;
	}
	if (event.move === "park") {
		if (node.state !== "open") fail("not_open", `topic ${event.id} is ${node.state}`);
		const resume = event.resume;
		if (!resume || (!resume.when && !resume.condition)) fail("missing_resume", `park of ${event.id} needs a resume field`);
		node.state = "parked";
		node.resume = resume;
		return;
	}
	if (event.move === "resume") {
		// On an open topic this only records the return to it.
		if (node.state !== "parked" && node.state !== "open") fail("not_parked", `topic ${event.id} is ${node.state}`);
		node.state = "open";
		return;
	}
	if (event.move === "close") {
		if (node.state !== "open") fail("not_open", `topic ${event.id} is ${node.state}`);
		const openChild = node.children.find((child) => child.state === "open");
		if (openChild) fail("open_child", `topic ${event.id} still has open child ${openChild.id}`);
		node.state = "closed";
		return;
	}
	if (event.move === "promote") {
		if (node.parent === null) fail("already_root", `topic ${event.id} is already a root`);
		const siblings = nodes.get(node.parent).children;
		siblings.splice(siblings.indexOf(node), 1);
		node.promotedFrom = node.parent;
		node.parent = null;
	}
}

function reduce(events) {
	const nodes = new Map();
	const order = [];
	let lastSeq = 0;
	for (const event of events) {
		apply(event, nodes, order);
		const seq = Number(event.seq);
		if (Number.isFinite(seq) && seq > lastSeq) lastSeq = seq;
	}
	return { nodes, order, lastSeq };
}

function forest(nodes, order) {
	const roots = [];
	for (const id of order) {
		const node = nodes.get(id);
		node.children = [];
	}
	for (const id of order) {
		const node = nodes.get(id);
		if (node.parent === null) roots.push(node);
		else nodes.get(node.parent).children.push(node);
	}
	return roots;
}

export function applyMove(events, move) {
	const { nodes, order, lastSeq } = reduce(events);
	const event = {
		seq: lastSeq + 1,
		at: move.at ?? null,
		move: move.move,
		id: move.id,
		parent: move.move === "open" ? null : (move.parent ?? null),
		title: move.title ?? null,
		question: move.question ?? null,
		conclusion: move.conclusion ?? null,
		effect: move.effect ?? null,
		resume: move.resume ?? null,
		by: move.by ?? null,
		src: move.src ?? null,
	};
	apply(event, nodes, order);
	return event;
}

export function tree(events) {
	const { nodes, order } = reduce(events);
	return forest(nodes, order);
}

export function openList(events) {
	return tree(events).filter((node) => node.state === "open");
}

function subtree(node, out = []) {
	out.push(node);
	for (const child of node.children) subtree(child, out);
	return out;
}

// Merge, park and close leave a topic: the talk goes back to the nearest open ancestor, else to the root.
function topicAfter(event, nodes) {
	let node = nodes.get(event.id);
	if (event.move !== "merge" && event.move !== "park" && event.move !== "close") return node;
	while (node.parent !== null) {
		node = nodes.get(node.parent);
		if (node.state === "open") break;
	}
	return node;
}

export function whereAreWe(events, currentId) {
	const { nodes } = reduce(events);
	let current;
	if (currentId === null || currentId === undefined) {
		if (!events.length) fail("unknown_topic", "no topic exists");
		current = topicAfter(events[events.length - 1], nodes);
	} else {
		current = requireNode(nodes, currentId);
	}
	let root = current;
	while (root.parent !== null) root = requireNode(nodes, root.parent);
	const nodesInTree = subtree(root);
	return {
		root,
		current,
		decided: nodesInTree
			.filter((node) => node.state === "merged")
			.map((node) => ({ title: node.title, conclusion: node.conclusion })),
		open: nodesInTree.filter((node) => node !== root && node.state === "open"),
		parked: nodesInTree.filter((node) => node.state === "parked"),
	};
}

export function say(kind, node, root) {
	if (kind === "branch") return `"${node.title}" 갈래로 들어갑니다.`;
	if (kind === "parked") return `"${node.title}" 잠시 세워 둡니다.`;
	if (kind === "back") return `"${root.question}" 질문으로 돌아갑니다.`;
	fail("bad_kind", `unknown say kind ${kind}`);
}
