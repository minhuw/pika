import { type HTMLAttributes, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cn, Pressable } from "./ui";

/**
 * One user question in the reading column: a right-aligned slip with the question text, attached context chips,
 * media and the hover actions that sit just outside its left edge. Shared by the large Agent transcript, Cloud
 * conversations and Bot chats.
 */
export interface QuestionSlipProps {
	text: string;
	chips?: ReactNode;
	media?: ReactNode;
	actions?: ReactNode;
	legacyImageCount?: number;
	optimistic?: boolean;
	/** Screen-reader-only speaker and time, announced before the question text. */
	srLabel?: ReactNode;
	/** Data attributes spread on the outer row. */
	attrs?: Record<string, string | number | undefined>;
	className?: string;
}

export function QuestionSlip({
	text,
	chips,
	media,
	actions,
	legacyImageCount = 0,
	optimistic = false,
	srLabel,
	attrs,
	className,
}: QuestionSlipProps) {
	const [expanded, setExpanded] = useState(false);
	const [overflowing, setOverflowing] = useState(false);
	const textRef = useRef<HTMLParagraphElement>(null);
	const showLegacyImageCount = legacyImageCount > 0;
	const dataAttrs = attrs as unknown as HTMLAttributes<HTMLDivElement> | undefined;

	useLayoutEffect(() => {
		const element = textRef.current;
		if (!element) return;
		const measure = () => {
			if (expanded) return;
			setOverflowing(element.scrollHeight > element.clientHeight + 1);
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [expanded, text]);

	return (
		<div className={cn("group/entry question-row", optimistic && "pika-bubble-morph", className)} {...dataAttrs}>
			{srLabel ? <span className="sr-only">{srLabel}</span> : null}
			<div className="question-slip">
				<div className="min-w-0">
					{chips ? <div className={cn(text && "mb-1.5")}>{chips}</div> : null}
					{text && (
						<p ref={textRef} className={cn("question-slip-text", !expanded && "line-clamp-4")}>
							{text}
						</p>
					)}
					{media}
					{(showLegacyImageCount || overflowing) && (
						<div className="mt-1 flex items-center gap-2.5 text-meta text-subtle">
							{showLegacyImageCount && <span>{legacyImageCount} attached image(s)</span>}
							{overflowing && (
								<Pressable
									type="button"
									aria-expanded={expanded}
									onClick={() => setExpanded((value) => !value)}
									className="font-medium text-muted hover:text-ink"
								>
									{expanded ? "Show less" : "Show full directive"}
								</Pressable>
							)}
						</div>
					)}
				</div>
				{actions ? <div className="question-slip-actions">{actions}</div> : null}
			</div>
		</div>
	);
}
