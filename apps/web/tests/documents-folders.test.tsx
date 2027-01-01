/** Folders and tags of the library: the tree in the sidebar, filters, moving, renaming, and servers that have none of it. */
import { textModule } from "@pika/docs-text";
import { createStore, DocumentError, type DocumentQuery, type DocumentsClient, type DocumentSummary } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { onlineManager } from "@tanstack/react-query";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { withLibrary } from "../src/documents/dev/memoryLibrary";
import { type FolderNode, folderTree, renamedFolder } from "../src/documents/library";
import textMode from "../src/documents/modes/text";
import { SidebarContent } from "../src/nodes/chrome/SidebarColumn";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };
const SEED = [
	{ id: "doc_graphs", title: "Graphs", folder: "Research/Maths/Graphs", source: "#maths\n" },
	{ id: "doc_talk", title: "Talk", folder: "Research", source: "#maths #talk\n" },
	{ id: "doc_plan", title: "Plan", folder: "Work", source: "Words.\n" },
	{ id: "doc_lone", title: "Lone", folder: "", source: "Words.\n" },
];

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const el = (selector: string) =>
	waitFor(() => {
		const found = q(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (target: string | Element) => {
	const at = typeof target === "string" ? await el(target) : target;
	await act(async () => void fireEvent.click(at));
};
const button = (name: string) => all("button").find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name)!;
const typeFolder = async (words: string) => {
	const input = await el("[data-folder-input]");
	await act(async () => void fireEvent.change(input, { target: { value: words } }));
};
const dialog = () => q("[data-folder-dialog]")?.textContent ?? "";
const submit = () => q("[data-folder-submit]") as HTMLButtonElement;
const openRowMenu = (id: string) => click(`[data-document-actions='${id}']`);
const rows = () => all("[data-open-document]").map((row) => row.dataset.openDocument);
const listed = (...ids: string[]) => waitFor(() => expect(rows().sort()).toEqual(ids.sort()));
const tree = () => all("[data-folder-filter]").map((row) => row.dataset.folderFilter);

async function open(
	wrap: (client: DocumentsClient) => DocumentsClient = (client) => client,
	seed: readonly (typeof SEED)[number][] = SEED,
) {
	const memory = createMemoryDocuments({ modules: [textModule], seed: seed.map(({ folder: _, ...each }) => ({ ...each, type: "text" })) });
	const library = withLibrary(memory);
	for (const { id, folder } of seed) library.file(id, folder);
	const real = wrap(library.client);
	const asked: DocumentQuery[] = [];
	const client: DocumentsClient = {
		...real,
		list: (query = {}) => {
			asked.push(query);
			return real.list(query);
		},
	};
	function Harness() {
		const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
		const [id, setId] = useState<string>();
		return (
			<WorkspaceShellProvider store={store}>
				<DocumentsWorkspace
					client={client}
					loaders={{ text: async () => ({ default: textMode }) }}
					darwinDesktop={false}
					column={COLUMN}
					activityRail={<SidebarContent />}
					{...(id ? { documentId: id } : {})}
					onOpenDocument={setId}
					keysRef={{ current: {} }}
					agents={{ targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} }}
				/>
			</WorkspaceShellProvider>
		);
	}
	renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
	return { memory, library, client, asked };
}

describe("the tree of folders", () => {
	it("has the folders between, which the server does not name, and counts what is below", () => {
		const names = (nodes: readonly FolderNode[]): unknown[] => nodes.map(({ path, count, children }) => [path, count, ...names(children)]);
		expect(
			names(
				folderTree([
					{ path: "b/x/deep", count: 2 },
					{ path: "b", count: 1 },
					{ path: "B", count: 4 },
					{ path: "a/x", count: 3 },
				]),
			),
		).toEqual([
			["a", 3, ["a/x", 3]],
			["b", 3, ["b/x", 2, ["b/x/deep", 2]]],
			["B", 4],
		]);
	});

	it("knows where a folder is after another got a new name", () => {
		expect([
			renamedFolder("a/b", "a", "c/d"),
			renamedFolder("a", "a", "c"),
			renamedFolder("ab", "a", "c"),
			renamedFolder("a/b", "a", ""),
		]).toEqual(["c/d/b", "c", "ab", "b"]);
	});

	it("shows what is in a folder and below it, in none, and all again", async () => {
		const { asked } = await open();
		await el("[data-folder-tree]");
		expect(tree()).toEqual(["all", "unfiled", "Research", "Research/Maths", "Research/Maths/Graphs", "Work"]);
		expect(q("[data-folder-filter='Research']")?.getAttribute("aria-label")).toBe("Research, 2 documents");
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		await click("[data-folder-filter='Research']");
		await listed("doc_graphs", "doc_talk");
		expect(q("[data-folder-filter='Research']")?.getAttribute("aria-current")).toBe("true");
		expect(q("[data-filter-chip='folder']")?.textContent).toBe("Research");
		await click("[data-folder-filter='unfiled']");
		await listed("doc_lone");
		expect(asked.at(-1)).toEqual({ folder: "" });
		expect(q("[data-filter-chip='folder']")?.textContent).toBe("Unfiled");
		await click(button("Show all, not only Unfiled"));
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		expect(asked.at(-1)).toEqual({});
		expect(q("[data-filter-chip]")).toBeNull();
	});

	it("folds", async () => {
		await open();
		await click("[data-folder-toggle='Research']");
		expect(tree()).toEqual(["all", "unfiled", "Research", "Work"]);
		expect(button("Unfold Research").getAttribute("aria-expanded")).toBe("false");
		await click("[data-folder-toggle='Research']");
		expect(tree()).toHaveLength(6);
	});

	it("is left out while nothing is filed, but a document can still be moved", async () => {
		await open(undefined, [{ ...SEED[3]! }]);
		await el("[data-documents-view]");
		await listed("doc_lone");
		expect(q("[data-folder-tree]")).toBeNull();
		await openRowMenu("doc_lone");
		await click("[data-move-document]");
		await typeFolder("First");
		await click(submit());
		await el("[data-folder-filter='First']");
	});

	it("combines with a tag, and takes each of them off alone", async () => {
		const { asked } = await open();
		await click("[data-folder-filter='Research/Maths']");
		await click("[data-tag-menu]");
		await click("[data-tag-filter='maths']");
		await listed("doc_graphs");
		expect(asked.at(-1)).toEqual({ folder: "Research/Maths", tag: "maths" });
		await click(button("Show all, not only Research/Maths"));
		await listed("doc_graphs", "doc_talk");
		expect(all("[data-filter-chip]").map((chip) => chip.dataset.filterChip)).toEqual(["tag"]);
	});

	it("leads out of Trash", async () => {
		const trash = {
			trashCapability: createStore("supported"),
			probeTrash: async () => "supported",
			listTrashedDocuments: async () => ({ items: [] }),
			restoreDocument: async () => undefined,
			purgeDocument: async () => undefined,
		};
		await open((real) => ({ ...real, ...trash }) as DocumentsClient);
		await el("[data-folder-tree]");
		await click("[data-open-trash]");
		expect(q("[data-documents-list]")).toBeNull();
		await click("[data-folder-filter='Work']");
		await listed("doc_plan");
	});
});

describe("moving a document", () => {
	it("goes to a folder that is there", async () => {
		const { library } = await open();
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		await openRowMenu("doc_lone");
		await click("[data-move-document]");
		await el("[data-folder-dialog]");
		expect(dialog()).toContain('Move "Lone"');
		// It is in none already.
		expect(submit().disabled).toBe(true);
		expect(all("[data-folder-choice]").map((choice) => choice.dataset.folderChoice)).toEqual(["Research", "Research/Maths/Graphs", "Work"]);
		await typeFolder("wo");
		expect(all("[data-folder-choice]")).toHaveLength(1);
		await click("[data-folder-choice='Work']");
		expect(dialog()).not.toContain("New folder");
		await click(submit());
		await waitFor(() => expect(q("[data-folder-dialog]")).toBeNull());
		expect(library.folderOf("doc_lone")).toBe("Work");
		await waitFor(() => expect(q("[data-folder-filter='Work']")?.getAttribute("aria-label")).toBe("Work, 2 documents"));
		await waitFor(() => expect(q("[data-document-row='doc_lone']")?.textContent).toContain("Work"));
	});

	it("makes a new folder in the one spelling, and says why one cannot be", async () => {
		const { library } = await open();
		await openRowMenu("doc_plan");
		await click("[data-move-document]");
		expect(((await el("[data-folder-input]")) as HTMLInputElement).value).toBe("Work");
		for (const [words, why] of [
			["a/../b", "no level named"],
			["a\\b", "no backslashes"],
			["a/b/c/d/e/f/g/h/i", "at most 8 levels"],
			["x".repeat(201), "at most 200 characters"],
		]) {
			await typeFolder(words!);
			expect(dialog()).toContain(why);
			expect(dialog()).not.toContain("`");
			expect(submit().disabled).toBe(true);
		}
		await typeFolder(" New //  Place / ");
		expect(dialog()).toContain("New folder");
		await click(submit());
		await el("[data-folder-filter='New/Place']");
		expect(library.folderOf("doc_plan")).toBe("New/Place");
		expect(tree()).not.toContain("Work");
	});

	it("takes it out of every folder", async () => {
		const { library } = await open();
		await openRowMenu("doc_plan");
		await click("[data-move-document]");
		await typeFolder("");
		expect(dialog()).toContain("In no folder");
		await click(submit());
		await waitFor(() => expect(library.folderOf("doc_plan")).toBe(""));
	});

	it("stays open and says what the server refused", async () => {
		await open((real) => ({ ...real, setFolder: async () => Promise.reject(new Error("The server is away")) }));
		await openRowMenu("doc_plan");
		await click("[data-move-document]");
		await typeFolder("Other");
		await click(submit());
		await waitFor(() => expect(dialog()).toContain("The server is away"));
		expect(submit().disabled).toBe(false);
	});

	it("does not take a document for unfiled whose folder is only not known", async () => {
		const setFolder = vi.fn(async (id: string, folder: string) => ({ id, folder }));
		const waiting: DocumentSummary = { id: "doc_old", type: "text", title: "Old", createdAt: 1, updatedAt: 1, openThreads: 0 };
		// It has edits that wait, and stands on a later page of the server's list.
		await open((real) => ({ ...real, setFolder, listLocal: async () => [{ id: "doc_old", waiting: 1, edits: 1, summary: waiting }] }));
		await openRowMenu("doc_old");
		await click("[data-move-document]");
		await el("[data-folder-dialog]");
		// So "in no folder" is a move like any other.
		expect(submit().disabled).toBe(false);
		await click(submit());
		await waitFor(() => expect(setFolder).toHaveBeenCalledWith("doc_old", ""));
	});
});

describe("renaming a folder", () => {
	const rename = async (path: string) => {
		await click(`[data-folder-actions='${path}']`);
		await click("[data-rename-folder]");
		await el("[data-folder-dialog]");
	};

	it("takes along what is below, and what one looks at", async () => {
		const { library } = await open();
		await click("[data-folder-filter='Research/Maths']");
		await listed("doc_graphs");
		await rename("Research");
		expect(submit().disabled).toBe(true);
		await typeFolder(" ");
		expect(dialog()).toContain("A folder needs a name");
		await typeFolder("Science");
		await click(submit());
		await el("[data-folder-filter='Science/Maths'][aria-current='true']");
		await listed("doc_graphs");
		expect([library.folderOf("doc_graphs"), library.folderOf("doc_talk")]).toEqual(["Science/Maths/Graphs", "Science"]);
		expect(q("[data-filter-chip='folder']")?.textContent).toBe("Science/Maths");
		// The row that had the focus is gone with the old name.
		await waitFor(() => expect(document.activeElement).toBe(q("[data-folder-filter='Science']")));
	});

	it("says when the two will be one", async () => {
		await open();
		await rename("Work");
		await typeFolder("Research");
		expect(dialog()).toContain("This folder exists");
		await typeFolder("Research/Work");
		expect(dialog()).not.toContain("This folder exists");
	});
});

describe("without folders on the server", () => {
	it.each(["not_found", "unavailable"] as const)("the list is as before (%s)", async (code) => {
		const missing = async () => Promise.reject(new DocumentError(code, "No such route"));
		await open((real) => ({ ...real, listFolders: missing, graph: missing, links: missing, setFolder: missing }));
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		expect(["[data-folder-tree]", "[data-documents-view]", "[data-tag-menu]", "[data-filter-chip]"].map(q)).toEqual([
			null,
			null,
			null,
			null,
		]);
		await openRowMenu("doc_plan");
		await el("[data-rename-document]");
		expect(q("[data-move-document]")).toBeNull();
	});

	it("the documents of this device are listed, and the folders come with the server", async () => {
		let isAway = true;
		const away = <T,>(answer: () => Promise<T>): Promise<T> =>
			isAway ? Promise.reject(new DocumentError("unavailable", "Away")) : answer();
		const local: DocumentSummary = { id: "doc_plan", type: "text", title: "Plan", createdAt: 1, updatedAt: 1, openThreads: 0 };
		await open((real) => ({
			...real,
			list: (query) => away(() => real.list(query)),
			listFolders: () => away(() => real.listFolders()),
			listLocal: async () => [{ id: "doc_plan", waiting: 0, summary: local }],
		}));
		await el("[data-documents-on-device]");
		expect([rows(), q("[data-folder-tree]")]).toEqual([["doc_plan"], null]);
		isAway = false;
		await click(button("Try again"));
		await el("[data-folder-tree]");
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		// They stay while the server is away again, and a folder then lists what this device has.
		isAway = true;
		await click("[data-folder-filter='Research']");
		await waitFor(() => expect(q("[data-documents-on-device]")?.textContent).toContain("These are all documents on this device"));
		expect(rows()).toEqual(["doc_plan"]);
	});

	it("the folders come when the connection does", async () => {
		let isAway = true;
		await open((real) => ({
			...real,
			listFolders: () => (isAway ? Promise.reject(new DocumentError("unavailable", "Away")) : real.listFolders()),
		}));
		await listed("doc_graphs", "doc_talk", "doc_plan", "doc_lone");
		expect(q("[data-folder-tree]")).toBeNull();
		isAway = false;
		await act(async () => {
			onlineManager.setOnline(false);
			onlineManager.setOnline(true);
		});
		await el("[data-folder-tree]");
	});
});
