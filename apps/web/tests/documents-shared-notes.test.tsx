import { addSourceFile, fileAnchor, sourceFiles, typstModule } from "@pika/docs-source";
import type { AnchorResolution, DocAnchor, DocumentSession, Thread } from "@pika/documents";
import { createStore } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentAgents } from "../src/documents/host";
import type { DocumentMode, ModeHandle, ModeShell } from "../src/documents/mode";
import type { SourceController, SourceState } from "../src/documents/modes/source/controller";
import { SourceEditor, type SourceHandle } from "../src/documents/modes/source/SourceEditor";
import { SourceCanvas } from "../src/documents/modes/typst/Canvas";
import { Notes, type NotesProps } from "../src/documents/Notes";
import { monaco } from "../src/nodes/monaco/setup";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

const LINE = 20;
const PADDING = 12;
const HEIGHT = 200;
const SOURCE = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
const lineStart = (line: number) =>
	SOURCE.split("\n")
		.slice(0, line - 1)
		.join("\n").length + (line > 1 ? 1 : 0);

beforeEach(() => {
	class Observer {
		observe() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", Observer);
	vi.stubGlobal("IntersectionObserver", Observer);
	Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const editorNow = () => monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
const layOut = () => act(async () => editorNow().layout({ width: 600, height: HEIGHT }));

/** The canvas with two files on a session that is only a document. */
async function canvas(state: Partial<SourceState> = {}) {
	const doc = new Y.Doc();
	typstModule.initialize(doc, { title: "T", source: SOURCE });
	addSourceFile(doc, "other.typ", "Elsewhere.");
	const files = sourceFiles(doc);
	const [main, other] = ["main.typ", "other.typ"].map((name) => files.find((file) => file.path === name)!);
	const store = createStore<SourceState>({
		files,
		mainId: main!.id,
		activeId: main!.id,
		view: "split",
		zoom: 1,
		phase: "ready",
		pages: [],
		problems: [],
		current: true,
		outline: [],
		...state,
	});
	const patch = (change: Partial<SourceState>) => store.set({ ...store.get(), ...change });
	const session = { doc, localOrigin: "me" } as unknown as DocumentSession;
	const undo = new Y.UndoManager(doc.getMap("files"));
	const viewInfo = createStore<import("../src/documents/modes/source/controller").SourceViewInfo>({});
	const controller = {
		session,
		mode: { words: {}, files: { language: () => "typst" } },
		state: store,
		viewInfo,
		engine: undefined,
		patch,
		patchView: (change: Partial<import("../src/documents/modes/source/controller").SourceViewInfo>) =>
			viewInfo.set({ ...viewInfo.get(), ...change }),
		undo,
	} as unknown as SourceController;
	const bound: ModeHandle[] = [];
	const layoutChanged = vi.fn();
	const anchor = fileAnchor(main!, 0, 4);
	const shell = {
		readOnly: false,
		threads: [{ id: "t", anchor, active: false }],
		changes: [],
		setSelection() {},
		notify() {},
		layoutChanged,
		activateChange() {},
		activateThread() {},
		bind: (handle: ModeHandle) => {
			bound.push(handle);
			return () => void bound.splice(bound.indexOf(handle), 1);
		},
	} as unknown as ModeShell;
	const view = render(<SourceCanvas session={session} shell={shell} controller={controller} />);
	await layOut();
	return {
		main: main!,
		other: other!,
		view,
		bound,
		layoutChanged,
		handle: () => bound.at(-1)!,
		atLine: (line: number) => fileAnchor(main!, lineStart(line), lineStart(line) + 4),
		patch: (change: Partial<SourceState>) => act(async () => patch(change)),
		remote: (at: number, text: string) => act(async () => doc.transact(() => main!.text!.insert(at, text), "remote")),
	};
}
const topOf = (handle: ModeHandle, anchor: DocAnchor) => {
	const place = handle.notePlace!(anchor);
	if (!(place instanceof DOMRect)) throw new Error(`no place: ${place}`);
	return place.top;
};

describe("the place of a comment in the source", () => {
	it("is its first line, also above and below what is visible, where rectOf has none", async () => {
		const { handle, atLine } = await canvas();
		expect(topOf(handle(), atLine(1))).toBe(PADDING);
		expect(topOf(handle(), atLine(90))).toBe(PADDING + 89 * LINE);
		expect(handle().rectOf(atLine(90))).toBeNull();
		await act(async () => editorNow().setScrollTop(1_000));
		expect(topOf(handle(), atLine(1))).toBe(PADDING - 1_000);
		expect(topOf(handle(), atLine(90))).toBe(PADDING + 89 * LINE - 1_000);
		expect(handle().rectOf(atLine(1))).toBeNull();
		expect(topOf(handle(), atLine(53))).toBe(PADDING + 52 * LINE - 1_000);
		// Several lines count by the first.
		const place = handle().notePlace!(atLine(53)) as DOMRect;
		expect(place.height).toBe(LINE);
	});

	it("is elsewhere in another file, and unknown when its text is gone", async () => {
		const { handle, main, other, patch, atLine } = await canvas();
		const there = fileAnchor(other, 0, 4);
		expect(handle().notePlace!(there)).toBe("elsewhere");
		await patch({ activeId: other.id });
		expect(handle().notePlace!(there)).toBeInstanceOf(DOMRect);
		expect(handle().notePlace!(atLine(3))).toBe("elsewhere");
		await patch({ activeId: main.id });
		expect(handle().notePlace!({ ...there, data: { ...(there.data as object), file: "none" } })).toBeNull();
	});

	it("is unknown while an input method composes, and is asked for again after it", async () => {
		const { handle, atLine, layoutChanged, view, remote, other } = await canvas();
		const field = view.container.querySelector("textarea, .native-edit-context")!;
		await act(async () => {
			editorNow().focus();
			fireEvent.compositionStart(field, { data: "" });
		});
		const anchor = atLine(5);
		expect(handle().notePlace!(anchor)).toBeNull();
		expect(handle().notePlace!(fileAnchor(other, 0, 4))).toBe("elsewhere");
		await remote(0, "new\n");
		layoutChanged.mockClear();
		await act(async () => {
			fireEvent.compositionEnd(field, { data: "" });
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
		expect(layoutChanged).toHaveBeenCalled();
		expect(topOf(handle(), anchor)).toBe(PADDING + 5 * LINE);
	});
});

describe("the source editor without a strip", () => {
	it("keeps no rail beside the lines: scrolling tells viewport watchers without a new layout", async () => {
		const { handle, layoutChanged, atLine, remote } = await canvas();
		expect(handle().notesHost).toBeUndefined();
		expect(handle().anchoredNotes).toBe(true);
		const moved = vi.fn();
		const stop = handle().watchViewport!(moved);
		layoutChanged.mockClear();
		await act(async () => editorNow().setScrollTop(300));
		expect(moved).toHaveBeenCalled();
		expect(layoutChanged).not.toHaveBeenCalled();
		// The stacking position of a note stays in the text's coordinates while scrolling.
		const anchor = atLine(50);
		const top = handle().noteOffset!(anchor);
		await act(async () => editorNow().setScrollTop(0));
		expect(handle().noteOffset!(anchor)).toBe(top);
		stop();
		// Content changes still move the lines and tell the shell.
		layoutChanged.mockClear();
		const before = handle().noteOffset!(anchor);
		await remote(0, "one\ntwo\n");
		expect(layoutChanged).toHaveBeenCalled();
		expect(handle().noteOffset!(anchor)).toBe(before! + 2 * LINE);
	});

	it("is not there for a mode that does not ask for it", async () => {
		const text = new Y.Doc().getText("t");
		text.insert(0, SOURCE);
		const ref: { current: SourceHandle | null } = { current: null };
		const onScroll = vi.fn();
		const { container } = render(
			<SourceEditor
				ref={ref}
				session={{ doc: text.doc, localOrigin: "me" } as unknown as DocumentSession}
				text={text}
				language="html"
				label="Source"
				undo={new Y.UndoManager(text)}
				readOnly={false}
				marks={[]}
				onSelect={() => {}}
				onMark={() => {}}
				onScroll={onScroll}
			/>,
		);
		await layOut();
		onScroll.mockClear();
		await act(async () => editorNow().setScrollTop(300));
		expect(onScroll).toHaveBeenCalled();
		expect(ref.current!.notesHost).toBeNull();
		expect(container.firstElementChild!.hasAttribute("data-source-editor")).toBe(true);
	});
});

it("binds again when the view changes: no strip, inline notes only while the source is shown, and more room for two panes", async () => {
	const { bound, handle, patch } = await canvas();
	const told = () => [
		bound.length,
		handle().notesHost !== undefined,
		handle().notePlace !== undefined,
		handle().anchoredNotes === true,
		handle().canvasMinPx,
	];
	const split = handle();
	expect(told()).toEqual([1, false, true, true, 720]);
	await patch({ view: "preview" });
	expect(told()).toEqual([1, false, false, false, undefined]);
	await patch({ view: "source" });
	expect(told()).toEqual([1, false, true, true, undefined]);
	await patch({ view: "split" });
	expect(told()).toEqual([1, false, true, true, 720]);
	expect(handle()).not.toBe(split);
	expect(handle().noteOffset).toBeDefined();
});

describe("Notes with comments in another file", () => {
	const setUp = async () => {
		const session = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "doc", type: "typst", title: "T", source: "one two three" }],
		}).client.open("doc");
		await waitFor(() => expect(sourceFiles(session.doc)).toHaveLength(1));
		session.doc.transact(() => addSourceFile(session.doc, "other.typ", "Elsewhere."), session.localOrigin);
		const files = sourceFiles(session.doc);
		const inFile = (name: string) => fileAnchor(files.find((file) => file.path === name)!, 0, 3);
		const [here, there] = [session.createThread(inFile("main.typ"), "Here"), session.createThread(inFile("other.typ"), "There")];
		const threads = [here, there].map((item: Thread) => ({
			item,
			place: typstModule.resolveAnchor(session.doc, item.anchor) as AnchorResolution,
		}));
		const host = document.body.appendChild(document.createElement("div"));
		const onThread = vi.fn();
		/** A view that shows the file `shown`. */
		const viewOf = (shown: string) => ({
			reveal: () => true,
			rectOf: () => null,
			focus() {},
			notesHost: host,
			notePlace: (anchor: DocAnchor) => (anchor.label.startsWith(shown) ? new DOMRect(0, 40, 100, LINE) : ("elsewhere" as const)),
		});
		const agents = {
			targets: [],
			missingAccess: () => undefined,
			activeId: "",
			select() {},
			track() {},
			ask() {},
		} as unknown as DocumentAgents;
		const notes = (shown: ReturnType<typeof viewOf>, activeThread: string | null) => (
			<Notes
				handle={shown}
				threads={threads}
				revision={0}
				session={session}
				agents={agents}
				lastAgent={undefined}
				activeThread={activeThread}
				readOnly={false}
				onThread={onThread}
				onReveal={() => {}}
				notify={() => {}}
			/>
		);
		const marks = () => [...host.querySelectorAll<HTMLElement>("[data-thread-mark]")].map((mark) => mark.dataset.threadMark);
		return { here, there, session, agents, main: viewOf("main.typ"), other: viewOf("other.typ"), notes, marks, onThread, host };
	};
	const popover = () => document.querySelector("[data-thread-popover]");

	it("draws no mark and opens no popover for them, and does not keep one active", async () => {
		const { here, there, main, other, notes, marks, onThread, host } = await setUp();
		const { rerender } = render(notes(main, null));
		expect(marks()).toEqual([here.id]);
		expect(host.querySelector<HTMLElement>("[data-note]")!.style.top).toBe(`${40 + LINE / 2 - 12}px`);
		rerender(notes(main, here.id));
		await waitFor(() => expect(popover()?.textContent).toContain("Here"));
		// Another file is shown while the comment is open.
		rerender(notes(other, here.id));
		expect(marks()).toEqual([there.id]);
		expect(onThread).toHaveBeenLastCalledWith(null);
		await waitFor(() => expect(popover()).toBeNull());
	});

	it("shows a change only on its own file in the strip, but on every file in the shared column", async () => {
		const { main, other, session, agents, there, host } = await setUp();
		const anchor = there.anchor;
		const change = {
			id: "edit",
			author: { kind: "agent" as const, agent: { sessionId: "atlas", name: "Atlas" } },
			turnId: "first",
			createdAt: 1,
			summary: "Changed the appendix",
			anchors: [anchor],
			status: "pending" as const,
			revertible: true,
		};
		const show = (handle: typeof main, flow = false) => (
			<Notes
				handle={handle}
				threads={[]}
				changes={[{ change, id: change.id, anchor, inline: false, awaitingLayout: false, order: 1 }]}
				revision={0}
				session={session}
				agents={agents}
				lastAgent={undefined}
				activeThread={null}
				readOnly={false}
				wide={flow}
				flow={flow}
				onThread={() => {}}
				onReveal={() => {}}
				notify={() => {}}
			/>
		);
		const { rerender } = render(show(main));
		expect(host.querySelector("[data-change-mark]")).toBeNull();
		rerender(show(other));
		expect(host.querySelector("[data-change-mark]")?.getAttribute("data-change-mark")).toBe(change.id);
		rerender(show(main, true));
		expect(host.querySelector("[data-document-change]")?.textContent).toContain(change.summary);
	});

	it("never treats a pure-deletion edit in Monaco flow mode as inline-visible, preserving the Deleted: label", async () => {
		const { main, session, agents, here, host } = await setUp();
		const anchor = here.anchor;
		const change = {
			id: "del-edit",
			author: { kind: "agent" as const, agent: { sessionId: "atlas", name: "Atlas" } },
			turnId: "first",
			createdAt: 1,
			summary: "Edited main.typ, line 1",
			anchors: [anchor],
			edits: [{ kind: "deleted" as const, label: "main.typ, line 1", before: { text: "removed line" } }],
			status: "pending" as const,
			revertible: true,
		};
		const inViewportHandle = { ...main, rectOf: () => new DOMRect(0, 40, 200, LINE) };
		render(
			<Notes
				handle={inViewportHandle}
				threads={[]}
				changes={[{ change, id: change.id, anchor, inline: false, awaitingLayout: false, order: 1 }]}
				revision={0}
				session={session}
				agents={agents}
				lastAgent={undefined}
				activeThread={null}
				readOnly={false}
				wide
				flow
				onThread={() => {}}
				onReveal={() => {}}
				notify={() => {}}
			/>,
		);
		const card = host.querySelector<HTMLElement>("[data-document-change='del-edit']")!;
		expect(card).not.toBeNull();
		// Subtitle is deduplicated when summary already embeds "main.typ, line 1".
		expect(card.querySelector("[data-change-place]")).toBeNull();
		// Deleted text still shows "Deleted:" before <del> even though rectOf is in view.
		expect(card.querySelector("[data-change-edit='deleted']")!.textContent).toContain("Deleted: removed line");
		expect(card.querySelector("del")!.textContent).toBe("removed line");
	});
});

describe("LaTeX / source notes in OpenDocument", () => {
	it("draws source marks inline with no rail in Split and Source views, and keeps the wide margin for Preview", async () => {
		vi.stubGlobal("innerWidth", 1_512);
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			if (this.closest("[data-source-notes]")) return 48;
			return 1_200;
		});
		const splitSource = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
		const backend = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "src-split", type: "typst", title: "Paper", source: splitSource }],
		});
		const seedSession = backend.client.open("src-split");
		await waitFor(() => expect(seedSession.connection.get().state).toBe("live"));
		const mainFile = sourceFiles(seedSession.doc)[0]!;
		seedSession.createThread(fileAnchor(mainFile, 0, 6), "Check line 1");
		await seedSession.review!.setMode("review");
		backend
			.agent({ sessionId: "s-atlas", name: "Atlas" })
			.edit("src-split", [{ op: "replace", address: "main.typ", expected: "line 25", content: "twenty-fifth line" }]);
		await seedSession.flush();
		seedSession.close();

		let patchView: ((view: SourceState["view"]) => void) | undefined;
		const sourceMode: DocumentMode = {
			module: typstModule,
			Canvas: ({ session, shell }) => {
				const files = sourceFiles(session.doc);
				const main = files[0]!;
				const [store] = useState(() =>
					createStore<SourceState>({
						files,
						mainId: main.id,
						activeId: main.id,
						view: "split",
						zoom: 1,
						phase: "ready",
						pages: [],
						problems: [],
						current: true,
						outline: [],
					}),
				);
				const [undo] = useState(() => new Y.UndoManager(session.doc.getMap("files")));
				const patch = (change: Partial<SourceState>) => store.set({ ...store.get(), ...change });
				const viewInfo = createStore<import("../src/documents/modes/source/controller").SourceViewInfo>({});
				patchView = (view) => patch({ view });
				const [controller] = useState(
					() =>
						({
							session,
							mode: { words: {}, files: { language: () => "typst" } },
							state: store,
							viewInfo,
							engine: undefined,
							patch,
							patchView: (change: Partial<import("../src/documents/modes/source/controller").SourceViewInfo>) =>
								viewInfo.set({ ...viewInfo.get(), ...change }),
							undo,
						}) as unknown as SourceController,
				);
				return <SourceCanvas session={session} shell={shell} controller={controller} />;
			},
		};
		function Harness() {
			const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
			return (
				<WorkspaceShellProvider store={store}>
					<DocumentsWorkspace
						client={backend.client}
						loaders={{ typst: async () => ({ default: sourceMode }) }}
						darwinDesktop={false}
						column={{ open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} }}
						activityRail={null}
						documentId="src-split"
						onOpenDocument={() => {}}
						keysRef={{ current: {} }}
						agents={{ targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} }}
					/>
				</WorkspaceShellProvider>
			);
		}

		renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);

		// 1. Split view: inline marks, no 48px strip, no outer 260px margin, no popover until clicked.
		await waitFor(() => {
			const decorations = monaco.editor.getEditors().at(-1)!.getModel()!.getAllDecorations();
			expect(decorations.some((d) => d.options.inlineClassName?.includes("doc-mark-thread"))).toBe(true);
			expect(decorations.some((d) => d.options.inlineClassName?.includes("doc-mark-change"))).toBe(true);
		});
		expect(document.querySelector("[data-source-notes]")).toBeNull();
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-note-popover]")).toBeNull();

		// 2. Source view keeps the same inline-only presentation.
		await act(async () => patchView?.("source"));
		await waitFor(() => expect(document.querySelector("[data-split='source']")).not.toBeNull());
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-notes]")).toBeNull();

		// 3. Preview view has no source lines, so it keeps the wide 260px outer margin column with cards.
		await act(async () => patchView?.("preview"));
		await waitFor(() => expect(document.querySelector<HTMLElement>("[data-document-margin]")?.style.width).toBe("260px"));
		expect(document.querySelector("[data-document-margin] [data-document-thread]")).not.toBeNull();
		expect(document.querySelector("[data-document-margin] [data-proposal]")).not.toBeNull();

		// 4. Switching back to Split returns to inline marks with zero margin.
		await act(async () => patchView?.("split"));
		await waitFor(() => expect(document.querySelector("[data-split='split']")).not.toBeNull());
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		expect(document.querySelector("[data-source-notes]")).toBeNull();
	});
});

describe("Rich Text stacked cards keep hover selection", () => {
	it("brings a hovered stacked card forward and keeps it there without snapping back to the selected one", async () => {
		const session = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "doc", type: "typst", title: "T", source: "first line\nsecond line" }],
		}).client.open("doc");
		const host = document.body.appendChild(document.createElement("div"));
		const words = document.body.appendChild(document.createElement("div"));
		try {
			await waitFor(() => expect(session.connection.get().state).toBe("live"));
			const main = sourceFiles(session.doc)[0]!;
			const a = session.createThread(fileAnchor(main, 0, 5), "Thread A");
			const b = session.createThread(fileAnchor(main, 11, 17), "Thread B");
			await session.flush();
			const threads = [a, b].map((item) => ({ item, place: typstModule.resolveAnchor(session.doc, item.anchor) }));
			const markA = words.appendChild(document.createElement("span"));
			markA.dataset.docThread = a.id;
			markA.textContent = "first line";
			const markB = words.appendChild(document.createElement("span"));
			markB.dataset.docThread = b.id;
			markB.textContent = "second line";
			const agents = {
				targets: [],
				missingAccess: () => undefined,
				activeId: undefined,
				select() {},
				track() {},
				ask() {},
			} as unknown as DocumentAgents;
			const handle = {
				notesHost: host,
				wordsHost: words,
				notePlace: (anchor: DocAnchor) => new DOMRect(0, anchor === a.anchor ? 40 : 60, 100, 20),
				rectOf: () => null,
				reveal: () => true,
				focus() {},
			} as unknown as NotesProps["handle"];
			render(
				<Notes
					handle={handle}
					threads={threads}
					wide
					revision={0}
					session={session}
					agents={agents}
					lastAgent={undefined}
					activeThread={a.id}
					readOnly={false}
					onThread={() => {}}
					onReveal={() => {}}
					notify={() => {}}
				/>,
			);
			expect(document.querySelector("[data-note-card]")?.getAttribute("data-note-card")).toBe(`thread:${a.id}`);
			await act(async () => {
				fireEvent.pointerMove(markB, { buttons: 0 });
				await new Promise((resolve) => setTimeout(resolve, 160));
			});
			await waitFor(() => expect(document.querySelector("[data-note-card]")?.getAttribute("data-note-card")).toBe(`thread:${b.id}`));
			expect(document.body.textContent).toContain("Thread B");
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 60));
			});
			expect(document.querySelector("[data-note-card]")?.getAttribute("data-note-card")).toBe(`thread:${b.id}`);
		} finally {
			session.close();
			host.remove();
			words.remove();
		}
	});
});
