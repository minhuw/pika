import { type ReactNode, useMemo, useState } from "react";
import { Icon } from "../../components/icons";
import { cx } from "../../components/ui";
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
	size = 12,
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
			className={cx(
				"inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent",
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
			className={cx(
				"inline-flex items-center rounded-[4px] p-0.5 font-sans text-[11px]",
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
					className={cx(
						"cursor-pointer rounded-[3px] px-1.5 py-px transition-colors",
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
			className={cx(
				"inline-flex shrink-0 items-center gap-1.5 rounded-[4px] px-1.5 py-px font-mono text-[11px] leading-[1.45] tnum",
				tone === "green" ? "bg-green-soft text-green" : "bg-red-soft font-medium text-red",
			)}
			{...dataAttr}
		>
			<span className={cx("size-1.5 rounded-full", tone === "green" ? "bg-green" : "bg-red")} aria-hidden="true" />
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

	const tooManyChars = expanded && output.length > DISPLAY_CHAR_LIMIT && !showAllChars;
	const renderedFull = tooManyChars ? output.slice(0, DISPLAY_CHAR_LIMIT) : output;

	const preClass = cx(
		"m-0 font-mono text-[12px] leading-[1.5] whitespace-pre-wrap break-words",
		isError ? "text-ink" : "text-ink/90",
	);

	// Empty success output with no custom body or footer: single slim recessed strip (`Output · No output` + badge).
	if (!isError && !hasOutputText && !customBody && !footer) {
		return (
			<div className="border-t border-line bg-code/65 px-3 py-1.5" {...{ [`data-${attrPrefix}-output`]: "" }}>
				<div className="flex items-center justify-between gap-2">
					<div className="flex min-w-0 items-center gap-1.5 font-sans text-[11px]">
						<span className="font-medium text-subtle">{title}</span>
						<span className="text-subtle/60">·</span>
						<span className="italic text-subtle/75">No output</span>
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
			className={cx(
				"border-t px-3 py-2",
				isError ? "border-red/30 bg-red-soft/50" : "border-line bg-code/65",
			)}
			{...rootAttrs}
		>
			<div className={cx("flex items-center justify-between gap-2", hasBody && "mb-1.5")}>
				<div className="flex min-w-0 items-center gap-1.5">
					{isError ? (
						<>
							<span className="size-1.5 shrink-0 rounded-full bg-red" aria-hidden="true" />
							<span className="text-[12px] font-medium text-red">{errorTitle}</span>
							{combinedMeta && <span className="font-mono text-[11px] text-muted tnum">· {combinedMeta}</span>}
						</>
					) : (
						<>
							<span className="font-sans text-[11px] font-medium text-subtle">{title}</span>
							{combinedMeta && <span className="font-mono text-[11px] text-subtle/80 tnum">· {combinedMeta}</span>}
						</>
					)}
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					{headerExtra}
					{isLong && expanded && (
						<button
							type="button"
							onClick={() => setExpanded(false)}
							{...{ [`data-${attrPrefix}-collapse-output`]: "" }}
							className="cursor-pointer font-sans text-[11px] text-subtle transition-colors hover:text-ink"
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

			{customBody ? (
				customBody
			) : hasOutputText ? (
				!isLong ? (
					<pre className={preClass}>{output}</pre>
				) : expanded ? (
					<>
						<pre className={cx(preClass, "max-h-[420px] overflow-auto pr-1")} {...{ [`data-${attrPrefix}-output-full`]: "" }}>
							{renderedFull}
						</pre>
						{tooManyChars && (
							<button
								type="button"
								onClick={() => setShowAllChars(true)}
								{...{ [`data-${attrPrefix}-show-all-chars`]: "" }}
								className="mt-1.5 cursor-pointer font-sans text-[11px] text-muted underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink"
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
							className="group/fold my-1.5 flex w-full cursor-pointer items-center gap-2 rounded-[4px] py-0.5 text-left font-sans text-[11px] text-subtle outline-none transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
						>
							<span className="h-px flex-1 bg-line-strong/80 transition-colors group-hover/fold:bg-subtle/60" />
							<span className="shrink-0 rounded-[4px] bg-page/80 px-2 py-0.5 font-mono text-[11px] text-muted transition-colors group-hover/fold:bg-page group-hover/fold:text-ink tnum">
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
