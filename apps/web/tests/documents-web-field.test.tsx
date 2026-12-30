/** The field above a web page while others change the page. The frame is played by the test, and Monaco does not run here. */
import { webModule, webSource } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDevice, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type Ref, useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { ModeShell } from "../src/documents/mode";
import type { SourceHandle } from "../src/documents/modes/source/SourceEditor";
import webMode from "../src/documents/modes/web";
import type { FrameEvent } from "../src/documents/modes/web/frame";
import { bindSessionHolder, sessionHolderOf } from "../src/documents/sessionHolder";
import { resolveHolder, returnedFieldEntries } from "../src/lib/useField";
import { composeOver } from "./support/composition";

/** An element stands 100px below the one before it. `hidden` have no box, and `drawn` false is a page that is still being drawn. */
const page = vi.hoisted(() => ({ text: {} as unknown, hit: {} as unknown, hidden: new Set<number>(), drawn: true }));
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
			if (page.drawn) this.onEvent({ type: "shown", version });
		}
		async ask(type: string, { ids }: { ids?: number[] } = {}) {
			if (type === "rects")
				return { rects: ids!.map((id) => (page.hidden.has(id) ? null : { x: 0, y: id * 100, width: 200, height: 20 })) };
			return type === "text" ? page.text : type === "hit" ? page.hit : {};
		}
		tell() {}
		dispose() {}
	},
}));
vi.mock("../src/documents/modes/source/SourceEditor", () => ({
	SourceEditor: ({ ref }: { ref: Ref<SourceHandle> }) => {
		useImperativeHandle(ref, () => ({ reveal() {}, rectOf: () => null, lineAt: () => null, notesHost: null, focus() {} }));
		return null;
	},
}));

const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const field = () => document.querySelector<HTMLTextAreaElement>("[data-web-edit]");
const refusal = () => document.querySelector("[data-web-refused]")?.textContent ?? "";
/** How far down the page the field stands, in CSS pixels of the page. */
const top = () => Math.round(Number.parseFloat(field()!.closest<HTMLElement>("[data-web-field]")!.style.top) / SCALE);
const SCALE = 0.5;
let ids = 0;

async function mount(source: string) {
	const doc = new Y.Doc();
	webModule.initialize(doc, { title: "T", source });
	const session = { id: `doc-f${++ids}`, doc, localOrigin: {}, assets: {} } as unknown as DocumentSession;
	const outbox = new Outbox(createMemoryDevice(), { openThrottleMs: 0 });
	const holder = outbox.open(`doc:${session.id}`);
	bindSessionHolder(session, holder);
	const notify = vi.fn();
	const shell = {
		readOnly: false,
		threads: [],
		changes: [],
		bind: () => () => {},
		setSelection() {},
		layoutChanged() {},
		notify,
		askAgent() {},
	} as unknown as ModeShell;
	const { Canvas } = webMode;
	const Whole = ({ shown }: { shown: boolean }) => (shown ? <Canvas session={session} shell={shell} /> : null);
	const view = render(<Whole shown />);
	await pass(300);
	const text = () => webSource(doc).toString();
	/** Opens the field of element `id`, which shows `was`, and writes in it. */
	const start = async (id: number, was: string) => {
		page.text = { parts: [was] };
		page.hit = { id, caret: { id, text: 0, offset: 0 } };
		fireEvent.doubleClick(document.querySelector("[data-web-layer]")!);
		await pass();
	};
	const write = async (id: number, was: string, words: string) => {
		await start(id, was);
		expect(field()!.value).toBe(was);
		fireEvent.input(field()!, { target: { value: words } });
	};
	/** Somebody else puts `next` in the place of `old`; `nth` counts equal ones. */
	const other = async (old: string, next: string, nth = 0) => {
		let at = -1;
		for (let i = 0; i <= nth; i++) at = text().indexOf(old, at + 1);
		if (at < 0) throw new Error(`no ${old}`);
		act(() =>
			doc.transact(() => {
				webSource(doc).delete(at, old.length);
				if (next) webSource(doc).insert(at, next);
			}, "other"),
		);
		await pass(300);
	};
	const enter = async () => {
		fireEvent.keyDown(field()!, { key: "Enter" });
		await pass(300);
	};
	const listed = () => returnedFieldEntries(resolveHolder(sessionHolderOf(session))).map((item) => [item.text, item.reason]);
	const kept = () =>
		holder.entries
			.get()
			.filter((e) => e.kind === "field")
			.map((e) => e.words);
	return {
		doc,
		text,
		start,
		write,
		listed,
		kept,
		other,
		enter,
		notify,
		leave: () => view.rerender(<Whole shown={false} />),
		comeBack: async () => (view.rerender(<Whole shown />), pass(300)),
		unmount: view.unmount,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	Object.assign(page, { text: {}, hit: {}, hidden: new Set(), drawn: true });
	// Half the width of the page of a desktop.
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private tell: (entries: unknown[]) => void) {}
			observe() {
				this.tell([{ contentRect: { width: 1280 * SCALE, height: 2000 } }]);
			}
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

const THREE = "<p>Same</p>\n<p>Same</p>\n<p>Same</p>\n";

describe("the field follows its element", () => {
	it("when one is added above, among elements of equal text", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>", "<h1>New</h1>\n<p>Same</p>");
		expect(field()!.value).toBe("Mine");
		await t.enter();
		expect(t.text()).toBe("<h1>New</h1>\n<p>Same</p>\n<p>Mine</p>\n<p>Same</p>\n");
		expect(field()).toBeNull();
	});
	it("when one is removed above", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>\n", "");
		await t.enter();
		expect(t.text()).toBe("<p>Mine</p>\n<p>Same</p>\n");
	});
	it("when its neighbours are moved to its other side", async () => {
		const t = await mount("<h1>A</h1>\n<p>Same</p>\n<p>Same</p>\n<p>End</p>\n");
		await t.write(2, "Same", "Mine");
		await t.other("<h1>A</h1>\n<p>Same</p>\n", "");
		await t.other("<p>End</p>\n", "<p>End</p>\n<h1>A</h1>\n<p>Same</p>\n");
		await t.enter();
		expect(t.text()).toBe("<p>Mine</p>\n<p>End</p>\n<h1>A</h1>\n<p>Same</p>\n");
	});
	it("when its attributes change, or the kind of element", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p", '<p class="x"', 1);
		await t.enter();
		expect(t.text()).toBe('<p>Same</p>\n<p class="x">Mine</p>\n<p>Same</p>\n');
	});
	it("on the screen, and stays where it is while the page is drawn again", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		expect(top()).toBe(100);
		page.drawn = false;
		await t.other("<p>Same</p>", "<h1>New</h1><p>Same</p>");
		expect([field()?.value, top()]).toEqual(["Mine", 100]);
		page.drawn = true;
		await t.other("New", "Newer");
		expect([field()?.value, top()]).toEqual(["Mine", 200]);
	});
	it("into a page that has not been drawn again", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		page.drawn = false;
		await t.other("<p>Same</p>", "<h1>New</h1>\n<p>Same</p>");
		await t.enter();
		expect(t.text()).toBe("<h1>New</h1>\n<p>Same</p>\n<p>Mine</p>\n<p>Same</p>\n");
		expect(t.notify).not.toHaveBeenCalled();
	});
	it("and is there while its element, or the one with its old number, has no box", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		page.hidden.add(1);
		await t.other("<p>Same</p>", "<style>p { color: red }</style><p>Same</p>");
		expect([field()?.value, top()]).toEqual(["Mine", 200]);
		page.hidden.add(2);
		await t.other("red", "blue");
		expect([field()?.value, top()]).toEqual(["Mine", 200]);
		await t.enter();
		expect(t.text()).toContain("<p>Mine</p>");
	});
});

describe("nothing is written, and the words stay with the reason,", () => {
	const LONG = `${"Long words of the owner. ".repeat(40)}The end.`;
	it("when the element is deleted and an equal one takes its number", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", LONG);
		await t.other("<p>Same</p>\n", "", 1);
		await t.enter();
		expect(t.text()).toBe("<p>Same</p>\n<p>Same</p>\n");
		expect(field()!.value).toBe(LONG);
		expect(refusal()).toContain("no longer in the page");
	});
	it("when it is replaced by an equal one in the same place", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>", "<p>Same</p>", 1);
		await t.enter();
		expect(t.text()).toBe(THREE);
		expect(field()!.value).toBe("Mine");
	});
	it("when it is moved: it is written anew elsewhere, where nothing tells it from an equal one", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>\n", "", 1);
		await t.other("<p>Same</p>\n", "<p>Same</p>\n<p>Same</p>\n", 1);
		await t.enter();
		expect(t.text()).toBe(THREE);
		expect([field()!.value, refusal()]).toEqual(["Mine", expect.stringContaining("no longer in the page")]);
	});
	it("when somebody else changed its text, also beside the words", async () => {
		for (const next of ["<p>Sand</p>", "<p>Same!</p>", "<p>The Same</p>", "<p>Sa<b>me</b></p>", "<p>Sa</p><p>me</p>"]) {
			const t = await mount("<p>Same</p>\n<p>Some</p>\n");
			await t.write(1, "Some", "Mine");
			const [old, now] = ["Some", next.replaceAll("Sa", "So").slice(3, -4)] as const;
			let head = 0;
			while (old[head] === now[head] && head < old.length) head++;
			let tail = 0;
			while (tail < old.length - head && old.at(-1 - tail) === now.at(-1 - tail)) tail++;
			act(() =>
				t.doc.transact(() => {
					const at = t.text().indexOf("Some") + head;
					webSource(t.doc).delete(at, old.length - head - tail);
					webSource(t.doc).insert(at, now.slice(head, now.length - tail));
				}, "other"),
			);
			await pass(300);
			const theirs = t.text();
			await t.enter();
			expect(t.text(), next).toBe(theirs);
			expect(field()!.value, next).toBe("Mine");
			expect(refusal(), next).toContain("changed while you were writing");
			cleanup();
		}
	});
	it("with a way to copy all of them, or to discard them", async () => {
		const copied = vi.fn(async () => {});
		vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: copied } }));
		const t = await mount(THREE);
		await t.write(1, "Same", LONG);
		await t.other("<p>Same</p>\n", "", 1);
		fireEvent.blur(field()!);
		await pass();
		expect(field()!.value).toBe(LONG);
		fireEvent.click(document.querySelector("[data-web-copy]")!);
		await pass();
		expect(copied).toHaveBeenCalledWith(LONG);
		// Another element does not take the field away from them.
		fireEvent.doubleClick(document.querySelector("[data-web-layer]")!);
		await pass();
		expect(field()!.value).toBe(LONG);
		fireEvent.click(document.querySelector("[data-web-discard]")!);
		await pass();
		expect(field()).toBeNull();
		expect(t.text()).toBe("<p>Same</p>\n<p>Same</p>\n");
	});
	it("until the element is back with an undo", async () => {
		const t = await mount(THREE);
		const undo = new Y.UndoManager(webSource(t.doc), { trackedOrigins: new Set(["other"]) });
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>\n", "", 1);
		await t.enter();
		expect(refusal()).not.toBe("");
		act(() => void undo.undo());
		await pass(300);
		await t.enter();
		expect(t.text()).toBe("<p>Same</p>\n<p>Mine</p>\n<p>Same</p>\n");
		expect(field()).toBeNull();
	});
	it("on this device from the first letter, kept when they cannot be written, and gone from it with an Escape", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		expect([t.kept(), t.listed()]).toEqual([["Mine"], []]);
		await t.other("<p>Same</p>\n", "", 1);
		fireEvent.input(field()!, { target: { value: "Mine, longer" } });
		// Nothing is lost with the page, so the browser need not ask. An open field shows them, so no list does.
		expect([t.kept(), t.listed()]).toEqual([["Mine, longer"], []]);
		expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
		fireEvent.keyDown(field()!, { key: "Escape" });
		await pass();
		expect([t.kept(), t.listed()]).toEqual([[], []]);
	});
	it("in the list of the document when the page goes away, and not over the page when it is back", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		await t.other("<p>Same</p>\n", "", 1);
		t.leave();
		expect(t.listed()).toEqual([["Mine", "this element is no longer in the page"]]);
		await t.comeBack();
		expect(field()).toBeNull();
		expect(t.listed()).toHaveLength(1);
	});
	it("and are offered again in the element whose text somebody else had changed", async () => {
		const t = await mount("<p>One</p>\n<p>Same</p>\n");
		await t.write(1, "Same", "Mine");
		await t.other("me", "nd", 0);
		t.leave();
		expect(t.listed()).toHaveLength(1);
		await t.comeBack();
		await t.start(1, "Sand");
		expect(field()!.value).toBe("Mine");
		expect(refusal()).toContain("changed while you were writing");
		await t.enter();
		expect(t.text()).toBe("<p>One</p>\n<p>Mine</p>\n");
		expect([field(), t.kept(), t.listed()]).toEqual([null, [], []]);
	});
});

describe("leaving with the field open", () => {
	it.each([
		["what is on the screen", ["d", "dong"], "Meet at dong"],
		["the selected words, when no letter is left over them,", ["d", ""], "Meet at 东门"],
	])("writes %s when the page ends during a composition", async (_name, letters, after) => {
		for (const way of ["page", "view"]) {
			const t = await mount(THREE);
			await t.write(1, "Same", "Meet at 东门");
			composeOver(field()!, "东门", letters);
			if (way === "page") window.dispatchEvent(new Event("pagehide"));
			else t.leave();
			expect(t.text(), way).toBe(`<p>Same</p>\n<p>${after}</p>\n<p>Same</p>\n`);
			cleanup();
		}
	});
	it("writes the words when the view goes, and nothing after Escape or without a change", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		t.leave();
		expect(t.text()).toBe("<p>Same</p>\n<p>Mine</p>\n<p>Same</p>\n");
		await t.comeBack();
		let updates = 0;
		t.doc.on("update", () => updates++);
		await t.write(2, "Same", "Same");
		t.leave();
		await t.comeBack();
		await t.write(2, "Same", "Other");
		fireEvent.keyDown(field()!, { key: "Escape" });
		t.leave();
		expect(updates).toBe(0);
	});
	it("writes them when the page goes or is hidden", async () => {
		const t = await mount(THREE);
		await t.write(1, "Same", "Mine");
		// Nothing may wait here: the page ends after this event.
		window.dispatchEvent(new Event("pagehide"));
		expect(t.text()).toBe("<p>Same</p>\n<p>Mine</p>\n<p>Same</p>\n");
		await pass(300);
		await t.write(2, "Same", "Too");
		vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		vi.restoreAllMocks();
		expect(t.text()).toBe("<p>Same</p>\n<p>Mine</p>\n<p>Too</p>\n");
	});
});
