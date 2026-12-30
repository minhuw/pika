import type { CellValue, SelectOption, TableRow, ViewSettings } from "@pika/documents/table";
import { act, cleanup, fireEvent, type RenderResult, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GridController } from "../src/documents/modes/table/controller";
import { Grid, type GridProps } from "../src/documents/modes/table/Grid";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
let grid: GridController;
let open_ = false;
let drawn: RenderResult;
const notify = vi.fn();
const ready = (next: GridController | undefined) => {
	open_ = next !== undefined;
	if (next) grid = next;
};

beforeEach(() => {
	vi.useFakeTimers();
	// jsdom has no layout and so none of this.
	Element.prototype.scrollIntoView = () => {};
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 10 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
});
afterEach(() => {
	cleanup();
	source.close();
	vi.useRealTimers();
});

async function open(options: { rows?: number; delayMs?: number } = {}, view: Partial<ViewSettings> = {}) {
	source = await openTestTable({ ...options, view }, () => vi.advanceTimersByTimeAsync(0));
	source.memory.setDelay(options.delayMs ?? 0);
	drawn = render(table());
	await tick(3 * (options.delayMs ?? 0));
	field().focus();
}
/** What the grid shows, also before the server knows it; without a grid, what the other window sees. */
const cell = (rowId: string, columnId: string): CellValue => {
	const shown = open_ ? grid.query.rows.get().byId(rowId) : undefined;
	return shown ? (shown.cells[columnId] ?? null) : source.seen(rowId, columnId);
};
const table = (more: Partial<GridProps> = {}) => (
	<Grid
		table={source.table}
		holder={source.session.holder}
		documentId={source.session.id}
		viewId={VIEW}
		label="Tasks"
		onReady={ready}
		notify={notify}
		{...more}
	/>
);
const rowAt = (index: number): TableRow | undefined => grid.rowAt(index);
const options = (col: number) => (source.table.schema.get()!.columns[col]!.options as { options: SelectOption[] }).options;
const field = () => document.querySelector("textarea")!;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const key = (name: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(field(), { key: name, ...init });
const type = (text: string) => {
	field().value = text;
	fireEvent.input(field());
};
const focus = () => grid.state.selection.focus;
const goTo = (row: number, col = 0) => act(() => grid.press("cells", { row, col }, false));
const caretRow = () => rowAt(focus().row)?.id;
const compose = (text: string) => {
	fireEvent.compositionStart(field());
	field().value = text;
	fireEvent.input(field(), { isComposing: true });
};
const endComposition = (text: string) => {
	field().value = text;
	fireEvent.compositionEnd(field(), { data: text });
};

describe("table grid", () => {
	it("draws only what is visible and tells the whole size", async () => {
		await open({ rows: 20_000 });
		const element = screen.getByRole("grid", { name: "Tasks" });
		expect(element.getAttribute("aria-rowcount")).toBe("20001");
		expect(element.getAttribute("aria-colcount")).toBe("8");
		expect(document.querySelectorAll("[data-row]").length).toBeLessThan(30);
		expect(document.getElementById(field().getAttribute("aria-activedescendant")!)?.getAttribute("role")).toBe("gridcell");
	});

	it("says that it loads, and shows placeholders for rows that come later", async () => {
		source = await openTestTable({ rows: 2000 }, () => vi.advanceTimersByTimeAsync(0));
		source.memory.setDelay(100);
		drawn = render(table());
		expect(screen.getByText("Loading the rows…")).toBeTruthy();
		await tick(200);
		expect(document.querySelectorAll("[data-placeholder]").length).toBe(0);
		act(() => {
			screen.getByRole("grid").scrollTop = 1000 * ROW_HEIGHT;
			fireEvent.scroll(screen.getByRole("grid"));
		});
		expect(document.querySelectorAll("[data-placeholder]").length).toBeGreaterThan(0);
		await tick(200);
		expect(document.querySelectorAll("[data-placeholder]").length).toBe(0);
	});

	it("replaces a value by typing, and undoes it in one step", async () => {
		await open();
		const before = cell(id(0), "col_0");
		type("n");
		expect(field().dataset.cellField).toBe("open");
		type("new");
		key("Enter");
		expect(cell(id(0), "col_0")).toBe("new");
		expect(focus()).toEqual({ row: 1, col: 0 });
		expect(field().value).toBe("");
		key("z", { ctrlKey: true });
		await tick();
		expect(cell(id(0), "col_0")).toBe(before);
		key("z", { ctrlKey: true, shiftKey: true });
		await tick();
		expect(cell(id(0), "col_0")).toBe("new");
	});

	it("keeps the value on Escape and opens it with F2", async () => {
		await open();
		const before = cell(id(0), "col_0") as string;
		key("F2");
		expect(field().value).toBe(before);
		type("other");
		key("Escape");
		expect(cell(id(0), "col_0")).toBe(before);
		expect(field().dataset.cellField).toBe("idle");
	});

	it("keeps the editor open with the reason when a text does not fit", async () => {
		await open();
		goTo(0, 1);
		const before = cell(id(0), "col_1");
		type("twelve");
		key("Enter");
		expect(screen.getByRole("alert").textContent).toBe('"twelve" is not a number');
		expect(focus()).toEqual({ row: 0, col: 1 });
		expect(field().value).toBe("twelve");
		expect(cell(id(0), "col_1")).toBe(before);
	});

	it("chooses and creates options from the keyboard as one step", async () => {
		await open();
		goTo(0, 2);
		type("Later");
		key("Enter");
		const made = cell(id(0), "col_2");
		expect(options(2).find((option) => option.id === made)?.name).toBe("Later");
		act(() => void source.table.undo());
		await tick();
		expect(options(2).some((option) => option.name === "Later")).toBe(false);
		expect(cell(id(0), "col_2")).not.toBe(made);
	});

	it("does not choose an option when the cell is left by a click", async () => {
		await open();
		goTo(0, 2);
		const before = cell(id(0), "col_2");
		type("Later");
		goTo(3, 0);
		expect(cell(id(0), "col_2")).toBe(before);
		expect(focus()).toEqual({ row: 3, col: 0 });
	});

	it("toggles with Space, clears with Delete, fills with Cmd+D", async () => {
		await open();
		goTo(0, 5);
		const before = cell(id(0), "col_5");
		key(" ");
		expect(cell(id(0), "col_5")).toBe(!before);
		goTo(0, 0);
		key("ArrowDown", { shiftKey: true });
		key("ArrowDown", { shiftKey: true });
		key("d", { ctrlKey: true });
		await tick();
		expect([cell(id(1), "col_0"), cell(id(2), "col_0")]).toEqual([cell(id(0), "col_0"), cell(id(0), "col_0")]);
		key("Delete");
		expect([0, 1, 2].map((n) => cell(id(n), "col_0"))).toEqual([null, null, null]);
	});

	it("clears a selection far beyond the loaded rows by range, as one step", async () => {
		await open({ rows: 20_000, delayMs: 20 });
		await tick(20);
		const { reads } = source.memory.table("doc_table");
		const last = () => reads.row({ row: id(19_998) }).row.cells.Estimate ?? null;
		const before = last();
		expect(before).not.toBeNull();
		act(() => void grid.press("columns", { row: 0, col: 1 }, false));
		key("Delete");
		expect(screen.getByRole("status").textContent).toContain("Clearing 20,000 rows…");
		key("Delete");
		expect(screen.getByRole("status").textContent).toContain("Wait until this is done");
		await tick(40);
		expect(screen.getByRole("status").textContent).not.toContain("Clearing");
		expect(last()).toBeNull();
		act(() => void source.table.undo());
		await tick(40);
		expect(last()).toBe(before);
	});

	it("pastes as one step, reports what did not fit, and adds rows past the end", async () => {
		await open({ rows: 3 });
		goTo(2, 0);
		const before = cell(id(2), "col_1");
		fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "one\t5\ntwo\tmany" } });
		await tick();
		expect(cell(id(2), "col_0")).toBe("one");
		expect(cell(id(2), "col_1")).toBe(5);
		expect(grid.query.state.get().total).toBe(4);
		expect(rowAt(3)!.cells.col_0).toBe("two");
		expect(screen.getByRole("status").textContent).toContain('1 cell was not pasted: "many" is not a number.');
		key("z", { ctrlKey: true });
		await tick();
		expect(grid.query.state.get().total).toBe(3);
		expect(cell(id(2), "col_1")).toBe(before);
	});

	it("takes a refused edit back and says why", async () => {
		await open();
		const before = cell(id(0), "col_0");
		source.refuseNext("Only the owner can change this cell.");
		type("mine");
		key("Enter");
		expect(cell(id(0), "col_0")).toBe("mine");
		await tick();
		expect(cell(id(0), "col_0")).toBe(before);
		expect(screen.getByRole("status").textContent).toContain("Only the owner can change this cell");
		expect(screen.getByRole("status").textContent).toContain("“mine” in Task was not saved");
		fireEvent.click(screen.getByRole("button", { name: "Discard" }));
	});

	it("keeps what was typed into a row that was deleted before the edit arrived", async () => {
		await open();
		goTo(3, 0);
		type("precious");
		source.memory.pause();
		key("Enter");
		source.memory.table("doc_table").edit({ changeId: "chg_theirs", ops: [{ op: "rows.delete", rowIds: [id(3)] }] });
		source.memory.resume();
		await tick();
		const status = screen.getByRole("status");
		expect(status.textContent).toContain("“precious” in Task was not saved");
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		fireEvent.click(screen.getByRole("button", { name: "Copy text" }));
		await tick();
		expect(writeText).toHaveBeenCalledWith("precious");
		vi.unstubAllGlobals();
		expect(screen.queryByRole("button", { name: "Copy text" })).toBeNull();
	});

	it("says that a paste over a row somebody just deleted wrote nothing", async () => {
		await open();
		goTo(2, 0);
		source.memory.pause();
		fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "a\nb" } });
		await tick();
		source.memory.table("doc_table").edit({ changeId: "chg_theirs", ops: [{ op: "rows.delete", rowIds: [id(3)] }] });
		source.memory.resume();
		await tick();
		expect(cell(id(2), "col_0")).toBe("Task 2");
		expect(screen.getByRole("status").textContent).toContain("Nothing was pasted");
		expect(screen.getByRole("status").textContent).not.toContain("clipboard");
		expect(source.table.refusedEdits!.get()).toMatchObject([{ paste: { text: "a\nb", rows: 2, columns: 1, column: "Task" } }]);
	});

	it("keeps a refused paste of one value over rows that are not loaded", async () => {
		for (const rows of [5_000, 20_000]) {
			await open({ rows });
			const { reads } = source.memory.table("doc_table");
			const last = () => reads.row({ row: id(rows - 1) }).row.cells.Task ?? null;
			const before = last();
			act(() => void grid.press("columns", { row: 0, col: 0 }, false));
			source.refuseNext("Not now.");
			fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "one" } });
			await tick(100);
			expect(screen.getByRole("status").textContent).toContain("Nothing was pasted: Not now.");
			expect(source.table.refusedEdits!.get()).toMatchObject([
				{ message: "Not now.", paste: { text: "one", rows: 1, columns: 1, column: "Task", over: rows } },
			]);
			expect(last()).toBe(before);
			fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "one" } });
			await tick(100);
			expect([last(), source.table.refusedEdits!.get().length]).toEqual(["one", 1]);
			cleanup();
			source.close();
		}
	});
});

describe("input methods", () => {
	it("starts on a cell that is only selected and commits only what was composed", async () => {
		await open();
		compose("ni");
		expect(field().dataset.cellField).toBe("open");
		key("Process", { isComposing: true, keyCode: 229 });
		key("Enter", { isComposing: true, keyCode: 229 });
		expect(focus()).toEqual({ row: 0, col: 0 });
		expect(cell(id(0), "col_0")).not.toBe("ni");
		endComposition("你好");
		// Safari: the Enter that ended the composition comes after its end, with nothing but its code.
		key("Enter", { keyCode: 229 });
		expect(field().dataset.cellField).toBe("open");
		key("Enter");
		expect(cell(id(0), "col_0")).toBe("你好");
		expect(focus()).toEqual({ row: 1, col: 0 });
	});

	it("sends no unfinished letters, however long the pause, and undoes the cell in one step", async () => {
		await open();
		const before = cell(id(0), "col_0");
		const edit = vi.spyOn(source.table, "edit");
		for (const text of ["z", "zh", "zhong"]) {
			compose(text);
			await tick(900);
		}
		key("Enter", { isComposing: true, keyCode: 229 });
		key("z", { ctrlKey: true, isComposing: true, keyCode: 229 });
		endComposition("中文");
		await tick(900);
		expect(edit).not.toHaveBeenCalled();
		expect(source.table.canUndo.get()).toBe(false);
		key("Enter");
		expect(edit.mock.calls.map(([ops]) => ops)).toEqual([[{ op: "cells.set", rows: [{ rowId: id(0), cells: { col_0: "中文" } }] }]]);
		key("z", { ctrlKey: true });
		await tick();
		expect(cell(id(0), "col_0")).toBe(before);
		expect(source.table.canUndo.get()).toBe(false);
	});

	it("leaves nothing after a cancelled composition or Escape", async () => {
		await open();
		const edit = vi.spyOn(source.table, "edit");
		compose("zhong");
		await tick(900);
		endComposition("");
		goTo(1, 0);
		compose("wen");
		await tick(900);
		endComposition("文");
		key("Escape");
		goTo(2, 0);
		expect(edit).not.toHaveBeenCalled();
		expect(field().value).toBe("");
		expect(source.table.canUndo.get()).toBe(false);
	});

	const wayOut: [string, () => void][] = [
		["the grid is unmounted", () => drawn.unmount()],
		[
			"another view is opened",
			() => {
				const [all] = source.table.schema.get()!.views;
				act(() => void source.table.edit([{ op: "view.add", view: { ...all!, id: "viw_other", name: "Other" } }]));
				drawn.rerender(table({ viewId: "viw_other" }));
			},
		],
		["the focus is lost before the composition ends", () => act(() => field().blur())],
		["the page is hidden", () => act(() => void window.dispatchEvent(new Event("pagehide")))],
	];
	it.each(wayOut)("keeps what is on screen when %s", async (_, leave) => {
		await open();
		const before = cell(id(0), "col_0");
		const edit = vi.spyOn(source.table, "edit");
		compose("zhong");
		await tick(900);
		leave();
		await tick(900);
		expect(edit.mock.calls.flatMap(([ops]) => ops).filter((op) => op.op === "cells.set")).toHaveLength(1);
		expect(cell(id(0), "col_0")).toBe("zhong");
		act(() => void source.table.undo());
		await tick();
		expect(cell(id(0), "col_0")).toBe(before);
	});

	it("does not open the cell again when the end of the composition comes after the blur", async () => {
		await open();
		compose("zhong");
		act(() => field().blur());
		endComposition("zhong");
		expect(grid.state.editing).toBeNull();
		expect(field().value).toBe("");
		expect(cell(id(0), "col_0")).toBe("zhong");
	});

	it("takes a click on an option during a composition", async () => {
		await open();
		goTo(0, 2);
		compose("done");
		fireEvent.click(screen.getByRole("option", { name: "Done" }));
		expect(cell(id(0), "col_2")).toBe("opt_2_4");
		expect(grid.state.composing).toBe(false);
	});

	it("takes the Enter of an input method that reports every key as 229", async () => {
		await open();
		type("ok");
		key("Enter", { keyCode: 229 });
		act(() => void field().dispatchEvent(new InputEvent("beforeinput", { inputType: "insertLineBreak", bubbles: true, cancelable: true })));
		expect(cell(id(0), "col_0")).toBe("ok");
	});

	it("leaves the cell as it was when a composition is given up", async () => {
		await open();
		const before = cell(id(0), "col_0");
		compose("ni");
		endComposition("");
		expect(field().dataset.cellField).toBe("idle");
		key("Enter");
		key("Escape");
		expect(cell(id(0), "col_0")).toBe(before);
	});

	it("filters options by a composed text", async () => {
		await open();
		goTo(0, 2);
		compose("jin");
		endComposition("进行");
		key("Enter");
		expect(cell(id(0), "col_2")).toBe("opt_2_2");
	});

	it("takes no text into a checkbox", async () => {
		await open();
		goTo(0, 5);
		const before = cell(id(0), "col_5");
		compose("ni");
		endComposition("你");
		expect(field().value).toBe("");
		expect(grid.state.editing).toBeNull();
		expect(cell(id(0), "col_5")).toBe(before);
	});

	it("survives a new revision during a composition: same field, same text, same row", async () => {
		await open({}, { sorts: [{ columnId: "col_1", direction: "asc" }] });
		goTo(4, 0);
		const row = caretRow()!;
		const element = field();
		compose("zhong");
		act(() => source.other([{ op: "cells.set", rows: [{ rowId: rowAt(0)!.id, cells: { col_1: 999_999 } }] }]));
		await tick(500);
		expect(focus().row).toBe(4);
		source.loseOrder();
		// The next message of this window finds out.
		act(() => grid.query.setWindow(0, 90));
		await tick();
		expect(field()).toBe(element);
		expect(document.activeElement).toBe(element);
		expect(element.value).toBe("zhong");
		expect(focus().row).toBe(3);
		expect(caretRow()).toBe(row);
		endComposition("中文");
		key("Enter");
		expect(cell(row, "col_0")).toBe("中文");
	});

	it.each(["sleeps", "loses the order"])(
		"writes a composition into the row it was begun in when another comes in above and the server %s",
		async (what) => {
			await open();
			goTo(4, 0);
			const row = caretRow()!;
			const element = field();
			compose("zhong");
			const insert = (rowId: string) => act(() => source.other([{ op: "rows.insert", rows: [{ rowId, cells: {} }], place: "start" }]));
			insert("row_before");
			await tick(600);
			if (what === "sleeps") source.forget();
			else source.loseOrder();
			insert("row_after");
			await tick(1500);
			expect([field() === element, document.activeElement === element, element.value, caretRow()]).toEqual([true, true, "zhong", row]);
			expect(focus().row).toBe(what === "sleeps" ? 4 : 6);
			endComposition("中文");
			key("Enter");
			await tick(1500);
			expect([
				source.stored(row, "col_0"),
				source.stored(id(3), "col_0"),
				source.stored(id(5), "col_0"),
				source.stored("row_before", "col_0"),
				source.stored("row_after", "col_0"),
			]).toEqual(["中文", "Task 3", "Task 5", null, null]);
		},
	);

	it("keeps the text when the row under a composition is gone", async () => {
		await open();
		goTo(4, 0);
		compose("zhong");
		act(() => source.other([{ op: "rows.delete", rowIds: [id(4)] }]));
		await tick(500);
		source.forget();
		// The next message of this window finds out.
		act(() => grid.query.setWindow(0, 90));
		await tick();
		expect(field().value).toBe("zhong");
		endComposition("中文");
		key("Enter");
		expect(screen.getByRole("alert").textContent).toContain("This row was deleted");
		expect(field().value).toBe("中文");
		expect(cell(caretRow()!, "col_0")).not.toBe("中文");
		key("Escape");
		expect(grid.state.editing).toBeNull();
	});
});

describe("a range whose rows moved while the server had forgotten them", () => {
	it("is refused once in words, and nothing is changed", async () => {
		await open({ rows: 2000 });
		act(() => grid.press("columns", { row: 0, col: 1 }, false));
		const before = cell(id(0), "col_1");
		source.other([{ op: "rows.insert", rows: [{ rowId: "row_new1", cells: { col_1: 7 } }], place: "start" }]);
		await tick(600);
		source.loseOrder();
		key("Backspace");
		await tick(1000);
		expect(grid.state.notice).toMatch(/^Nothing was changed: the rows moved/);
		expect([source.stored(id(0), "col_1"), source.stored("row_new1", "col_1")]).toEqual([before, 7]);
	});

	it("is written into exactly the selected rows when the order comes back after a sleep", async () => {
		await open({ rows: 2000 });
		act(() => grid.press("columns", { row: 0, col: 1 }, false));
		source.other([{ op: "rows.insert", rows: [{ rowId: "row_new1", cells: { col_1: 7 } }], place: "start" }]);
		await tick(600);
		source.forget();
		key("Backspace");
		await tick(1000);
		expect(grid.state.notice).toBeNull();
		expect([id(0), id(1000), id(1999), "row_new1"].map((rowId) => source.stored(rowId, "col_1"))).toEqual([null, null, null, 7]);
	});
});

describe("folding a group", () => {
	it("leaves its line where it is, and brings its rows below it", async () => {
		await open({ rows: 2000 }, { group: { columnId: "col_2" } });
		const first = () => document.querySelector<HTMLElement>("[data-group]")!;
		const { group: key } = first().dataset;
		const toggle = async () => {
			fireEvent.click(first().querySelector("button")!);
			await tick(1000);
		};
		await toggle();
		expect(first().querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
		await toggle();
		expect(screen.getByRole("grid").scrollTop).toBe(0);
		expect(first().dataset.group).toBe(key);
		expect(first().querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
	});
});

describe("rows that others change", () => {
	const top = () => screen.getByRole("grid").scrollTop;

	it("come in by themselves while the first visible row stays where it is", async () => {
		await open();
		act(() => {
			screen.getByRole("grid").scrollTop = 50 * ROW_HEIGHT + 7;
			fireEvent.scroll(screen.getByRole("grid"));
		});
		act(() =>
			source.other([
				{
					op: "rows.insert",
					rows: [
						{ rowId: "row_x1", cells: {} },
						{ rowId: "row_x2", cells: {} },
					],
					place: { after: id(3), before: null },
				},
			]),
		);
		await tick(500);
		await tick(500);
		expect(top()).toBe(52 * ROW_HEIGHT + 7);
		expect(rowAt(52)!.id).toBe(id(50));
		// The first visible row itself goes: the next one takes over.
		act(() => source.other([{ op: "rows.delete", rowIds: [id(50), id(51), "row_x1"] }]));
		await tick(500);
		await tick(500);
		expect(rowAt(51)!.id).toBe(id(52));
		// r52 was drawn at 54, two rows below the top; it is now at 51 and stays at the same place on screen.
		expect(top()).toBe(49 * ROW_HEIGHT + 7);
	});

	it("wait during a composition, are counted, and are applied after it", async () => {
		await open();
		goTo(5, 0);
		compose("ni");
		act(() =>
			source.other([
				{
					op: "rows.insert",
					rows: [
						{ rowId: "row_x1", cells: {} },
						{ rowId: "row_x2", cells: {} },
						{ rowId: "row_x3", cells: {} },
					],
					place: "start",
				},
			]),
		);
		await tick(500);
		await tick(2000);
		expect(grid.query.state.get().total).toBe(200);
		expect(screen.getByText("3 changes waiting")).toBeTruthy();
		endComposition("你");
		await tick(2000);
		expect(grid.query.state.get().total).toBe(200);
		key("Enter");
		await tick(0);
		expect(grid.query.state.get().total).toBe(203);
		expect(cell(id(5), "col_0")).toBe("你");
		expect(caretRow()).toBe(id(6));
		expect(screen.queryByText(/waiting/)).toBeNull();
	});

	it("come with one click also while they are held", async () => {
		await open();
		goTo(5, 0);
		type("draft");
		act(() => source.other([{ op: "rows.delete", rowIds: [id(1)] }]));
		await tick(500);
		expect(document.querySelector(`[data-row="${id(1)}"]`)?.getAttribute("aria-disabled")).toBe("true");
		fireEvent.click(screen.getByText("1 change waiting"));
		await tick();
		expect(grid.query.state.get().total).toBe(199);
		expect(field().value).toBe("draft");
		expect(caretRow()).toBe(id(5));
	});

	it("show new values at once, also while the order is held", async () => {
		await open();
		goTo(5, 0);
		type("draft");
		act(() => source.other([{ op: "cells.set", rows: [{ rowId: id(2), cells: { col_0: "live" } }] }]));
		await tick(500);
		expect(screen.getByText("live")).toBeTruthy();
	});
});

describe("own rows", () => {
	it("stay in place after an edit until the caret leaves the row", async () => {
		await open({}, { sorts: [{ columnId: "col_1", direction: "asc" }] });
		goTo(2, 1);
		const row = caretRow()!;
		type("999999");
		key("Tab");
		await tick(1000);
		expect(caretRow()).toBe(row);
		expect(focus()).toEqual({ row: 2, col: 2 });
		expect(document.querySelector(`[data-row="${row}"]`)?.hasAttribute("data-moved")).toBe(true);
		key("ArrowDown");
		await tick(0);
		expect(rowAt(2)!.id).not.toBe(row);
		expect(focus().row).toBe(2);
	});

	it("take the caret when they are new, and give it back when they are refused", async () => {
		await open();
		goTo(2, 0);
		source.refuseNext("The table is full.");
		fireEvent.click(screen.getByRole("button", { name: "New row" }));
		expect(focus()).toEqual({ row: 3, col: 0 });
		expect(caretRow()).not.toBe(id(3));
		type("text");
		await tick();
		expect(grid.query.state.get().total).toBe(200);
		expect(field().value).toBe("text");
		key("Enter");
		expect(screen.getByRole("alert").textContent).toContain("This row was deleted");
		key("Escape");
		expect(caretRow()).toBe(id(3));
		expect(cell(id(3), "col_0")).not.toBe("text");
	});

	it("take the keyboard with the caret, wherever it was", async () => {
		await open();
		goTo(2, 0);
		field().blur();
		fireEvent.click(screen.getByRole("button", { name: "New row" }));
		expect(document.activeElement).toBe(field());
		expect(focus()).toEqual({ row: 3, col: 0 });
	});

	it("are deleted at once and come back in one step", async () => {
		await open();
		act(() => void grid.press("rows", { row: 1, col: 0 }, false));
		act(() => void grid.press("rows", { row: 3, col: 0 }, true));
		await act(() => grid.deleteRows());
		expect(grid.query.state.get().total).toBe(197);
		expect(rowAt(1)!.id).toBe(id(4));
		key("z", { ctrlKey: true });
		await tick();
		expect([1, 2, 3].map((n) => rowAt(n)!.id)).toEqual([id(1), id(2), id(3)]);
	});

	it("are not undone over somebody else's change", async () => {
		await open();
		type("mine");
		key("Enter");
		act(() => source.other([{ op: "cells.set", rows: [{ rowId: id(0), cells: { col_0: "theirs" } }] }]));
		await tick(500);
		key("z", { ctrlKey: true });
		await tick(10);
		expect(cell(id(0), "col_0")).toBe("theirs");
		expect(screen.getByRole("status").textContent).toContain("Task is now “theirs”");
	});
});
