import type { ChannelState, NodeChannel } from "../channel";
import type {
	AgentAttachEntry,
	AgentCommand,
	AgentCommandResponse,
	AgentImage,
	AgentInfo,
	AgentKind,
	AgentRunState,
	AgentSlashCommand,
	AgentStopTaskResult,
	BotNeedRecord,
	BotRecord,
	BotRunRecord,
	Checkout,
	ConversationTools,
	NodeInfo,
	OrchestrationStateSnapshot,
	Results,
	ServiceTier,
	TerminalInfo,
} from "../contract";
import type { NodeFiles } from "../files";
import type { KeyStore, PinnedNode } from "../identity";
import type { AgentMutationMeta, OptimisticLedger, ResolvedApprovalRecord } from "../optimistic-ledger";
import type { SlashStorageLike } from "../slash-commands";
import type { NodeSocketOptions, SocketCloseInfo, SocketStatus } from "../socket";
import type { StreamingBashState, StreamingMessageState } from "../stream-store";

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

export const CONVERSATION_TOOL_KEYS = ["memory", "web", "browser", "mcp"] as const;
export const DEFAULT_CONVERSATION_TOOLS: ConversationTools = {
	memory: false,
	web: false,
	browser: false,
	mcp: false,
};
export const FS_MUTATING_TOOLS: ReadonlySet<string> = new Set([
	"write",
	"edit",
	"bash",
	"write_file",
	"edit_file",
	"multi_edit",
	"apply_patch",
]);
export const EMPTY_CAPABILITIES: ReadonlySet<string> = new Set();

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
	conversationTools?: ConversationTools;
	/** First user prompt captured at t=0ms into store-owned `optimisticPrompts`. */
	message?: string;
	images?: readonly AgentImage[];
	/** Initial speculative lifecycle phase (defaults to `"spawning"`). */
	phase?: SpeculativePhase;
	/** Hold post-promotion follow-up commands in a FIFO queue until `releaseSpeculativeQueue` is called (defaults to `true` when `message` is set). */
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
	/** Send immediately during speculative bootstrap (e.g. initial prompt) ahead of queued follow-ups. */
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

export type SpeculativePromotedListener = (node: string, pendingId: string, realAgent: AgentInfo, nonce: string) => void;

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
	orchestrationState?: OrchestrationStateSnapshot;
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
	/** Live Bot records synced or updated via `bot.list` / `bot.updated` on this node. */
	bots?: readonly BotRecord[];
	/** Live Bot runs keyed by `botId`, updated via `bot.runs.list` / `bot.run.updated` / `bot.run.trigger`. */
	botRuns?: ReadonlyMap<string, readonly BotRunRecord[]>;
	/** Live Bot `Needs you` items keyed by `botId`, updated via `bot.needs.list` / `bot.need.updated` / `bot.needs.resolve`. */
	botNeeds?: ReadonlyMap<string, readonly BotNeedRecord[]>;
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

export interface LocalTrustInfo {
	nodePublicKey: string;
	nodeFingerprint: string;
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

export interface PaneSessionView {
	name?: string;
	cwd: string;
	model?: string;
	/** The bridge that reported this session has closed: the session is the last one it saw. */
	disconnected: boolean;
}

export interface CoalescedWaiter<T> {
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

export interface CoalescerState<T> {
	inFlight: boolean;
	dirty: boolean;
	pendingWaiters: CoalescedWaiter<T>[];
}

export interface ArchiveCoalescerState extends CoalescerState<AgentInfo> {
	includePinned: boolean;
}

export interface QueuedSpeculativeCommand {
	command: AgentCommand;
	optPromptId?: string;
	resolve: (response: AgentCommandResponse) => void;
	reject: (error: unknown) => void;
}

export interface SpeculativeThreadRecord {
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

export interface NodeEntry {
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
	toolsCoalescers: Map<string, CoalescerState<AgentInfo>>;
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
	/** Promoted `realAgentId`s still awaiting initial bootstrap (initial prompt) before queued follow-ups flush. */
	bootstrapPendingAgents: Set<string>;
	/** FIFO follow-up commands held per promoted `realAgentId` until `releaseSpeculativeQueue` runs. */
	bootstrapQueues: Map<string, QueuedSpeculativeCommand[]>;
	/** In-flight `agent.prewarm` requests per `agentId` (max 1 concurrent per agent). */
	prewarmInFlight: Set<string>;
	/** Per-agent epoch ms until which subsequent `agent.prewarm` attempts are suppressed. */
	prewarmCooldownUntil: Map<string, number>;
	/** Cached `ReadonlySet<string>` derived from the active `welcome.capabilities` array. */
	cachedCapabilities?: { source: readonly string[]; set: ReadonlySet<string> };
	/** Live Bot records materialized on this node. */
	bots?: BotRecord[];
	/** Live Bot runs keyed by `botId`, newest first. */
	botRuns: Map<string, BotRunRecord[]>;
	/** Live Bot needs keyed by `botId`, newest first. */
	botNeeds: Map<string, BotNeedRecord[]>;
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
