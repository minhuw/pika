/**
 * Multiplexed `/api/relay/v2/connect` daemon client (RFC-004 §3.2.4):
 * - Single WebSocket (`Bearer pkn_`) per node; `agent-host` workers open 0 direct Relay sockets.
 * - `64 KiB`-batched `session.upsert` (up to `512` catalog sessions), `session.remove`, `send`, `message`, `ack`.
 * - Wakes hibernated sessions on BOTH 1:1 `toSessionId` messages and room `@mentions`.
 * - Persists `(sessionId, messageId)` in `$PIKA_NODE_HOME/run/relay-dedupe.json` and sends `ack` ONLY AFTER
 *   durable receipt commit (restart-safe: neither drops nor double-runs turns).
 * - Unsubscribes room wakeups on `agent.archive({ archived: true })` unless `pinned === true`.
 */
import { existsSync, readFileSync } from "node:fs";
import WebSocket from "ws";
import { LIMITS, utf8Length, type AgentKind } from "@pika/protocol/protocol";
import type { CatalogAgentRecord, RelayWorkerBridge, WorkspaceAssignmentUpdate } from "./agent.ts";
import { writeAtomic, type Paths } from "./paths.ts";
import type { ServerConfig } from "./store.ts";

export const MAX_RELAY_UPSERT_BATCH_BYTES = 64 * 1024;
export const MAX_RELAY_DEDUPE_ENTRIES = 10_000;
const MAX_BACKOFF_MS = 60_000;
const PING_INTERVAL_MS = 20_000;
const MANAGED_ROOM_RE = /^#?(?:ws|proj)-/i;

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
	log?: (line: string) => void;
	/** Optional override for tests (e.g. shorter ping interval). */
	pingIntervalMs?: number;
}

interface WorkerRelayHandle {
	agentId: string;
	sessionId: string;
	sendFrame: (frame: Record<string, unknown>) => void;
	sendClose: (code?: number, reason?: string) => void;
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

/** Converts catalog coding-Agent records to Relay v2 `session.upsert` entries (excluding Conversations, Bots, and managed rooms). */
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

/** Converts a catalog record to a Relay v2 `agent.upsert` / `agent.sync` entry (RFC-008 §4.2). */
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

/** Extracts deduplicated authoritative Workspace assignment updates from server `workspace.sync` / `agent.sync` reply frames. */
export function parseWorkspaceSyncUpdates(frame: Record<string, unknown>): WorkspaceAssignmentUpdate[] {
	const byAgent = new Map<string, WorkspaceAssignmentUpdate>();
	const parseRecord = (rec: Record<string, unknown>) => {
		if (typeof rec.agentId === "string" && rec.agentId.length > 0 && (typeof rec.workspaceId === "string" || rec.workspaceId === null)) {
			const rooms = Array.isArray(rec.rooms) ? rec.rooms.filter((r): r is string => typeof r === "string") : undefined;
			byAgent.set(rec.agentId, { agentId: rec.agentId, workspaceId: rec.workspaceId, ...(rooms ? { rooms } : {}) });
		}
	};
	parseRecord(frame);
	const assignments = frame.assignments;
	if (Array.isArray(assignments)) {
		for (const item of assignments) {
			if (item && typeof item === "object" && !Array.isArray(item)) parseRecord(item as Record<string, unknown>);
		}
	} else if (assignments && typeof assignments === "object") {
		for (const [agentId, workspaceId] of Object.entries(assignments as Record<string, unknown>)) {
			if (agentId && (typeof workspaceId === "string" || workspaceId === null)) {
				byAgent.set(agentId, { agentId, workspaceId });
			}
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
	#dedupe: RelayDedupeLog;
	#ws: WebSocket | undefined;
	#pingTimer: NodeJS.Timeout | undefined;
	#reconnectTimer: NodeJS.Timeout | undefined;
	#backoff = 1_000;
	#stopped = false;
	#handles = new Map<string, WorkerRelayHandle>();
	#inFlightDeliveries = new Set<string>();
	online = false;

	constructor(options: RelayClientOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
		this.#dedupe = new RelayDedupeLog(options.paths.relayDedupe);
	}

	get dedupe(): RelayDedupeLog {
		return this.#dedupe;
	}

	/** Bridge wired into `AgentManager` so `agent-host` workers delegate `relay_*` over IPC with 0 direct sockets. */
	createWorkerBridge(): RelayWorkerBridge {
		return {
			onConnect: (agentId, sessionId, handleId, _hello, sendFrame, sendClose) => {
				this.#handles.set(handleId, { agentId, sessionId, sendFrame, sendClose });
				if (this.online) {
					sendFrame({ type: "welcome", sessionId, relayVersion: "2" });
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
			onHttp: async (options) => {
				const server = this.#options.getServer();
				if (!server) throw new Error("relay server not configured");
				const path = typeof options.path === "string" ? options.path : "";
				const init = (options.init && typeof options.init === "object" ? options.init : {}) as RequestInit;
				const resp = await fetch(`${server.url}${path}`, {
					...init,
					headers: { Authorization: `Bearer ${server.credential}`, ...(init.headers ?? {}) },
					redirect: "error",
				});
				if (!resp.ok) throw new Error(`relay HTTP ${resp.status}`);
				return await resp.json();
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
				this.sendRaw({ type: "session.remove", sessionId });
			},
		};
	}

	start(): void {
		if (this.#stopped) return;
		const server = this.#options.getServer();
		if (!server) {
			this.#schedule(5_000);
			return;
		}
		const url = `${server.url.replace(/^http/, "ws")}/api/relay/v2/connect`;
		const ws = new WebSocket(url, {
			headers: { Authorization: `Bearer ${server.credential}` },
			maxPayload: MAX_RELAY_UPSERT_BATCH_BYTES * 2,
			handshakeTimeout: 10_000,
		});
		this.#ws = ws;

		ws.on("open", () => {
			if (this.#ws !== ws) return;
			this.online = true;
			this.#backoff = 1_000;
			this.#startPing(ws);
			this.syncAgents();
			this.syncCatalog();
			for (const h of this.#handles.values()) {
				h.sendFrame({ type: "welcome", sessionId: h.sessionId, relayVersion: "2" });
			}
		});

		ws.on("message", (data, binary) => {
			if (binary) return;
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
			} catch {
				return;
			}
			void this.handleIncomingFrame(parsed);
		});

		ws.on("error", (error) => {
			this.#log(`relay v2 error: ${error.message}`);
		});

		ws.on("close", (code, reason) => {
			if (this.#ws !== ws) return;
			this.#ws = undefined;
			this.online = false;
			if (this.#pingTimer) {
				clearInterval(this.#pingTimer);
				this.#pingTimer = undefined;
			}
			const why = reason.toString("utf8");
			for (const h of this.#handles.values()) {
				h.sendClose(code, why || undefined);
			}
			if (code === 4401) {
				this.#log("relay v2: credential revoked (4401)");
				this.#backoff = MAX_BACKOFF_MS;
			}
			this.#schedule(this.#backoff);
			this.#backoff = Math.min(MAX_BACKOFF_MS, this.#backoff * 2);
		});
	}

	#startPing(ws: WebSocket): void {
		if (this.#pingTimer) clearInterval(this.#pingTimer);
		this.#pingTimer = setInterval(() => {
			if (ws.readyState === WebSocket.OPEN) {
				ws.send('{"type":"ping"}');
			}
		}, this.#options.pingIntervalMs ?? PING_INTERVAL_MS);
		this.#pingTimer.unref();
	}

	#schedule(delayMs: number): void {
		if (this.#stopped) return;
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			this.start();
		}, delayMs);
		this.#reconnectTimer.unref();
	}

	sendRaw(frame: Record<string, unknown>): boolean {
		const ws = this.#ws;
		if (!ws || ws.readyState !== WebSocket.OPEN) return false;
		ws.send(JSON.stringify(frame));
		return true;
	}

	/** Emits a single Relay v2 `agent.upsert` frame for spawn, rotation, archive/unarchive, or `projectKey` change (RFC-008 §4.2). */
	upsertAgent(record: CatalogAgentRecord): boolean {
		const entry = toRelayAgentSyncEntry(record);
		return this.sendRaw({ type: "agent.upsert", ...entry });
	}

	/** Emits full root-agent catalog `agent.sync` frame(s) on Relay v2 connect/reconnect (RFC-008 §4.2). */
	syncAgents(): void {
		const entries = this.#options.getCatalog().slice(0, LIMITS.maxCatalogAgents).map(toRelayAgentSyncEntry);
		const batches = batchAgentSync(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		const pruneMissing = batches.length === 1;
		for (const batch of batches) {
			this.sendRaw(pruneMissing ? { ...batch, pruneMissing: true } : batch);
		}
	}

	/** Batches all catalog coding sessions + subscribed bots into `<= 64 KiB` `session.upsert` frames and sends them over `/api/relay/v2/connect`. */
	syncCatalog(): void {
		const entries = [...toRelayCatalogEntries(this.#options.getCatalog()), ...(this.#options.getBotCatalog?.() ?? [])];
		const batches = batchSessionUpserts(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		for (const batch of batches) {
			this.sendRaw(batch);
		}
	}

	/** Posts a chatroom reply from a bot over Relay v2. */
	sendRoomMessage(params: { fromSessionId: string; room: string; text: string; replyTo?: string }): boolean {
		return this.sendRaw({
			type: "send",
			fromSessionId: params.fromSessionId,
			room: params.room,
			text: params.text,
			...(params.replyTo ? { replyTo: params.replyTo } : {}),
		});
	}

	/** Processes one decoded Relay v2 frame from the hub (exported for direct unit testing too). */
	async handleIncomingFrame(frame: Record<string, unknown>): Promise<void> {
		if (frame.type === "pong") return;
		if (frame.type === "ping") {
			this.sendRaw({ type: "pong" });
			return;
		}
		if (
			frame.type === "workspace.sync" ||
			frame.type === "agent.upsert.ok" ||
			frame.type === "agent.sync.ok" ||
			frame.type === "agent.sync.reply" ||
			frame.type === "agent.sync" ||
			frame.type === "agent.remove.ok"
		) {
			const updates = parseWorkspaceSyncUpdates(frame);
			if (updates.length > 0) {
				this.#options.onWorkspaceSync?.(updates);
			}
			return;
		}
		if (frame.type !== "message") {
			// Forward non-message frames (sent, status, room, etc.) to matching worker handles
			const targetSession =
				typeof frame.toSessionId === "string" ? frame.toSessionId : typeof frame.sessionId === "string" ? frame.sessionId : undefined;
			for (const h of this.#handles.values()) {
				if (!targetSession || h.sessionId === targetSession) {
					h.sendFrame(frame);
				}
			}
			return;
		}

		const toSessionId = typeof frame.toSessionId === "string" ? frame.toSessionId : "";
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
			typeof frame.fromSessionId === "string"
				? frame.fromSessionId
				: typeof fromObj?.sessionId === "string"
					? fromObj.sessionId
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
						`relay v2 bot delivery deferred for ${toSessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				} finally {
					this.#inFlightDeliveries.delete(dedupeKey);
				}
				return;
			}
			// Non-targeted room message or message addressed to another session: also evaluate bot `@<slug>` triggers safely.
			await this.#options.handleBotRoomMessage(botRoomMsg).catch((error) => {
				this.#log(
					`relay v2 bot chatroom check failed for ${roomName}/${messageId}: ${error instanceof Error ? error.message : String(error)}`,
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
			...(typeof frame.fromSessionId === "string" ? { fromSessionId: frame.fromSessionId } : {}),
			...(typeof frame.room === "string" ? { room: frame.room } : {}),
			...(typeof frame.mention === "boolean" ? { mention: frame.mention } : {}),
			...(typeof frame.text === "string" ? { text: frame.text } : {}),
			payload: frame,
		};

		this.#inFlightDeliveries.add(dedupeKey);
		try {
			await this.#options.deliverMessage(incoming);
			// Forward to live worker handle if connected
			for (const h of this.#handles.values()) {
				if (h.sessionId === toSessionId) h.sendFrame(frame);
			}
			// Persist dedupe entry BEFORE sending `ack` (RFC-004 §3.2.4 restart-safe ordering)
			this.#dedupe.commit(toSessionId, messageId);
			this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
		} catch (error) {
			// Do NOT send `ack` when durable receipt fails so the hub holds it in `relay_mailbox`.
			this.#log(`relay v2 delivery deferred for ${toSessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			this.#inFlightDeliveries.delete(dedupeKey);
		}
	}

	stop(): void {
		this.#stopped = true;
		if (this.#pingTimer) clearInterval(this.#pingTimer);
		if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
		this.#pingTimer = undefined;
		this.#reconnectTimer = undefined;
		this.online = false;
		if (this.#ws) {
			try {
				this.#ws.close(1001, "node shutting down");
			} catch {
				/* ignore */
			}
			this.#ws = undefined;
		}
	}
}
