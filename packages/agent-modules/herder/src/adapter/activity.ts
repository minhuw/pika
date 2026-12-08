import { sanitizeInline } from "../utils.ts";
import type { StepActivity } from "./runtime.ts";

interface Activity { id: string; label: string; kind?: "step"; startedAt?: number }
interface ActivitySnapshot { source: "herder"; activities: Activity[] }

const MAX_ACTIVITIES = 128;
const stepTitle = (step: StepActivity) => [step.task, step.label || step.phase || step.key].filter(Boolean).join(" · ");
const cap = (rows: Activity[]): Activity[] =>
	rows.length <= MAX_ACTIVITIES ? rows : [...rows.slice(0, MAX_ACTIVITIES - 1), { id: "overflow", label: `${rows.length - MAX_ACTIVITIES + 1} more Herder steps` }];
const stepRow = (step: StepActivity, runId?: string): Activity => ({
	id: sanitizeInline(runId ? `step:${runId}:${step.key}` : `step:${step.key}`, 160),
	label: sanitizeInline(`Herder ${[runId, stepTitle(step)].filter(Boolean).join(" · ")}`, 240),
	kind: "step",
	...(step.startedAt === undefined ? {} : { startedAt: step.startedAt }),
});

export class ActivityBoard {
	readonly #live = new Map<string, Map<string, StepActivity>>();
	readonly #emit: (snapshot: ActivitySnapshot) => void;
	#published = "[]";
	constructor(emit: (snapshot: ActivitySnapshot) => void) { this.#emit = emit; }

	running(runId?: string): StepActivity[] {
		if (runId !== undefined) return [...(this.#live.get(runId)?.values() ?? [])];
		return [...this.#live.values()].flatMap((steps) => [...steps.values()]);
	}

	update(runId: string, activity: StepActivity): void {
		let steps = this.#live.get(runId);
		if (activity.state === "running") {
			if (!steps) this.#live.set(runId, steps = new Map());
			steps.set(activity.key, activity);
		} else {
			steps?.delete(activity.key);
			if (steps && !steps.size) this.#live.delete(runId);
		}
		this.publish();
	}

	clearRun(runId: string | undefined, force = false): void { if (runId) this.#live.delete(runId); this.publish(force); }
	clear(force = false): void { this.#live.clear(); this.publish(force); }

	publish(force = false): void {
		const multi = this.#live.size > 1;
		const rows = cap([...this.#live].flatMap(([runId, steps]) => [...steps.values()].map((step) => stepRow(step, multi ? runId : undefined))));
		const text = JSON.stringify(rows);
		if (!force && text === this.#published) return;
		this.#published = text;
		this.#emit({ source: "herder", activities: rows });
	}
}
