// Herder's side of the external-agent registry: Subagents shows the entries in its widget, `/agents` list, and viewer.
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
	getOrCreateExternalAgentsRegistry,
	RUNTIME_REGISTRY_KEYS,
	type ExternalAgent,
	type ExternalAgentRegistry,
} from "../../../runtime-registry.ts";
import { EXTERNAL_AGENT_TTL_MS } from "../config.ts";
import type { StepActivity } from "./runtime.ts";

export const EXTERNAL_AGENTS = RUNTIME_REGISTRY_KEYS.externalAgents;
export type { ExternalAgent, ExternalAgentRegistry };

export const externalAgents = (): ExternalAgentRegistry => getOrCreateExternalAgentsRegistry();

/** Where a session's steps belong: its Pi session, run, and running launch. */
interface StepScope { ownerSessionId: string; runId: string; launch?: number }

interface StepAgentsOptions { registry?: ExternalAgentRegistry; now?: () => number; ttlMs?: number }

const SETTLED: Record<NonNullable<StepActivity["status"]>, ExternalAgent["status"]> = {
	ok: "completed", no_changes: "completed", gate_failed: "failed", failed: "failed", stopped: "stopped",
};

const firstLine = (text: string | undefined) => text?.split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, 200);

/**
 * Publishes one Pi session's Herder steps as external agents, one entry per attempt. An entry appears once the
 * attempt's session exists; a finished one stays for `ttlMs`, and `clear` removes them all at once.
 */
export class StepAgents {
	readonly #registry: ExternalAgentRegistry;
	readonly #now: () => number;
	readonly #ttlMs: number;
	/** `<runId>:<stepKey>` → its running attempt's entry id. */
	readonly #current = new Map<string, { id: string; attempt: number }>();
	/** Entry ids this publisher added and has not removed yet. */
	readonly #ids = new Set<string>();
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: StepAgentsOptions = {}) {
		this.#registry = options.registry ?? externalAgents();
		this.#now = options.now ?? Date.now;
		this.#ttlMs = options.ttlMs ?? EXTERNAL_AGENT_TTL_MS;
	}

	update(activity: StepActivity, scope: StepScope): void {
		const now = this.#now();
		const step = `${scope.runId}:${activity.key}`;
		const attempt = activity.attempt ?? 1;
		let current = this.#current.get(step);
		const running = current && this.#registry.agents.get(current.id);
		if (activity.state === "settled" || current?.attempt !== attempt) {
			this.#current.delete(step);
			current = undefined;
			// Settled ends the attempt; a new attempt means the previous one failed and is being retried.
			const status = activity.state === "settled" ? SETTLED[activity.status ?? "stopped"] : "failed";
			if (running?.status === "running") this.#finish(running, status, now);
			if (activity.state === "settled") return;
		}
		const session = activity.session as AgentSession | undefined;
		if (!current) {
			if (!session) return;
			// The attempt's start keeps a rerun of the same step (same key and attempt) from replacing a finished entry.
			current = { id: `herder:${step}:${attempt}@${activity.startedAt ?? now}`, attempt };
			this.#current.set(step, current);
		}
		const { id } = current;
		const previous = this.#registry.agents.get(id);
		const entry: ExternalAgent = {
			id, source: "herder", ownerSessionId: scope.ownerSessionId,
			group: `Herder ${scope.runId}${scope.launch !== undefined ? ` · launch ${scope.launch}` : ""}`,
			name: [activity.task, activity.label || activity.phase || activity.key].filter(Boolean).join(" · "),
			role: activity.role ?? previous?.role ?? "worker",
			status: "running", startedAt: previous?.startedAt ?? activity.startedAt ?? now,
		};
		const description = firstLine(activity.prompt) ?? previous?.description;
		if (description) entry.description = description;
		const model = session?.model?.id ?? previous?.model;
		if (model) entry.model = model;
		const thinking = session?.thinkingLevel ?? previous?.thinking;
		if (thinking) entry.thinking = thinking;
		if (session) entry.session = session;
		this.#put(entry);
	}

	/** Removes every entry of this publisher (abort, lost lock, session shutdown). */
	clear(): void {
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#current.clear();
		for (const id of [...this.#ids]) this.#remove(id);
	}

	#finish(entry: ExternalAgent, status: ExternalAgent["status"], now: number): void {
		const { session: _disposed, ...rest } = entry;
		this.#put({ ...rest, status, completedAt: now });
		this.#schedule();
	}

	#put(entry: ExternalAgent): void {
		this.#ids.add(entry.id);
		this.#registry.agents.set(entry.id, entry);
		this.#notify(entry.id);
	}

	#remove(id: string): void {
		this.#ids.delete(id);
		if (this.#registry.agents.delete(id)) this.#notify(id);
	}

	#notify(id: string): void {
		for (const listener of [...this.#registry.listeners]) {
			try { listener(id); } catch {}
		}
	}

	/** One timer for the earliest expiry; it removes what expired and re-arms for the rest. */
	#schedule(): void {
		if (this.#timer) return;
		const finished = [...this.#ids].map((id) => this.#registry.agents.get(id)?.completedAt).filter((at) => at !== undefined);
		if (!finished.length) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			const now = this.#now();
			for (const id of [...this.#ids]) {
				const entry = this.#registry.agents.get(id);
				if (!entry) this.#ids.delete(id);
				else if (entry.completedAt !== undefined && now - entry.completedAt >= this.#ttlMs) this.#remove(id);
			}
			this.#schedule();
		}, Math.max(0, Math.min(...finished) + this.#ttlMs - this.#now()));
		this.#timer.unref?.();
	}
}
