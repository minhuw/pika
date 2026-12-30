import type { TableRow, ViewSettings } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Board, type BoardController } from "../src/documents/modes/table/board";
import { gapAt, listAt, listOffsets, stepGap } from "../src/documents/modes/table/board/layout";
import { COLUMNS, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
let board: BoardController;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const STATUS = COLUMNS[2]!.id;
const GROUP: Partial<ViewSettings> = {
	group: { columnId: STATUS, showEmptyGroups: true },
	columns: [{ columnId: "col_0" }, { columnId: "col_1" }],
};

beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(900);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
});
afterEach(() => {
	cleanup();
	source?.close();
	notify.mockClear();
	vi.useRealTimers();
});
async function open(view: Partial<ViewSettings> = GROUP, rows = 60) {
	source = await openTestTable({ rows, view: { ...view } }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "view.update", viewId: VIEW, settings: {} }]);
	render(
		<Board
			session={source.session}
			shell={{ readOnly: false, notify }}
			viewId={VIEW}
			onReady={(next) => {
				if (next) board = next;
			}}
		/>,
	);
	await tick();
	await tick();
}
const lists = () => board.state.lists;
const cards = (key: string): TableRow[] => (board.state.drawn.get(key) ?? []).flatMap(({ row }) => (row ? [row] : []));
const key = (name: string, init: KeyboardEventInit = {}) =>
	act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
const clickCard = (rowId: string, init: MouseEventInit = {}) =>
	act(async () => {
		const card = q(`[data-card="${rowId}"]`)!;
		card.focus();
		fireEvent.click(card, init);
	});
const said = () => q("[data-announcement]")!.textContent;
const notice = () => q("[data-notice]")?.textContent;
const edits = () => vi.spyOn(source.table, "edit");

describe("layout", () => {
	it("finds columns, gaps, and the next place without the cards that move", () => {
		const list = { key: "a", value: null, count: 3, collapsed: false, known: true };
		const offsets = listOffsets([list, { ...list, collapsed: true }, list]);
		expect(offsets).toEqual([16, 300, 356, 640]);
		expect([0, 299, 340, 5000].map((x) => listAt(offsets, x))).toEqual([0, 1, 1, 2]);
		expect([0, 200, 320, 330, 5000].map((x) => gapAt(offsets, x))).toEqual([0, 1, 1, 2, 3]);
		const own = (i: number) => i === 2;
		expect(stepGap(2, true, 5, own)).toBe(4);
		expect(stepGap(4, false, 5, own)).toBe(3);
		expect(stepGap(3, false, 5, own)).toBe(1);
		expect(stepGap(5, true, 5, own)).toBe(5);
		expect(stepGap(0, false, 5, own)).toBe(0);
	});
});

describe("board", () => {
	it("draws a column per option and one for empty values, with counts, and folds a column", async () => {
		await open();
		expect(lists().map((list) => board.nameOf(list))).toEqual([
			"Not started",
			"In progress",
			"进行中",
			"Waiting for review",
			"Done",
			"已完成",
			"Blocked",
			"No Status",
		]);
		expect(lists().reduce((sum, list) => sum + list.count, 0)).toBe(60);
		const [first] = lists();
		await act(async () => void fireEvent.click(q(`[data-column="${first!.key}"] [data-toggle-column]`)!));
		await tick();
		expect(lists()[0]!.collapsed).toBe(true);
		expect(source.table.schema.get()!.views.find((view) => view.id === VIEW)!.group!.collapsed).toEqual([first!.key]);
	});

	it("asks for a column when the view has none, without those that cannot group", async () => {
		await open({});
		const offered = [...document.querySelectorAll("[data-group-by]")].map((item) => item.textContent);
		expect(offered[0]).toBe("Status");
		expect(offered).not.toContain("Tags");
		expect(offered).not.toContain("Source");
		await act(async () => void fireEvent.click(q(`[data-group-by="${STATUS}"]`)!));
		await tick();
		await tick();
		expect(lists()).toHaveLength(8);
	});

	it("shows the first card again when its move is undone, in a column that is at its top", async () => {
		await open(GROUP, 1000);
		const [from] = lists();
		const [card] = cards(from!.key);
		await clickCard(card!.id);
		await key(" ");
		await key("ArrowRight");
		await key("Enter");
		await tick();
		expect(cards(from!.key)[0]!.id).not.toBe(card!.id);
		await key("z", { ctrlKey: true });
		await tick();
		expect(cards(from!.key)[0]!.id).toBe(card!.id);
		expect(board.state.tops.get(from!.key) ?? 0).toBe(0);
	});

	it("moves a card to another column by keyboard as one edit that names both neighbours, and undoes it in one step", async () => {
		await open();
		const [from, to] = lists();
		const [, card] = cards(from!.key);
		const target = cards(to!.key);
		await clickCard(card!.id);
		const edit = edits();
		await key(" ");
		expect(said()).toContain("picked up, Not started, position 2 of");
		await key("ArrowRight");
		expect(said()).toContain("In progress, position 2 of");
		expect(q("[data-drop-line]")).not.toBeNull();
		await key("Enter");
		expect(edit.mock.calls).toEqual([
			[[{ op: "rows.move", rowIds: [card!.id], place: { after: target[0]!.id, before: target[1]!.id }, set: { [STATUS]: to!.value } }]],
		]);
		expect(cards(to!.key)[1]!.id).toBe(card!.id);
		await tick();
		expect(cards(to!.key)[1]!.id).toBe(card!.id);
		expect((document.activeElement as HTMLElement).dataset.card).toBe(card!.id);
		await key("z", { ctrlKey: true });
		await tick();
		expect(cards(from!.key)[1]!.id).toBe(card!.id);
		expect(source.table.canUndo.get()).toBe(false);
	});

	it("moves several cards within a column, and Escape leaves everything as it was", async () => {
		await open();
		const key0 = lists()[0]!.key;
		const before = cards(key0).map((row) => row.id);
		await clickCard(before[0]!);
		await clickCard(before[1]!, { ctrlKey: true });
		const edit = edits();
		await key(" ");
		await key("ArrowDown");
		await key("Escape");
		expect(edit).not.toHaveBeenCalled();
		await key(" ");
		await key("ArrowDown");
		await key("Enter");
		expect(edit.mock.calls[0]![0]).toEqual([
			{ op: "rows.move", rowIds: before.slice(0, 2), place: { after: before[2], before: before[3] } },
		]);
		await tick();
		expect(
			cards(key0)
				.map((row) => row.id)
				.slice(0, 4),
		).toEqual([before[2], before[0], before[1], before[3]]);
	});

	it("says why a sorted column cannot be arranged, and still moves between columns", async () => {
		await open({ ...GROUP, sorts: [{ columnId: "col_1", direction: "asc" }] });
		const [from, to] = lists();
		const [card] = cards(from!.key);
		await clickCard(card!.id);
		await key(" ");
		await key("ArrowDown");
		expect(notice()).toContain("sorted by Estimate");
		await key("ArrowRight");
		await key("Enter");
		await tick();
		await tick();
		expect(cards(to!.key).some((row) => row.id === card!.id)).toBe(true);
		const values = cards(to!.key).map((row) => row.cells.col_1 as number);
		expect(values).toEqual([...values].sort((a, b) => a - b));
	});

	it("takes no card into a column whose value is filled in automatically", async () => {
		source = await openTestTable(
			{
				rows: 10,
				columns: [...COLUMNS, { id: "col_by", name: "Created by", type: "created_by", options: {} }],
				view: { group: { columnId: "col_by" }, columns: [] },
			},
			() => vi.advanceTimersByTimeAsync(0),
		);
		render(
			<Board
				session={source.session}
				shell={{ readOnly: false, notify }}
				viewId={VIEW}
				onReady={(next) => {
					if (next) board = next;
				}}
			/>,
		);
		await tick();
		await tick();
		expect(q("[data-new-card]")).toBeNull();
		await clickCard(cards(lists()[0]!.key)[0]!.id);
		await key(" ");
		await key("ArrowRight");
		expect(notice()).toContain("filled in automatically");
	});

	it("makes a card in the column and writes a Chinese title once, however long the pauses", async () => {
		await open();
		const list = lists()[1]!;
		const edit = edits();
		await act(async () => void fireEvent.click(q(`[data-column="${list.key}"] [data-new-card]`)!));
		await tick();
		const field = document.activeElement as HTMLTextAreaElement;
		expect(field.dataset.valueInput).toBe("open");
		expect(edit.mock.calls[0]![0]).toMatchObject([{ op: "rows.insert", rows: [{ cells: { [STATUS]: list.value } }] }]);
		fireEvent.compositionStart(field);
		for (const text of ["z", "zhong", "zhongwen"]) {
			field.value = text;
			fireEvent.input(field, { isComposing: true });
			fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
			await tick(900);
		}
		expect(edit).toHaveBeenCalledTimes(1);
		expect(board.state.composing).toBe(true);
		field.value = "中文";
		fireEvent.compositionEnd(field, { data: "中文" });
		expect(edit).toHaveBeenCalledTimes(1);
		await key("Enter");
		expect(edit).toHaveBeenCalledTimes(2);
		const { rowId } = board.state.focus!;
		expect(edit.mock.calls[1]![0]).toEqual([{ op: "cells.set", rows: [{ rowId, cells: { col_0: "中文" } }] }]);
		await tick();
		expect(source.seen(rowId, "col_0")).toBe("中文");
		expect((document.activeElement as HTMLElement).dataset.card).toBe(rowId);
	});

	it("holds the changes of others while a card is carried, and applies them after it", async () => {
		await open();
		const [from, to] = lists();
		const [card, second] = cards(from!.key);
		await clickCard(card!.id);
		await key(" ");
		source.other([
			{ op: "rows.insert", rows: [{ rowId: "row_theirs", cells: { col_0: "Theirs", [STATUS]: from!.value } }], place: "start" },
		]);
		await tick(1_000);
		expect(
			cards(from!.key)
				.slice(0, 2)
				.map((row) => row.id),
		).toEqual([card!.id, second!.id]);
		expect(q("[data-waiting]")?.textContent).toBe("1 change waiting");
		await key("ArrowRight");
		await key("Enter");
		await tick(1_000);
		expect(cards(from!.key)[0]!.id).toBe("row_theirs");
		expect(cards(to!.key).some((row) => row.id === card!.id)).toBe(true);
		expect(q("[data-waiting]")).toBeNull();
	});

	it("takes a refused move back and says why", async () => {
		await open();
		const [from, to] = lists();
		// Not the first one: the session shows its move only with the answer (packages/documents, `#trim`).
		const [, card] = cards(from!.key);
		await clickCard(card!.id);
		source.refuseNext("Not today");
		source.memory.setDelay(20);
		await key(" ");
		await key("ArrowRight");
		await key("Enter");
		expect(cards(to!.key).some((row) => row.id === card!.id)).toBe(true);
		await tick(100);
		expect(cards(from!.key)[1]!.id).toBe(card!.id);
		expect(notice()).toContain("Not today");
	});

	it("moves a column through the order of the options", async () => {
		await open();
		const names = () =>
			lists()
				.map((list) => board.nameOf(list))
				.slice(0, 3);
		await act(
			async () =>
				void fireEvent.keyDown(q(`[data-column="${lists()[0]!.key}"] [data-toggle-column]`)!, { key: "ArrowRight", altKey: true }),
		);
		await tick();
		await tick();
		expect(names()).toEqual(["In progress", "Not started", "进行中"]);
	});

	it("draws only the cards on screen of a long column", async () => {
		await open(GROUP, 4_000);
		expect(document.querySelectorAll("[data-card]").length).toBeLessThan(90);
		const row = cards(lists()[0]!.key)[0]!;
		await clickCard(row.id);
		await key("End");
		await tick();
		await tick();
		expect(board.state.focus!.index).toBe(lists()[0]!.count - 1);
		expect((document.activeElement as HTMLElement).dataset.card).toBe(board.state.focus!.rowId);
	});
});
