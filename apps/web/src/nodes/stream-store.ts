import type { AgentContextUsage, AgentTelemetrySnapshot, OrchestrationStateSnapshot } from "./contract";

export interface StreamingMessageState {
	messageId: string;
	contentIndex: number;
	kind: string;
	text: string;
	thinking: string;
}

export interface StreamingBashState {
	id: string;
	toolCallId?: string;
	command?: string;
	stdout: string;
	stderr: string;
}

export interface AgentStreamSnapshot {
	readonly streamingMessages: readonly StreamingMessageState[];
	readonly bashExecutions: readonly StreamingBashState[];
	readonly telemetry?: AgentTelemetrySnapshot;
	readonly contextUsage?: AgentContextUsage;
	readonly subagentsTelemetry?: Record<string, unknown>;
	readonly herderRuns: Readonly<Record<string, Record<string, unknown>>>;
	readonly councils?: Readonly<Record<string, Record<string, unknown>>>;
	readonly swarmBoard?: Record<string, unknown>;
	readonly orchestrationState?: OrchestrationStateSnapshot;
	readonly processes: readonly Record<string, unknown>[];
	/** True once `setProcesses` has delivered an authoritative `processes_state` (including empty `[]`). */
	readonly hasProcesses: boolean;
	/** Maps persisted `entry.id` -> live `messageId` or optimistic prompt id for zero-flicker DOM handoff. */
	readonly handoffKeys: ReadonlyMap<string, string>;
}

const EMPTY_MESSAGES: readonly StreamingMessageState[] = Object.freeze([]);
const EMPTY_BASH: readonly StreamingBashState[] = Object.freeze([]);
const EMPTY_HERDER: Readonly<Record<string, Record<string, unknown>>> = Object.freeze({});
const EMPTY_PROCESSES: readonly Record<string, unknown>[] = Object.freeze([]);
const EMPTY_HANDOFF_KEYS: ReadonlyMap<string, string> = new Map<string, string>();

/** Referentially stable empty snapshot returned whenever an `(node, agentId)` has no stream state. */
export const EMPTY_AGENT_STREAM_SNAPSHOT: AgentStreamSnapshot = Object.freeze({
	streamingMessages: EMPTY_MESSAGES,
	bashExecutions: EMPTY_BASH,
	herderRuns: EMPTY_HERDER,
	processes: EMPTY_PROCESSES,
	hasProcesses: false,
	handoffKeys: EMPTY_HANDOFF_KEYS,
});

const MAX_HANDOFF_KEYS = 256;
const FALLBACK_FRAME_MS = 16;

interface StreamingMessageAccumulator {
	messageId: string;
	contentIndex: number;
	kind: string;
	textChunks: string[];
	thinkingChunks: string[];
	materialized: StreamingMessageState | null;
}

interface StreamingBashAccumulator {
	id: string;
	toolCallId?: string;
	command?: string;
	stdoutChunks: string[];
	stderrChunks: string[];
	materialized: StreamingBashState | null;
}

interface AgentStreamBucket {
	readonly node: string;
	readonly agentId: string;
	messageOrder: StreamingMessageAccumulator[];
	messageById: Map<string, StreamingMessageAccumulator>;
	bashOrder: StreamingBashAccumulator[];
	bashById: Map<string, StreamingBashAccumulator>;
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: AgentContextUsage;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns: Record<string, Record<string, unknown>>;
	councils?: Record<string, Record<string, unknown>>;
	swarmBoard?: Record<string, unknown>;
	orchestrationState?: OrchestrationStateSnapshot;
	processes: Record<string, unknown>[];
	hasProcesses: boolean;
	handoffKeys: Map<string, string>;
	lastClearedMessageId?: string;
	messagesDirty: boolean;
	bashDirty: boolean;
	metaDirty: boolean;
	snapshot: AgentStreamSnapshot;
}

function streamKey(node: string, agentId: string): string {
	return `${node}\0${agentId}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function joinChunks(chunks: string[]): string {
	if (chunks.length === 0) return "";
	if (chunks.length === 1) return chunks[0]!;
	const joined = chunks.join("");
	chunks.length = 1;
	chunks[0] = joined;
	return joined;
}

function materializeMessage(acc: StreamingMessageAccumulator): StreamingMessageState {
	if (acc.materialized !== null) return acc.materialized;
	const text = joinChunks(acc.textChunks);
	const thinking = joinChunks(acc.thinkingChunks);
	acc.materialized = Object.freeze({
		messageId: acc.messageId,
		contentIndex: acc.contentIndex,
		kind: acc.kind,
		text,
		thinking,
	});
	return acc.materialized;
}

function materializeBash(acc: StreamingBashAccumulator): StreamingBashState {
	if (acc.materialized !== null) return acc.materialized;
	const stdout = joinChunks(acc.stdoutChunks);
	const stderr = joinChunks(acc.stderrChunks);
	acc.materialized = Object.freeze({
		id: acc.id,
		...(acc.toolCallId !== undefined ? { toolCallId: acc.toolCallId } : {}),
		...(acc.command !== undefined ? { command: acc.command } : {}),
		stdout,
		stderr,
	});
	return acc.materialized;
}

function contextUsageEqual(a: AgentContextUsage | undefined, b: AgentContextUsage | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.tokens === b.tokens && a.contextWindow === b.contextWindow && a.percent === b.percent;
}

function deepValueEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepValueEqual(a[i], b[i])) return false;
		}
		return true;
	}
	const recA = a as Record<string, unknown>;
	const recB = b as Record<string, unknown>;
	const keysA = Object.keys(recA);
	const keysB = Object.keys(recB);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (!Object.hasOwn(recB, key)) return false;
		if (!deepValueEqual(recA[key], recB[key])) return false;
	}
	return true;
}

function createBucket(node: string, agentId: string): AgentStreamBucket {
	return {
		node,
		agentId,
		messageOrder: [],
		messageById: new Map(),
		bashOrder: [],
		bashById: new Map(),
		herderRuns: {},
		processes: [],
		hasProcesses: false,
		handoffKeys: new Map(),
		messagesDirty: false,
		bashDirty: false,
		metaDirty: false,
		snapshot: EMPTY_AGENT_STREAM_SNAPSHOT,
	};
}

function rebuildSnapshot(bucket: AgentStreamBucket): AgentStreamSnapshot {
	const prev = bucket.snapshot;
	const streamingMessages = bucket.messagesDirty
		? bucket.messageOrder.length === 0
			? EMPTY_MESSAGES
			: Object.freeze(bucket.messageOrder.map(materializeMessage))
		: prev.streamingMessages;
	const bashExecutions = bucket.bashDirty
		? bucket.bashOrder.length === 0
			? EMPTY_BASH
			: Object.freeze(bucket.bashOrder.map(materializeBash))
		: prev.bashExecutions;
	const herderRuns = bucket.metaDirty
		? Object.keys(bucket.herderRuns).length === 0
			? EMPTY_HERDER
			: Object.freeze({ ...bucket.herderRuns })
		: prev.herderRuns;
	const councils = bucket.metaDirty ? (bucket.councils ? Object.freeze({ ...bucket.councils }) : undefined) : prev.councils;
	const processes = bucket.metaDirty
		? bucket.processes.length === 0
			? EMPTY_PROCESSES
			: Object.freeze([...bucket.processes])
		: prev.processes;
	const handoffKeys = bucket.metaDirty
		? bucket.handoffKeys.size === 0
			? EMPTY_HANDOFF_KEYS
			: new Map(bucket.handoffKeys)
		: prev.handoffKeys;

	bucket.messagesDirty = false;
	bucket.bashDirty = false;
	bucket.metaDirty = false;

	const next: AgentStreamSnapshot = Object.freeze({
		streamingMessages,
		bashExecutions,
		...(bucket.telemetry !== undefined ? { telemetry: bucket.telemetry } : {}),
		...(bucket.contextUsage !== undefined ? { contextUsage: bucket.contextUsage } : {}),
		...(bucket.subagentsTelemetry !== undefined ? { subagentsTelemetry: bucket.subagentsTelemetry } : {}),
		herderRuns,
		...(councils !== undefined ? { councils } : {}),
		...(bucket.swarmBoard !== undefined ? { swarmBoard: bucket.swarmBoard } : {}),
		...(bucket.orchestrationState !== undefined ? { orchestrationState: bucket.orchestrationState } : {}),
		processes,
		hasProcesses: bucket.hasProcesses,
		handoffKeys,
	});
	bucket.snapshot = next;
	return next;
}

export interface AgentMessageUpdateInput {
	messageId: string;
	contentIndex: number;
	kind: string;
	delta: string;
}

export interface AgentBashUpdateInput {
	id: string;
	toolCallId?: string;
	command?: string;
	delta: string;
	stream: "stdout" | "stderr";
}

export interface AgentStreamHandoffOptions {
	entryId?: string;
	clearsStreaming?: boolean;
	clearsBash?: boolean;
}

/**
 * Per-`(node, agentId)` high-frequency ephemeral stream store isolated from `NodesClient`'s root snapshot.
 * Accumulates text/thinking/bash deltas in O(1) chunk arrays and flushes at most 1 immutable snapshot per
 * `requestAnimationFrame` (with a 16ms `setTimeout` fallback for hidden tabs and non-rAF environments),
 * while supporting synchronous zero-flicker stream -> persisted `SessionEntry` handoffs.
 */
export class AgentStreamStore {
	#buckets = new Map<string, AgentStreamBucket>();
	#listeners = new Map<string, Set<() => void>>();
	#dirtyKeys = new Set<string>();
	#rafId: number | null = null;
	#timerId: ReturnType<typeof setTimeout> | null = null;
	#disposed = false;

	subscribe = (node: string, agentId: string, listener: () => void): (() => void) => {
		const key = streamKey(node, agentId);
		let set = this.#listeners.get(key);
		if (!set) {
			set = new Set();
			this.#listeners.set(key, set);
		}
		set.add(listener);
		return () => {
			const current = this.#listeners.get(key);
			if (!current) return;
			current.delete(listener);
			if (current.size === 0) {
				this.#listeners.delete(key);
			}
		};
	};

	getSnapshot = (node: string, agentId: string): AgentStreamSnapshot => {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		return bucket ? bucket.snapshot : EMPTY_AGENT_STREAM_SNAPSHOT;
	};

	appendMessageUpdate(node: string, agentId: string, update: AgentMessageUpdateInput): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		const isThinking = update.kind === "thinking" || update.kind === "thinking_delta";
		bucket.lastClearedMessageId = undefined;

		let acc = bucket.messageById.get(update.messageId);
		if (acc) {
			acc.contentIndex = update.contentIndex;
			acc.kind = update.kind;
			if (update.delta.length > 0) {
				if (isThinking) acc.thinkingChunks.push(update.delta);
				else acc.textChunks.push(update.delta);
			}
			acc.materialized = null;
		} else {
			acc = {
				messageId: update.messageId,
				contentIndex: update.contentIndex,
				kind: update.kind,
				textChunks: !isThinking && update.delta.length > 0 ? [update.delta] : [],
				thinkingChunks: isThinking && update.delta.length > 0 ? [update.delta] : [],
				materialized: null,
			};
			bucket.messageById.set(update.messageId, acc);
			bucket.messageOrder.push(acc);
		}

		bucket.messagesDirty = true;
		this.#markDirty(key);
	}

	appendBashUpdate(node: string, agentId: string, update: AgentBashUpdateInput): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);

		let acc = bucket.bashById.get(update.id);
		if (acc) {
			if (update.command !== undefined) acc.command = update.command;
			if (update.delta.length > 0) {
				if (update.stream === "stderr") acc.stderrChunks.push(update.delta);
				else acc.stdoutChunks.push(update.delta);
			}
			acc.materialized = null;
		} else {
			acc = {
				id: update.id,
				...(update.toolCallId !== undefined ? { toolCallId: update.toolCallId } : {}),
				...(update.command !== undefined ? { command: update.command } : {}),
				stdoutChunks: update.stream === "stdout" && update.delta.length > 0 ? [update.delta] : [],
				stderrChunks: update.stream === "stderr" && update.delta.length > 0 ? [update.delta] : [],
				materialized: null,
			};
			bucket.bashById.set(update.id, acc);
			bucket.bashOrder.push(acc);
		}

		bucket.bashDirty = true;
		this.#markDirty(key);
	}

	setTelemetry(
		node: string,
		agentId: string,
		telemetry: AgentTelemetrySnapshot | undefined,
		contextUsage: AgentContextUsage | undefined,
		options?: { sync?: boolean },
	): (() => void) | null {
		if (this.#disposed) return null;
		const key = streamKey(node, agentId);
		const existing = this.#buckets.get(key);
		if (!existing && telemetry === undefined && contextUsage === undefined) return null;

		const bucket = existing ?? this.#bucket(key, node, agentId);
		const sameTelemetry = deepValueEqual(bucket.telemetry, telemetry);
		const sameContext = contextUsageEqual(bucket.contextUsage, contextUsage);
		if (sameTelemetry && sameContext) return null;

		bucket.telemetry = telemetry;
		bucket.contextUsage = contextUsage;
		bucket.metaDirty = true;

		if (options?.sync) {
			this.#dirtyKeys.delete(key);
			this.#cancelScheduledIfClean();
			rebuildSnapshot(bucket);
			return () => this.#notify(key);
		}
		this.#markDirty(key);
		return null;
	}

	applySubagentsTelemetry(node: string, agentId: string, payload: Record<string, unknown>): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);

		const hasCollection =
			Array.isArray(payload.agents) ||
			Array.isArray(payload.nodes) ||
			Array.isArray(payload.children) ||
			Array.isArray(payload.items);
		const singleId =
			!hasCollection && typeof payload.id === "string"
				? payload.id
				: !hasCollection && typeof payload.agentId === "string"
					? payload.agentId
					: undefined;

		if (singleId) {
			const prevList = Array.isArray(bucket.subagentsTelemetry?.agents)
				? bucket.subagentsTelemetry.agents.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined)
				: [];
			const idx = prevList.findIndex((item) => item.id === singleId || item.agentId === singleId);
			const nextList = idx >= 0 ? prevList.map((item, i) => (i === idx ? { ...item, ...payload } : item)) : [...prevList, payload];
			bucket.subagentsTelemetry = { ...bucket.subagentsTelemetry, agents: nextList };
		} else {
			bucket.subagentsTelemetry = payload;
		}

		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	applyHerderRun(node: string, agentId: string, runId: string, payload: Record<string, unknown>): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		bucket.herderRuns = { ...bucket.herderRuns, [runId]: payload };
		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	applyCouncil(node: string, agentId: string, councilId: string, payload: Record<string, unknown>): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		bucket.councils = { ...(bucket.councils ?? {}), [councilId]: payload };
		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	applySwarmBoard(node: string, agentId: string, board: Record<string, unknown> | undefined): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		bucket.swarmBoard = board;
		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	applyOrchestrationState(
		node: string,
		agentId: string,
		snapshot: OrchestrationStateSnapshot | undefined,
		options?: { sync?: boolean },
	): (() => void) | null {
		if (this.#disposed) return null;
		const key = streamKey(node, agentId);
		const existing = this.#buckets.get(key);
		if (!existing && snapshot === undefined) return null;
		const bucket = existing ?? this.#bucket(key, node, agentId);
		if (deepValueEqual(bucket.orchestrationState, snapshot)) return null;
		bucket.orchestrationState = snapshot;
		bucket.metaDirty = true;
		if (options?.sync) {
			this.#dirtyKeys.delete(key);
			this.#cancelScheduledIfClean();
			rebuildSnapshot(bucket);
			return () => this.#notify(key);
		}
		this.#markDirty(key);
		return null;
	}

	setProcesses(node: string, agentId: string, processes: Record<string, unknown>[]): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		bucket.processes = processes;
		bucket.hasProcesses = true;
		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	/**
	 * Records a DOM handoff key mapping (`persistedEntryId -> liveMessageId | optimisticPromptId`) so
	 * live and persisted turns keep the exact same React key with zero remount or animation replay.
	 */
	recordHandoffKey(node: string, agentId: string, entryId: string, liveKey: string, options?: { sync?: boolean }): void {
		if (this.#disposed || !entryId || !liveKey) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key, node, agentId);
		if (bucket.handoffKeys.get(entryId) === liveKey) return;
		this.#setHandoffKey(bucket, entryId, liveKey);
		bucket.metaDirty = true;

		if (options?.sync ?? true) {
			this.#dirtyKeys.delete(key);
			this.#cancelScheduledIfClean();
			rebuildSnapshot(bucket);
			this.#notify(key);
		} else {
			this.#markDirty(key);
		}
	}

	/**
	 * Synchronously prepares a zero-flicker stream -> persisted handoff:
	 * cancels any pending rAF flush for `(node, agentId)`, records `handoffKeys.set(entryId, msg.messageId)`,
	 * clears streaming messages / bash executions as requested, and rebuilds the immutable snapshot in place.
	 * Returns a notifier closure to invoke right alongside `NodesClient`'s root emit in the same synchronous tick.
	 */
	prepareHandoffSync(node: string, agentId: string, options: AgentStreamHandoffOptions): (() => void) | null {
		if (this.#disposed) return null;
		const key = streamKey(node, agentId);
		const hadPendingFlush = this.#dirtyKeys.delete(key);
		this.#cancelScheduledIfClean();

		const bucket = this.#buckets.get(key);
		if (!bucket) return null;

		const clearsStreaming = Boolean(options.clearsStreaming);
		const clearsBash = Boolean(options.clearsBash);
		const activeMessageId = bucket.messageOrder[0]?.messageId ?? bucket.lastClearedMessageId;

		if (options.entryId && clearsStreaming && activeMessageId) {
			this.#setHandoffKey(bucket, options.entryId, activeMessageId);
			bucket.lastClearedMessageId = undefined;
			bucket.metaDirty = true;
		}

		if (clearsStreaming && bucket.messageOrder.length > 0) {
			if (!options.entryId) {
				bucket.lastClearedMessageId = bucket.messageOrder[0]?.messageId;
			}
			bucket.messageOrder = [];
			bucket.messageById.clear();
			bucket.messagesDirty = true;
		}

		if (clearsBash && bucket.bashOrder.length > 0) {
			bucket.bashOrder = [];
			bucket.bashById.clear();
			bucket.bashDirty = true;
		}

		if (hadPendingFlush || bucket.messagesDirty || bucket.bashDirty || bucket.metaDirty) {
			rebuildSnapshot(bucket);
			return () => this.#notify(key);
		}
		return null;
	}

	clearStreaming(node: string, agentId: string, options: { streaming?: boolean; bash?: boolean; sync?: boolean } = {}): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#buckets.get(key);
		if (!bucket) return;

		const clearMsgs = options.streaming ?? true;
		const clearBash = options.bash ?? true;
		let changed = false;

		if (clearMsgs) {
			bucket.lastClearedMessageId = undefined;
			if (bucket.messageOrder.length > 0) {
				bucket.messageOrder = [];
				bucket.messageById.clear();
				bucket.messagesDirty = true;
				changed = true;
			}
		}
		if (clearBash && bucket.bashOrder.length > 0) {
			bucket.bashOrder = [];
			bucket.bashById.clear();
			bucket.bashDirty = true;
			changed = true;
		}

		if (!changed) return;
		if (options.sync ?? true) {
			this.#dirtyKeys.delete(key);
			this.#cancelScheduledIfClean();
			rebuildSnapshot(bucket);
			this.#notify(key);
		} else {
			this.#markDirty(key);
		}
	}

	/** Synchronously materializes currently accumulated streaming messages without triggering a root emit. */
	peekStreamingMessages(node: string, agentId: string): StreamingMessageState[] {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		if (!bucket || bucket.messageOrder.length === 0) return [];
		return bucket.messageOrder.map((acc) => ({ ...materializeMessage(acc) }));
	}

	/** Synchronously materializes currently accumulated streaming bash outputs without triggering a root emit. */
	peekBashExecutions(node: string, agentId: string): StreamingBashState[] {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		if (!bucket || bucket.bashOrder.length === 0) return [];
		return bucket.bashOrder.map((acc) => ({ ...materializeBash(acc) }));
	}

	/** Synchronously reads the latest ephemeral descendant/process fields for structural snapshot coherence. */
	peekExtras(
		node: string,
		agentId: string,
	): {
		subagentsTelemetry?: Record<string, unknown>;
		herderRuns: Record<string, Record<string, unknown>>;
		councils?: Record<string, Record<string, unknown>>;
		swarmBoard?: Record<string, unknown>;
		orchestrationState?: OrchestrationStateSnapshot;
		processes: Record<string, unknown>[];
		hasProcesses: boolean;
	} {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		if (!bucket) {
			return { herderRuns: {}, processes: [], hasProcesses: false };
		}
		return {
			...(bucket.subagentsTelemetry !== undefined ? { subagentsTelemetry: bucket.subagentsTelemetry } : {}),
			herderRuns: { ...bucket.herderRuns },
			...(bucket.councils !== undefined ? { councils: { ...bucket.councils } } : {}),
			...(bucket.swarmBoard !== undefined ? { swarmBoard: bucket.swarmBoard } : {}),
			...(bucket.orchestrationState !== undefined ? { orchestrationState: bucket.orchestrationState } : {}),
			processes: [...bucket.processes],
			hasProcesses: bucket.hasProcesses,
		};
	}

	/** Deterministically flushes pending dirty snapshots synchronously (one agent or all dirty agents). */
	flushSync(node?: string, agentId?: string): void {
		if (this.#disposed) return;
		if (node !== undefined && agentId !== undefined) {
			const key = streamKey(node, agentId);
			if (!this.#dirtyKeys.delete(key)) return;
			this.#cancelScheduledIfClean();
			const bucket = this.#buckets.get(key);
			if (!bucket) return;
			if (bucket.messagesDirty || bucket.bashDirty || bucket.metaDirty) {
				rebuildSnapshot(bucket);
				this.#notify(key);
			}
			return;
		}
		this.#cancelTimers();
		this.#flushDirty();
	}

	deleteAgent(node: string, agentId: string): void {
		const key = streamKey(node, agentId);
		this.#dirtyKeys.delete(key);
		this.#cancelScheduledIfClean();
		if (this.#buckets.delete(key)) {
			this.#notify(key);
		}
	}

	clearNode(node: string): void {
		const prefix = `${node}\0`;
		const removedKeys: string[] = [];
		for (const key of this.#buckets.keys()) {
			if (key.startsWith(prefix)) {
				this.#buckets.delete(key);
				this.#dirtyKeys.delete(key);
				removedKeys.push(key);
			}
		}
		this.#cancelScheduledIfClean();
		for (const key of removedKeys) {
			this.#notify(key);
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#cancelTimers();
		this.#dirtyKeys.clear();
		this.#buckets.clear();
		this.#listeners.clear();
	}

	#bucket(key: string, node: string, agentId: string): AgentStreamBucket {
		let bucket = this.#buckets.get(key);
		if (!bucket) {
			bucket = createBucket(node, agentId);
			this.#buckets.set(key, bucket);
		}
		return bucket;
	}

	#setHandoffKey(bucket: AgentStreamBucket, entryId: string, liveKey: string): void {
		if (bucket.handoffKeys.has(entryId)) {
			bucket.handoffKeys.delete(entryId);
		}
		bucket.handoffKeys.set(entryId, liveKey);
		while (bucket.handoffKeys.size > MAX_HANDOFF_KEYS) {
			const oldest = bucket.handoffKeys.keys().next().value;
			if (oldest === undefined) break;
			bucket.handoffKeys.delete(oldest);
		}
	}

	#markDirty(key: string): void {
		this.#dirtyKeys.add(key);
		this.#scheduleFlush();
	}

	#scheduleFlush(): void {
		if (this.#disposed || this.#rafId !== null || this.#timerId !== null) return;
		const useRaf =
			typeof requestAnimationFrame === "function" &&
			(typeof document === "undefined" || document.visibilityState !== "hidden");
		if (useRaf) {
			this.#rafId = requestAnimationFrame(() => {
				this.#rafId = null;
				this.#flushDirty();
			});
		} else {
			this.#timerId = setTimeout(() => {
				this.#timerId = null;
				this.#flushDirty();
			}, FALLBACK_FRAME_MS);
		}
	}

	#cancelScheduledIfClean(): void {
		if (this.#dirtyKeys.size === 0) {
			this.#cancelTimers();
		}
	}

	#cancelTimers(): void {
		if (this.#rafId !== null) {
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.#rafId);
			this.#rafId = null;
		}
		if (this.#timerId !== null) {
			clearTimeout(this.#timerId);
			this.#timerId = null;
		}
	}

	#flushDirty(): void {
		if (this.#disposed || this.#dirtyKeys.size === 0) return;
		const keys = [...this.#dirtyKeys];
		this.#dirtyKeys.clear();
		for (const key of keys) {
			const bucket = this.#buckets.get(key);
			if (!bucket) continue;
			if (bucket.messagesDirty || bucket.bashDirty || bucket.metaDirty) {
				rebuildSnapshot(bucket);
				this.#notify(key);
			}
		}
	}

	#notify(key: string): void {
		const listeners = this.#listeners.get(key);
		if (!listeners || listeners.size === 0) return;
		for (const listener of [...listeners]) {
			listener();
		}
	}
}
