/** A comment on a range keeps the ids of its rows and columns: what is stored for which selection, and where a jump leads later. */
import type { DocAnchor } from "@pika/documents";
import { cellAnchor, rangeIdsOfAnchor, rangeOfAnchor, type TableOp, type TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOCUMENT_TOOLS } from "../../../packages/agent-modules/shared/document-tools";
import type { ModeHandle, ModeProps, ModeSelection, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { describeRows } from "../src/documents/modes/table/describe";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { closeRowPage, openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
let handle: ModeHandle | undefined;
let selected: ModeSelection | null = null;
const [notify, setSelection, activateThread, activateChange] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const page = () => q("[data-row-page]")?.getAttribute("data-row-page");
const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const caret = () => grid().rowAt(grid().state.selection.focus.row)?.id;
beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	closeRowPage(source.session);
	source.close();
	for (const mock of [notify, setSelection, activateThread, activateChange]) mock.mockClear();
	vi.useRealTimers();
});

async function open(view: Partial<TableView> = {}, rows = 40, shell: Partial<ModeShell> = {}) {
	selected = null;
	source = await openTestTable({ rows, view }, () => vi.advanceTimersByTimeAsync(0));
	const base: ModeShell = {
		readOnly: false,
		notify,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		showHistory: () => {},
		setSelection: (next) => {
			selected = next;
			setSelection(next);
		},
		activateThread,
		activateChange,
		bind: (next) => {
			handle = next;
			return () => {
				if (handle === next) handle = undefined;
			};
		},
		askAgent: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
	};
	tableStore(source.session).setState({ viewId: VIEW });
	const props = (more: Partial<ModeShell>): ModeProps => ({ session: source.session, shell: { ...base, ...shell, ...more } });
	render(<Canvas {...props({})} />);
	await tick(20);
}
const BOARD: Partial<TableView> = {
	type: "board",
	group: { columnId: "col_2", showEmptyGroups: true },
	columns: [{ columnId: "col_0" }, { columnId: "col_1" }],
};

const at = { quote: "", label: "" };
/** Presses a key in the root, so that the owner counts as having used the view. */
const use = async (row: number, col: number, kind: "cells" | "rows" | "columns" = "cells", to?: { row: number; col: number }) => {
	fireEvent.keyDown(field(), { key: "Shift" });
	act(() => void grid().press(kind, { row, col }, false));
	if (to) act(() => void grid().press(kind, to, true));
	await tick(20);
};
const reveal = async (anchor: Parameters<ModeHandle["reveal"]>[0]) => {
	const answer = Promise.resolve(handle!.reveal(anchor));
	await tick(100);
	return answer;
};

const ids = () => rangeIdsOfAnchor(selected!.anchor);
const n = (...rows: number[]) => rows.map(id);
const shownIds = () => {
	const { range, state } = grid();
	return {
		kind: state.selection.kind,
		rows: Array.from({ length: range.bottom - range.top + 1 }, (_, i) => grid().rowAt(range.top + i)?.id),
		columns: state.columns.slice(range.left, range.right + 1).map((column) => column.id),
	};
};
const change = async (...ops: TableOp[]) => {
	source.other(ops);
	await tick(1_200);
	// The rows of others come in when nothing is selected that holds them.
	if (tableStore(source.session).getState().grid) act(() => void grid().press("cells", { row: 0, col: 0 }, false));
	await tick(1_200);
};
const LESS = { columnId: "col_1", type: "number", op: "lt", value: 60 } as const;
const settings = (value: Partial<TableView>): TableOp => ({ op: "view.update", viewId: VIEW, settings: value }) as TableOp;
const everything = async () => {
	fireEvent.keyDown(field(), { key: "Shift" });
	fireEvent.keyDown(field(), { key: "a", ctrlKey: true });
	await tick(20);
};

describe("what a comment on a range stores", () => {
	it("has rows and columns for cells, rows alone for whole rows, columns alone for whole columns, and nothing for one place", async () => {
		await open();
		await use(1, 0, "cells", { row: 3, col: 1 });
		expect(ids()).toEqual({ rowIds: n(1, 2, 3), columnIds: ["col_0", "col_1"] });
		await use(4, 0, "cells", { row: 4, col: 1 });
		expect(ids()).toEqual({ rowIds: n(4), columnIds: ["col_0", "col_1"] });
		await use(1, 0, "rows", { row: 2, col: 0 });
		expect(ids()).toEqual({ rowIds: n(1, 2) });
		await use(0, 0, "columns", { row: 0, col: 1 });
		expect(ids()).toEqual({ columnIds: ["col_0", "col_1"] });
		await everything();
		expect(ids()).toEqual({ columnIds: ["col_0", "col_1", "col_2", "col_3", "col_4", "col_5", "col_6"] });
		for (const kind of ["cells", "rows", "columns"] as const) {
			await use(2, 1, kind);
			expect([kind, ids()]).toEqual([kind, undefined]);
		}
	});

	it("names the rows of whole columns when the view does not show all of them", async () => {
		await open({ filter: LESS });
		await use(0, 0, "columns", { row: 0, col: 1 });
		expect(ids()).toEqual({ rowIds: n(0, 1, 2, 3, 4, 5), columnIds: ["col_0", "col_1"] });
		await everything();
		expect(ids()!.rowIds).toEqual(n(0, 1, 2, 3, 4, 5));
	});
	it("does the same for a search and a quick filter", async () => {
		await open();
		for (const state of [{ search: "Task 3" }, { search: "", quickFilter: LESS }]) {
			act(() => tableStore(source.session).setState(state as never));
			await tick(900);
			await use(0, 0, "columns", { row: 0, col: 1 });
			expect(ids()!.rowIds).toEqual(Array.from({ length: grid().size.rows }, (_, i) => grid().rowAt(i)!.id));
			expect(grid().size.rows).toBeLessThan(40);
		}
	});
	it("stores no range when a narrowed view has rows that are not loaded, or folded groups", async () => {
		await open({ filter: { ...LESS, op: "gte", value: 0 } as never }, 3000);
		await use(0, 0, "columns", { row: 0, col: 1 });
		if (grid().size.rows > 500) expect(ids()).toBeUndefined();
		cleanup();
		source.close();
		await open({ group: { columnId: "col_2" } });
		await use(0, 0, "columns", { row: 0, col: 1 });
		// Grouped, but nothing is folded: all rows.
		expect(ids()).toEqual({ columnIds: ["col_0", "col_1"] });
		await change(settings({ group: { columnId: "col_2", collapsed: [grid().state.lines.blocks[0]!.group!.key] } }));
		expect(grid().state.lines.visible).toBeLessThan(grid().size.rows);
		await use(0, 0, "columns", { row: 0, col: 1 });
		expect(ids()).toBeUndefined();
		await everything();
		expect(ids()).toBeUndefined();
	});
	it("names only the shown columns of cells, and none for whole rows, which are the records", async () => {
		await open({ columns: [{ columnId: "col_0" }, { columnId: "col_1", hidden: true }, { columnId: "col_2" }] });
		await use(1, 0, "cells", { row: 2, col: 1 });
		expect(ids()).toEqual({ rowIds: n(1, 2), columnIds: ["col_0", "col_2"] });
		await everything();
		expect(ids()!.columnIds).not.toContain("col_1");
		await use(1, 0, "rows", { row: 2, col: 0 });
		expect(ids()).toEqual({ rowIds: n(1, 2) });
	});

	it("stores all of the ids or none: not for rows that never were loaded, nor for more than an anchor holds", async () => {
		await open({}, 3000);
		await use(1, 0, "cells", { row: 2500, col: 1 });
		expect([ids(), rangeOfAnchor(selected!.anchor)]).toEqual([undefined, selected!.label]);
		await use(0, 0, "cells", { row: 59, col: 1 });
		expect(ids()!.rowIds).toHaveLength(60);
		// Ids of real tables are longer than those of the tests.
		const many = Array.from({ length: 300 }, (_, i) => `row_${String(i).padStart(22, "0")}`);
		const view = { id: VIEW, name: "Tests", type: "table", columns: [] } as unknown as TableView;
		const shown = { schema: source.table.schema.get()!, view, query: undefined };
		const rows = many.slice(0, 20).map((rowId) => ({ id: rowId, cells: {} }));
		const described = (count: number) => describeRows(shown, rows, undefined, count, 1, many.slice(0, count)).anchor;
		expect(rangeIdsOfAnchor(described(100))!.rowIds).toHaveLength(100);
		expect(rangeIdsOfAnchor(described(300))).toBeUndefined();
		expect(rangeOfAnchor(described(300))).toBe("300 rows, from row 1, view “Tests”");
	});

	it("keeps the same ids while the rows are scrolled away, so that nothing is told again", async () => {
		await open({}, 3000);
		await use(1, 0, "cells", { row: 3, col: 1 });
		setSelection.mockClear();
		act(() => grid().setViewport({ ...grid().state.viewport, top: 2_000 * ROW_HEIGHT }));
		await tick(600);
		expect(grid().rowAt(2)).toBeUndefined();
		expect(setSelection).not.toHaveBeenCalled();
		expect(ids()!.rowIds).toEqual(n(1, 2, 3));
	});

	it("has every card that is selected on a board", async () => {
		await open(BOARD);
		const cards = [...document.querySelectorAll<HTMLElement>("[data-card]")].slice(0, 3);
		fireEvent.pointerDown(cards[0]!);
		fireEvent.click(cards[0]!);
		for (const card of cards.slice(1)) fireEvent.click(card, { ctrlKey: true, metaKey: true });
		await tick(50);
		expect([...ids()!.rowIds!].sort()).toEqual(cards.map((card) => card.dataset.card!).sort());
		expect(ids()!.columnIds).toBeUndefined();
	});
});

describe("a jump to a comment on a range", () => {
	/** Comments on the cells of rows 3 to 5 in the first two columns, and goes elsewhere. */
	const comment = async (kind: "cells" | "rows" | "columns" = "cells") => {
		await use(3, 0, kind, { row: 5, col: 1 });
		const { anchor } = selected!;
		expect(rangeIdsOfAnchor(anchor)).toBeDefined();
		await use(0, 1);
		return anchor;
	};
	const was = "This comment was on: Task to Estimate, 3 rows, from row 4, view “Tests”.";
	const said = () => notify.mock.calls.map(([text]) => text as string);
	const whole = async (anchor: DocAnchor) => {
		expect(await reveal(anchor)).toBe(true);
		await tick(600);
		expect(said()).toEqual([]);
		return shownIds();
	};
	const first = async (anchor: DocAnchor, reason: string, what = "Only the first cell is selected.", about = was) => {
		expect(await reveal(anchor)).toBe(true);
		await tick(600);
		expect(said()).toEqual([`${what} ${reason} ${about}`]);
	};

	it.each(["cells", "rows", "columns"] as const)("selects the whole range of %s, and says nothing", async (kind) => {
		await open();
		const anchor = await comment(kind);
		const now = await whole(anchor);
		expect(now.kind).toBe(kind);
		if (kind !== "columns") expect(now.rows).toEqual(n(3, 4, 5));
		if (kind !== "rows") expect(now.columns).toEqual(["col_0", "col_1"]);
		expect(document.activeElement).toBe(field());
		expect(rangeIdsOfAnchor(selected!.anchor)).toEqual(rangeIdsOfAnchor(anchor));
	});
	it("finds the same rows after a sort and a move of all of them, in another order and with the columns turned round", async () => {
		await open();
		const anchor = await comment();
		await change(
			settings({
				sorts: [{ columnId: "col_1", direction: "desc" }],
				columns: ["col_2", "col_1", "col_0"].map((columnId) => ({ columnId })),
			}),
		);
		const now = await whole(anchor);
		expect(now).toEqual({ kind: "cells", rows: n(5, 4, 3), columns: ["col_1", "col_0"] });
	});
	it("finds rows that are not loaded", async () => {
		await open({}, 3000);
		const anchor = await comment();
		await change({ op: "rows.move", rowIds: n(3, 4, 5), place: { after: id(2500), before: id(2501) } });
		expect(grid().query.rows.get().byId(id(4))).toBeUndefined();
		expect((await whole(anchor)).rows).toEqual(n(3, 4, 5));
		expect(grid().range.top).toBeGreaterThan(2400);
	});

	it("selects only the first cell when rows moved apart or another one came between them", async () => {
		await open();
		const anchor = await comment();
		await change({ op: "rows.insert", rows: [{ rowId: "row_between", cells: {} }], place: { after: id(3), before: id(4) } });
		await first(anchor, "Its rows are not next to each other in this view.");
		expect(shownIds()).toMatchObject({ rows: n(3), columns: ["col_0"] });
		notify.mockClear();
		await change({ op: "rows.move", rowIds: n(4), place: { after: id(20), before: id(21) } });
		await first(anchor, "Its rows are not next to each other in this view.");
	});
	it("does so for rows that are far apart and not loaded", async () => {
		await open({}, 3000);
		const anchor = await comment();
		await change({ op: "rows.move", rowIds: n(4), place: { after: id(2500), before: id(2501) } });
		await first(anchor, "Its rows are not next to each other in this view.");
	});
	it("does so when columns are hidden or apart, or a filter hides rows", async () => {
		await open();
		const anchor = await comment();
		await change(settings({ columns: ["col_0", "col_2", "col_1"].map((columnId) => ({ columnId })) }));
		await first(anchor, "Its columns are not next to each other in this view.");
		notify.mockClear();
		await change(settings({ columns: [{ columnId: "col_0" }, { columnId: "col_1", hidden: true }] }));
		await first(anchor, "This view hides some of its columns.");
		notify.mockClear();
		await change(settings({ columns: ["col_0", "col_1"].map((columnId) => ({ columnId })), filter: { ...LESS, value: 50 } as never }));
		await first(anchor, "This view hides some of its rows.");
		expect(shownIds().rows).toEqual(n(3));
	});
	it("selects whole columns only where the view shows all rows", async () => {
		await open();
		const anchor = await comment("columns");
		await change(settings({ filter: LESS }));
		await first(
			anchor,
			"This view does not show all rows.",
			"Only the first column is selected.",
			"This comment was on: Task to Estimate, 2 columns, view “Tests”.",
		);
	});

	it("says how many rows and columns are deleted, and goes to one that is left", async () => {
		await open();
		const anchor = await comment();
		await change({ op: "rows.delete", rowIds: n(4) });
		await first(anchor, "1 of its 3 rows is deleted.");
		notify.mockClear();
		await change({ op: "rows.delete", rowIds: n(3) });
		await first(anchor, "2 of its 3 rows are deleted.", "Only the first cell that is left is selected.");
		expect(shownIds()).toMatchObject({ rows: n(5), columns: ["col_0"] });
		notify.mockClear();
		await change({ op: "column.delete", columnId: "col_1" });
		await first(anchor, "2 of its 3 rows are deleted. 1 of its 2 columns is deleted.", "Only the first cell that is left is selected.");
		notify.mockClear();
		await change({ op: "rows.delete", rowIds: n(5) });
		expect(await reveal(anchor)).toBe(false);
		expect(notify).not.toHaveBeenCalled();
	});

	it("selects the cards on a board, and says that they are more than the cells", async () => {
		await open();
		const [cells, rows] = [await comment(), await comment("rows")];
		cleanup();
		await change(settings({}));
		source.other([
			{
				op: "view.add",
				view: {
					...source.table.schema.get()!.views.find((view) => view.id === VIEW)!,
					...BOARD,
					id: "viw_board",
					name: "Board",
				} as TableView,
			},
		]);
		await tick(900);
		tableStore(source.session).setState({ viewId: "viw_board" });
		render(
			<Canvas
				session={source.session}
				shell={{
					...({
						readOnly: false,
						threads: [],
						changes: [],
						pending: [],
						activeChange: null,
						layoutChanged: () => {},
					} as unknown as ModeShell),
					notify,
					setSelection,
					bind: (next) => ((handle = next), () => {}),
				}}
			/>,
		);
		await tick(300);
		const { board } = tableStore(source.session).getState();
		expect(await reveal(rows)).toBe(true);
		expect([...board!.state.selected.keys()].sort()).toEqual(n(3, 4, 5));
		expect(said()).toEqual([]);
		await reveal(cells);
		expect([...board!.state.selected.keys()].sort()).toEqual(n(3, 4, 5));
		expect(said()).toEqual([`The cards of these cells are selected. ${was}`]);
	});
	it("opens the page of the first row as before when a page is open", async () => {
		await open();
		const anchor = await comment();
		act(() => openRowPage(source.session, id(8)));
		await tick(50);
		await reveal(anchor);
		expect(page()).toBe(id(3));
		expect(said()).toEqual([`Only the page of the first row is open. ${was}`]);
	});

	it("is not slowed by a very large selection", async () => {
		await open({}, 3000);
		await use(1, 0, "cells", { row: 3, col: 1 });
		const read = vi.spyOn(grid().query.rows.get(), "at");
		const calls = (row: number) => {
			act(() => void grid().press("cells", { row, col: 1 }, true));
			read.mockClear();
			grid().described();
			return read.mock.calls.length;
		};
		expect(calls(2_990)).toBeLessThan(60);
	});
	it("neither says nor selects anything when the owner or another jump was faster", async () => {
		await open({}, 3000);
		const anchor = await comment();
		await change({ op: "rows.move", rowIds: n(4), place: { after: id(2500), before: id(2501) } });
		source.memory.setDelay(100);
		void handle!.reveal(anchor);
		await tick(30);
		act(() => void grid().press("cells", { row: 9, col: 2 }, false));
		const mine = caret();
		await tick(3_000);
		expect([caret(), grid().state.selection.focus.col, said()]).toEqual([mine, 2, []]);
		void handle!.reveal(anchor);
		await tick(30);
		void handle!.reveal(cellAnchor(id(7), "col_1", at));
		await tick(3_000);
		expect([caret(), said()]).toEqual([id(7), []]);
	});
	it("selects what it can find without a connection, and is honest about the rest", async () => {
		await open({}, 3000);
		const anchor = await comment();
		source.net.setOnline(false);
		await tick(50);
		expect((await whole(anchor)).rows).toEqual(n(3, 4, 5));
		const some = { ...anchor, data: { ...(anchor.data as object), range: { rowIds: n(3, 2000), columnIds: ["col_0"] } } } as DocAnchor;
		await first(some, "The rest of it could not be found.");
	});

	it("gives an agent exactly the selected ids, also after a sort, and those of deleted rows apart", async () => {
		await open();
		await use(3, 0, "cells", { row: 5, col: 1 });
		const agent = { sessionId: "s-ada", name: "Ada" };
		const thread = source.session.createThread(selected!.anchor, "Round these");
		await tick(1_000);
		const sending = source.session.sendThreads({ threadIds: [thread.id], to: agent });
		await tick(1_000);
		await sending;
		const read = () =>
			source.memory.tableAgent(agent).comments("doc_table") as unknown as { threads: { place: string; rangeIds: object }[] };
		expect(read().threads[0]!.rangeIds).toEqual({ rows: n(3, 4, 5), columns: ["col_0", "col_1"] });
		await change(settings({ sorts: [{ columnId: "col_1", direction: "desc" }] }));
		expect(read().threads[0]!.rangeIds).toEqual({ rows: n(3, 4, 5), columns: ["col_0", "col_1"] });
		const tool = DOCUMENT_TOOLS.find(({ name }) => name === "document_comments")!;
		expect(tool.format(JSON.parse(JSON.stringify(read())), {})).toContain(
			`By id it is on rows ${n(3, 4, 5).join(" ")}, and columns col_0 col_1.`,
		);
		await change({ op: "rows.delete", rowIds: n(4) });
		expect(read().threads[0]!.rangeIds).toEqual({ rows: n(3, 5), columns: ["col_0", "col_1"], deletedRows: n(4) });
	});
});
