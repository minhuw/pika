import type { MessageChannelMain, MessagePortMain, Session, WebContents } from "electron";
import WebSocket, { type RawData } from "ws";
import { IPC_CHANNELS, type WsBridgeEvent } from "../shared/ipc";
import { isAuthorizedPikaUrl } from "./security";
import type { TokenStore } from "./tokenStore";

export const DEFAULT_WS_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WS_MAX_SOCKETS_PER_SENDER = 16;
export const DEFAULT_WS_INBOUND_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WS_INBOUND_LOW_WATER_BYTES = 512 * 1024;
export const DEFAULT_WS_OUTBOUND_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WS_HEARTBEAT_MS = 20_000;
export const DEFAULT_WS_DEAD_AFTER_MS = 45_000;
export const DEFAULT_WS_RESUME_PROBE_TIMEOUT_MS = 2_500;

const PING_FRAME = '{"type":"ping"}';

const hasHeader = (headers: Record<string, string[]>, name: string): boolean => {
	const lower = name.toLowerCase();
	return Object.keys(headers).some((k) => k.toLowerCase() === lower);
};

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) delete headers[key];
	}
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
	const lower = name.toLowerCase();
	return Object.entries(headers).find(([key]) => key.toLowerCase() === lower)?.[1];
}

export function setupNetworkAuth(
	session: Session,
	tokenStore: TokenStore,
	isAuthModeNone: () => boolean,
	devOrigin?: string | null,
): void {
	const allowedCorsOrigin = devOrigin || "app://pika";
	const defaultCorsHeaders: ReadonlyArray<[string, string[]]> = [
		["Access-Control-Allow-Origin", [allowedCorsOrigin]],
		["Access-Control-Allow-Methods", ["GET, POST, PUT, PATCH, DELETE, OPTIONS"]],
		["Access-Control-Allow-Headers", ["Authorization, Content-Type, Accept, X-Pika-Req-Id, Idempotency-Key"]],
		["Access-Control-Expose-Headers", ["X-Pika-Export-Sealed-Entry-Id, X-Pika-Export-Count, X-Pika-Export-Sha256, X-Pika-Export-Incomplete"]],
		["Vary", ["Origin"]],
	];

	session.webRequest.onBeforeSendHeaders((details, callback) => {
		const token = tokenStore.getToken();
		const target = tokenStore.getServerConfig();
		if (token && target.origin && isAuthorizedPikaUrl(details.url, target)) {
			const headers = { ...details.requestHeaders };
			deleteHeaderCaseInsensitive(headers, "authorization");
			headers.Authorization = `Bearer ${token}`;
			callback({ requestHeaders: headers });
			return;
		}
		// Without a bearer the server's CSRF check compares the page's origin with its own, and the app's page is never on the
		// server. The app vouches for it only while the server is confirmed as `--auth none`; this is asked for every request.
		// Only the app's own page is vouched for: a sandboxed document frame says `null`, any other page its own.
		if (
			!token &&
			isAuthModeNone() &&
			target.origin &&
			isAuthorizedPikaUrl(details.url, target) &&
			headerValue(details.requestHeaders, "origin") === allowedCorsOrigin
		) {
			const headers = { ...details.requestHeaders };
			for (const name of ["origin", "sec-fetch-site"]) deleteHeaderCaseInsensitive(headers, name);
			headers.Origin = target.origin;
			headers["Sec-Fetch-Site"] = "same-origin";
			callback({ requestHeaders: headers });
			return;
		}
		callback({ requestHeaders: details.requestHeaders });
	});

	session.webRequest.onHeadersReceived((details, callback) => {
		const target = tokenStore.getServerConfig();
		if (!target.origin) return callback({ responseHeaders: details.responseHeaders });
		let reqUrl: URL;
		try {
			reqUrl = new URL(details.url);
		} catch {
			return callback({ responseHeaders: details.responseHeaders });
		}
		if (reqUrl.username || reqUrl.password || reqUrl.origin !== target.origin) {
			return callback({ responseHeaders: details.responseHeaders });
		}
		const responseHeaders = { ...(details.responseHeaders ?? {}) };
		for (const [name, value] of defaultCorsHeaders) {
			if (!hasHeader(responseHeaders, name)) responseHeaders[name] = value;
		}
		callback(details.method === "OPTIONS" ? { statusLine: "HTTP/1.1 204 No Content", responseHeaders } : { responseHeaders });
	});
}

function terminateQuietly(ws: WebSocket): void {
	try {
		ws.terminate();
	} catch {
		// Ignore terminate errors.
	}
}

function closePortQuietly(port: MessagePortMain): void {
	try {
		port.close();
	} catch {
		// Ignore port close errors.
	}
}

interface PausableSocket {
	pause?: () => void;
	resume?: () => void;
}

function underlyingSocketOf(ws: WebSocket): PausableSocket | undefined {
	return (ws as unknown as { _socket?: PausableSocket })._socket;
}

function isNodeConnectPath(pathname: string): boolean {
	const clean = pathname.replace(/\/+$/, "").toLowerCase();
	return clean === "/api/v1/node/connect" || clean.endsWith("/api/v1/node/connect");
}

function rawDataToStringAndBytes(data: RawData, isBinary: boolean): { text: string; byteLength: number } {
	if (typeof data === "string") {
		return { text: isBinary ? "" : data, byteLength: Buffer.byteLength(data, "utf8") };
	}
	if (Buffer.isBuffer(data)) {
		return { text: isBinary ? "" : data.toString("utf8"), byteLength: data.length };
	}
	if (Array.isArray(data)) {
		const merged = Buffer.concat(data);
		return { text: isBinary ? "" : merged.toString("utf8"), byteLength: merged.length };
	}
	const buf = Buffer.from(data);
	return { text: isBinary ? "" : buf.toString("utf8"), byteLength: buf.length };
}

export interface WebSocketBridgeOptions {
	maxPayloadBytes?: number;
	maxSocketsPerSender?: number;
	inboundHighWaterBytes?: number;
	inboundLowWaterBytes?: number;
	maxOutboundBufferedBytes?: number;
	heartbeatMs?: number;
	deadAfterMs?: number;
	resumeProbeTimeoutMs?: number;
	enableInboundAckWithoutPort?: boolean;
	createMessageChannel?: () => MessageChannelMain;
	now?: () => number;
}

interface SocketEntry {
	id: string;
	ws: WebSocket;
	sender: WebContents;
	senderId: number;
	port?: MessagePortMain;
	isNodeConnect: boolean;
	ackEnabled: boolean;
	inflightBytes: number;
	paused: boolean;
	lastActivityAt: number;
	lastPingSentAt: number;
	resumeProbeTimer?: ReturnType<typeof setTimeout>;
}

export class WebSocketBridge {
	private readonly sockets = new Map<string, SocketEntry>();
	private readonly socketsBySender = new Map<number, Set<string>>();
	private readonly portsBySender = new Map<number, MessagePortMain>();
	private readonly trackedSenders = new Set<number>();
	private readonly fallbackSenderIds = new WeakMap<WebContents, number>();
	private nextFallbackSenderId = -1;

	private readonly maxPayloadBytes: number;
	private readonly maxSocketsPerSender: number;
	private readonly inboundHighWaterBytes: number;
	private readonly inboundLowWaterBytes: number;
	private readonly maxOutboundBufferedBytes: number;
	private readonly heartbeatMs: number;
	private readonly deadAfterMs: number;
	private readonly resumeProbeTimeoutMs: number;
	private readonly enableInboundAckWithoutPort: boolean;
	private readonly createMessageChannel?: () => MessageChannelMain;
	private readonly now: () => number;

	private keepaliveTimer?: ReturnType<typeof setInterval>;
	private suspended = false;

	constructor(
		private readonly tokenStore: TokenStore,
		private readonly onRevoked: (code: number, reason: string) => void,
		options: WebSocketBridgeOptions = {},
	) {
		this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES;
		this.maxSocketsPerSender = options.maxSocketsPerSender ?? DEFAULT_WS_MAX_SOCKETS_PER_SENDER;
		this.inboundHighWaterBytes = options.inboundHighWaterBytes ?? DEFAULT_WS_INBOUND_HIGH_WATER_BYTES;
		this.inboundLowWaterBytes = options.inboundLowWaterBytes ?? DEFAULT_WS_INBOUND_LOW_WATER_BYTES;
		this.maxOutboundBufferedBytes = options.maxOutboundBufferedBytes ?? DEFAULT_WS_OUTBOUND_MAX_BUFFERED_BYTES;
		this.heartbeatMs = options.heartbeatMs ?? DEFAULT_WS_HEARTBEAT_MS;
		this.deadAfterMs = options.deadAfterMs ?? DEFAULT_WS_DEAD_AFTER_MS;
		this.resumeProbeTimeoutMs = options.resumeProbeTimeoutMs ?? DEFAULT_WS_RESUME_PROBE_TIMEOUT_MS;
		this.enableInboundAckWithoutPort = options.enableInboundAckWithoutPort === true;
		this.createMessageChannel = options.createMessageChannel;
		this.now = options.now ?? (() => Date.now());
	}

	get size(): number {
		return this.sockets.size;
	}

	socketCountForSender(senderId: number): number {
		return this.socketsBySender.get(senderId)?.size ?? 0;
	}

	private resolveSenderId(sender: WebContents): number {
		if (typeof sender.id === "number" && Number.isFinite(sender.id)) return sender.id;
		let fallback = this.fallbackSenderIds.get(sender);
		if (fallback === undefined) {
			fallback = this.nextFallbackSenderId--;
			this.fallbackSenderIds.set(sender, fallback);
		}
		return fallback;
	}

	private trackSenderLifecycle(sender: WebContents, senderId: number): void {
		if (this.trackedSenders.has(senderId)) return;
		if (typeof sender.on !== "function") return;
		this.trackedSenders.add(senderId);

		const onDestroyed = () => {
			this.trackedSenders.delete(senderId);
			this.terminateForSender(senderId);
		};
		const onRenderProcessGone = () => {
			this.terminateForSender(senderId);
		};
		if (typeof sender.once === "function") sender.once("destroyed", onDestroyed);
		else sender.on("destroyed", onDestroyed);
		sender.on("render-process-gone", onRenderProcessGone);
		sender.on("did-start-navigation", (details, _url, isInPlace, isMainFrameArg) => {
			const isMain = typeof details?.isMainFrame === "boolean" ? details.isMainFrame : isMainFrameArg === true;
			const isSameDoc = typeof details?.isSameDocument === "boolean" ? details.isSameDocument : isInPlace === true;
			if (isMain && !isSameDoc) {
				this.terminateForSender(senderId);
			}
		});
	}

	private clearResumeProbe(entry: SocketEntry): void {
		if (entry.resumeProbeTimer !== undefined) {
			clearTimeout(entry.resumeProbeTimer);
			entry.resumeProbeTimer = undefined;
		}
	}

	private removeSocketEntry(id: string, entry?: SocketEntry): void {
		const target = entry ?? this.sockets.get(id);
		if (!target) return;
		if (this.sockets.get(id) === target) this.sockets.delete(id);
		this.clearResumeProbe(target);
		const set = this.socketsBySender.get(target.senderId);
		if (set) {
			set.delete(id);
			if (set.size === 0) this.socketsBySender.delete(target.senderId);
		}
		if (this.sockets.size === 0) this.stopKeepaliveTimer();
	}

	private sendKeepaliveProbe(entry: SocketEntry): boolean {
		if (entry.ws.readyState !== WebSocket.OPEN) return false;
		try {
			if (entry.isNodeConnect) {
				if (entry.ws.bufferedAmount >= this.maxOutboundBufferedBytes) return false;
				// RFC-006 §3.2: literal `{"type":"ping"}` matched by DO `setWebSocketAutoResponse` with 0 idle DO wakes.
				entry.ws.send(PING_FRAME);
			} else {
				entry.ws.ping();
			}
			return true;
		} catch {
			return false;
		}
	}

	private ensureKeepaliveTimer(): void {
		if (this.keepaliveTimer || this.suspended || this.sockets.size === 0) return;
		const sweepMs = Math.max(25, Math.min(5_000, Math.floor(this.heartbeatMs / 2)));
		this.keepaliveTimer = setInterval(() => this.runKeepaliveSweep(), sweepMs);
		this.keepaliveTimer.unref?.();
	}

	private stopKeepaliveTimer(): void {
		if (this.keepaliveTimer) {
			clearInterval(this.keepaliveTimer);
			this.keepaliveTimer = undefined;
		}
	}

	private runKeepaliveSweep(): void {
		if (this.suspended) return;
		if (this.sockets.size === 0) {
			this.stopKeepaliveTimer();
			return;
		}
		const now = this.now();
		for (const entry of [...this.sockets.values()]) {
			if (entry.sender.isDestroyed()) {
				this.terminateForSender(entry.senderId);
				continue;
			}
			if (entry.ws.readyState !== WebSocket.OPEN) continue;
			if (entry.resumeProbeTimer !== undefined) continue;
			if (now - entry.lastActivityAt >= this.deadAfterMs) {
				this.removeSocketEntry(entry.id, entry);
				terminateQuietly(entry.ws);
				this.emitEvent(entry.sender, entry.senderId, { id: entry.id, kind: "close", code: 1006, reason: "keepalive timeout", wasClean: false }, entry.port);
				continue;
			}
			if (now - entry.lastActivityAt >= this.heartbeatMs && now - entry.lastPingSentAt >= this.heartbeatMs) {
				entry.lastPingSentAt = now;
				if (!this.sendKeepaliveProbe(entry)) {
					this.removeSocketEntry(entry.id, entry);
					terminateQuietly(entry.ws);
					this.emitEvent(entry.sender, entry.senderId, { id: entry.id, kind: "close", code: 1006, reason: "keepalive failed", wasClean: false }, entry.port);
				}
			}
		}
	}

	/** Attaches a direct `MessageChannelMain` port to `sender` so WS traffic bypasses preload double-cloning. */
	attachPort(sender: WebContents): boolean {
		if (!this.createMessageChannel || sender.isDestroyed() || typeof sender.postMessage !== "function") return false;
		const senderId = this.resolveSenderId(sender);
		this.trackSenderLifecycle(sender, senderId);
		this.terminateForSender(senderId);

		const { port1, port2 } = this.createMessageChannel();
		this.portsBySender.set(senderId, port1);

		port1.on("message", (event) => {
			if (this.portsBySender.get(senderId) !== port1) return;
			if (sender.isDestroyed()) {
				this.terminateForSender(senderId);
				return;
			}
			const msg = event.data as Record<string, unknown> | null;
			if (!msg || typeof msg !== "object" || typeof msg.id !== "string" || !msg.id) return;
			if (msg.type === "wsOpen") {
				this.open(msg.id, String(msg.url ?? ""), sender, port1);
			} else if (msg.type === "wsSend") {
				this.send(msg.id, String(msg.data ?? ""), senderId);
			} else if (msg.type === "wsClose") {
				this.close(
					msg.id,
					typeof msg.code === "number" ? msg.code : undefined,
					typeof msg.reason === "string" ? msg.reason : undefined,
					senderId,
				);
			} else if (msg.type === "wsAck") {
				const bytes = typeof msg.bytes === "number" && Number.isFinite(msg.bytes) && msg.bytes > 0 ? msg.bytes : 0;
				if (bytes > 0) this.ack(msg.id, bytes, senderId);
			}
		});

		port1.on("close", () => {
			if (this.portsBySender.get(senderId) !== port1) return;
			this.terminateForSender(senderId);
		});

		port1.start();
		try {
			sender.postMessage(IPC_CHANNELS.wsPort, null, [port2]);
			return true;
		} catch {
			if (this.portsBySender.get(senderId) === port1) this.portsBySender.delete(senderId);
			closePortQuietly(port1);
			closePortQuietly(port2);
			return false;
		}
	}

	private failOpen(sender: WebContents, senderId: number, id: string, message: string, reason: string, port?: MessagePortMain): void {
		this.emitEvent(sender, senderId, { id, kind: "error", message }, port);
		this.emitEvent(sender, senderId, { id, kind: "close", code: 1006, reason, wasClean: false }, port);
	}

	open(id: string, url: string, sender: WebContents, port?: MessagePortMain): void {
		const senderId = this.resolveSenderId(sender);
		if (sender.isDestroyed()) {
			this.terminateForSender(senderId);
			return;
		}
		this.trackSenderLifecycle(sender, senderId);

		const existing = this.sockets.get(id);
		if (existing) {
			this.removeSocketEntry(id, existing);
			terminateQuietly(existing.ws);
		}

		const senderSockets = this.socketsBySender.get(senderId);
		if ((senderSockets?.size ?? 0) >= this.maxSocketsPerSender) {
			return this.failOpen(sender, senderId, id, "Too many concurrent WebSocket connections", "Too many WebSockets", port);
		}

		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return this.failOpen(sender, senderId, id, "Invalid WebSocket URL", "Invalid URL", port);
		}
		if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
			return this.failOpen(sender, senderId, id, "Disallowed WebSocket protocol", "Disallowed protocol", port);
		}
		const target = this.tokenStore.getServerConfig();
		if (!isAuthorizedPikaUrl(url, target)) {
			return this.failOpen(sender, senderId, id, "Disallowed WebSocket target", "Disallowed WebSocket target", port);
		}

		const token = this.tokenStore.getToken();
		// For AuthMode::None with insecure nodes enabled, align Origin with server origin.
		const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : { Origin: target.origin };
		const ws = new WebSocket(url, { headers, followRedirects: false, maxPayload: this.maxPayloadBytes });
		const now = this.now();
		const entry: SocketEntry = {
			id,
			ws,
			sender,
			senderId,
			port,
			isNodeConnect: isNodeConnectPath(parsed.pathname),
			ackEnabled: Boolean(port) || this.enableInboundAckWithoutPort,
			inflightBytes: 0,
			paused: false,
			lastActivityAt: now,
			lastPingSentAt: now,
		};

		this.sockets.set(id, entry);
		let set = this.socketsBySender.get(senderId);
		if (!set) {
			set = new Set<string>();
			this.socketsBySender.set(senderId, set);
		}
		set.add(id);

		const isCurrent = () => this.sockets.get(id) === entry;

		ws.on("open", () => {
			if (!isCurrent()) return;
			const openAt = this.now();
			entry.lastActivityAt = openAt;
			entry.lastPingSentAt = openAt;
			this.clearResumeProbe(entry);
			this.ensureKeepaliveTimer();
			this.emitEvent(sender, senderId, { id, kind: "open" }, port);
		});
		ws.on("message", (data, isBinary) => {
			if (!isCurrent()) return;
			entry.lastActivityAt = this.now();
			this.clearResumeProbe(entry);
			const { text, byteLength } = rawDataToStringAndBytes(data, isBinary);
			if (entry.ackEnabled && byteLength > 0) {
				entry.inflightBytes += byteLength;
				if (!entry.paused && entry.inflightBytes >= this.inboundHighWaterBytes) {
					underlyingSocketOf(ws)?.pause?.();
					entry.paused = true;
				}
			}
			this.emitEvent(sender, senderId, { id, kind: "message", data: text, ...(entry.ackEnabled ? { bytes: byteLength } : {}) }, port);
		});
		ws.on("pong", () => {
			if (!isCurrent()) return;
			entry.lastActivityAt = this.now();
			this.clearResumeProbe(entry);
		});
		ws.on("error", (err) => {
			if (isCurrent()) this.emitEvent(sender, senderId, { id, kind: "error", message: err.message }, port);
		});
		ws.on("close", (code, reasonBuf) => {
			if (!isCurrent()) return;
			this.removeSocketEntry(id, entry);
			const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
			this.emitEvent(sender, senderId, { id, kind: "close", code, reason, wasClean: code === 1000 }, port);
			if (code === 4401) this.onRevoked(code, reason);
		});
	}

	ack(id: string, bytes: number, expectedSenderId?: number): void {
		const entry = this.sockets.get(id);
		if (!entry || !entry.ackEnabled) return;
		if (expectedSenderId !== undefined && entry.senderId !== expectedSenderId) return;
		if (!Number.isFinite(bytes) || bytes <= 0) return;
		entry.inflightBytes = Math.max(0, entry.inflightBytes - bytes);
		if (entry.paused && entry.inflightBytes <= this.inboundLowWaterBytes) {
			underlyingSocketOf(entry.ws)?.resume?.();
			entry.paused = false;
		}
	}

	send(id: string, data: string, expectedSenderId?: number): void {
		const entry = this.sockets.get(id);
		if (!entry) return;
		if (expectedSenderId !== undefined && entry.senderId !== expectedSenderId) return;
		if (entry.sender.isDestroyed()) {
			this.terminateForSender(entry.senderId);
			return;
		}
		if (entry.ws.readyState !== WebSocket.OPEN) return;

		const byteLen = Buffer.byteLength(data, "utf8");
		if (entry.ws.bufferedAmount + byteLen > this.maxOutboundBufferedBytes) {
			this.emitEvent(entry.sender, entry.senderId, { id, kind: "error", message: "WebSocket outbound buffer limit exceeded" }, entry.port);
			terminateQuietly(entry.ws);
			return;
		}
		if (data === PING_FRAME) entry.lastPingSentAt = this.now();
		entry.ws.send(data);
	}

	close(id: string, code?: number, reason?: string, expectedSenderId?: number): void {
		const entry = this.sockets.get(id);
		if (!entry) return;
		if (expectedSenderId !== undefined && entry.senderId !== expectedSenderId) return;
		const { ws, sender, senderId, port } = entry;
		if (ws.readyState === WebSocket.CLOSED) {
			this.removeSocketEntry(id, entry);
			this.emitEvent(sender, senderId, { id, kind: "close", code: code ?? 1005, reason: reason ?? "", wasClean: code === 1000 }, port);
			return;
		}
		if (ws.readyState === WebSocket.CLOSING) return;
		try {
			if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
			else if (typeof code === "number") ws.close(code, reason ?? "");
			else ws.close();
		} catch {
			terminateQuietly(ws);
			if ((ws.readyState as number) === WebSocket.CLOSED && this.sockets.get(id) === entry) {
				this.removeSocketEntry(id, entry);
				this.emitEvent(sender, senderId, { id, kind: "close", code: 1006, reason: "", wasClean: false }, port);
			}
		}
	}

	/** Immediately terminates and removes all sockets (and direct MessagePort) owned by a `WebContents`. */
	terminateForSender(senderId: number): void {
		const ids = this.socketsBySender.get(senderId);
		if (ids) {
			for (const id of [...ids]) {
				const entry = this.sockets.get(id);
				if (!entry) continue;
				this.removeSocketEntry(id, entry);
				terminateQuietly(entry.ws);
			}
			this.socketsBySender.delete(senderId);
		}
		const port = this.portsBySender.get(senderId);
		if (port) {
			this.portsBySender.delete(senderId);
			closePortQuietly(port);
		}
		if (this.sockets.size === 0) this.stopKeepaliveTimer();
	}

	/** Pauses keepalive probing while the host OS is suspended. */
	handleSystemSuspend(): void {
		this.suspended = true;
		this.stopKeepaliveTimer();
		for (const entry of this.sockets.values()) {
			this.clearResumeProbe(entry);
		}
	}

	/**
	 * Probes all open sockets immediately on OS resume with a short pong deadline so half-open TCP
	 * sockets are terminated within seconds instead of stalling for the 45 s idle timeout.
	 */
	handleSystemResume(): void {
		this.suspended = false;
		const now = this.now();
		for (const entry of [...this.sockets.values()]) {
			if (entry.sender.isDestroyed()) {
				this.terminateForSender(entry.senderId);
				continue;
			}
			this.clearResumeProbe(entry);
			entry.lastActivityAt = now;
			const state = entry.ws.readyState;
			if (state === WebSocket.OPEN || state === WebSocket.CONNECTING) {
				entry.resumeProbeTimer = setTimeout(() => {
					if (this.sockets.get(entry.id) !== entry) return;
					entry.resumeProbeTimer = undefined;
					terminateQuietly(entry.ws);
				}, this.resumeProbeTimeoutMs);
				entry.resumeProbeTimer.unref?.();
				if (state === WebSocket.OPEN) {
					entry.lastPingSentAt = now;
					if (!this.sendKeepaliveProbe(entry)) {
						this.clearResumeProbe(entry);
						terminateQuietly(entry.ws);
					}
				}
			}
		}
		if (this.sockets.size > 0) this.ensureKeepaliveTimer();
	}

	closeAll(code = 1000, reason = "session ended"): void {
		this.stopKeepaliveTimer();
		for (const id of [...this.sockets.keys()]) this.close(id, code, reason);
	}

	private emitEvent(sender: WebContents, senderId: number, event: WsBridgeEvent, port?: MessagePortMain): void {
		if (sender.isDestroyed()) {
			this.terminateForSender(senderId);
			return;
		}
		try {
			if (port) port.postMessage(event);
			else sender.send(IPC_CHANNELS.wsEvent, event);
		} catch {
			this.terminateForSender(senderId);
		}
	}
}
