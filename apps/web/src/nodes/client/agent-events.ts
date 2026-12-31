import type { NodeChannel } from "../channel";
import {
	type AgentAttachEntry,
	type AgentEventPayload,
	type AgentInfo,
	type AgentKind,
	type AgentSlashCommand,
	type Checkout,
	type NodeEvent,
	type Results,
	type SessionEntryRecord,
	sanitize,
	type TerminalInfo,
} from "../contract";
import { sharedFileListCache } from "../file-list-cache";
import { extractApprovalResolutionRequestId } from "../optimistic-ledger";
import { type LearnedSlashCommandsStore, sanitizeSlashCommands, slashCommandsEqual } from "../slash-commands";
import type { AgentStreamStore } from "../stream-store";
import { hydrateOrchestrationFromEntries, normalizeOrchestrationSnapshot, patchOrchestrationFromEntry } from "../workspace/orchestration";
import {
	agentStructuralEqual,
	applyGapSafeEntry,
	asRecord,
	cleanAgent,
	cleanSessionInfoName,
	cleanTerminal,
	emptyThread,
	entryMessageRole,
	estimateEntryBytes,
	hasEntryId,
	latestSessionInfoName,
	mergeEntriesById,
	mergeThreadCommands,
	normalizeRunState,
	parsePendingRequests,
	reconcileOptimisticPromptsWithEntries,
	withAgentSessionName,
} from "./normalize";
import {
	buildProjectedAgents,
	maybeResetPrewarmCooldown,
	mergeStreamExtras,
	reconcileThreadPrompts,
	reprojectAgents,
	reprojectTerminals,
	setThread,
	syncThreadRunState,
	touchThreadLru,
	updateRawAgent,
	upsertRawAgent,
} from "./thread-cache";
import {
	type AgentNoticeItem,
	type AgentThreadState,
	FS_MUTATING_TOOLS,
	MAX_THREAD_NOTICES,
	type NodeEntry,
	type OptimisticUserPrompt,
	type SpawnPhase,
	THREAD_LRU_CHECK_INTERVAL,
} from "./types";

const LARGE_ENTRY_LRU_THRESHOLD_BYTES = 64 * 1024;

function appendBoundedNotice(existing: readonly AgentNoticeItem[], next: AgentNoticeItem): AgentNoticeItem[] {
	const merged = [...existing, next];
	return merged.length > MAX_THREAD_NOTICES ? merged.slice(merged.length - MAX_THREAD_NOTICES) : merged;
}

export interface AgentReducerContext {
	streamStore: AgentStreamStore;
	learnedCommands: LearnedSlashCommandsStore;
	getEntry: (node: string) => NodeEntry;
	peekEntry: (node: string) => NodeEntry | undefined;
	getChannel: (node: string) => NodeChannel | undefined;
	emit: () => void;
	emitWithStream: (streamNotifiers: Array<(() => void) | null | undefined>) => void;
	emitThreadOnly: (node: string, agentId: string, streamNotifiers: Array<(() => void) | null | undefined>) => void;
	enforceBudgets: (node: string, pinnedAgentId?: string, opts?: { inPlaceMap?: boolean }) => void;
	maybeCatchUpThread: (node: string, agentId: string, expectedLeafId: string | null | undefined) => void;
	resyncRotatedAgent: (node: string, agentId: string) => void;
}

export function commitAttachResult(
	ctx: AgentReducerContext,
	node: string,
	entry: NodeEntry,
	agentId: string,
	result: Results["agent.attach"],
	meta: { channel?: NodeChannel; afterEntryId?: string; resetEntries: boolean; stillAttached: boolean },
): Results["agent.attach"] {
	const cleanedPending = parsePendingRequests(result.pendingRequests);
	const cleanedCommands = Array.isArray(result.availableCommands) ? sanitizeSlashCommands(result.availableCommands) : undefined;
	const runState = normalizeRunState(result.runState);
	const prevRawBeforeAttach = entry.rawAgents.find((a) => a.agentId === agentId);
	maybeResetPrewarmCooldown(entry, agentId, prevRawBeforeAttach?.runState, runState);

	if (result.agent) {
		const cleanedAgent = cleanAgent({ ...result.agent, runState, pendingRequests: cleanedPending });
		upsertRawAgent(entry, cleanedAgent);
	} else {
		updateRawAgent(entry, agentId, (existingRaw) => ({
			...existingRaw,
			generation: result.generation,
			sessionId: typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : existingRaw.sessionId,
			leafId: result.leafId !== undefined ? result.leafId : existingRaw.leafId,
			runState,
			pendingRequests: cleanedPending,
		}));
	}

	const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
	const agentKind: AgentKind = rawAgent?.kind === "conversation" ? "conversation" : "agent";
	if (cleanedCommands && cleanedCommands.length > 0) {
		ctx.learnedCommands.learn(node, agentKind, cleanedCommands);
	}

	const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, false, rawAgent);
	const nextSessionId = typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : current.sessionId;
	const sessionChanged = Boolean(nextSessionId && current.sessionId && nextSessionId !== current.sessionId);
	const replaceEntries = result.resync || meta.resetEntries || !meta.afterEntryId || sessionChanged;
	const nextEntries = replaceEntries ? [...result.entries] : mergeEntriesById(current.entries, result.entries, false);
	if (rawAgent && !rawAgent.name) {
		const fallbackName = latestSessionInfoName(nextEntries);
		if (fallbackName) updateRawAgent(entry, agentId, (item) => withAgentSessionName(item, fallbackName));
	}
	const nextLeafId = result.leafId !== undefined ? result.leafId : current.leafId;

	// Retire in-memory resolvedApprovals that now exist as persisted `pika.approval_resolution` entries.
	const persistedApprovalIds = new Set<string>();
	const approvalHandoffs: Array<{ entryId: string; liveKey: string }> = [];
	for (const item of nextEntries) {
		const reqId = extractApprovalResolutionRequestId(item);
		if (reqId) {
			persistedApprovalIds.add(reqId);
			approvalHandoffs.push({ entryId: item.id, liveKey: `${agentId}:${reqId}` });
		}
	}
	const baseResolved = sessionChanged ? [] : (current.resolvedApprovals ?? []);
	const nextResolvedApprovals =
		persistedApprovalIds.size > 0 ? baseResolved.filter((rec) => !persistedApprovalIds.has(rec.requestId)) : baseResolved;

	const reconciledPrompts = reconcileOptimisticPromptsWithEntries(
		sessionChanged ? [] : (current.optimisticPrompts ?? []),
		agentId,
		nextEntries,
	);
	const nextOptimisticPrompts = reconciledPrompts.remaining;
	const promptHandoffs = reconciledPrompts.matched;

	if (nextLeafId && hasEntryId(nextEntries, nextLeafId)) {
		entry.agentSyncAttemptedLeaf.delete(agentId);
	} else if (nextLeafId && result.entries.length === 0 && !result.resync) {
		entry.agentSyncAttemptedLeaf.set(agentId, nextLeafId);
	}
	const notifyResync =
		result.resync || sessionChanged || meta.resetEntries
			? ctx.streamStore.prepareHandoffSync(node, agentId, { clearsStreaming: true, clearsBash: true })
			: null;
	const extras = ctx.streamStore.peekExtras(node, agentId);
	const nextStreamingMessages = result.resync || sessionChanged ? [] : ctx.streamStore.peekStreamingMessages(node, agentId);
	const hasAssistantEntry = nextEntries.some((item) => entryMessageRole(item) === "assistant");
	const nextSpawnPhase: SpawnPhase | undefined =
		hasAssistantEntry || nextStreamingMessages.length > 0 || (runState === "idle" && nextOptimisticPrompts.length === 0)
			? undefined
			: current.spawnPhase === "attaching"
				? "hydrating"
				: current.spawnPhase;
	const rawHasSwarmMode = rawAgent?.sessionModes?.some((m) => m.trim().toLowerCase() === "swarm") ?? false;
	const persistedOrch = hydrateOrchestrationFromEntries(nextEntries, nextSessionId, rawHasSwarmMode);
	let notifyOrch: (() => void) | null = null;
	if (persistedOrch && (sessionChanged || !extras.orchestrationState)) {
		notifyOrch = ctx.streamStore.applyOrchestrationState(node, agentId, persistedOrch, { sync: true });
	} else if (sessionChanged && !persistedOrch) {
		notifyOrch = ctx.streamStore.applyOrchestrationState(node, agentId, undefined, { sync: true });
	}
	const resolvedOrch = sessionChanged ? persistedOrch : (extras.orchestrationState ?? persistedOrch ?? current.orchestrationState);
	const nextThread: AgentThreadState = mergeStreamExtras(
		ctx.streamStore,
		node,
		agentId,
		{
			...current,
			attached: meta.stillAttached,
			hydrationState: "hydrated",
			rotating: false,
			generation: result.generation,
			sessionId: nextSessionId,
			leafId: nextLeafId,
			entries: nextEntries,
			hasMoreBefore: replaceEntries ? result.hasMoreBefore : current.hasMoreBefore,
			resync: result.resync,
			runState,
			inflight: result.inflight ?? undefined,
			streamingMessages: nextStreamingMessages,
			bashExecutions: result.resync || sessionChanged ? [] : ctx.streamStore.peekBashExecutions(node, agentId),
			loadedEntries: sessionChanged ? {} : current.loadedEntries,
			resolvedApprovals: nextResolvedApprovals,
			optimisticPrompts: nextOptimisticPrompts,
			spawnPhase: nextSpawnPhase,
			...(runState !== "interrupted" ? { hostExit: undefined } : {}),
			...mergeThreadCommands(current, cleanedCommands),
		},
		{ orchestrationState: resolvedOrch },
	);
	setThread(entry, agentId, nextThread, true);
	reprojectAgents(entry);
	syncThreadRunState(entry, agentId);
	ctx.enforceBudgets(node, agentId);

	const projectedAgent = entry.agents.find((a) => a.agentId === agentId);
	const notifyTelemetry = projectedAgent
		? ctx.streamStore.setTelemetry(node, agentId, projectedAgent.telemetry, projectedAgent.contextUsage, { sync: true })
		: null;
	const allHandoffs = [...approvalHandoffs, ...promptHandoffs.map((h) => ({ entryId: h.entryId, liveKey: h.promptId }))];
	const notifyHandoffs =
		allHandoffs.length > 0
			? () => {
					for (const h of allHandoffs) {
						ctx.streamStore.recordHandoffKey(node, agentId, h.entryId, h.liveKey, { sync: true });
					}
				}
			: null;
	ctx.emitWithStream([notifyResync, notifyOrch, notifyTelemetry, notifyHandoffs]);
	return {
		...result,
		pendingRequests: projectedAgent?.pendingRequests ?? cleanedPending,
		...(projectedAgent ? { agent: projectedAgent } : result.agent ? { agent: cleanAgent(result.agent) } : {}),
		...(cleanedCommands !== undefined ? { availableCommands: cleanedCommands } : {}),
	};
}

export function upsertAgentState(
	ctx: AgentReducerContext,
	node: string,
	agent: AgentInfo,
	options: { incomingCommands?: AgentSlashCommand[]; forceEmit?: boolean } = {},
): void {
	const { incomingCommands, forceEmit = false } = options;
	const entry = ctx.getEntry(node);
	const prevRaw = entry.rawAgents.find((item) => item.agentId === agent.agentId);
	maybeResetPrewarmCooldown(entry, agent.agentId, prevRaw?.runState, agent.runState);
	const prevProjected = entry.agents.find((item) => item.agentId === agent.agentId);
	const existingThread = entry.agentThreads.get(agent.agentId);
	upsertRawAgent(entry, agent);

	const agentKind: AgentKind = agent.kind === "conversation" ? "conversation" : "agent";
	const learnedChanged =
		incomingCommands && incomingCommands.length > 0 ? ctx.learnedCommands.learn(node, agentKind, incomingCommands) : false;

	const nextAgents = buildProjectedAgents(entry);
	const effectiveAgent = nextAgents.find((item) => item.agentId === agent.agentId);

	// Agent is currently hidden by an active `delete` tombstone: keep `rawAgents` fresh without un-hiding.
	if (!effectiveAgent) {
		entry.agents = nextAgents;
		entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
		if (forceEmit || learnedChanged) ctx.emit();
		return;
	}

	const commandsChanged =
		incomingCommands !== undefined &&
		existingThread !== undefined &&
		!slashCommandsEqual(existingThread.availableCommands, incomingCommands);

	if (!forceEmit && prevProjected && !learnedChanged && !commandsChanged && agentStructuralEqual(prevProjected, effectiveAgent)) {
		const threadInSync =
			!existingThread ||
			(existingThread.runState === effectiveAgent.runState &&
				existingThread.generation === effectiveAgent.generation &&
				(!effectiveAgent.sessionId || existingThread.sessionId === effectiveAgent.sessionId) &&
				(effectiveAgent.leafId === null || existingThread.leafId === effectiveAgent.leafId));
		if (threadInSync) {
			if (
				prevProjected.updatedAt !== effectiveAgent.updatedAt ||
				prevProjected.telemetry !== effectiveAgent.telemetry ||
				prevProjected.contextUsage !== effectiveAgent.contextUsage
			) {
				entry.agents = nextAgents;
			}
			if (
				entry.activeAgentAttachments.has(effectiveAgent.agentId) ||
				entry.agentThreads.has(effectiveAgent.agentId) ||
				ctx.streamStore.hasSubscribers(node, effectiveAgent.agentId) ||
				ctx.streamStore.hasTelemetrySubscribers(node, effectiveAgent.agentId) ||
				ctx.streamStore.hasBucket(node, effectiveAgent.agentId)
			) {
				ctx.streamStore.setTelemetry(node, effectiveAgent.agentId, effectiveAgent.telemetry, effectiveAgent.contextUsage);
			}
			const nextLeafId = effectiveAgent.leafId ?? existingThread?.leafId;
			if (effectiveAgent.runState === "idle" && existingThread?.attached && nextLeafId && !hasEntryId(existingThread.entries, nextLeafId)) {
				ctx.maybeCatchUpThread(node, effectiveAgent.agentId, nextLeafId);
			}
			return;
		}
	}

	entry.agents = nextAgents;
	entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
	let triggerResyncForRotation = false;
	let catchUpLeafId: string | undefined;
	let notifyStream: (() => void) | null = null;
	if (existingThread) {
		const rotatedSession = Boolean(
			effectiveAgent.sessionId && existingThread.sessionId && effectiveAgent.sessionId !== existingThread.sessionId,
		);
		const cmdFields = mergeThreadCommands(existingThread, incomingCommands);
		const baseUpdate = {
			...existingThread,
			generation: effectiveAgent.generation,
			runState: effectiveAgent.runState,
			...(effectiveAgent.runState !== "interrupted" ? { hostExit: undefined } : {}),
			...cmdFields,
		};
		let updatedThread: AgentThreadState;
		if (rotatedSession) {
			entry.agentSyncAttemptedLeaf.delete(effectiveAgent.agentId);
			notifyStream = ctx.streamStore.prepareHandoffSync(node, effectiveAgent.agentId, {
				clearsStreaming: true,
				clearsBash: true,
			});
			const canAtomicSwap =
				existingThread.attached && entry.activeAgentAttachments.has(effectiveAgent.agentId) && Boolean(ctx.getChannel(node));
			if (canAtomicSwap) {
				updatedThread = {
					...baseUpdate,
					sessionId: effectiveAgent.sessionId,
					leafId: effectiveAgent.leafId ?? null,
					rotating: true,
					streamingMessages: [],
					bashExecutions: [],
				};
				triggerResyncForRotation = true;
			} else {
				updatedThread = {
					...baseUpdate,
					sessionId: effectiveAgent.sessionId,
					leafId: effectiveAgent.leafId ?? null,
					entries: [],
					hasMoreBefore: false,
					resync: false,
					hydrationState: "unloaded",
					rotating: false,
					streamingMessages: [],
					bashExecutions: [],
					loadedEntries: {},
					resolvedApprovals: [],
				};
			}
		} else {
			const nextLeafId = effectiveAgent.leafId ?? existingThread.leafId;
			const nextSpawnPhase: SpawnPhase | undefined =
				existingThread.spawnPhase === undefined
					? undefined
					: effectiveAgent.runState === "queued"
						? "queued"
						: effectiveAgent.runState !== "running"
							? undefined
							: existingThread.spawnPhase;
			updatedThread = {
				...baseUpdate,
				sessionId: effectiveAgent.sessionId || existingThread.sessionId,
				leafId: nextLeafId,
				spawnPhase: nextSpawnPhase,
			};
			if (effectiveAgent.runState === "idle" && existingThread.attached && nextLeafId && !hasEntryId(existingThread.entries, nextLeafId)) {
				catchUpLeafId = nextLeafId;
			}
		}
		setThread(entry, effectiveAgent.agentId, updatedThread);
	}
	const shouldPushTelemetry =
		entry.activeAgentAttachments.has(effectiveAgent.agentId) ||
		entry.agentThreads.has(effectiveAgent.agentId) ||
		ctx.streamStore.hasSubscribers(node, effectiveAgent.agentId) ||
		ctx.streamStore.hasTelemetrySubscribers(node, effectiveAgent.agentId) ||
		ctx.streamStore.hasBucket(node, effectiveAgent.agentId);
	const notifyTelemetry = shouldPushTelemetry
		? ctx.streamStore.setTelemetry(node, effectiveAgent.agentId, effectiveAgent.telemetry, effectiveAgent.contextUsage, { sync: true })
		: null;
	ctx.emitWithStream([notifyStream ?? notifyTelemetry]);
	if (triggerResyncForRotation && ctx.getChannel(node) && !entry.attachingAgents.has(effectiveAgent.agentId)) {
		ctx.resyncRotatedAgent(node, effectiveAgent.agentId);
	} else if (catchUpLeafId) {
		ctx.maybeCatchUpThread(node, effectiveAgent.agentId, catchUpLeafId);
	}
}

export function applyAgentEvent(ctx: AgentReducerContext, node: string, agentId: string, event: AgentEventPayload): void {
	switch (event.type) {
		case "message_update": {
			const messageId = typeof event.messageId === "string" ? event.messageId : "streaming";
			const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
			const kind = typeof event.kind === "string" ? event.kind : "text_delta";
			const delta = typeof event.delta === "string" ? event.delta : "";
			const toolName = typeof event.toolName === "string" && event.toolName ? sanitize(event.toolName) : undefined;
			ctx.streamStore.appendMessageUpdate(node, agentId, {
				messageId,
				contentIndex,
				kind,
				delta,
				...(toolName ? { toolName } : {}),
			});
			return;
		}
		case "bash_execution_update": {
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			const command = typeof event.command === "string" ? sanitize(event.command) : undefined;
			const delta = typeof event.delta === "string" ? event.delta : "";
			const stream = event.stream === "stderr" ? "stderr" : "stdout";
			const key = toolCallId ?? command ?? "bash";
			ctx.streamStore.appendBashUpdate(node, agentId, {
				id: key,
				...(toolCallId !== undefined ? { toolCallId } : {}),
				...(command !== undefined ? { command } : {}),
				delta,
				stream,
			});
			return;
		}
		case "processes_state": {
			if (Array.isArray(event.processes)) {
				ctx.streamStore.setProcesses(
					node,
					agentId,
					event.processes.filter((p): p is Record<string, unknown> => asRecord(p) !== undefined),
				);
			}
			return;
		}
		case "tool_execution_end": {
			const toolName = typeof event.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
			if (FS_MUTATING_TOOLS.has(toolName)) {
				const entry = ctx.peekEntry(node);
				if (entry?.files) {
					const home = entry.link.kind === "ready" ? entry.link.welcome.home : undefined;
					const cwd = entry.rawAgents.find((a) => a.agentId === agentId)?.cwd;
					sharedFileListCache.markStale(entry.files, cwd, home ? { home } : undefined);
				}
			}
			return;
		}
	}

	const entry = ctx.getEntry(node);
	const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
	const existing = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), rawAgent);
	let nextThread: AgentThreadState = existing;
	let notifyStream: (() => void) | null = null;
	let notifyApprovalHandoff: (() => void) | null = null;
	let notifyPromptHandoff: (() => void) | null = null;
	let structuralChanged = false;
	let threadOnlyEmit = false;

	const reconcilePromptsForEntries = (
		prompts: readonly OptimisticUserPrompt[] | undefined,
		nextEntries: readonly AgentAttachEntry[],
	): readonly OptimisticUserPrompt[] => {
		const rec = reconcileThreadPrompts(ctx.streamStore, node, agentId, prompts, nextEntries);
		if (rec.notifyHandoffs) {
			const prevNotify = notifyPromptHandoff;
			const nextNotify = rec.notifyHandoffs;
			notifyPromptHandoff = () => {
				prevNotify?.();
				nextNotify();
			};
		}
		return rec.remaining;
	};

	const withStreamExtras = (thread: AgentThreadState): AgentThreadState => mergeStreamExtras(ctx.streamStore, node, agentId, thread);

	switch (event.type) {
		case "entry_appended": {
			const rawEntry = asRecord(event.entry);
			if (rawEntry && typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
				const record = rawEntry as SessionEntryRecord;
				const hadThread = entry.agentThreads.has(agentId);
				const parentId = typeof record.parentId === "string" && record.parentId.length > 0 ? record.parentId : null;
				const hasGap = parentId !== null && !hasEntryId(existing.entries, parentId);
				if (hasGap && existing.attached && entry.activeAgentAttachments.has(agentId) && ctx.getChannel(node)) {
					nextThread = withStreamExtras({
						...existing,
						leafId: record.id,
						streamingMessages: ctx.streamStore.peekStreamingMessages(node, agentId),
						bashExecutions: ctx.streamStore.peekBashExecutions(node, agentId),
					});
					updateRawAgent(entry, agentId, (item) => ({ ...item, leafId: record.id }));
					reprojectAgents(entry);
					structuralChanged = true;
					threadOnlyEmit = hadThread;
					queueMicrotask(() => ctx.maybeCatchUpThread(node, agentId, record.id));
					break;
				}
				const role = entryMessageRole(record);
				const clearsStreaming = role === "assistant";
				const clearsBash = role === "assistant" || role === "toolResult" || role === "bashExecution";
				if (clearsStreaming || clearsBash) {
					notifyStream = ctx.streamStore.prepareHandoffSync(node, agentId, {
						...(clearsStreaming ? { entryId: record.id } : {}),
						clearsStreaming,
						clearsBash,
					});
				}
				const resolvedReqId = extractApprovalResolutionRequestId(record);
				let nextResolvedApprovals = existing.resolvedApprovals ?? [];
				if (resolvedReqId) {
					notifyApprovalHandoff = () =>
						ctx.streamStore.recordHandoffKey(node, agentId, record.id, `${agentId}:${resolvedReqId}`, { sync: true });
					if (nextResolvedApprovals.some((r) => r.requestId === resolvedReqId)) {
						nextResolvedApprovals = nextResolvedApprovals.filter((r) => r.requestId !== resolvedReqId);
					}
				}
				const entries = mergeEntriesById(existing.entries, [record], false);
				const nextOptimisticPrompts = reconcilePromptsForEntries(existing.optimisticPrompts, entries);
				entry.agentSyncAttemptedLeaf.delete(agentId);
				const prevOrch = ctx.streamStore.peekExtras(node, agentId).orchestrationState ?? existing.orchestrationState;
				const patchedOrch = patchOrchestrationFromEntry(prevOrch, record, entries, existing.sessionId);
				if (patchedOrch) {
					const notifyOrch = ctx.streamStore.applyOrchestrationState(node, agentId, patchedOrch, { sync: true });
					if (notifyOrch) {
						const prevStream = notifyStream;
						notifyStream = () => {
							prevStream?.();
							notifyOrch();
						};
					}
				}
				nextThread = withStreamExtras({
					...existing,
					entries,
					leafId: record.id,
					resolvedApprovals: nextResolvedApprovals,
					optimisticPrompts: nextOptimisticPrompts,
					...(patchedOrch ? { orchestrationState: patchedOrch } : {}),
					...(role === "assistant" ? { spawnPhase: undefined } : {}),
					streamingMessages: clearsStreaming ? [] : ctx.streamStore.peekStreamingMessages(node, agentId),
					bashExecutions: clearsBash ? [] : ctx.streamStore.peekBashExecutions(node, agentId),
				});
				const sessionInfoUpdate = record.type === "session_info";
				const nextSessionName = sessionInfoUpdate ? cleanSessionInfoName(record.name) : undefined;
				const railAffecting =
					!hadThread || sessionInfoUpdate || existing.spawnPhase !== nextThread.spawnPhase || existing.runState !== nextThread.runState;
				updateRawAgent(entry, agentId, (item) => {
					const updated = { ...item, leafId: record.id };
					return sessionInfoUpdate ? withAgentSessionName(updated, nextSessionName) : updated;
				});
				if (railAffecting) {
					reprojectAgents(entry);
				} else {
					const idx = entry.agents.findIndex((a) => a.agentId === agentId);
					if (idx >= 0) {
						const prev = entry.agents[idx]!;
						if (prev.leafId !== record.id) {
							entry.agents[idx] = { ...prev, leafId: record.id };
						}
					}
					threadOnlyEmit = true;
				}
				structuralChanged = true;
				entry.appendedSinceLruCheck += 1;
				const needsLruCheck =
					entry.appendedSinceLruCheck >= THREAD_LRU_CHECK_INTERVAL || estimateEntryBytes(record) >= LARGE_ENTRY_LRU_THRESHOLD_BYTES;
				if (needsLruCheck) {
					entry.appendedSinceLruCheck = 0;
				}
				if (threadOnlyEmit) {
					entry.agentThreads.set(agentId, nextThread);
					touchThreadLru(entry, agentId);
					if (needsLruCheck) ctx.enforceBudgets(node, agentId, { inPlaceMap: true });
					ctx.emitThreadOnly(node, agentId, [notifyStream, notifyApprovalHandoff, notifyPromptHandoff]);
					return;
				}
				setThread(entry, agentId, nextThread, true);
				if (needsLruCheck) ctx.enforceBudgets(node, agentId);
				ctx.emitWithStream([notifyStream, notifyApprovalHandoff, notifyPromptHandoff]);
				return;
			}
			break;
		}
		case "session_info_changed": {
			const nextName = cleanSessionInfoName((event as { name?: unknown }).name);
			if (updateRawAgent(entry, agentId, (item) => withAgentSessionName(item, nextName))) {
				reprojectAgents(entry);
				structuralChanged = true;
			}
			break;
		}
		case "orchestration_state": {
			const normalized = normalizeOrchestrationSnapshot((event as { snapshot?: unknown }).snapshot);
			if (normalized) {
				notifyStream = ctx.streamStore.applyOrchestrationState(node, agentId, normalized, { sync: true });
				nextThread = mergeStreamExtras(ctx.streamStore, node, agentId, existing, {
					orchestrationState: normalized,
				});
				structuralChanged = true;
			}
			break;
		}
		case "message_end": {
			const { entries, leafId, appended } = applyGapSafeEntry(
				existing.entries,
				existing.leafId,
				event.entry,
				Boolean(existing.attached && ctx.getChannel(node)),
			);
			const rawMsg = asRecord(event.message);
			const msgRole = typeof rawMsg?.role === "string" ? rawMsg.role : undefined;
			const clearsStreaming = !msgRole || msgRole === "assistant";
			const clearsBash = clearsStreaming || msgRole === "toolResult" || msgRole === "bashExecution";
			if (clearsStreaming || clearsBash) {
				notifyStream = ctx.streamStore.prepareHandoffSync(node, agentId, {
					...(appended && clearsStreaming ? { entryId: appended.id } : {}),
					clearsStreaming,
					clearsBash,
				});
			}
			nextThread = withStreamExtras({
				...existing,
				entries,
				leafId,
				optimisticPrompts: reconcilePromptsForEntries(existing.optimisticPrompts, entries),
				...(clearsStreaming ? { spawnPhase: undefined } : {}),
				streamingMessages: clearsStreaming ? [] : ctx.streamStore.peekStreamingMessages(node, agentId),
				bashExecutions: clearsBash ? [] : ctx.streamStore.peekBashExecutions(node, agentId),
			});
			structuralChanged = true;
			break;
		}
		case "turn_end":
		case "agent_end":
		case "agent_settled": {
			if (event.type === "turn_end" && entry.files) {
				const home = entry.link.kind === "ready" ? entry.link.welcome.home : undefined;
				sharedFileListCache.markStale(entry.files, rawAgent?.cwd, home ? { home } : undefined);
			}
			const { entries, leafId, appended } = applyGapSafeEntry(
				existing.entries,
				existing.leafId,
				event.entry,
				Boolean(existing.attached && ctx.getChannel(node)),
			);
			const assistantEntryId = appended && entryMessageRole(appended) === "assistant" ? appended.id : undefined;
			notifyStream = ctx.streamStore.prepareHandoffSync(node, agentId, {
				...(assistantEntryId ? { entryId: assistantEntryId } : {}),
				clearsStreaming: true,
				clearsBash: true,
			});
			const notices =
				event.aborted === true
					? appendBoundedNotice(existing.notices, {
							id: `abort-${Date.now()}-${existing.notices.length}`,
							tone: "info",
							message: "Turn aborted",
						})
					: existing.notices;
			nextThread = withStreamExtras({
				...existing,
				entries,
				leafId,
				optimisticPrompts: reconcilePromptsForEntries(existing.optimisticPrompts, entries),
				spawnPhase: undefined,
				streamingMessages: [],
				bashExecutions: [],
				notices,
			});
			structuralChanged = true;
			const expectedLeaf = leafId ?? rawAgent?.leafId;
			if (expectedLeaf && !hasEntryId(entries, expectedLeaf)) {
				queueMicrotask(() => ctx.maybeCatchUpThread(node, agentId, expectedLeaf));
			}
			break;
		}
		case "host_exit": {
			const code = typeof event.code === "number" ? event.code : null;
			const signal = typeof event.signal === "string" ? sanitize(event.signal) : null;
			notifyStream = ctx.streamStore.prepareHandoffSync(node, agentId, { clearsStreaming: true, clearsBash: true });
			nextThread = withStreamExtras({
				...existing,
				runState: "interrupted",
				spawnPhase: undefined,
				streamingMessages: [],
				bashExecutions: [],
				hostExit: { code, signal, lostRun: event.lostRun === true },
			});
			updateRawAgent(entry, agentId, (item) => ({
				...item,
				runState: "interrupted",
				pendingRequests: [],
				exited: { code, signal },
			}));
			reprojectAgents(entry);
			structuralChanged = true;
			break;
		}
		case "extension_ui_request": {
			const parsed = parsePendingRequests([event.request ?? event])[0];
			if (parsed) {
				updateRawAgent(entry, agentId, (item) => ({
					...item,
					runState: "waiting_approval",
					pendingRequests: [...item.pendingRequests.filter((req) => req.id !== parsed.id), parsed],
				}));
				reprojectAgents(entry);
				const projected = entry.agents.find((a) => a.agentId === agentId);
				nextThread = withStreamExtras({
					...existing,
					runState: projected?.runState ?? "waiting_approval",
					streamingMessages: ctx.streamStore.peekStreamingMessages(node, agentId),
					bashExecutions: ctx.streamStore.peekBashExecutions(node, agentId),
				});
				structuralChanged = true;
			}
			break;
		}
		case "extension_ui_resolved": {
			const reqId = typeof event.requestId === "string" ? event.requestId : typeof event.id === "string" ? event.id : undefined;
			if (reqId) {
				updateRawAgent(entry, agentId, (item) =>
					item.pendingRequests.some((req) => req.id === reqId)
						? { ...item, pendingRequests: item.pendingRequests.filter((req) => req.id !== reqId) }
						: item,
				);
				reprojectAgents(entry);
				structuralChanged = true;
			}
			break;
		}
		case "extension_error":
		case "error": {
			const message = sanitize(
				typeof event.error === "string" ? event.error : typeof event.message === "string" ? event.message : "Agent error",
			);
			nextThread = withStreamExtras({
				...existing,
				spawnPhase: undefined,
				streamingMessages: ctx.streamStore.peekStreamingMessages(node, agentId),
				bashExecutions: ctx.streamStore.peekBashExecutions(node, agentId),
				notices: appendBoundedNotice(existing.notices, {
					id: `err-${Date.now()}-${existing.notices.length}`,
					tone: "error",
					title: "Agent error",
					message,
				}),
			});
			structuralChanged = true;
			break;
		}
		case "event_truncated": {
			if (existing.attached && entry.activeAgentAttachments.has(agentId) && ctx.getChannel(node)) {
				const expectedLeaf =
					typeof event.leafId === "string" && event.leafId.length > 0 ? event.leafId : (rawAgent?.leafId ?? existing.leafId);
				if (expectedLeaf && !hasEntryId(existing.entries, expectedLeaf)) {
					entry.agentSyncAttemptedLeaf.delete(agentId);
					queueMicrotask(() => ctx.maybeCatchUpThread(node, agentId, expectedLeaf));
				} else if (event.resync === true && !entry.attachingAgents.has(agentId)) {
					const originalType = typeof event.originalType === "string" ? event.originalType : "";
					if (
						originalType === "entry_appended" ||
						originalType === "message_end" ||
						originalType === "turn_end" ||
						originalType === "agent_end" ||
						originalType === "agent_settled"
					) {
						queueMicrotask(() => ctx.resyncRotatedAgent(node, agentId));
					}
				}
			}
			return;
		}
		default:
			return;
	}

	if (!structuralChanged && !notifyStream && !notifyApprovalHandoff && !notifyPromptHandoff) return;
	if (threadOnlyEmit) {
		entry.agentThreads.set(agentId, nextThread);
		touchThreadLru(entry, agentId);
		ctx.emitThreadOnly(node, agentId, [notifyStream, notifyApprovalHandoff, notifyPromptHandoff]);
		return;
	}
	setThread(entry, agentId, nextThread, true);
	ctx.emitWithStream([notifyStream, notifyApprovalHandoff, notifyPromptHandoff]);
}

export function applyTerminalOrNodeEvent(
	entry: NodeEntry,
	event: NodeEvent,
	callbacks: {
		onTerminalAdded: (terminal: TerminalInfo) => void;
		onCheckouts: (checkouts: Checkout[], truncated: boolean) => void;
		emit: () => void;
	},
): boolean {
	const update = (terminalId: string, change: (info: TerminalInfo) => TerminalInfo): void => {
		const index = entry.rawTerminals.findIndex((item) => item.terminalId === terminalId);
		if (index < 0) return;
		entry.rawTerminals = entry.rawTerminals.map((item, i) => (i === index ? change(item) : item));
		reprojectTerminals(entry);
		callbacks.emit();
	};
	switch (event.type) {
		case "fs.changed":
			if (entry.files) sharedFileListCache.markAllStale(entry.files);
			return true;
		case "term.created":
			callbacks.onTerminalAdded(event.terminal);
			return true;
		case "term.removed":
			entry.rawTerminals = entry.rawTerminals.filter((item) => item.terminalId !== event.terminalId);
			entry.ledger.clearEntity("terminal", event.terminalId);
			reprojectTerminals(entry);
			callbacks.emit();
			return true;
		case "term.title":
			update(event.terminalId, (info) => ({ ...info, title: sanitize(event.title) }));
			return true;
		case "term.renamed":
			update(event.terminalId, (info) => {
				const { label: _old, ...rest } = info;
				return cleanTerminal(event.label === null ? rest : { ...rest, label: event.label });
			});
			return true;
		case "term.exit":
			update(event.terminalId, (info) => ({ ...info, exited: { code: event.code, signal: event.signal } }));
			return true;
		case "term.placed":
			update(event.terminalId, (info) => {
				const { checkoutId: _checkout, worktreePath: _worktree, ...rest } = info;
				return event.checkoutId && event.worktreePath ? { ...rest, checkoutId: event.checkoutId, worktreePath: event.worktreePath } : rest;
			});
			return true;
		case "checkouts.changed":
			callbacks.onCheckouts(event.checkouts, event.truncated);
			return true;
		case "term.resized":
			update(event.terminalId, (info) => ({ ...info, cols: event.cols, rows: event.rows }));
			return true;
		case "error":
			entry.error = `${event.code}: ${sanitize(event.message)}`;
			entry.errorRequestId = undefined;
			callbacks.emit();
			return true;
		default:
			return false;
	}
}
