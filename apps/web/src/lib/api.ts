import type {
	AgentThinkingLevel,
	AttentionClosedEntry,
	AttentionItem,
	AttentionItemKind,
	AttentionItemState,
	AttentionListResponse,
	AttentionResolveRequest,
	BotAutomation,
	BotEventFilter,
	BotLookAroundConfig,
	BotMemoryUpkeepConfig,
	BotNeedRecord,
	BotNeedResolutionStatus,
	BotNeedStatus,
	BotPermissionMode,
	BotRecord,
	BotRunRecord,
	BotToolsConfig,
	BotTriggerKind,
	BotWebhookDeliveryRecord,
	BotWebhookProvider,
	BotWebhookRecord,
} from "@pika/protocol";
import { createContext, useContext } from "react";
import { withBase } from "./base";
import type {
	AdoptLocalCandidate,
	AdoptLocalResult,
	ArenaMatchPage,
	AssignAgentWorkspaceResult,
	BotAutomationConversationMode,
	BotAutomationOverlapPolicy,
	BotBudgetPeriod,
	BotItemDetail,
	BotItemNote,
	BotItemsListResponse,
	BotItemStatus,
	BotItemSummary,
	BotPauseActionResult,
	BotPauseDrainStatus,
	BotPreset,
	BotResumeActionResult,
	BotSlugEntry,
	BrowserSession,
	ConnectedApp,
	CreateBotItemRequest,
	CreateJoinTicketRequest,
	CrossProjectChild,
	Entry,
	ExtensionUsage,
	Facets,
	Health,
	IceServersResponse,
	JoinTicketIssued,
	LogicalProject,
	Me,
	MemoryBatch,
	MemoryNote,
	MemoryRevision,
	MemoryScopeSummary,
	NodeAgentSummary,
	NodeCloudControlStatusView,
	NodePatchResult,
	NodeSummary,
	OfflineBotNode,
	OnlineSession,
	OwnerNodeAssignRequest,
	OwnerNodeAssignResult,
	OwnerNodeTakeOverRequest,
	OwnerNodeTakeOverResult,
	Page,
	ProjectRepoLink,
	ProviderKind,
	ProviderModelEntry,
	ProviderNodeSyncView,
	ProviderSettingsEntry,
	ProvidersSettingsResponse,
	PutProviderInput,
	PutProviderModelInput,
	PutProvidersSettingsRequest,
	RelayEvent,
	RelayRoom,
	RelayRoomBoards,
	RelayRoomDetail,
	RelaySendResult,
	RunDetail,
	RunSummary,
	SearchHit,
	SessionDetail,
	SessionKind,
	SessionMatches,
	SessionSummary,
	SessionTrace,
	SessionTree,
	SessionUpdates,
	TelemetryReport,
	Turn,
	UpdateBotItemRequest,
	UsageReport,
	UsageStatistics,
	WorkspaceSummary,
} from "./types";

const REQ_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
export const PIKA_REQ_ID_RE = /^[A-Za-z0-9_-]{8,24}$/;

/** Generates a RFC-006 §3.3.2 validated `X-Pika-Req-Id` (`[A-Za-z0-9_-]{8,24}`). */
export function generatePikaReqId(): string {
	const bytes = new Uint8Array(16);
	if (typeof globalThis.crypto?.getRandomValues === "function") {
		globalThis.crypto.getRandomValues(bytes);
	} else {
		for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
	}
	let out = "";
	for (let i = 0; i < bytes.length; i++) out += REQ_ID_ALPHABET[bytes[i]! & 63]!;
	return out;
}

export class ApiError extends Error {
	/** Machine-readable server error code (e.g. `body.error` or `body.code`), preserved even when `message` is human-readable. */
	readonly code?: string;
	constructor(
		readonly status: number,
		message: string,
		readonly body?: unknown,
		/** Seconds to wait, from a 429/503's `details.retryAfter` or its `Retry-After` header. */
		readonly retryAfter?: number,
		/** The `X-Pika-Req-Id` sent on owner API calls for Cloud trace correlation. */
		readonly reqId?: string,
		code?: string,
	) {
		super(message);
		this.name = "ApiError";
		const rec = body && typeof body === "object" ? (body as { error?: unknown; code?: unknown }) : undefined;
		const inferredCode =
			code ??
			(typeof rec?.error === "string" && rec.error.trim()
				? rec.error.trim()
				: typeof rec?.code === "string" && rec.code.trim()
					? rec.code.trim()
					: undefined);
		if (inferredCode !== undefined) this.code = inferredCode;
	}
}

/** The server error code in an `ApiError` (`error.code` or its `body.error`/`body.code` string field), if any. */
export function apiErrorCode(cause: unknown): string | undefined {
	if (!(cause instanceof ApiError)) return undefined;
	if (cause.code) return cause.code;
	if (!cause.body || typeof cause.body !== "object") return undefined;
	const rec = cause.body as { error?: unknown; code?: unknown };
	if (typeof rec.error === "string") return rec.error;
	if (typeof rec.code === "string") return rec.code;
	return undefined;
}

function retryAfterOf(body: unknown, header: string | null): number | undefined {
	const details =
		body &&
		typeof body === "object" &&
		"details" in body &&
		(body as { details?: unknown }).details &&
		typeof (body as { details?: unknown }).details === "object"
			? (body as { details: Record<string, unknown> }).details
			: undefined;
	const fromBody = details && "retryAfter" in details ? details.retryAfter : undefined;
	const rawHeader = header?.trim() || undefined;
	const value = Number(fromBody ?? rawHeader ?? Number.NaN);
	return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Where the browser-session routes live. The contract's `GET sessions` is already the pi session
 * list, so they sit under `auth/`.
 */
const BROWSER_SESSIONS = "auth/sessions";

type Params = Record<string, string | number | boolean | null | undefined>;

export type VisitorView = { page: "gallery"; project?: string } | { page: "session"; sessionId: string };

export interface VisitorOrigins {
	mode: "off" | "auto" | "direct" | "proxy" | "cloudflare";
	days: 30;
	views: number;
	dailyVisitors: number;
	daily: { date: string; views: number; dailyVisitors: number }[];
	countries: { country: string | null; views: number; dailyVisitors: number }[];
	projects: { project: string; views: number; dailyVisitors: number }[];
}

export interface PublishingProjectEntry {
	project: string;
	/** RFC-008 canonical project key (`repo:<url>` or `local:<nodeId>:<hash>`). */
	projectKey: string;
	sessionCount: number;
	hiddenCount?: number;
	published: boolean;
}

export interface PublishingSettings {
	projects: PublishingProjectEntry[];
}

export interface MagpieNodeSyncView {
	nodeId: string;
	name: string;
	online: boolean;
	syncedRevision: number | null;
	syncedAt: number | null;
	modelCount: number | null;
	effectiveBaseUrl: string | null;
	error: string | null;
}

export interface MagpieSettingsResponse {
	vaultConfigured: boolean;
	configured: boolean;
	/** True when this Magpie Gateway config can also power Cloud Conversations (public HTTPS origin + API key). */
	cloudReady?: boolean;
	/** Human-readable reason Cloud Conversations cannot use the current Magpie config (e.g. non-HTTPS/private URL or missing API key). */
	cloudIssue?: string | null;
	/** Present only when a legacy `vault:magpie_cloud` entry is still active before the user saves unified settings. */
	legacyCloudBaseUrl?: string | null;
	revision: number;
	baseUrl: string | null;
	hasApiKey: boolean;
	keyHint: string | null;
	updatedAt: number | null;
	nodes: MagpieNodeSyncView[];
}

export interface PutMagpieSettingsRequest {
	baseUrl?: string;
	apiKey?: string;
	clearApiKey?: boolean;
}

export type {
	AttentionClosedEntry,
	AttentionItem,
	AttentionItemKind,
	AttentionItemState,
	AttentionListResponse,
	AttentionResolveRequest,
	BotItemDetail,
	BotItemNote,
	BotItemsListResponse,
	BotItemStatus,
	BotItemSummary,
	CreateBotItemRequest,
	ProviderKind,
	ProviderModelEntry,
	ProviderNodeSyncView,
	ProviderSettingsEntry,
	ProvidersSettingsResponse,
	PutProviderInput,
	PutProviderModelInput,
	PutProvidersSettingsRequest,
	UpdateBotItemRequest,
};

export interface BotItemDetailResponse {
	item: BotItemDetail;
	questions: AttentionItem[];
}

export interface AttentionResolveResponse {
	ok: boolean;
	attentionSeq: number;
	item: AttentionItem;
	noteId?: string;
	alreadyResolved?: boolean;
}

export interface AttentionItemDetailResponse {
	item: AttentionItem;
}

export interface AttentionAckResponse {
	ok: boolean;
	ackedSeq: number;
}

/** What a deletion removed, or would remove. */
export interface Deletion {
	deletedSessions: number;
	deletedHerderRuns: number;
	/** RFC-008: owned `session-link` child sessions whose own project differs from the project being deleted. */
	crossProjectChildren?: CrossProjectChild[];
}

/** What Workspace asks a project key for: one checkout's repository and project name on a node. */
export interface WorkspaceKeyItem {
	repository?: string;
	project?: string;
	node: string;
}

/** How the owner presents one Workspace project; keys without a row have `name: null`, `collapsed: false`. */
export interface WorkspaceProjectRow {
	key: string;
	name: string | null;
	collapsed: boolean;
	updatedAt: string;
}

// --- Pika Bots HTTP API types (`docs/specs/BOTS.md` §5.1) --------------------------------------------------

export type {
	BotAutomationConversationMode,
	BotAutomationOverlapPolicy,
	BotBudgetPeriod,
	BotPauseActionResult,
	BotPauseDrainStatus,
	BotPreset,
	BotResumeActionResult,
	BotSlugEntry,
	LogicalProject,
	NodeCloudControlStatusView,
	OfflineBotNode,
	OwnerNodeAssignRequest,
	OwnerNodeAssignResult,
	OwnerNodeTakeOverRequest,
	OwnerNodeTakeOverResult,
	ProjectRepoLink,
};

/** Cloud Bot v2 record returned by `GET /api/v1/bots` & `GET /api/v1/bots/:id` (tolerating legacy fields in fixtures). */
export interface CloudBotRecord extends Omit<BotRecord, "hostGeneration" | "permissionMode" | "revision"> {
	botId?: string;
	preset?: BotPreset;
	paused?: boolean;
	botEpoch?: number;
	projectIds?: string[];
	budgetCapUsdMicros?: number | null;
	budgetCapTokens?: number | null;
	budgetPeriod?: BotBudgetPeriod;
	blockUnpricedModels?: boolean;
	hostGeneration?: number;
	permissionMode?: BotPermissionMode;
	revision?: number;
}

/** Cloud Bot v2 automation returned by `GET /api/v1/bots/:id/automations`. */
export interface CloudBotAutomation extends BotAutomation {
	projectId?: string | null;
	conversationMode?: BotAutomationConversationMode;
	overlapPolicy?: BotAutomationOverlapPolicy;
	revoked?: boolean;
	scheduleRev?: number;
	nextRunAt?: number | null;
	lastConvId?: string | null;
}

/** Cloud Bot v2 webhook returned by `GET /api/v1/bots/:id/webhooks`. */
export interface CloudBotWebhook extends BotWebhookRecord {
	projectId?: string | null;
}

/** Cloud Bot v2 webhook outbox delivery record (`GET /api/v1/bots/:id/webhooks/:hookId/deliveries`). */
export interface CloudBotWebhookDelivery extends Omit<BotWebhookDeliveryRecord, "provider" | "status" | "receivedAt"> {
	receiptId?: string;
	dedupKey?: string;
	convId?: string;
	frozenAdmissionId?: string;
	contentDigest?: string;
	provider?: BotWebhookProvider;
	status: BotWebhookDeliveryRecord["status"] | "pending" | "settled" | "filtered" | (string & {});
	receivedAt?: number;
	createdAt?: number;
	updatedAt?: number;
}

/** Compact Bot conversation summary returned in `GET /api/v1/bots/:id` (`conversations` / `runs`). */
export interface BotConversationSummary {
	id: string;
	sessionId?: string;
	name?: string | null;
	lifecycleState?: string;
	archived?: boolean;
	status?: string;
	projectId?: string | null;
	ownerKind?: string;
	botId?: string | null;
	trustClass?: string;
	logicalKey?: string | null;
	createdAt?: number;
	updatedAt?: number;
	lastTurnAt?: number | null;
	lastError?: string | null;
}

export interface BotDetailResponse {
	bot: CloudBotRecord;
	projectIds?: string[];
	slugs?: BotSlugEntry[];
	automations: CloudBotAutomation[];
	webhooks: CloudBotWebhook[];
	conversations?: BotConversationSummary[];
	runs: BotRunRecord[];
	needs: BotNeedRecord[];
	pauseStatus?: BotPauseDrainStatus | null;
}

export interface CreateBotRequest {
	name: string;
	slug?: string;
	description?: string;
	avatar?: string;
	hostNodeId?: string | null;
	soulMd?: string;
	memoryMd?: string;
	preset?: BotPreset;
	permissionMode?: BotPermissionMode;
	defaultModel?: string | null;
	defaultThinking?: AgentThinkingLevel | null;
	defaultCwd?: string | null;
	budgetCapUsdMicros?: number | null;
	budgetCapTokens?: number | null;
	budgetPeriod?: BotBudgetPeriod;
	blockUnpricedModels?: boolean;
	projectIds?: string[];
	tools?: BotToolsConfig;
	chatrooms?: string[];
	lookAround?: BotLookAroundConfig;
	memoryUpkeep?: BotMemoryUpkeepConfig;
	enabled?: boolean;
}

export interface UpdateBotRequest {
	name?: string;
	slug?: string;
	description?: string;
	avatar?: string;
	soulMd?: string;
	memoryMd?: string;
	preset?: BotPreset;
	permissionMode?: BotPermissionMode;
	defaultModel?: string | null;
	defaultThinking?: AgentThinkingLevel | null;
	defaultCwd?: string | null;
	budgetCapUsdMicros?: number | null;
	budgetCapTokens?: number | null;
	budgetPeriod?: BotBudgetPeriod;
	blockUnpricedModels?: boolean;
	tools?: BotToolsConfig;
	chatrooms?: string[];
	lookAround?: BotLookAroundConfig;
	memoryUpkeep?: BotMemoryUpkeepConfig;
	enabled?: boolean;
}

export interface BotMemoryUndoResponse {
	bot?: BotRecord;
	memoryMd: string;
	hasUndo: boolean;
}

export interface AgentRead {
	node: string;
	agent: string;
	through: number;
}

export interface CreateBotAutomationRequest {
	name: string;
	prompt: string;
	triggerKind: BotTriggerKind;
	scheduleSpec?: string;
	timezone?: string;
	projectId?: string | null;
	conversationMode?: BotAutomationConversationMode;
	overlapPolicy?: BotAutomationOverlapPolicy;
	eventFilter?: BotEventFilter;
	permissionMode?: BotPermissionMode | null;
	cwd?: string | null;
	enabled?: boolean;
	missedRunGraceMin?: number;
	maxTurns?: number;
	nextRunAt?: number | null;
}

export interface UpdateBotAutomationRequest {
	name?: string;
	prompt?: string;
	triggerKind?: BotTriggerKind;
	scheduleSpec?: string;
	timezone?: string;
	projectId?: string | null;
	conversationMode?: BotAutomationConversationMode;
	overlapPolicy?: BotAutomationOverlapPolicy;
	eventFilter?: BotEventFilter;
	permissionMode?: BotPermissionMode | null;
	cwd?: string | null;
	enabled?: boolean;
	revoked?: boolean;
	missedRunGraceMin?: number;
	maxTurns?: number;
	nextRunAt?: number | null;
}

export interface CreateBotWebhookRequest {
	name: string;
	provider?: BotWebhookProvider;
	automationId?: string | null;
	projectId?: string | null;
	eventFilter?: BotEventFilter;
	enabled?: boolean;
}

export interface UpdateBotWebhookRequest {
	name?: string;
	provider?: BotWebhookProvider;
	automationId?: string | null;
	projectId?: string | null;
	eventFilter?: BotEventFilter;
	enabled?: boolean;
}

export interface BotWebhookSecretResponse {
	webhook: CloudBotWebhook;
	secret: string;
}

export interface ResolveBotNeedRequest {
	status: BotNeedResolutionStatus;
	resolution?: string;
}

export type SearchSort = "newest" | "relevance";

export interface SessionFilters {
	kind?: SessionKind | "all";
	device?: string;
	project?: string;
	projectKey?: string;
	model?: string;
	from?: string;
	to?: string;
	root?: boolean;
}

function query(params: Params): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null || value === "") continue;
		search.set(key, String(value));
	}
	const text = search.toString();
	return text ? `?${text}` : "";
}

export class PikaApi {
	private readonly unauthorizedListeners = new Set<() => void>();
	readonly origin: string;

	constructor(
		readonly base: string,
		private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
		readonly publicView = false,
		origin = "",
		readonly desktopMode = false,
	) {
		this.origin = origin.replace(/\/+$/, "");
	}

	/** A separate client for anonymous browsing, retaining the configured base path, origin, and transport. */
	forPublic(): PikaApi {
		return new PikaApi(this.base, this.fetchImpl, true, this.origin, this.desktopMode);
	}

	/** Called on every 401 except a failed login. Returns an unsubscribe function. */
	onUnauthorized(listener: () => void): () => void {
		this.unauthorizedListeners.add(listener);
		return () => this.unauthorizedListeners.delete(listener);
	}

	private fullUrl(pathAndQuery: string): string {
		return this.origin ? `${this.origin}${pathAndQuery}` : pathAndQuery;
	}

	/** Absolute URL path (with origin when configured) of a read API route, e.g. `url("sessions")`. */
	url(path: string, params: Params = {}): string {
		return this.fullUrl(withBase(this.base, `${this.publicView ? "api/public" : "api/v1"}/${path.replace(/^\/+/, "")}`) + query(params));
	}

	private request<T>(path: string, params: Params = {}, init?: RequestInit): Promise<T> {
		return this.fetchJson(this.url(path, params), path, init);
	}

	private async fetchJson<T>(url: string, path: string, init?: RequestInit): Promise<T> {
		const response = await this.fetchChecked(url, path, init, "application/json");
		const text = await response.text();
		return (text ? JSON.parse(text) : undefined) as T;
	}

	private async fetchChecked(url: string, path: string, init?: RequestInit, defaultAccept = "application/json"): Promise<Response> {
		const desktop = this.desktopMode || (typeof window !== "undefined" && Boolean(window.electronAPI));
		const reqId = !this.publicView && path !== "health" ? generatePikaReqId() : undefined;
		const headers: Record<string, string> = {
			Accept: defaultAccept,
			...(reqId ? { "X-Pika-Req-Id": reqId } : {}),
		};
		if (init?.headers) {
			if (init.headers instanceof Headers) {
				init.headers.forEach((value, key) => {
					headers[key] = value;
				});
			} else if (Array.isArray(init.headers)) {
				for (const [key, value] of init.headers) headers[key] = value;
			} else {
				Object.assign(headers, init.headers);
			}
		}
		const response = await this.fetchImpl(url, {
			credentials: this.publicView || desktop ? "omit" : "same-origin",
			...(this.publicView ? { cache: "no-store" as const } : {}),
			...init,
			headers,
		});
		if (!response.ok) {
			let body: unknown;
			try {
				body = await response.json();
			} catch {
				body = undefined;
			}
			const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined;
			const machineCode =
				typeof rec?.error === "string" && rec.error.trim()
					? rec.error.trim()
					: typeof rec?.code === "string" && rec.code.trim()
						? rec.code.trim()
						: undefined;
			const humanMessage = typeof rec?.message === "string" && rec.message.trim() ? rec.message.trim() : undefined;
			const detail = humanMessage ?? (rec && "error" in rec && rec.error != null ? String(rec.error) : undefined) ?? response.statusText;
			if (response.status === 401 && path !== "login") for (const listener of this.unauthorizedListeners) listener();
			const retryAfter =
				response.status === 429 || response.status === 503 ? retryAfterOf(body, response.headers.get("Retry-After")) : undefined;
			throw new ApiError(response.status, detail || `HTTP ${response.status}`, body, retryAfter, reqId, machineCode);
		}
		return response;
	}

	/**
	 * Raw owner API fetch (for streaming SSE, NDJSON exports with custom response headers, or requests carrying
	 * custom headers like `Idempotency-Key`), preserving `PikaApi`'s auth, credentials, req-id, and `ApiError` handling.
	 */
	fetchRaw(path: string, params: Params = {}, init?: RequestInit, defaultAccept = "application/json"): Promise<Response> {
		return this.fetchChecked(this.url(path, params), path, init, defaultAccept);
	}

	/** A state-changing call: DELETE, or POST, PUT, or PATCH with a JSON body (the server rejects form posts). */
	private send<T>(path: string, method: "POST" | "PUT" | "PATCH" | "DELETE", body?: unknown, params: Params = {}): Promise<T> {
		if (method === "DELETE") return this.request(path, params, { method });
		return this.request(path, params, {
			method,
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body ?? {}),
		});
	}

	/** `{base}/api/health`, outside the read API; it is always open. */
	health(): Promise<Health> {
		return this.fetchJson(this.fullUrl(withBase(this.base, "api/health")), "health");
	}

	visitorView(view: VisitorView): Promise<void> {
		return this.send("visitor-view", "POST", view);
	}

	statistics(days: number | "all" = 30, excludeUnpublished = false): Promise<UsageStatistics> {
		return this.request("statistics", { days, excludeUnpublished });
	}

	usage(params: {
		days?: number | "all";
		from?: string;
		to?: string;
		interval?: UsageReport["interval"];
		by?: "model" | "project";
		excludeUnpublished?: boolean;
	}): Promise<UsageReport> {
		return this.request("usage", params);
	}

	/** Owner only: there is no public variant. */
	extensionUsage(days = 90): Promise<ExtensionUsage> {
		return this.request("extension-usage", { days });
	}

	/**
	 * Owner only: Foreman Arena matches, newest first (`GET /api/v1/arena/matches`).
	 * The server takes `limit` (50 by default, at most 100) and pages through `cursor`; the last page's `nextCursor` is `null`.
	 */
	arenaMatches(cursor?: string, limit?: number): Promise<ArenaMatchPage> {
		return this.request("arena/matches", { cursor, limit });
	}

	/** RFC-006 owner-only infrastructure telemetry (`GET /api/v1/telemetry?days=7|30|90`). */
	telemetry(days: 7 | 30 | 90 = 7): Promise<TelemetryReport> {
		return this.request("telemetry", { days });
	}

	/** RFC-004 unified v2 nodes list (`GET /api/v1/nodes`). */
	listNodes(): Promise<{ items: NodeSummary[] }> {
		return this.request("nodes");
	}

	/** RFC-015 owner read-only node Cloud control presence & mode (`GET /api/v1/nodes/:id/cloud-control`). */
	nodeCloudControl(nodeId: string): Promise<NodeCloudControlStatusView> {
		return this.request(`nodes/${encodeURIComponent(nodeId)}/cloud-control`);
	}

	/** RFC-015 owner Cloud assignment of an Agent on a node to a Cloud Bot (`POST /api/v1/nodes/:id/agents/:agentId/assign`). */
	assignNodeAgentToBot(nodeId: string, agentId: string, body: OwnerNodeAssignRequest): Promise<OwnerNodeAssignResult> {
		return this.send(`nodes/${encodeURIComponent(nodeId)}/agents/${encodeURIComponent(agentId)}/assign`, "POST", body);
	}

	/** RFC-015 owner Cloud take-over route (`POST /api/v1/nodes/:id/agents/:agentId/take-over`). */
	takeOverNodeAgent(nodeId: string, agentId: string, body: OwnerNodeTakeOverRequest = {}): Promise<OwnerNodeTakeOverResult> {
		return this.send(`nodes/${encodeURIComponent(nodeId)}/agents/${encodeURIComponent(agentId)}/take-over`, "POST", body);
	}

	syncAgentReads(batch: {
		uid: string;
		after: number;
		reads: AgentRead[];
	}): Promise<{ items: (AgentRead & { revision: number })[]; more: boolean }> {
		return this.send("agent-reads", "POST", batch);
	}

	/** RFC-004 update a node's display name, `readAccess`, and/or `documentAccess` (`PATCH /api/v1/nodes/:id`). */
	patchNode(id: string, body: { name?: string; readAccess?: boolean; documentAccess?: boolean }): Promise<NodePatchResult> {
		return this.send(`nodes/${encodeURIComponent(id)}`, "PATCH", body);
	}

	/** RFC-004 revoke and delete a node (`DELETE /api/v1/nodes/:id`). */
	deleteNode(id: string): Promise<void> {
		return this.send(`nodes/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Mint a single-use `pkt_` join ticket (`POST /api/v1/nodes/join-tickets`; Owner Cookie or `Bearer pko_`). */
	createJoinTicket(body: CreateJoinTicketRequest = {}): Promise<JoinTicketIssued> {
		return this.send("nodes/join-tickets", "POST", body);
	}

	/** RFC-005 owner-only ephemeral ICE/TURN credentials (`POST /api/v1/rtc/ice-servers`). */
	mintIceServers(): Promise<IceServersResponse> {
		return this.send("rtc/ice-servers", "POST", {});
	}

	visitorOrigins(): Promise<VisitorOrigins> {
		return this.request("visitor-origins");
	}

	publishing(): Promise<PublishingSettings> {
		return this.request("settings/publishing");
	}

	/** Encrypted Magpie gateway settings and per-node sync status (`GET /api/v1/settings/magpie`). */
	magpieSettings(): Promise<MagpieSettingsResponse> {
		return this.request("settings/magpie");
	}

	/** Encrypts and saves Magpie settings, pushing `settings_sync` to online nodes (`PUT /api/v1/settings/magpie`). */
	saveMagpieSettings(body: PutMagpieSettingsRequest): Promise<MagpieSettingsResponse> {
		return this.send("settings/magpie", "PUT", body);
	}

	/** Clears Magpie settings and pushes a clear revision to all nodes (`DELETE /api/v1/settings/magpie`). */
	deleteMagpieSettings(): Promise<MagpieSettingsResponse> {
		return this.send("settings/magpie", "DELETE");
	}

	/** Unified tenant-level model providers & read-only node snapshot sync (`GET /api/v1/settings/providers`). */
	providersSettings(): Promise<ProvidersSettingsResponse> {
		return this.request("settings/providers");
	}

	/** Encrypts and saves unified tenant-level providers (`PUT /api/v1/settings/providers`). */
	saveProvidersSettings(body: PutProvidersSettingsRequest): Promise<ProvidersSettingsResponse> {
		return this.send("settings/providers", "PUT", body);
	}

	/** Clears unified tenant-level providers (`DELETE /api/v1/settings/providers`). */
	deleteProvidersSettings(): Promise<ProvidersSettingsResponse> {
		return this.send("settings/providers", "DELETE");
	}

	/** Unified tenant-wide Needs-you items (`GET /api/v1/attention`, supporting `sinceSeq` delta sync). */
	attention(
		params: { sinceSeq?: number; state?: string; kind?: string; botId?: string; limit?: number } = {},
	): Promise<AttentionListResponse> {
		return this.request("attention", params);
	}

	/** Reads one `AttentionItem` by id (`GET /api/v1/attention/:id`). */
	getAttention(id: string): Promise<AttentionItemDetailResponse> {
		return this.request(`attention/${encodeURIComponent(id)}`);
	}

	/** Resolves, approves, denies, answers, or dismisses an `AttentionItem` (`POST /api/v1/attention/:id/resolve`). */
	resolveAttention(id: string, body: AttentionResolveRequest): Promise<AttentionResolveResponse> {
		return this.send(`attention/${encodeURIComponent(id)}/resolve`, "POST", body);
	}

	/** Advances the tenant-wide `attention_seq` ack cursor (`POST /api/v1/attention/ack`). */
	ackAttention(attentionSeq: number): Promise<AttentionAckResponse> {
		return this.send("attention/ack", "POST", { attentionSeq });
	}

	setPublished(projectKey: string, published: boolean): Promise<PublishingSettings> {
		return this.send("settings/publishing", "PATCH", { projectKey, published });
	}

	/** Counts what deleting the session (with its recorded descendants) would delete. */
	sessionDeletion(id: string): Promise<Deletion> {
		return this.request(`sessions/${encodeURIComponent(id)}/deletion`);
	}

	/** Deletes the session and its recorded descendants for good. */
	deleteSession(id: string): Promise<Deletion> {
		return this.send(`sessions/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Hides the session, and so its descendants, from the public view, or shows it again. */
	setSessionHidden(id: string, hidden: boolean): Promise<SessionSummary> {
		return this.send(`sessions/${encodeURIComponent(id)}`, "PATCH", { hidden });
	}

	/** RFC-008: counts what deleting a canonical `projectKey` would delete, including `crossProjectChildren` (`GET /api/v1/projects/deletion?projectKey=...`). */
	projectDeletionByKey(projectKey: string): Promise<Deletion> {
		return this.request("projects/deletion", { projectKey });
	}

	/** RFC-008: deletes a project strictly by canonical `projectKey` (`DELETE /api/v1/projects?projectKey=...`). */
	deleteProjectByKey(projectKey: string): Promise<Deletion> {
		return this.send("projects", "DELETE", undefined, { projectKey });
	}

	/** RFC-008: lists local projects eligible for first-remote adoption (`GET /api/v1/projects/adopt-candidates`). */
	projectAdoptCandidates(): Promise<{ candidates: AdoptLocalCandidate[] }> {
		return this.request("projects/adopt-candidates");
	}

	/** RFC-008: atomically rebinds a local project key into a canonical repo key (`POST /api/v1/projects/adopt-local`). */
	adoptLocalProject(body: { fromKey: string; toKey: string }): Promise<AdoptLocalResult> {
		return this.send("projects/adopt-local", "POST", body);
	}

	facets(): Promise<Facets> {
		return this.request("facets");
	}

	sessions(filters: SessionFilters, cursor?: string, limit?: number): Promise<Page<SessionSummary>> {
		return this.request("sessions", { ...filters, root: filters.root ? true : undefined, cursor, limit });
	}

	session(id: string): Promise<SessionDetail> {
		return this.request(`sessions/${encodeURIComponent(id)}`);
	}

	turns(id: string, cursor?: string, limit?: number): Promise<Page<Turn>> {
		return this.request(`sessions/${encodeURIComponent(id)}/turns`, { cursor, limit });
	}

	entries(
		id: string,
		range: { from?: number; to?: number; limit?: number },
	): Promise<{ items: Entry[]; nextFrom?: number; truncatedByBudget?: boolean }> {
		return this.request(`sessions/${encodeURIComponent(id)}/entries`, range);
	}

	/** The session's records for the trajectory view, without raw entries. */
	trace(id: string): Promise<SessionTrace> {
		return this.request(`sessions/${encodeURIComponent(id)}/trace`);
	}

	/** The session's whole family: its topmost recorded ancestor and every descendant. */
	tree(id: string): Promise<SessionTree> {
		return this.request(`sessions/${encodeURIComponent(id)}/tree`);
	}

	updates(id: string, since: number): Promise<SessionUpdates> {
		return this.request(`sessions/${encodeURIComponent(id)}/updates`, { since });
	}

	rawEntryUrl(id: string, seq: number): string {
		return this.url(`sessions/${encodeURIComponent(id)}/entries/${seq}/raw`);
	}

	exportUrl(id: string): string {
		return this.url(`sessions/${encodeURIComponent(id)}/export`);
	}

	herderRuns(cursor?: string, limit?: number): Promise<Page<RunSummary>> {
		return this.request("herder/runs", { cursor, limit });
	}

	herderRun(id: string, opts?: { from?: number; limit?: number }): Promise<RunDetail> {
		return this.request(`herder/runs/${encodeURIComponent(id)}`, opts);
	}

	/** Every memory scope, user scope first; owner only. */
	memoryScopes(): Promise<{ scopes: MemoryScopeSummary[] }> {
		return this.request("memory");
	}

	/** The scope's live notes in index order; owner only. */
	memoryNotes(scopeKey: string): Promise<{ notes: MemoryNote[] }> {
		return this.request("memory/notes", { scopeKey });
	}

	/** The note's saves, forgets, and reverts, oldest first; owner only. */
	memoryRevisions(id: string): Promise<{ revisions: MemoryRevision[] }> {
		return this.request(`memory/notes/${encodeURIComponent(id)}/revisions`);
	}

	/** The scope's dream batches, newest first; owner only. */
	memoryBatches(scopeKey: string): Promise<{ batches: MemoryBatch[] }> {
		return this.request("memory/batches", { scopeKey });
	}

	/**
	 * Restores every note the batch touched to its state before it; a 409 `revert_conflict` names the notes changed
	 * since, and nothing is written.
	 */
	revertMemoryBatch(id: string): Promise<{ batch: MemoryBatch }> {
		return this.send(`memory/batches/${encodeURIComponent(id)}/revert`, "POST");
	}

	/** Sessions matching `q`, with their top hits; the word being typed also matches as a prefix. */
	searchSessions(params: {
		q: string;
		device?: string;
		project?: string;
		projectKey?: string;
		sort?: SearchSort;
		cursor?: string;
		limit?: number;
	}): Promise<Page<SessionMatches>> {
		const { q, device, project, projectKey, sort, cursor, limit } = params;
		return this.request("search", { q, device, project, projectKey, group: "session", prefix: true, sort, cursor, limit });
	}

	/** Flat search hits matching `q`; the word being typed also matches as a prefix. */
	searchEntries(params: {
		q: string;
		device?: string;
		project?: string;
		projectKey?: string;
		sort?: SearchSort;
		cursor?: string;
		limit?: number;
	}): Promise<Page<SearchHit>> {
		const { q, device, project, projectKey, sort, cursor, limit } = params;
		return this.request("search", { q, device, project, projectKey, group: "entry", prefix: true, sort, cursor, limit });
	}

	me(): Promise<Me> {
		return this.request("me");
	}

	login(password: string): Promise<unknown> {
		return this.send("login", "POST", { password });
	}

	logout(): Promise<unknown> {
		return this.send("logout", "POST");
	}

	browserSessions(): Promise<{ items: BrowserSession[] }> {
		return this.request(BROWSER_SESSIONS);
	}

	deleteBrowserSession(id: string): Promise<void> {
		return this.send(`${BROWSER_SESSIONS}/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Signs out every browser, this one included. */
	revokeAllBrowserSessions(): Promise<unknown> {
		return this.send(`${BROWSER_SESSIONS}/revoke-all`, "POST");
	}

	/** Connected owner clients, including phone tokens, from `GET auth/clients`. */
	connectedApps(): Promise<{ items: ConnectedApp[] }> {
		return this.request("auth/clients");
	}

	/** Revokes one connected owner client. */
	revokeConnectedApp(id: string): Promise<void> {
		return this.send(`auth/clients/${encodeURIComponent(id)}`, "DELETE");
	}

	relaySessions(): Promise<{ items: OnlineSession[] }> {
		return this.request("relay/sessions");
	}

	/** The relay's recent messages, newest first; the server keeps at most 500. */
	relayEvents(limit?: number): Promise<{ items: RelayEvent[] }> {
		return this.request("relay/events", { limit });
	}

	/** Sends a message from the user to a session or a chatroom; a refusal is an `ApiError` whose message is the reason. */
	sendRelayMessage(body: {
		id?: string;
		to?: string;
		room?: string;
		mentions?: string[];
		text: string;
		urgent: boolean;
		replyTo?: string;
	}): Promise<RelaySendResult> {
		return this.send("relay/messages", "POST", body);
	}

	relayRooms(options?: { includeArchived?: boolean }): Promise<{ items: RelayRoom[] }> {
		return this.request("relay/rooms", options?.includeArchived ? { includeArchived: true } : {});
	}

	// --- RFC-008 Server-Authoritative Workspaces & Agents ----------------------------------------------------

	/** Lists all Workspaces (`GET /api/v1/workspaces`). */
	workspaces(): Promise<{ items: WorkspaceSummary[] }> {
		return this.request("workspaces");
	}

	/** Creates a Workspace and its 1:1 `#ws-*` managed Chatroom (`POST /api/v1/workspaces`). */
	createWorkspace(body: { name: string; slug?: string }): Promise<WorkspaceSummary> {
		return this.send("workspaces", "POST", body);
	}

	/** Renames a Workspace while keeping `slug` and `roomName` immutable (`PATCH /api/v1/workspaces/:id`). */
	renameWorkspace(id: string, body: { name: string }): Promise<WorkspaceSummary> {
		return this.send(`workspaces/${encodeURIComponent(id)}`, "PATCH", body);
	}

	/** Deletes a Workspace, ungrouping its Agents and deleting its `#ws-*` room (`DELETE /api/v1/workspaces/:id`). */
	deleteWorkspace(id: string): Promise<void> {
		return this.send(`workspaces/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Atomically moves a coding Agent to a Workspace or ungroups it (`PUT /api/v1/workspaces/agents/:nodeId/:agentId`). */
	assignAgentWorkspace(nodeId: string, agentId: string, workspaceId: string | null): Promise<AssignAgentWorkspaceResult> {
		return this.send(`workspaces/agents/${encodeURIComponent(nodeId)}/${encodeURIComponent(agentId)}`, "PUT", { workspaceId });
	}

	/** Lists server-tracked root Agents and/or Conversations (`GET /api/v1/agents`). */
	agents(params?: {
		kind?: SessionKind | "all";
		workspaceId?: string;
		nodeId?: string;
		includeArchived?: boolean;
	}): Promise<{ items: NodeAgentSummary[] }> {
		return this.request("agents", {
			...(params?.kind ? { kind: params.kind } : {}),
			...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
			...(params?.nodeId ? { nodeId: params.nodeId } : {}),
			...(params?.includeArchived ? { includeArchived: true } : {}),
		});
	}

	relayRoom(name: string, limit?: number, after?: number, before?: number): Promise<RelayRoomDetail> {
		return this.request(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}`, { limit, after, before });
	}

	relayRoomBoards(name: string): Promise<RelayRoomBoards> {
		return this.request(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}/boards`);
	}

	saveRelayRoom(body: {
		name: string;
		topic?: string | null;
		members?: string[];
		projectId?: string | null;
		projectKey?: string | null;
	}): Promise<RelayRoomDetail> {
		return this.send("relay/rooms", "POST", body);
	}

	setRelayRoomMember(
		name: string,
		body: { sessionId: string; action: "add" | "remove" | "represent" | "unrepresent" },
	): Promise<RelayRoomDetail> {
		return this.send(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}/members`, "POST", body);
	}

	deleteRelayRoom(name: string): Promise<void> {
		return this.send(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}`, "DELETE");
	}

	/** One project key per item, in order (`null`: no key); 1–1,024 items. */
	workspaceProjectKeys(items: readonly WorkspaceKeyItem[]): Promise<{ keys: (string | null)[] }> {
		return this.send("workspace/project-keys", "POST", { items });
	}

	workspaceProjects(): Promise<{ projects: WorkspaceProjectRow[] }> {
		return this.request("workspace/projects");
	}

	patchWorkspaceProject(key: string, body: { name?: string | null; collapsed?: boolean }): Promise<WorkspaceProjectRow> {
		return this.send(`workspace/projects/${encodeURIComponent(key)}`, "PATCH", body);
	}

	deleteWorkspaceProject(key: string): Promise<{ deleted: boolean }> {
		return this.send(`workspace/projects/${encodeURIComponent(key)}`, "DELETE");
	}

	// --- RFC-016 M:N Logical Projects (`projects` + `project_repos`) -----------------------------------------

	/** Lists all logical Projects with their linked `project_repos` (`GET /api/v1/projects`). */
	projects(): Promise<{ projects: LogicalProject[] }> {
		return this.request("projects");
	}

	/** Fetches one logical Project by ID (`GET /api/v1/projects/:id`). */
	project(id: string): Promise<{ project: LogicalProject }> {
		return this.request(`projects/${encodeURIComponent(id)}`);
	}

	/** Creates a logical Project with optional initial repo links (`POST /api/v1/projects`). */
	createProject(body: { name?: string; collapsed?: boolean; repos?: string[]; key?: string }): Promise<LogicalProject> {
		return this.send("projects", "POST", body);
	}

	/** Updates a logical Project's name, collapsed state, or published flag (`PATCH /api/v1/projects/:id`). */
	patchProject(id: string, body: { name?: string | null; collapsed?: boolean; published?: boolean }): Promise<LogicalProject> {
		return this.send(`projects/${encodeURIComponent(id)}`, "PATCH", body);
	}

	/** Deletes a logical Project by ID (`DELETE /api/v1/projects/:id`). */
	deleteProject(id: string): Promise<{ deleted: boolean }> {
		return this.send(`projects/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Lists canonical repo keys linked to a logical Project (`GET /api/v1/projects/:id/repos`). */
	projectRepos(id: string): Promise<{ projectId: string; repos: ProjectRepoLink[] }> {
		return this.request(`projects/${encodeURIComponent(id)}/repos`);
	}

	/** Links a canonical `repo:` or `local:` key to a logical Project (`POST /api/v1/projects/:id/repos`). */
	linkProjectRepo(
		id: string,
		body: { repoKey: string; isLegacyDefault?: boolean },
	): Promise<{ projectId: string; repoKey: string; repos: ProjectRepoLink[] }> {
		return this.send(`projects/${encodeURIComponent(id)}/repos`, "POST", body);
	}

	/** Unlinks a canonical `repo:` or `local:` key from a logical Project (`DELETE /api/v1/projects/:id/repos/:repoKey`). */
	unlinkProjectRepo(id: string, repoKey: string): Promise<{ projectId: string; repoKey: string; unlinked: boolean }> {
		return this.send(`projects/${encodeURIComponent(id)}/repos/${encodeURIComponent(repoKey)}`, "DELETE");
	}

	// --- Pika Bots (`docs/specs/BOTS.md` §5.1 / RFC-016 Cloud Bot v2) ----------------------------------------

	/** Lists all Bots with open needs, automation, and webhook counts (`GET /api/v1/bots`). */
	bots(): Promise<{ bots: CloudBotRecord[] }> {
		return this.request("bots");
	}

	/** Fetches full Bot details including automations, webhooks, conversations, slugs, pauseStatus, and needs (`GET /api/v1/bots/:id`). */
	bot(id: string): Promise<BotDetailResponse> {
		return this.request(`bots/${encodeURIComponent(id)}`);
	}

	/** Creates a new Bot (`POST /api/v1/bots`). */
	async createBot(body: CreateBotRequest): Promise<CloudBotRecord> {
		return (await this.send<{ bot: CloudBotRecord }>("bots", "POST", body)).bot;
	}

	/** Updates mutable Bot fields (`PATCH /api/v1/bots/:id`). */
	async updateBot(id: string, body: UpdateBotRequest): Promise<CloudBotRecord> {
		return (await this.send<{ bot: CloudBotRecord }>(`bots/${encodeURIComponent(id)}`, "PATCH", body)).bot;
	}

	/** Deletes a Bot and cascades its automations, webhooks, deliveries, runs, and needs (`DELETE /api/v1/bots/:id`). */
	deleteBot(id: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Lists logical Project IDs granted to a Bot (`GET /api/v1/bots/:id/projects`). */
	botProjects(botId: string): Promise<{ botId: string; projectIds: string[] }> {
		return this.request(`bots/${encodeURIComponent(botId)}/projects`);
	}

	/** Grants a Bot M:N access to a logical Project (`POST /api/v1/bots/:id/projects`). */
	grantBotProject(botId: string, projectId: string): Promise<{ botId: string; projectIds: string[] }> {
		return this.send(`bots/${encodeURIComponent(botId)}/projects`, "POST", { projectId });
	}

	/** Revokes a Bot's access to a logical Project (`DELETE /api/v1/bots/:id/projects/:projectId`). */
	revokeBotProject(botId: string, projectId: string): Promise<{ botId: string; projectIds: string[] }> {
		return this.send(`bots/${encodeURIComponent(botId)}/projects/${encodeURIComponent(projectId)}`, "DELETE");
	}

	/** Atomically pauses a Bot and pushes `bot_epoch_sync` (`POST /api/v1/bots/:id/pause`). */
	pauseBot(botId: string): Promise<BotPauseActionResult> {
		return this.send(`bots/${encodeURIComponent(botId)}/pause`, "POST", {});
	}

	/** Atomically stops/pauses a Bot (`POST /api/v1/bots/:id/stop`). */
	stopBot(botId: string): Promise<BotPauseActionResult> {
		return this.send(`bots/${encodeURIComponent(botId)}/stop`, "POST", {});
	}

	/** Resumes a paused Bot once Cloud aborts have drained (`POST /api/v1/bots/:id/resume`). */
	resumeBot(botId: string): Promise<BotResumeActionResult> {
		return this.send(`bots/${encodeURIComponent(botId)}/resume`, "POST", {});
	}

	/** Reads authoritative pause drain status (`GET /api/v1/bots/:id/pause-status`). */
	botPauseStatus(botId: string): Promise<BotPauseDrainStatus> {
		return this.request(`bots/${encodeURIComponent(botId)}/pause-status`);
	}

	/** Explicitly reassigns a Bot to another host machine (`POST /api/v1/bots/:id/move`). */
	async moveBot(id: string, hostNodeId: string | null): Promise<BotRecord> {
		return (await this.send<{ bot: BotRecord }>(`bots/${encodeURIComponent(id)}/move`, "POST", { hostNodeId })).bot;
	}

	/** Restores the previous `MEMORY.md` undo snapshot (`POST /api/v1/bots/:id/memory/undo`). */
	undoBotMemory(id: string): Promise<BotMemoryUndoResponse> {
		return this.send(`bots/${encodeURIComponent(id)}/memory/undo`, "POST");
	}

	/** Creates a scheduled/triggered Bot automation (`POST /api/v1/bots/:id/automations`). */
	async createBotAutomation(botId: string, body: CreateBotAutomationRequest): Promise<CloudBotAutomation> {
		return (await this.send<{ automation: CloudBotAutomation }>(`bots/${encodeURIComponent(botId)}/automations`, "POST", body)).automation;
	}

	/** Updates a Bot automation (`PATCH /api/v1/bots/:id/automations/:autoId`). */
	async updateBotAutomation(botId: string, autoId: string, body: UpdateBotAutomationRequest): Promise<CloudBotAutomation> {
		return (
			await this.send<{ automation: CloudBotAutomation }>(
				`bots/${encodeURIComponent(botId)}/automations/${encodeURIComponent(autoId)}`,
				"PATCH",
				body,
			)
		).automation;
	}

	/** Deletes a Bot automation (`DELETE /api/v1/bots/:id/automations/:autoId`). */
	deleteBotAutomation(botId: string, autoId: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(botId)}/automations/${encodeURIComponent(autoId)}`, "DELETE");
	}

	/** Creates a signed webhook returning the raw HMAC signing secret once (`POST /api/v1/bots/:id/webhooks`). */
	createBotWebhook(botId: string, body: CreateBotWebhookRequest): Promise<BotWebhookSecretResponse> {
		return this.send(`bots/${encodeURIComponent(botId)}/webhooks`, "POST", body);
	}

	/** Updates a Bot webhook (`PATCH /api/v1/bots/:id/webhooks/:hookId`). */
	async updateBotWebhook(botId: string, hookId: string, body: UpdateBotWebhookRequest): Promise<CloudBotWebhook> {
		return (
			await this.send<{ webhook: CloudBotWebhook }>(
				`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}`,
				"PATCH",
				body,
			)
		).webhook;
	}

	/** Deletes a Bot webhook (`DELETE /api/v1/bots/:id/webhooks/:hookId`). */
	deleteBotWebhook(botId: string, hookId: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}`, "DELETE");
	}

	/** Rotates a webhook's signing secret, returning the new raw secret once (`POST /api/v1/bots/:id/webhooks/:hookId/rotate`). */
	rotateBotWebhook(botId: string, hookId: string): Promise<BotWebhookSecretResponse> {
		return this.send(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}/rotate`, "POST");
	}

	/** Lists recent deliveries for a Bot webhook (`GET /api/v1/bots/:id/webhooks/:hookId/deliveries`). */
	botWebhookDeliveries(botId: string, hookId: string): Promise<{ deliveries: CloudBotWebhookDelivery[] }> {
		return this.request(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}/deliveries`);
	}

	/** Lists recent runs for a Bot (`GET /api/v1/bots/:id/runs`). */
	botRuns(botId: string): Promise<{ runs: BotRunRecord[] }> {
		return this.request(`bots/${encodeURIComponent(botId)}/runs`);
	}

	/** Lists `Needs you` items for a Bot (`GET /api/v1/bots/:id/needs`). */
	botNeeds(botId: string, status?: BotNeedStatus): Promise<{ needs: BotNeedRecord[] }> {
		return this.request(`bots/${encodeURIComponent(botId)}/needs`, status ? { status } : {});
	}

	/** Resolves or dismisses a Bot `Needs you` item (`POST /api/v1/bots/:id/needs/:needId/resolve`). */
	async resolveBotNeed(botId: string, needId: string, body: ResolveBotNeedRequest): Promise<BotNeedRecord> {
		return (
			await this.send<{ need: BotNeedRecord }>(
				`bots/${encodeURIComponent(botId)}/needs/${encodeURIComponent(needId)}/resolve`,
				"POST",
				body,
			)
		).need;
	}

	/** Lists open items and newest closed items of a Bot (`GET /api/v1/bots/:id/items`). */
	botItems(botId: string): Promise<BotItemsListResponse> {
		return this.request(`bots/${encodeURIComponent(botId)}/items`);
	}

	/** Reads one Bot item and its questions (`GET /api/v1/bots/:id/items/:no`). */
	botItem(botId: string, no: number): Promise<BotItemDetailResponse> {
		return this.request(`bots/${encodeURIComponent(botId)}/items/${no}`);
	}

	/** Creates a Bot item (`POST /api/v1/bots/:id/items`). */
	async createBotItem(botId: string, body: CreateBotItemRequest): Promise<BotItemDetail> {
		return (await this.send<{ item: BotItemDetail }>(`bots/${encodeURIComponent(botId)}/items`, "POST", body)).item;
	}

	/** Updates named fields of a Bot item (`PATCH /api/v1/bots/:id/items/:no`). */
	async updateBotItem(botId: string, no: number, body: UpdateBotItemRequest): Promise<BotItemDetail> {
		return (await this.send<{ item: BotItemDetail }>(`bots/${encodeURIComponent(botId)}/items/${no}`, "PATCH", body)).item;
	}

	/** Deletes a Bot item (`DELETE /api/v1/bots/:id/items/:no`). */
	deleteBotItem(botId: string, no: number): Promise<{ ok: true; deleted: true }> {
		return this.send(`bots/${encodeURIComponent(botId)}/items/${no}`, "DELETE");
	}
}

export const ApiContext = createContext<PikaApi | null>(null);

export function useApi(): PikaApi {
	const api = useContext(ApiContext);
	if (!api) throw new Error("useApi needs an ApiContext provider");
	return api;
}
