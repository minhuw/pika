import { overlaps, plainText, readRich } from "@pika/docs-canvas";
import { TextSession } from "@pika/docs-canvas/editor";
import {
	contentOf,
	diagramModule,
	type EdgeElement,
	elementAnchor,
	ICON_NAMES,
	layoutLabel,
	layoutNode,
	type NodeElement,
	setBox,
	setParent,
	textAnchor,
	wordsOf,
} from "@pika/docs-diagram";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Stepper } from "../src/documents/canvas/controls";
import type { ModeHandle, ModeSelection, ModeShell, ThreadMark } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/diagram/Canvas";
import { IconPicker } from "../src/documents/modes/diagram/IconPicker";
import { Strip } from "../src/documents/modes/diagram/Strip";
import { shownPage, viewOf } from "../src/documents/modes/diagram/view";
import { cancelComposition, MEANWHILE, selected } from "./support/composition";

beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		measureText: (text: string) => ({ width: text.length * 9 }),
	} as never);
	Element.prototype.setPointerCapture = () => {};
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	Reflect.deleteProperty(Element.prototype, "setPointerCapture");
});
const turn = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));

async function setup() {
	const backend = createMemoryDocuments({ modules: [diagramModule], seed: [{ id: "a", type: "diagram", title: "A" }] });
	const open = async (client = backend.client) => {
		const session = client.open("a");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = viewOf(session);
		await waitFor(() => expect(view.get().diagram).not.toBeNull());
		return view;
	};
	const view = await open();
	const notify = vi.fn();
	const setSelection = vi.fn<(selection: ModeSelection | null) => void>();
	let bound: ModeHandle | undefined;
	let changes: ModeShell["changes"] = [];
	const shell = (readOnly: boolean, threads: readonly ThreadMark[]): ModeShell => ({
		readOnly,
		setSelection,
		threads,
		changes,
		pending: [],
		activeChange: null,
		activateThread: () => {},
		activateChange: () => {},
		showHistory: () => {},
		bind: (next) => {
			bound = next;
			return () => {};
		},
		notify,
		askAgent: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
	});
	const ui = (readOnly: boolean, threads: readonly ThreadMark[] = []) => (
		<>
			<Strip session={view.session} shell={shell(readOnly, threads)} />
			<Canvas session={view.session} shell={shell(readOnly, threads)} />
		</>
	);
	const mounted = render(ui(false));
	// The canvas has no size here, so that a pixel is a unit of the page and the origin is at its corner.
	const canvas = document.querySelector<HTMLElement>("[data-diagram-canvas]")!;
	const pointer = (x: number, y: number) => ({ clientX: x, clientY: y, button: 0, pointerId: 1 });
	return {
		view,
		canvas,
		notify,
		setSelection,
		handle: () => bound!,
		secondPerson: () => open(backend.addClient().client),
		setReadOnly: (readOnly: boolean) => mounted.rerender(ui(readOnly)),
		setThreads: (threads: readonly ThreadMark[]) => mounted.rerender(ui(false, threads)),
		setChanges: (next: ModeShell["changes"]) => {
			changes = next;
			mounted.rerender(ui(false));
		},
		shape: (x: number, y: number, more: Record<string, unknown> = {}): string => {
			let id = "";
			act(() => {
				id = view.insertShape("rect", { x: x + 60, y: y + 30 }, { size: { w: 120, h: 60 }, ...more });
			});
			return id;
		},
		node: (id: string) => view.element(id) as NodeElement,
		down: (x: number, y: number, target: Element = canvas) => fireEvent.pointerDown(target, pointer(x, y)),
		move: (x: number, y: number) => fireEvent.pointerMove(canvas, pointer(x, y)),
		up: (x: number, y: number) => fireEvent.pointerUp(canvas, pointer(x, y)),
		doubleClick: (x: number, y: number) => fireEvent.doubleClick(canvas, pointer(x, y)),
		field: () => document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!,
		words: (id: string) => plainText(readRich(view.textOf(id))),
		stored: () => JSON.stringify(contentOf(view.session.doc).toJSON()),
	};
}
const type = (field: HTMLTextAreaElement, text: string) =>
	act(() => {
		field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
		field.dispatchEvent(new InputEvent("input"));
	});
/** What an input method shows before it is done: the field changes and the document does not. */
const compose = (field: HTMLTextAreaElement, text: string) =>
	act(() => {
		field.dispatchEvent(new CompositionEvent("compositionstart"));
		field.setRangeText(text, field.selectionStart, field.selectionEnd, "end");
		field.dispatchEvent(new InputEvent("input", { isComposing: true }));
	});

/** How browsers mark a key that belongs to an input method. Safari reports the one that ends a composition only as 229. */
const COMPOSITION = [
	["isComposing", { isComposing: true }],
	["the key code 229", { keyCode: 229 }],
] as const;

describe("the pointer on the canvas", () => {
	it("drags a shape into a container and out again", async () => {
		const { view, shape, node, down, move, up } = await setup();
		const box = shape(300, 0, { container: true, size: { w: 320, h: 200 } });
		const { x, y } = node(box);
		const a = shape(0, 400);
		down(60, 430);
		move(x + 100, y + 100);
		expect(view.get().target).toBe(box);
		up(x + 100, y + 100);
		expect(node(a).parent).toBe(box);
		expect(view.get()).toMatchObject({ preview: null, target: null, selected: [a] });
		const now = node(a);
		down(now.x + 60, now.y + 30);
		move(60, 630);
		up(60, 630);
		expect(node(a).parent).toBeNull();
	});

	it("draws a line from shape to shape", async () => {
		const { view, shape, down, move, up } = await setup();
		const [a, b] = [shape(0, 0), shape(400, 0)];
		act(() => view.set({ drawing: true }));
		down(60, 30);
		move(200, 30);
		move(460, 30);
		up(460, 30);
		expect(view.get()).toMatchObject({ drawing: false, draft: null });
		const [line] = view.elements() as EdgeElement[];
		expect(line).toMatchObject({ type: "edge", from: { el: a }, to: { el: b } });
	});

	it("goes one step into the text with a click on what is selected, and ends editing with one beside it", async () => {
		const { view, shape, down, up, field } = await setup();
		const a = shape(0, 0);
		down(60, 30);
		up(60, 30);
		expect(view.get().editing).toEqual({ id: a });
		expect(document.activeElement).toBe(field());
		down(600, 600);
		up(600, 600);
		expect(view.get()).toMatchObject({ editing: null, selected: [] });
	});
});

describe("a drag at the edge of the canvas", () => {
	const WIDTH = 1000;
	const HEIGHT = 800;
	/** A canvas with a size, and frames that come only when the test asks for them, 20 ms apart. */
	const sized = async () => {
		const frames = new Map<number, FrameRequestCallback>();
		let made = 0;
		let time = 0;
		vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
			made += 1;
			frames.set(made, run);
			return made;
		});
		vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
		const mounted = await setup();
		vi.spyOn(mounted.canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: WIDTH, height: HEIGHT } as DOMRect);
		// React and the menus may ask for frames too.
		frames.clear();
		return {
			...mounted,
			waiting: () => frames.size,
			frame: () => {
				time += 20;
				const now = [...frames.values()];
				frames.clear();
				act(() => {
					for (const run of now) run(time);
				});
			},
		};
	};

	it("pans on its own, faster farther out, and keeps the shape under the resting pointer", async () => {
		const { view, shape, node, down, move, up, frame, waiting } = await sized();
		const a = shape(400, 400);
		act(() => view.set({ grid: false }));
		down(460, 430);
		move(700, 430);
		expect(waiting()).toBe(0);
		const step = (x: number) => {
			move(x, 430);
			const before = view.get().port.x;
			frame();
			return before - view.get().port.x;
		};
		const [near, atEdge, beyond] = [step(WIDTH - 20), step(WIDTH), step(WIDTH + 80)];
		expect(near).toBeGreaterThan(0);
		expect(atEdge).toBeGreaterThan(near!);
		expect(beyond).toBeGreaterThan(atEdge!);
		for (let i = 0; i < 100; i += 1) frame();
		const { port, preview } = view.get();
		expect(port.x).toBeLessThan(-WIDTH);
		expect(port.y).toBe(0);
		const { box } = preview!.get(a)!;
		expect(box!.x + 60 + port.x).toBeCloseTo(WIDTH + 80, 0);
		up(WIDTH + 80, 430);
		expect(waiting()).toBe(0);
		expect(node(a).x).toBeCloseTo(box!.x, 0);
	});

	it("goes to the left and up as well, and rests when the pointer comes back", async () => {
		const { view, shape, down, move, frame, waiting } = await sized();
		shape(400, 400);
		down(460, 430);
		move(-10, 5);
		frame();
		expect(view.get().port.x).toBeGreaterThan(0);
		expect(view.get().port.y).toBeGreaterThan(0);
		move(500, 400);
		const { port } = view.get();
		frame();
		expect(waiting()).toBe(0);
		expect(view.get().port).toEqual(port);
	});

	it("takes along the frame of a selection, the end of a new line, and the corner of a shape", async () => {
		const { view, shape, node, down, move, up, frame } = await sized();
		const [a, far] = [shape(400, 400), shape(1500, 400)];
		// A frame that is pulled over the shape outside of the view.
		down(700, 300);
		move(WIDTH + 50, 600);
		while (view.get().port.x > -900) frame();
		expect(view.get().selected).toEqual([far]);
		up(WIDTH + 50, 600);

		act(() => view.set({ port: { x: 0, y: 0, k: 1 }, drawing: true }));
		down(460, 430);
		move(WIDTH + 50, 700);
		for (let i = 0; i < 10; i += 1) frame();
		const { draft, port } = view.get();
		expect(port.x).toBeLessThan(0);
		expect(Math.abs(draft!.p2.x + port.x - (WIDTH + 50))).toBeLessThanOrEqual(5);
		up(WIDTH + 50, 700);
		expect(view.elements()).toMatchObject([{ type: "edge", from: { el: a }, to: null, p2: draft!.p2 }]);

		act(() => {
			view.set({ port: { x: 0, y: 0, k: 1 } });
			view.select([a]);
		});
		down(520, 460, document.querySelector("[data-handle=se]")!);
		move(WIDTH + 50, 500);
		for (let i = 0; i < 10; i += 1) frame();
		up(WIDTH + 50, 500);
		expect(Math.abs(node(a).x + node(a).w + view.get().port.x - (WIDTH + 50))).toBeLessThanOrEqual(5);
	});

	it.each(["pointer up", "pointercancel", "Escape", "unmount"])("stops on %s", async (how) => {
		const { view, canvas, shape, down, move, up, frame, waiting } = await sized();
		shape(400, 400);
		down(460, 430);
		move(WIDTH + 50, 430);
		frame();
		expect(waiting()).toBe(1);
		if (how === "pointer up") up(WIDTH + 50, 430);
		else if (how === "pointercancel") fireEvent.pointerCancel(canvas, { pointerId: 1 });
		else if (how === "Escape") fireEvent.keyDown(canvas, { key: "Escape" });
		else cleanup();
		expect(waiting()).toBe(0);
		const { port } = view.get();
		frame();
		expect(view.get().port).toEqual(port);
	});

	it("does not begin without a drag, for a mere click, or while the view itself is dragged", async () => {
		const { canvas, shape, down, move, up, waiting } = await sized();
		shape(880, 400);
		move(WIDTH - 5, 430);
		down(WIDTH - 5, 430);
		move(WIDTH - 4, 430);
		expect(waiting()).toBe(0);
		up(WIDTH - 4, 430);
		fireEvent.keyDown(canvas, { key: " " });
		down(500, 100);
		move(WIDTH + 50, 100);
		expect(waiting()).toBe(0);
	});
});

describe("text in a shape", () => {
	it("writes what is typed, as one step of undo", async () => {
		const { view, shape, field, words } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		for (const letter of "Hello") type(field(), letter);
		expect(words(a)).toBe("Hello");
		act(() => view.endEditing());
		expect(plainText((view.element(a) as NodeElement).text)).toBe("Hello");
		act(() => void view.undo.undo());
		expect(words(a)).toBe("");
		expect(view.element(a)).toBeDefined();
	});

	it("widens a manually sized shape then grows it down and moves its connector in the same undo step", async () => {
		const { view, shape, field, words, node, stored } = await setup();
		const a = shape(80, 80);
		const b = shape(80, 480);
		let line = "";
		act(() => {
			line = view.connect({ el: a, port: [0.5, 1] }, { el: b, port: [0.5, 0] }, { x: 140, y: 140 }, { x: 140, y: 480 });
			view.edit({ id: a }, "all");
		});
		const start = () => (view.element(line) as EdgeElement).points[0]!.y;
		const before = stored();
		const oldEnd = start();
		const label = "Gateway 春季版画工作坊的场地预约和材料准备安排 Friday".repeat(3);
		type(field(), label);
		act(() => view.endEditing());
		expect(node(a)).toMatchObject({ x: 20, y: 80, w: 240, pinned: true });
		expect(node(a).h).toBeGreaterThan(60);
		expect(layoutNode(node(a), view.get().diagram!.theme).overflowY).toBe(0);
		expect(start()).toBe(80 + node(a).h);
		const height = node(a).h;
		act(() => void view.undo.undo());
		expect(stored()).toBe(before);
		expect(start()).toBe(oldEnd);
		act(() => void view.undo.redo());
		expect(words(a)).toBe(label);
		expect(node(a).h).toBe(height);
		act(() => view.edit({ id: a }, "all"));
		type(field(), "Short");
		act(() => view.endEditing());
		expect(node(a).h).toBe(height);
	});

	it("caps widening for a whole typing session, undoing a push and the new words together", async () => {
		const { view, shape, field, node, stored } = await setup();
		const a = shape(80, 80),
			b = shape(80, 180),
			side = shape(400, 180);
		act(() => view.edit({ id: a }, "all"));
		const before = stored();
		for (let i = 0; i < 5; i++) type(field(), "今天晚上交接钥匙确认时间地点负责人");
		act(() => view.endEditing());
		expect(node(a).w).toBe(240);
		expect(node(b).y).toBeGreaterThan(180);
		expect(node(b).y).toBe(node(a).y + node(a).h + 24);
		expect(node(side)).toMatchObject({ x: 400, y: 180 });
		const after = stored();
		act(() => void view.undo.undo());
		expect(stored()).toBe(before);
		act(() => void view.undo.redo());
		expect(stored()).toBe(after);
	});

	it.each(["diamond", "cylinder", "parallelogram", "roundRect"] as const)(
		"previews growth during composition in a %s and commits exactly that geometry",
		async (shape) => {
			const { view, field, node, stored, down } = await setup();
			let id = "";
			act(() => {
				id = view.insertShape(shape, { x: 100, y: 100 }, { size: { w: 128, h: 30 } });
				view.edit({ id }, "all");
			});
			const before = stored();
			compose(field(), "工作坊的场地预约和材料准备安排".repeat(3));
			const preview = shownPage(view.page()!, view.get()).elements.find((el) => el.id === id)!;
			if (preview.type !== "node") throw new Error("expected the edited shape");
			expect(layoutNode(preview, view.get().diagram!.theme).overflowY).toBe(0);
			expect(preview.w).toBe(256);
			expect(stored()).toBe(before);
			down(600, 600);
			expect(node(id)).toMatchObject({ x: preview.x, y: preview.y, w: preview.w, h: preview.h });
			expect(node(id).h).toBeGreaterThan(30);
			expect(node(id).w).toBe(256);
			expect(layoutNode(node(id), view.get().diagram!.theme).overflowY).toBe(0);
			act(() => void view.undo.undo());
			expect(stored()).toBe(before);
		},
	);

	it("goes to the words of a comment in the text that is being edited", async () => {
		const { view, shape, field } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		type(field(), "some words");
		act(() => view.edit({ id: a }, { anchor: 5, head: 10 }));
		expect(view.get().text!.range).toEqual({ anchor: 5, head: 10 });
		expect([field().selectionStart, field().selectionEnd]).toEqual([5, 10]);
	});

	it("shows a composition in the figure, and writes it when it ends", async () => {
		const { view, shape, field, words, stored } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		type(field(), "a");
		const before = stored();
		compose(field(), "nihao");
		expect(stored()).toBe(before);
		expect(document.querySelector("[data-diagram-figure]")!.textContent).toContain("anihao");
		expect(document.querySelector("[data-slide-composition]")).not.toBeNull();
		act(() => {
			field().setRangeText("你好", 1, 6, "end");
			field().dispatchEvent(new CompositionEvent("compositionend"));
		});
		expect(words(a)).toBe("a你好");
		expect(document.querySelector("[data-slide-composition]")).toBeNull();
	});

	it("keeps the words when the pointer ends a composition", async () => {
		const { view, shape, field, words, down } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		compose(field(), "你好");
		down(600, 600);
		expect(view.get().editing).toBeNull();
		expect(words(a)).toBe("你好");
	});

	it("keeps the label of a line off the words of shapes while it is typed, and where it is when that is written", async () => {
		const { view, shape, field, words, node, stored, down, move, up } = await setup();
		const [a, b] = [shape(0, 200), shape(192, 200)];
		act(() => {
			for (const [id, name] of [
				[a, "Library"],
				[b, "Key desk"],
			] as const)
				view.run(() => view.textOf(id).insert(0, name));
		});
		let line = "";
		act(() => {
			line = view.connect({ el: a, port: null }, { el: b, port: null }, { x: 120, y: 230 }, { x: 192, y: 230 });
			view.edit({ id: line }, "all");
		});
		type(field(), "Collect");
		const { theme } = view.get().diagram!;
		const edge = () => view.element(line) as EdgeElement;
		const drawn = () => {
			const page = view.page()!;
			const el = shownPage(page, view.get()).elements.find((entry) => entry.id === line) as EdgeElement;
			return layoutLabel(el, theme)!.box;
		};
		const covers = () => [a, b].filter((id) => overlaps(drawn(), wordsOf(node(id), theme)!));
		// What is on the screen: the first line of the label.
		const place = () => document.querySelector(`[data-diagram-figure] [data-el="${line}"] text`)!.outerHTML;
		expect(edge().label).toBeUndefined();
		const shapes = JSON.stringify([node(a), node(b)]);
		const before = stored();
		act(() => view.undo.stopCapturing());

		// While it is composed the document does not have it yet.
		compose(field(), "今天晚上交接钥匙确认时间");
		expect(stored()).toBe(before);
		expect(covers()).toEqual([]);
		const [box, seen] = [drawn(), place()];
		expect(box.y + box.h).toBeLessThanOrEqual(200);
		act(() => void field().dispatchEvent(new CompositionEvent("compositionend")));
		await turn();
		act(() => view.endEditing());
		expect(words(line)).toBe("Collect今天晚上交接钥匙确认时间");
		expect(layoutLabel(edge(), theme)!.box).toEqual(box);
		expect(drawn()).toEqual(box);
		expect(place()).toBe(seen);
		expect(JSON.stringify([node(a), node(b)])).toBe(shapes);
		act(() => void view.undo.undo());
		expect(stored()).toBe(before);
		act(() => void view.undo.redo());

		// The pointer finds it there, and takes it from there.
		// The view may have gone to the caret.
		act(() => view.set({ port: { x: 0, y: 0, k: 1 } }));
		const middle = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
		down(middle.x, middle.y);
		expect(view.get().selected).toEqual([line]);
		move(middle.x, middle.y - 30);
		expect(drawn().y).toBeCloseTo(box.y - 30, 0);
		up(middle.x, middle.y - 30);
		expect(edge().label).toBeUndefined();
		expect(edge().labelOff).toBeGreaterThan(60);
		expect(drawn().y).toBeCloseTo(box.y - 30, 0);
	});

	it("moves the label of a line off a shape that grows over it with its words, and back with undo", async () => {
		const { view, shape, field, node, stored } = await setup();
		const [a, b, above] = [shape(0, 200), shape(500, 200), shape(250, 130)];
		let line = "";
		act(() => {
			line = view.connect({ el: a, port: null }, { el: b, port: null }, { x: 120, y: 230 }, { x: 500, y: 230 });
			view.run(() => view.textOf(line).insert(0, "Collect keys"));
			view.undo.stopCapturing();
			view.edit({ id: above }, "all");
		});
		const { theme } = view.get().diagram!;
		const label = () => layoutLabel(view.element(line) as EdgeElement, theme)!.box;
		const place = () => document.querySelector(`[data-diagram-figure] [data-el="${line}"] text`)!.outerHTML;
		const [before, box, seen] = [stored(), label(), place()];
		expect(overlaps(box, node(above))).toBe(false);
		type(field(), "Gateway 春季版画工作坊的场地预约和材料准备安排 Friday 春季版画工作坊的场地预约".repeat(3));
		act(() => view.endEditing());
		expect(overlaps(box, node(above))).toBe(true);
		expect(overlaps(label(), node(above))).toBe(false);
		expect(place()).not.toBe(seen);
		const moved = label();
		act(() => void view.undo.undo());
		expect(stored()).toBe(before);
		expect([label(), place()]).toEqual([box, seen]);
		act(() => void view.undo.redo());
		expect(label()).toEqual(moved);
	});

	it("keeps a new text whose first words were still composed when editing ended", async () => {
		const { view, field, words, doubleClick, down } = await setup();
		doubleClick(300, 300);
		const { id } = view.get().editing!;
		compose(field(), "你好");
		down(600, 600);
		expect(view.element(id)).toBeDefined();
		expect(words(id)).toBe("你好");
	});

	it("takes a new text away when nothing was written, and gives the keyboard back", async () => {
		const { view, canvas, field, doubleClick } = await setup();
		doubleClick(300, 300);
		expect(view.page()!.elements).toHaveLength(1);
		fireEvent.keyDown(field(), { key: "Escape" });
		expect(view.page()!.elements).toHaveLength(0);
		expect(view.get()).toMatchObject({ editing: null, selected: [] });
		expect(document.activeElement).toBe(canvas);
	});

	it.each([
		["in between of keys", false],
		["during a composition", true],
	])("ends editing without an error when another person deletes the shape %s", async (_name, composing) => {
		const { view, shape, field, secondPerson } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 0)];
		await view.session.flush();
		const other = await secondPerson();
		await waitFor(() => expect(other.page()!.elements).toHaveLength(2));
		const errors = vi.spyOn(console, "error");
		act(() => view.edit({ id: a }, "all"));
		type(field(), "Hello");
		if (composing) compose(field(), "nihao");
		act(() => {
			other.select([a]);
			other.deleteSelected();
		});
		if (composing) {
			await waitFor(() => expect(view.textSession!.gone).toBe(true));
			await turn();
			await act(async () => void fireEvent.compositionEnd(field()));
		}
		await waitFor(() => expect(view.element(a)).toBeUndefined());
		await turn();
		expect(view.get()).toMatchObject({ editing: null, text: null, selected: [] });
		expect(view.textSession).toBeNull();
		expect(field()).toBeNull();
		expect(errors).not.toHaveBeenCalled();
		// The editor goes on.
		act(() => view.edit({ id: b }, "all"));
		type(field(), "there");
		await view.session.flush();
		await waitFor(() => expect(plainText(readRich(other.textOf(b)))).toBe("there"));
		expect(other.element(a)).toBeUndefined();
	});
});

describe("a diagram that cannot be changed", () => {
	it("takes no pointer and no key", async () => {
		const { view, canvas, shape, down, move, up, doubleClick, setReadOnly, stored } = await setup();
		const a = shape(0, 0);
		setReadOnly(true);
		const before = stored();
		act(() => view.select([]));
		down(60, 30);
		expect(view.get().selected).toEqual([a]);
		move(300, 300);
		up(300, 300);
		// A second click would go into the text.
		down(60, 30);
		up(60, 30);
		doubleClick(60, 30);
		doubleClick(600, 600);
		for (const key of ["Delete", "Backspace", "ArrowLeft", "Enter", "F2"]) fireEvent.keyDown(canvas, { key });
		for (const key of ["d", "g", "z", "y"]) fireEvent.keyDown(canvas, { key, ctrlKey: true });
		fireEvent.keyDown(canvas, { key: "z", ctrlKey: true, shiftKey: true });
		fireEvent.keyDown(canvas, { key: "}", code: "BracketRight", ctrlKey: true, shiftKey: true });
		const clipboardData = { files: [], getData: (type: string) => (type === "text/plain" ? "words" : ""), setData: () => {} };
		fireEvent.paste(canvas, { clipboardData });
		fireEvent.cut(canvas, { clipboardData });
		await turn();
		expect(stored()).toBe(before);
		expect(view.get().editing).toBeNull();
	});

	it("does not redo with a key", async () => {
		const { view, canvas, shape, setReadOnly, stored } = await setup();
		shape(0, 0);
		act(() => void view.undo.undo());
		setReadOnly(true);
		const before = stored();
		fireEvent.keyDown(canvas, { key: "z", ctrlKey: true, shiftKey: true });
		fireEvent.keyDown(canvas, { key: "y", ctrlKey: true });
		expect(stored()).toBe(before);
	});

	// The server can refuse a document at any moment, in the middle of what the owner does.
	it("gives up what was begun before", async () => {
		const { view, shape, node, down, move, up, setReadOnly, stored, doubleClick } = await setup();
		const [a, b] = [shape(0, 0), shape(400, 0)];
		const before = stored();
		down(460, 30);
		move(460, 300);
		expect(view.get().preview).not.toBeNull();
		setReadOnly(true);
		expect(view.get().preview).toBeNull();
		up(460, 300);
		expect(stored()).toBe(before);

		setReadOnly(false);
		act(() => view.set({ drawing: true }));
		setReadOnly(true);
		down(60, 30);
		move(460, 30);
		up(460, 30);
		expect(stored()).toBe(before);

		setReadOnly(false);
		act(() => {
			view.select([a]);
			view.setField("node", "fill", "accent");
			view.takeLook();
		});
		setReadOnly(true);
		down(460, 30);
		up(460, 30);
		expect(node(b).fill).not.toBe("accent");

		setReadOnly(false);
		doubleClick(300, 300);
		setReadOnly(true);
		const editing = stored();
		down(700, 700);
		expect(stored()).toBe(editing);
	});
});

describe("typing on what is only selected", () => {
	it("goes into the text from the first letter of a composition on, in a field that had the focus before", async () => {
		const { view, shape, field, words, canvas } = await setup();
		const a = shape(0, 0);
		act(() => view.run(() => view.textOf(a).insert(0, "Old")));
		act(() => view.endEditing());
		act(() => view.select([a]));
		act(() => view.focus());
		const waiting = field();
		expect(document.activeElement).toBe(waiting);
		expect(waiting.hasAttribute("data-standby")).toBe(true);
		expect(view.get().editing).toBeNull();
		compose(waiting, "zhong");
		expect(field()).toBe(waiting);
		expect(view.get().editing).toEqual({ id: a });
		for (const [, mark] of COMPOSITION) for (const key of ["Backspace", "Escape", " "]) fireEvent.keyDown(waiting, { key, ...mark });
		expect(view.element(a)).toBeDefined();
		expect(words(a)).toBe("Old");
		act(() => {
			waiting.setRangeText("中", 3, 8, "end");
			waiting.dispatchEvent(new CompositionEvent("compositionend"));
		});
		expect(words(a)).toBe("Old中");
		fireEvent.keyDown(waiting, { key: "Escape" });
		expect(view.get()).toMatchObject({ editing: null, selected: [a] });
		expect(field()).not.toBe(waiting);
		expect(document.activeElement).toBe(field());
		fireEvent.keyDown(field(), { key: "Escape" });
		expect(view.get().selected).toEqual([]);
		expect(document.activeElement).toBe(canvas);
	});
	it("deletes nothing with the Backspace after letters where nothing can be written", async () => {
		const { view, shape, field, canvas } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 0)];
		act(() => view.select([a, b]));
		act(() => view.focus());
		expect(field()).toBeNull();
		for (const key of ["z", "h", "Backspace", "Backspace"]) fireEvent.keyDown(canvas, { key });
		expect(view.page()!.elements).toHaveLength(2);
		fireEvent.keyDown(canvas, { key: "Shift" });
		fireEvent.keyDown(canvas, { key: "ArrowRight" });
		fireEvent.keyDown(canvas, { key: "Backspace" });
		expect(view.page()!.elements).toHaveLength(0);
	});
	it("deletes the shape with Backspace once its text was written and left", async () => {
		const { view, shape, field } = await setup();
		const a = shape(0, 0);
		act(() => view.endEditing());
		act(() => view.select([a]));
		act(() => view.focus());
		fireEvent.keyDown(field(), { key: "a" });
		type(field(), "a");
		expect(view.get().editing).toEqual({ id: a });
		fireEvent.keyDown(field(), { key: "Escape" });
		expect(view.get()).toMatchObject({ editing: null, selected: [a] });
		fireEvent.keyDown(field(), { key: "Backspace" });
		expect(view.page()!.elements).toHaveLength(0);
	});
	it("takes the focus from nobody else", async () => {
		const { view, shape, field } = await setup();
		const a = shape(0, 0);
		act(() => view.select([]));
		const other = document.querySelector<HTMLElement>("[data-add-page]")!;
		act(() => other.focus());
		act(() => view.select([a]));
		expect(field()).not.toBeNull();
		expect(document.activeElement).toBe(other);
	});
});

describe("the room of the canvas", () => {
	const figure = (view: Awaited<ReturnType<typeof setup>>["view"]) => {
		const { port } = view.get();
		const nodes = view.page()!.elements as NodeElement[];
		return [port.x + Math.min(...nodes.map((el) => el.x)) * port.k, port.x + Math.max(...nodes.map((el) => el.x + el.w)) * port.k] as const;
	};
	it("shrinks and grows a fitted figure with it, and leaves one alone that has room", async () => {
		const { view, shape } = await setup();
		shape(0, 0);
		shape(780, 0);
		act(() => view.resize({ w: 1000, h: 700 }));
		const wide = view.get().port;
		expect(wide.k).toBe(1);
		act(() => view.resize({ w: 740, h: 700 }));
		expect(view.get().port.k).toBeLessThan(1);
		expect(figure(view)[0]).toBeGreaterThanOrEqual(0);
		expect(figure(view)[1]).toBeLessThanOrEqual(740);
		act(() => view.resize({ w: 0, h: 0 }));
		act(() => view.resize({ w: 1000, h: 700 }));
		expect(view.get().port).toEqual(wide);
		act(() => view.resize({ w: 990, h: 700 }));
		expect(view.get().port).toEqual(wide);
	});
	it("keeps the view that the owner chose, until the figure is fitted again", async () => {
		const { view, shape } = await setup();
		shape(0, 0);
		shape(780, 0);
		act(() => view.resize({ w: 1000, h: 700 }));
		act(() => view.pan(-300, 0));
		const { port } = view.get();
		act(() => view.resize({ w: 740, h: 700 }));
		expect(view.get().port).toEqual(port);
		act(() => view.fit());
		expect(figure(view)[1]).toBeLessThanOrEqual(740);
	});
});

describe("the place of something new", () => {
	it("is free, near the middle of what is in view", async () => {
		const { view, shape, node } = await setup();
		act(() => view.resize({ w: 1000, h: 800 }));
		const [a, b] = [shape(-300, 0), shape(200, 0)];
		act(() => void view.connect({ el: a, port: null }, { el: b, port: null }, { x: 0, y: 0 }, { x: 0, y: 0 }));
		act(() => view.fit());
		let box = "";
		act(() => void (box = view.insertShape("rect", undefined, { container: true })));
		const { x, y, w, h } = node(box);
		for (const id of [a, b]) expect(overlaps(node(box), node(id))).toBe(false);
		// The line runs at the height of the middle of both shapes.
		expect(y > 30 || y + h < 30).toBe(true);
		const { port } = view.get();
		expect(port.x + x * port.k).toBeGreaterThanOrEqual(0);
		expect(port.x + (x + w) * port.k).toBeLessThanOrEqual(1000);
		expect(port.y + (y + h) * port.k).toBeLessThanOrEqual(800);
	});
	it("is beside what is in view, and is brought into view, when there is no room", async () => {
		const { view, shape, node } = await setup();
		act(() => view.resize({ w: 600, h: 400 }));
		const old = [0, 150, 300, 450].map((x) => shape(x, 0));
		act(() => view.fit());
		let box = "";
		act(() => void (box = view.insertShape("rect", undefined, { container: true })));
		for (const id of old) expect(overlaps(node(box), node(id))).toBe(false);
		const { port } = view.get();
		const [top, bottom] = [port.y + node(box).y * port.k, port.y + (node(box).y + node(box).h) * port.k];
		expect(top).toBeGreaterThanOrEqual(47);
		expect(bottom).toBeLessThanOrEqual(400);
	});
	it("is a little aside from the last one when nothing is free", async () => {
		const { view, shape, node } = await setup();
		act(() => view.resize({ w: 400, h: 300 }));
		const big = shape(-1000, -1000, { size: { w: 4000, h: 4000 } });
		act(() => view.select([big]));
		const made: string[] = [];
		for (let i = 0; i < 2; i++) act(() => void made.push(view.insertShape("rect")));
		expect(node(made[1]!).x - node(made[0]!).x).toBe(20);
	});
});

describe("a diagram that is opened", () => {
	it("is fitted again when its content comes later, until the owner does something", async () => {
		const { view, secondPerson } = await setup();
		act(() => view.resize({ w: 600, h: 500 }));
		const other = await secondPerson();
		const add = async (x: number) => {
			const before = view.page()!.elements.length;
			act(() => void other.insertShape("rect", { x, y: 300 }));
			await waitFor(() => expect(view.page()!.elements).toHaveLength(before + 1));
		};
		const right = () => {
			const { port } = view.get();
			return port.x + Math.max(...(view.page()!.elements as NodeElement[]).map((el) => el.x + el.w)) * port.k;
		};
		await add(100);
		await add(1500);
		expect(right()).toBeLessThanOrEqual(600);
		act(() => view.pan(10, 0));
		const { port } = view.get();
		await add(3000);
		expect(view.get().port).toEqual(port);
	});
	it("does not move for the zoom button when it is all in view at that scale", async () => {
		const { view, shape } = await setup();
		shape(0, 0);
		act(() => view.resize({ w: 1000, h: 700 }));
		act(() => view.fit());
		act(() => view.pan(60, 40));
		const { port } = view.get();
		act(() => fireEvent.click(screen.getByRole("button", { name: "Show the whole figure" })));
		expect(view.get().port).toEqual(port);
		act(() => view.pan(2000, 0));
		act(() => fireEvent.click(screen.getByRole("button", { name: "Show the whole figure" })));
		expect(view.get().port.x).toBeLessThan(1000);
	});
});

describe("what the bar of a selection leaves free", () => {
	const WIDTH = 1000;
	const HEIGHT = 800;
	const sized = async () => {
		const mounted = await setup();
		const { view, setSelection } = mounted;
		vi.spyOn(mounted.canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: WIDTH, height: HEIGHT } as DOMRect);
		const boxOf = ({ x, y, width, height }: DOMRect) => ({ x, y, w: width, h: height });
		return {
			...mounted,
			line: (from: string, to: string, label = ""): string => {
				let id = "";
				act(() => {
					id = view.connect({ el: from, port: null }, { el: to, port: null }, { x: 0, y: 0 }, { x: 0, y: 0 });
					view.run(() => view.textOf(id).insert(0, label));
				});
				return id;
			},
			/** On screen, where a pixel is a unit of the page. */
			box: (id: string) => {
				const { x, y, w, h } = mounted.node(id);
				return { x, y, w, h };
			},
			label: (id: string) => layoutLabel(view.element(id) as EdgeElement, view.get().diagram!.theme)!.box,
			/** What the shell got last. */
			taken: async () => {
				await turn();
				const avoid = setSelection.mock.lastCall![0]!.avoid;
				expect(avoid).toBeTypeOf("function");
				return avoid!().map(boxOf);
			},
		};
	};

	it("leaves the drawn label gap in proposed, selected and multi-selected lines", async () => {
		const { view, canvas, shape, line, setChanges } = await sized();
		const a = shape(100, 100);
		const horizontal = line(a, shape(600, 100), "walk");
		const vertical = line(a, shape(100, 600), "12:30");
		const ids = [horizontal, vertical];
		act(() => view.select([]));
		setChanges(
			ids.map((id) => ({
				id,
				active: false,
				proposed: "replaced",
				author: { kind: "owner" },
				anchor: elementAnchor(view.session.doc, id),
			})),
		);
		const paths = ids.map((id) => {
			const d = canvas.querySelector(`[data-diagram-figure] [data-el="${id}"] path`)!.getAttribute("d")!;
			expect(d.match(/M/g)).toHaveLength(2);
			expect(canvas.querySelector(`[data-proposed-element="${id}"]`)!.getAttribute("d")).toBe(d);
			return d;
		});
		act(() => view.select([horizontal]));
		expect(canvas.querySelector("[data-diagram-selection] path")!.getAttribute("d")).toBe(paths[0]);
		expect(canvas.querySelectorAll("[data-proposed-element]")).toHaveLength(1);
		act(() => view.select(ids));
		expect([...canvas.querySelectorAll("[data-diagram-selection] path")].map((p) => p.getAttribute("d"))).toEqual(
			expect.arrayContaining(paths),
		);
		expect(canvas.querySelectorAll("[data-proposed-element]")).toHaveLength(0);
	});

	it("is the shapes, the other lines, and their labels, for the label of a line", async () => {
		const { view, shape, line, box, label, taken, down, up } = await sized();
		const [a, b, c] = [shape(300, 100), shape(300, 220), shape(300, 340)];
		const far = shape(300, 2000);
		const first = line(a, b, "one");
		const second = line(b, c, "two");
		act(() => view.select([]));
		const own = label(first);
		const middle = [own.x + own.w / 2, own.y + own.h / 2] as const;
		down(...middle);
		up(...middle);
		expect(view.get().selected).toEqual([first]);
		const found = await taken();
		for (const id of [a, b, c]) expect(found).toContainEqual(box(id));
		expect(found).not.toContainEqual(box(far));
		expect(found).toContainEqual(label(second));
		expect(found).not.toContainEqual(own);
		const gap = { x: 300, y: 160, w: 120, h: 60 };
		// The other line is there in small pieces, and nothing of this one is.
		const pieces = found.filter(({ w, h }) => w === 16 && h === 16);
		expect(pieces.some((piece) => overlaps(piece, { ...gap, y: 300, h: 20 }))).toBe(true);
		expect(pieces.some((piece) => overlaps(piece, { ...gap, y: 170, h: 40 }))).toBe(false);
	});

	it("is the title of a container, and not its ground, for a shape in it", async () => {
		const { view, shape, box, taken } = await sized();
		const frame = shape(290, 270, { container: true, size: { w: 500, h: 400 } });
		act(() => view.run(() => view.textOf(frame).insert(0, "Title")));
		const [a, b] = [shape(150, 200), shape(400, 200)];
		act(() => view.run(() => setParent(view.content(), view.get().pageId!, [a, b], frame)));
		const outer = box(frame);
		act(() => view.select([a]));
		const found = await taken();
		expect(found).toHaveLength(2);
		expect(found).toContainEqual(box(b));
		const title = found.find((entry) => entry.x !== box(b).x)!;
		expect(overlaps(title, outer)).toBe(true);
		expect(title.w).toBeLessThan(outer.w / 2);
		expect(title.y + title.h).toBeLessThan(box(a).y);
		// What is in it is a part of the container, but not of its words.
		act(() => view.select([frame]));
		expect(await taken()).toEqual([]);
		act(() => view.edit({ id: frame }, "all"));
		await turn();
		// The view may have gone to the caret.
		act(() => view.set({ port: { x: 0, y: 0, k: 1 } }));
		expect(await taken()).toEqual([box(a), box(b)]);
	});

	it("is there for words in a text, on the screen as it is panned and zoomed", async () => {
		const { view, shape, taken } = await sized();
		const a = shape(0, 0);
		shape(0, 100);
		act(() => view.run(() => view.textOf(a).insert(0, "some words")));
		act(() => view.edit({ id: a }, { anchor: 5, head: 10 }));
		await turn();
		// The view may have gone to the caret.
		act(() => view.set({ port: { x: 0, y: 0, k: 1 } }));
		expect(await taken()).toEqual([{ x: 0, y: 100, w: 120, h: 60 }]);
		act(() => view.set({ port: { x: 10, y: 20, k: 2 } }));
		expect(await taken()).toEqual([{ x: 10, y: 220, w: 240, h: 120 }]);
	});

	it("is asked for again when another element moves", async () => {
		const { view, shape, setSelection, taken } = await sized();
		const [a, b] = [shape(0, 0), shape(0, 100)];
		act(() => view.select([a]));
		await taken();
		const before = setSelection.mock.calls.length;
		act(() => view.run(() => setBox(view.content(), b, { x: 300 })));
		expect(await taken()).toEqual([{ x: 300, y: 100, w: 120, h: 60 }]);
		expect(setSelection.mock.calls.length).toBe(before + 1);
	});

	it("is the place where a label is seen, and is asked for again when only that changes", async () => {
		const { view, shape, line, label, setSelection, taken } = await sized();
		const [a, b] = [shape(100, 300), shape(520, 300)];
		const over = shape(310, 230, { size: { w: 120, h: 80 } });
		const other = shape(100, 600);
		const between = line(a, b, "one");
		act(() => view.select([other]));
		const before = label(between);
		expect((view.element(between) as EdgeElement).label).toBeUndefined();
		expect(await taken()).toContainEqual(before);
		const calls = setSelection.mock.calls.length;
		// The words of the shape above go past it and over the label. No box and no line changes.
		act(() =>
			view.run(() =>
				view.textOf(over).insert(0, "many words that go past the lower edge of this shape and still farther down than the line"),
			),
		);
		const { points, label: place } = view.element(between) as EdgeElement;
		expect(points).toEqual([
			{ x: 220, y: 330 },
			{ x: 520, y: 330 },
		]);
		expect(place).toBeDefined();
		const found = await taken();
		expect(label(between)).not.toEqual(before);
		expect(found).toContainEqual(label(between));
		expect(found).not.toContainEqual(before);
		expect(setSelection.mock.calls.length).toBe(calls + 1);
	});
});

describe("the marks of comments", () => {
	it("follow a shape and words that another person moves", async () => {
		const { view, shape, secondPerson, setThreads } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 0)];
		act(() => view.run(() => view.textOf(b).insert(0, "some words")));
		const { doc } = view.session;
		setThreads([
			{ id: "t1", anchor: elementAnchor(doc, a), active: false },
			{ id: "t2", anchor: textAnchor(doc, b, 5, 10), active: false },
		]);
		const places = () =>
			[...document.querySelectorAll<HTMLElement>("[data-diagram-mark=thread]")].map(({ style }) => [
				Number.parseFloat(style.left),
				Number.parseFloat(style.top),
			]);
		const [shapeBefore, wordsBefore] = places();
		expect(shapeBefore).toEqual([-2, -2]);
		await view.session.flush();
		const other = await secondPerson();
		await waitFor(() => expect(other.page()!.elements).toHaveLength(2));
		act(() => {
			other.select([a, b]);
			other.nudge(100, 250);
		});
		await waitFor(() => expect((view.element(a) as NodeElement).x).toBe(100));
		await turn();
		expect(places()).toEqual([
			[98, 248],
			[wordsBefore![0]! + 100, wordsBefore![1]! + 250],
		]);
	});
	it("go to the whole shape when their words are replaced", async () => {
		const { view, shape, setThreads, handle } = await setup();
		const a = shape(0, 0);
		act(() => view.run(() => view.textOf(a).insert(0, "some words")));
		const { doc } = view.session;
		const words = textAnchor(doc, a, 5, 10);
		setThreads([{ id: "t", anchor: words, active: false }]);
		const width = () => handle().rectOf(words)!.width;
		expect(width()).toBeLessThan(120);
		act(() => view.run(() => view.textOf(a).delete(0, 10)));
		expect(width()).toBe(handle().rectOf(elementAnchor(doc, a))!.width);
		act(() => expect(handle().reveal(words)).toBe(true));
		expect(view.get().selected).toEqual([a]);
	});
});

describe("space between Chinese and Latin letters", () => {
	it("is off in the figure, the previews, and the field, whatever the page says", async () => {
		const { view, shape, field } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		// jsdom does not know the property and keeps it as it was set.
		const off = (el: Element) => (el as HTMLElement).style as unknown as { textAutospace?: string };
		const figures = [...document.querySelectorAll("[data-diagram-figure] > g, [data-diagram-page] svg > g")];
		expect(figures).toHaveLength(2);
		for (const el of [...figures, field()]) expect(off(el).textAutospace).toBe("no-autospace");
	});
});

describe("menus above the canvas", () => {
	it("leave the selection alone, though their events reach the canvas", async () => {
		const { view, canvas, shape, stored } = await setup();
		const a = shape(0, 0);
		fireEvent.click(screen.getByLabelText("More"));
		const item = await screen.findByText("Duplicate");
		expect(canvas.contains(item)).toBe(false);
		const before = stored();
		fireEvent.pointerDown(item, { clientX: 700, clientY: 700, button: 0, pointerId: 1 });
		fireEvent.pointerUp(item, { clientX: 700, clientY: 700, button: 0, pointerId: 1 });
		fireEvent.doubleClick(item, { clientX: 700, clientY: 700 });
		fireEvent.keyDown(item, { key: "Delete" });
		fireEvent.paste(item, { clipboardData: { files: [], getData: () => "words" } });
		await turn();
		expect(view.get()).toMatchObject({ selected: [a], editing: null });
		expect(stored()).toBe(before);
	});
});

describe("grouping", () => {
	it("says with the keys why it cannot, and says nothing for less than two shapes", async () => {
		const { view, canvas, notify, shape, node } = await setup();
		const box = shape(300, 0, { container: true, size: { w: 320, h: 200 } });
		const inside = shape(400, 50);
		const a = shape(0, 0);
		const keys = (ids: string[]) => {
			act(() => view.select(ids));
			fireEvent.keyDown(canvas, { key: "g", ctrlKey: true });
		};
		keys([]);
		keys([a]);
		keys([box, inside]);
		expect(notify).not.toHaveBeenCalled();
		keys([a, inside]);
		expect(notify).toHaveBeenCalledExactlyOnceWith("Only shapes in the same container can be grouped.", "info");
		keys([a, box, inside]);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(node(a).parent).toBe(node(box).parent);
		expect(node(a).parent).not.toBeNull();
	});

	it("is in the menu only when it can work", async () => {
		const { view, shape } = await setup();
		shape(300, 0, { container: true, size: { w: 320, h: 200 } });
		const inside = shape(400, 50);
		const [a, b] = [shape(0, 0), shape(0, 200)];
		act(() => view.select([a, inside]));
		fireEvent.click(screen.getByLabelText("More"));
		await screen.findByText("Duplicate");
		expect(screen.queryByText("Group")).toBeNull();
		act(() => view.select([a, b]));
		expect(await screen.findByText("Group")).toBeDefined();
	});

	it("leaves out sizes and spacing for two groups", async () => {
		const { view, shape } = await setup();
		const group = (y: number) => {
			const ids = [shape(0, y), shape(200, y)];
			act(() => {
				view.select(ids);
				view.group();
			});
			return view.get().selected[0]!;
		};
		const ids = [group(0), group(200)];
		act(() => view.select(ids));
		fireEvent.click(screen.getByLabelText("Align and space"));
		await screen.findByText("Align left edges");
		expect(screen.queryByText("Make the same size")).toBeNull();
		expect(screen.queryByText("Space evenly across")).toBeNull();
	});
});

describe("a text session", () => {
	const begin = () => {
		const doc = new Y.Doc();
		const map = doc.getMap<Y.Text>("map");
		map.set("text", new Y.Text("Hello\n"));
		const text = map.get("text")!;
		const field = document.createElement("textarea");
		const write = vi.fn((run: () => void) => doc.transact(run));
		const session = new TextSession({ text, field, write, isLocal: () => false, changed: () => {} });
		field.dispatchEvent(new CompositionEvent("compositionstart"));
		field.setRangeText("nihao", 5, 5, "end");
		field.dispatchEvent(new InputEvent("input", { isComposing: true }));
		return { map, text, field, write, session };
	};
	it.each(["destroy", "compositionend"])("hands over what was composed when the text was deleted, on %s", (how) => {
		const { map, field, write, session } = begin();
		map.delete("text");
		if (how === "compositionend") field.dispatchEvent(new CompositionEvent("compositionend"));
		session.destroy();
		// The document session keeps it as lost text. The text itself stays deleted.
		expect(write).toHaveBeenCalledTimes(1);
		expect(map.has("text")).toBe(false);
		expect(session.composing).toBe(false);
	});
	it("keeps the words composed in a shape that somebody else deletes meanwhile, and leaves no shape", async () => {
		const { view, shape, field, secondPerson } = await setup();
		const a = shape(0, 0);
		const other = await secondPerson();
		await waitFor(() => expect(other.element(a)).toBeDefined());
		act(() => view.edit({ id: a }, "all"));
		const input = field();
		await act(async () => {
			fireEvent.compositionStart(input);
			input.setRangeText("nihao", 0, input.value.length, "end");
			fireEvent.input(input, { isComposing: true });
		});
		await act(async () => {
			other.select([a]);
			other.deleteSelected();
		});
		await turn();
		// The browser drops what is committed once the field has left the page.
		expect(input.isConnected).toBe(true);
		await act(async () => {
			input.value = "你好";
			fireEvent.input(input, { isComposing: true });
			fireEvent.compositionEnd(input);
		});
		await waitFor(() => expect(view.element(a)).toBeUndefined());
		await waitFor(() => expect(view.session.lostTexts!.get().map(({ text }) => text)).toEqual(["你好"]));
		expect([view.elements(), view.get().editing]).toEqual([[], null]);
	});
	it("still writes what was composed when the text is there", () => {
		const { text, write, session } = begin();
		session.destroy();
		expect(write).toHaveBeenCalledTimes(1);
		expect(text.toString()).toBe("Hellonihao\n");
	});
});

describe("keys of an input method", () => {
	it.each(COMPOSITION)("do not end the text of a shape, by %s", async (_name, mark) => {
		const { view, shape, field } = await setup();
		const a = shape(0, 0);
		act(() => view.edit({ id: a }, "all"));
		type(field(), "a");
		for (const key of ["Escape", "Tab", "ArrowUp", "Home"]) expect(fireEvent.keyDown(field(), { key, ...mark })).toBe(true);
		expect(view.get().editing).toEqual({ id: a });
		expect(view.get().text!.range).toEqual({ anchor: 1, head: 1 });
		fireEvent.keyDown(field(), { key: "Escape" });
		expect(view.get().editing).toBeNull();
	});

	it.each(COMPOSITION)("do nothing on the canvas, by %s", async (_name, mark) => {
		const { view, canvas, shape, stored } = await setup();
		const a = shape(0, 0);
		const before = stored();
		for (const key of ["Escape", "Enter", "Delete", "ArrowLeft", "Tab"]) fireEvent.keyDown(canvas, { key, ...mark });
		expect(view.get()).toMatchObject({ selected: [a], editing: null });
		expect(stored()).toBe(before);
		fireEvent.keyDown(canvas, { key: "Escape" });
		expect(view.get().selected).toEqual([]);
	});

	it.each(COMPOSITION)("do not end the renaming of a page, by %s", async (_name, mark) => {
		const { view } = await setup();
		fireEvent.doubleClick(screen.getByText("Page 1"));
		const input = () => screen.getByLabelText<HTMLInputElement>("Name of the page");
		fireEvent.change(input(), { target: { value: "ni" } });
		fireEvent.keyDown(input(), { key: "Enter", ...mark });
		fireEvent.keyDown(input(), { key: "Escape", ...mark });
		expect(input().value).toBe("ni");
		expect(view.page()!.name).toBe("Page 1");
		fireEvent.change(input(), { target: { value: "你好" } });
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(view.page()!.name).toBe("你好");
		expect(screen.queryByLabelText("Name of the page")).toBeNull();
	});

	it.each(COMPOSITION)("do not pick an icon, by %s", (_name, mark) => {
		const onPick = vi.fn();
		render(<IconPicker onPick={onPick} />);
		const input = screen.getByLabelText("Search icons");
		fireEvent.keyDown(input, { key: "Enter", ...mark });
		expect(onPick).not.toHaveBeenCalled();
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onPick).toHaveBeenCalledExactlyOnceWith(ICON_NAMES[0]);
	});

	it.each(COMPOSITION)("neither write nor drop a number, by %s", (_name, mark) => {
		const onChange = vi.fn();
		render(<Stepper label="Font size" value={11} steps={[11, 12]} onChange={onChange} />);
		const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Font size" });
		act(() => input.focus());
		fireEvent.change(input, { target: { value: "24" } });
		expect(fireEvent.keyDown(input, { key: "Enter", ...mark })).toBe(true);
		fireEvent.keyDown(input, { key: "Escape", ...mark });
		expect(input.value).toBe("24");
		expect(document.activeElement).toBe(input);
		expect(onChange).not.toHaveBeenCalled();
		fireEvent.keyDown(input, { key: "Enter" });
		expect(onChange).toHaveBeenCalledExactlyOnceWith(24);
	});
});

describe("a field that somebody else changes the value of meanwhile", () => {
	const nameField = () => screen.getByLabelText<HTMLInputElement>("Name of the page");

	it.each([
		["only opened", "Page 1", []],
		["typed in and typed back", "Page 1", ["Page 12", "Page 1"]],
		["given a space at the end", "Page 1", ["Page 1 "]],
		["only opened, with spaces in the old name", " Old ", []],
	])("keeps their name of a page when it was %s", async (_name, before, typed) => {
		const { view, secondPerson } = await setup();
		const other = await secondPerson();
		const id = view.page()!.id;
		act(() => view.renamePage(id, before));
		// Two names at the same time would leave it to chance which one stays.
		await waitFor(() => expect(other.page()!.name).toBe(before));
		fireEvent.doubleClick(document.querySelector("[data-diagram-page] span.truncate")!);
		act(() => other.renamePage(id, "Theirs"));
		await waitFor(() => expect(view.page()!.name).toBe("Theirs"));
		expect(nameField().value).toBe(before);
		for (const value of typed) fireEvent.change(nameField(), { target: { value } });
		fireEvent.blur(nameField());
		await turn();
		expect(view.page()!.name).toBe("Theirs");
		expect(screen.queryByLabelText("Name of the page")).toBeNull();
	});

	it.each(MEANWHILE)("keeps the name of a page after a cancelled composition while %s", async (when) => {
		const { view, secondPerson } = await setup();
		const other = await secondPerson();
		const id = view.page()!.id;
		await waitFor(() => expect(other.page()!.name).toBe("Page 1"));
		const rename = vi.spyOn(view, "renamePage");
		fireEvent.doubleClick(screen.getByText("Page 1"));
		await cancelComposition(nameField(), when, async () => {
			act(() => other.renamePage(id, "Theirs"));
			await waitFor(() => expect(view.page()!.name).toBe("Theirs"));
		});
		expect([nameField().value, selected(nameField())]).toEqual(["Page 1", "Page 1"]);
		fireEvent.blur(nameField());
		await turn();
		expect(rename).not.toHaveBeenCalled();
		const now = when === MEANWHILE[0] ? "Page 1" : "Theirs";
		expect(view.page()!.name).toBe(now);
		expect(document.querySelector("[data-diagram-page] span.truncate")!.textContent).toBe(now);
	});

	it.each(MEANWHILE)("sets no number after a cancelled composition while %s", async (when) => {
		const onChange = vi.fn();
		const stepper = (value: number) => <Stepper label="Font size" value={value} steps={[11, 12]} onChange={onChange} />;
		const { rerender } = render(stepper(11));
		const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Font size" });
		await cancelComposition(input, when, () => rerender(stepper(18)));
		expect(input.value).toBe(when === MEANWHILE[0] ? "11" : "18");
		if (when === MEANWHILE[0]) expect(selected(input)).toBe("11");
		act(() => input.blur());
		expect(onChange).not.toHaveBeenCalled();
		expect(input.value).toBe(when === MEANWHILE[0] ? "11" : "18");
	});

	it("writes a new name of a page over theirs", async () => {
		const { view, secondPerson } = await setup();
		const other = await secondPerson();
		fireEvent.doubleClick(screen.getByText("Page 1"));
		fireEvent.change(nameField(), { target: { value: "Mi" } });
		act(() => other.renamePage(view.page()!.id, "Theirs"));
		await waitFor(() => expect(view.page()!.name).toBe("Theirs"));
		fireEvent.change(nameField(), { target: { value: "Mine" } });
		fireEvent.blur(nameField());
		expect(view.page()!.name).toBe("Mine");
	});

	it.each([
		["11", 11, "11", []],
		["11, typed as 11.0", 11, "11.0", []],
		["a mixed size", undefined, "", []],
		["another number", 11, "24", [[24]]],
		["a number for a mixed size", undefined, "24", [[24]]],
	])("ends the number at %s", (_name, before, last, written) => {
		const onChange = vi.fn();
		const stepper = (value: number | undefined) => <Stepper label="Font size" value={value} steps={[11, 12]} onChange={onChange} />;
		const { rerender } = render(stepper(before));
		const input = screen.getByRole<HTMLInputElement>("textbox", { name: "Font size" });
		act(() => input.focus());
		fireEvent.change(input, { target: { value: "2" } });
		rerender(stepper(18));
		fireEvent.change(input, { target: { value: last } });
		act(() => input.blur());
		expect(onChange.mock.calls).toEqual(written);
		expect(input.value).toBe("18");
	});
});

describe("the strip of pages", () => {
	it("shows the pages as pictures, marks the current one, and adds a page from its foot", async () => {
		localStorage.clear();
		const { view } = await setup();
		const pages = () => [...document.querySelectorAll<HTMLElement>("[data-diagram-page]")];
		const add = document.querySelector<HTMLElement>("[data-strip] [data-add-page]")!;
		expect(document.querySelector("ul[aria-label='Pages']")!.contains(add)).toBe(false);
		await act(async () => void fireEvent.click(add));
		expect(pages().map((page) => page.querySelector(".outline-ink") !== null)).toEqual([false, true]);
		await act(async () => void fireEvent.click(screen.getAllByRole("button", { name: /^Open / })[0]!));
		expect(view.get().pageId).toBe(pages()[0]!.dataset.diagramPage);
		expect(pages().map((page) => page.querySelector(".outline-ink") !== null)).toEqual([true, false]);
	});

	it("undoes and redoes while a page has the focus, but not in the middle of a composition", async () => {
		const { view } = await setup();
		act(() => view.addPage());
		const pages = () => view.get().diagram!.pages.length;
		const command = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
		const button = document.querySelector<HTMLElement>("[data-diagram-page] button")!;
		act(() => button.focus());
		fireEvent.keyDown(button, { key: "z", ...command, isComposing: true });
		expect(pages()).toBe(2);
		fireEvent.keyDown(button, { key: "z", ...command });
		expect(pages()).toBe(1);
		expect(document.activeElement).toBe(button);
		fireEvent.keyDown(button, { key: "z", shiftKey: true, ...command });
		expect(pages()).toBe(2);
	});
	it("says with one dot what waits on a page", async () => {
		localStorage.clear();
		const { view } = await setup();
		const anchor = { data: { page: view.get().pageId } };
		const shell = {
			readOnly: true,
			threads: [{ id: "t", anchor }],
			changes: [
				{ id: "c", anchor },
				{ id: "c", anchor },
			],
		} as unknown as ModeShell;
		cleanup();
		render(<Strip session={view.session} shell={shell} />);
		const dots = [...document.querySelectorAll("[data-strip-dot]")];
		expect(dots.map((dot) => dot.getAttribute("aria-label"))).toEqual(["1 comment, 1 change waits for you"]);
	});

	it("is hidden on this device apart from the strip of slides", async () => {
		localStorage.clear();
		await setup();
		await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Hide pages" })));
		expect([document.querySelector("[data-diagram-page]"), document.querySelector("[data-add-page]")]).toEqual([null, null]);
		expect(document.querySelector("[data-strip-place] [aria-hidden]")!.textContent).toBe("1/1");
		expect([localStorage.getItem("pika.documents.strip.diagram"), localStorage.getItem("pika.documents.strip.slides")]).toEqual([
			"hidden",
			null,
		]);
		await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Show pages" })));
		expect(document.querySelector("[data-diagram-page]")).not.toBeNull();
		localStorage.clear();
	});
});

describe("undo and redo from an open text", () => {
	const command = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
	const press = async (shiftKey = false) => {
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", shiftKey, ...command }));
		await turn();
	};
	async function written() {
		const base = await setup();
		const { view, shape } = base;
		const [pages, shapes]: [string[], string[]] = [[], []];
		for (let i = 0; i < 3; i += 1) {
			if (i > 0) act(() => view.addPage());
			pages.push(view.get().pageId!);
			shapes.push(shape(100, 100));
		}
		act(() => view.undo.clear());
		for (const i of [0, 1, 2]) {
			act(() => view.open(pages[i]!));
			act(() => view.edit({ id: shapes[i]! }, "all"));
			await turn();
			type(base.field(), `words ${i}`);
		}
		const at = () => {
			const { pageId, selected: ids } = view.get();
			const focus = document.activeElement === view.keyboard() && document.activeElement!.closest("[role=application]") !== null;
			return [pages.indexOf(pageId!), ids.map((id) => shapes.indexOf(id)), focus];
		};
		return { ...base, pages, shapes, at };
	}

	it("goes from page to page, and the keyboard goes along", async () => {
		const { view, field, at } = await written();
		const open = field();
		await press();
		expect([at(), field() === open, open.value, view.get().editing !== null]).toEqual([[2, [2], true], true, "", true]);
		const seen = [];
		for (const redo of [false, false, true, true, true]) {
			await press(redo);
			seen.push(at());
		}
		expect(seen).toEqual([1, 0, 0, 1, 2].map((i) => [i, [i], true]));
		expect(view.get()).toMatchObject({ editing: null, canRedo: false });
	});

	it("does nothing to a text that is being composed", async () => {
		const { view, field, pages } = await written();
		await press();
		const open = field();
		await act(async () => {
			fireEvent.compositionStart(open);
			open.setRangeText("zhong", 0, 0, "end");
			fireEvent.input(open, { isComposing: true });
		});
		await act(async () => void view.undo.undo());
		await turn();
		expect([field() === open, open.value, view.get().pageId, view.undo.redoStack.length]).toEqual([true, "zhong", pages[2], 2]);
	});
});
