/** Rows that are not loaded take no typing, paste, or composition; a visible notice says they are still loading. */
import type { CellValue } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GridController } from "../src/documents/modes/table/controller";
import { Grid } from "../src/documents/modes/table/Grid";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const FAR = 1500;
const VALUE = "Nobody saw this";
let source: TestTable;
let grid: GridController;
let edit: ReturnType<typeof vi.spyOn>;
const notify = vi.fn();
const openRow = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 10 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
});
afterEach(() => {
	cleanup();
	source.close();
	notify.mockClear();
	openRow.mockClear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const field = () => document.querySelector<HTMLTextAreaElement>("textarea")!;
const notice = () => document.querySelector("[data-status] [data-notice]")?.textContent ?? "";
const key = (name: string, init: KeyboardEventInit = {}) => act(async () => void fireEvent.keyDown(field(), { key: name, ...init }));
const shows = (value: string, inputType: string, isComposing = false) =>
	act(async () => {
		const goesOn = field().dispatchEvent(
			new InputEvent("beforeinput", { bubbles: true, cancelable: !inputType.startsWith("history"), inputType, isComposing }),
		);
		if (!goesOn) return;
		field().value = value;
		field().setSelectionRange(value.length, value.length);
		field().dispatchEvent(new InputEvent("input", { bubbles: true, inputType, isComposing }));
	});
const type = (text: string) => shows(text, "insertText");
const begin = async (letters: string) => {
	await act(async () => void fireEvent.compositionStart(field()));
	if (letters) await shows(letters, "insertCompositionText", true);
};
const end = async (text: string) => {
	await shows(text, "insertCompositionText", true);
	await act(async () => void fireEvent.compositionEnd(field(), { data: text }));
};
const stored = (row = FAR, col = 0): CellValue => source.stored(id(row), `col_${col}`);
const arrives = async (row = FAR) => {
	source.net.resume();
	await tick(600);
	expect(grid.rowAt(row)?.id).toBe(id(row));
};

async function openTable(col = 0, value: CellValue = VALUE) {
	source = await openTestTable({ rows: 3000 }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "cells.set", rows: [{ rowId: id(FAR), cells: { [`col_${col}`]: value } }] }]);
	await tick(600);
	render(
		<Grid
			table={source.table}
			documentId="doc"
			viewId={VIEW}
			label="Tasks"
			onReady={(next) => next && (grid = next)}
			notify={notify}
			openRow={openRow}
		/>,
	);
	await tick();
	edit = vi.spyOn(source.table, "edit");
}

/** Selects a cell far away whose row does not arrive before `arrives`. */
async function far(col = 0, value: CellValue = VALUE) {
	await openTable(col, value);
	source.net.pause();
	await act(async () => {
		field().focus();
		grid.press("cells", { row: FAR, col }, false);
	});
	expect(grid.rowAt(FAR)).toBeUndefined();
}

describe("rows that are not loaded take no typing", () => {
	it("shows a visible notice on a key press and opens on the next key after the row loads", async () => {
		await far();
		await type("a");
		expect(grid.state.editing).toBeNull();
		expect(field().value).toBe("");
		expect(notice()).toContain("still loading");
		expect(edit).not.toHaveBeenCalled();
		expect(stored()).toBe(VALUE);

		await arrives();
		await type("b");
		expect(grid.state.editing).toMatchObject({ rowId: id(FAR), text: "b" });
		expect(notice()).toBe("");
		await key("Enter");
		await tick(600);
		expect(stored()).toBe("b");
	});

	it.each([
		["F2", 0, "F2", {}],
		["Enter", 0, "Enter", {}],
		["Space on a checkbox", 5, " ", {}],
		["Enter on a checkbox", 5, "Enter", {}],
		["Ctrl+Enter to open the row page", 0, "Enter", { ctrlKey: true }],
	] as [string, number, string, KeyboardEventInit][])("never swallows %s without a visible notice", async (_label, col, name, init) => {
		await far(col, col === 5 ? null : VALUE);
		await key(name, init);
		expect(grid.state.editing).toBeNull();
		expect(notice()).toContain("still loading");
		expect(edit).not.toHaveBeenCalled();
		expect(openRow).not.toHaveBeenCalled();
	});

	it("refuses paste into an unloaded row with a visible notice, then pastes once loaded", async () => {
		await far();
		await act(async () => {
			fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "pasted" } });
		});
		await tick(600);
		expect(grid.state.editing).toBeNull();
		expect(notice()).toContain("still loading");
		expect(edit).not.toHaveBeenCalled();
		expect(stored()).toBe(VALUE);

		await arrives();
		await act(async () => {
			fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "pasted" } });
		});
		await tick(600);
		expect(stored()).toBe("pasted");
	});

	it("refuses a composition that starts on an unloaded row, even if the row loads before it ends", async () => {
		await far();
		await begin("bei");
		expect(grid.state.editing).toBeNull();
		expect(notice()).toContain("still loading");

		await arrives();
		await end("北");
		await tick(600);
		expect(grid.state.editing).toBeNull();
		expect(field().value).toBe("");
		expect(edit).not.toHaveBeenCalled();
		expect(stored()).toBe(VALUE);

		// Once loaded and after that composition ended, the next key opens the cell.
		await type("新");
		expect(grid.state.editing).toMatchObject({ rowId: id(FAR), text: "新" });
		await key("Enter");
		await tick(600);
		expect(stored()).toBe("新");
	});

	it("refuses typing during fast scrolling onto unloaded rows and after a selected row is scrolled away", async () => {
		await openTable();
		// Scroll rapidly to the middle before rows arrive.
		source.net.pause();
		act(() => grid.setViewport({ ...grid.state.viewport, top: FAR * ROW_HEIGHT, width: 1200, height: 400 }));
		await act(async () => {
			field().focus();
			grid.press("cells", { row: FAR, col: 0 }, false);
		});
		expect(grid.rowAt(FAR)).toBeUndefined();
		await type("fast");
		expect(grid.state.editing).toBeNull();
		expect(field().value).toBe("");
		expect(notice()).toContain("still loading");
		expect(stored()).toBe(VALUE);

		// Resume, select a loaded row, then scroll far away until it is evicted from the window.
		await arrives();
		await act(async () => grid.press("cells", { row: 4, col: 0 }, false));
		act(() => grid.setViewport({ ...grid.state.viewport, top: 2000 * ROW_HEIGHT, width: 1200, height: 400 }));
		await tick(600);
		expect(grid.rowAt(4)).toBeUndefined();
		source.net.pause();
		await type("evicted");
		expect(grid.state.editing).toBeNull();
		expect(field().value).toBe("");
		expect(notice()).toContain("still loading");
		expect(stored(4)).toBe("Task 4");

		// Typing scrolled back to row 4; once it loads, the next key opens it.
		await arrives(4);
		await type("ok");
		expect(grid.state.editing).toMatchObject({ rowId: id(4), text: "ok" });
		await key("Enter");
		await tick(600);
		expect(stored(4)).toBe("ok");
	});

	it.each([
		["Backspace", {}],
		["Delete", {}],
		["d", { ctrlKey: true }],
	] as [string, KeyboardEventInit][])("neither empties nor fills one cell that nobody has read with %s", async (name, init) => {
		await far();
		await key(name, init);
		const said = notice();
		await arrives();
		expect(stored()).toBe(VALUE);
		expect(said).toContain("still loading");
		expect(edit).not.toHaveBeenCalled();

		// Once it is loaded the same key works.
		await key(name, init);
		await tick(600);
		expect(stored()).toBe(name === "d" ? stored(FAR - 1) : null);
	});

	it.each(["Backspace", "Delete"])("still empties a selected range that has not loaded with %s", async (name) => {
		await far();
		await act(async () => grid.press("cells", { row: FAR + 1, col: 0 }, true));
		await key(name);
		await arrives();
		expect([stored(), stored(FAR + 1)]).toEqual([null, null]);
	});

	it("still fills a selected range that has not loaded", async () => {
		await far();
		await act(async () => grid.press("cells", { row: FAR + 1, col: 0 }, true));
		await key("d", { ctrlKey: true });
		await arrives();
		expect([stored(), stored(FAR + 1)]).toEqual([VALUE, VALUE]);
	});

	it("still cuts one cell that has not loaded, because the text is read first", async () => {
		await far();
		let copied = "";
		await act(async () => grid.copyLater(async (text) => void (copied = await (await text).text()), true));
		await arrives();
		expect(copied).toContain(VALUE);
		expect(stored()).toBeNull();
	});
});
