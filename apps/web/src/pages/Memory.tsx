import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PikaLogo } from "../components/icons";
import { BUTTON, ConfirmDialog, cx, EmptyState, ErrorState, Page, PageTitle, Pill, Segmented, Skeleton, SkeletonLines, Toggle } from "../components/ui";
import { ApiError, apiErrorCode, useApi } from "../lib/api";
import { formatCount, formatDateTime, formatRelative, plural } from "../lib/format";
import type {
	MemoryBatch,
	MemoryBatchChange,
	MemoryNote,
	MemoryProvenance,
	MemoryRevision,
	MemoryScopeSummary,
	MemorySource,
	MemoryTier,
} from "../lib/types";

const LINK = "text-accent underline decoration-accent/35 underline-offset-[3px] hover:decoration-accent";
const DEFAULT_LIMIT_LINES = 200;

type TierFilter = "all" | MemoryTier;

const TIER_OPTIONS: readonly (readonly [TierFilter, string])[] = [
	["all", "All"],
	["pinned", "Pinned"],
	["archival", "Archival"],
];

type BudgetState = "ok" | "warn" | "over";

const BUDGET_BAR: Record<BudgetState, string> = {
	ok: "bg-accent/65",
	warn: "bg-yellow-glyph",
	over: "bg-red-glyph",
};

const BUDGET_TEXT: Record<BudgetState, string> = {
	ok: "text-muted",
	warn: "text-yellow",
	over: "text-red",
};

function noteTier(tier: MemoryTier | undefined): MemoryTier {
	return tier ?? "pinned";
}

function formatInt(n: number): string {
	return n.toLocaleString("en-US");
}

interface ScopeBudgetInfo {
	bytesLabel?: string;
	linesLabel?: string;
	rowLabel: string;
	summary: string;
	percent: number;
	state: BudgetState;
}

/** A room reads as the chatroom list shows it. */
function scopeName(scope: MemoryScopeSummary): string {
	return scope.kind === "room" ? `#${scope.label}` : scope.label;
}

function scopeBudget(scope: MemoryScopeSummary): ScopeBudgetInfo | null {
	// The byte limit differs by kind, so bytes show only against the limit the server names.
	const hasBytes = scope.indexBytes !== undefined && scope.limitBytes !== undefined;
	const hasLines = scope.indexLines !== undefined;
	if (!hasBytes && !hasLines) return null;

	const limitLines = scope.limitLines ?? DEFAULT_LIMIT_LINES;

	const byteRatio = hasBytes && scope.limitBytes! > 0 ? scope.indexBytes! / scope.limitBytes! : 0;
	const lineRatio = hasLines && limitLines > 0 ? scope.indexLines! / limitLines : 0;
	const ratio = Math.max(byteRatio, lineRatio);

	const bytesLabel = hasBytes ? `${formatInt(scope.indexBytes!)} / ${formatInt(scope.limitBytes!)} B` : undefined;
	const linesLabel = hasLines ? `${formatInt(scope.indexLines!)} / ${formatInt(limitLines)} lines` : undefined;
	const rowLabel = lineRatio > byteRatio && linesLabel ? linesLabel : (bytesLabel ?? linesLabel!);
	const summary = [bytesLabel, linesLabel].filter(Boolean).join(" · ");
	const state: BudgetState = ratio > 1 ? "over" : ratio >= 0.8 ? "warn" : "ok";
	const percent = Math.min(100, Math.max(0, ratio * 100));

	return { bytesLabel, linesLabel, rowLabel, summary, percent, state };
}

function scopeCountLabel(scope: MemoryScopeSummary): string {
	if ((scope.archivalCount ?? 0) > 0) {
		const pinned = scope.pinnedCount ?? Math.max(0, scope.noteCount - scope.archivalCount!);
		return `${formatCount(pinned)} pinned · ${formatCount(scope.archivalCount!)} archival`;
	}
	return plural(scope.noteCount, "note");
}

function ArchivalPill({ tier }: { tier: MemoryTier | undefined }) {
	if (noteTier(tier) !== "archival") return null;
	return (
		<Pill tone="yellow" title="Archival note: searchable, not pinned in the prompt index">
			archival
		</Pill>
	);
}

/** A time as a relative phrase, with the exact time on hover. */
function When({ at }: { at: string | null }) {
	return (
		<span className="tnum" title={at ? formatDateTime(at) : undefined}>
			{formatRelative(at)}
		</span>
	);
}

function SessionLink({ id }: { id: string | null }) {
	if (!id) return null;
	return (
		<Link to={`/s/${encodeURIComponent(id)}`} className={LINK}>
			Session →
		</Link>
	);
}

const PROVENANCE: Record<MemoryProvenance, string> = {
	agent: "Saved by an agent",
	dream: "Saved by a dream",
	owner: "Restored when you undid a dream",
};

function Provenance({ value }: { value: MemoryProvenance }) {
	return (
		<span data-provenance={value}>
			<Pill tone={value === "dream" ? "yellow" : "neutral"} title={PROVENANCE[value]}>
				{value}
			</Pill>
		</span>
	);
}

/** The session entries a note was drawn from, each linked to its place in the session. */
function Sources({ sources }: { sources: MemorySource[] | undefined }) {
	if (!sources?.length) return null;
	return (
		<div className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px] text-muted">
			<span>Sources</span>
			<ul aria-label="Sources" className="contents">
				{sources.map((source) => (
					<li key={`${source.sessionId}:${source.seq}`} className="min-w-0">
						<Link to={`/s/${encodeURIComponent(source.sessionId)}?seq=${source.seq}`} className={cx(LINK, "mono break-all")}>
							{source.sessionId} #{source.seq}
						</Link>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Note text as written: plain text with its line breaks, never markup. */
function Body({ text }: { text: string }) {
	if (!text) return <div className="text-[13px] text-muted">No body</div>;
	return <div className="text-[13.5px] leading-[1.55] break-words whitespace-pre-wrap">{text}</div>;
}

function ScopeRow({ scope, selected }: { scope: MemoryScopeSummary; selected: boolean }) {
	const budget = scopeBudget(scope);
	return (
		<Link
			to={{ search: `?${new URLSearchParams({ scope: scope.key })}` }}
			aria-current={selected ? "true" : undefined}
			title={scope.key}
			className={cx(
				"relative block rounded-sm px-2.5 py-2 text-[13px] leading-5 transition-colors duration-100",
				selected
					? "bg-accent-soft text-ink before:absolute before:inset-y-1.5 before:left-0 before:w-[2px] before:rounded-full before:bg-accent"
					: "text-ink hover:bg-hover",
			)}
			data-memory-scope={scope.key}
		>
			<span className="flex min-w-0 items-center gap-2">
				<span className={cx("min-w-0 flex-1 truncate text-[13px]", selected ? "font-semibold" : "font-medium")}>{scopeName(scope)}</span>
				<Pill>{scope.kind}</Pill>
			</span>
			<span className="flex min-w-0 items-center gap-x-3 text-[12px] text-muted">
				<span className="tnum">{scopeCountLabel(scope)}</span>
				<span className="ml-auto text-subtle">{scope.updatedAt ? <When at={scope.updatedAt} /> : "never updated"}</span>
			</span>
			{budget && (
				<span
					className="mt-1.5 flex items-center gap-2 text-[11px]"
					data-scope-budget=""
					data-budget-state={budget.state}
					title={`Pinned index: ${budget.summary}`}
				>
					<span className="h-[3px] flex-1 overflow-hidden rounded-full bg-line" aria-hidden="true">
						<span className={cx("block h-full rounded-full", BUDGET_BAR[budget.state])} style={{ width: `${budget.percent}%` }} />
					</span>
					<span className={cx("tnum shrink-0", BUDGET_TEXT[budget.state])}>{budget.rowLabel}</span>
				</span>
			)}
		</Link>
	);
}

function RevisionRow({ revision }: { revision: MemoryRevision }) {
	const tier = noteTier(revision.tier);
	return (
		<li className="border-b border-line py-1.5 last:border-b-0" data-revision={revision.revision} data-action={revision.action} data-tier={tier}>
			<div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-muted">
				<Pill tone={revision.action === "forget" ? "red" : revision.action === "revert" ? "yellow" : "neutral"}>{revision.action}</Pill>
				<span className="tnum">Revision {revision.revision}</span>
				<When at={revision.at} />
				<Pill>{revision.category}</Pill>
				<ArchivalPill tier={revision.tier} />
				<Provenance value={revision.provenance} />
				{revision.batchId && (
					<span>
						Batch <span className="mono">{revision.batchId}</span>
					</span>
				)}
				<span className="ml-auto">
					<SessionLink id={revision.sessionId} />
				</span>
			</div>
			<div className="mt-1 text-[13.5px] font-medium">{revision.title}</div>
			<div className="text-[13px] text-muted">{revision.hook}</div>
			<div className="mt-1">
				<Body text={revision.body} />
			</div>
			{revision.reason && <div className="mt-1 text-[12.5px] text-muted">Reason: {revision.reason}</div>}
			<div className="mt-1">
				<Sources sources={revision.sources} />
			</div>
		</li>
	);
}

/** A note's history, loaded when it is opened. */
function NoteHistory({ id }: { id: string }) {
	const api = useApi();
	const revisions = useQuery({ queryKey: ["memory-revisions", id], queryFn: () => api.memoryRevisions(id) });
	if (revisions.isPending) return <SkeletonLines lines={2} />;
	if (revisions.isError) return <ErrorState error={revisions.error} onRetry={() => void revisions.refetch()} />;
	if (revisions.data.revisions.length === 0) return <div className="py-1 text-[13px] text-muted">No revisions</div>;
	return (
		<ol aria-label="Revisions" data-revisions={id}>
			{revisions.data.revisions.map((revision) => (
				<RevisionRow key={revision.revision} revision={revision} />
			))}
		</ol>
	);
}

function NoteRow({ note }: { note: MemoryNote }) {
	const tier = noteTier(note.tier);
	return (
		<article className="border-b border-line py-3 last:border-b-0" aria-labelledby={`memory-note-${note.id}`} data-memory-note={note.id} data-tier={tier}>
			<div className="flex min-w-0 flex-wrap items-center gap-2">
				<Pill>{note.category}</Pill>
				<ArchivalPill tier={note.tier} />
				<h3 id={`memory-note-${note.id}`} className="min-w-0 flex-1 text-[14.5px] font-semibold break-words">
					{note.title}
				</h3>
				<span className="mono shrink-0 text-[11.5px] text-muted">{note.id}</span>
			</div>
			<div className="mt-0.5 text-[13.5px] text-muted">{note.hook}</div>
			<div className="mt-2">
				<Body text={note.body} />
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-muted">
				<Provenance value={note.provenance} />
				<span className="tnum">Revision {note.revision}</span>
				<span>
					Updated <When at={note.updatedAt} />
				</span>
				<SessionLink id={note.sessionId} />
			</div>
			<div className="mt-1">
				<Sources sources={note.sources} />
			</div>
			<Toggle className="mt-1.5 text-[13px]" label={<span className="text-muted">History</span>}>
				<NoteHistory id={note.id} />
			</Toggle>
		</article>
	);
}

function changeLabel(change: MemoryBatchChange): string {
	if (change.action === "forget") return "forgotten";
	return change.created ? "created" : "updated";
}

/** Why an undo failed; a conflict names the notes changed since the batch, by title where the batch knows it. */
function undoError(batch: MemoryBatch, cause: unknown): string {
	if (apiErrorCode(cause) === "revert_conflict") {
		const body = (cause as ApiError).body as { details?: { notes?: unknown } };
		const notes = Array.isArray(body.details?.notes) ? body.details.notes.map(String) : [];
		const names = notes.map((id) => {
			const title = batch.changes.find((change) => change.noteId === id)?.title;
			return title ? `“${title}” (${id})` : id;
		});
		const which = names.length ? `${names.join(", ")} ${names.length === 1 ? "has" : "have"}` : "Some of its notes have";
		return `Could not undo this dream: ${which} changed since. Nothing was restored.`;
	}
	return `Could not undo this dream: ${cause instanceof Error ? cause.message : String(cause)}`;
}

function BatchRow({ batch, busy, error, onUndo }: { batch: MemoryBatch; busy: boolean; error: string | undefined; onUndo: () => void }) {
	return (
		<li className="border-b border-line py-3 last:border-b-0" data-memory-batch={batch.id} data-reverted={batch.revertedAt ? "true" : "false"}>
			<div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px] text-muted">
				<Pill title={batch.mode === "auto" ? "Dreamt on its own after the sessions went idle" : "Dreamt on request"}>{batch.mode}</Pill>
				<When at={batch.at} />
				{batch.dreamSessionId && (
					<Link to={`/s/${encodeURIComponent(batch.dreamSessionId)}`} className={LINK}>
						Dream session →
					</Link>
				)}
				<span className="ml-auto flex items-center gap-2">
					{batch.revertedAt ? (
						<span data-batch-reverted="">
							Reverted <When at={batch.revertedAt} />
						</span>
					) : (
						<button
							type="button"
							onClick={onUndo}
							disabled={busy}
							className={cx(BUTTON.quiet, "!px-2")}
							aria-label={`Undo the dream of ${formatDateTime(batch.at)}`}
						>
							Undo
						</button>
					)}
				</span>
			</div>
			{batch.summary ? (
				<div className="mt-1 text-[13.5px] leading-[1.55] break-words whitespace-pre-wrap">{batch.summary}</div>
			) : (
				<div className="mt-1 text-[13px] text-muted">No summary</div>
			)}
			{batch.sessions.length > 0 && (
				<div className="mt-1 flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px] text-muted">
					<span>Consolidated {plural(batch.sessions.length, "session")}</span>
					<ul aria-label="Consolidated sessions" className="contents">
						{batch.sessions.map((id) => (
							<li key={id} className="min-w-0">
								<Link to={`/s/${encodeURIComponent(id)}`} className={cx(LINK, "mono break-all")}>
									{id}
								</Link>
							</li>
						))}
					</ul>
				</div>
			)}
			{batch.changes.length > 0 && (
				<ul aria-label="Changes" className="mt-1.5">
					{batch.changes.map((change) => (
						<li
							key={`${change.noteId}:${change.revision}`}
							className="flex min-w-0 items-center gap-2 py-0.5 text-[13px]"
							data-change={change.noteId}
							data-action={changeLabel(change)}
						>
							<Pill tone={change.action === "forget" ? "red" : "neutral"}>{changeLabel(change)}</Pill>
							<span className="min-w-0 flex-1 truncate" title={change.title}>
								{change.title}
							</span>
							<span className="tnum shrink-0 text-[12px] text-muted">Revision {change.revision}</span>
							<span className="mono shrink-0 text-[11.5px] text-muted">{change.noteId}</span>
						</li>
					))}
				</ul>
			)}
			{error && (
				<div role="alert" className="mt-1.5 text-[13px] text-red">
					{error}
				</div>
			)}
		</li>
	);
}

/** The scope's dream batches, newest first. Undoing one is the only change this page makes. */
function ScopeDreams({ scope }: { scope: MemoryScopeSummary }) {
	const api = useApi();
	const queryClient = useQueryClient();
	const queryKey = ["memory-batches", scope.key];
	const batches = useQuery({ queryKey, queryFn: () => api.memoryBatches(scope.key) });
	const [undoing, setUndoing] = useState<MemoryBatch | null>(null);
	const [busy, setBusy] = useState(false);
	const [errors, setErrors] = useState<Record<string, string>>({});

	const undo = async (batch: MemoryBatch) => {
		setBusy(true);
		setErrors(({ [batch.id]: _cleared, ...rest }) => rest);
		try {
			const result = await api.revertMemoryBatch(batch.id);
			if (result?.batch) {
				queryClient.setQueryData<{ batches: MemoryBatch[] }>(queryKey, (data) =>
					data && { ...data, batches: data.batches.map((item) => (item.id === batch.id ? result.batch : item)) },
				);
			}
		} catch (cause) {
			// Already reverted elsewhere: the refetch shows it so.
			if (apiErrorCode(cause) !== "already_reverted") setErrors((current) => ({ ...current, [batch.id]: undoError(batch, cause) }));
		} finally {
			setBusy(false);
			setUndoing(null);
			// A batch may touch user notes too, so every scope's notes, histories, and counts refetch.
			for (const key of ["memory-batches", "memory-notes", "memory-revisions", "memory-scopes"]) {
				void queryClient.invalidateQueries({ queryKey: [key] });
			}
		}
	};

	const notes = undoing ? new Set(undoing.changes.map((change) => change.noteId)).size : 0;
	return (
		<section aria-labelledby="memory-dreams-title" className="mt-10" data-memory-dreams={scope.key}>
			<div className="flex min-h-7 items-center border-b border-line-strong pb-1.5">
				<h3 id="memory-dreams-title" className="text-[14.5px] font-semibold">
					Dreams
				</h3>
			</div>
			{batches.isPending ? (
				<div className="pt-3">
					<SkeletonLines lines={2} />
				</div>
			) : batches.isError ? (
				<ErrorState error={batches.error} onRetry={() => void batches.refetch()} />
			) : batches.data.batches.length === 0 ? (
				<EmptyState title="No dreams">
					{scope.kind === "user"
						? "Dreams run for projects; one that changes user notes is listed under its project."
						: "No dream has consolidated this project’s sessions yet."}
				</EmptyState>
			) : (
				<ol aria-label="Dream batches">
					{batches.data.batches.map((batch) => (
						<BatchRow key={batch.id} batch={batch} busy={busy} error={errors[batch.id]} onUndo={() => setUndoing(batch)} />
					))}
				</ol>
			)}
			{undoing && (
				<ConfirmDialog
					title="Undo this dream?"
					confirmLabel="Undo"
					locked={busy}
					onConfirm={() => void undo(undoing)}
					onCancel={() => setUndoing(null)}
				>
					<div data-dialog="undo-dream">
						This restores the {plural(notes, "note")} it changed to how {notes === 1 ? "it was" : "they were"} before: notes it
						created are forgotten, notes it updated get their previous text, and notes it forgot come back. Each restore is a new
						revision, so the history keeps both. The sessions it consolidated are not dreamt again.
					</div>
				</ConfirmDialog>
			)}
		</section>
	);
}

function ScopeNotes({ scope }: { scope: MemoryScopeSummary | undefined }) {
	const api = useApi();
	const key = scope?.key ?? "";
	const notes = useQuery({ queryKey: ["memory-notes", key], queryFn: () => api.memoryNotes(key), enabled: scope !== undefined });
	const [tierFilter, setTierFilter] = useState<TierFilter>("all");
	if (!scope || (notes.error instanceof ApiError && notes.error.status === 404)) {
		return <EmptyState title="No such scope">It may have been deleted with its project or chatroom.</EmptyState>;
	}
	const budget = scopeBudget(scope);
	const allNotes = notes.data?.notes ?? [];
	const loadedArchivalCount = allNotes.filter((note) => noteTier(note.tier) === "archival").length;
	const loadedPinnedCount = allNotes.length - loadedArchivalCount;
	const hasArchival = (scope.archivalCount ?? 0) > 0 || loadedArchivalCount > 0;
	const activeTier: TierFilter = hasArchival ? tierFilter : "all";
	const visibleNotes = activeTier === "all" ? allNotes : allNotes.filter((note) => noteTier(note.tier) === activeTier);
	const displayPinnedCount = notes.data ? loadedPinnedCount : (scope.pinnedCount ?? Math.max(0, scope.noteCount - (scope.archivalCount ?? 0)));
	const displayArchivalCount = notes.data ? loadedArchivalCount : (scope.archivalCount ?? 0);
	return (
		<section aria-labelledby="memory-scope-title" data-memory-notes={scope.key}>
			<div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line-strong pb-1.5">
				<h2 id="memory-scope-title" className="text-[16px] font-semibold">
					{scopeName(scope)}
				</h2>
				<Pill>{scope.kind}</Pill>
				<span className="mono min-w-0 truncate text-[12px] text-subtle">{scope.key}</span>
				{budget && (
					<span
						className="ml-auto flex shrink-0 items-center gap-2 text-[12px]"
						data-scope-budget-header=""
						data-budget-state={budget.state}
						title={`Pinned index: ${budget.summary}`}
					>
						<span className="h-[3px] w-16 overflow-hidden rounded-full bg-line" aria-hidden="true">
							<span className={cx("block h-full rounded-full", BUDGET_BAR[budget.state])} style={{ width: `${budget.percent}%` }} />
						</span>
						<span className={cx("tnum", BUDGET_TEXT[budget.state])}>{budget.summary}</span>
					</span>
				)}
			</div>
			{hasArchival && (
				<div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2" data-tier-filter="">
					<Segmented label="Note tier" size="sm" value={activeTier} onChange={setTierFilter} options={TIER_OPTIONS} />
					<span className="tnum text-[12px] text-muted">
						{formatCount(displayPinnedCount)} pinned · {formatCount(displayArchivalCount)} archival
					</span>
				</div>
			)}
			{notes.isPending ? (
				<div className="pt-3">
					<SkeletonLines lines={4} />
				</div>
			) : notes.isError ? (
				<ErrorState error={notes.error} onRetry={() => void notes.refetch()} />
			) : allNotes.length === 0 ? (
				<EmptyState title="No notes">Agents haven’t saved notes to this scope, or have forgotten them all.</EmptyState>
			) : visibleNotes.length === 0 ? (
				<EmptyState title={activeTier === "pinned" ? "No pinned notes" : "No archival notes"}>
					Switch the tier filter to view the other notes in this scope.
				</EmptyState>
			) : (
				<div>
					{visibleNotes.map((note) => (
						<NoteRow key={note.id} note={note} />
					))}
				</div>
			)}
			{scope.kind !== "room" && <ScopeDreams scope={scope} />}
		</section>
	);
}

/** The agents' memory, read-only but for undoing a dream: notes change only through the agents and dreams that write them. */
export function MemoryPage() {
	const api = useApi();
	const [params] = useSearchParams();
	const scopes = useQuery({ queryKey: ["memory-scopes"], queryFn: () => api.memoryScopes() });
	const items = scopes.data?.scopes ?? [];
	const selectedKey = params.get("scope") ?? items[0]?.key ?? "";
	const selected = items.find((scope) => scope.key === selectedKey);
	return (
		<Page className="pb-24">
			<div data-memory-page="">
				<PageTitle>Memory</PageTitle>
				<p className="mt-2 max-w-[70ch] text-[14px] text-muted">Notes your agents keep for you, for each project, and for each chatroom. Agents save and forget them, and dreams consolidate yours and the projects’ from recent sessions; this page shows them and can undo a dream.</p>
				{scopes.isPending ? (
					<div className="mt-6" aria-busy="true" aria-label="Loading memory">
						{[0, 1, 2].map((i) => (
							<div key={i} className="border-b border-line px-1.5 py-2">
								<Skeleton className="h-4 w-1/3" />
								<Skeleton className="mt-1.5 h-3 w-1/5" />
							</div>
						))}
					</div>
				) : scopes.isError ? (
					<ErrorState error={scopes.error} onRetry={() => void scopes.refetch()} />
				) : items.length === 0 ? (
					<EmptyState title="No memory yet" visual={<PikaLogo size={40} />}>
						Scopes appear here once an agent saves its first note.
					</EmptyState>
				) : (
					<div className="mt-6 gap-8 lg:grid lg:grid-cols-[276px_minmax(0,1fr)]">
						<nav aria-label="Memory scopes" className="self-start rounded-md border border-line bg-sidebar p-2 max-lg:mb-8">
							<div className="border-b border-line px-2.5 pb-1.5 text-[11.5px] font-semibold tracking-[0.04em] text-muted uppercase">Scopes</div>
							<div className="mt-1 space-y-0.5">
								{items.map((scope) => (
									<ScopeRow key={scope.key} scope={scope} selected={scope.key === selectedKey} />
								))}
							</div>
						</nav>
						<ScopeNotes key={selectedKey} scope={selected} />
					</div>
				)}
			</div>
		</Page>
	);
}
