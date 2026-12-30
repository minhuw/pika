import { caretAt, plainText, readRich, type SlideElement, slidesModule, textAt } from "@pika/docs-slides";
import { type AgentOp, type AgentRef, anchorsOf } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { useStore } from "zustand";
import { fromLocal } from "../src/documents/modes/slides/geometry";
import { Present } from "../src/documents/modes/slides/Present";
import { TextLayer, textPlace } from "../src/documents/modes/slides/TextLayer";
import { type SlidesView, viewOf } from "../src/documents/modes/slides/view";
import { isOnScreen } from "../src/nodes/onScreen";

const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const PNG = Uint8Array.from(
	atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
	(char) => char.charCodeAt(0),
);

beforeEach(() => {
	vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:test", revokeObjectURL: () => {} }));
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function setup() {
	const backend = createMemoryDocuments({
		modules: [slidesModule],
		seed: [
			{ id: "a", type: "slides", title: "A" },
			{ id: "b", type: "slides", title: "B" },
		],
	});
	const open = async (id: string): Promise<SlidesView> => {
		const session = backend.client.open(id);
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = viewOf(session);
		await waitFor(() => expect(view.get().deck).not.toBeNull());
		return view;
	};
	const view = await open("a");
	view.addSlide("blank");
	const agent = (ops: AgentOp[]) => backend.agent(ATLAS).edit("a", ops);
	const shape = (x: number, y: number): string => {
		view.insertShape("rect");
		const [id] = view.get().selected;
		view.nudge(x - get(view, id!).x, y - get(view, id!).y);
		return id!;
	};
	return { view, open, agent, shape };
}
const get = (view: SlidesView, id: string): SlideElement => view.slide()!.elements.find((el) => el.id === id)!;
const clipboard = (): DataTransfer => {
	const data = new Map<string, string>();
	return {
		files: [],
		getData: (type: string) => data.get(type) ?? "",
		setData: (type: string, value: string) => data.set(type, value),
	} as unknown as DataTransfer;
};

describe("commands of the slide editor", () => {
	it("follows the open slide across comparisons and its closest surviving neighbour after removal", async () => {
		const { default: mode } = await import("../src/documents/modes/slides/index");
		const { view } = await setup();
		const middle = view.get().slideId!;
		view.addSlide("blank");
		const last = view.get().slideId!;
		view.open(middle);
		const snapshot = view.session.review!.preview(Y.encodeStateAsUpdate(view.session.doc));
		try {
			mode.followReview!(view.session, snapshot);
			expect(viewOf(snapshot).get().slideId).toBe(middle);
			view.deleteSlides();
			view.open(view.get().deck!.slides[0]!.id);
			mode.followReview!(snapshot, view.session);
			expect(view.get().slideId).toBe(last);
		} finally {
			snapshot.close();
		}
	});

	it("takes an agent's work on a new slide away with the slide, and brings both back", async () => {
		const { view, agent, shape } = await setup();
		const id = shape(100, 100);
		await view.session.flush();
		agent([
			{ op: "add", slide: view.get().slideId!, element: { type: "text", x: 10, y: 600, w: 300, h: 40, text: "By the agent" } } as AgentOp,
		]);
		await waitFor(() => expect(view.slide()!.elements).toHaveLength(2));
		view.deleteSelected();
		expect(view.slide()!.elements.map((el) => el.id)).not.toContain(id);
		view.undo.undo();
		expect(view.get().selected).toEqual([id]);
		while (view.get().canUndo) view.undo.undo();
		const agents = () =>
			view
				.get()
				.deck!.slides.flatMap((slide) => slide.elements)
				.filter((el) => "text" in el && plainText(el.text) === "By the agent");
		expect(view.get().deck!.slides).toHaveLength(1);
		view.undo.redo();
		expect(view.get().deck!.slides).toHaveLength(2);
		expect(agents()).toHaveLength(1);
	});

	it("keeps an agent's element while the owner undoes on the same slide", async () => {
		const { view, agent, shape } = await setup();
		const id = shape(100, 100);
		view.duplicateSelected();
		await view.session.flush();
		agent([
			{ op: "add", slide: view.get().slideId!, element: { type: "text", x: 10, y: 600, w: 300, h: 40, text: "By the agent" } } as AgentOp,
		]);
		await waitFor(() => expect(view.slide()!.elements).toHaveLength(3));
		view.undo.undo();
		expect(view.slide()!.elements.map((el) => ("text" in el ? plainText(el.text) : ""))).toEqual(["", "By the agent"]);
		expect(view.get().selected).toEqual([id]);
	});

	it("joins repeated arrow keys into one step", async () => {
		const { view, shape } = await setup();
		const id = shape(100, 100);
		view.undo.stopCapturing();
		for (let i = 0; i < 5; i += 1) view.nudge(1, 0);
		expect(get(view, id).x).toBe(105);
		view.undo.undo();
		expect(get(view, id).x).toBe(100);
	});

	it("groups, moves, and ungroups", async () => {
		const { view, shape } = await setup();
		const [a, b] = [shape(100, 100), shape(500, 300)];
		view.select([a, b]);
		view.group();
		const [group] = view.get().selected;
		expect(get(view, group!)).toMatchObject({ type: "group", x: 100, y: 100 });
		view.nudge(10, 20);
		expect([get(view, a), get(view, b)]).toMatchObject([
			{ x: 110, y: 120 },
			{ x: 510, y: 320 },
		]);
		view.ungroup();
		expect(view.get().selected.sort()).toEqual([a, b].sort());
		expect(get(view, a).parent).toBeNull();
	});

	it("pastes in place on another slide and aside on the same one", async () => {
		const { view, shape } = await setup();
		shape(100, 100);
		const data = clipboard();
		expect(view.copy(data)).toBe(true);
		await view.paste(data);
		expect(view.elements()[0]).toMatchObject({ x: 124, y: 124 });
		await view.paste(data);
		expect(view.elements()[0]).toMatchObject({ x: 148, y: 148 });
		view.addSlide("blank");
		await view.paste(data);
		expect(view.elements()[0]).toMatchObject({ x: 100, y: 100 });
	});

	it.each(["chart", "table", "image"] as const)("keeps a new %s clear of the title when the original size cannot fit", async (kind) => {
		const { view } = await setup();
		view.addSlide("title");
		const title = view.slide()!.elements.find((el) => el.ph === "title")!;
		const before = { x: title.x, y: title.y, w: title.w, h: title.h };
		if (kind === "chart") view.insertChart("bar");
		if (kind === "table") view.insertTable(9, 4);
		if (kind === "image") {
			const bytes = PNG.slice();
			const header = new DataView(bytes.buffer);
			header.setUint32(16, 800);
			header.setUint32(20, 600);
			await view.insertImage(Object.assign(new Blob([bytes], { type: "image/png" }), { arrayBuffer: async () => bytes.buffer }));
		}
		const placed = view.slide()!.elements.find((el) => el.type === kind)!;
		expect(get(view, title.id)).toMatchObject(before);
		expect(placed.y).toBeGreaterThanOrEqual(before.y + before.h + 12);
		expect(placed.y + placed.h).toBeLessThanOrEqual(view.get().deck!.size.h);
		if (kind === "image") expect(placed.w / placed.h).toBeCloseTo(4 / 3, 2);
	});

	it("takes images along into another deck", async () => {
		const { view, open } = await setup();
		await view.insertImage(Object.assign(new Blob([PNG], { type: "image/png" }), { arrayBuffer: async () => PNG.buffer }));
		const [image] = view.elements();
		const data = clipboard();
		view.copy(data);
		const other = await open("b");
		await other.paste(data);
		const [copied] = other.elements();
		expect(copied).toMatchObject({ type: "image", natural: [1, 1] });
		const asset = (copied as { asset: string }).asset;
		expect(asset).toBe((image as { asset: string }).asset);
		expect((await other.session.assets.get(asset)).bytes).toEqual(PNG);
	});

	it("adds an image beside a selected one, and fills only an empty image", async () => {
		const { view } = await setup();
		const file = () => Object.assign(new Blob([PNG], { type: "image/png" }), { arrayBuffer: async () => PNG.buffer });
		await view.insertImage(file());
		await view.insertImage(file());
		expect(view.slide()!.elements).toHaveLength(2);
		view.addSlide("image");
		const empty = view.slide()!.elements.find((el) => el.type === "image")!;
		view.select([empty.id]);
		await view.insertImage(file());
		expect(view.slide()!.elements.filter((el) => el.type === "image")).toHaveLength(1);
		expect(get(view, empty.id)).toMatchObject({ asset: expect.any(String), ph: "image" });
	});
	it("adds a table row with its cells as one step", async () => {
		const { view } = await setup();
		view.insertTable(2, 2);
		const { id } = view.get().editing!;
		view.addTableLine("rows", false);
		const table = get(view, id) as Extract<SlideElement, { type: "table" }>;
		expect(table.rows).toHaveLength(3);
		expect(Object.keys(table.cells)).toHaveLength(6);
		const steps = view.undo.undoStack.length;
		view.textOf({ id, cell: `${table.rows[1]!.id}:${table.cols[0]!.id}` });
		expect(view.undo.undoStack).toHaveLength(steps);
		view.undo.undo();
		expect((get(view, id) as typeof table).rows).toHaveLength(2);
	});

	it("stays near when somebody deletes the open slide", async () => {
		const { view } = await setup();
		const [first, second] = view.get().deck!.slides;
		view.session.doc.transact(
			() => (view.session.doc.getMap("content").get("slides") as { delete(id: string): void }).delete(second!.id),
			"other",
		);
		expect(view.get()).toMatchObject({ slideId: first!.id, slides: [first!.id], selected: [], editing: null });
	});
});

function Layer({ view }: { view: SlidesView }) {
	const { editing, scale, deck } = useStore(view.store);
	const el = view.elements()[0];
	return editing && el ? (
		<TextLayer standby={false} view={view} el={el} editing={editing} theme={deck!.theme} scale={scale} onKeyDown={() => {}} />
	) : null;
}

describe("text on a slide", () => {
	const CHAR = 9;
	const mount = async (rot: number, scale: number) => {
		vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
			measureText: (text: string) => ({ width: text.length * CHAR }),
		} as never);
		const { view } = await setup();
		view.insertText("first line\nsecond 你好 line");
		const [id] = view.get().selected;
		view.commit(new Map([[id!, { x: 200, y: 150, w: 420, h: 90, rot }]]));
		view.set({ scale, zoom: scale });
		render(<Layer view={view} />);
		act(() => view.edit({ id: id! }, { anchor: 18, head: 18 }));
		const field = document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!;
		return { view, id: id!, field, spot: field.parentElement! };
	};

	it.each([
		[0, 0.5],
		[0, 1],
		[0, 2],
		[30, 1],
		[270, 2],
	])("puts the caret of the field on the drawn one, turned by %i and at a scale of %f", async (rot, scale) => {
		const { view, id, field, spot } = await mount(rot, scale);
		const el = get(view, id);
		const place = textPlace(el, undefined, view.get().deck!.theme)!;
		const caret = caretAt(place.layout, 18);
		const at = fromLocal({ x: place.x + caret.x, y: place.y + caret.y }, el);
		expect(Number.parseFloat(spot.style.left)).toBeCloseTo(at.x * scale, 1);
		expect(Number.parseFloat(spot.style.top)).toBeCloseTo(at.y * scale, 1);
		expect(spot.style.transform).toBe(rot === 0 ? "" : `rotate(${rot}deg)`);
		// "first line\n" is above; "second " is to the left.
		expect(field.style.left).toBe(`${-7 * CHAR}px`);
		expect(Number.parseFloat(field.style.top)).toBeCloseTo(-caret.h * scale, 1);
		expect(document.activeElement).toBe(field);
	});

	it("stays where the composition began, writes one step, and gives the keyboard back", async () => {
		const { view, id, field, spot } = await mount(0, 1);
		const { left } = spot.style;
		const stored = () => plainText(readRich(textAt(view.session.doc, id)!));
		const focus = vi.fn();
		view.keyboard = () => ({ focus }) as unknown as HTMLElement;
		const steps = view.undo.undoStack.length;
		act(() => {
			field.dispatchEvent(new CompositionEvent("compositionstart"));
			field.value = "first line\nsecond nihao你好 line";
			field.setSelectionRange(23, 23);
			field.dispatchEvent(new InputEvent("input", { isComposing: true }));
		});
		expect(spot.style.left).toBe(left);
		expect(document.querySelector("[data-slide-composition]")).not.toBeNull();
		expect(stored()).toBe("first line\nsecond 你好 line");
		act(() => {
			field.dispatchEvent(new CompositionEvent("compositionend"));
		});
		expect(stored()).toBe("first line\nsecond nihao你好 line");
		expect(view.undo.undoStack).toHaveLength(steps + 1);
		act(() => {
			view.undo.undo();
		});
		expect(stored()).toBe("first line\nsecond 你好 line");
		act(() => view.endEditing());
		expect(focus).toHaveBeenCalled();
	});
});

describe("the slide and the selection after undo and redo", () => {
	/** Four slides with one shape each. */
	async function four() {
		const base = await setup();
		const { view, shape } = base;
		const slides = [view.get().slideId!];
		const shapes = [shape(100, 100)];
		for (let i = 1; i < 4; i += 1) {
			view.addSlide("blank");
			slides.push(view.get().slideId!);
			shapes.push(shape(100, 100));
		}
		view.undo.clear();
		const at = () => [slides.indexOf(view.get().slideId!), view.get().selected.map((id) => shapes.indexOf(id))];
		return { ...base, slides, shapes, at };
	}

	it("belong to the change, wherever the owner was", async () => {
		const { view, slides, shapes, at } = await four();
		view.open(slides[1]!);
		view.select([shapes[1]!]);
		view.nudge(5, 0);
		view.open(slides[3]!);
		view.undo.undo();
		expect(at()).toEqual([1, [1]]);
		view.open(slides[0]!);
		view.undo.redo();
		expect(at()).toEqual([1, [1]]);
		view.open(slides[2]!);
		view.undo.undo();
		expect(at()).toEqual([1, [1]]);
	});

	it("are those of the shape and not of what it took along or stood beside when several steps are joined", async () => {
		const { view, slides, shapes, at } = await four();
		view.open(slides[1]!);
		view.select([shapes[1]!]);
		view.nudge(5, 0);
		// Within the time of one capture, on another slide.
		view.open(slides[2]!);
		view.select([shapes[2]!]);
		view.nudge(5, 0);
		expect(view.undo.undoStack).toHaveLength(1);
		view.open(slides[3]!);
		view.undo.undo();
		expect(at()).toEqual([1, [1]]);
		view.open(slides[2]!);
		view.undo.redo();
		expect(at()).toEqual([2, [2]]);
	});

	it("are where a slide was added, and beside one that is deleted again", async () => {
		const { view, slides, at } = await four();
		view.open(slides[1]!);
		view.deleteSlides();
		view.open(slides[3]!);
		view.undo.undo();
		expect(at()).toEqual([1, []]);
		view.open(slides[0]!);
		view.undo.redo();
		expect(at()).toEqual([2, []]);
		view.undo.undo();
		view.undo.clear();
		view.open(slides[1]!);
		view.addSlide("blank");
		const added = view.get().slideId;
		view.open(slides[3]!);
		view.undo.undo();
		expect(at()).toEqual([1, []]);
		view.open(slides[3]!);
		view.undo.redo();
		expect(view.get().slideId).toBe(added);
	});

	it("stay on one of several slides that changed, and go to one from elsewhere", async () => {
		const { view, slides, at } = await four();
		view.pickSlides([slides[1]!, slides[2]!], slides[1]!);
		view.setBackground("accent");
		view.open(slides[2]!);
		view.undo.undo();
		expect(at()).toEqual([2, []]);
		view.open(slides[3]!);
		view.undo.redo();
		expect(at()).toEqual([1, []]);
		view.pickSlides([slides[1]!, slides[2]!], slides[2]!);
		view.moveSlides(null);
		view.open(slides[3]!);
		view.undo.undo();
		expect(at()).toEqual([2, []]);
		view.setLayout("content");
		view.open(slides[0]!);
		view.undo.undo();
		expect(at()).toEqual([2, []]);
	});

	it("stay as they are for a theme, which is on every slide, and for what cannot be seen", async () => {
		const { view, slides, shapes, at } = await four();
		view.setTheme("ink");
		const theme = JSON.stringify(view.get().deck!.theme);
		view.run(() => anchorsOf(view.session.doc).set("c", { kind: "slide" } as never));
		view.open(slides[2]!);
		view.edit({ id: shapes[2]! }, "all");
		view.undo.undo();
		expect([at(), view.get().editing]).toEqual([[2, [2]], { id: shapes[2] }]);
		view.undo.undo();
		expect(JSON.stringify(view.get().deck!.theme)).not.toBe(theme);
		expect([at(), view.get().editing]).toEqual([[2, [2]], { id: shapes[2] }]);
	});

	it("are the group, when it is made or moved", async () => {
		const { view, slides, shape } = await four();
		view.open(slides[1]!);
		const pair = [shape(300, 300), shape(600, 300)];
		view.select(pair);
		view.group();
		const [group] = view.get().selected;
		view.nudge(5, 5);
		for (const [way, selected] of [
			["undo", [group]],
			["undo", pair],
			["redo", [group]],
			["redo", [group]],
		] as const) {
			view.open(slides[3]!);
			view.undo[way]();
			expect([view.get().slideId, view.get().selected]).toEqual([slides[1], selected]);
		}
	});
});

it("covers the docked agent with the slide show, so that its thread is not on screen", async () => {
	const { view } = await setup();
	vi.spyOn(document, "hasFocus").mockReturnValue(true);
	const thread = document.createElement("div");
	vi.spyOn(thread, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
	expect(isOnScreen(thread)).toBe(true);
	const show = render(<Present view={view} />);
	expect(isOnScreen(thread)).toBe(false);
	show.unmount();
	expect(isOnScreen(thread)).toBe(true);
});
