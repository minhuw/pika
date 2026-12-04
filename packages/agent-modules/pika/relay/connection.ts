import { randomUUID } from "node:crypto";
import { getRelayIpcBridgeSlot, RUNTIME_REGISTRY_KEYS } from "../../runtime-registry.ts";
import { errorText } from "../util.ts";
import {
	BASE_REJECTIONS, CLOSE_REASONS, type HelloSession, type MessageFrame, type PeerFrame, type PeersFrame, type RoomFrame, type SentFrame, type StatusFrame, TERMINAL_CLOSES, timing, type Welcome,
} from "./protocol.ts";

export interface Credentials { url: string; token: string }

/**
 * Process-global symbol where the hosted `pika-node` daemon injects its multiplexed Relay IPC bridge.
 * Under RFC-004, `packages/agent-modules/pika` never opens direct `/api/relay/v1/connect` WebSockets.
 */
export const RELAY_IPC_KEY = RUNTIME_REGISTRY_KEYS.relayIpc;

export interface RelayIpcHandle {
	send(frame: Record<string, unknown>): boolean | void;
	close(): void;
}

export interface RelayIpcConnectOptions {
	credentials: Credentials;
	hello: HelloSession;
	onFrame(frame: string | Record<string, unknown>): void;
	onState?(state: ConnectionState): void;
	onUnsupported?(reason: string): void;
	onClose?(code?: number, reason?: string): void;
}

export interface RelayIpcBridge {
	connect(options: RelayIpcConnectOptions): RelayIpcHandle | Promise<RelayIpcHandle>;
	fetch?(options: RelayHttpFetchOptions): Promise<unknown>;
}

export function getRelayIpcBridge(): RelayIpcBridge | undefined {
	return getRelayIpcBridgeSlot<RelayIpcBridge>();
}

/**
 * Where a connection is: `connecting` covers preparing and attaching to the daemon Relay IPC bridge
 * until `welcome`; `retrying` waits for the next attempt; `stopped` waits for new credentials, a
 * Relay IPC bridge, or `/relay on`. `unsupported` marks a server without relay.
 */
export type ConnectionState =
	| { kind: "connecting"; reason?: string }
	| { kind: "online"; welcome: Welcome }
	| { kind: "retrying"; reason: string; at: number }
	| { kind: "stopped"; reason: string; unsupported?: boolean }
	| { kind: "closed" };

export interface ConnectionEvents {
	/** Awaited at each connect before attaching, so `hello` can use what it prepares; never rejects. */
	prepare?(): Promise<void>;
	/** The session as `hello` describes it, read at each connect. */
	hello(): HelloSession;
	onMessage(frame: MessageFrame): void;
	onStatus(frame: StatusFrame): void;
	/** A room's representative changed. */
	onRoom?(frame: RoomFrame): void;
	/** An active peer joined or left. */
	onPeer?(frame: PeerFrame): void;
	/** Snapshot of active peers. */
	onPeers?(frame: PeersFrame): void;
	onChange(state: ConnectionState): void;
	/** The server has no relay; called once per connection. */
	onUnsupported?(reason: string): void;
}

interface Pending { resolve(frame: SentFrame): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

/**
 * Why `request` got no `sent`: `unsent` never left this process; `unknown` may or may not have
 * reached the server. `code` names the cause: `not_online`, `timeout`, `closed`, or `cancelled`.
 */
export class RequestError extends Error {
	constructor(message: string, readonly outcome: "unsent" | "unknown", readonly code: "not_online" | "timeout" | "closed" | "cancelled") {
		super(message);
	}
}

export interface RelayHttpFetchOptions {
	url: string;
	token: string;
	path: string;
	init?: RequestInit;
	timeoutMs?: number;
	rejections?: Readonly<Record<string, string>>;
	notFoundMessage?: string;
}

/** Fetches a `/api/relay/v1/*` endpoint (delegating through the Relay IPC bridge when injected). */
export async function relayHttpFetch<T>(options: RelayHttpFetchOptions): Promise<T> {
	const bridge = getRelayIpcBridge();
	if (bridge?.fetch) {
		return await bridge.fetch(options) as T;
	}
	const {
		url,
		token,
		path,
		init,
		timeoutMs = timing.httpTimeoutMs,
		rejections = BASE_REJECTIONS,
		notFoundMessage = "no such chatroom exists yet",
	} = options;
	let response: Response;
	try {
		response = await fetch(`${url}${path}`, {
			...init,
			headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
			signal: AbortSignal.timeout(timeoutMs),
			redirect: "error",
		});
	} catch (error) {
		throw new Error(`could not reach ${url}: ${errorText(error)}`);
	}
	if (response.status !== 200) {
		let errBody: { error?: unknown } | undefined;
		try { errBody = await response.json() as { error?: unknown }; } catch { await response.body?.cancel().catch(() => {}); }
		if (response.status === 401) throw new Error("the server rejected this device's token (HTTP 401)");
		if (response.status === 404 && errBody?.error === "not_found") throw new Error(notFoundMessage);
		if (response.status === 404) throw new Error(`the pika server at ${url} has no relay (HTTP 404)`);
		if (typeof errBody?.error === "string") throw new Error(`relay error (${errBody.error}): ${rejections[errBody.error] ?? errBody.error}`);
		throw new Error(`unexpected HTTP ${response.status} from ${url}`);
	}
	return await response.json() as T;
}

/**
 * One session's relay connection delegated over the `Symbol.for("pi-pika.relay-ipc")` daemon IPC
 * bridge. Opens zero direct `/api/relay/v1/connect` WebSockets. Never throws into its caller.
 */
export class RelayConnection {
	private handle: RelayIpcHandle | undefined;
	/** Counts attachment attempts so events from an abandoned handle are ignored. */
	private generation = 0;
	private attempts = 0;
	private onlineSince = 0;
	private liveness: ReturnType<typeof setTimeout> | undefined;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly pending = new Map<string, Pending>();
	private current: ConnectionState = { kind: "connecting" };

	constructor(readonly credentials: Credentials, private readonly events: ConnectionEvents) {}

	get state(): ConnectionState { return this.current; }
	get online(): boolean { return this.current.kind === "online"; }
	/** A getter, so checks after an await are not narrowed away. */
	private get isClosed(): boolean { return this.current.kind === "closed"; }

	start(): void { void this.attempt(); }

	/** Closes for good; idempotent. */
	close(): void {
		if (this.isClosed) return;
		this.abandon();
		clearTimeout(this.retryTimer);
		this.set({ kind: "closed" });
	}

	/** Sends a frame on an online connection; false when it is not online. */
	send(frame: Record<string, unknown>): boolean {
		if (!this.online || !this.handle) return false;
		try {
			const res = this.handle.send(frame);
			return res !== false;
		} catch { return false; }
	}

	/**
	 * Sends `send` and waits for its `sent`; rejects with a `RequestError` when offline, on timeout,
	 * when the connection drops, or when `signal` aborts.
	 */
	request(frame: { to?: string; room?: string; mentions?: string[]; text: string; urgent?: boolean; replyTo?: string; hops: number }, signal?: AbortSignal): Promise<SentFrame> {
		const clientId = randomUUID();
		return new Promise<SentFrame>((resolve, reject) => {
			if (signal?.aborted) {
				reject(new RequestError("the send was cancelled before the message left this session", "unsent", "cancelled"));
				return;
			}
			const onAbort = () => this.pending.get(clientId)?.reject(
				new RequestError("the send was cancelled before the server answered; the message may or may not have been accepted", "unknown", "cancelled"),
			);
			const settle = <T>(next: (value: T) => void) => (value: T) => {
				clearTimeout(pending.timer);
				this.pending.delete(clientId);
				signal?.removeEventListener("abort", onAbort);
				next(value);
			};
			const pending: Pending = {
				resolve: settle(resolve), reject: settle(reject),
				timer: setTimeout(() => pending.reject(new RequestError(
					`the server did not answer within ${Math.ceil(timing.sentTimeoutMs / 1000)} s; the message may or may not have been accepted`, "unknown", "timeout",
				)), timing.sentTimeoutMs),
			};
			this.pending.set(clientId, pending);
			signal?.addEventListener("abort", onAbort, { once: true });
			const sent = this.send({
				type: "send", clientId, text: frame.text, hops: frame.hops,
				...(frame.room !== undefined ? { room: frame.room } : { to: frame.to }),
				...(frame.mentions?.length ? { mentions: frame.mentions } : {}),
				...(frame.urgent ? { urgent: true } : {}), ...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
			});
			if (!sent) pending.reject(new RequestError("the relay connection is not online", "unsent", "not_online"));
		});
	}

	private set(state: ConnectionState): void {
		this.current = state;
		try { this.events.onChange(state); } catch { /* the listener's own problem */ }
	}

	private async attempt(): Promise<void> {
		if (this.isClosed) return;
		const generation = ++this.generation;
		this.set({ kind: "connecting", reason: this.current.kind === "retrying" ? this.current.reason : undefined });
		const bridge = getRelayIpcBridge();
		if (!bridge) {
			this.set({ kind: "stopped", reason: "relay IPC bridge is not available; relay runs through the hosted pika-node daemon" });
			return;
		}
		try { await this.events.prepare?.(); } catch { /* `hello` does without */ }
		if (generation !== this.generation || this.isClosed) return;
		const mine = () => generation === this.generation && !this.isClosed;
		const bufferedFrames: Array<string | Record<string, unknown>> = [];
		let ready = false;
		let handle: RelayIpcHandle;
		try {
			const maybePromise = bridge.connect({
				credentials: this.credentials,
				hello: this.events.hello(),
				onFrame: (frame) => {
					if (!mine()) return;
					if (!ready) {
						bufferedFrames.push(frame);
						return;
					}
					this.receive(frame);
				},
				onState: (state) => {
					if (!mine()) return;
					if (state.kind === "online") this.onlineSince = Date.now();
					this.set(state);
				},
				onUnsupported: (reason) => {
					if (!mine()) return;
					this.abandon();
					this.set({ kind: "stopped", reason, unsupported: true });
					try { this.events.onUnsupported?.(reason); } catch { /* as above */ }
				},
				onClose: (code = 1006, reason = "") => {
					if (!mine()) return;
					this.handle = undefined;
					this.closed(code, reason);
				},
			});
			handle = maybePromise instanceof Promise ? await maybePromise : maybePromise;
		} catch (error) {
			if (generation === this.generation && !this.isClosed) {
				this.retry(`could not connect via relay IPC bridge: ${errorText(error)}`);
			}
			return;
		}
		if (!mine()) {
			try { handle.close(); } catch { /* already closed */ }
			return;
		}
		this.handle = handle;
		ready = true;
		this.touch();
		for (const frame of bufferedFrames) {
			if (!mine()) break;
			this.receive(frame);
		}
	}

	private receive(data: unknown): void {
		this.touch();
		let frame: { type?: unknown; [key: string]: unknown } | undefined;
		if (typeof data === "string") {
			try { frame = JSON.parse(data); } catch { return; }
		} else if (data && typeof data === "object") {
			frame = data as { type?: unknown; [key: string]: unknown };
		}
		if (!frame || typeof frame !== "object") return;
		switch (frame.type) {
			case "welcome":
				this.onlineSince = Date.now();
				this.set({ kind: "online", welcome: frame as unknown as Welcome });
				break;
			case "ping":
				this.send({ type: "pong" });
				break;
			case "message":
				if (typeof frame.id === "string" && typeof frame.text === "string" && frame.from && typeof frame.from === "object") {
					try { this.events.onMessage(frame as unknown as MessageFrame); } catch { /* not acknowledged, so pushed again */ }
				}
				break;
			case "status":
				if (typeof frame.id === "string") {
					try { this.events.onStatus(frame as unknown as StatusFrame); } catch { /* as above */ }
				}
				break;
			case "room":
				if (typeof frame.room === "string") {
					try { this.events.onRoom?.(frame as unknown as RoomFrame); } catch { /* as above */ }
				}
				break;
			case "peer":
				if ((frame.action === "joined" || frame.action === "left") && frame.peer && typeof frame.peer === "object") {
					try { this.events.onPeer?.(frame as unknown as PeerFrame); } catch { /* as above */ }
				}
				break;
			case "peers":
				if (Array.isArray(frame.items)) {
					try { this.events.onPeers?.(frame as unknown as PeersFrame); } catch { /* as above */ }
				}
				break;
			case "sent": {
				const pending = typeof frame.clientId === "string" ? this.pending.get(frame.clientId) : undefined;
				if (!pending) break;
				pending.resolve(frame as unknown as SentFrame);
				break;
			}
		}
	}

	/** Any frame counts as liveness; a connection silent for `deadAfterMs` is dead. */
	private touch(): void {
		clearTimeout(this.liveness);
		this.liveness = setTimeout(() => this.drop(`no frame from the server for ${Math.round(timing.deadAfterMs / 1000)} s`), timing.deadAfterMs);
		this.liveness.unref?.();
	}

	/** Stops listening to the current IPC handle and closes it. */
	private abandon(): void {
		this.generation++;
		clearTimeout(this.liveness);
		this.liveness = undefined;
		const handle = this.handle;
		this.handle = undefined;
		if (handle) {
			try { handle.close(); } catch { /* already closing */ }
		}
		for (const pending of [...this.pending.values()]) {
			pending.reject(new RequestError("the relay connection closed before the server answered; the message may or may not have been accepted", "unknown", "closed"));
		}
	}

	private drop(reason: string): void {
		if (this.isClosed) return;
		this.abandon();
		this.retry(reason);
	}

	private closed(code: number, reason: string): void {
		this.abandon();
		if (this.isClosed) return;
		const terminal = TERMINAL_CLOSES.get(code);
		if (terminal) {
			this.set({ kind: "stopped", reason: `${terminal} (close code ${code})` });
			return;
		}
		const known = CLOSE_REASONS.get(code);
		this.retry(`${known ?? `the connection closed${reason ? `: ${reason}` : ""}`} (close code ${code})`);
	}

	private retry(reason: string): void {
		if (this.isClosed) return;
		if (this.onlineSince && Date.now() - this.onlineSince >= timing.stableMs) this.attempts = 0;
		this.onlineSince = 0;
		const base = Math.min(timing.backoffMaxMs, timing.backoffBaseMs * 2 ** this.attempts);
		this.attempts++;
		const delay = Math.min(timing.backoffMaxMs, Math.round(base * (1 - timing.jitter + 2 * timing.jitter * Math.random())));
		this.set({ kind: "retrying", reason, at: Date.now() + delay });
		clearTimeout(this.retryTimer);
		this.retryTimer = setTimeout(() => { void this.attempt(); }, delay);
		this.retryTimer.unref?.();
	}
}
