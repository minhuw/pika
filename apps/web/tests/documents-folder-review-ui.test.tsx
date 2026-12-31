// @vitest-environment jsdom
/** Folder Review UI in OpenFile for LaTeX & Typst: Direct/Review toggle, Current|Proposed compilation from owner vs copy, Accept/Reject, remark path routing, and old-node upgrade hint. */
import { createHash } from "node:crypto";
import {
	type FileProposal,
	LATEX_LIMITS,
	type LatexCompileResult,
	type Requests as ProtoRequests,
	type Results as ProtoResults,
} from "@pika/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFolderProposals } from "../src/documents/files/folderReview";
import type { DocumentMachine, DocumentMachines, LatexRequest } from "../src/documents/host";
import type { PdfReader } from "../src/documents/modes/latex/engine/pdf";
import type { EngineInput, EngineResult, TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import { NodeRequestError } from "../src/nodes/channel";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { monaco } from "../src/nodes/monaco/setup";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";

vi.mock("../src/documents/modes/latex/engine/pdf", () => ({
	createPdfReader: (): PdfReader => ({
		async open(bytes) {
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

const typstCompiledInputs: EngineInput[] = [];
vi.mock("../src/documents/modes/typst/engine/typst", () => ({
	startTypstWorker: () => ({}) as Worker,
	createTypstEngine: (): TypesetEngine => ({
		async compile(input) {
			typstCompiledInputs.push(input);
			return {
				ok: true,
				pages: [{ width: 595, height: 842, hash: `typst:${input.main}:${typstCompiledInputs.length}` }],
				diagnostics: [],
				milliseconds: 3,
			} satisfies EngineResult;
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
		async outline() {
			return [];
		},
		async pdf() {
			return new Blob(["%PDF"], { type: "application/pdf" });
		},
		dispose() {},
	}),
}));

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

const LATEX_ROOT = "/repo/paper";
const LATEX_MAIN = `${LATEX_ROOT}/main.tex`;
const LATEX_INTRO = `${LATEX_ROOT}/sections/intro.tex`;
const LATEX_BASE_DIR = "/repo/.git/pika/review/rev1/bases";
const LATEX_COPY_ROOT = "/repo/.git/pika/review/rev1/tree/paper";

const TYPST_ROOT = "/repo/report";
const TYPST_MAIN = `${TYPST_ROOT}/main.typ`;
const TYPST_SEC = `${TYPST_ROOT}/parts/sec.typ`;
const TYPST_IMG = `${TYPST_ROOT}/fig/plot.png`;
const TYPST_BASE_DIR = "/repo/.git/pika/review/rev2/bases";
const TYPST_COPY_ROOT = "/repo/.git/pika/review/rev2/tree/report";

const MAIN_TEX = "\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n";
const INTRO_OWNER = "\\section{Intro}\nOriginal line.\n";
const INTRO_PROPOSED = "\\section{Intro}\nProposed revision.\n";

const MAIN_TYP = '= Report\n#include "parts/sec.typ"\n#image("fig/plot.png")\n';
const SEC_OWNER = "== Results\nOwner result.\n";
const SEC_PROPOSED = "== Results\nAgent proposed result.\n";
const PNG_OWNER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1]);
const PNG_COPY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9, 9]);

const originalRect = HTMLElement.prototype.getBoundingClientRect;

beforeAll(async () => {
	await Promise.all([loadMode(MODE_LOADERS, "latex"), loadMode(MODE_LOADERS, "typst")]);
}, 60_000);

beforeEach(() => {
	typstCompiledInputs.length = 0;
	localStorage.removeItem("pika:folder-sidebar");
	HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.hasAttribute("data-open-file")) return new DOMRect(0, 0, 1280, 800);
		// A card opens only beside words that can be measured.
		if (this.hasAttribute("data-source-editor")) return new DOMRect(0, 0, 640, 700);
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

interface ReviewHarnessOptions {
	mode: "latex" | "typst";
	openPath: string;
	folderRoot: string;
	texts: Record<string, string>;
	binaries?: Record<string, Uint8Array>;
	reviewMode?: "direct" | "review";
	proposals?: FileProposal[];
	folderReview?: boolean;
	fileHistory?: boolean;
	gitLog?: (request: Requests["git.log"]) => Promise<Results["git.log"]> | Results["git.log"];
	gitShow?: (
		request: Requests["fs.gitShow"],
	) => Promise<Results["fs.gitShow"]> | Results["fs.gitShow"] | undefined;
	agents?: FileAgents;
}

async function mountFolderReview(options: ReviewHarnessOptions) {
	const textFiles = new Map<string, string>(Object.entries(options.texts));
	const binaryFiles = new Map<string, Uint8Array>(Object.entries(options.binaries ?? {}));
	const listeners = new Set<(event: never) => void>();
	const reviewSets: Requests["review.set"][] = [];
	const draftSnapshots: Requests["fs.draftSnapshot"][] = [];
	const readBytesCalls: Requests["fs.readBytes"][] = [];
	let reviewLists = 0;
	let currentReviewMode: "direct" | "review" = options.reviewMode ?? "direct";
	let currentProposals: FileProposal[] = [...(options.proposals ?? [])];
	let gitBranch = "main";
	let watchSeq = 0;
	const watches = new Map<string, string>();
	let mtime = 1;

	const emitReviewChanged = () => {
		for (const listener of listeners) listener({ type: "review.changed", path: options.folderRoot } as never);
	};
	const emitFsChanged = () => {
		for (const [watch, path] of watches) {
			for (const listener of listeners) listener({ type: "fs.changed", watch, path } as never);
		}
	};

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
					return { paths, truncated: false } as Results[K];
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
					return {
						data: Buffer.from(slice).toString("base64url"),
						offset: req.offset,
						size: bin.length,
						eof: req.offset + slice.length >= bin.length,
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
					watches.set(watch, (params as Requests["fs.watch"]).path);
					return { watch } as Results[K];
				}
				if (type === "fs.unwatch") {
					watches.delete((params as Requests["fs.unwatch"]).watch);
					return {} as Results[K];
				}
				if (type === "git.status") return { top: "/repo", branch: gitBranch, entries: [], truncated: false } as unknown as Results[K];
				if (type === "git.log") {
					const request = params as Requests["git.log"];
					if (options.gitLog) return (await options.gitLog(request)) as Results[K];
					return { ok: true, inRepo: false, headCommit: null, entries: [] } as unknown as Results[K];
				}
				if (type === "fs.draftList") {
					return { headCommit: null, drafts: [] } as unknown as Results[K];
				}
				if (type === "fs.draftRead") {
					throw new NodeRequestError({ code: "not_found", message: "no draft" });
				}
				if (type === "fs.gitShow") {
					const request = params as Requests["fs.gitShow"];
					const custom = options.gitShow?.(request);
					if (custom !== undefined) return (await custom) as Results[K];
					const { path } = request;
					const text = textFiles.get(path);
					if (text === undefined) throw new NodeRequestError({ code: "not_found", message: "not found" });
					return { encoding: "utf8", data: text } as Results[K];
				}
				if (type === "fs.draftSnapshot") {
					const req = params as Requests["fs.draftSnapshot"];
					draftSnapshots.push(req);
					return {
						recorded: true,
						headCommit: "e".repeat(40),
						draft: {
							id: "0123456789abcdef",
							timestamp: Date.now(),
							size: req.content?.length ?? 0,
							sha256: "a".repeat(64),
							...(req.summary ? { summary: req.summary } : {}),
						},
					} as Results[K];
				}
				if (type === "review.list") {
					reviewLists++;
					return { path: options.folderRoot, mode: currentReviewMode, proposals: currentProposals } as Results[K];
				}
				if (type === "review.set") {
					const req = params as Requests["review.set"];
					reviewSets.push(req);
					if (req.change.kind === "mode") {
						currentReviewMode = req.change.mode;
					} else if (req.change.kind === "accept" || req.change.kind === "reject") {
						const { proposalId, file, data } = req.change;
						const prop = currentProposals.find((p) => p.id === proposalId);
						const pf = prop?.files?.find((f) => f.path === file);
						if (pf) {
							const decoded = Buffer.from(data, "base64url").toString("utf8");
							if (req.change.kind === "accept") {
								if (pf.kind === "added") {
									textFiles.set(pf.ownerPath, decoded);
									pf.basePath = `${prop!.basePath}/${pf.path}`;
									textFiles.set(pf.basePath, decoded);
								} else if (pf.kind === "deleted") {
									textFiles.delete(pf.ownerPath);
									if (pf.basePath) textFiles.delete(pf.basePath);
								} else if (pf.basePath) {
									textFiles.set(pf.basePath, decoded);
								}
							} else {
								if (pf.kind === "added" && pf.copyPath) textFiles.delete(pf.copyPath);
								else if (pf.kind === "deleted") {
									pf.copyPath = `${prop!.copyPath}/${pf.path}`;
									textFiles.set(pf.copyPath, decoded);
								} else if (pf.copyPath) textFiles.set(pf.copyPath, decoded);
							}
						}
						// Settle once base === copy.
						currentProposals = currentProposals.filter((p) => {
							if (p.id !== proposalId) return true;
							const remaining = (p.files ?? []).filter(
								(f) => (f.basePath ? textFiles.get(f.basePath) : undefined) !== (f.copyPath ? textFiles.get(f.copyPath) : undefined),
							);
							p.files = remaining;
							return remaining.length > 0;
						});
					}
					emitReviewChanged();
					return { path: options.folderRoot, mode: currentReviewMode, proposals: currentProposals } as Results[K];
				}
				return {} as Results[K];
			},
			onEvent: (listener) => {
				listeners.add(listener as (event: never) => void);
				return () => listeners.delete(listener as (event: never) => void);
			},
		},
		{
			safeWrite: true,
			canReadBytes: true,
			fileReview: true,
			folderReview: options.folderReview ?? true,
			fileHistory: options.fileHistory ?? false,
		},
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
				const pdfBytes = utf8(`pdf:${req.root}:${req.main}`);
				const pdfHash = sha(pdfBytes);
				outputs.set(pdfHash, pdfBytes);
				const res: LatexCompileResult = {
					state: "done",
					ok: true,
					milliseconds: 10,
					diagnostics: [],
					log: "",
					pdf: { hash: pdfHash, size: pdfBytes.length },
					files: [{ path: req.main, hash: sha(MAIN_TEX) }],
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
	const machines: DocumentMachines = {
		list: [{ id: nodeId, name: "Mac Studio", canCompileLatex: true, canCompileLatexFolder: true }],
		preferredId: nodeId,
		connect: (id) => (id === nodeId ? machine : undefined),
	};

	const store = new EditorStore();
	await store.setFiles(files);
	await store.open(options.openPath);

	function View({ branch = "main" }: { branch?: string }) {
		const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		const tab = tabs.find((item) => item.key === `file:${options.openPath}`) as FileTab;
		return (
			<OpenFile
				store={store}
				tab={tab}
				nodeName="Mac Studio"
				connected={!offline}
				root="/repo"
				branch={branch}
				machines={machines}
				{...(options.agents ? { agents: options.agents } : {})}
				comparison={null}
				onOpenCode={() => {}}
			/>
		);
	}
	const { rerender } = render(<View />);
	await waitFor(() => expect(document.querySelector(`[data-document-canvas="${options.mode}"]`)).toBeTruthy(), { timeout: 10_000 });
	return {
		store,
		files,
		textFiles,
		compileCalls,
		reviewSets,
		draftSnapshots,
		readBytesCalls,
		reviewLists: () => reviewLists,
		emitReviewChanged,
		emitFsChanged,
		setGitBranch: (branch: string) => {
			gitBranch = branch;
		},
		bumpMtime: () => {
			mtime++;
		},
		switchBranch: (branch: string) => {
			gitBranch = branch;
			rerender(<View branch={branch} />);
		},
	};
}

function makeLatexProposal(): FileProposal {
	return {
		id: "rev1",
		kind: "folder",
		agentId: "a1",
		name: "Atlas",
		sessionId: "s1",
		tree: "/repo/.git/pika/review/rev1/tree",
		basePath: LATEX_BASE_DIR,
		copyPath: LATEX_COPY_ROOT,
		createdAt: 1,
		updatedAt: 2,
		state: "open",
		files: [
			{
				path: "sections/intro.tex",
				basePath: `${LATEX_BASE_DIR}/sections/intro.tex`,
				copyPath: `${LATEX_COPY_ROOT}/sections/intro.tex`,
				ownerPath: LATEX_INTRO,
				kind: "modified",
			},
		],
	};
}

function makeTypstProposal(): FileProposal {
	return {
		id: "rev2",
		kind: "folder",
		agentId: "a1",
		name: "Atlas",
		sessionId: "s1",
		tree: "/repo/.git/pika/review/rev2/tree",
		basePath: TYPST_BASE_DIR,
		copyPath: TYPST_COPY_ROOT,
		createdAt: 1,
		updatedAt: 2,
		state: "open",
		files: [
			{
				path: "parts/sec.typ",
				basePath: `${TYPST_BASE_DIR}/parts/sec.typ`,
				copyPath: `${TYPST_COPY_ROOT}/parts/sec.typ`,
				ownerPath: TYPST_SEC,
				kind: "modified",
			},
		],
	};
}

describe("Folder Review UI in OpenFile", () => {
	it("LaTeX: switches Direct/Review, compiles Current from owner and Proposed from copy via latex.compileFolder, routes remarks into copy, and accepts a proposal", async () => {
		const ask = vi.fn(async () => true);
		const agents: FileAgents = {
			targets: [{ id: "here", label: "Atlas", agentId: "a1", sessionId: "s1" }],
			activeId: "here",
			ask,
		};
		const { compileCalls, reviewSets, textFiles } = await mountFolderReview({
			mode: "latex",
			openPath: LATEX_INTRO,
			folderRoot: LATEX_ROOT,
			reviewMode: "direct",
			proposals: [makeLatexProposal()],
			agents,
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[`${LATEX_BASE_DIR}/sections/intro.tex`]: INTRO_OWNER,
				[`${LATEX_COPY_ROOT}/main.tex`]: MAIN_TEX,
				[`${LATEX_COPY_ROOT}/sections/intro.tex`]: INTRO_PROPOSED,
			},
		});

		// Current compiles from owner's folder.
		await waitFor(() => expect(compileCalls.some((c) => c.root === LATEX_ROOT)).toBe(true), { timeout: 10_000 });
		const currentCompile = compileCalls.find((c) => c.root === LATEX_ROOT)!;
		expect(currentCompile.document).toMatch(SAFE_ID);

		// Direct -> Review switch sends review.set on LATEX_ROOT.
		fireEvent.click(await screen.findByRole("button", { name: "Agent edits: Direct" }));
		fireEvent.click(await screen.findByText("Review"));
		await waitFor(() => expect(reviewSets).toContainEqual({ path: LATEX_ROOT, change: { kind: "mode", mode: "review" } }));

		// Review proposal is highlighted in Monaco via .doc-mark-change decoration.
		const editor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
		await waitFor(
			() =>
				expect(
					editor
						.getModel()!
						.getAllDecorations()
						.some((d) => d.options.inlineClassName?.includes("doc-mark-change")),
				).toBe(true),
			{ timeout: 10_000 },
		);

		// Remark in Review mode routes chip path into the copy folder!
		act(() => {
			editor.setSelection(new monaco.Selection(2, 1, 2, 14));
		});
		fireEvent.click(await screen.findByText("Request change"));
		const field = await screen.findByLabelText("Remark for an agent", { selector: "textarea" });
		fireEvent.change(field, { target: { value: "Polish this line" } });
		fireEvent.click(document.querySelector('[data-new-comment] button[type="submit"]')!);
		await waitFor(() =>
			expect(ask).toHaveBeenCalledWith(
				"here",
				{ path: `${LATEX_COPY_ROOT}/sections/intro.tex`, startLine: 2, endLine: 2, snippet: "Original line" },
				"Polish this line",
			),
		);

		// Switching to Proposed compiles directly from the copy folder with a distinct safeId.
		const proposedBtn = await screen.findByRole("button", { name: "Proposed" });
		fireEvent.click(proposedBtn);
		await waitFor(() => expect(compileCalls.some((c) => c.root === LATEX_COPY_ROOT)).toBe(true), { timeout: 10_000 });
		const proposedCompile = compileCalls.find((c) => c.root === LATEX_COPY_ROOT)!;
		expect(proposedCompile.document).toMatch(SAFE_ID);
		expect(proposedCompile.document).not.toBe(currentCompile.document);

		// Switch back to Current and accept all proposals.
		fireEvent.click(screen.getByRole("button", { name: "Current" }));
		fireEvent.click(await screen.findByRole("button", { name: "Decide changes" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Accept all/i }));
		await waitFor(
			() =>
				expect(reviewSets.some((r) => r.path === LATEX_ROOT && r.change.kind === "accept" && r.change.file === "sections/intro.tex")).toBe(
					true,
				),
			{ timeout: 10_000 },
		);
		expect(textFiles.get(LATEX_INTRO)).toBe(INTRO_PROPOSED);
	}, 20_000);

	it("LaTeX: rejects a folder proposal cleanly via review.set", async () => {
		const { reviewSets, textFiles } = await mountFolderReview({
			mode: "latex",
			openPath: LATEX_MAIN,
			folderRoot: LATEX_ROOT,
			reviewMode: "review",
			proposals: [makeLatexProposal()],
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[`${LATEX_BASE_DIR}/sections/intro.tex`]: INTRO_OWNER,
				[`${LATEX_COPY_ROOT}/main.tex`]: MAIN_TEX,
				[`${LATEX_COPY_ROOT}/sections/intro.tex`]: INTRO_PROPOSED,
			},
		});

		fireEvent.click(await screen.findByRole("button", { name: "Decide changes" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Reject all/i }));
		await waitFor(
			() =>
				expect(reviewSets.some((r) => r.path === LATEX_ROOT && r.change.kind === "reject" && r.change.file === "sections/intro.tex")).toBe(
					true,
				),
			{ timeout: 10_000 },
		);
		expect(textFiles.get(LATEX_INTRO)).toBe(INTRO_OWNER);
	}, 20_000);

	it("asks for the proposals again when the worktree has another branch, though no file changed", async () => {
		const proposal = makeLatexProposal();
		const { reviewLists, switchBranch } = await mountFolderReview({
			mode: "latex",
			openPath: LATEX_INTRO,
			folderRoot: LATEX_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[`${LATEX_BASE_DIR}/sections/intro.tex`]: INTRO_OWNER,
				[`${LATEX_COPY_ROOT}/main.tex`]: MAIN_TEX,
				[`${LATEX_COPY_ROOT}/sections/intro.tex`]: INTRO_PROPOSED,
			},
		});
		await screen.findByRole("button", { name: "Next change, 1 waiting" });
		for (const branch of ["other", "main"]) {
			const before = reviewLists();
			switchBranch(branch);
			await waitFor(() => expect(reviewLists()).toBeGreaterThan(before));
		}
	}, 20_000);

	it("shows a clear upgrade hint on an older node without folderReview capability", async () => {
		await mountFolderReview({
			mode: "latex",
			openPath: LATEX_MAIN,
			folderRoot: LATEX_ROOT,
			folderReview: false,
			texts: { [LATEX_MAIN]: MAIN_TEX, [LATEX_INTRO]: INTRO_OWNER },
		});
		fireEvent.click(await screen.findByRole("button", { name: "Agent edits: Direct" }));
		expect(await screen.findByText("Update this node to use Review on folders.")).toBeTruthy();
		expect(document.querySelector('[data-set-writes="review"]')?.getAttribute("aria-disabled")).toBe("true");
	}, 20_000);

	it("Typst: switches Direct/Review and compiles Current from owner folder vs Proposed from copy folder (loading copy images via fs.readBytes)", async () => {
		const { reviewSets, readBytesCalls } = await mountFolderReview({
			mode: "typst",
			openPath: TYPST_MAIN,
			folderRoot: TYPST_ROOT,
			reviewMode: "direct",
			proposals: [makeTypstProposal()],
			texts: {
				[TYPST_MAIN]: MAIN_TYP,
				[TYPST_SEC]: SEC_OWNER,
				[`${TYPST_BASE_DIR}/parts/sec.typ`]: SEC_OWNER,
				[`${TYPST_COPY_ROOT}/main.typ`]: MAIN_TYP,
				[`${TYPST_COPY_ROOT}/parts/sec.typ`]: SEC_PROPOSED,
			},
			binaries: {
				[TYPST_IMG]: PNG_OWNER,
				[`${TYPST_COPY_ROOT}/fig/plot.png`]: PNG_COPY,
			},
		});

		// Current compiles owner's text + owner's PNG via fs.readBytes with root === TYPST_ROOT.
		await waitFor(
			() => {
				const last = typstCompiledInputs.at(-1);
				const sec = last?.files.find((f) => f.path === "parts/sec.typ");
				const img = last?.files.find((f) => f.path === "fig/plot.png");
				expect(sec && "text" in sec.content ? sec.content.text : "").toBe(SEC_OWNER);
				expect(img && "bytes" in img.content ? Array.from(img.content.bytes) : null).toEqual(Array.from(PNG_OWNER));
			},
			{ timeout: 10_000 },
		);
		expect(readBytesCalls.some((req) => req.root === TYPST_ROOT && req.path === TYPST_IMG)).toBe(true);

		// Toggle Direct -> Review.
		fireEvent.click(await screen.findByRole("button", { name: "Agent edits: Direct" }));
		fireEvent.click(await screen.findByText("Review"));
		await waitFor(() => expect(reviewSets).toContainEqual({ path: TYPST_ROOT, change: { kind: "mode", mode: "review" } }));

		// Switch to Proposed: compiles copy's text + copy's PNG via fs.readBytes with root === TYPST_COPY_ROOT.
		const before = typstCompiledInputs.length;
		fireEvent.click(await screen.findByRole("button", { name: "Proposed" }));
		await waitFor(
			() => {
				expect(typstCompiledInputs.length).toBeGreaterThan(before);
				const last = typstCompiledInputs.at(-1);
				const sec = last?.files.find((f) => f.path === "parts/sec.typ");
				const img = last?.files.find((f) => f.path === "fig/plot.png");
				expect(sec && "text" in sec.content ? sec.content.text : "").toBe(SEC_PROPOSED);
				expect(img && "bytes" in img.content ? Array.from(img.content.bytes) : null).toEqual(Array.from(PNG_COPY));
			},
			{ timeout: 10_000 },
		);
		expect(readBytesCalls.some((req) => req.root === TYPST_COPY_ROOT && req.path === `${TYPST_COPY_ROOT}/fig/plot.png`)).toBe(true);
	}, 20_000);

	it("keeps modified edit ids stable across readFolderProposals reloads and accepts all 9 proposals right after a branch switch and back", async () => {
		const mainBase =
			'= Plan\n\nThe gate opens at 08:00.\n\nMiddle.\n\nFigures here.\n\n#include "parts/one.typ"\n#include "parts/two.typ"\n';
		const mainProp = mainBase.replace("08:00", "09:30").replace("Figures here.", 'Figures here.\n\n#image("fig/new.png")');
		const oneBase = "First of one.\n\nWe print 120 maps.\n\nLast of one.\n";
		const oneProp = oneBase.replace("120 maps", "96 maps");
		const oneOther = "First of one.\n\nOther branch words.\n\nLast of one.\n";
		const twoBase = "First of two.\n\nClean logs.\n\nLast of two.\n";
		const twoProp = twoBase.replace("Clean logs.", "Merge logs.").replace("Last of two.", "Last of two.\n\nExtra line.");
		const oldBase = "Old words.\n";
		const nameBase = "Words that move.\n";
		const newProp = "A new part.\n";
		const movedProp = nameBase;

		const proposal: FileProposal = {
			id: "rev9",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev9/tree",
			basePath: TYPST_BASE_DIR,
			copyPath: TYPST_COPY_ROOT,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			files: [
				{
					path: "main.typ",
					basePath: `${TYPST_BASE_DIR}/main.typ`,
					copyPath: `${TYPST_COPY_ROOT}/main.typ`,
					ownerPath: TYPST_MAIN,
					kind: "modified",
				},
				{
					path: "parts/one.typ",
					basePath: `${TYPST_BASE_DIR}/parts/one.typ`,
					copyPath: `${TYPST_COPY_ROOT}/parts/one.typ`,
					ownerPath: `${TYPST_ROOT}/parts/one.typ`,
					kind: "modified",
				},
				{
					path: "parts/two.typ",
					basePath: `${TYPST_BASE_DIR}/parts/two.typ`,
					copyPath: `${TYPST_COPY_ROOT}/parts/two.typ`,
					ownerPath: `${TYPST_ROOT}/parts/two.typ`,
					kind: "modified",
				},
				{ path: "parts/new.typ", copyPath: `${TYPST_COPY_ROOT}/parts/new.typ`, ownerPath: `${TYPST_ROOT}/parts/new.typ`, kind: "added" },
				{ path: "parts/old.typ", basePath: `${TYPST_BASE_DIR}/parts/old.typ`, ownerPath: `${TYPST_ROOT}/parts/old.typ`, kind: "deleted" },
				{
					path: "parts/name.typ",
					basePath: `${TYPST_BASE_DIR}/parts/name.typ`,
					ownerPath: `${TYPST_ROOT}/parts/name.typ`,
					kind: "deleted",
				},
				{
					path: "parts/moved.typ",
					copyPath: `${TYPST_COPY_ROOT}/parts/moved.typ`,
					ownerPath: `${TYPST_ROOT}/parts/moved.typ`,
					kind: "added",
				},
			],
		};

		const { files, textFiles, store, emitReviewChanged, switchBranch, bumpMtime } = await mountFolderReview({
			mode: "typst",
			openPath: TYPST_MAIN,
			folderRoot: TYPST_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[TYPST_MAIN]: mainBase,
				[`${TYPST_ROOT}/parts/one.typ`]: oneBase,
				[`${TYPST_ROOT}/parts/two.typ`]: twoBase,
				[`${TYPST_ROOT}/parts/old.typ`]: oldBase,
				[`${TYPST_ROOT}/parts/name.typ`]: nameBase,
				[`${TYPST_BASE_DIR}/main.typ`]: mainBase,
				[`${TYPST_BASE_DIR}/parts/one.typ`]: oneBase,
				[`${TYPST_BASE_DIR}/parts/two.typ`]: twoBase,
				[`${TYPST_BASE_DIR}/parts/old.typ`]: oldBase,
				[`${TYPST_BASE_DIR}/parts/name.typ`]: nameBase,
				[`${TYPST_COPY_ROOT}/main.typ`]: mainProp,
				[`${TYPST_COPY_ROOT}/parts/one.typ`]: oneProp,
				[`${TYPST_COPY_ROOT}/parts/two.typ`]: twoProp,
				[`${TYPST_COPY_ROOT}/parts/new.typ`]: newProp,
				[`${TYPST_COPY_ROOT}/parts/moved.typ`]: movedProp,
			},
		});

		await screen.findByRole("button", { name: "Next change, 9 waiting" });

		// 1. Direct check: calling readFolderProposals twice with `last` must keep every edit id identical.
		const snap1 = await readFolderProposals(files, TYPST_ROOT);
		const snap2 = await readFolderProposals(files, TYPST_ROOT, snap1);
		const idsOf = (s: typeof snap1) => s.copies.flatMap((c) => c.files.flatMap((f) => f.changes.map((ch) => ch.id)));
		expect(idsOf(snap2)).toEqual(idsOf(snap1));

		// 2. Switch to `other` (with different `parts/one.typ` on disk), let tabs observe `other`, then switch back to `main`
		//    and click Accept all IMMEDIATELY while a reload runs and before the 150ms folder watch refreshes `parts/one.typ`.
		proposal.issue = "The checkout or branch changed. Review the original branch before accepting.";
		textFiles.set(`${TYPST_ROOT}/parts/one.typ`, oneOther);
		bumpMtime();
		switchBranch("other");
		await store.checkFiles([`file:${TYPST_ROOT}/parts/one.typ`]);

		// Switch back to `main` on disk without waiting for folder watch debounce.
		delete proposal.issue;
		textFiles.set(`${TYPST_ROOT}/parts/one.typ`, oneBase);
		bumpMtime();
		switchBranch("main");
		await waitFor(() => expect(document.querySelector('[data-document-change-count="9"]')).toBeTruthy());

		// Open the menu, trigger a concurrent review.changed reload while the menu is open, then click Accept all.
		fireEvent.click(await screen.findByRole("button", { name: "Decide changes" }));
		const acceptAll = await screen.findByRole("menuitem", { name: /Accept all/i });
		act(() => emitReviewChanged());
		await new Promise((r) => setTimeout(r, 30));
		fireEvent.click(acceptAll);

		await waitFor(() => expect(document.querySelector("[data-document-change-count]")).toBeNull(), { timeout: 10_000 });
		expect(textFiles.get(TYPST_MAIN)).toBe(mainProp);
		expect(textFiles.get(`${TYPST_ROOT}/parts/one.typ`)).toBe(oneProp);
		expect(textFiles.get(`${TYPST_ROOT}/parts/two.typ`)).toBe(twoProp);
		expect(textFiles.get(`${TYPST_ROOT}/parts/new.typ`)).toBe(newProp);
		expect(textFiles.get(`${TYPST_ROOT}/parts/moved.typ`)).toBe(movedProp);
		expect(textFiles.has(`${TYPST_ROOT}/parts/old.typ`)).toBe(false);
		expect(textFiles.has(`${TYPST_ROOT}/parts/name.typ`)).toBe(false);
	}, 20_000);

	it("steps Next change through all 9 folder proposals (including unopened files) with real pointer events and displays '3 of 9'", async () => {
		const mainBase =
			'= Plan\n\nThe gate opens at 08:00.\n\nMiddle.\n\nFigures here.\n\n#include "parts/one.typ"\n#include "parts/two.typ"\n';
		const mainProp = mainBase.replace("08:00", "09:30").replace("Figures here.", 'Figures here.\n\n#image("fig/new.png")');
		const oneBase = "First of one.\n\nWe print 120 maps.\n\nLast of one.\n";
		const oneProp = oneBase.replace("120 maps", "96 maps");
		const twoBase = "First of two.\n\nClean logs.\n\nLast of two.\n";
		const twoProp = twoBase.replace("Clean logs.", "Merge logs.").replace("Last of two.", "Last of two.\n\nExtra line.");
		const oldBase = "Old words.\n";
		const nameBase = "Words that move.\n";
		const newProp = "A new part.\n";

		const proposal: FileProposal = {
			id: "rev-walk",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev-walk/tree",
			basePath: TYPST_BASE_DIR,
			copyPath: TYPST_COPY_ROOT,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			files: [
				{
					path: "main.typ",
					basePath: `${TYPST_BASE_DIR}/main.typ`,
					copyPath: `${TYPST_COPY_ROOT}/main.typ`,
					ownerPath: TYPST_MAIN,
					kind: "modified",
				},
				{
					path: "parts/one.typ",
					basePath: `${TYPST_BASE_DIR}/parts/one.typ`,
					copyPath: `${TYPST_COPY_ROOT}/parts/one.typ`,
					ownerPath: `${TYPST_ROOT}/parts/one.typ`,
					kind: "modified",
				},
				{
					path: "parts/two.typ",
					basePath: `${TYPST_BASE_DIR}/parts/two.typ`,
					copyPath: `${TYPST_COPY_ROOT}/parts/two.typ`,
					ownerPath: `${TYPST_ROOT}/parts/two.typ`,
					kind: "modified",
				},
				{ path: "parts/new.typ", copyPath: `${TYPST_COPY_ROOT}/parts/new.typ`, ownerPath: `${TYPST_ROOT}/parts/new.typ`, kind: "added" },
				{ path: "parts/old.typ", basePath: `${TYPST_BASE_DIR}/parts/old.typ`, ownerPath: `${TYPST_ROOT}/parts/old.typ`, kind: "deleted" },
				{
					path: "parts/name.typ",
					basePath: `${TYPST_BASE_DIR}/parts/name.typ`,
					ownerPath: `${TYPST_ROOT}/parts/name.typ`,
					kind: "deleted",
				},
				{
					path: "parts/moved.typ",
					copyPath: `${TYPST_COPY_ROOT}/parts/moved.typ`,
					ownerPath: `${TYPST_ROOT}/parts/moved.typ`,
					kind: "added",
				},
			],
		};

		await mountFolderReview({
			mode: "typst",
			openPath: TYPST_MAIN,
			folderRoot: TYPST_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[TYPST_MAIN]: mainBase,
				[`${TYPST_ROOT}/parts/one.typ`]: oneBase,
				[`${TYPST_ROOT}/parts/two.typ`]: twoBase,
				[`${TYPST_ROOT}/parts/old.typ`]: oldBase,
				[`${TYPST_ROOT}/parts/name.typ`]: nameBase,
				[`${TYPST_BASE_DIR}/main.typ`]: mainBase,
				[`${TYPST_BASE_DIR}/parts/one.typ`]: oneBase,
				[`${TYPST_BASE_DIR}/parts/two.typ`]: twoBase,
				[`${TYPST_BASE_DIR}/parts/old.typ`]: oldBase,
				[`${TYPST_BASE_DIR}/parts/name.typ`]: nameBase,
				[`${TYPST_COPY_ROOT}/main.typ`]: mainProp,
				[`${TYPST_COPY_ROOT}/parts/one.typ`]: oneProp,
				[`${TYPST_COPY_ROOT}/parts/two.typ`]: twoProp,
				[`${TYPST_COPY_ROOT}/parts/new.typ`]: newProp,
				[`${TYPST_COPY_ROOT}/parts/moved.typ`]: nameBase,
			},
		});

		await screen.findByRole("button", { name: "Next change, 9 waiting" });

		const pressNext = () => {
			const btn = document.querySelector<HTMLButtonElement>("[data-next-change]")!;
			fireEvent.pointerDown(btn);
			fireEvent.mouseDown(btn);
			fireEvent.click(btn);
		};

		const seenCards: string[] = [];
		const seenFiles = new Set<string>();
		for (let step = 1; step <= 9; step++) {
			pressNext();
			await waitFor(() => {
				expect(document.querySelector("[data-next-change]")?.textContent).toBe(`${step} of 9`);
				expect(document.querySelector("[data-proposal]")).toBeTruthy();
			});
			const label = document.querySelector("[data-proposal]")!.getAttribute("aria-label") ?? "";
			seenCards.push(label);
			const activePath = document.querySelector("[data-file-path]")?.textContent ?? "";
			seenFiles.add(activePath);
		}

		expect(new Set(seenCards).size).toBe(9);
		expect([...seenFiles].some((p) => p.includes("parts/one.typ"))).toBe(true);
		expect([...seenFiles].some((p) => p.includes("parts/two.typ"))).toBe(true);
		expect([...seenFiles].some((p) => p.includes("main.typ"))).toBe(true);

		// 10th press wraps back to 1 of 9.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("1 of 9"));
		expect(document.querySelector("[data-proposal]")?.getAttribute("aria-label")).toBe(seenCards[0]);
	}, 20_000);

	it("LaTeX: steps Next change from open main.tex into unopened sections/intro.tex with real pointer events", async () => {
		const mainProp = MAIN_TEX.replace("article", "report");
		const proposal: FileProposal = {
			id: "rev-tex-walk",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev1/tree",
			basePath: LATEX_BASE_DIR,
			copyPath: LATEX_COPY_ROOT,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			files: [
				{
					path: "main.tex",
					basePath: `${LATEX_BASE_DIR}/main.tex`,
					copyPath: `${LATEX_COPY_ROOT}/main.tex`,
					ownerPath: LATEX_MAIN,
					kind: "modified",
				},
				{
					path: "sections/intro.tex",
					basePath: `${LATEX_BASE_DIR}/sections/intro.tex`,
					copyPath: `${LATEX_COPY_ROOT}/sections/intro.tex`,
					ownerPath: LATEX_INTRO,
					kind: "modified",
				},
			],
		};
		await mountFolderReview({
			mode: "latex",
			openPath: LATEX_MAIN,
			folderRoot: LATEX_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[`${LATEX_BASE_DIR}/main.tex`]: MAIN_TEX,
				[`${LATEX_BASE_DIR}/sections/intro.tex`]: INTRO_OWNER,
				[`${LATEX_COPY_ROOT}/main.tex`]: mainProp,
				[`${LATEX_COPY_ROOT}/sections/intro.tex`]: INTRO_PROPOSED,
			},
		});
		await screen.findByRole("button", { name: "Next change, 2 waiting" });
		const pressNext = () => {
			const btn = document.querySelector<HTMLButtonElement>("[data-next-change]")!;
			fireEvent.pointerDown(btn);
			fireEvent.mouseDown(btn);
			fireEvent.click(btn);
		};
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("1 of 2"));
		expect(document.querySelector("[data-file-path]")?.textContent).toContain("main.tex");
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("2 of 2"));
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("sections/intro.tex"));
		expect(document.querySelector("[data-proposal]")?.getAttribute("aria-label")).toContain("sections/intro.tex");
	}, 20_000);

	it("Typst: previews the disk version and names the waiting file while a branch choice waits", async () => {
		const STOPS_PATH = `${TYPST_ROOT}/stops.typ`;
		const mainMain = '= Main Walk\n#include "stops.typ"\n';
		const mainRiverside = '= Riverside Walk\n#include "stops.typ"\n';
		const stopsMain = "== Stops\n10 am, north gate.\n";
		const stopsRiverside = "== Stops\n8 am, east gate.\n";

		const h = await mountFolderReview({
			mode: "typst",
			openPath: TYPST_MAIN,
			folderRoot: TYPST_ROOT,
			texts: {
				[TYPST_MAIN]: mainMain,
				[STOPS_PATH]: stopsMain,
			},
		});

		const stopsKey = `file:${STOPS_PATH}`;
		await waitFor(() => expect(h.store.tab(stopsKey)?.kind).toBe("file"));
		await waitFor(() => expect(typstCompiledInputs.length).toBeGreaterThan(0));

		// Type unsaved words in stops.typ on main.
		act(() => {
			h.store.editDocument(stopsKey, "== Stops\n10 am, north gate, 散步.\n");
		});

		// Immediately switch to riverside where both main.typ and stops.typ differ.
		const beforeCount = typstCompiledInputs.length;
		h.textFiles.set(TYPST_MAIN, mainRiverside);
		h.textFiles.set(STOPS_PATH, stopsRiverside);
		h.bumpMtime();
		h.switchBranch("riverside");
		act(() => {
			h.emitFsChanged();
		});

		// Wait until stops.typ has a pending branch choice.
		await waitFor(() => expect((h.store.tab(stopsKey) as FileTab | undefined)?.disk?.kind).toBe("changed"), { timeout: 5_000 });

		// Bar above Current preview must identify stops.typ, and Typst must compile from disk (no mixed branches).
		await waitFor(() => {
			const bar = document.querySelector("[data-preview-waiting]");
			expect(bar?.textContent).toContain("stops.typ waits for your choice");
		});

		await waitFor(() => {
			const recent = typstCompiledInputs.slice(beforeCount);
			const last = recent.at(-1);
			expect(last).toBeTruthy();
			const mainInput = last!.files.find((f) => f.path === "main.typ");
			const stopsInput = last!.files.find((f) => f.path === "stops.typ");
			expect(mainInput && "text" in mainInput.content ? mainInput.content.text : "").toBe(mainRiverside);
			expect(stopsInput && "text" in stopsInput.content ? stopsInput.content.text : "").toBe(stopsRiverside);
		});

		// Resolving the choice removes the waiting bar.
		await act(async () => {
			await h.store.reload(stopsKey);
		});
		await waitFor(() => expect(document.querySelector("[data-preview-waiting]")).toBeNull());
	}, 20_000);

	it("LaTeX: compiles Current strictly from disk without overlays and names the waiting file while a branch choice waits", async () => {
		const mainMain = "\\documentclass{article}\n\\begin{document}\nMain Walk\n\\input{sections/intro}\n\\end{document}\n";
		const mainRiverside = "\\documentclass{article}\n\\begin{document}\nRiverside Walk\n\\input{sections/intro}\n\\end{document}\n";
		const introMain = "\\section{Stops}\n10 am, north gate.\n";
		const introRiverside = "\\section{Stops}\n8 am, east gate.\n";

		const h = await mountFolderReview({
			mode: "latex",
			openPath: LATEX_MAIN,
			folderRoot: LATEX_ROOT,
			texts: {
				[LATEX_MAIN]: mainMain,
				[LATEX_INTRO]: introMain,
			},
		});

		const introKey = `file:${LATEX_INTRO}`;
		await waitFor(() => expect(h.store.tab(introKey)?.kind).toBe("file"));
		await waitFor(() => expect(h.compileCalls.length).toBeGreaterThan(0));

		// Type unsaved words in sections/intro.tex on main.
		act(() => {
			h.store.editDocument(introKey, "\\section{Stops}\n10 am, north gate, 散步.\n");
		});

		// Immediately switch to riverside before saving.
		const beforeCount = h.compileCalls.length;
		h.textFiles.set(LATEX_MAIN, mainRiverside);
		h.textFiles.set(LATEX_INTRO, introRiverside);
		h.bumpMtime();
		h.switchBranch("riverside");
		act(() => {
			h.emitFsChanged();
		});

		await waitFor(() => expect((h.store.tab(introKey) as FileTab | undefined)?.disk?.kind).toBe("changed"), { timeout: 5_000 });

		await waitFor(() => {
			const bar = document.querySelector("[data-preview-waiting]");
			expect(bar?.textContent).toContain("sections/intro.tex waits for your choice");
		});

		await waitFor(() => {
			const recent = h.compileCalls.slice(beforeCount).filter((c) => c.root === LATEX_ROOT);
			const last = recent.at(-1);
			expect(last).toBeTruthy();
			expect(last!.overlays ?? []).toEqual([]);
		});

		// Resolving the choice removes the waiting bar.
		await act(async () => {
			await h.store.reload(introKey);
		});
		await waitFor(() => expect(document.querySelector("[data-preview-waiting]")).toBeNull());
	}, 20_000);

	it("LaTeX: shows Includes picture only on the figure card and once at Accept all", async () => {
		const mainBase = [
			"\\documentclass{article}",
			"\\title{Old Walk}",
			"\\begin{document}",
			"\\section{Start}",
			"Morning route description.",
			"",
			"\\section{Map}",
			"Placeholder for map.",
			"\\end{document}",
			"",
		].join("\n");
		const mainProp = [
			"\\documentclass{article}",
			"\\title{New Walk}",
			"\\begin{document}",
			"\\section{Start}",
			"Morning route description.",
			"",
			"\\section{Map}",
			"\\includegraphics[width=\\linewidth]{route.png}",
			"\\end{document}",
			"",
		].join("\n");
		const bibBase = "@article{walk2025,\n  title = {Old Notes}\n}\n";
		const bibProp = "@article{walk2025,\n  title = {Updated Notes}\n}\n";
		const bibPath = `${LATEX_ROOT}/refs.bib`;

		const proposal: FileProposal = {
			id: "rev-pic-tex",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev1/tree",
			basePath: LATEX_BASE_DIR,
			copyPath: LATEX_COPY_ROOT,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			pictures: [{ path: "paper/route.png" }],
			files: [
				{
					path: "main.tex",
					basePath: `${LATEX_BASE_DIR}/main.tex`,
					copyPath: `${LATEX_COPY_ROOT}/main.tex`,
					ownerPath: LATEX_MAIN,
					kind: "modified",
				},
				{
					path: "refs.bib",
					basePath: `${LATEX_BASE_DIR}/refs.bib`,
					copyPath: `${LATEX_COPY_ROOT}/refs.bib`,
					ownerPath: bibPath,
					kind: "modified",
				},
			],
		};

		await mountFolderReview({
			mode: "latex",
			openPath: LATEX_MAIN,
			folderRoot: LATEX_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[LATEX_MAIN]: mainBase,
				[bibPath]: bibBase,
				[`${LATEX_BASE_DIR}/main.tex`]: mainBase,
				[`${LATEX_BASE_DIR}/refs.bib`]: bibBase,
				[`${LATEX_COPY_ROOT}/main.tex`]: mainProp,
				[`${LATEX_COPY_ROOT}/refs.bib`]: bibProp,
			},
			binaries: {
				[`${LATEX_COPY_ROOT}/route.png`]: PNG_COPY,
			},
		});

		await screen.findByRole("button", { name: "Next change, 3 waiting" });

		const pressNext = () => {
			const btn = document.querySelector<HTMLButtonElement>("[data-next-change]")!;
			fireEvent.pointerDown(btn);
			fireEvent.mouseDown(btn);
			fireEvent.click(btn);
		};

		// Card 1: title edit in main.tex -> must NOT mention the picture.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("1 of 3"));
		const titleCard = document.querySelector("[data-proposal]")!;
		expect(titleCard.textContent).toContain("New");
		expect(titleCard.textContent).not.toContain("Includes picture");

		// Card 2: figure line in main.tex -> MUST show Includes picture.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("2 of 3"));
		const figureCard = document.querySelector("[data-proposal]")!;
		expect(figureCard.textContent).toContain("includegraphics");
		expect(figureCard.textContent).toContain("Includes picture · paper/route.png");

		// Card 3: bibliography entry in refs.bib -> must NOT mention the picture.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("3 of 3"));
		const bibCard = document.querySelector("[data-proposal]")!;
		expect(bibCard.textContent).toContain("Updated");
		expect(bibCard.textContent).not.toContain("Includes picture");

		// Opening "Decide changes" shows the picture notice once right at "Accept all".
		const menuBtn = screen.getByRole("button", { name: "Decide changes" });
		fireEvent.click(menuBtn);
		const acceptAll = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-change-action="accept"]');
			expect(el).toBeTruthy();
			return el!;
		});
		const matches = acceptAll.textContent?.match(/Includes picture · paper\/route\.png/g) ?? [];
		expect(matches).toHaveLength(1);
	}, 20_000);

	it("Typst: shows Includes picture only on the image card and once at Accept all", async () => {
		const mainBase = "= Old Title\n\nIntro paragraph.\n\nPlaceholder.\n";
		const mainProp = '= New Title\n\nIntro paragraph.\n\n#image("fig/route.png")\n';
		const proposal: FileProposal = {
			id: "rev-pic-typ",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev2/tree",
			basePath: TYPST_BASE_DIR,
			copyPath: TYPST_COPY_ROOT,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			pictures: [{ path: "report/fig/route.png" }],
			files: [
				{
					path: "main.typ",
					basePath: `${TYPST_BASE_DIR}/main.typ`,
					copyPath: `${TYPST_COPY_ROOT}/main.typ`,
					ownerPath: TYPST_MAIN,
					kind: "modified",
				},
			],
		};

		await mountFolderReview({
			mode: "typst",
			openPath: TYPST_MAIN,
			folderRoot: TYPST_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			texts: {
				[TYPST_MAIN]: mainBase,
				[`${TYPST_BASE_DIR}/main.typ`]: mainBase,
				[`${TYPST_COPY_ROOT}/main.typ`]: mainProp,
			},
			binaries: {
				[`${TYPST_COPY_ROOT}/fig/route.png`]: PNG_COPY,
			},
		});

		await screen.findByRole("button", { name: "Next change, 2 waiting" });
		const pressNext = () => {
			const btn = document.querySelector<HTMLButtonElement>("[data-next-change]")!;
			fireEvent.pointerDown(btn);
			fireEvent.mouseDown(btn);
			fireEvent.click(btn);
		};

		// Card 1: title edit -> no picture.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("1 of 2"));
		expect(document.querySelector("[data-proposal]")?.textContent).not.toContain("Includes picture");

		// Card 2: #image edit -> Includes picture.
		pressNext();
		await waitFor(() => expect(document.querySelector("[data-next-change]")?.textContent).toBe("2 of 2"));
		expect(document.querySelector("[data-proposal]")?.textContent).toContain("Includes picture · report/fig/route.png");

		// Accept all shows it once.
		fireEvent.click(screen.getByRole("button", { name: "Decide changes" }));
		const acceptAll = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-change-action="accept"]');
			expect(el).toBeTruthy();
			return el!;
		});
		expect(acceptAll.textContent?.match(/Includes picture · report\/fig\/route\.png/g) ?? []).toHaveLength(1);
	}, 20_000);

	it("LaTeX: accepting a change to a non-active file snapshots that exact file, not the active tab", async () => {
		const methodPath = `${LATEX_ROOT}/sections/method.tex`;
		const resultsPath = `${LATEX_ROOT}/sections/results.tex`;
		const methodOwner = "\\section{Method}\nMethod line.\n";
		const resultsOwner = "\\section{Results}\nOwner result.\n";
		const resultsProposed = "\\section{Results}\nAgent result.\n";
		const baseDir = "/repo/.git/pika/review/rev_results/bases";
		const copyRoot = "/repo/.git/pika/review/rev_results/tree/paper";
		const proposal: FileProposal = {
			id: "rev_results",
			kind: "folder",
			agentId: "a1",
			name: "Atlas",
			sessionId: "s1",
			tree: "/repo/.git/pika/review/rev_results/tree",
			basePath: baseDir,
			copyPath: copyRoot,
			createdAt: 1,
			updatedAt: 2,
			state: "open",
			files: [
				{
					path: "sections/results.tex",
					basePath: `${baseDir}/sections/results.tex`,
					copyPath: `${copyRoot}/sections/results.tex`,
					ownerPath: resultsPath,
					kind: "modified",
				},
			],
		};
		const { draftSnapshots } = await mountFolderReview({
			mode: "latex",
			openPath: methodPath,
			folderRoot: LATEX_ROOT,
			reviewMode: "review",
			proposals: [proposal],
			fileHistory: true,
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[methodPath]: methodOwner,
				[resultsPath]: resultsOwner,
				[`${baseDir}/sections/results.tex`]: resultsOwner,
				[`${copyRoot}/main.tex`]: MAIN_TEX,
				[`${copyRoot}/sections/results.tex`]: resultsProposed,
			},
		});
		fireEvent.click(await screen.findByRole("button", { name: "Decide changes" }));
		fireEvent.click(await screen.findByRole("menuitem", { name: /Accept all/i }));
		await waitFor(
			() =>
				expect(
					draftSnapshots.some(
						(snapshot) =>
							snapshot.path === resultsPath && snapshot.content === resultsOwner && snapshot.summary === "Before agent edit",
					),
				).toBe(true),
			{ timeout: 10_000 },
		);
		expect(draftSnapshots.some((snapshot) => snapshot.path === methodPath)).toBe(false);
	}, 20_000);


	it("LaTeX: switching from subfile A to B while A's Older read is pending never shows A on B or writes A into B", async () => {
		const methodPath = `${LATEX_ROOT}/sections/method.tex`;
		const resultsPath = `${LATEX_ROOT}/sections/results.tex`;
		const methodOwner = "\\section{Method}\nMethod line.\n";
		const resultsOwner = "\\section{Results}\nOwner result.\n";
		const newCommit = `a1b2c3d${"0".repeat(33)}`;
		const oldCommit = `d4e5f6a${"0".repeat(33)}`;
		let releaseRead: (() => void) | undefined;
		const { textFiles } = await mountFolderReview({
			mode: "latex",
			openPath: methodPath,
			folderRoot: LATEX_ROOT,
			reviewMode: "direct",
			fileHistory: true,
			texts: {
				[LATEX_MAIN]: MAIN_TEX,
				[LATEX_INTRO]: INTRO_OWNER,
				[methodPath]: methodOwner,
				[resultsPath]: resultsOwner,
			},
			gitLog: () => ({
				ok: true,
				inRepo: true,
				headCommit: "e".repeat(40),
				entries: [
					{ commit: newCommit, timestamp: Date.now(), author: "Ada", subject: "Fix method", path: "sections/method.tex" },
					{ commit: oldCommit, timestamp: Date.now() - 60_000, author: "You", subject: "Initial method", path: "sections/method.tex" },
				],
			}),
			gitShow: (request) => {
				if (request.commit === oldCommit) {
					return new Promise((resolve) => {
						releaseRead = () => resolve({ encoding: "utf8", data: "\\section{Method}\nOld method.\n" });
					});
				}
				if (request.commit === newCommit) return { encoding: "utf8", data: "\\section{Method}\nNew method.\n" };
				return undefined;
			},
		});
		fireEvent.click(await screen.findByRole("button", { name: "History" }));
		await waitFor(() => expect(document.querySelector("[data-local-history-popover]")).toBeTruthy());
		const newRow = await waitFor(() => {
			const row = document.querySelector<HTMLElement>(`[data-history-commit='${newCommit}']`);
			if (!row) throw new Error("commit row missing");
			return row;
		});
		fireEvent.click(newRow.querySelector("[data-show-version]")!);
		await waitFor(() => expect(document.querySelector("[data-local-version-preview]")).toBeTruthy());
		fireEvent.click(document.querySelector("[data-version-older]")!);
		await waitFor(() => expect(releaseRead).toBeDefined());
		// Switch active subfile from method.tex to results.tex while the read is pending.
		const resultsRow = await waitFor(() => {
			const row = document.querySelector<HTMLElement>(`[data-typst-file="sections/results.tex"]`);
			if (!row) throw new Error("results file row missing");
			return row;
		});
		fireEvent.click(resultsRow.querySelector("button")!);
		await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("results.tex"));
		releaseRead!();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(document.querySelector("[data-local-version-preview]")).toBeNull();
		expect(document.querySelector("[data-version-preview]")).toBeNull();
		expect(textFiles.get(resultsPath)).toBe(resultsOwner);
	}, 20_000);

});
