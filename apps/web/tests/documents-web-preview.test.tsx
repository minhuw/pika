/** Selecting and editing in the preview of a web page. The frame is played by the test, and Monaco does not run here. */
import { sourceAnchor, webModule, webSource } from "@pika/docs-source";
import { anchorsOf, type DocumentSession } from "@pika/documents";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type Ref, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeSelection, ModeShell } from "../src/documents/mode";
import type { SourceHandle } from "../src/documents/modes/source/SourceEditor";
import webMode from "../src/documents/modes/web";
import { useWeb, type WebController } from "../src/documents/modes/web/controller";
import type { FrameEvent } from "../src/documents/modes/web/frame";

const page = vi.hoisted(() => ({ answers: {} as Record<string, unknown>, revealed: [] as [number, number][] }));
vi.mock("../src/documents/modes/web/frame", async (original) => ({
	...(await original<object>()),
	PageFrame: class {
		started = true;
		enclosed = Promise.resolve(true);
		constructor(
			_frame: unknown,
			private onEvent: (event: FrameEvent) => void,
		) {}
		render({ version }: { version: number }) {
			this.onEvent({ type: "shown", version });
		}
		async ask(type: string, { ids }: { ids?: number[] } = {}) {
			return type === "rects" ? { rects: ids!.map(() => ({ x: 0, y: 0, width: 100, height: 20 })) } : page.answers[type];
		}
		tell() {}
		dispose() {}
	},
}));
vi.mock("../src/documents/modes/source/SourceEditor", () => ({
	SourceEditor: ({ ref }: { ref: Ref<SourceHandle> }) => {
		useImperativeHandle(ref, () => ({
			reveal: (from, to) => void page.revealed.push([from, to]),
			rectOf: () => null,
			lineAt: () => null,
			notesHost: null,
			focus() {},
		}));
		return null;
	},
}));

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const { Canvas, Sidebar, Toolbar } = webMode;
let ids = 0;

const sessionOf = (source: string, id = `doc-${++ids}`) => {
	const doc = new Y.Doc();
	webModule.initialize(doc, { title: "T", source });
	return { id, doc, localOrigin: {}, assets: {} } as unknown as DocumentSession;
};
async function mount(source: string) {
	const session = sessionOf(source);
	const setSelection = vi.fn<(selection: ModeSelection | null) => void>();
	const notify = vi.fn();
	const shell = {
		readOnly: false,
		threads: [],
		changes: [],
		bind: () => () => {},
		setSelection,
		layoutChanged() {},
		notify,
		askAgent() {},
	} as unknown as ModeShell;
	let controller!: WebController;
	const Whole = ({ of }: { of: DocumentSession }) => {
		controller = useWeb(of);
		return (
			<>
				{Sidebar && <Sidebar session={of} shell={shell} />}
				{Toolbar && <Toolbar session={of} shell={shell} />}
				<Canvas key={of === session ? "live" : "version"} session={of} shell={shell} />
			</>
		);
	};
	const view = render(<Whole of={session} />);
	await pass(300);
	page.revealed = [];
	const text = () => webSource(session.doc).toString();
	/** The page answers with element `id` and a caret in its first text. */
	const at = (id: number, offset?: number, text = 0) =>
		(page.answers.hit = { id, ...(offset !== undefined && { caret: { id, text, offset } }) });
	const doubleClick = async () => {
		fireEvent.doubleClick(q("[data-web-layer]")!);
		await pass();
	};
	const click = async () => {
		const layer = q("[data-web-layer]")!;
		fireEvent.pointerDown(layer, { button: 0 });
		fireEvent.pointerUp(layer, { button: 0 });
		await pass();
	};
	const press = async (name: string) => {
		fireEvent.click(
			[...document.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name)!,
		);
		await pass();
	};
	return {
		session,
		controller: () => controller,
		setSelection,
		notify,
		text,
		at,
		doubleClick,
		click,
		press,
		show: async (of: DocumentSession) => (view.rerender(<Whole of={of} />), pass(300)),
		selected: () => setSelection.mock.lastCall?.[0] ?? null,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	page.answers = {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
	Element.prototype.setPointerCapture = () => {};
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const MIXED = "<h1>Fish &amp; <b>chips</b> today</h1>";
const BROKEN = "<h1>Family night<br>\n\t家庭之夜</h1>";

describe("a double click in the preview", () => {
	it("puts a caret where it was, and selects nothing, in an element that is edited in the source", async () => {
		const t = await mount(MIXED);
		page.answers.text = { parts: null };
		t.at(0, 4, 1);
		await t.doubleClick();
		const place = MIXED.indexOf("today") + 3;
		expect(page.revealed).toEqual([[place, place]]);
		expect(q("[data-web-edit]")).toBeNull();
	});
	it("puts it at the start of the element when the page tells no place in it", async () => {
		const t = await mount(MIXED);
		t.at(0);
		await t.doubleClick();
		t.at(1);
		page.answers.hit = { id: 1, caret: { id: 0, text: 0, offset: 0 } };
		await t.doubleClick();
		expect(page.revealed).toEqual([
			[4, 4],
			[MIXED.indexOf("chips"), MIXED.indexOf("chips")],
		]);
	});
	it("edits a text with <br> in place, and writes a new line as <br>", async () => {
		const t = await mount(BROKEN);
		page.answers.text = { parts: ["Family night", null, "\n\t家庭之夜"] };
		t.at(0, 2);
		await t.doubleClick();
		const field = q<HTMLTextAreaElement>("[data-web-edit]")!;
		expect(field.value).toBe("Family night\n家庭之夜");
		field.value = "Family\nnight <3\n家庭之夜";
		fireEvent.keyDown(field, { key: "Enter", shiftKey: true });
		expect(q("[data-web-edit]")).not.toBeNull();
		fireEvent.keyDown(field, { key: "Enter" });
		expect(t.text()).toBe("<h1>Family<br>night &lt;3<br>\n\t家庭之夜</h1>");
	});
	it("does not edit in place what a script of the page has changed", async () => {
		const t = await mount(BROKEN);
		for (const parts of [
			["Family night", "\n\t家庭之夜"],
			["Family night", null, "家庭之夜"],
			["Family night", null],
			null,
			"x",
			{ length: 3 },
		]) {
			page.answers.text = { parts };
			t.at(0, 2);
			await t.doubleClick();
			expect(q("[data-web-edit]"), JSON.stringify(parts)).toBeNull();
		}
	});
});

describe("the field above the page", () => {
	const openField = async () => {
		const t = await mount("<p>请从东门进入。</p>");
		page.answers.text = { parts: ["请从东门进入。"] };
		t.at(0, 2);
		await t.doubleClick();
		const field = q<HTMLTextAreaElement>("[data-web-edit]")!;
		field.setSelectionRange(2, 4, "backward");
		fireEvent.compositionStart(field);
		return { ...t, field };
	};
	it("brings the selection back when a composition over it is cancelled", async () => {
		const { field, text } = await openField();
		field.value = "请从进入。";
		fireEvent.compositionEnd(field);
		await pass();
		expect([field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual(["请从东门进入。", 2, 4, "backward"]);
		fireEvent.keyDown(field, { key: "Enter" });
		expect(text()).toBe("<p>请从东门进入。</p>");
	});
	it("brings it back too when the field is left before the composition has ended", async () => {
		const { field, text } = await openField();
		field.value = "请从进入。";
		fireEvent.blur(field);
		expect(text()).toBe("<p>请从东门进入。</p>");
	});
	it("keeps letters that are on the screen when the field is left, and a result", async () => {
		const { field, text } = await openField();
		field.value = "请从dong进入。";
		fireEvent.compositionEnd(field);
		await pass();
		fireEvent.blur(field);
		expect(text()).toBe("<p>请从dong进入。</p>");
	});
	it("puts the actions on the selection away while it is open, and brings them back", async () => {
		const t = await mount("<p>One</p><p>Two</p>");
		page.answers.text = { parts: ["One"] };
		t.at(0, 0);
		await t.click();
		expect(t.selected()?.quote).toBe("One");
		await t.doubleClick();
		expect(q("[data-web-edit]")).not.toBeNull();
		expect(t.selected()).toBeNull();
		fireEvent.keyDown(q("[data-web-edit]")!, { key: "Escape" });
		await pass();
		expect(t.selected()?.quote).toBe("One");
	});
	it("leaves nothing over the page when the edit is finished, until something is selected again", async () => {
		for (const finish of [
			(field: HTMLElement) => fireEvent.keyDown(field, { key: "Enter" }),
			(field: HTMLElement) => fireEvent.blur(field),
		]) {
			const t = await mount("<p>One</p><p>Two</p>");
			page.answers.text = { parts: ["One"] };
			t.at(0, 0);
			await t.click();
			await t.doubleClick();
			q<HTMLTextAreaElement>("[data-web-edit]")!.value = "Three";
			finish(q("[data-web-edit]")!);
			await pass(300);
			expect(t.text()).toBe("<p>Three</p><p>Two</p>");
			expect(t.selected()).toBeNull();
			await t.press("Use the page");
			await t.press("Select elements and text");
			expect(t.selected()).toBeNull();
			await t.click();
			expect(t.selected()?.quote).toBe("Three");
			cleanup();
		}
	});
});

it("moves a mark to the new words of a direct edit, and back with an undo", async () => {
	const t = await mount("<p>Friday evening</p>");
	const { doc } = t.session;
	anchorsOf(doc).set("thread:t", sourceAnchor(doc, 3, 17));
	const marked = () => {
		const place = webModule.resolveAnchor(doc, anchorsOf(doc).get("thread:t")!);
		return place.state === "attached" ? place.excerpt : place.state;
	};
	page.answers.text = { parts: ["Friday evening"] };
	t.at(0, 0);
	await t.doubleClick();
	q<HTMLTextAreaElement>("[data-web-edit]")!.value = "Next Tuesday evening";
	fireEvent.keyDown(q("[data-web-edit]")!, { key: "Enter" });
	expect(marked()).toBe("Next Tuesday evening");
	act(() => void t.controller().undo.undo());
	expect(t.text()).toBe("<p>Friday evening</p>");
	expect(marked()).toBe("Friday evening");
});

it("has no place for a comment being written while the page is used, and has it again after", async () => {
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 640, 480));
	const t = await mount("<p>One</p>");
	t.at(0, 0);
	await t.click();
	// The shell keeps this function for the field of a new comment.
	const { rect } = t.selected()!;
	expect(rect()).not.toBeNull();
	await t.press("Use the page");
	expect(rect()).toBeNull();
	await t.press("Select elements and text");
	expect(rect()).not.toBeNull();
	vi.restoreAllMocks();
});

it("offers nothing on a selection while the page is used, except beside the source alone", async () => {
	const t = await mount("<p>One</p>");
	t.at(0, 0);
	await t.click();
	await t.press("Use the page");
	expect(t.selected()).toBeNull();
	await t.press("Source");
	expect(t.selected()?.quote).toBe("One");
	await t.press("Preview");
	expect(t.selected()).toBeNull();
	await t.press("Select elements and text");
	expect(t.selected()?.quote).toBe("One");
});

describe("the layout", () => {
	const look = () => ({
		view: q("[data-split]")!.getAttribute("data-split"),
		device: q("[aria-label='Width of the page'] [aria-pressed='true']")?.getAttribute("aria-label"),
		elements: [...document.querySelectorAll("[data-web-element]")].map((row) => row.textContent),
	});
	it("of an old version is the one of the document, in the bar, the canvas and the sidebar", async () => {
		const t = await mount("<h1></h1>");
		await t.press("Preview");
		await t.press("Phone");
		await t.show(sessionOf("<h1>Old title</h1>", t.session.id));
		expect(look()).toEqual({ view: "preview", device: "Phone", elements: ["h1Old title"] });
		await t.press("Source");
		expect(look()).toMatchObject({ view: "source" });
		await t.press("Split");
		await t.press("Tablet");
		expect(look()).toMatchObject({ view: "split", device: "Tablet" });
		await t.show(t.session);
		expect(look()).toEqual({ view: "split", device: "Tablet", elements: ["h1"] });
	});
});
