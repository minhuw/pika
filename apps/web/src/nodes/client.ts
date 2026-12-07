import { ChannelClosed, NodeChannel, NodeRequestError, type ChannelState } from "./channel";
import {
	isAgentKind,
	isConversationTools,
	isServiceTier,
	LIMITS,
	sanitize,
	toBase64Url,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentInfo,
	type AgentKind,
	type AgentModelProviderCatalog,
	type AgentRunState,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentUIResponse,
	type BridgeStatus,
	type BrowserInputEvent,
	type Checkout,
	type CheckoutSettings,
	type ClientRole,
	type ConversationTools,
	type DiffReviewPayload,
	type FindingsPickerItem,
	type FindingsPickerPayload,
	type HerderReviewPayload,
	type Identity,
	type ModelAuthType,
	type NodeDiagnosticsResult,
	type NodeEvent,
	type NodeInfo,
	type NodeUpgradeResult,
	type PaneView,
	type PendingAgentUIRequest,
	type RequestType,
	type Requests,
	type Results,
	type ServiceTier,
	type SessionEntryRecord,
	type StopTaskTarget,
	type TerminalInfo,
} from "./contract";
import { NodeFiles } from "./files";
import { clientIdentity, webCryptoAvailable, type KeyStore, type PinnedNode } from "./identity";
import { NodeSocket, OpenRefused, type NodeSocketOptions, type SocketCloseInfo, type SocketStatus } from "./socket";
import {
	AgentStreamStore,
	EMPTY_AGENT_STREAM_SNAPSHOT,
	type AgentStreamSnapshot,
	type StreamingBashState,
	type StreamingMessageState,
} from "./stream-store";

export {
	AgentStreamStore,
	EMPTY_AGENT_STREAM_SNAPSHOT,
	type AgentStreamSnapshot,
	type StreamingBashState,
	type StreamingMessageState,
};

/** Channel closes after which the page opens a new channel on its own; any other close waits for the user. */
const TRANSIENT = new Set(["disconnected", "node_offline", "client_gone"]);

const FATAL_CLOSE_MESSAGES: Readonly<Record<number, string>> = {
	4401: "session unauthorized or revoked",
	4429: "too many node connections",
	4503: "nodes are unavailable on this server",
};

function formatFatalClose(close: SocketCloseInfo | undefined): string {
	if (!close) return "The node socket closed fatally.";
	const reason = sanitize(close.reason).trim() || FATAL_CLOSE_MESSAGES[close.code] || "connection rejected";
	return `Closed (${close.code}): ${reason}`;
}

export type NodeLink = { kind: "idle" } | { kind: "opening" } | { kind: "refused"; code: string } | ChannelState;

export interface AgentNoticeItem {
	id: string;
	tone: "info" | "error";
	title?: string;
	message: string;
}

export interface AgentHostExitState {
	code: number | null;
	signal: string | null;
	lostRun: boolean;
}

export interface AgentThreadState {
	agentId: string;
	attached: boolean;
	generation: number;
	sessionId: string;
	leafId: string | null;
	entries: AgentAttachEntry[];
	hasMoreBefore: boolean;
	resync: boolean;
	runState: AgentRunState;
	inflight?: Record<string, unknown>;
	streamingMessages: StreamingMessageState[];
	bashExecutions: StreamingBashState[];
	hostExit?: AgentHostExitState;
	subagentsTelemetry?: Record<string, unknown>;
	herderRuns: Record<string, Record<string, unknown>>;
	councils?: Record<string, Record<string, unknown>>;
	processes: Record<string, unknown>[];
	loadedEntries: Record<string, string>;
	notices: AgentNoticeItem[];
	availableCommands?: AgentSlashCommand[];
}

export interface NodeView {
	info: NodeInfo;
	pin?: PinnedNode;
	link: NodeLink;
	/** Auxiliary terminals on this node, newest first (`ShellTab`). */
	terminals: TerminalInfo[];
	/** The current channel's `term.list` has answered. */
	listed: boolean;
	/** Managed headless `AgentSession` threads on this node, newest first. */
	agents?: AgentInfo[];
	/** The current channel's `agent.list` has answered. */
	agentsListed?: boolean;
	/** Paged/ranged DAG threads keyed by `agentId`. */
	agentThreads?: ReadonlyMap<string, AgentThreadState>;
	/**
	 * The node's checkouts (NODE.md, "Checkouts"), kept current by `checkouts.changed`; the last known ones while it is
	 * not connected. Undefined until a channel lists them; empty from a daemon without the `checkouts` capability.
	 */
	checkouts?: readonly Checkout[];
	/** The node left checkouts (or worktrees) out of the list. */
	checkoutsTruncated?: boolean;
	/** The last `error` event or failed request, for display. */
	error?: string;
	/** Sealed E2E `Request.id` of the last failed node request (never exposed to `PikaDO`). */
	errorRequestId?: string;
	/** The current channel's number, which changes with every new channel: terminal views attach again. */
	epoch: number;
}

export interface NodesSnapshot {
	/** `insecure`: no WebCrypto (not a secure context). `failed`: the client key could not be loaded. `fatal`: the server closed the socket with a terminal code. */
	status: "loading" | "insecure" | "failed" | SocketStatus;
	failure?: string;
	fatalClose?: SocketCloseInfo;
	fingerprint?: string;
	/** Base64url SPKI of this client's P-256 identity key. */
	spki?: string;
	nodes: NodeView[];
}

export interface LocalNodeTrustProvider {
	serverUrl: string;
	trustClientKey(
		publicKey: string,
		label?: string,
	): Promise<{
		ok: boolean;
		serverUrl?: string;
		nodePublicKey?: string;
		nodeFingerprint?: string;
	}>;
}

export interface NodesClientOptions {
	socketUrl: string;
	store: KeyStore;
	label: string;
	socket?: NodeSocketOptions;
	localTrust?: LocalNodeTrustProvider;
}

interface NodeEntry {
	pin?: PinnedNode;
	link: NodeLink;
	channel?: NodeChannel;
	/** The ready channel's file layer, made on first use. */
	files?: NodeFiles;
	terminals: TerminalInfo[];
	/** The channel whose `term.list` answered last. */
	listedBy?: NodeChannel;
	agents: AgentInfo[];
	/** The channel whose `agent.list` answered last. */
	agentsListedBy?: NodeChannel;
	agentThreads: Map<string, AgentThreadState>;
	activeAgentAttachments: Set<string>;
	attachingAgents: Map<string, { channel: NodeChannel; promise: Promise<Results["agent.attach"]> }>;
	agentSyncAttemptedLeaf: Map<string, string>;
	agentConfigSeq: Map<string, number>;
	pendingAgentConfig: Map<
		string,
		{
			seq: number;
			patch: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">>;
		}
	>;
	checkouts?: Checkout[];
	checkoutsTruncated?: boolean;
	error?: string;
	errorRequestId?: string;
	epoch: number;
	lastAttemptConnectedAt?: number;
	handshakeRetries: number;
	retryTimer?: ReturnType<typeof setTimeout>;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const VALID_RUN_STATES: ReadonlySet<string> = new Set([
	"idle",
	"running",
	"waiting_input",
	"waiting_approval",
	"interrupted",
	"hibernated",
	"queued",
]);

function normalizeRunState(value: unknown): AgentRunState {
	return typeof value === "string" && VALID_RUN_STATES.has(value) ? (value as AgentRunState) : "idle";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const TELEMETRY_ONLY_AGENT_KEYS: ReadonlySet<string> = new Set(["telemetry", "contextUsage", "updatedAt"]);

function structuralValueEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!structuralValueEqual(a[i], b[i])) return false;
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
		if (!structuralValueEqual(recA[key], recB[key])) return false;
	}
	return true;
}

/**
 * Compares two `AgentInfo` records across all structural fields while ignoring high-frequency
 * `telemetry`, `contextUsage`, and `updatedAt` ticks so telemetry-only `agent.status` updates can
 * short-circuit root snapshot emission.
 */
function agentStructuralEqual(a: AgentInfo, b: AgentInfo): boolean {
	if (a === b) return true;
	const recA = a as unknown as Record<string, unknown>;
	const recB = b as unknown as Record<string, unknown>;
	for (const key of Object.keys(recA)) {
		if (TELEMETRY_ONLY_AGENT_KEYS.has(key)) continue;
		if (!structuralValueEqual(recA[key], recB[key])) return false;
	}
	for (const key of Object.keys(recB)) {
		if (TELEMETRY_ONLY_AGENT_KEYS.has(key)) continue;
		if (!Object.hasOwn(recA, key) && recB[key] !== undefined) return false;
	}
	return true;
}

function emptyThread(agentId: string, attached: boolean, agent?: AgentInfo): AgentThreadState {
	return {
		agentId,
		attached,
		generation: agent?.generation ?? 0,
		sessionId: agent?.sessionId ?? "",
		leafId: agent?.leafId ?? null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		runState: agent?.runState ?? "idle",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
	};
}

function lastLoadedEntryId(thread: AgentThreadState | undefined): string | undefined {
	const last = thread?.entries.at(-1);
	return last && typeof last.id === "string" && last.id.length > 0 ? last.id : undefined;
}

function hasEntryId(entries: readonly AgentAttachEntry[], id: string): boolean {
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entries[i]?.id === id) return true;
	}
	return false;
}

function entryMessageRole(entry: AgentAttachEntry | Record<string, unknown> | undefined): string | undefined {
	if (!entry || typeof entry !== "object") return undefined;
	const rec = entry as Record<string, unknown>;
	if (rec.type !== "message") return undefined;
	const msg = asRecord(rec.message);
	return typeof msg?.role === "string" ? msg.role : undefined;
}

function mergeEntriesById(
	existing: readonly AgentAttachEntry[],
	incoming: readonly AgentAttachEntry[],
	prepend = false,
): AgentAttachEntry[] {
	const seen = new Set<string>();
	const out: AgentAttachEntry[] = [];
	const order = prepend ? [...incoming, ...existing] : [...existing, ...incoming];
	for (const item of order) {
		if (!item || typeof item.id !== "string" || seen.has(item.id)) continue;
		seen.add(item.id);
		out.push(item);
	}
	return out;
}

function decodeBase64Bytes(data: string): Uint8Array {
	const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
	const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
	const binary = atob(padded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

/** Untrusted text from a node, cleaned for display (NODE.md, "Untrusted text"). */
export function cleanTerminal(info: TerminalInfo): TerminalInfo {
	const label = sanitize(info.label).trim();
	const { label: _raw, ...rest } = info;
	return { ...rest, title: sanitize(info.title), cwd: sanitize(info.cwd), ...(label ? { label } : {}) };
}

function parseDiffReviewPayload(raw: unknown): DiffReviewPayload | undefined {
	const obj = asRecord(raw);
	if (!obj || typeof obj.path !== "string" || typeof obj.before !== "string" || typeof obj.after !== "string") return undefined;
	return {
		path: sanitize(obj.path),
		before: obj.before,
		after: obj.after,
		...(obj.tool === "edit" || obj.tool === "write" ? { tool: obj.tool } : {}),
		...(typeof obj.existed === "boolean" ? { existed: obj.existed } : {}),
		...(typeof obj.diff === "string" ? { diff: obj.diff } : {}),
		...(Array.isArray(obj.findings)
			? { findings: obj.findings.filter((item): item is Record<string, unknown> => asRecord(item) !== undefined) }
			: {}),
		...(typeof obj.lintError === "string" ? { lintError: sanitize(obj.lintError) } : {}),
	};
}

function parseFindingsPickerPayload(raw: unknown): FindingsPickerPayload | undefined {
	const obj = asRecord(raw);
	if (!obj || !Array.isArray(obj.findings)) return undefined;
	const findings: FindingsPickerItem[] = [];
	for (const item of obj.findings) {
		const rec = asRecord(item);
		if (!rec || typeof rec.id !== "string" || typeof rec.title !== "string" || typeof rec.summary !== "string") continue;
		findings.push({
			id: sanitize(rec.id),
			title: sanitize(rec.title),
			summary: sanitize(rec.summary),
			...(typeof rec.kind === "string" ? { kind: sanitize(rec.kind) } : {}),
			...(typeof rec.effort === "string" ? { effort: sanitize(rec.effort) } : {}),
			...(typeof rec.risk === "string" ? { risk: sanitize(rec.risk) } : {}),
			...(typeof rec.confidence === "string" ? { confidence: sanitize(rec.confidence) } : {}),
			...(typeof rec.evidence === "string" ? { evidence: sanitize(rec.evidence) } : {}),
			...(typeof rec.recommended === "boolean" ? { recommended: rec.recommended } : {}),
			...(Array.isArray(rec.dependsOn) ? { dependsOn: rec.dependsOn.filter((d): d is string => typeof d === "string").map(sanitize) } : {}),
		});
	}
	if (findings.length === 0) return undefined;
	return {
		...(typeof obj.title === "string" ? { title: sanitize(obj.title) } : {}),
		findings,
	};
}

function parseHerderReviewPayload(raw: unknown): HerderReviewPayload | undefined {
	const obj = asRecord(raw);
	if (!obj) return undefined;
	return {
		...(obj.kind === "goal" || obj.kind === "delivery" || obj.kind === "confirm" ? { kind: obj.kind } : {}),
		...(typeof obj.markdown === "string" ? { markdown: obj.markdown } : {}),
		...(typeof obj.body === "string" ? { body: obj.body } : {}),
		...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
		...(typeof obj.footerNote === "string" ? { footerNote: sanitize(obj.footerNote) } : {}),
		...(typeof obj.allowNote === "boolean" ? { allowNote: obj.allowNote } : {}),
	};
}

export function parsePendingAgentUIRequest(raw: unknown, fallbackCreatedAt = 0): PendingAgentUIRequest | undefined {
	const req = asRecord(raw);
	if (!req) return undefined;
	const id = typeof req.id === "string" ? req.id : "";
	const method = req.method;
	if (!id || typeof method !== "string") return undefined;
	const title = sanitize(typeof req.title === "string" ? req.title : "");
	const createdAt = typeof req.createdAt === "number" ? req.createdAt : fallbackCreatedAt;
	const timeout = typeof req.timeout === "number" ? req.timeout : undefined;
	switch (method) {
		case "select": {
			const options = Array.isArray(req.options)
				? req.options.filter((opt): opt is string => typeof opt === "string").map((opt) => sanitize(opt))
				: [];
			return { id, method: "select", title, options, ...(timeout !== undefined ? { timeout } : {}), createdAt };
		}
		case "confirm": {
			const message = sanitize(typeof req.message === "string" ? req.message : "");
			return { id, method: "confirm", title, message, ...(timeout !== undefined ? { timeout } : {}), createdAt };
		}
		case "input": {
			const placeholder = typeof req.placeholder === "string" ? sanitize(req.placeholder) : undefined;
			return {
				id,
				method: "input",
				title,
				...(placeholder !== undefined ? { placeholder } : {}),
				...(timeout !== undefined ? { timeout } : {}),
				createdAt,
			};
		}
		case "editor": {
			const prefill = typeof req.prefill === "string" ? sanitize(req.prefill) : undefined;
			return { id, method: "editor", title, ...(prefill !== undefined ? { prefill } : {}), createdAt };
		}
		case "diff_review": {
			const payload = parseDiffReviewPayload(req.payload);
			if (!payload) return undefined;
			return { id, method: "diff_review", title, payload, ...(timeout !== undefined ? { timeout } : {}), createdAt };
		}
		case "findings_picker": {
			const payload = parseFindingsPickerPayload(req.payload);
			if (!payload) return undefined;
			return { id, method: "findings_picker", title, payload, ...(timeout !== undefined ? { timeout } : {}), createdAt };
		}
		case "herder_review": {
			const payload = parseHerderReviewPayload(req.payload);
			if (!payload) return undefined;
			return { id, method: "herder_review", title, payload, ...(timeout !== undefined ? { timeout } : {}), createdAt };
		}
		default:
			return undefined;
	}
}

const VALID_SLASH_SOURCES: ReadonlySet<NonNullable<AgentSlashCommand["source"]>> = new Set(["builtin", "extension", "prompt", "skill"]);

function parseAgentContextUsage(raw: unknown): AgentContextUsage | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const { tokens, contextWindow, percent } = rec;
	if (
		typeof tokens !== "number" ||
		!Number.isFinite(tokens) ||
		tokens < 0 ||
		typeof contextWindow !== "number" ||
		!Number.isFinite(contextWindow) ||
		contextWindow < 1 ||
		typeof percent !== "number" ||
		!Number.isFinite(percent)
	) {
		return undefined;
	}
	return {
		tokens: Math.round(tokens),
		contextWindow: Math.round(contextWindow),
		percent: Math.max(0, Math.min(100, Math.round(percent))),
	};
}

function parseSessionModes(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const clean = sanitize(item).trim();
		if (!clean || seen.has(clean)) continue;
		seen.add(clean);
		out.push(clean);
		if (out.length >= 64) break;
	}
	return out;
}

function parseSlashCommands(raw: unknown): AgentSlashCommand[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const out: AgentSlashCommand[] = [];
	for (const item of raw) {
		const rec = asRecord(item);
		if (!rec || typeof rec.name !== "string") continue;
		const name = sanitize(rec.name).replace(/^\/+/, "").trim();
		if (!name || seen.has(name)) continue;
		seen.add(name);
		const description = typeof rec.description === "string" ? sanitize(rec.description).trim() : "";
		const source =
			typeof rec.source === "string" && VALID_SLASH_SOURCES.has(rec.source as NonNullable<AgentSlashCommand["source"]>)
				? (rec.source as NonNullable<AgentSlashCommand["source"]>)
				: undefined;
		out.push({
			name,
			...(description ? { description } : {}),
			...(source ? { source } : {}),
		});
		if (out.length >= LIMITS.maxAvailableCommands) break;
	}
	return out;
}

/** Untrusted metadata from a managed `AgentSession` or `Conversation`, cleaned for display. */
export function cleanAgent(info: AgentInfo): AgentInfo {
	const name = typeof info.name === "string" ? sanitize(info.name).trim() : "";
	const {
		name: _rawName,
		provider,
		model,
		thinking,
		sessionId,
		rootSessionId,
		sessionFile,
		worktreePath,
		contextUsage,
		sessionModes,
		kind,
		workspaceId,
		projectKey,
		projectName,
		projectRoot,
		conversationTools,
		activeDescendants,
		...rest
	} = info;
	const pendingRequests = Array.isArray(info.pendingRequests)
		? info.pendingRequests.map((req) => parsePendingAgentUIRequest(req)).filter((req): req is PendingAgentUIRequest => req !== undefined)
		: [];
	const cleanSessionId = typeof sessionId === "string" ? sanitize(sessionId) : "";
	const cleanRootSessionId = typeof rootSessionId === "string" ? sanitize(rootSessionId) : cleanSessionId;
	const cleanContextUsage = parseAgentContextUsage(contextUsage);
	const cleanSessionModes = parseSessionModes(sessionModes);
	const cleanKind: AgentKind | undefined = isAgentKind(kind) ? kind : undefined;
	const isConv = cleanKind === "conversation";
	const cleanWorkspaceId = !isConv && typeof workspaceId === "string" && sanitize(workspaceId).trim() ? sanitize(workspaceId).trim() : undefined;
	const cleanProjectKey = !isConv && typeof projectKey === "string" && sanitize(projectKey).trim() ? sanitize(projectKey).trim() : undefined;
	const cleanProjectName = !isConv && typeof projectName === "string" && sanitize(projectName).trim() ? sanitize(projectName).trim() : undefined;
	const cleanProjectRoot = !isConv && typeof projectRoot === "string" && sanitize(projectRoot).trim() ? sanitize(projectRoot).trim() : undefined;
	const cleanConversationTools: ConversationTools | undefined =
		isConv && isConversationTools(conversationTools) ? { ...conversationTools } : undefined;
	const cleanActiveDescendants =
		typeof activeDescendants === "number" && Number.isFinite(activeDescendants) && activeDescendants >= 0
			? Math.floor(activeDescendants)
			: undefined;
	return {
		...rest,
		sessionId: cleanSessionId,
		rootSessionId: cleanRootSessionId,
		runState: normalizeRunState(info.runState),
		archived: Boolean(info.archived),
		pinned: Boolean(info.pinned),
		generation: typeof info.generation === "number" ? info.generation : 0,
		leafId: typeof info.leafId === "string" ? sanitize(info.leafId) : null,
		cwd: typeof info.cwd === "string" ? sanitize(info.cwd) : "",
		...(name ? { name } : {}),
		...(typeof provider === "string" ? { provider: sanitize(provider) } : {}),
		...(typeof model === "string" ? { model: sanitize(model) } : {}),
		...(typeof thinking === "string" ? { thinking: sanitize(thinking) } : {}),
		...(typeof sessionFile === "string" ? { sessionFile: sanitize(sessionFile) } : {}),
		...(typeof worktreePath === "string" ? { worktreePath: sanitize(worktreePath) } : {}),
		...(cleanContextUsage ? { contextUsage: cleanContextUsage } : {}),
		...(cleanSessionModes !== undefined ? { sessionModes: cleanSessionModes } : {}),
		...(cleanKind ? { kind: cleanKind } : {}),
		...(cleanWorkspaceId ? { workspaceId: cleanWorkspaceId } : {}),
		...(cleanProjectKey ? { projectKey: cleanProjectKey } : {}),
		...(cleanProjectName ? { projectName: cleanProjectName } : {}),
		...(cleanProjectRoot ? { projectRoot: cleanProjectRoot } : {}),
		...(cleanConversationTools ? { conversationTools: cleanConversationTools } : {}),
		...(cleanActiveDescendants !== undefined ? { activeDescendants: cleanActiveDescendants } : {}),
		pendingRequests,
	};
}

/** True iff `agent` belongs to the repo-less `Conversation` domain (`RFC-008`). */
export function isConversationAgent(agent: Pick<AgentInfo, "kind"> | undefined): boolean {
	return agent?.kind === "conversation";
}

/** True iff `view` is connected and advertises `"conversation"` in `welcome.capabilities` (`RFC-008`). */
export function nodeSupportsConversation(view: Pick<NodeView, "link"> | undefined): boolean {
	return view?.link.kind === "ready" && view.link.welcome.capabilities.includes("conversation");
}

/**
 * Workspace's state outside React: the client key, pins, the browser socket, and one channel per pinned node.
 * Channels open on their own only to pinned nodes; an unpinned node gets a channel only from `pair`.
 */
export class NodesClient {
	#options: NodesClientOptions;
	#identity: Identity | undefined;
	#localTrust: { nodePublicKey: string; nodeFingerprint: string } | undefined;
	#socket: NodeSocket | undefined;
	#entries = new Map<string, NodeEntry>();
	#streamStore = new AgentStreamStore();
	#listeners = new Set<() => void>();
	#eventListeners = new Set<(node: string, event: NodeEvent) => void>();
	#snapshot: NodesSnapshot = { status: "loading", nodes: [] };
	#status: NodesSnapshot["status"] = "loading";
	#failure: string | undefined;
	#fatalClose: SocketCloseInfo | undefined;
	#disposed = false;

	constructor(options: NodesClientOptions) {
		this.#options = options;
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
			try {
				const trust = await this.#options.localTrust.trustClientKey(toBase64Url(this.#identity.spki), this.#options.label);
				const expected = this.#options.localTrust.serverUrl.trim().replace(/\/+$/, "");
				const actual = trust.serverUrl?.trim().replace(/\/+$/, "");
				if (trust.ok && trust.nodePublicKey && trust.nodeFingerprint && (!expected || !actual || actual === expected)) {
					this.#localTrust = {
						nodePublicKey: trust.nodePublicKey,
						nodeFingerprint: trust.nodeFingerprint,
					};
				}
			} catch {
				// Best-effort local desktop trust bootstrap; remote nodes remain unaffected.
			}
		}
		if (this.#disposed) return;
		this.#socket = new NodeSocket(this.#options.socketUrl, this.#options.socket);
		this.#socket.subscribe(() => this.#sync());
		this.#sync();
	}

	dispose(): void {
		this.#disposed = true;
		for (const entry of this.#entries.values()) {
			clearTimeout(entry.retryTimer);
			entry.retryTimer = undefined;
			entry.channel?.close("closed");
		}
		this.#streamStore.dispose();
		this.#socket?.dispose();
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	getSnapshot = (): NodesSnapshot => this.#snapshot;

	/** Subscribes a leaf component (`AgentLiveStreamRegion`, `HudBezel`, `FloatingHighlightsCard`) to one agent's isolated stream store. */
	subscribeAgentStream = (node: string, agentId: string, listener: () => void): (() => void) =>
		this.#streamStore.subscribe(node, agentId, listener);

	/** Returns the referentially stable immutable stream snapshot for `(node, agentId)` (or `EMPTY_AGENT_STREAM_SNAPSHOT`). */
	getAgentStreamSnapshot = (node: string, agentId: string): AgentStreamSnapshot =>
		this.#streamStore.getSnapshot(node, agentId);

	/** Records a persisted `entry.id -> liveKey` handoff mapping (e.g. optimistic user bubble or streaming message identity). */
	recordAgentHandoffKey(node: string, agentId: string, entryId: string, liveKey: string): void {
		this.#streamStore.recordHandoffKey(node, agentId, entryId, liveKey);
	}

	/** The client's P-256 identity SPKI (base64url) once loaded. */
	identitySpki(): string | undefined {
		return this.#identity ? toBase64Url(this.#identity.spki) : undefined;
	}

	/** The client's P-256 identity SPKI bytes once loaded. */
	identitySpkiBytes(): Uint8Array | undefined {
		return this.#identity?.spki;
	}

	/** The client's P-256 identity SHA-256 fingerprint once loaded. */
	identityFingerprint(): string | undefined {
		return this.#identity?.fingerprint;
	}

	/** The negotiated role (`admin` | `member`) on `node`, when connected. */
	clientRole(node: string): ClientRole | undefined {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" ? (link.welcome.role ?? "member") : undefined;
	}

	/** The ready channel to `node`, for terminal/browser/rtc views. */
	channel(node: string): NodeChannel | undefined {
		const entry = this.#entries.get(node);
		return entry?.link.kind === "ready" ? entry.channel : undefined;
	}

	/** The ready channel's files (NODE.md §4 "Files"); a new channel gets a new one, its watches gone with the old. */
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

	/** Every node event after the client has applied it, for views that act on them (`pane.open`, `browser.frame`, `rtc.*`, `models.*`). */
	onEvent(listener: (node: string, event: NodeEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** Opens an unpinned channel so the user can enrol this browser or confirm the node's key. */
	pair(node: string): void {
		this.#connect(node);
	}

	/** The user confirmed the node fingerprint shown in `confirm`: pin it, then open a new, pinned channel. */
	async confirmPin(node: string): Promise<void> {
		const entry = this.#entry(node);
		const link = entry.link;
		if (link.kind !== "confirm") throw new Error("There is no node key waiting for confirmation.");
		const pin: PinnedNode = {
			node,
			fingerprint: link.nodeFingerprint,
			publicKey: link.nodeKey,
			name: this.#socket?.nodes.find((item) => item.id === node)?.name ?? node,
			pinnedAt: Date.now(),
		};
		await this.#options.store.pin(pin);
		entry.pin = pin;
		this.#drop(entry, "closed");
		this.#connect(node);
	}

	/** The fingerprints did not match: close without pinning. */
	rejectPin(node: string): void {
		const entry = this.#entry(node);
		this.#drop(entry, "closed");
		entry.link = { kind: "closed", code: "fingerprint_mismatch" };
		this.#emit();
	}

	/** Removes the pin (after `node_key_changed`, when the user knows why the key changed). */
	async forgetPin(node: string): Promise<void> {
		await this.#options.store.unpin(node);
		const entry = this.#entry(node);
		entry.pin = undefined;
		this.#drop(entry, "closed");
		entry.link = { kind: "idle" };
		this.#emit();
	}

	/** Tries a node again after a close that does not reconnect on its own. */
	retry(node: string): void {
		this.#entry(node).handshakeRetries = 0;
		this.#connect(node);
	}

	/**
	 * A new auxiliary shell terminal on `node` (`ShellTab`), its login shell started in `cwd` when given.
	 */
	async createTerminal(node: string, size: { cols: number; rows: number }, cwd?: string, argv?: string[]): Promise<TerminalInfo> {
		const { terminal } = await this.#request(node, (channel) =>
			channel.request("term.create", { ...size, ...(cwd ? { cwd } : {}), ...(argv ? { argv } : {}) }),
		);
		this.#added(node, terminal);
		return terminal;
	}

	/** `term.restart`: an exited terminal started again as a new one, which the node lists in its place (`term.removed`). */
	async restartTerminal(node: string, terminalId: string): Promise<TerminalInfo> {
		const { terminal } = await this.#request(node, (channel) => channel.request("term.restart", { terminalId }));
		this.#added(node, terminal);
		return terminal;
	}

	async killTerminal(node: string, terminalId: string): Promise<void> {
		await this.#request(node, (channel) => channel.request("term.kill", { terminalId }));
	}

	/** `term.input` with optional RFC-005 single-writer deduplication `(writerEpoch, inSeq)`. */
	sendTermInput(node: string, terminalId: string, data: string, writerEpoch?: number, inSeq?: number): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.reject(new ChannelClosed("not_ready"));
		return channel.notify({
			type: "term.input",
			terminalId,
			data,
			...(writerEpoch !== undefined && inSeq !== undefined ? { writerEpoch, inSeq } : {}),
		});
	}

	/** `pane.seen`: clears the terminal's unread flag on the node, for every client. */
	seen(node: string, terminalId: string): void {
		const channel = this.channel(node);
		channel?.notify({ type: "pane.seen", terminalId }).catch((error: unknown) => this.#fail(node, error));
	}

	/** `pane.unread`: marks the terminal unread on the node, for every client (a daemon with `pane.unread`). */
	markUnread(node: string, terminalId: string): void {
		const channel = this.channel(node);
		channel?.notify({ type: "pane.unread", terminalId }).catch((error: unknown) => this.#fail(node, error));
	}

	/** `term.rename`: the name every client shows for the terminal; null clears it. */
	async renameTerminal(node: string, terminalId: string, label: string | null): Promise<void> {
		const { terminal } = await this.#request(node, (channel) => channel.request("term.rename", { terminalId, label }));
		this.#added(node, terminal);
	}

	/** What the node's daemon offers (`welcome.capabilities`); empty while it is not connected. */
	capabilities(node: string): ReadonlySet<string> {
		const link = this.#entries.get(node)?.link;
		return new Set(link?.kind === "ready" ? link.welcome.capabilities : []);
	}

	/** RFC-008: true iff `node` is connected and advertises `"conversation"` in `welcome.capabilities`. */
	supportsConversation(node: string): boolean {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" && link.welcome.capabilities.includes("conversation");
	}

	/** The one `term.list` per channel; events keep the list current after it. */
	async refreshTerminals(node: string): Promise<void> {
		const channel = this.channel(node);
		const { terminals } = await this.#request(node, (current) => current.request("term.list", {}));
		const entry = this.#entry(node);
		entry.terminals = terminals.map(cleanTerminal);
		if (channel && entry.channel === channel) entry.listedBy = channel;
		this.#emit();
	}

	// --- RFC-004 Headless `AgentSession` RPCs ----------------------------------------------------------------

	/** `agent.list`, once per channel to a daemon with `"agent"` capability; `agent.*` events keep it current. */
	async refreshAgents(node: string, includeArchived = false): Promise<void> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!this.capabilities(node).has("agent")) {
			entry.agents = [];
			if (channel && entry.channel === channel) entry.agentsListedBy = channel;
			this.#emit();
			return;
		}
		const { agents } = await this.#request(node, (current) =>
			current.request("agent.list", includeArchived ? { includeArchived: true } : {}),
		);
		const cleanedAgents = agents.map(cleanAgent);
		entry.agents = cleanedAgents;
		const streamNotifiers: Array<(() => void) | null> = [];
		for (const agent of cleanedAgents) {
			streamNotifiers.push(this.#streamStore.setTelemetry(node, agent.agentId, agent.telemetry, agent.contextUsage, { sync: true }));
		}
		if (channel && entry.channel === channel) entry.agentsListedBy = channel;
		this.#emitWithStream(streamNotifiers);
	}

	/** `agent.spawn`: starts a managed headless `AgentSession` on `node`. */
	async spawnAgent(node: string, params: Requests["agent.spawn"]): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.spawn", params);
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/**
	 * `agent.attach({ agentId, afterEntryId?, limit })`: attaches to an agent's paged/ranged DAG stream and
	 * remembers it for automatic reconnect re-attach.
	 */
	async attachAgent(
		node: string,
		agentId: string,
		options: { afterEntryId?: string; limit?: number; force?: boolean } = {},
	): Promise<Results["agent.attach"]> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		entry.activeAgentAttachments.add(agentId);
		const existing = entry.agentThreads.get(agentId);
		if (channel) {
			const inFlight = entry.attachingAgents.get(agentId);
			if (inFlight && inFlight.channel === channel) {
				return inFlight.promise;
			}
			if (!options.force && existing?.attached && options.afterEntryId === undefined && options.limit === undefined) {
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
		// Never advance the incremental sync cursor from `existing.leafId` (which `agent.status`
		// updates without delivering entries); always anchor on the last actually-loaded entry.
		const afterEntryId = options.afterEntryId ?? lastLoadedEntryId(existing);
		const limit = options.limit ?? 200;
		const promise = (async () => {
			const result = await this.#ask(node, "agent.attach", {
				agentId,
				...(afterEntryId ? { afterEntryId } : {}),
				limit,
			});
			const cleanedPending = Array.isArray(result.pendingRequests)
				? result.pendingRequests
						.map((req) => parsePendingAgentUIRequest(req))
						.filter((req): req is PendingAgentUIRequest => req !== undefined)
				: [];
			const cleanedCommands = parseSlashCommands(result.availableCommands);
			const runState = normalizeRunState(result.runState);
			if (result.agent) {
				this.#upsertAgent(node, cleanAgent({ ...result.agent, runState, pendingRequests: cleanedPending }));
			} else {
				const idx = entry.agents.findIndex((a) => a.agentId === agentId);
				if (idx >= 0) {
					const existingAgent = entry.agents[idx]!;
					entry.agents = entry.agents.map((item, i) =>
						i === idx
							? {
									...existingAgent,
									generation: result.generation,
									sessionId:
										typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : existingAgent.sessionId,
									leafId: result.leafId !== undefined ? result.leafId : existingAgent.leafId,
									runState,
									pendingRequests: cleanedPending,
								}
							: item,
					);
				}
			}
			const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, false, result.agent);
			const stillAttached = entry.activeAgentAttachments.has(agentId) && (!channel || entry.channel === channel);
			const nextEntries = result.resync || !afterEntryId ? [...result.entries] : mergeEntriesById(current.entries, result.entries, false);
			const nextCommands = cleanedCommands !== undefined ? cleanedCommands : current.availableCommands;
			const nextLeafId = result.leafId !== undefined ? result.leafId : current.leafId;
			if (nextLeafId && hasEntryId(nextEntries, nextLeafId)) {
				entry.agentSyncAttemptedLeaf.delete(agentId);
			} else if (nextLeafId && result.entries.length === 0 && !result.resync) {
				entry.agentSyncAttemptedLeaf.set(agentId, nextLeafId);
			}
			let notifyResync: (() => void) | null = null;
			if (result.resync) {
				notifyResync = this.#streamStore.prepareHandoffSync(node, agentId, { clearsStreaming: true, clearsBash: true });
			}
			const extras = this.#streamStore.peekExtras(node, agentId);
			const nextThread: AgentThreadState = {
				...current,
				attached: stillAttached,
				generation: result.generation,
				sessionId: typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : current.sessionId,
				leafId: nextLeafId,
				entries: nextEntries,
				hasMoreBefore: result.resync || !afterEntryId ? result.hasMoreBefore : current.hasMoreBefore,
				resync: result.resync,
				runState,
				...(result.inflight ? { inflight: result.inflight } : { inflight: undefined }),
				streamingMessages: result.resync ? [] : this.#streamStore.peekStreamingMessages(node, agentId),
				bashExecutions: result.resync ? [] : this.#streamStore.peekBashExecutions(node, agentId),
				...(extras.subagentsTelemetry !== undefined ? { subagentsTelemetry: extras.subagentsTelemetry } : {}),
				herderRuns: Object.keys(extras.herderRuns).length > 0 ? extras.herderRuns : current.herderRuns,
				...(extras.councils !== undefined ? { councils: extras.councils } : {}),
				processes: extras.processes.length > 0 ? extras.processes : current.processes,
				...(runState !== "interrupted" ? { hostExit: undefined } : {}),
				...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
			};
			const nextMap = new Map(entry.agentThreads);
			nextMap.set(agentId, nextThread);
			entry.agentThreads = nextMap;
			this.#emitWithStream([notifyResync]);
			return {
				...result,
				pendingRequests: cleanedPending,
				...(result.agent ? { agent: cleanAgent(result.agent) } : {}),
				...(cleanedCommands !== undefined ? { availableCommands: cleanedCommands } : {}),
			};
		})();
		if (channel) {
			entry.attachingAgents.set(agentId, { channel, promise });
		}
		try {
			return await promise;
		} finally {
			if (entry.attachingAgents.get(agentId)?.promise === promise) {
				entry.attachingAgents.delete(agentId);
			}
		}
	}

	/** `agent.entries`: upward pagination of earlier `SessionEntry` items before `beforeEntryId`. */
	async loadAgentEntries(node: string, agentId: string, beforeEntryId: string, limit = 200): Promise<Results["agent.entries"]> {
		const result = await this.#ask(node, "agent.entries", { agentId, beforeEntryId, limit });
		const entry = this.#entry(node);
		const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId));
		const nextEntries = mergeEntriesById(current.entries, result.entries, true);
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, {
			...current,
			generation: result.generation,
			sessionId: result.sessionId,
			entries: nextEntries,
			hasMoreBefore: result.hasMoreBefore,
		});
		entry.agentThreads = nextMap;
		this.#emit();
		return result;
	}

	/**
	 * `agent.entry_read`: streams an oversized (`> 256 KiB`) entry in `<= 512 KiB` chunks until `eof` and
	 * caches the reassembled text in `AgentThreadState.loadedEntries`.
	 */
	async readAgentEntry(node: string, agentId: string, entryId: string, chunkSize: number = LIMITS.maxEntryReadBytes): Promise<string> {
		const step = Math.max(1, Math.min(LIMITS.maxEntryReadBytes, chunkSize));
		let offset = 0;
		const textParts: string[] = [];
		const binaryParts: Uint8Array[] = [];
		let isBinary = false;
		const maxChunks = Math.ceil((32 * 1024 * 1024) / step) + 4;
		for (let i = 0; i < maxChunks; i++) {
			const res = await this.#ask(node, "agent.entry_read", { agentId, entryId, offset, length: step });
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
		const entry = this.#entry(node);
		const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId));
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, {
			...current,
			loadedEntries: { ...current.loadedEntries, [entryId]: fullText },
		});
		entry.agentThreads = nextMap;
		this.#emit();
		return fullText;
	}

	/** `agent.detach`: detaches from an agent's stream without stopping the worker. */
	async detachAgent(node: string, agentId: string): Promise<void> {
		const entry = this.#entry(node);
		entry.activeAgentAttachments.delete(agentId);
		entry.attachingAgents.delete(agentId);
		entry.agentSyncAttemptedLeaf.delete(agentId);
		const thread = entry.agentThreads.get(agentId);
		if (thread) {
			const nextMap = new Map(entry.agentThreads);
			nextMap.set(agentId, { ...thread, attached: false });
			entry.agentThreads = nextMap;
			this.#emit();
		}
		const channel = this.channel(node);
		if (channel) {
			await channel.request("agent.detach", { agentId }).catch(() => {});
		}
	}

	#patchAgentFields(
		node: string,
		agentId: string,
		patch: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">>,
	): void {
		const entry = this.#entry(node);
		const idx = entry.agents.findIndex((a) => a.agentId === agentId);
		if (idx < 0) return;
		const existing = entry.agents[idx]!;
		const next: AgentInfo = { ...existing };
		if ("provider" in patch) {
			if (patch.provider === undefined) delete next.provider;
			else next.provider = sanitize(patch.provider);
		}
		if ("model" in patch) {
			if (patch.model === undefined) delete next.model;
			else next.model = sanitize(patch.model);
		}
		if ("thinking" in patch) {
			if (patch.thinking === undefined) delete next.thinking;
			else next.thinking = sanitize(patch.thinking);
		}
		if ("serviceTier" in patch) {
			if (patch.serviceTier === undefined) delete next.serviceTier;
			else next.serviceTier = patch.serviceTier;
		}
		entry.agents = entry.agents.map((item, i) => (i === idx ? next : item));
		this.#emit();
	}

	/** `agent.command`: sends any of the 10 RFC-004 agent commands. */
	async commandAgent(node: string, agentId: string, command: AgentCommand): Promise<AgentCommandResponse> {
		const entry = this.#entry(node);
		const currentAgent = entry.agents.find((a) => a.agentId === agentId);
		let rollbackKey: string | undefined;
		let rollbackSeq = 0;
		let rollbackPatch: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">> | undefined;

		if (command.type === "set_model" && currentAgent) {
			rollbackKey = `${agentId}:model`;
			rollbackSeq = (entry.agentConfigSeq.get(rollbackKey) ?? 0) + 1;
			entry.agentConfigSeq.set(rollbackKey, rollbackSeq);
			rollbackPatch = {
				provider: currentAgent.provider,
				model: currentAgent.model,
				...(command.serviceTier ? { serviceTier: currentAgent.serviceTier } : {}),
			};
			const optimisticPatch = {
				provider: command.provider,
				model: command.modelId,
				...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
			};
			entry.pendingAgentConfig.set(rollbackKey, { seq: rollbackSeq, patch: optimisticPatch });
			this.#patchAgentFields(node, agentId, optimisticPatch);
		} else if (command.type === "set_thinking_level" && currentAgent) {
			rollbackKey = `${agentId}:thinking`;
			rollbackSeq = (entry.agentConfigSeq.get(rollbackKey) ?? 0) + 1;
			entry.agentConfigSeq.set(rollbackKey, rollbackSeq);
			rollbackPatch = { thinking: currentAgent.thinking };
			const optimisticPatch = { thinking: command.level };
			entry.pendingAgentConfig.set(rollbackKey, { seq: rollbackSeq, patch: optimisticPatch });
			this.#patchAgentFields(node, agentId, optimisticPatch);
		} else if (command.type === "set_service_tier" && currentAgent) {
			rollbackKey = `${agentId}:serviceTier`;
			rollbackSeq = (entry.agentConfigSeq.get(rollbackKey) ?? 0) + 1;
			entry.agentConfigSeq.set(rollbackKey, rollbackSeq);
			rollbackPatch = { serviceTier: currentAgent.serviceTier };
			const optimisticPatch = { serviceTier: command.serviceTier };
			entry.pendingAgentConfig.set(rollbackKey, { seq: rollbackSeq, patch: optimisticPatch });
			this.#patchAgentFields(node, agentId, optimisticPatch);
		}

		try {
			const { response } = await this.#ask(node, "agent.command", { agentId, command });
			if (rollbackKey && entry.agentConfigSeq.get(rollbackKey) === rollbackSeq) {
				entry.pendingAgentConfig.delete(rollbackKey);
				if (response.data) {
					const data = response.data;
					const confirmed: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">> = {};
					if (typeof data.provider === "string") confirmed.provider = data.provider;
					if (typeof data.model === "string") confirmed.model = data.model;
					if (typeof data.thinking === "string") confirmed.thinking = data.thinking;
					if (isServiceTier(data.serviceTier)) confirmed.serviceTier = data.serviceTier;
					if (Object.keys(confirmed).length > 0) {
						this.#patchAgentFields(node, agentId, confirmed);
					}
				}
			}
			if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
				const thread = entry.agentThreads.get(agentId);
				if (thread?.hostExit) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.set(agentId, { ...thread, hostExit: undefined });
					entry.agentThreads = nextMap;
					this.#emit();
				}
			}
			return response;
		} catch (error) {
			if (rollbackKey && rollbackPatch && entry.agentConfigSeq.get(rollbackKey) === rollbackSeq) {
				entry.pendingAgentConfig.delete(rollbackKey);
				this.#patchAgentFields(node, agentId, rollbackPatch);
			}
			throw error;
		}
	}

	/**
	 * `agent.set_service_tier`: updates the active `ServiceTier` (`standard` | `fast` | `flex`) on a managed agent.
	 * Degrades gracefully (returns `undefined` without raising a node error) on older daemons that reply with
	 * `unsupported` / unknown-method errors (`COMPATIBILITY.md` §1.2).
	 */
	async setAgentServiceTier(node: string, agentId: string, serviceTier: ServiceTier): Promise<AgentInfo | undefined> {
		const entry = this.#entry(node);
		const currentAgent = entry.agents.find((a) => a.agentId === agentId);
		const seqKey = `${agentId}:serviceTier`;
		const seq = (entry.agentConfigSeq.get(seqKey) ?? 0) + 1;
		entry.agentConfigSeq.set(seqKey, seq);
		const prevTier = currentAgent?.serviceTier;
		if (currentAgent) {
			entry.pendingAgentConfig.set(seqKey, { seq, patch: { serviceTier } });
			this.#patchAgentFields(node, agentId, { serviceTier });
		}
		try {
			const { agent } = await this.#ask(node, "agent.set_service_tier", { agentId, serviceTier });
			const cleaned = cleanAgent(agent);
			if (entry.agentConfigSeq.get(seqKey) === seq) {
				entry.pendingAgentConfig.delete(seqKey);
				this.#upsertAgent(node, cleaned);
			}
			return cleaned;
		} catch (error) {
			if (currentAgent && entry.agentConfigSeq.get(seqKey) === seq) {
				entry.pendingAgentConfig.delete(seqKey);
				this.#patchAgentFields(node, agentId, { serviceTier: prevTier });
			}
			if (
				error instanceof NodeRequestError &&
				(error.code === "unsupported" ||
					error.code === "unknown_method" ||
					error.code === "not_implemented" ||
					/unknown\s+(?:request|method)|unsupported/i.test(error.message))
			) {
				return undefined;
			}
			throw error;
		}
	}

	/** `agent.respond`: sends an explicit user response for `(agentId, requestId)` (never auto-approved). */
	async respondAgent(node: string, agentId: string, requestId: string, response: AgentUIResponse): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.respond", { agentId, requestId, response });
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/** `agent.archive`: toggles Workspace visibility and unloads the worker while keeping `.jsonl` intact. */
	async archiveAgent(node: string, agentId: string, archived: boolean, pinned?: boolean): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.archive", {
			agentId,
			archived,
			...(pinned !== undefined ? { pinned } : {}),
		});
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/** `agent.resume`: header-verified resume of a historical session on its origin node (`origin_unavailable` if missing). */
	async resumeAgent(node: string, sessionId: string): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.resume", { sessionId });
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/** `agent.delete`: admin-only deletion of local `.jsonl` lineage after owner-first `DELETE /api/v1/sessions/:id`. */
	async deleteAgent(node: string, sessionId: string): Promise<Results["agent.delete"]> {
		const res = await this.#ask(node, "agent.delete", { sessionId });
		const entry = this.#entry(node);
		const removedIds = new Set(
			entry.agents.filter((a) => a.sessionId === sessionId || a.rootSessionId === sessionId).map((a) => a.agentId),
		);
		if (removedIds.size > 0) {
			entry.agents = entry.agents.filter((a) => !removedIds.has(a.agentId));
			const nextMap = new Map(entry.agentThreads);
			for (const id of removedIds) {
				entry.activeAgentAttachments.delete(id);
				entry.attachingAgents.delete(id);
				nextMap.delete(id);
				this.#streamStore.deleteAgent(node, id);
			}
			entry.agentThreads = nextMap;
			this.#emit();
		}
		return res;
	}

	/** `agent.stop`: stops a running agent worker (`SIGTERM` -> `SIGKILL` escalation on daemon). */
	async stopAgent(node: string, agentId: string, signal?: AgentSignal): Promise<void> {
		await this.#ask(node, "agent.stop", { agentId, ...(signal ? { signal } : {}) });
	}

	/** RFC-008 `agent.stopTask`: stops a descendant task (`subagent` subtree, `herder_launch`, `herder_run`, or `council`). */
	async stopAgentTask(node: string, agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> {
		return this.#ask(node, "agent.stopTask", { agentId, target });
	}

	/** RFC-008 `conversation.spawn`: starts an isolated repo-less Conversation on a capable node. */
	async spawnConversation(node: string, params: Requests["conversation.spawn"] = {}): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "conversation.spawn", params);
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/** RFC-008 `conversation.updateTools`: updates active `conversationTools` on an existing Conversation. */
	async updateConversationTools(node: string, agentId: string, conversationTools: ConversationTools): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "conversation.updateTools", { agentId, conversationTools });
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/** Updates the local cached `workspaceId` on a coding Agent right after server-authoritative `PUT /api/v1/workspaces/agents/...`. */
	setAgentWorkspaceLocal(node: string, agentId: string, workspaceId: string | null): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const index = entry.agents.findIndex((item) => item.agentId === agentId);
		if (index < 0) return;
		entry.agents = entry.agents.map((item, i) => {
			if (i !== index || item.kind === "conversation") return item;
			const { workspaceId: _old, ...rest } = item;
			return workspaceId ? { ...rest, workspaceId } : rest;
		});
		this.#emit();
	}

	/** `agent.models`: read-only catalog of model providers and options (safe for member and admin roles). */
	async agentModels(node: string): Promise<Results["agent.models"]> {
		const result = await this.#ask(node, "agent.models", {});
		const providers: AgentModelProviderCatalog[] = Array.isArray(result.providers)
			? result.providers.map((entry) => ({
					providerId: sanitize(entry.providerId),
					name: sanitize(entry.name),
					configured: Boolean(entry.configured),
					models: Array.isArray(entry.models)
						? entry.models.map((m) => {
								const rawCost = m.cost;
								const cost =
									rawCost &&
									typeof rawCost === "object" &&
									typeof rawCost.input === "number" &&
									Number.isFinite(rawCost.input) &&
									rawCost.input >= 0 &&
									typeof rawCost.output === "number" &&
									Number.isFinite(rawCost.output) &&
									rawCost.output >= 0
										? {
												input: rawCost.input,
												output: rawCost.output,
												...(typeof rawCost.cacheRead === "number" && Number.isFinite(rawCost.cacheRead) && rawCost.cacheRead >= 0
													? { cacheRead: rawCost.cacheRead }
													: {}),
												...(typeof rawCost.cacheWrite === "number" && Number.isFinite(rawCost.cacheWrite) && rawCost.cacheWrite >= 0
													? { cacheWrite: rawCost.cacheWrite }
													: {}),
											}
										: undefined;
								return {
									id: sanitize(m.id),
									...(typeof m.name === "string" ? { name: sanitize(m.name) } : {}),
									...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
									...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
										? { contextWindow: Math.round(m.contextWindow) }
										: {}),
									...(cost ? { cost } : {}),
								};
							})
						: [],
				}))
			: [];
		return { providers };
	}

	// --- RFC-004 Clients, Models, Checkouts, Upgrade, Diagnostics --------------------------------------------

	async listClients(node: string): Promise<Results["clients.list"]> {
		return this.#ask(node, "clients.list", {});
	}

	async allowClient(node: string, params: Requests["clients.allow"]): Promise<Results["clients.allow"]> {
		return this.#ask(node, "clients.allow", params);
	}

	async removeClient(node: string, fingerprint: string): Promise<Results["clients.remove"]> {
		return this.#ask(node, "clients.remove", { fingerprint });
	}

	async modelsStatus(node: string): Promise<Results["models.status"]> {
		return this.#ask(node, "models.status", {});
	}

	async modelsLoginStart(node: string, providerId: string, authType: ModelAuthType): Promise<Results["models.login_start"]> {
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
		return this.#ask(node, "models.sync_magpie", params);
	}

	async upgradeNode(node: string, params: Requests["node.upgrade"] = {}): Promise<NodeUpgradeResult> {
		return this.#ask(node, "node.upgrade", params);
	}

	/** `node.diagnostics` returning both payload and sealed E2E `Request.id` (RFC-006 §3.3.3). */
	async nodeDiagnostics(node: string, includeLogs = false): Promise<{ diagnostics: NodeDiagnosticsResult; requestId: string }> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		const { result, requestId } = await channel.requestWithId("node.diagnostics", includeLogs ? { includeLogs: true } : {});
		return { diagnostics: result, requestId };
	}

	// --- RFC-005 Browser & WebRTC Plane 1 Signaling ----------------------------------------------------------

	async browserAttach(node: string, params: Requests["browser.attach"]): Promise<Results["browser.attach"]> {
		return this.#ask(node, "browser.attach", params);
	}

	async browserDetach(node: string, agentId: string): Promise<void> {
		await this.#ask(node, "browser.detach", { agentId });
	}

	async browserControl(node: string, params: Requests["browser.control"]): Promise<Results["browser.control"]> {
		return this.#ask(node, "browser.control", params);
	}

	browserAck(node: string, agentId: string, frameSeq: number): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.resolve();
		return channel.notify({ type: "browser.ack", agentId, frameSeq });
	}

	browserInput(node: string, agentId: string, event: BrowserInputEvent): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.reject(new ChannelClosed("not_ready"));
		return channel.notify({ type: "browser.input", agentId, event });
	}

	async rtcOpen(node: string, params: Requests["rtc.open"]): Promise<Results["rtc.open"]> {
		return this.#ask(node, "rtc.open", params);
	}

	async rtcClose(node: string, rtcId: string, reason?: string): Promise<void> {
		await this.#ask(node, "rtc.close", { rtcId, ...(reason ? { reason } : {}) });
	}

	async rtcControl(node: string, params: Requests["rtc.control"]): Promise<Results["rtc.control"]> {
		return this.#ask(node, "rtc.control", params);
	}

	async rtcClipboard(node: string, rtcId: string, text: string): Promise<void> {
		await this.#ask(node, "rtc.clipboard", { rtcId, text });
	}

	rtcOffer(node: string, rtcId: string, sdp: string, dtlsSha256: string): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.reject(new ChannelClosed("not_ready"));
		return channel.notify({ type: "rtc.offer", rtcId, sdp, dtlsSha256 });
	}

	rtcAnswer(node: string, rtcId: string, sdp: string, dtlsSha256: string): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.reject(new ChannelClosed("not_ready"));
		return channel.notify({ type: "rtc.answer", rtcId, sdp, dtlsSha256 });
	}

	rtcIce(node: string, rtcId: string, candidate: string, sdpMid?: string | null, sdpMLineIndex?: number | null): Promise<void> {
		const channel = this.channel(node);
		if (!channel) return Promise.reject(new ChannelClosed("not_ready"));
		return channel.notify({
			type: "rtc.ice",
			rtcId,
			candidate,
			...(sdpMid !== undefined ? { sdpMid } : {}),
			...(sdpMLineIndex !== undefined ? { sdpMLineIndex } : {}),
		});
	}

	// --- Checkouts & Worktrees -------------------------------------------------------------------------------

	/** `checkouts.list`, once per channel to a daemon with `checkouts`; `checkouts.changed` keeps the list after it. */
	async refreshCheckouts(node: string): Promise<void> {
		const entry = this.#entry(node);
		if (!this.capabilities(node).has("checkouts")) {
			entry.checkouts = [];
			entry.checkoutsTruncated = false;
			this.#emit();
			return;
		}
		const { checkouts, truncated } = await this.#ask(node, "checkouts.list", {});
		this.#setCheckouts(node, checkouts, truncated);
	}

	/** `checkout.add`: a directory's checkout (its repository's, in a git work tree), kept in the node's list. */
	async addCheckout(node: string, path: string): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.add", { path });
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `checkout.clone`: hardened admin-only git clone under allowed roots. */
	async cloneCheckout(node: string, params: Requests["checkout.clone"]): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.clone", params);
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `checkout.create`: admin-only new project directory / optional git init under allowed roots. */
	async createCheckout(node: string, params: Requests["checkout.create"]): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.create", params);
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `checkout.hide` ("Remove from Workspace"); `unhideCheckout` undoes it. Nothing on disk changes. */
	async hideCheckout(node: string, checkoutId: string): Promise<void> {
		await this.#ask(node, "checkout.hide", { checkoutId });
		const entry = this.#entry(node);
		if (entry.checkouts) entry.checkouts = entry.checkouts.filter((item) => item.id !== checkoutId);
		this.#emit();
	}

	async unhideCheckout(node: string, checkoutId: string): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.unhide", { checkoutId });
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `checkout.update`: the node's name for a checkout (null clears it), or its settings, replaced whole. */
	async updateCheckout(node: string, checkoutId: string, change: { name?: string | null; settings?: CheckoutSettings }): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.update", { checkoutId, ...change });
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `worktree.create`: a new branch in a new worktree, and the terminal running the setup script when there is one. */
	async createWorktree(node: string, params: Requests["worktree.create"]): Promise<Results["worktree.create"]> {
		const result = await this.#ask(node, "worktree.create", params);
		this.#upsertCheckout(node, result.checkout);
		if (result.setupTerminal) this.#added(node, result.setupTerminal);
		return result;
	}

	/** `worktree.remove`: a linked worktree, and its branch with `deleteBranch`; `force` stops the terminals in it first. */
	async removeWorktree(node: string, params: Requests["worktree.remove"]): Promise<Results["worktree.remove"]> {
		const result = await this.#ask(node, "worktree.remove", params);
		this.#upsertCheckout(node, result.checkout);
		return result;
	}

	/** A request whose failure its caller shows (a dialog, a notice), not the node's error line. */
	async #ask<K extends RequestType>(node: string, type: K, params: Requests[K]): Promise<Results[K]> {
		const channel = this.channel(node);
		if (!channel) throw new Error("The node is not connected.");
		return channel.request(type, params);
	}

	#setCheckouts(node: string, checkouts: Checkout[], truncated: boolean): void {
		const entry = this.#entry(node);
		entry.checkouts = checkouts;
		entry.checkoutsTruncated = truncated;
		this.#emit();
	}

	/** A checkout a reply answered, in its place in the list (by name, case aside, then path), as the node orders it. */
	#upsertCheckout(node: string, checkout: Checkout): void {
		const entry = this.#entry(node);
		const rest = (entry.checkouts ?? []).filter((item) => item.id !== checkout.id);
		entry.checkouts = [...rest, checkout].sort(compareCheckouts);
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
			entry = {
				link: { kind: "idle" },
				terminals: [],
				agents: [],
				agentThreads: new Map(),
				activeAgentAttachments: new Set(),
				attachingAgents: new Map(),
				agentSyncAttemptedLeaf: new Map(),
				agentConfigSeq: new Map(),
				pendingAgentConfig: new Map(),
				epoch: 0,
				handshakeRetries: 0,
			};
			this.#entries.set(node, entry);
		}
		return entry;
	}

	#markThreadsDetached(entry: NodeEntry): void {
		entry.attachingAgents.clear();
		entry.agentSyncAttemptedLeaf.clear();
		if (entry.agentThreads.size === 0) return;
		let changed = false;
		const nextMap = new Map<string, AgentThreadState>();
		for (const [id, thread] of entry.agentThreads) {
			if (thread.attached) {
				nextMap.set(id, { ...thread, attached: false });
				changed = true;
			} else {
				nextMap.set(id, thread);
			}
		}
		if (changed) entry.agentThreads = nextMap;
	}

	/** Opens channels to pinned nodes that are online and not connected, after transient closes too. */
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
					// Server authoritatively no longer lists this node (revoked/deleted): close any live channel
					// and clear stale runtime state while retaining `entry.pin` in IndexedDB for TOFU safety
					// so a compromised server cannot silently clear a pin by omitting a node.
					if (entry.channel || entry.link.kind !== "idle" || entry.terminals.length > 0 || entry.agents.length > 0 || entry.checkouts) {
						this.#drop(entry, "closed");
						entry.link = { kind: "idle" };
						entry.terminals = [];
						entry.agents = [];
						entry.agentThreads = new Map();
						entry.activeAgentAttachments.clear();
						this.#streamStore.clearNode(id);
						entry.checkouts = undefined;
						entry.checkoutsTruncated = undefined;
						entry.error = undefined;
						entry.errorRequestId = undefined;
					}
				}
			}
			for (const info of socket.nodes) {
				const entry = this.#entry(info.id);
				if (!entry.pin && this.#localTrust && info.publicKey && info.publicKey === this.#localTrust.nodePublicKey) {
					const pin: PinnedNode = {
						node: info.id,
						fingerprint: this.#localTrust.nodeFingerprint,
						publicKey: this.#localTrust.nodePublicKey,
						name: info.name,
						pinnedAt: Date.now(),
					};
					entry.pin = pin;
					void this.#options.store.pin(pin).catch(() => {});
				}
				if (!entry.pin || !info.online) continue;
				const link = entry.link;
				const reconnectedAfterHandshakeTimeout =
					link.kind === "closed" &&
					link.code === "handshake_timeout" &&
					info.connectedAt !== undefined &&
					info.connectedAt !== entry.lastAttemptConnectedAt;
				if (reconnectedAfterHandshakeTimeout) {
					entry.handshakeRetries = 0;
				}
				if (
					link.kind === "idle" ||
					reconnectedAfterHandshakeTimeout ||
					(link.kind === "refused" && TRANSIENT.has(link.code)) ||
					(link.kind === "closed" && TRANSIENT.has(link.code))
				) {
					this.#connect(info.id);
				}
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
		this.#markThreadsDetached(entry);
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
			// A transient close reconnects once the node is back; `#sync` does it now if it already is.
			if (TRANSIENT.has(state.code)) {
				queueMicrotask(() => this.#sync());
			} else if (state.code === "handshake_timeout" && entry.pin && !this.#disposed && entry.handshakeRetries < 2) {
				const attempt = ++entry.handshakeRetries;
				const delayMs = 1_500 * attempt;
				entry.retryTimer = setTimeout(() => {
					entry.retryTimer = undefined;
					if (this.#disposed) return;
					const latest = this.#entries.get(node);
					const online = this.#socket?.nodes.some((item) => item.id === node && item.online);
					if (latest === entry && latest.link.kind === "closed" && latest.link.code === "handshake_timeout" && online) {
						this.#connect(node);
					}
				}, delayMs);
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
		const update = (terminalId: string, change: (info: TerminalInfo) => TerminalInfo): void => {
			const index = entry.terminals.findIndex((item) => item.terminalId === terminalId);
			if (index < 0) return;
			entry.terminals = entry.terminals.map((item, i) => (i === index ? change(item) : item));
			this.#emit();
		};
		switch (event.type) {
			case "term.created":
				this.#added(node, event.terminal);
				return;
			case "term.removed":
				entry.terminals = entry.terminals.filter((item) => item.terminalId !== event.terminalId);
				this.#emit();
				return;
			case "pane.status": {
				const status: PaneView | undefined = event.status ?? undefined;
				update(event.terminalId, (info) => {
					const next = { ...info };
					if (status) next.status = status;
					else delete next.status;
					return next;
				});
				return;
			}
			case "term.title":
				update(event.terminalId, (info) => ({ ...info, title: sanitize(event.title) }));
				return;
			case "term.renamed":
				update(event.terminalId, (info) => {
					const { label: _old, ...rest } = info;
					return cleanTerminal(event.label === null ? rest : { ...rest, label: event.label });
				});
				return;
			case "term.exit":
				update(event.terminalId, (info) => ({ ...info, exited: { code: event.code, signal: event.signal } }));
				return;
			case "term.placed":
				update(event.terminalId, (info) => {
					const { checkoutId: _checkout, worktreePath: _worktree, ...rest } = info;
					return event.checkoutId && event.worktreePath
						? { ...rest, checkoutId: event.checkoutId, worktreePath: event.worktreePath }
						: rest;
				});
				return;
			case "checkouts.changed":
				this.#setCheckouts(node, event.checkouts, event.truncated);
				return;
			case "term.resized":
				update(event.terminalId, (info) => ({ ...info, cols: event.cols, rows: event.rows }));
				return;
			case "agent.created":
			case "agent.status":
				this.#upsertAgent(node, cleanAgent(event.agent));
				return;
			case "agent.removed": {
				entry.agents = entry.agents.filter((item) => item.agentId !== event.agentId);
				entry.activeAgentAttachments.delete(event.agentId);
				entry.attachingAgents.delete(event.agentId);
				if (entry.agentThreads.has(event.agentId)) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.delete(event.agentId);
					entry.agentThreads = nextMap;
				}
				this.#streamStore.deleteAgent(node, event.agentId);
				this.#emit();
				return;
			}
			case "agent.event":
				this.#applyAgentEvent(node, event.agentId, event.event);
				return;
			case "error":
				entry.error = `${event.code}: ${sanitize(event.message)}`;
				entry.errorRequestId = undefined;
				this.#emit();
				return;
			default:
				return;
		}
	}

	/** A new terminal goes first (newest first); the creator sees it twice, from its reply and from `term.created`. */
	#added(node: string, terminal: TerminalInfo): void {
		const entry = this.#entry(node);
		const info = cleanTerminal(terminal);
		const index = entry.terminals.findIndex((item) => item.terminalId === info.terminalId);
		entry.terminals = index < 0 ? [info, ...entry.terminals] : entry.terminals.map((item, i) => (i === index ? info : item));
		this.#emit();
	}

	#maybeCatchUpThread(node: string, agentId: string, expectedLeafId: string | null | undefined): void {
		if (!expectedLeafId) return;
		const entry = this.#entry(node);
		if (!entry.activeAgentAttachments.has(agentId)) return;
		if (!this.channel(node)) return;
		if (entry.attachingAgents.has(agentId)) return;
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

	#applyPendingConfig(entry: NodeEntry, agent: AgentInfo): AgentInfo {
		let merged: AgentInfo | undefined;
		for (const suffix of ["model", "thinking", "serviceTier"] as const) {
			const pending = entry.pendingAgentConfig.get(`${agent.agentId}:${suffix}`);
			if (!pending) continue;
			merged ??= { ...agent };
			if ("provider" in pending.patch && pending.patch.provider !== undefined) merged.provider = sanitize(pending.patch.provider);
			if ("model" in pending.patch && pending.patch.model !== undefined) merged.model = sanitize(pending.patch.model);
			if ("thinking" in pending.patch && pending.patch.thinking !== undefined) merged.thinking = sanitize(pending.patch.thinking);
			if ("serviceTier" in pending.patch && pending.patch.serviceTier !== undefined) merged.serviceTier = pending.patch.serviceTier;
		}
		return merged ?? agent;
	}

	#upsertAgent(node: string, agent: AgentInfo): void {
		const entry = this.#entry(node);
		const effectiveAgent = this.#applyPendingConfig(entry, agent);
		const index = entry.agents.findIndex((item) => item.agentId === effectiveAgent.agentId);
		const prevAgent = index >= 0 ? entry.agents[index] : undefined;
		const existingThread = entry.agentThreads.get(agent.agentId);

		if (prevAgent && agentStructuralEqual(prevAgent, effectiveAgent)) {
			const threadInSync =
				!existingThread ||
				(existingThread.runState === effectiveAgent.runState &&
					existingThread.generation === effectiveAgent.generation &&
					(!effectiveAgent.sessionId || existingThread.sessionId === effectiveAgent.sessionId) &&
					(effectiveAgent.leafId === null || existingThread.leafId === effectiveAgent.leafId));
			if (threadInSync) {
				// Telemetry/contextUsage/updatedAt-only update: isolate into AgentStreamStore (rAF-batched)
				// and keep entry.agents updated for future structural emits without calling root #emit().
				if (
					prevAgent.updatedAt !== effectiveAgent.updatedAt ||
					prevAgent.telemetry !== effectiveAgent.telemetry ||
					prevAgent.contextUsage !== effectiveAgent.contextUsage
				) {
					entry.agents = entry.agents.map((item, i) => (i === index ? effectiveAgent : item));
				}
				this.#streamStore.setTelemetry(node, effectiveAgent.agentId, effectiveAgent.telemetry, effectiveAgent.contextUsage);
				const nextLeafId = effectiveAgent.leafId ?? existingThread?.leafId;
				if (
					effectiveAgent.runState === "idle" &&
					existingThread?.attached &&
					nextLeafId &&
					!hasEntryId(existingThread.entries, nextLeafId)
				) {
					this.#maybeCatchUpThread(node, effectiveAgent.agentId, nextLeafId);
				}
				return;
			}
		}

		entry.agents =
			index < 0 ? [effectiveAgent, ...entry.agents] : entry.agents.map((item, i) => (i === index ? effectiveAgent : item));
		let triggerResyncForRotation = false;
		let catchUpLeafId: string | undefined;
		let notifyStream: (() => void) | null = null;
		if (existingThread) {
			const rotatedSession = Boolean(agent.sessionId && existingThread.sessionId && agent.sessionId !== existingThread.sessionId);
			const nextMap = new Map(entry.agentThreads);
			if (rotatedSession) {
				entry.agentSyncAttemptedLeaf.delete(agent.agentId);
				notifyStream = this.#streamStore.prepareHandoffSync(node, agent.agentId, { clearsStreaming: true, clearsBash: true });
				nextMap.set(agent.agentId, {
					...existingThread,
					generation: agent.generation,
					sessionId: agent.sessionId,
					leafId: agent.leafId ?? null,
					entries: [],
					hasMoreBefore: false,
					resync: false,
					streamingMessages: [],
					bashExecutions: [],
					loadedEntries: {},
					runState: agent.runState,
					...(agent.runState !== "interrupted" ? { hostExit: undefined } : {}),
				});
				triggerResyncForRotation = existingThread.attached && entry.activeAgentAttachments.has(agent.agentId);
			} else {
				const nextLeafId = agent.leafId ?? existingThread.leafId;
				nextMap.set(agent.agentId, {
					...existingThread,
					generation: agent.generation,
					sessionId: agent.sessionId || existingThread.sessionId,
					leafId: nextLeafId,
					runState: agent.runState,
					...(agent.runState !== "interrupted" ? { hostExit: undefined } : {}),
				});
				if (
					agent.runState === "idle" &&
					existingThread.attached &&
					nextLeafId &&
					!hasEntryId(existingThread.entries, nextLeafId)
				) {
					catchUpLeafId = nextLeafId;
				}
			}
			entry.agentThreads = nextMap;
		}
		const notifyTelemetry = this.#streamStore.setTelemetry(
			node,
			effectiveAgent.agentId,
			effectiveAgent.telemetry,
			effectiveAgent.contextUsage,
			{ sync: true },
		);
		this.#emitWithStream([notifyStream ?? notifyTelemetry]);
		if (triggerResyncForRotation && this.channel(node) && !entry.attachingAgents.has(agent.agentId)) {
			void this.attachAgent(node, agent.agentId, { force: true }).catch(() => {});
		} else if (catchUpLeafId) {
			this.#maybeCatchUpThread(node, agent.agentId, catchUpLeafId);
		}
	}

	#applyAgentEvent(node: string, agentId: string, event: AgentEventPayload): void {
		// High-frequency ephemeral stream & descendant telemetry events update ONLY AgentStreamStore
		// (rAF-batched) and never trigger a root NodesSnapshot clone / emit.
		switch (event.type) {
			case "message_update": {
				const messageId = typeof event.messageId === "string" ? event.messageId : "streaming";
				const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
				const kind = typeof event.kind === "string" ? event.kind : "text_delta";
				const delta = typeof event.delta === "string" ? event.delta : "";
				this.#streamStore.appendMessageUpdate(node, agentId, { messageId, contentIndex, kind, delta });
				return;
			}
			case "bash_execution_update": {
				const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
				const command = typeof event.command === "string" ? sanitize(event.command) : undefined;
				const delta = typeof event.delta === "string" ? event.delta : "";
				const stream = event.stream === "stderr" ? "stderr" : "stdout";
				const key = toolCallId ?? command ?? "bash";
				this.#streamStore.appendBashUpdate(node, agentId, {
					id: key,
					...(toolCallId !== undefined ? { toolCallId } : {}),
					...(command !== undefined ? { command } : {}),
					delta,
					stream,
				});
				return;
			}
			case "subagents_telemetry": {
				const payload = asRecord(event.payload);
				if (payload) {
					this.#streamStore.applySubagentsTelemetry(node, agentId, payload);
				}
				return;
			}
			case "council_state":
			case "council_run": {
				const payload = asRecord(event.payload) ?? asRecord(event);
				const councilId =
					typeof event.councilId === "string"
						? sanitize(event.councilId)
						: typeof payload?.councilId === "string"
							? sanitize(payload.councilId)
							: "";
				if (councilId && payload) {
					this.#streamStore.applyCouncil(node, agentId, councilId, payload);
				}
				return;
			}
			case "herder_run": {
				const runId = typeof event.runId === "string" ? sanitize(event.runId) : "";
				const payload = asRecord(event.payload);
				if (runId && payload) {
					this.#streamStore.applyHerderRun(node, agentId, runId, payload);
				}
				return;
			}
			case "processes_state": {
				if (Array.isArray(event.processes)) {
					this.#streamStore.setProcesses(
						node,
						agentId,
						event.processes.filter((p): p is Record<string, unknown> => asRecord(p) !== undefined),
					);
				}
				return;
			}
		}

		const entry = this.#entry(node);
		const agent = entry.agents.find((a) => a.agentId === agentId);
		const existing = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), agent);
		let nextThread: AgentThreadState = existing;
		let notifyStream: (() => void) | null = null;
		let structuralChanged = false;

		const withStreamExtras = (thread: AgentThreadState): AgentThreadState => {
			const extras = this.#streamStore.peekExtras(node, agentId);
			return {
				...thread,
				...(extras.subagentsTelemetry !== undefined ? { subagentsTelemetry: extras.subagentsTelemetry } : {}),
				herderRuns: Object.keys(extras.herderRuns).length > 0 ? extras.herderRuns : thread.herderRuns,
				...(extras.councils !== undefined ? { councils: extras.councils } : {}),
				processes: extras.processes.length > 0 ? extras.processes : thread.processes,
			};
		};

		switch (event.type) {
			case "entry_appended": {
				const rawEntry = asRecord(event.entry);
				if (rawEntry && typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
					const record = rawEntry as SessionEntryRecord;
					const parentId = typeof record.parentId === "string" && record.parentId.length > 0 ? record.parentId : null;
					const hasGap = parentId !== null && !hasEntryId(existing.entries, parentId);
					if (hasGap && existing.attached && entry.activeAgentAttachments.has(agentId) && this.channel(node)) {
						// An intermediate persisted entry was missed before this record (e.g. an older daemon
						// that skipped regular message entries). Preserve the pre-gap `entries` cursor and pull
						// the missing range from disk instead of advancing past the gap.
						nextThread = withStreamExtras({
							...existing,
							leafId: record.id,
							streamingMessages: this.#streamStore.peekStreamingMessages(node, agentId),
							bashExecutions: this.#streamStore.peekBashExecutions(node, agentId),
						});
						entry.agents = entry.agents.map((item) => (item.agentId === agentId ? { ...item, leafId: record.id } : item));
						structuralChanged = true;
						queueMicrotask(() => this.#maybeCatchUpThread(node, agentId, record.id));
						break;
					}
					const role = entryMessageRole(record);
					const clearsStreaming = role === "assistant";
					const clearsBash = role === "assistant" || role === "toolResult" || role === "bashExecution";
					if (clearsStreaming || clearsBash) {
						notifyStream = this.#streamStore.prepareHandoffSync(node, agentId, {
							...(clearsStreaming ? { entryId: record.id } : {}),
							clearsStreaming,
							clearsBash,
						});
					}
					const entries = mergeEntriesById(existing.entries, [record], false);
					entry.agentSyncAttemptedLeaf.delete(agentId);
					nextThread = withStreamExtras({
						...existing,
						entries,
						leafId: record.id,
						streamingMessages: clearsStreaming ? [] : this.#streamStore.peekStreamingMessages(node, agentId),
						bashExecutions: clearsBash ? [] : this.#streamStore.peekBashExecutions(node, agentId),
					});
					entry.agents = entry.agents.map((item) => (item.agentId === agentId ? { ...item, leafId: record.id } : item));
					structuralChanged = true;
				}
				break;
			}
			case "message_end": {
				const rawEntry = asRecord(event.entry);
				let entries = existing.entries;
				let leafId = existing.leafId;
				let appendedEntryId: string | undefined;
				if (rawEntry && typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
					const record = rawEntry as SessionEntryRecord;
					const parentId = typeof record.parentId === "string" && record.parentId.length > 0 ? record.parentId : null;
					const hasGap = parentId !== null && !hasEntryId(entries, parentId);
					if (!hasGap || !existing.attached || !this.channel(node)) {
						entries = mergeEntriesById(entries, [record], false);
						leafId = record.id;
						appendedEntryId = record.id;
					}
				}
				const rawMsg = asRecord(event.message);
				const msgRole = typeof rawMsg?.role === "string" ? rawMsg.role : undefined;
				const clearsStreaming = !msgRole || msgRole === "assistant";
				const clearsBash = clearsStreaming || msgRole === "toolResult" || msgRole === "bashExecution";
				if (clearsStreaming || clearsBash) {
					notifyStream = this.#streamStore.prepareHandoffSync(node, agentId, {
						...(appendedEntryId && clearsStreaming ? { entryId: appendedEntryId } : {}),
						clearsStreaming,
						clearsBash,
					});
				}
				nextThread = withStreamExtras({
					...existing,
					entries,
					leafId,
					streamingMessages: clearsStreaming ? [] : this.#streamStore.peekStreamingMessages(node, agentId),
					bashExecutions: clearsBash ? [] : this.#streamStore.peekBashExecutions(node, agentId),
				});
				structuralChanged = true;
				break;
			}
			case "turn_end":
			case "agent_end":
			case "agent_settled": {
				const rawEntry = asRecord(event.entry);
				let entries = existing.entries;
				let leafId = existing.leafId;
				let assistantEntryId: string | undefined;
				if (rawEntry && typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
					const record = rawEntry as SessionEntryRecord;
					const parentId = typeof record.parentId === "string" && record.parentId.length > 0 ? record.parentId : null;
					const hasGap = parentId !== null && !hasEntryId(entries, parentId);
					if (!hasGap || !existing.attached || !this.channel(node)) {
						entries = mergeEntriesById(entries, [record], false);
						leafId = record.id;
						if (entryMessageRole(record) === "assistant") assistantEntryId = record.id;
					}
				}
				notifyStream = this.#streamStore.prepareHandoffSync(node, agentId, {
					...(assistantEntryId ? { entryId: assistantEntryId } : {}),
					clearsStreaming: true,
					clearsBash: true,
				});
				const notices =
					event.aborted === true
						? [
								...existing.notices,
								{ id: `abort-${Date.now()}-${existing.notices.length}`, tone: "info" as const, message: "Turn aborted" },
							]
						: existing.notices;
				nextThread = withStreamExtras({
					...existing,
					entries,
					leafId,
					streamingMessages: [],
					bashExecutions: [],
					notices,
				});
				structuralChanged = true;
				const expectedLeaf = leafId ?? agent?.leafId;
				if (expectedLeaf && !hasEntryId(entries, expectedLeaf)) {
					queueMicrotask(() => this.#maybeCatchUpThread(node, agentId, expectedLeaf));
				}
				break;
			}
			case "host_exit": {
				// RFC-004 §3.3: worker exited unexpectedly -> mark interrupted, invalidate all pendingRequests, never auto-replay.
				const code = typeof event.code === "number" ? event.code : null;
				const signal = typeof event.signal === "string" ? sanitize(event.signal) : null;
				const lostRun = event.lostRun === true;
				notifyStream = this.#streamStore.prepareHandoffSync(node, agentId, { clearsStreaming: true, clearsBash: true });
				nextThread = withStreamExtras({
					...existing,
					runState: "interrupted",
					streamingMessages: [],
					bashExecutions: [],
					hostExit: { code, signal, lostRun },
				});
				entry.agents = entry.agents.map((item) =>
					item.agentId === agentId
						? {
								...item,
								runState: "interrupted",
								pendingRequests: [],
								exited: { code, signal },
							}
						: item,
				);
				structuralChanged = true;
				break;
			}
			case "extension_ui_request": {
				const parsed = parsePendingAgentUIRequest(event.request ?? event);
				if (parsed) {
					entry.agents = entry.agents.map((item) => {
						if (item.agentId !== agentId) return item;
						const rest = item.pendingRequests.filter((req) => req.id !== parsed.id);
						return { ...item, runState: "waiting_approval", pendingRequests: [...rest, parsed] };
					});
					nextThread = withStreamExtras({
						...existing,
						runState: "waiting_approval",
						streamingMessages: this.#streamStore.peekStreamingMessages(node, agentId),
						bashExecutions: this.#streamStore.peekBashExecutions(node, agentId),
					});
					structuralChanged = true;
				}
				break;
			}
			case "extension_ui_resolved": {
				const reqId = typeof event.requestId === "string" ? event.requestId : typeof event.id === "string" ? event.id : undefined;
				if (reqId) {
					entry.agents = entry.agents.map((item) =>
						item.agentId === agentId && item.pendingRequests.some((req) => req.id === reqId)
							? { ...item, pendingRequests: item.pendingRequests.filter((req) => req.id !== reqId) }
							: item,
					);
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
					streamingMessages: this.#streamStore.peekStreamingMessages(node, agentId),
					bashExecutions: this.#streamStore.peekBashExecutions(node, agentId),
					notices: [
						...existing.notices,
						{ id: `err-${Date.now()}-${existing.notices.length}`, tone: "error", title: "Agent error", message },
					],
				});
				structuralChanged = true;
				break;
			}
			default:
				return;
		}

		if (!structuralChanged && !notifyStream) return;
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, nextThread);
		entry.agentThreads = nextMap;
		this.#emitWithStream([notifyStream]);
	}

	#rebuildSnapshot(): void {
		const authoritative = this.#socket?.status === "open" && this.#socket.nodesReceived;
		const online = new Map((this.#socket?.nodes ?? []).map((info) => [info.id, info]));
		// Before the server's authoritative node list arrives (connecting/offline), keep pinned nodes
		// visible as offline placeholders; once the server sends its full enrolled list (which includes
		// both online and offline nodes), never resurrect revoked nodes as ghost entries in the sidebar.
		if (!authoritative) {
			for (const [id, entry] of this.#entries) {
				if (!online.has(id) && entry.pin) online.set(id, { id, name: entry.pin.name, online: false });
			}
		}
		this.#snapshot = {
			status: this.#status,
			...(this.#failure ? { failure: this.#failure } : {}),
			...(this.#fatalClose ? { fatalClose: this.#fatalClose } : {}),
			...(this.#identity ? { fingerprint: this.#identity.fingerprint, spki: toBase64Url(this.#identity.spki) } : {}),
			nodes: [...online.values()].map((info) => {
				const entry = this.#entry(info.id);
				return {
					info: { ...info, name: sanitize(info.name), ...(info.host ? { host: sanitize(info.host) } : {}) },
					...(entry.pin ? { pin: entry.pin } : {}),
					link: entry.link,
					terminals: entry.terminals,
					listed: entry.link.kind === "ready" && entry.listedBy !== undefined && entry.listedBy === entry.channel,
					agents: entry.agents,
					agentsListed: entry.link.kind === "ready" && entry.agentsListedBy !== undefined && entry.agentsListedBy === entry.channel,
					agentThreads: entry.agentThreads,
					...(entry.checkouts ? { checkouts: entry.checkouts, checkoutsTruncated: Boolean(entry.checkoutsTruncated) } : {}),
					...(entry.error ? { error: entry.error } : {}),
					...(entry.errorRequestId ? { errorRequestId: entry.errorRequestId } : {}),
					epoch: entry.epoch,
				};
			}),
		};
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
		for (const notify of streamNotifiers) {
			notify?.();
		}
		this.#notifyListeners();
	}
}

/** The node's order of checkouts: by name, case aside, then by path. */
export function compareCheckouts(a: Checkout, b: Checkout): number {
	const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
	return byName || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/**
 * The bridge's status while its socket is open. A closed bridge's last status stays for its session (NODE.md, "Pane
 * status"), but its activities and model died with that pi.
 */
export function liveBridge(status: PaneView | undefined): BridgeStatus | undefined {
	return status?.bridgeConnected ? status.bridge : undefined;
}

/** A pane's name: the user's name for it, else its pi session's name, else its terminal title, else its program, else "Shell". */
export function paneLabel(terminal: TerminalInfo): string {
	return terminal.label || sanitize(terminal.status?.bridge?.session?.name) || terminal.title || terminal.argv[0] || "Shell";
}

/** A managed `AgentSession`'s display label. */
export function agentLabel(agent: AgentInfo): string {
	const name = sanitize(agent.name).trim();
	if (name) return name;
	const cwd = sanitize(agent.cwd);
	const folder = cwd.slice(cwd.lastIndexOf("/") + 1);
	return folder || sanitize(agent.model) || agent.agentId;
}

/** `path` with the node's home directory as `~`. */
export function homePath(path: string, home: string | undefined): string {
	if (!home || home === "/") return path;
	if (path === home) return "~";
	return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export interface PaneSessionView {
	name?: string;
	cwd: string;
	model?: string;
	/** The bridge that reported this session has closed: the session is the last one it saw. */
	disconnected: boolean;
}

/**
 * Where the pane is now, for paths relative to it: pi's session cwd while its bridge is connected, else the shell's
 * directory from `term.cwd` (a `cd` changes it), else, from a daemon without `term.cwd`, where the terminal started.
 */
export async function paneCwd(request: NodeChannel["request"], terminal: TerminalInfo): Promise<string> {
	const started = paneSession(terminal).cwd;
	if (terminal.status?.bridgeConnected && terminal.status.bridge?.session) return started;
	if (terminal.exited) return started;
	try {
		const { cwd } = await request("term.cwd", { terminalId: terminal.terminalId });
		return cwd.startsWith("/") ? cwd : started;
	} catch {
		return started;
	}
}

/** What a pane's header shows of its pi session, cleaned for display; the terminal's cwd without a bridge. */
export function paneSession(terminal: TerminalInfo): PaneSessionView {
	const status = terminal.status;
	const session = status?.bridge?.session;
	const name = sanitize(session?.name);
	const model = sanitize(liveBridge(status)?.model);
	return {
		...(name ? { name } : {}),
		cwd: (session && sanitize(session.cwd)) || terminal.cwd,
		...(model ? { model } : {}),
		disconnected: Boolean(status?.bridge && !status.bridgeConnected && !terminal.exited),
	};
}
