import { Check, Copy, X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatDateTime, plural } from "../../lib/format";
import { deviceLabel } from "../../lib/devices";
import { formatBytes, messageShape, relayName, relayTitle } from "../../lib/relay";
import { uiIcon } from "../icons";
import { MessageText } from "../DocumentEmbed";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { SegmentedControl } from "../ui/segmented-control";
import { MAX_BOT_ROOM_HOPS, names, relayReasonMessage, senderDetailLabel, senderName } from "./helpers";
import { messageReceipt } from "./messageRows";
import type { ChatMessage } from "./types";

const ICON = uiIcon(14);

const STATUS_WORD: Record<NonNullable<ChatMessage["status"]>, string> = {
	queued: "Queued",
	delivered: "Delivered",
	expired: "Expired",
	rejected: "Not delivered",
};

function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
	return (
		<div className="flex items-baseline gap-3 px-4 py-2">
			<dt className="w-24 shrink-0 text-subtle">{label}</dt>
			<dd className={cn("min-w-0 flex-1 text-ink", className)}>{children}</dd>
		</div>
	);
}

export function MessageReader({
	message,
	onClose,
	onJumpToMessage,
	hasParentInStream,
}: {
	message: ChatMessage;
	onClose: () => void;
	onJumpToMessage: (id: string) => void;
	hasParentInStream: boolean;
}) {
	const [view, setView] = useState<"rendered" | "raw">("rendered");
	const { copied, failed, copy, reset } = useCopyFeedback();
	const [headings, setHeadings] = useState<string[]>([]);
	const bodyRef = useRef<HTMLDivElement>(null);
	const shape = useMemo(() => messageShape(message.text), [message.text]);
	const session = message.from.kind === "session" ? message.from : undefined;
	const receipt = messageReceipt(message);

	useEffect(() => {
		reset();
		bodyRef.current?.scrollTo({ top: 0 });
	}, [message.id, reset]);

	useLayoutEffect(() => {
		const nodes = bodyRef.current?.querySelectorAll("h1, h2, h3") ?? [];
		setHeadings(view === "rendered" ? Array.from(nodes, (node) => node.textContent ?? "") : []);
	}, [message.text, view]);

	const jump = (index: number) => {
		const body = bodyRef.current;
		const target = body?.querySelectorAll<HTMLElement>("h1, h2, h3")[index];
		if (!body || !target) return;
		body.scrollTo({ top: target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 8 });
	};

	return (
		<aside
			aria-label="Message reader"
			data-imessage-reader={message.id}
			onKeyDown={(event) => {
				if (event.key === "Escape") onClose();
			}}
			className="flex h-full min-h-0 w-full flex-col bg-sidebar xl:w-[400px] xl:shrink-0 xl:border-l xl:border-line"
		>
			<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
				<div className="min-w-0 flex-1">
					<div className="truncate text-ui font-semibold text-ink">
						{senderName(message.from)}
						{message.to && (
							<>
								<span className="text-muted"> → </span>
								{relayName(message.to)}
							</>
						)}
					</div>
					<div className="tnum truncate text-meta text-subtle">
						{formatDateTime(message.at)} · {plural(shape.lines, "line")} · {formatBytes(shape.bytes)}
					</div>
				</div>
				<IconButton label="Close reader" type="button" onClick={onClose} className="text-muted hover:text-ink max-sm:size-11">
					<X {...ICON} />
				</IconButton>
			</div>

			<div className="flex items-center gap-2 border-b border-line px-4 py-2">
				<SegmentedControl
					label="Show the message"
					value={view}
					onChange={(next) => setView(next)}
					options={[
						["rendered", "Rendered"],
						["raw", "Raw"],
					]}
					size="sm"
				/>
				<Button
					type="button"
					onClick={() => void copy(message.text)}
					data-imessage-copy=""
					variant="ghost"
					size="sm"
					className="ml-auto gap-1.5 text-meta font-medium text-muted hover:text-ink"
				>
					{copied ? <Check {...ICON} /> : <Copy {...ICON} />}
					{copied ? "Copied" : failed ? "Copy failed" : "Copy text"}
				</Button>
			</div>

			{headings.length > 1 && (
				<nav aria-label="Sections" className="max-h-28 overflow-y-auto border-b border-line bg-soft/60 px-4 py-2">
					<ol className="flex flex-wrap gap-1">
						{headings.map((heading, index) => (
							<li key={index}>
								<Button
									type="button"
									onClick={() => jump(index)}
									variant="secondary"
									size="xs"
									className="text-meta font-medium text-muted hover:text-ink"
								>
									{heading}
								</Button>
							</li>
						))}
					</ol>
				</nav>
			)}

			<div
				ref={bodyRef}
				tabIndex={0}
				aria-label="Message text"
				data-imessage-reader-body=""
				className="font-reading min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-page px-4 py-3 text-talk"
			>
				{view === "rendered" ? <MessageText text={message.text} /> : <pre className="code-block wrap">{message.text}</pre>}
			</div>

			<dl className="max-h-[45%] shrink-0 divide-y divide-line overflow-y-auto border-t border-line bg-sidebar text-meta">
				<Fact label="From" className="truncate">
					{session ? [relayName(session), relayTitle(session)].filter(Boolean).join(" · ") : senderDetailLabel(message.from)}
				</Fact>
				{session?.device && (
					<Fact label="Machine" className="truncate">
						{deviceLabel(session)}
					</Fact>
				)}
				{session?.project && (
					<Fact label="Project" className="truncate">
						{session.project}
					</Fact>
				)}
				<Fact label="Sent" className="tnum">
					{formatDateTime(message.at)}
				</Fact>
				{message.urgent && <Fact label="Urgent">Yes</Fact>}
				{message.status && (
					<Fact label="Delivery">
						{STATUS_WORD[message.status]}
						{message.status === "rejected" && `. ${relayReasonMessage(message.reason ?? "")}`}
						{message.deliveredAt && message.status === "delivered" && ` (${formatDateTime(message.deliveredAt)})`}
					</Fact>
				)}
				{receipt && receipt.woke.length > 0 && (
					<Fact label="Woke" className="break-words">
						{names(receipt.woke)}
					</Fact>
				)}
				{receipt && receipt.notified.length > 0 && (
					<Fact label="Notified" className="break-words">
						{names(receipt.notified)}
					</Fact>
				)}
				{message.notified && !receipt && <Fact label="Notified">No one</Fact>}
				{message.replyTo && (
					<Fact label="Replying to" className="truncate">
						{hasParentInStream ? (
							<Button
								type="button"
								onClick={() => onJumpToMessage(message.replyTo!)}
								variant="ghost"
								size="xs"
								className="mono p-0 text-ink underline decoration-line underline-offset-[3px] hover:decoration-ink"
							>
								{message.replyTo}
							</Button>
						) : (
							<span className="mono !text-meta">{message.replyTo}</span>
						)}
					</Fact>
				)}
				<Fact label="Hops" className="tnum">
					{message.hops}
					{message.hops > MAX_BOT_ROOM_HOPS && (
						<span className="ml-2 inline-flex items-center rounded-xs bg-yellow-soft px-1.5 py-0.5 text-meta font-medium text-yellow">
							Bot wake limit reached
						</span>
					)}
				</Fact>
				<Fact label="ID" className="mono truncate !text-meta">
					{message.id}
				</Fact>
			</dl>
		</aside>
	);
}
