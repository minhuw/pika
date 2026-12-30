/** Undo in an open cell of a table: only texts that were there at rest come back, and never those of another cell or of the browser. */
import type { TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const TEXT = "Meet at 东门 today.";
const ROW = id(4);
let source: TestTable;
let edit: ReturnType<typeof vi.spyOn>;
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
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function open(view: Partial<TableView> = {}) {
	source = await openTestTable({ rows: 40, view }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "cells.set", rows: [{ rowId: ROW, cells: { col_0: TEXT } }] }]);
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
	await tick();
	edit = vi.spyOn(source.table, "edit");
}
const grid = () => tableStore(source.session).getState().grid!;
const cellField = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const key = (name: string, init: KeyboardEventInit = {}) =>
	act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
const undo = () => key("z", { ctrlKey: true });
const redo = () => key("Z", { ctrlKey: true, shiftKey: true });
const goTo = (row: number, col = 0) =>
	act(async () => {
		cellField().focus();
		grid().press("cells", { row, col }, false);
	});

type Field = HTMLTextAreaElement;
/** The browser changes the text, and tells of it. */
const shows = (field: Field, value: string, caret: number, init: InputEventInit) => {
	field.value = value;
	field.setSelectionRange(caret, caret);
	act(() => void field.dispatchEvent(new InputEvent("input", { bubbles: true, ...init })));
};
const put = (field: Field, text: string, inputType: string) => {
	const goesOn = () => field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType }));
	let on = true;
	act(() => void (on = goesOn()));
	if (!on) return;
	const { value, selectionStart, selectionEnd } = field;
	const start = /^delete/.test(inputType) && selectionStart === selectionEnd ? Math.max(0, selectionStart - 1) : selectionStart;
	shows(field, value.slice(0, start) + text + value.slice(selectionEnd), start + text.length, { inputType });
};
const type = (field: Field, text: string) => {
	for (const letter of text) put(field, letter, "insertText");
};
const select = (field: Field, words: string) =>
	field.setSelectionRange(field.value.indexOf(words), field.value.indexOf(words) + words.length);
const compose = async (field: Field, letters: string[], result: string, between: () => Promise<void> = async () => {}) => {
	const { value, selectionStart: from, selectionEnd: to } = field;
	const letter = (text: string) =>
		shows(field, value.slice(0, from) + text + value.slice(to), from + text.length, {
			inputType: "insertCompositionText",
			isComposing: true,
		});
	fireEvent.compositionStart(field, { data: value.slice(from, to) });
	for (const text of letters) letter(text);
	await between();
	letter(result);
	fireEvent.compositionEnd(field, { data: result });
	await tick();
};
const cancelled = (field: Field) => compose(field, ["d", "do", "dong"], "");
/** Undo and redo of a menu. Without the page, the browser would write something wrong. */
const menu = (field: Field, inputType: "historyUndo" | "historyRedo") =>
	act(async () => {
		if (field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType }))) {
			field.value = "WRONG";
			field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
		}
	});
/** As `document.execCommand` does it: the text is changed before the page hears of it. */
const forcedUndo = (field: Field) =>
	act(async () => {
		field.value = "WRONG";
		field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "historyUndo" }));
	});
const stored = () => source.seen(ROW, "col_0");

const FIELDS: [string, () => Promise<Field>][] = [
	[
		"a cell of the grid",
		async () => {
			await open();
			await goTo(4);
			await key("F2");
			return cellField();
		},
	],
	[
		"the title of a card",
		async () => {
			await open({ type: "board", group: { columnId: "col_2", showEmptyGroups: true } } as Partial<TableView>);
			await act(async () => void fireEvent.click(q(`[data-card="${ROW}"]`)!.parentElement!.querySelector("[data-edit-title]")!));
			return q<Field>("[data-card-title] textarea")!;
		},
	],
	[
		"a field on the page of a row",
		async () => {
			await open();
			act(() => openRowPage(source.session, ROW));
			await tick();
			const field = q<Field>('[data-row-page] [data-value-field="col_0"] textarea')!;
			await act(async () => field.focus());
			return field;
		},
	],
];

describe.each(FIELDS)("%s", (_name, enter) => {
	it("has nothing to undo after a cancelled composition, over a selection or at the caret, and writes nothing", async () => {
		const field = await enter();
		for (const words of ["东门", ""]) {
			select(field, words);
			const { selectionStart, selectionEnd } = field;
			await cancelled(field);
			expect([field.value, field.selectionStart, field.selectionEnd]).toEqual([TEXT, selectionStart, selectionEnd]);
			for (const step of [undo, undo, undo, redo, redo, redo]) {
				await step();
				expect(field.value).toBe(TEXT);
			}
			await menu(field, "historyUndo");
			expect(field.value).toBe(TEXT);
		}
		await key("Enter");
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(stored()).toBe(TEXT);
	});

	it("takes each composition back as one step, and goes no further than both ends", async () => {
		const field = await enter();
		select(field, "东门");
		await compose(field, ["x", "ximen"], "西门");
		await compose(field, ["w", "wai"], "外");
		const [one, two] = ["Meet at 西门 today.", "Meet at 西门外 today."];
		expect(field.value).toBe(two);
		for (const [step, text] of [
			[undo, one],
			[undo, TEXT],
			[undo, TEXT],
			[redo, one],
			[redo, two],
			[redo, two],
		] as const) {
			await step();
			expect(field.value).toBe(text);
		}
		await menu(field, "historyUndo");
		expect(field.value).toBe(one);
		await menu(field, "historyRedo");
		expect(field.value).toBe(two);
		await undo();
		await key("Enter");
		await tick(600);
		expect(edit).toHaveBeenCalledTimes(1);
		expect(stored()).toBe(one);
	});

	it("keeps typing, deleting and pasting between compositions apart", async () => {
		const field = await enter();
		field.setSelectionRange(TEXT.length, TEXT.length);
		const texts = [TEXT];
		const after = () => void texts.push(field.value);
		type(field, " Yes");
		after();
		await compose(field, ["h", "hao"], "好");
		after();
		put(field, "", "deleteContentBackward");
		after();
		select(field, "东门");
		await cancelled(field);
		put(field, "pasted", "insertFromPaste");
		after();
		expect(new Set(texts).size).toBe(4);
		for (const text of texts.slice(0, -1).reverse()) {
			await undo();
			expect(field.value).toBe(text);
		}
		for (const text of texts.slice(1)) {
			await redo();
			expect(field.value).toBe(text);
		}
	});

	it("does nothing in the middle of a composition", async () => {
		const field = await enter();
		select(field, "东门");
		await compose(field, ["x", "ximen"], "西门", async () => {
			await key("z", { ctrlKey: true, isComposing: true, keyCode: 229 });
			await menu(field, "historyUndo");
			expect(field.value).toBe("Meet at ximen today.");
		});
		expect(field.value).toBe("Meet at 西门 today.");
		await undo();
		expect(field.value).toBe(TEXT);
	});

	it("writes nothing after undo back to the beginning, neither with Return nor with Escape, and then Undo is the table's", async () => {
		for (const way of ["Enter", "Escape"]) {
			const field = await enter();
			type(field, "abc");
			await undo();
			expect(field.value).toBe(TEXT);
			if (way === "Escape") await redo();
			await key(way);
			await tick(600);
			expect(edit).not.toHaveBeenCalled();
			expect(stored()).toBe(TEXT);
			cleanup();
			source.close();
		}
	});
});

describe("the one field of the grid", () => {
	const text = (n: number) => source.seen(id(n), "col_0") as string;
	const write = async (row: number, words: string) => {
		await goTo(row);
		await key("F2");
		cellField().select();
		type(cellField(), words);
		await key("Enter");
		await tick(600);
	};

	it("undoes the table when it is closed, and only its text while it is open", async () => {
		await open();
		await write(4, "Written");
		expect(text(4)).toBe("Written");
		await goTo(6);
		await key("F2");
		for (let i = 0; i < 3; i++) await undo();
		await tick(600);
		expect(text(4)).toBe("Written");
		await key("Escape");
		await undo();
		await tick(600);
		expect(text(4)).toBe(TEXT);
		expect(cellField().value).toBe("");
		await redo();
		await tick(600);
		expect(text(4)).toBe("Written");
	});

	it.each([
		["the same text", TEXT],
		["no text", ""],
	])("does not bring the texts of another cell with %s", async (_name, words) => {
		await open();
		act(() => source.other([{ op: "cells.set", rows: [{ rowId: id(6), cells: { col_0: words || null } }] }]));
		await tick(600);
		await goTo(4);
		await key("F2");
		cellField().select();
		// Ends as the other cell begins.
		type(cellField(), "secret");
		cellField().select();
		put(cellField(), words, "insertFromPaste");
		await key("Enter");
		await tick(600);
		await goTo(6);
		await key("F2");
		for (const step of [undo, undo, redo, redo]) {
			await step();
			expect(cellField().value).toBe(words);
		}
		await key("Escape");
		await menu(cellField(), "historyUndo");
		expect([cellField().value, grid().state.editing]).toEqual(["", null]);
		await forcedUndo(cellField());
		expect([cellField().value, grid().state.editing]).toEqual(["", null]);
	});

	it("gives with the first step what the cell showed when it was opened by a letter", async () => {
		await open();
		await goTo(4);
		type(cellField(), "north");
		expect([cellField().value, grid().state.editing?.mode]).toEqual(["north", "type"]);
		for (const [step, words] of [
			[undo, TEXT],
			[undo, TEXT],
			[redo, "north"],
			[redo, "north"],
			[undo, TEXT],
		] as const) {
			await step();
			expect(cellField().value).toBe(words);
		}
		await key("Enter");
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(text(4)).toBe(TEXT);
	});

	it("does the same when a composition opened it, and one without a result leaves it closed", async () => {
		await open();
		await goTo(4);
		await cancelled(cellField());
		expect(grid().state.editing).toBeNull();
		await compose(cellField(), ["b", "bei"], "北");
		type(cellField(), "a");
		for (const [step, words] of [
			[undo, "北"],
			[undo, TEXT],
			[undo, TEXT],
			[redo, "北"],
			[redo, "北a"],
		] as const) {
			await step();
			expect(cellField().value).toBe(words);
		}
	});

	it("undoes a line break, and what was written before it", async () => {
		await open();
		await goTo(4);
		await key("F2");
		type(cellField(), "a");
		await key("Enter", { altKey: true });
		type(cellField(), "b");
		expect(cellField().value).toBe(`${TEXT}a\nb`);
		await undo();
		expect(cellField().value).toBe(TEXT);
		await redo();
		expect(cellField().value).toBe(`${TEXT}a\nb`);
	});
});

it("forgets the texts of a field on the page of a row when it closes", async () => {
	const field = await FIELDS[2]![1]();
	field.select();
	type(field, "Written");
	await key("Enter");
	await tick(600);
	expect(field.dataset.valueInput).toBe("idle");
	await forcedUndo(field);
	expect([field.value, field.dataset.valueInput]).toEqual(["Written", "idle"]);
	await undo();
	await tick(600);
	expect(stored()).toBe(TEXT);
	await key("Enter");
	expect(field.dataset.valueInput).toBe("open");
	for (const step of [undo, undo, redo, redo]) {
		await step();
		expect(field.value).toBe(TEXT);
	}
	field.setSelectionRange(TEXT.length, TEXT.length);
	await key("Enter", { shiftKey: true });
	put(field, "\n", "insertLineBreak");
	expect(field.value).toBe(`${TEXT}\n`);
	await undo();
	expect([field.value, field.dataset.valueInput]).toEqual([TEXT, "open"]);
});
