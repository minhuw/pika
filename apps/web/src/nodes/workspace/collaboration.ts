/**
 * Inter-agent / chatroom collaboration entries in an agent transcript.
 *
 * Reads the durable pi-session entries the pika relay extension writes
 * (`packages/agent-modules/pika/relay/{messaging,protocol,viewer}.ts`):
 * - inbound: `custom_message` `relay-message` (`details: RelayMessageDetails`) and `custom` `relay-received`
 * - outbound: `custom` `relay-sent` (`data: RelaySentData`) and failed `relay_send` / `relay_room` tool results
 */
import { parseEpochMs } from "../../lib/epoch";
import { type AgentAttachEntry, type SessionEntryRecord, sanitize } from "../contract";

export type CollaborationDirection = "inbound" | "outbound";
export type CollaborationSource = "relay-message" | "relay-received" | "relay-sent" | "relay-tool";
export type CollaborationDeliveryStatus = "delivered" | "queued" | "expired" | "failed" | "sent";

export interface CollaborationPeer {
	kind: "session" | "bot" | "web";
	handle?: string;
	name?: string;
	title?: string;
	sessionId?: string;
	botId?: string;
	slug?: string;
	device?: string;
	project?: string;
}

export interface CollaborationEvent {
	direction: CollaborationDirection;
	/** Stable key within the timeline (relay message id, or tool call id for failed sends). */
	id: string;
	entryId: string;
	messageId?: string;
	toolCallId?: string;
	room?: string;
	peer?: CollaborationPeer;
	/** Requested @mention tokens from the send entry (may be unmatched/ambiguous; never proof of a wake). */
	mentions?: readonly string[];
	/** Confirmed notified target labels from the send tool result payload (includes offline mailbox recipients). */
	notified?: readonly string[];
	/** Confirmed live-woken Bot target labels (`wokenBots` from the send tool result payload). */
	woken?: readonly string[];
	/** Mention tokens from the tool result that matched nobody. */
	unmatchedMentions?: readonly string[];
	/** Mention tokens from the tool result that matched several members and woke none. */
	ambiguousMentions?: readonly string[];
	/** Cloud Bot targets the server reported as suppressed (e.g. paused or rate-limited). */
	suppressedBots?: readonly string[];
	text: string;
	urgent?: boolean;
	replyTo?: string;
	hops?: number;
	at?: number;
	status: CollaborationDeliveryStatus;
	source: CollaborationSource;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Single-line field stripped of controls, quotes, invisibles, and collapsed whitespace. */
function cleanField(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = sanitize(value).replace(INVISIBLE, "").replace(/"/g, "").replace(/\s+/g, " ").trim();
	return cleaned || undefined;
}

function cleanText(value: unknown): string {
	return typeof value === "string" ? sanitize(value).replace(/\r\n/g, "\n").trim() : "";
}

function cleanRoom(value: unknown): string | undefined {
	const field = cleanField(value);
	if (!field) return undefined;
	const room = field.replace(/^#+/, "").trim();
	return room || undefined;
}

function cleanMentions(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const mentions: string[] = [];
	for (const item of value) {
		const cleaned = cleanField(item);
		if (cleaned && !mentions.includes(cleaned)) mentions.push(cleaned);
	}
	return mentions.length > 0 ? mentions : undefined;
}

function cleanHops(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function parseCollaborationPeer(raw: unknown): CollaborationPeer | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	if (rec.kind === "web") return { kind: "web" };
	const sessionId = cleanField(rec.sessionId);
	const botId = cleanField(rec.botId);
	const slug = cleanField(rec.slug);
	const handle = cleanField(rec.handle);
	const name = cleanField(rec.name);
	const title = cleanField(rec.title);
	const device = cleanField(rec.deviceName) ?? cleanField(rec.device);
	const project = cleanField(rec.project);
	const common = {
		...(handle ? { handle } : {}),
		...(name ? { name } : {}),
		...(title ? { title } : {}),
		...(sessionId ? { sessionId } : {}),
		...(device ? { device } : {}),
		...(project ? { project } : {}),
	};
	if (rec.kind === "bot" || botId || slug) {
		if (!botId && !slug && !name) return Object.keys(common).length > 0 ? { kind: "session", ...common } : undefined;
		return {
			kind: "bot",
			...(botId ? { botId } : {}),
			...(slug ? { slug } : {}),
			...(name ? { name } : {}),
			...common,
		};
	}
	if (!handle && !name && !title && !sessionId) return undefined;
	return { kind: "session", ...common };
}

function looksLikeSessionId(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return false;
	if (/^(?:sess|session)[_-]/i.test(trimmed)) return true;
	return /^[0-9a-f]{8,}(?:-[0-9a-f]{4,})*$/i.test(trimmed);
}

/** Strips the device/project suffixes `peerLabel` appends, keeping a compact peer name. */
export function compactRelayPeerLabel(label: string | undefined): string | undefined {
	if (!label) return undefined;
	const compact = label
		.split(" · ")[0]
		?.replace(/ on [^·]+$/, "")
		.trim();
	if (!compact || compact === "an unknown session" || compact === "unknown") return undefined;
	return compact;
}

function peerFromLabel(to: string | undefined, label: string | undefined): CollaborationPeer | undefined {
	const compact = compactRelayPeerLabel(label ?? undefined);
	if (compact) {
		if (looksLikeSessionId(compact) || (to && (compact === to || to.startsWith(compact)))) {
			return { kind: "session", ...(to ? { sessionId: to } : { sessionId: compact }) };
		}
		return /\s/.test(compact)
			? { kind: "session", ...(to ? { sessionId: to } : {}), name: compact }
			: { kind: "session", ...(to ? { sessionId: to } : {}), handle: compact };
	}
	if (!to) return undefined;
	if (looksLikeSessionId(to)) return { kind: "session", sessionId: to };
	return { kind: "session", handle: to };
}

function parseAt(...candidates: unknown[]): number | undefined {
	for (const candidate of candidates) {
		const parsed = parseEpochMs(candidate);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

/** Strips the `[relay] ...` header and trailing action paragraphs from a raw relay message body. */
export function stripRelayMessageWrapper(content: string): string {
	const text = content.trim();
	if (!text.startsWith("[relay]")) return text;
	const split = text.indexOf("\n\n");
	if (split < 0) return text;
	const rest = text.slice(split + 2);
	const paragraph = rest.indexOf("\n\n");
	return (paragraph >= 0 ? rest.slice(0, paragraph) : rest).trim();
}

function inboundFromMessage(rec: SessionEntryRecord): CollaborationEvent | undefined {
	const details = asRecord(rec.details);
	const messageId = cleanField(details?.id);
	const content = cleanText(rec.content);
	const text = cleanText(details?.text) || stripRelayMessageWrapper(content);
	if (!text && !messageId) return undefined;
	const peer = parseCollaborationPeer(details?.from);
	const id = messageId ?? `entry:${rec.id}`;
	const room = cleanRoom(details?.room);
	const mentions = cleanMentions(details?.mentions);
	const replyTo = cleanField(details?.replyTo);
	const hops = cleanHops(details?.hops);
	const at = parseAt(details?.sentAt, rec.timestamp);
	return {
		direction: "inbound",
		id,
		entryId: rec.id,
		source: "relay-message",
		...(messageId ? { messageId } : {}),
		...(room ? { room } : {}),
		...(peer ? { peer } : {}),
		...(mentions ? { mentions } : {}),
		text,
		...(details?.urgent === true ? { urgent: true } : {}),
		...(replyTo ? { replyTo } : {}),
		...(hops !== undefined ? { hops } : {}),
		...(at !== undefined ? { at } : {}),
		status: "delivered",
	};
}

function inboundFromReceived(rec: SessionEntryRecord): CollaborationEvent | undefined {
	const data = asRecord(rec.data);
	const messageId = cleanField(data?.id);
	const text = cleanText(data?.text);
	if (!text && !messageId) return undefined;
	const peer = parseCollaborationPeer(data?.from);
	const id = messageId ?? `entry:${rec.id}`;
	const room = cleanRoom(data?.room);
	const replyTo = cleanField(data?.replyTo);
	const hops = cleanHops(data?.hops);
	const at = parseAt(data?.at, rec.timestamp);
	return {
		direction: "inbound",
		id,
		entryId: rec.id,
		source: "relay-received",
		...(messageId ? { messageId } : {}),
		...(room ? { room } : {}),
		...(peer ? { peer } : {}),
		text,
		...(data?.urgent === true ? { urgent: true } : {}),
		...(replyTo ? { replyTo } : {}),
		...(hops !== undefined ? { hops } : {}),
		...(at !== undefined ? { at } : {}),
		status: "delivered",
	};
}

function deliveryTargetLabel(raw: unknown): string | undefined {
	const rec = asRecord(raw);
	if (!rec) {
		const token = cleanField(raw);
		return token ? mentionLabel(token) : undefined;
	}
	const handle = cleanField(rec.handle) ?? cleanField(rec.slug);
	if (handle) return handleLabel(handle);
	const name = cleanField(rec.name) ?? cleanField(rec.title);
	if (name) return name;
	return undefined;
}

function deliveryTargetLabels(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const labels: string[] = [];
	for (const item of value) {
		const label = deliveryTargetLabel(item);
		if (label && !labels.includes(label)) labels.push(label);
	}
	return labels;
}

function suppressedBotLabels(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const labels: string[] = [];
	for (const item of value) {
		const label = deliveryTargetLabel(item);
		if (label && !labels.includes(label)) labels.push(label);
	}
	return labels;
}

const EMPTY_EXPIRED_IDS: ReadonlySet<string> = new Set();

/** Message ids with a durable `relay-notice` expired receipt on this branch. */
export function collectRelayExpiredIds(entries: readonly AgentAttachEntry[]): ReadonlySet<string> {
	let expired: Set<string> | undefined;
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i]!;
		if ("oversized" in entry && entry.oversized === true) continue;
		const rec = entry as SessionEntryRecord;
		if (rec.customType !== "relay-notice") continue;
		const notice = asRecord(rec.details) ?? asRecord(rec.data);
		const id = cleanField(notice?.id);
		if (!id) continue;
		const status = cleanField(notice?.status);
		if (status !== undefined && status !== "expired") continue;
		(expired ??= new Set()).add(id);
	}
	return expired ?? EMPTY_EXPIRED_IDS;
}

/** Marks an outbound event expired when a durable relay expiry receipt exists for its message id. */
export function withCollaborationExpiry(event: CollaborationEvent, expiredIds: ReadonlySet<string>): CollaborationEvent {
	if (event.direction !== "outbound" || event.status === "expired") return event;
	const key = event.messageId ?? event.id;
	if (!expiredIds.has(key)) return event;
	return { ...event, status: "expired" };
}

/**
 * Reconciles an outbound send with its `relay_send` / `relay_room(send)` tool result payload:
 * actual `notified` / `wokenBots` targets, `unmatched` / `ambiguous` mentions, `suppressedBots`, and status.
 */
export function reconcileCollaborationDelivery(event: CollaborationEvent, rawDetails: unknown): CollaborationEvent {
	if (event.direction !== "outbound") return event;
	if (event.status === "failed" || event.status === "expired") return event;
	const root = asRecord(rawDetails);
	if (!root) return event;
	const sent = asRecord(root.sent) ?? root;
	const payloadId = cleanField(sent.id);
	if (payloadId && event.messageId && payloadId !== event.messageId) return event;
	const patch: Partial<CollaborationEvent> = {};
	const status = outboundStatus(sent.status);
	if (status === "delivered" || status === "queued" || status === "failed" || status === "expired") patch.status = status;
	const woken = deliveryTargetLabels(sent.wokenBots);
	const notifiedAll = deliveryTargetLabels(sent.notified);
	if (notifiedAll) {
		// The server includes woken bots in BOTH `wokenBots` and `notified`; show each once.
		const wokenSet = woken && woken.length > 0 ? new Set(woken) : undefined;
		patch.notified = wokenSet ? notifiedAll.filter((label) => !wokenSet.has(label)) : notifiedAll;
	}
	if (woken) patch.woken = woken;
	const unmatched = cleanMentions(sent.unmatched);
	if (unmatched) patch.unmatchedMentions = unmatched;
	const ambiguous: string[] = [];
	if (Array.isArray(sent.ambiguous)) {
		for (const item of sent.ambiguous) {
			const token = cleanField(asRecord(item)?.token);
			if (token && !ambiguous.includes(token)) ambiguous.push(token);
		}
	}
	if (ambiguous.length > 0) patch.ambiguousMentions = ambiguous;
	const suppressed = suppressedBotLabels(sent.suppressedBots);
	if (suppressed && suppressed.length > 0) patch.suppressedBots = suppressed;
	return Object.keys(patch).length > 0 ? { ...event, ...patch } : event;
}

function outboundStatus(value: unknown): CollaborationDeliveryStatus {
	switch (value) {
		case "delivered":
			return "delivered";
		case "queued":
			return "queued";
		case "expired":
			return "expired";
		case "failed":
		case "rejected":
			return "failed";
		default:
			return "sent";
	}
}

function outboundFromSent(rec: SessionEntryRecord): CollaborationEvent | undefined {
	const data = asRecord(rec.data);
	const messageId = cleanField(data?.id);
	const text = cleanText(data?.text);
	if (!text && !messageId) return undefined;
	const room = cleanRoom(data?.room);
	const to = cleanField(data?.to);
	const peer = room ? undefined : peerFromLabel(to, cleanField(data?.label));
	const id = messageId ?? `entry:${rec.id}`;
	const mentions = cleanMentions(data?.mentions);
	const replyTo = cleanField(data?.replyTo);
	const at = parseAt(data?.at, rec.timestamp);
	const event: CollaborationEvent = {
		direction: "outbound",
		id,
		entryId: rec.id,
		source: "relay-sent",
		...(messageId ? { messageId } : {}),
		...(room ? { room } : {}),
		...(peer ? { peer } : {}),
		...(mentions ? { mentions } : {}),
		text,
		...(data?.urgent === true ? { urgent: true } : {}),
		...(replyTo ? { replyTo } : {}),
		...(at !== undefined ? { at } : {}),
		status: outboundStatus(data?.status),
	};
	// Forward-compatible: a relay-sent payload may already carry confirmed notified targets.
	return reconcileCollaborationDelivery(event, data);
}

/** Collapse a relay entry (`relay-message`, `relay-received`, `relay-sent`) into a collaboration event. */
export function collaborationFromEntry(entry: AgentAttachEntry): CollaborationEvent | undefined {
	if ("oversized" in entry && entry.oversized === true) return undefined;
	const rec = entry as SessionEntryRecord;
	if (rec.type === "custom_message" && rec.customType === "relay-message") return inboundFromMessage(rec);
	if (rec.type === "custom" && rec.customType === "relay-received") return inboundFromReceived(rec);
	if (rec.type === "custom" && rec.customType === "relay-sent") return outboundFromSent(rec);
	return undefined;
}

/** Synthesizes a failed outbound send from a failed `relay_send` / `relay_room(send)` tool result. */
export function collaborationFromFailedRelayTool(
	toolName: string | undefined,
	args: Record<string, unknown> | undefined,
	entryId: string,
	toolCallId?: string,
): CollaborationEvent | undefined {
	const name = toolName?.toLowerCase();
	if (!name || !args) return undefined;
	const sends = name === "relay_send" || (name === "relay_room" && String(args.action ?? "").toLowerCase() === "send");
	if (!sends) return undefined;
	const rawTo = cleanField(args.to);
	const rawRoom = cleanField(args.room);
	let room = cleanRoom(rawRoom);
	let peer: CollaborationPeer | undefined;
	if (!room && rawTo?.startsWith("#")) room = cleanRoom(rawTo);
	else if (!room && rawTo) peer = looksLikeSessionId(rawTo) ? { kind: "session", sessionId: rawTo } : { kind: "session", handle: rawTo };
	const text = cleanText(args.text) || cleanText(args.message);
	if (!room && !peer && !text) return undefined;
	const mentions = cleanMentions(args.mentions);
	const replyTo = cleanField(args.replyTo);
	const id = `tool:${toolCallId ?? entryId}`;
	return {
		direction: "outbound",
		id,
		entryId,
		source: "relay-tool",
		...(toolCallId ? { toolCallId } : {}),
		...(room ? { room } : {}),
		...(peer ? { peer } : {}),
		...(mentions ? { mentions } : {}),
		text,
		...(args.urgent === true ? { urgent: true } : {}),
		...(replyTo ? { replyTo } : {}),
		status: "failed",
	};
}

/** Dedupe key across `relay-message` / `relay-received` twins and repeated entries. */
export function collaborationDedupeKey(event: CollaborationEvent): string {
	return `${event.direction}:${event.messageId ?? event.id}`;
}

const handleLabel = (handle: string): string => (handle.startsWith("@") ? handle : `@${handle}`);

/** Display label for a peer pill (`@pika-dev`, `Atlas`, `@release-bot`, or `session 019a0f3c`). */
export function collaborationPeerLabel(peer: CollaborationPeer | undefined): string {
	if (!peer) return "Another session";
	if (peer.kind === "web") return "Your user";
	if (peer.kind === "bot") {
		if (peer.slug) return handleLabel(peer.slug);
		return peer.name || peer.botId || "Bot";
	}
	if (peer.handle) return handleLabel(peer.handle);
	if (peer.name) return peer.name;
	if (peer.title) return peer.title;
	if (peer.sessionId) return `session ${peer.sessionId.slice(0, 8)}`;
	return "Another session";
}

/** Quiet wake reason / hop tags for an inbound collaboration message. */
export function collaborationTags(event: CollaborationEvent): string[] {
	const tags: string[] = [];
	if (event.urgent) tags.push("urgent");
	if (event.room && event.mentions?.length) tags.push("mention");
	else if (event.replyTo) tags.push("reply");
	if (event.hops !== undefined && event.hops > 0) tags.push(`hop ${event.hops}`);
	return tags.slice(0, 2);
}

export interface CollaborationStatusView {
	label: string;
	tone: "delivered" | "pending" | "failed";
	/** Quiet note for unmatched/ambiguous mentions or suppressed Bot wakes. */
	note?: string;
}

function mentionLabel(mention: string): string {
	const trimmed = mention.trim();
	if (!trimmed) return "";
	return trimmed === "all" ? "@all" : handleLabel(trimmed);
}

function deliveryNotes(event: CollaborationEvent): string | undefined {
	const parts: string[] = [];
	if (event.unmatchedMentions?.length) parts.push(`unmatched ${event.unmatchedMentions.map(mentionLabel).filter(Boolean).join(", ")}`);
	if (event.ambiguousMentions?.length) parts.push(`ambiguous ${event.ambiguousMentions.map(mentionLabel).filter(Boolean).join(", ")}`);
	if (event.suppressedBots?.length) parts.push(`not woken ${event.suppressedBots.join(", ")}`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Quiet delivery status for an outbound collaboration send. */
export function collaborationStatus(event: CollaborationEvent): CollaborationStatusView | undefined {
	if (event.direction !== "outbound") return undefined;
	const note = deliveryNotes(event);
	switch (event.status) {
		case "failed":
			return { label: "Failed", tone: "failed" };
		case "expired":
			return { label: "Expired", tone: "failed" };
		case "queued":
			return { label: "Pending", tone: "pending", ...(note ? { note } : {}) };
		case "delivered":
		case "sent": {
			// `notified` also includes offline mailbox recipients; only `wokenBots` / live woken targets may claim Woke.
			const parts: string[] = [];
			const woke = event.woken?.filter(Boolean).join(", ");
			if (woke) parts.push(`Woke ${woke}`);
			const notified = event.notified?.filter(Boolean).join(", ");
			if (notified) parts.push(`Notified ${notified}`);
			if (parts.length > 0) return { label: parts.join(" · "), tone: "delivered", ...(note ? { note } : {}) };
			return { label: "Delivered", tone: "delivered", ...(note ? { note } : {}) };
		}
	}
}

export const COLLABORATION_PREVIEW_LINES = 3;

/**
 * Wrap-aware fallback for the collapsed 3-line preview when layout measurement is unavailable
 * (jsdom/SSR). Uses explicit newlines plus a conservative soft-wrap estimate for each paragraph.
 */
export function isLongCollaborationText(text: string, compact = false): boolean {
	const charsPerLine = compact ? 42 : 76;
	let lines = 0;
	for (const line of text.split("\n")) {
		lines += Math.max(1, Math.ceil(line.length / charsPerLine));
		if (lines > COLLABORATION_PREVIEW_LINES) return true;
	}
	return false;
}
