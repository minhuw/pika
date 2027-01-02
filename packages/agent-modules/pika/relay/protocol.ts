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

/**
 * `handle`, here and below: the session's name in chatrooms ("Milo"), which the server gives it when it first joins one
 * and never changes. Absent for a session that was never in a room, and from servers before handles.
 */
interface PeerFields { handle?: string; deviceName?: string; name?: string; title?: string; project?: string }
export interface Target extends PeerFields { sessionId: string; device?: string }
export type Sender = (Target & { kind: "session"; device: string }) | { kind: "web" };

interface SessionFields { id: string; name?: string; title?: string; cwd: string; project: string; host: string; model?: string; state: SessionState; piVersion?: string }
export interface HelloSession extends SessionFields { relayVersion: string }
export interface OnlineSession extends SessionFields { handle?: string; device: string; deviceName?: string; connectedAt: string | number; stateSince: string | number; lastSeenAt: string | number; recorded: boolean }
export interface Welcome { type: "welcome"; device: string; deviceName?: string; serverVersion: string; limits: { ttlSeconds: number; heartbeatSeconds: number; maxTextBytes: number } }

interface BaseMessage { id: string; from: Sender; text: string; urgent: boolean; replyTo?: string; hops: number }
export interface MessageFrame extends BaseMessage { type: "message"; toHandle?: string; room?: string; mentions?: string[]; sentAt: string | number }
export interface StatusFrame { type: "status"; id: string; status: "delivered" | "expired"; sessionId?: string; to: Target; at: string | number }

export type SentFrame =
	| {
		type: "sent"; clientId: string; id: string; status: "delivered" | "queued"; to: Target; room?: string; notified?: Target[]; unmatched?: string[];
		ambiguous?: { token: string; members: Target[] }[];
	}
	| { type: "sent"; clientId: string; status: "rejected"; reason: string };

export interface RoomMember extends Target { cwd?: string; model?: string; state: SessionState | "offline"; online: boolean; joinedAt: string | number }
export interface RoomMessage extends BaseMessage { seq: number; room: string; mentions: string[]; notified: Target[]; at: string | number }
export interface RelayRoom { name: string; topic?: string; createdAt: string | number; updatedAt: string | number; messageCount: number; members: RoomMember[]; lastMessage?: RoomMessage; representative?: string }
export interface RoomFrame { type: "room"; room: string; representative?: string; at: string | number }
export interface RelayRoomDetail { room: RelayRoom; messages: RoomMessage[]; hasMore?: boolean; nextBefore?: number }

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

interface NamedSession { sessionId: string; handle?: string; name?: string; title?: string }

/** A session as the model reads it: `Milo (pi session <id>, "<title>")`, or `pi session <id> ("<title>")` without a handle. */
export function sessionLabel(session: NamedSession, title = displayName(session)): string {
	const id = headerField(session.sessionId);
	const handle = headerField(session.handle);
	if (handle) return `${handle} (pi session ${id}${title ? `, "${title}"` : ""})`;
	return `pi session ${id}${title ? ` ("${title}")` : ""}`;
}

/** Where a message of a session comes from: the session, its device, and its project. */
export function originLabel(from: Extract<Sender, { kind: "session" }>): string {
	const project = headerField(from.project);
	return `${sessionLabel(from)} on ${deviceLabel(from)}${project ? `, project ${project}` : ""}`;
}

export function targetLabel(target: Target | undefined, fallbackId?: string): string {
	const id = headerField(target?.sessionId ?? fallbackId) || "an unknown session";
	if (id.startsWith("#")) return `room ${id}`;
	const device = deviceLabel(target);
	return `${sessionLabel({ ...target, sessionId: id })}${device ? ` on ${device}` : ""}`;
}

export function senderSummary(from: Sender): string {
	return from.kind === "session" ? originLabel(from) : "your user in the pika web UI";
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
	const me = headerField(message.toHandle);
	const readRoom = `To read the full room history, call relay_room with action "history" and room "${room}".`;
	if (message.from.kind === "web") {
		const tail = room ? `\n\n${me ? `You (${me}) were @mentioned in room #${room}. ` : ""}${readRoom} To reply in the room, call relay_send with room "${room}".` : "";
		return `[relay] Message ${id}${inRoom} from ${senderSummary(message.from)}${urgent}:\n\n${text}${tail}`;
	}
	const address = headerField(message.from.handle) || headerField(message.from.sessionId);
	const replyTo = headerField(message.replyTo);
	const header = `[relay] Message ${id}${inRoom} from ${senderSummary(message.from)}${replyTo ? `, replying to ${replyTo}` : ""}${urgent}:`;
	const action = room
		? `You${me ? ` (${me})` : ""} were @mentioned in room #${room}. ${readRoom} To reply in the room, call relay_send with room "${room}", mentions ["${address}"], and replyTo "${id}".`
		: `This message came from another pi session through pika relay, not from your user. To answer, call relay_send with to "${address}" and replyTo "${id}".`;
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
	self: "that is this session's own name or id",
	too_large: "the text is too large",
	rate_limited: "this session sent too many messages in the last minute; wait before sending more",
	unknown_session: "no online or recorded pi session has that name or id; call relay_list for the online sessions",
	mailbox_full: "the target's mailbox is full; try again later",
	not_owner: "that session belongs to another device, so only that device may act for it in rooms",
	unknown_room: "no such chatroom; your user creates rooms with /relay join",
	not_member: "this session is not a member of that room; only your user can add it, with /relay join <room>",
	bot_controlled: "this session is controlled by a Bot; relay rooms are not available to it",
};

export const preview = (text: string): string => clip(foldSpaces(text), 60);

const mentionToken = (token: unknown): string => cut(headerField(token), 64)!;

const ambiguousMentions = (frame: { ambiguous?: unknown }): { token: string; members: string[] }[] => Array.isArray(frame.ambiguous)
	? (frame.ambiguous as { token?: unknown; members?: unknown }[]).map((item) => ({
		token: mentionToken(item?.token),
		members: Array.isArray(item?.members) ? (item.members as Target[]).map((member) => headerField(member?.handle) || headerField(member?.sessionId)).filter(Boolean) : [],
	})).filter((item) => item.token)
	: [];

/** The ambiguous mention tokens of a room post with the members they match, for display: `019a0f3c (Milo, Nora)`. */
export const ambiguousOf = (frame: { ambiguous?: unknown }): string[] =>
	ambiguousMentions(frame).map(({ token, members }) => `${token} (${members.join(", ")})`);

/** The mention tokens of a room post that matched no member, cleaned for display; the ambiguous ones are not among them. */
export const unmatchedOf = (frame: { unmatched?: unknown; ambiguous?: unknown }): string[] => {
	const ambiguous = new Set(ambiguousMentions(frame).map((item) => item.token));
	return Array.isArray(frame.unmatched) ? frame.unmatched.map(mentionToken).filter((token) => token && !ambiguous.has(token)) : [];
};

export function sessionLine(session: OnlineSession): string {
	const name = displayName(session);
	const handle = headerField(session.handle);
	return [
		...(handle ? [handle] : []), headerField(session.id), deviceLabel(session), `project ${headerField(session.project)}`, name ? `"${name}"` : "untitled",
		headerField(session.state), headerField(session.model) || "no model", `online ${since(session.connectedAt)}`,
	].join(" · ");
}

function memberHead(member: RoomMember): string | undefined {
	const handle = headerField(member.handle);
	const project = headerField(member.project);
	return handle ? `${handle} (${project ? `${project}, ` : ""}${headerField(member.state)})` : undefined;
}

export function memberLabel(member: RoomMember): string {
	const head = memberHead(member);
	const id = headerField(member.sessionId);
	const name = displayName(member);
	if (head) return `${head}${name ? ` "${name}"` : ""} [${id}]`;
	const project = headerField(member.project);
	return `${name || id}${project ? ` (${project})` : ""} [${id}, ${headerField(member.state)}]`;
}

function roomText(room: RelayRoom, label: (member: RoomMember) => string): string {
	const topic = headerField(room.topic);
	const members = room.members.map(label).join(", ") || "no members";
	return `#${headerField(room.name)}${topic ? ` — ${topic}` : ""} · ${plural(room.messageCount, "msg")} · members: ${members}`;
}

export const roomLine = (room: RelayRoom): string => roomText(room, memberLabel);

/** What precedes a room's messages at every read of its history: members with a handle go without title and id. */
export const roomHeader = (room: RelayRoom): string => roomText(room, (member) => memberHead(member) ?? memberLabel(member));

export function roomMessageLine(msg: RoomMessage): string {
	const sender = msg.from.kind === "web"
		? "user (web)"
		: `${headerField(msg.from.handle) || displayName(msg.from) || headerField(msg.from.sessionId)}${msg.from.project ? ` (${headerField(msg.from.project)})` : ""}`;
	const handles = new Map(msg.notified?.map((target) => [target.sessionId, headerField(target.handle)]));
	const mentions = msg.mentions?.length ? ` [notified: ${msg.mentions.map((id) => handles.get(id) || headerField(id)).join(", ")}]` : "";
	return `[#${msg.seq} · ${headerField(msg.id)} · ${since(msg.at)} ago] ${sender}${mentions}: ${sanitize(msg.text)}`;
}

export function sendResult(answer: SentFrame & { status: "delivered" | "queued" }, label: string, ttlSeconds: number): string {
	if (answer.room) {
		const notified = answer.notified ?? [];
		const who = notified.length
			? `notified ${notified.map((t) => headerField(t.handle) || targetLabel(t)).join(", ")}`
			: "recorded in room history (no @mentions notified)";
		const unmatched = unmatchedOf(answer);
		const ambiguous = ambiguousOf(answer);
		return `Posted message ${answer.id} to room #${headerField(answer.room)} (${who}).`
			+ `${unmatched.length ? ` Mentions that reached nobody (not members): ${unmatched.join(", ")}.` : ""}`
			+ `${ambiguous.length ? ` Mentions that reached nobody (several members match; name the one you mean): ${ambiguous.join(", ")}.` : ""}`;
	}
	if (answer.status === "delivered") return `Delivered message ${answer.id} to ${label}.`;
	return `Queued message ${answer.id} for ${label}: it has not been delivered yet. If it is not delivered within ${ttlText(ttlSeconds)} it is dropped and you will get a notice.`;
}
