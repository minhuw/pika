import { useInfiniteQuery, useQueries, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useScrollRoot } from "../components/Layout";
import { Markdown } from "../components/Markdown";
import { Badge, cn, EmptyState, ErrorState, Skeleton, SkeletonLines } from "../components/ui";
import { useApi } from "../lib/api";
import { dataId } from "../lib/dataId";
import { formatCost, formatDateTime, formatDuration, plural } from "../lib/format";
import { useShortcuts } from "../lib/keyboard";
import type { EntriesPage, Entry, Turn } from "../lib/types";
import { useViewState } from "../lib/viewState";
import { useScrollMargin } from "../lib/virtual";
import { turnStart } from "../trace/kinds";
import { KindBullet } from "../trace/parts";
import { buildTimeline, type TimelineItem } from "./timeline";
import { TimelineItemView } from "./TimelineItemView";
import { Chevron } from "./tools/shared";

export const TURN_PAGE_SIZE = 100;
export const ENTRY_PAGE_SIZE = 200;

type Row =
	| { type: "head"; key: string; turn: Turn; position: number; expanded: boolean }
	| { type: "item"; key: string; turn: Turn; item: TimelineItem }
	| { type: "status"; key: string; turn: Turn; status: "loading" | "error" | "more" | "empty"; error?: unknown }
	| { type: "foot"; key: string; turn: Turn }
	| { type: "turns-loader"; key: string };

interface TurnEntries {
	entries: Entry[];
	pages: Entry[][];
	lastFrom?: number;
	lastPageTruncated: boolean;
	lastNextFrom?: number;
	loading: boolean;
	error: unknown;
	hasMore: boolean;
}

/**
 * Computes the next `from` seq for an entry page inside `[lastFrom, endSeq]`, or `undefined` when
 * the turn is complete or cannot safely advance (zero duplicate query keys, zero spurious fetch on
 * sparse turns, zero fetch past `endSeq`, zero permanent spinner on empty truncated pages).
 */
export function nextEntryPageFrom(
	data: Pick<EntriesPage, "items" | "nextFrom" | "truncatedByBudget">,
	lastFrom: number,
	endSeq: number,
): number | undefined {
	const last = data.items[data.items.length - 1];
	if (last && last.seq >= endSeq) return undefined;
	const hasMoreHint = Boolean(data.truncatedByBudget) || data.items.length >= ENTRY_PAGE_SIZE;
	const nextFrom = data.nextFrom ?? (last ? last.seq + 1 : undefined);
	const canAdvance = hasMoreHint && nextFrom !== undefined && nextFrom > lastFrom && nextFrom <= endSeq;
	return canAdvance ? nextFrom : undefined;
}

export function entriesKey(sessionId: string, turn: Pick<Turn, "endSeq">, from: number) {
	return ["entries", sessionId, from, turn.endSeq] as const;
}

const HIGHLIGHT_MS = 2500;

function estimateRow(row: Row | undefined): number {
	if (!row) return 80;
	switch (row.type) {
		case "head":
			return 110;
		case "item":
			return row.item.kind === "tool" || row.item.kind === "model-call" ? 30 : 56;
		case "foot":
			return 90;
		default:
			return 48;
	}
}

function WorkStrip({ turn, expanded, onToggle }: { turn: Turn; expanded: boolean; onToggle: () => void }) {
	const parts = [
		plural(turn.modelCalls, "model call"),
		plural(turn.toolCalls, "tool"),
		formatDuration(turn.durationMs),
		formatCost(turn.cost),
	];
	return (
		<button
			type="button"
			aria-expanded={expanded}
			onClick={onToggle}
			className="tnum -mx-2 mt-2 flex w-[calc(100%+1rem)] items-center gap-1.5 rounded-sm px-2 py-1 text-left text-ui text-muted hover:bg-hover hover:text-ink"
			data-work-strip={turn.index}
		>
			<Chevron open={expanded} />
			<span className="truncate">{parts.join(" · ")}</span>
			{turn.toolErrors > 0 && <Badge variant="red">{plural(turn.toolErrors, "error")}</Badge>}
		</button>
	);
}

function TurnHead({
	row,
	active,
	highlighted,
	onToggle,
}: {
	row: Extract<Row, { type: "head" }>;
	active: boolean;
	highlighted: boolean;
	onToggle: () => void;
}) {
	const { turn } = row;
	const start = turnStart(turn);
	return (
		<div
			className={cn(
				"border-t px-5 pt-4 pb-2 transition-colors duration-700",
				active ? "border-accent shadow-[inset_2px_0_0_var(--color-accent)]" : "border-line",
				highlighted && "bg-accent-soft",
			)}
			data-turn={turn.index}
			data-active={active || undefined}
			data-highlighted={highlighted || undefined}
		>
			<div className="mb-2 flex items-center gap-2 text-meta text-muted">
				<KindBullet family="user" glyph={start.glyph} />
				<span className="tnum font-semibold text-ink">#{turn.index + 1}</span>
				<span title={turn.customType} data-turn-start={turn.customType ?? "prompt"}>
					{start.label}
				</span>
				<span className="tnum ml-auto">{formatDateTime(turn.at)}</span>
			</div>
			{turn.userText ? (
				<Markdown text={turn.userText} className="max-w-[760px] text-read" />
			) : (
				<div className="text-muted italic">(empty prompt)</div>
			)}
			<WorkStrip turn={turn} expanded={row.expanded} onToggle={onToggle} />
		</div>
	);
}

function TurnFoot({ turn }: { turn: Turn }) {
	return (
		<div className="pb-4">
			<div className={cn("px-5 pb-3.5", turn.finalText ? "pt-2" : "pt-1")}>
				{turn.finalText && (
					<div className="border-t border-line pt-3" data-final-answer={turn.index}>
						<div className="mb-1.5 flex items-center gap-2 text-meta text-muted">
							<KindBullet family="llm" size={14} />
							Answer
						</div>
						<Markdown text={turn.finalText} className="max-w-[760px] text-read" />
					</div>
				)}
			</div>
		</div>
	);
}

function ItemShell({
	active,
	children,
	seq,
	highlighted = false,
}: {
	active: boolean;
	children: ReactNode;
	seq?: number;
	highlighted?: boolean;
}) {
	return (
		<div
			className={cn("px-5 transition-colors duration-700", active && "shadow-[inset_2px_0_0_var(--color-accent)]", highlighted && "bg-accent-soft")}
			data-entry-seq={seq}
			data-highlighted={highlighted || undefined}
		>
			<div className="ml-1.5 border-l border-line py-0.5 pl-4">{children}</div>
		</div>
	);
}

function itemHasSeq(item: TimelineItem, seq: number): boolean {
	return item.seq === seq || (item.kind === "tool" && item.resultEntry?.seq === seq);
}

export function TurnList({
	sessionId,
	showHidden,
	nested = false,
	focusSeq,
	onFocusHandled,
}: {
	sessionId: string;
	showHidden: boolean;
	/** Inline inside another session's timeline: no j/k shortcuts. */
	nested?: boolean;
	/** An entry to scroll to: its turn is expanded and the entry briefly highlighted. */
	focusSeq?: number;
	onFocusHandled?: () => void;
}) {
	"use no memo";
	const api = useApi();
	const queryClient = useQueryClient();
	const turns = useInfiniteQuery({
		queryKey: ["turns", sessionId],
		queryFn: ({ pageParam }) => api.turns(sessionId, pageParam, TURN_PAGE_SIZE),
		initialPageParam: undefined as string | undefined,
		getNextPageParam: (last) => last.nextCursor ?? undefined,
	});
	const turnItems = useMemo(() => turns.data?.pages.flatMap((page) => page.items) ?? [], [turns.data]);

	// Expanded turns and how many entry pages each has requested.
	const [expanded, setExpanded] = useViewState<Map<number, number>>(`turns-expanded:${sessionId}`, () => new Map());
	const [active, setActive] = useState(-1);

	const turnsByIndex = useMemo(() => new Map(turnItems.map((turn) => [turn.index, turn])), [turnItems]);

	// Entry pages chain: each page starts after the previous page's last seq. Recomputed every
	// render; `useQueries` re-renders when a page settles, which extends the chain.
	const entryQueries: { turn: Turn; from: number }[] = [];
	for (const [index, pages] of expanded) {
		const turn = turnsByIndex.get(index);
		if (!turn) continue;
		let from = turn.startSeq;
		for (let page = 0; page < pages; page++) {
			entryQueries.push({ turn, from });
			const data = queryClient.getQueryData<EntriesPage>(entriesKey(sessionId, turn, from));
			if (!data) break;
			const nextFrom = nextEntryPageFrom(data, from, turn.endSeq);
			if (nextFrom === undefined) break;
			from = nextFrom;
		}
	}

	const entryResults = useQueries({
		queries: entryQueries.map(({ turn, from }) => ({
			queryKey: entriesKey(sessionId, turn, from),
			queryFn: () => api.entries(sessionId, { from, to: turn.endSeq, limit: ENTRY_PAGE_SIZE }),
			staleTime: Infinity,
		})),
	});
	const entrySignature = entryQueries
		.map(({ turn, from }, i) => `${turn.index}:${from}:${entryResults[i]?.status}:${dataId(entryResults[i]?.data)}`)
		.join(",");

	const timelineCache = useRef(new Map<number, { pages: Entry[][]; showHidden: boolean; items: TimelineItem[] }>());

	const { rows, byTurn } = useMemo(() => {
		const byTurn = new Map<number, TurnEntries>();
		entryQueries.forEach(({ turn, from }, i) => {
			const result = entryResults[i];
			const state = byTurn.get(turn.index) ?? {
				entries: [],
				pages: [],
				lastFrom: undefined,
				lastPageTruncated: false,
				lastNextFrom: undefined,
				loading: false,
				error: null,
				hasMore: false,
			};
			if (result?.data) {
				state.pages.push(result.data.items);
				state.lastFrom = from;
				state.lastPageTruncated = Boolean(result.data.truncatedByBudget);
				state.lastNextFrom = result.data.nextFrom;
			}
			if (result?.isPending) state.loading = true;
			if (result?.isError) state.error = result.error;
			byTurn.set(turn.index, state);
		});
		for (const [index, state] of byTurn) {
			const turn = turnsByIndex.get(index)!;
			state.entries = state.pages.flat();
			const lastPage = state.pages[state.pages.length - 1];
			const lastSeq = state.entries[state.entries.length - 1]?.seq ?? -1;
			const canAdvance =
				lastPage !== undefined &&
				state.lastFrom !== undefined &&
				nextEntryPageFrom(
					{ items: lastPage, nextFrom: state.lastNextFrom, truncatedByBudget: state.lastPageTruncated },
					state.lastFrom,
					turn.endSeq,
				) !== undefined;
			const complete = !lastPage || !canAdvance || lastSeq >= turn.endSeq;
			const requested = expanded.get(index) ?? 0;
			if (!state.loading && !state.error && !complete) {
				if (state.pages.length < requested) state.loading = true;
				else state.hasMore = true;
			}
		}

		const out: Row[] = [];
		turnItems.forEach((turn, position) => {
			const isExpanded = expanded.has(turn.index);
			out.push({ type: "head", key: `h${turn.index}`, turn, position, expanded: isExpanded });
			if (isExpanded) {
				const state = byTurn.get(turn.index);
				if (state) {
					const cached = timelineCache.current.get(turn.index);
					let items: TimelineItem[];
					if (
						cached &&
						cached.showHidden === showHidden &&
						cached.pages.length === state.pages.length &&
						cached.pages.every((page, i) => page === state.pages[i])
					) {
						items = cached.items;
					} else {
						items = buildTimeline(state.entries, turn.startSeq).filter((item) => showHidden || !item.hidden);
						timelineCache.current.set(turn.index, { pages: state.pages, showHidden, items });
					}
					for (const item of items) out.push({ type: "item", key: `i${turn.index}:${item.key}`, turn, item });
					if (state.error) out.push({ type: "status", key: `s${turn.index}`, turn, status: "error", error: state.error });
					else if (state.loading) out.push({ type: "status", key: `s${turn.index}`, turn, status: "loading" });
					else if (state.hasMore) out.push({ type: "status", key: `s${turn.index}`, turn, status: "more" });
					else if (items.length === 0) out.push({ type: "status", key: `s${turn.index}`, turn, status: "empty" });
				} else {
					out.push({ type: "status", key: `s${turn.index}`, turn, status: "loading" });
				}
			}
			out.push({ type: "foot", key: `f${turn.index}`, turn });
		});
		if (turns.hasNextPage) out.push({ type: "turns-loader", key: "turns-loader" });
		return { rows: out, byTurn };
		// `entrySignature` stands in for `entryQueries` and `entryResults`, which are new arrays every render.
	}, [turnItems, turnsByIndex, expanded, entrySignature, showHidden, turns.hasNextPage]);

	const scrollRoot = useScrollRoot();
	const listRef = useRef<HTMLDivElement>(null);
	const scrollMargin = useScrollMargin(listRef, scrollRoot);
	const virtualizer = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollRoot,
		estimateSize: (index) => estimateRow(rows[index]),
		overscan: 6,
		scrollMargin,
		getItemKey: (index) => rows[index]?.key ?? index,
	});
	const virtualItems = virtualizer.getVirtualItems();

	const toggle = useCallback((turn: Turn) => {
		setExpanded((current) => {
			const next = new Map(current);
			if (next.has(turn.index)) next.delete(turn.index);
			else next.set(turn.index, 1);
			return next;
		});
	}, [setExpanded]);

	// Load more turns or entry pages when their placeholder rows come into view.
	const visibleKeys = virtualItems.map((item) => item.key).join(",");
	const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = turns;
	useEffect(() => {
		const wanted: number[] = [];
		for (const virtual of virtualizer.getVirtualItems()) {
			const row = rows[virtual.index];
			if (!row) continue;
			if (row.type === "turns-loader" && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
			if (row.type === "status" && row.status === "more") wanted.push(row.turn.index);
		}
		if (wanted.length) {
			setExpanded((current) => {
				const next = new Map(current);
				for (const index of wanted) if (next.has(index)) next.set(index, (next.get(index) ?? 1) + 1);
				return next;
			});
		}
	}, [visibleKeys, rows, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

	// Deep link: load turns until one holds `focusSeq`, expand it, page its entries, then scroll.
	const [focus, setFocus] = useState(focusSeq);
	const [highlight, setHighlight] = useState<number | undefined>();
	useEffect(() => setFocus(focusSeq), [focusSeq]);
	useEffect(() => {
		if (highlight === undefined) return;
		const timer = setTimeout(() => setHighlight(undefined), HIGHLIGHT_MS);
		return () => clearTimeout(timer);
	}, [highlight]);
	useEffect(() => {
		if (focus === undefined || turns.isPending) return;
		const finish = (rowIndex: number | undefined, seq?: number) => {
			if (rowIndex !== undefined) {
				virtualizer.scrollToIndex(rowIndex, { align: "center" });
				setHighlight(seq);
			}
			setFocus(undefined);
			onFocusHandled?.();
		};
		const target = turnItems.find((turn) => turn.startSeq <= focus && focus <= turn.endSeq);
		if (!target) {
			const last = turnItems[turnItems.length - 1];
			if (hasNextPage && (!last || last.endSeq < focus)) {
				if (!isFetchingNextPage && !isFetchNextPageError) void fetchNextPage();
				if (!isFetchNextPageError) return;
			}
			finish(undefined);
			return;
		}
		const headIndex = rows.findIndex((row) => row.type === "head" && row.turn.index === target.index);
		if (focus === target.startSeq) {
			finish(headIndex, target.startSeq);
			return;
		}
		if (!expanded.has(target.index)) {
			setExpanded((current) => new Map(current).set(target.index, 1));
			return;
		}
		const itemIndex = rows.findIndex((row) => row.type === "item" && row.turn.index === target.index && itemHasSeq(row.item, focus));
		if (itemIndex >= 0) {
			finish(itemIndex, focus);
			return;
		}
		const state = byTurn.get(target.index);
		if (!state || state.loading) return;
		if (state.hasMore) {
			setExpanded((current) => new Map(current).set(target.index, (current.get(target.index) ?? 1) + 1));
			return;
		}
		finish(headIndex, target.startSeq);
	});

	const headRows = useMemo(() => rows.flatMap((row, index) => (row.type === "head" ? [index] : [])), [rows]);
	const activeTurnIndex = rows[headRows[active] ?? -1]?.type === "head" ? (rows[headRows[active]] as Extract<Row, { type: "head" }>).turn.index : -1;
	const move = (delta: number) => {
		if (headRows.length === 0) return;
		const next = Math.max(0, Math.min(headRows.length - 1, active + delta));
		setActive(next);
		virtualizer.scrollToIndex(headRows[next], { align: "start" });
		if (next === headRows.length - 1 && hasNextPage && !isFetchingNextPage) void fetchNextPage();
	};
	useShortcuts(nested ? {} : { j: () => move(1), k: () => move(-1) });

	if (turns.isPending) {
		return (
			<div className="space-y-6" aria-busy="true" aria-label="Loading prompts">
				{[0, 1].map((i) => (
					<div key={i} className="border-t border-line px-5 py-5">
						<Skeleton className="mb-3 h-3 w-24" />
						<SkeletonLines lines={3} />
					</div>
				))}
			</div>
		);
	}
	if (turns.isError && turnItems.length === 0) return <ErrorState error={turns.error} onRetry={() => void turns.refetch()} />;
	if (turnItems.length === 0) return <EmptyState title="No prompts in this session" />;

	return (
		<div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() }} data-turn-list="">
			{virtualItems.map((virtual) => {
				const row = rows[virtual.index];
				if (!row) return null;
				const isActive = row.type !== "turns-loader" && row.turn.index === activeTurnIndex;
				const itemHighlighted = row.type === "item" && highlight !== undefined && highlight !== row.turn.startSeq && itemHasSeq(row.item, highlight);
				return (
					<div
						key={virtual.key}
						ref={virtualizer.measureElement}
						data-index={virtual.index}
						className="absolute top-0 left-0 w-full"
						style={{ transform: `translateY(${virtual.start - scrollMargin}px)` }}
					>
						{row.type === "head" ? (
							<TurnHead
								row={row}
								active={isActive}
								highlighted={highlight !== undefined && highlight === row.turn.startSeq}
								onToggle={() => toggle(row.turn)}
							/>
						) : row.type === "item" ? (
							<ItemShell
								active={isActive}
								seq={row.item.seq}
								highlighted={itemHighlighted}
							>
								<TimelineItemView item={row.item} highlighted={itemHighlighted} />
							</ItemShell>
						) : row.type === "status" ? (
							<ItemShell active={isActive}>
								{row.status === "error" ? (
									<ErrorState
										error={row.error}
										onRetry={() => void queryClient.refetchQueries({ queryKey: ["entries", sessionId], type: "all" })}
									/>
								) : row.status === "empty" ? (
									<div className="text-ui text-muted italic">No entries in this turn</div>
								) : (
									<div className="py-1" aria-busy="true" aria-label="Loading entries">
										<SkeletonLines lines={2} />
									</div>
								)}
							</ItemShell>
						) : row.type === "foot" ? (
							<TurnFoot turn={row.turn} />
						) : turns.isFetchNextPageError ? (
							<ErrorState error={turns.error} onRetry={() => void fetchNextPage()} />
						) : (
							<div className="py-2" aria-busy="true" aria-label="Loading more prompts">
								<SkeletonLines lines={2} />
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}
