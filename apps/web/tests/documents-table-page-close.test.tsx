/** Letters of an open composition in the long text of a row, for every way its page can go: they are written, into that row only. */
import { sourceOf } from "@pika/docs-text";
import { type ConnectionState, createStore, type DocumentSession } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import { cellAnchor, rowAnchor } from "@pika/documents/table";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDocumentSession } from "../src/documents/hooks";
import type { ModeHandle, ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { HEADER_HEIGHT, ROW_HEIGHT, SUMMARY_HEIGHT } from "../src/documents/modes/table/geometry";
import { openRowPage } from "../src/documents/modes/table/page";
import PageText from "../src/documents/modes/table/page/PageText";
import { rowPageOf } from "../src/documents/modes/table/page/store";
import { tableStore } from "../src/documents/modes/table/state";
import { sessionHolderOf } from "../src/documents/sessionHolder";
import { COLUMNS, id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const ROW = id(3);
const [BEFORE, AFTER] = [id(2), id(4)];
let source: TestTable;
/** The device on which the page is shown, and what it stores. */
let device: ReturnType<TestTable["memory"]["addClient"]>;
let local: ReturnType<typeof createMemoryLocalStore>;
/** The one that is shown: `Page` opens it as the app does. */
let session: DocumentSession;
let handle: ModeHandle;
let show: (documentId: string | null) => void;
let other: DocumentSession;
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const prose = () => q("[data-row-text] .doc-prose")!;
const page = () => q("[data-row-page]")?.dataset.rowPage;
const shell = {
	readOnly: false,
	notify: () => {},
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	setSelection: () => {},
	layoutChanged: () => {},
	bind: (next: ModeHandle) => {
		handle = next;
		return () => {};
	},
} as unknown as ModeShell;

function Page({ documentId }: { documentId: string }) {
	const opened = useDocumentSession(device.client, documentId);
	if (!opened) return null;
	if (documentId === "doc_table") session = opened;
	return <Canvas session={opened} shell={shell} />;
}

async function start(board = false) {
	source = await openTestTable(
		{ rows: 20, ...(board && { view: { type: "board", group: { columnId: "col_2", showEmptyGroups: true } } as object }) },
		() => vi.advanceTimersByTimeAsync(0),
	);
	local = createMemoryLocalStore();
	device = source.memory.addClient({ local });
	source.memory.seed({ id: "doc_other", title: "Other", rows: 3, columns: COLUMNS });
	const drawn = render(<Page documentId="doc_table" />);
	show = (documentId) => (documentId === null ? drawn.unmount() : drawn.rerender(<Page documentId={documentId} />));
	await tick(20);
	act(() => tableStore(session).setState({ viewId: VIEW }));
	await tick(20);
	other = source.memory.addClient().client.open("doc_table");
	await tick(20);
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
	other?.close();
	source.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** What the server has of the page of a row, as another window reads it. */
const stored = async (rowId: string): Promise<string> => {
	const text = other.table!.openRowText(rowId);
	await tick(50);
	const words = sourceOf(text.doc).toString().trim();
	text.close();
	return words;
};
/** What the server refused of pages and only this device has. */
const refusedOf = ({ table }: DocumentSession) =>
	table!.refusedEdits!.get().flatMap((e) => (e.page ? [[e.page.rowId, e.page.text.trim()]] : []));
/** The page is open, "Words " is stored, and the input method shows "zhong" behind it. */
async function compose(full = false): Promise<void> {
	act(() => {
		openRowPage(session, ROW);
		rowPageOf(session).setState({ full });
	});
	await vi.waitFor(async () => {
		await tick(50);
		expect(prose()).not.toBeNull();
	}, 20_000);
	const theirs = other.table!.openRowText(ROW);
	await tick(20);
	theirs.doc.transact(() => sourceOf(theirs.doc).insert(0, "Words "), theirs.localOrigin);
	await tick(600);
	theirs.close();
	const letters = prose().querySelector("p")!.firstChild as Text;
	await act(async () => {
		prose().focus();
		getSelection()!.collapse(letters, letters.data.length);
		document.dispatchEvent(new Event("selectionchange"));
		fireEvent.compositionStart(prose());
		letters.data += "zhong";
		getSelection()!.collapse(letters, letters.data.length);
		fireEvent.compositionUpdate(prose(), { data: "zhong" });
	});
	expect(prose().textContent).toContain("zhong");
	expect(await stored(ROW)).toBe("Words");
}
/** The input method ends, as when the focus leaves or the letters are committed. The editor waits a moment before it writes them. */
const end = () => act(() => void fireEvent.compositionEnd(prose(), { data: "zhong" }));
const click = (selector: string) => act(async () => void fireEvent.click(q(selector)!));
const pressEscape = (init: object = {}) => act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape", ...init }));

/** `now`: the row whose page is open afterwards, undefined for none. `board`, `full`: where it happens. */
const WAYS: Record<string, { go: () => Promise<unknown>; now: string | undefined; board?: true; full?: true }> = {
	"the button X": { go: () => click("[data-close-row-page]"), now: undefined },
	"the button X of a page over the whole canvas": { go: () => click("[data-close-row-page]"), now: undefined, full: true },
	"the next row": { go: () => click("[data-next-row]"), now: AFTER },
	"the previous row": { go: () => click("[data-previous-row]"), now: BEFORE },
	"another row opened from the grid": {
		go: () => act(async () => tableStore(session).getState().grid!.openRow(tableStore(session).getState().grid!.rowAt(4))),
		now: AFTER,
	},
	"another row opened from the board": {
		go: () => act(async () => void fireEvent.doubleClick(q(`[data-card="${AFTER}"]`)!)),
		now: AFTER,
		board: true,
	},
	"the same row opened anew": { go: () => act(async () => openRowPage(session, ROW, { again: true })), now: ROW },
	"a comment on another row, with the page over the canvas": {
		go: () => act(async () => void (await handle.reveal(rowAnchor(AFTER, { quote: "", label: "" })))),
		now: AFTER,
		full: true,
	},
	"a comment on another row, with the page at the side": {
		go: () => act(async () => void (await handle.reveal(cellAnchor(AFTER, "col_1", { quote: "", label: "" })))),
		now: AFTER,
	},
	"another view": {
		go: () => act(async () => tableStore(session).setState({ viewId: session.table!.schema.get()!.views[0]!.id })),
		now: ROW,
	},
	"the page put to the side": { go: () => click("[data-fill-canvas]"), now: ROW, full: true },
	"the page over the canvas": { go: () => click("[data-fill-canvas]"), now: ROW },
	"another document": { go: () => act(async () => show("doc_other")), now: undefined },
	"the document closed": { go: () => act(async () => show(null)), now: undefined },
};

describe("letters of a composition in the text of a row", () => {
	describe.each(Object.entries(WAYS))("and %s", (_name, { go, now, board = false, full = false }) => {
		it.each(["open", "just ended"])(
			"are written while it is %s",
			async (state) => {
				await start(board);
				await compose(full);
				if (state === "just ended") end();
				await go();
				await tick(300);
				expect(page()).toBe(now);
				// Where the page stays, the input method goes on.
				if (now === ROW && state === "open" && prose().textContent!.includes("zhong")) end();
				await tick(1200);
				expect(await stored(ROW)).toBe("Words zhong");
				for (const row of [BEFORE, AFTER]) expect(await stored(row)).toBe("");
			},
			30_000,
		);
	});

	it("belong to the input method at the first Escape, and are written with the page that the second one closes", async () => {
		await start();
		await compose();
		await pressEscape({ isComposing: true, keyCode: 229 });
		expect(page()).toBe(ROW);
		end();
		await pressEscape();
		expect(page()).toBeUndefined();
		await tick(1200);
		expect(await stored(ROW)).toBe("Words zhong");
	}, 30_000);

	it("are not written when they were given up before the page closed", async () => {
		await start();
		await compose();
		const letters = prose().querySelector("p")!.firstChild as Text;
		await act(async () => {
			fireEvent.compositionUpdate(prose(), { data: "" });
			letters.data = letters.data.replace("zhong", "");
			fireEvent.compositionEnd(prose(), { data: "" });
		});
		await click("[data-close-row-page]");
		await tick(1200);
		expect(await stored(ROW)).toBe("Words");
	}, 30_000);

	it("are accepted on the deleted row's page while its page still exists (decision 8)", async () => {
		await start();
		await compose();
		act(() => source.other([{ op: "rows.delete", rowIds: [ROW] }]));
		await tick(600);
		expect(q("[data-row-deleted]")).not.toBeNull();
		await click("[data-close-row-page]");
		await tick(1200);
		expect(page()).toBeUndefined();
		expect(refusedOf(session)).toEqual([]);
		expect(await stored(ROW)).toBe("Words zhong");
	}, 30_000);

	it("are sent when the connection is back, also when the document was left without one", async () => {
		await start();
		await compose();
		act(() => device.setOnline(false));
		await tick(100);
		await act(async () => show("doc_other"));
		await tick(300);
		act(() => device.setOnline(true));
		await tick(30_000);
		expect(await stored(ROW)).toBe("Words zhong");
	}, 30_000);

	it("leave no text open behind them", async () => {
		await start();
		await compose();
		const text = session.table!.openRowText(ROW);
		const ended = vi.fn();
		text.doc.on("destroy", ended);
		text.close();
		expect(ended).not.toHaveBeenCalled();
		await click("[data-close-row-page]");
		expect(ended).toHaveBeenCalledOnce();
		expect(screen.queryByRole("textbox", { name: "Document text" })).toBeNull();
	}, 30_000);

	it("are no reason to open the text of a document that was refused while the editor loaded", async () => {
		await start();
		const text = session.table!.openRowText(ROW);
		const refused = { ...text, connection: createStore<ConnectionState>({ ...text.connection.get(), state: "rejected" }) };
		const openRowText = vi.fn(() => {
			throw new Error("refused");
		});
		const drawn = render(
			<PageText
				table={{ ...session.table!, openRowText }}
				text={refused}
				shell={shell}
				readOnly
				holder={sessionHolderOf(session)}
				place={() => ""}
			/>,
		);
		await tick(50);
		drawn.unmount();
		expect(openRowText).not.toHaveBeenCalled();
		text.close();
	}, 30_000);
});
