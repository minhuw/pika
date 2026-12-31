// @vitest-environment jsdom
/** Verifies that preview status bars ("Updating…", offline, waiting choice) never shift the typeset page vertically in LaTeX or Typst, for cloud documents and folders. */
import { createHash } from "node:crypto";
import { latexModule, sourceFiles, typstModule } from "@pika/docs-source";
import { createStore, type DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import type { LatexCompileResult } from "@pika/protocol";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderSession } from "../src/documents/files/folder";
import type { DocumentMachines } from "../src/documents/host";
import type { ModeShell } from "../src/documents/mode";
import type { EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";

vi.mock("../src/documents/modes/source/SourceEditor", () => ({
	SourceEditor: () => <div data-source-editor="" />,
}));

vi.mock("../src/documents/modes/latex/engine/pdf", () => ({
	createPdfReader: () => ({
		async open(bytes: Uint8Array) {
			const text = new TextDecoder().decode(bytes);
			return {
				pages: [{ width: 612, height: 792, hash: text }],
				draw: async () => new Blob([text]),
				link: async () => null,
				close: () => {},
			};
		},
		dispose: () => {},
	}),
}));

let nextTypstCompile: ((resolve: (result: EngineResult | null) => void) => void) | undefined;

vi.mock("../src/documents/modes/typst/engine/typst", () => ({
	startTypstWorker: () => ({}),
	createTypstEngine: (): TypesetEngine => ({
		compile: () =>
			new Promise<EngineResult | null>((resolve) => {
				if (nextTypstCompile) {
					const handler = nextTypstCompile;
					nextTypstCompile = undefined;
					handler(resolve);
					return;
				}
				resolve({ ok: true, pages: [{ width: 612, height: 792, hash: "typst-v1" }], diagnostics: [], milliseconds: 2 });
			}),
		pageImage: async () => new Blob(["svg"]),
		hit: async () => null,
		locate: async () => [],
		outline: async () => [],
		pdf: async () => new Blob(["pdf"]),
		dispose: () => {},
	}),
}));

import latexMode from "../src/documents/modes/latex/index";
import typstMode from "../src/documents/modes/typst/index";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

function hasToken(el: Element | null, token: string): boolean {
	return el?.className.split(/\s+/).includes(token) ?? false;
}

/**
 * Computes the in-flow vertical offset (px) contributed by any sibling elements above `[data-typst-preview]`
 * inside the preview column of `<Split />`, plus the page wrapper's top padding.
 * An in-flow `min-h-7` status bar adds 28 px and shifts the page down when it mounts and back up when it unmounts;
 * an `absolute` overlay contributes 0 px.
 */
function measurePageTop(): { previewOffsetPx: number; inFlowAbovePreview: Element[]; pageTopPx: number } {
	const split = document.querySelector<HTMLElement>("[data-split]");
	expect(split).toBeTruthy();
	const previewPane = split!.lastElementChild as HTMLElement;
	const preview = previewPane.querySelector<HTMLElement>("[data-typst-preview]");
	expect(preview).toBeTruthy();
	const page = preview!.querySelector<HTMLElement>('[data-typst-page="1"]');
	expect(page).toBeTruthy();

	const inFlowAbovePreview: Element[] = [];
	let previewOffsetPx = 0;
	let node: HTMLElement | null = preview;
	while (node && node !== previewPane) {
		let sibling = node.previousElementSibling;
		while (sibling) {
			if (!hasToken(sibling, "absolute") && !hasToken(sibling, "fixed")) {
				inFlowAbovePreview.push(sibling);
				previewOffsetPx += hasToken(sibling, "min-h-7") || hasToken(sibling, "h-7") ? 28 : 24;
			}
			sibling = sibling.previousElementSibling;
		}
		node = node.parentElement;
	}
	const stack = page!.parentElement!;
	const topPadPx = hasToken(stack, "pt-8") ? 32 : hasToken(stack, "py-6") || hasToken(stack, "pt-6") ? 24 : 0;
	return { previewOffsetPx, inFlowAbovePreview, pageTopPx: previewOffsetPx + topPadPx };
}

function makeShell(machines?: DocumentMachines): ModeShell {
	return {
		readOnly: false,
		changes: [],
		pending: [],
		threads: [],
		activeChange: null,
		...(machines && { machines }),
		bind: () => () => {},
		setSelection: () => {},
		layoutChanged: () => {},
		notify: () => {},
		activateChange: () => {},
		activateThread: () => {},
		showHistory: () => {},
		setPresenting: () => {},
		askAgent: () => {},
	};
}

function makeLatexMachine() {
	const outputs = new Map<string, Uint8Array>();
	const blobs = new Map<string, Uint8Array>();
	const pending: ((result: LatexCompileResult) => void)[] = [];
	let holdNext = false;
	let nextOutcome: (() => LatexCompileResult | Promise<LatexCompileResult>) | undefined;
	const finish = (text: string): LatexCompileResult => {
		const bytes = utf8(text);
		const hash = sha(bytes);
		outputs.set(hash, bytes);
		return { state: "done", ok: true, milliseconds: 5, log: "", diagnostics: [], pdf: { hash, size: bytes.length } };
	};
	const transport = {
		machine: { id: "m1", name: "Mac Studio" },
		request: async (type: string, params: Record<string, unknown>) => {
			if (type === "latex.status") return { state: "ready", engine: "Tectonic test" };
			if (type === "latex.put") {
				blobs.set(params.hash as string, Buffer.from(params.data as string, "base64url"));
				return { received: params.size };
			}
			if (type === "latex.read") {
				const bytes = outputs.get(params.hash as string) ?? new Uint8Array();
				return { data: Buffer.from(bytes).toString("base64url"), eof: true };
			}
			if (type === "latex.compile") {
				const files = params.files as { hash: string }[];
				const missing = files.map((f) => f.hash).filter((h) => !blobs.has(h));
				if (missing.length > 0) return { state: "missing", hashes: missing };
			}
			if (nextOutcome) {
				const run = nextOutcome;
				nextOutcome = undefined;
				return await run();
			}
			if (holdNext) {
				holdNext = false;
				return await new Promise<LatexCompileResult>((resolve) => pending.push(resolve));
			}
			return finish("page-v1");
		},
		onProgress: () => () => {},
	};
	const machines: DocumentMachines = {
		list: [{ id: "m1", name: "Mac Studio", canCompileLatex: true, canCompileLatexFolder: true }],
		connect: () => transport as never,
	};
	return {
		machines,
		offlineMachines: { list: [], connect: () => undefined } as DocumentMachines,
		holdNext: () => {
			holdNext = true;
		},
		setNextOutcome: (fn: () => LatexCompileResult | Promise<LatexCompileResult>) => {
			nextOutcome = fn;
		},
		hasPending: () => pending.length > 0,
		releaseNext: (text: string) => pending.shift()?.(finish(text)),
	};
}

function asFolder(session: DocumentSession, modeType: "latex" | "typst") {
	const waitingPaths = createStore<readonly string[]>([]);
	const diskVersion = createStore(0);
	const folder = Object.assign(session, {
		kind: "folder" as const,
		root: "/repo/paper",
		modeType,
		branch: createStore<string | null | undefined>("main"),
		openedFileId: undefined,
		openedRelPath: modeType === "latex" ? "main.tex" : "main.typ",
		entryByPath: () => undefined,
		activeTab: createStore(undefined),
		attentionTabs: createStore([]),
		setActiveFileId() {},
		undo: { stopCapturing() {} },
		compile: {
			compileId: `folder-${modeType}`,
			root: "/repo/paper",
			dirty: createStore(false),
			diskVersion,
			waitingPaths,
			diskOverride: () => undefined,
			overlays: () => ({ overlays: [], warnings: [] }),
			hasUnsavedOverlays: () => false,
			folderWarnings: () => [],
		},
	}) as unknown as FolderSession;
	return { folder, waitingPaths };
}

let docSeq = 0;

beforeEach(() => {
	nextTypstCompile = undefined;
	globalThis.ResizeObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof ResizeObserver;
	globalThis.IntersectionObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof IntersectionObserver;
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: vi.fn().mockImplementation(() => ({
			matches: false,
			addEventListener: () => {},
			removeEventListener: () => {},
		})),
	});
});

afterEach(() => {
	cleanup();
});

describe("the preview keeps room for the bars above page 1", () => {
	it("reserves their real height, and corrects the scroll position when it changes", async () => {
		const observed = new Map<Element, () => void>();
		vi.stubGlobal(
			"ResizeObserver",
			class {
				readonly #changed: ResizeObserverCallback;
				constructor(changed: ResizeObserverCallback) {
					this.#changed = changed;
				}
				observe(target: Element) {
					observed.set(target, () =>
						this.#changed([{ target, contentRect: { width: 600 } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver),
					);
				}
				unobserve() {}
				disconnect() {}
			},
		);
		const raw = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "typst-bars", type: "typst", title: "Paper", source: "= Intro" }],
		}).client.open("typst-bars");
		await waitFor(() => expect(raw.doc.getMap("files").size).toBe(1));
		const Canvas = typstMode.Canvas;
		const { folder, waitingPaths } = asFolder(raw, "typst");
		render(<Canvas session={folder} shell={makeShell()} />);
		await waitFor(() => expect(document.querySelector('[data-typst-page="1"]')).toBeTruthy());

		act(() => waitingPaths.set(["parts/sec.typ"]));

		const pane = document.querySelector<HTMLElement>("[data-typst-preview]")!;
		const stack = document.querySelector<HTMLElement>('[data-typst-page="1"]')!.parentElement!;
		const overlay = document.querySelector<HTMLElement>("[data-preview-overlay]")!;
		let paneHeight = 700;
		Object.defineProperty(pane, "clientHeight", { get: () => paneHeight });
		const bars = (height: number) => {
			Object.defineProperty(overlay, "offsetHeight", { configurable: true, value: height });
			act(() => observed.get(overlay)?.());
		};
		const top = () => Number.parseFloat(stack.style.paddingTop || "32");

		// A bar of one line has room already.
		bars(29);
		expect([top(), pane.scrollTop]).toEqual([32, 0]);
		// At the very top the page makes way, so that no line is covered.
		bars(89);
		expect([top(), pane.scrollTop]).toEqual([89, 0]);
		bars(0);
		expect([top(), pane.scrollTop]).toEqual([32, 0]);
		// Further down, the page stays where it is.
		pane.scrollTop = 500;
		bars(89);
		expect([top(), pane.scrollTop]).toEqual([89, 557]);
		bars(117);
		expect([top(), pane.scrollTop]).toEqual([117, 585]);
		// Hidden, nothing is measured; shown again without a bar, the page is in its place.
		paneHeight = 0;
		bars(0);
		expect([top(), pane.scrollTop]).toEqual([117, 585]);
		paneHeight = 700;
		bars(0);
		expect([top(), pane.scrollTop]).toEqual([32, 500]);
		raw.close();
		vi.unstubAllGlobals();
	});
});

describe("preview page position stays fixed while status lines change", () => {
	it.each([
		["LaTeX folder", true],
		["LaTeX cloud document", false],
	])(
		"%s keeps page 1 at the exact same vertical position through idle, Updating…, waiting choice, and offline",
		async (_label, isFolder) => {
			const id = `latex-pos-${++docSeq}`;
			const raw = createMemoryDocuments({
				modules: [latexModule],
				seed: [{ id, type: "latex", title: "Paper", source: "\\documentclass{article}\\begin{document}One\\end{document}" }],
			}).client.open(id);
			await waitFor(() => expect(raw.doc.getMap("files").size).toBe(1));
			const wrapped = isFolder ? asFolder(raw, "latex") : undefined;
			const session = wrapped ? wrapped.folder : raw;
			const machine = makeLatexMachine();
			const Canvas = latexMode.Canvas;
			const StatusLine = latexMode.StatusLine!;

			const { rerender } = render(
				<div className="flex min-h-0 flex-1 flex-col">
					<Canvas session={session} shell={makeShell(machine.machines)} />
					<StatusLine session={session} shell={makeShell(machine.machines)} />
				</div>,
			);
			await waitFor(() => expect(document.querySelector('[data-typst-page="1"]')).toBeTruthy());
			if (isFolder) await waitFor(() => expect(document.querySelector("[data-latex-machine]")).toBeNull());
			else await waitFor(() => expect(document.querySelector("[data-latex-machine]")).toBeTruthy());
			await waitFor(() => expect(document.querySelector('[data-latex-status="idle"] [role="status"]')?.textContent).toBe("Up to date"));

			const atIdle = measurePageTop();
			expect(atIdle.inFlowAbovePreview).toEqual([]);
			expect(atIdle.previewOffsetPx).toBe(0);
			expect(atIdle.pageTopPx).toBeGreaterThanOrEqual(28);

			// Edit text to trigger "Updating…" while a compilation runs.
			machine.holdNext();
			const text = sourceFiles(session.doc)[0]!.text!;
			act(() => {
				session.doc.transact(() => text.insert(text.length, " two"), session.localOrigin);
			});
			await waitFor(() => expect(machine.hasPending()).toBe(true));
			await waitFor(() => expect(document.querySelector('[data-latex-status="compiling"]')?.textContent).toContain("Updating…"), {
				timeout: 3_000,
			});
			const bar = document.querySelector<HTMLElement>('[data-latex-status="compiling"]');
			expect(bar?.closest("[data-document-status-line]")).toBeTruthy();

			const whileUpdating = measurePageTop();
			expect(whileUpdating.inFlowAbovePreview).toEqual([]);
			expect(whileUpdating.pageTopPx).toBe(atIdle.pageTopPx);

			// Finish compilation: status returns to idle and page stays at the exact same position.
			act(() => machine.releaseNext("page-v2"));
			await waitFor(() => expect(document.querySelector('[data-latex-status="idle"] [role="status"]')?.textContent).toBe("Up to date"));

			const afterCompile = measurePageTop();
			expect(afterCompile.inFlowAbovePreview).toEqual([]);
			expect(afterCompile.pageTopPx).toBe(atIdle.pageTopPx);

			// Waiting choice banner (folders) also overlays without moving the page.
			if (wrapped) {
				act(() => wrapped.waitingPaths.set(["sections/intro.tex"]));
				await waitFor(() => expect(document.querySelector("[data-preview-waiting]")).toBeTruthy());
				const waitingBar = document.querySelector<HTMLElement>("[data-preview-waiting]");
				expect(hasToken(waitingBar?.closest("[data-preview-overlay]") ?? null, "absolute")).toBe(true);
				expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);
				act(() => wrapped.waitingPaths.set([]));
			}

			// Going offline changes the status line without moving the page.
			rerender(
				<div className="flex min-h-0 flex-1 flex-col">
					<Canvas session={session} shell={makeShell(machine.offlineMachines)} />
					<StatusLine session={session} shell={makeShell(machine.offlineMachines)} />
				</div>,
			);
			await waitFor(() => expect(document.querySelector('[data-latex-status="offline"]')).toBeTruthy());
			expect(measurePageTop().inFlowAbovePreview).toEqual([]);
			expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);

			raw.close();
		},
	);

	it.each([
		["Typst folder", true],
		["Typst cloud document", false],
	])("%s keeps page 1 at the exact same vertical position while compiling and when a file waits for choice", async (_label, isFolder) => {
		const id = `typst-pos-${++docSeq}`;
		const raw = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id, type: "typst", title: "Paper", source: "= Intro\nHello" }],
		}).client.open(id);
		await waitFor(() => expect(raw.doc.getMap("files").size).toBe(1));
		const wrapped = isFolder ? asFolder(raw, "typst") : undefined;
		const session = wrapped ? wrapped.folder : raw;
		const Canvas = typstMode.Canvas;

		render(<Canvas session={session} shell={makeShell()} />);
		await waitFor(() => expect(document.querySelector('[data-typst-page="1"]')).toBeTruthy());

		const atIdle = measurePageTop();
		expect(atIdle.inFlowAbovePreview).toEqual([]);
		expect(atIdle.previewOffsetPx).toBe(0);

		// Edit while next compile is in flight.
		let finishCompile!: (result: EngineResult | null) => void;
		nextTypstCompile = (resolve) => {
			finishCompile = resolve;
		};
		const text = sourceFiles(session.doc)[0]!.text!;
		act(() => {
			session.doc.transact(() => text.insert(text.length, " world"), session.localOrigin);
		});
		await waitFor(() => expect(finishCompile).toBeTypeOf("function"));
		expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);

		act(() => finishCompile({ ok: true, pages: [{ width: 612, height: 792, hash: "typst-v2" }], diagnostics: [], milliseconds: 3 }));
		expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);

		if (wrapped) {
			act(() => wrapped.waitingPaths.set(["parts/sec.typ"]));
			await waitFor(() => expect(document.querySelector("[data-preview-waiting]")).toBeTruthy());
			const waitingBar = document.querySelector<HTMLElement>("[data-preview-waiting]");
			expect(hasToken(waitingBar?.closest("[data-preview-overlay]") ?? null, "absolute")).toBe(true);
			expect(measurePageTop().inFlowAbovePreview).toEqual([]);
			expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);
			act(() => wrapped.waitingPaths.set([]));
			await waitFor(() => expect(document.querySelector("[data-preview-waiting]")).toBeNull());
			expect(measurePageTop().pageTopPx).toBe(atIdle.pageTopPx);
		}

		raw.close();
	});
});

describe("cloud LaTeX status line preview truthfulness", () => {
	it("never shows 'Up to date' when compile errors or engine failure exist while keeping the machine picker", async () => {
		const id = `latex-truth-${++docSeq}`;
		const session = createMemoryDocuments({
			modules: [latexModule],
			seed: [{ id, type: "latex", title: "Paper", source: "\\documentclass{article}\\begin{document}One\\end{document}" }],
		}).client.open(id);
		await waitFor(() => expect(session.doc.getMap("files").size).toBe(1));
		const machine = makeLatexMachine();
		const Canvas = latexMode.Canvas;
		const StatusLine = latexMode.StatusLine!;

		render(
			<div className="flex min-h-0 flex-1 flex-col">
				<Canvas session={session} shell={makeShell(machine.machines)} />
				<StatusLine session={session} shell={makeShell(machine.machines)} />
			</div>,
		);
		await waitFor(() => expect(document.querySelector('[data-typst-page="1"]')).toBeTruthy());
		await waitFor(() => expect(document.querySelector('[data-latex-status="idle"] [role="status"]')?.textContent).toBe("Up to date"));
		expect(document.querySelector('[data-latex-machine="m1"]')).toBeTruthy();

		// 1. Compile error with last-good pages: never falls back to "Up to date"; the error count carries the alarm.
		machine.setNextOutcome(() => ({
			state: "done",
			ok: false,
			milliseconds: 5,
			log: "Undefined control sequence",
			diagnostics: [{ severity: "error", message: "Undefined control sequence \\badcmd", hints: [], file: "main.tex", line: 1 }],
		}));
		const text = sourceFiles(session.doc)[0]!.text!;
		act(() => {
			session.doc.transact(() => text.insert(text.length, " \\badcmd"), session.localOrigin);
		});
		await waitFor(() => expect(document.querySelector("[data-problem-errors]")?.textContent).toBe("1"));
		await waitFor(() =>
			expect(document.querySelector('[data-latex-status="idle"] [role="status"]')?.textContent).toBe("Last good preview"),
		);
		expect(document.querySelector('[data-latex-status="idle"]')?.textContent).not.toContain("Up to date");
		expect(document.querySelector('[data-latex-machine="m1"]')).toBeTruthy();

		// 2. Engine failure while last-good pages remain: never shows "Up to date", and the failure opens the problems list.
		machine.setNextOutcome(() => Promise.reject(new Error("Tectonic crashed with exit code 134")));
		act(() => {
			session.doc.transact(() => text.insert(text.length, " crash"), session.localOrigin);
		});
		await waitFor(() => expect(document.querySelector("[data-problem-failure]")?.textContent).toContain("Tectonic crashed"));
		await waitFor(() => expect(document.querySelector('[data-latex-status] [role="status"]')?.textContent).toBe("Preview stopped"));
		expect(document.querySelector('[data-latex-machine="m1"]')).toBeTruthy();

		// 3. Fix the source and compile cleanly: "Up to date" returns truthfully.
		act(() => {
			session.doc.transact(() => text.insert(text.length, " ok"), session.localOrigin);
		});
		await waitFor(() => expect(document.querySelector('[data-latex-status="idle"] [role="status"]')?.textContent).toBe("Up to date"));
		expect(document.querySelector('[data-latex-machine="m1"]')).toBeTruthy();

		session.close();
	});
});
