/** The 30-day Trash: moving a document there, restoring it, and deleting it for good from the list. */
import { createStore } from "@pika/documents";
import { docAddress, entryForItem, type UnsavedItem } from "@pika/documents/browser";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsList } from "../src/documents/DocumentsList";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { ModeLoaders } from "../src/documents/registry";
import type { DocumentTrashClient, TrashCapability, TrashedDocument } from "../src/documents/trash";
import { ApiError } from "../src/lib/api";
import { renderWithApi } from "./support/render";

const SOURCE = "The first line stays.\nThe second line will change.";
const loaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };
const DAY = 86_400_000;
const NOW = Date.now();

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
const confirmButton = (label: string) =>
	Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent === label);

interface TrashShape {
	restoreDocument: ReturnType<typeof vi.fn<(id: string) => Promise<import("@pika/documents").DocumentSummary>>>;
	purgeDocument: ReturnType<typeof vi.fn<(id: string, expectedTrashedAt?: number) => Promise<void>>>;
}

interface FakeTrashOptions {
	capability?: TrashCapability;
	probe?: () => Promise<TrashCapability>;
	listError?: () => unknown;
}

function memory(seed: { id: string; title: string }[] = [{ id: "doc", title: "Notes" }]) {
	return createMemoryDocuments({
		modules: [sampleModule],
		seed: seed.map((entry) => ({ ...entry, type: "text" as const, source: SOURCE })),
	});
}

/** The server half of Trash, kept in the test: what was deleted, what it holds, and what came back. */
function fakeTrash(backend: MemoryDocuments, initial: TrashedDocument[] = [], options: FakeTrashOptions = {}) {
	const trashed = new Map(initial.map((item) => [item.id, item]));
	const capability = createStore<TrashCapability>(options.capability ?? "supported");
	const shape: TrashShape = {
		restoreDocument: vi.fn(async (id: string) => {
			const item = trashed.get(id);
			if (!item) throw new ApiError(410, "This document was permanently removed");
			trashed.delete(id);
			const { trashedAt: _trashedAt, purgeAt: _purgeAt, ...summary } = item;
			backend.add(summary);
			return summary;
		}),
		purgeDocument: vi.fn(async (id: string, expectedTrashedAt?: number) => {
			const item = trashed.get(id);
			if (!item) throw new ApiError(410, "This document was permanently removed");
			if (expectedTrashedAt !== undefined && item.trashedAt !== expectedTrashedAt) {
				throw new ApiError(409, "This document changed in Trash; refresh the list and try again", { error: "conflict" });
			}
			trashed.delete(id);
		}),
	};
	const listTrashedDocuments = vi.fn(async (input: { query?: string; cursor?: string; limit?: number } = {}) => {
		if (options.listError) {
			const error = options.listError();
			if (error instanceof ApiError && error.status === 404) capability.set("unsupported");
			throw error;
		}
		capability.set("supported");
		const { cursor } = input;
		const all = [...trashed.values()].sort((a, b) => b.trashedAt - a.trashedAt);
		const start = cursor ? Number(cursor) : 0;
		return { items: all.slice(start, start + 50), ...(start + 50 < all.length && { next: String(start + 50) }) };
	});
	const probeTrash = vi.fn(async (): Promise<TrashCapability> => {
		if (options.probe) return options.probe();
		const known = capability.get();
		if (known !== "unknown") return known;
		try {
			await listTrashedDocuments({ limit: 1 });
		} catch (error) {
			if (error instanceof ApiError && error.status === 404) capability.set("unsupported");
		}
		return capability.get();
	});
	const client: DocumentTrashClient = {
		trashCapability: capability,
		probeTrash,
		listTrashedDocuments,
		restoreDocument: shape.restoreDocument,
		purgeDocument: shape.purgeDocument,
	};
	return { client, shape, trashed, capability, listTrashedDocuments, probeTrash };
}

let queryClient: QueryClient | undefined;
function CaptureQueryClient() {
	queryClient = useQueryClient();
	return null;
}

function Page({
	backend,
	trash,
	onTrashed,
}: {
	backend: MemoryDocuments;
	trash: DocumentTrashClient;
	onTrashed?: (item: TrashedDocument) => void;
}) {
	const [opened] = useState<string[]>([]);
	const client = Object.assign(backend.client, trash);
	if (onTrashed) {
		const originalDelete = backend.client.delete.bind(backend.client);
		const originalList = backend.client.list.bind(backend.client);
		client.delete = async (id: string, options?: { discardLocal?: boolean }) => {
			const item = (await originalList()).items.find((entry) => entry.id === id);
			await originalDelete(id, options);
			if (item) onTrashed({ ...item, trashedAt: Date.now(), purgeAt: Date.now() + 30 * DAY });
		};
	}
	return (
		<>
			<CaptureQueryClient />
			<DocumentsList client={client} loaders={loaders} onOpen={(id) => opened.push(id)} />
		</>
	);
}

function mount({
	seed,
	trashed: initial = [],
	backend: given,
	trash: trashOptions,
}: {
	seed?: { id: string; title: string }[];
	trashed?: TrashedDocument[];
	backend?: MemoryDocuments;
	trash?: FakeTrashOptions;
} = {}) {
	const backend = given ?? memory(seed);
	const trash = fakeTrash(backend, initial, trashOptions);
	queryClient = undefined;
	renderWithApi(
		<Page backend={backend} trash={trash.client} onTrashed={(item) => trash.trashed.set(item.id, item)} />,
		(async () => new Response("{}")) as typeof fetch,
	);
	return { backend, ...trash };
}

const trashedDoc = (overrides: Partial<TrashedDocument> = {}): TrashedDocument => ({
	id: "old",
	type: "text",
	title: "Old plan",
	createdAt: NOW - 40 * DAY,
	updatedAt: NOW - 3 * DAY,
	openThreads: 0,
	trashedAt: NOW - 3 * DAY,
	purgeAt: NOW + 27 * DAY,
	...overrides,
});

beforeEach(() => {
	localStorage.clear();
	vi.stubGlobal("innerWidth", 1_512);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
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

describe("Documents Trash", () => {
	it("moves a document to Trash from the list and offers a quick Restore in the toast", async () => {
		const { backend, shape } = mount();
		await el("[data-open-document='doc']");
		await click("[data-document-actions='doc']");
		await click("[data-delete-document]");
		expect(document.body.textContent).toContain('Move "Notes" to Trash?');
		expect(document.body.textContent).toContain("stay recoverable for 30 days");
		await act(async () => {
			fireEvent.click(confirmButton("Move to Trash")!);
		});
		await waitFor(() => expect(q("[data-open-document='doc']")).toBeNull());
		expect((await backend.client.list()).items).toHaveLength(0);

		const restore = await el<HTMLButtonElement>("[data-restore-trashed='doc']");
		expect(restore.textContent).toBe("Restore");
		expect(document.body.textContent).toContain('"Notes" was moved to Trash.');

		await act(async () => {
			fireEvent.click(restore);
		});
		await waitFor(() => expect(shape.restoreDocument).toHaveBeenCalledWith("doc"));
		await waitFor(() => expect(q("[data-open-document='doc']")).not.toBeNull());
		await waitFor(() => expect(document.body.textContent).toContain('"Notes" was restored.'));
	});

	it("lists trashed documents with the days left, and restores one into the active list", async () => {
		const { backend, shape, trashed } = mount({ trashed: [trashedDoc()] });
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		const row = await el("[data-trashed-document='old']");
		expect(row.textContent).toContain("Old plan");
		expect(row.textContent).toContain("Text");
		expect(row.textContent).toContain("Deleted 3 days ago");
		expect(row.textContent).toContain("Permanently removed in 27 days");

		await act(async () => {
			fireEvent.click(q<HTMLButtonElement>("[data-restore-document='old']")!);
		});
		await waitFor(() => expect(shape.restoreDocument).toHaveBeenCalledWith("old"));
		await waitFor(() => expect(trashed.has("old")).toBe(false));
		await waitFor(() => expect(document.body.textContent).toContain('"Old plan" was restored.'));

		await act(async () => {
			fireEvent.click(q<HTMLButtonElement>("[data-trash-back]")!);
		});
		await waitFor(() => expect(q("[data-open-document='old']")).not.toBeNull());
		expect((await backend.client.list()).items.map((item) => item.id)).toContain("old");
	});

	it("deletes permanently only after a confirmation that names the document", async () => {
		const gone = trashedDoc({ id: "gone", title: "Gone soon" });
		const { shape, trashed } = mount({ trashed: [gone] });
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await el("[data-trashed-document='gone']");

		// The overflow menu of the row carries the destructive action.
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[aria-label='Actions for Gone soon']")!);
		});
		const purge = await el("[data-slot='dropdown-menu-item'], [role='menuitem']");
		expect(document.body.textContent).toContain("Delete permanently…");
		await act(async () => {
			fireEvent.click(purge);
		});

		const dialog = await el("[data-dialog='purge-document']");
		expect(dialog.textContent).toContain('Delete "Gone soon" permanently?');
		expect(dialog.textContent).toContain("permanently removed");
		expect(dialog.textContent).toContain("attachments");
		// Cancel is the first focus of the dialog.
		await waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));

		await act(async () => {
			fireEvent.click(confirmButton("Cancel")!);
		});
		await waitFor(() => expect(q("[data-dialog='purge-document']")).toBeNull());
		expect(shape.purgeDocument).not.toHaveBeenCalled();
		expect(q("[data-trashed-document='gone']")).not.toBeNull();

		await act(async () => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[aria-label='Actions for Gone soon']")!);
		});
		await act(async () => {
			fireEvent.click(
				[...document.querySelectorAll<HTMLElement>("[role='menuitem'], [data-slot='dropdown-menu-item']")].find((item) =>
					item.textContent?.includes("Delete permanently"),
				)!,
			);
		});
		await el("[data-dialog='purge-document']");
		await act(async () => {
			fireEvent.click(confirmButton("Delete permanently")!);
		});
		await waitFor(() => expect(shape.purgeDocument).toHaveBeenCalledWith("gone", gone.trashedAt));
		await waitFor(() => expect(q("[data-trashed-document='gone']")).toBeNull());
		expect(trashed.has("gone")).toBe(false);
		await waitFor(() => expect(document.body.textContent).toContain('"Gone soon" was permanently removed.'));
	});

	it("shows the empty state when Trash holds nothing", async () => {
		mount();
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await waitFor(() => expect(document.body.textContent).toContain("Trash is empty"));
		expect(document.body.textContent).toContain("Deleted documents stay here for 30 days.");
	});

	it("says cleanly when a document is already purged, and when the server cannot be reached", async () => {
		const gone = trashedDoc({ id: "gone", title: "Already gone" });
		const { shape, trashed } = mount({ trashed: [gone] });
		shape.restoreDocument.mockImplementationOnce(async (id: string) => {
			trashed.delete(id);
			throw new ApiError(410, "This document was permanently removed");
		});
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await el("[data-trashed-document='gone']");
		await act(async () => {
			fireEvent.click(q<HTMLButtonElement>("[data-restore-document='gone']")!);
		});
		await waitFor(() => expect(q("[data-trashed-document='gone']")).toBeNull());
		expect(document.body.textContent).toContain('"Already gone" was already permanently removed.');

		shape.restoreDocument.mockRejectedValueOnce(new Error("Failed to fetch"));
		const other = trashedDoc({ id: "here", title: "Still here" });
		// A second mount with a network failure on restore keeps the row and names the failure.
		cleanup();
		const second = mount({ trashed: [other] });
		second.shape.restoreDocument.mockRejectedValueOnce(new Error("Failed to fetch"));
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await el("[data-trashed-document='here']");
		await act(async () => {
			fireEvent.click(q<HTMLButtonElement>("[data-restore-document='here']")!);
		});
		await waitFor(() => expect(document.body.textContent).toContain('"Still here" was not restored: Failed to fetch'));
		expect(q("[data-trashed-document='here']")).not.toBeNull();
	});

	it("never promises Trash recovery while capability is unknown or unsupported, and shows an upgrade hint when Trash is opened on 404", async () => {
		const never = new Promise<TrashCapability>(() => {});
		const unknown = mount({ trash: { capability: "unknown", probe: () => never } });
		await el("[data-open-document='doc']");
		await click("[data-document-actions='doc']");
		expect(document.body.textContent).toContain("Delete…");
		expect(document.body.textContent).not.toContain("Move to Trash");
		await click("[data-delete-document]");
		expect(document.body.textContent).toContain('Delete "Notes"?');
		expect(document.body.textContent).not.toContain("recoverable for 30 days");
		expect(document.body.textContent).not.toContain("move to Trash");
		expect(confirmButton("Delete")).not.toBeUndefined();
		await act(async () => {
			fireEvent.click(confirmButton("Delete")!);
		});
		await waitFor(() => expect(q("[data-open-document='doc']")).toBeNull());
		expect((await unknown.backend.client.list()).items).toEqual([]);
		expect(q("[data-restore-trashed='doc']")).toBeNull();
		expect(document.body.textContent).not.toContain("moved to Trash");

		cleanup();
		mount({ trash: { capability: "unknown", listError: () => new ApiError(404, "Unknown route", { error: "not_found" }) } });
		await el("[data-open-document='doc']");
		await click("[data-document-actions='doc']");
		await waitFor(() => expect(document.body.textContent).toContain("Delete…"));
		expect(document.body.textContent).not.toContain("Move to Trash");
		await act(async () => {
			fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
		});
		await click("[data-open-trash]");
		const hint = await el("[data-trash-upgrade]");
		expect(hint.textContent).toContain("newer Pika server");
		expect(document.body.textContent).not.toContain("Deleted documents stay here");
	});

	it("requires explicit acknowledgment before deleting a document with unsynced local body edits", async () => {
		const backend = memory();
		const session = backend.client.open("doc");
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		await act(async () => backend.pause());
		await act(async () => {
			session.doc.transact(() => {
				const body = session.doc.getText("body");
				body.insert(body.length, " Offline.");
			}, session.localOrigin);
		});
		await act(async () => session.stored());
		session.close();

		const { shape, trashed } = mount({ backend });
		await el("[data-open-document='doc']");
		await click("[data-document-actions='doc']");
		expect(document.body.textContent).toContain("Move to Trash…");
		await click("[data-delete-document]");
		await waitFor(() => expect(document.body.textContent).toContain("1 edit that was not saved on the server will be lost for good."));
		expect(document.body.textContent).toContain("Trash cannot bring them back.");
		const confirm = confirmButton("Move to Trash") as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await act(async () => {
			fireEvent.click(confirm);
		});
		expect(q("[data-open-document='doc']")).not.toBeNull();
		expect(shape.purgeDocument).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(q("[data-ack-local-edits]")!);
		});
		await waitFor(() => expect((confirmButton("Move to Trash") as HTMLButtonElement).disabled).toBe(false));
		await act(async () => {
			fireEvent.click(confirmButton("Move to Trash")!);
		});
		await waitFor(() => expect(q("[data-open-document='doc']")).toBeNull());
		expect(trashed.has("doc")).toBe(true);
	});

	it("requires explicit acknowledgment before deleting a document with a refused reply", async () => {
		const backend = memory();
		const outbox = backend.client.outbox!;
		const holder = outbox.open(docAddress("doc"));
		await holder.ready;
		await holder.put(
			entryForItem(
				"refused-reply",
				{
					command: { type: "thread.reply", threadId: "thr_1", messageId: "msg_1", text: "Late reply" },
					quote: "second line",
					code: "not_found",
				} as UnsavedItem,
				{ state: "returned", reason: "The comment was deleted" },
			),
		);
		await holder.close();

		mount({ backend });
		await el("[data-open-document='doc']");
		await click("[data-document-actions='doc']");
		await click("[data-delete-document]");
		await waitFor(() => expect(document.body.textContent).toContain("1 reply or edit that could not be saved will be lost for good."));
		expect((confirmButton("Move to Trash") as HTMLButtonElement).disabled).toBe(true);
		await act(async () => {
			fireEvent.click(confirmButton("Cancel")!);
		});
		await el("[data-open-document='doc']");
	});

	it("dismisses an open purge dialog when the row changes on refresh and passes expectedTrashedAt", async () => {
		const item = trashedDoc({ id: "gone", title: "Gone soon" });
		const { shape, trashed } = mount({ trashed: [item] });
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await el("[data-trashed-document='gone']");
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[aria-label='Actions for Gone soon']")!);
		});
		await act(async () => {
			fireEvent.click(
				[...document.querySelectorAll<HTMLElement>("[role='menuitem'], [data-slot='dropdown-menu-item']")].find((entry) =>
					entry.textContent?.includes("Delete permanently"),
				)!,
			);
		});
		await el("[data-dialog='purge-document']");
		await act(async () => {
			trashed.set("gone", { ...item, title: "Renamed elsewhere", trashedAt: item.trashedAt + 1_000 });
			await queryClient!.invalidateQueries({ queryKey: ["documents", "trash"] });
		});
		await waitFor(() => expect(q("[data-dialog='purge-document']")).toBeNull());
		expect(shape.purgeDocument).not.toHaveBeenCalled();
	});

	it("handles a stale purge conflict with a toast and a list refresh", async () => {
		const item = trashedDoc({ id: "gone", title: "Gone soon" });
		const { shape } = mount({ trashed: [item] });
		shape.purgeDocument.mockRejectedValueOnce(
			new ApiError(409, "This document changed in Trash; refresh the list and try again", { error: "conflict" }),
		);
		await el("[data-open-document='doc']");
		await click("[data-open-trash]");
		await el("[data-trashed-document='gone']");
		await act(async () => {
			fireEvent.click(document.querySelector<HTMLButtonElement>("[aria-label='Actions for Gone soon']")!);
		});
		await act(async () => {
			fireEvent.click(
				[...document.querySelectorAll<HTMLElement>("[role='menuitem'], [data-slot='dropdown-menu-item']")].find((entry) =>
					entry.textContent?.includes("Delete permanently"),
				)!,
			);
		});
		await el("[data-dialog='purge-document']");
		await act(async () => {
			fireEvent.click(confirmButton("Delete permanently")!);
		});
		await waitFor(() => expect(document.body.textContent).toContain("This document changed in another tab; list refreshed."));
		expect(shape.purgeDocument).toHaveBeenCalledWith("gone", item.trashedAt);
		expect(q("[data-trashed-document='gone']")).not.toBeNull();
	});
});
