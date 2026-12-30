// @vitest-environment jsdom
import { resolveFileAnchor, sourceFiles } from "@pika/docs-source";
import { isSafeId, LIMITS } from "@pika/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createFolderSession, isFolderSession, resolveFolderRoot } from "../src/documents/files/folder";
import { SourceChanges } from "../src/documents/files/sourceChanges";
import { NodeRequestError } from "../src/nodes/channel";
import type { NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { SAVE_PAUSE_MS } from "../src/nodes/document-sync";
import { afterOtherEdit, documentModeOf, isDocumentPath } from "../src/nodes/document-text";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";

interface FakeDiskEntry {
	encoding: "utf8" | "base64";
	data: string;
	tooLarge?: boolean;
	mtimeMs: number;
}

class FakeRepo {
	files = new Map<string, FakeDiskEntry>();
	head = new Map<string, string>();
	hiddenFromList = new Set<string>();
	readDelayMs = new Map<string, number>();
	emitDirOnWrite = false;
	supportReadDir = true;
	branch = "main";
	truncated = false;
	watchLimit = 64;
	watches = new Map<string, string>(); // watchId -> path
	watchCalls: string[] = [];
	gitStatusCalls: string[] = [];
	writes: { path: string; data: string }[] = [];
	#nextWatch = 0;
	#listeners = new Set<(event: NodeEvent) => void>();

	put(path: string, data: string, options: { encoding?: "utf8" | "base64"; tooLarge?: boolean; head?: string } = {}): void {
		const prev = this.files.get(path);
		this.files.set(path, {
			encoding: options.encoding ?? "utf8",
			data,
			...(options.tooLarge ? { tooLarge: true } : {}),
			mtimeMs: (prev?.mtimeMs ?? 0) + 1,
		});
		if (options.head !== undefined) this.head.set(path, options.head);
	}

	remove(path: string): void {
		this.files.delete(path);
	}

	emitDirChange(dir: string, kind: "change" | "rename" | "gone" = "change"): void {
		for (const [watchId, watchedPath] of this.watches) {
			if (watchedPath === dir) {
				for (const listener of this.#listeners) {
					listener({ type: "fs.changed", watch: watchId, path: dir, kind });
				}
			}
		}
	}

	connect(): NodeFiles {
		return new NodeFiles(
			{
				request: async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
					if (type === "fs.list") {
						const { root } = params as Requests["fs.list"];
						const prefix = root === "/" ? "/" : `${root}/`;
						const paths: string[] = [];
						for (const abs of this.files.keys()) {
							if (!abs.startsWith(prefix)) continue;
							const rel = abs.slice(prefix.length);
							if (!this.hiddenFromList.has(rel)) paths.push(rel);
						}
						paths.sort();
						return { paths, truncated: this.truncated } as Results[K];
					}
					if (type === "fs.readDir") {
						if (!this.supportReadDir) return {} as Results[K];
						const { path } = params as Requests["fs.readDir"];
						const prefix = path === "/" ? "/" : `${path}/`;
						const entries: { name: string; kind: "file" | "dir"; size: number; mtimeMs: number }[] = [];
						const seenDirs = new Set<string>();
						for (const [abs, entry] of this.files) {
							if (!abs.startsWith(prefix)) continue;
							const rest = abs.slice(prefix.length);
							const slash = rest.indexOf("/");
							if (slash < 0) {
								entries.push({ name: rest, kind: "file", size: entry.data.length, mtimeMs: entry.mtimeMs });
							} else {
								const dir = rest.slice(0, slash);
								if (!seenDirs.has(dir)) {
									seenDirs.add(dir);
									entries.push({ name: dir, kind: "dir", size: 0, mtimeMs: 1 });
								}
							}
						}
						return { entries, truncated: false } as unknown as Results[K];
					}
					if (type === "fs.read") {
						const { path } = params as Requests["fs.read"];
						const delayMs = this.readDelayMs.get(path);
						if (delayMs) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
						const entry = this.files.get(path);
						if (!entry) throw new NodeRequestError({ code: "not_found", message: `not found: ${path}` });
						if (entry.tooLarge) throw new NodeRequestError({ code: "too_large", message: `too large: ${path}` });
						return {
							encoding: entry.encoding,
							data: entry.data,
							stat: {
								size: entry.data.length,
								mtimeMs: entry.mtimeMs,
								ctimeMs: entry.mtimeMs,
								hash: `h:${entry.data.length}:${entry.mtimeMs}:${entry.data.slice(0, 64)}`,
							},
						} as Results[K];
					}
					if (type === "fs.write") {
						const req = params as Requests["fs.write"];
						const prev = this.files.get(req.path);
						const mtimeMs = (prev?.mtimeMs ?? 0) + 1;
						this.files.set(req.path, { encoding: "utf8", data: req.data, mtimeMs });
						this.writes.push({ path: req.path, data: req.data });
						if (this.emitDirOnWrite) {
							const dir = req.path.slice(0, Math.max(1, req.path.lastIndexOf("/")));
							this.emitDirChange(dir);
						}
						return {
							stat: {
								size: req.data.length,
								mtimeMs,
								ctimeMs: mtimeMs,
								hash: `h:${req.data.length}:${mtimeMs}:${req.data.slice(0, 64)}`,
							},
						} as Results[K];
					}
					if (type === "fs.watch") {
						const { path } = params as Requests["fs.watch"];
						this.watchCalls.push(path);
						if (this.watches.size >= this.watchLimit) throw new NodeRequestError({ code: "limit", message: "watch limit" });
						const watch = `w-${++this.#nextWatch}`;
						this.watches.set(watch, path);
						return { watch } as Results[K];
					}
					if (type === "fs.unwatch") {
						const { watch } = params as Requests["fs.unwatch"];
						this.watches.delete(watch);
						return {} as Results[K];
					}
					if (type === "git.status") {
						const { root } = params as Requests["git.status"];
						this.gitStatusCalls.push(root);
						return { top: "/repo", branch: this.branch, entries: [], truncated: false } as unknown as Results[K];
					}
					if (type === "fs.gitShow") {
						const { path } = params as Requests["fs.gitShow"];
						const text = this.head.get(path);
						if (text === undefined) throw new NodeRequestError({ code: "not_found", message: "no head" });
						return { encoding: "utf8", data: text } as Results[K];
					}
					return {} as Results[K];
				},
				onEvent: (listener) => {
					this.#listeners.add(listener);
					return () => this.#listeners.delete(listener);
				},
			},
			{ safeWrite: true },
		);
	}
}

const flushAsync = async (ms = 0) => {
	await vi.advanceTimersByTimeAsync(ms);
};

describe("documentModeOf and isDocumentPath", () => {
	it("classifies Markdown as text, TeX as latex, and ignores other files", () => {
		expect(documentModeOf("/repo/README.md")).toBe("text");
		expect(documentModeOf("/repo/notes.MARKDOWN")).toBe("text");
		expect(documentModeOf("/repo/paper/main.tex")).toBe("latex");
		expect(documentModeOf("/repo/paper/MAIN.TEX")).toBe("latex");
		expect(documentModeOf("/repo/src/index.ts")).toBeUndefined();
		expect(documentModeOf("/repo/paper/main.pdf")).toBeUndefined();
		expect(isDocumentPath("/repo/paper/main.tex")).toBe(true);
		expect(isDocumentPath("/repo/src/index.ts")).toBe(false);
	});
});

describe("EditorStore ref-counted folder holds", () => {
	let repo: FakeRepo;
	let store: EditorStore;

	beforeEach(async () => {
		vi.useFakeTimers();
		repo = new FakeRepo();
		store = new EditorStore({ maxHydratedTabs: 16 });
		await store.setFiles(repo.connect());
	});

	afterEach(() => {
		store.dispose();
		vi.useRealTimers();
	});

	it("keeps 25 held folder tabs from evicting unpinned code tabs and closes non-workspace tabs on release", async () => {
		const codePaths = Array.from({ length: 10 }, (_, i) => `/repo/src/file-${i}.ts`);
		const folderPaths = Array.from({ length: 25 }, (_, i) => `/repo/paper/sec-${i}.tex`);
		for (const p of [...codePaths, ...folderPaths]) repo.put(p, `content of ${p}\n`);

		for (const p of codePaths) await store.open(p);
		store.setWorkspaceKeys(new Set(codePaths.map((p) => `file:${p}`)));

		const ownerA = {};
		const ownerB = {};
		const folderKeys = folderPaths.map((p) => `file:${p}`);
		store.holdKeys(ownerA, folderKeys);
		for (const p of folderPaths) await store.open(p, { externalWatch: true });

		// All 10 code tabs AND all 25 folder tabs stay hydrated; none of the folder tabs registered per-file watches.
		expect(store.getSnapshot().tabs).toHaveLength(35);
		for (const p of codePaths) expect(store.tab(`file:${p}`)).toBeDefined();
		for (const p of folderPaths) expect(store.tab(`file:${p}`)).toBeDefined();
		expect(repo.watchCalls.filter((p) => p.endsWith(".tex"))).toHaveLength(0);

		// Ref-counting: second owner holds the first 3 folder tabs too.
		store.holdKeys(ownerB, folderKeys.slice(0, 3));
		store.releaseHolds(ownerA);

		// First 3 remain open (held by ownerB), remaining 22 closed immediately, all 10 code tabs untouched.
		expect(store.getSnapshot().tabs).toHaveLength(13);
		for (const key of folderKeys.slice(0, 3)) expect(store.tab(key)).toBeDefined();
		for (const key of folderKeys.slice(3)) expect(store.tab(key)).toBeUndefined();

		store.releaseHolds(ownerB);
		expect(store.getSnapshot().tabs).toHaveLength(10);
		for (const key of folderKeys) expect(store.tab(key)).toBeUndefined();
	});

	it("tracks dirty held siblings per folder owner without bleeding across unrelated folders", async () => {
		repo.put("/repo/paperA/main.tex", "\\documentclass{article}\n");
		repo.put("/repo/paperA/intro.tex", "intro A\n");
		repo.put("/repo/paperB/main.tex", "\\documentclass{article}\n");
		repo.put("/repo/paperB/intro.tex", "intro B\n");

		const ownerA = {};
		const ownerB = {};
		store.holdKeys(ownerA, ["file:/repo/paperA/main.tex", "file:/repo/paperA/intro.tex"]);
		store.holdKeys(ownerB, ["file:/repo/paperB/main.tex", "file:/repo/paperB/intro.tex"]);
		for (const p of ["/repo/paperA/main.tex", "/repo/paperA/intro.tex", "/repo/paperB/main.tex", "/repo/paperB/intro.tex"]) {
			await store.open(p, { externalWatch: true });
			store.openDocument(`file:${p}`, { externalWatch: true });
		}

		store.editDocument("file:/repo/paperA/intro.tex", "intro A edited\n");
		expect(store.hasDirtyHeldTabs("file:/repo/paperA/main.tex")).toBe(true);
		expect(store.dirtyHeldTabs("file:/repo/paperA/main.tex").map((t) => t.path)).toEqual(["/repo/paperA/intro.tex"]);
		expect(store.hasDirtyHeldTabs("file:/repo/paperB/main.tex")).toBe(false);
	});
});

describe("resolveFolderRoot", () => {
	it("walks up to ancestor main.tex when opening a subfile and ignores commented documentclass", async () => {
		const repo = new FakeRepo();
		repo.put("/repo/paper/main.tex", "\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n");
		repo.put("/repo/paper/sections/intro.tex", "% \\documentclass{article}\n\\section{Intro}\nHello.\n");
		const files = repo.connect();

		const fromSub = await resolveFolderRoot(files, "/repo/paper/sections/intro.tex", "/repo");
		expect(fromSub.root).toBe("/repo/paper");
		expect(fromSub.mainPath).toBe("main.tex");
		expect(fromSub.openedRelPath).toBe("sections/intro.tex");

		const fromMain = await resolveFolderRoot(files, "/repo/paper/main.tex", "/repo");
		expect(fromMain.root).toBe("/repo/paper");
		expect(fromMain.mainPath).toBe("main.tex");
		expect(fromMain.openedRelPath).toBe("main.tex");
	});
});

describe("createFolderSession", () => {
	let repo: FakeRepo;
	let store: EditorStore;
	let files: NodeFiles;

	beforeEach(async () => {
		vi.useFakeTimers();
		repo = new FakeRepo();
		store = new EditorStore();
		files = repo.connect();
		await store.setFiles(files);
	});

	afterEach(() => {
		store.dispose();
		vi.useRealTimers();
	});

	it("watches unique directories instead of individual files and tracks added and removed files", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}\nMain\n\\end{document}\n");
		for (let i = 0; i < 10; i++) repo.put(`${root}/sections/s${i}.tex`, `Section ${i}\n`);
		repo.put(`${root}/figures/plot.pdf`, "JVBERi0xLjQ=", { encoding: "base64" });
		repo.put(`${root}/main.aux`, "aux ignored\n");

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const resolved = await resolveFolderRoot(files, `${root}/main.tex`, "/repo", store);
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: resolved.root,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
			truncated: resolved.listed.truncated,
		});
		await flushAsync(10);

		expect(isFolderSession(session)).toBe(true);
		expect(isSafeId(session.compile.compileId)).toBe(true);
		expect(session.compile.compileId.length).toBeLessThanOrEqual(64);
		// Only unique parent dirs watched (root, sections, figures), NOT 10 per-file `.tex` watches!
		const watchedPaths = [...repo.watches.values()].sort();
		expect(watchedPaths.filter((p) => p.endsWith(".tex"))).toEqual([`${root}/main.tex`]);
		expect(watchedPaths).toContain(root);
		expect(watchedPaths).toContain(`${root}/sections`);

		// Build output skipped; text files and figure placeholder present.
		const paths = sourceFiles(session.doc).map((f) => f.path);
		expect(paths).toContain("main.tex");
		expect(paths).toContain("sections/s0.tex");
		expect(paths).toContain("figures/plot.pdf");
		expect(paths).not.toContain("main.aux");

		// Add a new file on disk and trigger dir watch.
		repo.put(`${root}/sections/new.tex`, "\\section{New}\n");
		repo.emitDirChange(`${root}/sections`);
		await flushAsync(200);
		expect(sourceFiles(session.doc).some((f) => f.path === "sections/new.tex")).toBe(true);

		// Remove a clean sibling file on disk -> verified gone via HALFWAY_MS, then dropped from Y.Doc and tab closed.
		repo.remove(`${root}/sections/s9.tex`);
		repo.emitDirChange(`${root}/sections`);
		await flushAsync(350);
		expect(sourceFiles(session.doc).some((f) => f.path === "sections/s9.tex")).toBe(false);
		expect(store.tab(`file:${root}/sections/s9.tex`)).toBeUndefined();

		session.close();
	});

	it("keeps a dirty deleted sibling in Y.Doc, attentionTabs, and folderNotice while the folder stays usable", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n");
		repo.put(`${root}/sections/intro.tex`, "Original intro\n");

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(10);

		// Make sibling dirty.
		const introEntry = session.entryByPath("sections/intro.tex")!;
		const introText = sourceFiles(session.doc).find((f) => f.id === introEntry.id)!.text!;
		session.doc.transact(() => introText.insert(introText.length, "Unsaved sentence.\n"), session.localOrigin);
		expect(isDirty(store.tab(introEntry.key)!)).toBe(true);
		expect(session.dirty.get()).toBe(true);

		// Delete sibling on disk while dirty.
		repo.remove(`${root}/sections/intro.tex`);
		const pendingRefresh = session.refresh();
		await flushAsync(200);
		await pendingRefresh;

		expect(sourceFiles(session.doc).some((f) => f.path === "sections/intro.tex")).toBe(true);
		expect(session.attentionTabs.get().some((item) => item.path === "sections/intro.tex")).toBe(true);
		expect(session.folderNotice.get()).toContain("sections/intro.tex was deleted or renamed on disk");
		expect((store.tab(introEntry.key) as FileTab).disk).toEqual({ kind: "deleted" });

		// Editing main.tex still works and saves cleanly.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		session.doc.transact(() => mainText.insert(mainText.length, "% ok\n"), session.localOrigin);
		await flushAsync(SAVE_PAUSE_MS + 100);
		expect(repo.files.get(`${root}/main.tex`)?.data).toContain("% ok\n");

		session.close();
	});

	it("handles a 10-file branch switch burst with 1 git.status call, 1 debounced compile, and 0 saves", async () => {
		const root = "/repo/paper";
		const rels = ["main.tex", ...Array.from({ length: 9 }, (_, i) => `sections/ch${i}.tex`)];
		for (const rel of rels) {
			const content = rel === "main.tex" ? "\\documentclass{article}\n\\begin{document}\nV1\n\\end{document}\n" : `Chapter ${rel} V1\n`;
			repo.put(`${root}/${rel}`, content, { head: content });
		}

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: rels,
		});
		await flushAsync(500);

		// Reset counters after initial load.
		repo.gitStatusCalls = [];
		repo.writes = [];

		let debouncedCompiles = 0;
		let compileTimer: ReturnType<typeof setTimeout> | undefined;
		session.doc.getMap("files").observeDeep(() => {
			clearTimeout(compileTimer);
			compileTimer = setTimeout(() => {
				debouncedCompiles++;
			}, 300);
		});

		// Simulate git checkout switching branch and updating all 10 files simultaneously.
		repo.branch = "feature";
		for (const rel of rels) {
			const v2 = rel === "main.tex" ? "\\documentclass{article}\n\\begin{document}\nV2\n\\end{document}\n" : `Chapter ${rel} V2\n`;
			repo.put(`${root}/${rel}`, v2, { head: v2 });
		}

		await session.refresh();
		expect(repo.writes).toHaveLength(0);

		// Wait for CHECKOUT_MS (400ms) and 300ms compile debounce: 1 git.status, 1 debounced compile, 0 saves!
		await flushAsync(500);
		expect(debouncedCompiles).toBe(1);
		expect(repo.gitStatusCalls).toHaveLength(1);
		expect(repo.writes).toHaveLength(0);
		expect(session.changes.get()).toHaveLength(0);

		// All 10 files in Y.Doc have V2 content.
		for (const file of sourceFiles(session.doc)) {
			expect(file.text?.toString()).toContain("V2");
		}

		session.close();
	});

	it("shares one Y.UndoManager across files, supports Keep-as-undo, and isolates per-file CHOICE steps", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nAlpha\n");
		repo.put(`${root}/sections/intro.tex`, "Beta line one\nBeta line two\n");

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(50);

		const mainFile = sourceFiles(session.doc).find((f) => f.path === "main.tex")!;
		const introFile = sourceFiles(session.doc).find((f) => f.path === "sections/intro.tex")!;

		// Type in file A, then stopCapturing (switching file), then type in file B.
		session.doc.transact(() => mainFile.text!.insert(mainFile.text!.length, "EditA\n"), session.localOrigin);
		session.undo.stopCapturing();
		session.doc.transact(() => introFile.text!.insert(introFile.text!.length, "EditB\n"), session.localOrigin);

		expect(mainFile.text!.toString()).toContain("EditA");
		expect(introFile.text!.toString()).toContain("EditB");

		// Cmd+Z undoes file B first, then file A.
		session.undoStep("undo");
		expect(introFile.text!.toString()).not.toContain("EditB");
		expect(mainFile.text!.toString()).toContain("EditA");

		session.undoStep("undo");
		expect(mainFile.text!.toString()).not.toContain("EditA");

		session.undoStep("redo");
		expect(mainFile.text!.toString()).toContain("EditA");

		// Save cleanly before testing external edits + Keep-as-undo + per-file Revert.
		await session.saveAll();

		// External edits arrive in BOTH files (including a pure deletion in intro.tex).
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nAlpha changed\nEditA\n");
		repo.put(`${root}/sections/intro.tex`, "Beta line one\n");
		await session.refresh();
		await flushAsync(50);

		const pending = session.changes.get();
		expect(pending).toHaveLength(2);
		const introChange = pending.find((c) => c.edits?.[0]?.label.startsWith("sections/intro.tex"));
		expect(introChange).toBeDefined();
		// Pure deletion anchor is widened to >=1 char so Monaco renders `.doc-mark-change`.
		const resolvedDeletionAnchor = resolveFileAnchor(session.doc, introChange!.anchors[0]!);
		expect(resolvedDeletionAnchor).not.toBeNull();
		expect(resolvedDeletionAnchor!.to).toBeGreaterThan(resolvedDeletionAnchor!.from);

		// Keep marks on main.tex; undo after Keep takes back the last text edit (EditA), not the mark.
		const mainChange = pending.find((c) => c.edits?.[0]?.label.startsWith("main.tex"))!;
		session.keepChange(mainChange.id);
		expect(session.changes.get().some((c) => c.id === mainChange.id)).toBe(false);

		session.undoStep("undo");
		expect(session.changes.get().some((c) => c.id === mainChange.id)).toBe(false);
		expect(mainFile.text!.toString()).not.toContain("EditA");
		session.undoStep("redo");
		expect(mainFile.text!.toString()).toContain("EditA");

		// Revert change on intro.tex restores deleted line and records CHOICE for intro.tex without colliding with main.tex.
		const mainKey = session.entryByPath("main.tex")!.key;
		const introKey = session.entryByPath("sections/intro.tex")!.key;
		const revertRes = await session.revertChange(introChange!.id);
		expect(revertRes).toEqual({ ok: true });
		expect(introFile.text!.toString()).toBe("Beta line one\nBeta line two\n");
		expect((store.tab(introKey) as FileTab).document!.step).toBe(1);
		expect((store.tab(mainKey) as FileTab).document!.step).toBe(0);

		// Undo of Revert in intro.tex does not affect main.tex.
		session.undoStep("undo");
		expect(introFile.text!.toString()).toBe("Beta line one\n");
		expect(mainFile.text!.toString()).toContain("Alpha changed");

		session.close();
	});

	it("preserves UTF-8 BOM, CRLF line endings, and Chinese paths byte-for-byte in overlays and saves", async () => {
		const root = "/repo/论文";
		const subRel = "章节/引言.tex";
		const rawInitial = "\uFEFF\\section{引言}\r\n第一行中文内容。\r\n第二行。\r\n";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\input{章节/引言}\n");
		repo.put(`${root}/${subRel}`, rawInitial);

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", subRel],
		});
		await flushAsync(50);

		const subFile = sourceFiles(session.doc).find((f) => f.path === subRel)!;
		expect(subFile.text!.toString()).toBe("\\section{引言}\n第一行中文内容。\n第二行。\n");

		session.doc.transact(() => {
			const idx = subFile.text!.toString().indexOf("第一行");
			subFile.text!.delete(idx, 3);
			subFile.text!.insert(idx, "修改后的第一行");
		}, session.localOrigin);

		const expectedDisk = "\uFEFF\\section{引言}\r\n修改后的第一行中文内容。\r\n第二行。\r\n";
		expect(session.compile.hasUnsavedOverlays()).toBe(true);
		const { overlays, warnings } = session.compile.overlays();
		expect(warnings).toEqual([]);
		expect(overlays).toEqual([{ path: subRel, text: expectedDisk }]);

		await session.saveAll();
		expect(repo.files.get(`${root}/${subRel}`)?.data).toBe(expectedDisk);
		expect(session.compile.hasUnsavedOverlays()).toBe(false);
		expect(session.dirty.get()).toBe(false);

		session.close();
	});

	it("surfaces non-silent warnings for >512 KiB, non-UTF-8, truncated list, and oversized overlays", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nHello\n");
		repo.put(`${root}/huge.tex`, "x", { tooLarge: true });
		repo.put(`${root}/latin1.tex`, "AQID", { encoding: "base64" });
		repo.truncated = true;

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "huge.tex", "latin1.tex"],
			truncated: true,
		});
		await flushAsync(50);

		const warnings = session.compile.folderWarnings();
		expect(warnings.some((w) => w.path === "huge.tex" && w.message.includes("512 KiB"))).toBe(true);
		expect(warnings.some((w) => w.path === "latin1.tex" && w.message.includes("UTF-8"))).toBe(true);
		expect(warnings.some((w) => w.message.includes("too many files"))).toBe(true);

		// Make main.tex dirty with >512 KiB UTF-8 content -> overlay warning, never silent.
		const mainFile = sourceFiles(session.doc).find((f) => f.id === "main")!;
		session.doc.transact(
			() => mainFile.text!.insert(mainFile.text!.length, "中".repeat(Math.ceil(LIMITS.maxReadBytes / 3) + 10)),
			session.localOrigin,
		);
		const overlayRes = session.compile.overlays();
		expect(overlayRes.overlays).toEqual([]);
		expect(overlayRes.warnings).toHaveLength(1);
		expect(overlayRes.warnings[0]).toContain("512 KiB");

		session.close();
	});

	it("caps directory watches at 16 and warns when subdirectories or watch limits are exceeded", async () => {
		const root = "/repo/manydirs";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n");
		const paths = ["main.tex"];
		for (let i = 0; i < 20; i++) {
			const rel = `d${String(i).padStart(2, "0")}/part.tex`;
			repo.put(`${root}/${rel}`, `Part ${i}\n`);
			paths.push(rel);
		}
		repo.watchLimit = 5;

		await store.open(`${root}/main.tex`);
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: paths,
		});
		await flushAsync(50);

		const warnings = session.compile.folderWarnings();
		expect(warnings.some((w) => w.message.includes("more than 16 subdirectories"))).toBe(true);
		expect(warnings.some((w) => w.message.includes("watch limit"))).toBe(true);
		// Never exceeds 16 directory watches (and respects watchLimit).
		expect(repo.watches.size).toBeLessThanOrEqual(5);

		session.close();
	});

	it("re-arms per-file watches on workspace-open tabs when a folder session closes (e.g. Open as code)", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nInitial\n");
		repo.put(`${root}/sections/intro.tex`, "Intro\n");

		// Open main.tex AND a sibling as workspace tabs; simulate sibling opened initially via externalWatch.
		await store.open(`${root}/main.tex`);
		await store.open(`${root}/sections/intro.tex`, { externalWatch: true });
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`, `file:${root}/sections/intro.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(50);

		// Sibling had no per-file watch while held by the folder.
		expect([...repo.watches.values()].includes(`${root}/sections/intro.tex`)).toBe(false);

		// Closing the folder (e.g. switching to Code view) releases holds, clears externalWatch, and re-arms per-file watch.
		session.close();
		await flushAsync(10);
		expect([...repo.watches.values()]).toContain(`${root}/sections/intro.tex`);

		// Subsequent external edit on the workspace-open sibling is observed via its re-armed per-file watch.
		repo.put(`${root}/sections/intro.tex`, "Intro updated after code view\n");
		repo.emitDirChange(`${root}/sections/intro.tex`);
		await flushAsync(50);
		const updated = store.tab(`file:${root}/sections/intro.tex`) as FileTab;
		expect(updated.body.kind === "text" && updated.body.text).toBe("Intro updated after code view\n");
	});

	it("sets disk.deleted on the opened workspace tab when it is deleted on disk while clean", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nMain\n");
		repo.put(`${root}/sections/intro.tex`, "Intro\n");

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(50);

		// Delete main.tex on disk while clean and refresh.
		repo.remove(`${root}/main.tex`);
		const pendingRefresh = session.refresh();
		await flushAsync(200);
		await pendingRefresh;

		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "main.tex")).toBe(true);
		expect(session.activeTab.get()?.disk).toEqual({ kind: "deleted" });

		session.close();
	});

	it("clears composition holds on tracked sibling tabs when the folder session closes", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\nMain\n");
		repo.put(`${root}/sections/intro.tex`, "Intro\n");

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`, `file:${root}/sections/intro.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(50);

		const introKey = `file:${root}/sections/intro.tex`;
		store.holdDocument(introKey, true);
		expect(store.documentComposing(introKey)).toBe(true);

		session.close();
		expect(store.documentComposing(introKey)).toBe(false);
	});

	it.each([30, 200])(
		"Bug #1: delivers an agent edit to main.tex immediately even while another sibling read takes %dms",
		async (delayMs) => {
			const root = "/repo";
			const initialMain =
				"\\documentclass{article}\n\\begin{document}\nFirst paragraph.\n\nSecond paragraph.\n\\input{b}\n\\end{document}\n";
			repo.put(`${root}/main.tex`, initialMain);
			repo.put(`${root}/b.tex`, "Chapter b.\n");
			repo.emitDirOnWrite = true;

			await store.open(`${root}/main.tex`);
			store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
			const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
			const session = createFolderSession(store, mainTab, {
				modeType: "latex",
				root,
				mainPath: "main.tex",
				openedRelPath: "main.tex",
				initialPaths: ["main.tex", "b.tex"],
			});
			await flushAsync(500);

			repo.readDelayMs.set(`${root}/b.tex`, delayMs);
			// Agent edits paragraph 1 on disk and triggers dir watch.
			repo.put(`${root}/main.tex`, initialMain.replace("First paragraph.", "AGENT paragraph."));
			repo.emitDirChange(root);

			// Advance past 150ms dir-watch debounce while b.tex is still mid-read!
			await flushAsync(150 + Math.max(1, Math.floor(delayMs / 2)));

			const mainText = sourceFiles(session.doc).find((f) => f.path === "main.tex")!.text!;
			expect(mainText.toString()).toContain("AGENT paragraph.");

			// Owner types in paragraph 2 while b.tex is still reading.
			const idx = mainText.toString().indexOf("Second paragraph.");
			session.doc.transact(() => {
				mainText.delete(idx, "Second paragraph.".length);
				mainText.insert(idx, "Second paragraph. Mine.");
			}, session.localOrigin);

			await flushAsync(6_000);
			const onDisk = repo.files.get(`${root}/main.tex`)!.data;
			expect(onDisk).toContain("AGENT paragraph.");
			expect(onDisk).toContain("Second paragraph. Mine.");
			expect((store.tab(`file:${root}/main.tex`) as FileTab).document!.marks).toHaveLength(1);
			expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toBeUndefined();

			session.close();
		},
	);

	it("Bug #2: keeps an opened git-ignored .tex file after autosave, dirty sibling edits, and truncated fs.list", async () => {
		const root = "/repo";
		repo.put(`${root}/draft.tex`, "\\documentclass{article}\n\\begin{document}Hi there.\\end{document}\n");
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}Main\\end{document}\n");
		repo.put(`${root}/b.tex`, "Chapter b.\n");
		repo.hiddenFromList.add("draft.tex");
		repo.emitDirOnWrite = true;

		await store.open(`${root}/draft.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/draft.tex`]));
		const resolved = await resolveFolderRoot(files, `${root}/draft.tex`, root, store);
		const draftTab = store.tab(`file:${root}/draft.tex`) as FileTab;
		const session = createFolderSession(store, draftTab, {
			modeType: "latex",
			root: resolved.root,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
		});
		await flushAsync(500);

		expect(sourceFiles(session.doc).some((f) => f.path === "draft.tex")).toBe(true);

		// Scenario B: edit git-ignored draft.tex and let autosave fire dir watch.
		const draftText = sourceFiles(session.doc).find((f) => f.path === "draft.tex")!.text!;
		const hiIdx = draftText.toString().indexOf("Hi");
		session.doc.transact(() => {
			draftText.delete(hiIdx, 2);
			draftText.insert(hiIdx, "Hello");
		}, session.localOrigin);
		await flushAsync(3_000);

		expect(sourceFiles(session.doc).some((f) => f.path === "draft.tex")).toBe(true);
		expect(repo.files.get(`${root}/draft.tex`)?.data).toContain("Hello");
		expect(session.activeTab.get()?.path).toBe(`${root}/draft.tex`);
		expect(session.undo.undoStack.length).toBeGreaterThan(0);
		expect(session.folderNotice.get()).toBeUndefined();

		// Scenario B2: draft.tex dirty while agent edits b.tex -> no false deleted notice, draft stays.
		const helloIdx = draftText.toString().indexOf("Hello");
		session.doc.transact(() => {
			draftText.delete(helloIdx, 5);
			draftText.insert(helloIdx, "Updated");
		}, session.localOrigin);
		repo.put(`${root}/b.tex`, "Chapter b.\ny");
		repo.emitDirChange(root);
		await flushAsync(300);
		expect(session.folderNotice.get()).toBeUndefined();
		await flushAsync(4_000);
		expect(sourceFiles(session.doc).some((f) => f.path === "draft.tex")).toBe(true);

		// Truncated fs.list omitting an existing tracked file b.tex -> keeps b.tex!
		repo.truncated = true;
		repo.hiddenFromList.add("b.tex");
		await session.refresh();
		await flushAsync(300);
		expect(sourceFiles(session.doc).some((f) => f.path === "b.tex")).toBe(true);

		session.close();
	});

	it("Bug #3: emits Y.Map change to trigger recompile when fig.pdf is replaced on disk, without false bumps on main.tex save", async () => {
		const root = "/repo";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}Hi\\end{document}\n");
		repo.put(`${root}/fig.pdf`, "v1", { encoding: "base64" });
		repo.emitDirOnWrite = true;

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "fig.pdf"],
		});
		await flushAsync(500);

		const initialAssetId = sourceFiles(session.doc).find((f) => f.path === "fig.pdf")?.asset?.id;
		let docEvents = 0;
		session.doc.getMap("files").observeDeep(() => {
			docEvents++;
		});

		// Replacing fig.pdf on disk and emitting dir change updates asset.id and fires observeDeep!
		repo.put(`${root}/fig.pdf`, "v2 replaced figure bytes", { encoding: "base64" });
		repo.emitDirChange(root);
		await flushAsync(500);

		const updatedAssetId = sourceFiles(session.doc).find((f) => f.path === "fig.pdf")?.asset?.id;
		expect(docEvents).toBeGreaterThanOrEqual(1);
		expect(updatedAssetId).not.toBe(initialAssetId);

		// Saving main.tex alone (without changing fig.pdf) must NOT falsely bump fig.pdf!
		const mainText = sourceFiles(session.doc).find((f) => f.path === "main.tex")!.text!;
		session.doc.transact(() => mainText.insert(mainText.length, "% comment\n"), session.localOrigin);
		await flushAsync(SAVE_PAUSE_MS + 500);
		expect(sourceFiles(session.doc).find((f) => f.path === "fig.pdf")?.asset?.id).toBe(updatedAssetId);

		// Also verify fallback versioning when `fs.readDir` is unavailable.
		repo.supportReadDir = false;
		const beforeFallback = sourceFiles(session.doc).find((f) => f.path === "fig.pdf")?.asset?.id;
		repo.put(`${root}/fig.pdf`, "v3 fallback", { encoding: "base64" });
		repo.emitDirChange(root);
		await flushAsync(500);
		expect(sourceFiles(session.doc).find((f) => f.path === "fig.pdf")?.asset?.id).not.toBe(beforeFallback);

		session.close();
	});

	it("restores main.tex and workspace-open sibling tabs when deleted files return on disk", async () => {
		const root = "/repo/paper";
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}V1\\end{document}\n");
		repo.put(`${root}/b.tex`, "Chapter b V1\n");

		await store.open(`${root}/main.tex`);
		await store.open(`${root}/b.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`, `file:${root}/b.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "b.tex"],
		});
		await flushAsync(50);

		// Delete both workspace-open files while clean and refresh -> both marked deleted and removed from Y.Doc.
		repo.remove(`${root}/main.tex`);
		repo.remove(`${root}/b.tex`);
		const delRefresh = session.refresh();
		await flushAsync(200);
		await delRefresh;

		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect((store.tab(`file:${root}/b.tex`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(sourceFiles(session.doc).some((f) => f.path === "main.tex")).toBe(false);
		expect(sourceFiles(session.doc).some((f) => f.path === "b.tex")).toBe(false);

		// Both files return on disk (e.g. git checkout back) and dir watch fires.
		repo.put(`${root}/main.tex`, "\\documentclass{article}\n\\begin{document}V2 back\\end{document}\n");
		repo.put(`${root}/b.tex`, "Chapter b V2 back\n");
		repo.emitDirChange(root);
		await flushAsync(350);

		const filesNow = sourceFiles(session.doc);
		expect(filesNow.find((f) => f.path === "main.tex")?.text?.toString()).toContain("V2 back");
		expect(filesNow.find((f) => f.path === "b.tex")?.text?.toString()).toContain("V2 back");
		expect(session.doc.getMap<string>("latex").get("main")).toBe("main");
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toBeUndefined();
		expect((store.tab(`file:${root}/b.tex`) as FileTab).disk).toBeUndefined();

		session.close();
	});

	it("refreshes 480 files x 20 KB in well under 1 second without O(N^2) follow scans", async () => {
		const root = "/repo/large";
		const payload20k = `${"Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n".repeat(360)}`;
		const rels = ["main.tex", ...Array.from({ length: 479 }, (_, i) => `parts/f-${String(i).padStart(3, "0")}.tex`)];
		for (const rel of rels) {
			repo.put(`${root}/${rel}`, rel === "main.tex" ? `\\documentclass{article}\n${payload20k}` : payload20k);
		}

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: rels,
		});
		await flushAsync(100);

		// 1. Clean refresh with 480 unchanged 20 KB files emits 0 EditorStore notifications and completes rapidly.
		let cleanEmits = 0;
		const unsubClean = store.subscribe(() => cleanEmits++);
		const tClean = performance.now();
		await session.refresh();
		const cleanElapsedMs = performance.now() - tClean;
		unsubClean();
		expect(cleanEmits).toBe(0);
		expect(cleanElapsedMs).toBeLessThan(1_000);

		// 2. Mutate all 480 files slightly on disk and measure refresh time (O(1) per changed file in follow()).
		for (const rel of rels) {
			repo.put(`${root}/${rel}`, `${repo.files.get(`${root}/${rel}`)!.data}% edited\n`);
		}
		const t0 = performance.now();
		await session.refresh();
		const elapsedMs = performance.now() - t0;
		expect(elapsedMs).toBeLessThan(1_000);
		expect(sourceFiles(session.doc)).toHaveLength(480);

		session.close();
	});

	it("ignores programmatic Y.Text writes on a clean main.tex deleted by branch switch and preserves disk byte-for-byte on return", async () => {
		const root = "/repo/paper";
		const original = "\\documentclass{article}\n\\begin{document}\nOriginal paper body.\n\\end{document}\n";
		repo.put(`${root}/main.tex`, original, { head: original });
		repo.put(`${root}/sections/intro.tex`, "Intro\n", { head: "Intro\n" });

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(500);
		repo.writes = [];

		// Branch switch removes main.tex; disk check marks it deleted while main.tex is still in Y.Doc.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		repo.branch = "b2";
		repo.remove(`${root}/main.tex`);
		const checkPending = store.checkFiles([`file:${root}/main.tex`]);
		await flushAsync(200);
		await checkPending;
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toEqual({ kind: "deleted" });

		// A stray/programmatic write into Y.Text while absent must NOT dirty the buffer or stick in Y.Text.
		session.doc.transact(() => mainText.insert(0, "x"), session.localOrigin);
		expect(isDirty(store.tab(`file:${root}/main.tex`)!)).toBe(false);
		expect(mainText.toString()).toBe(original);

		const delRefresh = session.refresh();
		await flushAsync(300);
		await delRefresh;
		expect(repo.writes).toHaveLength(0);
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "main.tex")).toBe(true);

		// Switching back to main restores main.tex cleanly without overwriting disk.
		repo.branch = "main";
		repo.put(`${root}/main.tex`, original, { head: original });
		const backRefresh = session.refresh();
		await flushAsync(5_000);
		await backRefresh;

		expect(repo.writes).toHaveLength(0);
		expect(repo.files.get(`${root}/main.tex`)?.data).toBe(original);
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toBeUndefined();
		expect(
			sourceFiles(session.doc)
				.find((f) => f.path === "main.tex")
				?.text?.toString(),
		).toBe(original);
		expect(session.doc.getMap<string>("latex").get("main")).toBe("main");

		session.close();
	});

	it("keeps a dirty main.tex on device when removed by branch switch and resumes saving when it returns unchanged on its original branch", async () => {
		const root = "/repo/paper";
		const original = "\\documentclass{article}\n\\begin{document}\nOriginal line.\n\\end{document}\n";
		repo.put(`${root}/main.tex`, original, { head: original });
		repo.put(`${root}/sections/intro.tex`, "Intro\n", { head: "Intro\n" });

		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex"],
		});
		await flushAsync(500);
		repo.writes = [];

		// Make main.tex dirty, then switch to a branch where main.tex does not exist.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		session.doc.transact(() => mainText.insert(mainText.length, "% unsaved words\n"), session.localOrigin);
		expect(isDirty(store.tab(`file:${root}/main.tex`)!)).toBe(true);

		repo.branch = "b2";
		repo.remove(`${root}/main.tex`);
		const delRefresh = session.refresh();
		await flushAsync(5_000);
		await delRefresh;

		expect(repo.writes).toHaveLength(0);
		expect(repo.files.get(`${root}/main.tex`)).toBeUndefined();
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "main.tex")).toBe(true);

		// Switch back to main: original file returns byte-for-byte -> saving simply goes on without asking.
		repo.branch = "main";
		repo.put(`${root}/main.tex`, original, { head: original });
		const backRefresh = session.refresh();
		await flushAsync(5_000);
		await backRefresh;

		expect(repo.writes).toHaveLength(1);
		expect(repo.files.get(`${root}/main.tex`)?.data).toBe(`${original}% unsaved words\n`);
		expect((store.tab(`file:${root}/main.tex`) as FileTab).disk).toBeUndefined();
		expect(session.attentionTabs.get()).toEqual([]);

		session.close();
	});

	it("clears folder undo across a branch switch so Cmd-Z never writes edits from main onto another branch", async () => {
		const root = "/repo/paper";
		const mainV1 = "\\documentclass{article}\n\\begin{document}\nTitle words.\nMore text.\n\\end{document}\n";
		const b2Text = "\\documentclass{article}\n\\begin{document}\n\nB2 text.\n\\end{document}\n";
		repo.branch = "main";
		repo.put(`${root}/main.tex`, mainV1, { head: mainV1 });
		await store.open(`${root}/main.tex`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.tex`]));
		const mainTab = store.tab(`file:${root}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex"],
		});
		await flushAsync(500);

		// Make and save an edit on main (deleting "Title words.") so undo stack holds a non-overlapping main-branch edit.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		const idx = mainText.toString().indexOf("Title words.");
		session.doc.transact(() => mainText.delete(idx, "Title words.".length), session.localOrigin);
		await flushAsync(3_000);
		expect(session.undo.undoStack.length).toBeGreaterThan(0);

		// Switch to branch b2 where "More text." changed to "B2 text." (disjoint from the deleted "Title words.").
		repo.branch = "b2";
		repo.put(`${root}/main.tex`, b2Text, { head: b2Text });
		repo.writes = [];
		const sw = session.refresh();
		await flushAsync(3_000);
		await sw;

		expect(session.branch.get()).toBe("b2");
		expect(session.undo.undoStack.length).toBe(0);
		expect(mainText.toString()).toBe(b2Text);

		// Undoing on b2 must do nothing and leave b2 untouched on disk.
		session.undoStep("undo");
		await flushAsync(3_000);
		expect(mainText.toString()).toBe(b2Text);
		expect(repo.files.get(`${root}/main.tex`)?.data).toBe(b2Text);
		expect(repo.writes).toHaveLength(0);

		session.close();
	});
});

describe("SourceChanges", () => {
	it("preserves object identity for unchanged items and widens pure deletion anchors", () => {
		const doc = new Y.Doc();
		const filesMap = doc.getMap<Y.Map<unknown>>("files");
		const text = new Y.Text("line one\nline three\n");
		filesMap.set(
			"f1",
			new Y.Map<unknown>([
				["path", "sec.tex"],
				["text", text],
			]),
		);
		const file = sourceFiles(doc)[0]!;
		const marks = afterOtherEdit("line one\nline two\nline three\n", [], [{ from: 9, to: 18, insert: "" }], 10);

		const maker = new SourceChanges();
		const first = maker.of([{ file, fileKey: "file:/repo/sec.tex", marks }]);
		const second = maker.of([{ file, fileKey: "file:/repo/sec.tex", marks }]);
		expect(first).toHaveLength(1);
		expect(second[0]).toBe(first[0]);
		expect(first[0]!.change.edits?.[0]?.label).toBe("sec.tex, line 2");
		const resolved = resolveFileAnchor(doc, first[0]!.change.anchors[0]!);
		expect(resolved).not.toBeNull();
		expect(resolved!.to).toBeGreaterThan(resolved!.from);
	});
});
