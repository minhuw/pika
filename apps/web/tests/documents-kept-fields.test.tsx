/** Fields that write only when they are left: what becomes of the words when the field is taken away, and when they cannot be written. */
import { diagramModule } from "@pika/docs-diagram";
import { contentOf as deckOf, deleteElements, slidesModule } from "@pika/docs-slides";
import { addTypstFile, deleteTypstFile, sourceFiles, typstModule } from "@pika/docs-source";
import { sourceOf, textModule, writeSource } from "@pika/docs-text";
import type { DocumentSession, DocumentTypeModule } from "@pika/documents";
import { createMemoryLocalStore, docAddress, type LocalStore } from "@pika/documents/browser";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocumentSession } from "../src/documents/hooks";
import type { ModeShell } from "../src/documents/mode";
import { Strip } from "../src/documents/modes/diagram/Strip";
import { viewOf as diagramViewOf } from "../src/documents/modes/diagram/view";
import { Canvas } from "../src/documents/modes/slides/Canvas";
import { Toolbar } from "../src/documents/modes/slides/Toolbar";
import { viewOf } from "../src/documents/modes/slides/view";
import { useSourceController } from "../src/documents/modes/source/controller";
import { RichView } from "../src/documents/modes/text/RichView";
import { TypstController } from "../src/documents/modes/typst/controller";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import { SourceSidebar } from "../src/documents/modes/typst/Sidebar";
import { OnlyHere } from "../src/documents/OnlyHere";
import { composeOver } from "./support/composition";
import { SHELL } from "./support/text-document";

const shell = { ...SHELL, readOnly: false, setPresenting() {}, askAgent() {} } as unknown as ModeShell;
beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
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
const pause = (ms = 20) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const listed = () => [...document.querySelectorAll("[data-only-here] [data-refused-edit]")].map((item) => item.textContent);
const input = (label: string) => screen.queryByLabelText<HTMLInputElement>(label, { selector: "input, textarea" });
const type = (label: string, value: string) => fireEvent.change(input(label)!, { target: { value } });

/** A document on a server, in a window of an account. `visit` is a reload; the view inside comes and goes with `show`. */
async function open(module: DocumentTypeModule, source: string | undefined, View: (props: { session: DocumentSession }) => ReactNode) {
	const backend = createMemoryDocuments({
		modules: [module],
		seed: [{ id: "doc", type: module.type, title: "T", ...(source !== undefined && { source }) }],
	});
	const locals = new Map<string, LocalStore>();
	const localFor = (scope: string) => {
		let store = locals.get(scope);
		if (!store) locals.set(scope, (store = createMemoryLocalStore()));
		return store;
	};
	const other = backend.addClient().client.open("doc");
	let session!: DocumentSession;
	let show!: (is: boolean) => void;
	const visit = async (scope = "https://pika.test/u/alice/") => {
		cleanup();
		const { client } = backend.addClient({ local: localFor(scope) });
		function Page({ is }: { is: boolean }) {
			const now = useDocumentSession(client, "doc");
			if (!now) return null;
			session = now;
			return (
				<>
					<OnlyHere session={now} readOnly={false} onEmpty={() => {}} />
					{is && now.summary.get() && <View session={now} />}
				</>
			);
		}
		const view = render(<Page is={false} />);
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		show = (is) => view.rerender(<Page is={is} />);
		show(true);
		await pause();
	};
	await waitFor(() => expect(other.connection.get().state).toBe("live"));
	await visit();
	const elsewhere = async (edit: (session: DocumentSession) => void) => {
		other.doc.transact(() => edit(other), other.localOrigin);
		await pause(60);
	};
	const storedEntries = async (scope = "https://pika.test/u/alice/") =>
		(await localFor(scope).outbox.list())
			.filter((l) => l.address === docAddress("doc"))
			.flatMap((l) => l.entries.filter((e) => e.kind === "field"));
	return { visit, elsewhere, session: () => session, storedEntries, show: (is: boolean) => show(is), close: () => other.close() };
}
const ending = () => window.dispatchEvent(new Event("pagehide"));

describe("a cell of the data of a chart", () => {
	const Slides = ({ session }: { session: DocumentSession }) => (
		<>
			<Toolbar session={session} shell={shell} />
			<Canvas session={session} shell={shell} />
		</>
	);
	async function chart() {
		const t = await open(slidesModule, undefined, Slides);
		const view = () => viewOf(t.session());
		act(() => view().insertChart("bar"));
		await pause();
		const [id] = view().get().selected as [string];
		const { slideId } = view().get();
		const element = () => {
			const found = view()
				.get()
				.deck!.slides.flatMap((slide) => slide.elements)
				.find((el) => el.id === id);
			if (found?.type !== "chart") throw new Error("no chart");
			return found;
		};
		const value = () => element().vals[`${element().series[0]!.id}:${element().cats[0]!.id}`];
		return { ...t, view, id, slideId, element, value };
	}
	const CELL = "Series 1, A";
	const press = (name: string) => act(() => void fireEvent.click(screen.getByLabelText(name)));

	it.each([
		"Add slide",
		"Text box",
		"Edit the data",
		"a command that selects another element",
		"another chart with cells of the same ids",
		"the end of the page",
	])("is written by: %s", async (way) => {
		const t = await chart();
		const box = t
			.view()
			.slide()!
			.elements.find((el) => el.type !== "chart")!;
		if (way.startsWith("another chart")) act(() => t.view().duplicateAt([t.id], 20, 20));
		if (way.startsWith("another chart")) act(() => t.view().set({ selected: [t.id], dataOpen: true }));
		act(() => input(CELL)!.focus());
		type(CELL, "42");
		if (way === "Edit the data") act(() => t.view().set({ dataOpen: !t.view().get().dataOpen }));
		else if (way.startsWith("a command")) act(() => t.view().select([box.id]));
		else if (way.startsWith("another chart")) {
			const copy = t
				.view()
				.slide()!
				.elements.find((el) => el.type === "chart" && el.id !== t.id)!;
			act(() => t.view().set({ selected: [copy.id], dataOpen: true }));
			expect(input(CELL)!.value).toBe("4");
		} else if (way === "the end of the page") ending();
		else press(way);
		expect(t.value()).toBe(42);
		await pause();
		expect(listed()).toEqual([]);
	});
	it.each([
		["with letters on the screen", ["d", "dong"], "Meet at dong today"],
		["with its letters removed again", ["d", ""], "Meet at 东门 today"],
	])("is whole when the page or the cell goes during a composition %s", async (_name, letters, after) => {
		for (const way of ["page", "cell"]) {
			const t = await chart();
			const label = "Category 1";
			type(label, "Meet at 东门 today");
			composeOver(input(label)!, "东门", letters);
			act(() => (way === "page" ? void ending() : t.view().select([])));
			expect(t.element().cats[0]!.label, way).toBe(after);
			cleanup();
		}
	});
	it("is not written after Escape, and an untouched one writes nothing", async () => {
		const t = await chart();
		let updates = 0;
		t.session().doc.on("update", () => updates++);
		fireEvent.focus(input(CELL)!);
		type(CELL, "42");
		fireEvent.keyDown(input(CELL)!, { key: "Escape", isComposing: true, keyCode: 229 });
		expect(input(CELL)!.value).toBe("42");
		fireEvent.keyDown(input(CELL)!, { key: "Escape" });
		expect(input(CELL)!.value).toBe("4");
		act(() => t.view().select([]));
		ending();
		expect([t.value(), updates]).toEqual([4, 0]);
	});
	it("that is no number is kept while it is typed, listed when the cell is gone, and there again in its cell", async () => {
		const t = await chart();
		type(CELL, "12 apples");
		await waitFor(async () => expect((await t.storedEntries()).filter((e) => e.words.includes("12 apples"))).toHaveLength(1));
		expect(listed()).toEqual([]);
		act(() => t.view().select([]));
		await pause();
		expect(listed()).toEqual([expect.stringContaining("this is not a number")]);
		expect(listed()[0]).toContain("12 apples");
		await t.visit("https://pika.test/u/bob/");
		expect(listed()).toEqual([]);
		await t.visit();
		expect(listed()).toHaveLength(1);
		act(() => {
			t.view().open(t.slideId!);
			t.view().set({ selected: [t.id], dataOpen: true });
		});
		await pause();
		expect([input(CELL)!.value, input(CELL)!.getAttribute("aria-invalid"), listed()]).toEqual(["12 apples", "true", []]);
		type(CELL, "12");
		fireEvent.blur(input(CELL)!);
		expect(t.value()).toBe(12);
		await waitFor(async () => expect((await t.storedEntries()).filter((e) => e.words.includes("12 apples"))).toEqual([]));
	});
	it("is listed when the chart was deleted elsewhere", async () => {
		const t = await chart();
		await act(() => t.session().flush());
		type(CELL, "42");
		await t.elsewhere((other) => deleteElements(deckOf(other.doc), t.slideId!, [t.id]));
		expect(listed()).toEqual([expect.stringMatching(/Series 1, A.*the chart was deleted.*42/s)]);
	});
});

const engine = { compile: async () => null, outline: async () => [], dispose() {} } as unknown as TypesetEngine;
const controllers = new WeakMap<DocumentSession, TypstController>();
const useFiles = (session: DocumentSession) => useSourceController(controllers, session, (of) => new TypstController(of, () => engine));

describe("the name of a file", () => {
	function Files({ session }: { session: DocumentSession }) {
		return <SourceSidebar session={session} shell={shell} controller={useFiles(session)} />;
	}
	const LABEL = "File name";
	async function files() {
		const t = await open(typstModule, "= One\n", Files);
		act(() => t.session().doc.transact(() => void addTypstFile(t.session().doc, "part.typ", "x"), t.session().localOrigin));
		await pause();
		const names = () => sourceFiles(t.session().doc).map(({ path }) => path);
		const rename = async (words: string, of = "part.typ") => {
			fireEvent.click(screen.getByLabelText(`Actions for ${of}`));
			fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
			await screen.findByLabelText(LABEL);
			if (words) type(LABEL, words);
		};
		return { ...t, names, rename };
	}
	it("is written when the list goes, and when the page ends", async () => {
		const t = await files();
		await t.rename("one.typ");
		act(() => t.show(false));
		expect(t.names()).toContain("one.typ");
		act(() => t.show(true));
		await pause();
		await t.rename("two.typ", "one.typ");
		ending();
		expect(t.names()).toContain("two.typ");
	});
	it("that is taken stays in its field with the reason, is listed when the field goes, and is there again", async () => {
		const t = await files();
		await t.rename("main.typ");
		fireEvent.blur(input(LABEL)!);
		expect(input(LABEL)?.value).toBe("main.typ");
		expect(document.querySelector("[data-name-refused]")?.textContent).toContain('"main.typ" already exists');
		act(() => t.show(false));
		await pause();
		expect(listed()).toEqual([expect.stringMatching(/Name of part\.typ was not saved.*already exists/)]);
		act(() => t.show(true));
		await pause();
		await t.rename("");
		expect([input(LABEL)?.value, listed()]).toEqual(["main.typ", []]);
		fireEvent.keyDown(input(LABEL)!, { key: "Escape" });
		await pause();
		expect([input(LABEL), listed(), t.names()]).toEqual([null, [], ["main.typ", "part.typ"]]);
	});
	it("is listed when the file was deleted elsewhere", async () => {
		const t = await files();
		await act(() => t.session().flush());
		await t.rename("chapter.typ");
		await t.elsewhere(({ doc }) => deleteTypstFile(doc, sourceFiles(doc).find(({ path }) => path === "part.typ")!.id));
		expect(listed()).toEqual([expect.stringMatching(/part\.typ was not saved: the file was deleted.*chapter\.typ/s)]);
	});
});

describe("the name of a page of a diagram", () => {
	const LABEL = "Name of the page";
	const Pages = ({ session }: { session: DocumentSession }) => <Strip session={session} shell={shell} />;
	async function pages() {
		const t = await open(diagramModule, undefined, Pages);
		const view = () => diagramViewOf(t.session());
		act(() => view().addPage());
		await act(() => t.session().flush());
		await pause();
		const { id } = view().page()!;
		const rename = (words: string) => {
			fireEvent.doubleClick(document.querySelector(`[data-diagram-page="${id}"] span.truncate`)!);
			type(LABEL, words);
		};
		return {
			...t,
			view,
			id,
			rename,
			name: () =>
				view()
					.get()
					.diagram!.pages.find((page) => page.id === id)?.name,
		};
	}
	it("is written when the strip goes, and when the page ends", async () => {
		const t = await pages();
		t.rename("Flow");
		act(() => t.show(false));
		expect(t.name()).toBe("Flow");
		act(() => t.show(true));
		t.rename("Flow 2");
		act(ending);
		expect(t.name()).toBe("Flow 2");
	});
	it("is listed when the page was deleted elsewhere", async () => {
		const t = await pages();
		t.rename("Flow");
		await t.elsewhere((other) => diagramViewOf(other).deletePage(t.id));
		expect(listed()).toEqual([expect.stringMatching(/the page was deleted.*Flow/s)]);
	});
});

describe.each([
	["a formula", "One $x^2$ two.\n\nEnd.\n", ".doc-inline-source", "x^2", "y^3"],
	["Markdown source", "One.\n\n<div>raw</div>\n\nEnd.\n", ".doc-block-source", "<div>raw</div>", "<div>mine</div>"],
])("the field of %s", (_name, source, holder, old, next) => {
	const Text = ({ session }: { session: DocumentSession }) => <RichView session={session} shell={shell} />;
	const field = () => document.querySelector<HTMLTextAreaElement>("textarea.doc-source-field");
	async function text() {
		const t = await open(textModule, source, Text);
		const start = () => act(() => void document.querySelector(holder)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		start();
		const write = (words: string) => fireEvent.input(field()!, { target: { value: words } });
		return { ...t, write, now: () => sourceOf(t.session().doc).toString() };
	}
	it("is written when the view goes, and when the page ends", async () => {
		for (const way of ["view", "page"]) {
			const t = await text();
			t.write(next);
			act(() => (way === "view" ? t.show(false) : void ending()));
			expect(t.now(), way).toBe(source.replace(old, next));
			await pause();
			expect(listed()).toEqual([]);
			cleanup();
		}
	});
	it("has the selected words when the page ends after the letters over them were removed", async () => {
		const t = await text();
		t.write(next);
		const [first] = next.match(/[a-z]+/)!;
		composeOver(field()!, first!, ["z", ""]);
		act(() => void ending());
		expect(t.now()).toBe(source.replace(old, next));
	});
	it("has the selected words back, and selected, after a composition without a result", async () => {
		const t = await text();
		t.write(next);
		const [first] = next.match(/[a-z]+/)!;
		composeOver(field()!, first!, ["z", ""]);
		fireEvent.compositionEnd(field()!, { data: "" });
		expect([field()!.value, field()!.value.slice(field()!.selectionStart, field()!.selectionEnd)]).toEqual([next, first]);
		fireEvent.blur(field()!);
		expect(t.now()).toBe(source.replace(old, next));
	});
	it.each(["Escape", "Backspace"])(
		"goes only to texts that were there at rest, by Undo and Redo after a composition ended with %s, and writes that",
		async (by) => {
			const t = await text();
			t.write(next);
			const [word] = next.match(/[a-z]+/)!;
			const at = next.indexOf(word!);
			const area = field()!;
			const [before, after] = [next.slice(0, at), next.slice(at + word!.length)];
			/** As in the logs of Chromium with a real input method: the text changes, then `input` tells of it. */
			const shows = (value: string, caret: number, inputType: string, isComposing = false) => {
				area.value = value;
				area.setSelectionRange(caret, caret);
				fireEvent(area, new InputEvent("input", { bubbles: true, inputType, isComposing }));
			};
			const letters = (words: string) => {
				fireEvent(area, new InputEvent("beforeinput", { bubbles: true, inputType: "insertCompositionText", isComposing: true }));
				shows(before + words + after, at + words.length, "insertCompositionText", true);
			};
			area.setSelectionRange(at, at + word!.length);
			fireEvent.keyDown(area, { key: "d", keyCode: 229 });
			fireEvent.compositionStart(area, { data: word });
			for (const words of ["d", "do", "dong"]) letters(words);
			if (by === "Backspace") for (const words of ["do", "d"]) letters(words);
			fireEvent.keyDown(area, { key: by, keyCode: 229, isComposing: true });
			letters("");
			fireEvent.compositionEnd(area, { data: "" });
			fireEvent.keyUp(area, { key: by });
			expect([area.value, area.value.slice(area.selectionStart, area.selectionEnd)]).toEqual([next, word]);
			/** The browser's own stack still has each letter and the gap; it goes there unless the page says no. */
			const wrong = [before + after, `${before}dong${after}`, `${before}do${after}`];
			const page = vi.fn();
			window.addEventListener("keydown", page);
			const go = (shiftKey: boolean, count: number) => {
				const seen: string[] = [];
				for (let i = 0; i < count; i++) {
					if (fireEvent.keyDown(area, { key: "z", ctrlKey: true, shiftKey }))
						shows(wrong[i % 3]!, at, shiftKey ? "historyRedo" : "historyUndo");
					seen.push(area.value);
				}
				return [...new Set(seen)];
			};
			expect(go(false, 3)).toEqual([old]);
			expect(go(true, 3)).toEqual([next]);
			window.removeEventListener("keydown", page);
			expect(page).not.toHaveBeenCalled();
			fireEvent.blur(area);
			expect(t.now()).toBe(source.replace(old, next));
		},
	);
	it("writes nothing after Escape or untouched, and an Escape of an input method does nothing", async () => {
		const t = await text();
		t.write(next);
		fireEvent.keyDown(field()!, { key: "Escape", isComposing: true, keyCode: 229 });
		expect(field()).not.toBeNull();
		fireEvent.keyDown(field()!, { key: "Escape" });
		act(() => t.show(false));
		expect(t.now()).toBe(source);
	});
	it("is listed when its place was deleted elsewhere", async () => {
		const t = await text();
		t.write(next);
		await t.elsewhere(({ doc }) => writeSource(doc, 0, source.indexOf("End."), ""));
		await pause(100);
		expect(t.now()).toBe("End.\n");
		expect(listed()).toEqual([expect.stringContaining(next)]);
	});
});
