// The self-driving ledger and the report built from it: pure, so tests can check the formatting directly.
const TASK_STATUSES = ["planned", "running", "proposed", "done", "failed", "dropped"] as const;
type TaskStatus = typeof TASK_STATUSES[number];

export interface Task {
	id: string;
	title: string;
	status: TaskStatus;
	why?: string;
	result?: string;
	herderRun?: string;
	needs?: string;
}

export function foldLedger(entries: readonly Task[]): Task[] {
	const tasks = new Map<string, Task>();
	for (const entry of entries) tasks.set(entry.id, { ...tasks.get(entry.id), ...entry });
	return [...tasks.values()];
}

export function nextTaskId(tasks: readonly Task[]): string {
	return `T${Math.max(0, ...tasks.map((t) => Number(/^T(\d+)$/.exec(t.id)?.[1] ?? 0))) + 1}`;
}

export function elapsed(ms: number): string {
	const minutes = Math.max(0, Math.floor(ms / 60_000));
	const hours = Math.floor(minutes / 60);
	return hours ? `${hours}h${String(minutes % 60).padStart(2, "0")}m` : `${minutes}m`;
}

export function countByStatus(tasks: readonly Task[]): string {
	const counts = TASK_STATUSES.map((s) => [s, tasks.filter((t) => t.status === s).length] as const).filter(([, n]) => n);
	return counts.length ? counts.map(([s, n]) => `${n} ${s}`).join(", ") : "none";
}

export const isOpen = (task: Task) => task.status === "planned" || task.status === "running";

export type CostEntry =
	| { type: "message"; message: { role: string; usage?: { cost?: { total?: number } } } }
	| { type: "custom_message"; customType: string; details?: unknown }
	| { type: string };

const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

export function costOf(entries: readonly CostEntry[]): { cost: number; subagentCost: number } {
	let cost = 0;
	let subagentCost = 0;
	for (const entry of entries) {
		if (entry.type === "message" && "message" in entry && entry.message.role === "assistant") cost += finite(entry.message.usage?.cost?.total);
		if (entry.type === "custom_message" && "customType" in entry && entry.customType === "subagent-notification") {
			subagentCost += finite((entry.details as { totalCost?: unknown } | undefined)?.totalCost);
		}
	}
	return { cost: cost + subagentCost, subagentCost };
}

interface ReportInput {
	tasks: readonly Task[];
	since: string;
	ended?: string;
	now?: number;
	cost: number;
	subagentCost: number;
	doneReason?: string;
}

const money = (v: number) => `$${v.toFixed(2)}`;
const line = (...parts: (string | undefined)[]) => parts.filter((p) => p?.trim()).join(" · ");

export function buildReport(input: ReportInput): string[] {
	const end = input.ended ? Date.parse(input.ended) : input.now ?? Date.now();
	const proposals = input.tasks.filter((t) => t.status === "proposed").length;
	const lines = [line(
		"🚗 Self-driving report",
		elapsed(end - Date.parse(input.since)),
		`${input.tasks.length} ${input.tasks.length === 1 ? "task" : "tasks"}`,
		proposals ? `${proposals} ${proposals === 1 ? "proposal" : "proposals"}` : undefined,
		money(input.cost) + (input.subagentCost > 0 ? ` (subagents ${money(input.subagentCost)})` : ""),
	)];
	if (input.doneReason) lines.push(`Stopped: ${input.doneReason}`);
	const section = (title: string, tasks: Task[], format: (t: Task) => string) => {
		if (tasks.length) lines.push(`${title}:`, ...tasks.map((t) => `  ${format(t)}`));
	};
	const needsYou = (t: Task) => t.status === "proposed" || !!t.needs;
	section("Needs you", input.tasks.filter(needsYou), (t) => line(`${t.id} ${t.title}`, t.result, t.needs && `needs: ${t.needs}`, t.herderRun && `/herder deliver ${t.herderRun}`));
	const rest = input.tasks.filter((t) => !needsYou(t));
	section("Done", rest.filter((t) => t.status === "done"), (t) => line(`${t.id} ${t.title}`, t.result, t.herderRun && `Herder run ${t.herderRun}`));
	section("Failed", rest.filter((t) => t.status === "failed"), (t) => line(`${t.id} ${t.title}`, t.result ?? t.why, t.herderRun && `Herder run ${t.herderRun}`));
	const inline = (title: string, tasks: Task[], note: (t: Task) => string | undefined) => {
		if (tasks.length) lines.push(`${title}: ${tasks.map((t) => `${t.id} ${t.title}${note(t) ? ` (${note(t)})` : ""}`).join(", ")}`);
	};
	inline("Not done", rest.filter((t) => t.status === "dropped"), (t) => t.result ?? t.why);
	inline("Still open", rest.filter(isOpen), (t) => t.status);
	return lines;
}
