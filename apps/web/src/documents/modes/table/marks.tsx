/**
 * Marks on cells, rows, and columns: open comments, and changes of agents that wait for a decision. Rows carry the changes of their own
 * cells; the shell knows the comments, the changes of columns, and which of all is the active one.
 */
import type { ColumnId, RowId, TableRow } from "@pika/documents/table";
import { placeOfAnchor } from "@pika/documents/table";
import { CircleDashed, MessageSquare, Pencil } from "lucide-react";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { cn } from "../../../components/ui";
import { IconButton } from "../../../components/ui/button";
import { Pressable } from "../../../components/ui/pressable";
import type { ModeShell } from "../../mode";
import { INLINE_ICON } from "./icons";

/** What one place shows: at most one comment and one change, the active one first. */
export interface Mark {
	proposed?: boolean;
	deletion?: boolean;
	outdated?: boolean;
	suggested?: { before: string; after: string };
	thread?: string;
	change?: string;
	active: boolean;
	/** The comment waits for the owner. */
	waiting?: boolean;
}
interface Marks {
	proposals: number;
	/** By `row`, `row/column`, and `/column`. */
	places: ReadonlyMap<string, Mark>;
	/** The columns of a row with a comment or change known to the shell. */
	columnsOf: ReadonlyMap<RowId, readonly ColumnId[]>;
	activeChange: string | undefined;
	/** False in an old version, whose rows can still name changes. */
	shown: boolean;
	activateThread: ModeShell["activateThread"];
	activateChange: ModeShell["activateChange"];
}
const keyOf = (rowId: RowId | undefined, columnId?: ColumnId): string => `${rowId ?? ""}${columnId === undefined ? "" : `/${columnId}`}`;
const NONE: Marks = {
	proposals: 0,
	places: new Map(),
	columnsOf: new Map(),
	activeChange: undefined,
	shown: false,
	activateThread: () => {},
	activateChange: () => {},
};
const MarksContext = createContext<Marks>(NONE);

export function MarksProvider({ shell, shown, children }: { shell: ModeShell; shown: boolean; children: ReactNode }) {
	const { threads, changes, activateThread, activateChange } = shell;
	const marks = useMemo((): Marks => {
		const places = new Map<string, Mark>();
		const columnsOf = new Map<RowId, ColumnId[]>();
		for (const [kind, items] of [["thread", threads] as const, ["change", changes] as const]) {
			for (const item of items) {
				const { id, anchor, active } = item;
				const waiting = "waiting" in item && item.waiting === true;
				const place = placeOfAnchor(anchor);
				// Rows name the changes of their own cells, and stop when the owner overwrites one. A change goes on naming all its places.
				if (!place || (kind === "change" && place.kind === "cell" && !("proposed" in item && item.proposed))) continue;
				const [rowId, columnId] = [place.kind === "column" ? undefined : place.rowId, place.kind === "row" ? undefined : place.columnId];
				const key = keyOf(rowId, columnId);
				const known = places.get(key);
				const proposal = "proposed" in item && !!item.proposed;
				// Keep the pending direct edit behind the proposal, even when
				// its card takes focus. It returns after the proposal is settled.
				if (kind === "change" && known?.proposed && !proposal) continue;
				if (!known?.[kind] || (proposal && !known.proposed) || active || (waiting && !known.waiting && !known.active))
					places.set(key, {
						...known,
						...(kind === "change" && {
							proposed: proposal,
							deletion: "proposed" in item && item.proposed === "deleted",
							outdated: "part" in item && !!item.part?.why,
						}),
						...("part" in item &&
							item.part &&
							place.kind === "cell" && { suggested: { before: item.part.before?.text ?? "", after: item.part.after?.text ?? "" } }),
						[kind]: id,
						active: active || (known?.active ?? false),
						...(kind === "thread" && { waiting }),
					});
				if (rowId !== undefined && columnId !== undefined && !columnsOf.get(rowId)?.includes(columnId))
					columnsOf.set(rowId, [...(columnsOf.get(rowId) ?? []), columnId]);
			}
		}
		const proposals =
			shell.review?.groups.reduce((n, group) => group.edits.reduce((sum, edit) => sum + (edit.parts?.length ?? 1), n), 0) ?? 0;
		return {
			proposals,
			places,
			columnsOf,
			activeChange: changes.find((change) => change.active)?.id,
			shown,
			activateThread,
			activateChange,
		};
	}, [threads, changes, activateThread, activateChange, shown, shell.review]);
	return <MarksContext value={marks}>{children}</MarksContext>;
}

export function useProposalCount() {
	return useContext(MarksContext).proposals;
}

type Marked = Pick<TableRow, "id" | "marks" | "insertedBy">;
export interface RowMarks {
	/** Of the row as a whole; `change` is the one that inserted it. */
	row: Mark | undefined;
	cell(columnId: ColumnId): Mark | undefined;
	/** One for all of it, where a card has room for no more. */
	any: Mark | undefined;
}
const NO_MARKS: RowMarks = { row: undefined, cell: () => undefined, any: undefined };

function rowMarks(marks: Marks, row: Marked): RowMarks {
	const { places, columnsOf, activeChange } = marks;
	const merged = (known: Mark | undefined, change: string | undefined): Mark | undefined =>
		change === undefined || known?.proposed
			? known
			: { ...known, change: known?.change ?? change, active: (known?.active ?? false) || change === activeChange };
	const whole = merged(places.get(keyOf(row.id)), row.insertedBy);
	const cell = (columnId: ColumnId) => merged(places.get(keyOf(row.id, columnId)), row.marks?.[columnId]);
	const columns = new Set([...(columnsOf.get(row.id) ?? []), ...Object.keys(row.marks ?? {})]);
	const all = [whole, ...[...columns].map(cell)].filter((mark) => mark !== undefined);
	const first = (kind: "thread" | "change") => (all.find((mark) => mark.active && mark[kind]) ?? all.find((mark) => mark[kind]))?.[kind];
	const [thread, change] = [first("thread"), all.find((m) => m.proposed)?.change ?? first("change")];
	const any =
		all.length === 0
			? undefined
			: {
					...all.find((m) => m.change === change),
					...(thread && { thread }),
					...(change && { change }),
					active: all.some((mark) => mark.active),
					waiting: all.some((mark) => mark.thread === thread && mark.waiting),
				};
	return { row: whole, cell, any };
}
export function useRowMarks(row: Marked | undefined): RowMarks {
	const marks = useContext(MarksContext);
	return marks.shown && row ? rowMarks(marks, row) : NO_MARKS;
}
export function useColumnMark(columnId: ColumnId): Mark | undefined {
	const { shown, places } = useContext(MarksContext);
	return shown ? places.get(keyOf(undefined, columnId)) : undefined;
}

/** The ground of a marked place: what an agent wrote is green, a comment that waits for the owner amber. One that waits for somebody else has only its sign. */
export const markLook = (mark: Mark | undefined): string | undefined =>
	mark &&
	cn(
		mark.change && !mark.proposed && (mark.active ? "bg-green-soft inset-ring inset-ring-green-glyph" : "bg-green-soft"),
		mark.proposed && mark.active && "inset-ring inset-ring-yellow-glyph",
		mark.thread && !mark.change && (mark.waiting ? (mark.active ? "bg-mark-wait-active" : "bg-mark-wait") : mark.active && "bg-hover"),
	);

/** A click on them opens the comment or the change beside the table. They never take the focus from the cell. */
export function MarkButtons({ mark, of, className, stale }: { mark: Mark | undefined; of: string; className?: string; stale?: boolean }) {
	const { activateThread, activateChange } = useContext(MarksContext);
	if (!mark) return null;
	const { thread, change, waiting } = mark;
	return (
		<span className={cn("flex shrink-0 items-center", className)} data-mark="">
			{change && (
				<IconButton
					label={stale ? "Outdated proposal in " + of : mark.proposed ? "Proposed change in " + of : `Change by an agent in ${of}`}
					title={
						stale
							? "This cell changed after the proposal."
							: mark.proposed
								? "Proposed change. Accept or revert it"
								: "Changed by an agent. Keep or revert it"
					}
					size="icon-xs"
					tabIndex={-1}
					className={cn("rounded-xs", mark.proposed ? "text-yellow" : "text-green")}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => activateChange(change)}
					data-mark-change={change}
				>
					{mark.proposed ? <CircleDashed {...INLINE_ICON} /> : <Pencil {...INLINE_ICON} />}
				</IconButton>
			)}
			{thread && (
				<IconButton
					label={`Comment on ${of}${waiting ? ", waits for you" : ""}`}
					title={waiting ? "A comment waits for you" : "Show the comment"}
					size="icon-xs"
					tabIndex={-1}
					className={cn("relative rounded-xs", waiting ? "text-yellow" : mark.active ? "text-ink" : "text-muted")}
					onMouseDown={(event) => event.preventDefault()}
					onClick={() => activateThread(thread)}
					data-mark-thread={thread}
				>
					<MessageSquare {...INLINE_ICON} />
					{waiting && <span className="absolute top-0 right-0 size-2 rounded-full bg-yellow-glyph" />}
				</IconButton>
			)}
		</span>
	);
}

/** The number of a row. With a mark it is the button itself: there is no room beside a long number. */
export function RowNumber({ mark, index }: { mark: Mark | undefined; index: number }) {
	const { activateThread, activateChange } = useContext(MarksContext);
	const { thread, change, waiting } = mark ?? {};
	return (
		<>
			{change && (
				<Pressable
					tabIndex={-1}
					aria-label={
						mark?.proposed
							? (mark.outdated ? "Outdated " : "") + (mark.deletion ? "Proposed deletion of row " : "Proposed change to row ") + (index + 1)
							: `Row ${index + 1} was added by an agent`
					}
					title={
						mark?.proposed
							? mark.outdated
								? "This row changed since the proposal."
								: mark.deletion
									? "Proposed deletion. Accept or reject it"
									: "Proposed change. Accept or reject it"
							: "Added by an agent. Keep or revert it"
					}
					className="group/added absolute inset-y-0 left-0 w-3"
					onClick={() => activateChange(change)}
					data-mark=""
					data-mark-change={change}
				>
					<span
						className={cn(
							"block h-full w-0.5 self-stretch group-hover/added:w-1",
							mark?.proposed ? "border-l-2 border-dashed border-yellow-glyph" : "bg-green-glyph",
						)}
					/>
				</Pressable>
			)}
			{thread ? (
				<Pressable
					tabIndex={-1}
					aria-label={`Comment on row ${index + 1}${waiting ? ", waits for you" : ""}`}
					title={waiting ? "A comment waits for you" : "Show the comment"}
					className={cn(
						"h-6 gap-0 rounded-xs px-1 underline decoration-dotted decoration-1 underline-offset-4 hover:bg-hover hover:text-ink",
						mark!.active && "bg-hover text-ink",
						waiting && "text-yellow",
					)}
					onClick={() => activateThread(thread)}
					data-mark=""
					data-mark-thread={thread}
				>
					{waiting && <span className="mr-1 inline-block size-2 rounded-full bg-yellow-glyph" />}
					{index + 1}
				</Pressable>
			) : (
				index + 1
			)}
		</>
	);
}
