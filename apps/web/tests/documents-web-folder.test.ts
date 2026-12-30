// @vitest-environment jsdom
import { bundleWebFolderHtml, resolveFileAnchor, resolveWebAnchor, sourceFiles, webSource } from "@pika/docs-source";
import { isSafeId, toBase64Url } from "@pika/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFolderSession, isFolderSession, resolveFolderRoot } from "../src/documents/files/folder";
import {
	ABSENT_HASH,
	createProposedFolderSession,
	decideFolderFiles,
	describeFolderCopy,
	type FolderDecision,
	type FolderFileProposalInfo,
	readFolderProposals,
	undoFolderDecision,
} from "../src/documents/files/folderReview";
import { WebController } from "../src/documents/modes/web/controller";
import { sha256TextHex } from "../src/lib/sha256";
import { NodeRequestError } from "../src/nodes/channel";
import type { FileReview, NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { documentModeOf, isDocumentPath } from "../src/nodes/document-text";
import { EditorStore, type FileTab, isDirty } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";

interface MockEntry {
	kind: "text" | "binary" | "too_large";
	data?: string;
	bytes?: Uint8Array;
	realPath?: string;
	mtimeMs: number;
}

class MockWebNode {
	files = new Map<string, MockEntry>();
	hiddenFromList = new Set<string>();
	realRoot?: string;
	proposals: FolderFileProposalInfo[] = [];
	reviewMode: "direct" | "review" = "review";
	reviewSetCalls: Requests["review.set"][] = [];
	readBytesCalls: { path: string; offset: number; length?: number; root?: string; webPage?: boolean }[] = [];
	writes: { path: string; data: string }[] = [];
	listRoots: string[] = [];
	canReadBytes = true;
	folderReview = true;
	branch = "main";
	truncatedList = false;
	#listeners = new Set<(event: NodeEvent) => void>();
	#watches = new Map<string, string>();
	#nextWatch = 0;

	putText(path: string, data: string, options: { realPath?: string } = {}): string {
		const prev = this.files.get(path);
		this.files.set(path, {
			kind: "text",
			data,
			...(options.realPath ? { realPath: options.realPath } : {}),
			mtimeMs: (prev?.mtimeMs ?? 0) + 1,
		});
		return sha256TextHex(data);
	}

	putBytes(path: string, bytes: Uint8Array): void {
		const prev = this.files.get(path);
		this.files.set(path, { kind: "binary", bytes, mtimeMs: (prev?.mtimeMs ?? 0) + 1 });
	}

	putTooLarge(path: string): void {
		const prev = this.files.get(path);
		this.files.set(path, { kind: "too_large", mtimeMs: (prev?.mtimeMs ?? 0) + 1 });
	}

	emitDirEvent(dir: string): void {
		for (const [watchId, watchedPath] of this.#watches) {
			if (watchedPath === dir) {
				for (const listener of this.#listeners) {
					listener({ type: "fs.changed", watch: watchId, path: dir, kind: "change" });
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
						this.listRoots.push(root);
						const prefix = root === "/" ? "/" : `${root}/`;
						const paths: string[] = [];
						for (const abs of this.files.keys()) {
							if (!abs.startsWith(prefix)) continue;
							const rel = abs.slice(prefix.length);
							if (!this.hiddenFromList.has(rel)) paths.push(rel);
						}
						paths.sort();
						return { paths, truncated: this.truncatedList, ...(this.realRoot ? { realRoot: this.realRoot } : {}) } as Results[K];
					}
					if (type === "fs.readDir") {
						const { path } = params as Requests["fs.readDir"];
						const prefix = path === "/" ? "/" : `${path}/`;
						const entries: { name: string; kind: "file" | "dir"; size: number; mtimeMs: number }[] = [];
						const seenDirs = new Set<string>();
						for (const [abs, entry] of this.files.entries()) {
							if (!abs.startsWith(prefix)) continue;
							const rest = abs.slice(prefix.length);
							const slash = rest.indexOf("/");
							if (slash < 0) {
								const size = entry.kind === "binary" ? entry.bytes!.byteLength : (entry.data?.length ?? 0);
								entries.push({ name: rest, kind: "file", size, mtimeMs: entry.mtimeMs });
							} else {
								const dir = rest.slice(0, slash);
								if (!seenDirs.has(dir)) {
									seenDirs.add(dir);
									entries.push({ name: dir, kind: "dir", size: 0, mtimeMs: 1 });
								}
							}
						}
						return { path, entries } as unknown as Results[K];
					}
					if (type === "fs.read") {
						const { path } = params as Requests["fs.read"];
						const entry = this.files.get(path);
						if (!entry) throw new NodeRequestError({ code: "not_found", message: `not found: ${path}` });
						if (entry.kind === "too_large") {
							throw new NodeRequestError({ code: "too_large", message: `too large: ${path}` });
						}
						if (entry.kind === "binary") {
							const bytes = entry.bytes!;
							return {
								encoding: "base64",
								data: toBase64Url(bytes),
								stat: { size: bytes.byteLength, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs },
							} as Results[K];
						}
						const data = entry.data!;
						return {
							encoding: "utf8",
							data,
							...(entry.realPath ? { realPath: entry.realPath } : {}),
							stat: { size: data.length, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs, hash: sha256TextHex(data) },
						} as Results[K];
					}
					if (type === "fs.readBytes") {
						const req = params as { path: string; offset: number; length?: number; root?: string; webPage?: boolean };
						this.readBytesCalls.push(req);
						const entry = this.files.get(req.path);
						if (!entry) throw new NodeRequestError({ code: "not_found", message: `not found: ${req.path}` });
						const full = entry.kind === "binary" ? entry.bytes! : new TextEncoder().encode(entry.data!);
						const slice = full.subarray(req.offset, Math.min(full.byteLength, req.offset + (req.length ?? 65536)));
						return {
							data: toBase64Url(slice),
							offset: req.offset,
							size: full.byteLength,
							eof: req.offset + slice.byteLength >= full.byteLength,
							stat: { size: full.byteLength, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs },
						} as unknown as Results[K];
					}
					if (type === "fs.write") {
						const req = params as Requests["fs.write"];
						const prev = this.files.get(req.path);
						const mtimeMs = (prev?.mtimeMs ?? 0) + 1;
						this.files.set(req.path, { kind: "text", data: req.data, mtimeMs });
						this.writes.push({ path: req.path, data: req.data });
						return {
							stat: { size: req.data.length, mtimeMs, ctimeMs: mtimeMs, hash: sha256TextHex(req.data) },
						} as Results[K];
					}
					if (type === "fs.watch") {
						const { path } = params as Requests["fs.watch"];
						const watch = `w-${++this.#nextWatch}`;
						this.#watches.set(watch, path);
						return { watch } as Results[K];
					}
					if (type === "fs.unwatch") {
						const { watch } = params as Requests["fs.unwatch"];
						this.#watches.delete(watch);
						return {} as Results[K];
					}
					if (type === "git.status") {
						return { top: "/repo", branch: this.branch, entries: [], truncated: false } as unknown as Results[K];
					}
					if (type === "review.list") {
						const { path } = params as Requests["review.list"];
						const res: FileReview = {
							path: path ?? "/repo/site",
							mode: this.reviewMode,
							proposals: this.proposals,
						};
						return res as Results[K];
					}
					if (type === "review.set") {
						const req = params as Requests["review.set"];
						this.reviewSetCalls.push(req);
						const ch = req.change as unknown as {
							kind: string;
							file?: string;
							baseHash?: string;
							copyHash?: string;
							savedHash?: string;
							data?: string;
						};
						if (ch.kind === "accept" && ch.file && ch.baseHash === ABSENT_HASH && ch.savedHash === ABSENT_HASH) {
							const bytes = ch.data
								? Uint8Array.from(atob(ch.data.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
								: new Uint8Array(0);
							this.putText(`${req.path}/${ch.file}`, new TextDecoder().decode(bytes));
						} else if (ch.kind === "accept" && ch.file && ch.copyHash === ABSENT_HASH) {
							this.files.delete(`${req.path}/${ch.file}`);
						}
						const res: FileReview = {
							path: req.path,
							mode: this.reviewMode,
							proposals: this.proposals,
						};
						return res as Results[K];
					}
					return {} as Results[K];
				},
				onEvent: (listener) => {
					this.#listeners.add(listener);
					return () => this.#listeners.delete(listener);
				},
			},
			{ safeWrite: true, canReadBytes: this.canReadBytes, canReadWebPage: this.canReadBytes, folderReview: this.folderReview },
		);
	}
}

describe("documentModeOf for web files", () => {
	it("maps .html and .htm to web while keeping md/tex/typ and non-doc extensions intact", () => {
		expect(documentModeOf("/repo/site/index.html")).toBe("web");
		expect(documentModeOf("/repo/site/about.HTM")).toBe("web");
		expect(isDocumentPath("/repo/site/index.html")).toBe(true);
		expect(documentModeOf("/repo/notes.md")).toBe("text");
		expect(documentModeOf("/repo/main.tex")).toBe("latex");
		expect(documentModeOf("/repo/main.typ")).toBe("typst");
		expect(documentModeOf("/repo/site/styles.css")).toBeUndefined();
		expect(documentModeOf("/repo/site/app.js")).toBeUndefined();
		expect(isDocumentPath("/repo/site/styles.css")).toBe(false);
	});
});

describe("resolveFolderRoot for web folders", () => {
	it("always confines root to dirName(openedPath) and never walks above the folder", async () => {
		const node = new MockWebNode();
		node.putText("/repo/index.html", "<!doctype html><title>Parent</title>");
		node.putText("/repo/site/index.html", "<!doctype html><title>Site</title>");
		node.putText("/repo/site/sub/about.htm", "<!doctype html><title>About</title>");
		node.putText("/repo/site/sub/styles.css", "body { color: black; }");
		const files = node.connect();

		const resolved = await resolveFolderRoot(files, "/repo/site/sub/about.htm", "/repo", undefined, "web");
		expect(resolved.root).toBe("/repo/site/sub");
		expect(resolved.mainPath).toBe("about.htm");
		expect(resolved.openedRelPath).toBe("about.htm");
		expect(resolved.listed.paths).toEqual(["about.htm", "styles.css"]);
		expect(node.listRoots).toEqual(["/repo/site/sub"]);
	});
});

describe("createFolderSession for web folders", () => {
	let node: MockWebNode;
	let store: EditorStore;
	let files: NodeFiles;

	const ROOT = "/repo/site";

	beforeEach(async () => {
		vi.useFakeTimers();
		node = new MockWebNode();
		store = new EditorStore();
		files = node.connect();
		await store.setFiles(files);
	});

	afterEach(() => {
		store.dispose();
		vi.useRealTimers();
	});

	it("wires webSource(doc) to index.html, sibling CSS/JS/SVG to Y.Map('files'), shared Undo, and confined assets.get", async () => {
		const html = "<!doctype html>\n<html><body><h1>Hello</h1></body></html>\n";
		const css = "h1 { color: blue; }\n";
		const js = "console.log('hi');\n";
		const svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n';
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

		node.putText(`${ROOT}/index.html`, html);
		node.putText(`${ROOT}/styles.css`, css);
		node.putText(`${ROOT}/js/app.js`, js);
		node.putText(`${ROOT}/img/logo.svg`, svg);
		node.putBytes(`${ROOT}/img/logo.png`, png);
		node.putText(`${ROOT}/node_modules/pkg/index.js`, "module.exports = 1;");

		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "styles.css", "js/app.js", "img/logo.svg", "img/logo.png", "node_modules/pkg/index.js"],
			nodeName: "Mac Studio",
		});
		await vi.advanceTimersByTimeAsync(50);

		expect(isFolderSession(session)).toBe(true);
		expect(session.modeType).toBe("web");
		expect(session.openedFileId).toBe("main");
		expect(session.openedRelPath).toBe("index.html");
		expect(session.entryById("main")?.path).toBe("index.html");
		expect(webSource(session.doc).toString()).toBe(html);

		const filesInDoc = sourceFiles(session.doc);
		// Main HTML lives in webSource(doc), never duplicated in Y.Map("files"); node_modules is skipped.
		expect(filesInDoc.some((f) => f.path === "index.html")).toBe(false);
		expect(filesInDoc.some((f) => f.path.startsWith("node_modules"))).toBe(false);
		expect(filesInDoc.map((f) => f.path).sort()).toEqual(["img/logo.png", "img/logo.svg", "js/app.js", "styles.css"]);

		// Active file switching updates activeTab cleanly between main HTML and sibling CSS.
		const cssEntry = session.entryByPath("styles.css")!;
		session.setActiveFileId(cssEntry.id);
		expect(session.activeTab.get()?.path).toBe(`${ROOT}/styles.css`);
		session.setActiveFileId("main");
		expect(session.activeTab.get()?.path).toBe(`${ROOT}/index.html`);

		// Shared Y.UndoManager undoes edits across index.html -> styles.css -> js/app.js in exact reverse order.
		const htmlY = webSource(session.doc);
		const cssY = filesInDoc.find((f) => f.path === "styles.css")!.text!;
		const jsY = filesInDoc.find((f) => f.path === "js/app.js")!.text!;

		session.undo.stopCapturing();
		session.doc.transact(() => htmlY.insert(htmlY.length, "<!-- html edit -->\n"), session.localOrigin);
		session.undo.stopCapturing();
		session.doc.transact(() => cssY.insert(cssY.length, "body { margin: 0; }\n"), session.localOrigin);
		session.undo.stopCapturing();
		session.doc.transact(() => jsY.insert(jsY.length, "console.log('bye');\n"), session.localOrigin);
		session.undo.stopCapturing();

		session.undoStep("undo");
		expect(jsY.toString()).toBe(js);
		expect(cssY.toString()).toContain("margin: 0");
		session.undoStep("undo");
		expect(cssY.toString()).toBe(css);
		expect(htmlY.toString()).toContain("<!-- html edit -->");
		session.undoStep("undo");
		expect(htmlY.toString()).toBe(html);

		// Binary asset loading via bare relative path AND local:<rel>@<ver>, confined to root.
		const loadedBare = await session.assets.get("img/logo.png");
		expect(loadedBare.bytes).toEqual(png);
		expect(loadedBare.mimeType).toBe("image/png");
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${ROOT}/img/logo.png`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(ROOT);

		const pngAsset = filesInDoc.find((f) => f.path === "img/logo.png")!.asset!;
		expect(pngAsset.id).toBe("local:img/logo.png@1");
		const loadedVersioned = await session.assets.get(pngAsset.id);
		expect(loadedVersioned.bytes).toEqual(png);

		// Tracked SVG asset returns live (even unsaved) UTF-8 bytes without extra disk reads.
		const svgY = filesInDoc.find((f) => f.path === "img/logo.svg")!.text!;
		session.doc.transact(() => svgY.insert(svgY.length, "<!-- live -->"), session.localOrigin);
		const loadedSvg = await session.assets.get("img/logo.svg");
		expect(loadedSvg.mimeType).toBe("image/svg+xml");
		expect(new TextDecoder().decode(loadedSvg.bytes)).toContain("<!-- live -->");

		// Traversal outside folder root is rejected cleanly.
		await expect(session.assets.get("../secret.png")).rejects.toThrow(/valid path/i);
		await expect(session.assets.get("/etc/passwd")).rejects.toThrow(/valid path/i);
		await expect(session.assets.get("local:../secret.png@1")).rejects.toThrow(/valid path/i);

		// Binary asset replacement on disk bumps `@2` in Y.Map("files") to trigger preview re-render.
		node.putBytes(`${ROOT}/img/logo.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]));
		node.emitDirEvent(`${ROOT}/img`);
		await vi.advanceTimersByTimeAsync(200);
		expect(sourceFiles(session.doc).find((f) => f.path === "img/logo.png")?.asset?.id).toBe("local:img/logo.png@2");

		session.close();
	});

	it("surfaces clear upgrade error when node lacks fs.readBytes", async () => {
		node.canReadBytes = false;
		const oldFiles = node.connect();
		await store.setFiles(oldFiles);

		node.putText(`${ROOT}/index.html`, "<!doctype html><img src='img/logo.png'>");
		node.putBytes(`${ROOT}/img/logo.png`, new Uint8Array([1, 2, 3]));
		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "img/logo.png"],
			nodeName: "Mac Studio",
		});
		await vi.advanceTimersByTimeAsync(50);

		await expect(session.assets.get("img/logo.png")).rejects.toThrow(/Update Pika on Mac Studio/i);
		session.close();
	});

	it("anchors Direct marks on HTML with sourceAnchor and CSS with fileAnchor, supports Keep-as-undo & Revert", async () => {
		const htmlV1 = "<!doctype html>\n<h1>Original</h1>\n";
		const htmlV2 = "<!doctype html>\n<h1>Updated</h1>\n";
		const cssV1 = "h1 { color: red; }\n";
		const cssV2 = "h1 { color: green; }\n";

		node.putText(`${ROOT}/index.html`, htmlV1);
		node.putText(`${ROOT}/styles.css`, cssV1);

		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "styles.css"],
		});
		await vi.advanceTimersByTimeAsync(50);

		// External agent edits both index.html and styles.css on disk.
		node.putText(`${ROOT}/index.html`, htmlV2);
		node.putText(`${ROOT}/styles.css`, cssV2);
		await session.refresh();

		const changes = session.changes.get();
		expect(changes).toHaveLength(2);
		const htmlChange = changes.find((c) => c.edits?.[0]?.label?.startsWith("index.html"))!;
		const cssChange = changes.find((c) => c.edits?.[0]?.label?.startsWith("styles.css"))!;
		expect(htmlChange).toBeDefined();
		expect(cssChange).toBeDefined();

		// HTML mark anchors with `sourceAnchor` (kind: "range" without `data.file`); CSS uses `fileAnchor` (kind: "range" with `data.file`).
		expect(htmlChange.anchors[0]?.kind).toBe("range");
		expect((htmlChange.anchors[0]?.data as { file?: string })?.file).toBeUndefined();
		expect(resolveWebAnchor(session.doc, htmlChange.anchors[0]!)).not.toBeNull();
		expect(resolveFileAnchor(session.doc, htmlChange.anchors[0]!)).toBeNull();
		expect(cssChange.anchors[0]?.kind).toBe("range");
		expect((cssChange.anchors[0]?.data as { file?: string })?.file).toBe(session.entryByPath("styles.css")?.id);
		expect(resolveFileAnchor(session.doc, cssChange.anchors[0]!)).not.toBeNull();

		// Keep HTML mark removes it without adding an undo step.
		session.keepChange(htmlChange.id);
		expect(session.changes.get().some((c) => c.id === htmlChange.id)).toBe(false);
		session.undoStep("undo");
		expect(session.changes.get().some((c) => c.edits?.[0]?.label?.startsWith("index.html"))).toBe(false);

		// Revert CSS mark restores original CSS text!
		const rev = await session.revertChange(cssChange.id);
		expect(rev.ok).toBe(true);
		expect(
			sourceFiles(session.doc)
				.find((f) => f.path === "styles.css")
				?.text?.toString(),
		).toBe(cssV1);

		session.close();
	});

	it("preserves CRLF + BOM + Chinese filenames, handles deleted/returned files, and surfaces warnings", async () => {
		const htmlRaw = "\uFEFF<!doctype html>\r\n<title>你好</title>\r\n";
		const cssRaw = "\uFEFFbody { font-size: 16px; }\r\n";
		node.putText(`${ROOT}/页面.html`, htmlRaw);
		node.putText(`${ROOT}/样式.css`, cssRaw);
		node.putText(`${ROOT}/temp.js`, "const x = 1;\n");
		node.putTooLarge(`${ROOT}/huge.js`);
		node.truncatedList = true;

		await store.open(`${ROOT}/页面.html`);
		const mainTab = store.tab(`file:${ROOT}/页面.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "页面.html",
			openedRelPath: "页面.html",
			initialPaths: ["页面.html", "样式.css", "temp.js", "huge.js"],
			truncated: true,
		});
		await vi.advanceTimersByTimeAsync(50);

		// Warnings surfaced explicitly (too large + truncated list).
		const warnings = session.compile.folderWarnings();
		expect(warnings.some((w) => w.path === "huge.js" && /larger than/i.test(w.message))).toBe(true);
		expect(warnings.some((w) => /too many files/i.test(w.message))).toBe(true);

		// Edit Chinese HTML & CSS and save -> CRLF + BOM preserved byte-for-byte.
		const htmlY = webSource(session.doc);
		const cssY = sourceFiles(session.doc).find((f) => f.path === "样式.css")!.text!;
		session.doc.transact(() => {
			htmlY.insert(htmlY.length, "<p>世界</p>\n");
			cssY.insert(cssY.length, "p { color: black; }\n");
		}, session.localOrigin);
		await session.saveAll();
		expect(node.files.get(`${ROOT}/页面.html`)?.data).toBe("\uFEFF<!doctype html>\r\n<title>你好</title>\r\n<p>世界</p>\r\n");
		expect(node.files.get(`${ROOT}/样式.css`)?.data).toBe("\uFEFFbody { font-size: 16px; }\r\np { color: black; }\r\n");

		// Clean deletion of temp.js removes it; returning on disk reloads it.
		node.files.delete(`${ROOT}/temp.js`);
		const delRefresh = session.refresh();
		await vi.advanceTimersByTimeAsync(200);
		await delRefresh;
		expect(sourceFiles(session.doc).some((f) => f.path === "temp.js")).toBe(false);

		node.putText(`${ROOT}/temp.js`, "const x = 2;\n");
		await session.refresh();
		expect(
			sourceFiles(session.doc)
				.find((f) => f.path === "temp.js")
				?.text?.toString(),
		).toBe("const x = 2;\n");

		// Dirty deletion of 样式.css keeps entry + attentionTabs + folderNotice.
		session.doc.transact(() => cssY.insert(cssY.length, "/* unsaved */\n"), session.localOrigin);
		node.files.delete(`${ROOT}/样式.css`);
		const dirtyDelRefresh = session.refresh();
		await vi.advanceTimersByTimeAsync(200);
		await dirtyDelRefresh;
		expect(session.attentionTabs.get().some((item) => item.path === "样式.css")).toBe(true);
		expect(session.folderNotice.get()).toContain("样式.css");

		session.close();
	});

	it("supports web folder Review (sourceAnchor on HTML, fileAnchor on CSS, Accept/Reject/Undo, Proposed copy session)", async () => {
		const TREE = "/repo/.git/pika/review/pw1/tree";
		const BASE_DIR = "/repo/.git/pika/review/pw1/bases";
		const COPY_DIR = `${TREE}/site`;

		const htmlBase = "\uFEFF<!doctype html>\r\n<h1>Old Title</h1>\r\n<p>Keep.</p>\r\n<p>Remove me.</p>\r\n";
		const htmlCopy = "\uFEFF<!doctype html>\r\n<h1>New Title</h1>\r\n<p>Keep.</p>\r\n";
		const cssBase = "h1 { color: gray; }\n";
		const cssCopy = "h1 { color: navy; }\n";
		const svgBase = "<svg>base</svg>\n";
		const svgCopy = "<svg>proposed</svg>\n";
		const addedJs = "window.ready = true;\n";
		const heroPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 77, 88]);

		node.putText(`${ROOT}/index.html`, htmlBase);
		node.putText(`${ROOT}/styles.css`, cssBase);
		node.putText(`${ROOT}/img/logo.svg`, svgBase);

		node.putText(`${BASE_DIR}/index.html`, htmlBase);
		node.putText(`${COPY_DIR}/index.html`, htmlCopy);
		node.putText(`${BASE_DIR}/styles.css`, cssBase);
		node.putText(`${COPY_DIR}/styles.css`, cssCopy);
		node.putText(`${BASE_DIR}/img/logo.svg`, svgBase);
		node.putText(`${COPY_DIR}/img/logo.svg`, svgCopy);
		node.putText(`${COPY_DIR}/extras/widget.js`, addedJs);
		node.putBytes(`${COPY_DIR}/img/hero.png`, heroPng);

		node.proposals = [
			{
				id: "prop-web-1",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				name: "Designer",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "index.html",
						basePath: `${BASE_DIR}/index.html`,
						copyPath: `${COPY_DIR}/index.html`,
						ownerPath: `${ROOT}/index.html`,
						kind: "modified",
					},
					{
						path: "styles.css",
						basePath: `${BASE_DIR}/styles.css`,
						copyPath: `${COPY_DIR}/styles.css`,
						ownerPath: `${ROOT}/styles.css`,
						kind: "modified",
					},
					{
						path: "img/logo.svg",
						basePath: `${BASE_DIR}/img/logo.svg`,
						copyPath: `${COPY_DIR}/img/logo.svg`,
						ownerPath: `${ROOT}/img/logo.svg`,
						kind: "modified",
					},
					{ path: "extras/widget.js", copyPath: `${COPY_DIR}/extras/widget.js`, ownerPath: `${ROOT}/extras/widget.js`, kind: "added" },
				],
			},
		];

		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "styles.css", "img/logo.svg"],
			nodeName: "Mac Studio",
		});
		await vi.advanceTimersByTimeAsync(50);

		const snapshot = await readFolderProposals(files, ROOT);
		const copy = snapshot.copies[0]!;
		const proposal = describeFolderCopy(copy, session, "node-1");

		// HTML edits anchor with sourceAnchor (`range`), including widened >=1-char pure deletion; CSS anchors with `file`.
		const htmlEdits = proposal.edits.filter((e) => e.label.startsWith("index.html"));
		expect(htmlEdits.length).toBeGreaterThanOrEqual(2);
		for (const edit of htmlEdits) {
			expect(edit.anchor?.kind).toBe("range");
			const place = resolveWebAnchor(session.doc, edit.anchor!);
			expect(place).not.toBeNull();
			expect(place!.to).toBeGreaterThan(place!.from);
		}
		const cssEdit = proposal.edits.find((e) => e.label.startsWith("styles.css"))!;
		expect(cssEdit.anchor?.kind).toBe("range");
		expect((cssEdit.anchor?.data as { file?: string })?.file).toBe(session.entryByPath("styles.css")?.id);
		expect(resolveFileAnchor(session.doc, cssEdit.anchor!)).not.toBeNull();

		// Proposed FolderSession matches copyPath 1:1 (HTML + CSS + SVG + added JS + agent-added hero.png).
		const proposed = createProposedFolderSession(session, files, copy, "web", "Mac Studio");
		expect(proposed.modeType).toBe("web");
		expect(proposed.readOnly).toBe(true);
		expect(proposed.openedRelPath).toBe("index.html");
		expect(isSafeId(proposed.compile.compileId)).toBe(true);
		expect(proposed.entryById("main")?.path).toBe("index.html");
		expect(webSource(proposed.doc).toString()).toBe(htmlCopy.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n"));
		expect(
			sourceFiles(proposed.doc)
				.find((f) => f.path === "styles.css")
				?.text?.toString(),
		).toBe(cssCopy);
		expect(
			sourceFiles(proposed.doc)
				.find((f) => f.path === "extras/widget.js")
				?.text?.toString(),
		).toBe(addedJs);
		const heroAsset = sourceFiles(proposed.doc).find((f) => f.path === "img/hero.png")?.asset;
		expect(heroAsset?.id).toBe(`local:img/hero.png@${copy.revision}`);

		const loadedHero = await proposed.assets.get("img/hero.png");
		expect(loadedHero.bytes).toEqual(heroPng);
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${COPY_DIR}/img/hero.png`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(COPY_DIR);
		const loadedProposedSvg = await proposed.assets.get("img/logo.svg");
		expect(new TextDecoder().decode(loadedProposedSvg.bytes)).toBe(svgCopy);
		await expect(proposed.assets.get("../escape.png")).rejects.toThrow(/valid path/i);
		proposed.close();

		// Accept HTML edits (preserving BOM + CRLF), CSS edit, and added file in new subdir, then undo HTML edit!
		const history: FolderDecision[] = [];
		const record = (entry: FolderDecision) => {
			const idx = history.findIndex((d) => d.id === entry.id);
			if (idx >= 0) history[idx] = entry;
			else history.push(entry);
		};
		const htmlRefs = copy.files[0]!.changes.map((c) => ({ id: c.id, revision: copy.revision }));
		const cssRef = { id: copy.files[1]!.changes[0]!.id, revision: copy.revision };
		const addRef = { id: copy.files[3]!.changes[0]!.id, revision: copy.revision };

		const accepted = await decideFolderFiles({ files, store, session }, snapshot, "accept", [...htmlRefs, cssRef, addRef], record, history);
		expect(accepted.result.left).toEqual([]);
		expect(node.files.get(`${ROOT}/index.html`)?.data).toBe(htmlCopy);
		expect(node.files.get(`${ROOT}/styles.css`)?.data).toBe(cssCopy);
		expect(node.files.get(`${ROOT}/extras/widget.js`)?.data).toBe(addedJs);

		const htmlUndo = history.find((d) => d.file === "index.html" && d.inverse)!;
		expect(htmlUndo).toBeDefined();
		await undoFolderDecision({ files, store, session }, htmlUndo);
		expect(node.files.get(`${ROOT}/index.html`)?.data).toBe(htmlBase);

		session.close();
	});

	it("W1/W2/W3/W4/X3: enforces strict web allowlist, rejects outside/dot/ignored symlinks & unlisted binaries, and passes webPage:true", async () => {
		node.putText(`${ROOT}/index.html`, "<!doctype html><script src='up.js'></script><p>hi</p>\n");
		node.putText(`${ROOT}/styles.css`, "body { color: black; }\n");
		node.putText(`${ROOT}/app.js`, "window.OK = 1;\n");
		node.putBytes(`${ROOT}/img/logo.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]));
		// Disallowed / symlink / dotfile / ignored entries:
		node.putText(`${ROOT}/up.js`, "REPOSECRET\n", { realPath: "/repo/secret.js" });
		node.putText(`${ROOT}/abs.css`, "HOMESECRET{}\n", { realPath: "/other/home.css" });
		node.putText(`${ROOT}/c.js`, "TOKEN=1\n", { realPath: `${ROOT}/.git/config` });
		node.putText(`${ROOT}/link.js`, "IGNOREDSECRET\n", { realPath: `${ROOT}/ignored.js` });
		node.putText(`${ROOT}/ignored.js`, "IGNOREDSECRET\n");
		node.putBytes(`${ROOT}/ignored.png`, new Uint8Array([1, 2, 3]));
		node.putText(`${ROOT}/.env`, "ENVSECRET=1\n");
		node.putText(`${ROOT}/notes.txt`, "plain text\n");
		node.putText(`${ROOT}/data.xml`, "<x/>\n");
		node.hiddenFromList.add("ignored.js");
		node.hiddenFromList.add("ignored.png");

		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const initialPaths = [
			"index.html",
			"styles.css",
			"app.js",
			"img/logo.png",
			"up.js",
			"abs.css",
			"c.js",
			"link.js",
			".env",
			"notes.txt",
			"data.xml",
		];
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths,
			nodeName: "Mac Studio",
		});
		await vi.advanceTimersByTimeAsync(100);

		// X3 / W1 / W2: none of the symlinks outside/to .git/to ignored or dotfiles or .xml enter Y.Doc; .txt is allowed data!
		const docPaths = sourceFiles(session.doc)
			.map((f) => f.path)
			.sort();
		expect(docPaths).toEqual(["app.js", "img/logo.png", "notes.txt", "styles.css"]);
		expect(store.tab(`file:${ROOT}/up.js`)).toBeUndefined();
		expect(store.tab(`file:${ROOT}/abs.css`)).toBeUndefined();
		expect(store.tab(`file:${ROOT}/c.js`)).toBeUndefined();
		expect(store.tab(`file:${ROOT}/link.js`)).toBeUndefined();

		const rejected = session.compile.unreadableResources?.();
		expect(rejected?.get("up.js")).toMatch(/outside this folder/i);
		expect(rejected?.get("abs.css")).toMatch(/outside this folder/i);
		expect(rejected?.get("c.js")).toMatch(/not allowed/i);
		expect(rejected?.get("link.js")).toMatch(/allowed file list/i);

		// Allowed binary passes webPage: true to fs.readBytes.
		node.readBytesCalls = [];
		const okBin = await session.assets.get("img/logo.png");
		expect(okBin.bytes).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]));
		expect(node.readBytesCalls.at(-1)).toMatchObject({ path: `${ROOT}/img/logo.png`, root: ROOT, webPage: true });

		// Disallowed / dot / ignored binaries are rejected BEFORE calling fs.readBytes.
		node.readBytesCalls = [];
		await expect(session.assets.get(".env")).rejects.toThrow(/not allowed/i);
		await expect(session.assets.get(".git/config")).rejects.toThrow(/not allowed/i);
		await expect(session.assets.get("data.xml")).rejects.toThrow(/not allowed/i);
		await expect(session.assets.get("ignored.png")).rejects.toThrow(/file list|not allowed/i);
		expect(node.readBytesCalls).toHaveLength(0);

		session.close();
	});

	it("W9: records >512 KiB scripts and >500-file-capped siblings in unreadableResources()", async () => {
		node.putText(`${ROOT}/index.html`, "<!doctype html><script src='a-lib.min.js'></script><link rel=stylesheet href='z/late.css'>\n");
		node.putTooLarge(`${ROOT}/a-lib.min.js`);
		node.putText(`${ROOT}/z/late.css`, "h1 { color: red; }\n");
		const paths = ["index.html", "a-lib.min.js", "z/late.css"];
		for (let i = 0; i < 510; i++) {
			const rel = `d/f-${String(i).padStart(3, "0")}.json`;
			node.putText(`${ROOT}/${rel}`, "{}");
			paths.push(rel);
		}
		await store.open(`${ROOT}/index.html`);
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: paths,
		});
		await vi.advanceTimersByTimeAsync(100);

		const rejected = session.compile.unreadableResources?.();
		expect(rejected?.get("a-lib.min.js")).toMatch(/512 KiB/i);
		expect(rejected?.get("z/late.css")).toMatch(/500 files/i);
		session.close();
	});

	it("W7/W7b/X2: protects clean and dirty index.html across branch-switch deletion and return", async () => {
		const original = "<!doctype html>\n<h1>Original</h1>\n<p>Body</p>\n";
		node.putText(`${ROOT}/index.html`, original);
		node.putText(`${ROOT}/styles.css`, "h1 { color: red; }\n");

		await store.open(`${ROOT}/index.html`);
		store.setWorkspaceKeys(new Set([`file:${ROOT}/index.html`]));
		const mainTab = store.tab(`file:${ROOT}/index.html`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "web",
			root: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "styles.css"],
		});
		await vi.advanceTimersByTimeAsync(200);
		node.writes = [];

		// Clean branch switch removes index.html: mainAbsent becomes true, webSource is NOT emptied, stray write is refused/reverted.
		node.branch = "b2";
		node.files.delete(`${ROOT}/index.html`);
		const delRefresh = session.refresh();
		await vi.advanceTimersByTimeAsync(300);
		await delRefresh;

		expect(session.mainAbsent.get()).toBe(true);
		expect(session.branch.get()).toBe("b2");
		expect((store.tab(`file:${ROOT}/index.html`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(webSource(session.doc).toString()).toBe(original);

		session.doc.transact(() => webSource(session.doc).insert(0, "x"), session.localOrigin);
		expect(isDirty(store.tab(`file:${ROOT}/index.html`)!)).toBe(false);
		expect(webSource(session.doc).toString()).toBe(original);

		// Return on main (updated content): reloads cleanly, clears mainAbsent and disk, 0 writes!
		const updated = `${original}<!-- back -->\n`;
		node.branch = "main";
		node.putText(`${ROOT}/index.html`, updated);
		const backRefresh = session.refresh();
		await vi.advanceTimersByTimeAsync(3_000);
		await backRefresh;

		expect(node.writes).toHaveLength(0);
		expect(session.mainAbsent.get()).toBe(false);
		expect(session.branch.get()).toBe("main");
		expect((store.tab(`file:${ROOT}/index.html`) as FileTab).disk).toBeUndefined();
		expect(webSource(session.doc).toString()).toBe(updated);
		expect(node.files.get(`${ROOT}/index.html`)?.data).toBe(updated);

		// Now dirty index.html removed by branch switch -> stays on device, nothing is written on the other branch.
		session.doc.transact(() => webSource(session.doc).insert(webSource(session.doc).length, "<!-- unsaved -->\n"), session.localOrigin);
		expect(isDirty(store.tab(`file:${ROOT}/index.html`)!)).toBe(true);
		node.branch = "b2";
		node.files.delete(`${ROOT}/index.html`);
		const dirtyDel = session.refresh();
		await vi.advanceTimersByTimeAsync(5_000);
		await dirtyDel;

		expect(node.writes).toHaveLength(0);
		expect(session.mainAbsent.get()).toBe(false);
		expect((store.tab(`file:${ROOT}/index.html`) as FileTab).disk).toEqual({ kind: "deleted" });
		expect(session.attentionTabs.get().some((item) => item.path === "index.html")).toBe(true);

		// Back on main with the exact original bytes: saving simply goes on, once, without a question.
		node.branch = "main";
		node.putText(`${ROOT}/index.html`, updated);
		const dirtyBack = session.refresh();
		await vi.advanceTimersByTimeAsync(5_000);
		await dirtyBack;
		await session.refresh();
		await vi.advanceTimersByTimeAsync(5_000);

		expect(node.writes).toHaveLength(1);
		expect(node.files.get(`${ROOT}/index.html`)?.data).toBe(`${updated}<!-- unsaved -->\n`);
		expect(webSource(session.doc).toString()).toBe(`${updated}<!-- unsaved -->\n`);
		expect((store.tab(`file:${ROOT}/index.html`) as FileTab).disk).toBeUndefined();
		expect(isDirty(store.tab(`file:${ROOT}/index.html`)!)).toBe(false);
		expect(session.attentionTabs.get()).toEqual([]);

		session.close();
	});

	it("Y2: evicts a web sibling immediately when a later branch switch turns style.css into a symlink outside the folder", async () => {
		const html = `<!DOCTYPE html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1></body></html>\n`;
		node.putText(`${ROOT}/index.html`, html);
		node.putText(`${ROOT}/style.css`, "h1 { color: red; }\n");

		await store.open(`${ROOT}/index.html`);
		store.setWorkspaceKeys(new Set([`file:${ROOT}/index.html`]));
		const resolved = await resolveFolderRoot(files, `${ROOT}/index.html`, "/repo", store, "web");
		const session = createFolderSession(store, store.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: resolved.root,
			realRoot: resolved.listed.realRoot,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
		});
		await vi.advanceTimersByTimeAsync(200);

		const ctrl = new WebController(session);
		const renderHtml = async () => {
			let out = "";
			await ctrl.render(
				{
					enclosed: Promise.resolve(true),
					render: (m: { html: string }) => {
						out = m.html;
					},
				} as never,
				1,
				{ x: 0, y: 0 },
				() => true,
			);
			return { out, reports: ctrl.state.get().reports.map((r) => r.message) };
		};
		const before = await renderHtml();
		expect(before.out).toContain("color: red");

		// Branch switch replaces style.css with a symlink pointing outside the folder!
		node.branch = "b2";
		node.putText(`${ROOT}/style.css`, "/* OUTSIDE_SECRET_TEXT */\n", { realPath: "/outside/o.txt" });
		const refresh = session.refresh();
		await vi.advanceTimersByTimeAsync(2_000);
		await refresh;

		const after = await renderHtml();
		expect(after.out).not.toContain("OUTSIDE_SECRET_TEXT");
		expect(sourceFiles(session.doc).some((f) => f.path === "style.css")).toBe(false);
		expect(session.compile.unreadableResources?.().get("style.css")).toContain("outside");
		expect(after.reports.some((m) => m.includes("style.css") && m.includes("outside"))).toBe(true);

		session.close();
	});

	it("refuses web folder resources when connected to an old node lacking web-page-read capability", async () => {
		const html = `<!DOCTYPE html><html><head><link rel="stylesheet" href="style.css"></head><body><img src="pic.png"></body></html>\n`;
		node.putText(`${ROOT}/index.html`, html);
		node.putText(`${ROOT}/style.css`, "h1 { color: red; }\n");
		node.putBytes(`${ROOT}/pic.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));

		const oldFiles = new NodeFiles(
			{
				request: files.request.bind(files) as never,
				onEvent: () => () => {},
			} as never,
			{ safeWrite: true, folderReview: true, canReadBytes: true },
		);
		const oldStore = new EditorStore();
		oldStore.setFiles(oldFiles);
		await oldStore.open(`${ROOT}/index.html`);
		oldStore.setWorkspaceKeys(new Set([`file:${ROOT}/index.html`]));
		const session = createFolderSession(oldStore, oldStore.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: ROOT,
			realRoot: ROOT,
			mainPath: "index.html",
			openedRelPath: "index.html",
			initialPaths: ["index.html", "style.css", "pic.png"],
			nodeName: "Old Mac",
		});
		await vi.advanceTimersByTimeAsync(200);

		expect(sourceFiles(session.doc).some((f) => f.path === "style.css")).toBe(false);
		await expect(session.assets.get("pic.png")).rejects.toThrow(/Update Pika on Old Mac/i);

		session.close();
		oldStore.dispose();
	});

	it("blocks a Review copy whose modified or added stylesheet is a symlink pointing outside the copy root", async () => {
		const html = `<!DOCTYPE html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Hi</h1></body></html>\n`;
		const cssBase = "h1 { color: red; }\n";
		const copyRoot = "/tmp/review-copy/site";
		node.putText(`${ROOT}/index.html`, html);
		node.putText(`${ROOT}/style.css`, cssBase);
		node.putText(`${copyRoot}/index.html`, html);
		node.putText(`${copyRoot}/style.css`, "/* COPY_OUTSIDE_SECRET */\n", { realPath: "/outside/secret.txt" });

		const prop: FolderFileProposalInfo = {
			id: "prop-symlink",
			agentId: "agent-1",
			sessionId: "sess-1",
			tree: "/repo",
			basePath: ROOT,
			copyPath: copyRoot,
			state: "open",
			createdAt: 1,
			updatedAt: 1,
			files: [
				{
					path: "style.css",
					kind: "modified",
					ownerPath: `${ROOT}/style.css`,
					basePath: `${ROOT}/style.css`,
					copyPath: `${copyRoot}/style.css`,
				},
			],
		};
		node.proposals = [prop];
		node.reviewMode = "review";

		await store.open(`${ROOT}/index.html`);
		store.setWorkspaceKeys(new Set([`file:${ROOT}/index.html`]));
		const resolved = await resolveFolderRoot(files, `${ROOT}/index.html`, "/repo", store, "web");
		const session = createFolderSession(store, store.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: resolved.root,
			realRoot: resolved.listed.realRoot,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
		});
		await vi.advanceTimersByTimeAsync(200);

		const snap = await readFolderProposals(files, ROOT);
		expect(snap.copies).toHaveLength(1);
		const proposed = createProposedFolderSession(session, files, snap.copies[0]!, "web", "Mac Studio");
		const ctrl = new WebController(proposed);
		let out = "";
		await ctrl.render(
			{
				enclosed: Promise.resolve(true),
				render: (m: { html: string }) => {
					out = m.html;
				},
			} as never,
			1,
			{ x: 0, y: 0 },
			() => true,
		);
		expect(out).not.toContain("COPY_OUTSIDE_SECRET");
		expect(sourceFiles(proposed.doc).some((f) => f.path === "style.css")).toBe(false);
		expect(ctrl.state.get().reports.some((r) => r.message.includes("style.css") && r.message.includes("outside"))).toBe(true);

		proposed.close();
		session.close();
	});

	it("bundles allowed folder data files (JSON/CSV/TXT/SVG) for fetch & XHR while keeping .env, ignored, outside, and symlink targets blocked", async () => {
		const texts = new Map<string, string>([
			["index.html", "<!doctype html><html><body>hi</body></html>"],
			["trail.json", '{"km":6,"walkers":3}'],
			["data/points.csv", "a,b\n1,2\n"],
			["notes.txt", "Bring water"],
			["icon.svg", "<svg><circle/></svg>"],
			[".env", "SECRET_ENV=1"],
			["link.json", '{"leaked":true}'],
		]);
		const rejected = new Map<string, string>([["link.json", "leads outside this folder and cannot be loaded."]]);
		const res = await bundleWebFolderHtml({
			html: texts.get("index.html")!,
			entryPath: "index.html",
			still: false,
			texts,
			rejected,
			readBinary: async () => undefined,
		});
		// Head script must be single-line (0 extra newlines) and never include .env or rejected link.json.
		expect(res.html.split("\n")).toHaveLength(1);
		expect(res.html).toContain("trail.json");
		expect(res.html).toContain("data/points.csv");
		expect(res.html).toContain("notes.txt");
		expect(res.html).toContain("icon.svg");
		expect(res.html).not.toContain("SECRET_ENV");
		expect(res.html).not.toContain("leaked");

		// In still mode (Firefox without Connection-Allowlist), no head script is injected at all.
		const stillRes = await bundleWebFolderHtml({
			html: texts.get("index.html")!,
			entryPath: "index.html",
			still: true,
			texts,
			rejected,
			readBinary: async () => undefined,
		});
		expect(stillRes.html).toBe(texts.get("index.html"));

		// Extract and execute the head script against stubbed fetch/XHR/parent.postMessage in a clean realm.
		const match = /<script data-pika-folder-head="">([\s\S]*?)<\/script>/.exec(res.html);
		expect(match).toBeTruthy();
		const posted: unknown[] = [];
		const nativeFetchCalls: string[] = [];
		const fakeWindow: Record<string, unknown> = {
			Response,
			Promise,
			Blob,
			TextEncoder,
			URL,
			fetch: async (input: unknown) => {
				nativeFetchCalls.push(String(input));
				throw new TypeError("blocked by CSP");
			},
			XMLHttpRequest: class FakeXhr extends EventTarget {
				responseType = "";
				open(_m: string, url: string) {
					nativeFetchCalls.push(`xhr:${url}`);
				}
				send() {
					throw new Error("blocked by CSP");
				}
				getResponseHeader() {
					return null;
				}
				getAllResponseHeaders() {
					return "";
				}
			},
			parent: {
				postMessage(msg: unknown) {
					posted.push(msg);
				},
			},
		};
		const fn = new Function("window", "document", match![1]!);
		fn(fakeWindow, { currentScript: null });

		const runFetch = fakeWindow.fetch as typeof fetch;
		const jsonRes = await runFetch("./trail.json?v=1");
		expect(jsonRes.status).toBe(200);
		expect(await jsonRes.json()).toEqual({ km: 6, walkers: 3 });

		const csvRes = await runFetch("data/points.csv");
		expect(csvRes.headers.get("content-type")).toContain("text/csv");
		expect(await csvRes.text()).toBe("a,b\n1,2\n");

		const txtRes = await runFetch("notes.txt");
		expect(await txtRes.text()).toBe("Bring water");

		const svgRes = await runFetch("./icon.svg");
		expect(svgRes.headers.get("content-type")).toContain("image/svg+xml");
		expect(await svgRes.text()).toBe("<svg><circle/></svg>");

		// XHR for allowed JSON works (async + responseType="json")
		const XhrCtor = fakeWindow.XMLHttpRequest as new () => XMLHttpRequest;
		const xhr = new XhrCtor();
		xhr.responseType = "json";
		xhr.open("GET", "./trail.json");
		const loaded = new Promise<void>((resolve) => xhr.addEventListener("load", () => resolve()));
		xhr.send();
		await loaded;
		expect(xhr.status).toBe(200);
		expect(xhr.response).toEqual({ km: 6, walkers: 3 });
		expect(xhr.getResponseHeader("content-type")).toContain("application/json");

		// Disallowed targets (.env, ignored.json, link.json, ../outside.json, external) MUST fail AND post folder-blocked.
		for (const bad of [".env", "./ignored.json", "./link.json", "../outside.json", "https://evil.example/x"]) {
			await expect(runFetch(bad)).rejects.toThrow(/blocked by CSP/);
		}
		expect(posted).toEqual(
			expect.arrayContaining([
				{ pika: "doc-page", type: "folder-blocked", ref: ".env" },
				{ pika: "doc-page", type: "folder-blocked", ref: "./ignored.json" },
				{ pika: "doc-page", type: "folder-blocked", ref: "./link.json" },
				{ pika: "doc-page", type: "folder-blocked", ref: "../outside.json" },
				{ pika: "doc-page", type: "folder-blocked", ref: "https://evil.example/x" },
			]),
		);
	});

	it("opens sibling HTML links in the preview via navigatePreview/backPreview and refuses non-folder links", async () => {
		node.putText(`${ROOT}/index.html`, '<!doctype html><html><body><a href="notes.html#water">Trail notes</a></body></html>');
		node.putText(`${ROOT}/notes.html`, "<!doctype html><html><body><h1 id=water>Bring water</h1></body></html>");
		node.putText(`${ROOT}/styles.css`, "body { color: green; }");

		await store.open(`${ROOT}/index.html`);
		const resolved = await resolveFolderRoot(files, `${ROOT}/index.html`, "/repo", store, "web");
		const session = createFolderSession(store, store.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: resolved.root,
			realRoot: resolved.listed.realRoot,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
		});
		await vi.advanceTimersByTimeAsync(150);

		const ctrl = new WebController(session);
		let renderedHtml = "";
		const fakeFrame = {
			enclosed: Promise.resolve(true),
			render: (m: { html: string }) => {
				renderedHtml = m.html;
			},
		} as never;

		await ctrl.render(fakeFrame, 1, { x: 0, y: 0 }, () => true);
		expect(renderedHtml).toContain("Trail notes");

		// Verify the head script posts folder-link ONLY for allowed sibling HTML links, never external/outside/non-HTML.
		const headMatch = /<script data-pika-folder-head="">([\s\S]*?)<\/script>/.exec(renderedHtml);
		expect(headMatch).toBeTruthy();
		const posted: unknown[] = [];
		const clickListeners: ((ev: unknown) => void)[] = [];
		const fakeWin: Record<string, unknown> = {
			Response,
			Promise,
			Blob,
			TextEncoder,
			URL,
			addEventListener(type: string, fn: (ev: unknown) => void) {
				if (type === "click") clickListeners.push(fn);
			},
			parent: {
				postMessage(msg: unknown) {
					posted.push(msg);
				},
			},
		};
		new Function("window", "document", headMatch![1]!)(fakeWin, { currentScript: null });
		expect(clickListeners).toHaveLength(1);
		const fireClick = (href: string) => {
			const linkNode = {
				nodeType: 1,
				localName: "a",
				getAttribute: (name: string) => (name === "href" ? href : null),
				getAttributeNS: () => null,
			};
			clickListeners[0]!({ composedPath: () => [linkNode] });
		};
		fireClick("notes.html#water");
		fireClick("https://example.com");
		fireClick("../outside.html");
		fireClick(".env");
		fireClick("styles.css");
		expect(posted).toEqual([{ pika: "doc-page", type: "folder-link", path: "notes.html", hash: "water" }]);

		// Controller validates target strictly against sibling HTML files
		expect(ctrl.navigatePreview("../outside.html")).toBe(false);
		expect(ctrl.navigatePreview("styles.css")).toBe(false);
		expect(ctrl.navigatePreview("missing.html")).toBe(false);
		expect(ctrl.navigatePreview("notes.html", "water")).toBe(true);
		expect(ctrl.state.get().previewPath).toBe("notes.html");
		expect(ctrl.state.get().previewHistory).toEqual(["index.html"]);

		await ctrl.render(fakeFrame, 2, { x: 0, y: 0 }, () => true);
		expect(renderedHtml).toContain("Bring water");

		// Back returns to index.html and clears history
		ctrl.backPreview();
		expect(ctrl.state.get().previewPath).toBeUndefined();
		expect(ctrl.state.get().previewHistory).toEqual([]);
		await ctrl.render(fakeFrame, 3, { x: 0, y: 0 }, () => true);
		expect(renderedHtml).toContain("Trail notes");

		session.close();
	});

	it("draws an HTML folder page still immediately on ready and enables ./data.json and sibling links only after enclosed=true", async () => {
		node.putText(
			`${ROOT}/index.html`,
			'<!doctype html><html><body><h1>Folder Page</h1><a href="notes.html">Notes</a><script>fetch("./data.json")</script></body></html>',
		);
		node.putText(`${ROOT}/data.json`, JSON.stringify({ status: "ok" }));
		node.putText(`${ROOT}/notes.html`, "<!doctype html><html><body><h1>Sibling Page</h1></body></html>");

		await store.open(`${ROOT}/index.html`);
		const resolved = await resolveFolderRoot(files, `${ROOT}/index.html`, "/repo", store, "web");
		const session = createFolderSession(store, store.tab(`file:${ROOT}/index.html`) as FileTab, {
			modeType: "web",
			root: resolved.root,
			realRoot: resolved.listed.realRoot,
			mainPath: resolved.mainPath,
			openedRelPath: resolved.openedRelPath,
			initialPaths: resolved.listed.paths,
		});
		await vi.advanceTimersByTimeAsync(150);

		const ctrl = new WebController(session);
		const rendered: { html: string; still: boolean }[] = [];
		let enclosedState: boolean | undefined;
		let resolveEnclosed!: (yes: boolean) => void;
		const fakeFrame = {
			ready: Promise.resolve(),
			enclosed: new Promise<boolean>((resolve) => {
				resolveEnclosed = resolve;
			}),
			get enclosedState() {
				return enclosedState;
			},
			render: (m: { html: string; still: boolean }) => {
				rendered.push({ html: m.html, still: m.still });
			},
		} as never;

		// 1. Before enclosed resolves: draws still at once with nonce CSP, no data-pika-folder-head script, and enclosed stays undefined
		await ctrl.render(fakeFrame, 1, { x: 0, y: 0 }, () => true);
		expect(rendered).toHaveLength(1);
		expect(rendered[0]!.still).toBe(true);
		expect(rendered[0]!.html).toContain("Folder Page");
		expect(rendered[0]!.html).toContain("script-src 'nonce-");
		expect(rendered[0]!.html).not.toContain("data-pika-folder-head");
		expect(ctrl.state.get().enclosed).toBeUndefined();

		// 2. When enclosed resolves false (WebKit/Firefox): stays still and never enables scripts
		enclosedState = false;
		resolveEnclosed(false);
		await ctrl.render(fakeFrame, 2, { x: 0, y: 0 }, () => true);
		expect(rendered[1]!.still).toBe(true);
		expect(rendered[1]!.html).toContain("script-src 'nonce-");
		expect(rendered[1]!.html).not.toContain("data-pika-folder-head");
		expect(ctrl.state.get().enclosed).toBe(false);

		// 3. When enclosed resolves true (Chromium): live render enables ./data.json and sibling links
		enclosedState = true;
		await ctrl.render(fakeFrame, 3, { x: 0, y: 0 }, () => true);
		expect(rendered[2]!.still).toBe(false);
		expect(rendered[2]!.html).not.toContain("script-src 'nonce-");
		expect(rendered[2]!.html).toContain("data-pika-folder-head");
		expect(ctrl.state.get().enclosed).toBe(true);

		session.close();
	});
});
