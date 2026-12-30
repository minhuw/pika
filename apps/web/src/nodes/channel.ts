import {
	type Body,
	type ChannelBody,
	ChannelError,
	type ClientPairHandshake,
	type ClientPending,
	fingerprint,
	finishClientHandshake,
	fromBase64Url,
	type Identity,
	maxInnerJsonForFrame,
	type NodeEvent,
	type Notice,
	parseChannelBody,
	parseJson,
	parseNodeMessage,
	type ReplyError,
	type Requests,
	type RequestType,
	type Results,
	type Session,
	type Stat,
	startHandshake,
	timing,
	utf8Length,
	type Welcome,
} from "./contract";
import type { ChannelRoute } from "./socket";

/**
 * Where a channel stands. Only `ready` (a pinned node key and its `welcome`) lets inner messages out: the others
 * never send anything after the handshake.
 */
export type ChannelState =
	| { kind: "handshaking" }
	/** Pair-v2 `confirm_on_approver` flow: waiting for an authorized browser to confirm the node-drawn `checkCode`. */
	| { kind: "awaiting_approval"; pid: string; checkCode: string; remainingMs: number; expiresMono: number; nodeFingerprint: string }
	/** The node does not allow this client yet; show the enrolment command. */
	| { kind: "enrol"; clientFingerprint: string; nodeFingerprint: string }
	/** The node allows this client, but its key is not pinned: the user must confirm `nodeFingerprint` first. */
	| { kind: "confirm"; nodeFingerprint: string; nodeKey: string; welcome: Welcome }
	| { kind: "ready"; nodeFingerprint: string; welcome: Welcome; nodeKey?: string; paired?: boolean }
	/** Ended. `node_key_changed` carries both fingerprints. */
	| { kind: "closed"; code: string; reason?: string; nodeFingerprint?: string; pinnedFingerprint?: string };

/** A `reply` with an `error`. */
export class NodeRequestError extends Error {
	readonly code: string;
	/** Inner E2E `Request.id` (sealed inside `crypto.ts`, never exposed to `PikaDO`) for node-plane diagnostics. */
	readonly requestId?: string;
	/** `fs.write`'s `conflict`: the file as it is now (absent when it is gone). */
	readonly current?: Stat;
	constructor(error: ReplyError, requestId?: string) {
		super(error.message || error.code);
		this.code = error.code;
		if (requestId) this.requestId = requestId;
		if (error.current) this.current = error.current;
	}
}

/** The channel closed before the reply arrived. */
export class ChannelClosed extends Error {
	readonly code: string;
	constructor(code: string) {
		super(`The channel closed: ${code}`);
		this.code = code;
	}
}

export interface ChannelOptions {
	identity: Identity;
	/** The pinned node key's fingerprint; without one the channel can only enrol or ask for confirmation. */
	pinned?: string;
	/** `hs1.label`, e.g. "Firefox 131 on macOS". */
	label?: string;
	/** Out-of-band pairing material carried from a one-time pair link `#fragment`. */
	pair?: ClientPairHandshake;
}

/** The ids of every inner request; unique among the channel's open requests. */
let requestIds = 0;

function makeAbortError(reason?: unknown): Error {
	if (reason instanceof Error && reason.name === "AbortError") return reason;
	const message = typeof reason === "string" && reason.length > 0 ? reason : "The request was aborted";
	if (typeof DOMException === "function") {
		const domError = new DOMException(message, "AbortError");
		if (domError instanceof Error) return domError;
	}
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

/**
 * One end-to-end channel to a node (NODE.md §3): the signed handshake over `route`, then AES-256-GCM records carrying
 * the inner messages of §4. Every failure closes the channel with its code; nothing is retried here.
 */
export class NodeChannel {
	readonly route: ChannelRoute;
	#options: ChannelOptions;
	#state: ChannelState = { kind: "handshaking" };
	#pending: ClientPending | undefined;
	#session: Session | undefined;
	#nodeFingerprint: string | undefined;
	#nodeKey: string | undefined;
	#inbox: Promise<void> = Promise.resolve();
	#outbox: Promise<void> = Promise.resolve();
	#requests = new Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
	#stateListeners = new Set<(state: ChannelState) => void>();
	#eventListeners = new Set<(event: NodeEvent) => void>();
	#handshakeTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(route: ChannelRoute, options: ChannelOptions) {
		this.route = route;
		this.#options = options;
		route.onFrame = (body) => {
			this.#inbox = this.#inbox.then(() => this.#receive(body)).catch((error: unknown) => this.#failWith(error));
		};
		// After the frames before it: the node's `hs_error` precedes its close, and must be read first.
		route.onClose = (code, reason) => {
			this.#inbox = this.#inbox.then(() => this.#ended(code, reason));
		};
	}

	get state(): ChannelState {
		return this.#state;
	}

	get node(): string {
		return this.route.node;
	}

	/** Sends `hs1`; the state then follows the node's answers. */
	async start(): Promise<void> {
		this.#handshakeTimer = setTimeout(() => {
			if (this.#state.kind === "handshaking") this.close("handshake_timeout");
		}, timing.handshakeTimeoutMs);
		const pending = await startHandshake(
			this.#options.identity,
			{ channel: this.route.channel, node: this.route.node },
			this.#options.label,
		);
		if (this.#state.kind !== "handshaking") return;
		this.#pending = pending;
		this.route.send(pending.hs1);
	}

	onState(listener: (state: ChannelState) => void): () => void {
		this.#stateListeners.add(listener);
		return () => this.#stateListeners.delete(listener);
	}

	onEvent(listener: (event: NodeEvent) => void): () => void {
		this.#eventListeners.add(listener);
		return () => this.#eventListeners.delete(listener);
	}

	/** One request and its reply's `result`; rejects with `NodeRequestError` or `ChannelClosed`. */
	request<K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> {
		return this.requestCancelable(type, params).promise;
	}

	/** One request returning both its `result` and its sealed E2E `requestId` for diagnostics correlation. */
	requestWithId<K extends RequestType>(type: K, params: Requests[K]): Promise<{ result: Results[K]; requestId: string }> {
		const { requestId, promise } = this.requestCancelable(type, params);
		return promise.then((result) => ({ result, requestId }));
	}

	/**
	 * One request returning `{ requestId, promise }` immediately. When `signal` aborts, `promise` rejects once with an
	 * `AbortError` and any late reply for `requestId` is ignored cleanly without disturbing the channel.
	 */
	requestCancelable<K extends RequestType>(
		type: K,
		params: Requests[K],
		signal?: AbortSignal,
	): { requestId: string; promise: Promise<Results[K]> } {
		const id = `r${++requestIds}`;
		if (signal?.aborted) {
			return { requestId: id, promise: Promise.reject(makeAbortError(signal.reason)) };
		}
		const promise = new Promise<Results[K]>((resolve, reject) => {
			let settled = false;
			const cleanup = () => {
				signal?.removeEventListener("abort", onAbort);
			};
			const settleResolve = (result: unknown) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(result as Results[K]);
			};
			const settleReject = (error: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			};
			const onAbort = () => {
				this.#requests.delete(id);
				settleReject(makeAbortError(signal?.reason));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.#requests.set(id, {
				resolve: settleResolve,
				reject: settleReject,
			});
			this.#seal({ type, id, ...params }).catch((error: unknown) => {
				this.#requests.delete(id);
				settleReject(error instanceof Error ? error : new Error(String(error)));
			});
		});
		return { requestId: id, promise };
	}

	/** A message without a reply (`term.input`, `term.resize`). */
	notify(notice: Notice): Promise<void> {
		return this.#seal(notice);
	}

	close(code = "closed", reason?: string): void {
		if (this.#state.kind === "closed") return;
		this.route.close(code, reason);
		this.#ended(code, reason);
	}

	/** Never anything but to a pinned, ready node (NODE.md: "A client never sends an inner message to a node it has not pinned"). */
	#seal(message: object): Promise<void> {
		const state = this.#state;
		const session = this.#session;
		if (state.kind !== "ready" || !session) return Promise.reject(new ChannelClosed(state.kind === "closed" ? state.code : "not_ready"));
		const text = JSON.stringify(message);
		const maxInnerBytes = maxInnerJsonForFrame(this.route.maxFrameBytes?.());
		if (utf8Length(text) > maxInnerBytes) return Promise.reject(new ChannelError("too_large", "message over the frame limit"));
		const sealed = session.seal(text);
		const sent = this.#outbox.then(async () => {
			const rec = await sealed;
			if (this.#state.kind === "ready") this.route.send(rec);
		});
		this.#outbox = sent.catch((error: unknown) => this.#failWith(error));
		return sent;
	}

	async #receive(raw: Body): Promise<void> {
		if (this.#state.kind === "closed" || this.#state.kind === "enrol") return;
		// Plaintext `hs_wait` is strictly forbidden: `hs_wait` MUST arrive inside an authenticated AES-GCM `rec`.
		if (raw && typeof raw === "object" && (raw as { t?: unknown }).t === "hs_wait") {
			throw new ChannelError("protocol_error", "plaintext hs_wait is rejected");
		}
		const parsed = parseChannelBody(raw);
		if (!parsed.ok) {
			if (parsed.reason === "invalid") throw new ChannelError("protocol_error", `invalid ${parsed.type ?? "channel"} body`);
			return;
		}
		const body: ChannelBody = parsed.message;
		switch (body.t) {
			case "hs2":
				return this.#hs2(body);
			case "hs_error":
				return this.#hsError(body.code);
			case "rec":
				return this.#record(body);
			default:
				throw new ChannelError("protocol_error", `unexpected ${body.t} from the node`);
		}
	}

	async #hs2(hs2: Extract<ChannelBody, { t: "hs2" }>): Promise<void> {
		const pending = this.#pending;
		if (!pending || this.#session) throw new ChannelError("protocol_error", "unexpected hs2");
		this.#pending = undefined;
		try {
			const finished = await finishClientHandshake(pending, hs2, this.#options.pinned, this.#options.pair);
			this.#nodeFingerprint = finished.nodeFingerprint;
			this.#session = finished.session;
			this.#nodeKey = finished.nodeKey;
			// `hs3` is a handshake message, not an inner one: without a pin it goes out only so the node can record
			// this client for enrolment, or show that it is already allowed.
			this.route.send(finished.hs3);
		} catch (error) {
			if (error instanceof ChannelError && error.code === "node_key_changed") {
				const spki = fromBase64Url(hs2.nodeKey);
				this.#nodeFingerprint = spki ? await fingerprint(spki) : undefined;
			}
			throw error;
		}
	}

	#hsWait(wait: { pid: string; checkCode: string; remainingMs?: number; expiresAt?: number }): void {
		if (
			this.#state.kind !== "handshaking" ||
			!this.#options.pair ||
			this.#options.pair.mode !== "confirm_on_approver" ||
			wait.pid !== this.#options.pair.pid ||
			!wait.checkCode ||
			!this.#nodeFingerprint
		) {
			throw new ChannelError("protocol_error", "unexpected hs_wait");
		}
		clearTimeout(this.#handshakeTimer);
		const maxWaitMs = timing.pairTokenTtlMs;
		let remainingMs: number;
		if (typeof wait.remainingMs === "number" && Number.isFinite(wait.remainingMs)) {
			remainingMs = Math.min(Math.max(1_000, wait.remainingMs), maxWaitMs);
		} else if (typeof wait.expiresAt === "number" && Number.isFinite(wait.expiresAt)) {
			const diff = wait.expiresAt - Date.now();
			// Never cut off early on a skewed local wall clock; let the node decide expiry.
			remainingMs = diff > 0 ? Math.min(diff, maxWaitMs) : maxWaitMs;
		} else {
			remainingMs = maxWaitMs;
		}
		const expiresMono = performance.now() + remainingMs;
		// Generous monotonic safety net; the node's own monotonic expiry closes first with `pair_token_expired`.
		this.#handshakeTimer = setTimeout(() => {
			if (this.#state.kind === "awaiting_approval") this.close("pair_token_expired");
		}, maxWaitMs + 30_000);
		// `checkCode` was drawn randomly by the node upon consuming `hs3` and delivered strictly inside this
		// AES-256-GCM encrypted record (never in plaintext).
		this.#setState({
			kind: "awaiting_approval",
			pid: wait.pid,
			checkCode: wait.checkCode,
			remainingMs,
			expiresMono,
			nodeFingerprint: this.#nodeFingerprint,
		});
	}

	#hsError(code: string): void {
		if (code === "client_not_allowed" && this.#nodeFingerprint && !this.#options.pair) {
			this.#setState({ kind: "enrol", clientFingerprint: this.#options.identity.fingerprint, nodeFingerprint: this.#nodeFingerprint });
			clearTimeout(this.#handshakeTimer);
			// The node closes the channel itself; enrolment stays the state.
			return;
		}
		this.close(code);
	}

	async #record(rec: Extract<ChannelBody, { t: "rec" }>): Promise<void> {
		const session = this.#session;
		if (!session) throw new ChannelError("protocol_error", "record before the handshake");
		const text = await session.open(rec);
		const parsed = parseNodeMessage(parseJson(text));
		if (!parsed.ok) {
			if (parsed.reason === "invalid") throw new ChannelError("protocol_error", `invalid ${parsed.type ?? "inner"} message from the node`);
			return;
		}
		const message = parsed.message;
		if (this.#state.kind === "handshaking" && message.type === "hs_wait") {
			this.#hsWait(message);
			return;
		}
		if (this.#state.kind === "handshaking" || this.#state.kind === "awaiting_approval") {
			if (message.type !== "welcome") throw new ChannelError("protocol_error", "the node's first record is not welcome");
			if (message.node !== this.route.node) throw new ChannelError("protocol_error", "welcome names another node");
			clearTimeout(this.#handshakeTimer);
			const nodeFingerprint = this.#nodeFingerprint!;
			if (this.#options.pair !== undefined) {
				this.#setState({
					kind: "ready",
					nodeFingerprint,
					welcome: message,
					...(this.#nodeKey ? { nodeKey: this.#nodeKey } : {}),
					paired: true,
				});
			} else if (this.#options.pinned === undefined) {
				this.#setState({ kind: "confirm", nodeFingerprint, nodeKey: this.#nodeKey!, welcome: message });
			} else {
				this.#setState({ kind: "ready", nodeFingerprint, welcome: message });
			}
			return;
		}
		// An unpinned channel decrypts nothing more than its welcome, and acts on nothing.
		if (this.#state.kind !== "ready") return;
		if (message.type === "reply") {
			const pending = this.#requests.get(message.id);
			if (!pending) return;
			this.#requests.delete(message.id);
			if (message.error) pending.reject(new NodeRequestError(message.error, message.id));
			else pending.resolve(message.result);
			return;
		}
		for (const listener of this.#eventListeners) listener(message);
	}

	#failWith(error: unknown): void {
		if (error instanceof ChannelError) this.close(error.code, error.message.slice(0, 200));
		else {
			console.error("pika nodes: channel failed", error);
			this.close("protocol_error");
		}
	}

	#ended(code: string, reason?: string): void {
		clearTimeout(this.#handshakeTimer);
		if (this.#state.kind === "closed") return;
		this.#session = undefined;
		this.#pending = undefined;
		const requests = [...this.#requests.values()];
		this.#requests.clear();
		for (const request of requests) request.reject(new ChannelClosed(code));
		// Enrolment outlives the node's close of the channel.
		if (this.#state.kind === "enrol") return;
		this.#setState({
			kind: "closed",
			code,
			...(reason ? { reason } : {}),
			...(code === "node_key_changed" ? { nodeFingerprint: this.#nodeFingerprint, pinnedFingerprint: this.#options.pinned } : {}),
		});
	}

	#setState(state: ChannelState): void {
		this.#state = state;
		for (const listener of this.#stateListeners) listener(state);
	}
}
