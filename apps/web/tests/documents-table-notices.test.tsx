/** What the shell and the table say while something of the owner is only on this device. */

import type { MemoryTables } from "@pika/docs-table/memory";
import { sourceOf } from "@pika/docs-text";
import { CLOSE_UNAUTHORIZED, DocumentError, type DocumentSession, type DocumentsClient } from "@pika/documents";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "@pika/documents/browser";
import type { MemoryClient } from "@pika/documents/memory";
import { rowAnchor, type TableColumn, type TableOp } from "@pika/documents/table";
import { createMemoryDevice, type Device, Holder } from "@pika/outbox";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { ModeProps } from "../src/documents/mode";
import tableMode from "../src/documents/modes/table";
import { cellDraftsOf, keepCellDraft as keepDraft } from "../src/documents/modes/table/cells";
import type { GridController } from "../src/documents/modes/table/controller";
import { openRowPage } from "../src/documents/modes/table/page";
import { change, tableStore } from "../src/documents/modes/table/state";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { memoryTables, TABLE } from "./support/memory-table";
import { renderWithApi } from "./support/render";

const failingDevice = (): Device => {
	const mem = createMemoryDevice("full");
	const full = () => Promise.reject(new DOMException("full", "QuotaExceededError"));
	return {
		...mem,
		openHolder: full,
		casWrite: full,
		claimDeadHolder: async (address, newHolderId, oldHolderId, clock) => {
			const snap = await mem.readAddress(address);
			const copy = snap.copies.find((c) => c.holderId === oldHolderId);
			const claimed: import("@pika/outbox").Entry[] = [];
			const expectedById = new Map<string, { lastBy: string; rev: number } | null>();
			if (copy) {
				for (const op of copy.ops) {
					if (op.op === "put") {
						const entry = {
							...op.entry,
							holder: op.entry.state === "returned" ? undefined : newHolderId,
							lastBy: newHolderId,
							rev: clock.next(),
						};
						if (entry.holder === undefined) delete (entry as { holder?: string }).holder;
						claimed.push(entry);
						expectedById.set(entry.id, null);
					}
				}
			}
			if (claimed.length === 0) return { ok: true, claimed: [], rows: snap.rows };
			return {
				ok: false,
				fullDisk: true,
				claimed,
				expectedById,
				...(copy && { oldCopyKey: copy.storageKey }),
				releaseLock: () => {},
			};
		},
	};
};
const entriesOf = async (store: LocalStore, id = TABLE) =>
	(await store.outbox.list()).find((l) => l.address === docAddress(id))?.entries ?? [];
async function seedDraft(store: LocalStore, draft: Parameters<typeof keepDraft>[1], id = TABLE): Promise<void> {
	const h = store.outbox.open(docAddress(id));
	await h.ready;
	keepDraft(h, draft);
	await h.flush();
	await h.close();
}
const cellDraftCountIn = async (store: LocalStore, id = TABLE): Promise<number> => {
	const h = store.outbox.open(docAddress(id));
	await h.ready;
	const n = cellDraftsOf(h).length;
	await h.close();
	return n;
};

const LONG = Array.from({ length: 9 }, (_, i) => `- 第 ${i + 1} 项 item`).join("\n");
let backend: MemoryTables;
let local: LocalStore;

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target));
};
const press = (text: string) =>
	act(async () => void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === text)!));
const status = () => q("[data-document-connection]")?.textContent;
const mark = () => q("[data-document-mark]")?.textContent;
const wait = (ms = 40) => act(() => new Promise<void>((done) => setTimeout(done, ms)));

function Harness({ client, start }: { client: DocumentsClient; start?: string }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	const [id, setId] = useState(start);
	return (
		<WorkspaceShellProvider store={store}>
			<DocumentsWorkspace
				client={client}
				loaders={{ table: async () => ({ default: tableMode }) }}
				darwinDesktop={false}
				column={{ open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} }}
				activityRail={null}
				{...(id && { documentId: id })}
				onOpenDocument={setId}
				keysRef={{ current: {} }}
				agents={{ targets: [], missingAccess: () => undefined, activeId: "", select: () => {}, track: () => {}, ask: () => {} }}
				dock={() => null}
			/>
		</WorkspaceShellProvider>
	);
}
const mount = ({ client }: Pick<MemoryClient, "client">, start?: string) =>
	renderWithApi(<Harness client={client} {...(start && { start })} />, (async () => new Response("{}")) as typeof fetch);

const set = (rowId: string, cells: Record<string, string>): TableOp[] => [{ op: "cells.set", rows: [{ rowId, cells }] }];
/** An earlier visit that ended without a connection. It sends nothing in the background. */
async function leave(write: (session: DocumentSession) => void) {
	const visit = backend.addClient({ local: { ...local, list: async () => [] } });
	const session = visit.client.open(TABLE);
	await waitFor(() => expect(session.table?.schema.get()).toBeDefined());
	const query = session.table!.openQuery({ definition: {} });
	query.setWindow(0, 5);
	await waitFor(() => expect(query.rows.get().at(1)).toBeDefined());
	visit.setOnline(false);
	write(session);
	await wait();
	session.close();
	await wait();
}
const writeOnPage = (session: DocumentSession, rowId: string, text: string) => {
	const page = session.table!.openRowText(rowId);
	page.doc.transact(() => sourceOf(page.doc).insert(0, text), page.localOrigin);
	page.close();
};

async function backendWithRows(columns: TableColumn[] = []): Promise<MemoryTables> {
	const backend = await memoryTables({
		revision: 1,
		primaryColumnId: "col_name",
		columns: [
			{ id: "col_name", name: "Name", type: "text", options: {} },
			{ id: "col_note", name: "Note", type: "text", options: {} },
			...columns,
		],
		views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
	});
	backend.table(TABLE).edit({
		changeId: "chg_seed",
		ops: [
			{
				op: "rows.insert",
				rows: ["Library", "Signs", "Control"].map((name, i) => ({ rowId: `row_${i}`, cells: { col_name: name } })),
				place: "start",
			},
		],
	});
	return backend;
}

beforeEach(async () => {
	vi.stubGlobal("innerWidth", 1512);
	Element.prototype.scrollIntoView = () => {};
	local = createMemoryLocalStore();
	backend = await backendWithRows();
});
afterEach(async () => {
	cleanup();
	await local.outbox.removeAll(docAddress(TABLE));
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("a table that was deleted elsewhere", () => {
	const left = () =>
		[...document.querySelectorAll("[data-left]")].map((item) => [...item.querySelectorAll("p")].map((line) => line.textContent));
	const banner = () => q("[data-document-rejected]")?.textContent;
	beforeEach(async () => {
		await leave((session) => {
			session.table!.edit(set("row_0", { col_note: "Desk晚班" }));
			writeOnPage(session, "row_1", LONG);
			session.createThread(rowAnchor("row_0", { quote: "Library", label: "Library" }), "Who opens?");
		});
		await backend.client.delete(TABLE);
	});

	it("shows every waiting text itself, and says it in one sentence", async () => {
		mount(backend.addClient({ local }), TABLE);
		await el("[data-left]");
		expect(status()).toBe("3 edits not saved");
		expect(banner()).toBe("This table was deleted elsewhereThe 3 edits below are only on this device.Discard all…");
		expect(q("[data-message]")).toBeNull();
		expect(left()).toEqual([
			["Cell", "Desk晚班"],
			["Page of “Signs”", `${LONG.split("\n").slice(0, 4).join("\n")}…`],
			["Comment on “Library”", "Who opens?"],
		]);
		await click("[data-show-all]");
		expect(left()[1]![1]).toBe(LONG);
	});

	it("lets go of each by itself after a question, and leaves the list of this device with the last one", async () => {
		const own = backend.addClient({ local });
		mount(own);
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 3 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await el("[data-left]");
		await click("[data-left]:nth-child(2) [data-discard-left]");
		expect(q("[role=alertdialog], [role=dialog]")!.textContent).toContain("“- 第 1 项 item - 第 2 项 item");
		expect(q("[role=alertdialog], [role=dialog]")!.textContent).toContain("on the page of “Signs” is stored only on this device");
		await press("Cancel");
		expect(left()).toHaveLength(3);
		await click("[data-left]:nth-child(2) [data-discard-left]");
		await press("Discard the text");
		expect(left().map(([place]) => place)).toEqual(["Cell", "Comment on “Library”"]);
		await click("[data-discard-all]");
		expect(document.body.textContent).toContain("Discard all 2 edits?");
		await press("Discard all");
		await waitFor(() => expect(banner()).toBe("This table was deleted elsewhereNothing you wrote is left on this device."));
		expect(status()).toBe("Deleted elsewhere");
		await waitFor(async () => expect(await own.client.listLocal()).toEqual([]));
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await waitFor(() => expect(q("[data-document-row]")).toBeNull());
	});

	it("lists a cell that was sent or still open when the table was deleted, once and without another notice", async () => {
		backend = await backendWithRows();
		const own = backend.addClient({ local: createMemoryLocalStore() });
		mount(own, TABLE);
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		own.setOnline(false);
		const type = (text: string, key?: string) =>
			act(async () => {
				input.focus();
				input.value = text;
				fireEvent.input(input);
				if (key) fireEvent.keyDown(input, { key });
			});
		await type("Written", "Enter");
		await type("Still open");
		await backend.client.delete(TABLE);
		await act(async () => own.setOnline(true));
		await waitFor(() =>
			expect(left()).toEqual([
				["Cell in Name", "Written"],
				["Cell in Name", "Still open"],
			]),
		);
		await wait();
		expect(left()).toHaveLength(2);
		expect(banner()).toContain("The 2 edits below are only on this device.");
		expect([q("[data-document-notice]"), q("[data-message]"), q("[data-table-grid]")]).toEqual([null, null, null]);
		await click("[data-discard-all]");
		await press("Discard all");
		await waitFor(() => expect(left()).toEqual([]));
	});
});

describe("everything at once that is only on this device", () => {
	const LISTED = ["Desk晚班", "- 第 1 项 item", "Late reply", "Who opens?"];
	/** How often each text stands in the document, with those in its fields. */
	const times = () => {
		const shown =
			(q("[data-document-canvas-area]")?.textContent ?? "") + [...document.querySelectorAll("textarea")].map(({ value }) => value).join();
		return LISTED.map((text) => shown.split(text).length - 1);
	};
	/** A cell, a page and a reply that will be refused, and a comment on a row that stays. */
	async function leaveAll() {
		const other = backend.addClient({ local: createMemoryLocalStore() }).client.open(TABLE);
		await waitFor(() => expect(other.connection.get().state).toBe("live"));
		const { id } = other.createThread(rowAnchor("row_2", { quote: "Control", label: "Control" }), "Posted");
		await other.flush();
		await leave((session) => {
			session.table!.edit(set("row_0", { col_note: "Desk晚班" }));
			writeOnPage(session, "row_1", LONG);
			session.reply(id, "Late reply");
			session.createThread(rowAnchor("row_2", { quote: "Control", label: "Control" }), "Who opens?");
		});
		other.deleteThread(id);
		await other.flush();
		backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: ["row_0"] }] });
		const origPage = backend.table(TABLE).applyPageUpdate.bind(backend.table(TABLE));
		vi.spyOn(backend.table(TABLE), "applyPageUpdate").mockImplementation((rowId, update, source) => {
			if (rowId === "row_1") throw new DocumentError("too_large", "The page is full");
			return origPage(rowId, update, source);
		});
		return other;
	}

	it("has each refused text once over the rows, and the number of the list in the title", async () => {
		const other = await leaveAll();
		const own = backend.addClient({ local });
		mount(own);
		await waitFor(() => expect(mark()).toBe("3 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(status()).toBe("3 edits not saved"));
		// Each of the three refused texts appears once (single-cell Desk晚班 as a cell draft with "Correct it", page and comment in RefusedWork).
		expect(times().slice(0, 3)).toEqual([1, 1, 1]);
		expect([...document.querySelectorAll("[data-refused-edit]")].filter((e) => e.textContent?.includes("Page of “Signs”"))).toHaveLength(1);
		expect(q("[data-status] [data-only-here]")?.textContent).toContain("Desk晚班");
		expect(document.querySelectorAll("[data-only-here]")).toHaveLength(2);
		expect(q("[data-document-notice]")).toBeNull();
		// The comment on the row that is there was taken.
		await waitFor(() => expect(other.threads.get().map(({ messages }) => messages[0]!.text)).toEqual(["Who opens?"]));
		other.close();
		const commentRow = [...document.querySelectorAll("[data-refused-edit]")].find((e) => e.textContent?.includes("Late reply"))!;
		await act(async () => void fireEvent.click(commentRow.querySelector("[data-discard-edit]")!));
		expect(document.body.textContent).toContain("“Late reply” in a reply on “Control” is stored only on this device.");
		await press("Discard the text");
		await waitFor(() => expect(status()).toBe("2 edits not saved"));
		expect((await own.client.listLocal())[0]).toMatchObject({ edits: 2 });
	});

	it("lists each once in the deleted table, lets go of one, and after a reload of all the others", async () => {
		(await leaveAll()).close();
		await backend.client.delete(TABLE);
		mount(backend.addClient({ local }));
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 4 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(document.querySelectorAll("[data-left]")).toHaveLength(4));
		expect([status(), times()]).toEqual(["4 edits not saved", [1, 1, 1, 1]]);
		const reply = [...document.querySelectorAll("[data-left]")].findIndex((item) => item.textContent!.includes("Late reply"));
		await click(`li[data-left]:nth-child(${reply + 1}) [data-discard-left]`);
		await press("Discard the text");
		await waitFor(() => expect(status()).toBe("3 edits not saved"));
		await wait();
		cleanup();
		const own = backend.addClient({ local });
		mount(own);
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 3 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect([status(), times()]).toEqual(["3 edits not saved", [1, 1, 0, 1]]));
		await click("[data-discard-all]");
		await press("Discard all");
		await waitFor(() => expect(status()).toBe("Deleted elsewhere"));
		await waitFor(async () => expect(await own.client.listLocal()).toEqual([]));
		cleanup();
		mount(backend.addClient({ local }));
		await el("[data-documents-list]");
		await wait(200);
		expect(q("[data-document-row]")).toBeNull();
	});
});

describe("the title while something is only on this device", () => {
	const gone = (rowIds: string[]) => backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds }] });

	it("says how much was refused in the words of the list, leads to it, and says Saved again only when it is settled", async () => {
		await leave((session) => {
			session.table!.edit(set("row_0", { col_note: "Desk晚班" }));
			writeOnPage(session, "row_1", LONG);
		});
		gone(["row_0"]);
		const origPage = backend.table(TABLE).applyPageUpdate.bind(backend.table(TABLE));
		vi.spyOn(backend.table(TABLE), "applyPageUpdate").mockImplementation((rowId, update, source) => {
			if (rowId === "row_1") throw new DocumentError("too_large", "The page is full");
			return origPage(rowId, update, source);
		});
		mount(backend.addClient({ local }));
		await waitFor(() => expect(mark()).toBe("2 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(status()).toBe("2 edits not saved"));
		// The list below says it, so nothing repeats it.
		expect(q("[data-document-notice]")).toBeNull();
		await click("[data-show-only-here]");
		expect(document.activeElement).toBe(q("[data-only-here]"));
		await click("[data-discard-edit]");
		expect(document.body.textContent).toContain("on the page of “Signs” is stored only on this device");
		await press("Discard the text");
		await waitFor(() => expect(status()).toBe("1 edit not saved"));
		expect(q("[data-status] [data-only-here]")?.textContent).toContain("“Desk晚班” in Note was not saved");
		await press("Discard");
		await waitFor(() => expect(status()).toBe("Saved"));
	});

	it("counts text that did not fit its cell, in the title and in the list", async () => {
		const own = backend.addClient({ local });
		await seedDraft(local, { rowId: "row_0", columnId: "col_note", column: "Note", text: "many", reason: "It is not a number" });
		mount(own);
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(status()).toBe("1 edit not saved"));
		await waitFor(() => expect(q("[data-status] [data-only-here]")).not.toBeNull());
		await click("[data-show-only-here]");
		expect(document.activeElement?.textContent).toContain("“many” in Note was not saved");
		await press("Discard");
		await waitFor(() => expect(status()).toBe("Saved"));
	});
});

describe("text that did not fit its cell, after a reload", () => {
	const SCOPE = "https://pika.test/u/alice/api/v1/";
	const PASTED = "三个人 or four,\nask Lin\nbefore Friday";
	const said = () => q("[data-status] [data-only-here] [data-notice]")?.textContent;
	const locals = new Map<string, LocalStore>();
	const storeFor = (scope = SCOPE) => {
		let store = locals.get(scope);
		if (!store) locals.set(scope, (store = scope === SCOPE ? local : createMemoryLocalStore()));
		return store;
	};
	const cellEntries = async (scope = SCOPE) => (await entriesOf(storeFor(scope))).filter((e) => e.kind === "cell");
	const stored = async (scope = SCOPE) => JSON.stringify(await cellEntries(scope));
	let stops: (() => void)[] = [];
	/** The page of an account, opened anew on the same device. */
	const visit = (start?: string, scope = SCOPE) => {
		cleanup();
		const own = backend.addClient({ local: storeFor(scope) });
		mount(own, start);
		return own;
	};
	const cellOf = async (col: number) => {
		await waitFor(() => expect(q("[data-row] [aria-colindex]")).not.toBeNull());
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await act(async () => {
			const { grid } = tableStore(openSession()).getState();
			grid!.select({ anchor: { row: 0, col }, focus: { row: 0, col }, kind: "cells" });
			input.focus();
		});
		return input;
	};
	let session: DocumentSession;
	const openSession = () => session;
	const write = async (input: HTMLTextAreaElement, text: string, key?: string) =>
		act(async () => {
			input.value = text;
			fireEvent.input(input);
			if (key) fireEvent.keyDown(input, { key });
		});
	const open = (scope = SCOPE) => {
		const own = visit(undefined, scope);
		const { open: real } = own.client;
		own.client.open = (id) => (session = real(id));
		return own;
	};
	const enter = () => click(`[data-open-document='${TABLE}']`);
	const leaveText = async (text = PASTED) => {
		open();
		await enter();
		await write(await cellOf(2), text);
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
	};
	beforeEach(async () => {
		locals.clear();
		localStorage.clear();
		backend = await backendWithRows([{ id: "col_count", name: "Count", type: "number", options: {} }]);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
	});
	afterEach(() => {
		for (const stop of stops) stop();
		stops = [];
		locals.clear();
		localStorage.clear();
	});

	it("is counted in the list and the title, copied without being let go, and discarded for good", async () => {
		const copied = vi.fn(async () => {});
		vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText: copied } }));
		await leaveText();
		open();
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
		await enter();
		await waitFor(() => expect(said()).toContain("“三个人 or four"));
		expect(said()).toContain("in Count was not saved");
		expect(status()).toBe("1 edit not saved");
		await press("Copy text");
		expect(copied).toHaveBeenCalledWith(PASTED);
		expect(await stored()).toContain("ask Lin");
		await press("Discard");
		await waitFor(() => expect(status()).toBe("Saved"));
		expect(await cellEntries()).toHaveLength(0);
	});

	it("is corrected with what others wrote in the meantime named beside it", async () => {
		await leaveText("12 or so");
		backend.table(TABLE).edit({ changeId: "chg_other", ops: [{ op: "cells.set", rows: [{ rowId: "row_0", cells: { col_count: 7 } }] }] });
		open();
		await enter();
		await waitFor(() => expect(said()).toContain("12 or so"));
		await press("Correct it");
		const { grid } = tableStore(session).getState();
		await waitFor(() => expect(grid!.state.editing).toMatchObject({ text: "12 or so", began: { value: null }, theirs: { value: 7 } }));
		await write(q<HTMLTextAreaElement>("[data-table-grid] textarea")!, "12", "Enter");
		await waitFor(() => expect(status()).toBe("Saved"));
		expect(await cellEntries()).toHaveLength(0);
		expect(backend.table(TABLE).reads.row({ row: "row_0" }).row.cells.Count).toBe(12);
		await session.table!.undo();
		expect(backend.table(TABLE).reads.row({ row: "row_0" }).row.cells.Count).toBe(7);
	});

	it("can still be read and copied when its column is gone or has another type", async () => {
		await leaveText();
		backend.table(TABLE).edit({ changeId: "chg_type", ops: [{ op: "column.delete", columnId: "col_count" }] });
		open();
		await enter();
		await waitFor(() => expect(said()).toContain("in Count was not saved"));
		await press("Correct it");
		await waitFor(() => expect(q("[data-notice]")!.textContent).toBe("The column Count was deleted. Copy the text."));
		expect(await stored()).toContain("ask Lin");
	});

	it("stays in the list with its table when that is deleted elsewhere, until it is let go", async () => {
		await leaveText();
		await backend.client.delete(TABLE);
		open();
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		await enter();
		await waitFor(() => expect(q("[data-left]")?.textContent).toContain("Cell in Count"));
		expect(q("[data-left]")!.textContent).toContain("ask Lin");
		await click("[data-discard-left]");
		await press("Discard the text");
		await waitFor(async () => expect(await cellEntries()).toHaveLength(0));
		await click("[data-close-document]");
		await waitFor(() => expect(q("[data-document-row]")).toBeNull());
	});

	it("goes with a table that the owner deletes, which is said before", async () => {
		await leaveText();
		await click("[data-document-actions]");
		await click("[data-delete-document]");
		expect(q("[role=alertdialog], [role=dialog]")!.textContent).toContain("1 cell text that was not saved will be lost for good.");
		const confirm = [...document.querySelectorAll("button")].find((button) => button.textContent === "Delete") as HTMLButtonElement;
		expect(confirm.disabled).toBe(true);
		await click("[data-ack-local-edits]");
		await waitFor(() => expect(confirm.disabled).toBe(false));
		await press("Delete");
		await waitFor(async () => expect(await cellEntries()).toHaveLength(0));
	});

	it("is not shown to another account of this browser, and waits for its own", async () => {
		await leaveText();
		open("https://pika.test/u/bob/api/v1/");
		await el(`[data-open-document='${TABLE}']`);
		await wait();
		expect(mark()).toBeUndefined();
		open();
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
	});

	it("says when this device cannot store it, and asks before the page closes", async () => {
		locals.set(SCOPE, (local = createMemoryLocalStore(failingDevice())));
		await leaveText();
		await enter();
		await waitFor(() => expect(said()).toContain("Keep this tab open: this device cannot store the text."));
		const closing = new Event("beforeunload", { cancelable: true });
		window.dispatchEvent(closing);
		expect(closing.defaultPrevented).toBe(true);
	});

	const endPage = () => act(async () => void window.dispatchEvent(new Event("pagehide")));
	const field = (column: string) => el<HTMLTextAreaElement>(`[data-row-page] [data-value-field="${column}"] textarea`);

	it("is kept while its cell is open and the page ends, and once", async () => {
		open();
		await enter();
		const input = await cellOf(2);
		await write(input, "a few");
		await write(input, PASTED);
		// Nothing is said of a text while its cell is open here.
		expect(status()).toBe("Saved");
		await endPage();
		expect(status()).toBe("Saved");
		expect(await cellEntries()).toHaveLength(1);
		open();
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
		await enter();
		await waitFor(() => expect(said()).toContain("“三个人 or four"));
	});

	it("is kept from an open field on the page of a row", async () => {
		open();
		await enter();
		await cellOf(0);
		await act(async () => openRowPage(session, "row_0"));
		await write(await field("col_count"), "several");
		await endPage();
		expect(await stored()).toContain("several");
	});

	it("is kept without any event, as when the tab is killed", async () => {
		open();
		await enter();
		const input = await cellOf(1);
		await write(input, "A note that was never");
		await write(input, "A note that was never finished");
		await wait(250);
		expect(status()).toBe("Saved");
		// What the next page finds in the shared outbox. This one cannot be ended here without writing the cell.
		expect(await cellEntries()).toMatchObject([
			{ state: "open", words: "A note that was never finished", data: { rowId: "row_0", column: "Note" } },
		]);
	});

	it.each(["Enter", "Escape"])("is gone after %s", async (key) => {
		open();
		await enter();
		const input = await cellOf(1);
		await write(input, "Written");
		await endPageWith(input, "many", 2);
		expect(await cellEntries()).toHaveLength(1);
		await write(input, "12", key);
		await waitFor(async () => expect(await cellEntries()).toEqual([]));
		await waitFor(() => expect(status()).toBe("Saved"));
	});
	const endPageWith = async (input: HTMLTextAreaElement, text: string, col: number) => {
		await write(input, "", "Escape");
		await cellOf(col);
		await write(input, text);
		await endPage();
	};

	it("stays while it is corrected, also when the page ends or another window looks", async () => {
		await leaveText("12 or so");
		open();
		await enter();
		await waitFor(() => expect(said()).toContain("12 or so"));
		await press("Correct it");
		await waitFor(() => expect(tableStore(session).getState().grid!.state.editing?.text).toBe("12 or so"));
		expect([(await stored()).includes("12 or so"), status()]).toEqual([true, "Saved"]);
		open();
		await waitFor(() => expect(mark()).toBe("1 edit not saved"));
	});

	it("keeps the name of an option that was being written when the page ends", async () => {
		backend
			.table(TABLE)
			.edit({
				changeId: "chg_kind",
				ops: [{ op: "column.add", column: { id: "col_kind", name: "Kind", type: "select", options: { options: [] } } }],
			});
		open();
		await enter();
		await write(await cellOf(3), "Urgent");
		await endPage();
		expect(await stored()).toContain("Urgent");
	});

	it("shows several one after the other, also two for the same cell", async () => {
		await leaveText("first text");
		await enter();
		await write(await cellOf(2), "second text");
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("2 edits not saved"));
		await enter();
		await waitFor(() => expect(said()).toContain("second text"));
		await click("[data-next-text]");
		expect(said()).toContain("first text");
		await press("Discard");
		expect(said()).toContain("second text");
		expect(q("[data-next-text]")).toBeNull();
	});
});

describe("an edit that is refused after its table was left", () => {
	const columns: TableColumn[] = [{ id: "col_count", name: "Count", type: "number", options: {} }];
	/** Written without a connection, and left. The column and the row are gone when the server hears of it. */
	const leaveUnsent = async () => {
		backend = await backendWithRows(columns);
		const own = backend.addClient({ local });
		const { open } = own.client;
		let session!: DocumentSession;
		own.client.open = (id) => (session = open(id));
		mount(own, TABLE);
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		own.setOnline(false);
		await act(async () => {
			input.focus();
			input.value = "Desk晚班";
			fireEvent.input(input);
			fireEvent.keyDown(input, { key: "Enter" });
			void change({ session, shell: { notify: () => {} } } as unknown as ModeProps, [
				{ op: "column.update", columnId: "col_count", name: "Number of keys" },
			]);
		});
		await click("[data-close-document]");
		await el("[data-documents-list]");
		backend.table(TABLE).edit({
			changeId: "chg_gone",
			ops: [
				{ op: "rows.delete", rowIds: ["row_0"] },
				{ op: "column.delete", columnId: "col_count" },
			],
		});
		return own;
	};
	const listed = () => [...document.querySelectorAll("[data-refused-edit]")].map((item) => item.textContent);

	it("is counted in the list, and shown when the table is opened: its text as a cell with Correct it and its names", async () => {
		const own = await leaveUnsent();
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(mark()).toBe("2 edits not saved"));
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(listed()).toEqual([expect.stringContaining("“Number of keys”")]));
		expect(q("[data-status] [data-only-here]")?.textContent).toContain("“Desk晚班”");
		expect(await cellDraftCountIn(local)).toBe(1);
	});

	it("is listed once when the owner comes back before the answer", async () => {
		const own = await leaveUnsent();
		await click(`[data-open-document='${TABLE}']`);
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(listed()).toHaveLength(1));
		await waitFor(async () => expect(await cellDraftCountIn(local)).toBe(1));
		await wait(100);
		expect([listed().length, await cellDraftCountIn(local), status()]).toEqual([1, 1, "2 edits not saved"]);
	});
});

describe("a paste that the server refused", () => {
	const TSV = '"a ""quoted"" cell"\t"two\r\nlines"\r\n晚班\t\r\n';
	const entries = () => [...document.querySelectorAll("[data-refused-edit]")].map((item) => item.querySelector("span")!.textContent);
	const why = "This row was deleted";
	/** Pasted from the first cell, while somebody deletes the second row. */
	const pasteRefused = async (text: string, select: (grid: GridController) => void = () => {}) => {
		const own = backend.addClient({ local });
		const { open } = own.client;
		let session!: DocumentSession;
		own.client.open = (id) => (session = open(id));
		const drawn = mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		const grid = tableStore(session).getState().grid!;
		own.pause();
		await act(async () => {
			select(grid);
			await grid.paste(text);
		});
		backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds: ["row_0", "row_1"] }] });
		await act(async () => own.resume());
		await el("[data-refused-edit]");
		return { drawn, session };
	};
	const copied = async (button: string) => {
		const writeText = vi.fn(async (_: string) => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		await click(button);
		return writeText.mock.calls;
	};

	it("is one entry with its size, gives the text back as it was, also after a reload, and is let go after a question", async () => {
		const { drawn } = await pasteRefused(TSV);
		const words = [`2 rows, 2 columns, from Name were not saved: ${why}. The text is only on this device.`];
		expect([entries(), status(), q("[data-kept-text]")]).toEqual([words, "1 edit not saved", null]);
		expect(q("[data-status]")!.textContent).toContain(`Nothing was pasted: ${why}.`);
		expect(q("[data-status]")!.textContent).not.toContain("clipboard");
		expect(await copied("[data-copy-edit]")).toEqual([[TSV]]);
		drawn.unmount();
		await wait();
		mount(backend.addClient({ local }), TABLE);
		await el("[data-refused-edit]");
		expect([entries(), status()]).toEqual([words, "1 edit not saved"]);
		expect(await copied("[data-copy-edit]")).toEqual([[TSV]]);
		await click("[data-discard-edit]");
		expect(q("[role=alertdialog], [role=dialog]")!.textContent).toContain(
			"2 rows, 2 columns, from Name: the text is stored only on this device.",
		);
		await press("Discard the paste");
		await waitFor(() => expect([entries(), status()]).toEqual([[], "Saved"]));
		await wait();
		expect((await entriesOf(local)).filter((e) => "refused" in (e.data as UnsavedItem))).toEqual([]);
	});

	it("says what a single cell was, and how far one value was to go, and is no text of a cell", async () => {
		const { session } = await pasteRefused("one");
		expect([entries(), cellDraftsOf(session.holder)]).toEqual([
			[`“one” in Name was not saved: ${why}. The text is only on this device.`],
			[],
		]);
		cleanup();
		backend = await backendWithRows();
		local = createMemoryLocalStore();
		await pasteRefused("one", (grid) => grid.select({ anchor: { row: 0, col: 0 }, focus: { row: 1, col: 1 }, kind: "cells" }));
		expect(entries()).toEqual([`“one” over 4 cells, from Name was not saved: ${why}. The text is only on this device.`]);
	});

	it("stays as small as the others whatever was pasted", async () => {
		await pasteRefused(Array.from({ length: 2_000 }, (_, i) => `row ${i}`).join("\n"));
		expect(entries()).toEqual([`2,000 rows, 1 column, from Name were not saved: ${why}. The text is only on this device.`]);
		expect(q("[data-refused-edit]")!.textContent!.length).toBeLessThan(200);
		cleanup();
		backend = await backendWithRows();
		local = createMemoryLocalStore();
		await pasteRefused("long ".repeat(500));
		expect(q("[data-refused-edit]")!.textContent!.length).toBeLessThan(250);
	});

	it("says that the text was too large, and offers no copy", async () => {
		const paste = { rows: 1, columns: 2, column: "Name" };
		const h = local.outbox.open(docAddress(TABLE));
		await h.ready;
		await h.put(
			entryForItem(
				"refused:chg_1",
				{ refused: { changeId: "chg_1", message: "No", rows: [], paste } },
				{ state: "returned", reason: "No" },
			),
		);
		await h.close();
		mount(backend.addClient({ local }), TABLE);
		await el("[data-refused-edit]");
		expect(entries()).toEqual(["1 row, 2 columns, from Name were not saved: No. The text was too large to keep on this device."]);
		expect(q("[data-copy-edit]")).toBeNull();
		await click("[data-discard-edit]");
		await press("Discard the paste");
		await waitFor(() => expect(entries()).toEqual([]));
	});

	it("is in the list of a deleted table, to copy as it was", async () => {
		const { drawn } = await pasteRefused(TSV);
		drawn.unmount();
		await wait();
		await backend.client.delete(TABLE);
		mount(backend.addClient({ local }), TABLE);
		const left = await el("[data-left]");
		expect([...left.querySelectorAll("p")].map((line) => line.textContent)).toEqual(["Paste: 2 rows, 2 columns, from Name"]);
		expect(status()).toBe("1 edit not saved");
		expect(await copied("[data-copy-left]")).toEqual([[TSV]]);
		await click("[data-discard-left]");
		await press("Discard the paste");
		await waitFor(() => expect(q("[data-left]")).toBeNull());
		await waitFor(async () => expect(await local.list()).toEqual([]));
	});
});

describe("a table without its rows", () => {
	const message = () => [...document.querySelectorAll("[data-message] p")].map((line) => line.textContent);
	const AWAY = "The rows are not on this device";

	it("says so after a reload without the server, and that the edits are safe, until the rows are there", async () => {
		await leave((session) => {
			session.table!.edit(set("row_0", { col_note: "Offline words" }));
			writeOnPage(session, "row_1", LONG);
		});
		const own = backend.addClient({ local });
		own.setOnline(false);
		mount(own, TABLE);
		await waitFor(() => expect(message()).toEqual([AWAY, "They come back with the connection. 2 edits wait on this device and are safe."]));
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(q("[data-table-grid]")?.textContent).toContain("Offline words"), { timeout: 5_000 });
		expect(q("[data-message]")).toBeNull();
	});

	it("says so when it was only closed and opened again, and shows no row alone", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => own.setOnline(false));
		await press("New row");
		await wait();
		// The rows that are here stay.
		expect([message(), document.querySelectorAll("[data-row]").length]).toEqual([[], 4]);
		await click("[data-close-document]");
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(message()).toEqual([AWAY, "They come back with the connection. 1 edit waits on this device and is safe."]));
		expect(q("[data-status]")!.textContent).not.toContain("row" + "s");
	});

	it("says so after a reload while signed out", async () => {
		await leave((session) => void session.table!.edit(set("row_0", { col_note: "Offline words" })));
		const own = backend.addClient({ local });
		own.pause();
		mount(own, TABLE);
		const connection = await waitFor(() => {
			const [first] = backend.connections(TABLE);
			if (!first) throw new Error("not connected");
			return first;
		});
		connection.close(CLOSE_UNAUTHORIZED, "Sign in");
		await act(async () => own.resume());
		await waitFor(() => expect(message()).toEqual([AWAY, "They come back after you sign in. 1 edit waits on this device and is safe."]));
		expect(q("[data-document-rejected]")!.textContent).toBe("You are signed outSign in again to go on with this table.");
		expect(status()).toBe("1 edit not saved");
	});
});

describe("what is only on this device can be found and kept", () => {
	const draft = { rowId: "row_0", columnId: "col_note", column: "Note", text: "many", reason: "It is not a number" };
	const remove = (rowIds: string[]) => backend.table(TABLE).edit({ changeId: "chg_gone", ops: [{ op: "rows.delete", rowIds }] });
	const type = async (text: string) => {
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await act(async () => {
			input.focus();
			input.value = text;
			fireEvent.input(input);
		});
		return input;
	};

	it("asks before text of a deleted table that nothing stores is closed", async () => {
		local = createMemoryLocalStore(failingDevice());
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await type("Still open");
		await backend.client.delete(TABLE);
		await el("[data-left]");
		await click("[data-close-document]");
		await wait(100);
		expect(document.body.textContent).toContain("Close without saving?");
	});

	it("closes one whose text is stored without a question, and lists it", async () => {
		mount(backend.addClient({ local }), TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await type("Still open");
		await backend.client.delete(TABLE);
		await el("[data-left]");
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		expect(document.body.textContent).not.toContain("Close without saving?");
	});

	it("gives way from an old version to what is left of a deleted table", async () => {
		const other = backend.addClient({ local: createMemoryLocalStore() });
		const session = other.client.open(TABLE);
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		await session.createVersion("Before");
		session.close();
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle=history]");
		await el("[data-document-history] button");
		await act(
			async () =>
				void fireEvent.click(
					[...document.querySelectorAll<HTMLElement>("[data-document-history] button")].find((b) => b.textContent!.includes("Before"))!,
				),
		);
		await el("[data-version-preview]");
		own.setOnline(false);
		own.client.open(TABLE).table?.edit(set("row_0", { col_note: "Desk晚班" }));
		await wait();
		await act(async () => seedDraft(local, draft));
		// Nothing of the present table stands in the old version.
		expect(q("[data-only-here]")).toBeNull();
		await backend.client.delete(TABLE);
		await act(async () => own.setOnline(true));
		await waitFor(() => expect(status()).toContain("not saved"));
		expect(q("[data-version-preview]")).toBeNull();
		expect(q("[data-left]")).not.toBeNull();
	});

	it("shows a text that was kept outside the grid", async () => {
		mount(backend.addClient({ local }), TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => seedDraft(local, draft));
		expect(status()).toBe("1 edit not saved");
		await waitFor(() => expect(q("[data-only-here]")?.textContent).toContain("many"));
	});

	it("calls an edit that still waits no error", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await wait();
		own.setOnline(false);
		const { change } = await import("../src/documents/modes/table/state");
		const notes: string[] = [];
		const session = own.client.open(TABLE);
		await waitFor(() => expect(session.connection.get().state).not.toBe("connecting"));
		const done = change({ session, shell: { notify: (text: string) => notes.push(text) } } as never, [
			{ op: "column.update", columnId: "col_note", name: "Remarks" },
		]);
		await backend.client.delete(TABLE);
		await act(async () => own.setOnline(true));
		await done;
		session.close();
		expect(notes).toEqual([]);
	});

	it("lets nobody write into rows that the message covers", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => own.setOnline(false));
		await press("New row");
		await wait();
		await click("[data-close-document]");
		await click(`[data-open-document='${TABLE}']`);
		await waitFor(() => expect(q("[data-message]")).not.toBeNull());
		expect([...document.querySelectorAll("button")].some((button) => button.textContent === "New row")).toBe(false);
	});

	it("keeps the keyboard in the document after the last discard", async () => {
		await leave((session) => void session.table!.edit(set("row_0", { col_note: "Desk晚班" })));
		remove(["row_0"]);
		mount(backend.addClient({ local }), TABLE);
		await el("[data-status] [data-only-here]");
		await press("Discard");
		await waitFor(() => expect(status()).toBe("Saved"));
		await wait(100);
		expect(document.activeElement).not.toBe(document.body);
	});

	it("keeps the keyboard in the document after the last discard of a deleted table", async () => {
		await leave((session) => void session.table!.edit(set("row_0", { col_note: "Desk晚班" })));
		await backend.client.delete(TABLE);
		mount(backend.addClient({ local }), TABLE);
		await click("[data-discard-left]");
		await press("Discard the text");
		await wait(100);
		expect(q("[data-left]")).toBeNull();
		expect(document.activeElement).not.toBe(document.body);
		// Nothing is in it, so no frame is drawn around it.
		expect(document.activeElement!.className).not.toContain("inset-ring");
	});

	it("shows a text that did not fit its cell also behind a message below the rows", async () => {
		mount(backend.addClient({ local }), TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => seedDraft(local, draft));
		await act(async () => void fireEvent.keyDown(await el("[data-table-grid] textarea"), { key: "z", ctrlKey: true, metaKey: true }));
		await waitFor(() => expect(q("[data-status] [data-notice]")?.textContent).toContain("nothing to undo"));
		await click("[data-show-only-here]");
		expect(document.activeElement?.textContent).toContain("“many” in Note was not saved");
		expect(document.querySelectorAll("[data-status] [data-notice]")).toHaveLength(1);
		await press("Discard");
		await waitFor(() => expect(status()).toBe("Saved"));
		expect(q("[data-status] [data-notice]")?.textContent).toContain("nothing to undo");
		await waitFor(() => expect(document.activeElement).toBe(q("[data-table-grid] textarea")));
	});

	it("shows a text that did not fit its cell also over a page that covers the rows", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await click("[data-open-row]");
		await click("[data-fill-canvas]");
		await act(async () => seedDraft(local, draft));
		await click("[data-show-only-here]");
		expect(document.activeElement?.textContent).toContain("many");
		expect(document.activeElement?.closest("[inert]")).toBeNull();
	});

	it("keeps a refused cell commit under its own cel_ id with no second entry", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => {
			input.focus();
			input.value = "Kept once";
			fireEvent.input(input);
		});
		const openEntries = await entriesOf(local);
		const openCell = openEntries.find((e) => e.kind === "cell" && e.state === "open");
		expect(openCell).toBeDefined();
		remove(["row_0"]);
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" });
		});
		await waitFor(() => expect(q("[data-only-here]")?.textContent).toContain("Kept once"));
		const after = await entriesOf(local);
		const returned = after.filter((e) => e.state === "returned");
		expect(returned).toHaveLength(1);
		expect(returned[0]!.id).toBe(openCell!.id);
		expect(returned[0]!.id.startsWith("refused:")).toBe(false);
	});

	it("transitions a refused cell edit with one giveBack write and never calls letGo", async () => {
		const own = backend.addClient({ local });
		mount(own, TABLE);
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await waitFor(() => expect(q("[data-row]")).not.toBeNull());
		await act(async () => {
			input.focus();
			input.value = "Single write";
			fireEvent.input(input);
		});
		const openCell = (await entriesOf(local)).find((e) => e.kind === "cell" && e.state === "open")!;
		const letGo = vi.spyOn(Holder.prototype, "letGo");
		const giveBack = vi.spyOn(Holder.prototype, "giveBack");
		remove(["row_0"]);
		await act(async () => {
			fireEvent.keyDown(input, { key: "Enter" });
		});
		await waitFor(() => expect(q("[data-status] [data-only-here]")?.textContent).toContain("Single write"));
		expect(letGo).not.toHaveBeenCalled();
		expect(giveBack).toHaveBeenCalledTimes(1);
		expect(giveBack).toHaveBeenCalledWith([openCell.id], expect.any(String));
	});

	it("shows a single-cell edit refused after reload as that cell with Correct it", async () => {
		await leave((session) => void session.table!.edit(set("row_0", { col_note: "AfterReload" })));
		const origEdit = backend.table(TABLE).edit.bind(backend.table(TABLE));
		let refuseOnce = true;
		vi.spyOn(backend.table(TABLE), "edit").mockImplementation((input) => {
			if (refuseOnce && input.ops.some((op) => op.op === "cells.set")) {
				refuseOnce = false;
				return {
					changeId: input.changeId,
					result: {
						ok: false,
						error: "conflict",
						message: "Changed on server",
						refused: [{ op: 0, code: "conflict", rowId: "row_0", columnId: "col_note", message: "Changed on server" }],
					},
					messages: [],
				};
			}
			return origEdit(input);
		});
		mount(backend.addClient({ local }), TABLE);
		await waitFor(() => expect(q("[data-status] [data-only-here]")?.textContent).toContain("“AfterReload” in Note was not saved"));
		expect(q("[data-refused-edit]")).toBeNull();
		expect(status()).toBe("1 edit not saved");
		await press("Correct it");
		const input = await el<HTMLTextAreaElement>("[data-table-grid] textarea");
		await waitFor(() => expect(input.value).toBe("AfterReload"));
		await act(async () => {
			input.value = "FixedReload";
			fireEvent.input(input);
			fireEvent.keyDown(input, { key: "Enter" });
		});
		await waitFor(() => expect(status()).toBe("Saved"));
		expect(backend.table(TABLE).reads.row({ row: "row_0" }).row.cells.Note).toBe("FixedReload");
	});
});
