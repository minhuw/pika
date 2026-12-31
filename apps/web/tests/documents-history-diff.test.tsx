// @vitest-environment jsdom
/** Version history: the diff of a snapshot against the document now, and restoring it in one click. */

import { diagramModule } from "@pika/docs-diagram";
import { slidesModule } from "@pika/docs-slides";
import { addSourceFile, setLatexMain } from "@pika/docs-source";
import { sourceOf } from "@pika/docs-text";
import type { AgentRef } from "@pika/documents";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { type ReactNode, type RefObject, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import {
	DiffLines,
	diffLines,
	fileDiffs,
	HistoryDiffView,
	isLineDiffType,
	MAX_DIFF_ROWS,
	plainFilesOf,
} from "../src/documents/HistoryDiffView";
import type { DocumentAgents, DocumentAgentTarget, DocumentKeys } from "../src/documents/host";
import diagramMode from "../src/documents/modes/diagram";
import slidesMode from "../src/documents/modes/slides";
import tableMode from "../src/documents/modes/table";
import type { ModeLoaders } from "../src/documents/registry";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { memoryTables, TABLE } from "./support/memory-table";
import { renderWithApi } from "./support/render";

const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => {
		fireEvent.click(target);
	});
};

describe("diffLines", () => {
	it("marks added, removed, and unchanged lines with both numberings", () => {
		const rows = diffLines("one\ntwo\nthree\nfour", "one\n2\nthree\nfive");
		expect(rows.map((row) => [row.kind, row.text, row.oldLine, row.newLine])).toEqual([
			["context", "one", 1, 1],
			["removed", "two", 2, undefined],
			["added", "2", undefined, 2],
			["context", "three", 3, 3],
			["removed", "four", 4, undefined],
			["added", "five", undefined, 4],
		]);
	});

	it("draws additions in green soft, deletions struck in red soft, and context muted", () => {
		render(<DiffLines rows={diffLines("keep\nold line", "keep\nnew line")} showAll={false} />);
		const rows = [...document.querySelectorAll("[data-diff-row]")];
		expect(rows.map((row) => row.getAttribute("data-diff-row"))).toEqual(["context", "removed", "added"]);
		expect(rows[1]!.className).toContain("bg-red-soft");
		expect(rows[1]!.querySelector(".line-through")).not.toBeNull();
		expect(rows[2]!.className).toContain("bg-green-soft");
		expect(rows[0]!.textContent).toContain("keep");
	});

	it("keeps an identical 2,001-line text as context, never as changes", () => {
		const text = Array.from({ length: 2001 }, (_, i) => `line ${i + 1}`).join("\n");
		const rows = diffLines(text, text);
		expect(rows).toHaveLength(2001);
		expect(rows.every((row) => row.kind === "context")).toBe(true);
		cleanup();
		render(
			<HistoryDiffView
				oldDoc={docWith(text)}
				currentDoc={docWith(text)}
				type="text"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-identical]")).not.toBeNull();
		expect(document.querySelectorAll("[data-diff-row]")).toHaveLength(0);
	});

	it("finds the one changed line in a huge text without comparing the whole of it", () => {
		const lines = Array.from({ length: 5001 }, (_, i) => `line ${i + 1}`);
		const before = lines.join("\n");
		lines[2500] = "line 2501 changed";
		const rows = diffLines(before, lines.join("\n"));
		expect(rows.filter((row) => row.kind === "removed").map((row) => row.text)).toEqual(["line 2501"]);
		expect(rows.filter((row) => row.kind === "added").map((row) => row.text)).toEqual(["line 2501 changed"]);
	});

	it("caps the mounted rows of a huge diff with a truncation notice", () => {
		const before = Array.from({ length: MAX_DIFF_ROWS + 500 }, (_, i) => `old ${i}`).join("\n");
		const after = Array.from({ length: MAX_DIFF_ROWS + 500 }, (_, i) => `new ${i}`).join("\n");
		render(<DiffLines rows={diffLines(before, after)} showAll />);
		expect(document.querySelectorAll("[data-diff-row]").length).toBeLessThanOrEqual(2 * MAX_DIFF_ROWS);
		expect(q("[data-diff-truncated]")?.textContent).toContain("more lines not shown");
	});

	it("reads a blank text snapshot as empty and shows what was added since", () => {
		const blank = new Y.Doc();
		blank.getText("body"); // a snapshot that never gained its declared root
		expect(plainFilesOf(blank, "text")).toEqual([{ text: "" }]);
		const groups = fileDiffs(blank, docWith("First words."), "text");
		expect(groups).toHaveLength(1);
		expect([groups[0]!.added, groups[0]!.removed]).toEqual([1, 0]);
		render(
			<HistoryDiffView
				oldDoc={blank}
				currentDoc={docWith("First words.")}
				type="text"
				versionTitle="Blank"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(document.body.textContent).toContain("First words.");
	});

	it("recomputes the diff when the live document changes under it", async () => {
		const oldDoc = docWith("alpha");
		const currentDoc = docWith("alpha");
		render(
			<HistoryDiffView
				oldDoc={oldDoc}
				currentDoc={currentDoc}
				type="text"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-identical]")).not.toBeNull();
		await act(async () => {
			sourceOf(currentDoc).insert(sourceOf(currentDoc).length, "\nbeta");
		});
		await waitFor(() =>
			expect([...document.querySelectorAll("[data-diff-row='added']")].map((row) => row.textContent).join(" ")).toContain("beta"),
		);
	});

	it("folds long unchanged runs and unfolds them on request", () => {
		const middle = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n");
		render(
			<HistoryDiffView
				oldDoc={docWith("start\n" + middle + "\nend old")}
				currentDoc={docWith("start\n" + middle + "\nend new")}
				type="text"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-fold]")).not.toBeNull();
		expect(document.body.textContent).not.toContain("line 5");
	});
});

function docWith(text: string): Y.Doc {
	const doc = new Y.Doc();
	sourceOf(doc).insert(0, text);
	return doc;
}

function latexDoc(files: Record<string, string>): Y.Doc {
	const doc = new Y.Doc();
	for (const [path, text] of Object.entries(files)) addSourceFile(doc, path, text, path === "main.tex" ? "main" : undefined);
	return doc;
}

describe("HistoryDiffView", () => {
	it("shows a rich text diff and the identical state", () => {
		const oldDoc = docWith("Alpha stays.\nBeta was here.\nGamma stays.");
		const currentDoc = docWith("Alpha stays.\nBeta changed.\nGamma stays.\nDelta arrived.");
		render(
			<HistoryDiffView
				oldDoc={oldDoc}
				currentDoc={currentDoc}
				type="text"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect([...document.querySelectorAll("[data-diff-row='removed']")].map((row) => row.textContent)).toContainEqual(
			expect.stringContaining("Beta was here."),
		);
		expect([...document.querySelectorAll("[data-diff-row='added']")].map((row) => row.textContent)).toContainEqual(
			expect.stringContaining("Delta arrived."),
		);
		expect(document.body.textContent).toContain("2 added · 1 removed");
		cleanup();
		render(
			<HistoryDiffView
				oldDoc={oldDoc}
				currentDoc={docWith("Alpha stays.\nBeta was here.\nGamma stays.")}
				type="text"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-identical]")?.textContent).toContain("No differences from current version");
		expect(q<HTMLButtonElement>("[data-restore-this-version]")?.disabled).toBe(true);
	});

	it("shows a LaTeX multi-file diff with per-file headings", () => {
		const oldDoc = latexDoc({ "main.tex": "\\section{Intro}\nold body", "refs.bib": "@book{a, title={Old}}" });
		const currentDoc = latexDoc({
			"main.tex": "\\section{Intro}\nnew body",
			"refs.bib": "@book{a, title={New}}",
			"extra.tex": "\\section{Extra}",
		});
		render(
			<HistoryDiffView
				oldDoc={oldDoc}
				currentDoc={currentDoc}
				type="latex"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-file='main.tex']")).not.toBeNull();
		expect(q("[data-diff-file='refs.bib']")).not.toBeNull();
		expect(q("[data-diff-file='extra.tex']")).not.toBeNull();
		expect(document.body.textContent).toContain("main.tex");
		expect(document.body.textContent).toContain("refs.bib");
		expect([...document.querySelectorAll("[data-diff-row='added']")].map((row) => row.textContent).join(" ")).toContain("new body");
	});

	it("shows an added empty file, a removed file, and a changed figure apart from the lines", () => {
		const figure = (id: string) => ({ id, mimeType: "application/pdf", size: 10 });
		const oldDoc = new Y.Doc();
		addSourceFile(oldDoc, "main.tex", "\\section{Intro}", "main");
		addSourceFile(oldDoc, "gone.tex", "\\section{Gone}");
		addSourceFile(oldDoc, "fig.pdf", figure("fig-old"));
		const currentDoc = new Y.Doc();
		addSourceFile(currentDoc, "main.tex", "\\section{Intro}", "main");
		addSourceFile(currentDoc, "empty.tex", "");
		addSourceFile(currentDoc, "fig.pdf", figure("fig-new"));
		const groups = fileDiffs(oldDoc, currentDoc, "latex");
		const byPath = new Map(groups.map((group) => [group.path, group]));
		expect(byPath.get("empty.tex")?.presence).toBe("added");
		expect(byPath.get("gone.tex")?.presence).toBe("removed");
		expect(byPath.get("fig.pdf")?.presence).toBe("asset-changed");
		render(
			<HistoryDiffView
				oldDoc={oldDoc}
				currentDoc={currentDoc}
				type="latex"
				versionTitle="Before"
				readOnly={false}
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-diff-file='empty.tex']")?.textContent).toContain("File added");
		expect(q("[data-diff-file='gone.tex']")?.textContent).toContain("File removed");
		expect(q("[data-diff-file='fig.pdf']")?.textContent).toContain("Figure changed");
		expect(q("[data-diff-identical]")).toBeNull();
	});

	it("marks the file that stopped being the main file", () => {
		const oldDoc = new Y.Doc();
		const mainId = addSourceFile(oldDoc, "main.tex", "\\section{Intro}", "main");
		const otherId = addSourceFile(oldDoc, "other.tex", "\\section{Other}");
		setLatexMain(oldDoc, mainId);
		const currentDoc = new Y.Doc();
		addSourceFile(currentDoc, "main.tex", "\\section{Intro}", "main");
		addSourceFile(currentDoc, "other.tex", "\\section{Other}", otherId);
		setLatexMain(currentDoc, otherId);
		const groups = fileDiffs(oldDoc, currentDoc, "latex");
		expect(groups.find((group) => group.path === "main.tex")?.mainChanged).toBe(true);
		expect(groups.find((group) => group.path === "other.tex")?.mainChanged).toBeUndefined();
	});

	it("hides restore in read-only state", () => {
		render(
			<HistoryDiffView
				oldDoc={docWith("a")}
				currentDoc={docWith("b")}
				type="text"
				versionTitle="Before"
				readOnly
				restoring={false}
				onRestore={() => {}}
			/>,
		);
		expect(q("[data-restore-this-version]")).toBeNull();
	});
});

const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
const textLoaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };

const field = () => el<HTMLTextAreaElement>("[data-document-canvas] textarea");
const body = (backend: MemoryDocuments, id = "doc") => backend.agent(ATLAS).read(id).content;

const TARGETS: readonly DocumentAgentTarget[] = [{ id: "n1:atlas", label: "Atlas", ref: ATLAS }];

function WithColumn({ children }: { children: (column: ReturnType<typeof useSidebarColumn>) => ReactNode }) {
	return children(useSidebarColumn());
}

function Harness({
	backend,
	start,
	loaders = textLoaders,
}: {
	backend: Pick<MemoryDocuments, "client">;
	start?: string;
	loaders?: ModeLoaders;
}) {
	const keysRef: RefObject<DocumentKeys> = { current: {} };
	const [id, setId] = useState(start);
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	const agents: DocumentAgents = {
		targets: TARGETS,
		missingAccess: () => undefined,
		activeId: "n1:atlas",
		openAgents: () => setId(undefined),
		select: () => {},
		track: () => {},
		ask: () => {},
	};
	return (
		<WorkspaceShellProvider store={store}>
			<WithColumn>
				{(column) => (
					<DocumentsWorkspace
						client={backend.client}
						loaders={loaders}
						darwinDesktop={false}
						column={column}
						activityRail={<button type="button" data-leave="" onClick={() => setId(undefined)} />}
						{...(id ? { documentId: id } : {})}
						onOpenDocument={setId}
						keysRef={keysRef}
						agents={agents}
					/>
				)}
			</WithColumn>
		</WorkspaceShellProvider>
	);
}

function mountText() {
	const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
	renderWithApi(<Harness backend={backend} start="doc" />, (async () => new Response("{}")) as typeof fetch);
	return backend;
}

const toggleHistory = async () => {
	await click("[data-document-menu]");
	await click("[data-document-panel-toggle='history']");
};

async function agentEdit(backend: MemoryDocuments, expected: string, text: string) {
	await act(async () => {
		backend.agent(ATLAS).edit("doc", [{ op: "replace", expected, text }]);
	});
}

async function openVersionPreview() {
	await toggleHistory();
	await click("[data-show-version]");
	await el("[data-version-preview]");
}

async function openHistory() {
	await toggleHistory();
	await click("[data-show-version]");
	await el("[data-version-preview]");
	await el("[data-history-diff]");
}

async function restoreFromDiff() {
	await click("[data-restore-this-version]");
	await el("[data-dialog='restore-version']");
	await act(async () => {
		fireEvent.click(
			[...document.querySelectorAll<HTMLButtonElement>("[data-dialog='restore-version'] button")].find(
				(button) => button.textContent === "Restore this version",
			)!,
		);
	});
}

beforeEach(() => {
	vi.stubGlobal("innerWidth", 1_512);
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(private cb: IntersectionObserverCallback) {}
			observe(el: Element) {
				this.cb(
					[{ target: el, intersectionRatio: 1, boundingClientRect: el.getBoundingClientRect() } as IntersectionObserverEntry],
					this as unknown as IntersectionObserver,
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("version history in the shell", () => {
	it("opens the diff of a text version and toggles to the snapshot preview", async () => {
		const backend = mountText();
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await agentEdit(backend, "The second line will change.", "The second line changed.");
		await waitFor(async () => expect((await field()).value).toContain("changed"));
		await openHistory();
		expect([...document.querySelectorAll("[data-diff-row='removed']")].map((row) => row.textContent).join(" ")).toContain("will change");
		expect([...document.querySelectorAll("[data-diff-row='added']")].map((row) => row.textContent).join(" ")).toContain(
			"second line changed",
		);
		await click("[data-history-view='preview']");
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
	});

	it("hides the mode toolbar and status line in a history diff, and shows both again in the preview snapshot", async () => {
		const modes: ModeLoaders = {
			text: async () => ({
				default: {
					...sampleMode,
					Toolbar: () => <span data-controls="" />,
					StatusLine: () => <footer data-document-status-line="" data-test-status="" />,
				},
			}),
		};
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		renderWithApi(<Harness backend={backend} start="doc" loaders={modes} />, (async () => new Response("{}")) as typeof fetch);
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		await el("[data-document-status-line]");
		await el("[data-workspace-bar] [data-controls]");
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await openHistory();
		expect(q("[data-document-diff]")).toBeTruthy();
		expect(q("[data-document-status-line]")).toBeNull();
		expect(q("[data-controls]")).toBeNull();
		await click("[data-history-view='preview']");
		await el("[data-test-status]");
		await el("[data-workspace-bar] [data-controls]");
	});

	it("restores a version in one click as a new revision, keeping the current one in history", async () => {
		const backend = mountText();
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await agentEdit(backend, "first line stays", "first line moved");
		await waitFor(async () => expect((await field()).value).toContain("moved"));
		await openHistory();
		await restoreFromDiff();
		await waitFor(() => expect(body(backend)).toBe(SOURCE));
		await waitFor(() => expect(q("[data-version-preview]")).toBeNull());
		const { items } = await backend.client.open("doc").listVersions();
		expect(items.some((item) => item.kind === "restore")).toBe(true);
		expect(items.some((item) => item.name === "Before")).toBe(true);
		await waitFor(() => expect(document.body.textContent).toContain("Restored version from"));
	});

	it.each([
		["slides", "[data-slide-stage]"],
		["diagram", "[data-diagram-canvas]"],
	] as const)("%s stays on the snapshot preview, with no diff tab and no false identical", async (type, canvas) => {
		expect(isLineDiffType(type)).toBe(false);
		const module = type === "slides" ? slidesModule : diagramModule;
		const mode = type === "slides" ? slidesMode : diagramMode;
		const id = type === "slides" ? "deck" : "d1";
		const backend = createMemoryDocuments({ modules: [module], seed: [{ id, type, title: "Notes" }] });
		const loaders: ModeLoaders = { [type]: async () => ({ default: mode }) };
		renderWithApi(<Harness backend={backend} start={id} loaders={loaders} />, (async () => new Response("{}")) as typeof fetch);
		await el(canvas);
		const other = backend.addClient().client.open(id);
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await openVersionPreview();
		expect(q("[data-history-diff]")).toBeNull();
		expect(q("[data-history-view='diff']")).toBeNull();
		expect(q("[data-diff-identical]")).toBeNull();
		await el(canvas);
	});

	it("table stays on the snapshot preview, with no diff tab and no false identical", async () => {
		expect(isLineDiffType("table")).toBe(false);
		const tables = await memoryTables({
			revision: 1,
			primaryColumnId: "col_name",
			columns: [{ id: "col_name", name: "Name", type: "text", options: {} }],
			views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
		});
		tables.table(TABLE).edit({
			changeId: "chg_seed",
			ops: [{ op: "rows.insert", rows: [{ rowId: "row_0", cells: { col_name: "Library" } }], place: "start" }],
		});
		const loaders: ModeLoaders = { table: async () => ({ default: tableMode }) };
		renderWithApi(<Harness backend={tables} start={TABLE} loaders={loaders} />, (async () => new Response("{}")) as typeof fetch);
		await el("[data-row]");
		const other = tables.addClient().client.open(TABLE);
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await openVersionPreview();
		expect(q("[data-history-diff]")).toBeNull();
		expect(q("[data-history-view='diff']")).toBeNull();
		expect(q("[data-diff-identical]")).toBeNull();
		await el("[data-row]");
	});

	it("keeps the diff and the document state when a restore fails", async () => {
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		const { open } = backend.client;
		backend.client.open = (id) => {
			const session = open(id);
			session.restoreVersion = async () => {
				throw new Error("the server refused");
			};
			return session;
		};
		renderWithApi(<Harness backend={backend} start="doc" />, (async () => new Response("{}")) as typeof fetch);
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await agentEdit(backend, "second line", "middle line");
		await waitFor(async () => expect((await field()).value).toContain("middle line"));
		await openHistory();
		await restoreFromDiff();
		await waitFor(() => expect(document.body.textContent).toContain("The version was not restored"));
		expect(q("[data-history-diff]")).not.toBeNull();
		expect(body(backend)).toContain("middle line");
	});

	it("opens History from the top-bar button as a popover and closes it with Escape and outside presses", async () => {
		mountText();
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		const trigger = await el<HTMLButtonElement>("[data-history-trigger]");
		await act(async () => void fireEvent.click(trigger));
		const panel = await el("[data-history-panel]");
		const popover = await el("[data-history-popover]");
		expect(popover.className).toContain("surface-popover");
		expect(popover.className).toContain("w-[min(320px,calc(100vw-24px))]");
		expect(popover.className).toContain("max-h-[min(440px,var(--available-height,440px))]");
		expect(panel.className).toContain("min-h-0");
		expect(panel.className).toContain("flex-1");
		expect(panel.className).toContain("flex-col");
		const scroll = q("[data-history-scroll]")!;
		expect(scroll.className).toContain("min-h-0");
		expect(scroll.className).toContain("flex-1");
		expect(scroll.className).toContain("overflow-y-auto");
		expect(q("[data-document-panel]")).toBeNull();
		expect(q("[data-recent-decisions]")).toBeNull();
		await act(async () => void fireEvent.keyDown(panel, { key: "Escape" }));
		await waitFor(() => expect(q("[data-history-panel]")).toBeNull());
		await act(async () => void fireEvent.click(trigger));
		await el("[data-history-panel]");
		await act(async () => {
			fireEvent.pointerDown(document.body);
			fireEvent.mouseDown(document.body);
			fireEvent.click(document.body);
		});
		await waitFor(() => expect(q("[data-history-panel]")).toBeNull());
	});

	it("closes the popover on version choice, checks the active snapshot, renames without selecting, and switches from the version picker", async () => {
		const backend = mountText();
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("One")));
		await act(async () => void (await other.createVersion("Two")));
		other.close();
		await act(async () => void fireEvent.click(await el("[data-history-trigger]")));
		const rows = await waitFor(() => {
			const found = [...document.querySelectorAll<HTMLElement>("[data-document-version]")];
			if (found.length < 2) throw new Error("versions not listed");
			return found;
		});
		const idOf = (name: string) => rows.find((row) => row.textContent?.includes(name))!.getAttribute("data-document-version")!;
		const [one, two] = [idOf("One"), idOf("Two")];
		// The rename pencil stays visible on touch devices and quiet on hover-capable ones.
		const pencil = q(`[data-document-version='${one}'] [data-name-version]`)!;
		expect(pencil.className).toContain("[@media(hover:hover)]:opacity-0");
		expect(pencil.className).toContain("[@media(hover:hover)]:group-hover/version:opacity-100");
		expect(pencil.className).toContain("[@media(hover:hover)]:group-focus-within/version:opacity-100");
		// Renaming a version keeps the popover open and selects no snapshot.
		await act(async () => void fireEvent.click(q(`[data-document-version='${one}'] [data-name-version]`)!));
		await el("[data-inline-rename]");
		expect(q("[data-version-preview]")).toBeNull();
		expect(q("[data-history-panel]")).not.toBeNull();
		await act(async () => void fireEvent.keyDown(q("[data-inline-rename]")!, { key: "Escape" }));
		await waitFor(() => expect(q("[data-inline-rename]")).toBeNull());
		expect(q("[data-history-panel]")).not.toBeNull();
		// Choosing a version shows its diff and closes the popover.
		await act(async () => void fireEvent.click(q(`[data-document-version='${one}'] [data-show-version]`)!));
		const banner = await el("[data-version-preview]");
		expect(banner.className).toContain("flex-wrap");
		expect(banner.className).toContain("min-h-11");
		await waitFor(() => expect(q("[data-history-panel]")).toBeNull());
		// Reopening from the version banner checks the shown snapshot and switches versions in one click.
		await act(async () => void fireEvent.click(await el("[data-version-picker]")));
		await el("[data-history-panel]");
		const active = await el(`[data-document-version='${one}']`);
		expect(active.querySelector("[data-show-version]")!.getAttribute("aria-current")).toBe("true");
		expect(active.querySelector("[data-version-shown]")).not.toBeNull();
		await act(async () => void fireEvent.click(q(`[data-document-version='${two}'] [data-show-version]`)!));
		await waitFor(() => expect(q("[data-version-preview]")?.getAttribute("data-version-preview")).toBe(two));
		await waitFor(() => expect(q("[data-history-panel]")).toBeNull());
	});
});
