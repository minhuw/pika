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
	executeUpdateConversationTools,
} from "./client/agent-commands";
import {
	type AgentReducerContext,
	applyAgentEvent,
	applyTerminalOrNodeEvent,
	commitAttachResult,
	upsertAgentState,
} from "./client/agent-events";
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
	beginSpeculativeThreadState,
	clearSpeculativeState,
	isSpeculativeAgentId,
	matchSpeculativeCandidateByCwd,
	promoteSpeculativeThreadState,
	settleSpeculativeThreadState,
	updateSpeculativeThreadState,
} from "./client/speculative";
import {
	activateWarmAttachment,
	applyFastSpawnAttachState,
	cancelGraceDetach,
	clearAllGraceTimers,
	enforceThreadLru,
	enforceWarmAttachments,
	markThreadLoading,
	markThreadsDetached,
	maybeResetPrewarmCooldown,
	patchThread,
	purgeAgentState,
	reprojectAgents,
	reprojectCheckouts,
	reprojectTerminals,
	setThread,
	touchThreadLru,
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
	type BeginSpeculativeThreadParams,
	type BeginSpeculativeThreadResult,
	type CommandAgentOptions,
	DEFAULT_CONVERSATION_TOOLS,
	DETACH_GRACE_MS,
	EMPTY_CAPABILITIES,
	type LocalTrustInfo,
	type NodeEntry,
	type NodesClientOptions,
	type NodesSnapshot,
	PREWARM_COOLDOWN_MS,
	PREWARM_HEADROOM_COOLDOWN_MS,
	type QueuedSpeculativeCommand,
	SPECULATIVE_AGENT_PREFIX,
	type SpawnAgentDetailedResult,
	type SpawnSpeculativeOptions,
	type SpeculativePhase,
	type SpeculativePromotedListener,
} from "./client/types";
import {
	type AgentCommand,
	type AgentCommandResponse,
	type AgentInfo,
	type AgentKind,
	type AgentPrewarmStatus,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentUIResponse,
	type BotMemorySnapshot,
	type BotMemoryUndoResult,
	type BotNeedRecord,
	type BotRecord,
	type BotRunRecord,
	type BrowserInputEvent,
	type Checkout,
	type CheckoutSettings,
	type ClientRole,
	type ConversationTools,
	type Identity,
	LIMITS,
	type ModelAuthType,
	type NodeDiagnosticsResult,
	type NodeEvent,
	type NodeUpgradeResult,
	type Requests,
	type RequestType,
	type Results,
	type ServiceTier,
	type StopTaskTarget,
	sanitize,
	type TerminalInfo,
	toBase64Url,
} from "./contract";
import { NodeFiles } from "./files";
import { clientIdentity, webCryptoAvailable } from "./identity";
import {
	type AgentMutationMeta,
	agentLane,
	checkoutLane,
	EMPTY_AGENT_MUTATION_META,
	type OptimisticMutation,
	termLane,
} from "./optimistic-ledger";
import { LearnedSlashCommandsStore, resolveSlashCommands } from "./slash-commands";
import { NodeSocket, OpenRefused, type SocketCloseInfo } from "./socket";
import { type AgentStreamSnapshot, AgentStreamStore } from "./stream-store";

export {
	agentLabel,
	cleanAgent,
	cleanTerminal,
	compareCheckouts,
	homePath,
	isBotAgent,
	isConversationAgent,
	liveBridge,
	nodeHasCapability,
	nodeSupportsBot,
	nodeSupportsConversation,
	paneCwd,
	paneLabel,
	paneSession,
	parsePendingAgentUIRequest,
	reconcileOptimisticPromptsWithEntries,
} from "./client/normalize";
export { isSpeculativeAgentId, speculativeAgentId } from "./client/speculative";
export {
	type AgentHostExitState,
	type AgentNoticeItem,
	type AgentThreadHydrationState,
	type AgentThreadState,
	type BeginSpeculativeThreadParams,
	type BeginSpeculativeThreadResult,
	type CommandAgentOptions,
	DETACH_GRACE_MS,
	type LocalNodeTrustProvider,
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
	SPECULATIVE_AGENT_PREFIX,
	type SpawnAgentDetailedResult,
	type SpawnSpeculativeOptions,
	type SpeculativePhase,
	type SpeculativePromotedListener,
} from "./client/types";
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

/**
 * Workspace's state outside React: the client key, pins, the browser socket, and one channel per pinned node.
 * Channels open on their own only to pinned nodes; an unpinned node gets a channel only from `pair`.
 */
export class NodesClient {
	#options: NodesClientOptions;
	#identity: Identity | undefined;
	#localTrust: LocalTrustInfo | undefined;
	#socket: NodeSocket | undefined;
	#entries = new Map<string, NodeEntry>();
	#streamStore = new AgentStreamStore();
	#learnedCommands: LearnedSlashCommandsStore;
	#listeners = new Set<() => void>();
	#eventListeners = new Set<(node: string, event: NodeEvent) => void>();
	#speculativePromotedListeners = new Set<SpeculativePromotedListener>();
	#speculativeSeq = 0;
	#optPromptSeq = 0;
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
			maybeCatchUpThread: (node, agentId, expectedLeafId) => this.#maybeCatchUpThread(node, agentId, expectedLeafId),
			resyncRotatedAgent,
		};
		this.#commandCtx = {
			reducerCtx: this.#reducerCtx,
			streamStore: this.#streamStore,
			getEntry: (node) => this.#entry(node),
			getChannel: (node) => this.channel(node),
			ask: (node, type, params) => this.#ask(node, type, params),
			emit: () => this.#emit(),
			emitWithStream: (notifiers) => this.#emitWithStream(notifiers),
			nextPromptId: () => `opt-${Date.now()}-${++this.#optPromptSeq}`,
			cancelSpeculativeThread: (node, nonce) => this.cancelSpeculativeThread(node, nonce),
			releaseSpeculativeQueue: (node, agentId, opts) => this.releaseSpeculativeQueue(node, agentId, opts),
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
		this.#sync();
	}

	dispose(): void {
		this.#disposed = true;
		const closedErr = new ChannelClosed("closed");
		for (const entry of this.#entries.values()) {
			clearTimeout(entry.retryTimer);
			entry.retryTimer = undefined;
			clearAllGraceTimers(entry);
			clearSpeculativeState(entry, closedErr);
			entry.ledger.dispose();
			entry.channel?.close("closed");
		}
		this.#speculativePromotedListeners.clear();
		this.#streamStore.dispose();
		this.#socket?.dispose();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): NodesSnapshot => this.#snapshot;

	subscribeAgentStream = (node: string, agentId: string, listener: () => void): (() => void) =>
		this.#streamStore.subscribe(node, agentId, listener);

	getAgentStreamSnapshot = (node: string, agentId: string): AgentStreamSnapshot => this.#streamStore.getSnapshot(node, agentId);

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
		return this.#identity ? toBase64Url(this.#identity.spki) : undefined;
	}

	identitySpkiBytes(): Uint8Array | undefined {
		return this.#identity?.spki;
	}

	identityFingerprint(): string | undefined {
		return this.#identity?.fingerprint;
	}

	clientRole(node: string): ClientRole | undefined {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" ? (link.welcome.role ?? "member") : undefined;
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
			entry.files = new NodeFiles(channel);
		}
		return entry.files;
	}

	onEvent(listener: (node: string, event: NodeEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	onSpeculativePromoted(listener: SpeculativePromotedListener): () => void {
		this.#speculativePromotedListeners.add(listener);
		return () => this.#speculativePromotedListeners.delete(listener);
	}

	// --- Pairing & TOFU Pins ---------------------------------------------------------------------------------

	pair(node: string): void {
		this.#connect(node);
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

	seen(node: string, terminalId: string): void {
		this.#notifyBestEffort(node, { type: "pane.seen", terminalId });
	}

	markUnread(node: string, terminalId: string): void {
		this.#notifyBestEffort(node, { type: "pane.unread", terminalId });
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

	supportsConversation(node: string): boolean {
		return this.hasCapability(node, "conversation");
	}

	supportsBot(node: string): boolean {
		return this.hasCapability(node, "bot");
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

	// --- RFC-004 Headless `AgentSession` & Speculative Lifecycle ---------------------------------------------

	async refreshAgents(node: string, includeArchived = false): Promise<void> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!this.capabilities(node).has("agent")) {
			entry.rawAgents = [];
			reprojectAgents(entry);
			if (channel && entry.channel === channel) entry.agentsListedBy = channel;
			this.#emit();
			return;
		}
		const { agents } = await this.#request(node, (current) =>
			current.request("agent.list", includeArchived ? { includeArchived: true } : {}),
		);
		const cleanedAgents = agents.map(cleanAgent);
		const prevRunStateById = new Map(entry.rawAgents.map((a) => [a.agentId, a.runState] as const));
		for (const agent of cleanedAgents) {
			maybeResetPrewarmCooldown(entry, agent.agentId, prevRunStateById.get(agent.agentId), agent.runState);
		}
		entry.rawAgents = cleanedAgents;
		const streamNotifiers: Array<(() => void) | null> = [];
		for (const agent of cleanedAgents) {
			entry.ledger.reconcile("agent", agent.agentId, agent);
			streamNotifiers.push(this.#streamStore.setTelemetry(node, agent.agentId, agent.telemetry, agent.contextUsage, { sync: true }));
		}
		reprojectAgents(entry);
		if (channel && entry.channel === channel) entry.agentsListedBy = channel;
		this.#emitWithStream(streamNotifiers);
	}

	beginSpeculativeThread(node: string, params: BeginSpeculativeThreadParams): BeginSpeculativeThreadResult {
		const entry = this.#entry(node);
		const res = beginSpeculativeThreadState(entry, params, {
			nextNonce: () => `spec-${Date.now().toString(36)}-${++this.#speculativeSeq}`,
			nextPromptId: (nonce) => `opt-spec-${nonce}-${++this.#optPromptSeq}`,
		});
		this.#emit();
		return res;
	}

	updateSpeculativeThread(
		node: string,
		nonce: string,
		patch: { phase?: SpeculativePhase; cwd?: string; checkoutId?: string; worktreePath?: string },
	): void {
		const entry = this.#entries.get(node);
		if (entry && updateSpeculativeThreadState(entry, nonce, patch)) this.#emit();
	}

	clearSpeculativePhase(node: string, agentId: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		if (patchThread(entry, resolvedId, (t) => (t.speculativePhase === undefined ? null : { speculativePhase: undefined }))) {
			this.#emit();
		}
	}

	promoteSpeculativeThread(
		node: string,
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
		return promoteSpeculativeThreadState(
			{
				streamStore: this.#streamStore,
				learnedCommands: this.#learnedCommands,
				promotedListeners: this.#speculativePromotedListeners,
				commitWireDetach: (n, e, id) => this.#commitWireDetach(n, e, id),
				upsertAgent: (n, a, opts) => upsertAgentState(this.#reducerCtx, n, a, opts),
				stopAgent: (n, id) => this.stopAgent(n, id),
				flushQueuedCommands: (n, id, q) => this.#flushQueuedCommands(n, id, q),
				emit: () => this.#emit(),
				emitWithStream: (notifiers) => this.#emitWithStream(notifiers),
			},
			node,
			this.#entry(node),
			nonce,
			realAgent,
			options,
		);
	}

	releaseSpeculativeQueue(node: string, agentId: string, options?: { rejectError?: unknown }): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		entry.bootstrapPendingAgents.delete(resolvedId);
		const specNonce = entry.agentThreads.get(resolvedId)?.speculativeNonce;
		if (specNonce) entry.initialPromptByNonce.delete(specNonce);
		const queued = entry.bootstrapQueues.get(resolvedId);
		entry.bootstrapQueues.delete(resolvedId);
		if (!queued || queued.length === 0) return;
		if (options?.rejectError !== undefined) {
			const rejectIds = new Set(queued.map((item) => item.optPromptId).filter((id): id is string => Boolean(id)));
			if (
				rejectIds.size > 0 &&
				patchThread(entry, resolvedId, (t) =>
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
		this.#flushQueuedCommands(node, resolvedId, queued);
	}

	#flushQueuedCommands(node: string, agentId: string, queued: QueuedSpeculativeCommand[]): void {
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

	failSpeculativeThread(node: string, nonce: string): void {
		const entry = this.#entries.get(node);
		if (entry && settleSpeculativeThreadState(node, entry, nonce, false, this.#streamStore)) this.#emit();
	}

	cancelSpeculativeThread(node: string, nonce: string): void {
		const entry = this.#entries.get(node);
		if (entry && settleSpeculativeThreadState(node, entry, nonce, true, this.#streamStore)) this.#emit();
	}

	isSpeculativeCancelled(node: string, nonce: string): boolean {
		return this.#entries.get(node)?.cancelledNonces.has(nonce) ?? false;
	}

	getSpeculativeNonce(node: string, pendingId: string): string | undefined {
		const entry = this.#entries.get(node);
		const rec = entry?.speculativeByPendingId.get(pendingId);
		if (rec) return rec.nonce;
		if (isSpeculativeAgentId(pendingId)) return pendingId.slice(SPECULATIVE_AGENT_PREFIX.length);
		return entry?.agentThreads.get(pendingId)?.speculativeNonce;
	}

	resolveSpeculativeAlias(node: string, agentId: string): string {
		return this.#entries.get(node)?.speculativeAliases.get(agentId) ?? agentId;
	}

	async #spawnDetailed<K extends "agent.spawn" | "conversation.spawn" | "bot.chat.spawn">(
		node: string,
		type: K,
		params: Requests[K],
		options?: SpawnSpeculativeOptions,
	): Promise<SpawnAgentDetailedResult> {
		const spawnChannel = this.channel(node);
		const res = await this.#ask(node, type, params);
		const entry = this.#entry(node);
		const cleaned = cleanAgent(res.agent);
		const cmds = extractAvailableCommands(res);
		const replyNonce = typeof res.clientNonce === "string" && res.clientNonce.length > 0 ? res.clientNonce : undefined;
		const nonce = options?.speculativeNonce ?? replyNonce;
		const attachedOnSameChannel = res.attached === true && Boolean(spawnChannel && entry.channel === spawnChannel);
		const promptAccepted = res.promptAccepted === true;

		if (nonce) {
			const wasCancelled = entry.cancelledNonces.has(nonce);
			const promoted = this.promoteSpeculativeThread(node, nonce, cleaned, {
				...(cmds ? { incomingCommands: cmds } : {}),
				attached: attachedOnSameChannel,
				promptAccepted,
				...(spawnChannel ? { channel: spawnChannel } : {}),
				...(attachedOnSameChannel ? { phase: cleaned.runState === "queued" ? "queued" : "hydrating" } : {}),
			});
			return {
				agent: promoted,
				...(replyNonce ? { clientNonce: replyNonce } : {}),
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
			...(replyNonce ? { clientNonce: replyNonce } : {}),
			attached: attachedOnSameChannel,
			promptAccepted,
			...(cmds ? { availableCommands: cmds } : {}),
		};
	}

	spawnAgentDetailed(node: string, params: Requests["agent.spawn"], options?: SpawnSpeculativeOptions): Promise<SpawnAgentDetailedResult> {
		return this.#spawnDetailed(node, "agent.spawn", params, options);
	}

	async spawnAgent(node: string, params: Requests["agent.spawn"], options?: SpawnSpeculativeOptions): Promise<AgentInfo> {
		return (await this.spawnAgentDetailed(node, params, options)).agent;
	}

	async prewarmAgent(node: string, agentId: string): Promise<AgentPrewarmStatus | undefined> {
		if (this.#disposed || !agentId || isSpeculativeAgentId(agentId)) return undefined;
		if (!this.hasCapability(node, "agent.prewarm")) return undefined;
		const channel = this.channel(node);
		const entry = this.#entries.get(node);
		if (!channel || !entry) return undefined;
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
		if (isSpeculativeAgentId(agentId)) return undefined;
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!channel || !this.capabilities(node).has("agent")) return undefined;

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
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		if (isSpeculativeAgentId(resolvedId)) {
			const pendingThread = entry.agentThreads.get(resolvedId);
			const pendingAgent = entry.agents.find((a) => a.agentId === resolvedId);
			return {
				generation: pendingThread?.generation ?? 0,
				sessionId: pendingThread?.sessionId ?? resolvedId,
				leafId: pendingThread?.leafId ?? null,
				entries: pendingThread?.entries ?? [],
				hasMoreBefore: false,
				resync: false,
				runState: pendingThread?.runState ?? "running",
				pendingRequests: [],
				...(pendingAgent ? { agent: pendingAgent } : {}),
			};
		}
		agentId = resolvedId;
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
		enforceThreadLru(node, entry, this.#streamStore, agentId);
		this.#emit();
		return result;
	}

	readAgentEntry(node: string, agentId: string, entryId: string, chunkSize: number = LIMITS.maxEntryReadBytes): Promise<string> {
		return executeReadAgentEntry(this.#commandCtx, node, agentId, entryId, chunkSize);
	}

	async detachAgent(node: string, agentId: string, options: { immediate?: boolean } = {}): Promise<void> {
		const entry = this.#entry(node);
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		if (isSpeculativeAgentId(resolvedId)) return;
		agentId = resolvedId;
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
		enforceThreadLru(node, entry, this.#streamStore);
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

	async resumeAgent(node: string, sessionId: string): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.resume", { sessionId });
		const cleaned = cleanAgent(agent);
		upsertAgentState(this.#reducerCtx, node, cleaned);
		return cleaned;
	}

	deleteAgent(node: string, sessionId: string, options?: { beforeNodeDelete?: () => Promise<void> }): Promise<Results["agent.delete"]> {
		return executeDeleteAgent(this.#commandCtx, node, sessionId, options);
	}

	async stopAgent(node: string, agentId: string, signal?: AgentSignal): Promise<void> {
		const entry = this.#entry(node);
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		const speculative = entry.speculativeByPendingId.get(resolvedId);
		if (speculative) {
			this.cancelSpeculativeThread(node, speculative.nonce);
			return;
		}
		if (isSpeculativeAgentId(resolvedId)) return;
		await this.#ask(node, "agent.stop", { agentId: resolvedId, ...(signal ? { signal } : {}) });
	}

	stopAgentTask(node: string, agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> {
		return executeStopAgentTask(this.#commandCtx, node, agentId, target);
	}

	spawnConversationDetailed(
		node: string,
		params: Requests["conversation.spawn"] = {},
		options?: SpawnSpeculativeOptions,
	): Promise<SpawnAgentDetailedResult> {
		return this.#spawnDetailed(node, "conversation.spawn", params, options);
	}

	async spawnConversation(
		node: string,
		params: Requests["conversation.spawn"] = {},
		options?: SpawnSpeculativeOptions,
	): Promise<AgentInfo> {
		return (await this.spawnConversationDetailed(node, params, options)).agent;
	}

	updateConversationTools(node: string, agentId: string, conversationTools: ConversationTools): Promise<AgentInfo> {
		return executeUpdateConversationTools(this.#commandCtx, node, agentId, conversationTools);
	}

	toggleConversationTool(node: string, agentId: string, tool: keyof ConversationTools): Promise<AgentInfo> {
		const base = this.#entry(node).agents.find((a) => a.agentId === agentId)?.conversationTools ?? DEFAULT_CONVERSATION_TOOLS;
		return this.updateConversationTools(node, agentId, { ...base, [tool]: !base[tool] });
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

	// --- Pika Bots E2E RPCs (`docs/specs/BOTS.md` §6, capability-gated on `"bot"`) ---------------------------

	#requireBotCapability(node: string): void {
		if (!this.channel(node)) throw new Error("The node is not connected.");
		if (!this.hasCapability(node, "bot")) {
			throw new Error("This node does not support Bots yet. Update pika-node on this machine.");
		}
	}

	async listBots(node: string): Promise<BotRecord[]> {
		if (!this.hasCapability(node, "bot")) return [];
		const { bots } = await this.#ask(node, "bot.list", {});
		const entry = this.#entry(node);
		entry.bots = bots;
		this.#emit();
		return bots;
	}

	async syncBots(node: string, botId?: string): Promise<number> {
		if (!this.hasCapability(node, "bot")) return 0;
		const { synced } = await this.#ask(node, "bot.sync", botId ? { botId } : {});
		return synced;
	}

	spawnBotChatDetailed(
		node: string,
		params: Requests["bot.chat.spawn"],
		options?: SpawnSpeculativeOptions,
	): Promise<SpawnAgentDetailedResult> {
		this.#requireBotCapability(node);
		return this.#spawnDetailed(node, "bot.chat.spawn", params, options);
	}

	async spawnBotChat(
		node: string,
		params: Requests["bot.chat.spawn"],
		options?: SpawnSpeculativeOptions,
	): Promise<AgentInfo> {
		return (await this.spawnBotChatDetailed(node, params, options)).agent;
	}

	async triggerBotRun(node: string, params: Requests["bot.run.trigger"]): Promise<BotRunRecord> {
		this.#requireBotCapability(node);
		const { run } = await this.#ask(node, "bot.run.trigger", params);
		this.#upsertBotRun(node, run);
		return run;
	}

	async stopBotRun(node: string, botId: string, runId: string): Promise<boolean> {
		this.#requireBotCapability(node);
		const { ok } = await this.#ask(node, "bot.run.stop", { botId, runId });
		return ok;
	}

	async listBotRuns(node: string, botId: string, limit?: number): Promise<BotRunRecord[]> {
		if (!this.hasCapability(node, "bot")) return [];
		const { runs } = await this.#ask(node, "bot.runs.list", { botId, ...(limit !== undefined ? { limit } : {}) });
		const entry = this.#entry(node);
		const next = new Map(entry.botRuns);
		next.set(botId, runs);
		entry.botRuns = next;
		this.#emit();
		return runs;
	}

	async listBotNeeds(node: string, params: Requests["bot.needs.list"] = {}): Promise<BotNeedRecord[]> {
		if (!this.hasCapability(node, "bot")) return [];
		const { needs } = await this.#ask(node, "bot.needs.list", params);
		const entry = this.#entry(node);
		const next = new Map(entry.botNeeds);
		if (params.botId) {
			next.set(params.botId, needs);
		} else {
			const grouped = new Map<string, BotNeedRecord[]>();
			for (const need of needs) {
				const list = grouped.get(need.botId) ?? [];
				list.push(need);
				grouped.set(need.botId, list);
			}
			for (const [id, list] of grouped) next.set(id, list);
		}
		entry.botNeeds = next;
		this.#emit();
		return needs;
	}

	async resolveBotNeed(node: string, params: Requests["bot.needs.resolve"]): Promise<BotNeedRecord> {
		this.#requireBotCapability(node);
		const { need } = await this.#ask(node, "bot.needs.resolve", params);
		this.#upsertBotNeed(node, need);
		return need;
	}

	/** Synchronizes an HTTP-authoritative need update (e.g. resolve/dismiss) into cached node snapshots. */
	syncBotNeed(node: string | null | undefined, need: BotNeedRecord): void {
		if (node && this.#entries.has(node)) {
			this.#upsertBotNeed(node, need);
			return;
		}
		for (const [nodeId, entry] of this.#entries.entries()) {
			const cached = entry.botNeeds.get(need.botId);
			if (cached?.some((item) => item.id === need.id)) {
				this.#upsertBotNeed(nodeId, need);
			}
		}
	}

	readBotMemory(node: string, botId: string): Promise<BotMemorySnapshot> {
		this.#requireBotCapability(node);
		return this.#ask(node, "bot.memory.read", { botId });
	}

	writeBotMemory(node: string, params: Requests["bot.memory.write"]): Promise<BotMemorySnapshot> {
		this.#requireBotCapability(node);
		return this.#ask(node, "bot.memory.write", params);
	}

	undoBotMemory(node: string, botId: string): Promise<BotMemoryUndoResult> {
		this.#requireBotCapability(node);
		return this.#ask(node, "bot.memory.undo", { botId });
	}

	// --- RFC-004 Clients, Models, Upgrade, Diagnostics -------------------------------------------------------

	listClients(node: string): Promise<Results["clients.list"]> {
		return this.#ask(node, "clients.list", {});
	}
	allowClient(node: string, params: Requests["clients.allow"]): Promise<Results["clients.allow"]> {
		return this.#ask(node, "clients.allow", params);
	}
	removeClient(node: string, fingerprint: string): Promise<Results["clients.remove"]> {
		return this.#ask(node, "clients.remove", { fingerprint });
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
	modelsSyncMagpie(node: string, params: Requests["models.sync_magpie"]): Promise<Results["models.sync_magpie"]> {
		return this.#ask(node, "models.sync_magpie", params);
	}
	upgradeNode(node: string, params: Requests["node.upgrade"] = {}): Promise<NodeUpgradeResult> {
		return this.#ask(node, "node.upgrade", params);
	}

	async nodeDiagnostics(node: string, includeLogs = false): Promise<{ diagnostics: NodeDiagnosticsResult; requestId: string }> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		const { result, requestId } = await channel.requestWithId("node.diagnostics", includeLogs ? { includeLogs: true } : {});
		return { diagnostics: result, requestId };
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
		const entry = this.#entry(node);
		if (!this.capabilities(node).has("checkouts")) {
			entry.rawCheckouts = [];
			entry.checkouts = [];
			entry.checkoutsTruncated = false;
			this.#emit();
			return;
		}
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

	#notifyBestEffort(node: string, payload: Parameters<NodeChannel["notify"]>[0]): void {
		this.channel(node)
			?.notify(payload)
			.catch((error: unknown) => this.#fail(node, error));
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

	#entry(node: string): NodeEntry {
		let entry = this.#entries.get(node);
		if (!entry) {
			entry = createNodeEntry((created) => {
				if (this.#disposed) return;
				reprojectAgents(created);
				reprojectTerminals(created);
				reprojectCheckouts(created);
				this.#emit();
			});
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
		} else if (socket.status === "open") {
			if (socket.nodesReceived) {
				const listedIds = new Set(socket.nodes.map((n) => n.id));
				for (const [id, entry] of this.#entries) {
					if (listedIds.has(id)) continue;
					resetRevokedNodeEntry(entry, {
						drop: (e, code) => this.#drop(e, code),
						clearSpeculativeState: (e) => clearSpeculativeState(e),
						clearStreamNode: () => this.#streamStore.clearNode(id),
					});
				}
			}
			for (const info of socket.nodes) {
				const entry = this.#entry(info.id);
				maybeAutoPinLocalNode(entry, info, this.#localTrust, this.#options.store);
				if (shouldAutoConnectNode(entry, info)) this.#connect(info.id);
			}
		}
		this.#emit();
	}

	#connect(node: string): void {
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
				const channel = new NodeChannel(route, { identity, pinned: entry.pin?.fingerprint, label: this.#options.label });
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
		const channel = entry.channel;
		entry.channel = undefined;
		entry.files?.dispose();
		entry.files = undefined;
		markThreadsDetached(entry);
		if (code !== undefined) channel?.close(code);
	}

	#channelState(node: string, channel: NodeChannel, state: ChannelState): void {
		const entry = this.#entry(node);
		if (entry.channel !== channel) return;
		entry.link = state;
		if (state.kind === "ready") {
			entry.handshakeRetries = 0;
			void this.refreshTerminals(node).catch(() => {});
			void this.refreshCheckouts(node).catch((error: unknown) => this.#fail(node, error));
			if (this.capabilities(node).has("agent")) {
				void this.refreshAgents(node).catch(() => {});
				for (const agentId of entry.activeAgentAttachments) {
					const afterEntryId = lastLoadedEntryId(entry.agentThreads.get(agentId));
					void this.attachAgent(node, agentId, { ...(afterEntryId ? { afterEntryId } : {}) }).catch(() => {});
				}
			}
		}
		if (state.kind === "closed") {
			this.#drop(entry);
			if (TRANSIENT_CLOSE_CODES.has(state.code)) {
				queueMicrotask(() => this.#sync());
			} else if (state.code === "handshake_timeout" && entry.pin && !this.#disposed && entry.handshakeRetries < 2) {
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
				const eventNonce = typeof event.clientNonce === "string" && event.clientNonce.length > 0 ? event.clientNonce : undefined;
				if (
					eventNonce &&
					(entry.pendingByNonce.has(eventNonce) || entry.cancelledNonces.has(eventNonce) || entry.promotedByNonce.has(eventNonce))
				) {
					this.promoteSpeculativeThread(node, eventNonce, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
					return;
				}
				if (!eventNonce) {
					const matched = matchSpeculativeCandidateByCwd(entry, cleaned);
					if (matched) {
						this.promoteSpeculativeThread(node, matched.nonce, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
						return;
					}
				}
				upsertAgentState(this.#reducerCtx, node, cleaned, { ...(incomingCommands ? { incomingCommands } : {}) });
				return;
			}
			case "agent.status": {
				const incomingCommands = extractAvailableCommands(event) ?? extractAvailableCommands(event.agent);
				upsertAgentState(this.#reducerCtx, node, cleanAgent(event.agent), { ...(incomingCommands ? { incomingCommands } : {}) });
				return;
			}
			case "agent.removed": {
				entry.rawAgents = entry.rawAgents.filter((item) => item.agentId !== event.agentId);
				purgeAgentState(node, entry, event.agentId, this.#streamStore);
				reprojectAgents(entry);
				this.#emit();
				return;
			}
			case "agent.event":
				applyAgentEvent(this.#reducerCtx, node, event.agentId, event.event);
				return;
			case "bot.updated":
				this.#upsertBot(node, event.bot);
				return;
			case "bot.run.updated":
				this.#upsertBotRun(node, event.run);
				return;
			case "bot.need.updated":
				this.#upsertBotNeed(node, event.need);
				return;
			default:
				return;
		}
	}

	#upsertBot(node: string, bot: BotRecord): void {
		const entry = this.#entry(node);
		const existing = entry.bots ?? [];
		const idx = existing.findIndex((item) => item.id === bot.id);
		entry.bots = idx < 0 ? [...existing, bot] : existing.map((item, i) => (i === idx ? bot : item));
		this.#emit();
	}

	#upsertBotRun(node: string, run: BotRunRecord): void {
		const entry = this.#entry(node);
		const prev = entry.botRuns.get(run.botId) ?? [];
		const filtered = prev.filter((item) => item.id !== run.id);
		const sorted = [run, ...filtered]
			.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id.localeCompare(a.id))
			.slice(0, 100);
		const next = new Map(entry.botRuns);
		next.set(run.botId, sorted);
		entry.botRuns = next;
		this.#emit();
	}

	#upsertBotNeed(node: string, need: BotNeedRecord): void {
		const entry = this.#entry(node);
		const prev = entry.botNeeds.get(need.botId) ?? [];
		const filtered = prev.filter((item) => item.id !== need.id);
		const sorted = [need, ...filtered]
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id))
			.slice(0, 200);
		const next = new Map(entry.botNeeds);
		next.set(need.botId, sorted);
		entry.botNeeds = next;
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
			entries: this.#entries,
			getEntry: (node) => this.#entry(node),
			getCapabilities: (node) => this.capabilities(node),
			learnedCommands: this.#learnedCommands,
		});
	}

	#notifyListeners(): void {
		for (const listener of this.#listeners) listener();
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
}
