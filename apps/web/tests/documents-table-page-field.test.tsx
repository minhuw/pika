/** A formula or Markdown source on the page of a row, whose place somebody else deletes while the owner writes in its field. */
import { sourceOf } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { createMemoryLocalStore, type LocalStore } from "@pika/documents/browser";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useDocumentSession } from "../src/documents/hooks";
import type { ModeShell } from "../src/documents/mode";
import { Canvas } from "../src/documents/modes/table/Canvas";
import { openRowPage } from "../src/documents/modes/table/page";
import { tableStore } from "../src/documents/modes/table/state";
import { OnlyHere } from "../src/documents/OnlyHere";
import { ConnectionStatus } from "../src/documents/status";
import { id, openTestTable, type TestTable, VIEW } from "./documents-table-memory";

const ROW = id(3);
const shell = {
	readOnly: false,
	notify() {},
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	setSelection() {},
	layoutChanged() {},
	bind: () => () => {},
} as unknown as ModeShell;
let source: TestTable;
let other: DocumentSession;
let session: DocumentSession;
let locals = new Map<string, LocalStore>();
const localFor = (account: string) => {
	let store = locals.get(account);
	if (!store) locals.set(account, (store = { ...createMemoryLocalStore(), list: async () => [] }));
	return store;
};
const tick = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
const field = () => document.querySelector<HTMLTextAreaElement>("textarea.doc-source-field");
const listed = () => [...document.querySelectorAll("[data-only-here] [data-refused-edit]")].map((item) => item.textContent);
const count = () => document.querySelector("[data-show-only-here]")?.textContent;

/** The document in a window of an account, as after a reload. */
async function visit(account = "alice") {
	cleanup();
	const { client } = source.memory.addClient({ local: localFor(account) });
	function Page() {
		const opened = useDocumentSession(client, "doc_table");
		if (!opened) return null;
		session = opened;
		return (
			<>
				<ConnectionStatus session={opened} onShow={() => {}} />
				<OnlyHere session={opened} fieldsOnly readOnly={false} onEmpty={() => {}} />
				<Canvas session={opened} shell={shell} />
			</>
		);
	}
	render(<Page />);
	await tick(20);
	act(() => tableStore(session).setState({ viewId: VIEW }));
	await tick(20);
}
/** Somebody else changes the text of the row. */
async function elsewhere(edit: (text: ReturnType<typeof sourceOf>) => void) {
	const text = other.table!.openRowText(ROW);
	await tick(50);
	text.doc.transact(() => edit(sourceOf(text.doc)), text.localOrigin);
	await tick(600);
	text.close();
}
beforeEach(async () => {
	vi.useFakeTimers();
	localStorage.clear();
	locals = new Map();
	Element.prototype.scrollIntoView = () => {};
	globalThis.DOMRect ??= class {} as never;
	Range.prototype.getClientRects = () => [] as never;
	Range.prototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;
	source = await openTestTable({ rows: 20 }, () => vi.advanceTimersByTimeAsync(0));
	other = source.memory.addClient().client.open("doc_table");
	await tick(20);
});
afterEach(() => {
	cleanup();
	other.close();
	source.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

it.each([
	["Formula", "One $x^2$ two.", ".doc-inline-source", "y^3"],
	["Markdown source", "<div>raw</div>", ".doc-block-source", "<div>mine</div>"],
])(
	"%s: its words are listed once over the table, also after a reload, until they are discarded",
	async (label, part, holder, words) => {
		await elsewhere((text) => text.insert(0, `${part}\n\nEnd.\n`));
		await visit();
		act(() => openRowPage(session, ROW));
		await vi.waitFor(async () => {
			await tick(50);
			expect(document.querySelector(holder)).not.toBeNull();
		}, 20_000);
		act(() => void document.querySelector(holder)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		fireEvent.input(field()!, { target: { value: words } });
		expect(listed()).toEqual([]);
		await elsewhere((text) => text.delete(0, part.length + 2));
		await tick(200);
		expect(field()).toBeNull();
		const once = () => {
			expect(listed()).toEqual([expect.stringContaining(`${label} on the page of “Task 3” was not saved`)]);
			expect(listed()[0]).toContain(words);
			expect(count()).toBe("1 edit not saved");
		};
		once();
		await visit("bob");
		expect(listed()).toEqual([]);
		await visit();
		once();
		await act(async () => void fireEvent.click(document.querySelector("[data-only-here] [data-discard-edit]")!));
		await act(
			async () =>
				void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Discard the text")!),
		);
		expect([listed(), count()]).toEqual([[], undefined]);
		await visit();
		expect(listed()).toEqual([]);
	},
	40_000,
);

it("words that can be written go into the text of the row when its page closes, and are not listed", async () => {
	await elsewhere((text) => text.insert(0, "One $x^2$ two.\n"));
	await visit();
	act(() => openRowPage(session, ROW));
	await vi.waitFor(async () => {
		await tick(50);
		expect(document.querySelector(".doc-inline-source")).not.toBeNull();
	}, 20_000);
	act(() => void document.querySelector(".doc-inline-source")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
	fireEvent.input(field()!, { target: { value: "y^3" } });
	await act(async () => void fireEvent.click(document.querySelector("[data-close-row-page]")!));
	await tick(1200);
	let now = "";
	await elsewhere((text) => void (now = text.toString()));
	expect(now).toBe("One $y^3$ two.\n");
	expect(listed()).toEqual([]);
}, 40_000);
