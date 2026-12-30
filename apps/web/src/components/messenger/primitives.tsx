import { formatDateTime } from "../../lib/format";
import { Badge } from "../ui/badge";
import { StatusDot } from "../ui/status";
import { relayReasonMessage, relayShortReason } from "./helpers";
import type { ChatMessage, PeerState } from "./types";

/** Busy is a pulsing semantic blue dot; idle (online) is semantic green; offline is a subtle hollow ring. */
export function StateDot({ state }: { state: PeerState }) {
	if (state === "busy") return <StatusDot tone="blue" pulse />;
	if (state === "idle") return <StatusDot tone="green" />;
	return <StatusDot hollow />;
}

/** A session's handle with its title after it, for a line that truncates: the title is cut first. Just the label without a handle. */
export function SessionName({ label, title }: { label: string; title?: string }) {
	if (!title) return label;
	return (
		<>
			{label} <span className="font-normal text-muted">{title}</span>
		</>
	);
}

/** Marks a room's representative with a borderless micro badge built on the shared `Badge` primitive. */
export function RepBadge({ inverted = false }: { inverted?: boolean }) {
	return (
		<Badge
			variant="neutral"
			title="Representative"
			data-imessage-representative=""
			className={inverted ? "h-4 shrink-0 bg-page/20 leading-none text-page" : "h-4 shrink-0 leading-none"}
		>
			rep
		</Badge>
	);
}

export function DeliveryStatus({ message }: { message: ChatMessage }) {
	switch (message.status) {
		case "delivered":
			return (
				<span className="text-subtle" title={message.deliveredAt ? `Delivered ${formatDateTime(message.deliveredAt)}` : undefined}>
					Delivered
				</span>
			);
		case "queued":
			return (
				<Badge variant="yellow" title="Waiting for the session to take it; dropped after 5 minutes">
					Queued
				</Badge>
			);
		case "expired":
			return (
				<Badge variant="neutral" title="Not delivered within 5 minutes, so it was dropped">
					Expired
				</Badge>
			);
		case "rejected":
			return (
				<Badge variant="red" title={relayReasonMessage(message.reason ?? "")}>
					Not delivered: {relayShortReason(message.reason)}
				</Badge>
			);
		default:
			return null;
	}
}
