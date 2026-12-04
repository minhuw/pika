import { RELAY_IPC_KEY, type RelayHttpFetchOptions, type RelayIpcBridge, type RelayIpcConnectOptions, type RelayIpcHandle } from "../../../relay/connection.ts";
import { BASE_REJECTIONS, type HelloSession, type OnlineSession, type RelayRoom, type RoomMember, type RoomMessage, type Target } from "../../../relay/protocol.ts";

export const TOKEN = "relay-test-token";

type Frame = { type: string; [key: string]: unknown };
/** A `sent` frame without its type and client id. */
export type SentAnswer =
	| { status: "delivered" | "queued"; id: string; to: Target; room?: string; notified?: Target[]; unmatched?: string[] }
	| { status: "rejected"; reason: string };

/** Lightweight virtual socket handle backing each in-process IPC connection. */
export interface VirtualSocket {
	readyState: number;
	_socket: { pause(): void; resume(): void };
	send(text: string): void;
	close(code?: number, reason?: string): void;
	terminate(): void;
}

/** One session connection the fake relay accepted over IPC. */
export interface Connection {
	ws: VirtualSocket;
	device: string;
	deviceName?: string;
	openedAt: number;
	/** The session as `hello` described it, with later `state` frames applied. */
	session?: HelloSession;
	/** The `hello` exactly as it arrived. */
	hello?: HelloSession;
	frames: Frame[];
	closed?: { code: number; reason: string };
	welcomed: boolean;
}

type PushedMessage = Partial<{ id: string; room: string; from: unknown; text: string; urgent: boolean; replyTo: string; hops: number; sentAt: string }>;

/** A message the default `send` handling routed between two connections. */
export interface Routed { id: string; from: string; to: string; text: string; hops: number; urgent: boolean; replyTo?: string }

/** The device fields of an object that names a connection's device. */
const named = (connection: Connection) => ({ device: connection.device, ...(connection.deviceName !== undefined ? { deviceName: connection.deviceName } : {}) });

const ACTIVE_RELAYS = new Map<string, FakeRelay>();
let nextVirtualPort = 41_000;

const IPC_BRIDGE: RelayIpcBridge = {
	connect(options: RelayIpcConnectOptions): RelayIpcHandle {
		const target = ACTIVE_RELAYS.get(options.credentials.url);
		if (!target) {
			throw new Error(`could not connect to ${options.credentials.url}`);
		}
		return target.acceptIpc(options);
	},
	async fetch(options: RelayHttpFetchOptions): Promise<unknown> {
		const target = ACTIVE_RELAYS.get(options.url);
		if (!target) {
			throw new Error(`could not reach ${options.url}: server stopped`);
		}
		return target.handleHttpFetch(options);
	},
};

function ensureBridgeInstalled(): void {
	const g = globalThis as Record<PropertyKey, unknown>;
	if (!g[RELAY_IPC_KEY]) {
		g[RELAY_IPC_KEY] = IPC_BRIDGE;
	}
}

function maybeRemoveBridge(): void {
	const g = globalThis as Record<PropertyKey, unknown>;
	if (ACTIVE_RELAYS.size === 0 && g[RELAY_IPC_KEY] === IPC_BRIDGE) {
		delete g[RELAY_IPC_KEY];
	}
}

/**
 * An in-memory relay server delivered through `Symbol.for("pi-pika.relay-ipc")` (zero real sockets):
 * handles `features`, bearer auth, sessions & rooms HTTP routes, and message routing between sessions.
 */
export class FakeRelay {
	private ids = 0;
	base = "";
	url = "";
	/** `undefined` answers health like a pika server older than 0.3.0. */
	features: string[] | undefined = ["relay"];
	readonly tokens = new Set([TOKEN]);
	device = "laptop";
	/** The device's display name; undefined answers like a server older than 0.4, which sends none. */
	deviceName: string | undefined;
	/** Every attach attempt, accepted or not. */
	readonly upgrades: { at: number; authorization?: string; path: string }[] = [];
	readonly connections: Connection[] = [];
	/** Session ids pika has "recorded"; sends to them are queued while they are offline. */
	readonly recorded = new Set<string>();
	readonly routed: Routed[] = [];
	readonly sessionRequests: { authorization?: string }[] = [];
	/** A close code to answer a `hello` with instead of `welcome`. */
	onHello?: (hello: HelloSession, connection: Connection) => number | undefined;
	/** Answers a `send` instead of the default routing; undefined routes it as usual, "none" never answers. */
	onSend?: (frame: Frame, connection: Connection) => SentAnswer | "none" | undefined;
	/** How long a routed message waits for its `ack` before `sent` says queued; 2 s as in the contract. */
	ackWaitMs = 2_000;
	limits = { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 };
	/** Messages `queue` accepted: pushed on every welcome of their target until acknowledged or expired. */
	readonly mailbox = new Map<string, { sessionId: string; frame: Frame }>();
	readonly rooms = new Map<string, { name: string; topic?: string; createdAt: string; updatedAt: string; members: Set<string>; messages: RoomMessage[]; representative?: string }>();
	/** When true, `roomSummary` includes `cwd` on online `RoomMember`s (RFC-008 §4.2). */
	includeMemberCwd = false;
	/** Every `room` frame pushed, with the session it went to. */
	readonly roomFrames: { sessionId: string; frame: Frame }[] = [];

	async start(base = ""): Promise<this> {
		this.base = base;
		const port = nextVirtualPort++;
		this.url = `http://127.0.0.1:${port}${base}`;
		ACTIVE_RELAYS.set(this.url, this);
		ensureBridgeInstalled();
		return this;
	}

	async stop(): Promise<void> {
		for (const connection of this.connections) {
			if (!connection.closed) connection.ws.terminate();
		}
		ACTIVE_RELAYS.delete(this.url);
		maybeRemoveBridge();
	}

	private authorizedToken(token: string): boolean {
		return this.tokens.has(token);
	}

	handleHttpFetch(options: RelayHttpFetchOptions): unknown {
		const { url, token, path, init, rejections = BASE_REJECTIONS, notFoundMessage = "no such chatroom exists yet" } = options;
		const [pathname, search = ""] = path.split("?");
		const method = (init?.method ?? "GET").toUpperCase();
		const respondError = (status: number, errBody?: { error?: string }): never => {
			if (status === 401) throw new Error("the server rejected this device's token (HTTP 401)");
			if (status === 404 && errBody?.error === "not_found") throw new Error(notFoundMessage);
			if (status === 404) throw new Error(`the pika server at ${url} has no relay (HTTP 404)`);
			if (typeof errBody?.error === "string") throw new Error(`relay error (${errBody.error}): ${rejections[errBody.error] ?? errBody.error}`);
			throw new Error(`unexpected HTTP ${status} from ${url}`);
		};

		if (pathname === "/api/relay/v1/sessions") {
			this.sessionRequests.push({ authorization: `Bearer ${token}` });
			if (!this.features?.includes("relay")) respondError(404, { error: "relay_disabled" });
			if (!this.authorizedToken(token)) respondError(401, { error: "unauthorized" });
			return { items: this.onlineSessions() };
		}
		if (pathname === "/api/relay/v1/rooms" && method === "GET") {
			if (!this.features?.includes("relay")) respondError(404, { error: "relay_disabled" });
			if (!this.authorizedToken(token)) respondError(401, { error: "unauthorized" });
			return { items: [...this.rooms.keys()].map((name) => this.roomSummary(name)) };
		}
		if (pathname === "/api/relay/v1/rooms" && method === "POST") {
			if (!this.features?.includes("relay")) respondError(404, { error: "relay_disabled" });
			if (!this.authorizedToken(token)) respondError(401, { error: "unauthorized" });
			const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { room?: string; sessionId?: string; action?: string; topic?: string };
			const name = (body.room ?? "").trim().replace(/^#/, "");
			const sid = body.sessionId ?? "";
			if (!name || !sid) respondError(400, { error: "invalid" });
			const now = new Date().toISOString();
			let room = this.rooms.get(name);
			if (body.action === "leave") {
				if (!room) respondError(400, { error: "invalid" });
				room!.members.delete(sid);
				room!.updatedAt = now;
				if (room!.representative === sid) this.setRepresentative(name, undefined);
			} else if (body.action === "unrepresent") {
				if (!room) respondError(404, { error: "not_found" });
				if (room!.representative === sid) this.setRepresentative(name, undefined);
			} else {
				if (!room) {
					room = { name, ...(body.topic ? { topic: body.topic } : {}), createdAt: now, updatedAt: now, members: new Set(), messages: [] };
					this.rooms.set(name, room);
				} else if (body.topic) {
					room.topic = body.topic;
					room.updatedAt = now;
				}
				room.members.add(sid);
				if (body.action === "represent") this.setRepresentative(name, sid);
			}
			return { room: this.roomSummary(name), messages: room!.messages };
		}
		if (pathname?.startsWith("/api/relay/v1/rooms/") && method === "GET") {
			if (!this.features?.includes("relay")) respondError(404, { error: "relay_disabled" });
			if (!this.authorizedToken(token)) respondError(401, { error: "unauthorized" });
			const name = decodeURIComponent(pathname.slice("/api/relay/v1/rooms/".length)).replace(/^#/, "");
			const room = this.rooms.get(name);
			if (!room) respondError(404, { error: "not_found" });
			const query = new URLSearchParams(search);
			const after = Number(query.get("after") ?? 0);
			const limit = Number(query.get("limit") ?? 50);
			if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(after) || after < 0) respondError(400, { error: "invalid" });
			const messages = room!.messages.filter((m) => m.seq > after).slice(-limit);
			return { room: this.roomSummary(name), messages };
		}
		respondError(404, { error: "not_found" });
	}

	acceptIpc(options: RelayIpcConnectOptions): RelayIpcHandle {
		if (!Array.isArray(this.features)) {
			const reason = `the pika server at ${options.credentials.url} has no relay; relay needs pika 0.3.0 or newer`;
			queueMicrotask(() => options.onUnsupported?.(reason));
			return { send: () => false, close: () => {} };
		}
		if (!this.features.includes("relay")) {
			const reason = `relay is turned off on the pika server at ${options.credentials.url} (PIKA_RELAY=off)`;
			queueMicrotask(() => options.onUnsupported?.(reason));
			return { send: () => false, close: () => {} };
		}

		const authorization = `Bearer ${options.credentials.token}`;
		this.upgrades.push({ at: Date.now(), authorization, path: `${this.base}/api/relay/v1/connect` });
		if (!this.authorizedToken(options.credentials.token)) {
			this.sessionRequests.push({ authorization });
			queueMicrotask(() => {
				options.onState?.({ kind: "stopped", reason: "the server rejected this device's token (HTTP 401); run /pika login again" });
			});
			return { send: () => false, close: () => {} };
		}

		let closed = false;
		let paused = false;
		let deferredClose: { code: number; reason: string; notify: boolean } | undefined;
		const ws: VirtualSocket = {
			readyState: 1,
			_socket: {
				pause: () => { paused = true; },
				resume: () => {
					paused = false;
					if (deferredClose && !closed) {
						const { code, reason, notify } = deferredClose;
						deferredClose = undefined;
						closed = true;
						ws.readyState = 3;
						connection.closed = { code, reason };
						if (notify) options.onClose?.(code, reason);
					}
				},
			},
			send: (text: string) => {
				if (closed) return;
				options.onFrame(text);
			},
			close: (code = 1000, reason = "") => {
				if (closed) return;
				if (paused) {
					deferredClose = { code, reason, notify: true };
					return;
				}
				closed = true;
				ws.readyState = 3;
				connection.closed = { code, reason };
				options.onClose?.(code, reason);
			},
			terminate: () => {
				if (closed) return;
				closed = true;
				ws.readyState = 3;
				connection.closed = { code: 1006, reason: "" };
				options.onClose?.(1006, "");
			},
		};
		const connection: Connection = {
			ws,
			device: this.device,
			...(this.deviceName !== undefined ? { deviceName: this.deviceName } : {}),
			openedAt: Date.now(),
			frames: [],
			welcomed: false,
		};
		this.connections.push(connection);

		const timer = setTimeout(() => {
			if (closed) return;
			const helloFrame: Frame = { type: "hello", session: options.hello };
			connection.frames.push(helloFrame);
			void this.receive(connection, helloFrame);
		}, 0);
		timer.unref?.();

		return {
			send: (frame: Record<string, unknown>) => {
				if (closed || ws.readyState !== 1) return false;
				const parsed = structuredClone(frame) as Frame;
				connection.frames.push(parsed);
				void this.receive(connection, parsed);
				return true;
			},
			close: () => {
				if (closed) return;
				if (paused) {
					deferredClose ??= { code: 1000, reason: "", notify: false };
					return;
				}
				closed = true;
				ws.readyState = 3;
				connection.closed = { code: 1000, reason: "" };
			},
		};
	}

	private async receive(connection: Connection, frame: Frame): Promise<void> {
		if (frame.type === "hello") {
			const hello = frame.session as HelloSession;
			connection.hello = structuredClone(hello);
			connection.session = structuredClone(hello);
			const code = this.onHello?.(hello, connection);
			if (code) { connection.ws.close(code); return; }
			for (const other of this.connections) {
				if (other !== connection && !other.closed && other.session?.id === hello.id) other.ws.close(4410);
			}
			connection.welcomed = true;
			this.sendTo(connection, { type: "welcome", ...named(connection), serverVersion: "0.3.0", limits: this.limits });
			for (const queued of this.mailbox.values()) if (queued.sessionId === hello.id) this.sendTo(connection, queued.frame);
		} else if (frame.type === "ack") {
			this.mailbox.delete(String(frame.id));
		} else if (frame.type === "state") {
			const { type: _type, ...changes } = frame;
			if (connection.session) Object.assign(connection.session, changes);
		} else if (frame.type === "send") {
			const answer = this.onSend?.(frame, connection) ?? await this.route(connection, frame);
			if (answer !== "none") this.sendTo(connection, { type: "sent", clientId: frame.clientId, ...answer });
		}
	}

	private target(id: string): Target {
		const session = this.online(id)?.session;
		return session ? { sessionId: id, ...named(this.online(id)!), ...(session.name ? { name: session.name } : {}), ...(session.title ? { title: session.title } : {}), project: session.project } : { sessionId: id };
	}

	private roomSummary(name: string): RelayRoom {
		const room = this.rooms.get(name)!;
		const members: RoomMember[] = [...room.members].map((sid) => {
			const conn = this.online(sid);
			const s = conn?.session;
			return {
				sessionId: sid,
				...(conn ? named(conn) : {}),
				...(s?.name ? { name: s.name } : {}),
				...(s?.title ? { title: s.title } : {}),
				...(s?.project ? { project: s.project } : {}),
				...(this.includeMemberCwd && s?.cwd ? { cwd: s.cwd } : {}),
				...(s?.model ? { model: s.model } : {}),
				state: s ? s.state : "offline",
				online: Boolean(conn),
				joinedAt: room.createdAt,
			};
		});
		const lastMessage = room.messages.at(-1);
		return {
			name: room.name,
			...(room.topic ? { topic: room.topic } : {}),
			createdAt: room.createdAt,
			updatedAt: room.updatedAt,
			messageCount: room.messages.length,
			members,
			...(lastMessage ? { lastMessage } : {}),
			...(room.representative ? { representative: room.representative } : {}),
		};
	}

	setRepresentative(name: string, sessionId: string | undefined): void {
		const room = this.rooms.get(name);
		if (!room) throw new Error(`no room ${name}`);
		if (room.representative === sessionId) return;
		if (sessionId === undefined) delete room.representative;
		else { room.members.add(sessionId); room.representative = sessionId; }
		const frame: Frame = { type: "room", room: name, ...(sessionId ? { representative: sessionId } : {}), at: new Date().toISOString() };
		for (const member of room.members) {
			const connection = this.online(member);
			if (!connection) continue;
			this.roomFrames.push({ sessionId: member, frame });
			this.sendTo(connection, frame);
		}
	}

	addRoom(name: string, members: string[], topic?: string): void {
		const now = new Date().toISOString();
		const room = this.rooms.get(name) ?? { name, ...(topic ? { topic } : {}), createdAt: now, updatedAt: now, members: new Set<string>(), messages: [] };
		for (const member of members) room.members.add(member);
		this.rooms.set(name, room);
	}

	private async route(from: Connection, frame: Frame): Promise<SentAnswer> {
		if (frame.replyTo !== undefined && frame.replyTo !== null && (typeof frame.replyTo !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.replyTo))) {
			return { status: "rejected", reason: "invalid" };
		}
		if (frame.mentions !== undefined && frame.mentions !== null
			&& (!Array.isArray(frame.mentions) || frame.mentions.some((m) => typeof m !== "string" || !m.trim().replace(/^@/, "")))) {
			return { status: "rejected", reason: "invalid" };
		}
		if (typeof frame.room === "string") {
			if (frame.to !== undefined && frame.to !== null) return { status: "rejected", reason: "invalid" };
			const roomName = frame.room.trim().replace(/^#/, "");
			const text = String(frame.text ?? "");
			const hops = frame.hops as number;
			if (!roomName || !text || !Number.isInteger(hops) || hops < 1) return { status: "rejected", reason: "invalid" };
			const now = new Date().toISOString();
			const room = this.rooms.get(roomName);
			if (!room) return { status: "rejected", reason: "unknown_room" };
			const sender = from.session!;
			if (!room.members.has(sender.id)) return { status: "rejected", reason: "not_member" };
			const rawMentions: string[] = [];
			for (const token of [
				...(Array.isArray(frame.mentions) ? frame.mentions.map((m) => String(m).replace(/^@/, "")) : []),
				...[...text.matchAll(/(?:^|[\s([{"',:;])@([A-Za-z0-9._-]+)/g)].map((m) => m[1]!),
			]) if (token && !rawMentions.some((seen) => seen.toLowerCase() === token.toLowerCase())) rawMentions.push(token);
			const isAll = (m: string) => m.toLowerCase() === "all" || m.toLowerCase() === "everyone" || m === "*";
			const all = rawMentions.some(isAll);
			const others = [...room.members].filter((sid) => sid !== sender.id);
			const matches = (sid: string, tok: string) => {
				const s = this.online(sid)?.session;
				const low = tok.toLowerCase();
				return sid.toLowerCase() === low
					|| (low.length >= 8 && sid.toLowerCase().startsWith(low))
					|| s?.name?.toLowerCase() === low
					|| s?.title?.toLowerCase() === low
					|| s?.project?.toLowerCase() === low;
			};
			const notifiedIds = others.filter((sid) => all || rawMentions.some((tok) => matches(sid, tok)));
			const unmatched = rawMentions.filter((tok) => !isAll(tok) && ![...room.members].some((sid) => matches(sid, tok)));
			const id = this.nextId();
			const notified = notifiedIds.map((sid) => this.target(sid));
			const senderInfo = {
				kind: "session" as const,
				sessionId: sender.id,
				...named(from),
				...(sender.name ? { name: sender.name } : {}),
				...(sender.title ? { title: sender.title } : {}),
				project: sender.project,
			};
			room.messages.push({
				id,
				seq: room.messages.length + 1,
				room: roomName,
				from: senderInfo,
				text,
				mentions: notifiedIds,
				notified,
				urgent: frame.urgent === true,
				...(frame.replyTo ? { replyTo: String(frame.replyTo) } : {}),
				hops,
				at: now,
			});
			room.updatedAt = now;
			for (const [idx, sid] of notifiedIds.entries()) {
				const targetConn = this.online(sid);
				if (targetConn) {
					this.sendTo(targetConn, {
						type: "message",
						id: idx === 0 ? id : this.nextId(),
						room: roomName,
						mentions: notifiedIds,
						text,
						urgent: frame.urgent === true,
						hops,
						sentAt: now,
						from: senderInfo,
						...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
					});
				}
			}
			return {
				status: "delivered",
				id,
				room: roomName,
				notified,
				...(unmatched.length ? { unmatched } : {}),
				to: { sessionId: `#${roomName}`, name: `#${roomName}` },
			};
		}
		const to = typeof frame.to === "string" ? frame.to : "";
		const hops = frame.hops as number;
		if (!/^[A-Za-z0-9._-]{1,128}$/.test(to) || !String(frame.text ?? "") || !Number.isInteger(hops) || hops < 1) return { status: "rejected", reason: "invalid" };
		if (to === from.session?.id) return { status: "rejected", reason: "self" };
		const target = this.online(to);
		if (!target && !this.recorded.has(to)) return { status: "rejected", reason: "unknown_session" };
		const id = this.nextId();
		this.routed.push({ id, from: from.session!.id, to, text: String(frame.text), hops, urgent: frame.urgent === true, ...(frame.replyTo ? { replyTo: String(frame.replyTo) } : {}) });
		if (!target) return { status: "queued", id, to: this.target(to) };
		const sender = from.session!;
		this.sendTo(target, {
			type: "message", id, text: frame.text, urgent: frame.urgent === true, hops, sentAt: new Date().toISOString(),
			from: { kind: "session", sessionId: sender.id, ...named(from), ...(sender.name ? { name: sender.name } : {}), ...(sender.title ? { title: sender.title } : {}), project: sender.project },
			...(frame.replyTo ? { replyTo: frame.replyTo } : {}),
		});
		const acked = await this.waitForAck(to, id, this.ackWaitMs).then(() => true, () => false);
		return { status: acked ? "delivered" : "queued", id, to: this.target(to) };
	}

	nextId(): string { return `msg-${++this.ids}`; }

	private sendTo(connection: Connection, frame: Record<string, unknown>): void {
		if (connection.ws.readyState === 1) connection.ws.send(JSON.stringify(frame));
	}

	online(id: string): Connection | undefined {
		return this.connections.findLast((connection) => connection.welcomed && !connection.closed && connection.session?.id === id);
	}

	onlineSessions(): OnlineSession[] {
		return this.connections.filter((connection) => connection.welcomed && !connection.closed && connection.session).map((connection) => {
			const session = connection.session!;
			return {
				id: session.id, ...named(connection), host: session.host, cwd: session.cwd, project: session.project, state: session.state,
				...(session.name ? { name: session.name } : {}), ...(session.title ? { title: session.title } : {}), ...(session.model ? { model: session.model } : {}),
				...(session.piVersion ? { piVersion: session.piVersion } : {}),
				connectedAt: new Date(connection.openedAt).toISOString(), stateSince: new Date(connection.openedAt).toISOString(), lastSeenAt: new Date().toISOString(),
				recorded: this.recorded.has(session.id),
			};
		});
	}

	hellos(id?: string): HelloSession[] {
		return this.connections.flatMap((connection) => connection.hello && (!id || connection.hello.id === id) ? [connection.hello] : []);
	}

	frames(id: string, type?: string): Frame[] {
		return this.connections.filter((connection) => connection.hello?.id === id).flatMap((connection) => connection.frames.filter((frame) => !type || frame.type === type));
	}

	acks(id: string): string[] { return this.frames(id, "ack").map((frame) => String(frame.id)); }

	private message(message: PushedMessage): Frame & { id: string } {
		return {
			type: "message", id: message.id ?? this.nextId(), from: { kind: "session", sessionId: "sender-session", device: "desktop", name: "Sender", project: "elsewhere" },
			text: "hello there", urgent: false, hops: 1, sentAt: new Date().toISOString(), ...message,
		};
	}

	push(sessionId: string, message: PushedMessage = {}): string {
		const connection = this.online(sessionId);
		if (!connection) throw new Error(`${sessionId} is not online`);
		const frame = this.message(message);
		this.sendTo(connection, frame);
		return frame.id;
	}

	queue(sessionId: string, message: PushedMessage = {}): string {
		const frame = this.message(message);
		this.mailbox.set(frame.id, { sessionId, frame });
		const connection = this.online(sessionId);
		if (connection) this.sendTo(connection, frame);
		return frame.id;
	}

	expire(id: string): void { this.mailbox.delete(id); }

	async waitForAck(sessionId: string, id: string, timeoutMs = 5_000): Promise<void> {
		const started = Date.now();
		while (!this.acks(sessionId).includes(id)) {
			if (Date.now() - started > timeoutMs) throw new Error(`no ack for ${id}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	send(sessionId: string, frame: Record<string, unknown>): void {
		const connection = this.online(sessionId);
		if (!connection) throw new Error(`${sessionId} is not online`);
		this.sendTo(connection, frame);
	}

	close(sessionId: string, code: number, reason = ""): void {
		const connection = this.online(sessionId);
		if (!connection) throw new Error(`${sessionId} is not online`);
		connection.ws.close(code, reason);
	}

	terminateAll(): void {
		for (const connection of this.connections) if (!connection.closed) connection.ws.terminate();
	}
}
