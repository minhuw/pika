import type { AgentContextUsage, AgentTelemetrySnapshot, OrchestrationStateSnapshot } from "./contract";

export interface StreamingPendingTool {
	contentIndex: number;
	name?: string;
}

export interface StreamingMessageState {
	messageId: string;
	contentIndex: number;
	kind: string;
	text: string;
	thinking: string;
	pendingTools?: readonly StreamingPendingTool[];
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
	readonly orchestrationState?: OrchestrationStateSnapshot;
	readonly processes: readonly Record<string, unknown>[];
	/** True once `setProcesses` has delivered an authoritative `processes_state` (including `[]`). */
	readonly hasProcesses: boolean;
	/** Maps persisted `entry.id` -> live `messageId` or optimistic prompt id for zero-flicker DOM handoff. */
	readonly handoffKeys: ReadonlyMap<string, string>;
}

export interface AgentMessageUpdateInput {
	messageId: string;
	contentIndex: number;
	kind: string;
	delta: string;
	toolName?: string;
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

const EMPTY_MESSAGES: readonly StreamingMessageState[] = Object.freeze([]);
const EMPTY_BASH: readonly StreamingBashState[] = Object.freeze([]);
const EMPTY_PROCESSES: readonly Record<string, unknown>[] = Object.freeze([]);
const EMPTY_HANDOFF_KEYS: ReadonlyMap<string, string> = new Map();
const MAX_HANDOFF_KEYS = 256;
const FALLBACK_FRAME_MS = 16;

export const EMPTY_AGENT_STREAM_SNAPSHOT: AgentStreamSnapshot = Object.freeze({
	streamingMessages: EMPTY_MESSAGES,
	bashExecutions: EMPTY_BASH,
	processes: EMPTY_PROCESSES,
	hasProcesses: false,
	handoffKeys: EMPTY_HANDOFF_KEYS,
});

interface MessageAcc {
	messageId: string;
	contentIndex: number;
	kind: string;
	textChunks: string[];
	thinkingChunks: string[];
	pendingTools: Map<number, StreamingPendingTool>;
	materialized: StreamingMessageState | null;
}

interface BashAcc {
	id: string;
	toolCallId?: string;
	command?: string;
	stdoutChunks: string[];
	stderrChunks: string[];
	materialized: StreamingBashState | null;
}

interface AgentStreamBucket {
	messageOrder: MessageAcc[];
	messageById: Map<string, MessageAcc>;
	bashOrder: BashAcc[];
	bashById: Map<string, BashAcc>;
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: AgentContextUsage;
	telemetryLiveKey?: string;
	telemetryDirty: boolean;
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

const streamKey = (node: string, agentId: string): string => `${node}\0${agentId}`;

function joinChunks(chunks: string[]): string {
	if (chunks.length === 0) return "";
	if (chunks.length === 1) return chunks[0]!;
	const joined = chunks.join("");
	chunks.length = 1;
	chunks[0] = joined;
	return joined;
}

const materializeMessage = (acc: MessageAcc): StreamingMessageState =>
	(acc.materialized ??= Object.freeze({
		messageId: acc.messageId,
		contentIndex: acc.contentIndex,
		kind: acc.kind,
		text: joinChunks(acc.textChunks),
		thinking: joinChunks(acc.thinkingChunks),
		...(acc.pendingTools.size > 0 ? { pendingTools: Object.freeze([...acc.pendingTools.values()]) } : {}),
	}));

const materializeBash = (acc: BashAcc): StreamingBashState =>
	(acc.materialized ??= Object.freeze({
		id: acc.id,
		...(acc.toolCallId !== undefined ? { toolCallId: acc.toolCallId } : {}),
		...(acc.command !== undefined ? { command: acc.command } : {}),
		stdout: joinChunks(acc.stdoutChunks),
		stderr: joinChunks(acc.stderrChunks),
	}));

export function deepValueEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!deepValueEqual(a[i], b[i])) return false;
		return true;
	}
	const recA = a as Record<string, unknown>;
	const recB = b as Record<string, unknown>;
	const keysA = Object.keys(recA);
	if (keysA.length !== Object.keys(recB).length) return false;
	for (const key of keysA) if (!Object.hasOwn(recB, key) || !deepValueEqual(recA[key], recB[key])) return false;
	return true;
}

const telemetryLiveKeyOf = (telemetry: AgentTelemetrySnapshot | undefined): string | undefined =>
	telemetry === undefined ? undefined : JSON.stringify([telemetry.recent, telemetry.compactions, telemetry.models]);

const createBucket = (): AgentStreamBucket => ({
	messageOrder: [],
	messageById: new Map(),
	bashOrder: [],
	bashById: new Map(),
	processes: [],
	hasProcesses: false,
	handoffKeys: new Map(),
	telemetryDirty: false,
	messagesDirty: false,
	bashDirty: false,
	metaDirty: false,
	snapshot: EMPTY_AGENT_STREAM_SNAPSHOT,
});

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
	bucket.messagesDirty = bucket.bashDirty = bucket.metaDirty = false;
	return (bucket.snapshot = Object.freeze({
		streamingMessages,
		bashExecutions,
		...(bucket.telemetry !== undefined ? { telemetry: bucket.telemetry } : {}),
		...(bucket.contextUsage !== undefined ? { contextUsage: bucket.contextUsage } : {}),
		...(bucket.orchestrationState !== undefined ? { orchestrationState: bucket.orchestrationState } : {}),
		processes,
		hasProcesses: bucket.hasProcesses,
		handoffKeys,
	}));
}

/**
 * Per-`(node, agentId)` ephemeral stream store isolated from `NodesClient`'s root snapshot.
 * Buffers text/thinking/bash deltas in O(1) chunk arrays and flushes at most once per animation frame
 * (16ms fallback when hidden), while supporting synchronous zero-flicker handoffs.
 */
export class AgentStreamStore {
	#buckets = new Map<string, AgentStreamBucket>();
	#listeners = new Map<string, Set<() => void>>();
	#telemetryListeners = new Map<string, Set<() => void>>();
	#dirtyKeys = new Set<string>();
	#rafId: number | null = null;
	#timerId: ReturnType<typeof setTimeout> | null = null;
	#disposed = false;

	subscribe = (node: string, agentId: string, listener: () => void): (() => void) => {
		const key = streamKey(node, agentId);
		let set = this.#listeners.get(key);
		if (!set) this.#listeners.set(key, (set = new Set()));
		set.add(listener);
		return () => {
			const current = this.#listeners.get(key);
			current?.delete(listener);
			if (current?.size === 0) this.#listeners.delete(key);
		};
	};

	/** Subscribes only to live-relevant telemetry changes (recent steps, compactions, models). */
	subscribeTelemetry(node: string, agentId: string, listener: () => void): () => void {
		const key = streamKey(node, agentId);
		let set = this.#telemetryListeners.get(key);
		if (!set) this.#telemetryListeners.set(key, (set = new Set()));
		set.add(listener);
		return () => {
			const current = this.#telemetryListeners.get(key);
			current?.delete(listener);
			if (current?.size === 0) this.#telemetryListeners.delete(key);
		};
	}

	getSnapshot = (node: string, agentId: string): AgentStreamSnapshot =>
		this.#buckets.get(streamKey(node, agentId))?.snapshot ?? EMPTY_AGENT_STREAM_SNAPSHOT;

	appendMessageUpdate(node: string, agentId: string, update: AgentMessageUpdateInput): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key);
		const isThinking = update.kind === "thinking" || update.kind === "thinking_delta";
		const isText = update.kind === "text" || update.kind === "text_delta";
		const isToolCall = update.kind === "toolcall_start" || update.kind === "toolcall_delta" || update.kind === "toolcall_end";
		if (!isThinking && !isText && !isToolCall) return;
		bucket.lastClearedMessageId = undefined;

		let acc = bucket.messageById.get(update.messageId);
		if (!acc) {
			acc = {
				messageId: update.messageId,
				contentIndex: update.contentIndex,
				kind: update.kind,
				textChunks: [],
				thinkingChunks: [],
				pendingTools: new Map(),
				materialized: null,
			};
			bucket.messageById.set(update.messageId, acc);
			bucket.messageOrder.push(acc);
		} else {
			acc.contentIndex = update.contentIndex;
			acc.kind = update.kind;
			acc.materialized = null;
		}
		if (isThinking && update.delta.length > 0) {
			acc.thinkingChunks.push(update.delta);
		} else if (isText && update.delta.length > 0) {
			acc.textChunks.push(update.delta);
		} else if (isToolCall) {
			const existing = acc.pendingTools.get(update.contentIndex);
			const nextName = update.toolName?.trim() || existing?.name;
			acc.pendingTools.set(update.contentIndex, {
				contentIndex: update.contentIndex,
				...(nextName ? { name: nextName } : {}),
			});
		}
		bucket.messagesDirty = true;
		this.#markDirty(key);
	}

	appendBashUpdate(node: string, agentId: string, update: AgentBashUpdateInput): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key);

		let acc = bucket.bashById.get(update.id);
		if (!acc) {
			acc = {
				id: update.id,
				...(update.toolCallId !== undefined ? { toolCallId: update.toolCallId } : {}),
				...(update.command !== undefined ? { command: update.command } : {}),
				stdoutChunks: [],
				stderrChunks: [],
				materialized: null,
			};
			bucket.bashById.set(update.id, acc);
			bucket.bashOrder.push(acc);
		} else {
			if (update.command !== undefined) acc.command = update.command;
			acc.materialized = null;
		}
		if (update.delta.length > 0) (update.stream === "stderr" ? acc.stderrChunks : acc.stdoutChunks).push(update.delta);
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
		return this.#updateMeta(node, agentId, options?.sync, telemetry === undefined && contextUsage === undefined, (bucket) => {
			if (deepValueEqual(bucket.telemetry, telemetry) && deepValueEqual(bucket.contextUsage, contextUsage)) return false;
			bucket.telemetry = telemetry;
			bucket.contextUsage = contextUsage;
			const liveKey = telemetryLiveKeyOf(telemetry);
			if (liveKey !== bucket.telemetryLiveKey) {
				bucket.telemetryLiveKey = liveKey;
				bucket.telemetryDirty = true;
			}
			return true;
		});
	}

	applyOrchestrationState(
		node: string,
		agentId: string,
		snapshot: OrchestrationStateSnapshot | undefined,
		options?: { sync?: boolean },
	): (() => void) | null {
		return this.#updateMeta(node, agentId, options?.sync, snapshot === undefined, (bucket) => {
			if (deepValueEqual(bucket.orchestrationState, snapshot)) return false;
			bucket.orchestrationState = snapshot;
			return true;
		});
	}

	setProcesses(node: string, agentId: string, processes: Record<string, unknown>[]): void {
		if (this.#disposed) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key);
		bucket.processes = processes;
		bucket.hasProcesses = true;
		bucket.metaDirty = true;
		this.#markDirty(key);
	}

	recordHandoffKey(node: string, agentId: string, entryId: string, liveKey: string, options?: { sync?: boolean }): void {
		if (this.#disposed || !entryId || !liveKey) return;
		const key = streamKey(node, agentId);
		const bucket = this.#bucket(key);
		if (bucket.handoffKeys.get(entryId) === liveKey) return;
		this.#setHandoffKey(bucket, entryId, liveKey);
		bucket.metaDirty = true;
		if (options?.sync ?? true) this.#commitSync(key, bucket)();
		else this.#markDirty(key);
	}

	/** Synchronously prepares a zero-flicker stream -> persisted handoff and returns a notifier closure. */
	prepareHandoffSync(node: string, agentId: string, options: AgentStreamHandoffOptions): (() => void) | null {
		if (this.#disposed) return null;
		const key = streamKey(node, agentId);
		const hadPendingFlush = this.#dirtyKeys.delete(key);
		this.#cancelScheduledIfClean();
		const bucket = this.#buckets.get(key);
		if (!bucket) return null;

		const activeMessageId = bucket.messageOrder[0]?.messageId ?? bucket.lastClearedMessageId;
		if (options.entryId && options.clearsStreaming && activeMessageId) {
			this.#setHandoffKey(bucket, options.entryId, activeMessageId);
			bucket.lastClearedMessageId = undefined;
			bucket.metaDirty = true;
		}
		if (options.clearsStreaming && bucket.messageOrder.length > 0) {
			if (!options.entryId) bucket.lastClearedMessageId = bucket.messageOrder[0]?.messageId;
			bucket.messageOrder = [];
			bucket.messageById.clear();
			bucket.messagesDirty = true;
		}
		if (options.clearsBash && bucket.bashOrder.length > 0) {
			bucket.bashOrder = [];
			bucket.bashById.clear();
			bucket.bashDirty = true;
		}
		if (!hadPendingFlush && !bucket.messagesDirty && !bucket.bashDirty && !bucket.metaDirty) return null;
		rebuildSnapshot(bucket);
		return () => {
			this.#notifyTelemetryIfDirty(key, bucket);
			this.#notify(key);
		};
	}

	peekStreamingMessages(node: string, agentId: string): StreamingMessageState[] {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		return bucket && bucket.messageOrder.length > 0 ? bucket.messageOrder.map((acc) => ({ ...materializeMessage(acc) })) : [];
	}

	peekBashExecutions(node: string, agentId: string): StreamingBashState[] {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		return bucket && bucket.bashOrder.length > 0 ? bucket.bashOrder.map((acc) => ({ ...materializeBash(acc) })) : [];
	}

	peekExtras(
		node: string,
		agentId: string,
	): { orchestrationState?: OrchestrationStateSnapshot; processes: Record<string, unknown>[]; hasProcesses: boolean } {
		const bucket = this.#buckets.get(streamKey(node, agentId));
		if (!bucket) return { processes: [], hasProcesses: false };
		return {
			...(bucket.orchestrationState !== undefined ? { orchestrationState: bucket.orchestrationState } : {}),
			processes: [...bucket.processes],
			hasProcesses: bucket.hasProcesses,
		};
	}

	hasSubscribers(node: string, agentId: string): boolean {
		const set = this.#listeners.get(streamKey(node, agentId));
		return Boolean(set && set.size > 0);
	}

	hasTelemetrySubscribers(node: string, agentId: string): boolean {
		const set = this.#telemetryListeners.get(streamKey(node, agentId));
		return Boolean(set && set.size > 0);
	}

	hasBucket(node: string, agentId: string): boolean {
		return this.#buckets.has(streamKey(node, agentId));
	}

	/** Prunes stale `#buckets` for `node` whose `agentId` is not in `keepAgentIds` and has no active subscribers. */
	pruneNodeAgents(node: string, keepAgentIds: ReadonlySet<string>): void {
		const prefix = `${node}\0`;
		for (const key of [...this.#buckets.keys()]) {
			if (!key.startsWith(prefix)) continue;
			const agentId = key.slice(prefix.length);
			if (keepAgentIds.has(agentId)) continue;
			const listeners = this.#listeners.get(key);
			if (listeners && listeners.size > 0) continue;
			this.#buckets.delete(key);
			this.#dirtyKeys.delete(key);
		}
		this.#cancelScheduledIfClean();
	}

	deleteAgent(node: string, agentId: string): void {
		const key = streamKey(node, agentId);
		this.#dirtyKeys.delete(key);
		this.#cancelScheduledIfClean();
		if (this.#buckets.delete(key)) {
			this.#notify(key);
			this.#notifyTelemetry(key);
		}
	}

	clearNode(node: string): void {
		const prefix = `${node}\0`;
		const removed: string[] = [];
		for (const key of this.#buckets.keys()) {
			if (key.startsWith(prefix)) {
				this.#buckets.delete(key);
				this.#dirtyKeys.delete(key);
				removed.push(key);
			}
		}
		this.#cancelScheduledIfClean();
		for (const key of removed) {
			this.#notify(key);
			this.#notifyTelemetry(key);
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#cancelTimers();
		this.#dirtyKeys.clear();
		this.#buckets.clear();
		this.#listeners.clear();
		this.#telemetryListeners.clear();
	}

	#bucket(key: string): AgentStreamBucket {
		let bucket = this.#buckets.get(key);
		if (!bucket) this.#buckets.set(key, (bucket = createBucket()));
		return bucket;
	}

	#updateMeta(
		node: string,
		agentId: string,
		sync: boolean | undefined,
		skipIfMissing: boolean,
		mutate: (bucket: AgentStreamBucket) => boolean,
	): (() => void) | null {
		if (this.#disposed) return null;
		const key = streamKey(node, agentId);
		const existing = this.#buckets.get(key);
		if (!existing && skipIfMissing) return null;
		const bucket = existing ?? this.#bucket(key);
		if (!mutate(bucket)) return null;
		bucket.metaDirty = true;
		if (sync) return this.#commitSync(key, bucket);
		this.#markDirty(key);
		return null;
	}

	#commitSync(key: string, bucket: AgentStreamBucket): () => void {
		this.#dirtyKeys.delete(key);
		this.#cancelScheduledIfClean();
		rebuildSnapshot(bucket);
		return () => {
			this.#notifyTelemetryIfDirty(key, bucket);
			this.#notify(key);
		};
	}

	#setHandoffKey(bucket: AgentStreamBucket, entryId: string, liveKey: string): void {
		bucket.handoffKeys.delete(entryId);
		bucket.handoffKeys.set(entryId, liveKey);
		while (bucket.handoffKeys.size > MAX_HANDOFF_KEYS) {
			const oldest = bucket.handoffKeys.keys().next().value;
			if (oldest === undefined) break;
			bucket.handoffKeys.delete(oldest);
		}
	}

	#markDirty(key: string): void {
		this.#dirtyKeys.add(key);
		if (this.#disposed || this.#rafId !== null || this.#timerId !== null) return;
		const useRaf =
			typeof requestAnimationFrame === "function" && (typeof document === "undefined" || document.visibilityState !== "hidden");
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
		if (this.#dirtyKeys.size === 0) this.#cancelTimers();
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
			if (bucket && (bucket.messagesDirty || bucket.bashDirty || bucket.metaDirty)) {
				rebuildSnapshot(bucket);
				this.#notifyTelemetryIfDirty(key, bucket);
				this.#notify(key);
			}
		}
	}

	#notifyTelemetryIfDirty(key: string, bucket: AgentStreamBucket): void {
		if (!bucket.telemetryDirty) return;
		bucket.telemetryDirty = false;
		this.#notifyTelemetry(key);
	}

	#notifyTelemetry(key: string): void {
		const listeners = this.#telemetryListeners.get(key);
		if (!listeners || listeners.size === 0) return;
		for (const listener of [...listeners]) listener();
	}

	#notify(key: string): void {
		const listeners = this.#listeners.get(key);
		if (!listeners || listeners.size === 0) return;
		for (const listener of [...listeners]) listener();
	}
}
