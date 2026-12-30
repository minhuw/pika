import { overlaps } from "@pika/docs-canvas";
import {
	contentOf,
	deleteElements,
	deleteEntry,
	elementAnchor,
	findElement,
	insertElement,
	patchEntry,
	plainText,
	readRich,
	setCellFills,
	slidesModule,
	tableInit,
	textAnchor,
	textAt,
} from "@pika/docs-slides";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeHandle, ModeSelection, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/slides/Canvas";
import { ShellReport } from "../src/documents/modes/slides/report";
import { Toolbar } from "../src/documents/modes/slides/Toolbar";
import { viewOf } from "../src/documents/modes/slides/view";
import { cancelComposition, MEANWHILE, selected } from "./support/composition";

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		measureText: (text: string) => ({ width: text.length * 9 }),
	} as never);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});
const turn = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));

async function setup() {
	const { client } = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "a", type: "slides", title: "Title" }] });
	const session = client.open("a");
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	const setSelection = vi.fn<(selection: ModeSelection | null) => void>();
	let bound: ModeHandle | undefined;
	const shell: ModeShell = {
		readOnly: false,
		setSelection,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		activateThread: () => {},
		activateChange: () => {},
		showHistory: () => {},
		bind: (next) => {
			bound = next;
			return () => {};
		},
		notify: () => {},
		askAgent: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
	};
	render(
		<>
			<Toolbar session={session} shell={shell} />
			<Canvas session={session} shell={shell} />
		</>,
	);
	const view = viewOf(session);
	const { id } = view.slide()!.elements[0]!;
	act(() => view.edit({ id }, { anchor: 5, head: 5 }));
	await turn();
	const field = document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!;
	return { view, id, field, setSelection, handle: () => bound!, stored: () => plainText(readRich(textAt(session.doc, id)!)) };
}

describe("the slide canvas and the shell", () => {
	it("does not update the shell from within the change of a key, and only once after a burst", async () => {
		const { field, setSelection, stored } = await setup();
		setSelection.mockClear();
		for (let i = 0; i < 300; i += 1)
			act(() => {
				field.setRangeText("x", 5 + i, 5 + i, "end");
				field.dispatchEvent(new InputEvent("input"));
			});
		const during = setSelection.mock.calls.length;
		await turn();
		expect(stored()).toBe(`Title${"x".repeat(300)}`);
		// Some timers can run in between on a slow machine, but never one for each key.
		expect(during).toBeLessThan(30);
		expect(setSelection.mock.lastCall![0]!.quote).toContain("xxx");
	});

	it("sends nothing while only the caret moves", async () => {
		const { view, setSelection } = await setup();
		setSelection.mockClear();
		for (const at of [4, 3, 2, 1]) {
			act(() => view.textSession!.select({ anchor: at, head: at }));
			await turn();
		}
		expect(setSelection).not.toHaveBeenCalled();
		act(() => view.textSession!.select({ anchor: 1, head: 3 }));
		await turn();
		expect(setSelection).toHaveBeenCalledTimes(1);
		expect(setSelection.mock.lastCall![0]!.quote).toBe("it");
	});

	it("leaves keys it does not handle to the shell, and the element alone", async () => {
		const { view, id, field, setSelection } = await setup();
		const seen: string[] = [];
		const listen = (event: KeyboardEvent) => seen.push(`${event.code || event.key}:${event.defaultPrevented}`);
		window.addEventListener("keydown", listen);
		act(() => view.textSession!.select({ anchor: 0, head: 5 }));
		// The shell must know the selection of this very moment.
		fireEvent.keyDown(field, { key: "µ", code: "KeyM", metaKey: true, ctrlKey: true, altKey: true });
		expect(setSelection.mock.lastCall![0]!.quote).toBe("Title");
		const before = view.slide()!.elements;
		for (const key of ["Delete", "Backspace", "ArrowLeft", "PageDown"]) fireEvent.keyDown(field, { key });
		fireEvent.keyDown(field, { key: "d", metaKey: true, ctrlKey: true });
		fireEvent.keyDown(field, { key: "ArrowDown" });
		window.removeEventListener("keydown", listen);
		expect(seen[0]).toBe("KeyM:false");
		expect(seen.at(-1)).toBe("ArrowDown:true");
		expect(view.slide()!.elements).toBe(before);
		expect(view.get().editing).toEqual({ id });
	});
});

describe("the place of a comment whose words are all replaced", () => {
	it("is the whole text box, until that is deleted", async () => {
		const { view, id, handle } = await setup();
		const { doc, localOrigin } = view.session;
		const words = textAnchor(doc, id, 0, 5);
		const whole = handle().rectOf(elementAnchor(doc, id))!;
		expect(handle().rectOf(words)!.width).toBeLessThan(whole.width);
		act(() => view.endEditing());
		act(() =>
			doc.transact(() => {
				textAt(doc, id)!.delete(0, 5);
				textAt(doc, id)!.insert(0, "Other");
			}, localOrigin),
		);
		await turn();
		expect(handle().rectOf(words)).toEqual(whole);
		act(() => expect(handle().reveal(words)).toBe(true));
		expect(view.get().selected).toEqual([id]);
		act(() => doc.transact(() => deleteElements(contentOf(doc), view.slide()!.id, [id]), localOrigin));
		await turn();
		expect(handle().rectOf(words)).toBeNull();
		act(() => expect(handle().reveal(words)).toBe(false));
	});

	it("is the cell of a table, until its row is deleted", async () => {
		const { view, handle } = await setup();
		const { doc, localOrigin } = view.session;
		act(() => view.endEditing());
		const cells = tableInit(
			[
				["a", "b"],
				["c", "d"],
			].map((row) => row.map((text) => [{ runs: [{ text, attrs: {} }], attrs: {} }])),
		);
		let table = "";
		act(() => {
			doc.transact(() => {
				table = insertElement(contentOf(doc), view.slide()!.id, { type: "table", x: 100, y: 100, w: 400, h: 200, ...cells });
			}, localOrigin);
		});
		await turn();
		const [row, col] = [Object.keys(cells.rows!)[1]!, Object.keys(cells.cols!)[1]!];
		const cell = `${row}:${col}`;
		const words = textAnchor(doc, table, 0, 1, cell);
		act(() =>
			doc.transact(() => {
				textAt(doc, table, cell)!.delete(0, 1);
				textAt(doc, table, cell)!.insert(0, "new");
			}, localOrigin),
		);
		await turn();
		const whole = handle().rectOf(elementAnchor(doc, table))!;
		const place = handle().rectOf(words)!;
		expect(place.width).toBeCloseTo(whole.width / 2);
		expect(place.left).toBeCloseTo(whole.left + whole.width / 2);
		expect(place.top).toBeCloseTo(whole.top + whole.height / 2);
		expect(slidesModule.resolveAnchor(doc, words)).toMatchObject({ state: "attached", address: table, excerpt: "new" });
		act(() => expect(handle().reveal(words)).toBe(true));
		act(() => doc.transact(() => deleteEntry(findElement(contentOf(doc), table).el, "rows", row), localOrigin));
		await turn();
		expect(slidesModule.resolveAnchor(doc, words)).toEqual({ state: "detached" });
		expect(handle().rectOf(words)).toBeNull();
		act(() => expect(handle().reveal(words)).toBe(false));
	});
});

describe("the view while text is edited", () => {
	it("stays for a click, and follows the caret for everything else", async () => {
		const seen: string[] = [];
		Element.prototype.scrollIntoView = function (this: Element) {
			const session = view?.textSession;
			seen.push(`${this.hasAttribute("data-slide-caret") ? "caret" : "field"} ${session?.state.range.anchor}:${session?.state.range.head}`);
		};
		let view: Awaited<ReturnType<typeof setup>>["view"] | undefined;
		try {
			({ view } = await setup());
			const { id } = view.slide()!.elements[0]!;
			act(() => view!.endEditing());
			seen.length = 0;
			// Editing begins with the caret where it was put, and never at the start of the text first.
			const at: (string | null)[] = [];
			const scroll = Element.prototype.scrollIntoView;
			Element.prototype.scrollIntoView = function (this: Element, ...args) {
				at.push(this.getAttribute("x"));
				scroll.apply(this, args);
			};
			act(() => view!.edit({ id }, { anchor: 5, head: 5 }));
			await turn();
			expect(new Set(at).size).toBe(1);
			expect(Number(at[0])).toBeGreaterThan(10);
			expect(new Set(seen)).toEqual(new Set(["caret 5:5"]));
			seen.length = 0;
			// What a double click does.
			act(() => {
				view!.clicked = { anchor: 0, head: 3 };
				view!.textSession!.select({ anchor: 0, head: 3 });
			});
			await turn();
			expect(seen).toEqual([]);
			act(() => view!.textSession!.select({ anchor: 4, head: 4 }));
			await turn();
			expect(seen).toEqual(["caret 4:4"]);
			// The same place again, but not by a click.
			act(() => view!.textSession!.select({ anchor: 0, head: 3 }));
			await turn();
			expect(seen).toEqual(["caret 4:4", "field 0:3"]);
		} finally {
			Reflect.deleteProperty(Element.prototype, "scrollIntoView");
		}
	});
});

describe("editing what is being edited already", () => {
	it("goes to the new range, in the same field", async () => {
		const { view, id, field } = await setup();
		const session = view.textSession;
		view.clicked = { anchor: 5, head: 5 };
		act(() => view.edit({ id }, { anchor: 1, head: 3 }));
		expect(view.textSession).toBe(session);
		expect(view.get().text!.range).toEqual({ anchor: 1, head: 3 });
		expect([field.selectionStart, field.selectionEnd]).toEqual([1, 3]);
		// No click has set this range, so the canvas may scroll to it.
		expect(view.clicked).toBeNull();
		act(() => view.edit({ id }, "all"));
		expect(view.get().text!.range).toEqual({ anchor: 0, head: 5 });
	});

	it("does so in a cell, and starts anew in another one", async () => {
		const { view } = await setup();
		act(() => view.insertTable(1, 2));
		await turn();
		const { id, cell } = view.get().editing!;
		const session = view.textSession!;
		act(() => session.insert("words"));
		act(() => view.edit({ id, cell }, { anchor: 1, head: 3 }));
		expect(view.textSession).toBe(session);
		expect(view.get().text!.range).toEqual({ anchor: 1, head: 3 });
		const table = view.elements()[0]!;
		if (table.type !== "table") throw new Error("no table");
		const other = `${table.rows[0]!.id}:${table.cols[1]!.id}`;
		act(() => view.edit({ id, cell: other }, "all"));
		expect(view.get().editing).toEqual({ id, cell: other });
		expect(view.textSession).not.toBe(session);
		expect(view.get().text!.text).toBe("");
	});

	it("leaves a composition alone", async () => {
		const { view, id, field, stored } = await setup();
		act(() => {
			field.dispatchEvent(new CompositionEvent("compositionstart"));
			field.setRangeText("ni", 5, 5, "end");
			field.dispatchEvent(new InputEvent("input"));
		});
		act(() => view.edit({ id }, { anchor: 0, head: 2 }));
		expect(view.textSession!.composing).toBe(true);
		expect(view.get().text).toMatchObject({ text: "Titleni", range: { anchor: 7, head: 7 } });
		act(() => {
			field.setRangeText("你", 5, 7, "end");
			field.dispatchEvent(new CompositionEvent("compositionend"));
		});
		expect(stored()).toBe("Title你");
	});
});

describe("the room around the slide", () => {
	it("is smaller at the sides of a narrow canvas, by the width of the canvas and not of the slide", async () => {
		let width = 700;
		const measured: (() => void)[] = [];
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(measure: () => void) {
					measured.push(measure);
				}
				observe() {}
				disconnect() {}
			},
		);
		const sized = (name: "offsetWidth" | "clientWidth", less: number) =>
			vi
				.spyOn(name === "offsetWidth" ? HTMLElement.prototype : Element.prototype, name as "clientWidth", "get")
				.mockImplementation(() => width - less);
		sized("offsetWidth", 0);
		// A scroll bar takes 15 px of the inner width, which must not decide.
		sized("clientWidth", 15);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(2_000);
		const { view } = await setup();
		const { w } = view.get().deck!.size;
		const seen = () => [view.get().margin, Math.round(view.get().scale * w)];
		expect(seen()).toEqual([48, 700 - 15 - 98]);
		const sets = vi.fn();
		const stop = view.store.subscribe(sets);
		width = 699;
		act(() => measured.forEach((measure) => measure()));
		expect(seen()).toEqual([24, 699 - 15 - 50]);
		act(() => measured.forEach((measure) => measure()));
		// One step for both, and none when nothing changed.
		expect(sets).toHaveBeenCalledTimes(1);
		stop();
		expect(document.querySelector<HTMLElement>("[data-slide-scroller] > div")!.style.padding).toBe("48px 24px");
	});
});

describe("the toolbar", () => {
	it("adds a slide without the strip, first with content and then like the one before", async () => {
		const { view } = await setup();
		const add = document.querySelector<HTMLElement>("[data-slides-toolbar] [aria-label='Add slide']")!;
		const first = view.get().slideId;
		fireEvent.click(add);
		expect(view.get().deck!.slides.map((slide) => slide.layout)).toEqual(["title", "content"]);
		expect(view.get().slideId).not.toBe(first);
		act(() => view.setLayout("two"));
		fireEvent.click(add);
		expect(view.get().deck!.slides.map((slide) => slide.layout)).toEqual(["title", "two", "two"]);
	});
});

describe("the focus after a choice in a menu", () => {
	/** The words of a menu item without its shortcut. */
	const nameOf = (item: HTMLElement) =>
		[...item.childNodes]
			.filter((node) => !(node instanceof Element && node.matches("[data-slot='dropdown-menu-shortcut']")))
			.map((node) => node.textContent)
			.join("");
	/** Clicks a control, then an item of the menu it opened, and tells what has the focus before the menu fades out. */
	const choose = async (control: string, label: string) => {
		await act(async () => void fireEvent.click(document.querySelector(control)!));
		const row = await waitFor(() => {
			const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((item) => nameOf(item) === label);
			expect(found).toBeDefined();
			return found!;
		});
		let focused: Element | null = null;
		await act(async () => {
			fireEvent.click(row);
			await Promise.resolve();
			focused = document.activeElement;
		});
		await waitFor(() => expect(document.querySelector("[role='menu']")).toBeNull());
		return focused;
	};

	it("is on the slide at once, not only when the menu has gone", async () => {
		const { view } = await setup();
		act(() => view.endEditing());
		const stage = document.querySelector("[data-slide-stage]");
		expect(await choose("[data-insert='chart']", "bar")).toBe(stage);
		expect(await choose("[data-insert='line']", "Arrow")).toBe(stage);
		expect(await choose("[data-slide-format] [aria-label='Line style']", "Dashed")).toBe(stage);
		expect(await choose("[data-slide-arrange]", "Send to back")).toBe(stage);
		expect(document.activeElement).toBe(stage);
	});

	it("is in the text at once when that is being edited", async () => {
		const { field } = await setup();
		expect(await choose("[data-slide-arrange]", "Bring to front")).toBe(field);
		expect(document.activeElement).toBe(field);
	});
});

describe("typing on an element that is only selected", () => {
	it("writes behind its text, and Enter still selects all of it", async () => {
		const { view, id, stored } = await setup();
		const field = () => document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!;
		act(() => view.endEditing());
		const waiting = field();
		expect(waiting.hasAttribute("data-standby")).toBe(true);
		expect(waiting.readOnly).toBe(false);
		expect(document.activeElement).toBe(waiting);
		act(() => {
			waiting.setRangeText("!", waiting.selectionStart, waiting.selectionEnd, "end");
			waiting.dispatchEvent(new InputEvent("input"));
		});
		expect(field()).toBe(waiting);
		expect(view.get().editing).toEqual({ id });
		expect(stored()).toBe("Title!");
		act(() => view.endEditing());
		const next = field();
		fireEvent.keyDown(next, { key: "Enter" });
		expect(field()).toBe(next);
		expect(view.textSession!.state.range).toEqual({ anchor: 0, head: 6 });
	});
});

describe("the place of a new element", () => {
	it("is free as long as there is room", async () => {
		const { view } = await setup();
		act(() => view.endEditing());
		const made: string[] = [];
		for (let i = 0; i < 3; i++)
			act(() => {
				view.insertShape("rect");
				made.push(view.get().selected[0]!);
			});
		const all = view.slide()!.elements;
		for (const id of made) {
			const el = all.find((entry) => entry.id === id)!;
			for (const other of all) if (other !== el) expect(overlaps(el, other)).toBe(false);
		}
	});
});

describe("the numbers of a chart", () => {
	/** A canvas of this size, with 100 px of it for the speaker notes. */
	const sized = (width: number, height: number) => {
		vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(width);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(height);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
	};

	it("stand where the chart is not, with controls that name what they delete", async () => {
		sized(1400, 900);
		const { view } = await setup();
		act(() => view.insertChart("bar"));
		const [id] = view.get().selected;
		const place = (x: number, y: number) => {
			act(() => view.commit(new Map([[id!, { x, y, w: 500, h: 300, rot: 0 }]])));
			act(() => view.set({ selected: [id!], dataOpen: true }));
			const { classList, dataset } = document.querySelector<HTMLElement>("[data-chart-grid]")!;
			expect(dataset.chartGrid).toBe("floating");
			return ["left-3", "right-3", "top-14", "bottom-12", "bottom-3"].filter((name) => classList.contains(name));
		};
		expect(place(60, 100)).toEqual(["right-3", "bottom-3"]);
		expect(place(700, 100)).toEqual(["left-3", "bottom-12"]);
		expect(place(700, 400)).toEqual(["left-3", "top-14"]);
		fireEvent.click(document.querySelector("[data-chart-grid] [data-tip='Delete series Series 2']")!);
		fireEvent.click(document.querySelector("[data-chart-grid] [data-tip='Delete D']")!);
		const chart = view.elements()[0]!;
		expect(chart.type === "chart" && [chart.series.length, chart.cats.map((cat) => cat.label)]).toEqual([1, ["A", "B", "C"]]);
	});
});

describe("the dock of the numbers of a chart", () => {
	it("is used where nothing is free beside the chart, takes room from the canvas, and gives it back", async () => {
		vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1400);
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(900);
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(100);
		const { view } = await setup();
		act(() => view.insertChart("bar"));
		const [id] = view.get().selected;
		const grid = () => document.querySelector<HTMLElement>("[data-chart-grid]");
		const dock = document.querySelector<HTMLElement>("[data-chart-dock]")!;
		const box = (x: number, y: number, w: number, h: number) => {
			act(() => view.commit(new Map([[id!, { x, y, w, h, rot: 0 }]])));
			act(() => view.set({ selected: [id!], dataOpen: true }));
			return grid()!.dataset.chartGrid;
		};
		expect(box(60, 100, 1160, 600)).toBe("docked");
		expect(dock.style.height).toBe("100px");
		// A cell keeps the focus when the grid leaves the dock.
		const cell = grid()!.querySelector("input")!;
		act(() => cell.focus());
		expect(box(60, 100, 500, 300)).toBe("floating");
		expect(dock.style.height).toBe("");
		expect(document.activeElement).toBe(cell);
		// Below the chart it is only as high as the room there: the canvas is 800 px high, and the chart ends near 540.
		expect(box(60, 0, 1160, 500)).toBe("floating");
		const height = Number.parseFloat(grid()!.style.maxHeight);
		expect([height > 200, height < 250]).toEqual([true, true]);
		// Zoomed in, the slide moves under a floating grid.
		act(() => view.set({ zoom: 2 }));
		expect(grid()!.dataset.chartGrid).toBe("docked");
		fireEvent.click(grid()!.querySelector("[aria-label='Close']")!);
		expect(grid()).toBeNull();
		expect(dock.style.height).toBe("");
	});
});

describe("the format bar", () => {
	it("changes the type of a chart in a menu that marks the current one", async () => {
		const { view } = await setup();
		act(() => view.insertChart("bar"));
		await act(async () => void fireEvent.click(document.querySelector("[data-chart-kind='bar']")!));
		const items = await waitFor(() => {
			const found = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")];
			expect(found.length).toBeGreaterThan(2);
			return found;
		});
		expect(items.filter((item) => item.querySelector("svg")).map((item) => item.textContent)).toEqual(["bar"]);
		await act(async () => void fireEvent.click(items.find((item) => item.textContent === "line")!));
		expect(view.elements()[0]).toMatchObject({ chart: "line" });
	});

	it("shows the format of what is selected now, and follows a change of it", async () => {
		const { view } = await setup();
		const [title, subtitle] = view.slide()!.elements.map((el) => el.id);
		const size = () => document.querySelector<HTMLInputElement>("input[aria-label='Font size']")!.value;
		const pressed = (label: string) => document.querySelector(`[data-slide-format] [aria-label="${label}"]`)!.getAttribute("aria-pressed");
		act(() => view.select([title!]));
		expect([size(), pressed("Bold")]).toEqual(["54", "true"]);
		act(() => view.select([subtitle!]));
		expect([size(), pressed("Bold")]).toEqual(["24", "false"]);
		act(() => view.formatParagraph({ align: "right" }));
		expect(pressed("Align right")).toBe("true");
		act(() => view.formatParagraph({ list: "bullet" }));
		expect(pressed("Bullets")).toBe("true");
	});

	it.each([
		["isComposing", { isComposing: true }],
		["key code 229", { keyCode: 229 }],
	])("leaves Enter and Escape in the font size field to the input method (%s)", async (_, composing) => {
		const { view } = await setup();
		const { id } = view.slide()!.elements[0]!;
		act(() => view.select([id]));
		const field = document.querySelector<HTMLInputElement>("input[aria-label='Font size']")!;
		const format = vi.spyOn(view, "formatText");
		act(() => field.focus());
		fireEvent.change(field, { target: { value: "32" } });
		for (const key of ["Enter", "Escape"]) {
			// True: nothing prevented the default action of the key.
			expect(fireEvent.keyDown(field, { key, ...composing })).toBe(true);
			expect(document.activeElement).toBe(field);
			expect(field.value).toBe("32");
			expect(format).not.toHaveBeenCalled();
		}
		fireEvent.keyDown(field, { key: "Enter" });
		expect(document.activeElement).not.toBe(field);
		expect(format.mock.calls).toEqual([[{ size: 32 }]]);
		expect(field.value).toBe("32");
	});
});

describe("a cell of the chart data that somebody else writes meanwhile", () => {
	it.each([
		["a number", 1],
		["the name of a category", 0],
	])("keeps their value of %s when it ends as it began, and else takes the new one", async (_name, column) => {
		const { view } = await setup();
		act(() => view.insertChart("bar"));
		const { id } = view.elements()[0]!;
		act(() => view.set({ dataOpen: true }));
		const cell = () => document.querySelectorAll<HTMLInputElement>("[data-chart-grid] tbody tr:first-child input")[column]!;
		const others = (value: number) =>
			act(() =>
				view.session.doc.transact(() => {
					const el = findElement(contentOf(view.session.doc), id).el;
					const chart = view.elements()[0]!;
					if (chart.type !== "chart") throw new Error("No chart was inserted");
					const cat = chart.cats[0]!.id;
					if (column === 0) patchEntry(el.get("cats"), cat, { label: String(value) });
					else el.get("vals").set(`${chart.series[0]!.id}:${cat}`, value);
				}, "somebody else"),
			);
		const began = cell().value;
		act(() => cell().focus());
		fireEvent.change(cell(), { target: { value: "7" } });
		others(71);
		fireEvent.change(cell(), { target: { value: began } });
		act(() => cell().blur());
		expect(cell().value).toBe("71");

		act(() => cell().focus());
		fireEvent.change(cell(), { target: { value: "8" } });
		others(72);
		fireEvent.change(cell(), { target: { value: "83" } });
		act(() => cell().blur());
		expect(cell().value).toBe("83");
	});
});

describe("undo in a cell of the chart data", () => {
	it("is about what was typed there, and never reaches the document", async () => {
		const { view } = await setup();
		act(() => view.insertChart("bar"));
		act(() => view.set({ dataOpen: true }));
		const cell = document.querySelectorAll<HTMLInputElement>("[data-chart-grid] tbody tr:first-child input")[1]!;
		const began = cell.value;
		const undo = vi.spyOn(view.undo, "undo");
		act(() => cell.focus());
		fireEvent.input(cell, { target: { value: "7" } });
		fireEvent.keyDown(cell, { key: "z", ctrlKey: true });
		expect(cell.value).toBe(began);
		fireEvent.keyDown(cell, { key: "z", ctrlKey: true });
		expect(undo).not.toHaveBeenCalled();
		expect(view.elements()).toHaveLength(1);
	});
});

describe("a cancelled composition in the chart data", () => {
	it.each(MEANWHILE.flatMap((when) => [[when, "a number", 1] as const, [when, "the name of a category", 0] as const]))(
		"writes nothing while %s: %s",
		async (when, _name, column) => {
			const { view } = await setup();
			act(() => view.insertChart("bar"));
			const { id } = view.elements()[0]!;
			act(() => view.set({ dataOpen: true }));
			const cell = () => document.querySelectorAll<HTMLInputElement>("[data-chart-grid] tbody tr:first-child input")[column]!;
			const began = cell().value;
			const edit = vi.spyOn(view, "editChart");
			await cancelComposition(cell(), when, () =>
				act(() =>
					view.session.doc.transact(() => {
						const el = findElement(contentOf(view.session.doc), id).el;
						const chart = view.elements()[0]!;
						if (chart.type !== "chart") throw new Error("No chart was inserted");
						const cat = chart.cats[0]!.id;
						if (column === 0) patchEntry(el.get("cats"), cat, { label: "71" });
						else el.get("vals").set(`${chart.series[0]!.id}:${cat}`, 71);
					}, "somebody else"),
				),
			);
			const now = when === MEANWHILE[0] ? began : "71";
			expect(cell().value).toBe(now);
			if (when === MEANWHILE[0]) expect(selected(cell())).toBe(began);
			act(() => cell().blur());
			expect(edit).not.toHaveBeenCalled();
			expect(cell().value).toBe(now);
		},
	);
});

describe("a table cell with a fill of its own", () => {
	it("shows the colour in the format bar that the slide draws its text in", async () => {
		const { view } = await setup();
		act(() => view.insertTable(2, 2));
		const table = view.elements()[0]!;
		if (table.type !== "table") throw new Error("No table was inserted");
		const [filled, plain] = table.cols.map((col) => `${table.rows[1]!.id}:${col.id}`) as [string, string];
		act(() => view.run(() => setCellFills(findElement(contentOf(view.session.doc), table.id).el, { [filled]: "accent" })));
		const colour = async (cell: string) => {
			act(() => view.edit({ id: table.id, cell }, "all"));
			await turn();
			return view.textFormat()!.run.color;
		};
		expect(await colour(filled)).toBe("onAccent");
		expect(await colour(plain)).toBe("text");
	});
});

describe("ShellReport", () => {
	it("sends the last of several changes, once, and flushes on demand", () => {
		vi.useFakeTimers();
		const shell = { setSelection: vi.fn(), layoutChanged: vi.fn() };
		const report = new ShellReport(shell);
		const make =
			(quote: string, place = "") =>
			() => ({
				selection: {
					anchor: { kind: "element", data: {}, quote, label: "L" },
					quote,
					label: "L",
					rect: () => null,
				} as unknown as ModeSelection,
				place,
			});
		report.selection(make("a"));
		report.selection(make("b"));
		report.moved();
		expect(shell.setSelection).not.toHaveBeenCalled();
		vi.runAllTimers();
		expect(shell.setSelection).toHaveBeenCalledTimes(1);
		expect(shell.layoutChanged).toHaveBeenCalledTimes(1);
		report.selection(make("b"));
		vi.runAllTimers();
		expect(shell.setSelection).toHaveBeenCalledTimes(1);
		report.selection(make("b", "elsewhere"));
		report.flush();
		expect(shell.setSelection).toHaveBeenCalledTimes(2);
		report.stop();
		vi.useRealTimers();
	});
});

describe("undo and redo show what they changed", () => {
	const command = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
	/** The key where the focus is, as the next one of the owner. */
	const press = async (shiftKey = false) => {
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", shiftKey, ...command }));
		await turn();
	};
	const type = async (field: HTMLTextAreaElement, text: string) => {
		await act(async () => {
			field.focus();
			field.setSelectionRange(field.value.length, field.value.length);
			field.setRangeText(text, field.value.length, field.value.length, "end");
			field.dispatchEvent(new InputEvent("input"));
		});
	};
	const open = () => document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]:not([data-standby])");
	const notes = () => document.querySelector<HTMLTextAreaElement>("[data-slide-notes] textarea");
	/** Whether a key pressed now reaches the slide or a text on it. */
	const onCanvas = () => document.activeElement?.closest("[role=application]") != null;

	/** A deck of four, each with a text; the owner has written on 1, on 3, in the notes of 2, and is in a text on 4. */
	async function written() {
		const base = await setup();
		const { view } = base;
		act(() => {
			for (let i = 0; i < 3; i += 1) view.addSlide("content");
		});
		const { slides } = view.get().deck!;
		const texts = slides.map((slide) => slide.elements[0]!.id);
		const write = async (i: number, text: string) => {
			act(() => view.open(slides[i]!.id));
			act(() => view.edit({ id: texts[i]! }, "all"));
			await turn();
			await type(open()!, text);
		};
		act(() => view.undo.clear());
		await write(0, "one");
		await write(2, "three");
		act(() => view.open(slides[1]!.id));
		await turn();
		await type(notes()!, "notes");
		await write(3, "four");
		const at = () => {
			const { slideId, selected } = view.get();
			const shown = document.querySelector<HTMLElement>("[data-slide-stage]")!.dataset.slideStage;
			expect(shown).toBe(slideId);
			return [slides.findIndex((slide) => slide.id === slideId) + 1, texts.indexOf(selected[0]!) + 1, onCanvas()];
		};
		return { ...base, slides, texts, write, at };
	}

	it("goes from an open text to each slide in turn, and the keyboard goes along", async () => {
		const { view, at, texts } = await written();
		expect(view.undo.undoStack).toHaveLength(4);
		const field = open();
		await press();
		// The words of the open text: it stays as it is.
		expect([at(), open() === field, field!.value, document.activeElement === field]).toEqual([[4, 4, true], true, "", true]);
		await press();
		expect([at(), notes()!.value, view.get().editing]).toEqual([[2, 0, true], "", null]);
		await press();
		expect(at()).toEqual([3, 3, true]);
		await press();
		expect(at()).toEqual([1, 1, true]);
		expect(view.get().canUndo).toBe(false);
		await press(true);
		expect(at()).toEqual([1, 1, true]);
		await press(true);
		expect(at()).toEqual([3, 3, true]);
		await press(true);
		expect([at(), notes()!.value]).toEqual([[2, 0, true], "notes"]);
		await press(true);
		expect(at()).toEqual([4, 4, true]);
		expect([view.get().canRedo, view.get().selected]).toEqual([false, [texts[3]]]);
	});

	it("opens the notes for a step in them, and lets go of the notes of another slide with the keyboard", async () => {
		const { view, slides, at } = await written();
		act(() => view.open(slides[1]!.id));
		act(() => view.set({ notes: false }));
		act(() => view.edit({ id: slides[1]!.elements[0]!.id }, "all"));
		await turn();
		await press();
		expect([at()[0], notes()]).toEqual([4, null]);
		await press();
		expect([at()[0], notes()!.value]).toEqual([2, ""]);
		await act(async () => notes()!.focus());
		await press();
		expect(at()).toEqual([3, 3, true]);
	});

	it("opens the notes under a text of the same slide, which stays open", async () => {
		const { view, slides } = await written();
		act(() => void view.undo.undo());
		act(() => view.open(slides[1]!.id));
		act(() => view.set({ notes: false }));
		act(() => view.edit({ id: slides[1]!.elements[0]!.id }, "all"));
		await turn();
		const field = open();
		await press();
		expect([open() === field, document.activeElement === field, notes()!.value]).toEqual([true, true, ""]);
	});

	it("leaves a text for another element of the same slide, and selects that", async () => {
		const { view, slides, texts } = await written();
		const [, other] = slides[3]!.elements;
		act(() => view.select([other!.id]));
		act(() => view.nudge(10, 0));
		act(() => view.edit({ id: texts[3]! }, "all"));
		await turn();
		await press();
		expect([view.get().selected, view.get().editing, onCanvas()]).toEqual([[other!.id], null, true]);
		await press();
		expect([view.get().selected, plainText(readRich(view.textOf({ id: texts[3]! })))]).toEqual([[texts[3]], ""]);
	});

	it("goes with the caret to the other cell of an open table, and selects the table from elsewhere", async () => {
		const { view, slides, write } = await written();
		act(() => view.insertTable(2, 2));
		const table = view.slide()!.elements.at(-1)!;
		if (table.type !== "table") throw new Error("no table");
		const cells = table.cols.map((col) => `${table.rows[0]!.id}:${col.id}`);
		for (const [i, cell] of cells.entries()) {
			act(() => view.edit({ id: table.id, cell }, "all"));
			await turn();
			await type(open()!, `cell ${i}`);
		}
		await press();
		expect(view.get().editing).toEqual({ id: table.id, cell: cells[1] });
		await press();
		expect([view.get().editing, open()!.value]).toEqual([{ id: table.id, cell: cells[0] }, ""]);
		expect(document.activeElement).toBe(open());
		await press(true);
		await write(0, "x");
		await press();
		await press();
		expect([view.get().slideId, view.get().selected, view.get().editing, onCanvas()]).toEqual([slides[3]!.id, [table.id], null, true]);
	});

	it("shows the chart whose numbers change, and does not lose the keyboard with them", async () => {
		const { view, slides, at } = await written();
		act(() => view.insertChart("bar"));
		const [chart] = view.get().selected;
		const cell = () => document.querySelector<HTMLInputElement>("[data-chart-grid] input[inputmode=decimal]")!;
		act(() => view.editChart(chart!, ({ vals }) => void vals.set([...vals.keys()][0]!, 9)));
		await act(async () => cell().focus());
		const input = cell();
		await press();
		expect([view.get().dataOpen, cell() === input, document.activeElement === input]).toEqual([true, true, true]);
		// The chart itself goes, and the text of slide 4 comes next.
		await press();
		expect([at()[0], onCanvas(), view.get().dataOpen]).toEqual([4, true, false]);
		await press(true);
		await press(true);
		act(() => view.open(slides[0]!.id));
		await turn();
		await act(async () => document.querySelector<HTMLElement>("[data-slide-stage]")!.focus());
		await press();
		expect([at()[0], view.get().selected, onCanvas()]).toEqual([4, [chart], true]);
	});

	it("does nothing to a text that is being composed, and writes nothing", async () => {
		const { view, stored } = await written();
		await press();
		const field = open()!;
		await act(async () => {
			fireEvent.compositionStart(field);
			field.setRangeText("zhong", 0, 0, "end");
			fireEvent.input(field, { isComposing: true });
		});
		const redo = view.undo.redoStack.length;
		await act(async () => void view.undo.undo());
		await turn();
		expect([open() === field, field.value, document.activeElement === field]).toEqual([true, "zhong", true]);
		expect([view.undo.redoStack.length, view.get().editing !== null]).toEqual([redo + 1, true]);
		await act(async () => void view.undo.undo());
		await act(async () => void view.undo.undo());
		expect([open() === field, stored()]).toEqual([true, "Title"]);
	});

	it("does nothing to notes that are being composed", async () => {
		const { view, slides } = await written();
		act(() => view.open(slides[1]!.id));
		await turn();
		const field = notes()!;
		await act(async () => {
			field.focus();
			fireEvent.compositionStart(field);
			field.setRangeText("zhong", field.value.length, field.value.length, "end");
			fireEvent.input(field, { isComposing: true });
		});
		await act(async () => void view.undo.undo());
		expect([notes() === field, field.value, view.get().canRedo]).toEqual([true, "noteszhong", true]);
	});
});

it.each(["text", "notes"] as const)(
	"keeps what an input method commits in the %s of a slide that somebody else deleted meanwhile",
	async (where) => {
		const memory = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "a", type: "slides", title: "Title" }] });
		const session = memory.client.open("a");
		const other = memory.addClient().client.open("a");
		await waitFor(() => expect([session, other].map(({ connection }) => connection.get().state)).toEqual(["live", "live"]));
		const shell = {
			readOnly: false,
			threads: [],
			changes: [],
			pending: [],
			activeChange: null,
			setSelection() {},
			activateThread() {},
			activateChange() {},
			bind: () => () => {},
			notify() {},
			layoutChanged() {},
			setPresenting() {},
		};
		render(<Canvas session={session} shell={shell as unknown as ModeShell} />);
		const view = viewOf(session);
		const { id, elements } = view.get().deck!.slides[0]!;
		if (where === "text") act(() => view.edit({ id: elements[0]!.id }, "all"));
		const field = document.querySelector<HTMLTextAreaElement>(
			where === "text" ? "[data-slide-text-field]" : "textarea[aria-label='Speaker notes']",
		)!;
		const compose = (text: string) => {
			field.value = text;
			fireEvent.input(field, { isComposing: true });
		};
		await act(async () => {
			field.focus();
			fireEvent.compositionStart(field);
			compose("nihao");
		});
		await act(async () => other.doc.transact(() => void contentOf(other.doc).get("slides").delete(id), other.localOrigin));
		await turn();
		expect(field.isConnected).toBe(true);
		await act(async () => {
			compose("你好");
			fireEvent.compositionEnd(field);
		});
		await waitFor(() => expect(session.lostTexts!.get().map(({ text }) => text)).toEqual(["你好"]));
		expect(view.get().deck!.slides).toEqual([]);
		session.close();
		other.close();
	},
);
