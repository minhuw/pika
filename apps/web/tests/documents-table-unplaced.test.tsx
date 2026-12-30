/** A saved cell draft whose row was deleted or hidden by the search says why it cannot be opened. */
import type { TableOp } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { cellDraftsOf, keepCellDraft as keepDraft } from "../src/documents/modes/table/cells";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const notify = vi.fn();
const tick = (ms = 600) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	source.close();
	notify.mockClear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function open() {
	source = await openTestTable({ rows: 40 }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "cells.set", rows: [{ rowId: id(10), cells: { col_0: "Far away" } }] }]);
	await tick();
	const shell = {
		readOnly: false,
		notify,
		threads: [],
		changes: [],
		setSelection: () => {},
		layoutChanged: () => {},
		bind: () => () => {},
	} as unknown as ModeShell;
	const props: ModeProps = { session: source.session, shell };
	tableStore(source.session).setState({ viewId: VIEW });
	render(<Canvas {...props} />);
	await tick();
}
const press = async (name: string) => {
	await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
	await tick();
};
const other = async (ops: TableOp[]) => {
	act(() => source.other(ops));
	await tick();
};
const said = () => [...document.querySelectorAll("[data-status] [data-notice]")].map((element) => element.textContent).join(" ");

it.each([
	["deleted", [{ op: "rows.delete", rowIds: [id(4)] }], "The row of this text was deleted. Copy the text."],
	["hidden by the search", [], "The row of this text is there, but this view does not show it: a filter or the search hides it."],
] as [string, TableOp[], string][])("says that a known row is %s", async (_how, ops, words) => {
	await open();
	act(() =>
		keepDraft(source.session.holder, { rowId: id(4), columnId: "col_0", column: "Task", text: "mine", reason: "It was not saved" }),
	);
	if (ops.length > 0) await other(ops);
	else act(() => tableStore(source.session).setState({ search: "Far away" }));
	await tick();
	act(() => void fireEvent.focus(document.querySelector("[data-only-here]")!));
	await press("Correct it");
	expect(said()).toContain(words);
	expect(cellDraftsOf(source.session.holder)).toHaveLength(1);
});
