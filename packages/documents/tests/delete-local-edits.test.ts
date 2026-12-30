/** Deleting a document refuses to forget unsynced body edits or refused replies unless the caller explicitly asks. */
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createMemoryLocalStore, docAddress, entryForItem, type LocalStore, type UnsavedItem } from "../src/browser.ts";
import { localOnlyOf } from "../src/local.ts";
import { createMemoryDocuments } from "../src/memory.ts";
import { createTestModule } from "../src/testing.ts";

const documents = () =>
	createMemoryDocuments({
		modules: [createTestModule()],
		seed: [{ id: "doc", type: "text", title: "T", source: "There" }],
	});

async function put(local: LocalStore, id: string, item: UnsavedItem, options: Parameters<typeof entryForItem>[2] = {}): Promise<void> {
	const holder = local.outbox.open(docAddress("doc"));
	await holder.ready;
	await holder.put(entryForItem(id, item, options));
	await holder.close();
}

describe("DocumentsClient.delete guards local-only edits", () => {
	it("blocks an unsynced body edit and a refused reply until discardLocal is passed", async () => {
		const docs = documents();
		const local = createMemoryLocalStore();
		const doc = new Y.Doc();
		doc.getText("body").insert(0, "Offline");
		await put(local, "body-edit", { update: Y.encodeStateAsUpdate(doc) });
		await put(
			local,
			"refused-reply",
			{ command: { type: "thread.reply", threadId: "thr_1", messageId: "msg_1", text: "Late reply" }, quote: "There", code: "not_found" } as UnsavedItem,
			{ state: "returned", reason: "The comment was deleted" },
		);

		expect(await localOnlyOf(local, "doc")).toEqual({ drafts: 0, cells: 0, fields: 0, unsynced: 1, refused: 1, total: 2 });
		const client = docs.addClient({ local }).client;
		await expect(client.delete("doc")).rejects.toMatchObject({ code: "conflict" });
		expect((await client.get("doc")).id).toBe("doc");
		expect((await client.listLocal())[0]).toMatchObject({ id: "doc", waiting: 2 });

		await client.delete("doc", { discardLocal: true });
		expect(await client.listLocal()).toEqual([]);
		await expect(client.get("doc")).rejects.toMatchObject({ code: "not_found" });
	});

	it("deletes normally when this device holds nothing extra", async () => {
		const docs = documents();
		const client = docs.addClient().client;
		await client.delete("doc");
		await expect(client.get("doc")).rejects.toMatchObject({ code: "not_found" });
	});
});
