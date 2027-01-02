import { ChannelClosed, type NodeChannel, NodeRequestError } from "../channel";
import {
	type AgentCommand,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentStopTaskResult,
	type AgentUIResponse,
	isAgentStopTaskResult,
	isServiceTier,
	LIMITS,
	MESSAGE_ID_CAPABILITY,
	type Requests,
	type RequestType,
	type Results,
	type ServiceTier,
	type StopTaskTarget,
	utf8Length,
} from "../contract";
import {
	agentLane,
	buildResolvedApprovalRecord,
	type OptimisticMutation,
	settleApprovalRecord,
	settleApprovalRecordNotFound,
	stopTaskTargetKey,
} from "../optimistic-ledger";
import type { AgentStreamStore } from "../stream-store";
import { type AgentReducerContext, upsertAgentState } from "./agent-events";
import { cleanAgent, decodeBase64Bytes, emptyThread, lastLoadedEntryId, messageOf } from "./normalize";
import {
	appendOptimisticPrompt,
	applyConfirmedAgentFields,
	enqueueCoalesced,
	enqueuePendingSpawnCommand,
	maybeResetPrewarmCooldown,
	patchThread,
	purgeAgentState,
	reconcileThreadPrompts,
	reprojectAgents,
	setThread,
	syncThreadRunState,
	trackInFlight,
	updateRawAgent,
	upsertRawAgent,
} from "./thread-cache";
import type { AgentThreadState, ArchiveCoalescerState, CommandAgentOptions, NodeEntry } from "./types";

export interface AgentCommandContext {
	reducerCtx: AgentReducerContext;
	streamStore: AgentStreamStore;
	getEntry: (node: string) => NodeEntry;
	getChannel: (node: string) => NodeChannel | undefined;
	getCapabilities: (node: string) => ReadonlySet<string>;
	/** Resolves true once `node` has a ready channel again before `deadlineMs`, or false if timed out/disposed. */
	waitNodeReady: (node: string, deadlineMs: number) => Promise<boolean>;
	ask: <K extends RequestType>(node: string, type: K, params: Requests[K]) => Promise<Results[K]>;
	emit: () => void;
	emitWithStream: (notifiers: Array<(() => void) | null | undefined>) => void;
	recordLoadedEntry: (node: string, agentId: string, entryId: string, text: string) => void;
	nextPromptId: () => string;
	cancelPendingSpawn: (node: string, agentId: string) => void;
	releaseSpawnQueue: (node: string, agentId: string, options?: { rejectError?: unknown }) => void;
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
	// Dynamically shrunk JSON-dense chunks can be smaller than `step` (down to ~1/6 of budget for
	// worst-case control-char escaping), so allow enough iterations for up to 32 MiB entries.
	const minProgressUnit = Math.max(1, Math.min(step, 64 * 1024));
	const maxChunks = Math.ceil((32 * 1024 * 1024) / minProgressUnit) + 16;
	for (let i = 0; i < maxChunks; i++) {
		const res = await ctx.ask(node, "agent.entry_read", { agentId, entryId, offset, length: step });
		let advanced: number;
		if (res.encoding === "base64") {
			isBinary = true;
			const decoded = decodeBase64Bytes(res.data);
			binaryParts.push(decoded);
			advanced = decoded.byteLength;
		} else {
			textParts.push(res.data);
			advanced = utf8Length(res.data);
		}
		offset += advanced;
		if (res.eof || advanced === 0) break;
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
	ctx.recordLoadedEntry(node, agentId, entryId, fullText);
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

	const pendingSpawn = entry.pendingSpawns.get(agentId);
	if (pendingSpawn) {
		if (command.type === "abort") {
			ctx.cancelPendingSpawn(node, agentId);
			return { command: "abort" };
		}
		return enqueuePendingSpawnCommand(entry, agentId, pendingSpawn, command, options, ctx.nextPromptId, ctx.emit);
	}
	if (entry.cancelledSpawns.has(agentId)) throw new Error("Agent is no longer active.");

	if (entry.bootstrapPendingAgents.has(agentId) && !options?.bypassBootstrapQueue) {
		if (command.type === "abort") {
			ctx.releaseSpawnQueue(node, agentId, { rejectError: new Error("Turn aborted.") });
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
	const track = (kind: string, patch: OptimisticMutation["patch"]) => {
		const lane = agentLane(agentId, kind);
		const m = entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch });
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

	const RESEND_WINDOW_MS = 5 * 60_000;
	const hasMessageId = (
		cmd: AgentCommand,
	): cmd is Extract<AgentCommand, { type: "prompt" | "steer" | "follow_up" }> & { messageId: string } =>
		(cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") &&
		typeof cmd.messageId === "string" &&
		cmd.messageId.length > 0;

	const wireCommandFor = (cmd: AgentCommand): { wire: AgentCommand; idempotent: boolean } => {
		if (!hasMessageId(cmd)) return { wire: cmd, idempotent: false };
		if (ctx.getCapabilities(node).has(MESSAGE_ID_CAPABILITY)) return { wire: cmd, idempotent: true };
		// Older node without `message-id` capability: strip `messageId` and never auto-resend (`design.md` §G).
		const { messageId: _, ...rest } = cmd;
		return { wire: rest, idempotent: false };
	};

	const execute = async (): Promise<AgentCommandResponse> => {
		const deadline = Date.now() + RESEND_WINDOW_MS;
		try {
			let res: Results["agent.command"];
			for (;;) {
				const { wire, idempotent } = wireCommandFor(command);
				try {
					res = await ctx.ask(node, "agent.command", { agentId, command: wire });
					break;
				} catch (sendError) {
					if (!idempotent || !(sendError instanceof ChannelClosed) || Date.now() >= deadline) throw sendError;
					const readyAgain = await ctx.waitNodeReady(node, deadline);
					if (!readyAgain || !ctx.getCapabilities(node).has(MESSAGE_ID_CAPABILITY) || Date.now() >= deadline) throw sendError;
				}
			}
			const { response } = res;
			let changed = false;
			const data = response.data;
			const confirmedKinds = new Set<string>();
			let hasStaleLane = false;

			for (const item of trackedLanes) {
				if (entry.ledger.markConfirmed(item.lane, item.seq)) confirmedKinds.add(item.kind);
				else hasStaleLane = true;
				entry.ledger.confirm(item.lane, item.seq);
				changed = true;
			}

			let syncedAuthoritativeAgent = false;
			const authoritative = res.agent ? cleanAgent(res.agent) : undefined;
			if (authoritative && !hasStaleLane) {
				const prevRaw = entry.rawAgents.find((a) => a.agentId === agentId);
				maybeResetPrewarmCooldown(entry, agentId, prevRaw?.runState, authoritative.runState);
				upsertRawAgent(entry, authoritative);
				syncedAuthoritativeAgent = true;
				changed = true;
			} else if (confirmedKinds.size > 0) {
				if (confirmedKinds.has("model") && command.type === "set_model") {
					applyConfirmedAgentFields(entry, agentId, {
						provider: authoritative?.provider ?? (typeof data?.provider === "string" ? data.provider : command.provider),
						model: authoritative?.model ?? (typeof data?.model === "string" ? data.model : command.modelId),
					});
				}
				if (confirmedKinds.has("serviceTier")) {
					const confirmedTier =
						authoritative?.serviceTier ??
						(isServiceTier(data?.serviceTier)
							? data.serviceTier
							: command.type === "set_model" || command.type === "set_service_tier"
								? command.serviceTier
								: undefined);
					if (confirmedTier) applyConfirmedAgentFields(entry, agentId, { serviceTier: confirmedTier });
				}
				if (confirmedKinds.has("thinking")) {
					const confirmedThinking =
						authoritative?.thinking ??
						(typeof data?.thinking === "string"
							? data.thinking
							: command.type === "set_thinking_level"
								? command.level
								: command.type === "set_model"
									? command.thinking
									: undefined);
					if (confirmedThinking) applyConfirmedAgentFields(entry, agentId, { thinking: confirmedThinking });
				}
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
				let notifyTelemetry: (() => void) | null = null;
				if (syncedAuthoritativeAgent) {
					syncThreadRunState(entry, agentId);
					const projectedAfter = entry.agents.find((a) => a.agentId === agentId);
					if (projectedAfter) {
						notifyTelemetry = ctx.streamStore.setTelemetry(node, agentId, projectedAfter.telemetry, projectedAfter.contextUsage, {
							sync: true,
						});
					}
				}
				if (notifyPromptHandoffs || notifyTelemetry) ctx.emitWithStream([notifyPromptHandoffs, notifyTelemetry]);
				else ctx.emit();
			}

			if (startedRotation) {
				const thread = entry.agentThreads.get(agentId);
				if (thread?.rotating) {
					if (thread.attached && entry.activeAgentAttachments.has(agentId) && ctx.getChannel(node)) {
						if (!entry.attachingAgents.has(agentId)) ctx.resyncRotatedAgent(node, agentId);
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
	await executeCommandAgent(ctx, node, agentId, { type: "set_service_tier", serviceTier });
	return ctx.getEntry(node).agents.find((a) => a.agentId === agentId);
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
		if (error instanceof NodeRequestError && (error.code === "not_found" || error.code === "already_answered")) {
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
			const { response } = await ctx.ask(node, "agent.command", {
				agentId,
				command: { type: "orchestration", action: "stop", target },
			});
			const data = response.data;
			const parsed = isAgentStopTaskResult(data) ? data : undefined;
			const result: AgentStopTaskResult = {
				stopped: parsed ? parsed.stopped : data?.stopped === true,
				scope: parsed ? parsed.scope : target.kind,
				...(parsed?.abortedIds
					? { abortedIds: parsed.abortedIds }
					: Array.isArray(data?.abortedIds)
						? { abortedIds: data.abortedIds.filter((id): id is string => typeof id === "string") }
						: {}),
			};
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
