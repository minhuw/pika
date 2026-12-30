import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { GUTTER_WIDTH, HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { tableStore } from "../src/documents/modes/table/state";
import { openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const HEIGHT = HEADER_HEIGHT + SUMMARY_HEIGHT + 10 * ROW_HEIGHT;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

beforeEach(() => {
	vi.useFakeTimers();
	globalThis.DOMRect ??= class {} as never;
	Element.prototype.scrollIntoView = () => {};
	Element.prototype.setPointerCapture = vi.fn();
	Element.prototype.scrollBy = function (this: Element, by?: ScrollToOptions | number) {
		this.scrollTop += (by as ScrollToOptions).top ?? 0;
		fireEvent.scroll(this);
	};
	Element.prototype.scrollTo = function (this: Element, to?: ScrollToOptions | number) {
		this.scrollTop = (to as ScrollToOptions).top ?? 0;
		fireEvent.scroll(this);
	};
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
		left: 0,
		top: 0,
		x: 0,
		y: 0,
		right: 2000,
		bottom: HEIGHT,
		width: 2000,
		height: HEIGHT,
		toJSON: () => ({}),
	});
});

afterEach(() => {
	cleanup();
	source.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function open() {
	source = await openTestTable({ rows: 20 }, () => vi.advanceTimersByTimeAsync(0));
	await tick(600);
	const shell = {
		readOnly: false,
		notify: () => {},
		threads: [],
		changes: [],
		setSelection: () => {},
		layoutChanged: () => {},
		bind: () => () => {},
	} as unknown as ModeShell;
	const props: ModeProps = { session: source.session, shell };
	tableStore(source.session).setState({ viewId: VIEW });
	render(<Canvas {...props} />);
	await tick(50);
}

const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const line = (row: number) => q(`[role=row][aria-rowindex="${row + 2}"]`)!;
const cell = (row: number, col = 0) => line(row).querySelector<HTMLElement>(`[aria-colindex="${col + 2}"]`)!;
const gutter = (row: number) => line(row).querySelector<HTMLElement>("[data-gutter]")!;
const header = (col = 0) => document.querySelectorAll<HTMLElement>("[data-column]")[col]!;
const at = (row: number, x = GUTTER_WIDTH + 20) => ({ clientX: x, clientY: HEADER_HEIGHT + row * ROW_HEIGHT + 14 });

const touchTap = async (target: Element, point: { clientX: number; clientY: number }) => {
	await act(async () => {
		fireEvent.pointerDown(target, { ...point, button: 0, pointerId: 7, pointerType: "touch" });
		fireEvent.pointerUp(target, { ...point, button: 0, pointerId: 7, pointerType: "touch" });
	});
};

describe("Table by touch", () => {
	it("lets a moving finger scroll without capturing the pointer or changing selection", async () => {
		await open();
		const captureSpy = vi.mocked(Element.prototype.setPointerCapture);
		captureSpy.mockClear();
		const before = grid().state.selection.focus;
		const target = cell(3, 0);
		const p0 = at(3);
		await act(async () => {
			fireEvent.pointerDown(target, { ...p0, button: 0, pointerId: 9, pointerType: "touch" });
			fireEvent.pointerMove(target, { clientX: p0.clientX, clientY: p0.clientY - 30, pointerId: 9, pointerType: "touch" });
			fireEvent.pointerUp(target, { clientX: p0.clientX, clientY: p0.clientY - 30, pointerId: 9, pointerType: "touch" });
		});
		expect(captureSpy).not.toHaveBeenCalled();
		expect(grid().state.selection.focus).toEqual(before);
	});

	it("selects on first tap without focusing CellField, and opens the cell with its text on a second tap (without dblclick)", async () => {
		await open();
		const target = cell(2, 0);
		const existing = target.textContent?.replace(/Open$/, "").trim() ?? "";
		expect(existing.length).toBeGreaterThan(0);

		// First tap selects row 2 col 0, leaves CellField closed and unfocused so bare typing never overwrites
		await touchTap(target, at(2));
		expect(grid().state.selection.focus).toEqual({ row: 2, col: 0 });
		expect(grid().state.editing).toBeNull();
		expect(document.activeElement).not.toBe(field());

		// Second tap on the already-selected cell opens it with its existing text (no dblclick event needed)
		await touchTap(target, at(2));
		expect(grid().state.editing).not.toBeNull();
		expect(field().dataset.cellField).toBe("open");
		expect(field().value).toBe(existing);
	});

	it("shows a menu button in the header of a selected column and a selected row", async () => {
		await open();

		// Tap column 0 header -> column selected, menu button visible without hover
		const colHeader = header(0);
		await touchTap(colHeader, { clientX: GUTTER_WIDTH + 20, clientY: 14 });
		const colBtn = colHeader.querySelector<HTMLButtonElement>("[data-menu]")!;
		expect(colBtn).not.toBeNull();
		expect(colBtn.className).toContain("opacity-100");

		// Tap row 2 gutter -> row selected, menu button shown in row header
		const rowHeader = gutter(2);
		await touchTap(rowHeader, { clientX: 16, clientY: HEADER_HEIGHT + 2 * ROW_HEIGHT + 14 });
		const rowBtn = rowHeader.querySelector<HTMLButtonElement>("[data-row-menu]")!;
		expect(rowBtn).not.toBeNull();
		fireEvent.click(rowBtn);
		expect(q("[role=menu]")).not.toBeNull();
	});
});
