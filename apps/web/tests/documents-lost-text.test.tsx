/**
 * Fallen words (decision 6):
 * - Words written offline into a container deleted elsewhere arrive at the Worker and are kept in document History (and on the deleting agent's change card) with Copy.
 * - Words typed locally into a container this page already knows was deleted are dropped by Yjs before `update`, so the page keeps them on this device (`lostTexts`) until discarded.
 */
import { deleteElements, diagramModule, contentOf as diagramOf, insertNode, pagesOf } from "@pika/docs-diagram";
import { addSlide, contentOf as deckOf, deleteSlides, elsOf, findSlide, insertElement, slideRev, slidesModule } from "@pika/docs-slides";
import { addTypstFile, deleteTypstFile, typstFiles, typstModule, webModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { createMemoryLocalStore, docAddress, type LocalStore, type UnsavedItem } from "@pika/documents/browser";
import { createMemoryDocuments, type MemoryClient } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ChangeNote } from "../src/documents/ChangeNote";
import { HistoryPanel } from "../src/documents/HistoryPanel";
import { OnlyHere } from "../src/documents/OnlyHere";
import { ConnectionStatus } from "../src/documents/status";

const open: DocumentSession[] = [];
afterEach(() => {
	cleanup();
	for (const session of open.splice(0)) session.close();
});
const until = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 5_000, interval: 5 });
const shown = (session: DocumentSession): string[] => (session.lostTexts?.get() ?? []).map(({ text }) => text);
const fallenOf = async (session: DocumentSession): Promise<string[]> =>
	((await session.listVersions()).fallen ?? []).map(({ text }) => text);
/** Without a list it does not send in the background. */
const quiet = (local: LocalStore): LocalStore => ({ ...local, list: async () => [] });

function show({ client }: Pick<MemoryClient, "client">): DocumentSession {
	const session = client.open("doc");
	open.push(session);
	return session;
}
async function live(from: Pick<MemoryClient, "client">): Promise<DocumentSession> {
	const session = show(from);
	await until(() => expect(session.connection.get().state).toBe("live"));
	return session;
}
const edit = (session: DocumentSession, run: (doc: Y.Doc) => void) => session.doc.transact(() => run(session.doc), session.localOrigin);
const type = (session: DocumentSession, text: Y.Text, words: string, at = 0) => {
	for (const [i, key] of [...words].entries()) edit(session, () => text.insert(at + i, key));
};

/** What each type has that somebody can write into and somebody else can delete. `make` gives the text in it, `find` in any copy. */
const slide = (doc: Y.Doc) =>
	[...deckOf(doc).get("slides").keys()].find((id: string) => deckOf(doc).get("slides").get(id).get("layout") === "blank")!;
const boxIn = (doc: Y.Doc) =>
	[...elsOf(findSlide(deckOf(doc), slide(doc))).values()].find((el) => el.get("type") === "text")!.get("text") as Y.Text;
const page = (doc: Y.Doc) => [...pagesOf(diagramOf(doc)).keys()][0]!;
const node = (doc: Y.Doc) => [...pagesOf(diagramOf(doc)).get(page(doc))!.get("els").keys()][0] as string;
const file = (doc: Y.Doc) => typstFiles(doc).find(({ path }) => path === "part.typ")!;
const RICH = [{ runs: [{ text: "There", attrs: {} }], attrs: {} }];
const CASES = {
	slides: {
		module: slidesModule,
		make: (doc: Y.Doc) => {
			const id = addSlide(deckOf(doc), { layout: "blank" });
			insertElement(deckOf(doc), id, { type: "text", text: RICH });
		},
		text: boxIn,
		remove: (doc: Y.Doc) => deleteSlides(deckOf(doc), [slide(doc)]),
	},
	diagram: {
		module: diagramModule,
		make: (doc: Y.Doc) => void insertNode(diagramOf(doc), page(doc), { x: 0, y: 0, w: 100, h: 50, text: RICH }),
		text: (doc: Y.Doc) => pagesOf(diagramOf(doc)).get(page(doc))!.get("els").get(node(doc)).get("text") as Y.Text,
		remove: (doc: Y.Doc) => void deleteElements(diagramOf(doc), page(doc), [node(doc)]),
	},
	typst: {
		module: typstModule,
		make: (doc: Y.Doc) => void addTypstFile(doc, "part.typ", "There"),
		text: (doc: Y.Doc) => file(doc).text!,
		remove: (doc: Y.Doc) => deleteTypstFile(doc, file(doc).id),
	},
} as const;
type Name = keyof typeof CASES;

async function both(name: Name) {
	const { module, make } = CASES[name];
	const backend = createMemoryDocuments({ modules: [module], seed: [{ id: "doc", type: name, title: "T" }] });
	const other = await live(backend);
	edit(other, make);
	await other.flush();
	const local = createMemoryLocalStore();
	const device = backend.addClient({ local });
	const session = await live(device);
	return { backend, other, local, device, session, ...CASES[name] };
}
const reload = (backend: Awaited<ReturnType<typeof both>>["backend"], local: LocalStore) =>
	live(backend.addClient({ local: quiet(local) }));

describe.each(Object.keys(CASES) as Name[])(
	"text written offline into a part of a document of type %s that was deleted elsewhere",
	(name) => {
		it("is kept by the Worker in History (for every reader) instead of one device", async () => {
			const { backend, other, local, device, session, text, remove } = await both(name);
			device.setOnline(false);
			type(session, text(session.doc), "Mine ");
			edit(other, remove);
			await other.flush();
			device.setOnline(true);
			await until(() => expect(session.connection.get().state).toBe("live"));
			await session.flush();
			expect(shown(session)).toEqual([]);
			expect(shown(other)).toEqual([]);
			expect(await fallenOf(session)).toEqual(["Mine "]);
			expect(await fallenOf(other)).toEqual(["Mine "]);
			await session.stored();
			session.close();
			const again = await reload(backend, local);
			expect(shown(again)).toEqual([]);
			expect(await fallenOf(again)).toEqual(["Mine "]);
			expect(again.connection.get().unsavedUpdates).toBe(0);
			expect((await local.list())[0]).toMatchObject({ waiting: 0 });
		});

		it("is kept in History when it was sent with nobody looking", async () => {
			const { backend, other, local, device, session, text, remove } = await both(name);
			device.setOnline(false);
			type(session, text(session.doc), "Mine ");
			await session.stored();
			// Its own client does not come back: what follows is another visit.
			session.close();
			edit(other, remove);
			await other.flush();
			const { client } = backend.addClient({ local });
			await until(async () =>
				expect(
					((await local.outbox.list()).find((l) => l.address === docAddress("doc"))?.entries ?? []).filter(
						(e) => "update" in (e.data as UnsavedItem) && e.state !== "confirmed",
					),
				).toEqual([]),
			);
			expect(await fallenOf(await live({ client }))).toEqual(["Mine "]);
		});
	},
);

/** The other deletes while the device is away; the device comes back and has everything confirmed. */
async function meet({ other, device, session }: Awaited<ReturnType<typeof both>>, away: () => void, elsewhere: (doc: Y.Doc) => void) {
	device.setOnline(false);
	away();
	edit(other, elsewhere);
	await other.flush();
	device.setOnline(true);
	await until(() => expect(session.connection.get().state).toBe("live"));
	await session.flush();
}

it.each(Object.keys(CASES) as Name[])(
	"text written into a document of type %s after it was deleted is there after a reload",
	async (name) => {
		const { backend, local, session, text } = await both(name);
		await backend.client.delete("doc");
		await until(() => expect(session.connection.get().state).toBe("rejected"));
		await session.stored();
		type(session, text(session.doc), "Late ");
		await session.stored();
		session.close();
		const again = show(backend.addClient({ local: quiet(local) }));
		await until(() => expect(again.connection.get().state).toBe("rejected"));
		expect(text(again.doc).toString().trim()).toBe("Late There");
		expect(again.connection.get().unsavedUpdates).toBe(5);
		expect(shown(again)).toEqual([]);
	},
);

describe("which text is kept by the Worker", () => {
	it("is only what the server had not confirmed, in reading order, with a new line where text of others stood between", async () => {
		const at = await both("typst");
		const { session, text } = at;
		type(session, text(session.doc), "sent ");
		await session.flush();
		await meet(
			at,
			() => {
				type(session, text(session.doc), " after", "sent There".length);
				type(session, text(session.doc), "before ");
				// Taken back by the owner, also with an undo.
				type(session, text(session.doc), "xx");
				edit(session, () => text(session.doc).delete(0, 2));
				const undo = new Y.UndoManager(text(session.doc), { trackedOrigins: new Set([session.localOrigin]) });
				type(session, text(session.doc), "yy");
				undo.undo();
			},
			at.remove,
		);
		expect(await fallenOf(session)).toEqual(["before \n after"]);
	});

	it("is one entry for a slide, with the text of each box and what was pasted into it", async () => {
		const at = await both("slides");
		const { session } = at;
		await meet(
			at,
			() => {
				type(session, at.text(session.doc), "Box ");
				type(session, findSlide(deckOf(session.doc), slide(session.doc)).get("notes"), "Notes");
				edit(session, (doc) =>
					insertElement(deckOf(doc), slide(doc), { type: "text", text: [{ runs: [{ text: "Pasted", attrs: {} }], attrs: {} }] }),
				);
			},
			at.remove,
		);
		const fallen = await fallenOf(session);
		expect(fallen).toHaveLength(1);
		expect(fallen[0]!.split("\n").filter(Boolean).sort()).toEqual(["Box ", "Notes", "Pasted"]);
	});

	it("is nothing without words, and nothing that the owner deleted", async () => {
		const at = await both("slides");
		const { session } = at;
		await meet(
			at,
			() => {
				edit(session, (doc) => insertElement(deckOf(doc), slide(doc), { type: "shape", text: [] }));
				const mine = at.text(session.doc);
				type(session, mine, "Gone");
				edit(session, (doc) => {
					const els = elsOf(findSlide(deckOf(doc), slide(doc)));
					for (const [id, el] of [...els]) if (el.get("text") === mine) els.delete(id);
				});
			},
			at.remove,
		);
		expect(await fallenOf(session)).toEqual([]);
	});

	it("is not what the owner deleted, when that is loaded with the snapshot", async () => {
		const at = await both("typst");
		const { backend, session, local, device, text, remove } = at;
		device.pause();
		type(session, text(session.doc), "Mine ");
		edit(session, remove);
		// The snapshot has both, and neither is confirmed.
		await new Promise((resolve) => setTimeout(resolve, 2_100));
		session.close();
		const again = backend.addClient({ local: quiet(local) });
		again.setOnline(false);
		const later = show(again);
		await until(() => expect(later.summary.get()).toBeDefined());
		expect(later.connection.get().unsavedUpdates).toBeGreaterThan(0);
		expect(shown(later)).toEqual([]);
	});

	it("is what is in a slide or a text that somebody replaced with an old version", async () => {
		const at = await both("slides");
		const { session, other } = at;
		const old = new Y.Doc();
		Y.applyUpdate(old, Y.encodeStateAsUpdate(other.doc));
		// The version is older than the slide.
		deleteSlides(deckOf(old), [slide(old)]);
		await meet(
			at,
			() => type(session, at.text(session.doc), "Mine "),
			(doc) => slidesModule.restore!(doc, old),
		);
		expect(await fallenOf(session)).toEqual(["Mine "]);
	});

	it("is none in a web page, whose text is still there when all of it was replaced", async () => {
		const backend = createMemoryDocuments({ modules: [webModule], seed: [{ id: "doc", type: "web", title: "T", source: "<p>There</p>" }] });
		const other = await live(backend);
		const device = backend.addClient();
		const session = await live(device);
		const [root] = Object.keys(webModule.roots);
		device.setOnline(false);
		type(session, session.doc.getText(root), "Mine ", 3);
		edit(other, (doc) => doc.getText(root).delete(0, doc.getText(root).length));
		await other.flush();
		device.setOnline(true);
		await until(() => expect(session.connection.get().state).toBe("live"));
		await session.flush();
		expect(other.doc.getText(root).toString()).toBe("Mine ");
		expect(shown(session)).toEqual([]);
		expect(await fallenOf(session)).toEqual([]);
	});
});

describe("text that comes after the deletion", () => {
	it("is kept on this device when the page already knew of the deletion, and what was confirmed before is not", async () => {
		const { other, session, local, backend, text, remove } = await both("diagram");
		const open = text(session.doc);
		edit(other, remove);
		await until(() => expect([...pagesOf(diagramOf(session.doc)).get(page(session.doc))!.get("els").keys()]).toEqual([]));
		expect(shown(session)).toEqual([]);
		type(session, open, "still here", 5);
		expect(shown(session)).toEqual(["still here"]);
		await session.flush();
		await session.stored();
		session.close();
		expect(shown(await reload(backend, local))).toEqual(["still here"]);
	});

	it("is not kept in what the owner deleted here", async () => {
		const { session, text, remove } = await both("diagram");
		const open = text(session.doc);
		edit(session, remove);
		type(session, open, "late", 5);
		expect(shown(session)).toEqual([]);
	});

	it("is kept in History where another tab of this device had heard of the deletion, and only here not", async () => {
		const { backend, other, local, device, session, text, remove } = await both("typst");
		device.setOnline(false);
		type(session, text(session.doc), "Mine ");
		await session.stored();
		const unsaved = (await local.outbox.list()).find((l) => l.address === docAddress("doc"))?.entries ?? [];
		edit(other, remove);
		await other.flush();
		// What the other tab stores: the document without the file.
		await local.saveSnapshot("doc", { state: Y.encodeStateAsUpdate(other.doc), summary: other.summary.get()!, threads: [] }, []);
		expect(unsaved.length).toBeGreaterThan(0);
		session.close();
		for (let visit = 0; visit < 2; visit++) {
			const again = await reload(backend, local);
			await again.flush();
			await again.stored();
			expect(await fallenOf(again)).toEqual(["Mine "]);
			again.close();
		}
	});

	it("is in History once when the page ended before the server had confirmed the edit", async () => {
		const at = await both("slides");
		const { backend, other, local, device, session, text, remove } = at;
		device.setOnline(false);
		type(session, text(session.doc), "Mine ");
		await session.stored();
		session.close();
		edit(other, remove);
		await other.flush();
		for (let visit = 0; visit < 2; visit++) {
			// On the first visit the edit never counts as confirmed on this device; the second visit resends it and confirms.
			const noConfirmOutbox = new Proxy(local.outbox, {
				get(target, prop) {
					if (prop === "open") {
						return (...args: Parameters<typeof target.open>) => {
							const holder = target.open(...args);
							return new Proxy(holder, {
								get(hTarget, hProp) {
									if (hProp === "confirm") return async () => {};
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
			const again = await live(backend.addClient({ local: visit === 0 ? { ...quiet(local), outbox: noConfirmOutbox } : quiet(local) }));
			if (visit === 0) {
				await until(async () => expect(await fallenOf(again)).toEqual(["Mine "]));
			} else {
				await again.flush();
				await again.stored();
				expect(await fallenOf(again)).toEqual(["Mine "]);
			}
			again.close();
		}
	});
});

it("stays on this device when typed into an already-deleted part and the document is deleted too", async () => {
	const { backend, other, local, session, text, remove } = await both("diagram");
	const open = text(session.doc);
	edit(other, remove);
	await until(() => expect([...pagesOf(diagramOf(session.doc)).get(page(session.doc))!.get("els").keys()]).toEqual([]));
	type(session, open, "Mine ", 5);
	await session.stored();
	await backend.client.delete("doc");
	await until(() => expect(session.connection.get().state).toBe("rejected"));
	await session.stored();
	session.close();
	const again = show(backend.addClient({ local: quiet(local) }));
	await until(() => expect(again.connection.get().state).toBe("rejected"));
	expect(shown(again)).toEqual(["Mine "]);
	expect(await local.list()).toMatchObject([{ deleted: true, edits: 1 }]);
	again.discardLostText!(again.lostTexts!.get()[0]!.id);
	await until(async () => expect(await local.list()).toEqual([]));
});

it("shows locally dropped words in the title and OnlyHere to be copied and discarded", async () => {
	const { other, session, text, remove } = await both("diagram");
	const open = text(session.doc);
	edit(other, remove);
	await until(() => expect([...pagesOf(diagramOf(session.doc)).get(page(session.doc))!.get("els").keys()]).toEqual([]));
	type(session, open, "My words ", 5);
	render(
		<>
			<ConnectionStatus session={session} onShow={() => {}} />
			<OnlyHere session={session} readOnly={false} onEmpty={() => {}} />
		</>,
	);
	const title = () => document.querySelector("[data-document-connection]")!.textContent;
	const button = (words: string) => [...document.querySelectorAll("button")].find(({ textContent }) => textContent === words)!;
	const writeText = vi.fn(async () => {});
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
	expect(title()).toBe("1 edit not saved");
	expect(document.querySelector("[data-only-here]")!.textContent).toContain(
		"What you wrote it into was deleted elsewhere. The text is only on this device.",
	);
	expect(document.querySelector("[data-kept-text]")!.textContent).toBe("My words ");
	await act(async () => void fireEvent.click(button("Copy text")));
	expect(writeText).toHaveBeenCalledWith("My words ");
	Reflect.deleteProperty(navigator, "clipboard");
	await act(async () => void fireEvent.click(button("Discard…")));
	await act(async () => void fireEvent.click(button("Discard the text")));
	expect(title()).toBe("Saved");
	expect(document.querySelector("[data-only-here]")).toBeNull();
});

it("shows fallen words from an agent's deletion on the change card and in History with Copy", async () => {
	const at = await both("slides");
	const { backend, device, session } = at;
	const ada = { sessionId: "s-ada", name: "Ada" };
	const slideId = slide(session.doc);
	const base = slideRev(findSlide(deckOf(session.doc), slideId));
	device.setOnline(false);
	type(session, at.text(session.doc), "Slide draft ");
	backend.agent(ada).edit("doc", [{ op: "delete_slide", slide: slideId, base }]);
	device.setOnline(true);
	await until(() => expect(session.connection.get().state).toBe("live"));
	await session.flush();
	await until(() => expect(session.changes.get().some((c) => (c.fallen?.length ?? 0) > 0)).toBe(true));
	const change = session.changes.get().find((c) => (c.fallen?.length ?? 0) > 0)!;

	const writeText = vi.fn(async () => {});
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
	try {
		render(
			<>
				<ChangeNote
					change={change}
					active={false}
					primary={false}
					readOnly={false}
					session={session}
					onReveal={() => {}}
					onHistory={() => {}}
					notify={() => {}}
				/>
				<HistoryPanel session={session} revision={1} shownId={undefined} readOnly={false} onShow={() => {}} notify={() => {}} />
			</>,
		);
		await until(() => expect(document.querySelector("[data-history-fallen]")).not.toBeNull());
		const card = document.querySelector(`[data-document-change="${change.id}"]`)!;
		expect(card.querySelector("[data-fallen-text]")!.textContent).toContain("Slide draft ");
		await act(async () => void fireEvent.click(card.querySelector("[data-copy-fallen]")!));
		expect(writeText).toHaveBeenCalledWith("Slide draft ");

		const history = document.querySelector("[data-history-fallen]")!;
		expect(history.textContent).toContain("Slide draft ");
		expect(history.textContent).toContain("Ada");
		writeText.mockClear();
		await act(async () => void fireEvent.click(history.querySelector("[data-copy-fallen]")!));
		expect(writeText).toHaveBeenCalledWith("Slide draft ");
	} finally {
		Reflect.deleteProperty(navigator, "clipboard");
	}
});
