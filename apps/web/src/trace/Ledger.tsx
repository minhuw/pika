import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FilterChip, MenuCheck } from "../components/FilterChip";
import { ModelMark } from "../components/ModelName";
import { PikaLink as Link } from "../components/PikaLink";
import { Icon } from "../components/icons";
import { ReportTag, TicketBadge } from "../components/Ticket";
import { cx, Skeleton } from "../components/ui";
import { backgroundLabel, reportKindLabel, TICKET_CREATE_TOOL, traceTicket, turnReports } from "../lib/tickets";
import { costStep, formatCount, formatCost, plural } from "../lib/format";
import type { TraceChild, TraceRecord, TraceTurn } from "../lib/types";
import type { Interval } from "./axis";
import { useLoadedEntry } from "./data";
import { LedgerHelp } from "./Help";
import { formatBytes, formatClockTime, formatElapsed, formatFineCost, formatInstant, formatSpan, plainLine, spanBetween } from "./format";
import {
	cacheHit,
	childRanPast,
	FAMILIES,
	FAMILY_CLASSES,
	FAMILY_LABELS,
	recordDuration,
	recordFamily,
	recordIsError,
	recordName,
	recordSpan,
	recordSummary,
	showsToolName,
	summaryIsPath,
	toolFamily,
	toolName,
	turnStart,
	urlHost,
	type Family,
} from "./kinds";
import { filterActive, type LedgerFilter, type LedgerRow } from "./rows";
import { callPerformance, formatTokenRate } from "./performance";
import { callIn, Chip, CostDot, diffStatOf, DiffStat, KindBadge, KindBullet, PathChip, RunningDot, WaterfallBar } from "./parts";

export const ROW_HEIGHT = 30;

/** A row's element id, for `aria-activedescendant`; keys hold `:` and `>`, which ids allow. */
export function ledgerRowId(key: string): string {
	return `ledger-${key}`;
}
export const TURN_ROW_HEIGHT = 32;
const COLUMN_HEADER = 28;
const INDENT = 14;
/** The Time and Kind columns together, where a turn's label sits. */
const TURN_LABEL_SPAN = "span 2";

interface Columns {
	template: string;
	waterfall: boolean;
	performance: boolean;
	tokens: boolean;
	cost: boolean;
}

/**
 * Time, Kind, Record, Duration, Performance, Tokens, Cost. A wide ledger, with the inspector closed, also gets a waterfall of each
 * record on its turn's time scale; the strip map carries the timing otherwise.
 */
function columnsFor(width: number): Columns {
	const waterfall = width >= 1100;
	const tokens = width >= 520;
	const cost = width >= 580;
	const performance = width >= 980;
	const parts = ["64px", "64px", "minmax(0,1fr)"];
	if (waterfall) parts.push("140px");
	// Room for a turn's `24m 59s`.
	parts.push("62px");
	if (performance) parts.push("132px");
	if (tokens) parts.push("92px");
	if (cost) parts.push("74px");
	return { template: parts.join(" "), waterfall, performance, tokens, cost };
}

function Num({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
	return (
		<span className={cx("tnum truncate text-right text-[12.5px]", className)} title={title}>
			{children}
		</span>
	);
}

function Chevron({ open, onClick, label }: { open: boolean; onClick?: () => void; label: string }) {
	return (
		<button
			type="button"
			tabIndex={-1}
			aria-label={label}
			aria-expanded={open}
			// Not focusable, and clicking it leaves focus where it was, so the ledger's keys keep working.
			onMouseDown={(event) => event.preventDefault()}
			onClick={(event) => {
				event.stopPropagation();
				onClick?.();
			}}
			className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-sm text-muted hover:bg-hover hover:text-ink"
		>
			<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={cx("transition-transform duration-150", open && "rotate-90")}>
				<path d="M3.5 2 7 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		</button>
	);
}

function SummaryText({ record, calls }: { record: TraceRecord; calls?: string[] }) {
	const text = recordSummary(record);
	if (!text) return null;
	if (record.kind === "tool") {
		const family = toolFamily(toolName(record));
		if (summaryIsPath(record)) return <PathChip path={text} className="min-w-0" />;
		if (family === "shell") {
			return (
				<span className="mono min-w-0 truncate text-[12px] text-ink/80" title={text}>
					<span className="text-muted select-none">$ </span>
					{text}
				</span>
			);
		}
		const host = urlHost(text);
		if (host) {
			const rest = text.replace(/^https?:\/\/[^/]+/, "");
			return (
				<span className="mono min-w-0 truncate text-[12px]" title={text}>
					<span className="text-ink/80">{host}</span>
					<span className="text-muted">{rest}</span>
				</span>
			);
		}
		if (family === "read") {
			return (
				<span className="mono min-w-0 truncate text-[12px] text-ink/80" title={text}>
					{text}
				</span>
			);
		}
	}
	if (record.kind === "llm" && !record.text && !record.error && calls?.length) {
		return (
			<span className="min-w-0 truncate text-muted" title={calls.join(", ")}>
				<span className="select-none">→ </span>
				<span className="mono text-[12px]">{calls.join(" · ")}</span>
			</span>
		);
	}
	if (record.kind === "llm" && record.error) {
		return (
			<span className="min-w-0 truncate text-red" title={text}>
				{text}
			</span>
		);
	}
	return (
		<span className={cx("min-w-0 truncate", record.kind === "llm" && record.text ? "text-ink/85" : "text-muted")} title={text}>
			{text}
		</span>
	);
}

function Status({ record, sessionId, running }: { record: TraceRecord; sessionId: string; running: boolean }) {
	const family = record.kind === "tool" ? toolFamily(toolName(record)) : undefined;
	const failed = record.kind === "tool" && record.isError;
	// Decorations from entries the inspector already loaded: an edit's diffstat, a failed command's exit code.
	const callEntry = useLoadedEntry(sessionId, family === "write" && !failed ? record.seq : undefined);
	const resultEntry = useLoadedEntry(sessionId, family === "shell" && failed && record.kind === "tool" ? record.resultSeq : undefined);
	if (record.kind === "llm") {
		// Only the unusual endings; a normal stop or tool use says nothing.
		if (record.stopReason === "aborted") return <span className="text-[12px] font-normal text-red">aborted</span>;
		if (recordIsError(record)) return <span className="text-[12px] font-normal text-red">error</span>;
		if (record.stopReason === "length") return <Chip tone="muted">length</Chip>;
		return null;
	}
	if (record.kind !== "tool") return null;
	if (record.resultSeq === undefined && record.end === undefined) {
		return running ? (
			<span className="inline-flex items-center gap-1.5 text-[12px] text-ink">
				<RunningDot />
				running
			</span>
		) : (
			<Chip tone="muted">no result</Chip>
		);
	}
	if (family === "write" && !record.isError) {
		const call = callIn(callEntry, record.callId);
		const stat = call ? diffStatOf(call) : undefined;
		if (stat) return <DiffStat value={stat} />;
	}
	if (family === "shell") {
		if (!record.isError) return <Chip tone="muted">exit 0</Chip>;
		const text = JSON.stringify(resultEntry?.raw.message ?? "");
		const code = /Command exited with code (-?\d+)/.exec(text)?.[1];
		return <span className="tnum text-[12px] font-normal text-red">{code !== undefined ? `exit ${code}` : "failed"}</span>;
	}
	if (record.isError) return <span className="text-[12px] font-normal text-red">error</span>;
	return null;
}

function Rails({ depth }: { depth: number }) {
	if (depth <= 0) return null;
	return (
		<>
			{Array.from({ length: depth }, (_, i) => (
				<span key={i} aria-hidden="true" className="absolute top-0 bottom-0 w-px bg-k-agent" style={{ left: 4 + i * INDENT }} />
			))}
		</>
	);
}

/** A row's state, as primitives so that memoized rows re-render only when their own state changes. */
interface RowState {
	selected: boolean;
	highlighted: boolean;
	replaying: boolean;
	fresh: boolean;
}

const rowBase = "group relative grid h-full items-center gap-x-2 border-b border-line/50 pr-4 text-[12.5px] leading-none";

function rowTone(state: RowState): string {
	if (state.highlighted) return "bg-yellow-soft";
	// Selected and replaying rows share a soft tint and crisp left accent bar.
	if (state.selected || state.replaying) return "bg-hover font-medium shadow-[inset_2px_0_0_var(--color-accent)]";
	return "hover:bg-hover/70";
}

const RecordRow = memo(function RecordRow({
	row,
	columns,
	live,
	primaryModel,
	onToggle,
	...state
}: RowState & {
	row: Extract<LedgerRow, { type: "record" }>;
	columns: Columns;
	live: boolean;
	primaryModel?: string;
	onToggle: (key: string) => void;
}) {
	const { record, depth, window } = row;
	const family = recordFamily(record);
	const error = recordIsError(record);
	const { start } = recordSpan(record);
	const running = live && record.kind === "tool" && record.resultSeq === undefined && record.end === undefined;
	const hit = cacheHit(record);
	const performance = record.kind === "llm" ? callPerformance(record) : undefined;
	const subagent = row.children.length > 0;
	const firstChild: TraceChild | undefined = row.children[0];
	const ticket = row.children.length === 1 ? traceTicket(firstChild) : undefined;
	// A background child, such as a superagent ticket, keeps working after its call returned: by the latest child.
	let ranPast: number | undefined;
	let childLast: number | undefined;
	if (subagent && record.kind === "tool") {
		for (const child of row.children) {
			const ms = childRanPast(record, child);
			if (ms !== undefined && (ranPast === undefined || ms > ranPast)) {
				ranPast = ms;
				childLast = child.lastAt;
			}
		}
	}
	const agentSummary = subagent && record.kind === "tool" && toolName(record).toLowerCase() !== TICKET_CREATE_TOOL && record.summary?.includes(":");
	const recordCostStep = record.kind === "llm" ? costStep(record.cost, "record") : 0;
	return (
		<div
			className={cx(rowBase, rowTone(state), state.fresh && "row-in")}
			style={{ gridTemplateColumns: columns.template }}
			data-ledger-row=""
			data-kind={family}
			data-record={record.kind}
			data-seq={record.seq}
			data-entry-seq={record.seq}
			data-turn-index={row.turnIndex}
			data-depth={depth || undefined}
			data-error={error || undefined}
			data-selected={state.selected || undefined}
			data-highlighted={state.highlighted || undefined}
			data-replay-current={state.replaying || undefined}
			data-running={running || undefined}
			role="option"
			aria-selected={state.selected}
			id={ledgerRowId(row.key)}
		>
			<Num className="pl-4 text-left font-normal text-subtle">{window && start !== undefined ? formatElapsed(start - window.start) : ""}</Num>
			<KindBadge variant="dot" record={record} family={family} error={error} />
			<span className="relative flex h-full min-w-0 items-center gap-1.5" style={{ paddingLeft: depth * INDENT }}>
				<Rails depth={depth} />
				{/* Only subagents, which expand inline, lead with a chevron. */}
				{subagent && <Chevron open={row.expanded} onClick={() => onToggle(row.key)} label={row.expanded ? "Collapse subagent" : "Expand subagent"} />}
				{ticket && <TicketBadge ticket={ticket} />}
				{agentSummary && record.kind === "tool" && record.summary ? (
					<>
						<span className="shrink-0 font-medium">{record.summary.split(":")[0]}</span>
						<span className="min-w-0 truncate text-muted">{record.summary.slice(record.summary.indexOf(":") + 1).trim()}</span>
					</>
				) : (
					<>
						{showsToolName(record) && <span className="max-w-[40%] shrink-0 truncate font-medium">{recordName(record)}</span>}
						{record.kind === "llm" && record.thinking && (
							<span title="Thought before answering" className="-mx-0.5 shrink-0 text-[11px] font-normal text-subtle italic">
								thinking
							</span>
						)}
						<SummaryText record={record} calls={row.calls} />
						<span className="flex shrink-0 items-center">
							<Status record={record} sessionId={row.sessionId} running={running} />
						</span>
						{record.kind === "llm" && record.model && record.model !== primaryModel && (
							<span className="mono ml-auto inline-flex shrink-0 items-center gap-1 pl-1 text-[11.5px] font-normal text-muted">
								<span className="max-w-[16ch] truncate">{record.model}</span>
								<ModelMark model={record.model} size={12} />
							</span>
						)}
					</>
				)}
				{ranPast !== undefined && (
					<span className="shrink-0 font-normal" data-ran-past={ranPast}>
						<Chip tone="muted">{backgroundLabel(ranPast)}</Chip>
					</span>
				)}
				{subagent && row.children.length > 1 && <Chip tone="muted">{row.children.length} agents</Chip>}
				{subagent && firstChild && row.children.length === 1 && (
					<Link
						to={`/s/${encodeURIComponent(firstChild.sessionId)}`}
						onClick={(event) => event.stopPropagation()}
						className="ml-auto hidden shrink-0 items-center gap-1 rounded-sm px-1 text-[12px] font-normal text-ink underline decoration-ink/30 underline-offset-[3px] group-hover:flex hover:decoration-ink"
						title="Open the subagent's session as a page"
					>
						<Icon name="external" size={12} />
						Open as page
					</Link>
				)}
			</span>
			{columns.waterfall && (
				<span className="h-full px-1">
					<WaterfallBar record={record} window={window} running={running} tail={childLast} />
				</span>
			)}
			<Num className="text-ink">{running ? "…" : formatSpan(recordDuration(record)).replace("—", "")}</Num>
			{columns.performance && <Num title={performance ? `TTFT ${formatSpan(performance.ttftMs)} · ${formatTokenRate(performance.tokensPerSecond)} output tok/s over the whole call` : undefined} className="text-muted">{performance && <span data-call-performance="">{formatSpan(performance.ttftMs)} · {formatTokenRate(performance.tokensPerSecond)}<span className="text-[11px]">/s</span></span>}</Num>}
			{columns.tokens && (
				<span className="flex min-w-0 items-center justify-end gap-1.5">
					{record.kind === "llm" ? (
						<>
							<Num className="text-ink" title={`${formatCount(record.input)} input · ${formatCount(record.cacheRead)} cache read · ${formatCount(record.cacheWrite)} cache write → ${formatCount(record.output)} output${hit !== undefined ? ` · ${Math.round(hit * 100)}% cached` : ""}`}>
								{formatCount(record.input + record.cacheRead + record.cacheWrite)}
								<span className="text-subtle">→</span>
								{formatCount(record.output)}
							</Num>
						</>
					) : record.kind === "tool" && record.outputSize !== undefined ? (
						<Num className="font-normal text-subtle">{formatBytes(record.outputSize)}</Num>
					) : null}
				</span>
			)}
			{columns.cost && (
				<span className="flex min-w-0 items-center justify-end gap-1.5">
					{record.kind === "llm" && (
						<>
							<Num className={recordCostStep > 0 ? "text-ink" : "text-subtle"} title={formatCost(record.cost)}>
								{formatFineCost(record.cost)}
							</Num>
							{recordCostStep > 0 && <CostDot cost={record.cost} scale="record" />}
						</>
					)}
				</span>
			)}
		</div>
	);
});

const ChildRow = memo(function ChildRow({
	row,
	columns,
	onToggle,
	...state
}: RowState & {
	row: Extract<LedgerRow, { type: "child" }>;
	columns: Columns;
	onToggle: (key: string) => void;
}) {
	const { child, depth } = row;
	const tokens = child.tokens.input + child.tokens.output + child.tokens.cacheRead + child.tokens.cacheWrite;
	const ticket = traceTicket(child);
	const childCostStep = costStep(child.cost, "session");
	return (
		<div
			className={cx(rowBase, rowTone(state))}
			style={{ gridTemplateColumns: columns.template }}
			data-ledger-row=""
			data-kind="agent"
			data-record="child"
			data-child={child.sessionId}
			data-depth={depth}
			data-selected={state.selected || undefined}
			role="option"
			aria-selected={state.selected}
			id={ledgerRowId(row.key)}
		>
			<Num className="pl-4 text-left font-normal text-subtle" title={formatInstant(child.startedAt)}>
				{formatClockTime(child.startedAt, false)}
			</Num>
			<KindBadge variant="dot" family="agent" label={child.kind === "herder-step" ? "STEP" : "AGENT"} />
			<span className="relative flex h-full min-w-0 items-center gap-1.5" style={{ paddingLeft: depth * INDENT }}>
				<Rails depth={depth} />
				<Chevron open={row.expanded} onClick={() => onToggle(row.key)} label={row.expanded ? "Collapse subagent" : "Expand subagent"} />
				<TicketBadge ticket={ticket} />
				<span className="shrink-0 font-medium">{child.agentType ?? (child.kind === "herder-step" ? "step" : "subagent")}</span>
				<span className="min-w-0 truncate font-normal text-muted">{ticket?.title ?? child.description ?? child.title}</span>
				<span className="shrink-0 font-normal">
					<Chip tone="muted">{formatCount(child.entryCount)} entries</Chip>
				</span>
				{row.ranPastMs !== undefined && (
					<span className="shrink-0 font-normal" data-ran-past={row.ranPastMs}>
						<Chip tone="muted">{backgroundLabel(row.ranPastMs)}</Chip>
					</span>
				)}
				<Link
					to={`/s/${encodeURIComponent(child.sessionId)}`}
					onClick={(event) => event.stopPropagation()}
					className="ml-auto hidden shrink-0 items-center gap-1 rounded-sm px-1 text-[12px] font-normal text-ink underline decoration-ink/30 underline-offset-[3px] group-hover:flex hover:decoration-ink"
				>
					<Icon name="external" size={12} />
					Open as page
				</Link>
			</span>
			{columns.waterfall && <span />}
			<Num className="text-ink">{formatSpan(spanBetween(child.startedAt, child.lastAt))}</Num>
			{columns.performance && <span />}
			{columns.tokens && <Num className="text-ink">{tokens ? formatCount(tokens) : ""}</Num>}
			{columns.cost && (
				<span className="flex min-w-0 items-center justify-end gap-1.5">
					<Num className={childCostStep > 0 ? "text-ink" : "text-subtle"}>{formatFineCost(child.cost)}</Num>
					{childCostStep > 0 && <CostDot cost={child.cost} scale="session" />}
				</span>
			)}
		</div>
	);
});

const TurnRow = memo(function TurnRow({
	row,
	columns,
	selected,
	sticky = false,
	onToggle,
}: {
	row: Extract<LedgerRow, { type: "turn" }>;
	columns: Columns;
	selected: boolean;
	sticky?: boolean;
	onToggle: (turn: TraceTurn) => void;
}) {
	const { turn } = row;
	const start = turnStart(turn);
	const tokens = turn.tokens.input + turn.tokens.output + turn.tokens.cacheRead + turn.tokens.cacheWrite;
	const firstLine = plainLine(turn.userText);
	const records = turn.modelCalls + turn.toolCalls;
	const reports = turnReports(turn);
	return (
		<div
			className={cx(
				"relative grid h-full cursor-default items-center gap-x-2 border-b border-line pr-4 text-[12.5px] leading-none",
				selected ? "bg-hover shadow-[inset_2px_0_0_var(--color-accent)]" : "bg-sidebar",
				sticky && "shadow-[0_2px_6px_-2px_rgb(0_0_0/0.12)] dark:shadow-[0_4px_10px_-2px_rgb(0_0_0/0.4)]",
			)}
			style={{ gridTemplateColumns: columns.template }}
			data-turn={turn.index}
			data-turn-head=""
			role="option"
			aria-selected={selected}
			aria-label={`Turn ${turn.index + 1}${row.expanded ? "" : ", collapsed"}: ${firstLine || "empty prompt"}`}
			id={ledgerRowId(row.key)}
		>
			<span className="flex min-w-0 items-center gap-1 pl-2" style={{ gridColumn: TURN_LABEL_SPAN }}>
				<Chevron open={row.expanded} onClick={() => onToggle(turn)} label={row.expanded ? `Collapse turn ${turn.index + 1}` : `Expand turn ${turn.index + 1}`} />
				<span className="shrink-0 text-[13px] font-semibold text-ink" title={turn.customType ?? start.label} data-turn-start={turn.customType ?? "prompt"}>
					Turn {turn.index + 1}
				</span>
				<span className="tnum ml-1 truncate text-[12px] text-muted" title={formatInstant(turn.at)}>
					{formatClockTime(turn.at, false)}
				</span>
			</span>
			{/* The prompt takes the waterfall's column too; the strip map shows each turn's shape. */}
			<span className="flex min-w-0 items-center gap-2" style={columns.waterfall ? { gridColumn: "span 2" } : undefined}>
				{reports.length ? (
					<span
						className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
						title={reports.map((report) => `#${report.ticketId} ${reportKindLabel(report.kind)} · ${report.title}`).join("\n")}
						data-turn-reports={reports.length}
					>
						{reports.length > 1 && <span className="shrink-0 font-medium text-ink">{start.label}</span>}
						{reports.map((report, i) => (
							<span key={`${report.ticketId}:${i}`} className="flex min-w-0 shrink items-center gap-1" data-report={report.ticketId}>
								<ReportTag report={report} />
								<span className={cx("truncate text-ink", reports.length > 1 && "max-w-[18ch]")}>{report.title}</span>
							</span>
						))}
					</span>
				) : (
					<span className="min-w-0 flex-1 truncate text-ink" title={turn.userText}>
						{firstLine || <span className="text-muted italic">(empty prompt)</span>}
					</span>
				)}
				<span
					className="tnum shrink-0 text-[12px] text-muted"
					title={`${plural(turn.modelCalls, "model call")} · ${plural(turn.toolCalls, "tool call")}`}
					data-turn-counts=""
				>
					{plural(records, "record")}
				</span>
				{turn.toolErrors > 0 && <span className="tnum shrink-0 text-[12px] text-red">{turn.toolErrors} err</span>}
			</span>
			<Num className="font-medium text-ink">{formatSpan(turn.durationMs)}</Num>
			{columns.performance && <span />}
			{columns.tokens && <Num className="text-muted">{tokens ? formatCount(tokens) : ""}</Num>}
			{columns.cost && <Num className="text-muted">{formatFineCost(turn.cost)}</Num>}
		</div>
	);
});

function StatusRow({ row, columns }: { row: Extract<LedgerRow, { type: "status" }>; columns: Columns }) {
	return (
		<div className={rowBase} style={{ gridTemplateColumns: columns.template }} data-ledger-status={row.status}>
			<span />
			<span />
			<span className="relative flex h-full min-w-0 items-center gap-2 text-[12px] text-muted" style={{ paddingLeft: row.depth * INDENT }}>
				<Rails depth={row.depth} />
				{row.status === "loading" ? (
					<span className="flex w-full items-center gap-2" aria-busy="true" aria-label="Loading subagent">
						<Skeleton className="h-2.5 w-1/3" />
						<Skeleton className="h-2.5 w-1/5" />
					</span>
				) : row.status === "error" ? (
					<span className="text-red">Could not load this subagent’s records</span>
				) : row.status === "empty" ? (
					<span className="italic">No records yet</span>
				) : (
					<span className="italic">Nested too deeply</span>
				)}
			</span>
		</div>
	);
}

export interface LedgerHandle {
	scrollToKey: (key: string, align?: "auto" | "center" | "start") => void;
	focus: () => void;
}

export interface LedgerProps {
	rows: LedgerRow[];
	live: boolean;
	/** The session's own record count: the ledger follows the tail only when live data makes it grow. */
	recordCount: number;
	/** Rows of records that just arrived, which fade in; rows revealed by expanding or filtering do not. */
	freshKeys?: ReadonlySet<string>;
	/** Open at the last row instead of the first, as live sessions do. */
	startAtTail?: boolean;
	selectedKey?: string;
	highlightKey?: string;
	replayKey?: string;
	onSelect: (key: string) => void;
	onHover: (key: string | undefined) => void;
	onToggleTurn: (turn: TraceTurn) => void;
	onToggleExpand: (key: string) => void;
	onViewport?: (range: Interval | undefined) => void;
	/** Records shown and total, for the filter bar. */
	counts: { shown: number; total: number };
	filter: LedgerFilter;
	onFilter: (filter: LedgerFilter) => void;
	range?: Interval;
	rangeLabel?: string;
	onClearRange: () => void;
	onCollapseAll: (collapse: boolean) => void;
	filterRef?: React.Ref<HTMLInputElement>;
	/** Records of each kind, for the kind menu. */
	familyCounts?: ReadonlyMap<Family, number>;
	/** Failed records, for the errors toggle. */
	errorCount?: number;
	/** The session's usual model; model calls name theirs only when it differs. */
	primaryModel?: string;
}

/** The kinds the ledger filters by; prompts and compactions are turns and markers, not records to pick. */
const KIND_FILTERS = FAMILIES.filter((family) => family !== "user" && family !== "compaction");

/** The kind menu's button text: up to two kinds by name, more by number. */
function kindsValue(families: readonly Family[]): string | undefined {
	const chosen = KIND_FILTERS.filter((family) => families.includes(family));
	if (chosen.length === 0) return undefined;
	return chosen.length <= 2 ? chosen.map((family) => FAMILY_LABELS[family]).join(", ") : String(chosen.length);
}

/**
 * The kind button's marks: a dot for each kind the session has; once kinds are chosen, their bullets, overlapping like
 * stacked signs, and the name too when there is only one.
 */
function KindGlyph({ families, familyCounts }: { families: readonly Family[]; familyCounts?: ReadonlyMap<Family, number> }) {
	const chosen = KIND_FILTERS.filter((family) => families.includes(family));
	if (chosen.length === 1) {
		return (
			<span className="flex items-center gap-1.5 font-medium">
				<KindBullet family={chosen[0]} size={15} />
				{FAMILY_LABELS[chosen[0]]}
			</span>
		);
	}
	if (chosen.length > 1) {
		return (
			<span className="flex items-center pl-0.5">
				{chosen.map((family) => (
					<KindBullet key={family} family={family} size={15} className="-ml-0.5 ring-[1.5px] ring-ink first:ml-0" />
				))}
			</span>
		);
	}
	const present = KIND_FILTERS.filter((family) => familyCounts?.get(family));
	if (!present.length) return null;
	return (
		<span className="flex items-center gap-[3px] pl-0.5">
			{present.map((family) => (
				<span key={family} className={cx("size-[7px] rounded-full", FAMILY_CLASSES[family].dot)} />
			))}
		</span>
	);
}

/** The kind menu: the session's kinds as a small table, each with its share of the records, ticked to show only those. */
function KindMenu({ filter, onFilter, familyCounts, close }: Pick<LedgerProps, "filter" | "onFilter" | "familyCounts"> & { close: () => void }) {
	const total = familyCounts ? [...familyCounts.values()].reduce((a, b) => a + b, 0) : 0;
	const toggle = (family: Family) =>
		onFilter({ ...filter, families: filter.families.includes(family) ? filter.families.filter((f) => f !== family) : [...filter.families, family] });
	return (
		<div className="w-[292px]">
			<div className="flex h-7 items-center justify-between border-b border-line px-2 text-[11.5px] text-muted" aria-hidden="true">
				<span>Record kind</span>
				{familyCounts && <span>Records</span>}
			</div>
			<div role="group" aria-label="Record kinds" className="py-1">
				{KIND_FILTERS.map((family) => {
					const count = familyCounts?.get(family) ?? 0;
					const checked = filter.families.includes(family);
					const empty = familyCounts !== undefined && count === 0;
					return (
						<MenuCheck key={family} checked={checked} onToggle={() => toggle(family)} data-family-filter={family}>
							<KindBullet family={family} size={16} className={empty ? "opacity-40" : undefined} />
							<span className={cx("min-w-0 flex-1 truncate", checked && "font-medium", empty && "text-muted")}>{FAMILY_LABELS[family]}</span>
							{familyCounts && (
								<>
									{/* The kind's share of the session, in its own line colour. */}
									<span className="h-1.5 w-14 shrink-0 bg-hover" aria-hidden="true">
										{count > 0 && (
											<span className={cx("block h-full", FAMILY_CLASSES[family].bar)} style={{ width: `max(2px, ${(count / Math.max(1, total)) * 100}%)` }} />
										)}
									</span>
									<span className="tnum w-9 shrink-0 text-right text-[12px] text-muted">{formatCount(count)}</span>
								</>
							)}
						</MenuCheck>
					);
				})}
			</div>
			<div className="flex h-9 items-end border-t border-line">
				{filter.families.length > 0 ? (
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							onFilter({ ...filter, families: [] });
							close();
						}}
						className="flex h-7 w-full items-center rounded-sm px-2 text-left text-[13px] text-ink hover:bg-hover"
					>
						Show every kind
					</button>
				) : (
					<p className="flex h-7 items-center px-2 text-[12px] text-muted">Tick kinds to show only their records.</p>
				)}
			</div>
		</div>
	);
}

function FilterBar({
	filter,
	onFilter,
	counts,
	range,
	rangeLabel,
	onClearRange,
	onCollapseAll,
	filterRef,
	familyCounts,
	errorCount,
	narrow,
	anyExpanded,
}: Pick<LedgerProps, "filter" | "onFilter" | "counts" | "range" | "rangeLabel" | "onClearRange" | "onCollapseAll" | "filterRef" | "familyCounts" | "errorCount"> & {
	narrow: boolean;
	anyExpanded: boolean;
}) {
	const active = filterActive(filter) || range !== undefined;
	return (
		// Shared 40px top bar aligned with the Inspector's header rule across the split.
		<div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 border-b border-line bg-page px-4 py-1" data-ledger-filter="">
			<label
				className={cx(
					"flex h-7 shrink-0 items-center gap-1.5 rounded-sm border border-line-strong bg-raised px-2 text-muted focus-within:border-accent",
					narrow ? "w-[150px]" : "w-[200px]",
				)}
			>
				<Icon name="search" size={13} />
				<input
					ref={filterRef}
					type="search"
					value={filter.text}
					onChange={(event) => onFilter({ ...filter, text: event.target.value })}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.preventDefault();
							event.stopPropagation();
							if (filter.text) onFilter({ ...filter, text: "" });
							else (event.target as HTMLInputElement).blur();
						}
						if (event.key === "Enter" || event.key === "ArrowDown") (event.target as HTMLInputElement).blur();
					}}
					placeholder="Filter records"
					aria-label="Filter records"
					className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
				/>
				<kbd className="mono rounded-[3px] border border-line px-1 text-[10.5px] leading-4 text-subtle">/</kbd>
			</label>
			<div className="ml-1 flex shrink-0 items-center gap-1">
				{/* One menu for the kinds, so each gets a full row with its name and count instead of a squeezed chip. */}
				<FilterChip label="Kinds" value={kindsValue(filter.families)} glyph={<KindGlyph families={filter.families} familyCounts={familyCounts} />}>
					{(close) => <KindMenu filter={filter} onFilter={onFilter} familyCounts={familyCounts} close={close} />}
				</FilterChip>
				<button
					type="button"
					onClick={() => onFilter({ ...filter, errorsOnly: !filter.errorsOnly })}
					aria-pressed={filter.errorsOnly}
					className={cx(
						"inline-flex h-7 items-center gap-1.5 rounded-sm border px-2 text-[13px] transition-colors duration-150",
						filter.errorsOnly
							? "border-red/40 bg-red-soft font-medium text-red hover:border-red/60"
							: "border-line-strong bg-raised text-ink hover:bg-hover",
					)}
					data-errors-filter=""
				>
					<Icon name="alert" size={12} className="text-red" />
					{narrow ? <span className="sr-only">Errors only</span> : "Errors"}
					{errorCount !== undefined && (
						<span className={cx("tnum text-[12px]", filter.errorsOnly ? "text-red/80" : "text-muted")}>{formatCount(errorCount)}</span>
					)}
				</button>
			</div>
			<div className="ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-[12px] text-muted">
				{range && (
					<button
						type="button"
						onClick={onClearRange}
						className="inline-flex h-7 items-center gap-1 rounded-sm border border-line-strong bg-raised px-1.5 text-ink hover:bg-hover"
						title="Clear the time range (Esc)"
						data-clear-range=""
					>
						<span className="tnum text-[12px]">{rangeLabel}</span>
						<span aria-hidden="true">×</span>
						<span className="sr-only">Clear range</span>
					</button>
				)}
				<span className="tnum whitespace-nowrap" data-ledger-count="">
					{active ? `${formatCount(counts.shown)} of ${formatCount(counts.total)}` : `${formatCount(counts.total)} records`}
				</span>
				<button
					type="button"
					onClick={() => onCollapseAll(anyExpanded)}
					className="inline-flex h-7 items-center rounded-sm px-1.5 whitespace-nowrap hover:bg-hover hover:text-ink"
					data-collapse-all={anyExpanded ? "collapse" : "expand"}
				>
					{anyExpanded ? "Collapse all" : "Expand all"}
				</button>
				<LedgerHelp />
			</div>
		</div>
	);
}

function ColumnHeader({ columns }: { columns: Columns }) {
	const cell = "truncate text-[11.5px] font-medium text-muted";
	return (
		<div
			className="sticky top-0 z-[3] grid h-7 items-center gap-x-2 border-b border-line bg-sidebar/60 pr-4 backdrop-blur-[2px]"
			style={{ gridTemplateColumns: columns.template }}
			aria-hidden="true"
		>
			<span className={cx(cell, "pl-4")}>Time</span>
			<span className={cell}>Kind</span>
			<span className={cell}>Record</span>
			{columns.waterfall && <span className={cx(cell, "px-1")}>Waterfall</span>}
			<span className={cx(cell, "text-right")}>Duration</span>
			{columns.performance && <span className={cx(cell, "text-right")} title="TTFT / output tok/s over the whole call">Performance</span>}
			{columns.tokens && <span className={cx(cell, "text-right")}>Tokens</span>}
			{columns.cost && <span className={cx(cell, "text-right")}>Cost</span>}
		</div>
	);
}

function rowSize(row: LedgerRow | undefined): number {
	return row?.type === "turn" ? TURN_ROW_HEIGHT : ROW_HEIGHT;
}

export const Ledger = memo(forwardRef<LedgerHandle, LedgerProps>(function Ledger(props, ref) {
	"use no memo";
	const { rows, live, recordCount, freshKeys, startAtTail, selectedKey, highlightKey, replayKey, onSelect, onHover, onToggleTurn, onToggleExpand, onViewport } = props;
	const [pane, setPane] = useState<HTMLDivElement | null>(null);
	const [width, setWidth] = useState(900);
	useLayoutEffect(() => {
		if (!pane) return;
		const measure = () => setWidth(pane.clientWidth || pane.getBoundingClientRect().width || 900);
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(pane);
		return () => observer.disconnect();
	}, [pane]);
	const columns = useMemo(() => columnsFor(width), [width]);

	// Each turn row's index and where it starts in the pane; rows have fixed heights, so this is their layout.
	const turnHeads = useMemo(() => {
		const heads: { index: number; start: number }[] = [];
		let start = COLUMN_HEADER;
		rows.forEach((row, index) => {
			if (row.type === "turn") heads.push({ index, start });
			start += rowSize(row);
		});
		return heads;
	}, [rows]);
	const activeSticky = useRef(-1);
	const rangeExtractor = useCallback(
		(range: Range) => {
			// The stuck turn is the one of the first row below the column header, which covers the top of the pane; the
			// range starts at the row under the header, which may still be the previous turn's last.
			const top = (pane?.scrollTop ?? 0) + COLUMN_HEADER;
			let active = -1;
			for (const { index, start } of turnHeads) {
				if (start <= top) active = index;
				else break;
			}
			activeSticky.current = active;
			const indexes = defaultRangeExtractor(range);
			if (active >= 0 && !indexes.includes(active)) indexes.unshift(active);
			return indexes;
		},
		[turnHeads, pane],
	);

	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => pane,
		estimateSize: (index) => rowSize(rows[index]),
		overscan: 10,
		paddingStart: COLUMN_HEADER,
		scrollPaddingStart: COLUMN_HEADER + TURN_ROW_HEIGHT,
		getItemKey: (index) => rows[index]?.key ?? index,
		rangeExtractor,
	});
	const items = virtualizer.getVirtualItems();

	useImperativeHandle(
		ref,
		() => ({
			scrollToKey: (key, align = "auto") => {
				const index = rows.findIndex((row) => row.key === key);
				if (index < 0) return;
				if (align !== "center") return virtualizer.scrollToIndex(index, { align });
				// Centred, the view lands at any offset and can leave a row half under the stuck turn header, so it moves on to the
				// next row boundary (back to the previous one at the end of the list): the first row below the header is whole.
				const [offset] = virtualizer.getOffsetForIndex(index, "center") ?? [];
				if (offset === undefined) return;
				const covered = COLUMN_HEADER + TURN_ROW_HEIGHT;
				const under = virtualizer.getVirtualItemForOffset(offset + covered);
				const cut = under && under.start < offset + covered ? under : undefined;
				if (!cut) return virtualizer.scrollToOffset(offset);
				const last = virtualizer.getTotalSize() - (pane?.clientHeight ?? 0);
				virtualizer.scrollToOffset(cut.end - covered <= last ? cut.end - covered : Math.max(0, cut.start - covered));
			},
			focus: () => pane?.focus(),
		}),
		[rows, virtualizer, pane],
	);

	// Live sessions open at the tail and follow it as records arrive, until the reader scrolls up.
	const atBottom = useRef(true);
	const measureBottom = useCallback(() => {
		if (pane) atBottom.current = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 48;
	}, [pane]);
	useEffect(() => {
		if (!pane) return;
		pane.addEventListener("scroll", measureBottom, { passive: true });
		return () => pane.removeEventListener("scroll", measureBottom);
	}, [pane, measureBottom]);
	const placed = useRef(false);
	useLayoutEffect(() => {
		if (placed.current || !pane || rows.length === 0) return;
		placed.current = true;
		if (!startAtTail) return measureBottom();
		// After the commit, still before the first paint; scrolling re-renders the virtual rows.
		const last = rows.length - 1;
		queueMicrotask(() => {
			virtualizer.scrollToIndex(last, { align: "end" });
			measureBottom();
		});
	}, [pane, rows.length, startAtTail, virtualizer, measureBottom]);
	const followed = useRef({ rows, live });
	followed.current = { rows, live };
	const previousCount = useRef(recordCount);
	useLayoutEffect(() => {
		// Rows that changed without new records (a turn expanded, a filter cleared) may have moved the tail out of view.
		if (recordCount === previousCount.current) measureBottom();
	}, [rows, recordCount, measureBottom]);
	useEffect(() => {
		const grew = recordCount > previousCount.current;
		previousCount.current = recordCount;
		const { rows, live } = followed.current;
		if (live && grew && atBottom.current && rows.length > 0) virtualizer.scrollToIndex(rows.length - 1, { align: "end" });
	}, [recordCount, virtualizer]);

	// Report the time range on screen, for the overview's viewport indicator.
	const visibleSignature = items.map((item) => item.key).join(",");
	useEffect(() => {
		if (!onViewport) return;
		let start = Number.POSITIVE_INFINITY;
		let end = Number.NEGATIVE_INFINITY;
		const top = pane?.scrollTop ?? 0;
		const bottom = top + (pane?.clientHeight ?? 0);
		for (const item of virtualizer.getVirtualItems()) {
			if (item.end < top || item.start > bottom) continue;
			const row = rows[item.index];
			if (row?.type !== "record" || row.depth > 0) continue;
			const span = recordSpan(row.record);
			if (span.start === undefined) continue;
			start = Math.min(start, span.start);
			end = Math.max(end, span.end ?? span.start);
		}
		onViewport(Number.isFinite(start) ? { start, end } : undefined);
		// `visibleSignature` stands in for the virtual items, a new array every render.
	}, [visibleSignature, rows, onViewport]);

	const stateOf = (key: string): RowState => ({
		selected: key === selectedKey,
		highlighted: key === highlightKey,
		replaying: key === replayKey,
		fresh: freshKeys?.has(key) ?? false,
	});
	// Only a rendered row can be the active descendant.
	const activeId = selectedKey && items.some((item) => rows[item.index]?.key === selectedKey) ? ledgerRowId(selectedKey) : undefined;

	const selectedTurn = useMemo(() => {
		const row = rows.find((candidate) => candidate.key === selectedKey);
		return row?.type === "turn" ? row.turn.index : undefined;
	}, [rows, selectedKey]);

	return (
		<div className="flex h-full min-h-0 flex-col" data-ledger="">
			<FilterBar
				filter={props.filter}
				onFilter={props.onFilter}
				counts={props.counts}
				range={props.range}
				rangeLabel={props.rangeLabel}
				onClearRange={props.onClearRange}
				onCollapseAll={props.onCollapseAll}
				filterRef={props.filterRef}
				familyCounts={props.familyCounts}
				errorCount={props.errorCount}
				narrow={width < 560}
				anyExpanded={rows.some((row) => row.type === "turn" && row.expanded)}
			/>
			<div
				ref={setPane}
				className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none [scrollbar-gutter:stable]"
				data-scroll-pane=""
				tabIndex={0}
				role="listbox"
				aria-label="Session records"
				aria-activedescendant={activeId}
				onMouseLeave={() => onHover(undefined)}
			>
				<ColumnHeader columns={columns} />
				{rows.length === 0 ? (
					<div className="px-4 py-10 text-center text-[13px] text-muted" data-ledger-empty="">
						No records match.
					</div>
				) : (
					<div className="relative" style={{ height: virtualizer.getTotalSize() - COLUMN_HEADER }} data-virtual-list="">
						{items.map((item) => {
							const row = rows[item.index];
							if (!row) return null;
							const sticky = row.type === "turn" && item.index === activeSticky.current;
							return (
								<div
									key={item.key}
									data-index={item.index}
									className={cx("left-0 w-full", sticky ? "sticky z-[2]" : "absolute top-0")}
									style={
										sticky
											? { top: COLUMN_HEADER, height: item.size }
											: { height: item.size, transform: `translateY(${item.start - COLUMN_HEADER}px)` }
									}
									onClick={() => {
										if (row.type === "turn") onToggleTurn(row.turn);
										else if (row.type === "record" || row.type === "child") onSelect(row.key);
									}}
									onMouseEnter={() => onHover(row.type === "record" ? row.key : undefined)}
								>
									{row.type === "turn" ? (
										<TurnRow
											row={row}
											columns={columns}
											selected={selectedTurn === row.turn.index}
											sticky={sticky}
											onToggle={onToggleTurn}
										/>
									) : row.type === "record" ? (
										<RecordRow row={row} columns={columns} {...stateOf(row.key)} live={live} primaryModel={props.primaryModel} onToggle={onToggleExpand} />
									) : row.type === "child" ? (
										<ChildRow row={row} columns={columns} {...stateOf(row.key)} onToggle={onToggleExpand} />
									) : (
										<StatusRow row={row} columns={columns} />
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}));
