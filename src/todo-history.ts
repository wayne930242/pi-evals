/** One file-order pass over pi's entry tree. Only checkpoints and changed rows survive a feed, not expanded lists. */
import { liteOf, type TaskLite } from "./todo-row.ts";
import { legacyList, validBatch } from "./todo-validation.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === "object" ? v as Obj : {};
const MAX_DELTAS = 31;

interface Revision {
	id?: string;
	index: number;
	depth: number;
	maxId: number;
	rows: TaskLite[];
	base?: Revision;
}

/** Work and the detectors share the projection. Only the current entry carries a change. */
export interface TodoFrame {
	current?: Revision;
	change?: { pred: number; delta: boolean; rows: TaskLite[]; receipts: unknown[] };
}

/** Replacing a Map value preserves its position; a new id goes at the end in wire order. */
export function tasksOf(revision: Revision): TaskLite[] {
	if (!revision.base) return revision.rows;
	const chain: Revision[] = [];
	for (let r: Revision | undefined = revision; r; r = r.base) chain.push(r);
	const tasks = new Map<number, TaskLite>();
	for (const r of chain.reverse()) for (const row of r.rows) tasks.set(row.id, row);
	return [...tasks.values()];
}

export class TodoHistory {
	private at = new Map<string, Revision | undefined>();
	private last?: Revision;
	private next = 0;

	feed(raw: unknown): TodoFrame {
		const e = obj(raw);
		const id = typeof e.id === "string" && e.id ? e.id : undefined;
		// A missing parent field occurs in flat transcripts. An explicit null starts a new root.
		const prev = e.parentId === undefined ? this.last : typeof e.parentId === "string" ? this.at.get(e.parentId) : undefined;
		const delta = e.customType === "todo/delta-v1";
		const frame: TodoFrame = { current: prev };
		if (e.type === "custom" && (delta || e.customType === "todo/v1")) this.apply(frame, id, delta, obj(e.data));
		if (id) this.at.set(id, frame.current);
		this.last = frame.current;
		return frame;
	}

	private apply(frame: TodoFrame, id: string | undefined, delta: boolean, data: Obj): void {
		const prev = frame.current;
		if (delta && (!id || !prev?.id || prev.id !== data.base || prev.depth >= MAX_DELTAS || this.at.has(id))) return;
		const raw = delta ? data.changes : data.tasks;
		if (!Array.isArray(raw)) return;
		const valid = validBatch(data, raw, delta);
		if (!valid && (delta || !legacyList(data, raw))) return;

		const base = delta ? prev : undefined;
		let maxId = base?.maxId ?? 0;
		const rows: TaskLite[] = [];
		const seen = new Set<number>();
		for (const task of raw) {
			const row = liteOf(task);
			if (!row) return;
			rows.push(row);
			seen.add(row.id);
			maxId = Math.max(maxId, row.id);
		}
		const unique = seen.size === rows.length;
		if (delta && (!unique || typeof data.nextId !== "number" || data.nextId <= maxId)) return;
		// Legacy rows and checkpoints with duplicate ids remain readable, but cannot seed a delta.
		frame.current = { id: valid && unique ? id : undefined, index: this.next++, depth: base ? base.depth + 1 : 0, maxId, base, rows };
		frame.change = { pred: prev?.index ?? -1, delta, rows, receipts: Array.isArray(data.receivedMoves) ? data.receivedMoves : [] };
	}
}
