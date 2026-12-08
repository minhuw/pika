import { type NodeChannel, NodeRequestError } from "../channel";
import {
	type AgentCommand,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentStopTaskResult,
	type AgentUIResponse,
	type ConversationTools,
	isServiceTier,
	LIMITS,
	type Requests,
	type RequestType,
	type Results,
	type ServiceTier,
	type StopTaskTarget,
} from "../contract";
import {
	agentLane,
	buildResolvedApprovalRecord,
	hasSelfdriveMode,
	type OptimisticMutation,
	parseSelfdrivePromptIntent,
	settleApprovalRecord,
	settleApprovalRecordNotFound,
	stopTaskTargetKey,
} from "../optimistic-ledger";
import type { AgentStreamStore } from "../stream-store";
import { type AgentReducerContext, upsertAgentState } from "./agent-events";
import { cleanAgent, decodeBase64Bytes, emptyThread, isUnsupportedRequestError, lastLoadedEntryId, messageOf } from "./normalize";
import { enqueueSpeculativePendingCommand, isSpeculativeAgentId } from "./speculative";
import {
	appendOptimisticPrompt,
	applyConfirmedAgentFields,
	enforceThreadLru,
	enqueueCoalesced,
	patchThread,
	purgeAgentState,
	reconcileThreadPrompts,
	reprojectAgents,
	setThread,
	syncThreadRunState,
	trackInFlight,
	updateRawAgent,
} from "./thread-cache";
import {
	type AgentThreadState,
	type ArchiveCoalescerState,
	CONVERSATION_TOOL_KEYS,
	type CommandAgentOptions,
	DEFAULT_CONVERSATION_TOOLS,
	type NodeEntry,
} from "./types";

export interface AgentCommandContext {
	reducerCtx: AgentReducerContext;
	streamStore: AgentStreamStore;
	getEntry: (node: string) => NodeEntry;
	getChannel: (node: string) => NodeChannel | undefined;
	ask: <K extends RequestType>(node: string, type: K, params: Requests[K]) => Promise<Results[K]>;
	emit: () => void;
	emitWithStream: (notifiers: Array<(() => void) | null | undefined>) => void;
	nextPromptId: () => string;
	cancelSpeculativeThread: (node: string, nonce: string) => void;
	releaseSpeculativeQueue: (node: string, agentId: string, options?: { rejectError?: unknown }) => void;
	resyncRotatedAgent: (node: string, agentId: string) => void;
}

async function commitCoalescedAgentMutation(
	ctx: AgentCommandContext,
	node: string,
	entry: NodeEntry,
	sentLanes: readonly { lane: string; seq: number }[],
	ask: () => Promise<{ agent: AgentInfo }>,
): Promise<AgentInfo> {
	try {
		const { agent } = await ask();
		const cleaned = cleanAgent(agent);
		for (const item of sentLanes) entry.ledger.confirm(item.lane, item.seq);
		upsertAgentState(ctx.reducerCtx, node, cleaned, { forceEmit: true });
		return cleaned;
	} catch (error) {
		const errMsg = messageOf(error);
		let rolledBack = false;
		for (const item of sentLanes) {
			if (entry.ledger.rollback(item.lane, item.seq, errMsg)) rolledBack = true;
		}
		if (rolledBack) {
			reprojectAgents(entry);
			ctx.emit();
		}
		throw error;
	}
}

export async function executeReadAgentEntry(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	entryId: string,
	chunkSize: number = LIMITS.maxEntryReadBytes,
): Promise<string> {
	const step = Math.max(1, Math.min(LIMITS.maxEntryReadBytes, chunkSize));
	let offset = 0;
	const textParts: string[] = [];
	const binaryParts: Uint8Array[] = [];
	let isBinary = false;
	const maxChunks = Math.ceil((32 * 1024 * 1024) / step) + 4;
	for (let i = 0; i < maxChunks; i++) {
		const res = await ctx.ask(node, "agent.entry_read", { agentId, entryId, offset, length: step });
		if (res.encoding === "base64") {
			isBinary = true;
			const decoded = decodeBase64Bytes(res.data);
			binaryParts.push(decoded);
			offset += res.byteLength > 0 ? res.byteLength : decoded.byteLength;
		} else {
			textParts.push(res.data);
			offset += res.byteLength > 0 ? res.byteLength : res.data.length;
		}
		if (res.eof || res.byteLength === 0) break;
	}
	let fullText: string;
	if (isBinary) {
		const total = binaryParts.reduce((sum, part) => sum + part.byteLength, 0);
		const merged = new Uint8Array(total);
		let pos = 0;
		for (const part of binaryParts) {
			merged.set(part, pos);
			pos += part.byteLength;
		}
		fullText = new TextDecoder("utf-8", { fatal: false }).decode(merged);
	} else {
		fullText = textParts.join("");
	}
	const entry = ctx.getEntry(node);
	const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId));
	setThread(entry, agentId, { ...current, loadedEntries: { ...current.loadedEntries, [entryId]: fullText } }, true);
	enforceThreadLru(node, entry, ctx.streamStore, agentId);
	ctx.emit();
	return fullText;
}

export async function executeCommandAgent(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	command: AgentCommand,
	options?: CommandAgentOptions,
): Promise<AgentCommandResponse> {
	const entry = ctx.getEntry(node);
	const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;

	const speculative = entry.speculativeByPendingId.get(resolvedId);
	if (speculative) {
		if (command.type === "abort") {
			ctx.cancelSpeculativeThread(node, speculative.nonce);
			return { command: "abort" };
		}
		return enqueueSpeculativePendingCommand(entry, resolvedId, speculative, command, options, ctx.nextPromptId, ctx.emit);
	}
	if (isSpeculativeAgentId(resolvedId)) throw new Error("Thread is no longer active.");

	agentId = resolvedId;

	if (entry.bootstrapPendingAgents.has(agentId) && !options?.bypassBootstrapQueue) {
		if (command.type === "abort") {
			ctx.releaseSpeculativeQueue(node, agentId, { rejectError: new Error("Turn aborted.") });
		} else {
			const projected = entry.agents.find((a) => a.agentId === agentId);
			const { id: queuedOptId, added } = appendOptimisticPrompt(entry, agentId, command, options, {
				agent: projected,
				waking: true,
				nextPromptId: ctx.nextPromptId,
			});
			if (added) ctx.emit();
			return new Promise<AgentCommandResponse>((resolve, reject) => {
				const queue = entry.bootstrapQueues.get(agentId) ?? [];
				queue.push({ command, ...(queuedOptId ? { optPromptId: queuedOptId } : {}), resolve, reject });
				entry.bootstrapQueues.set(agentId, queue);
			});
		}
	}

	const dedupMap = command.type === "compact" ? entry.inFlightCompact : command.type === "abort" ? entry.inFlightAbort : undefined;
	const existingInFlight = dedupMap?.get(agentId);
	if (existingInFlight) return existingInFlight;

	const projectedAgent = entry.agents.find((a) => a.agentId === agentId);
	const trackedLanes: Array<{ lane: string; seq: number; kind: string }> = [];
	const track = (
		kind: string,
		patch: OptimisticMutation["patch"],
		extra?: { isConfirmedBy?: (raw: unknown) => boolean; settleGraceMs?: number },
	) => {
		const lane = agentLane(agentId, kind);
		const m = entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch, ...extra });
		trackedLanes.push({ lane, seq: m.seq, kind });
	};
	let startedRotation = false;
	let startedCompact = false;
	const { id: trackedOptPromptId, added: optimisticPromptAdded } = appendOptimisticPrompt(entry, agentId, command, options, {
		agent: projectedAgent,
		updateBaselineIfExists: true,
		nextPromptId: ctx.nextPromptId,
	});

	if (command.type === "set_model" && projectedAgent) {
		track("model", { kind: "model", provider: command.provider, model: command.modelId });
		if (command.thinking) track("thinking", { kind: "thinking", thinking: command.thinking });
		if (command.serviceTier) track("serviceTier", { kind: "serviceTier", serviceTier: command.serviceTier });
	} else if (command.type === "set_thinking_level" && projectedAgent) {
		track("thinking", { kind: "thinking", thinking: command.level });
	} else if (command.type === "set_service_tier" && projectedAgent) {
		track("serviceTier", { kind: "serviceTier", serviceTier: command.serviceTier });
	} else if (command.type === "prompt" && projectedAgent) {
		const selfdriveIntent = parseSelfdrivePromptIntent(command.message, hasSelfdriveMode(projectedAgent));
		if (selfdriveIntent !== undefined) {
			track(
				"selfdrive",
				{ kind: "selfdrive", enabled: selfdriveIntent },
				{ isConfirmedBy: (raw) => hasSelfdriveMode(raw as AgentInfo) === selfdriveIntent, settleGraceMs: 1_500 },
			);
		}
	} else if (command.type === "orchestration" && command.action === "set_selfdrive" && projectedAgent) {
		const selfdriveIntent = command.enabled;
		track(
			"selfdrive",
			{ kind: "selfdrive", enabled: selfdriveIntent },
			{ isConfirmedBy: (raw) => hasSelfdriveMode(raw as AgentInfo) === selfdriveIntent, settleGraceMs: 1_500 },
		);
	} else if (command.type === "compact") {
		track("compact", { kind: "compact", compacting: true });
		startedCompact = true;
		patchThread(entry, agentId, { compacting: true });
	} else if (command.type === "abort") {
		track("abort", { kind: "abort", aborting: true });
	} else if (command.type === "new_session" || command.type === "fork" || command.type === "navigate_tree") {
		startedRotation = patchThread(entry, agentId, { rotating: true });
	}

	if (trackedLanes.length > 0 || startedRotation || optimisticPromptAdded) {
		reprojectAgents(entry);
		ctx.emit();
	}

	const execute = async (): Promise<AgentCommandResponse> => {
		try {
			const { response } = await ctx.ask(node, "agent.command", { agentId, command });
			let changed = false;
			const data = response.data;

			for (const item of trackedLanes) {
				if (item.kind === "selfdrive") {
					if (data?.disposition === "waiting_ui") entry.ledger.dropLane(item.lane);
					else entry.ledger.settle(item.lane, item.seq, 1_500);
				} else {
					if (entry.ledger.markConfirmed(item.lane, item.seq)) {
						if (item.kind === "model" && command.type === "set_model") {
							applyConfirmedAgentFields(entry, agentId, {
								provider: typeof data?.provider === "string" ? data.provider : command.provider,
								model: typeof data?.model === "string" ? data.model : command.modelId,
							});
						} else if (item.kind === "serviceTier") {
							const confirmedTier = isServiceTier(data?.serviceTier)
								? data.serviceTier
								: command.type === "set_model" || command.type === "set_service_tier"
									? command.serviceTier
									: undefined;
							if (confirmedTier) applyConfirmedAgentFields(entry, agentId, { serviceTier: confirmedTier });
						} else if (item.kind === "thinking") {
							const confirmedThinking =
								typeof data?.thinking === "string"
									? data.thinking
									: command.type === "set_thinking_level"
										? command.level
										: command.type === "set_model"
											? command.thinking
											: undefined;
							if (confirmedThinking) applyConfirmedAgentFields(entry, agentId, { thinking: confirmedThinking });
						}
					}
					entry.ledger.confirm(item.lane, item.seq);
				}
				changed = true;
			}

			if (startedCompact && patchThread(entry, agentId, (t) => (t.compacting ? { compacting: false } : null))) {
				changed = true;
			}

			let notifyPromptHandoffs: (() => void) | null = null;
			if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
				const thread = entry.agentThreads.get(agentId);
				if (thread) {
					let updatedThread = thread;
					let threadModified = false;
					if (updatedThread.hostExit) {
						updatedThread = { ...updatedThread, hostExit: undefined };
						threadModified = true;
					}
					if (trackedOptPromptId && (updatedThread.optimisticPrompts?.length ?? 0) > 0) {
						const marked = updatedThread.optimisticPrompts!.map((item) =>
							item.id === trackedOptPromptId ? { ...item, settled: true } : item,
						);
						const rec = reconcileThreadPrompts(ctx.streamStore, node, agentId, marked, updatedThread.entries);
						notifyPromptHandoffs = rec.notifyHandoffs;
						updatedThread = { ...updatedThread, optimisticPrompts: rec.remaining };
						threadModified = true;
					}
					if (threadModified) {
						setThread(entry, agentId, updatedThread);
						changed = true;
					}
				}
			}

			if (changed || notifyPromptHandoffs) {
				reprojectAgents(entry);
				if (notifyPromptHandoffs) ctx.emitWithStream([notifyPromptHandoffs]);
				else ctx.emit();
			}

			if (startedRotation) {
				const thread = entry.agentThreads.get(agentId);
				if (thread?.rotating) {
					if (thread.attached && entry.activeAgentAttachments.has(agentId) && ctx.getChannel(node)) {
						if (!entry.attachingAgents.has(agentId)) {
							ctx.resyncRotatedAgent(node, agentId);
						}
					} else if (patchThread(entry, agentId, { rotating: false })) {
						ctx.emit();
					}
				}
			}

			return response;
		} catch (error) {
			const errMsg = messageOf(error);
			let rolledBack = false;
			for (const item of trackedLanes) {
				if (entry.ledger.rollback(item.lane, item.seq, errMsg)) rolledBack = true;
			}
			if (
				patchThread(entry, agentId, (thread) => {
					const patch: Partial<AgentThreadState> = {};
					let dirty = false;
					if (startedCompact && thread.compacting) {
						patch.compacting = false;
						dirty = true;
					}
					if (startedRotation && thread.rotating) {
						patch.rotating = false;
						dirty = true;
					}
					if (trackedOptPromptId && thread.optimisticPrompts?.some((item) => item.id === trackedOptPromptId)) {
						patch.optimisticPrompts = thread.optimisticPrompts.filter((item) => item.id !== trackedOptPromptId);
						dirty = true;
					}
					return dirty ? patch : null;
				})
			) {
				rolledBack = true;
			}
			if (rolledBack) {
				reprojectAgents(entry);
				ctx.emit();
			}
			throw error;
		}
	};

	return dedupMap ? trackInFlight(dedupMap, agentId, execute) : execute();
}

export async function executeSetAgentServiceTier(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	serviceTier: ServiceTier,
): Promise<AgentInfo | undefined> {
	const entry = ctx.getEntry(node);
	const lane = agentLane(agentId, "serviceTier");
	const mutation = entry.rawAgents.some((a) => a.agentId === agentId)
		? entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch: { kind: "serviceTier", serviceTier } })
		: undefined;
	if (mutation) {
		reprojectAgents(entry);
		ctx.emit();
	}
	try {
		const { agent } = await ctx.ask(node, "agent.set_service_tier", { agentId, serviceTier });
		const cleaned = cleanAgent(agent);
		if (mutation) {
			const applied = entry.ledger.markConfirmed(lane, mutation.seq);
			entry.ledger.confirm(lane, mutation.seq);
			if (applied) {
				upsertAgentState(ctx.reducerCtx, node, cleaned, { forceEmit: true });
			} else {
				reprojectAgents(entry);
				ctx.emit();
			}
		} else {
			upsertAgentState(ctx.reducerCtx, node, cleaned);
		}
		return cleaned;
	} catch (error) {
		const unsupported = isUnsupportedRequestError(error);
		if (mutation && entry.ledger.rollback(lane, mutation.seq, unsupported ? undefined : messageOf(error))) {
			reprojectAgents(entry);
			ctx.emit();
		}
		if (unsupported) return undefined;
		throw error;
	}
}

export async function executeRespondAgent(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	requestId: string,
	response: AgentUIResponse,
): Promise<AgentInfo> {
	const entry = ctx.getEntry(node);
	const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
	const pendingReq = rawAgent?.pendingRequests.find((r) => r.id === requestId);
	const existingThread = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), rawAgent);

	const record = buildResolvedApprovalRecord({
		requestId,
		request: pendingReq,
		response,
		anchorEntryId: lastLoadedEntryId(existingThread) ?? null,
		now: entry.ledger.now(),
		wallNow: entry.ledger.wallNow(),
	});

	const lane = agentLane(agentId, `respond:${requestId}`);
	const mutation = entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch: { kind: "respond", requestId } });
	const prevResolved = (existingThread.resolvedApprovals ?? []).filter((r) => r.requestId !== requestId);
	setThread(entry, agentId, { ...existingThread, resolvedApprovals: [...prevResolved, record] }, true);
	reprojectAgents(entry);
	syncThreadRunState(entry, agentId);
	ctx.emit();

	try {
		const { agent } = await ctx.ask(node, "agent.respond", { agentId, requestId, response });
		const cleaned = cleanAgent(agent);
		entry.ledger.confirm(lane, mutation.seq);
		patchThread(entry, agentId, (t) =>
			t.resolvedApprovals?.some((r) => r.requestId === requestId)
				? { resolvedApprovals: t.resolvedApprovals.map((r) => (r.requestId === requestId ? settleApprovalRecord(r) : r)) }
				: null,
		);
		upsertAgentState(ctx.reducerCtx, node, cleaned, { forceEmit: true });
		return cleaned;
	} catch (error) {
		if (error instanceof NodeRequestError && error.code === "not_found") {
			entry.ledger.confirm(lane, mutation.seq);
			updateRawAgent(entry, agentId, (raw) => {
				if (!raw.pendingRequests.some((r) => r.id === requestId)) return raw;
				const remaining = raw.pendingRequests.filter((r) => r.id !== requestId);
				return {
					...raw,
					pendingRequests: remaining,
					...(remaining.length === 0 && raw.runState === "waiting_approval" ? { runState: "idle" as const } : {}),
				};
			});
			patchThread(entry, agentId, (t) =>
				t.resolvedApprovals?.some((r) => r.requestId === requestId)
					? {
							resolvedApprovals: t.resolvedApprovals.map((r) =>
								r.requestId === requestId ? settleApprovalRecordNotFound(r, entry.ledger.wallNow()) : r,
							),
						}
					: null,
			);
		} else {
			entry.ledger.rollback(lane, mutation.seq, messageOf(error));
			patchThread(entry, agentId, (t) =>
				t.resolvedApprovals?.some((r) => r.requestId === requestId && r.phase === "in_flight")
					? { resolvedApprovals: t.resolvedApprovals.filter((r) => r.requestId !== requestId) }
					: null,
			);
		}
		reprojectAgents(entry);
		syncThreadRunState(entry, agentId);
		ctx.emit();
		throw error;
	}
}

export async function executeArchiveAgent(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	archived: boolean,
	pinned?: boolean,
): Promise<AgentInfo> {
	const entry = ctx.getEntry(node);
	const projected = entry.agents.find((a) => a.agentId === agentId);
	const aLane = agentLane(agentId, "archive");
	const pLane = agentLane(agentId, "pin");

	if (!projected || projected.archived !== archived || pinned === undefined) {
		entry.ledger.begin({ lane: aLane, entityKind: "agent", entityId: agentId, patch: { kind: "archive", archived } });
	}
	if (pinned !== undefined) {
		entry.ledger.begin({ lane: pLane, entityKind: "agent", entityId: agentId, patch: { kind: "pin", pinned } });
	}
	reprojectAgents(entry);
	ctx.emit();

	return enqueueCoalesced(
		entry.archiveCoalescers,
		agentId,
		(): ArchiveCoalescerState => ({ inFlight: false, dirty: false, includePinned: false, pendingWaiters: [] }),
		(c) => {
			if (pinned !== undefined) c.includePinned = true;
		},
		async (c) => {
			const sendPinned = c.includePinned || entry.ledger.get(pLane) !== undefined;
			c.includePinned = false;
			const curProj = entry.agents.find((a) => a.agentId === agentId);
			const raw = entry.rawAgents.find((a) => a.agentId === agentId);
			const activeArchive = entry.ledger.get(aLane);
			const activePin = entry.ledger.get(pLane);
			const desiredArchived =
				activeArchive?.patch.kind === "archive" ? activeArchive.patch.archived : (curProj?.archived ?? raw?.archived ?? false);
			const desiredPinned = activePin?.patch.kind === "pin" ? activePin.patch.pinned : (curProj?.pinned ?? raw?.pinned ?? false);
			const sentLanes: Array<{ lane: string; seq: number }> = [];
			if (activeArchive) sentLanes.push({ lane: aLane, seq: activeArchive.seq });
			if (activePin) sentLanes.push({ lane: pLane, seq: activePin.seq });
			return commitCoalescedAgentMutation(ctx, node, entry, sentLanes, () =>
				ctx.ask(node, "agent.archive", { agentId, archived: desiredArchived, ...(sendPinned ? { pinned: desiredPinned } : {}) }),
			);
		},
	);
}

export async function executeDeleteAgent(
	ctx: AgentCommandContext,
	node: string,
	sessionId: string,
	options?: { beforeNodeDelete?: () => Promise<void> },
): Promise<Results["agent.delete"]> {
	const entry = ctx.getEntry(node);
	const matchSession = (a: AgentInfo) => a.sessionId === sessionId || a.rootSessionId === sessionId;
	const matchingIds = entry.rawAgents.filter(matchSession).map((a) => a.agentId);
	const tombstones = matchingIds.map((id) => {
		const lane = agentLane(id, "delete");
		const m = entry.ledger.begin({ lane, entityKind: "agent", entityId: id, patch: { kind: "delete", deleted: true } });
		return { agentId: id, lane, seq: m.seq };
	});
	if (tombstones.length > 0) {
		reprojectAgents(entry);
		ctx.emit();
	}

	try {
		if (options?.beforeNodeDelete) await options.beforeNodeDelete();
		const res = await ctx.ask(node, "agent.delete", { sessionId });
		const removedIds = new Set<string>([...matchingIds, ...entry.rawAgents.filter(matchSession).map((a) => a.agentId)]);
		for (const t of tombstones) entry.ledger.confirm(t.lane, t.seq);
		if (removedIds.size > 0) {
			entry.rawAgents = entry.rawAgents.filter((a) => !removedIds.has(a.agentId));
			const nextMap = new Map(entry.agentThreads);
			for (const id of removedIds) purgeAgentState(node, entry, id, ctx.streamStore, nextMap);
			entry.agentThreads = nextMap;
			reprojectAgents(entry);
			ctx.emit();
		}
		return res;
	} catch (error) {
		const errMsg = messageOf(error);
		let restored = false;
		for (const t of tombstones) {
			if (entry.ledger.rollback(t.lane, t.seq, errMsg)) restored = true;
		}
		if (restored) {
			reprojectAgents(entry);
			ctx.emit();
		}
		throw error;
	}
}

export async function executeStopAgentTask(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	target: StopTaskTarget,
): Promise<AgentStopTaskResult> {
	const entry = ctx.getEntry(node);
	const targetKey = stopTaskTargetKey(target);
	const dedupKey = `${agentId}\0${targetKey}`;
	const existing = entry.inFlightStopTask.get(dedupKey);
	if (existing) return existing;

	const lane = agentLane(agentId, `stopTask:${targetKey}`);
	const mutation = entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch: { kind: "stopTask", targetKey } });
	reprojectAgents(entry);
	ctx.emit();

	return trackInFlight(entry.inFlightStopTask, dedupKey, async () => {
		try {
			const result = await ctx.ask(node, "agent.stopTask", { agentId, target });
			entry.ledger.confirm(lane, mutation.seq);
			return result;
		} catch (error) {
			entry.ledger.rollback(lane, mutation.seq, messageOf(error));
			throw error;
		} finally {
			reprojectAgents(entry);
			ctx.emit();
		}
	});
}

export async function executeUpdateConversationTools(
	ctx: AgentCommandContext,
	node: string,
	agentId: string,
	conversationTools: ConversationTools,
): Promise<AgentInfo> {
	const entry = ctx.getEntry(node);
	const currentTools = entry.agents.find((a) => a.agentId === agentId)?.conversationTools ?? DEFAULT_CONVERSATION_TOOLS;

	for (const key of CONVERSATION_TOOL_KEYS) {
		const nextVal = Boolean(conversationTools[key]);
		if (nextVal !== Boolean(currentTools[key])) {
			entry.ledger.begin({
				lane: agentLane(agentId, `conversationTools:${key}`),
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "conversationTool", tool: key, enabled: nextVal },
			});
		}
	}
	reprojectAgents(entry);
	ctx.emit();

	return enqueueCoalesced(
		entry.toolsCoalescers,
		agentId,
		() => ({ inFlight: false, dirty: false, pendingWaiters: [] }),
		undefined,
		async () => {
			const projected = entry.agents.find((a) => a.agentId === agentId);
			const desired: ConversationTools = { ...(projected?.conversationTools ?? conversationTools) };
			const sentLanes: Array<{ lane: string; seq: number }> = [];
			for (const key of CONVERSATION_TOOL_KEYS) {
				const lane = agentLane(agentId, `conversationTools:${key}`);
				const active = entry.ledger.get(lane);
				if (active) sentLanes.push({ lane, seq: active.seq });
			}
			return commitCoalescedAgentMutation(ctx, node, entry, sentLanes, () =>
				ctx.ask(node, "conversation.updateTools", { agentId, conversationTools: desired }),
			);
		},
	);
}
