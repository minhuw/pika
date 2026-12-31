/**
 * Quiet inbound (`↙`) and outbound (`↗`) collaboration strips inside an Agent transcript.
 * No cards or chat bubbles: a 2px left edge, a compact header line, and a 1–3 line preview.
 */
import { ArrowDownLeft, ArrowUpRight } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { uiIcon } from "../../components/icons";
import { cn, Pressable } from "../../components/ui";
import { formatDateTime } from "../../lib/format";
import {
	COLLABORATION_PREVIEW_LINES,
	type CollaborationEvent,
	type CollaborationPeer,
	collaborationPeerLabel,
	collaborationStatus,
	collaborationTags,
	isLongCollaborationText,
} from "./collaboration";

export interface CollaborationStripProps {
	event: CollaborationEvent;
	compact?: boolean;
	onSelectChatroom?: (room: string) => void;
	onSelectPeer?: (peer: CollaborationPeer) => void;
}

const LINK_CLASS = "min-w-0 truncate font-medium text-blue outline-none hover:underline focus-visible:underline";
const PILL_CLASS = "min-w-0 truncate font-medium text-ink";

export const CollaborationStrip = memo(function CollaborationStrip({
	event,
	compact = false,
	onSelectChatroom,
	onSelectPeer,
}: CollaborationStripProps) {
	const [expanded, setExpanded] = useState(false);
	const previewRef = useRef<HTMLParagraphElement | null>(null);
	const [overflows, setOverflows] = useState(() => isLongCollaborationText(event.text, compact));
	const inbound = event.direction === "inbound";
	const peer = event.peer;
	const peerLabel = peer ? collaborationPeerLabel(peer) : undefined;
	const status = collaborationStatus(event);
	const tags = collaborationTags(event);
	const room = event.room;

	// Measure the actual rendered height so soft-wrapped paragraphs clamp at 3 lines with an accurate toggle,
	// falling back to the wrap estimate when layout metrics are unavailable (jsdom/SSR).
	useLayoutEffect(() => {
		const fallback = isLongCollaborationText(event.text, compact);
		setOverflows(fallback);
		const el = previewRef.current;
		if (!el) return;
		const measure = () => {
			const lineHeight = typeof getComputedStyle === "function" ? Number.parseFloat(getComputedStyle(el).lineHeight) : Number.NaN;
			const scrollHeight = el.scrollHeight;
			if (Number.isFinite(lineHeight) && lineHeight > 0 && scrollHeight > 0) {
				setOverflows(scrollHeight > lineHeight * COLLABORATION_PREVIEW_LINES + 1);
			} else {
				setOverflows(fallback);
			}
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [event.text, compact]);
	const time = event.at !== undefined ? formatDateTime(event.at) : undefined;
	const peerClickable = Boolean(peer && peer.kind !== "web" && onSelectPeer);
	const roomClickable = Boolean(room && onSelectChatroom);

	const peerNode = peerLabel ? (
		peerClickable ? (
			<Pressable
				type="button"
				onClick={() => peer && onSelectPeer?.(peer)}
				className={LINK_CLASS}
				data-collaboration-peer-link={peerLabel}
				title={peerLabel}
			>
				{peerLabel}
			</Pressable>
		) : (
			<span className={PILL_CLASS} data-collaboration-peer={peerLabel} title={peerLabel}>
				{peerLabel}
			</span>
		)
	) : null;

	const roomNode = room ? (
		roomClickable ? (
			<Pressable
				type="button"
				onClick={() => onSelectChatroom?.(room)}
				className={LINK_CLASS}
				data-collaboration-room-link={room}
				title={`#${room}`}
			>
				#{room}
			</Pressable>
		) : (
			<span className="min-w-0 truncate font-medium text-ink" data-collaboration-room={room} title={`#${room}`}>
				#{room}
			</span>
		)
	) : null;

	const statusTone = status?.tone === "failed" ? "text-red" : status?.tone === "pending" ? "text-yellow" : "text-subtle";

	return (
		<div
			className={cn("min-w-0 border-l-2 pl-2.5", inbound ? "border-blue/40" : "border-line")}
			data-collaboration-strip={event.direction}
			data-collaboration-source={event.source}
			{...(room ? { "data-collaboration-strip-room": room } : {})}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta leading-none text-subtle">
				{inbound ? (
					<ArrowDownLeft {...uiIcon(14)} className="shrink-0 text-blue" aria-hidden="true" data-collaboration-arrow="inbound" />
				) : (
					<ArrowUpRight {...uiIcon(14)} className="shrink-0 text-subtle" aria-hidden="true" data-collaboration-arrow="outbound" />
				)}
				{inbound ? (
					<>
						{peerNode ?? <span className="font-medium text-ink">Incoming</span>}
						{roomNode && (
							<>
								<span className="text-subtle">in</span>
								{roomNode}
							</>
						)}
					</>
				) : (
					<>
						<span className="text-subtle">Sent to</span>
						{roomNode ?? peerNode ?? <span className="font-medium text-ink">another session</span>}
					</>
				)}
				{tags.length > 0 && (
					<span className="min-w-0 truncate text-subtle" data-collaboration-tags="">
						{tags.join(" · ")}
					</span>
				)}
				{status && (
					<>
						<span
							className={cn("min-w-0 max-w-full truncate tnum", statusTone)}
							data-collaboration-status={status.tone}
							{...(status.note ? { title: status.note } : {})}
						>
							{status.label}
						</span>
						{status.note && (
							<span className="min-w-0 max-w-full truncate text-subtle" data-collaboration-status-note="" title={status.note}>
								{status.note}
							</span>
						)}
					</>
				)}
				{time && (
					<time
						className="ml-auto shrink-0 tnum text-subtle"
						{...(event.at !== undefined ? { dateTime: new Date(event.at).toISOString() } : {})}
						data-collaboration-time=""
					>
						{time}
					</time>
				)}
			</div>
			{event.text && (
				<p
					ref={previewRef}
					className={cn(
						"mt-1 min-w-0 font-reading break-words whitespace-pre-wrap text-ink",
						compact ? "text-talk" : "text-ui",
						!expanded && "line-clamp-3",
					)}
					data-collaboration-preview=""
				>
					{event.text}
				</p>
			)}
			{overflows && (
				<Pressable
					type="button"
					onClick={() => setExpanded((value) => !value)}
					aria-expanded={expanded}
					className="mt-1 text-meta font-medium text-muted outline-none hover:text-ink focus-visible:underline"
					data-collaboration-toggle=""
				>
					{expanded ? "Collapse" : "Show full"}
				</Pressable>
			)}
		</div>
	);
});
