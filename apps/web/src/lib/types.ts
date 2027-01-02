// Read API shapes from the pika spec (`{base}/api/v1/`).
import type { AgentExecFloor, AgentTakeOverResult, NodeCloudControlMode, OrchestrationBoardCardStatus } from "@pika/protocol";

export interface Tokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Anonymous usage aggregates from GET statistics. Dates are inclusive UTC dates. */
export interface UsageCounts {
	sessions: number;
	requests: number;
	tokens: Tokens;
	cost: number;
}

export interface UsageDay extends UsageCounts {
	date: string;
}

export interface UsageRequestMetrics {
	completed: number;
	failed: number;
	aborted: number;
	unknown: number;
	ttftMs: number | null;
	tokensPerSecond: number | null;
	ttftCalls: number;
	rateCalls: number;
}

export interface UsageBreakdown extends UsageCounts {
	kind: "project" | "unpublished" | "model" | "other-usage";
	name: string | null;
	metrics: UsageRequestMetrics;
}

export interface UsageStatistics {
	from: string;
	to: string;
	excludeUnpublished: boolean;
	totals: UsageCounts & {
		activeDays: number;
		/** The part of `cost` pika estimated from model prices for calls that recorded none; older servers omit it. */
		estimatedCost?: number;
		/** Calls with tokens but neither a recorded cost nor a known price; older servers omit it. */
		unpricedRequests?: number;
	};
	daily: UsageDay[];
	/** Older servers omit the breakdowns and request metrics. */
	projects?: UsageBreakdown[];
	models?: UsageBreakdown[];
	requestMetrics?: UsageRequestMetrics;
}

/** GET usage: usage per day, week, or month, optionally split by model or project. Dates are inclusive UTC days. */
export interface UsageFigures {
	requests: number;
	/** Input, output, cache read, and cache write together. */
	tokens: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface UsageGroup extends UsageFigures {
	/** A bare model name or a project; `null` is usage without a recorded model, or activity outside published projects. */
	name: string | null;
}

export interface UsagePeriod extends UsageFigures {
	start: string;
	end: string;
	groups?: UsageGroup[];
}

export interface UsageReport {
	from: string;
	to: string;
	interval: "day" | "week" | "month" | "total";
	by: "model" | "project" | null;
	excludeUnpublished: boolean;
	total: UsageFigures;
	groups?: UsageGroup[];
	periods: UsagePeriod[];
}

/** `GET /api/v1/extension-usage`: tool calls and slash commands over the last `days` days, since `since` (Unix ms). */
export interface ExtensionUsage {
	days: number;
	since: number;
	tools: ToolUsage[];
	commands: CommandUsage[];
}

export interface ToolUsage {
	name: string;
	calls: number;
	sessions: number;
	errors: number;
	lastAt: number | null;
}

export interface CommandUsage {
	command: string;
	kind: "extension" | "template" | "skill";
	extension: string | null;
	uses: number;
	sessions: number;
	lastAt: number | null;
}

/** A model that took part in an Arena match. */
export interface ArenaIdentity {
	provider: string;
	modelId: string;
	/** The thinking level it ran at, as pi reports it. */
	thinking?: string;
}

/** One side of an Arena match: its model, and what it produced. Sent only once the match has a verdict. */
export interface ArenaCandidate extends ArenaIdentity {
	durationMs?: number;
	tokens?: number;
	sessionId?: string;
	commit?: string;
}

/**
 * Where a match stands: `dispatch` (the workers are running), `ready` (both finished and the judge has the blind
 * report), `failed` (no verdict is due), `verdict` (the judge voted), `adoption` (what was integrated is recorded).
 */
export type ArenaPhase = "dispatch" | "ready" | "failed" | "verdict" | "adoption";

export type ArenaFailure = "quota" | "timeout" | "cancelled" | "error";

/** The judge's blind pick: a side, or no side at all. */
export type ArenaVerdict = "A" | "B" | "tie" | "neither" | "inconclusive";

/** What the coordinator actually integrated after the reveal. */
export type ArenaAdoption = "A" | "B" | "both" | "neither";

/**
 * A Foreman Arena match (`GET /api/v1/arena/matches`, owner only): two workers solved one task and a judge compared
 * them blind. `judge`, `workers`, `verdict`, and `reason` come only with the `verdict` and `adoption` phases, and
 * `adopted` and `repaired` only with `adoption`. No prompts, previews, or branch names are sent.
 */
export interface ArenaMatch {
	matchId: string;
	/** The coordinator session that ran the match. */
	sessionId: string;
	project: string | null;
	/** When the match was dispatched, as an ISO timestamp. */
	startedAt: string;
	description: string;
	category: string;
	phase: ArenaPhase;
	judge?: ArenaIdentity;
	workers?: { A: ArenaCandidate; B: ArenaCandidate };
	failure?: ArenaFailure;
	verdict?: ArenaVerdict;
	reason?: string;
	adopted?: ArenaAdoption;
	repaired?: boolean;
}

/** A worker's record across all rated Arena matches, grouped by exact provider and model id. */
export interface ArenaRanking {
	provider: string;
	modelId: string;
	elo: number;
	wins: number;
	draws: number;
	losses: number;
}

export interface ArenaMatchPage extends Page<ArenaMatch> {
	/** The first page alone includes the overall rankings, in descending Elo order. */
	rankings?: ArenaRanking[];
}

export interface HerderLink {
	runId: string;
	stepKey: string;
	stepId: string;
	task?: string;
	role: string;
	attempt: number;
	launch: number;
	repo?: string;
}

export interface SessionLink {
	kind: "subagent" | "herder-step" | (string & {});
	parentSessionId?: string;
	parentSessionFile?: string;
	parentToolCallId?: string;
	agentId?: string;
	parentAgentId?: string;
	workflowId?: string;
	agentType?: string;
	description?: string;
	herder?: HerderLink;
}

export type SessionKind = "agent" | "conversation";

export interface SessionSummary {
	id: string;
	/** The device id. */
	device: string;
	/** The device's display name; missing from servers older than 0.4, so show the id instead. */
	deviceName?: string;
	/** RFC-008 session domain (`"agent"` or `"conversation"`); absent on older servers (defaults to `"agent"`). */
	kind?: SessionKind;
	project: string;
	/** RFC-008 canonical project key (`repo:<url>` or `local:<nodeId>:<hash>`); absent for Conversations and legacy rows. */
	projectKey?: string;
	cwd: string;
	title: string;
	startedAt: string;
	lastAt: string;
	durationMs: number;
	entryCount: number;
	models: string[];
	tokens: Tokens;
	cost: number;
	parentSessionId?: string;
	/** RFC-008: true iff linked via `pi-extensions.session-link` (owned descendant, not a plain `/fork`). */
	isChildLink?: boolean;
	link?: SessionLink;
	childCount: number;
	herderRunId?: string;
	/**
	 * The web URL of the session's git repository, without credentials; missing from older servers, for sessions outside
	 * git or without a usable remote, and when the client did not send it.
	 */
	repository?: string;
	/**
	 * Owner views only: whether the session, or a recorded ancestor, is hidden from the public view. Public responses
	 * never have it.
	 */
	hidden?: boolean;
	/** Owner views only: the hidden session that hides this one; its own id when it is hidden itself. */
	hiddenBy?: string;
	/** RFC-010: active/sealed Cloud Conversation ID backing this archived cloud session (owner views only). */
	cloudConversationId?: string;
}

export type ChildSession = SessionSummary & { parentToolCallId?: string };

export interface SessionDetail extends SessionSummary {
	children: ChildSession[];
}

/** A session in its family tree, `depth` hops below the root. */
export type TreeNode = ChildSession & { depth: number };

/** `GET sessions/:id/tree`: the root and its descendants, depth-first in pre-order. */
export interface SessionTree {
	rootId: string;
	nodes: TreeNode[];
	/** Set when the server left sessions out at its node or depth limit. */
	truncated?: boolean;
}

export interface Page<T> {
	items: T[];
	nextCursor?: string | null;
}

/** A device as filters list it: the id is the filter value, the name its label. */
export interface DeviceRef {
	id: string;
	name: string;
}

export interface Facets {
	devices: DeviceRef[];
	projects: string[];
	/** RFC-008 canonical project keys (`repo:<url>` or `local:<nodeId>:<hash>`). */
	projectKeys?: string[];
	models: string[];
}

export interface Turn {
	index: number;
	startSeq: number;
	endSeq: number;
	userText: string;
	at: string;
	durationMs: number;
	modelCalls: number;
	toolCalls: number;
	toolErrors: number;
	cost: number;
	tokens: Tokens;
	finalText: string;
	/** The `customType` of the `custom_message` that started the turn, such as `relay-message`; absent for user prompts. */
	customType?: string;
}

export interface Entry {
	seq: number;
	offset: number;
	id: string | null;
	parentId: string | null;
	type: string;
	timestamp: string | null;
	raw: RawEntry;
	requestId?: string;
	truncated?: boolean;
}

export interface ModelRequest {
	id: string;
	sessionId: string;
	fidelity: "context";
	api?: string;
	model?: string;
	at: string;
	complete: boolean;
	payload: unknown;
}

export interface RunSummary {
	runId: string;
	device: string;
	deviceName?: string;
	repo: string;
	title: string;
	status: string;
	verdict?: string;
	startedAt: string;
	lastAt: string;
	stepCount: number;
	/** The orchestrating pi session. */
	sessionId?: string;
}

export interface RunEvent {
	seq: number;
	t: string;
	at: string;
	/** The journal event; field names follow Herder's journal. */
	data: unknown;
}

export interface RunStep {
	key: string;
	id: string;
	task?: string;
	role: string;
	label?: string;
	phase?: string;
	status: string;
	attempts: number;
	sessionId?: string;
	commit?: string;
	startedAt?: string;
	endedAt?: string;
}

export interface EntriesPage {
	items: Entry[];
	nextFrom?: number;
	truncatedByBudget?: boolean;
}

export interface RunDetail {
	run: RunSummary;
	goal?: string;
	plan?: string;
	events: RunEvent[];
	steps: RunStep[];
	totalEvents?: number;
	nextFrom?: number;
	truncated?: boolean;
}

/** A memory scope: the single user scope, a project's, or a chatroom's. */
export interface MemoryScope {
	key: string;
	kind: "user" | "project" | "room";
	label: string;
}

/** Whether a note is pinned in the prompt index or stored only for search (`"pinned"` when absent). */
export type MemoryTier = "pinned" | "archival";

/** A scope as `GET memory` lists it: its live notes, pinned budget usage, and its last save or forget. */
export interface MemoryScopeSummary extends MemoryScope {
	noteCount: number;
	updatedAt: string | null;
	pinnedCount?: number;
	archivalCount?: number;
	indexBytes?: number;
	indexLines?: number;
	limitBytes?: number;
	limitLines?: number;
}

/** Who wrote a note's revision: an agent's memory tool, a dream, or the owner undoing a dream. */
export type MemoryProvenance = "agent" | "dream" | "owner";

/** The session entry a note was drawn from. */
export interface MemorySource {
	sessionId: string;
	seq: number;
}

/** A memory note's current state; `deviceId` and `sessionId` are its last writer's. */
export interface MemoryNote {
	id: string;
	scope: MemoryScope;
	category: string;
	title: string;
	hook: string;
	body: string;
	provenance: MemoryProvenance;
	/** The latest revision's sources; empty for notes saved before dreaming. */
	sources: MemorySource[];
	revision: number;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
	deviceId: string | null;
	sessionId: string | null;
	/** When an agent last marked it used; absent from servers before schema version 17. */
	lastUsedAt?: string | null;
	/** `"pinned"` when absent. */
	tier?: MemoryTier;
}

/** A note as one save, forget, or revert left it. */
export interface MemoryRevision {
	revision: number;
	action: "save" | "forget" | "revert";
	provenance: MemoryProvenance;
	sources: MemorySource[];
	/** The dream batch that wrote it, if a dream did. */
	batchId: string | null;
	category: string;
	title: string;
	hook: string;
	body: string;
	at: string;
	deviceId: string | null;
	sessionId: string | null;
	reason: string | null;
	/** `"pinned"` when absent. */
	tier?: MemoryTier;
}

/** One note a dream batch saved or forgot, at the revision it left. */
export interface MemoryBatchChange {
	noteId: string;
	revision: number;
	action: "save" | "forget";
	title: string;
	/** Whether the batch created the note. */
	created: boolean;
}

/** What one dream committed for a project scope; the owner can revert it once. */
export interface MemoryBatch {
	id: string;
	leaseId: string;
	scope: MemoryScope;
	mode: "auto" | "manual";
	at: string;
	deviceId: string;
	sessionId: string | null;
	dreamSessionId: string | null;
	summary: string | null;
	/** The sessions it consolidated. */
	sessions: string[];
	changes: MemoryBatchChange[];
	revertedAt: string | null;
}

export interface SearchHit {
	sessionId: string;
	sessionTitle: string;
	seq: number;
	entryId: string | null;
	kind: "user" | "assistant" | "tool-call" | "tool-result" | "title";
	snippet: string;
	at: string;
}

/** A session of `GET search?group=session`: its matches and those of its subagents and steps. */
export interface SessionMatches {
	sessionId: string;
	sessionTitle: string;
	/** How many of the newest matches are in the session or its descendants. */
	matches: number;
	/** The newest few, each naming the session it is in. */
	hits: SearchHit[];
}

/** A turn as `GET sessions/:id/trace` lists it; times are epoch milliseconds, omitted when unknown. */
export interface TraceTurn {
	index: number;
	startSeq: number;
	endSeq: number;
	at?: number;
	durationMs: number;
	userText: string;
	customType?: string;
	modelCalls: number;
	toolCalls: number;
	toolErrors: number;
	cost: number;
	tokens: Tokens;
}

/** A model call: `start` is the assistant message's timestamp, `end` its entry's. */
export interface TraceLlmRecord {
	kind: "llm";
	seq: number;
	turn?: number;
	start?: number;
	end?: number;
	model?: string;
	stopReason?: string;
	error?: string;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	requestId?: string;
	/** The first ≤160 characters of the assistant's text. */
	text?: string;
	thinking?: boolean;
	toolCalls?: number;
	/** Epoch ms the request was handed to the transport; absent for older sessions and uncaptured calls, as are the next three. */
	sentAt?: number;
	/** Epoch ms the response headers arrived. */
	responseAt?: number;
	/** Epoch ms the first streamed text, thinking, or tool-call delta arrived. */
	firstTokenAt?: number;
	firstToken?: "text" | "thinking" | "toolCall";
}

/** A tool call; `seq` is the assistant entry that made it and `resultSeq` its result's. */
export interface TraceToolRecord {
	kind: "tool";
	seq: number;
	resultSeq?: number;
	turn?: number;
	callId: string;
	/** Omitted when the call was not recorded; `toolName` reads it. */
	name?: string;
	start?: number;
	end?: number;
	durationMs?: number;
	isError: boolean;
	/** Computed from the arguments: a command's first line, a path, a pattern, a URL, … */
	summary?: string;
	outputSize?: number;
	childSessionId?: string;
}

export interface TraceCompactionRecord {
	kind: "compaction";
	seq: number;
	turn?: number;
	at?: number;
	tokensBefore?: number;
}

export interface TraceBranchSummaryRecord {
	kind: "branch-summary";
	seq: number;
	turn?: number;
	at?: number;
}

export type TraceRecord = TraceLlmRecord | TraceToolRecord | TraceCompactionRecord | TraceBranchSummaryRecord;

export interface TraceChild {
	sessionId: string;
	parentToolCallId?: string;
	agentType?: string;
	description?: string;
	kind: "subagent" | "herder-step" | (string & {});
	/** Both omitted while the child has no entries, as a subagent that just started. */
	startedAt?: number;
	lastAt?: number;
	entryCount: number;
	tokens: Tokens;
	cost: number;
	title: string;
}

/**
 * `GET sessions/:id/trace`: the session's shape without its raw entries. Records are sorted by `seq`. The server
 * omits what it does not know, never inventing it: the bounds of a session without entries, a turn's or record's
 * times, a tool's name.
 */
export interface SessionTrace {
	sessionId: string;
	startedAt?: number;
	lastAt?: number;
	turns: TraceTurn[];
	records: TraceRecord[];
	children: TraceChild[];
	truncated?: boolean;
}

/**
 * `GET sessions/:id/updates?since=<seq>`. `session`, `turns`, and `truncated` are present only when
 * `lastSeq > since`; `turns` holds every turn with `endSeq > since` (at most 50, ascending), and
 * `truncated` is set when more qualified.
 */
export interface SessionUpdates {
	lastSeq: number;
	lastAt?: string | null;
	session?: SessionSummary;
	turns?: Turn[];
	truncated?: boolean;
}

export type AuthMode = "password" | "proxy" | "none";

export interface Me {
	authenticated: boolean;
	passwordRequired: boolean;
	authMode: AuthMode;
}

/** A signed-in browser, from `GET auth/sessions`. `id` is the first 12 hex characters of the id hash. */
export interface BrowserSession {
	id: string;
	createdAt: string;
	lastSeenAt: string;
	expiresAt: string;
	userAgent?: string;
	ip?: string;
	current: boolean;
}

/** A connected owner client, from `GET auth/clients`. `scope` is `"phone"` for a phone token and absent for a full token. */
export interface ConnectedApp {
	id: string;
	name: string;
	createdAt: string;
	lastSeenAt?: string;
	lastIp?: string;
	scope?: string;
}

/** RFC-010 granular sub-capabilities advertised by `/api/health` alongside `features: ["cloud_conversations"]`. */
export type CloudCapability = "messages" | "sse" | "memory" | "web" | "images" | "drain" | (string & {});

/** RFC-010 additive operational mode flags advertised by `/api/health` alongside `cloudCapabilities`. */
export interface CloudMode {
	enabled: boolean;
	acceptNew: boolean;
	drainMode: boolean;
	pauseExec: boolean;
}

/** `GET {base}/api/health`. */
export interface Health {
	uid?: string;
	ok: boolean;
	version: string;
	basePath: string;
	features: string[];
	/** RFC-010 granular Cloud Conversations sub-capabilities (absent on N-1 servers). */
	cloudCapabilities?: CloudCapability[];
	/** RFC-010 additive Cloud Conversations operational mode flags (absent on N-1 servers). */
	cloudMode?: CloudMode;
	/** The commit the server was built from, 7 hex digits; optional for local/dev builds without git metadata. */
	revision?: string;
}

// Relay shapes (docs/RELAY.md).

export type RelaySessionState = "idle" | "busy";

/** A pi session holding an open relay connection, from `GET relay/sessions`. */
export interface OnlineSession {
	id: string;
	/** Its name in chatrooms, such as "Milo", permanent once it joined one; absent before that and from older servers. */
	handle?: string;
	device: string;
	deviceName?: string;
	host: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	model?: string;
	state: RelaySessionState;
	piVersion?: string;
	connectedAt: string;
	stateSince: string;
	lastSeenAt: string;
	/** Whether pika has the session's transcript. */
	recorded: boolean;
}

export type RelaySender =
	| {
			kind: "session";
			sessionId: string;
			handle?: string;
			device: string;
			deviceName?: string;
			name?: string;
			title?: string;
			project?: string;
	  }
	| { kind: "bot"; botId: string; slug?: string; name?: string }
	| { kind: "web" };

export interface RelayTarget {
	sessionId: string;
	kind?: "session" | "bot" | "room";
	botId?: string;
	slug?: string;
	handle?: string;
	device?: string;
	deviceName?: string;
	name?: string;
	title?: string;
	project?: string;
}

export interface RelayBotTarget {
	kind: "bot";
	botId: string;
	slug: string;
	name: string;
}

export interface RelaySuppressedBot {
	botId: string;
	slug: string;
	reason: "bot_paused" | "bot_disabled" | "max_hops_exceeded" | "rate_limited" | (string & {});
}

export type RelayStatus = "queued" | "delivered" | "expired" | "rejected";

/** Why the server refused a message; `self` and `not_member` come only from sessions. */
export type RelayRejection =
	| "invalid"
	| "self"
	| "too_large"
	| "rate_limited"
	| "unknown_session"
	| "unknown_room"
	| "not_member"
	| "mailbox_full"
	| (string & {});

/** One message on the dashboard, from `GET relay/events`, updated in place as its status changes. */
export interface RelayEvent {
	id: string;
	at: string;
	from: RelaySender;
	to: RelayTarget;
	room?: string;
	mentions?: string[];
	status: RelayStatus;
	reason?: RelayRejection;
	deliveredAt?: string;
	urgent: boolean;
	replyTo?: string;
	hops: number;
	text: string;
}

/** `POST relay/messages` when the server accepted the message. */
export interface RelaySendResult {
	id: string;
	status: "delivered" | "queued";
	to: RelayTarget;
	room?: string;
	notified?: RelayTarget[];
	/** Room posts only: Cloud Bots explicitly woken via `@<slug>`. */
	wokenBots?: RelayBotTarget[];
	/** Room posts only: Cloud Bots mentioned via `@<slug>` whose wake was suppressed (paused, hops > 3, rate limit). */
	suppressedBots?: RelaySuppressedBot[];
	/** Room posts only: mention tokens that matched no member. */
	unmatched?: string[];
	/** Room posts only: session id prefixes that matched several members and so woke none; also in `unmatched`. */
	ambiguous?: { token: string; members: RelayTarget[] }[];
}

export type RelayRoomKind = "workspace" | "project" | "custom";

export interface RelayRoomMember {
	sessionId: string;
	handle?: string;
	device?: string;
	deviceName?: string;
	name?: string;
	title?: string;
	project?: string;
	/** RFC-008: canonical working directory of the member session. */
	cwd?: string;
	model?: string;
	state: "idle" | "busy" | "offline";
	online: boolean;
	joinedAt: string;
}

export interface RelayRoomMessage {
	id: string;
	seq: number;
	room: string;
	from: RelaySender;
	text: string;
	mentions: string[];
	notified: RelayTarget[];
	urgent: boolean;
	replyTo?: string;
	hops: number;
	at: string;
}

export interface RelayRoom {
	name: string;
	/** RFC-008 room kind (`"workspace"` | `"project"` | `"custom"`); absent on older servers (treated as `"custom"`). */
	kind?: RelayRoomKind;
	/** Set when `kind === "workspace"`. */
	workspaceId?: string;
	/** Logical `Project` scope (`proj_...`), decoupled from physical checkout keys (`RFC-016` §5.1). */
	projectId?: string | null;
	/** Set when `kind === "project"`. */
	projectKey?: string;
	/** Set when an empty `#proj-*` room with history is archive-hidden. */
	archivedAt?: string;
	topic?: string;
	createdAt: string;
	updatedAt: string;
	messageCount: number;
	members: RelayRoomMember[];
	/** The session id of the member that represents the user in the room; absent when none. */
	representative?: string;
	lastMessage?: RelayRoomMessage;
}

export interface RelayRoomDetail {
	room: RelayRoom;
	messages: RelayRoomMessage[];
	/** Whether older messages of the range are kept; then `nextBefore` is the `before` of the next page. */
	hasMore?: boolean;
	nextBefore?: number;
}

export type SwarmCardStatus = OrchestrationBoardCardStatus;

/** One card of a coordinator session's swarm board (see "Boards" in `docs/RELAY.md`). */
export interface SwarmCard {
	id: string;
	title: string;
	status: SwarmCardStatus;
	workerId?: string;
	agent?: string;
	note?: string;
	createdBy: string;
	updatedBy: string;
	createdAt: string;
	updatedAt: string;
}

export interface SwarmBoard {
	sessionId: string;
	handle?: string;
	device: string;
	deviceName: string;
	name?: string;
	title?: string;
	project?: string;
	online?: boolean;
	/** When the coordinator last changed the board. */
	updatedAt: string;
	/** When the server stored the snapshot. */
	receivedAt: string;
	cards: SwarmCard[];
}

export interface RelayRoomBoards {
	room: string;
	items: SwarmBoard[];
}

// pi session entry and message shapes (session-format.md, message-types.md).

export interface TextContent {
	type: "text";
	text: string;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
	src?: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	redacted?: boolean;
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

export type ContentBlock = TextContent | ImageContent | ThinkingContent | ToolCall;

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens?: number;
	cost?: { total?: number };
}

export interface AssistantMessage {
	role: "assistant";
	content: ContentBlock[];
	api?: string;
	provider?: string;
	model?: string;
	usage?: Usage;
	stopReason?: string;
	errorMessage?: string;
	thinkingLevel?: string;
	timestamp: number;
}

export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	details?: unknown;
	isError: boolean;
	timestamp: number;
}

export interface BashExecutionMessage {
	role: "bashExecution";
	command: string;
	output: string;
	exitCode: number | undefined;
	cancelled: boolean;
	truncated: boolean;
	fullOutputPath?: string;
	timestamp: number;
}

export interface RawEntry {
	type: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	[key: string]: unknown;
}

// =========================================================================
// RFC-004 v2 Nodes & Join Tickets
// =========================================================================

export type CloudAgentCapabilityState = "supported" | "unsupported" | "unknown";

export interface NodeSummary {
	id: string;
	name: string;
	online?: boolean;
	readAccess: boolean;
	/** Whether its agents may read and edit documents. Absent on an older server. */
	documentAccess?: boolean;
	/** Tri-state RFC-015 `cloud_agent_v1` capability reported by Cloud presence (`"supported" | "unsupported" | "unknown"`). */
	cloudAgentCapability?: CloudAgentCapabilityState;
	/** Boolean shorthand for `cloudAgentCapability === "supported"`. */
	cloudAgentV1?: boolean;
	/** Outer `/api/node/ws` capabilities reported by the connected node, when online. */
	capabilities?: string[];
	publicKey?: string | null;
	createdAt?: string;
	lastSeenAt?: string | number | null;
	lastHost?: string | null;
	host?: string | null;
	connectedAt?: number | null;
}

/** `GET /api/v1/nodes/:id/cloud-control` presence & Cloud-control ceiling view (`RFC-015`). */
export interface NodeCloudControlStatusView {
	nodeId: string;
	name: string;
	online: boolean;
	cloudAgentV1: boolean;
	cloudAgentCapability: CloudAgentCapabilityState;
	capabilities: string[];
	mode?: NodeCloudControlMode | null;
	checkouts?: unknown[];
	truncated?: boolean;
}

/** `POST /api/v1/nodes/:id/agents/:agentId/assign` owner Cloud assignment request (`RFC-015` §6.1). */
export interface OwnerNodeAssignRequest {
	botId: string;
	sessionId?: string;
	conversationId?: string;
	projectId?: string;
	execFloor?: AgentExecFloor;
	maxTurns?: number;
	expectedControllerGeneration?: number;
}

/** `POST /api/v1/nodes/:id/agents/:agentId/assign` owner Cloud assignment response. */
export interface OwnerNodeAssignResult {
	agentId?: string;
	sessionId?: string;
	botId?: string;
	conversationId?: string;
	controllerGeneration?: number;
	execFloor?: AgentExecFloor;
	scratchRestricted?: boolean;
	[key: string]: unknown;
}

/** `POST /api/v1/nodes/:id/agents/:agentId/take-over` owner Cloud take-over request. */
export interface OwnerNodeTakeOverRequest {
	sessionId?: string;
	controllerGeneration?: number;
}

export type OwnerNodeTakeOverResult = Partial<AgentTakeOverResult> & Record<string, unknown>;

/** Offline node named by `BotPauseDrainStatus` (`BotPauseFence.tla`). */
export interface OfflineBotNode {
	nodeId: string;
	name: string;
}

/** Authoritative Bot pause drain status from `GET /api/v1/bots/:id/pause-status` and `GET /api/v1/bots/:id`. */
export interface BotPauseDrainStatus {
	status: "running" | "pause_committed" | "cascade_drained";
	botId: string;
	paused: boolean;
	botEpoch: number;
	pauseCommitted: boolean;
	cascadeDrained: boolean;
	cloudDrained: boolean;
	pendingCloudAborts: string[];
	connectedControlNodesAcked: boolean;
	pendingConnectedNodes: string[];
	ackedNodeIds: string[];
	knownNodeIds: string[];
	offlineNodes: OfflineBotNode[];
}

/** Response from `POST /api/v1/bots/:id/pause` and `POST /api/v1/bots/:id/stop`. */
export interface BotPauseActionResult {
	status: "pause_committed";
	botId: string;
	botEpoch: number;
	alreadyPaused: boolean;
	cancelledWaits: number;
	enqueuedCloudAborts: number;
	pendingCloudAborts: string[];
	connectedControlNodes: string[];
	notifiedControlNodes: number;
	drainStatus: BotPauseDrainStatus;
}

/** Response from `POST /api/v1/bots/:id/resume`. */
export interface BotResumeActionResult {
	status: "resumed" | "already_running";
	botId: string;
	botEpoch: number;
	paused: false;
}

export interface NodePatchResult {
	id: string;
	name: string;
	readAccess: boolean;
	documentAccess?: boolean;
}

export interface JoinTicketAdminClient {
	publicKey: string;
	label?: string;
}

export interface CreateJoinTicketRequest {
	name?: string;
	adminClient?: JoinTicketAdminClient;
}

export interface JoinTicketIssued {
	ticket: string;
	expiresAt: string;
	expiresAtMs: number;
}

// =========================================================================
// RFC-005 Owner-only ICE / TURN Credentials
// =========================================================================

export interface IceServerEntry {
	urls: string[];
	username?: string;
	credential?: string;
}

export interface IceServersResponse {
	iceServers: IceServerEntry[];
	ttl: number;
	provider: string;
}

// =========================================================================
// RFC-006 Owner-only System & Cost Telemetry (`GET /api/v1/telemetry`)
// =========================================================================

export type TelemetryQuality = "exact" | "best_effort" | "estimated";

export interface TelemetryProvenance {
	unit: string;
	observer: string;
	quality: TelemetryQuality;
}

export interface TelemetryLatencySummary {
	count: number;
	p50Ms: number;
	p95Ms: number;
	p99Ms: number;
}

export interface TelemetryQueryTagRow {
	rowsRead: number;
	rowsWritten: number;
	vmSteps: number;
	provenance: TelemetryProvenance;
}

export interface TelemetryAnomalyRow {
	seq: number;
	atMs: number;
	kind: string;
	entry: string;
	detail: {
		req_id?: string;
		cf_ray?: string;
		status?: number;
		wall_ms?: number;
		cpu_ms?: number;
		rows_read?: number;
		rows_written?: number;
		r2_gets?: number;
		splits?: number;
		code?: string;
		suppressed_count?: number;
		[key: string]: unknown;
	};
}

export interface TelemetrySeriesPoint {
	hourUtc: number;
	atMs: number;
	doActiveWallMs: number;
	doActiveGbS: number;
	workerCpuMs: number;
	queueCpuMs: number;
	memPoolShed503Total: number;
	heapPeakKb: number;
	wasmMb: number;
	dbSizeBytes: number;
	r2ClassAOps: number;
	r2ClassBOps: number;
	rtcP2pBytes: number;
	rtcTurnBytes: number;
}

export interface TelemetryReport {
	days: 7 | 30 | 90;
	generatedAtMs: number;
	storage: {
		doSqlite: {
			dbSizeBytes: number;
			capBytes: number;
			pctOf10Gb: number;
			slopeBytesPerDay7d: number;
			projectedDaysTo10Gb: number | null;
			warn: boolean;
			tableRows: Record<string, number>;
			provenance: TelemetryProvenance;
		};
		committedR2: {
			pjlBytes: number;
			pdxBytes: number;
			pixBytes: number;
			pposBytes: number;
			pdcBytes: number;
			stagedBytes: number;
			documentBytes: number;
			totalBytes: number;
			rawJsonlBytes: number;
			bytesUnmeasuredCount: number;
			provenance: TelemetryProvenance;
		};
		reconciledR2: {
			physicalR2Bytes: number;
			stagingBytes: number;
			retiredBytes: number;
			reconciledAtMs: number | null;
			provenance: TelemetryProvenance;
		};
		ratios: {
			transcriptCompression: number;
			searchIndexMultiplier: number;
			compactionWriteAmplification: number;
			stagingRetiredShare: number;
		};
	};
	compute: {
		queryTags: Record<string, TelemetryQueryTagRow>;
		doWakesTotal: {
			wsClient: number;
			wsNode: number;
			wsRelay: number;
			httpIngest: number;
			httpQuery: number;
			alarmGc: number;
			alarmWs: number;
			provenance: TelemetryProvenance;
		};
		doActiveWallMs: number;
		doActiveGbS: number;
		workerCpuMs: { value: number; provenance: TelemetryProvenance };
		queueCpuMs: { value: number; provenance: TelemetryProvenance };
		queueBatchesOk: number;
		queueRetries: number;
		memPoolShed503Total: number;
		heapPeakKb: { value: number; provenance: TelemetryProvenance };
		wasmMb: { value: number; provenance: TelemetryProvenance };
	};
	network: {
		wsFramesIn: {
			node: number;
			client: number;
			relay: number;
			billedDoRequests20To1: number;
		};
		wsFramesOut: {
			node: number;
			client: number;
			relay: number;
		};
		wsBytesIn: {
			node: number;
			client: number;
			relay: number;
		};
		wsBytesOut: {
			node: number;
			client: number;
			relay: number;
		};
		wsDrops: {
			code1008: number;
			code4429: number;
		};
		r2ClassAOps: number;
		r2ClassBOps: number;
		isolateFooterCacheHitRatio: number;
		rtcP2pBytes: number;
		rtcTurnBytes: number;
	};
	latency: {
		traceOwnerMs: TelemetryLatencySummary;
		tracePublicMs: TelemetryLatencySummary;
		searchTotalMs: TelemetryLatencySummary;
		searchCollectMs: TelemetryLatencySummary;
		searchProjectMs: TelemetryLatencySummary;
		ingestStageR2Ms: TelemetryLatencySummary;
		nodeSessionRehydrateMs: TelemetryLatencySummary;
	};
	topProjects: Array<{
		project: string;
		sessions: number;
		cost: number;
		entries: number;
	}>;
	anomalies: TelemetryAnomalyRow[];
	costEstimate: {
		ratesEffectiveDate: string;
		netUsdEnabled: boolean;
		grossUsd: number;
		netUsd: number | null;
		breakdownGrossUsd: {
			doDuration: number;
			doSqlRead: number;
			doSqlWrite: number;
			r2Storage: number;
			r2Ops: number;
			workerQueueCpu: number;
			rtcTurn: number;
		};
		provenance: TelemetryProvenance;
	};
	series: TelemetrySeriesPoint[];
}

// RFC-008 Workspaces, Agents, Project Adoption, & Deletion Preview.

export interface WorkspaceSummary {
	id: string;
	slug: string;
	name: string;
	roomName: string;
	memberCount: number;
	unreadCount: number;
	createdAt: string;
	updatedAt: string;
}

export interface AssignAgentWorkspaceResult {
	nodeId: string;
	agentId: string;
	workspaceId: string | null;
	rooms: string[];
}

export interface NodeAgentSummary {
	nodeId: string;
	agentId: string;
	kind: SessionKind;
	workspaceId: string | null;
	projectKey: string | null;
	projectName: string | null;
	projectRoot: string | null;
	cwd: string | null;
	name: string | null;
	archived: boolean;
	currentSessionId: string | null;
	updatedAt: string;
}

export interface CrossProjectChild {
	sessionId: string;
	projectKey?: string | null;
	projectName?: string | null;
	agentType?: string | null;
}

export interface AdoptLocalCandidate {
	fromKey: string;
	toKey: string;
	nodeId: string;
	projectRoot: string;
	projectName?: string | null;
	sessionCount: number;
	herderRunCount: number;
	hasMemory: boolean;
}

export interface AdoptLocalResult {
	fromKey: string;
	toKey: string;
	reboundSessions: number;
	reboundHerderRuns: number;
	reboundMemoryScopes: number;
}

// RFC-016 Phase C — Unified tenant-level Model Providers (`vault:providers`, `/api/v1/settings/providers`).

export type ProviderKind = "magpie" | "direct";

export interface ProviderModelEntry {
	id: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost?: Record<string, unknown>;
}

export interface ProviderSettingsEntry {
	id: string;
	name?: string | null;
	kind: ProviderKind;
	api: string;
	baseUrl: string;
	hasApiKey: boolean;
	keyHint: string | null;
	enabled: boolean;
	cloudReady: boolean;
	cloudIssue: string | null;
	headers: Record<string, string>;
	models: ProviderModelEntry[];
	contextWindow?: number;
	maxTokens?: number;
	updatedAt: number | null;
}

export interface ProviderNodeSyncView {
	nodeId: string;
	name: string;
	online: boolean;
	cloudAgentV1: boolean;
	syncedRevision: number | null;
	snapshotRev: number | null;
	pairingGen: number | null;
	syncedAt: number | null;
	providerCount: number | null;
	modelCount: number | null;
	error: string | null;
}

export interface ProvidersSettingsResponse {
	vaultConfigured: boolean;
	revision: number;
	snapshotRev: number;
	updatedAt: number | null;
	providers: ProviderSettingsEntry[];
	nodes: ProviderNodeSyncView[];
}

export interface PutProviderModelInput {
	id: string;
	name?: string;
	api?: string;
	reasoning?: boolean;
	contextWindow?: number;
	maxTokens?: number;
	cost?: Record<string, unknown>;
}

export interface PutProviderInput {
	id: string;
	name?: string;
	kind?: ProviderKind;
	api?: string;
	baseUrl?: string;
	apiKey?: string;
	clearApiKey?: boolean;
	enabled?: boolean;
	headers?: Record<string, string>;
	models?: PutProviderModelInput[];
	contextWindow?: number;
	maxTokens?: number;
}

export interface PutProvidersSettingsRequest {
	providers: PutProviderInput[];
}

// RFC-016 Phase B/C — Cloud Bot v2 & M:N Logical Projects (`projects`, `project_repos`, `bot_slugs`).

export type BotPreset = "reader" | "proposer" | "operator";
export type BotAutomationConversationMode = "persistent" | "fresh";
export type BotAutomationOverlapPolicy = "skip" | "queue_one";
export type BotBudgetPeriod = "daily" | "monthly";

export const BOT_SOUL_MD_MAX_BYTES = 8_192;
export const RESERVED_BOT_SLUGS = ["all", "everyone"] as const;

export interface BotSlugEntry {
	slug: string;
	botId: string;
	status: "active" | "tombstone";
	slugRev: number;
	updatedAt: number;
}

export interface ProjectRepoLink {
	projectId: string;
	repoKey: string;
	isLegacyDefault: boolean;
	reboundTo: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface LogicalProject {
	id: string;
	key: string;
	name: string | null;
	collapsed: boolean;
	published: boolean;
	repos: ProjectRepoLink[];
	createdAt: string;
	updatedAt: string;
}

export type BotItemStatus = "planned" | "in_progress" | "waiting" | "done" | "cancelled";

export interface BotItemNote {
	at: number;
	by: "owner" | "bot" | (string & {});
	convId?: string;
	taskId?: string;
	status: BotItemStatus;
	text: string;
}

export interface BotItemSummary {
	no: number;
	title: string;
	status: BotItemStatus;
	note?: string;
	links: string[];
	createdAt: number;
	updatedAt: number;
	closedAt?: number;
}

export interface BotItemDetail extends BotItemSummary {
	body: string;
	notes: BotItemNote[];
}

export interface BotItemsListResponse {
	items: BotItemSummary[];
	closed: BotItemSummary[];
	closedCount: number;
}

export interface CreateBotItemRequest {
	requestId: string;
	title: string;
	body?: string;
	status?: BotItemStatus;
	note?: string;
	links?: string[];
}

export interface UpdateBotItemRequest {
	title?: string;
	body?: string;
	status?: BotItemStatus;
	note?: string;
	links?: string[];
}
