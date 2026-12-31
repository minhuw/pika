import { useVirtualizer } from "@tanstack/react-virtual";
import {
	Component,
	type ComponentProps,
	type CSSProperties,
	type ErrorInfo,
	type ReactNode,
	Suspense,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type DiffLine, diffLines, summarizeDiffLines, unifiedDiff, unifiedDiffFromLines } from "../lib/diff";
import { latePart } from "../lib/onDemand";
import { useAppliedTheme } from "../lib/theme";
import { FileTypeIcon } from "./FileTypeIcon";
import type PierreDiffSurface from "./PierreDiffSurface";
import { cn, Pressable } from "./ui";

/** Without it the plain diff stays, which has all lines. The highlighted one takes its place when the connection is back. */
const LazyPierreDiffSurface = latePart<ComponentProps<typeof PierreDiffSurface> & { plain: ReactNode }>(
	() => import("./PierreDiffSurface").then((module) => module.default),
	{ failure: ({ plain }) => plain },
);

/** Diffs narrower than this (e.g. the 320 px docked Companion card) default to wrapped lines and hide Split. */
export const DIFF_NARROW_WIDTH = 480;
const PROSE_WRAP_EXTENSIONS = new Set(["md", "mdx", "markdown", "txt", "rst", "adoc"]);
const SKIPPED_LINES_RE = /^⋯ (\d+) unchanged line/;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
/** Virtualize plain fallback diffs once they exceed this many rendered rows. */
export const FALLBACK_VIRTUALIZE_THRESHOLD = 200;
const FALLBACK_ROW_HEIGHT = 20;

function shouldDefaultWrap(path: string | undefined): boolean {
	if (!path) return false;
	const clean = path.trim().toLowerCase();
	const dot = clean.lastIndexOf(".");
	if (dot < 0 || dot === clean.length - 1) return false;
	return PROSE_WRAP_EXTENSIONS.has(clean.slice(dot + 1));
}

/** Splits a path into a concise filename and a muted parent directory that keeps the nearest two segments. */
function splitDisplayPath(path: string): { fileName: string; parentDir: string } {
	const clean = path.replace(/\\/g, "/");
	const slash = clean.lastIndexOf("/");
	if (slash < 0) return { fileName: clean || "change", parentDir: "" };
	const fileName = clean.slice(slash + 1) || clean;
	const rawDir = clean.slice(0, slash);
	const segments = rawDir.split("/").filter(Boolean);
	const parentDir = segments.length <= 2 ? rawDir : `…/${segments.slice(-2).join("/")}`;
	return { fileName, parentDir };
}

/**
 * Probes whether the current runtime supports `@pierre/diffs`'s Shadow DOM + constructable stylesheet
 * requirements (true in Chromium/WebKit/Gecko/Electron, false in jsdom test environments).
 */
export function supportsPierreDiffRuntime(): boolean {
	if (typeof window === "undefined" || typeof HTMLElement === "undefined" || typeof customElements === "undefined") return false;
	if (typeof CSSStyleSheet === "undefined" || typeof CSSStyleSheet.prototype.replaceSync !== "function") return false;
	if (typeof ShadowRoot === "undefined" || !("adoptedStyleSheets" in ShadowRoot.prototype)) return false;
	return true;
}

/** Ensures bare unified diff hunks (`@@ -1 +1 @@`) include `---`/`+++` headers so patch parsers detect filename & language. */
export function normalizeUnifiedPatch(rawPatch: string, filePath?: string): string {
	const trimmed = rawPatch.replace(/\r\n/g, "\n");
	if (/^diff --git\s/m.test(trimmed) || (/^---\s+\S/m.test(trimmed) && /^\+\+\+\s+\S/m.test(trimmed))) {
		return trimmed;
	}
	if (/^@@\s+-\d+/m.test(trimmed)) {
		const name = (filePath?.trim() || "file.txt").replace(/^\/+/, "");
		return `--- a/${name}\n+++ b/${name}\n${trimmed}`;
	}
	return trimmed;
}

interface ParsedFallbackLine {
	kind: "context" | "add" | "del" | "hunk";
	text: string;
	oldLabel: string;
	newLabel: string;
}

function parsePatchForFallback(rawPatch: string): ParsedFallbackLine[] {
	const rawLines = rawPatch.replace(/\r\n/g, "\n").split("\n");
	if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
	const out: ParsedFallbackLine[] = [];
	let oldLine = 1;
	let newLine = 1;
	let sawHunk = false;

	for (const line of rawLines) {
		if (line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
			continue;
		}
		const hunk = HUNK_HEADER_RE.exec(line);
		if (hunk) {
			sawHunk = true;
			oldLine = Number.parseInt(hunk[1]!, 10);
			newLine = Number.parseInt(hunk[2]!, 10);
			out.push({ kind: "hunk", text: line, oldLabel: "⋯", newLabel: "⋯" });
			continue;
		}
		if (line.startsWith("+")) {
			out.push({ kind: "add", text: line.slice(1), oldLabel: "", newLabel: String(newLine++) });
		} else if (line.startsWith("-")) {
			out.push({ kind: "del", text: line.slice(1), oldLabel: String(oldLine++), newLabel: "" });
		} else if (line.startsWith(" ")) {
			out.push({ kind: "context", text: line.slice(1), oldLabel: String(oldLine++), newLabel: String(newLine++) });
		} else if (sawHunk && line === "\\ No newline at end of file") {
			out.push({ kind: "hunk", text: line, oldLabel: "", newLabel: "" });
		} else {
			out.push({ kind: "context", text: line, oldLabel: String(oldLine++), newLabel: String(newLine++) });
		}
	}
	return out;
}

function formatDiffLinesForFallback(lines: readonly DiffLine[]): ParsedFallbackLine[] {
	let oldLine = 1;
	let newLine = 1;
	return lines.map((line) => {
		const skipped = line.kind === "context" ? SKIPPED_LINES_RE.exec(line.text) : null;
		if (skipped) {
			const count = Number(skipped[1]);
			oldLine += count;
			newLine += count;
			return { kind: "hunk", text: line.text, oldLabel: "⋯", newLabel: "⋯" };
		}
		if (line.kind === "context") {
			return { kind: "context", text: line.text, oldLabel: String(oldLine++), newLabel: String(newLine++) };
		}
		if (line.kind === "del") {
			return { kind: "del", text: line.text, oldLabel: String(oldLine++), newLabel: "" };
		}
		return { kind: "add", text: line.text, oldLabel: "", newLabel: String(newLine++) };
	});
}

function summarizePatch(rawPatch: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of rawPatch.replace(/\r\n/g, "\n").split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++ ")) added += 1;
		else if (line.startsWith("-") && !line.startsWith("--- ")) removed += 1;
	}
	return { added, removed };
}

/** Computes added / removed line counts from either `before`/`after` contents or a raw unified patch. */
export function computeDiffSummary(opts: { before?: string; after?: string; patch?: string }): { added: number; removed: number } {
	if (opts.before !== undefined && opts.after !== undefined && (opts.before !== "" || opts.after !== "")) {
		if (opts.before === opts.after) return { added: 0, removed: 0 };
		return summarizeDiffLines(diffLines(opts.before, opts.after));
	}
	if (opts.patch) return summarizePatch(opts.patch);
	return { added: 0, removed: 0 };
}

const FALLBACK_STYLE: Record<ParsedFallbackLine["kind"], { sign: string; row: string; gutter: string; code: string }> = {
	add: { sign: "+", row: "bg-green-soft", gutter: "border-green/20 text-green/75", code: "text-green" },
	del: { sign: "-", row: "bg-red-soft", gutter: "border-red/20 text-red/75", code: "text-red" },
	context: { sign: " ", row: "", gutter: "border-line/60 text-subtle", code: "text-ink" },
	hunk: { sign: " ", row: "bg-sidebar/70 py-0.5", gutter: "border-line/60 text-subtle", code: "text-muted italic" },
};

function FallbackDiffRow({ row, wrap }: { row: ParsedFallbackLine; wrap: boolean }) {
	const style = FALLBACK_STYLE[row.kind];
	const lineKind = row.kind === "hunk" ? "context" : row.kind;
	return (
		<div className={cn("flex items-baseline", wrap ? "w-full" : "w-max min-w-full", style.row)}>
			<span aria-hidden="true" className={cn("tnum w-9 shrink-0 border-r px-1.5 text-right text-meta select-none", style.gutter)}>
				{row.oldLabel}
			</span>
			<span aria-hidden="true" className={cn("tnum w-9 shrink-0 border-r px-1.5 text-right text-meta select-none", style.gutter)}>
				{row.newLabel}
			</span>
			<span className={cn("min-w-0 flex-1 px-2.5", style.code)} data-diff-line={lineKind}>
				<span className="mr-2 inline-block w-3 select-none opacity-75">{style.sign}</span>
				{row.text}
			</span>
		</div>
	);
}

function VirtualizedFallbackDiff({
	rows,
	wrap,
	bare,
	maxHeight,
}: {
	rows: readonly ParsedFallbackLine[];
	wrap: boolean;
	bare: boolean;
	maxHeight: string;
}) {
	"use no memo";
	const [scroller, setScroller] = useState<HTMLPreElement | null>(null);
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scroller,
		estimateSize: () => FALLBACK_ROW_HEIGHT,
		overscan: 24,
		useFlushSync: false,
		initialRect: { width: 800, height: 420 },
		observeElementRect: (instance, cb) => {
			const element = instance.scrollElement;
			if (!element) return;
			const update = () => {
				const rect = element.getBoundingClientRect();
				cb({ width: rect.width || 800, height: rect.height || 420 });
			};
			update();
			if (typeof ResizeObserver === "undefined") return;
			const ro = new ResizeObserver(update);
			ro.observe(element);
			return () => ro.disconnect();
		},
	});
	const virtualItems = virtualizer.getVirtualItems();

	return (
		<pre
			ref={setScroller}
			className={cn(
				"font-mono text-meta bg-page overflow-auto",
				!bare && "rounded-xs border border-line",
				wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
			)}
			style={maxHeight && maxHeight !== "none" ? { maxHeight } : undefined}
			data-fallback-diff=""
			data-fallback-virtualized="true"
		>
			<div className="relative" style={{ height: virtualizer.getTotalSize() }}>
				{virtualItems.map((item) => {
					const row = rows[item.index];
					if (!row) return null;
					return (
						<div
							key={item.key}
							ref={wrap ? virtualizer.measureElement : undefined}
							data-index={item.index}
							className="absolute top-0 left-0 min-w-full"
							style={{ transform: `translateY(${item.start}px)` }}
						>
							<FallbackDiffRow row={row} wrap={wrap} />
						</div>
					);
				})}
			</div>
		</pre>
	);
}

export interface FallbackDiffViewProps {
	path?: string;
	before?: string;
	after?: string;
	patch?: string;
	lines?: readonly DiffLine[];
	wrap?: boolean;
	bare?: boolean;
	maxHeight?: string;
}

/** Lightweight synchronous unified diff fallback (used while `@pierre/diffs` loads, on huge diffs, in jsdom, or on malformed patches). */
export function FallbackDiffView({ before, after, patch, lines, wrap = false, bare = false, maxHeight = "26rem" }: FallbackDiffViewProps) {
	const rows = useMemo<ParsedFallbackLine[]>(() => {
		if (lines) return formatDiffLinesForFallback(lines);
		if (before !== undefined && after !== undefined && (before !== "" || after !== "")) {
			return formatDiffLinesForFallback(unifiedDiff(before, after, 3));
		}
		if (patch) return parsePatchForFallback(patch);
		return [];
	}, [after, before, lines, patch]);

	if (rows.length === 0) {
		return (
			<div className="px-3 py-2.5 text-meta text-subtle" data-diff-unchanged="">
				No textual changes.
			</div>
		);
	}

	if (rows.length > FALLBACK_VIRTUALIZE_THRESHOLD) {
		return <VirtualizedFallbackDiff rows={rows} wrap={wrap} bare={bare} maxHeight={maxHeight} />;
	}

	return (
		<pre
			className={cn(
				"font-mono text-meta bg-page overflow-auto",
				!bare && "rounded-xs border border-line",
				wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
			)}
			style={maxHeight && maxHeight !== "none" ? { maxHeight } : undefined}
			data-fallback-diff=""
		>
			{rows.map((row, index) => (
				<FallbackDiffRow key={index} row={row} wrap={wrap} />
			))}
		</pre>
	);
}

class DiffErrorBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}
	componentDidCatch(_error: Error, _info: ErrorInfo): void {
		// Fallback view renders cleanly; never crash the surrounding approval card or transcript.
	}
	render() {
		return this.state.failed ? this.props.fallback : this.props.children;
	}
}

export interface CodeDiffViewerProps {
	path: string;
	before?: string;
	after?: string;
	patch?: string;
	isNewFile?: boolean;
	/** Optional precomputed added/removed line counts so callers (e.g. `EditTool`) avoid redundant diff passes. */
	stats?: { added: number; removed: number };
	/** Optional precomputed unified diff lines passed directly to `FallbackDiffView` without recomputing. */
	unifiedLines?: readonly DiffLine[];
	/** Optional leading metadata badges rendered in the header (e.g. tool pill, `new file` pill). */
	badges?: ReactNode;
	/** Compact mode omits filename text in the header when the parent already shows `PathLine`. */
	compactHeader?: boolean;
	/** Seamless mode drops the outer rounded border when embedded full-bleed inside a Graphite card. */
	seamless?: boolean;
	defaultDiffStyle?: "unified" | "split";
	defaultWrap?: boolean;
	maxHeight?: string;
	className?: string;
}

const TOGGLE_BTN_BASE = "h-6 rounded-xs px-1.5 text-meta font-medium";

/**
 * Shared Graphite diff viewer powered by lazy-loaded `@pierre/diffs` (`shiki-js` + Web Worker pool + Virtualizer)
 * with live Light/Dark theming, Unified/Split + Wrap toggles, and a resilient virtualized synchronous fallback.
 */
export function CodeDiffViewer({
	path,
	before,
	after,
	patch,
	isNewFile = false,
	stats: providedStats,
	unifiedLines: providedUnifiedLines,
	badges,
	compactHeader = false,
	seamless = false,
	defaultDiffStyle = "unified",
	defaultWrap,
	maxHeight = "26rem",
	className,
}: CodeDiffViewerProps) {
	const theme = useAppliedTheme();
	const rootRef = useRef<HTMLDivElement | null>(null);
	const [narrow, setNarrow] = useState(false);
	const [diffStyle, setDiffStyle] = useState<"unified" | "split">(defaultDiffStyle);
	const [wrapOverride, setWrapOverride] = useState<boolean | undefined>(undefined);

	useLayoutEffect(() => {
		const element = rootRef.current;
		if (!element) return;
		const update = (width: number) => {
			if (width <= 0) return;
			const next = width < DIFF_NARROW_WIDTH;
			setNarrow((current) => (current === next ? current : next));
		};
		update(element.getBoundingClientRect().width);
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver((entries) => {
			const entry = entries[0];
			const width = entry && entry.contentRect.width > 0 ? entry.contentRect.width : element.getBoundingClientRect().width;
			update(width);
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const wrap = wrapOverride ?? defaultWrap ?? (narrow || shouldDefaultWrap(path));
	const effectiveDiffStyle = narrow ? "unified" : diffStyle;
	const { fileName, parentDir } = splitDisplayPath(path);

	const computed = useMemo<{ stats: { added: number; removed: number }; unifiedLines?: readonly DiffLine[] }>(() => {
		if (providedStats) {
			return { stats: providedStats, ...(providedUnifiedLines ? { unifiedLines: providedUnifiedLines } : {}) };
		}
		if (before !== undefined && after !== undefined && (before !== "" || after !== "")) {
			if (before === after) return { stats: { added: 0, removed: 0 }, unifiedLines: [] };
			const full = diffLines(before, after);
			return {
				stats: summarizeDiffLines(full),
				unifiedLines: providedUnifiedLines ?? unifiedDiffFromLines(full, 3),
			};
		}
		if (patch) {
			return {
				stats: summarizePatch(patch),
				...(providedUnifiedLines ? { unifiedLines: providedUnifiedLines } : {}),
			};
		}
		return { stats: { added: 0, removed: 0 } };
	}, [after, before, patch, providedStats, providedUnifiedLines]);

	const { stats, unifiedLines } = computed;
	const hasChanges = Boolean((before !== undefined && after !== undefined && before !== after) || (patch && patch.trim().length > 0));
	const canUsePierre = supportsPierreDiffRuntime();

	const hostThemeVars = useMemo(
		() =>
			({
				"--pika-diff-bg": "var(--color-page)",
				"--pika-diff-buffer": "var(--color-sidebar)",
				"--pika-diff-sep": "var(--color-soft)",
			}) as CSSProperties,
		[],
	);

	const fallback = (
		<FallbackDiffView path={path} before={before} after={after} patch={patch} lines={unifiedLines} wrap={wrap} maxHeight={maxHeight} bare />
	);

	return (
		<div
			ref={rootRef}
			className={cn("overflow-hidden bg-page", !seamless && "rounded-sm border border-line", className)}
			style={hostThemeVars}
			data-diff=""
			data-diff-style={effectiveDiffStyle}
			data-diff-wrap={wrap ? "true" : "false"}
			data-diff-narrow={narrow ? "true" : "false"}
		>
			<div
				className={cn(
					"flex min-h-7 items-center justify-between gap-2 border-b text-meta",
					narrow ? "flex-nowrap" : "flex-wrap",
					seamless ? "border-line bg-sidebar/35 px-3.5 py-1.5" : "border-line/80 bg-sidebar/75 px-2.5 py-1",
				)}
			>
				<div className="flex min-w-0 flex-1 items-center gap-1.5">
					{!compactHeader && (
						<>
							<FileTypeIcon path={path || "file.txt"} size={14} />
							{narrow ? (
								<span className="min-w-0 flex-1 truncate font-mono text-meta" title={path} data-diff-path="">
									<span className="font-medium text-ink" data-diff-file-name="">
										{fileName}
									</span>
									{parentDir && (
										<span className="ml-1.5 font-normal text-subtle" data-diff-file-dir="">
											{parentDir}
										</span>
									)}
								</span>
							) : (
								<span className="min-w-0 truncate font-mono text-meta font-medium text-ink" title={path} data-diff-path="">
									{path || "change"}
								</span>
							)}
						</>
					)}
					{badges}
					{(stats.added > 0 || stats.removed > 0) && (
						<span
							className={cn("inline-flex shrink-0 items-center font-mono text-meta tnum", narrow ? "gap-1" : "gap-1.5")}
							data-diff-stats=""
						>
							{stats.added > 0 && <span className="text-green">+{stats.added}</span>}
							{stats.removed > 0 && <span className="text-red">−{stats.removed}</span>}
						</span>
					)}
				</div>

				{hasChanges && (
					<div className="ml-auto flex shrink-0 items-center gap-1">
						{!narrow && (
							<div className="inline-flex items-center gap-0.5 rounded-xs bg-sidebar p-0.5" role="group" aria-label="Diff layout">
								<Pressable
									onClick={() => setDiffStyle("unified")}
									aria-pressed={effectiveDiffStyle === "unified"}
									data-diff-toggle="unified"
									className={cn(TOGGLE_BTN_BASE, effectiveDiffStyle === "unified" ? "bg-page text-ink" : "text-subtle hover:text-ink")}
								>
									Unified
								</Pressable>
								<Pressable
									onClick={() => setDiffStyle("split")}
									aria-pressed={effectiveDiffStyle === "split"}
									data-diff-toggle="split"
									className={cn(TOGGLE_BTN_BASE, effectiveDiffStyle === "split" ? "bg-page text-ink" : "text-subtle hover:text-ink")}
								>
									Split
								</Pressable>
							</div>
						)}
						<Pressable
							onClick={() => setWrapOverride(!wrap)}
							aria-pressed={wrap}
							data-diff-toggle="wrap"
							className={cn(TOGGLE_BTN_BASE, wrap ? "bg-soft text-ink" : "text-subtle hover:bg-hover/60 hover:text-ink")}
						>
							Wrap
						</Pressable>
					</div>
				)}
			</div>

			<div className="bg-page">
				{!hasChanges ? (
					<div className="px-3 py-2.5 text-meta text-subtle" data-diff-unchanged="">
						No textual changes.
					</div>
				) : canUsePierre ? (
					<DiffErrorBoundary fallback={fallback}>
						<Suspense fallback={fallback}>
							<LazyPierreDiffSurface
								plain={fallback}
								path={path}
								before={before}
								after={after}
								patch={patch}
								isNewFile={isNewFile}
								diffStyle={effectiveDiffStyle}
								wrap={wrap}
								theme={theme}
								maxHeight={maxHeight}
								fallbackLines={unifiedLines}
							/>
						</Suspense>
					</DiffErrorBoundary>
				) : (
					fallback
				)}
			</div>
		</div>
	);
}
