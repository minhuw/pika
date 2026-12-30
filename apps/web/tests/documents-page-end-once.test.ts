/** What a page stores in its last moment comes back once: the store of documents, the drafts of comments and the lost texts all keep some of it. */
import { addSlide, contentOf, deleteSlides, elsOf, findSlide, insertElement, slidesModule } from "@pika/docs-slides";
import { createTextAnchor, sourceOf, textModule } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { createIndexedDbLocalStore } from "@pika/documents/browser";
import { createMemoryDocuments } from "@pika/documents/memory";
import { FakeBrowser } from "@pika/outbox/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import type * as Y from "yjs";
import { postDraft } from "../src/documents/DraftNote";
import { draftsOfSession } from "../src/documents/drafts";

const ALICE = "https://pika.test/u/alice/api/v1/";
let browser: FakeBrowser;
const sessions: DocumentSession[] = [];
beforeEach(() => {
	browser = new FakeBrowser();
});
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
	browser.dispose();
});
const until = (check: () => void) => browser.until(check, 5_000);
const live = (session: DocumentSession) => until(() => expect(session.connection.get().state).toBe("live"));

async function device(backend: ReturnType<typeof createMemoryDocuments>) {
	const page = browser.page();
	const client = backend.addClient({ local: createIndexedDbLocalStore(ALICE) });
	const session = client.client.open("doc");
	sessions.push(session);
	await live(session);
	await browser.settle();
	return { page, client, session, drafts: draftsOfSession(session) };
}
/** The page is gone while the disk has nothing of what it did last. */
const end = (page: { end(): void }) => {
	page.end();
	browser.quicken();
};

it("a comment that was posted from a draft, with the words typed before it", async () => {
	const backend = createMemoryDocuments({
		modules: [textModule],
		seed: [{ id: "doc", type: "text", title: "T", source: "First line.\n" }],
	});
	const first = await device(backend);
	const anchor = createTextAnchor(first.session.doc, 0, 5);
	first.client.setOnline(false);
	browser.isSlow = true;
	first.session.doc.transact(() => sourceOf(first.session.doc).insert(0, "Typed. "), first.session.localOrigin);
	const field = first.drafts.field({ kind: "new", anchor });
	field.write("My comment");
	field.commit("My comment", (draft, write) => postDraft(first.session, draft, write));
	end(first.page);

	for (let visit = 0; visit < 2; visit++) {
		const { session, drafts } = await device(backend);
		await session.flush();
		expect(session.threads.get().map(({ messages }) => messages.map(({ text }) => text))).toEqual([["My comment"]]);
		expect(drafts.all.get()).toEqual([]);
		expect(sourceOf(session.doc).toString()).toBe("Typed. First line.\n");
		session.close();
		await browser.settle();
	}
	expect(backend.authority("doc").threads()).toHaveLength(1);
	expect(browser.local.size).toBe(0);
});

it("words written in the last moment into a slide that somebody else had deleted", async () => {
	const backend = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "doc", type: "slides", title: "T" }] });
	const other = backend.client.open("doc");
	sessions.push(other);
	await live(other);
	let id = "";
	const edit = (session: DocumentSession, run: (doc: Y.Doc) => void) => session.doc.transact(() => run(session.doc), session.localOrigin);
	edit(other, (doc) => {
		id = addSlide(contentOf(doc), { layout: "blank" });
		insertElement(contentOf(doc), id, { type: "text", text: [{ runs: [{ text: "There", attrs: {} }], attrs: {} }] });
	});
	await other.flush();
	const first = await device(backend);
	const text = [...elsOf(findSlide(contentOf(first.session.doc), id)).values()][0]!.get("text") as Y.Text;
	edit(other, (doc) => deleteSlides(contentOf(doc), [id]));
	await other.flush();
	await until(() => expect(text._item?.deleted).toBe(true));
	browser.isSlow = true;
	// As the end of the page ends a composition.
	first.page.window.addEventListener("pagehide", () => edit(first.session, () => text.insert(text.length, "nihao")));
	end(first.page);

	for (let visit = 0; visit < 2; visit++) {
		const { session } = await device(backend);
		await session.flush();
		expect(session.lostTexts!.get().map(({ text }) => text)).toEqual(["nihao"]);
		expect(contentOf(session.doc).get("slides").has(id)).toBe(false);
	}
});
