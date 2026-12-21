import {
	columnFilteringFeature,
	createColumnHelper,
	createExpandedRowModel,
	createFilteredRowModel,
	createPaginatedRowModel,
	createSortedRowModel,
	type ExpandedState,
	type FilterFn,
	globalFilteringFeature,
	metaHelper,
	type PaginationState,
	rowExpandingFeature,
	rowPaginationFeature,
	rowSortingFeature,
	type SortingState,
	sortFn_basic,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import { ArrowDown, ChevronRight } from "lucide-react";
import { Fragment, useId, useMemo, useState } from "react";
import { formatCost, formatCount, totalTokens } from "../lib/format";
import type { Tokens, UsageBreakdown, UsageRequestMetrics } from "../lib/types";
import { formatFineCost, formatSpan } from "../trace/format";
import { formatTokenRate } from "../trace/performance";
import { Icon, UI_ICON_STROKE } from "./icons";
import { ModelName } from "./ModelName";
import { BUTTON, cx } from "./ui";

export function cacheReadShare(tokens: Tokens): number | undefined {
	const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
	return prompt > 0 ? tokens.cacheRead / prompt : undefined;
}

export function completionShare(metrics: UsageRequestMetrics): number | undefined {
	const known = metrics.completed + metrics.failed + metrics.aborted;
	return known > 0 ? metrics.completed / known : undefined;
}

export function usageGroupName(row: UsageBreakdown): string {
	if (row.kind === "unpublished") return "Unpublished & hidden";
	if (row.kind === "other-usage") return "Compaction & other usage";
	return row.name ?? (row.kind === "model" ? "Unknown model" : "No project");
}

const percent = (value: number | undefined) => (value === undefined ? "—" : `${(value * 100).toFixed(1)}%`);
const exact = (value: number) => value.toLocaleString("en-US");
const keyOf = (row: UsageBreakdown) => JSON.stringify([row.kind, row.name]);
const PAGE_SIZE = 10;

function SortArrow({ ascending }: { ascending: boolean }) {
	return (
		<ArrowDown
			size={11}
			strokeWidth={UI_ICON_STROKE}
			absoluteStrokeWidth
			aria-hidden="true"
			className={cx("shrink-0 text-accent transition-transform duration-150", ascending && "rotate-180")}
		/>
	);
}

function Chevron({ open }: { open: boolean }) {
	return (
		<ChevronRight
			size={11}
			strokeWidth={UI_ICON_STROKE}
			absoluteStrokeWidth
			aria-hidden="true"
			className={cx("shrink-0 text-muted transition-transform duration-150", open && "rotate-90")}
		/>
	);
}

function DetailGroup({ title, items }: { title: string; items: [string, string][] }) {
	return (
		<div className="min-w-0">
			<h3 className="text-[11px] font-semibold tracking-[0.03em] text-muted uppercase">{title}</h3>
			<dl className="mt-1.5">
				{items.map(([label, value]) => (
					<div key={label} className="flex h-7 items-center justify-between gap-4 border-b border-line/70 text-[12px] last:border-b-0">
						<dt className="text-muted">{label}</dt>
						<dd className="tnum text-ink">{value}</dd>
					</div>
				))}
			</dl>
		</div>
	);
}

/** Every exact value of one row, in three ledgers: what was used, what the requests did, and how fast they ran. */
function GroupDetails({ row }: { row: UsageBreakdown }) {
	const m = row.metrics;
	return (
		<div className="my-2 mr-1 ml-[18px] rounded-md border border-line bg-soft px-4 py-3.5 text-left">
			<div className="grid gap-x-10 gap-y-5 md:grid-cols-3">
				<DetailGroup
					title="Tokens"
					items={[
						["Input", exact(row.tokens.input)],
						["Output", exact(row.tokens.output)],
						["Cache read", exact(row.tokens.cacheRead)],
						["Cache write", exact(row.tokens.cacheWrite)],
						["Cache read share", percent(cacheReadShare(row.tokens))],
						["Tokens / request", row.requests ? formatCount(totalTokens(row.tokens) / row.requests) : "—"],
					]}
				/>
				<DetailGroup
					title="Requests"
					items={[
						["Requests", exact(row.requests)],
						["Completed", exact(m.completed)],
						["Failed", exact(m.failed)],
						["Aborted", exact(m.aborted)],
						["Outcome unknown", exact(m.unknown)],
						["Recorded cost / request", row.requests ? formatFineCost(row.cost / row.requests) || "$0" : "—"],
					]}
				/>
				<DetailGroup
					title="Timing"
					items={[
						["Average TTFT", formatSpan(m.ttftMs ?? undefined)],
						["Output rate", m.tokensPerSecond === null ? "—" : `${formatTokenRate(m.tokensPerSecond)} tok/s`],
						["TTFT timing coverage", `${exact(m.ttftCalls)} / ${exact(row.requests)}`],
						["Calls in output rate", exact(m.rateCalls)],
						["Trajectories", exact(row.sessions)],
					]}
				/>
			</div>
			{row.kind === "other-usage" && (
				<p className="mt-3 text-[12px] text-muted">
					Compaction, summaries, and standalone usage have no recorded model attribution. They contribute tokens and cost, without adding
					model requests.
				</p>
			)}
		</div>
	);
}

interface UsageTableMeta {
	noun: string;
	total: number;
	swatch?: (row: UsageBreakdown) => string | undefined;
	detailIdPrefix: string;
	dimension: "projects" | "models";
}

interface UsageColumnMeta {
	width?: string;
	hide?: string;
	headerTitle?: string;
	isRowHeader?: boolean;
	cellClassName?: (row: UsageBreakdown) => string | undefined;
	cellTitle?: (row: UsageBreakdown) => string | undefined;
}

const usageFeatures = tableFeatures({
	columnFilteringFeature,
	globalFilteringFeature,
	rowSortingFeature,
	rowExpandingFeature,
	rowPaginationFeature,
	filteredRowModel: createFilteredRowModel(),
	sortedRowModel: createSortedRowModel(),
	expandedRowModel: createExpandedRowModel(),
	paginatedRowModel: createPaginatedRowModel(),
	tableMeta: metaHelper<UsageTableMeta>(),
	columnMeta: metaHelper<UsageColumnMeta>(),
});

const usageNameGlobalFilter: FilterFn<typeof usageFeatures, UsageBreakdown> = (row, columnId, filterValue) => {
	const needle = String(filterValue ?? "")
		.trim()
		.toLocaleLowerCase();
	if (!needle) return true;
	return String(row.getValue(columnId) ?? "")
		.toLocaleLowerCase()
		.includes(needle);
};

const columnHelper = createColumnHelper<typeof usageFeatures, UsageBreakdown>();

/**
 * The table's name + numeric columns. Narrow screens keep the name, tokens, and cost; each wider step adds columns
 * back, and a row's details always carry every value.
 */
const USAGE_COLUMNS = columnHelper.columns([
	columnHelper.accessor((row) => usageGroupName(row), {
		id: "name",
		enableSorting: false,
		enableGlobalFilter: true,
		header: ({ table }) => table.options.meta?.noun ?? "",
		meta: { isRowHeader: true },
		cell: ({ row, table }) => {
			const meta = table.options.meta;
			const item = row.original;
			const name = usageGroupName(item);
			const open = row.getIsExpanded();
			const detailId = `${meta?.detailIdPrefix ?? ""}-${meta?.dimension ?? "projects"}-${row.index}`;
			// Sentinel rows (no project, unknown model, unpublished, other usage) are named by pika, not by the data.
			const sentinel = item.name === null;
			// A faint edge on the swatch keeps the lightest shades visible on the page.
			const fill = meta?.swatch?.(item);
			return (
				<button
					type="button"
					onClick={row.getToggleExpandedHandler()}
					aria-expanded={open}
					aria-controls={open ? detailId : undefined}
					className="flex h-9 w-full min-w-0 items-center gap-2 rounded-sm text-left"
					title={item.kind === "unpublished" ? "Activity outside published projects, in one row so its project names stay private" : name}
				>
					<Chevron open={open} />
					{fill && (
						<span
							className="size-2.5 shrink-0 rounded-[2px] [box-shadow:inset_0_0_0_1px_color-mix(in_srgb,var(--color-ink)_16%,transparent)]"
							style={{ background: fill }}
							aria-hidden="true"
							data-usage-swatch=""
						/>
					)}
					{item.kind === "model" && !sentinel ? (
						<ModelName model={name} keepName className="mono text-[12px] font-medium" />
					) : (
						<span className={cx("min-w-0 truncate", sentinel ? "text-muted" : "font-medium text-ink")}>{name}</span>
					)}
				</button>
			);
		},
	}),
	columnHelper.accessor((row) => totalTokens(row.tokens), {
		id: "tokens",
		header: "Tokens",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[92px]",
			cellTitle: (row) => `${exact(totalTokens(row.tokens))} tokens`,
		},
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	columnHelper.display({
		id: "share",
		header: "Share",
		meta: {
			width: "w-[136px]",
			hide: "max-sm:hidden",
			headerTitle: "Share of all tokens in the period",
		},
		cell: ({ row, table }) => {
			const total = table.options.meta?.total ?? 0;
			const share = total > 0 ? totalTokens(row.original.tokens) / total : 0;
			return (
				<span className="flex items-center justify-end gap-2">
					<span className="h-[5px] w-14 shrink-0 overflow-hidden rounded-full bg-soft" aria-hidden="true">
						<span className="block h-full rounded-full bg-accent/75" style={{ width: `${share * 100}%` }} />
					</span>
					<span className="w-12 text-muted">{percent(share)}</span>
				</span>
			);
		},
	}),
	columnHelper.accessor((row) => row.requests, {
		id: "requests",
		header: "Requests",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[96px]",
			hide: "max-md:hidden",
		},
		cell: ({ getValue }) => formatCount(getValue()),
	}),
	columnHelper.accessor((row) => row.cost, {
		id: "cost",
		header: "Cost",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[92px]",
			cellClassName: () => "font-medium",
		},
		cell: ({ getValue }) => formatCost(getValue()),
	}),
	columnHelper.accessor((row) => cacheReadShare(row.tokens), {
		id: "cache",
		header: "Cache reads",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[108px]",
			hide: "max-lg:hidden",
			headerTitle: "Cache reads / recorded prompt tokens",
		},
		cell: ({ getValue }) => percent(getValue()),
	}),
	columnHelper.accessor((row) => row.metrics.failed, {
		id: "failures",
		header: "Failed / aborted",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[128px]",
			hide: "max-md:hidden",
			cellClassName: (row) => (row.metrics.failed === 0 && row.metrics.aborted === 0 ? "text-subtle/60" : undefined),
			cellTitle: (row) => `${exact(row.metrics.failed)} failed, ${exact(row.metrics.aborted)} aborted`,
		},
		cell: ({ row }) => {
			const zeroIssues = row.original.metrics.failed === 0 && row.original.metrics.aborted === 0;
			return (
				<>
					<span className={row.original.metrics.failed > 0 ? "font-medium text-red" : undefined}>
						{formatCount(row.original.metrics.failed)}
					</span>
					<span className={zeroIssues ? undefined : "text-muted"}> / {formatCount(row.original.metrics.aborted)}</span>
				</>
			);
		},
	}),
	columnHelper.accessor((row) => row.metrics.ttftMs ?? undefined, {
		id: "ttft",
		header: "Avg TTFT",
		enableGlobalFilter: false,
		// A new column sorts its most telling end first: the fastest first token.
		sortDescFirst: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[92px]",
			hide: "max-lg:hidden",
			headerTitle: "Mean time from request to first token",
			cellTitle: (row) => `${exact(row.metrics.ttftCalls)} requests timed`,
		},
		cell: ({ getValue }) => formatSpan(getValue()),
	}),
	columnHelper.accessor((row) => row.metrics.tokensPerSecond ?? undefined, {
		id: "speed",
		header: "Tok/s",
		enableGlobalFilter: false,
		sortFn: sortFn_basic,
		sortUndefined: "last",
		meta: {
			width: "w-[76px]",
			hide: "max-lg:hidden",
			headerTitle: "Output tokens per second over whole calls, from request to last token",
			cellTitle: (row) => `Over ${exact(row.metrics.rateCalls)} calls, from request to last token`,
		},
		cell: ({ getValue }) => formatTokenRate(getValue()),
	}),
]);

/**
 * Usage by project or by model, as the page's split switch chooses. `swatch` gives a row's layer colour in the chart
 * when the chart is split the same way, so the table doubles as the chart's key.
 */
export function UsageBreakdowns({
	projects,
	models,
	total,
	dimension,
	swatch,
}: {
	projects: UsageBreakdown[];
	models: UsageBreakdown[];
	total: number;
	dimension: "projects" | "models";
	swatch?: (row: UsageBreakdown) => string | undefined;
}) {
	"use no memo";
	const [search, setSearch] = useState("");
	const [sorting, setSorting] = useState<SortingState>([{ id: "tokens", desc: true }]);
	const [pagination, setPagination] = useState<PaginationState>({ pageIndex: 0, pageSize: PAGE_SIZE });
	const [expanded, setExpanded] = useState<ExpandedState>({});
	const id = useId();
	const source = dimension === "projects" ? projects : models;
	const noun = dimension === "projects" ? "Project" : "Model";

	// Canonically order base rows by name/key ascending so TanStack's stable index fallback breaks ties
	// (including pairs of missing timing values) alphabetically in both sort directions.
	const data = useMemo(
		() => source.toSorted((a, b) => usageGroupName(a).localeCompare(usageGroupName(b)) || keyOf(a).localeCompare(keyOf(b))),
		[source],
	);

	// Synchronously clamp the controlled page index when the dataset shrinks (e.g. switching dimension).
	const maxPageIndex = Math.max(0, Math.ceil(data.length / pagination.pageSize) - 1);
	const effectivePagination = useMemo<PaginationState>(
		() => (pagination.pageIndex <= maxPageIndex ? pagination : { ...pagination, pageIndex: maxPageIndex }),
		[pagination, maxPageIndex],
	);

	const table = useTable({
		features: usageFeatures,
		data,
		columns: USAGE_COLUMNS,
		getRowId: (row) => keyOf(row),
		getRowCanExpand: () => true,
		enableMultiSort: false,
		enableSortingRemoval: false,
		sortDescFirst: true,
		globalFilterFn: usageNameGlobalFilter,
		getColumnCanGlobalFilter: (column) => column.id === "name",
		autoResetExpanded: false,
		autoResetPageIndex: false,
		meta: {
			noun,
			total,
			swatch,
			detailIdPrefix: id,
			dimension,
		},
		state: {
			globalFilter: search,
			sorting,
			pagination: effectivePagination,
			expanded,
		},
		onGlobalFilterChange: (updater) => {
			setSearch((prev) => String(typeof updater === "function" ? updater(prev) : (updater ?? "")));
			setPagination((prev) => (prev.pageIndex === 0 ? prev : { ...prev, pageIndex: 0 }));
		},
		onSortingChange: (updater) => {
			setSorting(updater);
			setPagination((prev) => (prev.pageIndex === 0 ? prev : { ...prev, pageIndex: 0 }));
		},
		onPaginationChange: (updater) => {
			setPagination((prev) => {
				const base = prev.pageIndex <= maxPageIndex ? prev : { ...prev, pageIndex: maxPageIndex };
				return typeof updater === "function" ? updater(base) : updater;
			});
		},
		onExpandedChange: setExpanded,
	});

	const filteredCount = table.getRowCount();
	const pages = Math.max(1, table.getPageCount());
	const currentPage = Math.min(effectivePagination.pageIndex, pages - 1);
	const visibleRows =
		currentPage === effectivePagination.pageIndex
			? table.getRowModel().rows
			: table.getPrePaginatedRowModel().rows.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
	const columnCount = table.getAllLeafColumns().length;

	return (
		<section className="mt-14" aria-labelledby="usage-breakdown-title" data-usage-breakdowns="">
			<div className="flex flex-wrap items-center gap-x-4 gap-y-3">
				<h2 id="usage-breakdown-title" className="text-[16px] font-semibold">
					Breakdown by {noun.toLowerCase()}
				</h2>
				<div className="flex items-center gap-3 max-sm:w-full sm:ml-auto">
					<span className="tnum shrink-0 text-[12px] text-muted max-sm:order-last">
						{filteredCount === source.length ? `${source.length} ${dimension}` : `${filteredCount} of ${source.length}`}
					</span>
					<label className="flex h-8 min-w-0 items-center gap-1.5 rounded-[5px] border border-line bg-raised px-2.5 text-muted transition-colors duration-150 hover:border-line-strong focus-within:border-accent max-sm:flex-1 sm:w-[220px]">
						<Icon name="search" size={13} />
						<input
							type="search"
							aria-label={`Search ${dimension}`}
							placeholder={`Find a ${noun.toLowerCase()}`}
							value={search}
							onChange={(event) => table.setGlobalFilter(event.target.value)}
							className="min-w-0 flex-1 bg-transparent text-[13px] text-ink outline-none placeholder:text-subtle"
						/>
					</label>
				</div>
			</div>
			<div className="mt-3 overflow-x-auto">
				<table className="tnum w-full text-right text-[13px]">
					<caption className="sr-only">
						Usage by {dimension.slice(0, -1)} in this period; shares are of all tokens in the period. Select a name for its exact values.
					</caption>
					<thead className="text-[12px] text-subtle">
						{table.getHeaderGroups().map((headerGroup) => (
							<tr key={headerGroup.id} className="border-b border-line-strong">
								{headerGroup.headers.map((header) => {
									const meta = header.column.columnDef.meta;
									if (meta?.isRowHeader) {
										return (
											<th key={header.id} scope="col" className="h-8 w-full pr-4 text-left font-medium">
												<table.FlexRender header={header} />
											</th>
										);
									}
									const sorted = header.column.getIsSorted();
									return (
										<th
											key={header.id}
											scope="col"
											className={cx("pl-5 font-medium", meta?.width, meta?.hide)}
											aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
											title={meta?.headerTitle}
										>
											{header.column.getCanSort() ? (
												<button
													type="button"
													onClick={header.column.getToggleSortingHandler()}
													className={cx(
														"-mx-1 inline-flex h-6 items-center gap-1 rounded-sm px-1 whitespace-nowrap hover:text-ink",
														sorted && "font-semibold text-ink",
													)}
												>
													{sorted && <SortArrow ascending={sorted === "asc"} />}
													<table.FlexRender header={header} />
												</button>
											) : (
												<table.FlexRender header={header} />
											)}
										</th>
									);
								})}
							</tr>
						))}
					</thead>
					<tbody>
						{visibleRows.length === 0 ? (
							<tr>
								<td colSpan={columnCount} className="py-8 text-left text-muted">
									{search ? `No ${dimension} match this search.` : "No attributed usage in this range."}
								</td>
							</tr>
						) : (
							visibleRows.map((row) => {
								const name = usageGroupName(row.original);
								const open = row.getIsExpanded();
								const detailId = `${id}-${dimension}-${row.index}`;
								return (
									<Fragment key={row.id}>
										<tr
											className={cx(
												"border-b border-line transition-colors duration-100",
												open ? "bg-soft/55 border-b-transparent" : "hover:bg-hover",
											)}
											data-usage-group={name}
										>
											{row.getAllCells().map((cell) => {
												const meta = cell.column.columnDef.meta;
												if (meta?.isRowHeader) {
													return (
														<th key={cell.id} scope="row" className="max-w-0 pr-4 text-left font-normal">
															<table.FlexRender cell={cell} />
														</th>
													);
												}
												return (
													<td
														key={cell.id}
														className={cx("pl-5", meta?.hide, meta?.cellClassName?.(row.original))}
														title={meta?.cellTitle?.(row.original)}
													>
														<table.FlexRender cell={cell} />
													</td>
												);
											})}
										</tr>
										{open && (
											<tr id={detailId} className="border-b border-line">
												<td colSpan={columnCount}>
													<GroupDetails row={row.original} />
												</td>
											</tr>
										)}
									</Fragment>
								);
							})
						)}
					</tbody>
				</table>
			</div>
			{pages > 1 && (
				<div className="mt-2 flex items-center justify-end gap-1 text-[12px] text-muted">
					<span className="tnum mr-2">
						{currentPage * PAGE_SIZE + 1}–{Math.min(filteredCount, (currentPage + 1) * PAGE_SIZE)} of {filteredCount}
					</span>
					<button type="button" disabled={!table.getCanPreviousPage()} onClick={() => table.previousPage()} className={BUTTON.quiet}>
						Previous
					</button>
					<button type="button" disabled={!table.getCanNextPage()} onClick={() => table.nextPage()} className={BUTTON.quiet}>
						Next
					</button>
				</div>
			)}
		</section>
	);
}
