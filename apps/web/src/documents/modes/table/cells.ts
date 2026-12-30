/**
 * Table cell presentation and `OpenCell` adapter over `@pika/outbox`'s `OpenField`.
 * Keeps only what is true of cells (row, column, reason formatting, how returned cells are shown);
 * all open/reopen/page-end/cancel/crash lifecycle lives in `OpenField`.
 */
import { cellToText } from "@pika/docs-table";
import { newId } from "@pika/documents";
import { singleCellOf, type TableItem } from "@pika/documents/browser";
import type { CellValue, ColumnId, RowId, TableSchema } from "@pika/documents/table";
import { type Entry, type Holder, OpenField, type Store } from "@pika/outbox";
import { useRef, useSyncExternalStore } from "react";
import { withOptions } from "./options";

export type HolderRef = Holder | Store<Holder>;

function isHolderStore(value: HolderRef): value is Store<Holder> {
	return "get" in value && "subscribe" in value && !("write" in value);
}

export function currentHolder(ref: HolderRef | undefined): Holder | undefined {
	if (!ref) return undefined;
	return isHolderStore(ref) ? ref.get() : ref;
}

export interface CellDraft {
	readonly id: string;
	readonly rowId: RowId;
	readonly columnId: ColumnId;
	/** The name of the column, which can be gone by then. */
	readonly column: string;
	readonly text: string;
	readonly reason: string;
	/** What the cell held when the text was begun, if known. */
	readonly before?: CellValue | undefined;
	readonly at: number;
	/** True when the device could not store the entry. */
	readonly unkept?: true;
}
export type NewCellDraft = Omit<CellDraft, "id" | "at" | "unkept">;

interface CellData {
	readonly rowId: RowId;
	readonly columnId: ColumnId;
	readonly column: string;
	readonly before?: CellValue | undefined;
}

/** The reason of a value that cannot be read quotes all of it, and the text stands beside it already. */
const withoutText = (reason: string, text: string): string =>
	[text, text.trim()].reduce((words, quoted) => words.replace(JSON.stringify(quoted), "It"), reason);

const isCellData = (value: unknown): value is CellData => {
	if (typeof value !== "object" || value === null) return false;
	const { rowId, columnId, column } = value as Partial<CellData>;
	return typeof rowId === "string" && typeof columnId === "string" && typeof column === "string";
};

const toCellData = ({ rowId, columnId, column, before }: NewCellDraft): CellData => ({
	rowId,
	columnId,
	column,
	...(before !== undefined && { before }),
});

const toCellDraft = (entry: Entry, unkept: boolean, schema?: TableSchema): CellDraft | undefined => {
	if (entry.state !== "returned") return undefined;
	if (entry.kind === "cell" && isCellData(entry.data)) {
		const { rowId, columnId, column, before } = entry.data;
		return {
			id: entry.id,
			rowId,
			columnId,
			column,
			text: entry.words,
			reason: entry.reason ?? "It was not saved",
			...(before !== undefined && { before }),
			at: entry.at,
			...(unkept && { unkept: true as const }),
		};
	}
	if (entry.kind === "table" && typeof entry.data === "object" && entry.data !== null && "table" in entry.data) {
		const cell = singleCellOf((entry.data as { table: TableItem }).table);
		if (!cell) return undefined;
		const col = schema?.columns.find((item) => item.id === cell.columnId);
		const formatted = col ? cellToText(cell.created.length > 0 ? withOptions(col, cell.created) : col, cell.value) : "";
		const text = formatted || entry.words;
		if (!text.trim()) return undefined;
		const column = col?.name ?? (schema ? "a deleted column" : "");
		return {
			id: entry.id,
			rowId: cell.rowId,
			columnId: cell.columnId,
			column,
			text,
			reason: withoutText(entry.reason ?? "It was not saved", text),
			at: entry.at,
			...(unkept && { unkept: true as const }),
		};
	}
	return undefined;
};

const EMPTY_DRAFTS: readonly CellDraft[] = [];

const extractDrafts = (entries: readonly Entry[], persisted: boolean, schema?: TableSchema): readonly CellDraft[] => {
	const next: CellDraft[] = [];
	for (const entry of entries) {
		const draft = toCellDraft(entry, !persisted, schema);
		if (draft) next.push(draft);
	}
	return next.length === 0 ? EMPTY_DRAFTS : next;
};

export function cellDraftsOf(ref: HolderRef | undefined, schema?: TableSchema): readonly CellDraft[] {
	const holder = currentHolder(ref);
	if (!holder) return EMPTY_DRAFTS;
	return extractDrafts(holder.entries.get(), holder.persisted.get(), schema);
}

export function followCellDrafts(ref: HolderRef | undefined, listener: () => void): () => void {
	if (!ref) return () => {};
	let stopEntries: (() => void) | undefined;
	let stopPersisted: (() => void) | undefined;
	const bind = (holder: Holder) => {
		stopEntries?.();
		stopPersisted?.();
		stopEntries = holder.entries.subscribe(listener);
		stopPersisted = holder.persisted.subscribe(listener);
	};
	bind(currentHolder(ref)!);
	const stopStore = isHolderStore(ref)
		? ref.subscribe(() => {
				bind(ref.get());
				listener();
			})
		: undefined;
	return () => {
		stopEntries?.();
		stopPersisted?.();
		stopStore?.();
	};
}

const sameDrafts = (a: readonly CellDraft[], b: readonly CellDraft[]): boolean =>
	a.length === b.length &&
	a.every((x, i) => {
		const y = b[i]!;
		return x.id === y.id && x.column === y.column && x.text === y.text && x.reason === y.reason && x.unkept === y.unkept && x.at === y.at;
	});

export function useCellDrafts(ref: HolderRef | undefined, schema?: TableSchema): readonly CellDraft[] {
	const cached = useRef<readonly CellDraft[]>(EMPTY_DRAFTS);
	return useSyncExternalStore(
		(listener) => followCellDrafts(ref, listener),
		() => {
			const next = cellDraftsOf(ref, schema);
			if (sameDrafts(cached.current, next)) return cached.current;
			cached.current = next;
			return next;
		},
	);
}

/** Keeps a returned cell text (reusing `id` when transitioning an existing open/pending cell entry, or deduplicating on identical cell + text). */
export function keepCellDraft(ref: HolderRef | undefined, draft: NewCellDraft, id?: string): void {
	const holder = currentHolder(ref);
	if (!holder) return;
	const same = cellDraftsOf(holder).find(
		(item) => item.rowId === draft.rowId && item.columnId === draft.columnId && item.text === draft.text,
	);
	const existing = id ? holder.get(id) : undefined;
	// Rule 3: if an identical returned draft already exists under this id (or same cell+text with no open/pending id), keep it without an illegal returned->returned put.
	if (!existing && same) return;
	if (existing?.state === "returned") return;
	const targetId = id ?? newId("cel");
	const remove = same && same.id !== targetId ? [{ id: same.id, into: targetId }] : [];
	void holder
		.write({
			put: [
				{
					id: targetId,
					kind: "cell",
					key: `${draft.rowId}/${draft.columnId}`,
					state: "returned",
					words: draft.text,
					reason: withoutText(draft.reason, draft.text),
					data: toCellData(draft),
				},
			],
			...(remove.length > 0 && { remove }),
		})
		.catch(() => {});
}

export function dropCellDraft(ref: HolderRef | undefined, { id }: Pick<CellDraft, "id">): Promise<boolean> {
	const holder = currentHolder(ref);
	if (!holder) return Promise.resolve(false);
	if (holder.get(id)?.state === "returned") {
		return holder.claimReturned(id, "removed").catch(() => false);
	}
	return holder
		.letGo([id], { because: "discarded" })
		.then(() => true)
		.catch(() => false);
}

/** Cell-typed adapter over `OpenField<CellData>`. */
export class OpenCell {
	readonly #field: OpenField<CellData>;

	constructor(holder: HolderRef) {
		this.#field = new OpenField<CellData>(holder, { kind: "cell", idPrefix: "cel" });
	}

	get isOpen(): boolean {
		return this.#field.isOpen;
	}

	get isReopened(): boolean {
		return this.#field.isReopened;
	}

	get unkept(): boolean {
		return this.#field.unkept.get();
	}

	/** Reopens a previously returned cell draft ("Correct it"): claims it into `open` in this holder and preserves what it was. */
	adopt(draft: CellDraft): Promise<boolean> {
		return this.#field.reopen({
			id: draft.id,
			key: `${draft.rowId}/${draft.columnId}`,
			words: draft.text,
			reason: draft.reason,
			at: draft.at,
			data: toCellData(draft),
		});
	}

	/** Releases an adopted draft back to `returned` if opening the cell failed. */
	release(): void {
		this.#field.cancel();
	}

	/** What the editor holds now (writes `state: "open"` in this holder, coalesced at 200 ms). */
	holds(draft: NewCellDraft): void {
		this.#field.type(draft.text, toCellData(draft), {
			key: `${draft.rowId}/${draft.columnId}`,
			reason: withoutText(draft.reason, draft.text),
		});
	}

	/** Ensures the `open` entry is flushed at page-end while staying `open` in this living holder. */
	flush(draft: NewCellDraft): void {
		if (!this.#field.isOpen) return;
		if (!draft.text.trim() && !this.#field.isReopened) return;
		this.holds(draft);
		void this.#field.flush().catch(() => {});
	}

	/** Single way to commit: fresh cell keeps its id, reopened "Correct it" gets a new id and removes the old entry in the same write. */
	commit(save: (ids: { readonly id: string; readonly replaces?: string }) => boolean | void): string | undefined {
		return this.#field.commit(save);
	}

	/** The editor goes away with text that could not be saved: it becomes `returned` and is listed. */
	leave(draft: NewCellDraft): void {
		if (!draft.text.trim() && !this.#field.isReopened) return;
		if (
			!this.#field.isOpen &&
			cellDraftsOf(this.#field.holder).some(
				(item) => item.rowId === draft.rowId && item.columnId === draft.columnId && item.text === draft.text,
			)
		) {
			this.#field.discard();
			return;
		}
		this.#field.giveBack(withoutText(draft.reason, draft.text), toCellData(draft), draft.text);
	}

	/** The edit finished cleanly without needing a server write (e.g. corrected to the cell's existing value): drop the entry. */
	discard(): void {
		this.#field.discard();
	}

	/** Cancelled (Escape) or emptied fresh cell: puts a reopened entry back to `returned`, or deletes a fresh `open` entry. */
	end(): void {
		this.#field.cancel();
	}

	dispose(): void {
		this.#field.dispose();
	}
}
