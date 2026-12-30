/** What a press of the mouse means: the record that was under it, whatever scrolls or moves afterwards. */
import type { TableOp, TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { GUTTER_WIDTH, HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { rowPageOf } from "../src/documents/modes/table/page/store";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const HEIGHT = HEADER_HEIGHT + SUMMARY_HEIGHT + 10 * ROW_HEIGHT;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

beforeEach(() => {
	vi.useFakeTimers();
	globalThis.DOMRect ??= class {} as never;
	Element.prototype.scrollIntoView = () => {};
	// jsdom has no layout: the grid is at 0, 0, and only what the code itself scrolls moves.
	Element.prototype.setPointerCapture = () => {};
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

const SORTED: Partial<TableView> = { sorts: [{ columnId: "col_1", direction: "asc" }] };
async function open(view: Partial<TableView> = {}) {
	source = await openTestTable({ rows: 60, view }, () => vi.advanceTimersByTimeAsync(0));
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
const set = (row: number, columnId: string, value: string | number | null): TableOp => ({
	op: "cells.set",
	rows: [{ rowId: id(row), cells: { [columnId]: value } }],
});
const other = async (...ops: TableOp[]) => {
	act(() => source.other(ops));
	await tick(1500);
};
const grid = () => tableStore(source.session).getState().grid!;
const scroller = () => q("[role=grid]")!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const selected = () => {
	const { range } = grid();
	return Array.from({ length: range.bottom - range.top + 1 }, (_, i) => grid().rowAt(range.top + i)?.id);
};
/** The row that is drawn on a line, by its number. */
const line = (row: number) => q(`[role=row][aria-rowindex="${row + 2}"]`)!;
const cell = (row: number, col = 0) => line(row).querySelector<HTMLElement>(`[aria-colindex="${col + 2}"]`)!;
const scrollTo = (top: number) =>
	act(async () => {
		scroller().scrollTop = top;
		fireEvent.scroll(scroller());
	});
/** Where a row is seen, `from` pixels below its upper edge. */
const at = (row: number, from = 14) => ({
	clientX: GUTTER_WIDTH + 20,
	clientY: HEADER_HEIGHT + row * ROW_HEIGHT + from - scroller().scrollTop,
});
type Point = ReturnType<typeof at>;
const down = (target: Element, point: Point, detail = 1) =>
	act(async () => {
		fireEvent.pointerDown(target, { ...point, button: 0, pointerId: 1, pointerType: "mouse" });
		fireEvent.mouseDown(target, { ...point, button: 0, detail });
	});
/** The grid holds the pointer, so what follows is told of the grid and not of the cell. */
const move = (point: Point) => act(async () => void fireEvent.pointerMove(scroller(), { ...point, pointerId: 1, pointerType: "mouse" }));
const up = (detail = 1, target: Element = scroller()) =>
	act(async () => {
		fireEvent.pointerUp(target, { button: 0, pointerId: 1, pointerType: "mouse" });
		fireEvent.mouseUp(target, { button: 0, detail });
		fireEvent.click(target, { button: 0, detail });
		if (detail === 2) fireEvent.doubleClick(target, { button: 0, detail });
	});
const type = async (text: string) => {
	await act(async () => {
		field().value = text;
		fireEvent.input(field());
	});
	await act(async () => void fireEvent.keyDown(field(), { key: "Enter" }));
	await tick(300);
};

describe("a press in the grid", () => {
	it.each([
		["last", 9, 26],
		["first", 0, 2],
	])("that rests on the %s visible row scrolls nothing and selects one cell", async (_, offset, from) => {
		await open();
		await scrollTo(20 * ROW_HEIGHT);
		const row = 20 + offset;
		await down(cell(row), at(row, from));
		await tick(500);
		expect(scroller().scrollTop).toBe(20 * ROW_HEIGHT);
		await up();
		expect(selected()).toEqual([id(row)]);
	});

	it("on a partly visible cell scrolls nothing, and typing shows the cell and writes there", async () => {
		await open();
		await scrollTo(20 * ROW_HEIGHT + 14);
		await down(cell(30), at(30, 8));
		await up();
		await tick(1000);
		expect(scroller().scrollTop).toBe(20 * ROW_HEIGHT + 14);
		await act(async () => {
			field().value = "n";
			fireEvent.input(field());
		});
		expect(scroller().scrollTop).toBe(21 * ROW_HEIGHT);
		await type("new");
		expect(source.seen(id(30), "col_0")).toBe("new");
	});

	it("does not select more for a tremble, and does for a drag, which goes on at the edge", async () => {
		await open();
		await scrollTo(20 * ROW_HEIGHT);
		const { clientX, clientY } = at(28, 26);
		await down(cell(28), { clientX, clientY });
		// Into the next row, but only 4 pixels away.
		await move({ clientX, clientY: clientY + 4 });
		await tick(200);
		expect(selected()).toEqual([id(28)]);
		await move({ clientX, clientY: clientY + 5 });
		expect(selected()).toEqual([id(28), id(29)]);
		await move({ clientX, clientY: clientY + 24 });
		await tick(300);
		expect(scroller().scrollTop).toBeGreaterThan(20 * ROW_HEIGHT);
		expect(selected().length).toBeGreaterThan(2);
		await up();
		const { scrollTop } = scroller();
		await tick(300);
		expect(scroller().scrollTop).toBe(scrollTop);
	});

	it("does not open the cell when the second press of a double click became a drag", async () => {
		await open();
		await down(cell(3), at(3));
		await up();
		await down(cell(3), at(3), 2);
		await move(at(5));
		await up(2);
		expect(selected()).toEqual([id(3), id(4), id(5)]);
		expect(field().dataset.cellField).toBe("idle");
	});
});

describe("two presses with another row below the second one", () => {
	it("open the cell of the first press", async () => {
		await open(SORTED);
		await down(cell(4), at(4));
		await up();
		await other(set(4, "col_1", 9999));
		expect(line(4).dataset.row).toBe(id(5));
		await down(cell(4), at(4), 2);
		await up(2);
		expect(field().dataset.cellField).toBe("open");
		await type("new");
		expect(source.seen(id(4), "col_0")).toBe("new");
		expect(source.seen(id(5), "col_0")).toBe("Task 5");
	});

	it("set the checkbox of the first press and set it back", async () => {
		await open(SORTED);
		const box = () => cell(4, 5).querySelector("[data-cell-check]")!;
		await down(box(), at(4));
		await up(1, box());
		expect(grid().rowAt(4)?.cells.col_5).toBe(true);
		// A row above goes to the end, so the next one comes to this place.
		await other(set(2, "col_1", 9999));
		expect(line(4).dataset.row).toBe(id(5));
		await down(box(), at(4), 2);
		await up(2, box());
		await tick(300);
		expect(source.seen(id(5), "col_5")).toBeNull();
		expect(source.seen(id(4), "col_5")).not.toBe(true);
	});

	it("open nothing when the row of the first press was deleted", async () => {
		await open(SORTED);
		await down(cell(4), at(4));
		await up();
		await other({ op: "rows.delete", rowIds: [id(4)] });
		await down(cell(4), at(4), 2);
		await up(2);
		expect(field().dataset.cellField).toBe("idle");
		await type("new");
		for (const row of [3, 5, 6]) expect(source.seen(id(row), "col_0")).toBe(`Task ${row}`);
	});

	it("are two single ones after a key", async () => {
		await open(SORTED);
		await down(cell(4), at(4));
		await up();
		await act(async () => void fireEvent.keyDown(field(), { key: "ArrowDown" }));
		await down(cell(7), at(7), 2);
		await up(2);
		expect(selected()).toEqual([id(7)]);
		expect(field().dataset.cellField).toBe("idle");
	});
});

it("opens the page of the row whose Open was pressed, not of the one that is there at the release", async () => {
	await open(SORTED);
	const button = cell(4).querySelector("[data-open-row]")!;
	await down(button, at(4));
	await other(set(4, "col_1", 9999));
	expect(button.closest<HTMLElement>("[data-row]")!.dataset.row).toBe(id(5));
	await up(1, button);
	expect(rowPageOf(source.session).getState().rowId).toBe(id(4));
});

describe("a press on the board", () => {
	const BOARD: Partial<TableView> = { type: "board", group: { columnId: "col_2", showEmptyGroups: true } };
	const board = () => tableStore(source.session).getState().board!;

	it("scrolls nothing, and a double click opens the card of its first press", async () => {
		await open(BOARD);
		const lists = () => [board().state.tops, board().state.scroll, board().state.across];
		const before = lists();
		const [list] = [...document.querySelectorAll("[data-column-body]")].filter((body) => body.querySelectorAll("[data-card]").length > 3);
		const cards = [...list!.querySelectorAll<HTMLElement>("[data-card]")];
		const [card, next] = [cards.at(-1)!, cards.at(-2)!];
		const { card: rowId } = card.dataset;
		const point = { clientX: 20, clientY: 20 };
		await down(card, point);
		await up(1, card);
		expect(board().state.focus?.rowId).toBe(rowId);
		expect(lists()).toEqual(before);
		await down(next, point, 2);
		await up(2, next);
		expect(rowPageOf(source.session).getState().rowId).toBe(rowId);
		expect([...board().state.selected.keys()]).toEqual([rowId]);
	});

	it("opens nothing when the second press of a double click carried the card", async () => {
		await open(BOARD);
		const root = q("[data-board-columns]")!;
		const card = q("[data-card]")!;
		await down(card, { clientX: 20, clientY: 20 });
		await up(1, card);
		await down(card, { clientX: 20, clientY: 20 }, 2);
		await act(async () => void fireEvent.pointerMove(root, { clientX: 40, clientY: 20, pointerId: 1, pointerType: "mouse" }));
		expect(board().state.drag?.kind).toBe("cards");
		await up(2, root);
		expect(board().state.drag).toBeUndefined();
		expect(rowPageOf(source.session).getState().rowId).toBeNull();
	});
});
