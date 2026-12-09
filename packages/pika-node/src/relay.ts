/**
 * Multiplexed Relay, catalog, workspace-sync, and Swarm Board controller over the single
 * `/api/node/ws` daemon WebSocket (Wave 2 — shares `Link`'s transport, zero second WebSockets):
 * - `64 KiB`-batched `agent.sync` & `session.upsert` (up to `512` catalog sessions), `session.remove`,
 *   `send`, `deliver`/`message`, `ack`, `board_update`, `room.join`/`room.leave`, `workspace.sync`.
 * - Wakes hibernated sessions on BOTH 1:1 `toSessionId` messages and room `@mentions`.
 * - Persists `(sessionId, messageId)` in `$PIKA_NODE_HOME/run/relay-dedupe.json` and sends `ack` ONLY AFTER
 *   durable receipt commit (restart-safe: neither drops nor double-runs turns).
 * - Publishes Swarm Board snapshots (`board_update`) directly from daemon-observed `orchestration_state`
 *   events with per-session coalescing (~1 s) and immediate flush on hibernate/shutdown.
 * - Unsubscribes room wakeups on `agent.archive({ archived: true })` unless `pinned === true`.
 */
import { existsSync, readFileSync } from "node:fs";
import type { DaemonAgentHttpResponse } from "@pika/agent-modules/host-context";
import {
	LIMITS,
	utf8Length,
	type AgentKind,
	type NodeWelcome,
	type OrchestrationBoardCard,
} from "@pika/protocol/protocol";
import type { CatalogAgentRecord, RelayWorkerBridge, WorkspaceAssignmentUpdate } from "./agent.ts";
import { writeAtomic, type Paths } from "./paths.ts";
import type { ServerConfig } from "./store.ts";

export const MAX_RELAY_UPSERT_BATCH_BYTES = 64 * 1024;
export const MAX_RELAY_DEDUPE_ENTRIES = 10_000;
export const BOARD_UPDATE_THROTTLE_MS = 1_000;
const MANAGED_ROOM_RE = /^#?(?:ws|proj)-/i;
const TERMINAL_WS_CODES = new Set([4401, 4403, 4410]);

export interface RelayCatalogEntry {
	sessionId: string;
	name?: string;
	cwd: string;
	archived: boolean;
	pinned: boolean;
	subscribeRoomWakeups: boolean;
	rooms?: string[];
}

export interface RelayAgentSyncEntry {
	agentId: string;
	currentSessionId: string;
	sessionIds: string[];
	kind: AgentKind;
	name?: string;
	projectKey?: string;
	projectName?: string;
	projectRoot?: string;
	cwd?: string;
	archived: boolean;
	updatedAt: number;
}

export interface RelayIncomingMessage {
	type: "message";
	toSessionId: string;
	messageId: string;
	fromSessionId?: string;
	room?: string;
	mention?: boolean;
	text?: string;
	payload?: Record<string, unknown>;
}

export interface RelayBotRoomMessage {
	room: string;
	messageId: string;
	text: string;
	fromSessionId?: string;
	fromName?: string;
	fromBotId?: string;
	toSessionId?: string;
}

export interface RelayClientOptions {
	paths: Paths;
	getServer: () => ServerConfig | undefined;
	getCatalog: () => CatalogAgentRecord[];
	/** Optional enabled Bot chatroom entries merged into `session.upsert` for `@<slug>` routing. */
	getBotCatalog?: () => RelayCatalogEntry[];
	/**
	 * Wakes a hibernated (or live) session and durably commits receipt of the incoming Relay message.
	 * MUST throw if durable receipt fails so `ack` is NOT sent and the hub retries later.
	 */
	deliverMessage: (message: RelayIncomingMessage) => Promise<void>;
	/** Handles incoming chatroom messages for enabled bots subscribed to `room` (`@<slug>` mentions). */
	handleBotRoomMessage?: (message: RelayBotRoomMessage) => Promise<boolean>;
	/**
	 * Applies authoritative `workspace.sync` / `agent.sync` Workspace assignments pushed by the hub (RFC-008 §4.2).
	 */
	onWorkspaceSync?: (updates: WorkspaceAssignmentUpdate[]) => void;
	/** Underlying multiplexed `/api/node/ws` frame sender (typically `frame => link.sendRaw(frame)`). */
	sendRaw?: (frame: Record<string, unknown>) => boolean;
	/** Optional override for per-session Swarm Board publish throttle in ms (default 1000 ms). */
	boardThrottleMs?: number;
	fetchFn?: typeof fetch;
	log?: (line: string) => void;
}

interface WorkerRelayHandle {
	agentId: string;
	sessionId: string;
	sendFrame: (frame: Record<string, unknown>) => void;
	sendClose: (code?: number, reason?: string) => void;
	sendState?: (online: boolean) => void;
	sendUnsupported?: (reason: string) => void;
}

interface BoardPublishState {
	lastSentJson?: string;
	lastSentAt: number;
	pendingCards?: readonly OrchestrationBoardCard[];
	pendingJson?: string;
	timer?: ReturnType<typeof setTimeout>;
}

/** Whether `room` uses a server-managed Workspace (`ws-*`) or Project (`proj-*`) prefix (RFC-008 §4.2). */
export function isManagedRoomName(room: string): boolean {
	return MANAGED_ROOM_RE.test(room.trim());
}

/** Filters server-managed `ws-*` and `proj-*` rooms out of a client `session.upsert.rooms` list. */
export function filterUnmanagedRooms(rooms: readonly string[] | undefined): string[] | undefined {
	if (!Array.isArray(rooms)) return undefined;
	const filtered = rooms.filter((r): r is string => typeof r === "string" && r.trim().length > 0 && !isManagedRoomName(r));
	return filtered.length > 0 ? filtered : undefined;
}

/** Strips managed `ws-*` / `proj-*` rooms from outgoing `session.upsert` frames so nodes never push managed room membership. */
export function sanitizeSessionUpsertFrame(frame: Record<string, unknown>): Record<string, unknown> {
	if (frame.type !== "session.upsert" || !Array.isArray(frame.sessions)) return frame;
	const sessions = frame.sessions.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
		const rec = entry as Record<string, unknown>;
		if (!Array.isArray(rec.rooms)) return rec;
		const rooms = filterUnmanagedRooms(rec.rooms as string[]);
		const { rooms: _dropped, ...rest } = rec;
		return rooms ? { ...rest, rooms } : rest;
	});
	return { ...frame, sessions };
}

/** Converts catalog coding-Agent records to Relay `session.upsert` entries (excluding Conversations, Bots, and managed rooms). */
export function toRelayCatalogEntries(records: readonly CatalogAgentRecord[]): RelayCatalogEntry[] {
	return records
		.filter((rec) => rec.kind !== "conversation" && rec.kind !== "bot")
		.slice(0, LIMITS.maxCatalogAgents)
		.map((rec) => ({
			sessionId: rec.sessionId,
			...(rec.name ? { name: rec.name } : {}),
			cwd: rec.cwd,
			archived: rec.archived,
			pinned: rec.pinned,
			subscribeRoomWakeups: !rec.archived || rec.pinned,
		}));
}

/** Converts a catalog record to a Relay `agent.upsert` / `agent.sync` entry (RFC-008 §4.2). */
export function toRelayAgentSyncEntry(record: CatalogAgentRecord): RelayAgentSyncEntry {
	const kind: AgentKind = record.kind === "conversation" ? "conversation" : record.kind === "bot" ? "bot" : "agent";
	const seen = new Set<string>();
	const sessionIds: string[] = [];
	for (const sid of [record.rootSessionId, ...(record.sessionIds ?? []), record.sessionId]) {
		if (typeof sid === "string" && sid.length > 0 && !seen.has(sid)) {
			seen.add(sid);
			sessionIds.push(sid);
		}
	}
	return {
		agentId: record.agentId,
		currentSessionId: record.sessionId,
		sessionIds,
		kind,
		...(record.name ? { name: record.name } : {}),
		...(kind === "agent" && record.projectKey ? { projectKey: record.projectKey } : {}),
		...(kind === "agent" && record.projectName ? { projectName: record.projectName } : {}),
		...(kind === "agent" && record.projectRoot ? { projectRoot: record.projectRoot } : {}),
		...(kind === "agent" && record.cwd ? { cwd: record.cwd } : {}),
		archived: record.archived,
		updatedAt: record.updatedAt,
	};
}

function batchItemsByUtf8Bytes<T>(
	items: readonly T[],
	emptyFrameJson: string,
	maxBatchBytes: number,
	emitEmptyWhenNoItems: boolean,
): T[][] {
	const capped = items.slice(0, LIMITS.maxCatalogAgents);
	if (capped.length === 0) return emitEmptyWhenNoItems ? [[]] : [];
	const batches: T[][] = [];
	const overhead = utf8Length(emptyFrameJson);
	let current: T[] = [];
	let currentBytes = overhead;
	for (const item of capped) {
		const rawBytes = utf8Length(JSON.stringify(item));
		if (current.length > 0 && currentBytes + rawBytes + 1 > maxBatchBytes) {
			batches.push(current);
			current = [];
			currentBytes = overhead;
		}
		current.push(item);
		currentBytes += rawBytes + (current.length > 1 ? 1 : 0);
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

/** Splits root-agent sync entries into `agent.sync` JSON frames each strictly `<= 64 KiB` UTF-8. */
export function batchAgentSync(
	agents: readonly RelayAgentSyncEntry[],
	maxBatchBytes = MAX_RELAY_UPSERT_BATCH_BYTES,
): Array<{ type: "agent.sync"; agents: RelayAgentSyncEntry[] }> {
	return batchItemsByUtf8Bytes(agents, '{"type":"agent.sync","agents":[]}', maxBatchBytes, true).map((batch) => ({
		type: "agent.sync",
		agents: batch,
	}));
}

/** Extracts deduplicated authoritative Workspace assignment updates from server `workspace.sync` / `agent.sync.ok` frames. */
export function parseWorkspaceSyncUpdates(frame: Record<string, unknown>): WorkspaceAssignmentUpdate[] {
	const byAgent = new Map<string, WorkspaceAssignmentUpdate>();
	const parseRecord = (rec: Record<string, unknown>) => {
		if (typeof rec.agentId === "string" && rec.agentId.length > 0 && (typeof rec.workspaceId === "string" || rec.workspaceId === null)) {
			const rooms = Array.isArray(rec.rooms) ? rec.rooms.filter((r): r is string => typeof r === "string") : undefined;
			byAgent.set(rec.agentId, { agentId: rec.agentId, workspaceId: rec.workspaceId, ...(rooms ? { rooms } : {}) });
		}
	};
	parseRecord(frame);
	const list = Array.isArray(frame.assignments)
		? frame.assignments
		: Array.isArray(frame.updates)
			? frame.updates
			: undefined;
	if (list) {
		for (const item of list) {
			if (item && typeof item === "object" && !Array.isArray(item)) parseRecord(item as Record<string, unknown>);
		}
	}
	return [...byAgent.values()];
}

/**
 * Splits up to `512` catalog sessions into `session.upsert` JSON frames each strictly `<= 64 KiB` UTF-8.
 */
export function batchSessionUpserts(
	sessions: readonly RelayCatalogEntry[],
	maxBatchBytes = MAX_RELAY_UPSERT_BATCH_BYTES,
): Array<{ type: "session.upsert"; sessions: RelayCatalogEntry[] }> {
	return batchItemsByUtf8Bytes(sessions, '{"type":"session.upsert","sessions":[]}', maxBatchBytes, false).map((batch) => ({
		type: "session.upsert",
		sessions: batch,
	}));
}

/** Bounded persistent `(sessionId, messageId)` dedupe log (`$PIKA_NODE_HOME/run/relay-dedupe.json`). */
export class RelayDedupeLog {
	#path: string;
	#maxEntries: number;
	#entries = new Map<string, number>();

	constructor(path: string, maxEntries = MAX_RELAY_DEDUPE_ENTRIES) {
		this.#path = path;
		this.#maxEntries = maxEntries;
		this.#load();
	}

	static key(sessionId: string, messageId: string): string {
		return `${sessionId}\0${messageId}`;
	}

	#load(): void {
		if (!existsSync(this.#path)) return;
		try {
			const raw = JSON.parse(readFileSync(this.#path, "utf8")) as { version?: number; entries?: [string, number][] };
			if (raw?.version !== 1 || !Array.isArray(raw.entries)) return;
			for (const pair of raw.entries) {
				if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "number") {
					this.#entries.set(pair[0], pair[1]);
				}
			}
		} catch {
			// Corrupt or empty dedupe log starts fresh.
		}
	}

	has(sessionId: string, messageId: string): boolean {
		return this.#entries.has(RelayDedupeLog.key(sessionId, messageId));
	}

	commit(sessionId: string, messageId: string, now = Date.now()): void {
		const k = RelayDedupeLog.key(sessionId, messageId);
		this.#entries.delete(k);
		this.#entries.set(k, now);
		while (this.#entries.size > this.#maxEntries) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
		writeAtomic(this.#path, `${JSON.stringify({ version: 1, entries: [...this.#entries.entries()] })}\n`, 0o600);
	}

	get size(): number {
		return this.#entries.size;
	}
}

export class RelayV2Client {
	#options: RelayClientOptions;
	#log: (line: string) => void;
	#fetch: typeof fetch;
	#dedupe: RelayDedupeLog;
	#sendRawFn: ((frame: Record<string, unknown>) => boolean) | undefined;
	#welcome: NodeWelcome | undefined;
	#handles = new Map<string, WorkerRelayHandle>();
	#inFlightDeliveries = new Set<string>();
	#boards = new Map<string, BoardPublishState>();
	#boardThrottleMs: number;
	online = false;

	constructor(options: RelayClientOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
		this.#fetch = options.fetchFn ?? fetch;
		this.#sendRawFn = options.sendRaw;
		this.#boardThrottleMs = options.boardThrottleMs ?? BOARD_UPDATE_THROTTLE_MS;
		this.#dedupe = new RelayDedupeLog(options.paths.relayDedupe);
	}

	get dedupe(): RelayDedupeLog {
		return this.#dedupe;
	}

	/** Binds the underlying single `/api/node/ws` transport sender (`Link.sendRaw`). */
	attachTransport(sendRaw: (frame: Record<string, unknown>) => boolean): void {
		this.#sendRawFn = sendRaw;
	}

	#workerWelcomeFrame(sessionId: string): Record<string, unknown> {
		return {
			type: "welcome",
			sessionId,
			device: this.#welcome?.node ?? "pika-node",
			...(this.#welcome?.nodeName ? { deviceName: this.#welcome.nodeName } : {}),
			serverVersion: this.#welcome?.serverVersion ?? "",
			limits: {
				ttlSeconds: 300,
				heartbeatSeconds: this.#welcome?.limits.heartbeatSeconds ?? 20,
				maxTextBytes: 32 * 1024,
			},
			relayVersion: "2",
		};
	}

	/** Invoked by `Link` as soon as `WS /api/node/ws` completes `hello` -> `welcome`. */
	onTransportOpen(welcome?: NodeWelcome): void {
		this.#welcome = welcome;
		this.online = true;
		this.syncAgents();
		this.syncCatalog();
		for (const h of this.#handles.values()) {
			h.sendFrame(this.#workerWelcomeFrame(h.sessionId));
		}
		// Flush any board snapshots queued while offline.
		for (const [sessionId, state] of this.#boards.entries()) {
			if (state.pendingCards) {
				this.#emitBoardNow(sessionId, state, state.pendingCards, state.pendingJson);
			}
		}
	}

	/** Invoked by `Link` when the single `/api/node/ws` connection closes. */
	onTransportClose(code?: number, reason?: string): void {
		this.online = false;
		this.#welcome = undefined;
		const terminal = typeof code === "number" && TERMINAL_WS_CODES.has(code);
		for (const h of this.#handles.values()) {
			if (terminal || !h.sendState) {
				h.sendClose(code, reason);
			} else {
				h.sendState(false);
			}
		}
	}

	/** Bridge wired into `AgentManager` so `agent-host` workers delegate `relay_*` & boards over IPC with 0 direct sockets. */
	createWorkerBridge(): RelayWorkerBridge {
		return {
			onConnect: (agentId, sessionId, handleId, _hello, sendFrame, sendClose, sendState, sendUnsupported) => {
				this.#handles.set(handleId, {
					agentId,
					sessionId,
					sendFrame,
					sendClose,
					...(sendState ? { sendState } : {}),
					...(sendUnsupported ? { sendUnsupported } : {}),
				});
				if (this.online) {
					sendFrame(this.#workerWelcomeFrame(sessionId));
				} else {
					sendState?.(false);
				}
			},
			onSend: (handleId, frame) => {
				const handle = this.#handles.get(handleId);
				if (!handle) return;
				const safe = sanitizeSessionUpsertFrame(frame);
				this.sendRaw({ ...safe, fromSessionId: safe.fromSessionId ?? handle.sessionId });
			},
			onDisconnect: (handleId) => {
				this.#handles.delete(handleId);
			},
			onHttp: async (options): Promise<DaemonAgentHttpResponse> => {
				const server = this.#options.getServer();
				if (!server?.url || !server.credential) {
					return { ok: false, status: 0, error: "relay server not configured", errorKind: "network" };
				}
				const RELAY_HTTP_PREFIX = "/api/node/relay/";
				const path = typeof options.path === "string" ? options.path : "";
				if (
					!path.startsWith(RELAY_HTTP_PREFIX) ||
					path.includes("..") ||
					/%2e/i.test(path) ||
					path.includes("\\") ||
					path.includes("//") ||
					/[\u0000-\u001f\u007f]/.test(path)
				) {
					return { ok: false, status: 400, error: "invalid relay HTTP path", code: "invalid", errorKind: "http" };
				}
				let baseUrl: URL;
				let targetUrl: URL;
				try {
					baseUrl = new URL(server.url);
					const basePath = baseUrl.pathname.replace(/\/+$/, "");
					targetUrl = new URL(`${baseUrl.origin}${basePath}${path}`);
				} catch {
					return { ok: false, status: 400, error: "invalid relay HTTP URL", code: "invalid", errorKind: "http" };
				}
				const expectedPrefix = `${baseUrl.pathname.replace(/\/+$/, "")}${RELAY_HTTP_PREFIX}`;
				if (
					targetUrl.origin !== baseUrl.origin ||
					!targetUrl.pathname.startsWith(expectedPrefix) ||
					targetUrl.pathname.includes("..")
				) {
					return { ok: false, status: 400, error: "invalid relay HTTP path", code: "invalid", errorKind: "http" };
				}
				const method = typeof options.method === "string" ? options.method.toUpperCase() : "GET";
				const timeoutMs =
					typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
						? options.timeoutMs
						: 15_000;
				const headers: Record<string, string> = {
					Authorization: `Bearer ${server.credential}`,
				};
				let bodyText: string | undefined;
				if (options.body !== undefined) {
					headers["Content-Type"] = "application/json";
					bodyText = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
				}
				try {
					const resp = await this.#fetch(targetUrl.toString(), {
						method,
						headers,
						...(bodyText !== undefined ? { body: bodyText } : {}),
						redirect: "error",
						signal: AbortSignal.timeout(timeoutMs),
					});
					const text = await resp.text();
					let parsed: unknown;
					if (text.trim()) {
						try {
							parsed = JSON.parse(text) as unknown;
						} catch {
							if (resp.ok) {
								return { ok: false, status: resp.status, error: "unreadable relay JSON response", errorKind: "unreadable" };
							}
						}
					}
					if (resp.ok) {
						return { ok: true, status: resp.status, data: parsed ?? {} };
					}
					const bodyObj =
						parsed && typeof parsed === "object" && !Array.isArray(parsed)
							? (parsed as Record<string, unknown>)
							: undefined;
					const code = typeof bodyObj?.error === "string" ? bodyObj.error : undefined;
					return {
						ok: false,
						status: resp.status,
						...(code ? { code } : {}),
						...(bodyObj ? { body: bodyObj } : {}),
						error: code ?? `relay HTTP ${resp.status}`,
						errorKind: "http",
					};
				} catch (error) {
					const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
					return {
						ok: false,
						status: 0,
						error: error instanceof Error ? error.message : String(error),
						errorKind: isTimeout ? "timeout" : "network",
					};
				}
			},
			onCatalogChanged: () => this.syncCatalog(),
			onAgentUpsert: (record) => {
				this.upsertAgent(record);
			},
			onAgentRemoved: (agentId) => {
				this.sendRaw({ type: "agent.remove", agentId });
			},
			onSessionArchived: (sessionId, archived, pinned) => {
				const rec = this.#options.getCatalog().find((r) => r.sessionId === sessionId);
				if (!rec || rec.kind === "conversation") return;
				const entry: RelayCatalogEntry = {
					sessionId,
					...(rec.name ? { name: rec.name } : {}),
					cwd: rec.cwd,
					archived,
					pinned,
					subscribeRoomWakeups: !archived || pinned,
				};
				this.sendRaw({ type: "session.upsert", sessions: [entry] });
			},
			onSessionDeleted: (sessionId) => {
				this.#clearBoardSession(sessionId);
				this.sendRaw({ type: "session.remove", sessionId });
			},
			onBoardUpdate: (sessionId, cards, immediate) => {
				this.publishBoardUpdate(sessionId, cards, immediate);
			},
		};
	}

	sendRaw(frame: Record<string, unknown>): boolean {
		if (!this.#sendRawFn) return false;
		return this.#sendRawFn(frame);
	}

	/**
	 * Coalesces & publishes Swarm Board snapshots directly over `/api/node/ws` (`board_update`),
	 * eliminating worker-side HTTP PUT board uploads and `Symbol.for("pi-extensions.swarm-boards")`.
	 */
	publishBoardUpdate(sessionId: string, cards: readonly OrchestrationBoardCard[], immediate = false): void {
		if (!sessionId) return;
		const serialized = JSON.stringify(cards);
		let state = this.#boards.get(sessionId);
		if (!state) {
			state = { lastSentAt: 0 };
			this.#boards.set(sessionId, state);
		}
		if (state.lastSentJson === serialized && !state.pendingCards) return;
		if (!this.online) {
			state.pendingCards = cards;
			state.pendingJson = serialized;
			return;
		}
		const elapsed = Date.now() - state.lastSentAt;
		if (immediate || this.#boardThrottleMs <= 0 || elapsed >= this.#boardThrottleMs) {
			this.#emitBoardNow(sessionId, state, cards, serialized);
			return;
		}
		state.pendingCards = cards;
		state.pendingJson = serialized;
		if (!state.timer) {
			const delay = Math.max(10, this.#boardThrottleMs - elapsed);
			state.timer = setTimeout(() => {
				state!.timer = undefined;
				if (state!.pendingCards) {
					this.#emitBoardNow(sessionId, state!, state!.pendingCards, state!.pendingJson);
				}
			}, delay);
			state.timer.unref?.();
		}
	}

	#emitBoardNow(
		sessionId: string,
		state: BoardPublishState,
		cards: readonly OrchestrationBoardCard[],
		serialized = JSON.stringify(cards),
	): void {
		if (state.timer) {
			clearTimeout(state.timer);
			state.timer = undefined;
		}
		state.pendingCards = undefined;
		state.pendingJson = undefined;
		if (state.lastSentJson === serialized) return;
		if (this.sendRaw({ type: "board_update", sessionId, cards })) {
			state.lastSentJson = serialized;
			state.lastSentAt = Date.now();
		} else {
			state.pendingCards = cards;
			state.pendingJson = serialized;
		}
	}

	#clearBoardSession(sessionId: string): void {
		const state = this.#boards.get(sessionId);
		if (!state) return;
		if (state.timer) clearTimeout(state.timer);
		this.#boards.delete(sessionId);
	}

	/** Emits a single `agent.upsert` frame for spawn, rotation, archive/unarchive, or `projectKey` change (RFC-008 §4.2). */
	upsertAgent(record: CatalogAgentRecord): boolean {
		const entry = toRelayAgentSyncEntry(record);
		return this.sendRaw({ type: "agent.upsert", ...entry });
	}

	/** Emits full root-agent catalog `agent.sync` frame(s) on `/api/node/ws` connect/reconnect (RFC-008 §4.2). */
	syncAgents(): void {
		const entries = this.#options.getCatalog().slice(0, LIMITS.maxCatalogAgents).map(toRelayAgentSyncEntry);
		const batches = batchAgentSync(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		const pruneMissing = batches.length === 1;
		for (const batch of batches) {
			this.sendRaw(pruneMissing ? { ...batch, pruneMissing: true } : batch);
		}
	}

	/** Batches all catalog coding sessions + subscribed bots into `<= 64 KiB` `session.upsert` frames over `/api/node/ws`. */
	syncCatalog(): void {
		const entries = [...toRelayCatalogEntries(this.#options.getCatalog()), ...(this.#options.getBotCatalog?.() ?? [])];
		const batches = batchSessionUpserts(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		for (const batch of batches) {
			this.sendRaw(batch);
		}
	}

	/** Posts a chatroom reply from a bot over `/api/node/ws`. */
	sendRoomMessage(params: { fromSessionId: string; room: string; text: string; replyTo?: string }): boolean {
		return this.sendRaw({
			type: "send",
			fromSessionId: params.fromSessionId,
			room: params.room,
			text: params.text,
			...(params.replyTo ? { replyTo: params.replyTo } : {}),
		});
	}

	/** Processes one decoded Relay/catalog frame received on `/api/node/ws`. */
	async handleIncomingFrame(frame: Record<string, unknown>): Promise<void> {
		if (frame.type === "pong") return;
		if (
			frame.type === "workspace.sync" ||
			frame.type === "agent.upsert.ok" ||
			frame.type === "agent.sync.ok" ||
			frame.type === "agent.remove.ok"
		) {
			const updates = parseWorkspaceSyncUpdates(frame);
			if (updates.length > 0) {
				this.#options.onWorkspaceSync?.(updates);
			}
			return;
		}
		if (frame.type === "session.upsert.ok" || frame.type === "session.remove.ok") {
			return;
		}
		if (frame.type !== "message" && frame.type !== "deliver") {
			// Normalize `send_ack` to `sent` for worker `RelayConnection` pending map when clientId is present.
			const forwarded = frame.type === "send_ack" ? { ...frame, type: "sent" } : frame;
			const targetSession =
				typeof forwarded.toSessionId === "string"
					? forwarded.toSessionId
					: typeof forwarded.sessionId === "string"
						? forwarded.sessionId
						: undefined;
			for (const h of this.#handles.values()) {
				if (!targetSession || h.sessionId === targetSession) {
					h.sendFrame(forwarded);
				}
			}
			return;
		}

		const toSessionId =
			typeof frame.toSessionId === "string"
				? frame.toSessionId
				: typeof frame.sessionId === "string"
					? frame.sessionId
					: "";
		const messageId =
			typeof frame.messageId === "string" && frame.messageId
				? frame.messageId
				: typeof frame.id === "string" && frame.id
					? frame.id
					: "";
		const fromObj =
			frame.from && typeof frame.from === "object" && !Array.isArray(frame.from)
				? (frame.from as Record<string, unknown>)
				: undefined;
		const fromSessionId =
			typeof fromObj?.sessionId === "string"
				? fromObj.sessionId
				: typeof frame.fromSessionId === "string"
					? frame.fromSessionId
					: undefined;
		const fromName = typeof fromObj?.name === "string" ? fromObj.name : undefined;
		const fromBotId = typeof fromObj?.botId === "string" ? fromObj.botId : undefined;
		const roomName = typeof frame.room === "string" ? frame.room : "";
		const textBody = typeof frame.text === "string" ? frame.text : "";

		// Chatroom `@<slug>` bot trigger path (`docs/specs/BOTS.md` §4.4)
		if (roomName && textBody && messageId && this.#options.handleBotRoomMessage) {
			const botRoomMsg: RelayBotRoomMessage = {
				room: roomName,
				messageId,
				text: textBody,
				...(fromSessionId ? { fromSessionId } : {}),
				...(fromName ? { fromName } : {}),
				...(fromBotId ? { fromBotId } : {}),
				...(toSessionId ? { toSessionId } : {}),
			};
			if (toSessionId.startsWith("bot_")) {
				const dedupeKey = RelayDedupeLog.key(toSessionId, messageId);
				if (this.#dedupe.has(toSessionId, messageId)) {
					this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
					return;
				}
				if (this.#inFlightDeliveries.has(dedupeKey)) return;
				this.#inFlightDeliveries.add(dedupeKey);
				try {
					await this.#options.handleBotRoomMessage(botRoomMsg);
					this.#dedupe.commit(toSessionId, messageId);
					this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
				} catch (error) {
					this.#log(
						`relay bot delivery deferred for ${toSessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				} finally {
					this.#inFlightDeliveries.delete(dedupeKey);
				}
				return;
			}
			// Non-targeted room message or message addressed to another session: also evaluate bot `@<slug>` triggers safely.
			await this.#options.handleBotRoomMessage(botRoomMsg).catch((error) => {
				this.#log(
					`relay bot chatroom check failed for ${roomName}/${messageId}: ${error instanceof Error ? error.message : String(error)}`,
				);
			});
			if (!toSessionId) return;
		}

		if (!toSessionId || !messageId) return;

		const dedupeKey = RelayDedupeLog.key(toSessionId, messageId);
		if (this.#dedupe.has(toSessionId, messageId)) {
			// Already durably committed before a prior restart/reconnect: re-ACK without re-running!
			this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
			return;
		}
		if (this.#inFlightDeliveries.has(dedupeKey)) {
			return;
		}

		const isRoomWakeup = typeof frame.room === "string" && frame.room.length > 0;
		const catalogRec = this.#options.getCatalog().find((r) => r.sessionId === toSessionId);
		if (catalogRec && catalogRec.archived && !catalogRec.pinned && isRoomWakeup) {
			// Archived & unpinned sessions are unsubscribed from room wakeups.
			this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
			return;
		}

		const incoming: RelayIncomingMessage = {
			type: "message",
			toSessionId,
			messageId,
			...(fromSessionId ? { fromSessionId } : {}),
			...(typeof frame.room === "string" ? { room: frame.room } : {}),
			...(typeof frame.mention === "boolean" ? { mention: frame.mention } : {}),
			...(typeof frame.text === "string" ? { text: frame.text } : {}),
			payload: frame,
		};

		const workerFrame: Record<string, unknown> = {
			...frame,
			type: "message",
			id: messageId,
			messageId,
		};

		this.#inFlightDeliveries.add(dedupeKey);
		try {
			await this.#options.deliverMessage(incoming);
			// Forward to live worker handle if connected
			for (const h of this.#handles.values()) {
				if (h.sessionId === toSessionId) h.sendFrame(workerFrame);
			}
			// Persist dedupe entry BEFORE sending `ack` (RFC-004 §3.2.4 restart-safe ordering)
			this.#dedupe.commit(toSessionId, messageId);
			this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
		} catch (error) {
			// Do NOT send `ack` when durable receipt fails so the hub holds it in `relay_mailbox`.
			this.#log(`relay delivery deferred for ${toSessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.#inFlightDeliveries.delete(dedupeKey);
		}
	}

	stop(): void {
		for (const [sessionId, state] of this.#boards.entries()) {
			if (state.timer) {
				clearTimeout(state.timer);
				state.timer = undefined;
			}
			if (this.online && state.pendingCards) {
				this.#emitBoardNow(sessionId, state, state.pendingCards, state.pendingJson);
			}
		}
		this.#boards.clear();
		this.online = false;
		this.#welcome = undefined;
	}
}

export { RelayV2Client as RelayController };
