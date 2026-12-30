/** Text that is typed and not yet written, when the sidebar or a comment leads to the header of a column. */
import { sourceOf } from "@pika/docs-text";
import { columnAnchor } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeHandle, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { cellDraftsOf, dropCellDraft as dropDraft } from "../src/documents/modes/table/cells";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { closeRowPage, openRowPage } from "../src/documents/modes/table/page";
import { rowPageOf } from "../src/documents/modes/table/page/store";
import { Sidebar } from "../src/documents/modes/table/Sidebar";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const ROW = id(3);
let source: TestTable;
let handle: ModeHandle | undefined;
const notify = vi.fn();
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const grid = () => tableStore(source.session).getState().grid!;
const cell = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const field = (column: string) => q<HTMLTextAreaElement>(`[data-row-page] [data-value-field="${column}"] textarea`)!;
const prose = () => q("[data-row-text] .doc-prose")!;

beforeEach(async () => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	// The editor scrolls to its caret, and jsdom has no layout.
	Range.prototype.getClientRects = () => [] as never;
	Range.prototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
	source = await openTestTable({ rows: 20 }, () => vi.advanceTimersByTimeAsync(0));
	const shell = {
		readOnly: false,
		notify,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		setSelection: () => {},
		layoutChanged: () => {},
		bind: (next: ModeHandle) => {
			handle = next;
			return () => {};
		},
	} as unknown as ModeShell;
	tableStore(source.session).setState({ viewId: VIEW });
	const props = { session: source.session, shell };
	render(
		<>
			<Sidebar {...props} />
			<Canvas {...props} />
		</>,
	);
	await tick(20);
});
afterEach(() => {
	cleanup();
	closeRowPage(source.session);
	for (const draft of cellDraftsOf(source.session.holder)) dropDraft(source.session.holder, draft);
	source.close();
	notify.mockClear();
	vi.useRealTimers();
});

/** A press takes the focus from the field before the click; a comment that is revealed by a key or by the shell does not. */
const WAYS = [
	[
		"a click on a name",
		async () => {
			const active = document.activeElement as HTMLElement;
			act(() => {
				if (active.isContentEditable || active.matches(".doc-prose")) fireEvent.compositionEnd(active, { data: "zhong" });
				active.blur();
			});
			fireEvent.click(screen.getByRole("button", { name: "Go to column Due" }));
		},
	],
	["a comment on a column", async () => void (await act(async () => handle!.reveal(columnAnchor("col_4", { quote: "", label: "" }))))],
] as const;

const openPage = async (full: boolean) => {
	act(() => {
		openRowPage(source.session, ROW);
		rowPageOf(source.session).setState({ full });
	});
	await tick(20);
};
const write = (element: HTMLTextAreaElement, text: string, composing: boolean) =>
	act(() => {
		element.focus();
		if (composing) fireEvent.compositionStart(element);
		element.value = text;
		fireEvent.input(element, { isComposing: composing });
	});
/** The editor reads what the browser wrote into the page. */
const writeText = async (text: string, composing: boolean) => {
	await vi.waitFor(async () => {
		await tick(50);
		expect(prose()).not.toBeNull();
	}, 20_000);
	const other = source.memory.addClient().client.open(source.session.id);
	await tick(20);
	const theirs = other.table!.openRowText(ROW);
	await tick(20);
	theirs.doc.transact(() => sourceOf(theirs.doc).insert(0, "Words "), theirs.localOrigin);
	await tick(600);
	const letters = prose().querySelector("p")!.firstChild as Text;
	await act(async () => {
		prose().focus();
		getSelection()!.collapse(letters, letters.data.length);
		document.dispatchEvent(new Event("selectionchange"));
		if (composing) fireEvent.compositionStart(prose());
		letters.data += text;
		getSelection()!.collapse(letters, letters.data.length);
		if (composing) fireEvent.compositionUpdate(prose(), { data: text });
	});
	expect(prose().textContent).toContain(text);
	return {
		stored: () => sourceOf(theirs.doc).toString().trim(),
		close: () => {
			theirs.close();
			other.close();
		},
	};
};
const arrived = () => {
	const { selection, columns, editing, composing } = grid().state;
	expect([selection.kind, columns[selection.focus.col]!.id, editing, composing]).toEqual(["columns", "col_4", null, false]);
	expect(document.activeElement).toBe(cell());
	expect(cell().value).toBe("");
};

describe.each(WAYS)("%s", (_name, go) => {
	describe.each([
		["typed text", false],
		["an open composition", true],
	])("with %s", (_what, composing) => {
		const text = composing ? "zhong" : "New words";

		it("writes the open cell of the grid", async () => {
			const edit = vi.spyOn(source.table, "edit");
			act(() => void grid().press("cells", { row: 3, col: 0 }, false));
			write(cell(), text, composing);
			expect(edit).not.toHaveBeenCalled();
			await go();
			// Browsers differ in whether the composition ends before or after the focus is gone.
			if (composing) fireEvent.compositionEnd(cell(), { data: text });
			await tick(900);
			expect(edit.mock.calls.map(([ops]) => ops)).toEqual([[{ op: "cells.set", rows: [{ rowId: ROW, cells: { col_0: text } }] }]]);
			expect(source.seen(ROW, "col_0")).toBe(text);
			arrived();
		});

		it.each([
			["that covers the grid", true],
			["at the side", false],
		])("writes the open field of a page %s", async (_where, full) => {
			await openPage(full);
			const edit = vi.spyOn(source.table, "edit");
			write(field("col_0"), text, composing);
			expect(edit).not.toHaveBeenCalled();
			await go();
			if (composing && !full) fireEvent.compositionEnd(field("col_0"), { data: text });
			await tick(900);
			expect(edit.mock.calls.map(([ops]) => ops)).toEqual([[{ op: "cells.set", rows: [{ rowId: ROW, cells: { col_0: text } }] }]]);
			expect(source.seen(ROW, "col_0")).toBe(text);
			expect(q("[data-row-page]") === null).toBe(full);
			arrived();
		});

		it.each([
			["that covers the grid", true],
			["at the side", false],
		])(
			"writes the long text of a page %s",
			async (_where, full) => {
				await openPage(full);
				const { stored, close } = await writeText(text, composing);
				await go();
				await tick(1200);
				expect(stored()).toBe(`Words ${text}`);
				expect(q("[data-row-page]") === null).toBe(full);
				arrived();
				close();
			},
			30_000,
		);
	});

	it("keeps a value that does not fit in a cell, and offers it below the rows", async () => {
		act(() => void grid().press("cells", { row: 3, col: 1 }, false));
		write(cell(), "many", false);
		await go();
		await tick(900);
		expect(source.seen(ROW, "col_1")).toBe(30);
		expect(notify.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("“many” in Estimate was not saved")]);
		expect(grid().state.drafts).toMatchObject([{ rowId: ROW, columnId: "col_1", text: "many" }]);
		arrived();
	});

	it("says that a value does not fit when its page goes, as when the page is closed", async () => {
		await openPage(true);
		write(field("col_1"), "many", false);
		await go();
		await tick(900);
		expect(source.seen(ROW, "col_1")).toBe(30);
		expect(notify.mock.calls.map(([message]) => message)).toEqual([expect.stringContaining("“many” in Estimate was not saved")]);
		expect(cellDraftsOf(source.session.holder)).toMatchObject([{ rowId: ROW, columnId: "col_1", text: "many" }]);
		arrived();
	});

	it("leaves a value that does not fit open on a page at the side, with the reason", async () => {
		await openPage(false);
		write(field("col_1"), "many", false);
		await go();
		await tick(900);
		expect(source.seen(ROW, "col_1")).toBe(30);
		expect([field("col_1").value, field("col_1").dataset.valueInput]).toEqual(["many", "open"]);
		expect(q("[role=alert]")!.textContent).toContain("is not a number");
		arrived();
	});
});
