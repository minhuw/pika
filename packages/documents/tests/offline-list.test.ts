/** What this device has of documents: listed without the server, and sent without a view. */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "../src/browser.ts";
import { CLOSE_DELETED, DocumentError, type DocumentSession, newId } from "../src/index.ts";
import { createDocumentsClient } from "../src/documents-client.ts";
import type { DocumentsRemote } from "../src/remote.ts";
import type { DocumentSummary } from "../src/types.ts";
import { createMemoryDocuments, type MemoryClient, type MemoryDocuments } from "../src/memory.ts";
import { createTestModule, testAnchor } from "../src/testing.ts";
import { connectTo, FakeTable } from "./fake-table-server.ts";

const open: DocumentSession[] = [];
afterEach(() => {
	for (const session of open.splice(0)) session.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
const entriesOf = async (local: LocalStore, id = "doc_a") => (await local.outbox.list()).find((l) => l.address === docAddress(id))?.entries ?? [];
const until = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBeTruthy(), { timeout: 3_000, interval: 5 });
const settle = () => new Promise((r) => setTimeout(r, 40));

const setup = (...ids: string[]) =>
	createMemoryDocuments({ modules: [createTestModule()], seed: ids.map((id) => ({ id, type: "text", title: id, source: "text" })) });
function show({ client }: MemoryClient, id: string): DocumentSession {
	const session = client.open(id);
	open.push(session);
	return session;
}
async function live(from: MemoryClient, id: string): Promise<DocumentSession> {
	const session = show(from, id);
	await until(() => session.connection.get().state === "live");
	return session;
}
const type = (s: DocumentSession, text: string) => s.doc.transact(() => s.doc.getText("body").insert(s.doc.getText("body").length, text), s.localOrigin);
const textOf = (docs: MemoryDocuments, id: string) => docs.authority(id).doc.getText("body").toString();
const only = async (from: MemoryClient, id: string) => (await from.client.listLocal()).find((d) => d.id === id);
/** Edits that wait on the device, as an earlier visit without a connection left them. */
async function leaveEdits(docs: MemoryDocuments, local: LocalStore, ids: string[], also?: (s: DocumentSession) => void): Promise<void> {
	for (const id of ids) {
		// Its own client never sends in the background: only what the test starts afterwards does.
		const visit = docs.addClient({ local: { ...local, list: async () => [] } });
		const session = await live(visit, id);
		visit.setOnline(false);
		type(session, " offline");
		also?.(session);
		await settle();
		session.close();
	}
	await settle();
}

describe("the local list", () => {
	it("has a document that was created and renamed before any list answer, with the edit made right after opening", async () => {
		const docs = setup();
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		const { id } = await here.client.create({ type: "text", title: "Untitled", idempotencyKey: "k" });
		const session = await live(here, id);
		here.setOnline(false);
		type(session, "first words");
		await settle();
		expect(await here.client.listLocal()).toEqual([{ id, summary: expect.objectContaining({ title: "Untitled" }), waiting: 1 }]);
		here.setOnline(true);
		await session.flush();
		await here.client.rename(id, "Paper");
		here.setOnline(false);
		expect(await only(here, id)).toMatchObject({ summary: { title: "Paper" }, waiting: 0 });
		type(session, "!");
		session.close();
		// After a reload, and still without a connection.
		const again = docs.addClient({ local });
		again.setOnline(false);
		expect(await only(again, id)).toMatchObject({ summary: { title: "Paper" }, waiting: 1 });
		const reopened = show(again, id);
		await until(() => reopened.doc.getText("body").toString() === "first words!");
		expect(reopened.summary.get()?.title).toBe("Paper");
	});

	it("shows a rename of a closed document, and leaves its content alone", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		(await live(here, "doc_a")).close();
		const before = (await local.loadSnapshot("doc_a")).state;
		await here.client.rename("doc_a", "New");
		expect(await only(here, "doc_a")).toMatchObject({ summary: { title: "New" } });
		expect((await local.loadSnapshot("doc_a")).state).toEqual(before);
		docs.authority("doc_a").execute({ type: "rename", title: "Unseen" });
		await here.client.rename("doc_a", "Newer");
		expect((await here.client.listLocal()).map((d) => d.summary?.title)).toEqual(["Newer"]);
	});

	it("does not list a document that was only renamed or that was opened in vain", async () => {
		const docs = setup("doc_a");
		await docs.client.rename("doc_a", "New");
		docs.setOnline(false);
		show(docs, "doc_a");
		await settle();
		expect(await docs.client.listLocal()).toEqual([]);
	});

	it("keeps the new title when a snapshot and an older summary come after the rename", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		const session = await live(here, "doc_a");
		// The answer to the rename overtakes everything on the live connection.
		here.pause();
		docs.agent({ sessionId: "s", name: "Ada" }).edit("doc_a", [{ op: "append", content: " more" }]);
		await settle();
		await here.client.rename("doc_a", "New");
		const titles: (string | undefined)[] = [];
		session.summary.subscribe(() => titles.push(session.summary.get()?.title));
		const save = vi.spyOn(local, "saveSnapshot");
		here.resume();
		await until(() => session.doc.getText("body").toString() === "text more");
		session.close();
		await settle();
		expect(save).toHaveBeenCalled();
		expect(new Set([...titles, ...save.mock.calls.map(([, snapshot]) => snapshot.summary.title)])).toEqual(new Set(["New"]));
		expect(await only(here, "doc_a")).toMatchObject({ summary: { title: "New" } });
	});

	it("learns a rename made elsewhere while the document is open", async () => {
		const docs = setup("doc_a");
		const here = docs.addClient();
		const session = await live(here, "doc_a");
		await docs.client.rename("doc_a", "Elsewhere");
		await until(() => session.summary.get()?.title === "Elsewhere");
		session.close();
		await settle();
		expect(await only(here, "doc_a")).toMatchObject({ summary: { title: "Elsewhere" } });
	});

	it("lists edits an older build left without a snapshot", async () => {
		const local = createMemoryLocalStore();
		const h = local.outbox.open(docAddress("doc_old"));
		await h.ready;
		await h.put(entryForItem("k", { command: { type: "thread.resolve", threadId: "thr_1" } }));
		await h.close();
		expect(await local.list()).toEqual([{ id: "doc_old", waiting: 1, edits: 1 }]);
		await local.saveSummary("doc_old", { id: "doc_old", type: "text", title: "T", createdAt: 1, updatedAt: 1, openThreads: 0 });
		expect(await local.list()).toEqual([{ id: "doc_old", waiting: 1, edits: 1 }]);
	});

	it("opens a copy an older build saved without the number of open proposals, and has it once the server answers", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const { openProposals, ...summary } = docs.authority("doc_a").summary();
		expect(openProposals).toBe(0);
		await local.saveSnapshot("doc_a", { state: docs.authority("doc_a").encodeState(), summary, threads: [] });
		expect((await local.list())[0]?.summary).toEqual(summary);
		const here = docs.addClient({ local });
		here.setOnline(false);
		const session = show(here, "doc_a");
		await until(() => session.summary.get());
		expect(session.summary.get()).toEqual(summary);
		here.setOnline(true);
		await until(() => session.summary.get()?.openProposals === 0);
	});
});

describe("sending without a view", () => {
	it("sends edits and comments of every document at the start, and keeps them in the local copy", async () => {
		const docs = setup("doc_a", "doc_b");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a", "doc_b"], (s) => void s.createThread(testAnchor(s.doc, "offline"), "a comment"));
		expect([textOf(docs, "doc_a"), textOf(docs, "doc_b")]).toEqual(["text", "text"]);
		const watcher = await live(docs, "doc_a");
		const seen: number[] = [];
		watcher.presence.subscribe(() => seen.push(watcher.presence.get().length));
		const next = docs.addClient({ local });
		await until(async () => (await next.client.listLocal()).every((d) => d.waiting === 0));
		for (const id of ["doc_a", "doc_b"]) {
			expect(textOf(docs, id)).toBe("text offline");
			expect(docs.authority(id).threads()).toHaveLength(1);
		}
		expect(seen.every((n) => n === 0)).toBe(true);
		next.setOnline(false);
		const offline = show(next, "doc_b");
		await until(() => offline.doc.getText("body").toString() === "text offline");
		expect(offline.threads.get()).toHaveLength(1);
	});

	it("tries again until the server can be reached, and at once when the browser is online again", async () => {
		const page = new EventTarget();
		vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
		vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
		const docs = setup("doc_a");
		const here = docs.addClient();
		const session = await live(here, "doc_a");
		here.setOnline(false);
		type(session, " later");
		session.close();
		await settle();
		expect(await only(here, "doc_a")).toMatchObject({ waiting: 1 });
		here.setOnline(true);
		page.dispatchEvent(new Event("online"));
		await until(() => textOf(docs, "doc_a") === "text later");
		await until(async () => (await only(here, "doc_a"))?.waiting === 0);
	});

	it("lets open() win: it has every edit, and nothing is lost or doubled", async () => {
		for (let steps = 0; steps < 12; steps++) {
			const docs = setup("doc_a");
			const local = createMemoryLocalStore();
			await leaveEdits(docs, local, ["doc_a"], (s) => void s.createThread(testAnchor(s.doc, "offline"), "once"));
			const next = docs.addClient({ local });
			for (let i = 0; i < steps * 3; i++) await Promise.resolve();
			const session = show(next, "doc_a");
			await until(() => session.connection.get().state === "live");
			await session.flush();
			expect(session.doc.getText("body").toString()).toBe("text offline");
			type(session, " and on");
			await session.flush();
			expect(textOf(docs, "doc_a")).toBe("text offline and on");
			expect(docs.authority("doc_a").threads().map((t) => t.messages.length)).toEqual([1]);
			await settle();
			expect(await only(next, "doc_a")).toMatchObject({ waiting: 0 });
			session.close();
		}
	});

	it("goes on with the others when one document is refused, and does not ask about it again", async () => {
		const docs = setup("doc_a", "doc_b");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a", "doc_b"]);
		const refuse = vi.spyOn(docs.authority("doc_a"), "applyOwnerUpdate").mockImplementation(() => {
			throw new DocumentError("too_large", "Too large");
		});
		const next = docs.addClient({ local });
		await until(() => textOf(docs, "doc_b") === "text offline");
		await settle();
		expect(refuse).toHaveBeenCalledTimes(1);
		expect(await only(next, "doc_a")).toMatchObject({ waiting: 1 });
		refuse.mockRestore();
		docs.addClient({ local });
		await until(() => textOf(docs, "doc_a") === "text offline");
	});

	it("stops when the owner is signed out", async () => {
		const docs = setup("doc_a", "doc_b");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a", "doc_b"]);
		const [a, b] = ["doc_a", "doc_b"].map((id) =>
			vi.spyOn(docs.authority(id), "applyOwnerUpdate").mockImplementation(() => {
				throw new DocumentError("unauthorized", "Signed out");
			}),
		);
		const next = docs.addClient({ local });
		await until(() => a!.mock.calls.length + b!.mock.calls.length > 0);
		await settle();
		expect(a!.mock.calls.length + b!.mock.calls.length).toBe(1);
		expect((await next.client.listLocal()).map((d) => d.waiting)).toEqual([1, 1]);
	});

	it("sends once more what two tabs both have, without another effect", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a"], (s) => {
			const kept = s.createThread(testAnchor(s.doc, "offline"), "one");
			s.reply(kept.id, "two");
			s.resolve(kept.id);
			s.reopen(kept.id);
			s.editMessage(kept.id, kept.messages[0]!.id, "ONE");
			s.deleteThread(s.createThread(testAnchor(s.doc, "text"), "gone").id);
		});
		const tabs = [docs.addClient({ local }), docs.addClient({ local })];
		await until(async () => (await only(tabs[0]!, "doc_a"))?.waiting === 0);
		await settle();
		expect(textOf(docs, "doc_a")).toBe("text offline");
		expect(docs.authority("doc_a").threads().map((t) => [t.status, t.messages.map((m) => m.text)])).toEqual([["open", ["ONE", "two"]]]);
	});

	it("leaves out what another tab sent while it was offline", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a"], (s) => void s.createThread(testAnchor(s.doc, "offline"), "one"));
		const execute = vi.spyOn(docs.authority("doc_a"), "execute");
		const slow = docs.addClient({ local });
		slow.setOnline(false);
		await settle();
		const quick = docs.addClient({ local });
		await until(async () => (await only(quick, "doc_a"))?.waiting === 0);
		const sent = execute.mock.calls.length;
		slow.setOnline(true);
		await settle();
		expect(sent).toBe(1);
		expect(execute).toHaveBeenCalledTimes(1);
	});
});

describe("a reload without the server", () => {
	const ada = { sessionId: "s", name: "Ada" };
	const body = (s: DocumentSession) => s.doc.getText("body").toString();
	/** What the device shows after a reload at this moment (previous tab ended). Changes nothing on `local`. */
	async function reload(docs: MemoryDocuments, local: LocalStore, wait: () => Promise<unknown> = settle) {
		const clone = createMemoryLocalStore();
		const snap = await local.loadSnapshot("doc_a");
		if (snap.state && snap.summary && snap.threads) {
			await clone.saveSnapshot("doc_a", { state: snap.state, summary: snap.summary, threads: snap.threads });
		}
		const existing = await entriesOf(local);
		if (existing.length > 0) {
			const h = clone.outbox.open(docAddress("doc_a"));
			await h.ready;
			for (const e of existing) {
				const base = {
					id: e.id,
					kind: e.kind,
					...(e.key !== undefined && { key: e.key }),
					words: e.words,
					data: e.data,
					seq: e.seq,
					at: e.at,
					...(e.reason !== undefined && { reason: e.reason }),
					...(e.prior !== undefined && { prior: e.prior }),
					...(e.theirs && { theirs: true as const }),
				};
				if (e.state === "confirmed" && !e.theirs) {
					await h.put({ ...base, state: "pending" });
					await h.confirm([e.id]);
				} else {
					await h.put({ ...base, state: e.state });
				}
			}
			await h.close();
		}
		const next = docs.addClient({ local: { ...clone, list: async () => [] } });
		next.setOnline(false);
		const session = next.client.open("doc_a");
		await wait();
		const { unsavedUpdates } = session.connection.get();
		const seen = { text: body(session), threads: session.threads.get().map((t) => t.messages.map((m) => m.text)), unsavedUpdates };
		session.close();
		return seen;
	}
	async function begin() {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		const session = await live(here, "doc_a");
		await settle();
		return { docs, local, here, session };
	}

	it("shows a confirmed edit and the one after it, and counts only what waits", async () => {
		const { docs, local, here, session } = await begin();
		const save = vi.spyOn(local, "saveSnapshot");
		type(session, " one");
		expect((await reload(docs, local)).text).toBe("text one");
		await session.flush();
		expect(await reload(docs, local)).toMatchObject({ text: "text one", unsavedUpdates: 0 });
		expect(await only(here, "doc_a")).toMatchObject({ waiting: 0 });
		// The server does not answer any more.
		here.pause();
		type(session, " two");
		expect(await reload(docs, local)).toMatchObject({ text: "text one two", unsavedUpdates: 1 });
		expect(await only(here, "doc_a")).toMatchObject({ waiting: 1 });
		expect(save).not.toHaveBeenCalled();
		here.setOnline(false);
		await settle();
		type(session, " three");
		expect(await reload(docs, local)).toMatchObject({ text: "text one two three", unsavedUpdates: 2 });
	});

	it("shows an agent's text when an own edit follows it, or when the connection was lost", async () => {
		const { docs, local, here, session } = await begin();
		const [save, add] = [vi.spyOn(local, "saveSnapshot"), vi.spyOn(session.holder!.get(), "write")];
		docs.agent(ada).edit("doc_a", [{ op: "append", content: " agent" }]);
		await until(() => body(session) === "text agent");
		// Nothing is written for it alone.
		expect([save.mock.calls.length, add.mock.calls.length]).toEqual([0, 0]);
		type(session, " me");
		type(session, " again");
		// Close first tab so reloaded tab claims its offline edits (Rule 2: one holder).
		session.close();
		expect(await reload(docs, local)).toMatchObject({ text: "text agent me again" });
		// Stored once, marked as theirs alongside the first own edit.
		const puts = add.mock.calls.filter(([batch]) => (batch.put?.length ?? 0) > 0 && !batch.put?.every((e) => e.state === "confirmed"));
		expect(puts.map(([batch]) => batch.put!.some((e) => e.theirs))).toEqual([true, false]);
		const again = await live(here, "doc_a");
		await again.flush();
		docs.agent(ada).edit("doc_a", [{ op: "append", content: " more" }]);
		await until(() => body(again).endsWith("more"));
		here.setOnline(false);
		await settle();
		again.close();
		expect(save).toHaveBeenCalled();
		expect(await reload(docs, local)).toMatchObject({ text: "text agent me again more", unsavedUpdates: 0 });
		expect(await entriesOf(local)).toEqual([]);
	});

	it("stores a snapshot instead of a large text of others", async () => {
		const { docs, local, here, session } = await begin();
		const [save, add] = [vi.spyOn(local, "saveSnapshot"), vi.spyOn(session.holder!.get(), "write")];
		const large = "x".repeat(100_000);
		for (let i = 0; i < 20; i++) docs.agent(ada).edit("doc_a", [{ op: "append", content: large.slice(0, 5_000) }]);
		await until(() => body(session) === `text${large}`);
		here.pause();
		for (const letter of "typing") type(session, letter);
		expect(save).toHaveBeenCalledTimes(1);
		expect(add.mock.calls.every(([batch]) => !batch.put?.some((e) => e.theirs))).toBe(true);
		session.close();
		expect((await reload(docs, local)).text).toBe(`text${large}typing`);
	});

	it("shows confirmed comments, and not a refused one", async () => {
		const { docs, local, here, session } = await begin();
		const thread = session.createThread(testAnchor(session.doc, "text"), "one");
		await session.flush();
		session.reply(thread.id, "two");
		await session.flush();
		expect(await reload(docs, local)).toMatchObject({ threads: [["one", "two"]], unsavedUpdates: 0 });
		here.pause();
		session.reply(thread.id, "three");
		expect(await reload(docs, local)).toMatchObject({ threads: [["one", "two", "three"]], unsavedUpdates: 1 });
		here.resume();
		await session.flush();
		vi.spyOn(docs.authority("doc_a"), "execute").mockImplementation(() => {
			throw new DocumentError("too_large", "Too large");
		});
		session.reply(thread.id, "refused");
		await session.flush();
		expect((await reload(docs, local)).threads).toEqual([["one", "two", "three"]]);
	});

	it("keeps an edit that was confirmed after a snapshot was made, until the next one", async () => {
		vi.useFakeTimers();
		const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		const session = show(here, "doc_a");
		await wait(10);
		const keys = async () => (await entriesOf(local)).map((entry) => entry.state === "confirmed");
		here.pause();
		type(session, " one");
		await wait(2_100);
		expect(await keys()).toEqual([false]);
		here.resume();
		await wait();
		expect(session.connection.get().unsavedUpdates).toBe(0);
		expect(await keys()).toEqual([true]);
		await wait(2_100);
		expect(await keys()).toEqual([]);
		// A snapshot that fails leaves everything, and the next one takes it.
		type(session, " two");
		await wait();
		vi.spyOn(local, "saveSnapshot").mockRejectedValueOnce(new Error("full"));
		await wait(2_100);
		expect(await keys()).toEqual([true]);
		expect((await reload(docs, local, wait)).text).toBe("text one two");
		docs.agent(ada).edit("doc_a", [{ op: "append", content: " agent" }]);
		await wait(2_100);
		expect(await keys()).toEqual([]);
		expect((await reload(docs, local, wait)).text).toBe("text one two agent");
		// Closed at once after the confirmation.
		type(session, " end");
		await wait();
		session.close();
		await wait();
		expect(await keys()).toEqual([]);
		expect((await reload(docs, local, wait)).text).toBe("text one two agent end");
	});

	it("does not send a confirmed edit again, and an older build that does so changes nothing", async () => {
		const { docs, local, here, session } = await begin();
		type(session, " one");
		session.createThread(testAnchor(session.doc, "text"), "once");
		await session.flush();
		const snap = await local.loadSnapshot("doc_a");
		const entries = await entriesOf(local);
		expect(entries.every((entry) => entry.state === "confirmed")).toBe(true);
		session.close();
		here.pause();
		const [apply, execute] = [vi.spyOn(docs.authority("doc_a"), "applyOwnerUpdate"), vi.spyOn(docs.authority("doc_a"), "execute")];
		const next = docs.addClient({ local });
		await settle();
		// The sender in the background has nothing to do for it.
		expect((await next.client.listLocal())[0]).toMatchObject({ waiting: 0 });
		const second = await live(next, "doc_a");
		await settle();
		expect([apply.mock.calls.length, execute.mock.calls.length, body(second)]).toEqual([0, 0, "text one"]);
		expect(await entriesOf(local)).toEqual([]);

		const old = createMemoryLocalStore();
		await old.saveSnapshot("doc_a", { state: snap.state!, summary: snap.summary!, threads: snap.threads! }, []);
		const hOld = old.outbox.open(docAddress("doc_a"));
		await hOld.ready;
		for (const entry of entries) await hOld.put(entryForItem(entry.id, entry.data as UnsavedItem));
		await hOld.close();
		const older = await live(docs.addClient({ local: old }), "doc_a");
		await older.flush();
		expect(apply.mock.calls.length + execute.mock.calls.length).toBeGreaterThan(0);
		expect(textOf(docs, "doc_a")).toBe("text one");
		expect(docs.authority("doc_a").threads().map((t) => t.messages.length)).toEqual([1]);
	});

	it("does not keep a deleted document for confirmed edits", async () => {
		const { docs, local, session } = await begin();
		type(session, " one");
		await session.flush();
		await docs.client.delete("doc_a");
		await until(() => session.connection.get().state === "rejected");
		await settle();
		expect(await local.list()).toEqual([]);
		expect(await entriesOf(local)).toEqual([]);
	});

	it("shows what two tabs wrote (each living tab keeps its own edits and counts others until closed)", async () => {
		const { docs, local, here, session } = await begin();
		const other = await live(docs.addClient({ local }), "doc_a");
		type(session, " one");
		await until(() => body(other) === "text one");
		type(other, " two");
		await until(() => body(session) === "text one two");
		await other.flush();
		here.setOnline(false);
		await settle();
		type(session, " three");
		await settle();
		// While `session` is still open, another tab sees the shared snapshot and counts `session`'s edit as waiting in another window.
		const peeking = docs.addClient({ local: { ...local, list: async () => [] } });
		peeking.setOnline(false);
		const third = show(peeking, "doc_a");
		await until(() => third.holder!.get().otherCount.get() === 1);
		expect(body(third)).toBe("text one two");
		third.close();
		session.close();
		other.close();
		await settle();
		expect((await reload(docs, local)).text).toBe("text one two three");
	});

	it("shows the text that was on the screen, at any moment", async ({ onTestFailed }) => {
		// A timeout names no assertion, so it would not say where it was. `RELOAD_SEED` starts at a seed.
		let place = "before the first seed";
		onTestFailed(() => console.error(`The reload test ended at ${place}`));
		vi.useFakeTimers();
		const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
		const first = Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.RELOAD_SEED ?? 1);
		for (let seed = first; seed < first + 60; seed++) {
			place = `seed ${seed}, opening`;
			let state = seed * 2_654_435_761 + 1;
			const below = (n: number) => {
				state = (Math.imul(state ^ (state >>> 15), 2_246_822_507) + 0x9e3779b9) | 0;
				return ((state ^ (state >>> 13)) >>> 0) % n;
			};
			const docs = setup("doc_a");
			const local = createMemoryLocalStore();
			/** Text of others alone is not written at once: it is there from the next own edit, snapshot, or loss of the connection on. */
			let screen = "text";
			let session: DocumentSession | undefined;
			/** The page of one visit. After its end it writes nothing more, whatever still arrives. */
			const visit = () => {
				let gone = false;
				const holders: { close(): Promise<void> }[] = [];
				const alive = <A extends unknown[]>(run: (...input: A) => Promise<void>) => async (...input: A) => (gone ? undefined : run(...input));
				const pageOutbox = new Proxy(local.outbox, {
					get(target, prop) {
						if (prop === "open") {
							return (...args: Parameters<typeof target.open>) => {
								const holder = target.open(...args);
								if (gone) void holder.close();
								else holders.push(holder);
								return new Proxy(holder, {
									get(hTarget, hProp) {
										if (hProp === "write") return alive((...input: Parameters<typeof hTarget.write>) => hTarget.write(...input));
										if (hProp === "put") return alive((...input: Parameters<typeof hTarget.put>) => hTarget.put(...input));
										if (hProp === "confirm") return alive((...input: Parameters<typeof hTarget.confirm>) => hTarget.confirm(...input));
										if (hProp === "letGo") return alive((...input: Parameters<typeof hTarget.letGo>) => hTarget.letGo(...input));
										const val = Reflect.get(hTarget, hProp, hTarget);
										return typeof val === "function" ? val.bind(hTarget) : val;
									},
								});
							};
						}
						const value = Reflect.get(target, prop, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const page: LocalStore = {
					...local,
					outbox: pageOutbox,
					saveSnapshot: alive((...input) => {
						if (session) screen = body(session);
						return local.saveSnapshot(...input);
					}),
				};
				return {
					client: docs.addClient({ local: page }),
					leave: () => {
						gone = true;
						for (const h of holders) void h.close();
					},
				};
			};
			let { client: here, leave } = visit();
			session = show(here, "doc_a");
			await wait(10);
			let online = true;
			for (let step = 0; step < 40; step++) {
				place = `seed ${seed}, step ${step}`;
				const s: DocumentSession = session;
				switch (below(10)) {
					case 0:
					case 1:
					case 2: {
						const text = s.doc.getText("body");
						const at = below(text.length + 1);
						if (below(4) === 0 && at < text.length) s.doc.transact(() => text.delete(at, 1), s.localOrigin);
						else s.doc.transact(() => text.insert(at, `${step} `), s.localOrigin);
						screen = body(s);
						break;
					}
					case 3:
					case 4:
						for (let i = below(8) === 0 ? 15 : 1; i > 0; i--) docs.agent(ada).edit("doc_a", [{ op: "append", content: i > 1 ? "y".repeat(5_000) : ` a${step}` }]);
						break;
					case 5:
						here.pause();
						break;
					case 6:
						here.resume();
						break;
					case 7:
						online = !online;
						here.setOnline(online);
						if (!online) {
							await wait();
							// On a paused line the session does not notice it yet.
							if (s.connection.get().state !== "live") screen = body(s);
						}
						break;
					case 8:
						await wait(below(2_500));
						break;
					default:
						if (below(3) > 0) break;
						// A real reload, or a visit that ends.
						if (below(2)) s.close();
						leave();
						session = undefined;
						({ client: here, leave } = visit());
						here.setOnline(online);
						session = show(here, "doc_a");
						await wait();
				}
				if (below(2)) await wait();
				// The device is read at once; the session here goes on meanwhile.
				const now = screen;
				expect((await reload(docs, local, wait)).text, `seed ${seed}, step ${step}`).toBe(now);
			}
			place = `seed ${seed}, after the last step`;
			here.resume();
			here.setOnline(true);
			await wait(20_000);
			expect(session.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
			expect(body(session)).toBe(textOf(docs, "doc_a"));
			expect((await reload(docs, local, wait)).text).toBe(body(session));
			expect((await entriesOf(local)).filter((entry) => entry.state !== "confirmed")).toEqual([]);
			for (const left of open.splice(0)) left.close();
		}
	}, 60_000);
});

describe("a document deleted on another device", () => {
	it("goes from this one when nothing waits, and only on a definite answer", async () => {
		const docs = setup("doc_a", "doc_b");
		const here = docs.addClient();
		for (const id of ["doc_a", "doc_b"]) (await live(here, id)).close();
		await docs.client.delete("doc_a");
		await here.client.list({ query: "doc_b" });
		await here.client.list({ limit: 0 });
		await settle();
		expect(await here.client.listLocal()).toHaveLength(2);
		docs.failNext("get");
		await here.client.list();
		await settle();
		expect(await here.client.listLocal()).toHaveLength(2);
		let told = 0;
		const stop = here.client.subscribeList(() => told++);
		await here.client.list();
		await until(async () => (await here.client.listLocal()).length === 1);
		await until(() => told > 0);
		stop();
		expect(await only(here, "doc_a")).toBeUndefined();
	});

	it("is kept and marked while edits wait, and nobody tries to send them any more", async () => {
		const docs = setup("doc_a", "doc_b");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a", "doc_b"]);
		await docs.client.delete("doc_a");
		const next = docs.addClient({ local });
		await until(async () => (await only(next, "doc_a"))?.deleted);
		await until(() => textOf(docs, "doc_b") === "text offline");
		expect(await only(next, "doc_a")).toMatchObject({ summary: { title: "doc_a" }, waiting: 1, deleted: true });
		const load = vi.spyOn(local, "loadSnapshot");
		const later = docs.addClient({ local });
		await later.client.list();
		await settle();
		expect(load).not.toHaveBeenCalled();
		const saved = await local.loadSnapshot("doc_a");
		const doc = new Y.Doc();
		Y.applyUpdate(doc, saved.state!);
		for (const entry of await entriesOf(local)) {
			const item = entry.data as UnsavedItem;
			if ("update" in item) Y.applyUpdate(doc, item.update);
		}
		expect(doc.getText("body").toString()).toBe("text offline");
	});

	it("is marked by the list as well, and by neither while it is open", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const here = docs.addClient({ local });
		const hGone = local.outbox.open(docAddress("doc_gone"));
		await hGone.ready;
		await hGone.put(entryForItem(newId("k"), { command: { type: "thread.resolve", threadId: "thr_1" } }));
		await hGone.close();
		await here.client.list();
		await until(async () => (await only(here, "doc_gone"))?.deleted);
		const session = await live(here, "doc_a");
		await docs.client.delete("doc_a");
		await until(() => session.connection.get().state === "rejected");
		expect(session.connection.get().error?.code).toBe("deleted");
		expect(session.doc.getText("body").toString()).toBe("text");
		await settle();
		expect(await only(here, "doc_a")).toBeUndefined();
	});

	it("keeps its waiting edits when it is opened and closed, until the owner discards them", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		await leaveEdits(docs, local, ["doc_a"]);
		await docs.client.delete("doc_a");
		const here = docs.addClient({ local });
		const session = show(here, "doc_a");
		let told = 0;
		const stop = here.client.subscribeList(() => told++);
		await until(() => session.connection.get().state === "rejected");
		expect(session.connection.get().error?.code).toBe("deleted");
		await until(() => told > 0);
		expect(session.doc.getText("body").toString()).toBe("text offline");
		session.close();
		await settle();

		// After a reload, without a connection.
		const again = docs.addClient({ local });
		again.setOnline(false);
		expect(await only(again, "doc_a")).toMatchObject({ summary: { title: "doc_a" }, waiting: 1, deleted: true });
		const reopened = show(again, "doc_a");
		await until(() => reopened.doc.getText("body").toString() === "text offline");
		reopened.close();

		told = 0;
		await here.client.discardLocal("doc_a");
		expect(told).toBe(1);
		stop();
		expect(await here.client.listLocal()).toEqual([]);
		expect(await entriesOf(local)).toEqual([]);
	});

	it("goes when it is open and nothing waits", async () => {
		const docs = setup("doc_a");
		const here = docs.addClient({ local: createMemoryLocalStore() });
		const session = await live(here, "doc_a");
		await docs.client.delete("doc_a");
		await until(() => session.connection.get().state === "rejected");
		session.close();
		await until(async () => (await here.client.listLocal()).length === 0);
	});

	it("is listed again, with its name, when text is written into the open page of a row after it was forgotten", async () => {
		const id = "doc_table";
		const local = createMemoryLocalStore();
		const server = new FakeTable(
			{ revision: 1, primaryColumnId: "col_name", columns: [{ id: "col_name", name: "Name", type: "text", options: {} }], views: [] },
			[{ id: "row_1", cells: { col_name: "One" } }],
		);
		const here = connectTo(server, { local });
		const session = here.client.open(id);
		open.push(session);
		await until(() => session.connection.get().state === "live");
		const page = session.table!.openRowText("row_1");
		await until(() => page.connection.get().state === "live");
		for (const connection of [...server.connections]) connection.close(CLOSE_DELETED, "Deleted");
		await until(() => session.connection.get().state === "rejected");
		await settle();
		expect(await here.client.listLocal()).toEqual([]);
		let told = 0;
		const stop = here.client.subscribeList(() => told++);
		for (const [i, letter] of ["a", "b"].entries()) {
			page.doc.transact(() => page.doc.getText("body").insert(i, letter), page.localOrigin);
			await settle();
			expect(told).toBe(i + 1);
			expect(await here.client.listLocal()).toEqual([{ id, summary: expect.objectContaining({ title: "Table", type: "table" }), waiting: i + 1, edits: 1, deleted: true }]);
		}
		stop();
	});

	it("by the owner here takes its waiting edits with it", async () => {
		const docs = setup("doc_a");
		const here = docs.addClient();
		(await live(here, "doc_a")).close();
		await here.client.delete("doc_a");
		await settle();
		expect(await here.client.listLocal()).toEqual([]);
	});
});

it("keeps the edits of a table for later when the server does not serve tables, and leaves the connection", async () => {
	const id = "doc_table";
	const local = createMemoryLocalStore();
	const h = local.outbox.open(docAddress(id));
	await h.ready;
	await h.put(entryForItem("k1", { table: { changeId: "chg_1", ops: [{ op: "cells.set", rows: [{ rowId: "row_1", cells: { col_name: "offline" } }] }] } }));
	await h.put(entryForItem("k2", { page: { rowId: "row_1", update: Y.encodeStateAsUpdate(new Y.Doc()) } }));
	await h.close();
	const old = new FakeTable({ revision: 1, primaryColumnId: "col_name", columns: [], views: [] }, []);
	old.features = undefined;
	const { client } = connectTo(old, { local });
	await settle();
	expect(await client.listLocal()).toEqual([expect.objectContaining({ id, waiting: 2 })]);
	expect([old.connections.size, old.of("table.edit").length]).toEqual([0, 0]);
});

describe("the server's list after a rename", () => {
	const row = (title: string, updatedAt: number): DocumentSummary => ({ id: "doc_a", type: "text", title, createdAt: 1, updatedAt, openThreads: 0 });
	const setUp = () => {
		const answers: ((items: DocumentSummary[]) => void)[] = [];
		const remote = {
			list: () => new Promise((resolve) => answers.push((items) => resolve({ items }))),
			rename: async (_id: string, title: string) => row(title, 20),
		} as unknown as DocumentsRemote;
		const client = createDocumentsClient({ remote, local: createMemoryLocalStore() });
		const titles = async (...items: DocumentSummary[]) => {
			const page = client.list();
			answers.shift()!(items);
			return (await page).items.map((item) => item.title);
		};
		return { client, answers, titles };
	};

	it("has the new title while the server's list still has the old one, and then what the server says", async () => {
		const { client, titles } = setUp();
		await client.rename("doc_a", "New");
		expect(await titles(row("Untitled", 10))).toEqual(["New"]);
		expect(await titles(row("Untitled", 10))).toEqual(["New"]);
		expect(await titles(row("New", 20))).toEqual(["New"]);
		expect(await titles(row("Elsewhere", 30))).toEqual(["Elsewhere"]);
	});

	it("has the new title in an answer that was asked for before the rename", async () => {
		const { client, answers } = setUp();
		const page = client.list();
		await client.rename("doc_a", "New");
		answers[0]!([row("Untitled", 10)]);
		expect((await page).items[0]!.title).toBe("New");
	});
});

describe("a document deleted elsewhere of which the caller keeps something", () => {
	const visited = async (docs: MemoryDocuments, local: LocalStore, id: string) => {
		const session = await live(docs.addClient({ local }), id);
		session.close();
		await settle();
	};

	it("stays with its content, marked, until it is no longer named", async () => {
		const docs = setup("doc_a", "doc_b");
		const local = createMemoryLocalStore();
		for (const id of ["doc_a", "doc_b"]) await visited(docs, local, id);
		const here = docs.addClient({ local });
		const mine = new Set(["doc_a"]);
		here.client.keepDeleted!(() => mine);
		for (const id of ["doc_a", "doc_b"]) await docs.client.delete(id);
		await here.client.list();
		await until(async () => (await only(here, "doc_a"))?.deleted);
		await until(async () => !(await only(here, "doc_b")));
		expect(await only(here, "doc_a")).toMatchObject({ summary: { title: "doc_a" }, waiting: 0, deleted: true });
		const session = show(here, "doc_a");
		await until(() => session.connection.get().state === "rejected");
		expect(session.doc.getText("body").toString()).toBe("text");
		session.close();
		await here.client.list();
		await settle();
		expect(await only(here, "doc_a")).toBeDefined();
		mine.clear();
		await here.client.list();
		await until(async () => !(await only(here, "doc_a")));
	});

	it("is found when the list of the server has more pages, or this device has nothing of it, and one that exists is left alone", async () => {
		const docs = setup("doc_a", "doc_b", "doc_c", "doc_d");
		const local = createMemoryLocalStore();
		await visited(docs, local, "doc_a");
		await visited(docs, local, "doc_c");
		const here = docs.addClient({ local });
		here.client.keepDeleted!(() => new Set(["doc_a", "doc_b", "doc_c"]));
		for (const id of ["doc_a", "doc_b"]) await docs.client.delete(id);
		await here.client.list({ limit: 1 });
		await until(async () => (await only(here, "doc_a"))?.deleted && (await only(here, "doc_b"))?.deleted);
		expect(await only(here, "doc_b")).toEqual({ id: "doc_b", waiting: 0, deleted: true });
		expect((await only(here, "doc_c"))?.deleted).toBeUndefined();
	});

	it("is not taken for deleted without an answer of the server", async () => {
		const docs = setup("doc_a", "doc_b");
		const here = docs.addClient();
		here.client.keepDeleted!(() => new Set(["doc_a"]));
		await docs.client.delete("doc_a");
		docs.failNext("get");
		await here.client.list();
		await settle();
		expect(await only(here, "doc_a")).toBeUndefined();
		await here.client.list();
		await until(async () => (await only(here, "doc_a"))?.deleted);
	});

	it("cross-tab discardLocal resets another open tab's Y.Doc clock so later typing integrates without resurrecting discarded edits (seed 1307/1341)", async () => {
		const docs = setup("doc_a");
		const local = createMemoryLocalStore();
		const tab1 = docs.addClient({ local });
		const tab2 = docs.addClient({ local });

		const s1 = await live(tab1, "doc_a");
		// Go offline on tab 1 and type an unconfirmed word in body.
		tab1.setOnline(false);
		s1.doc.transact(() => s1.doc.getText("body").insert(s1.doc.getText("body").length, " W0002"), s1.localOrigin);
		await settle();

		// Tab 2 chooses "Close and lose edits" on doc_a while tab 1 stays open.
		await tab2.client.discardLocal("doc_a");
		// Rotating awareness.clientID on wipe must remove the old clientID immediately so no ghost peer appears.
		expect(s1.awareness.getStates().size).toBe(1);
		expect(s1.presence.get()).toEqual([]);
		await settle();

		// Tab 1 (still open) types both in another Y.Text ("other") and right after the discarded word in "body".
		s1.doc.transact(() => s1.doc.getText("other").insert(0, "W0006"), s1.localOrigin);
		s1.doc.transact(() => s1.doc.getText("body").insert(s1.doc.getText("body").length, " W0007"), s1.localOrigin);
		await settle();

		// Reconnect tab 1 and wait for delivery.
		tab1.setOnline(true);
		await until(() => s1.connection.get().state === "live" && s1.connection.get().unsavedUpdates === 0);
		await settle();

		// Server must have W0006 and W0007 with no stuck pendingStructs, and must NOT have discarded W0002.
		const fresh = docs.addClient();
		const s3 = await live(fresh, "doc_a");
		expect(s3.doc.getText("other").toString()).toBe("W0006");
		expect(s3.doc.getText("body").toString()).toBe("text W0007");
		expect(s3.doc.getText("body").toString()).not.toContain("W0002");
		s3.close();
	});
});
