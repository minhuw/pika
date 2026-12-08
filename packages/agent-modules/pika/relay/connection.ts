import { randomUUID } from "node:crypto";
import { getRelayIpcBridgeSlot, RUNTIME_REGISTRY_KEYS, type RuntimeRelayIpcHandle } from "../../runtime-registry.ts";
import { errorText, isRecord, omitUndefined, parseJsonObject, unrefTimer } from "../util.ts";
import {
	BASE_REJECTIONS, CLOSE_REASONS, type HelloSession, type MessageFrame, type PeerFrame, type PeersFrame, type RoomFrame, type SentFrame, type StatusFrame, TERMINAL_CLOSES, timing, type Welcome,
} from "./protocol.ts";

export interface Credentials { url: string; token: string }

/** Symbol where the hosted `pika-node` daemon injects its multiplexed Relay IPC bridge (RFC-004). */
export const RELAY_IPC_KEY = RUNTIME_REGISTRY_KEYS.relayIpc;

export type RelayIpcHandle = RuntimeRelayIpcHandle;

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

export const getRelayIpcBridge = (): RelayIpcBridge | undefined => getRelayIpcBridgeSlot<RelayIpcBridge>();

export type ConnectionState =
	| { kind: "connecting"; reason?: string }
	| { kind: "online"; welcome: Welcome }
	| { kind: "retrying"; reason: string; at: number }
	| { kind: "stopped"; reason: string; unsupported?: boolean }
	| { kind: "closed" };

export interface ConnectionEvents {
	prepare?(): Promise<void>;
	hello(): HelloSession;
	onMessage(frame: MessageFrame): void;
	onStatus(frame: StatusFrame): void;
	onRoom?(frame: RoomFrame): void;
	onPeer?(frame: PeerFrame): void;
	onPeers?(frame: PeersFrame): void;
	onChange(state: ConnectionState): void;
	onUnsupported?(reason: string): void;
}

interface Pending { resolve(frame: SentFrame): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

export class RequestError extends Error {
	constructor(message: string, readonly outcome: "unsent" | "unknown", readonly code: "not_online" | "timeout" | "closed" | "cancelled") {
		super(message);
	}
}

export interface RelayHttpFetchOptions {
	url: string; token: string; path: string; init?: RequestInit; timeoutMs?: number;
	rejections?: Readonly<Record<string, string>>; notFoundMessage?: string;
}

const safeCall = (fn: () => void): void => { try { fn(); } catch { /* never throw into IPC caller */ } };

/** Fetches `/api/relay/v1/*`, delegating through the Relay IPC bridge when injected. */
export async function relayHttpFetch<T>(options: RelayHttpFetchOptions): Promise<T> {
	const bridge = getRelayIpcBridge();
	if (bridge?.fetch) return await bridge.fetch(options) as T;
	const { url, token, path, init, timeoutMs = timing.httpTimeoutMs, rejections = BASE_REJECTIONS, notFoundMessage = "no such chatroom exists yet" } = options;
	let response: Response;
	try {
		response = await fetch(`${url}${path}`, {
			...init, headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
			signal: AbortSignal.timeout(timeoutMs), redirect: "error",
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

/** Session relay connection delegated over the `pi-pika.relay-ipc` daemon bridge; opens zero direct WebSockets. */
export class RelayConnection {
	private handle?: RelayIpcHandle;
	private generation = 0;
	private attempts = 0;
	private onlineSince = 0;
	private liveness?: ReturnType<typeof setTimeout>;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private readonly pending = new Map<string, Pending>();
	private current: ConnectionState = { kind: "connecting" };

	constructor(readonly credentials: Credentials, private readonly events: ConnectionEvents) {}

	get state(): ConnectionState { return this.current; }
	get online(): boolean { return this.current.kind === "online"; }
	/** Getter avoids TypeScript narrowing across `await`. */
	private get isClosed(): boolean { return this.current.kind === "closed"; }

	start(): void { void this.attempt(); }

	close(): void {
		if (this.isClosed) return;
		this.abandon();
		clearTimeout(this.retryTimer);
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

	private async attempt(): Promise<void> {
		if (this.isClosed) return;
		const generation = ++this.generation;
		this.set({ kind: "connecting", reason: this.current.kind === "retrying" ? this.current.reason : undefined });
		const bridge = getRelayIpcBridge();
		if (!bridge) {
			this.set({ kind: "stopped", reason: "relay IPC bridge is not available; relay runs through the hosted pika-node daemon" });
			return;
		}
		try { await this.events.prepare?.(); } catch { /* hello proceeds without prepared project */ }
		const mine = () => generation === this.generation && !this.isClosed;
		if (!mine()) return;
		const guarded = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => { if (mine()) fn(...args); };
		const bufferedFrames: Array<string | Record<string, unknown>> = [];
		let ready = false;
		let handle: RelayIpcHandle;
		try {
			const maybePromise = bridge.connect({
				credentials: this.credentials,
				hello: this.events.hello(),
				onFrame: guarded((frame) => { if (!ready) bufferedFrames.push(frame); else this.receive(frame); }),
				onState: guarded((state) => { if (state.kind === "online") this.onlineSince = Date.now(); this.set(state); }),
				onUnsupported: guarded((reason) => { this.abandon(); this.set({ kind: "stopped", reason, unsupported: true }); safeCall(() => this.events.onUnsupported?.(reason)); }),
				onClose: guarded((code = 1006, reason = "") => { this.handle = undefined; this.closed(code, reason); }),
			});
			handle = maybePromise instanceof Promise ? await maybePromise : maybePromise;
		} catch (error) {
			if (mine()) this.retry(`could not connect via relay IPC bridge: ${errorText(error)}`);
			return;
		}
		if (!mine()) { safeCall(() => handle.close()); return; }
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
		const frame = typeof data === "string" ? parseJsonObject(data) : isRecord(data) ? data : undefined;
		if (!frame) return;
		switch (frame.type) {
			case "welcome": this.onlineSince = Date.now(); this.set({ kind: "online", welcome: frame as unknown as Welcome }); return;
			case "ping": this.send({ type: "pong" }); return;
			case "message": if (typeof frame.id === "string" && typeof frame.text === "string" && isRecord(frame.from)) safeCall(() => this.events.onMessage(frame as unknown as MessageFrame)); return;
			case "status": if (typeof frame.id === "string") safeCall(() => this.events.onStatus(frame as unknown as StatusFrame)); return;
			case "room": if (typeof frame.room === "string") safeCall(() => this.events.onRoom?.(frame as unknown as RoomFrame)); return;
			case "peer": if ((frame.action === "joined" || frame.action === "left") && isRecord(frame.peer)) safeCall(() => this.events.onPeer?.(frame as unknown as PeerFrame)); return;
			case "peers": if (Array.isArray(frame.items)) safeCall(() => this.events.onPeers?.(frame as unknown as PeersFrame)); return;
			case "sent": if (typeof frame.clientId === "string") this.pending.get(frame.clientId)?.resolve(frame as unknown as SentFrame); return;
		}
	}

	private touch(): void {
		clearTimeout(this.liveness);
		this.liveness = unrefTimer(setTimeout(() => {
			if (this.isClosed) return;
			this.abandon();
			this.retry(`no frame from the server for ${Math.round(timing.deadAfterMs / 1000)} s`);
		}, timing.deadAfterMs));
	}

	private abandon(): void {
		this.generation++;
		clearTimeout(this.liveness);
		this.liveness = undefined;
		const { handle } = this;
		this.handle = undefined;
		if (handle) safeCall(() => handle.close());
		for (const pending of [...this.pending.values()]) {
			pending.reject(new RequestError("the relay connection closed before the server answered; the message may or may not have been accepted", "unknown", "closed"));
		}
	}

	private closed(code: number, reason: string): void {
		this.abandon();
		if (this.isClosed) return;
		const terminal = TERMINAL_CLOSES.get(code);
		if (terminal) { this.set({ kind: "stopped", reason: `${terminal} (close code ${code})` }); return; }
		const known = CLOSE_REASONS.get(code);
		this.retry(`${known ?? `the connection closed${reason ? `: ${reason}` : ""}`} (close code ${code})`);
	}

	private retry(reason: string): void {
		if (this.isClosed) return;
		if (this.onlineSince && Date.now() - this.onlineSince >= timing.stableMs) this.attempts = 0;
		this.onlineSince = 0;
		const base = Math.min(timing.backoffMaxMs, timing.backoffBaseMs * 2 ** this.attempts++);
		const delay = Math.min(timing.backoffMaxMs, Math.round(base * (1 - timing.jitter + 2 * timing.jitter * Math.random())));
		this.set({ kind: "retrying", reason, at: Date.now() + delay });
		clearTimeout(this.retryTimer);
		this.retryTimer = unrefTimer(setTimeout(() => void this.attempt(), delay));
	}
}
