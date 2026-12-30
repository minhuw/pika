import { sourceOf } from "@pika/docs-text";
import { DocumentError } from "@pika/documents";
import { createMemoryLocalStore, docAddress, entryForItem } from "@pika/documents/browser";
import { rowAnchor, type TableQuery } from "@pika/documents/table";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { cellDraftsOf, dropCellDraft as dropDraft } from "../src/documents/modes/table/cells";
import { closeRowPage, openRowPage, RowPageFrame, revealRowPage } from "../src/documents/modes/table/page";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

let source: TestTable;
let query: TableQuery;
const follow = async () => {};
const notify = vi.fn();
const shell: ModeShell = {
	readOnly: false,
	setSelection: vi.fn(),
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	showHistory: () => {},
	activateThread: () => {},
	activateChange: () => {},
	bind: vi.fn(() => () => {}),
	notify,
	askAgent: () => {},
	layoutChanged: () => {},
	setPresenting: () => {},
};
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const field = (column: string) => q<HTMLTextAreaElement>(`[data-row-page] [data-value-field="${column}"] textarea`)!;
const click = (selector: string) => act(async () => void fireEvent.click(q(selector)!));
const write = async (column: string, text: string, key?: string) => {
	const element = field(column);
	await act(async () => {
		element.focus();
		element.value = text;
		fireEvent.input(element);
	});
	if (key) await act(async () => void fireEvent.keyDown(element, { key }));
};
const page = () => q("[data-row-page]")?.getAttribute("data-row-page");

beforeEach(async () => {
	vi.useFakeTimers();
	Element.prototype.scrollIntoView = () => {};
	// The view hides all but the title, and has only the first 20 rows.
	source = await openTestTable(
		{
			rows: 30,
			view: {
				columns: [{ columnId: "col_0" }, { columnId: "col_1", hidden: true }],
				filter: { columnId: "col_1", type: "number", op: "lt", value: 200 },
			},
		},
		() => vi.advanceTimersByTimeAsync(0),
	);
	query = source.table.openQuery({ viewId: VIEW });
	query.setWindow(0, 5);
	render(
		<RowPageFrame session={source.session} shell={shell} view={{ query, follow }}>
			<div data-canvas="" />
		</RowPageFrame>,
	);
	await tick();
});
afterEach(async () => {
	cleanup();
	closeRowPage(source.session);
	for (const draft of cellDraftsOf(source.session.holder)) dropDraft(source.session.holder, draft);
	source.close();
	notify.mockClear();
	vi.useRealTimers();
});
/** The editor is loaded with the first page. */
const withText = async () => {
	await vi.waitFor(async () => {
		await tick(50);
		expect(q("[data-row-text] .doc-prose")).not.toBeNull();
	}, 20_000);
};

describe("page of a row", () => {
	it("has every field, also those the view hides, and edits them with one step of undo each", async () => {
		act(() => openRowPage(source.session, id(3)));
		await tick();
		expect(field("col_0").value).toBe("Task 3");
		expect(document.querySelectorAll("[data-row-fields] [data-field]")).toHaveLength(6);
		await write("col_1", "77", "Enter");
		await tick(600);
		expect(source.seen(id(3), "col_1")).toBe(77);
		await act(async () => void fireEvent.keyDown(field("col_1"), { key: "z", ctrlKey: true }));
		await tick(600);
		expect(source.seen(id(3), "col_1")).toBe(30);
		expect(field("col_1").value).toBe("30");
	});

	it("keeps a value that does not fit open with the reason, and Escape closes first the field, then the page", async () => {
		act(() => openRowPage(source.session, id(3)));
		await tick();
		await write("col_1", "many", "Enter");
		expect(q("[role=alert]")?.textContent).toContain("is not a number");
		await act(async () => void fireEvent.keyDown(field("col_1"), { key: "Escape" }));
		expect(field("col_1").value).toBe("30");
		expect(page()).toBe(id(3));
		await act(async () => void fireEvent.keyDown(field("col_1"), { key: "Escape" }));
		expect(page()).toBeUndefined();
	});

	it("writes nothing before a composition is over, and keeps text that does not fit when the page is left", async () => {
		act(() => openRowPage(source.session, id(3)));
		await tick();
		const edit = vi.spyOn(source.table, "edit");
		const title = field("col_0");
		title.focus();
		fireEvent.compositionStart(title);
		title.value = "zhong";
		fireEvent.input(title, { isComposing: true });
		await tick(900);
		fireEvent.keyDown(title, { key: "Enter", keyCode: 229 });
		expect(edit).not.toHaveBeenCalled();
		title.value = "中";
		fireEvent.compositionEnd(title);
		await write("col_1", "many");
		expect(edit.mock.calls.map(([ops]) => ops)).toEqual([[{ op: "cells.set", rows: [{ rowId: id(3), cells: { col_0: "中" } }] }]]);
		await act(async () => closeRowPage(source.session));
		expect(edit).toHaveBeenCalledTimes(1);
		expect(notify.mock.calls[0]![0]).toContain("“many” in Estimate was not saved");
		expect(cellDraftsOf(source.session.holder)).toMatchObject([{ rowId: id(3), text: "many" }]);
	});

	it("steps through the rows of the view, also those that are not loaded, and says where it ends", async () => {
		act(() => openRowPage(source.session, id(4)));
		await tick();
		for (const expected of [5, 6]) {
			await click("[data-next-row]");
			await tick();
			expect(page()).toBe(id(expected));
		}
		act(() => openRowPage(source.session, id(19)));
		await click("[data-next-row]");
		await tick();
		expect(q("[data-page-notice]")?.textContent).toBe("This is the last row.");
	});

	it("opens a row the filter hides from outside, and says when a row is gone", async () => {
		const shown = revealRowPage(source.session, id(25));
		await tick();
		await expect(shown).resolves.toBe(true);
		await tick(20);
		expect(page()).toBe(id(25));
		expect(field("col_0").value).toBe("Task 25");
		await click("[data-next-row]");
		await tick();
		expect(q("[data-page-notice]")?.textContent).toContain("not in the view");
		source.other([{ op: "rows.delete", rowIds: [id(26)] }]);
		await tick();
		const gone = revealRowPage(source.session, id(26));
		await tick();
		await expect(gone).resolves.toBe(false);
	});

	it("closes both handles, so that many rows can be looked at one after another", async () => {
		const [rows, texts] = [vi.spyOn(source.table, "openRow"), vi.spyOn(source.table, "openRowText")];
		for (let n = 0; n < 12; n += 1) {
			act(() => openRowPage(source.session, id(n)));
			await tick();
			expect(field("col_0").value).toBe(`Task ${n}`);
			expect(q("[data-page-problem]")).toBeNull();
		}
		expect(rows).toHaveBeenCalledTimes(12);
		// The editor opens the text of its page once more, see `OpenUntilWritten`. None stays open.
		const docs = new Map(texts.mock.results.map(({ value }) => [value.rowId, value.doc]));
		expect(docs.size).toBe(12);
		expect([...docs.values()].map((doc) => doc.isDestroyed)).toEqual([...Array(11).fill(true), false]);
		act(() => closeRowPage(source.session));
		await tick();
		expect(docs.get(id(11))!.isDestroyed).toBe(true);
	});

	it("says that a row was deleted and becomes read-only", async () => {
		act(() => openRowPage(source.session, id(3)));
		await tick();
		source.other([{ op: "rows.delete", rowIds: [id(3)] }]);
		await tick(600);
		expect(q("[data-row-deleted]")?.textContent).toContain("This row was deleted.");
		expect(q("[data-row-page] textarea")).toBeNull();
		expect(q("[data-closed-field=col_0]")?.textContent).toBe("Task 3");
	});

	it("shows the text in the editor of text documents, live, and tells the shell nothing of its places", async () => {
		act(() => openRowPage(source.session, id(3)));
		await withText();
		const other = source.memory.addClient().client.open(source.session.id);
		await tick();
		const theirs = other.table!.openRowText(id(3));
		await tick();
		theirs.doc.transact(() => sourceOf(theirs.doc).insert(0, "# 标题\n\nTheir text"), theirs.localOrigin);
		await tick(600);
		expect(q("[data-row-text] h1")?.textContent).toBe("标题");
		expect(shell.bind).not.toHaveBeenCalled();
		theirs.close();
		other.close();
	}, 30_000);

	describe("text of a deleted or refused row page", () => {
		/** Text on the server, more of it offline, and the page refused (e.g. full) on reconnect. */
		async function refuse(n: number, stored = "# Plan\n\n") {
			const open = source.table.openRow(id(n));
			const text = source.table.openRowText(id(n));
			await tick();
			if (stored) text.doc.transact(() => sourceOf(text.doc).insert(0, stored), text.localOrigin);
			await tick(50);
			source.memory.pause();
			text.doc.transact(() => sourceOf(text.doc).insert(stored.length, `Only **here** ${n}`), text.localOrigin);
			const orig = source.memory.table(source.session.id).applyPageUpdate.bind(source.memory.table(source.session.id));
			const spy = vi.spyOn(source.memory.table(source.session.id), "applyPageUpdate").mockImplementation((rowId, update, src) => {
				if (rowId === id(n)) throw new DocumentError("too_large", "The page is full");
				return orig(rowId, update, src);
			});
			await act(async () => source.memory.resume());
			await tick(50);
			spy.mockRestore();
			text.close();
			open.close();
			await tick();
		}
		const pressed = (text: string) =>
			act(async () => void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === text)!));

		it("is accepted for a deleted row while its page exists, and present when the row is restored (decision 8)", async () => {
			const text = source.table.openRowText(id(3));
			await tick();
			text.doc.transact(() => sourceOf(text.doc).insert(0, "# Plan\n\n"), text.localOrigin);
			await tick(50);
			source.memory.pause();
			text.doc.transact(() => sourceOf(text.doc).insert(8, "Written while deleted"), text.localOrigin);
			source.memory.table(source.session.id).edit({ changeId: "chg_gone_3", ops: [{ op: "rows.delete", rowIds: [id(3)] }] });
			await act(async () => source.memory.resume());
			await tick(50);
			text.close();
			expect(q("[data-refused-edit]")).toBeNull();
			source.memory.table(source.session.id).reverse({ changeId: "chg_restore_3", target: "chg_gone_3" });
			const restored = source.table.openRowText(id(3));
			await tick(50);
			expect(sourceOf(restored.doc).toString()).toBe("# Plan\n\nWritten while deleted");
			restored.close();
		}, 30_000);

		it("is shown when refused, and is discarded only after a question", async () => {
			await refuse(3);
			expect(q("[data-refused-edit]")?.textContent).toContain("Page of “Task 3” was not saved: The page is full.");
			await click("[data-refused-edit] [data-discard-edit]");
			expect(q("[data-refused-edit]")).not.toBeNull();
			await pressed("Discard the text");
			await tick(50);
			expect(q("[data-refused-edit]")).toBeNull();
		}, 30_000);

		it("is copied as Markdown, and stays", async () => {
			const writeText = vi.fn(async () => {});
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
			await refuse(3);
			await click("[data-refused-edit] [data-copy-edit]");
			await tick();
			expect(writeText).toHaveBeenCalledWith("# Plan\n\nOnly **here** 3");
			expect(q("[data-refused-edit] [data-copy-edit]")?.textContent).toBe("Copied");
			expect(q("[data-refused-edit]")).not.toBeNull();
		});

		it("is listed for each refused row page, and can only be copied where nothing may be written", async () => {
			await refuse(3);
			await refuse(4, "");
			expect([...document.querySelectorAll("[data-refused-edit]")].map((element) => element.textContent)).toEqual([
				expect.stringContaining("Page of “Task 3”"),
				expect.stringContaining("Page of “Task 4”"),
			]);
			cleanup();
			render(
				<RowPageFrame session={source.session} shell={{ ...shell, readOnly: true }} view={{ query, follow }}>
					<div />
				</RowPageFrame>,
			);
			expect(document.querySelectorAll("[data-copy-edit]")).toHaveLength(2);
			expect(document.querySelector("[data-discard-edit]")).toBeNull();
		});

		it("is readable while it waits, after a reload without the server", async () => {
			const local = createMemoryLocalStore();
			const first = source.memory.addClient({ local: { ...local, list: async () => [] } });
			const visit = first.client.open(source.session.id);
			await tick();
			const text = visit.table!.openRowText(id(5));
			await tick();
			text.doc.transact(() => sourceOf(text.doc).insert(0, "Stored. "), text.localOrigin);
			await tick(3_000);
			first.setOnline(false);
			await tick();
			text.doc.transact(() => sourceOf(text.doc).insert(8, "Waiting."), text.localOrigin);
			await tick();
			visit.close();
			const next = source.memory.addClient({ local: { ...local, list: async () => [] } });
			next.setOnline(false);
			const session = next.client.open(source.session.id);
			await tick();
			cleanup();
			render(
				<RowPageFrame session={session} shell={shell} view={undefined}>
					<div />
				</RowPageFrame>,
			);
			act(() => openRowPage(session, id(5)));
			await withText();
			expect(q("[data-row-text]")?.textContent).toContain("Stored. Waiting.");
			cleanup();
			session.close();
		}, 30_000);
	});

	it("lists a refused edit of an earlier visit, with its text to copy", async () => {
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		const local = createMemoryLocalStore();
		const row = (n: number, cells: Record<string, string | number>) => ({ op: "cells.set" as const, rows: [{ rowId: id(n), cells }] });
		const h = local.outbox.open(docAddress(source.session.id));
		await h.ready;
		await h.put(entryForItem("a", { table: { changeId: "chg_a", ops: [row(3, { col_0: "opt_in list" })] } }));
		await h.put(entryForItem("b", { table: { changeId: "chg_b", ops: [row(4, { col_0: "Kept", col_1: 5 }), row(3, { col_0: "Lost" })] } }));
		await h.close();
		source.other([{ op: "rows.delete", rowIds: [id(3)] }]);
		await tick();
		const session = source.memory.addClient({ local }).client.open(source.session.id);
		await tick(50);
		cleanup();
		render(
			<RowPageFrame session={session} shell={shell} view={undefined}>
				<div />
			</RowPageFrame>,
		);
		const said = () => [...document.querySelectorAll("[data-refused-edit] > span:first-child")].map((element) => element.textContent);
		expect(said()).toEqual([
			"“opt_in list” in Task was not saved: This row was deleted. The text is only on this device.",
			"“Kept” and 2 more cells were not saved: This row was deleted. The text is only on this device.",
		]);
		await click("[data-refused-edit=chg_b] [data-copy-edit]");
		expect(writeText).toHaveBeenCalledWith("Kept\t5\nLost");
		await click("[data-refused-edit=chg_a] [data-discard-edit]");
		await act(
			async () =>
				void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Discard the text")!),
		);
		expect(said()).toHaveLength(1);
		cleanup();
		session.close();
	});

	it("still shows what waits for a table that was deleted elsewhere, after a reload", async () => {
		const local = createMemoryLocalStore();
		const quiet = { ...local, list: async () => [] };
		const first = source.memory.addClient({ local: quiet });
		const visit = first.client.open(source.session.id);
		await tick(50);
		const text = visit.table!.openRowText(id(3));
		await tick();
		first.setOnline(false);
		await tick();
		visit.table!.edit([{ op: "cells.set", rows: [{ rowId: id(3), cells: { col_0: "Typed" } }] }]);
		text.doc.transact(() => sourceOf(text.doc).insert(0, "On the page"), text.localOrigin);
		visit.createThread(rowAnchor(id(3), { quote: "Task 3", label: "Task 3" }), "A comment");
		await tick();
		visit.close();
		await source.memory.client.delete(source.session.id);
		const session = source.memory.addClient({ local: quiet }).client.open(source.session.id);
		await tick(50);
		cleanup();
		render(<Canvas session={session} shell={{ ...shell, readOnly: true }} />);
		expect(document.body.textContent).not.toContain("The table cannot be shown");
		expect(
			[...document.querySelectorAll("[data-left]")].map((element) => [...element.querySelectorAll("p")].map((line) => line.textContent)),
		).toEqual([
			["Cell", "Typed"],
			["Page of a row", "On the page"],
			["Comment on “Task 3”", "A comment"],
		]);
		expect(document.querySelectorAll("[data-copy-left]")).toHaveLength(3);
		expect(q("[data-open-refused], [data-move-refused]")).toBeNull();
		cleanup();
		session.close();
	});
});
