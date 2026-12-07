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
	type AgentImage,
	type AgentInfo,
	type AgentKind,
	type AgentModelProviderCatalog,
	type AgentPrewarmStatus,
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
import { FileListCache, loadFilePathsSWR, sharedFileListCache } from "./file-list-cache";
import { NodeFiles } from "./files";
import { clientIdentity, webCryptoAvailable, type KeyStore, type PinnedNode } from "./identity";
import { latestSwarmBoardFromEntries } from "./workspace/swarm-board";
import {
	agentLane,
	buildResolvedApprovalRecord,
	checkoutLane,
	EMPTY_AGENT_MUTATION_META,
	extractApprovalResolutionRequestId,
	hasSelfdriveMode,
	OptimisticLedger,
	parseSelfdrivePromptIntent,
	projectAgents,
	projectCheckouts,
	projectTerminals,
	settleApprovalRecord,
	settleApprovalRecordNotFound,
	stopTaskTargetKey,
	termLane,
	type AgentMutationMeta,
	type AgentRollbackInfo,
	type ApprovalOutcomeTone,
	type OptimisticMutation,
	type ResolvedApprovalRecord,
} from "./optimistic-ledger";
import {
	BUILTIN_AGENT_SLASH_COMMANDS,
	BUILTIN_CONVERSATION_SLASH_COMMANDS,
	builtinSlashCommands,
	LearnedSlashCommandsStore,
	resolveSlashCommands,
	sanitizeSlashCommands,
	slashCommandsEqual,
	type SlashStorageLike,
} from "./slash-commands";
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
	BUILTIN_AGENT_SLASH_COMMANDS,
	BUILTIN_CONVERSATION_SLASH_COMMANDS,
	builtinSlashCommands,
	EMPTY_AGENT_MUTATION_META,
	EMPTY_AGENT_STREAM_SNAPSHOT,
	FileListCache,
	loadFilePathsSWR,
	OptimisticLedger,
	resolveSlashCommands,
	sharedFileListCache,
	stopTaskTargetKey,
	type AgentMutationMeta,
	type AgentPrewarmStatus,
	type AgentRollbackInfo,
	type AgentStreamSnapshot,
	type ApprovalOutcomeTone,
	type OptimisticMutation,
	type ResolvedApprovalRecord,
	type StreamingBashState,
	type StreamingMessageState,
};

/** Grace period before sending wire `agent.detach` after tab switch so rapid A <-> B <-> C switching is 0 RTT. */
export const DETACH_GRACE_MS = 15_000;
/** Maximum concurrent warm attachments per node before evicting the oldest grace-pending attachment. */
export const MAX_WARM_ATTACHMENTS = 6;
/** Bounded LRU count of warm hydrated `AgentThreadState` entries retained per node. */
export const MAX_WARM_THREADS = 24;
/** Approximate memory budget (~32 MiB) per node for warm threads, shedding `loadedEntries` blobs first. */
export const MAX_WARM_THREAD_BUDGET_BYTES = 32 * 1024 * 1024;
/** Silent typing debounce before sending `agent.prewarm` for a hibernated agent (Locked Decision #1). */
export const PREWARM_DEBOUNCE_MS = 500;
/** Normal per-agent cooldown after `agent.prewarm` so repeated edits never spam the daemon. */
export const PREWARM_COOLDOWN_MS = 30_000;
/** Extended per-agent cooldown when `agent.prewarm` returns `"skipped_headroom"`. */
export const PREWARM_HEADROOM_COOLDOWN_MS = 60_000;

export type AgentThreadHydrationState = "unloaded" | "loading" | "hydrated";
export type SpeculativePhase = "creating_worktree" | "spawning" | "attaching" | "hydrating" | "queued";

export const SPECULATIVE_AGENT_PREFIX = "pending:";

export function isSpeculativeAgentId(agentId: string | undefined): boolean {
	return typeof agentId === "string" && agentId.startsWith(SPECULATIVE_AGENT_PREFIX);
}

export function speculativeAgentId(nonce: string): string {
	return `${SPECULATIVE_AGENT_PREFIX}${nonce}`;
}

export interface OptimisticUserPrompt {
	id: string;
	agentId: string;
	text: string;
	imageCount: number;
	/** ID of the last entry present at submit time (`null` when transcript was empty). Immune to `loadMore` prepends. */
	baselineLastEntryId: string | null;
	/** Legacy fallback when a test constructs a prompt with entry count only. */
	baselineEntryCount?: number;
	waking: boolean;
	settled: boolean;
}

export interface BeginSpeculativeThreadParams {
	/** Optional deterministic client nonce linking `pending:<nonce>` across `agent.created` and `agent.spawn` replies. */
	nonce?: string;
	kind?: AgentKind;
	cwd: string;
	name?: string;
	checkoutId?: string;
	worktreePath?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	serviceTier?: ServiceTier;
	selfdrive?: boolean;
	conversationTools?: ConversationTools;
	/** First user prompt captured at t=0ms into store-owned `optimisticPrompts`. */
	message?: string;
	images?: readonly AgentImage[];
	/** Initial speculative lifecycle phase (defaults to `"spawning"`). */
	phase?: SpeculativePhase;
	/** Hold post-promotion follow-up commands in a FIFO queue until `releaseSpeculativeQueue` is called (defaults to `true` when `message` or `selfdrive` is set). */
	holdBootstrapQueue?: boolean;
}

export interface BeginSpeculativeThreadResult {
	nonce: string;
	pendingId: string;
	agent: AgentInfo;
	thread: AgentThreadState;
	initialPromptId?: string;
}

export interface CommandAgentOptions {
	/** Reuse an existing store-owned `OptimisticUserPrompt.id` (e.g. initial speculative prompt) instead of appending a duplicate. */
	optimisticPromptId?: string;
	/** Skip creating a store-owned optimistic user bubble (e.g. internal commands). */
	skipOptimistic?: boolean;
	/** Send immediately during speculative bootstrap (e.g. `/selfdrive` and initial prompt) ahead of queued follow-ups. */
	bypassBootstrapQueue?: boolean;
}

export interface SpawnSpeculativeOptions {
	/** Client nonce registered via `beginSpeculativeThread` so the spawn reply promotes `pending:<nonce>` atomically. */
	speculativeNonce?: string;
}

export interface SpawnAgentDetailedResult {
	agent: AgentInfo;
	clientNonce?: string;
	attached: boolean;
	promptAccepted: boolean;
	availableCommands?: AgentSlashCommand[];
}

export type SpeculativePromotedListener = (
	node: string,
	pendingId: string,
	realAgent: AgentInfo,
	nonce: string,
) => void;

const CONVERSATION_TOOL_KEYS = ["memory", "web", "browser", "mcp"] as const;
const DEFAULT_CONVERSATION_TOOLS: ConversationTools = {
	memory: false,
	web: false,
	browser: false,
	mcp: false,
};
const FS_MUTATING_TOOLS: ReadonlySet<string> = new Set(["write", "edit", "bash", "write_file", "edit_file", "multi_edit", "apply_patch"]);
const EMPTY_CAPABILITIES: ReadonlySet<string> = new Set();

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
	/** Suppresses empty-state flash while an uncached `agent.attach` is in flight. */
	hydrationState?: AgentThreadHydrationState;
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
	swarmBoard?: Record<string, unknown>;
	processes: Record<string, unknown>[];
	loadedEntries: Record<string, string>;
	notices: AgentNoticeItem[];
	availableCommands?: AgentSlashCommand[];
	/** Last non-empty authoritative slash command list observed for this thread. */
	lastKnownCommands?: AgentSlashCommand[];
	/** Persistent compact settled/in-flight approval records for this thread (Locked Decision #2). */
	resolvedApprovals?: readonly ResolvedApprovalRecord[];
	/** Store-owned optimistic user prompt bubbles (survive tab switches and cold wakes). */
	optimisticPrompts?: readonly OptimisticUserPrompt[];
	/** Active speculative lifecycle stage while spawning/attaching/hydrating a new thread. */
	speculativePhase?: SpeculativePhase;
	/** Stable client nonce preserved from `pending:<nonce>` onto the promoted thread for 0-unmount handoff. */
	speculativeNonce?: string;
	/** True while an atomic `/new`, `/fork`, or `navigate_tree` session swap is fetching fresh entries. */
	rotating?: boolean;
	/** True while a manual `compact` command is in flight. */
	compacting?: boolean;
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
	/** Per-agent optimistic mutation metadata projected from the unified `OptimisticLedger`. */
	agentMutationMeta?: ReadonlyMap<string, AgentMutationMeta>;
	/** Tier 1 learned slash commands per agent kind on this node. */
	learnedCommands?: {
		readonly agent?: readonly AgentSlashCommand[];
		readonly conversation?: readonly AgentSlashCommand[];
	};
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
	/** Capabilities advertised by the connected daemon (`welcome.capabilities`), when ready. */
	capabilities?: ReadonlySet<string>;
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
	/** Optional storage override for Tier 1 learned slash commands (defaults to `localStorage`). */
	slashCommandStorage?: SlashStorageLike;
}

interface CoalescedWaiter<T> {
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

interface ToolsCoalescerState {
	inFlight: boolean;
	dirty: boolean;
	pendingWaiters: CoalescedWaiter<AgentInfo>[];
}

interface ArchiveCoalescerState {
	inFlight: boolean;
	dirty: boolean;
	includePinned: boolean;
	pendingWaiters: CoalescedWaiter<AgentInfo>[];
}

interface QueuedSpeculativeCommand {
	command: AgentCommand;
	optPromptId?: string;
	resolve: (response: AgentCommandResponse) => void;
	reject: (error: unknown) => void;
}

interface SpeculativeThreadRecord {
	nonce: string;
	pendingId: string;
	agent: AgentInfo;
	phase: SpeculativePhase;
	createdAt: number;
	cancelled: boolean;
	holdBootstrapQueue: boolean;
	initialPromptId?: string;
	queuedCommands: QueuedSpeculativeCommand[];
}

interface NodeEntry {
	pin?: PinnedNode;
	link: NodeLink;
	channel?: NodeChannel;
	/** The ready channel's file layer, made on first use. */
	files?: NodeFiles;
	/** Authoritative server-confirmed terminals. */
	rawTerminals: TerminalInfo[];
	/** Projected terminals (`rawTerminals` + `OptimisticLedger`). */
	terminals: TerminalInfo[];
	/** The channel whose `term.list` answered last. */
	listedBy?: NodeChannel;
	/** Authoritative server-confirmed agents (NEVER holds unconfirmed optimistic overlays). */
	rawAgents: AgentInfo[];
	/** Projected agents (`rawAgents` + `OptimisticLedger` + `resolvedApprovals`). */
	agents: AgentInfo[];
	/** Per-agent mutation metadata derived from `OptimisticLedger`. */
	agentMutationMeta: ReadonlyMap<string, AgentMutationMeta>;
	/** The channel whose `agent.list` answered last. */
	agentsListedBy?: NodeChannel;
	/** Unified optimistic mutation ledger for this node. */
	ledger: OptimisticLedger;
	/** Bounded LRU warm threads (`MAX_WARM_THREADS = 24`). */
	agentThreads: Map<string, AgentThreadState>;
	/** Insertion-ordered LRU tracker of `agentId`s in `agentThreads` (oldest first). */
	threadLru: Set<string>;
	/** Agents currently attached on the wire (foreground + grace-warm). */
	activeAgentAttachments: Set<string>;
	/** Grace-delayed detach timers (`DETACH_GRACE_MS = 15_000`, oldest scheduled first). */
	graceDetachTimers: Map<string, { timer: ReturnType<typeof setTimeout>; scheduledAt: number }>;
	attachingAgents: Map<string, { channel: NodeChannel; promise: Promise<Results["agent.attach"]> }>;
	prefetchingAgents: Map<string, { channel: NodeChannel; promise: Promise<Results["agent.attach"] | undefined> }>;
	agentSyncAttemptedLeaf: Map<string, string>;
	toolsCoalescers: Map<string, ToolsCoalescerState>;
	archiveCoalescers: Map<string, ArchiveCoalescerState>;
	inFlightCompact: Map<string, Promise<AgentCommandResponse>>;
	inFlightAbort: Map<string, Promise<AgentCommandResponse>>;
	inFlightStopTask: Map<string, Promise<AgentStopTaskResult>>;
	/** Active speculative `pending:<nonce>` threads (kept separate from authoritative `rawAgents`). */
	speculativeByPendingId: Map<string, SpeculativeThreadRecord>;
	/** Lookup `nonce -> pending:<nonce>` for in-flight speculative threads. */
	pendingByNonce: Map<string, string>;
	/** Lookup `nonce -> realAgentId` once promoted (ensures idempotent zero-duplicate promotion). */
	promotedByNonce: Map<string, string>;
	/** Initial speculative prompt ID per `nonce` so `fast_spawn` `promptAccepted` settles only the initial prompt, never queued follow-ups. */
	initialPromptByNonce: Map<string, string>;
	/** Alias `pending:<nonce> -> realAgentId` for transparent post-promotion forwarding. */
	speculativeAliases: Map<string, string>;
	/** Nonces cancelled mid-spawn (tab closed) so late-resolving spawns stop cleanly. */
	cancelledNonces: Set<string>;
	/** Promoted `realAgentId`s still awaiting initial bootstrap (`/selfdrive` + initial prompt) before queued follow-ups flush. */
	bootstrapPendingAgents: Set<string>;
	/** FIFO follow-up commands held per promoted `realAgentId` until `releaseSpeculativeQueue` runs. */
	bootstrapQueues: Map<string, QueuedSpeculativeCommand[]>;
	/** In-flight `agent.prewarm` requests per `agentId` (max 1 concurrent per agent). */
	prewarmInFlight: Set<string>;
	/** Per-agent epoch ms until which subsequent `agent.prewarm` attempts are suppressed. */
	prewarmCooldownUntil: Map<string, number>;
	/** Cached `ReadonlySet<string>` derived from the active `welcome.capabilities` array. */
	cachedCapabilities?: { source: readonly string[]; set: ReadonlySet<string> };
	/** Authoritative server-confirmed checkouts. */
	rawCheckouts?: Checkout[];
	/** Projected checkouts (`rawCheckouts` + `OptimisticLedger`). */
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
		hydrationState: "unloaded",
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
		resolvedApprovals: [],
		optimisticPrompts: [],
		rotating: false,
		compacting: false,
	};
}

function normalizeSpeculativePath(path: string | undefined): string {
	if (!path) return "";
	return path.length > 1 ? path.replace(/\/+$/, "") : path;
}

function extractUserTextFromMessageContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const item = asRecord(block);
		if (item?.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		}
	}
	return parts.join("");
}

/**
 * Reconciles pending optimistic user prompt bubbles against persisted `SessionEntry` records.
 * Returns unmatched prompts plus `{ entryId, promptId }` pairs so `handoffKeys` preserves DOM identity
 * and prevents `pika-bubble-morph` from replaying on `entry_appended`.
 */
export function reconcileOptimisticPromptsWithEntries(
	prompts: readonly OptimisticUserPrompt[],
	agentId: string | undefined,
	entries: readonly AgentAttachEntry[],
): {
	remaining: OptimisticUserPrompt[];
	matched: Array<{ entryId: string; promptId: string }>;
} {
	if (!agentId || prompts.length === 0) return { remaining: [], matched: [] };
	const forAgent = prompts.filter((p) => p.agentId === agentId);
	if (forAgent.length === 0) return { remaining: [], matched: [] };

	const entryIndexById = new Map<string, number>();
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry) entryIndexById.set(entry.id, i);
	}

	const startIndexOf = (prompt: OptimisticUserPrompt): number => {
		if (prompt.baselineLastEntryId !== null) {
			const anchorIdx = entryIndexById.get(prompt.baselineLastEntryId);
			if (anchorIdx !== undefined) return anchorIdx + 1;
			return 0;
		}
		if (prompt.baselineEntryCount !== undefined && entries.length >= prompt.baselineEntryCount) {
			return prompt.baselineEntryCount;
		}
		return 0;
	};

	const startIndices = forAgent.map(startIndexOf);
	const minStart = Math.min(...startIndices);
	const newUserEntries: Array<{ idx: number; entryId: string; text: string }> = [];
	const newAssistantIndices: number[] = [];

	for (let i = minStart; i < entries.length; i++) {
		const entry = entries[i];
		if (!entry || ("oversized" in entry && entry.oversized === true)) continue;
		const rec = entry as SessionEntryRecord;
		const msg = asRecord(rec.message);
		if (msg?.role === "user") {
			newUserEntries.push({
				idx: i,
				entryId: rec.id,
				text: extractUserTextFromMessageContent(msg.content).trim(),
			});
		} else if (msg?.role === "assistant") {
			newAssistantIndices.push(i);
		}
	}

	const consumed = new Array<boolean>(newUserEntries.length).fill(false);
	const remaining: OptimisticUserPrompt[] = [];
	const matched: Array<{ entryId: string; promptId: string }> = [];
	let maxMatchedIdx = -1;
	let maxMatchedEntryId: string | null = null;

	for (let pIdx = 0; pIdx < forAgent.length; pIdx++) {
		const p = forAgent[pIdx]!;
		const minIdx = Math.max(startIndices[pIdx]!, maxMatchedIdx + 1);
		const target = p.text.trim();
		const exactIdx = newUserEntries.findIndex(
			(item, pos) => !consumed[pos] && item.idx >= minIdx && item.text === target,
		);
		if (exactIdx >= 0) {
			consumed[exactIdx] = true;
			const matchedItem = newUserEntries[exactIdx]!;
			matched.push({ entryId: matchedItem.entryId, promptId: p.id });
			if (matchedItem.idx > maxMatchedIdx) {
				maxMatchedIdx = matchedItem.idx;
				maxMatchedEntryId = matchedItem.entryId;
			}
			continue;
		}
		if (p.settled) {
			const fallbackUserIdx = newUserEntries.findIndex((item, pos) => !consumed[pos] && item.idx >= minIdx);
			if (fallbackUserIdx >= 0) {
				consumed[fallbackUserIdx] = true;
				const matchedItem = newUserEntries[fallbackUserIdx]!;
				matched.push({ entryId: matchedItem.entryId, promptId: p.id });
				if (matchedItem.idx > maxMatchedIdx) {
					maxMatchedIdx = matchedItem.idx;
					maxMatchedEntryId = matchedItem.entryId;
				}
				continue;
			}
			if (newAssistantIndices.some((idx) => idx >= minIdx)) {
				continue;
			}
		}
		if (maxMatchedEntryId !== null && startIndices[pIdx]! <= maxMatchedIdx) {
			remaining.push({ ...p, baselineLastEntryId: maxMatchedEntryId });
		} else {
			remaining.push(p);
		}
	}

	return { remaining, matched };
}

function estimateValueBytes(value: unknown, depth = 0): number {
	if (value === null || value === undefined) return 8;
	if (typeof value === "string") return value.length * 2 + 16;
	if (typeof value === "number" || typeof value === "boolean") return 16;
	if (depth >= 5) return 64;
	if (Array.isArray(value)) {
		let total = 32;
		const limit = Math.min(value.length, 64);
		for (let i = 0; i < limit; i++) total += estimateValueBytes(value[i], depth + 1);
		if (value.length > limit) total += (value.length - limit) * 64;
		return total;
	}
	if (typeof value === "object") {
		let total = 48;
		for (const v of Object.values(value as Record<string, unknown>)) {
			total += estimateValueBytes(v, depth + 1);
		}
		return total;
	}
	return 16;
}

function estimateLoadedEntriesBytes(loadedEntries: Record<string, string>): number {
	let bytes = 0;
	for (const text of Object.values(loadedEntries)) {
		bytes += text.length * 2 + 32;
	}
	return bytes;
}

function estimateThreadBytes(thread: AgentThreadState): number {
	let bytes = estimateLoadedEntriesBytes(thread.loadedEntries);
	for (const entry of thread.entries) {
		bytes += estimateValueBytes(entry);
	}
	return bytes;
}

function extractAvailableCommands(payload: unknown): AgentSlashCommand[] | undefined {
	const rec = asRecord(payload);
	if (!rec || !Array.isArray(rec.availableCommands)) return undefined;
	return sanitizeSlashCommands(rec.availableCommands);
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

function cleanSessionInfoName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = sanitize(raw).replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
	return cleaned || undefined;
}

function latestSessionInfoName(entries: readonly AgentAttachEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const item = asRecord(entries[i]);
		if (item?.type === "session_info") {
			return cleanSessionInfoName(item.name);
		}
	}
	return undefined;
}

function withAgentSessionName(agent: AgentInfo, nextName: string | undefined): AgentInfo {
	if (nextName === agent.name) return agent;
	if (nextName) return { ...agent, name: nextName };
	const { name: _dropped, ...rest } = agent;
	return rest;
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

/** True iff `view` is connected and advertises `capability` in `welcome.capabilities`. */
export function nodeHasCapability(view: Pick<NodeView, "link"> | undefined, capability: string): boolean {
	return view?.link.kind === "ready" && view.link.welcome.capabilities.includes(capability);
}

/** True iff `view` is connected and advertises `"conversation"` in `welcome.capabilities` (`RFC-008`). */
export function nodeSupportsConversation(view: Pick<NodeView, "link"> | undefined): boolean {
	return nodeHasCapability(view, "conversation");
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

	constructor(options: NodesClientOptions) {
		this.#options = options;
		this.#learnedCommands = new LearnedSlashCommandsStore({
			...(options.slashCommandStorage ? { storage: options.slashCommandStorage } : {}),
		});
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
			this.#clearAllGraceTimers(entry);
			for (const rec of entry.speculativeByPendingId.values()) {
				for (const q of rec.queuedCommands.splice(0)) {
					q.reject(new ChannelClosed("closed"));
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

	/** Returns per-agent optimistic mutation metadata from the unified `OptimisticLedger` (or `EMPTY_AGENT_MUTATION_META`). */
	getAgentMutationMeta(node: string, agentId: string): AgentMutationMeta {
		const entry = this.#entries.get(node);
		return entry?.agentMutationMeta.get(agentId) ?? EMPTY_AGENT_MUTATION_META;
	}

	/** Returns the Tier 1 learned slash commands cached for `(node, kind)` (empty array if none learned yet). */
	learnedCommands(node: string, kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
		return this.#learnedCommands.get(node, kind);
	}

	/**
	 * Resolves effective slash commands across all 3 tiers:
	 * live `thread.availableCommands` -> Tier 1 per-`(node, kind)` learned cache -> Tier 0 static built-ins.
	 */
	resolveCommands(node: string, agentId: string | undefined, kind: AgentKind = "agent"): readonly AgentSlashCommand[] {
		const entry = this.#entries.get(node);
		const thread = agentId ? entry?.agentThreads.get(agentId) : undefined;
		const live = thread?.availableCommands ?? thread?.lastKnownCommands;
		const resolvedKind: AgentKind =
			agentId && entry?.agents.find((a) => a.agentId === agentId)?.kind === "conversation" ? "conversation" : kind;
		return resolveSlashCommands(resolvedKind, live, this.#learnedCommands.get(node, resolvedKind));
	}

	/** Starts a seq-guarded optimistic agent name overlay for HTTP session renames (`PATCH /api/v1/sessions/:id`). */
	beginOptimisticAgentName(
		node: string,
		agentId: string,
		name: string | null,
	): { commit: (confirmedName?: string | null) => void; rollback: (errorMessage?: string) => void } {
		const entry = this.#entry(node);
		const lane = agentLane(agentId, "name");
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "agent",
			entityId: agentId,
			patch: { kind: "name", name },
		});
		this.#reprojectAgents(entry);
		this.#emit();
		return {
			commit: (confirmedName) => {
				const finalName = confirmedName !== undefined ? confirmedName : name;
				const idx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
				if (entry.ledger.markConfirmed(lane, mutation.seq) && idx >= 0) {
					const raw = entry.rawAgents[idx]!;
					const cleaned = finalName ? sanitize(finalName).trim() : "";
					const nextRaw = { ...raw };
					if (cleaned) nextRaw.name = cleaned;
					else delete nextRaw.name;
					entry.rawAgents = entry.rawAgents.map((item, i) => (i === idx ? nextRaw : item));
				}
				entry.ledger.confirm(lane, mutation.seq);
				this.#reprojectAgents(entry);
				this.#emit();
			},
			rollback: (errorMessage) => {
				if (entry.ledger.rollback(lane, mutation.seq, errorMessage)) {
					this.#reprojectAgents(entry);
					this.#emit();
				}
			},
		};
	}

	/** Starts a seq-guarded optimistic `workspaceId` overlay for HTTP workspace moves. */
	beginOptimisticAgentWorkspace(
		node: string,
		agentId: string,
		workspaceId: string | null,
	): { commit: () => void; rollback: (errorMessage?: string) => void } {
		const entry = this.#entry(node);
		const lane = agentLane(agentId, "workspaceId");
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "agent",
			entityId: agentId,
			patch: { kind: "workspaceId", workspaceId },
		});
		this.#reprojectAgents(entry);
		this.#emit();
		return {
			commit: () => {
				const idx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
				if (entry.ledger.markConfirmed(lane, mutation.seq) && idx >= 0) {
					const raw = entry.rawAgents[idx]!;
					if (raw.kind !== "conversation") {
						const { workspaceId: _old, ...rest } = raw;
						const nextRaw = workspaceId ? { ...rest, workspaceId } : rest;
						entry.rawAgents = entry.rawAgents.map((item, i) => (i === idx ? nextRaw : item));
					}
				}
				entry.ledger.confirm(lane, mutation.seq);
				this.#reprojectAgents(entry);
				this.#emit();
			},
			rollback: (errorMessage) => {
				if (entry.ledger.rollback(lane, mutation.seq, errorMessage)) {
					this.#reprojectAgents(entry);
					this.#emit();
				}
			},
		};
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

	/**
	 * Invoked synchronously whenever a speculative `pending:<nonce>` thread promotes to a real `agentId`
	 * (whether triggered first by `agent.created` or by the `agent.spawn` / `conversation.spawn` reply),
	 * allowing workspace tab stores to re-key in the same React commit with zero unmount.
	 */
	onSpeculativePromoted(listener: SpeculativePromotedListener): () => void {
		this.#speculativePromotedListeners.add(listener);
		return () => this.#speculativePromotedListeners.delete(listener);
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

	/** `term.rename`: the name every client shows for the terminal; null clears it (0ms optimistic + rollback). */
	async renameTerminal(node: string, terminalId: string, label: string | null): Promise<void> {
		const entry = this.#entry(node);
		const lane = termLane(terminalId, "label");
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "terminal",
			entityId: terminalId,
			patch: { kind: "termLabel", label },
		});
		this.#reprojectTerminals(entry);
		this.#emit();
		try {
			const { terminal } = await this.#request(node, (channel) => channel.request("term.rename", { terminalId, label }));
			entry.ledger.confirm(lane, mutation.seq);
			this.#added(node, terminal);
		} catch (error) {
			if (entry.ledger.rollback(lane, mutation.seq)) {
				this.#reprojectTerminals(entry);
				this.#emit();
			}
			throw error;
		}
	}

	/** What the node's daemon offers (`welcome.capabilities`); empty while it is not connected. */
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

	/** True iff `node` is connected and advertises `capability` in `welcome.capabilities`. */
	hasCapability(node: string, capability: string): boolean {
		const link = this.#entries.get(node)?.link;
		return link?.kind === "ready" && link.welcome.capabilities.includes(capability);
	}

	/** RFC-008: true iff `node` is connected and advertises `"conversation"` in `welcome.capabilities`. */
	supportsConversation(node: string): boolean {
		return this.hasCapability(node, "conversation");
	}

	/** The one `term.list` per channel; events keep the list current after it. */
	async refreshTerminals(node: string): Promise<void> {
		const channel = this.channel(node);
		const { terminals } = await this.#request(node, (current) => current.request("term.list", {}));
		const entry = this.#entry(node);
		entry.rawTerminals = terminals.map(cleanTerminal);
		this.#reprojectTerminals(entry);
		if (channel && entry.channel === channel) entry.listedBy = channel;
		this.#emit();
	}

	// --- RFC-004 Headless `AgentSession` RPCs ----------------------------------------------------------------

	/** `agent.list`, once per channel to a daemon with `"agent"` capability; `agent.*` events keep it current. */
	async refreshAgents(node: string, includeArchived = false): Promise<void> {
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!this.capabilities(node).has("agent")) {
			entry.rawAgents = [];
			this.#reprojectAgents(entry);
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
			const prevState = prevRunStateById.get(agent.agentId);
			if (prevState !== undefined && prevState !== "hibernated" && agent.runState === "hibernated") {
				entry.prewarmCooldownUntil.delete(agent.agentId);
			}
		}
		entry.rawAgents = cleanedAgents;
		const streamNotifiers: Array<(() => void) | null> = [];
		for (const agent of cleanedAgents) {
			entry.ledger.reconcile("agent", agent.agentId, agent);
			streamNotifiers.push(this.#streamStore.setTelemetry(node, agent.agentId, agent.telemetry, agent.contextUsage, { sync: true }));
		}
		this.#reprojectAgents(entry);
		if (channel && entry.channel === channel) entry.agentsListedBy = channel;
		this.#emitWithStream(streamNotifiers);
	}

	/**
	 * Starts a store-owned speculative `pending:<nonce>` thread synchronously at `t = 0ms`,
	 * seeding a synthetic `AgentInfo` + `AgentThreadState` (with initial `optimisticPrompts`
	 * and `speculativePhase`) so the UI transitions from Draft -> Speculative Canvas with
	 * zero unmount and zero empty-state flash even on N-1 daemons.
	 */
	beginSpeculativeThread(node: string, params: BeginSpeculativeThreadParams): BeginSpeculativeThreadResult {
		const entry = this.#entry(node);
		const nonce = params.nonce?.trim() || `spec-${Date.now().toString(36)}-${++this.#speculativeSeq}`;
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
			params.message !== undefined &&
			!trimmedMsg.startsWith("/") &&
			(trimmedMsg.length > 0 || (params.images?.length ?? 0) > 0);
		const initialPromptId = hasInitialPrompt ? `opt-spec-${nonce}-${++this.#optPromptSeq}` : undefined;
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

		const nextMap = new Map(entry.agentThreads);
		nextMap.set(pendingId, thread);
		entry.agentThreads = nextMap;
		this.#touchThreadLru(entry, pendingId);
		this.#reprojectAgents(entry);
		this.#emit();

		return {
			nonce,
			pendingId,
			agent,
			thread,
			...(initialPromptId ? { initialPromptId } : {}),
		};
	}

	/** Updates a speculative thread's staged phase or resolved worktree/cwd metadata (works both pre- and post-promotion). */
	updateSpeculativeThread(
		node: string,
		nonce: string,
		patch: { phase?: SpeculativePhase; cwd?: string; checkoutId?: string; worktreePath?: string },
	): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const pendingId = entry.pendingByNonce.get(nonce);
		if (pendingId) {
			const record = entry.speculativeByPendingId.get(pendingId);
			if (!record || record.cancelled) return;
			let agentChanged = false;
			const nextAgent: AgentInfo = { ...record.agent };
			if (patch.cwd !== undefined && nextAgent.cwd !== patch.cwd) {
				nextAgent.cwd = sanitize(patch.cwd);
				agentChanged = true;
			}
			if (patch.checkoutId !== undefined && nextAgent.checkoutId !== patch.checkoutId) {
				nextAgent.checkoutId = sanitize(patch.checkoutId);
				agentChanged = true;
			}
			if (patch.worktreePath !== undefined && nextAgent.worktreePath !== patch.worktreePath) {
				nextAgent.worktreePath = sanitize(patch.worktreePath);
				agentChanged = true;
			}
			if (agentChanged) record.agent = nextAgent;
			if (patch.phase !== undefined) record.phase = patch.phase;

			const thread = entry.agentThreads.get(pendingId);
			if (thread && patch.phase !== undefined && thread.speculativePhase !== patch.phase) {
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(pendingId, { ...thread, speculativePhase: patch.phase });
				entry.agentThreads = nextMap;
			}
			this.#reprojectAgents(entry);
			this.#emit();
			return;
		}

		const promotedId = entry.promotedByNonce.get(nonce);
		if (promotedId && patch.phase !== undefined) {
			const thread = entry.agentThreads.get(promotedId);
			if (thread && thread.speculativePhase !== patch.phase) {
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(promotedId, { ...thread, speculativePhase: patch.phase });
				entry.agentThreads = nextMap;
				this.#emit();
			}
		}
	}

	/** Clears `speculativePhase` once initial hydration / prompt handoff settles. */
	clearSpeculativePhase(node: string, agentId: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		const thread = entry.agentThreads.get(resolvedId);
		if (!thread || thread.speculativePhase === undefined) return;
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(resolvedId, { ...thread, speculativePhase: undefined });
		entry.agentThreads = nextMap;
		this.#emit();
	}

	/**
	 * Atomically promotes `pending:<nonce>` -> `realAgent.agentId`, migrating `optimisticPrompts`,
	 * `handoffKeys`, `resolvedApprovals`, stream bucket, and rail entry with zero duplicate rail rows
	 * even if `agent.created` arrives before the `agent.spawn` / `conversation.spawn` RPC reply.
	 */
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
		const entry = this.#entry(node);
		const cleaned = cleanAgent(realAgent);
		const attachAccepted = Boolean(options.attached && (!options.channel || entry.channel === options.channel));

		// If the user closed/cancelled the speculative tab mid-spawn, stop the late-arriving agent cleanly
		// without inserting a zombie row into the rail or auto-binding it into Companion/Conversations.
		if (entry.cancelledNonces.has(nonce)) {
			const cancelledPendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
			const hadNonce = entry.pendingByNonce.delete(nonce);
			const hadRecord = entry.speculativeByPendingId.delete(cancelledPendingId);
			entry.initialPromptByNonce.delete(nonce);
			const hadPending = hadNonce || hadRecord;
			entry.bootstrapPendingAgents.delete(cleaned.agentId);
			if (hadPending) {
				this.#reprojectAgents(entry);
				this.#emit();
			}
			if (attachAccepted && options.channel) {
				void options.channel.request("agent.detach", { agentId: cleaned.agentId }).catch(() => {});
			}
			if (hadPending && cleaned.runState !== "hibernated" && !cleaned.exited) {
				void this.stopAgent(node, cleaned.agentId).catch(() => {});
			}
			return cleaned;
		}

		// Idempotent path: already promoted (e.g. `agent.created` arrived before `agent.spawn` reply).
		const alreadyPromotedId = entry.promotedByNonce.get(nonce);
		if (alreadyPromotedId === cleaned.agentId) {
			this.#upsertAgent(node, cleaned, {
				...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}),
			});
			let threadChanged = false;
			let existingThread = entry.agentThreads.get(cleaned.agentId);
			if (attachAccepted) {
				this.#cancelGraceDetach(entry, cleaned.agentId);
				entry.activeAgentAttachments.add(cleaned.agentId);
				this.#enforceWarmAttachments(node, entry, cleaned.agentId);
				existingThread ??= emptyThread(cleaned.agentId, true, cleaned);
				const nextCommands = options.incomingCommands ?? existingThread.availableCommands;
				const nextLastKnown =
					options.incomingCommands && options.incomingCommands.length > 0
						? options.incomingCommands
						: existingThread.lastKnownCommands;
				existingThread = {
					...existingThread,
					attached: true,
					hydrationState: "hydrated",
					...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
					...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
				};
				threadChanged = true;
			}
			if (options.promptAccepted) {
				const initialPromptId = entry.initialPromptByNonce.get(nonce);
				entry.initialPromptByNonce.delete(nonce);
				if (existingThread && initialPromptId && (existingThread.optimisticPrompts?.length ?? 0) > 0) {
					let markedInitial = false;
					const marked = (existingThread.optimisticPrompts ?? []).map((p) => {
						if (p.id === initialPromptId && !p.settled) {
							markedInitial = true;
							return { ...p, settled: true };
						}
						return p;
					});
					if (markedInitial) {
						const reconciled = reconcileOptimisticPromptsWithEntries(marked, cleaned.agentId, existingThread.entries);
						for (const m of reconciled.matched) {
							this.#streamStore.recordHandoffKey(node, cleaned.agentId, m.entryId, m.promptId, { sync: true });
						}
						existingThread = {
							...existingThread,
							optimisticPrompts: reconciled.remaining,
						};
						threadChanged = true;
					}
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
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(cleaned.agentId, existingThread);
				entry.agentThreads = nextMap;
				this.#touchThreadLru(entry, cleaned.agentId);
				this.#emit();
			}
			return entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
		}

		const pendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
		const record = entry.speculativeByPendingId.get(pendingId);
		if (!record) {
			if (attachAccepted) {
				this.#applyFastSpawnAttachState(node, entry, cleaned, {
					...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}),
				});
			}
			this.#upsertAgent(node, cleaned, {
				...(options.incomingCommands ? { incomingCommands: options.incomingCommands } : {}),
				...(attachAccepted ? { forceEmit: true } : {}),
			});
			return entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
		}

		entry.pendingByNonce.delete(nonce);
		entry.speculativeByPendingId.delete(pendingId);
		entry.promotedByNonce.set(nonce, cleaned.agentId);
		entry.speculativeAliases.set(pendingId, cleaned.agentId);

		if (attachAccepted) {
			this.#cancelGraceDetach(entry, cleaned.agentId);
			entry.activeAgentAttachments.add(cleaned.agentId);
			this.#enforceWarmAttachments(node, entry, cleaned.agentId);
		}

		// Migrate AgentThreadState (optimisticPrompts, resolvedApprovals, speculativeNonce, notices, entries).
		const pendingThread = entry.agentThreads.get(pendingId);
		const existingRealThread = entry.agentThreads.get(cleaned.agentId);
		const initialPromptId = record.initialPromptId ?? entry.initialPromptByNonce.get(nonce);
		const shouldSettleInitial = Boolean(options.promptAccepted && initialPromptId);
		const migratedPrompts: OptimisticUserPrompt[] = [];
		const seenPromptIds = new Set<string>();
		for (const p of pendingThread?.optimisticPrompts ?? []) {
			if (seenPromptIds.has(p.id)) continue;
			seenPromptIds.add(p.id);
			migratedPrompts.push({
				...p,
				agentId: cleaned.agentId,
				...(shouldSettleInitial && p.id === initialPromptId ? { settled: true } : {}),
			});
		}
		for (const p of existingRealThread?.optimisticPrompts ?? []) {
			if (seenPromptIds.has(p.id)) continue;
			seenPromptIds.add(p.id);
			migratedPrompts.push({
				...p,
				agentId: cleaned.agentId,
				...(shouldSettleInitial && p.id === initialPromptId ? { settled: true } : {}),
			});
		}
		if (options.promptAccepted) {
			entry.initialPromptByNonce.delete(nonce);
		}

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
			this.#streamStore.peekStreamingMessages(node, cleaned.agentId).length > 0;
		const nextPhase: SpeculativePhase | undefined = hasAssistantOrStream
			? undefined
			: cleaned.runState === "queued"
				? "queued"
				: (options.phase ?? (attachAccepted ? "hydrating" : "attaching"));

		const agentKind: AgentKind = cleaned.kind === "conversation" ? "conversation" : "agent";
		if (options.incomingCommands && options.incomingCommands.length > 0) {
			this.#learnedCommands.learn(node, agentKind, options.incomingCommands);
		}

		const baseThread = existingRealThread ?? emptyThread(cleaned.agentId, attachAccepted, cleaned);
		const nextCommands = options.incomingCommands ?? baseThread.availableCommands ?? pendingThread?.availableCommands;
		const nextLastKnown =
			options.incomingCommands && options.incomingCommands.length > 0
				? options.incomingCommands
				: (baseThread.lastKnownCommands ?? pendingThread?.lastKnownCommands);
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
			...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
			...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
		};

		const nextThreadMap = new Map(entry.agentThreads);
		nextThreadMap.delete(pendingId);
		nextThreadMap.set(cleaned.agentId, migratedThread);
		entry.agentThreads = nextThreadMap;
		entry.threadLru.delete(pendingId);
		this.#touchThreadLru(entry, cleaned.agentId);

		// Migrate AgentStreamStore bucket (`pending:<nonce>` -> `realAgent.agentId`) including `handoffKeys`.
		this.#migrateStreamBucket(node, pendingId, cleaned.agentId, reconciled.matched);

		// Upsert authoritative real agent into `rawAgents` (deduped by `agentId`) and re-project.
		entry.ledger.reconcile("agent", cleaned.agentId, cleaned);
		this.#upsertRawAgent(entry, cleaned);
		this.#reprojectAgents(entry);

		const projectedAgent = entry.agents.find((a) => a.agentId === cleaned.agentId) ?? cleaned;
		const notifyTelemetry = this.#streamStore.setTelemetry(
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
			this.#flushQueuedCommands(node, cleaned.agentId, queued);
		}

		// Notify workspace tab stores synchronously BEFORE `#emit()` so tabs swap `pending -> realId` in the same commit!
		for (const listener of [...this.#speculativePromotedListeners]) {
			listener(node, pendingId, projectedAgent, nonce);
		}

		this.#emitWithStream([notifyTelemetry]);

		return projectedAgent;
	}

	/**
	 * Releases the post-promotion bootstrap queue gate for `agentId` once initial `attachAgent` / `/selfdrive` /
	 * initial prompt have been dispatched, flushing any queued follow-ups in strict FIFO order (or rejecting them
	 * if `options.rejectError` is provided, e.g. on cancellation).
	 */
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
			if (rejectIds.size > 0) {
				const thread = entry.agentThreads.get(resolvedId);
				if (thread?.optimisticPrompts?.some((p) => rejectIds.has(p.id))) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.set(resolvedId, {
						...thread,
						optimisticPrompts: thread.optimisticPrompts.filter((p) => !rejectIds.has(p.id)),
					});
					entry.agentThreads = nextMap;
					this.#emit();
				}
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

	/** Cleanly removes a failed `pending:<nonce>` speculative thread without touching or corrupting real agents. */
	failSpeculativeThread(node: string, nonce: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const pendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
		const record = entry.speculativeByPendingId.get(pendingId);
		entry.pendingByNonce.delete(nonce);
		entry.speculativeByPendingId.delete(pendingId);
		entry.initialPromptByNonce.delete(nonce);
		entry.cancelledNonces.delete(nonce);
		entry.threadLru.delete(pendingId);

		let changed = Boolean(record);
		if (entry.agentThreads.has(pendingId)) {
			const nextMap = new Map(entry.agentThreads);
			nextMap.delete(pendingId);
			entry.agentThreads = nextMap;
			changed = true;
		}
		this.#streamStore.deleteAgent(node, pendingId);

		if (record && record.queuedCommands.length > 0) {
			const queued = record.queuedCommands.splice(0);
			const err = new Error("Failed to start thread.");
			for (const item of queued) item.reject(err);
		}

		if (changed) {
			this.#reprojectAgents(entry);
			this.#emit();
		}
	}

	/** Marks an in-flight speculative thread cancelled (e.g. tab closed mid-spawn); late-resolving spawns stop cleanly. */
	cancelSpeculativeThread(node: string, nonce: string): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		if (entry.promotedByNonce.has(nonce)) return;
		entry.cancelledNonces.add(nonce);
		entry.initialPromptByNonce.delete(nonce);
		const pendingId = entry.pendingByNonce.get(nonce) ?? speculativeAgentId(nonce);
		const record = entry.speculativeByPendingId.get(pendingId);
		if (record) {
			record.cancelled = true;
			if (record.queuedCommands.length > 0) {
				const queued = record.queuedCommands.splice(0);
				const err = new Error("Thread cancelled before start.");
				for (const item of queued) item.reject(err);
			}
		}
		entry.threadLru.delete(pendingId);
		if (entry.agentThreads.has(pendingId)) {
			const nextMap = new Map(entry.agentThreads);
			nextMap.delete(pendingId);
			entry.agentThreads = nextMap;
		}
		this.#streamStore.deleteAgent(node, pendingId);
		this.#reprojectAgents(entry);
		this.#emit();
	}

	isSpeculativeCancelled(node: string, nonce: string): boolean {
		return this.#entries.get(node)?.cancelledNonces.has(nonce) ?? false;
	}

	getSpeculativeNonce(node: string, pendingId: string): string | undefined {
		const entry = this.#entries.get(node);
		const rec = entry?.speculativeByPendingId.get(pendingId);
		if (rec) return rec.nonce;
		if (isSpeculativeAgentId(pendingId)) {
			return pendingId.slice(SPECULATIVE_AGENT_PREFIX.length);
		}
		return entry?.agentThreads.get(pendingId)?.speculativeNonce;
	}

	resolveSpeculativeAlias(node: string, agentId: string): string {
		return this.#entries.get(node)?.speculativeAliases.get(agentId) ?? agentId;
	}

	#migrateStreamBucket(
		node: string,
		fromAgentId: string,
		toAgentId: string,
		extraHandoffs: readonly { entryId: string; promptId: string }[] = [],
	): void {
		this.#streamStore.flushSync(node, fromAgentId);
		const snap = this.#streamStore.getSnapshot(node, fromAgentId);
		for (const [entryId, liveKey] of snap.handoffKeys) {
			this.#streamStore.recordHandoffKey(node, toAgentId, entryId, liveKey, { sync: true });
		}
		for (const item of extraHandoffs) {
			this.#streamStore.recordHandoffKey(node, toAgentId, item.entryId, item.promptId, { sync: true });
		}
		for (const msg of snap.streamingMessages) {
			if (msg.thinking) {
				this.#streamStore.appendMessageUpdate(node, toAgentId, {
					messageId: msg.messageId,
					contentIndex: msg.contentIndex,
					kind: "thinking_delta",
					delta: msg.thinking,
				});
			}
			if (msg.text) {
				this.#streamStore.appendMessageUpdate(node, toAgentId, {
					messageId: msg.messageId,
					contentIndex: msg.contentIndex,
					kind: msg.kind || "text_delta",
					delta: msg.text,
				});
			}
		}
		for (const bash of snap.bashExecutions) {
			if (bash.stdout) {
				this.#streamStore.appendBashUpdate(node, toAgentId, {
					id: bash.id,
					...(bash.toolCallId !== undefined ? { toolCallId: bash.toolCallId } : {}),
					...(bash.command !== undefined ? { command: bash.command } : {}),
					delta: bash.stdout,
					stream: "stdout",
				});
			}
			if (bash.stderr) {
				this.#streamStore.appendBashUpdate(node, toAgentId, {
					id: bash.id,
					...(bash.toolCallId !== undefined ? { toolCallId: bash.toolCallId } : {}),
					...(bash.command !== undefined ? { command: bash.command } : {}),
					delta: bash.stderr,
					stream: "stderr",
				});
			}
		}
		if (snap.telemetry !== undefined || snap.contextUsage !== undefined) {
			this.#streamStore.setTelemetry(node, toAgentId, snap.telemetry, snap.contextUsage, { sync: true });
		}
		if (snap.subagentsTelemetry !== undefined) {
			this.#streamStore.applySubagentsTelemetry(node, toAgentId, snap.subagentsTelemetry);
		}
		for (const [runId, payload] of Object.entries(snap.herderRuns)) {
			this.#streamStore.applyHerderRun(node, toAgentId, runId, payload);
		}
		if (snap.councils) {
			for (const [councilId, payload] of Object.entries(snap.councils)) {
				this.#streamStore.applyCouncil(node, toAgentId, councilId, payload);
			}
		}
		if (snap.swarmBoard !== undefined) {
			this.#streamStore.applySwarmBoard(node, toAgentId, snap.swarmBoard);
		}
		if (snap.hasProcesses) {
			this.#streamStore.setProcesses(node, toAgentId, [...snap.processes]);
		}
		this.#streamStore.flushSync(node, toAgentId);
		this.#streamStore.deleteAgent(node, fromAgentId);
	}

	#applyFastSpawnAttachState(
		node: string,
		entry: NodeEntry,
		agent: AgentInfo,
		options: { incomingCommands?: AgentSlashCommand[] } = {},
	): void {
		this.#cancelGraceDetach(entry, agent.agentId);
		entry.activeAgentAttachments.add(agent.agentId);
		this.#enforceWarmAttachments(node, entry, agent.agentId);
		const existing = entry.agentThreads.get(agent.agentId) ?? emptyThread(agent.agentId, true, agent);
		const nextCommands = options.incomingCommands ?? existing.availableCommands;
		const nextLastKnown =
			options.incomingCommands && options.incomingCommands.length > 0 ? options.incomingCommands : existing.lastKnownCommands;
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agent.agentId, {
			...existing,
			attached: true,
			hydrationState: "hydrated",
			generation: agent.generation,
			sessionId: agent.sessionId || existing.sessionId,
			leafId: agent.leafId ?? existing.leafId,
			runState: agent.runState,
			...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
			...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
		});
		entry.agentThreads = nextMap;
		this.#touchThreadLru(entry, agent.agentId);
	}

	/** `agent.spawn` returning full `"agent.fast_spawn"` metadata (`attached`, `promptAccepted`, `availableCommands`, `clientNonce`). */
	async spawnAgentDetailed(
		node: string,
		params: Requests["agent.spawn"],
		options?: SpawnSpeculativeOptions,
	): Promise<SpawnAgentDetailedResult> {
		const spawnChannel = this.channel(node);
		const res = await this.#ask(node, "agent.spawn", params);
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
			this.#applyFastSpawnAttachState(node, entry, cleaned, { ...(cmds ? { incomingCommands: cmds } : {}) });
		}
		this.#upsertAgent(node, cleaned, {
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

	/** `agent.spawn`: starts a managed headless `AgentSession` on `node`. */
	async spawnAgent(
		node: string,
		params: Requests["agent.spawn"],
		options?: SpawnSpeculativeOptions,
	): Promise<AgentInfo> {
		const res = await this.spawnAgentDetailed(node, params, options);
		return res.agent;
	}

	/**
	 * Silent typing-triggered `"agent.prewarm"` for hibernated agents (Locked Decision #1):
	 * - 0 wire traffic on N-1 daemons without `"agent.prewarm"` capability.
	 * - Deduplicated (max 1 in-flight per `agentId`) with `30s` normal / `60s` `"skipped_headroom"` cooldown.
	 * - Swallows all errors silently (never sets `entry.error`, never flips `runState`, never emits).
	 */
	async prewarmAgent(node: string, agentId: string): Promise<AgentPrewarmStatus | undefined> {
		if (this.#disposed || !agentId || isSpeculativeAgentId(agentId)) return undefined;
		if (!this.hasCapability(node, "agent.prewarm")) return undefined;
		const channel = this.channel(node);
		if (!channel) return undefined;
		const entry = this.#entries.get(node);
		if (!entry) return undefined;
		const agent = entry.agents.find((a) => a.agentId === agentId);
		if (!agent || agent.archived || agent.runState !== "hibernated") return undefined;
		if (entry.prewarmInFlight.has(agentId)) return undefined;
		const cooldownUntil = entry.prewarmCooldownUntil.get(agentId) ?? 0;
		if (Date.now() < cooldownUntil) return undefined;

		entry.prewarmInFlight.add(agentId);
		try {
			const res = await channel.request("agent.prewarm", { agentId });
			const status = res.status;
			const cooldownMs = status === "skipped_headroom" ? PREWARM_HEADROOM_COOLDOWN_MS : PREWARM_COOLDOWN_MS;
			if (entry.channel === channel) {
				entry.prewarmCooldownUntil.set(agentId, Date.now() + cooldownMs);
			}
			return status;
		} catch {
			if (entry.channel === channel) {
				entry.prewarmCooldownUntil.set(agentId, Date.now() + PREWARM_COOLDOWN_MS);
			}
			return undefined;
		} finally {
			entry.prewarmInFlight.delete(agentId);
		}
	}

	/**
	 * Read-only hover/focus prefetch: calls disk-only `agent.attach` (`0 MB` worker RAM) and caches the
	 * hydrated entries in the bounded 24-thread LRU without leaking server-side stream subscriptions.
	 * Deduplicated and skipped when the thread is already `hydrated`, `loading`, or attached.
	 */
	async prefetchAgent(
		node: string,
		agentId: string,
		options: { limit?: number } = {},
	): Promise<Results["agent.attach"] | undefined> {
		if (isSpeculativeAgentId(agentId)) return undefined;
		const entry = this.#entry(node);
		const channel = this.channel(node);
		if (!channel || !this.capabilities(node).has("agent")) return undefined;

		const existing = entry.agentThreads.get(agentId);
		if (existing?.hydrationState === "hydrated" || existing?.hydrationState === "loading") {
			return undefined;
		}
		if (entry.activeAgentAttachments.has(agentId)) return undefined;

		const inFlightAttach = entry.attachingAgents.get(agentId);
		if (inFlightAttach && inFlightAttach.channel === channel) return inFlightAttach.promise;

		const inFlightPrefetch = entry.prefetchingAgents.get(agentId);
		if (inFlightPrefetch && inFlightPrefetch.channel === channel) return inFlightPrefetch.promise;

		const limit = options.limit ?? 80;
		const promise = (async (): Promise<Results["agent.attach"] | undefined> => {
			try {
				const result = await this.#ask(node, "agent.attach", { agentId, limit });
				const stillAttached = entry.activeAgentAttachments.has(agentId) && entry.channel === channel;
				const hydrated = this.#commitAttachResult(node, entry, agentId, result, {
					channel,
					afterEntryId: undefined,
					resetEntries: false,
					stillAttached,
				});
				if (!stillAttached && entry.channel === channel) {
					void channel.request("agent.detach", { agentId }).catch(() => {});
				}
				return hydrated;
			} catch {
				const promoted = entry.activeAgentAttachments.has(agentId);
				if (promoted) {
					const cur = entry.agentThreads.get(agentId);
					if (cur?.hydrationState === "loading") {
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(agentId, { ...cur, hydrationState: "unloaded" });
						entry.agentThreads = nextMap;
						this.#emit();
					}
				}
				return undefined;
			}
		})();

		entry.prefetchingAgents.set(agentId, { channel, promise });
		try {
			return await promise;
		} finally {
			if (entry.prefetchingAgents.get(agentId)?.promise === promise) {
				entry.prefetchingAgents.delete(agentId);
			}
		}
	}

	/**
	 * `agent.attach({ agentId, afterEntryId?, limit })`: attaches to an agent's paged/ranged DAG stream,
	 * cancels any pending 15s grace detach (0 RTT when warm), and remembers it for automatic reconnect re-attach.
	 */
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
		this.#cancelGraceDetach(entry, agentId);
		entry.activeAgentAttachments.add(agentId);
		const existing = entry.agentThreads.get(agentId);
		if (existing) {
			this.#touchThreadLru(entry, agentId);
		}
		this.#enforceWarmAttachments(node, entry, agentId);

		if (channel) {
			const inFlight = entry.attachingAgents.get(agentId);
			if (inFlight && inFlight.channel === channel) {
				return inFlight.promise;
			}
			const inFlightPrefetch = entry.prefetchingAgents.get(agentId);
			if (inFlightPrefetch && inFlightPrefetch.channel === channel && !options.force && !options.resetEntries) {
				if (!existing || existing.hydrationState !== "hydrated") {
					const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
					const base = existing ?? emptyThread(agentId, false, rawAgent);
					const nextMap = new Map(entry.agentThreads);
					nextMap.set(agentId, { ...base, hydrationState: "loading" });
					entry.agentThreads = nextMap;
					this.#touchThreadLru(entry, agentId);
					this.#emit();
				}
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

		// Suppress empty-state flash while an uncached `agent.attach` is in flight.
		if (!existing || existing.hydrationState !== "hydrated") {
			const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
			const base = existing ?? emptyThread(agentId, false, rawAgent);
			if (base.hydrationState !== "loading" || !existing) {
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(agentId, { ...base, hydrationState: "loading" });
				entry.agentThreads = nextMap;
				this.#touchThreadLru(entry, agentId);
				this.#emit();
			}
		}

		// Never advance the incremental sync cursor from `existing.leafId` (which `agent.status`
		// updates without delivering entries) or from a pre-rotation session; always anchor on loaded entries.
		const resetEntries = Boolean(options.resetEntries || existing?.rotating);
		const afterEntryId = resetEntries ? undefined : (options.afterEntryId ?? lastLoadedEntryId(existing));
		const limit = options.limit ?? 200;
		const promise = (async () => {
			try {
				const result = await this.#ask(node, "agent.attach", {
					agentId,
					...(afterEntryId ? { afterEntryId } : {}),
					limit,
				});
				const stillAttached = entry.activeAgentAttachments.has(agentId) && (!channel || entry.channel === channel);
				return this.#commitAttachResult(node, entry, agentId, result, {
					channel,
					afterEntryId,
					resetEntries,
					stillAttached,
				});
			} catch (error) {
				const cur = entry.agentThreads.get(agentId);
				if (cur && (cur.hydrationState === "loading" || cur.rotating)) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.set(agentId, {
						...cur,
						...(cur.hydrationState === "loading" ? { hydrationState: "unloaded" as const } : {}),
						rotating: false,
					});
					entry.agentThreads = nextMap;
					this.#emit();
				}
				throw error;
			}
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

	#commitAttachResult(
		node: string,
		entry: NodeEntry,
		agentId: string,
		result: Results["agent.attach"],
		meta: { channel?: NodeChannel; afterEntryId?: string; resetEntries: boolean; stillAttached: boolean },
	): Results["agent.attach"] {
		const cleanedPending = Array.isArray(result.pendingRequests)
			? result.pendingRequests
					.map((req) => parsePendingAgentUIRequest(req))
					.filter((req): req is PendingAgentUIRequest => req !== undefined)
			: [];
		const cleanedCommands = parseSlashCommands(result.availableCommands);
		const runState = normalizeRunState(result.runState);
		const prevRawBeforeAttach = entry.rawAgents.find((a) => a.agentId === agentId);
		if (prevRawBeforeAttach && prevRawBeforeAttach.runState !== "hibernated" && runState === "hibernated") {
			entry.prewarmCooldownUntil.delete(agentId);
		}

		if (result.agent) {
			const cleanedAgent = cleanAgent({ ...result.agent, runState, pendingRequests: cleanedPending });
			this.#upsertRawAgent(entry, cleanedAgent);
			entry.ledger.reconcile("agent", agentId, cleanedAgent);
		} else {
			const idx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
			if (idx >= 0) {
				const existingRaw = entry.rawAgents[idx]!;
				const updatedRaw: AgentInfo = {
					...existingRaw,
					generation: result.generation,
					sessionId:
						typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : existingRaw.sessionId,
					leafId: result.leafId !== undefined ? result.leafId : existingRaw.leafId,
					runState,
					pendingRequests: cleanedPending,
				};
				entry.rawAgents = entry.rawAgents.map((item, i) => (i === idx ? updatedRaw : item));
				entry.ledger.reconcile("agent", agentId, updatedRaw);
			}
		}

		const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
		const agentKind: AgentKind = rawAgent?.kind === "conversation" ? "conversation" : "agent";
		if (cleanedCommands && cleanedCommands.length > 0) {
			this.#learnedCommands.learn(node, agentKind, cleanedCommands);
		}

		const current = entry.agentThreads.get(agentId) ?? emptyThread(agentId, false, rawAgent);
		const nextSessionId =
			typeof result.sessionId === "string" && result.sessionId ? sanitize(result.sessionId) : current.sessionId;
		const sessionChanged = Boolean(nextSessionId && current.sessionId && nextSessionId !== current.sessionId);
		const replaceEntries = result.resync || meta.resetEntries || !meta.afterEntryId || sessionChanged;
		const nextEntries = replaceEntries ? [...result.entries] : mergeEntriesById(current.entries, result.entries, false);
		if (rawAgent && !rawAgent.name) {
			const fallbackName = latestSessionInfoName(nextEntries);
			if (fallbackName) {
				entry.rawAgents = entry.rawAgents.map((item) =>
					item.agentId === agentId ? withAgentSessionName(item, fallbackName) : item,
				);
			}
		}
		const nextCommands = cleanedCommands !== undefined ? cleanedCommands : current.availableCommands;
		const nextLastKnownCommands =
			cleanedCommands && cleanedCommands.length > 0
				? cleanedCommands
				: (current.lastKnownCommands ?? (nextCommands && nextCommands.length > 0 ? nextCommands : undefined));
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
			persistedApprovalIds.size > 0
				? baseResolved.filter((rec) => !persistedApprovalIds.has(rec.requestId))
				: baseResolved;

		const baseOptimistic = sessionChanged ? [] : (current.optimisticPrompts ?? []);
		const reconciledPrompts = reconcileOptimisticPromptsWithEntries(baseOptimistic, agentId, nextEntries);
		const nextOptimisticPrompts = reconciledPrompts.remaining;
		const promptHandoffs = reconciledPrompts.matched;

		if (nextLeafId && hasEntryId(nextEntries, nextLeafId)) {
			entry.agentSyncAttemptedLeaf.delete(agentId);
		} else if (nextLeafId && result.entries.length === 0 && !result.resync) {
			entry.agentSyncAttemptedLeaf.set(agentId, nextLeafId);
		}
		let notifyResync: (() => void) | null = null;
		if (result.resync || sessionChanged || meta.resetEntries) {
			notifyResync = this.#streamStore.prepareHandoffSync(node, agentId, { clearsStreaming: true, clearsBash: true });
		}
		const extras = this.#streamStore.peekExtras(node, agentId);
		const nextStreamingMessages =
			result.resync || sessionChanged ? [] : this.#streamStore.peekStreamingMessages(node, agentId);
		const hasAssistantEntry = nextEntries.some((item) => entryMessageRole(item) === "assistant");
		const nextSpeculativePhase: SpeculativePhase | undefined =
			hasAssistantEntry || nextStreamingMessages.length > 0 || (runState === "idle" && nextOptimisticPrompts.length === 0)
				? undefined
				: current.speculativePhase === "attaching"
					? "hydrating"
					: current.speculativePhase;
		const persistedSwarmBoard = latestSwarmBoardFromEntries(nextEntries);
		if (persistedSwarmBoard && (sessionChanged || replaceEntries || !extras.swarmBoard)) {
			this.#streamStore.applySwarmBoard(node, agentId, persistedSwarmBoard);
		} else if (sessionChanged && !persistedSwarmBoard) {
			this.#streamStore.applySwarmBoard(node, agentId, undefined);
		}
		const resolvedSwarmBoard =
			sessionChanged ? persistedSwarmBoard : (extras.swarmBoard ?? persistedSwarmBoard ?? current.swarmBoard);
		const nextThread: AgentThreadState = {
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
			...(result.inflight ? { inflight: result.inflight } : { inflight: undefined }),
			streamingMessages: nextStreamingMessages,
			bashExecutions: result.resync || sessionChanged ? [] : this.#streamStore.peekBashExecutions(node, agentId),
			...(extras.subagentsTelemetry !== undefined ? { subagentsTelemetry: extras.subagentsTelemetry } : {}),
			herderRuns: Object.keys(extras.herderRuns).length > 0 ? extras.herderRuns : current.herderRuns,
			...(extras.councils !== undefined ? { councils: extras.councils } : {}),
			...(resolvedSwarmBoard !== undefined ? { swarmBoard: resolvedSwarmBoard } : { swarmBoard: undefined }),
			processes: extras.hasProcesses ? extras.processes : current.processes,
			loadedEntries: sessionChanged ? {} : current.loadedEntries,
			resolvedApprovals: nextResolvedApprovals,
			optimisticPrompts: nextOptimisticPrompts,
			speculativePhase: nextSpeculativePhase,
			...(runState !== "interrupted" ? { hostExit: undefined } : {}),
			...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
			...(nextLastKnownCommands !== undefined ? { lastKnownCommands: nextLastKnownCommands } : {}),
		};
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, nextThread);
		entry.agentThreads = nextMap;
		this.#touchThreadLru(entry, agentId);
		this.#reprojectAgents(entry);

		// Keep projected `thread.runState` coherent if an optimistic `respondAgent` cleared `waiting_approval`.
		const projectedAgent = entry.agents.find((a) => a.agentId === agentId);
		if (projectedAgent && projectedAgent.runState !== nextThread.runState) {
			const syncedMap = new Map(entry.agentThreads);
			syncedMap.set(agentId, { ...nextThread, runState: projectedAgent.runState });
			entry.agentThreads = syncedMap;
		}

		this.#enforceThreadLru(node, entry, agentId);
		const notifyTelemetry = projectedAgent
			? this.#streamStore.setTelemetry(node, agentId, projectedAgent.telemetry, projectedAgent.contextUsage, { sync: true })
			: null;
		const notifyApprovalHandoffs =
			approvalHandoffs.length > 0 || promptHandoffs.length > 0
				? () => {
						for (const h of approvalHandoffs) {
							this.#streamStore.recordHandoffKey(node, agentId, h.entryId, h.liveKey, { sync: true });
						}
						for (const h of promptHandoffs) {
							this.#streamStore.recordHandoffKey(node, agentId, h.entryId, h.promptId, { sync: true });
						}
					}
				: null;
		this.#emitWithStream([notifyResync, notifyTelemetry, notifyApprovalHandoffs]);
		return {
			...result,
			pendingRequests: projectedAgent?.pendingRequests ?? cleanedPending,
			...(projectedAgent ? { agent: projectedAgent } : result.agent ? { agent: cleanAgent(result.agent) } : {}),
			...(cleanedCommands !== undefined ? { availableCommands: cleanedCommands } : {}),
		};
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
		this.#touchThreadLru(entry, agentId);
		this.#enforceThreadLru(node, entry, agentId);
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
		this.#touchThreadLru(entry, agentId);
		this.#enforceThreadLru(node, entry, agentId);
		this.#emit();
		return fullText;
	}

	/**
	 * `agent.detach`: detaches from an agent's stream without stopping the worker.
	 * Defaults to a 15s grace window (`DETACH_GRACE_MS`, capped at `MAX_WARM_ATTACHMENTS = 6`) so rapid
	 * `A <-> B <-> C` switching costs 0 RTTs; pass `{ immediate: true }` to detach on the wire right away.
	 */
	async detachAgent(node: string, agentId: string, options: { immediate?: boolean } = {}): Promise<void> {
		const entry = this.#entry(node);
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;
		if (isSpeculativeAgentId(resolvedId)) return;
		agentId = resolvedId;
		const channel = this.channel(node);
		if (options.immediate || !channel) {
			this.#cancelGraceDetach(entry, agentId);
			await this.#commitWireDetach(node, entry, agentId);
			return;
		}
		if (!entry.activeAgentAttachments.has(agentId) && !entry.attachingAgents.has(agentId)) {
			return;
		}
		this.#cancelGraceDetach(entry, agentId);
		const timer = setTimeout(() => {
			entry.graceDetachTimers.delete(agentId);
			if (this.#disposed) return;
			void this.#commitWireDetach(node, entry, agentId);
		}, DETACH_GRACE_MS);
		entry.graceDetachTimers.set(agentId, { timer, scheduledAt: Date.now() });
		this.#enforceWarmAttachments(node, entry);
	}

	async #commitWireDetach(node: string, entry: NodeEntry, agentId: string): Promise<void> {
		const wasActive = entry.activeAgentAttachments.delete(agentId);
		entry.attachingAgents.delete(agentId);
		entry.agentSyncAttemptedLeaf.delete(agentId);
		const thread = entry.agentThreads.get(agentId);
		if (thread?.attached) {
			const nextMap = new Map(entry.agentThreads);
			nextMap.set(agentId, { ...thread, attached: false });
			entry.agentThreads = nextMap;
			this.#enforceThreadLru(node, entry);
			this.#emit();
		} else {
			this.#enforceThreadLru(node, entry);
		}
		const channel = this.channel(node);
		if (channel && (wasActive || thread?.attached)) {
			await channel.request("agent.detach", { agentId }).catch(() => {});
		}
	}

	#cancelGraceDetach(entry: NodeEntry, agentId: string): void {
		const pending = entry.graceDetachTimers.get(agentId);
		if (pending) {
			clearTimeout(pending.timer);
			entry.graceDetachTimers.delete(agentId);
		}
	}

	#clearAllGraceTimers(entry: NodeEntry): void {
		for (const pending of entry.graceDetachTimers.values()) {
			clearTimeout(pending.timer);
		}
		entry.graceDetachTimers.clear();
	}

	#enforceWarmAttachments(node: string, entry: NodeEntry, keepAgentId?: string): void {
		while (entry.activeAgentAttachments.size > MAX_WARM_ATTACHMENTS && entry.graceDetachTimers.size > 0) {
			let victim: string | undefined;
			for (const candidate of entry.graceDetachTimers.keys()) {
				if (candidate !== keepAgentId) {
					victim = candidate;
					break;
				}
			}
			if (!victim) break;
			this.#cancelGraceDetach(entry, victim);
			void this.#commitWireDetach(node, entry, victim);
		}
	}

	#touchThreadLru(entry: NodeEntry, agentId: string): void {
		if (entry.threadLru.has(agentId)) entry.threadLru.delete(agentId);
		entry.threadLru.add(agentId);
	}

	#enforceThreadLru(node: string, entry: NodeEntry, pinnedAgentId?: string): void {
		const isForeground = (id: string): boolean =>
			id === pinnedAgentId ||
			entry.speculativeByPendingId.has(id) ||
			(entry.agentThreads.get(id)?.optimisticPrompts?.length ?? 0) > 0 ||
			(entry.activeAgentAttachments.has(id) && !entry.graceDetachTimers.has(id)) ||
			entry.attachingAgents.has(id) ||
			entry.prefetchingAgents.has(id);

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
					if (nextMap.delete(id)) {
						entry.threadLru.delete(id);
						entry.agentSyncAttemptedLeaf.delete(id);
						this.#streamStore.deleteAgent(node, id);
						totalBytes -= sizes.get(id) ?? 0;
					}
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
				if (nextMap.delete(id)) {
					entry.threadLru.delete(id);
					entry.agentSyncAttemptedLeaf.delete(id);
					this.#streamStore.deleteAgent(node, id);
				}
			}
			entry.agentThreads = nextMap;
		}
	}

	#applyConfirmedAgentFields(
		entry: NodeEntry,
		agentId: string,
		fields: Partial<Pick<AgentInfo, "provider" | "model" | "thinking" | "serviceTier">>,
	): void {
		const idx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
		if (idx < 0) return;
		const existing = entry.rawAgents[idx]!;
		const next: AgentInfo = { ...existing };
		if ("provider" in fields) {
			if (fields.provider === undefined) delete next.provider;
			else next.provider = sanitize(fields.provider);
		}
		if ("model" in fields) {
			if (fields.model === undefined) delete next.model;
			else next.model = sanitize(fields.model);
		}
		if ("thinking" in fields) {
			if (fields.thinking === undefined) delete next.thinking;
			else next.thinking = sanitize(fields.thinking);
		}
		if ("serviceTier" in fields) {
			if (fields.serviceTier === undefined) delete next.serviceTier;
			else next.serviceTier = fields.serviceTier;
		}
		entry.rawAgents = entry.rawAgents.map((item, i) => (i === idx ? next : item));
	}

	/** `agent.command`: sends any of the 10 RFC-004 agent commands with unified OptimisticLedger projection, store-owned optimisticPrompts & dedup. */
	async commandAgent(
		node: string,
		agentId: string,
		command: AgentCommand,
		options?: CommandAgentOptions,
	): Promise<AgentCommandResponse> {
		const entry = this.#entry(node);
		const resolvedId = entry.speculativeAliases.get(agentId) ?? agentId;

		// Queue follow-ups or config updates submitted while a speculative `pending:<nonce>` thread is still spawning.
		const speculative = entry.speculativeByPendingId.get(resolvedId);
		if (speculative) {
			if (command.type === "abort") {
				this.cancelSpeculativeThread(node, speculative.nonce);
				return { command: "abort" };
			}
			let queuedOptId: string | undefined;
			if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
				const isSlash = command.message.trim().startsWith("/");
				if (!isSlash && !options?.skipOptimistic) {
					const existingThread = entry.agentThreads.get(resolvedId) ?? emptyThread(resolvedId, true, speculative.agent);
					const optId = options?.optimisticPromptId ?? `opt-${Date.now()}-${++this.#optPromptSeq}`;
					const alreadyHas = (existingThread.optimisticPrompts ?? []).some((p) => p.id === optId);
					queuedOptId = optId;
					if (!alreadyHas) {
						const nextPrompt: OptimisticUserPrompt = {
							id: optId,
							agentId: resolvedId,
							text: command.message,
							imageCount: command.images?.length ?? 0,
							baselineLastEntryId: lastLoadedEntryId(existingThread) ?? null,
							waking: true,
							settled: false,
						};
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(resolvedId, {
							...existingThread,
							optimisticPrompts: [...(existingThread.optimisticPrompts ?? []), nextPrompt],
						});
						entry.agentThreads = nextMap;
						this.#touchThreadLru(entry, resolvedId);
						this.#emit();
					}
				}
			} else if (command.type === "set_model") {
				speculative.agent = {
					...speculative.agent,
					provider: sanitize(command.provider),
					model: sanitize(command.modelId),
					...(command.thinking ? { thinking: sanitize(command.thinking) } : {}),
					...(command.serviceTier ? { serviceTier: command.serviceTier } : {}),
				};
				this.#reprojectAgents(entry);
				this.#emit();
			} else if (command.type === "set_thinking_level") {
				speculative.agent = { ...speculative.agent, thinking: sanitize(command.level) };
				this.#reprojectAgents(entry);
				this.#emit();
			} else if (command.type === "set_service_tier") {
				speculative.agent = { ...speculative.agent, serviceTier: command.serviceTier };
				this.#reprojectAgents(entry);
				this.#emit();
			}
			return new Promise<AgentCommandResponse>((resolve, reject) => {
				speculative.queuedCommands.push({
					command,
					...(queuedOptId ? { optPromptId: queuedOptId } : {}),
					resolve,
					reject,
				});
			});
		}
		if (isSpeculativeAgentId(resolvedId)) {
			throw new Error("Thread is no longer active.");
		}

		agentId = resolvedId;

		// Hold follow-up/config commands submitted during post-promotion bootstrap (`attachAgent` / `/selfdrive` / initial prompt)
		// so they NEVER overtake the initial prompt on the wire, while still rendering user bubbles at t = 0ms.
		if (entry.bootstrapPendingAgents.has(agentId) && !options?.bypassBootstrapQueue) {
			if (command.type === "abort") {
				this.releaseSpeculativeQueue(node, agentId, { rejectError: new Error("Turn aborted.") });
			} else {
				let queuedOptId: string | undefined;
				if (command.type === "prompt" || command.type === "steer" || command.type === "follow_up") {
					const isSlash = command.message.trim().startsWith("/");
					if (!isSlash && !options?.skipOptimistic) {
						const projected = entry.agents.find((a) => a.agentId === agentId);
						const existingThread =
							entry.agentThreads.get(agentId) ??
							emptyThread(agentId, entry.activeAgentAttachments.has(agentId), projected);
						const optId = options?.optimisticPromptId ?? `opt-${Date.now()}-${++this.#optPromptSeq}`;
						queuedOptId = optId;
						if (!(existingThread.optimisticPrompts ?? []).some((p) => p.id === optId)) {
							const nextPrompt: OptimisticUserPrompt = {
								id: optId,
								agentId,
								text: command.message,
								imageCount: command.images?.length ?? 0,
								baselineLastEntryId: lastLoadedEntryId(existingThread) ?? null,
								waking: true,
								settled: false,
							};
							const nextMap = new Map(entry.agentThreads);
							nextMap.set(agentId, {
								...existingThread,
								optimisticPrompts: [...(existingThread.optimisticPrompts ?? []), nextPrompt],
							});
							entry.agentThreads = nextMap;
							this.#touchThreadLru(entry, agentId);
							this.#emit();
						}
					}
				}
				return new Promise<AgentCommandResponse>((resolve, reject) => {
					const queue = entry.bootstrapQueues.get(agentId) ?? [];
					queue.push({
						command,
						...(queuedOptId ? { optPromptId: queuedOptId } : {}),
						resolve,
						reject,
					});
					entry.bootstrapQueues.set(agentId, queue);
				});
			}
		}

		// In-flight dedup guards prevent double-click RPC storms on `compact` and `abort`.
		if (command.type === "compact") {
			const existingCompact = entry.inFlightCompact.get(agentId);
			if (existingCompact) return existingCompact;
		} else if (command.type === "abort") {
			const existingAbort = entry.inFlightAbort.get(agentId);
			if (existingAbort) return existingAbort;
		}

		const projectedAgent = entry.agents.find((a) => a.agentId === agentId);
		const trackedLanes: Array<{ lane: string; seq: number; kind: string }> = [];
		let startedRotation = false;
		let startedCompact = false;
		let trackedOptPromptId: string | undefined;
		let optimisticPromptAdded = false;

		if (
			(command.type === "prompt" || command.type === "steer" || command.type === "follow_up") &&
			!options?.skipOptimistic &&
			!command.message.trim().startsWith("/")
		) {
			const existingThread =
				entry.agentThreads.get(agentId) ??
				emptyThread(agentId, entry.activeAgentAttachments.has(agentId), projectedAgent);
			const optId = options?.optimisticPromptId ?? `opt-${Date.now()}-${++this.#optPromptSeq}`;
			trackedOptPromptId = optId;
			const currentPrompts = existingThread.optimisticPrompts ?? [];
			if (!currentPrompts.some((p) => p.id === optId)) {
				const runState = existingThread.runState ?? projectedAgent?.runState ?? "idle";
				const optPrompt: OptimisticUserPrompt = {
					id: optId,
					agentId,
					text: command.message,
					imageCount: command.images?.length ?? 0,
					baselineLastEntryId: lastLoadedEntryId(existingThread) ?? null,
					waking:
						runState === "hibernated" ||
						runState === "interrupted" ||
						runState === "queued" ||
						existingThread.speculativePhase !== undefined,
					settled: false,
				};
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(agentId, {
					...existingThread,
					optimisticPrompts: [...currentPrompts, optPrompt],
				});
				entry.agentThreads = nextMap;
				this.#touchThreadLru(entry, agentId);
				optimisticPromptAdded = true;
			} else {
				const latestBaseline = lastLoadedEntryId(existingThread) ?? null;
				const existingOpt = currentPrompts.find((p) => p.id === optId);
				if (existingOpt && !existingOpt.settled && existingOpt.baselineLastEntryId !== latestBaseline) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.set(agentId, {
						...existingThread,
						optimisticPrompts: currentPrompts.map((p) =>
							p.id === optId ? { ...p, baselineLastEntryId: latestBaseline } : p,
						),
					});
					entry.agentThreads = nextMap;
				}
			}
		}

		if (command.type === "set_model" && projectedAgent) {
			const modelLane = agentLane(agentId, "model");
			const m = entry.ledger.begin({
				lane: modelLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "model", provider: command.provider, model: command.modelId },
			});
			trackedLanes.push({ lane: modelLane, seq: m.seq, kind: "model" });
			if (command.thinking) {
				const thinkingLane = agentLane(agentId, "thinking");
				const th = entry.ledger.begin({
					lane: thinkingLane,
					entityKind: "agent",
					entityId: agentId,
					patch: { kind: "thinking", thinking: command.thinking },
				});
				trackedLanes.push({ lane: thinkingLane, seq: th.seq, kind: "thinking" });
			}
			if (command.serviceTier) {
				const tierLane = agentLane(agentId, "serviceTier");
				const t = entry.ledger.begin({
					lane: tierLane,
					entityKind: "agent",
					entityId: agentId,
					patch: { kind: "serviceTier", serviceTier: command.serviceTier },
				});
				trackedLanes.push({ lane: tierLane, seq: t.seq, kind: "serviceTier" });
			}
		} else if (command.type === "set_thinking_level" && projectedAgent) {
			const thinkingLane = agentLane(agentId, "thinking");
			const m = entry.ledger.begin({
				lane: thinkingLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "thinking", thinking: command.level },
			});
			trackedLanes.push({ lane: thinkingLane, seq: m.seq, kind: "thinking" });
		} else if (command.type === "set_service_tier" && projectedAgent) {
			const tierLane = agentLane(agentId, "serviceTier");
			const m = entry.ledger.begin({
				lane: tierLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "serviceTier", serviceTier: command.serviceTier },
			});
			trackedLanes.push({ lane: tierLane, seq: m.seq, kind: "serviceTier" });
		} else if (command.type === "prompt" && projectedAgent) {
			const selfdriveIntent = parseSelfdrivePromptIntent(command.message, hasSelfdriveMode(projectedAgent));
			if (selfdriveIntent !== undefined) {
				const sdLane = agentLane(agentId, "selfdrive");
				const m = entry.ledger.begin({
					lane: sdLane,
					entityKind: "agent",
					entityId: agentId,
					patch: { kind: "selfdrive", enabled: selfdriveIntent },
					isConfirmedBy: (raw) => hasSelfdriveMode(raw as AgentInfo) === selfdriveIntent,
					settleGraceMs: 1_500,
				});
				trackedLanes.push({ lane: sdLane, seq: m.seq, kind: "selfdrive" });
			}
		} else if (command.type === "compact") {
			const compactLane = agentLane(agentId, "compact");
			const m = entry.ledger.begin({
				lane: compactLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "compact", compacting: true },
			});
			trackedLanes.push({ lane: compactLane, seq: m.seq, kind: "compact" });
			startedCompact = true;
			const thread = entry.agentThreads.get(agentId);
			if (thread) {
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(agentId, { ...thread, compacting: true });
				entry.agentThreads = nextMap;
			}
		} else if (command.type === "abort") {
			const abortLane = agentLane(agentId, "abort");
			const m = entry.ledger.begin({
				lane: abortLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "abort", aborting: true },
			});
			trackedLanes.push({ lane: abortLane, seq: m.seq, kind: "abort" });
		} else if (command.type === "new_session" || command.type === "fork" || command.type === "navigate_tree") {
			const thread = entry.agentThreads.get(agentId);
			if (thread) {
				startedRotation = true;
				const nextMap = new Map(entry.agentThreads);
				nextMap.set(agentId, { ...thread, rotating: true });
				entry.agentThreads = nextMap;
			}
		}

		if (trackedLanes.length > 0 || startedRotation || optimisticPromptAdded) {
			this.#reprojectAgents(entry);
			this.#emit();
		}

		let tracked: Promise<AgentCommandResponse> | undefined;
		const run = (async (): Promise<AgentCommandResponse> => {
			try {
				const { response } = await this.#ask(node, "agent.command", { agentId, command });
				let changed = false;

				for (const item of trackedLanes) {
					if (item.kind === "model" && command.type === "set_model") {
						if (entry.ledger.markConfirmed(item.lane, item.seq)) {
							const data = response.data;
							this.#applyConfirmedAgentFields(entry, agentId, {
								provider: typeof data?.provider === "string" ? data.provider : command.provider,
								model: typeof data?.model === "string" ? data.model : command.modelId,
							});
						}
						entry.ledger.confirm(item.lane, item.seq);
						changed = true;
					} else if (item.kind === "serviceTier") {
						if (entry.ledger.markConfirmed(item.lane, item.seq)) {
							const data = response.data;
							const confirmedTier = isServiceTier(data?.serviceTier)
								? data.serviceTier
								: command.type === "set_model"
									? command.serviceTier
									: command.type === "set_service_tier"
										? command.serviceTier
										: undefined;
							if (confirmedTier) {
								this.#applyConfirmedAgentFields(entry, agentId, { serviceTier: confirmedTier });
							}
						}
						entry.ledger.confirm(item.lane, item.seq);
						changed = true;
					} else if (item.kind === "thinking") {
						if (entry.ledger.markConfirmed(item.lane, item.seq)) {
							const data = response.data;
							const confirmedThinking =
								typeof data?.thinking === "string"
									? data.thinking
									: command.type === "set_thinking_level"
										? command.level
										: command.type === "set_model"
											? command.thinking
											: undefined;
							if (confirmedThinking) {
								this.#applyConfirmedAgentFields(entry, agentId, { thinking: confirmedThinking });
							}
						}
						entry.ledger.confirm(item.lane, item.seq);
						changed = true;
					} else if (item.kind === "selfdrive") {
						if (response.data?.disposition === "waiting_ui") {
							entry.ledger.dropLane(item.lane);
						} else {
							entry.ledger.settle(item.lane, item.seq, 1_500);
						}
						changed = true;
					} else if (item.kind === "compact" || item.kind === "abort") {
						entry.ledger.confirm(item.lane, item.seq);
						changed = true;
					}
				}

				if (startedCompact) {
					const thread = entry.agentThreads.get(agentId);
					if (thread?.compacting) {
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(agentId, { ...thread, compacting: false });
						entry.agentThreads = nextMap;
						changed = true;
					}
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
							const marked = (updatedThread.optimisticPrompts ?? []).map((item) =>
								item.id === trackedOptPromptId ? { ...item, settled: true } : item,
							);
							const reconciled = reconcileOptimisticPromptsWithEntries(marked, agentId, updatedThread.entries);
							if (reconciled.matched.length > 0) {
								notifyPromptHandoffs = () => {
									for (const m of reconciled.matched) {
										this.#streamStore.recordHandoffKey(node, agentId, m.entryId, m.promptId, { sync: true });
									}
								};
							}
							updatedThread = {
								...updatedThread,
								optimisticPrompts: reconciled.remaining,
							};
							threadModified = true;
						}
						if (threadModified) {
							const nextMap = new Map(entry.agentThreads);
							nextMap.set(agentId, updatedThread);
							entry.agentThreads = nextMap;
							changed = true;
						}
					}
				}

				if (changed || notifyPromptHandoffs) {
					this.#reprojectAgents(entry);
					if (notifyPromptHandoffs) {
						this.#emitWithStream([notifyPromptHandoffs]);
					} else {
						this.#emit();
					}
				}

				// Atomic `/new`, `/fork`, `navigate_tree` swap: fetch fresh entries before swapping `entries`.
				if (startedRotation) {
					const thread = entry.agentThreads.get(agentId);
					if (thread?.rotating) {
						if (thread.attached && entry.activeAgentAttachments.has(agentId) && this.channel(node)) {
							if (!entry.attachingAgents.has(agentId)) {
								void this.attachAgent(node, agentId, { force: true, resetEntries: true }).catch(() => {});
							}
						} else {
							const nextMap = new Map(entry.agentThreads);
							nextMap.set(agentId, { ...thread, rotating: false });
							entry.agentThreads = nextMap;
							this.#emit();
						}
					}
				}

				return response;
			} catch (error) {
				const errMsg = messageOf(error);
				let rolledBack = false;
				for (const item of trackedLanes) {
					if (entry.ledger.rollback(item.lane, item.seq, errMsg)) {
						rolledBack = true;
					}
				}
				if (startedCompact) {
					const thread = entry.agentThreads.get(agentId);
					if (thread?.compacting) {
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(agentId, { ...thread, compacting: false });
						entry.agentThreads = nextMap;
						rolledBack = true;
					}
				}
				if (startedRotation) {
					const thread = entry.agentThreads.get(agentId);
					if (thread?.rotating) {
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(agentId, { ...thread, rotating: false });
						entry.agentThreads = nextMap;
						rolledBack = true;
					}
				}
				if (trackedOptPromptId) {
					const thread = entry.agentThreads.get(agentId);
					if (thread?.optimisticPrompts?.some((item) => item.id === trackedOptPromptId)) {
						const nextMap = new Map(entry.agentThreads);
						nextMap.set(agentId, {
							...thread,
							optimisticPrompts: thread.optimisticPrompts.filter((item) => item.id !== trackedOptPromptId),
						});
						entry.agentThreads = nextMap;
						rolledBack = true;
					}
				}
				if (rolledBack) {
					this.#reprojectAgents(entry);
					this.#emit();
				}
				throw error;
			} finally {
				if (command.type === "compact" && entry.inFlightCompact.get(agentId) === tracked) {
					entry.inFlightCompact.delete(agentId);
				} else if (command.type === "abort" && entry.inFlightAbort.get(agentId) === tracked) {
					entry.inFlightAbort.delete(agentId);
				}
			}
		})();

		tracked = run;
		if (command.type === "compact") entry.inFlightCompact.set(agentId, run);
		else if (command.type === "abort") entry.inFlightAbort.set(agentId, run);
		return run;
	}

	/**
	 * `agent.set_service_tier`: updates the active `ServiceTier` (`standard` | `fast` | `flex`) on a managed agent.
	 * Degrades gracefully (returns `undefined` without raising a node error) on older daemons that reply with
	 * `unsupported` / unknown-method errors (`COMPATIBILITY.md` §1.2).
	 */
	async setAgentServiceTier(node: string, agentId: string, serviceTier: ServiceTier): Promise<AgentInfo | undefined> {
		const entry = this.#entry(node);
		const lane = agentLane(agentId, "serviceTier");
		const hasAgent = entry.rawAgents.some((a) => a.agentId === agentId);
		const mutation = hasAgent
			? entry.ledger.begin({
					lane,
					entityKind: "agent",
					entityId: agentId,
					patch: { kind: "serviceTier", serviceTier },
				})
			: undefined;
		if (mutation) {
			this.#reprojectAgents(entry);
			this.#emit();
		}
		try {
			const { agent } = await this.#ask(node, "agent.set_service_tier", { agentId, serviceTier });
			const cleaned = cleanAgent(agent);
			if (mutation) {
				const applied = entry.ledger.markConfirmed(lane, mutation.seq);
				entry.ledger.confirm(lane, mutation.seq);
				if (applied) {
					this.#upsertAgent(node, cleaned, { forceEmit: true });
				} else {
					this.#reprojectAgents(entry);
					this.#emit();
				}
			} else {
				this.#upsertAgent(node, cleaned);
			}
			return cleaned;
		} catch (error) {
			const unsupported =
				error instanceof NodeRequestError &&
				(error.code === "unsupported" ||
					error.code === "unknown_method" ||
					error.code === "not_implemented" ||
					/unknown\s+(?:request|method)|unsupported/i.test(error.message));
			if (mutation && entry.ledger.rollback(lane, mutation.seq, unsupported ? undefined : messageOf(error))) {
				this.#reprojectAgents(entry);
				this.#emit();
			}
			if (unsupported) return undefined;
			throw error;
		}
	}

	/**
	 * `agent.respond`: sends an explicit user response for `(agentId, requestId)` (never auto-approved).
	 * Dual-View Persistent Approval Lifecycle (Locked Decision #2):
	 * - t=0ms: removes `requestId` from projected `pendingRequests` (clearing rail/tab amber badges) and
	 *   appends an `in_flight` `ResolvedApprovalRecord` at `anchorEntryId`.
	 * - ACK: transitions `phase -> "settled"`, drops `pendingSnapshot`, and retains the record permanently.
	 * - Error: settles neutrally on `not_found`, or rolls back `in_flight` record restoring `pendingRequests`.
	 */
	async respondAgent(node: string, agentId: string, requestId: string, response: AgentUIResponse): Promise<AgentInfo> {
		const entry = this.#entry(node);
		const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
		const pendingReq = rawAgent?.pendingRequests.find((r) => r.id === requestId);
		const existingThread = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), rawAgent);
		const anchorEntryId = lastLoadedEntryId(existingThread) ?? null;

		const record = buildResolvedApprovalRecord({
			requestId,
			request: pendingReq,
			response,
			anchorEntryId,
			now: entry.ledger.now(),
			wallNow: entry.ledger.wallNow(),
		});

		const lane = agentLane(agentId, `respond:${requestId}`);
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "agent",
			entityId: agentId,
			patch: { kind: "respond", requestId },
		});

		const prevResolved = (existingThread.resolvedApprovals ?? []).filter((r) => r.requestId !== requestId);
		const nextResolved = [...prevResolved, record];
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, { ...existingThread, resolvedApprovals: nextResolved });
		entry.agentThreads = nextMap;
		this.#touchThreadLru(entry, agentId);
		this.#reprojectAgents(entry);

		// Sync projected `runState` onto the thread immediately so thread header clears `waiting_approval` at 0ms.
		const projectedNow = entry.agents.find((a) => a.agentId === agentId);
		if (projectedNow && projectedNow.runState !== existingThread.runState) {
			const syncedMap = new Map(entry.agentThreads);
			syncedMap.set(agentId, { ...nextMap.get(agentId)!, runState: projectedNow.runState });
			entry.agentThreads = syncedMap;
		}
		this.#emit();

		try {
			const { agent } = await this.#ask(node, "agent.respond", { agentId, requestId, response });
			const cleaned = cleanAgent(agent);
			entry.ledger.confirm(lane, mutation.seq);
			const latestThread = entry.agentThreads.get(agentId);
			if (latestThread?.resolvedApprovals?.some((r) => r.requestId === requestId)) {
				const settledList = latestThread.resolvedApprovals.map((r) =>
					r.requestId === requestId ? settleApprovalRecord(r) : r,
				);
				const updatedMap = new Map(entry.agentThreads);
				updatedMap.set(agentId, { ...latestThread, resolvedApprovals: settledList });
				entry.agentThreads = updatedMap;
			}
			this.#upsertAgent(node, cleaned, { forceEmit: true });
			return cleaned;
		} catch (error) {
			const isNotFound = error instanceof NodeRequestError && error.code === "not_found";
			const latestThread = entry.agentThreads.get(agentId);
			if (isNotFound) {
				entry.ledger.confirm(lane, mutation.seq);
				// Prune expired/already-resolved request from rawAgent too.
				const rawIdx = entry.rawAgents.findIndex((a) => a.agentId === agentId);
				if (rawIdx >= 0) {
					const raw = entry.rawAgents[rawIdx]!;
					if (raw.pendingRequests.some((r) => r.id === requestId)) {
						const remaining = raw.pendingRequests.filter((r) => r.id !== requestId);
						entry.rawAgents = entry.rawAgents.map((item, i) =>
							i === rawIdx
								? {
										...raw,
										pendingRequests: remaining,
										...(remaining.length === 0 && raw.runState === "waiting_approval"
											? { runState: "idle" as const }
											: {}),
									}
								: item,
						);
					}
				}
				if (latestThread?.resolvedApprovals?.some((r) => r.requestId === requestId)) {
					const settledList = latestThread.resolvedApprovals.map((r) =>
						r.requestId === requestId ? settleApprovalRecordNotFound(r, entry.ledger.wallNow()) : r,
					);
					const updatedMap = new Map(entry.agentThreads);
					updatedMap.set(agentId, { ...latestThread, resolvedApprovals: settledList });
					entry.agentThreads = updatedMap;
				}
				this.#reprojectAgents(entry);
				const projectedAfter = entry.agents.find((a) => a.agentId === agentId);
				const curThread = entry.agentThreads.get(agentId);
				if (curThread && projectedAfter && curThread.runState !== projectedAfter.runState) {
					const updatedMap = new Map(entry.agentThreads);
					updatedMap.set(agentId, { ...curThread, runState: projectedAfter.runState });
					entry.agentThreads = updatedMap;
				}
				this.#emit();
				throw error;
			}

			// Transient/network error: remove the `in_flight` record so `pendingRequests` + `waiting_approval` restore cleanly.
			entry.ledger.rollback(lane, mutation.seq, messageOf(error));
			if (latestThread?.resolvedApprovals?.some((r) => r.requestId === requestId && r.phase === "in_flight")) {
				const filtered = latestThread.resolvedApprovals.filter((r) => r.requestId !== requestId);
				const updatedMap = new Map(entry.agentThreads);
				updatedMap.set(agentId, { ...latestThread, resolvedApprovals: filtered });
				entry.agentThreads = updatedMap;
			}
			this.#reprojectAgents(entry);
			const projectedAfter = entry.agents.find((a) => a.agentId === agentId);
			const curThread = entry.agentThreads.get(agentId);
			if (curThread && projectedAfter && curThread.runState !== projectedAfter.runState) {
				const updatedMap = new Map(entry.agentThreads);
				updatedMap.set(agentId, { ...curThread, runState: projectedAfter.runState });
				entry.agentThreads = updatedMap;
			}
			this.#emit();
			throw error;
		}
	}

	/**
	 * `agent.archive`: toggles Workspace visibility and/or pin with 0ms optimistic projection,
	 * single-flight coalescing, and seq-guarded rollback on error.
	 */
	async archiveAgent(node: string, agentId: string, archived: boolean, pinned?: boolean): Promise<AgentInfo> {
		const entry = this.#entry(node);
		const projected = entry.agents.find((a) => a.agentId === agentId);
		const aLane = agentLane(agentId, "archive");
		const pLane = agentLane(agentId, "pin");

		if (!projected || projected.archived !== archived || pinned === undefined) {
			entry.ledger.begin({
				lane: aLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "archive", archived },
			});
		}
		if (pinned !== undefined) {
			entry.ledger.begin({
				lane: pLane,
				entityKind: "agent",
				entityId: agentId,
				patch: { kind: "pin", pinned },
			});
		}
		this.#reprojectAgents(entry);
		this.#emit();

		let coalescer = entry.archiveCoalescers.get(agentId);
		if (!coalescer) {
			coalescer = { inFlight: false, dirty: false, includePinned: false, pendingWaiters: [] };
			entry.archiveCoalescers.set(agentId, coalescer);
		}
		if (pinned !== undefined) coalescer.includePinned = true;

		const resultPromise = new Promise<AgentInfo>((resolve, reject) => {
			coalescer!.pendingWaiters.push({ resolve, reject });
		});

		if (coalescer.inFlight) {
			coalescer.dirty = true;
			return resultPromise;
		}

		void this.#drainArchiveCoalescer(node, entry, agentId, coalescer);
		return resultPromise;
	}

	/** Computes `!projected.pinned` against the latest projected state (immune to stale React closures). */
	toggleAgentPin(node: string, agentId: string): Promise<AgentInfo> {
		const entry = this.#entry(node);
		const projected = entry.agents.find((a) => a.agentId === agentId);
		return this.archiveAgent(node, agentId, projected?.archived ?? false, !(projected?.pinned ?? false));
	}

	async #drainArchiveCoalescer(
		node: string,
		entry: NodeEntry,
		agentId: string,
		coalescer: ArchiveCoalescerState,
	): Promise<void> {
		coalescer.inFlight = true;
		const aLane = agentLane(agentId, "archive");
		const pLane = agentLane(agentId, "pin");
		try {
			while (true) {
				coalescer.dirty = false;
				const waiters = coalescer.pendingWaiters.splice(0);
				const sendPinned = coalescer.includePinned || entry.ledger.get(pLane) !== undefined;
				coalescer.includePinned = false;

				const projected = entry.agents.find((a) => a.agentId === agentId);
				const raw = entry.rawAgents.find((a) => a.agentId === agentId);
				const activeArchive = entry.ledger.get(aLane);
				const activePin = entry.ledger.get(pLane);
				const desiredArchived =
					activeArchive?.patch.kind === "archive"
						? activeArchive.patch.archived
						: (projected?.archived ?? raw?.archived ?? false);
				const desiredPinned =
					activePin?.patch.kind === "pin" ? activePin.patch.pinned : (projected?.pinned ?? raw?.pinned ?? false);
				const sentArchiveSeq = activeArchive?.seq;
				const sentPinSeq = activePin?.seq;

				try {
					const { agent } = await this.#ask(node, "agent.archive", {
						agentId,
						archived: desiredArchived,
						...(sendPinned ? { pinned: desiredPinned } : {}),
					});
					const cleaned = cleanAgent(agent);
					if (sentArchiveSeq !== undefined) entry.ledger.confirm(aLane, sentArchiveSeq);
					if (sentPinSeq !== undefined) entry.ledger.confirm(pLane, sentPinSeq);
					this.#upsertAgent(node, cleaned, { forceEmit: true });
					for (const waiter of waiters) waiter.resolve(cleaned);
				} catch (error) {
					const errMsg = messageOf(error);
					let rolledBack = false;
					if (sentArchiveSeq !== undefined && entry.ledger.rollback(aLane, sentArchiveSeq, errMsg)) {
						rolledBack = true;
					}
					if (sentPinSeq !== undefined && entry.ledger.rollback(pLane, sentPinSeq, errMsg)) {
						rolledBack = true;
					}
					if (rolledBack) {
						this.#reprojectAgents(entry);
						this.#emit();
					}
					for (const waiter of waiters) waiter.reject(error);
				}

				if (!coalescer.dirty && coalescer.pendingWaiters.length === 0) break;
			}
		} finally {
			coalescer.inFlight = false;
			if (entry.archiveCoalescers.get(agentId) === coalescer && !coalescer.dirty && coalescer.pendingWaiters.length === 0) {
				entry.archiveCoalescers.delete(agentId);
			}
		}
	}

	/** `agent.resume`: header-verified resume of a historical session on its origin node (`origin_unavailable` if missing). */
	async resumeAgent(node: string, sessionId: string): Promise<AgentInfo> {
		const { agent } = await this.#ask(node, "agent.resume", { sessionId });
		const cleaned = cleanAgent(agent);
		this.#upsertAgent(node, cleaned);
		return cleaned;
	}

	/**
	 * `agent.delete`: admin-only deletion of local `.jsonl` lineage after owner-first `DELETE /api/v1/sessions/:id`.
	 * Optimistically tombstones matching rows at 0ms (before any optional `beforeNodeDelete` server DELETE step)
	 * and restores them cleanly at their exact index if either step fails.
	 */
	async deleteAgent(
		node: string,
		sessionId: string,
		options?: { beforeNodeDelete?: () => Promise<void> },
	): Promise<Results["agent.delete"]> {
		const entry = this.#entry(node);
		const matchingIds = entry.rawAgents
			.filter((a) => a.sessionId === sessionId || a.rootSessionId === sessionId)
			.map((a) => a.agentId);
		const tombstones: Array<{ agentId: string; lane: string; seq: number }> = [];
		for (const id of matchingIds) {
			const lane = agentLane(id, "delete");
			const m = entry.ledger.begin({
				lane,
				entityKind: "agent",
				entityId: id,
				patch: { kind: "delete", deleted: true },
			});
			tombstones.push({ agentId: id, lane, seq: m.seq });
		}
		if (tombstones.length > 0) {
			this.#reprojectAgents(entry);
			this.#emit();
		}

		try {
			if (options?.beforeNodeDelete) {
				await options.beforeNodeDelete();
			}
			const res = await this.#ask(node, "agent.delete", { sessionId });
			const removedIds = new Set<string>([
				...matchingIds,
				...entry.rawAgents.filter((a) => a.sessionId === sessionId || a.rootSessionId === sessionId).map((a) => a.agentId),
			]);
			for (const t of tombstones) {
				entry.ledger.confirm(t.lane, t.seq);
			}
			if (removedIds.size > 0) {
				entry.rawAgents = entry.rawAgents.filter((a) => !removedIds.has(a.agentId));
				const nextMap = new Map(entry.agentThreads);
				for (const id of removedIds) {
					this.#cancelGraceDetach(entry, id);
					entry.ledger.clearEntity("agent", id);
					entry.activeAgentAttachments.delete(id);
					entry.attachingAgents.delete(id);
					entry.prefetchingAgents.delete(id);
					entry.agentSyncAttemptedLeaf.delete(id);
					entry.prewarmInFlight.delete(id);
					entry.prewarmCooldownUntil.delete(id);
					entry.threadLru.delete(id);
					nextMap.delete(id);
					this.#streamStore.deleteAgent(node, id);
				}
				entry.agentThreads = nextMap;
				this.#reprojectAgents(entry);
				this.#emit();
			}
			return res;
		} catch (error) {
			const errMsg = messageOf(error);
			let restored = false;
			for (const t of tombstones) {
				if (entry.ledger.rollback(t.lane, t.seq, errMsg)) restored = true;
			}
			if (restored) {
				this.#reprojectAgents(entry);
				this.#emit();
			}
			throw error;
		}
	}

	/** `agent.stop`: stops a running agent worker (`SIGTERM` -> `SIGKILL` escalation on daemon). */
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

	/** RFC-008 `agent.stopTask`: stops a descendant task with idempotent in-flight dedup & ledger tracking. */
	async stopAgentTask(node: string, agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> {
		const entry = this.#entry(node);
		const targetKey = stopTaskTargetKey(target);
		const dedupKey = `${agentId}\0${targetKey}`;
		const existing = entry.inFlightStopTask.get(dedupKey);
		if (existing) return existing;

		const lane = agentLane(agentId, `stopTask:${targetKey}`);
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "agent",
			entityId: agentId,
			patch: { kind: "stopTask", targetKey },
		});
		this.#reprojectAgents(entry);
		this.#emit();

		let trackedStop: Promise<AgentStopTaskResult> | undefined;
		const run = (async (): Promise<AgentStopTaskResult> => {
			try {
				const result = await this.#ask(node, "agent.stopTask", { agentId, target });
				entry.ledger.confirm(lane, mutation.seq);
				this.#reprojectAgents(entry);
				this.#emit();
				return result;
			} catch (error) {
				entry.ledger.rollback(lane, mutation.seq, messageOf(error));
				this.#reprojectAgents(entry);
				this.#emit();
				throw error;
			} finally {
				if (entry.inFlightStopTask.get(dedupKey) === trackedStop) {
					entry.inFlightStopTask.delete(dedupKey);
				}
			}
		})();

		trackedStop = run;
		entry.inFlightStopTask.set(dedupKey, run);
		return run;
	}

	/** RFC-008 `conversation.spawn` returning full `"agent.fast_spawn"` metadata (`attached`, `promptAccepted`, `availableCommands`, `clientNonce`). */
	async spawnConversationDetailed(
		node: string,
		params: Requests["conversation.spawn"] = {},
		options?: SpawnSpeculativeOptions,
	): Promise<SpawnAgentDetailedResult> {
		const spawnChannel = this.channel(node);
		const res = await this.#ask(node, "conversation.spawn", params);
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
			this.#applyFastSpawnAttachState(node, entry, cleaned, { ...(cmds ? { incomingCommands: cmds } : {}) });
		}
		this.#upsertAgent(node, cleaned, {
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

	/** RFC-008 `conversation.spawn`: starts an isolated repo-less Conversation on a capable node. */
	async spawnConversation(
		node: string,
		params: Requests["conversation.spawn"] = {},
		options?: SpawnSpeculativeOptions,
	): Promise<AgentInfo> {
		const res = await this.spawnConversationDetailed(node, params, options);
		return res.agent;
	}

	/**
	 * RFC-008 `conversation.updateTools`: updates active `conversationTools` with 0ms per-tool optimistic lanes
	 * and a single-flight coalescer so rapid multi-tool toggles (e.g. Memory then Web) never clobber each other.
	 */
	async updateConversationTools(node: string, agentId: string, conversationTools: ConversationTools): Promise<AgentInfo> {
		const entry = this.#entry(node);
		const projected = entry.agents.find((a) => a.agentId === agentId);
		const currentTools = projected?.conversationTools ?? DEFAULT_CONVERSATION_TOOLS;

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
		this.#reprojectAgents(entry);
		this.#emit();

		let coalescer = entry.toolsCoalescers.get(agentId);
		if (!coalescer) {
			coalescer = { inFlight: false, dirty: false, pendingWaiters: [] };
			entry.toolsCoalescers.set(agentId, coalescer);
		}

		const resultPromise = new Promise<AgentInfo>((resolve, reject) => {
			coalescer!.pendingWaiters.push({ resolve, reject });
		});

		if (coalescer.inFlight) {
			coalescer.dirty = true;
			return resultPromise;
		}

		void this.#drainToolsCoalescer(node, entry, agentId, coalescer, conversationTools);
		return resultPromise;
	}

	/** Convenience single-tool toggle computed against latest projected `conversationTools` (immune to stale closures). */
	toggleConversationTool(node: string, agentId: string, tool: keyof ConversationTools): Promise<AgentInfo> {
		const entry = this.#entry(node);
		const projected = entry.agents.find((a) => a.agentId === agentId);
		const base = projected?.conversationTools ?? DEFAULT_CONVERSATION_TOOLS;
		return this.updateConversationTools(node, agentId, { ...base, [tool]: !base[tool] });
	}

	async #drainToolsCoalescer(
		node: string,
		entry: NodeEntry,
		agentId: string,
		coalescer: ToolsCoalescerState,
		fallbackTools: ConversationTools,
	): Promise<void> {
		coalescer.inFlight = true;
		try {
			while (true) {
				coalescer.dirty = false;
				const waiters = coalescer.pendingWaiters.splice(0);
				const projected = entry.agents.find((a) => a.agentId === agentId);
				const desired: ConversationTools = {
					...(projected?.conversationTools ?? fallbackTools),
				};
				const sentSeqs: Array<{ lane: string; seq: number }> = [];
				for (const key of CONVERSATION_TOOL_KEYS) {
					const lane = agentLane(agentId, `conversationTools:${key}`);
					const active = entry.ledger.get(lane);
					if (active) {
						sentSeqs.push({ lane, seq: active.seq });
					}
				}

				try {
					const { agent } = await this.#ask(node, "conversation.updateTools", {
						agentId,
						conversationTools: desired,
					});
					const cleaned = cleanAgent(agent);
					for (const item of sentSeqs) {
						entry.ledger.confirm(item.lane, item.seq);
					}
					this.#upsertAgent(node, cleaned, { forceEmit: true });
					for (const waiter of waiters) waiter.resolve(cleaned);
				} catch (error) {
					const errMsg = messageOf(error);
					let rolledBack = false;
					for (const item of sentSeqs) {
						if (entry.ledger.rollback(item.lane, item.seq, errMsg)) {
							rolledBack = true;
						}
					}
					if (rolledBack) {
						this.#reprojectAgents(entry);
						this.#emit();
					}
					for (const waiter of waiters) waiter.reject(error);
				}

				if (!coalescer.dirty && coalescer.pendingWaiters.length === 0) break;
			}
		} finally {
			coalescer.inFlight = false;
			if (entry.toolsCoalescers.get(agentId) === coalescer && !coalescer.dirty && coalescer.pendingWaiters.length === 0) {
				entry.toolsCoalescers.delete(agentId);
			}
		}
	}

	/** Updates the local cached `workspaceId` on a coding Agent right after server-authoritative `PUT /api/v1/workspaces/agents/...`. */
	setAgentWorkspaceLocal(node: string, agentId: string, workspaceId: string | null): void {
		const entry = this.#entries.get(node);
		if (!entry) return;
		const index = entry.rawAgents.findIndex((item) => item.agentId === agentId);
		if (index < 0) return;
		entry.rawAgents = entry.rawAgents.map((item, i) => {
			if (i !== index || item.kind === "conversation") return item;
			const { workspaceId: _old, ...rest } = item;
			return workspaceId ? { ...rest, workspaceId } : rest;
		});
		this.#reprojectAgents(entry);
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
			entry.rawCheckouts = [];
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

	/** `checkout.hide` ("Remove from Workspace"); `unhideCheckout` undoes it. Optimistic at 0ms with rollback on error. */
	async hideCheckout(node: string, checkoutId: string): Promise<void> {
		const entry = this.#entry(node);
		const lane = checkoutLane(checkoutId, "hide");
		const mutation = entry.ledger.begin({
			lane,
			entityKind: "checkout",
			entityId: checkoutId,
			patch: { kind: "checkoutHide", hidden: true },
		});
		this.#reprojectCheckouts(entry);
		this.#emit();
		try {
			await this.#ask(node, "checkout.hide", { checkoutId });
			entry.ledger.confirm(lane, mutation.seq);
			if (entry.rawCheckouts) {
				entry.rawCheckouts = entry.rawCheckouts.filter((item) => item.id !== checkoutId);
			}
			this.#reprojectCheckouts(entry);
			this.#emit();
		} catch (error) {
			if (entry.ledger.rollback(lane, mutation.seq)) {
				this.#reprojectCheckouts(entry);
				this.#emit();
			}
			throw error;
		}
	}

	async unhideCheckout(node: string, checkoutId: string): Promise<Checkout> {
		const { checkout } = await this.#ask(node, "checkout.unhide", { checkoutId });
		this.#upsertCheckout(node, checkout);
		return checkout;
	}

	/** `checkout.update`: the node's name for a checkout (null clears it), or its settings, replaced whole (0ms optimistic rename). */
	async updateCheckout(node: string, checkoutId: string, change: { name?: string | null; settings?: CheckoutSettings }): Promise<Checkout> {
		const entry = this.#entry(node);
		const lane = checkoutLane(checkoutId, "name");
		const mutation =
			change.name !== undefined
				? entry.ledger.begin({
						lane,
						entityKind: "checkout",
						entityId: checkoutId,
						patch: { kind: "checkoutName", name: change.name },
					})
				: undefined;
		if (mutation) {
			this.#reprojectCheckouts(entry);
			this.#emit();
		}
		try {
			const { checkout } = await this.#ask(node, "checkout.update", { checkoutId, ...change });
			if (mutation) entry.ledger.confirm(lane, mutation.seq);
			this.#upsertCheckout(node, checkout);
			return checkout;
		} catch (error) {
			if (mutation && entry.ledger.rollback(lane, mutation.seq)) {
				this.#reprojectCheckouts(entry);
				this.#emit();
			}
			throw error;
		}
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
		entry.rawCheckouts = checkouts;
		entry.checkoutsTruncated = truncated;
		this.#reprojectCheckouts(entry);
		this.#emit();
	}

	/** A checkout a reply answered, in its place in the list (by name, case aside, then path), as the node orders it. */
	#upsertCheckout(node: string, checkout: Checkout): void {
		const entry = this.#entry(node);
		const rest = (entry.rawCheckouts ?? []).filter((item) => item.id !== checkout.id);
		entry.rawCheckouts = [...rest, checkout].sort(compareCheckouts);
		this.#reprojectCheckouts(entry);
		this.#emit();
	}

	#buildProjectedAgents(entry: NodeEntry): AgentInfo[] {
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

	#reprojectAgents(entry: NodeEntry): void {
		entry.agents = this.#buildProjectedAgents(entry);
		entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
	}

	#reprojectTerminals(entry: NodeEntry): void {
		entry.terminals = projectTerminals(entry.rawTerminals, entry.ledger);
	}

	#reprojectCheckouts(entry: NodeEntry): void {
		entry.checkouts = entry.rawCheckouts ? projectCheckouts(entry.rawCheckouts, entry.ledger) : undefined;
	}

	#upsertRawAgent(entry: NodeEntry, agent: AgentInfo): void {
		const idx = entry.rawAgents.findIndex((item) => item.agentId === agent.agentId);
		entry.rawAgents = idx < 0 ? [agent, ...entry.rawAgents] : entry.rawAgents.map((item, i) => (i === idx ? agent : item));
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
			const created: NodeEntry = {
				link: { kind: "idle" },
				rawTerminals: [],
				terminals: [],
				rawAgents: [],
				agents: [],
				agentMutationMeta: new Map(),
				ledger: new OptimisticLedger({
					onExpire: () => {
						if (this.#disposed) return;
						this.#reprojectAgents(created);
						this.#reprojectTerminals(created);
						this.#reprojectCheckouts(created);
						this.#emit();
					},
				}),
				agentThreads: new Map(),
				threadLru: new Set(),
				activeAgentAttachments: new Set(),
				graceDetachTimers: new Map(),
				attachingAgents: new Map(),
				prefetchingAgents: new Map(),
				agentSyncAttemptedLeaf: new Map(),
				toolsCoalescers: new Map(),
				archiveCoalescers: new Map(),
				inFlightCompact: new Map(),
				inFlightAbort: new Map(),
				inFlightStopTask: new Map(),
				speculativeByPendingId: new Map(),
				pendingByNonce: new Map(),
				promotedByNonce: new Map(),
				initialPromptByNonce: new Map(),
				speculativeAliases: new Map(),
				cancelledNonces: new Set(),
				bootstrapPendingAgents: new Set(),
				bootstrapQueues: new Map(),
				prewarmInFlight: new Set(),
				prewarmCooldownUntil: new Map(),
				epoch: 0,
				handshakeRetries: 0,
			};
			entry = created;
			this.#entries.set(node, entry);
		}
		return entry;
	}

	#markThreadsDetached(entry: NodeEntry): void {
		this.#clearAllGraceTimers(entry);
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
					if (
						entry.channel ||
						entry.link.kind !== "idle" ||
						entry.rawTerminals.length > 0 ||
						entry.rawAgents.length > 0 ||
						entry.rawCheckouts
					) {
						this.#drop(entry, "closed");
						entry.link = { kind: "idle" };
						entry.rawTerminals = [];
						entry.terminals = [];
						entry.rawAgents = [];
						entry.agents = [];
						entry.agentMutationMeta = new Map();
						entry.ledger.clear();
						entry.agentThreads = new Map();
						entry.threadLru.clear();
						entry.activeAgentAttachments.clear();
						entry.speculativeByPendingId.clear();
						entry.pendingByNonce.clear();
						entry.promotedByNonce.clear();
						entry.initialPromptByNonce.clear();
						entry.speculativeAliases.clear();
						entry.cancelledNonces.clear();
						entry.prewarmInFlight.clear();
						entry.prewarmCooldownUntil.clear();
						entry.cachedCapabilities = undefined;
						this.#streamStore.clearNode(id);
						entry.rawCheckouts = undefined;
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
			const index = entry.rawTerminals.findIndex((item) => item.terminalId === terminalId);
			if (index < 0) return;
			entry.rawTerminals = entry.rawTerminals.map((item, i) => (i === index ? change(item) : item));
			this.#reprojectTerminals(entry);
			this.#emit();
		};
		switch (event.type) {
			case "fs.changed":
				if (entry.files) {
					sharedFileListCache.markAllStale(entry.files);
				}
				return;
			case "term.created":
				this.#added(node, event.terminal);
				return;
			case "term.removed":
				entry.rawTerminals = entry.rawTerminals.filter((item) => item.terminalId !== event.terminalId);
				entry.ledger.clearEntity("terminal", event.terminalId);
				this.#reprojectTerminals(entry);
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
			case "agent.created": {
				const incomingCommands = extractAvailableCommands(event) ?? extractAvailableCommands(event.agent);
				const cleaned = cleanAgent(event.agent);
				const eventNonce =
					typeof event.clientNonce === "string" && event.clientNonce.length > 0 ? event.clientNonce : undefined;
				if (eventNonce && (entry.pendingByNonce.has(eventNonce) || entry.cancelledNonces.has(eventNonce) || entry.promotedByNonce.has(eventNonce))) {
					this.promoteSpeculativeThread(node, eventNonce, cleaned, {
						...(incomingCommands ? { incomingCommands } : {}),
					});
					return;
				}
				// N-1 daemon fallback (no `clientNonce` echoed on `agent.created`): if there is a unique
				// in-flight `spawning` speculative record matching `(kind, cwd)` for a brand-new `agentId`,
				// promote atomically so zero duplicate rail rows ever appear before `agent.spawn` replies.
				if (!eventNonce && entry.speculativeByPendingId.size > 0 && !entry.rawAgents.some((a) => a.agentId === cleaned.agentId)) {
					const isConv = cleaned.kind === "conversation";
					const cleanedCwd = normalizeSpeculativePath(cleaned.cwd);
					const candidates: SpeculativeThreadRecord[] = [];
					for (const rec of entry.speculativeByPendingId.values()) {
						if (rec.cancelled || rec.phase !== "spawning") continue;
						if ((rec.agent.kind === "conversation") !== isConv) continue;
						if (!isConv && normalizeSpeculativePath(rec.agent.cwd) !== cleanedCwd) continue;
						candidates.push(rec);
					}
					if (candidates.length === 1) {
						this.promoteSpeculativeThread(node, candidates[0]!.nonce, cleaned, {
							...(incomingCommands ? { incomingCommands } : {}),
						});
						return;
					}
				}
				this.#upsertAgent(node, cleaned, {
					...(incomingCommands ? { incomingCommands } : {}),
				});
				return;
			}
			case "agent.status": {
				const incomingCommands = extractAvailableCommands(event) ?? extractAvailableCommands(event.agent);
				this.#upsertAgent(node, cleanAgent(event.agent), {
					...(incomingCommands ? { incomingCommands } : {}),
				});
				return;
			}
			case "agent.removed": {
				this.#cancelGraceDetach(entry, event.agentId);
				entry.ledger.clearEntity("agent", event.agentId);
				entry.rawAgents = entry.rawAgents.filter((item) => item.agentId !== event.agentId);
				entry.activeAgentAttachments.delete(event.agentId);
				entry.attachingAgents.delete(event.agentId);
				entry.prefetchingAgents.delete(event.agentId);
				entry.agentSyncAttemptedLeaf.delete(event.agentId);
				entry.prewarmInFlight.delete(event.agentId);
				entry.prewarmCooldownUntil.delete(event.agentId);
				entry.threadLru.delete(event.agentId);
				if (entry.agentThreads.has(event.agentId)) {
					const nextMap = new Map(entry.agentThreads);
					nextMap.delete(event.agentId);
					entry.agentThreads = nextMap;
				}
				this.#streamStore.deleteAgent(node, event.agentId);
				this.#reprojectAgents(entry);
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
		const index = entry.rawTerminals.findIndex((item) => item.terminalId === info.terminalId);
		entry.rawTerminals =
			index < 0 ? [info, ...entry.rawTerminals] : entry.rawTerminals.map((item, i) => (i === index ? info : item));
		this.#reprojectTerminals(entry);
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

	#upsertAgent(
		node: string,
		agent: AgentInfo,
		options: { incomingCommands?: AgentSlashCommand[]; forceEmit?: boolean } = {},
	): void {
		const { incomingCommands, forceEmit = false } = options;
		const entry = this.#entry(node);
		const prevRaw = entry.rawAgents.find((item) => item.agentId === agent.agentId);
		if (prevRaw && prevRaw.runState !== "hibernated" && agent.runState === "hibernated") {
			entry.prewarmCooldownUntil.delete(agent.agentId);
		}
		const prevProjected = entry.agents.find((item) => item.agentId === agent.agentId);
		const existingThread = entry.agentThreads.get(agent.agentId);
		const reconciledLedger = entry.ledger.reconcile("agent", agent.agentId, agent);
		this.#upsertRawAgent(entry, agent);

		const agentKind: AgentKind = agent.kind === "conversation" ? "conversation" : "agent";
		const learnedChanged =
			incomingCommands && incomingCommands.length > 0 ? this.#learnedCommands.learn(node, agentKind, incomingCommands) : false;

		const nextAgents = this.#buildProjectedAgents(entry);
		const effectiveAgent = nextAgents.find((item) => item.agentId === agent.agentId);

		// Agent is currently hidden by an active `delete` tombstone: keep `rawAgents` fresh without un-hiding.
		if (!effectiveAgent) {
			entry.agents = nextAgents;
			entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
			if (forceEmit || reconciledLedger || learnedChanged) this.#emit();
			return;
		}

		const commandsChanged =
			incomingCommands !== undefined &&
			existingThread !== undefined &&
			!slashCommandsEqual(existingThread.availableCommands, incomingCommands);

		if (
			!forceEmit &&
			prevProjected &&
			!reconciledLedger &&
			!learnedChanged &&
			!commandsChanged &&
			agentStructuralEqual(prevProjected, effectiveAgent)
		) {
			const threadInSync =
				!existingThread ||
				(existingThread.runState === effectiveAgent.runState &&
					existingThread.generation === effectiveAgent.generation &&
					(!effectiveAgent.sessionId || existingThread.sessionId === effectiveAgent.sessionId) &&
					(effectiveAgent.leafId === null || existingThread.leafId === effectiveAgent.leafId));
			if (threadInSync) {
				// Telemetry/contextUsage/updatedAt-only update: isolate into AgentStreamStore (rAF-batched)
				// and keep `entry.agents` updated for future structural emits without calling root `#emit()`.
				if (
					prevProjected.updatedAt !== effectiveAgent.updatedAt ||
					prevProjected.telemetry !== effectiveAgent.telemetry ||
					prevProjected.contextUsage !== effectiveAgent.contextUsage
				) {
					entry.agents = nextAgents;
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

		entry.agents = nextAgents;
		entry.agentMutationMeta = entry.ledger.buildAgentMutationMetaMap();
		let triggerResyncForRotation = false;
		let catchUpLeafId: string | undefined;
		let notifyStream: (() => void) | null = null;
		if (existingThread) {
			const rotatedSession = Boolean(
				effectiveAgent.sessionId && existingThread.sessionId && effectiveAgent.sessionId !== existingThread.sessionId,
			);
			const nextCommands = incomingCommands !== undefined ? incomingCommands : existingThread.availableCommands;
			const nextLastKnown =
				incomingCommands && incomingCommands.length > 0 ? incomingCommands : existingThread.lastKnownCommands;
			const nextMap = new Map(entry.agentThreads);
			if (rotatedSession) {
				entry.agentSyncAttemptedLeaf.delete(effectiveAgent.agentId);
				notifyStream = this.#streamStore.prepareHandoffSync(node, effectiveAgent.agentId, {
					clearsStreaming: true,
					clearsBash: true,
				});
				const canAtomicSwap = existingThread.attached && entry.activeAgentAttachments.has(effectiveAgent.agentId) && Boolean(this.channel(node));
				if (canAtomicSwap) {
					// Atomic `/new` & `/fork` session swap: keep existing entries visible while fetching fresh ones (0 blank flash).
					nextMap.set(effectiveAgent.agentId, {
						...existingThread,
						generation: effectiveAgent.generation,
						sessionId: effectiveAgent.sessionId,
						leafId: effectiveAgent.leafId ?? null,
						rotating: true,
						streamingMessages: [],
						bashExecutions: [],
						runState: effectiveAgent.runState,
						...(effectiveAgent.runState !== "interrupted" ? { hostExit: undefined } : {}),
						...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
						...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
					});
					triggerResyncForRotation = true;
				} else {
					nextMap.set(effectiveAgent.agentId, {
						...existingThread,
						generation: effectiveAgent.generation,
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
						runState: effectiveAgent.runState,
						...(effectiveAgent.runState !== "interrupted" ? { hostExit: undefined } : {}),
						...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
						...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
					});
				}
			} else {
				const nextLeafId = effectiveAgent.leafId ?? existingThread.leafId;
				const nextSpeculativePhase: SpeculativePhase | undefined =
					existingThread.speculativePhase === undefined
						? undefined
						: effectiveAgent.runState === "queued"
							? "queued"
							: effectiveAgent.runState === "idle" ||
								  effectiveAgent.runState === "waiting_input" ||
								  effectiveAgent.runState === "waiting_approval" ||
								  effectiveAgent.runState === "interrupted" ||
								  effectiveAgent.runState === "hibernated"
								? undefined
								: existingThread.speculativePhase;
				nextMap.set(effectiveAgent.agentId, {
					...existingThread,
					generation: effectiveAgent.generation,
					sessionId: effectiveAgent.sessionId || existingThread.sessionId,
					leafId: nextLeafId,
					runState: effectiveAgent.runState,
					speculativePhase: nextSpeculativePhase,
					...(effectiveAgent.runState !== "interrupted" ? { hostExit: undefined } : {}),
					...(nextCommands !== undefined ? { availableCommands: nextCommands } : {}),
					...(nextLastKnown !== undefined ? { lastKnownCommands: nextLastKnown } : {}),
				});
				if (
					effectiveAgent.runState === "idle" &&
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
		if (triggerResyncForRotation && this.channel(node) && !entry.attachingAgents.has(effectiveAgent.agentId)) {
			void this.attachAgent(node, effectiveAgent.agentId, { force: true, resetEntries: true }).catch(() => {});
		} else if (catchUpLeafId) {
			this.#maybeCatchUpThread(node, effectiveAgent.agentId, catchUpLeafId);
		}
	}

	#applyAgentEvent(node: string, agentId: string, event: AgentEventPayload): void {
		// High-frequency ephemeral stream, descendant telemetry, & cache invalidation events update ONLY
		// AgentStreamStore / FileListCache and never trigger a root NodesSnapshot clone / emit.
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
			case "tool_execution_end": {
				const toolName = typeof event.toolName === "string" ? event.toolName.trim().toLowerCase() : "";
				if (FS_MUTATING_TOOLS.has(toolName)) {
					const entry = this.#entries.get(node);
					if (entry?.files) {
						const home = entry.link.kind === "ready" ? entry.link.welcome.home : undefined;
						const cwd = entry.rawAgents.find((a) => a.agentId === agentId)?.cwd;
						sharedFileListCache.markStale(entry.files, cwd, home ? { home } : undefined);
					}
				}
				return;
			}
		}

		const entry = this.#entry(node);
		const rawAgent = entry.rawAgents.find((a) => a.agentId === agentId);
		const existing = entry.agentThreads.get(agentId) ?? emptyThread(agentId, entry.activeAgentAttachments.has(agentId), rawAgent);
		let nextThread: AgentThreadState = existing;
		let notifyStream: (() => void) | null = null;
		let notifyApprovalHandoff: (() => void) | null = null;
		let notifyPromptHandoff: (() => void) | null = null;
		let structuralChanged = false;

		const reconcilePromptsForEntries = (
			prompts: readonly OptimisticUserPrompt[] | undefined,
			nextEntries: readonly AgentAttachEntry[],
		): readonly OptimisticUserPrompt[] => {
			if (!prompts || prompts.length === 0) return prompts ?? [];
			const reconciled = reconcileOptimisticPromptsWithEntries(prompts, agentId, nextEntries);
			if (reconciled.matched.length > 0) {
				const prevNotify = notifyPromptHandoff;
				notifyPromptHandoff = () => {
					prevNotify?.();
					for (const m of reconciled.matched) {
						this.#streamStore.recordHandoffKey(node, agentId, m.entryId, m.promptId, { sync: true });
					}
				};
			}
			return reconciled.remaining;
		};

		const withStreamExtras = (thread: AgentThreadState): AgentThreadState => {
			const extras = this.#streamStore.peekExtras(node, agentId);
			return {
				...thread,
				...(extras.subagentsTelemetry !== undefined ? { subagentsTelemetry: extras.subagentsTelemetry } : {}),
				herderRuns: Object.keys(extras.herderRuns).length > 0 ? extras.herderRuns : thread.herderRuns,
				...(extras.councils !== undefined ? { councils: extras.councils } : {}),
				...(extras.swarmBoard !== undefined ? { swarmBoard: extras.swarmBoard } : {}),
				processes: extras.hasProcesses ? extras.processes : thread.processes,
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
						entry.rawAgents = entry.rawAgents.map((item) => (item.agentId === agentId ? { ...item, leafId: record.id } : item));
						this.#reprojectAgents(entry);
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
					// Zero-flicker handoff when a persisted `pika.approval_resolution` entry replaces an in-memory record.
					const resolvedReqId = extractApprovalResolutionRequestId(record);
					let nextResolvedApprovals = existing.resolvedApprovals ?? [];
					if (resolvedReqId) {
						notifyApprovalHandoff = () =>
							this.#streamStore.recordHandoffKey(node, agentId, record.id, `${agentId}:${resolvedReqId}`, { sync: true });
						if (nextResolvedApprovals.some((r) => r.requestId === resolvedReqId)) {
							nextResolvedApprovals = nextResolvedApprovals.filter((r) => r.requestId !== resolvedReqId);
						}
					}
					const entries = mergeEntriesById(existing.entries, [record], false);
					const nextOptimisticPrompts = reconcilePromptsForEntries(existing.optimisticPrompts, entries);
					entry.agentSyncAttemptedLeaf.delete(agentId);
					const persistedBoard =
						record.type === "custom" && record.customType === "swarm-board" ? asRecord(record.data) : undefined;
					if (persistedBoard) {
						this.#streamStore.applySwarmBoard(node, agentId, persistedBoard);
					}
					nextThread = withStreamExtras({
						...existing,
						entries,
						leafId: record.id,
						resolvedApprovals: nextResolvedApprovals,
						optimisticPrompts: nextOptimisticPrompts,
						...(persistedBoard ? { swarmBoard: persistedBoard } : {}),
						...(role === "assistant" ? { speculativePhase: undefined } : {}),
						streamingMessages: clearsStreaming ? [] : this.#streamStore.peekStreamingMessages(node, agentId),
						bashExecutions: clearsBash ? [] : this.#streamStore.peekBashExecutions(node, agentId),
					});
					const sessionInfoUpdate = record.type === "session_info";
					const nextSessionName = sessionInfoUpdate ? cleanSessionInfoName(record.name) : undefined;
					entry.rawAgents = entry.rawAgents.map((item) => {
						if (item.agentId !== agentId) return item;
						const updated = { ...item, leafId: record.id };
						return sessionInfoUpdate ? withAgentSessionName(updated, nextSessionName) : updated;
					});
					this.#reprojectAgents(entry);
					structuralChanged = true;
				}
				break;
			}
			case "session_info_changed": {
				const nextName = cleanSessionInfoName((event as { name?: unknown }).name);
				let updatedName = false;
				entry.rawAgents = entry.rawAgents.map((item) => {
					if (item.agentId !== agentId) return item;
					const next = withAgentSessionName(item, nextName);
					if (next !== item) updatedName = true;
					return next;
				});
				if (updatedName) {
					this.#reprojectAgents(entry);
					structuralChanged = true;
				}
				break;
			}
			case "swarm_board": {
				const hasBoardProp = "board" in event;
				const rawBoard = (event as { board?: unknown }).board;
				const board = hasBoardProp ? asRecord(rawBoard) : asRecord(event);
				if (board) {
					this.#streamStore.applySwarmBoard(node, agentId, board);
					nextThread = withStreamExtras({
						...existing,
						swarmBoard: board,
					});
					structuralChanged = true;
				} else if (hasBoardProp && rawBoard == null) {
					this.#streamStore.applySwarmBoard(node, agentId, undefined);
					nextThread = withStreamExtras({
						...existing,
						swarmBoard: undefined,
					});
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
				const nextOptimisticPrompts = reconcilePromptsForEntries(existing.optimisticPrompts, entries);
				nextThread = withStreamExtras({
					...existing,
					entries,
					leafId,
					optimisticPrompts: nextOptimisticPrompts,
					...(clearsStreaming ? { speculativePhase: undefined } : {}),
					streamingMessages: clearsStreaming ? [] : this.#streamStore.peekStreamingMessages(node, agentId),
					bashExecutions: clearsBash ? [] : this.#streamStore.peekBashExecutions(node, agentId),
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
				const nextOptimisticPrompts = reconcilePromptsForEntries(existing.optimisticPrompts, entries);
				nextThread = withStreamExtras({
					...existing,
					entries,
					leafId,
					optimisticPrompts: nextOptimisticPrompts,
					speculativePhase: undefined,
					streamingMessages: [],
					bashExecutions: [],
					notices,
				});
				structuralChanged = true;
				const expectedLeaf = leafId ?? rawAgent?.leafId;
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
					speculativePhase: undefined,
					streamingMessages: [],
					bashExecutions: [],
					hostExit: { code, signal, lostRun },
				});
				entry.rawAgents = entry.rawAgents.map((item) =>
					item.agentId === agentId
						? {
								...item,
								runState: "interrupted",
								pendingRequests: [],
								exited: { code, signal },
							}
						: item,
				);
				this.#reprojectAgents(entry);
				structuralChanged = true;
				break;
			}
			case "extension_ui_request": {
				const parsed = parsePendingAgentUIRequest(event.request ?? event);
				if (parsed) {
					// If an extension command (e.g. `/selfdrive`) opened a UI prompt instead of flipping mode, drop optimistic selfdrive immediately.
					entry.ledger.dropLane(agentLane(agentId, "selfdrive"));
					entry.rawAgents = entry.rawAgents.map((item) => {
						if (item.agentId !== agentId) return item;
						const rest = item.pendingRequests.filter((req) => req.id !== parsed.id);
						return { ...item, runState: "waiting_approval", pendingRequests: [...rest, parsed] };
					});
					this.#reprojectAgents(entry);
					const projected = entry.agents.find((a) => a.agentId === agentId);
					nextThread = withStreamExtras({
						...existing,
						runState: projected?.runState ?? "waiting_approval",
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
					entry.rawAgents = entry.rawAgents.map((item) =>
						item.agentId === agentId && item.pendingRequests.some((req) => req.id === reqId)
							? { ...item, pendingRequests: item.pendingRequests.filter((req) => req.id !== reqId) }
							: item,
					);
					this.#reprojectAgents(entry);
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
					speculativePhase: undefined,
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

		if (!structuralChanged && !notifyStream && !notifyApprovalHandoff && !notifyPromptHandoff) return;
		const nextMap = new Map(entry.agentThreads);
		nextMap.set(agentId, nextThread);
		entry.agentThreads = nextMap;
		this.#touchThreadLru(entry, agentId);
		this.#emitWithStream([notifyStream, notifyApprovalHandoff, notifyPromptHandoff]);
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
				const learned = this.#learnedCommands.forNode(info.id);
				return {
					info: { ...info, name: sanitize(info.name), ...(info.host ? { host: sanitize(info.host) } : {}) },
					...(entry.pin ? { pin: entry.pin } : {}),
					link: entry.link,
					terminals: entry.terminals,
					listed: entry.link.kind === "ready" && entry.listedBy !== undefined && entry.listedBy === entry.channel,
					agents: entry.agents,
					agentsListed: entry.link.kind === "ready" && entry.agentsListedBy !== undefined && entry.agentsListedBy === entry.channel,
					agentThreads: entry.agentThreads,
					agentMutationMeta: entry.agentMutationMeta,
					...(learned ? { learnedCommands: learned } : {}),
					...(entry.checkouts ? { checkouts: entry.checkouts, checkoutsTruncated: Boolean(entry.checkoutsTruncated) } : {}),
					...(entry.error ? { error: entry.error } : {}),
					...(entry.errorRequestId ? { errorRequestId: entry.errorRequestId } : {}),
					epoch: entry.epoch,
					...(entry.link.kind === "ready" ? { capabilities: this.capabilities(info.id) } : {}),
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
	if (agent.kind === "conversation") return "New conversation";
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
