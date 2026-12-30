import { plainText } from "@pika/docs-canvas";
import { diagramModule } from "@pika/docs-diagram";
import { slidesModule } from "@pika/docs-slides";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeShell } from "../src/documents/mode";
import { Canvas as DiagramCanvas } from "../src/documents/modes/diagram/Canvas";
import { viewOf as diagramViewOf } from "../src/documents/modes/diagram/view";
import { Canvas as SlidesCanvas } from "../src/documents/modes/slides/Canvas";
import { Strip as SlidesStrip } from "../src/documents/modes/slides/Strip";
import { viewOf as slidesViewOf } from "../src/documents/modes/slides/view";

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	Element.prototype.scrollIntoView = () => {};
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		measureText: (text: string) => ({ width: text.length * 9 }),
	} as never);
	vi.stubGlobal("URL", {
		...URL,
		createObjectURL: () => "blob:mock-image",
		revokeObjectURL: () => {},
	});
	vi.stubGlobal(
		"Image",
		class {
			naturalWidth = 120;
			naturalHeight = 80;
			set src(_v: string) {}
			decode() {
				return Promise.resolve();
			}
		},
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const turn = () => act(() => new Promise((resolve) => setTimeout(resolve, 10)));

function makeShell(): ModeShell {
	return {
		readOnly: false,
		setSelection: () => {},
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		activateThread: () => {},
		activateChange: () => {},
		showHistory: () => {},
		bind: () => () => {},
		notify: () => {},
		askAgent: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
	};
}

function makeClipboard(initial: Record<string, string> = {}, files: File[] = []) {
	const map = new Map<string, string>(Object.entries(initial));
	return {
		map,
		data: {
			getData: (type: string) => map.get(type) ?? "",
			setData: (type: string, value: string) => void map.set(type, value),
			files,
			items: [],
			get types() {
				return [...map.keys()];
			},
		} as unknown as DataTransfer,
	};
}

/** Dispatches a clipboard event on `target` the way Firefox dispatches to `document.body` when a non-editable element has focus. */
function sendClipboard(target: EventTarget, type: "copy" | "cut" | "paste", clipboardData: DataTransfer): Event {
	const event = new Event(type, { bubbles: true, cancelable: true });
	Object.defineProperty(event, "clipboardData", { value: clipboardData });
	target.dispatchEvent(event);
	return event;
}

describe("canvas clipboard in Firefox (body-targeted events)", () => {
	it("pastes text and PNG on an empty slide, cuts multi-selection and images in one undo step, and allows composition right after paste", async () => {
		const { client } = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "s1", type: "slides", title: "Deck" }] });
		const session = client.open("s1");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = slidesViewOf(session);
		render(<SlidesCanvas session={session} shell={makeShell()} />);
		await turn();

		const stage = document.querySelector<HTMLElement>("[data-slide-stage]")!;
		act(() => view.select([]));
		stage.focus();
		expect(document.activeElement).toBe(stage);

		// 1. Paste external text onto empty slide (target = document.body, Firefox behavior)
		const beforeCount = view.slide()!.elements.length;
		const textClip = makeClipboard({ "text/plain": "Hello" });
		let ev!: Event;
		await act(async () => {
			ev = sendClipboard(document.body, "paste", textClip.data);
		});
		await turn();
		expect(ev.defaultPrevented).toBe(true);
		expect(view.slide()!.elements).toHaveLength(beforeCount + 1);

		// Immediately compose in the newly pasted text box (standby textarea took focus)
		const standby = document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!;
		expect(document.activeElement).toBe(standby);
		act(() => {
			standby.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
			standby.value = "Hello世界";
			standby.setSelectionRange(7, 7);
			standby.dispatchEvent(
				new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: "世界", isComposing: true }),
			);
			standby.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "世界" }));
		});
		await turn();
		const pastedId = view.get().selected[0]!;
		const pastedEl = view.slide()!.elements.find((el) => el.id === pastedId)!;
		expect(pastedEl.type).toBe("text");
		if (pastedEl.type === "text") expect(plainText(pastedEl.text)).toContain("Hello世界");

		// 2. Paste PNG onto empty selection
		act(() => view.select([]));
		stage.focus();
		const pngFile = new File([PNG], "pic.png", { type: "image/png" });
		const imgClip = makeClipboard({}, [pngFile]);
		await act(async () => {
			ev = sendClipboard(document.body, "paste", imgClip.data);
		});
		await waitFor(() => expect(view.slide()!.elements.some((el) => el.type === "image")).toBe(true));
		expect(ev.defaultPrevented).toBe(true);

		// 3. Copy, paste, and cut selected image (non-text single selection; cut is one undo step)
		const imgId = view.slide()!.elements.find((el) => el.type === "image")!.id;
		act(() => view.select([imgId]));
		stage.focus();
		const copyClip = makeClipboard();
		await act(async () => {
			ev = sendClipboard(document.body, "copy", copyClip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(copyClip.map.size).toBeGreaterThan(0);

		const countBeforePaste = view.slide()!.elements.length;
		await act(async () => {
			ev = sendClipboard(document.body, "paste", copyClip.data);
		});
		await waitFor(() => expect(view.slide()!.elements).toHaveLength(countBeforePaste + 1));

		const countBeforeCut = view.slide()!.elements.length;
		const cutClip = makeClipboard();
		await act(async () => {
			ev = sendClipboard(document.body, "cut", cutClip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(view.slide()!.elements).toHaveLength(countBeforeCut - 1);
		act(() => void view.undo.undo());
		expect(view.slide()!.elements).toHaveLength(countBeforeCut);

		// 4. Multi-select copy, paste, and cut (one undo step)
		const allIds = view
			.slide()!
			.elements.filter((el) => el.parent === null)
			.map((el) => el.id);
		expect(allIds.length).toBeGreaterThan(1);
		act(() => view.select(allIds));
		stage.focus();
		const multiClip = makeClipboard();
		await act(async () => {
			ev = sendClipboard(document.body, "cut", multiClip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(view.slide()!.elements).toHaveLength(0);
		act(() => void view.undo.undo());
		expect(view.slide()!.elements).toHaveLength(allIds.length);
	});

	it("copies, pastes, and cuts a whole slide in the slide strip (cut is one undo step)", async () => {
		const { client } = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "s2", type: "slides", title: "Deck" }] });
		const session = client.open("s2");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = slidesViewOf(session);
		view.addSlide();
		render(<SlidesStrip session={session} shell={makeShell()} />);
		await turn();

		const thumbs = () => [...document.querySelectorAll<HTMLElement>("[data-slide-thumb]")];
		expect(thumbs()).toHaveLength(2);
		await act(async () => {
			fireEvent.click(thumbs()[0]!);
			thumbs()[0]!.focus();
		});
		expect(document.activeElement).toBe(thumbs()[0]);

		const clip = makeClipboard();
		let ev!: Event;
		await act(async () => {
			ev = sendClipboard(document.body, "copy", clip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(clip.map.size).toBeGreaterThan(0);

		await act(async () => {
			ev = sendClipboard(document.body, "paste", clip.data);
		});
		await waitFor(() => expect(thumbs()).toHaveLength(3));

		// Select second slide and cut via body-targeted cut event
		await act(async () => {
			fireEvent.click(thumbs()[1]!);
			thumbs()[1]!.focus();
		});
		const cutClip = makeClipboard();
		await act(async () => {
			ev = sendClipboard(document.body, "cut", cutClip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(cutClip.map.size).toBeGreaterThan(0);
		await waitFor(() => expect(thumbs()).toHaveLength(2));

		// Single Undo step brings the cut slide back
		act(() => void view.undo.undo());
		await waitFor(() => expect(thumbs()).toHaveLength(3));
	});

	it("pastes text and PNG on an empty diagram, copies/cuts images and multi-selection, and allows composition right after paste", async () => {
		const { client } = createMemoryDocuments({ modules: [diagramModule], seed: [{ id: "d1", type: "diagram", title: "Diag" }] });
		const session = client.open("d1");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = diagramViewOf(session);
		render(<DiagramCanvas session={session} shell={makeShell()} />);
		await turn();

		const canvas = document.querySelector<HTMLElement>("[data-diagram-canvas]")!;
		act(() => view.select([]));
		canvas.focus();

		// Paste external text onto empty canvas
		const textClip = makeClipboard({ "text/plain": "Node" });
		let ev!: Event;
		await act(async () => {
			ev = sendClipboard(document.body, "paste", textClip.data);
		});
		await turn();
		expect(ev.defaultPrevented).toBe(true);
		expect(view.page()!.elements).toHaveLength(1);

		// Compose immediately in the pasted text node
		const standby = document.querySelector<HTMLTextAreaElement>("[data-slide-text-field]")!;
		expect(document.activeElement).toBe(standby);
		act(() => {
			standby.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
			standby.value = "Node中文";
			standby.setSelectionRange(6, 6);
			standby.dispatchEvent(
				new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: "中文", isComposing: true }),
			);
			standby.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
		});
		await turn();
		const node = view.page()!.elements[0]!;
		expect(node.type).toBe("node");
		if (node.type === "node") expect(plainText(node.text)).toContain("Node中文");

		// Paste PNG image onto empty selection
		act(() => view.select([]));
		canvas.focus();
		const pngFile = new File([PNG], "diag.png", { type: "image/png" });
		const imgClip = makeClipboard({}, [pngFile]);
		await act(async () => {
			ev = sendClipboard(document.body, "paste", imgClip.data);
		});
		await waitFor(() => expect(view.page()!.elements.some((el) => el.type === "node" && el.shape === "image")).toBe(true));

		// Multi-select cut and undo in 1 step
		const ids = view.page()!.elements.map((el) => el.id);
		expect(ids.length).toBe(2);
		act(() => view.select(ids));
		canvas.focus();
		const cutClip = makeClipboard();
		await act(async () => {
			ev = sendClipboard(document.body, "cut", cutClip.data);
		});
		expect(ev.defaultPrevented).toBe(true);
		expect(view.page()!.elements).toHaveLength(0);
		act(() => void view.undo.undo());
		expect(view.page()!.elements).toHaveLength(2);
	});

	it("only answers for the focused document when two documents are side by side, and leaves external text fields alone", async () => {
		const { client } = createMemoryDocuments({
			modules: [slidesModule, diagramModule],
			seed: [
				{ id: "left", type: "slides", title: "Left" },
				{ id: "right", type: "diagram", title: "Right" },
			],
		});
		const leftSession = client.open("left");
		const rightSession = client.open("right");
		await waitFor(() => expect(leftSession.connection.get().state).toBe("live"));
		await waitFor(() => expect(rightSession.connection.get().state).toBe("live"));
		const leftView = slidesViewOf(leftSession);
		const rightView = diagramViewOf(rightSession);

		render(
			<div>
				<SlidesCanvas session={leftSession} shell={makeShell()} />
				<DiagramCanvas session={rightSession} shell={makeShell()} />
				<textarea aria-label="Comment draft" />
				<input aria-label="Title input" />
			</div>,
		);
		await turn();

		const stage = document.querySelector<HTMLElement>("[data-slide-stage]")!;
		const diagram = document.querySelector<HTMLElement>("[data-diagram-canvas]")!;
		const comment = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Comment draft"]')!;
		const input = document.querySelector<HTMLInputElement>('input[aria-label="Title input"]')!;

		const leftBefore = leftView.slide()!.elements.length;
		const rightBefore = rightView.page()!.elements.length;

		// Focus right (diagram), paste on body: ONLY right answers
		diagram.focus();
		await act(async () => {
			sendClipboard(document.body, "paste", makeClipboard({ "text/plain": "OnlyRight" }).data);
		});
		await turn();
		expect(leftView.slide()!.elements).toHaveLength(leftBefore);
		expect(rightView.page()!.elements).toHaveLength(rightBefore + 1);

		// Focus left (slides), paste on body: ONLY left answers
		act(() => leftView.select([]));
		stage.focus();
		await act(async () => {
			sendClipboard(document.body, "paste", makeClipboard({ "text/plain": "OnlyLeft" }).data);
		});
		await turn();
		expect(leftView.slide()!.elements).toHaveLength(leftBefore + 1);
		expect(rightView.page()!.elements).toHaveLength(rightBefore + 1);

		// Focus comment textarea or input: neither canvas hijacks paste/copy
		for (const field of [comment, input]) {
			field.focus();
			let ev1!: Event;
			let ev2!: Event;
			await act(async () => {
				ev1 = sendClipboard(field, "paste", makeClipboard({ "text/plain": "InField" }).data);
				ev2 = sendClipboard(document.body, "paste", makeClipboard({ "text/plain": "InFieldBody" }).data);
			});
			expect(ev1.defaultPrevented).toBe(false);
			expect(ev2.defaultPrevented).toBe(false);
		}
		expect(leftView.slide()!.elements).toHaveLength(leftBefore + 1);
		expect(rightView.page()!.elements).toHaveLength(rightBefore + 1);
	});

	it("keeps focus on the pasted element on slides canvas, diagram canvas, and when pasting an element onto a slide chosen in the strip", async () => {
		// 1. Slides canvas: copy shape A -> paste B -> immediate cut removes B (not A)
		const { client } = createMemoryDocuments({
			modules: [slidesModule, diagramModule],
			seed: [
				{ id: "s-paste", type: "slides", title: "Deck" },
				{ id: "d-paste", type: "diagram", title: "Diag" },
			],
		});
		const sSession = client.open("s-paste");
		const dSession = client.open("d-paste");
		await waitFor(() => expect(sSession.connection.get().state).toBe("live"));
		await waitFor(() => expect(dSession.connection.get().state).toBe("live"));
		const sView = slidesViewOf(sSession);
		sView.addSlide();
		const s1Id = sView.get().deck!.slides[0]!.id;
		sView.open(s1Id);
		sView.insertShape("rect");
		const shapeA = sView.get().selected[0]!;

		render(
			<div>
				<SlidesStrip session={sSession} shell={makeShell()} />
				<SlidesCanvas session={sSession} shell={makeShell()} />
				<DiagramCanvas session={dSession} shell={makeShell()} />
			</div>,
		);
		await turn();

		const stage = document.querySelector<HTMLElement>("[data-slide-stage]")!;
		act(() => {
			sView.select([shapeA]);
			stage.focus();
		});
		await turn();
		expect(stage.contains(document.activeElement)).toBe(true);

		const sClip = makeClipboard();
		await act(async () => void sendClipboard(document.activeElement!, "copy", sClip.data));
		const beforeS = sView.slide()!.elements.length;
		await act(async () => void sendClipboard(document.activeElement!, "paste", sClip.data));
		await turn();
		expect(sView.slide()!.elements).toHaveLength(beforeS + 1);
		const shapeB = sView.get().selected[0]!;
		expect(shapeB).not.toBe(shapeA);
		expect(stage.contains(document.activeElement)).toBe(true);
		// Immediate cut removes shapeB, leaving shapeA intact
		const sCut = makeClipboard();
		await act(async () => void sendClipboard(document.activeElement!, "cut", sCut.data));
		await turn();
		expect(sView.slide()!.elements).toHaveLength(beforeS);
		expect(sView.slide()!.elements.some((el) => el.id === shapeA)).toBe(true);
		expect(sView.slide()!.elements.some((el) => el.id === shapeB)).toBe(false);

		// Paste element while slide 2 thumbnail has focus in the strip (even when Gecko targets stale stage node) -> focus moves to slide 2 canvas
		const thumb2 = document.querySelectorAll<HTMLElement>("[data-slide-thumb]")[1]!;
		await act(async () => {
			fireEvent.click(thumb2);
			thumb2.focus();
		});
		expect(document.activeElement).toBe(thumb2);
		const slide2Before = sView.slide()!.elements.length;
		await act(async () => void sendClipboard(stage, "paste", sClip.data));
		await turn();
		expect(sView.slide()!.elements).toHaveLength(slide2Before + 1);
		expect(sView.get().selected).toHaveLength(1);
		expect(stage.contains(document.activeElement)).toBe(true);

		// 2. Diagram canvas: copy shape -> paste -> immediate cut removes pasted copy
		const dView = diagramViewOf(dSession);
		const diag = document.querySelector<HTMLElement>("[data-diagram-canvas]")!;
		act(() => {
			dView.insertShape("rect");
			diag.focus();
		});
		await turn();
		const nodeA = dView.get().selected[0]!;
		expect(diag.contains(document.activeElement)).toBe(true);

		const dClip = makeClipboard();
		await act(async () => void sendClipboard(document.activeElement!, "copy", dClip.data));
		await act(async () => void sendClipboard(document.activeElement!, "paste", dClip.data));
		await turn();
		expect(dView.page()!.elements).toHaveLength(2);
		const nodeB = dView.get().selected[0]!;
		expect(nodeB).not.toBe(nodeA);
		expect(diag.contains(document.activeElement)).toBe(true);

		const dCut = makeClipboard();
		await act(async () => void sendClipboard(document.activeElement!, "cut", dCut.data));
		await turn();
		expect(dView.page()!.elements).toHaveLength(1);
		expect(dView.page()!.elements[0]!.id).toBe(nodeA);
	});
});
