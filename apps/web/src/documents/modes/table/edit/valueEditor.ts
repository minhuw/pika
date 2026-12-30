/**
 * One open cell outside of the grid: the title of a card, a field of a row's page. The rules are those of the grid's own editor:
 * nothing unfinished is ever written, leaving counts as finishing, and a text that does not fit is not thrown away.
 */

import { docAddress } from "@pika/documents/browser";
import type { CellValue, OpenRow, RowId, TableColumn, TableSession } from "@pika/documents/table";
import { type Holder, Outbox } from "@pika/outbox";
import { createStore, type StoreApi } from "zustand";
import { type HolderRef, keepCellDraft, type NewCellDraft, OpenCell } from "../cells";
import { takesText } from "../columns";
import { hasOptions } from "../options";
import { isTakingBack, sendEdit } from "./send";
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
} from "./value";

export interface FieldHandle {
	write(text: string): void;
	/** Ends a composition with the letters on screen, and keeps the focus. */
	settle(): void;
}
export interface EditedCell {
	table: TableSession;
	documentId: string;
	holder?: HolderRef | undefined;
	rowId: RowId;
	column: TableColumn;
	value: CellValue | undefined;
	/** The row was deleted, or the table is read-only. */
	closed: string | undefined;
	authorOf?: AuthorOf | undefined;
	notify(message: string, tone: "info" | "error"): void;
	/** The editor closed: with Enter or Escape, or because the focus went elsewhere. */
	onClosed?(by: "key" | "leave"): void;
	onComposing?(composing: boolean): void;
}
export interface EditorState {
	editing: Editing | null;
	composing: boolean;
}

const PAGE_CLOSED = "The page closed first";
const NOT_CHOSEN = "No option was chosen";

export class ValueEditor implements Picker {
	readonly store: StoreApi<EditorState> = createStore<EditorState>(() => ({ editing: null, composing: false }));
	/** Renewed with every rendering. */
	cell: EditedCell;
	private field: FieldHandle | undefined;
	/** The row while the editor is open: `cell` does not say whose a new value is. */
	private row: OpenRow | undefined;
	private stop = () => {};
	private committing = false;
	private readonly holder: HolderRef;
	private readonly ownedHolder: Holder | undefined;
	private readonly openText: OpenCell;

	constructor(cell: EditedCell) {
		this.cell = cell;
		if (cell.holder) {
			this.holder = cell.holder;
		} else {
			const fallback = new Outbox(undefined, { openThrottleMs: 0, beforeUnload: false }).open(docAddress(cell.documentId));
			this.holder = fallback;
			this.ownedHolder = fallback;
		}
		this.openText = new OpenCell(this.holder);
	}
	get state(): EditorState {
		return this.store.getState();
	}
	private edit(editing: Editing | null): void {
		this.store.setState({ editing });
		if (this.committing) return;
		if (!editing || editing.text.trim() === "" || isUntouched(editing)) this.openText.end();
		else this.openText.holds(this.draftOf(editing, editing.problem ?? PAGE_CLOSED));
	}
	attach(field: FieldHandle | undefined): void {
		this.field = field;
	}

	open(text = rawText(this.cell.column, this.cell.value)): boolean {
		if (this.state.editing) return true;
		const { column, value, rowId, closed } = this.cell;
		if (closed !== undefined || !takesText(column)) return false;
		this.edit({ rowId, ...startEditing(column, value, "edit", text) });
		this.row = this.cell.table.openRow(rowId);
		this.stop = this.row.row.subscribe(() => this.look());
		this.look();
		return true;
	}
	typed(text: string): boolean {
		if (!this.open()) return false;
		const { problem: _problem, ...rest } = this.state.editing!;
		const active = hasOptions(this.cell.column) && text.trim() ? 0 : text === rest.text ? rest.active : -1;
		this.edit({ ...rest, text, active });
		return true;
	}
	setComposing(composing: boolean): void {
		if (composing === this.state.composing) return;
		this.store.setState({ composing });
		this.cell.onComposing?.(composing);
	}
	/** The end of a composition, with what the field holds. */
	composed(text: string): void {
		this.setComposing(false);
		if (this.state.editing) this.typed(text);
	}

	private look(): void {
		const { editing } = this.state;
		const next = editing && noticed(editing, this.row?.row.get(), isTakingBack(this.cell.table));
		if (next !== editing) this.edit(next);
	}
	private release(): void {
		this.stop();
		this.row?.close();
		this.row = undefined;
	}
	private close(by: "key" | "leave", raw: string): void {
		this.release();
		this.edit(null);
		this.field?.write(raw);
		this.cell.onClosed?.(by);
	}
	cancel(): void {
		if (this.state.editing) this.close("key", rawText(this.cell.column, this.cell.value));
	}
	/** The focus, the view, or the page goes away: what is on screen counts, also the letters of a composition. */
	leave(): boolean {
		this.setComposing(false);
		return this.finish("leave");
	}
	/** The field is gone for good. */
	dispose(): void {
		const { editing } = this.state;
		if (editing) {
			if (!this.leave()) {
				const draft = this.draftOf(editing, this.state.editing?.problem ?? "It was not saved");
				this.openText.leave(draft);
				this.sayKept(draft);
			} else if (this.isUnpicked(editing)) this.keep(editing, NOT_CHOSEN);
		}
		this.release();
		this.openText.dispose();
		void this.ownedHolder?.close();
	}
	/** As the grid's. */
	pageEnds(): void {
		const { editing } = this.state;
		if (!editing) return;
		if (!this.leave()) this.openText.flush(this.draftOf(this.state.editing!, this.state.editing!.problem ?? PAGE_CLOSED));
		else if (this.isUnpicked(editing)) this.keep(editing, NOT_CHOSEN);
	}
	private isUnpicked(editing: Editing): boolean {
		return hasOptions(this.cell.column) && editing.text.trim() !== "";
	}
	private draftOf({ text, began }: Editing, reason: string): NewCellDraft {
		const { rowId, column } = this.cell;
		return { rowId, columnId: column.id, column: column.name, text, reason: reason.replace(/\.$/, ""), before: began?.value };
	}
	private keep(editing: Editing, reason: string, id?: string): void {
		if (editing.text.trim() === "") return;
		const draft = this.draftOf(editing, reason);
		keepCellDraft(this.holder, draft, id);
		this.sayKept(draft);
	}
	private sayKept({ text, column, reason }: NewCellDraft): void {
		if (text.trim()) this.cell.notify(`“${shorten(text)}” in ${column} was not saved: ${reason}.`, "error");
	}
	private problem(problem: string): false {
		this.edit({ ...this.state.editing!, problem });
		return false;
	}

	/** Writes the value. False when it does not fit: the editor stays open and says why. */
	finish(how: "enter" | "pick" | "leave"): boolean {
		const { editing, composing } = this.state;
		if (!editing) return true;
		if (composing) return false;
		const { column, table, rowId, closed } = this.cell;
		const by = how === "leave" ? "leave" : "key";
		const unchanged = () => (this.close(by, rawText(column, this.cell.value)), true);
		if (how !== "pick" && isUntouched(editing)) return unchanged();
		if (closed !== undefined) return this.problem(closed);
		const read = editedValue(column, editing, how !== "leave");
		if ("problem" in read) return this.problem(read.problem);
		// With the value at the beginning, not the present one: somebody else may have written that meanwhile, and it stays.
		if (sameValue(editing.began.value, read.value)) return unchanged();
		const ops = writeOps(rowId, column, read.value, read.created);
		const text = editing.text;
		this.committing = true;
		let refused: string | undefined;
		try {
			this.openText.commit(({ id, replaces }) => {
				// The session already returned the non-empty cell edit in place under its own id.
				refused = sendEdit(
					table,
					ops,
					(notice, reason) => (text.trim() ? this.sayKept(this.draftOf(editing, reason)) : this.cell.notify(notice, "error")),
					{
						changeId: id,
						...(replaces !== undefined && { replaces }),
					},
				);
				return refused === undefined;
			});
		} finally {
			this.committing = false;
		}
		if (refused !== undefined) return this.problem(refused);
		this.close(by, rawText(column, read.value));
		return true;
	}

	entries(column: TableColumn, editing: Editing): Entry[] {
		return entriesOf(column, editing);
	}
	pick(index: number): void {
		if (this.state.composing) this.field?.settle();
		const { editing, composing } = this.state;
		const { column } = this.cell;
		const entry = editing && this.entries(column, editing)[index];
		if (!entry || composing) return;
		if (column.type === "select") {
			this.edit({ ...editing, active: index });
			this.finish("pick");
			return;
		}
		const next = toggleEntry(column, editing, entry);
		this.edit(next);
		if (!next.problem) this.field?.write("");
	}
	pickDate(value: string): void {
		if (this.state.composing) this.field?.settle();
		this.field?.write(value);
		this.typed(value);
		this.finish("pick");
	}

	/** True when the editor took the key. Never called for a key of an input method. */
	key(key: string, plain: boolean): boolean {
		const { editing } = this.state;
		if (!editing) return false;
		const { column } = this.cell;
		if (key === "Escape") {
			this.cancel();
			return true;
		}
		if (key === "Enter") {
			// A line break in a text.
			if (!plain && column.type === "text") return false;
			if (column.type === "multi_select" && editing.active >= 0) this.pick(editing.active);
			else this.finish("enter");
			return true;
		}
		if (!hasOptions(column)) return false;
		if (key === "ArrowDown" || key === "ArrowUp") {
			const count = this.entries(column, editing).length;
			const active = key === "ArrowDown" ? editing.active + 1 : editing.active < 0 ? count - 1 : editing.active - 1;
			if (count > 0) this.edit({ ...editing, active: (active + count) % count });
			return true;
		}
		if (key === "Backspace" && editing.text === "" && editing.chosen.length > 0) {
			this.edit({ ...editing, chosen: editing.chosen.slice(0, -1) });
			return true;
		}
		return false;
	}
}
