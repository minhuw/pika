import { type CSSProperties, forwardRef, memo, type ReactNode, useMemo, useState } from "react";
import { CostDot } from "../components/CostDot";
import { CodeBlock, OutputBlock } from "../components/code";
import { Icon } from "../components/icons";
import { JsonTree } from "../components/JsonTree";
import { Markdown } from "../components/Markdown";
import { modelTextClass } from "../components/ModelName";
import { PikaLink as Link } from "../components/PikaLink";
import { Button, Callout, cn, Disclosure, ErrorState, Pressable, SkeletonLines } from "../components/ui";
import { Tabs, TabsList, TabsTab } from "../components/ui/tabs";
import { ContextView } from "../context/ContextDrawer";
import { useApi } from "../lib/api";
import { type CostScale, formatCount, formatDateTime, plural, totalTokens } from "../lib/format";
import { bareModelOf } from "../lib/model";
import type {
	AssistantMessage,
	ContentBlock,
	Entry,
	SessionTrace,
	ToolResultMessage,
	TraceChild,
	TraceRecord,
	TraceTurn,
} from "../lib/types";
import { SessionSlotsContext, SessionViewContext, useSessionView } from "../session/context";
import { contentText } from "../session/timeline";
import { findToolRenderer } from "../session/tools/registry";
import { ResultImages } from "../session/tools/shared";
import { resolveToolCallSummary, TranscriptToolBody } from "../session/transcript";
import { useEntry, useLoadedEntry } from "./data";
import { formatClockTime, formatElapsed, formatFineCost, formatInstant, formatSpan, spanBetween } from "./format";
import {
	cacheHit,
	FAMILY_LABELS,
	type Family,
	familyColor,
	familyTint,
	recordDuration,
	recordFamily,
	recordGlyph,
	recordIsError,
	recordName,
	recordSpan,
	recordSummary,
	toolFamily,
	toolGlyph,
	toolName,
	turnStart,
} from "./kinds";
import { Ladder } from "./Ladder";
import { Chip, callIn, DiffStat, diffStatOf, failedShellExitLabel, Gauge, KindBullet, PathChip, RunningDot, Tag } from "./parts";

export type InspectorTab = "rendered" | "input" | "output" | "context" | "raw";

export type InspectorTarget =
	| { kind: "record"; record: TraceRecord; sessionId: string; children: TraceChild[]; turn?: TraceTurn }
	| { kind: "child"; child: TraceChild }
	| { kind: "turn"; turn: TraceTurn; records: TraceRecord[] };

const TAB_LABELS: Record<InspectorTab, string> = { rendered: "Rendered", input: "Input", output: "Output", context: "Context", raw: "Raw" };

export function tabsFor(target: InspectorTarget | undefined): InspectorTab[] {
	if (target?.kind !== "record") return [];
	if (target.record.kind === "llm") return ["rendered", "input", "output", "context", "raw"];
	if (target.record.kind === "tool") return ["rendered", "input", "output", "raw"];
	return ["rendered", "raw"];
}

/** The facts under the inspector's title, as a row of tags. */
function Tags({ children }: { children: ReactNode }) {
	return (
		<div className="flex flex-wrap items-center gap-1.5" data-inspector-tags="">
			{children}
		</div>
	);
}

/** The line colour the inspector is drawn in: the inspected record's kind, or red when it failed. */
function accentOf(target: InspectorTarget): Family | "error" {
	if (target.kind === "record") return recordIsError(target.record) ? "error" : recordFamily(target.record);
	return target.kind === "child" ? "agent" : "user";
}

/** A subtle family-tinted border and hover fill for Inspector chips and call links. */
function tinted(family: Family | "error"): CSSProperties {
	return {
		borderColor: `color-mix(in srgb, ${familyColor(family)} 36%, var(--color-line))`,
		"--tint": familyTint(family, 10),
	} as CSSProperties;
}

function Section({ title, children, right }: { title: string; children: ReactNode; right?: ReactNode }) {
	return (
		<section className="mt-5 first:mt-0">
			<h3 className="mb-1.5 flex items-center gap-2 text-meta font-medium text-muted">
				{title}
				{right && <span className="ml-auto font-normal">{right}</span>}
			</h3>
			{children}
		</section>
	);
}

/** Shades of the model-call line: lightest for tokens read from cache, full for the output. */
const USAGE: { label: string; key: "cacheRead" | "cacheWrite" | "input" | "output"; shade: number }[] = [
	{ label: "Cache read", key: "cacheRead", shade: 30 },
	{ label: "Cache write", key: "cacheWrite", shade: 52 },
	{ label: "Input", key: "input", shade: 76 },
	{ label: "Output", key: "output", shade: 100 },
];

function UsageTable({ record }: { record: Extract<TraceRecord, { kind: "llm" }> }) {
	const total = record.input + record.cacheRead + record.cacheWrite + record.output;
	return (
		<div data-usage="">
			<div className="flex h-2 gap-[2px] overflow-hidden rounded-sm bg-soft" aria-hidden="true">
				{USAGE.map(({ label, key, shade }) =>
					record[key] > 0 ? (
						<span key={label} style={{ flexGrow: record[key], flexBasis: 0, background: familyTint("llm", shade) }} />
					) : null,
				)}
			</div>
			<ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Tokens and cost">
				{USAGE.map(({ label, key, shade }) => (
					<li key={label}>
						<Tag lead={<span className="size-2 rounded-[2px]" style={{ background: familyTint("llm", shade) }} />} data-usage-part={key}>
							{label}
							<span className="font-semibold text-ink">{record[key].toLocaleString("en-US")}</span>
							<span className="text-muted">{total ? `${Math.round((record[key] / total) * 100)}%` : ""}</span>
						</Tag>
					</li>
				))}
				<li>
					<Tag lead={<CostDot cost={record.cost} scale="record" />}>
						Cost
						<span className="font-semibold text-ink">{formatFineCost(record.cost) || "$0"}</span>
					</Tag>
				</li>
			</ul>
		</div>
	);
}

function blocksOf(entry: Entry | null | undefined): ContentBlock[] {
	const message = entry?.raw.message as AssistantMessage | undefined;
	return Array.isArray(message?.content) ? message.content : [];
}

function LlmRendered({
	record,
	entry,
	onSelectCall,
}: {
	record: Extract<TraceRecord, { kind: "llm" }>;
	entry: Entry | null | undefined;
	onSelectCall?: (callId: string) => void;
}) {
	const blocks = blocksOf(entry);
	const message = entry?.raw.message as AssistantMessage | undefined;
	const calls = blocks.filter((block) => block.type === "toolCall");
	return (
		<div className="space-y-4">
			{record.error && (
				<Callout tone="red" title={record.stopReason === "aborted" ? "Response aborted" : "Model error"}>
					<div className="text-talk [overflow-wrap:anywhere]">{record.error}</div>
				</Callout>
			)}
			{blocks.map((block, index) =>
				block.type === "thinking" ? (
					<Disclosure
						key={index}
						className="text-ui text-muted"
						label={<span className="italic">{block.redacted ? "Thinking (redacted)" : "Thinking"}</span>}
					>
						{block.thinking ? (
							<Markdown text={block.thinking} className="text-talk text-muted" />
						) : (
							<span className="italic">No visible text</span>
						)}
					</Disclosure>
				) : block.type === "text" && block.text.trim() ? (
					<Markdown key={index} text={block.text} className="text-talk" />
				) : null,
			)}
			{calls.length > 0 && (
				<Section title={plural(calls.length, "tool call")}>
					<ul className="relative space-y-1" data-inspector-calls="">
						{calls.map((call) =>
							call.type === "toolCall" ? (
								<li key={call.id} className="relative">
									<Pressable
										variant="row"
										onClick={() => onSelectCall?.(call.id)}
										className="group h-7 gap-2 rounded-sm border bg-raised px-2 text-meta transition-colors duration-150 hover:bg-(--tint)"
										style={tinted(toolFamily(call.name))}
										title="Inspect this call"
									>
										<KindBullet family={toolFamily(call.name)} glyph={toolGlyph(call.name)} size={16} />
										<span className="shrink-0 font-medium text-ink">{call.name}</span>
										<span className="mono min-w-0 truncate text-meta text-muted">{resolveToolCallSummary(call) ?? ""}</span>
										<Icon name="external" size={14} className="ml-auto shrink-0 text-muted group-hover:text-ink" />
									</Pressable>
								</li>
							) : null,
						)}
					</ul>
				</Section>
			)}
			<Section
				title="Usage"
				right={
					message?.thinkingLevel && message.thinkingLevel !== "off" ? (
						<span className="text-meta">thinking {message.thinkingLevel}</span>
					) : undefined
				}
			>
				<UsageTable record={record} />
			</Section>
		</div>
	);
}

const EMPTY_SLOTS = {};
const EMPTY_EXIT_TARGET: InspectorTarget = {
	kind: "turn",
	turn: {
		index: 0,
		startSeq: 0,
		endSeq: 0,
		durationMs: 0,
		userText: "",
		modelCalls: 0,
		toolCalls: 0,
		toolErrors: 0,
		cost: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	},
	records: [],
};

function ToolRendered({
	call,
	result,
	resultEntry,
	spawned,
}: {
	call: ReturnType<typeof callIn>;
	result?: ToolResultMessage;
	resultEntry?: Entry;
	spawned: TraceChild[];
}) {
	const view = useSessionView();
	// Nested sessions open in the ledger here, not inline in the inspector.
	const quiet = useMemo(() => ({ ...view, childGroups: new Map() }), [view]);
	if (!call) return <div className="text-ui text-muted italic">The call’s arguments are not in this entry.</div>;
	const renderer = findToolRenderer(call.name);
	return (
		<div data-tool={renderer.id} data-tool-name={call.name}>
			<SessionSlotsContext.Provider value={EMPTY_SLOTS}>
				<SessionViewContext.Provider value={quiet}>
					<TranscriptToolBody call={call} result={result} resultEntry={resultEntry} renderer={renderer} />
				</SessionViewContext.Provider>
			</SessionSlotsContext.Provider>
			{spawned.length > 0 && (
				<Section title={plural(spawned.length, "subagent session")}>
					<ChildList items={spawned} />
				</Section>
			)}
		</div>
	);
}

function ChildList({ items }: { items: TraceChild[] }) {
	return (
		<ul className="space-y-1.5" data-inspector-children="">
			{items.map((child) => (
				<li key={child.sessionId}>
					<Link
						to={`/s/${encodeURIComponent(child.sessionId)}`}
						className="group flex h-7 min-w-0 items-center gap-2 rounded-sm border bg-raised px-2.5 text-ui transition-colors duration-150 hover:bg-(--tint)"
						style={tinted("agent")}
					>
						<KindBullet family="agent" size={16} />
						<span className="shrink-0 font-medium text-ink">{child.agentType ?? "subagent"}</span>
						{child.kind === "herder-step" && <span className="shrink-0 text-meta text-muted">Herder step</span>}
						<span className="min-w-0 truncate text-muted">{child.description ?? child.title}</span>
						<span className="tnum ml-auto shrink-0 text-meta text-muted">{formatSpan(spanBetween(child.startedAt, child.lastAt))}</span>
						<Icon name="external" size={14} className="shrink-0 text-muted group-hover:text-ink" />
					</Link>
				</li>
			))}
		</ul>
	);
}

function looksJson(text: string): unknown {
	const trimmed = text.trim();
	if (!/^[[{]/.test(trimmed) || trimmed.length > 500_000) return undefined;
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

function OutputTab({ result }: { result: ToolResultMessage | undefined }) {
	if (!result) return <div className="text-ui text-muted italic">No result recorded.</div>;
	const text = contentText(result.content);
	const parsed = looksJson(text);
	return (
		<div className="space-y-3">
			{result.isError && <Chip tone="red">error result</Chip>}
			{parsed !== undefined ? <JsonTree value={parsed} /> : <OutputBlock text={text} />}
			<ResultImages result={result} />
			{result.details !== undefined && result.details !== null && (
				<Section title="Details">
					<JsonTree value={result.details} />
				</Section>
			)}
		</div>
	);
}

const RawEntrySection = memo(function RawEntrySection({ sessionId, entry, index }: { sessionId: string; entry: Entry; index: number }) {
	const api = useApi();
	const formatted = useMemo(() => JSON.stringify(entry.raw, null, 2), [entry.raw]);
	return (
		<Section
			title={index === 0 ? `Entry #${entry.seq}` : `Result entry #${entry.seq}`}
			right={
				<a
					className="text-meta text-ink underline decoration-ink/30 underline-offset-[3px] hover:decoration-ink"
					href={api.rawEntryUrl(sessionId, entry.seq)}
					target="_blank"
					rel="noreferrer"
				>
					{entry.truncated ? "View the verbatim entry" : "Open raw"}
				</a>
			}
		>
			<CodeBlock code={formatted} language="json" maxHeight="none" />
		</Section>
	);
});

const RawTab = memo(function RawTab({ sessionId, entries }: { sessionId: string; entries: readonly (Entry | null | undefined)[] }) {
	return (
		<div className="space-y-4">
			{entries.map((entry, i) => (entry ? <RawEntrySection key={entry.seq} sessionId={sessionId} entry={entry} index={i} /> : null))}
		</div>
	);
});

/** A failed shell command's exit status, once its result entry is loaded. */
function useExitLabel(target: InspectorTarget): string | undefined {
	const record = target.kind === "record" ? target.record : undefined;
	const shell = record?.kind === "tool" && record.isError && toolFamily(toolName(record)) === "shell";
	const result = useLoadedEntry(target.kind === "record" ? target.sessionId : "", shell ? record.resultSeq : undefined);
	return shell ? failedShellExitLabel(result) : undefined;
}

function DurationStatus({ ms }: { ms: number | undefined }) {
	return (
		<span className="tnum shrink-0 text-meta font-medium text-muted" title="Duration">
			{formatSpan(ms)}
		</span>
	);
}

function CostTag({ cost, scale }: { cost: number; scale: CostScale }) {
	if (cost <= 0) return null;
	return (
		<Tag lead={<CostDot cost={cost} scale={scale} />} title="Cost">
			{formatFineCost(cost)}
		</Tag>
	);
}

interface HeaderParts {
	bar: ReactNode;
	meta: ReactNode;
}

function buildHeaderParts({
	target,
	live,
	stat,
	hideTextSummary,
	exitLabel,
	accent,
	onClose,
}: {
	target: InspectorTarget;
	live: boolean;
	stat?: ReturnType<typeof diffStatOf>;
	hideTextSummary: boolean;
	exitLabel?: string;
	accent?: Family | "error";
	onClose?: () => void;
}): HeaderParts {
	let bullet: ReactNode;
	let name: ReactNode;
	let summary: ReactNode = null;
	let tags: ReactNode = null;
	let status: ReactNode = null;
	if (target.kind === "record") {
		const { record } = target;
		const family = recordFamily(record);
		const error = recordIsError(record);
		// Landmark icon badge in the family's own colour (no corporate logo swap).
		bullet = <KindBullet family={family} glyph={recordGlyph(record)} error={error} size={16} />;
		const text = recordSummary(record);
		if (record.kind === "tool" && text) {
			name = /^(read|write|edit|ls)$/i.test(toolName(record)) ? (
				<PathChip path={text} className="text-ui" />
			) : (
				<span className={cn("truncate font-medium", family === "agent" ? "text-ui" : "mono text-meta")} title={text}>
					{text}
				</span>
			);
		} else {
			name =
				record.kind === "llm" && record.model ? (
					<span className={cn("truncate", modelTextClass(record.model))}>{record.model}</span>
				) : (
					recordName(record)
				);
			summary =
				text && !hideTextSummary ? (
					<div
						className={cn(
							"line-clamp-3 text-talk [overflow-wrap:anywhere]",
							record.kind === "llm" && record.error ? "text-red" : "text-ink/80",
						)}
					>
						{text}
					</div>
				) : null;
		}
		const { start } = recordSpan(record);
		const running = live && record.kind === "tool" && record.resultSeq === undefined && record.end === undefined;
		const hit = cacheHit(record);
		const duration = recordDuration(record);
		status = running ? (
			<span className="inline-flex shrink-0 items-center gap-1.5 text-meta text-muted">
				<RunningDot /> running
			</span>
		) : (
			duration !== undefined && <DurationStatus ms={duration} />
		);
		tags = (
			<Tags>
				<Tag tone={family} data-kind-tag={family}>
					{FAMILY_LABELS[family]}
					{record.kind === "tool" && <span className="mono min-w-0 truncate text-meta font-normal">{recordName(record)}</span>}
				</Tag>
				{error && <Tag tone="error">{exitLabel ?? "error"}</Tag>}
				<Tag lead={<Icon name="clock" size={14} />} title={formatInstant(start)}>
					{formatClockTime(start)}
					{start !== undefined && target.turn?.at !== undefined && (
						<span className="mono text-meta text-muted">{formatElapsed(start - target.turn.at)}</span>
					)}
				</Tag>
				{record.kind === "llm" && (
					<>
						<Tag lead={<Icon name="tokens" size={14} />} title="Prompt → output tokens">
							{formatCount(record.input + record.cacheRead + record.cacheWrite)} → {formatCount(record.output)}
						</Tag>
						{hit !== undefined && (
							<Tag lead={<Gauge share={hit} family="llm" />} title="Share of the prompt read from cache">
								{Math.round(hit * 100)}% cached
							</Tag>
						)}
						<CostTag cost={record.cost} scale="record" />
						{record.stopReason && <Tag title="Stop reason">{record.stopReason}</Tag>}
					</>
				)}
				{stat && (
					<Tag>
						<DiffStat value={stat} />
					</Tag>
				)}
				{record.kind === "compaction" && record.tokensBefore !== undefined && (
					<Tag lead={<Icon name="compress" size={14} />}>{formatCount(record.tokensBefore)} tokens before</Tag>
				)}
				<span className="mono px-1 text-meta text-subtle" title="Entry">
					#{record.seq}
				</span>
			</Tags>
		);
	} else if (target.kind === "child") {
		const { child } = target;
		bullet = <KindBullet family="agent" size={16} />;
		name = child.agentType ?? "subagent";
		summary = <div className="text-ui text-ink/80">{child.description ?? child.title}</div>;
		status = <DurationStatus ms={spanBetween(child.startedAt, child.lastAt)} />;
		tags = (
			<Tags>
				<Tag tone="agent" data-kind-tag="agent">
					{child.kind === "herder-step" ? "Herder step" : FAMILY_LABELS.agent}
				</Tag>
				<Tag lead={<Icon name="clock" size={14} />} title={formatInstant(child.startedAt)}>
					{formatClockTime(child.startedAt)}
				</Tag>
				<Tag lead={<Icon name="tokens" size={14} />} title="Tokens">
					{formatCount(totalTokens(child.tokens))}
				</Tag>
				<CostTag cost={child.cost} scale="session" />
				<Tag>{plural(child.entryCount, "entry", "entries")}</Tag>
			</Tags>
		);
	} else {
		const { turn } = target;
		const start = turnStart(turn);
		bullet = <KindBullet family="user" glyph={start.glyph} size={16} />;
		name = start.label;
		status = <DurationStatus ms={turn.durationMs} />;
		tags = (
			<Tags>
				<Tag tone="user" data-kind-tag="user">
					Turn {turn.index + 1}
				</Tag>
				<Tag lead={<Icon name="clock" size={14} />}>{formatDateTime(turn.at)}</Tag>
				<Tag>
					{plural(turn.modelCalls, "model call")} · {plural(turn.toolCalls, "tool call")}
				</Tag>
				<CostTag cost={turn.cost} scale="session" />
				{turn.toolErrors > 0 && <Tag tone="error">{plural(turn.toolErrors, "error")}</Tag>}
			</Tags>
		);
	}
	const bar = (
		<div
			className="relative flex min-h-11 shrink-0 items-center gap-2 border-b border-line bg-page px-4 py-1"
			data-inspector-accent={accent}
		>
			{accent && <span aria-hidden="true" className="absolute inset-y-0 left-0 w-[3px]" style={{ background: familyColor(accent) }} />}
			{bullet}
			<h2 className="flex min-w-0 flex-1 items-center truncate text-ui font-semibold text-ink">{name}</h2>
			{status}
			{onClose && (
				<Button
					variant="ghost"
					size="sm"
					onClick={onClose}
					className="ml-1 text-meta font-medium text-muted hover:text-ink min-[1200px]:hidden"
					aria-label="Close the inspector"
				>
					Close
				</Button>
			)}
		</div>
	);
	const meta =
		summary || tags ? (
			<div className="space-y-1.5">
				{summary && <div className="min-w-0">{summary}</div>}
				{tags}
			</div>
		) : null;
	return { bar, meta };
}

/** Shown in the narrow slide-over or when an active filter matches zero records. */
function EmptyInspector({ trace, filterEmpty = false }: { trace?: SessionTrace; filterEmpty?: boolean }) {
	if (filterEmpty) {
		return (
			<div className="flex h-full flex-col">
				<div className="flex min-h-11 shrink-0 items-center border-b border-line bg-page px-4 text-ui font-medium text-muted">
					Inspector
				</div>
				<p className="px-5 py-10 text-center text-talk text-muted" data-inspector-empty="filtered">
					No records match the current filter.
				</p>
			</div>
		);
	}
	return (
		<p className="px-5 py-6 text-talk text-muted" data-inspector-empty="">
			{trace && trace.records.length === 0 ? "This session has no model calls yet." : "Select a record to inspect it."}
		</p>
	);
}

export interface InspectorProps {
	target?: InspectorTarget;
	trace?: SessionTrace;
	tab: InspectorTab;
	onTab: (tab: InspectorTab) => void;
	/** During replay the inspector previews the record without loading its entries. */
	preview: boolean;
	live: boolean;
	filterEmpty?: boolean;
	onClose?: () => void;
	onSelectCall?: (callId: string) => void;
}

export const Inspector = memo(
	forwardRef<HTMLDivElement, InspectorProps>(function Inspector(
		{ target, trace, tab, onTab, preview, live, filterEmpty = false, onClose, onSelectCall },
		ref,
	) {
		const [pane, setPane] = useState<HTMLDivElement | null>(null);
		const api = useApi();
		const tabs = useMemo(() => tabsFor(target).filter((item) => !api.publicView || item !== "context"), [target, api.publicView]);
		const current: InspectorTab = tabs.includes(tab) ? tab : (tabs[0] ?? "rendered");
		const record = target?.kind === "record" ? target.record : undefined;
		const sessionId = target?.kind === "record" ? target.sessionId : "";
		const load = !preview && record !== undefined;
		const entry = useEntry(sessionId, record?.seq, load);
		const resultSeq = record?.kind === "tool" ? record.resultSeq : undefined;
		const resultEntry = useEntry(sessionId, resultSeq, load && resultSeq !== undefined);
		const call = useMemo(() => (record?.kind === "tool" ? callIn(entry.data, record.callId) : undefined), [entry.data, record]);
		const result = resultEntry.data?.raw.message as ToolResultMessage | undefined;
		const stat = useMemo(() => (call ? diffStatOf(call) : undefined), [call]);
		const rawEntries = useMemo(
			() => (record?.kind === "tool" ? [entry.data, resultEntry.data] : [entry.data]),
			[entry.data, record?.kind, resultEntry.data],
		);
		const llmBlocks = useMemo(() => blocksOf(entry.data), [entry.data]);
		const llmInputValue = useMemo(() => {
			const message = entry.data?.raw.message as AssistantMessage | undefined;
			return { model: bareModelOf(message?.model), api: message?.api, thinkingLevel: message?.thinkingLevel, usage: message?.usage };
		}, [entry.data]);
		const accent = target ? accentOf(target) : undefined;
		const exitLabel = useExitLabel(target ?? EMPTY_EXIT_TARGET);
		const hideTextSummary = Boolean(target?.kind === "record" && current === "rendered" && !preview);
		const headerParts = target
			? buildHeaderParts({
					target,
					live,
					stat,
					hideTextSummary,
					exitLabel: target.kind === "record" ? exitLabel : undefined,
					accent,
					onClose,
				})
			: undefined;

		let body: ReactNode;
		if (!target) body = <EmptyInspector trace={trace} filterEmpty={filterEmpty} />;
		else if (target.kind === "child") {
			body = (
				<div className="space-y-4 px-5 py-4">
					<ChildList items={[target.child]} />
				</div>
			);
		} else if (target.kind === "turn") {
			body = (
				<div className="px-5 py-4">
					{/* The trace cuts prompts to 200 characters. */}
					<Markdown
						text={target.turn.userText ? `${target.turn.userText}${target.turn.userText.length >= 200 ? "…" : ""}` : "(empty prompt)"}
						className="text-talk"
					/>
				</div>
			);
		} else if (preview) {
			body = (
				<div className="px-5 py-4 text-ui" data-inspector-preview="">
					<div className="mb-2 inline-flex items-center gap-1.5 text-meta text-muted">
						<RunningDot /> Replaying
					</div>
					{record?.kind === "llm" && record.text ? (
						<p className="text-talk">{record.text}</p>
					) : record ? (
						<p className={cn("text-ink/80 [overflow-wrap:anywhere]", recordFamily(record) === "agent" ? "text-talk" : "mono text-meta")}>
							{recordSummary(record) || recordName(record)}
						</p>
					) : null}
				</div>
			);
		} else if (entry.isPending && current !== "context") {
			body = (
				<div className="px-5 py-4" aria-busy="true">
					<SkeletonLines lines={5} />
				</div>
			);
		} else if (entry.isError && current !== "context") {
			body = (
				<div className="px-5">
					<ErrorState error={entry.error} onRetry={() => void entry.refetch()} />
				</div>
			);
		} else if (record) {
			let content: ReactNode = null;
			if (current === "raw") content = <RawTab sessionId={sessionId} entries={rawEntries} />;
			else if (current === "context" && record.kind === "llm") {
				content = (
					<div data-context-panel={String(record.seq)}>
						<ContextView target={{ sessionId, seq: record.seq }} scrollPane={pane} />
					</div>
				);
			} else if (record.kind === "llm") {
				if (current === "rendered") content = <LlmRendered record={record} entry={entry.data} onSelectCall={onSelectCall} />;
				else if (current === "input") content = <JsonTree value={llmInputValue} />;
				else content = <JsonTree value={llmBlocks} />;
			} else if (record.kind === "tool") {
				if (current === "rendered") {
					content = <ToolRendered call={call} result={result} resultEntry={resultEntry.data ?? undefined} spawned={target.children} />;
				} else if (current === "input") content = call ? <JsonTree value={call.arguments} /> : null;
				else content = resultEntry.isPending && resultSeq !== undefined ? <SkeletonLines lines={4} /> : <OutputTab result={result} />;
			} else {
				const raw = entry.data?.raw;
				content = (
					<div className="space-y-3">
						{record.kind === "compaction" && record.tokensBefore !== undefined && (
							<div className="text-ui text-muted">{formatCount(record.tokensBefore)} tokens summarized</div>
						)}
						<Markdown text={typeof raw?.summary === "string" ? raw.summary : ""} className="text-talk" />
					</div>
				);
			}
			body = <div className="px-5 py-4">{content}</div>;
		}

		const hasSubMeta = Boolean(headerParts?.meta || record?.kind === "llm");

		return (
			<div
				ref={ref}
				tabIndex={-1}
				className="flex h-full min-h-0 flex-col outline-none"
				data-inspector=""
				data-tab={target?.kind === "record" ? current : undefined}
			>
				{/* Shared 40px top header bar + 28px tab bar aligned with Ledger's FilterBar and ColumnHeader. */}
				{headerParts?.bar}
				{tabs.length > 0 && !preview && (
					<Tabs
						value={current}
						onValueChange={(value) => {
							if (typeof value === "string") onTab(value as InspectorTab);
						}}
						className="shrink-0"
						style={{ "--tab-accent": accent ? familyColor(accent) : "var(--color-accent)" } as CSSProperties}
					>
						<TabsList variant="underline" aria-label="Record details">
							{tabs.map((name) => (
								<TabsTab key={name} value={name} data-tab-button={name}>
									{TAB_LABELS[name]}
								</TabsTab>
							))}
						</TabsList>
					</Tabs>
				)}
				{target && hasSubMeta && (
					<div className="shrink-0 space-y-1.5 border-b border-line/75 bg-page px-4 py-2">
						{headerParts?.meta}
						{record?.kind === "llm" && <Ladder record={record} />}
					</div>
				)}
				<div
					ref={setPane}
					role={tabs.length ? "tabpanel" : undefined}
					className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
					data-scroll-pane=""
				>
					{body}
				</div>
			</div>
		);
	}),
);
