/**
 * What the grid knows and does, without React and without elements: the caret, the open editor, and what the query is told about
 * them. The text being written lives in the one text field; `text` here mirrors it. Rows are counted in the whole query, also with
 * groups; `lines.ts` says where they are on screen.
 */
import { cellToText } from "@pika/docs-table";
import { newId } from "@pika/documents";
import { docAddress } from "@pika/documents/browser";
import {
	type CellRange,
	type ColumnId,
	type EditResult,
	type GroupHeader,
	isStaleRevision,
	type OpenRow,
	type PastedText,
	type QueryState,
	type RevisionChange,
	type RowCells,
	type RowId,
	type RowPosition,
	TABLE_LIMITS,
	type TableColumn,
	type TableOp,
	type TablePlace,
	type TableQuery,
	type TableQueryInput,
	type TableRangeIds,
	type TableRow,
	type TableSession,
	type TableView,
	type ViewId,
	type ViewSettings,
} from "@pika/documents/table";
import { type Holder, Outbox } from "@pika/outbox";
import { createStore, type StoreApi } from "zustand";
import { errorText } from "../../hooks";
import { fits, shownText } from "./CellView";
import {
	type CellDraft,
	cellDraftsOf,
	dropCellDraft,
	followCellDrafts,
	type HolderRef,
	keepCellDraft,
	type NewCellDraft,
	OpenCell,
} from "./cells";
import { parseTsv, toTsv } from "./clipboard";
import { isEditable, type ShownColumn, shownColumns, takesText, withMovedColumn, withViewColumn } from "./columns";
import {
	clipped,
	type Described,
	describeCell,
	describeCells,
	describeColumns,
	describeRows,
	NAMED,
	type RowsView,
	type ShownIn,
} from "./describe";
import { isTakingBack, type Refused, refusalText, takeBack } from "./edit/send";
import {
	type AuthorOf,
	type Editing,
	type Entry,
	editedValue,
	entriesOf,
	isUntouched,
	noticed,
	type Picker,
	rawText,
	sameValue,
	shorten,
	startEditing,
	toggleEntry,
	writeOps,
} from "./edit/value";
import {
	bodyHeight,
	columnOffsets,
	HEADER_HEIGHT,
	ROW_HEIGHT,
	rowShift,
	type Span,
	SUMMARY_HEIGHT,
	scrollToCell,
	type Viewport,
	visibleLines,
	widen,
} from "./geometry";
import {
	atLine,
	type Block,
	blockOf,
	foldShift,
	isShown,
	type Line,
	type Lines,
	lineOfRow,
	linesOf,
	ordinalOf,
	rowOfOrdinal,
	spansOf,
} from "./lines";
import { commandOf, type Direction, type KeyPress, move, step, target } from "./movement";
import { hasOptions } from "./options";
import { orderDecision } from "./order";
import { linesToLoad, Speed } from "./prefetch";
import { blockOfPlaces, findBlock, MOST_RANGE_IDS, type RangeOutcome, type RowPlaces } from "./ranges";
import {
	type CellRef,
	cellCount,
	clampCell,
	extendTo,
	followIndex,
	type PressedCell,
	type Range,
	rangeCols,
	rangeOf,
	rangeRows,
	type Selection,
	type Size,
	selectAll,
	selectCell,
	selectColumn,
	selectRow,
	shiftIndex,
	staysWhole,
} from "./selection";
import { editableIn, planPaste } from "./transfer";

/** One line to draw. A row that still loads has its place only. */
export type DrawnLine = Line & { line: number; data?: TableRow | undefined };

export interface GridState {
	columns: readonly ShownColumn[];
	query: QueryState;
	lines: Lines;
	selection: Selection;
	editing: Editing | null;
	composing: boolean;
	dragging: boolean;
	viewport: Viewport;
	drawn: readonly DrawnLine[];
	/** The cell whose files are listed. */
	files: { rowId: RowId; columnId: ColumnId } | null;
	/** A column being resized. */
	resizing: { columnId: ColumnId; width: number } | null;
	notice: string | null;
	/** The notice is of the owner's own undo or redo, and stands before the sentence about a lost selection. */
	ofStep: boolean;
	/** What the server works on; no second action of this kind starts meanwhile. */
	busy: string | null;
	/** Text that did not fit its column, also of earlier visits. */
	drafts: readonly CellDraft[];
	/** Where the view has to scroll after it is drawn: `by` keeps the rows still, `to` shows a place. */
	scroll: { by: number } | { to: { top: number; left: number } } | null;
}

/** The text field, as far as the grid tells it what to do. */
export interface FieldHandle {
	write(text: string): void;
	insert(text: string): void;
	focus(): void;
	/** Ends a composition as the browser does, with the letters that are on screen, and keeps the focus. */
	settle(): void;
}

export interface GridOptions {
	table: TableSession;
	documentId: string;
	holder?: HolderRef | undefined;
	viewId: ViewId;
	/** Search and quick filter, which are not stored in the view. */
	input?: Omit<TableQueryInput, "viewId" | "definition">;
	readOnly?: boolean;
	/** Opens the page of a row. */
	openRow?: (rowId: RowId) => void;
	/** Stores files and adds them to a cell. */
	addFiles?: (cell: { rowId: RowId; column: TableColumn }, files: readonly File[]) => void;
	authorOf?: AuthorOf;
	/** For what has to be said when the grid itself is gone. */
	notify?: (message: string, tone: "info" | "error") => (() => void) | void;
}

export type After = Direction | "next" | "previous" | "stay";

const EMPTY: Viewport = { top: 0, left: 0, width: 0, height: 0 };
const PROBLEM_GONE = "This row was deleted. Copy your text, or press Escape.";
const PAGE_CLOSED = "The page closed first";
const NOT_CHOSEN = "No option was chosen";
const PROBLEM_LOADING = "This row is still loading. Try again in a moment.";
const WAIT = "Wait until this is done:";
const READ_ONLY = "This table is read-only.";
const NOT_IN_VIEW = "The row of this text is not in this view. It was deleted, or a filter hides it.";
const DELETED_ROW = "The row of this text was deleted. Copy the text.";
const HIDDEN_ROW = "The row of this text is there, but this view does not show it: a filter or the search hides it.";
const STALE = "Nothing was changed: the rows moved in the meantime. Check what is selected, and try again.";
/** What the owner is told of a row that is not in the view, when it is asked for. */
const ANSWER_MS = 3_000;
/** The first window, asked for before the number of rows is known. */
const FIRST_ROWS = 100;
/** The row was deleted, a filter hides it, or its group is folded. */
const ROW_LEFT = "The selected row is no longer shown in this view. Select a cell.";
const NOT_FOUND = "The selected row could not be found again. Select a cell.";
const lostText = (cells: number): string => `${count.format(cells)} cells are no longer selected: the table changed. Select again.`;
const count = new Intl.NumberFormat("en-US");
const many = (n: number, one: string, more = `${one}s`): string => `${count.format(n)} ${n === 1 ? one : more}`;

/** Throws what `openQuery` throws, such as too many open queries. */
export class GridController implements Picker, RowsView {
	element: HTMLElement | undefined;
	readonly store: StoreApi<GridState>;
	readonly query: TableQuery;
	readonly table: TableSession;
	readonly readOnly: boolean;
	private field: FieldHandle | undefined;
	private readonly stops: (() => void)[];
	private release: (() => void) | undefined;
	/** The revision that is drawn. */
	private drawn: string;
	/** Filter, sorts, and grouping that revision was made with. */
	private asked: string;
	/** The row under the caret, also while it is not loaded. */
	private caret: { rowId: RowId; index: number } | undefined;
	/** The caret's row while the server is asked where it is; another row stands at the place meanwhile. */
	private sought: RowId | undefined;
	private pinned: RowId | null = null;
	/** By group, as the query was told. */
	private readonly windows = new Map<string | undefined, Span>();
	/** The lines asked for, in the order of a revision. */
	private loading: { lines: Span; revision: string } | undefined;
	private readonly speed = new Speed();
	/** Lines per millisecond of the scroll that goes on. */
	private pace = 0;
	private kept: readonly { rowId: RowId; index: number }[] = [];
	private keptKey = "";
	/** A new row that takes the caret as soon as it is there. */
	private awaited: RowId | undefined;
	private disposed = false;
	private committing = false;
	readonly holder: HolderRef;
	private readonly ownedHolder: Holder | undefined;
	private readonly openText: OpenCell;

	constructor(private readonly options: GridOptions) {
		const { table, input } = options;
		if (options.holder) {
			this.holder = options.holder;
		} else {
			const fallback = new Outbox(undefined, { openThrottleMs: 0, beforeUnload: false }).open(docAddress(options.documentId));
			this.holder = fallback;
			this.ownedHolder = fallback;
		}
		this.openText = new OpenCell(this.holder);
		this.table = table;
		this.readOnly = options.readOnly ?? false;
		this.query = table.openQuery({ ...input, viewId: options.viewId });
		const query = this.query.state.get();
		this.drawn = query.revision;
		this.asked = this.question();
		this.store = createStore<GridState>(() => ({
			columns: this.shown(),
			query,
			lines: linesOf(query.total, query.groups),
			selection: selectCell({ row: 0, col: 0 }),
			editing: null,
			composing: false,
			dragging: false,
			viewport: EMPTY,
			drawn: [],
			files: null,
			resizing: null,
			notice: null,
			ofStep: false,
			busy: null,
			// They belong to the present table, not to an old version of it.
			drafts: this.readOnly ? [] : cellDraftsOf(this.holder, table.schema.get()),
			scroll: null,
		}));
		this.stops = [
			// Both are set before either is told, so whichever comes first has everything.
			this.query.rows.subscribe(() => this.sync()),
			this.query.state.subscribe(() => this.sync()),
			table.schema.subscribe(() => this.columnsChanged()),
			...(this.readOnly
				? []
				: [followCellDrafts(this.holder, () => this.update({ drafts: cellDraftsOf(this.holder, this.table.schema.get()) }))]),
		];
	}

	/** Call it before the session closes: an open cell is still written. */
	dispose(): void {
		if (this.disposed) return;
		const { editing, busy } = this.state;
		if (!this.leave()) this.keepOpenText();
		else if (editing && !this.readOnly && this.isUnpicked(editing)) this.draft(editing, NOT_CHOSEN);
		if (busy)
			this.options.notify?.(`${busy} was not finished when the table was closed. Look at the result when you open it again.`, "info");
		this.disposed = true;
		this.followOpenRow();
		for (const stop of this.stops) stop();
		this.openText.dispose();
		void this.ownedHolder?.close();
		this.release?.();
		this.release = undefined;
		this.query.close();
	}

	/** The server refused what was typed, as for a row somebody just deleted. The session already returned the entry in place under its own id. */
	private keepRefused(rowId: RowId, editing: Editing, reason: string): void {
		if (editing.text.trim() === "") this.refused([], reason);
		else if (this.disposed) this.sayKept(this.draftOf({ ...editing, rowId, problem: reason }, reason));
		else this.update({ drafts: cellDraftsOf(this.holder, this.table.schema.get()), notice: null });
	}
	private keepOpenText(): void {
		const { editing } = this.state;
		if (!editing || (editing.text.trim() === "" && !this.openText.isReopened)) return;
		const draft = this.draftOf(editing, "It was not saved");
		this.openText.leave(draft);
		if (draft.text.trim() !== "") this.sayKept(draft);
	}
	/** What `hidden` and `pagehide` can be the last moment of: an open cell is written, and unsaveable text stays `open` and is flushed. */
	pageEnds(): void {
		const { editing } = this.state;
		if (!this.leave()) this.openText.flush(this.draftOf(this.state.editing!, PAGE_CLOSED));
		else if (editing && this.isUnpicked(editing)) keepCellDraft(this.holder, this.draftOf(editing, NOT_CHOSEN));
	}
	private followText(): void {
		if (this.committing) return;
		const { editing } = this.state;
		if (!editing) return this.openText.end();
		if (editing.text.trim() === "" || isUntouched(editing)) {
			if (this.openText.isReopened) this.openText.holds(this.draftOf(editing, PAGE_CLOSED));
			else this.openText.end();
			return;
		}
		this.openText.holds(this.draftOf(editing, PAGE_CLOSED));
	}
	/** `reason`: when nothing is wrong with the text itself, or with its row. */
	private draftOf(editing: Editing, reason: string): NewCellDraft {
		const { rowId, columnId, began, problem, text } = editing;
		const column = this.columnById(columnId)?.name ?? "a deleted column";
		const why = problem ?? reason;
		return { rowId, columnId, column, text, reason: why.replace(/\.$/, ""), before: began.value };
	}
	/** Leaving chooses no option, so the name that was being written would be gone. */
	private isUnpicked(editing: Editing): boolean {
		const column = this.columnOf(editing);
		return column !== undefined && hasOptions(column) && editing.text.trim() !== "";
	}
	private draft(editing: Editing, reason: string, id?: string): void {
		const draft = this.draftOf(editing, reason);
		keepCellDraft(this.holder, draft, id);
		this.sayKept(draft);
	}
	private sayKept({ text, column, reason }: NewCellDraft): void {
		this.options.notify?.(`“${shorten(text)}” in ${column} was not saved: ${reason}. Open the table again to correct it.`, "error");
	}

	focus(): void {
		this.field?.focus();
	}
	attach(field: FieldHandle | undefined): void {
		this.field = field;
	}

	get state(): GridState {
		return this.store.getState();
	}
	get view(): TableView | undefined {
		return this.table.schema.get()?.views.find((view) => view.id === this.options.viewId);
	}
	get size(): Size {
		return { rows: this.state.query.total, cols: this.state.columns.length };
	}
	get range(): Range {
		return rangeOf(this.state.selection, this.size);
	}
	/** Fewer rows than the table has, because of a filter or a search. */
	get narrowed(): boolean {
		const { search, quickFilter, reviewRows } = this.options.input ?? {};
		return Boolean(search?.trim() || quickFilter || reviewRows || this.view?.filter);
	}
	columnById(columnId: ColumnId | undefined): TableColumn | undefined {
		return this.table.schema.get()?.columns.find((column) => column.id === columnId);
	}
	/** Folded groups where the view cannot be written, as in an old version: only for looking. */
	private folded: readonly string[] | undefined;
	private queryInput(): TableQueryInput {
		const { input, viewId } = this.options;
		const { view, folded } = this;
		if (!folded || !view?.group) return { ...input, viewId };
		const { filter, sorts, group, columns } = view;
		const summaries = columns.flatMap(({ columnId, summaries: kinds = [] }) => (kinds.length > 0 ? [{ columnId, kinds }] : []));
		return {
			...input,
			definition: { ...(filter && { filter }), ...(sorts && { sorts }), group: { ...group, collapsed: [...folded] }, summaries },
		};
	}
	/** What decides which rows come first; folding a group does not. */
	private question(): string {
		const { filter, sorts, group } = this.view ?? {};
		return JSON.stringify([filter, sorts, group && [group.columnId, group.direction]]);
	}
	private shown(): ShownColumn[] {
		const schema = this.table.schema.get();
		const { view } = this;
		return schema && view ? shownColumns(schema, view) : [];
	}

	offsets(state: Pick<GridState, "columns" | "resizing"> = this.state): number[] {
		return columnOffsets(state.columns.map((column) => (state.resizing?.columnId === column.id ? state.resizing.width : column.width)));
	}

	/** The row at an index of the whole query, when it is loaded. */
	rowAt(index: number, lines: Lines = this.state.lines): TableRow | undefined {
		const block = lines.blocks.find((item) => index >= item.first && index < item.first + item.count);
		return block && this.query.rows.get().at(index - block.first, block.key);
	}
	private indexOfLoaded(rowId: RowId, lines: Lines): number | undefined {
		const row = this.query.rows.get().byId(rowId);
		if (!row) return undefined;
		const block = lines.blocks.find((item) => this.query.rows.get().at(row.index, item.key)?.id === rowId);
		return block && block.first + row.index;
	}
	private wholeIndex({ index, groupKey }: Pick<RowPosition, "index" | "groupKey">, lines: Lines): number {
		return index + (groupKey === undefined ? 0 : (lines.blocks.find((block) => block.key === groupKey)?.first ?? 0));
	}

	// ── State, and what the query learns from it ──────────────────────────────────────────────────────────────────

	private update(patch: Partial<GridState>): void {
		const next = { ...this.state, ...patch };
		if (next.notice !== this.state.notice) next.ofStep = patch.ofStep ?? false;
		if (patch.query) next.lines = linesOf(patch.query.total, patch.query.groups);
		if (patch.viewport || patch.query) {
			const { from, to } = widen(visibleLines(next.viewport, next.lines.total), next.lines.total, 6, 4);
			const same = this.state.drawn[0]?.line === from && this.state.drawn.length === to - from;
			if (patch.query || !same) {
				next.drawn = Array.from({ length: to - from }, (_, i): DrawnLine => {
					const line = atLine(next.lines, from + i)!;
					return { ...line, line: from + i, ...(line.row !== undefined && { data: this.rowAt(line.row, next.lines) }) };
				});
			}
		}
		this.store.setState(next, true);
		if ("editing" in patch) this.followText();
		this.followOpenRow();
		this.tellQuery();
	}
	/** The row of the open cell, by itself: the query stops telling of it when it is scrolled away. */
	private openRowOfCell: { rowId: RowId; row: OpenRow; stop: () => void } | undefined;
	private followOpenRow(): void {
		const rowId = this.disposed ? undefined : this.state.editing?.rowId;
		if (this.openRowOfCell?.rowId === rowId) return;
		this.openRowOfCell?.stop();
		this.openRowOfCell?.row.close();
		this.openRowOfCell = undefined;
		if (rowId === undefined) return;
		const row = this.table.openRow(rowId);
		const look = () => {
			const { editing, busy } = this.state;
			if (editing?.rowId !== rowId) return;
			const next = noticed(editing, row.row.get(), busy !== null || isTakingBack(this.table));
			if (next !== editing) this.update({ editing: next });
		};
		this.openRowOfCell = { rowId, row, stop: row.row.subscribe(look) };
		look();
	}

	private tellQuery(): void {
		if (this.disposed) return;
		const { editing, files, composing, dragging, selection, viewport, lines, query } = this.state;
		const held =
			orderDecision({ editing: editing !== null || files !== null, composing, dragging, selectedCells: cellCount(this.range) }) === "hold";
		if (held) this.release ??= this.query.hold();

		const { row } = selection.focus;
		if (this.caret?.index !== row) this.caret = undefined;
		if (selection.lost === undefined) this.sought = undefined;
		const loaded = this.sought === undefined ? this.rowAt(row) : undefined;
		if (loaded) this.caret = { rowId: loaded.id, index: row };
		const pin = this.caret?.rowId ?? null;
		if (pin !== this.pinned) {
			this.pinned = pin;
			this.query.pin(pin);
		}

		const visible = visibleLines(viewport, lines.total);
		this.keepVisible(visible);

		// After the pin: a release may let the rows move at once.
		if (!held && this.release) {
			const release = this.release;
			this.release = undefined;
			release();
		}

		// After another order the old window says nothing about the rows that are visible now.
		if (this.loading?.revision !== query.revision) this.loading = undefined;
		const asked = linesToLoad(visible, lines.total, this.loading?.lines, this.pace);
		this.loading = { lines: asked, revision: query.revision };
		const wanted = new Map<string | undefined, Span>();
		if (query.status === "loading" && query.total === 0) wanted.set(undefined, { from: 0, to: FIRST_ROWS });
		for (const { block, from, to } of spansOf(lines, asked)) wanted.set(block.key, { from, to });
		for (const key of [...this.windows.keys()]) {
			if (wanted.has(key)) continue;
			this.windows.delete(key);
			this.query.clearWindow(key);
		}
		for (const [key, { from, to }] of wanted) {
			this.windows.set(key, { from, to });
			this.query.setWindow(from, to, key);
		}
	}

	private keepVisible(visible: Span): void {
		const kept: { rowId: RowId; index: number }[] = [];
		const lists = new Map<string | undefined, RowId[]>();
		for (const { block, from, to } of spansOf(this.state.lines, visible)) {
			const ids: RowId[] = [];
			for (let index = from; index < to; index += 1) {
				const row = this.query.rows.get().at(index, block.key);
				if (!row) continue;
				// The rows around the first of the list are loaded with a new order: those of an open cell matter most.
				if (row.id === this.state.editing?.rowId) ids.unshift(row.id);
				else ids.push(row.id);
				kept.push({ rowId: row.id, index: block.first + index });
			}
			if (ids.length > 0) lists.set(block.key, ids);
		}
		const key = JSON.stringify([...lists]);
		// The places as well: they are where the rows are drawn now.
		const before = this.kept;
		this.kept = kept;
		if (key === this.keptKey && before.length === kept.length) return;
		const old = new Map<string | null, unknown>(JSON.parse(this.keptKey || "[]") as [string | null, unknown][]);
		this.keptKey = key;
		for (const [group, ids] of lists) this.query.keepInView(ids, group);
		for (const group of old.keys()) if (!lists.has(group ?? undefined)) this.query.keepInView([], group ?? undefined);
	}

	private sync(): void {
		if (this.disposed) return;
		const state = this.query.state.get();
		if (state.revision !== this.drawn) {
			const { change } = state;
			// A listener before this one can have made an edit; then the steps between are not known.
			const follows = change?.from === this.drawn;
			this.drawn = state.revision;
			this.revised(state, follows ? change : undefined);
		} else this.update({ query: state });
		this.takeAwaited();
	}

	/** Rows came, went, or moved. The caret stays on its row, the view on its first row, and an open editor open. */
	private revised(query: QueryState, change: RevisionChange | undefined): void {
		const { selection, viewport, editing, scroll, lines: before } = this.state;
		this.ends.clear();
		const lines = linesOf(query.total, query.groups);
		const size = { rows: query.total, cols: this.state.columns.length };
		// With groups a splice counts in its group; the rows themselves are loaded then.
		const splices = change?.spliced && !query.groups && !before.blocks[0]?.group ? change.spliced : undefined;
		const { pinned } = change ?? {};
		/** Null: it is gone. Undefined: nobody said. */
		const placeOf = (rowId: RowId | undefined, index: number): number | null | undefined => {
			const loaded = rowId === undefined ? undefined : this.indexOfLoaded(rowId, lines);
			if (loaded !== undefined) return loaded;
			if (rowId !== undefined && pinned?.rowId === rowId)
				return pinned.index === null ? null : this.wholeIndex({ ...pinned, index: pinned.index }, lines);
			// A row taken out can have come back elsewhere, as with the undo of a move.
			return splices ? (followIndex(index, splices) ?? undefined) : undefined;
		};

		const caretId = this.caret?.index === selection.focus.row ? this.caret.rowId : undefined;
		const found = placeOf(caretId, selection.focus.row);
		const place = typeof found === "number" && caretId !== undefined && !isShown(lines, found) ? null : found;
		this.sought = caretId !== undefined && place === undefined ? caretId : undefined;
		/** Why no single cell is selected any more. */
		const lost = place === null ? ROW_LEFT : this.sought !== undefined ? "" : undefined;
		const nearby =
			pinned?.index === null && pinned.neighbour
				? this.wholeIndex(pinned.neighbour, lines)
				: shiftIndex(selection.focus.row, splices ?? []);
		let focus = { row: found ?? nearby, col: selection.focus.col };
		if (query.total > 0 && !isShown(lines, clampCell(focus, size).row))
			focus = { ...focus, row: rowOfOrdinal(lines, ordinalOf(lines, clampCell(focus, size).row)) };
		const whole = selection.kind === "columns" || selection.kind === "all";
		let next: Selection;
		const selected = cellCount(this.range);
		if (selected <= 1) next = { ...selectCell(focus), ...((selection.lost || lost !== undefined) && { lost: selection.lost || lost! }) };
		else if (whole) next = { ...selection, focus, anchor: { ...selection.anchor, row: focus.row } };
		// After splices a rectangle still holds the same rows; after another order it would hold strangers.
		else if (splices && staysWhole(this.range.top, this.range.bottom, splices))
			next = { ...selection, focus, anchor: { row: shiftIndex(selection.anchor.row, splices), col: selection.anchor.col } };
		else {
			// Kept when exactly the same rows still stand together, in the same order. A single one needs not be loaded.
			const alone = rangeRows(this.range) === 1 && typeof place === "number";
			const top = alone ? place : this.members && this.indexOfLoaded(this.members[0]!, lines);
			const same = alone || (top !== undefined && this.members!.every((rowId, i) => this.rowAt(top + i, lines)?.id === rowId));
			const moved = (row: number) => row - this.range.top + (top ?? 0);
			if (same)
				next = {
					...selection,
					focus: { ...selection.focus, row: moved(selection.focus.row) },
					anchor: { ...selection.anchor, row: moved(selection.anchor.row) },
				};
			else next = { ...selectCell(focus), lost: lostText(selected) };
		}
		next = { ...next, anchor: clampCell(next.anchor, size), focus: clampCell(next.focus, size) };
		if (whole) this.sought = undefined;
		this.caret =
			caretId !== undefined && (this.sought !== undefined || typeof place === "number")
				? { rowId: caretId, index: next.focus.row }
				: undefined;

		// In lines, because a group that comes or goes moves the rows below it too.
		const old = this.kept.map(({ rowId, index }) => ({ rowId, index: lineOfRow(before, index) }));
		const now = this.kept.map(({ rowId, index }) => {
			const at = placeOf(rowId, index) ?? this.keptPlace(change, rowId, lines);
			return { rowId, index: typeof at === "number" && isShown(lines, at) ? lineOfRow(lines, at) : null };
		});
		// Another sort or filter is looked at from the top; everything else must not move under the eyes.
		const asked = this.question();
		const anew = asked !== this.asked && !editing;
		this.asked = asked;
		const folded = editing ? undefined : foldShift(before, lines, visibleLines(viewport, before.total));
		const shift = folded ?? rowShift(old, now, editing?.rowId);
		const by = anew ? -viewport.top : shift * ROW_HEIGHT;
		const limit = Math.max(0, lines.total * ROW_HEIGHT - bodyHeight(viewport));
		const moved: GridState["scroll"] =
			scroll && "to" in scroll ? { to: { ...scroll.to, top: scroll.to.top + by } } : { by: (scroll?.by ?? 0) + by };
		const gone = editing !== null && editing.rowId === caretId && found === null;
		this.update({
			query,
			selection: next,
			...(gone && { editing: { ...editing, gone: true, problem: PROBLEM_GONE } }),
			...(by !== 0 && { viewport: { ...viewport, top: Math.max(0, Math.min(viewport.top + by, limit)) }, scroll: moved }),
		});
		if (this.sought !== undefined) void this.findCaret(this.sought);
	}
	private keptPlace(change: RevisionChange | undefined, rowId: RowId, lines: Lines): number | null {
		for (const { groupKey, rows } of change?.kept ?? []) {
			const row = rows.find((item) => item.rowId === rowId && item.index !== null);
			if (row) return this.wholeIndex({ index: row.index!, ...(groupKey !== undefined && { groupKey }) }, lines);
		}
		return null;
	}
	/** The revision did not say where the caret's row is, so the server is asked. A selection made meanwhile counts more. */
	private async findCaret(rowId: RowId): Promise<void> {
		const waits = () => !this.disposed && this.sought === rowId;
		try {
			const found = await this.query.indexOf(rowId);
			if (!waits()) return;
			const { lines, selection, editing } = this.state;
			const row = found ? this.wholeIndex(found, lines) : selection.focus.row;
			const isHere = found !== null && isShown(lines, row);
			this.sought = undefined;
			this.caret = isHere ? { rowId, index: row } : undefined;
			const lost = selection.lost || (isHere ? undefined : ROW_LEFT);
			this.update({
				selection: { ...selectCell({ row: isHere ? row : selection.focus.row, col: selection.focus.col }), ...(lost && { lost }) },
				...(!found && editing?.rowId === rowId && { editing: { ...editing, gone: true, problem: PROBLEM_GONE } }),
			});
		} catch (error) {
			if (!waits()) return;
			console.warn("pika: the row of the caret was not found again", error);
			const { selection } = this.state;
			this.sought = undefined;
			this.update({ selection: { ...selection, lost: selection.lost || NOT_FOUND } });
		}
	}

	private columnsChanged(): void {
		if (this.disposed) return;
		const columns = this.shown();
		const { selection, columns: before } = this.state;
		const at = (col: number): number => {
			const index = columns.findIndex((column) => column.id === before[col]?.id);
			return index < 0 ? Math.max(0, Math.min(col, columns.length - 1)) : index;
		};
		const next: Selection = {
			...selection,
			anchor: { ...selection.anchor, col: at(selection.anchor.col) },
			focus: { ...selection.focus, col: at(selection.focus.col) },
		};
		// Another column in the place of a selected one, or between them, is a stranger as another row is.
		const selected = cellCount(this.range);
		const namesOf = (shown: readonly ShownColumn[], of: Selection): string => {
			const { left, right } = rangeOf(of, { rows: this.size.rows, cols: shown.length });
			return shown
				.slice(left, right + 1)
				.map(({ id }) => id)
				.join();
		};
		const strange =
			selected > 1 && (next.kind === "cells" || next.kind === "columns") && namesOf(before, selection) !== namesOf(columns, next);
		this.update({
			columns,
			selection: strange ? { ...selectCell(next.focus), lost: lostText(selected) } : next,
			...(!this.readOnly && { drafts: cellDraftsOf(this.holder, this.table.schema.get()) }),
		});
	}

	/** Another search or quick filter: other rows, seen from the top. */
	setInput(input: Omit<TableQueryInput, "viewId" | "definition">): void {
		// With another view the old grid hears of the input once more, after it has listed its open text.
		if (this.disposed || JSON.stringify(input) === JSON.stringify(this.options.input ?? {})) return;
		if (!this.finish("stay")) this.keepOpenText();
		this.options.input = input;
		this.caret = undefined;
		this.kept = [];
		const { viewport, selection } = this.state;
		this.update({
			editing: null,
			selection: selectCell({ row: 0, col: selection.focus.col }),
			viewport: { ...viewport, top: 0 },
			scroll: { to: { top: 0, left: viewport.left } },
			...(!this.readOnly && { drafts: cellDraftsOf(this.holder, this.table.schema.get()) }),
		});
		this.query.update(this.queryInput());
	}
	/** After an error. */
	retry(): void {
		this.query.update(this.queryInput());
	}

	setViewport(viewport: Viewport): void {
		const now = this.state.viewport;
		if (now.top === viewport.top && now.left === viewport.left && now.width === viewport.width && now.height === viewport.height) return;
		this.pace = this.speed.moved(viewport.top / ROW_HEIGHT, performance.now());
		this.update({ viewport });
	}
	/** The view has scrolled as asked. */
	scrolled(): void {
		if (this.state.scroll) this.update({ scroll: null });
	}
	show(row: number, col: number): void {
		const { viewport, lines } = this.state;
		const to = scrollToCell(viewport, this.offsets(), lineOfRow(lines, row), col);
		if (to.top === viewport.top && to.left === viewport.left) return;
		this.update({ viewport: { ...viewport, ...to }, scroll: { to } });
	}

	// ── What the shell asks ───────────────────────────────────────────────────────────────────────────────────────

	subscribe(listener: () => void): () => void {
		return this.store.subscribe(listener);
	}
	get unsettled(): boolean {
		return this.state.composing || this.state.dragging;
	}
	get editing(): boolean {
		return this.state.editing !== null || this.state.files !== null;
	}
	described(): Described | null | undefined {
		const schema = this.table.schema.get();
		const { columns, selection } = this.state;
		// Undefined while it is looked for: what was said before stays true.
		if (selection.lost !== undefined) return selection.lost ? null : undefined;
		const { range } = this;
		const chosen = columns.slice(range.left, range.right + 1);
		const { view, size } = this;
		if (!schema || !view || chosen.length === 0) return null;
		const { input } = this.options;
		const shown: ShownIn = { schema, view, query: this.state.query, ...(input && { input }) };
		if (selection.kind === "columns") return describeColumns(shown, chosen, undefined, this.showsEveryRow ? "every" : this.idsOfRange());
		if (size.rows === 0) return null;
		if (selection.kind === "all")
			return describeColumns(shown, chosen, { rows: size.rows }, this.showsEveryRow ? "every" : this.idsOfRange());
		const amount = rangeRows(range);
		this.remember();
		// Without its first row nothing true can be said of a range.
		if (!this.ends.has(range.top)) return undefined;
		const rows = this.namedRows().flatMap((row) => (row < range.top + NAMED ? (this.ends.get(row) ?? []) : []));
		const last = this.ends.get(range.bottom);
		if (selection.kind === "rows") return describeRows(shown, rows, last, amount, range.top + 1, this.idsOfRange());
		if (cellCount(range) === 1) return describeCell(schema, rows[0]!, chosen[0]!);
		return describeCells(shown, rows, last, amount, range.top + 1, chosen, this.idsOfRange());
	}
	/** The rows of the table and of this view are the same: nothing filters or folds them. */
	private get showsEveryRow(): boolean {
		return !this.narrowed && this.state.lines.visible === this.size.rows;
	}
	private rangeIds: { key: string; ids: readonly RowId[] } | undefined;
	/** All selected rows in order, read at one moment. Undefined unless every one is known and shown; they stay known when scrolled away. */
	private idsOfRange(): readonly RowId[] | undefined {
		const { range } = this;
		const { selection, lines } = this.state;
		const count = rangeRows(range);
		if (count === 0 || count > MOST_RANGE_IDS) return undefined;
		const key = [this.query.state.get().revision, range.top, range.bottom, lines.visible].join();
		if (this.rangeIds?.key === key) return this.rangeIds.ids;
		const loaded = this.loadedRows(range.top, range.bottom + 1)?.map((row) => row.id);
		const follows = selection.kind === "cells" || selection.kind === "rows";
		const ids = loaded ?? (follows && this.members?.length === count ? this.members : undefined);
		if (!ids || !ids.every((_, i) => isShown(lines, range.top + i))) return undefined;
		// `revised` keeps the selection on exactly these rows, or loses it.
		if (follows) this.members ??= ids;
		this.rangeIds = { key, ids };
		return ids;
	}
	/** The first rows of the selection and its last one, by index: a long selection is described by them, also after they were scrolled away. */
	private readonly ends = new Map<number, TableRow>();
	/** The selected rows when it was made, if all were loaded. */
	private members: readonly RowId[] | undefined;
	private namedRows(): number[] {
		const { top, bottom } = this.range;
		const first = Array.from({ length: Math.min(rangeRows(this.range), NAMED) }, (_, i) => top + i);
		return first.includes(bottom) ? first : [...first, bottom];
	}
	private remember(): void {
		const named = new Set(this.namedRows());
		for (const index of [...this.ends.keys()]) if (!named.has(index)) this.ends.delete(index);
		for (const index of named) {
			const row = this.rowAt(index);
			if (row) this.ends.set(index, row);
		}
	}
	/** As it is on screen now, below the header and beside the frozen column. */
	private rectOfRange({ top, bottom, left, right }: Range, part: "cells" | "rows" | "header"): DOMRect | null {
		const { element } = this;
		if (!element) return null;
		const offsets = this.offsets();
		const box = element.getBoundingClientRect();
		const [inner, height] = [box.left + element.clientWidth, box.top + element.clientHeight];
		const y = (line: number) => box.top + HEADER_HEIGHT + line * ROW_HEIGHT - element.scrollTop;
		const x = (col: number) => box.left + (col === 0 ? offsets[0]! : Math.max(offsets[col]! - element.scrollLeft, offsets[1]!));
		const rect = {
			left: part === "rows" ? box.left : x(left),
			right: box.left + (right === 0 ? offsets[1]! : offsets[right + 1]! - element.scrollLeft),
			...(part === "header"
				? { top: box.top, bottom: box.top + HEADER_HEIGHT }
				: { top: y(lineOfRow(this.state.lines, top)), bottom: y(lineOfRow(this.state.lines, bottom) + 1) }),
		};
		return clipped(rect, {
			left: box.left,
			right: inner,
			top: part === "header" ? box.top : box.top + HEADER_HEIGHT,
			bottom: height - SUMMARY_HEIGHT,
		});
	}
	rectOfSelection(): DOMRect | null {
		const { kind } = this.state.selection;
		return this.rectOfRange(this.range, kind === "cells" || kind === "rows" ? kind : "header");
	}
	rectOf(place: TablePlace): DOMRect | null {
		const { columns, lines } = this.state;
		const col = place.kind === "row" ? 0 : columns.findIndex((column) => column.id === place.columnId);
		if (col < 0) return null;
		if (place.kind === "column") return this.rectOfRange({ top: 0, bottom: 0, left: col, right: col }, "header");
		const row = this.indexOfLoaded(place.rowId, lines);
		if (row === undefined || !isShown(lines, row)) return null;
		const right = place.kind === "row" ? columns.length - 1 : col;
		return this.rectOfRange({ top: row, bottom: row, left: col, right }, place.kind === "row" ? "rows" : "cells");
	}
	private revealed: RowId | undefined;
	private reveals = 0;
	get arrived(): boolean {
		return this.disposed || this.caret?.rowId !== this.revealed || this.rowAt(this.state.selection.focus.row)?.id === this.revealed;
	}
	async reveal(rowId: RowId, columnId?: ColumnId): Promise<boolean> {
		if (columnId !== undefined && !this.state.columns.some((column) => column.id === columnId)) return false;
		this.leaveEditor();
		const mine = ++this.reveals;
		const { selection } = this.state;
		const found = await this.query.indexOf(rowId);
		if (this.disposed || !found) return false;
		// The owner went elsewhere, or asked for another place: the last one counts.
		if (mine !== this.reveals || this.state.selection !== selection) return true;
		const { lines, columns } = this.state;
		const row = this.wholeIndex(found, lines);
		if (!isShown(lines, row)) return false;
		const col = columns.findIndex((column) => column.id === columnId);
		this.revealed = rowId;
		this.caret = { rowId, index: row };
		this.select(columnId === undefined ? selectRow(row) : selectCell({ row, col }));
		return true;
	}
	picks = 0;
	async selectPlaces({ rowIds, columnIds }: TableRangeIds): Promise<RangeOutcome> {
		const cols = columnIds?.map((columnId) => this.state.columns.findIndex((column) => column.id === columnId));
		if (cols?.includes(-1)) return "columns-hidden";
		const across = cols && blockOfPlaces(cols);
		if (cols && !across) return "columns-apart";
		if (!rowIds && !this.showsEveryRow) return "some-rows";
		this.leaveEditor();
		const mine = ++this.reveals;
		const { picks } = this;
		const found = rowIds && (await findBlock(this.rowPlaces(), rowIds));
		if (this.disposed || mine !== this.reveals || picks !== this.picks) return "overtaken";
		if (typeof found === "string") return found;
		const { from: left, to: right } = across ?? { from: 0, to: 0 };
		const top = found?.from ?? this.state.selection.focus.row;
		const bottom = found ? top + found.ids.length - 1 : top;
		this.revealed = found?.ids[0];
		if (found) this.caret = { rowId: found.ids[0]!, index: top };
		this.select(
			{ anchor: { row: bottom, col: right }, focus: { row: top, col: left }, kind: !found ? "columns" : across ? "cells" : "rows" },
			found !== undefined,
		);
		if (!found) this.showColumn(left);
		// Those that are not loaded are known all the same.
		else this.members = found.ids;
		return "selected";
	}
	private rowPlaces(): RowPlaces {
		const { query } = this;
		const [column] = this.state.columns;
		return {
			get revision() {
				return query.state.get().revision;
			},
			rows: this.size.rows,
			loaded: (rowId) => (query.rows.get().byId(rowId)?.deleted ? undefined : this.indexOfLoaded(rowId, this.state.lines)),
			find: async (rowId) => {
				const found = await query.indexOf(rowId);
				return found && this.wholeIndex(found, this.state.lines);
			},
			read: (from, to) => this.table.readRange(this.rangeRef(from, to, column ? [column.id] : [])),
			isShown: (index) => isShown(this.state.lines, index),
		};
	}
	revealColumn(columnId: ColumnId): boolean {
		const col = this.state.columns.findIndex((column) => column.id === columnId);
		if (col < 0) return false;
		this.leaveEditor();
		const { row } = this.state.selection.focus;
		this.update({ selection: selectColumn(col, row) });
		this.showColumn(col);
		return true;
	}
	private showColumn(col: number): void {
		const { viewport } = this.state;
		const { left } = scrollToCell(viewport, this.offsets(), 0, col);
		if (left !== viewport.left) this.update({ viewport: { ...viewport, left }, scroll: { to: { top: viewport.top, left } } });
	}
	/** Writes the open cell. Text that does not fit is kept to be corrected later. */
	private leaveEditor(): void {
		if (this.leave()) return;
		this.keepOpenText();
		this.cancel();
		this.update({ drafts: cellDraftsOf(this.holder, this.table.schema.get()) });
	}

	/** Puts the caret on a row that is shown elsewhere, such as on its page. A selection made meanwhile counts more. */
	async follow(rowId: RowId): Promise<void> {
		const { selection } = this.state;
		if ((this.caret?.rowId === rowId && !this.lost) || this.state.editing) return;
		try {
			const found = await this.query.indexOf(rowId);
			if (this.disposed || !found || this.state.selection !== selection) return;
			const row = this.wholeIndex(found, this.state.lines);
			if (!isShown(this.state.lines, row)) return;
			this.caret = { rowId, index: row };
			this.select(selectCell({ row, col: selection.focus.col }));
		} catch (error) {
			this.fail(error);
		}
	}
	openRow(row: TableRow | undefined): void {
		if (row && !row.deleted && this.finish("stay")) this.options.openRow?.(row.id);
	}

	// ── Selection ─────────────────────────────────────────────────────────────────────────────────────────────────

	select(selection: Selection, show = true): void {
		if (this.size.rows === 0 || this.size.cols === 0) return;
		this.picks++;
		this.update({
			selection: { ...selection, anchor: clampCell(selection.anchor, this.size), focus: clampCell(selection.focus, this.size) },
			files: null,
		});
		this.members =
			rangeRows(this.range) <= TABLE_LIMITS.windowRows
				? this.loadedRows(this.range.top, this.range.bottom + 1)?.map((row) => row.id)
				: undefined;
		this.remember();
		if (show) this.show(this.state.selection.focus.row, this.state.selection.focus.col);
	}

	/** Where a pressed cell is now, or undefined when its row or column is gone, hidden, or not found yet. */
	private placeOfPressed({ row, col, rowId, columnId }: PressedCell): CellRef | undefined {
		const { lines, columns } = this.state;
		const at = {
			row:
				rowId === undefined
					? row
					: (this.indexOfLoaded(rowId, lines) ?? (this.caret?.rowId === rowId && this.sought === undefined ? this.caret.index : -1)),
			col: columnId === undefined ? col : columns.findIndex((column) => column.id === columnId),
		};
		return at.col >= 0 && isShown(lines, at.row) ? at : undefined;
	}
	/**
	 * A press on a cell, a row number, or a column name. False when an open editor could not be left, or the row is gone. For the pointer
	 * nothing scrolls, without `show`: a second press can follow. A cell that is only partly visible is shown in full by what opens it, a
	 * double click or a key.
	 */
	press(kind: "cells" | "rows" | "columns", pressed: PressedCell, extend: boolean, show = true): boolean {
		if (!this.finish("stay")) return false;
		// Only now, because the cell that was written can have moved the rows.
		const cell = kind === "columns" ? pressed : this.placeOfPressed(pressed);
		if (!cell) return false;
		const { selection, viewport, lines } = this.state;
		// Nobody chose the place that is left of a lost selection, so nothing begins there.
		if (extend && !this.lost) this.select({ ...extendTo(selection, { row: cell.row, col: cell.col }), kind }, show && kind === "cells");
		else if (kind === "cells") this.select(selectCell({ row: cell.row, col: cell.col }), show);
		else if (kind === "rows") this.select(selectRow(cell.row), false);
		else {
			const [first] = spansOf(lines, visibleLines(viewport, lines.total));
			this.select(selectColumn(cell.col, first ? first.block.first + first.from : 0), false);
		}
		return true;
	}

	/** A double click opens the cell of its first press, wherever its row is by now. */
	editPressed(pressed: PressedCell): void {
		const cell = this.placeOfPressed(pressed);
		if (!cell) return;
		const { focus } = this.state.selection;
		if (this.lost || focus.row !== cell.row || focus.col !== cell.col) this.select(selectCell(cell), false);
		this.edit();
	}

	dragTo(cell: CellRef): void {
		const { focus } = this.state.selection;
		if (focus.row !== cell.row || focus.col !== cell.col) this.select(extendTo(this.state.selection, cell));
	}
	setDragging(dragging: boolean): void {
		if (dragging !== this.state.dragging) this.update({ dragging });
	}

	/** The keyboard passes over collapsed groups, so it counts only rows with a line. */
	private counted(cell: CellRef): CellRef {
		return { row: ordinalOf(this.state.lines, cell.row), col: cell.col };
	}
	private uncounted(cell: CellRef): CellRef {
		return { row: rowOfOrdinal(this.state.lines, cell.row), col: cell.col };
	}
	private get countedSize(): Size {
		return { rows: this.state.lines.visible, cols: this.size.cols };
	}
	private go(after: After): void {
		// Return and Tab go on from a cell; without one there is nowhere to go.
		if (after === "stay" || this.refusesLost() || this.countedSize.rows === 0) return;
		const from = this.counted(this.state.selection.focus);
		const size = this.countedSize;
		const to = after === "next" || after === "previous" ? step(from, after === "previous", size) : target(from, after, size, 1);
		this.select(selectCell(this.uncounted(to)));
	}

	// ── Keys ──────────────────────────────────────────────────────────────────────────────────────────────────────

	/** True when the grid took the key. The field never passes on a key that belongs to an input method. */
	key(press: KeyPress): boolean {
		return this.state.editing ? this.editingKey(press, this.state.editing) : this.idleKey(press);
	}

	private idleKey(press: KeyPress): boolean {
		if (press.altKey && !press.mod && !press.shiftKey && (press.key === "ArrowUp" || press.key === "ArrowDown")) {
			void this.moveBy(press.key === "ArrowUp" ? -1 : 1);
			return true;
		}
		const command = commandOf(press);
		if (!command) return false;
		const { selection, columns } = this.state;
		switch (command.type) {
			case "move": {
				if (this.countedSize.rows === 0) return true;
				if (this.lost) {
					// An arrow key selects the cell that is now at the place of the lost one, whichever way it points.
					if (press.key !== "Enter") this.select(selectCell(this.uncounted(this.counted(selection.focus))));
					else this.refusesLost();
					return true;
				}
				const page = Math.max(1, Math.floor(bodyHeight(this.state.viewport) / ROW_HEIGHT) - 1);
				const from = { ...selection, focus: this.counted(selection.focus) };
				const to = this.uncounted(move(from, command.motion, false, this.countedSize, page).focus);
				this.select(command.extend ? extendTo(selection, to) : selectCell(to));
				return true;
			}
			case "step":
				this.go(command.back ? "previous" : "next");
				return true;
			case "open":
				if (!this.refusesLost()) {
					const row = this.rowAt(selection.focus.row);
					if (!row && this.size.rows > 0) {
						this.show(selection.focus.row, selection.focus.col);
						this.update({ notice: PROBLEM_LOADING });
					} else this.openRow(row);
				}
				return true;
			case "edit":
				if (columns[selection.focus.col]?.type === "checkbox") this.toggle();
				else this.edit();
				return true;
			case "toggle":
				if (columns[selection.focus.col]?.type !== "checkbox") return false;
				this.toggle();
				return true;
			case "clear":
				this.clear();
				return true;
			case "selectAll":
				this.picks++;
				this.update({ selection: selectAll(selection) });
				return true;
			case "collapse":
				this.update({ selection: this.lost ? selection : selectCell(selection.focus), notice: null });
				return true;
			case "fillDown":
				this.fillDown();
				return true;
			case "undo":
				this.takeBack("undo");
				return true;
			case "redo":
				this.takeBack("redo");
				return true;
		}
	}

	private editingKey({ key, shiftKey, altKey, mod }: KeyPress, editing: Editing): boolean {
		const column = this.columnOf(editing);
		if (key === "Escape") {
			this.cancel();
			return true;
		}
		if (key === "Tab") {
			this.finish(shiftKey ? "previous" : "next");
			return true;
		}
		if (key === "Enter") {
			if (altKey && column?.type === "text") this.field?.insert("\n");
			else if (column?.type === "multi_select" && editing.active >= 0) this.pick(editing.active);
			else this.finish(shiftKey ? "up" : "down");
			return true;
		}
		if (column && hasOptions(column)) {
			const entries = this.entries(column, editing).length;
			if (key === "ArrowDown" || key === "ArrowUp") {
				const active = key === "ArrowDown" ? editing.active + 1 : editing.active < 0 ? entries - 1 : editing.active - 1;
				if (entries > 0) this.update({ editing: { ...editing, active: (active + entries) % entries } });
				return true;
			}
			if (key === "Backspace" && editing.text === "" && editing.chosen.length > 0) {
				this.update({ editing: { ...editing, chosen: editing.chosen.slice(0, -1) } });
				return true;
			}
			return false;
		}
		const arrow = ({ ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" } as const)[key];
		if (arrow && editing.mode === "type" && !shiftKey && !altKey && !mod) {
			this.finish(arrow);
			return true;
		}
		return false;
	}

	// ── The editor ────────────────────────────────────────────────────────────────────────────────────────────────

	columnOf(editing: Editing): ShownColumn | undefined {
		return this.state.columns.find((column) => column.id === editing.columnId);
	}

	/** Why the cells of a column cannot be written, or undefined. */
	private closedReason(column: ShownColumn): string | undefined {
		if (this.readOnly) return READ_ONLY;
		return isEditable(column)
			? undefined
			: `“${column.name}” is filled in automatically or by a newer version, so it cannot be edited here.`;
	}

	private open(mode: Editing["mode"], text: string): boolean {
		if (this.refusesLost()) return false;
		const { focus } = this.state.selection;
		const column = this.state.columns[focus.col];
		if (!column || this.size.rows === 0) return false;
		const reason =
			this.closedReason(column) ??
			(column.type === "file" ? "Files are not typed. Press Enter to add some, or paste or drop them here." : undefined);
		if (reason) this.update({ notice: reason });
		if (reason || !takesText(column)) return false;
		const row = this.rowAt(focus.row);
		if (!row) {
			this.show(focus.row, focus.col);
			this.update({ notice: PROBLEM_LOADING });
			return false;
		}
		if (row.deleted) {
			this.update({ notice: "This row was deleted by somebody else." });
			return false;
		}
		if (!fits(column, row.cells[column.id])) return false;
		const editing: Editing = { rowId: row.id, ...startEditing(column, row.cells[column.id], mode, text) };
		this.update({ editing: noticed(editing, row, false), notice: null });
		this.show(focus.row, focus.col);
		return true;
	}

	/** Opens the cell with its value, as F2 and a double click do. */
	edit(): void {
		const { focus } = this.state.selection;
		const column = this.state.columns[focus.col];
		const row = this.rowAt(focus.row);
		if (!column || this.size.rows === 0 || this.refusesLost()) return;
		if (!row) {
			this.show(focus.row, focus.col);
			return this.update({ notice: PROBLEM_LOADING });
		}
		if (column.type === "file") {
			this.show(focus.row, focus.col);
			return this.update({ files: { rowId: row.id, columnId: column.id }, notice: null });
		}
		// The column was just converted, and the new value is not here yet.
		if (!fits(column, row.cells[column.id])) return;
		const text = rawText(column, row.cells[column.id]);
		if (this.open("edit", text)) this.field?.write(text);
	}

	/** The field got a first character, or a composition began in it. False when this cell takes no text. */
	typed(text: string): boolean {
		const { editing, composing } = this.state;
		if (!editing) {
			if (composing || !this.open("type", text)) return false;
			if (text) this.typed(text);
			return true;
		}
		const column = this.columnOf(editing);
		const { problem, ...rest } = editing;
		const active = column && hasOptions(column) && text.trim() ? 0 : text === editing.text ? editing.active : -1;
		this.update({ editing: { ...rest, text, active, ...(editing.gone && problem ? { problem } : {}) } });
		return true;
	}

	setComposing(composing: boolean): void {
		if (composing !== this.state.composing) this.update({ composing });
	}

	/** The end of a composition with what the field holds. One that was given up leaves the cell as it was. */
	composed(text: string): boolean {
		const wasOpen = this.state.editing !== null;
		this.setComposing(false);
		if (!wasOpen) return false;
		if (text !== "" || this.state.editing?.mode !== "type") return this.typed(text);
		this.cancel();
		return true;
	}

	/** The focus, the view, or the page goes away: what is on screen counts, also the letters of a composition. */
	leave(): boolean {
		this.setComposing(false);
		return this.finish("stay");
	}

	cancel(): void {
		this.update({ editing: null });
		this.field?.write("");
	}

	/** Writes the open cell and moves on. False when the text does not fit: the editor stays open and says why. */
	finish(after: After, picked = false): boolean {
		const { editing, composing } = this.state;
		if (!editing) return true;
		if (composing) return false;
		const problem = (text: string): false => {
			this.update({ editing: { ...editing, problem: text } });
			return false;
		};
		const close = (): true => {
			this.update({ editing: null });
			this.field?.write("");
			this.go(after);
			return true;
		};
		if (!picked && isUntouched(editing)) return close();
		const column = this.columnOf(editing);
		if (!column) return problem("This column is not shown any more. Copy your text, or press Escape.");
		const read = editedValue(column, editing, after !== "stay" || picked);
		if (editing.gone) return problem(PROBLEM_GONE);
		const { rowId } = editing;
		const shown = this.query.rows.get().byId(rowId);
		if (shown?.deleted) return problem(PROBLEM_GONE);
		if ("problem" in read) return problem(read.problem);
		// With the value at the beginning, not the present one: somebody else may have written that meanwhile, and it stays.
		if (!sameValue(editing.began.value, read.value)) {
			const ops = writeOps(rowId, column, read.value, read.created);
			// The session already returned the entry under its own id; only clear/notify here.
			const lost = (reason: string) => this.keepRefused(rowId, editing, reason);
			this.committing = true;
			let sent = false;
			try {
				this.openText.commit(({ id, replaces }) => {
					sent = this.send(ops, { lost, changeId: id, ...(replaces !== undefined && { replaces }) });
					return sent;
				});
			} finally {
				this.committing = false;
			}
			if (!sent) return problem(this.state.notice ?? "It could not be saved.");
		} else if (this.openText.isOpen) {
			this.openText.discard();
		}
		return close();
	}

	entries(column: TableColumn, editing: Editing): Entry[] {
		return entriesOf(column, editing);
	}

	/** Enter or a click on an entry of the option list. */
	pick(index: number): void {
		if (this.state.composing) this.field?.settle();
		const { editing } = this.state;
		const column = editing && this.columnOf(editing);
		const entry = column && this.entries(column, editing)[index];
		if (!entry || this.state.composing) return;
		if (column.type === "select") {
			this.update({ editing: { ...editing, active: index } });
			this.finish("stay", true);
			return;
		}
		const next = toggleEntry(column, editing, entry);
		this.update({ editing: next });
		if (!next.problem) this.field?.write("");
	}

	/** A day chosen in the calendar. */
	pickDate(value: string): void {
		if (this.state.composing) this.field?.settle();
		this.field?.write(value);
		this.typed(value);
		this.finish("stay");
	}

	/** Opens the cell of a text that was not saved, with the text. */
	async openDraft(draft: CellDraft): Promise<void> {
		if (!this.finish("stay")) return;
		const present = this.columnById(draft.columnId);
		if (!present) return this.update({ notice: `The column ${draft.column} was deleted. Copy the text.` });
		if (!takesText(present)) return this.update({ notice: `The column ${present.name} takes no text any more. Copy the text.` });
		const col = this.state.columns.findIndex((column) => column.id === draft.columnId);
		if (col < 0) return this.update({ notice: `The column ${draft.column} is not shown here. Show it, or copy the text.` });
		const { rowId, text } = draft;
		try {
			const found = await this.query.indexOf(rowId);
			if (this.disposed) return;
			if (!found) {
				const exists = await this.exists(rowId);
				return this.update({ notice: exists === undefined ? NOT_IN_VIEW : exists ? HIDDEN_ROW : DELETED_ROW });
			}
			const row = this.wholeIndex(found, this.state.lines);
			this.caret = { rowId, index: row };
			this.select(selectCell({ row, col }));
			this.field?.focus();
			const claimed = await this.openText.adopt(draft);
			if (this.disposed) return;
			if (!claimed) {
				this.update({ drafts: cellDraftsOf(this.holder, this.table.schema.get()) });
				return;
			}
			if (!this.open("edit", text)) {
				this.openText.release();
				return;
			}
			const editing = this.reopened(rowId, draft, this.state.editing!);
			this.update({ editing: { ...editing, text } });
			this.field?.write(text);
		} catch (error) {
			this.fail(error);
		}
	}
	/** Undefined when the server does not say it. */
	private exists(rowId: RowId): Promise<boolean | undefined> {
		return new Promise((resolve) => {
			let row: OpenRow;
			try {
				row = this.table.openRow(rowId);
			} catch {
				return resolve(undefined);
			}
			const end = (exists: boolean | undefined) => {
				clearTimeout(timer);
				stop();
				row.close();
				resolve(exists);
			};
			const look = () => {
				const now = row.row.get();
				if (now !== undefined) end(now !== null);
			};
			const timer = setTimeout(() => end(undefined), ANSWER_MS);
			const stop = row.row.subscribe(look);
			look();
		});
	}
	/** As if the editor had been open since the text was begun: what the cell got meanwhile is named beside it. */
	private reopened(rowId: RowId, draft: CellDraft, opened: Editing): Editing {
		const { before, reason } = draft;
		const editing = { ...opened, rowId, problem: reason };
		const column = this.columnOf(opened);
		// The column can have another type by now, and the old value is none of it.
		if (before === undefined || !column || !fits(column, before)) return editing;
		const { began, last, chosen } = startEditing(column, before, "edit", draft.text);
		const row = this.query.rows.get().byId(rowId);
		return noticed({ ...editing, began, last, reopened: true, ...(!row && { chosen }) }, row, false);
	}
	discardDraft(draft: CellDraft): void {
		dropCellDraft(this.holder, draft);
		this.update({ drafts: cellDraftsOf(this.holder, this.table.schema.get()) });
	}

	// ── Edits ─────────────────────────────────────────────────────────────────────────────────────────────────────

	say(notice: string | null): void {
		this.update({ notice });
	}
	private fail(error: unknown): void {
		if (this.disposed) return;
		console.error("pika: a table action failed", error);
		this.update({ notice: isStaleRevision(error) ? STALE : errorText(error) });
	}
	/** True when something may be written; says why not. */
	private writable(): boolean {
		if (this.readOnly) this.update({ notice: READ_ONLY });
		return !this.readOnly;
	}
	/** What was selected is gone, which the status line says: actions on the selection do nothing. */
	get lost(): boolean {
		return this.state.selection.lost !== undefined;
	}
	/** For an action that needs the selection: true when it is lost. Then the message of an undo goes behind the sentence that says so. */
	refusesLost(): boolean {
		if (this.lost && this.state.ofStep) this.update({ ofStep: false });
		return this.lost;
	}
	/** An action on many rows runs alone. */
	private free(): boolean {
		const { busy } = this.state;
		if (busy) this.update({ notice: `${WAIT} ${busy}.` });
		return !busy;
	}

	private done(): void {
		const { notice } = this.state;
		this.update({ busy: null, notice: notice?.startsWith(WAIT) ? null : notice });
	}

	/**
	 * One edit and one step of undo. False when it was not even accepted, which is said. `busy` names an action that shows only with
	 * the server's answer.
	 */
	send(
		ops: TableOp[],
		{
			busy,
			lost,
			paste,
			changeId,
			replaces,
		}: { busy?: string; lost?: (reason: string) => void; paste?: PastedText; changeId?: string; replaces?: string } = {},
	): boolean {
		if (ops.length === 0) return true;
		if (!this.writable() || (busy && !this.free())) return false;
		const bytes = new TextEncoder().encode(JSON.stringify(ops)).byteLength;
		if (bytes > TABLE_LIMITS.editBytes) {
			this.update({
				notice: `This is too much for one step: ${Math.ceil(bytes / 1024 / 1024)} MB, at most ${TABLE_LIMITS.editBytes / 1024 / 1024} MB.`,
			});
			return false;
		}
		let result: Promise<EditResult>;
		try {
			const editOpts = { ...(paste && { paste }), ...(changeId && { changeId }), ...(replaces && { replaces }) };
			result = (Object.keys(editOpts).length > 0 ? this.table.edit(ops, editOpts) : this.table.edit(ops)).result;
		} catch (error) {
			this.fail(error);
			if (this.disposed) throw error;
			return false;
		}
		if (busy) this.update({ busy, notice: null });
		result.then(
			(answer) => {
				if (busy) this.done();
				// What waits on this device is told by the table, not by its cell.
				if (answer.ok || answer.waits) return;
				const stale = isStaleRevision(answer.error);
				const message = stale ? (paste ? "the rows moved in the meantime" : STALE) : answer.error.message;
				if (paste) this.tell(`Nothing was pasted: ${(answer.refused[0]?.message ?? message).replace(/\.$/, "")}.`);
				else if (lost) lost((answer.refused[0]?.message ?? message).replace(/\.$/, ""));
				else if (stale) this.tell(STALE);
				else this.refused(answer.refused, message);
			},
			(error: unknown) => {
				if (busy) this.done();
				// The session was closed before the answer. The edit itself is kept on the device and sent again.
				if (!this.disposed) this.fail(error);
			},
		);
		return true;
	}

	/** What was not changed, with what the first cell holds now. */
	private refused(refused: Refused, message: string): void {
		this.tell(refusalText(this.table, refused, message));
	}
	private tell(notice: string): void {
		if (this.disposed) this.options.notify?.(notice, "error");
		else this.update({ notice });
	}

	private takeBack(way: "undo" | "redo"): void {
		// Also while the server works on an edit: the session takes back what is not confirmed yet.
		if (this.writable())
			takeBack(this.table, way, (notice) => {
				if (this.disposed) return this.options.notify?.(notice, "error");
				this.update({ notice, ofStep: true });
				return () => this.state.notice === notice && this.update({ notice: null });
			});
	}

	private loadedRows(from: number, to: number): TableRow[] | undefined {
		const rows: TableRow[] = [];
		for (let index = from; index < to; index += 1) {
			const row = this.rowAt(index);
			if (!row) return undefined;
			rows.push(row);
		}
		return rows;
	}
	private rangeRef(from: number, to: number, columnIds: ColumnId[]): CellRange {
		return { queryId: this.query.id, revision: this.query.state.get().revision, from, to, columnIds };
	}
	/** Loaded rows at once, others page by page. All pages are of one revision, or it rejects. */
	private async readRows(from: number, to: number, columnIds: ColumnId[]): Promise<Pick<TableRow, "id" | "cells" | "deleted">[]> {
		const loaded = this.loadedRows(from, to);
		if (loaded) return loaded;
		const range = this.rangeRef(from, to, columnIds);
		const rows: Pick<TableRow, "id" | "cells">[] = [];
		for (let start = from; start < to; start += TABLE_LIMITS.rowsPerRange) {
			const page = await this.table.readRange({ ...range, from: start, to: Math.min(to, start + TABLE_LIMITS.rowsPerRange) });
			for (const { rowId, values } of page)
				rows.push({ id: rowId, cells: Object.fromEntries(columnIds.map((id, i) => [id, values[i] ?? null])) });
		}
		return rows;
	}

	/** The same values in many rows: by id where all are loaded and so show at once, by range otherwise. */
	private async writeRows(from: number, to: number, cells: RowCells, before: TableOp[] = [], paste?: PastedText): Promise<void> {
		const columnIds = Object.keys(cells);
		if (to <= from || columnIds.length === 0) return;
		const loaded = this.loadedRows(from, to);
		if (loaded) {
			const rows = loaded.filter((row) => !row.deleted).map((row) => ({ rowId: row.id, cells }));
			if (rows.length > 0) this.send([...before, { op: "cells.set", rows }], { ...(paste && { paste }) });
			return;
		}
		if (!this.writable() || !this.free()) return;
		const range = this.rangeRef(from, to, columnIds);
		const values = columnIds.map((id) => cells[id]!);
		const what = `${values.every((value) => value === null) ? "Clearing" : "Changing"} ${many(to - from, "row")}`;
		const how = { busy: what, ...(paste && { paste }) };
		if (values.every((value) => value === null)) return void this.send([...before, { op: "range.clear", range }], how);
		if (to - from <= TABLE_LIMITS.rowsPerRange) return void this.send([...before, { op: "range.set", range, values: [values] }], how);
		// Too many for `range.set`: the first row gets the values, and is then repeated over the others, in one edit.
		try {
			const [first] = await this.table.readRange({ ...range, to: from + 1 });
			if (first)
				this.send(
					[
						...before,
						{ op: "cells.set", rows: [{ rowId: first.rowId, cells }] },
						{ op: "range.fill", range, source: { from, to: from + 1 } },
					],
					how,
				);
		} catch (error) {
			this.fail(error);
		}
	}

	/** One cell whose row has not loaded: nobody has seen what would be replaced. A range is meant as a whole. */
	private refusesUnread(): boolean {
		const { top, bottom, left, right } = this.range;
		if (top !== bottom || left !== right || this.rowAt(top)) return false;
		this.show(top, left);
		this.update({ notice: PROBLEM_LOADING });
		return true;
	}

	/** `read`: the text was read for a cut, so also one cell that is not loaded is cleared. */
	clear(read = false): void {
		if (this.refusesLost() || this.size.rows === 0 || !this.writable()) return;
		const { range } = this;
		const columns = editableIn(this.state.columns, range);
		if (columns.length === 0) return this.update({ notice: this.closedReason(this.state.columns[range.left]!) ?? null });
		if (!read && this.refusesUnread()) return;
		void this.writeRows(range.top, range.bottom + 1, Object.fromEntries(columns.map(({ id }) => [id, null])));
	}

	closeFiles(): void {
		this.update({ files: null });
		this.focus();
	}
	/** Files dropped on a cell, or pasted into the selected one. Says why when it does not take them. */
	takeFiles({ row: index, col }: CellRef, files: readonly File[]): void {
		const column = this.state.columns[col];
		const row = this.rowAt(index);
		if (files.length === 0 || !column) return;
		if (column.type !== "file") return this.say(`“${column.name}” does not hold files. Use a column of the type Files.`);
		if (!this.writable()) return;
		if (!row || row.deleted)
			return this.say(row ? "This row was deleted by somebody else." : "This row is still loading. Try again in a moment.");
		this.options.addFiles?.({ rowId: row.id, column }, files);
	}

	/** One value for the whole selection, as long as it is only checkboxes. */
	toggle(): void {
		const { focus } = this.state.selection;
		const column = this.state.columns[focus.col];
		if (this.refusesLost() || column?.type !== "checkbox" || this.size.rows === 0) return;
		if (!this.writable()) return;
		const row = this.rowAt(focus.row);
		if (!row) {
			this.show(focus.row, focus.col);
			return this.update({ notice: PROBLEM_LOADING });
		}
		if (row.deleted) return this.update({ notice: "This row was deleted by somebody else." });
		const { top, bottom, left, right } = this.range;
		const alone = left !== right;
		const value = row.cells[column.id] === true ? null : true;
		void this.writeRows(alone ? focus.row : top, (alone ? focus.row : bottom) + 1, { [column.id]: value });
	}
	toggleAt(cell: PressedCell): void {
		if (this.press("cells", cell, false, false)) this.toggle();
	}

	/** Cmd+D: the first row of the selection over the others; with one row, the row above it. */
	fillDown(): void {
		const { range } = this;
		const from = range.top === range.bottom ? range.top - 1 : range.top;
		const columns = editableIn(this.state.columns, range);
		if (this.refusesLost() || from < 0 || this.size.rows === 0 || columns.length === 0 || !this.writable() || this.refusesUnread()) return;
		const ids = columns.map((column) => column.id);
		const [source, ...rest] = this.loadedRows(from, range.bottom + 1) ?? [];
		if (source) {
			const cells = Object.fromEntries(ids.map((id) => [id, source.cells[id] ?? null]));
			const rows = rest.filter((row) => !row.deleted).map((row) => ({ rowId: row.id, cells }));
			if (rows.length > 0) this.send([{ op: "cells.set", rows }]);
			return;
		}
		this.send([{ op: "range.fill", range: this.rangeRef(from, range.bottom + 1, ids), source: { from, to: from + 1 } }], {
			busy: `Filling ${many(range.bottom - from, "row")}`,
		});
	}

	private textOf(rows: readonly Pick<TableRow, "cells">[], range: Range): string {
		const columns = this.state.columns.slice(range.left, range.right + 1);
		return toTsv(
			rows.map((row) =>
				columns.map((column) => {
					const value = row.cells[column.id] ?? null;
					return fits(column, value) ? cellToText(column, value) : shownText(column, value);
				}),
			),
		);
	}
	/** The selection as text at once, or undefined when some of it has to be read first with `copyAll`. */
	copyLoaded(): string | undefined {
		const { range } = this;
		const rows = this.loadedRows(range.top, range.bottom + 1);
		return rows && this.textOf(rows, range);
	}
	/** For rows that are read first. The write starts in the key's own turn, as browsers ask; a cut clears afterwards. */
	copyLater(write: (text: Promise<Blob>) => Promise<void>, cut: boolean): void {
		if (this.refusesLost() || !this.free()) return;
		const { selection } = this.state;
		const { revision } = this.query.state.get();
		this.update({ busy: `Copying ${many(rangeRows(this.range), "row")}`, notice: null });
		write(this.copyAll().then((text) => new Blob([text], { type: "text/plain" }))).then(
			() => {
				this.done();
				if (!cut || this.disposed) return;
				if (selection === this.state.selection && revision === this.query.state.get().revision) this.clear(true);
				else this.update({ notice: "Copied, but not cleared: the selection changed in the meantime." });
			},
			(error: unknown) => {
				this.done();
				this.fail(error);
			},
		);
	}
	async copyAll(): Promise<string> {
		const { range } = this;
		const ids = this.state.columns.slice(range.left, range.right + 1).map((column) => column.id);
		return this.textOf(await this.readRows(range.top, range.bottom + 1, ids), range);
	}

	async paste(text: string): Promise<void> {
		const { range } = this;
		const { columns, selection } = this.state;
		const { total } = this.query.state.get();
		if (this.refusesLost() || text === "" || columns.length === 0 || !this.writable()) return;
		if (total > 0 && selection.kind !== "columns" && selection.kind !== "all" && !this.rowAt(range.top)) {
			this.show(range.top, range.left);
			return this.update({ notice: PROBLEM_LOADING });
		}
		try {
			const cells = parseTsv(text);
			if (cells.length > TABLE_LIMITS.ownerRowsPerEdit) {
				const limit = count.format(TABLE_LIMITS.ownerRowsPerEdit);
				return this.update({
					notice: `The clipboard has ${many(cells.length, "row")}; at most ${limit} can be pasted at once. Import them as a CSV file instead.`,
				});
			}
			// One value for a very long selection is written by range, so the selection itself need not be planned.
			const oneRow = cells.length === 1 && !this.loadedRows(range.top, range.bottom + 1);
			const plan = planPaste(cells, oneRow ? { ...range, bottom: range.top } : range, columns);
			const notes: string[] = [];
			const [problem] = plan.problems;
			if (problem)
				notes.push(`${plan.problems.length === 1 ? "1 cell was" : `${plan.problems.length} cells were`} not pasted: ${problem.reason}.`);
			if (plan.columnsCut > 0) notes.push(`${many(plan.columnsCut, "column")} did not fit on the right.`);
			let { bottom } = plan.range;
			const pasted = (last: number): PastedText => {
				const size = { rows: cells.length, columns: Math.max(...cells.map((row) => row.length)) };
				const over = (last - plan.range.top + 1) * rangeCols(plan.range);
				return { text, ...size, column: columns[range.left]!.name, ...(over > size.rows * size.columns && { over }) };
			};
			if (oneRow) {
				bottom = range.bottom;
				await this.writeRows(range.top, range.bottom + 1, plan.rows[0]!, plan.options, pasted(bottom));
			} else {
				if (plan.rows.length > TABLE_LIMITS.ownerRowsPerEdit) {
					return this.update({
						notice: `At most ${many(TABLE_LIMITS.ownerRowsPerEdit, "row")} can be pasted at once; ${count.format(plan.rows.length)} are selected.`,
					});
				}
				const end = Math.min(plan.range.bottom + 1, total);
				const added = Math.max(0, plan.range.bottom + 1 - Math.max(end, plan.range.top));
				if (total + added > TABLE_LIMITS.rows) return this.update({ notice: `A table has at most ${many(TABLE_LIMITS.rows, "row")}.` });
				const rows = total === 0 ? [] : await this.readRows(plan.range.top, end, [columns[range.left]!.id]);
				if (this.disposed) return;
				const deleted = rows.filter((row) => row.deleted).length;
				if (deleted > 0) notes.push(`${deleted} deleted ${deleted === 1 ? "row was" : "rows were"} left out.`);
				const edits = rows.flatMap((row, i) =>
					row.deleted || Object.keys(plan.rows[i]!).length === 0 ? [] : [{ rowId: row.id, cells: plan.rows[i]! }],
				);
				const inserted = plan.rows.slice(rows.length).map((item) => ({ rowId: newId("row"), cells: item }));
				const after = rows.at(-1)?.id ?? null;
				if (edits.length + inserted.length > 0) {
					const paste: TableOp[] = [
						...plan.options,
						...(edits.length > 0 ? [{ op: "cells.set" as const, rows: edits }] : []),
						...(inserted.length > 0 ? [{ op: "rows.insert" as const, rows: inserted, place: { after, before: null } }] : []),
					];
					// A refusal is listed over the rows, with the text.
					if (!this.send(paste, { paste: pasted(bottom) })) return;
				}
			}
			const { top, left, right } = plan.range;
			const kind = this.state.selection.kind === "all" ? "cells" : this.state.selection.kind;
			this.select({ anchor: { row: top, col: left }, focus: { row: bottom, col: right }, kind }, false);
			if (notes.length > 0) this.update({ notice: notes.join(" ") });
		} catch (error) {
			this.fail(error);
		}
	}

	// ── Rows and columns ──────────────────────────────────────────────────────────────────────────────────────────

	/** The new row takes the caret as soon as it is there: at once beside a loaded row, else with the answer. */
	insertRow(where: "above" | "below" = "below"): void {
		if (this.state.composing) this.field?.settle();
		if (!this.finish("stay") || !this.writable()) return;
		const { lines, selection } = this.state;
		if (lines.blocks.reduce((sum, block) => sum + block.count, 0) >= TABLE_LIMITS.rows) {
			return this.update({ notice: `A table has at most ${many(TABLE_LIMITS.rows, "row")}.` });
		}
		const { row } = selection.focus;
		const at = this.rowAt(row);
		const beside = at && !at.deleted ? at : undefined;
		const rowId = newId("row");
		const place =
			where === "above"
				? { after: this.rowAt(row - 1)?.id ?? null, before: beside?.id ?? null }
				: { after: beside?.id ?? null, before: beside ? (this.rowAt(row + 1)?.id ?? null) : null };
		// In the group of the row it stands beside, or it would jump away.
		const groupId = this.view?.group?.columnId;
		const column = groupId === undefined ? undefined : this.columnById(groupId);
		const value = beside && column && isEditable(column) ? beside.cells[column.id] : undefined;
		this.awaited = rowId;
		if (!this.send([{ op: "rows.insert", rows: [{ rowId, cells: value === undefined ? {} : { [column!.id]: value } }], place }]))
			this.awaited = undefined;
		this.takeAwaited();
	}
	private takeAwaited(): void {
		if (this.awaited === undefined) return;
		const row = this.indexOfLoaded(this.awaited, this.state.lines);
		if (row === undefined) return;
		this.awaited = undefined;
		this.select(selectCell({ row, col: 0 }));
	}

	deleteRows(): void {
		if (this.refusesLost() || !this.finish("stay") || this.size.rows === 0 || !this.writable()) return;
		const { top, bottom } = this.range;
		const rows = this.loadedRows(top, bottom + 1);
		const col = this.state.selection.focus.col;
		if (!rows) {
			const { columnIds: _columnIds, ...range } = this.rangeRef(top, bottom + 1, []);
			if (!this.send([{ op: "range.delete_rows", range }], { busy: `Deleting ${many(bottom + 1 - top, "row")}` })) return;
		} else {
			const rowIds = rows.filter((row) => !row.deleted).map((row) => row.id);
			if (rowIds.length > 0 && !this.send([{ op: "rows.delete", rowIds }])) return;
		}
		this.select(selectCell({ row: top, col }), false);
	}

	/** Why rows cannot be moved by hand, or undefined. */
	get fixedOrder(): string | undefined {
		const sorted = (this.view?.sorts?.length ?? 0) > 0;
		return sorted ? "The rows are in the order of a sort. Remove the sort to move them." : undefined;
	}
	/** The selected rows one line up or down, also into the next group. */
	moveBy(step: -1 | 1): Promise<void> {
		const { lines } = this.state;
		const { top, bottom } = this.range;
		return this.moveRows(step < 0 ? lineOfRow(lines, top) - 1 : lineOfRow(lines, bottom) + 2);
	}
	/** The selected rows into the gap above a line. Below the line of a group they come into that group, and get its value. */
	async moveRows(gap: number): Promise<void> {
		if (this.refusesLost() || !this.finish("stay") || this.size.rows === 0 || !this.writable()) return;
		const reason = this.fixedOrder;
		if (reason) return this.say(reason);
		const { lines, columns } = this.state;
		const { range } = this;
		const { top, bottom } = range;
		if (gap < 0 || gap > lines.total || (gap === 0 && lines.blocks[0]?.group)) return;
		if (rangeRows(range) > TABLE_LIMITS.ownerRowsPerEdit)
			return this.say(`At most ${many(TABLE_LIMITS.ownerRowsPerEdit, "row")} can be moved at once.`);
		const above = gap > 0 ? atLine(lines, gap - 1) : undefined;
		const block = (
			above?.group ? lines.blocks.find((item) => item.group === above.group) : above ? blockOf(lines, above.row) : lines.blocks[0]
		) as Block;
		const inside = (row: number) => row >= top && row <= bottom;
		let behind = above?.row ?? block.first - 1;
		while (behind >= block.first && inside(behind)) behind -= 1;
		let ahead = behind + 1;
		while (ahead < block.first + block.count && inside(ahead)) ahead += 1;
		const stays = blockOf(lines, top) === block && blockOf(lines, bottom) === block;
		if (stays && behind === top - 1 && ahead === bottom + 1) return;
		let set: RowCells | undefined;
		if (!stays && block.group) {
			const column = this.columnById(this.view?.group?.columnId);
			if (!column || !isEditable(column))
				return this.say("Rows cannot be moved into another of these groups: the column is filled in automatically.");
			set = { [column.id]: block.group.value };
		}
		const { revision } = this.query.state.get();
		const place = {
			after: behind >= block.first ? (this.rowAt(behind)?.id ?? null) : null,
			before: ahead < block.first + block.count ? (this.rowAt(ahead)?.id ?? null) : null,
		};
		try {
			const rows = await this.readRows(top, bottom + 1, [columns[0]!.id]);
			if (this.disposed) return;
			if (revision !== this.query.state.get().revision) return this.say(STALE);
			const rowIds = rows.filter((row) => !row.deleted).map((row) => row.id);
			if (rowIds.length === 0 || !this.send([{ op: "rows.move", rowIds, place, ...(set && { set }) }])) return;
			this.selectRowIds(rowIds);
		} catch (error) {
			this.fail(error);
		}
	}
	/** Rows that stand together, as after a move. Those that are not loaded are left alone. */
	private selectRowIds(rowIds: readonly RowId[]): void {
		const { lines, selection } = this.state;
		const first = this.indexOfLoaded(rowIds[0]!, lines);
		const last = this.indexOfLoaded(rowIds.at(-1)!, lines);
		if (first === undefined || last === undefined) return;
		const { col } = selection.focus;
		this.select({ anchor: { row: first, col }, focus: { row: last, col }, kind: "rows" });
	}

	private duplicating = false;
	/** Copies below the selected rows, with the cells of hidden columns and the pages too. */
	async duplicateRows(): Promise<void> {
		if (this.refusesLost() || !this.finish("stay") || this.size.rows === 0 || !this.writable()) return;
		const { top, bottom } = this.range;
		const amount = bottom - top + 1;
		if (amount > TABLE_LIMITS.ownerRowsPerEdit)
			return this.say(`At most ${many(TABLE_LIMITS.ownerRowsPerEdit, "row")} can be duplicated at once.`);
		if (this.state.query.total + amount > TABLE_LIMITS.rows) return this.say(`A table has at most ${many(TABLE_LIMITS.rows, "row")}.`);
		if (!this.free() || this.duplicating) return;
		this.duplicating = true;
		this.update({ notice: null });
		// Most are done before anyone could read that they run.
		let shown = false;
		const timer = setTimeout(() => {
			if (this.disposed || this.state.busy) return;
			shown = true;
			this.update({ busy: `Duplicating ${many(amount, "row")}` });
		}, 300);
		const refuse = (why: string) => {
			const text = `Nothing was duplicated: ${why}.`;
			// The copies were selected and are gone, and so are their rows: nothing is, and this says why.
			if (!this.disposed && this.refusesLost()) this.update({ selection: { ...this.state.selection, lost: text } });
			else this.tell(text);
		};
		const schema = this.table.schema.get();
		const ids = (schema?.columns ?? []).filter(isEditable).map((column) => column.id);
		const { revision } = this.query.state.get();
		const place = { after: this.rowAt(bottom)?.id ?? null, before: this.rowAt(bottom + 1)?.id ?? null };
		try {
			const rows = await this.table.readRange(this.rangeRef(top, bottom + 1, ids));
			if (this.disposed) return;
			if (revision !== this.query.state.get().revision) return this.say(STALE);
			if (rows.length === 0) return;
			const copiesPages = this.table.copiesPages?.get() ?? false;
			// Only of loaded rows it is known that they have no page.
			if (!copiesPages && !this.loadedRows(top, bottom + 1)?.every((row) => !row.hasPage)) return refuse("pages cannot be copied now");
			const copies = rows.map(({ rowId, values }) => ({
				rowId: newId("row"),
				cells: Object.fromEntries(ids.flatMap((id, i) => (values[i] == null ? [] : [[id, values[i]!]]))),
				...(copiesPages && { pageOf: rowId }),
			}));
			const ops: TableOp[] = [{ op: "rows.insert", rows: copies, place }];
			const [bytes, megabyte] = [new TextEncoder().encode(JSON.stringify(ops)).byteLength, 1024 * 1024];
			if (bytes > TABLE_LIMITS.editBytes)
				return this.say(
					`This is too much for one step: ${Math.ceil(bytes / megabyte)} MB, at most ${TABLE_LIMITS.editBytes / megabyte} MB.`,
				);
			// Not with `send`, which tells neither the end nor which row was refused.
			const { result } = this.table.edit(ops);
			this.selectRowIds(copies.map((row) => row.rowId));
			const answer = await result;
			if (answer.ok) return;
			const { error, refused } = answer;
			const gone = new Set(refused.flatMap(({ rowId, code }) => (code === "deleted" || code === "address_not_found" ? [rowId] : [])));
			const sources = rows.filter(({ rowId }) => gone.has(rowId));
			// The copies were selected, and that they are lost would be said instead of the reason.
			if (!this.disposed && this.lost && sources.length < rows.length)
				this.selectRowIds(rows.flatMap(({ rowId }) => (gone.has(rowId) ? [] : [rowId])));
			if (sources.length > 0) {
				const primary = schema?.columns.find((column) => column.id === schema.primaryColumnId);
				const titleOf = ({ values }: (typeof rows)[number]) =>
					primary &&
					cellToText(primary, values[ids.indexOf(primary.id)] ?? null)
						.replace(/\s+/g, " ")
						.trim();
				const title = sources.map(titleOf).find(Boolean);
				if (sources.length > 1) refuse(`rows were deleted in the meantime${title ? `, “${shorten(title)}” among them` : ""}`);
				else refuse(`${title ? `“${shorten(title)}”` : amount === 1 ? "the row" : "one of the rows"} was deleted in the meantime`);
				// The limit of rows has the same code.
			} else if (error.code === "too_large" && refused[0]?.limit === TABLE_LIMITS.copiedPageBytes)
				refuse(
					`the pages of these rows have more than ${TABLE_LIMITS.copiedPageBytes / megabyte} MB together. Duplicate fewer rows at once`,
				);
			else refuse((refused[0]?.message ?? error.message).replace(/\.$/, ""));
		} catch (error) {
			this.fail(error);
		} finally {
			clearTimeout(timer);
			this.duplicating = false;
			if (shown) this.done();
		}
	}

	/** Writes settings of the view, such as widths. They are for everybody who opens it. */
	setView(settings: { [K in keyof ViewSettings]?: ViewSettings[K] | null }): void {
		this.send([{ op: "view.update", viewId: this.options.viewId, settings }]);
	}
	resizeColumn(columnId: ColumnId, width: number, done: boolean): void {
		if (!done) return this.update({ resizing: { columnId, width } });
		const [schema, view] = [this.table.schema.get(), this.view];
		const now = this.state.columns.find((column) => column.id === columnId)?.width;
		if (schema && view && width !== now) this.setView({ columns: withViewColumn(schema, view, columnId, { width }) });
		this.update({ resizing: null });
	}
	/** Before the shown column at `index`, counted in the present order. The first one stays first. */
	moveColumn(columnId: ColumnId, index: number): void {
		const { columns } = this.state;
		const [schema, view] = [this.table.schema.get(), this.view];
		const from = columns.findIndex((column) => column.id === columnId);
		if (!schema || !view || from < 1 || index === from || index === from + 1) return;
		this.setView({ columns: withMovedColumn(schema, view, columnId, columns[index]?.id ?? null) });
	}

	toggleGroup({ key, collapsed }: GroupHeader): void {
		const group = this.view?.group;
		if (!group || !this.finish("stay")) return;
		const others = (this.folded ?? group.collapsed ?? []).filter((item) => item !== key);
		const now = collapsed ? others : [...others, key];
		if (!this.readOnly) return this.setView({ group: { ...group, collapsed: now } });
		this.folded = now;
		this.query.update(this.queryInput());
	}
}
