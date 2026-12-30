/**
 * What the board knows and does, without React and without elements: the columns and their windows, the focused card and the selected
 * ones, a card on its way, and what the query is told about them. Keys of groups come only from the headers of the query.
 */
import { newId } from "@pika/documents";
import {
	type CellValue,
	isStaleRevision,
	type QueryState,
	type RevisionChange,
	type RowId,
	type RowPlace,
	type RowPosition,
	type RowSplice,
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
import { createStore, type StoreApi } from "zustand";
import { errorText } from "../../../hooks";
import { shownText } from "../CellView";
import type { HolderRef } from "../cells";
import { isEditable, type ShownColumn, shownColumns } from "../columns";
import { clipped, type Described, describeCards, type RowsView } from "../describe";
import { sendEdit, takeBack } from "../edit/send";
import type { AuthorOf } from "../edit/value";
import { chosenOptions, hasOptions, optionsOf } from "../options";
import { orderDecision } from "../order";
import type { RangeOutcome } from "../ranges";
import { followIndex } from "../selection";
import {
	CARD_GAP,
	COLUMN_WIDTH,
	cardHeight,
	type List,
	listOffsets,
	listsBetween,
	listsOf,
	stepGap,
	visibleCards,
	windowAround,
} from "./layout";

/** A card and where it was seen last. */
export interface CardRef {
	rowId: RowId;
	key: string;
	index: number;
}
export interface DrawnCard {
	index: number;
	/** Undefined while it loads. */
	row: TableRow | undefined;
}
/** Between two cards of a column: before the card that is at `index` now. */
export interface Gap {
	key: string;
	index: number;
}
export interface CardDrag {
	kind: "cards";
	by: "pointer" | "keyboard";
	cards: readonly CardRef[];
	over: Gap;
}
export interface ColumnDrag {
	kind: "column";
	key: string;
	/** Between which columns. */
	gap: number;
}
type Scroll = { by: number } | { to: number };

export interface BoardState {
	primary: TableColumn | undefined;
	/** The shown columns without the one that names the row. */
	properties: readonly ShownColumn[];
	group: TableColumn | undefined;
	query: QueryState | undefined;
	lists: readonly List[];
	/** By key, only for the columns on screen. */
	drawn: ReadonlyMap<string, readonly DrawnCard[]>;
	width: number;
	left: number;
	listHeight: number;
	tops: ReadonlyMap<string, number>;
	focus: CardRef | undefined;
	/** The focused card as it was last loaded: it stays drawn, because the browser's focus is in it. */
	focusRow: TableRow | undefined;
	selected: ReadonlyMap<RowId, CardRef>;
	/** The card whose title is open. */
	editing: RowId | undefined;
	composing: boolean;
	drag: CardDrag | ColumnDrag | undefined;
	/** Where lists have to scroll after they are drawn. */
	scroll: ReadonlyMap<string, Scroll>;
	across: number | undefined;
	notice: string | undefined;
	/** For screen readers. */
	said: string;
}

export interface BoardOptions {
	table: TableSession;
	documentId: string;
	holder?: HolderRef | undefined;
	viewId: ViewId;
	/** Search and quick filter, which are not stored in the view. */
	input?: Omit<TableQueryInput, "viewId" | "definition">;
	readOnly?: boolean;
	authorOf?: AuthorOf;
	notify: (message: string, tone: "info" | "error") => (() => void) | void;
}
const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const count = new Intl.NumberFormat("en-US");
const same = (a: CellValue | undefined, b: CellValue | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** The card was deleted, a filter hides it, or its column is folded. */
const CARD_LEFT = "The selected card is no longer shown on this board. Select a card.";
/** So many cards are looked for one by one; more are given up together. */
const MOST_SOUGHT = 50;
export const READ_ONLY = "This table is read-only.";

/** Throws what `openQuery` throws, such as too many open queries. */
export class BoardController implements RowsView {
	element: HTMLElement | undefined;
	readonly store: StoreApi<BoardState>;
	readonly table: TableSession;
	readonly readOnly: boolean;
	readonly documentId: string;
	readonly holder: HolderRef | undefined;
	readonly notify: BoardOptions["notify"];
	private opened: TableQuery | undefined;
	/** The definition the query has, as text. */
	private asked = "";
	private readonly stops: (() => void)[] = [];
	private stopQuery: (() => void)[] = [];
	private release: (() => void) | undefined;
	private revision = "";
	private pinned: RowId | null = null;
	/** Folded columns where the view cannot be written, as in an old version: only for looking. */
	private folded: readonly string[] | undefined;
	private readonly windows = new Set<string>();
	private kept = new Map<string, readonly CardRef[]>();
	private anchor: CardRef | undefined;
	/** Where the focused card was when it left the board: an arrow key goes on there. */
	private left: CardRef | undefined;
	/** Cards the server is asked about; nothing is picked up meanwhile. */
	private sought: ReadonlySet<RowId> = new Set();
	/** A click or key that came later makes an answer about the focus worthless. */
	private focusCount = 0;
	private disposed = false;

	constructor(private readonly options: BoardOptions) {
		this.table = options.table;
		this.readOnly = options.readOnly ?? false;
		this.documentId = options.documentId;
		this.holder = options.holder;
		this.notify = options.notify;
		this.store = createStore<BoardState>(() => ({
			primary: undefined,
			properties: [],
			group: undefined,
			query: undefined,
			lists: [],
			drawn: new Map(),
			width: 0,
			left: 0,
			listHeight: 0,
			tops: new Map(),
			focus: undefined,
			focusRow: undefined,
			selected: new Map(),
			editing: undefined,
			composing: false,
			drag: undefined,
			scroll: new Map(),
			across: undefined,
			notice: undefined,
			said: "",
		}));
		this.viewChanged();
		this.stops.push(this.table.schema.subscribe(() => this.viewChanged()));
	}
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const stop of this.stops) stop();
		this.closeQuery();
	}
	private closeQuery(): void {
		for (const stop of this.stopQuery) stop();
		this.stopQuery = [];
		this.release?.();
		this.release = undefined;
		this.opened?.close();
		this.opened = undefined;
		this.windows.clear();
		this.kept.clear();
		this.pinned = null;
	}

	get state(): BoardState {
		return this.store.getState();
	}
	get query(): TableQuery | undefined {
		return this.opened;
	}
	get view(): TableView | undefined {
		return this.table.schema.get()?.views.find((view) => view.id === this.options.viewId);
	}
	get pitch(): number {
		return cardHeight(this.state.properties.length) + CARD_GAP;
	}
	list(key: string): List | undefined {
		return this.state.lists.find((list) => list.key === key);
	}
	/** Why cards cannot be arranged by hand, if so. */
	get sortedBy(): string | undefined {
		const sorts = this.options.input?.quickSorts ?? this.view?.sorts ?? [];
		const ignored = this.state.query?.ignored ?? [];
		const names = sorts
			.filter(({ columnId }) => !ignored.some((part) => part.part === "sort" && part.columnId === columnId))
			.map(({ columnId }) => this.table.schema.get()?.columns.find((column) => column.id === columnId)?.name ?? "a column");
		return names.length > 0 ? names.join(", ") : undefined;
	}
	/** The value a card gets in another column can be written. */
	get canRegroup(): boolean {
		const { group } = this.state;
		return !this.readOnly && group !== undefined && isEditable(group);
	}
	title(row: Pick<TableRow, "cells"> | undefined): string {
		const { primary } = this.state;
		const value = primary && row?.cells[primary.id];
		if (!primary || value === undefined || value === null) return "Untitled";
		return (
			(hasOptions(primary)
				? chosenOptions(primary, value)
						.map(({ name }) => name)
						.join(", ")
				: shownText(primary, value)
			).slice(0, 300) || "Untitled"
		);
	}
	nameOf({ value }: Pick<List, "value">): string {
		const { group } = this.state;
		if (!group) return "";
		if (group.type === "checkbox") return value === true ? "Checked" : "Not checked";
		if (value === null) return `No ${group.name}`;
		return hasOptions(group) ? (chosenOptions(group, value)[0]?.name ?? "") : shownText(group, value);
	}

	// ── State, and what the query learns from it ──────────────────────────────────────────────────────────────────

	private viewChanged(): void {
		if (this.disposed) return;
		const schema = this.table.schema.get();
		const { view } = this;
		if (!schema || !view) return;
		const primary = schema.columns.find((column) => column.id === schema.primaryColumnId);
		const group = schema.columns.find((column) => column.id === view.group?.columnId);
		const properties = shownColumns(schema, view).filter((column) => column.id !== primary?.id);
		this.store.setState({ primary, group, properties });
		if (!view.group || !group) {
			this.closeQuery();
			this.asked = "";
			this.update({ query: undefined });
			return;
		}
		const { filter, sorts } = view;
		const columnIds = [...new Set([schema.primaryColumnId, group.id, ...properties.map(({ id }) => id)])];
		const input: TableQueryInput = {
			timeZone: HERE,
			...this.options.input,
			definition: {
				...(filter && { filter }),
				...(sorts && { sorts }),
				group: { ...view.group, showEmptyGroups: true, ...(this.folded && { collapsed: [...this.folded] }) },
				columnIds,
			},
		};
		const asked = JSON.stringify(input);
		if (asked === this.asked) return this.update({});
		this.asked = asked;
		if (this.opened) {
			this.opened.update(input);
			return this.update({});
		}
		const query = this.table.openQuery(input);
		this.opened = query;
		this.revision = query.state.get().revision;
		this.stopQuery = [query.rows.subscribe(() => this.sync()), query.state.subscribe(() => this.sync())];
		this.update({ query: query.state.get() });
	}
	/** Another search or quick filter: other cards, seen from the top. */
	setInput(input: BoardOptions["input"]): void {
		if (JSON.stringify(input ?? {}) === JSON.stringify(this.options.input ?? {})) return;
		if (input) this.options.input = input;
		else delete this.options.input;
		this.update({
			tops: new Map(),
			scroll: new Map(this.state.lists.map(({ key }) => [key, { to: 0 }])),
			selected: new Map(),
			editing: undefined,
		});
		this.viewChanged();
	}
	/** After an error. */
	retry(): void {
		this.asked = "";
		this.viewChanged();
	}

	private rowAt(key: string, index: number): TableRow | undefined {
		return this.opened?.rows.get().at(index, key);
	}
	/** Where a loaded card is now. */
	locate(rowId: RowId): CardRef | undefined {
		const row = this.opened?.rows.get().byId(rowId);
		const list = row && this.state.lists.find(({ key }) => this.rowAt(key, row.index)?.id === rowId);
		return list && { rowId, key: list.key, index: row.index };
	}

	private update(patch: Partial<BoardState>): void {
		if (this.disposed) return;
		const next = { ...this.state, ...patch };
		if ("query" in patch) next.lists = listsOf(patch.query?.groups, !!next.group && isEditable(next.group));
		const { focus } = next;
		if (focus) {
			const row = this.opened?.rows.get().byId(focus.rowId);
			if (row) next.focusRow = row;
			else if (next.focusRow?.id !== focus.rowId) next.focusRow = undefined;
		} else next.focusRow = undefined;
		next.drawn = this.drawnIn(next);
		this.store.setState(next, true);
		this.tellQuery();
	}
	private drawnIn(state: BoardState): BoardState["drawn"] {
		const pitch = cardHeight(state.properties.length) + CARD_GAP;
		const drawn = new Map<string, readonly DrawnCard[]>();
		const shown = listsBetween(listOffsets(state.lists), state.left, state.width);
		state.lists.forEach((list, at) => {
			const focused = state.focus?.key === list.key ? state.focus : undefined;
			const isShown = at >= shown.from - 1 && at < shown.to + 1;
			if (list.collapsed || (!isShown && !focused)) return;
			const span = isShown ? visibleCards(state.tops.get(list.key) ?? 0, state.listHeight, pitch, list.count) : { from: 0, to: 0 };
			const [from, to] = [Math.max(0, span.from - 3), Math.min(list.count, span.to + 3)];
			const cards = Array.from(
				{ length: Math.max(0, to - from) },
				(_, i): DrawnCard => ({ index: from + i, row: this.rowAt(list.key, from + i) }),
			);
			if (focused && state.focusRow) {
				const { focusRow } = state;
				if (focused.index < from || focused.index >= to) cards.push({ index: focused.index, row: focusRow });
				// The card is known before the query has it, as a new one.
				else if (!cards[focused.index - from]!.row) cards[focused.index - from] = { index: focused.index, row: focusRow };
			}
			const old = this.state.drawn.get(list.key);
			const unchanged = old?.length === cards.length && cards.every((card, i) => old[i]!.index === card.index && old[i]!.row === card.row);
			drawn.set(list.key, unchanged ? old : cards);
		});
		return drawn;
	}

	private tellQuery(): void {
		const query = this.opened;
		if (this.disposed || !query) return;
		const { editing, composing, drag, selected, focus, lists, tops, listHeight, left, width } = this.state;
		const held =
			orderDecision({ editing: editing !== undefined, composing, dragging: drag !== undefined, selectedCells: selected.size }) === "hold";
		if (held) this.release ??= query.hold();
		const pin = focus?.rowId ?? null;
		if (pin !== this.pinned) {
			this.pinned = pin;
			query.pin(pin);
		}
		const { pitch } = this;
		const shown = listsBetween(listOffsets(lists), left, width);
		const wanted = new Map<string, { from: number; to: number }>();
		const kept = new Map<string, readonly CardRef[]>();
		lists.forEach(({ key, count: size, collapsed, known }, at) => {
			if (collapsed || !known || at < shown.from - 1 || at >= shown.to + 1) return;
			const visible = visibleCards(tops.get(key) ?? 0, listHeight, pitch, size);
			wanted.set(key, windowAround(visible, size));
			const cards: CardRef[] = [];
			for (let index = visible.from; index < visible.to; index += 1) {
				const row = this.rowAt(key, index);
				if (row) cards.push({ rowId: row.id, key, index });
			}
			kept.set(key, cards);
		});
		for (const key of new Set([...this.kept.keys(), ...kept.keys()])) {
			const ids = (cards: readonly CardRef[] | undefined) => (cards ?? []).map(({ rowId }) => rowId);
			const now = ids(kept.get(key));
			if (now.join() !== ids(this.kept.get(key)).join()) query.keepInView(now, key);
		}
		this.kept = kept;
		// After the pin: a release may let the cards move at once.
		if (!held && this.release) {
			const release = this.release;
			this.release = undefined;
			release();
		}
		for (const key of [...this.windows]) {
			if (wanted.has(key)) continue;
			this.windows.delete(key);
			query.clearWindow(key);
		}
		for (const [key, { from, to }] of wanted) {
			this.windows.add(key);
			query.setWindow(from, to, key);
		}
	}

	private sync(): void {
		if (this.disposed || !this.opened) return;
		const query = this.opened.state.get();
		if (query.revision === this.revision) return this.update({ query });
		const follows = query.change?.from === this.revision;
		this.revision = query.revision;
		this.revised(query, follows ? query.change : undefined);
	}
	/** Cards came, went, or moved. Every column stays on its first card, the focus on its card. */
	private revised(query: QueryState, change: RevisionChange | undefined): void {
		const before = this.state;
		// The places below count in the new columns.
		this.store.setState({ query, lists: listsOf(query.groups, !!before.group && isEditable(before.group)) });
		const splicesOf = (key: string): RowSplice[] | undefined => change?.spliced?.filter((splice) => splice.groupKey === key);
		/** Null: it is gone. Undefined: nobody said. */
		const placeOf = (card: CardRef): CardRef | null | undefined => {
			const found = this.locate(card.rowId);
			if (found) return found;
			const { pinned } = change ?? {};
			if (pinned?.rowId === card.rowId)
				return pinned.index === null ? null : { rowId: card.rowId, key: pinned.groupKey ?? card.key, index: pinned.index };
			const splices = splicesOf(card.key);
			const index = splices && followIndex(card.index, splices);
			return typeof index === "number" ? { ...card, index } : undefined;
		};
		const isShown = (card: CardRef) => this.list(card.key)?.collapsed === false;

		const tops = new Map(before.tops);
		const scroll = new Map(before.scroll);
		for (const [key, cards] of this.kept) {
			// At its top a column stays there after an own edit: a card that came back as the first one would be out of sight.
			if (change?.spliced && !tops.get(key)) continue;
			const told = change?.kept?.find((item) => item.groupKey === key)?.rows;
			const shifts = cards.flatMap(({ rowId, index }) => {
				const found = this.locate(rowId);
				const now = found ? (found.key === key ? found.index : null) : (told?.find((row) => row.rowId === rowId)?.index ?? null);
				return now === null ? [] : [now - index];
			});
			// After an own move the card itself has a new place, and most of the others say how far the column went.
			const shift = change?.spliced ? shifts.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a), shifts[0] ?? 0) : (shifts[0] ?? 0);
			if (shift === 0) continue;
			const size = this.list(key)?.count ?? 0;
			const top = Math.max(0, Math.min((tops.get(key) ?? 0) + shift * this.pitch, size * this.pitch - before.listHeight));
			const old = scroll.get(key);
			scroll.set(key, old && "to" in old ? { to: top } : { by: (old?.by ?? 0) + top - (tops.get(key) ?? 0) });
			tops.set(key, top);
		}

		// Undefined: the server has to be asked. Until then the card keeps its id, so a key never means another one.
		const sought = new Set<RowId>();
		const now = (card: CardRef): CardRef | undefined => {
			const place = placeOf(card);
			if (place === undefined) sought.add(card.rowId);
			return place === undefined ? card : place && isShown(place) ? place : undefined;
		};
		const focus = before.focus && now(before.focus);
		const selected = new Map([...before.selected.values()].flatMap((card) => now(card) ?? []).map((card) => [card.rowId, card]));
		if (sought.size > MOST_SOUGHT) {
			this.sought = new Set();
			this.left = before.focus;
			const notice = `${count.format(before.selected.size)} cards are no longer selected: the board changed. Select again.`;
			return this.update({ query, tops, scroll, focus: undefined, selected: new Map(), notice });
		}
		this.sought = sought;
		this.update({ query, tops, scroll, ...this.withoutLost(before, focus, selected) });
		if (sought.size > 0) void this.find(sought);
	}
	/** The focus never goes to a card nobody chose: to one that is still selected, or nowhere, which is said. */
	private withoutLost(
		before: Pick<BoardState, "focus" | "selected">,
		focus: CardRef | undefined,
		selected: ReadonlyMap<RowId, CardRef>,
	): Partial<BoardState> {
		const next = focus ?? [...selected.values()].at(-1);
		if (before.focus && !next) this.left = before.focus;
		const isLost = before.focus !== undefined && !next && before.selected.size > 0;
		return { focus: next, selected, ...(isLost && { notice: CARD_LEFT }) };
	}
	/** Asks where cards are that the revision did not name. A click or a key that came later counts more. */
	private async find(sought: ReadonlySet<RowId>): Promise<void> {
		const waits = () => !this.disposed && this.sought === sought;
		try {
			const found = new Map(await Promise.all([...sought].map(async (rowId) => [rowId, await this.opened?.indexOf(rowId)] as const)));
			if (!waits()) return;
			this.sought = new Set();
			const now = (card: CardRef): CardRef | undefined => {
				if (!sought.has(card.rowId)) return card;
				const place = this.locate(card.rowId) ?? found.get(card.rowId);
				const key = place ? ("key" in place ? place.key : place.groupKey) : undefined;
				return place && key !== undefined && this.list(key)?.collapsed === false
					? { rowId: card.rowId, key, index: place.index }
					: undefined;
			};
			const { focus, selected } = this.state;
			const rest = new Map([...selected.values()].flatMap((card) => now(card) ?? []).map((card) => [card.rowId, card]));
			this.update(this.withoutLost(this.state, focus && now(focus), rest));
		} catch (error) {
			if (!waits()) return;
			// They keep their ids, so nothing is ever done with another card.
			this.sought = new Set();
			console.warn("pika: the selected cards were not found again", error);
		}
	}

	setSize(width: number, listHeight: number): void {
		if (width !== this.state.width || listHeight !== this.state.listHeight) this.update({ width, listHeight });
	}
	setLeft(left: number): void {
		if (left !== this.state.left) this.update({ left });
	}
	setTop(key: string, top: number): void {
		if (top !== (this.state.tops.get(key) ?? 0)) this.update({ tops: new Map(this.state.tops).set(key, top) });
	}
	/** The column has scrolled as asked. */
	scrolled(key: string): void {
		if (!this.state.scroll.has(key)) return;
		const scroll = new Map(this.state.scroll);
		scroll.delete(key);
		this.store.setState({ scroll });
	}
	scrolledAcross(): void {
		this.store.setState({ across: undefined });
	}
	/** Brings a place on screen. */
	private showing(key: string, index: number): Pick<BoardState, "tops" | "scroll" | "left" | "across"> {
		const { tops, scroll, listHeight, lists, left, width, across } = this.state;
		const { pitch } = this;
		const top = tops.get(key) ?? 0;
		const to = Math.max(0, Math.min(top, index * pitch), (index + 1) * pitch - listHeight);
		const at = lists.findIndex((list) => list.key === key);
		const edge = listOffsets(lists)[at] ?? 0;
		const x = Math.max(0, Math.min(Math.max(left, edge + COLUMN_WIDTH + CARD_GAP - width), edge - CARD_GAP));
		return {
			...(to === top ? { tops, scroll } : { tops: new Map(tops).set(key, to), scroll: new Map(scroll).set(key, { to }) }),
			...(x === left || width === 0 ? { left, across } : { left: x, across: x }),
		};
	}

	say(notice: string | undefined): void {
		this.update({ notice });
	}
	private fail(error: unknown): void {
		if (this.disposed) return;
		console.error("pika: an action on the board failed", error);
		this.update({ notice: isStaleRevision(error) ? "The cards changed their order in the meantime. Try again." : errorText(error) });
	}
	announce(said: string): void {
		this.store.setState({ said });
	}
	apply(): void {
		this.opened?.apply().catch((error: unknown) => this.fail(error));
	}
	private send(ops: TableOp[]): boolean {
		if (this.readOnly) this.say(READ_ONLY);
		if (this.readOnly) return false;
		const problem = sendEdit(this.table, ops, (notice) => (this.disposed ? this.notify(notice, "error") : this.say(notice)));
		this.say(problem);
		return problem === undefined;
	}
	takeBack(way: "undo" | "redo"): void {
		if (this.readOnly) return this.say(READ_ONLY);
		takeBack(this.table, way, (notice) => {
			if (this.disposed) return this.notify(notice, "error");
			this.say(notice);
			return () => this.state.notice === notice && this.say(undefined);
		});
	}

	// ── Focus and selection ───────────────────────────────────────────────────────────────────────────────────────

	/** Without `show` nothing scrolls, as for a press: the second one of a double click must find the card where it was. */
	select(card: CardRef, how: "only" | "toggle" | "range" = "only", show = true): void {
		this.focusCount += 1;
		if (this.state.notice === CARD_LEFT) this.say(undefined);
		if (how === "range") {
			void this.selectRange(card, show);
			return;
		}
		const selected = how === "only" ? new Map<RowId, CardRef>() : new Map(this.state.selected);
		if (how === "toggle" && selected.has(card.rowId)) selected.delete(card.rowId);
		else selected.set(card.rowId, card);
		this.anchor = card;
		this.update({ focus: card, selected, ...(show && this.showing(card.key, card.index)) });
	}
	/** From the card selected last to this one, in one column. */
	private async selectRange(card: CardRef, show: boolean): Promise<void> {
		const from = this.anchor && (this.locate(this.anchor.rowId) ?? this.anchor);
		if (!from || from.key !== card.key) return this.select(card, "only", show);
		const [first, last] = [Math.min(from.index, card.index), Math.max(from.index, card.index)];
		this.update({ focus: card, ...(show && this.showing(card.key, card.index)) });
		const mine = this.focusCount;
		try {
			const ids = await this.idsIn(card.key, first, last + 1);
			if (this.disposed || mine !== this.focusCount) return;
			this.update({ selected: new Map(ids.map((rowId, i) => [rowId, { rowId, key: card.key, index: first + i }])) });
		} catch (error) {
			this.fail(error);
		}
	}
	/** Loaded ones at once, others from the server. */
	private idsIn(key: string, from: number, to: number): RowId[] | Promise<RowId[]> {
		const loaded: RowId[] = [];
		for (let index = from; index < to; index += 1) {
			const row = this.rowAt(key, index);
			if (row) loaded.push(row.id);
		}
		if (loaded.length === to - from) return loaded;
		if (to - from > TABLE_LIMITS.rowsPerRange) throw new Error(`At most ${count.format(TABLE_LIMITS.rowsPerRange)} cards can be selected.`);
		const query = this.opened!;
		return this.table
			.readRange({ queryId: query.id, revision: query.state.get().revision, from, to, groupKey: key, columnIds: [this.state.primary!.id] })
			.then((rows) => rows.map(({ rowId }) => rowId));
	}
	clearSelection(): void {
		const { focus } = this.state;
		this.update({ selected: new Map(), notice: undefined });
		this.anchor = focus;
	}
	// ── What the shell asks ───────────────────────────────────────────────────────────────────────────────────────

	subscribe(listener: () => void): () => void {
		return this.store.subscribe(listener);
	}
	get unsettled(): boolean {
		return this.state.composing || this.state.drag !== undefined;
	}
	get editing(): boolean {
		return this.state.editing !== undefined;
	}
	described(): Described | null | undefined {
		const schema = this.table.schema.get();
		const { selected, focus } = this.state;
		if (!schema || selected.size === 0) return null;
		const loaded = this.opened?.rows.get();
		// The card that was selected last comes first.
		const ids = [...selected.keys()].sort((a, b) => Number(b === focus?.rowId) - Number(a === focus?.rowId));
		const rows = ids.flatMap((rowId) => loaded?.byId(rowId) ?? []);
		const { view } = this;
		const { input } = this.options;
		if (!view) return null;
		// The comment is attached to the first card that is loaded, so that one comes first.
		const named = rows.length > 0 ? [rows[0]!.id, ...ids.filter((rowId) => rowId !== rows[0]!.id)] : [];
		return rows.length === 0 ? undefined : describeCards({ schema, view, query: this.state.query, ...(input && { input }) }, rows, named);
	}
	private rectOfCards(rowIds: Iterable<RowId>): DOMRect | null {
		const { element } = this;
		if (!element) return null;
		const boxes = [...rowIds].flatMap((rowId) => {
			const card = element.querySelector(`[data-card="${CSS.escape(rowId)}"]`);
			const list = card?.closest("[data-column-body]");
			const rect = card && list && clipped(card.getBoundingClientRect(), list.getBoundingClientRect());
			return rect ? [rect] : [];
		});
		if (boxes.length === 0) return null;
		const all = {
			left: Math.min(...boxes.map((box) => box.left)),
			top: Math.min(...boxes.map((box) => box.top)),
			right: Math.max(...boxes.map((box) => box.right)),
			bottom: Math.max(...boxes.map((box) => box.bottom)),
		};
		return clipped(all, element.getBoundingClientRect());
	}
	rectOfSelection(): DOMRect | null {
		// Only what is drawn has a place, and no more is ever drawn than fits.
		const drawn = [...this.state.drawn.values()].flatMap((cards) =>
			cards.flatMap(({ row }) => (row && this.state.selected.has(row.id) ? [row.id] : [])),
		);
		return this.rectOfCards(drawn);
	}
	rectOf(place: TablePlace): DOMRect | null {
		return place.kind === "column" ? null : this.rectOfCards([place.rowId]);
	}
	focus(): void {
		const { focus } = this.state;
		const card = focus && this.element?.querySelector<HTMLElement>(`[data-card="${CSS.escape(focus.rowId)}"]`);
		(card ?? this.element)?.focus({ preventScroll: true });
	}
	private revealed: RowId | undefined;
	get arrived(): boolean {
		return this.disposed || this.state.focus?.rowId !== this.revealed || this.opened?.rows.get().byId(this.revealed!) !== undefined;
	}
	async reveal(rowId: RowId, columnId?: string): Promise<boolean> {
		const { primary, group, properties } = this.state;
		const isShown =
			columnId === undefined || columnId === primary?.id || columnId === group?.id || properties.some((column) => column.id === columnId);
		if (!this.opened || !isShown) return false;
		this.cancelDrag();
		const mine = ++this.focusCount;
		const found = this.locate(rowId) ?? (await this.opened.indexOf(rowId));
		if (this.disposed || !found) return false;
		if (mine !== this.focusCount) return true;
		const key = "key" in found ? found.key : found.groupKey;
		if (key === undefined || (this.list(key)?.collapsed ?? true)) return false;
		this.revealed = rowId;
		this.select({ rowId, key, index: found.index });
		return true;
	}
	get picks(): number {
		return this.focusCount;
	}
	/** Cards need not stand together: each is selected by itself. Whole columns have none. */
	async selectPlaces({ rowIds }: TableRangeIds): Promise<RangeOutcome> {
		const query = this.opened;
		if (!rowIds || !query) return "none";
		this.cancelDrag();
		const mine = ++this.focusCount;
		for (let n = 0; n < 3; n++) {
			const { revision } = query.state.get();
			let found: (CardRef | RowPosition | null)[];
			try {
				// At most as many as an anchor holds.
				found = await Promise.all(rowIds.map((rowId) => this.locate(rowId) ?? query.indexOf(rowId)));
			} catch {
				return mine === this.focusCount && !this.disposed ? "unknown" : "overtaken";
			}
			if (this.disposed || this.opened !== query || mine !== this.focusCount) return "overtaken";
			// Cards moved while their places were asked for.
			if (query.state.get().revision !== revision) continue;
			const cards = found.flatMap((card): CardRef[] => {
				const key = card && ("key" in card ? card.key : card.groupKey);
				return card && typeof key === "string" && !(this.list(key)?.collapsed ?? true)
					? [{ rowId: card.rowId, key, index: card.index }]
					: [];
			});
			const [first] = cards;
			if (!first || cards.length < rowIds.length) return "rows-hidden";
			if (this.state.notice === CARD_LEFT) this.say(undefined);
			this.revealed = first.rowId;
			this.anchor = first;
			this.update({ focus: first, selected: new Map(cards.map((card) => [card.rowId, card])), ...this.showing(first.key, first.index) });
			return "selected";
		}
		return "unknown";
	}
	/** A board has no headers to go to. */
	revealColumn(): boolean {
		return false;
	}

	/** Follows a row that is shown elsewhere, such as on its page. */
	async follow(rowId: RowId): Promise<void> {
		if (this.state.focus?.rowId === rowId) return;
		const mine = ++this.focusCount;
		try {
			const found = this.locate(rowId) ?? (await this.opened?.indexOf(rowId));
			if (this.disposed || mine !== this.focusCount || !found) return;
			const key = "key" in found ? found.key : found.groupKey;
			if (key !== undefined) this.select({ rowId, key, index: found.index });
		} catch (error) {
			this.fail(error);
		}
	}

	/** The arrows of a board that nothing is carried on. */
	move(way: "up" | "down" | "left" | "right" | "first" | "last", extend = false): void {
		const { focus, lists } = this.state;
		const open = lists.filter((list) => !list.collapsed && list.count > 0);
		const now = focus && open.find((list) => list.key === focus.key);
		if (!focus || !now) {
			const list = !focus && this.left && open.find(({ key }) => key === this.left!.key);
			return list ? void this.goTo(list.key, Math.min(this.left!.index, list.count - 1), false) : this.focusFirst();
		}
		let [list, index] = [now, focus.index];
		if (way === "left" || way === "right") {
			const next = open[open.indexOf(now) + (way === "left" ? -1 : 1)];
			if (!next) return;
			// At the same height on screen, whatever the columns have scrolled.
			const { tops } = this.state;
			const line = index - Math.round((tops.get(now.key) ?? 0) / this.pitch);
			list = next;
			index = Math.round((tops.get(next.key) ?? 0) / this.pitch) + line;
		} else index = way === "first" ? 0 : way === "last" ? now.count - 1 : index + (way === "up" ? -1 : 1);
		void this.goTo(list.key, Math.max(0, Math.min(index, list.count - 1)), extend && list === now);
	}
	focusFirst(): void {
		const list = this.state.lists.find((item) => !item.collapsed && item.count > 0);
		if (list) void this.goTo(list.key, 0, false);
	}
	private async goTo(key: string, index: number, extend: boolean): Promise<void> {
		const mine = ++this.focusCount;
		try {
			const ids = this.idsIn(key, index, index + 1);
			const [rowId] = Array.isArray(ids) ? ids : await ids;
			if (this.disposed || mine !== this.focusCount || rowId === undefined) return;
			this.select({ rowId, key, index }, extend ? "range" : "only");
		} catch (error) {
			this.fail(error);
		}
	}

	// ── Titles and new cards ──────────────────────────────────────────────────────────────────────────────────────

	editTitle(card = this.state.focus): void {
		if (!card) return;
		if (this.readOnly) return this.say(READ_ONLY);
		const { primary } = this.state;
		if (!primary || !isEditable(primary)) return this.say(`“${primary?.name ?? "The title"}” cannot be edited here.`);
		this.focusCount += 1;
		this.anchor = card;
		this.update({ focus: card, selected: new Map([[card.rowId, card]]), editing: card.rowId, ...this.showing(card.key, card.index) });
	}
	titleClosed(rowId: RowId): void {
		if (this.state.editing === rowId) this.update({ editing: undefined, composing: false });
	}
	setComposing(composing: boolean): void {
		if (composing !== this.state.composing) this.update({ composing });
	}
	/** At the end of the column; a sort decides otherwise. */
	insertCard({ key, value, count: size }: List): void {
		const { group, lists } = this.state;
		if (!group || !this.canRegroup) return this.say(this.readOnly ? READ_ONLY : this.fixed());
		if (lists.reduce((sum, list) => sum + list.count, 0) >= TABLE_LIMITS.rows)
			return this.say(`A table has at most ${count.format(TABLE_LIMITS.rows)} rows.`);
		const rowId = newId("row");
		const cells = value === null ? {} : { [group.id]: value };
		const card = { rowId, key, index: size };
		// The end of the table is the end of every column, also where the last card is not loaded.
		if (!this.send([{ op: "rows.insert", rows: [{ rowId, cells }], place: { after: null, before: null } }])) return;
		const now = this.locate(rowId) ?? card;
		this.store.setState({ focusRow: { id: rowId, index: now.index, cells } });
		this.editTitle(now);
	}
	private fixed(): string {
		return `“${this.state.group?.name}” is filled in automatically, so a card cannot be put in a column by hand.`;
	}

	// ── Carrying cards ────────────────────────────────────────────────────────────────────────────────────────────

	/** Takes the card up, with all selected ones when it is one of them. */
	pickUp(card: CardRef, by: CardDrag["by"]): boolean {
		if (this.readOnly || this.state.editing) {
			if (this.readOnly) this.say(READ_ONLY);
			return false;
		}
		if (this.sought.size > 0) return false;
		const { selected, lists } = this.state;
		const order = new Map(lists.map((list, i) => [list.key, i]));
		const cards = selected.has(card.rowId)
			? [...selected.values()].sort((a, b) => order.get(a.key)! - order.get(b.key)! || a.index - b.index)
			: [card];
		this.focusCount += 1;
		this.anchor = card;
		this.update({
			focus: card,
			selected: new Map(cards.map((item) => [item.rowId, item])),
			drag: { kind: "cards", by, cards, over: { key: card.key, index: card.index } },
			notice: undefined,
		});
		const what = cards.length > 1 ? `${cards.length} cards` : this.title(this.state.focusRow);
		this.announce(
			`${what} picked up, ${this.placeText({ key: card.key, index: card.index })}. Arrow keys move, Enter drops, Escape cancels.`,
		);
		return true;
	}
	private placeText({ key, index }: Gap): string {
		const list = this.list(key);
		if (!list) return "";
		if (this.sortedBy !== undefined) return this.nameOf(list);
		const { drag } = this.state;
		const own = drag?.kind === "cards" ? drag.cards.filter((card) => card.key === key) : [];
		const before = own.filter((card) => card.index < index).length;
		const others = list.count - own.length + (drag?.kind === "cards" ? drag.cards.length : 0);
		return `${this.nameOf(list)}, position ${index - before + 1} of ${others}`;
	}
	dragOver(over: Gap): void {
		const { drag } = this.state;
		if (drag?.kind !== "cards" || (drag.over.key === over.key && drag.over.index === over.index)) return;
		this.update({ drag: { ...drag, over } });
	}
	/** An arrow key while cards are carried. */
	carry(way: "up" | "down" | "left" | "right"): void {
		const { drag, lists } = this.state;
		if (drag?.kind !== "cards") return;
		const { key, index } = drag.over;
		let over: Gap;
		if (way === "up" || way === "down") {
			const { sortedBy } = this;
			if (sortedBy !== undefined) {
				const why = this.sortedText(sortedBy);
				this.say(why);
				return this.announce(why);
			}
			const own = new Set(drag.cards.filter((card) => card.key === key).map((card) => card.index));
			over = { key, index: stepGap(index, way === "down", this.list(key)?.count ?? 0, (i) => own.has(i)) };
		} else {
			if (!this.canRegroup) {
				this.say(this.fixed());
				return this.announce(this.fixed());
			}
			const next = lists[lists.findIndex((list) => list.key === key) + (way === "left" ? -1 : 1)];
			if (!next) return;
			const { tops } = this.state;
			const line = index - Math.round((tops.get(key) ?? 0) / this.pitch);
			over = { key: next.key, index: Math.max(0, Math.min(next.count, Math.round((tops.get(next.key) ?? 0) / this.pitch) + line)) };
		}
		this.update({
			drag: { ...drag, over },
			...this.showing(over.key, Math.max(0, Math.min(over.index, (this.list(over.key)?.count ?? 1) - 1))),
		});
		this.announce(this.placeText(over));
	}
	private sortedText = (names: string): string =>
		`The cards are sorted by ${names}, so they cannot be arranged by hand within a column. Remove the sort first.`;
	/** Why the carried cards cannot be put down in the column. */
	refusalFor(key: string): string | undefined {
		const { drag } = this.state;
		if (drag?.kind !== "cards") return undefined;
		const inside = drag.cards.every((card) => card.key === key);
		if (inside) return this.sortedBy === undefined ? undefined : this.sortedText(this.sortedBy);
		return this.canRegroup ? undefined : this.fixed();
	}
	cancelDrag(): void {
		const { drag } = this.state;
		if (!drag) return;
		this.update({ drag: undefined });
		this.announce("Cancelled. Nothing was moved.");
	}

	async drop(): Promise<void> {
		const { drag, group } = this.state;
		if (drag?.kind !== "cards" || !group) return;
		const { over } = drag;
		const list = this.list(over.key);
		const refusal = this.refusalFor(over.key);
		const own = new Set(drag.cards.map((card) => card.rowId));
		const unmoved =
			drag.cards.length === 1 &&
			drag.cards[0]!.key === over.key &&
			(over.index === drag.cards[0]!.index || over.index === drag.cards[0]!.index + 1);
		if (!list || unmoved || refusal !== undefined) {
			this.update({ drag: undefined, notice: unmoved ? undefined : refusal });
			return this.announce(refusal ?? "Dropped at its old place.");
		}
		try {
			// Held until the neighbours are known, so that their places stay true.
			const near = this.neighbours(list, over.index, own);
			const place = near instanceof Promise ? await near : near;
			if (this.disposed || this.state.drag !== drag) return;
			// Somebody may have deleted one of them meanwhile.
			const cards = drag.cards.filter(({ rowId }) => !this.opened?.rows.get().byId(rowId)?.deleted);
			if (cards.length === 0) {
				this.update({ drag: undefined, notice: "The card was deleted by somebody else in the meantime." });
				return;
			}
			const where = this.placeText(over);
			const sent = this.send(this.moves(cards, list, group, place));
			this.update({ drag: undefined });
			if (!sent) return;
			this.announce(`${cards.length > 1 ? `${cards.length} cards` : this.title(this.state.focusRow)} moved to ${where}.`);
			const { focus } = this.state;
			if (focus && !list.collapsed) this.update(this.showing(focus.key, focus.index));
		} catch (error) {
			this.update({ drag: undefined });
			this.fail(error);
		}
	}
	/** One edit. Cards that are in the column already keep their own value, which can say more than the column, as the time of a day. */
	private moves(cards: readonly CardRef[], { key, value }: List, group: TableColumn, place: RowPlace): TableOp[] {
		const set = { [group.id]: value };
		const isIn = ({ key: from, rowId }: CardRef) => from === key && !same(this.opened?.rows.get().byId(rowId)?.cells[group.id], value);
		const [stay, come] = [cards.filter(isIn), cards.filter((card) => !isIn(card))];
		const ids = (list: readonly CardRef[]) => list.map(({ rowId }) => rowId);
		if (cards.every((card) => card.key === key)) return [{ op: "rows.move", rowIds: ids(cards), place }];
		if (stay.length === 0) return [{ op: "rows.move", rowIds: ids(come), place, set }];
		return [
			{ op: "rows.move", rowIds: ids(stay), place },
			{
				op: "rows.move",
				rowIds: ids(come),
				place: { after: stay.at(-1)!.rowId, before: typeof place === "object" ? place.before : null },
				set,
			},
		];
	}
	/** The nearest cards around a gap that stay where they are. */
	private neighbours(list: List, gap: number, own: ReadonlySet<RowId>): RowPlace | Promise<RowPlace> {
		if (!list.known || list.count === 0) return { after: null, before: null };
		const usable = (rowId: RowId) => !own.has(rowId) && !this.opened?.rows.get().byId(rowId)?.deleted;
		// Enough to pass over all that move or were deleted near it.
		const reach = own.size + 20;
		const [from, to] = [Math.max(0, gap - reach), Math.min(list.count, gap + reach)];
		const near = (before: readonly RowId[], after: readonly RowId[]): RowPlace => ({
			after: before.findLast(usable) ?? null,
			before: after.find(usable) ?? null,
		});
		const look = (index: number, step: 1 | -1): RowId | null | undefined => {
			for (let i = index; i >= from && i < to; i += step) {
				const row = this.rowAt(list.key, i);
				if (!row) return undefined;
				if (usable(row.id)) return row.id;
			}
			return null;
		};
		const [after, before] = [look(gap - 1, -1), look(gap, 1)];
		if (after !== undefined && before !== undefined) return { after, before };
		return Promise.resolve(this.idsIn(list.key, from, to)).then((ids) => near(ids.slice(0, gap - from), ids.slice(gap - from)));
	}

	// ── Columns ───────────────────────────────────────────────────────────────────────────────────────────────────

	/** Only the options of a select have an order of their own. */
	canMoveColumn({ value }: List): boolean {
		return !this.readOnly && this.state.group?.type === "select" && typeof value === "string";
	}
	dragColumn(key: string, gap: number): void {
		this.update({ drag: { kind: "column", key, gap } });
	}
	dropColumn(): void {
		const { drag } = this.state;
		if (drag?.kind !== "column") return;
		this.update({ drag: undefined });
		this.moveColumn(drag.key, drag.gap);
	}
	stepColumn(key: string, left: boolean): void {
		const at = this.state.lists.findIndex((list) => list.key === key);
		this.moveColumn(key, left ? at - 1 : at + 2);
	}
	/** Between the columns that are at `gap - 1` and `gap` now. */
	private moveColumn(key: string, gap: number): void {
		const { lists, group } = this.state;
		const at = lists.findIndex((list) => list.key === key);
		const list = lists[at];
		if (!list || !group || !this.canMoveColumn(list) || gap === at || gap === at + 1 || gap < 0 || gap > lists.length) return;
		// A descending board shows the options from the last to the first.
		const descending = this.view?.group?.direction === "desc";
		const ids = optionsOf(group).map(({ id }) => id);
		const others = (descending ? lists.slice(gap) : lists.slice(0, gap).reverse()).filter((item) => item !== list);
		const after =
			others.map(({ value }) => value).find((value): value is string => typeof value === "string" && ids.includes(value)) ?? null;
		if (this.send([{ op: "option.move", columnId: group.id, optionId: list.value as string, after }]))
			this.announce(`${this.nameOf(list)} moved.`);
	}

	/** Settings of the view are for everybody who opens it. */
	private setView(settings: { [K in keyof ViewSettings]?: ViewSettings[K] | null }): void {
		this.send([{ op: "view.update", viewId: this.options.viewId, settings }]);
	}
	groupBy(columnId: string): void {
		this.setView({ group: { columnId, showEmptyGroups: true } });
	}
	toggleList({ key, collapsed, known }: List): void {
		const group = this.view?.group;
		if (!group || !known) return;
		const others = (this.folded ?? group.collapsed ?? []).filter((item) => item !== key);
		const now = collapsed ? others : [...others, key];
		if (!this.readOnly) return this.setView({ group: { ...group, collapsed: now } });
		this.folded = now;
		this.viewChanged();
	}
}
