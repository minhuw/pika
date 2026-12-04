/**
 * The relay v1 wire contract as the extension speaks it (`docs/specs/RELAY.md`), plus the
 * texts sessions receive. Nothing here touches pi or the network.
 */

export const RELAY_VERSION = "0.1.0";

export const MESSAGE_TYPE = "relay-message";
export const NOTICE_TYPE = "relay-notice";
export const RECEIVED_TYPE = "relay-received";

/**
 * Timings, mutable so tests can shorten them. `deadAfterMs` is the liveness limit of both sides;
 * a connection that stayed online for `stableMs` starts its next backoff from the beginning.
 */
export const timing = {
	healthTimeoutMs: 5_000,
	httpTimeoutMs: 5_000,
	sentTimeoutMs: 10_000,
	deadAfterMs: 45_000,
	backoffBaseMs: 1_000,
	backoffMaxMs: 30_000,
	/** Each delay is scaled by a random factor in [1 - jitter, 1 + jitter], and never exceeds the maximum. */
	jitter: 0.2,
	stableMs: 30_000,
	/**
	 * How long a session waits for `resources_discover`, which pi emits after the last `session_start`
	 * handler, before it decides anyway; only a host that skips that event needs it.
	 */
	decideFallbackMs: 5_000,
	/**
	 * How long a session that closed its connection for a replacement waits for `session_shutdown`
	 * before it takes the replacement for failed or cancelled and reconnects.
	 */
	leaveTimeoutMs: 10_000,
	/** How long a connect waits for pika to name the session's repository before it registers the folder name. */
	projectTimeoutMs: 3_000,
	/** How often a session that held back a message checks whether a compaction or tree summary ended. */
	settlePollMs: 100,
	/**
	 * How long after a session last sent to a session or room, or its model last read a message from
	 * one, it still steers that peer's messages into a busy turn instead of queueing them after it.
	 */
	conversationMs: 30 * 60_000,
	/** How long a side request may take before it counts as failed and the sender gets a busy notice. */
	sideTimeoutMs: 120_000,
	/** How long a representative whose swarm mode went off waits for it to come back before it stops representing. */
	modesGraceMs: 500,
};

/** Close codes after which a session stops reconnecting until its credentials change or `/relay on`. */
export const TERMINAL_CLOSES: ReadonlyMap<number, string> = new Map([
	[4401, "the server revoked this device's token"],
	[4403, "this session id belongs to another device"],
	[4409, "this session is already online from another device"],
	// The process's own reconnect never sees this: it abandons the old socket before opening a new one.
	[4410, "another pi process took over this session"],
	[4503, "relay was turned off on the server"],
]);

export const CLOSE_REASONS: ReadonlyMap<number, string> = new Map([
	[4400, "the server rejected a frame"],
	[4408, "the server did not receive hello in time"],
	[4429, "the server has too many relay connections or online sessions"],
]);

export type SessionState = "idle" | "busy";

export type Sender =
	| { kind: "session"; sessionId: string; device: string; deviceName?: string; name?: string; title?: string; project?: string }
	| { kind: "web" };

export interface Target { sessionId: string; device?: string; deviceName?: string; name?: string; title?: string; project?: string }

export interface HelloSession {
	id: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	host: string;
	model?: string;
	state: SessionState;
	piVersion?: string;
	relayVersion: string;
}

export interface Welcome {
	type: "welcome";
	device: string;
	/** Servers older than 0.4 send no name. */
	deviceName?: string;
	serverVersion: string;
	limits: { ttlSeconds: number; heartbeatSeconds: number; maxTextBytes: number };
}

export interface MessageFrame {
	type: "message";
	id: string;
	room?: string;
	mentions?: string[];
	from: Sender;
	text: string;
	urgent: boolean;
	replyTo?: string;
	hops: number;
	sentAt: string | number;
}

export interface StatusFrame { type: "status"; id: string; status: "delivered" | "expired"; to: Target; at: string | number }

/** `unmatched`: for a room post, the mention tokens that matched no member; servers before it send none. */
export type SentFrame =
	| { type: "sent"; clientId: string; id: string; status: "delivered" | "queued"; to: Target; room?: string; notified?: Target[]; unmatched?: string[] }
	| { type: "sent"; clientId: string; status: "rejected"; reason: string };

export interface RoomMember {
	sessionId: string;
	device?: string;
	deviceName?: string;
	name?: string;
	title?: string;
	project?: string;
	cwd?: string;
	model?: string;
	state: "idle" | "busy" | "offline";
	online: boolean;
	joinedAt: string | number;
}

export interface RoomMessage {
	id: string;
	seq: number;
	room: string;
	from: Sender;
	text: string;
	mentions: string[];
	notified: Target[];
	urgent: boolean;
	replyTo?: string;
	hops: number;
	at: string | number;
}

export interface RelayRoom {
	name: string;
	topic?: string;
	createdAt: string | number;
	updatedAt: string | number;
	messageCount: number;
	members: RoomMember[];
	lastMessage?: RoomMessage;
	/** The session id of the member that represents the user in the room; absent when none does. */
	representative?: string;
}

/** Pushed to every online member when a room's representative changes; servers before representatives send none. */
export interface RoomFrame { type: "room"; room: string; representative?: string; at: string | number }

export interface PeerMember {
	sessionId: string;
	device: string;
	deviceName?: string;
	name?: string;
	title?: string;
	project?: string;
	cwd: string;
	state?: SessionState;
}

/** Pushed when a peer session joins or leaves an active directory/room. */
export interface PeerFrame { type: "peer"; action: "joined" | "left"; peer: PeerMember; at?: string | number }

/** Snapshot of active peer sessions pushed over Relay IPC/WS. */
export interface PeersFrame { type: "peers"; items: PeerMember[]; at?: string | number }

export interface RelayRoomDetail {
	room: RelayRoom;
	messages: RoomMessage[];
}

export interface OnlineSession {
	id: string;
	/** The device id; `deviceName` is its display name, which servers older than 0.4 do not send. */
	device: string;
	deviceName?: string;
	host: string;
	name?: string;
	title?: string;
	cwd: string;
	project: string;
	model?: string;
	state: SessionState;
	piVersion?: string;
	connectedAt: string | number;
	stateSince: string | number;
	lastSeenAt: string | number;
	recorded: boolean;
}

/** `{base}{path}` with `http` mapped to `ws` and `https` to `wss`; the base path is kept. */
export function wsUrl(base: string, path: string): string {
	const url = new URL(`${base.replace(/\/+$/, "")}${path}`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

export const cut = (text: string | undefined, max: number): string | undefined => text === undefined ? undefined : [...text].slice(0, max).join("");

// ESC and 8-bit C1 sequences: strings (OSC, DCS, SOS, PM, APC) up to BEL or ST, CSI, then any other escape.
// A string's body stops at the first ESC or C1 character, so each one is scanned once and the whole
// replacement stays linear; an unterminated string loses only its introducer, and CONTROLS the rest.
const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Zero-width characters and bidirectional controls, which can hide or reorder text on one line.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Text from another device without terminal sequences or control characters other than newline and tab. */
export const sanitize = (text: unknown): string => typeof text === "string" ? text.replace(SEQUENCES, "").replace(CONTROLS, "") : "";

/**
 * A field from another device on one line, without double quotes, zero-width characters, or bidi
 * controls, so it cannot forge a header or disguise what it says.
 */
export const headerField = (text: unknown): string => sanitize(text).replace(INVISIBLE, "").replace(/"/g, "").replace(/\s+/g, " ").trim();

/** A time the server sent, as milliseconds since the epoch; NaN when it cannot be read. */
const millis = (at: string | number | undefined): number => typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : Number.NaN;

/** How a device is shown: its name, else its id. */
export const deviceLabel = (device: { device?: unknown; deviceName?: unknown } | undefined): string => headerField(device?.deviceName) || headerField(device?.device);

/** How a target is named in tool results and notices. */
export function targetLabel(target: Target | undefined, fallbackId?: string): string {
	const id = headerField(target?.sessionId ?? fallbackId) || "an unknown session";
	if (id.startsWith("#")) return `room ${id}`;
	const name = headerField(target?.name) || headerField(target?.title);
	const device = deviceLabel(target);
	return `pi session ${id}${name ? ` ("${name}")` : ""}${device ? ` on ${device}` : ""}`;
}

/** "5 minutes" for the default TTL. */
function ttlText(seconds: number): string {
	if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
	return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/** Closes every message from another session: two sessions that write at once can each miss the other's message. */
const CROSSED = "Messages can cross on the way: if this one adds nothing to what you already sent, do not reply just to say so.";

/**
 * Closes what starts a turn, or follows one, without the user: the model would take its last answer for read and
 * end the new turn with a summary of it, leaving what the user never saw above the relay exchange.
 */
export const UNANSWERED = "Your user has not written since your last answer to them, so do not take that answer as read. If it still holds something they need (a question, a decision, a result), repeat that in full, not as a summary, in the answer that ends this turn, then say what changed since.";

/** What the receiving session's model reads for a message; `unanswered` when it follows an answer the user has not replied to. */
export function messageContent(message: MessageFrame, unanswered = false): string {
	const urgent = message.urgent ? ", marked urgent" : "";
	const id = headerField(message.id);
	const room = headerField(message.room);
	const text = sanitize(message.text);
	if (message.from.kind === "web") {
		if (room) {
			return `[relay] Message ${id} in room #${room} from your user in the pika web UI${urgent}:\n\n${text}\n\nTo read the full room history, call relay_room with action "history" and room "${room}". To reply in the room, call relay_send with room "${room}".`;
		}
		return `[relay] Message ${id} from your user in the pika web UI${urgent}:\n\n${text}`;
	}
	const from = message.from;
	const sessionId = headerField(from.sessionId);
	const name = headerField(from.name) || headerField(from.title);
	const project = headerField(from.project);
	const replyTo = headerField(message.replyTo);
	const closing = `${CROSSED}${unanswered ? `\n\n${UNANSWERED}` : ""}`;
	if (room) {
		const header = `[relay] Message ${id} in room #${room} from pi session ${sessionId}${name ? ` ("${name}")` : ""} on ${deviceLabel(from)}`
			+ `${project ? `, project ${project}` : ""}${replyTo ? `, replying to ${replyTo}` : ""}${urgent}:`;
		return `${header}\n\n${text}\n\nYou were @mentioned in room #${room}. To read the full room history, call relay_room with action "history" and room "${room}". To reply in the room, call relay_send with room "${room}", mentions ["${sessionId}"], and replyTo "${id}". ${closing}`;
	}
	const header = `[relay] Message ${id} from pi session ${sessionId}${name ? ` ("${name}")` : ""} on ${deviceLabel(from)}`
		+ `${project ? `, project ${project}` : ""}${replyTo ? `, replying to ${replyTo}` : ""}${urgent}:`;
	return `${header}\n\n${text}\n\nThis message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "${sessionId}" and replyTo "${id}". ${closing}`;
}

/** The notice for an expired message; `unanswered` as for `messageContent`. */
export function expiredContent(id: string, label: string, ttlSeconds: number, unanswered = false): string {
	return `[relay] Your message ${id} to ${label} expired: it was not delivered within ${ttlText(ttlSeconds)} and was dropped.${unanswered ? `\n\n${UNANSWERED}` : ""}`;
}

/** A short "3m" style duration. */
export function since(at: string | number | undefined, now = Date.now()): string {
	const start = millis(at);
	if (!Number.isFinite(start)) return "unknown";
	const seconds = Math.max(0, Math.round((now - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `${hours}h ${minutes % 60}m`;
	return `${Math.floor(hours / 24)}d`;
}

/** Default user-facing descriptions for server-side relay rejection codes; hosts may override host-specific keys. */
export const BASE_REJECTIONS: Readonly<Record<string, string>> = {
	invalid: "the message is invalid: empty text, a malformed session id, room name, replyTo, or mention, or bad hops",
	self: "that is this session's own id",
	too_large: "the text is too large",
	rate_limited: "this session sent too many messages in the last minute; wait before sending more",
	unknown_session: "no online or recorded pi session has that id; call relay_list for the online sessions",
	mailbox_full: "the target's mailbox is full; try again later",
	not_owner: "that session belongs to another device, so only that device may act for it in rooms",
	unknown_room: "no such chatroom; your user creates rooms with /relay join",
	not_member: "this session is not a member of that room; only your user can add it, with /relay join <room>",
};

/** Collapses whitespace and truncates a message preview to 60 characters for status listings. */
export const preview = (text: string): string => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

/** The mention tokens of a room post that matched no member, cleaned for display. */
export const unmatchedOf = (frame: { unmatched?: unknown }): string[] => Array.isArray(frame.unmatched)
	? frame.unmatched.map((token) => cut(headerField(token), 64)!).filter(Boolean)
	: [];

/** One online session; every field comes from another device. */
export function sessionLine(session: OnlineSession): string {
	const name = headerField(session.name) || headerField(session.title);
	return [
		headerField(session.id), deviceLabel(session), `project ${headerField(session.project)}`, name ? `"${name}"` : "untitled", headerField(session.state),
		headerField(session.model) || "no model", `online ${since(session.connectedAt)}`,
	].join(" · ");
}

export function memberLabel(member: RoomMember): string {
	const name = headerField(member.name) || headerField(member.title) || headerField(member.sessionId);
	const project = headerField(member.project);
	return `${name}${project ? ` (${project})` : ""} [${headerField(member.sessionId)}, ${headerField(member.state)}]`;
}

export function roomLine(room: RelayRoom): string {
	const topic = headerField(room.topic);
	const members = room.members.map(memberLabel).join(", ") || "no members";
	return `#${headerField(room.name)}${topic ? ` — ${topic}` : ""} · ${room.messageCount} msg${room.messageCount === 1 ? "" : "s"} · members: ${members}`;
}

export function roomMessageLine(msg: RoomMessage): string {
	const sender = msg.from.kind === "web"
		? "user (web)"
		: `${headerField(msg.from.name) || headerField(msg.from.title) || headerField(msg.from.sessionId)}${msg.from.project ? ` (${headerField(msg.from.project)})` : ""}`;
	const mentions = msg.mentions?.length ? ` [notified: ${msg.mentions.map(headerField).join(", ")}]` : "";
	return `[#${msg.seq} · ${headerField(msg.id)} · ${since(msg.at)} ago] ${sender}${mentions}: ${sanitize(msg.text)}`;
}

export function sendResult(answer: SentFrame & { status: "delivered" | "queued" }, label: string, ttlSeconds: number): string {
	if (answer.room) {
		const notified = answer.notified ?? [];
		const who = notified.length
			? `notified ${notified.map((t) => targetLabel(t)).join(", ")}`
			: "recorded in room history (no @mentions notified)";
		const unmatched = unmatchedOf(answer);
		return `Posted message ${answer.id} to room #${headerField(answer.room)} (${who}).`
			+ `${unmatched.length ? ` Mentions that reached nobody (not members): ${unmatched.join(", ")}.` : ""}`;
	}
	if (answer.status === "delivered") return `Delivered message ${answer.id} to ${label}.`;
	return `Queued message ${answer.id} for ${label}: it has not been delivered yet. If it is not delivered within ${ttlText(ttlSeconds)} it is dropped and you will get a notice.`;
}
