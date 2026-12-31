// @vitest-environment jsdom
/** Anchored Comment and Agent-Change/Proposal popovers in the LaTeX & Typst source editors: inline marks, no rail, click to open. */
import { addSourceFile, fileAnchor, latexModule, sourceFiles, typstModule } from "@pika/docs-source";
import type { DocumentSession, DocumentTypeModule } from "@pika/documents";
import { createStore } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, configure, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { draftsOfSession } from "../src/documents/drafts";
import type { DocumentMode } from "../src/documents/mode";
import type { SourceController, SourceState, SourceViewInfo } from "../src/documents/modes/source/controller";
import type { SourceLanguage } from "../src/documents/modes/source/SourceEditor";
import { SourceCanvas } from "../src/documents/modes/typst/Canvas";
import { monaco } from "../src/nodes/monaco/setup";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

// The first document also loads Monaco.
configure({ asyncUtilTimeout: 10_000 });

let editorHeight = 520;
/** The column of the source, which the popover stays in. */
const isEditorBox = (el: Element) => el.firstElementChild?.hasAttribute("data-source-editor") === true;

beforeEach(() => {
	class Observer {
		observe() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", Observer);
	vi.stubGlobal("IntersectionObserver", Observer);
	Element.prototype.scrollIntoView = () => {};
	editorHeight = 520;
	const original = HTMLElement.prototype.getBoundingClientRect;
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		if (this.hasAttribute("data-source-editor") || isEditorBox(this)) return new DOMRect(0, 0, 760, editorHeight);
		return original.call(this);
	});
	// The room for a popover is measured by these.
	vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
		return this === document.documentElement ? 1280 : isEditorBox(this) ? 760 : 0;
	});
	vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
		return this === document.documentElement ? 800 : isEditorBox(this) ? editorHeight : 0;
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	delete (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;
});

const editorNow = () => monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;

/** A minimal source controller for the memory document: no engine, files read from the doc. */
function controllerFor(
	session: DocumentSession,
	module: DocumentTypeModule,
	language: SourceLanguage,
	activePath?: string,
): SourceController {
	const files = sourceFiles(session.doc);
	const main = module.type === "latex" ? (files.find((file) => /main|icml/.test(file.path)) ?? files[0]!) : files[0]!;
	const active = (activePath && files.find((file) => file.path === activePath)) || main;
	const store = createStore<SourceState>({
		files,
		mainId: main.id,
		activeId: active.id,
		view: "split",
		zoom: 1,
		phase: "ready",
		pages: [],
		problems: [],
		current: true,
		outline: [],
	} as unknown as SourceState);
	const patch = (change: Partial<SourceState>) => store.set({ ...store.get(), ...change });
	const viewInfo = createStore<SourceViewInfo>({});
	const controller = {
		session,
		mode: {
			words: { loading: "", broken: "", noMain: "", addFiles: "", accept: "", extension: language === "latex" ? ".tex" : ".typ" },
			files: { language: () => language },
		},
		state: store,
		viewInfo,
		engine: undefined,
		patch,
		patchView: (change: Partial<SourceViewInfo>) => viewInfo.set({ ...viewInfo.get(), ...change }),
		undo: new Y.UndoManager(session.doc.getMap("files")),
		open(id: string) {
			patch({ activeId: id });
		},
		show(place: { path: string; start: number; end: number; focus?: boolean }) {
			const file = store.get().files.find((item) => item.path === place.path);
			if (!file) return;
			patch({ activeId: file.id, target: place });
		},
		rememberSelection() {},
		async typeset() {},
		async readOutline() {},
	} as unknown as SourceController;
	return controller;
}

function modeFor(
	module: DocumentTypeModule,
	language: SourceLanguage,
	activePath?: string,
	capture?: (controller: SourceController) => void,
	captureSession?: (session: DocumentSession) => void,
): DocumentMode {
	return {
		module: module as DocumentMode["module"],
		Canvas: ({ session, shell }) => {
			const [controller] = useState(() => {
				const made = controllerFor(session, module, language, activePath);
				capture?.(made);
				captureSession?.(session);
				return made;
			});
			return <SourceCanvas session={session} shell={shell} controller={controller} />;
		},
	};
}

function mountDocument(backend: ReturnType<typeof createMemoryDocuments>, documentId: string, mode: DocumentMode) {
	const key = mode.module.type;
	function Harness() {
		const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
		return (
			<WorkspaceShellProvider store={store}>
				<DocumentsWorkspace
					client={backend.client}
					loaders={{ [key]: async () => ({ default: mode }) }}
					darwinDesktop={false}
					column={{ open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} }}
					activityRail={null}
					documentId={documentId}
					onOpenDocument={() => {}}
					keysRef={{ current: {} }}
					agents={{ targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} }}
				/>
			</WorkspaceShellProvider>
		);
	}
	renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
}

const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30));
	});

const layOut = async () => {
	await act(async () => {
		editorNow().layout({ width: 760, height: editorHeight });
		await new Promise((resolve) => setTimeout(resolve, 30));
	});
};

/** Monaco's mouse target factory needs a caret hit test, which jsdom does not have. */
async function clickMark(className: "doc-mark-change" | "doc-mark-thread", index = 0) {
	const editor = editorNow();
	const model = editor.getModel()!;
	const decoration = model
		.getAllDecorations()
		.filter((item) => item.options.inlineClassName?.includes(className) && item.range.startLineNumber === item.range.endLineNumber)[index];
	if (!decoration) throw new Error(`no .${className} mark in the editor model`);
	const span =
		[...document.querySelectorAll<HTMLElement>(`[data-source-editor] .${className}`)].find(
			(el) => el.textContent && el.textContent.length > 0,
		) ?? document.querySelector<HTMLElement>("[data-source-editor] .view-line");
	if (!span) throw new Error(`no .${className} mark in the editor DOM`);
	const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null };
	doc.caretRangeFromPoint = () => {
		const range = document.createRange();
		const target = span.classList.contains(className)
			? span
			: (document.querySelector<HTMLElement>(`[data-source-editor] .${className}`) ?? span);
		const text = target.firstChild;
		if (text?.nodeType === Node.TEXT_NODE) range.setStart(text, 0);
		else range.setStart(target, 0);
		range.collapse(true);
		return range;
	};
	const position = editor.getScrolledVisiblePosition(decoration.range.getStartPosition());
	if (!position) throw new Error(`mark .${className} is not laid out`);
	await act(async () => {
		span.dispatchEvent(
			new MouseEvent("mouseup", {
				bubbles: true,
				button: 0,
				clientX: position.left + 2,
				clientY: position.top + position.height / 2,
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

const marksOf = (className: "doc-mark-change" | "doc-mark-thread") =>
	editorNow()
		.getModel()!
		.getAllDecorations()
		.filter((item) => item.options.inlineClassName?.includes(className));

async function seedTypst() {
	const source = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const backend = createMemoryDocuments({
		modules: [typstModule],
		seed: [{ id: "doc", type: "typst", title: "Paper", source }],
	});
	const seedSession = backend.client.open("doc");
	await waitFor(() => expect(seedSession.connection.get().state).toBe("live"));
	const main = sourceFiles(seedSession.doc)[0]!;
	const text = main.text!.toString();
	const at = text.indexOf("line 11");
	seedSession.createThread(fileAnchor(main, at, at + "line 11".length), "Check this line.");
	await seedSession.review!.setMode("review");
	backend
		.agent({ sessionId: "s-atlas", name: "Atlas" })
		.edit("doc", [{ op: "replace", address: "main.typ", expected: "line 10\n", content: "tenth line\n" }]);
	await seedSession.flush();
	seedSession.close();
	return { backend };
}

const LATEX_MAIN = "\\documentclass{article}\n\\begin{document}\n\\input{sections/method}\n\\input{sections/results}\n\\end{document}\n";
const LATEX_METHOD =
	"\\section{Incremental Sweep}\nWe maintain a per-node intent log.\nThe pass is idempotent: a torn intent is retried on the next tick.\n\\label{sec:method}\n";
const LATEX_RESULTS = "\\section{Results}\nSteady-state storage stays bounded.\n\\label{sec:results}\n";

async function seedLatex() {
	const backend = createMemoryDocuments({
		modules: [latexModule],
		seed: [{ id: "doc", type: "latex", title: "Paper", source: LATEX_MAIN }],
	});
	const authority = backend.authority("doc");
	authority.doc.transact(() => {
		addSourceFile(authority.doc, "sections/method.tex", LATEX_METHOD, "sec-method");
		addSourceFile(authority.doc, "sections/results.tex", LATEX_RESULTS, "sec-results");
	});
	const seedSession = backend.client.open("doc");
	await waitFor(() => expect(seedSession.connection.get().state).toBe("live"));
	const files = sourceFiles(seedSession.doc);
	const method = files.find((file) => file.path === "sections/method.tex")!;
	const text = method.text!.toString();
	const at = text.indexOf("per-node intent log");
	seedSession.createThread(fileAnchor(method, at, at + "per-node intent log".length), "Name the log explicitly.");
	await seedSession.review!.setMode("review");
	backend.agent({ sessionId: "s-atlas", name: "Atlas" }).edit("doc", [
		{
			op: "replace",
			address: "sections/method.tex",
			expected: "retried on the next tick.",
			content: "retried on the next tick, and verified by checksum.",
		},
	]);
	await seedSession.flush();
	seedSession.close();
	const results = files.find((file) => file.path === "sections/results.tex")!;
	return { backend, methodId: method.id, resultsId: results.id };
}

/** A thread on line 2 and a proposal on line 8: one stack, though a low editor shows only the first. */
async function seedStacked() {
	const source = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const backend = createMemoryDocuments({
		modules: [typstModule],
		seed: [{ id: "doc", type: "typst", title: "Paper", source }],
	});
	const seedSession = backend.client.open("doc");
	await waitFor(() => expect(seedSession.connection.get().state).toBe("live"));
	const main = sourceFiles(seedSession.doc)[0]!;
	const at = main.text!.toString().indexOf("line 2\n");
	seedSession.createThread(fileAnchor(main, at, at + "line 2".length), "Near the top.");
	await seedSession.review!.setMode("review");
	backend
		.agent({ sessionId: "s-atlas", name: "Atlas" })
		.edit("doc", [{ op: "replace", address: "main.typ", expected: "line 8\n", content: "eighth line\n" }]);
	await seedSession.flush();
	seedSession.close();
	return backend;
}

/** One comment below the first screen, one whose words are gone, and one that is resolved. */
async function seedList() {
	const source = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
	const backend = createMemoryDocuments({
		modules: [typstModule],
		seed: [{ id: "doc", type: "typst", title: "Paper", source }],
	});
	const seedSession = backend.client.open("doc");
	await waitFor(() => expect(seedSession.connection.get().state).toBe("live"));
	const main = sourceFiles(seedSession.doc)[0]!;
	const comment = (words: string, text: string) => {
		const at = main.text!.toString().indexOf(`${words}\n`);
		return seedSession.createThread(fileAnchor(main, at, at + words.length), text);
	};
	comment("line 50", "Far below.");
	const detached = comment("line 25", "About removed words.");
	const resolved = comment("line 15", "Settled before.");
	await seedSession.flush();
	backend
		.agent({ sessionId: "s-atlas", name: "Atlas" })
		.edit("doc", [{ op: "replace", address: "main.typ", expected: "line 25\n", content: "" }]);
	seedSession.resolve(resolved.id);
	await seedSession.flush();
	expect(typstModule.resolveAnchor(seedSession.doc, detached.anchor).state).toBe("detached");
	seedSession.close();
	return backend;
}

const q = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const commentsButton = () => q("[data-document-panel-toggle='comments']")!;
const inList = (text: string) =>
	[...document.querySelectorAll<HTMLElement>("[data-document-comments-list] [data-document-thread]")].find((el) =>
		el.textContent?.includes(text),
	)!;

/** Where the popover was put. jsdom gives it no size, so this is its anchored corner. */
function popoverPlace() {
	const { style } = q("[data-source-note-popover]")!.parentElement!;
	const moved = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(style.transform);
	return moved ? { x: Number(moved[1]), y: Number(moved[2]) } : { x: Number.parseFloat(style.left), y: Number.parseFloat(style.top) };
}

/** The popover stands right below the line, which is inside the editor. */
async function expectBelowLine(lineNumber: number) {
	const line = editorNow().getScrolledVisiblePosition({ lineNumber, column: 1 })!;
	expect(line.top).toBeGreaterThanOrEqual(0);
	expect(line.top + line.height).toBeLessThanOrEqual(editorHeight);
	await waitFor(() => {
		const { x, y } = popoverPlace();
		expect(x).toBeGreaterThanOrEqual(line.left - 1);
		expect(y).toBeGreaterThanOrEqual(line.top + line.height);
		expect(y).toBeLessThanOrEqual(line.top + line.height + 8);
	});
}

describe("anchored source notes", () => {
	it("highlights changes and comments inline, opens the same proposal card on click, and switches stacks", async () => {
		const { backend } = await seedTypst();
		let controller: SourceController | undefined;
		mountDocument(
			backend,
			"doc",
			modeFor(typstModule, "typst", undefined, (made) => {
				controller = made;
			}),
		);
		await waitFor(() => {
			expect(marksOf("doc-mark-change").length).toBeGreaterThan(0);
			expect(marksOf("doc-mark-thread").length).toBeGreaterThan(0);
		});
		expect(document.querySelector("[data-source-notes]")).toBeNull();
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-note-popover]")).toBeNull();
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());
		const card = document.querySelector("[data-change-popover]")!;
		expect(card.querySelector("[data-stack-count]")?.textContent).toContain("1/2");
		expect(card.querySelector("[data-proposal-action='accept']")).not.toBeNull();
		expect(card.querySelector("[data-proposal-action='reject']")).not.toBeNull();
		expect(card.querySelector("[data-ask-proposal]")).not.toBeNull();
		fireEvent.click(card.querySelector("[aria-label='Next card']")!);
		await waitFor(() => expect(document.querySelector("[data-thread-popover] [data-document-thread]")).not.toBeNull());
		expect(document.querySelector("[data-thread-popover]")?.textContent).toContain("Check this line.");
		fireEvent.click(document.querySelector("[data-thread-popover] [aria-label='Previous card']")!);
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());

		// Escape dismisses the popover cleanly.
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		await settle();

		// Clicking outside (on the editor's own background) dismisses it too.
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());
		fireEvent.pointerDown(document.querySelector("[data-source-editor]")!);
		fireEvent.click(document.querySelector("[data-source-editor]")!);
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		await settle();

		// Code view keeps the same inline marks and anchored popover, with no margin rail.
		act(() => controller!.patch({ view: "source" }));
		await waitFor(() => expect(document.querySelector("[data-split='source']")).not.toBeNull());
		await settle();
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-notes]")).toBeNull();
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());
	});

	it("accepts and rejects proposals through the real handlers and closes cleanly", async () => {
		const { backend } = await seedTypst();
		mountDocument(backend, "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-change").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal-action='accept']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-change-popover] [data-proposal-action='accept']")!);
		await waitFor(() => expect(editorNow().getModel()!.getValue()).toContain("tenth line"));
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		await waitFor(() => expect(marksOf("doc-mark-change")).toHaveLength(0));

		// A new proposal appears, is rejected through the real handler, and closes.
		act(() => {
			backend
				.agent({ sessionId: "s-atlas", name: "Atlas" })
				.edit("doc", [{ op: "replace", address: "main.typ", expected: "line 5\n", content: "fifth line\n" }]);
		});
		await waitFor(() => expect(marksOf("doc-mark-change").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal-action='reject']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-change-popover] [data-proposal-action='reject']")!);
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		await waitFor(() => expect(marksOf("doc-mark-change")).toHaveLength(0));
		expect(editorNow().getModel()!.getValue()).toContain("line 5\n");
		expect(editorNow().getModel()!.getValue()).not.toContain("fifth line");
	});

	it("opens a comment thread card on click, posts a reply and resolves the comment", async () => {
		const { backend } = await seedTypst();
		mountDocument(backend, "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-thread").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-thread").length).toBeGreaterThan(0));
		await clickMark("doc-mark-thread");
		await waitFor(() => expect(document.querySelector("[data-thread-popover] [data-document-thread]")).not.toBeNull());
		const card = document.querySelector("[data-thread-popover]")!;
		expect(card.textContent).toContain("line 11");
		expect(card.textContent).toContain("Check this line.");
		const field = card.querySelector<HTMLTextAreaElement>("textarea[placeholder='Reply…']")!;
		expect(field).not.toBeNull();
		fireEvent.change(field, { target: { value: "Agreed, tightening." } });
		fireEvent.click(card.querySelector("[data-comment-field] button[type='submit']")!);
		await waitFor(() => expect(document.querySelector("[data-thread-popover]")?.textContent).toContain("Agreed, tightening."));
		expect(document.querySelectorAll("[data-thread-popover] [data-thread-message]").length).toBe(2);
		fireEvent.click(document.querySelector("[data-thread-popover] [data-resolve-thread]")!);
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		await waitFor(() => expect(marksOf("doc-mark-thread")).toHaveLength(0));
	});

	it("dismisses the popover cleanly when switching files in a multi-file LaTeX folder", async () => {
		const { backend, methodId, resultsId } = await seedLatex();
		let controller: SourceController | undefined;
		mountDocument(
			backend,
			"doc",
			modeFor(latexModule, "latex", "sections/method.tex", (made) => {
				controller = made;
			}),
		);
		await waitFor(() => expect(marksOf("doc-mark-change").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		expect(editorNow().getModel()!.getValue()).toContain("Incremental Sweep");
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());

		// Switching to another file closes the popover and clears the active note.
		act(() => controller!.open(resultsId));
		await waitFor(() => expect(editorNow().getModel()!.getValue()).toContain("Results"));
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-notes]")).toBeNull();
		await layOut();
		expect(document.querySelectorAll("[data-source-editor] .doc-mark-change")).toHaveLength(0);

		// Switching back does not resurrect the popover.
		act(() => controller!.open(methodId));
		await waitFor(() => expect(editorNow().getModel()!.getValue()).toContain("Incremental Sweep"));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		expect(document.querySelector("[data-source-note-popover]")).toBeNull();
	});

	it("dismisses the anchored popover cleanly when its highlighted place scrolls out of view", async () => {
		const { backend } = await seedTypst();
		mountDocument(backend, "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-change").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-change").length).toBeGreaterThan(0));
		await clickMark("doc-mark-change");
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());
		await act(async () => {
			editorNow().setScrollTop(2_000);
			await new Promise((resolve) => setTimeout(resolve, 60));
		});
		await waitFor(() => expect(document.querySelector("[data-source-note-popover]")).toBeNull());
	});

	it("reveals the words of a card reached with the arrows and stands below them", async () => {
		editorHeight = 120;
		mountDocument(await seedStacked(), "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-thread").length).toBeGreaterThan(0));
		await layOut();
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-thread").length).toBeGreaterThan(0));
		await clickMark("doc-mark-thread");
		await waitFor(() => expect(q("[data-thread-popover] [data-document-thread]")).not.toBeNull());
		expect(editorNow().getScrollTop()).toBe(0);
		await expectBelowLine(2);
		fireEvent.click(q("[data-thread-popover] [aria-label='Next card']")!);
		await waitFor(() => expect(q("[data-change-popover] [data-proposal]")).not.toBeNull());
		expect(editorNow().getScrollTop()).toBeGreaterThan(0);
		await settle();
		await expectBelowLine(8);
	});

	it("shows no card before its words are measured, and keeps it selected until they are", async () => {
		editorHeight = 0;
		mountDocument(await seedStacked(), "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-change").length).toBeGreaterThan(0));
		fireEvent.click(q("[data-next-change]")!);
		await settle();
		await settle();
		expect(q("[data-source-note-popover]")).toBeNull();
		editorHeight = 520;
		await layOut();
		await waitFor(() => expect(q("[data-change-popover] [data-proposal]")).not.toBeNull());
		await expectBelowLine(8);
	});

	it("reaches a text that was not posted with the arrows, and leaves it again", async () => {
		let session: DocumentSession | undefined;
		const capture = (made: DocumentSession) => {
			session = made;
		};
		mountDocument(await seedStacked(), "doc", modeFor(typstModule, "typst", undefined, undefined, capture));
		await waitFor(() => expect(marksOf("doc-mark-thread").length).toBeGreaterThan(0));
		await layOut();
		const main = sourceFiles(session!.doc)[0]!;
		const at = main.text!.toString().indexOf("line 4\n");
		act(() =>
			draftsOfSession(session!)
				.field({ kind: "new", anchor: fileAnchor(main, at, at + 6) })
				.write("Half a thought"),
		);
		await waitFor(() => expect(document.querySelectorAll("[data-source-editor] .doc-mark-thread").length).toBeGreaterThan(0));
		await clickMark("doc-mark-thread");
		await waitFor(() => expect(q("[data-source-note-popover] [data-stack-count]")?.textContent).toContain("1/3"));
		fireEvent.click(q("[data-source-note-popover] [aria-label='Next card']")!);
		await waitFor(() =>
			expect(q<HTMLTextAreaElement>("[data-source-note-popover] [data-document-draft] textarea")?.value).toBe("Half a thought"),
		);
		await settle();
		expect(q("[data-source-note-popover] [data-document-draft]")).not.toBeNull();
		fireEvent.click(q("[data-source-note-popover] [aria-label='Next card']")!);
		await waitFor(() => expect(q("[data-change-popover] [data-proposal]")).not.toBeNull());
	});

	it("lists drafts, detached and resolved comments from the Comments button, and hides them by default", async () => {
		let session: DocumentSession | undefined;
		const capture = (made: DocumentSession) => {
			session = made;
		};
		mountDocument(await seedList(), "doc", modeFor(typstModule, "typst", undefined, undefined, capture));
		await waitFor(() => expect(marksOf("doc-mark-thread")).toHaveLength(1));
		await layOut();
		const main = sourceFiles(session!.doc)[0]!;
		const at = main.text!.toString().indexOf("line 30\n");
		act(() =>
			draftsOfSession(session!)
				.field({ kind: "new", anchor: fileAnchor(main, at, at + 7) })
				.write("Half a thought"),
		);
		for (const selector of ["margin", "comments-list", "draft", "thread"]) expect(q(`[data-document-${selector}]`)).toBeNull();

		fireEvent.click(commentsButton());
		await waitFor(() => expect(inList("Far below.")).toBeTruthy());
		expect(commentsButton().getAttribute("aria-pressed")).toBe("true");

		// A text that was not posted goes on here, and is posted from here.
		const draft = q<HTMLTextAreaElement>("[data-document-comments-list] [data-document-draft='new'] textarea")!;
		expect(draft.value).toBe("Half a thought");
		fireEvent.change(draft, { target: { value: "A whole thought" } });
		fireEvent.click(q("[data-document-draft='new'] button[type='submit']")!);
		await waitFor(() => expect(inList("A whole thought")).toBeTruthy());
		expect(q("[data-document-draft='new']")).toBeNull();

		// A comment whose words are gone takes an answer though no agent wrote last, and is resolved.
		expect(inList("About removed words.").getAttribute("data-detached")).toBe("true");
		fireEvent.click(inList("About removed words."));
		await waitFor(() => expect(inList("About removed words.").querySelector("textarea")).not.toBeNull());
		const reply = inList("About removed words.").querySelector("textarea")!;
		fireEvent.pointerDown(reply);
		fireEvent.mouseDown(reply);
		fireEvent.click(reply);
		await settle();
		expect(inList("About removed words.").querySelector("textarea")).toBe(reply);
		fireEvent.change(reply, { target: { value: "Still true." } });
		fireEvent.click(inList("About removed words.").querySelector("[data-comment-field] button[type='submit']")!);
		await waitFor(() => expect(inList("Still true.")).toBeTruthy());
		fireEvent.click(inList("About removed words.").querySelector("[data-resolve-thread]")!);
		await waitFor(() => expect(inList("About removed words.").querySelector("[data-reopen-thread]")).not.toBeNull());

		fireEvent.click(inList("Settled before.").querySelector("[data-reopen-thread]")!);
		await waitFor(() => expect(inList("Settled before.").querySelector("[data-resolve-thread]")).not.toBeNull());

		// With a real press, both buttons close the list as well as open it.
		const press = (el: HTMLElement) => {
			fireEvent.pointerDown(el);
			fireEvent.mouseDown(el);
			fireEvent.click(el);
		};
		for (const button of [commentsButton(), q("[data-unsent-comments]")!]) {
			if (!q("[data-document-comments-list]")) press(button);
			await waitFor(() => expect(q("[data-document-comments-list]")).not.toBeNull());
			await settle();
			press(button);
			await waitFor(() => expect(q("[data-document-comments-list]")).toBeNull());
			await settle();
			expect(q("[data-document-comments-list]")).toBeNull();
			expect(q("[data-source-note-popover]")).toBeNull();
		}
	});

	it("goes from the list to a comment out of view and opens it at its words", async () => {
		mountDocument(await seedList(), "doc", modeFor(typstModule, "typst"));
		await waitFor(() => expect(marksOf("doc-mark-thread")).toHaveLength(1));
		await layOut();
		fireEvent.click(commentsButton());
		await waitFor(() => expect(inList("Far below.")).toBeTruthy());
		fireEvent.click(inList("Far below.").querySelector("[data-reveal-thread]")!);
		await waitFor(() => expect(q("[data-thread-popover]")?.textContent).toContain("Far below."));
		await waitFor(() => expect(q("[data-document-comments-list]")).toBeNull());
		// The line above it was removed.
		await expectBelowLine(49);
	});

	it("goes from the list to a comment in another file and opens it there", async () => {
		const { backend } = await seedLatex();
		mountDocument(backend, "doc", modeFor(latexModule, "latex", "sections/results.tex"));
		await waitFor(() => expect(editorNow().getModel()!.getValue()).toContain("Results"));
		await layOut();
		fireEvent.click(commentsButton());
		await waitFor(() => expect(inList("Name the log explicitly.")).toBeTruthy());
		fireEvent.click(inList("Name the log explicitly.").querySelector("[data-reveal-thread]")!);
		await waitFor(() => expect(editorNow().getModel()!.getValue()).toContain("Incremental Sweep"));
		await layOut();
		await waitFor(() => expect(q("[data-thread-popover]")?.textContent).toContain("Name the log explicitly."));
		await expectBelowLine(2);
	});
});
