/** What a table lets go of beside its history: old changes of agents, and the pages that nothing can bring back. */
import { DOCUMENT_LIMITS as LIMITS, type JsonObject, type JsonValue } from "@pika/documents";
import type { DocumentStorage } from "@pika/documents/storage";
import * as Y from "yjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ada, bob, COUNT, ID, loadText, NAME, pass, rowId, type Setup, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 5) {
	const { sourceOf } = await loadText();
	made = await setup(count);
	const { tables } = made;
	const first = await made.open();
	const server = () => tables.table(ID);
	const storage = () => (server() as unknown as { storage: DocumentStorage }).storage;
	const append = (i: number, content: string) => ({ page: rowId(i), ops: [{ op: "insert", at: "end", content }] });
	const text = (i: number) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, server().pageContent(rowId(i), new Uint8Array([0])));
		return sourceOf(doc).toString();
	};
	return {
		...made, ...first, server, storage, text,
		ids: () => server().changes().map((change) => change.id),
		/** An agent writes on the page of a row. */
		write: (i: number, content: string, changeId: string) =>
			expect(tables.tableAgent(ada).editRows(ID, [append(i, content) as never], { changeId })).toMatchObject({ ok: true }),
		/** Proposes text for the page of a row, and accepts it. Returns the id of the change. */
		accept(i: number, content: string, turn: string) {
			server().execute({ type: "agent.writes", mode: "review" });
			server().editRows({ agent: ada, turnId: turn, changeId: `chg_${turn}`, request: { edits: [append(i, content) as never] } });
			const { edit } = [...server().proposalEntries()][0]!;
			server().execute({ type: "proposal.accept", items: [{ id: edit.id, revision: edit.revision }] });
			server().execute({ type: "agent.writes", mode: "direct" });
			return edit.id;
		},
		/** Changes that the owner has kept, without edits of the table. */
		fill(count: number) {
			for (let i = 0; i < count; i++) {
				const change = { id: `old_${i}`, author: { kind: "agent", agent: bob }, turnId: "t", createdAt: 1, summary: "Old", anchors: [], status: "kept", revertible: false, seq: 0, output: "" };
				storage().putRecord("change", change.id, change as unknown as JsonValue);
			}
		},
		/** The storage as a build before the cleanup left it, opened again. */
		reopenOlder() {
			const { tidied: _tidied, ...meta } = storage().getRecord("meta", "meta") as JsonObject;
			storage().putRecord("meta", "meta", meta);
			tables.hibernate(ID);
		},
	};
}
const undoBlobs = (storage: DocumentStorage) => storage.blobKeys("page-undo:");

it("keeps 500 settled changes while the history is far from its size, and leaves versions, reverts, and proposals alone", async () => {
	const world = await start();
	const accepted = world.accept(1, "accepted", "first");
	expect(undoBlobs(world.storage())).toHaveLength(2);
	world.server().execute({ type: "version.create", versionId: "ver_named", name: "Submitted" });
	world.tables.tableAgent(ada).editRows(ID, [{ update: rowId(2), cells: { [NAME]: "agent" }, expected: { [NAME]: "n2" } }], { changeId: "chg_pending" });
	world.write(3, "pending page", "chg_page");
	world.server().execute({ type: "agent.writes", mode: "review" });
	world.server().editRows({ agent: bob, turnId: "open", changeId: "chg_open", request: { edits: [{ update: rowId(4), cells: { [NAME]: "proposed" }, expected: { [NAME]: "n4" } }] } });
	// Measured already, and nothing of the size is due.
	while (world.server().maintain());
	world.fill(LIMITS.settledChanges + 20);
	world.server().execute({ type: "change.keep", changeId: "chg_pending" });
	expect(world.server().maintain()).toBe(false);

	const settled = world.server().changes().filter((change) => change.status !== "pending");
	expect(settled).toHaveLength(LIMITS.settledChanges);
	expect(world.ids()).not.toContain(accepted);
	expect(world.ids()).not.toContain("chg_pending");
	expect(world.ids()).toContain(`old_${LIMITS.settledChanges + 19}`);
	// Of the pages, only what the pending change needs is left.
	expect(world.storage().recordIds("page-undo")).toEqual(["chg_page"]);
	expect(undoBlobs(world.storage())).toHaveLength(2);

	expect(world.server().listVersions().items.find((version) => version.id === "ver_named")).toMatchObject({ name: "Submitted" });
	expect(world.server().reads.openVersion("ver_named").rowMessages([rowId(2)])[0]!.row?.cells[NAME]).toBe("n2");
	expect(world.text(3)).toContain("pending page");
	const reverting = world.session.revertChange("chg_page");
	await pass(1_000);
	expect(await reverting).toMatchObject({ ok: true });
	expect(world.text(3)).toBe("");
	const { edit } = [...world.server().proposalEntries()][0]!;
	expect(world.server().execute({ type: "proposal.accept", items: [{ id: edit.id, revision: edit.revision }] })).toMatchObject({ left: [] });
	expect(world.server().reads.rowMessages([rowId(4)])[0]!.row?.cells[NAME]).toBe("proposed");
	expect(world.server().reads.openVersion("ver_named").rowMessages([rowId(4)])[0]!.row?.cells[NAME]).toBe("n4");
	// An edit that is sent again is still answered, and changes nothing.
	world.server().execute({ type: "agent.writes", mode: "direct" });
	expect(world.tables.tableAgent(ada).editRows(ID, [{ update: rowId(2), cells: { [NAME]: "agent" }, expected: { [NAME]: "n2" } }], { changeId: "chg_pending" })).toMatchObject({ ok: true });
});

it("cleans up once what older builds left: changes beyond the limit, and undo of changes that are gone", async () => {
	const world = await start();
	world.write(1, "still pending", "chg_page");
	world.write(2, "lost", "chg_lost");
	world.storage().deleteRecord("change", "chg_lost");
	world.fill(LIMITS.settledChanges + 5);
	expect(world.storage().recordIds("page-undo").sort()).toEqual(["chg_lost", "chg_page"]);
	world.reopenOlder();
	expect(world.ids()).toHaveLength(LIMITS.settledChanges + 1);
	expect(world.storage().recordIds("page-undo")).toEqual(["chg_page"]);
	expect(undoBlobs(world.storage())).toHaveLength(2);
	expect(world.text(2)).toContain("lost");
	const reverting = world.session.revertChange("chg_page");
	await pass(1_000);
	expect(await reverting).toMatchObject({ ok: true });
});

it("purges the page of a row that is gone for good, also when it was empty again", async () => {
	const world = await start();
	const { sourceOf } = await loadText();
	const page = world.table.openRowText(rowId(1));
	await pass(100);
	const source = sourceOf(page.doc) as ReturnType<typeof sourceOf> & { delete(at: number, length: number): void };
	page.doc.transact(() => source.insert(0, "gone soon"), page.localOrigin);
	await pass(6_000);
	page.doc.transact(() => source.delete(0, source.length), page.localOrigin);
	await pass(6_000);
	page.close();
	world.write(2, "full", "chg_full");
	world.write(3, "stays", "chg_stays");
	world.table.edit([{ op: "rows.delete", rowIds: [rowId(1), rowId(2)] }]);
	await pass(1_000);
	expect(world.storage().recordIds("page").sort()).toEqual([rowId(1), rowId(2), rowId(3)]);

	world.server().edit({ changeId: "chg_later", ops: set(rowId(4), 1, COUNT) });
	world.tables.hibernate(ID);
	// Deleted rows that can still come back keep their pages.
	while (world.server().maintain());
	expect(world.storage().recordIds("page")).toHaveLength(3);
	// A new authority measures the history at once.
	world.tables.hibernate(ID);
	const engine = world.server().reads as unknown as { trimHistory(budget: number): unknown; historyBytes(): number; deleteVersion(id: string): void; versions(): { id: string }[] };
	for (const { id } of engine.versions()) engine.deleteVersion(id);
	const trim = engine.trimHistory.bind(engine);
	engine.trimHistory = () => trim(0);
	engine.historyBytes = () => Number.MAX_SAFE_INTEGER;
	(world.server() as unknown as { maintain(): boolean }).maintain();
	expect(world.storage().recordIds("page")).toEqual([rowId(3)]);
	expect(world.text(3)).toBe("stays");
});
