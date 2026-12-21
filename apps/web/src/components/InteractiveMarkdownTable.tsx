import {
	columnFilteringFeature,
	createColumnHelper,
	createFilteredRowModel,
	createSortedRowModel,
	type FilterFn,
	globalFilteringFeature,
	metaHelper,
	rowSortingFeature,
	type SortFn,
	type SortingState,
	tableFeatures,
	useTable,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ArrowUpDown } from "lucide-react";
import { Children, isValidElement, type ReactElement, type ReactNode, useMemo, useRef, useState } from "react";
import { useCopyFeedback } from "../lib/clipboard";
import { formatCount } from "../lib/format";
import { Icon, UI_ICON_STROKE } from "./icons";
import { cx } from "./ui";

interface ParsedCell {
	readonly node: ReactNode;
	readonly text: string;
	readonly align?: "left" | "center" | "right";
}

interface ParsedRow {
	readonly key: string | number;
	readonly cells: readonly ParsedCell[];
}

interface ParsedTable {
	readonly headers: readonly ParsedCell[];
	readonly rows: readonly ParsedRow[];
}

function extractPlainText(node: ReactNode): string {
	if (node === null || node === undefined || typeof node === "boolean") return "";
	if (typeof node === "string" || typeof node === "number") return String(node);
	if (Array.isArray(node)) return node.map(extractPlainText).join("");
	if (isValidElement<{ children?: ReactNode }>(node)) {
		return extractPlainText(node.props.children);
	}
	return "";
}

function readAlignment(props: Record<string, unknown>): "left" | "center" | "right" | undefined {
	const align = props.align;
	if (align === "left" || align === "center" || align === "right") return align;
	const style = props.style as { textAlign?: unknown } | undefined;
	if (style?.textAlign === "left" || style?.textAlign === "center" || style?.textAlign === "right") {
		return style.textAlign;
	}
	return undefined;
}

function extractCellsFromTr(tr: ReactElement<{ children?: ReactNode }>): ParsedCell[] {
	const cells: ParsedCell[] = [];
	Children.forEach(tr.props.children, (child) => {
		if (!isValidElement<Record<string, unknown>>(child)) return;
		if (child.type !== "th" && child.type !== "td") return;
		const content = child.props.children as ReactNode;
		const align = readAlignment(child.props);
		cells.push({
			node: content,
			text: extractPlainText(content).replace(/\s+/g, " ").trim(),
			...(align ? { align } : {}),
		});
	});
	return cells;
}

function parseReactTableChildren(children: ReactNode): ParsedTable | null {
	const headers: ParsedCell[] = [];
	const rows: ParsedRow[] = [];

	Children.forEach(children, (section) => {
		if (!isValidElement<{ children?: ReactNode }>(section)) return;
		if (section.type === "thead") {
			Children.forEach(section.props.children, (tr) => {
				if (isValidElement<{ children?: ReactNode }>(tr) && tr.type === "tr" && headers.length === 0) {
					headers.push(...extractCellsFromTr(tr));
				}
			});
		} else if (section.type === "tbody") {
			let idx = 0;
			Children.forEach(section.props.children, (tr) => {
				if (isValidElement<{ children?: ReactNode }>(tr) && tr.type === "tr") {
					rows.push({ key: tr.key ?? idx, cells: extractCellsFromTr(tr) });
					idx++;
				}
			});
		}
	});

	if (headers.length === 0 || rows.length === 0) return null;
	return { headers, rows };
}

/** Parses smart numeric/duration/percentage/currency cells so `910ms < 6.0s`, `9% < 42%`, `$0.2 < $1.5`. */
function parseSortableNumber(raw: string): number | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const duration = /^(-?\d+(?:\.\d+)?)\s*(ms|s|m|h)$/i.exec(trimmed);
	if (duration) {
		const n = Number(duration[1]);
		const unit = duration[2]!.toLowerCase();
		const mult = unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000;
		return Number.isFinite(n) ? n * mult : null;
	}
	const cleaned = trimmed
		.replace(/^[$€£¥+]/, "")
		.replace(/[%x,]$/g, "")
		.replace(/,/g, "");
	if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
		const n = Number(cleaned);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function compareMarkdownCells(a: string, b: string): number {
	const aEmpty = a.length === 0;
	const bEmpty = b.length === 0;
	if (aEmpty && bEmpty) return 0;
	if (aEmpty) return 1;
	if (bEmpty) return -1;
	const na = parseSortableNumber(a);
	const nb = parseSortableNumber(b);
	if (na !== null && nb !== null) return na - nb;
	return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

function escapeCsvCell(value: string): string {
	if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
	return value;
}

function formatTableAsCsv(headers: readonly ParsedCell[], rows: readonly ParsedRow[]): string {
	const head = headers.map((h) => escapeCsvCell(h.text)).join(",");
	const body = rows.map((row) => headers.map((_, idx) => escapeCsvCell(row.cells[idx]?.text ?? "")).join(","));
	return [head, ...body].join("\n");
}

function escapeMdCell(value: string): string {
	return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatTableAsMarkdown(headers: readonly ParsedCell[], rows: readonly ParsedRow[]): string {
	const head = `| ${headers.map((h) => escapeMdCell(h.text)).join(" | ")} |`;
	const sep = `| ${headers.map(() => "---").join(" | ")} |`;
	const body = rows.map((row) => `| ${headers.map((_, idx) => escapeMdCell(row.cells[idx]?.text ?? "")).join(" | ")} |`);
	return [head, sep, ...body].join("\n");
}

interface MarkdownColumnMeta {
	readonly colIdx: number;
	readonly header: ParsedCell;
}

const markdownTableFeatures = tableFeatures({
	columnFilteringFeature,
	globalFilteringFeature,
	rowSortingFeature,
	filteredRowModel: createFilteredRowModel(),
	sortedRowModel: createSortedRowModel(),
	columnMeta: metaHelper<MarkdownColumnMeta>(),
});

const markdownCellSortFn: SortFn<typeof markdownTableFeatures, ParsedRow> = (rowA, rowB, columnId) =>
	compareMarkdownCells(String(rowA.getValue(columnId) ?? ""), String(rowB.getValue(columnId) ?? ""));

const markdownGlobalFilterFn: FilterFn<typeof markdownTableFeatures, ParsedRow> = (row, columnId, filterValue) => {
	const needle = String(filterValue ?? "")
		.trim()
		.toLowerCase();
	if (!needle) return true;
	return String(row.getValue(columnId) ?? "")
		.toLowerCase()
		.includes(needle);
};

const markdownColumnHelper = createColumnHelper<typeof markdownTableFeatures, ParsedRow>();

function InteractiveMarkdownTableView({ parsed }: { parsed: ParsedTable }) {
	"use no memo";
	const [sorting, setSorting] = useState<SortingState>([]);
	const [filterOpen, setFilterOpen] = useState(false);
	const [query, setQuery] = useState("");
	const filterInputRef = useRef<HTMLInputElement>(null);
	const { copied: copiedCsv, copy: copyCsv } = useCopyFeedback();
	const { copied: copiedMd, copy: copyMd } = useCopyFeedback();

	const columns = useMemo(
		() =>
			markdownColumnHelper.columns(
				parsed.headers.map((header, colIdx) =>
					markdownColumnHelper.accessor((row) => row.cells[colIdx]?.text ?? "", {
						id: String(colIdx),
						header: () => header.node,
						sortDescFirst: false,
						sortFn: markdownCellSortFn,
						enableGlobalFilter: true,
						meta: { colIdx, header },
						cell: ({ row }) => row.original.cells[colIdx]?.node ?? null,
					}),
				),
			),
		[parsed.headers],
	);

	const data = useMemo(() => [...parsed.rows], [parsed.rows]);

	const table = useTable({
		features: markdownTableFeatures,
		data,
		columns,
		getRowId: (row, index) => `${String(row.key)}:${index}`,
		enableMultiSort: false,
		enableSortingRemoval: true,
		sortDescFirst: false,
		globalFilterFn: markdownGlobalFilterFn,
		getColumnCanGlobalFilter: () => true,
		state: {
			sorting,
			globalFilter: query,
		},
		onSortingChange: setSorting,
		onGlobalFilterChange: (updater) => {
			setQuery((prev) => String(typeof updater === "function" ? updater(prev) : (updater ?? "")));
		},
	});

	const tableRows = table.getRowModel().rows;
	const displayRows = tableRows.map((row) => row.original);
	const hasActiveSort = sorting.length > 0;
	const hasActiveFilter = query.trim().length > 0;
	const keepToolbarVisible = filterOpen || hasActiveFilter || hasActiveSort || copiedCsv || copiedMd;

	const toggleFilter = () => {
		setFilterOpen((open) => {
			const next = !open;
			if (next) {
				queueMicrotask(() => filterInputRef.current?.focus());
			} else {
				table.setGlobalFilter("");
			}
			return next;
		});
	};

	return (
		<div
			className="group/mdtable relative overflow-hidden rounded-[6px] border border-line bg-page"
			data-markdown-table=""
			data-markdown-table-interactive="true"
		>
			{filterOpen && (
				<div
					className="flex min-h-[34px] items-center justify-between gap-2 border-b border-line bg-sidebar/45 px-3.5 py-1.5"
					data-md-table-filter-bar=""
				>
					<div className="flex min-w-0 flex-1 items-center gap-2">
						<Icon name="search" size={12} className="shrink-0 text-subtle" />
						<input
							ref={filterInputRef}
							type="text"
							value={query}
							onChange={(e) => table.setGlobalFilter(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									e.preventDefault();
									table.setGlobalFilter("");
									setFilterOpen(false);
								}
							}}
							placeholder={`Filter ${formatCount(parsed.rows.length)} rows…`}
							aria-label="Filter table rows"
							data-md-table-filter-input=""
							className="min-w-0 flex-1 bg-transparent font-sans text-[12px] text-ink outline-none placeholder:text-subtle"
						/>
						{hasActiveFilter && (
							<span className="shrink-0 font-mono text-[11px] text-muted tnum" data-md-table-filter-count="">
								{formatCount(displayRows.length)}/{formatCount(parsed.rows.length)}
							</span>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-1">
						{hasActiveSort && (
							<button
								type="button"
								onClick={() => table.resetSorting()}
								className="inline-flex h-5 cursor-pointer items-center rounded-[4px] px-1.5 font-sans text-[11px] text-subtle transition-colors hover:bg-hover hover:text-ink"
							>
								Reset
							</button>
						)}
						<button
							type="button"
							onClick={() => copyCsv(formatTableAsCsv(parsed.headers, displayRows))}
							title="Copy table as CSV"
							aria-label="Copy CSV"
							data-md-table-copy-csv=""
							className={cx(
								"inline-flex h-5 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] transition-colors hover:bg-hover",
								copiedCsv ? "text-green" : "text-subtle hover:text-ink",
							)}
						>
							<Icon name={copiedCsv ? "check" : "copy"} size={11} />
							<span>CSV</span>
						</button>
						<button
							type="button"
							onClick={() => copyMd(formatTableAsMarkdown(parsed.headers, displayRows))}
							title="Copy table as Markdown"
							aria-label="Copy Markdown"
							data-md-table-copy-md=""
							className={cx(
								"inline-flex h-5 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] transition-colors hover:bg-hover",
								copiedMd ? "text-green" : "text-subtle hover:text-ink",
							)}
						>
							<Icon name={copiedMd ? "check" : "copy"} size={11} />
							<span>MD</span>
						</button>
						<button
							type="button"
							onClick={() => {
								table.setGlobalFilter("");
								setFilterOpen(false);
							}}
							aria-label="Close table filter"
							title="Close filter (Esc)"
							data-md-table-filter-toggle=""
							className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							<Icon name="close" size={11} />
						</button>
					</div>
				</div>
			)}

			{!filterOpen && (
				<div
					className={cx(
						"absolute top-[7px] right-1.5 z-10 inline-flex items-center gap-0.5 rounded-[6px] border border-line bg-page/95 p-0.5 backdrop-blur-xs transition-opacity duration-150",
						keepToolbarVisible
							? "opacity-100"
							: "pointer-events-none opacity-0 group-hover/mdtable:pointer-events-auto group-hover/mdtable:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100",
					)}
					data-md-table-actions=""
				>
					{hasActiveSort && (
						<button
							type="button"
							onClick={() => table.resetSorting()}
							className="inline-flex h-5 cursor-pointer items-center rounded-[4px] px-1.5 font-sans text-[11px] text-subtle transition-colors hover:bg-hover hover:text-ink"
						>
							Reset
						</button>
					)}
					<button
						type="button"
						onClick={toggleFilter}
						aria-pressed={false}
						title="Filter rows"
						aria-label="Filter rows"
						data-md-table-filter-toggle=""
						className="inline-flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-subtle transition-colors hover:bg-hover hover:text-ink"
					>
						<Icon name="search" size={11} />
					</button>
					<button
						type="button"
						onClick={() => copyCsv(formatTableAsCsv(parsed.headers, displayRows))}
						title="Copy table as CSV"
						aria-label="Copy CSV"
						data-md-table-copy-csv=""
						className={cx(
							"inline-flex h-5 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] transition-colors hover:bg-hover",
							copiedCsv ? "text-green" : "text-subtle hover:text-ink",
						)}
					>
						<Icon name={copiedCsv ? "check" : "copy"} size={11} />
						<span>CSV</span>
					</button>
					<button
						type="button"
						onClick={() => copyMd(formatTableAsMarkdown(parsed.headers, displayRows))}
						title="Copy table as Markdown"
						aria-label="Copy Markdown"
						data-md-table-copy-md=""
						className={cx(
							"inline-flex h-5 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 font-mono text-[11px] transition-colors hover:bg-hover",
							copiedMd ? "text-green" : "text-subtle hover:text-ink",
						)}
					>
						<Icon name={copiedMd ? "check" : "copy"} size={11} />
						<span>MD</span>
					</button>
				</div>
			)}

			<div className="max-w-full overflow-x-auto">
				<table className="!my-0 !w-full">
					<thead>
						{table.getHeaderGroups().map((headerGroup) => (
							<tr key={headerGroup.id}>
								{headerGroup.headers.map((header) => {
									const meta = header.column.columnDef.meta;
									const colIdx = meta?.colIdx ?? 0;
									const align = meta?.header.align;
									const activeSort = header.column.getIsSorted();
									return (
										<th
											key={header.id}
											style={align ? { textAlign: align } : undefined}
											className="!p-0"
											aria-sort={activeSort === "asc" ? "ascending" : activeSort === "desc" ? "descending" : "none"}
										>
											<button
												type="button"
												onClick={header.column.getToggleSortingHandler()}
												data-md-table-sort={String(colIdx)}
												className={cx(
													"group/th flex w-full cursor-pointer items-center gap-1.5 px-[14px] py-[10px] text-left font-semibold text-ink transition-colors hover:bg-hover/40",
													align === "right" && "justify-end",
													align === "center" && "justify-center",
												)}
											>
												<span>
													<table.FlexRender header={header} />
												</span>
												{activeSort === "asc" ? (
													<ArrowUp
														size={11}
														strokeWidth={UI_ICON_STROKE}
														absoluteStrokeWidth
														className="shrink-0 text-ink"
														aria-hidden="true"
													/>
												) : activeSort === "desc" ? (
													<ArrowDown
														size={11}
														strokeWidth={UI_ICON_STROKE}
														absoluteStrokeWidth
														className="shrink-0 text-ink"
														aria-hidden="true"
													/>
												) : (
													<ArrowUpDown
														size={11}
														strokeWidth={UI_ICON_STROKE}
														absoluteStrokeWidth
														className="shrink-0 text-subtle opacity-0 transition-opacity group-hover/th:opacity-55"
														aria-hidden="true"
													/>
												)}
											</button>
										</th>
									);
								})}
							</tr>
						))}
					</thead>
					<tbody>
						{tableRows.length === 0 ? (
							<tr>
								<td colSpan={parsed.headers.length} className="!py-3 text-[12px] italic text-subtle">
									No rows match “{query.trim()}”.
								</td>
							</tr>
						) : (
							tableRows.map((row) => (
								<tr key={row.id}>
									{row.getAllCells().map((cell) => {
										const meta = cell.column.columnDef.meta;
										const colIdx = meta?.colIdx ?? 0;
										const align = row.original.cells[colIdx]?.align ?? meta?.header.align;
										return (
											<td key={cell.id} style={align ? { textAlign: align } : undefined}>
												<table.FlexRender cell={cell} />
											</td>
										);
									})}
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>
		</div>
	);
}

/**
 * Enhances settled GFM Markdown tables with local client-side column sorting, optional row filtering,
 * and 1-click Copy CSV / Copy Markdown while preserving all rich React cell children (file chips, links, code).
 */
export function InteractiveMarkdownTable({ children }: { children: ReactNode }) {
	const parsed = useMemo(() => parseReactTableChildren(children), [children]);

	if (!parsed || parsed.rows.length < 2) {
		return (
			<div className="overflow-hidden rounded-[6px] border border-line bg-page" data-markdown-table="">
				<div className="max-w-full overflow-x-auto">
					<table className="!my-0 !w-full">{children}</table>
				</div>
			</div>
		);
	}

	return <InteractiveMarkdownTableView parsed={parsed} />;
}
