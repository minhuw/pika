import type {
	AgentThinkingLevel,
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
	AdoptDeviceResult,
	AdoptLocalCandidate,
	AdoptLocalResult,
	AssignAgentWorkspaceResult,
	AuthMode,
	BrowserSession,
	CreateJoinTicketRequest,
	CrossProjectChild,
	Device,
	Entry,
	ExtensionUsage,
	Facets,
	Health,
	IceServersResponse,
	JoinTicketIssued,
	Me,
	MemoryBatch,
	MemoryNote,
	MemoryRevision,
	MemoryScopeSummary,
	ModelRequest,
	NodeAgentSummary,
	NodePatchResult,
	NodeSummary,
	Page,
	OnlineSession,
	Pairing,
	PairingApproval,
	PublishingConflict,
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
	constructor(
		readonly status: number,
		message: string,
		readonly body?: unknown,
		/** Seconds to wait, from a 429's `retryAfter` or its `Retry-After` header. */
		readonly retryAfter?: number,
		/** The `X-Pika-Req-Id` sent on owner API calls for Cloud trace correlation. */
		readonly reqId?: string,
	) {
		super(message);
		this.name = "ApiError";
	}
}

/** The server error code in an `ApiError`'s body (its `error` string field), if any. */
export function apiErrorCode(cause: unknown): string | undefined {
	if (!(cause instanceof ApiError) || !cause.body || typeof cause.body !== "object") return undefined;
	const error = (cause.body as { error?: unknown }).error;
	return typeof error === "string" ? error : undefined;
}

/** Candidate canonical `projectKey`s from a `409 ambiguous_project` error, if any. */
export function ambiguousProjectCandidates(cause: unknown): string[] | undefined {
	if (!(cause instanceof ApiError) || cause.status !== 409 || apiErrorCode(cause) !== "ambiguous_project") return undefined;
	const raw = (cause.body as { candidates?: unknown }).candidates;
	if (!Array.isArray(raw)) return undefined;
	const list = raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
	return list.length > 0 ? list : undefined;
}

/** The server's auth mode; servers older than 0.2 report only whether a password is required. */
export function authModeOf(me: Me | undefined): AuthMode | undefined {
	if (!me) return undefined;
	return me.authMode ?? (me.passwordRequired ? "password" : "none");
}

function retryAfterOf(body: unknown, header: string | null): number | undefined {
	const fromBody = body && typeof body === "object" && "retryAfter" in body ? (body as { retryAfter: unknown }).retryAfter : undefined;
	const value = Number(fromBody ?? header ?? Number.NaN);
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
	projectKey?: string;
	sessionCount: number;
	hiddenCount?: number;
	published: boolean;
}

export interface PublishingSettings {
	/** `hiddenCount` counts the sessions hidden from the public view; missing from servers before deletion and hiding. */
	projects: PublishingProjectEntry[];
	/** RFC-008: legacy short-name publishing entries paused fail-closed on ambiguous migration. */
	conflicts?: PublishingConflict[];
}

export interface MagpieNodeSyncView {
	nodeId: string;
	name: string;
	online: boolean;
	overrideBaseUrl: string | null;
	syncedRevision: number | null;
	syncedAt: number | null;
	modelCount: number | null;
	effectiveBaseUrl: string | null;
	error: string | null;
}

export interface MagpieSettingsResponse {
	vaultConfigured: boolean;
	configured: boolean;
	revision: number;
	baseUrl: string | null;
	hasApiKey: boolean;
	keyHint: string | null;
	nodeOverrides: Record<string, { baseUrl: string }>;
	updatedAt: number | null;
	nodes: MagpieNodeSyncView[];
}

export interface PutMagpieSettingsRequest {
	baseUrl?: string;
	apiKey?: string;
	clearApiKey?: boolean;
	nodeOverrides?: Record<string, { baseUrl: string | null }>;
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

export interface BotDetailResponse {
	bot: BotRecord;
	automations: BotAutomation[];
	webhooks: BotWebhookRecord[];
	runs: BotRunRecord[];
	needs: BotNeedRecord[];
}

export interface CreateBotRequest {
	name: string;
	slug?: string;
	description?: string;
	avatar?: string;
	hostNodeId?: string | null;
	soulMd?: string;
	memoryMd?: string;
	permissionMode?: BotPermissionMode;
	defaultModel?: string | null;
	defaultThinking?: AgentThinkingLevel | null;
	defaultCwd?: string | null;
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
	permissionMode?: BotPermissionMode;
	defaultModel?: string | null;
	defaultThinking?: AgentThinkingLevel | null;
	defaultCwd?: string | null;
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

export interface CreateBotAutomationRequest {
	name: string;
	prompt: string;
	triggerKind: BotTriggerKind;
	scheduleSpec?: string;
	timezone?: string;
	eventFilter?: BotEventFilter;
	permissionMode?: BotPermissionMode | null;
	cwd?: string | null;
	enabled?: boolean;
	missedRunGraceMin?: number;
	maxTurns?: number;
}

export interface UpdateBotAutomationRequest {
	name?: string;
	prompt?: string;
	triggerKind?: BotTriggerKind;
	scheduleSpec?: string;
	timezone?: string;
	eventFilter?: BotEventFilter;
	permissionMode?: BotPermissionMode | null;
	cwd?: string | null;
	enabled?: boolean;
	missedRunGraceMin?: number;
	maxTurns?: number;
}

export interface CreateBotWebhookRequest {
	name: string;
	provider?: BotWebhookProvider;
	automationId?: string | null;
	eventFilter?: BotEventFilter;
	enabled?: boolean;
}

export interface UpdateBotWebhookRequest {
	name?: string;
	provider?: BotWebhookProvider;
	automationId?: string | null;
	eventFilter?: BotEventFilter;
	enabled?: boolean;
}

export interface BotWebhookSecretResponse {
	webhook: BotWebhookRecord;
	secret: string;
}

export interface ResolveBotNeedRequest {
	status: BotNeedResolutionStatus;
	resolution?: string;
}

function unwrapSingle<T>(raw: unknown, key: string): T {
	if (raw && typeof raw === "object" && key in raw) {
		const inner = (raw as Record<string, unknown>)[key];
		if (inner && typeof inner === "object") return inner as T;
	}
	return raw as T;
}

function unwrapWebhookSecret(raw: unknown): BotWebhookSecretResponse {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	if (rec.webhook && typeof rec.webhook === "object") {
		return {
			webhook: rec.webhook as BotWebhookRecord,
			secret: typeof rec.secret === "string" ? rec.secret : "",
		};
	}
	const { secret, ...rest } = rec;
	return {
		webhook: rest as unknown as BotWebhookRecord,
		secret: typeof secret === "string" ? secret : "",
	};
}

function unwrapMemoryUndo(raw: unknown): BotMemoryUndoResponse {
	const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	if (rec.bot && typeof rec.bot === "object") {
		const bot = rec.bot as BotRecord;
		return {
			bot,
			memoryMd: typeof rec.memoryMd === "string" ? rec.memoryMd : (bot.memoryMd ?? ""),
			hasUndo: typeof rec.hasUndo === "boolean" ? rec.hasUndo : Boolean(bot.hasUndo),
		};
	}
	if (typeof rec.id === "string" && typeof rec.slug === "string") {
		const bot = rec as unknown as BotRecord;
		return {
			bot,
			memoryMd: bot.memoryMd ?? "",
			hasUndo: Boolean(bot.hasUndo),
		};
	}
	return {
		memoryMd: typeof rec.memoryMd === "string" ? rec.memoryMd : "",
		hasUndo: Boolean(rec.hasUndo),
	};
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
		return this.fullUrl(withBase(this.base, `${this.publicView ? "api/public/v1" : "api/v1"}/${path.replace(/^\/+/, "")}`) + query(params));
	}

	private request<T>(path: string, params: Params = {}, init?: RequestInit): Promise<T> {
		return this.fetchJson(this.url(path, params), path, init);
	}

	private async fetchJson<T>(url: string, path: string, init?: RequestInit): Promise<T> {
		const desktop = this.desktopMode || (typeof window !== "undefined" && Boolean(window.electronAPI));
		const reqId = !this.publicView && path !== "health" ? generatePikaReqId() : undefined;
		const headers: Record<string, string> = {
			Accept: "application/json",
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
			const detail =
				body && typeof body === "object" && "error" in body ? String((body as { error: unknown }).error) : response.statusText;
			if (response.status === 401 && path !== "login") for (const listener of this.unauthorizedListeners) listener();
			const retryAfter = response.status === 429 ? retryAfterOf(body, response.headers.get("Retry-After")) : undefined;
			throw new ApiError(response.status, detail || `HTTP ${response.status}`, body, retryAfter, reqId);
		}
		const text = await response.text();
		return (text ? JSON.parse(text) : undefined) as T;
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

	/** RFC-006 owner-only infrastructure telemetry (`GET /api/v1/telemetry?days=7|30|90`). */
	telemetry(days: 7 | 30 | 90 = 7): Promise<TelemetryReport> {
		return this.request("telemetry", { days });
	}

	/** RFC-004 unified v2 nodes list (`GET /api/v1/nodes`). */
	listNodes(): Promise<{ items: NodeSummary[] }> {
		return this.request("nodes");
	}

	/** RFC-004 update a node's display name and/or `readAccess` (`PATCH /api/v1/nodes/:id`). */
	patchNode(id: string, body: { name?: string; readAccess?: boolean }): Promise<NodePatchResult> {
		return this.send(`nodes/${encodeURIComponent(id)}`, "PATCH", body);
	}

	/** RFC-004 revoke and delete a node (`DELETE /api/v1/nodes/:id`). */
	deleteNode(id: string): Promise<void> {
		return this.send(`nodes/${encodeURIComponent(id)}`, "DELETE");
	}

	/** RFC-004 mint a cookie-authenticated single-use `pkt_` join ticket (`POST /api/v1/nodes/join-tickets`). */
	createJoinTicket(body: CreateJoinTicketRequest = {}): Promise<JoinTicketIssued> {
		return this.send("nodes/join-tickets", "POST", body);
	}

	/** RFC-004 adopt a migrated `v26` legacy device ID onto a `v2` node (`POST /api/v1/nodes/:id/adopt-device`). */
	adoptDevice(nodeId: string, legacyDeviceId: string): Promise<AdoptDeviceResult> {
		return this.send(`nodes/${encodeURIComponent(nodeId)}/adopt-device`, "POST", { legacyDeviceId });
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

	setPublished(project: string, published: boolean, projectKey?: string): Promise<PublishingSettings> {
		return this.send("settings/publishing", "PATCH", projectKey ? { projectKey, published } : { project, published });
	}

	/** RFC-008: lists paused ambiguous legacy published project conflicts (`GET /api/v1/settings/publishing/conflicts`). */
	publishingConflicts(): Promise<{ conflicts: PublishingConflict[] }> {
		return this.request("settings/publishing/conflicts");
	}

	/** RFC-008: resolves a legacy publishing conflict by selecting canonical `projectKeys` (`POST /api/v1/settings/publishing/conflicts/:legacyName/resolve`). */
	resolvePublishingConflict(legacyName: string, projectKeys: string[]): Promise<PublishingSettings> {
		return this.send(`settings/publishing/conflicts/${encodeURIComponent(legacyName)}/resolve`, "POST", { projectKeys });
	}

	/** RFC-008: dismisses a legacy publishing conflict while keeping all candidates private (`DELETE /api/v1/settings/publishing/conflicts/:legacyName`). */
	dismissPublishingConflict(legacyName: string): Promise<PublishingSettings> {
		return this.send(`settings/publishing/conflicts/${encodeURIComponent(legacyName)}`, "DELETE");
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

	/** Counts what deleting the project would delete (by legacy name). */
	projectDeletion(project: string): Promise<Deletion> {
		return this.request(`projects/${encodeURIComponent(project)}/deletion`);
	}

	/** RFC-008: counts what deleting a canonical `projectKey` would delete, including `crossProjectChildren` (`GET /api/v1/projects/deletion?projectKey=...`). */
	projectDeletionByKey(projectKey: string): Promise<Deletion> {
		return this.request("projects/deletion", { projectKey });
	}

	/** Deletes the project's sessions, their descendants, and its Herder runs, and unpublishes it (by legacy name). */
	deleteProject(project: string): Promise<Deletion> {
		return this.send(`projects/${encodeURIComponent(project)}`, "DELETE");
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

	entries(id: string, range: { from?: number; to?: number; limit?: number }): Promise<{ items: Entry[] }> {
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

	modelRequest(id: string): Promise<ModelRequest> {
		return this.request(`requests/${encodeURIComponent(id)}`);
	}

	herderRuns(cursor?: string, limit?: number): Promise<Page<RunSummary>> {
		return this.request("herder/runs", { cursor, limit });
	}

	herderRun(id: string): Promise<RunDetail> {
		return this.request(`herder/runs/${encodeURIComponent(id)}`);
	}

	/** Every memory scope, user scope first; owner only. */
	memoryScopes(): Promise<{ scopes: MemoryScopeSummary[] }> {
		return this.request("memory");
	}

	/** The scope's live notes in index order; owner only. */
	memoryNotes(scope: string): Promise<{ notes: MemoryNote[] }> {
		return this.request("memory/notes", { scope });
	}

	/** The note's saves, forgets, and reverts, oldest first; owner only. */
	memoryRevisions(id: string): Promise<{ revisions: MemoryRevision[] }> {
		return this.request(`memory/notes/${encodeURIComponent(id)}/revisions`);
	}

	/** The scope's dream batches, newest first; owner only. */
	memoryBatches(scope: string): Promise<{ batches: MemoryBatch[] }> {
		return this.request("memory/batches", { scope });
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

	devices(): Promise<{ items: Device[] }> {
		return this.request("devices");
	}

	/** Revokes a device's token, by id. */
	revokeDevice(id: string): Promise<void> {
		return this.send(`devices/${encodeURIComponent(id)}`, "DELETE");
	}

	renameDevice(id: string, name: string): Promise<{ id: string; name: string }> {
		return this.send(`devices/${encodeURIComponent(id)}`, "PATCH", { name });
	}

	/** Grants or withdraws the device's agents' read access to every trajectory. */
	setDeviceReadAccess(id: string, readAccess: boolean): Promise<{ id: string; name: string; readAccess: boolean }> {
		return this.send(`devices/${encodeURIComponent(id)}`, "PATCH", { readAccess });
	}

	pairings(): Promise<{ items: Pairing[] }> {
		return this.request("pairings");
	}

	/**
	 * Approves a pending pairing. `continues` is the id of the existing device the machine continues (its current token
	 * stops working), or `null` for a new device.
	 */
	approvePairing(code: string, body: { name: string; continues: string | null }): Promise<PairingApproval> {
		return this.send(`pairings/${encodeURIComponent(code)}/approve`, "POST", body);
	}

	denyPairing(code: string): Promise<void> {
		return this.send(`pairings/${encodeURIComponent(code)}/deny`, "POST");
	}

	relaySessions(): Promise<{ items: OnlineSession[] }> {
		return this.request("relay/sessions");
	}

	/** The relay's recent messages, newest first; the server keeps at most 500. */
	relayEvents(limit?: number): Promise<{ items: RelayEvent[] }> {
		return this.request("relay/events", { limit });
	}

	/** Sends a message from the user to a session or a chatroom; a refusal is an `ApiError` whose message is the reason. */
	sendRelayMessage(body: { to?: string; room?: string; mentions?: string[]; text: string; urgent: boolean; replyTo?: string }): Promise<RelaySendResult> {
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
	agents(params?: { kind?: SessionKind | "all"; workspaceId?: string; nodeId?: string; includeArchived?: boolean }): Promise<{ items: NodeAgentSummary[] }> {
		return this.request("agents", {
			...(params?.kind ? { kind: params.kind } : {}),
			...(params?.workspaceId ? { workspaceId: params.workspaceId } : {}),
			...(params?.nodeId ? { nodeId: params.nodeId } : {}),
			...(params?.includeArchived ? { includeArchived: true } : {}),
		});
	}

	relayRoom(name: string, limit?: number, after?: number): Promise<RelayRoomDetail> {
		return this.request(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}`, { limit, after });
	}

	relayRoomBoards(name: string): Promise<RelayRoomBoards> {
		return this.request(`relay/rooms/${encodeURIComponent(name.replace(/^#/, ""))}/boards`);
	}

	saveRelayRoom(body: { name: string; topic?: string | null; members?: string[] }): Promise<RelayRoomDetail> {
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

	// --- Pika Bots (`docs/specs/BOTS.md` §5.1) ---------------------------------------------------------------

	/** Lists all Bots with open needs, automation, and webhook counts (`GET /api/v1/bots`). */
	async bots(): Promise<{ bots: BotRecord[] }> {
		const res = await this.request<{ bots?: BotRecord[]; items?: BotRecord[] }>("bots");
		return { bots: Array.isArray(res?.bots) ? res.bots : Array.isArray(res?.items) ? res.items : [] };
	}

	/** Fetches full Bot details including automations, webhooks, recent runs, and needs (`GET /api/v1/bots/:id`). */
	async bot(id: string): Promise<BotDetailResponse> {
		const res = await this.request<Partial<BotDetailResponse>>(`bots/${encodeURIComponent(id)}`);
		return {
			bot: res.bot!,
			automations: Array.isArray(res.automations) ? res.automations : [],
			webhooks: Array.isArray(res.webhooks) ? res.webhooks : [],
			runs: Array.isArray(res.runs) ? res.runs : [],
			needs: Array.isArray(res.needs) ? res.needs : [],
		};
	}

	/** Creates a new Bot (`POST /api/v1/bots`). */
	async createBot(body: CreateBotRequest): Promise<BotRecord> {
		const res = await this.send<unknown>("bots", "POST", body);
		return unwrapSingle<BotRecord>(res, "bot");
	}

	/** Updates mutable Bot fields (`PATCH /api/v1/bots/:id`). */
	async updateBot(id: string, body: UpdateBotRequest): Promise<BotRecord> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(id)}`, "PATCH", body);
		return unwrapSingle<BotRecord>(res, "bot");
	}

	/** Deletes a Bot and cascades its automations, webhooks, deliveries, runs, and needs (`DELETE /api/v1/bots/:id`). */
	deleteBot(id: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(id)}`, "DELETE");
	}

	/** Explicitly reassigns a Bot to another host machine (`POST /api/v1/bots/:id/move`). */
	async moveBot(id: string, hostNodeId: string | null): Promise<BotRecord> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(id)}/move`, "POST", { hostNodeId });
		return unwrapSingle<BotRecord>(res, "bot");
	}

	/** Restores the previous `MEMORY.md` undo snapshot (`POST /api/v1/bots/:id/memory/undo`). */
	async undoBotMemory(id: string): Promise<BotMemoryUndoResponse> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(id)}/memory/undo`, "POST");
		return unwrapMemoryUndo(res);
	}

	/** Creates a scheduled/triggered Bot automation (`POST /api/v1/bots/:id/automations`). */
	async createBotAutomation(botId: string, body: CreateBotAutomationRequest): Promise<BotAutomation> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/automations`, "POST", body);
		return unwrapSingle<BotAutomation>(res, "automation");
	}

	/** Updates a Bot automation (`PATCH /api/v1/bots/:id/automations/:autoId`). */
	async updateBotAutomation(botId: string, autoId: string, body: UpdateBotAutomationRequest): Promise<BotAutomation> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/automations/${encodeURIComponent(autoId)}`, "PATCH", body);
		return unwrapSingle<BotAutomation>(res, "automation");
	}

	/** Deletes a Bot automation (`DELETE /api/v1/bots/:id/automations/:autoId`). */
	deleteBotAutomation(botId: string, autoId: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(botId)}/automations/${encodeURIComponent(autoId)}`, "DELETE");
	}

	/** Creates a signed webhook returning the raw HMAC signing secret once (`POST /api/v1/bots/:id/webhooks`). */
	async createBotWebhook(botId: string, body: CreateBotWebhookRequest): Promise<BotWebhookSecretResponse> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/webhooks`, "POST", body);
		return unwrapWebhookSecret(res);
	}

	/** Updates a Bot webhook (`PATCH /api/v1/bots/:id/webhooks/:hookId`). */
	async updateBotWebhook(botId: string, hookId: string, body: UpdateBotWebhookRequest): Promise<BotWebhookRecord> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}`, "PATCH", body);
		return unwrapSingle<BotWebhookRecord>(res, "webhook");
	}

	/** Deletes a Bot webhook (`DELETE /api/v1/bots/:id/webhooks/:hookId`). */
	deleteBotWebhook(botId: string, hookId: string): Promise<void> {
		return this.send(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}`, "DELETE");
	}

	/** Rotates a webhook's signing secret, returning the new raw secret once (`POST /api/v1/bots/:id/webhooks/:hookId/rotate`). */
	async rotateBotWebhook(botId: string, hookId: string): Promise<BotWebhookSecretResponse> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}/rotate`, "POST");
		return unwrapWebhookSecret(res);
	}

	/** Lists recent deliveries for a Bot webhook (`GET /api/v1/bots/:id/webhooks/:hookId/deliveries`). */
	async botWebhookDeliveries(botId: string, hookId: string): Promise<{ deliveries: BotWebhookDeliveryRecord[] }> {
		const res = await this.request<{ deliveries?: BotWebhookDeliveryRecord[]; items?: BotWebhookDeliveryRecord[] }>(
			`bots/${encodeURIComponent(botId)}/webhooks/${encodeURIComponent(hookId)}/deliveries`,
		);
		return { deliveries: Array.isArray(res?.deliveries) ? res.deliveries : Array.isArray(res?.items) ? res.items : [] };
	}

	/** Lists recent runs for a Bot (`GET /api/v1/bots/:id/runs`). */
	async botRuns(botId: string): Promise<{ runs: BotRunRecord[] }> {
		const res = await this.request<{ runs?: BotRunRecord[]; items?: BotRunRecord[] }>(`bots/${encodeURIComponent(botId)}/runs`);
		return { runs: Array.isArray(res?.runs) ? res.runs : Array.isArray(res?.items) ? res.items : [] };
	}

	/** Lists `Needs you` items for a Bot (`GET /api/v1/bots/:id/needs`). */
	async botNeeds(botId: string, status?: BotNeedStatus): Promise<{ needs: BotNeedRecord[] }> {
		const res = await this.request<{ needs?: BotNeedRecord[]; items?: BotNeedRecord[] }>(
			`bots/${encodeURIComponent(botId)}/needs`,
			status ? { status } : {},
		);
		return { needs: Array.isArray(res?.needs) ? res.needs : Array.isArray(res?.items) ? res.items : [] };
	}

	/** Resolves or dismisses a Bot `Needs you` item (`POST /api/v1/bots/:id/needs/:needId/resolve`). */
	async resolveBotNeed(botId: string, needId: string, body: ResolveBotNeedRequest): Promise<BotNeedRecord> {
		const res = await this.send<unknown>(`bots/${encodeURIComponent(botId)}/needs/${encodeURIComponent(needId)}/resolve`, "POST", body);
		return unwrapSingle<BotNeedRecord>(res, "need");
	}
}

export const ApiContext = createContext<PikaApi | null>(null);

export function useApi(): PikaApi {
	const api = useContext(ApiContext);
	if (!api) throw new Error("useApi needs an ApiContext provider");
	return api;
}
