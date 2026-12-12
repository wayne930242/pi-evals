/** One file-order pass over pi's entry tree. Only checkpoints and changed rows survive a feed, not expanded lists. */
import { legacyList, validBatch } from "./todo-validation.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => v && typeof v === "object" ? v as Obj : {};
const MAX_DELTAS = 31;

/** The fields used by labels, plan, evidence and shape. Do not retain commands, notes or arbitrary metadata. */
function view(raw: unknown) {
	const t = obj(raw), m = obj(t.metadata), origin = obj(t.origin);
	return {
		id: t.id, uid: t.uid, status: t.status, graph: t.graph,
		origin: t.origin && { session: origin.session, id: origin.id },
		metadata: t.metadata && { sb: !!m.sb, graph: m.graph },
		evidence: Array.isArray(t.evidence) ? t.evidence.map((e) => ({ result: obj(e).result })) : undefined,
	};
}

type Row = ReturnType<typeof view>;
interface Revision {
	id?: string;
	index: number;
	depth: number;
	rows: Row[];
	base?: Revision;
}

/** Only the current entry carries a change. Work reduces the original rows to TaskLite before the next feed. */
export interface TodoFrame {
	legacy: boolean;
	current?: Revision;
	change?: { pred: number; delta: boolean; rows: unknown[]; receipts: unknown[]; v: unknown };
}

/** Replacing a Map value preserves its position; a new id goes at the end in wire order. */
export function tasksOf(revision: Revision): Row[] {
	if (!revision.base) return revision.rows;
	const chain: Revision[] = [];
	for (let r: Revision | undefined = revision; r; r = r.base) chain.push(r);
	const tasks = new Map<unknown, Row>();
	for (const r of chain.reverse()) for (const row of r.rows) tasks.set(row.id, row);
	return [...tasks.values()];
}

export class TodoHistory {
	private at = new Map<string, Revision | undefined>();
	private last?: Revision;
	private next = 0;
	private legacy = true;

	feed(raw: unknown): TodoFrame {
		const e = obj(raw);
		const id = typeof e.id === "string" && e.id ? e.id : undefined;
		// A missing parent field occurs in flat transcripts. An explicit null starts a new root.
		const prev = e.parentId === undefined ? this.last : typeof e.parentId === "string" ? this.at.get(e.parentId) : undefined;
		const delta = e.customType === "todo/delta-v1";
		const ledger = e.type === "custom" && (delta || e.customType === "todo/v1");
		if (ledger) this.legacy = false;
		const frame: TodoFrame = { current: prev, legacy: this.legacy };
		if (ledger) this.apply(frame, id, delta, obj(e.data));
		if (id) this.at.set(id, frame.current);
		this.last = frame.current;
		return frame;
	}

	private apply(frame: TodoFrame, id: string | undefined, delta: boolean, data: Obj): void {
		const prev = frame.current;
		if (delta && (!id || !prev?.id || prev.id !== data.base || prev.depth >= MAX_DELTAS || this.at.has(id))) return;
		const rows = delta ? data.changes : data.tasks;
		if (!Array.isArray(rows)) return;
		const valid = validBatch(data, rows, delta);
		// Old snapshots predate sessionId and used looser uid, evidence and move formats. Keep reading
		// those as before, but an invalid checkpoint can never be referenced by a delta.
		if (!valid && (delta || !legacyList(data, rows))) return;
		const base = delta ? prev : undefined;
		frame.current = { id: valid ? id : undefined, index: this.next++, depth: base ? base.depth + 1 : 0, base, rows: rows.map(view) };
		frame.change = { pred: prev?.index ?? -1, delta, rows, receipts: Array.isArray(data.receivedMoves) ? data.receivedMoves : [], v: data.v };
	}
}
