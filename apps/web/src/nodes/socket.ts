import { CLOUD_NODE_ID } from "../lib/devices";
import {
	type AttentionUpdated,
	type Body,
	type BotItemsUpdated,
	CLOUD_AGENT_CAPABILITY,
	type ClientToServer,
	type CloudConvStatus,
	type NodeInfo,
	type RoomUpdated,
	parseJson,
	parseServerToClient,
	type TransportVersion,
	timing,
} from "./contract";

export type CloudAgentCapabilityState = "supported" | "unsupported" | "unknown";

/**
 * Authoritative Cloud-side node presence extracted from raw `"nodes"` WS frames BEFORE
 * `packages/protocol`'s `nodeInfoSchema` strips additive fields.
 */
export interface CloudNodePresence {
	readonly cloudAgentCapability: CloudAgentCapabilityState;
	readonly cloudAgentV1?: boolean;
	readonly capabilities?: readonly string[];
}

function isCloudAgentCapabilityState(value: unknown): value is CloudAgentCapabilityState {
	return value === "supported" || value === "unsupported" || value === "unknown";
}

function extractCloudNodePresence(raw: unknown): Map<string, CloudNodePresence> {
	const presence = new Map<string, CloudNodePresence>();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return presence;
	const items = (raw as { items?: unknown }).items;
	if (!Array.isArray(items)) return presence;
	for (const entry of items) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		const id = rec.id;
		if (typeof id !== "string" || !id || id === CLOUD_NODE_ID) continue;
		const rawCap = rec.cloudAgentCapability;
		const rawV1 = typeof rec.cloudAgentV1 === "boolean" ? rec.cloudAgentV1 : undefined;
		const rawCaps = Array.isArray(rec.capabilities) ? rec.capabilities.filter((cap): cap is string => typeof cap === "string") : undefined;
		if (!isCloudAgentCapabilityState(rawCap) && rawV1 === undefined && rawCaps === undefined) {
			continue;
		}
		const cloudAgentCapability: CloudAgentCapabilityState = isCloudAgentCapabilityState(rawCap)
			? rawCap
			: rawV1 === true || rawCaps?.includes(CLOUD_AGENT_CAPABILITY)
				? "supported"
				: "unknown";
		presence.set(id, {
			cloudAgentCapability,
			...(rawV1 !== undefined ? { cloudAgentV1: rawV1 } : {}),
			...(rawCaps !== undefined ? { capabilities: rawCaps } : {}),
		});
	}
	return presence;
}

/** The part of a browser `WebSocket` the node socket uses; tests pass an in-memory one. */
export interface WebSocketLike {
	readonly readyState: number;
	send(text: string): void;
	close(code?: number, reason?: string): void;
	onopen: ((event: Event) => void) | null;
	onmessage: ((event: MessageEvent) => void) | null;
	onclose: ((event: CloseEvent) => void) | null;
	onerror: ((event: Event) => void) | null;
}

const OPEN = 1;
const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;

/** The server side of one channel, as the client sees it: frames go out, and frames and the close come in. */
export interface ChannelRoute {
	readonly channel: string;
	readonly node: string;
	send(body: Body): void;
	close(code: string, reason?: string): void;
	/** Negotiated outer WebSocket frame size ceiling from the server `welcome`, when known. */
	maxFrameBytes?(): number;
	/** Set by the channel's owner. */
	onFrame: (body: Body) => void;
	/** The channel ended: the peer's or the server's close code, or `disconnected` when the browser socket went away. */
	onClose: (code: string, reason?: string) => void;
}

/** `refused` from the server, or the socket going away before `opened`. */
export class OpenRefused extends Error {
	readonly code: string;
	constructor(code: string) {
		super(`The server refused the channel: ${code}`);
		this.code = code;
	}
}

/** Server close codes that stop reconnecting (NODE.md §2): unauthorized/revoked, rate/connection limit, nodes unavailable. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([4401, 4429, 4503]);

export type SocketStatus = "connecting" | "open" | "closed" | "fatal";

export interface SocketCloseInfo {
	readonly code: number;
	readonly reason: string;
}

export interface NodeSocketOptions {
	create?: (url: string) => WebSocketLike;
	/** Reconnect backoff, in ms, by attempt; the last repeats. */
	backoffMs?: readonly number[];
}

const BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000, 30_000];

/**
 * The browser socket of NODE.md §2: node presence, and channels the server pairs with nodes. It sends heartbeat pings,
 * closes itself after 45 s without a frame, and reconnects with backoff until `dispose`. Channels never survive a
 * reconnect: each closes with `disconnected`, and its owner opens a new one.
 */
export class NodeSocket {
	readonly url: string;
	#create: (url: string) => WebSocketLike;
	#backoff: readonly number[];
	#ws: WebSocketLike | undefined;
	#status: SocketStatus = "connecting";
	#nodes: NodeInfo[] = [];
	#cloudNodePresence = new Map<string, CloudNodePresence>();
	#nodesReceived = false;
	#listeners = new Set<() => void>();
	#cloudStatusListeners = new Set<(event: CloudConvStatus) => void>();
	#attentionUpdatedListeners = new Set<(event: AttentionUpdated) => void>();
	#roomUpdatedListeners = new Set<(event: RoomUpdated) => void>();
	#botItemsUpdatedListeners = new Set<(event: BotItemsUpdated) => void>();
	#attentionSeq: number | undefined;
	#opening = new Map<string, { resolve: (route: ChannelRoute) => void; reject: (error: Error) => void }>();
	#routes = new Map<string, ChannelRoute>();
	#refs = 0;
	#attempt = 0;
	#deadTimer: ReturnType<typeof setTimeout> | undefined;
	#pingTimer: ReturnType<typeof setInterval> | undefined;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#transportVersion: TransportVersion = 2;
	#maxFrameBytes: number | undefined;
	#disposed = false;
	#fatalClose: SocketCloseInfo | undefined;
	#onVisibilityChange: (() => void) | undefined;
	/** Why the last socket closed, for display. */
	lastClose: SocketCloseInfo | undefined;

	constructor(url: string, options: NodeSocketOptions = {}) {
		this.url = url;
		this.#create = options.create ?? ((target) => new WebSocket(target));
		this.#backoff = options.backoffMs ?? BACKOFF_MS;
		if (typeof document !== "undefined") {
			this.#onVisibilityChange = () => {
				if (document.visibilityState !== "visible" || this.#disposed) return;
				if (this.#ws && this.#ws.readyState === OPEN && this.#status === "open") {
					this.#ws.send('{"type":"ping"}');
				}
			};
			document.addEventListener("visibilitychange", this.#onVisibilityChange);
		}
		this.#connect();
	}

	get status(): SocketStatus {
		return this.#status;
	}

	get transportVersion(): TransportVersion {
		return this.#transportVersion;
	}

	get maxFrameBytes(): number | undefined {
		return this.#maxFrameBytes;
	}

	get fatalClose(): SocketCloseInfo | undefined {
		return this.#fatalClose;
	}

	get nodes(): readonly NodeInfo[] {
		return this.#nodes;
	}

	/** Authoritative Cloud node presence (`cloudAgentCapability`, `cloudAgentV1`, `capabilities`) keyed by node ID. */
	get cloudNodePresence(): ReadonlyMap<string, CloudNodePresence> {
		return this.#cloudNodePresence;
	}

	/** Authoritative Cloud presence metadata for `nodeId`, or `undefined` when not reported by the server. */
	cloudPresenceOf(nodeId: string): CloudNodePresence | undefined {
		return this.#cloudNodePresence.get(nodeId);
	}

	get nodesReceived(): boolean {
		return this.#nodesReceived;
	}

	get attentionSeq(): number | undefined {
		return this.#attentionSeq;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Subscribes to RFC-010 `cloud_conv_status` WS wakeup notifications (works in both `NodeBrowser` and zero-node `CloudBrowser` mode). */
	onCloudConvStatus(listener: (event: CloudConvStatus) => void): () => void {
		this.#cloudStatusListeners.add(listener);
		return () => this.#cloudStatusListeners.delete(listener);
	}

	/** Subscribes to unified `attention_updated` WS wakeup notifications (works in both `NodeBrowser` and zero-node `CloudBrowser` mode). */
	onAttentionUpdated(listener: (event: AttentionUpdated) => void): () => void {
		this.#attentionUpdatedListeners.add(listener);
		return () => this.#attentionUpdatedListeners.delete(listener);
	}

	/** Subscribes to `room_updated` WS wakeup notifications (works in both `NodeBrowser` and zero-node `CloudBrowser` mode). */
	onRoomUpdated(listener: (event: RoomUpdated) => void): () => void {
		this.#roomUpdatedListeners.add(listener);
		return () => this.#roomUpdatedListeners.delete(listener);
	}

	/** Subscribes to `bot_items_updated` WS notifications (works in both `NodeBrowser` and zero-node `CloudBrowser` mode). */
	onBotItemsUpdated(listener: (event: BotItemsUpdated) => void): () => void {
		this.#botItemsUpdatedListeners.add(listener);
		return () => this.#botItemsUpdatedListeners.delete(listener);
	}

	/** Asks the server for a channel to `node`; rejects with `OpenRefused`. */
	open(node: string): Promise<ChannelRoute> {
		const ws = this.#ws;
		if (!ws || ws.readyState !== OPEN || this.#status !== "open") {
			return Promise.reject(new OpenRefused(this.#status === "fatal" ? "fatal" : "disconnected"));
		}
		const ref = `open-${++this.#refs}`;
		return new Promise((resolve, reject) => {
			this.#opening.set(ref, { resolve, reject });
			this.#send({ type: "open", ref, node });
		});
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#onVisibilityChange && typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", this.#onVisibilityChange);
			this.#onVisibilityChange = undefined;
		}
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		this.#teardown("disconnected");
		const ws = this.#ws;
		this.#ws = undefined;
		ws?.close(1000, "page closed");
		this.#setStatus("closed");
	}

	#emit(): void {
		for (const listener of this.#listeners) listener();
	}

	#setStatus(status: SocketStatus): void {
		if (this.#status === status) return;
		this.#status = status;
		this.#emit();
	}

	#send(frame: ClientToServer): void {
		this.#ws?.send(JSON.stringify(frame));
	}

	#connect(): void {
		if (this.#disposed || this.#status === "fatal") return;
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		this.#setStatus("connecting");
		const ws = this.#create(this.url);
		this.#ws = ws;
		ws.onopen = () => {
			if (this.#ws !== ws) return;
			this.#alive();
		};
		ws.onmessage = (event) => {
			if (this.#ws !== ws) return;
			this.#alive();
			this.#receive(typeof event.data === "string" ? event.data : "");
		};
		ws.onclose = (event) => {
			if (this.#ws !== ws) return;
			const closeInfo: SocketCloseInfo = { code: event.code, reason: event.reason ?? "" };
			this.lastClose = closeInfo;
			if (FATAL_CLOSE_CODES.has(event.code)) {
				this.#fatal(closeInfo);
				return;
			}
			this.#lost();
		};
		ws.onerror = () => {};
	}

	/** Any frame counts as liveness; 45 s of silence closes the socket. */
	#alive(): void {
		clearTimeout(this.#deadTimer);
		this.#deadTimer = setTimeout(() => {
			this.lastClose = { code: 1001, reason: "no frame from the server in 45 s" };
			const ws = this.#ws;
			this.#ws = undefined;
			ws?.close(1000, "silent");
			this.#lost();
		}, timing.deadAfterMs);
	}

	#stopPing(): void {
		clearInterval(this.#pingTimer);
		this.#pingTimer = undefined;
	}

	#startV2Ping(heartbeatSeconds: number): void {
		this.#stopPing();
		const intervalMs = Math.max(1_000, Math.min(timing.heartbeatMs, heartbeatSeconds * 1_000));
		this.#pingTimer = setInterval(() => {
			if (this.#ws && this.#ws.readyState === OPEN && this.#status === "open") {
				// RFC-006 §3.2: literal `{"type":"ping"}` matched by DO `setWebSocketAutoResponse` with 0 idle DO wakes.
				this.#ws.send('{"type":"ping"}');
			}
		}, intervalMs);
	}

	#fatal(closeInfo: SocketCloseInfo): void {
		clearTimeout(this.#deadTimer);
		this.#deadTimer = undefined;
		this.#stopPing();
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		this.#ws = undefined;
		this.#fatalClose = closeInfo;
		const changed = this.#status !== "fatal";
		this.#status = "fatal";
		this.#teardown("fatal", closeInfo.reason || undefined);
		if (changed) this.#emit();
	}

	#lost(): void {
		clearTimeout(this.#deadTimer);
		this.#deadTimer = undefined;
		this.#stopPing();
		this.#ws = undefined;
		this.#teardown("disconnected");
		this.#setStatus("closed");
		if (this.#disposed) return;
		const delay = this.#backoff[Math.min(this.#attempt++, this.#backoff.length - 1)]!;
		this.#retryTimer = setTimeout(() => this.#connect(), delay);
	}

	#teardown(code: string, reason?: string): void {
		clearTimeout(this.#deadTimer);
		this.#deadTimer = undefined;
		this.#stopPing();
		const opening = [...this.#opening.values()];
		this.#opening.clear();
		for (const pending of opening) pending.reject(new OpenRefused(code));
		const routes = [...this.#routes.values()];
		this.#routes.clear();
		for (const route of routes) route.onClose(code, reason);
	}

	#receive(text: string): void {
		const raw = parseJson(text);
		const parsed = parseServerToClient(raw);
		if (!parsed.ok) {
			// Unknown types are ignored by contract; an invalid known one is the server's bug, shown loudly.
			if (parsed.reason === "invalid") console.error("pika nodes: invalid frame from the server", parsed.type);
			return;
		}
		const frame = parsed.message;
		switch (frame.type) {
			case "welcome":
				this.#attempt = 0;
				this.#transportVersion = frame.transportVersion ?? 2;
				this.#maxFrameBytes = frame.limits.maxFrameBytes;
				if (frame.attentionSeq !== undefined) {
					this.#attentionSeq = frame.attentionSeq;
				}
				this.#setStatus("open");
				this.#startV2Ping(frame.limits.heartbeatSeconds);
				return;
			case "nodes":
				// RFC-010 invariant: keep reserved `"__cloud__"` strictly out of the physical node list.
				this.#nodes = frame.items.filter((item) => item.id !== CLOUD_NODE_ID);
				this.#cloudNodePresence = extractCloudNodePresence(raw);
				this.#nodesReceived = true;
				this.#emit();
				return;
			case "cloud_conv_status":
				for (const listener of this.#cloudStatusListeners) listener(frame);
				return;
			case "attention_updated":
				if (this.#attentionSeq === undefined || frame.attentionSeq > this.#attentionSeq) {
					this.#attentionSeq = frame.attentionSeq;
				}
				for (const listener of this.#attentionUpdatedListeners) listener(frame);
				return;
			case "room_updated":
				for (const listener of this.#roomUpdatedListeners) listener(frame);
				return;
			case "bot_items_updated":
				for (const listener of this.#botItemsUpdatedListeners) listener(frame);
				return;
			case "pong":
				return;
			case "opened": {
				const pending = this.#opening.get(frame.ref);
				if (!pending) return;
				this.#opening.delete(frame.ref);
				pending.resolve(this.#route(frame.channel, frame.node));
				return;
			}
			case "refused": {
				const pending = this.#opening.get(frame.ref);
				if (!pending) return;
				this.#opening.delete(frame.ref);
				pending.reject(new OpenRefused(frame.code));
				return;
			}
			case "frame":
				this.#routes.get(frame.channel)?.onFrame(frame.body);
				return;
			case "close": {
				const route = this.#routes.get(frame.channel);
				if (!route) return;
				this.#routes.delete(frame.channel);
				route.onClose(frame.code, frame.reason);
				return;
			}
		}
	}

	#route(channel: string, node: string): ChannelRoute {
		const route: ChannelRoute = {
			channel,
			node,
			send: (body) => {
				if (this.#routes.get(channel) === route) this.#send({ type: "frame", channel, body });
			},
			close: (code, reason) => {
				if (this.#routes.get(channel) !== route) return;
				this.#routes.delete(channel);
				this.#send({ type: "close", channel, code, ...(reason ? { reason } : {}) });
			},
			maxFrameBytes: () => this.#maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
			onFrame: () => {},
			onClose: () => {},
		};
		this.#routes.set(channel, route);
		return route;
	}
}

/** `ws(s)://host{base}/api/v1/node/connect` for the page's location or configured origin. */
export function nodeSocketUrl(path: string, location: Pick<Location, "href"> = window.location): string {
	const url = new URL(path, location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}
