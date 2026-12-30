import type { GroupHeader, TableColumn, TableSchema, TableView } from "@pika/documents/table";
import { describe, expect, it } from "vitest";
import { parseTsv, toTsv } from "../src/documents/modes/table/clipboard";
import { shownColumns, viewColumns, withMovedColumn, withViewColumn } from "../src/documents/modes/table/columns";
import {
	columnAt,
	columnOffsets,
	dropIndex,
	GUTTER_WIDTH,
	HEADER_HEIGHT,
	ROW_HEIGHT,
	rowShift,
	SUMMARY_HEIGHT,
	scrollToCell,
	shiftInside,
	visibleColumns,
	visibleLines,
	widen,
} from "../src/documents/modes/table/geometry";
import { atLine, isShown, lineOfRow, linesOf, ordinalOf, rowOfOrdinal, spansOf } from "../src/documents/modes/table/lines";
import { commandOf, move, step, target } from "../src/documents/modes/table/movement";
import { filterOptions, optionsOf } from "../src/documents/modes/table/options";
import { orderDecision, waitingText } from "../src/documents/modes/table/order";
import { linesToLoad, Speed } from "../src/documents/modes/table/prefetch";
import {
	cellCount,
	extendTo,
	followIndex,
	rangeOf,
	selectAll,
	selectCell,
	selectColumn,
	selectRow,
	shiftIndex,
} from "../src/documents/modes/table/selection";
import { editableIn, planPaste } from "../src/documents/modes/table/transfer";

const size = { rows: 100, cols: 5 };
const column = (type: string, id = type): TableColumn =>
	({
		id,
		name: id,
		type,
		options: type.includes("select")
			? {
					options: [
						{ id: "a", name: "Open", color: "gray" },
						{ id: "b", name: "进行中", color: "blue" },
						{ id: "c", name: "Red, green", color: "red" },
					],
				}
			: {},
	}) as TableColumn;

describe("an open field", () => {
	it("stays where its cell begins while it fits, and slides back only as far as it has to", () => {
		expect(shiftInside(100, 28, 28, 500)).toBe(0);
		expect(shiftInside(100, 400, 28, 500)).toBe(0);
		expect(shiftInside(460, 48, 28, 500)).toBe(-8);
		expect(shiftInside(472, 240, 28, 500)).toBe(-212);
	});
	it("never leaves its cell, also when that is cut or scrolled away", () => {
		expect(shiftInside(490, 48, 28, 500)).toBe(-20);
		expect(shiftInside(900, 240, 28, 500)).toBe(-212);
		expect(shiftInside(-300, 240, 28, 500)).toBe(0);
		expect(shiftInside(490, 28, 28, 500)).toBe(0);
	});
	it("ends in the area and begins in it, for every size up to that of the area", () => {
		for (let start = 0; start <= 472; start += 4)
			for (let size = 28; size <= 500; size += 4) {
				const at = start + shiftInside(start, size, 28, 500);
				expect(at >= 0 && at + size <= 500 && at <= start && at + size >= start + 28).toBe(true);
			}
	});
});

describe("order decision", () => {
	const idle = { editing: false, composing: false, dragging: false, selectedCells: 1 };
	it("holds while a moving row would take something away, and only then", () => {
		expect(orderDecision(idle)).toBe("apply");
		expect(orderDecision({ ...idle, selectedCells: 0 })).toBe("apply");
		for (const patch of [{ editing: true }, { composing: true }, { dragging: true }, { selectedCells: 2 }])
			expect(orderDecision({ ...idle, ...patch })).toBe("hold");
	});
	it("names what waits", () => {
		expect(waitingText({ count: 1, atLeast: false })).toBe("1 change waiting");
		expect(waitingText({ count: 3, atLeast: false })).toBe("3 changes waiting");
		expect(waitingText({ count: 1000, atLeast: true })).toBe("1000+ changes waiting");
	});
});

describe("selection", () => {
	it("extends from the anchor in every direction", () => {
		const up = extendTo(selectCell({ row: 5, col: 3 }), { row: 2, col: 1 });
		expect(rangeOf(up, size)).toEqual({ top: 2, bottom: 5, left: 1, right: 3 });
		expect(cellCount(rangeOf(up, size))).toBe(12);
	});
	it("spans whole rows, whole columns, and everything", () => {
		expect(rangeOf(extendTo(selectRow(3), { row: 4, col: 0 }), size)).toEqual({ top: 3, bottom: 4, left: 0, right: 4 });
		expect(rangeOf(selectColumn(2), size)).toEqual({ top: 0, bottom: 99, left: 2, right: 2 });
		expect(cellCount(rangeOf(selectAll(selectCell({ row: 1, col: 1 })), size))).toBe(500);
		expect(cellCount(rangeOf(selectColumn(0), { rows: 0, cols: 5 }))).toBe(0);
	});
	it("knows a removed row from a moved one", () => {
		expect(followIndex(4, [{ index: 4, removed: 1, inserted: 0 }])).toBeNull();
		expect(
			followIndex(5, [
				{ index: 4, removed: 1, inserted: 0 },
				{ index: 0, removed: 0, inserted: 2 },
			]),
		).toBe(6);
	});
	it("follows splices, each counted after the earlier ones", () => {
		expect(shiftIndex(10, [{ index: 2, removed: 0, inserted: 3 }])).toBe(13);
		expect(shiftIndex(10, [{ index: 10, removed: 0, inserted: 1 }])).toBe(11);
		expect(shiftIndex(10, [{ index: 11, removed: 4, inserted: 0 }])).toBe(10);
		expect(shiftIndex(10, [{ index: 8, removed: 5, inserted: 0 }])).toBe(8);
		expect(
			shiftIndex(10, [
				{ index: 0, removed: 5, inserted: 0 },
				{ index: 4, removed: 0, inserted: 2 },
			]),
		).toBe(7);
	});
});

describe("movement", () => {
	const press = { shiftKey: false, altKey: false, mod: false };
	it("stops at the edges and jumps with Cmd", () => {
		expect(target({ row: 0, col: 0 }, "up", size, 10)).toEqual({ row: 0, col: 0 });
		expect(target({ row: 95, col: 2 }, "pageDown", size, 10)).toEqual({ row: 99, col: 2 });
		expect(commandOf({ ...press, key: "ArrowDown", mod: true })).toEqual({ type: "move", motion: "bottom", extend: false });
		expect(commandOf({ ...press, key: "ArrowRight", mod: true, shiftKey: true })).toEqual({ type: "move", motion: "last", extend: true });
		expect(commandOf({ ...press, key: "Home", mod: true })).toEqual({ type: "move", motion: "start", extend: false });
	});
	it("extends with Shift and collapses without", () => {
		const two = move(selectCell({ row: 1, col: 1 }), "down", true, size, 10);
		expect(two).toMatchObject({ anchor: { row: 1, col: 1 }, focus: { row: 2, col: 1 } });
		expect(move(two, "right", false, size, 10)).toEqual(selectCell({ row: 2, col: 2 }));
	});
	it("goes on in the next row with Tab", () => {
		expect(step({ row: 0, col: 4 }, false, size)).toEqual({ row: 1, col: 0 });
		expect(step({ row: 1, col: 0 }, true, size)).toEqual({ row: 0, col: 4 });
		expect(step({ row: 99, col: 4 }, false, size)).toEqual({ row: 99, col: 4 });
	});
	it("leaves characters and unknown shortcuts alone", () => {
		expect(commandOf({ ...press, key: "a" })).toBeUndefined();
		expect(commandOf({ ...press, key: "c", mod: true })).toBeUndefined();
		expect(commandOf({ ...press, key: "ArrowLeft", altKey: true })).toBeUndefined();
	});
});

describe("geometry", () => {
	const offsets = columnOffsets([200, 100, 100, 100, 100]);
	const viewport = { top: 0, left: 0, width: 456, height: HEADER_HEIGHT + SUMMARY_HEIGHT + 5 * ROW_HEIGHT };
	it("finds columns and the visible spans", () => {
		expect(offsets).toEqual([GUTTER_WIDTH, 256, 356, 456, 556, 656]);
		expect([columnAt(offsets, 0), columnAt(offsets, 256), columnAt(offsets, 9999)]).toEqual([0, 1, 4]);
		expect(visibleColumns(offsets, { ...viewport, left: 100 }, 0)).toEqual({ from: 2, to: 5 });
		expect(visibleLines({ ...viewport, top: 16 }, 100)).toEqual({ from: 0, to: 6 });
		expect(visibleLines({ ...viewport, top: 99_999 }, 3)).toEqual({ from: 3, to: 3 });
		expect(widen({ from: 10, to: 20 }, 100, 6, 4)).toEqual({ from: 4, to: 28 });
	});
	it("scrolls no further than needed, and not below the frozen column", () => {
		expect(scrollToCell(viewport, offsets, 2, 1)).toEqual({ top: 0, left: 0 });
		expect(scrollToCell(viewport, offsets, 5, 3)).toEqual({ top: ROW_HEIGHT, left: 100 });
		expect(scrollToCell({ ...viewport, top: 10 * ROW_HEIGHT, left: 150 }, offsets, 3, 1)).toEqual({ top: 3 * ROW_HEIGHT, left: 0 });
		expect(scrollToCell({ ...viewport, left: 150 }, offsets, 0, 0)).toEqual({ top: 0, left: 150 });
	});
	it("keeps the view on its rows, and does not follow one that was moved away", () => {
		const before = ["a", "b", "c", "d"].map((rowId, i) => ({ rowId, index: 50 + i }));
		const after = (indexes: (number | null)[]) => before.map(({ rowId }, i) => ({ rowId, index: indexes[i]! }));
		expect(rowShift(before, after([52, 53, 54, 55]))).toBe(2);
		expect(rowShift(before, after([50, 52, 53, 54]))).toBe(0);
		expect(rowShift(before, after([null, 49, 50, 51]))).toBe(-2);
		expect(rowShift(before, after([199, 50, 51, 52]))).toBe(-1);
		expect(rowShift(before, after([null, null, 90, null]))).toBe(38);
		expect(rowShift(before, after([null, null, null, null]))).toBe(0);
		expect(rowShift(before, after([50, 51, 60, 53]), "c")).toBe(8);
	});
	it("drops a column into the nearer gap, never before the frozen one", () => {
		expect([dropIndex(offsets, 10), dropIndex(offsets, 370), dropIndex(offsets, 440), dropIndex(offsets, 900)]).toEqual([1, 2, 3, 5]);
	});
});

describe("clipboard", () => {
	it("reads what Excel and Google Sheets write", () => {
		expect(parseTsv("a\tb\r\nc\td\r\n")).toEqual([
			["a", "b"],
			["c", "d"],
		]);
		expect(parseTsv('"two\nlines"\t"a ""quoted"" word\there"\nnext\t')).toEqual([
			["two\nlines", 'a "quoted" word\there'],
			["next", ""],
		]);
		expect(parseTsv('"so called" fact\tplain "quotes"')).toEqual([['"so called" fact', 'plain "quotes"']]);
		expect(parseTsv('"never closed\tx')).toEqual([['"never closed', "x"]]);
		expect(parseTsv("\n\nx")).toEqual([[""], [""], ["x"]]);
	});
	it("returns every cell unchanged", () => {
		const cells = [
			["中文", "tab\there", 'say "hi"'],
			['"starts', "line\nbreak", ""],
			["", "", "end"],
		];
		expect(parseTsv(toTsv(cells))).toEqual(cells);
	});
});

describe("lines", () => {
	const group = (key: string, count: number, from: number, collapsed = false): GroupHeader => ({
		key,
		value: key,
		count,
		from,
		collapsed,
		summaries: {},
	});
	const grouped = linesOf(9, [group("a", 3, 0), group("b", 4, 3, true), group("c", 0, 7), group("d", 2, 7)]);
	it("are the rows without groups", () => {
		const plain = linesOf(100, undefined);
		expect([plain.total, lineOfRow(plain, 40), atLine(plain, 40), ordinalOf(plain, 40)]).toEqual([100, 40, { row: 40 }, 40]);
		expect(spansOf(plain, { from: 5, to: 9 })).toMatchObject([{ from: 5, to: 9 }]);
	});
	it("have one more per group, and none for the rows of a collapsed one", () => {
		expect([grouped.total, grouped.visible]).toEqual([9, 5]);
		expect(Array.from({ length: 9 }, (_, line) => atLine(grouped, line)?.group?.key ?? atLine(grouped, line)?.row)).toEqual([
			"a",
			0,
			1,
			2,
			"b",
			"c",
			"d",
			7,
			8,
		]);
		expect([lineOfRow(grouped, 2), lineOfRow(grouped, 5), lineOfRow(grouped, 8)]).toEqual([3, 4, 8]);
		expect([isShown(grouped, 2), isShown(grouped, 5)]).toEqual([true, false]);
	});
	it("let the keyboard pass over a collapsed group", () => {
		expect(rowOfOrdinal(grouped, ordinalOf(grouped, 2) + 1)).toBe(7);
		expect(rowOfOrdinal(grouped, ordinalOf(grouped, 7) - 1)).toBe(2);
		expect(rowOfOrdinal(grouped, 99)).toBe(8);
	});
	it("name the rows of a window per group, counted in it", () => {
		expect(spansOf(grouped, { from: 2, to: 8 }).map(({ block, from, to }) => [block.key, from, to])).toEqual([
			["a", 1, 3],
			["d", 0, 1],
		]);
	});
});

describe("columns of a view", () => {
	const view: TableView = {
		id: "v",
		name: "V",
		type: "table",
		columns: [{ columnId: "number", width: 80 }, { columnId: "gone" }, { columnId: "text", hidden: true }],
	};
	const schema: TableSchema = {
		revision: 1,
		primaryColumnId: "text",
		columns: [column("text"), column("number"), column("date")],
		views: [view],
	};
	it("come in the order of the view, unlisted ones last, deleted ones not at all", () => {
		expect(viewColumns(schema, view).map((c) => c.columnId)).toEqual(["number", "text", "date"]);
		expect(shownColumns(schema, view).map((c) => [c.id, c.width])).toEqual([
			["number", 80],
			["date", 140],
		]);
		expect(shownColumns(schema, { ...view, type: "board" }).map((c) => c.id)).toEqual(["number"]);
	});
	it("change without losing what else the view says", () => {
		expect(withViewColumn(schema, view, "text", { width: 99 })[1]).toEqual({ columnId: "text", hidden: true, width: 99 });
		expect(withMovedColumn(schema, view, "date", "number").map((c) => c.columnId)).toEqual(["date", "number", "text"]);
		expect(withMovedColumn(schema, view, "number", null).map((c) => c.columnId)).toEqual(["text", "date", "number"]);
	});
});

describe("options", () => {
	it("are found without regard to case, and offer a new one only for a new name", () => {
		const options = optionsOf(column("select"));
		expect(filterOptions(options, "进").options.map((option) => option.id)).toEqual(["b"]);
		expect(filterOptions(options, " OPEN ").create).toBeNull();
		expect(filterOptions(options, "Later").create).toBe("Later");
	});
});

describe("paste", () => {
	const columns = [column("text"), column("number"), column("select"), column("checkbox"), column("created_time"), column("formula")];
	const at = (left: number, bottom = 0) => ({ top: 0, left, bottom, right: left });
	it("reports what does not fit and keeps the rest", () => {
		const plan = planPaste(
			[
				["x", "12"],
				["y", "twelve"],
			],
			{ top: 3, left: 0, bottom: 3, right: 0 },
			columns,
		);
		expect(plan.rows).toEqual([{ text: "x", number: 12 }, { text: "y" }]);
		expect(plan.problems).toEqual([{ row: 4, col: 1, reason: '"twelve" is not a number' }]);
		expect(plan.range).toEqual({ top: 3, left: 0, bottom: 4, right: 1 });
	});
	it("fills a selection that is a multiple, and creates each new option once", () => {
		const plan = planPaste([["Later"]], at(2, 2), columns);
		expect(plan.options).toHaveLength(1);
		expect(new Set(plan.rows.map((row) => row.select)).size).toBe(1);
		expect(plan.rows).toHaveLength(3);
	});
	it("creates the missing options of a list beside the known ones", () => {
		const plan = planPaste([["Open, New, New"]], at(0), [column("multi_select")]);
		const [added] = plan.options;
		expect(added).toMatchObject({ op: "option.add", options: [{ name: "New" }] });
		expect(plan.rows[0]!.multi_select).toEqual(["a", (added as { options: { id: string }[] }).options[0]!.id]);
	});
	it("counts the columns past the right edge, and refuses those nobody can write", () => {
		expect(planPaste([["1", "2"]], at(5), columns)).toMatchObject({
			columnsCut: 1,
			problems: [{ reason: "This column cannot be edited" }],
		});
		expect(editableIn(columns, { top: 0, bottom: 0, left: 3, right: 5 }).map((c) => c.id)).toEqual(["checkbox"]);
	});
});

describe("rows ahead of a scroll", () => {
	const at = (from: number) => ({ from, to: from + 30 });
	it("loads both sides at rest, and keeps the window while it is enough", () => {
		const rest = linesToLoad(at(1000), 100_000, undefined, 0);
		expect(rest).toEqual({ from: 940, to: 1100 });
		expect(linesToLoad(at(1020), 100_000, rest, 0)).toBe(rest);
		expect(linesToLoad(at(1060), 100_000, rest, 0)).not.toBe(rest);
		expect(linesToLoad(at(0), 40, undefined, 0)).toEqual({ from: 0, to: 40 });
	});
	it("looks ahead in the direction of a fast scroll, never more than a window", () => {
		const down = linesToLoad(at(5000), 100_000, undefined, 1.5);
		expect(down.from).toBe(4980);
		expect(down.to - down.from).toBeGreaterThan(400);
		expect(linesToLoad(at(5100), 100_000, down, 1.5)).toBe(down);
		const up = linesToLoad(at(5000), 100_000, down, -1.5);
		expect(5000 - up.from).toBeGreaterThan(350);
		for (let from = 0; from < 3000; from += 7)
			for (const speed of [-9, -1, 0, 1, 9]) {
				const { from: low, to: high } = linesToLoad(at(from), 3030, undefined, speed);
				expect(high - low).toBeLessThanOrEqual(500);
				expect(low <= from && high >= from + 30).toBe(true);
			}
	});
	it("takes a jump or a pause for no speed, and a turn at once", () => {
		const speed = new Speed();
		speed.moved(0, 0);
		expect(speed.moved(20, 16)).toBeGreaterThan(0);
		expect(speed.moved(10, 32)).toBeLessThan(0);
		expect(speed.moved(50_000, 48)).toBe(0);
		expect(speed.moved(50_020, 400)).toBe(0);
	});
});
