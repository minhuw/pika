import {
	elementScroll,
	measureElement as defaultMeasureElement,
	observeElementOffset as defaultObserveElementOffset,
	useVirtualizer,
} from "@tanstack/react-virtual";
import { ArrowDown, Bot, Check, Copy, PanelRight, Reply, Terminal, User } from "lucide-react";
import {
	type CSSProperties,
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
import { useCopyFeedback } from "../../lib/clipboard";
import { formatDateTime, formatRelative, plural } from "../../lib/format";
import { formatBytes, messageShape, plainLine, previewSource, relayName, relayTitle, shortId } from "../../lib/relay";
import { uiIcon } from "../icons";
import { Markdown } from "../Markdown";
import { cx } from "../ui";
import { Button } from "../ui-shadcn/button";
import { formatError, isBotTarget, MAX_BOT_ROOM_HOPS, names, senderName, senderWhere, STICK_PX } from "./helpers";
import { DeliveryStatus } from "./primitives";
import type { ChatMessage } from "./types";

const MESSAGE_OVERSCAN = 8;

function estimateMessageRow(message: ChatMessage | undefined, isExpanded: boolean): number {
	if (!message) return 104;
	let height = 84;
	if (message.replyTo) height += 38;
	if (message.notified || message.status) height += 28;
	const lines = Math.max(1, Math.min(isExpanded ? 40 : 10, message.text.split("\n").length));
	height += lines * 22;
	return height;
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

function MessageRecord({
	message,
	parentMessage,
	canLinkSender,
	canLinkRecipient,
	now,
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
	canLinkSender: boolean;
	canLinkRecipient: boolean;
	now: number;
	/** Long messages open in the reader on wide screens; otherwise Show all expands in place. */
	readerMode: boolean;
	selected: boolean;
	highlighted: boolean;
	expanded: boolean;
	isLast: boolean;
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
	const whole = !shape.long || (!readerMode && expanded);
	const where = senderWhere(message.from);
	const senderTitle = message.from.kind === "session" ? relayTitle(message.from) : undefined;
	const recipientTitle = message.to && relayTitle(message.to);
	const bareSender = message.from.kind === "session" && !message.from.handle && !message.from.name && !message.from.title;
	const bareRecipient = Boolean(message.to && !message.to.handle && !message.to.name && !message.to.title);
	const readLabel = readerMode ? (selected ? "Close reader" : "Read in full") : expanded ? "Show less" : "Show all";
	const hopsLimitReached = message.hops > MAX_BOT_ROOM_HOPS;
	const notifiedSessions = useMemo(
		() => (message.notified ? message.notified.filter((target) => !isBotTarget(target)) : []),
		[message.notified],
	);
	const notifiedBots = useMemo(
		() => (message.notified ? message.notified.filter(isBotTarget) : []),
		[message.notified],
	);

	const handleCopy = () => {
		void copy(message.text);
	};

	return (
		<li
			ref={rowRef}
			data-index={dataIndex}
			data-imessage-bubble={message.id}
			data-selected={selected ? "" : undefined}
			data-highlighted={highlighted ? "" : undefined}
			style={rowStyle}
			className={cx(
				"group min-w-0 px-5 py-3 transition-colors duration-[120ms] max-sm:px-4",
				selected ? "bg-accent-soft" : highlighted ? "bg-accent-soft/75 ring-1 ring-inset ring-accent/35" : "hover:bg-soft/65",
				rowClassName,
			)}
		>
			<div className="mx-auto w-full max-w-[780px]">
				<div data-imessage-msg-head="" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ui leading-5 max-sm:flex-nowrap max-sm:gap-x-1.5">
					<span
						data-sender-avatar={message.from.kind}
						className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm bg-soft text-muted"
					>
						{message.from.kind === "web" ? (
							<User {...uiIcon(14)} />
						) : message.from.kind === "bot" ? (
							<Bot {...uiIcon(14)} />
						) : (
							<Terminal {...uiIcon(14)} />
						)}
					</span>
					<span className="sm:contents max-sm:flex max-sm:min-w-0 max-sm:flex-1 max-sm:items-center max-sm:gap-x-1.5 max-sm:overflow-hidden">
						{message.from.kind === "session" && canLinkSender ? (
							<Link
								to={`/s/${encodeURIComponent(message.from.sessionId)}`}
								data-sender=""
								title={message.from.sessionId}
								className={cx(
									"text-ui font-semibold text-ink underline decoration-line underline-offset-[3px] hover:decoration-accent max-sm:max-w-[60%] max-sm:shrink-0 max-sm:truncate",
									bareSender && "mono",
								)}
							>
								{senderName(message.from)}
							</Link>
						) : (
							<span
								className={cx("text-ui font-semibold text-ink max-sm:max-w-[60%] max-sm:shrink-0 max-sm:truncate", bareSender && "mono")}
								data-sender=""
								data-sender-kind={message.from.kind === "bot" ? "bot" : undefined}
								title={
									message.from.kind === "session"
										? message.from.sessionId
										: message.from.kind === "bot"
											? message.from.botId
											: undefined
								}
							>
								{senderName(message.from)}
							</span>
						)}
						{message.from.kind === "bot" && message.from.slug && message.from.name && (
							<span
								data-sender-bot-slug=""
								className="mono inline-flex h-4 shrink-0 items-center rounded-xs bg-soft px-1.5 text-meta leading-none font-medium text-muted"
							>
								@{message.from.slug}
							</span>
						)}
						{message.from.kind === "bot" && !message.from.name && (
							<span
								data-sender-bot-badge=""
								className="inline-flex h-4 shrink-0 items-center rounded-xs bg-soft px-1.5 text-meta leading-none font-medium text-muted"
							>
								Bot
							</span>
						)}
						{senderTitle && (
							<span
								data-sender-title=""
								className="max-w-[30ch] min-w-0 truncate text-meta text-subtle max-sm:shrink-[99]"
								title={senderTitle}
							>
								{senderTitle}
							</span>
						)}
						{where && (
							<span
								data-sender-where=""
								className="text-meta text-subtle max-sm:min-w-0 max-sm:shrink-[99] max-sm:truncate"
								title={where}
							>
								{where}
							</span>
						)}
						{message.to && (
							<>
								<span aria-hidden="true" className="text-subtle max-sm:shrink-0">
									→
								</span>
								<span className="sr-only">to</span>
								{canLinkRecipient ? (
									<Link
										to={`/s/${encodeURIComponent(message.to.sessionId)}`}
										title={message.to.sessionId}
										className={cx(
											"text-ui font-semibold text-ink underline decoration-line underline-offset-[3px] hover:decoration-accent max-sm:min-w-0 max-sm:truncate",
											bareRecipient && "mono",
										)}
									>
										{relayName(message.to)}
									</Link>
								) : (
									<span className={cx("text-ui font-semibold text-ink max-sm:min-w-0 max-sm:truncate", bareRecipient && "mono")} title={message.to.sessionId}>
										{relayName(message.to)}
									</span>
								)}
								{recipientTitle && (
									<span className="max-w-[30ch] min-w-0 truncate text-meta text-subtle max-sm:hidden" title={recipientTitle}>
										{recipientTitle}
									</span>
								)}
							</>
						)}
						{message.urgent && (
							<span className="inline-flex h-4 items-center rounded-xs bg-red-soft px-1.5 text-meta font-medium text-red max-sm:shrink-0">
								Urgent
							</span>
						)}
						{message.hops > 0 && (
							<span
								data-imessage-hops={message.hops}
								data-hops-limit-reached={hopsLimitReached ? "true" : undefined}
								title={
									hopsLimitReached
										? `Server-computed hop ${message.hops} exceeds MAX_BOT_ROOM_HOPS (${MAX_BOT_ROOM_HOPS}); Cloud Bots are not woken`
										: `Server-computed relay hop ${message.hops} (${MAX_BOT_ROOM_HOPS} max for Cloud Bot wakes)`
								}
								className={cx(
									"tnum inline-flex h-4 shrink-0 items-center rounded-xs px-1.5 text-meta leading-none font-medium max-sm:shrink-0",
									hopsLimitReached ? "bg-yellow-soft text-yellow" : "bg-soft text-muted",
								)}
							>
								{hopsLimitReached ? `hop ${message.hops} · bot wake limit reached` : `hop ${message.hops}`}
							</span>
						)}
					</span>

					<span className="ml-auto flex shrink-0 items-center gap-2 max-sm:gap-0.5">
						<time className="tnum text-meta text-subtle max-sm:whitespace-nowrap" dateTime={message.at} title={formatDateTime(message.at)}>
							{formatRelative(message.at, now)}
						</time>
						<span
							className={cx(
								"inline-flex items-center gap-0.5 transition-opacity duration-[120ms]",
								selected ? "opacity-100" : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 max-sm:opacity-100",
							)}
						>
							<button
								type="button"
								onClick={() => onReply(message)}
								data-imessage-reply={message.id}
								title="Reply to this message"
								className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-meta font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:h-11 max-sm:px-2.5"
							>
								<Reply {...uiIcon(14)} />
								<span className="max-sm:sr-only">Reply</span>
							</button>
							<button
								type="button"
								onClick={handleCopy}
								aria-label={copied ? "Copied message" : "Copy message"}
								title={copied ? "Copied" : "Copy message"}
								className="inline-flex size-6 items-center justify-center rounded-sm text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:size-11"
							>
								{copied ? <Check {...uiIcon(14)} /> : <Copy {...uiIcon(14)} />}
							</button>
							{readerMode && (
								<button
									type="button"
									onClick={() => onInspect(message.id)}
									data-imessage-inspect={message.id}
									aria-label={selected ? "Close inspector" : "Inspect message"}
									title={selected ? "Close inspector" : "Open in message reader"}
									className={cx(
										"inline-flex size-6 items-center justify-center rounded-sm transition-colors duration-[120ms]",
										selected ? "bg-accent-soft text-ink" : "text-muted hover:bg-hover hover:text-ink",
									)}
								>
									<PanelRight {...uiIcon(14)} />
								</button>
							)}
						</span>
					</span>
				</div>

				<div className="sm:pl-8">
					{message.replyTo && (
						<div className="mt-1.5" data-imessage-reply-context={message.replyTo}>
							{parentMessage ? (
								<button
									type="button"
									onClick={() => onJumpToMessage(parentMessage.id)}
									className="flex w-full items-center gap-2 rounded-sm border-l-2 border-l-ink/35 bg-soft px-2.5 py-1 text-left text-meta text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink max-sm:min-h-11"
								>
									<Reply {...uiIcon(14)} className="shrink-0 text-subtle" />
									<span className="sr-only">replying to </span>
									<span className="shrink-0 font-medium text-ink">{senderName(parentMessage.from)}</span>
									<span className="mono shrink-0 text-meta text-subtle">{shortId(message.replyTo)}</span>
									<span className="min-w-0 flex-1 truncate">{plainLine(parentMessage.text)}</span>
								</button>
							) : (
								<div className="flex w-full items-center gap-2 rounded-sm border-l-2 border-l-ink/35 bg-soft px-2.5 py-1 text-meta text-muted">
									<Reply {...uiIcon(14)} className="shrink-0 text-subtle" />
									<span>replying to</span>
									<span className="mono shrink-0 text-meta">{shortId(message.replyTo)}</span>
								</div>
							)}
						</div>
					)}

					<div
						id={bodyId}
						data-message-body=""
						className={cx(
							"font-reading mt-1.5 min-w-0 text-talk leading-[1.6] text-ink",
							!whole && "max-h-[12.5rem] overflow-hidden [mask-image:linear-gradient(to_bottom,#000_64%,transparent)]",
						)}
					>
						<Markdown text={whole ? message.text : previewSource(message.text)} highlightMentions />
					</div>

					{shape.long && (
						<button
							type="button"
							onClick={() => onRead(message.id)}
							data-imessage-read={message.id}
							aria-labelledby={readLabelId}
							{...(readerMode
								? { "aria-pressed": selected }
								: { "aria-expanded": expanded, "aria-controls": bodyId })}
							className={cx(
								"mt-2 flex w-full flex-wrap items-center gap-x-2.5 gap-y-1 rounded-sm bg-soft px-3 py-1.5 text-left text-meta text-muted transition-colors duration-[120ms] hover:bg-hover max-sm:min-h-11",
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
						</button>
					)}

					{(message.notified || message.status) && (
						<div className="mt-2 flex flex-wrap items-center gap-2 text-meta text-subtle">
							{message.status && <DeliveryStatus message={message} />}
							{message.notified && notifiedBots.length === 0 && (
								<span data-notified="">
									{notifiedSessions.length > 0
										? `Notified ${names(notifiedSessions)}`
										: "Room history only; no one notified"}
								</span>
							)}
							{message.notified && notifiedBots.length > 0 && (
								<>
									{notifiedSessions.length > 0 && <span data-notified="">Notified {names(notifiedSessions)}</span>}
									<span data-notified-bots="" className="inline-flex flex-wrap items-center gap-1.5">
										<span>{notifiedSessions.length > 0 ? "· Woke" : "Woke"}</span>
										{notifiedBots.map((target, idx) => {
											const slug = target.slug ? `@${target.slug.replace(/^@/, "")}` : undefined;
											const key = target.botId ?? target.slug ?? String(idx);
											return (
												<span
													key={key}
													data-notified-bot={target.slug ?? target.botId ?? ""}
													title={target.name && slug ? `Cloud Bot ${target.name} (${slug})` : `Cloud Bot ${slug ?? target.name ?? ""}`}
													className="inline-flex items-center gap-1 rounded-xs bg-blue-soft px-1.5 py-0.5 text-meta leading-none font-medium text-blue"
												>
													<Bot {...uiIcon(14)} className="shrink-0" />
													{target.name && <span>{target.name}</span>}
													{slug && <span className="mono">{slug}</span>}
												</span>
											);
										})}
									</span>
								</>
							)}
						</div>
					)}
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

	const virtualizer = useVirtualizer({
		count: messages.length,
		getScrollElement: () => streamRef.current,
		estimateSize: (index) => {
			const message = messages[index];
			return estimateMessageRow(message, message ? expanded.has(message.id) : false);
		},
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
			const index = instance.indexFromElement(element);
			const message = messages[index];
			return estimateMessageRow(message, message ? expanded.has(message.id) : false);
		},
		enabled: virtualized,
	});
	const virtualItems = virtualized ? virtualizer.getVirtualItems() : [];
	// While layout mode is pending (before first layout effect), size the placeholder <ol> to the
	// estimated height so parent sticky-bottom layout effects (e.g. Messenger) read the full scrollHeight.
	const pendingHeight = useMemo(() => {
		if (mode !== "pending") return 0;
		let sum = 0;
		for (const message of messages) {
			sum += estimateMessageRow(message, expanded.has(message.id));
		}
		return sum;
	}, [mode, messages, expanded]);
	const totalSize = mode === "pending" ? pendingHeight : virtualized ? virtualizer.getTotalSize() : 0;

	const userScrolledUpRef = useRef(scrolledUp);
	const prevTotalSizeRef = useRef(0);
	const lastJumpedIdRef = useRef<string | null>(null);
	const lastMessageId = messages[messages.length - 1]?.id ?? "";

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
			node.dispatchEvent(new Event("scroll"));
		}
	}, [virtualized, messages.length, lastMessageId, streamRef, virtualizer]);

	// Keep pinned to the bottom if dynamic row measurements shift total height while sticking.
	useLayoutEffect(() => {
		const prevTotal = prevTotalSizeRef.current;
		prevTotalSizeRef.current = totalSize;
		if (!virtualized || messages.length === 0 || scrolledUp || userScrolledUpRef.current || highlightedId !== null) return;
		if (prevTotal <= 0 || prevTotal === totalSize) return;
		const node = streamRef.current;
		if (!node || node.scrollTop <= 0) return;
		const maxOffset = Math.max(0, node.scrollHeight - node.clientHeight);
		if (maxOffset > 0 && Math.abs(node.scrollTop - maxOffset) >= STICK_PX) {
			node.scrollTop = node.scrollHeight;
		}
	}, [virtualized, totalSize, messages.length, scrolledUp, highlightedId, streamRef]);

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
					<button
						type="button"
						disabled={retryingRoom}
						onClick={onRetryRoom}
						className="shrink-0 font-medium underline hover:no-underline disabled:opacity-45"
					>
						{retryingRoom ? "Retrying…" : "Retry"}
					</button>
				</div>
			)}
			{dmLoadError !== null && dmLoadError !== undefined && (
				<div
					role="alert"
					data-imessage-dm-error=""
					className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-red-soft px-5 py-2 text-meta text-red max-sm:px-4"
				>
					<span className="min-w-0 flex-1">Couldn’t load session details: {formatError(dmLoadError)}</span>
					<button
						type="button"
						disabled={retryingDm}
						onClick={onRetryDm}
						className="shrink-0 font-medium underline hover:no-underline disabled:opacity-45"
					>
						{retryingDm ? "Retrying…" : "Retry"}
					</button>
				</div>
			)}
			<div
				ref={streamRef}
				data-imessage-stream=""
				data-scroll-pane=""
				onScroll={(event) => {
					const node = event.currentTarget;
					const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < STICK_PX;
					userScrolledUpRef.current = !atBottom;
					onAtBottomChange(atBottom);
				}}
				className={cx("min-h-0 flex-1 overflow-y-auto scroll-stable pt-3", showJump ? "pb-1" : "pb-10")}
			>
				{messages.length === 0 ? (
					roomLoadError !== null && roomLoadError !== undefined ? (
						<div
							role="alert"
							data-imessage-room-error=""
							className="mx-auto max-w-[54ch] px-6 py-16 text-center text-ui text-muted"
						>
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
									message={message}
									parentMessage={message.replyTo ? messagesById.get(message.replyTo) : undefined}
									canLinkSender={message.from.kind === "session" && canLinkSession(message.from.sessionId)}
									canLinkRecipient={Boolean(message.to && canLinkSession(message.to.sessionId))}
									now={now}
									readerMode={readerMode}
									selected={readerMessageId === message.id}
									highlighted={highlightedId === message.id}
									expanded={expanded.has(message.id)}
									isLast={virtual.index === messages.length - 1}
									onRead={onRead}
									onInspect={onInspect}
									onReply={onReply}
									onJumpToMessage={handleJumpToMessage}
								/>
							);
						})}
					</ol>
				) : (
					<ol aria-label="Messages" data-virtual-list="">
						{messages.map((message, index) => (
							<MessageRecord
								key={message.id}
								message={message}
								parentMessage={message.replyTo ? messagesById.get(message.replyTo) : undefined}
								canLinkSender={message.from.kind === "session" && canLinkSession(message.from.sessionId)}
								canLinkRecipient={Boolean(message.to && canLinkSession(message.to.sessionId))}
								now={now}
								readerMode={readerMode}
								selected={readerMessageId === message.id}
								highlighted={highlightedId === message.id}
								expanded={expanded.has(message.id)}
								isLast={index === messages.length - 1}
								onRead={onRead}
								onInspect={onInspect}
								onReply={onReply}
								onJumpToMessage={handleJumpToMessage}
							/>
						))}
					</ol>
				)}
			</div>

			{showJump && (
				<div className="flex shrink-0 justify-center py-1">
					<button
						type="button"
						data-imessage-jump-latest=""
						onClick={onJumpLatest}
						className="inline-flex h-7 items-center gap-1.5 rounded-full border border-line-strong bg-raised px-3 text-meta font-medium whitespace-nowrap text-ink shadow-float transition-colors duration-[120ms] hover:bg-hover max-sm:h-11"
					>
						<ArrowDown {...uiIcon(14)} />
						Jump to latest
					</button>
				</div>
			)}
		</div>
	);
}
