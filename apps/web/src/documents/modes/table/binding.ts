/**
 * The grid, the board, and the page of a row for the shell: what is selected in the one that was used last, and the way to a place in
 * whichever shows it.
 */
import type { DocAnchor } from "@pika/documents";
import {
	addressOfPlace,
	type ColumnId,
	placeOfAnchor,
	rangeIdsOfAnchor,
	rangeOfAnchor,
	type TablePlace,
	type TableRangeIds,
	type TableSchema,
	tableAnchor,
} from "@pika/documents/table";
import { type RefObject, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import type { ModeProps, ModeSelection } from "../../mode";
import { shownText } from "./CellView";
import { viewColumns } from "./columns";
import { type Described, describeCell, describeRow, type RowsView } from "./describe";
import { closeRowPage, revealRowPage, rowPageOf } from "./page/store";
import { firstLeft, goneOf, goneText, REASONS } from "./ranges";
import { presentView, tableStore } from "./state";

export function useShellBinding({ session, shell }: ModeProps): RefObject<HTMLDivElement | null> {
	const root = useRef<HTMLDivElement>(null);
	const latest = useRef(shell);
	useLayoutEffect(() => {
		latest.current = shell;
	});
	useLayoutEffect(() => {
		const binding = new Binding(session, () => latest.current, root.current!);
		return () => binding.close();
	}, [session]);
	return root;
}

const boxOf = (element: Element | null | undefined): DOMRect | null => {
	const rect = element?.getBoundingClientRect();
	return rect && rect.width > 0 ? rect : null;
};

/** The stored label of a range. Only the names of its columns are cut: the number of rows and the view stay. */
function aboutRange(range: string): string {
	const [, names = "", rest = range] =
		/^(.*)(, (?:row [\d,]+|[\d,]+ rows, from row [\d,]+|all [\d,]+ rows?|[\d,]+ columns), view “.*”)$/.exec(range) ?? [];
	const short =
		names.length > NAMES_CHARS
			? `${names
					.slice(0, NAMES_CHARS - 1)
					.replace(/[\uD800-\uDBFF]$/, "")
					.trimEnd()}…`
			: names;
	return ` This comment was on: ${short}${rest}.`;
}
const NAMES_CHARS = 50;

class Binding {
	/** What the owner used last. Nothing before that: a table opens with a caret that nobody put there. */
	private where: "view" | "page" | undefined;
	private composing = false;
	private told = "null";
	private editing = false;
	private reveals = 0;
	private view: RowsView | undefined;
	private stopView = () => {};
	/** Lets a reveal that waits for its row see that it was superseded. */
	private wake = () => {};
	private readonly stops: (() => void)[] = [];

	constructor(
		private readonly session: ModeProps["session"],
		private readonly shell: () => ModeProps["shell"],
		private readonly root: HTMLElement,
	) {
		session.anchors?.formatWith?.(shownText);
		const state = tableStore(session);
		const follow = () => {
			const { grid, board } = state.getState();
			const next = grid ?? board;
			if (next === this.view) return;
			this.stopView();
			this.view = next;
			this.stopView = next?.subscribe(() => this.look()) ?? (() => {});
			this.look();
		};
		follow();
		const goToColumn = (columnId: ColumnId) => {
			this.supersede();
			this.goToColumn(columnId);
		};
		state.setState({ goToColumn });
		this.stops.push(() => state.getState().goToColumn === goToColumn && state.setState({ goToColumn: undefined }));
		const page = rowPageOf(session);
		this.stops.push(
			state.subscribe((now, before) => {
				// Other rows, with the caret on the first one: nobody chose that cell.
				if (
					this.where === "view" &&
					(now.search !== before.search || now.quickFilter !== before.quickFilter || now.viewId !== before.viewId)
				) {
					this.where = undefined;
					this.tell(null);
				}
				follow();
			}),
			page.subscribe((now, before) => {
				if (now.rowId === null && before.rowId !== null && this.where === "page") this.where = undefined;
				// A page that opened covers a part of the rows, and nothing on it was used yet.
				if (now.rowId !== null && before.rowId === null) this.where = undefined;
				this.look();
			}),
			session.table!.schema.subscribe(() => this.look()),
			shell().bind({
				noteArea: root.querySelector<HTMLElement>("[data-table-rows-area]")!,
				reveal: (anchor, focus) => this.jump(anchor, focus),
				rectOf: (anchor) => {
					const place = placeOfAnchor(anchor);
					return place ? this.rectOf(place) : null;
				},
				focus: () => (this.covered ? this.focusPage() : this.view?.focus()),
			}),
		);
		const on = <K extends keyof HTMLElementEventMap>(type: K, listener: (event: HTMLElementEventMap[K]) => void) => {
			root.addEventListener(type, listener, true);
			this.stops.push(() => root.removeEventListener(type, listener, true));
		};
		const use = (event: Event) => {
			const target = event.target as Element;
			// The buttons above the page go elsewhere; they are not about this row.
			if (this.page?.contains(target)) this.where = target.closest("[data-page-bar]") ? undefined : "page";
			else if (this.view?.element?.contains(target)) this.where = "view";
			else return;
			// Escape puts away what the shell shows at the selection, as long as it has nothing else to end.
			const { key } = event as KeyboardEvent;
			if (key === "Escape" && this.where === "view" && !this.view?.editing && !this.composing) this.where = undefined;
			// After the view has done its part.
			queueMicrotask(() => this.look());
		};
		on("pointerdown", use);
		on("keydown", use);
		on("focusin", () => this.where === "page" && this.shell().layoutChanged());
		on("compositionstart", () => {
			this.composing = true;
		});
		on("compositionend", () => {
			this.composing = false;
			queueMicrotask(() => this.look());
		});
	}
	close(): void {
		this.stopView();
		for (const stop of this.stops) stop();
		this.where = undefined;
		this.tell(null);
	}

	private get page(): HTMLElement | null {
		return this.root.querySelector<HTMLElement>("[data-row-page]");
	}
	/** The page lies over the rows, because it was made large or the window is narrow. */
	private get covered(): boolean {
		const { page } = this;
		if (!page) return false;
		return rowPageOf(this.session).getState().full || getComputedStyle(page).position === "absolute";
	}
	private focusPage(): void {
		this.page?.focus({ preventScroll: true });
	}

	/** Looks at the selection again. Nothing is said while an input method composes or the pointer still selects. */
	private look(): void {
		if (this.composing) return;
		if (this.where === undefined) return this.tell(null);
		if (this.where === "page") return this.lookAtPage();
		const { view } = this;
		if (!view) return this.tell(null);
		if (view.unsettled) return;
		const { editing } = view;
		const described = view.described();
		// Undefined: its row was scrolled away or still loads. What was said before stays true.
		if (described !== undefined) this.tell(described, () => (view.editing ? null : view.rectOfSelection()));
		if (editing !== this.editing) {
			this.editing = editing;
			this.shell().layoutChanged();
		}
	}
	private lookAtPage(): void {
		const { content, field } = rowPageOf(this.session).getState();
		const schema = this.session.table!.schema.get();
		if (!content || !schema) return;
		const column = schema.columns.find(({ id }) => id === field);
		const place: TablePlace = column ? { kind: "cell", rowId: content.id, columnId: column.id } : { kind: "row", rowId: content.id };
		this.tell(column ? describeCell(schema, content, column) : describeRow(schema, content), () => {
			// Whoever writes in a field or in the text of the page needs the room.
			const writes = this.page?.querySelector("[data-value-input=open], [data-row-text]:focus-within");
			return writes ? null : this.rectOnPage(place);
		});
	}
	private tell(described: Described | null, rect: ModeSelection["rect"] = () => null): void {
		// The grid shows the actions below its rows: a bar at the selection would lie on the next cells. The page and the board keep the bar.
		const { grid } = tableStore(this.session).getState();
		const chosen = described !== null && this.where === "view" && grid !== undefined && grid === this.view;
		const text = JSON.stringify(described && [chosen, described]);
		if (text === this.told) return;
		this.told = text;
		this.shell().setSelection(described && { ...described, rect, ...(chosen && { ownActions: true }) });
		tableStore(this.session).setState({ chosen });
	}

	private rectOnPage(place: TablePlace): DOMRect | null {
		const { rowId } = rowPageOf(this.session).getState();
		if (place.kind === "column" || place.rowId !== rowId) return null;
		const title = this.session.table!.schema.get()?.primaryColumnId;
		return boxOf(this.page?.querySelector(`[data-field="${CSS.escape(place.kind === "cell" ? place.columnId : (title ?? ""))}"]`));
	}
	private rectOf(place: TablePlace): DOMRect | null {
		return this.rectOnPage(place) ?? (this.covered ? null : (this.view?.rectOf(place) ?? null));
	}

	/** Ends the way to an earlier place. The answer says whether this one was ended too. */
	private supersede(): () => boolean {
		const mine = ++this.reveals;
		this.wake();
		return () => mine !== this.reveals;
	}
	/** False when the view has no header for the column. */
	private goToColumn(columnId: ColumnId, focus = true): boolean {
		const { view } = this;
		if (!view?.revealColumn(columnId)) return false;
		// No page shows a header, so one that covers it goes. At once: until then the grid takes no focus.
		if (this.covered) flushSync(() => closeRowPage(this.session));
		this.arriveIn(view, focus);
		return true;
	}
	private sayNoHeader(schema: TableSchema, columnId: ColumnId, name: string, about: string): void {
		const { readOnly, notify } = this.shell();
		const view = presentView(schema, tableStore(this.session).getState().viewId);
		const hidden = viewColumns(schema, view).some((column) => column.columnId === columnId && column.hidden);
		if (!hidden) notify(`“${name}” has no header in this view. The list of columns at the left has it.${about}`, "info");
		// An old version has no such panel.
		else notify(`“${name}” is hidden in this view.${readOnly ? "" : " The panel Columns above the table shows it."}${about}`, "info");
	}

	/** A jump that the owner asked for. All of a commented range is selected where it stands together, else its first place with the reason. */
	private async jump(anchor: DocAnchor, focus = true): Promise<boolean> {
		const ids = rangeIdsOfAnchor(anchor);
		const place = placeOfAnchor(anchor);
		if (!ids || !place) return this.jumpToFirst(anchor, focus);
		const superseded = this.supersede();
		// An open page of a row is what the owner reads: the jump leads there.
		const view = rowPageOf(this.session).getState().rowId ? undefined : this.view;
		const outcome = view ? await view.selectPlaces(ids) : "none";
		if (superseded() || outcome === "overtaken") return true;
		if (view && outcome === "selected") return this.arriveAtRange(view, anchor, ids, focus, superseded);
		const picks = view?.picks;
		const gone = await goneOf(this.session, ids, superseded, (check) => {
			this.wake = check;
		});
		if (superseded() || view?.picks !== picks) return true;
		const left = firstLeft(place, ids, gone);
		if (!left) return false;
		const isFirst = addressOfPlace(left) === addressOfPlace(place);
		return this.jumpToFirst(isFirst ? anchor : tableAnchor(left, anchor), focus, {
			isFirst,
			reason: goneText(ids, gone) || REASONS[outcome],
		});
	}
	private async arriveAtRange(
		view: RowsView,
		anchor: DocAnchor,
		ids: TableRangeIds,
		focus: boolean,
		superseded: () => boolean,
	): Promise<boolean> {
		this.arriveIn(view, focus);
		if (ids.rowIds) await this.untilArrived(view, superseded);
		if (superseded()) return true;
		this.look();
		const isBoard = tableStore(this.session).getState().board === view;
		const range = rangeOfAnchor(anchor);
		if (isBoard && ids.columnIds && range !== undefined)
			this.shell().notify(`The cards of these cells are selected.${aboutRange(range)}`, "info");
		return true;
	}
	/** A comment on a range keeps only its first place for certain, so this says what else it was about. `reason`: why not all of it is selected. */
	private async jumpToFirst(
		anchor: DocAnchor,
		focus: boolean,
		{ isFirst = true, reason }: { isFirst?: boolean; reason?: string | undefined } = {},
	): Promise<boolean> {
		const range = rangeOfAnchor(anchor);
		const revealed = this.reveal(anchor, focus);
		const mine = this.reveals;
		const found = await revealed;
		const place = placeOfAnchor(anchor);
		if (!found || !place || range === undefined || mine !== this.reveals) return found;
		const what = this.shownOnly(place, isFirst ? "" : " that is left");
		if (what) this.shell().notify(`${what}${reason ? ` ${reason}` : ""}${aboutRange(range)}`, "info");
		return found;
	}
	/** What of a range is on screen now. Undefined when something else is, such as what the owner selected meanwhile. */
	private shownOnly(place: TablePlace, left: string): string | undefined {
		if (this.where === "page") {
			const { rowId } = rowPageOf(this.session).getState();
			return place.kind !== "column" && place.rowId === rowId ? `Only the page of the first row${left} is open.` : undefined;
		}
		const described = this.where === "view" ? this.view?.described() : undefined;
		const now = described && !described.more ? placeOfAnchor(described.anchor) : undefined;
		if (!now) return undefined;
		// A board selects the whole card, whatever was commented on in it.
		const isCard = tableStore(this.session).getState().board === this.view;
		const isIt = isCard
			? now.kind === "row" && place.kind !== "column" && now.rowId === place.rowId
			: addressOfPlace(now) === addressOfPlace(place);
		return isIt ? `Only the first ${isCard ? "card" : now.kind}${left} is selected.` : undefined;
	}
	private async reveal(anchor: DocAnchor, focus = true): Promise<boolean> {
		const superseded = this.supersede();
		const place = placeOfAnchor(anchor);
		const schema = this.session.table!.schema.get();
		const column = place && place.kind !== "row" ? schema?.columns.find(({ id }) => id === place.columnId) : undefined;
		if (!place || (place.kind !== "row" && !column)) return false;
		const { view } = this;
		if (place.kind === "column") {
			if (!this.goToColumn(place.columnId, focus)) {
				const range = rangeOfAnchor(anchor);
				this.sayNoHeader(schema!, place.columnId, column!.name, range === undefined ? "" : aboutRange(range));
			}
			return true;
		}
		const columnId = place.kind === "cell" ? place.columnId : undefined;
		// An open row page is the owner's reading surface, even when there is
		// enough room beside it to select a different row in the grid.
		if (view && !rowPageOf(this.session).getState().rowId && (await view.reveal(place.rowId, columnId))) {
			if (superseded()) return true;
			this.arriveIn(view, focus);
			await this.untilArrived(view, superseded);
			this.look();
			return true;
		}
		if (superseded()) return true;
		const exists = await revealRowPage(this.session, place.rowId, columnId ?? null, superseded);
		if (superseded() || !exists) return exists;
		// A review link highlights the field but keeps focus on the card.
		// Wait for interaction with the page before covering its next field
		// with Comment and Request change.
		this.where = focus ? "page" : undefined;
		this.look();
		// The page is drawn with the next frame when it was closed.
		if (focus) requestAnimationFrame(() => superseded() || this.focusPageAt(columnId ?? null));
		return true;
	}
	private arriveIn(view: RowsView, focus: boolean): void {
		this.where = "view";
		if (focus) view.focus();
		this.look();
	}
	/** The focus is the page's own, not of the field: that would open its editor. */
	private focusPageAt(field: string | null): void {
		this.focusPage();
		rowPageOf(this.session).setState({ field });
	}
	/** Until the row is there. Rejects when the connection goes, because then it does not come. */
	private untilArrived(view: RowsView, superseded: () => boolean): Promise<void> {
		const { connection } = this.session;
		return new Promise((resolve, reject) => {
			const stops: (() => void)[] = [];
			const check = () => {
				const { state } = connection.get();
				const lost = state === "offline" || state === "rejected";
				if (!view.arrived && !superseded() && this.view === view && !lost) return;
				for (const stop of stops) stop();
				if (view.arrived || superseded() || this.view !== view) resolve();
				else reject(new Error("The row cannot be loaded without a connection."));
			};
			this.wake = check;
			stops.push(view.subscribe(check), connection.subscribe(check));
			check();
		});
	}
}
