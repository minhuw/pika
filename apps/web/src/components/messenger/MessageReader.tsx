import { Check, Copy, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatDateTime, plural } from "../../lib/format";
import { formatBytes, messageShape, reasonMessage, relayName, senderLabel } from "../../lib/relay";
import { UI_ICON_STROKE } from "../icons";
import { Markdown } from "../Markdown";
import { cx } from "../ui";
import { names, senderName } from "./helpers";
import type { ChatMessage } from "./types";

const ICON = { strokeWidth: UI_ICON_STROKE, absoluteStrokeWidth: true, "aria-hidden": true as const };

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
			className="flex h-full min-h-0 flex-col bg-sidebar max-xl:fixed max-xl:inset-y-11 max-xl:right-0 max-xl:z-30 max-xl:w-full max-xl:max-w-[400px] max-xl:border-l max-xl:border-line-strong max-xl:shadow-[var(--shadow-float)] xl:w-[400px] xl:shrink-0 xl:border-l xl:border-line"
		>
			<div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
				<div className="min-w-0 flex-1">
					<div className="truncate text-[13px] leading-4 font-semibold text-ink">
						{senderName(message.from)}
						{message.to && (
							<>
								<span className="text-muted"> → </span>
								{relayName(message.to)}
							</>
						)}
					</div>
					<div className="tnum truncate text-[11px] text-subtle">
						{formatDateTime(message.at)} · {plural(shape.lines, "line")} · {formatBytes(shape.bytes)}
					</div>
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close reader"
					className="inline-flex size-7 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
				>
					<X size={14} {...ICON} />
				</button>
			</div>

			<div className="flex items-center gap-2 border-b border-line px-4 py-2">
				<div
					role="group"
					aria-label="Show the message"
					className="inline-flex h-7 items-center rounded-[6px] bg-soft p-0.5 text-[12px]"
				>
					{(
						[
							["rendered", "Rendered"],
							["raw", "Raw"],
						] as const
					).map(([val, label]) => {
						const active = view === val;
						return (
							<button
								key={val}
								type="button"
								aria-pressed={active}
								onClick={() => setView(val)}
								className={cx(
									"inline-flex h-6 items-center rounded-[4px] px-2 font-medium transition-colors duration-[120ms]",
									active ? "bg-raised text-ink shadow-xs" : "text-muted hover:text-ink",
								)}
							>
								{label}
							</button>
						);
					})}
				</div>
				<button
					type="button"
					onClick={() => void copy(message.text)}
					data-imessage-copy=""
					className="ml-auto inline-flex h-7 items-center gap-1.5 rounded-[6px] px-2 text-[12px] font-medium whitespace-nowrap text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
				>
					{copied ? <Check size={13} {...ICON} /> : <Copy size={13} {...ICON} />}
					{copied ? "Copied" : failed ? "Copy failed" : "Copy text"}
				</button>
			</div>

			{headings.length > 1 && (
				<nav aria-label="Sections" className="max-h-28 overflow-y-auto border-b border-line bg-soft/60 px-4 py-2">
					<ol className="flex flex-wrap gap-1">
						{headings.map((heading, index) => (
							<li key={index}>
								<button
									type="button"
									onClick={() => jump(index)}
									className="rounded-[6px] bg-raised px-2 py-0.5 text-[12px] font-medium text-muted transition-colors duration-[120ms] hover:bg-hover hover:text-ink"
								>
									{heading}
								</button>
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
				className="font-reading min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-page px-4 py-3 text-[14px] leading-[1.6]"
			>
				{view === "rendered" ? (
					<Markdown text={message.text} highlightMentions />
				) : (
					<pre className="code-block wrap">{message.text}</pre>
				)}
			</div>

			<dl className="divide-y divide-line border-t border-line bg-sidebar text-[12px]">
				<div className="flex items-baseline gap-3 px-4 py-2">
					<dt className="w-24 shrink-0 text-subtle">From</dt>
					<dd className="min-w-0 flex-1 truncate text-ink">
						{message.from.kind === "session" && message.from.handle && `${message.from.handle} · `}
						{senderLabel(message.from)}
					</dd>
				</div>
				<div className="flex items-baseline gap-3 px-4 py-2">
					<dt className="w-24 shrink-0 text-subtle">Sent</dt>
					<dd className="tnum min-w-0 flex-1 text-ink">{formatDateTime(message.at)}</dd>
				</div>
				{message.status && (
					<div className="flex items-baseline gap-3 px-4 py-2">
						<dt className="w-24 shrink-0 text-subtle">Status</dt>
						<dd className="min-w-0 flex-1 text-ink">
							{message.status === "rejected" ? reasonMessage(message.reason ?? "") : message.status}
							{message.deliveredAt && message.status === "delivered" && ` (${formatDateTime(message.deliveredAt)})`}
						</dd>
					</div>
				)}
				{message.notified && (
					<div className="flex items-baseline gap-3 px-4 py-2">
						<dt className="w-24 shrink-0 text-subtle">Woke</dt>
						<dd className="min-w-0 flex-1 break-words text-ink">
							{message.notified.length > 0 ? names(message.notified) : "No one"}
						</dd>
					</div>
				)}
				{message.replyTo && (
					<div className="flex items-baseline gap-3 px-4 py-2">
						<dt className="w-24 shrink-0 text-subtle">Replying to</dt>
						<dd className="min-w-0 flex-1 truncate text-ink">
							{hasParentInStream ? (
								<button
									type="button"
									onClick={() => onJumpToMessage(message.replyTo!)}
									className="mono !text-[12px] text-ink underline decoration-line underline-offset-[3px] hover:decoration-ink"
								>
									{message.replyTo}
								</button>
							) : (
								<span className="mono !text-[12px]">{message.replyTo}</span>
							)}
						</dd>
					</div>
				)}
				<div className="flex items-baseline gap-3 px-4 py-2">
					<dt className="w-24 shrink-0 text-subtle">Hops</dt>
					<dd className="tnum min-w-0 flex-1 text-ink">{message.hops}</dd>
				</div>
				<div className="flex items-baseline gap-3 px-4 py-2">
					<dt className="w-24 shrink-0 text-subtle">Id</dt>
					<dd className="mono min-w-0 flex-1 truncate !text-[12px] text-ink">{message.id}</dd>
				</div>
			</dl>
		</aside>
	);
}
