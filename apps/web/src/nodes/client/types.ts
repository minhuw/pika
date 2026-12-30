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
	ClientPairHandshake,
	MagpieQuotaReport,
	NodeInfo,
	OrchestrationStateSnapshot,
	PendingPairRequest,
	Requests,
	Results,
	ServiceTier,
	TerminalInfo,
} from "../contract";
import type { NodeFiles } from "../files";
import type { NodeLspClient } from "./lsp";
import type { KeyStore, PinnedNode } from "../identity";
import type { AgentMutationMeta, OptimisticLedger, ResolvedApprovalRecord } from "../optimistic-ledger";
import type { SlashStorageLike } from "../slash-commands";
import type { CloudNodePresence, NodeSocketOptions, SocketCloseInfo, SocketStatus } from "../socket";
import type { StreamingBashState, StreamingMessageState } from "../stream-store";

/** Grace period before sending wire `agent.detach` after tab switch so rapid A <-> B <-> C switching is 0 RTT. */
export const DETACH_GRACE_MS = 15_000;
/** Maximum concurrent warm attachments per node before evicting the oldest grace-pending attachment. */
export const MAX_WARM_ATTACHMENTS = 6;
/** Bounded LRU count of warm hydrated `AgentThreadState` entries retained per node. */
export const MAX_WARM_THREADS = 24;
/** Approximate memory budget (~32 MiB) per node for warm threads, shedding `loadedEntries` blobs first. */
export const MAX_WARM_THREAD_BUDGET_BYTES = 32 * 1024 * 1024;
/** Global cross-node memory budget (~64 MiB) across all hydrated `AgentThreadState` entries. */
export const MAX_GLOBAL_THREAD_BUDGET_BYTES = 64 * 1024 * 1024;
/** Global byte budget (~16 MiB) for lazily-read oversized `loadedEntries` blobs across all threads/nodes. */
export const MAX_GLOBAL_LOADED_ENTRIES_BYTES = 16 * 1024 * 1024;
/** Ring-buffer cap on per-thread `notices` items. */
export const MAX_THREAD_NOTICES = 50;
/** Number of `entry_appended` events between periodic thread LRU/budget checks. */
export const THREAD_LRU_CHECK_INTERVAL = 16;
/** Silent typing debounce before sending `agent.prewarm` for a hibernated agent. */
export const PREWARM_DEBOUNCE_MS = 500;
/** Normal per-agent cooldown after `agent.prewarm` so repeated edits never spam the daemon. */
export const PREWARM_COOLDOWN_MS = 30_000;
/** Extended per-agent cooldown when `agent.prewarm` returns `"skipped_headroom"`. */
export const PREWARM_HEADROOM_COOLDOWN_MS = 60_000;
/** Short in-memory cache TTL for `magpie.quota` lookups per node. */
export const MAGPIE_QUOTA_CACHE_TTL_MS = 30_000;

export interface FetchMagpieQuotaOptions {
	selectedModelId?: string;
	refreshCatalog?: boolean;
	/** Bypass the short per-node cache and query the node immediately. */
	force?: boolean;
	/** Optional cancellation signal. */
	signal?: AbortSignal;
}

export interface MagpieQuotaCacheEntry {
	report: MagpieQuotaReport;
	cachedAt: number;
	epoch: number;
}

export type AgentThreadHydrationState = "unloaded" | "loading" | "hydrated";
export type SpawnPhase = "creating_worktree" | "spawning" | "attaching" | "hydrating" | "queued";
export const isSpawningPhase = (phase: SpawnPhase | undefined): boolean => phase === "creating_worktree" || phase === "spawning";

/** Wire `agent.spawn` params (includes optional client-generated canonical UUIDv7 `agentId`). */
export type AgentSpawnParams = Requests["agent.spawn"];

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
	waking: boolean;
	settled: boolean;
}

export interface BeginThreadSpawnParams {
	/** Optional pre-generated canonical UUIDv7 `agentId` (auto-generated when omitted). */
	agentId?: string;
	kind?: AgentKind;
	cwd: string;
	name?: string;
	checkoutId?: string;
	worktreePath?: string;
	projectId?: string | null;
	provider?: string;
	model?: string;
	thinking?: string;
	serviceTier?: ServiceTier;
	/** First user prompt captured at t=0ms into store-owned `optimisticPrompts`. */
	message?: string;
	images?: readonly AgentImage[];
	/** Initial spawn lifecycle phase (defaults to `"spawning"`). */
	phase?: SpawnPhase;
	/** Hold post-spawn follow-up commands in a FIFO queue until `releaseSpawnQueue` is called (defaults to `true` when `message` is set). */
	holdBootstrapQueue?: boolean;
}

export interface BeginThreadSpawnResult {
	agentId: string;
	agent: AgentInfo;
	thread: AgentThreadState;
	initialPromptId?: string;
}

export interface CommandAgentOptions {
	/** Reuse an existing store-owned `OptimisticUserPrompt.id` instead of appending a duplicate. */
	optimisticPromptId?: string;
	/** Skip creating a store-owned optimistic user bubble (e.g. internal commands). */
	skipOptimistic?: boolean;
	/** Send immediately during post-spawn bootstrap (e.g. initial prompt) ahead of queued follow-ups. */
	bypassBootstrapQueue?: boolean;
}

export interface SpawnAgentDetailedResult {
	agent: AgentInfo;
	attached: boolean;
	promptAccepted: boolean;
	availableCommands?: AgentSlashCommand[];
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
	orchestrationState?: OrchestrationStateSnapshot;
	processes: Record<string, unknown>[];
	loadedEntries: Record<string, string>;
	notices: AgentNoticeItem[];
	availableCommands?: AgentSlashCommand[];
	/** Last non-empty authoritative slash command list observed for this thread. */
	lastKnownCommands?: AgentSlashCommand[];
	/** Persistent compact settled/in-flight approval records for this thread. */
	resolvedApprovals?: readonly ResolvedApprovalRecord[];
	/** Store-owned optimistic user prompt bubbles (survive tab switches and cold wakes). */
	optimisticPrompts?: readonly OptimisticUserPrompt[];
	/** Active lifecycle stage while spawning/attaching/hydrating a new thread. */
	spawnPhase?: SpawnPhase;
	/** True while an atomic `/new`, `/fork`, or `navigate_tree` session swap is fetching fresh entries. */
	rotating?: boolean;
	/** True while a manual `compact` command is in flight. */
	compacting?: boolean;
}

/** Live `confirm_on_approver` pair request enriched with a local monotonic expiry deadline. */
export interface LivePairRequest extends PendingPairRequest {
	/** Local `performance.now()` deadline computed from `remainingMs`; `undefined` when only a past wall-clock date was seen. */
	expiresMono?: number;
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
	/** The current channel's `agent.list` left agents out to stay within wire limits. */
	agentsTruncated?: boolean;
	/** Paged/ranged DAG threads keyed by `agentId`. */
	agentThreads?: ReadonlyMap<string, AgentThreadState>;
	/** Per-agent optimistic mutation metadata projected from the unified `OptimisticLedger`. */
	agentMutationMeta?: ReadonlyMap<string, AgentMutationMeta>;
	/** Tier 1 learned slash commands per agent kind on this node. */
	learnedCommands?: {
		readonly agent?: readonly AgentSlashCommand[];
		readonly conversation?: readonly AgentSlashCommand[];
	};
	/** The node's checkouts, kept current by `checkouts.changed`. */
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
	/** Authoritative Cloud-side node presence (`cloudAgentCapability`, `cloudAgentV1`, `capabilities`) from `"nodes"` WS frames. */
	cloudPresence?: CloudNodePresence;
	/** Live Bot records synced or updated via `bot.list` / `bot.updated` on this node. */
	bots?: readonly BotRecord[];
	/** Live Bot runs keyed by `botId`, updated via `bot.runs.list` / `bot.run.updated` / `bot.run.trigger`. */
	botRuns?: ReadonlyMap<string, readonly BotRunRecord[]>;
	/** Live Bot `Needs you` items keyed by `botId`, updated via `bot.needs.list` / `bot.need.updated` / `bot.needs.resolve`. */
	botNeeds?: ReadonlyMap<string, readonly BotNeedRecord[]>;
	/** Live `confirm_on_approver` pair requests awaiting 4-digit check-code approval on this node. */
	pairRequests?: readonly LivePairRequest[];
	/** Transient epoch ms set when this browser just completed pairing with this node via a pair link. */
	justPairedAt?: number;
	/** True only after the user explicitly chooses "Pair with fingerprint instead". */
	legacyEnrolRequested?: boolean;
}

export interface NodesSnapshot {
	status: "loading" | "insecure" | "failed" | SocketStatus;
	failure?: string;
	fatalClose?: SocketCloseInfo;
	fingerprint?: string;
	/** Base64url SPKI of this client's P-256 identity key. */
	spki?: string;
	/** The server has told which nodes there are, so one that is not in `nodes` is gone. */
	nodesListed?: boolean;
	nodes: NodeView[];
	/** All pinned machines known to this browser (kept even if a server omits a node from `nodes`). */
	pins?: readonly PinnedNode[];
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
	cwd: string;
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

export interface QueuedSpawnCommand {
	command: AgentCommand;
	optPromptId?: string;
	resolve: (response: AgentCommandResponse) => void;
	reject: (error: unknown) => void;
}

export interface PendingSpawnRecord {
	agentId: string;
	agent: AgentInfo;
	phase: SpawnPhase;
	cancelled: boolean;
	holdBootstrapQueue: boolean;
	initialPromptId?: string;
	queuedCommands: QueuedSpawnCommand[];
}

export interface NodeEntry {
	pin?: PinnedNode;
	/** Machine name displayed to the owner on the Connect screen; kept in `pin.name` after pairing completes. */
	pendingPairName?: string;
	/** Queued pair-v2 handshake waiting for the control socket to finish opening. */
	pendingPairConnect?: ClientPairHandshake;
	/** True while the active channel was initiated by `connectWithPairLink` (prevents transient auto-reconnect from overwriting the pair close code). */
	activePairAttempt?: boolean;
	/** True only after the user explicitly chooses "Pair with fingerprint instead" (`client.pair()`). */
	legacyEnrolRequested?: boolean;
	link: NodeLink;
	channel?: NodeChannel;
	/** The ready channel's file layer, made on first use. */
	files?: NodeFiles;
	lsp?: NodeLspClient;
	/** Authoritative server-confirmed terminals. */
	rawTerminals: TerminalInfo[];
	/** Projected terminals (`rawTerminals` + `OptimisticLedger`). */
	terminals: TerminalInfo[];
	/** The channel whose `term.list` answered last. */
	listedBy?: NodeChannel;
	/** Authoritative server-confirmed agents (never holds unconfirmed optimistic overlays). */
	rawAgents: AgentInfo[];
	/** Projected agents (`pendingSpawns` + `rawAgents` + `OptimisticLedger` + `resolvedApprovals`). */
	agents: AgentInfo[];
	/** Per-agent mutation metadata derived from `OptimisticLedger`. */
	agentMutationMeta: ReadonlyMap<string, AgentMutationMeta>;
	/** The channel whose `agent.list` answered last. */
	agentsListedBy?: NodeChannel;
	/** Whether the latest `agent.list` on this channel reported `truncated: true`. */
	agentsTruncated?: boolean;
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
	archiveCoalescers: Map<string, ArchiveCoalescerState>;
	inFlightCompact: Map<string, Promise<AgentCommandResponse>>;
	inFlightAbort: Map<string, Promise<AgentCommandResponse>>;
	inFlightStopTask: Map<string, Promise<AgentStopTaskResult>>;
	/** Active in-flight client-spawned threads keyed by their canonical UUIDv7 `agentId`. */
	pendingSpawns: Map<string, PendingSpawnRecord>;
	/** Initial prompt ID per spawning `agentId` so `fast_spawn` `promptAccepted` settles only the initial prompt. */
	initialPromptByAgent: Map<string, string>;
	/** Canonical `agentId`s cancelled mid-spawn (`stopSent` flag) so late-resolving spawns stop once cleanly. */
	cancelledSpawns: Map<string, boolean>;
	/** Spawned `agentId`s still awaiting initial bootstrap before queued follow-ups flush. */
	bootstrapPendingAgents: Set<string>;
	/** FIFO follow-up commands held per spawning `agentId` until `releaseSpawnQueue` runs. */
	bootstrapQueues: Map<string, QueuedSpawnCommand[]>;
	/** In-flight `agent.prewarm` requests per `agentId` (max 1 concurrent per agent). */
	prewarmInFlight: Set<string>;
	/** Per-agent epoch ms until which subsequent `agent.prewarm` attempts are suppressed. */
	prewarmCooldownUntil: Map<string, number>;
	/** Cached `ReadonlySet<string>` derived from the active `welcome.capabilities` array. */
	cachedCapabilities?: { source: readonly string[]; set: ReadonlySet<string> };
	/** Per-node cached `magpie.quota` reports keyed by `selectedModelId ?? ""`. */
	magpieQuotaCache: Map<string, MagpieQuotaCacheEntry>;
	/** Live Bot records materialized on this node. */
	bots?: BotRecord[];
	/** Live Bot runs keyed by `botId`, newest first. */
	botRuns: Map<string, BotRunRecord[]>;
	/** Live Bot needs keyed by `botId`, newest first. */
	botNeeds: Map<string, BotNeedRecord[]>;
	/** Live pending 4-digit pair approval requests on this node. */
	pairRequests: PendingPairRequest[];
	/** Transient timestamp when this node was just paired via `connectWithPairLink`. */
	justPairedAt?: number;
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
	/** Counter used to trigger periodic thread LRU & cross-node budget checks during `entry_appended`. */
	appendedSinceLruCheck: number;
	/** Memoized `NodeView` snapshot to avoid rebuilding unchanged nodes on every `NodesClient.#emit()`. */
	cachedView?: {
		sourceInfo: NodeInfo;
		view: NodeView;
		learned: NodeView["learnedCommands"];
		capabilities: ReadonlySet<string> | undefined;
		listed: boolean;
		agentsListed: boolean;
		agentsTruncated: boolean;
	};
}
