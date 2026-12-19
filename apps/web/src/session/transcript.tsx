import { useMemo, type ReactNode } from "react";
import { cx } from "../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui-shadcn/collapsible";
import type { Entry, ToolCall, ToolResultMessage } from "../lib/types";
import { formatSpan, splitSpanParts } from "../trace/format";
import { firstStringArg } from "../trace/kinds";
import { findToolRenderer, type ToolRenderer } from "./tools/registry";
import { Chevron, ToolErrorCallout } from "./tools/shared";

export function parseEpochMs(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return undefined;
}

/** Resolves tool duration in ms from an explicit duration or start/finish timestamps. */
export function resolveToolDurationMs(opts: { explicitDurationMs?: unknown; startedAt?: number; finishedAt?: number }): number | undefined {
	if (typeof opts.explicitDurationMs === "number" && Number.isFinite(opts.explicitDurationMs) && opts.explicitDurationMs >= 0) {
		return opts.explicitDurationMs;
	}
	if (opts.startedAt !== undefined && opts.finishedAt !== undefined && opts.finishedAt >= opts.startedAt) {
		return opts.finishedAt - opts.startedAt;
	}
	return undefined;
}

/** Resolves a one-line summary for a `ToolCall` using its registered renderer, falling back to an explicit summary or first string argument. */
export function resolveToolCallSummary(call: ToolCall, fallbackSummary?: string): string | undefined {
	const renderer = findToolRenderer(call.name);
	return renderer.summary?.(call) ?? (fallbackSummary || undefined) ?? firstStringArg(call.arguments);
}

/** Shared rendered body for any tool call + optional error callout, used across Live Worklog, Archive Transcript, and Trace Inspector. */
export function TranscriptToolBody({
	call, result, resultEntry, renderer: providedRenderer,
}: { call: ToolCall; result?: ToolResultMessage; resultEntry?: Entry; renderer?: ToolRenderer }) {
	const renderer = providedRenderer ?? findToolRenderer(call.name);
	const Component = renderer.Component;
	return (
		<>
			<Component call={call} result={result} resultEntry={resultEntry} />
			{result?.isError && !renderer.handlesErrors && (
				<div className="mt-2"><ToolErrorCallout result={result} /></div>
			)}
		</>
	);
}

export type DurationTier = "fast" | "medium" | "slow";

/** Classifies a step duration into a 3-tier Graphite salience level (`<1s` fast, `1–5s` medium, `>=5s` slow). */
export function classifyDurationTier(ms: number): DurationTier {
	if (ms >= 5000) return "slow";
	if (ms >= 1000) return "medium";
	return "fast";
}

const DURATION_TIER_CLASS: Record<DurationTier, string> = {
	fast: "text-subtle/80",
	medium: "text-muted",
	slow: "font-medium text-yellow",
};

/** Two-column tabular duration (`[right-aligned number][4px gap][right-aligned 2ch unit]`) with 3-tier salience highlighting. */
export function AlignedSpan({ ms, className, dataAttr = false }: { ms?: number; className?: string; dataAttr?: boolean }) {
	if (ms === undefined) {
		return (
			<span aria-hidden="true" className={cx("inline-flex shrink-0 items-baseline justify-end gap-1 tnum", className)}>
				<span className="inline-block min-w-[4ch]" />
				<span className="inline-block w-[2ch]" />
			</span>
		);
	}
	const { value, unit } = splitSpanParts(ms);
	const tier = classifyDurationTier(ms);
	return (
		<span
			className={cx("inline-flex shrink-0 items-baseline justify-end gap-1 tnum", className, DURATION_TIER_CLASS[tier])}
			data-duration-tier={tier}
			{...(dataAttr ? { "data-step-duration": "" } : {})}
		>
			<span className="inline-block min-w-[4ch] text-right" data-duration-value="">{value}</span>
			<span className="inline-block w-[2ch] text-right opacity-75" data-duration-unit="">{unit}</span>
		</span>
	);
}

export interface TranscriptToolRowProps {
	call: ToolCall;
	result?: ToolResultMessage;
	resultEntry?: Entry;
	renderer?: ToolRenderer;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	summary?: ReactNode;
	summaryClassName?: string;
	summaryTitle?: string;
	/** When true, renders the disclosure trigger as a sibling backdrop overlay so interactive controls inside `summary` never nest inside a `<button>`. */
	interactiveSummary?: boolean;
	/** Accessible label for the overlay disclosure trigger when `interactiveSummary` is true. */
	triggerAriaLabel?: string;
	inlineMetric?: ReactNode;
	durationMs?: number;
	durationClassName?: string;
	durationDataAttr?: boolean;
	reserveDurationColumn?: boolean;
	alignDurationUnits?: boolean;
	chevronClassName?: string;
	leading: ReactNode;
	trailing?: ReactNode;
	badges?: ReactNode;
	trailingClassName?: string;
	triggerClassName: string;
	panelClassName: string;
	chevronSize?: number;
	rootAttrs?: Record<string, string | undefined>;
	triggerAttrs?: Record<string, string | undefined>;
	panelAttrs?: Record<string, string | undefined>;
}

/** Single unified collapsible tool-call disclosure shared by live Workspace worklogs and archived session transcripts. */
export function TranscriptToolRow({
	call, result, resultEntry, renderer: providedRenderer, open, onOpenChange, summary: explicitSummary, summaryClassName, summaryTitle,
	interactiveSummary = false, triggerAriaLabel, inlineMetric, durationMs, durationClassName, durationDataAttr = false, reserveDurationColumn = false, alignDurationUnits = false, chevronClassName, leading, trailing, badges, trailingClassName,
	triggerClassName, panelClassName, chevronSize = 10, rootAttrs, triggerAttrs, panelAttrs,
}: TranscriptToolRowProps) {
	const fallbackRenderer = useMemo(() => (providedRenderer ? undefined : findToolRenderer(call.name)), [call.name, providedRenderer]);
	const renderer = providedRenderer ?? fallbackRenderer!;
	const summary = explicitSummary !== undefined ? explicitSummary : resolveToolCallSummary(call);

	const mainContent = (
		<>
			{leading}
			{(summary || inlineMetric) && (
				<span className="flex min-w-0 flex-1 items-center gap-2 pr-3">
					{summary &&
						(interactiveSummary ? (
							<span className={cx("flex min-w-0 max-w-full items-center font-mono", summaryClassName)} title={summaryTitle}>
								{summary}
							</span>
						) : (
							<span className={cx("min-w-0 truncate font-mono", summaryClassName)} title={summaryTitle}>
								{summary}
							</span>
						))}
					{inlineMetric && <span className="shrink-0 font-mono text-[11px] tnum">{inlineMetric}</span>}
				</span>
			)}
		</>
	);

	const trailingContent = (
		<span className={cx("ml-auto flex shrink-0 items-center justify-end gap-1.5 tnum", interactiveSummary && "pointer-events-none relative z-10", trailingClassName)}>
			{trailing}
			{alignDurationUnits ? (
				durationMs !== undefined || reserveDurationColumn ? (
					<AlignedSpan ms={durationMs} className={durationClassName} dataAttr={durationDataAttr} />
				) : null
			) : durationMs !== undefined ? (
				<span className={durationClassName} {...(durationDataAttr ? { "data-step-duration": "" } : {})}>{formatSpan(durationMs)}</span>
			) : reserveDurationColumn ? (
				<span aria-hidden="true" className={durationClassName} />
			) : null}
			{badges}
			<span className={cx("inline-flex w-3 shrink-0 items-center justify-center", chevronClassName)}>
				<Chevron open={open} size={chevronSize} />
			</span>
		</span>
	);

	return (
		<Collapsible open={open} onOpenChange={onOpenChange} data-tool={renderer.id} data-tool-name={call.name} {...rootAttrs}>
			{interactiveSummary ? (
				<div className={cx(triggerClassName, "relative")}>
					<CollapsibleTrigger
						type="button"
						aria-label={triggerAriaLabel ?? `Toggle ${call.name} details`}
						className="absolute inset-0 cursor-pointer rounded-[4px] outline-none focus-visible:outline-2 focus-visible:outline-accent"
						{...triggerAttrs}
					/>
					<span className="pointer-events-none relative z-10 flex min-w-0 flex-1 items-center gap-2">
						{mainContent}
					</span>
					{trailingContent}
				</div>
			) : (
				<CollapsibleTrigger type="button" className={triggerClassName} {...triggerAttrs}>
					{mainContent}
					{trailingContent}
				</CollapsibleTrigger>
			)}
			<CollapsiblePanel className="my-0 py-0" {...panelAttrs}>
				<div className={panelClassName}>
					<TranscriptToolBody call={call} result={result} resultEntry={resultEntry} renderer={renderer} />
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
}
