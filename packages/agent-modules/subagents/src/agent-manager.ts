/**
 * agent-manager.ts — Tracks agents, background/foreground concurrency pools, and resume support.
 */

import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { worktreeLost } from "./agent-record-entry.js";
import { getDefaultMaxTurns, normalizeMaxTurns, resumeAgent, runAgent, type ToolActivity } from "./agent-runner.js";
import { getAgentConfig } from "./agent-types.js";
import { errorMessage, flushOutputCleanup, isActiveStatus, shutdownChildSessionImpl } from "./internal-helpers.js";
import { assignHandle, handleBase } from "./mention.js";
import { describeModel } from "./model-resolver.js";
import { modelSupportsServiceTier } from "./service-tier.js";
import { worktreeResultNote } from "./status-note.js";
import type {
	AgentInvocation,
	AgentRecord,
	AgentTombstone,
	IsolationMode,
	MentionResolution,
	Pool,
	ServiceTierInput,
	SubagentType,
	ThinkingLevel,
} from "./types.js";
import { addUsage, getSessionContextPercent, type LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";
import { cleanupWorktree, createWorktree, isWorktreeIsolationEnabled, pruneWorktrees } from "./worktree.js";

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
export type OnAgentUpdate = (record: AgentRecord) => void;
export type OnAgentSteered = (record: AgentRecord, message: string) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
export type OnAgentUsage = (record: AgentRecord, usage: LifetimeUsage) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

const DEFAULT_MAX_CONCURRENT = 10;
const DEFAULT_MAX_CONCURRENT_FOREGROUND = 0; // 0 = unlimited
const DEFAULT_MAX_CONCURRENT_NESTED = 10;
const MAX_TOMBSTONES = 100;

/** Validate a caller-supplied SpawnOptions.cwd (must be unset or an existing absolute directory). */
export function assertValidSpawnCwd(cwd: unknown): asserts cwd is string | undefined | null {
	if (cwd == null) return;
	if (typeof cwd !== "string" || !isAbsolute(cwd)) {
		throw new Error(`SpawnOptions.cwd must be an absolute path: "${String(cwd)}"`);
	}
	let isDirectory = false;
	try {
		isDirectory = statSync(cwd).isDirectory();
	} catch {
		throw new Error(`SpawnOptions.cwd does not exist: "${cwd}"`);
	}
	if (!isDirectory) {
		throw new Error(`SpawnOptions.cwd is not a directory: "${cwd}"`);
	}
}

function occupiesPoolSlot(record: Pick<AgentRecord, "isBackground" | "parentAgentId" | "workflowId">): boolean {
	return !!record.isBackground && isTopLevelAgent(record);
}

/** Whether a record is one of the session's own agents rather than a nested or workflow child. */
export function isTopLevelAgent(record: Pick<AgentRecord, "parentAgentId" | "workflowId">): boolean {
	return record.parentAgentId === undefined && record.workflowId === undefined;
}

function occupiesForegroundSlot(record: Pick<AgentRecord, "blocking" | "parentAgentId" | "workflowId">): boolean {
	return !!record.blocking && isTopLevelAgent(record);
}

interface SpawnArgs {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	type: SubagentType;
	prompt: string;
	options: SpawnOptions;
}

interface SpawnOptions {
	description: string;
	name?: string;
	resumeSessionFile?: string;
	reclaim?: { id?: string; handle?: string; alias?: string };
	model?: Model<any>;
	maxTurns?: number;
	isolated?: boolean;
	inheritContext?: boolean;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTierInput;
	isBackground?: boolean;
	bypassQueue?: boolean;
	blocking?: boolean;
	workflowId?: string;
	structuredOutput?: CompiledSchema;
	isolation?: IsolationMode;
	cwd?: string;
	onBeforeWorktreeCleanup?: (worktreePath: string) => Promise<void>;
	invocation?: AgentInvocation;
	metadata?: {
		owner?: string;
		rootActionId?: string;
		planId?: string;
		parentAgentId?: string;
	};
	signal?: AbortSignal;
	onSpawned?: (id: string) => void;
	onQueued?: (id: string, ahead: number) => void;
	onToolActivity?: (activity: ToolActivity) => void;
	onTextDelta?: (delta: string, fullText: string) => void;
	onSessionCreated?: (session: AgentSession) => void;
	onTurnEnd?: (turnCount: number) => void;
	onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
	onCompaction?: (info: CompactionInfo) => void;
	depth?: number;
	parentAgentId?: string;
	maxSubagentDepth?: number;
	configCwd?: string;
	rootSessionId?: string;
	parentToolCallId?: string;
	notifyParent?: boolean;
	retain?: boolean;
	linkData?: Record<string, unknown>;
	keepSessionModel?: boolean;
}

interface ResumeOptions {
	isBackground?: boolean;
	maxTurns?: number;
	onTurnEnd?: (turnCount: number) => void;
	onToolActivity?: (activity: ToolActivity) => void;
	onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
	onCompaction?: (info: CompactionInfo) => void;
	onSessionCreated?: (session: AgentSession) => void;
	onStarted?: () => void;
}

interface SpawnReopenContext {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	customCwd?: string;
	configCwd?: string;
	isolated?: boolean;
	serviceTier?: ServiceTierInput;
}

/** Close the extension lifecycle `runAgent` opened with `bindExtensions`, then dispose. */
export async function shutdownChildSession(session: AgentSession | undefined): Promise<void> {
	await shutdownChildSessionImpl(session);
}

function safeCall(fn: (() => void) | undefined): void {
	try {
		fn?.();
	} catch {
		/* ignore callback side-effect errors */
	}
}

export class AgentManager {
	private agents = new Map<string, AgentRecord>();
	private reopenContexts = new Map<string, SpawnReopenContext>();
	private sessionShutdowns = new WeakMap<object, Promise<void>>();
	private pendingShutdowns = new Set<Promise<void>>();
	private inFlightRuns = new Set<string>();
	private releasedIds = new Set<string>();
	private cleanupInterval: ReturnType<typeof setInterval>;
	private onComplete?: OnAgentComplete;
	private onStart?: OnAgentStart;
	private onCompact?: OnAgentCompact;
	private onUpdate?: OnAgentUpdate;
	private onUsage?: OnAgentUsage;
	private onSteered?: OnAgentSteered;
	private maxConcurrent: number;
	private maxConcurrentForeground = DEFAULT_MAX_CONCURRENT_FOREGROUND;
	private maxConcurrentNested = DEFAULT_MAX_CONCURRENT_NESTED;
	private worktreeRepos = new Set<string>();
	private startups = new Map<string, Promise<void>>();
	private tombstones = new Map<string, AgentTombstone>();
	private queue: { id: string; pool: Pool; start: () => Promise<void>; release: () => void }[] = [];
	private runningBackground = 0;
	private runningForeground = 0;
	private activeCountListeners = new Set<() => void>();

	onActiveCountChange(listener: () => void): () => void {
		this.activeCountListeners.add(listener);
		return () => {
			this.activeCountListeners.delete(listener);
		};
	}

	private notifyActiveCountChange(): void {
		for (const listener of [...this.activeCountListeners]) safeCall(listener);
	}

	constructor(
		onComplete?: OnAgentComplete,
		maxConcurrent = DEFAULT_MAX_CONCURRENT,
		onStart?: OnAgentStart,
		onCompact?: OnAgentCompact,
		onUpdate?: OnAgentUpdate,
		onUsage?: OnAgentUsage,
		onSteered?: OnAgentSteered,
	) {
		this.onComplete = onComplete;
		this.onStart = onStart;
		this.onCompact = onCompact;
		this.onUpdate = onUpdate;
		this.onUsage = onUsage;
		this.onSteered = onSteered;
		this.maxConcurrent = maxConcurrent;
		this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
		this.cleanupInterval.unref();
	}

	setMaxConcurrent(n: number) {
		this.maxConcurrent = Math.max(1, n);
		this.drainQueue();
	}

	getMaxConcurrent(): number {
		return this.maxConcurrent;
	}

	/** Update max concurrent foreground (blocking) agents. 0 = unlimited. */
	setMaxConcurrentForeground(n: number) {
		this.maxConcurrentForeground = Math.max(0, n);
		this.drainQueue();
	}

	getMaxConcurrentForeground(): number {
		return this.maxConcurrentForeground;
	}

	/** Update cap on running nested children (refused above cap). 0 = unlimited. */
	setMaxConcurrentNested(n: number) {
		this.maxConcurrentNested = Math.max(0, n);
	}

	getMaxConcurrentNested(): number {
		return this.maxConcurrentNested;
	}

	private runningNestedCount(): number {
		let n = 0;
		for (const record of this.agents.values()) {
			if (record.status === "running" && record.parentAgentId !== undefined && record.workflowId === undefined) n++;
		}
		return n;
	}

	private poolFor(record: AgentRecord): Pool | undefined {
		if (occupiesPoolSlot(record)) return "background";
		if (this.maxConcurrentForeground > 0 && occupiesForegroundSlot(record)) return "foreground";
		return undefined;
	}

	private poolHasRoom(pool: Pool): boolean {
		return pool === "background"
			? this.runningBackground < this.maxConcurrent
			: this.maxConcurrentForeground === 0 || this.runningForeground < this.maxConcurrentForeground;
	}

	/** Spawn an agent and return its ID immediately (queueing if its concurrency pool is full). */
	spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string {
		assertValidSpawnCwd(options.cwd);

		if (
			options.parentAgentId !== undefined &&
			options.workflowId === undefined &&
			this.maxConcurrentNested > 0 &&
			this.runningNestedCount() >= this.maxConcurrentNested
		) {
			throw new Error(
				`Concurrent nested subagent limit reached. You can run ${this.maxConcurrentNested} nested subagents at once. Do not retry. ` +
					"Complete this task directly with your tools, or if the user wants more, " +
					"ask them to raise maxConcurrentNested in /agents → Settings.",
			);
		}

		if (options.reclaim?.id !== undefined && this.agents.has(options.reclaim.id)) {
			throw new Error(`Agent ${options.reclaim.id} is still in memory, so it cannot be reopened from its saved session.`);
		}
		const id = options.reclaim?.id ?? randomUUID().slice(0, 17);
		const abortController = new AbortController();
		const isUnownedTopLevel = !options.metadata?.owner && !options.metadata?.parentAgentId && isTopLevelAgent(options);
		const record: AgentRecord = {
			id,
			executionId: randomUUID(),
			type,
			handle: isUnownedTopLevel
				? (this.reclaimable(options.reclaim?.handle, options.reclaim?.id) ?? assignHandle(handleBase(type), this.takenHandles()))
				: undefined,
			description: options.description,
			alias: isUnownedTopLevel ? this.reclaimable(options.reclaim?.alias, options.reclaim?.id) : undefined,
			status: options.isBackground ? "queued" : "running",
			owner: options.metadata?.owner,
			rootActionId: options.metadata?.rootActionId,
			planId: options.metadata?.planId,
			parentSessionId: ctx.sessionManager?.getSessionId?.(),
			turnCount: 0,
			maxTurns: options.maxTurns ?? getAgentConfig(type)?.maxTurns ?? getDefaultMaxTurns(),
			activeTools: [],
			responseText: "",
			model: options.model ? `${options.model.provider}/${options.model.id}` : undefined,
			thinking: options.thinkingLevel,
			serviceTier: getAgentConfig(type)?.serviceTier ?? options.serviceTier,
			toolUses: 0,
			startedAt: Date.now(),
			abortController,
			lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
			ownUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
			compactionCount: 0,
			isBackground: options.isBackground,
			blocking: options.blocking,
			invocation: options.invocation,
			depth: options.depth ?? 1,
			parentAgentId: options.parentAgentId ?? options.metadata?.parentAgentId,
			workflowId: options.workflowId,
			maxSubagentDepth: options.maxSubagentDepth,
			rootSessionId: options.rootSessionId,
			parentToolCallId: options.parentToolCallId,
			notifyParent: options.notifyParent,
			retain: options.retain,
			runToolUses: 0,
			sessionFile: options.resumeSessionFile,
		};
		this.agents.set(id, record);
		this.reopenContexts.set(id, {
			pi,
			ctx,
			customCwd: options.cwd ?? undefined,
			configCwd: options.configCwd,
			isolated: options.isolated,
			serviceTier: options.serviceTier,
		});
		if (record.handle !== undefined && record.alias === undefined && options.name !== undefined) {
			record.alias = assignHandle(handleBase(options.name), this.takenHandles());
		}

		const args: SpawnArgs = { pi, ctx, type, prompt, options };
		const pool = this.poolFor(record);
		if (pool !== undefined && !options.bypassQueue && !this.poolHasRoom(pool)) {
			record.status = "queued";
			if (!this.armQueuedAbort(id, options.signal)) return id;
			let release!: () => void;
			record.startGate = new Promise<void>((resolve) => {
				release = resolve;
			});
			this.queue.push({ id, pool, start: () => this.launch(id, record, args, pool), release: () => release() });
			this.notifyActiveCountChange();
			options.onQueued?.(id, this.queue.filter((e) => e.pool === pool).length - 1);
			return id;
		}

		this.launch(id, record, args, undefined);
		this.notifyActiveCountChange();
		return id;
	}

	private armQueuedAbort(id: string, signal?: AbortSignal): boolean {
		if (signal === undefined) return true;
		const record = this.agents.get(id);
		if (signal.aborted) {
			if (record) {
				record.status = "stopped";
				record.completedAt = Date.now();
			}
			return false;
		}
		if (record) this.armParentAbort(record, signal);
		return true;
	}

	private armParentAbort(record: AgentRecord, signal: AbortSignal | undefined): void {
		this.detachParentAbort(record);
		if (signal === undefined) return;
		const onParentAbort = () => this.abortRecord(record.id, true);
		signal.addEventListener("abort", onParentAbort, { once: true });
		record.detachParentAbort = () => signal.removeEventListener("abort", onParentAbort);
	}

	private detachParentAbort(record: AgentRecord): void {
		record.detachParentAbort?.();
		record.detachParentAbort = undefined;
	}

	private chargePool(pool: Pool | undefined, delta: 1 | -1): void {
		if (pool === "background") this.runningBackground += delta;
		else if (pool === "foreground") this.runningForeground += delta;
	}

	private launch(id: string, record: AgentRecord, args: SpawnArgs, queuedPool: Pool | undefined): Promise<void> {
		const startup = this.startAgent(id, record, args).then(
			() => {
				this.startups.delete(id);
			},
			(err) => {
				this.startups.delete(id);
				this.detachParentAbort(record);
				if (record.status !== "stopped") record.status = "error";
				record.error = errorMessage(err);
				record.completedAt ??= Date.now();
				if (queuedPool !== undefined) {
					if (queuedPool === "foreground") record.resultConsumed = true;
					this.onComplete?.(record);
				} else {
					this.agents.delete(id);
					this.reopenContexts.delete(id);
				}
				this.notifyActiveCountChange();
				this.drainQueue();
				throw err;
			},
		);
		this.startups.set(id, startup);
		return startup.catch(() => {});
	}

	/** Resolves once async startup (e.g. worktree creation) completes, or rejects on startup failure. */
	awaitStartup(id: string): Promise<void> {
		return this.startups.get(id) ?? Promise.resolve();
	}

	private buildSharedRunOpts(id: string, record: AgentRecord, abortSignal: AbortSignal) {
		return {
			agentId: id,
			nested: record.parentAgentId !== undefined,
			workflow: record.workflowId !== undefined,
			nestedRuntime: {
				manager: this,
				parentAgentId: id,
				depth: record.depth ?? 1,
				maxSubagentDepth: record.maxSubagentDepth,
			},
			parentToolCallId: record.parentToolCallId,
			parentAgentId: record.parentAgentId,
			workflowId: record.workflowId,
			description: record.description,
			signal: abortSignal,
		};
	}

	private async cleanupRecordWorktree(
		pi: ExtensionAPI,
		baseCwd: string,
		record: AgentRecord,
		description: string,
		customCwd: string | undefined,
		target: "result" | "error",
		beforeCleanup?: (worktreePath: string) => Promise<void>,
	): Promise<void> {
		const wt = record.worktree;
		if (!wt) return;
		const run = async () => {
			if (beforeCleanup) {
				try {
					await beforeCleanup(wt.path);
				} catch {
					/* never block cleanup */
				}
			}
			const wtResult = await cleanupWorktree(pi, baseCwd, wt, description);
			record.worktreeResult = wtResult;
			const note = worktreeResultNote(wtResult, customCwd !== undefined ? baseCwd : undefined);
			if (!note) return;
			if (target === "result") record.result = `${record.result ?? ""}\n\n---\n${note}`;
			else record.error = `${record.error}\n\n${note}`;
		};
		if (target === "error") {
			try {
				await run();
			} catch {
				/* ignore cleanup errors */
			}
		} else {
			await run();
		}
	}

	private teardownRunIO(record: AgentRecord): void {
		this.detachParentAbort(record);
		flushOutputCleanup(record);
	}

	private finalizeRunLifecycle(id: string, record: AgentRecord): void {
		this.abortOwnedChildren(id);
		this.inFlightRuns.delete(id);
		this.releaseCompletedSession(record, this.releasedIds.delete(id));
	}

	private async startAgent(id: string, record: AgentRecord, { pi, ctx, type, prompt, options }: SpawnArgs) {
		assertValidSpawnCwd(options.cwd);
		const customCwd = options.cwd ?? undefined;
		const baseCwd = customCwd ?? ctx.cwd;

		// Claim pool slot synchronously before any await so drainQueue sees accurate counts.
		record.chargedPool = this.poolFor(record);
		record.status = "running";
		record.startedAt = Date.now();
		record.runToolUses = 0;
		record.startGate = undefined;
		this.chargePool(record.chargedPool, 1);

		if (options.signal?.aborted) this.abortRecord(id, true);
		else this.armParentAbort(record, options.signal);

		if (record.abortController?.signal.aborted) {
			this.chargePool(record.chargedPool, -1);
			this.detachParentAbort(record);
			this.drainQueue();
			return;
		}

		const isolation =
			options.resumeSessionFile !== undefined
				? undefined
				: options.workflowId !== undefined
					? options.isolation
					: (getAgentConfig(type)?.isolation ?? options.isolation);
		let worktreeCwd: string | undefined;
		if (isolation === "worktree" && isWorktreeIsolationEnabled()) {
			const wt = await createWorktree(pi, baseCwd, id);
			if (!wt) {
				this.chargePool(record.chargedPool, -1);
				throw new Error(
					'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
						"Initialize git and commit at least once, or omit `isolation`.",
				);
			}
			record.worktree = wt;
			worktreeCwd = customCwd !== undefined ? wt.workPath : wt.path;
			this.worktreeRepos.add(baseCwd);
			record.invocation ??= {};
			record.invocation.isolation = "worktree";

			if (record.status !== "running") {
				this.chargePool(record.chargedPool, -1);
				this.detachParentAbort(record);
				await this.cleanupRecordWorktree(pi, baseCwd, record, options.description, customCwd, "result");
				this.drainQueue();
				return;
			}
		}

		safeCall(() => this.onStart?.(record));

		this.inFlightRuns.add(id);
		const promise = runAgent(ctx, type, prompt, {
			pi,
			model: options.model,
			maxTurns: options.maxTurns,
			isolated: options.isolated,
			inheritContext: options.inheritContext,
			thinkingLevel: options.thinkingLevel,
			serviceTier: getAgentConfig(type)?.serviceTier ?? options.serviceTier,
			structuredOutput: options.structuredOutput,
			resumeSessionFile: options.resumeSessionFile,
			keepSessionModel: options.keepSessionModel,
			linkData: options.linkData,
			cwd: worktreeCwd ?? customCwd,
			worktreeBase: worktreeCwd ? baseCwd : undefined,
			configCwd: options.configCwd ?? (customCwd !== undefined ? ctx.cwd : undefined),
			...this.buildSharedRunOpts(id, record, record.abortController!.signal),
			...this.buildRunCallbacks(record, options),
			onSessionCreated: (session) => {
				this.attachSession(record, session, options, () => {
					if (record.serviceTier && !modelSupportsServiceTier(session.model)) record.serviceTier = undefined;
					record.invocation = {
						...record.invocation,
						modelId: record.model ?? record.invocation?.modelId,
						thinking: record.thinking,
						serviceTier: record.serviceTier,
						maxTurns: normalizeMaxTurns(record.maxTurns),
						runInBackground: record.isBackground,
						isolation: record.worktree ? "worktree" : undefined,
						isolated: getAgentConfig(type)?.isolated ?? options.isolated ?? false,
						inheritContext: options.inheritContext ?? false,
					};
				});
			},
		})
			.then(async ({ responseText, session, aborted, steered, failure, structuredJson, structuredRetried }) => {
				this.settleOutcome(record, { text: responseText, failure, aborted, steered });
				record.structuredJson = structuredJson;
				record.structuredRetried = structuredRetried;
				record.session = session;
				record.sessionId = session.sessionId;
				this.teardownRunIO(record);
				await this.cleanupRecordWorktree(pi, baseCwd, record, options.description, customCwd, "result", options.onBeforeWorktreeCleanup);
				this.finalizeRunLifecycle(id, record);
				this.settleRun(record, true);
				return responseText;
			})
			.catch(async (err) => {
				if (record.status !== "stopped") record.status = "error";
				record.error = errorMessage(err);
				record.activeTools = [];
				record.completedAt ??= Date.now();
				this.teardownRunIO(record);
				await this.cleanupRecordWorktree(pi, baseCwd, record, options.description, customCwd, "error");
				this.finalizeRunLifecycle(id, record);
				this.settleRun(record, false);
				return "";
			});

		record.promise = promise;
		options.onSpawned?.(id);
	}

	private settleRun(record: AgentRecord, guardCallback: boolean): void {
		if (!record.isBackground) record.resultConsumed = true;
		record.blocking = false;
		const pool = record.chargedPool;
		this.chargePool(pool, -1);
		this.notifyActiveCountChange();

		if (guardCallback) safeCall(() => this.onComplete?.(record));
		else this.onComplete?.(record);

		if (record.isBackground || pool !== undefined) this.drainQueue();
	}

	private abortOwnedChildren(parentId: string): void {
		for (const [id, record] of this.agents) {
			if (record.parentAgentId === parentId) this.abort(id);
		}
	}

	private drainQueue() {
		for (;;) {
			const i = this.queue.findIndex((e) => this.poolHasRoom(e.pool));
			if (i === -1) return;
			const [next] = this.queue.splice(i, 1);
			const record = this.agents.get(next.id);
			if (record?.status !== "queued") {
				next.release();
				continue;
			}
			void next.start().then(
				() => next.release(),
				() => next.release(),
			);
		}
	}

	private dequeue(pred: (entry: { id: string; pool: Pool }) => boolean): void {
		const kept: typeof this.queue = [];
		for (const entry of this.queue) {
			if (pred(entry)) entry.release();
			else kept.push(entry);
		}
		this.queue = kept;
	}

	/** Spawn an agent and wait for completion (charged to the foreground pool). */
	async spawnAndWait(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		type: SubagentType,
		prompt: string,
		options: Omit<SpawnOptions, "isBackground">,
		onSpawned?: (id: string) => void,
	): Promise<{ id: string; record: AgentRecord }> {
		const id = this.spawn(pi, ctx, type, prompt, { ...options, isBackground: false, blocking: true, onSpawned });
		const record = this.agents.get(id)!;

		if (record.status === "queued") await record.startGate;
		await this.awaitStartup(id);
		if (record.promise) await record.promise;

		if (record.promise === undefined && record.status === "error") {
			throw new Error(record.error ?? "Agent failed to start");
		}
		return { id, record };
	}

	/** Move a live blocking top-level run to the background pool without restarting it. */
	sendToBackground(id: string): boolean {
		const record = this.agents.get(id);
		if (record?.owner || !record?.blocking || !isTopLevelAgent(record) || record.status !== "running" || !record.promise) {
			return false;
		}
		this.detachParentAbort(record);
		this.chargePool(record.chargedPool, -1);
		record.chargedPool = "background";
		this.chargePool(record.chargedPool, 1);
		record.blocking = false;
		record.isBackground = true;
		record.resultConsumed = false;
		this.drainQueue();
		return true;
	}

	/** Whether `recordOrId` can be resumed (live session or reopenable persisted sessionFile). */
	canResume(recordOrId: AgentRecord | string | undefined): boolean {
		const record = typeof recordOrId === "string" ? this.agents.get(recordOrId) : recordOrId;
		if (!record || record.owner) return false;
		if (record.session) return true;
		return Boolean(record.sessionFile && existsSync(record.sessionFile) && !worktreeLost(record) && this.reopenContexts.has(record.id));
	}

	private runResumePrompt(id: string, record: AgentRecord, prompt: string, abortController: AbortController, options?: ResumeOptions) {
		return record.session
			? resumeAgent(record.session, prompt, {
					type: record.type,
					maxTurns: options?.maxTurns ?? record.maxTurns ?? record.invocation?.maxTurns,
					...this.buildRunCallbacks(record, options),
					signal: abortController.signal,
				})
			: this.runReopenedResume(id, record, prompt, abortController, options);
	}

	/** Resume an existing agent session with a new prompt. */
	async resume(id: string, prompt: string, signal?: AbortSignal, options?: ResumeOptions): Promise<AgentRecord | undefined> {
		const record = this.agents.get(id);
		if (!record || !this.canResume(record) || isActiveStatus(record.status)) return undefined;

		record.executionId = randomUUID();
		record.turnCount = 0;
		record.activeTools = [];
		record.responseText = "";

		if (options?.isBackground) {
			record.isBackground = true;
			record.resultConsumed = false;
			record.result = undefined;
			record.error = undefined;
			record.completedAt = undefined;
			record.status = "queued";

			if (!this.armQueuedAbort(id, signal)) return record;
			const start = () => this.startResume(id, record, prompt, signal, options);
			if (occupiesPoolSlot(record) && !this.poolHasRoom("background")) {
				this.queue.push({
					id,
					pool: "background",
					start: async () => {
						try {
							start();
						} catch (err) {
							record.status = "error";
							record.error = errorMessage(err);
							record.completedAt = Date.now();
							this.notifyActiveCountChange();
							this.onComplete?.(record);
						}
					},
					release: () => {},
				});
				this.notifyActiveCountChange();
			} else {
				start();
			}
			return record;
		}

		record.status = "running";
		this.notifyActiveCountChange();
		record.startedAt = Date.now();
		record.completedAt = undefined;
		record.result = undefined;
		record.error = undefined;
		record.runToolUses = 0;
		safeCall(() => this.onStart?.(record));

		const abortController = new AbortController();
		record.abortController = abortController;
		this.armParentAbort(record, signal);
		if (signal?.aborted) this.abort(id);

		this.inFlightRuns.add(id);
		try {
			this.settleOutcome(record, await this.runResumePrompt(id, record, prompt, abortController, options));
		} catch (err) {
			this.failResume(record, err);
		}
		this.teardownRunIO(record);
		this.finalizeRunLifecycle(id, record);
		this.notifyActiveCountChange();
		record.resultConsumed = true;
		safeCall(() => this.onComplete?.(record));
		return record;
	}

	private settleOutcome(record: AgentRecord, { text, failure, aborted, steered }: Awaited<ReturnType<typeof resumeAgent>>): void {
		if (record.status !== "stopped") {
			if (aborted) record.status = "aborted";
			else if (failure) {
				record.status = "error";
				record.error = failure;
			} else record.status = steered ? "steered" : "completed";
		}
		record.result = text;
		record.responseText = text;
		record.activeTools = [];
		record.completedAt ??= Date.now();
		this.onUpdate?.(record);
	}

	private failResume(record: AgentRecord, err: unknown): void {
		if (record.status !== "stopped") {
			record.status = "error";
			record.error = errorMessage(err);
		}
		record.activeTools = [];
		record.completedAt ??= Date.now();
		this.onUpdate?.(record);
	}

	private async runReopenedResume(
		id: string,
		record: AgentRecord,
		prompt: string,
		abortController: AbortController,
		options?: ResumeOptions,
	): Promise<Awaited<ReturnType<typeof resumeAgent>>> {
		const reopenCtx = this.reopenContexts.get(id);
		const sessionFile = record.sessionFile;
		if (!reopenCtx || !sessionFile || !existsSync(sessionFile) || worktreeLost(record)) {
			throw new Error(
				sessionFile && !existsSync(sessionFile)
					? "Cannot resume agent — its session is gone."
					: worktreeLost(record)
						? "Cannot resume agent — its worktree no longer exists."
						: "Cannot resume agent — no saved session available.",
			);
		}
		const res = await runAgent(reopenCtx.ctx, record.type, prompt, {
			pi: reopenCtx.pi,
			resumeSessionFile: sessionFile,
			keepSessionModel: true,
			maxTurns: options?.maxTurns ?? record.maxTurns ?? record.invocation?.maxTurns,
			isolated: reopenCtx.isolated,
			serviceTier: getAgentConfig(record.type)?.serviceTier ?? record.serviceTier ?? reopenCtx.serviceTier,
			cwd: reopenCtx.customCwd,
			configCwd: reopenCtx.configCwd ?? (reopenCtx.customCwd !== undefined ? reopenCtx.ctx.cwd : undefined),
			...this.buildSharedRunOpts(id, record, abortController.signal),
			...this.buildRunCallbacks(record, options),
			onSessionCreated: (session) => this.attachSession(record, session, options),
		});
		record.session = res.session ?? record.session;
		if (res.session?.sessionId) record.sessionId = res.session.sessionId;
		return { text: res.responseText, failure: res.failure, aborted: res.aborted, steered: res.steered };
	}

	private buildRunCallbacks(
		record: AgentRecord,
		options?: {
			onToolActivity?: (activity: ToolActivity) => void;
			onTurnEnd?: (turnCount: number) => void;
			onTextDelta?: (delta: string, fullText: string) => void;
			onAssistantUsage?: (usage: LifetimeUsage) => void;
			onCompaction?: (info: CompactionInfo) => void;
		},
	) {
		return {
			onToolActivity: (activity: ToolActivity) => {
				if (activity.type === "start") {
					record.activeTools.push(activity.toolName);
				} else {
					const index = record.activeTools.indexOf(activity.toolName);
					if (index >= 0) record.activeTools.splice(index, 1);
					record.toolUses++;
					record.runToolUses = (record.runToolUses ?? 0) + 1;
				}
				options?.onToolActivity?.(activity);
				this.onUpdate?.(record);
			},
			onTurnEnd: (turnCount: number) => {
				record.turnCount = turnCount;
				options?.onTurnEnd?.(turnCount);
				this.onUpdate?.(record);
			},
			onTextDelta: (delta: string, fullText: string) => {
				record.responseText = fullText;
				options?.onTextDelta?.(delta, fullText);
			},
			onAssistantUsage: (usage: LifetimeUsage) => {
				addUsage(record.lifetimeUsage, usage);
				addUsage(record.ownUsage, usage);
				this.onUsage?.(record, usage);
				options?.onAssistantUsage?.(usage);
				this.onUpdate?.(record);
			},
			onCompaction: (info: CompactionInfo) => {
				record.compactionCount++;
				this.onCompact?.(record, info);
				options?.onCompaction?.(info);
			},
		};
	}

	private attachSession(
		record: AgentRecord,
		session: AgentSession,
		options?: { onSessionCreated?: (session: AgentSession) => void },
		extra?: () => void,
	): void {
		record.session = session;
		record.sessionFile = session.sessionManager?.getSessionFile?.() ?? record.sessionFile;
		if (session.model) {
			record.invocation ??= {};
			const requested = record.invocation.requestedThinking ?? record.invocation.thinking;
			Object.assign(record.invocation, describeModel(session.model));
			if (session.thinkingLevel) {
				record.invocation.thinking = session.thinkingLevel;
				if (requested && requested !== session.thinkingLevel) {
					record.invocation.requestedThinking = requested;
				}
			}
		}
		record.sessionId = session.sessionId;
		record.model = session.model ? `${session.model.provider}/${session.model.id}` : record.model;
		record.thinking = session.thinkingLevel ?? record.thinking ?? record.invocation?.thinking;
		extra?.();
		if (record.pendingSteers?.length) {
			for (const msg of record.pendingSteers) session.steer(msg).catch(() => {});
			record.pendingSteers = undefined;
		}
		options?.onSessionCreated?.(session);
		this.onUpdate?.(record);
	}

	private releaseCompletedSession(record: AgentRecord, force = false): void {
		const session = record.session;
		if (!session || record.retain) return;
		const sessionFile = session.sessionManager?.getSessionFile?.() ?? record.sessionFile;
		if (!sessionFile && !force) return;
		if (sessionFile) record.sessionFile = sessionFile;
		record.contextPercent = getSessionContextPercent(session) ?? record.contextPercent;
		if (Array.isArray(session.messages)) record.messageCount = session.messages.length;
		record.session = undefined;
		this.scheduleSessionShutdown(session);
	}

	private scheduleSessionShutdown(session: AgentSession): Promise<void> {
		if (!session || typeof session !== "object") return Promise.resolve();
		const existing = this.sessionShutdowns.get(session);
		if (existing) return existing;
		const p = shutdownChildSession(session).finally(() => {
			this.pendingShutdowns.delete(p);
		});
		this.sessionShutdowns.set(session, p);
		this.pendingShutdowns.add(p);
		return p;
	}

	private startResume(id: string, record: AgentRecord, prompt: string, parentSignal: AbortSignal | undefined, options: ResumeOptions) {
		if (!this.canResume(record)) {
			record.status = "error";
			record.error =
				record.sessionFile && !existsSync(record.sessionFile)
					? "Cannot resume agent — its session is gone."
					: "Cannot resume agent — no active session.";
			record.completedAt = Date.now();
			safeCall(() => this.onComplete?.(record));
			return;
		}

		record.status = "running";
		record.startedAt = Date.now();
		record.runToolUses = 0;
		if (occupiesPoolSlot(record)) this.runningBackground++;
		this.notifyActiveCountChange();
		safeCall(() => this.onStart?.(record));

		const abortController = new AbortController();
		record.abortController = abortController;
		this.armParentAbort(record, parentSignal);
		if (parentSignal?.aborted) this.abort(id);
		safeCall(() => options.onStarted?.());

		const settle = () => {
			this.teardownRunIO(record);
			this.finalizeRunLifecycle(id, record);
			if (occupiesPoolSlot(record)) this.runningBackground--;
			this.notifyActiveCountChange();
			safeCall(() => this.onComplete?.(record));
			this.drainQueue();
		};

		this.inFlightRuns.add(id);
		record.promise = this.runResumePrompt(id, record, prompt, abortController, options)
			.then((outcome) => {
				this.settleOutcome(record, outcome);
				settle();
				return outcome.text;
			})
			.catch((err) => {
				this.failResume(record, err);
				settle();
				return "";
			});
	}

	/** Deliver or queue a steering message for an active top-level agent. */
	steer(id: string, message: string): boolean {
		const record = this.agents.get(id);
		if (!record || record.owner || !isActiveStatus(record.status)) return false;
		if (record.session) {
			record.session.steer(message).catch(() => {});
		} else {
			record.pendingSteers ??= [];
			record.pendingSteers.push(message);
		}
		this.onSteered?.(record, message);
		return true;
	}

	getRecord(id: string): AgentRecord | undefined {
		return this.agents.get(id);
	}

	private takenHandles(): Set<string> {
		const taken = new Set<string>();
		for (const record of this.agents.values()) {
			if (record.handle) taken.add(record.handle);
			if (record.alias) taken.add(record.alias);
		}
		for (const entry of this.tombstones.values()) {
			taken.add(entry.handle);
			if (entry.alias) taken.add(entry.alias);
		}
		return taken;
	}

	private reclaimable(name: string | undefined, id: string | undefined): string | undefined {
		if (name === undefined) return undefined;
		for (const record of this.agents.values()) {
			if (record.handle === name || record.alias === name) return undefined;
		}
		if (id !== undefined) {
			for (const entry of this.tombstones.values()) {
				if (entry.id !== id && (entry.handle === name || entry.alias === name)) return undefined;
			}
		}
		return name;
	}

	/** Resolve `@name` case-insensitively across live top-level records (preferring active/newest), exact ID, then tombstones. */
	resolveMention(name: string): MentionResolution | undefined {
		const wanted = name.toLowerCase();
		let fallback: AgentRecord | undefined;
		for (const record of this.agents.values()) {
			if (record.owner || !isTopLevelAgent(record)) continue;
			if (record.handle?.toLowerCase() !== wanted && record.alias?.toLowerCase() !== wanted) continue;
			if (isActiveStatus(record.status)) return { kind: "live", record };
			if (!fallback || record.startedAt > fallback.startedAt) fallback = record;
		}
		if (fallback) return { kind: "live", record: fallback };
		const byId = this.agents.get(name);
		if (byId && !byId.owner && isTopLevelAgent(byId)) return { kind: "live", record: byId };
		for (const entry of this.tombstones.values()) {
			if (entry.handle.toLowerCase() === wanted || entry.alias?.toLowerCase() === wanted || entry.id === name) {
				return { kind: "tombstone", entry };
			}
		}
		return undefined;
	}

	dropTombstone(handle: string): void {
		this.tombstones.delete(handle);
	}

	listTombstones(): AgentTombstone[] {
		return [...this.tombstones.values()].sort((a, b) => b.completedAt - a.completedAt);
	}

	listAgents(): AgentRecord[] {
		return [...this.agents.values()].sort((a, b) => b.startedAt - a.startedAt);
	}

	abort(id: string): boolean {
		return this.abortRecord(id, false);
	}

	/** Recursively abort `id` and all descendants bottom-up, returning aborted IDs top-down. */
	abortSubtree(id: string): string[] {
		const depthCache = new Map<string, number>();

		const depthUnderTarget = (recordId: string): number | undefined => {
			if (recordId === id) return 0;
			const cached = depthCache.get(recordId);
			if (cached !== undefined) return cached >= 0 ? cached : undefined;
			const visited = new Set<string>([recordId]);
			const chain: string[] = [recordId];
			let current = this.agents.get(recordId)?.parentAgentId;
			let baseDepth: number | undefined;

			while (current !== undefined) {
				if (current === id) {
					baseDepth = 0;
					break;
				}
				const known = depthCache.get(current);
				if (known !== undefined) {
					baseDepth = known >= 0 ? known : undefined;
					break;
				}
				if (visited.has(current)) break;
				visited.add(current);
				chain.push(current);
				current = this.agents.get(current)?.parentAgentId;
			}

			if (baseDepth === undefined) {
				for (const nodeId of chain) depthCache.set(nodeId, -1);
				return undefined;
			}
			for (let i = chain.length - 1; i >= 0; i--) {
				depthCache.set(chain[i]!, baseDepth + (chain.length - i));
			}
			return depthCache.get(recordId);
		};

		const subtree: Array<{ id: string; depth: number }> = [];
		for (const recordId of this.agents.keys()) {
			const depth = depthUnderTarget(recordId);
			if (depth !== undefined) subtree.push({ id: recordId, depth });
		}

		subtree.sort((a, b) => b.depth - a.depth);
		const aborted = new Set<string>();
		for (const node of subtree) {
			if (this.abortRecord(node.id, true)) aborted.add(node.id);
		}
		if (aborted.size === 0) return [];
		return subtree
			.filter((node) => aborted.has(node.id))
			.sort((a, b) => a.depth - b.depth)
			.map((node) => node.id);
	}

	/** Clear retention on a top-level agent so its session and record can be reclaimed. */
	release(id: string): boolean {
		const record = this.agents.get(id);
		if (!record || record.owner || !isTopLevelAgent(record)) return false;
		record.retain = false;
		if (!isActiveStatus(record.status) && !this.inFlightRuns.has(id)) {
			this.releasedIds.delete(id);
			this.releaseCompletedSession(record, true);
		} else {
			this.releasedIds.add(id);
		}
		return true;
	}

	private abortRecord(id: string, allowOwned: boolean): boolean {
		const record = this.agents.get(id);
		if (!record || (record.owner && !allowOwned)) return false;

		if (record.status === "queued") {
			this.dequeue((q) => q.id === id);
			record.status = "stopped";
			record.completedAt = Date.now();
			record.resultConsumed = true;
			this.notifyActiveCountChange();
			safeCall(() => this.onComplete?.(record));
			return true;
		}

		if (record.status !== "running") return false;
		record.abortController?.abort();
		record.status = "stopped";
		record.completedAt = Date.now();
		this.notifyActiveCountChange();
		return true;
	}

	private removeRecord(id: string, record: AgentRecord): void {
		this.tombstone(record);
		const session = record.session;
		record.session = undefined;
		this.agents.delete(id);
		this.reopenContexts.delete(id);
		this.inFlightRuns.delete(id);
		this.releasedIds.delete(id);
		this.startups.delete(id);
		if (session) this.scheduleSessionShutdown(session);
	}

	private tombstone(record: AgentRecord): void {
		if (record.owner || !isTopLevelAgent(record) || !record.handle || !record.sessionFile) return;
		this.tombstones.set(record.handle, {
			handle: record.handle,
			alias: record.alias,
			id: record.id,
			type: record.type,
			description: record.description,
			sessionFile: record.sessionFile,
			completedAt: record.completedAt ?? Date.now(),
			worktreeLost: worktreeLost(record) || undefined,
		});
		while (this.tombstones.size > MAX_TOMBSTONES) {
			const oldest = [...this.tombstones.values()].reduce((a, b) => (a.completedAt <= b.completedAt ? a : b));
			this.tombstones.delete(oldest.handle);
		}
	}

	private cleanup() {
		const cutoff = Date.now() - 10 * 60_000;
		for (const [id, record] of this.agents) {
			if (isActiveStatus(record.status) || record.retain || (record.completedAt ?? 0) >= cutoff) continue;
			this.removeRecord(id, record);
		}
	}

	/** Remove completed/stopped/errored records immediately (sparing unconsumed ones when requested) and reset tombstones. */
	clearCompleted(skipUnconsumed = false): void {
		for (const [id, record] of this.agents) {
			if (isActiveStatus(record.status) || (skipUnconsumed && !record.resultConsumed)) continue;
			this.removeRecord(id, record);
		}
		for (const [id, record] of this.agents) {
			if (isActiveStatus(record.status) || record.parentAgentId === undefined || this.agents.has(record.parentAgentId)) continue;
			this.removeRecord(id, record);
		}
		this.tombstones.clear();
	}

	/** Number of running or queued subagents across all nesting depths. */
	runningCountAllDepths(): number {
		let count = 0;
		for (const record of this.agents.values()) {
			if (isActiveStatus(record.status)) count++;
		}
		return count;
	}

	hasRunning(): boolean {
		return this.runningCountAllDepths() > 0;
	}

	abortAll(): number {
		let count = 0;
		for (const queued of this.queue) {
			const record = this.agents.get(queued.id);
			if (record) {
				record.status = "stopped";
				record.completedAt = Date.now();
				count++;
			}
		}
		this.dequeue(() => true);
		for (const record of this.agents.values()) {
			if (record.status === "running") {
				record.abortController?.abort();
				record.status = "stopped";
				record.completedAt = Date.now();
				count++;
			}
		}
		if (count > 0) this.notifyActiveCountChange();
		return count;
	}

	async waitForAll(): Promise<void> {
		for (;;) {
			this.drainQueue();
			const pending: Promise<unknown>[] = [];
			for (const record of this.agents.values()) {
				if (!isActiveStatus(record.status)) continue;
				const startup = this.startups.get(record.id);
				if (startup) pending.push(startup);
				if (record.promise) pending.push(record.promise);
			}
			if (pending.length === 0) break;
			await Promise.allSettled(pending);
		}
	}

	async dispose(pi?: ExtensionAPI, cwd?: string): Promise<void> {
		clearInterval(this.cleanupInterval);
		const sessions = [...this.agents.values()].map((record) => record.session);
		this.abortAll();
		this.agents.clear();
		this.reopenContexts.clear();
		this.startups.clear();
		this.inFlightRuns.clear();
		this.releasedIds.clear();
		for (const session of sessions) {
			if (session) this.scheduleSessionShutdown(session);
		}
		if (pi) {
			const prune = (repo: string) => {
				pruneWorktrees(pi, repo).catch(() => {});
			};
			prune(cwd ?? resolve("."));
			for (const repo of this.worktreeRepos) prune(repo);
		}
		while (this.pendingShutdowns.size > 0) {
			await Promise.all([...this.pendingShutdowns]);
		}
	}
}
