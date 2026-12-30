// @vitest-environment jsdom
import { sourceFiles, typstMain } from "@pika/docs-source";
import { LATEX_LIMITS, toBase64Url } from "@pika/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFolderSession, resolveFolderRoot } from "../src/documents/files/folder";
import { NodeRequestError } from "../src/nodes/channel";
import type { NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { documentModeOf, isDocumentPath } from "../src/nodes/document-text";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";

interface FakeTextFile {
	kind: "text";
	data: string;
	encoding: "utf8" | "base64";
	tooLarge?: boolean;
	mtimeMs: number;
}

interface FakeBinaryFile {
	kind: "binary";
	bytes: Uint8Array;
	mtimeMs: number;
}

type FakeEntry = FakeTextFile | FakeBinaryFile;

class FakeTypstRepo {
	files = new Map<string, FakeEntry>();
	head = new Map<string, string>();
	branch = "main";
	truncated = false;
	canReadBytes = true;
	chunkCap = LATEX_LIMITS.chunkBytes;
	watches = new Map<string, string>();
	readBytesCalls: { path: string; offset: number; length?: number; root?: string }[] = [];
	gitStatusCalls: string[] = [];
	writes: { path: string; data: string }[] = [];
	#nextWatch = 0;
	#listeners = new Set<(event: NodeEvent) => void>();

	putText(path: string, data: string, options: { encoding?: "utf8" | "base64"; tooLarge?: boolean; head?: string } = {}): void {
		const prev = this.files.get(path);
		this.files.set(path, {
			kind: "text",
			encoding: options.encoding ?? "utf8",
			data,
			...(options.tooLarge ? { tooLarge: true } : {}),
			mtimeMs: (prev?.mtimeMs ?? 0) + 1,
		});
		if (options.head !== undefined) this.head.set(path, options.head);
	}

	putBytes(path: string, bytes: Uint8Array): void {
		const prev = this.files.get(path);
		this.files.set(path, {
			kind: "binary",
			bytes,
			mtimeMs: (prev?.mtimeMs ?? 0) + 1,
		});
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
							if (abs.startsWith(prefix)) paths.push(abs.slice(prefix.length));
						}
						paths.sort();
						return { paths, truncated: this.truncated } as Results[K];
					}
					if (type === "fs.read") {
						const { path } = params as Requests["fs.read"];
						const entry = this.files.get(path);
						if (!entry) throw new NodeRequestError({ code: "not_found", message: `not found: ${path}` });
						if (entry.kind === "text" && entry.tooLarge) {
							throw new NodeRequestError({ code: "too_large", message: `too large: ${path}` });
						}
						if (entry.kind === "binary") {
							return {
								encoding: "base64",
								data: toBase64Url(entry.bytes),
								stat: { size: entry.bytes.byteLength, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs },
							} as Results[K];
						}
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
					if (type === "fs.readBytes") {
						const req = params as { path: string; offset: number; length?: number; root?: string };
						this.readBytesCalls.push(req);
						const entry = this.files.get(req.path);
						if (!entry) throw new NodeRequestError({ code: "not_found", message: `not found: ${req.path}` });
						const full = entry.kind === "binary" ? entry.bytes : new TextEncoder().encode(entry.data);
						const limit = Math.min(req.length ?? this.chunkCap, this.chunkCap);
						const start = Math.min(req.offset, full.byteLength);
						const slice = full.subarray(start, Math.min(full.byteLength, start + limit));
						return {
							data: toBase64Url(slice),
							offset: start,
							size: full.byteLength,
							eof: start + slice.byteLength >= full.byteLength,
							stat: { size: full.byteLength, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs },
						} as unknown as Results[K];
					}
					if (type === "fs.write") {
						const req = params as Requests["fs.write"];
						const prev = this.files.get(req.path);
						const mtimeMs = (prev?.mtimeMs ?? 0) + 1;
						this.files.set(req.path, { kind: "text", encoding: "utf8", data: req.data, mtimeMs });
						this.writes.push({ path: req.path, data: req.data });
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
			{ safeWrite: true, canReadBytes: this.canReadBytes },
		);
	}
}

const flushAsync = async (ms = 0) => {
	await vi.advanceTimersByTimeAsync(ms);
};

describe("documentModeOf for Typst", () => {
	it("classifies .typ files as typst", () => {
		expect(documentModeOf("/repo/paper/main.typ")).toBe("typst");
		expect(documentModeOf("/repo/paper/CHAPTER.TYP")).toBe("typst");
		expect(isDocumentPath("/repo/paper/main.typ")).toBe(true);
	});
});

describe("NodeFiles.readBytes", () => {
	it("reassembles multi-chunk binary payloads byte-for-byte, handles empty files, and enforces maxBytes", async () => {
		const repo = new FakeTypstRepo();
		repo.chunkCap = 1024;
		const payload = new Uint8Array(2500);
		for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
		repo.putBytes("/repo/paper/fig/plot.png", payload);
		repo.putBytes("/repo/paper/fig/empty.png", new Uint8Array(0));

		const files = repo.connect();
		const full = await files.readBytes("/repo/paper/fig/plot.png", { root: "/repo/paper" });
		expect(full.bytes).toEqual(payload);
		expect(full.stat.size).toBe(2500);
		expect(repo.readBytesCalls).toHaveLength(3);
		expect(repo.readBytesCalls.every((c) => c.root === "/repo/paper")).toBe(true);

		const empty = await files.readBytes("/repo/paper/fig/empty.png", { root: "/repo/paper" });
		expect(empty.bytes).toEqual(new Uint8Array(0));

		await expect(files.readBytes("/repo/paper/fig/plot.png", { maxBytes: 2000 })).rejects.toThrow(/larger than/i);
	});

	it("retries once when a file's stat changes mid-read and throws if it changes again on retry", async () => {
		const repo = new FakeTypstRepo();
		repo.chunkCap = 1024;
		const v1 = new Uint8Array(2500).fill(1);
		const v2 = new Uint8Array(2500).fill(2);
		const v3 = new Uint8Array(2500).fill(3);
		repo.putBytes("/repo/paper/fig/live.png", v1);

		const files = repo.connect();
		const origReq = files.channel.request.bind(files.channel);
		let readCount = 0;
		files.channel.request = async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
			if (type === "fs.readBytes") {
				readCount++;
				if (readCount === 2) repo.putBytes("/repo/paper/fig/live.png", v2);
			}
			return origReq(type, params);
		};

		const retried = await files.readBytes("/repo/paper/fig/live.png", { root: "/repo/paper" });
		expect(retried.bytes).toEqual(v2);

		// If the file keeps changing on both the initial attempt and retry, fail cleanly instead of returning mixed bytes.
		let alwaysChange = 0;
		files.channel.request = async <K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> => {
			if (type === "fs.readBytes") {
				alwaysChange++;
				if (alwaysChange === 2) repo.putBytes("/repo/paper/fig/live.png", v3);
				if (alwaysChange === 4) repo.putBytes("/repo/paper/fig/live.png", v1);
			}
			return origReq(type, params);
		};
		await expect(files.readBytes("/repo/paper/fig/live.png", { root: "/repo/paper" })).rejects.toThrow(/changed while reading/i);
	});
});

describe("resolveFolderRoot for Typst", () => {
	it("walks up to ancestor main.typ when opening a subfile, and falls back to opened file when no main.typ exists", async () => {
		const repo = new FakeTypstRepo();
		repo.putText("/repo/paper/main.typ", '= Paper\n#include "parts/sec.typ"\n');
		repo.putText("/repo/paper/parts/sec.typ", "== Section\nBody\n");
		repo.putText("/repo/standalone/notes.typ", "= Solo Notes\n");
		const files = repo.connect();

		const fromSub = await resolveFolderRoot(files, "/repo/paper/parts/sec.typ", "/repo", undefined, "typst");
		expect(fromSub.root).toBe("/repo/paper");
		expect(fromSub.mainPath).toBe("main.typ");
		expect(fromSub.openedRelPath).toBe("parts/sec.typ");

		const fromSolo = await resolveFolderRoot(files, "/repo/standalone/notes.typ", "/repo", undefined, "typst");
		expect(fromSolo.root).toBe("/repo/standalone");
		expect(fromSolo.mainPath).toBe("notes.typ");
		expect(fromSolo.openedRelPath).toBe("notes.typ");
	});
});

describe("createFolderSession for Typst", () => {
	let repo: FakeTypstRepo;
	let store: EditorStore;
	let files: NodeFiles;

	beforeEach(async () => {
		vi.useFakeTimers();
		repo = new FakeTypstRepo();
		store = new EditorStore();
		files = repo.connect();
		await store.setFiles(files);
	});

	afterEach(() => {
		store.dispose();
		vi.useRealTimers();
	});

	it("loads binary images via fs.readBytes with root, bumps asset version on dir watch, and rejects path escape", async () => {
		const root = "/repo/paper";
		const pngV1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
		const pngV2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
		repo.putText(`${root}/main.typ`, '= Title\n#include "parts/sec.typ"\n#image("fig/plot.png")\n');
		repo.putText(`${root}/parts/sec.typ`, "== Intro\nHello\n");
		repo.putBytes(`${root}/fig/plot.png`, pngV1);

		await store.open(`${root}/main.typ`);
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "parts/sec.typ", "fig/plot.png"],
			nodeName: "Mac Studio",
		});
		await flushAsync(50);

		expect(typstMain(session.doc)?.path).toBe("main.typ");
		const figV1 = sourceFiles(session.doc).find((f) => f.path === "fig/plot.png");
		expect(figV1?.asset?.id).toBe("local:fig/plot.png@1");
		expect(figV1?.asset?.mimeType).toBe("image/png");

		const loadedV1 = await session.assets.get(figV1!.asset!.id);
		expect(loadedV1.bytes).toEqual(pngV1);
		expect(loadedV1.mimeType).toBe("image/png");
		expect(repo.readBytesCalls.at(-1)?.root).toBe(root);

		// Reject path traversal in asset id.
		await expect(session.assets.get("local:../secret.png@1")).rejects.toThrow(/valid path/i);

		// Update image on disk and emit dir watch -> asset id version bumps so Typst reloads fresh bytes.
		repo.putBytes(`${root}/fig/plot.png`, pngV2);
		repo.emitDirChange(`${root}/fig`);
		await flushAsync(200);

		const figV2 = sourceFiles(session.doc).find((f) => f.path === "fig/plot.png");
		expect(figV2?.asset?.id).toBe("local:fig/plot.png@2");
		const loadedV2 = await session.assets.get(figV2!.asset!.id);
		expect(loadedV2.bytes).toEqual(pngV2);

		session.close();
	});

	it("throws a clear upgrade message when an old node lacks fs-read-bytes", async () => {
		const root = "/repo/paper";
		repo.canReadBytes = false;
		files = repo.connect();
		await store.setFiles(files);
		repo.putText(`${root}/main.typ`, '= Title\n#image("fig/plot.png")\n');
		repo.putBytes(`${root}/fig/plot.png`, new Uint8Array([1, 2, 3]));

		await store.open(`${root}/main.typ`);
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "fig/plot.png"],
			nodeName: "Mac Studio",
		});
		await flushAsync(50);

		const fig = sourceFiles(session.doc).find((f) => f.path === "fig/plot.png")!;
		await expect(session.assets.get(fig.asset!.id)).rejects.toThrow("Update Pika on Mac Studio to load images in Typst folders.");

		session.close();
	});

	it("preserves CRLF, BOM, and Chinese paths; shares Undo and Direct Keep-as-undo across .typ files", async () => {
		const root = "/repo/论文";
		const subRel = "章节/第一部分.typ";
		const initialRaw = "\uFEFF== 第一部分\r\n这是原始正文。\r\n";
		repo.putText(`${root}/main.typ`, '= 总标题\n#include "章节/第一部分.typ"\n');
		repo.putText(`${root}/${subRel}`, initialRaw);

		await store.open(`${root}/main.typ`);
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", subRel],
		});
		await flushAsync(50);

		const mainFile = sourceFiles(session.doc).find((f) => f.path === "main.typ")!;
		const subFile = sourceFiles(session.doc).find((f) => f.path === subRel)!;

		// Edit main.typ then subfile, verify shared Undo undoes subfile then main.
		session.doc.transact(() => mainFile.text!.insert(mainFile.text!.length, "Added main\n"), session.localOrigin);
		session.undo.stopCapturing();
		session.doc.transact(() => {
			const idx = subFile.text!.toString().indexOf("原始");
			subFile.text!.delete(idx, 2);
			subFile.text!.insert(idx, "修改后的");
		}, session.localOrigin);

		await session.saveAll();
		expect((repo.files.get(`${root}/${subRel}`) as FakeTextFile).data).toBe("\uFEFF== 第一部分\r\n这是修改后的正文。\r\n");

		session.undoStep("undo");
		expect(subFile.text!.toString()).toContain("原始正文");
		expect(mainFile.text!.toString()).toContain("Added main");
		session.undoStep("undo");
		expect(mainFile.text!.toString()).not.toContain("Added main");
		await session.saveAll();

		// External edit creates Direct mark; Keep removes it without adding an undo step.
		repo.putText(`${root}/${subRel}`, "\uFEFF== 第一部分\r\n这是外部修改的正文。\r\n");
		await session.refresh();
		await flushAsync(50);

		expect(session.changes.get()).toHaveLength(1);
		const changeId = session.changes.get()[0]!.id;
		session.keepChange(changeId);
		expect(session.changes.get()).toHaveLength(0);
		session.undoStep("undo");
		expect(session.changes.get()).toHaveLength(0);

		session.close();
	});

	it("handles a 10-file Typst branch switch with 1 git.status, 1 debounced compile, and 0 saves", async () => {
		const root = "/repo/paper";
		const rels = ["main.typ", ...Array.from({ length: 9 }, (_, i) => `parts/s${i}.typ`)];
		for (const rel of rels) {
			const v1 = `= ${rel} V1\nBody V1\n`;
			repo.putText(`${root}/${rel}`, v1, { head: v1 });
		}
		repo.putBytes(`${root}/fig/chart.png`, new Uint8Array([1, 2, 3]));

		await store.open(`${root}/main.typ`);
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: [...rels, "fig/chart.png"],
		});
		await flushAsync(500);

		repo.gitStatusCalls = [];
		repo.writes = [];

		let debouncedCompiles = 0;
		let compileTimer: ReturnType<typeof setTimeout> | undefined;
		session.doc.getMap("files").observeDeep(() => {
			clearTimeout(compileTimer);
			compileTimer = setTimeout(() => {
				debouncedCompiles++;
			}, 60);
		});

		repo.branch = "feature";
		for (const rel of rels) {
			const v2 = `= ${rel} V2\nBody V2\n`;
			repo.putText(`${root}/${rel}`, v2, { head: v2 });
		}

		await session.refresh();
		expect(repo.writes).toHaveLength(0);

		await flushAsync(500);
		expect(debouncedCompiles).toBe(1);
		expect(repo.gitStatusCalls).toHaveLength(1);
		expect(repo.writes).toHaveLength(0);
		expect(session.changes.get()).toHaveLength(0);

		session.close();
	});

	it("surfaces non-silent warnings for >512 KiB, non-UTF-8, truncated list, and >500 files", async () => {
		const root = "/repo/huge";
		repo.putText(`${root}/main.typ`, "= Huge\n");
		repo.putText(`${root}/big.typ`, "x", { tooLarge: true });
		repo.putText(`${root}/bad.typ`, "AQID", { encoding: "base64" });
		const paths = ["main.typ", "big.typ", "bad.typ"];
		for (let i = 0; i < 505; i++) {
			const rel = `fig/img-${String(i).padStart(3, "0")}.png`;
			repo.putBytes(`${root}/${rel}`, new Uint8Array([1]));
			paths.push(rel);
		}
		repo.truncated = true;

		await store.open(`${root}/main.typ`);
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: paths,
			truncated: true,
		});
		await flushAsync(50);

		const warnings = session.compile.folderWarnings();
		expect(warnings.some((w) => w.path === "big.typ" && w.message.includes("512 KiB"))).toBe(true);
		expect(warnings.some((w) => w.path === "bad.typ" && w.message.includes("UTF-8"))).toBe(true);
		expect(warnings.some((w) => w.message.includes("too many files"))).toBe(true);
		expect(warnings.some((w) => w.message.includes("more than 500 files"))).toBe(true);
		expect(sourceFiles(session.doc).length).toBeLessThanOrEqual(500);

		session.close();
	});

	it("preserves main and opened files across refresh when >500 text files sort ahead of them", async () => {
		const root = "/repo/manytex";
		const paths: string[] = [];
		for (let i = 0; i < 505; i++) {
			const rel = `a-${String(i).padStart(3, "0")}.typ`;
			repo.putText(`${root}/${rel}`, `= Part ${i}\n`);
			paths.push(rel);
		}
		repo.putText(`${root}/z-main.typ`, "= Z Main\n");
		repo.putText(`${root}/z-opened.typ`, "= Z Opened\n");
		paths.push("z-main.typ", "z-opened.typ");

		await store.open(`${root}/z-opened.typ`);
		const openedTab = store.tab(`file:${root}/z-opened.typ`) as FileTab;
		const session = createFolderSession(store, openedTab, {
			modeType: "typst",
			root,
			mainPath: "z-main.typ",
			openedRelPath: "z-opened.typ",
			initialPaths: paths,
		});
		await flushAsync(50);

		expect(sourceFiles(session.doc).some((f) => f.path === "z-main.typ")).toBe(true);
		expect(sourceFiles(session.doc).some((f) => f.path === "z-opened.typ")).toBe(true);

		await session.refresh();
		await flushAsync(50);

		expect(sourceFiles(session.doc).some((f) => f.path === "z-main.typ")).toBe(true);
		expect(sourceFiles(session.doc).some((f) => f.path === "z-opened.typ")).toBe(true);
		expect(sourceFiles(session.doc).length).toBeLessThanOrEqual(500);
		expect(session.compile.folderWarnings().some((w) => w.message.includes("more than 500 files"))).toBe(true);

		session.close();
	});

	it("ignores programmatic Y.Text writes on a clean main.typ deleted by branch switch and preserves disk byte-for-byte on return", async () => {
		const root = "/repo/paper";
		const original = '= Paper\nOriginal Typst body.\n#include "parts/sec.typ"\n';
		repo.putText(`${root}/main.typ`, original, { head: original });
		repo.putText(`${root}/parts/sec.typ`, "== Section\nBody\n", { head: "== Section\nBody\n" });

		await store.open(`${root}/main.typ`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.typ`]));
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "parts/sec.typ"],
		});
		await flushAsync(500);
		repo.writes = [];

		// Branch switch removes main.typ; disk check marks it deleted while main.typ is still in Y.Doc.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		repo.branch = "b2";
		repo.remove(`${root}/main.typ`);
		const checkPending = store.checkFiles([`file:${root}/main.typ`]);
		await flushAsync(200);
		await checkPending;
		expect((store.tab(`file:${root}/main.typ`) as FileTab).disk).toEqual({ kind: "deleted" });

		// Programmatic write into Y.Text while absent must NOT dirty the buffer or stick in Y.Text.
		session.doc.transact(() => mainText.insert(0, "x"), session.localOrigin);
		expect(isDirty(store.tab(`file:${root}/main.typ`)!)).toBe(false);
		expect(mainText.toString()).toBe(original);

		const delRefresh = session.refresh();
		await flushAsync(300);
		await delRefresh;
		expect(repo.writes).toHaveLength(0);
		expect((store.tab(`file:${root}/main.typ`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "main.typ")).toBe(true);

		// Switching back to main restores main.typ cleanly without overwriting disk.
		repo.branch = "main";
		repo.putText(`${root}/main.typ`, original, { head: original });
		const backRefresh = session.refresh();
		await flushAsync(5_000);
		await backRefresh;

		expect(repo.writes).toHaveLength(0);
		expect((repo.files.get(`${root}/main.typ`) as FakeTextFile)?.data).toBe(original);
		expect((store.tab(`file:${root}/main.typ`) as FileTab).disk).toBeUndefined();
		expect(
			sourceFiles(session.doc)
				.find((f) => f.path === "main.typ")
				?.text?.toString(),
		).toBe(original);
		expect(typstMain(session.doc)?.path).toBe("main.typ");

		session.close();
	});

	it("keeps a dirty main.typ on device when removed by branch switch and resumes saving when it returns unchanged on its original branch", async () => {
		const root = "/repo/paper";
		const original = '= Paper\nOriginal Typst line.\n#include "parts/sec.typ"\n';
		repo.putText(`${root}/main.typ`, original, { head: original });
		repo.putText(`${root}/parts/sec.typ`, "== Section\nBody\n", { head: "== Section\nBody\n" });

		await store.open(`${root}/main.typ`);
		store.setWorkspaceKeys(new Set([`file:${root}/main.typ`]));
		const mainTab = store.tab(`file:${root}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "parts/sec.typ"],
		});
		await flushAsync(500);
		repo.writes = [];

		// Make main.typ dirty, then switch to a branch without main.typ.
		const mainText = sourceFiles(session.doc).find((f) => f.id === "main")!.text!;
		session.doc.transact(() => mainText.insert(mainText.length, "// unsaved words\n"), session.localOrigin);
		expect(isDirty(store.tab(`file:${root}/main.typ`)!)).toBe(true);

		repo.branch = "b2";
		repo.remove(`${root}/main.typ`);
		const delRefresh = session.refresh();
		await flushAsync(5_000);
		await delRefresh;

		expect(repo.writes).toHaveLength(0);
		expect(repo.files.get(`${root}/main.typ`)).toBeUndefined();
		expect((store.tab(`file:${root}/main.typ`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "main.typ")).toBe(true);

		// Switch back to main: original file returns byte-for-byte -> saving simply goes on, once, without asking.
		repo.branch = "main";
		repo.putText(`${root}/main.typ`, original, { head: original });
		const backRefresh = session.refresh();
		await flushAsync(5_000);
		await backRefresh;
		await session.refresh();
		await flushAsync(5_000);

		expect(repo.writes).toHaveLength(1);
		expect((repo.files.get(`${root}/main.typ`) as FakeTextFile)?.data).toBe(`${original}// unsaved words\n`);
		expect(mainText.toString()).toBe(`${original}// unsaved words\n`);
		expect((store.tab(`file:${root}/main.typ`) as FileTab).disk).toBeUndefined();
		expect(session.attentionTabs.get()).toEqual([]);

		session.close();
	});
});
