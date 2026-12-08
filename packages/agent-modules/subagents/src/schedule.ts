/**
 * schedule.ts — Timer-driven dispatcher (`SubagentScheduler`) for scheduled subagents.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { nanoid } from "nanoid";
import type { AgentManager } from "./agent-manager.js";
import { normalizeMaxTurns } from "./agent-runner.js";
import { getAgentConfig, resolveSpawnType } from "./agent-types.js";
import { errorMessage, isTerminalFailureStatus, resolveConfiguredModel } from "./internal-helpers.js";
import { MODEL_OVERRIDE_ERROR } from "./invocation-config.js";
import type { ScheduleStore } from "./schedule-store.js";
import { modelSupportsServiceTier } from "./service-tier.js";
import type { IsolationMode, ScheduledSubagent, ServiceTierInput, SubagentType, ThinkingLevel } from "./types.js";

/** Maximum delay accepted by Node's 32-bit signed timer API (~24.85 days). */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type ScheduleChangeEvent =
	| { type: "added"; job: ScheduledSubagent }
	| { type: "removed"; jobId: string }
	| { type: "updated"; job: ScheduledSubagent }
	| { type: "fired"; jobId: string; agentId: string; name: string }
	| { type: "error"; jobId: string; error: string };

export interface NewJobInput {
	name: string;
	description: string;
	schedule: string;
	subagent_type: SubagentType;
	prompt: string;
	model?: string;
	thinking?: ThinkingLevel;
	service_tier?: ServiceTierInput;
	max_turns?: number;
	isolated?: boolean;
	isolation?: IsolationMode;
}

const DURATION_UNITS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function parseDurationMs(raw: string, pattern: RegExp, requireSafeInt: boolean): number | null {
	const m = raw.match(pattern);
	if (!m) return null;
	const ms = parseInt(m[1], 10) * DURATION_UNITS[m[2] as keyof typeof DURATION_UNITS];
	if (ms <= 0 || (requireSafeInt ? !Number.isSafeInteger(ms) : !Number.isFinite(ms))) return null;
	return ms;
}

export class SubagentScheduler {
	private jobs = new Map<string, Cron>();
	private intervals = new Map<string, NodeJS.Timeout>();
	private store: ScheduleStore | undefined;
	private pi: ExtensionAPI | undefined;
	private ctx: ExtensionContext | undefined;
	private manager: AgentManager | undefined;

	start(pi: ExtensionAPI, ctx: ExtensionContext, manager: AgentManager, store: ScheduleStore): void {
		this.pi = pi;
		this.ctx = ctx;
		this.manager = manager;
		this.store = store;
		for (const job of store.list()) {
			if (job.enabled) this.scheduleJob(job);
		}
	}

	stop(): void {
		for (const cron of this.jobs.values()) cron.stop();
		this.jobs.clear();
		for (const t of this.intervals.values()) clearTimeout(t);
		this.intervals.clear();
		this.store = undefined;
		this.pi = undefined;
		this.ctx = undefined;
		this.manager = undefined;
	}

	isActive(): boolean {
		return this.store !== undefined;
	}

	list(): ScheduledSubagent[] {
		return this.store?.list() ?? [];
	}

	buildJob(input: NewJobInput): ScheduledSubagent {
		const detected = SubagentScheduler.detectSchedule(input.schedule);
		return {
			id: nanoid(10),
			name: input.name,
			description: input.description,
			schedule: detected.normalized,
			scheduleType: detected.type,
			intervalMs: detected.intervalMs,
			subagent_type: input.subagent_type,
			prompt: input.prompt,
			model: input.model,
			thinking: input.thinking,
			service_tier: input.service_tier,
			max_turns: input.max_turns,
			isolated: input.isolated,
			isolation: input.isolation,
			enabled: true,
			createdAt: new Date().toISOString(),
			runCount: 0,
		};
	}

	addJob(input: NewJobInput): ScheduledSubagent {
		const store = this.requireStore();
		if (store.hasName(input.name)) throw new Error(`A scheduled job named "${input.name}" already exists.`);
		const job = this.buildJob(input);
		store.add(job);
		if (job.enabled) this.scheduleJob(job);
		this.emit({ type: "added", job });
		return job;
	}

	removeJob(id: string): boolean {
		const store = this.requireStore();
		if (!store.get(id)) return false;
		this.unscheduleJob(id);
		const ok = store.remove(id);
		if (ok) this.emit({ type: "removed", jobId: id });
		return ok;
	}

	updateJob(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
		const store = this.requireStore();
		const updated = store.update(id, patch);
		if (!updated) return undefined;
		this.unscheduleJob(id);
		if (updated.enabled) this.scheduleJob(updated);
		this.emit({ type: "updated", job: updated });
		return updated;
	}

	getNextRun(jobId: string): string | undefined {
		const cron = this.jobs.get(jobId);
		if (cron) return cron.nextRun()?.toISOString();
		const job = this.store?.get(jobId);
		if (!job?.enabled) return undefined;
		if (job.scheduleType === "once") return job.schedule;
		if (job.scheduleType === "interval" && typeof job.intervalMs === "number" && Number.isFinite(job.intervalMs) && job.intervalMs > 0) {
			const base = job.lastRun ? new Date(job.lastRun).getTime() : Date.now();
			return new Date(base + job.intervalMs).toISOString();
		}
		return undefined;
	}

	private scheduleJob(job: ScheduledSubagent): void {
		const store = this.store;
		if (!store) return;
		this.unscheduleJob(job.id);
		try {
			if (job.scheduleType === "interval") {
				const intervalMs = job.intervalMs;
				if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
					this.persist(job.id, { enabled: false, lastStatus: "error" });
					this.emit({ type: "error", jobId: job.id, error: `Invalid interval ${String(intervalMs)}ms: must be a positive number.` });
					return;
				}
				this.scheduleInterval(job.id, intervalMs);
			} else if (job.scheduleType === "once") {
				const target = new Date(job.schedule).getTime();
				if (target - Date.now() > 0) {
					this.scheduleTimeoutAt(job.id, target, () => {
						this.executeJob(job.id);
						const updated = this.persist(job.id, { enabled: false });
						if (updated) this.emit({ type: "updated", job: updated });
					});
				} else {
					store.update(job.id, { enabled: false, lastStatus: "error" });
					this.emit({ type: "error", jobId: job.id, error: `Scheduled time ${job.schedule} is in the past` });
				}
			} else {
				this.jobs.set(job.id, new Cron(job.schedule, () => this.executeJob(job.id)));
			}
		} catch (err) {
			this.emit({ type: "error", jobId: job.id, error: errorMessage(err) });
		}
	}

	/** Chain `MAX_TIMEOUT_MS` hops so delays > 2^31-1 ms never overflow Node's 32-bit timer limit. */
	private scheduleTimeoutAt(jobId: string, targetMs: number, onFire: () => void): void {
		const remaining = targetMs - Date.now();
		if (remaining <= 0) {
			this.intervals.delete(jobId);
			onFire();
			return;
		}
		const t = setTimeout(
			() => {
				if (this.intervals.get(jobId) !== t) return;
				if (targetMs - Date.now() > 0) {
					this.scheduleTimeoutAt(jobId, targetMs, onFire);
					return;
				}
				this.intervals.delete(jobId);
				onFire();
			},
			Math.min(remaining, MAX_TIMEOUT_MS),
		);
		this.intervals.set(jobId, t);
	}

	private scheduleInterval(jobId: string, intervalMs: number): void {
		const armNext = () => {
			this.scheduleTimeoutAt(jobId, Date.now() + intervalMs, () => {
				if (!this.store?.get(jobId)?.enabled) return;
				armNext();
				this.executeJob(jobId);
			});
		};
		armNext();
	}

	private unscheduleJob(id: string): void {
		const cron = this.jobs.get(id);
		if (cron) {
			cron.stop();
			this.jobs.delete(id);
		}
		const t = this.intervals.get(id);
		if (t) {
			clearTimeout(t);
			clearInterval(t);
			this.intervals.delete(id);
		}
	}

	private executeJob(id: string): void {
		const { store, pi, ctx, manager } = this;
		if (!store || !pi || !ctx || !manager) return;
		const job = store.get(id);
		if (!job?.enabled) return;

		this.persist(id, { lastStatus: "running" });

		let agentId: string;
		try {
			const dispatch = resolveSpawnType(job.subagent_type);
			if (!dispatch.ok) throw new Error(dispatch.message);
			if (job.model !== undefined) throw new Error(MODEL_OVERRIDE_ERROR);

			const config = getAgentConfig(dispatch.type);
			const resolvedModel = resolveConfiguredModel(config?.model, undefined, ctx.modelRegistry);
			const effectiveThinking = config?.thinking ?? job.thinking;
			let effectiveServiceTier = config?.serviceTier ?? job.service_tier;
			if (effectiveServiceTier && resolvedModel && !modelSupportsServiceTier(resolvedModel)) effectiveServiceTier = undefined;

			agentId = manager.spawn(pi, ctx, dispatch.type, job.prompt, {
				description: job.description,
				isBackground: true,
				bypassQueue: true,
				model: resolvedModel,
				maxTurns: config?.maxTurns ?? job.max_turns,
				isolated: job.isolated,
				thinkingLevel: effectiveThinking,
				serviceTier: effectiveServiceTier,
				isolation: job.isolation,
				invocation: {
					thinking: effectiveThinking,
					serviceTier: effectiveServiceTier,
					maxTurns: normalizeMaxTurns(config?.maxTurns ?? job.max_turns),
					isolated: job.isolated,
					runInBackground: true,
					isolation: job.isolation,
				},
			});
		} catch (err) {
			this.persist(id, { lastRun: new Date().toISOString(), lastStatus: "error" });
			this.emit({ type: "error", jobId: id, error: errorMessage(err) });
			return;
		}

		this.emit({ type: "fired", jobId: id, agentId, name: job.name });

		const finalize = (status: "success" | "error") => {
			const next = this.getNextRun(id);
			const current = store.get(id);
			this.persist(id, {
				lastRun: new Date().toISOString(),
				lastStatus: status,
				runCount: (current?.runCount ?? 0) + 1,
				nextRun: next,
			});
		};

		manager
			.awaitStartup(agentId)
			.then(() => manager.getRecord(agentId)?.promise)
			.then(() => {
				const status = manager.getRecord(agentId)?.status;
				finalize(status !== undefined && isTerminalFailureStatus(status) ? "error" : "success");
			})
			.catch(() => finalize("error"));
	}

	private persist(id: string, patch: Partial<ScheduledSubagent>): ScheduledSubagent | undefined {
		try {
			return this.store?.update(id, patch);
		} catch (err) {
			this.emit({ type: "error", jobId: id, error: errorMessage(err) });
			return undefined;
		}
	}

	private emit(event: ScheduleChangeEvent): void {
		this.pi?.events.emit("subagents:scheduled", event);
	}

	private requireStore(): ScheduleStore {
		if (!this.store) throw new Error("Scheduler not started — no active session.");
		return this.store;
	}

	static detectSchedule(s: string): { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string } {
		const trimmed = s.trim();
		const rel = SubagentScheduler.parseRelativeTime(trimmed);
		if (rel !== null) return { type: "once", normalized: rel };
		const ivl = SubagentScheduler.parseInterval(trimmed);
		if (ivl !== null) return { type: "interval", intervalMs: ivl, normalized: trimmed };
		if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
			const d = new Date(trimmed);
			if (!Number.isNaN(d.getTime())) {
				if (d.getTime() <= Date.now()) throw new Error(`Scheduled time ${d.toISOString()} is in the past.`);
				return { type: "once", normalized: d.toISOString() };
			}
		}
		if (SubagentScheduler.validateCronExpression(trimmed).valid) return { type: "cron", normalized: trimmed };
		throw new Error(
			`Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO).`,
		);
	}

	static validateCronExpression(expr: string): { valid: boolean; error?: string } {
		const trimmed = expr.trim();
		const fields = trimmed.split(/\s+/);
		if (fields.length !== 6) {
			return {
				valid: false,
				error: `Cron must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 0 9 * * 1" for 9am every Monday.`,
			};
		}
		let cron: Cron | undefined;
		try {
			cron = new Cron(trimmed, { paused: true });
			return { valid: true };
		} catch (e) {
			return { valid: false, error: e instanceof Error ? e.message : "Invalid cron expression" };
		} finally {
			cron?.stop();
		}
	}

	static parseRelativeTime(s: string): string | null {
		const ms = parseDurationMs(s, /^\+(\d+)(s|m|h|d)$/, false);
		if (ms === null) return null;
		const target = new Date(Date.now() + ms);
		return Number.isNaN(target.getTime()) ? null : target.toISOString();
	}

	static parseInterval(s: string): number | null {
		return parseDurationMs(s, /^(\d+)(s|m|h|d)$/, true);
	}
}
