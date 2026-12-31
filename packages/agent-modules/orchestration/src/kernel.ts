/**
 * kernel.ts — Host-scoped OrchestrationKernel & unified OrchestrationHostBridge.
 *
 * Single source of truth connecting WorkerRuntime, Swarm, and the Pika Host Bridge.
 * Herder, Foreman Arena, and Council are opt-in facades layered on top of this kernel.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AgentHostContext, createAgentHostContext, type ForemanPool, getHostForemanPools } from "../../host-context.ts";
import {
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
import { clampUtf8, errorMessage } from "./types.ts";

const KERNEL_STATE_KEY = "orchestration.kernel";
const EXTENSIONS_STATE_KEY = "orchestration.extensions";

export type OrchestrationExtensionName = "herder" | "arena" | "council";

/** Per-load registry of opt-in facades installed into one extension registry (`pi`).
 *  Keyed by the `pi` object identity (one per `session.reload()` load), NOT by host:
 *  Pi rebuilds the registry on reload with the same host and shared event bus, so a
 *  host-lifetime marker would skip re-registration and the tools would vanish. */
const loadInstalledExtensions = new WeakMap<object, Set<OrchestrationExtensionName>>();

function loadExtensionsFor(pi: object): Set<OrchestrationExtensionName> {
	let installed = loadInstalledExtensions.get(pi);
	if (!installed) {
		installed = new Set<OrchestrationExtensionName>();
		loadInstalledExtensions.set(pi, installed);
	}
	return installed;
}

/** Names of opt-in facades present in this load's registry — used only to keep the
 *  always-on Foreman prompt/status flags honest on the current load. */
function currentLoadExtensions(host: AgentHostContext): Set<OrchestrationExtensionName> {
	return host.getOrCreateState(EXTENSIONS_STATE_KEY, () => new Set<OrchestrationExtensionName>());
}
const DEFAULT_SNAPSHOT_THROTTLE_MS = 150;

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

function sanitizeBoardCard(card: OrchestrationBoardCard, textCap?: number): OrchestrationBoardCard {
	const workerId = sanitizeLabel(card.workerId, 160);
	const agent = sanitizeLabel(card.agent, 256);
	const noteCap = textCap === undefined ? MAX_CARD_NOTE_BYTES : Math.min(textCap, MAX_CARD_NOTE_BYTES);
	const note = noteCap > 0 ? clampOptUtf8(card.note, noteCap) : undefined;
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

function selectBoardCards(board: OrchestrationBoard): OrchestrationBoardCard[] {
	const cards = board.cards;
	if (cards.length <= MAX_BOARD_CARDS) return cards;
	const active = cards.filter((c) => c.status === "todo" || c.status === "doing" || c.status === "blocked");
	const settled = cards
		.filter((c) => c.status === "done" || c.status === "failed" || c.status === "dropped")
		.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
	return [...active, ...settled].slice(0, MAX_BOARD_CARDS);
}

function sanitizeWorktree(
	worktree: OrchestrationWorkerWorktree | undefined,
	textCap?: number,
): OrchestrationWorkerWorktree | undefined {
	if (!worktree) return undefined;
	const path = sanitizeAbsPath(worktree.path);
	if (!path) return undefined;
	const baseHead = sanitizeLabel(worktree.baseHead, 128);
	const maxConflicts = textCap === 0 ? 16 : MAX_CONFLICT_FILES;
	const conflictFiles = worktree.conflictFiles
		?.slice(0, maxConflicts)
		.map((f) => clampUtf8(f, MAX_PATH_BYTES))
		.filter((f) => f.length > 0);
	const diffCap = textCap === undefined ? MAX_WORKTREE_DIFFSTAT_BYTES : Math.min(textCap, MAX_WORKTREE_DIFFSTAT_BYTES);
	const diffStat = diffCap > 0 ? clampOptUtf8(worktree.diffStat, diffCap) : undefined;
	return {
		path,
		branch: requireLabel(worktree.branch, 255, "HEAD"),
		...(baseHead !== undefined ? { baseHead } : {}),
		status: worktree.status,
		...(conflictFiles !== undefined ? { conflictFiles } : {}),
		...(diffStat !== undefined ? { diffStat } : {}),
	};
}

function sanitizeWorker(worker: Readonly<OrchestrationWorker>, textCap?: number): OrchestrationWorker {
	const parentId = sanitizeLabel(worker.parentId, 160);
	const descCap = textCap === undefined ? MAX_WORKER_DESCRIPTION_BYTES : Math.min(textCap, MAX_WORKER_DESCRIPTION_BYTES);
	const description = descCap > 0 ? clampOptUtf8(worker.description, descCap) : undefined;
	const model = sanitizeLabel(worker.model, 256);
	const sessionId = sanitizeSafeId(worker.sessionId);
	const sessionFile = sanitizeAbsPath(worker.sessionFile);
	const activeTool = sanitizeLabel(worker.activeTool, 128);
	const outputCap = textCap === undefined ? MAX_WORKER_OUTPUT_BYTES : Math.min(textCap, MAX_WORKER_OUTPUT_BYTES);
	const output = outputCap > 0 ? clampOptUtf8(worker.output, outputCap) : undefined;
	const errorCap = textCap === undefined ? MAX_WORKER_ERROR_BYTES : Math.max(256, Math.min(textCap, MAX_WORKER_ERROR_BYTES));
	const error = clampOptUtf8(worker.error, errorCap);
	const cardId = sanitizeLabel(worker.cardId, 128);
	const runId = sanitizeSafeId(worker.runId);
	const stepId = sanitizeLabel(worker.stepId, 160);
	const councilId = sanitizeSafeId(worker.councilId);
	const worktree = sanitizeWorktree(worker.worktree, textCap);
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

function selectWorkers(workers: ReadonlyArray<Readonly<OrchestrationWorker>>): ReadonlyArray<Readonly<OrchestrationWorker>> {
	if (workers.length <= MAX_WORKERS) return workers;
	const active = workers
		.filter((w) => isOrchestrationWorkerActive(w.status))
		.sort((a, b) => (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0));
	const settled = workers
		.filter((w) => !isOrchestrationWorkerActive(w.status))
		.sort((a, b) => (b.updatedAt ?? b.finishedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.finishedAt ?? a.startedAt ?? 0));
	return [...active, ...settled].slice(0, MAX_WORKERS);
}

function sanitizeHerderStep(step: OrchestrationHerderStep, textCap?: number): OrchestrationHerderStep {
	const role = sanitizeLabel(step.role, 128);
	const attempt = sanitizeNonNegInt(step.attempt);
	const workerId = sanitizeLabel(step.workerId, 160);
	const sessionId = sanitizeSafeId(step.sessionId);
	const summaryCap = textCap === undefined ? MAX_STEP_SUMMARY_BYTES : Math.min(textCap, MAX_STEP_SUMMARY_BYTES);
	const summary = summaryCap > 0 ? clampOptUtf8(step.summary, summaryCap) : undefined;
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

function sanitizeHerderRun(run: OrchestrationHerderRun, textCap?: number): OrchestrationHerderRun {
	const docCap = textCap === undefined ? MAX_HERDER_DOC_BYTES : Math.min(textCap, MAX_HERDER_DOC_BYTES);
	const goal = docCap > 0 ? clampOptUtf8(run.goal, docCap) : undefined;
	const planSummary = docCap > 0 ? clampOptUtf8(run.planSummary, docCap) : undefined;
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
		steps: run.steps.slice(0, MAX_HERDER_STEPS).map((step) => sanitizeHerderStep(step, textCap)),
	};
}

function selectHerderRuns(runs: Iterable<OrchestrationHerderRun>): OrchestrationHerderRun[] {
	const list = [...runs];
	if (list.length <= MAX_HERDER_RUNS) return list;
	const active = list.filter((r) => r.running || r.launchActive);
	const inactive = list.filter((r) => !r.running && !r.launchActive).reverse();
	return [...active, ...inactive].slice(0, MAX_HERDER_RUNS);
}

function sanitizeCouncilAdvisor(advisor: OrchestrationCouncilAdvisor, textCap?: number): OrchestrationCouncilAdvisor {
	const role = sanitizeLabel(advisor.role, 128);
	const model = sanitizeLabel(advisor.model, 256);
	const workerId = sanitizeLabel(advisor.workerId, 160);
	const sessionId = sanitizeSafeId(advisor.sessionId);
	const summaryCap = textCap === undefined ? MAX_ADVISOR_SUMMARY_BYTES : Math.min(textCap, MAX_ADVISOR_SUMMARY_BYTES);
	const summary = summaryCap > 0 ? clampOptUtf8(advisor.summary, summaryCap) : undefined;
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

function sanitizeCouncil(council: OrchestrationCouncil, textCap?: number): OrchestrationCouncil {
	const phase = sanitizeLabel(council.phase, 128);
	return {
		councilId: requireSafeId(council.councilId, "council"),
		title: requireLabel(council.title, 256, "Council"),
		status: requireLabel(council.status, 64, "running"),
		running: Boolean(council.running),
		...(phase !== undefined ? { phase } : {}),
		advisors: council.advisors.slice(0, MAX_COUNCIL_ADVISORS).map((adv) => sanitizeCouncilAdvisor(adv, textCap)),
	};
}

function selectCouncils(councils: Iterable<OrchestrationCouncil>): OrchestrationCouncil[] {
	const list = [...councils];
	if (list.length <= MAX_COUNCILS) return list;
	const active = list.filter((c) => c.running);
	const inactive = list.filter((c) => !c.running).reverse();
	return [...active, ...inactive].slice(0, MAX_COUNCILS);
}

function estimateRawTextBytes(
	cards: readonly OrchestrationBoardCard[],
	workers: ReadonlyArray<Readonly<OrchestrationWorker>>,
	herderRuns: readonly OrchestrationHerderRun[],
	councils: readonly OrchestrationCouncil[],
): { textBytes: number; variableFields: number } {
	let textBytes = 0;
	let variableFields = 0;
	const add = (value: string | undefined, fieldCap: number) => {
		if (!value) return;
		textBytes += Math.min(value.length * 2, fieldCap);
		variableFields++;
	};
	for (const card of cards) add(card.note, MAX_CARD_NOTE_BYTES);
	for (const worker of workers) {
		add(worker.output, MAX_WORKER_OUTPUT_BYTES);
		add(worker.error, MAX_WORKER_ERROR_BYTES);
		add(worker.description, MAX_WORKER_DESCRIPTION_BYTES);
		add(worker.worktree?.diffStat, MAX_WORKTREE_DIFFSTAT_BYTES);
	}
	for (const run of herderRuns) {
		add(run.goal, MAX_HERDER_DOC_BYTES);
		add(run.planSummary, MAX_HERDER_DOC_BYTES);
		for (const step of run.steps.slice(0, MAX_HERDER_STEPS)) {
			add(step.summary, MAX_STEP_SUMMARY_BYTES);
		}
	}
	for (const council of councils) {
		for (const advisor of council.advisors.slice(0, MAX_COUNCIL_ADVISORS)) {
			add(advisor.summary, MAX_ADVISOR_SUMMARY_BYTES);
		}
	}
	return { textBytes, variableFields };
}

function chooseUpfrontTextCap(
	availableBytes: number,
	totalItems: number,
	estimate: { textBytes: number; variableFields: number },
): number | undefined {
	const estimatedBase = totalItems * 320;
	if (estimate.textBytes + estimatedBase <= availableBytes * 0.85) return undefined;
	const textBudget = Math.max(0, availableBytes - estimatedBase);
	if (estimate.variableFields === 0 || textBudget === 0) return 0;
	const perField = Math.floor(textBudget / estimate.variableFields);
	if (perField >= 16 * KiB) return 16 * KiB;
	if (perField >= 4 * KiB) return 4 * KiB;
	if (perField >= 1 * KiB) return 1 * KiB;
	if (perField >= 256) return 256;
	return 0;
}

function appendWithinBudget<T, R>(
	items: readonly T[],
	target: R[],
	remainingRef: { remaining: number },
	sanitizeItem: (item: T, cap?: number) => R,
	initialCap: number | undefined,
): void {
	for (const item of items) {
		const sepBytes = target.length > 0 ? 1 : 0;
		const sanitized = sanitizeItem(item, initialCap);
		const needed = Buffer.byteLength(JSON.stringify(sanitized), "utf8") + sepBytes;
		if (needed <= remainingRef.remaining) {
			target.push(sanitized);
			remainingRef.remaining -= needed;
			continue;
		}
		if (initialCap !== 0) {
			const compact = sanitizeItem(item, 0);
			const compactNeeded = Buffer.byteLength(JSON.stringify(compact), "utf8") + sepBytes;
			if (compactNeeded <= remainingRef.remaining) {
				target.push(compact);
				remainingRef.remaining -= compactNeeded;
				continue;
			}
		}
		break;
	}
}

export interface SessionControlHandlers {
	setSwarm?: (enabled: boolean) => Promise<void> | void;
	clearBoard?: () => void;
	stopHerder?: (runId: string, scope: OrchestrationHerderStopScope) => Promise<boolean> | boolean;
	stopCouncil?: (councilId: string) => Promise<boolean> | boolean;
}

export interface OrchestrationKernelOptions {
	snapshotThrottleMs?: number;
}

interface ActiveWorkerRef {
	runId?: string;
	councilId?: string;
}

interface SessionState {
	sessionId: string;
	updatedAt: number;
	swarmActive: boolean;
	board: OrchestrationBoard;
	herderRuns: Map<string, OrchestrationHerderRun>;
	councils: Map<string, OrchestrationCouncil>;
	handlers: SessionControlHandlers;
	activeWorkers: Map<string, ActiveWorkerRef>;
	activeWorkersByRun: Map<string, number>;
	activeWorkersByCouncil: Map<string, number>;
	activeRunIds: Set<string>;
	activeCouncilIds: Set<string>;
	activeCount: number;
	flushTimer?: ReturnType<typeof setTimeout>;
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
	/** Live Arena activity callback installed by the opt-in arena facade; empty when Arena is not loaded. */
	arenaActivity?: (ctx: ExtensionContext) => string;
	private readonly snapshotThrottleMs: number;
	private readonly sessions = new Map<string, SessionState>();
	private readonly listeners = new Set<(snapshot: OrchestrationStateSnapshot) => void>();
	private readonly foremanListeners = new Set<(sessionId: string, pool: ForemanPool | undefined) => void>();
	private disposeActiveDescendants?: () => void;
	private totalActiveCount = 0;
	private lastActiveTotal = 0;

	constructor(runtime?: WorkerRuntime, host?: AgentHostContext, options?: OrchestrationKernelOptions) {
		this.host = host ?? runtime?.host ?? createAgentHostContext();
		this.runtime = runtime ?? new WorkerRuntime({ host: this.host });
		this.snapshotThrottleMs = Math.max(0, Math.floor(options?.snapshotThrottleMs ?? DEFAULT_SNAPSHOT_THROTTLE_MS));
		this.runtime.subscribe((event) => {
			const state = this.sessions.get(event.ownerSessionId);
			if (!state) return;
			const wasActive = state.activeWorkers.has(event.worker.id);
			this.syncWorkerActiveState(state, event.worker);
			const nowActive = state.activeWorkers.has(event.worker.id);
			const immediate =
				event.type === "started" ||
				event.type === "settled" ||
				wasActive !== nowActive ||
				event.worker.status === "blocked";
			this.touch(event.ownerSessionId, { immediate });
		});

		this.bridge = {
			getSnapshot: (sessionId) => this.getSnapshot(sessionId),
			subscribe: (listener) => this.subscribe(listener),
			dispatchCommand: (sessionId, command) => this.dispatchCommand(sessionId, command),
			stopTarget: (sessionId, target) => this.stopTarget(sessionId, target),
			countActive: (sessionId) => this.countActive(sessionId),
			liveChildSessionIds: (sessionId) => this.runtime.liveChildSessionIds(sessionId),
			subscribeLiveChildSessionIds: (listener) => this.runtime.subscribeLiveSessions(listener),
		};

		this.registerHostIntegrations();
	}

	registerHostIntegrations(): void {
		this.host.orchestrationBridge = this.bridge;
		this.disposeActiveDescendants ??= this.host.activeDescendants.register("orchestration", () => this.countActive());
	}

	/** Resets state (intended for test isolation). */
	reset(): void {
		for (const state of this.sessions.values()) {
			if (state.flushTimer !== undefined) clearTimeout(state.flushTimer);
		}
		this.sessions.clear();
		this.listeners.clear();
		this.foremanListeners.clear();
		getHostForemanPools(this.host).clear();
		this.totalActiveCount = 0;
		this.lastActiveTotal = 0;
		this.registerHostIntegrations();
		this.host.activeDescendants.notify();
	}

	getForemanPool(sessionId: string): ForemanPool | undefined {
		return getHostForemanPools(this.host).get(sessionId);
	}

	setForemanPool(sessionId: string, pool: ForemanPool | undefined): void {
		const pools = getHostForemanPools(this.host);
		const prev = pools.get(sessionId);
		if (pool) {
			pools.set(sessionId, pool);
		} else {
			pools.delete(sessionId);
		}
		this.host.sessionModes.set(sessionId, "foreman", Boolean(pool));
		if (prev !== pool) {
			for (const listener of [...this.foremanListeners]) {
				try {
					listener(sessionId, pool);
				} catch {
					// Listener failures never break Foreman mode updates.
				}
			}
		}
	}

	subscribeForeman(listener: (sessionId: string, pool: ForemanPool | undefined) => void): () => void {
		this.foremanListeners.add(listener);
		return () => {
			this.foremanListeners.delete(listener);
		};
	}

	/** Claims an opt-in facade for one registry load (`pi`). Returns false if this load
	 *  already registered it. A reload builds a fresh `pi`, so the claim succeeds again
	 *  and the facade re-registers cleanly. */
	claimExtensionLoad(pi: ExtensionAPI, name: OrchestrationExtensionName): boolean {
		const installed = loadExtensionsFor(pi);
		if (installed.has(name)) return false;
		installed.add(name);
		currentLoadExtensions(this.host).add(name);
		return true;
	}

	/** Whether this load's registry already carries the facade (facade entry dedupe only). */
	isExtensionLoaded(pi: ExtensionAPI, name: OrchestrationExtensionName): boolean {
		return loadExtensionsFor(pi).has(name);
	}

	/** Whether the facade is present in the current load — drives Foreman prompt/status honesty. */
	isExtensionInstalled(name: OrchestrationExtensionName): boolean {
		return currentLoadExtensions(this.host).has(name);
	}

	private adjustRefCount(map: Map<string, number>, key: string | undefined, delta: number): void {
		if (!key) return;
		const next = (map.get(key) ?? 0) + delta;
		if (next <= 0) map.delete(key);
		else map.set(key, next);
	}

	private recomputeSessionActiveCount(state: SessionState): void {
		let next = state.activeWorkers.size;
		for (const runId of state.activeRunIds) {
			if ((state.activeWorkersByRun.get(runId) ?? 0) === 0) next++;
		}
		for (const councilId of state.activeCouncilIds) {
			if ((state.activeWorkersByCouncil.get(councilId) ?? 0) === 0) next++;
		}
		const delta = next - state.activeCount;
		if (delta !== 0) {
			state.activeCount = next;
			this.totalActiveCount += delta;
		}
	}

	private syncWorkerActiveState(state: SessionState, worker: Readonly<OrchestrationWorker>): void {
		const prev = state.activeWorkers.get(worker.id);
		const isActive = isOrchestrationWorkerActive(worker.status);
		if (isActive) {
			if (prev) {
				if (prev.runId === worker.runId && prev.councilId === worker.councilId) return;
				this.adjustRefCount(state.activeWorkersByRun, prev.runId, -1);
				this.adjustRefCount(state.activeWorkersByCouncil, prev.councilId, -1);
			}
			state.activeWorkers.set(worker.id, { runId: worker.runId, councilId: worker.councilId });
			this.adjustRefCount(state.activeWorkersByRun, worker.runId, 1);
			this.adjustRefCount(state.activeWorkersByCouncil, worker.councilId, 1);
			this.recomputeSessionActiveCount(state);
		} else if (prev) {
			state.activeWorkers.delete(worker.id);
			this.adjustRefCount(state.activeWorkersByRun, prev.runId, -1);
			this.adjustRefCount(state.activeWorkersByCouncil, prev.councilId, -1);
			this.recomputeSessionActiveCount(state);
		}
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
				activeWorkers: new Map(),
				activeWorkersByRun: new Map(),
				activeWorkersByCouncil: new Map(),
				activeRunIds: new Set(),
				activeCouncilIds: new Set(),
				activeCount: 0,
			};
			this.sessions.set(sessionId, state);
			this.runtime.forEachWorker(sessionId, (worker) => {
				if (isOrchestrationWorkerActive(worker.status)) {
					this.syncWorkerActiveState(state!, worker);
				}
			});
			this.syncActiveDescendants();
		}
		return state;
	}

	registerSessionHandlers(sessionId: string, handlers: Partial<SessionControlHandlers>): void {
		const state = this.ensureSession(sessionId);
		Object.assign(state.handlers, handlers);
	}

	removeSession(sessionId: string): void {
		const state = this.sessions.get(sessionId);
		if (state) {
			if (state.flushTimer !== undefined) clearTimeout(state.flushTimer);
			this.totalActiveCount = Math.max(0, this.totalActiveCount - state.activeCount);
			this.sessions.delete(sessionId);
		}
		this.setForemanPool(sessionId, undefined);
		this.syncActiveDescendants();
	}

	setSwarmActive(sessionId: string, active: boolean): void {
		const state = this.ensureSession(sessionId);
		if (state.swarmActive === active) return;
		state.swarmActive = active;
		this.touch(sessionId, { immediate: true });
	}

	setBoard(sessionId: string, board: OrchestrationBoard): void {
		const state = this.ensureSession(sessionId);
		state.board = cloneBoard(board);
		this.touch(sessionId, { immediate: true });
	}

	upsertHerderRun(sessionId: string, run: OrchestrationHerderRun): void {
		const state = this.ensureSession(sessionId);
		const wasActive = state.activeRunIds.has(run.runId);
		const isActive = Boolean(run.running || run.launchActive);
		state.herderRuns.set(run.runId, cloneHerderRun(run));
		if (isActive) state.activeRunIds.add(run.runId);
		else state.activeRunIds.delete(run.runId);
		this.recomputeSessionActiveCount(state);
		this.touch(sessionId, { immediate: !isActive || wasActive !== isActive });
	}

	removeHerderRun(sessionId: string, runId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.herderRuns.delete(runId)) return;
		state.activeRunIds.delete(runId);
		this.recomputeSessionActiveCount(state);
		this.touch(sessionId, { immediate: true });
	}

	upsertCouncil(sessionId: string, council: OrchestrationCouncil): void {
		const state = this.ensureSession(sessionId);
		const wasActive = state.activeCouncilIds.has(council.councilId);
		const isActive = Boolean(council.running);
		state.councils.set(council.councilId, cloneCouncil(council));
		if (isActive) state.activeCouncilIds.add(council.councilId);
		else state.activeCouncilIds.delete(council.councilId);
		this.recomputeSessionActiveCount(state);
		this.touch(sessionId, { immediate: !isActive || wasActive !== isActive });
	}

	removeCouncil(sessionId: string, councilId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state?.councils.delete(councilId)) return;
		state.activeCouncilIds.delete(councilId);
		this.recomputeSessionActiveCount(state);
		this.touch(sessionId, { immediate: true });
	}

	getSnapshot(sessionId: string): OrchestrationStateSnapshot | undefined {
		const state = this.sessions.get(sessionId);
		if (!state) return undefined;

		const rawWorkers: Readonly<OrchestrationWorker>[] = [];
		this.runtime.forEachWorker(sessionId, (worker) => rawWorkers.push(worker));
		const selectedWorkers = selectWorkers(rawWorkers);
		const selectedCards = selectBoardCards(state.board);
		const selectedRuns = selectHerderRuns(state.herderRuns.values());
		const selectedCouncils = selectCouncils(state.councils.values());

		const boardSessionId = sanitizeSafeId(state.board.sessionId);
		const boardUpdatedAt = sanitizeNonNegInt(state.board.updatedAt);
		const snapshot: OrchestrationStateSnapshot = {
			version: 1,
			sessionId: requireSafeId(state.sessionId, "session"),
			updatedAt: sanitizeNonNegInt(state.updatedAt) ?? Date.now(),
			swarmActive: Boolean(state.swarmActive),
			board: {
				version: 1,
				...(boardSessionId !== undefined ? { sessionId: boardSessionId } : {}),
				...(boardUpdatedAt !== undefined ? { updatedAt: boardUpdatedAt } : {}),
				cards: [],
			},
			workers: [],
			herderRuns: [],
			councils: [],
		};

		const shellBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
		const remainingRef = { remaining: Math.max(0, MAX_SNAPSHOT_BYTES - shellBytes) };
		const totalItems = selectedWorkers.length + selectedCards.length + selectedRuns.length + selectedCouncils.length;
		const estimate = estimateRawTextBytes(selectedCards, selectedWorkers, selectedRuns, selectedCouncils);
		const initialCap = chooseUpfrontTextCap(remainingRef.remaining, totalItems, estimate);

		appendWithinBudget(selectedWorkers, snapshot.workers, remainingRef, sanitizeWorker, initialCap);
		appendWithinBudget(selectedCards, snapshot.board.cards, remainingRef, sanitizeBoardCard, initialCap);
		appendWithinBudget(selectedRuns, snapshot.herderRuns, remainingRef, sanitizeHerderRun, initialCap);
		appendWithinBudget(selectedCouncils, snapshot.councils, remainingRef, sanitizeCouncil, initialCap);
		return snapshot;
	}

	subscribe(listener: (snapshot: OrchestrationStateSnapshot) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	countActive(sessionId?: string): number {
		if (sessionId !== undefined) {
			return this.sessions.get(sessionId)?.activeCount ?? 0;
		}
		return this.totalActiveCount;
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

	private broadcastSnapshot(sessionId: string): void {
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

	private touch(sessionId: string, options?: { immediate?: boolean }): void {
		const state = this.sessions.get(sessionId);
		if (!state) return;
		state.updatedAt = Math.max(Date.now(), state.updatedAt + 1);
		this.syncActiveDescendants();
		if (this.listeners.size === 0) return;
		if (options?.immediate !== false || this.snapshotThrottleMs <= 0) {
			if (state.flushTimer !== undefined) {
				clearTimeout(state.flushTimer);
				state.flushTimer = undefined;
			}
			this.broadcastSnapshot(sessionId);
			return;
		}
		if (state.flushTimer === undefined) {
			state.flushTimer = setTimeout(() => {
				state.flushTimer = undefined;
				if (this.sessions.has(sessionId) && this.listeners.size > 0) {
					this.broadcastSnapshot(sessionId);
				}
			}, this.snapshotThrottleMs);
			state.flushTimer.unref?.();
		}
	}

	private syncActiveDescendants(): void {
		const next = this.totalActiveCount;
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
