/** Table cell open and returned entries on `@pika/outbox`: coalescing, page-end, atomic "Correct it", crash claim, and cross-window isolation. */
import { createIndexedDbLocalStore, docAddress, entryForItem } from "@pika/documents/browser";
import { createMemoryDevice, type Device, Outbox } from "@pika/outbox";
import { FakeBrowser } from "@pika/outbox/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cellDraftsOf, keepCellDraft, type NewCellDraft, OpenCell } from "../src/documents/modes/table/cells";

const ALICE = "https://pika.test/u/alice/api/v1/";
const DOC = "doc";
const draft = (words: string, more: Partial<NewCellDraft> = {}): NewCellDraft => ({
	rowId: "row_1",
	columnId: "col_1",
	column: "Count",
	text: words,
	reason: "It is not a number",
	...more,
});

describe("table cell entries on @pika/outbox", () => {
	let browser: FakeBrowser;
	beforeEach(() => {
		browser = new FakeBrowser();
	});
	afterEach(() => {
		browser.dispose();
		vi.useRealTimers();
	});

	it("returns long texts with `before` across a reload, separated by document and account", async () => {
		const page1 = browser.page();
		const local1 = page1.run(() => createIndexedDbLocalStore(ALICE));
		const h1 = page1.run(() => local1.outbox.open(docAddress(DOC)));
		await h1.ready;
		const long = `${"长文本 ".repeat(4_000)}\nend`;
		page1.run(() => keepCellDraft(h1, draft(long, { before: ["opt_1"] })));
		page1.run(() => keepCellDraft(h1, draft("other", { rowId: "row_2" })));
		await h1.flush();
		page1.end();

		const page2 = browser.page();
		const local2 = page2.run(() => createIndexedDbLocalStore(ALICE));
		const h2 = page2.run(() => local2.outbox.open(docAddress(DOC)));
		await h2.ready;
		expect(cellDraftsOf(h2)).toMatchObject([
			{ text: long, before: ["opt_1"], column: "Count" },
			{ text: "other", rowId: "row_2" },
		]);
		expect((await page2.run(() => local2.outbox.list())).flatMap((l) => l.entries)).toHaveLength(2);

		const pageBob = browser.page();
		const bob = pageBob.run(() => createIndexedDbLocalStore("https://pika.test/u/bob/api/v1/"));
		const hBob = pageBob.run(() => bob.outbox.open(docAddress(DOC)));
		await hBob.ready;
		expect(hBob.entries.get()).toEqual([]);
	});

	it("keeps a second text for the same cell beside the first, deduplicates identical text, and strips repeated text from reason", async () => {
		const h1 = new Outbox(undefined, { openThrottleMs: 0, beforeUnload: false }).open(docAddress(DOC));
		keepCellDraft(h1, draft("many"));
		keepCellDraft(h1, draft("more"));
		keepCellDraft(h1, draft("many"));
		expect(
			cellDraftsOf(h1)
				.map((d) => d.text)
				.sort(),
		).toEqual(["many", "more"]);

		const h2 = new Outbox(undefined, { openThrottleMs: 0, beforeUnload: false }).open(docAddress("doc2"));
		for (const words of ['three\n四个 $& "x"', " many "]) {
			keepCellDraft(h2, draft(words, { reason: `${JSON.stringify(words.trim())} is not a number` }));
		}
		expect(cellDraftsOf(h2).map(({ reason }) => reason)).toEqual(["It is not a number", "It is not a number"]);
	});

	it("coalesces open cell typing at 200 ms, stays open on page-end (unlisted in living window), and removes on cancel", async () => {
		const device: Device = createMemoryDevice("coalesce");
		const spy = vi.spyOn(device, "casWrite");
		const outbox = new Outbox(device, { openThrottleMs: 200, beforeUnload: false });
		const holder = outbox.open(docAddress(DOC));
		await holder.ready;
		const editor = new OpenCell(holder);

		editor.holds(draft("m"));
		editor.holds(draft("ma"));
		editor.holds(draft("many"));
		expect(spy).toHaveBeenCalledTimes(0);
		await browser.advance(200);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(cellDraftsOf(holder)).toEqual([]);

		// On page-end it stays `open` in this living holder (never listed until leave/claim).
		editor.flush(draft("many"));
		await holder.flush();
		expect(cellDraftsOf(holder)).toEqual([]);
		const loaded = (await device.readAddress(docAddress(DOC))).rows.filter((r) => !r.removed && r.kind !== "holder");
		expect(loaded).toMatchObject([{ kind: "cell", state: "open", holder: holder.id, words: "many" }]);

		// Cancelling removes it cleanly.
		editor.end();
		await holder.flush();
		expect((await device.readAddress(docAddress(DOC))).rows.filter((r) => !r.removed && r.kind !== "holder")).toEqual([]);
	});

	it("commits open -> pending with the same id and Correct-it -> pending in one atomic write, and cancel restores Correct-it", async () => {
		const device: Device = createMemoryDevice("test");
		const writes: { puts: number; removes: number }[] = [];
		const origWrite = device.casWrite.bind(device);
		vi.spyOn(device, "casWrite").mockImplementation(async (address, holderId, ops) => {
			writes.push({
				puts: ops.filter((o) => o.entry !== undefined).length,
				removes: ops.filter((o) => o.entry === undefined).length,
			});
			return origWrite(address, holderId, ops);
		});
		const outbox = new Outbox(device, { openThrottleMs: 0, beforeUnload: false });
		const holder = outbox.open(docAddress(DOC));
		await holder.ready;

		// Open -> commit keeps the same entry id in one write.
		const open = new OpenCell(holder);
		open.holds(draft("42"));
		writes.length = 0;
		let openId!: string;
		let openWrite!: Promise<void>;
		open.commit(({ id, replaces }) => {
			expect(replaces).toBeUndefined();
			openId = id;
			openWrite = holder.write({
				put: [entryForItem(id, { table: { changeId: id, ops: [{ op: "cells.set", rows: [{ rowId: "row_1", cells: { col_1: 42 } }] }] } })],
			});
		});
		await openWrite;
		expect(writes).toEqual([{ puts: 1, removes: 0 }]);
		expect(
			(await device.readAddress(docAddress(DOC))).rows.filter((r) => !r.removed && r.kind !== "holder").map((e) => [e.id, e.state]),
		).toEqual([[openId, "pending"]]);

		// Returned ("Correct it") -> open in this holder -> cancel puts it back to returned!
		await holder.letGo([openId], { because: "kept by the server" });
		keepCellDraft(holder, draft("many"));
		await holder.flush();
		const [returned] = cellDraftsOf(holder);
		expect(returned).toBeDefined();
		const correct = new OpenCell(holder);
		expect(await correct.adopt(returned!)).toBe(true);
		expect(cellDraftsOf(holder)).toEqual([]);
		correct.holds(draft("still bad"));
		correct.end();
		await holder.flush();
		expect(cellDraftsOf(holder)).toMatchObject([{ id: returned!.id, text: "many", reason: "It is not a number" }]);

		// Reopen again -> commit generates a NEW id and removes the old entry in ONE atomic write (Step 6).
		expect(await correct.adopt(cellDraftsOf(holder)[0]!)).toBe(true);
		expect(cellDraftsOf(holder)).toEqual([]);
		writes.length = 0;
		let changeId!: string;
		let correctWrite!: Promise<void>;
		correct.commit(({ id, replaces }) => {
			expect(id).not.toBe(returned!.id);
			expect(replaces).toBe(returned!.id);
			changeId = id;
			correctWrite = holder.write({
				put: [entryForItem(id, { table: { changeId: id, ops: [{ op: "cells.set", rows: [{ rowId: "row_1", cells: { col_1: 12 } }] }] } })],
				remove: [{ id: replaces!, into: id }],
			});
		});
		await correctWrite;
		expect(writes).toEqual([{ puts: 1, removes: 1 }]);
		expect(
			(await device.readAddress(docAddress(DOC))).rows.filter((r) => !r.removed && r.kind !== "holder").map((e) => [e.id, e.state]),
		).toEqual([[changeId, "pending"]]);
	});

	it("claims an open cell left behind by a crashed window directly to returned without a duplicate holder", async () => {
		const page1 = browser.page();
		const local1 = page1.run(() => createIndexedDbLocalStore(ALICE));
		const h1 = page1.run(() => local1.outbox.open(docAddress(DOC)));
		await h1.ready;
		const editor = new OpenCell(h1);
		page1.run(() => editor.holds(draft("mid-thought")));
		await h1.flush();
		// Hard process kill: no pagehide, lock released.
		page1.crash();

		const pageA = browser.page();
		const a = pageA.run(() => createIndexedDbLocalStore(ALICE).outbox.open(docAddress(DOC)));
		const pageB = browser.page();
		const b = pageB.run(() => createIndexedDbLocalStore(ALICE).outbox.open(docAddress(DOC)));
		await Promise.all([a.ready, b.ready]);
		await browser.advance(20);
		expect(a.entries.get()).toMatchObject([{ kind: "cell", state: "returned", words: "mid-thought" }]);
		expect(a.entries.get()[0]!.holder).toBeUndefined();
		expect(b.entries.get()).toMatchObject([{ kind: "cell", state: "returned", words: "mid-thought" }]);
	});
});
