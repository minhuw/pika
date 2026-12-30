/** The mode around the grid on the production engine: what each control writes, and what it says before. */
import type { TableSchema, TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { closeRowPage, openRowPage } from "../src/documents/modes/table/page";
import { rowPageOf } from "../src/documents/modes/table/page/store";
import { Sidebar } from "../src/documents/modes/table/Sidebar";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
let props: ModeProps;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
	vi.useFakeTimers();
	notify.mockClear();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	source.close();
	vi.useRealTimers();
});

async function open(view: Partial<TableView> = {}, rows = 40, readOnly = false) {
	source = await openTestTable({ rows, view }, () => vi.advanceTimersByTimeAsync(0));
	props = {
		session: source.session,
		shell: {
			readOnly,
			notify,
			threads: [],
			changes: [],
			setSelection: () => {},
			layoutChanged: () => {},
			bind: () => () => {},
		} as unknown as ModeShell,
	};
	tableStore(source.session).setState({ viewId: VIEW });
	render(
		<>
			<Sidebar {...props} />
			<Canvas {...props} />
		</>,
	);
	await tick();
}
const schema = (): TableSchema => source.table.schema.get()!;
const view = (): TableView => schema().views.find((item) => item.id === VIEW)!;
const grid = () => tableStore(source.session).getState().grid!;
const shownRows = () => [...document.querySelectorAll<HTMLElement>("[data-row]")].map((row) => row.dataset.row);
const click = async (element: Element) => {
	fireEvent.click(element);
	await tick(200);
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const item = (name: string | RegExp) => screen.getByRole("menuitem", { name });
/** The shared choices are Base UI selects: they open with the keyboard and take a pointer on the option. */
const choose = async (label: string, option: string, among = 0) => {
	const trigger = screen.getAllByRole("combobox", { name: label })[among]!;
	fireEvent.click(trigger);
	await tick(300);
	const found = screen.getByRole("option", { name: option });
	fireEvent.pointerDown(found, { pointerType: "mouse" });
	fireEvent.pointerUp(found, { pointerType: "mouse" });
	fireEvent.click(found);
	await tick(300);
};
const commit = async (label: string, text: string) => {
	const field = screen.getByRole("textbox", { name: label });
	fireEvent.change(field, { target: { value: text } });
	fireEvent.keyDown(field, { key: "Enter" });
	await tick();
};
const columnMenu = async (name: string) => click(button(`Menu of ${name}`));

describe("views", () => {
	it("are created, renamed, moved, duplicated, and deleted after a question", async () => {
		await open();
		await click(button("New view"));
		const made = schema().views.at(-1)!;
		expect(screen.getByRole("tab", { name: made.name }).getAttribute("aria-selected")).toBe("true");
		await click(screen.getByRole("tab", { name: made.name }));
		await click(item("Rename"));
		const field = screen.getByRole("textbox", { name: "Name of the view" });
		fireEvent.change(field, { target: { value: "计划" } });
		fireEvent.keyDown(field, { key: "Enter", isComposing: true, keyCode: 229 });
		expect(schema().views.at(-1)!.name).toBe(made.name);
		fireEvent.keyDown(field, { key: "Enter" });
		await tick();
		expect(schema().views.at(-1)!.name).toBe("计划");
		await click(screen.getByRole("tab", { name: "计划" }));
		await click(item("Move left"));
		expect(schema().views.at(-2)!.id).toBe(made.id);
		await click(screen.getByRole("tab", { name: "计划" }));
		await click(item("Duplicate"));
		expect(schema().views.map((v) => v.name)).toContain("计划 copy");
		await click(screen.getByRole("tab", { name: "计划" }));
		await click(item("Delete…"));
		expect(schema().views.some((v) => v.id === made.id)).toBe(true);
		await click(button("Delete the view"));
		expect(schema().views.some((v) => v.id === made.id)).toBe(false);
		expect(document.querySelectorAll("[data-row]").length).toBeGreaterThan(0);
	});

	it("populates dataTransfer on dragStart so older Firefox can reorder view tabs", async () => {
		await open();
		const before = schema().views.map((v) => v.id);
		expect(before.length).toBeGreaterThanOrEqual(2);
		const tabs = screen.getAllByRole("tab");
		const setData = vi.fn();
		const dataTransfer = { setData, effectAllowed: "uninitialized" };
		fireEvent.dragStart(tabs[0]!, { dataTransfer });
		expect(setData).toHaveBeenCalledWith("text/plain", before[0]);
		expect(dataTransfer.effectAllowed).toBe("move");
		vi.spyOn(tabs[1]!, "getBoundingClientRect").mockReturnValue({ left: 100, width: 100 } as DOMRect);
		fireEvent.dragOver(tabs[1]!);
		fireEvent.drop(tabs[1]!, { clientX: 190 });
		await tick();
		expect(
			schema()
				.views.map((v) => v.id)
				.slice(0, 2),
		).toEqual([before[1], before[0]]);
	});

	it("change nothing in an old version", async () => {
		await open({}, 40, true);
		expect(screen.queryByRole("button", { name: "New view" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Filter" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Menu of/ })).toBeNull();
		expect(button("Quick filter")).toBeTruthy();
	});
});

describe("what a view shows", () => {
	it("filters with a stored condition, and says how many there are", async () => {
		await open();
		await click(button("Filter"));
		await click(button("Add condition"));
		await choose("Operator", "contains");
		await commit("Value", "Task 3");
		expect(view().filter).toEqual({ op: "and", filters: [{ columnId: "col_0", type: "text", op: "contains", value: "Task 3" }] });
		await tick(500);
		expect(shownRows()).toHaveLength(11);
		await click(button("Add group"));
		expect(view().filter).toMatchObject({ filters: [{}, { op: "or", filters: [{ columnId: "col_0" }] }] });
		expect(document.querySelector('[data-table-control="filter"]')!.textContent).toBe("Filter2");
	});

	it("stores a new text condition as contains, which hides nothing before it has a value, and finds rows when the view is opened again", async () => {
		await open();
		await click(button("Filter"));
		await click(button("Add condition"));
		await tick(500);
		expect(view().filter).toEqual({ op: "and", filters: [{ columnId: "col_0", type: "text", op: "contains" }] });
		const all = shownRows().length;
		expect(all).toBeGreaterThan(11);
		await commit("Value", "sk 3");
		await tick(500);
		const stored = { op: "and", filters: [{ columnId: "col_0", type: "text", op: "contains", value: "sk 3" }] };
		expect(view().filter).toEqual(stored);
		expect(shownRows()).toHaveLength(11);
		const other = source.memory.addClient().client.open(source.session.id);
		await tick(500);
		expect(other.table!.schema.get()!.views.find((item) => item.id === VIEW)!.filter).toEqual(stored);
		other.close();
		cleanup();
		render(<Canvas {...props} />);
		await tick(500);
		expect(shownRows()).toHaveLength(11);
		await click(button(/^Filter/));
		expect(screen.getByRole("combobox", { name: "Operator" }).textContent).toContain("contains");
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Value" }).value).toBe("sk 3");
	});

	it("finds rows with the first letters of a new quick filter", async () => {
		await open();
		await click(button("Quick filter"));
		await click(button("Add condition"));
		fireEvent.change(screen.getByRole("textbox", { name: "Value" }), { target: { value: "sk 3" } });
		await tick(900);
		expect(shownRows()).toHaveLength(11);
		await choose("Column", "Source");
		await click(button("Add group"));
		expect(tableStore(source.session).getState().quickFilter).toEqual({
			op: "and",
			filters: [
				{ columnId: "col_6", type: "link", op: "contains" },
				{ op: "or", filters: [{ columnId: "col_0", type: "text", op: "contains" }] },
			],
		});
	});

	it("does not store the quick filter or the search", async () => {
		await open();
		await click(button("Quick filter"));
		await click(button("Add condition"));
		await commit("Value", "Task 7");
		await tick(500);
		expect(shownRows()).toEqual([id(7)]);
		expect(view().filter).toBeUndefined();
		act(() => tableStore(source.session).setState({ quickFilter: undefined }));
		const search = screen.getByRole("searchbox", { name: "Search the rows" });
		fireEvent.compositionStart(search);
		fireEvent.change(search, { target: { value: "Task 12" } });
		await tick(900);
		expect(shownRows().length).toBeGreaterThan(1);
		fireEvent.compositionEnd(search);
		await tick(900);
		expect(shownRows()).toEqual([id(12)]);
	});

	it.each([
		["during the composition", { isComposing: true, keyCode: 229 }, false],
		["after its end, as in Safari", { isComposing: false, keyCode: 229 }, true],
	])("keeps the search, its rows, and the caret at an Escape of the input method %s", async (_, key, after) => {
		await open();
		const search = screen.getByRole<HTMLInputElement>("searchbox", { name: "Search the rows" });
		fireEvent.change(search, { target: { value: "Task 12" } });
		await tick(900);
		search.setSelectionRange(7, 7);
		fireEvent.compositionStart(search, { data: "" });
		fireEvent.change(search, { target: { value: "Task 12ceshi" } });
		// The browser empties the field unless the key is taken from it.
		if (!after) expect(fireEvent.keyDown(search, { key: "Escape", ...key })).toBe(false);
		fireEvent.change(search, { target: { value: "Task 12" } });
		fireEvent.compositionEnd(search, { data: "" });
		if (after) expect(fireEvent.keyDown(search, { key: "Escape", ...key })).toBe(false);
		await tick(900);
		expect([search.value, search.selectionStart, search.selectionEnd]).toEqual(["Task 12", 7, 7]);
		expect(shownRows()).toEqual([id(12)]);
		expect(fireEvent.keyDown(search, { key: "Escape", keyCode: 27 })).toBe(true);
	});

	it("sorts by several columns in the order given", async () => {
		await open();
		await click(button("Sort"));
		await click(button("Add sort"));
		await choose("Direction", "Descending");
		await click(button("Add sort"));
		expect(view().sorts).toEqual([
			{ columnId: "col_0", direction: "desc" },
			{ columnId: "col_1", direction: "asc" },
		]);
		await click(screen.getAllByRole("button", { name: "Move up" })[1]!);
		expect(view().sorts!.map((sort) => sort.columnId)).toEqual(["col_1", "col_0"]);
		await tick(500);
		expect(shownRows()[0]).toBe(id(0));
	});

	it("groups with a line per group, which folds", async () => {
		await open();
		await click(button("Group"));
		await choose("Group by", "Status");
		await tick(500);
		expect(view().group).toEqual({ columnId: "col_2" });
		const lines = document.querySelectorAll("[data-group]");
		expect(lines.length).toBeGreaterThan(0);
		const before = shownRows().length;
		await click(within(lines[0] as HTMLElement).getByRole("button", { expanded: true }));
		await tick(500);
		expect(view().group!.collapsed).toEqual([(lines[0] as HTMLElement).dataset.group]);
		expect(shownRows().length).toBeLessThan(before);
	});

	it("shows and hides columns from the panel Columns, but never the last one", async () => {
		await open();
		await click(button("Columns"));
		await click(screen.getByRole("switch", { name: "Show Estimate" }));
		expect(view().columns.find((column) => column.columnId === "col_1")).toMatchObject({ hidden: true });
		expect(screen.queryByRole("columnheader", { name: /Estimate/ })).toBeNull();
		expect(document.querySelector('[data-table-control="columns"]')!.textContent).toBe("Columns1 hidden");
		await click(screen.getByRole("switch", { name: "Show Estimate" }));
		expect(view().columns.find((column) => column.columnId === "col_1")).toMatchObject({ hidden: false });
		expect(screen.getByRole("columnheader", { name: /Estimate/ })).toBeTruthy();
		for (const { name } of schema().columns.slice(1)) await click(screen.getByRole("switch", { name: `Show ${name}` }));
		const last = screen.getByRole("switch", { name: "Show Task" });
		expect(last.getAttribute("aria-disabled") ?? last.getAttribute("disabled")).not.toBeNull();
		await click(last);
		expect(
			view()
				.columns.filter((column) => !column.hidden)
				.map((column) => column.columnId),
		).toEqual(["col_0"]);
	});

	it("adds up a column with what is chosen at the bottom", async () => {
		await open();
		await click(button("Summary of Estimate"));
		await click(screen.getByRole("menuitemcheckbox", { name: "Average" }));
		await tick(500);
		expect(view().columns.find((column) => column.columnId === "col_1")!.summaries).toEqual(["average"]);
		expect(document.querySelector("[data-summary]")!.textContent).toContain("Average195");
	});
});

describe("the columns in the sidebar", () => {
	const list = () => document.querySelector<HTMLElement>('ul[aria-label="Columns"]')!;
	const names = () => [...list().querySelectorAll("[data-go-to-column]")].map((element) => element.getAttribute("aria-label"));
	const HIDDEN: Partial<TableView> = {
		columns: ["col_0", "col_1", "col_2", "col_3", "col_4", "col_5", "col_6"].map((columnId) => ({
			columnId,
			hidden: ["col_1", "col_3"].includes(columnId),
		})),
	};
	const selected = () => {
		const { selection, columns } = grid().state;
		return [selection.kind, columns[selection.focus.col]!.id];
	};
	const field = () => document.querySelector("[data-cell-field]");

	it("are the shown ones, and lead to their headers", async () => {
		await open(HIDDEN);
		expect(names()).toEqual(["Task", "Status", "Due", "Done", "Source"].map((name) => `Go to column ${name}`));
		expect(list().previousElementSibling!.textContent).toBe("Columns5");
		expect(within(list()).queryByRole("switch")).toBeNull();
		await click(button("Go to column Due"));
		expect(selected()).toEqual(["columns", "col_4"]);
		expect(document.activeElement).toBe(field());
		expect(tableStore(source.session).getState().chosen).toBe(true);
	});

	it("open the panel at the first hidden one, which gives the focus back", async () => {
		await open(HIDDEN);
		const hidden = button("2 hidden columns. Show the list");
		act(() => hidden.focus());
		await click(hidden);
		expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Show Estimate" }));
		expect(tableStore(source.session).getState().asked).toBeUndefined();
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		await tick(300);
		expect(document.querySelector("[data-table-panel]")).toBeNull();
		expect(document.activeElement).toBe(hidden);
	});

	it("give the focus to the last name when nothing is hidden any more", async () => {
		await open(HIDDEN);
		act(() => button(/^2 hidden/).focus());
		await click(button(/^2 hidden/));
		await click(screen.getByRole("switch", { name: "Show Estimate" }));
		expect(button("1 hidden column. Show the list")).toBeTruthy();
		await click(screen.getByRole("switch", { name: "Show Tags" }));
		expect(document.querySelector("[data-hidden-columns]")).toBeNull();
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		await tick(300);
		expect(document.activeElement).toBe(button("Go to column Source"));
	});

	it("are plain text beside a board, whose hidden ones still open the panel", async () => {
		await open({ type: "board", group: { columnId: "col_2" }, columns: [{ columnId: "col_0" }, { columnId: "col_1" }] });
		expect(names()).toEqual([]);
		expect(list().textContent).toContain("Estimate");
		await click(button("5 hidden columns. Show the list"));
		expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Show Status" }));
	});

	it("lead to their headers in an old version, which only counts the hidden ones", async () => {
		await open(HIDDEN, 40, true);
		expect(list().textContent).toContain("2 hidden");
		expect(document.querySelector("[data-hidden-columns]")).toBeNull();
		await click(button("Go to column Status"));
		expect(selected()).toEqual(["columns", "col_2"]);
		expect(document.activeElement).toBe(field());
	});

	it("close a page that covers the grid, and leave one beside it", async () => {
		await open();
		act(() => openRowPage(source.session, id(3)));
		await tick(20);
		await click(button("Go to column Due"));
		expect(document.querySelector("[data-row-page]")).not.toBeNull();
		expect(selected()).toEqual(["columns", "col_4"]);
		act(() => rowPageOf(source.session).setState({ full: true }));
		await click(button("Go to column Status"));
		expect(document.querySelector("[data-row-page]")).toBeNull();
		expect(selected()).toEqual(["columns", "col_2"]);
		expect(document.activeElement).toBe(field());
		closeRowPage(source.session);
	});
});

describe("columns", () => {
	it("are inserted beside the one with the menu", async () => {
		await open();
		await columnMenu("Estimate");
		await click(item("Insert left"));
		const at = view().columns.findIndex((column) => column.columnId === "col_1");
		expect(schema().columns.find((column) => column.id === view().columns[at - 1]!.columnId)).toMatchObject({ name: "Text", type: "text" });
	});

	it("are renamed in a dialog that keeps the keyboard", async () => {
		await open();
		await columnMenu(schema().columns[1]!.name);
		// As the browser does it: the focus is in the menu, and leaves it when the dialog takes it.
		act(() => item("Rename…").focus());
		await click(item("Rename…"));
		const field = screen.getByRole("textbox", { name: "Name" });
		expect(document.activeElement).toBe(field);
		fireEvent.change(field, { target: { value: "状态" } });
		await click(button("Rename"));
		expect(schema().columns[1]!.name).toBe("状态");
	});

	it("change their type only after the preview has said what is lost", async () => {
		await open();
		source.other([{ op: "cells.set", rows: [{ rowId: id(3), cells: { col_0: "12" } }] }]);
		await tick(500);
		const convert = vi.spyOn(source.table, "edit");
		await columnMenu("Task");
		fireEvent.click(item("Change type"));
		await tick(300);
		await click(item("Number"));
		await tick();
		const counts = document.querySelector("[data-convert-counts]")!.textContent;
		expect(counts).toContain("Keep their value: 1 cell.");
		expect(counts).toContain("Lose it, or a part of it: 39 cells.");
		expect(convert).not.toHaveBeenCalled();
		await click(button("Change the type"));
		expect(schema().columns[0]!.type).toBe("number");
	});

	it("keep their number format in the column", async () => {
		await open();
		await columnMenu("Estimate");
		await click(item("Number format…"));
		await commit("Unit", "kg");
		await choose("Digits after the point", "1");
		expect(schema().columns[1]!.options).toEqual({ unit: "kg", decimals: 1 });
		expect(document.querySelector(`[data-row="${id(5)}"]`)!.textContent).toContain("50.0 kg");
	});

	it("rename, recolour, move, and delete options, with another one in their place", async () => {
		await open();
		await columnMenu("Status");
		await click(item("Edit options…"));
		await commit("Name of Not started", "Open");
		await choose("Colour of Open", "Blue");
		await click(button("Move Open down"));
		const options = () => (schema().columns[2]!.options as { options: { id: string; name: string; color: string }[] }).options;
		expect(options()[1]).toEqual({ id: "opt_2_0", name: "Open", color: "blue" });
		const [first] = shownRows();
		source.other([{ op: "cells.set", rows: [{ rowId: first!, cells: { col_2: "opt_2_0" } }] }]);
		await tick(500);
		await click(screen.getAllByRole("button", { name: "Delete" })[1]!);
		await choose("Replacement", "Done");
		await click(button("Delete the option"));
		expect(options().some((option) => option.name === "Open")).toBe(false);
		expect(grid().rowAt(0)!.cells.col_2).toBe("opt_2_4");
	});

	it("say how many cells go with them, and never delete the one that names the rows", async () => {
		await open();
		await columnMenu("Estimate");
		await click(item("Delete…"));
		expect(document.querySelector("[data-filled]")!.textContent).toBe("40 cells of it have a value, and go with it.");
		await click(button("Delete the column"));
		expect(schema().columns.some((column) => column.id === "col_1")).toBe(false);
		await columnMenu("Task");
		expect(item("Delete…").getAttribute("aria-disabled")).toBe("true");
	});
});

describe("rows", () => {
	const rowMenu = async (n: number) => {
		act(() => void grid().press("rows", { row: n, col: 0 }, false));
		fireEvent.contextMenu(document.querySelector("textarea")!);
		await tick(200);
	};

	it("are duplicated with the cells of hidden columns", async () => {
		await open({ columns: [{ columnId: "col_0" }, { columnId: "col_1", hidden: true }] });
		await rowMenu(2);
		await click(item("Duplicate row"));
		const copy = grid().rowAt(3)!;
		expect(copy.cells.col_0).toBe("Task 2");
		await tick(500);
		expect(source.seen(copy.id, "col_1")).toBe(20);
		expect(grid().state.selection.focus.row).toBe(3);
	});

	it("move with the keyboard, and stay selected", async () => {
		await open();
		act(() => void grid().press("rows", { row: 2, col: 0 }, false));
		act(() => void grid().press("rows", { row: 3, col: 0 }, true));
		fireEvent.keyDown(document.querySelector("textarea")!, { key: "ArrowDown", altKey: true });
		await tick();
		expect(shownRows().slice(0, 6)).toEqual([0, 1, 4, 2, 3, 5].map(id));
		expect(grid().range).toMatchObject({ top: 3, bottom: 4 });
		fireEvent.keyDown(document.querySelector("textarea")!, { key: "ArrowUp", altKey: true });
		await tick();
		expect(shownRows().slice(0, 6)).toEqual([0, 1, 2, 3, 4, 5].map(id));
	});

	it("do not move while a sort is on, and say why", async () => {
		await open({ sorts: [{ columnId: "col_1", direction: "asc" }] });
		await rowMenu(2);
		expect(item(/^Move up/).getAttribute("aria-disabled")).toBe("true");
		await act(() => grid().moveBy(1));
		expect(grid().state.notice).toContain("Remove the sort to move them");
	});

	it("get the value of the group they are moved into", async () => {
		await open({ group: { columnId: "col_5" } });
		source.other([{ op: "cells.set", rows: [{ rowId: id(9), cells: { col_5: true } }] }]);
		await tick(1000);
		const { blocks } = grid().state.lines;
		expect(blocks).toHaveLength(2);
		const checked = blocks.find((block) => block.count === 1)!;
		const other = blocks.find((block) => block !== checked)!;
		act(() => void grid().press("rows", { row: other.first, col: 0 }, false));
		const moved = grid().rowAt(other.first)!.id;
		await act(() => grid().moveRows(checked.line));
		await tick(500);
		expect(source.seen(moved, "col_5")).toBe(true);
	});
});
