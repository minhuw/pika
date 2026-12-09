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
import type { AgentHostContext } from "../../host-context.ts";
import { isOrchestrationWorkerActive } from "../../orchestration-contract.ts";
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
import { acquireWorkerWorktree, finalizeWorkerWorktree, type WorkerWorktreeLease } from "./worktree.ts";

type Model = NonNullable<CreateAgentSessionOptions["model"]>;
type Settings = ReturnType<SettingsManager["getGlobalSettings"]>;

const SHUTDOWN_TIMEOUT_MS = 3_000;
const ABORT_GRACE_MS = 5_000;
const DEFAULT_MAX_DEPTH = 2;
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
	host?: AgentHostContext;
	executor?: WorkerSessionExecutor;
	/** Optional custom worktree handlers for deterministic unit testing. */
	acquireWorktree?: (repoCwd: string, workerId: string) => WorkerWorktreeLease;
	finalizeWorktree?: typeof finalizeWorkerWorktree;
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
	readonly host?: AgentHostContext;
	private readonly records = new Map<string, WorkerRecord>();
	private readonly listeners = new Set<(event: WorkerLifecycleEvent) => void>();
	private readonly channels = new Map<string, SessionNotificationChannel>();
	private executor: WorkerSessionExecutor;
	private readonly acquireWorktreeFn: (repoCwd: string, workerId: string) => WorkerWorktreeLease;
	private readonly finalizeWorktreeFn: typeof finalizeWorkerWorktree;
	private blockedChecker?: (workerId: string) => boolean;
	private seq = 0;

	constructor(options: WorkerRuntimeOptions = {}) {
		this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
		this.host = options.host;
		this.executor = options.executor ?? ((ctx) => this.executePiSession(ctx));
		this.acquireWorktreeFn = options.acquireWorktree ?? acquireWorkerWorktree;
		this.finalizeWorktreeFn = options.finalizeWorktree ?? finalizeWorkerWorktree;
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

	getWorker(workerId: string): OrchestrationWorker | undefined {
		const rec = this.records.get(workerId);
		return rec ? cloneWorker(rec.worker) : undefined;
	}

	getRecord(workerId: string): WorkerRecord | undefined {
		return this.records.get(workerId);
	}

	listWorkers(ownerSessionId?: string): OrchestrationWorker[] {
		const out: OrchestrationWorker[] = [];
		for (const rec of this.records.values()) {
			if (ownerSessionId !== undefined && rec.ownerSessionId !== ownerSessionId) continue;
			out.push(cloneWorker(rec.worker));
		}
		return out;
	}

	countActive(ownerSessionId?: string): number {
		let count = 0;
		for (const rec of this.records.values()) {
			if (ownerSessionId !== undefined && rec.ownerSessionId !== ownerSessionId) continue;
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

		const agentDir = request.agentDir ?? getAgentDir();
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

		const workerId = `w-${++this.seq}-${randomUUID().slice(0, 6)}`;
		const executionId = `exec-${randomUUID().slice(0, 8)}`;
		const now = Date.now();

		const worker: OrchestrationWorker = {
			id: workerId,
			...(request.parentWorkerId ? { parentId: request.parentWorkerId } : {}),
			kind: request.kind,
			role: roleDef.name,
			...(request.description ? { description: request.description } : {}),
			status: "running",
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
			retainSession: request.retainSession ?? (request.kind === "agent" || request.kind === "swarm"),
			notifyParent: request.notifyParent ?? Boolean(request.background),
			pendingSteers: [],
			usage: { input: 0, output: 0 },
			toolUses: 0,
			parentCtx: request.parentCtx,
			modelRuntime: request.modelRuntime,
			roleDefinition: roleDef,
		};

		this.records.set(workerId, record);

		const normalizedRequest: WorkerSpawnRequest = {
			...request,
			role: roleDef.name,
			agentDir,
			depth,
			...(effectiveModel ? { model: effectiveModel } : {}),
		};

		const promise = this.runExecution(record, normalizedRequest, executionId, undefined);
		record.activePromise = promise;
		return { workerId, executionId, promise };
	}

	/** Resumes a previously completed/stopped/failed worker with a brand new executionId. */
	resume(workerId: string, prompt: string, options: ResumeWorkerOptions = {}): WorkerHandle {
		const record = this.records.get(workerId);
		if (!record) throw new Error(`Unknown worker "${workerId}".`);
		if (isOrchestrationWorkerActive(record.worker.status)) {
			throw new Error(`Worker "${workerId}" is currently ${record.worker.status}; use steer instead of resume.`);
		}
		if (isCouncilRoleName(record.roleDefinition.name) && options.model !== undefined && options.model !== record.roleDefinition.model) {
			throw new Error(`Model overrides are not permitted on pinned council role "${record.roleDefinition.name}".`);
		}

		const executionId = `exec-${randomUUID().slice(0, 8)}`;
		const now = Date.now();
		record.executionId = executionId;
		record.retainSession = options.retainSession ?? record.retainSession;
		record.notifyParent = options.notifyParent ?? Boolean(options.background);
		record.pendingSteers = [];
		record.worker.status = "running";
		record.worker.error = undefined;
		record.worker.finishedAt = undefined;
		record.worker.activeTool = undefined;
		record.worker.updatedAt = now;
		if (options.model) record.worker.model = options.model;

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

		const promise = this.runExecution(record, request, executionId, {
			session: record.liveSession,
			sessionFile: record.worker.sessionFile,
		});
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
				this.emit({
					type: "updated",
					ownerSessionId: rec.ownerSessionId,
					worker: cloneWorker(rec.worker),
					executionId: rec.executionId,
				});
			}
		}
		return stopped;
	}

	/** Stops and disposes all workers owned by `ownerSessionId` (called on session shutdown). */
	async disposeSession(ownerSessionId: string): Promise<void> {
		const ids = [...this.records.values()].filter((r) => r.ownerSessionId === ownerSessionId).map((r) => r.worker.id);
		for (const id of ids) {
			this.stop(id, "Session shutdown");
		}
		const disposals: Promise<void>[] = [];
		for (const id of ids) {
			const rec = this.records.get(id);
			if (!rec) continue;
			if (rec.liveSession) {
				const sess = rec.liveSession;
				rec.liveSession = undefined;
				disposals.push(shutdownSession(sess));
			}
			this.records.delete(id);
		}
		const channel = this.channels.get(ownerSessionId);
		if (channel) {
			channel.outbox.dispose();
			this.channels.delete(ownerSessionId);
		}
		await Promise.allSettled(disposals);
	}

	/** Disposes retained session for a worker once no longer needed (e.g. after Council finishes). */
	async releaseSession(workerId: string): Promise<void> {
		const rec = this.records.get(workerId);
		if (!rec?.liveSession) return;
		const sess = rec.liveSession;
		rec.liveSession = undefined;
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
	): Promise<WorkerExecutionResult> {
		const startedAt = Date.now();
		const abortController = new AbortController();
		record.abortController = abortController;

		const onParentAbort = () => abortController.abort(request.signal?.reason ?? new Error("Aborted"));
		if (request.signal) {
			if (request.signal.aborted) onParentAbort();
			else request.signal.addEventListener("abort", onParentAbort, { once: true });
		}

		let worktreeLease: WorkerWorktreeLease | undefined;
		let effectiveCwd = request.cwd;

		try {
			if (!resumeInfo && request.isolation === "worktree") {
				worktreeLease = this.acquireWorktreeFn(request.cwd, record.worker.id);
				effectiveCwd = worktreeLease.path;
				record.cwd = effectiveCwd;
				record.worktreeRepoCwd = request.cwd;
				record.worker.worktree = {
					path: worktreeLease.path,
					branch: worktreeLease.branch,
					baseHead: worktreeLease.baseHead,
					status: "active",
				};
			}

			this.emit({
				type: "started",
				ownerSessionId: record.ownerSessionId,
				worker: cloneWorker(record.worker),
				executionId,
			});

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
					this.emit({
						type: "updated",
						ownerSessionId: record.ownerSessionId,
						worker: cloneWorker(record.worker),
						executionId,
					});
				},
				onActiveTool: (toolName) => {
					record.worker.activeTool = toolName;
					record.worker.updatedAt = Date.now();
					this.emit({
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
				(record.worker.status === "blocked" ||
					this.blockedChecker?.(record.worker.id) === true ||
					/^###\s*Status\s*\r?\n\s*BLOCKED\b/im.test(execResult.text));
			const finalStatus: OrchestrationWorkerStatus = wasAborted ? "stopped" : wasBlocked ? "blocked" : "done";
			record.worker.status = finalStatus;
			record.worker.output = execResult.text;
			record.worker.activeTool = undefined;
			record.data = execResult.data;
			record.usage = {
				input: record.usage.input + execResult.usage.input,
				output: record.usage.output + execResult.usage.output,
				...(record.usage.cost !== undefined || execResult.usage.cost !== undefined
					? { cost: (record.usage.cost ?? 0) + (execResult.usage.cost ?? 0) }
					: {}),
			};
			if (execResult.sessionId) record.worker.sessionId = execResult.sessionId;
			if (execResult.sessionFile) record.worker.sessionFile = execResult.sessionFile;

			if (execResult.session) {
				if (record.retainSession && !wasAborted) {
					record.liveSession = execResult.session;
				} else {
					record.liveSession = undefined;
					request.onLiveSession?.(undefined);
					await shutdownSession(execResult.session);
				}
			}

			let worktreeResult: OrchestrationWorkerWorktree | undefined;
			if (worktreeLease) {
				worktreeResult = this.finalizeWorktreeFn(worktreeLease, {
					succeeded: finalStatus === "done",
					proposeOnly: this.host?.proposeOnly,
				});
				record.worker.worktree = worktreeResult;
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
			};

			this.settleWorker(record, outcome);
			return outcome;
		} catch (error) {
			const aborted = abortController.signal.aborted || record.worker.status === "stopped";
			const errMsg = errorMessage(error);
			const errClass = error instanceof WorkerExecutionError ? error.errorClass : classifyProviderError(errMsg);
			const finalStatus: OrchestrationWorkerStatus = aborted ? "stopped" : "failed";

			record.worker.status = finalStatus;
			record.worker.error = errMsg;
			record.worker.activeTool = undefined;
			record.errorClass = errClass;

			if (record.liveSession) {
				const sess = record.liveSession;
				record.liveSession = undefined;
				request.onLiveSession?.(undefined);
				await shutdownSession(sess);
			}

			let worktreeResult: OrchestrationWorkerWorktree | undefined;
			if (worktreeLease) {
				try {
					worktreeResult = this.finalizeWorktreeFn(worktreeLease, {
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
			};

			this.settleWorker(record, outcome);
			return outcome;
		} finally {
			if (request.signal) request.signal.removeEventListener("abort", onParentAbort);
			if (record.abortController === abortController) record.abortController = undefined;
			if (record.executionId === executionId) record.activePromise = undefined;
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
		let createdFresh = false;
		let unsubscribe: (() => void) | undefined;
		let turnRejected = false;

		try {
			if (!session) {
				createdFresh = true;
				const agentDir = request.agentDir ?? getAgentDir();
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
							const linkData: WorkerSessionLinkData = request.sessionLink ?? {
								kind: "subagent",
								parentSessionId: request.ownerSessionId,
								...(request.ownerSessionFile ? { parentSessionFile: request.ownerSessionFile } : {}),
								...(request.parentToolCallId ? { parentToolCallId: request.parentToolCallId } : {}),
								agentId: workerId,
								agentType: role.name,
								...(request.description ? { description: request.description } : {}),
							};
							created.session.sessionManager.appendCustomEntry(SESSION_LINK_TYPE, linkData);
						}

						return created.session;
					})(),
					(orphan) => {
						void shutdownSession(orphan);
					},
				);

				if (hooks.length > 0) {
					const preBindToolNames = new Set(session.getAllTools().map((t) => t.name));
					await watch.race(session.bindExtensions({}));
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
		return defineTool({
			name: "worker",
			label: "Worker",
			description: `Spawn a nested read-only worker (${[...allowed].join(", ")}) for bounded exploration.`,
			parameters: Type.Object({
				action: Type.Union([Type.Literal("spawn"), Type.Literal("status"), Type.Literal("stop")]),
				role: Type.Optional(Type.String({ description: `Allowed nested roles: ${[...allowed].join(", ")}` })),
				prompt: Type.Optional(Type.String({ description: "Task prompt for spawn." })),
				description: Type.Optional(Type.String({ description: "Short description." })),
				workerId: Type.Optional(Type.String({ description: "Nested worker ID for status or stop." })),
			}),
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
