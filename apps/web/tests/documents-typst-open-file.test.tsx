// @vitest-environment jsdom
/** Local Typst folder in OpenFile: foldable sidebar, fs.readBytes image loading & cache eviction, folderWarnings, Fix with agent, remarks, Direct marks, old-node upgrade error, and offline compile. */
import { createHash } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EngineInput, EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import * as transfer from "../src/documents/transfer";
import { NodeRequestError } from "../src/nodes/channel";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { monaco } from "../src/nodes/monaco/setup";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";

const compiledInputs: EngineInput[] = [];
let nextCompileResult: (input: EngineInput) => EngineResult = () => ({
	ok: true,
	pages: [{ width: 595, height: 842, hash: "typst-p1" }],
	diagnostics: [],
	milliseconds: 4,
});

vi.mock("../src/documents/modes/typst/engine/typst", () => ({
	startTypstWorker: () => ({}) as Worker,
	createTypstEngine: (): TypesetEngine => ({
		async compile(input) {
			compiledInputs.push(input);
			return nextCompileResult(input);
		},
		async pageImage() {
			return new Blob(["<svg/>"], { type: "image/svg+xml" });
		},
		async hit() {
			return null;
		},
		async locate() {
			return [];
		},
		async outline(path) {
			const last = compiledInputs.at(-1)?.files.find((f) => f.path === path);
			const text = last && "text" in last.content ? last.content.text : "";
			const headings: { level: number; title: string; start: number; end: number }[] = [];
			for (const match of text.matchAll(/^(=+)\s+(.+)$/gm)) {
				headings.push({ level: match[1]!.length, title: match[2]!.trim(), start: match.index, end: match.index + match[0].length });
			}
			return headings;
		},
		async pdf() {
			return new Blob(["%PDF"], { type: "application/pdf" });
		},
		dispose() {},
	}),
}));

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

const ROOT = "/repo/report";
const MAIN_PATH = `${ROOT}/main.typ`;
const SEC_PATH = `${ROOT}/parts/sec.typ`;
const DATA_PATH = `${ROOT}/data.json`;
const IMG_PATH = `${ROOT}/fig/plot.png`;
const MAIN_TYP = '= Overview\n#include "parts/sec.typ"\n#image("fig/plot.png")\n';
const SEC_TYP = "== Results\nHello from typst section.\n";
const PNG_V1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const PNG_V2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6, 5]);

let paneWidth = 1280;
const originalRect = HTMLElement.prototype.getBoundingClientRect;

beforeAll(async () => {
	await loadMode(MODE_LOADERS, "typst");
}, 60_000);

beforeEach(() => {
	compiledInputs.length = 0;
	localStorage.removeItem("pika:folder-sidebar");
	nextCompileResult = () => ({
		ok: true,
		pages: [{ width: 595, height: 842, hash: "typst-p1" }],
		diagnostics: [],
		milliseconds: 4,
	});
	paneWidth = 1280;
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
});

interface TypstHarnessOptions {
	texts?: Record<string, string>;
	binaries?: Record<string, Uint8Array>;
	openPath?: string;
	canReadBytes?: boolean;
	truncated?: boolean;
	agents?: FileAgents;
	offlineBeforeOpen?: boolean;
}

async function mountTypstFolder(options: TypstHarnessOptions = {}) {
	const textFiles = new Map<string, string>(
		Object.entries(
			options.texts ?? {
				[MAIN_PATH]: MAIN_TYP,
				[SEC_PATH]: SEC_TYP,
				[DATA_PATH]: '{"a":1}\n',
			},
		),
	);
	const binaryFiles = new Map<string, Uint8Array>(
		Object.entries(
			options.binaries ?? {
				[IMG_PATH]: PNG_V1,
			},
		),
	);
	const listeners = new Set<(event: never) => void>();
	const watches = new Map<string, string>();
	const readBytesCalls: Requests["fs.readBytes"][] = [];
	let watchSeq = 0;
	let mtime = 1;
	let currentBranch: string | null = "main";

	const files = new NodeFiles(
		{
			request: async <K extends RequestType>(type: K, params: Requests[K]) => {
				if (type === "fs.list") {
					const { root } = params as Requests["fs.list"];
					const prefix = root.endsWith("/") ? root : `${root}/`;
					const paths = [...new Set([...textFiles.keys(), ...binaryFiles.keys()])]
						.filter((full) => full.startsWith(prefix))
						.map((full) => full.slice(prefix.length))
						.sort();
					return { paths, truncated: options.truncated ?? false } as Results[K];
				}
				if (type === "fs.read") {
					const { path } = params as Requests["fs.read"];
					const text = textFiles.get(path);
					if (text !== undefined) {
						return { encoding: "utf8", data: text, stat: { size: utf8(text).length, mtimeMs: mtime, hash: sha(text) } } as Results[K];
					}
					const bin = binaryFiles.get(path);
					if (bin !== undefined) {
						return {
							encoding: "base64",
							data: Buffer.from(bin).toString("base64url"),
							stat: { size: bin.length, mtimeMs: mtime, hash: sha(bin) },
						} as Results[K];
					}
					throw new NodeRequestError({ code: "not_found", message: "not found" });
				}
				if (type === "fs.readBytes") {
					const req = params as Requests["fs.readBytes"];
					readBytesCalls.push(req);
					const bin = binaryFiles.get(req.path);
					if (!bin) throw new NodeRequestError({ code: "not_found", message: "not found" });
					const length = req.length ?? bin.length;
					const slice = bin.subarray(req.offset, req.offset + length);
					const eof = req.offset + slice.length >= bin.length;
					return {
						data: Buffer.from(slice).toString("base64url"),
						offset: req.offset,
						size: bin.length,
						eof,
						stat: { size: bin.length, mtimeMs: mtime },
					} as Results[K];
				}
				if (type === "fs.write") {
					const { path, data } = params as Requests["fs.write"];
					textFiles.set(path, data);
					mtime++;
					return { stat: { size: utf8(data).length, mtimeMs: mtime, hash: sha(data) } } as Results[K];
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
		{ safeWrite: true, canReadBytes: options.canReadBytes ?? true },
	);

	const store = new EditorStore();
	await store.setFiles(files);
	const openPath = options.openPath ?? MAIN_PATH;
	await store.open(openPath);
	if (options.offlineBeforeOpen) await store.setFiles(undefined);

	function View() {
		const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		const tab = tabs.find((item) => item.key === `file:${openPath}`) as FileTab;
		return (
			<OpenFile
				store={store}
				tab={tab}
				nodeName="Mac Studio"
				connected={!offline}
				root="/repo"
				branch="main"
				{...(options.agents ? { agents: options.agents } : {})}
				comparison={null}
				onOpenCode={() => {}}
			/>
		);
	}
	render(<View />);
	await waitFor(() => expect(document.querySelector('[data-document-canvas="typst"]')).toBeTruthy(), { timeout: 10_000 });

	return {
		store,
		files,
		textFiles,
		binaryFiles,
		readBytesCalls,
		bumpMtime: () => ++mtime,
		setBranch(next: string | null) {
			currentBranch = next;
		},
		emitDirChange(dir: string) {
			const watch = watches.get(dir) ?? "w-1";
			for (const listener of listeners) listener({ type: "fs.changed", watch, path: dir, kind: "change" } as never);
		},
	};
}

describe("Typst folder in OpenFile", () => {
	it("renders foldable sidebar (>=1180 open, <1180 closed), loads & reloads images via fs.readBytes with cache eviction, restricts Make main file to .typ, and surfaces folderWarnings", async () => {
		const { binaryFiles, readBytesCalls, bumpMtime, emitDirChange } = await mountTypstFolder({ truncated: true });

		// Default open at 1280px >= 1180px.
		const toggle = screen.getByRole("button", { name: "Files and outline" });
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[data-document-sidebar="typst"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="main.typ"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="parts/sec.typ"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="data.json"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="fig/plot.png"]')).toBeTruthy();
		// Local folder hides Add, and only non-main .typ files get the actions menu (not data.json).
		expect(document.querySelector("[data-typst-add]")).toBeNull();
		expect(document.querySelector('[data-typst-file="parts/sec.typ"] [aria-haspopup]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="data.json"] [aria-haspopup]')).toBeNull();

		// Typst engine compiles with binary PNG bytes fetched via fs.readBytes scoped to ROOT.
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		const firstImg = compiledInputs.at(-1)!.files.find((f) => f.path === "fig/plot.png");
		expect(firstImg && "bytes" in firstImg.content ? Array.from(firstImg.content.bytes) : null).toEqual(Array.from(PNG_V1));
		expect(readBytesCalls.some((req) => req.path === IMG_PATH && req.root === ROOT)).toBe(true);

		// Truncated listing warning surfaces in Problems (never silent); the list stays closed until its counter opens it.
		const counter = await waitFor(() => {
			const button = document.querySelector<HTMLButtonElement>("[data-problem-counts]");
			if (!button) throw new Error("problem counts missing");
			return button;
		});
		expect(document.querySelector("[data-problems]")).toBeNull();
		fireEvent.click(counter);
		await waitFor(() => expect(document.querySelector("[data-problems]")?.textContent).toMatch(/truncat|too many|limit|more files/i));

		// Updating the image on disk invalidates the asset id and reloads the new PNG bytes.
		const beforeCompiles = compiledInputs.length;
		binaryFiles.set(IMG_PATH, PNG_V2);
		bumpMtime();
		act(() => {
			emitDirChange(`${ROOT}/fig`);
			emitDirChange(ROOT);
		});
		await waitFor(
			() => {
				expect(compiledInputs.length).toBeGreaterThan(beforeCompiles);
				const updated = compiledInputs.at(-1)!.files.find((f) => f.path === "fig/plot.png");
				expect(updated && "bytes" in updated.content ? Array.from(updated.content.bytes) : null).toEqual(Array.from(PNG_V2));
			},
			{ timeout: 10_000 },
		);

		// Narrow pane (<1180px) defaults closed and toggles cleanly.
		cleanup();
		paneWidth = 960;
		await mountTypstFolder();
		const narrowToggle = screen.getByRole("button", { name: "Files and outline" });
		expect(narrowToggle.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector('[data-document-sidebar="typst"]')).toBeNull();
		fireEvent.click(narrowToggle);
		expect(narrowToggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[data-document-sidebar="typst"]')).toBeTruthy();
	}, 20_000);

	it("routes Fix with agent and selection remarks to the subfile path and line numbers", async () => {
		const ask = vi.fn(async () => true);
		const agents: FileAgents = {
			targets: [{ id: "here", label: "Atlas" }],
			activeId: "here",
			ask,
		};
		const line2Start = SEC_TYP.indexOf("Hello");
		nextCompileResult = () => ({
			ok: false,
			pages: [],
			diagnostics: [
				{
					severity: "error",
					message: "unknown variable: foo",
					hints: [],
					place: { path: "parts/sec.typ", start: line2Start, end: line2Start + 5 },
				},
			],
			milliseconds: 3,
		});
		await mountTypstFolder({ openPath: SEC_PATH, agents });

		// Problems stay closed until the error count opens them.
		const counter = await waitFor(() => {
			const button = document.querySelector<HTMLButtonElement>("[data-problem-counts]");
			if (!button) throw new Error("problem counts missing");
			return button;
		});
		fireEvent.click(counter);

		// Fix with agent on subfile compile error.
		const fixButton = await screen.findByRole("button", { name: /Fix with agent/i }, { timeout: 10_000 });
		fireEvent.click(fixButton);
		await waitFor(() =>
			expect(ask).toHaveBeenCalledWith(
				"here",
				expect.objectContaining({ path: SEC_PATH, startLine: 2, endLine: 2 }),
				expect.stringContaining("unknown variable: foo"),
			),
		);

		// Selection remark on subfile line 2.
		ask.mockClear();
		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		act(() => {
			editor.setSelection(new monaco.Selection(2, 1, 2, 17));
		});
		fireEvent.click(await screen.findByText("Request change"));
		const field = await screen.findByLabelText("Remark for an agent", { selector: "textarea" });
		fireEvent.change(field, { target: { value: "Clarify this result" } });
		fireEvent.click(document.querySelector('[data-new-comment] button[type="submit"]')!);
		await waitFor(() =>
			expect(ask).toHaveBeenCalledWith(
				"here",
				{ path: SEC_PATH, startLine: 2, endLine: 2, snippet: "Hello from typst" },
				"Clarify this result",
			),
		);
	}, 20_000);

	it("supports Direct marks with file & line labels and Revert across folder files", async () => {
		const { textFiles, bumpMtime, emitDirChange } = await mountTypstFolder();
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });

		// External edit on sibling file parts/sec.typ.
		const edited = SEC_TYP.replace("typst section", "updated section");
		textFiles.set(SEC_PATH, edited);
		bumpMtime();
		act(() => {
			emitDirChange(`${ROOT}/parts`);
			emitDirChange(ROOT);
		});

		const badge = await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>("[data-file-changes]");
				expect(el?.dataset.fileChanges).toBe("1");
				return el!;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(badge);
		await waitFor(() => expect(document.querySelector("[data-change-place]")?.textContent).toContain("parts/sec.typ, line 2"));

		// Revert writes the original text back to disk.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-revert-change]")!);
		await waitFor(() => expect(textFiles.get(SEC_PATH)).toBe(SEC_TYP), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-file-changes]")).toBeNull());
	}, 20_000);

	it("surfaces a clear upgrade error in Problems on an older node without fs-read-bytes", async () => {
		await mountTypstFolder({ canReadBytes: false });
		const counter = await waitFor(
			() => {
				const button = document.querySelector<HTMLButtonElement>("[data-problem-counts]");
				if (!button) throw new Error("problem counts missing");
				return button;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(counter);
		await waitFor(
			() => {
				const problems = document.querySelector("[data-problems]")?.textContent ?? "";
				expect(problems).toContain("fig/plot.png");
				expect(problems).toContain("Update Pika on Mac Studio to load images in Typst folders.");
			},
			{ timeout: 10_000 },
		);
	}, 20_000);

	it("auto-opens Problems on a new fatal failure but lets the user close it while the failure remains", async () => {
		nextCompileResult = () => {
			throw new Error("engine crashed");
		};
		await mountTypstFolder({ openPath: MAIN_PATH });
		const failure = await waitFor(
			() => {
				const el = document.querySelector<HTMLElement>("[data-problem-failure]");
				if (!el) throw new Error("failure missing");
				return el;
			},
			{ timeout: 10_000 },
		);
		expect(failure.textContent).toContain("engine crashed");
		const toggle = document.querySelector<HTMLButtonElement>("[data-problem-counts]")!;
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(document.querySelector('[data-typst-status="failed"] [role="status"]')?.textContent).toBe("Preview stopped");

		fireEvent.click(toggle);
		await waitFor(() => expect(document.querySelector("[data-problem-failure]")).toBeNull());
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector('[data-typst-status="failed"] [role="status"]')?.textContent).toBe("Preview stopped");
	}, 20_000);

	it("omits the previous compile duration metadata when the engine fails", async () => {
		const { store } = await mountTypstFolder({ openPath: MAIN_PATH });
		const trigger = await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>('[data-typst-status="ready"]');
				if (!el) throw new Error("compile status missing");
				expect(el.querySelector('[role="status"]')?.textContent).toBe("Up to date");
				return el;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(trigger);
		await waitFor(() => expect(document.querySelector("[data-compile-meta]")).toBeTruthy());

		nextCompileResult = () => {
			throw new Error("engine crashed");
		};
		act(() => {
			store.editDocument(`file:${MAIN_PATH}`, `${MAIN_TYP}// crash\n`);
		});
		await waitFor(
			() => {
				const el = document.querySelector<HTMLButtonElement>('[data-typst-status="failed"]');
				if (!el) throw new Error("failed compile status missing");
				expect(el.querySelector('[role="status"]')?.textContent).toBe("Preview stopped");
			},
			{ timeout: 10_000 },
		);
		await waitFor(() => expect(document.querySelector("[data-compile-description]")?.textContent).toContain("engine crashed"));
		expect(document.querySelector("[data-compile-meta]")).toBeNull();
	}, 20_000);

	it("compiles Typst in-browser even when opened offline", async () => {
		await mountTypstFolder({ offlineBeforeOpen: true, binaries: {} });
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		expect(compiledInputs.at(-1)!.main).toBe("main.typ");
		expect(document.querySelector("[data-file-state]")?.getAttribute("data-file-state")).toBe("offline");
	}, 20_000);

	it("re-resolves parent root and discovers main.typ + figures when an offline Typst subfile reconnects", async () => {
		const { store, files, textFiles } = await mountTypstFolder({ openPath: SEC_PATH, offlineBeforeOpen: true });
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		// Offline edit on parts/sec.typ before reconnecting.
		act(() => {
			store.editDocument(`file:${SEC_PATH}`, `${SEC_TYP}Offline addition.\n`);
		});
		const before = compiledInputs.length;
		const compiledSection = () => {
			const sec = compiledInputs.at(-1)!.files.find((f) => f.path === "parts/sec.typ");
			return sec && "text" in sec.content ? sec.content.text : undefined;
		};

		// Reconnect node files: OpenFile must re-run resolveFolderRoot, discover parent ROOT with main.typ + fig/plot.png, and keep offline edit.
		await act(async () => {
			await store.setFiles(files);
		});
		await waitFor(
			() => {
				expect(compiledInputs.length).toBeGreaterThan(before);
				expect(compiledInputs.at(-1)!.main).toBe("main.typ");
				const img = compiledInputs.at(-1)!.files.find((f) => f.path === "fig/plot.png");
				expect(img && "bytes" in img.content ? Array.from(img.content.bytes) : null).toEqual(Array.from(PNG_V1));
				// The branch of the offline words is not known: they wait for a choice, and the preview shows and names the disk version.
				expect(compiledSection()).toBe(SEC_TYP);
				expect(document.querySelector("[data-preview-waiting]")?.textContent).toContain("parts/sec.typ waits for your choice");
			},
			{ timeout: 10_000 },
		);
		expect(document.querySelector('[data-typst-file="main.typ"]')).toBeTruthy();
		expect(document.querySelector('[data-typst-file="fig/plot.png"]')).toBeTruthy();
		const typed = `${SEC_TYP}Offline addition.\n`;
		expect((store.tab(`file:${SEC_PATH}`) as FileTab).body).toMatchObject({ kind: "text", text: typed, saved: SEC_TYP });
		expect(textFiles.get(SEC_PATH)).toBe(SEC_TYP);

		// Use mine: the offline words are on the disk and in the preview, and nothing waits any more.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-disk-overwrite]")!);
		await waitFor(
			() => {
				expect(textFiles.get(SEC_PATH)).toBe(typed);
				expect(compiledSection()).toBe(typed);
				expect(document.querySelector("[data-preview-waiting]")).toBeNull();
			},
			{ timeout: 10_000 },
		);
	}, 20_000);

	it("keeps the problems counter and list working when the first error has no place but a later error does", async () => {
		const line2Start = SEC_TYP.indexOf("Hello");
		nextCompileResult = () => ({
			ok: false,
			pages: [],
			diagnostics: [
				{ severity: "error", message: "fig/plot.png could not be loaded", hints: [] },
				{
					severity: "error",
					message: "unknown variable: bar",
					hints: [],
					place: { path: "parts/sec.typ", start: line2Start, end: line2Start + 5 },
				},
			],
			milliseconds: 3,
		});
		await mountTypstFolder({ openPath: MAIN_PATH });
		const counter = await waitFor(
			() => {
				const btn = document.querySelector<HTMLButtonElement>("[data-problem-counts]");
				expect(btn).toBeTruthy();
				expect(btn!.querySelector("[data-problem-errors]")?.textContent).toBe("2");
				return btn!;
			},
			{ timeout: 10_000 },
		);
		expect(document.querySelector('[data-typst-status="ready"] [role="status"]')?.textContent).toBe("Compile failed");
		fireEvent.click(counter);
		const row = await waitFor(() => {
			const found = [...document.querySelectorAll<HTMLButtonElement>("[data-problems] li button")].find((item) =>
				item.textContent?.includes("unknown variable: bar"),
			);
			if (!found) throw new Error("problem row missing");
			return found;
		});
		fireEvent.click(row);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("parts/sec.typ"));
	}, 20_000);

	it("makes the editor read-only when main.typ is deleted on disk and offers Write it again", async () => {
		const { store, textFiles, emitDirChange } = await mountTypstFolder();
		await waitFor(() => expect(monaco.editor.getEditors().length).toBeGreaterThan(0), { timeout: 10_000 });

		// Make main.typ dirty so it stays visible when deleted on disk.
		act(() => {
			store.editDocument(`file:${MAIN_PATH}`, `${MAIN_TYP}// unsaved note\n`);
		});
		textFiles.delete(MAIN_PATH);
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
		expect(bar.textContent).toContain("main.typ was deleted or renamed on Mac Studio. Nothing is saved.");
		const writeAgain = bar.querySelector<HTMLButtonElement>("[data-disk-overwrite]");
		expect(writeAgain?.textContent).toBe("Write it again");

		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(true);
		expect(editor.getOption(monaco.editor.EditorOption.domReadOnly)).toBe(true);

		// Clicking "Write it again" restores the file and makes the editor writable again.
		fireEvent.click(writeAgain!);
		await waitFor(() => expect(textFiles.get(MAIN_PATH)).toContain("// unsaved note\n"), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-disk-change="deleted"]')).toBeNull());
		expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(false);
	}, 20_000);

	it("stays on the gone file's name without switching files on branch switch, offers other files, and restores the caret when it returns", async () => {
		const { textFiles, setBranch, emitDirChange } = await mountTypstFolder({ openPath: MAIN_PATH });
		await waitFor(() => expect(document.querySelector('[data-typst-file="parts/sec.typ"]')).toBeTruthy(), { timeout: 10_000 });

		// Switch to sibling parts/sec.typ and place caret on line 2, column 7.
		fireEvent.click(document.querySelector<HTMLButtonElement>('[data-typst-file="parts/sec.typ"] button')!);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("parts/sec.typ"));
		const editorBefore = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		act(() => {
			editorBefore.setPosition({ lineNumber: 2, column: 7 });
		});
		expect(editorBefore.getPosition()).toEqual({ lineNumber: 2, column: 7 });

		// Branch switch removes parts/sec.typ while clean.
		setBranch("feature-clean");
		textFiles.delete(SEC_PATH);
		act(() => {
			emitDirChange(`${ROOT}/parts`);
			emitDirChange(ROOT);
		});

		// Must stay on parts/sec.typ, show branch message, mount NO writable editor, and offer main.typ.
		const absentView = await waitFor(
			() => {
				const el = document.querySelector<HTMLElement>('[data-absent-file="parts/sec.typ"]');
				expect(el).toBeTruthy();
				return el!;
			},
			{ timeout: 10_000 },
		);
		expect(document.querySelector("[data-file-path]")?.textContent).toContain("parts/sec.typ");
		expect(document.querySelector("[data-file-bar]")?.textContent).toContain("feature-clean");
		expect(document.querySelector("[data-file-state]")).toBeNull();
		expect(absentView.textContent).toContain("This file is not on the branch feature-clean.");
		expect(document.querySelector("[data-source-editor]")).toBeNull();
		expect(document.querySelector('[data-absent-open="main.typ"]')).toBeTruthy();

		// Switching to another branch while still absent updates the branch name live.
		setBranch("feature-other");
		act(() => {
			emitDirChange(ROOT);
		});
		await waitFor(() => expect(absentView.textContent).toContain("This file is not on the branch feature-other."), { timeout: 10_000 });
		expect(document.querySelector("[data-file-bar]")?.textContent).toContain("feature-other");

		// Branch switches back: parts/sec.typ returns with its caret and branch name restored!
		setBranch("main");
		textFiles.set(SEC_PATH, SEC_TYP);
		act(() => {
			emitDirChange(`${ROOT}/parts`);
			emitDirChange(ROOT);
		});

		await waitFor(() => expect(document.querySelector("[data-absent-file]")).toBeNull(), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-source-editor]")).toBeTruthy(), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-file-bar]")?.textContent).toContain("Mac Studio/main/"));
		expect(document.querySelector("[data-file-state]")?.textContent).toBe("Saved on Mac Studio");
		const editorAfter = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		await waitFor(() => expect(editorAfter.getPosition()).toEqual({ lineNumber: 2, column: 7 }));
		expect(textFiles.get(SEC_PATH)).toBe(SEC_TYP);

		// Delete again and explicitly click the offered other file button to switch to main.typ.
		setBranch("feature-clean");
		textFiles.delete(SEC_PATH);
		act(() => {
			emitDirChange(`${ROOT}/parts`);
			emitDirChange(ROOT);
		});
		const openMain = await waitFor(
			() => {
				const btn = document.querySelector<HTMLButtonElement>('[data-absent-open="main.typ"]');
				expect(btn).toBeTruthy();
				return btn!;
			},
			{ timeout: 10_000 },
		);
		fireEvent.click(openMain);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("main.typ"));
		expect(document.querySelector("[data-absent-file]")).toBeNull();
	}, 20_000);

	it("offers Save PDF… in the More menu for Typst folders (including subfiles), downloads the last good PDF without writing to the repo, and reports errors", async () => {
		const downloads: Array<{ filename: string; text: string }> = [];
		const downloadSpy = vi.spyOn(transfer, "downloadBlob").mockImplementation((blob, filename) => {
			void blob.text().then((text) => downloads.push({ filename, text }));
		});
		const { store } = await mountTypstFolder({ openPath: SEC_PATH });
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThanOrEqual(1), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector('[data-typst-status="ready"] [role="status"]')?.textContent).toBe("Up to date"), {
			timeout: 10_000,
		});

		// 1. Up to date on a subfile: Save PDF… downloads main.pdf via browser download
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
		expect(downloads[0]).toEqual({ filename: "main.pdf", text: "%PDF" });

		// 2. Subsequent error: stays enabled with error/last good hint and downloads last good main.pdf
		nextCompileResult = () => ({
			ok: false,
			pages: [],
			diagnostics: [{ severity: "error", message: "unknown variable: oops", hints: [] }],
			milliseconds: 2,
		});
		const beforeErr = compiledInputs.length;
		act(() => {
			store.editDocument(`file:${SEC_PATH}`, `${SEC_TYP}#oops\n`);
		});
		await waitFor(() => expect(compiledInputs.length).toBeGreaterThan(beforeErr), { timeout: 10_000 });
		await waitFor(() => expect(document.querySelector("[data-problem-errors]")?.textContent).toBe("1"), {
			timeout: 10_000,
		});
		await waitFor(
			() => expect(document.querySelector('[data-typst-status="ready"] [role="status"]')?.textContent).toBe("Last good preview"),
			{
				timeout: 10_000,
			},
		);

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
		await waitFor(() => expect(downloads).toHaveLength(2));
		expect(downloads[1]).toEqual({ filename: "main.pdf", text: "%PDF" });

		// 3. Initial compile failure: disabled and reports error
		cleanup();
		await mountTypstFolder({ openPath: MAIN_PATH });
		await waitFor(() => expect(document.querySelector("[data-problem-errors]")?.textContent).toBe("1"), {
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
