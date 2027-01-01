import { ChannelClosed, type ChannelState, NodeChannel, NodeRequestError } from "./channel";
import {
	type AgentCommandContext,
	executeArchiveAgent,
	executeCommandAgent,
	executeDeleteAgent,
	executeReadAgentEntry,
	executeRespondAgent,
	executeSetAgentServiceTier,
	executeStopAgentTask,
} from "./client/agent-commands";
import {
	type AgentReducerContext,
	applyAgentEvent,
	applyTerminalOrNodeEvent,
	commitAttachResult,
	upsertAgentState,
} from "./client/agent-events";
import { NodeLspClient } from "./client/lsp";
import { normalizeMagpieQuotaReport } from "./client/magpie-quota";
import {
	cleanAgent,
	cleanTerminal,
	compareCheckouts,
	emptyThread,
	extractAvailableCommands,
	hasEntryId,
	lastLoadedEntryId,
	mergeEntriesById,
	messageOf,
	normalizeAgentModelProviders,
	withAgentSessionName,
} from "./client/normalize";
import {
	activateWarmAttachment,
	applyFastSpawnAttachState,
	beginThreadSpawnState,
	cancelGraceDetach,
	clearAllGraceTimers,
	clearPendingSpawns,
	deleteLoadedEntriesForAgent,
	deleteLoadedEntriesForNode,
	deleteThread,
	enforceGlobalThreadBudgets,
	enforceWarmAttachments,
	type LoadedEntryLruRecord,
	markThreadLoading,
	markThreadsDetached,
	maybeResetPrewarmCooldown,
	patchThread,
	purgeAgentState,
	reconcilePendingSpawnState,
	recordLoadedEntryLru,
	reprojectAgents,
	reprojectCheckouts,
	reprojectTerminals,
	setThread,
	settlePendingSpawnState,
	touchThreadLru,
	updatePendingSpawnState,
	updateRawAgent,
} from "./client/thread-cache";
import {
	bootstrapLocalTrust,
	buildConfirmedPin,
	buildNodesSnapshot,
	createNodeEntry,
	formatFatalClose,
	maybeAutoPinLocalNode,
	resetRevokedNodeEntry,
	shouldAutoConnectNode,
	TRANSIENT_CLOSE_CODES,
} from "./client/trust";
import {
	type AgentSpawnParams,
	type AgentThreadState,
	type BeginThreadSpawnParams,
	type BeginThreadSpawnResult,
	type CommandAgentOptions,
	DETACH_GRACE_MS,
	EMPTY_CAPABILITIES,
	type FetchMagpieQuotaOptions,
	type LivePairRequest,
	type LocalTrustInfo,
	MAGPIE_QUOTA_CACHE_TTL_MS,
	type NodeEntry,
	type NodesClientOptions,
	type NodesSnapshot,
	PREWARM_COOLDOWN_MS,
	PREWARM_HEADROOM_COOLDOWN_MS,
	type QueuedSpawnCommand,
	type SpawnAgentDetailedResult,
	type SpawnPhase,
} from "./client/types";
import { generateUuidV7 } from "./client/uuidv7";
import {
	type AgentCommand,
	type AgentCommandResponse,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentInfo,
	type AgentKind,
	type AgentPrewarmStatus,
	type AgentProcessControlResult,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentTelemetrySnapshot,
	type AgentTakeOverResult,
	type AgentUIResponse,
	type AttentionUpdated,
	type BotItemsUpdated,
	type RoomUpdated,
	type BrowserInputEvent,
	type Checkout,
	type CheckoutSettings,
	type ClientPairHandshake,
	type ClientRole,
	type CloudConvStatus,
	FILE_HISTORY_CAPABILITY,
	type Identity,
	type ImagesGenerateResult,
	type ImagesListModelsResult,
	type ImagesReadResult,
	LIMITS,
	type MagpieQuotaReport,
	type ModelAuthType,
	type NodeCloudControlSetResult,
	type NodeCloudControlStatusResult,
	type NodeDiagnosticsResult,
	type NodeEvent,
	type NodeSandboxStatusResult,
	type NodeUpgradeResult,
	type NodeUpgradeStatusResult,
	type ParsedPairLink,
	type ProcessControlAction,
	PROCESS_CONTROL_CAPABILITY,
	type Requests,
	type RequestType,
	type Results,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
	sanitizeClientLabel,
	type TerminalInfo,
	toBase64Url,
} from "./contract";
import { NodeFiles } from "./files";
import { clientIdentity, type PinnedNode, webCryptoAvailable } from "./identity";
import {
	type AgentMutationMeta,
	agentLane,
	checkoutLane,
	EMPTY_AGENT_MUTATION_META,
	type OptimisticMutation,
	termLane,
} from "./optimistic-ledger";
import { resolvePairRequestDeadlineMono } from "./pair";
import { LearnedSlashCommandsStore, resolveSlashCommands } from "./slash-commands";
import { type CloudAgentCapabilityState, type CloudNodePresence, NodeSocket, OpenRefused, type SocketCloseInfo } from "./socket";
import { type AgentStreamSnapshot, AgentStreamStore } from "./stream-store";

export {
	agentLabel,
	cleanAgent,
	cleanTerminal,
	compareCheckouts,
	homePath,
	isConversationAgent,
	nodeHasCapability,
	paneCwd,
	paneLabel,
	paneSession,
	parsePendingAgentUIRequest,
	reconcileOptimisticPromptsWithEntries,
} from "./client/normalize";
export {
	type AgentHostExitState,
	type AgentNoticeItem,
	type AgentSpawnParams,
	type AgentThreadHydrationState,
	type AgentThreadState,
	type BeginThreadSpawnParams,
	type BeginThreadSpawnResult,
	type CommandAgentOptions,
	DETACH_GRACE_MS,
	type FetchMagpieQuotaOptions,
	isSpawningPhase,
	type LocalNodeTrustProvider,
	MAGPIE_QUOTA_CACHE_TTL_MS,
	MAX_GLOBAL_LOADED_ENTRIES_BYTES,
	MAX_GLOBAL_THREAD_BUDGET_BYTES,
	MAX_THREAD_NOTICES,
	MAX_WARM_ATTACHMENTS,
	MAX_WARM_THREAD_BUDGET_BYTES,
	MAX_WARM_THREADS,
	type NodeLink,
	type NodesClientOptions,
	type NodesSnapshot,
	type NodeView,
	type OptimisticUserPrompt,
	type PaneSessionView,
	PREWARM_COOLDOWN_MS,
	PREWARM_DEBOUNCE_MS,
	PREWARM_HEADROOM_COOLDOWN_MS,
	type SpawnAgentDetailedResult,
	type SpawnPhase,
} from "./client/types";
export { generateUuidV7 } from "./client/uuidv7";
export type { AgentPrewarmStatus } from "./contract";
export { FileListCache, loadFilePathsSWR, sharedFileListCache } from "./file-list-cache";
export {
	type AgentMutationMeta,
	type AgentRollbackInfo,
	type ApprovalOutcomeTone,
	EMPTY_AGENT_MUTATION_META,
	OptimisticLedger,
	type OptimisticMutation,
	type ResolvedApprovalRecord,
	stopTaskTargetKey,
} from "./optimistic-ledger";
export {
	BUILTIN_AGENT_SLASH_COMMANDS,
	BUILTIN_CONVERSATION_SLASH_COMMANDS,
	builtinSlashCommands,
	resolveSlashCommands,
} from "./slash-commands";
export {
	type AgentStreamSnapshot,
	AgentStreamStore,
	EMPTY_AGENT_STREAM_SNAPSHOT,
	type StreamingBashState,
	type StreamingMessageState,
} from "./stream-store";
export type { CloudAgentCapabilityState, CloudNodePresence };

function pairRequestsEqual(a: readonly LivePairRequest[], b: readonly LivePairRequest[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i]!;
		const y = b[i]!;
		if (x.pid !== y.pid || x.label !== y.label || x.checkCode !== y.checkCode) return false;
	}
	return true;
}

/**
 * Workspace's state outside React: the client key, pins, the browser socket, and one channel per pinned node.
 * Channels open on their own only to pinned nodes; an unpinned node gets a channel only from `pair`.
 */
export class NodesClient {
	#options: NodesClientOptions;
	#identity: Identity | undefined;
	#identitySpki: string | undefined;
	#localTrust: LocalTrustInfo | undefined;
	#socket: NodeSocket | undefined;
	#entries = new Map<string, NodeEntry>();
	#loadedEntriesLru = new Map<string, LoadedEntryLruRecord>();
	#streamStore = new AgentStreamStore();
	#learnedCommands: LearnedSlashCommandsStore;
	#listeners = new Set<() => void>();
	#threadListeners = new Map<string, Set<() => void>>();
	#lastNotifiedThread = new Map<string, AgentThreadState | undefined>();
	#eventListeners = new Set<(node: string, event: NodeEvent) => void>();
	#cloudStatusListeners = new Set<(event: CloudConvStatus) => void>();
	#attentionUpdatedListeners = new Set<(event: AttentionUpdated) => void>();
	#roomUpdatedListeners = new Set<(event: RoomUpdated) => void>();
	#botItemsUpdatedListeners = new Set<(event: BotItemsUpdated) => void>();
	#optPromptSeq = 0;
	#priorityNode: string | undefined;
	#startupTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; channel: NodeChannel }>();
	#snapshot: NodesSnapshot = { status: "loading", nodes: [] };
	#status: NodesSnapshot["status"] = "loading";
	#failure: string | undefined;
	#fatalClose: SocketCloseInfo | undefined;
	#disposed = false;
	#reducerCtx: AgentReducerContext;
	#commandCtx: AgentCommandContext;

	constructor(options: NodesClientOptions) {
		this.#options = options;
		this.#learnedCommands = new LearnedSlashCommandsStore({
			...(options.slashCommandStorage ? { storage: options.slashCommandStorage } : {}),
		});
		const resyncRotatedAgent = (node: string, agentId: string) => {
			void this.attachAgent(node, agentId, { force: true, resetEntries: true }).catch(() => {});
		};
		this.#reducerCtx = {
			streamStore: this.#streamStore,
			learnedCommands: this.#learnedCommands,
			getEntry: (node) => this.#entry(node),
			peekEntry: (node) => this.#entries.get(node),
			getChannel: (node) => this.channel(node),
			emit: () => this.#emit(),
			emitWithStream: (notifiers) => this.#emitWithStream(notifiers),
			emitThreadOnly: (node, agentId, notifiers) => this.#emitThreadOnly(node, agentId, notifiers),
			enforceBudgets: (node, pinnedAgentId, opts) => {
				enforceGlobalThreadBudgets(this.#entries, this.#streamStore, this.#loadedEntriesLru, {
					targetNode: node,
					...(pinnedAgentId ? { pinnedAgentId } : {}),
					...(opts?.inPlaceMap ? { inPlaceMap: true } : {}),
				});
			},
			maybeCatchUpThread: (node, agentId, expectedLeafId) => this.#maybeCatchUpThread(node, agentId, expectedLeafId),
			resyncRotatedAgent,
		};
		this.#commandCtx = {
			reducerCtx: this.#reducerCtx,
			streamStore: this.#streamStore,
			getEntry: (node) => this.#entry(node),
			getChannel: (node) => this.channel(node),
			getCapabilities: (node) => this.capabilities(node),
			waitNodeReady: (node, deadlineMs) => this.#waitNodeReady(node, deadlineMs),
			ask: (node, type, params) => this.#ask(node, type, params),
			emit: () => this.#emit(),
			emitWithStream: (notifiers) => this.#emitWithStream(notifiers),
			recordLoadedEntry: (node, agentId, entryId, text) => {
				const pinnedLoadedKey = recordLoadedEntryLru(this.#loadedEntriesLru, node, agentId, entryId, text);
				enforceGlobalThreadBudgets(this.#entries, this.#streamStore, this.#loadedEntriesLru, {
					targetNode: node,
					pinnedAgentId: agentId,
					pinnedLoadedKey,
				});
			},
			nextPromptId: () => `opt-${Date.now()}-${++this.#optPromptSeq}`,
			cancelPendingSpawn: (node, agentId) => this.cancelPendingSpawn(node, agentId),
			releaseSpawnQueue: (node, agentId, opts) => this.releaseSpawnQueue(node, agentId, opts),
			resyncRotatedAgent,
		};
	}

	async start(): Promise<void> {
		if (!webCryptoAvailable()) {
			this.#status = "insecure";
			this.#emit();
			return;
		}
		try {
			this.#identity = await clientIdentity(this.#options.store);
			this.#identitySpki = toBase64Url(this.#identity.spki);
			for (const pin of await this.#options.store.pins()) this.#entry(pin.node).pin = pin;
		} catch (error) {
			this.#status = "failed";
			this.#failure = messageOf(error);
			this.#emit();
			return;
		}
		if (this.#disposed) return;
		if (this.#options.localTrust) {
			this.#localTrust = await bootstrapLocalTrust(this.#options.localTrust, this.#identity, this.#options.label);
		}
		if (this.#disposed) return;
		this.#socket = new NodeSocket(this.#options.socketUrl, this.#options.socket);
		this.#socket.subscribe(() => this.#sync());
		this.#socket.onCloudConvStatus((event) => {
			for (const listener of this.#cloudStatusListeners) listener(event);
		});
		this.#socket.onAttentionUpdated((event) => {
			for (const listener of this.#attentionUpdatedListeners) listener(event);
		});
		this.#socket.onRoomUpdated((event) => {
			for (const listener of this.#roomUpdatedListeners) listener(event);
		});
		this.#socket.onBotItemsUpdated((event) => {
			for (const listener of this.#botItemsUpdatedListeners) listener(event);
		});
		this.#sync();
	}

	dispose(): void {
		this.#disposed = true;
		const closedErr = new ChannelClosed("closed");
		for (const entry of this.#entries.values()) {
			clearTimeout(entry.retryTimer);
			entry.retryTimer = undefined;
			clearAllGraceTimers(entry);
			clearPendingSpawns(entry, closedErr);
			entry.ledger.dispose();
			entry.lsp?.dispose();
			entry.lsp = undefined;
			entry.channel?.close("closed");
		}
		for (const pending of this.#startupTimers.values()) clearTimeout(pending.timer);
		this.#startupTimers.clear();
		this.#streamStore.dispose();
		this.#threadListeners.clear();
		this.#lastNotifiedThread.clear();
		this.#loadedEntriesLru.clear();
		this.#cloudStatusListeners.clear();
		this.#attentionUpdatedListeners.clear();
		this.#roomUpdatedListeners.clear();
		this.#botItemsUpdatedListeners.clear();
		this.#socket?.dispose();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): NodesSnapshot => this.#snapshot;

	/**
	 * Marks the currently selected workspace node so multi-node reconnects prioritize its startup
	 * fetches at 0ms while staggering non-selected background nodes. Promoting a pending node flushes it immediately.
	 */
	setPriorityNode(node: string | undefined): void {
		this.#priorityNode = node;
		if (!node) return;
		const pending = this.#startupTimers.get(node);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.#startupTimers.delete(node);
		const entry = this.#entries.get(node);
		if (entry && entry.channel === pending.channel && entry.link.kind === "ready") {
			this.#runNodeStartupFetches(node, entry);
		}
	}

	subscribeAgentStream = (node: string, agentId: string, listener: () => void): (() => void) =>
		this.#streamStore.subscribe(node, agentId, listener);

	getAgentStreamSnapshot = (node: string, agentId: string): AgentStreamSnapshot => this.#streamStore.getSnapshot(node, agentId);

	/** Latest projected telemetry for any agent (attached or not), read locally without RPC. */
	getAgentTelemetry = (node: string, agentId: string): AgentTelemetrySnapshot | undefined => {
		const projected = this.#entries.get(node)?.agents.find((agent) => agent.agentId === agentId);
		if (projected) return projected.telemetry;
		return this.#streamStore.getSnapshot(node, agentId).telemetry;
	};

	/** Subscribes to live-relevant telemetry changes (recent steps, compactions, models) without RPC. */
	subscribeAgentTelemetry = (node: string, agentId: string, listener: () => void): (() => void) =>
		this.#streamStore.subscribeTelemetry(node, agentId, listener);

	subscribeAgentThread = (node: string, agentId: string, listener: () => void): (() => void) => {
		const key = `${node}\0${agentId}`;
		let set = this.#threadListeners.get(key);
		if (!set) {
			set = new Set();
			this.#threadListeners.set(key, set);
			this.#lastNotifiedThread.set(key, this.#entries.get(node)?.agentThreads.get(agentId));
		}
		set.add(listener);
		return () => {
			const current = this.#threadListeners.get(key);
			current?.delete(listener);
			if (current?.size === 0) {
				this.#threadListeners.delete(key);
				this.#lastNotifiedThread.delete(key);
			}
		};
	};

	getAgentThreadSnapshot = (node: string, agentId: string): AgentThreadState | undefined =>
		this.#entries.get(node)?.agentThreads.get(agentId);

	recordAgentHandoffKey(node: string, agentId: string, entryId: string, liveKey: string): void {
		this.#streamStore.recordHandoffKey(node, agentId, entryId, liveKey);
	}

	getAgentMutationMeta(node: string, agentId: string): AgentMutationMeta {
		return this.#entries.get(node)?.agentMutationMeta.get(agentId) ?? EMPTY_AGENT_MUTATION_META;
	}

	learnedCommands(node: string, kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
		return this.#learnedCommands.get(node, kind);
	}

	resolveCommands(node: string, agentId: string | undefined, kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
		const entry = this.#entries.get(node);
		const thread = agentId ? entry?.agentThreads.get(agentId) : undefined;
		const live = thread?.availableCommands ?? thread?.lastKnownCommands;
		const resolvedKind: AgentKind =
			agentId && entry?.agents.find((a) => a.agentId === agentId)?.kind === "conversation" ? "conversation" : kind;
		return resolveSlashCommands(resolvedKind, live, this.#learnedCommands.get(node, resolvedKind));
	}

	#beginOptimisticAgentPatch<A extends unknown[]>(
		node: string,
		agentId: string,
		field: string,
		patch: OptimisticMutation["patch"],
		applyRaw: (raw: AgentInfo, ...args: A) => AgentInfo,
	): { commit: (...args: A) => void; rollback: (errorMessage?: string) => void } {
		const entry = this.#entry(node);
		const lane = agentLane(agentId, field);
		const mutation = entry.ledger.begin({ lane, entityKind: "agent", entityId: agentId, patch });
		reprojectAgents(entry);
		this.#emit();
		return {
			commit: (...args: A) => {
				if (entry.ledger.markConfirmed(lane, mutation.seq)) {
					updateRawAgent(entry, agentId, (raw) => applyRaw(raw, ...args));
				}
				entry.ledger.confirm(lane, mutation.seq);
				reprojectAgents(entry);
				this.#emit();
			},
			rollback: (errorMessage) => {
				if (entry.ledger.rollback(lane, mutation.seq, errorMessage)) {
					reprojectAgents(entry);
					this.#emit();
				}
			},
		};
	}

	beginOptimisticAgentName(
		node: string,
		agentId: string,
		name: string | null,
	): { commit: (confirmedName?: string | null) => void; rollback: (errorMessage?: string) => void } {
		return this.#beginOptimisticAgentPatch<[confirmedName?: string | null]>(
			node,
			agentId,
			"name",
			{ kind: "name", name },
			(raw, confirmedName) => {
				const finalName = confirmedName !== undefined ? confirmedName : name;
				return withAgentSessionName(raw, finalName ? sanitize(finalName).trim() || undefined : undefined);
			},
		);
	}

	beginOptimisticAgentWorkspace(
		node: string,
		agentId: string,
		workspaceId: string | null,
	): { commit: () => void; rollback: (errorMessage?: string) => void } {
		return this.#beginOptimisticAgentPatch<[]>(node, agentId, "workspaceId", { kind: "workspaceId", workspaceId }, (raw) => {
			if (raw.kind === "conversation") return raw;
			const { workspaceId: _old, ...rest } = raw;
			return workspaceId ? { ...rest, workspaceId } : rest;
		});
	}

	identitySpki(): string | undefined {
		if (!this.#identity) return undefined;
		return (this.#identitySpki ??= toBase64Url(this.#identity.spki));
	}

	identitySpkiBytes(): Uint8Array | undefined {
		return this.#identity?.spki;
	}

	identityFingerprint(): string | undefined {
		return this.#identity?.fingerprint;
	}

	clientRole(node: string): ClientRole | undefined {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" ? link.welcome.role : undefined;
	}

	channel(node: string): NodeChannel | undefined {
		const entry = this.#entries.get(node);
		return entry?.link.kind === "ready" ? entry.channel : undefined;
	}

	files(node: string): NodeFiles | undefined {
		const entry = this.#entries.get(node);
		const channel = this.channel(node);
		if (!entry || !channel) return undefined;
		if (entry.files?.channel !== channel) {
			entry.files?.dispose();
			const caps = this.capabilities(node);
			entry.files = new NodeFiles(channel, {
				safeWrite: caps.has("safe-write"),
				fileReview: caps.has("file-review"),
				folderReview: caps.has("review-folder"),
				fileHistory: caps.has(FILE_HISTORY_CAPABILITY),
				canReadBytes: caps.has("fs-read-bytes"),
				canReadWebPage: caps.has("web-page-read"),
			});
		}
		return entry.files;
	}

	/** Returns the per-node RFC-011 LSP client (always dormant when the node lacks `"lsp"` capability). */
	lsp(node: string): NodeLspClient | undefined {
		const entry = this.#entries.get(node);
		if (!entry) return undefined;
		const channel = this.channel(node);
		if (!entry.lsp) {
			entry.lsp = new NodeLspClient(node, channel);
		} else if (entry.lsp.channel !== channel) {
			entry.lsp.setChannel(channel);
		}
		return entry.lsp;
	}

	onEvent(listener: (node: string, event: NodeEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** Subscribes to RFC-010 `cloud_conv_status` WS notifications pushed over `/api/v1/node/connect`. */
	onCloudConvStatus(listener: (event: CloudConvStatus) => void): () => void {
		this.#cloudStatusListeners.add(listener);
		return () => this.#cloudStatusListeners.delete(listener);
	}

	/** Latest `attentionSeq` observed from `welcome` or `attention_updated` WS frames. */
	get attentionSeq(): number | undefined {
		return this.#socket?.attentionSeq;
	}

	/** Subscribes to unified `attention_updated` WS notifications pushed over `/api/v1/node/connect`. */
	onAttentionUpdated(listener: (event: AttentionUpdated) => void): () => void {
		this.#attentionUpdatedListeners.add(listener);
		return () => this.#attentionUpdatedListeners.delete(listener);
	}

	/** Subscribes to `room_updated` WS notifications pushed over `/api/v1/node/connect`. */
	onRoomUpdated(listener: (event: RoomUpdated) => void): () => void {
		this.#roomUpdatedListeners.add(listener);
		return () => this.#roomUpdatedListeners.delete(listener);
	}

	/** Subscribes to `bot_items_updated` WS notifications pushed over `/api/v1/node/connect`. */
	onBotItemsUpdated(listener: (event: BotItemsUpdated) => void): () => void {
		this.#botItemsUpdatedListeners.add(listener);
		return () => this.#botItemsUpdatedListeners.delete(listener);
	}

	// --- Pairing & TOFU Pins ---------------------------------------------------------------------------------

	pair(node: string): void {
		const entry = this.#entry(node);
		entry.legacyEnrolRequested = true;
		// Asked for by the owner: after `clients add` this browser connects by itself again, also after a reload.
		if (entry.pin?.removed) {
			const { removed: _removed, ...pin } = entry.pin;
			entry.pin = pin;
			void this.#options.store.pin(pin).catch(() => {});
		}
		this.#connect(node);
	}

	/**
	 * Opens a one-time pair-v2 channel carrying the out-of-band proof and full 256-bit expected node key pin.
	 * MUST only be invoked from an explicit human gesture (`Connect` click), never automatically on mount.
	 */
	connectWithPairLink(parsed: ParsedPairLink, shownName?: string): void {
		const entry = this.#entry(parsed.nodeId);
		entry.pendingPairName = shownName?.trim() || undefined;
		entry.activePairAttempt = true;
		entry.legacyEnrolRequested = false;
		const pair: ClientPairHandshake = {
			pid: parsed.pid,
			secret: parsed.secret,
			expectedNodeFingerprintB64: parsed.nodeFingerprintB64,
			mode: parsed.modeHint ?? "direct",
		};
		if (!this.#socket || !this.#identity || this.#socket.status !== "open") {
			entry.pendingPairConnect = pair;
			entry.link = { kind: "opening" };
			entry.error = undefined;
			entry.errorRequestId = undefined;
			this.#emit();
			return;
		}
		entry.pendingPairConnect = undefined;
		this.#connect(parsed.nodeId, pair);
	}

	/** Updates this browser's pinned name for `node` when the owner explicitly renames the machine. */
	renamePinnedNode(node: string, name: string): void {
		const trimmed = name.trim();
		if (!trimmed) return;
		const entry = this.#entries.get(node);
		if (!entry?.pin) return;
		const updated: PinnedNode = { ...entry.pin, name: trimmed, nameLocked: true };
		entry.pin = updated;
		void this.#options.store.pin(updated).catch(() => {});
		this.#emit();
	}

	/** Cancels an in-flight pair connection (including queued/opening ones) and returns the node to `idle`. */
	cancelPairConnect(node: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		entry.epoch++;
		entry.pendingPairConnect = undefined;
		entry.pendingPairName = undefined;
		entry.activePairAttempt = false;
		entry.legacyEnrolRequested = false;
		this.#drop(entry, "closed");
		entry.link = { kind: "idle" };
		this.#emit();
		if (entry.pin && this.#socket?.status === "open") {
			queueMicrotask(() => {
				if (!this.#disposed) this.#sync();
			});
		}
	}

	/** Clears the transient "This browser is now connected" banner flag for `node`. */
	dismissJustPaired(node: string): void {
		const entry = this.#entries.get(node);
		if (!entry || entry.justPairedAt === undefined) return;
		entry.justPairedAt = undefined;
		this.#emit();
	}

	async confirmPin(node: string): Promise<void> {
		const entry = this.#entry(node);
		const pin = buildConfirmedPin(node, entry, this.#socket);
		await this.#options.store.pin(pin);
		entry.pin = pin;
		this.#drop(entry, "closed");
		this.#connect(node);
	}

	rejectPin(node: string): void {
		const entry = this.#entry(node);
		this.#drop(entry, "closed");
		entry.link = { kind: "closed", code: "fingerprint_mismatch" };
		this.#emit();
	}

	async forgetPin(node: string): Promise<void> {
		await this.#options.store.unpin(node);
		const entry = this.#entry(node);
		entry.pin = undefined;
		this.#drop(entry, "closed");
		entry.link = { kind: "idle" };
		this.#emit();
	}

	retry(node: string): void {
		this.#entry(node).handshakeRetries = 0;
		this.#connect(node);
	}

	// --- Terminals & Capabilities ----------------------------------------------------------------------------

	async createTerminal(node: string, size: { cols: number; rows: number }, cwd?: string, argv?: string[]): Promise<TerminalInfo> {
		return this.#mutateTerminal(node, "term.create", { ...size, ...(cwd ? { cwd } : {}), ...(argv ? { argv } : {}) });
	}

	async restartTerminal(node: string, terminalId: string): Promise<TerminalInfo> {
		return this.#mutateTerminal(node, "term.restart", { terminalId });
	}

	async killTerminal(node: string, terminalId: string): Promise<void> {
		await this.#request(node, (channel) => channel.request("term.kill", { terminalId }));
	}

	sendTermInput(node: string, terminalId: string, data: string, writerEpoch?: number, inSeq?: number): Promise<void> {
		return this.#notify(node, {
			type: "term.input",
			terminalId,
			data,
			...(writerEpoch !== undefined && inSeq !== undefined ? { writerEpoch, inSeq } : {}),
		});
	}

	async renameTerminal(node: string, terminalId: string, label: string | null): Promise<void> {
		const entry = this.#entry(node);
		const lane = termLane(terminalId, "label");
		const mutation = entry.ledger.begin({ lane, entityKind: "terminal", entityId: terminalId, patch: { kind: "termLabel", label } });
		reprojectTerminals(entry);
		this.#emit();
		try {
			const { terminal } = await this.#request(node, (channel) => channel.request("term.rename", { terminalId, label }));
			entry.ledger.confirm(lane, mutation.seq);
			this.#added(node, terminal);
		} catch (error) {
			if (entry.ledger.rollback(lane, mutation.seq)) {
				reprojectTerminals(entry);
				this.#emit();
			}
			throw error;
		}
	}

	capabilities(node: string): ReadonlySet<string> {
		const entry = this.#entries.get(node);
		const link = entry?.link;
		if (!entry || link?.kind !== "ready") return EMPTY_CAPABILITIES;
		const caps = link.welcome.capabilities;
		if (entry.cachedCapabilities?.source === caps) return entry.cachedCapabilities.set;
		const set: ReadonlySet<string> = new Set(caps);
		entry.cachedCapabilities = { source: caps, set };
		return set;
	}

	hasCapability(node: string, capability: string): boolean {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" && link.welcome.capabilities.includes(capability);
	}

	async refreshTerminals(node: string): Promise<void> {
		const channel = this.channel(node);
		const { terminals } = await this.#request(node, (current) => current.request("term.list", {}));
		const entry = this.#entry(node);
		entry.rawTerminals = terminals.map(cleanTerminal);
		reprojectTerminals(entry);
		if (channel && entry.channel === channel) entry.listedBy = channel;
		this.#emit();
	}

	// --- RFC-004 Headless `AgentSession` & Canonical UUIDv7 Spawn Lifecycle ----------------------------------

	async refreshAgents(node: string, includeArchived = false): Promise<void> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!this.capabilities(node).has("agent")) {
			entry.rawAgents = [];
			entry.agentsTruncated = false;
			reprojectAgents(entry);
			if (channel && entry.channel === channel) entry.agentsListedBy = channel;
			this.#emit();
			return;
		}
		const { agents, truncated } = await this.#request(node, (current) =>
			current.request("agent.list", includeArchived ? { includeArchived: true } : {}),
		);
		const isTruncated = truncated === true;
		const cleanedAgents = agents.map(cleanAgent);
		const prevRunStateById = new Map(entry.rawAgents.map((a) => [a.agentId, a.runState] as const));
		for (const agent of cleanedAgents) {
			maybeResetPrewarmCooldown(entry, agent.agentId, prevRunStateById.get(agent.agentId), agent.runState);
		}
		entry.rawAgents = cleanedAgents;
		entry.agentsTruncated = isTruncated;
		if (!isTruncated) {
			const keepStreamIds = new Set<string>();
			for (const agent of cleanedAgents) keepStreamIds.add(agent.agentId);
			for (const id of entry.pendingSpawns.keys()) keepStreamIds.add(id);
			for (const id of entry.activeAgentAttachments) keepStreamIds.add(id);
			this.#streamStore.pruneNodeAgents(node, keepStreamIds);
		}

		const streamNotifiers: Array<(() => void) | null> = [];
		for (const agent of cleanedAgents) {
			if (
				entry.activeAgentAttachments.has(agent.agentId) ||
				entry.agentThreads.has(agent.agentId) ||
				this.#streamStore.hasSubscribers(node, agent.agentId) ||
				this.#streamStore.hasTelemetrySubscribers(node, agent.agentId) ||
				this.#streamStore.hasBucket(node, agent.agentId)
			) {
				streamNotifiers.push(this.#streamStore.setTelemetry(node, agent.agentId, agent.telemetry, agent.contextUsage, { sync: true }));
			}
		}
		reprojectAgents(entry);
		if (channel && entry.channel === channel) entry.agentsListedBy = channel;
		this.#emitWithStream(streamNotifiers);
	}

	beginThreadSpawn(node: string, params: BeginThreadSpawnParams): BeginThreadSpawnResult {
		const entry = this.#entry(node);
		const res = beginThreadSpawnState(entry, params, () => `opt-spawn-${Date.now()}-${++this.#optPromptSeq}`);
		this.#emit();
		return res;
	}

	updatePendingSpawn(
		node: string,
		agentId: string,
		patch: { phase?: SpawnPhase; cwd?: string; checkoutId?: string; worktreePath?: string },
	): void {
		const entry = this.#entries.get(node);
		if (entry && updatePendingSpawnState(entry, agentId, patch)) this.#emit();
	}

	clearSpawnPhase(node: string, agentId: string): void {
		const entry = this.#entries.get(node);
		if (entry && patchThread(entry, agentId, (t) => (t.spawnPhase === undefined ? null : { spawnPhase: undefined }))) {
			this.#emit();
		}
	}

	#reconcileSpawn(
		node: string,
		realAgent: AgentInfo,
		options: {
			incomingCommands?: AgentSlashCommand[];
			phase?: SpawnPhase;
			attached?: boolean;
			promptAccepted?: boolean;
			channel?: NodeChannel;
		} = {},
	): AgentInfo {
		return reconcilePendingSpawnState(
			{
				streamStore: this.#streamStore,
				learnedCommands: this.#learnedCommands,
				commitWireDetach: (n, e, id) => this.#commitWireDetach(n, e, id),
				upsertAgent: (n, a, opts) => upsertAgentState(this.#reducerCtx, n, a, opts),
				stopAgent: (n, id) => this.#stopRawAgent(n, id),
				flushQueuedCommands: (n, id, q) => this.#flushQueuedCommands(n, id, q),
				emit: () => this.#emit(),
				emitWithStream: (notifiers) => this.#emitWithStream(notifiers),
			},
			node,
			this.#entry(node),
			realAgent,
			options,
		);
	}

	releaseSpawnQueue(node: string, agentId: string, options?: { rejectError?: unknown }): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		entry.bootstrapPendingAgents.delete(agentId);
		entry.initialPromptByAgent.delete(agentId);
		const queued = entry.bootstrapQueues.get(agentId);
		entry.bootstrapQueues.delete(agentId);
		if (!queued || queued.length === 0) return;
		if (options?.rejectError !== undefined) {
			const rejectIds = new Set(queued.map((item) => item.optPromptId).filter((id): id is string => Boolean(id)));
			if (
				rejectIds.size > 0 &&
				patchThread(entry, agentId, (t) =>
					t.optimisticPrompts?.some((p) => rejectIds.has(p.id))
						? { optimisticPrompts: t.optimisticPrompts.filter((p) => !rejectIds.has(p.id)) }
						: null,
				)
			) {
				this.#emit();
			}
			for (const item of queued) item.reject(options.rejectError);
			return;
		}
		this.#flushQueuedCommands(node, agentId, queued);
	}

	#flushQueuedCommands(node: string, agentId: string, queued: QueuedSpawnCommand[]): void {
		void (async () => {
			for (const item of queued) {
				try {
					const resp = await this.commandAgent(
						node,
						agentId,
						item.command,
						item.optPromptId
							? { optimisticPromptId: item.optPromptId, bypassBootstrapQueue: true }
							: { skipOptimistic: true, bypassBootstrapQueue: true },
					);
					item.resolve(resp);
				} catch (err) {
					item.reject(err);
				}
			}
		})();
	}

	failPendingSpawn(node: string, agentId: string): void {
		const entry = this.#entries.get(node);
		if (entry && settlePendingSpawnState(node, entry, agentId, false, this.#streamStore)) this.#emit();
	}

	cancelPendingSpawn(node: string, agentId: string): void {
		const entry = this.#entries.get(node);
		if (entry && settlePendingSpawnState(node, entry, agentId, true, this.#streamStore)) this.#emit();
	}

	isSpawningAgent(node: string, agentId: string | undefined): boolean {
		return Boolean(agentId && this.#entries.get(node)?.pendingSpawns.has(agentId));
	}

	isSpawnCancelled(node: string, agentId: string): boolean {
		return this.#entries.get(node)?.cancelledSpawns.has(agentId) ?? false;
	}

	#waitNodeReady(node: string, deadlineMs: number): Promise<boolean> {
		if (this.#disposed) return Promise.resolve(false);
		if (this.channel(node) !== undefined) return Promise.resolve(true);
		const remaining = deadlineMs - Date.now();
		if (remaining <= 0) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let stop = () => {};
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				stop();
				resolve(ok);
			};
			const check = () => {
				if (this.#disposed) return finish(false);
				if (this.channel(node) !== undefined) finish(true);
			};
			const timer = setTimeout(() => finish(false), remaining);
			stop = this.subscribe(check);
			check();
		});
	}

	async #spawnDetailed(node: string, params: AgentSpawnParams): Promise<SpawnAgentDetailedResult> {
		let spawnChannel = this.channel(node);
		const requestedId = params.agentId?.trim() || generateUuidV7();
		const deadline = Date.now() + 5 * 60_000;
		let res: Results["agent.spawn"];
		for (;;) {
			spawnChannel = this.channel(node);
			const idempotent = Boolean(params.initialPrompt?.messageId && this.hasCapability(node, "message-id"));
			const sanitizedParams: AgentSpawnParams =
				params.initialPrompt?.messageId && !idempotent
					? {
							...params,
							initialPrompt: (() => {
								const { messageId: _, ...rest } = params.initialPrompt;
								return rest;
							})(),
						}
					: params;
			try {
				res = await this.#ask(node, "agent.spawn", { ...sanitizedParams, agentId: requestedId });
				break;
			} catch (spawnError) {
				if (!idempotent || !(spawnError instanceof ChannelClosed) || Date.now() >= deadline) throw spawnError;
				const readyAgain = await this.#waitNodeReady(node, deadline);
				if (!readyAgain || !this.hasCapability(node, "message-id") || Date.now() >= deadline) throw spawnError;
			}
		}
		const entry = this.#entry(node);
		const cleaned = cleanAgent(res.agent);
		const cmds = extractAvailableCommands(res);
		const attachedOnSameChannel = res.attached === true && Boolean(spawnChannel && entry.channel === spawnChannel);
		const promptAccepted = res.promptAccepted === true;

		// N-1 daemon fallback: if an older daemon ignored `params.agentId` and assigned its own ID, re-key cleanly.
		if (cleaned.agentId !== requestedId) {
			if (entry.cancelledSpawns.has(requestedId)) {
				entry.cancelledSpawns.set(cleaned.agentId, false);
				settlePendingSpawnState(node, entry, requestedId, true, this.#streamStore);
			} else {
				const pendingRec = entry.pendingSpawns.get(requestedId);
				if (pendingRec) {
					entry.pendingSpawns.delete(requestedId);
					entry.pendingSpawns.set(cleaned.agentId, { ...pendingRec, agentId: cleaned.agentId });
					const initialPrompt = entry.initialPromptByAgent.get(requestedId);
					entry.initialPromptByAgent.delete(requestedId);
					if (initialPrompt) entry.initialPromptByAgent.set(cleaned.agentId, initialPrompt);
					const prevThread = entry.agentThreads.get(requestedId);
					if (prevThread) {
						deleteThread(entry, requestedId);
						setThread(entry, cleaned.agentId, {
							...prevThread,
							agentId: cleaned.agentId,
							optimisticPrompts: (prevThread.optimisticPrompts ?? []).map((p) => ({ ...p, agentId: cleaned.agentId })),
						});
					}
					this.#streamStore.deleteAgent(node, requestedId);
				}
			}
		}

		const tracked =
			entry.pendingSpawns.has(cleaned.agentId) ||
			entry.cancelledSpawns.has(cleaned.agentId) ||
			entry.initialPromptByAgent.has(cleaned.agentId);
		if (tracked) {
			const wasCancelled = entry.cancelledSpawns.has(cleaned.agentId);
			const reconciled = this.#reconcileSpawn(node, cleaned, {
				...(cmds ? { incomingCommands: cmds } : {}),
				attached: attachedOnSameChannel,
				promptAccepted,
				...(spawnChannel ? { channel: spawnChannel } : {}),
				...(attachedOnSameChannel ? { phase: cleaned.runState === "queued" ? "queued" : "hydrating" } : {}),
			});
			return {
				agent: reconciled,
				attached: !wasCancelled && attachedOnSameChannel,
				promptAccepted: !wasCancelled && promptAccepted,
				...(cmds ? { availableCommands: cmds } : {}),
			};
		}

		if (attachedOnSameChannel) {
			applyFastSpawnAttachState(node, entry, cleaned, (n, e, id) => this.#commitWireDetach(n, e, id), {
				...(cmds ? { incomingCommands: cmds } : {}),
			});
		}
		upsertAgentState(this.#reducerCtx, node, cleaned, {
			...(cmds ? { incomingCommands: cmds } : {}),
			...(attachedOnSameChannel ? { forceEmit: true } : {}),
		});
		return {
			agent: entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned,
			attached: attachedOnSameChannel,
			promptAccepted,
			...(cmds ? { availableCommands: cmds } : {}),
		};
	}

	spawnAgentDetailed(node: string, params: AgentSpawnParams): Promise<SpawnAgentDetailedResult> {
		return this.#spawnDetailed(node, params);
	}

	async spawnAgent(node: string, params: AgentSpawnParams): Promise<AgentInfo> {
		return (await this.spawnAgentDetailed(node, params)).agent;
	}

	async prewarmAgent(node: string, agentId: string): Promise<AgentPrewarmStatus | undefined> {
		if (this.#disposed || !agentId) return undefined;
		const channel = this.channel(node);
		const entry = this.#entries.get(node);
		if (!channel || !entry || entry.pendingSpawns.has(agentId)) return undefined;
		const agent = entry.agents.find((a) => a.agentId === agentId);
		if (!agent || agent.archived || agent.runState !== "hibernated") return undefined;
		if (entry.prewarmInFlight.has(agentId) || Date.now() < (entry.prewarmCooldownUntil.get(agentId) ?? 0)) return undefined;

		entry.prewarmInFlight.add(agentId);
		try {
			const res = await channel.request("agent.prewarm", { agentId });
			const cooldownMs = res.status === "skipped_headroom" ? PREWARM_HEADROOM_COOLDOWN_MS : PREWARM_COOLDOWN_MS;
			if (entry.channel === channel) entry.prewarmCooldownUntil.set(agentId, Date.now() + cooldownMs);
			return res.status;
		} catch {
			if (entry.channel === channel) entry.prewarmCooldownUntil.set(agentId, Date.now() + PREWARM_COOLDOWN_MS);
			return undefined;
		} finally {
			entry.prewarmInFlight.delete(agentId);
		}
	}

	async prefetchAgent(node: string, agentId: string, options: { limit?: number } = {}): Promise<Results["agent.attach"] | undefined> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!channel || !this.capabilities(node).has("agent") || entry.pendingSpawns.has(agentId)) return undefined;

		const existing = entry.agentThreads.get(agentId);
		if (existing?.hydrationState === "hydrated" || existing?.hydrationState === "loading") return undefined;
		if (entry.activeAgentAttachments.has(agentId)) return undefined;

		const inFlightAttach = entry.attachingAgents.get(agentId);
		if (inFlightAttach && inFlightAttach.channel === channel) return inFlightAttach.promise;
		const inFlightPrefetch = entry.prefetchingAgents.get(agentId);
		if (inFlightPrefetch && inFlightPrefetch.channel === channel) return inFlightPrefetch.promise;

		const promise = (async (): Promise<Results["agent.attach"] | undefined> => {
			try {
				const result = await this.#ask(node, "agent.attach", { agentId, limit: options.limit ?? 80 });
				const stillAttached = entry.activeAgentAttachments.has(agentId) && entry.channel === channel;
				const hydrated = commitAttachResult(this.#reducerCtx, node, entry, agentId, result, {
					channel,
					afterEntryId: undefined,
					resetEntries: false,
					stillAttached,
				});
				if (!stillAttached && entry.channel === channel) void channel.request("agent.detach", { agentId }).catch(() => {});
				return hydrated;
			} catch {
				if (
					entry.activeAgentAttachments.has(agentId) &&
					patchThread(entry, agentId, (cur) => (cur.hydrationState === "loading" ? { hydrationState: "unloaded" } : null))
				) {
					this.#emit();
				}
				return undefined;
			}
		})();

		entry.prefetchingAgents.set(agentId, { channel, promise });
		try {
			return await promise;
		} finally {
			if (entry.prefetchingAgents.get(agentId)?.promise === promise) entry.prefetchingAgents.delete(agentId);
		}
	}

	async attachAgent(
		node: string,
		agentId: string,
		options: { afterEntryId?: string; limit?: number; force?: boolean; resetEntries?: boolean } = {},
	): Promise<Results["agent.attach"]> {
		const entry = this.#entry(node);
		if (entry.pendingSpawns.has(agentId)) {
			const pendingThread = entry.agentThreads.get(agentId);
			const pendingAgent = entry.agents.find((a) => a.agentId === agentId);
			return {
				generation: pendingThread?.generation ?? 0,
				sessionId: pendingThread?.sessionId ?? agentId,
				leafId: pendingThread?.leafId ?? null,
				entries: pendingThread?.entries ?? [],
				hasMoreBefore: false,
				resync: false,
				runState: pendingThread?.runState ?? "running",
				pendingRequests: [],
				...(pendingAgent ? { agent: pendingAgent } : {}),
			};
		}
		const channel = this.channel(node);
		activateWarmAttachment(node, entry, agentId, (n, e, id) => this.#commitWireDetach(n, e, id));
		const existing = entry.agentThreads.get(agentId);
		if (existing) touchThreadLru(entry, agentId);

		if (channel) {
			const inFlight = entry.attachingAgents.get(agentId);
			if (inFlight && inFlight.channel === channel) return inFlight.promise;
			const inFlightPrefetch = entry.prefetchingAgents.get(agentId);
			if (inFlightPrefetch && inFlightPrefetch.channel === channel && !options.force && !options.resetEntries) {
				if (markThreadLoading(entry, agentId)) this.#emit();
				const prefetched = await inFlightPrefetch.promise;
				if (prefetched) return prefetched;
			}
			if (
				!options.force &&
				!options.resetEntries &&
				existing?.attached &&
				existing.hydrationState === "hydrated" &&
				!existing.rotating &&
				(options.afterEntryId === undefined || options.afterEntryId === lastLoadedEntryId(existing)) &&
				options.limit === undefined
			) {
				const existingAgent = entry.agents.find((a) => a.agentId === agentId);
				return {
					generation: existing.generation,
					sessionId: existing.sessionId,
					leafId: existing.leafId,
					entries: existing.entries,
					hasMoreBefore: existing.hasMoreBefore,
					resync: false,
					...(existing.inflight ? { inflight: existing.inflight } : {}),
					runState: existing.runState,
					pendingRequests: existingAgent?.pendingRequests ?? [],
					...(existingAgent ? { agent: existingAgent } : {}),
					...(existing.availableCommands !== undefined ? { availableCommands: existing.availableCommands } : {}),
				};
			}
		}

		if (markThreadLoading(entry, agentId)) this.#emit();

		const resetEntries = Boolean(options.resetEntries || existing?.rotating);
		const afterEntryId = resetEntries ? undefined : (options.afterEntryId ?? lastLoadedEntryId(existing));
		const promise = (async () => {
			try {
				const result = await this.#ask(node, "agent.attach", {
					agentId,
					...(afterEntryId ? { afterEntryId } : {}),
					limit: options.limit ?? 200,
				});
				const stillAttached = entry.activeAgentAttachments.has(agentId) && (!channel || entry.channel === channel);
				return commitAttachResult(this.#reducerCtx, node, entry, agentId, result, {
					channel,
					afterEntryId,
					resetEntries,
					stillAttached,
				});
			} catch (error) {
				if (
					patchThread(entry, agentId, (cur) =>
						cur.hydrationState === "loading" || cur.rotating
							? { ...(cur.hydrationState === "loading" ? { hydrationState: "unloaded" as const } : {}), rotating: false }
							: null,
					)
				) {
					this.#emit();
				}
				throw error;
			}
		})();
		if (channel) entry.attachingAgents.set(agentId, { channel, promise });
		try {
			return await promise;
		} finally {
			if (entry.attachingAgents.get(agentId)?.promise === promise) entry.attachingAgents.delete(agentId);
		}
	}

	async loadAgentEntries(node: string, agentId: string, beforeEntryId: string, limit = 200): Promise<Results["agent.entries"]> {
		const result = await this.#ask(node, "agent.entries", { agentId, beforeEntryId, limit });
		const entry = this.#entry(node);
		const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId));
		setThread(
			entry,
			agentId,
			{
				...current,
				generation: result.generation,
				sessionId: result.sessionId,
				entries: mergeEntriesById(current.entries, result.entries, true),
				hasMoreBefore: result.hasMoreBefore,
			},
			true,
		);
		enforceGlobalThreadBudgets(this.#entries, this.#streamStore, this.#loadedEntriesLru, { targetNode: node, pinnedAgentId: agentId });
		this.#emit();
		return result;
	}

	readAgentEntry(node: string, agentId: string, entryId: string, chunkSize: number = LIMITS.maxEntryReadBytes): Promise<string> {
		return executeReadAgentEntry(this.#commandCtx, node, agentId, entryId, chunkSize);
	}

	readAgentContextDetails(node: string, agentId: string, category?: AgentContextCategory): Promise<AgentContextDetailsResult> {
		return this.#ask(node, "agent.context_details", { agentId, ...(category ? { category } : {}) });
	}

	async detachAgent(node: string, agentId: string, options: { immediate?: boolean } = {}): Promise<void> {
		const entry = this.#entry(node);
		if (entry.pendingSpawns.has(agentId)) return;
		const channel = this.channel(node);
		if (options.immediate || !channel) {
			cancelGraceDetach(entry, agentId);
			await this.#commitWireDetach(node, entry, agentId);
			return;
		}
		if (!entry.activeAgentAttachments.has(agentId) && !entry.attachingAgents.has(agentId)) return;
		cancelGraceDetach(entry, agentId);
		const timer = setTimeout(() => {
			entry.graceDetachTimers.delete(agentId);
			if (this.#disposed) return;
			void this.#commitWireDetach(node, entry, agentId);
		}, DETACH_GRACE_MS);
		entry.graceDetachTimers.set(agentId, { timer, scheduledAt: Date.now() });
		enforceWarmAttachments(node, entry, (n, e, id) => this.#commitWireDetach(n, e, id));
	}

	async #commitWireDetach(node: string, entry: NodeEntry, agentId: string): Promise<void> {
		const wasActive = entry.activeAgentAttachments.delete(agentId);
		entry.attachingAgents.delete(agentId);
		entry.agentSyncAttemptedLeaf.delete(agentId);
		const wasAttached = patchThread(entry, agentId, (t) => (t.attached ? { attached: false } : null));
		enforceGlobalThreadBudgets(this.#entries, this.#streamStore, this.#loadedEntriesLru, { targetNode: node });
		if (wasAttached) this.#emit();
		const channel = this.channel(node);
		if (channel && (wasActive || wasAttached)) await channel.request("agent.detach", { agentId }).catch(() => {});
	}

	commandAgent(node: string, agentId: string, command: AgentCommand, options?: CommandAgentOptions): Promise<AgentCommandResponse> {
		return executeCommandAgent(this.#commandCtx, node, agentId, command, options);
	}

	setAgentServiceTier(node: string, agentId: string, serviceTier: ServiceTier): Promise<AgentInfo | undefined> {
		return executeSetAgentServiceTier(this.#commandCtx, node, agentId, serviceTier);
	}

	respondAgent(node: string, agentId: string, requestId: string, response: AgentUIResponse): Promise<AgentInfo> {
		return executeRespondAgent(this.#commandCtx, node, agentId, requestId, response);
	}

	archiveAgent(node: string, agentId: string, archived: boolean, pinned?: boolean): Promise<AgentInfo> {
		return executeArchiveAgent(this.#commandCtx, node, agentId, archived, pinned);
	}

	toggleAgentPin(node: string, agentId: string): Promise<AgentInfo> {
		const projected = this.#entry(node).agents.find((a) => a.agentId === agentId);
		return this.archiveAgent(node, agentId, projected?.archived ?? false, !(projected?.pinned ?? false));
	}

	/** An agent of the node, also an archived one, which the lists leave out; undefined when the node has it no more. */
	async findAgent(node: string, agentId: string): Promise<AgentInfo | undefined> {
		const known = this.#entry(node).agents.find((item) => item.agentId === agentId);
		if (known) return known;
		const { agents } = await this.#ask(node, "agent.list", { includeArchived: true });
		const found = agents.find((item) => item.agentId === agentId);
		if (!found) return undefined;
		const cleaned = cleanAgent(found);
		upsertAgentState(this.#reducerCtx, node, cleaned);
		return cleaned;
	}

	/** Only for a node that offers `dismiss-interruption`. */
	async dismissInterruption(node: string, agentId: string): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.dismiss_interruption", { agentId });
		const cleaned = cleanAgent(agent);
		upsertAgentState(this.#reducerCtx, node, cleaned);
		return cleaned;
	}

	async resumeAgent(node: string, sessionId: string): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.resume", { sessionId });
		const cleaned = cleanAgent(agent);
		upsertAgentState(this.#reducerCtx, node, cleaned);
		return cleaned;
	}

	deleteAgent(node: string, sessionId: string, options?: { beforeNodeDelete?: () => Promise<void> }): Promise<Results["agent.delete"]> {
		return executeDeleteAgent(this.#commandCtx, node, sessionId, options);
	}

	async #stopRawAgent(node: string, agentId: string, signal?: AgentSignal): Promise<void> {
		await this.#ask(node, "agent.stop", { agentId, ...(signal ? { signal } : {}) });
	}

	async stopAgent(node: string, agentId: string, signal?: AgentSignal): Promise<void> {
		const entry = this.#entry(node);
		if (entry.pendingSpawns.has(agentId)) {
			this.cancelPendingSpawn(node, agentId);
			return;
		}
		if (entry.cancelledSpawns.has(agentId)) return;
		await this.#stopRawAgent(node, agentId, signal);
	}

	stopAgentTask(node: string, agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> {
		return executeStopAgentTask(this.#commandCtx, node, agentId, target);
	}

	/** Capability-gated read-only Git history (`git.log`). Never sent to older nodes without `"file-history"`. */
	async gitLog(node: string, params: Requests["git.log"]): Promise<Results["git.log"]> {
		if (!this.hasCapability(node, FILE_HISTORY_CAPABILITY)) {
			throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
		}
		return this.#ask(node, "git.log", params);
	}

	/** `fs.gitShow`; commit refs and `pathAtCommit` require `"file-history"`, while `HEAD`/`index` stay backward-compatible. */
	async gitShow(node: string, params: Requests["fs.gitShow"]): Promise<Results["fs.gitShow"]> {
		if ((params.commit !== undefined || params.pathAtCommit !== undefined) && !this.hasCapability(node, FILE_HISTORY_CAPABILITY)) {
			throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
		}
		return this.#ask(node, "fs.gitShow", params);
	}

	/** Capability-gated post-HEAD draft list (`fs.draftList`). */
	async draftList(node: string, params: Requests["fs.draftList"]): Promise<Results["fs.draftList"]> {
		if (!this.hasCapability(node, FILE_HISTORY_CAPABILITY)) {
			throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
		}
		return this.#ask(node, "fs.draftList", params);
	}

	/** Capability-gated post-HEAD draft snapshot (`fs.draftSnapshot`). */
	async draftSnapshot(node: string, params: Requests["fs.draftSnapshot"]): Promise<Results["fs.draftSnapshot"]> {
		if (!this.hasCapability(node, FILE_HISTORY_CAPABILITY)) {
			throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
		}
		return this.#ask(node, "fs.draftSnapshot", params);
	}

	/** Capability-gated post-HEAD draft content (`fs.draftRead`). */
	async draftRead(node: string, params: Requests["fs.draftRead"]): Promise<Results["fs.draftRead"]> {
		if (!this.hasCapability(node, FILE_HISTORY_CAPABILITY)) {
			throw new NodeRequestError({ code: "unsupported", message: "This node does not support file history." });
		}
		return this.#ask(node, "fs.draftRead", params);
	}

	/**
	 * Capability-gated process control (`agent.process`): stop, restart, or read a bounded redacted log tail for a
	 * managed process owned by the agent's session. Never sent to older nodes without `"process-control"`.
	 */
	async controlAgentProcess(
		node: string,
		params: { agentId: string; processId: string; action: ProcessControlAction; tailBytes?: number },
	): Promise<AgentProcessControlResult> {
		if (!this.hasCapability(node, PROCESS_CONTROL_CAPABILITY)) {
			throw new NodeRequestError({
				code: "unsupported",
				message: "This node does not support process control.",
			});
		}
		return this.#ask(node, "agent.process", params);
	}

	setAgentWorkspaceLocal(node: string, agentId: string, workspaceId: string | null): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		if (
			updateRawAgent(entry, agentId, (item) => {
				if (item.kind === "conversation") return item;
				const { workspaceId: _old, ...rest } = item;
				return workspaceId ? { ...rest, workspaceId } : rest;
			})
		) {
			reprojectAgents(entry);
			this.#emit();
		}
	}

	async agentModels(node: string): Promise<Results["agent.models"]> {
		return normalizeAgentModelProviders(await this.#ask(node, "agent.models", {}));
	}

	// --- RFC-004 Clients, Models, Upgrade, Diagnostics -------------------------------------------------------

	async listClients(node: string): Promise<Results["clients.list"]> {
		const res = await this.#ask(node, "clients.list", {});
		if (Array.isArray(res.pairRequests)) {
			const entry = this.#entry(node);
			const next: LivePairRequest[] = res.pairRequests.map((req) => {
				const expiresMono = resolvePairRequestDeadlineMono(req);
				return {
					...req,
					label: sanitize(req.label),
					...(expiresMono !== undefined ? { expiresMono } : {}),
				};
			});
			if (!pairRequestsEqual(entry.pairRequests, next)) {
				entry.pairRequests = next;
				this.#emit();
			}
		}
		return res;
	}
	allowClient(node: string, params: Requests["clients.allow"]): Promise<Results["clients.allow"]> {
		return this.#ask(node, "clients.allow", params);
	}
	async removeClient(node: string, fingerprint: string): Promise<Results["clients.remove"]> {
		try {
			return await this.#ask(node, "clients.remove", { fingerprint });
		} catch (error) {
			// Removing this very browser closes our own channel with `client_removed` before the reply arrives.
			if (fingerprint === this.#identity?.fingerprint && error instanceof ChannelClosed && error.code === "client_removed") {
				return { removed: true };
			}
			throw error;
		}
	}
	createPairInvite(node: string): Promise<Results["clients.pair_create"]> {
		return this.#ask(node, "clients.pair_create", {});
	}
	cancelPairInvite(node: string, pid: string): Promise<Results["clients.pair_cancel"]> {
		return this.#ask(node, "clients.pair_cancel", { pid });
	}
	async approvePairRequest(node: string, pid: string, checkCode: string): Promise<Results["clients.pair_approve"]> {
		const res = await this.#ask(node, "clients.pair_approve", { pid, checkCode });
		this.#removePairRequest(node, pid);
		return res;
	}
	async denyPairRequest(node: string, pid: string): Promise<Results["clients.pair_deny"]> {
		const res = await this.#ask(node, "clients.pair_deny", { pid });
		this.#removePairRequest(node, pid);
		return res;
	}
	/**
	 * Finds other currently `ready` nodes where `fingerprint` is present in the node's allowlist,
	 * for the inline multi-node revocation checkbox in Settings.
	 */
	async findClientOnOtherNodes(excludeNodeId: string, fingerprint: string): Promise<Array<{ nodeId: string; nodeName: string }>> {
		const candidates: Array<{ nodeId: string; nodeName: string }> = [];
		for (const [nodeId, entry] of this.#entries) {
			if (nodeId === excludeNodeId || entry.link.kind !== "ready") continue;
			const nodeName = this.#socket?.nodes.find((n) => n.id === nodeId)?.name ?? entry.pin?.name ?? nodeId;
			candidates.push({ nodeId, nodeName: sanitize(nodeName) });
		}
		if (candidates.length === 0) return [];
		const checks = await Promise.allSettled(
			candidates.map(async (item) => {
				const res = await this.listClients(item.nodeId);
				return res.clients.some((c) => c.fingerprint === fingerprint) ? item : null;
			}),
		);
		const matches: Array<{ nodeId: string; nodeName: string }> = [];
		for (const outcome of checks) {
			if (outcome.status === "fulfilled" && outcome.value) matches.push(outcome.value);
		}
		return matches;
	}
	/**
	 * Removes `fingerprint` from each selected node, continuing past offline or failing nodes and reporting them cleanly.
	 */
	async removeClientAcrossNodes(
		nodeIds: readonly string[],
		fingerprint: string,
	): Promise<{ removed: string[]; failed: Array<{ nodeId: string; nodeName: string; reason: string }> }> {
		const removed: string[] = [];
		const failed: Array<{ nodeId: string; nodeName: string; reason: string }> = [];
		const results = await Promise.allSettled(
			nodeIds.map(async (nodeId) => {
				const nodeName = sanitize(this.#socket?.nodes.find((n) => n.id === nodeId)?.name ?? this.#entries.get(nodeId)?.pin?.name ?? nodeId);
				if (!this.channel(nodeId)) {
					return { nodeId, nodeName, ok: false as const, reason: "Offline" };
				}
				try {
					await this.removeClient(nodeId, fingerprint);
					return { nodeId, nodeName, ok: true as const };
				} catch (error) {
					return { nodeId, nodeName, ok: false as const, reason: messageOf(error) };
				}
			}),
		);
		for (const outcome of results) {
			if (outcome.status === "fulfilled") {
				if (outcome.value.ok) removed.push(outcome.value.nodeId);
				else failed.push({ nodeId: outcome.value.nodeId, nodeName: outcome.value.nodeName, reason: outcome.value.reason });
			}
		}
		return { removed, failed };
	}
	modelsStatus(node: string): Promise<Results["models.status"]> {
		return this.#ask(node, "models.status", {});
	}
	modelsLoginStart(node: string, providerId: string, authType: ModelAuthType): Promise<Results["models.login_start"]> {
		return this.#ask(node, "models.login_start", { providerId, authType });
	}
	async modelsLoginRespond(node: string, params: Requests["models.login_respond"]): Promise<void> {
		await this.#ask(node, "models.login_respond", params);
	}
	async modelsLoginCancel(node: string, loginId: string): Promise<void> {
		await this.#ask(node, "models.login_cancel", { loginId });
	}
	async modelsLogout(node: string, providerId: string): Promise<void> {
		await this.#ask(node, "models.logout", { providerId });
	}
	async modelsSyncMagpie(node: string, params: Requests["models.sync_magpie"]): Promise<Results["models.sync_magpie"]> {
		const res = await this.#ask(node, "models.sync_magpie", params);
		this.#entries.get(node)?.magpieQuotaCache.clear();
		return res;
	}

	/** Synchronously returns the most recent cached `MagpieQuotaReport` for `node`, if any. */
	peekMagpieQuota(node: string, selectedModelId?: string): MagpieQuotaReport | undefined {
		const entry = this.#entries.get(node);
		if (!entry || entry.link.kind !== "ready" || !this.hasCapability(node, "magpie-quota")) return undefined;
		const key = selectedModelId ?? "";
		const hit = entry.magpieQuotaCache.get(key) ?? (key ? entry.magpieQuotaCache.get("") : undefined);
		if (!hit || hit.epoch !== entry.epoch) return undefined;
		return hit.report;
	}

	/**
	 * Queries Magpie subscription quota from `node` (`magpie.quota` RPC), gated on the
	 * `"magpie-quota"` node capability. Returns `undefined` cleanly on N-1 nodes without the
	 * capability, disconnected nodes, or peers replying with `unsupported` / `not_found`.
	 */
	async fetchMagpieQuota(node: string, options: FetchMagpieQuotaOptions = {}): Promise<MagpieQuotaReport | undefined> {
		if (!this.hasCapability(node, "magpie-quota")) return undefined;
		const channel = this.channel(node);
		if (!channel) return undefined;
		const entry = this.#entry(node);
		const cacheKey = options.selectedModelId ?? "";
		if (!options.force && !options.refreshCatalog) {
			const cached = entry.magpieQuotaCache.get(cacheKey);
			if (cached && cached.epoch === entry.epoch && Date.now() - cached.cachedAt < MAGPIE_QUOTA_CACHE_TTL_MS) {
				return cached.report;
			}
		}
		const params: Requests["magpie.quota"] = {
			...(options.selectedModelId ? { selectedModelId: options.selectedModelId } : {}),
			...(options.refreshCatalog ? { refreshCatalog: true } : {}),
		};
		try {
			const raw = await channel.requestCancelable("magpie.quota", params, options.signal).promise;
			const report = normalizeMagpieQuotaReport(raw);
			if (!report) return undefined;
			if (this.#entries.get(node)?.epoch === entry.epoch) {
				entry.magpieQuotaCache.set(cacheKey, { report, cachedAt: Date.now(), epoch: entry.epoch });
			}
			return report;
		} catch (error) {
			if (error instanceof NodeRequestError && (error.code === "unsupported" || error.code === "not_found")) {
				return undefined;
			}
			throw error;
		}
	}
	/** Lists Magpie image models from a capability-gated node (`magpie-images`). */
	async listImageModels(node: string): Promise<ImagesListModelsResult> {
		if (!this.hasCapability(node, "magpie-images")) return { models: [] };
		return this.#ask(node, "images.listModels", {});
	}

	/** Starts (or replays, by `jobId`) one Magpie image generation on a capability-gated node. */
	async generateImage(node: string, params: Requests["images.generate"]): Promise<ImagesGenerateResult> {
		return this.#ask(node, "images.generate", params);
	}

	/** Reads one ranged chunk of a generated image as base64. */
	async readImageChunk(node: string, params: Requests["images.read"]): Promise<ImagesReadResult> {
		return this.#ask(node, "images.read", params);
	}

	/** Releases a generated image job and its temporary bytes on the node. */
	async releaseImage(node: string, jobId: string): Promise<void> {
		await this.#ask(node, "images.release", { jobId });
	}

	upgradeNode(node: string, params: Requests["node.upgrade"] = {}): Promise<NodeUpgradeResult> {
		return this.#ask(node, "node.upgrade", params);
	}
	nodeUpgradeStatus(node: string, checkNow = false): Promise<NodeUpgradeStatusResult> {
		return this.#ask(node, "node.upgrade_status", checkNow ? { checkNow: true } : {});
	}
	setNodeUpgradeConfig(node: string, params: Requests["node.upgrade_config"]): Promise<NodeUpgradeStatusResult> {
		return this.#ask(node, "node.upgrade_config", params);
	}

	async nodeDiagnostics(node: string, includeLogs = false): Promise<{ diagnostics: NodeDiagnosticsResult; requestId: string }> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		const { result, requestId } = await channel.requestWithId("node.diagnostics", includeLogs ? { includeLogs: true } : {});
		return { diagnostics: result, requestId };
	}

	/** Node command-sandbox status (`RFC-013` §9): backend probe + `sandbox.json` override state. Throws when disconnected, mirroring `nodeDiagnostics`. Capability gating stays in components. */
	nodeSandboxStatus(node: string, refreshProbe = false): Promise<NodeSandboxStatusResult> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("node.sandbox_status", refreshProbe ? { refreshProbe: true } : {});
	}

	/** Node command-sandbox config write (`RFC-013` §9): set/clear the node default or clear the `sandbox.json` override file. Throws when disconnected. */
	nodeSandboxConfig(node: string, params: Requests["node.sandbox_config"]): Promise<NodeSandboxStatusResult> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("node.sandbox_config", params);
	}

	/** Owner E2E read-only Node GC scan (`node.gc_scan`, RFC-017). Throws when disconnected; callers gate on the node-gc capability. */
	gcScan(node: string, params: Requests["node.gc_scan"] = {}): Promise<Results["node.gc_scan"]> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("node.gc_scan", params);
	}

	/** Owner E2E Node GC run (`node.gc_run`, RFC-017). Accepts only opaque candidate ids from a recent scan. Throws when disconnected. */
	gcRun(node: string, params: Requests["node.gc_run"]): Promise<Results["node.gc_run"]> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("node.gc_run", params);
	}

	// --- RFC-015 Phase 4 Owner E2E Cloud Control & Take Over -------------------------------------------------

	/** Owner E2E read of the node's Cloud Bot control ceiling (`node.cloud_control_status`). Returns `undefined` only when disconnected or on `unsupported` / `not_found`; rethrows all other errors. */
	async nodeCloudControlStatus(node: string): Promise<NodeCloudControlStatusResult | undefined> {
		const channel = this.channel(node);
		if (!channel) return undefined;
		try {
			return await channel.request("node.cloud_control_status", {});
		} catch (error) {
			if (error instanceof NodeRequestError && (error.code === "unsupported" || error.code === "not_found")) {
				return undefined;
			}
			throw error;
		}
	}

	/** Owner E2E write of the node's Cloud Bot control ceiling (`node.cloud_control_set`). Never swallows errors. */
	nodeCloudControlSet(node: string, params: Requests["node.cloud_control_set"]): Promise<NodeCloudControlSetResult> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("node.cloud_control_set", params);
	}

	/** Explicit Human Take over of a Bot-controlled agent (`agent.take_over`, RFC-015 §6.1). Surfaces daemon errors cleanly. */
	agentTakeOver(node: string, agentId: string, sessionId?: string): Promise<AgentTakeOverResult> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request("agent.take_over", { agentId, ...(sessionId ? { sessionId } : {}) });
	}

	// --- RFC-005 Browser & WebRTC Plane 1 Signaling ----------------------------------------------------------

	browserAttach(node: string, params: Requests["browser.attach"]): Promise<Results["browser.attach"]> {
		return this.#ask(node, "browser.attach", params);
	}
	async browserDetach(node: string, agentId: string): Promise<void> {
		await this.#ask(node, "browser.detach", { agentId });
	}
	browserControl(node: string, params: Requests["browser.control"]): Promise<Results["browser.control"]> {
		return this.#ask(node, "browser.control", params);
	}
	browserAck(node: string, agentId: string, frameSeq: number): Promise<void> {
		const channel = this.channel(node);
		return channel ? channel.notify({ type: "browser.ack", agentId, frameSeq }) : Promise.resolve();
	}
	browserInput(node: string, agentId: string, event: BrowserInputEvent): Promise<void> {
		return this.#notify(node, { type: "browser.input", agentId, event });
	}
	rtcOpen(node: string, params: Requests["rtc.open"]): Promise<Results["rtc.open"]> {
		return this.#ask(node, "rtc.open", params);
	}
	async rtcClose(node: string, rtcId: string, reason?: string): Promise<void> {
		await this.#ask(node, "rtc.close", { rtcId, ...(reason ? { reason } : {}) });
	}
	rtcControl(node: string, params: Requests["rtc.control"]): Promise<Results["rtc.control"]> {
		return this.#ask(node, "rtc.control", params);
	}
	async rtcClipboard(node: string, rtcId: string, text: string): Promise<void> {
		await this.#ask(node, "rtc.clipboard", { rtcId, text });
	}
	rtcOffer(node: string, rtcId: string, sdp: string, dtlsSha256: string): Promise<void> {
		return this.#notify(node, { type: "rtc.offer", rtcId, sdp, dtlsSha256 });
	}
	rtcAnswer(node: string, rtcId: string, sdp: string, dtlsSha256: string): Promise<void> {
		return this.#notify(node, { type: "rtc.answer", rtcId, sdp, dtlsSha256 });
	}
	rtcIce(node: string, rtcId: string, candidate: string, sdpMid?: string | null, sdpMLineIndex?: number | null): Promise<void> {
		return this.#notify(node, {
			type: "rtc.ice",
			rtcId,
			candidate,
			...(sdpMid !== undefined ? { sdpMid } : {}),
			...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
		});
	}

	// --- Checkouts & Worktrees -------------------------------------------------------------------------------

	async refreshCheckouts(node: string): Promise<void> {
		const { checkouts, truncated } = await this.#ask(node, "checkouts.list", {});
		this.#setCheckouts(node, checkouts, truncated);
	}

	addCheckout(node: string, path: string): Promise<Checkout> {
		return this.#mutateCheckout(node, "checkout.add", { path });
	}
	cloneCheckout(node: string, params: Requests["checkout.clone"]): Promise<Checkout> {
		return this.#mutateCheckout(node, "checkout.clone", params);
	}
	createCheckout(node: string, params: Requests["checkout.create"]): Promise<Checkout> {
		return this.#mutateCheckout(node, "checkout.create", params);
	}

	async hideCheckout(node: string, checkoutId: string): Promise<void> {
		const entry = this.#entry(node);
		const lane = checkoutLane(checkoutId, "hide");
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "checkout",
			entityId: checkoutId,
			patch: { kind: "checkoutHide", hidden: true },
		});
		reprojectCheckouts(entry);
		this.#emit();
		try {
			await this.#ask(node, "checkout.hide", { checkoutId });
			entry.ledger.confirm(lane, mutation.seq);
			if (entry.rawCheckouts) entry.rawCheckouts = entry.rawCheckouts.filter((item) => item.id !== checkoutId);
			reprojectCheckouts(entry);
			this.#emit();
		} catch (error) {
			if (entry.ledger.rollback(lane, mutation.seq)) {
				reprojectCheckouts(entry);
				this.#emit();
			}
			throw error;
		}
	}

	unhideCheckout(node: string, checkoutId: string): Promise<Checkout> {
		return this.#mutateCheckout(node, "checkout.unhide", { checkoutId });
	}

	async updateCheckout(node: string, checkoutId: string, change: { name?: string | null; settings?: CheckoutSettings }): Promise<Checkout> {
		const entry = this.#entry(node);
		const lane = checkoutLane(checkoutId, "name");
		const mutation =
			change.name !== undefined
				? entry.ledger.begin({ lane, entityKind: "checkout", entityId: checkoutId, patch: { kind: "checkoutName", name: change.name } })
				: undefined;
		if (mutation) {
			reprojectCheckouts(entry);
			this.#emit();
		}
		try {
			const { checkout } = await this.#ask(node, "checkout.update", { checkoutId, ...change });
			if (mutation) entry.ledger.confirm(lane, mutation.seq);
			this.#upsertCheckout(node, checkout);
			return checkout;
		} catch (error) {
			if (mutation && entry.ledger.rollback(lane, mutation.seq)) {
				reprojectCheckouts(entry);
				this.#emit();
			}
			throw error;
		}
	}

	async createWorktree(node: string, params: Requests["worktree.create"]): Promise<Results["worktree.create"]> {
		const result = await this.#ask(node, "worktree.create", params);
		this.#upsertCheckout(node, result.checkout);
		if (result.setupTerminal) this.#added(node, result.setupTerminal);
		return result;
	}

	async removeWorktree(node: string, params: Requests["worktree.remove"]): Promise<Results["worktree.remove"]> {
		const result = await this.#ask(node, "worktree.remove", params);
		this.#upsertCheckout(node, result.checkout);
		return result;
	}

	// --- Private transport, channel lifecycle, & event routing -----------------------------------------------

	async #ask<K extends RequestType>(node: string, type: K, params: Requests[K]): Promise<Results[K]> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request(type, params);
	}

	#notify(node: string, payload: Parameters<NodeChannel["notify"]>[0]): Promise<void> {
		const channel = this.channel(node);
		return channel ? channel.notify(payload) : Promise.reject(new ChannelClosed("not_ready"));
	}

	async #mutateTerminal<K extends "term.create" | "term.restart">(node: string, type: K, params: Requests[K]): Promise<TerminalInfo> {
		const { terminal } = await this.#request(node, (channel) => channel.request(type, params));
		this.#added(node, terminal);
		return terminal;
	}

	async #mutateCheckout<K extends "checkout.add" | "checkout.clone" | "checkout.create" | "checkout.unhide">(
		node: string,
		type: K,
		params: Requests[K],
	): Promise<Checkout> {
		const { checkout } = await this.#ask(node, type, params);
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	#setCheckouts(node: string, checkouts: Checkout[], truncated: boolean): void {
		const entry = this.#entry(node);
		entry.rawCheckouts = checkouts;
		entry.checkoutsTruncated = truncated;
		reprojectCheckouts(entry);
		this.#emit();
	}

	#upsertCheckout(node: string, checkout: Checkout): void {
		const entry = this.#entry(node);
		const rest = (entry.rawCheckouts ?? []).filter((item) => item.id !== checkout.id);
		entry.rawCheckouts = [...rest, checkout].sort(compareCheckouts);
		reprojectCheckouts(entry);
		this.#emit();
	}

	async #request<T>(node: string, run: (channel: NodeChannel) => Promise<T>): Promise<T> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		try {
			return await run(channel);
		} catch (error) {
			this.#fail(node, error);
			throw error;
		}
	}

	#fail(node: string, error: unknown): void {
		if (error instanceof ChannelClosed) return;
		const entry = this.#entry(node);
		if (error instanceof NodeRequestError) {
			entry.error = `${error.code}: ${error.message}`;
			entry.errorRequestId = error.requestId;
		} else {
			entry.error = messageOf(error);
			entry.errorRequestId = undefined;
		}
		this.#emit();
	}

	/** What the server said about the size of a frame. Undefined before that. */
	get maxFrameBytes(): number | undefined {
		return this.#socket?.maxFrameBytes;
	}

	#entry(node: string): NodeEntry {
		let entry = this.#entries.get(node);
		if (!entry) {
			entry = createNodeEntry();
			this.#entries.set(node, entry);
		}
		return entry;
	}

	#sync(): void {
		const socket = this.#socket;
		if (!socket) return;
		this.#status = socket.status;
		if (socket.status === "fatal") {
			this.#fatalClose = socket.fatalClose;
			this.#failure = formatFatalClose(socket.fatalClose);
			for (const entry of this.#entries.values()) {
				if (!entry.pendingPairConnect) continue;
				entry.pendingPairConnect = undefined;
				entry.link = { kind: "closed", code: "fatal" };
			}
		} else if (socket.status === "open") {
			if (socket.nodesReceived) {
				const listedIds = new Set(socket.nodes.map((n) => n.id));
				for (const [id, entry] of this.#entries) {
					if (listedIds.has(id) || entry.pendingPairConnect) continue;
					resetRevokedNodeEntry(entry, {
						drop: (e, code) => this.#drop(e, code),
						clearPendingSpawns: (e) => clearPendingSpawns(e),
						clearStreamNode: () => {
							deleteLoadedEntriesForNode(this.#loadedEntriesLru, id);
							this.#streamStore.clearNode(id);
						},
					});
				}
			}
			for (const [id, entry] of this.#entries) {
				if (!entry.pendingPairConnect || !this.#identity) continue;
				const queued = entry.pendingPairConnect;
				entry.pendingPairConnect = undefined;
				this.#connect(id, queued);
			}
			for (const info of socket.nodes) {
				const entry = this.#entry(info.id);
				maybeAutoPinLocalNode(entry, info, this.#localTrust, this.#options.store);
				if (shouldAutoConnectNode(entry, info)) this.#connect(info.id);
			}
		}
		this.#emit();
	}

	#connect(node: string, pair?: ClientPairHandshake): void {
		const socket = this.#socket;
		const identity = this.#identity;
		if (!socket || !identity) return;
		const entry = this.#entry(node);
		this.#drop(entry, "closed");
		entry.lastAttemptConnectedAt = socket.nodes.find((item) => item.id === node)?.connectedAt;
		entry.link = { kind: "opening" };
		entry.error = undefined;
		entry.errorRequestId = undefined;
		const epoch = ++entry.epoch;
		this.#emit();
		socket.open(node).then(
			async (route) => {
				if (entry.epoch !== epoch || this.#disposed) {
					route.close("closed");
					return;
				}
				const channel = new NodeChannel(route, {
					identity,
					pinned: entry.pin?.fingerprint,
					label: this.#options.label,
					...(pair ? { pair } : {}),
				});
				entry.channel = channel;
				channel.onState((state) => this.#channelState(node, channel, state));
				channel.onEvent((event) => this.#event(node, event));
				entry.link = channel.state;
				this.#emit();
				try {
					await channel.start();
				} catch (error) {
					channel.close("handshake_failed");
					entry.error = messageOf(error);
					this.#emit();
				}
			},
			(error: unknown) => {
				if (entry.epoch !== epoch) return;
				entry.link = { kind: "refused", code: error instanceof OpenRefused ? error.code : messageOf(error) };
				this.#emit();
			},
		);
	}

	#drop(entry: NodeEntry, code?: string): void {
		clearTimeout(entry.retryTimer);
		entry.retryTimer = undefined;
		for (const [nodeId, candidate] of this.#entries) {
			if (candidate === entry) {
				const pending = this.#startupTimers.get(nodeId);
				if (pending) {
					clearTimeout(pending.timer);
					this.#startupTimers.delete(nodeId);
				}
				break;
			}
		}
		const channel = entry.channel;
		entry.channel = undefined;
		entry.files?.dispose();
		entry.files = undefined;
		entry.lsp?.setChannel(undefined);
		entry.magpieQuotaCache.clear();
		if (entry.pairRequests.length > 0) entry.pairRequests = [];
		entry.botRuns = new Map();
		entry.botNeeds = new Map();
		markThreadsDetached(entry);
		if (code !== undefined) channel?.close(code);
	}

	#runNodeStartupFetches(node: string, entry: NodeEntry): void {
		if (entry.lsp) {
			entry.lsp.setChannel(this.channel(node));
		}
		void this.refreshTerminals(node).catch(() => {});
		void this.refreshCheckouts(node).catch((error: unknown) => this.#fail(node, error));
		if (this.capabilities(node).has("agent")) {
			void this.refreshAgents(node).catch(() => {});
			for (const agentId of entry.activeAgentAttachments) {
				const afterEntryId = lastLoadedEntryId(entry.agentThreads.get(agentId));
				void this.attachAgent(node, agentId, { ...(afterEntryId ? { afterEntryId } : {}) }).catch(() => {});
			}
		}
		if (this.capabilities(node).has("pair-v2")) {
			void this.listClients(node).catch(() => {});
		}
	}

	#scheduleNodeStartupFetches(node: string, channel: NodeChannel, entry: NodeEntry): void {
		const existing = this.#startupTimers.get(node);
		if (existing) {
			clearTimeout(existing.timer);
			this.#startupTimers.delete(node);
		}
		const isPriority = this.#priorityNode === undefined || this.#priorityNode === node || this.#entries.size <= 1;
		if (isPriority) {
			this.#runNodeStartupFetches(node, entry);
			return;
		}
		const slot = this.#startupTimers.size + 1;
		const delayMs = Math.min(slot * 120, 600);
		const timer = setTimeout(() => {
			const pending = this.#startupTimers.get(node);
			if (!pending || pending.channel !== channel) return;
			this.#startupTimers.delete(node);
			if (this.#disposed || entry.channel !== channel || entry.link.kind !== "ready") return;
			this.#runNodeStartupFetches(node, entry);
		}, delayMs);
		this.#startupTimers.set(node, { timer, channel });
	}

	#channelState(node: string, channel: NodeChannel, state: ChannelState): void {
		const entry = this.#entry(node);
		if (entry.channel !== channel) return;
		const prevLink = entry.link;
		entry.link = state;
		if (state.kind === "ready") {
			entry.handshakeRetries = 0;
			entry.activePairAttempt = false;
			entry.legacyEnrolRequested = false;
			if (state.paired && state.nodeKey) {
				const hasShownName = Boolean(entry.pendingPairName);
				const serverName = this.#socket?.nodes.find((item) => item.id === node)?.name;
				const pinnedName = entry.pendingPairName ?? serverName ?? state.welcome.name ?? node;
				const pin: PinnedNode = {
					node,
					fingerprint: state.nodeFingerprint,
					publicKey: state.nodeKey,
					name: pinnedName,
					...(hasShownName ? { nameLocked: true } : {}),
					pinnedAt: Date.now(),
				};
				entry.pendingPairName = undefined;
				entry.pin = pin;
				entry.justPairedAt = Date.now();
				void this.#options.store.pin(pin).catch(() => {});
			} else if (entry.pin?.removed) {
				const { removed: _removed, ...rest } = entry.pin;
				entry.pin = rest;
				void this.#options.store.pin(rest).catch(() => {});
			}
			entry.lsp?.setChannel(channel);
			this.#scheduleNodeStartupFetches(node, channel, entry);
		}
		if (entry.pin && !entry.pin.removed && prevLink.kind === "ready" && state.kind === "closed" && state.code === "client_removed") {
			const updated: PinnedNode = { ...entry.pin, removed: true };
			entry.pin = updated;
			void this.#options.store.pin(updated).catch(() => {});
		}
		if (state.kind === "closed") {
			const wasPairAttempt = entry.activePairAttempt === true;
			entry.activePairAttempt = false;
			this.#drop(entry);
			if (!wasPairAttempt && TRANSIENT_CLOSE_CODES.has(state.code)) {
				queueMicrotask(() => this.#sync());
			} else if (!wasPairAttempt && state.code === "handshake_timeout" && entry.pin && !this.#disposed && entry.handshakeRetries < 2) {
				const attempt = ++entry.handshakeRetries;
				entry.retryTimer = setTimeout(() => {
					entry.retryTimer = undefined;
					if (this.#disposed) return;
					const latest = this.#entries.get(node);
					const online = this.#socket?.nodes.some((item) => item.id === node && item.online);
					if (latest === entry && latest.link.kind === "closed" && latest.link.code === "handshake_timeout" && online) {
						this.#connect(node);
					}
				}, 1_500 * attempt);
			}
		}
		this.#emit();
	}

	#event(node: string, event: NodeEvent): void {
		this.#apply(node, event);
		for (const listener of this.#eventListeners) listener(node, event);
	}

	#apply(node: string, event: NodeEvent): void {
		const entry = this.#entry(node);
		if (
			applyTerminalOrNodeEvent(entry, event, {
				onTerminalAdded: (terminal) => this.#added(node, terminal),
				onCheckouts: (checkouts, truncated) => this.#setCheckouts(node, checkouts, truncated),
				emit: () => this.#emit(),
			})
		) {
			return;
		}
		switch (event.type) {
			case "agent.created": {
				const incomingCommands = extractAvailableCommands(event) ?? extractAvailableCommands(event.agent);
				const cleaned = cleanAgent(event.agent);
				if (entry.pendingSpawns.has(cleaned.agentId) || entry.cancelledSpawns.has(cleaned.agentId)) {
					this.#reconcileSpawn(node, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
					return;
				}
				upsertAgentState(this.#reducerCtx, node, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
				return;
			}
			case "agent.status": {
				const cleaned = cleanAgent(event.agent);
				if (entry.cancelledSpawns.has(cleaned.agentId)) return;
				const incomingCommands = extractAvailableCommands(event) ?? extractAvailableCommands(event.agent);
				upsertAgentState(this.#reducerCtx, node, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
				return;
			}
			case "agent.removed": {
				entry.cancelledSpawns.delete(event.agentId);
				entry.rawAgents = entry.rawAgents.filter((item) => item.agentId !== event.agentId);
				deleteLoadedEntriesForAgent(this.#loadedEntriesLru, node, event.agentId);
				purgeAgentState(node, entry, event.agentId, this.#streamStore);
				reprojectAgents(entry);
				this.#emit();
				return;
			}
			case "agent.event":
				if (entry.cancelledSpawns.has(event.agentId)) return;
				applyAgentEvent(this.#reducerCtx, node, event.agentId, event.event);
				return;
			case "clients.pair_requested": {
				const expiresMono = resolvePairRequestDeadlineMono(event);
				this.#upsertPairRequest(node, {
					pid: event.pid,
					label: sanitizeClientLabel(event.label),
					checkCode: event.checkCode,
					...(event.remainingMs !== undefined ? { remainingMs: event.remainingMs } : {}),
					...(event.expiresAt !== undefined ? { expiresAt: event.expiresAt } : {}),
					...(expiresMono !== undefined ? { expiresMono } : {}),
					createdAt: Date.now(),
				});
				return;
			}
			case "clients.pair_resolved":
				this.#removePairRequest(node, event.pid);
				return;
			default:
				return;
		}
	}

	#upsertPairRequest(node: string, request: LivePairRequest): void {
		const entry = this.#entry(node);
		const existingIdx = entry.pairRequests.findIndex((item) => item.pid === request.pid);
		if (existingIdx >= 0) {
			const next = [...entry.pairRequests];
			next[existingIdx] = request;
			entry.pairRequests = next;
		} else {
			// Append below existing requests so an older request's Allow button never shifts under the pointer.
			entry.pairRequests = [...entry.pairRequests, request];
		}
		this.#emit();
	}

	#removePairRequest(node: string, pid: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		if (!entry.pairRequests.some((item) => item.pid === pid)) return;
		entry.pairRequests = entry.pairRequests.filter((item) => item.pid !== pid);
		this.#emit();
	}

	#added(node: string, terminal: TerminalInfo): void {
		const entry = this.#entry(node);
		const info = cleanTerminal(terminal);
		const index = entry.rawTerminals.findIndex((item) => item.terminalId === info.terminalId);
		entry.rawTerminals = index < 0 ? [info, ...entry.rawTerminals] : entry.rawTerminals.map((item, i) => (i === index ? info : item));
		reprojectTerminals(entry);
		this.#emit();
	}

	#maybeCatchUpThread(node: string, agentId: string, expectedLeafId: string | null | undefined): void {
		if (!expectedLeafId) return;
		const entry = this.#entry(node);
		if (!entry.activeAgentAttachments.has(agentId) || !this.channel(node) || entry.attachingAgents.has(agentId)) return;
		const thread = entry.agentThreads.get(agentId);
		if (thread && hasEntryId(thread.entries, expectedLeafId)) {
			entry.agentSyncAttemptedLeaf.delete(agentId);
			return;
		}
		if (entry.agentSyncAttemptedLeaf.get(agentId) === expectedLeafId) return;
		entry.agentSyncAttemptedLeaf.set(agentId, expectedLeafId);
		const afterEntryId = lastLoadedEntryId(thread);
		void this.attachAgent(node, agentId, { ...(afterEntryId ? { afterEntryId } : {}), force: true }).catch(() => {});
	}

	#rebuildSnapshot(): void {
		this.#snapshot = buildNodesSnapshot({
			socket: this.#socket,
			status: this.#status,
			failure: this.#failure,
			fatalClose: this.#fatalClose,
			identity: this.#identity,
			identitySpki: this.#identitySpki,
			entries: this.#entries,
			getEntry: (node) => this.#entry(node),
			getCapabilities: (node) => this.capabilities(node),
			learnedCommands: this.#learnedCommands,
		});
	}

	#notifyChangedThreadListeners(): void {
		if (this.#threadListeners.size === 0) return;
		for (const [key, listeners] of this.#threadListeners) {
			if (listeners.size === 0) continue;
			const sep = key.indexOf("\0");
			const node = key.slice(0, sep);
			const agentId = key.slice(sep + 1);
			const latest = this.#entries.get(node)?.agentThreads.get(agentId);
			if (this.#lastNotifiedThread.get(key) === latest) continue;
			this.#lastNotifiedThread.set(key, latest);
			for (const listener of [...listeners]) listener();
		}
	}

	#notifyListeners(): void {
		for (const listener of this.#listeners) listener();
		this.#notifyChangedThreadListeners();
	}

	#emit(): void {
		this.#rebuildSnapshot();
		this.#notifyListeners();
	}

	#emitWithStream(streamNotifiers: Array<(() => void) | null | undefined>): void {
		this.#rebuildSnapshot();
		for (const notify of streamNotifiers) notify?.();
		this.#notifyListeners();
	}

	#emitThreadOnly(node: string, agentId: string, streamNotifiers: Array<(() => void) | null | undefined>): void {
		for (const notify of streamNotifiers) notify?.();
		const key = `${node}\0${agentId}`;
		const listeners = this.#threadListeners.get(key);
		if (listeners && listeners.size > 0) {
			const latest = this.#entries.get(node)?.agentThreads.get(agentId);
			this.#lastNotifiedThread.set(key, latest);
			for (const listener of [...listeners]) listener();
		}
		this.#notifyChangedThreadListeners();
	}
}
