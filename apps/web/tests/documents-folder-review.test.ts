// @vitest-environment jsdom
import { resolveFileAnchor, sourceFiles } from "@pika/docs-source";
import { isSafeId, toBase64Url } from "@pika/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFolderSession } from "../src/documents/files/folder";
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
import { sha256TextHex } from "../src/lib/sha256";
import { NodeRequestError } from "../src/nodes/channel";
import type { FileReview, NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";

interface MockEntry {
	kind: "text" | "binary";
	data?: string;
	bytes?: Uint8Array;
	mtimeMs: number;
}

class MockReviewNode {
	files = new Map<string, MockEntry>();
	proposals: FolderFileProposalInfo[] = [];
	reviewMode: "direct" | "review" = "review";
	reviewSetCalls: Requests["review.set"][] = [];
	readBytesCalls: { path: string; offset: number; length?: number; root?: string }[] = [];
	canReadBytes = true;
	folderReview = true;
	branch = "main";
	#listeners = new Set<(event: NodeEvent) => void>();
	#nextWatch = 0;

	putText(path: string, data: string): string {
		const prev = this.files.get(path);
		this.files.set(path, { kind: "text", data, mtimeMs: (prev?.mtimeMs ?? 0) + 1 });
		return sha256TextHex(data);
	}

	putBytes(path: string, bytes: Uint8Array): void {
		const prev = this.files.get(path);
		this.files.set(path, { kind: "binary", bytes, mtimeMs: (prev?.mtimeMs ?? 0) + 1 });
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
						return { paths, truncated: false } as Results[K];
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
							stat: { size: data.length, mtimeMs: entry.mtimeMs, ctimeMs: entry.mtimeMs, hash: sha256TextHex(data) },
						} as Results[K];
					}
					if (type === "fs.readBytes") {
						const req = params as { path: string; offset: number; length?: number; root?: string };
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
						return {
							stat: { size: req.data.length, mtimeMs, ctimeMs: mtimeMs, hash: sha256TextHex(req.data) },
						} as Results[K];
					}
					if (type === "fs.watch") {
						return { watch: `w-${++this.#nextWatch}` } as Results[K];
					}
					if (type === "fs.unwatch") {
						return {} as Results[K];
					}
					if (type === "git.status") {
						return { top: "/repo", branch: this.branch, entries: [], truncated: false } as unknown as Results[K];
					}
					if (type === "review.list") {
						const { path } = params as Requests["review.list"];
						const res: FileReview = {
							path: path ?? "/repo/paper",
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
			{ safeWrite: true, canReadBytes: this.canReadBytes, folderReview: this.folderReview },
		);
	}
}

describe("folderReview", () => {
	let node: MockReviewNode;
	let store: EditorStore;
	let files: NodeFiles;

	const ROOT = "/repo/paper";
	const TREE = "/repo/.git/pika/review/p1/tree";
	const BASE_DIR = "/repo/.git/pika/review/p1/bases";
	const COPY_DIR = `${TREE}/paper`;

	beforeEach(async () => {
		vi.useFakeTimers();
		node = new MockReviewNode();
		store = new EditorStore();
		files = node.connect();
		await store.setFiles(files);
	});

	afterEach(() => {
		store.dispose();
		vi.useRealTimers();
	});

	it("reads multi-file folder proposals (modified, added, deleted), builds file anchors, and preserves revision", async () => {
		const mainBase = "\\documentclass{article}\nAlpha line.\nKeep line.\nDelete me.\n";
		const mainCopy = "\\documentclass{article}\nAlpha improved.\nKeep line.\n";
		const secBase = "\\section{Intro}\nOld sentence.\n";
		const secCopy = "\\section{Intro}\nNew sentence.\n";
		const newFileText = "\\section{Appendix}\nExtra material.\n";
		const oldObsText = "\\section{Old}\nTo delete.\n";

		node.putText(`${ROOT}/main.tex`, mainBase);
		node.putText(`${ROOT}/sections/intro.tex`, secBase);
		node.putText(`${ROOT}/sections/obsolete.tex`, oldObsText);

		node.putText(`${BASE_DIR}/main.tex`, mainBase);
		node.putText(`${COPY_DIR}/main.tex`, mainCopy);
		node.putText(`${BASE_DIR}/sections/intro.tex`, secBase);
		node.putText(`${COPY_DIR}/sections/intro.tex`, secCopy);
		node.putText(`${COPY_DIR}/sections/appendix.tex`, newFileText);
		node.putText(`${BASE_DIR}/sections/obsolete.tex`, oldObsText);

		node.proposals = [
			{
				id: "prop-1",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				name: "Writer",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "main.tex",
						basePath: `${BASE_DIR}/main.tex`,
						copyPath: `${COPY_DIR}/main.tex`,
						ownerPath: `${ROOT}/main.tex`,
						kind: "modified",
					},
					{
						path: "sections/intro.tex",
						basePath: `${BASE_DIR}/sections/intro.tex`,
						copyPath: `${COPY_DIR}/sections/intro.tex`,
						ownerPath: `${ROOT}/sections/intro.tex`,
						kind: "modified",
					},
					{
						path: "sections/appendix.tex",
						copyPath: `${COPY_DIR}/sections/appendix.tex`,
						ownerPath: `${ROOT}/sections/appendix.tex`,
						kind: "added",
					},
					{
						path: "sections/obsolete.tex",
						basePath: `${BASE_DIR}/sections/obsolete.tex`,
						ownerPath: `${ROOT}/sections/obsolete.tex`,
						kind: "deleted",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/intro.tex", "sections/obsolete.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const snap1 = await readFolderProposals(files, ROOT);
		const snap2 = await readFolderProposals(files, ROOT, snap1);
		expect(snap1.copies).toHaveLength(1);
		expect(snap2.copies[0]!.revision).toBe(snap1.copies[0]!.revision);
		expect(snap1.copies[0]!.files.map((f) => `${f.path}:${f.kind}`)).toEqual([
			"main.tex:modified",
			"sections/intro.tex:modified",
			"sections/appendix.tex:added",
			"sections/obsolete.tex:deleted",
		]);
		expect(snap1.copies[0]!.files[2]!.base.hash).toBe(ABSENT_HASH);
		expect(snap1.copies[0]!.files[3]!.proposed.hash).toBe(ABSENT_HASH);

		const proposal = describeFolderCopy(snap1.copies[0]!, session, "node-1");
		expect(proposal.edits.some((e) => e.label.startsWith("sections/intro.tex, line "))).toBe(true);
		expect(proposal.edits.some((e) => e.label === "New file: sections/appendix.tex" && e.kind === "inserted")).toBe(true);
		expect(proposal.edits.some((e) => e.label === "Delete sections/obsolete.tex" && e.kind === "deleted")).toBe(true);

		// Pure deletion in main.tex has widened >=1-char file anchor so Monaco highlights it.
		const delEdit = proposal.edits.find((e) => e.label.startsWith("main.tex") && e.kind === "deleted");
		expect(delEdit?.anchor).toBeDefined();
		const resolved = resolveFileAnchor(session.doc, delEdit!.anchor!);
		expect(resolved).not.toBeNull();
		expect(resolved!.to).toBeGreaterThan(resolved!.from);

		session.close();
	});

	it("accepts modified (preserving CRLF+BOM) & added files, rejects edits, handles conflicts, and undoes decisions", async () => {
		const secBase = "\uFEFF\\section{Method}\r\nFirst draft.\r\nSecond draft.\r\n";
		const secCopy = "\uFEFF\\section{Method}\r\nFirst refined.\r\nSecond draft.\r\n";
		const addedRaw = "\\section{Added}\nFresh file.\n";

		node.putText(`${ROOT}/main.tex`, "\\documentclass{article}\nMain\n");
		node.putText(`${ROOT}/sections/method.tex`, secBase);
		node.putText(`${BASE_DIR}/sections/method.tex`, secBase);
		node.putText(`${COPY_DIR}/sections/method.tex`, secCopy);
		node.putText(`${COPY_DIR}/appendix/proofs.tex`, addedRaw);

		node.proposals = [
			{
				id: "prop-2",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				name: "Editor",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "sections/method.tex",
						basePath: `${BASE_DIR}/sections/method.tex`,
						copyPath: `${COPY_DIR}/sections/method.tex`,
						ownerPath: `${ROOT}/sections/method.tex`,
						kind: "modified",
					},
					{
						path: "appendix/proofs.tex",
						copyPath: `${COPY_DIR}/appendix/proofs.tex`,
						ownerPath: `${ROOT}/appendix/proofs.tex`,
						kind: "added",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/method.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const snapshot = await readFolderProposals(files, ROOT);
		const copy = snapshot.copies[0]!;
		const modEditId = copy.files[0]!.changes[0]!.id;
		const addEditId = copy.files[1]!.changes[0]!.id;
		const history: FolderDecision[] = [];

		// 1. Accept modified file edit -> preserves BOM + CRLF on disk and records undoable inverse.
		const acceptMod = await decideFolderFiles(
			{ files, store, session },
			snapshot,
			"accept",
			[{ id: modEditId, revision: copy.revision }],
			(entry) => {
				const idx = history.findIndex((d) => d.id === entry.id);
				if (idx >= 0) history[idx] = entry;
				else history.push(entry);
			},
			history,
		);
		expect(acceptMod.result.decided).toEqual([modEditId]);
		expect(node.files.get(`${ROOT}/sections/method.tex`)?.data).toBe(secCopy);
		const acceptCall = node.reviewSetCalls.at(-1)!.change as unknown as { kind: string; file?: string; savedHash?: string };
		expect(acceptCall.kind).toBe("accept");
		expect(acceptCall.file).toBe("sections/method.tex");
		expect(acceptCall.savedHash).toBe(sha256TextHex(secCopy));

		// 2. Undo accepted modified edit -> restores original CRLF + BOM text!
		const undoable = history.find((d) => d.file === "sections/method.tex" && d.inverse);
		expect(undoable).toBeDefined();
		await undoFolderDecision({ files, store, session }, undoable!);
		expect(node.files.get(`${ROOT}/sections/method.tex`)?.data).toBe(secBase);

		// 3. Accept added file in a brand-new subdirectory -> sends review.set with baseHash=ABSENT_HASH & savedHash=ABSENT_HASH, node creates parent dirs + file, refreshes folder!
		const acceptAdd = await decideFolderFiles(
			{ files, store, session },
			snapshot,
			"accept",
			[{ id: addEditId, revision: copy.revision }],
			(entry) => void history.push(entry),
			history,
		);
		expect(acceptAdd.result.decided).toEqual([addEditId]);
		expect(node.files.get(`${ROOT}/appendix/proofs.tex`)?.data).toBe(addedRaw);
		expect(sourceFiles(session.doc).some((f) => f.path === "appendix/proofs.tex")).toBe(true);
		const addCall = node.reviewSetCalls.at(-1)!.change as unknown as {
			kind: string;
			file?: string;
			baseHash?: string;
			savedHash?: string;
		};
		expect(addCall.kind).toBe("accept");
		expect(addCall.file).toBe("appendix/proofs.tex");
		expect(addCall.baseHash).toBe(ABSENT_HASH);
		expect(addCall.savedHash).toBe(ABSENT_HASH);

		// 4. Outdated conflict: owner edits the same line -> decideFolderFiles leaves it in `result.left` without overwriting owner's text.
		const methodFile = sourceFiles(session.doc).find((f) => f.path === "sections/method.tex")!;
		session.doc.transact(() => {
			const idx = methodFile.text!.toString().indexOf("First draft.");
			methodFile.text!.delete(idx, "First draft.".length);
			methodFile.text!.insert(idx, "Owner rewrite.");
		}, session.localOrigin);
		await session.saveAll();
		const conflictRes = await decideFolderFiles(
			{ files, store, session },
			snapshot,
			"accept",
			[{ id: modEditId, revision: copy.revision }],
			(entry) => void history.push(entry),
			history,
		);
		expect(conflictRes.result.decided).toEqual([]);
		expect(conflictRes.result.left).toHaveLength(1);
		expect(node.files.get(`${ROOT}/sections/method.tex`)?.data).toContain("Owner rewrite.");

		// 5. Reject modified file edit -> sends review.set reject with file path.
		const rejectMod = await decideFolderFiles(
			{ files, store, session },
			snapshot,
			"reject",
			[{ id: modEditId, revision: copy.revision }],
			(entry) => void history.push(entry),
			history,
		);
		expect(rejectMod.result.decided).toEqual([modEditId]);
		const rejectCall = node.reviewSetCalls.at(-1)!.change as unknown as { kind: string; file?: string };
		expect(rejectCall.kind).toBe("reject");
		expect(rejectCall.file).toBe("sections/method.tex");

		session.close();
	});

	it("builds read-only Proposed FolderSessions for LaTeX (compileFolder on copyPath) and Typst (readBytes on copyPath)", async () => {
		const latexMainBase = "\\documentclass{article}\nOriginal\n";
		const latexMainCopy = "\\documentclass{article}\nProposed\n";
		node.putText(`${ROOT}/main.tex`, latexMainBase);
		node.putText(`${BASE_DIR}/main.tex`, latexMainBase);
		node.putText(`${COPY_DIR}/main.tex`, latexMainCopy);
		node.putText(`${COPY_DIR}/new.tex`, "\\section{New}\n");

		node.proposals = [
			{
				id: "prop-latex",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 1,
				updatedAt: 2,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "main.tex",
						basePath: `${BASE_DIR}/main.tex`,
						copyPath: `${COPY_DIR}/main.tex`,
						ownerPath: `${ROOT}/main.tex`,
						kind: "modified",
					},
					{ path: "new.tex", copyPath: `${COPY_DIR}/new.tex`, ownerPath: `${ROOT}/new.tex`, kind: "added" },
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const latexSession = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);

		// Owner edits Current main.tex independently: Proposed merges owner's newer edit with agent's edit AND emits it in compile.overlays() so compiled PDF matches shown source 1:1.
		const mainText = sourceFiles(latexSession.doc).find((f) => f.path === "main.tex")!.text!;
		latexSession.doc.transact(() => mainText.insert(mainText.length, "% owner local edit\n"), latexSession.localOrigin);

		const latexSnap = await readFolderProposals(files, ROOT);
		const proposedLatex = createProposedFolderSession(latexSession, files, latexSnap.copies[0]!, "latex");
		const expectedMergedMain = `${latexMainCopy}% owner local edit\n`;
		expect(proposedLatex.readOnly).toBe(true);
		expect(proposedLatex.compile.root).toBe(COPY_DIR);
		expect(proposedLatex.compile.compileId.startsWith("review-")).toBe(true);
		expect(isSafeId(proposedLatex.compile.compileId)).toBe(true);
		expect(proposedLatex.compile.compileId).not.toBe(latexSession.compile.compileId);
		expect(
			sourceFiles(proposedLatex.doc)
				.find((f) => f.path === "main.tex")
				?.text?.toString(),
		).toBe(expectedMergedMain);
		expect(proposedLatex.compile.overlays().overlays).toEqual([{ path: "main.tex", text: expectedMergedMain }]);
		expect(proposedLatex.compile.hasUnsavedOverlays()).toBe(true);
		expect(sourceFiles(proposedLatex.doc).some((f) => f.path === "new.tex")).toBe(true);
		proposedLatex.close();
		latexSession.close();

		// Typst Proposed session loads BOTH existing and agent-added binary images from copyPath via fs.readBytes with versioned `@<rev>` ids.
		const typstRoot = "/repo/typst-doc";
		const typstCopy = `${TREE}/typst-doc`;
		const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 42]);
		const newPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 99]);
		node.putText(`${typstRoot}/main.typ`, '= Base\n#image("fig/plot.png")\n');
		node.putBytes(`${typstRoot}/fig/plot.png`, new Uint8Array([1, 2, 3]));
		node.putText(`${BASE_DIR}/main.typ`, '= Base\n#image("fig/plot.png")\n');
		node.putText(`${typstCopy}/main.typ`, '= Proposed\n#image("fig/plot.png")\n#image("fig/new.png")\n');
		node.putBytes(`${typstCopy}/fig/plot.png`, pngBytes);
		node.putBytes(`${typstCopy}/fig/new.png`, newPngBytes);
		node.proposals = [
			{
				id: "prop-typst",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 1,
				updatedAt: 2,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: typstCopy,
				pictures: [{ path: "typst-doc/fig/plot.png" }, { path: "typst-doc/fig/new.png" }],
				files: [
					{
						path: "main.typ",
						basePath: `${BASE_DIR}/main.typ`,
						copyPath: `${typstCopy}/main.typ`,
						ownerPath: `${typstRoot}/main.typ`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${typstRoot}/main.typ`);
		const typstTab = store.tab(`file:${typstRoot}/main.typ`) as FileTab;
		const typstSession = createFolderSession(store, typstTab, {
			modeType: "typst",
			root: typstRoot,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "fig/plot.png"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const typstSnap = await readFolderProposals(files, typstRoot);
		const typstRev = typstSnap.copies[0]!.revision;
		const proposedTypst = createProposedFolderSession(typstSession, files, typstSnap.copies[0]!, "typst", "Mac Studio");
		const asset = sourceFiles(proposedTypst.doc).find((f) => f.path === "fig/plot.png")?.asset;
		const addedAsset = sourceFiles(proposedTypst.doc).find((f) => f.path === "fig/new.png")?.asset;
		expect(asset?.id).toBe(`local:fig/plot.png@${typstRev}`);
		expect(addedAsset?.id).toBe(`local:fig/new.png@${typstRev}`);
		const loaded = await proposedTypst.assets.get(asset!.id);
		const loadedAdded = await proposedTypst.assets.get(addedAsset!.id);
		expect(loaded.bytes).toEqual(pngBytes);
		expect(loadedAdded.bytes).toEqual(newPngBytes);
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${typstCopy}/fig/new.png`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(typstCopy);
		await expect(proposedTypst.assets.get(`local:../secret.png@${typstRev}`)).rejects.toThrow(/valid path/i);
		proposedTypst.close();
		typstSession.close();
	});

	it("accepts unmodified deleted files via review.set and rejects deletion acceptance when owner edited the file", async () => {
		const delBase = "\\section{Legacy}\nOld text.\n";
		node.putText(`${ROOT}/main.tex`, "\\documentclass{article}\nMain\n");
		node.putText(`${ROOT}/sections/legacy.tex`, delBase);
		node.putText(`${BASE_DIR}/sections/legacy.tex`, delBase);
		node.proposals = [
			{
				id: "prop-del",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 1,
				updatedAt: 2,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "sections/legacy.tex",
						basePath: `${BASE_DIR}/sections/legacy.tex`,
						ownerPath: `${ROOT}/sections/legacy.tex`,
						kind: "deleted",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "sections/legacy.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const snapshot = await readFolderProposals(files, ROOT);
		const copy = snapshot.copies[0]!;
		const delId = copy.files[0]!.changes[0]!.id;

		// Owner edits legacy.tex -> accepting deletion is refused cleanly as outdated in `result.left`!
		const legacyText = sourceFiles(session.doc).find((f) => f.path === "sections/legacy.tex")!.text!;
		session.doc.transact(() => legacyText.insert(legacyText.length, "Keep this!\n"), session.localOrigin);
		await session.saveAll();

		const refused = await decideFolderFiles(
			{ files, store, session },
			snapshot,
			"accept",
			[{ id: delId, revision: copy.revision }],
			() => {},
		);
		expect(refused.result.decided).toEqual([]);
		expect(refused.result.left).toHaveLength(1);
		expect(node.files.has(`${ROOT}/sections/legacy.tex`)).toBe(true);

		// Revert owner's edit back to base -> accepting deletion sends review.set with copyHash=ABSENT_HASH and savedHash=hash(base)!
		session.undoStep("undo");
		await session.saveAll();
		const acceptPromise = decideFolderFiles(
			{ files, store, session },
			snapshot,
			"accept",
			[{ id: delId, revision: copy.revision }],
			() => {},
		);
		await vi.advanceTimersByTimeAsync(200);
		const accepted = await acceptPromise;
		expect(accepted.result.decided).toEqual([delId]);
		const delCall = node.reviewSetCalls.at(-1)!.change as unknown as {
			kind: string;
			file?: string;
			copyHash?: string;
			savedHash?: string;
		};
		expect(delCall.kind).toBe("accept");
		expect(delCall.file).toBe("sections/legacy.tex");
		expect(delCall.copyHash).toBe(ABSENT_HASH);
		expect(delCall.savedHash).toBe(sha256TextHex(delBase));
		expect(node.files.has(`${ROOT}/sections/legacy.tex`)).toBe(false);
		expect(sourceFiles(session.doc).some((f) => f.path === "sections/legacy.tex")).toBe(false);

		session.close();
	});

	it("STOP #3: keeps Proposed compiled overlays synced with owner edits on unmodified files and bumps revision on figure replacement/addition", async () => {
		const mainBase = "\\documentclass{article}\n\\input{a}\nBase main.\n";
		const mainCopy = "\\documentclass{article}\n\\input{a}\nProposed main.\n";
		const aBase = "Alpha base.\n";
		const aOwnerNew = "Alpha edited by owner after copy.\n";

		node.putText(`${ROOT}/main.tex`, mainBase);
		node.putText(`${ROOT}/a.tex`, aOwnerNew);
		node.putText(`${BASE_DIR}/main.tex`, mainBase);
		node.putText(`${COPY_DIR}/main.tex`, mainCopy);
		node.putText(`${COPY_DIR}/a.tex`, aBase);
		node.putBytes(`${COPY_DIR}/plot.pdf`, new Uint8Array([1, 2, 3, 4]));

		node.proposals = [
			{
				id: "prop-h",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "main.tex",
						basePath: `${BASE_DIR}/main.tex`,
						copyPath: `${COPY_DIR}/main.tex`,
						ownerPath: `${ROOT}/main.tex`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "a.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const snap1 = await readFolderProposals(files, ROOT);
		const proposed1 = createProposedFolderSession(session, files, snap1.copies[0]!, "latex");

		// Case h: owner edited a.tex after copy -> Proposed shows owner's a.tex AND passes it in compile.overlays() so PDF matches shown source 1:1.
		expect(
			sourceFiles(proposed1.doc)
				.find((f) => f.path === "a.tex")
				?.text?.toString(),
		).toBe(aOwnerNew);
		const overlays = proposed1.compile.overlays().overlays;
		expect(overlays).toContainEqual({ path: "a.tex", text: aOwnerNew });
		expect(sourceFiles(proposed1.doc).find((f) => f.path === "plot.pdf")?.asset?.id).toBe(`local:plot.pdf@${snap1.copies[0]!.revision}`);
		proposed1.close();

		// Agent replaces plot.pdf in place (same filename, new bytes/mtime) -> copy.revision MUST increment!
		node.putBytes(`${COPY_DIR}/plot.pdf`, new Uint8Array([9, 8, 7, 6, 5, 4]));
		const snap2 = await readFolderProposals(files, ROOT, snap1);
		expect(snap2.copies[0]!.revision).toBeGreaterThan(snap1.copies[0]!.revision);
		const proposed2 = createProposedFolderSession(session, files, snap2.copies[0]!, "latex");
		expect(sourceFiles(proposed2.doc).find((f) => f.path === "plot.pdf")?.asset?.id).toBe(`local:plot.pdf@${snap2.copies[0]!.revision}`);
		proposed2.close();

		// Agent adds fig/new.pdf -> copy.revision increments again and new figure appears in Proposed!
		node.putBytes(`${COPY_DIR}/fig/new.pdf`, new Uint8Array([0x25, 0x50, 0x44, 0x46]));
		const snap3 = await readFolderProposals(files, ROOT, snap2);
		expect(snap3.copies[0]!.revision).toBeGreaterThan(snap2.copies[0]!.revision);
		const proposed3 = createProposedFolderSession(session, files, snap3.copies[0]!, "latex");
		expect(sourceFiles(proposed3.doc).find((f) => f.path === "fig/new.pdf")?.asset?.id).toBe(
			`local:fig/new.pdf@${snap3.copies[0]!.revision}`,
		);
		proposed3.close();

		session.close();
	});

	it("Case f: makes non-editor files (Makefile) decidable (open, Accept all, Undo, Reject) and never lets a conflicted non-editor file block main.tex", async () => {
		const makeBase = "all:\r\n\tpdflatex main.tex\r\n";
		const makeCopy = "all:\r\n\tlualatex main.tex\r\n";
		const mainBase = "\\documentclass{article}\nOld body.\n";
		const mainCopy = "\\documentclass{article}\nNew body.\n";

		node.putText(`${ROOT}/Makefile`, makeBase);
		node.putText(`${ROOT}/main.tex`, mainBase);
		node.putText(`${BASE_DIR}/Makefile`, makeBase);
		node.putText(`${COPY_DIR}/Makefile`, makeCopy);
		node.putText(`${BASE_DIR}/main.tex`, mainBase);
		node.putText(`${COPY_DIR}/main.tex`, mainCopy);

		node.proposals = [
			{
				id: "prop-f",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				name: "Builder",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "Makefile",
						basePath: `${BASE_DIR}/Makefile`,
						copyPath: `${COPY_DIR}/Makefile`,
						ownerPath: `${ROOT}/Makefile`,
						kind: "modified",
					},
					{
						path: "main.tex",
						basePath: `${BASE_DIR}/main.tex`,
						copyPath: `${COPY_DIR}/main.tex`,
						ownerPath: `${ROOT}/main.tex`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const mainTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		// Notice Makefile is NOT loaded into the LaTeX editor (`initialPaths` has Makefile, classified as non-text/unopened).
		const session = createFolderSession(store, mainTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["Makefile", "main.tex"],
		});
		await vi.advanceTimersByTimeAsync(50);
		expect(session.entryByPath("Makefile")).toBeUndefined();

		const snap = await readFolderProposals(files, ROOT);
		const copy = snap.copies[0]!;
		const proposal = describeFolderCopy(copy, session, "node-1");

		// 1. Makefile card is `open` (NOT outdated with "This file is not open in the folder.")!
		const makeEdit = proposal.edits.find((e) => e.label.startsWith("Makefile, line "))!;
		const mainEdit = proposal.edits.find((e) => e.label.startsWith("main.tex, line "))!;
		expect(makeEdit).toBeDefined();
		expect(makeEdit.state).toBe("open");
		expect(mainEdit.state).toBe("open");

		// 2. Accept all decides BOTH Makefile (preserving CRLF) AND main.tex!
		const history: FolderDecision[] = [];
		const record = (entry: FolderDecision) => {
			const idx = history.findIndex((d) => d.id === entry.id);
			if (idx >= 0) history[idx] = entry;
			else history.push(entry);
		};
		const acceptAll = await decideFolderFiles(
			{ files, store, session },
			snap,
			"accept",
			[
				{ id: makeEdit.id, revision: copy.revision },
				{ id: mainEdit.id, revision: copy.revision },
			],
			record,
			history,
		);
		expect(acceptAll.result.left).toEqual([]);
		expect(acceptAll.result.decided).toEqual([makeEdit.id, mainEdit.id]);
		expect(node.files.get(`${ROOT}/Makefile`)?.data).toBe(makeCopy);
		expect(node.files.get(`${ROOT}/main.tex`)?.data).toBe(mainCopy);

		// 3. Undo accepted Makefile edit restores original CRLF bytes!
		const makeUndo = history.find((d) => d.file === "Makefile" && d.inverse)!;
		expect(makeUndo).toBeDefined();
		await undoFolderDecision({ files, store, session }, makeUndo);
		expect(node.files.get(`${ROOT}/Makefile`)?.data).toBe(makeBase);

		// 4. Reject Makefile alone succeeds cleanly!
		const rejectMake = await decideFolderFiles(
			{ files, store, session },
			snap,
			"reject",
			[{ id: makeEdit.id, revision: copy.revision }],
			record,
			history,
		);
		expect(rejectMake.result.decided).toEqual([makeEdit.id]);
		expect(rejectMake.result.left).toEqual([]);

		// 5. Conflict isolation: if Makefile was deleted/conflicted on disk, Accept all leaves Makefile in `result.left` AND STILL accepts main.tex!
		const mainUndo = history.find((d) => d.file === "main.tex" && d.inverse)!;
		await undoFolderDecision({ files, store, session }, mainUndo);
		node.putText(`${ROOT}/Makefile`, "all:\r\n\txelatex main.tex\r\n");
		const partialAccept = await decideFolderFiles(
			{ files, store, session },
			snap,
			"accept",
			[
				{ id: makeEdit.id, revision: copy.revision },
				{ id: mainEdit.id, revision: copy.revision },
			],
			record,
			history,
		);
		expect(partialAccept.result.left.map((l) => l.id)).toEqual([makeEdit.id]);
		expect(partialAccept.result.decided).toEqual([mainEdit.id]);
		expect(node.files.get(`${ROOT}/Makefile`)?.data).toBe("all:\r\n\txelatex main.tex\r\n");
		expect(node.files.get(`${ROOT}/main.tex`)?.data).toBe(mainCopy);

		session.close();
	});

	it("Case t (#2): strips repo subfolder prefix from info.pictures so Proposed never doubles paper/paper/plot.pdf", async () => {
		const mainBase = "= Base\n";
		const mainCopy = '= Proposed\n#image("plot.pdf")\n';
		const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3]);
		node.putText(`${ROOT}/main.typ`, mainBase);
		node.putText(`${BASE_DIR}/main.typ`, mainBase);
		node.putText(`${COPY_DIR}/main.typ`, mainCopy);
		node.putBytes(`${COPY_DIR}/plot.pdf`, pdfBytes);

		node.proposals = [
			{
				id: "prop-sub-pic",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				// Repo-relative picture path inside subfolder `paper/` (and an unrelated file outside `paper/`).
				pictures: [{ path: "paper/plot.pdf" }, { path: "other/ignore.png" }],
				files: [
					{
						path: "main.typ",
						basePath: `${BASE_DIR}/main.typ`,
						copyPath: `${COPY_DIR}/main.typ`,
						ownerPath: `${ROOT}/main.typ`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.typ`);
		const mainTab = store.tab(`file:${ROOT}/main.typ`) as FileTab;
		const session = createFolderSession(store, mainTab, {
			modeType: "typst",
			root: ROOT,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const snap = await readFolderProposals(files, ROOT);
		expect(snap.copies[0]!.copyAssets).toEqual(["plot.pdf"]);
		const proposed = createProposedFolderSession(session, files, snap.copies[0]!, "typst");
		const asset = sourceFiles(proposed.doc).find((f) => f.path === "plot.pdf")?.asset;
		expect(asset?.id).toBe(`local:plot.pdf@${snap.copies[0]!.revision}`);
		expect(sourceFiles(proposed.doc).some((f) => f.path === "paper/plot.pdf")).toBe(false);
		const loaded = await proposed.assets.get(asset!.id);
		expect(loaded.bytes).toEqual(pdfBytes);
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${COPY_DIR}/plot.pdf`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(COPY_DIR);

		proposed.close();
		session.close();
	});

	it("#3: Typst Proposed loads owner's replaced unmodified figure live while LaTeX Proposed warns explicitly", async () => {
		// 1. Typst: owner replaces fig.png on disk (agent did NOT touch fig.png) while agent adds new.png.
		const typstRoot = "/repo/typst-sub";
		const typstCopy = `${TREE}/typst-sub`;
		const oldFig = new Uint8Array([1, 2, 3]);
		const ownerNewFig = new Uint8Array([9, 9, 9, 9, 9]);
		const agentNewFig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 7]);

		node.putText(`${typstRoot}/main.typ`, '= Base\n#image("fig.png")\n');
		node.putBytes(`${typstRoot}/fig.png`, oldFig);
		node.putText(`${BASE_DIR}/main.typ`, '= Base\n#image("fig.png")\n');
		node.putText(`${typstCopy}/main.typ`, '= Proposed\n#image("fig.png")\n#image("new.png")\n');
		node.putBytes(`${typstCopy}/fig.png`, oldFig);
		node.putBytes(`${typstCopy}/new.png`, agentNewFig);

		node.proposals = [
			{
				id: "prop-owner-fig-typst",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: typstCopy,
				pictures: [{ path: "typst-sub/new.png" }],
				files: [
					{
						path: "main.typ",
						basePath: `${BASE_DIR}/main.typ`,
						copyPath: `${typstCopy}/main.typ`,
						ownerPath: `${typstRoot}/main.typ`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${typstRoot}/main.typ`);
		const typstTab = store.tab(`file:${typstRoot}/main.typ`) as FileTab;
		const typstSession = createFolderSession(store, typstTab, {
			modeType: "typst",
			root: typstRoot,
			mainPath: "main.typ",
			openedRelPath: "main.typ",
			initialPaths: ["main.typ", "fig.png"],
		});
		await vi.advanceTimersByTimeAsync(50);

		// Owner replaces fig.png on disk and refreshes folder -> owner asset version bumps to @2.
		node.putBytes(`${typstRoot}/fig.png`, ownerNewFig);
		await typstSession.refresh();
		const liveOwnerAssetId = sourceFiles(typstSession.doc).find((f) => f.path === "fig.png")?.asset?.id;
		expect(liveOwnerAssetId).toBe("local:fig.png@2");

		const typstSnap = await readFolderProposals(files, typstRoot);
		const proposedTypst = createProposedFolderSession(typstSession, files, typstSnap.copies[0]!, "typst");
		const proposedFig = sourceFiles(proposedTypst.doc).find((f) => f.path === "fig.png")?.asset;
		const proposedNew = sourceFiles(proposedTypst.doc).find((f) => f.path === "new.png")?.asset;
		// Unmodified figure carries the owner's live asset id and loads owner's NEW bytes from typstRoot!
		expect(proposedFig?.id).toBe(liveOwnerAssetId);
		const loadedOwnerFig = await proposedTypst.assets.get(proposedFig!.id);
		expect(loadedOwnerFig.bytes).toEqual(ownerNewFig);
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${typstRoot}/fig.png`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(typstRoot);
		// Agent-added figure still loads from typstCopy!
		const loadedAgentNew = await proposedTypst.assets.get(proposedNew!.id);
		expect(loadedAgentNew.bytes).toEqual(agentNewFig);
		expect(node.readBytesCalls.at(-1)?.path).toBe(`${typstCopy}/new.png`);
		expect(node.readBytesCalls.at(-1)?.root).toBe(typstCopy);
		proposedTypst.close();
		typstSession.close();

		// 2. LaTeX: owner replaces fig.pdf on disk (agent did NOT touch fig.pdf) -> Proposed surfaces a clear warning naming fig.pdf!
		const latexMainBase = "\\documentclass{article}\n\\includegraphics{fig.pdf}\n";
		const latexMainCopy = "\\documentclass{article}\n\\includegraphics{fig.pdf}\nNew text.\n";
		node.putText(`${ROOT}/main.tex`, latexMainBase);
		node.putBytes(`${ROOT}/fig.pdf`, new Uint8Array([1, 2, 3]));
		node.putText(`${BASE_DIR}/main.tex`, latexMainBase);
		node.putText(`${COPY_DIR}/main.tex`, latexMainCopy);
		node.putBytes(`${COPY_DIR}/fig.pdf`, new Uint8Array([1, 2, 3]));
		// Owner replaces fig.pdf AFTER copy was made (newer mtime + different size).
		node.putBytes(`${ROOT}/fig.pdf`, new Uint8Array([7, 7, 7, 7, 7, 7]));

		node.proposals = [
			{
				id: "prop-owner-fig-latex",
				kind: "folder",
				state: "open",
				agentId: "agent-1",
				createdAt: 100,
				updatedAt: 200,
				tree: TREE,
				basePath: BASE_DIR,
				copyPath: COPY_DIR,
				files: [
					{
						path: "main.tex",
						basePath: `${BASE_DIR}/main.tex`,
						copyPath: `${COPY_DIR}/main.tex`,
						ownerPath: `${ROOT}/main.tex`,
						kind: "modified",
					},
				],
			},
		];

		await store.open(`${ROOT}/main.tex`);
		const latexTab = store.tab(`file:${ROOT}/main.tex`) as FileTab;
		const latexSession = createFolderSession(store, latexTab, {
			modeType: "latex",
			root: ROOT,
			mainPath: "main.tex",
			openedRelPath: "main.tex",
			initialPaths: ["main.tex", "fig.pdf"],
		});
		await vi.advanceTimersByTimeAsync(50);

		const latexSnap = await readFolderProposals(files, ROOT);
		const proposedLatex = createProposedFolderSession(latexSession, files, latexSnap.copies[0]!, "latex");
		expect(
			proposedLatex.compile.folderWarnings().some((w) => w.path === "fig.pdf" && /fig\.pdf.*changed in your folder/i.test(w.message)),
		).toBe(true);
		proposedLatex.close();
		latexSession.close();
	});
});
