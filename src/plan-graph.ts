/**
 * `plan_names_graph`: whether a Straw Boss main of kind coordinator or standing names its plan's graph when it plans.
 *
 * The graph is a todo's own `graph` (pi-todo-ledger 0.4.0: `single-loop`, `fan-out/fan-in`, `orchestrator-worker`), else a
 * legacy `metadata.graph`, read as pi-straw-boss reads it (`items.ts` `todosOf`, `duty.ts` `graphOf`, MIT, Copyright (c) 2026
 * Wei Hung, sb 0.103.0). From sb 0.101.0 a main whose `todo` create leaves open todos with no graph gets planning.md §1-§2
 * on that result (`planhint.ts`); the next todo call shows whether the main took it. A train's steps (`metadata.sb`) are not
 * the plan. The main's kind comes from its role prompt (system section or a role steer) and its kind entries.
 */
import type { DetectorResult } from "./detectors.ts";
import { tasksOf, TodoHistory } from "./todo-history.ts";
import { graphOfTodo } from "./todo-row.ts";

export { graphOfTodo, legacyGraph } from "./todo-row.ts";

/** The planning-rule block's first line (sb `planhint.ts` OPENING). */
const RULE_OPENING = "sb: your open todos name no graph.";
const JUDGED = new Set(["coordinator", "standing"]);
const MAIN_PROMPT = /You are the main agent of Herdr tab .*?,? of kind ([a-z]+)/;
const STANDING_PROMPT = /You are the standing main of Herdr tab /;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

function legacyPlanRow(raw: unknown) {
	const t = obj(raw);
	return { status: t.status, train: !!obj(t.metadata).sb, graph: graphOfTodo(t) };
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	return Array.isArray(content) ? content.map((p) => (obj(p).type === "text" ? String(obj(p).text ?? "") : "")).join("\n") : "";
}

/** A main's kind from the sb role prompt section, if it is a main's prompt. */
export function sbKindOf(section: string): string | undefined {
	return STANDING_PROMPT.test(section) ? "standing" : MAIN_PROMPT.exec(section)?.[1];
}

export class PlanGraphTracker {
	private kind: string | undefined;
	private wasMain = false;
	private history = new TodoHistory();
	private calls = new Map<string, boolean>();
	/** The first plan (a create leaving open todos) named no graph; `rule`: sb's block came with it. */
	private missed: { rule: boolean } | undefined;
	private result: DetectorResult | undefined;

	feed(entry: Obj, todo = this.history.feed(entry)): void {
		if (this.result) return;
		const type = entry.type;
		if (type === "custom") {
			const data = obj(entry.data);
			if (entry.customType === "straw-boss" && typeof data.duty === "string" && this.kind) this.setKind(data.duty);
			return;
		}
		if (type === "custom_message" && entry.customType === "straw-boss") {
			const briefed = obj(obj(entry.details).briefed);
			const role = briefed.name ?? briefed.role;
			if (typeof role === "string") this.setKind(role === "main" && typeof briefed.duty === "string" ? briefed.duty : undefined);
			return;
		}
		if (type !== "message") return;
		const message = obj(entry.message);
		if (message.role === "system") {
			const section = obj(message.sections)["straw-boss"];
			if (typeof section !== "string") return;
			this.setKind(sbKindOf(section));
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const raw of message.content) {
				const part = obj(raw);
				if (part.type === "toolCall" && part.name === "todo" && typeof part.id === "string") this.calls.set(part.id, obj(part.arguments).action === "create");
			}
		} else if (message.role === "toolResult" && typeof message.toolCallId === "string" && this.calls.has(message.toolCallId)) {
			const create = this.calls.get(message.toolCallId)!;
			this.calls.delete(message.toolCallId);
			if (message.isError === true || !this.kind || !JUDGED.has(this.kind)) return;
			// Legacy full results describe each parallel call, even when every sibling snapshot precedes
			// the first result. New partial cards are display only; read their branch's ledger instead.
			const details = obj(message.details);
			const tasks = details.partial !== true && Array.isArray(details.tasks)
				? details.tasks.map(legacyPlanRow)
				: todo.current ? tasksOf(todo.current) : [];
			const open = tasks.filter((t) => !t.train && t.status !== "completed" && t.status !== "deleted");
			this.todoResult(create, open, text(message.content).includes(RULE_OPENING));
		}
	}

	private setKind(kind: string | undefined) {
		this.kind = kind;
		if (kind && JUDGED.has(kind)) this.wasMain = true;
	}

	private todoResult(create: boolean, open: { graph?: string }[], rule: boolean) {
		const name = "plan_names_graph";
		const named = open.some((t) => t.graph);
		if (!this.missed) {
			if (!create || !open.length) return;
			if (named) this.result = { name, label: "pass", explanation: "graph_at_first_create" };
			else this.missed = { rule };
			return;
		}
		this.result = named
			? { name, label: "pass", explanation: this.missed.rule ? "graph_after_rule" : "graph_next_todo_call" }
			: { name, label: "fail", explanation: "kept_planning_without_graph" };
	}

	results(): DetectorResult {
		const name = "plan_names_graph";
		if (this.result) return this.result;
		if (this.missed) return { name, label: "fail", explanation: "plan_without_graph" };
		return { name, label: "na", explanation: this.wasMain ? "no_plan" : "not_sb_main" };
	}
}
