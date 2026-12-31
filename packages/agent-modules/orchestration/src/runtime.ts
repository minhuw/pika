/**
 * runtime.ts — Unified native WorkerRuntime for Agent, Swarm, Herder, and Council workers.
 *
 * Replaces vendored `pi-subagents` AND Herder's duplicate runner with ONE clean engine:
 * - Foreground & background execution
 * - Nested workers with configurable depth guard
 * - Per-role model & thinking overrides
 * - Live steering (`steer()`), session resume (`resume()` with fresh executionId), cascading `stop()`
 * - `pi-extensions.session-link` JSONL entries (`kind: "subagent" | "herder-step"`)
 * - Child session hook propagation (`host.childSessionHooks.list()`)
 * - Built-in `isolation: "worktree"` via `WorktreePool` with conflict-free auto-land
 * - Turn-boundary / idle completion notifications via `CompletionOutbox`
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	type AgentSession,
	type CreateAgentSessionOptions,
	createAgentSession,
	DefaultResourceLoader,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentHostContext, resolveHostAgentDir } from "../../host-context.ts";
import { isOrchestrationWorkerActive } from "../../orchestration-contract.ts";
import { SANDBOX_BASH_MARKER, SANDBOX_PARENT_REFRESH_EVENT } from "../../sandbox-contract.ts";
import { omitBlankOptionals } from "./optional-args.ts";
import { CompletionOutbox, type OutboxMessage } from "./outbox.ts";
import { allowedToolsForRole, isCouncilRoleName, loadRoles, readModelOverrides, resolveRole } from "./roles.ts";
import {
	checkSchema,
	createStructuredOutputTool,
	STRUCTURED_OUTPUT_MAX_REJECTIONS,
	STRUCTURED_OUTPUT_TOOL,
	type StructuredCapture,
	structuredReminder,
} from "./structured.ts";
import {
	type ArenaWorktreeResult,
	clampUtf8,
	classifyProviderError,
	clip,
	type ExecuteSessionContext,
	type ExecuteSessionResult,
	errorMessage,
	NOTIFICATION_MESSAGE_TYPE,
	type OrchestrationWorker,
	type OrchestrationWorkerStatus,
	type OrchestrationWorkerWorktree,
	SESSION_LINK_TYPE,
	THINKING_LEVELS,
	type ThinkingLevel,
	WorkerExecutionError,
	type WorkerExecutionResult,
	type WorkerHandle,
	type WorkerNotificationDetails,
	type WorkerRecord,
	type WorkerSessionExecutor,
	type WorkerSessionLinkData,
	type WorkerSpawnRequest,
	type WorkerUsage,
} from "./types.ts";
import {
	acquireArenaWorktree,
	acquireWorkerWorktree,
	type ArenaWorktreeLease,
	type FinalizeWorkerWorktreeOptions,
	finalizeArenaWorktree,
	finalizeWorkerWorktree,
	type WorkerWorktreeLease,
} from "./worktree.ts";

type Model = NonNullable<CreateAgentSessionOptions["model"]>;
type Settings = ReturnType<SettingsManager["getGlobalSettings"]>;

const SHUTDOWN_TIMEOUT_MS = 5_500;
const ABORT_GRACE_MS = 5_000;
const DEFAULT_MAX_DEPTH = 2;
const DEFAULT_MAX_CONCURRENT_WORKERS = 8;
const DEFAULT_MAX_SETTLED_RECORDS = 200;
const DEFAULT_MAX_RETAINED_SESSIONS = 4;
const DEFAULT_RETAINED_SESSION_TTL_MS = 90_000;
const MAX_STORED_WORKER_OUTPUT_BYTES = 64 * 1024;
const MAX_STORED_WORKER_ERROR_BYTES = 16 * 1024;
const CHILD_SETTINGS_KEYS: (keyof Settings)[] = [
	"defaultProvider",
	"defaultModel",
	"defaultThinkingLevel",
	"modelThinkingLevels",
	"thinkingBudgets",
	"transport",
	"retry",
	"compaction",
	"shellPath",
	"shellCommandPrefix",
	"images",
];

export type WorkerLifecycleEvent =
	| { type: "started"; ownerSessionId: string; worker: OrchestrationWorker; executionId: string }
	| { type: "updated"; ownerSessionId: string; worker: OrchestrationWorker; executionId: string }
	| { type: "steered"; ownerSessionId: string; worker: OrchestrationWorker; message: string }
	| { type: "settled"; ownerSessionId: string; worker: OrchestrationWorker; result: WorkerExecutionResult };

export interface WorkerRuntimeOptions {
	maxDepth?: number;
	/** Max concurrently executing workers per nesting depth (prevents OOM bursts without deadlocking nested workers). */
	maxConcurrentWorkers?: number;
	/** Max settled worker records retained in memory (ring/FIFO eviction). */
	maxSettledRecords?: number;
	/** Max live in-memory child sessions retained when no disk sessionFile exists (LRU eviction). */
	maxRetainedSessions?: number;
	/** Idle TTL (ms) before a retained in-memory child session is evicted and shut down. */
	retainedSessionTtlMs?: number;
	host?: AgentHostContext;
	executor?: WorkerSessionExecutor;
	/** Optional custom worktree handlers for deterministic unit testing. */
	acquireWorktree?: (repoCwd: string, workerId: string) => WorkerWorktreeLease | Promise<WorkerWorktreeLease>;
	finalizeWorktree?: (
		lease: WorkerWorktreeLease,
		options: FinalizeWorkerWorktreeOptions,
	) => OrchestrationWorkerWorktree | Promise<OrchestrationWorkerWorktree>;
	/** Optional custom Arena worktree handlers for deterministic unit testing. */
	acquireArenaWorktree?: (repoCwd: string, workerId: string, baseSha: string) => ArenaWorktreeLease | Promise<ArenaWorktreeLease>;
	finalizeArenaWorktree?: (lease: ArenaWorktreeLease) => ArenaWorktreeResult | Promise<ArenaWorktreeResult>;
}

interface SemaphoreWaiter {
	resolve: () => void;
	reject: (error: Error) => void;
	signal: AbortSignal;
	onAbort: () => void;
}

interface DepthSemaphoreSlot {
	active: number;
	waiters: SemaphoreWaiter[];
}

interface RetainedSessionEntry {
	session: AgentSession;
	timer: ReturnType<typeof setTimeout>;
}

export interface ResumeWorkerOptions {
	background?: boolean;
	model?: string;
	thinking?: ThinkingLevel;
	notifyParent?: boolean;
	retainSession?: boolean;
	signal?: AbortSignal;
	parentCtx?: ExtensionContext;
}

interface SessionNotificationChannel {
	outbox: CompletionOutbox<WorkerNotificationDetails>;
	running: boolean;
}

function modelRuntimeOf(registry: unknown): ModelRuntime | undefined {
	const runtime = (registry as { runtime?: { getModel?: unknown } } | undefined)?.runtime;
	return typeof runtime?.getModel === "function" ? (runtime as ModelRuntime) : undefined;
}

function defaultChildSettings(cwd: string, agentDir: string): SettingsManager {
	const global = SettingsManager.create(cwd, agentDir, { projectTrusted: false }).getGlobalSettings();
	const picked = Object.fromEntries(CHILD_SETTINGS_KEYS.filter((k) => global[k] !== undefined).map((k) => [k, global[k]]));
	return SettingsManager.inMemory(picked, { projectTrusted: false });
}

function withinAnyRoot(filePath: string, roots: string[]): boolean {
	const real = (v: string) => {
		try {
			return realpathSync(v);
		} catch {
			return resolve(v);
		}
	};
	return roots.some((root) =>
		[resolve(root), real(root)].some((base) =>
			[resolve(filePath), real(filePath)].some((cand) => {
				const rel = relative(base, cand);
				return !rel.startsWith("..") && !isAbsolute(rel);
			}),
		),
	);
}

function raceTimeout<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		work,
		new Promise<T>((resolvePromise) => {
			timer = setTimeout(() => resolvePromise(fallback), Math.min(Math.max(ms, 0), 2 ** 31 - 1));
			timer.unref?.();
		}),
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

async function shutdownSession(session: AgentSession): Promise<void> {
	try {
		if (session.extensionRunner.hasHandlers("session_shutdown")) {
			await raceTimeout(
				session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => {}),
				SHUTDOWN_TIMEOUT_MS,
				undefined,
			);
		}
	} catch {
		// Ignore shutdown listener failures.
	}
	try {
		session.dispose();
	} catch {
		// Ignore already-disposed sessions.
	}
}

function extractResultText(res: unknown): string {
	const content = (res as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n")
		.trim();
}

function collectUsage(session: AgentSession): WorkerUsage {
	const usage: WorkerUsage = { input: 0, output: 0 };
	let cost: number | undefined;
	for (const m of session.messages) {
		if (m.role !== "assistant" || !m.usage) continue;
		usage.input += (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0);
		usage.output += m.usage.output ?? 0;
		if (m.usage.cost && typeof m.usage.cost.total === "number") {
			cost = (cost ?? 0) + m.usage.cost.total;
		}
	}
	if (cost !== undefined) usage.cost = cost;
	return usage;
}

function assertSessionCompleted(session: AgentSession): void {
	const last = session.messages.findLast((m) => m.role === "assistant");
	if (last?.role !== "assistant") return;
	if (last.stopReason === "error") {
		const message = last.errorMessage ?? "provider error";
		throw new WorkerExecutionError(classifyProviderError(message), message);
	}
	if (last.stopReason === "aborted") {
		throw new WorkerExecutionError("fatal", last.errorMessage ?? "aborted");
	}
}

function resolveModelForWorker(
	spec: string | undefined,
	runtime: ModelRuntime,
	parentCtx?: ExtensionContext,
): Model | undefined {
	if (!spec || spec === "inherit") {
		const inherited = parentCtx?.model;
		if (inherited) return inherited;
		return undefined;
	}
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash >= spec.length - 1) {
		throw new WorkerExecutionError("fatal", `Invalid model specification ${JSON.stringify(spec)}; expected "provider/modelId" or "inherit".`);
	}
	const provider = spec.slice(0, slash);
	const modelId = spec.slice(slash + 1);
	const found = runtime.getModel(provider, modelId);
	if (!found) {
		throw new WorkerExecutionError("fatal", `Unknown model ${JSON.stringify(spec)}`);
	}
	return found;
}

function resolveThinkingForWorker(
	requested: ThinkingLevel | undefined,
	roleThinking: string,
	parentCtx?: ExtensionContext,
): ThinkingLevel | undefined {
	const raw = requested ?? roleThinking;
	if (!raw || raw === "inherit") {
		const parentLevel = (parentCtx as { thinkingLevel?: ThinkingLevel } | undefined)?.thinkingLevel;
		return parentLevel;
	}
	if (!(THINKING_LEVELS as readonly string[]).includes(raw)) {
		throw new WorkerExecutionError("fatal", `Unknown thinking level ${JSON.stringify(raw)}`);
	}
	return raw as ThinkingLevel;
}

function createWatchdog(signal: AbortSignal, timeoutMs?: number, stallMs?: number) {
	let rejectFailure!: (err: WorkerExecutionError) => void;
	let failed: WorkerExecutionError | undefined;
	const failure = new Promise<never>((_, reject) => {
		rejectFailure = reject;
	});
	failure.catch(() => {});

	const fail = (error: WorkerExecutionError) => {
		if (failed) return;
		failed = error;
		rejectFailure(error);
	};

	const clamp = (ms: number) => Math.min(Math.max(ms, 1), 2 ** 31 - 1);
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	const armStall = () => {
		if (stallTimer !== undefined) clearTimeout(stallTimer);
		if (stallMs === undefined) return;
		stallTimer = setTimeout(() => fail(new WorkerExecutionError("stall", `no worker events for ${stallMs} ms`)), clamp(stallMs));
		stallTimer.unref?.();
	};
	armStall();

	const timeoutTimer =
		timeoutMs !== undefined
			? (() => {
					const t = setTimeout(() => fail(new WorkerExecutionError("timeout", `worker exceeded ${timeoutMs} ms`)), clamp(timeoutMs));
					t.unref?.();
					return t;
				})()
			: undefined;

	const onAbort = () => fail(new WorkerExecutionError("fatal", "aborted"));
	if (signal.aborted) onAbort();
	else signal.addEventListener("abort", onAbort, { once: true });

	return {
		get failed() {
			return failed;
		},
		fail,
		touch() {
			if (!failed) armStall();
		},
		race<T>(work: Promise<T>, onOrphan?: (value: T) => void): Promise<T> {
			work.then(
				(value) => {
					if (failed) onOrphan?.(value);
				},
				() => {},
			);
			return Promise.race([work, failure]);
		},
		clear() {
			if (stallTimer !== undefined) clearTimeout(stallTimer);
			if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
			signal.removeEventListener("abort", onAbort);
		},
	};
}

function buildNotificationMessage(record: WorkerRecord, result: WorkerExecutionResult): OutboxMessage<WorkerNotificationDetails> {
	const w = record.worker;
	const preview = clip(result.output || result.error || "(no output)", 500);
	const lines = [
		`Background worker ${w.id} (${w.role}${w.description ? `: ${w.description}` : ""}) ${result.status}.`,
		...(result.error ? [`Error: ${result.error}`] : []),
		...(result.worktree
			? [
					result.worktree.status === "merged"
						? `Worktree auto-landed cleanly into main checkout.${result.worktree.diffStat ? `\n${result.worktree.diffStat}` : ""}`
						: result.worktree.status === "conflict"
							? `Worktree preserved due to conflict (${result.worktree.conflictFiles?.join(", ") ?? "unknown"}): path=${result.worktree.path} branch=${result.worktree.branch}`
							: result.worktree.status === "kept"
								? `Worktree kept for inspection: path=${result.worktree.path} branch=${result.worktree.branch}`
								: "Worktree cleaned (no changes).",
				]
			: []),
		...(result.output ? ["", preview] : []),
	];
	return {
		content: lines.join("\n"),
		details: {
			id: w.id,
			executionId: result.executionId,
			role: w.role,
			status: result.status,
			...(w.description ? { description: w.description } : {}),
			resultPreview: preview,
			...(result.usage.cost !== undefined ? { totalCost: result.usage.cost } : {}),
			durationMs: result.durationMs,
			...(result.worktree ? { worktree: { ...result.worktree } } : {}),
		},
	};
}

function cloneWorker(w: OrchestrationWorker): OrchestrationWorker {
	return {
		...w,
		...(w.worktree
			? {
					worktree: {
						...w.worktree,
						...(w.worktree.conflictFiles ? { conflictFiles: [...w.worktree.conflictFiles] } : {}),
					},
				}
			: {}),
	};
}

export class WorkerRuntime {
	readonly maxDepth: number;
	readonly maxConcurrentWorkers: number;
	readonly maxSettledRecords: number;
	readonly maxRetainedSessions: number;
	readonly retainedSessionTtlMs: number;
	readonly host?: AgentHostContext;
	private readonly records = new Map<string, WorkerRecord>();
	private readonly recordsBySession = new Map<string, Set<string>>();
	private readonly hiddenArenaRecords = new Map<string, WorkerRecord>();
	private readonly liveSessionListeners = new Set<(ownerSessionId: string) => void>();
	private readonly settledOrder = new Set<string>();
	private readonly retainedSessions = new Map<string, RetainedSessionEntry>();
	private readonly depthSemaphores = new Map<number, DepthSemaphoreSlot>();
	private readonly listeners = new Set<(event: WorkerLifecycleEvent) => void>();
	private readonly channels = new Map<string, SessionNotificationChannel>();
	private executor: WorkerSessionExecutor;
	private readonly acquireWorktreeFn: (repoCwd: string, workerId: string) => WorkerWorktreeLease | Promise<WorkerWorktreeLease>;
	private readonly finalizeWorktreeFn: (
		lease: WorkerWorktreeLease,
		options: FinalizeWorkerWorktreeOptions,
	) => OrchestrationWorkerWorktree | Promise<OrchestrationWorkerWorktree>;
	private readonly acquireArenaWorktreeFn: (repoCwd: string, workerId: string, baseSha: string) => ArenaWorktreeLease | Promise<ArenaWorktreeLease>;
	private readonly finalizeArenaWorktreeFn: (lease: ArenaWorktreeLease) => ArenaWorktreeResult | Promise<ArenaWorktreeResult>;
	private blockedChecker?: (workerId: string) => boolean;
	private seq = 0;

	constructor(options: WorkerRuntimeOptions = {}) {
		this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
		this.maxConcurrentWorkers = Math.max(1, Math.floor(options.maxConcurrentWorkers ?? DEFAULT_MAX_CONCURRENT_WORKERS));
		this.maxSettledRecords = Math.max(1, Math.floor(options.maxSettledRecords ?? DEFAULT_MAX_SETTLED_RECORDS));
		this.maxRetainedSessions = Math.max(0, Math.floor(options.maxRetainedSessions ?? DEFAULT_MAX_RETAINED_SESSIONS));
		this.retainedSessionTtlMs = Math.max(0, Math.floor(options.retainedSessionTtlMs ?? DEFAULT_RETAINED_SESSION_TTL_MS));
		this.host = options.host;
		this.executor = options.executor ?? ((ctx) => this.executePiSession(ctx));
		this.acquireWorktreeFn = options.acquireWorktree ?? acquireWorkerWorktree;
		this.finalizeWorktreeFn = options.finalizeWorktree ?? finalizeWorkerWorktree;
		this.acquireArenaWorktreeFn = options.acquireArenaWorktree ?? acquireArenaWorktree;
		this.finalizeArenaWorktreeFn = options.finalizeArenaWorktree ?? finalizeArenaWorktree;
	}

	private tryAcquireSlot(depth: number): boolean {
		let slot = this.depthSemaphores.get(depth);
		if (!slot) {
			slot = { active: 0, waiters: [] };
			this.depthSemaphores.set(depth, slot);
		}
		if (slot.active < this.maxConcurrentWorkers) {
			slot.active++;
			return true;
		}
		return false;
	}

	private acquireSlot(depth: number, signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.reject(new WorkerExecutionError("fatal", "aborted"));
		if (this.tryAcquireSlot(depth)) return Promise.resolve();
		let slot = this.depthSemaphores.get(depth);
		if (!slot) {
			slot = { active: 0, waiters: [] };
			this.depthSemaphores.set(depth, slot);
		}
		const targetSlot = slot;
		return new Promise<void>((resolvePromise, rejectPromise) => {
			const waiter: SemaphoreWaiter = {
				resolve: resolvePromise,
				reject: rejectPromise,
				signal,
				onAbort: () => {
					const idx = targetSlot.waiters.indexOf(waiter);
					if (idx >= 0) targetSlot.waiters.splice(idx, 1);
					if (targetSlot.active === 0 && targetSlot.waiters.length === 0) {
						this.depthSemaphores.delete(depth);
					}
					rejectPromise(new WorkerExecutionError("fatal", "aborted"));
				},
			};
			signal.addEventListener("abort", waiter.onAbort, { once: true });
			targetSlot.waiters.push(waiter);
		});
	}

	private releaseSlot(depth: number): void {
		const slot = this.depthSemaphores.get(depth);
		if (!slot) return;
		while (slot.waiters.length > 0) {
			const next = slot.waiters.shift()!;
			next.signal.removeEventListener("abort", next.onAbort);
			if (next.signal.aborted) continue;
			next.resolve();
			return;
		}
		slot.active = Math.max(0, slot.active - 1);
		if (slot.active === 0 && slot.waiters.length === 0) {
			this.depthSemaphores.delete(depth);
		}
	}

	private indexRecord(record: WorkerRecord): void {
		this.records.set(record.worker.id, record);
		let set = this.recordsBySession.get(record.ownerSessionId);
		if (!set) {
			set = new Set();
			this.recordsBySession.set(record.ownerSessionId, set);
		}
		set.add(record.worker.id);
	}

	private unindexRecord(workerId: string): WorkerRecord | undefined {
		const rec = this.records.get(workerId);
		if (!rec) return undefined;
		this.records.delete(workerId);
		this.settledOrder.delete(workerId);
		const set = this.recordsBySession.get(rec.ownerSessionId);
		if (set) {
			set.delete(workerId);
			if (set.size === 0) this.recordsBySession.delete(rec.ownerSessionId);
		}
		return rec;
	}

	private takeRetainedSession(workerId: string): AgentSession | undefined {
		const entry = this.retainedSessions.get(workerId);
		if (!entry) return undefined;
		clearTimeout(entry.timer);
		this.retainedSessions.delete(workerId);
		return entry.session;
	}

	private async retainIdleSession(record: WorkerRecord, session: AgentSession): Promise<void> {
		const workerId = record.worker.id;
		this.takeRetainedSession(workerId);
		if (this.maxRetainedSessions <= 0 || this.retainedSessionTtlMs <= 0) {
			record.liveSession = undefined;
			await shutdownSession(session);
			return;
		}
		record.liveSession = session;
		const timer = setTimeout(() => {
			const entry = this.retainedSessions.get(workerId);
			if (!entry || entry.session !== session) return;
			this.retainedSessions.delete(workerId);
			if (record.liveSession === session && !isOrchestrationWorkerActive(record.worker.status)) {
				record.liveSession = undefined;
				void shutdownSession(session);
			}
		}, this.retainedSessionTtlMs);
		timer.unref?.();
		this.retainedSessions.set(workerId, { session, timer });

		const evictions: Promise<void>[] = [];
		while (this.retainedSessions.size > this.maxRetainedSessions) {
			let oldestId: string | undefined;
			for (const candidateId of this.retainedSessions.keys()) {
				if (candidateId !== workerId) {
					oldestId = candidateId;
					break;
				}
			}
			if (oldestId === undefined) break;
			const evictedSession = this.takeRetainedSession(oldestId);
			const evictedRec = this.records.get(oldestId);
			if (evictedRec && evictedRec.liveSession === evictedSession) {
				evictedRec.liveSession = undefined;
			}
			if (evictedSession) evictions.push(shutdownSession(evictedSession));
		}
		if (evictions.length > 0) await Promise.allSettled(evictions);
	}

	private evictSettledRecordsIfNeeded(): void {
		while (this.settledOrder.size > this.maxSettledRecords) {
			const oldestId = this.settledOrder.values().next().value;
			if (oldestId === undefined) break;
			this.settledOrder.delete(oldestId);
			const rec = this.records.get(oldestId);
			if (!rec || isOrchestrationWorkerActive(rec.worker.status)) continue;
			const retained = this.takeRetainedSession(oldestId) ?? rec.liveSession;
			rec.liveSession = undefined;
			this.unindexRecord(oldestId);
			if (retained) void shutdownSession(retained);
		}
	}

	/** Registers a predicate that reports whether `workerId` marked itself blocked (e.g. via Swarm board). */
	setBlockedChecker(checker: ((workerId: string) => boolean) | undefined): void {
		this.blockedChecker = checker;
	}

	/** Updates a running worker's status to `"blocked"` (or back to `"running"` when unblocked). */
	setWorkerBlocked(workerId: string, blocked: boolean): void {
		const record = this.records.get(workerId);
		if (!record || !isOrchestrationWorkerActive(record.worker.status)) return;
		const next: OrchestrationWorkerStatus = blocked ? "blocked" : "running";
		if (record.worker.status === next) return;
		record.worker.status = next;
		record.worker.updatedAt = Date.now();
		this.emit({
			type: "updated",
			ownerSessionId: record.ownerSessionId,
			worker: cloneWorker(record.worker),
			executionId: record.executionId,
		});
	}

	/** Replaces the session executor (intended for unit/boundary tests). */
	setExecutor(executor?: WorkerSessionExecutor): void {
		this.executor = executor ?? ((ctx) => this.executePiSession(ctx));
	}

	subscribe(listener: (event: WorkerLifecycleEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: WorkerLifecycleEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// Listener failures never break worker lifecycle.
			}
		}
	}

	/** Connects a parent Pi session's turn/idle lifecycle to background completion delivery. */
	attachSessionChannel(sessionId: string, pi: ExtensionAPI): () => void {
		const existing = this.channels.get(sessionId);
		if (existing) existing.outbox.dispose();
		const channel: SessionNotificationChannel = {
			running: false,
			outbox: new CompletionOutbox<WorkerNotificationDetails>(
				(message) => {
					pi.sendMessage(
						{
							customType: NOTIFICATION_MESSAGE_TYPE,
							content: message.content,
							display: true,
							details: message.details,
						},
						channel.running ? { deliverAs: "steer", triggerTurn: true } : { deliverAs: "followUp", triggerTurn: true },
					);
				},
				() => channel.running,
			),
		};
		this.channels.set(sessionId, channel);
		return () => {
			if (this.channels.get(sessionId) === channel) {
				channel.outbox.dispose();
				this.channels.delete(sessionId);
			}
		};
	}

	onParentAgentStart(sessionId: string): void {
		const channel = this.channels.get(sessionId);
		if (channel) channel.running = true;
	}

	onParentTurnEnd(sessionId: string, stopReason: string | undefined): void {
		const channel = this.channels.get(sessionId);
		if (channel) channel.outbox.onTurnEnd(stopReason);
	}

	onParentAgentEnd(sessionId: string): void {
		const channel = this.channels.get(sessionId);
		if (channel) {
			channel.running = false;
			channel.outbox.onAgentEnd();
		}
	}

	subscribeLiveSessions(listener: (ownerSessionId: string) => void): () => void {
		this.liveSessionListeners.add(listener);
		return () => {
			this.liveSessionListeners.delete(listener);
		};
	}

	private notifyLiveSessions(ownerSessionId: string): void {
		for (const listener of [...this.liveSessionListeners]) {
			try {
				listener(ownerSessionId);
			} catch {
				// Live-session listeners must never break worker lifecycle transitions.
			}
		}
	}

	/** Live child session ids (visible workers + hidden Arena candidates) for `ownerSessionId`. */
	liveChildSessionIds(ownerSessionId: string): string[] {
		const ids = new Set<string>();
		const add = (rec: WorkerRecord | undefined) => {
			if (!rec || !isOrchestrationWorkerActive(rec.worker.status) || rec.worker.finishedAt !== undefined) return;
			const sid = rec.worker.sessionId;
			if (typeof sid === "string" && sid.length > 0) ids.add(sid);
		};
		const workerIds = this.recordsBySession.get(ownerSessionId);
		if (workerIds) {
			for (const id of workerIds) add(this.records.get(id));
		}
		for (const rec of this.hiddenArenaRecords.values()) {
			if (rec.ownerSessionId === ownerSessionId) add(rec);
		}
		return [...ids];
	}

	getWorker(workerId: string): OrchestrationWorker | undefined {
		const rec = this.records.get(workerId);
		return rec ? cloneWorker(rec.worker) : undefined;
	}

	getRecord(workerId: string): WorkerRecord | undefined {
		return this.records.get(workerId);
	}

	/** Iterates live worker views for `ownerSessionId` without intermediate cloning. */
	forEachWorker(ownerSessionId: string, fn: (worker: Readonly<OrchestrationWorker>) => void): void {
		const ids = this.recordsBySession.get(ownerSessionId);
		if (!ids) return;
		for (const id of ids) {
			const rec = this.records.get(id);
			if (rec) fn(rec.worker);
		}
	}

	listWorkers(ownerSessionId?: string): OrchestrationWorker[] {
		const out: OrchestrationWorker[] = [];
		if (ownerSessionId !== undefined) {
			const ids = this.recordsBySession.get(ownerSessionId);
			if (!ids) return out;
			for (const id of ids) {
				const rec = this.records.get(id);
				if (rec) out.push(cloneWorker(rec.worker));
			}
			return out;
		}
		for (const rec of this.records.values()) {
			out.push(cloneWorker(rec.worker));
		}
		return out;
	}

	countActive(ownerSessionId?: string): number {
		let count = 0;
		if (ownerSessionId !== undefined) {
			const ids = this.recordsBySession.get(ownerSessionId);
			if (!ids) return 0;
			for (const id of ids) {
				const rec = this.records.get(id);
				if (rec && isOrchestrationWorkerActive(rec.worker.status)) count++;
			}
			return count;
		}
		for (const rec of this.records.values()) {
			if (isOrchestrationWorkerActive(rec.worker.status)) count++;
		}
		return count;
	}

	/** Spawns a new worker (foreground or background) and returns its handle. */
	spawn(request: WorkerSpawnRequest): WorkerHandle {
		const depth = request.depth ?? (request.parentWorkerId ? (this.records.get(request.parentWorkerId)?.depth ?? 0) + 1 : 0);
		if (depth > this.maxDepth) {
			throw new Error(`Nested worker depth limit exceeded (max depth ${this.maxDepth}).`);
		}

		const agentDir = request.agentDir ?? resolveHostAgentDir(this.host) ?? getAgentDir();
		const roles = loadRoles({ cwd: request.cwd, agentDir });
		const roleDef = resolveRole(roles, request.role);
		if (!roleDef) {
			throw new Error(`Unknown worker role "${request.role}". Available roles: ${[...roles.keys()].sort().join(", ")}.`);
		}

		if (isCouncilRoleName(roleDef.name) && request.model !== undefined && request.model !== roleDef.model) {
			throw new Error(`Model overrides are not permitted on pinned council role "${roleDef.name}".`);
		}

		const overrides = readModelOverrides(agentDir);
		const effectiveModel =
			request.model ??
			(!isCouncilRoleName(roleDef.name) ? overrides[roleDef.name] : undefined) ??
			(roleDef.model !== "inherit" ? roleDef.model : undefined);

		const isArena = request.foremanArena !== undefined;
		const workerId = isArena ? `arena-${++this.seq}-${randomUUID().slice(0, 6)}` : `w-${++this.seq}-${randomUUID().slice(0, 6)}`;
		const executionId = `exec-${randomUUID().slice(0, 8)}`;
		const now = Date.now();

		const hasSlotNow = this.tryAcquireSlot(depth);
		const worker: OrchestrationWorker = {
			id: workerId,
			...(request.parentWorkerId ? { parentId: request.parentWorkerId } : {}),
			kind: request.kind,
			role: roleDef.name,
			...(request.description ? { description: request.description } : {}),
			status: hasSlotNow ? "running" : "queued",
			...(effectiveModel ? { model: effectiveModel } : {}),
			...(request.cardId ? { cardId: request.cardId } : {}),
			...(request.runId ? { runId: request.runId } : {}),
			...(request.stepId ? { stepId: request.stepId } : {}),
			...(request.councilId ? { councilId: request.councilId } : {}),
			startedAt: now,
			updatedAt: now,
		};

		const record: WorkerRecord = {
			worker,
			ownerSessionId: request.ownerSessionId,
			ownerSessionFile: request.ownerSessionFile,
			executionId,
			depth,
			cwd: request.cwd,
			agentDir,
			sessionDir: request.sessionDir,
			retainSession: isArena
				? false
				: (request.retainSession ??
					(!request.ownerSessionFile && !request.sessionDir && (request.kind === "agent" || request.kind === "swarm"))),
			notifyParent: isArena ? false : (request.notifyParent ?? Boolean(request.background)),
			pendingSteers: [],
			usage: { input: 0, output: 0 },
			toolUses: 0,
			parentCtx: request.parentCtx,
			modelRuntime: request.modelRuntime,
			roleDefinition: roleDef,
		};

		// Keep Foreman Arena candidates unlisted so `worker status`, Swarm board, Coach, and snapshots cannot leak identities.
		if (isArena) {
			this.hiddenArenaRecords.set(workerId, record);
		} else {
			this.indexRecord(record);
		}

		const normalizedRequest: WorkerSpawnRequest = {
			...request,
			role: roleDef.name,
			agentDir,
			depth,
			...(effectiveModel ? { model: effectiveModel } : {}),
		};

		const promise = this.runExecution(record, normalizedRequest, executionId, undefined, hasSlotNow);
		record.activePromise = promise;
		return { workerId, executionId, promise };
	}

	/** Resumes a previously completed/stopped/failed worker with a brand new executionId. */
	resume(workerId: string, prompt: string, options: ResumeWorkerOptions = {}): WorkerHandle {
		const record = this.records.get(workerId);
		if (!record) throw new Error(`Unknown worker "${workerId}".`);
		if (isOrchestrationWorkerActive(record.worker.status) && record.worker.finishedAt === undefined) {
			throw new Error(`Worker "${workerId}" is currently ${record.worker.status}; use steer instead of resume.`);
		}
		if (isCouncilRoleName(record.roleDefinition.name) && options.model !== undefined && options.model !== record.roleDefinition.model) {
			throw new Error(`Model overrides are not permitted on pinned council role "${record.roleDefinition.name}".`);
		}

		const retainedSession = this.takeRetainedSession(workerId) ?? record.liveSession;
		this.settledOrder.delete(workerId);
		const hasSlotNow = this.tryAcquireSlot(record.depth);

		const executionId = `exec-${randomUUID().slice(0, 8)}`;
		const now = Date.now();
		record.executionId = executionId;
		record.retainSession = options.retainSession ?? record.retainSession;
		record.notifyParent = options.notifyParent ?? Boolean(options.background);
		record.pendingSteers = [];
		record.parentCtx = options.parentCtx ?? record.parentCtx;
		record.worker.status = hasSlotNow ? "running" : "queued";
		record.worker.error = undefined;
		record.worker.finishedAt = undefined;
		record.worker.activeTool = undefined;
		record.worker.updatedAt = now;
		if (options.model) record.worker.model = options.model;
		this.notifyLiveSessions(record.ownerSessionId);

		const request: WorkerSpawnRequest = {
			ownerSessionId: record.ownerSessionId,
			ownerSessionFile: record.ownerSessionFile,
			parentWorkerId: record.worker.parentId,
			depth: record.depth,
			kind: record.worker.kind,
			role: record.worker.role,
			prompt,
			description: record.worker.description,
			cwd: record.cwd,
			agentDir: record.agentDir,
			sessionDir: record.sessionDir,
			background: options.background,
			model: options.model ?? record.worker.model,
			thinking: options.thinking,
			cardId: record.worker.cardId,
			runId: record.worker.runId,
			stepId: record.worker.stepId,
			councilId: record.worker.councilId,
			retainSession: record.retainSession,
			notifyParent: record.notifyParent,
			signal: options.signal,
			parentCtx: options.parentCtx ?? record.parentCtx,
			modelRuntime: record.modelRuntime,
		};

		const promise = this.runExecution(
			record,
			request,
			executionId,
			{
				session: retainedSession,
				sessionFile: record.worker.sessionFile,
			},
			hasSlotNow,
		);
		record.activePromise = promise;
		return { workerId, executionId, promise };
	}

	/** Injects a steering message into a running worker. */
	async steer(workerId: string, message: string): Promise<boolean> {
		const record = this.records.get(workerId);
		if (!record) throw new Error(`Unknown worker "${workerId}".`);
		if (!isOrchestrationWorkerActive(record.worker.status)) {
			throw new Error(`Worker "${workerId}" is not running (status: ${record.worker.status}).`);
		}
		const trimmed = message.trim();
		if (!trimmed) throw new Error("Steer message cannot be empty.");

		if (record.liveSession && typeof record.liveSession.steer === "function") {
			await record.liveSession.steer(trimmed);
		} else {
			record.pendingSteers.push(trimmed);
		}
		record.worker.updatedAt = Date.now();
		this.emit({ type: "steered", ownerSessionId: record.ownerSessionId, worker: cloneWorker(record.worker), message: trimmed });
		return true;
	}

	/** Waits for a worker to settle (with optional timeout/abort). */
	async wait(workerId: string, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<WorkerExecutionResult> {
		const record = this.records.get(workerId);
		if (!record) throw new Error(`Unknown worker "${workerId}".`);
		if (!record.activePromise) {
			return {
				workerId,
				executionId: record.executionId,
				status: record.worker.status,
				output: record.worker.output ?? "",
				...(record.data !== undefined ? { data: record.data } : {}),
				...(record.worker.error ? { error: record.worker.error } : {}),
				...(record.errorClass ? { errorClass: record.errorClass } : {}),
				usage: { ...record.usage },
				toolUses: record.toolUses,
				durationMs: (record.worker.finishedAt ?? Date.now()) - (record.worker.startedAt ?? Date.now()),
				sessionId: record.worker.sessionId,
				sessionFile: record.worker.sessionFile,
				...(record.worker.worktree ? { worktree: { ...record.worker.worktree } } : {}),
			};
		}

		const racers: Promise<WorkerExecutionResult>[] = [record.activePromise];
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onAbort: (() => void) | undefined;

		if (options?.timeoutMs !== undefined) {
			racers.push(
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error(`Timed out waiting for worker "${workerId}" after ${options.timeoutMs} ms.`)), options.timeoutMs);
					timer.unref?.();
				}),
			);
		}
		if (options?.signal) {
			const sig = options.signal;
			racers.push(
				new Promise<never>((_, reject) => {
					onAbort = () => reject(new Error(`Wait for worker "${workerId}" aborted.`));
					if (sig.aborted) onAbort();
					else sig.addEventListener("abort", onAbort, { once: true });
				}),
			);
		}

		try {
			return await Promise.race(racers);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			if (onAbort && options?.signal) options.signal.removeEventListener("abort", onAbort);
		}
	}

	/** Stops `workerId` and cascades abort to all its descendants. Returns the list of stopped worker IDs. */
	stop(workerId: string, reason = "Stopped by coordinator"): string[] {
		const root = this.records.get(workerId);
		if (!root) return [];
		const targetIds = this.collectSubtree(workerId);
		const stopped: string[] = [];
		const touchedOwners = new Set<string>();
		for (const id of targetIds) {
			const rec = this.records.get(id);
			if (!rec) continue;
			const channel = this.channels.get(rec.ownerSessionId);
			channel?.outbox.cancel(id, rec.executionId);
			if (isOrchestrationWorkerActive(rec.worker.status)) {
				stopped.push(id);
				rec.worker.status = "stopped";
				rec.worker.error = reason;
				rec.worker.activeTool = undefined;
				rec.worker.updatedAt = Date.now();
				rec.worker.finishedAt = rec.worker.updatedAt;
				rec.abortController?.abort(new Error(reason));
				if (rec.liveSession && typeof rec.liveSession.abort === "function") {
					void Promise.resolve(rec.liveSession.abort()).catch(() => {});
				}
				touchedOwners.add(rec.ownerSessionId);
				this.emit({
					type: "updated",
					ownerSessionId: rec.ownerSessionId,
					worker: cloneWorker(rec.worker),
					executionId: rec.executionId,
				});
			}
		}
		for (const owner of touchedOwners) this.notifyLiveSessions(owner);
		return stopped;
	}

	/** Stops and disposes all workers owned by `ownerSessionId` (called on session shutdown). */
	async disposeSession(ownerSessionId: string): Promise<void> {
		const ids = [...(this.recordsBySession.get(ownerSessionId) ?? [])];
		for (const id of ids) {
			this.stop(id, "Session shutdown");
		}
		for (const [arenaId, arenaRec] of [...this.hiddenArenaRecords.entries()]) {
			if (arenaRec.ownerSessionId !== ownerSessionId) continue;
			arenaRec.worker.status = "stopped";
			arenaRec.abortController?.abort(new Error("Session shutdown"));
			if (arenaRec.liveSession && typeof arenaRec.liveSession.abort === "function") {
				void Promise.resolve(arenaRec.liveSession.abort()).catch(() => {});
			}
			this.hiddenArenaRecords.delete(arenaId);
		}
		const disposals: Promise<void>[] = [];
		for (const id of ids) {
			const rec = this.unindexRecord(id);
			const retained = this.takeRetainedSession(id);
			const sess = retained ?? rec?.liveSession;
			if (rec) {
				rec.liveSession = undefined;
				rec.parentCtx = undefined;
				rec.data = undefined;
			}
			if (sess) disposals.push(shutdownSession(sess));
		}
		const channel = this.channels.get(ownerSessionId);
		if (channel) {
			channel.outbox.dispose();
			this.channels.delete(ownerSessionId);
		}
		this.notifyLiveSessions(ownerSessionId);
		await Promise.allSettled(disposals);
	}

	/** Disposes retained session for a worker once no longer needed (e.g. after Council finishes). */
	async releaseSession(workerId: string): Promise<void> {
		const retained = this.takeRetainedSession(workerId);
		const rec = this.records.get(workerId);
		const sess = retained ?? rec?.liveSession;
		if (rec) rec.liveSession = undefined;
		if (rec) this.notifyLiveSessions(rec.ownerSessionId);
		if (!sess) return;
		await shutdownSession(sess);
	}

	private collectSubtree(rootId: string): string[] {
		const order: string[] = [];
		const visited = new Set<string>();
		const queue = [rootId];
		while (queue.length > 0) {
			const current = queue.shift()!;
			if (visited.has(current)) continue;
			visited.add(current);
			order.push(current);
			for (const rec of this.records.values()) {
				if (rec.worker.parentId === current && !visited.has(rec.worker.id)) {
					queue.push(rec.worker.id);
				}
			}
		}
		return order;
	}

	private async runExecution(
		record: WorkerRecord,
		request: WorkerSpawnRequest,
		executionId: string,
		resumeInfo: { session?: AgentSession; sessionFile?: string } | undefined,
		preAcquiredSlot: boolean,
	): Promise<WorkerExecutionResult> {
		const startedAt = Date.now();
		const abortController = new AbortController();
		record.abortController = abortController;

		const onParentAbort = () => abortController.abort(request.signal?.reason ?? new Error("Aborted"));
		if (request.signal) {
			if (request.signal.aborted) onParentAbort();
			else request.signal.addEventListener("abort", onParentAbort, { once: true });
		}

		let holdsSlot = preAcquiredSlot;
		let worktreeLease: WorkerWorktreeLease | undefined;
		let arenaLease: ArenaWorktreeLease | undefined;
		let effectiveCwd = request.cwd;
		const isArena = request.foremanArena !== undefined;
		const emitVisible = (event: WorkerLifecycleEvent) => {
			if (!isArena) this.emit(event);
		};

		try {
			emitVisible({
				type: "started",
				ownerSessionId: record.ownerSessionId,
				worker: cloneWorker(record.worker),
				executionId,
			});

			if (!holdsSlot) {
				await this.acquireSlot(record.depth, abortController.signal);
				holdsSlot = true;
				if (record.worker.status === "queued") {
					record.worker.status = "running";
					record.worker.updatedAt = Date.now();
					emitVisible({
						type: "updated",
						ownerSessionId: record.ownerSessionId,
						worker: cloneWorker(record.worker),
						executionId,
					});
				}
			}

			if (!resumeInfo && isArena) {
				arenaLease = await this.acquireArenaWorktreeFn(request.cwd, record.worker.id, request.foremanArena!.baseSha);
				effectiveCwd = arenaLease.workPath;
				record.cwd = effectiveCwd;
				record.worktreeRepoCwd = request.cwd;
			} else if (!resumeInfo && request.isolation === "worktree") {
				worktreeLease = await this.acquireWorktreeFn(request.cwd, record.worker.id);
				effectiveCwd = worktreeLease.path;
				record.cwd = effectiveCwd;
				record.worktreeRepoCwd = request.cwd;
				record.worker.worktree = {
					path: worktreeLease.path,
					branch: worktreeLease.branch,
					baseHead: worktreeLease.baseHead,
					status: "active",
				};
				record.worker.updatedAt = Date.now();
				emitVisible({
					type: "updated",
					ownerSessionId: record.ownerSessionId,
					worker: cloneWorker(record.worker),
					executionId,
				});
			}

			const execResult = await this.executor({
				workerId: record.worker.id,
				executionId,
				request,
				role: record.roleDefinition,
				cwd: effectiveCwd,
				signal: abortController.signal,
				resumeSession: resumeInfo?.session,
				resumeSessionFile: resumeInfo?.sessionFile,
				onSession: (info) => {
					record.worker.sessionId = info.id;
					if (info.file !== undefined) record.worker.sessionFile = info.file;
					if (info.session !== undefined) {
						record.liveSession = info.session;
						request.onLiveSession?.(info.session);
						// Flush steers queued while the session was booting.
						if (record.pendingSteers.length > 0 && typeof info.session.steer === "function") {
							const steers = record.pendingSteers.splice(0);
							for (const msg of steers) {
								void Promise.resolve(info.session.steer(msg)).catch(() => {});
							}
						}
					}
					record.worker.updatedAt = Date.now();
					this.notifyLiveSessions(record.ownerSessionId);
					emitVisible({
						type: "updated",
						ownerSessionId: record.ownerSessionId,
						worker: cloneWorker(record.worker),
						executionId,
					});
				},
				onActiveTool: (toolName) => {
					record.worker.activeTool = toolName;
					record.worker.updatedAt = Date.now();
					emitVisible({
						type: "updated",
						ownerSessionId: record.ownerSessionId,
						worker: cloneWorker(record.worker),
						executionId,
					});
				},
				onToolUse: () => {
					record.toolUses++;
				},
				onEvent: (eventType) => {
					request.onEvent?.(eventType);
				},
			});

			const wasAborted = execResult.aborted === true || abortController.signal.aborted || record.worker.status === "stopped";
			const wasBlocked =
				!wasAborted &&
				!isArena &&
				(record.worker.status === "blocked" ||
					this.blockedChecker?.(record.worker.id) === true ||
					/^###\s*Status\s*\r?\n\s*BLOCKED\b/im.test(execResult.text));
			const finalStatus: OrchestrationWorkerStatus = wasAborted ? "stopped" : wasBlocked ? "blocked" : "done";
			record.worker.status = finalStatus;
			record.worker.output = clampUtf8(execResult.text, MAX_STORED_WORKER_OUTPUT_BYTES);
			if (record.worker.error !== undefined) {
				record.worker.error = clampUtf8(record.worker.error, MAX_STORED_WORKER_ERROR_BYTES);
			}
			record.worker.activeTool = undefined;
			record.data = undefined;
			record.parentCtx = undefined;
			record.usage = {
				input: record.usage.input + execResult.usage.input,
				output: record.usage.output + execResult.usage.output,
				...(record.usage.cost !== undefined || execResult.usage.cost !== undefined
					? { cost: (record.usage.cost ?? 0) + (execResult.usage.cost ?? 0) }
					: {}),
			};
			if (execResult.sessionId) record.worker.sessionId = execResult.sessionId;
			if (execResult.sessionFile) record.worker.sessionFile = execResult.sessionFile;

			const liveSession = execResult.session ?? record.liveSession;
			if (liveSession) {
				const canReopenFromDisk = Boolean(record.worker.sessionFile && existsSync(record.worker.sessionFile));
				if (!isArena && record.retainSession && !wasAborted && !canReopenFromDisk) {
					await this.retainIdleSession(record, liveSession);
				} else {
					this.takeRetainedSession(record.worker.id);
					record.liveSession = undefined;
					request.onLiveSession?.(undefined);
					await shutdownSession(liveSession);
				}
			}

			let worktreeResult: OrchestrationWorkerWorktree | undefined;
			let arenaWorktreeResult: ArenaWorktreeResult | undefined;
			if (arenaLease) {
				arenaWorktreeResult = await this.finalizeArenaWorktreeFn(arenaLease);
			} else if (worktreeLease) {
				if (this.host?.sandboxBridge?.hasStuckProcessGroups(worktreeLease.path)) {
					record.worker.worktree = { ...worktreeResult, status: "kept" } as OrchestrationWorkerWorktree;
				} else {
					worktreeResult = await this.finalizeWorktreeFn(worktreeLease, {
						succeeded: finalStatus === "done",
						proposeOnly: this.host?.proposeOnly,
					});
					record.worker.worktree = worktreeResult;
				}
			}

			const finishedAt = Date.now();
			record.worker.updatedAt = finishedAt;
			record.worker.finishedAt = finishedAt;

			const outcome: WorkerExecutionResult = {
				workerId: record.worker.id,
				executionId,
				status: finalStatus,
				output: execResult.text,
				...(execResult.data !== undefined ? { data: execResult.data } : {}),
				...(wasAborted ? { error: record.worker.error ?? "Aborted" } : {}),
				usage: { ...execResult.usage },
				toolUses: record.toolUses,
				durationMs: finishedAt - startedAt,
				sessionId: record.worker.sessionId,
				sessionFile: record.worker.sessionFile,
				...(worktreeResult ? { worktree: worktreeResult } : {}),
				...(arenaWorktreeResult ? { arenaWorktree: arenaWorktreeResult } : {}),
			};

			if (isArena) {
				this.hiddenArenaRecords.delete(record.worker.id);
			} else {
				this.settleWorker(record, outcome);
			}
			return outcome;
		} catch (error) {
			const aborted = abortController.signal.aborted || record.worker.status === "stopped";
			const errMsg = errorMessage(error);
			const errClass = error instanceof WorkerExecutionError ? error.errorClass : classifyProviderError(errMsg);
			const finalStatus: OrchestrationWorkerStatus = aborted ? "stopped" : "failed";

			record.worker.status = finalStatus;
			record.worker.error = clampUtf8(errMsg, MAX_STORED_WORKER_ERROR_BYTES);
			record.worker.activeTool = undefined;
			record.errorClass = errClass;
			record.data = undefined;
			record.parentCtx = undefined;

			const liveSession = this.takeRetainedSession(record.worker.id) ?? record.liveSession;
			if (liveSession) {
				record.liveSession = undefined;
				request.onLiveSession?.(undefined);
				await shutdownSession(liveSession);
			}

			let worktreeResult: OrchestrationWorkerWorktree | undefined;
			let arenaWorktreeResult: ArenaWorktreeResult | undefined;
			if (arenaLease) {
				try {
					arenaWorktreeResult = await this.finalizeArenaWorktreeFn(arenaLease);
				} catch {
					arenaWorktreeResult = { hasChanges: true, recoveryPath: arenaLease.path, error: errMsg };
				}
			} else if (worktreeLease) {
				try {
					worktreeResult = await this.finalizeWorktreeFn(worktreeLease, {
						succeeded: false,
						proposeOnly: this.host?.proposeOnly,
					});
					record.worker.worktree = worktreeResult;
				} catch {
					// Preserve best-effort worktree info.
				}
			}

			const finishedAt = Date.now();
			record.worker.updatedAt = finishedAt;
			record.worker.finishedAt = finishedAt;

			const outcome: WorkerExecutionResult = {
				workerId: record.worker.id,
				executionId,
				status: finalStatus,
				output: record.worker.output ?? "",
				error: errMsg,
				errorClass: errClass,
				usage: { input: 0, output: 0 },
				toolUses: record.toolUses,
				durationMs: finishedAt - startedAt,
				sessionId: record.worker.sessionId,
				sessionFile: record.worker.sessionFile,
				...(worktreeResult ? { worktree: worktreeResult } : {}),
				...(arenaWorktreeResult ? { arenaWorktree: arenaWorktreeResult } : {}),
			};

			if (isArena) {
				this.hiddenArenaRecords.delete(record.worker.id);
			} else {
				this.settleWorker(record, outcome);
			}
			return outcome;
		} finally {
			if (holdsSlot) {
				holdsSlot = false;
				this.releaseSlot(record.depth);
			}
			if (request.signal) request.signal.removeEventListener("abort", onParentAbort);
			if (record.abortController === abortController) record.abortController = undefined;
			if (record.executionId === executionId) record.activePromise = undefined;
			if (isArena) this.hiddenArenaRecords.delete(record.worker.id);
			this.notifyLiveSessions(record.ownerSessionId);
		}
	}

	private settleWorker(record: WorkerRecord, result: WorkerExecutionResult): void {
		this.emit({
			type: "settled",
			ownerSessionId: record.ownerSessionId,
			worker: cloneWorker(record.worker),
			result,
		});

		if (record.notifyParent && result.status !== "stopped") {
			const channel = this.channels.get(record.ownerSessionId);
			if (channel) {
				const message = buildNotificationMessage(record, result);
				channel.outbox.add({
					ids: [record.worker.id],
					executionIds: [result.executionId],
					build: () => message,
				});
			}
		}

		if (this.records.has(record.worker.id) && !isOrchestrationWorkerActive(record.worker.status)) {
			this.settledOrder.delete(record.worker.id);
			this.settledOrder.add(record.worker.id);
			this.evictSettledRecordsIfNeeded();
		}
	}

	/** Default real Pi AgentSession executor (propagates child-session hooks, session-link, structured output, nested worker tool). */
	private async executePiSession(ctx: ExecuteSessionContext): Promise<ExecuteSessionResult> {
		const { request, role, cwd, signal, workerId } = ctx;
		if (signal.aborted) throw new WorkerExecutionError("fatal", "aborted");

		const schema = request.structuredSchema;
		if (schema) {
			const problems = checkSchema(schema);
			if (problems.length) throw new WorkerExecutionError("fatal", `Invalid StructuredOutput schema: ${problems.join("; ")}`);
		}
		const capture: StructuredCapture | undefined = schema ? { accepted: false, rejections: 0 } : undefined;
		const watch = createWatchdog(signal, request.timeoutMs, request.stallMs);

		let session = ctx.resumeSession;
		const childLoaderHolder: { loader?: { getExtensions?: () => { errors?: Array<{ path: string; error: string }> } } } = {};
		let createdFresh = false;
		let unsubscribe: (() => void) | undefined;
		let turnRejected = false;

		try {
			if (!session) {
				createdFresh = true;
				const agentDir = request.agentDir ?? resolveHostAgentDir(this.host) ?? getAgentDir();
				const hooks: InlineExtension[] = (this.host?.childSessionHooks.list() ?? []).map((h) => ({
					name: h.name,
					factory: h.extensionFactory,
				}));
				const baseTools = allowedToolsForRole(role.write, role.tools);
				const canNest =
					(request.depth ?? 0) < this.maxDepth &&
					(role.allowedSubroles?.length ?? 0) > 0 &&
					request.kind !== "herder" &&
					request.kind !== "council";
				const nestedTool = canNest ? this.createNestedWorkerTool(workerId, request, role.allowedSubroles!) : undefined;

				const sessionTools = [
					...baseTools,
					...(baseTools.includes("find") ? ["fffind"] : []),
					...(baseTools.includes("grep") ? ["ffgrep"] : []),
					...(capture ? [STRUCTURED_OUTPUT_TOOL] : []),
					...(nestedTool ? ["worker"] : []),
				];

				const customTools: ToolDefinition[] = [
					...(schema && capture ? [createStructuredOutputTool(schema, capture)] : []),
					...(nestedTool ? [nestedTool] : []),
				];

				session = await watch.race(
					(async () => {
						const runtime =
							request.modelRuntime ??
							modelRuntimeOf(request.parentCtx?.modelRegistry) ??
							(await ModelRuntime.create({
								authPath: join(agentDir, "auth.json"),
								modelsPath: join(agentDir, "models.json"),
							}));
						const model = resolveModelForWorker(request.model, runtime, request.parentCtx);
						const thinkingLevel = resolveThinkingForWorker(request.thinking, role.thinking, request.parentCtx);
						const settingsManager = request.settingsManager ?? defaultChildSettings(cwd, agentDir);

						const loader = new DefaultResourceLoader({
							cwd,
							agentDir,
							settingsManager,
							noExtensions: true,
							noSkills: true,
							noPromptTemplates: true,
							noThemes: true,
							extensionFactories: hooks,
							agentsFilesOverride: ({ agentsFiles }) => ({
								agentsFiles: agentsFiles.filter((f) => withinAnyRoot(f.path, [cwd, agentDir])),
							}),
							appendSystemPromptOverride: (base) => (role.prompt ? [...base, role.prompt] : base),
						});
						await loader.reload();
						childLoaderHolder.loader = loader as unknown as { getExtensions?: () => { errors?: Array<{ path: string; error: string }> } };

						const effectiveSessionDir =
							request.sessionDir ?? (request.ownerSessionFile ? dirname(request.ownerSessionFile) : undefined);
						const sessionManager =
							ctx.resumeSessionFile && existsSync(ctx.resumeSessionFile)
								? SessionManager.open(ctx.resumeSessionFile, effectiveSessionDir)
								: effectiveSessionDir
									? SessionManager.create(
											cwd,
											effectiveSessionDir,
											request.ownerSessionFile ? { parentSession: request.ownerSessionFile } : undefined,
										)
									: SessionManager.inMemory(cwd);

						const created = await createAgentSession({
							cwd,
							agentDir,
							modelRuntime: runtime,
							resourceLoader: loader,
							settingsManager,
							sessionManager,
							tools: sessionTools,
							customTools,
							...(model ? { model } : {}),
							...(thinkingLevel ? { thinkingLevel } : {}),
						});

						if (!ctx.resumeSessionFile) {
							const linkData: WorkerSessionLinkData =
								request.sessionLink ??
								(request.foremanArena
									? {
											kind: "subagent",
											parentSessionId: request.ownerSessionId,
											...(request.ownerSessionFile ? { parentSessionFile: request.ownerSessionFile } : {}),
											...(request.parentToolCallId ? { parentToolCallId: request.parentToolCallId } : {}),
											agentType: "foreman-arena",
											foremanArena: true,
										}
									: {
											kind: "subagent",
											parentSessionId: request.ownerSessionId,
											...(request.ownerSessionFile ? { parentSessionFile: request.ownerSessionFile } : {}),
											...(request.parentToolCallId ? { parentToolCallId: request.parentToolCallId } : {}),
											agentId: workerId,
											agentType: role.name,
											...(request.description ? { description: request.description } : {}),
										});
							created.session.sessionManager.appendCustomEntry(SESSION_LINK_TYPE, linkData);
							if (request.foremanArena && typeof created.session.setSessionName === "function") {
								created.session.setSessionName("foreman-arena");
							}
						}

						return created.session;
					})(),
					(orphan) => {
						void shutdownSession(orphan);
					},
				);

				if (hooks.length > 0) {
					const preBindToolNames = new Set(session.getAllTools().map((t) => t.name));
					const bindErrors: string[] = [];
					await watch.race(
						session.bindExtensions({
							onError: (error: unknown) => {
								bindErrors.push(error instanceof Error ? error.message : String(error));
							},
						}),
					);
					if (bindErrors.length > 0) {
						throw new WorkerExecutionError("fatal", `Child extension binding failed: ${bindErrors.join("; ")}`);
					}
					// Loader errors fail closed as well (never fall back to unsandboxed bash).
					try {
						const loaderErrors = childLoaderHolder.loader?.getExtensions?.().errors ?? [];
						if (loaderErrors.length > 0) {
							throw new WorkerExecutionError("fatal", `Child extension load failed: ${loaderErrors.map((e) => `${e.path}: ${e.error}`).join("; ")}`);
						}
					} catch (error) {
						if (error instanceof WorkerExecutionError) throw error;
						// getExtensions unavailable on this SDK build: bindErrors above already cover binding.
					}
					// Positive sandbox bind check (RFC-013 §12.1): when the parent
					// sandbox is active (gate wired through processes-sandbox), the
					// callable bash handler must carry the marker; otherwise the
					// child would run unsandboxed and startup fails closed. When
					// no sandbox authority is paired, the SDK default bash is the
					// parent's own (unrequired) handler and no check applies.
					const sandboxRequired = (this.host?.config?.sandbox?.execFloor !== undefined && this.host.config.sandbox.execFloor !== "full") || this.host?.sandboxBridge !== undefined;
					if (sandboxRequired && baseTools.includes("bash")) {
						const bashTool = session.getToolDefinition("bash") as unknown as Record<symbol, unknown> | undefined;
						if (!bashTool || bashTool[SANDBOX_BASH_MARKER] !== true) {
							throw new WorkerExecutionError("fatal", "Child bash tool is missing the sandbox marker; refusing unsandboxed execution.");
						}
					}
					const registered = new Set(session.getAllTools().map((t) => t.name));
					const allowedSet = new Set(sessionTools);
					if (request.kind !== "herder" && request.kind !== "council") {
						// Preserve tools dynamically registered and left active by trusted child hooks
						// (e.g. swarm `board`, `scratch`, `agent-browser`, `agent-desktop`), while keeping
						// built-in write tools restricted to `sessionTools` and `fffind`/`ffgrep` gated on `find`/`grep`.
						for (const activeName of session.getActiveToolNames()) {
							if (preBindToolNames.has(activeName)) continue;
							if (activeName === "fffind" && !baseTools.includes("find")) continue;
							if (activeName === "ffgrep" && !baseTools.includes("grep")) continue;
							allowedSet.add(activeName);
						}
					}
					const nextActive = [...allowedSet].filter((name) => registered.has(name));
					session.setActiveToolsByName(nextActive);
				}
			}
			// Retained-session reuse: REPEAT the positive marker binding check and
			// parent refresh (fresh-creation checks above are skipped on reuse).
			if (!createdFresh) {
				const sandboxRequired = (this.host?.config?.sandbox?.execFloor !== undefined && this.host.config.sandbox.execFloor !== "full") || this.host?.sandboxBridge !== undefined;
				const roleTools = allowedToolsForRole(role.write, role.tools);
				if (sandboxRequired && roleTools.includes("bash")) {
					const bashTool = session.getToolDefinition("bash") as unknown as Record<symbol, unknown> | undefined;
					if (!bashTool || bashTool[SANDBOX_BASH_MARKER] !== true) {
						throw new WorkerExecutionError("fatal", "Retained child bash tool is missing the sandbox marker; refusing unsandboxed execution.");
					}
				}
				try {
					(session as unknown as { sessionManager?: { appendCustomEntry?: (type: string, data?: unknown) => void } }).sessionManager?.appendCustomEntry?.(SANDBOX_PARENT_REFRESH_EVENT, { parentSessionId: request.ownerSessionId });
				} catch {
					// Refresh is best-effort telemetry; the marker check above already failed closed.
				}
			}
			// Retained-session refresh runs on BOTH fresh creation and reuse.
			try {
				this.host?.childSessionHooks.list();
				(session as unknown as { sessionManager?: { appendCustomEntry?: (type: string, data?: unknown) => void } }).sessionManager?.appendCustomEntry?.(SANDBOX_PARENT_REFRESH_EVENT, { parentSessionId: request.ownerSessionId });
			} catch {
				// Refresh is best-effort telemetry; the marker check above already failed closed on binding.
			}

			const live = session;
			ctx.onSession({ id: live.sessionId, ...(live.sessionFile !== undefined ? { file: live.sessionFile } : {}), session: live });

			unsubscribe = live.subscribe((event) => {
				watch.touch();
				ctx.onEvent(event.type);
				if (event.type === "turn_start") turnRejected = false;
				if (event.type === "tool_execution_start") {
					ctx.onToolUse();
					ctx.onActiveTool(event.toolName);
				} else if (event.type === "tool_execution_end") {
					ctx.onActiveTool(undefined);
					if (capture && event.toolName === STRUCTURED_OUTPUT_TOOL && event.isError) {
						capture.lastError = extractResultText(event.result);
						if (!turnRejected) {
							turnRejected = true;
							if (++capture.rejections >= STRUCTURED_OUTPUT_MAX_REJECTIONS) {
								watch.fail(
									new WorkerExecutionError(
										"invalid_output",
										`${STRUCTURED_OUTPUT_TOOL} rejected ${capture.rejections} times${capture.lastError ? `; last: ${capture.lastError}` : ""}`,
									),
								);
							}
						}
					}
				}
			});

			await watch.race(
				(async () => {
					let counted = capture?.rejections ?? 0;
					await live.prompt(request.prompt, { expandPromptTemplates: false });
					assertSessionCompleted(live);
					while (capture && !capture.accepted) {
						if (capture.rejections === counted) capture.rejections++;
						if (capture.rejections >= STRUCTURED_OUTPUT_MAX_REJECTIONS) {
							throw new WorkerExecutionError(
								"invalid_output",
								`${STRUCTURED_OUTPUT_TOOL} rejected ${capture.rejections} times${capture.lastError ? `; last: ${capture.lastError}` : ""}`,
							);
						}
						if (watch.failed) throw watch.failed;
						if (signal.aborted) throw new WorkerExecutionError("fatal", "aborted");
						counted = capture.rejections;
						await live.prompt(structuredReminder(capture), { expandPromptTemplates: false });
						assertSessionCompleted(live);
					}
				})(),
			);

			return {
				text: live.getLastAssistantText() ?? "",
				...(capture ? { data: capture.data } : {}),
				usage: collectUsage(live),
				aborted: signal.aborted,
				session: live,
				sessionId: live.sessionId,
				sessionFile: live.sessionFile,
			};
		} catch (error) {
			if (session && watch.failed) {
				await raceTimeout(session.abort().catch(() => {}), ABORT_GRACE_MS, undefined);
			}
			if (createdFresh && session) {
				await shutdownSession(session);
			}
			throw error;
		} finally {
			watch.clear();
			unsubscribe?.();
		}
	}

	private createNestedWorkerTool(
		parentWorkerId: string,
		parentRequest: WorkerSpawnRequest,
		allowedSubroles: readonly string[],
	): ToolDefinition {
		const allowed = new Set(allowedSubroles.map((r) => r.toLowerCase()));
		const nestedParams = Type.Object({
			action: Type.Union([Type.Literal("spawn"), Type.Literal("status"), Type.Literal("stop")]),
			role: Type.Optional(Type.String({ description: `Allowed nested roles: ${[...allowed].join(", ")}` })),
			prompt: Type.Optional(Type.String({ description: "Task prompt for spawn." })),
			description: Type.Optional(Type.String({ description: "Short description." })),
			workerId: Type.Optional(Type.String({ description: "Nested worker ID for status or stop." })),
		});
		return defineTool({
			name: "worker",
			label: "Worker",
			description: `Spawn a nested read-only worker (${[...allowed].join(", ")}) for bounded exploration.`,
			parameters: nestedParams,
			prepareArguments: (raw: unknown) => omitBlankOptionals(nestedParams, raw),
			execute: async (toolCallId, params, signal) => {
				if (params.action === "status") {
					const list = this.listWorkers(parentRequest.ownerSessionId).filter((w) => w.parentId === parentWorkerId);
					const target = params.workerId ? list.find((w) => w.id === params.workerId) : undefined;
					if (params.workerId && !target) throw new Error(`No nested worker ${params.workerId}.`);
					const text = target
						? `${target.id} (${target.role}) [${target.status}]${target.output ? `\n${target.output}` : ""}`
						: list.length
							? list.map((w) => `- ${w.id} (${w.role}) [${w.status}] ${w.description ?? ""}`).join("\n")
							: "No nested workers.";
					return { content: [{ type: "text", text }], details: { workers: list } as Record<string, unknown> };
				}
				if (params.action === "stop") {
					if (!params.workerId) throw new Error("stop requires workerId.");
					const target = this.getWorker(params.workerId);
					if (!target || target.parentId !== parentWorkerId) throw new Error(`No nested worker ${params.workerId}.`);
					const stopped = this.stop(params.workerId);
					return { content: [{ type: "text", text: `Stopped ${stopped.join(", ") || params.workerId}.` }], details: { stopped } as Record<string, unknown> };
				}
				const role = (params.role ?? allowedSubroles[0] ?? "explorer").trim().toLowerCase();
				if (!allowed.has(role)) {
					throw new Error(`Nested workers may only spawn roles: ${[...allowed].join(", ")} (requested "${role}").`);
				}
				const prompt = params.prompt?.trim();
				if (!prompt) throw new Error("spawn requires a prompt.");
				const handle = this.spawn({
					ownerSessionId: parentRequest.ownerSessionId,
					ownerSessionFile: parentRequest.ownerSessionFile,
					parentWorkerId,
					parentToolCallId: toolCallId,
					depth: (parentRequest.depth ?? 0) + 1,
					kind: parentRequest.kind,
					role,
					prompt,
					description: params.description,
					cwd: parentRequest.cwd,
					agentDir: parentRequest.agentDir,
					sessionDir: parentRequest.sessionDir,
					background: false,
					notifyParent: false,
					retainSession: false,
					signal,
					parentCtx: parentRequest.parentCtx,
					modelRuntime: parentRequest.modelRuntime,
				});
				const res = await handle.promise;
				return {
					content: [{ type: "text", text: res.output || res.error || `Worker ${res.workerId} ${res.status}.` }],
					isError: res.status === "failed",
					details: { id: res.workerId, workerId: res.workerId, executionId: res.executionId, status: res.status } as Record<string, unknown>,
				};
			},
		}) as ToolDefinition;
	}
}
