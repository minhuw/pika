/** "Duplicate rows" in the grid, on the production engine: the copies have the pages too, or the owner is told why not. */
import { sourceOf } from "@pika/docs-text";
import { DocumentError } from "@pika/documents";
import {
	type AgentRowEdit,
	type RowId,
	type RowRefusal,
	rowAnchor,
	TABLE_LIMITS,
	type TableSession,
	type TableView,
} from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DropdownMenu, DropdownMenuContent } from "../src/components/ui/dropdown-menu";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Board, type BoardController } from "../src/documents/modes/table/board";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { cellDraftsOf, dropCellDraft as dropDraft, keepCellDraft as keepDraft } from "../src/documents/modes/table/cells";
import { leftOutText } from "../src/documents/modes/table/edit/send";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { MenuItems } from "../src/documents/modes/table/MenuItems";
import { openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { COLUMNS, id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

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

const [ALPHA, BRAVO, CHARLIE, DELTA] = [id(0), id(1), id(2), id(3)] as [RowId, RowId, RowId, RowId];
const PAGE = "# Notes of Bravo\n\nThe first draft.\n";
const server = () => source.memory.table(source.session.id);
const rows = () => server().reads.query({ limit: 500 }).rows;
const titles = () => rows().map((row) => row.cells.Task);
const text = (rowId: RowId) => {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, server().pageContent(rowId, new Uint8Array([0])));
	return sourceOf(doc).toString();
};
/** As another window would write it. */
const write = (rowId: RowId, next: string) => {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, server().pageContent(rowId, new Uint8Array([0])));
	const before = Y.encodeStateVector(doc);
	doc.transact(() => {
		sourceOf(doc).delete(0, sourceOf(doc).length);
		sourceOf(doc).insert(0, next);
	});
	server().applyPageUpdate(rowId, Y.encodeStateAsUpdate(doc, before));
};
const remove = (...rowIds: RowId[]) => void server().edit({ changeId: `chg_${rowIds.join("_")}`, ops: [{ op: "rows.delete", rowIds }] });
async function open(view: Partial<TableView> = {}, count = 8) {
	source = await openTestTable({ rows: count, view }, () => vi.advanceTimersByTimeAsync(0));
	const named = ["Alpha", "Bravo", "Charlie", "Delta"].map((title, n) => ({ rowId: id(n), cells: { col_0: title } }));
	source.other([{ op: "cells.set", rows: named }]);
	write(BRAVO, PAGE);
	await tick(1000);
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
	await tick(1000);
}
const grid = () => tableStore(source.session).getState().grid!;
const select = (from: number, to: number) =>
	act(() => {
		grid().press("rows", { row: from, col: 0 }, false);
		if (to !== from) grid().press("rows", { row: to, col: 0 }, true);
	});
const openMenu = async (from: number, to = from) => {
	select(from, to);
	fireEvent.contextMenu(document.querySelector("textarea")!);
	await tick(200);
};
const entry = () => screen.getByRole("menuitem", { name: /^Duplicate/ });
const isOff = () => entry().getAttribute("aria-disabled") === "true";
/** Bravo and Charlie with the menu, and the ids of the copies. */
async function duplicate(from = 1, to = 2): Promise<RowId[]> {
	const before = new Set(rows().map((row) => row.id));
	await openMenu(from, to);
	fireEvent.click(entry());
	await tick(1000);
	return rows().flatMap((row) => (before.has(row.id) ? [] : [row.id]));
}
const notice = () => document.querySelector("[data-status] [data-notice]")?.textContent;
const busy = () => document.querySelector("[data-busy]")?.textContent;
/** As a server that does not copy pages. */
const olderServer = () => {
	for (const listener of (source.table.copiesPages as unknown as { put(value: boolean): (() => void)[] }).put(false)) listener();
};

describe("the pages of duplicated rows", () => {
	it("come along as texts of their own, below the rows, in their order, and selected", async () => {
		await open();
		const edit = vi.spyOn(source.table, "edit");
		const [bravo, charlie, ...more] = (await duplicate()) as [RowId, RowId];
		expect(more).toEqual([]);
		expect(titles().slice(0, 6)).toEqual(["Alpha", "Bravo", "Charlie", "Bravo", "Charlie", "Delta"]);
		expect(edit).toHaveBeenCalledTimes(1);
		expect(edit.mock.calls[0]![0]).toMatchObject([
			{ op: "rows.insert", rows: [{ pageOf: BRAVO }, { pageOf: CHARLIE }], place: { after: CHARLIE, before: DELTA } },
		]);
		expect([text(bravo), text(charlie)]).toEqual([PAGE, ""]);
		expect([grid().rowAt(3)?.hasPage, grid().rowAt(4)?.hasPage]).toEqual([true, undefined]);
		expect(grid().range).toMatchObject({ top: 3, bottom: 4 });
		expect([notice(), busy()]).toEqual([undefined, undefined]);

		write(BRAVO, "changed there");
		expect(text(bravo)).toBe(PAGE);
		write(bravo, "changed here");
		expect([text(BRAVO), text(bravo)]).toEqual(["changed there", "changed here"]);
	});

	it("come without the comments of their row", async () => {
		await open();
		source.session.createThread(rowAnchor(BRAVO, { quote: "Bravo", label: "Bravo" }), "Look here");
		await tick(1000);
		const [bravo] = (await duplicate()) as [RowId];
		expect(text(bravo)).toBe(PAGE);
		expect(source.session.threads.get()).toHaveLength(1);
		expect(JSON.stringify(source.session.threads.get()[0]!.anchor)).not.toContain(bravo);
	});

	it("go with one undo, and come back with one redo", async () => {
		await open();
		const [bravo, charlie] = (await duplicate()) as [RowId, RowId];
		await act(async () => void grid().key({ key: "z", mod: true, shiftKey: false, altKey: false }));
		await tick(1000);
		expect(titles().slice(0, 4)).toEqual(["Alpha", "Bravo", "Charlie", "Delta"]);
		expect(text(BRAVO)).toBe(PAGE);
		await act(async () => void grid().key({ key: "z", mod: true, shiftKey: true, altKey: false }));
		await tick(1000);
		expect(
			rows()
				.slice(3, 5)
				.map((row) => row.id),
		).toEqual([bravo, charlie]);
		expect([text(bravo), text(charlie), grid().rowAt(3)?.hasPage]).toEqual([PAGE, "", true]);
	});

	it.each<[string, Partial<TableView>]>([
		["sorted", { sorts: [{ columnId: "col_1", direction: "desc" }] }],
		["filtered", { filter: { columnId: "col_1", type: "number", op: "gt", value: 5 } }],
		["grouped", { group: { columnId: "col_2" } }],
	])("are those of the same rows in a %s view", async (_, view) => {
		await open(view);
		for (const { id: rowId } of rows()) write(rowId, `Page of ${rowId}`);
		await tick(1000);
		const [from, to] = [2, 5];
		const chosen = Array.from({ length: to - from + 1 }, (_row, i) => grid().rowAt(from + i)!);
		const copies = await duplicate(from, to);
		expect(copies).toHaveLength(4);
		const pages = new Map(chosen.map((row) => [row.cells.col_1, `Page of ${row.id}`]));
		const estimates = new Map(rows().map((row) => [row.id, row.cells.Estimate]));
		for (const rowId of copies) expect(text(rowId)).toBe(pages.get(estimates.get(rowId) as number));
	});

	it("are those of the same rows when most of the selection is not loaded", async () => {
		await open({}, 1500);
		write(id(1200), "far away");
		source.other([{ op: "cells.set", rows: [{ rowId: id(1200), cells: { col_0: "Row 1200" } }] }]);
		await tick(1000);
		expect(grid().rowAt(1200)).toBeUndefined();
		select(1, 1300);
		await act(async () => {
			void grid().duplicateRows();
			await vi.advanceTimersByTimeAsync(3000);
		});
		const copied = server()
			.reads.query({ limit: 500, filter: { column: "Task", op: "is", value: "Row 1200" } })
			.rows.map((row) => row.id);
		expect(copied).toHaveLength(2);
		expect(copied.map(text)).toEqual(["far away", "far away"]);
		expect(grid().state.query.total).toBe(2800);
	});
});

describe("the entry in the menu", () => {
	it("is off without a connection, says why, and is on again with it", async () => {
		await open();
		act(() => source.net.setOnline(false));
		await tick(100);
		await openMenu(1, 2);
		expect(isOff()).toBe(true);
		expect(screen.getByText("Duplicating needs a connection.")).toBeTruthy();
		act(() => source.net.setOnline(true));
		await tick(5000);
		expect(isOff()).toBe(false);
		expect(screen.queryByText("Duplicating needs a connection.")).toBeNull();
	});

	it("is off where the server copies no pages and a row has one", async () => {
		await open();
		olderServer();
		const edit = vi.spyOn(source.table, "edit");
		await openMenu(1, 2);
		expect(isOff()).toBe(true);
		expect(screen.getByText("Pages cannot be copied now.")).toBeTruthy();
		// Whoever calls it all the same loses nothing either.
		await act(() => grid().duplicateRows());
		expect(edit).not.toHaveBeenCalled();
		expect(notice()).toBe("Nothing was duplicated: pages cannot be copied now.");
	});

	it("works there as before when none of the rows has a page", async () => {
		await open();
		olderServer();
		const edit = vi.spyOn(source.table, "edit");
		const copies = await duplicate(2, 3);
		expect(titles().slice(2, 6)).toEqual(["Charlie", "Delta", "Charlie", "Delta"]);
		expect(copies).toHaveLength(2);
		expect(JSON.stringify(edit.mock.calls)).not.toContain("pageOf");
	});

	it("is off there when some of the rows are not loaded", async () => {
		await open({}, 1500);
		olderServer();
		await openMenu(2, 1300);
		expect(isOff()).toBe(true);
		expect(screen.getByText("Pages cannot be copied now.")).toBeTruthy();
	});
});

describe("the selection after a duplication", () => {
	const selectedIds = () => {
		const { range, lost } = grid();
		return lost ? null : Array.from({ length: range.bottom - range.top + 1 }, (_, i) => grid().rowAt(range.top + i)?.id);
	};

	it("follows the copy that somebody else moves in a sorted view", async () => {
		await open({ sorts: [{ columnId: "col_1", direction: "asc" }] });
		const [copy] = await duplicate(1, 1);
		expect(selectedIds()).toEqual([copy]);
		source.other([{ op: "cells.set", rows: [{ rowId: copy!, cells: { col_1: 9999 } }] }]);
		await tick(3000);
		// The new order waits while a whole row is selected, and is there once it is a single cell.
		expect(selectedIds()).toEqual([copy]);
		act(() => void grid().press("cells", { row: grid().range.top, col: 0 }, false));
		await tick(3000);
		expect(selectedIds()).toEqual([copy]);
		expect(grid().state.selection.focus.row).toBe(8);
	});

	it("stays on the copies that somebody else deletes, which are shown as gone, and never goes to their neighbours", async () => {
		await open();
		const copies = await duplicate(1, 2);
		expect(selectedIds()).toEqual(copies);
		remove(...copies);
		await tick(3000);
		expect(selectedIds()).toEqual(copies);
		expect(copies.map((_, i) => grid().rowAt(grid().range.top + i)?.deleted)).toEqual([true, true]);
		fireEvent.keyDown(document.querySelector("[data-cell-field]")!, { key: "Delete" });
		await tick(3000);
		expect(titles().slice(0, 4)).toEqual(["Alpha", "Bravo", "Charlie", "Delta"]);
	});
});

describe("a duplication that is refused", () => {
	const nothingElse = () => {
		expect(document.querySelectorAll("[data-status] [data-notice]")).toHaveLength(1);
		expect([busy(), notify.mock.calls.length, cellDraftsOf(source.session.holder), source.table.refusedEdits?.get()]).toEqual([
			undefined,
			0,
			[],
			[],
		]);
		expect(grid().state.selection.lost).toBeUndefined();
	};
	/** The other window deletes them after the values were read, and before this one hears of it. */
	const deletedMeanwhile = (...rowIds: RowId[]) => {
		const read = source.table.readRange.bind(source.table);
		vi.spyOn(source.table, "readRange").mockImplementationOnce(async (range) => {
			const answer = await read(range);
			source.net.pause();
			remove(...rowIds);
			setTimeout(() => source.net.resume(), 50);
			return answer;
		});
	};

	it.each<[string, Partial<TableView>]>([
		["plain", {}],
		["grouped", { group: { columnId: "col_5" } }],
	])("says in a %s view that the pages are too large together", async (_, view) => {
		await open(view, 12);
		const part = "x".repeat(Math.floor(TABLE_LIMITS.copiedPageBytes / 8) - 100);
		for (let n = 0; n < 9; n += 1) write(id(n), part);
		await tick(1000);
		expect(await duplicate(0, 8)).toEqual([]);
		expect(notice()).toBe("Nothing was duplicated: the pages of these rows have more than 8 MB together. Duplicate fewer rows at once.");
		nothingElse();
		expect(await duplicate(0, 1)).toHaveLength(2);
		expect(notice()).toBeUndefined();
	});

	it("names a row that somebody deleted meanwhile", async () => {
		await open();
		deletedMeanwhile(BRAVO);
		expect(await duplicate()).toEqual([]);
		expect(notice()).toBe("Nothing was duplicated: “Bravo” was deleted in the meantime.");
		expect(titles().slice(0, 3)).toEqual(["Alpha", "Charlie", "Delta"]);
		nothingElse();
	});

	it("names one of several, and says it without a title too", async () => {
		await open();
		deletedMeanwhile(BRAVO, CHARLIE);
		await duplicate(1, 3);
		expect(notice()).toBe("Nothing was duplicated: rows were deleted in the meantime, “Bravo” among them.");
		source.other([{ op: "cells.set", rows: [{ rowId: ALPHA, cells: { col_0: null } }] }]);
		await tick(3000);
		deletedMeanwhile(ALPHA);
		await duplicate(0, 0);
		expect(notice()).toBe("Nothing was duplicated: the row was deleted in the meantime.");
		// The neighbour that is at its place now was chosen by nobody, so no key does anything to it.
		expect(grid().lost).toBe(true);
		const edit = vi.spyOn(source.table, "edit");
		fireEvent.keyDown(document.querySelector("[data-cell-field]")!, { key: "Delete" });
		await tick(1000);
		expect(edit).not.toHaveBeenCalled();
	});

	it("says that the table is full, although the filter shows only few rows", async () => {
		await open();
		source.memory.refuseNextEdit(new DocumentError("too_large", "A table has at most 100000 rows", { limit: 100_000 }));
		expect(await duplicate()).toEqual([]);
		expect(notice()).toBe("Nothing was duplicated: A table has at most 100000 rows.");
		nothingElse();
	});

	it("tells the server's own words for a limit it does not name", async () => {
		await open();
		source.memory.refuseNextEdit(new DocumentError("too_large", `Pages have more than ${TABLE_LIMITS.copiedPageBytes} bytes`));
		expect(await duplicate()).toEqual([]);
		expect(notice()).toBe(`Nothing was duplicated: Pages have more than ${TABLE_LIMITS.copiedPageBytes} bytes.`);
	});

	it("tells it elsewhere when the grid was closed first", async () => {
		await open();
		source.net.pause();
		select(1, 2);
		act(() => void grid().duplicateRows());
		await tick(400);
		expect(busy()).toBe("Duplicating 2 rows…");
		cleanup();
		expect(notify.mock.calls).toEqual([
			[expect.stringContaining("Duplicating 2 rows was not finished when the table was closed."), "info"],
		]);
		source.net.resume();
		await tick(1000);
		expect(titles().slice(0, 4)).toEqual(["Alpha", "Bravo", "Charlie", "Delta"]);
	});
});

describe("while it runs", () => {
	it("says so only when it takes long, and a second press does not duplicate twice", async () => {
		await open();
		const edit = vi.spyOn(source.table, "edit");
		source.net.pause();
		select(1, 2);
		act(() => void grid().duplicateRows());
		act(() => void grid().duplicateRows());
		await tick(290);
		expect([busy(), notice()]).toEqual([undefined, undefined]);
		await tick(20);
		expect(busy()).toBe("Duplicating 2 rows…");
		act(() => void grid().duplicateRows());
		expect(notice()).toBe("Wait until this is done: Duplicating 2 rows.");
		source.net.resume();
		await tick(1000);
		expect([busy(), notice()]).toEqual([undefined, undefined]);
		expect(edit).toHaveBeenCalledTimes(1);
		expect(titles().slice(0, 6)).toEqual(["Alpha", "Bravo", "Charlie", "Bravo", "Charlie", "Delta"]);
		// It is free again.
		expect(await duplicate(0, 0)).toHaveLength(1);
	});

	it("ends when the connection goes before the rows were read", async () => {
		await open();
		source.net.pause();
		select(1, 2);
		act(() => void grid().duplicateRows());
		await tick(400);
		act(() => source.net.setOnline(false));
		source.net.resume();
		await tick(100);
		expect(busy()).toBeUndefined();
		expect(notice()).toBe("The connection was lost before the server answered");
		act(() => source.net.setOnline(true));
		await tick(5000);
		expect(await duplicate()).toHaveLength(2);
	});
});

describe("undo after somebody wrote in a copy", () => {
	const step = async (way: "undo" | "redo") => {
		await act(async () => void grid().key({ key: "z", mod: true, shiftKey: way === "redo", altKey: false }));
		await tick(1000);
	};
	const agent = async (edit: AgentRowEdit) => {
		const answer = source.memory.tableAgent({ sessionId: "s-atlas", name: "Atlas" }).editRows(source.session.id, [edit]);
		if (!answer.ok) throw new Error(JSON.stringify(answer));
		await tick(1000);
	};
	const ids = () => rows().map((row) => row.id);
	/** The redo takes the message of the undo away by itself; without any before it, what is there afterwards is its own. */
	const redo = async () => {
		act(() => grid().say(null));
		await step("redo");
	};
	/** Copies of Bravo, Charlie, and Delta, which are the rows from 4 on. */
	const three = async () => {
		await open();
		const before = ids();
		const copies = (await duplicate(1, 3)) as [RowId, RowId, RowId];
		// The copies are selected. Without them the line would say that too.
		select(0, 0);
		return { before, copies };
	};

	it("keeps the one on whose page an agent wrote, and redo brings back the two others", async () => {
		const { before, copies } = await three();
		await agent({ page: copies[0], ops: [{ op: "insert", at: "end", content: "By Atlas." }] });
		const written = text(copies[0]);
		expect(written).toContain("By Atlas.");
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, copies[0]));
		expect(text(copies[0])).toBe(written);
		expect(notice()).toBe("Undone. 1 row kept: Atlas wrote on its page.");
		await redo();
		expect(ids()).toEqual(before.toSpliced(4, 0, ...copies));
		expect([text(copies[0]), notice()]).toEqual([written, undefined]);
	});

	it("keeps the one with a cell that an agent changed", async () => {
		const { before, copies } = await three();
		await agent({ update: copies[1], cells: { Task: "Newer" }, expected: { Task: "Charlie" } });
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, copies[1]));
		expect([titles()[4], notice()]).toEqual(["Newer", "Undone. 1 row kept: Atlas edited it."]);
		await redo();
		expect(ids()).toEqual(before.toSpliced(4, 0, ...copies));
		expect([titles()[5], notice()]).toEqual(["Newer", undefined]);
	});

	it("keeps what the owner wrote too, and says so when nothing is undone", async () => {
		const { before, copies } = await three();
		for (const rowId of copies) write(rowId, "Mine");
		await tick(1000);
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, ...copies));
		expect(copies.map(text)).toEqual(["Mine", "Mine", "Mine"]);
		expect(notice()).toBe("Not undone. 3 rows kept: you wrote on their pages.");
	});

	it("keeps the one whose cell an agent changed after a redo", async () => {
		const { before, copies } = await three();
		await step("undo");
		await step("redo");
		await agent({ update: copies[1], cells: { Task: "Newer" }, expected: { Task: "Charlie" } });
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, copies[1]));
		expect([titles()[4], notice()]).toEqual(["Newer", "Undone. 1 row kept: Atlas edited it."]);
	});

	it("counts only what the last step kept", async () => {
		const { before, copies } = await three();
		for (const rowId of copies.slice(0, 2)) await agent({ page: rowId, ops: [{ op: "insert", at: "end", content: "By Atlas." }] });
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, copies[0], copies[1]));
		expect(notice()).toBe("Undone. 2 rows kept: Atlas wrote on their pages.");
		// The redo brings back only the third, so only that one is taken away and can be kept now.
		await redo();
		await agent({ update: copies[2], cells: { Task: "Newer" }, expected: { Task: "Delta" } });
		await step("undo");
		expect(ids()).toEqual(before.toSpliced(4, 0, ...copies));
		expect(notice()).toBe("Not undone. 1 row kept: Atlas edited it.");
	});

	describe("while the copies are still selected, as they are after Duplicate", () => {
		const KEPT = "Undone. 1 row kept: Atlas wrote on its page.";
		const LOST = "21 cells are no longer selected: the table changed. Select again.";
		const said = () => [...document.querySelectorAll("[data-status] [data-notice]")].map((line) => line.textContent);
		const field = () => document.querySelector("textarea")!;
		const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(field(), { key, ...init });
		const clipboardData = { files: [], getData: () => "pasted", setData: vi.fn() };
		const undone = async () => {
			await open({}, 4);
			const [first] = (await duplicate(1, 3)) as [RowId];
			await agent({ page: first, ops: [{ op: "insert", at: "end", content: "By Atlas." }] });
			await step("undo");
			expect([titles(), notice()]).toEqual([["Alpha", "Bravo", "Charlie", "Delta", "Bravo"], KEPT]);
			expect(grid().state.selection.lost).toBe(LOST);
			// To look is no action.
			act(() => expect(grid().lost).toBe(true));
			expect(said()).toEqual([KEPT]);
		};

		it("says it also when the rows that went were selected, and what became of the selection as soon as a key needs it", async () => {
			const { copies } = await three();
			await agent({ page: copies[0], ops: [{ op: "insert", at: "end", content: "By Atlas." }] });
			select(4, 6);
			await step("undo");
			expect(said()).toEqual([KEPT]);
			const before = rows();
			act(() => void press("Delete"));
			expect(said()).toEqual([KEPT, expect.stringContaining("no longer selected")]);
			await tick(1000);
			expect(rows()).toEqual(before);
		});

		it("says what became of the selection when the message is dismissed", async () => {
			await undone();
			expect(document.querySelector("[data-selected-cells]")).toBeNull();
			fireEvent.click(document.querySelector("[data-status] [aria-label=Dismiss]")!);
			expect([said(), grid().state.notice]).toEqual([[LOST], null]);
		});

		it.each<[string, () => unknown]>([
			["a letter", () => fireEvent.input(field(), { target: { value: "x" } })],
			["a composition", () => fireEvent.compositionStart(field())],
			["Return", () => press("Enter")],
			["Shift and Return", () => press("Enter", { shiftKey: true })],
			["Tab", () => press("Tab")],
			["F2", () => press("F2")],
			["open page", () => press("Enter", { ctrlKey: true })],
			["fill down", () => press("d", { ctrlKey: true })],
			["move down", () => press("ArrowDown", { altKey: true })],
			["copy", () => fireEvent.copy(field(), { clipboardData })],
			["cut", () => fireEvent.cut(field(), { clipboardData })],
			["paste", () => fireEvent.paste(field(), { clipboardData })],
			["the key of the menu", () => fireEvent.contextMenu(field())],
			["a checkbox", () => grid().toggle()],
			["delete rows, from a menu that was open", () => grid().deleteRows()],
			["duplicate, from a menu that was open", () => grid().duplicateRows()],
		])("says at once that nothing is selected at %s, which does nothing", async (_, act_) => {
			await undone();
			const before = rows();
			act(() => void act_());
			expect(said()).toEqual([KEPT, LOST]);
			await tick(1000);
			expect(rows()).toEqual(before);
			expect([said(), grid().state.selection.lost, grid().state.editing]).toEqual([[KEPT, LOST], LOST, null]);
			expect(clipboardData.setData).not.toHaveBeenCalled();
			expect(screen.queryByRole("menu")).toBeNull();
		});

		it("stays when an arrow key selects again", async () => {
			await undone();
			act(() => void press("ArrowDown"));
			expect([said(), grid().state.selection.lost]).toEqual([[KEPT], undefined]);
		});

		it("gives way to the sentence about the selection with the redo", async () => {
			await undone();
			await step("redo");
			expect([rows().length, said(), grid().state.notice]).toEqual([7, [LOST], null]);
		});

		it("is the only message that stands alone: another one has that sentence beside it", async () => {
			await undone();
			act(() => grid().say("Nothing was pasted."));
			expect(said()).toEqual(["Nothing was pasted.", LOST]);
			act(() => void press("ArrowDown"));
			expect(said()).toEqual(["Nothing was pasted."]);
		});
	});

	it("says nothing when nobody wrote in them", async () => {
		const { before, copies } = await three();
		await step("undo");
		expect([ids(), notice()]).toEqual([before, undefined]);
		await step("redo");
		expect([ids(), notice()]).toEqual([before.toSpliced(4, 0, ...copies), undefined]);
	});
});

describe("the message of an undo", () => {
	const PLACES = ["grid", "board", "page", "menu"] as const;
	type Place = (typeof PLACES)[number];
	const KEPT = "Undone. 1 row kept: Atlas wrote on its page.";
	let board: BoardController;
	/** As the shell shows it. */
	let inShell: string | undefined;
	const shell = {
		readOnly: false,
		notify: (message: string) => {
			inShell = message;
			return () => {
				if (inShell === message) inShell = undefined;
			};
		},
	} as unknown as ModeShell;
	const said = () => ({
		grid: notice(),
		board: board.state.notice,
		page: document.querySelector("[data-page-notice]")!.textContent || undefined,
		menu: inShell,
	});
	const nowhere = { grid: undefined, board: undefined, page: undefined, menu: undefined };
	const press = async (place: Place, way: "undo" | "redo") => {
		if (place === "grid") await act(async () => void grid().key({ key: "z", mod: true, shiftKey: way === "redo", altKey: false }));
		else if (place === "board") act(() => board.takeBack(way));
		else if (place === "page")
			fireEvent.keyDown(document.querySelector("[data-row-page]")!, { key: "z", ctrlKey: true, shiftKey: way === "redo" });
		else {
			const menu = render(
				<DropdownMenu open>
					<DropdownMenuContent>
						<MenuItems session={source.session} shell={shell} toCanvas={() => {}} />
					</DropdownMenuContent>
				</DropdownMenu>,
			);
			await tick(100);
			fireEvent.click(document.querySelector(`[data-table-${way}]`)!);
			menu.unmount();
		}
	};
	const step = async (place: Place, way: "undo" | "redo") => {
		await press(place, way);
		await tick(1000);
	};
	/** All four places at once, and copies of two rows, of which Atlas wrote on one. */
	const begin = async () => {
		inShell = undefined;
		await open();
		render(<Board session={source.session} shell={shell} viewId={VIEW} onReady={(next) => void (next && (board = next))} />);
		act(() => openRowPage(source.session, ALPHA));
		await tick(1000);
		act(() => void grid().table.edit([{ op: "cells.set", rows: [{ rowId: DELTA, cells: { col_0: "Fourth" } }] }]));
		await tick(1000);
		const [first] = (await duplicate()) as [RowId, RowId];
		const answer = source.memory
			.tableAgent({ sessionId: "s-atlas", name: "Atlas" })
			.editRows(source.session.id, [{ page: first, ops: [{ op: "insert", at: "end", content: "By Atlas." }] }]);
		expect(answer.ok).toBe(true);
		await tick(1000);
		// The copies are selected, and the line below the grid would tell of that too when they go.
		act(() => void grid().press("cells", { row: 0, col: 0 }, false));
		expect(said()).toEqual(nowhere);
	};

	it.each(PLACES.flatMap((from) => PLACES.map((next) => [from, next] as const)))(
		"in the %s goes with a redo from the %s",
		async (from, next) => {
			await begin();
			await step(from, "undo");
			expect(said()).toEqual({ ...nowhere, [from]: KEPT });
			await step(next, "redo");
			expect(rows()).toHaveLength(10);
			expect(said()).toEqual(nowhere);
		},
	);

	it("covers a text that is only on this device no longer than it is true, and never takes it away", async () => {
		await begin();
		const { holder } = source.session;
		const waiting = () => document.querySelector("[data-status] [data-only-here]")?.textContent;
		act(() => keepDraft(holder, { rowId: DELTA, columnId: "col_1", column: "Number", text: "many", reason: "It is not a number" }));
		try {
			expect(waiting()).toContain("“many” in Number was not saved");
			await step("grid", "undo");
			expect([said().grid, waiting()]).toEqual([KEPT, ""]);
			await step("grid", "redo");
			// The text stands in the place of the message.
			expect(said().grid).not.toContain("Undone");
			expect(waiting()).toContain("“many” in Number was not saved");
			expect(cellDraftsOf(holder)).toMatchObject([{ rowId: DELTA, text: "many" }]);
		} finally {
			act(() => cellDraftsOf(holder).forEach((draft) => dropDraft(holder, draft)));
		}
	});

	it("goes with the next undo", async () => {
		await begin();
		await step("grid", "undo");
		expect(said()).toEqual({ ...nowhere, grid: KEPT });
		await step("grid", "undo");
		expect([titles().includes("Fourth"), said()]).toEqual([false, nowhere]);
	});

	it("goes with the next undo also when that began before the message came", async () => {
		await begin();
		const tell = vi.spyOn(board, "say");
		act(() => {
			board.takeBack("undo");
			board.takeBack("undo");
		});
		await tick(1000);
		expect(tell.mock.calls).toEqual([[KEPT], [undefined]]);
		expect([rows().length, titles().includes("Fourth"), said()]).toEqual([9, false, nowhere]);
	});

	it("gives way to that of a step that is not possible, which goes with the next one", async () => {
		await begin();
		await step("grid", "undo");
		const canRedo = vi.spyOn(source.table.canRedo, "get").mockReturnValue(false);
		await step("page", "redo");
		expect(said()).toEqual({ ...nowhere, page: "There is nothing to redo, or it needs a connection." });
		canRedo.mockRestore();
		await step("grid", "redo");
		expect(said()).toEqual(nowhere);
	});

	it.each(PLACES)("is the only one that goes: another message in the %s stays", async (place) => {
		await begin();
		await step(place, "undo");
		expect(said()).toEqual({ ...nowhere, [place]: KEPT });
		const other = place === "page" ? "This is the first row." : "Nothing was pasted.";
		if (place === "grid") act(() => grid().say(other));
		else if (place === "board") act(() => board.say(other));
		else if (place === "menu") inShell = other;
		else {
			fireEvent.click(document.querySelector("[data-previous-row]")!);
			await tick(1000);
		}
		expect(said()).toEqual({ ...nowhere, [place]: other });
		await step(place === "grid" ? "menu" : "grid", "redo");
		expect(said()).toEqual({ ...nowhere, [place]: other });
	});
});

describe("the words for what an undo left out", () => {
	const table = { schema: { get: () => ({ columns: COLUMNS }) } } as unknown as TableSession;
	const by = (name: string) => ({ author: { kind: "agent" as const, agent: { sessionId: name, name } } });
	const OWNER = { author: { kind: "owner" as const } };
	const row = (part: "page" | "cells", author: Pick<RowRefusal, "author"> = {}): RowRefusal => ({
		op: 0,
		rowId: "row_a",
		code: "conflict",
		message: "Kept",
		part,
		...author,
	});
	const cell: RowRefusal = {
		op: 0,
		rowId: "row_b",
		columnId: "col_0",
		code: "conflict",
		message: "This cell was changed since",
		current: "Newer",
	};
	const column: RowRefusal = { op: 0, columnId: "col_9", code: "conflict", message: "The column was deleted since" };
	const older: RowRefusal = { op: 0, rowId: "row_a", code: "conflict", message: "This row was edited since it was added" };
	const [atlas, bob] = [by("Atlas"), by("Bob")];
	const times = (count: number, refusal: RowRefusal) => Array.from({ length: count }, () => refusal);

	it.each<[string, number, number | undefined, RowRefusal[], string]>([
		["a page", 2, 1, [row("page", atlas)], "Undone. 1 row kept: Atlas wrote on its page."],
		["the owner's own page", 2, 1, [row("page", OWNER)], "Undone. 1 row kept: you wrote on its page."],
		["the owner's own cell", 2, 1, [row("cells", OWNER)], "Undone. 1 row kept: you edited it."],
		["no author", 2, 1, [row("page")], "Undone. 1 row kept: somebody wrote on its page."],
		["several pages of one author", 1, 2, times(2, row("page", atlas)), "Undone. 2 rows kept: Atlas wrote on their pages."],
		["several cells of one author", 1, 2, times(2, row("cells", atlas)), "Undone. 2 rows kept: Atlas edited them."],
		["several authors", 1, 2, [row("page", atlas), row("page", bob)], "Undone. 2 rows kept: somebody wrote on their pages."],
		["several reasons", 1, 2, [row("cells", atlas), row("page", atlas)], "Undone. 2 rows kept: Atlas wrote in them."],
		["nothing undone", 0, 1, [row("page", atlas)], "Not undone. 1 row kept: Atlas wrote on its page."],
		["more than are named", 0, 1200, times(1000, row("cells", atlas)), "Not undone. 1,200 rows kept: somebody wrote in them."],
		[
			"one cell besides",
			3,
			1,
			[row("page", atlas), cell],
			"Undone, except for 1 cell. This cell was changed since. Task is now “Newer”. 1 row kept: Atlas wrote on its page.",
		],
		[
			"cells besides, and nothing undone",
			0,
			1,
			[cell, cell, row("page", OWNER)],
			"Not undone: 2 cells. The first: This cell was changed since. Task is now “Newer”. 1 row kept: you wrote on its page.",
		],
		["a column besides", 3, 1, [column, row("cells", atlas)], "Not changed: The column was deleted since. 1 row kept: Atlas edited it."],
		[
			"so many cells that no row is named",
			3,
			2,
			times(1000, cell),
			"Undone, except for at least 1,000 cells. The first: This cell was changed since. Task is now “Newer”. 2 rows kept: somebody wrote in them.",
		],
		["a row, from an older server", 2, undefined, [older], "Not changed: This row was edited since it was added."],
		["a cell, from an older server", 2, undefined, [cell], "Undone, except for 1 cell. This cell was changed since. Task is now “Newer”."],
	])("%s", (_, undone, kept, refused, words) => {
		const result = { changeId: "chg_1", undone, refused, ...(kept !== undefined && { kept }) };
		expect(leftOutText(table, "undo", result)).toBe(words);
	});
	it("a redo", () => {
		const refused = [row("page", atlas)];
		expect(leftOutText(table, "redo", { changeId: "chg_1", undone: 1, refused, kept: 1 })).toBe(
			"Redone. 1 row kept: Atlas wrote on its page.",
		);
		expect(leftOutText(table, "redo", { changeId: "chg_1", undone: 0, refused, kept: 1 })).toBe(
			"Not redone. 1 row kept: Atlas wrote on its page.",
		);
	});
});
