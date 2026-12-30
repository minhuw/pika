// @vitest-environment jsdom
/** Local LaTeX folder in OpenFile: foldable sidebar, MachineBar, latex.compileFolder, Fix with agent, remarks, and deleted dirty sibling handling. */
import { createHash } from "node:crypto";
import { createStore } from "@pika/documents";
import {
	LATEX_LIMITS,
	type LatexCompileResult,
	type LatexDiagnostic,
	type LatexSkippedFile,
	type Requests as ProtoRequests,
	type Results as ProtoResults,
} from "@pika/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FolderCompileContext } from "../src/documents/files/folder";
import type { DocumentMachine, DocumentMachines, LatexRequest } from "../src/documents/host";
import { createLatexEngine, type LatexStatus, type LatexTransport } from "../src/documents/modes/latex/engine/latex";
import type { PdfReader, PdfResources } from "../src/documents/modes/latex/engine/pdf";
import { describeStatus } from "../src/documents/modes/latex/status";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import * as transfer from "../src/documents/transfer";
import { NodeRequestError } from "../src/nodes/channel";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { clearDocumentProblems, getDocumentProblems, setDocumentProblems } from "../src/nodes/editor-status";
import { NodeFiles } from "../src/nodes/files";
import { monaco } from "../src/nodes/monaco/setup";
import { CodeStatusBar } from "../src/nodes/workspace/CodeStatusBar";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";

const pdfResourcesSeen: PdfResources[] = [];
vi.mock("../src/documents/modes/latex/engine/pdf", () => ({
	createPdfReader: (): PdfReader => ({
		async open(bytes, resources) {
			pdfResourcesSeen.push(resources);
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

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

const ROOT = "/repo/paper";
const MAIN_PATH = `${ROOT}/main.tex`;
const INTRO_PATH = `${ROOT}/sections/intro.tex`;
const MAIN_TEX = "\\documentclass{article}\n\\begin{document}\n\\section{Overview}\n\\input{sections/intro}\n\\end{document}\n";
const INTRO_TEX = "\\section{Introduction}\nHello from intro line two.\n";

let paneWidth = 1280;
const originalRect = HTMLElement.prototype.getBoundingClientRect;

beforeAll(async () => {
	await loadMode(MODE_LOADERS, "latex");
}, 60_000);

beforeEach(() => {
	pdfResourcesSeen.length = 0;
	paneWidth = 1280;
	localStorage.removeItem("pika:folder-sidebar");
	HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.hasAttribute("data-open-file")) return new DOMRect(0, 0, paneWidth, 800);
		return originalRect.call(this);
	};
	Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);
	globalThis.IntersectionObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof IntersectionObserver;
});

afterEach(() => {
	cleanup();
	HTMLElement.prototype.getBoundingClientRect = originalRect;
	vi.useRealTimers();
});

interface FolderHarnessOptions {
	disk?: Record<string, string>;
	openPath?: string;
	canCompileLatex?: boolean;
	canCompileLatexFolder?: boolean;
	diagnostics?: LatexDiagnostic[];
	skipped?: LatexSkippedFile[];
	agents?: FileAgents;
	compileOk?: boolean;
	compileResponse?: () => { ok: boolean; diagnostics?: LatexDiagnostic[] };
	appSidebarVisible?: boolean;
}

async function mountLatexFolder(options: FolderHarnessOptions = {}) {
	const filesMap = new Map<string, string>(
		Object.entries(
			options.disk ?? {
				[MAIN_PATH]: MAIN_TEX,
				[INTRO_PATH]: INTRO_TEX,
			},
		),
	);
	const listeners = new Set<(event: never) => void>();
	let watchSeq = 0;
	const watches = new Map<string, string>();
	const fsReadPaths: string[] = [];
	const fsListCalls: string[] = [];
	let currentBranch: string | null = "main";
	const files = new NodeFiles(
		{
			request: async <K extends RequestType>(type: K, params: Requests[K]) => {
				if (type === "fs.list") {
					const { root } = params as Requests["fs.list"];
					fsListCalls.push(root);
					const prefix = root.endsWith("/") ? root : `${root}/`;
					const paths = [...filesMap.keys()]
						.filter((full) => full.startsWith(prefix))
						.map((full) => full.slice(prefix.length))
						.sort();
					return { paths, truncated: false } as Results[K];
				}
				if (type === "fs.read") {
					const { path } = params as Requests["fs.read"];
					fsReadPaths.push(path);
					const text = filesMap.get(path);
					if (text === undefined) throw new NodeRequestError({ code: "not_found", message: "not found" });
					return { encoding: "utf8", data: text, stat: { size: utf8(text).length, mtimeMs: 1, hash: sha(text) } } as Results[K];
				}
				if (type === "fs.write") {
					const { path, data, expected } = params as Requests["fs.write"];
					if (!filesMap.has(path) && expected && "hash" in expected) throw new NodeRequestError({ code: "conflict", message: "missing" });
					filesMap.set(path, data);
					return { stat: { size: utf8(data).length, mtimeMs: 2, hash: sha(data) } } as Results[K];
				}
				if (type === "fs.watch") {
					const watch = `w-${++watchSeq}`;
					watches.set((params as Requests["fs.watch"]).path, watch);
					return { watch } as Results[K];
				}
				if (type === "fs.unwatch") return {} as Results[K];
				if (type === "git.status") {
					if (currentBranch === null) throw new NodeRequestError({ code: "not_found", message: "not a git repo" });
					return { top: "/repo", branch: currentBranch, entries: [], truncated: false } as unknown as Results[K];
				}
				return {} as Results[K];
			},
			onEvent: (listener) => {
				listeners.add(listener as (event: never) => void);
				return () => listeners.delete(listener as (event: never) => void);
			},
		},
		{ safeWrite: true },
	);

	const compileCalls: ProtoRequests["latex.compileFolder"][] = [];
	const outputs = new Map<string, Uint8Array>();
	const nodeId = "node-local";
	const machine: DocumentMachine = {
		id: nodeId,
		name: "Mac Studio",
		request: vi.fn(async <K extends LatexRequest>(type: K, params: ProtoRequests[K]): Promise<ProtoResults[K]> => {
			if (type === "latex.status") return { state: "ready", engine: "Tectonic test" } as ProtoResults[K];
			if (type === "latex.compileFolder") {
				const req = params as ProtoRequests["latex.compileFolder"];
				compileCalls.push(req);
				const custom = options.compileResponse?.();
				const ok = custom ? custom.ok : (options.compileOk ?? true);
				const pdfBytes = utf8(`pdf:${req.main}:${req.overlays?.length ?? 0}`);
				const pdfHash = sha(pdfBytes);
				outputs.set(pdfHash, pdfBytes);
				const res: LatexCompileResult = {
					state: "done",
					ok,
					milliseconds: 12,
					diagnostics: custom?.diagnostics ?? options.diagnostics ?? [],
					log: "",
					...(ok && { pdf: { hash: pdfHash, size: pdfBytes.length } }),
					files: [
						{ path: req.main, hash: sha(MAIN_TEX) },
						{ path: "figures/plot.png", hash: sha("png-v1") },
					],
					...(options.skipped && { skipped: options.skipped }),
				};
				return res as ProtoResults[K];
			}
			if (type === "latex.read") {
				const { hash, offset } = params as ProtoRequests["latex.read"];
				const bytes = outputs.get(hash) ?? utf8("");
				const end = offset + LATEX_LIMITS.chunkBytes;
				return { data: Buffer.from(bytes.subarray(offset, end)).toString("base64url"), eof: end >= bytes.length } as ProtoResults[K];
			}
			throw new Error(`Unexpected request: ${type}`);
		}) as unknown as DocumentMachine["request"],
		onProgress: () => () => {},
	};

	const canCompileLatex = options.canCompileLatex ?? true;
	const canCompileLatexFolder = options.canCompileLatexFolder ?? true;
	const machines: DocumentMachines = {
		list: [
			{
				id: nodeId,
				name: "Mac Studio",
				canCompileLatex,
				...(canCompileLatexFolder ? { canCompileLatexFolder: true } : {}),
			},
		],
		preferredId: nodeId,
		connect: (id) => (id === nodeId ? machine : undefined),
	};

	const store = new EditorStore();
	await store.setFiles(files);
	const openPath = options.openPath ?? MAIN_PATH;
	await store.open(openPath);

	function View({
		viewRoot = "/repo",
		viewNodeName = "Mac Studio",
		viewMachines = machines,
	}: {
		viewRoot?: string | undefined;
		viewNodeName?: string;
		viewMachines?: DocumentMachines | undefined;
	}) {
		const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		const tab = tabs.find((item) => item.key === `file:${openPath}`) as FileTab;
		return (
			<OpenFile
				store={store}
				tab={tab}
				nodeName={viewNodeName}
				connected={!offline}
				{...(viewRoot ? { root: viewRoot } : {})}
				branch="main"
				{...(viewMachines ? { machines: viewMachines } : {})}
				{...(options.appSidebarVisible !== undefined ? { appSidebarVisible: options.appSidebarVisible } : {})}
				{...(options.agents ? { agents: options.agents } : {})}
				comparison={<div data-test-comparison={tab.path} />}
				renderComparison={(target) => <div data-test-comparison={target.path} />}
				onOpenCode={() => {}}
			/>
		);
	}
	const rendered = render(<View />);
	await waitFor(() => expect(document.querySelector('[data-document-canvas="latex"]')).toBeTruthy(), { timeout: 10_000 });

	return {
		store,
		filesMap,
		compileCalls,
		fsReadPaths,
		fsListCalls,
		machine,
		setBranch(next: string | null) {
			currentBranch = next;
		},
		rerenderView: (props: { viewRoot?: string | undefined; viewNodeName?: string; viewMachines?: DocumentMachines | undefined }) =>
			rendered.rerender(<View {...props} />),
		emitDirChange(dir: string) {
			const watch = watches.get(dir) ?? "w-1";
			for (const listener of listeners) listener({ type: "fs.changed", watch, path: dir, kind: "change" } as never);
		},
	};
}

describe("LaTeX folder in OpenFile", () => {
	it("renders SourceCanvas, foldable sidebar (>=1180 open, <1180 closed, toggleable), MachineBar without dropdown, compiles via latex.compileFolder with safeId, and surfaces skipped warnings", async () => {
		const { compileCalls } = await mountLatexFolder({
			skipped: [{ path: "figures/huge.png", reason: "It is larger than 20 MB." }],
		});

		// Default open at 1280px >= 1180px.
		const toggle = screen.getByRole("button", { name: "Files and outline" });
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[data-document-sidebar="latex"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="main.tex"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="sections/intro.tex"]')).toBeTruthy();
		// Local folder sidebar hides Add/Rename/Delete.
		expect(document.querySelector("[data-typst-add]")).toBeNull();
		// MachineBar hides the multi-machine dropdown for local folders.
		expect(document.querySelector("[data-latex-machine]")).toBeNull();

		// Compiles via latex.compileFolder with a safeId-valid document id and passes non-text hashes to reader.open.
		await waitFor(() => expect(compileCalls.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		expect(compileCalls[0]!.document).toMatch(SAFE_ID);
		expect(compileCalls[0]!.document).not.toContain(":");
		expect(compileCalls[0]!.root).toBe(ROOT);
		expect(compileCalls[0]!.main).toBe("main.tex");
		await waitFor(() => expect(pdfResourcesSeen.length).toBeGreaterThanOrEqual(1));
		expect(pdfResourcesSeen[0]!.figures).toContain(`figures/plot.png:${sha("png-v1")}`);

		// Skipped warning surfaces in Problems.
		await waitFor(() => expect(document.body.textContent).toContain("figures/huge.png was left out: It is larger than 20 MB."));

		// Toggle sidebar closed, verify tooltip & localStorage persistence.
		expect(toggle.getAttribute("data-tip")).toBe("Files and outline");
		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector('[data-document-sidebar="latex"]')).toBeNull();
		expect(localStorage.getItem("pika:folder-sidebar")).toBe("closed");

		// MachineBar hides on local folder when idle and up to date (nothing to report, no dropdown).
		await waitFor(() => expect(document.querySelector("[data-latex-status]")).toBeNull());

		// Narrow pane (<1180px) defaults closed when no saved preference.
		cleanup();
		localStorage.removeItem("pika:folder-sidebar");
		paneWidth = 960;
		await mountLatexFolder();
		const narrowToggle = screen.getByRole("button", { name: "Files and outline" });
		expect(narrowToggle.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector('[data-document-sidebar="latex"]')).toBeNull();
		fireEvent.click(narrowToggle);
		expect(narrowToggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[data-document-sidebar="latex"]')).toBeTruthy();
		expect(localStorage.getItem("pika:folder-sidebar")).toBe("open");

		// When the app's own Explorer sidebar is visible, folder sidebar defaults closed even at >=1180px.
		cleanup();
		localStorage.removeItem("pika:folder-sidebar");
		paneWidth = 1400;
		await mountLatexFolder({ appSidebarVisible: true });
		const withExplorerToggle = screen.getByRole("button", { name: "Files and outline" });
		expect(withExplorerToggle.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector('[data-document-sidebar="latex"]')).toBeNull();

		// Saved explicit user choice ("open") is respected across remounts even when Explorer is visible.
		fireEvent.click(withExplorerToggle);
		expect(withExplorerToggle.getAttribute("aria-expanded")).toBe("true");
		cleanup();
		await mountLatexFolder({ appSidebarVisible: true });
		expect(screen.getByRole("button", { name: "Files and outline" }).getAttribute("aria-expanded")).toBe("true");
	}, 20_000);

	it("suppresses duplicate Out of date when errors exist, makes the toolbar error pill jump to the first error, and clips Monaco above Problems", async () => {
		const { store } = await mountLatexFolder({
			openPath: MAIN_PATH,
			compileOk: false,
			diagnostics: [{ severity: "error", message: "Undefined control sequence \\badcmd", hints: [], file: "sections/intro.tex", line: 2 }],
		});

		// Toolbar error pill is a clickable button that jumps to sections/intro.tex.
		const errorPill = await waitFor(
			() => {
				const btn = document.querySelector<HTMLButtonElement>('button[data-typst-status="ready"]');
				expect(btn).toBeTruthy();
				expect(btn!.textContent).toContain("1 error");
				return btn!;
			},
			{ timeout: 10_000 },
		);
		// MachineBar does not show duplicate "Out of date".
		expect(document.querySelector("[data-latex-status]")).toBeNull();
		// SourceEditor wrapper has min-h-0 and overflow-hidden so Monaco shrinks above Problems.
		const editorEl = document.querySelector<HTMLElement>("[data-source-editor]");
		expect(editorEl?.className).toContain("overflow-hidden");
		expect(editorEl?.parentElement?.className).toContain("overflow-hidden");
		expect(editorEl?.parentElement?.className).toContain("min-h-0");

		// Clicking the toolbar error pill jumps to sections/intro.tex.
		fireEvent.click(errorPill);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("sections/intro.tex"));
		expect(store.tab(`file:${INTRO_PATH}`)).toBeTruthy();
	}, 20_000);

	it("shows a plain-English upgrade hint on an older node without latex-folder capability", async () => {
		const { compileCalls } = await mountLatexFolder({
			canCompileLatex: true,
			canCompileLatexFolder: false,
		});
		const bar = document.querySelector("[data-latex-status]");
		expect(bar?.getAttribute("data-latex-status")).toBe("upgrade");
		expect(bar?.textContent).toContain("Update Pika on Mac Studio to compile LaTeX folders.");
		expect(compileCalls).toHaveLength(0);
	}, 20_000);

	it("routes Fix with agent and selection remarks to the subfile path and line numbers", async () => {
		const ask = vi.fn(async () => true);
		const agents: FileAgents = {
			targets: [{ id: "here", label: "Atlas" }],
			activeId: "here",
			ask,
		};
		await mountLatexFolder({
			openPath: INTRO_PATH,
			compileOk: false,
			diagnostics: [{ severity: "error", message: "Undefined control sequence \\badcmd", hints: [], file: "sections/intro.tex", line: 2 }],
			agents,
		});

		// Fix with agent on subfile error.
		const fixButton = await screen.findByRole("button", { name: /Fix with agent/i }, { timeout: 10_000 });
		fireEvent.click(fixButton);
		await waitFor(() =>
			expect(ask).toHaveBeenCalledWith(
				"here",
				expect.objectContaining({ path: INTRO_PATH, startLine: 2, endLine: 2 }),
				expect.stringContaining("Undefined control sequence"),
			),
		);

		// Selection remark on subfile line 2.
		ask.mockClear();
		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		expect(editor).toBeTruthy();
		act(() => {
			editor.setSelection(new monaco.Selection(2, 1, 2, 17));
		});
		const requestBtn = await screen.findByText("Request change");
		fireEvent.click(requestBtn);
		const field = await screen.findByLabelText("Remark for an agent", { selector: "textarea" });
		fireEvent.change(field, { target: { value: "Tighten this sentence" } });
		fireEvent.click(document.querySelector('[data-new-comment] button[type="submit"]')!);
		await waitFor(() =>
			expect(ask).toHaveBeenCalledWith(
				"here",
				{ path: INTRO_PATH, startLine: 2, endLine: 2, snippet: "Hello from intro" },
				"Tighten this sentence",
			),
		);
	}, 20_000);

	it("surfaces a deleted dirty sibling via the folder attention banner and DocumentDiskBar", async () => {
		const { store, filesMap, emitDirChange } = await mountLatexFolder();
		await waitFor(() => expect(store.tab(`file:${INTRO_PATH}`)).toBeTruthy(), { timeout: 10_000 });

		// Make sibling dirty, then delete it from disk and notify directory watch.
		act(() => {
			store.editDocument(`file:${INTRO_PATH}`, `${INTRO_TEX}Unsaved sentence.\n`);
		});
		filesMap.delete(INTRO_PATH);
		act(() => {
			emitDirChange(`${ROOT}/sections`);
			emitDirChange(ROOT);
		});

		const jumpBtn = await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>('[data-folder-attention-jump="sections/intro.tex"]');
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		expect(document.querySelector("[data-folder-attention]")?.textContent).toContain("sections/intro.tex");

		// Jumping switches active file and renders DocumentDiskBar for the deleted sibling.
		fireEvent.click(jumpBtn);
		await waitFor(() => expect(document.querySelector('[data-disk-change="deleted"]')).toBeTruthy(), { timeout: 10_000 });
		expect(document.querySelector('[data-disk-change="deleted"]')?.textContent).toContain("intro.tex was deleted or renamed");
	}, 20_000);

	it("renders Compare for a conflicting sibling file rather than main.tex", async () => {
		const { store, filesMap, emitDirChange } = await mountLatexFolder();
		await waitFor(() => expect(store.tab(`file:${INTRO_PATH}`)).toBeTruthy(), { timeout: 10_000 });

		// Create a conflict on the sibling file: edit locally and edit the same line on disk.
		act(() => {
			store.editDocument(`file:${INTRO_PATH}`, INTRO_TEX.replace("intro line two", "local edit"));
		});
		filesMap.set(INTRO_PATH, INTRO_TEX.replace("intro line two", "disk edit"));
		act(() => {
			emitDirChange(`${ROOT}/sections`);
			emitDirChange(ROOT);
		});

		const jumpBtn = await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>('[data-folder-attention-jump="sections/intro.tex"]');
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(jumpBtn);
		const compareBtn = await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>("[data-disk-compare]");
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(compareBtn);
		await waitFor(() => expect(document.querySelector("[data-test-comparison]")?.getAttribute("data-test-comparison")).toBe(INTRO_PATH));
	}, 20_000);

	it("keeps the folder session and undo stack intact when root or nodeName updates asynchronously, and reuses the open buffer in resolveFolderRoot", async () => {
		const { fsListCalls, fsReadPaths, rerenderView } = await mountLatexFolder();
		// main.tex was already opened in EditorStore before OpenFile mounted, so resolveFolderRoot should reuse it without a duplicate fs.read.
		expect(fsReadPaths.filter((p) => p === MAIN_PATH)).toHaveLength(1);
		const listsBefore = fsListCalls.length;

		// Type in Monaco so Y.UndoManager has an undo step.
		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		expect(editor).toBeTruthy();
		const model = editor.getModel()!;
		act(() => {
			model.applyEdits([{ range: new monaco.Range(3, 1, 3, 1), text: "% kept\n" }]);
		});
		expect(model.getValue()).toContain("% kept\n");

		// Async root and nodeName prop changes must NOT recreate the session or wipe undo.
		act(() => {
			rerenderView({ viewRoot: "/repo-other", viewNodeName: "Mac Studio Renamed" });
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(fsListCalls.length).toBe(listsBefore);
		expect(document.querySelector("[data-file-bar]")?.textContent).toContain("Mac Studio Renamed");
		expect(model.getValue()).toContain("% kept\n");

		// Real Ctrl+Z through SourceEditor still reverses the pre-rerender edit via the surviving Y.UndoManager.
		const input = editor.getDomNode()!.querySelector("textarea")!;
		act(() => {
			fireEvent.keyDown(input, { key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true });
		});
		expect(model.getValue()).not.toContain("% kept\n");
	}, 20_000);

	it("makes the editor read-only when main.tex is deleted on disk and offers Write it again", async () => {
		const { store, filesMap, emitDirChange } = await mountLatexFolder();
		await waitFor(() => expect(monaco.editor.getEditors().length).toBeGreaterThan(0), { timeout: 10_000 });

		// Make main.tex dirty so it stays visible when deleted on disk.
		act(() => {
			store.editDocument(`file:${MAIN_PATH}`, `${MAIN_TEX}% unsaved note\n`);
		});
		filesMap.delete(MAIN_PATH);
		act(() => {
			emitDirChange(ROOT);
		});

		const bar = await waitFor(
			() => {
				const el = document.querySelector<HTMLElement>('[data-disk-change="deleted"]');
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		expect(bar.textContent).toContain("main.tex was deleted or renamed on Mac Studio. Nothing is saved.");
		const writeAgain = bar.querySelector<HTMLButtonElement>("[data-disk-overwrite]");
		expect(writeAgain?.textContent).toBe("Write it again");

		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(true);
		expect(editor.getOption(monaco.editor.EditorOption.domReadOnly)).toBe(true);

		// Clicking "Write it again" restores the file and makes the editor writable again.
		fireEvent.click(writeAgain!);
		await waitFor(() => expect(filesMap.get(MAIN_PATH)).toContain("% unsaved note\n"), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-disk-change="deleted"]')).toBeNull());
		expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(false);
	}, 20_000);

	it("stays on the gone file's name without switching files on branch switch, offers other files, and restores the caret when it returns", async () => {
		const { filesMap, setBranch, emitDirChange } = await mountLatexFolder({ openPath: MAIN_PATH });
		await waitFor(() => expect(document.querySelector('[data-typst-file="sections/intro.tex"]')).toBeTruthy(), { timeout: 10_000 });

		// Switch to sibling sections/intro.tex and place caret on line 2, column 7.
		fireEvent.click(document.querySelector<HTMLButtonElement>('[data-typst-file="sections/intro.tex"] button')!);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("sections/intro.tex"));
		const editorBefore = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		act(() => {
			editorBefore.setPosition({ lineNumber: 2, column: 7 });
		});
		expect(editorBefore.getPosition()).toEqual({ lineNumber: 2, column: 7 });

		// Branch switch removes sections/intro.tex while clean.
		setBranch("feature-clean");
		filesMap.delete(INTRO_PATH);
		act(() => {
			emitDirChange(`${ROOT}/sections`);
			emitDirChange(ROOT);
		});

		// Must stay on sections/intro.tex, show branch message, mount NO writable editor, and offer main.tex.
		const absentView = await waitFor(
			() => {
				const el = document.querySelector<HTMLElement>('[data-absent-file="sections/intro.tex"]');
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		expect(document.querySelector("[data-file-path]")?.textContent).toContain("sections/intro.tex");
		expect(document.querySelector("[data-file-bar]")?.textContent).toContain("feature-clean");
		expect(document.querySelector("[data-file-state]")).toBeNull();
		expect(absentView.textContent).toContain("This file is not on the branch feature-clean.");
		expect(document.querySelector("[data-source-editor]")).toBeNull();
		expect(document.querySelector('[data-absent-open="main.tex"]')).toBeTruthy();

		// Switching to another branch while still absent updates the branch name live.
		setBranch("feature-other");
		act(() => {
			emitDirChange(ROOT);
		});
		await waitFor(() => expect(absentView.textContent).toContain("This file is not on the branch feature-other."), { timeout: 10_000 });
		expect(document.querySelector("[data-file-bar]")?.textContent).toContain("feature-other");

		// Branch switches back: sections/intro.tex returns with its caret and branch name restored!
		setBranch("main");
		filesMap.set(INTRO_PATH, INTRO_TEX);
		act(() => {
			emitDirChange(`${ROOT}/sections`);
			emitDirChange(ROOT);
		});

		await waitFor(() => expect(document.querySelector("[data-absent-file]")).toBeNull(), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-source-editor]")).toBeTruthy(), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-file-bar]")?.textContent).toContain("Mac Studio/main/"));
		expect(document.querySelector("[data-file-state]")?.textContent).toBe("Saved on Mac Studio");
		const editorAfter = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		await waitFor(() => expect(editorAfter.getPosition()).toEqual({ lineNumber: 2, column: 7 }));
		expect(filesMap.get(INTRO_PATH)).toBe(INTRO_TEX);

		// Delete again and explicitly click the offered other file button to switch to main.tex.
		setBranch("feature-clean");
		filesMap.delete(INTRO_PATH);
		act(() => {
			emitDirChange(`${ROOT}/sections`);
			emitDirChange(ROOT);
		});
		const openMain = await waitFor(
			() => {
				const btn = document.querySelector<HTMLButtonElement>('[data-absent-open="main.tex"]');
				expect(btn).toBeTruthy();
				return btn!;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(openMain);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("main.tex"));
		expect(document.querySelector("[data-absent-file]")).toBeNull();
	}, 20_000);

	it("offers Save PDF… in the More menu on main and chapter files, downloads the last good PDF without writing to the repo, and reports errors and out-of-date state", async () => {
		const downloads: Array<{ filename: string; text: string }> = [];
		const downloadSpy = vi.spyOn(transfer, "downloadBlob").mockImplementation((blob, filename) => {
			void blob.text().then((text) => downloads.push({ filename, text }));
		});
		let nextCompile: { ok: boolean; diagnostics?: LatexDiagnostic[] } = { ok: true };
		const { compileCalls, filesMap, store, rerenderView } = await mountLatexFolder({
			openPath: INTRO_PATH,
			compileResponse: () => nextCompile,
		});
		await waitFor(() => expect(compileCalls.some((call) => call.main === "main.tex")).toBe(true), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-typst-status="ready"]')?.textContent).toContain("1 page"), {
			timeout: 10_000,
		});

		// 1. Up to date on a chapter file: Save PDF… is enabled and downloads main.pdf via browser download only
		fireEvent.click(document.querySelector("[data-file-menu]")!);
		const saveItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-save-pdf]");
			expect(el).toBeTruthy();
			return el!;
		});
		expect(saveItem.textContent).toContain("Save PDF…");
		expect(saveItem.getAttribute("aria-disabled")).not.toBe("true");
		expect(saveItem.textContent).not.toMatch(/error|out of date/i);
		fireEvent.click(saveItem);
		await waitFor(() => expect(downloads).toHaveLength(1));
		expect(downloads[0]).toEqual({ filename: "main.pdf", text: "pdf:main.tex:0" });
		expect([...filesMap.keys()].some((p) => p.endsWith(".pdf"))).toBe(false);

		// 2. Out of date (offline machine + edit): says out of date / last good and still downloads last good PDF
		act(() => {
			rerenderView({ viewMachines: { list: [], connect: () => undefined } });
		});
		act(() => {
			store.editDocument(`file:${INTRO_PATH}`, `${INTRO_TEX}More prose offline.\n`);
		});
		await waitFor(() => expect(document.querySelector('[data-latex-status="offline"]')?.textContent).toMatch(/Out of date/i), {
			timeout: 10_000,
		});
		fireEvent.click(document.querySelector("[data-file-menu]")!);
		const staleSaveItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-save-pdf]");
			expect(el).toBeTruthy();
			return el!;
		});
		expect(staleSaveItem.textContent).toContain("Save PDF…");
		expect(staleSaveItem.textContent).toMatch(/out of date/i);
		expect(staleSaveItem.getAttribute("aria-disabled")).not.toBe("true");
		fireEvent.click(staleSaveItem);
		await waitFor(() => expect(downloads).toHaveLength(2));
		expect(downloads[1]).toEqual({ filename: "main.pdf", text: "pdf:main.tex:0" });

		// 3. Reconnect and hit compile error after a good compile: stays enabled, says it has an error / last good, still downloads last good PDF
		nextCompile = {
			ok: false,
			diagnostics: [{ severity: "error", message: "Undefined control sequence", file: "sections/intro.tex", line: 2, hints: [] }],
		};
		const beforeErr = compileCalls.length;
		act(() => {
			rerenderView({});
		});
		await waitFor(() => expect(compileCalls.length).toBeGreaterThan(beforeErr), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-typst-status="ready"]')?.textContent).toContain("1 error"), {
			timeout: 10_000,
		});

		fireEvent.click(document.querySelector("[data-file-menu]")!);
		const errorSaveItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-save-pdf]");
			expect(el).toBeTruthy();
			return el!;
		});
		expect(errorSaveItem.textContent).toContain("Save PDF…");
		expect(errorSaveItem.textContent).toMatch(/has error/i);
		expect(errorSaveItem.getAttribute("aria-disabled")).not.toBe("true");
		fireEvent.click(errorSaveItem);
		await waitFor(() => expect(downloads).toHaveLength(3));
		expect(downloads[2]).toEqual({ filename: "main.pdf", text: "pdf:main.tex:0" });

		// 4. Initial compile failure (never had a good PDF): disabled and reports error
		cleanup();
		const { compileCalls: failCalls } = await mountLatexFolder({
			openPath: MAIN_PATH,
			compileOk: false,
			diagnostics: [{ severity: "error", message: "Missing \\begin{document}", file: "main.tex", line: 1, hints: [] }],
		});
		await waitFor(() => expect(failCalls.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-typst-status="ready"]')?.textContent).toContain("1 error"), {
			timeout: 10_000,
		});
		fireEvent.click(document.querySelector("[data-file-menu]")!);
		const disabledSaveItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-save-pdf]");
			expect(el).toBeTruthy();
			return el!;
		});
		expect(disabledSaveItem.getAttribute("aria-disabled")).toBe("true");
		expect(disabledSaveItem.textContent).toMatch(/has error/i);
		downloadSpy.mockRestore();
	}, 20_000);
});

describe("LatexEngine folder unsaved preview timer", () => {
	it("shows 'Showing unsaved edits' only after >1.5s and clears immediately once saved", async () => {
		vi.useFakeTimers();
		const dirtyStore = createStore(true);
		const statuses: LatexStatus[] = [];
		const folder: FolderCompileContext = {
			root: ROOT,
			compileId: "folder-1234567890abcdef",
			dirty: dirtyStore,
			overlays: () => ({ overlays: dirtyStore.get() ? [{ path: "main.tex", text: MAIN_TEX }] : [], warnings: [] }),
			hasUnsavedOverlays: () => dirtyStore.get(),
			folderWarnings: () => [],
		};
		const pdfBytes = utf8("pdf-ok");
		const pdfHash = sha(pdfBytes);
		const transport: LatexTransport = {
			machine: { id: "m1", name: "Studio" },
			onProgress: () => () => {},
			request: (async (type: string) => {
				if (type === "latex.status") return { state: "ready", engine: "Tectonic test" };
				if (type === "latex.compileFolder") {
					return {
						state: "done",
						ok: true,
						milliseconds: 5,
						diagnostics: [],
						log: "",
						pdf: { hash: pdfHash, size: pdfBytes.length },
						files: [],
					};
				}
				return { data: Buffer.from(pdfBytes).toString("base64url"), eof: true };
			}) as LatexTransport["request"],
		};
		const engine = createLatexEngine({
			documentId: folder.compileId,
			folder,
			transport: () => transport,
			onStatus: (status) => statuses.push(status),
			onPreview: () => {},
		});
		await engine.compile({ main: "main.tex", files: [{ path: "main.tex", content: { text: MAIN_TEX } }] });

		// At 1s (normal autosave window): must NOT flash unsavedPreview.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(statuses.at(-1)?.unsavedPreview).toBeUndefined();
		expect(describeStatus(statuses.at(-1)!, true, true)).toBeUndefined();

		// Past 1.5s while still unsaved: sets unsavedPreview.
		await vi.advanceTimersByTimeAsync(600);
		expect(statuses.at(-1)?.unsavedPreview).toBe(true);
		expect(describeStatus(statuses.at(-1)!, true, true)).toBe("Showing unsaved edits");

		// Once saved cleanly: dirty store flips false and clears unsavedPreview immediately.
		dirtyStore.set(false);
		expect(statuses.at(-1)?.unsavedPreview).toBeUndefined();
		expect(describeStatus(statuses.at(-1)!, true, true)).toBeUndefined();
		engine.dispose();
	});

	it("reports the same LaTeX/Typst error count in CodeStatusBar as in the document problems list", async () => {
		const onJump = vi.fn();
		const activeTab = { id: `file:${MAIN_PATH}`, kind: "file" as const, path: MAIN_PATH, preview: false, pinned: false };
		const nodeView = {
			info: { id: "node-1", name: "Mac Studio" },
			link: { kind: "ready", welcome: { capabilities: ["lsp"] } },
		} as never;
		const { unmount } = render(<CodeStatusBar nodeId="node-1" nodeView={nodeView} activeTab={activeTab} branch="main" />);

		expect(document.querySelector("[data-status-errors]")?.textContent).toBe("0");

		act(() => {
			setDocumentProblems({ key: "doc-latex-err", path: MAIN_PATH, errors: 2, warnings: 1, onJump });
		});
		expect(document.querySelector("[data-status-errors]")?.textContent).toBe("2");
		expect(document.querySelector("[data-status-warnings]")?.textContent).toBe("1");

		const problemsBtn = document.querySelector<HTMLButtonElement>("[data-status-problems]")!;
		expect(problemsBtn.disabled).toBe(false);
		fireEvent.click(problemsBtn);
		expect(onJump).toHaveBeenCalledTimes(1);

		// Different file tab does not inherit main.tex's compile error count.
		unmount();
		const other = render(
			<CodeStatusBar
				nodeId="node-1"
				nodeView={nodeView}
				activeTab={{ id: "file:/repo/other.ts", kind: "file", path: "/repo/other.ts", preview: false, pinned: false }}
				branch="main"
			/>,
		);
		expect(document.querySelector("[data-status-errors]")?.textContent).toBe("0");
		other.unmount();

		clearDocumentProblems("doc-latex-err");
		expect(getDocumentProblems()).toBeNull();
	});
});
