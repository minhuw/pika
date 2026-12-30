/** The selection belongs to a row, not to a place: what it does when others move the row, hide it, or delete it. */
import { type ColumnTarget, cellAnchor, type TableOp, type TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChangeMark, ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { shownText } from "../src/documents/modes/table/CellView";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const LEFT = "The selected row is no longer shown in this view. Select a cell.";
const LEFT_BOARD = "The selected card is no longer shown on this board. Select a card.";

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
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const SORTED: Partial<TableView> = { sorts: [{ columnId: "col_1", direction: "asc" }] };
const FILTERED: Partial<TableView> = { filter: { columnId: "col_1", type: "number", op: "lt", value: 1000 } };
async function open(view: Partial<TableView> = SORTED, rows = 40, before: TableOp[] = [], changes: readonly ChangeMark[] = []) {
	source = await openTestTable({ rows, view }, () => vi.advanceTimersByTimeAsync(0));
	if (before.length > 0) source.other(before);
	await tick(600);
	const shell = {
		readOnly: false,
		notify: () => {},
		threads: [],
		changes,
		setSelection: () => {},
		layoutChanged: () => {},
		bind: () => () => {},
	} as unknown as ModeShell;
	const props: ModeProps = { session: source.session, shell };
	tableStore(source.session).setState({ viewId: VIEW });
	render(<Canvas {...props} />);
	await tick(50);
}
const set = (row: number, columnId: string, value: string | number | null): TableOp => ({
	op: "cells.set",
	rows: [{ rowId: id(row), cells: { [columnId]: value } }],
});
const other = async (...ops: TableOp[]) => {
	act(() => source.other(ops));
	await tick(1500);
};
const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const key = async (name: string, init: KeyboardEventInit = {}) => {
	await act(async () => void fireEvent.keyDown(field(), { key: name, ...init }));
	await tick(50);
};
const type = (text: string) =>
	act(async () => {
		field().value = text;
		fireEvent.input(field());
	});
const press = async (row: number, col = 0, extend = false) => {
	await act(async () => {
		field().focus();
		grid().press("cells", { row, col }, extend);
	});
	await tick(20);
};
const caret = () => grid().rowAt(grid().state.selection.focus.row)?.id;
const place = () => grid().state.selection.focus.row;
const selected = () => {
	const { range, lost } = grid();
	return lost ? null : Array.from({ length: range.bottom - range.top + 1 }, (_, i) => grid().rowAt(range.top + i)?.id);
};
const notice = () => q("[data-status] [data-notice]")?.textContent;
const rowKey = (row: number) => q(`[data-row="${id(row)}"]`);

/** Every key, paste, copy, and cut: none may touch a cell while nothing is selected. */
async function expectNoKeyDoesAnything() {
	const edit = vi.spyOn(source.table, "edit");
	const setData = vi.fn();
	const openRow = vi.spyOn(grid(), "openRow");
	for (const init of [
		{ key: "Enter" },
		{ key: "Enter", shiftKey: true },
		{ key: "Tab" },
		{ key: "F2" },
		{ key: "Backspace" },
		{ key: "Delete" },
		{ key: " " },
		{ key: "Escape" },
		{ key: "d", ctrlKey: true },
		{ key: "Enter", ctrlKey: true },
		{ key: "ArrowUp", altKey: true },
	])
		fireEvent.keyDown(field(), init);
	fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "strange" } });
	fireEvent.copy(field(), { clipboardData: { setData } });
	fireEvent.cut(field(), { clipboardData: { setData } });
	fireEvent.contextMenu(field());
	await type("x");
	fireEvent.compositionStart(field());
	await type("ni");
	field().value = "你";
	fireEvent.compositionEnd(field(), { data: "你" });
	act(() => grid().deleteRows());
	await act(() => grid().duplicateRows());
	await tick(1500);
	expect(edit).not.toHaveBeenCalled();
	expect(setData).not.toHaveBeenCalled();
	expect(openRow.mock.calls.filter(([row]) => row)).toEqual([]);
	expect(q("[data-row-page]")).toBeNull();
	expect(screen.queryByRole("menu")).toBeNull();
	expect([grid().state.editing, field().value, grid().lost]).toEqual([null, "", true]);
	expect(q("[role=gridcell][aria-selected=true]")).toBeNull();
	edit.mockRestore();
	openRow.mockRestore();
}
const expectNothingSelected = async () => {
	expect(selected()).toBeNull();
	expect(notice()).toBe(LEFT);
	await expectNoKeyDoesAnything();
	expect(notice()).toBe(LEFT);
};

describe("a selected cell whose row somebody else moves", () => {
	it("stays selected after an edit that ends where it was, and Return opens the same record", async () => {
		await open();
		await press(2, 0);
		await key("F2");
		await type("East gate");
		// The row waits at its place while the cell is open.
		await other(set(2, "col_1", 55));
		expect(place()).toBe(2);
		act(() => void grid().leave());
		await tick(1500);
		// Others moved it, and an own edit of another cell does not keep it from its new place. The selection goes with it.
		expect([caret(), place()]).toEqual([id(2), 5]);
		await key("Enter");
		expect(grid().state.editing).toMatchObject({ rowId: id(2), text: "East gate" });
	});

	it("stays with the row that others moved while the owner writes into another cell of it, there and after it went to its new place", async () => {
		await open();
		await press(2, 0);
		await key("F2");
		await other(set(2, "col_1", 9999));
		expect([place(), caret()]).toEqual([2, id(2)]);
		await type("East gate");
		await key("Enter");
		await key("ArrowUp");
		await tick(1500);
		expect(source.stored(id(2), "col_0")).toBe("East gate");
		// Nothing holds it any more. Whatever the caret is on, a key goes into that record and into no other.
		const now = caret();
		await type("Mine");
		await key("Tab");
		await tick(1500);
		expect(source.stored(now!, "col_0")).toBe("Mine");
		const wrong = [0, 1, 2, 3, 4].filter((n) => id(n) !== now && n !== 2 && source.stored(id(n), "col_0") !== `Task ${n}`);
		expect(wrong).toEqual([]);
	});

	it("goes down with Return as always, and then follows that row", async () => {
		await open();
		await press(2, 0);
		await key("F2");
		await type("East gate");
		await other(set(2, "col_1", 55));
		await key("Enter");
		await tick(1500);
		// The next record slid up into the place of the one that moved away.
		expect([caret(), place(), grid().rowAt(5)!.id]).toEqual([id(3), 2, id(2)]);
		await other(set(3, "col_1", 75));
		expect([caret(), place()]).toEqual([id(3), 7]);
		await key("Enter");
		expect(grid().state.editing?.rowId).toBe(id(3));
	});

	it("is followed out of the loaded rows without a scroll, and Return shows it before it opens", async () => {
		await open(SORTED, 4000);
		// Other rows of so many stand between the known ones.
		await press(Array.from({ length: 40 }, (_, n) => n).find((n) => grid().rowAt(n)?.id === id(2))!, 0);
		const { top } = grid().state.viewport;
		await other(set(2, "col_1", 999_999_999));
		expect(grid().lost).toBe(false);
		expect(place()).toBeGreaterThan(3000);
		expect(grid().state.viewport.top).toBe(top);
		await key("Enter");
		await tick(1500);
		expect(caret()).toBe(id(2));
		await key("Enter");
		expect(grid().state.editing?.rowId).toBe(id(2));
	});

	it("refuses typing into the followed row before it is loaded, then opens on the next key", async () => {
		await open(SORTED, 4000);
		await press(Array.from({ length: 40 }, (_, n) => n).find((n) => grid().rowAt(n)?.id === id(2))!, 0);
		await other(set(2, "col_1", 999_999_999));
		expect(caret()).toBeUndefined();
		await type("East gate");
		expect(grid().state.editing).toBeNull();
		expect(notice()).toContain("still loading");
		await tick(1500);
		expect(caret()).toBe(id(2));
		await type("East gate");
		expect(grid().state.editing?.rowId).toBe(id(2));
		await key("Enter");
		await tick(1500);
		expect(source.seen(id(2), "col_0")).toBe("East gate");
	});

	it("keeps an own edit of the sorted value and a change of somebody else at once", async () => {
		await open();
		await press(2, 1);
		await type("45");
		act(() => source.other([set(3, "col_1", 5), set(6, "col_1", 1)]));
		act(() => void grid().leave());
		await tick(1500);
		expect(caret()).toBe(id(2));
		await key("Backspace");
		await tick(600);
		expect(source.seen(id(2), "col_1")).toBeNull();
	});

	it("follows into another group", async () => {
		const all = Array.from({ length: 40 }, (_, n) => set(n, "col_2", n < 20 ? "opt_2_0" : "opt_2_1"));
		await open({ group: { columnId: "col_2" } }, 40, all);
		await press(3, 0);
		await other(set(3, "col_2", "opt_2_1"));
		expect([caret(), place() >= 19]).toEqual([id(3), true]);
	});
});

describe("a search for the row that takes a while", () => {
	/** A new sort says nothing about the row, which is then far away. */
	const sortDown = async () => {
		await open({}, 4000, [set(5, "col_1", 999_999_999)]);
		await press(5, 0);
		source.other([ascending]);
		source.memory.setDelay(300);
		// Asked anew, as after an error: the answer has no word about where the rows went.
		act(() => grid().retry());
	};
	const ascending: TableOp = { op: "view.update", viewId: VIEW, settings: { sorts: [{ columnId: "col_1", direction: "asc" }] } };

	it("lets no key into the record that stands there meanwhile, also after more revisions", async () => {
		await sortDown();
		const edit = vi.spyOn(source.table, "edit");
		let waited = 0;
		for (let i = 0; i < 80; i += 1) {
			await tick(50);
			if (i === 20) act(() => source.other([{ op: "rows.insert", rows: [{ rowId: "row_new1", cells: { col_1: -5 } }], place: "start" }]));
			if (i === 24) act(() => source.other([{ op: "rows.insert", rows: [{ rowId: "row_new2", cells: { col_1: -6 } }], place: "start" }]));
			if (!grid().lost) continue;
			waited += 1;
			fireEvent.keyDown(field(), { key: "Delete" });
			fireEvent.keyDown(field(), { key: "Enter" });
			expect(grid().state.editing).toBeNull();
			expect(notice()).toBeUndefined();
		}
		expect(waited).toBeGreaterThan(0);
		expect(edit).not.toHaveBeenCalled();
		source.memory.setDelay(0);
		await tick(2000);
		expect(grid().lost).toBe(false);
		await key("Enter");
		await tick(1500);
		expect(caret()).toBe(id(5));
	});

	it("gives way to a cell that is selected meanwhile", async () => {
		await sortDown();
		for (let i = 0; i < 80 && !grid().lost; i += 1) await tick(50);
		expect(grid().lost).toBe(true);
		await press(1, 0);
		const row = caret();
		await tick(3000);
		expect([caret(), grid().lost]).toEqual([row, false]);
	});
});

describe("a selected cell whose row leaves the view", () => {
	it("leaves nothing selected when a filter hides the row, until an arrow key selects the cell at its place", async () => {
		await open(FILTERED);
		await press(4, 1);
		await other(set(4, "col_1", 5000));
		expect(rowKey(4)).toBeNull();
		await expectNothingSelected();
		await key("ArrowDown");
		expect([notice(), place(), caret(), grid().state.selection.focus.col]).toEqual([undefined, 4, id(5), 1]);
		await key("Backspace");
		await tick(600);
		expect(source.seen(id(5), "col_1")).toBeNull();
	});

	it("begins again at the first row with every letter of a quick filter, which keeps the keyboard and touches no record", async () => {
		await open({});
		act(() => tableStore(source.session).setState({ quickFilter: { columnId: "col_0", type: "text", op: "contains", value: "T" } }));
		await tick(600);
		await press(2, 0);
		const edit = vi.spyOn(source.table, "edit");
		fireEvent.click(screen.getByRole("button", { name: /^Quick filter/ }));
		await tick(50);
		const value = screen.getByRole("textbox", { name: "Value" }) as HTMLInputElement;
		act(() => value.focus());
		for (const text of ["Ta", "Tas", "Task 3", "Task 31"]) {
			fireEvent.change(value, { target: { value: text } });
			await tick(600);
			expect([document.activeElement === value, value.value]).toEqual([true, text]);
			expect([place(), grid().state.query.total > 0]).toEqual([0, true]);
		}
		expect(grid().state.query.total).toBe(1);
		// What is composed counts when it is finished.
		fireEvent.compositionStart(value);
		fireEvent.input(value, { target: { value: "Task 31zhong" }, isComposing: true });
		await tick(600);
		expect(grid().state.query.total).toBe(1);
		fireEvent.compositionEnd(value, { data: "zhong" });
		await tick(600);
		expect([grid().state.query.total, document.activeElement === value]).toEqual([0, true]);
		fireEvent.keyDown(value, { key: "Escape" });
		await tick(600);
		expect(value.value).toBe("T");
		expect(grid().state.query.total).toBe(40);
		expect(edit).not.toHaveBeenCalled();
	});

	it("does the same when the row is deleted, and a click selects again", async () => {
		await open();
		await press(4, 1);
		await other({ op: "rows.delete", rowIds: [id(4)] });
		await expectNothingSelected();
		await press(8, 0);
		expect([notice(), selected()]).toEqual([undefined, [id(9)]]);
	});

	it("does the same when the last row of the table is deleted", async () => {
		await open({}, 1);
		await press(0, 0);
		await other({ op: "rows.delete", rowIds: [id(0)] });
		expect([grid().lost, notice()]).toEqual([true, LEFT]);
	});

	it("does the same when its group is folded", async () => {
		const all = Array.from({ length: 40 }, (_, n) => set(n, "col_2", n < 20 ? "opt_2_0" : "opt_2_1"));
		await open({ group: { columnId: "col_2" } }, 40, all);
		await press(3, 0);
		const { group } = grid().state.lines.blocks[0]!;
		act(() => grid().toggleGroup(group!));
		await tick(1500);
		await expectNothingSelected();
		await key("ArrowUp");
		expect(caret()).toBe(id(20));
	});

	it("still writes an open cell whose group somebody else folds", async () => {
		const all = Array.from({ length: 40 }, (_, n) => set(n, "col_2", n < 20 ? "opt_2_0" : "opt_2_1"));
		await open({ group: { columnId: "col_2" } }, 40, all);
		await press(3, 0);
		await key("F2");
		await type("East gate");
		const { key: folded } = grid().state.lines.blocks[0]!;
		await other({ op: "view.update", viewId: VIEW, settings: { group: { columnId: "col_2", collapsed: [folded!] } } });
		expect(grid().state.editing).toMatchObject({ rowId: id(3), text: "East gate" });
		await key("Enter");
		await tick(600);
		expect([source.seen(id(3), "col_0"), grid().state.editing]).toEqual(["East gate", null]);
		// Return does not go on to a record of another group.
		await expectNothingSelected();
	});

	it("does the same when an undo takes the new row away", async () => {
		await open({});
		await press(4, 0);
		act(() => grid().insertRow());
		await tick(600);
		expect(place()).toBe(5);
		await key("z", { ctrlKey: true });
		await tick(600);
		await expectNothingSelected();
	});

	it("does not select a cell with Shift and a click from a place nobody chose", async () => {
		await open(FILTERED);
		await press(4, 1);
		await other(set(4, "col_1", 5000));
		await press(9, 1, true);
		expect(selected()).toEqual([id(10)]);
	});
});

describe("several selected rows", () => {
	it("stay selected when an undo moves them back together", async () => {
		await open({});
		act(() => void grid().press("rows", { row: 2, col: 0 }, false));
		act(() => void grid().press("rows", { row: 3, col: 0 }, true));
		await act(() => grid().moveRows(10));
		await tick(600);
		expect(selected()).toEqual([id(2), id(3)]);
		expect(place()).not.toBe(3);
		await key("z", { ctrlKey: true });
		await tick(600);
		expect(selected()).toEqual([id(2), id(3)]);
	});

	it("are said to be lost when an undo takes them away, and no stranger is selected", async () => {
		await open({});
		await press(39, 0);
		await act(() => grid().paste("a\nb\nc"));
		await tick(600);
		expect(selected()).toHaveLength(3);
		await key("z", { ctrlKey: true });
		await tick(600);
		expect(notice()).toMatch(/^3 cells are no longer selected/);
		await expectNoKeyDoesAnything();
	});

	it("keep a selected column a column, whatever moves", async () => {
		await open();
		act(() => void grid().press("columns", { row: 0, col: 1 }, false));
		await other({ op: "view.update", viewId: VIEW, settings: { sorts: [{ columnId: "col_1", direction: "desc" }] } });
		await tick(1500);
		expect([grid().lost, grid().state.selection.kind, grid().range.bottom]).toEqual([false, "columns", 39]);
	});
});

describe("the cards of a board", () => {
	const BOARD: Partial<TableView> = {
		type: "board",
		group: { columnId: "col_2", showEmptyGroups: true },
		columns: [{ columnId: "col_0" }, { columnId: "col_1" }],
		...FILTERED,
	};
	const GROUPED = Array.from({ length: 40 }, (_, n) => set(n, "col_2", n < 20 ? "opt_2_0" : "opt_2_1"));
	const board = () => tableStore(source.session).getState().board!;
	const card = (row: number) => q(`[data-card="${id(row)}"]`)!;
	const click = (row: number, init: MouseEventInit = {}) =>
		act(async () => {
			card(row).focus();
			fireEvent.click(card(row), init);
		});
	const active = () => (document.activeElement as HTMLElement).dataset;
	const boardKey = async (name: string, init: KeyboardEventInit = {}) => {
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
		await tick(50);
	};
	const said = () => q("[data-board-status] [data-notice]")?.textContent;

	it("are followed into another column", async () => {
		await open(BOARD, 40, GROUPED);
		await click(3);
		await other(set(3, "col_2", "opt_2_1"));
		expect([board().state.focus?.rowId, [...board().state.selected.keys()], active().card]).toEqual([id(3), [id(3)], id(3)]);
	});

	it("leave nothing selected when a filter hides the card, and an arrow key selects the one at its place", async () => {
		await open(BOARD, 40, GROUPED);
		await click(3);
		await other(set(3, "col_1", 5000));
		expect([board().state.focus, board().state.selected.size, said()]).toEqual([undefined, 0, LEFT_BOARD]);
		expect(active().boardColumns).toBe("");
		const edit = vi.spyOn(source.table, "edit");
		for (const name of ["Enter", "F2", " ", "Escape"]) await boardKey(name);
		expect(edit).not.toHaveBeenCalled();
		expect([q("[data-row-page]"), board().state.drag, board().state.editing]).toEqual([null, undefined, undefined]);
		await boardKey("ArrowDown");
		expect([board().state.focus?.rowId, active().card, said()]).toEqual([id(4), id(4), undefined]);
	});

	it("leave nothing selected when the card is deleted or its column folded", async () => {
		await open(BOARD, 40, GROUPED);
		await click(3);
		await other({ op: "rows.delete", rowIds: [id(3)] });
		expect([board().state.focus, said()]).toEqual([undefined, LEFT_BOARD]);
		await click(5);
		expect(said()).toBeUndefined();
		act(() => board().toggleList(board().list(board().state.focus!.key)!));
		await tick(1500);
		expect([board().state.focus, board().state.selected.size, said()]).toEqual([undefined, 0, LEFT_BOARD]);
	});

	it("are given up together when too many would have to be looked for", async () => {
		const { filter: _filter, ...all } = BOARD;
		await open(
			all,
			400,
			Array.from({ length: 400 }, (_, n) => set(n, "col_2", "opt_2_0")),
		);
		await click(3);
		const { key: list } = board().state.focus!;
		await act(async () => board().select({ rowId: id(180), key: list, index: 180 }, "range"));
		await tick(600);
		expect(board().state.selected.size).toBe(178);
		act(() => board().retry());
		await tick(1500);
		expect([board().state.focus, board().state.selected.size, said()]).toEqual([
			undefined,
			0,
			"178 cards are no longer selected: the board changed. Select again.",
		]);
	});

	it("drop a card that went from the selected ones, which others changed while they waited", async () => {
		await open(BOARD, 40, GROUPED);
		await click(3);
		await click(5, { ctrlKey: true });
		await click(6, { ctrlKey: true });
		await other(set(5, "col_1", 5000));
		act(() => board().apply());
		await tick(1500);
		expect([...board().state.selected.keys()]).toEqual([id(3), id(6)]);
		await other(set(6, "col_1", 5000));
		act(() => board().apply());
		await tick(1500);
		expect([board().state.focus?.rowId, [...board().state.selected.keys()]]).toEqual([id(3), [id(3)]]);
	});
});

it("lets presses through the note at an open cell, which lies on the cells above it", async () => {
	await open({});
	await press(4, 0);
	await key("F2");
	await other(set(4, "col_0", "South gate"));
	const note = q("[data-theirs]")!.closest("[data-slot=popover-content]")!;
	expect(note.className).toContain("pointer-events-none");
	// The box around it covers the same cells.
	expect(note.hasAttribute("data-press-through")).toBe(true);
	expect(note.parentElement!.className).toContain("has-data-press-through:pointer-events-none");
});

describe("Home and End in an open cell", () => {
	it("move the caret in its text on a Mac, with Shift the selection, and never the rows", async () => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		await open({});
		await press(4, 0);
		await key("F2");
		await type("one\ntwo three\nfour");
		const caretIs = () => [field().selectionStart, field().selectionEnd];
		field().setSelectionRange(6, 6);
		/** True when the browser is kept from doing its own, which scrolls the rows. */
		const taken = (init: KeyboardEventInit) => !fireEvent.keyDown(field(), init);
		expect([taken({ key: "End" }), caretIs()]).toEqual([true, [13, 13]]);
		expect([taken({ key: "Home" }), caretIs()]).toEqual([true, [4, 4]]);
		expect([taken({ key: "End", shiftKey: true }), caretIs()]).toEqual([true, [4, 13]]);
		field().setSelectionRange(0, 0);
		expect([taken({ key: "Home" }), caretIs()]).toEqual([true, [0, 0]]);
		expect([caret(), grid().state.selection.focus.col, grid().state.editing?.rowId]).toEqual([id(4), 0, id(4)]);
	});
});

describe("a column that somebody else converts", () => {
	const convert = async (rowId = id(2), to: ColumnTarget = { type: "number", options: {} }) => {
		const beside = source.memory.addClient().client.open("doc_table");
		await tick(600);
		const preview = await act(async () => {
			const asked = beside.table!.previewColumnChange("col_0", to);
			await vi.advanceTimersByTimeAsync(100);
			return asked;
		});
		act(() => void beside.table!.edit([{ op: "column.convert", columnId: "col_0", to, token: preview.token }]));
		await tick(1500);
		expect(source.table.schema.get()!.columns[0]!.type).toBe(to.type);
		const value = grid().query.rows.get().byId(rowId)?.cells.col_0;
		beside.close();
		return value;
	};

	it("has text for the values of every type before the conversion", () => {
		const values = ["12\nx", 7, true, { start: "2026-01-02" }, { url: "https://example.com" }, ["opt_1"]];
		for (const type of ["text", "number", "select", "multi_select", "date", "checkbox", "link", "file"])
			for (const value of values)
				expect(typeof shownText({ type, options: { options: [] } } as never, value as never), `${type} ${JSON.stringify(value)}`).toBe(
					"string",
				);
		expect([
			shownText({ type: "number", options: {} } as never, "East gate"),
			shownText({ type: "text", options: {} } as never, 7),
		]).toEqual(["East gate", "7"]);
	});

	it.each(["number", "multi_select", "date"] as const)(
		"to %s, keeps the table standing with a proposal for one of its cells",
		async (type) => {
			const anchor = cellAnchor(id(2), "col_0", { label: "Task 2 · Task", quote: "Better" });
			const part = {
				key: "cell",
				kind: "replaced",
				label: "Task 2 · Task",
				anchor,
				before: { text: "Task 2" },
				after: { text: "Better" },
			} as const;
			await open(
				{},
				40,
				[],
				[
					{
						id: "p_1",
						anchor,
						part,
						proposed: "replaced",
						active: false,
						author: { kind: "agent", agent: { sessionId: "s", name: "Atlas" } },
					},
				],
			);
			expect(rowKey(2)!.querySelector("[data-proposed-cell]")).not.toBeNull();
			await convert(id(2), { type, options: type === "multi_select" ? { options: [] } : {} } as ColumnTarget);
			expect(q("[role=grid]")).not.toBeNull();
			expect(rowKey(2)).not.toBeNull();
		},
	);

	it.each([false, true])("keeps the table standing while one of its cells is selected, after an own edit in it: %s", async (edited) => {
		await open({});
		await press(2, 0);
		// The shell hears of a selection only once the owner used the view.
		await key("Shift");
		expect(tableStore(source.session).getState().chosen).toBe(true);
		if (edited) {
			await type("12");
			await act(async () => void grid().leave());
			await tick(600);
		}
		const value = await convert();
		expect(q("[role=grid]")).not.toBeNull();
		expect(caret()).toBe(id(2));
		expect(value ?? null).toBe(edited ? 12 : null);
		expect(rowKey(2)!.querySelector("[aria-colindex='2'] .tnum")?.textContent).toBe(edited ? "12" : undefined);
	});
});
