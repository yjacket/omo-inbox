import { OrgError } from "./store.mjs";

/**
 * Goals per organization and the ranking of work items by them (plan todo 8).
 * Pure: no file access and no clock read; the caller supplies `nowMs`.
 */

const PERIODS = ["year", "quarter", "month", "week"];
const STATES = ["open", "met", "missed", "dropped"];
const FIELDS = new Set(["id", "period", "title", "target", "due", "state", "weight", "parent", "ownerMinutes", "channel"]);
const CHANNEL_ID = /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,19}$/u;
const CONTRIBUTION_ORDER = { critical: 0, direct: 1, support: 2, unmapped: 3 };

function bad(code, message) {
	throw new OrgError(code, message);
}

export function normalizeGoal(goal) {
	if (!goal || typeof goal !== "object" || Array.isArray(goal)) bad("bad_goal", "a goal object is required");
	if (Object.keys(goal).some((key) => !FIELDS.has(key))) bad("bad_goal", "unsupported goal field");
	if (goal.title !== undefined && typeof goal.title !== "string") bad("bad_goal", "goal title must be text");
	if (goal.target != null && typeof goal.target !== "string" && !Number.isFinite(goal.target)) bad("bad_goal", "goal target must be text or a finite number");
	if (goal.due != null && !(Number.isFinite(goal.due) || (typeof goal.due === "string" && Number.isFinite(Date.parse(goal.due))))) bad("bad_goal", "invalid goal due date");
	if (goal.parent != null && typeof goal.parent !== "string") bad("bad_goal", "goal parent must be an id");
	if (typeof goal.id !== "string" || goal.id.length === 0) bad("bad_goal", "the goal needs an id");
	if (!PERIODS.includes(goal.period)) bad("bad_period", `${goal.period} is not a goal period`);
	if (!Number.isInteger(goal.weight) || goal.weight < 1 || goal.weight > 5) {
		bad("bad_weight", `${goal.weight} is not a weight from 1 to 5`);
	}
	if (goal.state !== undefined && !STATES.includes(goal.state)) bad("bad_state", `${goal.state} is not a goal state`);
	const ownerMinutes = goal.ownerMinutes ?? 0;
	if (!Number.isInteger(ownerMinutes) || ownerMinutes < 0 || ownerMinutes > 10080) {
		bad("bad_goal", "ownerMinutes must be an integer from 0 to 10080");
	}
	if (ownerMinutes > 0 && goal.period !== "week") bad("bad_goal", "owner time needs a week goal");
	if (Object.hasOwn(goal, "channel") && (goal.period !== "week" || ownerMinutes === 0
		|| typeof goal.channel !== "string" || !CHANNEL_ID.test(goal.channel))) {
		bad("bad_goal", "channel needs a valid source id and owner time on a week goal");
	}
	return {
		id: goal.id,
		period: goal.period,
		title: typeof goal.title === "string" ? goal.title : "",
		target: goal.target ?? null,
		due: goal.due ?? null,
		state: goal.state ?? "open",
		weight: goal.weight,
		parent: goal.parent ?? null,
		...(ownerMinutes > 0 ? { ownerMinutes, channel: goal.channel ?? "here" } : {}),
	};
}

export function setGoal(goals, goal) {
	if (!Array.isArray(goals)) bad("bad_goal", "goals must be an array");
	const next = normalizeGoal(goal);
	const index = goals.findIndex((entry) => entry.id === next.id);
	if (index < 0) return [...goals, next];
	return goals.map((entry, at) => (at === index ? next : entry));
}

export function removeGoal(goals, id) {
	if (!Array.isArray(goals)) bad("bad_goal", "goals must be an array");
	return goals.filter((entry) => entry.id !== id);
}

export function contribution(item, goals, parentOf) {
	const listed = Array.isArray(goals) ? goals : [];
	if (typeof item?.goalId === "string" && item.goalId.length > 0) {
		const goal = listed.find((entry) => entry.id === item.goalId);
		return goal && goal.weight >= 4 ? "critical" : "direct";
	}
	const parent = typeof parentOf === "function" ? parentOf(item) : null;
	if (parent && typeof parent.goalId === "string" && parent.goalId.length > 0) return "support";
	return "unmapped";
}

function dueKey(due) {
	const at = typeof due === "string" ? Date.parse(due) : due;
	return Number.isFinite(at) ? at : Infinity;
}

export function rank(items, { goalsByOrg, nowMs } = {}) {
	if (!Array.isArray(items)) bad("bad_items", "items must be an array");
	const now = Number.isFinite(nowMs) ? nowMs : 0;
	const byId = new Map(items.map((item) => [item.id, item]));
	const parentOf = (item) => (item.parent ? byId.get(item.parent) ?? null : null);
	const decorated = items.map((item) => {
		const goals = goalsByOrg?.[item.org] ?? [];
		const due = dueKey(item.due);
		return {
			item,
			contribution: CONTRIBUTION_ORDER[contribution(item, goals, parentOf)],
			overdue: due < now ? 0 : 1,
			delta: due - now,
			due,
			createdAt: Number.isFinite(item.createdAt) ? item.createdAt : Infinity,
		};
	});
	decorated.sort((left, right) => {
		if (left.overdue !== right.overdue) return left.overdue - right.overdue;
		if (left.overdue === 0 && left.delta !== right.delta) return left.delta - right.delta;
		if (left.contribution !== right.contribution) return left.contribution - right.contribution;
		if (left.due !== right.due) return left.due - right.due;
		if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
		if (left.item.id === right.item.id) return 0;
		return left.item.id < right.item.id ? -1 : 1;
	});
	return decorated.map((entry) => entry.item);
}
