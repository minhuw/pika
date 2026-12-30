/** The grid on the real session of `@pika/documents`, with a pretended server: what the order of its answers does to the caret. */

import type { DocumentSession } from "@pika/documents";
import { type CellValue, TABLE_LIMITS, type TableSchema } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTo, type FakeClient, FakeTable } from "../../../packages/documents/tests/fake-table-server.ts";
import type { GridController } from "../src/documents/modes/table/controller";
import { Grid, type GridProps } from "../src/documents/modes/table/Grid";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";

const schema = (): TableSchema => ({
	revision: 1,
	primaryColumnId: "col_name",
	columns: [
		{ id: "col_name", name: "Name", type: "text", options: {} },
		{ id: "col_size", name: "Size", type: "number", options: {} },
		{ id: "col_made", name: "Created", type: "created_time", options: {} },
		{ id: "col_new", name: "Formula", type: "formula", options: { source: "1+1" } },
	],
	views: [
		{ id: "viw_all", name: "All", type: "table", columns: [] },
		{ id: "viw_sorted", name: "By size", type: "table", columns: [], sorts: [{ columnId: "col_size", direction: "asc" }] },
	],
});

let server: FakeTable;
let net: FakeClient;
let session: DocumentSession;
let grid: GridController;
const notify = vi.fn();
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const field = () => document.querySelector("textarea")!;
const type = (text: string) => {
	field().value = text;
	fireEvent.input(field());
};
const key = (name: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(field(), { key: name, ...init });
const goTo = (row: number, col = 0) => act(() => grid.press("cells", { row, col }, false));
const caret = () => grid.rowAt(grid.state.selection.focus.row)?.id;
const element = (more: Partial<GridProps> = {}) => (
	<Grid
		table={session.table!}
		holder={session.holder}
		documentId="doc_table"
		viewId="viw_all"
		label="Table"
		notify={notify}
		onReady={(next) => {
			if (next) grid = next;
		}}
		{...more}
	/>
);

beforeEach(async () => {
	vi.useFakeTimers();
	notify.mockClear();
	Element.prototype.scrollIntoView = () => {};
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 10 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
	const cells = (i: number): Record<string, CellValue> => ({ col_name: `n${i}`, col_size: i * 10, col_made: 0, col_new: { result: 2 } });
	server = new FakeTable(
		schema(),
		Array.from({ length: 40 }, (_, i) => ({ id: `row_${i}`, cells: cells(i) })),
	);
	net = connectTo(server);
	session = net.client.open("doc_table");
	await vi.advanceTimersByTimeAsync(0);
});
afterEach(() => {
	cleanup();
	session.close();
	vi.useRealTimers();
});

describe("the grid on the real session", () => {
	it("puts the caret into a new row before the server has answered", async () => {
		render(element());
		await pass();
		goTo(2);
		net.pause();
		fireEvent.click(screen.getByRole("button", { name: "New row" }));
		expect(grid.state.selection.focus.row).toBe(3);
		expect(caret()).not.toBe("row_3");
		type("mine");
		key("Enter");
		expect(caret()).toBe("row_3");
		net.resume();
		await pass();
		expect(server.rows[3]!.cells.col_name).toBe("mine");
	});

	it("draws again when an earlier listener made an edit and the splice does not follow", async () => {
		// Opened before the grid's query, so that its listener runs in between.
		render(element());
		await pass();
		goTo(5);
		let made = false;
		const stop = grid.query.rows.subscribe(() => {
			if (made) return;
			made = true;
			session.table!.edit([{ op: "rows.insert", rows: [{ rowId: "row_second", cells: {} }], place: "start" }]);
		});
		act(() => void session.table!.edit([{ op: "rows.insert", rows: [{ rowId: "row_first", cells: {} }], place: "start" }]));
		stop();
		await pass();
		expect(grid.rowAt(0)!.id).toBe("row_second");
		expect(caret()).toBe("row_5");
		expect(grid.state.selection.focus.row).toBe(7);
	});

	it("survives a server that forgot the order in the middle of a composition", async () => {
		render(element());
		await pass();
		goTo(4);
		const element_ = field();
		element_.focus();
		fireEvent.compositionStart(element_);
		element_.value = "zhong";
		fireEvent.input(element_, { isComposing: true });
		server.others([{ op: "rows.insert", rows: [{ rowId: "row_theirs", cells: {} }], place: "start" }]);
		await pass(900);
		expect(screen.getByText("1 change waiting")).toBeTruthy();
		server.forgetQueries();
		fireEvent.scroll(screen.getByRole("grid"));
		act(() => grid.query.setWindow(0, 30));
		await pass(900);
		expect(field()).toBe(element_);
		expect(element_.value).toBe("zhong");
		element_.value = "中文";
		fireEvent.compositionEnd(element_);
		key("Enter");
		await pass();
		expect(server.cell("row_4", "col_name")).toBe("中文");
	});

	it("saves an open cell when its document is closed at the same moment, also while offline", async () => {
		const drawn = render(element());
		await pass();
		net.pause();
		type("last words");
		const edit = vi.spyOn(session.table!, "edit");
		const failed = vi.spyOn(console, "error");
		drawn.unmount();
		session.close();
		net.resume();
		await pass();
		expect(edit).toHaveBeenCalledTimes(1);
		expect(failed).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	it("commits the open cell when the page is hidden", async () => {
		render(element());
		await pass();
		type("seen");
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		act(() => void document.dispatchEvent(new Event("visibilitychange")));
		await pass();
		expect(server.cell("row_0", "col_name")).toBe("seen");
	});

	it("keeps a text that does not fit, and offers it when the table is opened again", async () => {
		const drawn = render(element());
		await pass();
		goTo(3, 1);
		type("many");
		drawn.unmount();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("“many” in Size was not saved"), "error");
		render(element({ viewId: "viw_sorted" }));
		await pass();
		fireEvent.click(screen.getByRole("button", { name: "Correct it" }));
		await pass();
		expect(field().value).toBe("many");
		expect(caret()).toBe("row_3");
		type("31");
		key("Enter");
		await pass();
		expect(server.cell("row_3", "col_size")).toBe(31);
		expect(screen.queryByRole("button", { name: "Correct it" })).toBeNull();
	});

	it("shows columns it cannot edit, and says why", async () => {
		render(element());
		await pass();
		expect(document.querySelector('[data-row="row_0"]')!.textContent).toContain('{"result":2}');
		for (const col of [2, 3]) {
			goTo(0, col);
			type("x");
			expect(grid.state.editing).toBeNull();
			expect(field().value).toBe("");
			expect(screen.getByRole("status").textContent).toContain("cannot be edited here");
			key("Delete");
		}
		await pass();
		expect(server.of("table.edit")).toHaveLength(0);
	});

	it("writes nothing when it is read-only", async () => {
		render(element({ readOnly: true }));
		await pass();
		type("x");
		key("Delete");
		key("d", { ctrlKey: true });
		fireEvent.paste(field(), { clipboardData: { files: [], getData: () => "a" } });
		await pass();
		expect(server.of("table.edit")).toHaveLength(0);
		expect(screen.getByRole("status").textContent).toContain("This table is read-only");
		expect(screen.queryByRole("button", { name: "New row" })).toBeNull();
	});

	it("says that a query was refused instead of showing an empty table", async () => {
		server.refuse = "table.subscribe";
		render(element());
		await pass();
		expect(screen.getByText("The rows cannot be shown")).toBeTruthy();
		expect(screen.getByText("Refused on purpose")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await pass();
		expect(document.querySelectorAll("[data-row]").length).toBeGreaterThan(0);
	});

	it("says that too many queries are open, and tries again", async () => {
		const others = Array.from({ length: TABLE_LIMITS.queriesPerConnection }, () => session.table!.openQuery({ viewId: "viw_all" }));
		render(element());
		expect(screen.getByText(/At most 8 queries can be open/)).toBeTruthy();
		others.pop()!.close();
		fireEvent.click(screen.getByRole("button", { name: "Try again" }));
		await pass();
		expect(document.querySelectorAll("[data-row]").length).toBeGreaterThan(0);
		for (const query of others) query.close();
	});
});
