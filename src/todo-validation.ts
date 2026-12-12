/** Wire checks from pi-todo-ledger's public schema/todo-v1.schema.json. Unknown v1 properties are additive. */
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === "string";
const name = (v: unknown) => string(v) && v.length > 0;
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const matches = (v: unknown, re: RegExp) => string(v) && re.test(v);
const moveId = (v: unknown) => matches(v, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const outcome = (v: unknown) => v === "pass" || v === "fail";
const list = (v: unknown, check: (x: unknown) => boolean) => Array.isArray(v) && v.every(check);
const opt = (v: unknown, check: (x: unknown) => boolean) => v === undefined || check(v);

function verdict(v: unknown) {
	return object(v) && name(v.text) && (v.kind === "review" || v.kind === "visual" || v.kind === "acceptance" || v.kind === "other");
}

function check(v: unknown) {
	if (!object(v)) return false;
	const r = v.reanchor;
	return opt(v.setup, (a) => list(a, name)) && opt(v.commands, (a) => list(a, name)) && opt(v.verdicts, (a) => list(a, verdict))
		&& opt(v.new, (a) => list(a, (n) => n === 0 || positive(n)))
		&& (r === undefined || (object(r) && list(r.from, string) && string(r.at) && name(r.why)))
		&& opt(v.runner, (s) => matches(s, /^[a-z][a-z0-9-]*$/)) && opt(v.result, (s) => matches(s, /^metadata(\.[A-Za-z_][A-Za-z0-9_-]*)+$/))
		&& opt(v.recorded, (a) => list(a, (x) => object(x) && verdict(x) && name(x.who) && outcome(x.result) && string(x.at) && opt(x.head, (s) => matches(s, /^[0-9a-f]{7,64}$/))));
}

function evidence(v: unknown) {
	return object(v) && name(v.command) && outcome(v.result) && string(v.at) && opt(v.sha, string)
		&& opt(v.ref, (s) => string(s) && Array.from(s).length <= 64 && /^\S*$/.test(s));
}

const status = (v: unknown) => v === "pending" || v === "in_progress" || v === "completed";
function basicTask(v: unknown): v is Obj & { id: number } {
	return object(v) && positive(v.id) && string(v.subject) && (status(v.status) || v.status === "deleted");
}

/** Older lists may use identifiers and evidence formats outside the current optional-field schema. */
export function legacyList(data: Obj, rows: unknown[]): boolean {
	return data.sessionId === undefined && data.v === 1 && positive(data.nextId) && rows.every(basicTask);
}

function task(v: unknown): v is Obj & { id: number } {
	if (!basicTask(v)) return false;
	const m = v.moved;
	if (m !== undefined && !(v.status === "deleted" && object(m) && moveId(m.moveId) && name(m.from) && name(m.to) && status(m.status)
		&& matches(m.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/))) return false;
	return opt(v.uid, (s) => matches(s, /^t_[a-z2-7]{10}$/)) && opt(v.origin, (o) => object(o) && name(o.session) && opt(o.id, positive))
		&& opt(v.description, string) && opt(v.activeForm, string) && opt(v.owner, string) && opt(v.metadata, object)
		&& opt(v.blockedBy, (a) => list(a, positive)) && opt(v.points, (n) => typeof n === "number" && n >= 0 && n <= 10)
		&& opt(v.anchor, name) && opt(v.check, check) && opt(v.evidence, (a) => list(a, evidence))
		&& (v.graph === undefined || v.graph === "single-loop" || v.graph === "fan-out/fan-in" || v.graph === "orchestrator-worker");
}

/** A valid base already checked every unchanged task. Validate all replacements before publishing any of them. */
export function validBatch(data: Obj, rows: unknown[], delta: boolean): boolean {
	if (data.v !== 1 || !positive(data.nextId) || !(delta ? name(data.sessionId) : opt(data.sessionId, name))) return false;
	if (!opt(data.parent, (p) => object(p) && name(p.session) && name(p.item))) return false;
	const moves = data.receivedMoves;
	if (moves !== undefined && !(Array.isArray(moves) && moves.every(moveId) && new Set(moves).size === moves.length)) return false;
	const seen = new Set<number>();
	for (const row of rows) {
		if (!task(row) || seen.has(row.id)) return false;
		seen.add(row.id);
	}
	return true;
}
