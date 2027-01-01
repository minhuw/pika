/** Folders, links, tags, and the graph of one owner's documents. */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { DocumentCommand, DocumentGraph, DocumentLinks, DocumentsClient, DocumentSummary } from "@pika/documents";
import { describe, expect, it } from "vitest";
import { HEADER_ACTOR, HEADER_MAX_EFFECT } from "../src/auth.ts";
import { libraryName } from "../src/names.ts";
import { referencesOf } from "../src/references.ts";
import { ada, agent, bindings, body, call, edit, evict, newTenant, objectOf, open, ownerOf, type, until } from "./people.ts";

interface Inside {
	env: Record<string, unknown>;
	alarm(): Promise<void>;
	execute(command: DocumentCommand): Promise<unknown>;
}
const libraryOf = async (uid: string) => bindings.LIBRARY_DO.getByName(await libraryName(uid));
const make = (client: DocumentsClient, title: string, source = "", kind = "text"): Promise<DocumentSummary> =>
	client.create({ type: kind, title, idempotencyKey: crypto.randomUUID(), ...(kind === "text" && { source }) });
const to = (id: string, label = "label") => `[${label}](doc:cloud:${id})`;
/** Tells the library now what it would hear a second later. */
const push = async (uid: string, id: string) => runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).alarm());
const rename = async (uid: string, id: string, title: string) => {
	await runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).execute({ type: "rename", title }));
	await push(uid, id);
};
const rows = async (uid: string, query: string, ...params: unknown[]) =>
	runInDurableObject(await libraryOf(uid), (_library, state) => state.storage.sql.exec(query, ...params).toArray());
const post = (uid: string, method: string, path: string, value: unknown) =>
	call(uid, "owner", path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
const sources = (links: DocumentLinks) => links.backlinks.map((link) => link.sourceDocId).sort();

/** What G4 draws has to be closed: every end of an edge is in one of the two lists. */
function expectClosed(graph: DocumentGraph): void {
	const ids = new Set(graph.nodes.map((node) => node.id));
	const titles = new Set(graph.unresolved.map((target) => target.normTitle));
	for (const edge of graph.edges) {
		expect(ids.has(edge.source)).toBe(true);
		expect((edge.resolved ? ids : titles).has(edge.target)).toBe(true);
	}
}

describe("links and tags", () => {
	it("knows the links and tags of a new document at once, and later those of each edit", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target");
		const source = await make(client, "Source", `See ${to(target.id)} and [[Future Idea#Goals]]. #Plan`);

		expect(await client.links(target.id)).toEqual({
			documentId: target.id,
			outgoing: [],
			backlinks: [{ sourceDocId: source.id, title: "Source", type: "text", folder: "", snippet: expect.stringContaining("See") }],
			tags: [],
		});
		expect(await client.links(source.id)).toEqual({
			documentId: source.id,
			outgoing: [
				{ resolved: true, targetDocId: target.id, targetTitle: "Target", targetType: "text", targetFolder: "", snippet: expect.any(String) },
				{ resolved: false, targetTitle: "Future Idea", heading: "Goals", snippet: expect.any(String) },
			],
			backlinks: [],
			tags: ["plan"],
		});

		const session = await open(client, source.id);
		session.doc.transact(() => body(session).delete(0, body(session).length), session.localOrigin);
		type(session, 0, "Nothing here. #other");
		await session.flush();
		await push(uid, source.id);
		expect(await client.links(source.id)).toMatchObject({ outgoing: [], tags: ["other"] });
		expect((await client.links(target.id)).backlinks).toEqual([]);
	});

	it("keeps proposals and comments out", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target");
		const source = await make(client, "Source", "Plain text.");
		const session = await open(client, source.id);
		await session.review!.setMode("review");
		const proposed = await edit(uid, ada, source.id, { op: "append", content: ` ${to(target.id)} #secret` });
		expect(proposed.body).toMatchObject({ proposed: true });
		await push(uid, source.id);
		expect(await client.links(source.id)).toMatchObject({ outgoing: [], tags: [] });
		expect((await client.links(target.id)).backlinks).toEqual([]);

		const [entry] = session.review!.entries.get();
		await session.review!.decide("accept", [{ id: entry!.edit.id, revision: entry!.edit.revision }]);
		await push(uid, source.id);
		expect(sources(await client.links(target.id))).toEqual([source.id]);
	});

	it("leads a link by title to the document that has the title, or had it, and to none when several do", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const plan = await make(client, "Launch Plan");
		const source = await make(client, "Source", "[[launch  plan]]");
		expect(sources(await client.links(plan.id))).toEqual([source.id]);

		await rename(uid, plan.id, "Rollout");
		expect(sources(await client.links(plan.id))).toEqual([source.id]);
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: true, targetDocId: plan.id, targetTitle: "Rollout" }]);
		expect(await client.resolveTitle("LAUNCH PLAN")).toMatchObject([{ id: plan.id, title: "Rollout", matchedBy: "past_title" }]);

		// The present title of another document counts before the past one.
		const other = await make(client, "Launch Plan");
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: true, targetDocId: other.id }]);
		expect((await client.links(plan.id)).backlinks).toEqual([]);
		expect((await client.resolveTitle("launch plan")).map((match) => [match.id, match.matchedBy])).toEqual([[other.id, "title"], [plan.id, "past_title"]]);

		await make(client, "launch plan");
		expect((await client.links(source.id)).outgoing).toEqual([{ resolved: false, ambiguous: true, targetTitle: "launch plan", snippet: "[[launch plan]]" }]);
		expect(await client.links(other.id)).toMatchObject({ backlinks: [] });
		const graph = await client.graph();
		expect(graph.unresolved).toEqual([{ title: "launch plan", normTitle: "launch plan", count: 1, ambiguous: true }]);
		expectClosed(graph);
		expect(await client.resolveTitle("Nothing like it")).toEqual([]);
		expect((await call(uid, "owner", "/documents/resolve?title=%20")).status).toBe(400);
	});

	it("remembers twenty past titles of a document, never the first one, and not the present one", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Untitled");
		for (let i = 0; i < 23; i++) await rename(uid, id, `Title ${i}`);
		const past = async () => (await rows(uid, "SELECT title FROM document_past_titles WHERE doc_id = ? ORDER BY n", id)).map((row) => row.title);
		expect(await past()).toEqual(Array.from({ length: 20 }, (_, i) => `Title ${i + 2}`));
		expect(await client.resolveTitle("Untitled")).toEqual([]);
		await rename(uid, id, "Title 10");
		expect(await past()).not.toContain("Title 10");
		expect(await past()).toContain("Title 22");
		expect(await client.resolveTitle("title 10")).toMatchObject([{ id, matchedBy: "title" }]);
	});

	it("bounds what one document can store", () => {
		const text = Array.from({ length: 2_500 }, (_, i) => `[[Idea ${i}]] #tag${i}x`).join("\n\n");
		const { links, tags } = referencesOf(`${text}\n\n#${"x".repeat(150)}`);
		expect([links.length, tags.length]).toEqual([2_000, 200]);
		const [long] = referencesOf(`[[${"a".repeat(700)}#${"b".repeat(200)}]]`).links;
		expect([long!.title!.length, long!.heading!.length, long!.snippet.length]).toEqual([201, 120, 160]);
	});

	it("cuts a heading of 70 KiB that 2,500 links share before it is copied or hashed", () => {
		const text = (heading: string) => `${Array.from({ length: 2_500 }, (_, i) => `[Part ${i}][ref]`).join("\n\n")}\n\n[ref]: doc:cloud:doc_aaaaaaaaaaaaaaaaaaaaaa#${heading}\n`;
		const huge = referencesOf(text("標".repeat(70 * 1024)));
		expect(huge.links).toHaveLength(2_000);
		expect(huge.links.every((link) => link.heading === "標".repeat(120))).toBe(true);
		expect(JSON.stringify(huge).length).toBeLessThan(1_000_000);
		// What is cut off is not in the hash either.
		expect(huge.refsHash).toBe(referencesOf(text("標".repeat(120))).refsHash);
		expect(huge.refsHash).not.toBe(referencesOf(text("標".repeat(119))).refsHash);
	});

	it("does not take a title for another that begins with the same 160 characters", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const start = "t".repeat(160);
		const right = await make(client, `${start} right`);
		await make(client, `${start} wrong`);
		const source = await make(client, "Source", `[[${start} right]] [[${start} neither]]`);
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: true, targetDocId: right.id }, { resolved: false, targetTitle: start }]);
	});
});

describe("Trash", () => {
	it("hides a document in Trash from every answer, and brings all links back with it", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target", "#kept");
		const source = await make(client, "Source", `${to(target.id, "the target")} #tag`);
		await client.setFolder(source.id, "Work");
		await rename(uid, target.id, "Renamed");

		await call(uid, "owner", `/documents/${source.id}`, { method: "DELETE" });
		expect((await client.links(target.id)).backlinks).toEqual([]);
		expect(await client.graph()).toMatchObject({ nodes: [{ id: target.id }], edges: [], folders: [], tags: [{ tag: "kept", count: 1 }] });
		expect(await client.resolveTitle("Source")).toEqual([]);
		expect((await call(uid, "owner", `/documents/${source.id}/links`)).status).toBe(404);
		expect((await post(uid, "PATCH", `/documents/${source.id}/folder`, { folder: "X" })).status).toBe(404);
		expect(await rows(uid, "SELECT source_id FROM document_links")).toHaveLength(1);

		const restored = await call(uid, "owner", `/documents/${source.id}/restore`, { method: "POST" });
		expect(await restored.json()).toMatchObject({ id: source.id, folder: "Work" });
		expect(sources(await client.links(target.id))).toEqual([source.id]);

		await call(uid, "owner", `/documents/${target.id}`, { method: "DELETE" });
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: false, targetDocId: target.id, targetTitle: "the target" }]);
		const graph = await client.graph();
		expect(graph.unresolved).toEqual([{ title: "the target", normTitle: "the target", count: 1 }]);
		expectClosed(graph);
		await call(uid, "owner", `/documents/${target.id}/restore`, { method: "POST" });
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: true, targetTitle: "Renamed" }]);
		expect(await client.resolveTitle("Target")).toMatchObject([{ id: target.id }]);
	});

	it("restores with the links of an edit that trashing kept from the library, and hears of going back to the earlier text", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const source = await make(client, "Source", "start");
		await edit(uid, ada, source.id, { op: "replace", expected: "start", content: "#first" });
		await push(uid, source.id);
		await edit(uid, ada, source.id, { op: "replace", expected: "#first", content: "#second" });
		await call(uid, "owner", `/documents/${source.id}`, { method: "DELETE" });
		await call(uid, "owner", `/documents/${source.id}/restore`, { method: "POST" });
		expect((await client.links(source.id)).tags).toEqual(["second"]);
		await edit(uid, ada, source.id, { op: "replace", expected: "#second", content: "#first" });
		await push(uid, source.id);
		expect((await client.links(source.id)).tags).toEqual(["first"]);
	});

	it("deletes all rows with the document", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target", "[[Somewhere]] #tag");
		const source = await make(client, "Source", to(target.id, "gone"));
		await rename(uid, target.id, "Renamed");
		await call(uid, "owner", `/documents/${target.id}?permanent=1`, { method: "DELETE" });
		for (const [table, column] of [["document_links", "source_id"], ["document_tags", "doc_id"], ["document_past_titles", "doc_id"], ["documents", "id"]]) {
			expect(await rows(uid, `SELECT 1 FROM ${table} WHERE ${column} = ?`, target.id), table).toEqual([]);
		}
		expect((await client.links(source.id)).outgoing).toMatchObject([{ resolved: false, targetTitle: "gone" }]);
		expectClosed(await client.graph());
	});
});

describe("what the library is told", () => {
	/** A library that fails, or is of an older version, before it is the real one again. */
	async function withLibrary(uid: string, id: string, update: (...args: unknown[]) => Promise<unknown>): Promise<string | undefined> {
		return runInDurableObject(await objectOf(uid, id), async (instance, state) => {
			const object = instance as unknown as Inside;
			const { env } = object;
			object.env = { ...env, LIBRARY_DO: { getByName: () => ({ update }) } };
			try {
				await object.alarm();
			} finally {
				object.env = env;
			}
			const [row] = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'refs-hash'").toArray();
			return row?.value;
		});
	}

	it("sends links until the library confirms them, and then only when they change", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Source", "start");
		await edit(uid, ada, id, { op: "append", content: " [[Idea]]" });
		const told: unknown[] = [];
		const note = (answer: unknown) => async (_summary: unknown, references: unknown) => {
			told.push(references);
			if (answer instanceof Error) throw answer;
			return answer;
		};
		expect(await withLibrary(uid, id, note(new Error("unreachable")))).toBeUndefined();
		// An older library stores the summary and says nothing.
		expect(await withLibrary(uid, id, note(undefined))).toBeUndefined();
		expect(told).toMatchObject([{ links: [{ title: "Idea" }] }, { links: [{ title: "Idea" }] }]);

		await rename(uid, id, "Real library");
		expect((await client.links(id)).outgoing).toMatchObject([{ targetTitle: "Idea" }]);
		await runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).execute({ type: "rename", title: "Title alone" }));
		told.length = 0;
		await withLibrary(uid, id, note({ stored: true }));
		expect(told).toEqual([undefined]);
	});

	it("puts back the earlier links after the answer about other ones got lost", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Source", "start");
		await edit(uid, ada, id, { op: "replace", expected: "start", content: "[[A]]" });
		await push(uid, id);
		await edit(uid, ada, id, { op: "replace", expected: "[[A]]", content: "[[B]]" });
		const lost = await withLibrary(uid, id, async (...args) => {
			await ((await libraryOf(uid)) as unknown as { update(...args: unknown[]): Promise<unknown> }).update(...args);
			throw new Error("the answer got lost");
		});
		expect(lost).toBeUndefined();
		expect((await client.links(id)).outgoing).toMatchObject([{ targetTitle: "B" }]);
		await edit(uid, ada, id, { op: "replace", expected: "[[B]]", content: "[[A]]" });
		await push(uid, id);
		expect((await client.links(id)).outgoing).toMatchObject([{ targetTitle: "A" }]);
	});

	it("stays behind while the library takes nothing", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Source", "start");
		await runInDurableObject(await objectOf(uid, id), (instance) => (instance as unknown as Inside).execute({ type: "rename", title: "Later" }));
		await withLibrary(uid, id, async () => ({ stored: false }));
		expect((await client.list()).items[0]?.title).toBe("Source");
		await push(uid, id);
		expect((await client.list()).items[0]?.title).toBe("Later");
	});
});

describe("a library from before the index", () => {
	/** Takes away what this version added, and stops the object. */
	async function makeOld(uid: string): Promise<void> {
		const stub = await libraryOf(uid);
		await runInDurableObject(stub, (_library, state) => {
			state.storage.sql.exec(`
				DROP INDEX documents_by_backfill;
				DROP TABLE document_links; DROP TABLE document_tags; DROP TABLE document_past_titles;
				ALTER TABLE documents DROP COLUMN folder;
				ALTER TABLE documents DROP COLUMN refs_indexed;
				ALTER TABLE documents DROP COLUMN refs_tries;
				ALTER TABLE documents DROP COLUMN refs_next_at;
			`);
		});
		await runInDurableObject(stub, (_library, state) => state.abort("evicted by the test")).catch(() => {});
	}

	it("keeps every document, and reads the links of the older ones a few at a time", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target", "", "diagram");
		const made: string[] = [];
		for (let i = 0; i < 12; i++) made.push((await make(client, `Note ${i}`, `${to(target.id)} #old`)).id);
		await call(uid, "owner", `/documents/${made[11]}`, { method: "DELETE" });
		const before = await client.list();
		await makeOld(uid);

		expect(await client.list()).toEqual(before);
		const graph = await client.graph();
		expect([graph.nodes.length, graph.edges.length, graph.backfillPending]).toEqual([12, 0, true]);
		const pending = async () => (await rows(uid, "SELECT id FROM documents WHERE state = 'ready' AND refs_indexed = 0 AND refs_tries = 0")).length;
		expect(await pending()).toBe(11);
		expect(await runDurableObjectAlarm(await libraryOf(uid))).toBe(true);
		expect(await pending()).toBe(1);
		await until(async () => {
			await runDurableObjectAlarm(await libraryOf(uid));
			return !(await client.graph()).backfillPending;
		}, "all links");
		expect(sources(await client.links(target.id))).toEqual(made.slice(0, 11).sort());
		expect((await client.graph()).tags).toEqual([{ tag: "old", count: 11 }]);

		// The one in Trash brings its links when it comes back.
		await call(uid, "owner", `/documents/${made[11]}/restore`, { method: "POST" });
		expect(sources(await client.links(target.id))).toEqual([...made].sort());
		expect((await client.graph()).backfillPending).toBe(false);
	});

	it("asks a document that does not answer again later, and not in between", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Note", "#tag");
		await makeOld(uid);
		await runInDurableObject(await libraryOf(uid), async (library, state) => {
			const object = library as unknown as Inside;
			const { env } = object;
			let asked = 0;
			object.env = {
				...env,
				DOCUMENT_DO: {
					getByName: () => ({
						tellReferences: async () => {
							asked++;
							throw new Error("unreachable");
						},
					}),
				},
			};
			try {
				await object.alarm();
				await object.alarm();
				expect(asked).toBe(1);
				expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
				state.storage.sql.exec("UPDATE documents SET refs_next_at = 0");
				await object.alarm();
				expect(asked).toBe(2);
				const [{ next }] = state.storage.sql.exec<{ next: number }>("SELECT refs_next_at AS next FROM documents WHERE id = ?", id).toArray() as [{ next: number }];
				expect(next).toBeGreaterThan(Date.now() + 15 * 60_000);
			} finally {
				object.env = env;
			}
		});
		expect((await client.graph()).backfillPending).toBe(true);
	});

	it.each(["not_found", "deleted"])("is done with a document that answers %s", async (error) => {
		const uid = newTenant();
		const client = ownerOf(uid);
		await make(client, "Note", "#tag");
		await makeOld(uid);
		expect((await client.graph()).backfillPending).toBe(true);
		await runInDurableObject(await libraryOf(uid), async (library) => {
			const object = library as unknown as Inside;
			const { env } = object;
			let asked = 0;
			const tellReferences = async () => {
				asked++;
				return { ok: false, error, message: "Gone" };
			};
			object.env = { ...env, DOCUMENT_DO: { getByName: () => ({ tellReferences }) } };
			try {
				await object.alarm();
				await object.alarm();
				expect(asked).toBe(1);
			} finally {
				object.env = env;
			}
		});
		expect((await client.graph()).backfillPending).toBe(false);
		expect(await rows(uid, "SELECT 1 FROM documents WHERE refs_indexed = 0")).toEqual([]);
	});

	it("asks for links that were told before, also of a document that stopped meanwhile", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "Note", "start");
		await edit(uid, ada, id, { op: "append", content: " #tag" });
		await push(uid, id);
		await makeOld(uid);
		await evict(uid, id);
		await client.list();
		await runDurableObjectAlarm(await libraryOf(uid));
		await until(async () => (await client.links(id)).tags.length === 1, "the tag");
	});
});

describe("folders", () => {
	it("files documents, counts them, filters by folder and tag, and keeps the folder through edits", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const [a, b, c] = [await make(client, "A", "#x"), await make(client, "B", "#x"), await make(client, "C")];
		expect(await client.setFolder(a.id, " /Research//Graphs/ ")).toEqual({ id: a.id, folder: "Research/Graphs" });
		await client.setFolder(b.id, "Research");
		expect(await client.listFolders()).toEqual([{ path: "Research", count: 1 }, { path: "Research/Graphs", count: 1 }]);
		await rename(uid, a.id, "A2");
		const titles = async (query: Parameters<DocumentsClient["list"]>[0]) => (await client.list(query)).items.map((item) => item.title).sort();
		expect((await client.list({ query: "A2" })).items[0]?.folder).toBe("Research/Graphs");
		expect((await client.list({ query: "C" })).items[0]).not.toHaveProperty("folder");
		expect(await titles({ folder: "Research" })).toEqual(["A2", "B"]);
		expect(await titles({ folder: "Research/Graphs" })).toEqual(["A2"]);
		expect(await titles({ folder: "research" })).toEqual([]);
		expect(await titles({ folder: "" })).toEqual(["C"]);
		expect(await titles({ tag: "#X" })).toEqual(["A2", "B"]);
		expect(await titles({ tag: "x", folder: "Research/Graphs" })).toEqual(["A2"]);
		const first = await client.list({ folder: "Research", limit: 1 });
		const second = await client.list({ folder: "Research", limit: 1, cursor: first.next! });
		expect([...first.items, ...second.items].map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
		expect(second.next).toBeUndefined();
		await client.setFolder(a.id, "");
		expect(await titles({ folder: "" })).toEqual(["A2", "C"]);
		expect(c.id).toBeTruthy();
	});

	it("renames a folder with all below it, and nothing that only looks alike", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const places = ["A_b", "A_b/x", "A_b/x/y", "AXb/x", "a_b", "A_bc", "Ä/1"];
		const ids = new Map<string, string>();
		for (const place of places) {
			const { id } = await make(client, place);
			await client.setFolder(id, place);
			ids.set(place, id);
		}
		await call(uid, "owner", `/documents/${ids.get("A_b/x")}`, { method: "DELETE" });
		const folders = async () => (await client.listFolders()).map((folder) => folder.path).sort();
		// Into itself: nothing is moved twice.
		expect(await client.renameFolder("A_b", "A_b/x")).toEqual({ updated: 2 });
		expect(await folders()).toEqual(["AXb/x", "A_b/x", "A_b/x/x/y", "A_bc", "a_b", "Ä/1"].sort());
		await call(uid, "owner", `/documents/${ids.get("A_b/x")}/restore`, { method: "POST" });
		expect((await client.list({ query: "A_b/x" })).items.find((item) => item.id === ids.get("A_b/x"))?.folder).toBe("A_b/x/x");
		expect(await client.renameFolder("Ä", "Ö")).toEqual({ updated: 1 });
		expect(await folders()).toContain("Ö/1");
		expect(await client.renameFolder("A_b/x", "")).toEqual({ updated: 3 });
		expect(await folders()).toEqual(["AXb/x", "A_bc", "a_b", "x", "x/y", "Ö/1"].sort());
		expect(await client.renameFolder("Nowhere", "B")).toEqual({ updated: 0 });
	});

	it("refuses what cannot be a folder, and changes nothing when one below would be too deep", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await make(client, "A");
		for (const folder of ["../x", "a/./b", "a\\b", "a\u0000b", "a\nb", "x".repeat(201), "1/2/3/4/5/6/7/8/9", 7, null, undefined]) {
			expect((await post(uid, "PATCH", `/documents/${id}/folder`, { folder })).status, String(folder)).toBe(400);
		}
		await client.setFolder(id, "1/2/3/4/5/6/7/8");
		await expect(client.renameFolder("1", "a/b")).rejects.toMatchObject({ code: "invalid_request" });
		await expect(client.renameFolder("", "a")).rejects.toMatchObject({ code: "invalid_request" });
		expect(await client.listFolders()).toEqual([{ path: "1/2/3/4/5/6/7/8", count: 1 }]);
		await expect(client.setFolder("doc_aaaaaaaaaaaaaaaaaaaaaa", "a")).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("the graph", () => {
	it("has one edge for each pair, no loops, and only ends that are in it", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const hub = await make(client, "Hub", "", "slides");
		const one = await make(client, "One", `${to(hub.id)} ${to(hub.id, "again")} [[One]] [[Idea]] [[idea]] #a`);
		const two = await make(client, "Two", `[[One#Part]] [[One]] [[IDEA]] ${to("doc_aaaaaaaaaaaaaaaaaaaaaa", "lost")} #a #b`);
		await client.setFolder(two.id, "Work");
		const graph = await client.graph();
		expectClosed(graph);
		expect(graph.nodes.map(({ id, type: kind, folder, tags }) => [id, kind, folder, tags]).sort()).toEqual(
			[[hub.id, "slides", "", []], [one.id, "text", "", ["a"]], [two.id, "text", "Work", ["a", "b"]]].sort(),
		);
		const key = (edge: object) => JSON.stringify(edge);
		expect(graph.edges.map(key).sort()).toEqual(
			[
				{ source: one.id, target: hub.id, resolved: true },
				{ source: one.id, target: "idea", resolved: false },
				{ source: two.id, target: one.id, resolved: true, heading: "Part" },
				{ source: two.id, target: "idea", resolved: false },
				{ source: two.id, target: "lost", resolved: false },
			].map(key).sort(),
		);
		expect(graph.unresolved.map(({ normTitle, count }) => [normTitle, count]).sort()).toEqual([["idea", 2], ["lost", 1]]);
		expect(graph).toMatchObject({ folders: [{ path: "Work", count: 1 }], tags: [{ tag: "a", count: 2 }, { tag: "b", count: 1 }], backfillPending: false });
	});

	it("gives the neighbors in both directions as far as asked", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const end = await make(client, "End");
		const middle = await make(client, "Middle", to(end.id));
		const start = await make(client, "Start", to(middle.id));
		const far = await make(client, "Far", to(start.id));
		const around = async (depth: 1 | 2) => (await client.links(end.id, { depth })).neighbors!;
		expect((await around(1)).nodes.map((node) => [node.id, node.distance])).toEqual([[end.id, 0], [middle.id, 1]]);
		const two = await around(2);
		expect(two.nodes.map((node) => [node.id, node.distance])).toEqual([[end.id, 0], [middle.id, 1], [start.id, 2]]);
		expect(two.edges).toHaveLength(2);
		expect(two.nodes.some((node) => node.id === far.id)).toBe(false);
		expect((await call(uid, "owner", `/documents/${end.id}/links?depth=3`)).status).toBe(400);
	});

	it("is for its owner alone, and gives agents only the links of one document", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target");
		const source = await make(client, "Source", to(target.id));
		const ask = (query = "") => call(uid, "node:node_1", `/documents/${target.id}/links${query}`);
		const answer = (await (await ask("?depth=2")).json()) as DocumentLinks;
		expect([sources(answer), answer.neighbors?.nodes.length]).toEqual([[source.id], 2]);
		expect(((await (await ask()).json()) as DocumentLinks).neighbors?.nodes).toHaveLength(2);
		expect((await ask("?depth=3")).status).toBe(400);
		expect((await agent(uid, ada, `/documents/${target.id}/links`, {})).status).toBe(404);
		for (const path of ["/documents/graph", "/documents/folders", "/documents/resolve?title=Target"]) {
			expect((await call(uid, "node:node_1", path)).status, path).toBe(404);
		}
		expect((await agent(uid, ada, "/documents/folders/rename", { from: "a", to: "b" })).status).toBe(404);
		const other = newTenant();
		expect((await call(other, "owner", `/documents/${target.id}/links`)).status).toBe(404);
		expect((await ownerOf(other).graph()).nodes).toEqual([]);
		await call(uid, "owner", `/documents/${target.id}`, { method: "DELETE" });
		expect(await (await ask()).json()).toMatchObject({ error: "not_found", message: "The document does not exist" });
	});

	it("answers a Bot that may only read, and still refuses it everything else", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const target = await make(client, "Target");
		const source = await make(client, "Source", to(target.id));
		// What pika-edge sends for a Reader: who it is, and no effect.
		const reader = { [HEADER_ACTOR]: "bot:bot_reader" };
		const response = await call(uid, "node:node_1", `/documents/${target.id}/links?depth=1`, { headers: reader });
		expect([response.status, sources((await response.json()) as DocumentLinks)]).toEqual([200, [source.id]]);
		for (const action of ["edit", "script", "reply", "assets", "read"]) {
			const init = { method: "POST", headers: { ...reader, "content-type": "application/json" }, body: JSON.stringify({ agent: ada, turnId: "t", requestId: "r", ops: [{ op: "append", content: "x" }] }) };
			expect((await call(uid, "node:node_1", `/documents/${target.id}/${action}`, init)).status, action).toBe(403);
		}
		expect((await call(uid, "owner", `/documents/${target.id}`, { headers: reader })).status).toBe(403);
		expect((await call(uid, "node:node_1", `/documents/${target.id}/links`, { headers: { ...reader, [HEADER_MAX_EFFECT]: "all" } })).status).toBe(401);
	});
});

describe("the size of an answer", () => {
	const idOf = (i: number) => `doc_${String(i).padStart(22, "0")}`;
	interface Row {
		target?: number;
		title: string;
		heading?: string;
	}
	/** Writes the rows right into the library, longer than this version would write them. */
	async function fill(uid: string, count: number, title: (i: number) => string, linksOf: (i: number) => Row[]): Promise<void> {
		await runInDurableObject(await libraryOf(uid), (_library, { storage }) =>
			storage.transactionSync(() => {
				for (let i = 0; i < count; i++) {
					const summary = JSON.stringify({ id: idOf(i), type: "text", title: title(i) });
					storage.sql.exec(
						"INSERT INTO documents (id, uid, request, state, title, updated_at, changed_at, summary, refs_indexed) VALUES (?, ?, ?, 'ready', ?, ?, 0, ?, 1)",
						idOf(i), uid, String(i), title(i), i, summary,
					);
					for (const [n, link] of linksOf(i).entries()) {
						storage.sql.exec(
							"INSERT INTO document_links (source_id, n, target_id, target_title, target_norm, heading, snippet) VALUES (?, ?, ?, ?, ?, ?, ?)",
							idOf(i), n, link.target === undefined ? null : idOf(link.target), link.title, link.target === undefined ? link.title.toLowerCase() : null, link.heading ?? null, "段".repeat(300),
						);
					}
				}
			}),
		);
	}
	const MIB = 1024 * 1024;
	async function answerOf<T>(uid: string, path: string): Promise<{ bytes: number; body: T; text: string }> {
		const response = await call(uid, "owner", path);
		expect(response.status).toBe(200);
		const text = await response.text();
		return { bytes: new TextEncoder().encode(text).byteLength, body: JSON.parse(text) as T, text };
	}

	it("holds an ordinary library of 5,000 documents as a whole", async () => {
		const uid = newTenant();
		await fill(uid, 5_000, (i) => `Note ${i}`, (i) => Array.from({ length: 8 }, (_, n) => ({ target: (i * 7 + n * 131 + 1) % 5_000, title: "x" })));
		const { body, bytes } = await answerOf<DocumentGraph>(uid, "/documents/graph");
		expect(body.nodes).toHaveLength(5_000);
		expect(body.edges.length).toBeGreaterThan(39_900);
		expect(body).not.toHaveProperty("truncated");
		expect(bytes).toBeLessThan(6 * MIB);
	});

	it("reads the graph of 5,000 documents with as few queries as that of 5", async () => {
		const queriesFor = async (count: number) => {
			const uid = newTenant();
			// Links by id, by a title that is there, and by one that is not, which also looks for past titles.
			await fill(uid, count, (i) => `Note ${i}`, (i) => [{ target: (i + 1) % count, title: "x" }, { title: `Note ${(i + 2) % count}` }, { title: `Idea ${i}` }]);
			return runInDurableObject(await libraryOf(uid), (library, { storage }) => {
				const { sql } = storage;
				for (let i = 0; i < count; i++) sql.exec("INSERT INTO document_tags (doc_id, tag) VALUES (?, 'a'), (?, ?)", idOf(i), idOf(i), `t${i % 7}`);
				const exec = sql.exec;
				let queries = 0;
				sql.exec = ((...args: Parameters<typeof exec>) => {
					queries++;
					return exec.apply(sql, args);
				}) as typeof exec;
				try {
					const graph = (library as unknown as { graph(): DocumentGraph }).graph();
					expect([graph.nodes.length, graph.edges.length, graph.nodes.every((node) => node.tags.length === 2)]).toEqual([count, 3 * count, true]);
				} finally {
					sql.exec = exec;
				}
				return queries;
			});
		};
		const few = await queriesFor(5);
		expect(few).toBeGreaterThan(0);
		expect(few).toBeLessThanOrEqual(10);
		expect(await queriesFor(5_000)).toBe(few);
	});

	it("keeps every document whose links were read to the end at the limit of 200,000, and no other", async () => {
		/** Each document links to the next one only, `counts[i]` times. The first one was changed last, so it is read first. */
		const graphOf = async (counts: number[]) => {
			const uid = newTenant();
			await fill(uid, counts.length, (i) => `Note ${i}`, () => []);
			return runInDurableObject(await libraryOf(uid), (library, { storage }) => {
				for (const [i, count] of counts.entries()) {
					storage.sql.exec(
						`WITH RECURSIVE numbers (n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM numbers WHERE n + 1 < ?)
						 INSERT INTO document_links (source_id, n, target_id, snippet) SELECT ?, n, ?, '' FROM numbers`,
						count, idOf(i), idOf((i + 1) % counts.length),
					);
					storage.sql.exec("UPDATE documents SET updated_at = ? WHERE id = ?", counts.length - i, idOf(i));
				}
				const { edges, truncated } = (library as unknown as { graph(): DocumentGraph }).graph();
				return { sources: edges.map((edge) => edge.source), truncated };
			});
		};
		const full = Array.from({ length: 100 }, () => 2_000);
		const first = (count: number) => Array.from({ length: count }, (_, i) => idOf(i));
		// Nothing comes after the last link that fits.
		expect(await graphOf(full)).toEqual({ sources: first(100), truncated: undefined });
		// The first link that does not fit is that of the next document.
		expect(await graphOf([...full, 1])).toEqual({ sources: first(100), truncated: true });
		// It is one more of the same document, whose links are then not all known.
		expect(await graphOf([...full.slice(1), 2_001])).toEqual({ sources: first(99), truncated: true });
	});

	it("bounds the graph of 5,000 documents with ten long titles each that nobody has", async () => {
		const uid = newTenant();
		await fill(uid, 5_000, (i) => `${"題".repeat(190)} ${i}`, (i) => Array.from({ length: 10 }, (_, n) => ({ title: `${i}-${n} ${"無".repeat(250)}` })));
		const first = await answerOf<DocumentGraph>(uid, "/documents/graph");
		expect(first.bytes).toBeLessThan(7 * MIB);
		expect(first.body.truncated).toBe(true);
		expect(first.body.unresolved.length).toBeLessThanOrEqual(5_000);
		expect(Math.max(...first.body.unresolved.map((target) => target.title.length))).toBe(160);
		expectClosed(first.body);
		// Changed last, so it is the first that has to be there.
		expect(first.body.nodes[0]!.id).toBe(idOf(4_999));
		expect(first.body.edges[0]!.source).toBe(idOf(4_999));
		expect((await answerOf(uid, "/documents/graph")).text).toBe(first.text);
	});

	it("bounds the links and neighbors of 301 documents that all link to each other under long headings", async () => {
		const uid = newTenant();
		const count = 301;
		const others = (i: number) => Array.from({ length: count }, (_, n) => n).filter((n) => n !== i);
		await fill(uid, count, (i) => `Doc ${i}`, (i) => others(i).map((n) => ({ target: n, title: "x", heading: `${i}-${n} ${"章".repeat(300)}` })));
		const first = await answerOf<DocumentLinks>(uid, `/documents/${idOf(7)}/links?depth=2`);
		expect(first.bytes).toBeLessThan(4.5 * MIB);
		expect(first.body.truncated).toBe(true);
		const { nodes, edges } = first.body.neighbors!;
		const ids = new Set(nodes.map((node) => node.id));
		expect(ids.size).toBe(301);
		expect(edges.every((edge) => ids.has(edge.source) && ids.has(edge.target) && edge.heading!.length === 120)).toBe(true);
		expect(Math.max(...first.body.backlinks.map((link) => Math.max(link.snippet.length, link.heading!.length)))).toBe(160);
		expect((await answerOf(uid, `/documents/${idOf(7)}/links?depth=2`)).text).toBe(first.text);

		const graph = await answerOf<DocumentGraph>(uid, "/documents/graph");
		expect(graph.bytes).toBeLessThan(7 * MIB);
		expect(graph.body.truncated).toBe(true);
		expectClosed(graph.body);
	});

	it("lists at most 1,000 links in each direction, and says so", async () => {
		const uid = newTenant();
		await fill(uid, 1_101, (i) => `Doc ${i}`, (i) => (i === 0 ? Array.from({ length: 1_100 }, (_, n) => ({ title: `Idea ${n}` })) : [{ target: 0, title: "x" }]));
		const { body } = await answerOf<DocumentLinks>(uid, `/documents/${idOf(0)}/links`);
		expect([body.outgoing.length, body.backlinks.length, body.truncated]).toEqual([1_000, 1_000, true]);
		expect([body.outgoing[0]!.targetTitle, body.backlinks[0]!.sourceDocId]).toEqual(["Idea 0", idOf(1_100)]);
		expect((await answerOf<DocumentLinks>(uid, `/documents/${idOf(5)}/links`)).body).not.toHaveProperty("truncated");
	});
});
