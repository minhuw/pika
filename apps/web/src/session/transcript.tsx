import { useMemo, type ReactNode } from "react";
import { cx } from "../components/ui";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../components/ui-shadcn/collapsible";
import type { Entry, ToolCall, ToolResultMessage } from "../lib/types";
import { formatSpan } from "../trace/format";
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

export interface TranscriptToolRowProps {
	call: ToolCall;
	result?: ToolResultMessage;
	resultEntry?: Entry;
	renderer?: ToolRenderer;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	summary?: string;
	summaryClassName?: string;
	durationMs?: number;
	durationClassName?: string;
	durationDataAttr?: boolean;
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
	call, result, resultEntry, renderer: providedRenderer, open, onOpenChange, summary: explicitSummary, summaryClassName,
	durationMs, durationClassName, durationDataAttr = false, leading, trailing, badges, trailingClassName,
	triggerClassName, panelClassName, chevronSize = 10, rootAttrs, triggerAttrs, panelAttrs,
}: TranscriptToolRowProps) {
	const fallbackRenderer = useMemo(() => (providedRenderer ? undefined : findToolRenderer(call.name)), [call.name, providedRenderer]);
	const renderer = providedRenderer ?? fallbackRenderer!;
	const summary = explicitSummary ?? resolveToolCallSummary(call);

	return (
		<Collapsible open={open} onOpenChange={onOpenChange} data-tool={renderer.id} data-tool-name={call.name} {...rootAttrs}>
			<CollapsibleTrigger type="button" className={triggerClassName} {...triggerAttrs}>
				{leading}
				{summary && <span className={cx("min-w-0 flex-1 truncate font-mono", summaryClassName)}>{summary}</span>}
				<span className={cx("ml-auto flex shrink-0 items-center gap-2 tnum", trailingClassName)}>
					{trailing}
					{durationMs !== undefined && (
						<span className={durationClassName} {...(durationDataAttr ? { "data-step-duration": "" } : {})}>{formatSpan(durationMs)}</span>
					)}
					{badges}
					<Chevron open={open} size={chevronSize} />
				</span>
			</CollapsibleTrigger>
			<CollapsiblePanel className="my-0 py-0" {...panelAttrs}>
				<div className={panelClassName}>
					<TranscriptToolBody call={call} result={result} resultEntry={resultEntry} renderer={renderer} />
				</div>
			</CollapsiblePanel>
		</Collapsible>
	);
}
