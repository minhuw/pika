/** An edit that ends as it began writes nothing: what somebody else wrote while the editor was open stays, whatever the way out. */
import type { JsonValue } from "@pika/documents";
import type { CellValue, FilterNode, SelectOption, TableOp, TableView } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeProps, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { InlineRename } from "../src/nodes/chrome/InlineRename";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";
import { cancelComposition, MEANWHILE, selected } from "./support/composition";

let source: TestTable;
let edit: ReturnType<typeof vi.spyOn>;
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
const set = (columnId: string, value: CellValue): TableOp[] => [{ op: "cells.set", rows: [{ rowId: ROW, cells: { [columnId]: value } }] }];
async function open(view: Partial<TableView> = {}, before: TableOp[] = []) {
	source = await openTestTable({ rows: 40, view }, () => vi.advanceTimersByTimeAsync(0));
	source.other([{ op: "view.add", view: { id: "viw_other", name: "Other", type: "table", columns: [] } }, ...before]);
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
	const drawn = render(<Canvas {...props} />);
	await tick();
	edit = vi.spyOn(source.table, "edit");
	return drawn;
}
const others = async (ops: TableOp[]) => {
	act(() => source.other(ops));
	await tick(600);
};
const grid = () => tableStore(source.session).getState().grid!;
const field = () => q<HTMLTextAreaElement>("[data-cell-field]")!;
const key = (name: string, init: KeyboardEventInit = {}) =>
	act(async () => void fireEvent.keyDown(document.activeElement!, { key: name, ...init }));
const type = (element: HTMLTextAreaElement, text: string) =>
	act(async () => {
		element.value = text;
		fireEvent.input(element);
	});
const goTo = (col: number) =>
	act(async () => {
		field().focus();
		grid().press("cells", { row: 4, col }, false);
	});

/** By column: what is there first, and what somebody else writes. */
const TYPES: [string, number, CellValue, CellValue][] = [
	["text", 0, "North Gate", "West Gate"],
	["number", 1, 1234.5, 7],
	["select", 2, "opt_2_1", "opt_2_4"],
	["multi_select", 3, ["opt_3_0", "opt_3_2"], ["opt_3_5"]],
	["date", 4, { start: "2026-03-04" }, { start: "2026-05-06T10:00", end: "2026-05-07T10:00" }],
	["link", 6, { url: "https://a.example/", text: "A, the first" }, { url: "https://b.example/" }],
];
const WAYS: [string, (unmount: () => void) => Promise<void>][] = [
	["a click on another cell", () => act(async () => void grid().press("cells", { row: 7, col: 0 }, false))],
	["Tab", () => key("Tab")],
	["Return", () => key("Enter")],
	["Escape", () => key("Escape")],
	["another view", () => act(async () => tableStore(source.session).setState({ viewId: "viw_other" }))],
	["closing the document", async (unmount) => act(async () => unmount())],
	["another element", () => act(async () => field().blur())],
	[
		"a hidden window",
		() =>
			act(async () => {
				vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
				document.dispatchEvent(new Event("visibilitychange"));
			}),
	],
];

describe("a cell of the grid that was only opened", () => {
	for (const [name, col, before, theirs] of TYPES) {
		it.each(WAYS)(`keeps the ${name} of somebody else after %s`, async (_way, leave) => {
			const { unmount } = await open({}, set(`col_${col}`, before));
			await goTo(col);
			await key("F2");
			expect(field().dataset.cellField).toBe("open");
			await others(set(`col_${col}`, theirs));
			await leave(unmount);
			await tick(600);
			expect(edit).not.toHaveBeenCalled();
			expect(source.seen(ROW, `col_${col}`)).toEqual(theirs);
		});
	}

	it("counts as unchanged when the old text is written again, and a real change is written", async () => {
		await open({}, set("col_0", "North Gate"));
		await goTo(0);
		await key("F2");
		await type(field(), "North");
		await others(set("col_0", "West Gate"));
		await type(field(), "North Gate");
		await key("Enter");
		expect(edit).not.toHaveBeenCalled();
		expect(q(`[data-row="${ROW}"]`)!.textContent).toContain("West Gate");
		// Typed over, the old value is the beginning.
		await others(set("col_0", "North Gate"));
		await goTo(0);
		await type(field(), "N");
		await others(set("col_0", "West Gate"));
		await type(field(), "North Gate");
		await key("Enter");
		expect(edit).not.toHaveBeenCalled();
		await goTo(0);
		await type(field(), "East Gate");
		await key("Enter");
		await tick(600);
		expect(source.seen(ROW, "col_0")).toBe("East Gate");
	});

	it("stays open when the window loses the focus, and writes nothing then either", async () => {
		await open({}, set("col_0", "North Gate"));
		await goTo(0);
		await key("F2");
		await others(set("col_0", "West Gate"));
		// The element stays the active one.
		await act(async () => void fireEvent.blur(field()));
		expect(field().dataset.cellField).toBe("open");
		await key("Enter");
		expect(edit).not.toHaveBeenCalled();
	});

	it("keeps their value after a composition that comes to nothing", async () => {
		await open({}, set("col_0", "北门"));
		await goTo(0);
		await key("F2");
		field().setSelectionRange(2, 2);
		await act(async () => {
			fireEvent.compositionStart(field());
			field().value = "北门zhong";
			fireEvent.input(field(), { isComposing: true });
		});
		await others(set("col_0", "西门"));
		await act(async () => {
			field().value = "北门";
			fireEvent.compositionEnd(field(), { data: "" });
		});
		await key("Enter");
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(source.seen(ROW, "col_0")).toBe("西门");
	});

	it("keeps their option when the one that was there is chosen again", async () => {
		await open({}, set("col_2", "opt_2_1"));
		await goTo(2);
		await key("F2");
		await others(set("col_2", "opt_2_4"));
		await act(async () => void fireEvent.click(screen.getByRole("option", { name: "In progress" })));
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(source.seen(ROW, "col_2")).toBe("opt_2_4");
	});
});

describe("a field on the page of a row that was only opened", () => {
	const inPage = (columnId: string) => q<HTMLTextAreaElement>(`[data-row-page] [data-value-field="${columnId}"] textarea`)!;
	for (const [name, col, before, theirs] of TYPES) {
		it.each(["Enter", "Escape", "leave", "close"])(`keeps the ${name} of somebody else after %s`, async (way) => {
			const { unmount } = await open({}, set(`col_${col}`, before));
			act(() => openRowPage(source.session, ROW));
			await tick();
			const element = inPage(`col_${col}`);
			await act(async () => element.focus());
			expect(element.dataset.valueInput).toBe("open");
			await others(set(`col_${col}`, theirs));
			if (way === "leave") await act(async () => element.blur());
			else if (way === "close") await act(async () => unmount());
			else await key(way);
			await tick(600);
			expect(edit).not.toHaveBeenCalled();
			expect(source.seen(ROW, `col_${col}`)).toEqual(theirs);
		});
	}
	it("shows their value then, and takes the old text typed again for no change", async () => {
		await open({}, set("col_0", "North Gate"));
		act(() => openRowPage(source.session, ROW));
		await tick();
		await act(async () => inPage("col_0").focus());
		await type(inPage("col_0"), "Nort");
		await others(set("col_0", "West Gate"));
		await type(inPage("col_0"), "North Gate");
		await key("Enter");
		expect(edit).not.toHaveBeenCalled();
		expect(inPage("col_0").value).toBe("West Gate");
	});
});

describe("the title of a card that was only opened", () => {
	it.each(["Enter", "Escape", "leave", "close"])("keeps the title of somebody else after %s", async (way) => {
		const { unmount } = await open(
			{ type: "board", group: { columnId: "col_2", showEmptyGroups: true } } as Partial<TableView>,
			set("col_0", "North Gate"),
		);
		await act(async () => void fireEvent.click(q(`[data-card="${ROW}"]`)!.parentElement!.querySelector("[data-edit-title]")!));
		const element = q<HTMLTextAreaElement>("[data-card-title] textarea")!;
		expect(element.value).toBe("North Gate");
		await others(set("col_0", "West Gate"));
		if (way === "leave") await act(async () => element.blur());
		else if (way === "close") await act(async () => unmount());
		else await key(way);
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(source.seen(ROW, "col_0")).toBe("West Gate");
	});
});

describe("a name that was only opened", () => {
	const click = async (element: Element) => {
		fireEvent.click(element);
		await tick(200);
	};
	const names = () => source.table.schema.get()!;

	it.each(["Enter", "Escape", "leave"])("keeps the new name of a view after %s", async (way) => {
		await open();
		await click(screen.getByRole("tab", { name: "Tests" }));
		await click(screen.getByRole("menuitem", { name: "Rename" }));
		const element = screen.getByRole("textbox", { name: "Name of the view" });
		await act(async () => element.focus());
		await others([{ op: "view.update", viewId: VIEW, name: "Theirs" }]);
		if (way === "leave") await act(async () => element.blur());
		else await key(way);
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(names().views.find((view) => view.id === VIEW)!.name).toBe("Theirs");
	});

	it("keeps the new name of a column when the dialog is confirmed as it opened", async () => {
		await open();
		await click(screen.getByRole("button", { name: "Menu of Task" }));
		await click(screen.getByRole("menuitem", { name: "Rename…" }));
		await others([{ op: "column.update", columnId: "col_0", name: "Theirs" }]);
		await act(async () => void fireEvent.submit(screen.getByRole("textbox", { name: "Name" }).closest("form")!));
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		expect(names().columns[0]!.name).toBe("Theirs");
	});

	it.each([false, true])("keeps the new name of an option, typed and taken back: %s", async (typed) => {
		await open();
		await click(screen.getByRole("button", { name: "Menu of Status" }));
		await click(screen.getByRole("menuitem", { name: "Edit options…" }));
		const element = screen.getByRole("textbox", { name: "Name of Done" });
		await act(async () => element.focus());
		if (typed) fireEvent.change(element, { target: { value: "Don" } });
		if (typed) fireEvent.change(element, { target: { value: "Done" } });
		await others([{ op: "option.update", columnId: "col_2", optionId: "opt_2_4", name: "Theirs" }]);
		await act(async () => element.blur());
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
	});

	it("keeps the new value of a filter", async () => {
		const filter = (value: string) => ({ columnId: "col_0", type: "text" as const, op: "contains" as const, value });
		await open({ filter: filter("Task") });
		await click(q('[data-table-control="filter"]')!);
		const element = screen.getByRole("textbox", { name: "Value" });
		await act(async () => element.focus());
		await others([{ op: "view.update", viewId: VIEW, settings: { filter: filter("Task 1") } }]);
		await act(async () => element.blur());
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
	});

	it("keeps a title of a document, or any name that is edited in place", () => {
		const [commit, cancel] = [vi.fn(), vi.fn()];
		const drawn = render(<InlineRename initial="North" label="Document title" onCommit={commit} onCancel={cancel} />);
		drawn.rerender(<InlineRename initial="West" label="Document title" onCommit={commit} onCancel={cancel} />);
		fireEvent.blur(screen.getByRole("textbox", { name: "Document title" }));
		expect(commit).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
	});
});

describe("a value in a panel that somebody else changes while it is written", () => {
	const click = async (element: Element) => {
		fireEvent.click(element);
		await tick(200);
	};
	const filterOf = () => source.table.schema.get()!.views.find((view) => view.id === VIEW)!.filter;
	const filter = (columnId: string, type: string, op: string, value: JsonValue) => ({ columnId, type, op, value }) as FilterNode;
	const optionName = () => (source.table.schema.get()!.columns[2]!.options as { options: SelectOption[] }).options[4]!.name;
	const unit = () => (source.table.schema.get()!.columns[1]!.options as { unit?: string }).unit;
	const inFilter = (label: string, began: FilterNode, theirs: FilterNode) => ({
		label,
		view: { filter: began } as Partial<TableView>,
		show: () => click(q('[data-table-control="filter"]')!),
		theirs: [{ op: "view.update", viewId: VIEW, settings: { filter: theirs } }] as TableOp[],
		// An edited filter is stored as a group.
		now: () => {
			const node = filterOf() as { value?: JsonValue; filters?: { value?: JsonValue }[] };
			return (node.filters?.[0] ?? node).value;
		},
	});
	const FIELDS = {
		"text of a filter": {
			...inFilter("Value", filter("col_0", "text", "contains", "Task"), filter("col_0", "text", "contains", "Task 1")),
			began: "Task",
			typed: "Task 2",
			result: "Task 2",
			their: "Task 1",
		},
		"number of a filter": {
			...inFilter("Value", filter("col_1", "number", "gt", 1), filter("col_1", "number", "gt", 2)),
			began: "1",
			typed: "30",
			result: 30,
			their: 2,
		},
		"date of a filter": {
			...inFilter("Date", filter("col_4", "date", "before", "2026-01-01"), filter("col_4", "date", "before", "2026-02-02")),
			began: "2026-01-01",
			typed: "2026-03-03",
			result: "2026-03-03",
			their: "2026-02-02",
		},
		"days of a filter": {
			...inFilter(
				"Number of days",
				filter("col_4", "date", "before", { daysFromToday: -7 }),
				filter("col_4", "date", "before", { daysFromToday: -8 }),
			),
			began: "7",
			typed: "30",
			result: { daysFromToday: -30 },
			their: { daysFromToday: -8 },
		},
		"name of an option": {
			label: "Name of Done",
			view: {},
			show: async () => {
				await click(screen.getByRole("button", { name: "Menu of Status" }));
				await click(screen.getByRole("menuitem", { name: "Edit options…" }));
			},
			theirs: [{ op: "option.update", columnId: "col_2", optionId: "opt_2_4", name: "Theirs" }] as TableOp[],
			now: optionName,
			began: "Done",
			typed: "Mine",
			result: "Mine",
			their: "Theirs",
		},
		"unit of a number": {
			label: "Unit",
			view: {},
			show: async () => {
				await click(screen.getByRole("button", { name: "Menu of Estimate" }));
				await click(screen.getByRole("menuitem", { name: "Number format…" }));
			},
			theirs: [{ op: "column.update", columnId: "col_1", options: { unit: "kg" } }] as TableOp[],
			now: unit,
			began: "",
			typed: "km",
			result: "km",
			their: "kg",
		},
	};
	const start = async ({ view, show, label }: (typeof FIELDS)[keyof typeof FIELDS]) => {
		await open(view);
		await show();
		const element = screen.getByRole<HTMLInputElement>("textbox", { name: label });
		await act(async () => element.focus());
		return element;
	};
	const write = (element: HTMLInputElement, text: string) => fireEvent.change(element, { target: { value: text } });

	for (const [name, item] of Object.entries(FIELDS)) {
		it.each(["Enter", "leave"])(`keeps the written ${name}, and writes it with %s`, async (way) => {
			const element = await start(item);
			write(element, item.typed);
			await others(item.theirs);
			expect(item.now()).toEqual(item.their);
			expect([element.isConnected, element.value]).toEqual([true, item.typed]);
			if (way === "leave") await act(async () => element.blur());
			else await key("Enter");
			await tick(600);
			expect(edit).toHaveBeenCalledOnce();
			expect(item.now()).toEqual(item.result);
		});

		it(`gives up the ${name} with Escape, and writes nothing for the text it began with`, async () => {
			const element = await start(item);
			write(element, item.typed);
			await others(item.theirs);
			await key("Escape");
			expect(element.isConnected).toBe(true);
			const shown = element.value;
			expect(shown).not.toBe(item.typed);
			write(element, item.typed);
			await act(async () => element.blur());
			await tick(600);
			expect(item.now()).toEqual(item.result);
			edit.mockClear();
			await act(async () => element.focus());
			const began = element.value;
			write(element, `${began}1`);
			await others(item.theirs);
			write(element, began);
			await act(async () => element.blur());
			await tick(600);
			expect(edit).not.toHaveBeenCalled();
			expect(item.now()).toEqual(item.their);
			expect(element.value).toBe(shown);
		});
	}

	for (const [name, item] of Object.entries(FIELDS)) {
		it.each(MEANWHILE.flatMap((when) => [[when, "Enter"] as const, [when, "leave"] as const]))(
			`writes nothing into the ${name} after a cancelled composition while %s, with %s`,
			async (when, way) => {
				const element = await start(item);
				const before = item.now();
				await cancelComposition(element, when, () => others(item.theirs));
				// Nothing was written here, so what somebody else wrote is there at once.
				if (when === MEANWHILE[0]) expect([element.value, selected(element)]).toEqual([item.began, item.began]);
				else expect(element.value).toBe(String(typeof item.their === "object" ? 8 : item.their));
				const shown = element.value;
				if (way === "leave") await act(async () => element.blur());
				else await key("Enter");
				await tick(600);
				expect(edit).not.toHaveBeenCalled();
				expect(item.now()).toEqual(when === MEANWHILE[0] ? before : item.their);
				expect(element.value).toBe(shown);
			},
		);
	}

	it("keeps what was written before a cancelled composition, and writes that", async () => {
		const item = FIELDS["name of an option"];
		const element = await start(item);
		write(element, "Mine");
		await cancelComposition(element, MEANWHILE[2], () => others(item.theirs));
		expect([element.value, selected(element)]).toEqual(["Mine", "Mine"]);
		await act(async () => element.blur());
		await tick(600);
		expect(optionName()).toBe("Mine");
	});

	it("puts nothing else into the field while an input method composes, from its first moment on", async () => {
		const item = FIELDS["name of an option"];
		const element = await start(item);
		const given = vi.spyOn(element, "value", "set");
		fireEvent.compositionStart(element);
		await others(item.theirs);
		expect(given).not.toHaveBeenCalled();
		expect(element.value).toBe("Done");
		given.mockRestore();
		write(element, "Donezhong");
		await others([{ op: "option.update", columnId: "col_2", optionId: "opt_2_4", name: "Again" }]);
		fireEvent.keyDown(element, { key: "Enter", isComposing: true, keyCode: 229 });
		expect(element.value).toBe("Donezhong");
		expect(edit).not.toHaveBeenCalled();
		write(element, "Done中");
		fireEvent.compositionEnd(element, { data: "中" });
		await key("Enter");
		await tick(600);
		expect(optionName()).toBe("Done中");
	});

	it("does not carry the text into another condition that takes the place, or into another kind of day", async () => {
		const [text, link] = [filter("col_0", "text", "contains", "Task"), filter("col_6", "link", "contains", "example")];
		await open({ filter: { op: "and", filters: [text, link] } });
		await click(q('[data-table-control="filter"]')!);
		const written = async (label: string, typed: string, theirs: FilterNode) => {
			const [first] = screen.getAllByRole<HTMLInputElement>("textbox", { name: label });
			await act(async () => first!.focus());
			write(first!, typed);
			await others([{ op: "view.update", viewId: VIEW, settings: { filter: theirs } }]);
		};
		await written("Value", "99", { op: "and", filters: [link] });
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Value" }).value).toBe("example");
		await others([{ op: "view.update", viewId: VIEW, settings: { filter: filter("col_4", "date", "before", "2026-01-01") } }]);
		await written("Date", "2026-03-03", filter("col_4", "date", "before", { daysFromToday: -7 }));
		expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Number of days" }).value).toBe("7");
		expect(edit).not.toHaveBeenCalled();
	});
});

describe("a value of the quick filter while it is typed", () => {
	const quick = (columnId: string, type: string, op: string, value?: JsonValue) =>
		({ columnId, type, op, ...(value !== undefined && { value }) }) as FilterNode;
	const now = () => {
		const node = tableStore(source.session).getState().quickFilter as { value?: JsonValue; filters?: { value?: JsonValue }[] };
		return (node.filters?.[0] ?? node).value;
	};
	const TEXT = quick("col_0", "text", "contains");
	const rows = () => document.querySelectorAll("[data-table-grid] [data-row]").length;
	const start = async (filter: FilterNode, label = "Value", before: TableOp[] = []) => {
		await open({}, before);
		act(() => tableStore(source.session).setState({ quickFilter: filter }));
		fireEvent.click(q('[data-table-control="quick"]')!);
		await tick(200);
		const element = screen.getByRole<HTMLInputElement>("textbox", { name: label });
		await act(async () => element.focus());
		return element;
	};
	/** As a browser: the value first, then the event. */
	const shows = (element: HTMLInputElement, text: string, isComposing = false) =>
		act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, text);
			fireEvent.input(element, { isComposing });
		});
	const compose = async (element: HTMLInputElement, ...letters: string[]) => {
		await act(async () => void fireEvent.compositionStart(element, { data: "" }));
		for (const text of letters) {
			await shows(element, text, true);
			await tick(600);
		}
	};
	const end = (element: HTMLInputElement, data: string) => act(async () => void fireEvent.compositionEnd(element, { data }));
	const panel = () => q('[data-table-panel="quick"]');

	/** The filter follows at the latest so long after the last key. */
	const LATEST = 150;

	it("applies with every letter, and when the field is emptied", async () => {
		const element = await start(TEXT);
		const all = rows();
		const seen: unknown[] = [];
		for (const text of ["T", "Task 1", "Task 12", "Task 1", ""]) {
			await shows(element, text);
			await tick(600);
			seen.push([now(), rows()]);
			expect([element.value, document.activeElement === element, panel() !== null]).toEqual([text, true, true]);
		}
		expect(seen).toEqual([
			["T", all],
			["Task 1", 11],
			["Task 12", 1],
			["Task 1", 11],
			[undefined, all],
		]);
		expect(edit).not.toHaveBeenCalled();
	});

	it.each(["input, then compositionend", "compositionend, then input", "compositionend with the text already there, then input"])(
		"applies a composition only at its end: %s",
		async (order) => {
			const element = await start(TEXT, "Value", set("col_0", "东门 Task"));
			expect(q("[data-ignored]")?.textContent).toContain("There is no text to compare with yet");
			await compose(element, "d", "dong", "dongmen");
			expect([now(), element.value]).toEqual([undefined, "dongmen"]);
			if (order.startsWith("input")) {
				await shows(element, "东门", true);
				expect(now()).toBeUndefined();
				await end(element, "东门");
			} else {
				if (order.includes("already")) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, "东门");
				await end(element, "东门");
				if (order.includes("already")) await tick(LATEST);
				expect(now()).toBe(order.includes("already") ? "东门" : undefined);
				await shows(element, "东门");
			}
			await tick(600);
			expect([now(), element.value, rows(), document.activeElement === element]).toEqual(["东门", "东门", 1, true]);
			expect(q("[data-ignored]")).toBeNull();
		},
	);

	it.each(["input, then compositionend", "compositionend, then input"])(
		"changes nothing at a composition that is cancelled: %s",
		async (order) => {
			const element = await start(TEXT);
			await shows(element, "Task 1");
			await tick(LATEST);
			const told = vi.fn();
			const stop = tableStore(source.session).subscribe(told);
			await compose(element, "Task 1d", "Task 1dong");
			fireEvent.keyDown(element, { key: "Escape", isComposing: true, keyCode: 229 });
			if (order.startsWith("input")) await shows(element, "Task 1", true);
			await end(element, "");
			if (!order.startsWith("input")) await shows(element, "Task 1");
			await tick(LATEST);
			stop();
			expect(told).not.toHaveBeenCalled();
			expect([now(), element.value, panel() !== null]).toEqual(["Task 1", "Task 1", true]);
		},
	);

	it.each(MEANWHILE)("changes nothing at a cancelled composition over the whole text while %s", async (when) => {
		const element = await start(quick("col_0", "text", "contains", "Task"));
		const theirs = () =>
			act(async () => tableStore(source.session).setState({ quickFilter: quick("col_0", "text", "contains", "Task 1") }));
		await cancelComposition(element, when, theirs);
		const value = when === MEANWHILE[0] ? "Task" : "Task 1";
		expect([now(), element.value]).toEqual([value, value]);
	});

	it("gives back the value from before the writing with Escape, and closes the panel only with the next one", async () => {
		const element = await start(quick("col_0", "text", "contains", "Task"));
		await shows(element, "Task 1");
		await tick(LATEST);
		await shows(element, "Task 12");
		await tick(LATEST);
		expect(now()).toBe("Task 12");
		await key("Escape");
		expect(now()).toBe("Task");
		await tick(300);
		expect([now(), element.value, panel() !== null]).toEqual(["Task", "Task", true]);
		await key("Escape");
		await tick(300);
		expect(panel()).toBeNull();
	});

	it("leaves half a number as it is typed, keeps the last whole one, and says what is wrong when the field is left", async () => {
		const element = await start(quick("col_1", "number", "lt"));
		const seen: unknown[] = [];
		for (const text of ["-", "-1", "-", "", "1", "1.", "1.5", "1.50", "1.5e", "1.5e2"]) {
			await shows(element, text);
			await tick(LATEST);
			expect([element.value, element.getAttribute("aria-invalid")]).toEqual([text, "false"]);
			seen.push(now());
		}
		expect(seen).toEqual([undefined, -1, -1, undefined, 1, 1, 1.5, 1.5, 1.5, 150]);
		await shows(element, "1.5e2x");
		await act(async () => element.blur());
		expect([now(), element.value, element.getAttribute("aria-invalid")]).toEqual([150, "150", "true"]);
	});

	it("leaves half a date as it is typed", async () => {
		const element = await start(quick("col_4", "date", "before"), "Date");
		const seen: unknown[] = [];
		for (const text of ["2026", "2026-1", "2026-1-2", "2026-1-24", "2026-1-"]) {
			await shows(element, text);
			await tick(LATEST);
			expect([element.value, element.getAttribute("aria-invalid")]).toEqual([text, "false"]);
			seen.push(now());
		}
		expect(seen).toEqual([undefined, undefined, "2026-01-02", "2026-01-24", "2026-01-24"]);
	});

	it("keeps the field of a number of days, which 0 and 1 would turn into today and yesterday", async () => {
		const element = await start(quick("col_4", "date", "before", { daysFromToday: -7 }), "Number of days");
		for (const [text, days] of [
			["1", -1],
			["14", -14],
			["", -14],
			["0", -0],
			["01", -1],
		] as const) {
			await shows(element, text);
			await tick(LATEST);
			expect([now(), element.isConnected, element.value]).toEqual([{ daysFromToday: days }, true, text]);
		}
		await act(async () => element.blur());
		expect(now()).toEqual({ daysFromToday: -1 });
		expect(element.isConnected).toBe(false);
		expect(screen.getByRole("combobox", { name: "Which day" }).textContent).toContain("yesterday");
	});

	it("keeps what is typed when the value changes elsewhere, and goes with a filter that is cleared", async () => {
		const element = await start(TEXT);
		await shows(element, "Task");
		await act(async () => tableStore(source.session).setState({ quickFilter: quick("col_0", "text", "contains", "East") }));
		expect([element.isConnected, element.value]).toEqual([true, "Task"]);
		await shows(element, "Task 1");
		await tick(LATEST);
		expect(now()).toBe("Task 1");
		await act(async () => tableStore(source.session).setState({ quickFilter: undefined }));
		await tick(300);
		expect([element.isConnected, tableStore(source.session).getState().quickFilter]).toEqual([false, undefined]);
	});

	it.each(["Enter", "leave"])("tells nothing new with %s after the last letter", async (way) => {
		const element = await start(TEXT);
		await shows(element, "Task 1");
		await tick(LATEST);
		const told = vi.fn();
		const stop = tableStore(source.session).subscribe(told);
		if (way === "leave") await act(async () => element.blur());
		else await key("Enter");
		stop();
		expect(told).not.toHaveBeenCalled();
		expect([now(), element.value]).toEqual(["Task 1", "Task 1"]);
	});

	/** Every value the filter takes from now on. */
	const taken = () => {
		const values: unknown[] = [];
		tableStore(source.session).subscribe(
			(state, before) => state.quickFilter !== before.quickFilter && values.push(state.quickFilter && now()),
		);
		return values;
	};
	const BOTH = { op: "and", filters: [TEXT, quick("col_1", "number", "lt")] } as FilterNode;
	/** The value fields of several conditions. */
	const startAll = async (filter: FilterNode) => {
		await open();
		act(() => tableStore(source.session).setState({ quickFilter: filter }));
		fireEvent.click(q('[data-table-control="quick"]')!);
		await tick(200);
		return screen.getAllByRole<HTMLInputElement>("textbox", { name: "Value" });
	};
	const both = () =>
		(tableStore(source.session).getState().quickFilter as { filters: { value?: JsonValue }[] }).filters.map(({ value }) => value);

	it("shows the letter at once, and applies it in a later task", async () => {
		const element = await start(TEXT);
		const values = taken();
		await shows(element, "Task 1");
		await tick();
		expect([element.value, values]).toEqual(["Task 1", []]);
		await tick(LATEST);
		expect(values).toEqual(["Task 1"]);
	});

	it.each([30, 100])("applies fast typing once, with the last value: a letter each %i ms", async (ms) => {
		const element = await start(TEXT);
		const values = taken();
		const text = "project review";
		for (let i = 1; i <= text.length; i++) {
			if (i > 1) await tick(ms);
			await shows(element, text.slice(0, i));
		}
		expect(values).toEqual([]);
		await tick(LATEST);
		expect(values).toEqual([text]);
		await tick(3000);
		expect(values).toEqual([text]);
	});

	it("does not wait for the end of long typing", async () => {
		const element = await start(TEXT);
		const values = taken();
		for (let i = 1; i <= 25; i++) {
			await shows(element, "T".repeat(i));
			await tick(100);
		}
		expect(values).toHaveLength(1);
	});

	it("waits with the last whole number while half a one is written", async () => {
		const element = await start(quick("col_1", "number", "lt"));
		const values = taken();
		for (const text of ["1", "1.", "1.5", "1.5e"]) {
			await shows(element, text);
			await tick(100);
		}
		expect(values).toEqual([]);
		await act(async () => element.blur());
		expect([values, element.value, element.getAttribute("aria-invalid")]).toEqual([[1.5], "1.5", "true"]);
	});

	it.each([
		["Enter", () => key("Enter")],
		["leaving the field", () => act(async () => (document.activeElement as HTMLElement).blur())],
		["closing the document", async () => cleanup()],
	] as [string, () => Promise<void>][])("applies what waits at once with %s, and only once", async (_way, leave) => {
		const element = await start(TEXT);
		const values = taken();
		await shows(element, "Task 1");
		await leave();
		expect(values).toEqual(["Task 1"]);
		await tick(3000);
		expect(values).toEqual(["Task 1"]);
	});

	it("applies what waits when the panel closes", async () => {
		const element = await start(TEXT);
		const values = taken();
		await shows(element, "Task 1");
		fireEvent.click(q('[data-table-control="quick"]')!);
		await tick(LATEST);
		expect([values, panel()]).toEqual([["Task 1"], null]);
	});

	it("drops what waits with Escape", async () => {
		const element = await start(quick("col_0", "text", "contains", "Task"));
		const values = taken();
		await shows(element, "Task 1");
		await key("Escape");
		await tick(3000);
		expect([values, now(), element.value, panel() !== null]).toEqual([[], "Task", "Task", true]);
	});

	it("applies nothing when the last letter is taken back before the filter ran", async () => {
		const element = await start(quick("col_0", "text", "contains", "Task"));
		const values = taken();
		await shows(element, "Task 1");
		await shows(element, "Task");
		await tick(3000);
		expect([values, now()]).toEqual([[], "Task"]);
	});

	it("drops what waits with its condition, and gives it to no other one", async () => {
		const [first] = await startAll({ op: "and", filters: [TEXT, quick("col_0", "text", "contains", "Task 1")] } as FilterNode);
		await shows(first!, "East");
		// Without the focus leaving the field, as from a script.
		fireEvent.click(screen.getAllByRole("button", { name: "Remove condition" })[0]!);
		await tick(3000);
		expect(both()).toEqual(["Task 1"]);
	});

	it("goes with the condition that moves up when the one above it is removed", async () => {
		const [, number] = await startAll(BOTH);
		await shows(number!, "15");
		fireEvent.click(screen.getAllByRole("button", { name: "Remove condition" })[0]!);
		await tick(3000);
		expect(both()).toEqual([15]);
	});

	it.each(["cleared", "cleared and begun anew", "another column"])(
		"drops what waits when the filter is changed elsewhere: %s",
		async (how) => {
			const element = await start(TEXT);
			await shows(element, "Task 1");
			const put = (quickFilter: FilterNode | undefined) => act(async () => tableStore(source.session).setState({ quickFilter }));
			await put(how === "another column" ? quick("col_1", "number", "lt", 7) : undefined);
			if (how.includes("anew")) await put(TEXT);
			const values = taken();
			await tick(3000);
			expect(values).toEqual([]);
		},
	);

	const choose = async (label: string, option: string) => {
		const box = screen.getByRole("combobox", { name: label });
		await act(async () => box.focus());
		fireEvent.click(box);
		await tick(200);
		await act(async () => {
			const item = screen.getByRole("option", { name: option });
			fireEvent.pointerDown(item, { pointerType: "mouse" });
			fireEvent.click(item);
		});
		await tick(3000);
	};
	it("keeps what waits when the operator changes", async () => {
		await shows(await start(TEXT), "Task 1");
		await choose("Operator", "starts with");
		expect(tableStore(source.session).getState().quickFilter).toEqual({
			op: "and",
			filters: [{ ...TEXT, op: "starts_with", value: "Task 1" }],
		});
	});
	it("takes no value of the old column into the new one", async () => {
		await shows(await start(TEXT), "Task 1");
		await choose("Column", source.table.schema.get()!.columns[1]!.name);
		const { filters } = tableStore(source.session).getState().quickFilter as { filters: object[] };
		expect(filters).toHaveLength(1);
		expect(filters[0]).toMatchObject({ columnId: "col_1" });
		expect(filters[0]).not.toHaveProperty("value");
	});

	it.each([true, false])("keeps both of two conditions that are written one after the other, the first one left: %s", async (left) => {
		const [text, number] = await startAll(BOTH);
		if (left) await act(async () => text!.focus());
		await shows(text!, "Task 1");
		if (left) await act(async () => number!.focus());
		await shows(number!, "15");
		await tick(LATEST);
		expect(both()).toEqual(["Task 1", 15]);
	});

	it.each([true, false])("puts what waits into the conditions of that moment, changed elsewhere and drawn already: %s", async (drawn) => {
		const [text] = await startAll(BOTH);
		await shows(text!, "Task 1");
		await act(async () => {
			tableStore(source.session).setState({ quickFilter: { op: "or", filters: [TEXT, quick("col_1", "number", "lt", 7)] } as FilterNode });
			if (!drawn) vi.advanceTimersByTime(LATEST);
		});
		await tick(LATEST);
		expect(tableStore(source.session).getState().quickFilter).toMatchObject({ op: "or", filters: [{ value: "Task 1" }, { value: 7 }] });
	});

	it.each(["东", ""])("lets what waits go on waiting during a composition, which ends with: %s", async (result) => {
		const element = await start(TEXT);
		const values = taken();
		await shows(element, "Task ");
		await tick(100);
		await compose(element, "Task d", "Task dong");
		expect(values).toEqual([]);
		await shows(element, `Task ${result}`, true);
		await end(element, result);
		await tick();
		expect(values).toEqual([]);
		await tick(LATEST);
		expect([values, element.value]).toEqual([[`Task ${result}`], `Task ${result}`]);
	});

	it.each(["Enter", "leave"])("does not concern a filter of the view: it is written once, with %s", async (way) => {
		await open({ filter: quick("col_0", "text", "contains", "Task") });
		fireEvent.click(q('[data-table-control="filter"]')!);
		await tick(200);
		const element = screen.getByRole<HTMLInputElement>("textbox", { name: "Value" });
		await act(async () => element.focus());
		for (const text of ["Task ", "Task 1"]) await shows(element, text);
		await compose(element, "Task 1d", "Task 1dong");
		await shows(element, "Task 1东", true);
		await end(element, "东");
		await tick(600);
		expect(edit).not.toHaveBeenCalled();
		if (way === "leave") await act(async () => element.blur());
		else await key("Enter");
		await tick(600);
		expect(edit).toHaveBeenCalledOnce();
		expect(source.table.schema.get()!.views.find((view) => view.id === VIEW)!.filter).toMatchObject({ filters: [{ value: "Task 1东" }] });
	});
});
