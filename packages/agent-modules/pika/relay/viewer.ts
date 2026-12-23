import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { foldSpaces, omitUndefined, plural } from "../util.ts";
import { deviceLabel, displayName, headerField, RECEIVED_TYPE, sanitize, type Target } from "./protocol.ts";

export const SENT_TYPE = "relay-sent";

interface LogBase { id: string; room?: string; mentions?: string[]; replyTo?: string; urgent: boolean; text: string; at: string }
export interface RelaySentData extends LogBase { to?: string; label?: string; status: "delivered" | "queued" }
export interface LogItem extends LogBase { incoming: boolean; peer: string; status?: string }

export function peerLabel(peer: Partial<Record<keyof Target, unknown>> | undefined): string {
	const device = deviceLabel(peer);
	const project = headerField(peer?.project);
	return `${headerField(peer?.handle) || displayName(peer) || headerField(peer?.sessionId) || "an unknown session"}${device ? ` on ${device}` : ""}${project ? ` · ${project}` : ""}`;
}

export const senderLabel = (sender: { kind?: unknown } | undefined): string =>
	sender?.kind === "web" ? "your user, from the pika web UI" : peerLabel(sender as Parameters<typeof peerLabel>[0]);

/** Relay messages on `entries` in order; `live` gives a sent message's latest status in this process. */
export function logItems(entries: readonly SessionEntry[], live: (id: string) => string | undefined = () => undefined): LogItem[] {
	const items: LogItem[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || (entry.customType !== RECEIVED_TYPE && entry.customType !== SENT_TYPE)) continue;
		const data = entry.data as Record<string, unknown> | undefined;
		if (typeof data?.text !== "string") continue;
		const incoming = entry.customType === RECEIVED_TYPE;
		const id = headerField(data.id);
		const room = headerField(data.room).replace(/^#/, "") || undefined;
		const mentions = Array.isArray(data.mentions) ? data.mentions.map(headerField).filter(Boolean) : [];
		const replyTo = headerField(data.replyTo) || undefined;
		const peer = incoming
			? senderLabel(data.from as { kind?: unknown } | undefined)
			: room ? "" : headerField(data.label) || headerField(data.to) || "an unknown session";
		items.push(omitUndefined({
			incoming, id, at: typeof data.at === "string" ? data.at : entry.timestamp, urgent: data.urgent === true,
			text: sanitize(data.text), peer, room, mentions: mentions.length ? mentions : undefined, replyTo,
			status: incoming ? undefined : (id && live(id)) || headerField(data.status) || "sent",
		}));
	}
	return items;
}

export function formatRelayLog(items: readonly LogItem[]): string {
	return items.map((item) => {
		const target = [item.peer, item.room ? `#${item.room}` : ""].filter(Boolean).join(" ") || "unknown";
		const meta = [
			item.at, item.status, item.urgent ? "urgent" : "",
			item.mentions?.length ? `mentions: ${item.mentions.join(", ")}` : "",
			item.replyTo ? `replyTo: ${item.replyTo}` : "",
		].filter(Boolean).join(" · ");
		return `${item.incoming ? "←" : "→"} ${target}${meta ? ` (${meta})` : ""}: ${foldSpaces(item.text)}`;
	}).join("\n");
}

export async function showRelayLog(context: ExtensionCommandContext, items: readonly LogItem[]): Promise<void> {
	if (!items.length) { context.ui.notify("No relay messages on this branch.", "info"); return; }
	context.ui.notify(`Relay log (${plural(items.length, "message")}):\n${formatRelayLog(items)}`, "info");
}
