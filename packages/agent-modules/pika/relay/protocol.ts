import { clip, foldSpaces, plural } from "../util.ts";

export const RELAY_VERSION = "0.1.0";
export const MESSAGE_TYPE = "relay-message";
export const NOTICE_TYPE = "relay-notice";
export const RECEIVED_TYPE = "relay-received";

/** Mutable timings so tests can shorten them. */
export const timing = {
	healthTimeoutMs: 5_000, httpTimeoutMs: 5_000, sentTimeoutMs: 10_000, deadAfterMs: 45_000,
	backoffBaseMs: 1_000, backoffMaxMs: 30_000, jitter: 0.2, stableMs: 30_000,
	decideFallbackMs: 5_000, leaveTimeoutMs: 10_000, projectTimeoutMs: 3_000,
	settlePollMs: 100, conversationMs: 30 * 60_000, sideTimeoutMs: 120_000, modesGraceMs: 500,
};

/** Close codes after which a session stops reconnecting until credentials change or `/relay on`. */
export const TERMINAL_CLOSES: ReadonlyMap<number, string> = new Map([
	[4401, "the server revoked this device's token"],
	[4403, "this session id belongs to another device"],
	[4409, "this session is already online from another device"],
	[4410, "another pi process took over this session"],
	[4503, "relay was turned off on the server"],
]);

export const CLOSE_REASONS: ReadonlyMap<number, string> = new Map([
	[4400, "the server rejected a frame"],
	[4408, "the server did not receive hello in time"],
	[4429, "the server has too many relay connections or online sessions"],
]);

export type SessionState = "idle" | "busy";

interface PeerFields { deviceName?: string; name?: string; title?: string; project?: string }
export interface Target extends PeerFields { sessionId: string; device?: string }
export type Sender = (Target & { kind: "session"; device: string }) | { kind: "web" };

interface SessionFields { id: string; name?: string; title?: string; cwd: string; project: string; host: string; model?: string; state: SessionState; piVersion?: string }
export interface HelloSession extends SessionFields { relayVersion: string }
export interface OnlineSession extends SessionFields { device: string; deviceName?: string; connectedAt: string | number; stateSince: string | number; lastSeenAt: string | number; recorded: boolean }
export interface Welcome { type: "welcome"; device: string; deviceName?: string; serverVersion: string; limits: { ttlSeconds: number; heartbeatSeconds: number; maxTextBytes: number } }

interface BaseMessage { id: string; from: Sender; text: string; urgent: boolean; replyTo?: string; hops: number }
export interface MessageFrame extends BaseMessage { type: "message"; room?: string; mentions?: string[]; sentAt: string | number }
export interface StatusFrame { type: "status"; id: string; status: "delivered" | "expired"; to: Target; at: string | number }

export type SentFrame =
	| { type: "sent"; clientId: string; id: string; status: "delivered" | "queued"; to: Target; room?: string; notified?: Target[]; unmatched?: string[] }
	| { type: "sent"; clientId: string; status: "rejected"; reason: string };

export interface RoomMember extends Target { cwd?: string; model?: string; state: SessionState | "offline"; online: boolean; joinedAt: string | number }
export interface RoomMessage extends BaseMessage { seq: number; room: string; mentions: string[]; notified: Target[]; at: string | number }
export interface RelayRoom { name: string; topic?: string; createdAt: string | number; updatedAt: string | number; messageCount: number; members: RoomMember[]; lastMessage?: RoomMessage; representative?: string }
export interface RoomFrame { type: "room"; room: string; representative?: string; at: string | number }
export interface PeerMember extends Target { device: string; cwd: string; state?: SessionState }
export interface PeerFrame { type: "peer"; action: "joined" | "left"; peer: PeerMember; at?: string | number }
export interface PeersFrame { type: "peers"; items: PeerMember[]; at?: string | number }
export interface RelayRoomDetail { room: RelayRoom; messages: RoomMessage[] }

export function wsUrl(base: string, path: string): string {
	const url = new URL(`${base.replace(/\/+$/, "")}${path}`);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

export const cut = (text: string | undefined, max: number): string | undefined =>
	text === undefined ? undefined : [...text].slice(0, max).join("");

// ESC/C1 strings (linear scan stopping at first ESC/C1), CSI, other escapes, controls, and bidi/zero-width chars.
const SEQUENCES = /(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x80-\x9f]*(?:\x07|\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g;
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Strips terminal sequences and control chars other than newline/tab. */
export const sanitize = (text: unknown): string => (typeof text === "string" ? text.replace(SEQUENCES, "").replace(CONTROLS, "") : "");

/** Single-line field stripped of quotes, invisibles, and bidi controls so remote peers cannot forge headers. */
export const headerField = (text: unknown): string => foldSpaces(sanitize(text).replace(INVISIBLE, "").replace(/"/g, ""));

export const displayName = (peer: { name?: unknown; title?: unknown } | undefined): string => headerField(peer?.name) || headerField(peer?.title);

export const deviceLabel = (device: { device?: unknown; deviceName?: unknown } | undefined): string =>
	headerField(device?.deviceName) || headerField(device?.device);

export function targetLabel(target: Target | undefined, fallbackId?: string): string {
	const id = headerField(target?.sessionId ?? fallbackId) || "an unknown session";
	if (id.startsWith("#")) return `room ${id}`;
	const name = displayName(target);
	const device = deviceLabel(target);
	return `pi session ${id}${name ? ` ("${name}")` : ""}${device ? ` on ${device}` : ""}`;
}

export function senderSummary(from: Sender): string {
	if (from.kind !== "session") return "your user in the pika web UI";
	const name = displayName(from);
	const project = headerField(from.project);
	return `pi session ${headerField(from.sessionId)}${name ? ` ("${name}")` : ""} on ${deviceLabel(from)}${project ? `, project ${project}` : ""}`;
}

const ttlText = (seconds: number): string => (seconds % 60 === 0 ? plural(seconds / 60, "minute") : plural(seconds, "second"));
const CROSSED = "Messages can cross on the way: if this one adds nothing to what you already sent, do not reply just to say so.";

export const UNANSWERED =
	"Your user has not written since your last answer to them, so do not take that answer as read. If it still holds something they need (a question, a decision, a result), repeat that in full, not as a summary, in the answer that ends this turn, then say what changed since.";

export function messageContent(message: MessageFrame, unanswered = false): string {
	const urgent = message.urgent ? ", marked urgent" : "";
	const id = headerField(message.id);
	const room = headerField(message.room);
	const inRoom = room ? ` in room #${room}` : "";
	const text = sanitize(message.text);
	const readRoom = `To read the full room history, call relay_room with action "history" and room "${room}".`;
	if (message.from.kind === "web") {
		const tail = room ? `\n\n${readRoom} To reply in the room, call relay_send with room "${room}".` : "";
		return `[relay] Message ${id}${inRoom} from ${senderSummary(message.from)}${urgent}:\n\n${text}${tail}`;
	}
	const sessionId = headerField(message.from.sessionId);
	const replyTo = headerField(message.replyTo);
	const header = `[relay] Message ${id}${inRoom} from ${senderSummary(message.from)}${replyTo ? `, replying to ${replyTo}` : ""}${urgent}:`;
	const action = room
		? `You were @mentioned in room #${room}. ${readRoom} To reply in the room, call relay_send with room "${room}", mentions ["${sessionId}"], and replyTo "${id}".`
		: `This message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "${sessionId}" and replyTo "${id}".`;
	return `${header}\n\n${text}\n\n${action} ${CROSSED}${unanswered ? `\n\n${UNANSWERED}` : ""}`;
}

export const expiredContent = (id: string, label: string, ttlSeconds: number, unanswered = false): string =>
	`[relay] Your message ${id} to ${label} expired: it was not delivered within ${ttlText(ttlSeconds)} and was dropped.${unanswered ? `\n\n${UNANSWERED}` : ""}`;

export function since(at: string | number | undefined, now = Date.now()): string {
	const start = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : Number.NaN;
	if (!Number.isFinite(start)) return "unknown";
	const seconds = Math.max(0, Math.round((now - start) / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d`;
}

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

export const preview = (text: string): string => clip(foldSpaces(text), 60);

export const unmatchedOf = (frame: { unmatched?: unknown }): string[] =>
	Array.isArray(frame.unmatched) ? frame.unmatched.map((token) => cut(headerField(token), 64)!).filter(Boolean) : [];

export function sessionLine(session: OnlineSession): string {
	const name = displayName(session);
	return [
		headerField(session.id), deviceLabel(session), `project ${headerField(session.project)}`, name ? `"${name}"` : "untitled",
		headerField(session.state), headerField(session.model) || "no model", `online ${since(session.connectedAt)}`,
	].join(" · ");
}

export function memberLabel(member: RoomMember): string {
	const name = displayName(member) || headerField(member.sessionId);
	const project = headerField(member.project);
	return `${name}${project ? ` (${project})` : ""} [${headerField(member.sessionId)}, ${headerField(member.state)}]`;
}

export function roomLine(room: RelayRoom): string {
	const topic = headerField(room.topic);
	const members = room.members.map(memberLabel).join(", ") || "no members";
	return `#${headerField(room.name)}${topic ? ` — ${topic}` : ""} · ${plural(room.messageCount, "msg")} · members: ${members}`;
}

export function roomMessageLine(msg: RoomMessage): string {
	const sender = msg.from.kind === "web"
		? "user (web)"
		: `${displayName(msg.from) || headerField(msg.from.sessionId)}${msg.from.project ? ` (${headerField(msg.from.project)})` : ""}`;
	const mentions = msg.mentions?.length ? ` [notified: ${msg.mentions.map(headerField).join(", ")}]` : "";
	return `[#${msg.seq} · ${headerField(msg.id)} · ${since(msg.at)} ago] ${sender}${mentions}: ${sanitize(msg.text)}`;
}

export function sendResult(answer: SentFrame & { status: "delivered" | "queued" }, label: string, ttlSeconds: number): string {
	if (answer.room) {
		const notified = answer.notified ?? [];
		const who = notified.length ? `notified ${notified.map((t) => targetLabel(t)).join(", ")}` : "recorded in room history (no @mentions notified)";
		const unmatched = unmatchedOf(answer);
		return `Posted message ${answer.id} to room #${headerField(answer.room)} (${who}).${unmatched.length ? ` Mentions that reached nobody (not members): ${unmatched.join(", ")}.` : ""}`;
	}
	if (answer.status === "delivered") return `Delivered message ${answer.id} to ${label}.`;
	return `Queued message ${answer.id} for ${label}: it has not been delivered yet. If it is not delivered within ${ttlText(ttlSeconds)} it is dropped and you will get a notice.`;
}
