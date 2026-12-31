/**
 * Canonical shared TypeScript contract and pure state helpers for Pika's
 * Unified Orchestration architecture.
 *
 * Re-exports the single-source-of-truth snapshot, command, and host-bridge
 * types sourced from `@pika/protocol` via `./host-context.ts`.
 */
import {
	ORCHESTRATION_CARD_STATUSES,
	ORCHESTRATION_COMMAND_ACTIONS,
	ORCHESTRATION_HERDER_STOP_SCOPES,
	ORCHESTRATION_STOP_TARGET_KINDS,
	ORCHESTRATION_WORKER_KINDS,
	ORCHESTRATION_WORKER_STATUSES,
	ORCHESTRATION_WORKTREE_STATUSES,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationCommandAction,
	type OrchestrationCommandResult,
	type OrchestrationControlCommand,
	type OrchestrationCouncil,
	type OrchestrationCouncilAdvisor,
	type OrchestrationHerderRun,
	type OrchestrationHerderStep,
	type OrchestrationHerderStopScope,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	type OrchestrationStopResult,
	type OrchestrationStopTarget,
	type OrchestrationStopTargetKind,
	type OrchestrationWorker,
	type OrchestrationWorkerKind,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	type OrchestrationWorktreeStatus,
} from "./host-context.ts";

export {
	ORCHESTRATION_CARD_STATUSES,
	ORCHESTRATION_COMMAND_ACTIONS,
	ORCHESTRATION_HERDER_STOP_SCOPES,
	ORCHESTRATION_STOP_TARGET_KINDS,
	ORCHESTRATION_WORKER_KINDS,
	ORCHESTRATION_WORKER_STATUSES,
	ORCHESTRATION_WORKTREE_STATUSES,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationCommandAction,
	type OrchestrationCommandResult,
	type OrchestrationControlCommand,
	type OrchestrationCouncil,
	type OrchestrationCouncilAdvisor,
	type OrchestrationHerderRun,
	type OrchestrationHerderStep,
	type OrchestrationHerderStopScope,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	type OrchestrationStopResult,
	type OrchestrationStopTarget,
	type OrchestrationStopTargetKind,
	type OrchestrationWorker,
	type OrchestrationWorkerKind,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	type OrchestrationWorktreeStatus,
};

/** Worker statuses representing an in-flight (non-terminal) worker. */
export const ORCHESTRATION_ACTIVE_WORKER_STATUSES = ["queued", "running", "waiting", "blocked"] as const;

const ACTIVE_WORKER_STATUS_SET: ReadonlySet<string> = new Set(ORCHESTRATION_ACTIVE_WORKER_STATUSES);

/** Returns true when a worker status is active (non-terminal). */
export function isOrchestrationWorkerActive(status: OrchestrationWorkerStatus): boolean {
	return ACTIVE_WORKER_STATUS_SET.has(status);
}

/** Active child/worker session ids present in an orchestration snapshot (visible workers/steps/advisors only). */
export function activeOrchestrationChildSessionIds(snapshot: OrchestrationStateSnapshot | undefined): string[] {
	if (!snapshot) return [];
	const ids = new Set<string>();
	for (const worker of snapshot.workers ?? []) {
		if (worker.sessionId && isOrchestrationWorkerActive(worker.status) && worker.finishedAt === undefined) ids.add(worker.sessionId);
	}
	for (const run of snapshot.herderRuns ?? []) {
		for (const step of run.steps ?? []) {
			if (step.sessionId && (step.running || step.status === "running")) ids.add(step.sessionId);
		}
	}
	for (const council of snapshot.councils ?? []) {
		for (const advisor of council.advisors ?? []) {
			if (advisor.sessionId && (advisor.running || advisor.status === "running")) ids.add(advisor.sessionId);
		}
	}
	return [...ids];
}

/** Constructs an empty v1 orchestration snapshot for `sessionId`. */
export function createEmptyOrchestrationSnapshot(
	sessionId: string,
	updatedAt: number = Date.now(),
): OrchestrationStateSnapshot {
	return {
		version: 1,
		sessionId,
		updatedAt,
		swarmActive: false,
		board: {
			version: 1,
			sessionId,
			updatedAt,
			cards: [],
		},
		workers: [],
		herderRuns: [],
		councils: [],
	};
}

/**
 * Counts active orchestration items in a snapshot without double-counting
 * Herder runs or Councils that already have active workers tracked in `workers`.
 */
export function countActiveOrchestrationItems(snapshot: OrchestrationStateSnapshot | undefined): number {
	if (!snapshot) return 0;
	let count = 0;
	const activeRunIds = new Set<string>();
	const activeCouncilIds = new Set<string>();

	for (const worker of snapshot.workers) {
		if (!isOrchestrationWorkerActive(worker.status)) continue;
		count++;
		if (worker.runId) activeRunIds.add(worker.runId);
		if (worker.councilId) activeCouncilIds.add(worker.councilId);
	}

	for (const run of snapshot.herderRuns) {
		if ((run.running || run.launchActive) && !activeRunIds.has(run.runId)) {
			count++;
		}
	}

	for (const council of snapshot.councils) {
		if (council.running && !activeCouncilIds.has(council.councilId)) {
			count++;
		}
	}

	return count;
}

const cleanNonEmpty = (value: string | undefined): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
};

/** Resolves the primary target identifier from an `OrchestrationStopTarget`. */
export function resolveOrchestrationStopTargetId(target: OrchestrationStopTarget): string | undefined {
	switch (target.kind) {
		case "worker":
			return cleanNonEmpty(target.id) ?? cleanNonEmpty(target.workerId);
		case "herder_launch":
		case "herder_run":
			return cleanNonEmpty(target.runId) ?? cleanNonEmpty(target.id);
		case "council":
			return cleanNonEmpty(target.councilId) ?? cleanNonEmpty(target.id);
	}
}
