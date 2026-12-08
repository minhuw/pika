import {
	type AgentAttachEntry,
	type AgentCommand,
	type AgentInfo,
	type AgentRunState,
	type AgentSlashCommand,
	type OrchestrationStateSnapshot,
	sanitize,
} from "../contract";
import { projectAgents, projectCheckouts, projectTerminals } from "../optimistic-ledger";
import type { AgentStreamStore } from "../stream-store";
import {
	emptyThread,
	estimateLoadedEntriesBytes,
	estimateThreadBytes,
	lastLoadedEntryId,
	mergeThreadCommands,
	reconcileOptimisticPromptsWithEntries,
} from "./normalize";
import {
	type AgentThreadState,
	type CoalescerState,
	type CommandAgentOptions,
	MAX_WARM_ATTACHMENTS,
	MAX_WARM_THREAD_BUDGET_BYTES,
	MAX_WARM_THREADS,
	type NodeEntry,
	type OptimisticUserPrompt,
} from "./types";

// --- Thread map, LRU cache, and warm attachment helpers ---------------------------------------------------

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
	for (const pending of entry.graceDetachTimers.values()) {
		clearTimeout(pending.timer);
	}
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

export function enforceThreadLru(node: string, entry: NodeEntry, streamStore: AgentStreamStore, pinnedAgentId?: string): void {
	const isForeground = (id: string): boolean =>
		id === pinnedAgentId ||
		entry.speculativeByPendingId.has(id) ||
		(entry.agentThreads.get(id)?.optimisticPrompts?.length ?? 0) > 0 ||
		(entry.activeAgentAttachments.has(id) && !entry.graceDetachTimers.has(id)) ||
		entry.attachingAgents.has(id) ||
		entry.prefetchingAgents.has(id);

	const evictFrom = (map: Map<string, AgentThreadState>, id: string): boolean => {
		if (!map.delete(id)) return false;
		entry.threadLru.delete(id);
		entry.agentSyncAttemptedLeaf.delete(id);
		streamStore.deleteAgent(node, id);
		return true;
	};

	// Phase 1: Enforce ~32 MiB byte budget by shedding `loadedEntries` blobs first.
	let totalBytes = 0;
	const sizes = new Map<string, number>();
	for (const [id, thread] of entry.agentThreads) {
		const sz = estimateThreadBytes(thread);
		sizes.set(id, sz);
		totalBytes += sz;
	}
	if (totalBytes > MAX_WARM_THREAD_BUDGET_BYTES) {
		let nextMap: Map<string, AgentThreadState> | undefined;
		for (const id of entry.threadLru) {
			if (totalBytes <= MAX_WARM_THREAD_BUDGET_BYTES) break;
			if (isForeground(id)) continue;
			const thread = (nextMap ?? entry.agentThreads).get(id);
			if (!thread || Object.keys(thread.loadedEntries).length === 0) continue;
			const blobBytes = estimateLoadedEntriesBytes(thread.loadedEntries);
			if (blobBytes <= 0) continue;
			nextMap ??= new Map(entry.agentThreads);
			nextMap.set(id, { ...thread, loadedEntries: {} });
			sizes.set(id, Math.max(0, (sizes.get(id) ?? 0) - blobBytes));
			totalBytes -= blobBytes;
		}
		if (totalBytes > MAX_WARM_THREAD_BUDGET_BYTES) {
			for (const id of [...entry.threadLru]) {
				if (totalBytes <= MAX_WARM_THREAD_BUDGET_BYTES) break;
				if (isForeground(id) || entry.activeAgentAttachments.has(id)) continue;
				nextMap ??= new Map(entry.agentThreads);
				if (evictFrom(nextMap, id)) totalBytes -= sizes.get(id) ?? 0;
			}
		}
		if (nextMap) entry.agentThreads = nextMap;
	}

	// Phase 2: Enforce bounded 24-thread LRU count cap (evicting oldest detached threads first).
	if (entry.agentThreads.size > MAX_WARM_THREADS) {
		const nextMap = new Map(entry.agentThreads);
		for (const id of [...entry.threadLru]) {
			if (nextMap.size <= MAX_WARM_THREADS) break;
			if (isForeground(id) || entry.activeAgentAttachments.has(id)) continue;
			evictFrom(nextMap, id);
		}
		entry.agentThreads = nextMap;
	}
}

export function markThreadLoading(entry: NodeEntry, agentId: string): boolean {
	const existing = entry.agentThreads.get(agentId);
	if (existing?.hydrationState === "hydrated") return false;
	const base =
		existing ??
		emptyThread(
			agentId,
			false,
			entry.rawAgents.find((a) => a.agentId === agentId),
		);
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
	entry.initialPromptByNonce.clear();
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

// --- Projection & raw agent helpers -----------------------------------------------------------------------

export function buildProjectedAgents(entry: NodeEntry): AgentInfo[] {
	const projectedReal = projectAgents(entry.rawAgents, entry.ledger, entry.agentThreads);
	if (entry.speculativeByPendingId.size === 0) return projectedReal;
	const speculativeAgents: AgentInfo[] = [];
	for (const rec of entry.speculativeByPendingId.values()) {
		if (!rec.cancelled) speculativeAgents.push(rec.agent);
	}
	if (speculativeAgents.length === 0) return projectedReal;
	speculativeAgents.reverse();
	return [...speculativeAgents, ...projectedReal];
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
	override?: {
		swarmBoard?: Record<string, unknown> | undefined;
		orchestrationState?: OrchestrationStateSnapshot | undefined;
	},
): AgentThreadState {
	const extras = streamStore.peekExtras(node, agentId);
	const hasSwarmOverride = override !== undefined && "swarmBoard" in override;
	const hasOrchOverride = override !== undefined && "orchestrationState" in override;
	return {
		...thread,
		...(extras.subagentsTelemetry !== undefined ? { subagentsTelemetry: extras.subagentsTelemetry } : {}),
		herderRuns: Object.keys(extras.herderRuns).length > 0 ? extras.herderRuns : thread.herderRuns,
		...(extras.councils !== undefined ? { councils: extras.councils } : {}),
		...(hasSwarmOverride
			? { swarmBoard: override.swarmBoard }
			: extras.swarmBoard !== undefined
				? { swarmBoard: extras.swarmBoard }
				: {}),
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
	cfg: {
		agent?: AgentInfo;
		waking?: boolean;
		updateBaselineIfExists?: boolean;
		nextPromptId: () => string;
	},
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
			(runState === "hibernated" || runState === "interrupted" || runState === "queued" || existingThread.speculativePhase !== undefined);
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

// --- In-flight dedup & single-flight coalescers -----------------------------------------------------------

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
