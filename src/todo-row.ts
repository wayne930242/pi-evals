/** The single retained task projection for work, live labels and detectors. No command text or free-form metadata. */
import { safeName, titleOf } from "./schema.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
// Invalid names must not collide on the shared key "redacted".
export const named = (v: unknown) => (typeof v === "string" && v && safeName(v) === v ? v : undefined);

export type ItemStatus = "pending" | "in_progress" | "completed" | "deleted" | "handoff";
export interface TaskLite {
	id: number;
	status: ItemStatus;
	title: string;
	owner?: string;
	uid?: string;
	origin?: string;
	originId?: number;
	move?: { from: string; to: string; completed: boolean; moveId?: string };
	evidence: number;
	passes: number;
	firstPassed: boolean;
	graph?: string;
	train: boolean;
	shas: string[];
	refs: string[];
	blockedBy: number;
}

const CHILD_REF = /^child:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATUSES = new Set(["pending", "in_progress", "completed", "deleted"]);
const GRAPHS = new Set(["single-loop", "fan-out/fan-in", "orchestrator-worker"]);

/** A legacy `metadata.graph` as mains wrote it, normalised like sb's `graphOf`. */
export function legacyGraph(v: unknown): string | undefined {
	if (v === "orchestrator-worker") return v;
	if (v === "fan-out/fan-in" || v === "fan-out") return "fan-out/fan-in";
	if (v === "single" || (typeof v === "string" && v.startsWith("single-loop"))) return "single-loop";
	return undefined;
}

/** A todo's graph: its own field when it is a graph name, else its legacy metadata. */
export function graphOfTodo(todo: unknown): string | undefined {
	const t = obj(todo);
	if (typeof t.graph === "string" && GRAPHS.has(t.graph)) return t.graph;
	return legacyGraph(obj(t.metadata).graph);
}

export function liteOf(raw: unknown): TaskLite | undefined {
	const t = obj(raw);
	if (typeof t.id !== "number" || !Number.isInteger(t.id)) return undefined;
	const status = (STATUSES.has(String(t.status)) ? t.status : "pending") as ItemStatus;
	const evidence = Array.isArray(t.evidence) ? t.evidence.map(obj) : [];
	const shas: string[] = [], refs: string[] = [];
	let passes = 0;
	for (const e of evidence) {
		if (e.result === "pass") passes++;
		const sha = str(e.sha);
		if (sha && /^[0-9a-f]{6,40}$/i.test(sha) && !shas.includes(sha)) shas.push(sha);
		// Only child refs join a child to this item. Tool call ids need no storing.
		const ref = str(e.ref);
		if (ref && CHILD_REF.test(ref)) refs.push(ref);
	}
	const uid = named(t.uid);
	const origin = named(obj(t.origin).session);
	const originId = obj(t.origin).id;
	const moved = obj(t.moved);
	const from = named(moved.from), to = named(moved.to);
	return {
		id: t.id,
		status,
		title: titleOf(t.subject),
		owner: str(t.owner) ? safeName(t.owner) : undefined,
		uid,
		origin,
		originId: typeof originId === "number" && Number.isSafeInteger(originId) && originId > 0 ? originId : undefined,
		move: status === "deleted" && from && to ? { from, to, completed: moved.status === "completed", moveId: named(moved.moveId) } : undefined,
		evidence: evidence.length,
		passes,
		firstPassed: evidence[0]?.result === "pass",
		graph: graphOfTodo(t),
		train: !!obj(t.metadata).sb,
		// Retained across every checkpoint: trim the spare capacity of push-grown arrays.
		shas: shas.length ? shas.slice() : shas,
		refs: refs.length ? refs.slice() : refs,
		blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy.length : 0,
	};
}

/** A task's own key: its uid, else `<origin session>#<id>` for a task handed over from another session. */
export const ownKey = (task: TaskLite) => task.uid ?? (task.origin ? `${task.origin}#${task.originId ?? task.id}` : undefined);

export function activeKey(tasks: readonly TaskLite[], session: string): string | undefined {
	const task = tasks.find((x) => x.status === "in_progress");
	return task && (ownKey(task) ?? `${session}#${task.id}`);
}
