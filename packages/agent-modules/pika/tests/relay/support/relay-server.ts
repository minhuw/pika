import type {
	DaemonAgentHttpResponse,
	DaemonRelayConnectOptions,
	DaemonRelayHandle,
	DaemonRelayIpcBridge,
} from "../../../../host-context.ts";
import { type HelloSession, type OnlineSession, type RelayRoom, type RoomMember, type RoomMessage, type Target } from "../../../relay/protocol.ts";
import { waitFor } from "../../support/runtime.ts";

export const TOKEN = "relay-test-token";
type Frame = { type: string; [key: string]: unknown };
export type SentAnswer =
	| {
		status: "delivered" | "queued"; id: string; to: Target; room?: string; notified?: Target[]; unmatched?: string[];
		ambiguous?: { token: string; members: Target[] }[];
	}
	| { status: "rejected"; reason: string };
export interface VirtualSocket {
	readyState: number;
	_socket: { pause(): void; resume(): void };
	send(text: string): void;
	close(code?: number, reason?: string): void;
	terminate(): void;
}
export interface Connection {
	ws: VirtualSocket;
	device: string;
	deviceName?: string;
	openedAt: number;
	session?: HelloSession;
	hello?: HelloSession;
	frames: Frame[];
	closed?: { code: number; reason: string };
	welcomed: boolean;
}
export type PushedMessage = Partial<{ id: string; toHandle: string; room: string; from: unknown; text: string; urgent: boolean; replyTo: string; hops: number; sentAt: string }>;
export interface Routed { id: string; from: string; to: string; text: string; hops: number; urgent: boolean; replyTo?: string }
interface RoomState { name: string; topic?: string; createdAt: string; updatedAt: string; members: Set<string>; messages: RoomMessage[]; representative?: string }

const iso = (ms = Date.now()) => new Date(ms).toISOString();
const named = (c: Connection) => ({ device: c.device, ...(c.deviceName !== undefined ? { deviceName: c.deviceName } : {}) });
const truthy = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => Boolean(v))) as Partial<T>;
const reject = (reason: string): SentAnswer => ({ status: "rejected", reason });
const NOOP_HANDLE: DaemonRelayHandle = { send: () => false, close: () => {} };
let nextPort = 41_000;

/** In-memory relay server delivered through `AgentHostContext.daemon.relay` (zero real sockets). */
export class FakeRelay {
	private ids = 0;
	base = "";
	url = "";
	device = "laptop";
	deviceName: string | undefined;
	features: string[] | undefined = ["relay"];
	authorized = true;
	ackWaitMs = 2_000;
	includeMemberCwd = false;
	limits = { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 };
	readonly recorded = new Set<string>();
	readonly handles = new Map<string, string>();
	readonly upgrades: { at: number; path: string }[] = [];
	readonly connections: Connection[] = [];
	readonly routed: Routed[] = [];
	readonly sessionRequests: { path: string }[] = [];
	readonly httpRequests: { path: string; method: string; body?: unknown }[] = [];
	readonly mailbox = new Map<string, { sessionId: string; frame: Frame }>();
	readonly rooms = new Map<string, RoomState>();
	readonly roomFrames: { sessionId: string; frame: Frame }[] = [];
	onHello?: (hello: HelloSession, connection: Connection) => number | undefined;
	onSend?: (frame: Frame, connection: Connection) => SentAnswer | "none" | undefined;

	async start(base = ""): Promise<this> {
		this.base = base;
		this.url = `http://127.0.0.1:${nextPort++}${base}`;
		return this;
	}
	async stop(): Promise<void> {
		this.terminateAll();
	}

	createBridge(): DaemonRelayIpcBridge {
		return {
			connect: (options) => this.acceptIpc(options),
			http: (options) => Promise.resolve(this.handleHttp(options)),
		};
	}

	handleHttp<T = unknown>(options: Parameters<DaemonRelayIpcBridge["http"]>[0]): DaemonAgentHttpResponse<T> {
		const { path, method = "GET", body } = options;
		this.httpRequests.push({ path, method, body });
		const [pathname, search = ""] = path.split("?");
		const sub = pathname?.startsWith("/api/relay/v1/")
			? pathname.slice(14)
			: pathname?.startsWith("/api/node/relay/")
				? pathname.slice(16)
				: (pathname ?? "").replace(/^\/+/, "");
		const verb = method.toUpperCase();
		const err = (status: number, code?: string): DaemonAgentHttpResponse<T> => ({
			ok: false,
			status,
			...(code ? { code, body: { error: code } } : {}),
		});
		if (sub === "sessions") this.sessionRequests.push({ path });
		if (!this.features?.includes("relay")) return err(404, "relay_disabled");
		if (!this.authorized) return err(401, "unauthorized");
		if (sub === "sessions") return { ok: true, status: 200, data: { items: this.onlineSessions() } as T };
		if (sub === "rooms" && verb === "GET") {
			return { ok: true, status: 200, data: { items: [...this.rooms.keys()].map((n) => this.roomSummary(n)) } as T };
		}
		if (sub === "rooms" && verb === "POST") {
			const b = (typeof body === "string" ? JSON.parse(body) : body ?? {}) as { room?: string; sessionId?: string; action?: string; topic?: string };
			const [name, sid, now] = [(b.room ?? "").trim().replace(/^#/, ""), b.sessionId ?? "", iso()];
			if (!name || !sid) return err(400, "invalid");
			let room = this.rooms.get(name);
			if (b.action === "leave" || b.action === "unrepresent") {
				if (!room) return err(b.action === "leave" ? 400 : 404, b.action === "leave" ? "invalid" : "not_found");
				if (b.action === "leave") { room.members.delete(sid); room.updatedAt = now; }
				if (room.representative === sid) this.setRepresentative(name, undefined);
			} else {
				if (!room) this.rooms.set(name, room = { name, ...truthy({ topic: b.topic }), createdAt: now, updatedAt: now, members: new Set(), messages: [] });
				else if (b.topic) { room.topic = b.topic; room.updatedAt = now; }
				room.members.add(sid);
				if (b.action === "represent") this.setRepresentative(name, sid);
			}
			return { ok: true, status: 200, data: { room: this.roomSummary(name), messages: room!.messages } as T };
		}
		if (sub.startsWith("rooms/") && verb === "GET") {
			const name = decodeURIComponent(sub.slice(6)).replace(/^#/, "");
			const room = this.rooms.get(name);
			if (!room) return err(404, "not_found");
			const q = new URLSearchParams(search);
			const [after, limit] = [Number(q.get("after") ?? 0), Number(q.get("limit") ?? 50)];
			const beforeRaw = q.get("before");
			const before = beforeRaw === null ? undefined : Number(beforeRaw);
			if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(after) || after < 0 || (before !== undefined && (!Number.isInteger(before) || before < 0))) {
				return err(400, "invalid");
			}
			const inRange = room.messages.filter((m) => m.seq > after && (before === undefined || m.seq < before));
			const messages = inRange.slice(-limit);
			const oldest = messages[0];
			const hasMore = oldest !== undefined && inRange.some((m) => m.seq < oldest.seq);
			return { ok: true, status: 200, data: { room: this.roomSummary(name), messages, hasMore, ...(hasMore && oldest ? { nextBefore: oldest.seq } : {}) } as T };
		}
		return err(404, "not_found");
	}

	acceptIpc(options: DaemonRelayConnectOptions): DaemonRelayHandle {
		if (!Array.isArray(this.features) || !this.features.includes("relay")) {
			queueMicrotask(() => options.onUnsupported?.(
				!Array.isArray(this.features)
					? `the pika server at ${this.url} has no relay; relay needs pika 0.3.0 or newer`
					: `relay is turned off on the pika server at ${this.url} (PIKA_RELAY=off)`,
			));
			return NOOP_HANDLE;
		}
		this.upgrades.push({ at: Date.now(), path: `${this.base}/api/node/ws` });
		if (!this.authorized) {
			this.sessionRequests.push({ path: "/api/node/ws" });
			queueMicrotask(() => options.onClose?.(4401, "unauthorized"));
			return NOOP_HANDLE;
		}
		let closed = false;
		let paused = false;
		let deferred: { code: number; reason: string; notify: boolean } | undefined;
		const finish = (code: number, reason: string, notify: boolean) => {
			if (!closed) {
				closed = true;
				ws.readyState = 3;
				c.closed = { code, reason };
				if (notify) options.onClose?.(code, reason);
			}
		};
		const closeWith = (code: number, reason: string, notify: boolean) =>
			paused ? (deferred = notify ? { code, reason, notify } : (deferred ?? { code, reason, notify })) : finish(code, reason, notify);
		const ws: VirtualSocket = {
			readyState: 1,
			_socket: {
				pause: () => { paused = true; },
				resume: () => { paused = false; if (deferred) { const d = deferred; deferred = undefined; finish(d.code, d.reason, d.notify); } },
			},
			send: (text) => { if (!closed) options.onFrame(JSON.parse(text) as Record<string, unknown>); },
			close: (code = 1000, reason = "") => closeWith(code, reason, true),
			terminate: () => finish(1006, "", true),
		};
		const c: Connection = {
			ws,
			device: this.device,
			...(this.deviceName !== undefined ? { deviceName: this.deviceName } : {}),
			openedAt: Date.now(),
			frames: [],
			welcomed: false,
		};
		const dispatch = (f: Frame) => { c.frames.push(f); void this.receive(c, f); };
		this.connections.push(c);
		setTimeout(() => { if (!closed) dispatch({ type: "hello", session: options.hello }); }, 0).unref?.();
		return {
			send: (frame) => closed || ws.readyState !== 1 ? false : (dispatch(structuredClone(frame) as Frame), true),
			close: () => closeWith(1000, "", false),
		};
	}

	private async receive(c: Connection, frame: Frame): Promise<void> {
		if (frame.type === "hello") {
			const hello = frame.session as HelloSession;
			c.hello = structuredClone(hello);
			c.session = structuredClone(hello);
			const code = this.onHello?.(hello, c);
			if (code) { c.ws.close(code); return; }
			for (const other of this.connections) if (other !== c && !other.closed && other.session?.id === hello.id) other.ws.close(4410);
			c.welcomed = true;
			this.sendTo(c, { type: "welcome", ...named(c), serverVersion: "0.3.0", limits: this.limits });
			for (const q of this.mailbox.values()) if (q.sessionId === hello.id) this.sendTo(c, q.frame);
		} else if (frame.type === "ack") this.mailbox.delete(String(frame.id));
		else if (frame.type === "state") { const { type: _type, ...changes } = frame; if (c.session) Object.assign(c.session, changes); }
		else if (frame.type === "send") {
			const answer = this.onSend?.(frame, c) ?? await this.route(c, frame);
			if (answer !== "none") this.sendTo(c, { type: "sent", clientId: frame.clientId, ...answer });
		}
	}

	private targetOf(c: Connection) {
		const s = c.session!;
		return { sessionId: s.id, ...truthy({ handle: this.handles.get(s.id) }), ...named(c), ...truthy({ name: s.name, title: s.title }), project: s.project };
	}
	private target(id: string): Target {
		const c = this.online(id);
		return c?.session ? this.targetOf(c) : { sessionId: id, ...truthy({ handle: this.handles.get(id) }) };
	}
	private resolveHandle(token: string): string {
		if (this.online(token) || this.recorded.has(token)) return token;
		const low = token.toLowerCase();
		for (const [sid, handle] of this.handles) if (handle.toLowerCase() === low) return sid;
		return token;
	}
	private roomSummary(name: string): RelayRoom {
		const room = this.rooms.get(name)!;
		const members: RoomMember[] = [...room.members].map((sid) => {
			const c = this.online(sid);
			const s = c?.session;
			return { sessionId: sid, ...truthy({ handle: this.handles.get(sid) }), ...(c ? named(c) : {}), ...truthy({ name: s?.name, title: s?.title, project: s?.project, cwd: this.includeMemberCwd ? s?.cwd : undefined, model: s?.model }), state: s ? s.state : "offline", online: Boolean(c), joinedAt: room.createdAt };
		});
		return { name: room.name, createdAt: room.createdAt, updatedAt: room.updatedAt, messageCount: room.messages.length, members, ...truthy({ topic: room.topic, lastMessage: room.messages.at(-1), representative: room.representative }) };
	}

	setRepresentative(name: string, sessionId: string | undefined): void {
		const room = this.rooms.get(name);
		if (!room) throw new Error(`no room ${name}`);
		if (room.representative === sessionId) return;
		if (sessionId === undefined) delete room.representative; else { room.members.add(sessionId); room.representative = sessionId; }
		const frame: Frame = { type: "room", room: name, ...truthy({ representative: sessionId }), at: iso() };
		for (const m of room.members) { const c = this.online(m); if (c) { this.roomFrames.push({ sessionId: m, frame }); this.sendTo(c, frame); } }
	}
	addRoom(name: string, members: string[], topic?: string): void {
		const now = iso();
		const room = this.rooms.get(name) ?? { name, ...truthy({ topic }), createdAt: now, updatedAt: now, members: new Set<string>(), messages: [] };
		for (const m of members) room.members.add(m);
		this.rooms.set(name, room);
	}

	private async route(from: Connection, frame: Frame): Promise<SentAnswer> {
		if (frame.replyTo != null && (typeof frame.replyTo !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(frame.replyTo))) return reject("invalid");
		if (frame.mentions != null && (!Array.isArray(frame.mentions) || frame.mentions.some((m) => typeof m !== "string" || !m.trim().replace(/^@/, "")))) return reject("invalid");
		const [hops, now, replyOpt, senderInfo] = [frame.hops as number, iso(), truthy({ replyTo: frame.replyTo ? String(frame.replyTo) : undefined }), { kind: "session" as const, ...this.targetOf(from) }];
		if (typeof frame.room === "string") {
			const [roomName, text] = [frame.room.trim().replace(/^#/, ""), String(frame.text ?? "")];
			if (frame.to != null || !roomName || !text || !Number.isInteger(hops) || hops < 1) return reject("invalid");
			const room = this.rooms.get(roomName);
			if (!room) return reject("unknown_room");
			if (!room.members.has(from.session!.id)) return reject("not_member");
			const raw: string[] = [];
			for (const tok of [...(Array.isArray(frame.mentions) ? frame.mentions.map((m) => String(m).replace(/^@/, "")) : []), ...[...text.matchAll(/(?:^|[\s([{"',:;])@([A-Za-z0-9._-]+)/g)].map((m) => m[1]!)]) if (tok && !raw.some((seen) => seen.toLowerCase() === tok.toLowerCase())) raw.push(tok);
			const isAll = (m: string) => ["all", "everyone", "*"].includes(m.toLowerCase());
			const matches = (sid: string, tok: string) => { const [s, low] = [this.online(sid)?.session, tok.toLowerCase()]; return sid.toLowerCase() === low || this.handles.get(sid)?.toLowerCase() === low || (low.length >= 8 && sid.toLowerCase().startsWith(low)) || [s?.name, s?.title, s?.project].some((v) => v?.toLowerCase() === low); };
			const notifiedIds = [...room.members].filter((sid) => sid !== from.session!.id && (raw.some(isAll) || raw.some((t) => matches(sid, t))));
			const unmatched = raw.filter((t) => !isAll(t) && ![...room.members].some((sid) => matches(sid, t)));
			const [id, notified] = [this.nextId(), notifiedIds.map((sid) => this.target(sid))];
			room.messages.push({ id, seq: room.messages.length + 1, room: roomName, from: senderInfo, text, mentions: notifiedIds, notified, urgent: frame.urgent === true, ...replyOpt, hops, at: now });
			room.updatedAt = now;
			for (const [i, sid] of notifiedIds.entries()) { const tc = this.online(sid); if (tc) this.sendTo(tc, { type: "message", id: i === 0 ? id : this.nextId(), ...truthy({ toHandle: this.handles.get(sid) }), room: roomName, mentions: notifiedIds, text, urgent: frame.urgent === true, hops, sentAt: now, from: senderInfo, ...replyOpt }); }
			return { status: "delivered", id, room: roomName, notified, ...(unmatched.length ? { unmatched } : {}), to: { sessionId: `#${roomName}`, name: `#${roomName}` } };
		}
		const rawTo = typeof frame.to === "string" ? frame.to : "";
		if (!/^[A-Za-z0-9._-]{1,128}$/.test(rawTo) || !String(frame.text ?? "") || !Number.isInteger(hops) || hops < 1) return reject("invalid");
		const to = this.resolveHandle(rawTo);
		if (to === from.session?.id) return reject("self");
		const target = this.online(to);
		if (!target && !this.recorded.has(to)) return reject("unknown_session");
		const id = this.nextId();
		this.routed.push({ id, from: from.session!.id, to, text: String(frame.text), hops, urgent: frame.urgent === true, ...replyOpt });
		if (!target) return { status: "queued", id, to: this.target(to) };
		this.sendTo(target, { type: "message", id, ...truthy({ toHandle: this.handles.get(to) }), text: frame.text, urgent: frame.urgent === true, hops, sentAt: now, from: senderInfo, ...replyOpt });
		return { status: await this.waitForAck(to, id, this.ackWaitMs).then(() => "delivered" as const, () => "queued" as const), id, to: this.target(to) };
	}

	nextId(): string { return `msg-${++this.ids}`; }
	private sendTo(c: Connection, frame: Record<string, unknown>): void { if (c.ws.readyState === 1) c.ws.send(JSON.stringify(frame)); }
	private requireOnline(id: string): Connection { const c = this.online(id); if (!c) throw new Error(`${id} is not online`); return c; }
	online(id: string): Connection | undefined { return this.connections.findLast((c) => c.welcomed && !c.closed && c.session?.id === id); }
	onlineSessions(): OnlineSession[] {
		return this.connections.filter((c) => c.welcomed && !c.closed && c.session).map((c) => {
			const [s, opened] = [c.session!, iso(c.openedAt)];
			return { id: s.id, ...truthy({ handle: this.handles.get(s.id) }), ...named(c), host: s.host, cwd: s.cwd, project: s.project, state: s.state, ...truthy({ name: s.name, title: s.title, model: s.model, piVersion: s.piVersion }), connectedAt: opened, stateSince: opened, lastSeenAt: iso(), recorded: this.recorded.has(s.id) };
		});
	}
	hellos(id?: string): HelloSession[] { return this.connections.flatMap((c) => c.hello && (!id || c.hello.id === id) ? [c.hello] : []); }
	frames(id: string, type?: string): Frame[] { return this.connections.filter((c) => c.hello?.id === id).flatMap((c) => c.frames.filter((f) => !type || f.type === type)); }
	acks(id: string): string[] { return this.frames(id, "ack").map((f) => String(f.id)); }
	private message(m: PushedMessage): Frame & { id: string } { return { type: "message", id: m.id ?? this.nextId(), from: { kind: "session", sessionId: "sender-session", device: "desktop", name: "Sender", project: "elsewhere" }, text: "hello there", urgent: false, hops: 1, sentAt: iso(), ...m }; }
	push(sessionId: string, message: PushedMessage = {}): string { const f = this.message(message); this.sendTo(this.requireOnline(sessionId), f); return f.id; }
	async pushAck(sessionId: string, message: PushedMessage = {}): Promise<string> { const id = this.push(sessionId, message); await this.waitForAck(sessionId, id); return id; }
	queue(sessionId: string, message: PushedMessage = {}): string { const f = this.message(message); this.mailbox.set(f.id, { sessionId, frame: f }); const c = this.online(sessionId); if (c) this.sendTo(c, f); return f.id; }
	expire(id: string): void { this.mailbox.delete(id); }
	async waitForAck(sessionId: string, id: string, timeoutMs = 5_000): Promise<void> { await waitFor(() => this.acks(sessionId).includes(id), timeoutMs, `ack for ${id}`); }
	send(sessionId: string, frame: Record<string, unknown>): void { this.sendTo(this.requireOnline(sessionId), frame); }
	close(sessionId: string, code: number, reason = ""): void { this.requireOnline(sessionId).ws.close(code, reason); }
	terminateAll(): void { for (const c of this.connections) if (!c.closed) c.ws.terminate(); }
}
