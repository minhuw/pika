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
import { Notes } from "../src/documents/Notes";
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

describe("the strip beside the source", () => {
	it("moves with the lines and tells of it with a scroll event, not with a new layout", async () => {
		const { handle, layoutChanged, atLine, remote } = await canvas();
		const host = handle().notesHost!;
		expect(host.style.height).toBe(`${editorNow().getContentHeight()}px`);
		layoutChanged.mockClear();
		const scrolled = vi.fn();
		window.addEventListener("scroll", scrolled, true);
		await act(async () => editorNow().setScrollTop(300));
		window.removeEventListener("scroll", scrolled, true);
		expect(host.style.transform).toBe("translateY(-300px)");
		expect(scrolled).toHaveBeenCalled();
		expect(layoutChanged).not.toHaveBeenCalled();
		const [anchor, before] = [atLine(50), host.style.height];
		const top = topOf(handle(), anchor);
		await remote(0, "one\ntwo\n");
		expect(layoutChanged).toHaveBeenCalled();
		expect(Number.parseInt(host.style.height)).toBe(Number.parseInt(before) + 2 * LINE);
		expect(topOf(handle(), anchor) + editorNow().getScrollTop()).toBe(top + 300 + 2 * LINE);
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

it("binds again when the view changes: no strip beside the pages, and more room for two panes", async () => {
	const { bound, handle, patch } = await canvas();
	const told = () => [bound.length, handle().notesHost !== undefined, handle().notePlace !== undefined, handle().canvasMinPx];
	const split = handle();
	expect(told()).toEqual([1, true, true, 720]);
	await patch({ view: "preview" });
	expect(told()).toEqual([1, false, false, undefined]);
	await patch({ view: "source" });
	expect(told()).toEqual([1, true, true, undefined]);
	await patch({ view: "split" });
	expect(told()).toEqual([1, true, true, 720]);
	expect(handle()).not.toBe(split);
	expect(handle().notesHost).toBe(split.notesHost);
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

describe("LaTeX / source Split view margin placement in OpenDocument", () => {
	it("anchors comments and Review proposals to SourceEditor's built-in 48px line strip in Split view, using the wide 260px margin only in source or preview", async () => {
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

		// 1. In Split view on a wide 1512px window: NO outer 260px margin beside the PDF preview!
		// Comments and proposals stay anchored inside SourceEditor's built-in 48px right-edge strip.
		await waitFor(() => expect(document.querySelector("[data-source-notes] [data-thread-mark]")).not.toBeNull());
		await waitFor(() => expect(document.querySelector("[data-source-notes] [data-change-mark]")).not.toBeNull());
		expect(document.querySelector("[data-document-margin]")).toBeNull();
		const strip = document.querySelector<HTMLElement>("[data-source-notes]")!;
		expect(strip.className).not.toContain("hidden");
		expect(strip.closest("[data-split='split']")).not.toBeNull();
		// Clicking a mark in the 48px strip opens the card popover cleanly.
		fireEvent.click(document.querySelector("[data-source-notes] [data-change-mark]")!);
		await waitFor(() => expect(document.querySelector("[data-change-popover] [data-proposal]")).not.toBeNull());

		// 2. Switching to Source view uses the wide 260px outer margin column and hides SourceEditor's 48px strip.
		await act(async () => patchView?.("source"));
		await waitFor(() => expect(document.querySelector<HTMLElement>("[data-document-margin]")?.style.width).toBe("260px"));
		expect(document.querySelector("[data-document-margin] [data-document-thread]")).not.toBeNull();
		expect(document.querySelector("[data-document-margin] [data-proposal]")).not.toBeNull();
		expect(document.querySelector<HTMLElement>("[data-source-notes]")!.className).toContain("hidden");

		// 3. Switching to Preview view also uses the wide 260px outer margin column.
		await act(async () => patchView?.("preview"));
		await waitFor(() => expect(document.querySelector<HTMLElement>("[data-document-margin]")?.style.width).toBe("260px"));
		expect(document.querySelector("[data-document-margin] [data-proposal]")).not.toBeNull();

		// 4. Switching back to Split returns notes to SourceEditor's 48px strip with zero outer margin.
		await act(async () => patchView?.("split"));
		await waitFor(() => expect(document.querySelector("[data-source-notes] [data-change-mark]")).not.toBeNull());
		expect(document.querySelector("[data-document-margin]")).toBeNull();
	});
});
