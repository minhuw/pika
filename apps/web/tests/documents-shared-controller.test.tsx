import { readFileSync } from "node:fs";
import path from "node:path";
import {
	addSourceFile,
	deleteLatexFile,
	latexKeys,
	latexMain,
	latexModule,
	renameSourceFile,
	setLatexMain,
	sourceFiles,
} from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeShell } from "../src/documents/mode";
import { FilesController, type FilesControllerOptions } from "../src/documents/modes/source/controller";
import { latexLanguage } from "../src/documents/modes/source/latex-language";
import { setProblemsOpen } from "../src/documents/modes/source/problemsState";
import { SourceStatusLine } from "../src/documents/modes/source/StatusLine";
import { SourceCanvas } from "../src/documents/modes/typst/Canvas";
import type { EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import { bitmapResolution, createPageDrawer, imageKey } from "../src/documents/modes/typst/pages";
import { SourceSidebar } from "../src/documents/modes/typst/Sidebar";
import { cancelComposition, MEANWHILE, selected } from "./support/composition";

const modes = path.resolve(import.meta.dirname, "../src/documents/modes");
const PAGE = { width: 600, height: 800, hash: "p1" };
const GOOD: EngineResult = { ok: true, pages: [PAGE], diagnostics: [], milliseconds: 1 };

function fakeEngine(result: EngineResult = GOOD) {
	return {
		compile: vi.fn<TypesetEngine["compile"]>(async () => result),
		pageImage: vi.fn<TypesetEngine["pageImage"]>(async () => new Blob(["image"])),
		hit: vi.fn<TypesetEngine["hit"]>(async () => null),
		locate: vi.fn<TypesetEngine["locate"]>(async () => []),
		outline: vi.fn<TypesetEngine["outline"]>(async (name) => [{ level: 1, title: `Heading of ${name}`, start: 0, end: 1 }]),
		pdf: vi.fn<TypesetEngine["pdf"]>(async () => new Blob()),
		dispose: vi.fn(),
	};
}

/** The smallest second mode: what a LaTeX controller has to supply. */
function open(engine: TypesetEngine, options: Partial<FilesControllerOptions> = {}, source = "\\section{One}\\label{sec:one}\n") {
	const session: DocumentSession = createMemoryDocuments({
		modules: [latexModule],
		seed: [{ id: "doc", type: "latex", title: "Paper", source }],
	}).client.open("doc");
	const controller = () =>
		new FilesController(session, {
			words: {
				loading: "Loading LaTeX…",
				broken: "This LaTeX document does not compile",
				noMain: "The document has no .tex file.",
				addFiles: "Figure or file",
				accept: ".tex,.bib,.png",
				extension: ".tex",
			},
			files: {
				settingsRoot: "latex",
				mainOf: latexMain,
				remove: deleteLatexFile,
				setMain: setLatexMain,
				language: latexLanguage,
				keys: latexKeys,
				canBeMain: (name) => name.endsWith(".tex"),
				isText: (name) => /\.(tex|bib)$/.test(name),
			},
			createEngine: () => engine,
			typingPauseMs: 5,
			bitmapPages: true,
			...options,
		});
	return { session, controller };
}
async function opened(engine: TypesetEngine, options?: Partial<FilesControllerOptions>, source?: string) {
	const { session, controller } = open(engine, options, source);
	await waitFor(() => expect(sourceFiles(session.doc)).toHaveLength(1));
	return { session, controller: controller() };
}
const shellOf = (): ModeShell => ({
	readOnly: false,
	setSelection: vi.fn(),
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	showHistory: vi.fn(),
	activateThread: vi.fn(),
	activateChange: vi.fn(),
	bind: () => () => {},
	notify: vi.fn(),
	askAgent: vi.fn(),
	layoutChanged: vi.fn(),
	setPresenting: vi.fn(),
});

afterEach(cleanup);

describe("the shared source controller", () => {
	it("typesets the files with the functions and words of its mode, until nothing uses it", async () => {
		const engine = fakeEngine({ ...GOOD, ok: false, pages: [], diagnostics: [{ severity: "error", message: "raw", hints: [] }] });
		const { session, controller } = await opened(engine, {
			explain: (problem) => ({ ...problem, message: `explained ${problem.message}` }),
			inputProblems: (files) => [{ severity: "warning", message: `${files.length} files`, hints: [] }],
		});
		const release = controller.use();
		await waitFor(() => expect(controller.state.get().problems.map((problem) => problem.message)).toEqual(["explained raw", "1 files"]));
		expect(controller.state.get()).toMatchObject({ phase: "ready", current: false });
		session.doc.transact(() => addSourceFile(session.doc, "refs.bib", "@book{a, }"), session.localOrigin);
		await waitFor(() => expect(engine.compile).toHaveBeenCalledTimes(2));
		expect(engine.compile.mock.calls[1]![0]).toMatchObject({
			main: "main.tex",
			files: [{ path: "main.tex" }, { path: "refs.bib", content: { text: "@book{a, }" } }],
		});
		controller.undo.undo();
		expect(sourceFiles(session.doc)).toHaveLength(1);
		release();
		await waitFor(() => expect(engine.dispose).toHaveBeenCalled());
		expect(controller.engine).toBeUndefined();
	});
	it("opens the file that an undo or redo changed, and shows the place", async () => {
		const { session, controller } = await opened(fakeEngine());
		const release = controller.use();
		const mine = (run: () => void) => session.doc.transact(run, session.localOrigin);
		let part = "";
		mine(() => void (part = addSourceFile(session.doc, "part.tex", "Hello part")));
		controller.undo.stopCapturing();
		const textOf = (id: string) => sourceFiles(session.doc).find((file) => file.id === id)!.text!;
		const at = () => [controller.state.get().activeId, controller.state.get().target];
		const seen = () => controller.patch({ target: undefined });
		controller.open(part);
		mine(() => textOf(part).insert(5, " my"));
		controller.open("main");
		controller.undo.undo();
		expect(textOf(part).toString()).toBe("Hello part");
		expect(at()).toEqual([part, { path: "part.tex", start: 5, end: 5, focus: true }]);
		seen();
		controller.open("main");
		controller.patch({ view: "preview" });
		controller.undo.redo();
		expect(at()).toEqual([part, { path: "part.tex", start: 5, end: 8, focus: true }]);
		expect(controller.state.get().view).toBe("split");
		seen();
		// What others write moves nobody.
		controller.open("main");
		session.doc.transact(() => textOf(part).insert(0, "Theirs "), "somebody else");
		expect(at()).toEqual(["main", undefined]);
		// A deleted file that comes back.
		mine(() => deleteLatexFile(session.doc, part));
		controller.undo.undo();
		expect(at()).toEqual([part, { path: "part.tex", start: 0, end: 0, focus: true }]);
		release();
	});
	it("makes what is typed after another file was opened a step of undo of its own", async () => {
		const { session, controller } = await opened(fakeEngine());
		const release = controller.use();
		const part = addSourceFile(session.doc, "part.tex", "Hello part");
		const type = (id: string, words: string) =>
			session.doc.transact(
				() =>
					sourceFiles(session.doc)
						.find((file) => file.id === id)!
						.text!.insert(0, words),
				session.localOrigin,
			);
		const text = (id: string) =>
			sourceFiles(session.doc)
				.find((file) => file.id === id)!
				.text!.toString();
		controller.open(part);
		type(part, "Mine ");
		controller.open("main");
		type("main", "% note\n");
		controller.undo.undo();
		expect(text("main")).not.toContain("% note");
		expect(text(part)).toBe("Mine Hello part");
		expect(controller.state.get().activeId).toBe("main");
		release();
	});
	it("says so when no file can be the main one", async () => {
		const { session, controller } = await opened(fakeEngine());
		session.doc.getMap<{ set(key: string, value: string): void }>("files").get("main")!.set("path", "notes.sty");
		const release = controller.use();
		expect(controller.state.get().problems[0]!.message).toBe("The document has no .tex file.");
		release();
	});
	it("opens a file without text only when the mode can show one", async () => {
		const asset = { id: "0".repeat(64), mimeType: "image/png", size: 1 };
		for (const Asset of [undefined, () => null]) {
			const { session, controller } = await opened(fakeEngine(), Asset && { Asset });
			const release = controller.use();
			const id = addSourceFile(session.doc, "plot.png", asset);
			controller.open(id);
			addSourceFile(session.doc, "other.tex", "");
			expect(controller.state.get().activeId).toBe(Asset ? id : "main");
			release();
		}
	});
});

describe("pages that are bitmaps", () => {
	it("have a resolution in steps, never below what the screen shows", () => {
		expect([1, 1.01, 1.24, 1.25, 1.26].map((scale) => bitmapResolution(scale, 2))).toEqual([2, 2.5, 2.5, 2.5, 3]);
		expect(bitmapResolution(0.2, 1)).toBe(0.5);
		expect(imageKey("a", undefined)).toBe("a");
		expect(imageKey("a", 2)).not.toBe(imageKey("a", 2.5));
	});
	it("keep the old image until the one of the new resolution is there", async () => {
		const requests: ((image: Blob) => void)[] = [];
		const shown: (Blob | undefined)[] = [];
		const drawer = createPageDrawer({
			load: () => new Promise((resolve) => requests.push(resolve)),
			isCurrent: () => true,
			show: (image) => shown.push(image),
			fail: () => {},
		});
		const [small, large] = [new Blob(["1"]), new Blob(["2"])];
		drawer.update(imageKey("a", 1), true);
		requests[0]!(small);
		await vi.waitFor(() => expect(shown).toEqual([small]));
		drawer.update(imageKey("a", 2), true);
		expect(shown).toEqual([small]);
		requests[1]!(large);
		await vi.waitFor(() => expect(shown).toEqual([small, large]));
	});
});

describe("the shared components with another mode", () => {
	beforeEach(() => {
		// Every page is near, and the pane is 648 pixels wide.
		vi.stubGlobal(
			"IntersectionObserver",
			class {
				constructor(private readonly seen: (entries: { isIntersecting: boolean }[]) => void) {}
				observe() {
					queueMicrotask(() => this.seen([{ isIntersecting: true }]));
				}
				disconnect() {}
			},
		);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private readonly seen: (entries: { contentRect: { width: number } }[]) => void) {}
				observe() {
					queueMicrotask(() => this.seen([{ contentRect: { width: 648 } }]));
				}
				unobserve() {}
				disconnect() {}
			},
		);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
		vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:page", revokeObjectURL: () => {} }));
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("show its notice, and draw a page again when the zoom changes", async () => {
		const engine = fakeEngine();
		const { session, controller } = await opened(engine);
		const release = controller.use();
		const view = render(<SourceCanvas session={session} shell={shellOf()} controller={controller} />);
		const asked = () => engine.pageImage.mock.calls.map(([page, , resolution]) => [page, resolution]);
		await waitFor(() => expect(asked()).toEqual([[0, 1]]));
		await waitFor(() => expect(view.container.querySelector("img")).not.toBeNull());
		await act(async () => controller.patch({ zoom: 2 }));
		expect(view.container.querySelector("img")).not.toBeNull();
		await waitFor(() =>
			expect(asked()).toEqual([
				[0, 1],
				[0, 3],
			]),
		);
		// The image has the new resolution also after a compile that changed nothing.
		await act(async () => controller.typeset());
		expect(asked()).toHaveLength(2);
		view.unmount();
		release();
	});
	it("pass no resolution to an engine that makes vectors, and do not draw again for a zoom", async () => {
		const engine = fakeEngine();
		const { session, controller } = await opened(engine, { bitmapPages: false });
		const release = controller.use();
		const view = render(<SourceCanvas session={session} shell={shellOf()} controller={controller} />);
		await waitFor(() => expect(engine.pageImage).toHaveBeenCalledTimes(1));
		await act(async () => controller.patch({ zoom: 2 }));
		expect(engine.pageImage.mock.calls.map((call) => call[2])).toEqual([undefined]);
		view.unmount();
		release();
	});
	it("ask the agent in its words", async () => {
		const engine = fakeEngine({
			...GOOD,
			ok: false,
			pages: [],
			diagnostics: [{ severity: "error", message: "Undefined control sequence", hints: [], place: { path: "main.tex", start: 0, end: 3 } }],
		});
		const { session, controller } = await opened(engine);
		const release = controller.use();
		const shell = shellOf();
		const view = render(<SourceCanvas session={session} shell={shell} controller={controller} />);
		act(() => setProblemsOpen(session, true));
		fireEvent.click(await view.findByText("Fix with agent"));
		expect(shell.askAgent).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: "This LaTeX document does not compile. Fix this error:\n- main.tex:1: Undefined control sequence",
			}),
		);
		view.unmount();
		release();
	});
	it("add source files as text and refuse text that is not UTF-8", async () => {
		const { session, controller } = await opened(fakeEngine());
		const upload = vi.spyOn(session.assets, "upload").mockResolvedValue({ id: "1".repeat(64), mimeType: "image/png", size: 3 });
		const release = controller.use();
		const shell = shellOf();
		const view = render(<SourceSidebar session={session} shell={shell} controller={controller} />);
		const input = view.container.querySelector<HTMLInputElement>("input[type=file]")!;
		expect(input.accept).toBe(".tex,.bib,.png");
		const file = (name: string, bytes: Uint8Array<ArrayBuffer>, type = "") =>
			Object.assign(new File([bytes], name, { type }), { arrayBuffer: async () => bytes.buffer });
		await act(async () => {
			fireEvent.change(input, {
				target: {
					files: [
						file("refs.bib", new TextEncoder().encode("@book{ä}")),
						file("old.tex", new Uint8Array([0x63, 0xe9])),
						file("plot.png", new Uint8Array(3), "image/png"),
					],
				},
			});
		});
		await waitFor(() => expect(sourceFiles(session.doc).map((item) => item.path)).toEqual(["main.tex", "plot.png", "refs.bib"]));
		expect(sourceFiles(session.doc)[2]!.text!.toString()).toBe("@book{ä}");
		expect(upload).toHaveBeenCalledTimes(1);
		expect(shell.notify).toHaveBeenCalledWith(expect.stringMatching(/^old\.tex was not added/), "error");
		view.unmount();
		release();
	});
	it.each([
		["only opened", undefined, "theirs.tex"],
		["given a space at the end", "main.tex ", "theirs.tex"],
		["changed", "mine.tex", "mine.tex"],
	])("end the name of a file that somebody else renames meanwhile, when it was %s", async (_name, typed, after) => {
		const { session, controller } = await opened(fakeEngine());
		const release = controller.use();
		const view = render(<SourceSidebar session={session} shell={shellOf()} controller={controller} />);
		fireEvent.click(view.getByLabelText("Actions for main.tex"));
		fireEvent.click(await view.findByRole("menuitem", { name: "Rename" }));
		const field = (await view.findByLabelText("File name")) as HTMLInputElement;
		act(() => session.doc.transact(() => renameSourceFile(session.doc, "main", "theirs.tex"), "somebody else"));
		await waitFor(() => expect(controller.state.get().files[0]!.path).toBe("theirs.tex"));
		expect(field.value).toBe("main.tex");
		if (typed) fireEvent.change(field, { target: { value: typed } });
		fireEvent.blur(field);
		expect(sourceFiles(session.doc).map((file) => file.path)).toEqual([after]);
		view.unmount();
		release();
	});
	it.each(MEANWHILE)("keep the name of a file after a cancelled composition while %s", async (when) => {
		const { session, controller } = await opened(fakeEngine());
		const release = controller.use();
		const view = render(<SourceSidebar session={session} shell={shellOf()} controller={controller} />);
		fireEvent.click(view.getByLabelText("Actions for main.tex"));
		fireEvent.click(await view.findByRole("menuitem", { name: "Rename" }));
		const field = (await view.findByLabelText("File name")) as HTMLInputElement;
		await cancelComposition(field, when, () =>
			act(() => session.doc.transact(() => renameSourceFile(session.doc, "main", "theirs.tex"), "somebody else")),
		);
		expect([field.value, selected(field)]).toEqual(["main.tex", "main.tex"]);
		fireEvent.blur(field);
		const now = when === MEANWHILE[0] ? "main.tex" : "theirs.tex";
		expect(sourceFiles(session.doc).map((file) => file.path)).toEqual([now]);
		expect(view.getByLabelText(`Actions for ${now}`)).toBeTruthy();
		view.unmount();
		release();
	});
	it("name its engine while it loads", async () => {
		const { session, controller } = await opened(fakeEngine());
		const view = render(
			<SourceStatusLine
				controller={controller}
				session={session}
				compile={{
					dataset: { "data-typst-status": controller.state.get().phase },
					label: controller.mode.words.loading,
					tone: "muted",
					spinning: true,
					popover: () => null,
				}}
				showProblems={false}
			/>,
		);
		expect(view.getByRole("status").textContent).toBe("Loading LaTeX…");
	});
});

describe("the shared files", () => {
	it("load neither engine", () => {
		const seen = new Set<string>();
		const walk = (file: string) => {
			if (seen.has(file)) return;
			seen.add(file);
			for (const [, specifier] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)(?:[^"]*?\sfrom\s+)?"(\.[^"]+)"/gm)) {
				const base = path.resolve(path.dirname(file), specifier!);
				if (!base.startsWith(modes)) continue;
				const found = [base, `${base}.ts`, `${base}.tsx`].find((name) => /\.\w+$/.test(name) && ts(name));
				if (found) walk(found);
			}
		};
		const ts = (name: string) => {
			try {
				return Boolean(readFileSync(name));
			} catch {
				return false;
			}
		};
		for (const name of ["typst/Canvas.tsx", "typst/Preview.tsx", "typst/Sidebar.tsx", "source/Toolbar.tsx", "source/controller.ts"])
			walk(path.join(modes, name));
		const names = [...seen].map((file) => path.relative(modes, file));
		expect(names).toContain("source/SourceEditor.tsx");
		expect(names.filter((name) => /engine\/|controller/.test(name))).toEqual(["source/controller.ts"]);
	});
});
