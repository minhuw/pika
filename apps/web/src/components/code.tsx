import { useEffect, useRef, useState } from "react";
import { useCopyFeedback } from "../lib/clipboard";
import { getCachedHighlight, highlightCodeSync, loadHighlighter, normalizeLanguage } from "../lib/highlight";
import { Icon } from "./icons";
import { cn } from "./ui";

const HIGHLIGHT_LIMIT = 200_000;
export const CODE_DISPLAY_LIMIT = 50_000;
const DISPLAY_LIMIT = CODE_DISPLAY_LIMIT;
/** While streaming, only highlight small blocks (without writing to `highlightCache`); large blocks render plain until settled. */
export const STREAM_HIGHLIGHT_MAX_CHARS = 16_384;
const STREAM_HIGHLIGHT_THROTTLE_MS = 150;

interface HighlightEntry {
	code: string;
	lang: string;
	value: string;
}

/** Monospace code with byte-budgeted LRU cache hit, streaming-safe syntax highlighting, and progressive truncation. */
export function CodeBlock({
	code,
	language,
	wrap = false,
	className,
	maxHeight = "28rem",
	streaming = false,
}: {
	code: string;
	language?: string;
	wrap?: boolean;
	className?: string;
	maxHeight?: string;
	streaming?: boolean;
}) {
	const [showAll, setShowAll] = useState(false);
	const tooLong = code.length > DISPLAY_LIMIT;
	const shownCode = tooLong && !showAll ? code.slice(0, DISPLAY_LIMIT) : code;

	const lang = normalizeLanguage(language);
	const canHighlight =
		Boolean(lang) &&
		shownCode.length <= HIGHLIGHT_LIMIT &&
		(!streaming || shownCode.length <= STREAM_HIGHLIGHT_MAX_CHARS);
	// Check synchronous byte-budgeted LRU cache on initial render for zero raw-text flash across remounts & handoffs.
	const syncHtml = canHighlight && lang && !streaming ? getCachedHighlight(shownCode, lang) : null;

	const [html, setHtml] = useState<HighlightEntry | null>(() =>
		syncHtml !== null && lang ? { code: shownCode, lang, value: syncHtml } : null,
	);
	const lastRunAtRef = useRef<number>(-Infinity);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const { copied, copy } = useCopyFeedback();

	useEffect(() => {
		if (!canHighlight || !lang) return;
		if (syncHtml !== null) {
			setHtml((prev) =>
				prev && prev.code === shownCode && prev.lang === lang && prev.value === syncHtml
					? prev
					: { code: shownCode, lang, value: syncHtml },
			);
			return;
		}
		let cancelled = false;
		const allowCache = !streaming;

		const runHighlight = () => {
			if (cancelled) return;
			lastRunAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
			const immediate = highlightCodeSync(shownCode, lang, { cache: allowCache });
			if (immediate !== null) {
				setHtml({ code: shownCode, lang, value: immediate });
				return;
			}
			loadHighlighter()
				.then((highlight) => {
					const value = highlight(shownCode, lang, { cache: allowCache });
					if (!cancelled && value !== null) setHtml({ code: shownCode, lang, value });
				})
				.catch(() => undefined);
		};

		if (!streaming) {
			runHighlight();
			return () => {
				cancelled = true;
			};
		}

		const now = typeof performance !== "undefined" ? performance.now() : Date.now();
		const elapsed = now - lastRunAtRef.current;
		if (elapsed >= STREAM_HIGHLIGHT_THROTTLE_MS) {
			runHighlight();
		} else {
			const remaining = Math.max(0, STREAM_HIGHLIGHT_THROTTLE_MS - elapsed);
			timerRef.current = setTimeout(() => {
				timerRef.current = null;
				runHighlight();
			}, remaining);
		}

		return () => {
			cancelled = true;
			if (timerRef.current !== null) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
		};
	}, [canHighlight, shownCode, lang, streaming, syncHtml]);

	const exactHighlighted =
		syncHtml ?? (canHighlight && html && html.code === shownCode && html.lang === lang ? html.value : null);
	const prefixHighlighted =
		canHighlight &&
		exactHighlighted === null &&
		html &&
		html.lang === lang &&
		html.code.length > 0 &&
		shownCode.startsWith(html.code)
			? { html: html.value, tail: shownCode.slice(html.code.length) }
			: null;

	return (
		<div className={cn("min-w-0 max-w-full overflow-hidden rounded-sm border border-line bg-soft", className)} data-code-block="">
			<div className="flex h-7 items-center justify-between border-b border-line px-2.5 text-meta text-muted">
				<span className="mono">{lang || "text"}</span>
				<button
					type="button"
					onClick={() => void copy(code)}
					aria-label="Copy code"
					title={copied ? "Copied" : "Copy code"}
					data-code-copy=""
					className={cn(
						"inline-flex size-5 cursor-pointer items-center justify-center rounded-xs transition-colors hover:bg-hover",
						copied ? "text-green" : "text-subtle hover:text-ink",
					)}
				>
					<Icon name={copied ? "check" : "copy"} size={14} />
				</button>
			</div>
			<pre
				className={cn("code-block !rounded-none !border-0", wrap && "wrap")}
				style={{ maxHeight }}
				data-language={lang}
			>
				{exactHighlighted !== null ? (
					// biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes raw code HTML before highlighting
					<code className="hljs" dangerouslySetInnerHTML={{ __html: exactHighlighted }} />
				) : prefixHighlighted !== null ? (
					<code className="hljs">
						{/* biome-ignore lint/security/noDangerouslySetInnerHtml: highlight.js escapes raw code HTML before highlighting */}
						<span dangerouslySetInnerHTML={{ __html: prefixHighlighted.html }} />
						{prefixHighlighted.tail}
					</code>
				) : (
					<code>{shownCode}</code>
				)}
			</pre>
			{tooLong && (
				<div className="border-t border-line px-2.5 py-1">
					<button
						type="button"
						data-code-toggle-full=""
						className="rounded-sm px-1 text-ui text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink"
						onClick={() => setShowAll((prev) => !prev)}
					>
						{showAll ? "Show less" : `Show all ${code.length.toLocaleString("en-US")} characters`}
					</button>
				</div>
			)}
		</div>
	);
}

/** Tool output text: wrapped monospace, capped for very large outputs. */
export function OutputBlock({ text, className, empty = "(no output)" }: { text: string; className?: string; empty?: string }) {
	const [showAll, setShowAll] = useState(false);
	const tooLong = text.length > DISPLAY_LIMIT;
	const shown = tooLong && !showAll ? text.slice(0, DISPLAY_LIMIT) : text;
	return (
		<div className={className}>
			<pre className="code-block wrap" style={{ maxHeight: "24rem" }} data-output="">
				{shown === "" ? <span className="text-muted italic">{empty}</span> : <code>{shown}</code>}
			</pre>
			{tooLong && (
				<button
					type="button"
					className="mt-1 rounded-sm px-1 text-ui text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink"
					onClick={() => setShowAll(!showAll)}
				>
					{showAll ? "Show less" : `Show all ${text.length.toLocaleString("en-US")} characters`}
				</button>
			)}
		</div>
	);
}
