/** What an open editor would write. The cell of the grid, the title of a card, and a field of a row's page follow the same rules. */
import { cellToText, parseCell } from "@pika/docs-table";
import type { Author } from "@pika/documents";
import {
	type CellValue,
	type RowId,
	type SelectOption,
	TABLE_LIMITS,
	type TableColumn,
	type TableOp,
	type TableRow,
} from "@pika/documents/table";
import { authorName } from "../../../parts";
import { shownName } from "../CellView";
import { takesText } from "../columns";
import { filterOptions, hasOptions, idsOf, newOption, optionsOf, withOptions } from "../options";

/** The name of an agent, or null: the owner, in another window. */
export type By = string | null;
export const byOf = (author: Author | undefined): By =>
	author?.kind === "owner" ? null : author ? shownName(authorName(author)) : "An agent";
/** The author of a pending change, which the mark of a cell names. */
export type AuthorOf = (changeId: string) => Author | undefined;

/** A value that somebody else wrote. `change`: that of the agent; without one it was the owner in another window. */
export interface Theirs {
	value: CellValue;
	change?: string | undefined;
	/** Without a change it can also have been the owner in this window, earlier. */
	unsure?: true;
}
export const writerOf = ({ change, unsure }: Theirs, authorOf: AuthorOf | undefined): By =>
	change !== undefined ? byOf(authorOf?.(change)) : unsure ? "Somebody" : null;

export interface Editing {
	rowId: RowId;
	columnId: string;
	/** `type` began with a character, so that arrows leave the cell; in `edit` they move the caret in the text. */
	mode: "type" | "edit";
	text: string;
	problem?: string;
	/** The highlighted entry of the option list, or -1. */
	active: number;
	/** Options chosen so far, for a column with several. */
	chosen: readonly string[];
	/** Options that come into being with the commit. */
	created: readonly SelectOption[];
	/** The row was deleted while its cell was open. */
	gone?: boolean;
	/** What was there when the edit began. */
	began: { value: CellValue; text: string; active: number; chosen: readonly string[] };
	/** The value of the cell as it was last looked at, whether it was an edit of this window without an answer, and the agent change it belongs to. */
	last: { value: CellValue; mine: boolean; mark: string | undefined };
	/** Begun earlier and opened again: what came in between without a sign can also be the owner's own. */
	reopened?: true;
	/** What somebody else wrote since, the last of it. */
	theirs?: Theirs | undefined;
}
export type Entry = { option: SelectOption } | { create: string };
/** What the list of options and the calendar ask of an editor. */
export interface Picker {
	entries(column: TableColumn, editing: Editing): Entry[];
	pick(index: number): void;
	pickDate(value: string): void;
}

const TOO_MANY = `A column has at most ${TABLE_LIMITS.optionsPerColumn} options.`;

export const sameValue = (a: CellValue | undefined, b: CellValue | undefined): boolean =>
	JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export { shorten } from "../../../shorten";
/** The text the field starts with. Options are chosen, so their field only filters. */
export const rawText = (column: TableColumn, value: CellValue | undefined): string =>
	hasOptions(column) || !takesText(column) ? "" : cellToText(column, value ?? null);

export function startEditing(
	column: TableColumn,
	value: CellValue | undefined,
	mode: Editing["mode"],
	text: string,
): Omit<Editing, "rowId"> {
	const chosen = hasOptions(column) ? idsOf(value) : [];
	const active = mode === "edit" && column.type === "select" ? optionsOf(column).findIndex((option) => option.id === chosen[0]) : -1;
	return {
		columnId: column.id,
		mode,
		text,
		active,
		chosen,
		created: [],
		began: { value: value ?? null, text: rawText(column, value), active, chosen },
		last: { value: value ?? null, mine: false, mark: undefined },
	};
}
/** Looks at the cell under an open editor again. `own`: this window has a step under way that can change it without a sign on the cell. */
export function noticed(
	editing: Editing,
	row: Pick<TableRow, "cells" | "marks" | "unconfirmed"> | null | undefined,
	own: boolean,
): Editing {
	const { columnId, began, last } = editing;
	if (!row) return editing;
	const now = { value: row.cells[columnId] ?? null, mine: row.unconfirmed?.includes(columnId) ?? false, mark: row.marks?.[columnId] };
	const same = sameValue(now.value, last.value);
	if (same && now.mine === last.mine && now.mark === last.mark) return editing;
	if (same) return { ...editing, last: now };
	// An own edit that is gone without another writer was refused.
	const isMine = own || now.mine || (last.mine && now.mark === last.mark);
	return {
		...editing,
		last: now,
		theirs:
			isMine || sameValue(now.value, began.value)
				? undefined
				: { value: now.value, change: now.mark, ...(editing.reopened && { unsure: true }) },
	};
}
/** Nothing was done to the text and the options, or it was all taken back: such an edit writes nothing, whatever others wrote meanwhile. */
export const isUntouched = ({ began, text, active, chosen }: Editing): boolean =>
	text === began.text && active === began.active && chosen.join() === began.chosen.join();

export function entriesOf(column: TableColumn, editing: Editing): Entry[] {
	const { options, create } = filterOptions(optionsOf(withOptions(column, editing.created)), editing.text);
	return [...options.map((option) => ({ option })), ...(create ? [{ create }] : [])];
}
function optionFor(column: TableColumn, entry: Entry, created: readonly SelectOption[]): SelectOption | undefined {
	if ("option" in entry) return entry.option;
	const present = optionsOf(column).length + created.length;
	return present < TABLE_LIMITS.optionsPerColumn ? newOption(entry.create, present) : undefined;
}

/** One entry more, or one less, in a column with several options. */
export function toggleEntry(column: TableColumn, editing: Editing, entry: Entry): Editing {
	const option = optionFor(column, entry, editing.created);
	if (!option) return { ...editing, problem: TOO_MANY };
	const { chosen, created } = editing;
	return {
		...editing,
		text: "",
		active: -1,
		chosen: chosen.includes(option.id) ? chosen.filter((id) => id !== option.id) : [...chosen, option.id],
		created: "create" in entry ? [...created, option] : created,
	};
}

/** `choose`: what is highlighted counts. Leaving a cell by a click chooses nothing. */
export function editedValue(
	column: TableColumn,
	editing: Editing,
	choose: boolean,
): { value: CellValue; created: readonly SelectOption[] } | { problem: string } {
	if (!hasOptions(column)) {
		const parsed = parseCell(column, editing.text);
		return parsed.ok ? { value: parsed.value, created: [] } : { problem: parsed.refusal.message };
	}
	let { chosen, created } = editing;
	const entry = choose && editing.active >= 0 ? entriesOf(column, editing)[editing.active] : undefined;
	// For one option the highlight is enough; several are picked one at a time, or with the text left over.
	if (entry && (column.type === "select" || editing.text.trim())) {
		const option = optionFor(column, entry, created);
		if (!option) return { problem: TOO_MANY };
		if ("create" in entry) created = [...created, option];
		chosen = column.type === "select" ? [option.id] : [...new Set([...chosen, option.id])];
	}
	if (chosen.length > TABLE_LIMITS.valuesPerCell) return { problem: `A cell has at most ${TABLE_LIMITS.valuesPerCell} options.` };
	return {
		value: column.type === "select" ? (chosen[0] ?? null) : chosen.length > 0 ? [...chosen] : null,
		created: created.filter((option) => chosen.includes(option.id)),
	};
}

export const writeOps = (rowId: RowId, column: TableColumn, value: CellValue, created: readonly SelectOption[]): TableOp[] => [
	...(created.length > 0 ? [{ op: "option.add" as const, columnId: column.id, options: [...created] }] : []),
	{ op: "cells.set", rows: [{ rowId, cells: { [column.id]: value } }] },
];
