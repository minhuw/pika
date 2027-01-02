/**
 * Multiplexed Relay, catalog, workspace-sync, and Swarm Board controller over the single
 * `/api/node/ws` daemon WebSocket (Wave 2 — shares `Link`'s transport, zero second WebSockets):
 * - `64 KiB`-batched `agent.sync` & `session.upsert` (up to `512` catalog sessions), `session.remove`,
 *   `send`, `deliver`/`message`, `ack`, `board_update`, `room.join`/`room.leave`, `workspace.sync`.
 * - Wakes hibernated sessions on BOTH 1:1 `toSessionId` messages and room `@mentions`.
 * - Holds unacknowledged messages in a per-session waiting map, wakes sessions, and forwards to the newest
 *   worker Relay handle; persists `(sessionId, messageId)` in `relay_dedupe` (`node.sqlite`) on worker `ack`
 *   and sends the server `ack` ONLY AFTER that commit (restart-safe: neither drops nor double-runs turns).
 * - Publishes Swarm Board snapshots (`board_update`) directly from daemon-observed `orchestration_state`
 *   events with per-session coalescing (~1 s) and immediate flush on hibernate/shutdown.
 * - Unsubscribes room wakeups on `agent.archive({ archived: true })` unless `pinned === true`.
 */
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { DaemonAgentHttpResponse } from "@pika/agent-modules/host-context";
import {
	LIMITS,
	sanitize,
	utf8Length,
	type AgentChatroomSummary,
	type AgentKind,
	type NodeWelcome,
	type OrchestrationBoardCard,
} from "@pika/protocol/protocol";
import type { CatalogAgentRecord, RelayWorkerBridge, WorkspaceAssignmentUpdate } from "./agent.ts";
import { openNodeDb } from "./node-db.ts";
import type { Paths } from "./paths.ts";
import type { ServerConfig } from "./store.ts";

export const MAX_RELAY_UPSERT_BATCH_BYTES = 64 * 1024;
/** Safe per-frame budget strictly below server `RELAY_MAX_FRAME_BYTES` (65,536 B) including worst-case JSON overhead. */
export const RELAY_SAFE_FRAME_BYTES = MAX_RELAY_UPSERT_BATCH_BYTES - 128;
export const MAX_RELAY_DEDUPE_ENTRIES = 10_000;
export const MAX_CHATROOMS = 32;
export const MAX_TRACKED_CHATROOM_SESSIONS = 512;
export const MAX_TRACKED_BOARDS = 512;
export const BOARD_UPDATE_THROTTLE_MS = 1_000;
const MAX_CHATROOM_SENDER_CHARS = 128;
const MAX_CHATROOM_PREVIEW_CHARS = 160;
const MANAGED_ROOM_RE = /^#?(?:ws|proj)-/i;
const RELAY_HTTP_PREFIX = "/api/node/relay/";
const RELAY_WAITING_TTL_MS = 300_000;

/** Rejects complete dot segments and encoded separators while allowing room names such as `a..b`. */
function hasInvalidPathSegments(pathname: string): boolean {
	for (const segment of pathname.split("/")) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(segment);
		} catch {
			return true;
		}
		if (decoded === "." || decoded === "..") return true;
		if (decoded.includes("/") || decoded.includes("\\")) return true;
	}
	return false;
}

function invalidRelayHttpPath(path: string): boolean {
	if (!path.startsWith(RELAY_HTTP_PREFIX) || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return true;
	const pathname = path.split("?")[0] ?? "";
	if (pathname.includes("//")) return true;
	return hasInvalidPathSegments(pathname);
}

/** Frame types a worker session Relay connection may send; everything else is daemon-owned. */
export const WORKER_RELAY_FRAME_TYPES: ReadonlySet<string> = new Set(["send", "ack", "state", "pong"]);

export function isAllowedWorkerRelayFrame(frame: unknown): frame is Record<string, unknown> {
	if (!frame || typeof frame !== "object" || Array.isArray(frame)) return false;
	const type = (frame as { type?: unknown }).type;
	return typeof type === "string" && WORKER_RELAY_FRAME_TYPES.has(type);
}

const TERMINAL_WS_CODES = new Set([4401, 4403, 4410]);

function clampUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8Length(text) <= maxBytes) return text;
	let out = "";
	for (let bytes = 0, i = 0; i < text.length; ) {
		const ch = String.fromCodePoint(text.codePointAt(i)!);
		const b = utf8Length(ch);
		if (bytes + b > maxBytes) break;
		out += ch;
		bytes += b;
		i += ch.length;
	}
	return out;
}

function cleanChatText(raw: unknown, maxChars: number): string {
	const cleaned = sanitize(raw).replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	return clampUtf8(cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(1, maxChars - 1))}…` : cleaned, maxChars);
}

/** Normalizes a Relay / workspace chatroom name to match `AgentChatroomSummary.room` (`<= 256` UTF-8 bytes). */
export function normalizeChatroomName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const stripped = sanitize(raw).replace(/\s+/g, " ").trim().replace(/^#+/, "").trim();
	if (!stripped) return undefined;
	const clamped = clampUtf8(stripped, 256).trim();
	return clamped.length > 0 ? clamped : undefined;
}

function parseTimestampMs(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
	if (typeof raw === "string" && raw.trim().length > 0) {
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
	}
	return undefined;
}

function extractSenderLabel(raw: unknown): string | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const rec = raw as { kind?: unknown; name?: unknown; title?: unknown; sessionId?: unknown };
	if (rec.kind === "web") return "web";
	return (
		cleanChatText(rec.name, MAX_CHATROOM_SENDER_CHARS) ||
		cleanChatText(rec.title, MAX_CHATROOM_SENDER_CHARS) ||
		cleanChatText(rec.sessionId, MAX_CHATROOM_SENDER_CHARS) ||
		undefined
	);
}

interface InternalChatroomState {
	room: string;
	unread: number;
	peerCount: number;
	lastSender?: string;
	lastPreview?: string;
	lastAt?: number;
	isRep?: boolean;
}

const chatroomEqual = (a: InternalChatroomState, b: InternalChatroomState): boolean =>
	a.room === b.room &&
	a.unread === b.unread &&
	a.peerCount === b.peerCount &&
	a.lastSender === b.lastSender &&
	a.lastPreview === b.lastPreview &&
	a.lastAt === b.lastAt &&
	a.isRep === b.isRep;

/** Daemon-side best-effort Relay chatroom summary tracker keyed by `sessionId`. */
export class RelayChatroomTracker {
	#now: () => number;
	#bySession = new Map<string, Map<string, InternalChatroomState>>();

	constructor(now: () => number = () => Date.now()) {
		this.#now = now;
	}

	#roomsFor(sessionId: string, create = true): Map<string, InternalChatroomState> | undefined {
		let map = this.#bySession.get(sessionId);
		if (map) {
			if (create) {
				// Refresh LRU position on active updates so idle/rotated sessions evict first.
				this.#bySession.delete(sessionId);
				this.#bySession.set(sessionId, map);
			}
			return map;
		}
		if (create) {
			while (this.#bySession.size >= MAX_TRACKED_CHATROOM_SESSIONS) {
				const oldest = this.#bySession.keys().next().value;
				if (oldest === undefined) break;
				this.#bySession.delete(oldest);
			}
			map = new Map();
			this.#bySession.set(sessionId, map);
		}
		return map;
	}

	#parseRoomObj(raw: unknown, selfSessionId: string): InternalChatroomState | undefined {
		if (!raw || typeof raw !== "object") return undefined;
		const rec = raw as {
			name?: unknown;
			members?: unknown;
			representative?: unknown;
			lastMessage?: { from?: unknown; text?: unknown; at?: unknown };
			updatedAt?: unknown;
		};
		const room = normalizeChatroomName(rec.name);
		if (!room) return undefined;
		const members = Array.isArray(rec.members) ? rec.members : [];
		if (selfSessionId && members.length > 0) {
			const isMember = members.some((m) => m && typeof m === "object" && (m as { sessionId?: unknown }).sessionId === selfSessionId);
			if (!isMember) return undefined;
		}
		const isRep = typeof rec.representative === "string" && selfSessionId ? rec.representative === selfSessionId : undefined;
		const lastSender = extractSenderLabel(rec.lastMessage?.from);
		const lastPreview = cleanChatText(rec.lastMessage?.text, MAX_CHATROOM_PREVIEW_CHARS);
		const lastAt = parseTimestampMs(rec.lastMessage?.at ?? rec.updatedAt);
		return {
			room,
			unread: 0,
			peerCount: members.length,
			...(lastSender ? { lastSender } : {}),
			...(lastPreview ? { lastPreview } : {}),
			...(lastAt !== undefined ? { lastAt } : {}),
			...(isRep !== undefined ? { isRep } : {}),
		};
	}

	#upsertRoom(rooms: Map<string, InternalChatroomState>, raw: unknown, selfSessionId: string): { room: string; changed: boolean } | undefined {
		const parsed = this.#parseRoomObj(raw, selfSessionId);
		if (!parsed) return undefined;
		const prev = rooms.get(parsed.room);
		const next: InternalChatroomState = {
			room: parsed.room,
			unread: prev?.unread ?? 0,
			peerCount: parsed.peerCount,
			...(parsed.lastSender ? { lastSender: parsed.lastSender } : prev?.lastSender ? { lastSender: prev.lastSender } : {}),
			...(parsed.lastPreview ? { lastPreview: parsed.lastPreview } : prev?.lastPreview ? { lastPreview: prev.lastPreview } : {}),
			...(parsed.lastAt !== undefined ? { lastAt: parsed.lastAt } : prev?.lastAt !== undefined ? { lastAt: prev.lastAt } : {}),
			...(parsed.isRep !== undefined ? { isRep: parsed.isRep } : {}),
		};
		if (prev && chatroomEqual(prev, next)) return { room: parsed.room, changed: false };
		rooms.set(parsed.room, next);
		return { room: parsed.room, changed: true };
	}

	ingestHttpReply(sessionId: string, path: string | undefined, value: unknown): boolean {
		if (!sessionId || !value || typeof value !== "object") return false;
		const rec = value as Record<string, unknown>;
		const cleanPath = typeof path === "string" ? (path.split("?")[0] ?? "") : "";
		if (Array.isArray(rec.items) && (cleanPath === "" || cleanPath.endsWith("/rooms"))) {
			const hasRooms = rec.items.some((item) => item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string");
			if (hasRooms || cleanPath.endsWith("/rooms")) {
				const rooms = this.#roomsFor(sessionId, true)!;
				const seen = new Set<string>();
				let changed = false;
				for (const item of rec.items) {
					const res = this.#upsertRoom(rooms, item, sessionId);
					if (!res) continue;
					seen.add(res.room);
					if (res.changed) changed = true;
				}
				for (const existing of [...rooms.keys()]) {
					if (!seen.has(existing)) {
						rooms.delete(existing);
						changed = true;
					}
				}
				return changed;
			}
		}
		if (rec.room && typeof rec.room === "object") {
			const rooms = this.#roomsFor(sessionId, true)!;
			const changed = this.#upsertRoom(rooms, rec.room, sessionId)?.changed ?? false;
			const roomName = normalizeChatroomName((rec.room as { name?: unknown }).name);
			if (roomName && Array.isArray(rec.messages)) {
				const existing = rooms.get(roomName);
				if (existing && existing.unread > 0) {
					existing.unread = 0;
					return true;
				}
			}
			return changed;
		}
		return false;
	}

	ingestFrame(sessionId: string, frame: Record<string, unknown>, direction: "in" | "out"): boolean {
		if (!sessionId || !frame || typeof frame !== "object") return false;
		const type = frame.type;
		if (type === "room" && typeof frame.room === "string") {
			const room = normalizeChatroomName(frame.room);
			if (!room) return false;
			const rooms = this.#roomsFor(sessionId, true)!;
			const existing = rooms.get(room) ?? { room, unread: 0, peerCount: 1 };
			const isRep = typeof frame.representative === "string" ? frame.representative === sessionId : false;
			const next: InternalChatroomState = { ...existing, isRep };
			if (rooms.has(room) && chatroomEqual(existing, next)) return false;
			rooms.set(room, next);
			return true;
		}
		if (type === "message" || type === "deliver" || (direction === "out" && type === "send")) {
			const room = normalizeChatroomName(frame.room);
			if (!room) return false;
			const rooms = this.#roomsFor(sessionId, true)!;
			const existing = rooms.get(room) ?? { room, unread: 0, peerCount: 1 };
			const lastPreview = cleanChatText(frame.text, MAX_CHATROOM_PREVIEW_CHARS);
			const lastAt = parseTimestampMs(frame.sentAt ?? frame.ts) ?? this.#now();
			const lastSender = direction === "out" ? "you" : extractSenderLabel(frame.from);
			rooms.set(room, {
				...existing,
				unread: direction === "in" ? existing.unread + 1 : 0,
				...(lastSender ? { lastSender } : {}),
				...(lastPreview ? { lastPreview } : {}),
				lastAt,
			});
			return true;
		}
		return false;
	}

	snapshot(sessionId: string): AgentChatroomSummary[] | undefined {
		const rooms = this.#bySession.get(sessionId);
		if (!rooms || rooms.size === 0) return undefined;
		return [...rooms.values()]
			.sort((a, b) => b.unread - a.unread || (b.lastAt ?? 0) - (a.lastAt ?? 0) || a.room.localeCompare(b.room))
			.slice(0, MAX_CHATROOMS)
			.map((room) => ({
				room: room.room,
				unread: room.unread,
				peerCount: room.peerCount,
				...(room.lastSender ? { lastSender: room.lastSender } : {}),
				...(room.lastPreview ? { lastPreview: room.lastPreview } : {}),
				...(room.lastAt !== undefined ? { lastAt: room.lastAt } : {}),
				...(room.isRep !== undefined ? { isRep: room.isRep } : {}),
			}));
	}

	clearSession(sessionId: string): void {
		this.#bySession.delete(sessionId);
	}
}

export interface RelayCatalogEntry {
	sessionId: string;
	name?: string;
	cwd: string;
	archived: boolean;
	pinned: boolean;
	subscribeRoomWakeups: boolean;
	rooms?: string[];
	busy?: boolean;
	title?: string;
	model?: string;
	project?: string;
	piVersion?: string;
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

export interface RelayClientOptions {
	paths: Paths;
	getServer: () => ServerConfig | undefined;
	getCatalog: () => CatalogAgentRecord[];
	/**
	 * Wakes a hibernated (or live) session and delivers the incoming Relay message to it.
	 * MUST throw if the session cannot be woken/delivered so the waiting message is dropped without a
	 * server `ack`; the worker's `ack` then commits `relay_dedupe` and triggers the server `ack`.
	 */
	deliverMessage: (message: RelayIncomingMessage) => Promise<void>;
	/**
	 * Applies authoritative `workspace.sync` / `agent.sync` Workspace assignments pushed by the hub (RFC-008 §4.2).
	 */
	onWorkspaceSync?: (updates: WorkspaceAssignmentUpdate[]) => void;
	/** Notifies daemon when a session's best-effort Relay chatroom summaries change. */
	onChatroomsChanged?: (sessionId: string) => void;
	/** Underlying multiplexed `/api/node/ws` frame sender (typically `frame => link.sendRaw(frame)`). */
	sendRaw?: (frame: Record<string, unknown>) => boolean;
	/** Optional override for per-session Swarm Board publish throttle in ms (default 1000 ms). */
	boardThrottleMs?: number;
	fetchFn?: typeof fetch;
	log?: (line: string) => void;
}

interface RelaySessionSnapshot {
	state?: "idle" | "busy";
	title?: string;
	model?: string;
	project?: string;
	piVersion?: string;
}

interface WorkerRelayHandle {
	agentId: string;
	sessionId: string;
	snapshot: RelaySessionSnapshot;
	sendFrame: (frame: Record<string, unknown>) => void;
	sendClose: (code?: number, reason?: string) => void;
	sendState?: (online: boolean) => void;
	sendUnsupported?: (reason: string) => void;
}

function snapshotFromHello(hello: Record<string, unknown> | undefined): RelaySessionSnapshot {
	const snapshot: RelaySessionSnapshot = {};
	if (hello?.state === "busy" || hello?.state === "idle") snapshot.state = hello.state;
	if (typeof hello?.title === "string") snapshot.title = hello.title;
	if (typeof hello?.model === "string") snapshot.model = hello.model;
	if (typeof hello?.project === "string") snapshot.project = hello.project;
	if (typeof hello?.piVersion === "string") snapshot.piVersion = hello.piVersion;
	return snapshot;
}

interface BoardPublishState {
	lastSentJson?: string;
	lastSentAt: number;
	pendingCards?: readonly OrchestrationBoardCard[];
	pendingJson?: string;
	timer?: ReturnType<typeof setTimeout>;
}

interface WaitingRelayMessage {
	frame: Record<string, unknown>;
	handleId?: string;
	timer: ReturnType<typeof setTimeout>;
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

/** Converts catalog coding-Agent records to Relay `session.upsert` entries (excluding Conversations and managed rooms). */
export function toRelayCatalogEntries(records: readonly CatalogAgentRecord[]): RelayCatalogEntry[] {
	return records
		.filter((rec) => rec.kind !== "conversation")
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
	const kind: AgentKind = record.kind === "conversation" ? "conversation" : "agent";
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

function fitRelayAgentSyncEntry(entry: RelayAgentSyncEntry, maxBytes: number): RelayAgentSyncEntry | undefined {
	if (maxBytes <= 0) return undefined;
	if (utf8Length(JSON.stringify(entry)) <= maxBytes) return entry;

	// Step 1: drop non-essential display name
	const withoutName: RelayAgentSyncEntry = { ...entry };
	delete withoutName.name;
	if (utf8Length(JSON.stringify(withoutName)) <= maxBytes) return withoutName;

	// Step 2: drop non-essential path/project display hints
	const minimalMeta: RelayAgentSyncEntry = { ...withoutName };
	delete minimalMeta.projectName;
	delete minimalMeta.projectRoot;
	delete minimalMeta.cwd;
	if (utf8Length(JSON.stringify(minimalMeta)) <= maxBytes) return minimalMeta;

	// Step 3: trim sessionIds history while keeping currentSessionId
	const trimmedSessions: string[] = [];
	const baseCandidate: RelayAgentSyncEntry = { ...minimalMeta, sessionIds: trimmedSessions };
	const seedIds = [entry.currentSessionId, ...entry.sessionIds.filter((sid) => sid !== entry.currentSessionId)];
	for (const sid of seedIds) {
		trimmedSessions.push(sid);
		if (utf8Length(JSON.stringify(baseCandidate)) > maxBytes) {
			trimmedSessions.pop();
			break;
		}
	}
	if (trimmedSessions.length > 0 && utf8Length(JSON.stringify(baseCandidate)) <= maxBytes) {
		return baseCandidate;
	}

	// Step 4: drop projectKey and keep only currentSessionId
	const bare: RelayAgentSyncEntry = {
		agentId: entry.agentId,
		currentSessionId: entry.currentSessionId,
		sessionIds: [entry.currentSessionId],
		kind: entry.kind,
		archived: entry.archived,
		updatedAt: entry.updatedAt,
	};
	return utf8Length(JSON.stringify(bare)) <= maxBytes ? bare : undefined;
}

function fitRelayCatalogEntry(entry: RelayCatalogEntry, maxBytes: number): RelayCatalogEntry | undefined {
	if (maxBytes <= 0) return undefined;
	if (utf8Length(JSON.stringify(entry)) <= maxBytes) return entry;

	// Step 1: drop non-essential display name
	const withoutName: RelayCatalogEntry = { ...entry };
	delete withoutName.name;
	if (utf8Length(JSON.stringify(withoutName)) <= maxBytes) return withoutName;

	// Step 2: trim rooms list to fit
	if (withoutName.rooms && withoutName.rooms.length > 0) {
		const keptRooms: string[] = [];
		const withRooms: RelayCatalogEntry = { ...withoutName, rooms: keptRooms };
		for (const room of withoutName.rooms) {
			keptRooms.push(room);
			if (utf8Length(JSON.stringify(withRooms)) > maxBytes) {
				keptRooms.pop();
				break;
			}
		}
		if (keptRooms.length > 0 && utf8Length(JSON.stringify(withRooms)) <= maxBytes) {
			return withRooms;
		}
		delete withoutName.rooms;
		if (utf8Length(JSON.stringify(withoutName)) <= maxBytes) return withoutName;
	}

	// Step 3: drop the session snapshot texts before shortening cwd
	let withoutTexts: RelayCatalogEntry = withoutName;
	for (const key of ["title", "model", "project", "piVersion"] as const) {
		if (withoutTexts[key] === undefined) continue;
		withoutTexts = { ...withoutTexts };
		delete withoutTexts[key];
		if (utf8Length(JSON.stringify(withoutTexts)) <= maxBytes) return withoutTexts;
	}

	// Step 4: clamp cwd to fit remaining budget
	const emptyCwd: RelayCatalogEntry = { ...withoutTexts, cwd: "" };
	const baseBytes = utf8Length(JSON.stringify(emptyCwd));
	if (baseBytes > maxBytes) return undefined;
	let lo = 0;
	let hi = utf8Length(withoutTexts.cwd);
	let best = "";
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidateCwd = clampUtf8(withoutTexts.cwd, mid);
		if (utf8Length(JSON.stringify({ ...withoutTexts, cwd: candidateCwd })) <= maxBytes) {
			best = candidateCwd;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	const finalEntry: RelayCatalogEntry = { ...withoutTexts, cwd: best };
	return utf8Length(JSON.stringify(finalEntry)) <= maxBytes ? finalEntry : undefined;
}

function batchItemsByUtf8Bytes<T>(
	items: readonly T[],
	emptyFrameJson: string,
	maxBatchBytes: number,
	emitEmptyWhenNoItems: boolean,
	fitItem?: (item: T, maxItemBytes: number) => T | undefined,
	onSkip?: (item: T, rawBytes: number) => void,
): T[][] {
	const capped = items.slice(0, LIMITS.maxCatalogAgents);
	if (capped.length === 0) return emitEmptyWhenNoItems ? [[]] : [];
	const batches: T[][] = [];
	const overhead = utf8Length(emptyFrameJson);
	const maxItemBytes = maxBatchBytes - overhead;
	let current: T[] = [];
	let currentBytes = overhead;
	for (const rawItem of capped) {
		let item: T | undefined = rawItem;
		let rawBytes = utf8Length(JSON.stringify(item));
		if (rawBytes > maxItemBytes) {
			item = fitItem ? fitItem(rawItem, maxItemBytes) : undefined;
			if (item === undefined) {
				onSkip?.(rawItem, rawBytes);
				continue;
			}
			rawBytes = utf8Length(JSON.stringify(item));
			if (rawBytes > maxItemBytes) {
				onSkip?.(rawItem, rawBytes);
				continue;
			}
		}
		const sep = current.length > 0 ? 1 : 0;
		if (current.length > 0 && currentBytes + rawBytes + sep > maxBatchBytes) {
			batches.push(current);
			current = [];
			currentBytes = overhead;
		}
		current.push(item);
		currentBytes += rawBytes + (current.length > 1 ? 1 : 0);
	}
	if (current.length > 0) batches.push(current);
	if (batches.length === 0 && emitEmptyWhenNoItems) return [[]];
	return batches;
}

/**
 * Splits root-agent sync entries into `agent.sync` JSON frames strictly `<= maxBatchBytes` UTF-8,
 * reserving room for `,"pruneMissing":true` in the frame envelope so a single-batch sync never overflows 64 KiB.
 */
export function batchAgentSync(
	agents: readonly RelayAgentSyncEntry[],
	maxBatchBytes = RELAY_SAFE_FRAME_BYTES,
	onSkip?: (entry: RelayAgentSyncEntry, rawBytes: number) => void,
): Array<{ type: "agent.sync"; agents: RelayAgentSyncEntry[] }> {
	return batchItemsByUtf8Bytes(
		agents,
		'{"type":"agent.sync","agents":[],"pruneMissing":true}',
		maxBatchBytes,
		true,
		fitRelayAgentSyncEntry,
		onSkip,
	).map((batch) => ({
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
 * Splits up to `512` catalog sessions into `session.upsert` JSON frames each strictly `<= maxBatchBytes` UTF-8.
 */
export function batchSessionUpserts(
	sessions: readonly RelayCatalogEntry[],
	maxBatchBytes = RELAY_SAFE_FRAME_BYTES,
	onSkip?: (entry: RelayCatalogEntry, rawBytes: number) => void,
): Array<{ type: "session.upsert"; sessions: RelayCatalogEntry[] }> {
	return batchItemsByUtf8Bytes(
		sessions,
		'{"type":"session.upsert","sessions":[]}',
		maxBatchBytes,
		false,
		fitRelayCatalogEntry,
		onSkip,
	).map((batch) => ({
		type: "session.upsert",
		sessions: batch,
	}));
}

/**
 * Bounded persistent `(sessionId, messageId)` dedupe table backed by `$PIKA_NODE_HOME/node.sqlite`
 * (`relay_dedupe(message_id TEXT PRIMARY KEY, seen_at INTEGER NOT NULL)`): O(1) insert on ACK + periodic prune.
 */
export class RelayDedupeLog {
	#dbPath: string;
	#maxEntries: number;
	#db: DatabaseSync | undefined;
	#writesSincePrune = 0;

	constructor(dbPath: string, maxEntries = MAX_RELAY_DEDUPE_ENTRIES) {
		this.#dbPath = dbPath;
		this.#maxEntries = Math.max(1, maxEntries);
	}

	static key(sessionId: string, messageId: string): string {
		return JSON.stringify([sessionId, messageId]);
	}

	#open(create: boolean): DatabaseSync | undefined {
		if (this.#db) return this.#db;
		if (!create && !existsSync(this.#dbPath)) return undefined;
		this.#db = openNodeDb(this.#dbPath);
		return this.#db;
	}

	has(sessionId: string, messageId: string): boolean {
		const db = this.#open(false);
		if (!db) return false;
		const row = db
			.prepare("SELECT 1 AS hit FROM relay_dedupe WHERE message_id = ?")
			.get(RelayDedupeLog.key(sessionId, messageId)) as { hit?: number } | undefined;
		return row?.hit === 1;
	}

	commit(sessionId: string, messageId: string, now = Date.now()): void {
		const db = this.#open(true)!;
		db.prepare("INSERT OR REPLACE INTO relay_dedupe (message_id, seen_at) VALUES (?, ?)").run(
			RelayDedupeLog.key(sessionId, messageId),
			now,
		);
		this.#writesSincePrune += 1;
		// Prune immediately when bounded small (tests) or every 64 writes in production.
		if (this.#maxEntries <= 64 || this.#writesSincePrune >= 64) {
			this.#writesSincePrune = 0;
			this.prune();
		}
	}

	prune(): void {
		const db = this.#open(false);
		if (!db) return;
		const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM relay_dedupe").get() as { cnt?: number } | undefined;
		const overflow = (countRow?.cnt ?? 0) - this.#maxEntries;
		if (overflow > 0) {
			db.prepare(
				"DELETE FROM relay_dedupe WHERE message_id IN (SELECT message_id FROM relay_dedupe ORDER BY seen_at ASC, message_id ASC LIMIT ?)",
			).run(overflow);
		}
	}

	get size(): number {
		const db = this.#open(false);
		if (!db) return 0;
		const row = db.prepare("SELECT COUNT(*) AS cnt FROM relay_dedupe").get() as { cnt?: number } | undefined;
		return row?.cnt ?? 0;
	}

	close(): void {
		if (!this.#db) return;
		try {
			this.#db.close();
		} catch {
			/* ignore */
		}
		this.#db = undefined;
	}
}

export class RelayV2Client {
	#options: RelayClientOptions;
	#log: (line: string) => void;
	#fetch: typeof fetch;
	#dedupe: RelayDedupeLog;
	#chatrooms = new RelayChatroomTracker();
	#sendRawFn: ((frame: Record<string, unknown>) => boolean) | undefined;
	#welcome: NodeWelcome | undefined;
	#handles = new Map<string, WorkerRelayHandle>();
	#waiting = new Map<string, Map<string, WaitingRelayMessage>>();
	#boards = new Map<string, BoardPublishState>();
	#boardThrottleMs: number;
	online = false;

	constructor(options: RelayClientOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
		this.#fetch = options.fetchFn ?? fetch;
		this.#sendRawFn = options.sendRaw;
		this.#boardThrottleMs = options.boardThrottleMs ?? BOARD_UPDATE_THROTTLE_MS;
		this.#dedupe = new RelayDedupeLog(options.paths.db);
	}

	get dedupe(): RelayDedupeLog {
		return this.#dedupe;
	}

	get chatrooms(): RelayChatroomTracker {
		return this.#chatrooms;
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

	#newestHandle(sessionId: string): { handleId: string; handle: WorkerRelayHandle } | undefined {
		let newest: { handleId: string; handle: WorkerRelayHandle } | undefined;
		for (const [handleId, handle] of this.#handles) {
			if (handle.sessionId === sessionId) newest = { handleId, handle };
		}
		return newest;
	}

	#withSessionSnapshot(entry: RelayCatalogEntry): RelayCatalogEntry {
		const newest = this.#newestHandle(entry.sessionId);
		if (!newest) return { ...entry, busy: false };
		const snapshot = newest.handle.snapshot;
		return {
			...entry,
			busy: snapshot.state === "busy",
			...(snapshot.title !== undefined ? { title: snapshot.title } : {}),
			...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
			...(snapshot.project !== undefined ? { project: snapshot.project } : {}),
			...(snapshot.piVersion !== undefined ? { piVersion: snapshot.piVersion } : {}),
		};
	}

	#sendSessionUpsert(sessionId: string, archived?: boolean, pinned?: boolean): void {
		const rec = this.#options.getCatalog().find((r) => r.sessionId === sessionId);
		if (!rec || rec.kind === "conversation") return;
		const isArchived = archived ?? rec.archived;
		const isPinned = pinned ?? rec.pinned;
		const entry: RelayCatalogEntry = {
			sessionId,
			...(rec.name ? { name: rec.name } : {}),
			cwd: rec.cwd,
			archived: isArchived,
			pinned: isPinned,
			subscribeRoomWakeups: !isArchived || isPinned,
		};
		const fitted = fitRelayCatalogEntry(
			this.#withSessionSnapshot(entry),
			RELAY_SAFE_FRAME_BYTES - utf8Length('{"type":"session.upsert","sessions":[]}'),
		);
		if (!fitted) {
			this.#log(`relay: skipped oversized session.upsert entry for ${sessionId}`);
			return;
		}
		this.sendRaw({ type: "session.upsert", sessions: [fitted] });
	}

	/** Sends waiting messages to the newest worker connection of each session. */
	#sendWaiting(sessionId: string, messageId: string, force = false): void {
		const entry = this.#waiting.get(sessionId)?.get(messageId);
		if (!entry) return;
		const newest = this.#newestHandle(sessionId);
		if (!newest) return;
		if (!force && entry.handleId === newest.handleId) return;
		entry.handleId = newest.handleId;
		newest.handle.sendFrame(entry.frame);
	}

	#addWaiting(sessionId: string, messageId: string, frame: Record<string, unknown>): void {
		const sentAtMs = parseTimestampMs(frame.sentAt) ?? Date.now();
		const remainingMs = Math.max(0, sentAtMs + RELAY_WAITING_TTL_MS - Date.now());
		const timer = setTimeout(() => {
			this.#deleteWaiting(sessionId, messageId);
		}, remainingMs);
		timer.unref?.();
		let forSession = this.#waiting.get(sessionId);
		if (!forSession) {
			forSession = new Map();
			this.#waiting.set(sessionId, forSession);
		}
		forSession.set(messageId, { frame, timer });
	}

	#deleteWaiting(sessionId: string, messageId: string): void {
		const forSession = this.#waiting.get(sessionId);
		const entry = forSession?.get(messageId);
		if (!entry) return;
		clearTimeout(entry.timer);
		forSession!.delete(messageId);
		if (forSession!.size === 0) this.#waiting.delete(sessionId);
	}

	#clearWaitingSession(sessionId: string): void {
		const forSession = this.#waiting.get(sessionId);
		if (!forSession) return;
		for (const entry of forSession.values()) clearTimeout(entry.timer);
		this.#waiting.delete(sessionId);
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
		for (const [sessionId, forSession] of this.#waiting) {
			for (const messageId of [...forSession.keys()]) this.#sendWaiting(sessionId, messageId, true);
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
			onConnect: (agentId, sessionId, handleId, hello, sendFrame, sendClose, sendState, sendUnsupported) => {
				this.#handles.set(handleId, {
					agentId,
					sessionId,
					snapshot: snapshotFromHello(hello),
					sendFrame,
					sendClose,
					...(sendState ? { sendState } : {}),
					...(sendUnsupported ? { sendUnsupported } : {}),
				});
				if (this.online) {
					sendFrame(this.#workerWelcomeFrame(sessionId));
					this.#sendSessionUpsert(sessionId);
					const waiting = this.#waiting.get(sessionId);
					if (waiting) {
						for (const entry of waiting.values()) {
							entry.handleId = handleId;
							sendFrame(entry.frame);
						}
					}
				} else {
					sendState?.(false);
				}
			},
			onSend: (handleId, frame) => {
				const handle = this.#handles.get(handleId);
				if (!handle) return;
				if (!isAllowedWorkerRelayFrame(frame)) {
					const type =
						frame && typeof frame === "object" && !Array.isArray(frame)
							? (frame as { type?: unknown }).type
							: undefined;
					const error = new Error(
						`refused worker relay frame type ${JSON.stringify(type ?? null)} from session ${handle.sessionId}; only session relay frames may leave a worker`,
					);
					this.#log(`relay: ${error.message}`);
					throw error;
				}
				if (frame.type === "state") {
					const snapshot = handle.snapshot;
					if (frame.state === "busy" || frame.state === "idle") snapshot.state = frame.state;
					if (typeof frame.title === "string") snapshot.title = frame.title;
					if (typeof frame.model === "string") snapshot.model = frame.model;
					if (typeof frame.project === "string") snapshot.project = frame.project;
					if (typeof frame.piVersion === "string") snapshot.piVersion = frame.piVersion;
				}
				if (frame.type === "ack") {
					const messageId = typeof frame.id === "string" && frame.id ? frame.id : undefined;
					if (!messageId || !this.#waiting.get(handle.sessionId)?.has(messageId)) return;
					try {
						this.#dedupe.commit(handle.sessionId, messageId);
					} catch (error) {
						// Do NOT ack the server or drop the waiting entry if the dedupe commit fails.
						this.#log(
							`relay: failed to record dedupe for ${handle.sessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`,
						);
						return;
					}
					this.#deleteWaiting(handle.sessionId, messageId);
					this.sendRaw({ type: "ack", sessionId: handle.sessionId, messageId });
					return;
				}
				// A worker may only speak for the session that owns this handle.
				const { sessionId: _ignoredSessionId, ...rest } = frame;
				const safe = { ...rest, fromSessionId: handle.sessionId };
				if (this.#chatrooms.ingestFrame(handle.sessionId, safe, "out")) {
					this.#options.onChatroomsChanged?.(handle.sessionId);
				}
				this.sendRaw(safe);
			},
			onDisconnect: (handleId) => {
				this.#handles.delete(handleId);
			},
			onHttp: async (options, sessionId, botControlled): Promise<DaemonAgentHttpResponse> => {
				if (botControlled) {
					return {
						ok: false,
						status: 403,
						error: "this session is controlled by a Bot; relay rooms are not available to it",
						code: "bot_controlled",
						errorKind: "http",
					};
				}
				const server = this.#options.getServer();
				if (!server?.url || !server.credential) {
					return { ok: false, status: 0, error: "relay server not configured", errorKind: "network" };
				}
				const path = typeof options.path === "string" ? options.path : "";
				if (invalidRelayHttpPath(path)) {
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
					hasInvalidPathSegments(targetUrl.pathname)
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
				// The daemon names the calling session; workers cannot set request headers.
				if (typeof sessionId === "string" && sessionId.length > 0) {
					if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
						return { ok: false, status: 400, error: "invalid session id", code: "invalid", errorKind: "http" };
					}
					headers["X-Pika-Session-Id"] = sessionId;
				}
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
						const data = parsed ?? {};
						if (sessionId && this.#chatrooms.ingestHttpReply(sessionId, path, data)) {
							this.#options.onChatroomsChanged?.(sessionId);
						}
						return { ok: true, status: resp.status, data };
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
				for (const [handleId, handle] of [...this.#handles.entries()]) {
					if (handle.agentId === agentId) {
						this.#handles.delete(handleId);
						this.#clearBoardSession(handle.sessionId);
						this.#chatrooms.clearSession(handle.sessionId);
						this.#clearWaitingSession(handle.sessionId);
					}
				}
				this.sendRaw({ type: "agent.remove", agentId });
			},
			onSessionRotated: (oldSessionId) => {
				this.#clearBoardSession(oldSessionId);
				this.#chatrooms.clearSession(oldSessionId);
			},
			onSessionArchived: (sessionId, archived, pinned) => {
				this.#sendSessionUpsert(sessionId, archived, pinned);
			},
			onSessionDeleted: (sessionId) => {
				this.#clearBoardSession(sessionId);
				this.#chatrooms.clearSession(sessionId);
				this.#clearWaitingSession(sessionId);
				this.sendRaw({ type: "session.remove", sessionId });
			},
			onBoardUpdate: (sessionId, cards, immediate) => {
				this.publishBoardUpdate(sessionId, cards, immediate);
			},
			getChatrooms: (sessionId) => this.#chatrooms.snapshot(sessionId),
		};
	}

	sendRaw(frame: Record<string, unknown>): boolean {
		if (!this.#sendRawFn) return false;
		const bytes = utf8Length(JSON.stringify(frame));
		if (bytes > MAX_RELAY_UPSERT_BATCH_BYTES) {
			this.#log(`relay: dropped oversized ${String(frame.type ?? "unknown")} frame (${bytes} > ${MAX_RELAY_UPSERT_BATCH_BYTES} bytes)`);
			return false;
		}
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
		if (state) {
			this.#boards.delete(sessionId);
			this.#boards.set(sessionId, state);
		} else {
			while (this.#boards.size >= MAX_TRACKED_BOARDS) {
				let evictKey: string | undefined;
				for (const [candidateKey, candidate] of this.#boards.entries()) {
					if (!candidate.pendingCards) {
						evictKey = candidateKey;
						break;
					}
				}
				evictKey ??= this.#boards.keys().next().value;
				if (evictKey === undefined) break;
				this.#clearBoardSession(evictKey);
			}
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
		const rawEntry = toRelayAgentSyncEntry(record);
		const maxEntryBytes = RELAY_SAFE_FRAME_BYTES - utf8Length('{"type":"agent.upsert",}');
		const entry = fitRelayAgentSyncEntry(rawEntry, maxEntryBytes);
		if (!entry) {
			this.#log(`relay: skipped oversized agent.upsert entry for ${rawEntry.agentId}`);
			return false;
		}
		return this.sendRaw({ type: "agent.upsert", ...entry });
	}

	/** Emits full root-agent catalog `agent.sync` frame(s) on `/api/node/ws` connect/reconnect (RFC-008 §4.2). */
	syncAgents(): void {
		const entries = this.#options.getCatalog().slice(0, LIMITS.maxCatalogAgents).map(toRelayAgentSyncEntry);
		let skippedAny = false;
		const batches = batchAgentSync(entries, RELAY_SAFE_FRAME_BYTES, (entry, rawBytes) => {
			skippedAny = true;
			this.#log(`relay: skipped oversized agent.sync entry ${entry.agentId} (${rawBytes} bytes)`);
		});
		const pruneMissing = !skippedAny && batches.length === 1;
		for (const batch of batches) {
			let frame: Record<string, unknown> = pruneMissing ? { ...batch, pruneMissing: true } : batch;
			if (pruneMissing && utf8Length(JSON.stringify(frame)) > MAX_RELAY_UPSERT_BATCH_BYTES) {
				frame = batch;
			}
			this.sendRaw(frame);
		}
	}

	/** Batches all catalog coding sessions into `<= 64 KiB` `session.upsert` frames over `/api/node/ws`. */
	syncCatalog(): void {
		const entries = toRelayCatalogEntries(this.#options.getCatalog()).map((entry) => this.#withSessionSnapshot(entry));
		const batches = batchSessionUpserts(entries, RELAY_SAFE_FRAME_BYTES, (entry, rawBytes) => {
			this.#log(`relay: skipped oversized session.upsert entry ${entry.sessionId} (${rawBytes} bytes)`);
		});
		for (const batch of batches) {
			this.sendRaw(batch);
		}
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
			if (frame.type === "status" && frame.status === "expired") {
				const id =
					typeof frame.id === "string" && frame.id
						? frame.id
						: typeof frame.messageId === "string" && frame.messageId
							? frame.messageId
							: undefined;
				const to =
					frame.to && typeof frame.to === "object" && !Array.isArray(frame.to)
						? (frame.to as Record<string, unknown>)
						: undefined;
				const target =
					typeof to?.sessionId === "string" && to.sessionId
						? to.sessionId
						: typeof frame.toSessionId === "string" && frame.toSessionId
							? frame.toSessionId
							: undefined;
				if (id && target) this.#deleteWaiting(target, id);
			}
			// Normalize `send_ack` to `sent` for worker `RelayConnection` pending map when clientId is present.
			const forwarded = frame.type === "send_ack" ? { ...frame, type: "sent" } : frame;
			const targetSession =
				typeof forwarded.toSessionId === "string"
					? forwarded.toSessionId
					: typeof forwarded.sessionId === "string"
						? forwarded.sessionId
						: undefined;
			const isStatus = forwarded.type === "status";
			for (const h of this.#handles.values()) {
				const matches = isStatus
					? targetSession !== undefined && h.sessionId === targetSession
					: !targetSession || h.sessionId === targetSession;
				if (matches) {
					if (this.#chatrooms.ingestFrame(h.sessionId, forwarded, "in")) {
						this.#options.onChatroomsChanged?.(h.sessionId);
					}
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

		if (!toSessionId || !messageId) return;

		if (this.#dedupe.has(toSessionId, messageId)) {
			// Already durably committed before a prior restart/reconnect: re-ACK without re-running!
			this.sendRaw({ type: "ack", sessionId: toSessionId, messageId });
			return;
		}
		if (this.#waiting.get(toSessionId)?.has(messageId)) {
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

		this.#addWaiting(toSessionId, messageId, workerFrame);
		try {
			await this.#options.deliverMessage(incoming);
			if (this.#chatrooms.ingestFrame(toSessionId, workerFrame, "in")) {
				this.#options.onChatroomsChanged?.(toSessionId);
			}
			this.#sendWaiting(toSessionId, messageId);
		} catch (error) {
			// Do NOT send `ack` when waking/delivering fails so the hub holds it in `relay_mailbox`.
			this.#deleteWaiting(toSessionId, messageId);
			this.#log(`relay delivery deferred for ${toSessionId}/${messageId}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	stop(): void {
		for (const forSession of this.#waiting.values()) {
			for (const entry of forSession.values()) clearTimeout(entry.timer);
		}
		this.#waiting.clear();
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
		this.#dedupe.close();
		this.online = false;
		this.#welcome = undefined;
	}
}

export { RelayV2Client as RelayController };
