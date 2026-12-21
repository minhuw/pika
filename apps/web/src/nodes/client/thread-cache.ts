import type { NodeChannel } from "../channel";
import {
	type AgentAttachEntry,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentKind,
	type AgentRunState,
	type AgentSlashCommand,
	type OrchestrationStateSnapshot,
	sanitize,
} from "../contract";
import { projectAgents, projectCheckouts, projectTerminals } from "../optimistic-ledger";
import type { LearnedSlashCommandsStore } from "../slash-commands";
import type { AgentStreamStore } from "../stream-store";
import {
	cleanAgent,
	emptyThread,
	entryMessageRole,
	estimateEntryBytes,
	estimateLoadedEntriesBytes,
	estimateThreadBytes,
	lastLoadedEntryId,
	mergeThreadCommands,
	reconcileOptimisticPromptsWithEntries,
} from "./normalize";
import {
	type AgentThreadState,
	type BeginThreadSpawnParams,
	type BeginThreadSpawnResult,
	type CoalescerState,
	type CommandAgentOptions,
	MAX_GLOBAL_LOADED_ENTRIES_BYTES,
	MAX_GLOBAL_THREAD_BUDGET_BYTES,
	MAX_WARM_ATTACHMENTS,
	MAX_WARM_THREAD_BUDGET_BYTES,
	MAX_WARM_THREADS,
	type NodeEntry,
	type OptimisticUserPrompt,
	type PendingSpawnRecord,
	type QueuedSpawnCommand,
	type SpawnPhase,
} from "./types";
import { generateUuidV7 } from "./uuidv7";

// --- Thread map, LRU cache, and warm attachment helpers ---

export function touchThreadLru(entry: NodeEntry, agentId: string): void {
	if (entry.threadLru.has(agentId)) entry.threadLru.delete(agentId);
	entry.threadLru.add(agentId);
}

export function setThread(entry: NodeEntry, agentId: string, thread: AgentThreadState, touch = false): void {
	const nextMap = new Map(entry.agentThreads);
	nextMap.set(agentId, thread);
	entry.agentThreads = nextMap;
	if (touch) touchThreadLru(entry, agentId);
}

export function patchThread(
	entry: NodeEntry,
	agentId: string,
	patch: Partial<AgentThreadState> | ((thread: AgentThreadState) => Partial<AgentThreadState> | null),
	touch = false,
): boolean {
	const thread = entry.agentThreads.get(agentId);
	if (!thread) return false;
	const delta = typeof patch === "function" ? patch(thread) : patch;
	if (!delta) return false;
	setThread(entry, agentId, { ...thread, ...delta }, touch);
	return true;
}

export function deleteThread(entry: NodeEntry, agentId: string): boolean {
	entry.threadLru.delete(agentId);
	if (!entry.agentThreads.has(agentId)) return false;
	const nextMap = new Map(entry.agentThreads);
	nextMap.delete(agentId);
	entry.agentThreads = nextMap;
	return true;
}

export function cancelGraceDetach(entry: NodeEntry, agentId: string): void {
	const pending = entry.graceDetachTimers.get(agentId);
	if (pending) {
		clearTimeout(pending.timer);
		entry.graceDetachTimers.delete(agentId);
	}
}

export function clearAllGraceTimers(entry: NodeEntry): void {
	for (const pending of entry.graceDetachTimers.values()) clearTimeout(pending.timer);
	entry.graceDetachTimers.clear();
}

export function enforceWarmAttachments(
	node: string,
	entry: NodeEntry,
	commitWireDetach: (node: string, entry: NodeEntry, agentId: string) => Promise<void>,
	keepAgentId?: string,
): void {
	while (entry.activeAgentAttachments.size > MAX_WARM_ATTACHMENTS && entry.graceDetachTimers.size > 0) {
		let victim: string | undefined;
		for (const candidate of entry.graceDetachTimers.keys()) {
			if (candidate !== keepAgentId) {
				victim = candidate;
				break;
			}
		}
		if (!victim) break;
		cancelGraceDetach(entry, victim);
		void commitWireDetach(node, entry, victim);
	}
}

export function activateWarmAttachment(
	node: string,
	entry: NodeEntry,
	agentId: string,
	commitWireDetach: (node: string, entry: NodeEntry, agentId: string) => Promise<void>,
): void {
	cancelGraceDetach(entry, agentId);
	entry.activeAgentAttachments.add(agentId);
	enforceWarmAttachments(node, entry, commitWireDetach, agentId);
}

export interface LoadedEntryLruRecord {
	node: string;
	agentId: string;
	entryId: string;
	bytes: number;
}

export const loadedEntryLruKey = (node: string, agentId: string, entryId: string): string => `${node}\0${agentId}\0${entryId}`;

export function recordLoadedEntryLru(
	lru: Map<string, LoadedEntryLruRecord>,
	node: string,
	agentId: string,
	entryId: string,
	text: string,
): string {
	const key = loadedEntryLruKey(node, agentId, entryId);
	lru.delete(key);
	lru.set(key, { node, agentId, entryId, bytes: entryId.length * 2 + text.length * 2 + 32 });
	return key;
}

export function deleteLoadedEntriesForAgent(lru: Map<string, LoadedEntryLruRecord>, node: string, agentId: string): void {
	const prefix = `${node}\0${agentId}\0`;
	for (const key of [...lru.keys()]) {
		if (key.startsWith(prefix)) lru.delete(key);
	}
}

export function deleteLoadedEntriesForNode(lru: Map<string, LoadedEntryLruRecord>, node: string): void {
	const prefix = `${node}\0`;
	for (const key of [...lru.keys()]) {
		if (key.startsWith(prefix)) lru.delete(key);
	}
}

function isForegroundThread(entry: NodeEntry, id: string, pinnedAgentId?: string): boolean {
	return (
		id === pinnedAgentId ||
		entry.pendingSpawns.has(id) ||
		(entry.agentThreads.get(id)?.optimisticPrompts?.length ?? 0) > 0 ||
		(entry.activeAgentAttachments.has(id) && !entry.graceDetachTimers.has(id)) ||
		entry.attachingAgents.has(id) ||
		entry.prefetchingAgents.has(id)
	);
}

/**
 * Enforces the global `MAX_GLOBAL_LOADED_ENTRIES_BYTES` (16 MiB) LRU across all nodes and threads,
 * preserving only the single currently-pinned loaded entry if that single entry exceeds the cap on its own.
 */
export function enforceGlobalLoadedEntriesLru(
	allEntries: ReadonlyMap<string, NodeEntry>,
	loadedLru: Map<string, LoadedEntryLruRecord>,
	pinnedKey?: string,
	inPlaceMap = false,
): boolean {
	// Ensure any loaded entries across all threads are tracked and drop stale LRU records.
	let totalBytes = 0;
	const liveKeys = new Set<string>();
	for (const [node, entry] of allEntries) {
		for (const [agentId, thread] of entry.agentThreads) {
			for (const [entryId, text] of Object.entries(thread.loadedEntries)) {
				const key = loadedEntryLruKey(node, agentId, entryId);
				liveKeys.add(key);
				const bytes = entryId.length * 2 + text.length * 2 + 32;
				totalBytes += bytes;
				if (!loadedLru.has(key)) {
					loadedLru.set(key, { node, agentId, entryId, bytes });
				}
			}
		}
	}
	for (const key of [...loadedLru.keys()]) {
		if (!liveKeys.has(key)) loadedLru.delete(key);
	}
	if (totalBytes <= MAX_GLOBAL_LOADED_ENTRIES_BYTES) return false;

	let mutated = false;
	const clonedMaps = new Map<NodeEntry, Map<string, AgentThreadState>>();
	for (const [key, rec] of [...loadedLru.entries()]) {
		if (totalBytes <= MAX_GLOBAL_LOADED_ENTRIES_BYTES) break;
		if (key === pinnedKey) continue;
		const entry = allEntries.get(rec.node);
		if (!entry) {
			loadedLru.delete(key);
			continue;
		}
		const targetMap = inPlaceMap
			? entry.agentThreads
			: (clonedMaps.get(entry) ?? (() => {
					const copy = new Map(entry.agentThreads);
					clonedMaps.set(entry, copy);
					return copy;
				})());
		const thread = targetMap.get(rec.agentId);
		if (thread && Object.hasOwn(thread.loadedEntries, rec.entryId)) {
			const nextLoaded = { ...thread.loadedEntries };
			delete nextLoaded[rec.entryId];
			targetMap.set(rec.agentId, { ...thread, loadedEntries: nextLoaded });
			mutated = true;
		}
		loadedLru.delete(key);
		totalBytes -= rec.bytes;
	}
	for (const [entry, nextMap] of clonedMaps) {
		entry.agentThreads = nextMap;
	}
	return mutated;
}

const SINGLE_THREAD_MIN_KEEP_ENTRIES = 100;
const SINGLE_THREAD_TRIM_THRESHOLD_ENTRIES = 500;

function trimOversizedSingleThread(thread: AgentThreadState, estimatedBytes: number): { thread: AgentThreadState; bytes: number } | null {
	if (estimatedBytes <= MAX_WARM_THREAD_BUDGET_BYTES || thread.entries.length <= SINGLE_THREAD_TRIM_THRESHOLD_ENTRIES) return null;
	let dropCount = 0;
	let remainingBytes = estimatedBytes;
	const maxDrop = thread.entries.length - SINGLE_THREAD_MIN_KEEP_ENTRIES;
	while (dropCount < maxDrop && remainingBytes > MAX_WARM_THREAD_BUDGET_BYTES) {
		remainingBytes -= estimateEntryBytes(thread.entries[dropCount]!);
		dropCount += 1;
	}
	if (dropCount <= 0) return null;
	return {
		thread: {
			...thread,
			entries: thread.entries.slice(dropCount),
			hasMoreBefore: true,
		},
		bytes: Math.max(0, remainingBytes),
	};
}

export function enforceThreadLru(
	node: string,
	entry: NodeEntry,
	streamStore: AgentStreamStore,
	pinnedAgentId?: string,
	options: { inPlaceMap?: boolean; loadedLru?: Map<string, LoadedEntryLruRecord> } = {},
): boolean {
	const inPlaceMap = options.inPlaceMap === true;
	const loadedLru = options.loadedLru;
	const isForeground = (id: string): boolean => isForegroundThread(entry, id, pinnedAgentId);

	const evictFrom = (map: Map<string, AgentThreadState>, id: string): boolean => {
		if (!map.delete(id)) return false;
		entry.threadLru.delete(id);
		entry.agentSyncAttemptedLeaf.delete(id);
		if (loadedLru) deleteLoadedEntriesForAgent(loadedLru, node, id);
		streamStore.deleteAgent(node, id);
		return true;
	};

	let mutated = false;
	let nextMap: Map<string, AgentThreadState> | undefined = inPlaceMap ? entry.agentThreads : undefined;
	const getWriteMap = (): Map<string, AgentThreadState> => (nextMap ??= new Map(entry.agentThreads));

	let totalBytes = 0;
	const sizes = new Map<string, number>();
	for (const [id, thread] of entry.agentThreads) {
		let sz = estimateThreadBytes(thread);
		const trimmed = trimOversizedSingleThread(thread, sz);
		if (trimmed) {
			getWriteMap().set(id, trimmed.thread);
			sz = trimmed.bytes;
			mutated = true;
		}
		sizes.set(id, sz);
		totalBytes += sz;
	}
	if (totalBytes > MAX_WARM_THREAD_BUDGET_BYTES) {
		for (const id of entry.threadLru) {
			if (totalBytes <= MAX_WARM_THREAD_BUDGET_BYTES) break;
			if (isForeground(id)) continue;
			const thread = (nextMap ?? entry.agentThreads).get(id);
			if (!thread || Object.keys(thread.loadedEntries).length === 0) continue;
			const blobBytes = estimateLoadedEntriesBytes(thread.loadedEntries);
			if (blobBytes <= 0) continue;
			getWriteMap().set(id, { ...thread, loadedEntries: {} });
			if (loadedLru) deleteLoadedEntriesForAgent(loadedLru, node, id);
			sizes.set(id, Math.max(0, (sizes.get(id) ?? 0) - blobBytes));
			totalBytes -= blobBytes;
			mutated = true;
		}
		if (totalBytes > MAX_WARM_THREAD_BUDGET_BYTES) {
			for (const id of [...entry.threadLru]) {
				if (totalBytes <= MAX_WARM_THREAD_BUDGET_BYTES) break;
				if (isForeground(id) || entry.activeAgentAttachments.has(id)) continue;
				if (evictFrom(getWriteMap(), id)) {
					totalBytes -= sizes.get(id) ?? 0;
					mutated = true;
				}
			}
		}
	}

	const currentMap = nextMap ?? entry.agentThreads;
	if (currentMap.size > MAX_WARM_THREADS) {
		const writeMap = getWriteMap();
		for (const id of [...entry.threadLru]) {
			if (writeMap.size <= MAX_WARM_THREADS) break;
			if (isForeground(id) || entry.activeAgentAttachments.has(id)) continue;
			if (evictFrom(writeMap, id)) mutated = true;
		}
	}
	if (!inPlaceMap && nextMap && mutated) {
		entry.agentThreads = nextMap;
	}
	return mutated;
}

/** Enforces per-node + global cross-node thread byte budget (64 MiB) and global `loadedEntries` byte LRU (16 MiB). */
export function enforceGlobalThreadBudgets(
	allEntries: ReadonlyMap<string, NodeEntry>,
	streamStore: AgentStreamStore,
	loadedLru: Map<string, LoadedEntryLruRecord>,
	options: {
		targetNode?: string;
		pinnedAgentId?: string;
		pinnedLoadedKey?: string;
		inPlaceMap?: boolean;
	} = {},
): boolean {
	const inPlaceMap = options.inPlaceMap === true;
	let mutated = enforceGlobalLoadedEntriesLru(allEntries, loadedLru, options.pinnedLoadedKey, inPlaceMap);
	if (options.targetNode) {
		const targetEntry = allEntries.get(options.targetNode);
		if (targetEntry) {
			if (
				enforceThreadLru(options.targetNode, targetEntry, streamStore, options.pinnedAgentId, {
					inPlaceMap,
					loadedLru,
				})
			) {
				mutated = true;
			}
		}
	}

	// Enforce cross-node global thread budget (64 MiB).
	let globalBytes = 0;
	const candidates: Array<{ node: string; entry: NodeEntry; id: string; bytes: number; hasLoaded: boolean }> = [];
	for (const [node, entry] of allEntries) {
		const pinned = node === options.targetNode ? options.pinnedAgentId : undefined;
		for (const id of entry.threadLru) {
			const thread = entry.agentThreads.get(id);
			if (!thread) continue;
			const bytes = estimateThreadBytes(thread);
			globalBytes += bytes;
			if (!isForegroundThread(entry, id, pinned)) {
				candidates.push({ node, entry, id, bytes, hasLoaded: Object.keys(thread.loadedEntries).length > 0 });
			}
		}
		for (const [id, thread] of entry.agentThreads) {
			if (entry.threadLru.has(id)) continue;
			const bytes = estimateThreadBytes(thread);
			globalBytes += bytes;
			if (!isForegroundThread(entry, id, pinned)) {
				candidates.push({ node, entry, id, bytes, hasLoaded: Object.keys(thread.loadedEntries).length > 0 });
			}
		}
	}

	if (globalBytes <= MAX_GLOBAL_THREAD_BUDGET_BYTES) return mutated;

	const clonedMaps = new Map<NodeEntry, Map<string, AgentThreadState>>();
	const getMap = (entry: NodeEntry): Map<string, AgentThreadState> => {
		if (inPlaceMap) return entry.agentThreads;
		let copy = clonedMaps.get(entry);
		if (!copy) {
			copy = new Map(entry.agentThreads);
			clonedMaps.set(entry, copy);
		}
		return copy;
	};

	// Pass 1: shed remaining `loadedEntries` blobs from non-foreground threads across nodes.
	for (const item of candidates) {
		if (globalBytes <= MAX_GLOBAL_THREAD_BUDGET_BYTES) break;
		if (!item.hasLoaded) continue;
		const map = getMap(item.entry);
		const thread = map.get(item.id);
		if (!thread) continue;
		const blobBytes = estimateLoadedEntriesBytes(thread.loadedEntries);
		if (blobBytes <= 0) continue;
		map.set(item.id, { ...thread, loadedEntries: {} });
		deleteLoadedEntriesForAgent(loadedLru, item.node, item.id);
		item.bytes = Math.max(0, item.bytes - blobBytes);
		globalBytes -= blobBytes;
		mutated = true;
	}

	// Pass 2: evict oldest non-foreground, non-attached threads across nodes.
	if (globalBytes > MAX_GLOBAL_THREAD_BUDGET_BYTES) {
		for (const item of candidates) {
			if (globalBytes <= MAX_GLOBAL_THREAD_BUDGET_BYTES) break;
			if (item.entry.activeAgentAttachments.has(item.id)) continue;
			const map = getMap(item.entry);
			if (!map.delete(item.id)) continue;
			item.entry.threadLru.delete(item.id);
			item.entry.agentSyncAttemptedLeaf.delete(item.id);
			deleteLoadedEntriesForAgent(loadedLru, item.node, item.id);
			streamStore.deleteAgent(item.node, item.id);
			globalBytes -= item.bytes;
			mutated = true;
		}
	}

	for (const [entry, nextMap] of clonedMaps) {
		entry.agentThreads = nextMap;
	}
	return mutated;
}

export function markThreadLoading(entry: NodeEntry, agentId: string): boolean {
	const existing = entry.agentThreads.get(agentId);
	if (existing?.hydrationState === "hydrated") return false;
	const base = existing ?? emptyThread(agentId, false, entry.rawAgents.find((a) => a.agentId === agentId));
	if (base.hydrationState === "loading" && existing) return false;
	setThread(entry, agentId, { ...base, hydrationState: "loading" }, true);
	return true;
}

export function markThreadsDetached(entry: NodeEntry): void {
	clearAllGraceTimers(entry);
	entry.attachingAgents.clear();
	entry.prefetchingAgents.clear();
	entry.agentSyncAttemptedLeaf.clear();
	entry.inFlightCompact.clear();
	entry.inFlightAbort.clear();
	entry.inFlightStopTask.clear();
	entry.prewarmInFlight.clear();
	entry.prewarmCooldownUntil.clear();
	entry.cachedCapabilities = undefined;
	entry.initialPromptByAgent.clear();
	entry.bootstrapPendingAgents.clear();
	if (entry.bootstrapQueues.size > 0) {
		const disconnectErr = new Error("Node disconnected before queued command could be sent.");
		for (const queued of entry.bootstrapQueues.values()) {
			for (const item of queued) item.reject(disconnectErr);
		}
		entry.bootstrapQueues.clear();
	}
	if (entry.agentThreads.size === 0) return;
	let changed = false;
	const nextMap = new Map<string, AgentThreadState>();
	for (const [id, thread] of entry.agentThreads) {
		if (thread.attached || thread.hydrationState === "loading" || thread.rotating) {
			nextMap.set(id, {
				...thread,
				attached: false,
				...(thread.hydrationState === "loading" ? { hydrationState: "unloaded" as const } : {}),
				rotating: false,
			});
			changed = true;
		} else {
			nextMap.set(id, thread);
		}
	}
	if (changed) entry.agentThreads = nextMap;
}

export function purgeAgentState(
	node: string,
	entry: NodeEntry,
	agentId: string,
	streamStore: AgentStreamStore,
	threadMap?: Map<string, AgentThreadState>,
): void {
	cancelGraceDetach(entry, agentId);
	entry.ledger.clearEntity("agent", agentId);
	entry.activeAgentAttachments.delete(agentId);
	entry.attachingAgents.delete(agentId);
	entry.prefetchingAgents.delete(agentId);
	entry.agentSyncAttemptedLeaf.delete(agentId);
	entry.prewarmInFlight.delete(agentId);
	entry.prewarmCooldownUntil.delete(agentId);
	entry.threadLru.delete(agentId);
	if (threadMap) threadMap.delete(agentId);
	else deleteThread(entry, agentId);
	streamStore.deleteAgent(node, agentId);
}

// --- Projection & raw agent helpers ---

export function buildProjectedAgents(entry: NodeEntry): AgentInfo[] {
	const projectedReal = projectAgents(entry.rawAgents, entry.ledger, entry.agentThreads);
	if (entry.pendingSpawns.size === 0) return projectedReal;
	const realIds = new Set(projectedReal.map((a) => a.agentId));
	const pendingAgents: AgentInfo[] = [];
	for (const rec of entry.pendingSpawns.values()) {
		if (!rec.cancelled && !realIds.has(rec.agentId)) pendingAgents.push(rec.agent);
	}
	if (pendingAgents.length === 0) return projectedReal;
	pendingAgents.reverse();
	return [...pendingAgents, ...projectedReal];
}

export function reprojectAgents(entry: NodeEntry): void {
	entry.agents = buildProjectedAgents(entry);
	entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
}

export function reprojectTerminals(entry: NodeEntry): void {
	entry.terminals = projectTerminals(entry.rawTerminals, entry.ledger);
}

export function reprojectCheckouts(entry: NodeEntry): void {
	entry.checkouts = entry.rawCheckouts ? projectCheckouts(entry.rawCheckouts, entry.ledger) : undefined;
}

export function upsertRawAgent(entry: NodeEntry, agent: AgentInfo): void {
	const idx = entry.rawAgents.findIndex((item) => item.agentId === agent.agentId);
	entry.rawAgents = idx < 0 ? [agent, ...entry.rawAgents] : entry.rawAgents.map((item, i) => (i === idx ? agent : item));
}

export function updateRawAgent(entry: NodeEntry, agentId: string, updater: (agent: AgentInfo) => AgentInfo): boolean {
	const idx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
	if (idx < 0) return false;
	const prev = entry.rawAgents[idx]!;
	const next = updater(prev);
	if (next === prev) return false;
	entry.rawAgents = entry.rawAgents.map((item, i) => (i === idx ? next : item));
	return true;
}

export function syncThreadRunState(entry: NodeEntry, agentId: string): void {
	const projected = entry.agents.find((a) => a.agentId === agentId);
	if (!projected) return;
	patchThread(entry, agentId, (t) => (t.runState === projected.runState ? null : { runState: projected.runState }));
}

export function maybeResetPrewarmCooldown(
	entry: NodeEntry,
	agentId: string,
	prevRunState: AgentRunState | undefined,
	nextRunState: AgentRunState,
): void {
	if (prevRunState !== undefined && prevRunState !== "hibernated" && nextRunState === "hibernated") {
		entry.prewarmCooldownUntil.delete(agentId);
	}
}

export function mergeStreamExtras(
	streamStore: AgentStreamStore,
	node: string,
	agentId: string,
	thread: AgentThreadState,
	override?: { orchestrationState?: OrchestrationStateSnapshot | undefined },
): AgentThreadState {
	const extras = streamStore.peekExtras(node, agentId);
	const hasOrchOverride = override !== undefined && "orchestrationState" in override;
	return {
		...thread,
		...(hasOrchOverride
			? { orchestrationState: override.orchestrationState }
			: extras.orchestrationState !== undefined
				? { orchestrationState: extras.orchestrationState }
				: {}),
		processes: extras.hasProcesses ? extras.processes : thread.processes,
	};
}

export function reconcileThreadPrompts(
	streamStore: AgentStreamStore,
	node: string,
	agentId: string,
	prompts: readonly OptimisticUserPrompt[] | undefined,
	entries: readonly AgentAttachEntry[],
): { remaining: readonly OptimisticUserPrompt[]; notifyHandoffs: (() => void) | null } {
	if (!prompts || prompts.length === 0) return { remaining: prompts ?? [], notifyHandoffs: null };
	const reconciled = reconcileOptimisticPromptsWithEntries(prompts, agentId, entries);
	const notifyHandoffs =
		reconciled.matched.length > 0
			? () => {
					for (const m of reconciled.matched) {
						streamStore.recordHandoffKey(node, agentId, m.entryId, m.promptId, { sync: true });
					}
				}
			: null;
	return { remaining: reconciled.remaining, notifyHandoffs };
}

export function applyConfirmedAgentFields(
	entry: NodeEntry,
	agentId: string,
	fields: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">>,
): void {
	updateRawAgent(entry, agentId, (existing) => {
		const next: AgentInfo = { ...existing };
		for (const key of ["provider", "model", "thinking"] as const) {
			if (key in fields) {
				if (fields[key] === undefined) delete next[key];
				else next[key] = sanitize(fields[key]!);
			}
		}
		if ("serviceTier" in fields) {
			if (fields.serviceTier === undefined) delete next.serviceTier;
			else next.serviceTier = fields.serviceTier;
		}
		return next;
	});
}

export function applyFastSpawnAttachState(
	node: string,
	entry: NodeEntry,
	agent: AgentInfo,
	commitWireDetach: (node: string, entry: NodeEntry, agentId: string) => Promise<void>,
	options: { incomingCommands?: AgentSlashCommand[] } = {},
): void {
	activateWarmAttachment(node, entry, agent.agentId, commitWireDetach);
	const existing = entry.agentThreads.get(agent.agentId) ?? emptyThread(agent.agentId, true, agent);
	setThread(
		entry,
		agent.agentId,
		{
			...existing,
			attached: true,
			hydrationState: "hydrated",
			generation: agent.generation,
			sessionId: agent.sessionId || existing.sessionId,
			leafId: agent.leafId ?? existing.leafId,
			runState: agent.runState,
			...mergeThreadCommands(existing, options.incomingCommands),
		},
		true,
	);
}

export function appendOptimisticPrompt(
	entry: NodeEntry,
	agentId: string,
	command: AgentCommand,
	options: CommandAgentOptions | undefined,
	cfg: { agent?: AgentInfo; waking?: boolean; updateBaselineIfExists?: boolean; nextPromptId: () => string },
): { id?: string; added: boolean } {
	if (
		(command.type !== "prompt" && command.type !== "steer" && command.type !== "follow_up") ||
		options?.skipOptimistic ||
		command.message.trim().startsWith("/")
	) {
		return { added: false };
	}
	const existingThread = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), cfg.agent);
	const optId = options?.optimisticPromptId ?? cfg.nextPromptId();
	const currentPrompts = existingThread.optimisticPrompts ?? [];
	const existingOpt = currentPrompts.find((p) => p.id === optId);
	const latestBaseline = lastLoadedEntryId(existingThread) ?? null;
	if (!existingOpt) {
		const runState = existingThread.runState ?? cfg.agent?.runState ?? "idle";
		const waking =
			cfg.waking ??
			(runState === "hibernated" || runState === "interrupted" || runState === "queued" || existingThread.spawnPhase !== undefined);
		const nextPrompt: OptimisticUserPrompt = {
			id: optId,
			agentId,
			text: command.message,
			imageCount: command.images?.length ?? 0,
			baselineLastEntryId: latestBaseline,
			waking,
			settled: false,
		};
		setThread(entry, agentId, { ...existingThread, optimisticPrompts: [...currentPrompts, nextPrompt] }, true);
		return { id: optId, added: true };
	}
	if (cfg.updateBaselineIfExists && !existingOpt.settled && existingOpt.baselineLastEntryId !== latestBaseline) {
		setThread(entry, agentId, {
			...existingThread,
			optimisticPrompts: currentPrompts.map((p) => (p.id === optId ? { ...p, baselineLastEntryId: latestBaseline } : p)),
		});
	}
	return { id: optId, added: false };
}

// --- Canonical UUIDv7 pending-spawn lifecycle (0 ID swaps, 0 stream-bucket migration) ---

export function beginThreadSpawnState(
	entry: NodeEntry,
	params: BeginThreadSpawnParams,
	nextPromptId: () => string,
): BeginThreadSpawnResult {
	const agentId = params.agentId?.trim() || generateUuidV7();
	const now = Date.now();
	const isConv = params.kind === "conversation";
	const trimmedMsg = (params.message ?? "").trim();
	const derivedName = params.name?.trim() || (isConv && trimmedMsg ? trimmedMsg.slice(0, 48) : undefined);
	const phase: SpawnPhase = params.phase ?? "spawning";

	const agent = cleanAgent({
		agentId,
		sessionId: agentId,
		rootSessionId: agentId,
		cwd: params.cwd,
		...(derivedName ? { name: derivedName } : {}),
		...(params.checkoutId ? { checkoutId: params.checkoutId } : {}),
		...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
		...(params.provider ? { provider: params.provider } : {}),
		...(params.model ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
		...(isConv ? { kind: "conversation" } : {}),
		...(isConv && params.conversationTools ? { conversationTools: { ...params.conversationTools } } : {}),
		runState: "running",
		archived: false,
		pinned: false,
		generation: 0,
		leafId: null,
		pendingRequests: [],
		createdAt: now,
		updatedAt: now,
	});

	const hasInitialPrompt =
		params.message !== undefined && !trimmedMsg.startsWith("/") && (trimmedMsg.length > 0 || (params.images?.length ?? 0) > 0);
	const initialPromptId = hasInitialPrompt ? nextPromptId() : undefined;
	const initialPrompts: OptimisticUserPrompt[] = initialPromptId
		? [
				{
					id: initialPromptId,
					agentId,
					text: params.message ?? "",
					imageCount: params.images?.length ?? 0,
					baselineLastEntryId: null,
					waking: true,
					settled: false,
				},
			]
		: [];

	const thread: AgentThreadState = {
		...emptyThread(agentId, false, agent),
		hydrationState: "hydrated",
		runState: "running",
		optimisticPrompts: initialPrompts,
		spawnPhase: phase,
	};

	const record: PendingSpawnRecord = {
		agentId,
		agent,
		phase,
		cancelled: false,
		holdBootstrapQueue: params.holdBootstrapQueue ?? hasInitialPrompt,
		...(initialPromptId ? { initialPromptId } : {}),
		queuedCommands: [],
	};

	entry.cancelledSpawns.delete(agentId);
	entry.initialPromptByAgent.delete(agentId);
	if (initialPromptId) entry.initialPromptByAgent.set(agentId, initialPromptId);
	entry.pendingSpawns.set(agentId, record);

	setThread(entry, agentId, thread, true);
	reprojectAgents(entry);

	return { agentId, agent, thread, ...(initialPromptId ? { initialPromptId } : {}) };
}

export function updatePendingSpawnState(
	entry: NodeEntry,
	agentId: string,
	patch: { phase?: SpawnPhase; cwd?: string; checkoutId?: string; worktreePath?: string },
): boolean {
	const record = entry.pendingSpawns.get(agentId);
	if (record && !record.cancelled) {
		const nextAgent: AgentInfo = { ...record.agent };
		let agentChanged = false;
		for (const key of ["cwd", "checkoutId", "worktreePath"] as const) {
			const val = patch[key];
			if (val !== undefined && nextAgent[key] !== val) {
				nextAgent[key] = sanitize(val);
				agentChanged = true;
			}
		}
		if (agentChanged) record.agent = nextAgent;
		if (patch.phase !== undefined) {
			record.phase = patch.phase;
			patchThread(entry, agentId, (t) => (t.spawnPhase === patch.phase ? null : { spawnPhase: patch.phase }));
		}
		reprojectAgents(entry);
		return true;
	}
	if (patch.phase !== undefined) {
		return patchThread(entry, agentId, (t) => (t.spawnPhase === patch.phase ? null : { spawnPhase: patch.phase }));
	}
	return false;
}

export interface ReconcilePendingSpawnContext {
	streamStore: AgentStreamStore;
	learnedCommands: LearnedSlashCommandsStore;
	commitWireDetach: (node: string, entry: NodeEntry, agentId: string) => Promise<void>;
	upsertAgent: (node: string, agent: AgentInfo, options?: { incomingCommands?: AgentSlashCommand[]; forceEmit?: boolean }) => void;
	stopAgent: (node: string, agentId: string) => Promise<void>;
	flushQueuedCommands: (node: string, agentId: string, queued: QueuedSpawnCommand[]) => void;
	emit: () => void;
	emitWithStream: (notifiers: Array<(() => void) | null | undefined>) => void;
}

export function reconcilePendingSpawnState(
	ctx: ReconcilePendingSpawnContext,
	node: string,
	entry: NodeEntry,
	realAgent: AgentInfo,
	options: {
		incomingCommands?: AgentSlashCommand[];
		phase?: SpawnPhase;
		attached?: boolean;
		promptAccepted?: boolean;
		channel?: NodeChannel;
	} = {},
): AgentInfo {
	const cleaned = cleanAgent(realAgent);
	const agentId = cleaned.agentId;
	const attachAccepted = Boolean(options.attached && (!options.channel || entry.channel === options.channel));

	if (entry.cancelledSpawns.has(agentId)) {
		const alreadyStopped = entry.cancelledSpawns.get(agentId) === true;
		const hadPending = entry.pendingSpawns.delete(agentId);
		entry.initialPromptByAgent.delete(agentId);
		entry.bootstrapPendingAgents.delete(agentId);
		if (hadPending) {
			reprojectAgents(entry);
			ctx.emit();
		}
		if (attachAccepted && options.channel) {
			void options.channel.request("agent.detach", { agentId }).catch(() => {});
		}
		if (!alreadyStopped && cleaned.runState !== "hibernated" && !cleaned.exited) {
			entry.cancelledSpawns.set(agentId, true);
			void ctx.stopAgent(node, agentId).catch(() => {});
		}
		return cleaned;
	}

	const record = entry.pendingSpawns.get(agentId);
	if (record) entry.pendingSpawns.delete(agentId);
	else ctx.upsertAgent(node, cleaned, { ...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}) });

	if (attachAccepted) activateWarmAttachment(node, entry, agentId, ctx.commitWireDetach);
	let thread = entry.agentThreads.get(agentId);
	if (record || attachAccepted) thread ??= emptyThread(agentId, attachAccepted, cleaned);

	let notifyHandoffs: (() => void) | null = null;
	if (thread) {
		const initialPromptId = record?.initialPromptId ?? entry.initialPromptByAgent.get(agentId);
		if (options.promptAccepted) entry.initialPromptByAgent.delete(agentId);
		const prompts =
			options.promptAccepted && initialPromptId
				? (thread.optimisticPrompts ?? []).map((p) => (p.id === initialPromptId ? { ...p, settled: true } : p))
				: (thread.optimisticPrompts ?? []);
		const recPrompts = record || options.promptAccepted ? reconcileThreadPrompts(ctx.streamStore, node, agentId, prompts, thread.entries) : null;
		notifyHandoffs = recPrompts?.notifyHandoffs ?? null;

		const hasAssistantOrStream =
			thread.entries.some((item) => entryMessageRole(item) === "assistant") ||
			ctx.streamStore.peekStreamingMessages(node, agentId).length > 0;
		const nextPhase: SpawnPhase | undefined = record
			? hasAssistantOrStream
				? undefined
				: cleaned.runState === "queued"
					? "queued"
					: (options.phase ?? (attachAccepted ? "hydrating" : "attaching"))
			: options.phase !== undefined && thread.entries.length === 0
				? cleaned.runState === "queued"
					? "queued"
					: options.phase
				: thread.spawnPhase;

		const nextThread: AgentThreadState = {
			...thread,
			...(attachAccepted ? { attached: true, hydrationState: "hydrated" as const } : {}),
			...(record
				? {
						generation: cleaned.generation,
						sessionId: cleaned.sessionId || thread.sessionId,
						leafId: cleaned.leafId ?? thread.leafId,
						runState: cleaned.runState,
					}
				: {}),
			...(recPrompts ? { optimisticPrompts: recPrompts.remaining } : {}),
			spawnPhase: nextPhase,
			...(record || attachAccepted ? mergeThreadCommands(thread, options.incomingCommands) : {}),
		};
		if (record || attachAccepted || recPrompts || nextPhase !== thread.spawnPhase) {
			setThread(entry, agentId, nextThread, true);
		}
	}

	if (!record) {
		if (notifyHandoffs || attachAccepted || options.promptAccepted || options.phase !== undefined) {
			ctx.emitWithStream([notifyHandoffs]);
		}
		return entry.agents.find((a) => a.agentId === agentId) ?? cleaned;
	}

	const agentKind: AgentKind = cleaned.kind === "conversation" ? "conversation" : "agent";
	if (options.incomingCommands?.length) ctx.learnedCommands.learn(node, agentKind, options.incomingCommands);
	upsertRawAgent(entry, cleaned);
	reprojectAgents(entry);

	const projectedAgent = entry.agents.find((a) => a.agentId === agentId) ?? cleaned;
	const notifyTelemetry = ctx.streamStore.setTelemetry(node, agentId, projectedAgent.telemetry, projectedAgent.contextUsage, {
		sync: true,
	});

	const queued = record.queuedCommands.splice(0);
	if (record.holdBootstrapQueue) {
		entry.bootstrapPendingAgents.add(agentId);
		if (queued.length > 0) {
			const existingQueue = entry.bootstrapQueues.get(agentId) ?? [];
			existingQueue.push(...queued);
			entry.bootstrapQueues.set(agentId, existingQueue);
		}
	} else if (queued.length > 0) {
		ctx.flushQueuedCommands(node, agentId, queued);
	}

	ctx.emitWithStream([notifyHandoffs, notifyTelemetry]);
	return projectedAgent;
}

export function settlePendingSpawnState(
	node: string,
	entry: NodeEntry,
	agentId: string,
	cancel: boolean,
	streamStore: AgentStreamStore,
): boolean {
	if (cancel && !entry.pendingSpawns.has(agentId) && entry.rawAgents.some((a) => a.agentId === agentId)) return false;
	const record = entry.pendingSpawns.get(agentId);
	entry.initialPromptByAgent.delete(agentId);
	if (cancel) {
		entry.cancelledSpawns.set(agentId, false);
		if (record) record.cancelled = true;
		entry.pendingSpawns.delete(agentId);
	} else {
		entry.pendingSpawns.delete(agentId);
		entry.cancelledSpawns.delete(agentId);
	}
	const removedThread = deleteThread(entry, agentId);
	streamStore.deleteAgent(node, agentId);
	if (record && record.queuedCommands.length > 0) {
		const err = new Error(cancel ? "Thread cancelled before start." : "Failed to start thread.");
		for (const item of record.queuedCommands.splice(0)) item.reject(err);
	}
	if (cancel || record || removedThread) {
		reprojectAgents(entry);
		return true;
	}
	return false;
}

export function clearPendingSpawns(entry: NodeEntry, rejectError?: unknown): void {
	if (rejectError !== undefined) {
		for (const rec of entry.pendingSpawns.values()) {
			for (const q of rec.queuedCommands.splice(0)) q.reject(rejectError);
		}
	}
	entry.pendingSpawns.clear();
	entry.initialPromptByAgent.clear();
	entry.cancelledSpawns.clear();
	entry.prewarmInFlight.clear();
	entry.prewarmCooldownUntil.clear();
}

export function enqueuePendingSpawnCommand(
	entry: NodeEntry,
	agentId: string,
	record: PendingSpawnRecord,
	command: AgentCommand,
	options: CommandAgentOptions | undefined,
	nextPromptId: () => string,
	emit: () => void,
): Promise<AgentCommandResponse> {
	const { id: queuedOptId, added } = appendOptimisticPrompt(entry, agentId, command, options, {
		agent: record.agent,
		waking: true,
		nextPromptId,
	});
	if (added) emit();
	if (command.type === "set_model") {
		record.agent = {
			...record.agent,
			provider: sanitize(command.provider),
			model: sanitize(command.modelId),
			...(command.thinking ? { thinking: sanitize(command.thinking) } : {}),
			...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
		};
		reprojectAgents(entry);
		emit();
	} else if (command.type === "set_thinking_level") {
		record.agent = { ...record.agent, thinking: sanitize(command.level) };
		reprojectAgents(entry);
		emit();
	} else if (command.type === "set_service_tier") {
		record.agent = { ...record.agent, serviceTier: command.serviceTier };
		reprojectAgents(entry);
		emit();
	}
	return new Promise<AgentCommandResponse>((resolve, reject) => {
		record.queuedCommands.push({ command, ...(queuedOptId ? { optPromptId: queuedOptId } : {}), resolve, reject });
	});
}

// --- In-flight dedup & single-flight coalescers ---

export function trackInFlight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
	let tracked: Promise<T> | undefined;
	const promise = run().finally(() => {
		if (map.get(key) === tracked) map.delete(key);
	});
	tracked = promise;
	map.set(key, promise);
	return promise;
}

export function enqueueCoalesced<S extends CoalescerState<T>, T>(
	map: Map<string, S>,
	key: string,
	create: () => S,
	onEnqueue: ((state: S) => void) | undefined,
	step: (state: S) => Promise<T>,
): Promise<T> {
	let state = map.get(key);
	if (!state) {
		state = create();
		map.set(key, state);
	}
	onEnqueue?.(state);
	const promise = new Promise<T>((resolve, reject) => {
		state!.pendingWaiters.push({ resolve, reject });
	});
	if (state.inFlight) {
		state.dirty = true;
		return promise;
	}
	void (async () => {
		state.inFlight = true;
		try {
			while (true) {
				state.dirty = false;
				const waiters = state.pendingWaiters.splice(0);
				try {
					const value = await step(state);
					for (const w of waiters) w.resolve(value);
				} catch (error) {
					for (const w of waiters) w.reject(error);
				}
				if (!state.dirty && state.pendingWaiters.length === 0) break;
			}
		} finally {
			state.inFlight = false;
			if (map.get(key) === state && !state.dirty && state.pendingWaiters.length === 0) map.delete(key);
		}
	})();
	return promise;
}
