/** The lines of the grid. Each is drawn from its own values only, so that a change of one row draws one row. */
import { cellToText } from "@pika/docs-table";
import type { GroupHeader, Summaries, TableColumn, TableRow } from "@pika/documents/table";
import {
	Calendar,
	CheckSquare,
	ChevronDown,
	ChevronRight,
	CircleHelp,
	Clock,
	Hash,
	Link,
	List,
	type LucideIcon,
	Paperclip,
	Tags,
	Type,
	UserRound,
} from "lucide-react";
import { type MouseEvent, memo } from "react";
import { cn } from "../../../components/ui";
import { CellView, formatNumber, GroupName, SummaryView, shownText } from "./CellView";
import type { ShownColumn } from "./columns";
import { GUTTER_WIDTH, ROW_HEIGHT, type Span } from "./geometry";
import { UploadMark } from "./files";
import { ICON } from "./icons";
import { MarkButtons, markLook, RowNumber, useColumnMark, useRowMarks } from "./marks";

const TYPE_ICONS: Record<string, LucideIcon> = {
	text: Type,
	number: Hash,
	select: List,
	multi_select: Tags,
	date: Calendar,
	checkbox: CheckSquare,
	link: Link,
	file: Paperclip,
	created_time: Clock,
	edited_time: Clock,
	created_by: UserRound,
	edited_by: UserRound,
};
export const typeIcon = (type: string): LucideIcon => TYPE_ICONS[type] ?? CircleHelp;

interface Columns {
	columns: readonly ShownColumn[];
	offsets: readonly number[];
	/** The scrolling columns to draw; the frozen one always is. */
	from: number;
	to: number;
	width: number;
}

export function HeaderCell({
	column,
	col,
	left,
	width,
	selected,
	onMenu,
}: {
	column: ShownColumn;
	col: number;
	left?: number;
	width: number;
	selected: boolean;
	onMenu?: ((columnId: string, anchor: Element) => void) | undefined;
}) {
	const Icon = typeIcon(column.type);
	const mark = useColumnMark(column.id);
	return (
		<div
			role="columnheader"
			aria-colindex={col + 2}
			className={cn(
				"group/header flex h-full items-center gap-2 border-r border-line px-2 text-ui text-muted hover:bg-hover",
				left !== undefined ? "absolute top-0" : "relative shrink-0",
				selected && "bg-accent-soft text-ink",
				markLook(mark),
			)}
			style={{ width, ...(left !== undefined ? { left } : {}) }}
			data-column={column.id}
		>
			<Icon {...ICON} className="shrink-0 text-subtle" />
			<span className="min-w-0 flex-1 truncate">{column.name}</span>
			<MarkButtons mark={mark} of={column.name} className={onMenu && (selected ? "mr-6" : "group-hover/header:mr-6")} />
			{onMenu && (
				<button
					type="button"
					tabIndex={-1}
					aria-label={`Menu of ${column.name}`}
					onClick={(event: MouseEvent<HTMLElement>) => onMenu(column.id, event.currentTarget)}
					className={cn(
						"absolute right-2 flex size-6 items-center justify-center rounded-xs bg-soft hover:text-ink focus-visible:opacity-100",
						selected ? "opacity-100" : "opacity-0 group-hover/header:opacity-100",
					)}
					data-menu=""
				>
					<ChevronDown {...ICON} />
				</button>
			)}
			<span className="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize" data-resize="" />
		</div>
	);
}

export const GridRow = memo(function GridRow({
	row,
	index,
	line,
	columns,
	offsets,
	from,
	to,
	width,
	idPrefix,
	caret,
	rowSelected,
	onRowMenu,
	onOpen,
}: Columns & {
	row: TableRow | undefined;
	index: number;
	line: number;
	idPrefix: string;
	caret: number;
	rowSelected?: boolean;
	onRowMenu?: ((anchor: Element) => void) | undefined;
	/** `clicks` is 0 when no pointer pressed the button. */
	onOpen: (row: TableRow, clicks: number) => void;
}) {
	const marks = useRowMarks(row);
	const cell = (col: number) => {
		const column = columns[col]!;
		const mark = marks.cell(column.id);
		const stale = !!(mark?.suggested && row && mark.suggested.before !== cellToText(column, row.cells[column.id] ?? null));
		return (
			<div
				key={column.id}
				id={`${idPrefix}-${index}-${col}`}
				role="gridcell"
				aria-colindex={col + 2}
				aria-selected={caret === col}
				className={cn(
					"flex h-full items-center overflow-hidden border-r border-line px-2 text-ui whitespace-nowrap",
					col > 0 ? "absolute top-0" : "relative",
					stale ? "bg-mark-wait" : markLook(mark),
				)}
				style={{ width: offsets[col + 1]! - offsets[col]!, ...(col > 0 ? { left: offsets[col] } : {}) }}
			>
				{mark?.suggested && row && !stale ? (
					<ProposedCell
						before={shownText(column, row.cells[column.id] ?? null)}
						after={mark.suggested.after}
						width={offsets[col + 1]! - offsets[col]!}
					/>
				) : row ? (
					<CellView column={column} value={row.cells[column.id]} />
				) : (
					<span className="h-2 w-3/5 rounded-xs bg-skeleton" data-placeholder="" />
				)}
				{column.type === "file" && row && <UploadMark rowId={row.id} columnId={column.id} />}
				{mark && <MarkButtons mark={mark} stale={stale} of={`${column.name}, row ${index + 1}`} className="-mr-1.5 ml-auto pl-1" />}
				{col === 0 && row && !row.deleted && (
					<button
						type="button"
						tabIndex={-1}
						aria-label={`Open the page of row ${index + 1}`}
						onClick={(event) => onOpen(row, event.detail)}
						className={cn(
							"absolute h-6 rounded-xs border border-line bg-raised px-1 text-meta text-muted hover:text-ink",
							mark?.thread && mark.change ? "right-[52px]" : mark ? "right-7" : "right-0.5",
							caret < 0 && "opacity-0 group-hover/row:opacity-100",
						)}
						data-menu=""
						data-open-row=""
					>
						Open
					</button>
				)}
			</div>
		);
	};
	const indexes = Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
	return (
		<div
			role="row"
			aria-rowindex={line + 2}
			aria-busy={row ? undefined : true}
			aria-disabled={row?.deleted ? true : undefined}
			className={cn("group/row absolute left-0 border-b border-line [contain:layout_style]", row?.deleted && "text-subtle line-through")}
			style={{ top: line * ROW_HEIGHT, width, height: ROW_HEIGHT }}
			data-row={row?.id}
			data-moved={row?.moved ? "" : undefined}
		>
			<div role="presentation" className="sticky left-0 z-10 flex h-full w-max bg-page">
				<div
					role="rowheader"
					aria-colindex={1}
					className={cn(
						"relative flex h-full shrink-0 items-center justify-end pr-2 text-meta tnum",
						row?.moved ? "text-ink" : "text-subtle",
						marks.row?.change && markLook(marks.row),
					)}
					style={{ width: GUTTER_WIDTH }}
					title={row?.moved ? "This row moves when you leave it" : undefined}
					data-gutter=""
				>
					<RowNumber mark={marks.row} index={index} />
					{rowSelected && onRowMenu && row && !row.deleted && (
						<button
							type="button"
							tabIndex={-1}
							aria-label={`Menu of row ${index + 1}`}
							onClick={(event: MouseEvent<HTMLElement>) => onRowMenu(event.currentTarget)}
							className="absolute inset-y-0.5 right-0.5 flex size-6 items-center justify-center rounded-xs bg-soft text-muted hover:text-ink"
							data-menu=""
							data-row-menu=""
						>
							<ChevronDown {...ICON} />
						</button>
					)}
				</div>
				{columns[0] && cell(0)}
			</div>
			{indexes.map(cell)}
		</div>
	);
});

/** The line of a group: its value and count stay at the left, what its columns add up to stands below their names. */
export const GroupLine = memo(function GroupLine({
	group,
	groupedBy,
	line,
	columns,
	offsets,
	from,
	to,
	width,
	onToggle,
}: Columns & { group: GroupHeader; groupedBy: TableColumn | undefined; line: number; onToggle: (group: GroupHeader) => void }) {
	const Chevron = group.collapsed ? ChevronRight : ChevronDown;
	return (
		<div
			role="row"
			aria-rowindex={line + 2}
			className="absolute left-0 border-b border-line bg-soft [contain:layout_style]"
			style={{ top: line * ROW_HEIGHT, width, height: ROW_HEIGHT }}
			data-group={group.key}
		>
			<div
				role="gridcell"
				aria-colindex={1}
				className="sticky left-0 z-10 flex h-full items-center bg-soft px-2"
				style={{ width: offsets[1] }}
			>
				<button
					type="button"
					tabIndex={-1}
					aria-expanded={!group.collapsed}
					onClick={() => onToggle(group)}
					className="flex h-7 min-w-0 items-center gap-2 text-ui font-medium text-ink"
				>
					<Chevron {...ICON} className="shrink-0 text-muted" />
					{groupedBy ? <GroupName column={groupedBy} value={group.value} /> : <span>Group</span>}
					<span className="text-meta font-normal text-subtle tnum">{formatNumber(group.count)}</span>
				</button>
			</div>
			<SummaryCells columns={columns} offsets={offsets} from={from} to={to} summaries={group.summaries} />
		</div>
	);
});

/** The summaries of the scrolling columns, each below its column. */
export function SummaryCells({
	columns,
	offsets,
	from,
	to,
	summaries,
	onMenu,
}: Omit<Columns, "width"> & { summaries: Summaries; onMenu?: SummaryMenuOpener | undefined }) {
	return columns.slice(from, to).map((column, i) => (
		<div
			key={column.id}
			role="gridcell"
			aria-colindex={from + i + 2}
			className="absolute inset-y-0 flex px-2"
			style={{ left: offsets[from + i], width: offsets[from + i + 1]! - offsets[from + i]! }}
		>
			<SummaryCell column={column} summary={summaries[column.id]} onMenu={onMenu} />
		</div>
	));
}
export type SummaryMenuOpener = (columnId: string, anchor: Element) => void;
export function SummaryCell({
	column,
	summary,
	onMenu,
}: {
	column: ShownColumn;
	summary: Summaries[string] | undefined;
	onMenu?: SummaryMenuOpener | undefined;
}) {
	if (!onMenu) return <SummaryView column={column} summary={summary} />;
	const empty = Object.keys(summary ?? {}).length === 0;
	return (
		<button
			type="button"
			tabIndex={-1}
			aria-label={`Summary of ${column.name}`}
			onClick={(event) => onMenu(column.id, event.currentTarget)}
			className="group/summary flex min-w-0 flex-1 items-center"
			data-menu=""
		>
			{empty ? (
				<span className="ml-auto text-meta text-subtle opacity-0 group-hover/summary:opacity-100 group-focus-visible/summary:opacity-100">
					Summary
				</span>
			) : (
				<SummaryView column={column} summary={summary} />
			)}
		</button>
	);
}

/** A rectangle over the cells, in two parts: one that scrolls below the frozen column, and one that stays with it. */
export function Highlight({
	lines,
	left,
	right,
	offsets,
	frozen,
	caret = false,
}: {
	lines: Span;
	left: number;
	right: number;
	offsets: readonly number[];
	frozen: boolean;
	caret?: boolean;
}) {
	const from = frozen ? 0 : Math.max(1, left);
	const to = frozen ? 0 : right;
	if (frozen ? left > 0 : to < from) return null;
	const style = { top: lines.from * ROW_HEIGHT, height: (lines.to - lines.from) * ROW_HEIGHT, width: offsets[to + 1]! - offsets[from]! };
	const look = cn("pointer-events-none", caret ? "border-2 border-accent" : "bg-accent-soft");
	if (!frozen) return <div role="presentation" className={cn("absolute z-[5]", look)} style={{ ...style, left: offsets[from] }} />;
	return (
		<div role="presentation" className="pointer-events-none absolute inset-x-0 z-20" style={{ top: style.top, height: style.height }}>
			<div className={cn("sticky h-full", look)} style={{ left: GUTTER_WIDTH, marginLeft: GUTTER_WIDTH, width: style.width }} />
		</div>
	);
}

function ProposedCell({ before, after, width }: { before: string; after: string; width: number }) {
	const old = before || "Empty",
		next = after || "Empty";
	const fits = (old.length + next.length) * 7 + 46 <= width;
	return (
		<span data-proposed-cell="" title={old + " → " + next} className="flex min-w-0 items-center gap-1 overflow-hidden">
			{fits && <del className="min-w-0 truncate rounded-xs bg-del px-0.5 text-on-del">{old}</del>}
			<ins className="max-w-full shrink-0 truncate rounded-xs bg-add px-0.5 text-on-add">{next}</ins>
		</span>
	);
}
