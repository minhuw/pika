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
import { LIMITS, utf8Length } from "@pika/protocol/protocol";
import type { CatalogAgentRecord, RelayWorkerBridge } from "./agent.ts";
import { writeAtomic, type Paths } from "./paths.ts";
import type { ServerConfig } from "./store.ts";

export const MAX_RELAY_UPSERT_BATCH_BYTES = 64 * 1024;
export const MAX_RELAY_DEDUPE_ENTRIES = 10_000;
const MAX_BACKOFF_MS = 60_000;
const PING_INTERVAL_MS = 20_000;

export interface RelayCatalogEntry {
	sessionId: string;
	name?: string;
	cwd: string;
	archived: boolean;
	pinned: boolean;
	subscribeRoomWakeups: boolean;
	rooms?: string[];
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

export interface RelayClientOptions {
	paths: Paths;
	getServer: () => ServerConfig | undefined;
	getCatalog: () => CatalogAgentRecord[];
	/**
	 * Wakes a hibernated (or live) session and durably commits receipt of the incoming Relay message.
	 * MUST throw if durable receipt fails so `ack` is NOT sent and the hub retries later.
	 */
	deliverMessage: (message: RelayIncomingMessage) => Promise<void>;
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

/** Converts catalog records to Relay v2 upsert entries (respecting archive/pin room wakeup rules). */
export function toRelayCatalogEntries(records: readonly CatalogAgentRecord[]): RelayCatalogEntry[] {
	return records.slice(0, LIMITS.maxCatalogAgents).map((rec) => ({
		sessionId: rec.sessionId,
		...(rec.name ? { name: rec.name } : {}),
		cwd: rec.cwd,
		archived: rec.archived,
		pinned: rec.pinned,
		subscribeRoomWakeups: !rec.archived || rec.pinned,
	}));
}

/**
 * Splits up to `512` catalog sessions into `session.upsert` JSON frames each strictly `<= 64 KiB` UTF-8.
 */
export function batchSessionUpserts(
	sessions: readonly RelayCatalogEntry[],
	maxBatchBytes = MAX_RELAY_UPSERT_BATCH_BYTES,
): Array<{ type: "session.upsert"; sessions: RelayCatalogEntry[] }> {
	const capped = sessions.slice(0, LIMITS.maxCatalogAgents);
	const batches: Array<{ type: "session.upsert"; sessions: RelayCatalogEntry[] }> = [];
	let current: RelayCatalogEntry[] = [];
	const overhead = utf8Length('{"type":"session.upsert","sessions":[]}');
	let currentBytes = overhead;

	for (const item of capped) {
		const itemBytes = utf8Length(JSON.stringify(item)) + (current.length > 0 ? 1 : 0);
		if (current.length > 0 && currentBytes + itemBytes > maxBatchBytes) {
			batches.push({ type: "session.upsert", sessions: current });
			current = [];
			currentBytes = overhead;
		}
		current.push(item);
		currentBytes += utf8Length(JSON.stringify(item)) + (current.length > 1 ? 1 : 0);
	}
	if (current.length > 0) {
		batches.push({ type: "session.upsert", sessions: current });
	}
	return batches;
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
				this.sendRaw({ ...frame, fromSessionId: frame.fromSessionId ?? handle.sessionId });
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
			onSessionArchived: (sessionId, archived, pinned) => {
				const rec = this.#options.getCatalog().find((r) => r.sessionId === sessionId);
				if (!rec) return;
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

	/** Batches all catalog sessions into `<= 64 KiB` `session.upsert` frames and sends them over `/api/relay/v2/connect`. */
	syncCatalog(): void {
		const entries = toRelayCatalogEntries(this.#options.getCatalog());
		const batches = batchSessionUpserts(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		for (const batch of batches) {
			this.sendRaw(batch);
		}
	}

	/** Processes one decoded Relay v2 frame from the hub (exported for direct unit testing too). */
	async handleIncomingFrame(frame: Record<string, unknown>): Promise<void> {
		if (frame.type === "pong") return;
		if (frame.type === "ping") {
			this.sendRaw({ type: "pong" });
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
		const messageId = typeof frame.messageId === "string" ? frame.messageId : "";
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
