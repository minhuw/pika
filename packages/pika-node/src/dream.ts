/**
 * Daemon-owned per-project `dream` scheduler (RFC-004 §3.2.4):
 * - Arms a `20 min` (`dreamIdleMinutes`) timer per canonical project `cwd` after top-level runs settle.
 * - Runs a read-only `dream` worker that disposes after `dream_commit`.
 * - Immediately cancels any armed timer OR in-flight `dream` on `cwd` when an interactive or Relay session
 *   wakes on `cwd`.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DEFAULT_DREAM_IDLE_MINUTES } from "./store.ts";

export interface DreamRunnerHandle {
	cwd: string;
	controller: AbortController;
	promise: Promise<void>;
}

export interface DreamSchedulerOptions {
	/** Idle delay in ms (defaults to `config.dreamIdleMinutes * 60_000`, i.e. 20 min). */
	idleMs?: () => number;
	/** Runs one read-only dream pass on `cwd`; must honor `signal` abort and dispose cleanly. */
	runDream: (cwd: string, signal: AbortSignal) => Promise<void>;
	log?: (line: string) => void;
}

function canonicalCwd(cwd: string): string {
	try {
		return realpathSync(cwd);
	} catch {
		return resolve(cwd);
	}
}

export class DreamScheduler {
	#options: DreamSchedulerOptions;
	#log: (line: string) => void;
	#timers = new Map<string, NodeJS.Timeout>();
	#inFlight = new Map<string, DreamRunnerHandle>();
	#disposed = false;

	constructor(options: DreamSchedulerOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
	}

	/** Called when a top-level agent run on `cwd` settles to idle: arms/resets the per-project dream timer. */
	onRunSettled(cwd: string): void {
		if (this.#disposed) return;
		const key = canonicalCwd(cwd);
		const existing = this.#timers.get(key);
		if (existing) clearTimeout(existing);
		const delayMs = this.#options.idleMs?.() ?? DEFAULT_DREAM_IDLE_MINUTES * 60_000;
		const timer = setTimeout(() => {
			this.#timers.delete(key);
			void this.#startDream(key);
		}, delayMs);
		timer.unref();
		this.#timers.set(key, timer);
	}

	/**
	 * Called whenever an interactive or Relay session wakes on `cwd`:
	 * immediately cancels any pending timer AND aborts any in-flight `dream` on `cwd`.
	 * Returns `true` if a pending timer or in-flight dream was cancelled.
	 */
	onSessionWake(cwd: string): boolean {
		const key = canonicalCwd(cwd);
		let cancelled = false;
		const timer = this.#timers.get(key);
		if (timer) {
			clearTimeout(timer);
			this.#timers.delete(key);
			cancelled = true;
		}
		const running = this.#inFlight.get(key);
		if (running) {
			running.controller.abort(new Error("cancelled by interactive or relay session wake"));
			this.#inFlight.delete(key);
			cancelled = true;
		}
		return cancelled;
	}

	isScheduled(cwd: string): boolean {
		return this.#timers.has(canonicalCwd(cwd));
	}

	isRunning(cwd: string): boolean {
		return this.#inFlight.has(canonicalCwd(cwd));
	}

	async #startDream(key: string): Promise<void> {
		if (this.#disposed || this.#inFlight.has(key)) return;
		const controller = new AbortController();
		const promise = this.#options
			.runDream(key, controller.signal)
			.catch((error) => {
				if (!controller.signal.aborted) {
					this.#log(`dream run failed for ${key}: ${error instanceof Error ? error.message : String(error)}`);
				}
			})
			.finally(() => {
				if (this.#inFlight.get(key)?.controller === controller) {
					this.#inFlight.delete(key);
				}
			});
		this.#inFlight.set(key, { cwd: key, controller, promise });
		await promise;
	}

	async dispose(): Promise<void> {
		this.#disposed = true;
		for (const timer of this.#timers.values()) clearTimeout(timer);
		this.#timers.clear();
		const running = [...this.#inFlight.values()];
		this.#inFlight.clear();
		for (const item of running) {
			item.controller.abort(new Error("daemon shutting down"));
		}
		await Promise.allSettled(running.map((item) => item.promise));
	}
}
