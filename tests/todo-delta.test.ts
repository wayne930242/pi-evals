import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extract, saveCheckpoint } from "../src/extract/run.ts";
import { SessionReader } from "../src/extract/session.ts";
import { itemOnBranch } from "../src/labels.ts";
import { layout } from "../src/paths.ts";
import { sessionShape } from "../src/shape.ts";
import { assistant, call, custom, result } from "./fixtures.ts";

type Row = Record<string, unknown>;
const t = (s: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, s)).toISOString();
const header = { type: "session", id: "local", version: 3, timestamp: t(0), cwd: "/home/test/demo" };
const task = (id: number, status: string, extra: Row = {}) => ({ id, status, subject: `工作 ${id}`, ...extra });
const evidence = [{ command: "npm test", sha: "abcdef0", result: "pass", at: t(6) }];
const receipt = "12345678-1234-4234-8234-123456789abc";
const checkpoint = (s: number, tasks: Row[], parentId: string | null = null, extra: Row = {}) => ({
	...custom(t(s), "todo/v1", { v: 1, sessionId: "local", nextId: 100, tasks, ...extra }), id: `e${s}`, parentId,
});
const delta = (s: number, base: string, changes: unknown[], parentId: string | null = base, extra: Row = {}) => ({
	...custom(t(s), "todo/delta-v1", { v: 1, base, sessionId: "local", nextId: 100, changes, ...extra }), id: `e${s}`, parentId,
});
const lines = (entries: Row[]) => [header, ...entries].map((e) => JSON.stringify(e)).join("\n") + "\n";
function read(entries: Row[]) {
	const reader = new SessionReader("test.jsonl", "/home/test");
	for (const line of lines(entries).split("\n")) reader.feedLine(line);
	return { ...reader.finish(), records: reader.records };
}

test("deltas equal full checkpoints for work, evidence, plan, labels, emitted records and the structural trace", async (ctx) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-evals-delta-"));
	ctx.after(() => rmSync(dir, { recursive: true, force: true }));
	const one = task(1, "pending", { blockedBy: [2] });
	const uid = "t_abcdefghij";
	const two = task(2, "in_progress", { graph: "single-loop", uid });
	const done = task(2, "completed", { uid, evidence });
	const three = task(3, "in_progress", { origin: { session: "other", id: 7 } });
	const imported = { receivedMoves: [receipt], parent: { session: "/home/test/parent.jsonl", item: "parent#1" } };
	const events = (compact: boolean) => [
		{ type: "message", id: "prompt", parentId: null, timestamp: t(0), message: { role: "system", sections: { "straw-boss": "You are the standing main of Herdr tab 4" } } },
		checkpoint(1, [one], "prompt"),
		{ ...assistant(t(2), [call("plan", "todo", { action: "create" })]), id: "call", parentId: "e1" },
		compact ? delta(3, "e1", [two], "call") : checkpoint(3, [one, two], "call"),
		{ ...result(t(4), "plan", "todo", { details: compact ? { action: "create", partial: true, rows: [{ id: 2, status: two.status }] } : { action: "create", tasks: [one, two] } }), id: "result", parentId: "e3" },
		{ ...assistant(t(5), [], 3), id: "cost", parentId: "result" },
		compact ? delta(6, "e3", [done, three], "cost", imported) : checkpoint(6, [one, done, three], "cost", imported),
		compact ? delta(7, "e6", [task(1, "completed")]) : checkpoint(7, [task(1, "completed"), done, three], "e6"),
	];
	const full = events(false), compact = events(true);
	const actual = read(compact);
	assert.deepEqual(actual, read(full));
	assert.equal(actual.summary.evals.plan_names_graph?.explanation, "graph_at_first_create", "display details do not override the ledger");
	assert.equal(actual.summary.evals.todo_evidence?.value, 0.5);
	assert.deepEqual(actual.summary.work?.items.map((x) => [x.key, x.start, x.close, x.mainCost, x.receivedMove, x.blockedBy]), [
		["local#1", undefined, t(7), 0, undefined, 0], [uid, t(3), t(6), 3, undefined, 0], ["other#7", t(6), undefined, 0, receipt, 0],
	]);
	assert.equal(itemOnBranch(compact.slice(0, 5), "local"), uid);
	assert.equal(itemOnBranch(compact, "local"), "other#7");
	const shape = (name: string, entries: Row[]) => {
		const file = join(dir, name);
		writeFileSync(file, lines(entries));
		return sessionShape(file);
	};
	assert.deepEqual(await shape("compact", compact), await shape("full", full));
});

test("a rewind follows parents through non-ledger entries, rejects sibling bases and preserves side-branch items", () => {
	const a = task(1, "in_progress");
	const initial = checkpoint(1, [a]);
	const side = [task(1, "completed"), task(2, "in_progress")];
	const fork = { type: "compaction", id: "fork", timestamp: t(3), parentId: "e1" };
	const rejected = delta(4, "e2", [task(4, "pending")], "fork");
	const main = task(3, "pending");
	const entries = [initial, delta(2, "e1", side), fork, rejected, delta(5, "e1", [main], "e4")];
	const expected = [initial, checkpoint(2, side, "e1"), fork, { ...rejected, customType: "ignored" }, checkpoint(5, [a, main], "e4")];
	assert.deepEqual(read(entries), read(expected));
	assert.deepEqual(read(entries).summary.work?.items.map((i) => i.key), ["local#1", "local#3", "local#2@e2"]);
	assert.equal(itemOnBranch([initial, fork, rejected, entries[4]], "local"), "local#1");
});

test("invalid deltas have no partial effect, cannot serve as bases, and do not hide the previous valid base", () => {
	const start = checkpoint(1, [task(1, "pending")]);
	const good = delta(2, "e1", [task(1, "in_progress")]);
	const done = task(1, "completed", { evidence });
	const invalid = [
		delta(3, "e1", [done], "e2"), delta(3, "e2", [done], "missing"), delta(3, "e2", [done], null),
		delta(3, "e2", [done, done]), delta(3, "e2", [done, null]), delta(3, "e2", [done, task(2, "bad")]),
		delta(3, "e2", [done, task(2, "pending", { evidence: [{}] })]), delta(3, "e2", [done, { id: 2, status: "pending" }]),
		...[{ v: 2 }, { base: "" }, { nextId: 0 }, { sessionId: "" }, { receivedMoves: [receipt, receipt] }, { parent: { session: "x" } }]
			.map((meta) => delta(3, "e2", [done], "e2", meta)),
	];
	for (const bad of invalid) {
		const entries = [start, good, bad, delta(4, "e3", [task(5, "pending")])];
		assert.deepEqual(read(entries).summary.work?.items.map((i) => i.status), ["in_progress"], JSON.stringify(bad));
		assert.equal(itemOnBranch(entries, "local"), "local#1");
	}
	const broken = [start, good, invalid[3], delta(4, "e2", [done], "e3")];
	assert.equal(read(broken).summary.work?.items[0].close, t(4));
	assert.equal(itemOnBranch(broken, "local"), undefined);
});

test("a malformed checkpoint cannot interrupt or seed a valid chain", () => {
	const start = checkpoint(1, [task(1, "pending")]);
	const bad = checkpoint(2, [task(1, "completed"), task(2, "unknown")], "e1");
	const entries = [start, bad, delta(3, "e2", [task(3, "pending")]), delta(4, "e1", [task(1, "in_progress")], "e3")];
	assert.deepEqual(read(entries).summary.work?.items.map((x) => [x.id, x.status, x.start]), [[1, "in_progress", t(4)]]);
	assert.equal(itemOnBranch(entries, "local"), "local#1");
});

test("pre-ledger rpiv plan results still count, and a broken ledger never falls back to display rows", () => {
	const tasks = [task(1, "pending", { graph: "single-loop" })];
	const plan = (state: Row, details: Row) => read([
		{ type: "message", timestamp: t(0), message: { role: "system", sections: { "straw-boss": "You are the standing main of Herdr tab 4" } } },
		assistant(t(1), [call("p", "todo", { action: "create" })]), state,
		result(t(3), "p", "todo", { details }),
	]).summary.evals.plan_names_graph?.explanation;
	assert.equal(plan(custom(t(2), "rpiv-todo-state", { tasks, nextId: 2 }), { tasks, nextId: 2 }), "graph_at_first_create");
	assert.equal(plan(delta(2, "missing", tasks), { action: "create", partial: true, rows: tasks }), "no_plan");
	assert.equal(plan(checkpoint(2, []), { action: "create", partial: true, tasks }), "no_plan");
});

test("parallel legacy creates use their own full results, not the last sibling's checkpoint", () => {
	const tasks = [task(1, "pending"), task(2, "pending"), task(3, "pending", { graph: "single-loop" })];
	const entries = [
		{ type: "message", timestamp: t(0), message: { role: "system", sections: { "straw-boss": "You are the standing main of Herdr tab 4" } } },
		assistant(t(1), tasks.map(({ id }) => call(`p${id}`, "todo", { action: "create" }))),
		...tasks.map(({ id }) => checkpoint(id + 1, tasks.slice(0, id), id === 1 ? null : `e${id}`)),
		...tasks.map(({ id }) => result(t(4 + id), `p${id}`, "todo", { details: { action: "create", tasks: tasks.slice(0, id), nextId: id + 1 } })),
	];
	assert.equal(read(entries).summary.evals.plan_names_graph?.explanation, "kept_planning_without_graph");
});

test("nextId exceeds every resulting id; duplicate checkpoint ids are readable but cannot seed a delta", () => {
	const start = checkpoint(1, [task(5, "pending")]);
	for (const [id, nextId] of [[1, 5], [6, 6]]) {
		const entries = [start, delta(2, "e1", [task(id, "in_progress")], "e1", { nextId })];
		assert.equal(itemOnBranch(entries, "local"), undefined);
		assert.equal(read(entries).summary.work?.items.length, 1);
	}
	const duplicates = checkpoint(2, [task(1, "completed"), task(1, "completed", { evidence })], "e1");
	const entries = [start, duplicates, delta(3, "e2", [task(2, "in_progress")])];
	assert.equal(read(entries).summary.evals.todo_evidence?.value, 0.5);
	assert.equal(itemOnBranch(entries, "local"), undefined);
});

test("31 deltas per branch, then a checkpoint resets both depth and task identity", () => {
	const entries = [checkpoint(0, [])];
	for (let i = 1; i <= 32; i++) entries.push(delta(i, `e${i - 1}`, [task(1, "in_progress", { subject: `iteration ${i}` })]));
	entries.push(checkpoint(33, [], "e32"), delta(34, "e33", [task(1, "pending")]));
	assert.deepEqual(read(entries).summary.work?.items.map((i) => [i.key, i.title, i.start, i.close]), [
		["local#1", "iteration 31", t(1), t(33)], ["local#1.2", "工作 1", undefined, undefined],
	]);
});

test("generated replacements and appends equal ordered full snapshots at every prefix (seed 473)", () => {
	let seed = 473;
	const random = (n: number) => ((seed = (seed * 16807) % 2147483647) % n);
	let tasks: Row[] = [];
	const full = [checkpoint(0, tasks)], compact = [...full];
	for (let i = 1; i <= 64; i++) {
		const id = 1 + random(tasks.length + 1);
		const row = task(id, ["pending", "in_progress", "completed", "deleted"][random(4)], { subject: `${i}🧪\n\"`, ...(random(2) ? { evidence } : {}) });
		tasks = tasks.slice();
		tasks[id - 1] = row;
		const snap = checkpoint(i, tasks, `e${i - 1}`);
		full.push(snap);
		compact.push(i % 32 ? delta(i, `e${i - 1}`, [row]) : snap);
		assert.deepEqual(read(compact), read(full), `prefix ${i}`);
		assert.equal(itemOnBranch(compact, "local"), itemOnBranch(full, "local"));
	}
});

test("incremental extraction refreshes unchanged files indexed before delta support exactly once", async (ctx) => {
	const home = mkdtempSync(join(tmpdir(), "pi-evals-index-"));
	ctx.after(() => rmSync(home, { recursive: true, force: true }));
	const root = join(home, "sessions");
	mkdirSync(root);
	const file = join(root, "test.jsonl");
	const opts = { home, layout: layout(join(home, "index")), roots: [root], workers: 0 };
	writeFileSync(file, lines([checkpoint(1, []), delta(2, "e1", [task(1, "completed", { evidence })])]));
	const { checkpoint: old } = await extract(opts);
	old.files[file].extractor = 7;
	old.files[file].summary.evals = {};
	saveCheckpoint(opts.layout.checkpoint, old);
	const next = await extract(opts);
	assert.equal(next.stats.changed, 1);
	assert.equal(next.checkpoint.files[file].summary.evals.todo_evidence?.value, 1);
	assert.equal((await extract(opts)).stats.changed, 0);
});
