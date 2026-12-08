import type { NodeChannel } from "../channel";
import {
	type AgentCommand,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentKind,
	type AgentSlashCommand,
	sanitize,
} from "../contract";
import type { ResolvedApprovalRecord } from "../optimistic-ledger";
import type { LearnedSlashCommandsStore } from "../slash-commands";
import type { AgentStreamStore } from "../stream-store";
import {
	cleanAgent,
	emptyThread,
	entryMessageRole,
	mergeThreadCommands,
	normalizeSpeculativePath,
	reconcileOptimisticPromptsWithEntries,
} from "./normalize";
import {
	activateWarmAttachment,
	appendOptimisticPrompt,
	applyFastSpawnAttachState,
	deleteThread,
	patchThread,
	reprojectAgents,
	setThread,
	touchThreadLru,
	upsertRawAgent,
} from "./thread-cache";
import {
	type AgentThreadState,
	type BeginSpeculativeThreadParams,
	type BeginSpeculativeThreadResult,
	type CommandAgentOptions,
	type NodeEntry,
	type OptimisticUserPrompt,
	type QueuedSpeculativeCommand,
	SPECULATIVE_AGENT_PREFIX,
	type SpeculativePhase,
	type SpeculativePromotedListener,
	type SpeculativeThreadRecord,
} from "./types";

export function isSpeculativeAgentId(agentId: string | undefined): boolean {
	return typeof agentId === "string" && agentId.startsWith(SPECULATIVE_AGENT_PREFIX);
}

export function speculativeAgentId(nonce: string): string {
	return `${SPECULATIVE_AGENT_PREFIX}${nonce}`;
}

export function beginSpeculativeThreadState(
	entry: NodeEntry,
	params: BeginSpeculativeThreadParams,
	ids: { nextNonce: () => string; nextPromptId: (nonce: string) => string },
): BeginSpeculativeThreadResult {
	const nonce = params.nonce?.trim() || ids.nextNonce();
	const pendingId = speculativeAgentId(nonce);
	const now = Date.now();
	const isConv = params.kind === "conversation";
	const trimmedMsg = (params.message ?? "").trim();
	const derivedName = params.name?.trim() || (isConv && trimmedMsg ? trimmedMsg.slice(0, 48) : undefined);
	const phase: SpeculativePhase = params.phase ?? "spawning";

	const agent = cleanAgent({
		agentId: pendingId,
		sessionId: pendingId,
		rootSessionId: pendingId,
		cwd: params.cwd,
		...(derivedName ? { name: derivedName } : {}),
		...(params.checkoutId ? { checkoutId: params.checkoutId } : {}),
		...(params.worktreePath ? { worktreePath: params.worktreePath } : {}),
		...(params.provider ? { provider: params.provider } : {}),
		...(params.model ? { model: params.model } : {}),
		...(params.thinking ? { thinking: params.thinking } : {}),
		...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
		...(params.selfdrive ? { sessionModes: ["selfdrive"] } : {}),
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
	const initialPromptId = hasInitialPrompt ? ids.nextPromptId(nonce) : undefined;
	const initialPrompts: OptimisticUserPrompt[] = initialPromptId
		? [
				{
					id: initialPromptId,
					agentId: pendingId,
					text: params.message ?? "",
					imageCount: params.images?.length ?? 0,
					baselineLastEntryId: null,
					waking: true,
					settled: false,
				},
			]
		: [];

	const thread: AgentThreadState = {
		...emptyThread(pendingId, true, agent),
		hydrationState: "hydrated",
		runState: "running",
		optimisticPrompts: initialPrompts,
		speculativePhase: phase,
		speculativeNonce: nonce,
	};

	const record: SpeculativeThreadRecord = {
		nonce,
		pendingId,
		agent,
		phase,
		createdAt: now,
		cancelled: false,
		holdBootstrapQueue: params.holdBootstrapQueue ?? (hasInitialPrompt || Boolean(params.selfdrive)),
		...(initialPromptId ? { initialPromptId } : {}),
		queuedCommands: [],
	};

	entry.cancelledNonces.delete(nonce);
	entry.promotedByNonce.delete(nonce);
	entry.initialPromptByNonce.delete(nonce);
	if (initialPromptId) entry.initialPromptByNonce.set(nonce, initialPromptId);
	entry.pendingByNonce.set(nonce, pendingId);
	entry.speculativeByPendingId.set(pendingId, record);

	setThread(entry, pendingId, thread, true);
	reprojectAgents(entry);

	return {
		nonce,
		pendingId,
		agent,
		thread,
		...(initialPromptId ? { initialPromptId } : {}),
	};
}

export function updateSpeculativeThreadState(
	entry: NodeEntry,
	nonce: string,
	patch: { phase?: SpeculativePhase; cwd?: string; checkoutId?: string; worktreePath?: string },
): boolean {
	const pendingId = entry.pendingByNonce.get(nonce);
	if (pendingId) {
		const record = entry.speculativeByPendingId.get(pendingId);
		if (!record || record.cancelled) return false;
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
			patchThread(entry, pendingId, (t) => (t.speculativePhase === patch.phase ? null : { speculativePhase: patch.phase }));
		}
		reprojectAgents(entry);
		return true;
	}
	const promotedId = entry.promotedByNonce.get(nonce);
	if (promotedId && patch.phase !== undefined) {
		return patchThread(entry, promotedId, (t) => (t.speculativePhase === patch.phase ? null : { speculativePhase: patch.phase }));
	}
	return false;
}

export function migrateStreamBucket(
	streamStore: AgentStreamStore,
	node: string,
	fromAgentId: string,
	toAgentId: string,
	extraHandoffs: readonly { entryId: string; promptId: string }[] = [],
): void {
	streamStore.flushSync(node, fromAgentId);
	const snap = streamStore.getSnapshot(node, fromAgentId);
	for (const [entryId, liveKey] of snap.handoffKeys) {
		streamStore.recordHandoffKey(node, toAgentId, entryId, liveKey, { sync: true });
	}
	for (const item of extraHandoffs) {
		streamStore.recordHandoffKey(node, toAgentId, item.entryId, item.promptId, { sync: true });
	}
	for (const msg of snap.streamingMessages) {
		if (msg.thinking) {
			streamStore.appendMessageUpdate(node, toAgentId, {
				messageId: msg.messageId,
				contentIndex: msg.contentIndex,
				kind: "thinking_delta",
				delta: msg.thinking,
			});
		}
		if (msg.text) {
			streamStore.appendMessageUpdate(node, toAgentId, {
				messageId: msg.messageId,
				contentIndex: msg.contentIndex,
				kind: msg.kind || "text_delta",
				delta: msg.text,
			});
		}
	}
	for (const bash of snap.bashExecutions) {
		const base = {
			id: bash.id,
			...(bash.toolCallId !== undefined ? { toolCallId: bash.toolCallId } : {}),
			...(bash.command !== undefined ? { command: bash.command } : {}),
		};
		if (bash.stdout) streamStore.appendBashUpdate(node, toAgentId, { ...base, delta: bash.stdout, stream: "stdout" });
		if (bash.stderr) streamStore.appendBashUpdate(node, toAgentId, { ...base, delta: bash.stderr, stream: "stderr" });
	}
	if (snap.telemetry !== undefined || snap.contextUsage !== undefined) {
		streamStore.setTelemetry(node, toAgentId, snap.telemetry, snap.contextUsage, { sync: true });
	}
	if (snap.subagentsTelemetry !== undefined) {
		streamStore.applySubagentsTelemetry(node, toAgentId, snap.subagentsTelemetry);
	}
	for (const [runId, payload] of Object.entries(snap.herderRuns)) {
		streamStore.applyHerderRun(node, toAgentId, runId, payload);
	}
	if (snap.councils) {
		for (const [councilId, payload] of Object.entries(snap.councils)) {
			streamStore.applyCouncil(node, toAgentId, councilId, payload);
		}
	}
	if (snap.swarmBoard !== undefined) streamStore.applySwarmBoard(node, toAgentId, snap.swarmBoard);
	if (snap.hasProcesses) streamStore.setProcesses(node, toAgentId, [...snap.processes]);
	streamStore.flushSync(node, toAgentId);
	streamStore.deleteAgent(node, fromAgentId);
}

export interface PromoteSpeculativeContext {
	streamStore: AgentStreamStore;
	learnedCommands: LearnedSlashCommandsStore;
	promotedListeners: ReadonlySet<SpeculativePromotedListener>;
	commitWireDetach: (node: string, entry: NodeEntry, agentId: string) => Promise<void>;
	upsertAgent: (node: string, agent: AgentInfo, options?: { incomingCommands?: AgentSlashCommand[]; forceEmit?: boolean }) => void;
	stopAgent: (node: string, agentId: string) => Promise<void>;
	flushQueuedCommands: (node: string, agentId: string, queued: QueuedSpeculativeCommand[]) => void;
	emit: () => void;
	emitWithStream: (streamNotifiers: Array<(() => void) | null | undefined>) => void;
}

export function promoteSpeculativeThreadState(
	ctx: PromoteSpeculativeContext,
	node: string,
	entry: NodeEntry,
	nonce: string,
	realAgent: AgentInfo,
	options: {
		incomingCommands?: AgentSlashCommand[];
		phase?: SpeculativePhase;
		attached?: boolean;
		promptAccepted?: boolean;
		channel?: NodeChannel;
	} = {},
): AgentInfo {
	const cleaned = cleanAgent(realAgent);
	const attachAccepted = Boolean(options.attached && (!options.channel || entry.channel === options.channel));

	// If the user closed/cancelled the speculative tab mid-spawn, stop the late-arriving agent cleanly
	// without inserting a zombie row into the rail or auto-binding it into Companion/Conversations.
	if (entry.cancelledNonces.has(nonce)) {
		const cancelledPendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
		const deletedNonce = entry.pendingByNonce.delete(nonce);
		const deletedRecord = entry.speculativeByPendingId.delete(cancelledPendingId);
		const hadPending = deletedNonce || deletedRecord;
		entry.initialPromptByNonce.delete(nonce);
		entry.bootstrapPendingAgents.delete(cleaned.agentId);
		if (hadPending) {
			reprojectAgents(entry);
			ctx.emit();
		}
		if (attachAccepted && options.channel) {
			void options.channel.request("agent.detach", { agentId: cleaned.agentId }).catch(() => {});
		}
		if (hadPending && cleaned.runState !== "hibernated" && !cleaned.exited) {
			void ctx.stopAgent(node, cleaned.agentId).catch(() => {});
		}
		return cleaned;
	}

	// Idempotent path: already promoted (e.g. `agent.created` arrived before `agent.spawn` reply).
	if (entry.promotedByNonce.get(nonce) === cleaned.agentId) {
		ctx.upsertAgent(node, cleaned, { ...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}) });
		let threadChanged = false;
		let existingThread = entry.agentThreads.get(cleaned.agentId);
		if (attachAccepted) {
			activateWarmAttachment(node, entry, cleaned.agentId, ctx.commitWireDetach);
			existingThread ??= emptyThread(cleaned.agentId, true, cleaned);
			existingThread = {
				...existingThread,
				attached: true,
				hydrationState: "hydrated",
				...mergeThreadCommands(existingThread, options.incomingCommands),
			};
			threadChanged = true;
		}
		if (options.promptAccepted) {
			const initialPromptId = entry.initialPromptByNonce.get(nonce);
			entry.initialPromptByNonce.delete(nonce);
			if (existingThread && initialPromptId && existingThread.optimisticPrompts?.some((p) => p.id === initialPromptId && !p.settled)) {
				const marked = existingThread.optimisticPrompts.map((p) => (p.id === initialPromptId ? { ...p, settled: true } : p));
				const reconciled = reconcileOptimisticPromptsWithEntries(marked, cleaned.agentId, existingThread.entries);
				for (const m of reconciled.matched) {
					ctx.streamStore.recordHandoffKey(node, cleaned.agentId, m.entryId, m.promptId, { sync: true });
				}
				existingThread = { ...existingThread, optimisticPrompts: reconciled.remaining };
				threadChanged = true;
			}
		}
		if (existingThread && options.phase !== undefined && existingThread.entries.length === 0) {
			const nextPhase = cleaned.runState === "queued" ? "queued" : options.phase;
			if (existingThread.speculativePhase !== nextPhase) {
				existingThread = { ...existingThread, speculativePhase: nextPhase };
				threadChanged = true;
			}
		}
		if (threadChanged && existingThread) {
			setThread(entry, cleaned.agentId, existingThread, true);
			ctx.emit();
		}
		return entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
	}

	const pendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
	const record = entry.speculativeByPendingId.get(pendingId);
	if (!record) {
		if (attachAccepted) {
			applyFastSpawnAttachState(node, entry, cleaned, ctx.commitWireDetach, {
				...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}),
			});
		}
		ctx.upsertAgent(node, cleaned, {
			...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}),
			...(attachAccepted ? { forceEmit: true } : {}),
		});
		return entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
	}

	entry.pendingByNonce.delete(nonce);
	entry.speculativeByPendingId.delete(pendingId);
	entry.promotedByNonce.set(nonce, cleaned.agentId);
	entry.speculativeAliases.set(pendingId, cleaned.agentId);

	if (attachAccepted) activateWarmAttachment(node, entry, cleaned.agentId, ctx.commitWireDetach);

	// Migrate AgentThreadState (optimisticPrompts, resolvedApprovals, speculativeNonce, notices, entries).
	const pendingThread = entry.agentThreads.get(pendingId);
	const existingRealThread = entry.agentThreads.get(cleaned.agentId);
	const initialPromptId = record.initialPromptId ?? entry.initialPromptByNonce.get(nonce);
	const shouldSettleInitial = Boolean(options.promptAccepted && initialPromptId);
	const migratedPrompts: OptimisticUserPrompt[] = [];
	const seenPromptIds = new Set<string>();
	for (const p of [...(pendingThread?.optimisticPrompts ?? []), ...(existingRealThread?.optimisticPrompts ?? [])]) {
		if (seenPromptIds.has(p.id)) continue;
		seenPromptIds.add(p.id);
		migratedPrompts.push({
			...p,
			agentId: cleaned.agentId,
			...(shouldSettleInitial && p.id === initialPromptId ? { settled: true } : {}),
		});
	}
	if (options.promptAccepted) entry.initialPromptByNonce.delete(nonce);

	const migratedApprovals: ResolvedApprovalRecord[] = [];
	const seenApprovalIds = new Set<string>();
	for (const rec of [...(pendingThread?.resolvedApprovals ?? []), ...(existingRealThread?.resolvedApprovals ?? [])]) {
		if (seenApprovalIds.has(rec.requestId)) continue;
		seenApprovalIds.add(rec.requestId);
		migratedApprovals.push(rec);
	}

	const mergedEntries = existingRealThread?.entries ?? pendingThread?.entries ?? [];
	const reconciled = reconcileOptimisticPromptsWithEntries(migratedPrompts, cleaned.agentId, mergedEntries);
	const hasAssistantOrStream =
		mergedEntries.some((item) => entryMessageRole(item) === "assistant") ||
		ctx.streamStore.peekStreamingMessages(node, cleaned.agentId).length > 0;
	const nextPhase: SpeculativePhase | undefined = hasAssistantOrStream
		? undefined
		: cleaned.runState === "queued"
			? "queued"
			: (options.phase ?? (attachAccepted ? "hydrating" : "attaching"));

	const agentKind: AgentKind = cleaned.kind === "conversation" ? "conversation" : "agent";
	if (options.incomingCommands && options.incomingCommands.length > 0) {
		ctx.learnedCommands.learn(node, agentKind, options.incomingCommands);
	}

	const baseThread = existingRealThread ?? emptyThread(cleaned.agentId, attachAccepted, cleaned);
	const cmdSource = {
		availableCommands: baseThread.availableCommands ?? pendingThread?.availableCommands,
		lastKnownCommands: baseThread.lastKnownCommands ?? pendingThread?.lastKnownCommands,
	};
	const migratedThread: AgentThreadState = {
		...baseThread,
		agentId: cleaned.agentId,
		attached: attachAccepted ? true : baseThread.attached,
		hydrationState: attachAccepted ? "hydrated" : baseThread.hydrationState,
		generation: cleaned.generation,
		sessionId: cleaned.sessionId || baseThread.sessionId,
		leafId: cleaned.leafId ?? baseThread.leafId,
		runState: cleaned.runState,
		entries: mergedEntries,
		optimisticPrompts: reconciled.remaining,
		resolvedApprovals: migratedApprovals,
		speculativePhase: nextPhase,
		speculativeNonce: nonce,
		...mergeThreadCommands(cmdSource, options.incomingCommands),
	};

	const nextThreadMap = new Map(entry.agentThreads);
	nextThreadMap.delete(pendingId);
	nextThreadMap.set(cleaned.agentId, migratedThread);
	entry.agentThreads = nextThreadMap;
	entry.threadLru.delete(pendingId);
	touchThreadLru(entry, cleaned.agentId);

	// Migrate AgentStreamStore bucket (`pending:<nonce>` -> `realAgent.agentId`) including `handoffKeys`.
	migrateStreamBucket(ctx.streamStore, node, pendingId, cleaned.agentId, reconciled.matched);

	// Upsert authoritative real agent into `rawAgents` (deduped by `agentId`) and re-project.
	entry.ledger.reconcile("agent", cleaned.agentId, cleaned);
	upsertRawAgent(entry, cleaned);
	reprojectAgents(entry);

	const projectedAgent = entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
	const notifyTelemetry = ctx.streamStore.setTelemetry(
		node,
		projectedAgent.agentId,
		projectedAgent.telemetry,
		projectedAgent.contextUsage,
		{ sync: true },
	);

	// Migrate queued follow-up commands: hold behind the bootstrap gate until initial attach / `/selfdrive` / prompt complete.
	const queued = record.queuedCommands.splice(0);
	if (record.holdBootstrapQueue) {
		entry.bootstrapPendingAgents.add(cleaned.agentId);
		if (queued.length > 0) {
			const existingQueue = entry.bootstrapQueues.get(cleaned.agentId) ?? [];
			existingQueue.push(...queued);
			entry.bootstrapQueues.set(cleaned.agentId, existingQueue);
		}
	} else if (queued.length > 0) {
		ctx.flushQueuedCommands(node, cleaned.agentId, queued);
	}

	// Notify workspace tab stores synchronously BEFORE `#emit()` so tabs swap `pending -> realId` in the same commit!
	for (const listener of [...ctx.promotedListeners]) {
		listener(node, pendingId, projectedAgent, nonce);
	}

	ctx.emitWithStream([notifyTelemetry]);
	return projectedAgent;
}

export function settleSpeculativeThreadState(
	node: string,
	entry: NodeEntry,
	nonce: string,
	cancel: boolean,
	streamStore: AgentStreamStore,
): boolean {
	if (cancel && entry.promotedByNonce.has(nonce)) return false;
	const pendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
	const record = entry.speculativeByPendingId.get(pendingId);
	entry.initialPromptByNonce.delete(nonce);
	if (cancel) {
		entry.cancelledNonces.add(nonce);
		if (record) record.cancelled = true;
	} else {
		entry.pendingByNonce.delete(nonce);
		entry.speculativeByPendingId.delete(pendingId);
		entry.cancelledNonces.delete(nonce);
	}
	const removedThread = deleteThread(entry, pendingId);
	streamStore.deleteAgent(node, pendingId);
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

export function clearSpeculativeState(entry: NodeEntry, rejectError?: unknown): void {
	if (rejectError !== undefined) {
		for (const rec of entry.speculativeByPendingId.values()) {
			for (const q of rec.queuedCommands.splice(0)) q.reject(rejectError);
		}
	}
	entry.speculativeByPendingId.clear();
	entry.pendingByNonce.clear();
	entry.promotedByNonce.clear();
	entry.initialPromptByNonce.clear();
	entry.speculativeAliases.clear();
	entry.cancelledNonces.clear();
	entry.prewarmInFlight.clear();
	entry.prewarmCooldownUntil.clear();
}

/**
 * N-1 daemon fallback (no `clientNonce` echoed on `agent.created`): finds a unique in-flight
 * `spawning` speculative record matching `(kind, cwd)` for a brand-new `agentId`.
 */
export function matchSpeculativeCandidateByCwd(entry: NodeEntry, cleaned: AgentInfo): SpeculativeThreadRecord | undefined {
	if (entry.speculativeByPendingId.size === 0 || entry.rawAgents.some((a) => a.agentId === cleaned.agentId)) return undefined;
	const isConv = cleaned.kind === "conversation";
	const cleanedCwd = normalizeSpeculativePath(cleaned.cwd);
	const candidates: SpeculativeThreadRecord[] = [];
	for (const rec of entry.speculativeByPendingId.values()) {
		if (rec.cancelled || rec.phase !== "spawning") continue;
		if ((rec.agent.kind === "conversation") !== isConv) continue;
		if (!isConv && normalizeSpeculativePath(rec.agent.cwd) !== cleanedCwd) continue;
		candidates.push(rec);
	}
	return candidates.length === 1 ? candidates[0] : undefined;
}

/** Queues a command submitted while a speculative `pending:<nonce>` thread is still spawning. */
export function enqueueSpeculativePendingCommand(
	entry: NodeEntry,
	resolvedId: string,
	speculative: SpeculativeThreadRecord,
	command: AgentCommand,
	options: CommandAgentOptions | undefined,
	nextPromptId: () => string,
	emit: () => void,
): Promise<AgentCommandResponse> {
	const { id: queuedOptId, added } = appendOptimisticPrompt(entry, resolvedId, command, options, {
		agent: speculative.agent,
		waking: true,
		nextPromptId,
	});
	if (added) emit();
	if (command.type === "set_model") {
		speculative.agent = {
			...speculative.agent,
			provider: sanitize(command.provider),
			model: sanitize(command.modelId),
			...(command.thinking ? { thinking: sanitize(command.thinking) } : {}),
			...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
		};
		reprojectAgents(entry);
		emit();
	} else if (command.type === "set_thinking_level") {
		speculative.agent = { ...speculative.agent, thinking: sanitize(command.level) };
		reprojectAgents(entry);
		emit();
	} else if (command.type === "set_service_tier") {
		speculative.agent = { ...speculative.agent, serviceTier: command.serviceTier };
		reprojectAgents(entry);
		emit();
	}
	return new Promise<AgentCommandResponse>((resolve, reject) => {
		speculative.queuedCommands.push({ command, ...(queuedOptId ? { optPromptId: queuedOptId } : {}), resolve, reject });
	});
}
