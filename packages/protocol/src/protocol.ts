/**
 * The pika nodes v1 wire contract (`docs/specs/NODE.md`): routing frames between nodes, browsers, and
 * the server; end-to-end channel bodies; inner messages; and the bridge socket. No imports, no I/O: the daemon,
 * the web UI (by relative path), and tests share this file, and the bridge copies its socket subset.
 */

/** The end-to-end and inner protocol version (`hs1.v`, `welcome.protocolVersion`, bridge `hello`). */
export const PROTOCOL_VERSION = 1;
export const PROTOCOL_VERSIONS: readonly number[] = [1];

const KiB = 1024;
const MiB = 1024 * KiB;

export const LIMITS = {
    maxFrameBytes: 2 * MiB,
    maxRecordBytes: 1 * MiB,
    maxRecords: 2 ** 32,
    maxOutputChunkBytes: 64 * KiB,
    maxInputBytes: 64 * KiB,
    /** Scrollback is 1000 rows, oldest dropped to fit; full history is the raw log. */
    maxSnapshotBytes: 512 * KiB,
    /** Overflow drops the client's backlog and resyncs it with a snapshot; the PTY never pauses. */
    maxClientBacklogBytes: 1 * MiB,
    maxReadBytes: 512 * KiB,
    maxReadDirEntries: 5_000,
    /** `fs.list` / `git.status`: at most this many paths, whose UTF-8 bytes together stay under `maxListBytes` so the encrypted base64url WS frame stays under the 1 MiB server cap. */
    maxListEntries: 50_000,
    maxListBytes: 512 * KiB,
    /** `git.status`: at most this many entries, tracked changes before untracked files. */
    maxStatusEntries: 5_000,
    /** `checkouts.list` and `checkouts.changed`: at most this many checkouts, each with at most `maxWorktrees`. */
    maxCheckouts: 512,
    maxWorktrees: 256,
    /** `CheckoutSettings.setupScript`, in UTF-16 units. */
    maxSetupScript: 4_096,
    maxUploadBytes: 256 * MiB,
    maxUploadChunkBytes: 512 * KiB,
    maxWatchesPerChannel: 64,
    maxPendingEnrolments: 16,
    maxBridgeLineBytes: 1 * MiB,
    maxActivities: 128,
    maxActivityCount: 1_024,
    maxEnv: 64,
    maxArgv: 256,
    maxCols: 1_000,
    maxRows: 500,
    maxPathBytes: 4_096,
    maxHostWorkers: 32,
    maxAgents: 32,
    maxCatalogAgents: 512,
    maxEntryReadBytes: 512 * KiB,
    oversizedEntryThreshold: 256 * KiB,
    maxAgentPageLimit: 1_000,
    maxBrowserFrameBytes: 256 * KiB,
    maxDiagnosticsLogBytes: 64 * KiB,
    maxExitedAgents: 32,
    maxAgentRingEvents: 500,
    maxAgentRingBytes: 4 * MiB,
    maxAgentEventBytes: 768 * KiB,
    maxAgentCommandBytes: 512 * KiB,
    maxAgentImages: 16,
    maxAgentName: 120,
    maxAgentPendingRequests: 32,
    maxAgentInfoBytes: 32 * KiB,
    maxAvailableCommands: 256,
    /** Shortest client fingerprint prefix `pika-node clients add` accepts, in hex characters. */
    minFingerprintPrefix: 20,
} as const;

/** Timings, mutable so tests can shorten them. */
export const timing = {
    heartbeatMs: 20_000,
    deadAfterMs: 45_000,
    helloTimeoutMs: 10_000,
    handshakeTimeoutMs: 10_000,
    pendingEnrolmentMs: 10 * 60_000,
    outputFlushMs: 16,
    watchCoalesceMs: 100,
    bridgeStatusMs: 100,
    uploadIdleMs: 60_000,
    foregroundPollMs: 2_000,
    agentExitedTtlMs: 60 * 60_000,
    agentStopGraceMs: 5_000,
    agentStartupTimeoutMs: 15_000,
    agentCommandTimeoutMs: 15_000,
};

// ---------------------------------------------------------------------------------------------------------------
// Codes

export const CHANNEL_CLOSE_CODES = [
    "closed", "node_offline", "client_gone", "unknown_node", "too_many_channels", "handshake_timeout",
    "handshake_failed", "unsupported_version", "client_not_allowed", "client_removed", "node_key_changed",
    "replay", "out_of_order", "decrypt_failed", "rekey_required", "too_large", "protocol_error",
] as const;
export type ChannelCloseCode = typeof CHANNEL_CLOSE_CODES[number];

export const ERROR_CODES = [
    "invalid", "unsupported", "not_found", "exists", "conflict", "too_large", "permission_denied", "forbidden",
    "is_a_directory", "not_a_directory", "outside_roots", "exited", "busy", "busy_queued", "origin_unavailable",
    "limit", "io",
] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/**
 * What a daemon offers, in `welcome.capabilities`. Past `terminal`, `files`, and `status`, each names requests, notices,
 * or fields a client may use only when listed (an older daemon answers `unsupported`, or drops a notice): `checkouts`
 * (`checkouts.list`, `checkout.*`, `worktree.*`, `checkouts.changed`, `term.placed`, `TerminalInfo.checkoutId` and
 * `worktreePath`), `term.rename`, `pane.unread`, `term.restart` (`term.restart`, `term.removed.replacedBy`), `agent`,
 * `models`, `browser`, `rtc`, `diagnostics`, `upgrade`, `conversation` (`conversation.spawn`,
 * `conversation.updateTools`, `AgentInfo.kind === "conversation"`, and `AgentInfo.conversationTools`),
 * `agent.telemetry` (`AgentInfo.telemetry` live HUD snapshot and tool execution `durationMs`),
 * `agent.service_tier` (`AgentInfo.serviceTier`, `agent.set_service_tier`, and `serviceTier` on spawn/model commands),
 * `agent.fast_spawn` (1-RTT `clientNonce`, `autoAttach`, `selfdrive`, `initialPrompt`, `deferHydration` on
 * `agent.spawn`/`conversation.spawn`, `clientNonce` on `agent.created`, and `availableCommands` on `agent.status`),
 * `agent.prewarm` (silent headroom-guarded typing pre-warm RPC `agent.prewarm`), and
 * `agent.atomic_config` (optional `thinking` on `AgentCommand.set_model`).
 */
export const CAPABILITIES = [
    "terminal", "files", "status", "checkouts", "term.rename", "pane.unread", "term.restart",
    "agent", "models", "browser", "rtc", "diagnostics", "upgrade", "conversation",
    "agent.telemetry", "agent.service_tier",
    "agent.fast_spawn", "agent.prewarm", "agent.atomic_config",
] as const;
export type Capability = typeof CAPABILITIES[number];

// ---------------------------------------------------------------------------------------------------------------
// 1–2. Routing frames (node ↔ server, client ↔ server)

/** Outer WS transport version (`?v=2` client-initiated ping); decoupled from inner E2E `PROTOCOL_VERSION = 1`. */
export type TransportVersion = 1 | 2;

/** A channel body as the server sees it: an object it forwards without reading. */
export type Body = Record<string, unknown>;

export interface RouteFrame { type: "frame"; channel: string; body: Body }
export interface RouteClose { type: "close"; channel: string; code: string; reason?: string }
export interface Ping { type: "ping"; at: number }
/** Outer WS v2 client/node-initiated constant ping (`{"type":"ping"}`) matched by DO WebSocket auto-response. */
export interface ClientPing { type: "ping" }
export interface Pong { type: "pong" }
export interface Limits { heartbeatSeconds: number; maxFrameBytes: number; maxChannels: number }

export interface NodeHello { type: "hello"; host: string; version: string; protocolVersions: number[]; publicKey: string }
export interface NodeWelcome { type: "welcome"; node: string; nodeName: string; serverVersion: string; limits: Limits; transportVersion?: TransportVersion }
export interface RouteOpen { type: "open"; channel: string; client: { session: string; userAgent?: string; ip?: string } }

export interface NodeInfo { id: string; name: string; host?: string; online: boolean; version?: string; publicKey?: string; connectedAt?: number; lastSeenAt?: number }
export interface ClientWelcome { type: "welcome"; serverVersion: string; limits: Limits; transportVersion?: TransportVersion }
export interface NodesFrame { type: "nodes"; items: NodeInfo[] }
export interface ClientOpen { type: "open"; ref: string; node: string }
export interface Opened { type: "opened"; ref: string; channel: string; node: string }
export interface Refused { type: "refused"; ref: string; code: "unknown_node" | "node_offline" | "too_many_channels" }

export type NodeToServer = NodeHello | RouteFrame | RouteClose | ClientPing | Pong;
export type ServerToNode = NodeWelcome | RouteOpen | RouteFrame | RouteClose | Ping | Pong;
export type ClientToServer = ClientOpen | RouteFrame | RouteClose | ClientPing | Pong;
export type ServerToClient = ClientWelcome | NodesFrame | Opened | Refused | RouteFrame | RouteClose | Ping | Pong;

// ---------------------------------------------------------------------------------------------------------------
// 3. End-to-end channel bodies

export type Hs1 = { t: "hs1"; v: number; clientKey: string; eph: string; label?: string };
export type Hs2 = { t: "hs2"; v: number; nodeKey: string; eph: string; sig: string };
export type Hs3 = { t: "hs3"; sig: string };
export type HsError = { t: "hs_error"; code: string; fingerprint?: string };
export type Rec = { t: "rec"; n: number; ct: string };
export type ChannelBody = Hs1 | Hs2 | Hs3 | HsError | Rec;

export type ClientRole = "admin" | "member";
/** `clients.json` and `pending.json` on a node. */
export interface ClientKey { fingerprint: string; publicKey: string; label: string; addedAt: number; role?: ClientRole }
export interface ClientsFile { version: 1; clients: ClientKey[] }
export interface PendingClient { fingerprint: string; publicKey: string; label: string; at: number }

// ---------------------------------------------------------------------------------------------------------------
// 4. Inner messages

export interface Activity {
    source: string;
    id: string;
    label: string;
    kind?: "agent" | "workflow" | "step";
    state?: "running" | "waiting";
    startedAt?: number;
    model?: string;
    progress?: { completed: number; total: number };
}
export interface PaneSession { id: string; name?: string; cwd: string; file?: string }
export type PaneState = "idle" | "busy" | "waiting";
export interface BridgeStatus {
    state: PaneState;
    activities: Activity[];
    activityCount: number;
    session?: PaneSession;
    model?: string;
    updatedAt: number;
}
export type ProgramState = "idle" | "working" | "blocked" | "done" | "error";
export interface ProgramStatus { state: ProgramState; app: string; kind?: "question" | "permission" | "auth"; message?: string; at: number }
export interface PaneView { state: PaneState; program?: ProgramStatus; bridge?: BridgeStatus; bridgeConnected: boolean; unread: boolean }

export interface Snapshot { data: string; cols: number; rows: number; outputSequence: number }
export interface TerminalInfo {
    terminalId: string;
    title: string;
    cwd: string;
    cols: number;
    rows: number;
    pid: number;
    createdAt: number;
    argv: string[];
    exited?: { code: number | null; signal: string | null };
    status?: PaneView;
    /** The name a user gave the terminal (`term.rename`); clients show it before any other. */
    label?: string;
    /** The listed checkout holding the terminal's cwd (live, else start), the innermost when several do. */
    checkoutId?: string;
    /** The innermost of that checkout's worktrees holding the cwd; a `folder` checkout's own path. */
    worktreePath?: string;
    /**
     * Why the daemon started it: `setup` for a `worktree.create` setup script (kept by `term.restart`). Clients treat
     * any other value as none, so a later daemon may add roles.
     */
    role?: string;
}
/** `TerminalInfo.role` of a setup script's terminal. */
export const SETUP_ROLE = "setup";
export interface Stat { size: number; mtimeMs: number; hash?: string }
export interface DirEntry { name: string; kind: "file" | "dir" | "symlink" | "other"; size: number; mtimeMs: number }
/** Per-checkout settings (`checkout.update`), kept in `config.json` by checkout id. */
export interface CheckoutSettings {
    /** The absolute directory new worktrees go in; default the main worktree's parent. */
    worktreeLocation?: string;
    /** The ref new worktrees start from; default `HEAD`. */
    worktreeBase?: string;
    /** A shell command run in each new worktree, in a terminal (`worktree.create`'s `setupTerminal`). */
    setupScript?: string;
}
/** One entry of `git worktree list --porcelain -z`, in git's order (the main worktree first). */
export interface Worktree {
    path: string;
    /** The short branch name; absent when detached. */
    branch?: string;
    /** The commit id; absent for an unborn branch. */
    head?: string;
    isMain: boolean;
    prunable: boolean;
    locked: boolean;
    detached: boolean;
}
/**
 * One copy of a repository on the node (by git common dir), or a plain folder. Projects are derived above the node from
 * `repository` (else `project` and the node id); see NODE.md "Checkouts".
 */
export interface Checkout {
    /** First 32 hex characters of the SHA-256 of the common dir's (or folder's) real path; unique per node. */
    id: string;
    kind: "git" | "folder";
    /** The main worktree, a bare repository's directory, or the folder. */
    path: string;
    commonDir?: string;
    /** The identifying web URL, by `resolveRepository`'s rules (extensions/pika/repository.ts). */
    repository?: string;
    /** The name memory and sessions use: `project.json`'s, else the main checkout's folder; never the node rename. */
    project: string;
    /** The node's name for it: the `checkout.update` name when `named`, else `project`. */
    name: string;
    named?: true;
    source: "configured" | "discovered" | "terminal";
    settings: CheckoutSettings;
    worktrees: Worktree[];
    /** More than `LIMITS.maxWorktrees` worktrees; the rest are left out. */
    truncated?: true;
}
/** `worktree.remove`'s answer about the branch, present only with `deleteBranch` on a worktree that had one. */
export interface BranchRemoval { name: string; deleted: boolean; message?: string }
/** Environment of a `worktree.create` setup terminal. */
export const SETUP_ENV = { worktree: "PIKA_WORKTREE_PATH", checkout: "PIKA_CHECKOUT_PATH", branch: "PIKA_WORKTREE_BRANCH" } as const;
export type Expected = { hash: string } | { mtimeMs: number; size: number } | { absent: true };
export type Encoding = "utf8" | "base64";
/** `fs.gitShow`'s source: the commit `HEAD`, or the index (the staged content). */
export type GitRef = "HEAD" | "index";
export type Signal = "SIGTERM" | "SIGHUP" | "SIGINT" | "SIGKILL";
/**
 * One path of `git status --porcelain=v2`. `x` is the index's status against `HEAD` and `y` the working tree's against
 * the index, each one of `.` (unchanged) `M T A D R C U`; an untracked file has `?` for both.
 */
export interface GitStatusEntry {
    /** Relative to the work tree's top level, `/`-separated. */
    path: string;
    x: string;
    y: string;
    /** A rename's or copy's source, relative to the top level. */
    from?: string;
    /** Unmerged: a merge, rebase, or cherry-pick left a conflict. */
    conflict?: true;
    submodule?: true;
    /** The index's object id for the path, so a file staged again reads as a change. */
    indexHash?: string;
}
export interface GitStatus {
    /** The work tree's top level, a real path. */
    top: string;
    /** The branch checked out; absent when `HEAD` is detached. */
    branch?: string;
    entries: GitStatusEntry[];
    truncated: boolean;
}

export type AgentRunState =
    | "idle"
    | "running"
    | "waiting_input"
    | "waiting_approval"
    | "interrupted"
    | "hibernated"
    | "queued";
export type AgentSignal = "SIGTERM" | "SIGKILL";
export type AgentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export const SERVICE_TIERS = ["standard", "fast", "flex"] as const;
export type ServiceTier = typeof SERVICE_TIERS[number];
export const AGENT_KINDS = ["agent", "conversation"] as const;
export type AgentKind = typeof AGENT_KINDS[number];
export interface ConversationTools {
    browser: boolean;
    mcp: boolean;
    memory: boolean;
    web: boolean;
}
export const DEFAULT_CONVERSATION_TOOLS: Readonly<ConversationTools> = {
    browser: false,
    mcp: false,
    memory: true,
    web: false,
};
export const STOP_TASK_KINDS = ["subagent", "herder_launch", "herder_run", "council"] as const;
export type StopTaskTarget =
    | { kind: "subagent"; subagentId: string }
    | { kind: "herder_launch"; runId: string }
    | { kind: "herder_run"; runId: string }
    | { kind: "council"; councilId: string };
export interface AgentStopTaskResult {
    stopped: boolean;
    scope: StopTaskTarget["kind"];
    abortedIds?: string[];
}

export interface DiffReviewPayload {
    path: string;
    before: string;
    after: string;
    tool?: "edit" | "write";
    existed?: boolean;
    diff?: string;
    findings?: Record<string, unknown>[];
    lintError?: string;
}
export interface FindingsPickerItem {
    id: string;
    title: string;
    summary: string;
    kind?: string;
    effort?: string;
    risk?: string;
    confidence?: string;
    evidence?: string;
    recommended?: boolean;
    dependsOn?: string[];
}
export interface FindingsPickerPayload {
    title?: string;
    findings: FindingsPickerItem[];
}
export interface HerderReviewPayload {
    kind?: "goal" | "delivery" | "confirm";
    markdown?: string;
    body?: string;
    summary?: string;
    footerNote?: string;
    allowNote?: boolean;
}
export type PendingAgentUIRequest =
    | { id: string; method: "select"; title: string; options: string[]; timeout?: number; createdAt: number }
    | { id: string; method: "confirm"; title: string; message: string; timeout?: number; createdAt: number }
    | { id: string; method: "input"; title: string; placeholder?: string; timeout?: number; createdAt: number }
    | { id: string; method: "editor"; title: string; prefill?: string; createdAt: number }
    | { id: string; method: "diff_review"; title: string; payload: DiffReviewPayload; timeout?: number; createdAt: number }
    | { id: string; method: "findings_picker"; title: string; payload: FindingsPickerPayload; timeout?: number; createdAt: number }
    | { id: string; method: "herder_review"; title: string; payload: HerderReviewPayload; timeout?: number; createdAt: number };

export interface AgentContextUsage {
    tokens: number;
    contextWindow: number;
    percent: number;
}
export interface AgentTurnTelemetry {
    id: string;
    turnIndex: number;
    ttftMs: number;
    thinkingMs: number;
    outputMs: number;
    toolMs: number;
    tokensPerSec?: number;
    thinkingTokens?: number;
    outputTokens?: number;
    toolCount: number;
    costUsd?: number;
    detail?: string;
}
export interface AgentToolStatEntry {
    name: string;
    calls: number;
    errors: number;
    totalMs: number;
}
export interface AgentToolHotspot {
    callId: string;
    name: string;
    summary: string;
    durationMs: number;
    isError?: boolean;
}
export interface AgentChatroomSummary {
    room: string;
    unread: number;
    peerCount: number;
    lastSender?: string;
    lastPreview?: string;
    lastAt?: number;
    isRep?: boolean;
}
export interface AgentUsageTelemetry {
    input: number;
    output: number;
    thinking: number;
    cacheRead: number;
    cacheWrite: number;
    totalTokens: number;
    costUsd?: number;
    cacheSavedUsd?: number;
}
export interface AgentContextBreakdown {
    system: number;
    cacheRead: number;
    input: number;
    thinking: number;
    output: number;
    window: number;
    /** Magpie-style semantic context-window composition (additive optional fields). */
    systemPrompt?: number;
    toolDefinitions?: number;
    userMessages?: number;
    assistantText?: number;
    toolCalls?: number;
    toolResults?: number;
}
export interface AgentToolStats {
    totalCalls: number;
    errorCount: number;
    totalDurationMs: number;
    byTool: AgentToolStatEntry[];
    hotspots: AgentToolHotspot[];
}
export interface AgentTelemetrySnapshot {
    tokensPerSec?: number;
    sparkline?: number[];
    ttftMs?: number;
    usage?: AgentUsageTelemetry;
    contextBreakdown?: AgentContextBreakdown;
    turns?: AgentTurnTelemetry[];
    toolStats?: AgentToolStats;
    chatrooms?: AgentChatroomSummary[];
}
export interface AgentSlashCommand {
    name: string;
    description?: string;
    source?: "builtin" | "extension" | "prompt" | "skill";
}
export interface AgentModelCost {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
}
export interface AgentModelOption {
    id: string;
    name?: string;
    reasoning?: boolean;
    contextWindow?: number;
    cost?: AgentModelCost;
}
export interface AgentModelProviderCatalog {
    providerId: string;
    name: string;
    configured: boolean;
    models: AgentModelOption[];
}

export interface AgentInfo {
    agentId: string;
    sessionId: string;
    rootSessionId: string;
    cwd: string;
    name?: string;
    runState: AgentRunState;
    archived: boolean;
    pinned: boolean;
    generation: number;
    leafId: string | null;
    pendingRequests: PendingAgentUIRequest[];
    pid?: number;
    createdAt?: number;
    updatedAt?: number;
    provider?: string;
    model?: string;
    thinking?: string;
    serviceTier?: ServiceTier;
    sessionFile?: string;
    exited?: { code: number | null; signal: string | null };
    checkoutId?: string;
    worktreePath?: string;
    contextUsage?: AgentContextUsage;
    telemetry?: AgentTelemetrySnapshot;
    sessionModes?: string[];
    kind?: AgentKind;
    workspaceId?: string;
    projectKey?: string;
    projectName?: string;
    projectRoot?: string;
    conversationTools?: ConversationTools;
    activeDescendants?: number;
}
export interface OversizedSessionEntryStub {
    id: string;
    type: string;
    parentId: string | null;
    oversized: true;
    byteLength: number;
    preview: string;
}
export type SessionEntryRecord = Record<string, unknown> & {
    id: string;
    type: string;
    parentId?: string | null;
};
export type AgentAttachEntry = SessionEntryRecord | OversizedSessionEntryStub;

export interface AgentImage { type: "image"; data: string; mimeType: string }
export interface AgentInitialPrompt { message: string; images?: AgentImage[] }
export type AgentPrewarmStatus = "already_warm" | "hydrating" | "skipped_headroom" | "skipped_state";
export type AgentCommand =
    | { type: "prompt"; message: string; images?: AgentImage[]; streamingBehavior?: "steer" | "followUp" }
    | { type: "steer"; message: string; images?: AgentImage[] }
    | { type: "follow_up"; message: string; images?: AgentImage[] }
    | { type: "abort" }
    | { type: "set_model"; provider: string; modelId: string; thinking?: AgentThinkingLevel; serviceTier?: ServiceTier }
    | { type: "set_thinking_level"; level: AgentThinkingLevel }
    | { type: "set_service_tier"; serviceTier: ServiceTier }
    | { type: "compact"; customInstructions?: string }
    | { type: "new_session"; parentSession?: string }
    | { type: "fork"; entryId: string }
    | { type: "navigate_tree"; targetId: string; summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string };
export type AgentUIResponse =
    | { value: string }
    | { confirmed: boolean }
    | { cancelled: true }
    | { choice: "apply" | "approve" | "reject"; note?: string }
    | { selected: string[]; note?: string };
export interface AgentCommandResponse { command: string; data?: Record<string, unknown> }

export interface AgentMessageUpdateEvent {
    type: "message_update";
    agentId: string;
    messageId: string;
    contentIndex: number;
    kind: string;
    delta: string;
}
export interface AgentBashExecutionUpdateEvent {
    type: "bash_execution_update";
    agentId: string;
    toolCallId?: string;
    command?: string;
    delta: string;
    stream?: "stdout" | "stderr";
}
export interface AgentHostExitEvent {
    type: "host_exit";
    agentId: string;
    code: number | null;
    signal: string | null;
    lostRun: boolean;
}
export interface AgentSubagentsTelemetryEvent {
    type: "subagents_telemetry";
    agentId: string;
    payload: Record<string, unknown>;
}
export interface AgentHerderRunEvent {
    type: "herder_run";
    agentId: string;
    runId: string;
    payload: Record<string, unknown>;
}
export interface AgentProcessesStateEvent {
    type: "processes_state";
    agentId: string;
    processes: Record<string, unknown>[];
}
export interface AgentExtensionUIRequestEvent {
    type: "extension_ui_request";
    agentId: string;
    request: PendingAgentUIRequest;
}
export type AgentEventPayload =
    | AgentMessageUpdateEvent
    | AgentBashExecutionUpdateEvent
    | AgentHostExitEvent
    | AgentSubagentsTelemetryEvent
    | AgentHerderRunEvent
    | AgentProcessesStateEvent
    | AgentExtensionUIRequestEvent
    | ({ type: string } & Record<string, unknown>);

export type ModelAuthType = "api_key" | "oauth";
export interface ModelProviderStatus {
    providerId: string;
    name: string;
    authTypes: ModelAuthType[];
    configured: boolean;
    activeType?: ModelAuthType;
    source?: string;
    expiresAt?: number;
    models?: AgentModelOption[];
}
export interface ModelAuthInfoLink { url: string; label?: string }
export type ModelLoginEventPayload =
    | { type: "info"; message: string; links?: ModelAuthInfoLink[] }
    | { type: "auth_url"; url: string; instructions?: string }
    | {
        type: "device_code";
        userCode: string;
        verificationUri: string;
        openBrowserOnConfirm?: boolean;
        copyCodeOnConfirm?: boolean;
        intervalSeconds?: number;
        expiresInSeconds?: number;
    }
    | { type: "progress"; message: string }
    | { type: "complete"; providerId: string; authType: ModelAuthType }
    | { type: "error"; code?: string; message: string }
    | { type: "cancelled"; reason?: string };
export interface ModelAuthPromptOption { id: string; label: string; description?: string }
export type ModelLoginPromptSpec =
    | { type: "text"; message: string; placeholder?: string }
    | { type: "secret"; message: string; placeholder?: string }
    | { type: "select"; message: string; options: ModelAuthPromptOption[] }
    | { type: "manual_code"; message: string; placeholder?: string };

export interface NodeDiskUsage {
    path: string;
    freeBytes: number;
    totalBytes: number;
    freePercent: number;
    lowSpace: boolean;
}
export interface NodeWorkerDiagnostic {
    agentId?: string;
    rootSessionId: string;
    pid: number;
    rssBytes: number;
    heapUsedBytes?: number;
    runState: AgentRunState;
    uptimeMs: number;
}
export interface NodeDiagnosticsResult {
    os: string;
    arch: string;
    nodeVersion: string;
    daemonVersion: string;
    uptimeMs: number;
    daemonRssBytes: number;
    disks: NodeDiskUsage[];
    workers: NodeWorkerDiagnostic[];
    activeProcessesCount: number;
    rttMs?: number;
    iceCandidateType?: string;
    rtcP2pBytes?: number;
    rtcTurnBytes?: number;
    rawSdkDeltas?: number;
    coalescedWsFrames?: number;
    logs?: {
        daemonLog?: string;
        workerStderr?: Record<string, string>;
        truncated: boolean;
        byteLength: number;
    };
}
export interface NodeUpgradeResult {
    status: "upgrading" | "up_to_date" | "drained" | "aborted";
    currentVersion: string;
    targetVersion?: string;
    buildNumber?: number;
    activeRuns?: number;
    message?: string;
}

export type ControlMode = "view_only" | "interactive";
export type BrowserInputEvent =
    | { kind: "mouse"; action: "move" | "down" | "up" | "click"; x: number; y: number; button?: "left" | "middle" | "right"; clickCount?: number; modifiers?: number }
    | { kind: "wheel"; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
    | { kind: "key"; action: "down" | "up" | "char"; key: string; code?: string; text?: string; modifiers?: number }
    | { kind: "navigate"; action: "goto" | "back" | "forward" | "reload"; url?: string };
export interface BrowserInspectBox {
    x: number;
    y: number;
    width: number;
    height: number;
}
export interface BrowserInspectResult {
    found: boolean;
    selector?: string;
    tagName?: string;
    id?: string;
    classes?: string[];
    text?: string;
    ariaLabel?: string;
    box?: BrowserInspectBox;
}

export interface RtcIceServer {
    urls: string | string[];
    username?: string;
    credential?: string;
}
export type RtcTargetKind = "terminal" | "browser" | "desktop" | "port" | "fs";
export interface RtcTarget { kind: RtcTargetKind; id?: string }
export type RtcSessionState = "opening" | "connecting" | "connected" | "suspended" | "closed" | "failed";
export type DesktopCapability = "off" | "view" | "control";

/** Client requests that carry an `id` and get exactly one `reply`. */
export interface Requests {
    "term.create": { cols: number; rows: number; cwd?: string; argv?: string[]; env?: Record<string, string> };
    "term.list": Record<never, never>;
    "term.attach": { terminalId: string };
    "term.detach": { terminalId: string };
    "term.kill": { terminalId: string; signal?: Signal };
    "term.cwd": { terminalId: string };
    "term.rename": { terminalId: string; label: string | null };
    "term.restart": { terminalId: string };
    "clients.list": Record<never, never>;
    "clients.allow": { fingerprint: string; role?: ClientRole; label?: string };
    "clients.remove": { fingerprint: string };
    "agent.list": { includeArchived?: boolean };
    "agent.spawn": {
        cwd: string;
        name?: string;
        provider?: string;
        model?: string;
        thinking?: string;
        serviceTier?: ServiceTier;
        clientNonce?: string;
        autoAttach?: boolean;
        selfdrive?: boolean;
        initialPrompt?: AgentInitialPrompt;
        deferHydration?: boolean;
    };
    "agent.prewarm": { agentId: string };
    "agent.attach": { agentId: string; afterEntryId?: string; limit?: number };
    "agent.entries": { agentId: string; beforeEntryId: string; limit: number };
    "agent.entry_read": { agentId: string; entryId: string; offset: number; length: number };
    "agent.detach": { agentId: string };
    "agent.command": { agentId: string; command: AgentCommand };
    "agent.set_service_tier": { agentId: string; serviceTier: ServiceTier };
    "agent.respond": { agentId: string; requestId: string; response: AgentUIResponse };
    "agent.archive": { agentId: string; archived: boolean; pinned?: boolean };
    "agent.resume": { sessionId: string };
    "agent.delete": { sessionId: string };
    "agent.stop": { agentId: string; signal?: AgentSignal };
    "agent.stopTask": { agentId: string; target: StopTaskTarget };
    "agent.models": Record<never, never>;
    "conversation.spawn": {
        name?: string;
        provider?: string;
        model?: string;
        thinking?: string;
        serviceTier?: ServiceTier;
        conversationTools?: ConversationTools;
        clientNonce?: string;
        autoAttach?: boolean;
        initialPrompt?: AgentInitialPrompt;
        deferHydration?: boolean;
    };
    "conversation.updateTools": { agentId: string; conversationTools: ConversationTools };
    "models.status": Record<never, never>;
    "models.login_start": { providerId: string; authType: ModelAuthType };
    "models.login_respond": { loginId: string; promptId: string; value?: string; cancelled?: true };
    "models.login_cancel": { loginId: string };
    "models.logout": { providerId: string };
    "models.sync_magpie": { providerId?: string; apiKey: string; baseUrl?: string; env?: Record<string, string> };
    "node.upgrade": { version?: string; force?: boolean; drainTimeoutSec?: number };
    "node.diagnostics": { includeLogs?: boolean };
    "browser.attach": { agentId: string; maxWidth?: number; maxHeight?: number; quality?: number };
    "browser.detach": { agentId: string };
    "browser.control": { agentId: string; mode: ControlMode; pauseRun?: boolean };
    "browser.inspect": { agentId: string; x: number; y: number };
    "rtc.open": { iceServers?: RtcIceServer[]; targets: RtcTarget[]; desktopMode?: ControlMode };
    "rtc.close": { rtcId: string; reason?: string };
    "rtc.control": { rtcId: string; mode: ControlMode; pauseRun?: boolean; displayId?: string };
    "rtc.clipboard": { rtcId: string; text: string };
    "checkouts.list": Record<never, never>;
    "checkout.add": { path: string };
    "checkout.clone": { url: string; targetPath: string; branch?: string };
    "checkout.create": { targetPath: string; name?: string; initGit?: boolean };
    "checkout.hide": { checkoutId: string };
    "checkout.unhide": { checkoutId: string };
    "checkout.update": { checkoutId: string; name?: string | null; settings?: CheckoutSettings };
    "worktree.create": { checkoutId: string; name: string; base?: string; cols?: number; rows?: number };
    "worktree.remove": { checkoutId: string; path: string; deleteBranch?: boolean; force?: boolean };
    "fs.readDir": { path: string };
    "fs.read": { path: string };
    "fs.write": { path: string; encoding: Encoding; data: string; expected: Expected; mode?: number };
    "fs.watch": { path: string };
    "fs.unwatch": { watch: string };
    "fs.gitShow": { path: string; ref: GitRef };
    "fs.list": { root: string; limit?: number };
    "git.status": { root: string };
    "fs.uploadStart": { name: string; size: number; dir?: string };
    "fs.uploadChunk": { upload: string; offset: number; data: string };
    "fs.uploadFinish": { upload: string; hash: string };
    "fs.uploadCancel": { upload: string };
}
export interface Results {
    "term.create": { terminal: TerminalInfo };
    "term.list": { terminals: TerminalInfo[] };
    "term.attach": { terminal: TerminalInfo; snapshot: Snapshot; writerEpoch?: number };
    "term.detach": Record<never, never>;
    "term.kill": Record<never, never>;
    /** The working directory of the terminal's shell now, which a `cd` changes (`TerminalInfo.cwd` is where it started). */
    "term.cwd": { cwd: string };
    "term.rename": { terminal: TerminalInfo };
    /** The new terminal; the exited one it replaces is removed (`term.removed` with `replacedBy`). */
    "term.restart": { terminal: TerminalInfo };
    "clients.list": { clients: ClientKey[]; pending: PendingClient[] };
    "clients.allow": { client: ClientKey };
    "clients.remove": { removed?: boolean };
    "agent.list": { agents: AgentInfo[]; truncated?: boolean };
    "agent.spawn": {
        agent: AgentInfo;
        clientNonce?: string;
        attached?: boolean;
        promptAccepted?: boolean;
        availableCommands?: AgentSlashCommand[];
    };
    "agent.prewarm": { status: AgentPrewarmStatus; agentId: string };
    "agent.attach": {
        generation: number;
        sessionId: string;
        leafId: string | null;
        entries: AgentAttachEntry[];
        hasMoreBefore: boolean;
        resync: boolean;
        inflight?: Record<string, unknown>;
        runState: AgentRunState;
        pendingRequests: PendingAgentUIRequest[];
        agent?: AgentInfo;
        availableCommands?: AgentSlashCommand[];
    };
    "agent.entries": { generation: number; sessionId: string; entries: AgentAttachEntry[]; hasMoreBefore: boolean };
    "agent.entry_read": { entryId: string; offset: number; byteLength: number; data: string; encoding?: Encoding; eof: boolean };
    "agent.detach": Record<never, never>;
    "agent.command": { response: AgentCommandResponse };
    "agent.set_service_tier": { agent: AgentInfo };
    "agent.respond": { agent: AgentInfo };
    "agent.archive": { agent: AgentInfo };
    "agent.resume": { agent: AgentInfo };
    "agent.delete": { sessionId: string; deleted: boolean; deletedFiles?: number };
    "agent.stop": Record<never, never>;
    "agent.stopTask": AgentStopTaskResult;
    "agent.models": { providers: AgentModelProviderCatalog[] };
    "conversation.spawn": {
        agent: AgentInfo;
        clientNonce?: string;
        attached?: boolean;
        promptAccepted?: boolean;
        availableCommands?: AgentSlashCommand[];
    };
    "conversation.updateTools": { agent: AgentInfo };
    "models.status": { providers: ModelProviderStatus[] };
    "models.login_start": { loginId: string; providerId: string; authType: ModelAuthType };
    "models.login_respond": Record<never, never>;
    "models.login_cancel": Record<never, never>;
    "models.logout": Record<never, never>;
    "models.sync_magpie": { providerId: string; synced: boolean; modelCount?: number; effectiveBaseUrl?: string; error?: string };
    "node.upgrade": NodeUpgradeResult;
    "node.diagnostics": NodeDiagnosticsResult;
    "browser.attach": {
        agentId: string;
        attached: boolean;
        mode: ControlMode;
        width?: number;
        height?: number;
        url?: string;
        title?: string;
        leaseActive?: boolean;
        leaseHeldBySelf?: boolean;
    };
    "browser.detach": Record<never, never>;
    "browser.control": { agentId: string; mode: ControlMode; leaseHolder?: string; expiresAt?: number };
    "browser.inspect": BrowserInspectResult;
    "rtc.open": { rtcId: string; generation: number; permittedTargets: RtcTarget[]; desktopCapability?: DesktopCapability };
    "rtc.close": Record<never, never>;
    "rtc.control": { rtcId: string; mode: ControlMode; leaseHolder?: string; expiresAt?: number };
    "rtc.clipboard": Record<never, never>;
    "checkouts.list": { checkouts: Checkout[]; truncated: boolean };
    "checkout.add": { checkout: Checkout };
    "checkout.clone": { checkout: Checkout };
    "checkout.create": { checkout: Checkout };
    "checkout.hide": Record<never, never>;
    "checkout.unhide": { checkout: Checkout };
    "checkout.update": { checkout: Checkout };
    "worktree.create": { checkout: Checkout; worktree: Worktree; setupTerminal?: TerminalInfo };
    "worktree.remove": { checkout: Checkout; branch?: BranchRemoval };
    "fs.readDir": { entries: DirEntry[]; truncated: boolean };
    "fs.read": { encoding: Encoding; data: string; stat: Stat };
    "fs.write": { stat: Stat };
    "fs.watch": { watch: string };
    "fs.unwatch": Record<never, never>;
    "fs.gitShow": { encoding: Encoding; data: string };
    /** Paths relative to `root`, `/`-separated: git's files when `root` is in a work tree, else a walk. */
    "fs.list": { paths: string[]; truncated: boolean; source: "git" | "walk" };
    /** The status of the work tree holding `root`, which may be any directory inside it. */
    "git.status": GitStatus;
    "fs.uploadStart": { upload: string; path: string };
    "fs.uploadChunk": { received: number };
    "fs.uploadFinish": { path: string; stat: Stat };
    "fs.uploadCancel": Record<never, never>;
}
export type RequestType = keyof Requests;
export type Request<K extends RequestType = RequestType> = K extends RequestType ? { type: K; id: string } & Requests[K] : never;

/** Client messages without a reply. */
export type Notice =
    | { type: "term.input"; terminalId: string; data: string; writerEpoch?: number; inSeq?: number }
    | { type: "term.resize"; terminalId: string; cols: number; rows: number; claim?: boolean }
    | { type: "pane.seen"; terminalId: string }
    | { type: "pane.unread"; terminalId: string }
    | { type: "browser.ack"; agentId: string; frameSeq: number }
    | { type: "browser.input"; agentId: string; event: BrowserInputEvent }
    | { type: "rtc.offer"; rtcId: string; sdp: string; dtlsSha256: string }
    | { type: "rtc.answer"; rtcId: string; sdp: string; dtlsSha256: string }
    | { type: "rtc.ice"; rtcId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null };
export type ClientMessage = Request | Notice;

export interface ReplyError { code: ErrorCode | string; message: string; current?: Stat }
export type Reply<K extends RequestType = RequestType> =
    | { type: "reply"; id: string; result: Results[K]; error?: undefined }
    | { type: "reply"; id: string; error: ReplyError; result?: undefined };

export interface Welcome {
    type: "welcome";
    node: string;
    name: string;
    host: string;
    home: string;
    version: string;
    buildNumber?: number;
    activeRuns?: number;
    protocolVersion: number;
    role?: ClientRole;
    capabilities: string[];
    limits: { maxRecordBytes: number; maxSnapshotBytes: number; maxReadBytes: number; maxUploadBytes: number; maxUploadChunkBytes: number };
}
export type NodeEvent =
    | Welcome
    | { type: "error"; code: string; message: string; terminalId?: string }
    | { type: "term.created"; terminal: TerminalInfo }
    | { type: "term.removed"; terminalId: string; replacedBy?: string }
    | { type: "term.output"; terminalId: string; seq: number; data: string }
    | { type: "term.input_ack"; terminalId: string; writerEpoch: number; upToInSeq: number }
    | { type: "term.snapshot"; terminalId: string; snapshot: Snapshot }
    | { type: "term.resized"; terminalId: string; cols: number; rows: number; owned: boolean }
    | { type: "term.title"; terminalId: string; title: string }
    | { type: "term.renamed"; terminalId: string; label: string | null }
    | { type: "checkouts.changed"; checkouts: Checkout[]; truncated: boolean }
    | { type: "term.placed"; terminalId: string; checkoutId: string | null; worktreePath: string | null }
    | { type: "term.exit"; terminalId: string; code: number | null; signal: string | null }
    | { type: "fs.changed"; watch: string; path: string; kind: "change" | "rename" | "gone" }
    | { type: "pane.status"; terminalId: string; status: PaneView | null }
    | { type: "pane.open"; terminalId: string; path: string; line?: number; column?: number }
    | { type: "pane.diff"; terminalId: string; path: string; staged: boolean }
    | { type: "agent.created"; agent: AgentInfo; clientNonce?: string }
    | { type: "agent.status"; agent: AgentInfo; availableCommands?: AgentSlashCommand[] }
    | { type: "agent.removed"; agentId: string }
    | { type: "agent.event"; agentId: string; generation?: number; seq?: number; event: AgentEventPayload }
    | { type: "models.login_event"; loginId: string; event: ModelLoginEventPayload }
    | { type: "models.login_prompt"; loginId: string; promptId: string; prompt: ModelLoginPromptSpec; timeoutMs?: number }
    | { type: "models.login_prompt_cancel"; loginId: string; promptId: string; reason?: string }
    | {
        type: "browser.frame";
        agentId: string;
        frameSeq: number;
        mimeType: "image/jpeg" | "image/png" | "image/webp";
        data: string;
        width: number;
        height: number;
        timestamp: number;
        url?: string;
        title?: string;
    }
    | {
        type: "browser.lease_state";
        agentId: string;
        mode: ControlMode;
        active: boolean;
        holderFingerprint?: string;
        holderLabel?: string;
        expiresAt?: number;
        reason?: string;
    }
    | { type: "rtc.offer"; rtcId: string; sdp: string; dtlsSha256: string }
    | { type: "rtc.answer"; rtcId: string; sdp: string; dtlsSha256: string }
    | { type: "rtc.ice"; rtcId: string; candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
    | { type: "rtc.close"; rtcId: string; reason?: string }
    | {
        type: "rtc.state";
        rtcId: string;
        state: RtcSessionState;
        transport?: "p2p" | "relay" | "unknown";
        desktopMode?: ControlMode;
        leaseActive?: boolean;
        reason?: string;
        p2pBytes?: number;
        turnBytes?: number;
    };
export type NodeMessage = Reply | NodeEvent;

// ---------------------------------------------------------------------------------------------------------------
// 5–6. Bridge socket (NDJSON) and `pika-node attach`

export const SOCKET_ENV = "PIKA_NODE_SOCKET";
export const PANE_ENV = "PIKA_NODE_PANE_ID";
export const PROGRAM_STATUS_ENV = "PI_PROGRAM_STATUS";

export type SocketHello =
    | { type: "hello"; role: "bridge"; paneId: string; pid: number; version: string; protocolVersion: number }
    | { type: "hello"; role: "client"; version: string; protocolVersion: number };
export type BridgeMessage =
    | SocketHello
    | { type: "status"; status: BridgeStatus }
    | { type: "open"; id: string; path: string; line?: number; column?: number }
    | { type: "diff"; id: string; path: string; staged?: boolean };
export type DaemonToBridge =
    | { type: "welcome"; version: string; protocolVersion: number }
    | { type: "reply"; id: string; result: { delivered: number }; error?: undefined }
    | { type: "reply"; id: string; error: { code: string; message?: string }; result?: undefined };

// ---------------------------------------------------------------------------------------------------------------
// Field checks

type Check = (value: unknown) => boolean;
/** Field name → check; a name starting with `?` is optional. */
type Spec = Record<string, Check>;
type Refine = (message: Record<string, unknown>) => boolean;

/** An own data property, never an accessor. */
export function data(value: unknown, key: string): unknown {
    if (!value || typeof value !== "object") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
}
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** UTF-8 length of a string without encoding it; lone surrogates count as U+FFFD (3 bytes). */
export function utf8Length(text: string): number {
    let length = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) length += 1;
        else if (code < 0x800) length += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { length += 4; i++; }
        else length += 3;
    }
    return length;
}

const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SOURCE = /^[A-Za-z0-9_.-]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const B64URL = /^[A-Za-z0-9_-]*$/;
const B64_ANY = /^[A-Za-z0-9+/_-]*={0,2}$/;
const DTLS_COLON_SHA256 = /^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){31}$/;
const DTLS_HEX_SHA256 = /^[0-9a-fA-F]{64}$/;

const str = (maxBytes: number): Check => value => typeof value === "string" && (value.length <= maxBytes / 3 || utf8Length(value) <= maxBytes);
/** Nonblank single-line text of at most `max` UTF-16 units. */
const label = (max: number): Check => value => typeof value === "string" && value.trim().length > 0 && value.length <= max && !CONTROL.test(value);
const id: Check = value => typeof value === "string" && ID.test(value);
const requestId: Check = value => typeof value === "string" && REQUEST_ID.test(value);
const safeId: Check = value => typeof value === "string" && SAFE_ID.test(value) && !value.includes("..");
const int = (min: number, max = Number.MAX_SAFE_INTEGER): Check => value => typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
const finiteNum: Check = value => typeof value === "number" && Number.isFinite(value);
const nonNegNum: Check = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
const unitRatio: Check = value => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
const time = int(0);
const bool: Check = value => typeof value === "boolean";
const literal = (...values: unknown[]): Check => value => values.includes(value);
const nullable = (check: Check): Check => value => value === null || check(value);
const hex64: Check = value => typeof value === "string" && HEX64.test(value);
export const isAbsolutePath: Check = value => typeof value === "string" && value.startsWith("/") && !value.includes("\0") && str(LIMITS.maxPathBytes)(value);
/** A file name: no slash, not `.` or `..`. */
const baseName: Check = value => label(255)(value) && !(value as string).includes("/") && value !== "." && value !== "..";
/** Unpadded base64url whose decoded length lies in [min, max] bytes. */
const b64url = (min: number, max: number): Check => value => {
    if (typeof value !== "string" || value.length % 4 === 1 || !B64URL.test(value)) return false;
    const bytes = Math.floor(value.length * 3 / 4);
    return bytes >= min && bytes <= max;
};
/** Standard or URL-safe base64 (optionally padded) whose decoded length lies in [min, max] bytes. */
const b64Any = (min: number, max: number): Check => value => {
    if (typeof value !== "string" || !B64_ANY.test(value)) return false;
    const trimmed = value.replace(/=+$/, "");
    if (trimmed.length % 4 === 1) return false;
    const bytes = Math.floor(trimmed.length * 3 / 4);
    return bytes >= min && bytes <= max;
};
const dtlsSha256: Check = value => typeof value === "string" && (DTLS_COLON_SHA256.test(value) || DTLS_HEX_SHA256.test(value));
const normalizeSha256 = (value: string): string | undefined => {
    if (DTLS_COLON_SHA256.test(value)) return value.replace(/:/g, "").toLowerCase();
    if (DTLS_HEX_SHA256.test(value)) return value.toLowerCase();
    return undefined;
};
/**
 * RFC-005 §3.1.2 single-fingerprint SDP check: requires at least one `a=fingerprint:` attribute and ensures
 * every session- and media-level `a=fingerprint:` attribute uses `sha-256` matching `expectedSha256`.
 */
export function verifySdpSingleFingerprint(sdp: string, expectedSha256: string): boolean {
    const expected = normalizeSha256(expectedSha256);
    if (!expected || typeof sdp !== "string" || sdp.length === 0) return false;
    let count = 0;
    for (const rawLine of sdp.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line.toLowerCase().startsWith("a=fingerprint:")) continue;
        const match = /^a=fingerprint:(\S+)\s+(\S+)$/i.exec(line);
        if (!match) return false;
        if (match[1]!.toLowerCase() !== "sha-256") return false;
        if (!DTLS_COLON_SHA256.test(match[2]!)) return false;
        if (match[2]!.replace(/:/g, "").toLowerCase() !== expected) return false;
        count++;
    }
    return count > 0;
}
const arrayOf = (check: Check, max: number, min = 0): Check => value => Array.isArray(value) && value.length >= min && value.length <= max && value.every(item => check(item));
const object = (spec: Spec, refine?: Refine): Check => value => {
    const parsed = fields(spec, value);
    return parsed !== undefined && (!refine || refine(parsed));
};
const anyObject: Check = isRecord;

/** Copies the fields of `spec` from `value`, dropping unknown ones; undefined when any is missing or invalid. */
function fields(spec: Spec, value: unknown, into: Record<string, unknown> = {}): Record<string, unknown> | undefined {
    if (!isRecord(value)) return undefined;
    for (const key of Object.keys(spec)) {
        const optional = key.startsWith("?");
        const name = optional ? key.slice(1) : key;
        const field = data(value, name);
        if (field === undefined) {
            if (optional) continue;
            return undefined;
        }
        if (!spec[key]!(field)) return undefined;
        into[name] = field;
    }
    return into;
}

/** A frame of a known type, an unknown type (ignored), or an invalid known one; `id` lets a node answer a request. */
export type Parsed<T> =
    | { ok: true; message: T }
    | { ok: false; reason: "unknown" | "invalid"; type?: string; id?: string };

function parser<T>(specs: Record<string, Spec>, tag = "type", refines: Record<string, Refine> = {}): (value: unknown) => Parsed<T> {
    return value => {
        const type = data(value, tag);
        const rawId = data(value, "id");
        const id = typeof rawId === "string" && REQUEST_ID.test(rawId) ? rawId : undefined;
        if (typeof type !== "string" || !Object.hasOwn(specs, type)) {
            return { ok: false, reason: "unknown", ...(typeof type === "string" ? { type } : {}), ...(id ? { id } : {}) };
        }
        const message = fields(specs[type]!, value, { [tag]: type });
        if (!message || (Object.hasOwn(refines, type) && !refines[type]!(message))) return { ok: false, reason: "invalid", type, ...(id ? { id } : {}) };
        return { ok: true, message: message as T };
    };
}

// ---------------------------------------------------------------------------------------------------------------
// Specs

const channel = id;
const limits = object({ heartbeatSeconds: int(1), maxFrameBytes: int(1), maxChannels: int(1) });
const routeFrame: Spec = { channel, body: anyObject };
const routeClose: Spec = { channel, code: label(64), "?reason": label(200) };
const spki = b64url(64, 200);

const nodeInfo = object({
    id, name: label(64), "?host": label(255), online: bool, "?version": label(64), "?publicKey": spki,
    "?connectedAt": time, "?lastSeenAt": time,
});

const transportVersion = literal(1, 2);

export const parseNodeToServer = parser<NodeToServer>({
    hello: { host: label(255), version: label(64), protocolVersions: arrayOf(int(1), 16, 1), publicKey: spki },
    frame: routeFrame,
    close: routeClose,
    ping: {},
    pong: {},
});
export const parseServerToNode = parser<ServerToNode>({
    welcome: { node: id, nodeName: label(64), serverVersion: label(64), limits, "?transportVersion": transportVersion },
    open: { channel, client: object({ session: label(64), "?userAgent": label(512), "?ip": label(64) }) },
    frame: routeFrame,
    close: routeClose,
    ping: { at: time },
    pong: {},
});
export const parseClientToServer = parser<ClientToServer>({
    open: { ref: requestId, node: id },
    frame: routeFrame,
    close: routeClose,
    ping: {},
    pong: {},
});
export const parseServerToClient = parser<ServerToClient>({
    welcome: { serverVersion: label(64), limits, "?transportVersion": transportVersion },
    nodes: { items: arrayOf(nodeInfo, 1_000) },
    opened: { ref: requestId, channel, node: id },
    refused: { ref: requestId, code: literal("unknown_node", "node_offline", "too_many_channels") },
    frame: routeFrame,
    close: routeClose,
    ping: { at: time },
    pong: {},
});

const P256_RAW = 65;
const SIGNATURE = 64;
export const parseChannelBody = parser<ChannelBody>({
    hs1: { v: int(1), clientKey: spki, eph: b64url(P256_RAW, P256_RAW), "?label": label(64) },
    hs2: { v: int(1), nodeKey: spki, eph: b64url(P256_RAW, P256_RAW), sig: b64url(SIGNATURE, SIGNATURE) },
    hs3: { sig: b64url(SIGNATURE, SIGNATURE) },
    hs_error: { code: label(64), "?fingerprint": hex64 },
    // The ciphertext is the plaintext plus a 16-byte tag.
    rec: { n: int(0, LIMITS.maxRecords - 1), ct: b64url(16, LIMITS.maxRecordBytes + 16) },
}, "t");

const activity = object({
    source: value => typeof value === "string" && SOURCE.test(value),
    id: label(160),
    label: label(240),
    "?kind": literal("agent", "workflow", "step"),
    "?state": literal("running", "waiting"),
    "?startedAt": time,
    "?model": label(240),
    "?progress": object({ completed: int(0), total: int(1) }, progress => (progress.completed as number) <= (progress.total as number)),
});
const paneSession = object({ id: label(160), "?name": label(240), cwd: isAbsolutePath, "?file": isAbsolutePath });
const uniqueActivities = (status: Record<string, unknown>): boolean => {
    const rows = status.activities as Activity[];
    const keys = new Set(rows.map(row => `${row.source}:${row.id}`));
    return keys.size === rows.length && (status.activityCount as number) >= rows.length;
};
const bridgeStatusSpec: Spec = {
    state: literal("idle", "busy", "waiting"),
    activities: arrayOf(activity, LIMITS.maxActivities),
    activityCount: int(0, LIMITS.maxActivityCount),
    "?session": paneSession,
    "?model": label(240),
    updatedAt: time,
};
export const isBridgeStatus: Check = object(bridgeStatusSpec, uniqueActivities);
const programStatus = object({
    state: literal("idle", "working", "blocked", "done", "error"),
    app: label(64),
    "?kind": literal("question", "permission", "auth"),
    "?message": label(240),
    at: time,
});
const paneView = object({ state: literal("idle", "busy", "waiting"), "?program": programStatus, "?bridge": isBridgeStatus, bridgeConnected: bool, unread: bool });

const terminalId = id;
/** The longest name a user may give a terminal or a checkout, in UTF-16 units. */
export const TERMINAL_LABEL = 120;
export const CHECKOUT_NAME = 120;
const CHECKOUT_ID = /^[0-9a-f]{32}$/;
const COMMIT = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
export const isCheckoutId: Check = value => typeof value === "string" && CHECKOUT_ID.test(value);
export const isCheckoutName: Check = label(CHECKOUT_NAME);
/** Text from the node's disk (folder and branch names), shown sanitized: nonempty, at most `max` UTF-16 units. */
const text = (max: number): Check => value => typeof value === "string" && value.length > 0 && value.length <= max;
/** A shell command: nonblank, may span lines, no control characters but newline and tab. */
const script: Check = value => typeof value === "string" && value.trim().length > 0 && value.length <= LIMITS.maxSetupScript
    && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value);
/** `object` that also rejects unknown fields, for what the node stores as given. */
const exactObject = (spec: Spec): Check => value => isRecord(value)
    && Object.keys(value).every(key => Object.hasOwn(spec, key) || Object.hasOwn(spec, `?${key}`)) && fields(spec, value) !== undefined;
export const isCheckoutSettings: Check = exactObject({ "?worktreeLocation": isAbsolutePath, "?worktreeBase": label(255), "?setupScript": script });
const worktree = object({
    path: isAbsolutePath, "?branch": text(1_024), "?head": value => typeof value === "string" && COMMIT.test(value),
    isMain: bool, prunable: bool, locked: bool, detached: bool,
});
const repositoryUrl: Check = value => typeof value === "string" && /^https?:\/\/[^/\s]+\/\S/.test(value) && str(2_048)(value);
/** Validates a `Checkout` (results are checked only for being objects; clients use this on checkout results). */
export const isCheckout: Check = object({
    id: isCheckoutId, kind: literal("git", "folder"), path: isAbsolutePath, "?commonDir": isAbsolutePath, "?repository": repositoryUrl,
    project: text(1_024), name: text(1_024), "?named": literal(true), source: literal("configured", "discovered", "terminal"),
    settings: isCheckoutSettings, worktrees: arrayOf(worktree, LIMITS.maxWorktrees), "?truncated": literal(true),
}, checkout => checkout.kind === "git" ? checkout.commonDir !== undefined : checkout.commonDir === undefined && checkout.repository === undefined && (checkout.worktrees as unknown[]).length === 0);
export const isWorktree: Check = worktree;
const cols = int(1, LIMITS.maxCols);
const rows = int(1, LIMITS.maxRows);
const env: Check = value => isRecord(value) && Object.keys(value).length <= LIMITS.maxEnv
    && Object.keys(value).every(key => /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) && str(32 * KiB)(data(value, key)) && !String(data(value, key)).includes("\0"));
const expected: Check = value => fields({ hash: hex64 }, value) !== undefined
    || fields({ mtimeMs: time, size: time }, value) !== undefined
    || data(value, "absent") === true;
const writeData = (message: Record<string, unknown>): boolean => message.encoding === "utf8"
    ? utf8Length(message.data as string) <= LIMITS.maxReadBytes
    : b64url(0, LIMITS.maxReadBytes)(message.data);
const AGENT_IDENT = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const agentIdent: Check = value => typeof value === "string" && AGENT_IDENT.test(value);
const AGENT_MODEL_ID = /^[A-Za-z0-9~@][A-Za-z0-9._:/@~+-]{0,255}$/;
const agentModelId: Check = value => typeof value === "string" && AGENT_MODEL_ID.test(value) && !value.includes("..");
const nonEmptyBounded = (maxBytes: number): Check => value => typeof value === "string" && value.length > 0 && str(maxBytes)(value);
const nonBlankString = (maxBytes: number): Check => value => typeof value === "string" && value.trim().length > 0 && str(maxBytes)(value);
const clientRole = literal("admin", "member");
const controlMode = literal("view_only", "interactive");
const modelAuthType = literal("api_key", "oauth");
const agentRunState = literal("idle", "running", "waiting_input", "waiting_approval", "interrupted", "hibernated", "queued");
const agentThinkingLevel = literal("off", "minimal", "low", "medium", "high", "xhigh", "max");
const serviceTier = literal(...SERVICE_TIERS);
export const isServiceTier = (value: unknown): value is ServiceTier => serviceTier(value);
const agentKind = literal(...AGENT_KINDS);
export const isAgentKind = (value: unknown): value is AgentKind => agentKind(value);
const conversationTools = exactObject({
    browser: bool,
    mcp: bool,
    memory: bool,
    web: bool,
});
export const isConversationTools = (value: unknown): value is ConversationTools => conversationTools(value);
const stopTaskScope = literal(...STOP_TASK_KINDS);
const stopTaskTarget: Check = value => {
    const kind = data(value, "kind");
    if (kind === "subagent") return exactObject({ kind: literal("subagent"), subagentId: safeId })(value);
    if (kind === "herder_launch" || kind === "herder_run") return exactObject({ kind: literal(kind), runId: safeId })(value);
    if (kind === "council") return exactObject({ kind: literal("council"), councilId: safeId })(value);
    return false;
};
export const isStopTaskTarget = (value: unknown): value is StopTaskTarget => stopTaskTarget(value);
const agentStopTaskResult = object({
    stopped: bool,
    scope: stopTaskScope,
    "?abortedIds": arrayOf(safeId, 1_024),
});
export const isAgentStopTaskResult = (value: unknown): value is AgentStopTaskResult => agentStopTaskResult(value);
const projectKey: Check = value => label(2_048)(value) && !/\s/.test(value as string);
const httpUrl: Check = value => typeof value === "string" && /^https?:\/\/[^/\s]+/.test(value) && str(2_048)(value) && !CONTROL.test(value);
const safeBranch: Check = value => label(255)(value) && !(value as string).startsWith("-");

/**
 * Validates a `checkout.clone` URL (RFC-004 §3.3.3): allows `https://` (no embedded userinfo), `ssh://`
 * (no embedded password), or SCP-style `[user@]host:path` (no `:` in user); rejects leading `-`, `ext::`,
 * `file://`, whitespace, and control characters.
 */
export const isCloneUrl: Check = value => {
    if (typeof value !== "string" || value.length === 0 || !str(2_048)(value)) return false;
    if (CONTROL.test(value) || /\s/.test(value) || value.startsWith("-")) return false;
    const lower = value.toLowerCase();
    if (lower.startsWith("ext::") || lower.startsWith("file://")) return false;
    if (lower.startsWith("https://")) {
        try {
            const parsed = new URL(value);
            if (parsed.protocol !== "https:" || !parsed.hostname) return false;
            if (parsed.username !== "" || parsed.password !== "") return false;
            return parsed.pathname.length > 1;
        } catch { return false; }
    }
    if (lower.startsWith("ssh://")) {
        try {
            const parsed = new URL(value);
            if (parsed.protocol !== "ssh:" || !parsed.hostname) return false;
            if (parsed.password !== "" || parsed.username.includes(":")) return false;
            return parsed.pathname.length > 1;
        } catch { return false; }
    }
    const scp = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9.-]+):([^\s:@]+)$/.exec(value);
    if (scp) {
        const [, user, host, repoPath] = scp;
        if (user?.startsWith("-")) return false;
        if (!host || host.startsWith("-") || host.startsWith(".") || (!user && !host.includes("."))) return false;
        if (!repoPath || repoPath.startsWith("-") || repoPath.startsWith("//")) return false;
        return true;
    }
    return false;
};

/** Validates an oversized `SessionEntry` stub (`> 256 KiB`) returned by `agent.attach` / `agent.entries`. */
export const isOversizedSessionEntryStub: Check = object({
    id: safeId,
    type: label(64),
    parentId: nullable(safeId),
    oversized: literal(true),
    byteLength: int(1),
    preview: str(16 * KiB),
});

const agentImage = object({ type: literal("image"), data: nonEmptyBounded(LIMITS.maxAgentCommandBytes), mimeType: label(128) });
const agentInitialPrompt = object({
    message: nonEmptyBounded(LIMITS.maxAgentCommandBytes),
    "?images": arrayOf(agentImage, LIMITS.maxAgentImages),
});
const agentPrewarmStatus = literal("already_warm", "hydrating", "skipped_headroom", "skipped_state");
export const isAgentPrewarmResult: Check = object({
    status: agentPrewarmStatus,
    agentId: id,
});
const agentCommand: Check = value => {
    const type = data(value, "type");
    if (type === "prompt") {
        return fields({
            type: literal("prompt"),
            message: nonEmptyBounded(LIMITS.maxAgentCommandBytes),
            "?images": arrayOf(agentImage, LIMITS.maxAgentImages),
            "?streamingBehavior": literal("steer", "followUp"),
        }, value) !== undefined;
    }
    if (type === "steer" || type === "follow_up") {
        return fields({
            type: literal(type),
            message: nonEmptyBounded(LIMITS.maxAgentCommandBytes),
            "?images": arrayOf(agentImage, LIMITS.maxAgentImages),
        }, value) !== undefined;
    }
    if (type === "abort") return fields({ type: literal("abort") }, value) !== undefined;
    if (type === "set_model") {
        return fields({
            type: literal("set_model"),
            provider: agentIdent,
            modelId: agentModelId,
            "?thinking": agentThinkingLevel,
            "?serviceTier": serviceTier,
        }, value) !== undefined;
    }
    if (type === "set_thinking_level") {
        return fields({ type: literal("set_thinking_level"), level: agentThinkingLevel }, value) !== undefined;
    }
    if (type === "set_service_tier") {
        return fields({ type: literal("set_service_tier"), serviceTier }, value) !== undefined;
    }
    if (type === "compact") {
        return fields({ type: literal("compact"), "?customInstructions": str(64 * KiB) }, value) !== undefined;
    }
    if (type === "new_session") {
        return fields({ type: literal("new_session"), "?parentSession": safeId }, value) !== undefined;
    }
    if (type === "fork") {
        return fields({ type: literal("fork"), entryId: safeId }, value) !== undefined;
    }
    if (type === "navigate_tree") {
        return fields({
            type: literal("navigate_tree"),
            targetId: safeId,
            "?summarize": bool,
            "?customInstructions": str(64 * KiB),
            "?replaceInstructions": bool,
            "?label": label(256),
        }, value) !== undefined;
    }
    return false;
};
const agentUiResponse: Check = value =>
    exactObject({ value: str(LIMITS.maxAgentCommandBytes) })(value)
    || exactObject({ confirmed: bool })(value)
    || exactObject({ cancelled: literal(true) })(value)
    || exactObject({ choice: literal("apply", "approve", "reject"), "?note": str(64 * KiB) })(value)
    || exactObject({ selected: arrayOf(label(64), 256), "?note": str(64 * KiB) })(value);

const browserInputEvent: Check = value => {
    const kind = data(value, "kind");
    if (kind === "mouse") {
        return object({
            kind: literal("mouse"),
            action: literal("move", "down", "up", "click"),
            x: finiteNum,
            y: finiteNum,
            "?button": literal("left", "middle", "right"),
            "?clickCount": int(1, 10),
            "?modifiers": int(0, 63),
        })(value);
    }
    if (kind === "wheel") {
        return object({
            kind: literal("wheel"),
            x: finiteNum,
            y: finiteNum,
            deltaX: finiteNum,
            deltaY: finiteNum,
            "?modifiers": int(0, 63),
        })(value);
    }
    if (kind === "key") {
        return object({
            kind: literal("key"),
            action: literal("down", "up", "char"),
            key: value => typeof value === "string" && value.length > 0 && str(128)(value),
            "?code": label(64),
            "?text": str(256),
            "?modifiers": int(0, 63),
        })(value);
    }
    if (kind === "navigate") {
        return object({
            kind: literal("navigate"),
            action: literal("goto", "back", "forward", "reload"),
            "?url": httpUrl,
        }, event => event.action !== "goto" || event.url !== undefined)(value);
    }
    return false;
};

const rtcUrl: Check = value => typeof value === "string" && /^(?:stuns?|turns?):[^\s]+$/i.test(value) && str(2_048)(value) && !CONTROL.test(value);
const rtcIceServer = object({
    urls: value => rtcUrl(value) || arrayOf(rtcUrl, 16, 1)(value),
    "?username": str(512),
    "?credential": str(2_048),
});
const rtcTarget = object({ kind: literal("terminal", "browser", "desktop", "port", "fs"), "?id": safeId });
const rtcOfferAnswerSpec: Spec = {
    rtcId: id,
    sdp: value => typeof value === "string" && value.length > 0 && str(256 * KiB)(value),
    dtlsSha256,
};
const rtcIceSpec: Spec = {
    rtcId: id,
    candidate: str(4 * KiB),
    "?sdpMid": nullable(label(64)),
    "?sdpMLineIndex": nullable(int(0, 1_024)),
};

export const parseClientMessage = parser<ClientMessage>({
    "term.create": { id: requestId, cols, rows, "?cwd": isAbsolutePath, "?argv": arrayOf(label(4_096), LIMITS.maxArgv, 1), "?env": env },
    "term.list": { id: requestId },
    "term.attach": { id: requestId, terminalId },
    "term.detach": { id: requestId, terminalId },
    "term.kill": { id: requestId, terminalId, "?signal": literal("SIGTERM", "SIGHUP", "SIGINT", "SIGKILL") },
    "term.cwd": { id: requestId, terminalId },
    "term.input": { terminalId, data: str(LIMITS.maxInputBytes), "?writerEpoch": int(0), "?inSeq": int(0) },
    "term.resize": { terminalId, cols, rows, "?claim": bool },
    "pane.seen": { terminalId },
    "pane.unread": { terminalId },
    "term.rename": { id: requestId, terminalId, label: nullable(label(TERMINAL_LABEL)) },
    "term.restart": { id: requestId, terminalId },
    "clients.list": { id: requestId },
    "clients.allow": { id: requestId, fingerprint: hex64, "?role": clientRole, "?label": label(64) },
    "clients.remove": { id: requestId, fingerprint: hex64 },
    "agent.list": { id: requestId, "?includeArchived": bool },
    "agent.spawn": {
        id: requestId,
        cwd: isAbsolutePath,
        "?name": label(LIMITS.maxAgentName),
        "?provider": agentIdent,
        "?model": agentModelId,
        "?thinking": agentIdent,
        "?serviceTier": serviceTier,
        "?clientNonce": safeId,
        "?autoAttach": bool,
        "?selfdrive": bool,
        "?initialPrompt": agentInitialPrompt,
        "?deferHydration": bool,
    },
    "agent.prewarm": { id: requestId, agentId: id },
    "agent.attach": { id: requestId, agentId: id, "?afterEntryId": safeId, "?limit": int(1, LIMITS.maxAgentPageLimit) },
    "agent.entries": { id: requestId, agentId: id, beforeEntryId: safeId, limit: int(1, LIMITS.maxAgentPageLimit) },
    "agent.entry_read": { id: requestId, agentId: id, entryId: safeId, offset: int(0), length: int(1, LIMITS.maxEntryReadBytes) },
    "agent.detach": { id: requestId, agentId: id },
    "agent.command": { id: requestId, agentId: id, command: agentCommand },
    "agent.set_service_tier": { id: requestId, agentId: id, serviceTier },
    "agent.respond": { id: requestId, agentId: id, requestId, response: agentUiResponse },
    "agent.archive": { id: requestId, agentId: id, archived: bool, "?pinned": bool },
    "agent.resume": { id: requestId, sessionId: safeId },
    "agent.delete": { id: requestId, sessionId: safeId },
    "agent.stop": { id: requestId, agentId: id, "?signal": literal("SIGTERM", "SIGKILL") },
    "agent.stopTask": { id: requestId, agentId: id, target: stopTaskTarget },
    "agent.models": { id: requestId },
    "conversation.spawn": {
        id: requestId,
        "?name": label(LIMITS.maxAgentName),
        "?provider": agentIdent,
        "?model": agentModelId,
        "?thinking": agentIdent,
        "?serviceTier": serviceTier,
        "?conversationTools": conversationTools,
        "?clientNonce": safeId,
        "?autoAttach": bool,
        "?initialPrompt": agentInitialPrompt,
        "?deferHydration": bool,
    },
    "conversation.updateTools": { id: requestId, agentId: id, conversationTools },
    "models.status": { id: requestId },
    "models.login_start": { id: requestId, providerId: agentIdent, authType: modelAuthType },
    "models.login_respond": { id: requestId, loginId: id, promptId: requestId, "?value": str(16 * KiB), "?cancelled": literal(true) },
    "models.login_cancel": { id: requestId, loginId: id },
    "models.logout": { id: requestId, providerId: agentIdent },
    "models.sync_magpie": { id: requestId, "?providerId": agentIdent, apiKey: nonBlankString(16 * KiB), "?baseUrl": httpUrl, "?env": env },
    "node.upgrade": { id: requestId, "?version": agentIdent, "?force": bool, "?drainTimeoutSec": int(0, 3_600) },
    "node.diagnostics": { id: requestId, "?includeLogs": bool },
    "browser.attach": { id: requestId, agentId: id, "?maxWidth": int(64, 4_096), "?maxHeight": int(64, 4_096), "?quality": int(1, 100) },
    "browser.detach": { id: requestId, agentId: id },
    "browser.ack": { agentId: id, frameSeq: int(1) },
    "browser.input": { agentId: id, event: browserInputEvent },
    "browser.control": { id: requestId, agentId: id, mode: controlMode, "?pauseRun": bool },
    "browser.inspect": { id: requestId, agentId: id, x: unitRatio, y: unitRatio },
    "rtc.open": { id: requestId, "?iceServers": arrayOf(rtcIceServer, 16), targets: arrayOf(rtcTarget, 32, 1), "?desktopMode": controlMode },
    "rtc.offer": rtcOfferAnswerSpec,
    "rtc.answer": rtcOfferAnswerSpec,
    "rtc.ice": rtcIceSpec,
    "rtc.close": { id: requestId, rtcId: id, "?reason": str(512) },
    "rtc.control": { id: requestId, rtcId: id, mode: controlMode, "?pauseRun": bool, "?displayId": label(64) },
    "rtc.clipboard": { id: requestId, rtcId: id, text: str(LIMITS.maxInputBytes) },
    "checkouts.list": { id: requestId },
    "checkout.add": { id: requestId, path: isAbsolutePath },
    "checkout.clone": { id: requestId, url: isCloneUrl, targetPath: isAbsolutePath, "?branch": safeBranch },
    "checkout.create": { id: requestId, targetPath: isAbsolutePath, "?name": isCheckoutName, "?initGit": bool },
    "checkout.hide": { id: requestId, checkoutId: isCheckoutId },
    "checkout.unhide": { id: requestId, checkoutId: isCheckoutId },
    "checkout.update": { id: requestId, checkoutId: isCheckoutId, "?name": nullable(isCheckoutName), "?settings": isCheckoutSettings },
    "worktree.create": { id: requestId, checkoutId: isCheckoutId, name: label(255), "?base": label(255), "?cols": cols, "?rows": rows },
    "worktree.remove": { id: requestId, checkoutId: isCheckoutId, path: isAbsolutePath, "?deleteBranch": bool, "?force": bool },
    "fs.readDir": { id: requestId, path: isAbsolutePath },
    "fs.read": { id: requestId, path: isAbsolutePath },
    "fs.write": { id: requestId, path: isAbsolutePath, encoding: literal("utf8", "base64"), data: value => typeof value === "string", expected, "?mode": int(0, 0o7777) },
    "fs.watch": { id: requestId, path: isAbsolutePath },
    "fs.unwatch": { id: requestId, watch: id },
    "fs.gitShow": { id: requestId, path: isAbsolutePath, ref: literal("HEAD", "index") },
    "fs.list": { id: requestId, root: isAbsolutePath, "?limit": int(1, LIMITS.maxListEntries) },
    "git.status": { id: requestId, root: isAbsolutePath },
    "fs.uploadStart": { id: requestId, name: baseName, size: int(0, LIMITS.maxUploadBytes), "?dir": isAbsolutePath },
    "fs.uploadChunk": { id: requestId, upload: id, offset: int(0, LIMITS.maxUploadBytes), data: b64url(1, LIMITS.maxUploadChunkBytes) },
    "fs.uploadFinish": { id: requestId, upload: id, hash: hex64 },
    "fs.uploadCancel": { id: requestId, upload: id },
}, "type", {
    "term.input": message => (message.writerEpoch === undefined) === (message.inSeq === undefined),
    "fs.write": writeData,
    "agent.spawn": message => message.provider === undefined || message.model !== undefined,
    "conversation.spawn": message => message.provider === undefined || message.model !== undefined,
    "models.login_respond": message => (message.value !== undefined) !== (message.cancelled === true),
});

const snapshot = object({ data: str(LIMITS.maxSnapshotBytes), cols, rows, outputSequence: int(0) });
const terminalInfo = object({
    terminalId, title: str(4 * KiB), cwd: isAbsolutePath, cols, rows, pid: int(0), createdAt: time,
    argv: arrayOf(value => typeof value === "string", LIMITS.maxArgv + 2, 1),
    "?exited": object({ code: nullable(int(-(2 ** 31), 2 ** 31)), signal: nullable(label(32)) }),
    "?status": paneView,
    "?label": label(TERMINAL_LABEL),
    "?checkoutId": isCheckoutId,
    "?worktreePath": isAbsolutePath,
    "?role": label(32),
});
const diffReviewPayload = object({
    path: str(LIMITS.maxPathBytes),
    before: str(512 * KiB),
    after: str(512 * KiB),
    "?tool": literal("edit", "write"),
    "?existed": bool,
    "?diff": str(512 * KiB),
    "?findings": arrayOf(anyObject, 256),
    "?lintError": str(16 * KiB),
});
const findingsPickerItem = object({
    id: label(64),
    title: str(1_024),
    summary: str(16 * KiB),
    "?kind": str(128),
    "?effort": str(64),
    "?risk": str(64),
    "?confidence": str(64),
    "?evidence": str(4 * KiB),
    "?recommended": bool,
    "?dependsOn": arrayOf(label(64), 128),
});
const findingsPickerPayload = object({
    "?title": str(1_024),
    findings: arrayOf(findingsPickerItem, 256, 1),
});
const herderReviewPayload = object({
    "?kind": literal("goal", "delivery", "confirm"),
    "?markdown": str(256 * KiB),
    "?body": str(256 * KiB),
    "?summary": str(256 * KiB),
    "?footerNote": str(4 * KiB),
    "?allowNote": bool,
});
const pendingAgentUIRequest: Check = value => {
    const method = data(value, "method");
    if (method === "select") return object({ id: requestId, method: literal("select"), title: str(16 * KiB), options: arrayOf(str(4 * KiB), 512), "?timeout": int(0), createdAt: time })(value);
    if (method === "confirm") return object({ id: requestId, method: literal("confirm"), title: str(16 * KiB), message: str(64 * KiB), "?timeout": int(0), createdAt: time })(value);
    if (method === "input") return object({ id: requestId, method: literal("input"), title: str(16 * KiB), "?placeholder": str(4 * KiB), "?timeout": int(0), createdAt: time })(value);
    if (method === "editor") return object({ id: requestId, method: literal("editor"), title: str(16 * KiB), "?prefill": str(256 * KiB), createdAt: time })(value);
    if (method === "diff_review") return object({ id: requestId, method: literal("diff_review"), title: str(16 * KiB), payload: diffReviewPayload, "?timeout": int(0), createdAt: time })(value);
    if (method === "findings_picker") return object({ id: requestId, method: literal("findings_picker"), title: str(16 * KiB), payload: findingsPickerPayload, "?timeout": int(0), createdAt: time })(value);
    if (method === "herder_review") return object({ id: requestId, method: literal("herder_review"), title: str(16 * KiB), payload: herderReviewPayload, "?timeout": int(0), createdAt: time })(value);
    return false;
};
const SLASH_COMMAND_NAME = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const slashCommandName: Check = value => typeof value === "string" && SLASH_COMMAND_NAME.test(value);
const agentContextUsage = object({
    tokens: int(0),
    contextWindow: int(1),
    percent: int(0, 100),
});
export const isAgentContextUsage: Check = agentContextUsage;

const agentTurnTelemetry = object({
    id: nonEmptyBounded(128),
    turnIndex: int(0),
    ttftMs: nonNegNum,
    thinkingMs: nonNegNum,
    outputMs: nonNegNum,
    toolMs: nonNegNum,
    "?tokensPerSec": nonNegNum,
    "?thinkingTokens": int(0),
    "?outputTokens": int(0),
    toolCount: int(0),
    "?costUsd": nonNegNum,
    "?detail": str(1_024),
});
export const isAgentTurnTelemetry = (value: unknown): value is AgentTurnTelemetry => agentTurnTelemetry(value);

const agentToolStatEntry = object({
    name: nonEmptyBounded(256),
    calls: int(0),
    errors: int(0),
    totalMs: nonNegNum,
});
export const isAgentToolStatEntry = (value: unknown): value is AgentToolStatEntry => agentToolStatEntry(value);

const agentToolHotspot = object({
    callId: nonEmptyBounded(256),
    name: nonEmptyBounded(256),
    summary: str(1_024),
    durationMs: nonNegNum,
    "?isError": bool,
});
export const isAgentToolHotspot = (value: unknown): value is AgentToolHotspot => agentToolHotspot(value);

const agentChatroomSummary = object({
    room: nonEmptyBounded(256),
    unread: int(0),
    peerCount: int(0),
    "?lastSender": str(256),
    "?lastPreview": str(1_024),
    "?lastAt": time,
    "?isRep": bool,
});
export const isAgentChatroomSummary = (value: unknown): value is AgentChatroomSummary => agentChatroomSummary(value);

const agentUsageTelemetry = object({
    input: int(0),
    output: int(0),
    thinking: int(0),
    cacheRead: int(0),
    cacheWrite: int(0),
    totalTokens: int(0),
    "?costUsd": nonNegNum,
    "?cacheSavedUsd": nonNegNum,
});

const agentContextBreakdown = object({
    system: int(0),
    cacheRead: int(0),
    input: int(0),
    thinking: int(0),
    output: int(0),
    window: int(0),
    "?systemPrompt": int(0),
    "?toolDefinitions": int(0),
    "?userMessages": int(0),
    "?assistantText": int(0),
    "?toolCalls": int(0),
    "?toolResults": int(0),
});

const agentToolStats = object({
    totalCalls: int(0),
    errorCount: int(0),
    totalDurationMs: nonNegNum,
    byTool: arrayOf(agentToolStatEntry, 256),
    hotspots: arrayOf(agentToolHotspot, 64),
});

const agentTelemetrySnapshot = object({
    "?tokensPerSec": nonNegNum,
    "?sparkline": arrayOf(nonNegNum, 64),
    "?ttftMs": nonNegNum,
    "?usage": agentUsageTelemetry,
    "?contextBreakdown": agentContextBreakdown,
    "?turns": arrayOf(agentTurnTelemetry, 64),
    "?toolStats": agentToolStats,
    "?chatrooms": arrayOf(agentChatroomSummary, 64),
});
export const isAgentTelemetrySnapshot = (value: unknown): value is AgentTelemetrySnapshot => agentTelemetrySnapshot(value);

const agentSlashCommand = object({
    name: slashCommandName,
    "?description": str(1_024),
    "?source": literal("builtin", "extension", "prompt", "skill"),
});
export const isAgentSlashCommand: Check = agentSlashCommand;

const agentModelCost = object({
    input: nonNegNum,
    output: nonNegNum,
    "?cacheRead": nonNegNum,
    "?cacheWrite": nonNegNum,
});
const agentModelOption = object({
    id: label(256),
    "?name": label(256),
    "?reasoning": bool,
    "?contextWindow": int(1),
    "?cost": agentModelCost,
});
export const isAgentModelOption: Check = agentModelOption;

const FORBIDDEN_MODEL_CATALOG_KEYS = [
    "authTypes", "activeType", "source", "expiresAt", "apiKey", "token", "key", "secret", "credentials", "credential", "env",
] as const;
const agentModelProviderCatalog: Check = value => {
    if (!isRecord(value)) return false;
    for (const forbidden of FORBIDDEN_MODEL_CATALOG_KEYS) {
        if (data(value, forbidden) !== undefined) return false;
    }
    return object({
        providerId: label(256),
        name: label(256),
        configured: bool,
        models: arrayOf(agentModelOption, 4_096),
    })(value);
};
export const isAgentModelProviderCatalog: Check = agentModelProviderCatalog;
export const isAgentModelsResult: Check = object({
    providers: arrayOf(agentModelProviderCatalog, 512),
});

const BROWSER_TAG = /^[a-z][a-z0-9:._-]{0,63}$/;
const browserTagName: Check = value => typeof value === "string" && BROWSER_TAG.test(value);
const browserClassName: Check = value => label(128)(value) && !/\s/.test(value as string);
const browserInspectBox = object({
    x: unitRatio,
    y: unitRatio,
    width: unitRatio,
    height: unitRatio,
});
export const isBrowserInspectBox: Check = browserInspectBox;
export const isBrowserInspectResult: Check = object({
    found: bool,
    "?selector": label(256),
    "?tagName": browserTagName,
    "?id": label(128),
    "?classes": arrayOf(browserClassName, 8),
    "?text": label(200),
    "?ariaLabel": label(160),
    "?box": browserInspectBox,
}, result => result.found === true || (
    result.selector === undefined
    && result.tagName === undefined
    && result.id === undefined
    && result.classes === undefined
    && result.text === undefined
    && result.ariaLabel === undefined
    && result.box === undefined
));

const agentInfo = object({
    agentId: id,
    sessionId: safeId,
    rootSessionId: safeId,
    cwd: isAbsolutePath,
    "?name": label(LIMITS.maxAgentName),
    runState: agentRunState,
    archived: bool,
    pinned: bool,
    generation: int(0),
    leafId: nullable(safeId),
    pendingRequests: arrayOf(pendingAgentUIRequest, 128),
    "?pid": int(0),
    "?createdAt": time,
    "?updatedAt": time,
    "?provider": label(256),
    "?model": label(256),
    "?thinking": label(256),
    "?serviceTier": serviceTier,
    "?sessionFile": isAbsolutePath,
    "?exited": object({ code: nullable(int(-(2 ** 31), 2 ** 31)), signal: nullable(label(32)) }),
    "?checkoutId": isCheckoutId,
    "?worktreePath": isAbsolutePath,
    "?contextUsage": agentContextUsage,
    "?telemetry": agentTelemetrySnapshot,
    "?sessionModes": arrayOf(label(64), 64),
    "?kind": agentKind,
    "?workspaceId": safeId,
    "?projectKey": projectKey,
    "?projectName": label(1_024),
    "?projectRoot": isAbsolutePath,
    "?conversationTools": conversationTools,
    "?activeDescendants": int(0),
}, info => {
    if (utf8Length(JSON.stringify(info)) > LIMITS.maxAgentEventBytes) return false;
    if (info.kind === "conversation") {
        return info.workspaceId === undefined
            && info.projectKey === undefined
            && info.projectName === undefined
            && info.projectRoot === undefined;
    }
    return info.conversationTools === undefined;
});
export const isAgentInfo: Check = agentInfo;

const agentAttachEntry: Check = value => isOversizedSessionEntryStub(value)
    || object({ id: safeId, type: label(64), "?parentId": nullable(safeId) })(value);
export const isAgentAttachResult: Check = object({
    generation: int(0),
    sessionId: safeId,
    leafId: nullable(safeId),
    entries: arrayOf(agentAttachEntry, 100_000),
    hasMoreBefore: bool,
    resync: bool,
    "?inflight": anyObject,
    runState: agentRunState,
    pendingRequests: arrayOf(pendingAgentUIRequest, 128),
    "?agent": agentInfo,
    "?availableCommands": arrayOf(agentSlashCommand, LIMITS.maxAvailableCommands),
});

const agentEventPayload: Check = value => {
    const type = data(value, "type");
    if (type === "message_update") {
        // Delta-only invariant (RFC-004 §3.2): forbid full `message` echoes.
        if (data(value, "message") !== undefined) return false;
        return object({
            type: literal("message_update"),
            agentId: id,
            messageId: safeId,
            contentIndex: int(0),
            kind: label(64),
            delta: str(LIMITS.maxAgentEventBytes),
        })(value);
    }
    if (type === "bash_execution_update") {
        return object({
            type: literal("bash_execution_update"),
            agentId: id,
            "?toolCallId": label(128),
            "?command": str(16 * KiB),
            delta: str(LIMITS.maxAgentEventBytes),
            "?stream": literal("stdout", "stderr"),
        })(value);
    }
    if (type === "host_exit") {
        return object({
            type: literal("host_exit"),
            agentId: id,
            code: nullable(int(-(2 ** 31), 2 ** 31)),
            signal: nullable(label(32)),
            lostRun: bool,
        })(value);
    }
    if (type === "subagents_telemetry") {
        return object({ type: literal("subagents_telemetry"), agentId: id, payload: anyObject })(value);
    }
    if (type === "herder_run") {
        return object({ type: literal("herder_run"), agentId: id, runId: safeId, payload: anyObject })(value);
    }
    if (type === "processes_state") {
        return object({ type: literal("processes_state"), agentId: id, processes: arrayOf(anyObject, 256) })(value);
    }
    if (type === "extension_ui_request") {
        return object({ type: literal("extension_ui_request"), agentId: id, request: pendingAgentUIRequest })(value);
    }
    return object({ type: label(128) })(value);
};

const modelAuthInfoLink = object({ url: httpUrl, "?label": label(256) });
const modelLoginEventPayload: Check = value => {
    const type = data(value, "type");
    if (type === "info") return object({ type: literal("info"), message: str(8 * KiB), "?links": arrayOf(modelAuthInfoLink, 16) })(value);
    if (type === "auth_url") return object({ type: literal("auth_url"), url: httpUrl, "?instructions": str(8 * KiB) })(value);
    if (type === "device_code") {
        return object({
            type: literal("device_code"),
            userCode: label(128),
            verificationUri: httpUrl,
            "?openBrowserOnConfirm": bool,
            "?copyCodeOnConfirm": bool,
            "?intervalSeconds": int(1, 3_600),
            "?expiresInSeconds": int(1, 86_400),
        })(value);
    }
    if (type === "progress") return object({ type: literal("progress"), message: str(4 * KiB) })(value);
    if (type === "complete") return object({ type: literal("complete"), providerId: agentIdent, authType: modelAuthType })(value);
    if (type === "error") return object({ type: literal("error"), "?code": label(64), message: str(4 * KiB) })(value);
    if (type === "cancelled") return object({ type: literal("cancelled"), "?reason": str(1_024) })(value);
    return false;
};
const modelAuthPromptOption = object({ id: label(128), label: label(256), "?description": str(1_024) });
const modelLoginPromptSpec: Check = value => {
    const type = data(value, "type");
    if (type === "text" || type === "secret" || type === "manual_code") {
        return object({ type: literal(type), message: str(4 * KiB), "?placeholder": str(512) })(value);
    }
    if (type === "select") {
        return object({ type: literal("select"), message: str(4 * KiB), options: arrayOf(modelAuthPromptOption, 128, 1) })(value);
    }
    return false;
};

const replyError = object({ code: label(64), message: str(4 * KiB), "?current": object({ size: time, mtimeMs: time, "?hash": hex64 }) });

/** Validates node messages; `reply.result` is checked only for being an object, its shape is the request's. */
export const parseNodeMessage = parser<NodeMessage>({
    reply: { id: requestId, "?result": anyObject, "?error": replyError },
    welcome: {
        node: id, name: label(64), host: label(255), home: isAbsolutePath, version: label(64), protocolVersion: int(1),
        "?buildNumber": int(1),
        "?activeRuns": int(0),
        "?role": clientRole,
        capabilities: arrayOf(label(64), 64),
        limits: object({ maxRecordBytes: int(1), maxSnapshotBytes: int(1), maxReadBytes: int(1), maxUploadBytes: int(1), maxUploadChunkBytes: int(1) }),
    },
    error: { code: label(64), message: str(4 * KiB), "?terminalId": terminalId },
    "term.created": { terminal: terminalInfo },
    "term.removed": { terminalId, "?replacedBy": terminalId },
    "term.output": { terminalId, seq: int(1), data: str(LIMITS.maxOutputChunkBytes) },
    "term.input_ack": { terminalId, writerEpoch: int(0), upToInSeq: int(0) },
    "term.snapshot": { terminalId, snapshot },
    "term.resized": { terminalId, cols, rows, owned: bool },
    "term.title": { terminalId, title: str(4 * KiB) },
    "term.renamed": { terminalId, label: nullable(label(TERMINAL_LABEL)) },
    "checkouts.changed": { checkouts: arrayOf(isCheckout, LIMITS.maxCheckouts), truncated: bool },
    "term.placed": { terminalId, checkoutId: nullable(isCheckoutId), worktreePath: nullable(isAbsolutePath) },
    "term.exit": { terminalId, code: nullable(int(-(2 ** 31), 2 ** 31)), signal: nullable(label(32)) },
    "fs.changed": { watch: id, path: isAbsolutePath, kind: literal("change", "rename", "gone") },
    "pane.status": { terminalId, status: nullable(paneView) },
    "pane.open": { terminalId, path: isAbsolutePath, "?line": int(1), "?column": int(1) },
    "pane.diff": { terminalId, path: isAbsolutePath, staged: bool },
    "agent.created": { agent: agentInfo, "?clientNonce": safeId },
    "agent.status": { agent: agentInfo, "?availableCommands": arrayOf(agentSlashCommand, LIMITS.maxAvailableCommands) },
    "agent.removed": { agentId: id },
    "agent.event": { agentId: id, "?generation": int(0), "?seq": int(1), event: agentEventPayload },
    "models.login_event": { loginId: id, event: modelLoginEventPayload },
    "models.login_prompt": { loginId: id, promptId: requestId, prompt: modelLoginPromptSpec, "?timeoutMs": int(1) },
    "models.login_prompt_cancel": { loginId: id, promptId: requestId, "?reason": str(1_024) },
    "browser.frame": {
        agentId: id,
        frameSeq: int(1),
        mimeType: literal("image/jpeg", "image/png", "image/webp"),
        data: b64Any(1, LIMITS.maxBrowserFrameBytes),
        width: int(1, 8_192),
        height: int(1, 8_192),
        timestamp: time,
        "?url": str(4 * KiB),
        "?title": str(1_024),
    },
    "browser.lease_state": {
        agentId: id,
        mode: controlMode,
        active: bool,
        "?holderFingerprint": hex64,
        "?holderLabel": label(64),
        "?expiresAt": time,
        "?reason": str(512),
    },
    "rtc.offer": rtcOfferAnswerSpec,
    "rtc.answer": rtcOfferAnswerSpec,
    "rtc.ice": rtcIceSpec,
    "rtc.close": { rtcId: id, "?reason": str(512) },
    "rtc.state": {
        rtcId: id,
        state: literal("opening", "connecting", "connected", "suspended", "closed", "failed"),
        "?transport": literal("p2p", "relay", "unknown"),
        "?desktopMode": controlMode,
        "?leaseActive": bool,
        "?reason": str(512),
        "?p2pBytes": int(0),
        "?turnBytes": int(0),
    },
}, "type", {
    reply: message => (message.result === undefined) !== (message.error === undefined),
    "agent.event": message => {
        const eventAgentId = data(message.event, "agentId");
        return eventAgentId === undefined || eventAgentId === message.agentId;
    },
});

export const parseBridgeMessage = parser<BridgeMessage>({
    hello: { role: literal("bridge", "client"), "?paneId": id, "?pid": int(1), version: label(64), protocolVersion: int(1) },
    status: { status: isBridgeStatus },
    open: { id: requestId, path: isAbsolutePath, "?line": int(1), "?column": int(1) },
    diff: { id: requestId, path: isAbsolutePath, "?staged": bool },
}, "type", { hello: message => message.role === "client" || (message.paneId !== undefined && message.pid !== undefined) });

export const parseDaemonToBridge = parser<DaemonToBridge>({
    welcome: { version: label(64), protocolVersion: int(1) },
    reply: { id: requestId, "?result": object({ delivered: int(0) }), "?error": object({ code: label(64), "?message": str(4 * KiB) }) },
}, "type", { reply: message => (message.result === undefined) !== (message.error === undefined) });

// ---------------------------------------------------------------------------------------------------------------
// Pane status

const PROGRAM_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);
const PROGRAM_KINDS = new Set(["question", "permission", "auth"]);

/**
 * The payload of an OSC 7501 sequence after `7501;`, e.g. `state=blocked:app=pi:kind=question:msg=<base64>`.
 * `clear` drops the program status; undefined means the payload is not a status (the `?` query, or malformed).
 */
export function parseProgramStatus(payload: string, at: number): ProgramStatus | "clear" | undefined {
    if (payload.length > 4 * KiB) return undefined;
    const pairs = new Map<string, string>();
    for (const part of payload.split(":")) {
        const eq = part.indexOf("=");
        if (eq <= 0) return undefined;
        const key = part.slice(0, eq);
        if (pairs.has(key)) return undefined;
        pairs.set(key, part.slice(eq + 1));
    }
    const state = pairs.get("state");
    const app = pairs.get("app");
    if (!state || !PROGRAM_STATES.has(state) || !app || !label(64)(app)) return undefined;
    if (state === "clear") return "clear";
    const status: ProgramStatus = { state: state as ProgramState, app, at };
    const kind = pairs.get("kind");
    if (kind !== undefined && PROGRAM_KINDS.has(kind)) status.kind = kind as ProgramStatus["kind"];
    const msg = pairs.get("msg");
    if (msg !== undefined) {
        const message = decodeBase64Text(msg);
        const clean = message === undefined ? "" : sanitize(message).replace(/\s+/g, " ").trim().slice(0, 240);
        if (clean) status.message = clean;
    }
    return status;
}

/** The merged pane state (NODE.md, "Pane status"): program status first, bridge activities keep it busy, waiting wins. */
export function mergeState(program: ProgramStatus | undefined, bridge: BridgeStatus | undefined): PaneState {
    const root: PaneState = program
        ? program.state === "blocked" ? "waiting" : program.state === "working" ? "busy" : "idle"
        : bridge?.state ?? "idle";
    if (root === "waiting" || bridge?.state === "waiting" || bridge?.activities.some(row => row.state === "waiting")) return "waiting";
    if (root === "busy" || (bridge?.activityCount ?? 0) > 0) return "busy";
    return "idle";
}

/** Whether a state change sets the daemon's unread ("done") flag. */
export const becameDone = (previous: PaneState, next: PaneState): boolean => previous !== "idle" && next === "idle";

// ---------------------------------------------------------------------------------------------------------------
// Encoding helpers

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;

/** Unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
    let out = "";
    let i = 0;
    for (; i + 2 < bytes.length; i += 3) {
        const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
        out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!;
    }
    if (i + 1 === bytes.length) {
        const n = bytes[i]! << 16;
        out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!;
    } else if (i + 2 === bytes.length) {
        const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
        out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]!;
    }
    return out;
}

/** Decodes unpadded base64url; undefined for any other alphabet, padding, a bad length, or non-zero trailing bits. */
export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
    return decode64(text, DECODE);
}

const DECODE_STD = new Int16Array(128).fill(-1);
for (let i = 0; i < 62; i++) DECODE_STD[ALPHABET.charCodeAt(i)] = i;
DECODE_STD["+".charCodeAt(0)] = 62;
DECODE_STD["/".charCodeAt(0)] = 63;

function decode64(text: string, table: Int16Array): Uint8Array<ArrayBuffer> | undefined {
    if (text.length % 4 === 1) return undefined;
    const out = new Uint8Array(Math.floor(text.length * 3 / 4));
    let bits = 0;
    let value = 0;
    let o = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        const digit = code < 128 ? table[code]! : -1;
        if (digit < 0) return undefined;
        value = (value << 6) | digit;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (value >> bits) & 0xff;
        }
    }
    if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return undefined;
    return out;
}

/** Standard or URL-safe base64, padded or not, as UTF-8 text (OSC 7501 `msg`); undefined when malformed. */
function decodeBase64Text(text: string): string | undefined {
    const bytes = decode64(text.replace(/=+$/, ""), text.includes("-") || text.includes("_") ? DECODE : DECODE_STD);
    if (!bytes) return undefined;
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Fingerprints

/** `ab12 cd34 …`: the first 32 hex characters of a fingerprint in groups of 4. */
export const displayFingerprint = (fingerprint: string): string => fingerprint.slice(0, 32).match(/.{1,4}/g)?.join(" ") ?? "";

/** The fingerprints that start with `prefix` (spaces and case ignored); none when the prefix is shorter than the minimum. */
export function matchFingerprint(prefix: string, fingerprints: readonly string[]): string[] {
    const normalized = prefix.replace(/\s+/g, "").toLowerCase();
    if (normalized.length < LIMITS.minFingerprintPrefix || !/^[0-9a-f]+$/.test(normalized)) return [];
    return fingerprints.filter(fingerprint => fingerprint.startsWith(normalized));
}

// ---------------------------------------------------------------------------------------------------------------
// NDJSON

export class LineTooLong extends Error {
    readonly validLines: string[];
    readonly remainder: string;
    readonly hasNewline: boolean;
    constructor(message?: string, validLines: string[] = [], remainder = "", hasNewline = false) {
        super(message);
        this.validLines = validLines;
        this.remainder = remainder;
        this.hasNewline = hasNewline;
    }
}

/** Splits a UTF-8 text stream into lines; throws `LineTooLong` when a line passes `maxBytes`. */
export class LineDecoder {
    #chunks: string[] = [];
    #pendingBytes = 0;
    #lastChar = 0;
    #maxBytes: number;
    constructor(maxBytes: number = LIMITS.maxBridgeLineBytes) { this.#maxBytes = maxBytes; }
    push(chunk: string): string[] {
        const lines: string[] = [];
        let start = 0;
        for (;;) {
            const nl = chunk.indexOf("\n", start);
            if (nl === -1) break;
            const part = chunk.slice(start, nl);
            const partBytes = utf8Length(part);
            let totalBytes = this.#pendingBytes + partBytes;
            if (this.#pendingBytes > 0 && part.length > 0) {
                const first = part.charCodeAt(0);
                if (this.#lastChar >= 0xd800 && this.#lastChar <= 0xdbff && (first & 0xfc00) === 0xdc00) {
                    totalBytes -= 2;
                }
            }
            if (totalBytes > this.#maxBytes) {
                this.#chunks.length = 0;
                this.#pendingBytes = 0;
                this.#lastChar = 0;
                throw new LineTooLong(`line over ${this.#maxBytes} bytes`, lines, chunk.slice(nl + 1), true);
            }
            const line = this.#chunks.length > 0 ? `${this.#chunks.join("")}${part}` : part;
            this.#chunks.length = 0;
            this.#pendingBytes = 0;
            this.#lastChar = 0;
            if (line.trim().length > 0) lines.push(line);
            start = nl + 1;
        }
        if (start < chunk.length) {
            const tail = start === 0 ? chunk : chunk.slice(start);
            const tailBytes = utf8Length(tail);
            if (this.#pendingBytes > 0 && tail.length > 0) {
                const first = tail.charCodeAt(0);
                if (this.#lastChar >= 0xd800 && this.#lastChar <= 0xdbff && (first & 0xfc00) === 0xdc00) {
                    this.#pendingBytes -= 2;
                }
            }
            this.#pendingBytes += tailBytes;
            if (this.#pendingBytes > this.#maxBytes) {
                this.#chunks.length = 0;
                this.#pendingBytes = 0;
                this.#lastChar = 0;
                throw new LineTooLong(`line over ${this.#maxBytes} bytes`, lines, "", false);
            }
            this.#chunks.push(tail);
            this.#lastChar = tail.charCodeAt(tail.length - 1);
        }
        return lines;
    }
}

/** One NDJSON line; JSON.stringify escapes every newline inside strings. */
export const encodeLine = (message: unknown): string => `${JSON.stringify(message)}\n`;

/** Parses JSON without throwing. */
export function parseJson(text: string): unknown {
    try { return JSON.parse(text) as unknown; }
    catch { return undefined; }
}

// ---------------------------------------------------------------------------------------------------------------
// Untrusted text (the same rules as relay's `sanitize`)

const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Text without terminal sequences or control characters other than newline and tab. */
export const sanitize = (text: unknown): string => typeof text === "string" ? text.replace(SEQUENCES, "").replace(CONTROLS, "") : "";
