/** One edit or one step back, and the words for what the server did not take. The grid sends its own edits, because some of them run for long. */
import { formatCell } from "@pika/docs-table";
import type { RowRefusal, TableOp, TableSession, UndoResult } from "@pika/documents/table";
import { createStore, type StoreApi } from "zustand";
import { errorText } from "../../../hooks";
import { formatNumber } from "../CellView";
import { byOf, shorten } from "./value";

export type Refused = readonly RowRefusal[];

const plain = (text: string): string => text.replace(/\.$/, "");

function presentText(table: TableSession, refusal: RowRefusal | undefined): string {
	const column = table.schema.get()?.columns.find((item) => item.id === refusal?.columnId);
	return column && refusal?.current !== undefined
		? ` ${column.name} is now “${shorten(formatCell(column, refusal.current)) || "empty"}”.`
		: "";
}
/** What was not changed, with what the first cell holds now. */
export function refusalText(table: TableSession, refused: Refused, message: string): string {
	const [first] = refused;
	const now = presentText(table, first);
	const more = refused.length > 1 ? ` The same for ${refused.length - 1} more.` : "";
	return `Not changed: ${plain(first?.message ?? message)}.${now}${more}`;
}

/** The server names at most this many. */
const NAMED = 1_000;
/** New rows that an undo kept, and who wrote in them, short enough for the line below the grid. `named`: the first of them. */
function keptText(kept: number, named: Refused): string {
	const [one, all] = [kept === 1, named.length === kept];
	const [who, ...others] = new Set(named.map(({ author }) => (author ? (byOf(author) ?? "you") : "somebody")));
	const [part, ...parts] = new Set(named.map((refusal) => refusal.part));
	const by = who !== undefined && all && others.length === 0 ? who : "somebody";
	const did =
		!all || parts.length > 0
			? `wrote in ${one ? "it" : "them"}`
			: part === "page"
				? `wrote on ${one ? "its page" : "their pages"}`
				: `edited ${one ? "it" : "them"}`;
	return `${formatNumber(kept)} ${one ? "row" : "rows"} kept: ${by} ${did}.`;
}
/** What an undo or redo left out: cells with their number, because the rest was taken back. How many rows went is not said: `undone` counts cells too. */
export function leftOutText(table: TableSession, way: "undo" | "redo", { undone, refused: all, kept = 0 }: UndoResult): string {
	const did = way === "undo" ? "undone" : "redone";
	const Did = way === "undo" ? "Undone" : "Redone";
	const refused = kept > 0 ? all.filter(({ part }) => part === undefined) : all;
	const rows =
		kept > 0
			? keptText(
					kept,
					all.filter(({ part }) => part !== undefined),
				)
			: "";
	if (refused.length === 0) return `${undone > 0 ? Did : `Not ${did}`}. ${rows}`;
	const and = rows && ` ${rows}`;
	if (!refused.every(({ rowId, columnId }) => rowId !== undefined && columnId !== undefined))
		return `${refusalText(table, refused, "Changed since")}${and}`;
	const count = `${all.length >= NAMED ? "at least " : ""}${formatNumber(refused.length)} ${refused.length === 1 ? "cell" : "cells"}`;
	const what = undone > 0 ? `${Did}, except for ${count}.` : `Not ${did}: ${count}.`;
	const [first] = refused;
	return `${what} ${refused.length > 1 ? "The first: " : ""}${plain(first!.message)}.${presentText(table, first)}${and}`;
}

/** Shown at once, and taken back when the server refuses it. Returns why it was not even accepted. */
export function sendEdit(
	table: TableSession,
	ops: TableOp[],
	refused: (notice: string, reason: string) => void,
	ids?: { changeId?: string; replaces?: string },
): string | undefined {
	try {
		const { result } = ids ? table.edit(ops, ids) : table.edit(ops);
		result.then(
			(answer) => {
				// What waits on this device is told by the table, not by its cell.
				if (answer.ok || answer.waits) return;
				refused(refusalText(table, answer.refused, answer.error.message), plain(answer.refused[0]?.message ?? answer.error.message));
			},
			// Only when the session closed first: the edit is kept on the device and sent again.
			(error: unknown) => console.warn("pika: an edit was not answered before the table closed", error),
		);
		return undefined;
	} catch (error) {
		return errorText(error);
	}
}

/** Most steps are done before anyone could read that they run. */
const QUIET_MS = 300;
/** The steps of undo and redo that take longer, for `StepsRunning`. They block nothing: further ones follow in order. */
const running = new WeakMap<TableSession, StoreApi<readonly string[]>>();
export function stepsOf(table: TableSession): StoreApi<readonly string[]> {
	let store = running.get(table);
	if (!store) running.set(table, (store = createStore<readonly string[]>(() => [])));
	return store;
}
const takingBack = new WeakMap<TableSession, number>();
/** Its effects come before the answer, and look like those of anybody else. */
export const isTakingBack = (table: TableSession): boolean => (takingBack.get(table) ?? 0) > 0;
/** Takes the message of the last undo or redo away, wherever it is on screen, and never another one. */
const lastSaid = new WeakMap<TableSession, () => void>();
/** `say` returns how to take the message away again. */
export function takeBack(table: TableSession, way: "undo" | "redo", say: (notice: string) => (() => void) | void): void {
	const tell = (notice?: string) => {
		lastSaid.get(table)?.();
		lastSaid.delete(table);
		const unsay = notice === undefined ? undefined : say(notice);
		if (unsay) lastSaid.set(table, unsay);
	};
	// When the step begins: its effects are on screen at once, and one that is not possible says so instead. Again with the answer,
	// because that of the step before can have come in between.
	tell();
	const can = way === "undo" ? table.canUndo : table.canRedo;
	if (!can.get()) return tell(`There is nothing to ${way}, or it needs a connection.`);
	takingBack.set(table, (takingBack.get(table) ?? 0) + 1);
	const steps = stepsOf(table);
	const words = way === "undo" ? "Undoing" : "Redoing";
	let shown = false;
	const timer = setTimeout(() => {
		shown = true;
		steps.setState((now) => [...now, words], true);
	}, QUIET_MS);
	table[way]()
		.then(
			(result) => tell(result.refused.length > 0 ? leftOutText(table, way, result) : undefined),
			(error: unknown) => tell(errorText(error)),
		)
		.finally(() => {
			takingBack.set(table, takingBack.get(table)! - 1);
			clearTimeout(timer);
			if (shown) steps.setState((now) => now.toSpliced(now.indexOf(words), 1), true);
		});
}
