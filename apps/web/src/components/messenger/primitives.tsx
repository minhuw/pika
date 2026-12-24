import { formatDateTime } from "../../lib/format";
import { reasonMessage, shortReason } from "../../lib/relay";
import { cx } from "../ui";
import type { ChatMessage, PeerState } from "./types";

/** Busy is a pulsing semantic blue dot; idle (online) is semantic green; offline is a subtle hollow ring. */
export function StateDot({ state }: { state: PeerState }) {
	return (
		<span
			aria-hidden="true"
			className={cx(
				"inline-block size-2 shrink-0 rounded-full",
				state === "busy" && "running-dot bg-blue-glyph",
				state === "idle" && "bg-green-glyph",
				state === "offline" && "border border-subtle/75 bg-transparent",
			)}
		/>
	);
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

/** Marks a room's representative with a borderless micro badge matching Graphite Flat Compact. */
export function RepBadge({ inverted = false }: { inverted?: boolean }) {
	return (
		<span
			title="Representative"
			data-imessage-representative=""
			className={cx(
				"inline-flex h-4 shrink-0 items-center rounded-[4px] px-1.5 text-[11px] leading-none font-medium",
				inverted ? "bg-page/20 text-page" : "bg-soft text-muted",
			)}
		>
			rep
		</span>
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
				<span
					className="inline-flex items-center rounded-[4px] bg-yellow-soft px-1.5 py-0.5 text-[11px] font-medium text-yellow"
					title="Waiting for the session to take it; dropped after 5 minutes"
				>
					Queued
				</span>
			);
		case "expired":
			return (
				<span
					className="inline-flex items-center rounded-[4px] bg-soft px-1.5 py-0.5 text-[11px] font-medium text-muted"
					title="Not delivered within 5 minutes, so it was dropped"
				>
					Expired
				</span>
			);
		case "rejected":
			return (
				<span
					className="inline-flex items-center rounded-[4px] bg-red-soft px-1.5 py-0.5 text-[11px] font-medium text-red"
					title={reasonMessage(message.reason ?? "")}
				>
					Not delivered: {shortReason(message.reason)}
				</span>
			);
		default:
			return null;
	}
}
