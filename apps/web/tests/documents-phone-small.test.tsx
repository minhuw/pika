import { diagramModule } from "@pika/docs-diagram";
import { slidesModule } from "@pika/docs-slides";
import { latexModule, typstModule } from "@pika/docs-source";
import { textModule } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { compile as compileTailwind } from "tailwindcss";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentAgents, DocumentKeys } from "../src/documents/host";
import type { DocumentMode, ModeShell } from "../src/documents/mode";
import diagramMode from "../src/documents/modes/diagram";
import slidesMode from "../src/documents/modes/slides";
import { Problems } from "../src/documents/modes/source/Problems";
import textMode from "../src/documents/modes/text";
import { SourceCanvas } from "../src/documents/modes/typst/Canvas";
import { TypstController } from "../src/documents/modes/typst/controller";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import type { ModeLoaders } from "../src/documents/registry";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";
import { renderWithApi } from "./support/render";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);

function widthMatcher(getWidth: () => number) {
	return (query: string) => {
		const max = /max-width:\s*(\d+)px/.exec(query);
		if (max) return getWidth() <= Number(max[1]);
		const min = /min-width:\s*(\d+)px/.exec(query);
		if (min) return getWidth() >= Number(min[1]);
		return false;
	};
}

const agents: DocumentAgents = {
	targets: [],
	missingAccess: () => undefined,
	activeId: undefined,
	select: () => {},
	track: () => {},
	ask: () => {},
};
const noopFetch: typeof fetch = async () => new Response("{}", { status: 200 });

const loaders: ModeLoaders = {
	text: async () => ({ default: textMode }),
	slides: async () => ({ default: slidesMode }),
	diagram: async () => ({ default: diagramMode }),
};

function Harness({
	start,
	backend,
	modeLoaders = loaders,
}: {
	start: string;
	backend: ReturnType<typeof createMemoryDocuments>;
	modeLoaders?: ModeLoaders;
}) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	return (
		<WorkspaceShellProvider store={store}>
			<HarnessInner start={start} backend={backend} modeLoaders={modeLoaders} />
		</WorkspaceShellProvider>
	);
}

function HarnessInner({
	start,
	backend,
	modeLoaders,
}: {
	start: string;
	backend: ReturnType<typeof createMemoryDocuments>;
	modeLoaders: ModeLoaders;
}) {
	const [docId, setDocId] = useState<string | undefined>(start);
	const keysRef = useRef<DocumentKeys>({});
	const column = useSidebarColumn();
	return (
		<DocumentsWorkspace
			client={backend.client}
			loaders={modeLoaders}
			darwinDesktop={false}
			activityRail={<ActivityRail domain="documents" onSelectDomain={() => {}} showDocuments socket="open" online={0} nodes={0} />}
			column={column}
			{...(docId ? { documentId: docId } : {})}
			onOpenDocument={setDocId}
			keysRef={keysRef}
			agents={agents}
		/>
	);
}

function stubShell(): ModeShell {
	return {
		readOnly: false,
		threads: [],
		changes: [],
		pending: [],
		activeChange: null,
		bind: () => () => {},
		setSelection: () => {},
		activateThread: () => {},
		activateChange: () => {},
		layoutChanged: () => {},
		setPresenting: () => {},
		showHistory: () => {},
		notify: () => () => {},
		askAgent: () => {},
	};
}

let width = 390;
let restoreMedia: () => void;

beforeEach(() => {
	localStorage.clear();
	width = 390;
	restoreMedia = installMatchMedia(widthMatcher(() => width));
	if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
	cleanup();
	restoreMedia();
});

describe("Phone small fixes (< 640 px)", () => {
	it("1. shows Offline words (not hidden and not only a colour) in the bar of an open document on phone", async () => {
		const backend = createMemoryDocuments({
			modules: [textModule],
			seed: [{ id: "doc-offline", type: "text", title: "Field Notes" }],
		});
		renderWithApi(<Harness start="doc-offline" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-document-title]")).not.toBeNull());

		// Live + saved stays sr-only on phone so the bar keeps its room
		const liveStatus = q("[data-document-connection='live']");
		expect(liveStatus).not.toBeNull();
		expect(liveStatus!.className).toContain("sr-only");

		// Cut connection -> "Offline" words appear visibly in the bar
		act(() => {
			backend.setOnline(false);
		});
		const offline = await waitFor(() => {
			const el = q("[data-document-connection='offline'], [data-document-connection='reconnecting']");
			if (!el) throw new Error("missing offline status");
			return el;
		});
		expect(offline.textContent?.trim()).toMatch(/^(Offline|Reconnecting…)$/);
		expect(offline.className).not.toContain("sr-only");
	});

	it("2. shows why LaTeX/Typst preview failed on phone and jumps to the line in Source (not Split)", async () => {
		const doc = new Y.Doc();
		typstModule.initialize(doc, { title: "Paper", source: "= Intro\n#broken()" });
		const engine = {
			compile: async () => ({
				ok: false,
				pages: [],
				diagnostics: [
					{ severity: "error" as const, message: "unknown variable: broken", hints: [], place: { path: "main.typ", start: 9, end: 15 } },
				],
				milliseconds: 5,
			}),
			outline: async () => [],
			dispose() {},
		} as unknown as TypesetEngine;
		const session = { id: "typ-err", doc, localOrigin: {} } as unknown as DocumentSession;
		const controller = new TypstController(session, () => engine);
		const shownPlaces: { path: string; start: number; end: number; focus?: boolean }[] = [];
		const origShow = controller.show.bind(controller);
		controller.show = (place) => {
			shownPlaces.push(place);
			origShow(place);
		};
		const stop = controller.use();

		try {
			render(<SourceCanvas session={session} shell={stubShell()} controller={controller} />);
			expect(controller.state.get().view).toBe("preview");

			// Problems stay closed while typing; the empty preview offers Show errors.
			expect(q("[data-problems]")).toBeNull();
			const showErrors = await waitFor(() => {
				const button = q<HTMLButtonElement>("[data-split='preview'] [data-show-errors]");
				if (!button) throw new Error("show errors missing in preview pane");
				return button;
			});
			fireEvent.click(showErrors);

			// Wait for compile problem to surface inside the visible preview pane (not the hidden source pane)
			const previewPane = await waitFor(() => {
				const split = q("[data-split='preview']");
				const preview = split?.lastElementChild;
				if (!preview?.querySelector("[data-problems]")) throw new Error("problems missing in preview pane");
				return preview;
			});
			const btn = previewPane.querySelector<HTMLButtonElement>("[data-problems] button")!;
			expect(btn.textContent).toContain("unknown variable: broken");
			expect(btn.textContent).toContain("main.typ:2");

			// Tapping the error jumps directly to Source view on phone (never Split) with the error target
			fireEvent.click(btn);
			expect(controller.state.get().view).toBe("source");
			expect(shownPlaces).toEqual([{ path: "main.typ", start: 9, end: 15, focus: true }]);

			// Engine failure (e.g. missing compiler) also explains why in Preview view
			act(() => {
				controller.patch({ view: "preview", phase: "failed", failure: "No LaTeX compiler is installed on dev-agent.", problems: [] });
			});
			const failureEl = await waitFor(() => {
				const el = q("[data-split='preview']")?.lastElementChild?.querySelector("[data-problem-failure]");
				if (!el) throw new Error("failure missing in preview pane");
				return el;
			});
			expect(failureEl.textContent).toContain("No LaTeX compiler is installed on dev-agent.");
		} finally {
			stop();
		}
	});

	it("3. puts Undo and Redo in More for slides and diagrams on phone (and leaves desktop More unchanged)", async () => {
		const backend = createMemoryDocuments({
			modules: [slidesModule, diagramModule],
			seed: [
				{ id: "deck", type: "slides", title: "Deck" },
				{ id: "diag", type: "diagram", title: "Flow" },
			],
		});

		// Slides on phone: add a slide via strip, then undo and redo from More
		renderWithApi(<Harness start="deck" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-slide-stage]")).not.toBeNull());
		expect(q("[data-strip-place]")?.textContent?.trim()).toBe("1/1");
		fireEvent.click(q("[data-toggle-strip]")!);
		const addSlideBtn = await waitFor(() => {
			const el = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Add slide"));
			if (!el) throw new Error("no Add slide button");
			return el;
		});
		fireEvent.click(addSlideBtn);
		await waitFor(() => expect(q("[data-strip-place]")?.textContent?.trim()).toBe("2/2"));
		fireEvent.click(q("[data-toggle-strip]")!);

		fireEvent.click(q("[data-document-menu]")!);
		const undoSlide = await waitFor(() => {
			const el = q<HTMLElement>("[data-slides-undo]");
			if (!el) throw new Error("no slides undo in More");
			return el;
		});
		expect(q("[data-slides-redo]")).not.toBeNull();
		fireEvent.click(undoSlide);
		await waitFor(() => expect(q("[data-strip-place]")?.textContent?.trim()).toBe("1/1"));

		fireEvent.click(q("[data-document-menu]")!);
		const redoSlide = await waitFor(() => {
			const el = q<HTMLElement>("[data-slides-redo]");
			if (!el) throw new Error("no slides redo in More");
			return el;
		});
		fireEvent.click(redoSlide);
		await waitFor(() => expect(q("[data-strip-place]")?.textContent?.trim()).toBe("2/2"));
		cleanup();

		// Diagram on phone: add a page via strip, then undo and redo from More
		renderWithApi(<Harness start="diag" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-diagram-canvas]")).not.toBeNull());
		expect(q("[data-strip-place]")?.textContent?.trim()).toBe("1/1");
		fireEvent.click(q("[data-toggle-strip]")!);
		const addPageBtn = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-add-page]");
			if (!el) throw new Error("no Add page button");
			return el;
		});
		fireEvent.click(addPageBtn);
		await waitFor(() => expect(q("[data-strip-place]")?.textContent?.trim()).toBe("2/2"));
		fireEvent.click(q("[data-toggle-strip]")!);

		fireEvent.click(q("[data-document-menu]")!);
		const undoDiag = await waitFor(() => {
			const el = q<HTMLElement>("[data-diagram-undo]");
			if (!el) throw new Error("no diagram undo in More");
			return el;
		});
		expect(q("[data-diagram-redo]")).not.toBeNull();
		fireEvent.click(undoDiag);
		await waitFor(() => expect(q("[data-strip-place]")?.textContent?.trim()).toBe("1/1"));
		cleanup();

		// Desktop More does NOT get phone-only Undo/Redo items
		width = 1440;
		renderWithApi(<Harness start="diag" backend={backend} />, noopFetch);
		await waitFor(() => expect(q("[data-diagram-canvas]")).not.toBeNull());
		fireEvent.click(q("[data-document-menu]")!);
		await waitFor(() => expect(q("[role='menu']")).not.toBeNull());
		expect(q("[data-diagram-undo]")).toBeNull();
		expect(q("[data-diagram-redo]")).toBeNull();
	});

	it("4. places the phone Slides/Pages strip button in its own bar above the canvas so it cannot cover FormatBar", async () => {
		const backend = createMemoryDocuments({
			modules: [slidesModule, diagramModule],
			seed: [
				{ id: "deck", type: "slides", title: "Deck" },
				{ id: "diag", type: "diagram", title: "Flow" },
			],
		});
		renderWithApi(<Harness start="deck" backend={backend} />, noopFetch);
		const strip = await waitFor(() => {
			const el = q<HTMLElement>("[data-strip='hidden']");
			if (!el) throw new Error("no hidden strip");
			return el;
		});
		expect(strip.className).not.toContain("absolute");
		expect(strip.className).toContain("shrink-0");
		const area = q<HTMLElement>("[data-document-canvas-area]")!;
		expect(area.parentElement!.className).toContain("max-sm:flex-col");
	});

	it("5. empty diagram speaks only of what is there on phone, and keeps desktop wording at a desk", async () => {
		const backend = createMemoryDocuments({
			modules: [diagramModule],
			seed: [{ id: "diag", type: "diagram", title: "Empty Flow" }],
		});
		renderWithApi(<Harness start="diag" backend={backend} />, noopFetch);
		const phoneEmpty = await waitFor(() => {
			const el = q("[data-diagram-empty]");
			if (!el) throw new Error("missing empty diagram message");
			return el;
		});
		expect(phoneEmpty.textContent).not.toMatch(/toolbar|double-click/i);
		expect(phoneEmpty.textContent?.trim()).toBe("This diagram is empty.");
		cleanup();

		width = 1440;
		renderWithApi(<Harness start="diag" backend={backend} />, noopFetch);
		const deskEmpty = await waitFor(() => {
			const el = q("[data-diagram-empty]");
			if (!el) throw new Error("missing desktop empty diagram message");
			return el;
		});
		expect(deskEmpty.textContent?.trim()).toBe("Add a shape from the toolbar, or double-click to write.");
	});

	it("6. does not call locate or show 'nothing has compiled yet' when Typst has errors and no compiled pages", async () => {
		const doc = new Y.Doc();
		typstModule.initialize(doc, { title: "Trail pass", source: "= Route\n\n#let time = 9\n\nMeet at #tme.\n" });
		const locate = vi.fn().mockRejectedValue(new Error("nothing has compiled yet"));
		const engine = {
			compile: async () => ({
				ok: false,
				pages: [],
				diagnostics: [
					{ severity: "error" as const, message: "unknown variable: tme", hints: [], place: { path: "main.typ", start: 32, end: 36 } },
				],
				milliseconds: 5,
			}),
			locate,
			outline: async () => [],
			dispose() {},
		} as unknown as TypesetEngine;
		const session = { id: "typ-no-pages", doc, localOrigin: {} } as unknown as DocumentSession;
		const controller = new TypstController(session, () => engine);
		const notify = vi.fn();
		const stop = controller.use();

		try {
			render(<SourceCanvas session={session} shell={{ ...stubShell(), notify }} controller={controller} />);
			const showErrors = await waitFor(() => {
				const found = q<HTMLButtonElement>("[data-split='preview'] [data-show-errors]");
				if (!found) throw new Error("waiting for Show errors");
				return found;
			});
			fireEvent.click(showErrors);
			const btn = await waitFor(() => {
				const found = q<HTMLButtonElement>("[data-split='preview'] [data-problems] button");
				if (!found) throw new Error("waiting for problem button");
				return found;
			});
			fireEvent.click(btn);
			// Wait past FOLLOW_MS (150ms) so caret follow would have called locate() if unguarded.
			await act(() => new Promise((resolve) => setTimeout(resolve, 250)));
			expect(locate).not.toHaveBeenCalled();
			expect(notify).not.toHaveBeenCalled();
		} finally {
			stop();
		}
	});

	it.each([
		["typst", 390, typstModule],
		["latex", 390, latexModule],
		["typst", 1180, typstModule],
		["latex", 1180, latexModule],
	] as const)(
		"7. moves document notices to the top via CSS when Problems or failure is present in %s at %d px",
		async (docType, viewportWidth, docModule) => {
			width = viewportWidth;
			let triggerNotice: ((message: string, tone: "info" | "error") => void) | undefined;
			let modeState: "problems" | "failure" | "none" = "problems";
			const stubMode: DocumentMode = {
				module: docModule,
				Canvas: ({ shell }) => {
					triggerNotice = shell.notify;
					return (
						<div className="flex min-h-0 flex-1 flex-col">
							<div className="min-h-0 flex-1" />
							{modeState !== "none" && (
								<Problems
									problems={
										modeState === "problems"
											? [{ severity: "error", message: "unknown variable: tme", hints: [], place: { path: "main", start: 0, end: 3 } }]
											: []
									}
									failure={modeState === "failure" ? "The compiler could not start." : undefined}
									lineOf={() => "main:5"}
									onShow={() => {}}
									onFix={() => {}}
									onRetry={() => {}}
								/>
							)}
						</div>
					);
				},
			};
			const backend = createMemoryDocuments({
				modules: [docModule],
				seed: [{ id: "doc-err", type: docType, title: "Trail pass" }],
			});
			const customLoaders: ModeLoaders = { [docType]: async () => ({ default: stubMode }) };
			const tw = await compileTailwind("@theme { --spacing: 0.25rem; } @tailwind utilities;");
			const styleEl = document.createElement("style");
			document.head.appendChild(styleEl);

			try {
				const applyClasses = (el: HTMLElement) => {
					const area = q<HTMLElement>("[data-document-canvas-area]")!;
					const tokens = [...new Set([...area.className.split(/\s+/), ...el.className.split(/\s+/)].filter(Boolean))];
					styleEl.textContent = tw.build(tokens);
				};

				// With [data-problems], the CSS rule moves the notice to the top (bottom: auto), with no inline style.
				renderWithApi(<Harness start="doc-err" backend={backend} modeLoaders={customLoaders} />, noopFetch);
				await waitFor(() => expect(q("[data-problems]")).not.toBeNull());
				act(() => triggerNotice?.("The export failed: no PDF yet", "error"));
				const noticeEl = await waitFor(() => {
					const found = q<HTMLElement>("[data-document-notice='error']");
					if (!found) throw new Error("waiting for notice");
					return found;
				});
				applyClasses(noticeEl);
				expect(noticeEl.style.bottom).toBe("");
				expect(getComputedStyle(noticeEl).bottom).toBe("auto");
				expect(getComputedStyle(noticeEl).top).not.toBe("auto");

				// Same with [data-problem-failure].
				cleanup();
				modeState = "failure";
				renderWithApi(<Harness start="doc-err" backend={backend} modeLoaders={customLoaders} />, noopFetch);
				await waitFor(() => expect(q("[data-problem-failure]")).not.toBeNull());
				act(() => triggerNotice?.("The export failed: no PDF yet", "error"));
				const failureNotice = await waitFor(() => {
					const found = q<HTMLElement>("[data-document-notice='error']");
					if (!found) throw new Error("waiting for failure notice");
					return found;
				});
				applyClasses(failureNotice);
				expect(failureNotice.style.bottom).toBe("");
				expect(getComputedStyle(failureNotice).bottom).toBe("auto");
				expect(getComputedStyle(failureNotice).top).not.toBe("auto");

				// At 1512 px with no problems bar, notice stays at the bottom (top: auto).
				cleanup();
				width = 1512;
				modeState = "none";
				renderWithApi(<Harness start="doc-err" backend={backend} modeLoaders={customLoaders} />, noopFetch);
				await waitFor(() => expect(q("[data-document-canvas]")).not.toBeNull());
				act(() => triggerNotice?.("Saved.", "info"));
				const cleanNotice = await waitFor(() => {
					const found = q<HTMLElement>("[data-document-notice='info']");
					if (!found) throw new Error("waiting for clean notice");
					return found;
				});
				applyClasses(cleanNotice);
				expect(cleanNotice.style.bottom).toBe("");
				expect(getComputedStyle(cleanNotice).top).toBe("auto");
				expect(getComputedStyle(cleanNotice).bottom).not.toBe("auto");
			} finally {
				styleEl.remove();
			}
		},
	);
});
