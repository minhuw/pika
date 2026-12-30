/**
 * An input method composes on the page of a row, in a field of it, or in the title of a card when that becomes read-only: the row is
 * deleted, the server refuses the text, or the whole document. What is committed then is kept, and never sent to the row that is gone.
 */
import { sourceOf } from "@pika/docs-text";
import { CLOSE_UNAUTHORIZED, DocumentError, type DocumentSession } from "@pika/documents";
import { createMemoryLocalStore, docAddress, type UnsavedItem } from "@pika/documents/browser";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as Y from "yjs";
import { useDocumentSession, useStore } from "../src/documents/hooks";
import type { ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { cellDraftsOf, dropCellDraft as dropDraft } from "../src/documents/modes/table/cells";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { DeletedNotice, isDeleted, openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const ROW = id(3);
const TITLE = `[data-row-page] [data-value-field="col_0"] textarea`;
let source: TestTable;
let local: ReturnType<typeof createMemoryLocalStore>;
let device: ReturnType<TestTable["memory"]["addClient"]>;
let session: DocumentSession;
let leave: () => void;
/** The updates of pages that reached the server. */
let sent: MockInstance<ReturnType<TestTable["memory"]["table"]>["applyPageUpdate"]>;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const prose = () => q("[data-row-text] .doc-prose")!;
const isOpen = () => prose().getAttribute("contenteditable") === "true";

const base = {
	notify: () => {},
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	setSelection: () => {},
	layoutChanged: () => {},
	bind: () => () => {},
};
/** Read-only once the document is rejected, as in the app. */
function Shown({ opened }: { opened: DocumentSession }) {
	const connection = useStore(opened.connection);
	return (
		<>
			{isDeleted(connection) && (
				<div data-banner="">
					<DeletedNotice session={opened} table={opened.table!} />
				</div>
			)}
			<Canvas session={opened} shell={{ ...base, readOnly: connection.state === "rejected" } as unknown as ModeShell} />
		</>
	);
}
function Page() {
	const opened = useDocumentSession(device.client, "doc_table");
	if (!opened) return null;
	session = opened;
	return <Shown opened={opened} />;
}

async function start(board = false) {
	source = await openTestTable(
		{ rows: 20, ...(board && { view: { type: "board", group: { columnId: "col_2", showEmptyGroups: true } } as object }) },
		() => vi.advanceTimersByTimeAsync(0),
	);
	local = createMemoryLocalStore();
	device = source.memory.addClient({ local });
	leave = render(<Page />).unmount;
	await tick(20);
	act(() => tableStore(session).setState({ viewId: VIEW }));
	await tick(20);
	sent = vi.spyOn(source.memory.table("doc_table"), "applyPageUpdate");
}
beforeEach(() => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	Range.prototype.getClientRects = () => [] as never;
	Range.prototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEADER_HEIGHT + SUMMARY_HEIGHT + 20 * ROW_HEIGHT);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2000);
});
afterEach(() => {
	cleanup();
	for (const draft of cellDraftsOf(session?.holder)) dropDraft(session?.holder, draft);
	source.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

const refusedOf = ({ table }: DocumentSession) =>
	table!.refusedEdits!.get().flatMap((e) => (e.page ? [[e.page.rowId, e.page.text.trim()]] : []));
const serverPageOf = (rowId: string) => {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, source.memory.table("doc_table").pageContent(rowId, new Uint8Array([0])));
	return sourceOf(doc).toString().trim();
};
/** The page of the row with "Words ", which the server has. */
async function openPage(): Promise<void> {
	act(() => openRowPage(session, ROW));
	await vi.waitFor(async () => {
		await tick(50);
		expect(prose()).not.toBeNull();
	}, 20_000);
	const text = session.table!.openRowText(ROW);
	act(() => text.doc.transact(() => sourceOf(text.doc).insert(0, "Words "), text.localOrigin));
	text.close();
	await tick(600);
	sent.mockClear();
}
/** Letters typed without an input method. */
const type = (letters: string) =>
	act(async () => {
		const text = prose().querySelector("p")!.firstChild as Text;
		if (!isOpen()) return;
		text.data += letters;
		getSelection()!.collapse(text, text.data.length);
	});

/** Where the browser lets the input method write: it ends the composition in an element that can no longer be edited. */
let shown = "";
let at = 0;
const letters = () => prose().querySelector("p")!.firstChild as Text;
const begin = (from = letters().data.length, to = from) =>
	act(async () => {
		prose().focus();
		getSelection()!.setBaseAndExtent(letters(), from, letters(), to);
		document.dispatchEvent(new Event("selectionchange"));
		// The first letters replace what is selected.
		shown = letters().data.slice(from, to);
		fireEvent.compositionStart(prose());
		// The composition before this one is written now, and the caret moves with what arrived meanwhile.
		const caret = getSelection()!.getRangeAt(0);
		expect(caret.startContainer).toBe(letters());
		at = caret.startOffset;
	});
const show = (next: string) =>
	act(async () => {
		if (!isOpen()) return;
		const text = letters();
		text.data = text.data.slice(0, at) + next + text.data.slice(at + shown.length);
		shown = next;
		getSelection()!.collapse(text, at + next.length);
		fireEvent.compositionUpdate(prose(), { data: next });
	});
const compose = async (from?: number, to?: number) => {
	await begin(from, to);
	await show("zhong");
	expect(prose().textContent).toContain("zhong");
};
/** Space, Enter and a click elsewhere all end the composition in this way; the page sees the key as one of the input method. */
const commit = async (text: string, by?: "Space" | "Enter" | "blur") => {
	if (by === "Space" || by === "Enter")
		await act(async () => void fireEvent.keyDown(prose(), { key: "Process", code: by, keyCode: 229, isComposing: true }));
	await show(text);
	await act(async () => void fireEvent.compositionEnd(prose(), { data: shown }));
	if (by === "blur") await act(async () => prose().blur());
};

const refuse = () =>
	sent.mockImplementation(() => {
		throw new DocumentError("too_large", "The page would be larger than 10 bytes");
	});
/** What makes the page read-only while the input method composes. `listed`: refused and listed on device; `accepted`: accepted on deleted row's page (decision 8). */
const REFUSALS: Record<string, { go: () => Promise<void>; listed: boolean; accepted?: true }> = {
	"the row is deleted": {
		go: async () => {
			act(() => source.other([{ op: "rows.delete", rowIds: [ROW] }]));
			await tick(600);
			expect(q("[data-row-deleted]")).not.toBeNull();
		},
		listed: false,
		accepted: true,
	},
	"the page is over its limit": {
		go: async () => {
			refuse();
			// Another editor of this window, as an upload that ends meanwhile.
			const text = session.table!.openRowText(ROW);
			act(() => text.doc.transact(() => sourceOf(text.doc).insert(0, "Too much. "), text.localOrigin));
			await tick(600);
			expect(text.connection.get()).toMatchObject({ state: "rejected", error: { code: "too_large" } });
			text.close();
		},
		listed: true,
	},
	"the table is deleted": {
		go: async () => {
			await act(async () => void (await source.memory.client.delete("doc_table")));
			await tick(600);
			expect(session.connection.get()).toMatchObject({ state: "rejected", error: { code: "deleted" } });
			// The list comes when the page goes: before that it would push the page away under the input method.
			expect([q("[data-row-page]") === null, q("[data-only-here]")]).toEqual([false, null]);
		},
		listed: true,
	},
	"the owner is signed out": {
		go: async () => {
			for (const connection of [...source.memory.connections("doc_table")]) connection.close(CLOSE_UNAUTHORIZED, "Signed out");
			await tick(600);
			expect(session.connection.get().state).toBe("rejected");
		},
		listed: false,
	},
};

/** The place and the text of what a deleted table lists in place of its rows. */
const left = () =>
	[...document.querySelectorAll("[data-left]")].map((item) => [...item.querySelectorAll("p")].map((line) => line.textContent!.trim()));
/** The page shows the text and is closed for writing. That of a deleted table went when the composition had ended. */
function isShown(words: string, listed = true) {
	if (session.connection.get().error?.code === "deleted") {
		expect(q("[data-row-page], [data-table-grid]")).toBeNull();
		return expect(left()).toEqual(listed ? [["Page of “Task 3”", words]] : []);
	}
	expect(prose().textContent!.trim()).toBe(words);
	expect(isOpen()).toBe(false);
}
/** The committed text is on the page, and either accepted on the server (decision 8) or kept on this device. */
async function isKept(words: string, listed = true, accepted = false) {
	isShown(words);
	if (accepted) {
		expect(refusedOf(session)).toEqual([]);
		expect(serverPageOf(ROW)).toBe(words);
		return;
	}
	if (listed) expect(refusedOf(session)).toEqual([[ROW, words]]);
	const entries = (await local.outbox.list()).find((l) => l.address === docAddress("doc_table"))?.entries ?? [];
	const returnedPage = entries.find((e) => e.state === "returned" && e.kind === "page");
	if (returnedPage) {
		expect(returnedPage.id.startsWith("refused:")).toBe(false);
		expect(returnedPage.words.trim()).toBe(words);
		return;
	}
	const doc = new Y.Doc();
	for (const entry of entries) {
		const item = entry.data as UnsavedItem;
		if ("page" in item) for (const update of [item.page.base, item.page.update]) if (update) Y.applyUpdate(doc, update);
	}
	expect(sourceOf(doc).toString().trim()).toBe(words);
}

describe("a composition in the text of a row that becomes read-only", () => {
	describe.each(Object.entries(REFUSALS))("because %s", (name, { go, listed, accepted = false }) => {
		const before = name === "the page is over its limit" ? "Too much. " : "";
		it.each(["Space", "Enter", "blur"] as const)(
			"is kept when it is committed by %s",
			async (by) => {
				await start();
				await openPage();
				await compose();
				await go();
				const reached = sent.mock.calls.length;
				await commit("中文", by);
				await tick(900);
				await isKept(`${before}Words 中文`, listed, accepted);
				if (!accepted) expect(sent).toHaveBeenCalledTimes(reached);
			},
			30_000,
		);

		it("leaves the text as it was when it is cancelled", async () => {
			await start();
			await openPage();
			await compose();
			await go();
			await commit("");
			await tick(900);
			isShown(`${before}Words`, false);
			expect(refusedOf(session)).toEqual(before && listed ? [[ROW, `${before}Words`]] : []);
		}, 30_000);

		it("is kept together with a second one that begins at once", async () => {
			await start();
			await openPage();
			await compose();
			await go();
			await commit("中文");
			await compose();
			await tick(900);
			expect(isOpen()).toBe(true);
			await commit("输入");
			await tick(900);
			await isKept(`${before}Words 中文输入`, listed, accepted);
		}, 30_000);

		it("is kept in place of what was selected", async () => {
			await start();
			await openPage();
			await compose(0, 5);
			await go();
			await commit("中文");
			await tick(900);
			await isKept(`${before}中文`, listed, accepted);
		}, 30_000);

		it("gives back what was selected when it is cancelled", async () => {
			await start();
			await openPage();
			await compose(0, 5);
			await go();
			await commit("");
			await tick(900);
			isShown(`${before}Words`, false);
		}, 30_000);

		it.runIf(listed)(
			"does not bring back what was discarded during it",
			async () => {
				await start();
				await openPage();
				await compose();
				await go();
				await commit("中文");
				await compose();
				await tick(900);
				expect(refusedOf(session)).toEqual([[ROW, `${before}Words 中文`]]);
				const changeId = session.table!.refusedEdits!.get().find((e) => e.page?.rowId === ROW)!.changeId;
				act(() => session.table!.discardRefusedEdit!(changeId));
				// What is written from here on fits.
				sent.mockRestore();
				await tick();
				expect(refusedOf(session)).toEqual([]);
				// The editor stays until the browser has given it the last characters.
				expect(prose().textContent).toContain("zhong");
				await commit("输入");
				await tick(900);
				if (name !== "the page is over its limit") return isKept("输入");
				// Its row exists: the page has what the server has again, is written on, and the server takes what was written after.
				const other = source.memory.addClient().client.open("doc_table");
				await tick(100);
				const theirs = other.table!.openRowText(ROW);
				await tick(100);
				expect([prose().textContent!.trim(), sourceOf(theirs.doc).toString().trim()]).toEqual(["Words 输入", "Words 输入"]);
				expect([isOpen(), refusedOf(session), session.connection.get().unsavedUpdates]).toEqual([true, [], 0]);
				other.close();
			},
			30_000,
		);

		it("is kept when the page closes during it", async () => {
			await start();
			await openPage();
			await compose();
			await go();
			await show("中文");
			await act(async () => void fireEvent.click(q("[data-close-row-page]")!));
			await tick(900);
			expect(q("[data-row-page]")).toBeNull();
			if (accepted) {
				expect(serverPageOf(ROW)).toBe("Words 中文");
				return;
			}
			if (listed) expect(refusedOf(session)).toEqual([[ROW, `${before}Words 中文`]]);
			expect(((await local.outbox.list()).find((l) => l.address === docAddress("doc_table"))?.entries ?? []).length).toBeGreaterThan(0);
		}, 30_000);
	});

	const deleted = REFUSALS["the row is deleted"]!;
	it("is listed for a deleted table, to be read, copied, and discarded alone", async () => {
		const writeText = vi.fn(async (_text: string) => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		await start();
		await openPage();
		const other = session.table!.openRowText(id(5));
		await compose();
		await REFUSALS["the table is deleted"]!.go();
		act(() => other.doc.transact(() => sourceOf(other.doc).insert(0, "Another page"), other.localOrigin));
		await commit("中文");
		await tick(900);
		expect(left()).toEqual([
			["Page of a row", "Another page"],
			["Page of “Task 3”", "Words 中文"],
		]);
		const rowLeft = () => [...document.querySelectorAll("[data-left]")].find((item) => item.textContent?.includes("Page of “Task 3”"))!;
		await act(async () => void fireEvent.click(rowLeft().querySelector("[data-copy-left]")!));
		expect(writeText.mock.calls.map(([text]) => text.trim())).toEqual(["Words 中文"]);
		await act(async () => void fireEvent.click(rowLeft().querySelector("[data-discard-left]")!));
		await act(
			async () =>
				void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Discard the text")!),
		);
		await tick(100);
		expect(left()).toEqual([["Page of a row", "Another page"]]);
		expect(await device.client.listLocal()).toMatchObject([{ summary: { title: "Tasks" }, waiting: 1, deleted: true }]);
		other.close();
	}, 30_000);

	it("is not said to be lost, or to be below, while it lasts in a deleted table", async () => {
		for (const [words, after] of [
			["中文", "The edit below is only on this device."],
			["", "Nothing you wrote is left on this device."],
		] as const) {
			await start();
			await openPage();
			await compose();
			await REFUSALS["the table is deleted"]!.go();
			const banner = () => q("[data-banner]")?.textContent;
			expect(banner()).toBe("This table was deleted elsewhere");
			await commit(words);
			await tick(900);
			expect(banner()).toBe(`This table was deleted elsewhere${after}`);
			if (words) {
				cleanup();
				source.close();
			}
		}
	}, 30_000);

	it("is kept on the deleted row's page on the server and present after reload (decision 8)", async () => {
		await start();
		await openPage();
		await compose();
		await deleted.go();
		await commit("中文");
		await tick(900);
		act(() => leave());
		await tick(3_000);
		const again = source.memory.addClient({ local }).client.open("doc_table");
		await tick(600);
		expect(refusedOf(again)).toEqual([]);
		const text = again.table!.openRowText(ROW);
		await tick(600);
		expect(sourceOf(text.doc).toString().trim()).toBe("Words 中文");
		text.close();
		again.close();
	}, 30_000);

	it("stays when undo is pressed afterwards", async () => {
		await start();
		await openPage();
		await compose();
		await deleted.go();
		await commit("中文");
		await tick(900);
		await act(async () => void fireEvent.keyDown(prose(), { key: "z", ctrlKey: true }));
		await tick(600);
		await isKept("Words 中文", false, true);
	}, 30_000);

	it("changes nothing for one who types without an input method: what was typed before the deletion is kept", async () => {
		await start();
		await openPage();
		await type("ab");
		await tick(20);
		device.pause();
		await type("cd");
		act(() => source.other([{ op: "rows.delete", rowIds: [ROW] }]));
		await type("ef");
		act(() => device.resume());
		await tick(900);
		expect(isOpen()).toBe(false);
		await type("gh");
		await isKept("Words abcdef", false, true);
	}, 30_000);
});

/** The same for a text field: the browser drops a composition in one that is read-only or gone. */
describe("a composition in a value whose row is deleted", () => {
	const during = async (field: HTMLTextAreaElement, then: string, rowId = ROW) => {
		await act(async () => {
			field.focus();
			field.setSelectionRange(field.value.length, field.value.length);
		});
		const before = field.value;
		await act(async () => {
			fireEvent.compositionStart(field);
			field.value = `${before}zhong`;
			fireEvent.input(field, { isComposing: true });
		});
		act(() => source.other([{ op: "rows.delete", rowIds: [rowId] }]));
		await tick(600);
		if (field.isConnected && !field.readOnly) {
			await act(async () => {
				field.value = before + then;
				fireEvent.input(field, { isComposing: true });
				fireEvent.compositionEnd(field, { data: then });
			});
		}
		await tick(600);
	};
	const drafts = () => cellDraftsOf(session.holder).map(({ rowId, text }) => [rowId, text]);
	const edits = () => vi.spyOn(session.table!, "edit");

	it("keeps it in the title on the page of the row", async () => {
		await start();
		await openPage();
		const edit = edits();
		await during(q<HTMLTextAreaElement>(TITLE)!, "中文");
		expect(drafts()).toEqual([[ROW, "Task 3中文"]]);
		expect(edit).not.toHaveBeenCalled();
	}, 30_000);

	it("keeps nothing of one that was cancelled on the page of the row", async () => {
		await start();
		await openPage();
		const edit = edits();
		await during(q<HTMLTextAreaElement>(TITLE)!, "");
		expect(drafts()).toEqual([]);
		expect(edit).not.toHaveBeenCalled();
	}, 30_000);

	it("keeps it in the title of a card", async () => {
		await start(true);
		await vi.waitFor(async () => {
			await tick(50);
			expect(q("[data-card]")).not.toBeNull();
		});
		const card = q("[data-card]")!;
		const rowId = card.dataset.card!;
		await act(async () => void fireEvent.click(card.parentElement!.querySelector("[data-edit-title]")!));
		const field = q<HTMLTextAreaElement>("[data-card-title] textarea")!;
		const title = field.value;
		await during(field, "中文", rowId);
		expect(field.value).toBe(`${title}中文`);
		await act(async () => void field.blur());
		act(() => leave());
		expect(drafts()).toEqual([[rowId, `${title}中文`]]);
	}, 30_000);

	it("keeps it in a cell of the grid", async () => {
		await start();
		const { grid } = tableStore(session).getState();
		await act(async () => {
			grid!.select({ anchor: { row: 3, col: 0 }, focus: { row: 3, col: 0 }, kind: "cells" });
			grid!.key({ key: "F2", shiftKey: false, altKey: false, mod: false });
		});
		const field = q<HTMLTextAreaElement>("[data-cell-field]")!;
		expect(field.value).toBe("Task 3");
		await during(field, "中文");
		expect(field.value).toBe("Task 3中文");
		act(() => leave());
		expect(drafts()).toEqual([[ROW, "Task 3中文"]]);
	}, 30_000);
});
