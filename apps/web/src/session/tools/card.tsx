import { type ReactNode, useMemo, useRef, useState } from "react";
import { PlainInput } from "../../components/PlainField";
import { Icon } from "../../components/icons";
import { cn } from "../../components/ui";
import { useCopyFeedback } from "../../lib/clipboard";
import { formatCount } from "../../lib/format";

const LONG_OUTPUT_LINE_THRESHOLD = 12;
const LONG_OUTPUT_CHAR_THRESHOLD = 2_000;
const SUCCESS_HEAD_LINES = 3;
const SUCCESS_TAIL_LINES = 6;
const ERROR_HEAD_LINES = 2;
const ERROR_TAIL_LINES = 10;
const LONG_SINGLE_HEAD_CHARS = 600;
const LONG_SINGLE_TAIL_CHARS = 400;
const DISPLAY_CHAR_LIMIT = 50_000;

export function ToolCopyIconButton({
	copied,
	label,
	onClick,
	dataAttr,
	className,
	size = 14,
}: {
	copied: boolean;
	label: string;
	onClick: () => void;
	dataAttr?: Record<string, string>;
	className?: string;
	size?: number;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			title={copied ? "Copied" : label}
			aria-label={copied ? "Copied" : label}
			className={cn(
				"inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
				copied ? "text-green" : "text-subtle hover:text-ink",
				className,
			)}
			{...dataAttr}
		>
			<Icon name={copied ? "check" : "copy"} size={size} />
		</button>
	);
}

export function ToolCardSegmentedToggle<T extends string>({
	value,
	onChange,
	options,
	ariaLabel,
	dataAttr,
	surface = "sidebar",
}: {
	value: T;
	onChange: (next: T) => void;
	options: readonly { value: T; label: string }[];
	ariaLabel: string;
	dataAttr?: Record<string, string>;
	/** `"sidebar"` blends with `bg-sidebar/70` top bar; `"code"` blends with recessed `bg-code/65` output header. */
	surface?: "sidebar" | "code";
}) {
	return (
		<div
			className={cn(
				"inline-flex items-center rounded-xs p-0.5 font-sans text-meta",
				surface === "code" ? "bg-line/70" : "bg-hover/80",
			)}
			role="group"
			aria-label={ariaLabel}
			{...dataAttr}
		>
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					onClick={() => onChange(option.value)}
					aria-pressed={value === option.value}
					className={cn(
						"cursor-pointer rounded-xs px-1.5 py-px transition-colors",
						value === option.value ? "bg-page font-medium text-ink" : "text-subtle hover:text-ink",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

export function ToolCardStatusBadge({
	tone,
	label,
	dataAttr,
}: {
	tone: "green" | "red";
	label: string;
	dataAttr?: Record<string, string>;
}) {
	return (
		<span
			className={cn(
				"inline-flex shrink-0 items-center gap-1.5 rounded-xs px-1.5 py-px font-mono text-meta tnum",
				tone === "green" ? "bg-green-soft text-green" : "bg-red-soft font-medium text-red",
			)}
			{...dataAttr}
		>
			<span className={cn("size-1.5 rounded-full", tone === "green" ? "bg-green" : "bg-red")} aria-hidden="true" />
			<span>{label}</span>
		</span>
	);
}

export interface ToolCardOutputSectionProps {
	output: string;
	/** Raw string copied by the Copy output icon button (defaults to `output`). */
	copyText?: string;
	isError: boolean;
	title?: string;
	errorTitle?: string;
	/** Optional compact descriptor rendered beside `Output` (e.g. `JSON`, `3 links`, `JSON · 4 items`). */
	metaLabel?: string;
	/** Optional controls rendered on the right of the header strip before Copy & Status (e.g. `Links | Raw` toggle). */
	headerExtra?: ReactNode;
	statusBadge?: ReactNode;
	/** Custom output body replacing the default `<pre>` + Head/Tail fold (e.g. LinkCards for web search results). */
	customBody?: ReactNode;
	footer?: ReactNode;
	/** Prefix for `data-<prefix>-*` attributes so Bash and MCP keep clean semantic test hooks. */
	attrPrefix: "bash" | "mcp";
}

function renderHighlightedLine(line: string, matcher: RegExp | string): ReactNode {
	if (typeof matcher === "string") {
		const lowerLine = line.toLowerCase();
		const lowerNeedle = matcher.toLowerCase();
		if (!lowerNeedle) return line;
		const parts: ReactNode[] = [];
		let cursor = 0;
		let idx = lowerLine.indexOf(lowerNeedle, cursor);
		let key = 0;
		while (idx !== -1) {
			if (idx > cursor) parts.push(line.slice(cursor, idx));
			parts.push(
				<mark key={key++} className="rounded-xs bg-(--selection) px-0.5 text-ink">
					{line.slice(idx, idx + lowerNeedle.length)}
				</mark>,
			);
			cursor = idx + lowerNeedle.length;
			idx = lowerLine.indexOf(lowerNeedle, cursor);
		}
		if (cursor < line.length) parts.push(line.slice(cursor));
		return parts.length > 0 ? parts : line;
	}

	const flags = matcher.flags.includes("g") ? matcher.flags : `${matcher.flags}g`;
	const re = new RegExp(matcher.source, flags);
	const parts: ReactNode[] = [];
	let cursor = 0;
	let key = 0;
	for (const match of line.matchAll(re)) {
		const start = match.index ?? 0;
		const text = match[0] ?? "";
		if (!text) continue;
		if (start > cursor) parts.push(line.slice(cursor, start));
		parts.push(
			<mark key={key++} className="rounded-xs bg-(--selection) px-0.5 text-ink">
				{text}
			</mark>,
		);
		cursor = start + text.length;
		if (parts.length > 80) break;
	}
	if (cursor < line.length) parts.push(line.slice(cursor));
	return parts.length > 0 ? parts : line;
}

export function ToolCardOutputSection({
	output,
	copyText,
	isError,
	title = "Output",
	errorTitle = "Tool error",
	metaLabel,
	headerExtra,
	statusBadge,
	customBody,
	footer,
	attrPrefix,
}: ToolCardOutputSectionProps) {
	const [expanded, setExpanded] = useState(false);
	const [showAllChars, setShowAllChars] = useState(false);
	const [filterOpen, setFilterOpen] = useState(false);
	const [filterQuery, setFilterQuery] = useState("");
	const [filterRegex, setFilterRegex] = useState(false);
	const filterInputRef = useRef<HTMLInputElement>(null);
	const { copied: copiedOutput, copy: copyOutput } = useCopyFeedback();

	const effectiveCopy = copyText ?? output;
	const hasOutputText = output.trim().length > 0;
	const hasCopyable = effectiveCopy.trim().length > 0;
	const lines = useMemo(() => (hasOutputText ? output.replace(/\r?\n$/, "").split(/\r?\n/) : []), [hasOutputText, output]);
	const headCount = isError ? ERROR_HEAD_LINES : SUCCESS_HEAD_LINES;
	const tailCount = isError ? ERROR_TAIL_LINES : SUCCESS_TAIL_LINES;
	const hiddenLineCount = lines.length - headCount - tailCount;
	const canFoldLines = !customBody && lines.length > LONG_OUTPUT_LINE_THRESHOLD && hiddenLineCount >= 3;
	const canFoldChars = !customBody && !canFoldLines && output.length > LONG_OUTPUT_CHAR_THRESHOLD;
	const isLong = canFoldLines || canFoldChars;
	const canFilter = !customBody && lines.length > LONG_OUTPUT_LINE_THRESHOLD;

	const filterResult = useMemo(() => {
		const trimmed = filterQuery.trim();
		if (!canFilter || !filterOpen || !trimmed) {
			return { active: false as const, error: undefined as string | undefined, matches: [] as Array<{ lineNo: number; text: string }>, matcher: null as RegExp | string | null };
		}
		if (filterRegex) {
			try {
				const re = new RegExp(trimmed, "i");
				const matches: Array<{ lineNo: number; text: string }> = [];
				for (let i = 0; i < lines.length; i++) {
					const text = lines[i]!;
					if (re.test(text)) matches.push({ lineNo: i + 1, text });
				}
				return { active: true as const, error: undefined, matches, matcher: re };
			} catch (err) {
				return {
					active: true as const,
					error: err instanceof Error ? err.message : "Invalid regex",
					matches: [] as Array<{ lineNo: number; text: string }>,
					matcher: null,
				};
			}
		}
		const needle = trimmed.toLowerCase();
		const matches: Array<{ lineNo: number; text: string }> = [];
		for (let i = 0; i < lines.length; i++) {
			const text = lines[i]!;
			if (text.toLowerCase().includes(needle)) matches.push({ lineNo: i + 1, text });
		}
		return { active: true as const, error: undefined, matches, matcher: trimmed };
	}, [canFilter, filterOpen, filterQuery, filterRegex, lines]);

	const toggleFilter = () => {
		setFilterOpen((open) => {
			const next = !open;
			if (next) {
				queueMicrotask(() => filterInputRef.current?.focus());
			} else {
				setFilterQuery("");
			}
			return next;
		});
	};

	const tooManyChars = expanded && output.length > DISPLAY_CHAR_LIMIT && !showAllChars;
	const renderedFull = tooManyChars ? output.slice(0, DISPLAY_CHAR_LIMIT) : output;

	const preClass = cn(
		"m-0 font-mono text-meta whitespace-pre-wrap break-words",
		isError ? "text-ink" : "text-ink/90",
	);

	// Empty success output with no custom body or footer: single slim recessed strip (`Output · No output` + badge).
	if (!isError && !hasOutputText && !customBody && !footer) {
		return (
			<div className="border-t border-line bg-code/65 px-3 py-1.5" {...{ [`data-${attrPrefix}-output`]: "" }}>
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5 font-sans text-meta">
						<span className="font-medium text-subtle">{title}</span>
						<span className="text-subtle">·</span>
						<span className="italic text-subtle">No output</span>
					</div>
					{statusBadge}
				</div>
			</div>
		);
	}

	const headText = canFoldLines ? lines.slice(0, headCount).join("\n") : output.slice(0, LONG_SINGLE_HEAD_CHARS);
	const tailText = canFoldLines ? lines.slice(lines.length - tailCount).join("\n") : output.slice(output.length - LONG_SINGLE_TAIL_CHARS);
	const hiddenChars = Math.max(0, output.length - LONG_SINGLE_HEAD_CHARS - LONG_SINGLE_TAIL_CHARS);
	const sizeBadge = canFoldLines
		? `${formatCount(lines.length)} lines`
		: canFoldChars
			? `${formatCount(output.length)} chars`
			: undefined;
	const combinedMeta = [metaLabel, sizeBadge].filter(Boolean).join(" · ");

	const rootAttrs: Record<string, string> = isError
		? { [`data-${attrPrefix}-error`]: "" }
		: { [`data-${attrPrefix}-output`]: "" };
	if (isLong) rootAttrs[`data-${attrPrefix}-output-long`] = "true";

	const hasBody = Boolean(customBody || hasOutputText || footer);

	return (
		<div
			role={isError ? "alert" : undefined}
			className={cn(
				"border-t px-3 py-2",
				isError ? "border-red/30 bg-red-soft/50" : "border-line bg-code/65",
			)}
			{...rootAttrs}
		>
			<div className={cn("flex items-center justify-between gap-2", hasBody && "mb-1.5")}>
				<div className="flex min-w-0 items-center gap-1.5">
					{isError ? (
						<>
							<span className="size-1.5 shrink-0 rounded-full bg-red" aria-hidden="true" />
							<span className="text-meta font-medium text-red">{errorTitle}</span>
							{combinedMeta && <span className="font-mono text-meta text-muted tnum">· {combinedMeta}</span>}
						</>
					) : (
						<>
							<span className="font-sans text-meta font-medium text-subtle">{title}</span>
							{combinedMeta && <span className="font-mono text-meta text-subtle tnum">· {combinedMeta}</span>}
						</>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{headerExtra}
					{canFilter && (
						<button
							type="button"
							onClick={toggleFilter}
							aria-pressed={filterOpen}
							title={filterOpen ? "Close output filter" : "Filter output lines"}
							aria-label={filterOpen ? "Close output filter" : "Filter output lines"}
							{...{ [`data-${attrPrefix}-filter-toggle`]: "" }}
							className={cn(
								"inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-xs transition-colors focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-blue-glyph",
								filterOpen ? "bg-page text-ink" : "text-subtle hover:bg-hover hover:text-ink",
							)}
						>
							<Icon name="search" size={14} />
						</button>
					)}
					{isLong && expanded && !filterResult.active && (
						<button
							type="button"
							onClick={() => setExpanded(false)}
							{...{ [`data-${attrPrefix}-collapse-output`]: "" }}
							className="cursor-pointer font-sans text-meta text-subtle transition-colors hover:text-ink"
						>
							Collapse
						</button>
					)}
					{hasCopyable && (
						<ToolCopyIconButton
							copied={copiedOutput}
							label="Copy output"
							onClick={() => copyOutput(effectiveCopy)}
							dataAttr={{ [`data-${attrPrefix}-copy-output`]: "" }}
							className={isError ? "text-muted" : undefined}
						/>
					)}
					{!isError && statusBadge}
				</div>
			</div>

			{canFilter && filterOpen && (
				<div
					className={cn(
						"mb-1.5 flex items-center gap-1.5 rounded-xs border bg-page/90 px-2 py-1",
						filterResult.error ? "border-red/50" : "border-line",
					)}
					{...{ [`data-${attrPrefix}-filter-bar`]: "" }}
				>
					<Icon name="search" size={14} className="shrink-0 text-subtle" />
					<PlainInput
						ref={filterInputRef}
						type="text"
						value={filterQuery}
						onChange={(e) => setFilterQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								setFilterQuery("");
								setFilterOpen(false);
							}
						}}
						placeholder={filterRegex ? "Filter by regex…" : "Filter lines…"}
						aria-label="Filter output lines"
						{...{ [`data-${attrPrefix}-filter-input`]: "" }}
						className="min-w-0 flex-1 bg-transparent font-mono text-meta text-ink outline-none placeholder:text-subtle"
					/>
					{filterResult.active && (
						<span
							className={cn(
								"shrink-0 font-mono text-meta tnum",
								filterResult.error || filterResult.matches.length === 0 ? "text-red" : "text-subtle",
							)}
							{...{ [`data-${attrPrefix}-filter-count`]: "" }}
						>
							{filterResult.error ? "invalid" : `${formatCount(filterResult.matches.length)}/${formatCount(lines.length)}`}
						</span>
					)}
					<button
						type="button"
						onClick={() => setFilterRegex((v) => !v)}
						aria-pressed={filterRegex}
						title="Use regular expression"
						aria-label="Use regular expression"
						{...{ [`data-${attrPrefix}-filter-regex`]: "" }}
						className={cn(
							"inline-flex h-4 shrink-0 cursor-pointer items-center rounded-xs px-1 font-mono text-meta transition-colors",
							filterRegex ? "bg-blue/15 font-medium text-blue" : "text-subtle hover:bg-hover hover:text-ink",
						)}
					>
						.*
					</button>
					{filterQuery && (
						<button
							type="button"
							onClick={() => setFilterQuery("")}
							title="Clear filter"
							aria-label="Clear filter"
							className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-xs text-subtle hover:bg-hover hover:text-ink"
						>
							<Icon name="close" size={14} />
						</button>
					)}
				</div>
			)}

			{customBody ? (
				customBody
			) : filterResult.active ? (
				filterResult.error ? (
					<div className="font-sans text-meta text-red" {...{ [`data-${attrPrefix}-filter-error`]: "" }}>
						{filterResult.error}
					</div>
				) : filterResult.matches.length === 0 ? (
					<div className="py-1 font-sans text-meta italic text-subtle" {...{ [`data-${attrPrefix}-filter-empty`]: "" }}>
						No lines match “{filterQuery.trim()}”.
					</div>
				) : (
					<div className="max-h-[420px] overflow-auto pr-1 font-mono text-meta" {...{ [`data-${attrPrefix}-filter-matches`]: "" }}>
						{filterResult.matches.slice(0, 500).map((item) => (
							<div key={item.lineNo} className="flex items-start gap-2.5">
								<span className="w-[4ch] shrink-0 select-none text-right text-meta text-subtle tnum">{item.lineNo}</span>
								<span className={cn("min-w-0 flex-1 whitespace-pre-wrap break-words", isError ? "text-ink" : "text-ink/90")}>
									{filterResult.matcher ? renderHighlightedLine(item.text, filterResult.matcher) : item.text}
								</span>
							</div>
						))}
						{filterResult.matches.length > 500 && (
							<div className="mt-1 font-sans text-meta italic text-subtle">
								Showing first 500 of {formatCount(filterResult.matches.length)} matching lines.
							</div>
						)}
					</div>
				)
			) : hasOutputText ? (
				!isLong ? (
					<pre className={preClass}>{output}</pre>
				) : expanded ? (
					<>
						<pre className={cn(preClass, "max-h-[420px] overflow-auto pr-1")} {...{ [`data-${attrPrefix}-output-full`]: "" }}>
							{renderedFull}
						</pre>
						{tooManyChars && (
							<button
								type="button"
								onClick={() => setShowAllChars(true)}
								{...{ [`data-${attrPrefix}-show-all-chars`]: "" }}
								className="mt-1.5 cursor-pointer font-sans text-meta text-muted underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink"
							>
								Show all {formatCount(output.length)} characters
							</button>
						)}
					</>
				) : (
					<div {...{ [`data-${attrPrefix}-output-folded`]: "" }}>
						<pre className={preClass} {...{ [`data-${attrPrefix}-output-head`]: "" }}>{headText}</pre>
						<button
							type="button"
							onClick={() => setExpanded(true)}
							{...{ [`data-${attrPrefix}-expand-output`]: "" }}
							className="group/fold my-1.5 flex w-full cursor-pointer items-center gap-2 rounded-xs py-0.5 text-left font-sans text-meta text-subtle outline-none transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph"
						>
							<span className="h-px flex-1 bg-line-strong/80 transition-colors group-hover/fold:bg-subtle/60" />
							<span className="shrink-0 rounded-xs bg-page/80 px-2 py-0.5 font-mono text-meta text-muted transition-colors group-hover/fold:bg-page group-hover/fold:text-ink tnum">
								{canFoldLines
									? `··· ${formatCount(hiddenLineCount)} lines hidden · Show all ${formatCount(lines.length)} lines`
									: `··· ${formatCount(hiddenChars)} chars hidden · Show full output`}
							</span>
							<span className="h-px flex-1 bg-line-strong/80 transition-colors group-hover/fold:bg-subtle/60" />
						</button>
						<pre className={preClass} {...{ [`data-${attrPrefix}-output-tail`]: "" }}>{tailText}</pre>
					</div>
				)
			) : null}

			{footer}
		</div>
	);
}
