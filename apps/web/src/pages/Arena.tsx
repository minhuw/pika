import { useInfiniteQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ArenaModelMark, ArenaRankings, arenaModelTextClass } from "../components/ArenaRankings";
import { Icon } from "../components/icons";
import { useScrollRoot } from "../components/Layout";
import { Badge, Button, Callout, cn, EmptyState, ErrorState, Input, Page, PageTitle, Pressable, Skeleton } from "../components/ui";
import { ApiError, useApi } from "../lib/api";
import {
	ARENA_PHASES,
	type ArenaSide,
	type ArenaView,
	adoptionNote,
	arenaDisagreement,
	arenaMatchesQuery,
	arenaModelLabel,
	arenaRevealed,
	failureNote,
	readArenaPage,
	stageNote,
	statusLabel,
	statusTone,
	verdictNote,
} from "../lib/arena";
import { formatCount, formatDateTime, formatDuration, formatRelative, plural } from "../lib/format";
import { useMediaQuery } from "../lib/hooks";
import type { ArenaCandidate, ArenaIdentity, ArenaPhase } from "../lib/types";

/** From this width the list and the selected match sit side by side; below it they take turns. */
const SPLIT_QUERY = "(min-width: 1024px)";

type StatusFilter = "all" | ArenaPhase;

const STATUSES: readonly (readonly [StatusFilter, string])[] = [
	["all", "All"],
	["dispatch", "Running"],
	["ready", "Awaiting verdict"],
	["verdict", "Voted"],
	["adoption", "Closed"],
	["failed", "Failed"],
];

const SIDES: readonly ArenaSide[] = ["A", "B"];

const LINK = "text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent";
const SIDE_BADGE = "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-xs bg-soft text-meta font-semibold text-ink";
const ROW_HEAD = "py-2 pr-2 align-top text-meta font-medium text-subtle";
const CELL = "min-w-0 py-2 pl-2 align-top";

function statusOf(value: string | null): StatusFilter {
	return ARENA_PHASES.find((phase) => phase === value) ?? "all";
}

function taskOf(match: ArenaView): string {
	return match.description.trim() || "Untitled task";
}

/** An id short enough to sit in a line; the whole of it is in the title. */
function shortId(id: string): string {
	return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The stage, the judge's pick, and what was adopted: the three things a row is scanned for. */
function StatusPills({ match }: { match: ArenaView }) {
	return (
		<>
			<Badge variant={statusTone(match.phase)}>{statusLabel(match)}</Badge>
			{match.verdict && <Badge title="The judge’s blind verdict">Judge: {match.verdict}</Badge>}
			{match.adopted && (
				<Badge variant="blue" title="What the coordinator adopted after the reveal">
					Adopted: {match.adopted}
				</Badge>
			)}
		</>
	);
}

function MatchRow({ match, selected, onSelect }: { match: ArenaView; selected: boolean; onSelect: (matchId: string) => void }) {
	return (
		<li className="border-b border-line last:border-b-0">
			<Pressable
				type="button"
				onClick={() => onSelect(match.matchId)}
				aria-current={selected ? "true" : undefined}
				data-arena-match={match.matchId}
				className={cn(
					"relative flex w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors duration-100",
					selected
						? "bg-accent-soft text-ink before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:rounded-r-full before:bg-accent"
						: "text-ink hover:bg-hover",
				)}
			>
				<span className="line-clamp-2 text-ui font-medium [overflow-wrap:anywhere]">{taskOf(match)}</span>
				<span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-meta text-muted">
					<span className="max-w-full truncate" title={match.project ?? undefined}>
						{match.project ?? "No project"}
					</span>
					{match.category && (
						<span className="max-w-full truncate" title={match.category}>
							{match.category}
						</span>
					)}
					{match.startedAt && (
						<span className="tnum whitespace-nowrap" title={formatDateTime(match.startedAt)}>
							{formatRelative(match.startedAt)}
						</span>
					)}
				</span>
				<span className="flex flex-wrap items-center gap-1">
					<StatusPills match={match} />
				</span>
			</Pressable>
		</li>
	);
}

/** Keep the original route in a single hover title over both the name and the mark. */
function IdentityLine({ identity }: { identity: ArenaIdentity }) {
	return (
		<span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
			<span
				className={cn("flex min-w-0 max-w-full items-center gap-1", arenaModelTextClass(identity.modelId))}
				title={`${identity.provider}/${identity.modelId}`}
			>
				<span className="min-w-0 text-ui font-medium [overflow-wrap:anywhere]">{arenaModelLabel(identity.modelId)}</span>
				<ArenaModelMark modelId={identity.modelId} size={14} className="shrink-0" />
			</span>
			{identity.thinking && (
				<Badge title="Thinking level" className="mono">
					{identity.thinking}
				</Badge>
			)}
		</span>
	);
}

/** A side's column head: who ran it, and whether the judge picked it or it was adopted. */
function SideHead({ side, match }: { side: ArenaSide; match: ArenaView }) {
	const candidate = match.workers?.[side];
	const picked = match.verdict === side;
	const adopted = match.adopted === side || match.adopted === "both";
	return (
		<div className="flex min-w-0 flex-col gap-1" data-arena-side={side}>
			<div className="flex min-w-0 items-start gap-1.5 max-sm:flex-col">
				<span className={cn(SIDE_BADGE, side === "A" ? "bg-accent-soft text-accent" : "bg-blue-soft text-blue")}>{side}</span>
				<span className="min-w-0 text-ui font-medium">
					{candidate ? <IdentityLine identity={candidate} /> : <span className="text-meta font-normal text-muted">Not recorded</span>}
				</span>
			</div>
			{(picked || adopted) && (
				<div className="flex flex-wrap items-center gap-1">
					{picked && <Badge variant="accent">Judge’s pick</Badge>}
					{adopted && <Badge variant="blue">Adopted</Badge>}
				</div>
			)}
		</div>
	);
}

/** One side's value of a measurement, with a bar as long as its share of the larger of the two. */
function Measure({
	value,
	max,
	format,
	color,
}: {
	value: number | undefined;
	max: number;
	format: (value: number) => string;
	color: string;
}) {
	if (value === undefined) return <span className="text-subtle">—</span>;
	const width = max > 0 && value > 0 ? Math.max(3, Math.round((value / max) * 100)) : 0;
	return (
		<div className="min-w-0">
			<span className="tnum text-ui text-ink">{format(value)}</span>
			{width > 0 && (
				<span className="mt-1 block h-1.5 w-full overflow-hidden rounded-full bg-soft" aria-hidden="true">
					<span className={cn("block h-full rounded-full", color)} style={{ width: `${width}%` }} />
				</span>
			)}
		</div>
	);
}

function MeasureRow({
	label,
	a,
	b,
	format,
}: {
	label: string;
	a: number | undefined;
	b: number | undefined;
	format: (value: number) => string;
}) {
	const max = Math.max(a ?? 0, b ?? 0);
	return (
		<tr className="border-t border-line">
			<th scope="row" className={ROW_HEAD}>
				{label}
			</th>
			<td className={CELL}>
				<Measure value={a} max={max} format={format} color="bg-accent/65" />
			</td>
			<td className={CELL}>
				<Measure value={b} max={max} format={format} color="bg-blue/65" />
			</td>
		</tr>
	);
}

function SessionCell({ side, candidate }: { side: ArenaSide; candidate: ArenaCandidate | undefined }) {
	if (!candidate?.sessionId) return <span className="text-subtle">—</span>;
	return (
		<Link
			to={`/s/${encodeURIComponent(candidate.sessionId)}`}
			aria-label={`Worker ${side} session`}
			title={candidate.sessionId}
			className={cn(LINK, "inline-flex max-w-full items-center gap-1 text-meta")}
		>
			<Icon name="children" size={14} className="shrink-0" />
			<span className="truncate">Session</span>
		</Link>
	);
}

function CommitCell({ commit }: { commit: string | undefined }) {
	if (!commit) return <span className="text-subtle">—</span>;
	return (
		<span className="mono block truncate text-meta" title={commit}>
			{shortId(commit)}
		</span>
	);
}

/** The two revealed candidates in aligned columns: the same rows under A and under B. */
function Comparison({ match }: { match: ArenaView }) {
	const A = match.workers?.A;
	const B = match.workers?.B;
	return (
		<table className="w-full table-fixed border-collapse text-left" aria-label="Candidates" data-arena-comparison="">
			<colgroup>
				<col className="w-[64px] sm:w-[96px]" />
				<col />
				<col />
			</colgroup>
			<thead>
				<tr className="border-b border-line-strong">
					<th scope="col" className="pb-2 align-bottom">
						<span className="sr-only">Measurement</span>
					</th>
					<th scope="col" className="pb-2 pl-2 align-bottom font-normal">
						<SideHead side="A" match={match} />
					</th>
					<th scope="col" className="pb-2 pl-2 align-bottom font-normal">
						<SideHead side="B" match={match} />
					</th>
				</tr>
			</thead>
			<tbody>
				<MeasureRow label="Duration" a={A?.durationMs} b={B?.durationMs} format={formatDuration} />
				<MeasureRow label="Tokens" a={A?.tokens} b={B?.tokens} format={formatCount} />
				<tr className="border-t border-line">
					<th scope="row" className={ROW_HEAD}>
						Session
					</th>
					<td className={CELL}>
						<SessionCell side="A" candidate={A} />
					</td>
					<td className={CELL}>
						<SessionCell side="B" candidate={B} />
					</td>
				</tr>
				<tr className="border-t border-line">
					<th scope="row" className={ROW_HEAD}>
						Commit
					</th>
					<td className={CELL}>
						<CommitCell commit={A?.commit} />
					</td>
					<td className={CELL}>
						<CommitCell commit={B?.commit} />
					</td>
				</tr>
			</tbody>
		</table>
	);
}

/** Before the verdict the two sides exist, but nothing about them may be shown. */
function PendingSides() {
	return (
		<div className="grid grid-cols-2 gap-3" data-arena-comparison="pending">
			{SIDES.map((side) => (
				<div
					key={side}
					className="flex min-w-0 items-center gap-2 rounded-md border border-line bg-raised px-3 py-2.5"
					data-arena-side={side}
				>
					<span className={SIDE_BADGE}>{side}</span>
					<span className="min-w-0 text-meta text-muted">Hidden until the verdict</span>
				</div>
			))}
		</div>
	);
}

function VerdictBlock({ match }: { match: ArenaView }) {
	const id = useId();
	return (
		<section aria-labelledby={id} className="min-w-0 rounded-md border border-line bg-raised p-3" data-arena-verdict="">
			<h3 id={id} className="text-meta font-medium text-subtle">
				Blind verdict
			</h3>
			{match.verdict ? (
				<>
					<p className="mt-1 text-talk font-medium text-ink">{verdictNote(match.verdict)}</p>
					{match.judge && (
						<div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-meta text-muted">
							<span>Judge</span>
							<IdentityLine identity={match.judge} />
						</div>
					)}
					{match.reason && (
						<blockquote className="mt-2 border-l-2 border-line-strong pl-3 text-talk text-muted [overflow-wrap:anywhere]">
							{match.reason}
						</blockquote>
					)}
				</>
			) : (
				<p className="mt-1 text-talk text-muted">No verdict yet. The judge votes once, blind, after testing both candidates itself.</p>
			)}
		</section>
	);
}

function AdoptionBlock({ match }: { match: ArenaView }) {
	const id = useId();
	const disagreement = arenaDisagreement(match);
	return (
		<section aria-labelledby={id} className="min-w-0 rounded-md border border-line bg-raised p-3" data-arena-adoption="">
			<h3 id={id} className="text-meta font-medium text-subtle">
				Adoption
			</h3>
			{match.adopted ? (
				<>
					<p className="mt-1 text-talk font-medium text-ink">{adoptionNote(match.adopted)}</p>
					{match.repaired !== undefined && (
						<div className="mt-1.5 flex flex-wrap items-center gap-1">
							{match.repaired ? (
								<Badge variant="yellow" title="The adopted changes needed repair while they were integrated">
									Repaired
								</Badge>
							) : (
								<Badge title="The adopted changes went in as the worker delivered them">No repairs</Badge>
							)}
						</div>
					)}
					{disagreement && (
						<div className="mt-2" data-arena-disagreement="">
							<Callout tone="yellow" title="Adoption differs from the blind verdict">
								{disagreement}
							</Callout>
						</div>
					)}
				</>
			) : (
				<p className="mt-1 text-talk text-muted">
					{match.phase === "verdict"
						? "Not reported yet. The coordinator records what it integrated after reviewing the revealed candidates."
						: "Nothing can be adopted before the verdict."}
				</p>
			)}
		</section>
	);
}

function MatchDetail({ match, onBack }: { match: ArenaView; onBack?: () => void }) {
	const titleId = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const revealed = arenaRevealed(match.phase);
	const focusOnMount = Boolean(onBack);
	// On a narrow screen this detail took the list's place, so the keyboard follows the reader there.
	useEffect(() => {
		if (focusOnMount) heading.current?.focus();
	}, [focusOnMount]);
	return (
		<section aria-labelledby={titleId} className="min-w-0" data-arena-detail={match.matchId}>
			{onBack && (
				<Button type="button" variant="secondary" onClick={onBack} data-arena-back="" className="px-2 text-meta">
					<Icon name="arrowLeft" size={14} />
					All matches
				</Button>
			)}
			<h2
				ref={heading}
				id={titleId}
				tabIndex={onBack ? -1 : undefined}
				className={cn("text-heading font-semibold [overflow-wrap:anywhere]", onBack && "mt-3")}
			>
				{taskOf(match)}
			</h2>
			<div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted">
				<span className="inline-flex min-w-0 items-center gap-1" title={match.project ?? undefined}>
					<Icon name="folder" size={14} className="shrink-0" />
					<span className="min-w-0 truncate">{match.project ?? "No project"}</span>
				</span>
				{match.category && (
					<span className="inline-flex min-w-0 items-center gap-1" title={match.category}>
						<Icon name="tag" size={14} className="shrink-0" />
						<span className="min-w-0 truncate">{match.category}</span>
					</span>
				)}
				{match.startedAt && (
					<span className="tnum" title={formatDateTime(match.startedAt)}>
						{formatDateTime(match.startedAt)} · {formatRelative(match.startedAt)}
					</span>
				)}
				<span className="mono text-meta" title={`Match ${match.matchId}`} data-arena-match-id={match.matchId}>
					{shortId(match.matchId)}
				</span>
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-1.5">
				<StatusPills match={match} />
				{match.sessionId && (
					<Link
						to={`/s/${encodeURIComponent(match.sessionId)}`}
						title={match.sessionId}
						className={cn(LINK, "inline-flex items-center gap-1 text-meta")}
					>
						<Icon name="parent" size={14} className="shrink-0" />
						Parent session
					</Link>
				)}
			</div>
			{match.phase === "failed" ? (
				<div className="mt-4">
					<Callout tone="red" title={statusLabel(match)}>
						{failureNote(match.failure)} No verdict was recorded, and there is no winner.
					</Callout>
				</div>
			) : match.phase === "unknown" ? (
				<p className="mt-4 text-talk text-muted">{stageNote(match)}</p>
			) : (
				<>
					{!revealed && <p className="mt-4 text-talk text-muted">{stageNote(match)}</p>}
					<div className="mt-5">{revealed ? <Comparison match={match} /> : <PendingSides />}</div>
					<div className="mt-4 grid gap-3 sm:grid-cols-2">
						<VerdictBlock match={match} />
						<AdoptionBlock match={match} />
					</div>
				</>
			)}
		</section>
	);
}

export function ArenaPage() {
	const api = useApi();
	const [params, setParams] = useSearchParams();
	const wide = useMediaQuery(SPLIT_QUERY);
	const scrollRoot = useScrollRoot();
	const listRef = useRef<HTMLUListElement>(null);
	const panesRef = useRef<HTMLDivElement>(null);
	/** Set when the list comes back in place of a narrow detail, so the row of that match can take the focus again. */
	const focusRow = useRef(false);
	const status = statusOf(params.get("status"));
	const query = params.get("q") ?? "";
	const wanted = params.get("match");
	/** On a narrow screen the selected match takes the list's place until the list is asked for again. */
	const [detailOpen, setDetailOpen] = useState(() => wanted !== null);

	const matches = useInfiniteQuery({
		queryKey: ["arena-matches"],
		queryFn: async ({ pageParam }) => readArenaPage(await api.arenaMatches(pageParam)),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (last) => last.nextCursor ?? undefined,
	});

	const rankings = matches.data?.pages[0]?.rankings;
	const loaded = useMemo(() => {
		const seen = new Set<string>();
		const items: ArenaView[] = [];
		let unreadable = 0;
		for (const page of matches.data?.pages ?? []) {
			unreadable += page.unreadable;
			for (const match of page.items) {
				// A match that moved between pages arrives twice; the first copy is the newer one.
				if (seen.has(match.matchId)) continue;
				seen.add(match.matchId);
				items.push(match);
			}
		}
		return { items, unreadable };
	}, [matches.data]);

	// The overview counts what the search leaves, so it shows where the matches that answer to it are.
	const searched = useMemo(() => loaded.items.filter((match) => arenaMatchesQuery(match, query)), [loaded, query]);
	const visible = useMemo(() => (status === "all" ? searched : searched.filter((match) => match.phase === status)), [searched, status]);
	const selected = visible.find((match) => match.matchId === wanted) ?? (wide ? visible[0] : undefined);
	// Wide screens show both; a narrow one shows the list, or the selected match in its place.
	const showDetail = wide || (detailOpen && selected !== undefined);
	const showList = wide || !showDetail;
	const refreshing = matches.isFetching && !matches.isFetchingNextPage;
	const isUnsupported = matches.isError && matches.error instanceof ApiError && matches.error.status === 404;

	useEffect(() => {
		if (!focusRow.current || !showList) return;
		focusRow.current = false;
		const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-arena-match]") ?? [])];
		rows.find((row) => row.dataset.arenaMatch === wanted)?.focus();
	}, [showList, wanted]);

	const update = (changes: Record<string, string | null>) =>
		setParams(
			(previous) => {
				const next = new URLSearchParams(previous);
				for (const [key, value] of Object.entries(changes)) {
					if (value === null || value === "") next.delete(key);
					else next.set(key, value);
				}
				return next;
			},
			{ replace: true },
		);

	const select = (matchId: string) => {
		update({ match: matchId });
		setDetailOpen(true);
		// On desktop keep the rankings above the viewport when switching between long details.
		if (!wide) scrollRoot?.scrollTo({ top: 0 });
		else if (scrollRoot && panesRef.current) {
			const offset = panesRef.current.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top;
			if (offset < 0) scrollRoot.scrollTo({ top: scrollRoot.scrollTop + offset - 24 });
		}
	};

	const back = () => {
		focusRow.current = true;
		setDetailOpen(false);
		scrollRoot?.scrollTo({ top: 0 });
	};

	const onListKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const rows = [...(listRef.current?.querySelectorAll<HTMLButtonElement>("button[data-arena-match]") ?? [])];
		const at = rows.indexOf(document.activeElement as HTMLButtonElement);
		const next = at < 0 ? undefined : rows[at + (event.key === "ArrowDown" ? 1 : -1)];
		if (!next) return;
		event.preventDefault();
		next.focus();
	};

	const countOf = (key: StatusFilter) => (key === "all" ? searched.length : searched.filter((match) => match.phase === key).length);

	return (
		<Page className="pb-24">
			<div data-arena-page="">
				<div className="flex items-center justify-between gap-3">
					<div className="min-w-0">
						<PageTitle>Arena</PageTitle>
						<p className="mt-1.5 hidden text-talk text-muted sm:block">Compare Foreman’s blind verdicts with the changes it integrated.</p>
					</div>
					<Button
						type="button"
						variant="secondary"
						onClick={() => void matches.refetch()}
						disabled={matches.isFetching}
						aria-busy={matches.isFetching}
						data-arena-refresh=""
					>
						<Icon name="refresh" size={14} />
						{matches.isPending ? "Loading…" : refreshing ? "Refreshing…" : "Refresh"}
					</Button>
				</div>

				{matches.isPending ? (
					<div className="mt-5" role="status" aria-busy="true" aria-label="Loading matches">
						<Skeleton className="h-11 w-full" />
						<div className="mt-5 grid gap-6 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)]">
							<div className="space-y-2">
								{[0, 1, 2, 3, 4].map((row) => (
									<Skeleton key={row} className="h-16 w-full" />
								))}
							</div>
							<Skeleton className="h-72 w-full" />
						</div>
					</div>
				) : isUnsupported && loaded.items.length === 0 ? (
					<div className="mt-5" data-state="unsupported" data-arena-upgrade="">
						<EmptyState title="Arena is not available on this server" visual={<Icon name="arena" size={28} className="text-subtle" />}>
							<p className="mx-auto max-w-[54ch]">
								This Pika server does not expose the Arena endpoint yet. Upgrade your server to view Foreman Arena standings and match
								history.
							</p>
							<Button type="button" variant="secondary" onClick={() => void matches.refetch()} className="mt-4">
								Check again
							</Button>
						</EmptyState>
					</div>
				) : matches.isError && loaded.items.length === 0 ? (
					<div className="mt-5">
						<ErrorState error={matches.error} onRetry={() => void matches.refetch()} />
					</div>
				) : loaded.items.length === 0 ? (
					<EmptyState title="No Arena matches yet" visual={<Icon name="arena" size={28} className="text-subtle" />}>
						<p className="mx-auto max-w-[54ch]">
							Use <code className="code-chip">/foreman</code> with two or more workers. Matches appear here when your device syncs the
							session.
						</p>
					</EmptyState>
				) : (
					<>
						{showList && rankings && <ArenaRankings rankings={rankings} />}
						{showList && (
							<div
								role="group"
								aria-label="Filter by status"
								className="mt-4 grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6"
								data-arena-overview=""
							>
								{STATUSES.map(([key, label]) => (
									<Pressable
										key={key}
										type="button"
										aria-pressed={status === key}
										aria-label={`${label}: ${countOf(key)}`}
										onClick={() => update({ status: key === "all" ? null : key })}
										data-arena-status={key}
										className={cn(
											"flex h-7 min-w-0 items-center justify-between gap-2 rounded-sm px-2.5 text-left transition-colors duration-150",
											status === key ? "bg-accent-soft font-medium text-ink" : "bg-soft text-muted hover:bg-hover hover:text-ink",
										)}
									>
										<span className="min-w-0 truncate text-meta">{label}</span>
										<span className="tnum shrink-0 text-ui font-semibold text-ink">{countOf(key)}</span>
									</Pressable>
								))}
							</div>
						)}
						{showList && (
							<p className="mt-2 text-meta text-subtle">
								{plural(loaded.items.length, "match", "matches")} loaded, newest first
								{visible.length !== loaded.items.length ? ` · ${visible.length} shown` : ""}
								{matches.hasNextPage ? " · more available" : ""}
							</p>
						)}

						<div ref={panesRef} className="mt-4 grid gap-6 lg:grid-cols-[minmax(0,360px)_minmax(0,1fr)] lg:items-start">
							{showList && (
								<section aria-label="Matches" className="min-w-0 lg:sticky lg:top-6">
									<label className="mb-2 flex h-7 min-w-0 items-center gap-1.5 rounded-sm border border-line-strong bg-raised px-2.5 text-muted transition-colors duration-150 focus-within:border-blue-glyph">
										<Icon name="search" size={14} className="shrink-0" />
										<Input
											type="search"
											value={query}
											onChange={(event) => update({ q: event.target.value || null })}
											placeholder="Filter by task, project, or model"
											aria-label="Filter matches by task, project, or model"
											data-arena-search=""
											className="min-w-0 flex-1 border-0 bg-transparent shadow-none focus:shadow-none"
										/>
									</label>
									{visible.length === 0 ? (
										<div className="border-t border-line py-10 text-center" data-state="no-results">
											<p className="text-talk font-medium">No matches match these filters</p>
											<p className="mx-auto mt-1 max-w-[40ch] text-meta text-muted">Try another status, or clear the search.</p>
											<Button type="button" variant="secondary" onClick={() => update({ status: null, q: null })} className="mt-3">
												Clear filters
											</Button>
										</div>
									) : (
										<div className="lg:max-h-[max(12rem,calc(100dvh-20rem))] lg:overflow-y-auto">
											<ul ref={listRef} onKeyDown={onListKeyDown} className="border-t border-line" data-arena-list="">
												{visible.map((match) => (
													<MatchRow key={match.matchId} match={match} selected={match.matchId === selected?.matchId} onSelect={select} />
												))}
											</ul>
										</div>
									)}
									{matches.hasNextPage && (
										<Button
											type="button"
											variant="secondary"
											disabled={matches.isFetching}
											onClick={() => void matches.fetchNextPage()}
											className="mt-3 w-full"
										>
											{matches.isFetchingNextPage ? "Loading…" : "Load more"}
										</Button>
									)}
									{matches.isError && (
										<div
											role="alert"
											className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-red/25 bg-red-soft px-3 py-2 text-meta text-red"
										>
											<span className="min-w-0">Couldn’t load matches: {errorMessage(matches.error)}</span>
											<Pressable
												type="button"
												onClick={() => void (matches.isFetchNextPageError ? matches.fetchNextPage() : matches.refetch())}
												className="shrink-0 font-medium underline hover:no-underline"
											>
												Try again
											</Pressable>
										</div>
									)}
									{loaded.unreadable > 0 && (
										<p role="note" className="mt-2 text-meta text-muted">
											{plural(loaded.unreadable, "entry", "entries")} in the server’s answer carried no match id and{" "}
											{loaded.unreadable === 1 ? "is" : "are"} not listed.
										</p>
									)}
								</section>
							)}
							{showDetail && selected && <MatchDetail match={selected} onBack={wide ? undefined : back} />}
						</div>
					</>
				)}
			</div>
		</Page>
	);
}
