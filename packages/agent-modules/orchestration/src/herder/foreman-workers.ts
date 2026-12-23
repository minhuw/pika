import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ForemanPool } from "../../../host-context.ts";
import type { OrchestrationKernel } from "../kernel.ts";
import { foremanCandidates, readForemanQuota } from "../swarm/foreman-quota.ts";
import { type RoleDefinition, type ThinkingLevel, WorkerExecutionError } from "../types.ts";

export interface SelectedForemanRoute {
	model: string;
	thinking?: ThinkingLevel;
}

const fatal = (message: string, cause?: unknown) =>
	new WorkerExecutionError(
		"fatal",
		`Foreman worker selection failed: ${message}`,
		cause === undefined ? undefined : { cause },
	);
const aborted = () => new WorkerExecutionError("fatal", "aborted");

// A quota row refers to a slot; even an in-place edit invalidates that mapping.
const poolSnapshot = (pool: ForemanPool): string => JSON.stringify([pool.workers, pool.thinking, pool.arena]);

/**
 * Selects one approved, catalog-available Foreman worker route per fresh Herder writing step attempt.
 * Read-only roles, verification (`verifier`), and delivery (`curator`) pass through unchanged.
 * Cancels stale lookups immediately if Foreman mode or the session's worker pool changes.
 */
export function createForemanWorkerSelector(
	kernel: OrchestrationKernel,
	pi: ExtensionAPI | undefined,
	getCtx: () => ExtensionContext | undefined,
): (role: RoleDefinition, write: boolean, signal: AbortSignal) => Promise<SelectedForemanRoute | undefined> {
	// Balance canonical routes across attempts within one run so aliases don't buy extra turns.
	const counts = new Map<string, number>();

	return async (_role, write, signal): Promise<SelectedForemanRoute | undefined> => {
		if (!write) return undefined;
		const ctx = getCtx();
		if (!ctx) return undefined;
		const sessionId = ctx.sessionManager.getSessionId();

		if (!kernel.host.sessionModes.has(sessionId, "foreman") || kernel.host.sessionModes.has(sessionId, "swarm")) {
			return undefined;
		}
		const pool = kernel.getForemanPool(sessionId);
		if (!pool || !Array.isArray(pool.workers) || pool.workers.length === 0) {
			throw fatal("the session has no approved worker pool.");
		}
		if (typeof ctx.modelRegistry?.getAvailable !== "function") {
			throw fatal("the worker model catalog is unavailable.");
		}

		const ctxSignal = (ctx as { signal?: AbortSignal }).signal;
		if (signal.aborted || ctxSignal?.aborted) throw aborted();
		const before = poolSnapshot(pool);

		// Any mode or pool change (even switching away and back to an identical pool) invalidates this lookup.
		const changed = new AbortController();
		const onModeChange = (changedSession: string) => {
			if (changedSession === sessionId) changed.abort();
		};
		const unsubModes = kernel.host.sessionModes.subscribe(onModeChange);
		const unsubForeman = kernel.subscribeForeman(onModeChange);

		let rows: Awaited<ReturnType<typeof readForemanQuota>>;
		try {
			rows = await readForemanQuota(kernel.host, pi, ctx, AbortSignal.any([signal, changed.signal]));
		} catch (error) {
			if (signal.aborted || ctxSignal?.aborted) throw aborted();
			throw fatal("the worker model catalog or quota is unavailable.", error);
		} finally {
			unsubModes();
			unsubForeman();
		}

		if (signal.aborted || ctxSignal?.aborted) throw aborted();
		const current = getCtx();
		const currentSignal = (current as { signal?: AbortSignal } | undefined)?.signal;
		if (!current || currentSignal?.aborted) throw aborted();
		if (
			changed.signal.aborted ||
			current.sessionManager.getSessionId() !== sessionId ||
			kernel.getForemanPool(sessionId) !== pool ||
			poolSnapshot(pool) !== before
		) {
			throw fatal("the session or worker pool changed during lookup.");
		}
		// `readForemanQuota` returns [] on cancellation or pool replacement; never interpret that as all eligible.
		if (rows.length === 0) {
			throw fatal("the worker quota or catalog lookup was cancelled or invalidated.");
		}

		const eligible = [...foremanCandidates(pool, rows).values()];
		// Prefer confirmed quota headroom, then least-used canonical route, preserving slot order on ties.
		const [chosen] = eligible.sort(
			(a, b) => Number(b.verified) - Number(a.verified) || (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0),
		);
		if (!chosen) throw fatal("no approved worker is eligible.");
		const worker = pool.workers[chosen.slot - 1]!;

		// Recheck the exact provider and model right before launch.
		const availableNow =
			typeof current.modelRegistry?.getAvailable === "function" ? current.modelRegistry.getAvailable() : undefined;
		if (!availableNow?.some((m) => m.provider === worker.provider && m.id === worker.modelId)) {
			throw fatal(`approved worker "${worker.provider}/${worker.modelId}" is no longer available in the model catalog.`);
		}

		counts.set(chosen.id, (counts.get(chosen.id) ?? 0) + 1);
		return {
			model: `${worker.provider}/${worker.modelId}`,
			...(pool.thinking !== undefined ? { thinking: pool.thinking as ThinkingLevel } : {}),
		};
	};
}
