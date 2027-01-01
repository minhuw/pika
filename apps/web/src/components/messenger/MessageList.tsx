import {
	measureElement as defaultMeasureElement,
	observeElementOffset as defaultObserveElementOffset,
	elementScroll,
	useVirtualizer,
} from "@tanstack/react-virtual";
import { ArrowDown, Bell, Check, CircleAlert, Copy, CornerDownRight, PanelRight, Reply } from "lucide-react";
import {
	type CSSProperties,
	Fragment,
	type ReactNode,
	type Ref,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { Link } from "react-router";
import type { CloudBotRecord } from "../../lib/api";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatDateTime, plural } from "../../lib/format";
import { formatBytes, messageShape, plainLine, previewSource, relayName } from "../../lib/relay";
import type { RelaySender, RelayTarget } from "../../lib/types";
import { MessageText } from "../DocumentEmbed";
import { uiIcon } from "../icons";
import { cn } from "../ui";
import { Button, IconButton } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { useLoadMoreScrollAnchor } from "../../nodes/workspace/useStickyScroll";
import { formatError, isBotTarget, STICK_PX, senderName } from "./helpers";
import { agentFace, botFace, type MemberFace } from "./memberFace";
import { clockOf, estimateMessageRow, type MessageReceipt, messageExceptions, messageReceipt, messageRows } from "./messageRows";
import { DeliveryStatus, FaceMark } from "./primitives";
import type { ChatMessage } from "./types";

const MESSAGE_OVERSCAN = 8;
const NO_BOTS: readonly CloudBotRecord[] = [];

/** Who sent it, when the caller knows no more about the senders than the messages say. */
function faceOfSender(sender: RelaySender): MemberFace | null {
	if (sender.kind === "web") return null;
	return sender.kind === "bot" ? botFace(sender) : agentFace(sender);
}

/** The start of a long message, without a document id that the cut may have broken. */
function previewText(text: string): string {
	return previewSource(text).replace(/(?:https?:\/\/[^\s…]*|doc:cloud:)?doc_[A-Za-z0-9_-]*…$/, "…");
}

function firstLine(text: string): string {
	for (const line of text.split("\n")) {
		const plain = plainLine(line);
		if (plain) return plain;
	}
	return "";
}

const targetName = (target: RelayTarget): string =>
	isBotTarget(target) ? target.name || (target.slug ? `@${target.slug.replace(/^@/, "")}` : (target.botId ?? "Bot")) : relayName(target);

function Names({ targets }: { targets: readonly RelayTarget[] }) {
	const shown = targets.length > 3 ? targets.slice(0, 2) : targets;
	return (
		<>
			{shown.map((target, index) => (
				<Fragment key={target.botId ?? target.sessionId ?? index}>
					{index > 0 && ", "}
					<span
						className="font-medium text-ink"
						{...(isBotTarget(target) ? { "data-notified-bot": target.slug ?? target.botId ?? "" } : {})}
					>
						{targetName(target)}
					</span>
				</Fragment>
			))}
			{shown.length < targets.length && ` and ${targets.length - shown.length} others`}
		</>
	);
}

function Receipt({ receipt: { woke, notified }, urgent }: { receipt: MessageReceipt; urgent: boolean }) {
	const Glyph = urgent ? CircleAlert : Bell;
	const title = [
		woke.length > 0 && `Woke ${woke.map(targetName).join(", ")}`,
		notified.length > 0 && `Notified ${notified.map(targetName).join(", ")}`,
		urgent && "Urgent",
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<div className="mt-1.5 flex">
			<span
				data-notified=""
				title={title}
				className="inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-xs bg-soft px-2 text-meta text-muted"
			>
				<Glyph {...uiIcon(14)} className="shrink-0" />
				<span className="min-w-0 truncate">
					{woke.length > 0 && (
						<>
							Woke <Names targets={woke} />
						</>
					)}
					{woke.length > 0 && notified.length > 0 && " · "}
					{notified.length > 0 && (
						<>
							Notified <Names targets={notified} />
						</>
					)}
					{urgent && " · Urgent"}
				</span>
			</span>
		</div>
	);
}

type ViewportMode = "pending" | "virtualized" | "fallback";

function useViewportMode(ref: RefObject<HTMLElement | null>): ViewportMode {
	const [mode, setMode] = useState<ViewportMode>("pending");
	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		const measure = () => {
			const next: ViewportMode = element.clientHeight > 0 && element.clientWidth > 0 ? "virtualized" : "fallback";
			setMode((current) => (current === next ? current : next));
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [ref]);
	return mode;
}

/** Hidden without pointer events, so it never covers the text of the row above; Tab still reaches it. */
const REVEALED =
	"opacity-0 transition-opacity duration-(--dur-fast) group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 motion-reduce:transition-none";

const ACTION = "text-muted hover:text-ink max-sm:size-11";

function MessageRecord({
	message,
	parentMessage,
	grouped,
	day,
	isNew,
	roomStart,
	face,
	bots,
	canLinkSender,
	readerMode,
	selected,
	highlighted,
	expanded,
	rowRef,
	dataIndex,
	rowClassName,
	rowStyle,
	onRead,
	onInspect,
	onReply,
	onJumpToMessage,
}: {
	message: ChatMessage;
	parentMessage?: ChatMessage;
	grouped: boolean;
	day?: string;
	isNew: boolean;
	roomStart?: string;
	face: MemberFace | null;
	bots: readonly CloudBotRecord[];
	canLinkSender: boolean;
	/** Long messages open in the reader on wide screens; otherwise Show all expands in place. */
	readerMode: boolean;
	selected: boolean;
	highlighted: boolean;
	expanded: boolean;
	rowRef?: Ref<HTMLLIElement>;
	dataIndex?: number;
	rowClassName?: string;
	rowStyle?: CSSProperties;
	onRead: (id: string) => void;
	onInspect: (id: string) => void;
	onReply: (message: ChatMessage) => void;
	onJumpToMessage: (id: string) => void;
}) {
	const bodyId = useId();
	const readLabelId = useId();
	const { copied, copy } = useCopyFeedback(1_600);
	const shape = useMemo(() => messageShape(message.text), [message.text]);
	const receipt = useMemo(() => messageReceipt(message), [message]);
	const exceptions = useMemo(() => messageExceptions(message, bots), [message, bots]);
	const whole = !shape.long || (!readerMode && expanded);
	const { from } = message;
	const name = senderName(from);
	const senderClass = cn(
		"min-w-0 truncate text-ui font-semibold text-ink",
		from.kind === "session" && !from.handle && !from.name && !from.title && "mono",
	);
	const readLabel = readerMode ? (selected ? "Close reader" : "Read in full") : expanded ? "Show less" : "Show all";
	const time = (
		<time dateTime={message.at} title={formatDateTime(message.at)} className="shrink-0 text-meta whitespace-nowrap text-subtle tnum">
			{clockOf(message.at)}
		</time>
	);

	return (
		<li
			ref={rowRef}
			data-index={dataIndex}
			data-imessage-bubble={message.id}
			data-grouped={grouped ? "" : undefined}
			data-selected={selected ? "" : undefined}
			data-highlighted={highlighted ? "" : undefined}
			style={rowStyle}
			// The space between rows is padding: the virtualizer measures it, and it would not measure a margin.
			className={cn("min-w-0 px-5 pb-0 max-sm:px-4", grouped && !isNew ? "pt-1" : "pt-3", rowClassName)}
		>
			<div className="mx-auto w-full max-w-[720px]">
				{roomStart && (
					<div data-room-start="" className="mb-3 flex items-center gap-2 text-meta font-medium text-subtle">
						<span aria-hidden="true" className="h-px flex-1 bg-line" />
						<span>Start of #{roomStart}</span>
						<span aria-hidden="true" className="h-px flex-1 bg-line" />
					</div>
				)}
				{day && (
					<div data-day-label="" className="mb-3 text-center text-meta font-medium text-subtle">
						{day}
					</div>
				)}
				{isNew && (
					<div data-new-line="" className="mb-3 flex h-5 items-center gap-2 text-meta font-medium text-ink">
						<span aria-hidden="true" className="h-px flex-1 bg-line" />
						New
						<span aria-hidden="true" className="h-px flex-1 bg-line" />
					</div>
				)}
				<div
					data-message-row=""
					// A tap gives a grouped row the focus, which shows its actions on a phone.
					tabIndex={grouped ? -1 : undefined}
					className={cn(
						"group relative -mx-2 grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 rounded-sm px-2 py-1 outline-none transition-colors duration-(--dur-fast)",
						highlighted ? "bg-accent-soft ring-1 ring-inset ring-accent/35" : selected ? "bg-soft/60" : "hover:bg-soft/60",
					)}
				>
					{grouped ? (
						<span className={cn("flex justify-end leading-[22px] *:leading-[22px] max-sm:group-focus-within:opacity-100", REVEALED)}>
							<span className="sr-only">{name}</span>
							{time}
						</span>
					) : (
						<span data-sender-avatar={from.kind} className="flex size-7 max-sm:mt-2">
							<FaceMark face={face} dim={28} ring="off" />
						</span>
					)}

					<div className="min-w-0">
						{!grouped && (
							<div
								data-imessage-msg-head=""
								className="flex h-5 min-w-0 items-baseline gap-2 max-sm:h-11 max-sm:items-center max-sm:pr-[136px]"
							>
								{from.kind === "session" && canLinkSender ? (
									<Link
										to={`/s/${encodeURIComponent(from.sessionId)}`}
										data-sender=""
										title={from.sessionId}
										className={cn(senderClass, "hover:underline")}
									>
										{name}
									</Link>
								) : (
									<span
										className={senderClass}
										data-sender=""
										data-sender-kind={from.kind === "bot" ? "bot" : undefined}
										title={from.kind === "session" ? from.sessionId : from.kind === "bot" ? from.botId : undefined}
									>
										{name}
									</span>
								)}
								{from.kind === "bot" && from.slug && from.name && (
									<span data-sender-bot-slug="" className="min-w-0 truncate text-meta text-subtle max-sm:shrink-[99]">
										@{from.slug}
									</span>
								)}
								{time}
							</div>
						)}

						{message.replyTo && (
							<div data-imessage-reply-context={message.replyTo} className="mt-0.5">
								{parentMessage ? (
									<Pressable
										variant="row"
										onClick={() => onJumpToMessage(parentMessage.id)}
										className="flex h-5 rounded-xs text-meta text-subtle hover:text-ink max-sm:h-11"
									>
										<CornerDownRight {...uiIcon(14)} className="shrink-0" />
										<span className="sr-only">replying to </span>
										<span className="max-w-[40%] shrink-0 truncate font-medium text-muted">{senderName(parentMessage.from)}</span>
										<span className="min-w-0 truncate">{firstLine(parentMessage.text)}</span>
									</Pressable>
								) : (
									<div className="flex h-5 items-center gap-1.5 text-meta text-subtle">
										<CornerDownRight {...uiIcon(14)} className="shrink-0" />
										Reply to an earlier message
									</div>
								)}
							</div>
						)}

						<div
							id={bodyId}
							data-message-body=""
							className={cn(
								"min-w-0 font-reading text-talk text-ink",
								!whole && "max-h-[12.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,#000_64%,transparent)]",
							)}
						>
							<MessageText text={whole ? message.text : previewText(message.text)} />
						</div>

						{shape.long && (
							<Pressable
								variant="row"
								onClick={() => onRead(message.id)}
								data-imessage-read={message.id}
								aria-labelledby={readLabelId}
								{...(readerMode ? { "aria-pressed": selected } : { "aria-expanded": expanded, "aria-controls": bodyId })}
								className={cn(
									"mt-2 flex-wrap gap-x-2.5 gap-y-1 rounded-sm bg-soft px-3 py-1.5 text-meta text-muted hover:bg-hover max-sm:min-h-11",
									!readerMode && expanded && "sticky bottom-2 z-10 border border-line-strong bg-raised shadow-float",
								)}
							>
								<span id={readLabelId} className="font-medium text-ink">
									{readLabel}
								</span>
								<span className="tnum text-subtle">
									{plural(shape.lines, "line")} · {formatBytes(shape.bytes)}
								</span>
								{shape.sections.length > 0 && (
									<span className="max-w-full min-w-0 truncate text-subtle" title={shape.sections.join(" · ")}>
										{shape.sections.join(" · ")}
									</span>
								)}
							</Pressable>
						)}

						{receipt && <Receipt receipt={receipt} urgent={message.urgent} />}
						{exceptions.map((line) => (
							<p key={line} data-message-exception="" className="mt-1 text-meta text-muted">
								{line}
							</p>
						))}
						{message.status && message.status !== "delivered" && (
							<div className="mt-1.5 flex min-h-6 items-center text-meta">
								<DeliveryStatus message={message} />
							</div>
						)}
					</div>

					<div
						data-message-actions=""
						className={cn(
							"pointer-events-none absolute -top-3 right-2 z-10 flex items-center rounded-sm border border-line bg-raised p-px shadow-card group-hover:pointer-events-auto group-has-[:focus-visible]:pointer-events-auto",
							REVEALED,
							grouped
								? "max-sm:-top-11 max-sm:group-focus-within:pointer-events-auto max-sm:group-focus-within:opacity-100"
								: "max-sm:pointer-events-auto max-sm:top-1 max-sm:right-0 max-sm:border-transparent max-sm:bg-transparent max-sm:p-0 max-sm:opacity-100 max-sm:shadow-none",
						)}
					>
						<IconButton
							size="icon-xs"
							label="Reply"
							title="Reply"
							onClick={() => onReply(message)}
							data-imessage-reply={message.id}
							className={ACTION}
						>
							<Reply {...uiIcon(14)} />
						</IconButton>
						<IconButton
							size="icon-xs"
							label={copied ? "Copied message" : "Copy message"}
							title={copied ? "Copied" : "Copy message"}
							onClick={() => void copy(message.text)}
							className={ACTION}
						>
							{copied ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
						</IconButton>
						<IconButton
							size="icon-xs"
							label="Message details"
							title="Message details"
							aria-pressed={selected}
							onClick={() => onInspect(message.id)}
							data-imessage-inspect={message.id}
							className={cn(ACTION, selected && "bg-active text-ink")}
						>
							<PanelRight {...uiIcon(14)} />
						</IconButton>
					</div>
				</div>
			</div>
		</li>
	);
}

export function MessageList({
	streamRef,
	messages,
	messagesById,
	canLinkSession,
	now,
	readerMode,
	readerMessageId,
	highlightedId,
	expanded,
	scrolledUp,
	roomLoadError,
	retryingRoom,
	onRetryRoom,
	dmLoadError,
	retryingDm,
	onRetryDm,
	emptyConversation,
	faceOf = faceOfSender,
	bots = NO_BOTS,
	newAfterSeq,
	hasOlder = false,
	loadingOlder = false,
	onLoadOlder,
	atRoomStart = false,
	roomName,
	threadKey = null,
	onAtBottomChange,
	onJumpLatest,
	onRead,
	onInspect,
	onReply,
	onJumpToMessage,
}: {
	streamRef: RefObject<HTMLDivElement | null>;
	messages: readonly ChatMessage[];
	messagesById: ReadonlyMap<string, ChatMessage>;
	canLinkSession: (sessionId: string) => boolean;
	now: number;
	readerMode: boolean;
	readerMessageId?: string;
	highlightedId: string | null;
	expanded: ReadonlySet<string>;
	scrolledUp: boolean;
	roomLoadError: unknown;
	retryingRoom: boolean;
	onRetryRoom: () => void;
	dmLoadError: unknown;
	retryingDm: boolean;
	onRetryDm: () => void;
	emptyConversation: ReactNode;
	/** The face of a sender; `null` is the owner. */
	faceOf?: (sender: RelaySender) => MemberFace | null;
	/** The Bots of the account, for the lines about Bots that were not woken. */
	bots?: readonly CloudBotRecord[];
	/** Up to which message the room was read when it was opened; the `New` line stands after it. */
	newAfterSeq?: number | null;
	/** Older messages can be fetched; reaching the top calls `onLoadOlder`. */
	hasOlder?: boolean;
	loadingOlder?: boolean;
	onLoadOlder?: () => void;
	/** Show the start-of-room line above the first message once no older messages remain. */
	atRoomStart?: boolean;
	roomName?: string;
	threadKey?: string | null;
	onAtBottomChange: (atBottom: boolean) => void;
	onJumpLatest: () => void;
	onRead: (id: string) => void;
	onInspect: (id: string) => void;
	onReply: (message: ChatMessage) => void;
	onJumpToMessage: (id: string) => void;
}) {
	"use no memo";
	const mode = useViewportMode(streamRef);
	const virtualized = mode === "virtualized";

	const messageIndexById = useMemo(() => {
		const map = new Map<string, number>();
		messages.forEach((message, index) => {
			map.set(message.id, index);
		});
		return map;
	}, [messages]);

	const rows = useMemo(() => messageRows(messages, { now, newAfterSeq }), [messages, now, newAfterSeq]);
	const estimateRow = (index: number): number => {
		const message = messages[index];
		return estimateMessageRow(message, rows[index], message ? expanded.has(message.id) : false);
	};

	const virtualizer = useVirtualizer({
		count: messages.length,
		getScrollElement: () => streamRef.current,
		estimateSize: estimateRow,
		overscan: MESSAGE_OVERSCAN,
		getItemKey: (index) => messages[index]?.id ?? index,
		initialOffset: () => {
			const node = streamRef.current;
			if (!node) return 0;
			const maxOffset = Math.max(0, node.scrollHeight - node.clientHeight);
			return Math.min(node.scrollTop, maxOffset);
		},
		observeElementOffset: (instance, cb) => {
			const el = instance.scrollElement;
			if (el) {
				const maxOffset = Math.max(0, el.scrollHeight - el.clientHeight);
				const current = Math.min(el.scrollTop, maxOffset);
				if (current > 0) cb(current, false);
			}
			return defaultObserveElementOffset(instance, cb);
		},
		scrollToFn: (offset, options, instance) => {
			const el = instance.scrollElement;
			const target = offset + (options.adjustments ?? 0);
			if (el && Math.abs(el.scrollTop - target) < 0.5) return;
			elementScroll(offset, options, instance);
		},
		measureElement: (element, entry, instance) => {
			const measured = defaultMeasureElement(element, entry, instance);
			if (measured > 0) return measured;
			return estimateRow(instance.indexFromElement(element));
		},
		enabled: virtualized,
	});
	const virtualItems = virtualized ? virtualizer.getVirtualItems() : [];
	const prependAnchorRef = useRef<{ id: string; scrollTop: number; threadKey: string | null; attempts: number } | null>(
		null,
	);
	useLoadMoreScrollAnchor(streamRef, messages[0]?.id ?? null, messages.length, threadKey);
	// A prepend can change the height of the old first row (its day label moves to the new first row).
	// Keep the message that was on screen at the same place after measuring the new layout.
	useLayoutEffect(() => {
		const anchor = prependAnchorRef.current;
		const node = streamRef.current;
		if (!anchor || !node) return;
		if (anchor.threadKey !== threadKey) {
			prependAnchorRef.current = null;
			return;
		}
		if (messages[0]?.id === anchor.id) return;
		const target = node.querySelector<HTMLElement>(`[data-imessage-bubble="${CSS.escape(anchor.id)}"]`);
		if (!target) {
			if (++anchor.attempts > 10) prependAnchorRef.current = null;
			return;
		}
		const list = node.querySelector<HTMLElement>("[data-virtual-list]") ?? node;
		const contentTop = target.getBoundingClientRect().top - list.getBoundingClientRect().top;
		prependAnchorRef.current = null;
		if (contentTop <= 0) return;
		const nextScrollTop = anchor.scrollTop + contentTop;
		if (Math.abs(node.scrollTop - nextScrollTop) > 0.5) node.scrollTop = nextScrollTop;
	});
	// While layout mode is pending (before first layout effect), size the placeholder <ol> to the
	// estimated height so parent sticky-bottom layout effects (e.g. Messenger) read the full scrollHeight.
	const pendingHeight = useMemo(() => {
		if (mode !== "pending") return 0;
		let sum = 0;
		messages.forEach((message, index) => {
			sum += estimateMessageRow(message, rows[index], expanded.has(message.id));
		});
		return sum;
	}, [mode, messages, rows, expanded]);
	const totalSize = mode === "pending" ? pendingHeight : virtualized ? virtualizer.getTotalSize() : 0;

	const userScrolledUpRef = useRef(scrolledUp);
	const prevTotalSizeRef = useRef(0);
	const lastJumpedIdRef = useRef<string | null>(null);
	const lastMessageId = messages[messages.length - 1]?.id ?? "";
	/** How far from the end the owner stands while the stream sticks to it. */
	const endGapRef = useRef(0);
	useLayoutEffect(() => {
		if (lastMessageId) endGapRef.current = 0;
	}, [lastMessageId]);

	useEffect(() => {
		if (!scrolledUp) userScrolledUpRef.current = false;
	}, [scrolledUp]);

	// When the parent mutates `streamRef.current.scrollTop` directly (initial sticky-bottom jump
	// or thread switch without a synchronous scroll event), align the virtualizer's scroll offset.
	useEffect(() => {
		if (!virtualized || messages.length === 0) return;
		const node = streamRef.current;
		if (!node) return;
		const maxOffset = Math.max(0, node.scrollHeight - node.clientHeight);
		const clamped = Math.min(node.scrollTop, maxOffset);
		if (Math.abs(clamped - (virtualizer.scrollOffset ?? 0)) > 1) {
			if (Math.abs(node.scrollTop - clamped) > 0.5) node.scrollTop = clamped;
			// The virtualizer answers with `flushSync`, which React refuses inside an effect.
			queueMicrotask(() => node.dispatchEvent(new Event("scroll")));
		}
	}, [virtualized, messages.length, lastMessageId, streamRef, virtualizer]);

	/** A stream that sticks to its end keeps its distance from it. */
	const keepEnd = useCallback(() => {
		const node = streamRef.current;
		if (!node || userScrolledUpRef.current) return;
		const target = Math.max(0, node.scrollHeight - node.clientHeight - endGapRef.current);
		if (Math.abs(node.scrollTop - target) > 1) node.scrollTop = target;
	}, [streamRef]);
	// The composer takes height from the stream: a longer draft, a document, a line below it.
	useEffect(() => {
		const node = streamRef.current;
		if (!node || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(keepEnd);
		observer.observe(node);
		return () => observer.disconnect();
	}, [streamRef, keepEnd]);

	// Rows change their height after they were drawn: they are measured, and a document card settles late.
	useLayoutEffect(() => {
		const prevTotal = prevTotalSizeRef.current;
		prevTotalSizeRef.current = totalSize;
		if (!virtualized || messages.length === 0 || scrolledUp || highlightedId !== null) return;
		if (prevTotal <= 0 || prevTotal === totalSize) return;
		keepEnd();
	}, [virtualized, totalSize, messages.length, scrolledUp, highlightedId, keepEnd]);

	const scrollToMessage = useCallback(
		(id: string) => {
			const index = messageIndexById.get(id);
			if (index === undefined) return;
			if (virtualized) {
				userScrolledUpRef.current = true;
				virtualizer.scrollToIndex(index, { align: "center" });
				return;
			}
			const target = streamRef.current?.querySelector<HTMLElement>(`[data-imessage-bubble="${CSS.escape(id)}"]`);
			target?.scrollIntoView?.({ block: "center", behavior: "smooth" });
		},
		[messageIndexById, virtualized, virtualizer, streamRef],
	);

	const handleJumpToMessage = useCallback(
		(id: string) => {
			lastJumpedIdRef.current = id;
			scrollToMessage(id);
			onJumpToMessage(id);
		},
		[scrollToMessage, onJumpToMessage],
	);

	// Support jumps triggered outside MessageList (e.g. from MessageReader).
	useEffect(() => {
		if (!highlightedId) {
			lastJumpedIdRef.current = null;
			return;
		}
		if (lastJumpedIdRef.current === highlightedId) {
			lastJumpedIdRef.current = null;
			return;
		}
		if (virtualized) {
			scrollToMessage(highlightedId);
		}
	}, [highlightedId, virtualized, scrollToMessage]);

	const recordProps = (message: ChatMessage, index: number) => {
		const row = rows[index];
		return {
			message,
			parentMessage: message.replyTo ? messagesById.get(message.replyTo) : undefined,
			grouped: row?.grouped ?? false,
			day: row?.day,
			isNew: row?.isNew ?? false,
			roomStart: index === 0 && atRoomStart ? roomName : undefined,
			face: faceOf(message.from),
			bots,
			canLinkSender: message.from.kind === "session" && canLinkSession(message.from.sessionId),
			readerMode,
			selected: readerMessageId === message.id,
			highlighted: highlightedId === message.id,
			expanded: expanded.has(message.id),
			onRead,
			onInspect,
			onReply,
			onJumpToMessage: handleJumpToMessage,
		};
	};

	/** As in `JumpToBottomChip`: room of its own, which the end of the list has while the button is hidden. */
	const showJump = scrolledUp && messages.length > 0;

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			{roomLoadError !== null && roomLoadError !== undefined && messages.length > 0 && (
				<div
					role="alert"
					data-imessage-room-error=""
					className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-red-soft px-5 py-2 text-meta text-red max-sm:px-4"
				>
					<span className="min-w-0 flex-1">Couldn’t refresh room history: {formatError(roomLoadError)}</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={retryingRoom}
						onClick={onRetryRoom}
						className="font-medium underline hover:no-underline"
					>
						{retryingRoom ? "Retrying…" : "Retry"}
					</Button>
				</div>
			)}
			{dmLoadError !== null && dmLoadError !== undefined && (
				<div
					role="alert"
					data-imessage-dm-error=""
					className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-red-soft px-5 py-2 text-meta text-red max-sm:px-4"
				>
					<span className="min-w-0 flex-1">Couldn’t load session details: {formatError(dmLoadError)}</span>
					<Button
						type="button"
						variant="ghost"
						size="xs"
						disabled={retryingDm}
						onClick={onRetryDm}
						className="font-medium underline hover:no-underline"
					>
						{retryingDm ? "Retrying…" : "Retry"}
					</Button>
				</div>
			)}
			<div
				ref={streamRef}
				data-imessage-stream=""
				data-scroll-pane=""
				onScroll={(event) => {
					const node = event.currentTarget;
					const gap = node.scrollHeight - node.scrollTop - node.clientHeight;
					const atBottom = gap < STICK_PX;
					userScrolledUpRef.current = !atBottom;
					if (atBottom) endGapRef.current = Math.max(0, gap);
					onAtBottomChange(atBottom);
					if (hasOlder && !loadingOlder && node.scrollTop <= 300) {
						const firstId = messages[0]?.id;
						if (firstId && !prependAnchorRef.current) {
							prependAnchorRef.current = { id: firstId, scrollTop: node.scrollTop, threadKey, attempts: 0 };
						}
						onLoadOlder?.();
					}
				}}
				className={cn("min-h-0 flex-1 overflow-y-auto scroll-stable pt-3", showJump ? "pb-1" : "pb-10")}
			>
				{messages.length === 0 ? (
					roomLoadError !== null && roomLoadError !== undefined ? (
						<div role="alert" data-imessage-room-error="" className="mx-auto max-w-[54ch] px-6 py-16 text-center text-ui text-muted">
							<p className="text-talk font-medium text-red">Couldn’t load room history</p>
							<p className="mt-1">{formatError(roomLoadError)}</p>
							<Button type="button" variant="outline" disabled={retryingRoom} onClick={onRetryRoom} className="mt-3">
								{retryingRoom ? "Retrying…" : "Retry"}
							</Button>
						</div>
					) : (
						emptyConversation
					)
				) : mode === "pending" ? (
					<ol aria-label="Messages" className="relative" style={{ height: totalSize }} data-virtual-list="" />
				) : virtualized ? (
					<ol aria-label="Messages" className="relative" style={{ height: totalSize }} data-virtual-list="">
						{virtualItems.map((virtual) => {
							const message = messages[virtual.index];
							if (!message) return null;
							return (
								<MessageRecord
									key={virtual.key}
									rowRef={virtualizer.measureElement}
									dataIndex={virtual.index}
									rowClassName="absolute top-0 left-0 w-full"
									rowStyle={{ transform: `translateY(${virtual.start}px)` }}
									{...recordProps(message, virtual.index)}
								/>
							);
						})}
					</ol>
				) : (
					<ol aria-label="Messages" data-virtual-list="">
						{messages.map((message, index) => (
							<MessageRecord key={message.id} {...recordProps(message, index)} />
						))}
					</ol>
				)}
			</div>

			{showJump && (
				<div className="flex shrink-0 justify-center py-1">
					<Button
						type="button"
						variant="outline"
						size="sm"
						data-imessage-jump-latest=""
						onClick={onJumpLatest}
						className="rounded-full shadow-float max-sm:h-11"
					>
						<ArrowDown {...uiIcon(14)} />
						Jump to latest
					</Button>
				</div>
			)}
		</div>
	);
}
