import { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import {
	REHYPE_MENTIONS,
	REMARK_PLUGINS,
	markdownComponents,
	markdownUrlTransform,
	streamingMarkdownComponents,
} from "./Markdown";
import { cx } from "./ui";

export type MarkdownBlockKind = "fence" | "table" | "list" | "heading" | "blockquote" | "thematic_break" | "paragraph";

export interface MarkdownBlock {
	readonly kind: MarkdownBlockKind;
	readonly raw: string;
	readonly startOffset: number;
	readonly endOffset: number;
	readonly closed: boolean;
}

interface ScannedLine {
	readonly start: number;
	readonly end: number;
	readonly content: string;
	readonly hasNewline: boolean;
}

interface FenceInfo {
	readonly char: "`" | "~";
	readonly length: number;
}

function scanLines(text: string): ScannedLine[] {
	const lines: ScannedLine[] = [];
	const len = text.length;
	let pos = 0;
	while (pos < len) {
		const nl = text.indexOf("\n", pos);
		if (nl === -1) {
			const end = len;
			const contentEnd = end > pos && text.charCodeAt(end - 1) === 13 ? end - 1 : end;
			lines.push({ start: pos, end, content: text.slice(pos, contentEnd), hasNewline: false });
			break;
		}
		const contentEnd = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
		lines.push({ start: pos, end: nl + 1, content: text.slice(pos, contentEnd), hasNewline: true });
		pos = nl + 1;
	}
	return lines;
}

function countLeadingSpaces(line: string): number {
	let i = 0;
	while (i < line.length && line.charCodeAt(i) === 32) i++;
	return i;
}

function isBlankLine(line: string): boolean {
	for (let i = 0; i < line.length; i++) {
		const ch = line.charCodeAt(i);
		if (ch !== 32 && ch !== 9) return false;
	}
	return true;
}

function matchFenceOpen(line: string, maxIndent = 3): FenceInfo | null {
	const indent = countLeadingSpaces(line);
	if (indent > maxIndent || indent >= line.length) return null;
	const first = line.charCodeAt(indent);
	if (first !== 96 && first !== 126) return null; // ` or ~
	let end = indent;
	while (end < line.length && line.charCodeAt(end) === first) end++;
	const length = end - indent;
	if (length < 3) return null;
	// CommonMark §4.5: info string of a backtick fence cannot contain backticks.
	if (first === 96 && line.indexOf("`", end) !== -1) return null;
	return { char: first === 96 ? "`" : "~", length };
}

function isFenceClose(line: string, fence: FenceInfo, maxIndent = 3): boolean {
	const indent = countLeadingSpaces(line);
	if (indent > maxIndent || indent >= line.length) return false;
	const targetCode = fence.char.charCodeAt(0);
	let i = indent;
	while (i < line.length && line.charCodeAt(i) === targetCode) i++;
	if (i - indent < fence.length) return false;
	while (i < line.length) {
		const ch = line.charCodeAt(i);
		if (ch !== 32 && ch !== 9) return false;
		i++;
	}
	return true;
}

function isAtxHeading(line: string): boolean {
	const indent = countLeadingSpaces(line);
	if (indent > 3 || indent >= line.length) return false;
	let i = indent;
	while (i < line.length && line.charCodeAt(i) === 35) i++; // #
	const hashes = i - indent;
	if (hashes < 1 || hashes > 6) return false;
	if (i === line.length) return true;
	const next = line.charCodeAt(i);
	return next === 32 || next === 9;
}

function isSetextUnderline(line: string): boolean {
	const indent = countLeadingSpaces(line);
	if (indent > 3 || indent >= line.length) return false;
	const first = line.charCodeAt(indent);
	if (first !== 61 && first !== 45) return false; // = or -
	let i = indent;
	while (i < line.length && line.charCodeAt(i) === first) i++;
	while (i < line.length) {
		const ch = line.charCodeAt(i);
		if (ch !== 32 && ch !== 9) return false;
		i++;
	}
	return true;
}

function isThematicBreak(line: string): boolean {
	const indent = countLeadingSpaces(line);
	if (indent > 3 || indent >= line.length) return false;
	const first = line.charCodeAt(indent);
	if (first !== 45 && first !== 42 && first !== 95) return false; // - * _
	let count = 0;
	for (let i = indent; i < line.length; i++) {
		const ch = line.charCodeAt(i);
		if (ch === first) count++;
		else if (ch !== 32 && ch !== 9) return false;
	}
	return count >= 3;
}

function isBlockquoteLine(line: string): boolean {
	const indent = countLeadingSpaces(line);
	return indent <= 3 && indent < line.length && line.charCodeAt(indent) === 62; // >
}

function isListItemLine(line: string, allowDeepIndent = false): boolean {
	const indent = countLeadingSpaces(line);
	if (!allowDeepIndent && indent > 3) return false;
	if (indent >= line.length) return false;
	const ch = line.charCodeAt(indent);
	// Bullet list: -, *, + followed by space/tab or EOL
	if (ch === 45 || ch === 42 || ch === 43) {
		if (indent + 1 === line.length) return true;
		const after = line.charCodeAt(indent + 1);
		return after === 32 || after === 9;
	}
	// Ordered list: 1-9 digits followed by . or ) then space/tab or EOL
	if (ch >= 48 && ch <= 57) {
		let i = indent;
		while (i < line.length && i - indent < 9) {
			const c = line.charCodeAt(i);
			if (c < 48 || c > 57) break;
			i++;
		}
		if (i === indent || i >= line.length) return false;
		const delim = line.charCodeAt(i);
		if (delim !== 46 && delim !== 41) return false; // . or )
		if (i + 1 === line.length) return true;
		const after = line.charCodeAt(i + 1);
		return after === 32 || after === 9;
	}
	return false;
}

function isTableDelimiterLine(line: string): boolean {
	const trimmed = line.trim();
	if (trimmed.length === 0 || !trimmed.includes("|") || !trimmed.includes("-")) return false;
	const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
	if (inner.length === 0) return false;
	const cells = inner.split("|");
	let dashCells = 0;
	for (const cell of cells) {
		const c = cell.trim();
		if (c.length === 0) return false;
		let start = 0;
		let end = c.length;
		if (c.charCodeAt(start) === 58) start++; // :
		if (end > start && c.charCodeAt(end - 1) === 58) end--; // :
		if (end <= start) return false;
		for (let i = start; i < end; i++) {
			if (c.charCodeAt(i) !== 45) return false; // -
		}
		dashCells++;
	}
	return dashCells > 0;
}

function isIndentedContinuation(line: string): boolean {
	if (line.length === 0) return false;
	return line.charCodeAt(0) === 9 || countLeadingSpaces(line) >= 2;
}

function sliceTrimmedBlock(text: string, start: number, end: number): string {
	let e = end;
	while (e > start && (text.charCodeAt(e - 1) === 10 || text.charCodeAt(e - 1) === 13)) {
		e--;
	}
	return text.slice(start, e);
}

/**
 * Stateful O(N) block splitter for incremental streaming Markdown.
 * Tracks fenced code blocks (including indented fences inside list items), GFM tables, lists
 * (tight and loose), ATX/setext headings, blockquotes, thematic breaks, and paragraphs so that
 * completed blocks `[0..k-2]` stay referentially frozen while only the tail block `[k-1]` reparses.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
	if (text.length === 0) return [];
	const lines = scanLines(text);
	const blocks: MarkdownBlock[] = [];

	let activeFence: FenceInfo | null = null;
	let listNestedFence: FenceInfo | null = null;
	let currentKind: MarkdownBlockKind | null = null;
	let currentStart = 0;
	let currentEnd = 0;
	let lastLineStart = 0;
	let lastLineContent = "";

	const flush = (closed: boolean) => {
		if (currentKind === null) return;
		const raw = sliceTrimmedBlock(text, currentStart, currentEnd);
		if (raw.length > 0) {
			blocks.push({
				kind: currentKind,
				raw,
				startOffset: currentStart,
				endOffset: currentEnd,
				closed,
			});
		}
		currentKind = null;
		listNestedFence = null;
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const content = line.content;

		// 1. Inside a top-level fenced code block: consume until matching closing fence or EOF.
		if (activeFence !== null) {
			currentEnd = line.end;
			if (isFenceClose(content, activeFence)) {
				flush(true);
				activeFence = null;
			}
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 2. Inside a nested fenced code block inside a list item: keep within the list block.
		if (currentKind === "list" && listNestedFence !== null) {
			currentEnd = line.end;
			if (isFenceClose(content, listNestedFence, 16)) {
				listNestedFence = null;
			}
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 3. Blank lines terminate most blocks, except loose lists followed by list items / indented continuations.
		if (isBlankLine(content)) {
			if (currentKind === "list") {
				let nextIdx = i + 1;
				while (nextIdx < lines.length && isBlankLine(lines[nextIdx]!.content)) nextIdx++;
				if (nextIdx >= lines.length) {
					// EOF after trailing blank line while streaming: keep list open as the tail block.
					currentEnd = line.end;
				} else {
					const nextLine = lines[nextIdx]!.content;
					if (isListItemLine(nextLine, true) || isIndentedContinuation(nextLine)) {
						currentEnd = line.end;
					} else {
						flush(true);
					}
				}
			} else if (currentKind !== null) {
				flush(true);
			}
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 4. Indented fence opening inside an active list stays part of the list block.
		if (currentKind === "list" && isIndentedContinuation(content)) {
			const nested = matchFenceOpen(content, 16);
			if (nested) {
				listNestedFence = nested;
				currentEnd = line.end;
				lastLineStart = line.start;
				lastLineContent = content;
				continue;
			}
		}

		// 5. Top-level fenced code block opening.
		const openedFence = matchFenceOpen(content);
		if (openedFence) {
			flush(true);
			activeFence = openedFence;
			currentKind = "fence";
			currentStart = line.start;
			currentEnd = line.end;
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 6. ATX heading is always its own single-line block.
		if (isAtxHeading(content)) {
			flush(true);
			blocks.push({
				kind: "heading",
				raw: content,
				startOffset: line.start,
				endOffset: line.end,
				closed: line.hasNewline,
			});
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 7. Setext heading underline promotes preceding paragraph into a heading block.
		if (currentKind === "paragraph" && isSetextUnderline(content)) {
			currentKind = "heading";
			currentEnd = line.end;
			flush(line.hasNewline);
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 8. GFM table delimiter upgrades the preceding pipe-containing line to a table block.
		if (currentKind === "paragraph" && isTableDelimiterLine(content) && lastLineContent.includes("|")) {
			if (lastLineStart > currentStart) {
				const prefixRaw = sliceTrimmedBlock(text, currentStart, lastLineStart);
				if (prefixRaw.length > 0) {
					blocks.push({
						kind: "paragraph",
						raw: prefixRaw,
						startOffset: currentStart,
						endOffset: lastLineStart,
						closed: true,
					});
				}
				currentStart = lastLineStart;
			}
			currentKind = "table";
			currentEnd = line.end;
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 9. Thematic break (checked after setext heading underline).
		if (isThematicBreak(content)) {
			flush(true);
			blocks.push({
				kind: "thematic_break",
				raw: content,
				startOffset: line.start,
				endOffset: line.end,
				closed: line.hasNewline,
			});
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 10. Blockquote line.
		if (isBlockquoteLine(content)) {
			if (currentKind === "blockquote") {
				currentEnd = line.end;
			} else {
				flush(true);
				currentKind = "blockquote";
				currentStart = line.start;
				currentEnd = line.end;
			}
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 11. List item line.
		if (isListItemLine(content, currentKind === "list")) {
			if (currentKind === "list") {
				currentEnd = line.end;
			} else {
				flush(true);
				currentKind = "list";
				currentStart = line.start;
				currentEnd = line.end;
			}
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 12. Active GFM table row continuation vs termination.
		if (currentKind === "table") {
			if (content.includes("|")) {
				currentEnd = line.end;
				lastLineStart = line.start;
				lastLineContent = content;
				continue;
			}
			flush(true);
		}

		// 13. Indented or lazy continuation inside an active list or blockquote.
		if (currentKind === "list" || currentKind === "blockquote") {
			currentEnd = line.end;
			lastLineStart = line.start;
			lastLineContent = content;
			continue;
		}

		// 14. Ordinary paragraph line.
		if (currentKind === "paragraph") {
			currentEnd = line.end;
		} else {
			currentKind = "paragraph";
			currentStart = line.start;
			currentEnd = line.end;
		}
		lastLineStart = line.start;
		lastLineContent = content;
	}

	flush(false);
	return blocks;
}

export interface SmoothStreamOptions {
	/** True while tokens are actively streaming in; false triggers fast drain (`<= 80ms`) or immediate settle. */
	streaming?: boolean;
	/** Optional override for reduced-motion detection (primarily for tests). */
	reducedMotion?: boolean;
}

const FAST_BACKLOG_THRESHOLD = 120;
const FAST_BACKLOG_RATE = 0.3;
const STEADY_RATE = 0.16;
const MAX_VISUAL_LAG_MS = 120;
const FAST_DRAIN_MS = 80;
const FRAME_UNIT_MS = 16.6667;
const WORD_SNAP_LIMIT = 8;

function isWordBoundaryChar(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13 || code === 44 || code === 46 || code === 59 || code === 58;
}

/** Avoids splitting UTF-16 surrogate pairs and snaps short distances to word/whitespace boundaries. */
function alignRevealIndex(text: string, minIndex: number, candidate: number): number {
	const len = text.length;
	let next = Math.max(minIndex, Math.min(len, candidate));
	if (next >= len) return len;

	// Never split a UTF-16 surrogate pair.
	const prevCode = text.charCodeAt(next - 1);
	if (prevCode >= 0xd800 && prevCode <= 0xdbff && next < len) {
		next++;
	}
	if (next >= len) return len;

	// If already right after whitespace/punctuation, stop cleanly.
	if (isWordBoundaryChar(text.charCodeAt(next - 1))) return next;

	// Look ahead a few characters for a clean word/newline boundary so words do not tear mid-syllable.
	const limit = Math.min(len, next + WORD_SNAP_LIMIT);
	for (let i = next; i < limit; i++) {
		if (isWordBoundaryChar(text.charCodeAt(i))) {
			return i + 1;
		}
	}
	return next;
}

function readReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readDocumentHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

interface SmoothRevealState {
	readonly len: number;
	readonly sample: string;
}

function prefixSample(text: string, len: number): string {
	return text.slice(0, Math.min(len, 64));
}

/**
 * Decouples bursty 100-300ms relay chunks from visual cadence via an adaptive rAF cursor.
 * - Steady rate `0.16`, catching up at `0.30` when backlog > 120 chars, bounded to `< 120ms` visual lag.
 * - Fast-drains any remaining backlog in `<= 80ms` when `streaming` transitions to `false`.
 * - Bypassed with 0ms lag under `prefers-reduced-motion: reduce`, hidden tabs, or non-rAF environments.
 * - 100% React Compiler compliant (zero render-time ref reads/writes).
 */
export function useSmoothStreamText(targetText: string, options: SmoothStreamOptions = {}): string {
	const streaming = options.streaming ?? false;
	const [systemReducedMotion, setSystemReducedMotion] = useState<boolean>(readReducedMotion);
	const [tabHidden, setTabHidden] = useState<boolean>(readDocumentHidden);
	const reducedMotion = options.reducedMotion ?? systemReducedMotion;
	const bypass = reducedMotion || tabHidden || typeof requestAnimationFrame !== "function";

	const [revealed, setRevealed] = useState<SmoothRevealState>(() => ({
		len: targetText.length,
		sample: prefixSample(targetText, targetText.length),
	}));

	const targetRef = useRef(targetText);
	const streamingRef = useRef(streaming);
	const cursorRef = useRef(targetText.length);
	const rafRef = useRef<number | null>(null);
	const lastTimeRef = useRef<number | null>(null);
	const drainStartRef = useRef<number | null>(null);

	useEffect(() => {
		if (options.reducedMotion !== undefined) return;
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
		const onChange = () => setSystemReducedMotion(mq.matches);
		mq.addEventListener?.("change", onChange);
		return () => mq.removeEventListener?.("change", onChange);
	}, [options.reducedMotion]);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const onVisibility = () => setTabHidden(document.visibilityState === "hidden");
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, []);

	useEffect(() => {
		const prevTarget = targetRef.current;
		targetRef.current = targetText;
		streamingRef.current = streaming;

		const stopLoop = () => {
			if (rafRef.current !== null) {
				if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafRef.current);
				rafRef.current = null;
			}
			lastTimeRef.current = null;
			drainStartRef.current = null;
		};

		if (bypass) {
			stopLoop();
			cursorRef.current = targetText.length;
			setRevealed((cur) =>
				cur.len === targetText.length && cur.sample === prefixSample(targetText, targetText.length)
					? cur
					: { len: targetText.length, sample: prefixSample(targetText, targetText.length) },
			);
			return;
		}

		// Non-monotonic replacement (e.g. switched message or shorter reset): snap immediately.
		const prevPrefix = prevTarget.slice(0, Math.min(cursorRef.current, prevTarget.length));
		if (cursorRef.current > targetText.length || (prevPrefix.length > 0 && !targetText.startsWith(prevPrefix))) {
			stopLoop();
			cursorRef.current = targetText.length;
			setRevealed({ len: targetText.length, sample: prefixSample(targetText, targetText.length) });
			return;
		}

		if (cursorRef.current >= targetText.length) {
			stopLoop();
			return;
		}

		if (!streaming && drainStartRef.current === null) {
			drainStartRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
		} else if (streaming) {
			drainStartRef.current = null;
		}

		if (rafRef.current !== null) return;

		const tick = (timestamp: number) => {
			rafRef.current = null;
			const target = targetRef.current;
			const isLive = streamingRef.current;
			const cursor = cursorRef.current;
			const backlog = target.length - cursor;

			if (backlog <= 0) {
				lastTimeRef.current = 0;
				drainStartRef.current = null;
				return;
			}

			const now = Number.isFinite(timestamp) ? timestamp : typeof performance !== "undefined" ? performance.now() : Date.now();
			const dtMs = lastTimeRef.current !== null ? Math.min(50, Math.max(4, now - lastTimeRef.current)) : FRAME_UNIT_MS;
			lastTimeRef.current = now;

			let nextIndex: number;
			if (!isLive) {
				const started = drainStartRef.current ?? now;
				drainStartRef.current = started;
				const elapsed = now - started;
				if (elapsed >= FAST_DRAIN_MS) {
					nextIndex = target.length;
				} else {
					const remaining = Math.max(1, FAST_DRAIN_MS - elapsed);
					const step = Math.max(Math.ceil((backlog * dtMs) / remaining), Math.ceil(backlog * 0.45));
					nextIndex = alignRevealIndex(target, cursor + 1, cursor + step);
				}
			} else {
				const frames = dtMs / FRAME_UNIT_MS;
				const rate = backlog > FAST_BACKLOG_THRESHOLD ? FAST_BACKLOG_RATE : STEADY_RATE;
				const fraction = 1 - (1 - rate) ** frames;
				const lagCapStep = Math.ceil((backlog * dtMs) / MAX_VISUAL_LAG_MS);
				const rawStep = Math.max(2, Math.ceil(backlog * fraction), lagCapStep);
				nextIndex = alignRevealIndex(target, cursor + 1, cursor + rawStep);
			}

			cursorRef.current = nextIndex;
			setRevealed({ len: nextIndex, sample: prefixSample(target, nextIndex) });

			if (nextIndex < target.length) {
				rafRef.current = requestAnimationFrame(tick);
			} else {
				lastTimeRef.current = 0;
				drainStartRef.current = null;
			}
		};

		rafRef.current = requestAnimationFrame(tick);
	}, [bypass, streaming, targetText]);

	useEffect(() => {
		return () => {
			if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
				cancelAnimationFrame(rafRef.current);
				rafRef.current = null;
			}
		};
	}, []);

	if (bypass) return targetText;
	const monotonic = revealed.len <= targetText.length && (revealed.len === 0 || targetText.startsWith(revealed.sample));
	return monotonic ? targetText.slice(0, revealed.len) : targetText;
}

export interface FrozenMarkdownBlockProps {
	source: string;
	highlightMentions?: boolean;
	streaming?: boolean;
}

/**
 * Memoized single Markdown block. Once frozen (`blocks[0..k-2]`), `source` is immutable and
 * `streaming` is always `false`, resulting in 0 re-parses and 0 DOM churn while the tail grows.
 */
export const FrozenMarkdownBlock = memo(function FrozenMarkdownBlock({
	source,
	highlightMentions = false,
	streaming = false,
}: FrozenMarkdownBlockProps) {
	return (
		<ReactMarkdown
			remarkPlugins={REMARK_PLUGINS}
			rehypePlugins={highlightMentions ? REHYPE_MENTIONS : undefined}
			urlTransform={markdownUrlTransform}
			components={streaming ? streamingMarkdownComponents : markdownComponents}
		>
			{source}
		</ReactMarkdown>
	);
});

export interface StreamingMarkdownProps {
	text: string;
	streaming?: boolean;
	className?: string;
	highlightMentions?: boolean;
	showCursor?: boolean;
	/** Optional override for reduced-motion smoothing behavior. */
	reducedMotion?: boolean;
}

/**
 * Incremental block-memoized Markdown renderer with adaptive rAF stream pacing.
 * Completed blocks `[0..k-2]` render via `FrozenMarkdownBlock` with 0 re-parses; only the active
 * tail block `[k-1]` updates per frame, keeping identical element keys across stream -> settled handoff.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
	text,
	streaming = false,
	className,
	highlightMentions = false,
	showCursor = false,
	reducedMotion,
}: StreamingMarkdownProps) {
	const displayedText = useSmoothStreamText(text, {
		streaming,
		...(reducedMotion !== undefined ? { reducedMotion } : {}),
	});
	const blocks = useMemo(() => splitMarkdownBlocks(displayedText), [displayedText]);
	const lastIdx = blocks.length - 1;

	return (
		<div className={cx("prose-pika", className)} data-streaming-markdown={streaming ? "live" : "settled"}>
			{blocks.map((block, idx) => (
				<FrozenMarkdownBlock
					key={idx}
					source={block.raw}
					highlightMentions={highlightMentions}
					streaming={streaming && idx === lastIdx}
				/>
			))}
			{showCursor && streaming && (
				<span
					className="pika-stream-cursor ml-0.5 inline-block h-[1em] w-[1.5px] align-text-bottom bg-ink/70"
					aria-hidden="true"
					data-stream-cursor=""
				/>
			)}
		</div>
	);
});
