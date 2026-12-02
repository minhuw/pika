/**
 * Zero-display CDP `BrowserTab` manager and `Human Browser Lease` coordination (RFC-005 §3.4 & §3.6).
 *
 * Connects strictly to loopback (`127.0.0.1` / `localhost` / `::1`) `agent-browser` CDP endpoints owned
 * by known `agentId` sessions, streams `<= 256 KiB` JPEG frames at `<= 12 fps` over Plane 1 (`NodeSocket`)
 * or opportunistically over Plane 2 (`pika-browser/1`), isolates slow/frozen viewers with per-viewer credit
 * windows and non-blocking `Page.screencastFrameAck` timeouts, and enforces full-surface drain-then-fence
 * takeover privacy via atomic `$PIKA_NODE_HOME/run/leases/browser-<sessionId>.json` lease files.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type BrowserInputEvent, type ClientRole, type ControlMode, LIMITS, type NodeEvent, type Results } from "@pika/protocol/protocol";
import WebSocket from "ws";
import { NodeError } from "./errors.ts";
import { type Paths, writeAtomic } from "./paths.ts";

export const BROWSER_LEASE_TTL_MS = 5 * 60_000;
export const BROWSER_LEASE_DRAIN_MS = 3_000;
export const BROWSER_ACK_TIMEOUT_MS = 1_500;
export const BROWSER_VIEWER_CREDITS = 2;

const MAX_BROWSER_FPS = 12;
const MIN_FRAME_INTERVAL_MS = Math.ceil(1_000 / MAX_BROWSER_FPS);
const DEFAULT_MAX_WIDTH = 1_280;
const DEFAULT_MAX_HEIGHT = 800;
const DEFAULT_QUALITY = 75;
const MIN_QUALITY = 10;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 200;
const CDP_REQUEST_TIMEOUT_MS = 10_000;

export interface BrowserPeer {
	readonly name: string;
	readonly closed: boolean;
	readonly channelId?: string;
	readonly clientFingerprint?: string;
	readonly clientLabel?: string;
	readonly role?: ClientRole;
	send(message: NodeEvent): void;
}

export interface BrowserLeaseRecord {
	active: boolean;
	sessionId: string;
	browserSession: string;
	holderFingerprint?: string;
	holderLabel?: string;
	acquiredAt?: number;
	expiresAt?: number;
	reason?: string;
}

export interface BrowserCdpClient {
	send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
	onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void;
	close(): void;
}

export interface BrowserManagerOptions {
	paths: Paths;
	resolveAgent: (agentId: string) => { agentId: string; sessionId: string; cdpUrl?: string } | undefined;
	drainAgentBrowserCalls?: (sessionId: string, timeoutMs: number) => Promise<void>;
	onLeaseChanged?: (sessionId: string, lease: BrowserLeaseRecord | undefined) => void;
	sendRtcBrowserFrame?: (peer: BrowserPeer, frame: Extract<NodeEvent, { type: "browser.frame" }>) => boolean;
	connectCdp?: (wsUrl: string) => Promise<BrowserCdpClient>;
	discoverCdpTarget?: (sessionId: string) => Promise<{ wsUrl: string; url?: string; title?: string } | undefined>;
	log?: (line: string) => void;
}

interface ViewerState {
	peer: BrowserPeer;
	credits: number;
	inFlightSeqs: Set<number>;
	lastAckedSeq: number;
}

interface PendingCdpAck {
	frameSeq: number;
	cdpSessionId: number;
	acked: boolean;
	timer: NodeJS.Timeout | undefined;
}

interface BrowserSession {
	agentId: string;
	sessionId: string;
	cdp: BrowserCdpClient;
	unsubscribeEvent: () => void;
	viewers: Map<BrowserPeer, ViewerState>;
	pendingAcks: Map<number, PendingCdpAck>;
	frameSeq: number;
	lastDeliveredAt: number | undefined;
	maxWidth: number;
	maxHeight: number;
	quality: number;
	width: number | undefined;
	height: number | undefined;
	url: string | undefined;
	title: string | undefined;
	reconfiguring: boolean;
	closed: boolean;
}

interface ActiveLease {
	agentId: string;
	sessionId: string;
	leasePath: string;
	holderPeer: BrowserPeer;
	record: BrowserLeaseRecord;
	readyForInput: boolean;
	nonce: number;
	expiryTimer: NodeJS.Timeout | undefined;
}

function sanitizeLeaseSegment(raw: string): string {
	return raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
}

function toBrowserSessionName(sessionId: string): string {
	return sessionId.startsWith("pi-") ? sessionId : `pi-${sessionId}`;
}

function isLoopbackHostname(hostname: string): boolean {
	const normalized = hostname.toLowerCase();
	return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function assertLoopbackCdpUrl(rawUrl: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new NodeError("permission_denied", `invalid CDP URL: ${rawUrl}`);
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new NodeError("permission_denied", `unsupported CDP URL protocol: ${parsed.protocol}`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new NodeError("permission_denied", "CDP URL must not contain embedded credentials");
	}
	if (!isLoopbackHostname(parsed.hostname)) {
		throw new NodeError("permission_denied", `non-loopback CDP URL is forbidden: ${parsed.hostname}`);
	}
	return parsed;
}

function base64DecodedBytes(b64: string): number {
	const trimmed = b64.replace(/=+$/, "");
	return Math.floor((trimmed.length * 3) / 4);
}

async function awaitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			promise,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

class WebSocketBrowserCdpClient implements BrowserCdpClient {
	#ws: WebSocket;
	#nextId = 1;
	#pending = new Map<
		number,
		{ resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();
	#listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
	#closed = false;

	constructor(ws: WebSocket) {
		this.#ws = ws;
		ws.on("message", (raw) => {
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(raw.toString()) as Record<string, unknown>;
			} catch {
				return;
			}
			if (typeof msg.id === "number") {
				const pending = this.#pending.get(msg.id);
				if (!pending) return;
				this.#pending.delete(msg.id);
				clearTimeout(pending.timer);
				const err = msg.error as { message?: unknown } | undefined;
				if (err && typeof err === "object") {
					pending.reject(new Error(typeof err.message === "string" ? err.message : "CDP error"));
				} else {
					pending.resolve((msg.result as Record<string, unknown> | undefined) ?? {});
				}
				return;
			}
			if (typeof msg.method === "string") {
				const params = (msg.params as Record<string, unknown> | undefined) ?? {};
				for (const listener of [...this.#listeners]) {
					try {
						listener(msg.method, params);
					} catch {
						// Isolate listener errors.
					}
				}
			}
		});
		ws.on("close", () => this.#rejectAll(new Error("CDP WebSocket closed")));
		ws.on("error", (error) => this.#rejectAll(error instanceof Error ? error : new Error(String(error))));
	}

	send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error("CDP WebSocket is not open"));
		}
		const id = this.#nextId++;
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#pending.delete(id);
				reject(new Error(`CDP request timed out: ${method}`));
			}, CDP_REQUEST_TIMEOUT_MS);
			timer.unref?.();
			this.#pending.set(id, { resolve, reject, timer });
			try {
				this.#ws.send(JSON.stringify({ id, method, params: params ?? {} }));
			} catch (error) {
				clearTimeout(timer);
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#rejectAll(new Error("CDP client closed"));
		try {
			this.#ws.close();
		} catch {
			// Ignore close errors.
		}
	}

	#rejectAll(error: Error): void {
		for (const [, pending] of this.#pending) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.#pending.clear();
	}
}

async function defaultConnectCdp(wsUrl: string): Promise<BrowserCdpClient> {
	const parsed = assertLoopbackCdpUrl(wsUrl);
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
		throw new NodeError("permission_denied", `expected ws(s) CDP URL, got ${parsed.protocol}`);
	}
	return await new Promise<BrowserCdpClient>((resolve, reject) => {
		const ws = new WebSocket(parsed.toString());
		const onOpen = () => {
			ws.off("error", onError);
			resolve(new WebSocketBrowserCdpClient(ws));
		};
		const onError = (error: Error) => {
			ws.off("open", onOpen);
			reject(new NodeError("io", `failed to connect to CDP target: ${error.message}`));
		};
		ws.once("open", onOpen);
		ws.once("error", onError);
	});
}

async function queryLoopbackCdpHttpTarget(
	baseHttpUrl: URL,
	browserSession: string,
): Promise<{ wsUrl: string; url?: string; title?: string } | undefined> {
	const listUrl = new URL("/json/list", baseHttpUrl);
	const response = await fetch(listUrl.toString());
	if (!response.ok) return undefined;
	const targets = (await response.json()) as Array<{
		type?: string;
		url?: string;
		title?: string;
		webSocketDebuggerUrl?: string;
	}>;
	if (!Array.isArray(targets)) return undefined;
	const pages = targets.filter((t) => typeof t?.webSocketDebuggerUrl === "string" && (t.type === "page" || !t.type));
	const preferred = pages.find((t) => t.title?.includes(browserSession) || t.url?.includes(browserSession)) ?? pages[0];
	if (!preferred?.webSocketDebuggerUrl) return undefined;
	assertLoopbackCdpUrl(preferred.webSocketDebuggerUrl);
	return {
		wsUrl: preferred.webSocketDebuggerUrl,
		...(typeof preferred.url === "string" ? { url: preferred.url } : {}),
		...(typeof preferred.title === "string" ? { title: preferred.title } : {}),
	};
}

export class BrowserManager {
	#options: BrowserManagerOptions;
	#log: (line: string) => void;
	#sessions = new Map<string, BrowserSession>();
	#connecting = new Map<string, Promise<BrowserSession>>();
	#leases = new Map<string, ActiveLease>();
	#leaseNonce = 0;

	constructor(options: BrowserManagerOptions) {
		this.#options = options;
		this.#log = options.log ?? (() => {});
	}

	async attach(
		peer: BrowserPeer,
		params: { agentId: string; maxWidth?: number; maxHeight?: number; quality?: number },
	): Promise<Results["browser.attach"]> {
		const resolved = this.#options.resolveAgent(params.agentId);
		if (!resolved) {
			throw new NodeError("not_found", `unknown or unowned agent: ${params.agentId}`);
		}

		let session = this.#sessions.get(params.agentId);
		if (!session) {
			let pending = this.#connecting.get(params.agentId);
			if (!pending) {
				pending = this.#openSession(resolved, params);
				this.#connecting.set(params.agentId, pending);
			}
			try {
				session = await pending;
			} finally {
				if (this.#connecting.get(params.agentId) === pending) {
					this.#connecting.delete(params.agentId);
				}
			}
		}

		if (session.closed) {
			throw new NodeError("io", `browser session closed during attach: ${params.agentId}`);
		}

		if (!session.viewers.has(peer)) {
			session.viewers.set(peer, {
				peer,
				credits: BROWSER_VIEWER_CREDITS,
				inFlightSeqs: new Set<number>(),
				lastAckedSeq: 0,
			});
		}

		const lease = this.#getValidLease(resolved.sessionId);
		const leaseHeldBySelf = lease ? this.#isLeaseHeldByPeer(lease, peer) : false;

		return {
			agentId: params.agentId,
			attached: true,
			mode: "view_only",
			...(session.width !== undefined ? { width: session.width } : {}),
			...(session.height !== undefined ? { height: session.height } : {}),
			...(session.url !== undefined ? { url: session.url } : {}),
			...(session.title !== undefined ? { title: session.title } : {}),
			leaseActive: Boolean(lease?.record.active),
			leaseHeldBySelf,
		};
	}

	detach(peer: BrowserPeer, agentId: string): void {
		const session = this.#sessions.get(agentId);
		if (!session) {
			const resolved = this.#options.resolveAgent(agentId);
			if (resolved) {
				const lease = this.#leases.get(resolved.sessionId);
				if (lease && this.#isLeaseHeldByPeer(lease, peer)) {
					this.#releaseLease(resolved.sessionId, "viewer_detached");
				}
			}
			return;
		}

		session.viewers.delete(peer);
		const lease = this.#leases.get(session.sessionId);
		if (lease && this.#isLeaseHeldByPeer(lease, peer)) {
			this.#releaseLease(session.sessionId, "viewer_detached");
		}

		if (session.viewers.size === 0) {
			this.#closeSession(session);
		}
	}

	detachPeer(peer: BrowserPeer): void {
		for (const [agentId, session] of [...this.#sessions]) {
			if (session.viewers.has(peer)) {
				this.detach(peer, agentId);
			}
		}
		for (const [sessionId, lease] of [...this.#leases]) {
			if (this.#isLeaseHeldByPeer(lease, peer)) {
				this.#releaseLease(sessionId, "viewer_detached");
			}
		}
	}

	ack(peer: BrowserPeer, agentId: string, frameSeq: number): void {
		const session = this.#sessions.get(agentId);
		if (!session || session.closed) return;
		const viewer = session.viewers.get(peer);
		if (!viewer) return;

		let restored = 0;
		for (const seq of [...viewer.inFlightSeqs]) {
			if (seq <= frameSeq) {
				viewer.inFlightSeqs.delete(seq);
				restored++;
			}
		}
		if (restored > 0) {
			viewer.credits = Math.min(BROWSER_VIEWER_CREDITS, viewer.credits + restored);
		} else if (frameSeq > viewer.lastAckedSeq && viewer.credits < BROWSER_VIEWER_CREDITS) {
			viewer.credits = Math.min(BROWSER_VIEWER_CREDITS, viewer.credits + 1);
		}
		if (frameSeq > viewer.lastAckedSeq) {
			viewer.lastAckedSeq = frameSeq;
		}

		for (const [pendingSeq, pending] of [...session.pendingAcks]) {
			if (pendingSeq <= frameSeq) {
				this.#ackCdpFrame(session, pending);
			}
		}
	}

	async control(
		peer: BrowserPeer,
		params: { agentId: string; mode: ControlMode; pauseRun?: boolean },
	): Promise<Results["browser.control"]> {
		const resolved = this.#options.resolveAgent(params.agentId);
		if (!resolved) {
			throw new NodeError("not_found", `unknown or unowned agent: ${params.agentId}`);
		}
		const { sessionId } = resolved;

		if (params.mode === "view_only") {
			const existing = this.#getValidLease(sessionId);
			if (existing && !this.#isLeaseHeldByPeer(existing, peer)) {
				throw new NodeError("permission_denied", "interactive browser lease is held by another viewer");
			}
			if (existing) {
				this.#releaseLease(sessionId, "released");
			} else {
				this.#broadcastLeaseState(
					params.agentId,
					{
						type: "browser.lease_state",
						agentId: params.agentId,
						mode: "view_only",
						active: false,
						reason: "released",
					},
					peer,
				);
			}
			return { agentId: params.agentId, mode: "view_only" };
		}

		// mode === "interactive"
		const existing = this.#getValidLease(sessionId);
		if (existing && !this.#isLeaseHeldByPeer(existing, peer)) {
			throw new NodeError("busy", "another viewer already holds interactive browser control");
		}
		if (existing?.expiryTimer !== undefined) {
			clearTimeout(existing.expiryTimer);
		}

		const now = Date.now();
		const expiresAt = now + BROWSER_LEASE_TTL_MS;
		const record: BrowserLeaseRecord = {
			active: true,
			sessionId,
			browserSession: toBrowserSessionName(sessionId),
			...(peer.clientFingerprint ? { holderFingerprint: peer.clientFingerprint } : {}),
			...(peer.clientLabel ? { holderLabel: peer.clientLabel } : {}),
			acquiredAt: now,
			expiresAt,
		};

		const leasePath = this.#leasePath(sessionId);
		writeAtomic(leasePath, `${JSON.stringify(record, null, 2)}\n`, 0o600);

		const nonce = ++this.#leaseNonce;
		const lease: ActiveLease = {
			agentId: params.agentId,
			sessionId,
			leasePath,
			holderPeer: peer,
			record,
			readyForInput: false,
			nonce,
			expiryTimer: undefined,
		};
		this.#leases.set(sessionId, lease);

		// Fence immediately so no new agent_browser calls start while in-flight calls drain.
		this.#options.onLeaseChanged?.(sessionId, { ...record });

		if (this.#options.drainAgentBrowserCalls) {
			await awaitWithTimeout(this.#options.drainAgentBrowserCalls(sessionId, BROWSER_LEASE_DRAIN_MS), BROWSER_LEASE_DRAIN_MS);
		}

		const current = this.#leases.get(sessionId);
		if (!current || current.nonce !== nonce || peer.closed) {
			throw new NodeError("permission_denied", "browser lease was revoked before control became active");
		}

		current.readyForInput = true;
		this.#armLeaseExpiry(current);

		this.#broadcastLeaseState(
			params.agentId,
			{
				type: "browser.lease_state",
				agentId: params.agentId,
				mode: "interactive",
				active: true,
				...(record.holderFingerprint ? { holderFingerprint: record.holderFingerprint } : {}),
				...(record.holderLabel ? { holderLabel: record.holderLabel } : {}),
				expiresAt: record.expiresAt,
			},
			peer,
		);

		const leaseHolder = record.holderLabel ?? record.holderFingerprint;
		return {
			agentId: params.agentId,
			mode: "interactive",
			...(leaseHolder ? { leaseHolder } : {}),
			expiresAt: record.expiresAt,
		};
	}

	async input(peer: BrowserPeer, agentId: string, event: BrowserInputEvent): Promise<void> {
		const session = this.#sessions.get(agentId);
		const resolved = this.#options.resolveAgent(agentId);
		if (!resolved || !session || session.closed) {
			throw new NodeError("not_found", `no active browser session for agent: ${agentId}`);
		}

		const lease = this.#getValidLease(resolved.sessionId);
		if (!lease?.readyForInput || !this.#isLeaseHeldByPeer(lease, peer)) {
			throw new NodeError("permission_denied", "interactive browser lease is required for input");
		}

		this.#refreshLeaseActivity(lease);

		if (event.kind === "mouse") {
			const modifiers = event.modifiers ?? 0;
			const button = event.button ?? "left";
			const clickCount = event.clickCount ?? 1;
			if (event.action === "move") {
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: "mouseMoved",
					x: event.x,
					y: event.y,
					modifiers,
				});
			} else if (event.action === "down") {
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: "mousePressed",
					x: event.x,
					y: event.y,
					button,
					clickCount,
					modifiers,
				});
			} else if (event.action === "up") {
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: "mouseReleased",
					x: event.x,
					y: event.y,
					button,
					clickCount,
					modifiers,
				});
			} else if (event.action === "click") {
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: "mousePressed",
					x: event.x,
					y: event.y,
					button,
					clickCount,
					modifiers,
				});
				await session.cdp.send("Input.dispatchMouseEvent", {
					type: "mouseReleased",
					x: event.x,
					y: event.y,
					button,
					clickCount,
					modifiers,
				});
			}
			return;
		}

		if (event.kind === "wheel") {
			await session.cdp.send("Input.dispatchMouseEvent", {
				type: "mouseWheel",
				x: event.x,
				y: event.y,
				deltaX: event.deltaX,
				deltaY: event.deltaY,
				modifiers: event.modifiers ?? 0,
			});
			return;
		}

		if (event.kind === "key") {
			const modifiers = event.modifiers ?? 0;
			if (event.action === "down") {
				await session.cdp.send("Input.dispatchKeyEvent", {
					type: "keyDown",
					key: event.key,
					...(event.code ? { code: event.code } : {}),
					...(event.text !== undefined ? { text: event.text } : {}),
					modifiers,
				});
			} else if (event.action === "up") {
				await session.cdp.send("Input.dispatchKeyEvent", {
					type: "keyUp",
					key: event.key,
					...(event.code ? { code: event.code } : {}),
					modifiers,
				});
			} else if (event.action === "char") {
				await session.cdp.send("Input.dispatchKeyEvent", {
					type: "char",
					key: event.key,
					...(event.code ? { code: event.code } : {}),
					text: event.text ?? event.key,
					modifiers,
				});
			}
			return;
		}

		if (event.kind === "navigate") {
			if (event.action === "goto") {
				if (!event.url) {
					throw new NodeError("invalid", "navigate goto requires url");
				}
				await session.cdp.send("Page.navigate", { url: event.url });
			} else if (event.action === "reload") {
				await session.cdp.send("Page.reload", {});
			} else if (event.action === "back" || event.action === "forward") {
				const history = await session.cdp.send("Page.getNavigationHistory", {});
				const currentIndex = typeof history.currentIndex === "number" ? history.currentIndex : -1;
				const entries = Array.isArray(history.entries) ? (history.entries as Array<{ id?: number }>) : [];
				const targetIndex = event.action === "back" ? currentIndex - 1 : currentIndex + 1;
				const entry = targetIndex >= 0 && targetIndex < entries.length ? entries[targetIndex] : undefined;
				if (entry && typeof entry.id === "number") {
					await session.cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id });
				}
			}
		}
	}

	revokeFingerprint(fingerprint: string, reason: string): void {
		for (const [sessionId, lease] of [...this.#leases]) {
			if (lease.record.holderFingerprint === fingerprint || lease.holderPeer.clientFingerprint === fingerprint) {
				this.#releaseLease(sessionId, reason);
			}
		}
		for (const [agentId, session] of [...this.#sessions]) {
			for (const viewerPeer of [...session.viewers.keys()]) {
				if (viewerPeer.clientFingerprint === fingerprint) {
					this.detach(viewerPeer, agentId);
				}
			}
		}
	}

	suspendChannel(channelId: string, reason: string): void {
		for (const [sessionId, lease] of [...this.#leases]) {
			if (lease.holderPeer.channelId === channelId) {
				this.#releaseLease(sessionId, reason);
			}
		}
		for (const [agentId, session] of [...this.#sessions]) {
			for (const viewerPeer of [...session.viewers.keys()]) {
				if (viewerPeer.channelId === channelId) {
					this.detach(viewerPeer, agentId);
				}
			}
		}
	}

	getActiveLease(sessionId: string): BrowserLeaseRecord | undefined {
		const lease = this.#getValidLease(sessionId);
		return lease ? { ...lease.record } : undefined;
	}

	getAllActiveLeases(): Map<string, BrowserLeaseRecord> {
		const result = new Map<string, BrowserLeaseRecord>();
		for (const sessionId of [...this.#leases.keys()]) {
			const lease = this.#getValidLease(sessionId);
			if (lease) {
				result.set(sessionId, { ...lease.record });
			}
		}
		return result;
	}

	dispose(): void {
		for (const sessionId of [...this.#leases.keys()]) {
			this.#releaseLease(sessionId, "disposed");
		}
		for (const session of [...this.#sessions.values()]) {
			this.#closeSession(session);
		}
		this.#sessions.clear();
		this.#connecting.clear();
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internals

	#leasePath(sessionId: string): string {
		return join(this.#options.paths.leasesDir, `browser-${sanitizeLeaseSegment(sessionId)}.json`);
	}

	#isLeaseHeldByPeer(lease: ActiveLease, peer: BrowserPeer): boolean {
		if (lease.holderPeer === peer) return true;
		if (peer.clientFingerprint && lease.record.holderFingerprint && peer.clientFingerprint === lease.record.holderFingerprint) {
			if (!peer.channelId || !lease.holderPeer.channelId || peer.channelId === lease.holderPeer.channelId) {
				return true;
			}
		}
		return false;
	}

	#getValidLease(sessionId: string): ActiveLease | undefined {
		const lease = this.#leases.get(sessionId);
		if (!lease) return undefined;
		if (lease.record.expiresAt !== undefined && lease.record.expiresAt <= Date.now()) {
			this.#releaseLease(sessionId, "expired");
			return undefined;
		}
		return lease;
	}

	#armLeaseExpiry(lease: ActiveLease): void {
		if (lease.expiryTimer !== undefined) {
			clearTimeout(lease.expiryTimer);
		}
		const delay = Math.max(0, (lease.record.expiresAt ?? Date.now() + BROWSER_LEASE_TTL_MS) - Date.now());
		const timer = setTimeout(() => {
			const current = this.#leases.get(lease.sessionId);
			if (current && current.nonce === lease.nonce) {
				this.#releaseLease(lease.sessionId, "expired");
			}
		}, delay);
		timer.unref?.();
		lease.expiryTimer = timer;
	}

	#refreshLeaseActivity(lease: ActiveLease): void {
		const nextExpiry = Date.now() + BROWSER_LEASE_TTL_MS;
		lease.record = {
			...lease.record,
			expiresAt: nextExpiry,
		};
		writeAtomic(lease.leasePath, `${JSON.stringify(lease.record, null, 2)}\n`, 0o600);
		this.#armLeaseExpiry(lease);
	}

	#releaseLease(sessionId: string, reason: string): void {
		const lease = this.#leases.get(sessionId);
		if (!lease) return;
		this.#leases.delete(sessionId);
		if (lease.expiryTimer !== undefined) {
			clearTimeout(lease.expiryTimer);
			lease.expiryTimer = undefined;
		}
		try {
			rmSync(lease.leasePath, { force: true });
		} catch {
			// Ignore ENOENT / unlink races.
		}
		this.#options.onLeaseChanged?.(sessionId, undefined);
		this.#broadcastLeaseState(
			lease.agentId,
			{
				type: "browser.lease_state",
				agentId: lease.agentId,
				mode: "view_only",
				active: false,
				reason,
			},
			lease.holderPeer,
		);
	}

	#broadcastLeaseState(agentId: string, event: Extract<NodeEvent, { type: "browser.lease_state" }>, extraPeer?: BrowserPeer): void {
		const notified = new Set<BrowserPeer>();
		const session = this.#sessions.get(agentId);
		if (session) {
			for (const viewerPeer of session.viewers.keys()) {
				notified.add(viewerPeer);
				if (!viewerPeer.closed) {
					viewerPeer.send(event);
				}
			}
		}
		if (extraPeer && !notified.has(extraPeer) && !extraPeer.closed) {
			extraPeer.send(event);
		}
	}

	async #discoverTarget(resolved: {
		agentId: string;
		sessionId: string;
		cdpUrl?: string;
	}): Promise<{ wsUrl: string; url?: string; title?: string }> {
		const browserSession = toBrowserSessionName(resolved.sessionId);

		if (resolved.cdpUrl) {
			const parsed = assertLoopbackCdpUrl(resolved.cdpUrl);
			if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
				return { wsUrl: parsed.toString() };
			}
			const discovered = await queryLoopbackCdpHttpTarget(parsed, browserSession);
			if (!discovered) {
				throw new NodeError("not_found", `no loopback CDP page target at ${resolved.cdpUrl}`);
			}
			return discovered;
		}

		if (this.#options.discoverCdpTarget) {
			const discovered = await this.#options.discoverCdpTarget(resolved.sessionId);
			if (!discovered) {
				throw new NodeError("not_found", `no active browser CDP target for agent ${resolved.agentId}`);
			}
			assertLoopbackCdpUrl(discovered.wsUrl);
			return discovered;
		}

		// Fallback: read agent-browser's loopback CDP record at $PIKA_NODE_HOME/run/browsers/<sessionId>.json.
		const browsersDir = join(this.#options.paths.run, "browsers");
		const candidates = [
			join(browsersDir, `${sanitizeLeaseSegment(resolved.sessionId)}.json`),
			join(browsersDir, `${sanitizeLeaseSegment(browserSession)}.json`),
		];
		for (const filePath of candidates) {
			if (!existsSync(filePath)) continue;
			let raw: Record<string, unknown>;
			try {
				raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (typeof raw.wsUrl === "string") {
				assertLoopbackCdpUrl(raw.wsUrl);
				return { wsUrl: raw.wsUrl };
			}
			const host = typeof raw.host === "string" ? raw.host : "127.0.0.1";
			const port = typeof raw.port === "number" ? raw.port : 0;
			if (!isLoopbackHostname(host)) {
				throw new NodeError("permission_denied", `non-loopback CDP host in browser record: ${host}`);
			}
			if (port > 0) {
				const base = assertLoopbackCdpUrl(`http://${host}:${port}`);
				const target = await queryLoopbackCdpHttpTarget(base, browserSession);
				if (target) return target;
			}
		}

		throw new NodeError("not_found", `no active browser CDP target for agent ${resolved.agentId}`);
	}

	async #openSession(
		resolved: { agentId: string; sessionId: string; cdpUrl?: string },
		params: { maxWidth?: number; maxHeight?: number; quality?: number },
	): Promise<BrowserSession> {
		const target = await this.#discoverTarget(resolved);
		const parsedWs = assertLoopbackCdpUrl(target.wsUrl);
		if (parsedWs.protocol !== "ws:" && parsedWs.protocol !== "wss:") {
			throw new NodeError("permission_denied", `CDP target must be a ws(s) loopback URL: ${target.wsUrl}`);
		}

		const connect = this.#options.connectCdp ?? defaultConnectCdp;
		const cdp = await connect(parsedWs.toString());

		const maxWidth = params.maxWidth ?? DEFAULT_MAX_WIDTH;
		const maxHeight = params.maxHeight ?? DEFAULT_MAX_HEIGHT;
		const quality = params.quality ?? DEFAULT_QUALITY;

		const session: BrowserSession = {
			agentId: resolved.agentId,
			sessionId: resolved.sessionId,
			cdp,
			unsubscribeEvent: () => {},
			viewers: new Map<BrowserPeer, ViewerState>(),
			pendingAcks: new Map<number, PendingCdpAck>(),
			frameSeq: 0,
			lastDeliveredAt: undefined,
			maxWidth,
			maxHeight,
			quality,
			width: undefined,
			height: undefined,
			url: target.url,
			title: target.title,
			reconfiguring: false,
			closed: false,
		};

		session.unsubscribeEvent = cdp.onEvent((method, eventParams) => {
			if (method === "Page.screencastFrame") {
				this.#onScreencastFrame(session, eventParams);
			} else if (method === "Page.frameNavigated") {
				const frame = eventParams.frame as { url?: unknown } | undefined;
				if (frame && typeof frame.url === "string") {
					session.url = frame.url;
				}
			}
		});

		try {
			await cdp.send("Page.startScreencast", {
				format: "jpeg",
				quality,
				maxWidth,
				maxHeight,
				everyNthFrame: 1,
			});
		} catch (error) {
			session.closed = true;
			session.unsubscribeEvent();
			cdp.close();
			throw error;
		}

		this.#sessions.set(resolved.agentId, session);
		return session;
	}

	#onScreencastFrame(session: BrowserSession, params: Record<string, unknown>): void {
		if (session.closed) return;
		const data = typeof params.data === "string" ? params.data : "";
		const cdpSessionId = typeof params.sessionId === "number" ? params.sessionId : 0;

		// Remove closed viewers opportunistically.
		for (const viewerPeer of [...session.viewers.keys()]) {
			if (viewerPeer.closed) {
				this.detach(viewerPeer, session.agentId);
			}
		}
		if (session.closed || session.viewers.size === 0) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		if (!data) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		// Enforce <= 256 KiB cap: step JPEG quality (and dimensions if already at min quality) down and drop oversized frames.
		const byteLength = base64DecodedBytes(data);
		if (byteLength > LIMITS.maxBrowserFrameBytes) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			this.#stepDownQuality(session, byteLength);
			return;
		}

		// Enforce <= 12 fps pacing.
		const now = Date.now();
		if (session.lastDeliveredAt !== undefined && now - session.lastDeliveredAt < MIN_FRAME_INTERVAL_MS) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: cdpSessionId }).catch(() => {});
			return;
		}

		const metadata = (params.metadata as Record<string, unknown> | undefined) ?? {};
		const width = Math.max(
			1,
			Math.min(
				8_192,
				Math.round(
					typeof metadata.deviceWidth === "number" && metadata.deviceWidth > 0 ? metadata.deviceWidth : (session.width ?? session.maxWidth),
				),
			),
		);
		const height = Math.max(
			1,
			Math.min(
				8_192,
				Math.round(
					typeof metadata.deviceHeight === "number" && metadata.deviceHeight > 0
						? metadata.deviceHeight
						: (session.height ?? session.maxHeight),
				),
			),
		);
		session.width = width;
		session.height = height;

		const frameSeq = ++session.frameSeq;
		session.lastDeliveredAt = now;

		const frame: Extract<NodeEvent, { type: "browser.frame" }> = {
			type: "browser.frame",
			agentId: session.agentId,
			frameSeq,
			mimeType: "image/jpeg",
			data,
			width,
			height,
			timestamp: now,
			...(session.url !== undefined ? { url: session.url } : {}),
			...(session.title !== undefined ? { title: session.title } : {}),
		};

		for (const viewer of session.viewers.values()) {
			if (viewer.peer.closed || viewer.credits <= 0) {
				// Skip frozen/unacked viewers so fast viewers never stall.
				continue;
			}
			viewer.credits -= 1;
			viewer.inFlightSeqs.add(frameSeq);
			const deliveredViaRtc = this.#options.sendRtcBrowserFrame?.(viewer.peer, frame) ?? false;
			if (!deliveredViaRtc) {
				viewer.peer.send(frame);
			}
		}

		// Arm non-blocking 1,500 ms CDP ack timeout while >= 1 active viewer remains.
		const pending: PendingCdpAck = {
			frameSeq,
			cdpSessionId,
			acked: false,
			timer: undefined,
		};
		pending.timer = setTimeout(() => {
			if (!session.closed && session.viewers.size >= 1) {
				this.#ackCdpFrame(session, pending);
			}
		}, BROWSER_ACK_TIMEOUT_MS);
		pending.timer.unref?.();
		session.pendingAcks.set(frameSeq, pending);
	}

	#ackCdpFrame(session: BrowserSession, pending: PendingCdpAck): void {
		if (pending.acked) return;
		pending.acked = true;
		if (pending.timer !== undefined) {
			clearTimeout(pending.timer);
			pending.timer = undefined;
		}
		session.pendingAcks.delete(pending.frameSeq);
		if (!session.closed) {
			void session.cdp.send("Page.screencastFrameAck", { sessionId: pending.cdpSessionId }).catch(() => {});
		}
	}

	#stepDownQuality(session: BrowserSession, byteLength: number): void {
		if (session.reconfiguring || session.closed) return;
		let nextQuality = session.quality;
		let nextWidth = session.maxWidth;
		let nextHeight = session.maxHeight;

		if (session.quality > MIN_QUALITY) {
			nextQuality = Math.max(MIN_QUALITY, Math.floor(session.quality * 0.7));
			if (nextQuality === session.quality) nextQuality = Math.max(MIN_QUALITY, session.quality - 10);
		} else {
			nextWidth = Math.max(MIN_WIDTH, Math.floor(session.maxWidth * 0.75));
			nextHeight = Math.max(MIN_HEIGHT, Math.floor(session.maxHeight * 0.75));
		}

		if (nextQuality === session.quality && nextWidth === session.maxWidth && nextHeight === session.maxHeight) {
			this.#log(`browser[${session.agentId}]: dropped oversized frame (${byteLength} bytes) at minimum quality`);
			return;
		}

		session.quality = nextQuality;
		session.maxWidth = nextWidth;
		session.maxHeight = nextHeight;
		session.reconfiguring = true;
		this.#log(
			`browser[${session.agentId}]: frame ${byteLength}B > ${LIMITS.maxBrowserFrameBytes}B; stepping screencast to q=${nextQuality} ${nextWidth}x${nextHeight}`,
		);
		void session.cdp
			.send("Page.startScreencast", {
				format: "jpeg",
				quality: nextQuality,
				maxWidth: nextWidth,
				maxHeight: nextHeight,
				everyNthFrame: 1,
			})
			.catch(() => {})
			.finally(() => {
				session.reconfiguring = false;
			});
	}

	#closeSession(session: BrowserSession): void {
		if (session.closed) return;
		session.closed = true;
		this.#sessions.delete(session.agentId);
		for (const pending of session.pendingAcks.values()) {
			if (pending.timer !== undefined) {
				clearTimeout(pending.timer);
			}
		}
		session.pendingAcks.clear();
		session.unsubscribeEvent();
		void session.cdp.send("Page.stopScreencast", {}).catch(() => {});
		session.cdp.close();
	}
}
