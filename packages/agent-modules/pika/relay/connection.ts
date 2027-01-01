import { randomUUID } from "node:crypto";
import type { DaemonRelayHandle, DaemonRelayIpcBridge } from "../../host-context.ts";
import { errorText, isRecord, omitUndefined, parseJsonObject } from "../util.ts";
import {
	BASE_REJECTIONS,
	CLOSE_REASONS,
	type HelloSession,
	type MessageFrame,
	type RoomFrame,
	type SentFrame,
	type StatusFrame,
	TERMINAL_CLOSES,
	timing,
	type Welcome,
} from "./protocol.ts";

export type RelayIpcHandle = DaemonRelayHandle;
export type RelayIpcBridge = DaemonRelayIpcBridge;

export type ConnectionState =
	| { kind: "connecting"; reason?: string }
	| { kind: "online"; welcome: Welcome }
	| { kind: "stopped"; reason: string; unsupported?: boolean }
	| { kind: "closed" };

export interface ConnectionEvents {
	prepare?(): Promise<void>;
	hello(): HelloSession;
	onMessage(frame: MessageFrame): void;
	onStatus(frame: StatusFrame): void;
	onRoom?(frame: RoomFrame): void;
	onChange(state: ConnectionState): void;
	onUnsupported?(reason: string): void;
}

interface Pending {
	resolve(frame: SentFrame): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
}

export class RequestError extends Error {
	readonly outcome: "unsent" | "unknown";
	readonly code: "not_online" | "timeout" | "closed" | "cancelled";
	constructor(message: string, outcome: "unsent" | "unknown", code: "not_online" | "timeout" | "closed" | "cancelled") {
		super(message);
		this.outcome = outcome;
		this.code = code;
	}
}

export interface RelayHttpFetchOptions {
	path: string;
	method?: "GET" | "POST" | "PUT" | "DELETE";
	body?: unknown;
	timeoutMs?: number;
	signal?: AbortSignal;
	rejections?: Readonly<Record<string, string>>;
	notFoundMessage?: string;
}

const safeCall = (fn: () => void): void => { try { fn(); } catch { /* never throw into IPC caller */ } };

const DEFAULT_WELCOME: Welcome = {
	type: "welcome",
	device: "pika-node",
	serverVersion: "",
	limits: { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 },
};

const isRoomDetailPath = (path: string): boolean => {
	const pathname = path.split("?")[0] ?? "";
	return pathname.startsWith("/api/node/relay/rooms/") && pathname.length > "/api/node/relay/rooms/".length;
};

/** Proxies relay HTTP calls strictly over the daemon IPC bridge (zero direct server HTTP or `pkn_` tokens in workers). */
export async function relayHttpFetch<T>(bridge: DaemonRelayIpcBridge, options: RelayHttpFetchOptions): Promise<T> {
	const {
		path,
		method = "GET",
		body,
		timeoutMs = timing.httpTimeoutMs,
		signal,
		rejections = BASE_REJECTIONS,
		notFoundMessage = "no such chatroom exists yet; the pika server may be too old to support room history",
	} = options;
	const res = await bridge.http<T>({ path, method, body, timeoutMs, signal });
	if (res.ok) return res.data as T;
	if (res.status === 0) throw new Error(res.error ?? "could not reach relay through pika-node");
	if (res.status === 401) throw new Error("the server rejected this device's token (HTTP 401)");
	const code = res.code ?? (typeof res.body?.error === "string" ? res.body.error : undefined);
	if (res.status === 404 && code === "relay_disabled") throw new Error("relay is turned off on the pika server (PIKA_RELAY=off)");
	if (res.status === 409 && code === "node_upgrade_required") {
		const serverMessage = typeof res.body?.message === "string" ? res.body.message.trim() : "";
		throw new Error(serverMessage || "Pika on that machine is too old for relay chatrooms; update Pika on that machine and try again");
	}
	if (res.status === 404 && code === "not_found" && isRoomDetailPath(path)) throw new Error(notFoundMessage);
	if (res.status === 404) throw new Error("the pika server has no relay HTTP route (HTTP 404)");
	if (code) throw new Error(`relay error (${code}): ${rejections[code] ?? code}`);
	throw new Error(res.error ?? `unexpected HTTP ${res.status} from relay`);
}

/**
 * Thin session relay RPC adapter over the daemon's single multiplexed `/api/node/ws` bridge.
 * Reconnect, backoff, and WebSocket liveness live strictly in `pika-node` daemon, never in worker processes.
 */
export class RelayConnection {
	private handle?: DaemonRelayHandle;
	private generation = 0;
	private readonly pending = new Map<string, Pending>();
	private current: ConnectionState = { kind: "connecting" };

	private readonly bridge: DaemonRelayIpcBridge;
	private readonly events: ConnectionEvents;

	constructor(bridge: DaemonRelayIpcBridge, events: ConnectionEvents) {
		this.bridge = bridge;
		this.events = events;
	}

	get state(): ConnectionState { return this.current; }
	get online(): boolean { return this.current.kind === "online"; }
	private get isClosed(): boolean { return this.current.kind === "closed"; }

	start(): void { void this.attach(); }

	close(): void {
		if (this.isClosed) return;
		this.detach();
		this.set({ kind: "closed" });
	}

	send(frame: Record<string, unknown>): boolean {
		if (!this.online || !this.handle) return false;
		try { return this.handle.send(frame) !== false; } catch { return false; }
	}

	request(
		frame: { to?: string; room?: string; mentions?: string[]; text: string; urgent?: boolean; replyTo?: string; hops: number },
		signal?: AbortSignal,
	): Promise<SentFrame> {
		const clientId = randomUUID();
		return new Promise<SentFrame>((resolve, reject) => {
			if (signal?.aborted) { reject(new RequestError("the send was cancelled before the message left this session", "unsent", "cancelled")); return; }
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
			const sent = this.send(omitUndefined({
				type: "send", clientId, text: frame.text, hops: frame.hops,
				room: frame.room, to: frame.room === undefined ? frame.to : undefined,
				mentions: frame.mentions?.length ? frame.mentions : undefined,
				urgent: frame.urgent ? true : undefined, replyTo: frame.replyTo || undefined,
			}));
			if (!sent) pending.reject(new RequestError("the relay connection is not online", "unsent", "not_online"));
		});
	}

	private set(state: ConnectionState): void {
		this.current = state;
		safeCall(() => this.events.onChange(state));
	}

	private async attach(): Promise<void> {
		if (this.isClosed) return;
		const generation = ++this.generation;
		this.set({ kind: "connecting" });
		try { await this.events.prepare?.(); } catch { /* hello proceeds without prepared project */ }
		const mine = () => generation === this.generation && !this.isClosed;
		if (!mine()) return;
		const guarded = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => { if (mine()) fn(...args); };
		const bufferedFrames: Array<string | Record<string, unknown>> = [];
		let ready = false;
		let handle: DaemonRelayHandle;
		try {
			const maybePromise = this.bridge.connect({
				hello: this.events.hello() as unknown as Record<string, unknown>,
				onFrame: guarded((frame) => { if (!ready) bufferedFrames.push(frame); else this.receive(frame); }),
				onState: guarded((online) => {
					if (online) {
						if (this.current.kind !== "online") this.set({ kind: "online", welcome: DEFAULT_WELCOME });
					} else {
						this.rejectPending();
						this.set({ kind: "connecting", reason: "daemon relay link offline; waiting for daemon reconnect" });
					}
				}),
				onUnsupported: guarded((reason) => {
					this.detach();
					this.set({ kind: "stopped", reason, unsupported: true });
					safeCall(() => this.events.onUnsupported?.(reason));
				}),
				onClose: guarded((code = 1006, reason = "") => {
					this.rejectPending();
					const terminal = TERMINAL_CLOSES.get(code);
					if (terminal) {
						this.detach();
						this.set({ kind: "stopped", reason: `${terminal} (close code ${code})` });
						return;
					}
					const known = CLOSE_REASONS.get(code);
					this.set({
						kind: "connecting",
						reason: `${known ?? `the connection closed${reason ? `: ${reason}` : ""}`} (close code ${code})`,
					});
				}),
			});
			handle = maybePromise instanceof Promise ? await maybePromise : maybePromise;
		} catch (error) {
			if (mine()) this.set({ kind: "stopped", reason: `could not attach via relay IPC bridge: ${errorText(error)}` });
			return;
		}
		if (!mine()) { safeCall(() => handle.close()); return; }
		this.handle = handle;
		ready = true;
		for (const frame of bufferedFrames) {
			if (!mine()) break;
			this.receive(frame);
		}
	}

	private receive(data: unknown): void {
		const frame = typeof data === "string" ? parseJsonObject(data) : isRecord(data) ? data : undefined;
		if (!frame) return;
		switch (frame.type) {
			case "welcome": {
				const welcome: Welcome = {
					type: "welcome",
					device: typeof frame.device === "string" ? frame.device : DEFAULT_WELCOME.device,
					...(typeof frame.deviceName === "string" ? { deviceName: frame.deviceName } : {}),
					serverVersion: typeof frame.serverVersion === "string" ? frame.serverVersion : "",
					limits: isRecord(frame.limits)
						? {
							ttlSeconds: typeof frame.limits.ttlSeconds === "number" ? frame.limits.ttlSeconds : DEFAULT_WELCOME.limits.ttlSeconds,
							heartbeatSeconds: typeof frame.limits.heartbeatSeconds === "number" ? frame.limits.heartbeatSeconds : DEFAULT_WELCOME.limits.heartbeatSeconds,
							maxTextBytes: typeof frame.limits.maxTextBytes === "number" ? frame.limits.maxTextBytes : DEFAULT_WELCOME.limits.maxTextBytes,
						}
						: DEFAULT_WELCOME.limits,
				};
				this.set({ kind: "online", welcome });
				return;
			}
			case "ping": this.send({ type: "pong" }); return;
			case "message":
				if (typeof frame.id === "string" && typeof frame.text === "string" && isRecord(frame.from)) {
					safeCall(() => this.events.onMessage(frame as unknown as MessageFrame));
				}
				return;
			case "status":
				if (typeof frame.id === "string") safeCall(() => this.events.onStatus(frame as unknown as StatusFrame));
				return;
			case "room":
				if (typeof frame.room === "string") safeCall(() => this.events.onRoom?.(frame as unknown as RoomFrame));
				return;
			case "sent":
				if (typeof frame.clientId === "string") this.pending.get(frame.clientId)?.resolve(frame as unknown as SentFrame);
				return;
		}
	}

	private rejectPending(): void {
		for (const pending of [...this.pending.values()]) {
			pending.reject(new RequestError("the relay connection closed before the server answered; the message may or may not have been accepted", "unknown", "closed"));
		}
	}

	private detach(): void {
		this.generation++;
		const { handle } = this;
		this.handle = undefined;
		if (handle) safeCall(() => handle.close());
		this.rejectPending();
	}
}
