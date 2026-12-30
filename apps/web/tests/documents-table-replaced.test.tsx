/** What the owner is told at an open cell when somebody else changes it, and that the owner's later value stays with Undo bringing theirs back. */
import type { CellValue, TableOp, TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);

beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	source?.close();
	notify.mockClear();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const ROW = id(4);
const set = (columnId: string, value: CellValue, rowId = ROW): TableOp[] => [
	{ op: "cells.set", rows: [{ rowId, cells: { [columnId]: value } }] },
];
async function open(view: Partial<TableView> = {}, before: TableOp[] = set("col_0", "East gate"), rows = 40) {
	source = await openTestTable({ rows, view }, () => vi.advanceTimersByTimeAsync(0));
	source.other(before);
	await tick(600);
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
	await tick();
}
const write = (cells: Record<string, string | number | boolean | string[] | null>, name = "Atlas", rowId = ROW) => {
	const agent = source.memory.tableAgent({ sessionId: `s-${name}`, name });
	const now = agent.row("doc_table", { row: rowId }).row.cells;
	const expected = Object.fromEntries(Object.keys(cells).map((key) => [key, now[key] ?? null]));
	const answer = agent.editRows("doc_table", [{ update: rowId, cells, expected }]);
	if (!answer.ok) throw new Error(JSON.stringify(answer));
};
const agent = async (...input: Parameters<typeof write>) => {
	act(() => write(...input));
	await tick(600);
};
const other = async (ops: TableOp[]) => {
	act(() => source.other(ops));
	await tick(600);
};
const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const key = async (name: string, init: KeyboardEventInit = {}) => {
	await act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
	await tick(600);
};
const type = (text: string, element = field()) =>
	act(async () => {
		element.value = text;
		fireEvent.input(element);
	});
const goTo = (col: number, row = 4) =>
	act(async () => {
		field().focus();
		grid().press("cells", { row, col }, false);
	});
const atCell = () => q("[data-theirs]")?.textContent;
const said = () => q("[data-theirs-said]")?.textContent;
const stored = (columnId: string, rowId = ROW) => source.seen(rowId, columnId);

describe("a cell that somebody else changes while it is open", () => {
	it("says so at the cell, keeps the owner's value after Return without a post-edit notice, and Undo brings theirs back", async () => {
		await open();
		await goTo(0);
		await key("F2");
		expect(said()).toBe("");
		await agent({ Task: "South gate" });
		expect([atCell(), said()]).toEqual(["Atlas changed this to South gate", "Atlas changed this to South gate"]);
		await type("East gate中文");
		await key("Enter");
		expect(atCell()).toBeUndefined();
		expect(q("[data-replaced-words]")).toBeNull();
		expect(stored("col_0")).toBe("East gate中文");
		await key("z", { ctrlKey: true });
		expect(stored("col_0")).toBe("South gate");
	});

	it("counts the last of several changes, by its author, also the owner in another window", async () => {
		await open();
		await goTo(0);
		await key("F2");
		await agent({ Task: "South gate" });
		await agent({ Task: "West gate" }, "No\u202eva\u0007");
		expect(atCell()).toBe("Nova changed this to West gate");
		await other(set("col_0", "Mine elsewhere"));
		expect(atCell()).toBe("You changed this to Mine elsewhere in another window");
		await type("Here");
		await key("Enter");
		expect(stored("col_0")).toBe("Here");
	});

	it("says nothing when they took theirs back or after Escape", async () => {
		await open();
		await goTo(0);
		await key("F2");
		await agent({ Task: "South gate" });
		await other(set("col_0", "East gate"));
		expect(atCell()).toBeUndefined();
		await type("East");
		await key("Escape");
		expect(stored("col_0")).toBe("East gate");
	});

	it("holds through a composition", async () => {
		await open();
		await goTo(0);
		await key("F2");
		await act(async () => {
			fireEvent.compositionStart(field());
			field().value = "East gatezhong";
			fireEvent.input(field(), { isComposing: true });
		});
		await agent({ Task: "South gate" });
		expect(field().value).toBe("East gatezhong");
		expect(atCell()).toBe("Atlas changed this to South gate");
		await act(async () => {
			field().value = "East gate中";
			fireEvent.compositionEnd(field(), { data: "中" });
		});
		await key("Enter");
		expect(stored("col_0")).toBe("East gate中");
	});

	it("never warns of an own change, also one that the server refuses while the cell is open again", async () => {
		await open();
		source.memory.pause();
		source.refuseNext("Refused on purpose");
		await goTo(0);
		await type("First");
		await key("Enter");
		await goTo(0);
		await key("F2");
		act(() => source.memory.resume());
		await tick(600);
		expect(atCell()).toBeUndefined();
		await type("Second");
		await key("Enter");
		expect(stored("col_0")).toBe("Second");
	});

	it("says so at a field on the page of a row", async () => {
		await open();
		act(() => openRowPage(source.session, ROW));
		await tick(600);
		const input = q<HTMLTextAreaElement>("[data-field=col_0] textarea")!;
		act(() => void fireEvent.focus(input));
		await tick();
		await agent({ Task: "South gate" });
		expect(atCell()).toBe("Atlas changed this to South gate");
	});
});
