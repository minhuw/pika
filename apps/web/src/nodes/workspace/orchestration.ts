import {
	isOrchestrationStateSnapshot,
	ORCHESTRATION_CARD_STATUSES,
	ORCHESTRATION_WORKER_KINDS,
	ORCHESTRATION_WORKER_STATUSES,
	ORCHESTRATION_WORKTREE_STATUSES,
	sanitize,
	type AgentAttachEntry,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
	type OrchestrationBoardCardStatus,
	type OrchestrationCouncil,
	type OrchestrationHerderRun,
	type OrchestrationStateSnapshot,
	type OrchestrationWorker,
	type OrchestrationWorkerKind,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	type OrchestrationWorktreeStatus,
} from "../contract";
import {
	isRunningStatus,
	parseCouncils,
	parseHerderRuns,
	parseSubagentTree,
	type DescendantSelection,
	type SubagentTreeNode,
} from "./descendants";
import {
	latestSwarmBoardFromEntries,
	parseSwarmBoard,
	persistedSwarmActiveFromEntries,
	type WorkspaceSwarmCard,
} from "./swarm-board";

const ACTIVE_WORKER_STATUSES: ReadonlySet<string> = new Set(["queued", "running", "waiting", "blocked"]);
const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "error"]);
const WORKER_KIND_SET: ReadonlySet<string> = new Set(ORCHESTRATION_WORKER_KINDS);
const WORKER_STATUS_SET: ReadonlySet<string> = new Set(ORCHESTRATION_WORKER_STATUSES);
const WORKTREE_STATUS_SET: ReadonlySet<string> = new Set(ORCHESTRATION_WORKTREE_STATUSES);
const CARD_STATUS_SET: ReadonlySet<string> = new Set(ORCHESTRATION_CARD_STATUSES);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const cleanStr = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const trimmed = sanitize(value).trim();
	return trimmed || undefined;
};

const cleanMultiline = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	const cleaned = sanitize(value);
	return cleaned.trim() ? cleaned : undefined;
};

const nonNegInt = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;

export function isWorkerActiveStatus(status: string): boolean {
	const lower = status.trim().toLowerCase();
	return ACTIVE_WORKER_STATUSES.has(lower) || isRunningStatus(lower);
}

export function isFailedOrchestrationStatus(status: string): boolean {
	return FAILED_STATUSES.has(status.trim().toLowerCase());
}

export function isSteerableWorker(worker: Pick<OrchestrationWorker, "kind" | "status">): boolean {
	return (worker.kind === "agent" || worker.kind === "swarm") && isWorkerActiveStatus(worker.status);
}

export function worktreeBadgeLabel(status: OrchestrationWorktreeStatus): string {
	switch (status) {
		case "active":
			return "worktree";
		case "merged":
			return "merged";
		case "conflict":
			return "conflict";
		case "kept":
			return "kept";
		case "cleaned":
			return "cleaned";
	}
}

export interface UnifiedSwarmCard extends WorkspaceSwarmCard {
	worker?: OrchestrationWorker;
}

export interface UnifiedWorkerNode extends OrchestrationWorker {
	depth: number;
	label: string;
	active: boolean;
	steerable: boolean;
	/** True only when synthesized from a legacy `subagents_telemetry` fallback rather than canonical `orchestration_state`. */
	legacySubagent?: boolean;
}

export interface UnifiedHerderStep {
	runId: string;
	stepId: string;
	label: string;
	role?: string;
	status: string;
	running: boolean;
	attempt?: number;
	workerId?: string;
	sessionId?: string;
	summary?: string;
	worktreeBranch?: string;
	worker?: OrchestrationWorker;
}

export interface UnifiedHerderRun {
	runId: string;
	title: string;
	status: string;
	running: boolean;
	launchActive: boolean;
	goal?: string;
	planSummary?: string;
	completedSteps?: number;
	totalSteps?: number;
	steps: UnifiedHerderStep[];
}

export interface UnifiedCouncilAdvisor {
	councilId: string;
	advisorId: string;
	label: string;
	role?: string;
	model?: string;
	status: string;
	running: boolean;
	workerId?: string;
	sessionId?: string;
	summary?: string;
	worker?: OrchestrationWorker;
}

export interface UnifiedCouncil {
	councilId: string;
	title: string;
	status: string;
	running: boolean;
	phase?: string;
	advisors: UnifiedCouncilAdvisor[];
}

export type OrchestrationSelection =
	| { kind: "swarm_card"; card: UnifiedSwarmCard; worker?: OrchestrationWorker }
	| { kind: "worker"; worker: UnifiedWorkerNode }
	| { kind: "subagent"; node: SubagentTreeNode }
	| { kind: "herder_run"; run: UnifiedHerderRun }
	| { kind: "herder_step"; run: UnifiedHerderRun; step: UnifiedHerderStep; worker?: OrchestrationWorker }
	| { kind: "council"; council: UnifiedCouncil }
	| { kind: "council_advisor"; council: UnifiedCouncil; advisor: UnifiedCouncilAdvisor; worker?: OrchestrationWorker };

export interface OrchestrationSummary {
	totalItems: number;
	activeItems: number;
	totalCards: number;
	blockedCards: number;
	doingCards: number;
	todoCards: number;
	failedCards: number;
	doneCards: number;
	droppedCards: number;
	activeCards: number;
	settledCards: number;
	totalWorkers: number;
	activeWorkers: number;
	conflictWorkers: number;
	failedWorkers: number;
	activeRuns: number;
	activeCouncils: number;
	hasAlert: boolean;
	hasActivity: boolean;
}

export interface UnifiedOrchestrationView {
	swarmActive: boolean;
	cards: UnifiedSwarmCard[];
	herderRuns: UnifiedHerderRun[];
	standaloneWorkers: UnifiedWorkerNode[];
	councils: UnifiedCouncil[];
	allWorkers: OrchestrationWorker[];
	numericSubagentFallback?: number;
	summary: OrchestrationSummary;
	hasOrchestration: boolean;
}

export interface OrchestrationFallbacks {
	swarmActive?: boolean;
	swarmBoard?: Record<string, unknown>;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns?: Readonly<Record<string, Record<string, unknown>>>;
	councils?: Readonly<Record<string, Record<string, unknown>>>;
}

function normalizeWorktree(raw: unknown): OrchestrationWorkerWorktree | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const path = cleanStr(rec.path);
	const branch = cleanStr(rec.branch);
	const rawStatus = cleanStr(rec.status)?.toLowerCase();
	if (!path || !branch || !rawStatus || !WORKTREE_STATUS_SET.has(rawStatus)) return undefined;
	const baseHead = cleanStr(rec.baseHead);
	const diffStat = cleanMultiline(rec.diffStat);
	const conflictFiles = Array.isArray(rec.conflictFiles)
		? rec.conflictFiles.map(cleanStr).filter((item): item is string => Boolean(item))
		: undefined;
	return {
		path,
		branch,
		status: rawStatus as OrchestrationWorktreeStatus,
		...(baseHead ? { baseHead } : {}),
		...(diffStat ? { diffStat } : {}),
		...(conflictFiles && conflictFiles.length > 0 ? { conflictFiles } : {}),
	};
}

function normalizeWorker(raw: unknown): OrchestrationWorker | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const id = cleanStr(rec.id);
	const role = cleanStr(rec.role) ?? "worker";
	const rawKind = cleanStr(rec.kind)?.toLowerCase() ?? "agent";
	const rawStatus = cleanStr(rec.status)?.toLowerCase() ?? "running";
	if (!id) return undefined;
	const kind: OrchestrationWorkerKind = WORKER_KIND_SET.has(rawKind) ? (rawKind as OrchestrationWorkerKind) : "agent";
	const status: OrchestrationWorkerStatus = WORKER_STATUS_SET.has(rawStatus)
		? (rawStatus as OrchestrationWorkerStatus)
		: isRunningStatus(rawStatus)
			? "running"
			: isFailedOrchestrationStatus(rawStatus)
				? "failed"
				: "done";
	const parentId = cleanStr(rec.parentId);
	const description = cleanMultiline(rec.description);
	const model = cleanStr(rec.model);
	const sessionId = cleanStr(rec.sessionId);
	const sessionFile = cleanStr(rec.sessionFile);
	const activeTool = cleanStr(rec.activeTool);
	const output = cleanMultiline(rec.output);
	const error = cleanMultiline(rec.error);
	const cardId = cleanStr(rec.cardId);
	const runId = cleanStr(rec.runId);
	const stepId = cleanStr(rec.stepId);
	const councilId = cleanStr(rec.councilId);
	const worktree = normalizeWorktree(rec.worktree);
	const startedAt = nonNegInt(rec.startedAt);
	const updatedAt = nonNegInt(rec.updatedAt);
	const finishedAt = nonNegInt(rec.finishedAt);

	return {
		id,
		kind,
		role,
		status,
		...(parentId && parentId !== id ? { parentId } : {}),
		...(description ? { description } : {}),
		...(model ? { model } : {}),
		...(sessionId ? { sessionId } : {}),
		...(sessionFile ? { sessionFile } : {}),
		...(activeTool ? { activeTool } : {}),
		...(output ? { output } : {}),
		...(error ? { error } : {}),
		...(cardId ? { cardId } : {}),
		...(runId ? { runId } : {}),
		...(stepId ? { stepId } : {}),
		...(councilId ? { councilId } : {}),
		...(worktree ? { worktree } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(finishedAt !== undefined ? { finishedAt } : {}),
	};
}

function normalizeBoard(raw: unknown, fallbackSessionId?: string): OrchestrationBoard {
	const parsed = parseSwarmBoard(raw);
	const cards: OrchestrationBoardCard[] = parsed.cards.map((card) => {
		const status: OrchestrationBoardCardStatus = CARD_STATUS_SET.has(card.status) ? card.status : "todo";
		return {
			id: card.id,
			title: card.title,
			status,
			...(card.workerId ? { workerId: card.workerId } : {}),
			...(card.agent ? { agent: card.agent } : {}),
			...(card.note ? { note: card.note } : {}),
			...(card.createdBy ? { createdBy: card.createdBy } : {}),
			...(card.updatedBy ? { updatedBy: card.updatedBy } : {}),
			...(card.createdAt !== undefined ? { createdAt: card.createdAt } : {}),
			...(card.updatedAt !== undefined ? { updatedAt: card.updatedAt } : {}),
		};
	});
	const sessionId = parsed.sessionId ?? (fallbackSessionId ? cleanStr(fallbackSessionId) : undefined);
	return {
		version: 1,
		...(sessionId ? { sessionId } : {}),
		...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}),
		cards,
	};
}

function normalizeHerderRun(raw: unknown): OrchestrationHerderRun | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const runId = cleanStr(rec.runId);
	if (!runId) return undefined;
	const title = cleanStr(rec.title) ?? runId;
	const status = cleanStr(rec.status) ?? "running";
	const rawSteps = Array.isArray(rec.steps) ? rec.steps : [];
	const steps = rawSteps
		.map((item, index) => {
			const s = asRecord(item);
			if (!s) return undefined;
			const stepId = cleanStr(s.stepId) ?? `${runId}:step-${index + 1}`;
			const label = cleanStr(s.label) ?? stepId;
			const stepStatus = cleanStr(s.status) ?? "pending";
			const role = cleanStr(s.role);
			const attempt = nonNegInt(s.attempt);
			const workerId = cleanStr(s.workerId);
			const sessionId = cleanStr(s.sessionId);
			const summary = cleanMultiline(s.summary);
			const worktreeBranch = cleanStr(s.worktreeBranch);
			return {
				stepId,
				label,
				status: stepStatus,
				running: typeof s.running === "boolean" ? s.running : isRunningStatus(stepStatus),
				...(role ? { role } : {}),
				...(attempt !== undefined ? { attempt } : {}),
				...(workerId ? { workerId } : {}),
				...(sessionId ? { sessionId } : {}),
				...(summary ? { summary } : {}),
				...(worktreeBranch ? { worktreeBranch } : {}),
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined);
	const goal = cleanMultiline(rec.goal);
	const planSummary = cleanMultiline(rec.planSummary);
	const completedSteps = nonNegInt(rec.completedSteps);
	const totalSteps = nonNegInt(rec.totalSteps);
	return {
		runId,
		title,
		status,
		running: typeof rec.running === "boolean" ? rec.running : isRunningStatus(status) || steps.some((s) => s.running),
		launchActive: rec.launchActive === true,
		...(goal ? { goal } : {}),
		...(planSummary ? { planSummary } : {}),
		...(completedSteps !== undefined ? { completedSteps } : {}),
		...(totalSteps !== undefined ? { totalSteps } : {}),
		steps,
	};
}

function normalizeCouncil(raw: unknown): OrchestrationCouncil | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const councilId = cleanStr(rec.councilId);
	if (!councilId) return undefined;
	const title = cleanStr(rec.title) ?? `Council ${councilId}`;
	const status = cleanStr(rec.status) ?? "running";
	const phase = cleanStr(rec.phase);
	const rawAdvisors = Array.isArray(rec.advisors) ? rec.advisors : [];
	const advisors = rawAdvisors
		.map((item, index) => {
			const a = asRecord(item);
			if (!a) return undefined;
			const advisorId = cleanStr(a.advisorId) ?? `${councilId}:advisor-${index + 1}`;
			const label = cleanStr(a.label) ?? advisorId;
			const advisorStatus = cleanStr(a.status) ?? status;
			const role = cleanStr(a.role);
			const model = cleanStr(a.model);
			const workerId = cleanStr(a.workerId);
			const sessionId = cleanStr(a.sessionId);
			const summary = cleanMultiline(a.summary);
			return {
				advisorId,
				label,
				status: advisorStatus,
				running: typeof a.running === "boolean" ? a.running : isRunningStatus(advisorStatus),
				...(role ? { role } : {}),
				...(model ? { model } : {}),
				...(workerId ? { workerId } : {}),
				...(sessionId ? { sessionId } : {}),
				...(summary ? { summary } : {}),
			};
		})
		.filter((item): item is NonNullable<typeof item> => item !== undefined);
	return {
		councilId,
		title,
		status,
		running: typeof rec.running === "boolean" ? rec.running : isRunningStatus(status) || advisors.some((a) => a.running),
		...(phase ? { phase } : {}),
		advisors,
	};
}

/** Validates and sanitizes an incoming `orchestration_state` snapshot tolerances-first. */
export function normalizeOrchestrationSnapshot(raw: unknown): OrchestrationStateSnapshot | undefined {
	const rec = asRecord(raw);
	if (!rec || rec.version !== 1) return undefined;
	if (!isOrchestrationStateSnapshot(raw)) {
		if (typeof rec.swarmActive !== "boolean" || !asRecord(rec.board)) return undefined;
	}
	const sessionId = cleanStr(rec.sessionId) ?? "session";
	const updatedAt = nonNegInt(rec.updatedAt) ?? Date.now();
	const swarmActive = rec.swarmActive === true;
	const board = normalizeBoard(rec.board, sessionId);
	const workers = Array.isArray(rec.workers)
		? rec.workers.map(normalizeWorker).filter((w): w is OrchestrationWorker => w !== undefined)
		: [];
	const herderRuns = Array.isArray(rec.herderRuns)
		? rec.herderRuns.map(normalizeHerderRun).filter((r): r is OrchestrationHerderRun => r !== undefined)
		: [];
	const councils = Array.isArray(rec.councils)
		? rec.councils.map(normalizeCouncil).filter((c): c is OrchestrationCouncil => c !== undefined)
		: [];

	return {
		version: 1,
		sessionId,
		updatedAt,
		swarmActive,
		board,
		workers,
		herderRuns,
		councils,
	};
}

/**
 * Hydrates a baseline `OrchestrationStateSnapshot` from persisted `customType: "swarm"` (`active ?? base`)
 * and `customType: "swarm-board"` session entries so hibernated Swarm sessions render immediately on attach.
 */
export function hydrateOrchestrationFromEntries(
	entries: readonly AgentAttachEntry[],
	sessionId: string,
	fallbackSwarmActive?: boolean,
): OrchestrationStateSnapshot | undefined {
	const persistedActive = persistedSwarmActiveFromEntries(entries);
	const persistedBoardRaw = latestSwarmBoardFromEntries(entries);
	const effectiveActive = persistedActive ?? (fallbackSwarmActive === true);
	if (!persistedBoardRaw && persistedActive === undefined && !effectiveActive) return undefined;
	const board = normalizeBoard(persistedBoardRaw ?? { version: 1, cards: [] }, sessionId);
	const cleanSession = cleanStr(board.sessionId) ?? cleanStr(sessionId) ?? "session";
	return {
		version: 1,
		sessionId: cleanSession,
		updatedAt: board.updatedAt ?? 0,
		swarmActive: effectiveActive,
		board: { ...board, sessionId: cleanSession },
		workers: [],
		herderRuns: [],
		councils: [],
	};
}

/**
 * Patches an existing (or absent) `OrchestrationStateSnapshot` when a persisted `customType: "swarm"`
 * or `customType: "swarm-board"` entry is appended, preserving live `workers`, `herderRuns`, and `councils`.
 */
export function patchOrchestrationFromEntry(
	current: OrchestrationStateSnapshot | undefined,
	record: Record<string, unknown>,
	allEntries: readonly AgentAttachEntry[],
	sessionId: string,
): OrchestrationStateSnapshot | undefined {
	if (record.type !== "custom") return undefined;
	if (record.customType === "swarm") {
		const nextActive = persistedSwarmActiveFromEntries(allEntries);
		if (nextActive === undefined) return undefined;
		if (current) {
			return { ...current, swarmActive: nextActive, updatedAt: Math.max(current.updatedAt, Date.now()) };
		}
		return hydrateOrchestrationFromEntries(allEntries, sessionId, nextActive);
	}
	if (record.customType === "swarm-board") {
		const data = asRecord(record.data);
		if (!data) return undefined;
		const board = normalizeBoard(data, current?.sessionId ?? sessionId);
		if (current) {
			return { ...current, board, updatedAt: board.updatedAt ?? Math.max(current.updatedAt, Date.now()) };
		}
		return hydrateOrchestrationFromEntries(allEntries, sessionId);
	}
	return undefined;
}

/** Patches `board` on an existing (or new) `OrchestrationStateSnapshot` when a legacy `swarm_board` event arrives. */
export function patchOrchestrationFromLegacyBoard(
	current: OrchestrationStateSnapshot | undefined,
	rawBoard: Record<string, unknown> | undefined,
	sessionId: string,
	fallbackSwarmActive = false,
): OrchestrationStateSnapshot | undefined {
	if (!rawBoard) {
		if (!current) return undefined;
		return { ...current, board: { version: 1, sessionId: current.sessionId, cards: [] } };
	}
	const board = normalizeBoard(rawBoard, current?.sessionId ?? sessionId);
	if (current) {
		return { ...current, board, updatedAt: board.updatedAt ?? Math.max(current.updatedAt, Date.now()) };
	}
	const cleanSession = cleanStr(board.sessionId) ?? cleanStr(sessionId) ?? "session";
	return {
		version: 1,
		sessionId: cleanSession,
		updatedAt: board.updatedAt ?? Date.now(),
		swarmActive: fallbackSwarmActive,
		board: { ...board, sessionId: cleanSession },
		workers: [],
		herderRuns: [],
		councils: [],
	};
}

function buildWorkerTree(workers: readonly OrchestrationWorker[]): UnifiedWorkerNode[] {
	if (workers.length === 0) return [];
	const byId = new Map<string, OrchestrationWorker>();
	const orderedIds: string[] = [];
	for (const worker of workers) {
		if (!byId.has(worker.id)) orderedIds.push(worker.id);
		byId.set(worker.id, worker);
	}

	const childrenOf = new Map<string, string[]>();
	const roots: string[] = [];
	for (const id of orderedIds) {
		const pid = byId.get(id)!.parentId;
		if (pid && pid !== id && byId.has(pid)) {
			const bucket = childrenOf.get(pid);
			if (bucket) bucket.push(id);
			else childrenOf.set(pid, [id]);
		} else {
			roots.push(id);
		}
	}

	const result: UnifiedWorkerNode[] = [];
	const visited = new Set<string>();
	const walk = (id: string, depth: number) => {
		if (visited.has(id)) return;
		visited.add(id);
		const worker = byId.get(id);
		if (!worker) return;
		const active = isWorkerActiveStatus(worker.status);
		result.push({
			...worker,
			depth,
			label: cleanStr(worker.description) ?? cleanStr(worker.role) ?? worker.id,
			active,
			steerable: isSteerableWorker(worker),
		});
		for (const childId of childrenOf.get(id) ?? []) walk(childId, depth + 1);
	};
	for (const rootId of roots) walk(rootId, 0);
	for (const id of orderedIds) if (!visited.has(id)) walk(id, 0);
	return result;
}

function legacySubagentsToWorkerNodes(nodes: readonly SubagentTreeNode[]): UnifiedWorkerNode[] {
	return nodes.map((node) => {
		const lower = node.status.trim().toLowerCase();
		const status: OrchestrationWorkerStatus = WORKER_STATUS_SET.has(lower)
			? (lower as OrchestrationWorkerStatus)
			: node.running
				? "running"
				: isFailedOrchestrationStatus(lower)
					? "failed"
					: "done";
		return {
			id: node.subagentId,
			...(node.parentSubagentId ? { parentId: node.parentSubagentId } : {}),
			kind: "agent",
			role: node.agentType ?? "subagent",
			...(node.description ? { description: node.description } : {}),
			status,
			...(node.model ? { model: node.model } : {}),
			...(node.sessionId ? { sessionId: node.sessionId } : {}),
			...(node.activeTool ? { activeTool: node.activeTool } : {}),
			...(node.output ? { output: node.output } : {}),
			...(node.councilId ? { councilId: node.councilId } : {}),
			depth: node.depth,
			label: node.label,
			active: node.running,
			steerable: false,
			legacySubagent: true,
		};
	});
}

/**
 * Canonical unified view normalizer: combines `OrchestrationStateSnapshot` (primary source of truth)
 * with tolerant fallbacks for legacy/test fixtures (`swarmBoard`, `subagentsTelemetry`, `herderRuns`, `councils`).
 */
export function parseOrchestrationView(
	snapshot: OrchestrationStateSnapshot | undefined,
	fallbacks?: OrchestrationFallbacks,
): UnifiedOrchestrationView {
	const normalizedSnap = snapshot ? normalizeOrchestrationSnapshot(snapshot) : undefined;
	const swarmActive = normalizedSnap ? normalizedSnap.swarmActive : Boolean(fallbacks?.swarmActive);

	const workers = normalizedSnap?.workers ?? [];
	const workersById = new Map<string, OrchestrationWorker>();
	const workersByCardId = new Map<string, OrchestrationWorker>();
	const workersByRunStep = new Map<string, OrchestrationWorker>();
	for (const worker of workers) {
		workersById.set(worker.id, worker);
		if (worker.cardId && !workersByCardId.has(worker.cardId)) workersByCardId.set(worker.cardId, worker);
		if (worker.runId && worker.stepId) workersByRunStep.set(`${worker.runId}\0${worker.stepId}`, worker);
	}

	const attachedWorkerIds = new Set<string>();

	// 1. Swarm Cards linked to their live OrchestrationWorker
	const boardSource =
		normalizedSnap && (normalizedSnap.board.cards.length > 0 || !fallbacks?.swarmBoard)
			? normalizedSnap.board
			: fallbacks?.swarmBoard;
	const parsedBoard = parseSwarmBoard(boardSource);
	const cards: UnifiedSwarmCard[] = parsedBoard.cards.map((card) => {
		const linkedWorker =
			(card.workerId ? workersById.get(card.workerId) : undefined) ??
			workersByCardId.get(card.id);
		if (linkedWorker) attachedWorkerIds.add(linkedWorker.id);
		return {
			...card,
			...(linkedWorker ? { worker: linkedWorker, workerId: card.workerId ?? linkedWorker.id } : {}),
		};
	});

	// 2. Herder Runs & nested steps
	const herderRuns: UnifiedHerderRun[] =
		normalizedSnap && normalizedSnap.herderRuns.length > 0
			? normalizedSnap.herderRuns.map((run) => {
					const steps: UnifiedHerderStep[] = run.steps.map((step) => {
						const linkedWorker =
							(step.workerId ? workersById.get(step.workerId) : undefined) ??
							workersByRunStep.get(`${run.runId}\0${step.stepId}`);
						if (linkedWorker) attachedWorkerIds.add(linkedWorker.id);
						const worktreeBranch = step.worktreeBranch ?? linkedWorker?.worktree?.branch;
						return {
							runId: run.runId,
							stepId: step.stepId,
							label: step.label,
							status: step.status,
							running: step.running,
							...(step.role ? { role: step.role } : {}),
							...(step.attempt !== undefined ? { attempt: step.attempt } : {}),
							...(step.workerId ?? linkedWorker?.id ? { workerId: step.workerId ?? linkedWorker?.id } : {}),
							...(step.sessionId ?? linkedWorker?.sessionId ? { sessionId: step.sessionId ?? linkedWorker?.sessionId } : {}),
							...(step.summary ?? linkedWorker?.output ? { summary: step.summary ?? linkedWorker?.output } : {}),
							...(worktreeBranch ? { worktreeBranch } : {}),
							...(linkedWorker ? { worker: linkedWorker } : {}),
						};
					});
					return {
						runId: run.runId,
						title: run.title,
						status: run.status,
						running: run.running || steps.some((s) => s.running),
						launchActive: run.launchActive,
						...(run.goal ? { goal: run.goal } : {}),
						...(run.planSummary ? { planSummary: run.planSummary } : {}),
						...(run.completedSteps !== undefined ? { completedSteps: run.completedSteps } : {}),
						...(run.totalSteps !== undefined ? { totalSteps: run.totalSteps } : {}),
						steps,
					};
				})
			: parseHerderRuns(fallbacks?.herderRuns).map((run) => ({
					...run,
					steps: run.steps.map((step) => ({ ...step })),
				}));

	// 3. Councils & nested advisors
	const councils: UnifiedCouncil[] =
		normalizedSnap && normalizedSnap.councils.length > 0
			? normalizedSnap.councils.map((council) => {
					const advisors: UnifiedCouncilAdvisor[] = council.advisors.map((advisor) => {
						const linkedWorker = advisor.workerId ? workersById.get(advisor.workerId) : undefined;
						if (linkedWorker) attachedWorkerIds.add(linkedWorker.id);
						return {
							councilId: council.councilId,
							advisorId: advisor.advisorId,
							label: advisor.label,
							status: advisor.status,
							running: advisor.running,
							...(advisor.role ? { role: advisor.role } : {}),
							...(advisor.model ?? linkedWorker?.model ? { model: advisor.model ?? linkedWorker?.model } : {}),
							...(advisor.workerId ?? linkedWorker?.id ? { workerId: advisor.workerId ?? linkedWorker?.id } : {}),
							...(advisor.sessionId ?? linkedWorker?.sessionId ? { sessionId: advisor.sessionId ?? linkedWorker?.sessionId } : {}),
							...(advisor.summary ?? linkedWorker?.output ? { summary: advisor.summary ?? linkedWorker?.output } : {}),
							...(linkedWorker ? { worker: linkedWorker } : {}),
						};
					});
					return {
						councilId: council.councilId,
						title: council.title,
						status: council.status,
						running: council.running || advisors.some((a) => a.running),
						...(council.phase ? { phase: council.phase } : {}),
						advisors,
					};
				})
			: parseCouncils(fallbacks?.councils).map((council) => ({
					...council,
					advisors: council.advisors.map((advisor) => ({ ...advisor })),
				}));

	// 4. Standalone Workers (not already attached to a Swarm card, Herder step, or Council advisor)
	const herderRunIds = new Set(herderRuns.map((r) => r.runId));
	const councilIds = new Set(councils.map((c) => c.councilId));
	let standaloneWorkers: UnifiedWorkerNode[];
	let numericSubagentFallback: number | undefined;

	if (workers.length > 0) {
		const unattached = workers.filter((worker) => {
			if (attachedWorkerIds.has(worker.id)) return false;
			if (worker.kind === "herder" && worker.runId && herderRunIds.has(worker.runId)) return false;
			if (worker.kind === "council" && worker.councilId && councilIds.has(worker.councilId)) return false;
			return true;
		});
		standaloneWorkers = buildWorkerTree(unattached);
	} else {
		const parsedLegacy = parseSubagentTree(fallbacks?.subagentsTelemetry);
		standaloneWorkers = legacySubagentsToWorkerNodes(parsedLegacy.nodes);
		if (standaloneWorkers.length === 0 && parsedLegacy.summaryCount && parsedLegacy.summaryCount > 0) {
			numericSubagentFallback = parsedLegacy.summaryCount;
		}
	}

	const allWorkers: OrchestrationWorker[] = workers.length > 0 ? workers : standaloneWorkers;

	// Summary metrics
	let blockedCards = 0;
	let doingCards = 0;
	let todoCards = 0;
	let failedCards = 0;
	let doneCards = 0;
	let droppedCards = 0;
	for (const card of cards) {
		if (card.status === "blocked") blockedCards++;
		else if (card.status === "doing") doingCards++;
		else if (card.status === "todo") todoCards++;
		else if (card.status === "failed") failedCards++;
		else if (card.status === "done") doneCards++;
		else if (card.status === "dropped") droppedCards++;
	}
	const activeCards = blockedCards + doingCards + todoCards;
	const settledCards = doneCards + failedCards + droppedCards;

	let activeWorkers = 0;
	let conflictWorkers = 0;
	let failedWorkers = 0;
	for (const worker of allWorkers) {
		if (isWorkerActiveStatus(worker.status)) activeWorkers++;
		if (worker.worktree?.status === "conflict") conflictWorkers++;
		if (isFailedOrchestrationStatus(worker.status)) failedWorkers++;
	}

	const activeStandaloneWorkers = standaloneWorkers.filter((w) => w.active).length;
	const activeRuns = herderRuns.filter((r) => r.running).length;
	const activeCouncils = councils.filter((c) => c.running).length;

	const rawItemCount = cards.length + herderRuns.length + standaloneWorkers.length + councils.length;
	const totalItems = rawItemCount > 0 ? rawItemCount : (numericSubagentFallback ?? 0);
	const activeItems = activeCards + activeRuns + activeStandaloneWorkers + activeCouncils + (numericSubagentFallback ?? 0);

	const hasFailedRun = herderRuns.some((r) => isFailedOrchestrationStatus(r.status));
	const hasFailedCouncil = councils.some((c) => isFailedOrchestrationStatus(c.status));
	const hasAlert = blockedCards > 0 || conflictWorkers > 0 || failedCards > 0 || failedWorkers > 0 || hasFailedRun || hasFailedCouncil;
	const hasActivity = activeCards > 0 || activeWorkers > 0 || activeRuns > 0 || activeCouncils > 0 || (numericSubagentFallback ?? 0) > 0;

	return {
		swarmActive,
		cards,
		herderRuns,
		standaloneWorkers,
		councils,
		allWorkers,
		...(numericSubagentFallback !== undefined ? { numericSubagentFallback } : {}),
		summary: {
			totalItems,
			activeItems,
			totalCards: cards.length,
			blockedCards,
			doingCards,
			todoCards,
			failedCards,
			doneCards,
			droppedCards,
			activeCards,
			settledCards,
			totalWorkers: allWorkers.length,
			activeWorkers,
			conflictWorkers,
			failedWorkers,
			activeRuns,
			activeCouncils,
			hasAlert,
			hasActivity,
		},
		hasOrchestration: swarmActive || totalItems > 0,
	};
}

/** Converts a legacy `DescendantSelection` into a canonical `OrchestrationSelection`. */
export function descendantToOrchestrationSelection(selection: DescendantSelection | OrchestrationSelection): OrchestrationSelection {
	return selection;
}

/** Refreshes an open `OrchestrationSelection` against the latest live `UnifiedOrchestrationView`. */
export function resolveLiveOrchestrationSelection(
	selection: OrchestrationSelection,
	view: UnifiedOrchestrationView,
): OrchestrationSelection {
	switch (selection.kind) {
		case "swarm_card": {
			const card = view.cards.find((c) => c.id === selection.card.id);
			if (!card) return selection;
			return { kind: "swarm_card", card, ...(card.worker ? { worker: card.worker } : {}) };
		}
		case "worker": {
			const worker = view.standaloneWorkers.find((w) => w.id === selection.worker.id);
			if (worker) return { kind: "worker", worker };
			const fromAll = view.allWorkers.find((w) => w.id === selection.worker.id);
			if (fromAll) {
				return {
					kind: "worker",
					worker: {
						...fromAll,
						depth: selection.worker.depth,
						label: cleanStr(fromAll.description) ?? cleanStr(fromAll.role) ?? fromAll.id,
						active: isWorkerActiveStatus(fromAll.status),
						steerable: isSteerableWorker(fromAll),
					},
				};
			}
			return selection;
		}
		case "subagent": {
			const worker = view.standaloneWorkers.find((w) => w.id === selection.node.subagentId);
			if (worker) {
				if (worker.legacySubagent) {
					return {
						kind: "subagent",
						node: {
							...selection.node,
							status: worker.status,
							running: worker.active,
							...(worker.activeTool ? { activeTool: worker.activeTool } : {}),
							...(worker.output ? { output: worker.output } : {}),
							...(worker.model ? { model: worker.model } : {}),
							...(worker.sessionId ? { sessionId: worker.sessionId } : {}),
						},
					};
				}
				return { kind: "worker", worker };
			}
			return selection;
		}
		case "herder_run": {
			const run = view.herderRuns.find((r) => r.runId === selection.run.runId);
			return run ? { kind: "herder_run", run } : selection;
		}
		case "herder_step": {
			const run = view.herderRuns.find((r) => r.runId === selection.run.runId);
			const step = run?.steps.find((s) => s.stepId === selection.step.stepId);
			return run && step ? { kind: "herder_step", run, step, ...(step.worker ? { worker: step.worker } : {}) } : selection;
		}
		case "council": {
			const council = view.councils.find((c) => c.councilId === selection.council.councilId);
			return council ? { kind: "council", council } : selection;
		}
		case "council_advisor": {
			const council = view.councils.find((c) => c.councilId === selection.council.councilId);
			const advisor = council?.advisors.find((a) => a.advisorId === selection.advisor.advisorId);
			return council && advisor
				? { kind: "council_advisor", council, advisor, ...(advisor.worker ? { worker: advisor.worker } : {}) }
				: selection;
		}
	}
}
