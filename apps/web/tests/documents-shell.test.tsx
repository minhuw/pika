import { slidesModule } from "@pika/docs-slides";
import { tableType } from "@pika/docs-table";
import { type AgentChange, type AgentRef, DocumentError, type DocumentSession, type EditPair, encodeTextRange } from "@pika/documents";
import { createMemoryLocalStore, docAddress, entryForItem } from "@pika/documents/browser";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { createMemoryDevice } from "@pika/outbox";
import { onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { type ReactNode, type RefObject, StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ChangeNote } from "../src/documents/ChangeNote";
import { StripFrame } from "../src/documents/canvas/Strip";
import { DocumentsWorkspace, type DocumentsWorkspaceProps } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import { leaveSession, losesEdits } from "../src/documents/held";
import { usePlaced } from "../src/documents/hooks";
import type { DocumentAgents, DocumentAgentTarget, DocumentKeys } from "../src/documents/host";
import type { DocumentMode, ModeHandle, ModeProps, ModeSelection } from "../src/documents/mode";
import slidesMode from "../src/documents/modes/slides";
import { DOCUMENT_TYPE_INFO, type ModeLoaders } from "../src/documents/registry";
import { SelectionActions } from "../src/documents/SelectionActions";
import { connectionWords } from "../src/documents/status";
import { BatchBar } from "../src/documents/ThreadNote";
import { SidebarContent } from "../src/nodes/chrome/SidebarColumn";
import { formatSurfaceContextPrefix, type SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const ECHO: AgentRef = { sessionId: "s-echo", name: "Echo", nodeId: "n1", agentId: "echo" };
const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
const loaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };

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
/** History is an item of the menu "More". */
const toggleHistory = async () => {
	await click("[data-document-menu]");
	await click("[data-document-panel-toggle='history']");
};
const field = () => el<HTMLTextAreaElement>("[data-document-canvas] textarea");
const body = (backend: MemoryDocuments, id = "doc") => backend.agent(ATLAS).read(id).content;

interface HarnessProps {
	backend: MemoryDocuments;
	keysRef: RefObject<DocumentKeys>;
	asked: (SurfaceContextChip | null)[];
	start?: string;
	targets?: readonly DocumentAgentTarget[];
	modes?: ModeLoaders;
	missingAccess?: DocumentAgents["missingAccess"];
	updateRequired?: DocumentAgents["updateRequired"];
	dockUpdate?: DocumentsWorkspaceProps["dockUpdate"];
	conversationsFailed?: DocumentAgents["conversationsFailed"];
	newAgentMachines?: DocumentAgents["newAgentMachines"];
	startActiveId?: string;
}
const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };
const TARGETS: readonly DocumentAgentTarget[] = [ATLAS, ECHO].map((ref) => ({ id: `${ref.nodeId}:${ref.agentId}`, label: ref.name, ref }));

/** The sidebar as the app has it: its button hides it. */
function WithColumn({ children }: { children: (column: ReturnType<typeof useSidebarColumn>) => ReactNode }) {
	return children(useSidebarColumn());
}

function Harness({
	backend,
	keysRef,
	asked,
	start,
	targets = TARGETS,
	modes = loaders,
	missingAccess = () => undefined,
	updateRequired,
	dockUpdate,
	conversationsFailed,
	newAgentMachines,
	startActiveId,
}: HarnessProps) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	const [id, setId] = useState(start);
	const [activeId, setActiveId] = useState(startActiveId ?? "n1:echo");
	const agents: DocumentAgents = {
		targets,
		...(newAgentMachines ? { newAgentMachines } : {}),
		...(conversationsFailed ? { conversationsFailed } : {}),
		missingAccess,
		...(updateRequired ? { updateRequired } : {}),
		activeId: targets.length ? activeId : undefined,
		openAgents: () => setId(undefined),
		select: setActiveId,
		track: () => {},
		ask: (chip) => asked.push(chip),
	};
	return (
		<WorkspaceShellProvider store={store}>
			<WithColumn>
				{(column) => (
					<DocumentsWorkspace
						client={backend.client}
						loaders={modes}
						darwinDesktop={false}
						column={column}
						activityRail={
							<>
								<button type="button" data-leave="" onClick={() => setId(undefined)} />
								<SidebarContent />
							</>
						}
						{...(id ? { documentId: id } : {})}
						onOpenDocument={setId}
						keysRef={keysRef}
						agents={agents}
						{...(dockUpdate ? { dockUpdate } : {})}
						{...(targets.length > 0 && { dock: (notice) => <div data-docked={activeId}>{notice}</div> })}
					/>
				)}
			</WithColumn>
		</WorkspaceShellProvider>
	);
}

const memory = () =>
	createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });

function mount(
	start?: string,
	{
		targets,
		modes,
		missingAccess,
		updateRequired,
		dockUpdate,
		conversationsFailed,
		newAgentMachines,
		startActiveId,
		strict = false,
		backend = memory(),
	}: {
		conversationsFailed?: DocumentAgents["conversationsFailed"];
		missingAccess?: DocumentAgents["missingAccess"];
		updateRequired?: DocumentAgents["updateRequired"];
		dockUpdate?: DocumentsWorkspaceProps["dockUpdate"];
		newAgentMachines?: DocumentAgents["newAgentMachines"];
		startActiveId?: string;
		targets?: readonly DocumentAgentTarget[];
		modes?: ModeLoaders;
		strict?: boolean;
		backend?: MemoryDocuments;
	} = {},
) {
	const keysRef: RefObject<DocumentKeys> = { current: {} };
	const asked: (SurfaceContextChip | null)[] = [];
	const ui = (
		<Harness
			backend={backend}
			keysRef={keysRef}
			asked={asked}
			{...(start ? { start } : {})}
			{...(targets ? { targets } : {})}
			{...(modes ? { modes } : {})}
			{...(missingAccess ? { missingAccess } : {})}
			{...(updateRequired ? { updateRequired } : {})}
			{...(dockUpdate ? { dockUpdate } : {})}
			{...(conversationsFailed ? { conversationsFailed } : {})}
			{...(newAgentMachines ? { newAgentMachines } : {})}
			{...(startActiveId ? { startActiveId } : {})}
		/>
	);
	renderWithApi(strict ? <StrictMode>{ui}</StrictMode> : ui, (async () => new Response("{}")) as typeof fetch);
	return { backend, keysRef, asked };
}

async function select(quote: string) {
	const area = await field();
	await waitFor(() => expect(area.value).toContain(quote));
	const from = area.value.indexOf(quote);
	await act(async () => {
		area.focus();
		area.setSelectionRange(from, from + quote.length);
		fireEvent.select(area);
	});
}
async function comment(quote: string, text: string) {
	await select(quote);
	await click("[data-comment-selection]");
	const input = await el<HTMLTextAreaElement>("[data-new-comment] textarea");
	await act(async () => {
		fireEvent.change(input, { target: { value: text } });
	});
	await act(async () => {
		fireEvent.keyDown(input, { key: "Enter" });
	});
}
const agentEdit = (backend: MemoryDocuments, expected: string, text: string) =>
	act(async () => {
		backend.agent(ATLAS).edit("doc", [{ op: "replace", expected, text }]);
	});
const enableReview = async ({ inMenu = false } = {}) => {
	// In a narrow bar the choice is in the menu of the document.
	await click(inMenu ? "[data-document-menu]" : "[data-agent-writes='direct']");
	await click("[data-set-writes='review']");
	if (!inMenu) await el("[data-agent-writes='review']");
};

beforeEach(() => {
	localStorage.clear();
	Element.prototype.scrollIntoView = () => {};
	// jsdom has 1024px, in which the way back is left to the sidebar.
	vi.stubGlobal("innerWidth", 1_512);
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
	// Capturing IO: every observed card reports fully visible, so the first-visible fallback can run.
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

describe("Documents list", () => {
	it("creates, searches, renames, and deletes after a confirmation", async () => {
		const { backend } = mount();
		await el("[data-open-document='doc']");
		await click("[data-new-document]");
		expect([...document.querySelectorAll("[data-create-document]")].map((item) => item.getAttribute("data-create-document"))).toEqual([
			"text",
		]);
		await click("[data-create-document='text']");
		await field();
		await click("[data-close-document]");
		await waitFor(() => expect(document.querySelectorAll("[data-open-document]")).toHaveLength(2));

		await act(async () => {
			fireEvent.change(q("[data-search-documents]")!, { target: { value: "note" } });
		});
		await waitFor(() => expect(document.querySelectorAll("[data-open-document]")).toHaveLength(1));

		await click("[data-document-actions='doc']");
		await click("[data-rename-document]");
		const name = await el<HTMLInputElement>("[data-inline-rename]");
		await act(async () => {
			fireEvent.change(name, { target: { value: "Notes 笔记" } });
			fireEvent.keyDown(name, { key: "Enter", keyCode: 229 });
		});
		expect(q("[data-inline-rename]")).not.toBeNull();
		await act(async () => {
			fireEvent.keyDown(name, { key: "Enter" });
		});
		await waitFor(() => expect(q("[data-open-document='doc']")?.textContent).toContain("Notes 笔记"));

		await click("[data-document-actions='doc']");
		await click("[data-delete-document]");
		expect((await backend.client.list()).items).toHaveLength(2);
		await act(async () => {
			fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Delete")!);
		});
		await waitFor(async () => expect((await backend.client.list()).items).toHaveLength(1));
	});

	it("says that the list cannot be loaded offline, and loads it when the connection is back", async () => {
		const backend = memory();
		const list = vi.spyOn(backend.client, "list").mockRejectedValue(new Error("Failed to fetch"));
		onlineManager.setOnline(false);
		try {
			mount(undefined, { backend });
			await waitFor(() => expect(q("[role='alert']")?.textContent).toContain("The documents could not be loaded"));
			list.mockRestore();
			await act(async () => onlineManager.setOnline(true));
			await el("[data-open-document='doc']");
		} finally {
			onlineManager.setOnline(true);
		}
	});

	it("leaves the search alone while Escape cancels a composition, and clears it otherwise", async () => {
		mount();
		const search = await el<HTMLInputElement>("[data-search-documents]");
		// A browser empties a field of type "search" on Escape by itself, before the page is asked.
		expect(search.type).toBe("text");
		await act(async () => {
			fireEvent.change(search, { target: { value: "Baseline 中文" } });
			fireEvent.keyDown(search, { key: "Escape", isComposing: true });
			fireEvent.keyDown(search, { key: "Escape", keyCode: 229 });
		});
		expect(search.value).toBe("Baseline 中文");
		await act(async () => {
			fireEvent.keyDown(search, { key: "Escape" });
		});
		expect(search.value).toBe("");
	});

	it("loses nothing of a title when a composition over a part of it is cancelled", async () => {
		mount("doc");
		const cancel = async (field: HTMLInputElement, text: string) => {
			await act(async () => {
				fireEvent.change(field, { target: { value: text } });
				field.setSelectionRange(8, 10);
				fireEvent.compositionStart(field, { data: "东门" });
				fireEvent.change(field, { target: { value: text.replace("东门", "dong") } });
				fireEvent.keyDown(field, { key: "Escape", isComposing: true, keyCode: 229 });
				fireEvent.change(field, { target: { value: text.replace("东门", "") } });
				fireEvent.compositionEnd(field, { data: "" });
			});
			expect([field.value, field.selectionStart, field.selectionEnd]).toEqual([text, 8, 10]);
		};
		await click("[data-document-title]");
		const title = await el<HTMLInputElement>("[data-inline-rename]");
		await cancel(title, "Meet at 东门 today.");
		// Undo of a menu or Cmd-Z: the browser itself would go to the text without the words, and leaving the field would save it.
		await act(async () => {
			if (title.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType: "historyUndo" })))
				fireEvent.change(title, { target: { value: "Meet at  today." } });
		});
		await act(async () => {
			fireEvent.blur(title);
		});
		await waitFor(() => expect(q("[data-document-title]")?.textContent).toBe("Meet at 东门 today."));
	});

	it("names what can be imported, and refuses the rest by name", async () => {
		mount();
		await el("[data-open-document='doc']");
		await click("[data-new-document]");
		await waitFor(() => expect(q("[data-import-document]")?.textContent).toContain(".txt"));
		await act(async () => {
			fireEvent.change(q("[data-import-files]")!, { target: { files: [new File(["x"], "deck.pptx")] } });
		});
		await waitFor(() => expect(q("[role='alert']")?.textContent).toContain('"deck.pptx" cannot be imported. These can: .txt.'));
	});

	it("keeps the field of a rename when another control had the focus before the menu", async () => {
		mount();
		await el("[data-open-document='doc']");
		// The menu gives the focus only to what has a box, and nothing has one here.
		vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
		await act(async () => q("[data-new-document]")!.focus());
		await click("[data-new-document]");
		await act(async () => {
			fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		});
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		await act(async () => q("[data-document-actions='doc']")!.focus());
		await click("[data-document-actions='doc']");
		await click("[data-rename-document]");
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		expect(document.activeElement).toBe(q("[data-inline-rename]"));
	});

	describe("Export from the menu of a row", () => {
		const files: { name: string; blob: Blob }[] = [];
		beforeEach(() => {
			files.length = 0;
			let last: Blob;
			vi.stubGlobal(
				"URL",
				Object.assign(class extends URL {}, { createObjectURL: (blob: Blob) => ((last = blob), "blob:x"), revokeObjectURL: () => {} }),
			);
			vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
				files.push({ name: this.download, blob: last });
			});
		});

		it("offers the formats of the open document, and leaves no session behind", async () => {
			const { backend } = mount();
			const open = vi.spyOn(backend.client, "open");
			await click("[data-document-actions='doc']");
			await el("[data-export-document]");
			expect([...document.querySelectorAll("[data-export-document]")].map((item) => item.textContent)).toEqual(
				sampleMode.exports!.map(({ label }) => `Export as ${label}`),
			);
			await click("[data-export-document='txt']");
			await waitFor(() => expect(files).toHaveLength(1));
			expect(files[0]!.name).toBe("document.txt");
			expect(files[0]!.blob.size).toBe(new Blob([SOURCE]).size);
			const session = open.mock.results[0]!.value as DocumentSession;
			await waitFor(() => expect(session.doc.isDestroyed).toBe(true));
			expect(q("[data-documents-list]")).not.toBeNull();
		});

		it("leaves out a format that needs the open document, which offers it", async () => {
			const mode: DocumentMode = {
				...sampleMode,
				exports: [{ id: "pdf", label: "PDF", needsOpen: true, run: async () => {} }, ...sampleMode.exports!],
			};
			mount(undefined, { modes: { text: async () => ({ default: mode }) } });
			const offered = async () => (
				await el("[data-export-document]"),
				[...document.querySelectorAll<HTMLElement>("[data-export-document]")].map((item) => item.dataset.exportDocument)
			);
			await click("[data-document-actions='doc']");
			expect(await offered()).toEqual(["txt"]);
			await act(async () => void fireEvent.keyDown(q("[role='menu']")!, { key: "Escape" }));
			await waitFor(() => expect(q("[role='menu']")).toBeNull());
			await click("[data-open-document='doc']");
			await click("[data-document-menu]");
			expect(await offered()).toEqual(["pdf", "txt"]);
		});

		it("says why there is no file", async () => {
			const failing: DocumentMode = {
				...sampleMode,
				exports: [{ id: "txt", label: "Text", run: () => Promise.reject(new Error("The source has an error")) }],
			};
			mount(undefined, { modes: { text: async () => ({ default: failing }) } });
			await click("[data-document-actions='doc']");
			await click("[data-export-document='txt']");
			await waitFor(() => expect(q("[role='alert']")?.textContent).toContain('"Notes" was not exported: The source has an error'));
			expect(files).toEqual([]);
		});

		it("does not wait for a server that is away when the document is on this device, and says so", async () => {
			const backend = memory();
			const local = createMemoryLocalStore();
			const device = backend.addClient({ local });
			const before = device.client.open("doc");
			await waitFor(() => expect(before.connection.get().state).toBe("live"));
			before.close();
			const notify = vi.fn();
			const { exportDocument } = await import("../src/documents/transfer");
			device.setOnline(false);
			await exportDocument(device.client, "doc", sampleMode.exports![0]!, notify);
			expect(files[0]!.blob.size).toBe(new Blob([SOURCE]).size);
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("stored on this device"), "info");
		});

		it("exports edits that never reached the server, also after the document was deleted elsewhere", async () => {
			const backend = memory();
			const device = backend.addClient({ local: createMemoryLocalStore() });
			const before = device.client.open("doc");
			await waitFor(() => expect(before.connection.get().state).toBe("live"));
			device.setOnline(false);
			before.doc.transact(() => before.doc.getText("body").insert(0, "Mine. "), before.localOrigin);
			leaveSession(device.client, before);
			const { exportDocument } = await import("../src/documents/transfer");
			const notify = vi.fn();
			await exportDocument(device.client, "doc", sampleMode.exports![0]!, notify);
			expect(files[0]!.blob.size).toBe(new Blob([`Mine. ${SOURCE}`]).size);
			// It is still there to save its edits.
			expect(before.doc.isDestroyed).toBe(false);

			await backend.client.delete("doc");
			device.setOnline(true);
			await waitFor(() => expect(before.connection.get().state).toBe("rejected"), { timeout: 5_000 });
			await exportDocument(device.client, "doc", sampleMode.exports![0]!, notify);
			expect(files[1]!.blob.size).toBe(files[0]!.blob.size);
			expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("no longer accepts"), "info");
		});
	});

	it("offers the next step when nothing is found and when there is no document", async () => {
		const { backend } = mount();
		const search = await el<HTMLInputElement>("[data-search-documents]");
		await act(async () => {
			fireEvent.change(search, { target: { value: "budget" } });
		});
		await click("[data-clear-search]");
		await el("[data-open-document='doc']");
		expect([search.value, document.activeElement]).toEqual(["", search]);
		await act(async () => backend.client.delete("doc"));
		await click("[data-create-first='text']");
		await field();
		expect((await backend.client.list()).items).toHaveLength(1);
	});

	it("says for each type in the menu what it is good for", async () => {
		// Only which types can be created counts here; the modes themselves are not used.
		const all: ModeLoaders = Object.fromEntries(DOCUMENT_TYPE_INFO.map(({ type }) => [type, loaders.text!]));
		const backend = memory();
		const { items } = await backend.client.list();
		vi.spyOn(backend.client, "list").mockResolvedValue({ items, types: DOCUMENT_TYPE_INFO.map(({ type }) => type) });
		mount(undefined, { backend, modes: all });
		await el("[data-open-document='doc']");
		await act(async () => {
			fireEvent.click(q("[data-new-document]")!);
		});
		for (const { type, label } of DOCUMENT_TYPE_INFO) {
			const item = await el(`[data-create-document='${type}']`);
			const line = item.querySelector("[data-slot='dropdown-menu-hint']")?.textContent;
			expect(line, type).toBeTruthy();
			expect(item.textContent).toBe(`${label}${line}`);
		}
	});

	it("offers a type only when the server can create it and a mode is registered, and remembers the answer", async () => {
		const tables: DocumentMode = {
			module: tableType,
			Sidebar: () => null,
			Canvas: () => null,
			imports: [{ id: "csv", label: "CSV", accept: ".csv", run: async () => {} }],
		};
		const sample = async () => ({ default: sampleMode });
		const both: ModeLoaders = { text: sample, table: async () => ({ default: tables }) };
		const offered = async (
			types: string[] | undefined,
			modes: ModeLoaders,
			then?: (list: MockInstance<MemoryDocuments["client"]["list"]>) => Promise<void>,
		) => {
			const backend = memory();
			const real = await backend.client.list();
			const list = vi.spyOn(backend.client, "list").mockImplementation(async () => ({ items: real.items, ...(types && { types }) }));
			mount(undefined, { backend, modes });
			await el("[data-open-document='doc']");
			await then?.(list);
			await click("[data-new-document]");
			await waitFor(() => expect(q("[data-import-document]")?.hasAttribute("data-disabled")).toBe(false));
			const seen = {
				types: [...document.querySelectorAll("[data-create-document]")].map((item) => item.getAttribute("data-create-document")).join(),
				files: q<HTMLInputElement>("[data-import-files]")!.accept,
			};
			cleanup();
			return seen;
		};
		expect(await offered(["text", "table"], both)).toEqual({ types: "text,table", files: ".txt,.csv" });
		expect(await offered(["text", "table"], { text: sample })).toEqual({ types: "text", files: ".txt" });
		expect(await offered(["text"], both)).toEqual({ types: "text", files: ".txt" });
		// An older server: diagrams came after the first types, too.
		const diagrams = async () => ({ default: { ...sampleMode, module: { ...sampleModule, type: "diagram" as const } } });
		expect(
			await offered(undefined, {
				...both,
				diagram: diagrams,
				slides: async () => ({ default: { ...sampleMode, module: { ...sampleModule, type: "slides" as const } } }),
			}),
		).toEqual({
			types: "text,slides",
			files: ".txt,.txt",
		});
		const failing = await offered(["text", "table"], both, async (list) => {
			list.mockRejectedValue(new Error("Failed to fetch"));
			await act(async () => {
				fireEvent.change(q("[data-search-documents]")!, { target: { value: "other" } });
			});
			await waitFor(() => expect(q("[role='alert']")?.textContent).toContain("Failed to fetch"));
		});
		expect(failing).toEqual({ types: "text,table", files: ".txt,.csv" });
	});

	it("says why a document was not created, and leaves nothing behind after a failed import", async () => {
		const { backend } = mount();
		await el("[data-open-document='doc']");
		backend.failNext("create");
		await click("[data-new-document]");
		await click("[data-create-document='text']");
		await waitFor(() => expect(q("[role='alert']")?.textContent).toContain("The document was not created: Failed on purpose"));

		await click("[data-new-document]");
		await waitFor(() => expect(q("[data-import-document]")?.hasAttribute("data-disabled")).toBe(false));
		await act(async () => {
			fireEvent.change(q("[data-import-files]")!, { target: { files: [new File([""], "empty.txt")] } });
		});
		await waitFor(() => expect(q("[role='alert']")?.textContent).toContain('"empty.txt" was not imported: The file is empty.'));
		expect((await backend.client.list()).items.map((item) => item.id)).toEqual(["doc"]);
	});
});

describe("Comments", () => {
	it("collects comments and sends them as one batch, by default to the agent that edited last", async () => {
		const { backend } = mount("doc");
		await comment("first line", "Say which release.");
		await agentEdit(backend, "third line is long", "third line is short");
		await comment("second line", "Too vague.");
		await waitFor(() => expect(q("[data-comment-batch]")?.textContent).toContain("2 not sent"));
		expect(q("[data-comment-receiver]")?.textContent).toContain("Atlas");

		await click("[data-send-comments]");
		await waitFor(() => expect(backend.announcements).toHaveLength(1));
		const batch = backend.agent(ATLAS).comments("doc", { batchId: backend.announcements[0]!.batchId });
		expect(batch.threads.map((thread) => thread.messages[0]!.text)).toEqual(["Say which release.", "Too vague."]);
		await waitFor(() => expect(q("[data-comment-batch]")).toBeNull());

		await act(async () => backend.agent(ATLAS).reply("doc", batch.threads[0]!.id, "Done."));
		await waitFor(() => expect(q("[data-document-notes]")?.textContent).toContain("Done."));
	});

	it("keeps unreachable comments and sends them again on request", async () => {
		const { backend } = mount("doc");
		await comment("first line", "Say which release.");
		backend.agentsReachable = false;
		await click("[data-send-comments]");
		await waitFor(() => expect(q("[data-batch-state='stored']")?.textContent).toContain("Not delivered to Echo"));
		backend.agentsReachable = true;
		await click("[data-announce-batch]");
		await waitFor(() => expect(q("[data-batch-state='announced']")).not.toBeNull());
		expect(backend.announcements).toHaveLength(1);
	});

	it("shows a comment whose text is gone as detached, with the text it was about", async () => {
		const { backend } = mount("doc");
		await comment("second line", "Too vague.");
		await agentEdit(backend, "The second line will change.\n", "");
		const detached = await el("[data-detached]");
		expect(detached.textContent).toContain("second line");
		expect(detached.querySelector<HTMLButtonElement>("[data-reveal-thread]")!.disabled).toBe(true);
	});

	it("says when the Cloud Conversations could not be loaded, and tries again on request", async () => {
		const retry = vi.fn(async () => {});
		mount("doc", { conversationsFailed: { error: "Failed to fetch", retry } });
		await comment("first line", "Say which release.");
		expect((await el("[data-comment-batch] [data-conversations-failed]")).textContent).toContain(
			"The Cloud Conversations could not be loaded.",
		);
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(false);
		await click("[data-retry-conversations]");
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("looks the places up again when only the text changed, and the list of comments is the same object", async () => {
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		const session = backend.client.open("doc");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const body = session.doc.getText("body");
		const from = SOURCE.indexOf("second line");
		const items = [
			{ id: "a", anchor: { kind: "range", data: encodeTextRange(body, from, from + 11), quote: "second line", label: "Line 2" } },
		];
		const { result, unmount } = renderHook(() => usePlaced(session, sampleMode, items));
		expect(result.current[0]!.place).toMatchObject({ state: "attached", order: from });
		act(() => session.doc.transact(() => body.insert(0, "New. "), session.localOrigin));
		await waitFor(() => expect(result.current[0]!.place).toMatchObject({ state: "attached", order: from + 5 }));
		act(() => session.doc.transact(() => body.delete(0, body.length), session.localOrigin));
		await waitFor(() => expect(result.current[0]!.place).toEqual({ state: "detached" }));
		unmount();
		session.close();
	});

	it("never sends on the Enter that ends a composition, and keeps a cancelled draft", async () => {
		mount("doc");
		await select("first line");
		await click("[data-comment-selection]");
		const input = await el<HTMLTextAreaElement>("[data-new-comment] textarea");
		await act(async () => {
			fireEvent.change(input, { target: { value: "发布" } });
			fireEvent.keyDown(input, { key: "Enter", isComposing: true });
			fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
		});
		expect(document.querySelectorAll("[data-document-thread]")).toHaveLength(0);
		expect(q("[data-new-comment]")).not.toBeNull();
		await act(async () => {
			fireEvent.keyDown(input, { key: "Escape" });
		});
		expect(q("[data-new-comment]")).toBeNull();
		await select("first line");
		await click("[data-comment-selection]");
		expect((await el<HTMLTextAreaElement>("[data-new-comment] textarea")).value).toBe("发布");
	});
});

it("says that a message is not sent under that message, not under an answer that came after it", async () => {
	const { backend } = mount("doc");
	await comment("first line", "Say which release.");
	await click("[data-send-comments]");
	await waitFor(() => expect(backend.authority("doc").agentComments({ agent: ECHO }).threads).toHaveLength(1));
	expect(q("[data-not-sent]")).toBeNull();
	const more = await el<HTMLTextAreaElement>("[data-document-thread] textarea");
	await act(async () => void fireEvent.change(more, { target: { value: "And its date." } }));
	await act(async () => void fireEvent.keyDown(more, { key: "Enter" }));
	await el("[data-not-sent]");
	await act(async () => {
		const [thread] = backend.authority("doc").agentComments({ agent: ECHO }).threads;
		backend.agent(ECHO).reply("doc", thread!.id, "Release 2.");
	});
	await waitFor(() => expect(document.querySelectorAll("[data-thread-message]")).toHaveLength(3));
	const messages = [...document.querySelectorAll("[data-thread-message]")];
	expect(messages.map((message) => message.querySelector("[data-not-sent]") !== null)).toEqual([false, true, false]);
	expect(document.querySelectorAll("[data-not-sent]")).toHaveLength(1);
});

describe("Agent changes and history", () => {
	it("applies Direct edits immediately with zero right-margin review cards, zero amber change pill, a calm undoable notice, and History undo", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		expect(q("[data-document-margin]")).toBeNull();
		expect(q("[data-next-change]")).toBeNull();

		// Live Direct edit: zero right-margin cards, zero amber change pill, calm undoable notice.
		await agentEdit(backend, "second line", "middle line");
		await waitFor(() => expect(area.value).toContain("middle line"));
		expect(q("[data-document-margin]")).toBeNull();
		expect(q("[data-document-change]")).toBeNull();
		expect(q("[data-keep-change]")).toBeNull();
		expect(q("[data-revert-change]")).toBeNull();
		expect(q("[data-next-change]")).toBeNull();
		expect(q("[data-document-change-count]")).toBeNull();
		const noticeEl = await el("[data-document-notice='info']");
		expect(noticeEl.textContent).toContain("Atlas rewrote a sentence.");
		expect(noticeEl.querySelector("[data-undo-decision]")).not.toBeNull();

		// Undo from the calm notice reverts the edit and offers redo (undo-revert).
		await click("[data-undo-decision]");
		await waitFor(() => expect(body(backend)).toContain("second line"));
		await waitFor(() => expect(q("[data-document-notice='info'] span")?.textContent).toBe("Undid the edit."));
		await click("[data-undo-decision]");
		await waitFor(() => expect(body(backend)).toContain("middle line"));
		await waitFor(() => expect(q("[data-document-notice='info'] span")?.textContent).toBe("Reapplied the edit."));

		// Reopening a document with pre-existing Direct edits must NOT open the margin or spam a toast.
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await field();
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-document-canvas] textarea")?.value).toContain("middle line"));
		expect(q("[data-document-margin]")).toBeNull();
		expect(q("[data-document-change]")).toBeNull();
		expect(q("[data-next-change]")).toBeNull();
		expect(q("[data-document-notice]")).toBeNull();

		// Pre-existing Direct edits remain undoable from History.
		await toggleHistory();
		const historyUndo = await el("[data-recent-decisions] button[aria-label^='Undo']");
		expect(q("[data-recent-decisions]")!.textContent).toContain("Atlas · Rewrote a sentence");
		await act(async () => void fireEvent.click(historyUndo));
		await waitFor(() => expect(body(backend)).toContain("second line"));
		await waitFor(() => expect(q("[data-document-notice='info'] span")?.textContent).toBe("Undid the edit."));
	});

	it("floats the first proposal mark until asked and holds the column past the last decision", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		const toggle = "[data-document-panel-toggle='comments']";
		const mark = "[data-document-margin][data-overlay] [data-change-mark]";
		expect(q("[data-document-margin]")).toBeNull();
		await agentEdit(backend, "second line", "middle line");
		await el(mark);
		expect(q(toggle)?.getAttribute("aria-pressed")).toBe("false");
		await click(mark);
		await el("[data-document-margin]:not([data-overlay]) [data-proposal-action='accept']");
		expect(q(toggle)?.getAttribute("aria-pressed")).toBe("true");
		await click("[data-proposal-action='accept']");
		await waitFor(() => expect(q("[data-next-change]")).toBeNull());
		expect(q("[data-document-margin]")?.style.width).toBe("260px");
		await click(toggle);
		expect(q("[data-document-margin]")).toBeNull();
		await agentEdit(backend, "middle line", "second line");
		await el(mark);
		await click(toggle);
		await el("[data-document-margin] [data-proposal]");
		await click(toggle);
		await el(mark);
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await el("[data-document-margin]:not([data-overlay]) [data-proposal-action='accept']");
		await click("[data-proposal-action='accept']");
		await waitFor(() => expect(q("[data-next-change]")).toBeNull());
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await field();
		expect(q("[data-document-margin]")).toBeNull();
	});

	it("opens beside pending proposals, excluding rejected edits kept for Undo", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await agentEdit(backend, "second", "middle");
		await el("[data-document-margin][data-overlay] [data-change-mark]");
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await el("[data-document-margin]:not([data-overlay]) [data-proposal]");
		await click("[data-proposal-action='reject']");
		await waitFor(() => expect(q("[data-next-change]")).toBeNull());
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await field();
		expect(q("[data-document-margin]")).toBeNull();
	});
	it.each(["notice", "history"])("says of the undo of an accepted proposal in a text only that it was undone: %s", async (way) => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await agentEdit(backend, "second", "middle");
		await click("[data-change-menu]");
		await click("[data-change-action='accept']");
		await el("[data-undo-decision]");
		expect(body(backend)).toContain("middle line");
		if (way === "notice") await click("[data-undo-decision]");
		else {
			await toggleHistory();
			await click("[data-recent-decisions] button[aria-label^='Undo']");
			// The one in the notice was for the same decision.
			await waitFor(() => expect(q("[data-undo-decision]")).toBeNull());
		}
		const words = way === "notice" ? "Undid 1." : "Undid the accepted change.";
		await waitFor(() => expect(q("[data-document-notice] span")?.textContent).toBe(words));
		expect(body(backend)).toContain("second line");
	});
	it("takes the message of a failed revert away when the next attempt succeeds, and no other message", async () => {
		for (const other of [undefined, "Pasting failed."]) {
			const backend = memory();
			const session = backend.client.open("doc");
			await waitFor(() => expect(session.connection.get().state).toBe("live"));
			backend.agent(ATLAS).edit("doc", [{ op: "replace", expected: "second line", text: "middle line" }]);
			await waitFor(() => expect(session.changes.get()).toHaveLength(1));
			const [change] = session.changes.get();
			const messages: { msg: string; tone: "info" | "error" }[] = [];
			const notify = (msg: string, tone: "info" | "error") => {
				const entry = { msg, tone };
				messages.push(entry);
				return () => {
					const idx = messages.indexOf(entry);
					if (idx >= 0) messages.splice(idx, 1);
				};
			};
			const revert = vi.spyOn(session, "revertChange").mockRejectedValueOnce(new Error("The server is away"));
			render(
				<ChangeNote
					change={change!}
					active
					primary
					readOnly={false}
					session={session}
					onReveal={() => {}}
					onHistory={() => {}}
					notify={notify}
				/>,
			);
			await click("[data-revert-change]");
			await waitFor(() => expect(messages.at(-1)?.msg).toBe("The change was not reverted: The server is away"));
			if (other) notify(other, "error");
			await click("[data-revert-change]");
			await waitFor(() => expect(body(backend)).toContain("second line"));
			expect(messages.map((m) => m.msg)).toEqual(other ? [other] : []);
			revert.mockRestore();
			session.close();
			cleanup();
		}
	});
	it("reverts one Direct change from History and keeps the other and the owner's own edit", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await agentEdit(backend, "first line stays", "first line moved");
		await agentEdit(backend, "third line is long", "third line is short");
		await act(async () => {
			fireEvent.change(area, { target: { value: `${area.value} Mine.` } });
		});
		await waitFor(() => expect(body(backend)).toContain("Mine."));
		expect(q("[data-next-change]")).toBeNull();
		expect(q("[data-document-change]")).toBeNull();
		await toggleHistory();
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(2));
		await act(async () => {
			fireEvent.click(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")[0]!);
		});
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(1));
		const text = body(backend);
		expect(text).toContain("Mine.");
		expect([text.includes("first line stays"), text.includes("third line is long")].filter(Boolean)).toHaveLength(1);
		expect(q("[data-next-change]")).toBeNull();
	});

	it("keeps overwritten Direct changes in History without Undo until the overwrite is undone, with zero margin cards", async () => {
		let live!: ModeProps;
		function Watch(props: ModeProps) {
			live = props;
			return <sampleMode.Canvas {...props} />;
		}
		const { backend } = mount("doc", { modes: { text: async () => ({ default: { ...sampleMode, Canvas: Watch } }) } });
		await field();
		await agentEdit(backend, "first line stays", "first line moved");
		await agentEdit(backend, "third line is long", "third line is short");
		const { session } = live;
		expect(q("[data-next-change]")).toBeNull();
		expect(q("[data-document-change]")).toBeNull();
		expect(live.shell.pending).toEqual([]);
		expect(live.shell.changes).toEqual([]);
		// Simulate the table host sending a fresh change record on the existing store.
		const store = session.changes as typeof session.changes & { set(items: AgentChange[]): void };
		const original = store.get();
		const replace = (count: number) =>
			act(async () => {
				store.set(original.map((item, i) => (i < count ? { ...item, replaced: true as const } : item)));
			});
		await toggleHistory();
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(2));
		await replace(1);
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(1));
		expect(q("[data-recent-decisions]")!.textContent).toContain("Replaced by you");
		await replace(2);
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(0));
		expect(q("[data-next-change], [data-change-menu], [data-document-change]")).toBeNull();
		await replace(0);
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(2));
		expect(q("[data-recent-decisions]")!.textContent).not.toContain("Replaced by you");
	});

	it("scopes the change menu to a chosen author and keeps late arrivals out of the decision", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await agentEdit(backend, "first line stays", "first line moved");
		await act(async () => {
			backend.agent(ECHO).edit("doc", [{ op: "replace", expected: "third line is long", text: "third line is short" }]);
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("2 proposals"));
		await click("[data-change-menu]");
		expect(q("[data-change-action='accept']")?.textContent).toContain("Accept all2");
		expect(q("[data-change-action='keep']")).toBeNull();
		const authors = [...document.querySelectorAll<HTMLElement>("[data-change-author]")];
		expect(authors.map((item) => item.textContent)).toEqual(["Atlas1", "Echo1"]);
		await agentEdit(backend, "second line", "middle line");
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("3 proposals"));
		await act(async () => {
			authors[0]!.focus();
			fireEvent.keyDown(authors[0]!, { key: "ArrowRight", code: "ArrowRight" });
		});
		await waitFor(() => expect(document.querySelectorAll("[data-change-action='accept']")).toHaveLength(2));
		const accept = document.querySelectorAll<HTMLElement>("[data-change-action='accept']")[1]!;
		expect(accept.textContent).toBe("Accept all1");
		await act(async () => {
			fireEvent.click(accept);
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("2 proposals"));
		const liveText = backend.authority("doc").doc.getText("body").toString();
		expect(liveText).toContain("first line moved");
		expect(liveText).toContain("second line");
		expect(liveText).toContain("third line is long");
	});

	it.each([1512, 1180])("steps from the focused card and keeps focus there across repeated shortcuts at %i", async (width) => {
		vi.stubGlobal("innerWidth", width);
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await agentEdit(backend, "first line stays", "first line moved");
		await agentEdit(backend, "second line", "middle line");
		await agentEdit(backend, "third line is long", "third line is short");
		await waitFor(() => expect(document.querySelectorAll("[data-note]")).toHaveLength(3));
		const ids = [...document.querySelectorAll<HTMLElement>("[data-note]")].map((n) => n.dataset.note);
		const origin = document.querySelectorAll<HTMLElement>("[data-change-mark],[data-reveal-change]")[1]!;
		await act(async () => origin.focus());
		for (const [key, index] of [
			["ArrowDown", 2],
			["ArrowDown", 0],
			["ArrowUp", 2],
			["ArrowUp", 1],
		] as const) {
			await act(async () => {
				fireEvent.keyDown(document.activeElement!, { key, altKey: true });
			});
			await waitFor(() => expect(document.activeElement?.closest<HTMLElement>("[data-note-card]")?.dataset.noteCard).toBe(ids[index]));
		}
	});

	it("shares one ordered margin and folds the cards through 1280 px", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await agentEdit(backend, "third line is long", "third line is short");
		await comment("second line", "Check this.");
		await agentEdit(backend, "first line stays", "first line moved");
		const cards = () => [
			...document.querySelectorAll("[data-document-notes] [data-document-thread], [data-document-notes] [data-proposal]"),
		];
		await waitFor(() => expect(cards()).toHaveLength(3));
		expect(cards()[1]!.hasAttribute("data-document-thread")).toBe(true);
		await act(async () => {
			vi.stubGlobal("innerWidth", 1280);
			fireEvent(window, new Event("resize"));
		});
		await waitFor(() => expect(document.querySelectorAll("[data-change-mark]")).toHaveLength(2));
		expect(document.querySelectorAll("[data-thread-mark]")).toHaveLength(1);
		expect(cards()).toHaveLength(0);
		await click("[data-next-change]");
		await el("[data-change-popover] [data-proposal-action='accept']");
		expect(q("[data-document-panel]")).toBeNull();
		await click("[data-document-panel-toggle='comments']");
		expect(q("[data-document-notes]")).toBeNull();
		await click("[data-next-change]");
		await el("[data-change-popover] [data-proposal-action='reject']");
	});

	it("previews an old version read-only and restores it, with the present state kept", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await toggleHistory();
		await click("[data-name-current-version]");
		const name = await el<HTMLInputElement>("[data-inline-rename]");
		await act(async () => {
			fireEvent.change(name, { target: { value: "Before" } });
			fireEvent.keyDown(name, { key: "Enter" });
		});
		const version = await waitFor(() => {
			const row = [...document.querySelectorAll("[data-document-version]")].find((item) => item.textContent?.includes("Before"));
			if (!row) throw new Error("the named version is not listed");
			return row.getAttribute("data-document-version")!;
		});
		await agentEdit(backend, "first line stays", "first line moved");
		await waitFor(async () => expect((await field()).value).toContain("moved"));

		await click(`[data-document-version='${version}'] [data-show-version]`);
		await el("[data-version-preview]");
		await click("[data-history-view='preview']");
		await waitFor(async () => {
			const old = await field();
			expect([old.value, old.readOnly]).toEqual([SOURCE, true]);
		});
		await click("[data-restore-version]");
		await el("[data-dialog='restore-version']");
		await act(async () => {
			fireEvent.click(
				[...document.querySelectorAll<HTMLButtonElement>("[data-dialog='restore-version'] button")].find(
					(button) => button.textContent === "Restore this version",
				)!,
			);
		});
		await waitFor(() => expect(body(backend)).toBe(SOURCE));
		await waitFor(() => expect(q("[data-version-preview]")).toBeNull());
		const { items } = await backend.client.open("doc").listVersions();
		expect(items.some((item) => item.kind === "restore")).toBe(true);
		await toggleHistory();
		// The words lead to what the restore replaced, not to what it brought back.
		const row = await waitFor(() => {
			const found = [...document.querySelectorAll("[data-document-version]")].find((item) =>
				item.textContent?.includes("Before a restore"),
			);
			if (!found) throw new Error("what was there before is not named");
			return found;
		});
		await click(`[data-document-version='${row.getAttribute("data-document-version")}'] [data-show-version]`);
		await click("[data-history-view='preview']");
		await waitFor(async () => expect((await field()).value).toContain("first line moved"));
	});
});

describe("Keys, agent, and connection", () => {
	it("answers the shortcuts only while something is selected, and hands the place to the agent", async () => {
		const { keysRef, asked } = mount("doc");
		await field();
		await waitFor(() => expect(keysRef.current.askAgent).toBeDefined());
		expect([keysRef.current.comment!(), keysRef.current.askAgent!()]).toEqual([false, false]);
		await select("second line");
		await act(async () => void keysRef.current.askAgent!());
		expect(asked).toHaveLength(1);
		expect(asked[0]).toMatchObject({
			kind: "document-selection",
			label: "Notes · Line 2",
			snippet: "second line",
			document: { id: "doc", type: "text" },
		});
		expect(asked[0]!.document!.anchors).toHaveLength(1);
		await act(async () => void keysRef.current.comment!());
		expect(q("[data-new-comment]")).not.toBeNull();
	});

	it("keeps edits made offline and sends them when the connection is back", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await act(async () => backend.setOnline(false));
		await waitFor(() => expect(q("[data-document-connection]")?.textContent).toMatch(/Offline|Reconnecting/));
		await act(async () => {
			fireEvent.change(area, { target: { value: `${SOURCE} Offline.` } });
		});
		await waitFor(() => expect(Number(q("[data-document-connection]")!.getAttribute("data-unsaved"))).toBeGreaterThan(0));
		expect(body(backend)).toBe(SOURCE);
		await act(async () => backend.setOnline(true));
		await waitFor(() => expect(body(backend)).toBe(`${SOURCE} Offline.`), { timeout: 5_000 });
		await waitFor(() => expect(q("[data-document-connection]")!.getAttribute("data-unsaved")).toBe("0"));
	});

	it("does not call an edit safe that is stored nowhere", () => {
		expect(connectionWords({ state: "reconnecting", unsavedUpdates: 2, persistedLocally: false })).toMatchObject({
			tone: "error",
			text: "Not saved: keep this tab open",
		});
		expect(connectionWords({ state: "offline", unsavedUpdates: 1, persistedLocally: true })).toMatchObject({
			tone: "warn",
			detail: expect.stringContaining("1 edit kept on this device"),
		});
		expect(connectionWords({ state: "live", unsavedUpdates: 0, persistedLocally: true }).text).toBe("");
		// Of typed text each key is stored, so it has no number. Without any there is nothing that was not saved.
		const gone = { state: "rejected", persistedLocally: true, error: new DocumentError("deleted", "Gone") } as const;
		expect([3, 0].map((unsavedUpdates) => connectionWords({ ...gone, unsavedUpdates }).text)).toEqual([
			"Edits not saved",
			"Deleted elsewhere",
		]);
	});

	it.each(["reconnecting", "offline"] as const)("says that edits are kept on this device while %s only when it can store them", (state) => {
		expect(connectionWords({ state, unsavedUpdates: 0, persistedLocally: true }).detail).toContain("kept on this device");
		const { detail } = connectionWords({ state, unsavedUpdates: 0, persistedLocally: false });
		expect(detail).toBe("This device cannot store edits. Keep this tab open until the connection is back.");
	});

	it("loses edits only when this device does not have them, also when the document was deleted", () => {
		const deleted = { state: "rejected", unsavedUpdates: 1, error: new DocumentError("deleted", "Gone") } as const;
		expect(losesEdits({ ...deleted, persistedLocally: true })).toBe(false);
		expect(losesEdits({ ...deleted, persistedLocally: false })).toBe(true);
		expect(losesEdits({ ...deleted, unsavedUpdates: 0, persistedLocally: false })).toBe(false);
	});
});

const mark = (id: string) => q(`[data-document-row='${id}'] [data-document-mark]`)?.textContent;
const rows = () => [...document.querySelectorAll("[data-document-row]")].map((row) => row.getAttribute("data-document-row"));

describe("The documents of this device", () => {
	const THREE = ["Alpha", "Beta", "Gamma"].map((title) => ({ id: title.toLowerCase(), type: "text", title, source: SOURCE }));
	const three = () => createMemoryDocuments({ modules: [sampleModule], seed: THREE });
	const visit = async (id: string, edit?: string) => {
		await click(`[data-open-document='${id}']`);
		const area = await field();
		await waitFor(() => expect(area.value).toContain(SOURCE));
		if (edit) {
			await act(async () => {
				fireEvent.change(area, { target: { value: `${area.value}${edit}` } });
			});
		}
		await click("[data-close-document]");
		await el("[data-documents-list]");
	};
	const button = (name: string) =>
		waitFor(() => {
			const found = [...document.querySelectorAll("button")].find((item) => item.textContent === name);
			if (!found) throw new Error(`no button "${name}"`);
			return found;
		});
	const search = (value: string) =>
		act(async () => {
			fireEvent.change(q("[data-search-documents]")!, { target: { value } });
		});

	it("lists them offline with the waiting ones first, and takes the mark away once the edits are sent without a view", async () => {
		const backend = three();
		mount(undefined, { backend });
		await visit("beta");
		await visit("alpha");
		await act(async () => backend.setOnline(false));
		await visit("beta", " Offline.");

		const message = await el("[data-documents-on-device]");
		expect(message.textContent).toContain("The server cannot be reached");
		expect(message.textContent).toContain("These are the documents on this device.");
		expect(q("[role='alert']")).toBeNull();
		await waitFor(() => expect(mark("beta")).toBe("Edits not saved"));
		// Gamma was never opened, so this device does not have it.
		expect(rows()).toEqual(["beta", "alpha"]);
		expect(mark("alpha")).toBeUndefined();

		await click("[data-open-document='beta']");
		await waitFor(async () => expect((await field()).value).toBe(`${SOURCE} Offline.`));
		await click("[data-close-document]");
		await el("[data-documents-on-device]");
		expect(body(backend, "beta")).toBe(SOURCE);

		await act(async () => backend.setOnline(true));
		await waitFor(() => expect(body(backend, "beta")).toBe(`${SOURCE} Offline.`));
		// At once, and not only when the list looks again after half a minute.
		await waitFor(() => expect(mark("beta")).toBeUndefined());
		await waitFor(() => expect(rows().toSorted()).toEqual(["alpha", "beta", "gamma"]));
		expect(q("[data-documents-on-device]")).toBeNull();
	});

	it("filters the local titles in an offline search, and keeps the list while it asks again", async () => {
		const backend = three();
		mount(undefined, { backend });
		await visit("alpha");
		await visit("beta");
		await act(async () => backend.setOnline(false));
		await visit("beta");
		await el("[data-documents-on-device]");
		await search("ALPH");
		await waitFor(() => expect(rows()).toEqual(["alpha"]));
		await search("gamma");
		await waitFor(() => expect(q("[data-documents-empty] h2")?.textContent).toBe('No document on this device is called "gamma"'));
		expect(q("[data-documents-on-device]")).not.toBeNull();

		// The answer is held back: the query is without data and without an error meanwhile.
		let fail: (error: Error) => void = () => {};
		const asked = vi.spyOn(backend.client, "list").mockImplementation(() => new Promise((_, reject) => (fail = reject)));
		await search("");
		await waitFor(() => expect(asked).toHaveBeenCalled());
		await act(async () => {
			fireEvent.click(await button("Try again"));
		});
		expect(q("[data-documents-on-device]")).not.toBeNull();
		await waitFor(() => expect(rows().toSorted()).toEqual(["alpha", "beta"]));
		await act(async () => fail(new DocumentError("unavailable", "Offline")));
	});

	it("says what the server answered when it could be reached", async () => {
		const backend = three();
		mount(undefined, { backend });
		await visit("alpha");
		vi.spyOn(backend.client, "list").mockRejectedValue(new DocumentError("internal" as never, "The server answered 500"));
		await visit("alpha");
		const message = await el("[data-documents-on-device]");
		expect(message.textContent).toContain("The server answered 500");
		expect(message.textContent).not.toContain("cannot be reached");
	});

	it("adds waiting documents that are not in the server's answer, each once, and names one without a summary", async () => {
		const server = three();
		const local = createMemoryLocalStore();
		const hOld = local.outbox.open(docAddress("doc_old"));
		await hOld.ready;
		await hOld.put(entryForItem("k", { command: { type: "thread.resolve", threadId: "t" } }));
		await hOld.close();
		const own = server.addClient({ local });
		vi.spyOn(own.client, "listLocal").mockResolvedValue([
			{ id: "doc_old", waiting: 1 },
			{ id: "alpha", summary: server.authority("alpha").summary(), waiting: 2 },
			// On a later page of the server's list, or deleted: the server decides.
			{ id: "page_2", summary: { ...server.authority("beta").summary(), id: "page_2" }, waiting: 0 },
		]);
		mount(undefined, { backend: { ...server, ...own } });
		await waitFor(() => expect(rows()).toHaveLength(4));
		expect(rows()[0]).toBe("doc_old");
		expect(rows().filter((id) => id === "alpha")).toHaveLength(1);
		expect(mark("alpha")).toBe("Edits not saved");
		const old = q<HTMLButtonElement>("[data-open-document='doc_old']")!;
		expect(old.textContent).toBe("UntitledEdits not saved");
		expect(old.disabled).toBe(false);
	});

	it("keeps a document that was deleted elsewhere until its edits are discarded", async () => {
		const server = three();
		const own = server.addClient();
		mount(undefined, { backend: { ...server, ...own } });
		await visit("alpha");
		await act(async () => own.setOnline(false));
		await visit("alpha", " Offline.");
		await act(async () => server.client.delete("alpha"));
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(mark("alpha")).toBe("Deleted elsewhere · Edits not saved"));

		await click("[data-open-document='alpha']");
		await el("[data-document-rejected]");
		const area = await field();
		expect([area.value, area.readOnly]).toEqual([`${SOURCE} Offline.`, true]);
		await click("[data-close-document]");
		await waitFor(() => expect(mark("alpha")).toBe("Deleted elsewhere · Edits not saved"));

		await click("[data-document-actions='beta']");
		await el("[data-delete-document]");
		expect(q("[data-discard-document]")).toBeNull();
		await pressEscape(q("[data-delete-document]")!);
		await waitFor(() => expect(q("[data-delete-document]")).toBeNull());

		await click("[data-document-actions='alpha']");
		await el("[data-discard-document]");
		expect(q("[data-delete-document]")).toBeNull();
		await click("[data-discard-document]");
		await waitFor(() => expect(document.body.textContent).toContain("Your edits that were never sent will be lost for good."));
		await act(async () => {
			fireEvent.click(await button("Cancel"));
		});
		expect((await own.client.listLocal()).map(({ id }) => id)).toContain("alpha");
		await click("[data-document-actions='alpha']");
		await click("[data-discard-document]");
		await act(async () => {
			fireEvent.click(await button("Discard"));
		});
		await waitFor(() => expect(rows()).not.toContain("alpha"));
		expect((await own.client.listLocal()).map(({ id }) => id)).not.toContain("alpha");
	});

	it("says that this device cannot list its documents, beside the server's list and without it", async () => {
		const backend = three();
		vi.spyOn(backend.client, "listLocal").mockRejectedValue(new Error("Storage is broken"));
		mount(undefined, { backend });
		expect((await el("[data-local-list-failed]")).textContent).toContain("Storage is broken");
		await waitFor(() => expect(rows()).toHaveLength(3));
		cleanup();
		backend.setOnline(false);
		mount(undefined, { backend });
		await waitFor(() => expect(document.body.textContent).toContain("The documents could not be loaded"));
		expect(q("[data-local-list-failed]")).not.toBeNull();
	});
});

const versions = () => [...document.querySelectorAll("[data-document-version]")].map((row) => row.getAttribute("data-document-version")!);
const type = async (selector: string, text: string) => {
	const input = await el<HTMLTextAreaElement>(selector);
	await act(async () => {
		fireEvent.change(input, { target: { value: text } });
	});
	return input;
};
const pressEscape = (target: Element) =>
	act(async () => {
		fireEvent.keyDown(target, { key: "Escape" });
	});

describe("While others work on the document", () => {
	it("keeps the focus, the caret, and the docked agent when an agent edit arrives", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		const at = SOURCE.indexOf("third");
		await act(async () => {
			area.focus();
			area.setSelectionRange(at, at);
			fireEvent.select(area);
		});
		await agentEdit(backend, "The first line", "A new beginning.\nThe first line");
		await waitFor(() => expect(area.value).toContain("A new beginning."));
		expect(document.activeElement).toBe(area);
		expect(area.value.slice(area.selectionStart)).toMatch(/^third/);
		expect(await field()).toBe(area);
		expect(q("[data-docked]")!.getAttribute("data-docked")).toBe("n1:echo");
	});

	it("does not write over an agent edit that arrives during a composition", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await act(async () => {
			area.focus();
			fireEvent.compositionStart(area);
			fireEvent.input(area, { target: { value: `ni${SOURCE}` }, isComposing: true });
		});
		await agentEdit(backend, "third line is long", "third line is short");
		await act(async () => {
			fireEvent.input(area, { target: { value: `你${SOURCE}` }, isComposing: true });
			fireEvent.compositionEnd(area);
		});
		await waitFor(() => expect(body(backend)).toBe(`你${SOURCE.replace("is long", "is short")}`));
		await waitFor(() => expect(area.value).toBe(body(backend)));
	});

	it("attaches a comment again when the deleted text comes back", async () => {
		mount("doc");
		await comment("second line", "Too vague.");
		const area = await field();
		await act(async () => {
			fireEvent.change(area, { target: { value: SOURCE.replace("The second line will change.\n", "") } });
		});
		await el("[data-detached]");
		await act(async () => {
			fireEvent.change(area, { target: { value: SOURCE } });
		});
		await waitFor(() => expect(q("[data-detached]")).toBeNull());
		expect(q<HTMLButtonElement>("[data-reveal-thread]")!.disabled).toBe(false);
	});

	it("goes read-only when the document is deleted elsewhere, and closes without a question: this device keeps the edits", async () => {
		const { backend } = mount("doc");
		const other = backend.addClient();
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await select("first line");
		await click("[data-comment-selection]");
		const input = await type("[data-new-comment] textarea", "Half written");
		await act(async () => backend.setOnline(false));
		await act(async () => {
			fireEvent.change(area, { target: { value: `${SOURCE} Offline.` } });
		});
		await act(async () => other.client.delete("doc"));
		await act(async () => backend.setOnline(true));
		await el("[data-document-rejected]");
		expect(area.readOnly).toBe(true);
		expect(area.value).toContain("Offline.");
		expect(q("[data-document-rejected]")!.textContent).toContain("does not exist. You can still read");
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" });
		});
		// The field gives way to the list, which has its text.
		expect(q("[data-new-comment]")).toBeNull();
		expect(q("[data-left]")!.textContent).toContain("Comment on “first line” · Not postedHalf written");
		// Typed text has no number, so the title gives none, as the list below.
		expect(q("[data-document-connection]")!.textContent).toBe("Edits not saved");

		expect(q("[data-document-rejected]")!.textContent).toContain("stay here until you discard them");
		await click("[data-close-document]");
		await el("[data-documents-list]");
		expect(q("[data-edits-at-risk]")).toBeNull();
		await waitFor(() => expect(mark("doc")).toBe("Deleted elsewhere · Edits not saved"));
	});

	it("has the edits made offline after the document was closed and opened again", async () => {
		const { backend } = mount("doc");
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await act(async () => backend.setOnline(false));
		await act(async () => {
			fireEvent.change(area, { target: { value: `${SOURCE} Offline.` } });
		});
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await act(async () => backend.setOnline(true));
		// The document that was left saves them by itself, and the list, asked for while offline, loads again.
		await waitFor(() => expect(body(backend)).toBe(`${SOURCE} Offline.`));
		await click("[data-open-document='doc']");
		await waitFor(async () => expect((await field()).value).toBe(`${SOURCE} Offline.`));
		await waitFor(() => expect(body(backend)).toBe(`${SOURCE} Offline.`));
	});

	it("says why the server refused a comment", async () => {
		const { backend } = mount("doc");
		await comment("first line", "Fine.");
		const { DOCUMENT_LIMITS } = await import("@pika/documents");
		const reply = await type("[data-document-thread] textarea", "长".repeat(DOCUMENT_LIMITS.commentBytes / 2));
		await act(async () => {
			fireEvent.keyDown(reply, { key: "Enter" });
		});
		expect(document.querySelectorAll("[data-thread-message]")).toHaveLength(1);
		expect(q("[data-document-thread] [role='alert']")!.textContent).toContain("at most 16 KB");
		// What this side does not check, the server does.
		await act(async () => backend.pause());
		await type("[data-document-thread] textarea", "Late reply");
		await act(async () => {
			fireEvent.keyDown(reply, { key: "Enter" });
		});
		const id = q("[data-document-thread]")!.getAttribute("data-document-thread")!;
		backend.authority("doc").execute({ type: "thread.delete", threadId: id });
		await act(async () => backend.resume());
		expect((await el("[data-refused-edit]")).textContent).toContain("Late reply");
		// The list says it, so no message does.
		expect(q("[data-document-notice]")).toBeNull();
	});

	it("takes the message of a failed export away with the next attempt, and no other message", async () => {
		let end: { ok(): void; fail(error: Error): void };
		const run = () => new Promise<void>((ok, fail) => (end = { ok, fail }));
		let shell!: ModeProps["shell"];
		const Canvas = (props: ModeProps) => {
			shell = props.shell;
			return <sampleMode.Canvas {...props} />;
		};
		mount("doc", { modes: { text: async () => ({ default: { ...sampleMode, Canvas, exports: [{ id: "pdf", label: "PDF", run }] } }) } });
		const start = async () => {
			await click("[data-document-menu]");
			await click("[data-export-document='pdf']");
		};
		await start();
		await act(async () => end.fail(new Error("there is no PDF")));
		expect(q("[data-document-notice='error']")!.textContent).toContain("The export failed: there is no PDF");
		await start();
		expect(q("[data-document-notice]")).toBeNull();
		await act(async () => end.ok());
		expect(q("[data-document-notice]")).toBeNull();
		await act(async () => shell.notify("Something else.", "error"));
		await start();
		expect(q("[data-document-notice]")!.textContent).toContain("Something else.");
	});
});

describe("Edits stored neither on the server nor on this device", () => {
	/** The device stores nothing, as with a full disk; the first failure is known only after a while. */
	function mountUnstorable() {
		const server = memory();
		const mem = createMemoryDevice("full");
		const local = createMemoryLocalStore({
			...mem,
			casWrite: () => new Promise((_, reject) => setTimeout(() => reject(new Error("Quota")), 20)),
		});
		const own = server.addClient({ local });
		mount("doc", { backend: { ...server, ...own } });
		return { server, own };
	}
	const writeOffline = async (own: { setOnline(online: boolean): void }) => {
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		await act(async () => own.setOnline(false));
		await act(async () => {
			fireEvent.change(area, { target: { value: `${SOURCE} Offline.` } });
		});
	};
	const asksBeforeUnload = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
	const tryAgain = async () => {
		await act(async () => {
			fireEvent.click(await waitFor(() => [...document.querySelectorAll("button")].find((item) => item.textContent === "Try again")!));
		});
	};

	it("gives them back however the document was left, and says so in the list", async () => {
		const { server, own } = mountUnstorable();
		await writeOffline(own);
		// Before the device has said that it could not store them.
		await click("[data-leave]");
		const warning = await el("[data-edits-at-risk='doc']");
		expect(warning.textContent).toContain('"Notes" is not saved');
		expect(asksBeforeUnload()).toBe(true);
		await act(async () => {
			fireEvent.click(warning.querySelector("button")!);
		});
		expect((await field()).value).toBe(`${SOURCE} Offline.`);
		expect(body(server)).toBe(SOURCE);
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(body(server)).toBe(`${SOURCE} Offline.`));
	});

	it("asks before they are thrown away also when the document was deleted elsewhere", async () => {
		const { server, own } = mountUnstorable();
		await writeOffline(own);
		await act(async () => server.client.delete("doc"));
		await act(async () => own.setOnline(true));
		const refused = await el("[data-document-rejected]");
		await waitFor(() => expect(refused.textContent).not.toContain("stay here"));
		await click("[data-close-document]");
		await waitFor(() => expect(document.body.textContent).toContain("1 edit is stored neither on the server nor on this device."));
		expect(q("[data-document-canvas]")).not.toBeNull();
		await act(async () => {
			fireEvent.click([...document.querySelectorAll("button")].find((item) => item.textContent === "Close and lose edits")!);
		});
		await el("[data-documents-list]");
		expect(asksBeforeUnload()).toBe(false);
	});

	it("saves them after the document was left, and then lets go of it", async () => {
		const { server, own } = mountUnstorable();
		await writeOffline(own);
		await click("[data-leave]");
		await el("[data-edits-at-risk='doc']");
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(body(server)).toBe(`${SOURCE} Offline.`));
		await waitFor(() => expect(q("[data-edits-at-risk]")).toBeNull());
		expect(asksBeforeUnload()).toBe(false);
	});

	it.each([1_512, 1_180])("throws them away when the owner says so, in a window of %ipx", async (width) => {
		// In the narrow one the way back is there again, because it asks first.
		vi.stubGlobal("innerWidth", width);
		const { server, own } = mountUnstorable();
		await writeOffline(own);
		await waitFor(() => expect(q("[data-document-connection]")!.textContent).toContain("Not saved"));
		await click("[data-close-document]");
		await act(async () => {
			fireEvent.click(
				await waitFor(() => [...document.querySelectorAll("button")].find((item) => item.textContent === "Close and lose edits")!),
			);
		});
		await el("[data-documents-list]");
		expect(q("[data-edits-at-risk]")).toBeNull();
		expect(asksBeforeUnload()).toBe(false);
		await act(async () => own.setOnline(true));
		await tryAgain();
		await click("[data-open-document='doc']");
		await waitFor(async () => expect((await field()).value).toBe(SOURCE));
		expect(body(server)).toBe(SOURCE);
	});
});

describe("Versions", () => {
	async function withVersions() {
		const backend = memory();
		const opened: DocumentSession[] = [];
		const closed: DocumentSession[] = [];
		const gates = new Map<string, () => void>();
		const { open } = backend.client;
		backend.client.open = (id) => {
			const session = open(id);
			const openVersion = session.openVersion.bind(session);
			session.openVersion = async (version) => {
				const old = await openVersion(version);
				await new Promise<void>((resolve) => gates.set(version, resolve));
				opened.push(old);
				const close = old.close.bind(old);
				old.close = () => {
					closed.push(old);
					close();
				};
				return old;
			};
			return session;
		};
		mount("doc", { backend });
		const area = await field();
		await waitFor(() => expect(area.value).toBe(SOURCE));
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await other.createVersion("One");
		await other.createVersion("Two");
		other.close();
		await toggleHistory();
		await waitFor(() => expect(versions().length).toBeGreaterThan(1));
		const [a, b] = versions() as [string, string];
		const arrive = async (id: string) => {
			await waitFor(() => expect(gates.has(id)).toBe(true));
			await act(async () => gates.get(id)!());
			gates.delete(id);
		};
		const show = async (id: string) => {
			if (!q("[data-document-history]")) await toggleHistory();
			await click(`[data-document-version='${id}'] [data-show-version]`);
		};
		return { a, b, arrive, show, opened, closed };
	}
	const shown = () => q("[data-version-preview]")?.getAttribute("data-version-preview");

	it("shows the version clicked last, whatever arrives first, and closes the others", async () => {
		const { a, b, arrive, show, opened, closed } = await withVersions();
		await show(a);
		await show(b);
		await arrive(b);
		expect(shown()).toBe(b);
		await arrive(a);
		expect(shown()).toBe(b);
		// Back to the version still on screen, while another one loads.
		await show(a);
		await click("[data-history-view='preview']");
		expect(q<HTMLButtonElement>("[data-restore-version]")!.disabled).toBe(true);
		await show(b);
		await arrive(a);
		await arrive(b);
		expect(shown()).toBe(b);
		await click("[data-close-version]");
		expect(shown()).toBeUndefined();
		expect(closed).toHaveLength(opened.length);
	});

	it("closes a version that arrives after the document was closed", async () => {
		const { a, arrive, show, opened, closed } = await withVersions();
		await show(a);
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await arrive(a);
		expect([opened.length, closed.length]).toEqual([1, 1]);
	});

	it("puts the panel away where it would lie over the version", async () => {
		const { a, arrive, show } = await withVersions();
		vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(320);
		await show(a);
		await arrive(a);
		expect(shown()).toBe(a);
		expect(q("[data-document-panel]")).toBeNull();
	});

	it("does not take a selection in an old version for one in the document", async () => {
		const { a, arrive, show } = await withVersions();
		await show(a);
		await arrive(a);
		await click("[data-history-view='preview']");
		await select("second line");
		await click("[data-close-version]");
		expect(q("[data-comment-selection]")).toBeNull();
	});
});

/** Shows the actions on its selection itself, as a table does for its cells. */
function OwnActions({ session, shell }: ModeProps) {
	const { setSelection } = shell;
	const inner = useMemo(
		() => ({ ...shell, setSelection: (next: ModeSelection | null) => setSelection(next && { ...next, ownActions: true }) }),
		[shell, setSelection],
	);
	return (
		<>
			<sampleMode.Canvas session={session} shell={inner} />
			{shell.startComment && <button type="button" data-own-comment="" onClick={shell.startComment} />}
			{shell.askAboutSelection && <button type="button" data-own-ask="" onClick={shell.askAboutSelection} />}
		</>
	);
}

it.each([true, false])("keeps the bar above a tall chart clear of the first change marker at 1180 (overlay %s)", (overlay) => {
	vi.stubGlobal("innerWidth", 1180);
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		if (this.matches("[data-document-canvas-area]")) return new DOMRect(312, 44, 868, 608);
		if (this.matches("[data-document-canvas]")) return new DOMRect(312, 44, overlay ? 868 : 820, 608);
		if (this.matches("[data-note-mark]")) return new DOMRect(1140, 56, 30, 24);
		return new DOMRect(0, 0, 252, 34);
	});
	const anchor = { kind: "element", data: { el: "chart" }, label: "Chart", quote: "" };
	const selection = { ...anchor, anchor, rect: () => new DOMRect(920, 92, 160, 555), avoid: () => [] };
	render(
		<div data-document-canvas-area="" data-note-edge={overlay ? 48 : undefined}>
			<div data-document-canvas="slides" />
			<div data-document-margin="" data-overlay={overlay ? "" : undefined}>
				<button type="button" data-note-mark="change">
					1
				</button>
			</div>
			<SelectionActions selection={selection} revision={1} canComment onComment={() => {}} onAsk={() => {}} />
		</div>,
	);
	const bar = q("[data-document-floating]")!;
	const rect = bar.getBoundingClientRect();
	expect(parseFloat(bar.style.top) + rect.height).toBeLessThanOrEqual(selection.rect().top);
	expect(parseFloat(bar.style.left) + rect.width).toBeLessThanOrEqual(q("[data-note-mark]")!.getBoundingClientRect().left);
});

it("floats no actions at a selection whose mode shows them, and lets the mode start both", async () => {
	const { backend, asked, keysRef } = mount("doc", { modes: { text: async () => ({ default: { ...sampleMode, Canvas: OwnActions } }) } });
	await select("first line");
	await waitFor(() => expect(keysRef.current.comment).toBeDefined());
	expect(q("[data-document-floating]")).toBeNull();
	await click("[data-own-ask]");
	expect(asked).toHaveLength(1);
	await click("[data-own-comment]");
	expect(q("[data-document-floating] [data-new-comment]")).not.toBeNull();
	await pressEscape(q("[data-new-comment] textarea")!);
	expect(q("[data-document-floating]")).toBeNull();
	await act(async () => void (await backend.addClient().client.delete("doc")));
	await el("[data-document-rejected]");
	expect([q("[data-own-comment]"), q("[data-own-ask]") !== null]).toEqual([null, true]);
});

describe("Comment drafts and receivers", () => {
	const draftText = async () => (await el<HTMLTextAreaElement>("[data-new-comment] textarea")).value;
	const start = async (quote: string) => {
		await select(quote);
		await click("[data-comment-selection]");
	};

	it("gives a cancelled draft back at its own place only", async () => {
		const { backend, keysRef } = mount("doc");
		await start("first line");
		await pressEscape(await type("[data-new-comment] textarea", "About the first"));
		await start("second line");
		expect(await draftText()).toBe("");
		await type("[data-new-comment] textarea", "About the second");
		// The shortcut moves an open field to another place.
		await select("third line");
		await act(async () => void keysRef.current.comment!());
		expect(await draftText()).toBe("");
		await pressEscape(q("[data-new-comment] textarea")!);
		await agentEdit(backend, "The first", "Now the first");
		await start("first line");
		expect(await draftText()).toBe("About the first");
		await act(async () => {
			fireEvent.keyDown(q("[data-new-comment] textarea")!, { key: "Enter" });
		});
		// What was just commented on is not covered again until it is selected anew.
		expect(q("[data-comment-selection]")).toBeNull();
		const area = await field();
		await act(async () => {
			area.setSelectionRange(0, 0);
			fireEvent.select(area);
		});
		await start("first line");
		expect(await draftText()).toBe("");
		await pressEscape(q("[data-new-comment] textarea")!);
		await start("second line");
		expect(await draftText()).toBe("About the second");
	});

	it("does not carry a draft into another document", async () => {
		const backend = createMemoryDocuments({
			modules: [sampleModule],
			seed: ["doc", "two"].map((id) => ({ id, type: "text", title: id, source: SOURCE })),
		});
		mount("doc", { backend });
		await start("first line");
		await pressEscape(await type("[data-new-comment] textarea", "Only for the first document"));
		await click("[data-close-document]");
		await click("[data-open-document='two']");
		await start("first line");
		expect(await draftText()).toBe("");
	});

	it("says that the receiver's node may not use documents, and sends nothing before the owner allows it", async () => {
		const allow = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("no answer")).mockResolvedValue(undefined);
		// Atlas is the last editor and not connected; Echo is connected and may use documents.
		const missingAccess: DocumentAgents["missingAccess"] = (agent) =>
			agent.sessionId === ATLAS.sessionId ? { nodeName: "studio", allow } : undefined;
		const { backend } = mount("doc", { targets: [TARGETS[1]!], missingAccess });
		await agentEdit(backend, "third line is long", "third line is short");
		await comment("first line", "Say which release.");
		await waitFor(() => expect(q("[data-comment-receiver]")!.textContent).toContain("Atlas"));
		expect(q("[data-comment-batch] [data-missing-document-access]")!.textContent).toContain("Agents on studio cannot use documents yet.");
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(true);
		await click("[data-allow-documents]");
		await waitFor(() => expect(document.body.textContent).toContain("Could not allow documents for studio: no answer"));
		expect(q("[data-missing-document-access]")).not.toBeNull();
		await click("[data-allow-documents]");
		expect(allow).toHaveBeenCalledTimes(2);
		expect(backend.announcements).toEqual([]);

		await click("[data-comment-receiver]");
		const awayOption = await el(`[data-comment-receiver-option='away:${ATLAS.sessionId}']`);
		expect(awayOption.textContent).toContain("No document access");
		expect(awayOption.textContent).toContain("Allow documents on studio");
		await click("[data-comment-receiver-option='n1:echo']");
		await waitFor(() => expect(q("[data-comment-batch] [data-missing-document-access]")).toBeNull());
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(false);
	});

	it("offers to allow the node instead of sending a stored batch again", async () => {
		let missing = false;
		const { backend } = mount("doc", { missingAccess: () => (missing ? { nodeName: "studio", allow: async () => {} } : undefined) });
		await comment("first line", "Say which release.");
		backend.agentsReachable = false;
		missing = true;
		await click("[data-send-comments]");
		const state = await el("[data-batch-state='stored']");
		expect(state.parentElement!.querySelector("[data-missing-document-access]")).not.toBeNull();
		expect(q("[data-announce-batch]")).toBeNull();
	});

	it("lists a receiver that may not read documents with the reason, and never picks it", async () => {
		const cloud: DocumentAgentTarget = {
			id: "n1:echo",
			label: "Cloud",
			ref: { sessionId: "c", name: "Cloud", conversationId: "c" },
			disabledReason: "Used web search",
		};
		mount("doc", { targets: [cloud, TARGETS[0]!] });
		await comment("first line", "Say which release.");
		// The docked session, `n1:echo`, would be the default.
		expect(q("[data-comment-receiver]")!.textContent).toContain("Choose an agent");
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(true);
		await click("[data-comment-receiver]");
		const option = await el("[data-comment-receiver-option='n1:echo']");
		expect(option.hasAttribute("data-disabled")).toBe(true);
		expect(option.textContent).toContain("Used web search");
		await act(async () => {
			fireEvent.click(option);
		});
		expect(q("[data-comment-receiver]")!.textContent).toContain("Choose an agent");
		await click("[data-comment-receiver-option='n1:atlas']");
		await waitFor(() => expect(q("[data-comment-receiver]")!.textContent).toContain("Atlas"));
	});

	it("disables an agent on a node without document tools, links to that machine in Settings, and keeps the comment sendable", async () => {
		const openSettings = vi.fn();
		const oldTarget: DocumentAgentTarget = {
			id: "n-old:nova",
			label: "Nova",
			detail: "old-box",
			ref: { sessionId: "sess-nova", name: "Nova", nodeId: "n-old", agentId: "nova" },
			disabledReason: "Update pika-node on old-box to use documents",
			updateRequired: { nodeId: "n-old", nodeName: "old-box", openSettings },
		};
		const { backend } = mount("doc", { targets: [oldTarget, TARGETS[0]!] });
		await comment("first line", "Keep this comment safe.");
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(true);
		const inlineHint = await el("[data-comment-batch] [data-update-node-documents='n-old']");
		expect(inlineHint.textContent).toContain("Update pika-node on old-box to use documents");
		await click("[data-comment-batch] [data-open-node-settings='n-old']");
		expect(openSettings).toHaveBeenCalledTimes(1);

		await click("[data-comment-receiver]");
		const option = await el("[data-comment-receiver-option='n-old:nova']");
		expect(option.hasAttribute("data-disabled")).toBe(true);
		expect(option.textContent).toContain("Update pika-node on old-box to use documents");
		await act(async () => {
			fireEvent.click(option);
		});
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(true);

		const settingsItem = await el("[data-open-node-settings-menu='n-old']");
		expect(settingsItem.textContent).toContain("Open old-box in Settings");
		await click("[data-open-node-settings-menu='n-old']");
		expect(openSettings).toHaveBeenCalledTimes(2);
		// Written comment stayed intact and can now be sent to another capable agent.
		expect(document.body.textContent).toContain("Keep this comment safe.");

		await click("[data-comment-receiver]");
		await click("[data-comment-receiver-option='n1:atlas']");
		await waitFor(() => expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(false));
		await click("[data-send-comments]");
		await waitFor(() => expect(backend.announcements.length).toBe(1));
		expect(backend.announcements[0]!.to.agentId).toBe(ATLAS.agentId);
	});

	it("keeps a written comment sendable once an outdated node updates and gains document tools", async () => {
		const openSettings = vi.fn();
		const oldTarget: DocumentAgentTarget = {
			id: "n-old:nova",
			label: "Nova",
			detail: "old-box",
			ref: { sessionId: "sess-nova", name: "Nova", nodeId: "n-old", agentId: "nova" },
			disabledReason: "Update pika-node on old-box to use documents",
			updateRequired: { nodeId: "n-old", nodeName: "old-box", openSettings },
		};
		const updatedTarget: DocumentAgentTarget = {
			id: "n-old:nova",
			label: "Nova",
			detail: "old-box",
			ref: { sessionId: "sess-nova", name: "Nova", nodeId: "n-old", agentId: "nova" },
		};
		const backend = memory();
		const keysRef: RefObject<DocumentKeys> = { current: {} };
		const asked: (SurfaceContextChip | null)[] = [];
		let setTargets!: (targets: readonly DocumentAgentTarget[]) => void;
		function Updating() {
			const [targets, set] = useState<readonly DocumentAgentTarget[]>([oldTarget]);
			setTargets = set;
			return <Harness backend={backend} keysRef={keysRef} asked={asked} start="doc" targets={targets} />;
		}
		renderWithApi(<Updating />, (async () => new Response("{}")) as typeof fetch);
		await comment("first line", "Send after update.");
		expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(true);
		expect((await el("[data-update-node-documents='n-old']")).textContent).toContain("Update pika-node on old-box to use documents");

		act(() => setTargets([updatedTarget]));
		await click("[data-comment-receiver]");
		await click("[data-comment-receiver-option='n-old:nova']");
		await waitFor(() => expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(false));
		await click("[data-send-comments]");
		await waitFor(() => expect(backend.announcements.length).toBe(1));
		expect(backend.announcements[0]!.to.agentId).toBe("nova");
	});

	it("offers to update the node instead of sending a stored batch again, and shows the notice above a docked outdated node", async () => {
		const openSettings = vi.fn();
		let outdated = false;
		const update = { nodeId: "n1", nodeName: "old-box", openSettings };
		const { backend } = mount("doc", {
			updateRequired: () => (outdated ? update : undefined),
			dockUpdate: update,
		});
		const dockNotice = await el("[data-dock-update]");
		expect(dockNotice.textContent).toContain("Update pika-node on old-box to use documents");
		await click("[data-dock-update] [data-open-node-settings='n1']");
		expect(openSettings).toHaveBeenCalledTimes(1);

		await comment("first line", "Say which release.");
		backend.agentsReachable = false;
		outdated = true;
		await click("[data-send-comments]");
		const state = await el("[data-batch-state='stored']");
		expect(state.parentElement!.querySelector("[data-update-node-documents='n1']")).not.toBeNull();
		expect(q("[data-announce-batch]")).toBeNull();
	});

	it("keeps the way to Settings for an outdated machine in the same menu as a new agent on another machine", async () => {
		const openSettings = vi.fn();
		const spawned: AgentRef = { sessionId: "ses_new", name: "studio", nodeId: "n1", agentId: "ag_new" };
		const start = vi.fn<() => Promise<AgentRef>>().mockResolvedValue(spawned);
		const outdated: DocumentAgentTarget = {
			id: "n-old:nova",
			label: "Nova",
			detail: "old-box",
			ref: { sessionId: "sess-nova", name: "Nova", nodeId: "n-old", agentId: "nova" },
			disabledReason: "Update pika-node on old-box to use documents",
			updateRequired: { nodeId: "n-old", nodeName: "old-box", openSettings },
		};
		const { backend } = mount("doc", { targets: [outdated], newAgentMachines: [{ nodeId: "n1", name: "studio", start }] });
		await comment("first line", "For the new one.");
		expect(q("[data-send-comments]")!.textContent).toBe("Send to new agent on studio");
		await click("[data-comment-receiver]");
		expect((await el("[data-comment-receiver-option='n-old:nova']")).hasAttribute("data-disabled")).toBe(true);
		expect(q("[data-comment-receiver-option='new:n1']")).not.toBeNull();
		await click("[data-open-node-settings-menu='n-old']");
		expect(openSettings).toHaveBeenCalledTimes(1);
		await click("[data-send-comments]");
		await waitFor(() => expect(backend.announcements).toHaveLength(1));
		expect(backend.announcements[0]!.to).toEqual(spawned);
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("offers to start a new agent on a machine that may use documents when no session exists, and sends the comments in one step", async () => {
		const spawned: AgentRef = { sessionId: "ses_new", name: "studio", nodeId: "n1", agentId: "ag_new" };
		const startStudio = vi.fn<() => Promise<AgentRef>>().mockResolvedValue(spawned);
		const startLaptop = vi
			.fn<() => Promise<AgentRef>>()
			.mockResolvedValue({ sessionId: "ses_lap", name: "laptop", nodeId: "n2", agentId: "ag_lap" });
		const { backend } = mount("doc", {
			targets: [],
			newAgentMachines: [
				{ nodeId: "n1", name: "studio", start: startStudio },
				{ nodeId: "n2", name: "laptop", start: startLaptop },
			],
		});
		await comment("first line", "Tighten the opening.");
		const sendButton = q<HTMLButtonElement>("[data-send-comments]")!;
		expect(sendButton.disabled).toBe(false);
		expect(sendButton.textContent).toBe("Send to new agent on studio");

		// Multiple eligible machines can be switched in the receiver menu before sending.
		await click("[data-comment-receiver]");
		await click("[data-comment-receiver-option='new:n2']");
		expect(q<HTMLButtonElement>("[data-send-comments]")!.textContent).toBe("Send to new agent on laptop");
		await click("[data-comment-receiver]");
		await click("[data-comment-receiver-option='new:n1']");

		await click("[data-send-comments]");
		await waitFor(() => expect(backend.announcements).toHaveLength(1));
		expect(startStudio).toHaveBeenCalledTimes(1);
		expect(startLaptop).not.toHaveBeenCalled();
		expect(backend.authority("doc").batches()).toMatchObject([{ to: spawned, delivery: "announced" }]);
		expect(q("[data-batch-state='announced']")!.textContent).toContain("Sent to studio");
	});

	it("names an agent on cards, comments, proposals, and history with the workspace session label and puts the full name in the tooltip", async () => {
		const fullLabel = "Update the Driver name and add a pickup checklist";
		const staleRef: AgentRef = { sessionId: "ses_724e0b81", name: "Agent ses_724", nodeId: "n1" };
		const liveTarget: DocumentAgentTarget = {
			id: "n1:ag_724",
			label: fullLabel,
			ref: { sessionId: "ses_724e0b81", name: fullLabel, nodeId: "n1", agentId: "ag_724" },
		};
		const { backend } = mount("doc", { targets: [liveTarget] });
		await field();
		await enableReview();
		await act(async () => {
			backend.agent(staleRef).edit("doc", [{ op: "replace", expected: "first line", text: "updated line" }], { changeId: "chg_live" });
		});
		await click("[data-next-change]");
		const card = await el("[data-proposal]");
		const nameEl = card.querySelector("[data-author-name]")!;
		expect(nameEl).not.toBeNull();
		expect(nameEl.textContent).toBe(fullLabel);
		expect(nameEl.getAttribute("data-tip")).toBe(fullLabel);

		// Comment reply from the same stale ref also resolves to the workspace label with tooltip.
		await comment("first line", "Check this.");
		const threadId = backend.authority("doc").threads()[0]!.id;
		await act(async () => {
			backend.agent(staleRef).reply("doc", threadId, "Checked.");
		});
		const replyMsg = await el(`[data-document-thread='${threadId}']`);
		const replyAuthor = [...replyMsg.querySelectorAll("[data-author-name]")].find((node) => node.textContent === fullLabel);
		expect(replyAuthor).toBeDefined();
		expect(replyAuthor!.getAttribute("data-tip")).toBe(fullLabel);
	});
});

/** The sample mode with a place for notes and changes in the text, which a second view, "split", does not have. */
function notesMode() {
	/** The changes that the shell asked the view to show, and those the view says it has no place for. */
	const shown: string[] = [];
	const unplaced = new Set<string>();
	let show: (split: boolean) => void = () => {};
	const { Canvas } = sampleMode;
	function View({ session, shell, host }: ModeProps & { host: boolean }) {
		const place = useRef<HTMLDivElement>(null);
		const { bind } = shell;
		const withHost = useMemo(
			() => ({
				...shell,
				bind: (handle: ModeHandle) =>
					bind(
						host
							? {
									...handle,
									rectOf: (anchor) => new DOMRect(0, anchor.quote?.includes("third") ? 96 : 12, 50, 20),
									notesHost: place.current!,
									changePlaces: () =>
										new Map([
											...shell.pending.map(
												(c) => [c.id, { inline: c.anchors.length > 0 && !unplaced.has(c.id), order: Number.MAX_VALUE }] as const,
											),
											...(shell.review?.groups ?? []).flatMap((g) =>
												g.edits.map((e) => [e.id, { inline: !!e.anchor && !unplaced.has(e.id), order: Number.MAX_VALUE }] as const),
											),
										]),
									revealChange: (id) => {
										shown.push(id);
										return !unplaced.has(id);
									},
								}
							: handle,
					),
			}),
			[bind, host, shell],
		);
		return (
			<div data-view={host ? "rich" : "split"}>
				<Canvas session={session} shell={withHost} />
				<div ref={place} data-host="" />
			</div>
		);
	}
	const mode: DocumentMode = {
		...sampleMode,
		Canvas: function Views(props) {
			const [split, setSplit] = useState(false);
			useEffect(() => {
				show = setSplit;
			}, []);
			return <View key={String(split)} {...props} host={!split} />;
		},
	};
	return {
		modes: { text: async () => ({ default: mode }) } satisfies ModeLoaders,
		split: (on: boolean) => act(async () => show(on)),
		shown,
		unplaced,
	};
}

describe("Notes beside the text", () => {
	const strip = () =>
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-host]") ? 28 : 1_200;
		});
	const reply = (backend: MemoryDocuments, text: string) =>
		act(async () => {
			const [thread] = backend.authority("doc").agentComments({ agent: ATLAS }).threads;
			backend.agent(ATLAS).reply("doc", thread!.id, text);
		});

	it("stacks two comments and a proposal beside the first place and keeps keyboard focus on the stack controls", async () => {
		vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(60);
		const { backend } = mount("doc", { modes: notesMode().modes });
		await enableReview();
		await comment("first line", "Say which release.");
		await comment("second line", "Too vague.");
		await agentEdit(backend, "third line is long", "third line is short");
		await click("[data-sample-mark='change']");
		const stack = await el("[data-host] [data-stack-size='3']");
		expect(q("[data-document-panel]")).toBeNull();
		expect(q("[data-proposal]")).toBeTruthy();
		expect(q("[data-document-thread]")).toBeNull();
		expect(q("[data-comment-batch]")!.textContent).toContain("2 not sent");
		const next = stack.querySelector<HTMLButtonElement>("[aria-label='Next card']")!;
		act(() => next.focus());
		for (const quote of ["first line", "second line"]) {
			await act(async () => void fireEvent.click(next));
			await waitFor(() => expect(q("[data-thread-quote]")?.textContent).toBe(quote));
			expect(document.activeElement).toBe(next);
		}
		expect(q("[data-proposal]")).toBeNull();
	});
	it("moves the same single column from the text to a source view and back", async () => {
		const view = notesMode();
		const { backend } = mount("doc", { modes: view.modes });
		await enableReview();
		await comment("first line", "Say which release.");
		await agentEdit(backend, "third line is long", "third line is short");
		await el("[data-view='rich'] [data-host] [data-document-thread]");
		expect(await el("[data-stack-size='2']")).toBeTruthy();
		await view.split(true);
		await el("[data-document-margin] [data-document-thread]");
		await el("[data-document-margin] [data-proposal]");
		expect(q("[data-document-panel]")).toBeNull();
		await click("[data-document-panel-toggle='comments']");
		await el("[data-document-margin][data-overlay] [data-thread-mark]");
		expect(q("[data-note-card]")).toBeNull();
		await click("[data-sample-mark='thread']");
		await el("[data-document-margin] [data-document-thread]");
		await view.split(false);
		await el("[data-view='rich'] [data-host] [data-document-thread]");
		expect(document.querySelectorAll("[data-document-thread]")).toHaveLength(1);
		expect(await el("[data-stack-size='2']")).toBeTruthy();
	});

	it("shows no notes in an old version, and shows them again after it", async () => {
		const { backend } = mount("doc", { modes: notesMode().modes });
		await enableReview();
		await comment("first line", "Say which release.");
		const other = backend.addClient().client.open("doc");
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		await act(async () => void (await other.createVersion("Before")));
		other.close();
		await agentEdit(backend, "third line is long", "third line is short");
		await toggleHistory();
		await click("[data-show-version]");
		await el("[data-version-preview]");
		await click("[data-history-view='preview']");
		await el("[data-host]");
		expect(document.querySelectorAll("[data-note], [data-proposal], [data-document-thread]")).toHaveLength(0);
		await click("[data-close-version]");
		await waitFor(() => expect(document.querySelectorAll("[data-host] [data-stack-size='2']")).toHaveLength(1));
	});

	it("goes from proposal to proposal in the text, and to the card for one that has no place there", async () => {
		const view = notesMode();
		const { backend } = mount("doc", { modes: view.modes });
		await enableReview();
		await agentEdit(backend, "first line stays", "first line moved");
		await agentEdit(backend, "second line", "middle line");
		await el("[data-document-change-count='2']");
		await click("[data-next-change]");
		await click("[data-next-change]");
		await click("[data-next-change]");
		expect(new Set(view.shown).size).toBe(2);
		expect(view.shown[2]).toBe(view.shown[0]);
		expect(q("[data-document-panel]")).toBeNull();
		// A proposal without an inline place falls back to its card in the margin.
		let gone = "";
		await act(async () => {
			backend.agent(ATLAS).edit("doc", [{ op: "replace", expected: "The third line is long.", text: "" }]);
			gone = [...backend.authority("doc").proposalEntries()].at(-1)!.edit.id;
			view.unplaced.add(gone);
		});
		await el("[data-document-change-count='3']");
		await click("[data-next-change]");
		expect(q("[data-document-panel]")).toBeNull();
		await click("[data-next-change]");
		expect(view.shown).not.toContain(gone);
		await el(`[data-document-notes] [data-proposal='${gone}']`);
		await click("[data-next-change]");
		expect(q("[data-document-panel]")).toBeNull();
		await click("[data-change-menu]");
		expect((await el("[data-change-action='accept']")).textContent).toBe("Accept all3");
		expect(q("[data-change-action='keep']")).toBeNull();
		await click("[data-change-action='accept']");
		await waitFor(() => expect(q("[data-next-change]")).toBeNull());
	});

	it("folds a comment to a mark in a strip", async () => {
		strip();
		const { backend } = mount("doc", { modes: notesMode().modes });
		await comment("first line", "Say which release.");
		// Written from the text: it opens with what is needed to send it, and the text keeps the focus.
		const popover = await el("[data-thread-popover]");
		expect(popover.textContent).toContain("Send to Echo");
		expect(document.activeElement).toBe(await field());
		await click("[data-thread-popover] [data-send-comments]");
		await waitFor(() => expect(q("[data-comment-batch]")).toBeNull());
		const mark = q("[data-thread-mark]")!;
		expect([mark.textContent, mark.getAttribute("aria-label")]).toEqual(["1", expect.stringContaining("Waits for an answer")]);
		expect(mark.hasAttribute("data-waiting")).toBe(false);
		await reply(backend, "Release 2.");
		await waitFor(() => expect(mark.getAttribute("data-waiting")).toBe("true"));
		expect([mark.textContent, mark.getAttribute("aria-label")]).toEqual(["1", expect.stringContaining("2 messages, Waits for you")]);
		await click("[data-thread-mark]");
		await waitFor(() => expect(q("[data-thread-popover]")).toBeNull());
		await click("[data-thread-mark]");
		expect((await el("[data-thread-popover]")).textContent).toContain("Release 2.");
		await click("[data-thread-popover] [data-resolve-thread]");
		await waitFor(() => expect(q("[data-thread-mark]")).toBeNull());
	});

	it("stops reporting failed delivery after a manual reply and labels resolved marks as resolved", async () => {
		strip();
		const { backend } = mount("doc", { modes: notesMode().modes });
		backend.agentsReachable = false;
		await comment("first line", "Check this.");
		await click("[data-thread-popover] [data-send-comments]");
		await el("[data-batch-state='stored']");
		const id = q("[data-thread-mark]")!.getAttribute("data-thread-mark")!;
		await act(async () => backend.agent(ECHO).reply("doc", id, "Checked."));
		await waitFor(() => expect(q("[data-thread-popover]")?.textContent).toContain("Checked."));
		expect(q("[data-batch-state]")).toBeNull();
		await click("[data-resolve-thread]");
		await click("[data-toggle-resolved]");
		const mark = await el("[data-thread-mark]");
		expect(mark.getAttribute("aria-label")).toContain("Resolved");
		expect(mark.getAttribute("aria-label")).not.toContain("Waits");
		if (!q("[data-thread-popover]")) await click("[data-thread-mark]");
		await el("[data-comment-resolved]");
		expect(q("[data-batch-state]")).toBeNull();
		expect(q("[data-reopen-thread]")).toBeTruthy();
	});

	it("marks a folded comment that was not sent, and sends all of them from the bar without opening one", async () => {
		strip();
		const { backend } = mount("doc", { modes: notesMode().modes });
		expect(q("[data-unsent-comments]")).toBeNull();
		await comment("first line", "Say which release.");
		await comment("second line", "Too vague.");
		await waitFor(() => expect(document.querySelectorAll("[data-thread-mark][data-unsent]")).toHaveLength(1));
		const [mark] = document.querySelectorAll<HTMLElement>("[data-thread-mark]");
		expect(mark!.textContent).toBe("2");
		// The shape says it too, and amber is left for what waits for the owner.
		const shape = () => [
			mark!.querySelector("svg")!.classList.contains("lucide-message-square-dashed"),
			mark!.className.includes("border-dashed"),
			mark!.className.includes("yellow"),
		];
		expect(shape()).toEqual([true, true, false]);
		expect(mark!.getAttribute("aria-label")).toContain("Not sent");

		await click("[data-thread-mark][aria-expanded='true']");
		await waitFor(() => expect(q("[data-thread-popover]")).toBeNull());
		const unsent = await el("[data-workspace-bar] [data-unsent-comments]");
		expect([unsent.textContent, unsent.getAttribute("aria-expanded")]).toEqual(["2 not sent", "false"]);
		await click("[data-unsent-comments]");
		expect(q("[data-thread-popover]")).toBeNull();
		// The bar says the number, so the button says what it sends, and nothing says it a second time.
		expect(q("[data-unsent-popover] [data-send-comments]")!.textContent).toBe("Send 2 to Echo");
		expect(q("[data-unsent-popover] [role='status']")!.className).toContain("sr-only");
		await click("[data-unsent-popover] [data-send-comments]");
		await waitFor(() => expect([q("[data-unsent-comments]"), q("[data-unsent-popover]"), q("[data-unsent]")]).toEqual([null, null, null]));
		expect(backend.authority("doc").agentComments({ agent: ECHO }).threads).toHaveLength(2);
		expect(shape()).toEqual([false, false, false]);
	});

	it("says what was not sent in the bar only while no list of comments says it", async () => {
		const view = notesMode();
		mount("doc", { modes: view.modes });
		await comment("first line", "Say which release.");
		await el("[data-host] [data-comment-batch]");
		expect(q("[data-unsent-comments]")).toBeNull();
		await view.split(true);
		await el("[data-document-margin] [data-comment-batch]");
		await click("[data-document-panel-toggle='comments']");
		expect((await el("[data-unsent-comments]")).textContent).toBe("1 not sent");
		await click("[data-document-panel-toggle='comments']");
		await el("[data-document-margin] [data-comment-batch]");
		expect(q("[data-unsent-comments]")).toBeNull();
	});

	it("presses the comments button while cards or marks are visible", async () => {
		const pressed = () => q("[data-document-panel-toggle='comments']")!.getAttribute("aria-pressed");
		const view = notesMode();
		mount("doc", { modes: view.modes });
		await field();
		expect(pressed()).toBe("false");
		await comment("first line", "Say which release.");
		await el("[data-host] [data-document-thread]");
		expect(pressed()).toBe("true");
		await click("[data-document-panel-toggle='comments']");
		expect(q("[data-document-notes]")).toBeNull();
		expect(pressed()).toBe("false");
		await click("[data-document-panel-toggle='comments']");
		expect(pressed()).toBe("true");
		await view.split(true);
		expect(pressed()).toBe("true");
		cleanup();
		strip();
		mount("doc", { modes: notesMode().modes });
		await comment("first line", "Say which release.");
		await el("[data-thread-mark]");
		expect(pressed()).toBe("true");
	});

	it("shows words between backticks as code, and no other Markdown, and keeps the text as it was written", async () => {
		const { backend } = mount("doc", { modes: notesMode().modes });
		const written = "Why not `Y.Array`? **Not** <b>bold</b>, ` `, `open, ``two``\n- `a b`";
		await comment("first line", written);
		const message = await el("[data-thread-message]");
		expect([...message.querySelectorAll("code")].map((code) => code.textContent)).toEqual(["Y.Array", "a b"]);
		expect(message.querySelector("p")!.textContent).toBe(written.replace("`Y.Array`", "Y.Array").replace("`a b`", "a b"));
		expect(message.querySelector("p :not(code)")).toBeNull();
		await click("[data-edit-message]");
		expect((await el<HTMLTextAreaElement>("[data-thread-message] textarea")).value).toBe(written);
		await act(async () => {
			fireEvent.keyDown(q("[data-thread-message] textarea")!, { key: "Escape" });
		});
		await click("[data-send-comments]");
		await waitFor(() => expect(backend.authority("doc").agentComments({ agent: ECHO }).threads[0]!.messages[0]!.text).toBe(written));
	});

	it("keeps detached and resolved comments in the same column", async () => {
		const { backend } = mount("doc", { modes: notesMode().modes });
		await comment("first line", "Fine.");
		await comment("second line", "Too vague.");
		await agentEdit(backend, "The second line will change.\n", "");
		await el("[data-host] [data-detached]");
		await click("[data-host] [data-document-thread]:not([data-detached]) [data-resolve-thread]");
		await el("[data-host] [data-detached]");
		await click("[data-toggle-resolved]");
		await click("[data-reopen-thread]");
		await waitFor(() => expect(q("[data-host] [data-document-thread]:not([data-detached])")?.textContent).toContain("Fine."));
	});
});

describe("The old text of a change", () => {
	const note = (edits: EditPair[], onHistory = () => {}, anchors: AgentChange["anchors"] = [], summary = "Edited a paragraph") => {
		const change = {
			id: "c",
			author: { kind: "agent", agent: ATLAS },
			turnId: "t",
			createdAt: 0,
			summary,
			anchors,
			status: "pending",
			revertible: true,
			edits,
		} as AgentChange;
		cleanup();
		render(
			<ChangeNote
				change={change}
				active={false}
				primary
				readOnly={false}
				session={{} as DocumentSession}
				onReveal={() => {}}
				onHistory={onHistory}
				notify={() => {}}
			/>,
		);
		return q("[data-document-change]")!;
	};
	it("names an added slide once, by its current position, and keeps a custom summary", () => {
		const slides = [{ kind: "slide", data: { slide: "s1" }, label: "Slide 3", quote: "" }];
		const card = note([], undefined, slides, "Added a slide on slide 2");
		expect(card.textContent).toContain("Added slide 3");
		expect(card.querySelector("[data-change-place]")).toBeNull();
		expect(card.querySelector("[data-reveal-change]")?.getAttribute("aria-label")).toBe("Show in document: Slide 3");
		const named = note([], undefined, slides, "Added a slide on slide printing");
		expect(named.querySelector("[data-change-place]")?.textContent).toBe("Slide 3");
		expect(named.textContent).toContain("Added a slide on slide printing");
	});

	it("distinguishes two elements of one slide even with identical summaries and times", () => {
		for (const name of ["Title", "Subtitle"]) {
			const label = "Slide 2 · " + name;
			const card = note([], undefined, [{ kind: "element", data: { slide: "s1", el: name }, label, quote: "Workshop" }]);
			expect(card.querySelector("[data-change-place]")?.textContent).toBe(label);
			expect(card.querySelector("[data-reveal-change]")?.getAttribute("aria-label")).toBe("Show in document: " + label);
			expect(card.textContent).toContain("Workshop");
		}
	});
	it("draws a replaced, an added, and a deleted place, and the summary where nothing is known", () => {
		const sentence = note([{ kind: "replaced", label: "§3", before: { text: "日志过长时，服务端会清理。" }, after: { text: "x" } }]);
		expect(sentence.textContent).toContain("Rewrote this sentence. Before:");
		expect(sentence.querySelector("ins")?.textContent).toBe("x");
		expect(sentence.querySelector("del")!.textContent).toBe("日志过长时，服务端会清理。");
		const added = note([{ kind: "inserted", label: "§3", after: { text: "New" } }]);
		expect([added.querySelector("ins")!.textContent, added.querySelector("del")]).toEqual(["New", null]);
		expect(note([{ kind: "deleted", label: "§3", before: { text: "Old" } }]).textContent).toContain("Deleted: Old");
		expect(note([]).textContent).toContain("Edited a paragraph");
	});
	it("tells what a pair without a readable old text means, and names a deleted place", () => {
		const onHistory = vi.fn();
		const same = note([{ kind: "replaced", label: "§3", before: { text: "Same" }, after: { text: "Same" } }]);
		expect([same.textContent!.includes("Edited a paragraph"), same.querySelector("del")]).toEqual([true, null]);
		const cut = note([{ kind: "replaced", label: "§3", before: { text: "", cut: true }, after: { text: "", cut: true } }], onHistory);
		expect(cut.textContent).toContain("The old text is too long to show here.");
		fireEvent.click(q("[data-show-all]")!);
		expect(onHistory).toHaveBeenCalledTimes(1);
		expect(note([{ kind: "deleted", label: "3. 合并与冲突", before: { text: "Old" } }]).textContent).toContain("3. 合并与冲突");
		expect(
			note([{ kind: "moved" as "replaced", label: "§3", before: { text: "Was here" }, after: { text: "Now" } }]).querySelector("del")!
				.textContent,
		).toBe("Was here");
		note(Array.from({ length: 5 }, (_, i) => ({ kind: "inserted" as const, label: `Place ${i}`, after: { text: "x" } })));
		expect(document.querySelectorAll("[data-change-edit]")).toHaveLength(3);
		fireEvent.click(q("[data-show-edits]")!);
		expect(document.querySelectorAll("[data-change-edit]")).toHaveLength(5);
	});
	it("deduplicates the subtitle when summary already embeds the place label, and always shows Deleted: when visiblePlace is true", () => {
		const sourceAnchor = [{ kind: "range", data: { file: "main" }, label: "main.tex, line 1", quote: "\\section{Intro}" }];
		const change = {
			id: "c-dup",
			author: { kind: "agent" as const, agent: ATLAS },
			turnId: "t",
			createdAt: 0,
			summary: "Edited main.tex, line 1",
			anchors: sourceAnchor,
			status: "pending" as const,
			revertible: true,
			edits: [{ kind: "deleted" as const, label: "main.tex, line 1", before: { text: "\\oldline" } }],
		};
		cleanup();
		render(
			<ChangeNote
				change={change}
				visiblePlace
				active={false}
				primary
				readOnly={false}
				session={{} as DocumentSession}
				onReveal={() => {}}
				onHistory={() => {}}
				notify={() => {}}
			/>,
		);
		const card = q("[data-document-change='c-dup']")!;
		// Subtitle is deduplicated because "main.tex, line 1" is already embedded in "Edited main.tex, line 1".
		expect(card.querySelector("[data-change-place]")).toBeNull();
		expect(card.textContent).toContain("Edited main.tex, line 1");
		// Even with visiblePlace=true (Monaco SourceEditor), deleted edits always label "Deleted:" before <del>.
		expect(card.querySelector("[data-change-edit='deleted']")!.textContent).toContain("Deleted: \\oldline");
		expect(card.querySelector("del")!.textContent).toBe("\\oldline");

		// Distinct summary still keeps the subtitle.
		cleanup();
		render(
			<ChangeNote
				change={{ ...change, id: "c-distinct", summary: "Removed obsolete macro" }}
				visiblePlace={false}
				active={false}
				primary
				readOnly={false}
				session={{} as DocumentSession}
				onReveal={() => {}}
				onHistory={() => {}}
				notify={() => {}}
			/>,
		);
		const distinct = q("[data-document-change='c-distinct']")!;
		expect(distinct.querySelector("[data-change-place]")?.textContent).toBe("main.tex, line 1");
	});
	it("opens a long text in place, and the history for one that the server cut", () => {
		const onHistory = vi.fn();
		note([{ kind: "replaced", label: "§3", before: { text: "长".repeat(400) } }], onHistory);
		fireEvent.click(q("[data-show-all]")!);
		expect([q("[data-show-all]"), onHistory.mock.calls.length]).toEqual([null, 0]);
		note([{ kind: "replaced", label: "§3", before: { text: "Start", cut: true } }], onHistory);
		fireEvent.click(q("[data-show-all]")!);
		expect(onHistory).toHaveBeenCalledTimes(1);
	});
});

describe("The bar of a document", () => {
	const windowWidth = (width: number) =>
		act(async () => {
			vi.stubGlobal("innerWidth", width);
			window.dispatchEvent(new Event("resize"));
		});
	const back = () => q("[data-close-document]");

	it("leaves out the way back in a narrow window only while the sidebar shows it", async () => {
		await windowWidth(1_512);
		mount("doc");
		await field();
		expect(back()!.textContent).toContain("Documents");
		await windowWidth(1_280);
		expect(back()).toBeNull();
		expect(q("[data-document-title]")!.textContent).toBe("Notes");
		await click("[data-toggle-rail]");
		expect(back()).not.toBeNull();
		await click("[data-close-document]");
		await el("[data-document-row], [data-documents-list], [data-open-document]");
	});

	it("shows who is here with names, and the dot only on an agent that is known to work", async () => {
		const targets = (mark: "working" | "idle") => TARGETS.map((target) => (target.ref === ATLAS ? { ...target, mark } : target));
		for (const mark of ["working", "idle"] as const) {
			const { backend } = mount("doc", { targets: targets(mark) });
			await field();
			await agentEdit(backend, "third line is long", "third line is short");
			const agent = await el("[data-presence='agent']");
			expect(agent.getAttribute("aria-label")).toMatch(mark === "working" ? /^Atlas, working/ : /^Atlas(?!, working)/);
			expect(Boolean(agent.querySelector("[data-avatar-working]"))).toBe(mark === "working");
			expect(q("[data-presence-self]")!.textContent).toBe("You");
			expect(q("[data-next-change]")).toBeNull();
			cleanup();
		}
	});
});

describe("A mode with a strip beside its canvas", () => {
	const { Sidebar: _none, ...canvasOnly } = sampleMode;
	const Strip = () => <div data-sample-strip="" />;
	const modes: ModeLoaders = { text: async () => ({ default: { ...canvasOnly, Strip } }) };

	it("has no region in the sidebar, no heading, and no line, also while it loads", async () => {
		mount("doc", { modes });
		expect(q("[data-sidebar-content]")).toBeNull();
		await field();
		expect([q("[data-sidebar-content]"), q("[data-document-sidebar]")]).toEqual([null, null]);
		await toggleHistory();
		await click("[data-show-version]");
		await el("[data-version-preview]");
		expect([q("[data-sidebar-content]"), q("[data-sample-strip]") !== null]).toEqual([null, true]);
	});

	it("draws the strip directly before the canvas, under the bar", async () => {
		mount("doc", { modes });
		await field();
		const strip = q("[data-document-strip]")!;
		expect(strip.contains(q("[data-sample-strip]"))).toBe(true);
		expect(strip.nextElementSibling).toBe(q("[data-document-canvas-area]"));
		expect(q("[data-document-title]")!.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("takes the strip away while presenting", async () => {
		let present: (on: boolean) => void = () => {};
		const Canvas = (props: ModeProps) => {
			present = props.shell.setPresenting;
			return <sampleMode.Canvas {...props} />;
		};
		mount("doc", { modes: { text: async () => ({ default: { ...canvasOnly, Canvas, Strip } }) } });
		await field();
		act(() => present(true));
		expect(q("[data-sample-strip]")).toBeNull();
		act(() => present(false));
		expect(q("[data-sample-strip]")).not.toBeNull();
	});

	it("leaves a mode with words in the sidebar as it was", async () => {
		mount("doc");
		await field();
		expect(q("[data-sidebar-content] h2")!.textContent).toBe("Outline");
		expect(q("[data-document-sidebar='text'] ol")).not.toBeNull();
		expect(q("[data-document-strip]")).toBeNull();
	});

	it("keeps the docked agent and strip in place while History opens", async () => {
		const rects = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const dock = q("[data-document-dock='shown']") ? 340 : 0;
			return new DOMRect(
				0,
				0,
				this.matches("[data-workspace-subview]") ? 1_130 : this.matches("[data-document-strip]") ? 128 : 1_130 - dock,
				600,
			);
		});
		const dock = () => q("[data-document-dock]")!.getAttribute("data-document-dock");
		mount("doc");
		await field();
		await toggleHistory();
		await el("[data-history-panel]");
		expect(dock()).toBe("shown");
		cleanup();
		mount("doc", { modes });
		await field();
		await toggleHistory();
		await el("[data-history-panel]");
		expect(dock()).toBe("shown");
		expect(q("[data-sample-strip]")).not.toBeNull();
		rects.mockRestore();
	});
});

describe("A strip beside the docked agent", () => {
	const KEY = "pika.documents.strip.sample";
	const { Sidebar: _none, ...canvasOnly } = sampleMode;
	let present: (on: boolean) => void = () => {};
	const Strip = ({ shell }: ModeProps) => {
		present = shell.setPresenting;
		return (
			<StripFrame type="sample" label="Pages" place={{ at: 40, of: 41 }}>
				<button type="button" data-page="" />
			</StripFrame>
		);
	};
	const modes: ModeLoaders = { text: async () => ({ default: { ...canvasOnly, Strip } }) };
	const strip = () => q("[data-strip]")!.dataset.strip;
	const agent = () => click("[data-toggle-companion]");
	const button = () => click("[data-toggle-strip]");
	const open = async (width = 1_180) => {
		vi.stubGlobal("matchMedia", (query: string) => {
			const [, side, px] = /\((min|max)-width: (\d+)px\)/.exec(query) ?? [];
			return {
				matches: side === "max" ? width <= Number(px) : side === "min" && width >= Number(px),
				addEventListener() {},
				removeEventListener() {},
			};
		});
		mount("doc", { modes });
		const text = await field();
		// The text of the sample has the focus from the start; a slide has not.
		await act(async () => text.blur());
		return text;
	};

	it("folds while the agent is there, with the place, and writes nothing", async () => {
		await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		expect(q("[data-strip-place]")!.querySelector("[aria-hidden]")!.textContent).toBe("40/41");
		expect(q("[data-strip-place]")!.textContent).toContain("Pages: 40 of 41");
		await agent();
		expect([strip(), q("[data-strip-place]")]).toEqual(["shown", null]);
		await agent();
		expect(strip()).toBe("folded");
		expect(localStorage.getItem(KEY)).toBeNull();
		cleanup();
		await open(1_281);
		expect(strip()).toBe("shown");
	});

	it("does not unfold or close the agent while History opens", async () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const dock = q("[data-document-dock='shown']") ? 340 : 0;
			return new DOMRect(
				0,
				0,
				this.matches("[data-workspace-subview]") ? 996 : this.matches("[data-document-strip]") ? 37 : 996 - dock,
				600,
			);
		});
		await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await toggleHistory();
		await el("[data-history-panel]");
		expect(strip()).toBe("folded");
		await toggleHistory();
		// What the owner unfolded stays so, as the agent was not closed.
		await button();
		await toggleHistory();
		await toggleHistory();
		expect([strip(), q("[data-document-dock]")!.dataset.documentDock]).toEqual(["shown", "shown"]);
	});

	it("stays unfolded by the owner until the agent is closed and opened again", async () => {
		await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await button();
		expect(strip()).toBe("shown");
		act(() => present(true));
		expect(q("[data-strip]")).toBeNull();
		act(() => present(false));
		expect(strip()).toBe("shown");
		await agent();
		expect(strip()).toBe("shown");
		await agent();
		expect(strip()).toBe("folded");
	});

	it("does what its button says, beside the agent and after it", async () => {
		await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await button();
		await button();
		expect([strip(), localStorage.getItem(KEY)]).toEqual(["hidden", "hidden"]);
		await agent();
		expect(strip()).toBe("hidden");
		await agent();
		expect(strip()).toBe("hidden");
		await button();
		expect([strip(), localStorage.getItem(KEY)]).toEqual(["shown", "shown"]);
		await agent();
		expect(strip()).toBe("shown");
	});

	it("moves neither way while somebody writes in the document", async () => {
		const text = await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await act(async () => text.focus());
		await agent();
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(strip()).toBe("folded");
		await act(async () => text.blur());
		await waitFor(() => expect(strip()).toBe("shown"));
		await act(async () => text.focus());
		await agent();
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(strip()).toBe("shown");
		// The button acts at once also now.
		await button();
		expect(strip()).toBe("hidden");
		await button();
		await act(async () => text.blur());
		await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
		expect(strip()).toBe("shown");
	});

	it("waits for the end of a drag, on the canvas and in the strip", async () => {
		const text = await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await agent();
		fireEvent.pointerDown(text);
		await agent();
		expect(strip()).toBe("shown");
		fireEvent.pointerUp(text);
		await waitFor(() => expect(strip()).toBe("folded"));
		await agent();
		const page = q("[data-page]")!;
		fireEvent.pointerDown(page);
		fireEvent.pointerMove(page);
		await agent();
		await act(() => new Promise((resolve) => setTimeout(resolve, 600)));
		expect(strip()).toBe("shown");
		fireEvent.pointerCancel(page);
		await waitFor(() => expect(strip()).toBe("folded"));
	});

	it("gives the focus of the list to the button when it folds", async () => {
		await open();
		await waitFor(() => expect(strip()).toBe("folded"));
		await agent();
		await act(async () => q("[data-page]")!.focus());
		await agent();
		expect([strip(), document.activeElement === q("[data-toggle-strip]")]).toEqual(["folded", true]);
	});
});

describe("Room for the canvas", () => {
	/** A row of `width`, with a docked agent of 340px while it is shown. */
	const widths = (width: () => number) =>
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			const dock = q("[data-document-dock='shown']") ? 340 : 0;
			return new DOMRect(0, 0, this.matches("[data-workspace-subview]") ? width() : width() - dock, 600);
		});
	const dock = () => q("[data-document-dock]")!.getAttribute("data-document-dock");
	const toggle = () => q("[data-toggle-companion]")!;

	it("keeps the docked agent while History opens at a narrow width, without mounting a side panel", async () => {
		widths(() => 664);
		const { asked } = mount("doc");
		await field();
		const docked = q("[data-docked]");
		expect(dock()).toBe("shown");
		await toggleHistory();
		await el("[data-history-panel]");
		expect([dock(), q("[data-document-panel]"), q("[data-docked]")]).toEqual(["shown", null, docked]);
		await toggleHistory();
		await select("first line");
		await click("[data-ask-selection]");
		expect([dock(), q("[data-document-panel]"), asked.length]).toEqual(["shown", null, 1]);
		expect(JSON.stringify({ ...localStorage })).not.toContain('companionOpen\":false');
	});

	it("has the agent beside the bar and not under it, with one button for it", async () => {
		mount("doc");
		await field();
		const [column, agent] = q("[data-workspace-subview='documents']")!.children;
		expect([column!.contains(q("[data-workspace-bar]")), column!.contains(q("[data-document-canvas]")), agent]).toEqual([
			true,
			true,
			q("[data-document-dock]"),
		]);
		expect(document.querySelectorAll("[data-toggle-companion]")).toHaveLength(1);
		expect(toggle().closest("[data-workspace-bar]")).not.toBeNull();
		expect(toggle().dataset.tip).toContain("Hide companion agent");
	});

	it("keeps the docked agent shown with History open for a view that asks for more room", async () => {
		widths(() => 1_300);
		const { Canvas } = sampleMode;
		let show: (canvasMinPx: number | undefined) => void = () => {};
		const Wide = ({ session, shell }: ModeProps) => {
			const [canvasMinPx, set] = useState<number>();
			show = set;
			const { bind } = shell;
			const own = useMemo(
				() => ({ ...shell, bind: (handle: ModeHandle) => bind({ ...handle, ...(canvasMinPx && { canvasMinPx }) }) }),
				[bind, canvasMinPx, shell],
			);
			return <Canvas key={canvasMinPx} session={session} shell={own} />;
		};
		mount("doc", { modes: { text: async () => ({ default: { ...sampleMode, Canvas: Wide } }) } });
		await field();
		await toggleHistory();
		expect(dock()).toBe("shown");
		await act(async () => show(720));
		expect(dock()).toBe("shown");
		await act(async () => show(undefined));
		expect(dock()).toBe("shown");
	});

	it("gives the controls of the mode their own row where the bar has no room for them", async () => {
		const modes: ModeLoaders = { text: async () => ({ default: { ...sampleMode, Toolbar: () => <span data-controls="" /> } }) };
		widths(() => 664);
		mount("doc", { modes });
		await field();
		expect(q("[data-document-toolbar-row] [data-controls]")).not.toBeNull();
		expect(document.querySelectorAll("[data-controls]")).toHaveLength(1);
		cleanup();
		// The bar ends at the agent: 1240 leaves it 900.
		widths(() => 1_239);
		mount("doc", { modes });
		await field();
		expect(q("[data-document-toolbar-row] [data-controls]")).not.toBeNull();
		cleanup();
		widths(() => 1_240);
		mount("doc", { modes });
		await field();
		expect(q("[data-document-toolbar-row]")).toBeNull();
		expect(document.querySelectorAll("[data-controls]")).toHaveLength(1);
	});

	it("keeps small controls in a bar that is narrower than usual, where the mode says that they fit", async () => {
		const modes: ModeLoaders = {
			text: async () => ({ default: { ...sampleMode, toolbarMinPx: 800, Toolbar: () => <span data-controls="" /> } }),
		};
		for (const [width, row] of [
			[1_140, false],
			[1_139, true],
		] as const) {
			widths(() => width);
			mount("doc", { modes });
			await field();
			expect(q("[data-document-toolbar-row]") !== null).toBe(row);
			cleanup();
		}
	});

	it("shortens a new proposal count before it can push the toolbar onto the canvas beside History and the agent", async () => {
		const modes: ModeLoaders = { text: async () => ({ default: { ...sampleMode, Toolbar: () => <span data-controls="" /> } }) };
		widths(() => 1_272);
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 131 : 0;
		});
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") && q("[data-next-change]") ? 80 : 1_200;
		});
		const { backend } = mount("doc", { modes });
		await field();
		await enableReview();
		await toggleHistory();
		const toolbar = q("[data-workspace-bar] [data-controls]");
		expect(toolbar).not.toBeNull();
		await agentEdit(backend, "second line", "middle line");
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("1"));
		expect(q("[data-workspace-bar] [data-controls]")).toBe(toolbar);
		expect(q("[data-history-panel]")).not.toBeNull();
		expect(dock()).toBe("shown");
	});

	it("cuts a long title in a crowded bar before the controls get a row", async () => {
		const modes: ModeLoaders = {
			text: async () => ({ default: { ...sampleMode, toolbarMinPx: 800, Toolbar: () => <span data-controls="" /> } }),
		};
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 131 : 0;
		});
		let shown = 100;
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? shown : 1_200;
		});
		for (const [width, title, row] of [
			[1_200, 100, false],
			[1_200, 90, true],
			[1_260, 100, true],
		] as const) {
			shown = title;
			widths(() => width);
			mount("doc", { modes });
			await field();
			expect([width, title, q("[data-document-toolbar-row]") !== null]).toEqual([width, title, row]);
			cleanup();
		}
	});

	it('says "Saved" to screen readers only, and what is not sent with a sign, in a very narrow bar', async () => {
		for (const [width, brief] of [
			[900, false],
			[899, true],
		] as const) {
			widths(() => width);
			mount("doc");
			await field();
			await comment("first line", "Say which release.");
			await click("[data-document-panel-toggle='comments']");
			const unsent = await el("[data-unsent-comments]");
			const saved = q("[data-document-connection]")!;
			expect([saved.textContent, saved.className.split(" ").includes("sr-only")]).toEqual(["Saved", brief]);
			expect([unsent.textContent, unsent.getAttribute("aria-label")]).toEqual([brief ? "1" : "1 not sent", "1 not sent"]);
			cleanup();
		}
	});

	it("leaves the room to the title in a narrow bar: History and how agents write are in the menu", async () => {
		for (const [width, folded] of [
			[1_140, false],
			[1_139, true],
		] as const) {
			widths(() => width);
			mount("doc");
			await field();
			await waitFor(() => expect(q("[data-history-trigger]") === null).toBe(folded));
			expect(q("[data-agent-writes]") === null).toBe(folded);
			await click("[data-document-menu]");
			expect(q("[role=menu] [data-set-writes='review']") !== null).toBe(folded);
			await click("[data-document-panel-toggle='history']");
			await el("[data-history-panel]");
			cleanup();
		}
	});

	it("does not take a title for free room, or the switch of the comparison comes and goes without end", async () => {
		const shown = () => q("[data-workspace-bar] [data-compare-view]") !== null;
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			if (this.matches("[data-workspace-identity]")) return new DOMRect(0, 0, shown() ? 50 : 331, 28);
			if (this.matches("[data-document-title]")) return new DOMRect(0, 0, shown() ? 25 : 144, 28);
			// Only for screen readers, it stands where the bar begins.
			if (this.matches("[data-document-connection]")) return new DOMRect(0, 0, 1, 1);
			if (this.querySelector(":scope > [data-compare-view]")) return new DOMRect(0, 0, 190, 28);
			return new DOMRect(0, 0, 547, 600);
		});
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 144 : 0;
		});
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? (shown() ? 25 : 144) : 1_200;
		});
		// As the modes of text and sources, which do not give the switch up by themselves.
		const { backend } = mount("doc", { modes: { text: async () => ({ default: { ...sampleMode, smallToolbar: true } }) } });
		await field();
		await enableReview({ inMenu: true });
		await agentEdit(backend, "third line is long", "third line is short");
		await el("[data-next-change]");
		expect(shown()).toBe(false);
		await click("[data-document-menu]");
		expect(q("[role=menu] [data-compare-view='Proposed']")).not.toBeNull();
	});

	it("says how many proposals wait with a sign and the number in a very narrow bar, and in words to who asks", async () => {
		for (const [width, brief] of [
			[900, false],
			[899, true],
		] as const) {
			widths(() => width);
			const { backend } = mount("doc");
			await field();
			await enableReview({ inMenu: true });
			await agentEdit(backend, "third line is long", "third line is short");
			const next = await el("[data-next-change]");
			expect([next.textContent, next.querySelector("svg") !== null]).toEqual([brief ? "1" : "1 proposal", brief]);
			expect(next.getAttribute("aria-label")).toBe(brief ? "Next change, 1 proposal waiting" : "Next change, 1 waiting");
			expect(next.getAttribute("data-tip")!.startsWith("1 proposal waiting. ")).toBe(brief);
			cleanup();
		}
	});

	it("moves the controls of the mode away before the title is cut", async () => {
		const modes: ModeLoaders = { text: async () => ({ default: { ...sampleMode, Toolbar: () => <span data-controls="" /> } }) };
		widths(() => 1_110);
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 131 : 0;
		});
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 100 : 1_200;
		});
		mount("doc", { modes });
		await field();
		expect(q("[data-document-toolbar-row] [data-controls]")).not.toBeNull();
	});

	it("brings the controls back when the comments that took their room are sent", async () => {
		const modes: ModeLoaders = { text: async () => ({ default: { ...sampleMode, Toolbar: () => <span data-controls="" /> } }) };
		widths(() => 1_300);
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") ? 131 : 0;
		});
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-title]") && q("[data-workspace-bar] [data-controls]") && q("[data-unsent-comments]")
				? 100
				: 1_200;
		});
		mount("doc", { modes });
		await comment("first line", "Say which release.");
		await click("[data-document-panel-toggle='comments']");
		await el("[data-unsent-comments]");
		await el("[data-document-toolbar-row] [data-controls]");
		await click("[data-unsent-comments]");
		await click("[data-unsent-popover] [data-send-comments]");
		await el("[data-workspace-bar] [data-controls]");
		expect(q("[data-document-toolbar-row]")).toBeNull();
	});

	it("keeps both where there is room, even if an agent sends the first proposal while History is open", async () => {
		widths(() => 1_176);
		vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
			return this.matches("[data-document-canvas-area]") ? 548 : 1_200;
		});
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await toggleHistory();
		expect(dock()).toBe("shown");
		expect(q("[data-history-panel]")).not.toBeNull();
		expect(q("[data-document-margin]")).toBeNull();
		await agentEdit(backend, "first line stays", "first line moved");
		await el("[data-document-margin][data-overlay] [data-change-mark]");
		expect(q("[data-history-panel]")).not.toBeNull();
		expect(dock()).toBe("shown");
	});
});

describe("Frame", () => {
	it("works in StrictMode with one open session, and closes it", async () => {
		const backend = memory();
		const live = new Set<DocumentSession>();
		const { open } = backend.client;
		backend.client.open = (id) => {
			const session = open(id);
			live.add(session);
			const close = session.close.bind(session);
			session.close = () => {
				live.delete(session);
				close();
			};
			return session;
		};
		mount("doc", { backend, strict: true });
		await comment("first line", "Say which release.");
		expect(live.size).toBe(1);
		expect(q("[data-document-presence]")).toBeNull();
		await waitFor(() => expect(q("[data-document-connection]")!.getAttribute("data-unsaved")).toBe("0"));
		await click("[data-close-document]");
		await waitFor(() => expect(live.size).toBe(0));
	});

	it("lists the present title after a document was renamed while open", async () => {
		const { backend } = mount();
		await click("[data-open-document='doc']");
		await field();
		await act(async () => void (await backend.client.rename("doc", "Renamed")));
		await click("[data-close-document]");
		await waitFor(() => expect(q("[data-open-document='doc']")?.textContent).toContain("Renamed"));
	});

	it("keeps the focus near what was used: margin, canvas, and row", async () => {
		mount();
		await click("[data-open-document='doc']");
		const area = await field();
		await waitFor(() => expect(document.activeElement).toBe(area));
		await comment("first line", "Say which release.");
		expect(document.activeElement).toBe(area);
		const resolve = await el("[data-resolve-thread]");
		await act(async () => {
			resolve.focus();
			fireEvent.click(resolve);
		});
		await waitFor(() => expect(document.activeElement).toBe(q("[data-document-notes]")));
		await pressEscape(q("[data-document-notes]")!);
		expect(q("[data-document-panel]")).toBeNull();
		expect(document.activeElement).toBe(area);
		await click("[data-close-document]");
		await waitFor(() => expect(document.activeElement).toBe(q("[data-open-document='doc']")));
	});
});

describe("The docked agent on a node without document access", () => {
	it("offers to allow it, keeps the offer when that failed, and leaves the agent usable", async () => {
		const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
		let fail = true;
		const allow = vi.fn(async () => {
			if (fail) throw new Error("No connection");
		});
		const agents: DocumentAgents = {
			targets: [],
			missingAccess: () => undefined,
			activeId: undefined,
			select: () => {},
			track: () => {},
			ask: () => {},
		};
		function Dock() {
			const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
			const [allowed, setAllowed] = useState(false);
			const missing = { nodeName: "studio", allow: () => allow().then(() => setAllowed(true)) };
			return (
				<WorkspaceShellProvider store={store}>
					<DocumentsWorkspace
						client={backend.client}
						loaders={loaders}
						darwinDesktop={false}
						column={COLUMN}
						activityRail={null}
						documentId="doc"
						onOpenDocument={() => {}}
						keysRef={{ current: {} }}
						agents={agents}
						{...(allowed ? {} : { dockAccess: missing })}
						dock={(notice) => (
							<div data-docked="">
								{notice}
								<textarea aria-label="Composer" />
							</div>
						)}
					/>
				</WorkspaceShellProvider>
			);
		}
		renderWithApi(<Dock />, (async () => new Response("{}")) as typeof fetch);
		await field();
		const composer = q("[data-docked] textarea");
		expect(q("[data-docked] [data-dock-access]")?.textContent).toContain("Agents on studio cannot use documents yet.");
		await click("[data-dock-access] [data-allow-documents]");
		await waitFor(() => expect(q("[data-dock-access] [role='alert']")?.textContent).toContain("No connection"));
		expect(q("[data-allow-documents]")).not.toBeNull();
		fail = false;
		await click("[data-dock-access] [data-allow-documents]");
		await waitFor(() => expect(q("[data-dock-access]")).toBeNull());
		// The same field: a draft in it survives.
		expect(q("[data-docked] textarea")).toBe(composer);
	});
});

describe("Review agent proposals", () => {
	async function start(modes: ModeLoaders = loaders) {
		const result = mount("doc", { modes });
		await field();
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await agentEdit(result.backend, "second", "next");
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toMatch(/1/));
		await click("[data-next-change]");
		await el("[data-proposal]");
		return result;
	}
	it.each(["accept", "reject"])("returns focus through Undo after the final keyboard %s", async (action) => {
		await start();
		const choice = await el("[data-proposal-action=" + action + "]");
		await act(async () => {
			choice.focus();
			fireEvent.keyDown(choice, { key: "Enter" });
			fireEvent.click(choice, { detail: 0 });
		});
		const undo = await el("[data-undo-decision]");
		await waitFor(() => expect(document.activeElement === undo).toBe(true));
		await click(action === "accept" ? "[data-undo-decision]" : "[data-document-notice] [aria-label=Dismiss]");
		const editor = await field();
		await waitFor(() => expect(document.activeElement === editor).toBe(true));
	});

	it("leaves focus where the reader moved it while the decision was pending", async () => {
		await start();
		const choice = await el("[data-proposal-action=reject]");
		const editor = await field();
		await act(async () => {
			choice.focus();
			fireEvent.click(choice, { detail: 0 });
			editor.focus();
		});
		await el("[data-undo-decision]");
		await waitFor(() => expect(q("[data-proposal]")).toBeNull());
		expect(document.activeElement === editor).toBe(true);
	});

	it("keeps the selection and offers Agents instead of pinning a request or a proposal without a dock", async () => {
		const { backend, keysRef, asked } = mount("doc", { targets: [] });
		await select("second line");
		const area = await field();
		const selection = () => area.value.slice(area.selectionStart, area.selectionEnd);
		await click("[data-ask-selection]");
		expect((await el("[data-document-notice]")).textContent).toContain("No agent is online.");
		expect(selection()).toBe("second line");
		await click("[data-document-notice] [aria-label=Dismiss]");
		await act(async () => {
			expect(keysRef.current.askAgent!()).toBe(true);
		});
		await el("[data-open-agents]");
		expect(selection()).toBe("second line");
		await click("[data-document-notice] [aria-label=Dismiss]");
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await agentEdit(backend, "second", "next");
		await click("[data-next-change]");
		await click("[data-ask-proposal]");
		expect((await el("[data-document-notice]")).textContent).toContain("No agent is online.");
		expect(asked).toEqual([]);
		await click("[data-open-agents]");
		await el("[data-open-document='doc']");
	});

	it("exports current by default, isolates the proposed file and closes its temporary session", async () => {
		const contents: string[] = [];
		const sessions: DocumentSession[] = [];
		const run = async ({ session }: ModeProps) => {
			contents.push(session.doc.getText("body").toString());
			sessions.push(session);
		};
		const mode: DocumentMode = {
			...sampleMode,
			exports: [
				{ id: "txt", label: "Text", run },
				{ id: "open", label: "Mounted only", needsOpen: true, run },
			],
		};
		await start({ text: async () => ({ default: mode }) });
		await click("[data-compare-view='Proposed']");
		await el("[data-proposed-preview]");
		await click("[data-document-menu]");
		expect((await el("[data-export-version]")).textContent).toBe("Current version, without 1 proposal");
		await click("[data-export-document='txt']");
		await waitFor(() => expect(contents).toEqual([SOURCE]));
		await click("[data-document-menu]");
		const options = await el("[data-export-options]");
		await act(async () => {
			options.focus();
			fireEvent.keyDown(options, { key: "ArrowRight" });
		});
		await el("[data-export-proposed='txt']");
		expect(q("[data-export-proposed='open']")).toBeNull();
		await click("[data-export-proposed='txt']");
		await waitFor(() => expect(contents).toEqual([SOURCE, SOURCE.replace("second", "next")]));
		expect(sessions[0]!.doc.isDestroyed).toBe(false);
		expect(sessions[1]!.doc.isDestroyed).toBe(true);
		expect(sessions[0]!.doc.getText("body").toString()).toBe(SOURCE);
		expect((await field()).readOnly).toBe(true);
	});

	it("previews a read-only draft, asks the author and accepts only the revision that was shown", async () => {
		const { backend, asked } = await start();
		const id = q("[data-proposal]")!.getAttribute("data-proposal");
		expect((await field()).value).toBe(SOURCE);
		await click("[data-compare-view='Proposed']");
		await el("[data-proposed-preview]");
		expect((await field()).value).toBe(SOURCE.replace("second", "next"));
		expect((await field()).readOnly).toBe(true);
		await click("[data-compare-view='Current']");
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-document-canvas] textarea")?.readOnly).toBe(false));
		await click("[data-ask-proposal]");
		await waitFor(() => expect(asked[0]?.document?.proposal).toBe(id));
		expect(formatSurfaceContextPrefix([asked[0]!])).toContain(`proposal="${id}"`);
		await el("[data-docked='n1:atlas']");
		const accept = await el("[data-proposal-action='accept']");
		fireEvent.pointerDown(accept);
		await agentEdit(backend, "next", "revised");
		await el("[data-revision='2']");
		expect(q("[data-proposal]")?.textContent).toContain("Updated");
		fireEvent.click(accept);
		await waitFor(() => expect(document.body.textContent).toContain("Review it again"));
		expect((await field()).value).toBe(SOURCE);
		await click("[data-proposal-action='accept']");
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-document-canvas] textarea")?.value).toBe(SOURCE.replace("second", "revised")));
		await click("[data-undo-decision]");
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-document-canvas] textarea")?.value).toBe(SOURCE));
	});

	it("keeps the proposal revision from menu open and can undo the refreshed decision", async () => {
		const { backend } = await start();
		await click("[data-change-menu]");
		expect(q("[data-change-action='keep']")).toBeNull();
		await agentEdit(backend, "next", "revised");
		await el("[data-revision='2']");
		await click("[data-change-action='accept']");
		await waitFor(() => expect(q("[data-document-notice]")?.textContent).toContain("Review it again"));
		expect((await field()).value).toBe(SOURCE);
		await click("[data-change-menu]");
		await click("[data-change-action='reject']");
		await waitFor(() => expect(q("[data-next-change]")).toBeNull());
		await click("[data-undo-decision]");
		await el("[data-proposal][data-revision='4']");
		expect((await field()).value).toBe(SOURCE);
	});

	it("identifies the agent who made a place stale when switching from Review to Direct while keeping open proposals decidable and adding zero Direct cards", async () => {
		const { backend } = await start();
		await click("[data-agent-writes='review']");
		await click("[data-set-writes='direct']");
		await el("[data-agent-writes='direct']");
		await act(async () => {
			backend.agent(ECHO).edit("doc", [{ op: "replace", expected: "second", text: "replacement" }]);
		});
		await el("[data-outdated]");
		expect(q("[data-outdated]")?.textContent).toContain("Echo edited this place.");
		expect(q("[data-outdated]")?.textContent).toContain("replacement");
		// Open proposal stays decidable; Direct edit creates zero Keep/Revert cards and shows a calm undoable notice.
		expect(q("[data-document-change]")).toBeNull();
		expect(q("[data-keep-change]")).toBeNull();
		expect(q("[data-proposal-action='reject']")).not.toBeNull();
		expect(q("[data-document-notice='info']")?.textContent).toContain("Echo");
	});

	it("asks a cloud author by a sent comment only after the owner submits", async () => {
		const cloud: DocumentAgentTarget = {
			id: "conversation:c",
			label: "Cloud",
			ref: { sessionId: "c", name: "Cloud", conversationId: "c" },
		};
		const { backend } = mount("doc", { targets: [cloud, ...TARGETS] });
		await field();
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await act(async () => {
			backend.agent(cloud.ref).edit("doc", [{ op: "replace", expected: "second", text: "next" }]);
		});
		await click("[data-next-change]");
		const id = (await el("[data-proposal]")).getAttribute("data-proposal");
		await click("[data-ask-proposal]");
		const input = await el("textarea[aria-label='Ask Cloud'], [data-comment-field] textarea");
		expect(backend.authority("doc").batches()).toHaveLength(0);
		expect(backend.announcements).toHaveLength(0);
		fireEvent.change(input, { target: { value: "Why this word?" } });
		fireEvent.keyDown(input, { key: "Enter" });
		// RFC-016: Cloud batches commit durably on the document authority for DocumentDO delivery
		// over PIKA_EDGE; browser clients never call remote.announce for cloud targets.
		await waitFor(() => expect(backend.authority("doc").batches()).toHaveLength(1));
		expect(backend.announcements).toHaveLength(0);
		const stored = backend.authority("doc").batches()[0]!;
		expect(stored.to).toEqual(cloud.ref);
		expect(stored.delivery).toBe("stored");
		const batch = backend.agent(cloud.ref).comments("doc", { batchId: stored.id });
		expect(JSON.stringify(batch)).toContain("Why this word?");
		expect(JSON.stringify(batch)).toContain(id);
	});

	it("identifies the owner's edit, allows rejection and can reopen it", async () => {
		await start();
		const area = await field();
		fireEvent.change(area, { target: { value: SOURCE.replace("second", "changed") } });
		await el("[data-outdated]");
		expect(q("[data-outdated]")?.textContent).toContain("You edited this place.");
		expect(q("[data-outdated]")?.textContent).toContain("Ask to update");
		expect(q("[data-copy-proposed]")?.textContent).toBe("Copy proposed text");
		expect(q("[data-proposal-action='accept']")).toBeNull();
		await click("[data-proposal-action='reject']");
		await toggleHistory();
		await click("[data-recent-decisions] button");
		await el("[data-outdated][data-revision='3']");
		expect((await field()).value).toContain("changed");
	});

	it("dismisses the Read-only preview notice when leaving Proposed", async () => {
		await start();
		await click("[data-compare-view='Proposed']");
		await el("[data-proposed-preview]");
		expect((await el("[data-document-notice]")).textContent).toContain("Read-only preview.");
		await click("[data-compare-view='Current']");
		await waitFor(() => expect(q("[data-proposed-preview]")).toBeNull());
		expect(q("[data-document-notice]")).toBeNull();
	});

	it("offsets the folded proposal margin below noteArea so it does not cover header bars like a table toolbar", async () => {
		const TableHeaderMode: DocumentMode = {
			...sampleMode,
			Canvas: (props) => {
				const area = useRef<HTMLDivElement>(null);
				const shell = useMemo(
					() => ({
						...props.shell,
						bind: (handle: ModeHandle) => props.shell.bind({ ...handle, noteArea: area.current ?? undefined }),
					}),
					[props.shell],
				);
				return (
					<div className="flex flex-1 flex-col">
						<div data-fake-table-bar="" style={{ height: 80 }} />
						<div
							ref={(node) => {
								area.current = node;
								if (node) {
									node.getBoundingClientRect = () => new DOMRect(0, 180, 800, 500);
									const parent = node.closest("[data-document-canvas]")?.parentElement;
									if (parent) parent.getBoundingClientRect = () => new DOMRect(0, 100, 800, 600);
								}
							}}
							data-fake-note-area=""
						>
							<sampleMode.Canvas {...props} shell={shell} />
						</div>
					</div>
				);
			},
		};
		const { backend } = mount("doc", { modes: { text: async () => ({ default: TableHeaderMode }) } });
		await field();
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await agentEdit(backend, "second", "next");
		const overlay = await el("[data-document-margin][data-overlay]");
		await waitFor(() => expect(overlay.style.top).toBe("80px"));
	});

	it("surfaces a calm undoable notice and per-place History undo for a grouped Direct edit with zero margin cards", async () => {
		const { backend } = mount("doc");
		await field();
		await act(async () => {
			backend.agent(ATLAS).edit(
				"doc",
				[
					{ op: "replace", expected: "first", text: "opening" },
					{ op: "replace", expected: "third", text: "final" },
				],
				{ changeId: "call_two", turnId: "turn_two" },
			);
		});
		await waitFor(() => expect(body(backend)).toContain("opening line"));
		expect(body(backend)).toContain("final line");
		// Zero right-margin review cards and zero amber change pill.
		expect(q("[data-document-change]")).toBeNull();
		expect(q("[data-next-change]")).toBeNull();
		expect(q("[data-document-change-count]")).toBeNull();
		const noticeEl = await el("[data-document-notice='info']");
		expect(noticeEl.textContent).toContain("Atlas edited 2 places.");
		// Undo from the calm notice reverts both places and offers redo.
		await click("[data-undo-decision]");
		await waitFor(() => expect(body(backend)).toContain("first line"));
		expect(body(backend)).toContain("third line");
		await el("[data-undo-decision]");
		await click("[data-undo-decision]");
		await waitFor(() => expect(body(backend)).toContain("opening line"));
		expect(body(backend)).toContain("final line");
		// Per-place undo is also available in History.
		await toggleHistory();
		await waitFor(() => expect(document.querySelectorAll("[data-recent-decisions] button[aria-label^='Undo']")).toHaveLength(2));
	});

	it("shows in a standalone grouped ChangeNote which place was reverted and which is applied, and names the one the buttons decide", async () => {
		const backend = memory();
		const session = backend.client.open("doc");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		backend.agent(ATLAS).edit(
			"doc",
			[
				{ op: "replace", expected: "first", text: "opening" },
				{ op: "replace", expected: "second", text: "next" },
				{ op: "replace", expected: "third", text: "final" },
			],
			{ changeId: "call_three", turnId: "turn_three" },
		);
		await waitFor(() => expect(session.changes.get()).toHaveLength(3));
		function LiveGrouped() {
			const [group, setGroup] = useState(() => session.changes.get());
			useEffect(() => session.changes.subscribe(() => setGroup(session.changes.get())), []);
			return (
				<ChangeNote
					change={group[0]!}
					group={group}
					active
					primary
					readOnly={false}
					session={session}
					onReveal={() => {}}
					onHistory={() => {}}
					notify={() => {}}
				/>
			);
		}
		render(<LiveGrouped />);
		const statuses = () => [...document.querySelectorAll("[data-place-status]")].map((row) => row.getAttribute("data-place-status")).sort();
		await waitFor(() => expect(statuses()).toEqual(["applied", "applied", "applied"]));
		await click("[data-revert-place]");
		await waitFor(() => expect(statuses()).toEqual(["applied", "applied", "reverted"]));
		expect(q("[data-revert-change]")!.textContent).toBe("Revert remaining 2");
		await click("[data-keep-place]");
		await waitFor(() => expect(statuses()).toEqual(["applied", "kept", "reverted"]));
		expect(q("[data-revert-change]")!.textContent).toBe("Revert remaining");
		expect(q("[data-keep-change]")!.textContent).toBe("Keep remaining");
		expect(document.querySelectorAll("[data-document-change]")).toHaveLength(1);
		session.close();
	});

	it("shows each slide of one change as it is, and its buttons name and decide the one that is left", async () => {
		const place = (key: string, label: string, status: "pending" | "kept" | "reverted") => ({
			key,
			label,
			status,
			kind: "replaced" as const,
			detail: "text · 1 element",
		});
		const change: AgentChange = {
			id: "call_slides",
			author: { kind: "agent", agent: ATLAS },
			turnId: "turn",
			createdAt: 0,
			summary: "Edited 3 slides",
			anchors: [],
			edits: [{ kind: "replaced", label: "Slide 1 · Title", before: { text: "Summer" }, after: { text: "Winter" } }],
			places: [
				place("s1", "Slide 1 · Winter", "reverted"),
				place("s2", "Slide 2 · Costs", "kept"),
				place("s3", "Slide 3 · Plan", "pending"),
			],
			status: "pending",
			revertible: true,
		};
		const revertChange = vi.fn(async () => ({ ok: true as const }));
		const keepChange = vi.fn();
		const session = { revertChange, keepChange, undoRevertChange: vi.fn() } as unknown as DocumentSession;
		render(
			<ChangeNote
				change={change}
				active
				primary
				readOnly={false}
				session={session}
				onReveal={() => {}}
				onHistory={() => {}}
				notify={() => {}}
			/>,
		);
		const row = (key: string) => q(`[data-change-place-row='${key}']`)!;
		expect(row("s1").textContent).toBe("Slide 1 · WinterReverted · text · 1 element");
		expect(row("s2").textContent).toContain("Kept");
		expect(row("s3").textContent).toContain("Applied");
		expect(document.querySelectorAll("[data-revert-place], [data-keep-place]")).toHaveLength(0);
		expect(q("[data-revert-change]")!.getAttribute("aria-label")).toBe("Revert Slide 3 · Plan");
		expect(q("[data-keep-change]")!.getAttribute("aria-label")).toBe("Keep Slide 3 · Plan");
		await click("[data-revert-change]");
		expect(revertChange).toHaveBeenCalledWith("call_slides", "s3");
	});

	it("sends to the agent that was started already when the first attempt to send failed", async () => {
		const spawned: AgentRef = { sessionId: "ses_new", name: "studio", nodeId: "n1", agentId: "ag_new" };
		const start = vi.fn<() => Promise<AgentRef>>().mockResolvedValue(spawned);
		const backend = memory();
		const session = backend.client.open("doc");
		const send = vi.spyOn(session, "sendThreads").mockRejectedValueOnce(new Error("offline"));
		const agents: DocumentAgents = {
			targets: [],
			newAgentMachines: [{ nodeId: "n1", name: "studio", start }],
			missingAccess: () => undefined,
			activeId: undefined,
			select: () => {},
			track: () => {},
			ask: () => {},
		};
		const notify = vi.fn();
		const bar = () => render(<BatchBar session={session} threads={[]} agents={agents} lastAgent={undefined} notify={notify} />);
		const first = bar();
		await click("[data-send-comments]");
		await waitFor(() => expect(notify).toHaveBeenCalledWith("The comments were not sent: offline", "error"));
		// Docking the new agent can move the bar to another place.
		first.unmount();
		bar();
		send.mockResolvedValue({ delivery: "announced" } as never);
		await click("[data-send-comments]");
		await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(start).toHaveBeenCalledTimes(1);
		expect(send.mock.lastCall![0].to).toEqual(spawned);

		// That agent has its comments now: the next new agent is a new one.
		await waitFor(() => expect(q<HTMLButtonElement>("[data-send-comments]")!.disabled).toBe(false));
		await click("[data-send-comments]");
		await waitFor(() => expect(start).toHaveBeenCalledTimes(2));
		session.close();
	});
});

describe("solid primary button ownership (Round 3 rules)", () => {
	it("fills bulk Accept all only after explicit selection, never from the first-visible fallback", async () => {
		const backend = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "deck", type: "slides", title: "Deck" }] });
		mount("deck", { backend, modes: { slides: async () => ({ default: slidesMode }) } });
		await waitFor(() => expect(q("[data-slide-stage]")).not.toBeNull());
		await enableReview();
		const titleId = document.querySelector("[data-el]")!.getAttribute("data-el")!;
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit(
					"deck",
					[
						{ op: "replace_text", id: titleId, find: "Deck", replace: "Opening" } as never,
						{ op: "add_slide", layout: "title", content: { title: "Second title" } } as never,
					],
					{ changeId: "call_bulk", turnId: "turn_bulk" },
				);
		});
		await el("[data-document-change-count='2']");
		if (!q("[data-proposal]")) await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(q("[data-proposal-places]")).not.toBeNull());
		const bulk = [...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")].find((b) =>
			b.textContent?.includes("Accept all"),
		)!;
		expect(bulk).toBeTruthy();
		expect(bulk.className).not.toContain("bg-accent");
		expect(bulk.textContent).toContain("Accept all 2");
		await click("[data-proposal]");
		await waitFor(() => expect(bulk.className).toContain("bg-accent"));
	});

	it("renders no Keep/Revert buttons on a standalone ChangeNote for an owner-replaced change", async () => {
		const change: AgentChange = {
			id: "chg_replaced",
			author: { kind: "agent", agent: ATLAS },
			turnId: "t",
			createdAt: 0,
			summary: "Edited a cell",
			anchors: [],
			status: "pending",
			replaced: true,
			revertible: true,
		};
		render(
			<ChangeNote
				change={change}
				active
				primary
				readOnly={false}
				session={{} as DocumentSession}
				onReveal={() => {}}
				onHistory={() => {}}
				notify={() => {}}
			/>,
		);
		const card = await el("[data-document-change][data-replaced]");
		expect(card.textContent).toContain("Replaced by you");
		expect(card.querySelector("[data-keep-change], [data-revert-change]")).toBeNull();
	});
});

describe("solid primary button ownership extra rules (Round 3 review)", () => {
	it("does not let wide slides hover steal the fill (hover highlights only)", async () => {
		const backend = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "deck", type: "slides", title: "Deck" }] });
		mount("deck", { backend, modes: { slides: async () => ({ default: slidesMode }) } });
		await waitFor(() => expect(q("[data-slide-stage]")).not.toBeNull());
		const titleId = document.querySelector("[data-el]")!.getAttribute("data-el")!;
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("deck", [{ op: "add_slide", layout: "title", content: { title: "Second title" } } as never], {
					changeId: "seed_slide",
					turnId: "turn_seed",
				});
		});
		await waitFor(() => expect(document.querySelectorAll("[data-slide-thumb]")).toHaveLength(2));
		const thumbs = () => [...document.querySelectorAll<HTMLElement>("[data-slide-thumb]")];
		await act(async () => {
			fireEvent.click(thumbs()[1]!);
		});
		await waitFor(() => expect(q("[data-slide-stage]")?.textContent).toContain("Second title"));
		const secondTitleId = [...document.querySelectorAll("[data-el]")]
			.find((node) => node.textContent?.includes("Second title"))!
			.getAttribute("data-el")!;
		await act(async () => {
			fireEvent.click(thumbs()[0]!);
		});
		await enableReview();
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("deck", [{ op: "replace_text", id: titleId, find: "Deck", replace: "Opening" } as never], {
					changeId: "call_hover_a",
					turnId: "turn_ha",
				});
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toContain("1 proposal"));
		await act(async () => {
			backend
				.agent(ECHO)
				.edit("deck", [{ op: "replace_text", id: secondTitleId, find: "Second title", replace: "Updated title" } as never], {
					changeId: "call_hover_b",
					turnId: "turn_hb",
				});
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("2 proposals"));
		await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(document.querySelectorAll("[data-proposal-action='accept']").length).toBe(2));
		const accepts = () => [...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")];
		const filledIdx = () => accepts().findIndex((b) => b.className.includes("bg-accent"));
		// Explicitly pick the first card: it owns the fill.
		await click("[data-proposal]");
		await waitFor(() => expect(filledIdx()).toBe(0));
		// Hover the second proposal's mark on slide 2: hover highlights that mark without stealing the fill.
		await act(async () => {
			fireEvent.click(thumbs()[1]!);
		});
		const secondEl = await el<HTMLElement>(`[data-el='${secondTitleId}'][data-doc-change]`);
		const frame = () => q<HTMLElement>(`[data-proposed-element='${secondTitleId}']`)!;
		const inactiveClass = frame().className;
		await act(async () => {
			fireEvent.pointerMove(secondEl);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 300));
		});
		await waitFor(() => expect(frame().className).not.toBe(inactiveClass));
		expect(frame().className).toContain("border-2");
		expect(filledIdx()).toBe(0);
	});

	it("fills at most one first-visible proposal card by fallback, never two", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("doc", [{ op: "replace", expected: "first", text: "opening" }], { changeId: "call_ghost_a", turnId: "turn_ga" });
		});
		await el("[data-document-change-count='1']");
		await act(async () => {
			backend
				.agent(ECHO)
				.edit("doc", [{ op: "replace", expected: "third", text: "final" }], { changeId: "call_ghost_b", turnId: "turn_gb" });
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("2 proposals"));
		if (!q("[data-proposal-action='accept']")) await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(document.querySelectorAll("[data-proposal-action='accept']").length).toBe(2));
		const accepts = [...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")];
		const filled = accepts.filter((b) => b.className.includes("bg-accent"));
		// Exactly one filled Accept (first fully visible fallback), never two.
		expect(filled.length).toBe(1);
		expect(filled[0]).toBe(accepts[0]);
	});

	it("gives no second filled button while the docked agent waits (approval precedence)", async () => {
		const waitingAtlas = TARGETS.map((target) => (target.ref === ATLAS ? { ...target, mark: "waiting" as const } : target));
		const { backend } = mount("doc", { targets: waitingAtlas, startActiveId: "n1:atlas" });
		await field();
		await enableReview();
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("doc", [{ op: "replace", expected: "third", text: "short" }], { changeId: "call_wait", turnId: "turn_wait" });
		});
		await el("[data-document-change-count='1']");
		if (!q("[data-proposal]")) await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(q("[data-proposal-action='accept']")).not.toBeNull());
		const accepts = [...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")];
		// Docked Atlas waits: its approval owns the screen fill, so no Accept is filled.
		expect(accepts.filter((b) => b.className.includes("bg-accent")).length).toBe(0);
	});
	it("fills Accept for a pure text deletion proposal", async () => {
		const { backend } = mount("doc");
		await field();
		await enableReview();
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("doc", [{ op: "replace", expected: "third line is long", text: "" }], { changeId: "call_del", turnId: "turn_del" });
		});
		await el("[data-document-change-count='1']");
		if (!q("[data-proposal]")) await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(q("[data-proposal-action='accept']")).not.toBeNull());
		await click("[data-proposal]");
		await waitFor(() =>
			expect(
				[...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")].filter((b) =>
					b.className.includes("bg-accent"),
				).length,
			).toBe(1),
		);
	});

	it("clears hover highlight on pointer leave (no stuck mark)", async () => {
		const backend = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "deck", type: "slides", title: "Deck" }] });
		mount("deck", { backend, modes: { slides: async () => ({ default: slidesMode }) } });
		await waitFor(() => expect(q("[data-slide-stage]")).not.toBeNull());
		const titleId = document.querySelector("[data-el]")!.getAttribute("data-el")!;
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("deck", [{ op: "add_slide", layout: "title", content: { title: "Second title" } } as never], {
					changeId: "seed_leave",
					turnId: "turn_seed_l",
				});
		});
		await waitFor(() => expect(document.querySelectorAll("[data-slide-thumb]")).toHaveLength(2));
		const thumbs = () => [...document.querySelectorAll<HTMLElement>("[data-slide-thumb]")];
		await act(async () => {
			fireEvent.click(thumbs()[1]!);
		});
		await waitFor(() => expect(q("[data-slide-stage]")?.textContent).toContain("Second title"));
		const secondTitleId = [...document.querySelectorAll("[data-el]")]
			.find((node) => node.textContent?.includes("Second title"))!
			.getAttribute("data-el")!;
		await act(async () => {
			fireEvent.click(thumbs()[0]!);
		});
		await enableReview();
		await act(async () => {
			backend
				.agent(ATLAS)
				.edit("deck", [{ op: "replace_text", id: titleId, find: "Deck", replace: "Opening" } as never], {
					changeId: "call_leave_a",
					turnId: "turn_la",
				});
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toContain("1 proposal"));
		await act(async () => {
			backend
				.agent(ECHO)
				.edit("deck", [{ op: "replace_text", id: secondTitleId, find: "Second title", replace: "Updated title" } as never], {
					changeId: "call_leave_b",
					turnId: "turn_lb",
				});
		});
		await waitFor(() => expect(q("[data-next-change]")?.textContent).toBe("2 proposals"));
		await click("[data-document-panel-toggle='comments']");
		await waitFor(() => expect(document.querySelectorAll("[data-proposal-action='accept']").length).toBe(2));
		const accepts = () => [...document.querySelectorAll<HTMLButtonElement>("[data-proposal-action='accept']")];
		const filledIdx = () => accepts().findIndex((b) => b.className.includes("bg-accent"));
		// Explicit first card owns the fill; hover the second mark, then leave.
		await click("[data-proposal]");
		await waitFor(() => expect(filledIdx()).toBe(0));
		await act(async () => {
			fireEvent.click(thumbs()[1]!);
		});
		const secondEl = await el<HTMLElement>(`[data-el='${secondTitleId}'][data-doc-change]`);
		const frame = () => q<HTMLElement>(`[data-proposed-element='${secondTitleId}']`)!;
		const inactiveClass = frame().className;
		await act(async () => {
			fireEvent.pointerMove(secondEl);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 300));
		});
		await waitFor(() => expect(frame().className).not.toBe(inactiveClass));
		expect(frame().className).toContain("border-2");
		const editor = secondEl.closest<HTMLElement>("[data-document-canvas]")!;
		expect(editor).not.toBeNull();
		await act(async () => {
			fireEvent.pointerLeave(editor);
		});
		await act(async () => {
			await new Promise((r) => setTimeout(r, 200));
		});
		// No stuck mark: hover highlight is gone and the explicit fill is unchanged.
		await waitFor(() => expect(frame().className).toBe(inactiveClass));
		expect(filledIdx()).toBe(0);
	});
});
