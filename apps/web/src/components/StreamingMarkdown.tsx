import type { RootContent } from "mdast";
import { memo, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { useCopyFeedback } from "../lib/clipboard";
import { normalizeLanguage } from "../lib/highlight";
import { parseInlineFileRef } from "./FileTypeIcon";
import { Icon } from "./icons";
import {
	LINK_REMARK_PLUGINS,
	Markdown,
	markdownComponents,
	markdownUrlTransform,
	REHYPE_MENTIONS,
	REMARK_PLUGINS,
	streamingMarkdownComponents,
} from "./Markdown";
import { LiveLinksEnabledContext, LiveStreamingContext } from "../rich/LiveLinks";
import { cn, IconButton } from "./ui";

export type MarkdownBlockKind = "fence" | "table" | "list" | "heading" | "blockquote" | "thematic_break" | "paragraph";

export interface MarkdownBlock {
	readonly kind: MarkdownBlockKind;
	readonly raw: string;
	readonly startOffset: number;
	readonly endOffset: number;
	readonly closed: boolean;
}

const markdownBlockParser = unified().use(remarkParse).use(remarkGfm).freeze();
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const FENCE_PARTIAL_CLOSE_RE = /^ {0,3}(`+|~+)[ \t]*$/;
const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/;

function parseFenceOpening(raw: string): { char: "`" | "~"; length: number } | null {
	const match = FENCE_OPEN_RE.exec(raw);
	if (!match) return null;
	const marker = match[1]!;
	// CommonMark §4.5: info string of a backtick fence cannot contain backticks.
	if (marker[0] === "`" && match[2]!.includes("`")) return null;
	return { char: marker[0] as "`" | "~", length: marker.length };
}

function isFenceClosed(raw: string): boolean {
	if (raw.indexOf("\n") === -1) return false;
	const fence = parseFenceOpening(raw);
	if (!fence) return false;
	const lastLine = raw.slice(raw.lastIndexOf("\n") + 1).replace(/\r$/, "");
	const closeMatch = FENCE_CLOSE_RE.exec(lastLine);
	return closeMatch !== null && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.length;
}

function classifyBlockKind(node: RootContent, raw: string): MarkdownBlockKind {
	switch (node.type) {
		case "code":
			return parseFenceOpening(raw) ? "fence" : "paragraph";
		case "table":
			return "table";
		case "list":
			return "list";
		case "heading":
			return "heading";
		case "blockquote":
			return "blockquote";
		case "thematicBreak":
			return "thematic_break";
		default:
			return "paragraph";
	}
}

function parseMarkdownBlocks(text: string, baseOffset: number): MarkdownBlock[] {
	const children = markdownBlockParser.parse(text).children;
	const blocks: MarkdownBlock[] = [];
	let prevEnd = 0;

	for (let i = 0; i < children.length; i++) {
		const node = children[i]!;
		const pos = node.position;
		if (pos?.start.offset === undefined || pos.end.offset === undefined) continue;

		// Preserve leading horizontal indentation on the block's first line so sub-blocks (e.g. indented lists/fences)
		// keep identical relative indentation when rendered standalone in FrozenMarkdownBlock.
		let start = pos.start.offset;
		while (start > prevEnd && (text.charCodeAt(start - 1) === 32 || text.charCodeAt(start - 1) === 9)) {
			start--;
		}

		let end = pos.end.offset;
		while (end > start && (text.charCodeAt(end - 1) === 10 || text.charCodeAt(end - 1) === 13)) {
			end--;
		}

		const raw = text.slice(start, end);
		if (raw.length === 0) continue;

		const kind = classifyBlockKind(node, raw);
		let closed: boolean;
		if (i < children.length - 1) {
			closed = true;
		} else if (kind === "fence") {
			closed = isFenceClosed(raw);
		} else if (kind === "heading" || kind === "thematic_break") {
			closed = text.indexOf("\n", end) !== -1;
		} else if (kind === "list") {
			closed = false;
		} else {
			closed = BLANK_LINE_RE.test(text.slice(end));
		}

		blocks.push({
			kind,
			raw,
			startOffset: baseOffset + start,
			endOffset: baseOffset + end,
			closed,
		});
		prevEnd = pos.end.offset;
	}

	return blocks;
}

interface SplitCacheEntry {
	readonly text: string;
	readonly blocks: readonly MarkdownBlock[];
}

const SPLIT_CACHE_MAX = 4;
const splitCache: SplitCacheEntry[] = [];

const LIST_PREFIX_CANDIDATE_RE = /^(?:\d{1,9}[.)]?|[-*+])$/;
const LARGE_OPEN_FENCE_CHARS = 4_096;

function isPotentialListMarkerPrefix(raw: string): boolean {
	return !raw.includes("\n") && LIST_PREFIX_CANDIDATE_RE.test(raw);
}

/**
 * Returns the largest prefix length `k` of `blocks` whose boundaries cannot be retroactively altered
 * by appending arbitrary text after `text`:
 * - Closed headings, thematic breaks, and closed fences are permanently finalized as soon as a
 *   subsequent block starts (even without an intervening blank line, e.g. `## Heading\n- item`).
 * - Lists followed by a blank line and a non-indented non-list block that cannot grow into a list
 *   marker (`3.` / `- `) are permanently finalized.
 * - Any other non-list block separated from the following block by a blank line is permanently finalized.
 */
function findSafeFreezeCount(text: string, blocks: readonly MarkdownBlock[]): number {
	for (let i = blocks.length - 1; i >= 1; i--) {
		const prev = blocks[i - 1]!;
		const curr = blocks[i]!;
		if (prev.kind === "heading" || prev.kind === "thematic_break" || (prev.kind === "fence" && prev.closed)) {
			return i;
		}
		if (!BLANK_LINE_RE.test(text.slice(prev.endOffset, curr.startOffset))) {
			continue;
		}
		if (prev.kind === "list") {
			const firstCode = curr.raw.charCodeAt(0);
			const indented = firstCode === 32 || firstCode === 9;
			if (!indented && curr.kind !== "list" && !isPotentialListMarkerPrefix(curr.raw)) {
				return i;
			}
			continue;
		}
		return i;
	}
	return 0;
}

/** Checks whether the newly appended suffix after an open fence contains a matching closing fence line. */
function appendedDeltaClosesFence(prevText: string, nextText: string, openFence: { char: "`" | "~"; length: number }): boolean {
	// Start scanning from the start of the line that `prevText` ended on.
	const lineStart = prevText.lastIndexOf("\n") + 1;
	const region = nextText.slice(lineStart);
	let pos = 0;
	while (pos <= region.length) {
		const nl = region.indexOf("\n", pos);
		const line = (nl === -1 ? region.slice(pos) : region.slice(pos, nl)).replace(/\r$/, "");
		const closeMatch = FENCE_CLOSE_RE.exec(line);
		if (closeMatch && closeMatch[1]![0] === openFence.char && closeMatch[1]!.length >= openFence.length) {
			return true;
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	return false;
}

/**
 * AST-backed CommonMark + GFM block splitter for incremental streaming Markdown.
 * Uses `unified` + `remark-parse` + `remark-gfm` so block boundaries match `ReactMarkdown` 1:1 while
 * incrementally reusing frozen prefix blocks `[0..k-2]` across monotonic streaming appends.
 */
export function splitMarkdownBlocks(text: string): MarkdownBlock[] {
	if (text.length === 0) return [];

	let prefixIdx = -1;
	let prefixLen = 0;
	for (let i = 0; i < splitCache.length; i++) {
		const entry = splitCache[i]!;
		if (entry.text === text) {
			return entry.blocks.slice();
		}
		if (entry.text.length > prefixLen && entry.text.length < text.length && text.startsWith(entry.text)) {
			prefixIdx = i;
			prefixLen = entry.text.length;
		}
	}

	let blocks: MarkdownBlock[];
	if (prefixIdx !== -1) {
		const cached = splitCache[prefixIdx]!;
		const lastCached = cached.blocks[cached.blocks.length - 1];
		// Fast O(delta) path when appending inside an already-open fenced code block that stays unclosed.
		const openFence =
			lastCached && lastCached.kind === "fence" && !lastCached.closed && cached.text.includes("\n", lastCached.startOffset)
				? parseFenceOpening(lastCached.raw)
				: null;
		if (openFence && !appendedDeltaClosesFence(cached.text, text, openFence)) {
			let end = text.length;
			while (end > lastCached!.startOffset && (text.charCodeAt(end - 1) === 10 || text.charCodeAt(end - 1) === 13)) {
				end--;
			}
			const updatedTail: MarkdownBlock = {
				kind: "fence",
				raw: text.slice(lastCached!.startOffset, end),
				startOffset: lastCached!.startOffset,
				endOffset: end,
				closed: false,
			};
			blocks = [...cached.blocks.slice(0, -1), updatedTail];
		} else {
			const freezeCount = findSafeFreezeCount(cached.text, cached.blocks);
			if (freezeCount > 0) {
				const tailStart = cached.blocks[freezeCount]!.startOffset;
				blocks = [...cached.blocks.slice(0, freezeCount), ...parseMarkdownBlocks(text.slice(tailStart), tailStart)];
			} else {
				blocks = parseMarkdownBlocks(text, 0);
			}
		}
		splitCache.splice(prefixIdx, 1);
	} else {
		blocks = parseMarkdownBlocks(text, 0);
	}

	splitCache.unshift({ text, blocks });
	if (splitCache.length > SPLIT_CACHE_MAX) splitCache.length = SPLIT_CACHE_MAX;
	return blocks.slice();
}

export interface SmoothStreamOptions {
	/** True while tokens are actively streaming in; false triggers fast drain (`<= 80ms`) or immediate settle. */
	streaming?: boolean;
	/** Optional override for reduced-motion detection (primarily for tests). */
	reducedMotion?: boolean;
}

const FAST_BACKLOG_THRESHOLD = 160;
const STEADY_DRAIN_MS = 145;
const FAST_DRAIN_TARGET_MS = 85;
const MAX_VISUAL_LAG_MS = 150;
const FAST_DRAIN_MS = 80;
const FRAME_UNIT_MS = 16.6667;
const MIN_CHARS_PER_MS = 0.035;
const WORD_SNAP_LIMIT = 8;
const MAX_INVISIBLE_LINK_URL_SKIP = 320;

function isWhitespaceCode(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 13;
}

function isWordBoundaryChar(code: number): boolean {
	return isWhitespaceCode(code) || code === 44 || code === 46 || code === 59 || code === 58 || code === 33 || code === 63;
}

/** CJK ideographs, kana, hangul, and full-width CJK punctuation act as natural reveal boundaries. */
function isCjkOrFullWidthBoundary(code: number): boolean {
	return (
		(code >= 0x3000 && code <= 0x303f) || // CJK symbols & punctuation
		(code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
		(code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
		(code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
		(code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
		(code >= 0xff00 && code <= 0xff60) // Full-width ASCII & punctuation
	);
}

/**
 * If `index` lands inside a complete Markdown link URL `](url)` already present in `text`,
 * jumps straight past the closing `)` so invisible URL characters (e.g. long `file://` paths)
 * never stall the visible typing cadence.
 */
function skipCompleteMarkdownLinkUrl(text: string, index: number): number {
	const len = text.length;
	if (index <= 2 || index >= len) return index;

	// Scan backward on the same line for `](` without hitting `)` or `\n` first.
	const backFloor = Math.max(0, index - MAX_INVISIBLE_LINK_URL_SKIP);
	let openParen = -1;
	for (let i = index - 1; i >= backFloor; i--) {
		const ch = text.charCodeAt(i);
		if (ch === 10 || ch === 13 || ch === 41) break; // \n, \r, )
		if (ch === 40 && i > 0 && text.charCodeAt(i - 1) === 93) {
			// Found `](`
			openParen = i;
			break;
		}
	}
	if (openParen === -1) return index;

	// Scan forward on the same line for matching `)`.
	const fwdCeil = Math.min(len, openParen + MAX_INVISIBLE_LINK_URL_SKIP);
	let depth = 1;
	for (let i = openParen + 1; i < fwdCeil; i++) {
		const ch = text.charCodeAt(i);
		if (ch === 10 || ch === 13) return index;
		if (ch === 40) depth++;
		else if (ch === 41) {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return index;
}

/**
 * Aligns a candidate reveal index so streaming never tears UTF-16 surrogates, Markdown paired
 * delimiters (`**`, `~~`), invisible `](url)` spans, or mid-syllable Latin words, while letting
 * CJK text glide naturally character-by-character.
 */
export function alignRevealIndex(text: string, minIndex: number, candidate: number): number {
	const len = text.length;
	let next = Math.max(minIndex, Math.min(len, candidate));
	if (next >= len) return len;

	// Never split a UTF-16 surrogate pair.
	const prevCode = text.charCodeAt(next - 1);
	if (prevCode >= 0xd800 && prevCode <= 0xdbff && next < len) {
		next++;
	}
	if (next >= len) return len;

	// Skip complete invisible Markdown link URLs `](...)` in zero frames.
	const afterLink = skipCompleteMarkdownLinkUrl(text, next);
	if (afterLink !== next) return afterLink;

	// Never stop mid-pair on `**` or `~~`, or right after a backslash escape.
	const lastCode = text.charCodeAt(next - 1);
	const currCode = text.charCodeAt(next);
	if ((lastCode === 42 && currCode === 42) || (lastCode === 126 && currCode === 126) || lastCode === 92) {
		next++;
		if (next >= len) return len;
	}

	const settledPrev = text.charCodeAt(next - 1);
	if (isWordBoundaryChar(settledPrev) || isCjkOrFullWidthBoundary(settledPrev)) {
		return next;
	}
	if (isCjkOrFullWidthBoundary(text.charCodeAt(next))) {
		return next;
	}

	// Look ahead a few characters for a clean Latin word/newline/CJK boundary so words do not tear mid-syllable.
	const limit = Math.min(len, next + WORD_SNAP_LIMIT);
	for (let i = next; i < limit; i++) {
		const code = text.charCodeAt(i);
		if (isWordBoundaryChar(code)) {
			return i + 1;
		}
		if (isCjkOrFullWidthBoundary(code)) {
			return i;
		}
	}
	return next;
}

interface InlineMarker {
	readonly marker: "**" | "~~" | "*";
	readonly start: number;
	readonly contentStart: number;
}

function isAsciiWordCode(code: number): boolean {
	return (
		(code >= 48 && code <= 57) || // 0-9
		(code >= 65 && code <= 90) || // A-Z
		(code >= 97 && code <= 122) || // a-z
		code === 95 // _
	);
}

function countTableDelimiterColumns(line: string): number {
	const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	if (!inner || !line.includes("|")) return 0;
	const cells = inner.split("|");
	return cells.every((cell) => /^:?-+:?$/.test(cell.trim())) ? cells.length : 0;
}

function countPipeColumns(headerLine: string): number {
	const trimmed = headerLine.trim();
	if (!trimmed.startsWith("|")) return 0;
	const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
	if (!inner.includes("|")) return 0;
	const cells = inner.split("|");
	return cells.length >= 2 && cells.some((cell) => cell.trim().length > 0) ? cells.length : 0;
}

/**
 * Heals incomplete Markdown syntax in the single active tail block while streaming so raw tokens
 * (`**`, `` ` ``, `[file](file:///...`, partial tables, partial fence openings/closings) never
 * flash and snap layout backward. Never mutates completed blocks (`[0..k-2]`).
 */
export function healStreamingMarkdownTail(raw: string, kind: MarkdownBlockKind): string {
	if (raw.length === 0) return raw;

	// 1. Unclosed fenced code block: stabilize opening header line and strip partial closing fence ticks.
	if (kind === "fence") {
		const fence = parseFenceOpening(raw);
		if (!fence) return raw;
		const firstNl = raw.indexOf("\n");
		if (firstNl === -1) {
			// Opening fence info line only (e.g. "```ts"): add newline so CodeBlock frame appears immediately.
			return `${raw}\n`;
		}
		const lastNl = raw.lastIndexOf("\n");
		const partialClose = FENCE_PARTIAL_CLOSE_RE.exec(raw.slice(lastNl + 1).replace(/\r$/, ""));
		if (partialClose && partialClose[1]![0] === fence.char && partialClose[1]!.length < fence.length) {
			return raw.slice(0, lastNl).replace(/\r$/, "");
		}
		return raw;
	}

	let text = raw;

	// 2. Partial GFM table delimiter line right under a pipe-framed header row.
	if (kind === "paragraph" || kind === "table") {
		const lastNl = text.lastIndexOf("\n");
		if (lastNl !== -1) {
			const tailLine = text.slice(lastNl + 1);
			const prevNl = text.lastIndexOf("\n", lastNl - 1);
			const prevLine = text.slice(prevNl + 1, lastNl);
			const headerCols = countPipeColumns(prevLine);
			if (
				headerCols >= 2 &&
				tailLine.trim().length > 0 &&
				/^\s*\|[\s|:-]*$/.test(tailLine) &&
				countTableDelimiterColumns(tailLine) !== headerCols
			) {
				const syntheticDelim = `| ${Array.from({ length: headerCols }, () => "---").join(" | ")} |`;
				return `${text.slice(0, lastNl + 1)}${syntheticDelim}`;
			}
		}
	}

	// 3. Partial opening fence ticks alone on the final line (e.g. "\n``" right before "```").
	const lastNewline = text.lastIndexOf("\n");
	const trailingLine = lastNewline === -1 ? text : text.slice(lastNewline + 1);
	if (/^\s{0,3}(?:`{1,2}|~{1,2})$/.test(trailingLine)) {
		text = lastNewline === -1 ? "" : text.slice(0, lastNewline);
		if (text.length === 0) return "";
	}

	// 4. Single-pass inline scanner for code spans, incomplete links/images, and bold/italic/strike.
	const len = text.length;
	let i = 0;
	let openCodeTicks = 0;
	let openCodeStart = -1;
	let openCodeContentStart = -1;
	const stack: InlineMarker[] = [];
	let pendingLinkPatch: { replaceFrom: number; replacement: string } | null = null;
	let atLineStart = true;

	while (i < len) {
		const ch = text[i]!;

		if (ch === "\n") {
			atLineStart = true;
			i++;
			continue;
		}
		if (atLineStart && (ch === " " || ch === "\t")) {
			i++;
			continue;
		}
		const wasAtLineStart = atLineStart;
		atLineStart = false;

		// Backtick code spans take precedence over all other inline syntax.
		if (ch === "`") {
			let runEnd = i;
			while (runEnd < len && text[runEnd] === "`") runEnd++;
			const runLen = runEnd - i;
			if (openCodeTicks === 0) {
				openCodeTicks = runLen;
				openCodeStart = i;
				openCodeContentStart = runEnd;
			} else if (runLen === openCodeTicks) {
				openCodeTicks = 0;
				openCodeStart = -1;
				openCodeContentStart = -1;
			}
			i = runEnd;
			continue;
		}

		if (openCodeTicks > 0) {
			i++;
			continue;
		}

		// Skip escaped characters.
		if (ch === "\\" && i + 1 < len) {
			i += 2;
			continue;
		}

		// Markdown link or image: `[label](url)` or `![alt](url)`.
		if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
			const isImage = ch === "!";
			const openBracket = isImage ? i + 1 : i;
			let closeBracket = -1;
			let scan = openBracket + 1;
			while (scan < len) {
				const c = text[scan]!;
				if (c === "\n" || c === "[") break;
				if (c === "\\" && scan + 1 < len) {
					scan += 2;
					continue;
				}
				if (c === "]") {
					closeBracket = scan;
					break;
				}
				scan++;
			}

			if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
				const urlStart = closeBracket + 2;
				let depth = 1;
				let closeParen = -1;
				for (let p = urlStart; p < len; p++) {
					const pc = text[p]!;
					if (pc === "\n") break;
					if (pc === "\\" && p + 1 < len) {
						p++;
						continue;
					}
					if (pc === "(") depth++;
					else if (pc === ")") {
						depth--;
						if (depth === 0) {
							closeParen = p;
							break;
						}
					}
				}
				if (closeParen !== -1) {
					i = closeParen + 1;
					continue;
				}
				// Incomplete link/image reaching EOF on the same line.
				if (text.indexOf("\n", urlStart) === -1) {
					const label = text.slice(openBracket + 1, closeBracket);
					const partialUrl = text.slice(urlStart);
					if (isImage) {
						pendingLinkPatch = { replaceFrom: i, replacement: "" };
					} else if (label.length > 0) {
						const looksLikeFile =
							partialUrl.startsWith("file:") ||
							(partialUrl.length > 0 && "file://".startsWith(partialUrl) && Boolean(parseInlineFileRef(label)));
						const syntheticHref = looksLikeFile ? `pika-streaming-file://${encodeURIComponent(label)}` : "pika-streaming-link://pending";
						pendingLinkPatch = { replaceFrom: i, replacement: `[${label}](${syntheticHref})` };
					}
					break;
				}
			}
			i++;
			continue;
		}

		// Paired `**` (bold) and `~~` (strikethrough).
		if ((ch === "*" && text[i + 1] === "*") || (ch === "~" && text[i + 1] === "~")) {
			const marker: "**" | "~~" = ch === "*" ? "**" : "~~";
			const topIdx = stack.findLastIndex((entry) => entry.marker === marker);
			if (topIdx !== -1) {
				stack.splice(topIdx, 1);
			} else {
				stack.push({ marker, start: i, contentStart: i + 2 });
			}
			i += 2;
			continue;
		}

		// Single `*` italic (ignoring list bullets at line start and arithmetic like `a * b`).
		if (ch === "*") {
			const nextChar = text[i + 1];
			if (wasAtLineStart && (nextChar === undefined || nextChar === " " || nextChar === "\t")) {
				i++;
				continue;
			}
			const prevCode = i > 0 ? text.charCodeAt(i - 1) : 32;
			const nextCode = nextChar !== undefined ? text.charCodeAt(i + 1) : 32;
			const topIdx = stack.findLastIndex((entry) => entry.marker === "*");
			if (topIdx !== -1 && !isWhitespaceCode(prevCode)) {
				stack.splice(topIdx, 1);
			} else if (topIdx === -1 && nextChar !== undefined && !isWhitespaceCode(nextCode) && !isAsciiWordCode(prevCode)) {
				stack.push({ marker: "*", start: i, contentStart: i + 1 });
			}
			i++;
			continue;
		}

		i++;
	}

	let out = pendingLinkPatch ? `${text.slice(0, pendingLinkPatch.replaceFrom)}${pendingLinkPatch.replacement}` : text;

	// Close or strip trailing unclosed inline code span.
	if (openCodeTicks > 0) {
		if (openCodeContentStart >= out.length) {
			out = out.slice(0, openCodeStart);
		} else {
			out += "`".repeat(openCodeTicks);
		}
	}

	// Trim any dangling freshly opened formatting markers with zero content characters after them.
	while (stack.length > 0) {
		const top = stack[stack.length - 1]!;
		if (top.start <= out.length && out.slice(top.contentStart).trim().length === 0) {
			out = out.slice(0, top.start);
			stack.pop();
		} else {
			break;
		}
	}

	// Close remaining open formatting markers in LIFO order before trailing horizontal whitespace
	// (CommonMark §6.2 forbids right-flanking delimiters preceded by spaces).
	if (stack.length > 0) {
		const closing = stack
			.slice()
			.reverse()
			.map((entry) => entry.marker)
			.join("");
		const trailingWs = /[ \t]+$/.exec(out)?.[0] ?? "";
		const core = trailingWs ? out.slice(0, out.length - trailingWs.length) : out;
		out = `${core}${closing}${trailingWs}`;
	}

	return out;
}

function nowMs(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function readReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readDocumentHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

// Single module-level listeners shared across all mounted streaming Markdown blocks.
const reducedMotionListeners = new Set<() => void>();
let reducedMotionMedia: MediaQueryList | null = null;
const onReducedMotionChange = () => {
	for (const listener of [...reducedMotionListeners]) listener();
};

function subscribeReducedMotion(listener: () => void): () => void {
	reducedMotionListeners.add(listener);
	if (reducedMotionMedia === null && typeof window !== "undefined" && typeof window.matchMedia === "function") {
		reducedMotionMedia = window.matchMedia("(prefers-reduced-motion: reduce)");
		reducedMotionMedia.addEventListener?.("change", onReducedMotionChange);
	}
	return () => {
		reducedMotionListeners.delete(listener);
		if (reducedMotionListeners.size === 0 && reducedMotionMedia !== null) {
			reducedMotionMedia.removeEventListener?.("change", onReducedMotionChange);
			reducedMotionMedia = null;
		}
	};
}

const visibilityListeners = new Set<() => void>();
let visibilityListening = false;
const onVisibilityChange = () => {
	for (const listener of [...visibilityListeners]) listener();
};

function subscribeDocumentHidden(listener: () => void): () => void {
	visibilityListeners.add(listener);
	if (!visibilityListening && typeof document !== "undefined") {
		visibilityListening = true;
		document.addEventListener("visibilitychange", onVisibilityChange);
	}
	return () => {
		visibilityListeners.delete(listener);
		if (visibilityListeners.size === 0 && visibilityListening && typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			visibilityListening = false;
		}
	};
}

const NOOP_SUBSCRIBE = () => () => {};
const FALSE_SNAPSHOT = () => false;

function useSystemReducedMotion(disabled: boolean): boolean {
	return useSyncExternalStore(
		disabled ? NOOP_SUBSCRIBE : subscribeReducedMotion,
		disabled ? FALSE_SNAPSHOT : readReducedMotion,
		FALSE_SNAPSHOT,
	);
}

function useDocumentHidden(): boolean {
	return useSyncExternalStore(subscribeDocumentHidden, readDocumentHidden, FALSE_SNAPSHOT);
}

interface SmoothRevealState {
	readonly len: number;
	readonly sample: string;
}

function prefixSample(text: string, len: number): string {
	return text.slice(0, Math.min(len, 64));
}

/**
 * Decouples bursty relay chunks from visual cadence via a velocity-smoothed rAF cursor.
 * - Eases throughput velocity with an asymmetric EMA + sub-character fractional accumulator so
 *   bursty network packets glide steadily instead of jumping frame-1 after pauses.
 * - Snaps cleanly across CJK boundaries, paired Markdown delimiters, and complete invisible URLs.
 * - Fast-drains any remaining backlog in `<= 80ms` when `streaming` transitions to `false`.
 * - Bypassed with 0ms lag under `prefers-reduced-motion: reduce`, hidden tabs, or non-rAF environments.
 * - 100% React Compiler compliant (zero render-time ref reads/writes).
 */
export function useSmoothStreamText(targetText: string, options: SmoothStreamOptions = {}): string {
	const streaming = options.streaming ?? false;
	const systemReducedMotion = useSystemReducedMotion(options.reducedMotion !== undefined);
	const tabHidden = useDocumentHidden();
	const reducedMotion = options.reducedMotion ?? systemReducedMotion;
	const bypass = reducedMotion || tabHidden || typeof requestAnimationFrame !== "function";

	const [revealed, setRevealed] = useState<SmoothRevealState>(() => ({
		len: targetText.length,
		sample: prefixSample(targetText, targetText.length),
	}));

	const targetRef = useRef(targetText);
	const streamingRef = useRef(streaming);
	const cursorRef = useRef(revealed.len);
	const speedRef = useRef(0);
	const carryRef = useRef(0);
	const rafRef = useRef<number | null>(null);
	const lastTimeRef = useRef<number | null>(null);
	const drainStartRef = useRef<number | null>(null);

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
			speedRef.current = 0;
			carryRef.current = 0;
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
			drainStartRef.current = nowMs();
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
				lastTimeRef.current = null;
				drainStartRef.current = null;
				carryRef.current = 0;
				return;
			}

			const now = Number.isFinite(timestamp) ? timestamp : nowMs();
			const dtMs = lastTimeRef.current !== null ? Math.min(50, Math.max(4, now - lastTimeRef.current)) : FRAME_UNIT_MS;
			lastTimeRef.current = now;

			let nextIndex = cursor;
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
				carryRef.current = 0;
			} else {
				const frames = dtMs / FRAME_UNIT_MS;
				const drainWindow = backlog > FAST_BACKLOG_THRESHOLD ? FAST_DRAIN_TARGET_MS : STEADY_DRAIN_MS;
				const desiredSpeed = Math.max(MIN_CHARS_PER_MS, backlog / drainWindow);
				if (speedRef.current <= 0) {
					speedRef.current = Math.max(MIN_CHARS_PER_MS, desiredSpeed * 0.65);
				} else {
					const rate = desiredSpeed > speedRef.current ? 0.24 : 0.12;
					const alpha = 1 - (1 - rate) ** frames;
					speedRef.current += (desiredSpeed - speedRef.current) * alpha;
				}
				const lagCapAdvance = (backlog * dtMs) / MAX_VISUAL_LAG_MS;
				const exactAdvance = Math.max(speedRef.current * dtMs, lagCapAdvance) + carryRef.current;
				const wholeChars = Math.floor(exactAdvance);
				if (wholeChars < 1) {
					carryRef.current = exactAdvance;
					rafRef.current = requestAnimationFrame(tick);
					return;
				}
				const aligned = alignRevealIndex(target, cursor + 1, cursor + wholeChars);
				const consumed = aligned - cursor;
				carryRef.current = consumed > wholeChars ? 0 : exactAdvance - consumed;
				nextIndex = aligned;
			}

			cursorRef.current = nextIndex;
			setRevealed({ len: nextIndex, sample: prefixSample(target, nextIndex) });

			if (nextIndex < target.length) {
				rafRef.current = requestAnimationFrame(tick);
			} else {
				lastTimeRef.current = null;
				drainStartRef.current = null;
				carryRef.current = 0;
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
	const links = useContext(LiveLinksEnabledContext);
	return (
		<ReactMarkdown
			remarkPlugins={links ? LINK_REMARK_PLUGINS : REMARK_PLUGINS}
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

/** Plain-text code frame for large (>4 KB) unclosed streaming fences: skips Remark + highlight.js until the fence closes. */
const StreamingPlainFenceBlock = memo(function StreamingPlainFenceBlock({ raw }: { raw: string }) {
	const { copied, copy } = useCopyFeedback();
	const firstNl = raw.indexOf("\n");
	const infoLine = firstNl === -1 ? raw : raw.slice(0, firstNl);
	const openMatch = FENCE_OPEN_RE.exec(infoLine);
	const rawLang = openMatch?.[2]?.trim().split(/\s+/)[0];
	const lang = normalizeLanguage(rawLang);
	const body = firstNl === -1 ? "" : raw.slice(firstNl + 1);

	return (
		<div
			className="min-w-0 max-w-full overflow-hidden rounded-sm border border-line bg-soft"
			data-code-block=""
			data-streaming-large-fence="true"
		>
			<div className="flex h-7 items-center justify-between border-b border-line px-2.5 text-meta text-muted">
				<span className="mono">{lang || "text"}</span>
				<IconButton
					type="button"
					label="Copy code"
					onClick={() => void copy(body)}
					title={copied ? "Copied" : "Copy code"}
					data-code-copy=""
					className={cn("rounded-xs hover:bg-hover", copied ? "text-green" : "text-subtle hover:text-ink")}
				>
					<Icon name={copied ? "check" : "copy"} size={14} />
				</IconButton>
			</div>
			<pre className="code-block !rounded-none !border-0" style={{ maxHeight: "28rem" }} data-language={lang}>
				<code>{body}</code>
			</pre>
		</div>
	);
});

const LiveStreamingMarkdown = memo(function LiveStreamingMarkdown({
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
	const tailBlock = lastIdx >= 0 ? blocks[lastIdx] : undefined;
	const plainLargeOpenFence = Boolean(
		streaming && tailBlock && tailBlock.kind === "fence" && !tailBlock.closed && tailBlock.raw.length > LARGE_OPEN_FENCE_CHARS,
	);
	const healedTailSource = useMemo(
		() => (streaming && tailBlock ? healStreamingMarkdownTail(tailBlock.raw, tailBlock.kind) : (tailBlock?.raw ?? "")),
		[streaming, tailBlock],
	);
	const showInlineCursor = showCursor && streaming && blocks.length > 0;

	return (
		<div
			className={cn("prose-pika", className)}
			data-streaming-markdown={streaming ? "live" : "settled"}
			data-streaming-cursor={showInlineCursor ? "true" : undefined}
		>
			<LiveStreamingContext.Provider value={streaming}>
				{blocks.map((block, idx) => {
					const isTail = idx === lastIdx;
					if (isTail && plainLargeOpenFence) {
						return <StreamingPlainFenceBlock key={idx} raw={healedTailSource} />;
					}
					return (
						<FrozenMarkdownBlock
							key={idx}
							source={isTail ? healedTailSource : block.raw}
							highlightMentions={highlightMentions}
							streaming={streaming && isTail}
						/>
					);
				})}
			</LiveStreamingContext.Provider>
		</div>
	);
});

/**
 * Incremental block-memoized Markdown renderer with velocity-smoothed rAF pacing and incomplete-syntax healing.
 * Settled messages (`!streaming` from mount) short-circuit directly to `<Markdown>` with zero block splitting,
 * zero smooth-stream hooks, and zero listeners; active streams preserve block DOM identity through completion.
 */
export const StreamingMarkdown = memo(function StreamingMarkdown(props: StreamingMarkdownProps) {
	const [everStreamed, setEverStreamed] = useState(Boolean(props.streaming));
	if (props.streaming && !everStreamed) {
		setEverStreamed(true);
	}
	if (!props.streaming && !everStreamed) {
		return <Markdown text={props.text} className={props.className} highlightMentions={props.highlightMentions} streamingState="settled" />;
	}
	return <LiveStreamingMarkdown {...props} />;
});
