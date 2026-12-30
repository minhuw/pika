// @vitest-environment jsdom
/** Web folders in OpenFile: confined HTML/CSS/JS/image bundling, live sibling editing, non-silent Problems, Direct marks & remarks, and Review (Current|Proposed, Accept|Reject). */
import { createHash } from "node:crypto";
import type { FileProposal } from "@pika/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameEvent } from "../src/documents/modes/web/frame";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import { NodeRequestError } from "../src/nodes/channel";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { monaco } from "../src/nodes/monaco/setup";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";

interface RenderedFrame {
	html: string;
	still: boolean;
	version: number;
}

const frameState = vi.hoisted(() => ({
	enclosed: true,
	rendered: [] as RenderedFrame[],
	emit: null as ((event: FrameEvent) => void) | null,
}));

vi.mock("../src/documents/modes/web/frame", async (original) => ({
	...(await original<object>()),
	PageFrame: class {
		started = true;
		enclosed = Promise.resolve(frameState.enclosed);
		constructor(
			_frame: unknown,
			private onEvent: (event: FrameEvent) => void,
		) {
			frameState.emit = onEvent;
		}
		render(page: { html: string; still: boolean; version: number; x: number; y: number }) {
			frameState.rendered.push({ html: page.html, still: page.still, version: page.version });
			this.onEvent({ type: "shown", version: page.version });
		}
		async ask(type: string, { ids }: { ids?: number[] } = {}) {
			if (type === "rects") return { rects: (ids ?? []).map(() => ({ x: 0, y: 0, width: 120, height: 24 })) };
			return undefined;
		}
		tell() {}
		dispose() {}
	},
}));

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

const SITE_ROOT = "/repo/site";
const INDEX_PATH = `${SITE_ROOT}/index.html`;
const CSS_PATH = `${SITE_ROOT}/styles.css`;
const JS_PATH = `${SITE_ROOT}/app.js`;
const LOGO_PATH = `${SITE_ROOT}/img/logo.png`;

const BASE_DIR = "/repo/.git/pika/review/rev-web/bases";
const COPY_ROOT = "/repo/.git/pika/review/rev-web/tree/site";

const INDEX_HTML = `<!doctype html>
<html lang="en">
<head>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <h1 id="title">Owner heading</h1>
  <img src="img/logo.png" alt="Logo">
  <script src="app.js"></script>
</body>
</html>
`;

const INDEX_PROPOSED = `<!doctype html>
<html lang="en">
<head>
  <link rel="stylesheet" href="styles.css">
</head>
<body>
  <h1 id="title">Agent proposed heading</h1>
  <img src="img/logo.png" alt="Logo">
  <script src="app.js"></script>
</body>
</html>
`;

const CSS_OWNER = "body { color: #111111; }\n";
const CSS_PROPOSED = "body { color: #0055ff; }\n";
const JS_OWNER = "window.__booted = 'owner-script';\n";
const LOGO_OWNER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
const LOGO_COPY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);

const originalRect = HTMLElement.prototype.getBoundingClientRect;

beforeAll(async () => {
	await loadMode(MODE_LOADERS, "web");
}, 60_000);

beforeEach(() => {
	frameState.enclosed = true;
	frameState.rendered.length = 0;
	localStorage.removeItem("pika:folder-sidebar");
	HTMLElement.prototype.getBoundingClientRect = function () {
		if (this.hasAttribute("data-open-file")) return new DOMRect(0, 0, 1280, 800);
		return originalRect.call(this);
	};
	Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);
	globalThis.IntersectionObserver ??= class {
		observe() {}
		unobserve() {}
		disconnect() {}
	} as unknown as typeof IntersectionObserver;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	HTMLElement.prototype.getBoundingClientRect = originalRect;
});

interface WebHarnessOptions {
	texts: Record<string, string>;
	binaries?: Record<string, Uint8Array>;
	realPaths?: Record<string, string>;
	tooLarge?: readonly string[];
	hiddenFromList?: readonly string[];
	reviewMode?: "direct" | "review";
	proposals?: FileProposal[];
	folderReview?: boolean;
	canReadWebPage?: boolean;
	agents?: FileAgents;
}

async function mountWebFolder(options: WebHarnessOptions) {
	const textFiles = new Map<string, string>(Object.entries(options.texts));
	const binaryFiles = new Map<string, Uint8Array>(Object.entries(options.binaries ?? {}));
	const realPathMap = new Map<string, string>(Object.entries(options.realPaths ?? {}));
	const tooLargeSet = new Set<string>(options.tooLarge ?? []);
	const hiddenSet = new Set<string>(options.hiddenFromList ?? []);
	const listeners = new Set<(event: never) => void>();
	const reviewSets: Requests["review.set"][] = [];
	const readBytesCalls: Requests["fs.readBytes"][] = [];
	const watchIdsByPath = new Map<string, string>();
	let currentReviewMode: "direct" | "review" = options.reviewMode ?? "direct";
	let currentProposals: FileProposal[] = [...(options.proposals ?? [])];
	let currentBranch: string | null = "main";
	let watchSeq = 0;
	let mtime = 1;

	const emitEvent = (event: unknown) => {
		for (const listener of listeners) listener(event as never);
	};

	const files = new NodeFiles(
		{
			request: async <K extends RequestType>(type: K, params: Requests[K]) => {
				if (type === "fs.list") {
					const { root } = params as Requests["fs.list"];
					const prefix = root.endsWith("/") ? root : `${root}/`;
					const paths = [...new Set([...textFiles.keys(), ...binaryFiles.keys(), ...tooLargeSet])]
						.filter((full) => full.startsWith(prefix))
						.map((full) => full.slice(prefix.length))
						.filter((rel) => !hiddenSet.has(rel))
						.sort();
					return { paths, truncated: false } as Results[K];
				}
				if (type === "fs.read") {
					const { path } = params as Requests["fs.read"];
					if (tooLargeSet.has(path)) throw new NodeRequestError({ code: "too_large", message: "too large" });
					const realPath = realPathMap.get(path);
					const text = textFiles.get(path);
					if (text !== undefined) {
						return {
							encoding: "utf8",
							data: text,
							...(realPath ? { realPath } : {}),
							stat: { size: utf8(text).length, mtimeMs: mtime, hash: sha(text) },
						} as Results[K];
					}
					const bin = binaryFiles.get(path);
					if (bin !== undefined) {
						return {
							encoding: "base64",
							data: Buffer.from(bin).toString("base64url"),
							...(realPath ? { realPath } : {}),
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
					const { path } = params as Requests["fs.watch"];
					const id = `w-${++watchSeq}`;
					watchIdsByPath.set(path, id);
					return { watch: id } as Results[K];
				}
				if (type === "fs.unwatch") return {} as Results[K];
				if (type === "git.status") {
					if (currentBranch === null) throw new NodeRequestError({ code: "not_found", message: "not a git repo" });
					return { top: "/repo", branch: currentBranch, entries: [], truncated: false } as unknown as Results[K];
				}
				if (type === "review.list") {
					return { path: SITE_ROOT, mode: currentReviewMode, proposals: currentProposals } as Results[K];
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
							if (req.change.kind === "accept" && pf.basePath) textFiles.set(pf.basePath, decoded);
							if (req.change.kind === "reject" && pf.copyPath) textFiles.set(pf.copyPath, decoded);
						}
						currentProposals = currentProposals.filter((p) => {
							if (p.id !== proposalId) return true;
							const remaining = (p.files ?? []).filter(
								(f) => (f.basePath ? textFiles.get(f.basePath) : undefined) !== (f.copyPath ? textFiles.get(f.copyPath) : undefined),
							);
							p.files = remaining;
							return remaining.length > 0;
						});
					}
					emitEvent({ type: "review.changed", path: SITE_ROOT });
					return { path: SITE_ROOT, mode: currentReviewMode, proposals: currentProposals } as Results[K];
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
			canReadWebPage: options.canReadWebPage ?? true,
			fileReview: true,
			folderReview: options.folderReview ?? true,
		},
	);

	const store = new EditorStore();
	await store.setFiles(files);
	await store.open(INDEX_PATH);

	const ask = vi.fn(async () => true);
	const agents: FileAgents = options.agents ?? {
		activeId: "agent-1",
		targets: [{ id: "agent-1", label: "Coder" }],
		ask,
	};

	const onOpenCode = vi.fn();

	function Harness() {
		const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		const tab = tabs.find((item) => item.key === `file:${INDEX_PATH}`) as FileTab;
		return (
			<OpenFile
				store={store}
				tab={tab}
				nodeName="Mac Studio"
				connected={!offline}
				root="/repo"
				branch="main"
				agents={agents}
				comparison={<div data-comparison="" />}
				onOpenCode={onOpenCode}
			/>
		);
	}

	const rendered = render(<Harness />);
	if (options.canReadWebPage !== false) {
		await waitFor(() => {
			expect(document.querySelector('[data-document-canvas="web"]')).not.toBeNull();
		});
	}

	const changeDisk = (path: string, nextText: string) => {
		textFiles.set(path, nextText);
		mtime++;
		const watch = watchIdsByPath.get(path) ?? watchIdsByPath.get(SITE_ROOT);
		if (watch) emitEvent({ type: "fs.changed", watch, path, kind: "change" });
	};

	const emitDirChange = (dir: string) => {
		const watch = watchIdsByPath.get(dir) ?? watchIdsByPath.get(SITE_ROOT) ?? "w-1";
		emitEvent({ type: "fs.changed", watch, path: dir, kind: "change" });
	};

	return {
		store,
		rendered,
		textFiles,
		reviewSets,
		readBytesCalls,
		ask,
		onOpenCode,
		changeDisk,
		emitDirChange,
		setBranch(next: string | null) {
			currentBranch = next;
		},
		unmount: () => {
			rendered.unmount();
			void store.setFiles(undefined);
		},
	};
}

function makeWebProposal(): FileProposal {
	return {
		id: "rev-web",
		kind: "folder",
		agentId: "agent-1",
		name: "Coder",
		sessionId: "s-web",
		tree: "/repo/.git/pika/review/rev-web/tree",
		basePath: BASE_DIR,
		copyPath: COPY_ROOT,
		createdAt: 1,
		updatedAt: 2,
		state: "open",
		files: [
			{
				path: "index.html",
				kind: "modified",
				basePath: `${BASE_DIR}/index.html`,
				copyPath: `${COPY_ROOT}/index.html`,
				ownerPath: INDEX_PATH,
			},
			{
				path: "styles.css",
				kind: "modified",
				basePath: `${BASE_DIR}/styles.css`,
				copyPath: `${COPY_ROOT}/styles.css`,
				ownerPath: CSS_PATH,
			},
		],
	};
}

describe("Web folders in OpenFile", () => {
	it("bundles relative CSS, classic JS, and confined binary images into frame.render and updates live on CSS edits", async () => {
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
			},
		});

		try {
			await waitFor(() => expect(frameState.rendered.length).toBeGreaterThanOrEqual(1));
			const first = frameState.rendered.at(-1)!;
			expect(first.still).toBe(false);
			expect(first.html).toContain("<!doctype html>");
			expect(first.html).toContain('http-equiv="Content-Security-Policy"');
			expect(first.html).toContain('data-pika-inlined="styles.css"');
			expect(first.html).toContain("color: #111111");
			expect(first.html).toContain("window.__booted = 'owner-script'");
			expect(first.html).toContain(`data:image/png;base64,${Buffer.from(LOGO_OWNER).toString("base64")}`);
			expect(h.readBytesCalls.some((call) => call.path === LOGO_PATH && call.root === SITE_ROOT)).toBe(true);

			// Sidebar lists main HTML (with Main badge) + sibling CSS/JS/image files.
			expect(document.querySelector('[data-web-file="index.html"]')?.textContent).toContain("Main");
			const cssButton = document.querySelector<HTMLButtonElement>('[data-web-file="styles.css"] button')!;
			expect(cssButton).not.toBeNull();

			// Switch to styles.css and edit it in Monaco; preview re-bundles live immediately.
			const beforeCount = frameState.rendered.length;
			fireEvent.click(cssButton);
			await waitFor(() => {
				expect(document.querySelector("[data-file-path]")?.textContent).toContain("styles.css");
			});
			const cssModel = monaco.editor.getModels().find((m) => m.getValue().includes("#111111"));
			expect(cssModel).toBeDefined();
			act(() => {
				cssModel!.setValue("body { color: #22aa44; }\n");
			});

			await waitFor(() => {
				expect(frameState.rendered.length).toBeGreaterThan(beforeCount);
				expect(frameState.rendered.at(-1)!.html).toContain("color: #22aa44");
			});
		} finally {
			h.unmount();
		}
	});

	it("surfaces non-silent Problems warnings for outside-folder paths, external URLs, and ES modules, and wires Fix with agent", async () => {
		const problematicHtml = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="../secret.css">
  <script src="https://cdn.example.com/lib.js"></script>
</head>
<body>
  <p>Hello</p>
  <script type="module">import x from "./mod.js";</script>
</body>
</html>
`;
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: problematicHtml,
			},
		});

		try {
			await waitFor(() => expect(frameState.rendered.length).toBeGreaterThanOrEqual(1));
			// Expand or inspect Problems list
			const problemsToggle = document.querySelector<HTMLButtonElement>("[data-problems-toggle]");
			if (problemsToggle?.getAttribute("aria-expanded") === "false") fireEvent.click(problemsToggle);

			await waitFor(() => {
				const text = document.body.textContent ?? "";
				expect(text).toContain("../secret.css");
				expect(text).toContain("https://cdn.example.com/lib.js");
				expect(text).toMatch(/ES module/i);
			});

			// A runtime script error renders the "Fix with agent" button and wires selection + prompt to agents.ask.
			act(() => {
				frameState.emit?.({ type: "error", message: "ReferenceError: boom is not defined", line: 1 });
			});
			const fixBtn = await screen.findByRole("button", { name: /Fix with agent/i });
			fireEvent.click(fixBtn);
			await waitFor(() => expect(h.ask).toHaveBeenCalledTimes(1));
			const [, selection, prompt] = h.ask.mock.calls[0] as unknown as [string, { path: string; startLine: number }, string];
			expect(selection.path).toBe(INDEX_PATH);
			expect(prompt).toContain("ReferenceError: boom is not defined");
		} finally {
			h.unmount();
		}
	});

	it("tracks Direct marks and selection remarks on both index.html and styles.css", async () => {
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
			},
		});

		try {
			await waitFor(() => expect(frameState.rendered.length).toBeGreaterThanOrEqual(1));

			// External disk change on index.html and styles.css surfaces Direct change count.
			await act(async () => {
				h.changeDisk(INDEX_PATH, INDEX_HTML.replace("Owner heading", "Disk updated heading"));
				h.changeDisk(CSS_PATH, "body { color: #334455; }\n");
			});
			await waitFor(() => {
				const badge = document.querySelector("[data-file-changes]");
				expect(badge).not.toBeNull();
				expect(Number(badge!.getAttribute("data-file-changes"))).toBeGreaterThanOrEqual(2);
			});

			// Selection remark on index.html -> sends index.html path and line to agent!
			const htmlModel = monaco.editor.getModels().find((m) => m.getValue().includes("Disk updated heading"));
			expect(htmlModel).toBeDefined();
			const htmlEditor = monaco.editor.getEditors().find((e) => e.getModel() === htmlModel);
			expect(htmlEditor).toBeDefined();
			act(() => {
				htmlEditor!.setSelection(new monaco.Selection(7, 3, 7, 25));
			});
			await waitFor(() => {
				expect(screen.getByRole("button", { name: /Request change/i })).toBeTruthy();
			});
			fireEvent.click(screen.getByRole("button", { name: /Request change/i }));
			const htmlRemarkBox = await screen.findByPlaceholderText("What should change?");
			fireEvent.change(htmlRemarkBox, { target: { value: "Refine heading copy" } });
			fireEvent.click(screen.getByRole("button", { name: /Add to chat/i }));

			await waitFor(() => expect(h.ask).toHaveBeenCalledTimes(1));
			const [, htmlSelection, htmlNote] = h.ask.mock.calls[0] as unknown as [string, { path: string; startLine: number }, string];
			expect(htmlSelection.path).toBe(INDEX_PATH);
			expect(htmlSelection.startLine).toBe(7);
			expect(htmlNote).toBe("Refine heading copy");

			// Open styles.css and trigger selection remark -> sends styles.css path to agent!
			const cssButton = document.querySelector<HTMLButtonElement>('[data-web-file="styles.css"] button')!;
			fireEvent.click(cssButton);
			await waitFor(() => {
				expect(document.querySelector("[data-file-path]")?.textContent).toContain("styles.css");
			});
			const cssModel = monaco.editor.getModels().find((m) => m.getValue().includes("#334455"));
			expect(cssModel).toBeDefined();
			const cssEditor = monaco.editor.getEditors().find((e) => e.getModel() === cssModel);
			expect(cssEditor).toBeDefined();
			act(() => {
				cssEditor!.setSelection(new monaco.Selection(1, 1, 1, 12));
			});
			await waitFor(() => {
				expect(screen.getByRole("button", { name: /Request change/i })).toBeTruthy();
			});
			fireEvent.click(screen.getByRole("button", { name: /Request change/i }));
			const remarkBox = await screen.findByPlaceholderText("What should change?");
			fireEvent.change(remarkBox, { target: { value: "Use design token here" } });
			fireEvent.click(screen.getByRole("button", { name: /Add to chat/i }));

			await waitFor(() => expect(h.ask).toHaveBeenCalledTimes(2));
			const [, selection, note] = h.ask.mock.calls[1] as unknown as [string, { path: string; startLine: number }, string];
			expect(selection.path).toBe(CSS_PATH);
			expect(selection.startLine).toBe(1);
			expect(note).toBe("Use design token here");
		} finally {
			h.unmount();
		}
	});

	it("supports web folder Review: Direct/Review toggle, Current vs Proposed copy bundling, Monaco highlights, and Accept/Reject across HTML and CSS", async () => {
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
				[`${BASE_DIR}/index.html`]: INDEX_HTML,
				[`${BASE_DIR}/styles.css`]: CSS_OWNER,
				[`${COPY_ROOT}/index.html`]: INDEX_PROPOSED,
				[`${COPY_ROOT}/styles.css`]: CSS_PROPOSED,
				[`${COPY_ROOT}/app.js`]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
				[`${COPY_ROOT}/img/logo.png`]: LOGO_COPY,
			},
			reviewMode: "review",
			proposals: [makeWebProposal()],
		});

		try {
			// Review controls appear and Monaco highlights proposed HTML change.
			await waitFor(() => {
				expect(document.querySelector('[data-compare-view="Proposed"]')).not.toBeNull();
				expect(frameState.rendered.at(-1)?.html).toContain("Owner heading");
			});
			await waitFor(() => {
				const highlighted = monaco.editor
					.getModels()
					.some((model) => model.getAllDecorations().some((d) => d.options.inlineClassName?.includes("doc-mark-change")));
				expect(highlighted).toBe(true);
			});

			// Per-hunk Review Notes strip and card render for web folder proposals.
			await waitFor(() => {
				expect(document.querySelector("[data-note-mark]")).not.toBeNull();
			});
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-note-mark]")!);
			await waitFor(() => {
				expect(document.querySelector("[data-note-card]")).not.toBeNull();
			});

			// Switch to Proposed: bundles proposed HTML + proposed CSS + copy img/logo.png strictly from COPY_ROOT!
			const beforeProposed = frameState.rendered.length;
			fireEvent.click(document.querySelector<HTMLButtonElement>('[data-compare-view="Proposed"]')!);
			await waitFor(() => {
				expect(frameState.rendered.length).toBeGreaterThan(beforeProposed);
				const last = frameState.rendered.at(-1)!;
				expect(last.html).toContain("Agent proposed heading");
				expect(last.html).toContain("color: #0055ff");
				expect(last.html).toContain(`data:image/png;base64,${Buffer.from(LOGO_COPY).toString("base64")}`);
			});
			expect(h.readBytesCalls.some((call) => call.path === `${COPY_ROOT}/img/logo.png` && call.root === COPY_ROOT)).toBe(true);

			// Switch back to Current and Accept all changes across index.html + styles.css.
			fireEvent.click(document.querySelector<HTMLButtonElement>('[data-compare-view="Current"]')!);
			await waitFor(() => {
				expect(frameState.rendered.at(-1)!.html).toContain("Owner heading");
			});

			const menuBtn = document.querySelector<HTMLButtonElement>("[data-change-menu]")!;
			fireEvent.click(menuBtn);
			const acceptBtn = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>('[data-change-action="accept"]');
				expect(el).not.toBeNull();
				return el!;
			});
			fireEvent.click(acceptBtn);

			await waitFor(() => {
				const accepted = h.reviewSets.filter((r) => r.change.kind === "accept");
				expect(accepted.map((r) => (r.change as { file?: string }).file).sort()).toEqual(["index.html", "styles.css"]);
			});
			expect(h.textFiles.get(INDEX_PATH)).toContain("Agent proposed heading");
			expect(h.textFiles.get(CSS_PATH)).toContain("#0055ff");
		} finally {
			h.unmount();
		}
	});

	it("rejects web folder proposals across HTML and CSS without modifying owner files", async () => {
		const hReject = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
				[`${BASE_DIR}/index.html`]: INDEX_HTML,
				[`${BASE_DIR}/styles.css`]: CSS_OWNER,
				[`${COPY_ROOT}/index.html`]: INDEX_PROPOSED,
				[`${COPY_ROOT}/styles.css`]: CSS_PROPOSED,
				[`${COPY_ROOT}/app.js`]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
				[`${COPY_ROOT}/img/logo.png`]: LOGO_COPY,
			},
			reviewMode: "review",
			proposals: [makeWebProposal()],
		});
		try {
			await waitFor(() => expect(document.querySelector("[data-change-menu]")).not.toBeNull());
			fireEvent.click(document.querySelector<HTMLButtonElement>("[data-change-menu]")!);
			const rejectBtn = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>('[data-change-action="reject"]');
				expect(el).not.toBeNull();
				return el!;
			});
			fireEvent.click(rejectBtn);

			// Multi-file reject asks for confirmation in an AlertDialog.
			const confirmBtn = await screen.findByRole("button", { name: /^Reject\b/i });
			fireEvent.click(confirmBtn);

			await waitFor(() => {
				const rejected = hReject.reviewSets.filter((r) => r.change.kind === "reject");
				expect(rejected.map((r) => (r.change as { file?: string }).file).sort()).toEqual(["index.html", "styles.css"]);
			});
			expect(hReject.textFiles.get(INDEX_PATH)).toContain("Owner heading");
			expect(hReject.textFiles.get(CSS_PATH)).toContain("#111111");
		} finally {
			hReject.unmount();
		}
	});

	it("strips scripts in still mode while keeping inlined CSS and images", async () => {
		frameState.enclosed = false;
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
			},
		});

		try {
			await waitFor(() => expect(frameState.rendered.length).toBeGreaterThanOrEqual(1));
			const rendered = frameState.rendered.at(-1)!;
			expect(rendered.still).toBe(true);
			expect(rendered.html).toContain("color: #111111");
			expect(rendered.html).toContain(`data:image/png;base64,${Buffer.from(LOGO_OWNER).toString("base64")}`);
			expect(rendered.html).not.toContain("window.__booted");
		} finally {
			h.unmount();
		}
	});

	it("W1/W2/W3/W7b: blocks outside symlinks, .git/config, .env, and >512 KiB scripts while surfacing clear Problems warnings", async () => {
		const html = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="abs.css">
  <script src="up.js"></script>
  <script src="c.js"></script>
  <script src="lib.min.js"></script>
</head>
<body>
  <img src=".env">
  <img src="%2eenv">
  <p>Safe body</p>
</body>
</html>
`;
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: html,
				[`${SITE_ROOT}/up.js`]: "window.LEAK = 'REPOSECRET';\n",
				[`${SITE_ROOT}/abs.css`]: "body::after { content: 'HOMESECRET'; }\n",
				[`${SITE_ROOT}/c.js`]: "window.TOKEN = 'GITTOKEN';\n",
				[`${SITE_ROOT}/.env`]: "ENVSECRET=1\n",
			},
			realPaths: {
				[`${SITE_ROOT}/up.js`]: "/repo/secret.js",
				[`${SITE_ROOT}/abs.css`]: "/other/home.css",
				[`${SITE_ROOT}/c.js`]: `${SITE_ROOT}/.git/config`,
			},
			tooLarge: [`${SITE_ROOT}/lib.min.js`],
		});

		try {
			await waitFor(() => expect(frameState.rendered.length).toBeGreaterThanOrEqual(1));
			const out = frameState.rendered.at(-1)!.html;
			expect(out).toContain("Safe body");
			expect(out).not.toContain("REPOSECRET");
			expect(out).not.toContain("HOMESECRET");
			expect(out).not.toContain("GITTOKEN");
			expect(out).not.toContain("ENVSECRET");

			const problemsToggle = document.querySelector<HTMLButtonElement>("[data-problems-toggle]");
			if (problemsToggle?.getAttribute("aria-expanded") === "false") fireEvent.click(problemsToggle);
			await waitFor(() => {
				const text = document.body.textContent ?? "";
				expect(text).toContain("up.js");
				expect(text).toContain("abs.css");
				expect(text).toContain("c.js");
				expect(text).toContain(".env");
				expect(text).toContain("lib.min.js");
				expect(text).toMatch(/512 KiB/i);
			});
		} finally {
			h.unmount();
		}
	});

	it("X2/#112: stays on absent styles.css and index.html on branch switch, offers other files, restores carets, and locks dirty-deleted index.html read-only", async () => {
		const h = await mountWebFolder({
			texts: {
				[INDEX_PATH]: INDEX_HTML,
				[CSS_PATH]: CSS_OWNER,
				[JS_PATH]: JS_OWNER,
			},
			binaries: {
				[LOGO_PATH]: LOGO_OWNER,
			},
		});

		try {
			await waitFor(() => expect(document.querySelector('[data-web-file="styles.css"]')).not.toBeNull());

			// 1. Open sibling styles.css and place caret at line 1, column 8.
			fireEvent.click(document.querySelector<HTMLButtonElement>('[data-web-file="styles.css"] button')!);
			await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("styles.css"));
			const cssEditor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
			act(() => {
				cssEditor.setPosition({ lineNumber: 1, column: 8 });
			});
			expect(cssEditor.getPosition()).toEqual({ lineNumber: 1, column: 8 });

			// Branch switch removes styles.css while clean.
			h.setBranch("feature-no-css");
			h.textFiles.delete(CSS_PATH);
			act(() => {
				h.emitDirChange(SITE_ROOT);
			});

			const absentCss = await waitFor(
				() => {
					const el = document.querySelector<HTMLElement>('[data-absent-file="styles.css"]');
					expect(el).not.toBeNull();
					return el!;
				},
				{ timeout: 10_000 },
			);
			expect(document.querySelector("[data-file-path]")?.textContent).toContain("styles.css");
			expect(document.querySelector("[data-file-bar]")?.textContent).toContain("feature-no-css");
			expect(document.querySelector("[data-file-state]")).toBeNull();
			expect(absentCss.textContent).toContain("This file is not on the branch feature-no-css.");
			expect(document.querySelector("[data-source-editor]")).toBeNull();
			expect(document.querySelector('[data-absent-open="index.html"]')).not.toBeNull();

			// Switch back to main: styles.css returns with its caret restored!
			h.setBranch("main");
			h.textFiles.set(CSS_PATH, CSS_OWNER);
			act(() => {
				h.emitDirChange(SITE_ROOT);
			});
			await waitFor(() => expect(document.querySelector("[data-absent-file]")).toBeNull(), { timeout: 10_000 });
			await waitFor(() => expect(document.querySelector("[data-source-editor]")).not.toBeNull(), { timeout: 10_000 });
			const cssEditorBack = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
			await waitFor(() => expect(cssEditorBack.getPosition()).toEqual({ lineNumber: 1, column: 8 }));

			// 2. Switch to index.html, place caret at line 6, column 5, then branch-switch removes index.html while clean.
			fireEvent.click(document.querySelector<HTMLButtonElement>('[data-web-file="index.html"] button')!);
			await waitFor(() => expect(document.querySelector("[data-file-path]")?.textContent).toContain("index.html"));
			const htmlEditor = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
			act(() => {
				htmlEditor.setPosition({ lineNumber: 6, column: 5 });
			});
			expect(htmlEditor.getPosition()).toEqual({ lineNumber: 6, column: 5 });

			h.setBranch("feature-no-html");
			h.textFiles.delete(INDEX_PATH);
			act(() => {
				h.emitDirChange(SITE_ROOT);
			});

			const absentHtml = await waitFor(
				() => {
					const el = document.querySelector<HTMLElement>('[data-absent-file="index.html"]');
					expect(el).not.toBeNull();
					return el!;
				},
				{ timeout: 10_000 },
			);
			expect(document.querySelector("[data-file-path]")?.textContent).toContain("index.html");
			expect(absentHtml.textContent).toContain("This file is not on the branch feature-no-html.");
			expect(document.querySelector("[data-source-editor]")).toBeNull();
			expect(document.querySelector('[data-absent-open="styles.css"]')).not.toBeNull();

			// Switch back to main: index.html returns with caret restored!
			h.setBranch("main");
			h.textFiles.set(INDEX_PATH, INDEX_HTML);
			act(() => {
				h.emitDirChange(SITE_ROOT);
			});
			await waitFor(() => expect(document.querySelector("[data-absent-file]")).toBeNull(), { timeout: 10_000 });
			await waitFor(() => expect(document.querySelector("[data-source-editor]")).not.toBeNull(), { timeout: 10_000 });
			const htmlEditorBack = monaco.editor.getEditors().at(-1) as monaco.editor.IStandaloneCodeEditor;
			await waitFor(() => expect(htmlEditorBack.getPosition()).toEqual({ lineNumber: 6, column: 5 }));

			// 3. Dirty index.html deleted on disk -> readOnly editor + DocumentDiskBar with "Write it again".
			act(() => {
				h.store.editDocument(`file:${INDEX_PATH}`, `${INDEX_HTML}<!-- unsaved -->\n`);
			});
			h.textFiles.delete(INDEX_PATH);
			act(() => {
				h.emitDirChange(SITE_ROOT);
			});
			const bar = await waitFor(
				() => {
					const el = document.querySelector<HTMLElement>('[data-disk-change="deleted"]');
					expect(el).not.toBeNull();
					return el!;
				},
				{ timeout: 10_000 },
			);
			expect(bar.querySelector("[data-disk-overwrite]")?.textContent).toBe("Write it again");
			expect(htmlEditorBack.getOption(monaco.editor.EditorOption.readOnly)).toBe(true);
		} finally {
			h.unmount();
		}
	}, 20_000);

	it("refuses to open the web page view on an old node lacking web-page-read capability while keeping Open as code available", async () => {
		const h = await mountWebFolder({ texts: { [INDEX_PATH]: INDEX_HTML }, canReadWebPage: false });
		try {
			const alert = await waitFor(() => {
				const el = document.querySelector('[data-callout="red"]');
				expect(el).not.toBeNull();
				return el!;
			});
			expect(alert.textContent).toContain("Update Pika on Mac Studio to preview web pages.");
			const openCodeBtn = Array.from(alert.querySelectorAll("button")).find((btn) => btn.textContent?.includes("Open as code"));
			expect(openCodeBtn).toBeDefined();
			act(() => {
				openCodeBtn!.click();
			});
			expect(h.onOpenCode).toHaveBeenCalledTimes(1);
		} finally {
			h.unmount();
		}
	});
});
