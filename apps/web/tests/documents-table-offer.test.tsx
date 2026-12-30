/** Multi-cell undo messages and reopening an unsaved text with "Correct it". */
import type { CellValue, TableOp, TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	source?.close();
	notify.mockClear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const ROW = id(4);
const BOARD_VIEW = "viw_board";
const set = (columnId: string, value: CellValue, rowId = ROW): TableOp[] => [
	{ op: "cells.set", rows: [{ rowId, cells: { [columnId]: value } }] },
];
const BOARD = { type: "board", group: { columnId: "col_2", showEmptyGroups: true } } as Partial<TableView>;
async function open({
	view = {},
	before = set("col_0", "East gate"),
	rows = 40,
}: {
	view?: Partial<TableView>;
	before?: TableOp[];
	rows?: number;
} = {}) {
	source = await openTestTable({ rows, view }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "view.add", view: { id: BOARD_VIEW, name: "Board", columns: [], ...BOARD } as TableView }, ...before]);
	await tick(600);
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
const write = (cells: Record<string, string | null>, name = "Atlas", rowId = ROW) => {
	const agent = source.memory.tableAgent({ sessionId: `s-${name}`, name });
	const now = agent.row("doc_table", { row: rowId }).row.cells;
	const expected = Object.fromEntries(Object.keys(cells).map((key) => [key, now[key] ?? null]));
	const answer = agent.editRows("doc_table", [{ update: rowId, cells, expected }]);
	if (!answer.ok) throw new Error(JSON.stringify(answer));
};
const agent = async (...input: Parameters<typeof write>) => {
	act(() => write(...input));
	await tick(600);
};
const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const key = async (name: string, init: KeyboardEventInit = {}) => {
	await act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
	await tick(600);
};
const type = (text: string, element = field()) =>
	act(async () => {
		element.value = text;
		fireEvent.input(element);
	});
const goTo = (col: number, row = 4) =>
	act(async () => {
		field().focus();
		grid().press("cells", { row, col }, false);
	});
const atCell = () => q("[data-theirs]")?.textContent;
const seen = (columnId = "col_0", rowId = ROW) => source.seen(rowId, columnId);
const showView = async (viewId: string) => {
	act(() => tableStore(source.session).setState({ viewId }));
	await tick(600);
};

describe("undo of a change to several cells", () => {
	const clear = async () => {
		await act(async () => {
			field().focus();
			grid().press("cells", { row: 2, col: 0 }, false);
			grid().press("cells", { row: 5, col: 0 }, true);
		});
		await key("Backspace");
		expect([2, 3, 4, 5].map((n) => seen("col_0", id(n)))).toEqual([null, null, null, null]);
	};
	it("leaves out the cells that were changed since, and says how many", async () => {
		await open();
		await clear();
		await agent({ Task: "Newer 3" }, "Atlas", id(3));
		await agent({ Task: "Newer 4" }, "Atlas", id(4));
		await key("z", { ctrlKey: true });
		expect([2, 3, 4, 5].map((n) => seen("col_0", id(n)))).toEqual(["Task 2", "Newer 3", "Newer 4", "Task 5"]);
		const { notice } = grid().state;
		expect(notice).toMatch(/^Undone, except for 2 cells\. The first: This cell was changed since\. Task is now “Newer [34]”\.$/);
		await key("z", { ctrlKey: true, shiftKey: true });
		expect([2, 3, 4, 5].map((n) => seen("col_0", id(n)))).toEqual([null, "Newer 3", "Newer 4", null]);
	});

	it("says it for one cell, for all of them, and also when the view was left before the answer", async () => {
		await open();
		await clear();
		await agent({ Task: "Newer 3" }, "Atlas", id(3));
		source.memory.pause();
		await act(async () => void fireEvent.keyDown(field(), { key: "z", ctrlKey: true }));
		await showView(BOARD_VIEW);
		act(() => source.memory.resume());
		await tick(2000);
		expect(notify).toHaveBeenCalledWith("Undone, except for 1 cell. This cell was changed since. Task is now “Newer 3”.", "error");
		await showView(VIEW);
		await goTo(0);
		await type("Mine");
		await key("Enter");
		await agent({ Task: "Newer 4" });
		await goTo(0);
		await key("z", { ctrlKey: true });
		expect(seen()).toBe("Newer 4");
		expect(grid().state.notice).toBe("Not undone: 1 cell. This cell was changed since. Task is now “Newer 4”.");
	});
});

describe("a text that was not saved, opened again with “Correct it”", () => {
	const correct = () => act(async () => void fireEvent.click(screen.getByRole("button", { name: "Correct it" })));
	it.each([
		["an agent", () => write({ Estimate: 7 as never }), "Atlas changed this to 7", 7],
		["the owner elsewhere", () => source.other(set("col_1", 8)), "Somebody changed this to 8", 8],
	])("names the value that %s wrote since, and Undo brings it back after Return", async (_name, edit, before, value) => {
		await open();
		await goTo(1);
		await type("many");
		await showView(BOARD_VIEW);
		act(() => edit());
		await tick(600);
		await showView(VIEW);
		await correct();
		await tick(600);
		expect(field().value).toBe("many");
		expect(atCell()).toBe(before);
		await type("31");
		await key("Enter");
		expect(seen("col_1")).toBe(31);
		await key("z", { ctrlKey: true });
		expect(seen("col_1")).toBe(value);
	});

	it("names nothing when nobody wrote", async () => {
		await open();
		await goTo(1);
		await type("many");
		await showView(BOARD_VIEW);
		await showView(VIEW);
		await correct();
		await tick(600);
		expect(atCell()).toBeUndefined();
		await type("31");
		await key("Enter");
		expect(seen("col_1")).toBe(31);
	});
});
