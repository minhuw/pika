import { type ReactNode, useState } from "react";
import { Icon, type IconName } from "../components/icons";
import { ModelMark } from "../components/ModelName";
import { PikaLink as Link } from "../components/PikaLink";
import { Badge, Button, cn, IconButton, RadioGroup, RadioGroupItem, Tooltip, TooltipContent, TooltipTrigger } from "../components/ui";
import { useCopyFeedback } from "../lib/clipboard";
import { deviceLabel } from "../lib/devices";
import { formatCost, formatCount, formatDateTime, formatDuration, formatRelative, plural, totalTokens } from "../lib/format";
import { childLabel } from "../lib/labels";
import type { ChildSession, SessionDetail, SessionTrace, Tokens, TraceCompactionRecord } from "../lib/types";
import { formatSpan, middleTruncate } from "./format";
import { contextTokens, FAMILIES, FAMILY_LABELS, type Family, recordDuration, recordFamily, recordIsError } from "./kinds";
import { KindBullet } from "./parts";
import { formatTokenRate, sessionPerformance } from "./performance";

export type SessionViewMode = "trajectory" | "transcript" | "agents";

function Chip({ icon, children, title, className }: { icon: IconName; children: ReactNode; title?: string; className?: string }) {
	return (
		<span className={cn("inline-flex h-6 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-meta text-muted", className)} title={title}>
			<Icon name={icon} size={14} className="shrink-0 opacity-80" />
			{children}
		</span>
	);
}

function CopyPath({ path }: { path: string }) {
	const { copied, copy } = useCopyFeedback();
	return (
		<span
			className="group inline-flex h-6 min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-meta text-muted hover:bg-hover"
			title={path}
			data-cwd=""
		>
			<Icon name="terminal" size={14} className="shrink-0 opacity-80" />
			<span className="mono truncate text-meta text-ink/80">{middleTruncate(path, 44)}</span>
			<IconButton
				label="Copy the working directory"
				size="icon-xs"
				type="button"
				onClick={() => void copy(path)}
				className="shrink-0 text-muted opacity-0 group-hover:opacity-100 hover:text-ink focus-visible:opacity-100"
			>
				<Icon name={copied ? "check" : "copy"} size={14} />
			</IconButton>
		</span>
	);
}

/**
 * How to show a session's repository link: GitHub's mark and the repository's path on GitHub, a generic link with the
 * host elsewhere. Nothing for a value that is not an http(s) URL.
 */
export function repositoryLink(url: string | undefined): { href: string; label: string; github: boolean } | undefined {
	if (!url) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
	const github = parsed.hostname === "github.com" || parsed.hostname === "www.github.com";
	const path = decodeURIComponentSafe(parsed.pathname.replace(/^\/+|\/+$/g, ""));
	return { href: parsed.href, label: github && path ? path : [parsed.host, path].filter(Boolean).join("/"), github };
}

function decodeURIComponentSafe(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}

function RepositoryLink({ url }: { url?: string }) {
	const repository = repositoryLink(url);
	if (!repository) return null;
	return (
		<a
			href={repository.href}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-flex h-6 max-w-[260px] min-w-0 items-center gap-1.5 rounded-sm px-1.5 text-meta text-muted hover:bg-hover"
			title={repository.href}
			aria-label={repository.github ? `Open ${repository.label} on GitHub` : `Open the repository ${repository.label}`}
			data-repository=""
		>
			<Icon
				name={repository.github ? "github" : "external"}
				size={14}
				className="shrink-0 opacity-80"
				data-icon={repository.github ? "github" : "external"}
			/>
			<span className="truncate text-ink/80">{repository.label}</span>
		</a>
	);
}

export function Breadcrumb({ session }: { session?: SessionDetail }) {
	return (
		<nav className="inline-flex h-6 items-center gap-1 text-meta text-muted" aria-label="Breadcrumb">
			<Link to="/" className="rounded-sm px-1 hover:bg-hover hover:text-ink">
				Sessions
			</Link>
			{session && (
				<>
					<span className="text-subtle">/</span>
					<Link
						to={`/?project=${encodeURIComponent(session.project)}`}
						className="rounded-sm px-1 font-medium text-ink/85 hover:bg-hover hover:text-ink"
					>
						{session.project}
					</Link>
				</>
			)}
		</nav>
	);
}

/** The line of chips under the title: breadcrumb, where, when, how long, which models, and the session's parents. */
export function SessionChips({ session }: { session: SessionDetail }) {
	const link = session.link;
	const what = link?.kind === "herder-step" ? "Herder step" : link?.agentType ? `${link.agentType} subagent` : "Child session";
	return (
		<div className="mt-1 -ml-1 flex min-w-0 flex-wrap items-center gap-x-0.5 gap-y-0.5" data-session-chips="">
			<Breadcrumb session={session} />
			<span aria-hidden="true" className="px-0.5 text-meta text-subtle select-none">
				·
			</span>
			<Chip icon="device" title={session.device}>
				<span className="truncate" data-device-chip="">
					{deviceLabel(session)}
				</span>
			</Chip>
			{repositoryLink(session.repository) ? <RepositoryLink url={session.repository} /> : <CopyPath path={session.cwd} />}
			<Chip icon="calendar" title={formatDateTime(session.startedAt)}>
				<span data-started="">{formatRelative(session.startedAt)}</span>
			</Chip>
			<Chip icon="clock" title="Duration">
				<span className="tnum">{formatDuration(session.durationMs)}</span>
			</Chip>
			{session.models.map((model) => (
				<span
					key={model}
					className="mono mx-0.5 inline-flex h-5 items-center gap-1 rounded-sm bg-soft px-1.5 text-meta text-ink/85"
					title="Model"
				>
					{model}
					<ModelMark model={model} size={14} />
				</span>
			))}
			{session.parentSessionId && (
				<Link
					to={`/s/${encodeURIComponent(session.parentSessionId)}`}
					className="inline-flex h-6 items-center gap-1.5 rounded-sm px-1.5 text-meta text-accent hover:bg-hover"
					title={link?.description ? `${what} · ${link.description}` : what}
				>
					<Icon name="parent" size={14} />
					Parent session
					<span className="text-muted">· {what}</span>
				</Link>
			)}
			{session.herderRunId && (
				<Link
					to={`/runs/${encodeURIComponent(session.herderRunId)}`}
					className="inline-flex h-6 items-center gap-1.5 rounded-sm px-1.5 text-meta text-accent hover:bg-hover"
					title="Herder run"
				>
					<Icon name="herder" size={14} />
					<span className="mono text-meta">{session.herderRunId}</span>
					{link?.herder?.task && <span className="text-muted">· step {link.herder.task}</span>}
				</Link>
			)}
		</div>
	);
}

/**
 * One figure of the compact telemetry bar: primary metrics (Cost, Tokens, Turns) lead at stronger scale, followed by
 * secondary operational counts, keeping every figure, breakdown, and hover popover accessible without boxy cell cages.
 */
function Tile({
	kpi,
	label,
	value,
	sub,
	visual,
	detail,
	title,
	primary = false,
}: {
	kpi: string;
	label: string;
	value: ReactNode;
	sub?: ReactNode;
	visual?: ReactNode;
	detail?: ReactNode;
	title?: string;
	primary?: boolean;
}) {
	return (
		<div
			className={cn("group relative inline-flex min-w-0 items-baseline gap-x-1.5 py-0.5", primary && "pr-1")}
			data-kpi={kpi}
			title={title}
		>
			<span className="shrink-0 text-meta text-muted">{label}</span>
			<span className={cn("tnum shrink-0 leading-none font-semibold text-ink", primary ? "text-read" : "text-ui")} data-kpi-value="">
				{value}
			</span>
			{sub && <span className="tnum shrink-0 text-meta leading-none whitespace-nowrap text-subtle">{sub}</span>}
			{detail && (
				<span className="tnum inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta leading-none whitespace-nowrap text-subtle">
					{detail}
				</span>
			)}
			{visual && <span className="inline-flex min-w-0 items-center self-center">{visual}</span>}
		</div>
	);
}

/** The largest of `values[from..to)`, or 0; a loop, since spreading a long session's values overflows the stack. */
function largest(values: number[], from = 0, to = values.length): number {
	let top = 0;
	for (let i = from; i < Math.min(to, values.length); i++) if (values[i] > top) top = values[i];
	return top;
}

/**
 * The context window as a fixed-length bar, like a tape filling toward its length. pika does not know a model's window,
 * so the track runs from 0 to the session's peak, both ends labelled; the fill is what the latest call read, and each
 * compaction is a tick where the context stood when it was compacted.
 */
function ContextBar({ latest, peak, compactions }: { latest: number; peak: number; compactions: TraceCompactionRecord[] }) {
	const at = (tokens: number) => `${Math.max(0, Math.min(1, tokens / peak)) * 100}%`;
	return (
		<span className="ml-0.5 flex w-[64px] shrink-0 flex-col gap-[2px]" aria-hidden="true">
			<span className="relative h-[5px] rounded-[2px] bg-line">
				<span className="absolute inset-y-0 left-0 rounded-[2px] bg-ink/75" style={{ width: at(latest) }} />
				{compactions.map((record) =>
					record.tokensBefore ? (
						<span
							key={record.seq}
							className="absolute -inset-y-[2px] w-[2px] -translate-x-1/2 bg-k-compaction"
							style={{ left: at(record.tokensBefore) }}
						/>
					) : null,
				)}
			</span>
			<span className="tnum flex justify-between text-meta leading-none text-subtle">
				<span>0</span>
				<span>{formatCount(peak)}</span>
			</span>
		</span>
	);
}

/** The share of the prompt read from cache, over the whole session. */
function cachedShare(tokens: Tokens): number | undefined {
	const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
	return prompt > 0 && tokens.cacheRead > 0 ? tokens.cacheRead / prompt : undefined;
}

/** Token kinds as steps of ink, so the line colours stay with record kinds. */
const TOKEN_PARTS: [keyof Tokens, string, string][] = [
	["cacheRead", "Cache read", "bg-ink/20"],
	["cacheWrite", "Cache write", "bg-ink/45"],
	["input", "Input", "bg-ink/70"],
	["output", "Output", "bg-ink"],
];

/** The tokens tile's breakdown: the cached share in words, and every kind of token on hover. */
function TokenDetail({ tokens }: { tokens: Tokens }) {
	if (!totalTokens(tokens)) return null;
	const share = cachedShare(tokens);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<span className="tnum" tabIndex={0} data-token-trigger="">
						({share !== undefined ? `${Math.round(share * 100)}% cached` : `${formatCount(tokens.output)} out`})
					</span>
				}
			/>
			<TooltipContent
				side="bottom"
				align="start"
				sideOffset={6}
				className="block w-[216px] rounded-md border border-line-strong bg-raised px-3 py-2 text-meta text-ink shadow-float"
				data-token-legend=""
			>
				{TOKEN_PARTS.map(([key, label, color]) => (
					<span key={key} className="flex items-center gap-2 py-0.5">
						<span className={cn("size-2 rounded-[2px]", color)} />
						<span className="text-muted">{label}</span>
						<span className="mono tnum ml-auto text-meta text-ink">{tokens[key].toLocaleString("en-US")}</span>
					</span>
				))}
			</TooltipContent>
		</Tooltip>
	);
}

/** The tool calls tile's breakdown: the three largest kinds, each as its dot and count; all of them on hover. */
function FamilyCounts({ counts }: { counts: Map<Family, number> }) {
	const shown = FAMILIES.filter((f) => counts.get(f));
	if (!shown.length) return null;
	const top = [...shown].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0)).slice(0, 3);
	return (
		<span className="inline-flex items-center gap-1.5" title={shown.map((f) => `${FAMILY_LABELS[f]}: ${counts.get(f)}`).join("\n")}>
			{top.map((family) => (
				<span key={family} className="inline-flex shrink-0 items-center gap-1">
					<KindBullet family={family} size={14} />
					{formatCount(counts.get(family) ?? 0)}
				</span>
			))}
		</span>
	);
}

function SubagentLinks({ items }: { items: ChildSession[] }) {
	const [open, setOpen] = useState(false);
	const shown = items.slice(0, 1);
	return (
		<span className="relative inline-flex min-w-0 items-center gap-1" data-subagents="">
			{shown.map((child) => {
				const { type, description } = childLabel(child);
				return (
					<Link
						key={child.id}
						to={`/s/${encodeURIComponent(child.id)}`}
						className="inline-flex h-5 max-w-[104px] min-w-0 items-center gap-1 rounded-sm px-1 text-meta font-medium text-ink hover:bg-hover"
						title={`${type} · ${description}`}
					>
						{child.link?.kind !== "herder-step" && <KindBullet family="agent" size={14} />}
						<span className="min-w-0 truncate">{type}</span>
					</Link>
				);
			})}
			{items.length > shown.length && (
				<Button
					type="button"
					variant="ghost"
					size="xs"
					onClick={() => setOpen(!open)}
					aria-expanded={open}
					className="h-5 min-w-0 px-1 text-meta hover:bg-hover hover:text-ink"
				>
					+{items.length - shown.length}
				</Button>
			)}
			{open && items.length > shown.length && (
				<span className="absolute top-full right-0 z-30 mt-1.5 flex max-h-[320px] w-[300px] flex-col overflow-y-auto rounded-md border border-line-strong bg-raised p-1 shadow-float">
					{items.map((child) => {
						const { type, description } = childLabel(child);
						return (
							<Link
								key={child.id}
								to={`/s/${encodeURIComponent(child.id)}`}
								className="flex min-w-0 items-center gap-2 rounded-sm px-2 py-1 text-meta hover:bg-hover"
								title={child.title}
							>
								{child.link?.kind !== "herder-step" && <KindBullet family="agent" size={14} />}
								<span className="shrink-0 font-medium text-ink">{type}</span>
								<span className="min-w-0 truncate text-muted">{description}</span>
							</Link>
						);
					})}
				</span>
			)}
		</span>
	);
}

/** Compact ~44px telemetry ribbon: primary cost/token/turn figures lead, followed by model, tool, rate, subagent, and context telemetry. */
export function KpiStrip({ session, trace, onOpenTree }: { session: SessionDetail; trace?: SessionTrace; onOpenTree?: () => void }) {
	const records = trace?.records ?? [];
	const llm = records.filter((record) => record.kind === "llm");
	const tools = records.filter((record) => record.kind === "tool");
	const errors = tools.filter(recordIsError).length;
	const families = new Map<Family, number>();
	for (const record of tools) families.set(recordFamily(record), (families.get(recordFamily(record)) ?? 0) + 1);
	const performance = sessionPerformance(records);
	const durations = llm.map((record) => recordDuration(record)).filter((d): d is number => d !== undefined);
	const average = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : undefined;
	const contexts = llm.map(contextTokens);
	const peak = largest(contexts);
	const latest = contexts.length ? contexts[contexts.length - 1] : 0;
	const compactions = records.filter((record): record is TraceCompactionRecord => record.kind === "compaction");
	const turns = trace?.turns ?? [];
	const longest = largest(turns.map((turn) => turn.durationMs));
	const total = totalTokens(session.tokens);
	const children = session.children;
	return (
		<div
			className="mt-2.5 -mx-6 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1.5 overflow-visible border-y border-line bg-sidebar/55 px-6 py-1.5"
			data-kpi-strip=""
		>
			<Tile
				kpi="cost"
				primary
				label="Cost"
				value={formatCost(session.cost)}
				sub={turns.length > 1 && session.cost > 0 ? `${formatCost(session.cost / turns.length)}/turn` : undefined}
			/>
			<Tile kpi="tokens" primary label="Tokens" value={formatCount(total)} detail={<TokenDetail tokens={session.tokens} />} />
			<Tile
				kpi="turns"
				primary
				label="Turns"
				value={trace ? formatCount(turns.length) : "—"}
				detail={turns.length > 1 && longest ? `max ${formatSpan(longest)}` : undefined}
			/>
			<span aria-hidden="true" className="hidden h-4 w-px bg-line-strong/60 sm:inline-block" />
			<Tile
				kpi="llm"
				label="Model calls"
				value={trace ? formatCount(llm.length) : "—"}
				sub={average !== undefined ? `avg ${formatSpan(average)}` : undefined}
			/>
			<Tile
				kpi="tools"
				label="Tool calls"
				value={trace ? formatCount(tools.length) : "—"}
				sub={
					errors > 0 ? (
						<span className="font-medium text-red" data-kpi-errors="">
							{plural(errors, "error")}
						</span>
					) : undefined
				}
				detail={<FamilyCounts counts={families} />}
			/>
			<Tile
				kpi="performance"
				label="Performance"
				value={performance.tokensPerSecond === undefined ? "—" : `${formatTokenRate(performance.tokensPerSecond)} tok/s`}
				sub={performance.ttftMs === undefined ? "TTFT unavailable" : `avg TTFT ${formatSpan(performance.ttftMs)}`}
				detail={performance.ttftCalls > 0 ? `${performance.ttftCalls}/${llm.length} timed` : undefined}
				title="Average request-to-first-token time (including thinking); calls without captured timing are omitted. Output tok/s is total output over the calls' whole time, from each request to its last token, since many responses arrive in one burst; tool and idle time are excluded."
			/>
			<Tile
				kpi="subagents"
				label="Subagents"
				value={
					children.length > 0 && onOpenTree ? (
						<Button
							variant="ghost"
							size="xs"
							type="button"
							onClick={onOpenTree}
							className="-mx-1 h-5 px-1 underline decoration-ink/30 underline-offset-4 hover:decoration-ink"
							title="Show the agent tree"
							data-open-agent-tree=""
						>
							{formatCount(children.length)}
						</Button>
					) : (
						formatCount(children.length)
					)
				}
				visual={children.length > 0 ? <SubagentLinks items={children} /> : undefined}
			/>
			<Tile
				kpi="context"
				label="Peak context"
				value={peak ? formatCount(peak) : "—"}
				visual={peak ? <ContextBar latest={latest} peak={peak} compactions={compactions} /> : undefined}
				detail={
					(latest > 0 && latest < peak) || compactions.length > 0 ? (
						<>
							{latest > 0 && latest < peak && <span>now {formatCount(latest)}</span>}
							{compactions.length > 0 && (
								<span className="inline-flex items-center gap-1">
									<KindBullet family="compaction" size={14} />
									{plural(compactions.length, "compaction")}
								</span>
							)}
						</>
					) : undefined
				}
				title="The most tokens one model call read (input, cache read, and cache write), and what the latest call read; the bar runs from 0 to that peak, and each compaction is a tick where the context stood when it was compacted"
			/>
			{trace?.truncated && (
				<span
					className="inline-flex items-center text-meta"
					data-trace-truncated=""
					title="This trace payload was capped at the server response budget; switch to Transcript to inspect all entries."
				>
					<Badge variant="yellow">Partial trace</Badge>
				</span>
			)}
		</div>
	);
}

/**
 * The view choice; "Agents" is offered only for a session with a parent or children.
 * Built on the canonical RadioGroup (Base UI): native radiogroup semantics with arrow-key
 * navigation and roving focus, each option a radio exposing aria-checked.
 */
export function ViewSwitch({
	view,
	onChange,
	agents = false,
}: {
	view: SessionViewMode;
	onChange: (view: SessionViewMode) => void;
	agents?: boolean;
}) {
	const options: { value: SessionViewMode; label: string }[] = [
		{ value: "trajectory", label: "Trajectory" },
		{ value: "transcript", label: "Transcript" },
		...(agents ? [{ value: "agents" as SessionViewMode, label: "Agents" }] : []),
	];
	return (
		<RadioGroup
			aria-label="View"
			value={view}
			onValueChange={(next) => onChange(next as SessionViewMode)}
			className="inline-flex h-7 shrink-0 flex-row items-stretch gap-0.5 rounded-sm border border-line bg-soft p-0.5"
			data-view-switch={view}
		>
			{options.map(({ value: optionValue, label }) => (
				<RadioGroupItem
					key={optionValue}
					value={optionValue}
					data-view={optionValue}
					className={cn(
						"inline-flex h-auto w-auto items-center justify-center rounded-xs border-0 bg-transparent px-3 text-ui font-medium whitespace-nowrap shadow-none transition-colors duration-150",
						view === optionValue ? "bg-raised text-ink shadow-xs" : "text-muted hover:text-ink",
					)}
				>
					{label}
				</RadioGroupItem>
			))}
		</RadioGroup>
	);
}
