/**
 * kernel.ts — Host-scoped OrchestrationKernel & unified OrchestrationHostBridge.
 *
 * Single source of truth connecting WorkerRuntime, Swarm, Herder, Council, and the Pika Host Bridge.
 */
import { type AgentHostContext, createAgentHostContext } from "../../host-context.ts";
import {
	countActiveOrchestrationItems,
	createEmptyOrchestrationSnapshot,
	isOrchestrationWorkerActive,
	type OrchestrationBoard,
	type OrchestrationBoardCard,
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
	type OrchestrationWorker,
	type OrchestrationWorkerWorktree,
	resolveOrchestrationStopTargetId,
} from "../../orchestration-contract.ts";
import { WorkerRuntime } from "./runtime.ts";
import { errorMessage } from "./types.ts";

const KERNEL_STATE_KEY = "orchestration.kernel";

// Wire-contract bounds mirroring `orchestrationStateSnapshotSchema` in `@pika/protocol`.
const KiB = 1024;
const MAX_SNAPSHOT_BYTES = 768 * KiB;
const MAX_PATH_BYTES = 4_096;
const MAX_BOARD_CARDS = 512;
const MAX_WORKERS = 256;
const MAX_HERDER_RUNS = 64;
const MAX_HERDER_STEPS = 256;
const MAX_COUNCILS = 64;
const MAX_COUNCIL_ADVISORS = 64;
const MAX_CONFLICT_FILES = 512;
const MAX_WORKER_DESCRIPTION_BYTES = 4 * KiB;
const MAX_WORKER_OUTPUT_BYTES = 64 * KiB;
const MAX_WORKER_ERROR_BYTES = 16 * KiB;
const MAX_WORKTREE_DIFFSTAT_BYTES = 16 * KiB;
const MAX_CARD_TITLE_BYTES = 1_024;
const MAX_CARD_NOTE_BYTES = 8 * KiB;
const MAX_HERDER_DOC_BYTES = 16 * KiB;
const MAX_STEP_SUMMARY_BYTES = 8 * KiB;
const MAX_ADVISOR_SUMMARY_BYTES = 8 * KiB;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function clampUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (text.length <= maxBytes / 3 || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let i = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		let charBytes: number;
		let step = 1;
		if (code < 0x80) {
			charBytes = 1;
		} else if (code < 0x800) {
			charBytes = 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			charBytes = 4;
			step = 2;
		} else {
			charBytes = 3;
		}
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		i += step;
	}
	return text.slice(0, i);
}

function clampOptUtf8(text: string | undefined, maxBytes: number): string | undefined {
	if (typeof text !== "string") return undefined;
	return clampUtf8(text, maxBytes);
}

/** Sanitizes text into a nonblank single-line `label(maxChars)` without control characters. */
function sanitizeLabel(text: string | undefined, maxChars: number): string | undefined {
	if (typeof text !== "string") return undefined;
	let cleaned = text.replace(CONTROL_CHAR_RE, " ").trim();
	if (!cleaned) return undefined;
	if (cleaned.length > maxChars) {
		let end = maxChars;
		const last = cleaned.charCodeAt(end - 1);
		if (last >= 0xd800 && last <= 0xdbff) end--;
		cleaned = cleaned.slice(0, end).trim();
	}
	return cleaned.length > 0 ? cleaned : undefined;
}

function requireLabel(text: string | undefined, maxChars: number, fallback: string): string {
	return sanitizeLabel(text, maxChars) ?? fallback;
}

function sanitizeNonBlankUtf8(text: string | undefined, maxBytes: number, fallback: string): string {
	if (typeof text !== "string") return fallback;
	const clamped = clampUtf8(text, maxBytes);
	return clamped.trim().length > 0 ? clamped : fallback;
}

function sanitizeSafeId(text: string | undefined): string | undefined {
	if (typeof text !== "string") return undefined;
	if (SAFE_ID_RE.test(text) && !text.includes("..")) return text;
	const cleaned = text
		.replace(/[^A-Za-z0-9._:-]/g, "-")
		.replace(/\.\.+/g, ".")
		.replace(/^[^A-Za-z0-9]+/, "")
		.slice(0, 128);
	return SAFE_ID_RE.test(cleaned) && !cleaned.includes("..") ? cleaned : undefined;
}

function requireSafeId(text: string | undefined, fallback: string): string {
	return sanitizeSafeId(text) ?? fallback;
}

function sanitizeAbsPath(text: string | undefined): string | undefined {
	if (typeof text !== "string" || !text.startsWith("/") || text.includes("\0")) return undefined;
	return Buffer.byteLength(text, "utf8") <= MAX_PATH_BYTES ? text : undefined;
}

function sanitizeNonNegInt(value: number | undefined): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	const floored = Math.floor(value);
	if (floored < 0 || !Number.isSafeInteger(floored)) return undefined;
	return floored;
}

function sanitizeBoardCard(card: OrchestrationBoardCard): OrchestrationBoardCard {
	const workerId = sanitizeLabel(card.workerId, 160);
	const agent = sanitizeLabel(card.agent, 256);
	const note = clampOptUtf8(card.note, MAX_CARD_NOTE_BYTES);
	const createdBy = sanitizeLabel(card.createdBy, 256);
	const updatedBy = sanitizeLabel(card.updatedBy, 256);
	const createdAt = sanitizeNonNegInt(card.createdAt);
	const updatedAt = sanitizeNonNegInt(card.updatedAt);
	return {
		id: requireLabel(card.id, 128, "card"),
		title: sanitizeNonBlankUtf8(card.title, MAX_CARD_TITLE_BYTES, "(untitled)"),
		status: card.status,
		...(workerId !== undefined ? { workerId } : {}),
		...(agent !== undefined ? { agent } : {}),
		...(note !== undefined ? { note } : {}),
		...(createdBy !== undefined ? { createdBy } : {}),
		...(updatedBy !== undefined ? { updatedBy } : {}),
		...(createdAt !== undefined ? { createdAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
	};
}

function sanitizeBoard(board: OrchestrationBoard): OrchestrationBoard {
	let cards = board.cards;
	if (cards.length > MAX_BOARD_CARDS) {
		const active = cards.filter((c) => c.status === "todo" || c.status === "doing" || c.status === "blocked");
		const settled = cards
			.filter((c) => c.status === "done" || c.status === "failed" || c.status === "dropped")
			.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
		cards = [...active, ...settled].slice(0, MAX_BOARD_CARDS);
	}
	const sessionId = sanitizeSafeId(board.sessionId);
	const updatedAt = sanitizeNonNegInt(board.updatedAt);
	return {
		version: 1,
		...(sessionId !== undefined ? { sessionId } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		cards: cards.map(sanitizeBoardCard),
	};
}

function sanitizeWorktree(worktree: OrchestrationWorkerWorktree | undefined): OrchestrationWorkerWorktree | undefined {
	if (!worktree) return undefined;
	const path = sanitizeAbsPath(worktree.path);
	if (!path) return undefined;
	const baseHead = sanitizeLabel(worktree.baseHead, 128);
	const conflictFiles = worktree.conflictFiles
		?.slice(0, MAX_CONFLICT_FILES)
		.map((f) => clampUtf8(f, MAX_PATH_BYTES))
		.filter((f) => f.length > 0);
	const diffStat = clampOptUtf8(worktree.diffStat, MAX_WORKTREE_DIFFSTAT_BYTES);
	return {
		path,
		branch: requireLabel(worktree.branch, 255, "HEAD"),
		...(baseHead !== undefined ? { baseHead } : {}),
		status: worktree.status,
		...(conflictFiles !== undefined ? { conflictFiles } : {}),
		...(diffStat !== undefined ? { diffStat } : {}),
	};
}

function sanitizeWorker(worker: OrchestrationWorker): OrchestrationWorker {
	const parentId = sanitizeLabel(worker.parentId, 160);
	const description = clampOptUtf8(worker.description, MAX_WORKER_DESCRIPTION_BYTES);
	const model = sanitizeLabel(worker.model, 256);
	const sessionId = sanitizeSafeId(worker.sessionId);
	const sessionFile = sanitizeAbsPath(worker.sessionFile);
	const activeTool = sanitizeLabel(worker.activeTool, 128);
	const output = clampOptUtf8(worker.output, MAX_WORKER_OUTPUT_BYTES);
	const error = clampOptUtf8(worker.error, MAX_WORKER_ERROR_BYTES);
	const cardId = sanitizeLabel(worker.cardId, 128);
	const runId = sanitizeSafeId(worker.runId);
	const stepId = sanitizeLabel(worker.stepId, 160);
	const councilId = sanitizeSafeId(worker.councilId);
	const worktree = sanitizeWorktree(worker.worktree);
	const startedAt = sanitizeNonNegInt(worker.startedAt);
	const updatedAt = sanitizeNonNegInt(worker.updatedAt);
	const finishedAt = sanitizeNonNegInt(worker.finishedAt);
	return {
		id: requireLabel(worker.id, 160, "worker"),
		...(parentId !== undefined ? { parentId } : {}),
		kind: worker.kind,
		role: requireLabel(worker.role, 128, "worker"),
		...(description !== undefined ? { description } : {}),
		status: worker.status,
		...(model !== undefined ? { model } : {}),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(sessionFile !== undefined ? { sessionFile } : {}),
		...(activeTool !== undefined ? { activeTool } : {}),
		...(output !== undefined ? { output } : {}),
		...(error !== undefined ? { error } : {}),
		...(cardId !== undefined ? { cardId } : {}),
		...(runId !== undefined ? { runId } : {}),
		...(stepId !== undefined ? { stepId } : {}),
		...(councilId !== undefined ? { councilId } : {}),
		...(worktree !== undefined ? { worktree } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
		...(updatedAt !== undefined ? { updatedAt } : {}),
		...(finishedAt !== undefined ? { finishedAt } : {}),
	};
}

function sanitizeWorkers(workers: OrchestrationWorker[]): OrchestrationWorker[] {
	let selected = workers;
	if (selected.length > MAX_WORKERS) {
		const active = selected
			.filter((w) => isOrchestrationWorkerActive(w.status))
			.sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
		const settled = selected
			.filter((w) => !isOrchestrationWorkerActive(w.status))
			.sort((a, b) => (b.updatedAt ?? b.finishedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.finishedAt ?? a.startedAt ?? 0));
		selected = [...active, ...settled].slice(0, MAX_WORKERS);
	}
	return selected.map(sanitizeWorker);
}

function sanitizeHerderStep(step: OrchestrationHerderStep): OrchestrationHerderStep {
	const role = sanitizeLabel(step.role, 128);
	const attempt = sanitizeNonNegInt(step.attempt);
	const workerId = sanitizeLabel(step.workerId, 160);
	const sessionId = sanitizeSafeId(step.sessionId);
	const summary = clampOptUtf8(step.summary, MAX_STEP_SUMMARY_BYTES);
	const worktreeBranch = sanitizeLabel(step.worktreeBranch, 255);
	return {
		stepId: requireLabel(step.stepId, 160, "step"),
		label: requireLabel(step.label, 256, "step"),
		...(role !== undefined ? { role } : {}),
		status: requireLabel(step.status, 64, "pending"),
		running: Boolean(step.running),
		...(attempt !== undefined ? { attempt } : {}),
		...(workerId !== undefined ? { workerId } : {}),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(summary !== undefined ? { summary } : {}),
		...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
	};
}

function sanitizeHerderRun(run: OrchestrationHerderRun): OrchestrationHerderRun {
	const goal = clampOptUtf8(run.goal, MAX_HERDER_DOC_BYTES);
	const planSummary = clampOptUtf8(run.planSummary, MAX_HERDER_DOC_BYTES);
	const totalSteps = sanitizeNonNegInt(run.totalSteps);
	let completedSteps = sanitizeNonNegInt(run.completedSteps);
	if (completedSteps !== undefined && totalSteps !== undefined && completedSteps > totalSteps) {
		completedSteps = totalSteps;
	}
	return {
		runId: requireSafeId(run.runId, "herder-run"),
		title: requireLabel(run.title, 256, "Herder run"),
		status: requireLabel(run.status, 64, "running"),
		running: Boolean(run.running),
		launchActive: Boolean(run.launchActive),
		...(goal !== undefined ? { goal } : {}),
		...(planSummary !== undefined ? { planSummary } : {}),
		...(completedSteps !== undefined ? { completedSteps } : {}),
		...(totalSteps !== undefined ? { totalSteps } : {}),
		steps: run.steps.slice(0, MAX_HERDER_STEPS).map(sanitizeHerderStep),
	};
}

function sanitizeHerderRuns(runs: Iterable<OrchestrationHerderRun>): OrchestrationHerderRun[] {
	let list = [...runs];
	if (list.length > MAX_HERDER_RUNS) {
		const active = list.filter((r) => r.running || r.launchActive);
		const inactive = list.filter((r) => !r.running && !r.launchActive).reverse();
		list = [...active, ...inactive].slice(0, MAX_HERDER_RUNS);
	}
	return list.map(sanitizeHerderRun);
}

function sanitizeCouncilAdvisor(advisor: OrchestrationCouncilAdvisor): OrchestrationCouncilAdvisor {
	const role = sanitizeLabel(advisor.role, 128);
	const model = sanitizeLabel(advisor.model, 256);
	const workerId = sanitizeLabel(advisor.workerId, 160);
	const sessionId = sanitizeSafeId(advisor.sessionId);
	const summary = clampOptUtf8(advisor.summary, MAX_ADVISOR_SUMMARY_BYTES);
	return {
		advisorId: requireLabel(advisor.advisorId, 160, "advisor"),
		label: requireLabel(advisor.label, 256, "Advisor"),
		...(role !== undefined ? { role } : {}),
		...(model !== undefined ? { model } : {}),
		status: requireLabel(advisor.status, 64, "running"),
		running: Boolean(advisor.running),
		...(workerId !== undefined ? { workerId } : {}),
		...(sessionId !== undefined ? { sessionId } : {}),
		...(summary !== undefined ? { summary } : {}),
	};
}

function sanitizeCouncil(council: OrchestrationCouncil): OrchestrationCouncil {
	const phase = sanitizeLabel(council.phase, 128);
	return {
		councilId: requireSafeId(council.councilId, "council"),
		title: requireLabel(council.title, 256, "Council"),
		status: requireLabel(council.status, 64, "running"),
		running: Boolean(council.running),
		...(phase !== undefined ? { phase } : {}),
		advisors: council.advisors.slice(0, MAX_COUNCIL_ADVISORS).map(sanitizeCouncilAdvisor),
	};
}

function sanitizeCouncils(councils: Iterable<OrchestrationCouncil>): OrchestrationCouncil[] {
	let list = [...councils];
	if (list.length > MAX_COUNCILS) {
		const active = list.filter((c) => c.running);
		const inactive = list.filter((c) => !c.running).reverse();
		list = [...active, ...inactive].slice(0, MAX_COUNCILS);
	}
	return list.map(sanitizeCouncil);
}

function fitSnapshotBudget(snapshot: OrchestrationStateSnapshot): OrchestrationStateSnapshot {
	if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= MAX_SNAPSHOT_BYTES) return snapshot;

	const budgets = [16 * KiB, 4 * KiB, 1 * KiB, 256, 0];
	for (const cap of budgets) {
		for (const worker of snapshot.workers) {
			if (worker.output !== undefined) {
				if (cap === 0) delete worker.output;
				else worker.output = clampUtf8(worker.output, cap);
			}
			if (worker.error !== undefined) {
				if (cap === 0) worker.error = clampUtf8(worker.error, 256);
				else worker.error = clampUtf8(worker.error, cap);
			}
			if (worker.description !== undefined) {
				if (cap === 0) delete worker.description;
				else worker.description = clampUtf8(worker.description, Math.min(cap, MAX_WORKER_DESCRIPTION_BYTES));
			}
			if (worker.worktree?.diffStat !== undefined) {
				if (cap === 0) delete worker.worktree.diffStat;
				else worker.worktree.diffStat = clampUtf8(worker.worktree.diffStat, cap);
			}
			if (cap === 0 && worker.worktree?.conflictFiles && worker.worktree.conflictFiles.length > 16) {
				worker.worktree.conflictFiles = worker.worktree.conflictFiles.slice(0, 16);
			}
		}
		for (const run of snapshot.herderRuns) {
			if (run.goal !== undefined) {
				if (cap === 0) delete run.goal;
				else run.goal = clampUtf8(run.goal, cap);
			}
			if (run.planSummary !== undefined) {
				if (cap === 0) delete run.planSummary;
				else run.planSummary = clampUtf8(run.planSummary, cap);
			}
			for (const step of run.steps) {
				if (step.summary !== undefined) {
					if (cap === 0) delete step.summary;
					else step.summary = clampUtf8(step.summary, cap);
				}
			}
		}
		for (const council of snapshot.councils) {
			for (const advisor of council.advisors) {
				if (advisor.summary !== undefined) {
					if (cap === 0) delete advisor.summary;
					else advisor.summary = clampUtf8(advisor.summary, cap);
				}
			}
		}
		for (const card of snapshot.board.cards) {
			if (card.note !== undefined) {
				if (cap === 0) delete card.note;
				else card.note = clampUtf8(card.note, cap);
			}
		}
		if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= MAX_SNAPSHOT_BYTES) return snapshot;
	}

	// Final safety valve: drop oldest non-active entries from the tail until within wire limit.
	while (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > MAX_SNAPSHOT_BYTES) {
		if (snapshot.workers.length > 0) {
			snapshot.workers.pop();
		} else if (snapshot.board.cards.length > 0) {
			snapshot.board.cards.pop();
		} else if (snapshot.herderRuns.length > 0) {
			snapshot.herderRuns.pop();
		} else if (snapshot.councils.length > 0) {
			snapshot.councils.pop();
		} else {
			break;
		}
	}
	return snapshot;
}

export interface SessionControlHandlers {
	setSwarm?: (enabled: boolean) => Promise<void> | void;
	clearBoard?: () => void;
	stopHerder?: (runId: string, scope: OrchestrationHerderStopScope) => Promise<boolean> | boolean;
	stopCouncil?: (councilId: string) => Promise<boolean> | boolean;
}

interface SessionState {
	sessionId: string;
	updatedAt: number;
	swarmActive: boolean;
	board: OrchestrationBoard;
	herderRuns: Map<string, OrchestrationHerderRun>;
	councils: Map<string, OrchestrationCouncil>;
	handlers: SessionControlHandlers;
}

function cloneBoard(board: OrchestrationBoard): OrchestrationBoard {
	return {
		version: 1,
		...(board.sessionId !== undefined ? { sessionId: board.sessionId } : {}),
		...(board.updatedAt !== undefined ? { updatedAt: board.updatedAt } : {}),
		cards: board.cards.map((card) => ({ ...card })),
	};
}

function cloneHerderRun(run: OrchestrationHerderRun): OrchestrationHerderRun {
	return {
		...run,
		steps: run.steps.map((step) => ({ ...step })),
	};
}

function cloneCouncil(council: OrchestrationCouncil): OrchestrationCouncil {
	return {
		...council,
		advisors: council.advisors.map((advisor) => ({ ...advisor })),
	};
}

export class OrchestrationKernel {
	readonly host: AgentHostContext;
	readonly runtime: WorkerRuntime;
	readonly bridge: OrchestrationHostBridge;
	private readonly sessions = new Map<string, SessionState>();
	private readonly listeners = new Set<(snapshot: OrchestrationStateSnapshot) => void>();
	private disposeActiveDescendants?: () => void;
	private lastActiveTotal = 0;

	constructor(runtime?: WorkerRuntime, host?: AgentHostContext) {
		this.host = host ?? runtime?.host ?? createAgentHostContext();
		this.runtime = runtime ?? new WorkerRuntime({ host: this.host });
		this.runtime.subscribe((event) => {
			this.touch(event.ownerSessionId);
		});

		this.bridge = {
			getSnapshot: (sessionId) => this.getSnapshot(sessionId),
			subscribe: (listener) => this.subscribe(listener),
			dispatchCommand: (sessionId, command) => this.dispatchCommand(sessionId, command),
			stopTarget: (sessionId, target) => this.stopTarget(sessionId, target),
			countActive: (sessionId) => this.countActive(sessionId),
		};

		this.registerHostIntegrations();
	}

	registerHostIntegrations(): void {
		this.host.orchestrationBridge = this.bridge;
		this.disposeActiveDescendants ??= this.host.activeDescendants.register("orchestration", () => this.countActive());
	}

	/** Resets state (intended for test isolation). */
	reset(): void {
		this.sessions.clear();
		this.listeners.clear();
		this.lastActiveTotal = 0;
		this.registerHostIntegrations();
		this.host.activeDescendants.notify();
	}

	ensureSession(sessionId: string): SessionState {
		let state = this.sessions.get(sessionId);
		if (!state) {
			const now = Date.now();
			const empty = createEmptyOrchestrationSnapshot(sessionId, now);
			state = {
				sessionId,
				updatedAt: now,
				swarmActive: false,
				board: empty.board,
				herderRuns: new Map(),
				councils: new Map(),
				handlers: {},
			};
			this.sessions.set(sessionId, state);
		}
		return state;
	}

	registerSessionHandlers(sessionId: string, handlers: Partial<SessionControlHandlers>): void {
		const state = this.ensureSession(sessionId);
		Object.assign(state.handlers, handlers);
	}

	removeSession(sessionId: string): void {
		this.sessions.delete(sessionId);
		this.syncActiveDescendants();
	}

	setSwarmActive(sessionId: string, active: boolean): void {
		const state = this.ensureSession(sessionId);
		if (state.swarmActive === active) return;
		state.swarmActive = active;
		this.touch(sessionId);
	}

	setBoard(sessionId: string, board: OrchestrationBoard): void {
		const state = this.ensureSession(sessionId);
		state.board = cloneBoard(board);
		this.touch(sessionId);
	}

	upsertHerderRun(sessionId: string, run: OrchestrationHerderRun): void {
		const state = this.ensureSession(sessionId);
		state.herderRuns.set(run.runId, cloneHerderRun(run));
		this.touch(sessionId);
	}

	removeHerderRun(sessionId: string, runId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.herderRuns.delete(runId)) return;
		this.touch(sessionId);
	}

	upsertCouncil(sessionId: string, council: OrchestrationCouncil): void {
		const state = this.ensureSession(sessionId);
		state.councils.set(council.councilId, cloneCouncil(council));
		this.touch(sessionId);
	}

	removeCouncil(sessionId: string, councilId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.councils.delete(councilId)) return;
		this.touch(sessionId);
	}

	getSnapshot(sessionId: string): OrchestrationStateSnapshot | undefined {
		const state = this.sessions.get(sessionId);
		if (!state) return undefined;
		return fitSnapshotBudget({
			version: 1,
			sessionId: requireSafeId(state.sessionId, "session"),
			updatedAt: sanitizeNonNegInt(state.updatedAt) ?? Date.now(),
			swarmActive: Boolean(state.swarmActive),
			board: sanitizeBoard(state.board),
			workers: sanitizeWorkers(this.runtime.listWorkers(sessionId)),
			herderRuns: sanitizeHerderRuns(state.herderRuns.values()),
			councils: sanitizeCouncils(state.councils.values()),
		});
	}

	subscribe(listener: (snapshot: OrchestrationStateSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	countActive(sessionId?: string): number {
		const countSession = (state: SessionState): number =>
			countActiveOrchestrationItems({
				version: 1,
				sessionId: state.sessionId,
				updatedAt: state.updatedAt,
				swarmActive: state.swarmActive,
				board: state.board,
				workers: this.runtime.listWorkers(state.sessionId),
				herderRuns: [...state.herderRuns.values()],
				councils: [...state.councils.values()],
			});
		if (sessionId !== undefined) {
			const state = this.sessions.get(sessionId);
			return state ? countSession(state) : 0;
		}
		let total = 0;
		for (const state of this.sessions.values()) {
			total += countSession(state);
		}
		return total;
	}

	async dispatchCommand(sessionId: string, command: OrchestrationControlCommand): Promise<OrchestrationCommandResult> {
		const state = this.sessions.get(sessionId);
		if (!state) {
			return { ok: false, error: `Unknown orchestration session "${sessionId}".` };
		}
		try {
			switch (command.action) {
				case "set_swarm": {
					if (state.handlers.setSwarm) {
						await state.handlers.setSwarm(command.enabled);
					} else {
						this.setSwarmActive(sessionId, command.enabled);
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "board_clear": {
					if (state.handlers.clearBoard) {
						state.handlers.clearBoard();
					} else {
						state.board = {
							...state.board,
							updatedAt: Date.now(),
							cards: state.board.cards.filter((c) => c.status === "todo" || c.status === "doing" || c.status === "blocked"),
						};
						this.touch(sessionId);
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "worker_steer": {
					const rec = this.runtime.getRecord(command.workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, error: `Worker "${command.workerId}" does not belong to session "${sessionId}".` };
					}
					await this.runtime.steer(command.workerId, command.message);
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "worker_stop": {
					const rec = this.runtime.getRecord(command.workerId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, error: `Worker "${command.workerId}" does not belong to session "${sessionId}".` };
					}
					this.runtime.stop(command.workerId, "Stopped by host");
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "herder_stop": {
					const scope: OrchestrationHerderStopScope = command.scope ?? "launch";
					const stopped = state.handlers.stopHerder ? await state.handlers.stopHerder(command.runId, scope) : false;
					if (!stopped) {
						return { ok: false, error: `No active Herder ${scope} found for run "${command.runId}".` };
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "council_stop": {
					const stopped = state.handlers.stopCouncil ? await state.handlers.stopCouncil(command.councilId) : false;
					if (!stopped) {
						return { ok: false, error: `No active council "${command.councilId}" found.` };
					}
					return { ok: true, snapshot: this.getSnapshot(sessionId) };
				}
				case "stop": {
					const res = await this.stopTarget(sessionId, command.target);
					return {
						ok: res.ok,
						stopped: res.stopped,
						scope: command.target.kind,
						...(res.abortedIds ? { abortedIds: res.abortedIds } : {}),
						...(res.error ? { error: res.error } : {}),
						snapshot: this.getSnapshot(sessionId),
					};
				}
			}
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	async stopTarget(sessionId: string, target: OrchestrationStopTarget): Promise<OrchestrationStopResult> {
		const targetId = resolveOrchestrationStopTargetId(target);
		if (!targetId) {
			return { ok: false, stopped: false, error: `Missing target id for stop kind "${target.kind}".` };
		}
		const state = this.sessions.get(sessionId);
		if (!state) {
			return { ok: false, stopped: false, error: `Unknown orchestration session "${sessionId}".` };
		}

		try {
			switch (target.kind) {
				case "worker": {
					const rec = this.runtime.getRecord(targetId);
					if (!rec || rec.ownerSessionId !== sessionId) {
						return { ok: false, stopped: false, error: `Worker "${targetId}" not found in session "${sessionId}".` };
					}
					if (!isOrchestrationWorkerActive(rec.worker.status)) {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = this.runtime.stop(targetId, "Stopped by host");
					return {
						ok: true,
						stopped: stopped.length > 0,
						...(stopped.length > 0 ? { abortedIds: stopped } : { alreadyStopped: true }),
					};
				}
				case "herder_launch":
				case "herder_run": {
					const scope: OrchestrationHerderStopScope = target.kind === "herder_launch" ? "launch" : "run";
					const run = state.herderRuns.get(targetId);
					if (run && !run.running && !run.launchActive && scope === "launch") {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = state.handlers.stopHerder ? await state.handlers.stopHerder(targetId, scope) : false;
					if (stopped) return { ok: true, stopped: true };
					if (run) return { ok: true, stopped: false, alreadyStopped: true };
					return { ok: false, stopped: false, error: `Herder run "${targetId}" not found.` };
				}
				case "council": {
					const council = state.councils.get(targetId);
					if (council && !council.running) {
						return { ok: true, stopped: false, alreadyStopped: true };
					}
					const stopped = state.handlers.stopCouncil ? await state.handlers.stopCouncil(targetId) : false;
					if (stopped) return { ok: true, stopped: true };
					if (council) return { ok: true, stopped: false, alreadyStopped: true };
					return { ok: false, stopped: false, error: `Council "${targetId}" not found.` };
				}
			}
		} catch (error) {
			return { ok: false, stopped: false, error: errorMessage(error) };
		}
	}

	private touch(sessionId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state) return;
		state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
		this.syncActiveDescendants();
		if (this.listeners.size === 0) return;
		const snapshot = this.getSnapshot(sessionId);
		if (!snapshot) return;
		for (const listener of [...this.listeners]) {
			try {
				listener(snapshot);
			} catch {
				// Listener failures never break orchestration state transitions.
			}
		}
	}

	private syncActiveDescendants(): void {
		const next = this.countActive();
		if (next !== this.lastActiveTotal) {
			this.lastActiveTotal = next;
			this.host.activeDescendants.notify();
		}
	}
}

let defaultKernel: OrchestrationKernel | undefined;

export function getOrchestrationKernel(host?: AgentHostContext): OrchestrationKernel {
	if (host) {
		const kernel = host.getOrCreateState(KERNEL_STATE_KEY, () => new OrchestrationKernel(undefined, host));
		kernel.registerHostIntegrations();
		return kernel;
	}
	defaultKernel ??= new OrchestrationKernel();
	defaultKernel.registerHostIntegrations();
	return defaultKernel;
}
