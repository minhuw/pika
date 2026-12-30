/** Comment drafts backed by `@pika/outbox` (`DraftBook` + `OpenField`): reload, atomic commit (`{ id, replaces }`), two windows, and full storage. */
import type { DocAnchor } from "@pika/documents";
import { createMemoryLocalStore, docAddress } from "@pika/documents/browser";
import { createMemoryDevice, createOutbox, type Device, type Holder, Outbox } from "@pika/outbox";
import { FakeBrowser } from "@pika/outbox/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDraftBook, type DraftBook, type DraftTarget } from "../src/documents/drafts";

const ALICE = "https://pika.test/u/alice/api/v1/";
const anchor: DocAnchor = { kind: "range", data: { at: 1 }, quote: "words", label: "Line 1" };
const reply = (threadId = "thr_1"): DraftTarget => ({ kind: "reply", threadId, anchor });
const textsOf = (drafts: DraftBook) => drafts.all.get().map(({ text }) => text);

let browser: FakeBrowser;
const openHolders: Holder[] = [];
const openOutboxes: Outbox[] = [];

beforeEach(() => {
	browser = new FakeBrowser();
});
afterEach(async () => {
	for (const holder of openHolders.splice(0)) await holder.close().catch(() => {});
	for (const outbox of openOutboxes.splice(0)) outbox.dispose();
	browser.dispose();
});

async function openOnBrowser(scope = ALICE, docId = "doc") {
	const page = browser.page();
	const outbox = createOutbox(scope, { openThrottleMs: 0 });
	openOutboxes.push(outbox);
	const holder = outbox.open(docAddress(docId));
	openHolders.push(holder);
	await holder.ready;
	const drafts = createDraftBook(holder);
	return { page, outbox, holder, drafts };
}

describe("drafts on this device", () => {
	it("are there after a reload (claimed as returned), each kind for its own target", async () => {
		const first = await openOnBrowser();
		const agent = { sessionId: "s", name: "Atlas" };
		const targets: DraftTarget[] = [
			reply(),
			reply("thr_2"),
			{ kind: "edit", threadId: "thr_1", messageId: "msg_1", anchor, prefilled: "As posted" },
			{ kind: "ask", proposalId: "p1", agent, anchor },
		];
		for (const [i, target] of targets.entries()) first.drafts.field(target).write(`text ${i}`);
		first.drafts.field({ kind: "new", anchor }).write("new here");
		await first.holder.flush();
		await first.holder.close();
		first.page.end();

		const again = await openOnBrowser();
		await browser.until(() => expect(again.drafts.all.get()).toHaveLength(5));
		expect(targets.map((target) => again.drafts.field(target).text)).toEqual(["text 0", "text 1", "text 2", "text 3"]);
		expect(textsOf(again.drafts)).toContain("new here");
		expect(again.drafts.field(targets[3]!).draft()).toMatchObject({ agent, proposalId: "p1", state: "returned" });
		// Another place is another comment.
		expect(again.drafts.field({ kind: "new", anchor }).text).toBe("");
	});

	it("never show under another account, another server, or in another document", async () => {
		const first = await openOnBrowser(ALICE, "doc");
		first.drafts.field(reply()).write("Only for Alice");
		await first.holder.flush();
		await first.holder.close();
		first.page.end();

		for (const scope of ["https://pika.test/u/bob/api/v1/", "https://other.test/u/alice/api/v1/", "https://pika.test/u/alice/"]) {
			const other = await openOnBrowser(scope, "doc");
			expect(textsOf(other.drafts)).toEqual([]);
			await other.holder.close();
		}
		const otherDoc = await openOnBrowser(ALICE, "doc2");
		expect(textsOf(otherDoc.drafts)).toEqual([]);
		await otherDoc.holder.close();

		const alice = await openOnBrowser(ALICE, "doc");
		expect(textsOf(alice.drafts)).toEqual(["Only for Alice"]);
	});

	it("are gone when the owner empties the field, or leaves what was prefilled", async () => {
		const first = await openOnBrowser();
		const field = first.drafts.field(reply());
		field.write("something");
		field.write("  ");
		const ask = first.drafts.field({
			kind: "ask",
			proposalId: "p",
			agent: { sessionId: "s", name: "A" },
			anchor,
			prefilled: "Please update",
		});
		expect(ask.text).toBe("Please update");
		ask.write("Please update it");
		ask.write("Please update");
		await first.holder.flush();
		expect(textsOf(first.drafts)).toEqual([]);
		await first.holder.close();

		const again = await openOnBrowser();
		expect(textsOf(again.drafts)).toEqual([]);
	});

	it("change the shape only when a draft comes or goes, not with each letter", async () => {
		const { drafts } = await openOnBrowser();
		const shaped = vi.fn();
		drafts.shape.subscribe(shaped);
		const field = drafts.field(reply());
		field.write("a");
		field.write("ab");
		field.write("abc");
		expect(shaped).toHaveBeenCalledTimes(1);
		expect(textsOf(drafts)).toEqual(["abc"]);
		// A card takes its draft from shape, and still begins with the present text.
		expect(drafts.shape.get()[0]!.text).toBe("a");
		expect(drafts.field(reply(), drafts.shape.get()[0]).text).toBe("abc");
	});
});

describe("posting a draft atomically (Rule 1)", () => {
	it("moves a fresh open draft into a pending command under the same id in one write", async () => {
		const { holder, drafts } = await openOnBrowser();
		const field = drafts.field(reply());
		field.write("Post me");
		const originalId = field.draft()!.id;
		const seen: { id: string; replaces?: string }[] = [];
		const posted = field.commit("Post me", (draft, write) => {
			seen.push(write);
			void holder
				.write({
					put: [{ id: write.id, kind: "command", state: "pending", words: draft.text, data: { command: { type: "thread.reply" } } }],
					...(write.replaces && { remove: [{ id: write.replaces, into: write.id }] }),
				})
				.catch(() => {});
		});
		expect(posted?.text).toBe("Post me");
		expect(seen).toEqual([{ id: originalId }]);
		expect(textsOf(drafts)).toEqual([]);
		expect(holder.get(originalId)).toMatchObject({ id: originalId, kind: "command", state: "pending", words: "Post me" });
		await holder.flush();
	});

	it("replaces a reloaded returned draft with a new pending id (`replaces: oldId`) in one atomic write", async () => {
		const first = await openOnBrowser();
		const f1 = first.drafts.field(reply());
		f1.write("From earlier");
		const oldId = f1.draft()!.id;
		const messageId = f1.draft()!.messageId;
		await first.holder.flush();
		await first.holder.close();
		first.page.end();

		const second = await openOnBrowser();
		const f2 = second.drafts.field(reply());
		expect(f2.draft()).toMatchObject({ id: oldId, state: "returned", messageId });
		const seen: { id: string; replaces?: string }[] = [];
		f2.commit("From earlier", (draft, write) => {
			seen.push(write);
			void second.holder
				.write({
					put: [{ id: write.id, kind: "command", state: "pending", words: draft.text, data: {} }],
					...(write.replaces && { remove: [{ id: write.replaces, into: write.id }] }),
				})
				.catch(() => {});
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]!.replaces).toBe(oldId);
		expect(seen[0]!.id).not.toBe(oldId);
		expect(second.holder.get(oldId)).toBeUndefined();
		expect(second.holder.get(seen[0]!.id)).toMatchObject({ kind: "command", state: "pending", words: "From earlier" });
		await second.holder.flush();
		expect(textsOf(second.drafts)).toEqual([]);
	});

	it("keeps the draft open as it was when the session throws on commit", async () => {
		const { drafts } = await openOnBrowser();
		const field = drafts.field(reply());
		field.write("Post me");
		expect(() =>
			field.commit("Post me", () => {
				throw new Error("closed");
			}),
		).toThrow("closed");
		expect(textsOf(drafts)).toEqual(["Post me"]);
		expect(field.draft()?.text).toBe("Post me");
	});

	it("takes the next reply with a fresh id after posting the first", async () => {
		const { holder, drafts } = await openOnBrowser();
		const field = drafts.field(reply());
		field.write("First");
		const firstMessageId = field.draft()!.messageId;
		field.commit("First", (draft, write) => {
			void holder.write({ put: [{ id: write.id, kind: "command", state: "pending", words: draft.text, data: {} }] }).catch(() => {});
		});
		field.write("Second");
		expect(field.draft()!.text).toBe("Second");
		expect(field.draft()!.messageId).not.toBe(firstMessageId);
		await holder.flush();
	});
});

describe("two windows on one document (Rule 2)", () => {
	it("shows a draft in the second window once the first window closes, and does not bring it back after posting", async () => {
		const winA = await openOnBrowser();
		const winB = await openOnBrowser();
		const inA = winA.drafts.field(reply());
		inA.write("Written in A");
		await winA.holder.flush();
		// While A holds its lock, B does not steal A's live open draft.
		expect(textsOf(winB.drafts)).toEqual([]);
		await winA.holder.close();
		winA.page.end();
		await browser.until(() => expect(textsOf(winB.drafts)).toEqual(["Written in A"]));
		const inB = winB.drafts.field(reply());
		expect(inB.adopt()).toBe("Written in A");
		inB.write("Written in A, and in B");
		await winB.holder.flush();
		await winB.holder.close();
		winB.page.end();

		const winC = await openOnBrowser();
		await browser.until(() => expect(textsOf(winC.drafts)).toEqual(["Written in A, and in B"]));
	});
});

describe("a storage that does not take the text", () => {
	function failingDevice(): { device: Device; setFull(full: boolean): void } {
		const mem = createMemoryDevice();
		let full = true;
		const device: Device = {
			...mem,
			casWrite: (address, holderId, ops, opts) =>
				full ? Promise.reject(new DOMException("full", "QuotaExceededError")) : mem.casWrite(address, holderId, ops, opts),
			saveCopy: () => false,
		};
		return { device, setFull: (next) => (full = next) };
	}

	it("does not stop writing, marks atRisk/unkept, asks beforeunload, and stores once room returns", async () => {
		const { device, setFull } = failingDevice();
		const outbox = new Outbox(device, { openThrottleMs: 0, retryMs: 20 });
		openOutboxes.push(outbox);
		const holder = outbox.open(docAddress("doc"));
		openHolders.push(holder);
		await holder.ready;
		const drafts = createDraftBook(holder);
		const field = drafts.field(reply());

		field.write("No room");
		await vi.waitFor(() => expect(holder.atRisk.get()).toBe(true));
		expect(field.text).toBe("No room");
		expect(field.unkept()).toBe(true);
		expect(drafts.shape.get()).toMatchObject([{ text: "No room", unkept: true }]);

		setFull(false);
		field.write("Room again");
		await holder.flush();
		expect(holder.atRisk.get()).toBe(false);
		expect(field.unkept()).toBe(false);
		expect(drafts.shape.get()[0]!.unkept).toBeUndefined();
		await holder.close();

		const check = createMemoryLocalStore(device);
		const listed = await check.outbox.list();
		expect(listed.flatMap((l) => l.entries.map((e) => e.words))).toEqual(["Room again"]);
	});

	it("leaves an entry with an unknown version untouched", async () => {
		const dbName = `pika-outbox:${ALICE}`;
		browser.injectRaw(dbName, "entries", {
			v: 2,
			address: docAddress("doc"),
			id: "drf_future",
			kind: "draft",
			state: "returned",
			words: "Future",
		});
		const { drafts } = await openOnBrowser();
		expect(textsOf(drafts)).toEqual([]);
		expect(browser.rawEntries(dbName).some((r) => (r as { id?: string }).id === "drf_future")).toBe(true);
	});
});
