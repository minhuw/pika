/**
 * `/relay log`: the relay messages of the current branch, read from its `relay-received` and
 * `relay-sent` entries. Every field shown comes from another device or the model.
 */
import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { deviceLabel, headerField, RECEIVED_TYPE, sanitize } from "./protocol.ts";

export const SENT_TYPE = "relay-sent";

/** A `relay-sent` entry: one message the server accepted from this session. */
export interface RelaySentData {
	id: string; to?: string; room?: string; label?: string; mentions?: string[]; text: string; replyTo?: string; urgent: boolean; status: "delivered" | "queued"; at: string;
}

/** "name on device · project" for a session; each part is optional except the name, else the id. */
export function peerLabel(peer: { sessionId?: unknown; name?: unknown; title?: unknown; device?: unknown; deviceName?: unknown; project?: unknown } | undefined): string {
	const device = deviceLabel(peer);
	const project = headerField(peer?.project);
	return `${headerField(peer?.name) || headerField(peer?.title) || headerField(peer?.sessionId) || "an unknown session"}${device ? ` on ${device}` : ""}${project ? ` · ${project}` : ""}`;
}

export const senderLabel = (sender: { kind?: unknown } | undefined): string =>
	sender?.kind === "web" ? "your user, from the pika web UI" : peerLabel(sender as Parameters<typeof peerLabel>[0]);

export interface LogItem { incoming: boolean; id: string; at: string; peer: string; room?: string; mentions?: string[]; replyTo?: string; urgent: boolean; status?: string; text: string }

/** The relay messages of `entries` in order; `live` gives a sent message's latest status in this process. */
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
		items.push({
			incoming, id, at: typeof data.at === "string" ? data.at : entry.timestamp, urgent: data.urgent === true, text: sanitize(data.text),
			peer: incoming ? senderLabel(data.from as { kind?: unknown } | undefined) : room ? "" : headerField(data.label) || headerField(data.to) || "an unknown session",
			...(room ? { room } : {}), ...(mentions.length ? { mentions } : {}), ...(replyTo ? { replyTo } : {}),
			...(incoming ? {} : { status: (id && live(id)) || headerField(data.status) || "sent" }),
		});
	}
	return items;
}

/** Formats relay log items as headless plain text for notifications and Workspace output. */
export function formatRelayLog(items: readonly LogItem[]): string {
	return items.map((item) => {
		const arrow = item.incoming ? "←" : "→";
		const target = [item.peer, item.room ? `#${item.room}` : ""].filter(Boolean).join(" ");
		const meta = [
			item.at,
			item.status,
			item.urgent ? "urgent" : "",
			item.mentions?.length ? `mentions: ${item.mentions.join(", ")}` : "",
			item.replyTo ? `replyTo: ${item.replyTo}` : "",
		].filter(Boolean).join(" · ");
		const preview = item.text.replace(/\s+/g, " ").trim();
		return `${arrow} ${target || "unknown"}${meta ? ` (${meta})` : ""}: ${preview}`;
	}).join("\n");
}

/** Headless `/relay log` display via `ctx.ui.notify`. */
export async function showRelayLog(context: ExtensionCommandContext, items: readonly LogItem[]): Promise<void> {
	if (!items.length) {
		context.ui.notify("No relay messages on this branch.", "info");
		return;
	}
	context.ui.notify(`Relay log (${items.length} message${items.length === 1 ? "" : "s"}):\n${formatRelayLog(items)}`, "info");
}
