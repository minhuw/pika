import { webcrypto } from "node:crypto";
import {
	answerHandshake,
	type Body,
	type ClientMessage,
	finishNodeHandshake,
	generateIdentity,
	type Identity,
	type NodeMessage,
	type NodePending,
	parseChannelBody,
	parseClientMessage,
	parseJson,
	type Session,
	type Welcome,
} from "../../src/nodes/contract";
import type { ChannelRoute, WebSocketLike } from "../../src/nodes/socket";

/** Everything that crossed the server, in order: the bodies the client sent, and closes from either side. */
export type Wire = { from: "client"; body: Body } | { from: "client" | "node"; close: string };

/**
 * An in-memory node built on crypto.ts, the daemon's handshake and records: it answers the handshake, checks its
 * allowlist, sends `welcome`, and hands each inner message to `onMessage`. Frames cross on microtasks, in order,
 * like the server forwards them.
 */
export class FakeNode {
	readonly id: string;
	readonly identity: Identity;
	readonly allowed = new Set<string>();
	readonly wire: Wire[] = [];
	readonly received: ClientMessage[] = [];
	readonly pendingEnrolments: string[] = [];
	onMessage: (message: ClientMessage, node: FakeNode) => void = () => {};
	#session: Session | undefined;
	#pending: NodePending | undefined;
	#route: ChannelRoute | undefined;
	#outbox: Promise<void> = Promise.resolve();

	private constructor(id: string, identity: Identity) {
		this.id = id;
		this.identity = identity;
	}

	static async create(id = "node-1"): Promise<FakeNode> {
		return new FakeNode(id, await generateIdentity({ extractable: true }));
	}

	/** A client-side route for a new channel to this node. */
	route(channel = `ch-${Math.random().toString(36).slice(2, 10)}`): ChannelRoute {
		this.#session = undefined;
		this.#pending = undefined;
		let open = true;
		const route: ChannelRoute = {
			channel,
			node: this.id,
			send: (body) => {
				if (!open) return;
				this.wire.push({ from: "client", body });
				queueMicrotask(() => void this.#receive(channel, body));
			},
			close: (code) => {
				if (!open) return;
				open = false;
				this.wire.push({ from: "client", close: code });
			},
			onFrame: () => {},
			onClose: () => {},
		};
		this.#route = route;
		return route;
	}

	/** Sends a body to the client as the server would forward it. */
	deliver(body: Body): void {
		const route = this.#route!;
		queueMicrotask(() => route.onFrame(body));
	}

	/** Ends the channel from the node's side. */
	closeChannel(code: string): void {
		const route = this.#route!;
		this.wire.push({ from: "node", close: code });
		queueMicrotask(() => route.onClose(code));
	}

	/** One inner message, sealed in order. */
	send(message: NodeMessage): Promise<void> {
		const session = this.#session!;
		const sealed = session.seal(JSON.stringify(message));
		this.#outbox = this.#outbox.then(async () => this.deliver((await sealed) as unknown as Body));
		return this.#outbox;
	}

	welcome(): Welcome {
		return {
			type: "welcome",
			node: this.id,
			name: "node01",
			host: "node01.lan",
			home: "/home/me",
			version: "0.3.0",
			buildNumber: 2,
			activeRuns: 0,
			role: "admin",
			protocolVersion: 1,
			capabilities: ["terminal", "files"],
			limits: {
				maxRecordBytes: 1 << 20,
				maxSnapshotBytes: 512 << 10,
				maxReadBytes: 512 << 10,
				maxUploadBytes: 256 << 20,
				maxUploadChunkBytes: 512 << 10,
			},
		};
	}

	async #receive(channel: string, raw: Body): Promise<void> {
		const parsed = parseChannelBody(raw);
		if (!parsed.ok) throw new Error(`fake node: bad body ${JSON.stringify(raw)}`);
		const body = parsed.message;
		const ids = { channel, node: this.id };
		if (body.t === "hs1") {
			const { hs2, pending } = await answerHandshake(this.identity, ids, body);
			this.#pending = pending;
			this.deliver(hs2 as unknown as Body);
		} else if (body.t === "hs3") {
			const { session, clientFingerprint } = await finishNodeHandshake(this.#pending!, body);
			if (!this.allowed.has(clientFingerprint)) {
				this.pendingEnrolments.push(clientFingerprint);
				this.deliver({ t: "hs_error", code: "client_not_allowed", fingerprint: clientFingerprint });
				this.closeChannel("client_not_allowed");
				return;
			}
			this.#session = session;
			await this.send(this.welcome());
		} else if (body.t === "rec") {
			const text = await this.#session!.open(body);
			const message = parseClientMessage(parseJson(text));
			if (!message.ok) throw new Error(`fake node: bad inner message ${text}`);
			this.received.push(message.message);
			this.onMessage(message.message, this);
		}
	}
}

let cryptoInFlight = 0;
let cryptoWaiters: (() => void)[] = [];

function trackCrypto<T>(work: Promise<T>): Promise<T> {
	cryptoInFlight++;
	const done = () => {
		if (--cryptoInFlight > 0) return;
		const waiters = cryptoWaiters;
		cryptoWaiters = [];
		for (const wake of waiters) wake();
	};
	work.then(done, done);
	return work;
}

/**
 * Node's WebCrypto, which jsdom lacks, with every SubtleCrypto call counted until it settles. Install it with
 * `vi.stubGlobal("crypto", nodeCrypto)` wherever a test calls `settle`.
 */
export const nodeCrypto = {
	subtle: new Proxy(webcrypto.subtle, {
		get(target, key) {
			const value: unknown = Reflect.get(target, key, target);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => trackCrypto((value as (...args: unknown[]) => Promise<unknown>).apply(target, args));
		},
	}),
	getRandomValues: <T extends ArrayBufferView | null>(array: T): T => webcrypto.getRandomValues(array as never) as T,
	randomUUID: () => webcrypto.randomUUID(),
} as unknown as Crypto;

/**
 * Lets every queued microtask and WebCrypto call finish: `rounds` macrotasks that end with no SubtleCrypto call in
 * flight. WebCrypto runs on libuv's thread pool, so how many event-loop turns a handshake or a record takes depends on
 * the machine's load; counting turns alone made a loaded run act on a channel still handshaking.
 */
export async function settle(rounds = 20): Promise<void> {
	if (globalThis.crypto !== nodeCrypto) throw new Error('settle() waits on WebCrypto it can see: vi.stubGlobal("crypto", nodeCrypto)');
	for (let quiet = 0; quiet < rounds; ) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		if (cryptoInFlight === 0) quiet++;
		else await new Promise<void>((resolve) => cryptoWaiters.push(resolve));
	}
}

/** In-memory browser socket connecting to a single `FakeNode` with v2 welcome + presence. */
export function socketTo(node: FakeNode, name = "mac"): () => WebSocketLike {
	return () => {
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		let channels = 0;
		const socket: WebSocketLike = {
			readyState: 0,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			send(text: string) {
				const frame = JSON.parse(text) as { type: string; ref?: string; channel?: string; body?: Body; code?: string };
				if (frame.type === "open") {
					const channel = `ch${++channels}`;
					const route = node.route(channel);
					route.onFrame = (body) => emit({ type: "frame", channel, body });
					route.onClose = (code) => emit({ type: "close", channel, code });
					routes.set(channel, route);
					emit({ type: "opened", ref: frame.ref, channel, node: node.id });
				} else if (frame.type === "frame") routes.get(frame.channel!)?.send(frame.body!);
				else if (frame.type === "close") routes.get(frame.channel!)?.close(frame.code!);
				else if (frame.type === "ping") emit({ type: "pong" });
			},
			close() {
				(socket as { readyState: number }).readyState = 3;
			},
		} as WebSocketLike;
		const emit = (frame: object) => {
			const data = JSON.stringify(frame);
			queueMicrotask(() => socket.onmessage?.(new MessageEvent("message", { data })));
		};
		queueMicrotask(() => {
			(socket as { readyState: number }).readyState = 1;
			socket.onopen?.(new Event("open"));
			emit({
				type: "welcome",
				serverVersion: "0.9.0",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
			});
			emit({ type: "nodes", items: [{ id: node.id, name, online: true }] });
		});
		return socket;
	};
}
