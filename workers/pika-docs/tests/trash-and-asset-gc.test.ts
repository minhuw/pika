/** RFC-017 Phase 2 (Cloud Side): 30-day soft-delete Document Trash & fail-closed active-document R2 asset mark-and-sweep. */
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { latexMain } from "@pika/docs-source";
import { type DocumentSummary, newId, sha256Hex } from "@pika/documents";
import { testAnchor } from "@pika/documents/testing";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type AssetSweepResult, type DocumentStorageSummary, UNREFERENCED_ASSET_GRACE_MS } from "../src/asset-gc.ts";
import { EarliestAlarm } from "../src/earliest-alarm.ts";
import { DOCUMENT_TRASH_RETENTION_MS, type TrashedDocumentSummary } from "../src/library-do.ts";
import { assetPrefix, libraryName } from "../src/names.ts";
import { unwrap } from "../src/result.ts";
import { ada, agent, bindings, body, call, create, edit, evict, newTenant, objectOf, open, ownerOf, type, until } from "./people.ts";

const encode = (text: string) => new TextEncoder().encode(text);

async function listTrash(
	uid: string,
	path = "/documents/trash",
): Promise<{ status: number; body: { items: TrashedDocumentSummary[]; next?: string; error?: string } }> {
	const response = await call(uid, "owner", path);
	return { status: response.status, body: (await response.json()) as { items: TrashedDocumentSummary[]; next?: string; error?: string } };
}

async function doTables(uid: string, id: string): Promise<string[]> {
	return runInDurableObject(await objectOf(uid, id), (_o, state) =>
		state.storage.sql
			.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
			.toArray()
			.map((row) => row.name)
			.filter((name) => !name.startsWith("_cf") && name !== "sqlite_sequence"),
	);
}

async function storageSummaryOf(uid: string, id: string, now?: number): Promise<DocumentStorageSummary> {
	return runInDurableObject(await objectOf(uid, id), async (instance) =>
		unwrap(
			await (
				instance as unknown as { storageSummary(now?: number): Promise<import("../src/result.ts").Result<DocumentStorageSummary>> }
			).storageSummary(now),
		),
	);
}

async function sweepOf(uid: string, id: string, now?: number): Promise<AssetSweepResult> {
	return runInDurableObject(await objectOf(uid, id), async (instance) =>
		unwrap(
			await (
				instance as unknown as { sweepUnreferencedAssets(now?: number): Promise<import("../src/result.ts").Result<AssetSweepResult>> }
			).sweepUnreferencedAssets(now),
		),
	);
}

async function assetRecordIds(uid: string, id: string): Promise<string[]> {
	return runInDurableObject(await objectOf(uid, id), (_o, state) =>
		state.storage.sql
			.exec<{ id: string }>("SELECT id FROM records WHERE kind = 'asset' ORDER BY id")
			.toArray()
			.map((row) => row.id),
	);
}

describe("30-day soft-delete Document Trash", () => {
	it("soft-deletes into Trash, closes live windows, blocks access with 410, keeps content/R2, and ignores delayed library updates", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const createKey = crypto.randomUUID();
		const created = await client.create({ type: "text", title: "Roadmap 2026", idempotencyKey: createKey, source: "keep me safe" });
		const { id } = created;
		const session = await open(client, id);
		const asset = await session.assets.upload(encode("png-bytes"), "image/png");
		session.createThread(testAnchor(session.doc, "keep me"), "important note");
		await session.flush();
		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);

		const beforeTrash = Date.now();
		const delRes = await call(uid, "owner", `/documents/${id}`, { method: "DELETE" });
		expect([delRes.status, delRes.headers.get("cache-control")]).toEqual([204, "no-store"]);
		const afterTrash = Date.now();

		// Live WebSocket closes with deleted code.
		await until(() => session.connection.get().state === "rejected", "socket closed on trash");
		expect(session.connection.get().error?.code).toBe("deleted");

		// Excluded from active list, visible in Trash via BOTH routes.
		expect((await client.list()).items).toEqual([]);
		const viaPath = await listTrash(uid, "/documents/trash");
		const viaQuery = await listTrash(uid, "/documents?trashed=1");
		const viaQueryTrue = await listTrash(uid, "/documents?trashed=true");
		expect(viaPath.status).toBe(200);
		expect(viaQuery.status).toBe(200);
		expect(viaQueryTrue.status).toBe(200);
		expect(viaPath.body.items).toHaveLength(1);
		expect(viaQuery.body).toEqual(viaPath.body);
		expect(viaQueryTrue.body).toEqual(viaPath.body);

		const item = viaPath.body.items[0]!;
		expect(item.id).toBe(id);
		expect(item.title).toBe("Roadmap 2026");
		expect(item.trashedAt).toBeGreaterThanOrEqual(beforeTrash);
		expect(item.trashedAt).toBeLessThanOrEqual(afterTrash);
		expect(item.purgeAt).toBe(item.trashedAt + DOCUMENT_TRASH_RETENTION_MS);

		// Repeating soft delete is idempotent and preserves original trashedAt.
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect((await call(uid, "owner", `/documents/${id}`, { method: "DELETE" })).status).toBe(204);
		expect((await listTrash(uid)).body.items[0]!.trashedAt).toBe(item.trashedAt);

		// Owner reads/writes/assets/versions/export and agent endpoints are all blocked with 410 deleted.
		for (const [method, path, payload] of [
			["GET", `/documents/${id}`, undefined],
			["PATCH", `/documents/${id}`, JSON.stringify({ title: "Nope" })],
			["POST", `/documents/${id}/commands`, JSON.stringify({ type: "rename", title: "Nope" })],
			["GET", `/documents/${id}/versions`, undefined],
			["GET", `/documents/${id}/export?format=md`, undefined],
			["GET", `/documents/${id}/assets/${asset.id}`, undefined],
		] as const) {
			const res = await call(uid, "owner", path, {
				method,
				...(payload !== undefined && { headers: { "content-type": "application/json" }, body: payload }),
			});
			expect([res.status, ((await res.json()) as { error: string }).error], `${method} ${path}`).toEqual([410, "deleted"]);
		}
		expect((await agent(uid, ada, `/documents/${id}/read`, {})).status).toBe(410);
		expect((await edit(uid, ada, id, { op: "append", content: "x" })).status).toBe(410);
		expect((await agent(uid, ada, `/documents/${id}/comments`, {})).status).toBe(410);

		// Repeating POST /documents with same idempotencyKey while trashed refuses with 410 deleted.
		const recreate = await call(uid, "owner", "/documents", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ type: "text", title: "Roadmap 2026", idempotencyKey: createKey }),
		});
		expect([recreate.status, ((await recreate.json()) as { error: string }).error]).toEqual([410, "deleted"]);

		// Content (DocumentDO SQLite) and R2 assets stay completely intact.
		expect(await doTables(uid, id)).toContain("records");
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);

		// Delayed LibraryDO.update() CANNOT resurrect a trashed document.
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		await runInDurableObject(library, (instance) => {
			(instance as unknown as { update(summary: DocumentSummary): void }).update({ ...created, title: "Delayed Update" });
		});
		expect((await client.list()).items).toEqual([]);
		const stillTrashed = await listTrash(uid);
		expect(stillTrashed.body.items).toHaveLength(1);
		expect(stillTrashed.body.items[0]!.title).toBe("Roadmap 2026");

		// Trash query filtering and pagination work identically to active list().
		const other = await client.create({ type: "text", title: "100% Notes", idempotencyKey: crypto.randomUUID(), source: "b" });
		await call(uid, "owner", `/documents/${other.id}`, { method: "DELETE" });
		const searched = await listTrash(uid, "/documents/trash?query=0%25");
		expect(searched.body.items.map((entry) => entry.id)).toEqual([other.id]);
		const page1 = await listTrash(uid, "/documents/trash?limit=1");
		expect(page1.body.items).toHaveLength(1);
		expect(page1.body.next).toBeTruthy();
		const page2 = await listTrash(uid, `/documents/trash?limit=1&cursor=${encodeURIComponent(page1.body.next!)}`);
		expect(page2.body.items).toHaveLength(1);
		expect(page2.body.next).toBeUndefined();
		expect(new Set([page1.body.items[0]!.id, page2.body.items[0]!.id])).toEqual(new Set([id, other.id]));
	});

	it("restores a trashed document with content, versions, comments, and R2 assets 100% intact", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "initial body");
		const session = await open(client, id);
		const bytes = encode("precious-asset-bytes");
		const asset = await session.assets.upload(bytes, "image/png");
		type(session, body(session).length, " + edits");
		const thread = session.createThread(testAnchor(session.doc, "initial"), "keep this comment");
		await session.flush();
		const version = await session.createVersion("Saved before trash");

		// Move to Trash and evict DocumentDO to ensure state survives restart while trashed.
		await client.delete(id);
		await until(() => session.connection.get().state === "rejected");
		await evict(uid, id);

		// Restore from Trash.
		const restoreRes = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect(restoreRes.status).toBe(200);
		const restored = (await restoreRes.json()) as DocumentSummary;
		expect(restored.id).toBe(id);

		// Back in active list, removed from Trash.
		expect((await client.list()).items.map((doc) => doc.id)).toEqual([id]);
		expect((await listTrash(uid)).body.items).toEqual([]);

		// Content, versions, comments, and R2 assets are 100% intact.
		const reopened = await open(client, id);
		expect(body(reopened).toString()).toBe("initial body + edits");
		expect(reopened.threads.get()).toMatchObject([{ id: thread.id, messages: [{ text: "keep this comment" }] }]);
		const versions = await reopened.listVersions();
		expect(versions.items.some((v) => v.id === version.id && v.name === "Saved before trash")).toBe(true);
		expect((await reopened.assets.get(asset.id)).bytes).toEqual(bytes);

		// Restore is idempotent when the document is already active.
		const restoreAgain = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect(restoreAgain.status).toBe(200);
		expect(((await restoreAgain.json()) as DocumentSummary).id).toBe(id);

		// Restore returns 410 when row is in deleting state, and 404 after permanent purge.
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		await runInDurableObject(library, (_o, state) => {
			state.storage.sql.exec("UPDATE documents SET state = 'deleting' WHERE id = ?", id);
		});
		const whileDeleting = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect([whileDeleting.status, ((await whileDeleting.json()) as { error: string }).error]).toEqual([410, "deleted"]);

		expect((await call(uid, "owner", `/documents/${id}?permanent=1`, { method: "DELETE" })).status).toBe(204);
		const afterPurge = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect([afterPurge.status, ((await afterPurge.json()) as { error: string }).error]).toEqual([404, "not_found"]);
	});

	it("enforces permanent delete semantics (/purge vs ?permanent=1), query validation, and strict owner-only auth", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const activeDoc = await create(client, "active");
		const trashedDoc = await create(client, "to-trash");
		const directPurgeDoc = await create(client, "direct-purge");
		const activeSession = await open(client, activeDoc.id);
		const trashedSession = await open(client, trashedDoc.id);
		const directSession = await open(client, directPurgeDoc.id);
		await trashedSession.assets.upload(encode("trashed-png"), "image/png");
		await directSession.assets.upload(encode("direct-png"), "image/png");
		await activeSession.flush();

		// Invalid boolean query params return 400 invalid_request.
		const badTrashed = await call(uid, "owner", "/documents?trashed=maybe");
		expect([badTrashed.status, ((await badTrashed.json()) as { error: string }).error]).toEqual([400, "invalid_request"]);
		const badPermanent = await call(uid, "owner", `/documents/${activeDoc.id}?permanent=yes`, { method: "DELETE" });
		expect([badPermanent.status, ((await badPermanent.json()) as { error: string }).error]).toEqual([400, "invalid_request"]);

		// Non-owners (node and conversation scopes) are denied all Trash operations.
		for (const scope of ["node:node_1", "conversation:conv_1"]) {
			const qTrash = await call(uid, scope, "/documents?trashed=1");
			expect([qTrash.status, ((await qTrash.json()) as { error: string }).error], `${scope} ?trashed=1`).toEqual([403, "forbidden"]);
			for (const [method, path] of [
				["GET", "/documents/trash"],
				["DELETE", `/documents/${activeDoc.id}`],
				["DELETE", `/documents/${activeDoc.id}?permanent=1`],
				["POST", `/documents/${activeDoc.id}/restore`],
				["POST", `/documents/${activeDoc.id}/purge`],
			] as const) {
				const res = await call(uid, scope, path, { method });
				expect(res.status, `${scope} ${method} ${path}`).toBe(404);
				await res.text();
			}
		}

		// POST /documents/:id/purge rejects an active doc with 409 conflict and leaves it untouched.
		const conflictPurge = await call(uid, "owner", `/documents/${activeDoc.id}/purge`, { method: "POST" });
		expect([conflictPurge.status, ((await conflictPurge.json()) as { error: string }).error]).toEqual([409, "conflict"]);
		expect((await client.get(activeDoc.id)).id).toBe(activeDoc.id);

		// Move trashedDoc to Trash, then POST /documents/:id/purge wipes SQLite + R2 and returns 404 thereafter.
		await client.delete(trashedDoc.id);
		const purgeTrashed = await call(uid, "owner", `/documents/${trashedDoc.id}/purge`, { method: "POST" });
		expect([purgeTrashed.status, purgeTrashed.headers.get("cache-control")]).toEqual([204, "no-store"]);
		expect(await doTables(uid, trashedDoc.id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, trashedDoc.id) })).objects).toEqual([]);
		await expect(client.get(trashedDoc.id)).rejects.toMatchObject({ code: "not_found" });
		// Purging a non-existent doc via /purge returns 404.
		expect((await call(uid, "owner", `/documents/${trashedDoc.id}/purge`, { method: "POST" })).status).toBe(404);

		// DELETE /documents/:id?permanent=1 purges an active doc directly (204), wiping SQLite + R2.
		const permActive = await call(uid, "owner", `/documents/${directPurgeDoc.id}?permanent=1`, { method: "DELETE" });
		expect([permActive.status, permActive.headers.get("cache-control")]).toEqual([204, "no-store"]);
		expect(await doTables(uid, directPurgeDoc.id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, directPurgeDoc.id) })).objects).toEqual([]);
		await expect(client.get(directPurgeDoc.id)).rejects.toMatchObject({ code: "not_found" });
	});

	it("requires matching expectedTrashedAt on POST /purge (409 on stale, 204 on match) and keeps empty-body callers working", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const created = await create(client, "old body");
		const purge = (body?: string) =>
			call(uid, "owner", `/documents/${created.id}/purge`, {
				method: "POST",
				...(body !== undefined && { headers: { "content-type": "application/json" }, body }),
			});

		await client.delete(created.id);
		const first = (await listTrash(uid)).body.items[0]!;
		// Invalid values are rejected before touching the row.
		const invalid = await purge(JSON.stringify({ expectedTrashedAt: "soon" }));
		expect([invalid.status, ((await invalid.json()) as { error: string }).error]).toEqual([400, "invalid_request"]);

		// Another tab restores, renames, and re-trashes the same id: its new trashedAt no longer matches the old dialog.
		await call(uid, "owner", `/documents/${created.id}/restore`, { method: "POST" });
		await call(uid, "owner", `/documents/${created.id}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ title: "brand new body" }),
		});
		await until(async () => (await client.list()).items.find((item) => item.id === created.id)?.title === "brand new body", "rename in library");
		await client.delete(created.id);
		const second = (await listTrash(uid)).body.items[0]!;
		expect(second.trashedAt).not.toBe(first.trashedAt);
		expect(second.title).toBe("brand new body");

		const stale = await purge(JSON.stringify({ expectedTrashedAt: first.trashedAt }));
		expect([stale.status, ((await stale.json()) as { error: string }).error]).toEqual([409, "conflict"]);
		// Nothing was purged by the stale attempt.
		expect((await listTrash(uid)).body.items.map((item) => item.id)).toEqual([created.id]);

		const matched = await purge(JSON.stringify({ expectedTrashedAt: second.trashedAt }));
		expect(matched.status).toBe(204);
		expect((await listTrash(uid)).body.items).toEqual([]);
		await expect(client.get(created.id)).rejects.toMatchObject({ code: "not_found" });

		// Backwards compatibility: an empty body still purges without an expectedTrashedAt.
		const legacyDoc = await create(client, "legacy purge");
		await client.delete(legacyDoc.id);
		expect((await call(uid, "owner", `/documents/${legacyDoc.id}/purge`, { method: "POST" })).status).toBe(204);
		expect((await call(uid, "owner", `/documents/${legacyDoc.id}/purge`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
	});

	it("auto-purges expired (>30d) trashed documents in LibraryDO.alarm() while preserving <30d trashed docs and rescheduling alarm", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const expiredDoc = await create(client, "expired content");
		const recentDoc = await create(client, "recent content");
		const s1 = await open(client, expiredDoc.id);
		const s2 = await open(client, recentDoc.id);
		const recentAssetBytes = encode("recent-asset-png");
		await s1.assets.upload(encode("expired-asset-png"), "image/png");
		const recentAsset = await s2.assets.upload(recentAssetBytes, "image/png");
		await s1.flush();
		await s2.flush();

		await client.delete(expiredDoc.id);
		await client.delete(recentDoc.id);

		const now = Date.now();
		const expiredTrashedAt = now - DOCUMENT_TRASH_RETENTION_MS - 1_000;
		const recentTrashedAt = now - 10 * 24 * 60 * 60 * 1000;
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		await runInDurableObject(library, async (_o, state) => {
			state.storage.sql.exec(
				"UPDATE documents SET trashed_at = ?, changed_at = ? WHERE id = ?",
				expiredTrashedAt,
				expiredTrashedAt,
				expiredDoc.id,
			);
			state.storage.sql.exec(
				"UPDATE documents SET trashed_at = ?, changed_at = ? WHERE id = ?",
				recentTrashedAt,
				recentTrashedAt,
				recentDoc.id,
			);
			await state.storage.setAlarm(now + 1_000);
		});

		expect(await runDurableObjectAlarm(library)).toBe(true);

		// Expired doc is completely purged (SQLite + R2 + catalog gone -> 404).
		expect(await doTables(uid, expiredDoc.id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, expiredDoc.id) })).objects).toEqual([]);
		await expect(client.get(expiredDoc.id)).rejects.toMatchObject({ code: "not_found" });

		// Recent (<30d) trashed doc stays intact in Trash and alarm is rescheduled for its exact purgeAt.
		const trash = await listTrash(uid);
		expect(trash.body.items.map((entry) => entry.id)).toEqual([recentDoc.id]);
		expect(trash.body.items[0]!.purgeAt).toBe(recentTrashedAt + DOCUMENT_TRASH_RETENTION_MS);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, recentDoc.id) })).objects).toHaveLength(1);

		const nextAlarm = await runInDurableObject(library, (_o, state) => state.storage.getAlarm());
		expect(nextAlarm).toBe(recentTrashedAt + DOCUMENT_TRASH_RETENTION_MS);

		// Recent doc can still be restored cleanly with full content and asset.
		expect((await call(uid, "owner", `/documents/${recentDoc.id}/restore`, { method: "POST" })).status).toBe(200);
		const restored = await open(client, recentDoc.id);
		expect(body(restored).toString()).toBe("recent content");
		expect((await restored.assets.get(recentAsset.id)).bytes).toEqual(recentAssetBytes);
	});
});

	it("never expires a restoring row whose DocumentDO reply was lost, and converges on alarm", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "restore me");
		const session = await open(client, id);
		const asset = await session.assets.upload(encode("restore-png"), "image/png");
		await session.flush();
		await client.delete(id);
		await until(() => session.connection.get().state === "rejected", "trashed");

		// Simulate markRestored committing on DocumentDO while its reply (and
		// the LibraryDO state advance) was lost: DocumentDO is active again,
		// LibraryDO still believes the row is trashed and past expiry.
		const docObj = await objectOf(uid, id);
		await runInDurableObject(docObj, async (instance) => {
			unwrap(await (instance as unknown as { markRestored(): Promise<import("../src/result.ts").Result<DocumentSummary>> }).markRestored());
		});
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		const pastExpiry = Date.now() - DOCUMENT_TRASH_RETENTION_MS - 1_000;
		await runInDurableObject(library, async (_o, state) => {
			state.storage.sql.exec(
				"UPDATE documents SET state = 'restoring', trashed_at = ?, transition_at = ?, changed_at = ? WHERE id = ?",
				pastExpiry,
				pastExpiry,
				pastExpiry,
				id,
			);
			await state.storage.setAlarm(Date.now() + 1_000);
		});

		// The document accepts edits by ID (DocumentDO is active) — the alarm
		// must NOT purge it: `restoring` rows are excluded from expiry purge
		// and reconcile to `ready` instead.
		expect((await call(uid, "owner", `/documents/${id}`)).status).toBe(200);
		expect(await runDurableObjectAlarm(library)).toBe(true);
		const row = await runInDurableObject(library, (_o, state) =>
			state.storage.sql.exec<{ state: string }>("SELECT state FROM documents WHERE id = ?", id).one(),
		);
		expect(row.state).toBe("ready");
		expect((await client.list()).items.map((d) => d.id)).toEqual([id]);
		expect((await listTrash(uid)).body.items).toEqual([]);
		const reopened = await open(client, id);
		expect(body(reopened).toString()).toBe("restore me");
		expect((await reopened.assets.get(asset.id)).bytes).toEqual(encode("restore-png"));
	});

	it("converges an interrupted trashing row on alarm and ignores delayed library updates while trashing", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const created = await create(client, "trash me later");
		const { id } = created;
		const session = await open(client, id);
		await session.flush();

		// Simulate a crash after LibraryDO fenced `trashing` but before
		// markTrashed reached DocumentDO.
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		const now = Date.now();
		await runInDurableObject(library, async (_o, state) => {
			state.storage.sql.exec(
				"UPDATE documents SET state = 'trashing', trashed_at = ?, transition_at = ?, changed_at = ? WHERE id = ?",
				now,
				now,
				now,
				id,
			);
			await state.storage.setAlarm(now + 1_000);
		});

		// A delayed summary update must not resurrect the row to `ready`.
		await runInDurableObject(library, (instance) => {
			(instance as unknown as { update(summary: DocumentSummary): void }).update({ ...created, title: "Delayed" });
		});
		const fenced = await runInDurableObject(library, (_o, state) =>
			state.storage.sql.exec<{ state: string }>("SELECT state FROM documents WHERE id = ?", id).one(),
		);
		expect(fenced.state).toBe("trashing");

		// Alarm settles the transition: DocumentDO marked trashed, row `trashed`.
		expect(await runDurableObjectAlarm(library)).toBe(true);
		const settled = await runInDurableObject(library, (_o, state) =>
			state.storage.sql.exec<{ state: string; trashed_at: number }>("SELECT state, trashed_at FROM documents WHERE id = ?", id).one(),
		);
		expect(settled.state).toBe("trashed");
		expect(settled.trashed_at).toBe(now);
		const docObj = await objectOf(uid, id);
		const marked = await runInDurableObject(docObj, (_o, state) =>
			state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'trashed'").toArray(),
		);
		expect(marked).toHaveLength(1);
		expect((await call(uid, "owner", `/documents/${id}`)).status).toBe(410);
		expect((await listTrash(uid)).body.items.map((d) => d.id)).toEqual([id]);
	});

describe("active-document R2 asset mark-and-sweep", () => {
	it("preserves live, split-after-eviction, version-only, comment, and proposal assets while reclaiming >24h orphans and freeing re-upload", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "Start: ");
		const session = await open(client, id);

		const liveAsset = await session.assets.upload(encode("live-png-1"), "image/png");
		const splitAsset = await session.assets.upload(encode("split-png-2"), "image/png");
		const versionAsset = await session.assets.upload(encode("version-png-3"), "image/png");
		const commentAsset = await session.assets.upload(encode("comment-png-4"), "image/png");
		const proposalAsset = await session.assets.upload(encode("proposal-png-5"), "image/png");
		const orphanBytes = encode("orphan-png-6");
		const orphanAsset = await session.assets.upload(orphanBytes, "image/png");
		const recentOrphanAsset = await session.assets.upload(encode("recent-orphan-7"), "image/png");

		// 1. Live reference + version-only reference (will be removed from live after snapshot).
		type(session, body(session).length, `live=${liveAsset.id} ver=${versionAsset.id} `);
		await session.flush();
		await session.createVersion("Has versionAsset");

		// Remove versionAsset from live doc, then compact `base` and clear `log` so ONLY `version:*` holds versionAsset!
		const fullText = body(session).toString();
		const verIdx = fullText.indexOf(`ver=${versionAsset.id}`);
		session.doc.transact(() => body(session).delete(verIdx, `ver=${versionAsset.id}`.length), session.localOrigin);
		await session.flush();
		const compactedBase = Y.encodeStateAsUpdate(session.doc);
		await runInDurableObject(await objectOf(uid, id), (_o, state) => {
			state.storage.sql.exec("DELETE FROM blobs WHERE key = 'base'");
			state.storage.sql.exec("INSERT INTO blobs (key, part, bytes) VALUES ('base', 0, ?)", compactedBase.buffer);
			state.storage.sql.exec("DELETE FROM log");
		});
		await evict(uid, id);
		const reopenedForEdits = await open(client, id);

		// 2. Insert splitAsset in two separate Yjs transactions (32 chars + 32 chars) AFTER compaction,
		// so neither `base` nor any individual `log` row has all 64 hex chars — only reconstructed `liveYDoc` does!
		type(reopenedForEdits, body(reopenedForEdits).length, "split=");
		await reopenedForEdits.flush();
		type(reopenedForEdits, body(reopenedForEdits).length, splitAsset.id.slice(0, 32));
		await reopenedForEdits.flush();
		type(reopenedForEdits, body(reopenedForEdits).length, splitAsset.id.slice(32));
		await reopenedForEdits.flush();

		// 3. Reference commentAsset only in a comment thread.
		reopenedForEdits.createThread(testAnchor(reopenedForEdits.doc, "Start:"), `See attachment ${commentAsset.id}`);
		await reopenedForEdits.flush();

		// 4. Reference proposalAsset ONLY inside an open Review proposal (not in live doc).
		await reopenedForEdits.review!.setMode("review");
		const proposed = await edit(uid, ada, id, { op: "append", content: `\nproposed=${proposalAsset.id}` });
		expect(proposed.status).toBe(200);
		expect(proposed.body).toMatchObject({ proposed: true });

		// Evict DO so asset GC must reconstruct liveYDoc from `base` + `log` on wakeup.
		await evict(uid, id);

		// Determine actual uploadedAt baseline for our assets and set recentOrphanAsset 12h newer than the rest.
		const baseNow = Date.now();
		const futureNow = baseNow + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		const recentUploadedAt = futureNow - 12 * 60 * 60 * 1000;
		await runInDurableObject(await objectOf(uid, id), (_o, state) => {
			const row = state.storage.sql
				.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'asset' AND id = ?", recentOrphanAsset.id)
				.one();
			const parsed = JSON.parse(row.value) as Record<string, unknown>;
			state.storage.sql.exec(
				"UPDATE records SET value = ? WHERE kind = 'asset' AND id = ?",
				JSON.stringify({ ...parsed, uploadedAt: recentUploadedAt }),
				recentOrphanAsset.id,
			);
		});

		// Verify read-only storageSummary() accurately classifies all 7 R2 assets before sweeping.
		const summaryBefore = await storageSummaryOf(uid, id, futureNow);
		expect(summaryBefore).toEqual({
			totalAssets: 7,
			totalBytes:
				liveAsset.size +
				splitAsset.size +
				versionAsset.size +
				commentAsset.size +
				proposalAsset.size +
				orphanAsset.size +
				recentOrphanAsset.size,
			referencedAssets: 5,
			referencedBytes: liveAsset.size + splitAsset.size + versionAsset.size + commentAsset.size + proposalAsset.size,
			unreferencedRecentAssets: 1,
			unreferencedRecentBytes: recentOrphanAsset.size,
			reclaimableAssets: 1,
			reclaimableBytes: orphanAsset.size,
		});

		// Exact 24h boundary check: at uploadedAt + UNREFERENCED_ASSET_GRACE_MS, orphanAsset is still preserved!
		const orphanUploadedAt = await runInDurableObject(await objectOf(uid, id), (_o, state) => {
			const row = state.storage.sql
				.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'asset' AND id = ?", orphanAsset.id)
				.one();
			return (JSON.parse(row.value) as { uploadedAt: number }).uploadedAt;
		});
		const exactBoundary = orphanUploadedAt + UNREFERENCED_ASSET_GRACE_MS;
		const atBoundary = await sweepOf(uid, id, exactBoundary);
		expect(atBoundary.deletedAssetIds).toEqual([]);
		expect(atBoundary.preservedRecentCount).toBe(2);
		expect(atBoundary.nextEligibleAt).toBe(exactBoundary + 1);

		// Sweep past 24h via DocumentDO.alarm() (advancing Date.now inside DO).
		const docObj = await objectOf(uid, id);
		const prefix = await assetPrefix(uid, id);
		await runInDurableObject(docObj, async (instance, state) => {
			const realNow = Date.now;
			state.storage.sql.exec(
				"INSERT INTO records (kind, id, value) VALUES ('host', 'asset-gc-at', ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value",
				JSON.stringify(futureNow - 1),
			);
			Date.now = () => futureNow;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = realNow;
			}
		});

		// Exactly orphanAsset is deleted from both R2 and SQLite records; all 5 referenced + 1 recent orphan survive!
		const remainingR2 = (await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length)).sort();
		expect(remainingR2).toEqual(
			[liveAsset.id, splitAsset.id, versionAsset.id, commentAsset.id, proposalAsset.id, recentOrphanAsset.id].sort(),
		);
		expect(await assetRecordIds(uid, id)).toEqual(remainingR2);

		// Alarm is rescheduled for recentOrphanAsset's expiry.
		const nextGcAt = await runInDurableObject(docObj, (_o, state) => {
			const row = state.storage.sql
				.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'")
				.toArray()[0];
			return row ? (JSON.parse(row.value) as number) : undefined;
		});
		expect(nextGcAt).toBe(recentUploadedAt + UNREFERENCED_ASSET_GRACE_MS + 1);

		// Deleted orphan returns 404, AND re-uploading identical bytes succeeds cleanly (quota freed + R2 written fresh).
		const reopened = await open(client, id);
		await expect(reopened.assets.get(orphanAsset.id)).rejects.toMatchObject({ code: "not_found" });
		const reuploaded = await reopened.assets.upload(orphanBytes, "image/png");
		expect(reuploaded).toEqual({ id: await sha256Hex(orphanBytes), mimeType: "image/png", size: orphanBytes.byteLength });
		expect((await reopened.assets.get(orphanAsset.id)).bytes).toEqual(orphanBytes);
	});

	it("preserves live-referenced assets in `slides` and `web` documents while reclaiming >24h orphans", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;

		// Web document referencing an uploaded asset via `add_image` (stored in `assets` Y.Map root).
		const webDoc = await client.create({ type: "web", title: "Landing", idempotencyKey: crypto.randomUUID(), source: "<h1>Hello</h1>" });
		const webSession = await open(client, webDoc.id);
		const webImg = await webSession.assets.upload(encode("web-hero-png"), "image/png");
		const webOrphan = await webSession.assets.upload(encode("web-unused-png"), "image/png");
		const webEdit = await edit(uid, ada, webDoc.id, {
			op: "add_image",
			name: "hero.png",
			asset: webImg.id,
			mimeType: webImg.mimeType,
			size: webImg.size,
		});
		expect(webEdit.status, JSON.stringify(webEdit.body)).toBe(200);
		const webSweep = await sweepOf(uid, webDoc.id, futureNow);
		expect(webSweep.referencedCount).toBe(1);
		expect(webSweep.deletedAssetIds).toEqual([webOrphan.id]);

		// Slides document referencing an uploaded image via slide image placeholder.
		const slidesDoc = await client.create({ type: "slides", title: "Deck", idempotencyKey: crypto.randomUUID() });
		const slidesSession = await open(client, slidesDoc.id);
		const slideImg = await slidesSession.assets.upload(encode("slide-photo-png"), "image/png");
		const slideOrphan = await slidesSession.assets.upload(encode("slide-unused-png"), "image/png");
		const slideEdit = await edit(uid, ada, slidesDoc.id, {
			op: "add_slide",
			layout: "image",
			content: { title: "Photo", body: "Caption", image: slideImg.id },
		});
		expect(slideEdit.status, JSON.stringify(slideEdit.body)).toBe(200);
		const slidesSweep = await sweepOf(uid, slidesDoc.id, futureNow);
		expect(slidesSweep.referencedCount).toBe(1);
		expect(slidesSweep.deletedAssetIds).toEqual([slideOrphan.id]);
	});

	it("preserves assets referenced in table `file` columns and row pages, while reclaiming unreferenced table assets", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await client.create({ type: "table", title: "Assets Table", idempotencyKey: crypto.randomUUID() });
		const session = await open(client, id);
		const table = session.table!;
		await until(() => table.schema.get() !== undefined, "schema loaded");

		const cellFile = await session.assets.upload(encode("table-cell-file"), "application/pdf");
		const pageFile = await session.assets.upload(encode("row-page-image"), "image/png");
		const orphanFile = await session.assets.upload(encode("table-orphan-file"), "image/png");

		const fileColId = newId("col");
		const rowId = "row_files_1";
		table.edit([
			{ op: "column.add", column: { id: fileColId, name: "Attachments", type: "file", options: {} } },
			{
				op: "rows.insert",
				rows: [
					{
						rowId,
						cells: {
							[table.schema.get()!.primaryColumnId]: "Doc row",
							[fileColId]: [{ id: cellFile.id, name: "spec.pdf", mimeType: "application/pdf", size: cellFile.size }],
						},
					},
				],
				place: { after: null, before: null },
			},
		]);
		await session.flush();

		// Reference pageFile inside the row's Yjs text page.
		const page = table.openRowText(rowId);
		await until(() => page.connection.get().state === "live", "row page live");
		page.doc.transact(() => page.doc.getText("body").insert(0, `image:${pageFile.id}`), page.localOrigin);
		await until(() => page.connection.get().unsavedUpdates === 0, "row page persisted");
		page.close();

		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		const sweep = await sweepOf(uid, id, futureNow);
		expect(sweep.scannedR2Objects).toBe(3);
		expect(sweep.referencedCount).toBe(2);
		expect(sweep.preservedRecentCount).toBe(0);
		expect(sweep.deletedAssetIds).toEqual([orphanFile.id]);
		expect(sweep.reclaimedBytes).toBe(orphanFile.size);

		const prefix = await assetPrefix(uid, id);
		const remaining = (await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length)).sort();
		expect(remaining).toEqual([cellFile.id, pageFile.id].sort());
	});

	it("never touches compiled `<prefix>output` R2 objects even when >24h old", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await client.create({ type: "latex", title: "Thesis", idempotencyKey: crypto.randomUUID() });
		const session = await open(client, id);

		await session.output!.save(encode("%PDF-1.7 compiled"));
		const orphan = await session.assets.upload(encode("orphan-figure"), "image/png");

		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length)).sort()).toEqual(
			[orphan.id, "output"].sort(),
		);

		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		const summary = await storageSummaryOf(uid, id, futureNow);
		expect(summary).toEqual({
			totalAssets: 1,
			totalBytes: orphan.size,
			referencedAssets: 0,
			referencedBytes: 0,
			unreferencedRecentAssets: 0,
			unreferencedRecentBytes: 0,
			reclaimableAssets: 1,
			reclaimableBytes: orphan.size,
		});

		const sweep = await sweepOf(uid, id, futureNow);
		expect(sweep.deletedAssetIds).toEqual([orphan.id]);

		// `<prefix>output` is still present and readable.
		const remainingKeys = (await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length));
		expect(remainingKeys).toEqual(["output"]);
		expect(new TextDecoder().decode(await session.output!.load())).toBe("%PDF-1.7 compiled");
	});

	it("fails closed with ZERO deletions when scanning encounters a corrupt version blob", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "safe");
		const session = await open(client, id);
		const orphan = await session.assets.upload(encode("would-be-orphan"), "image/png");
		await session.createVersion("v1");
		await session.flush();

		// Corrupt the version:* blob so Y.applyUpdate throws during mark-and-sweep.
		const docObj = await objectOf(uid, id);
		await runInDurableObject(docObj, (_o, state) => {
			const verBlob = state.storage.sql.exec<{ key: string }>("SELECT key FROM blobs WHERE key LIKE 'version:%' LIMIT 1").one();
			state.storage.sql.exec(
				"UPDATE blobs SET bytes = ? WHERE key = ? AND part = 0",
				new Uint8Array([0xff, 0xff, 0xff, 0xff]).buffer,
				verBlob.key,
			);
		});

		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		await expect(sweepOf(uid, id, futureNow)).rejects.toThrow();

		// Also verify alarm() catches the error, logs/re-arms retry, and deletes ZERO objects and ZERO SQLite asset records.
		await runInDurableObject(docObj, async (instance, state) => {
			const realNow = Date.now;
			state.storage.sql.exec(
				"INSERT INTO records (kind, id, value) VALUES ('host', 'asset-gc-at', ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value",
				JSON.stringify(futureNow - 1),
			);
			Date.now = () => futureNow;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = realNow;
			}
		});

		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length))).toEqual([orphan.id]);
		expect(await assetRecordIds(uid, id)).toEqual([orphan.id]);
		const retryAt = await runInDurableObject(docObj, (_o, state) => {
			const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").one();
			return JSON.parse(row.value) as number;
		});
		expect(retryAt).toBeGreaterThan(futureNow);
	});

	it("preserves an asset referenced only by the applied state of a split-ID replace_text proposal past 24h", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await client.create({ type: "latex", title: "Paper", idempotencyKey: crypto.randomUUID() });
		const session = await open(client, id);
		const assetBytes = encode("split-id-proposal-png");
		const asset = await session.assets.upload(assetBytes, "image/png");
		const firstHalf = asset.id.slice(0, 32);
		const secondHalf = asset.id.slice(32);
		const mainText = () => latexMain(session.doc)!.text!.toString();

		// Live main file ends with the first half of the asset id inside an
		// \\includegraphics path; the second half is contributed solely by the
		// open Review proposal below. The stored Yjs patch bytes contain just
		// the suffix — only the applied state forms the full 64-hex id.
		const filler = "filler ".repeat(420);
		const put = await edit(uid, ada, id, {
			op: "replace",
			address: "main.tex",
			expected: "\\end{document}",
			content: filler + "\\includegraphics{figures/" + firstHalf + "} " + filler + "\n\\end{document}",
		});
		expect(put.status, JSON.stringify(put.body)).toBe(200);
		await session.flush();
		await session.review!.setMode("review");
		const proposed = await edit(uid, ada, id, {
			op: "insert",
			address: "main.tex",
			after: firstHalf,
			content: secondHalf,
		});
		expect(proposed.status, JSON.stringify(proposed.body)).toBe(200);
		expect(proposed.body).toMatchObject({ proposed: true });
		await until(() => session.review!.entries.get().length === 1, "proposal visible");
		const proposal = session.review!.entries.get()[0]!.edit;
		expect(mainText()).toContain(firstHalf);
		expect(mainText()).not.toContain(secondHalf);

		// Past the 24h grace the sweep must preserve the image: the applied
		// proposal state references the full asset id.
		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		// Isolation: the stored Yjs patch bytes alone never contain the full
		// asset id; only the applied proposal state does.
		const patchHasFull = await runInDurableObject(await objectOf(uid, id), (_o, state) => {
			const sql = state.storage.sql;
			const keys = sql.exec<{ key: string }>("SELECT DISTINCT key FROM blobs WHERE key LIKE 'proposal%' ORDER BY key").toArray().map((r) => r.key);
			const dec = new TextDecoder("latin1");
			return keys.some((k) => {
				const parts = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM blobs WHERE key = ? ORDER BY part", k).toArray();
				const all = parts.map((r) => dec.decode(new Uint8Array(r.bytes))).join("");
				return all.includes(asset.id);
			});
		});
		expect(patchHasFull, 'patch keys with full id').toBe(false);
		const summary = await storageSummaryOf(uid, id, futureNow);
		expect(summary.referencedAssets).toBe(1);
		expect(summary.reclaimableAssets).toBe(0);
		const sweep = await sweepOf(uid, id, futureNow);
		expect(sweep.deletedAssetIds).toEqual([]);
		expect(sweep.referencedCount).toBe(1);
		expect(await assetRecordIds(uid, id)).toEqual([asset.id]);
		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length))).toEqual([asset.id]);

		// Accepting the proposal yields a working image whose bytes survive.
		const decided = await session.review!.decide("accept", [{ id: proposal.id, revision: proposal.revision }]);
		expect(decided.left).toEqual([]);
		await until(() => mainText().includes(asset.id), "proposal applied");
		expect((await session.assets.get(asset.id)).bytes).toEqual(assetBytes);
	});

	it("waits twice as long after each failed sweep, at most a day, and starts again after an upload or a sweep that worked", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "safe");
		const session = await open(client, id);
		await session.assets.upload(encode("orphan"), "image/png");
		await session.createVersion("v1");
		await session.flush();
		const object = await objectOf(uid, id);
		const host = (key: string) =>
			runInDurableObject(object, (_o, state) => {
				const [row] = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = ?", key).toArray();
				return row && (JSON.parse(row.value) as number);
			});
		const put = (key: string, value: number) =>
			runInDurableObject(object, (_o, state) => {
				state.storage.sql.exec("INSERT INTO records (kind, id, value) VALUES ('host', ?, ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
			});
		/** Runs the alarm at `at`, and returns how long after it the next sweep is due. */
		const alarmAt = (at: number) =>
			runInDurableObject(object, async (instance) => {
				const realNow = Date.now;
				Date.now = () => at;
				try {
					await (instance as unknown as { alarm(): Promise<void> }).alarm();
				} finally {
					Date.now = realNow;
				}
			}).then(async () => ((await host("asset-gc-at")) ?? Number.NaN) - at);
		const [good] = await runInDurableObject(object, (_o, state) => {
			const rows = state.storage.sql.exec<{ key: string; bytes: ArrayBuffer }>("SELECT key, bytes FROM blobs WHERE key LIKE 'version:%' LIMIT 1").toArray();
			state.storage.sql.exec("UPDATE blobs SET bytes = ? WHERE key = ?", new Uint8Array([0xff, 0xff, 0xff, 0xff]).buffer, rows[0]!.key);
			return rows;
		});

		let at = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		await put("asset-gc-at", at);
		const waits: number[] = [];
		for (let i = 0; i < 4; i++) {
			waits.push(await alarmAt(at));
			// Another alarm in between does not try again.
			expect(await alarmAt(at + 1)).toBe(waits.at(-1)! - 1);
			at += waits.at(-1)!;
		}
		expect(waits).toEqual([60_000, 120_000, 240_000, 480_000]);
		await put("asset-gc-failures", 5_000);
		expect(await alarmAt(at)).toBe(24 * 60 * 60_000);

		// A new file can be what was missing.
		await (await open(ownerOf(uid), id)).assets.upload(encode("another"), "image/png");
		expect(await host("asset-gc-failures")).toBeUndefined();
		at += 24 * 60 * 60_000;
		await put("asset-gc-at", at);
		expect(await alarmAt(at)).toBe(60_000);

		await runInDurableObject(object, (_o, state) => {
			state.storage.sql.exec("UPDATE blobs SET bytes = ? WHERE key = ?", good!.bytes, good!.key);
		});
		await alarmAt(at + 60_000);
		expect([await host("asset-gc-failures"), await host("asset-gc-at"), await assetRecordIds(uid, id)]).toEqual([undefined, undefined, []]);
	});

	it("finds the first file of a document again when the object stopped right after storing it", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "no files yet");
		const object = await objectOf(uid, id);
		const before = Date.now();
		const planned = await runInDurableObject(object, async (instance, state) => {
			const target = instance as unknown as { env: Record<string, unknown>; putAsset(id: undefined, bytes: Uint8Array, mimeType: string): Promise<unknown> };
			const { env } = target;
			let seen: { at: number; alarm: number | null } | undefined;
			const assets = {
				put: async (...args: Parameters<R2Bucket["put"]>) => {
					const { value } = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").one();
					seen = { at: JSON.parse(value) as number, alarm: await state.storage.getAlarm() };
					await bindings.DOCUMENT_ASSETS.put(...args);
					throw new Error("stopped");
				},
			};
			target.env = { ...env, DOCUMENT_ASSETS: assets };
			try {
				await expect(target.putAsset(undefined, encode("first"), "image/png")).rejects.toThrow("stopped");
			} finally {
				target.env = env;
			}
			return seen;
		});
		expect(planned!.at).toBeGreaterThan(before + UNREFERENCED_ASSET_GRACE_MS);
		expect(planned!.alarm).toBeLessThanOrEqual(planned!.at);
		const prefix = await assetPrefix(uid, id);
		expect(await assetRecordIds(uid, id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);

		await evict(uid, id);
		await runInDurableObject(await objectOf(uid, id), async (instance) => {
			const realNow = Date.now;
			Date.now = () => planned!.at + 60_000;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = realNow;
			}
		});
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toEqual([]);
	});

	it("keeps the plan of a file that is stored while an earlier sweep still deletes others", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "text");
		await (await open(client, id)).assets.upload(encode("orphan"), "image/png");
		const planned = await runInDurableObject(await objectOf(uid, id), async (instance, state) => {
			const target = instance as unknown as {
				env: Record<string, unknown>;
				putAsset(id: undefined, bytes: Uint8Array, mimeType: string): Promise<unknown>;
				sweepUnreferencedAssets(now: number): Promise<unknown>;
			};
			const { env } = target;
			const real = bindings.DOCUMENT_ASSETS;
			let stopped: unknown;
			target.env = {
				...env,
				DOCUMENT_ASSETS: {
					list: (options: R2ListOptions) => real.list(options),
					put: async (key: string, bytes: Uint8Array) => {
						await real.put(key, bytes);
						throw new Error("stopped");
					},
					delete: async (keys: string[]) => {
						stopped = await target.putAsset(undefined, encode("meanwhile"), "image/png").catch((error: unknown) => error);
						await real.delete(keys);
					},
				},
			};
			try {
				await target.sweepUnreferencedAssets(Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000);
			} finally {
				target.env = env;
			}
			expect(String(stopped)).toContain("stopped");
			return state.storage.sql.exec("SELECT 1 FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").toArray().length;
		});
		expect(planned).toBe(1);
		expect(await assetRecordIds(uid, id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix: await assetPrefix(uid, id) })).objects).toHaveLength(1);
	});

	it("plans another sweep when one ends while a file is on its way to R2, whose answer then gets lost", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "text");
		const prefix = await assetPrefix(uid, id);
		const result = await runInDurableObject(await objectOf(uid, id), async (instance, state) => {
			const target = instance as unknown as {
				env: Record<string, unknown>;
				alarm(): Promise<void>;
				putAsset(id: undefined, bytes: Uint8Array, mimeType: string): Promise<unknown>;
			};
			const planned = () => {
				const [row] = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").toArray();
				return row && (JSON.parse(row.value) as number);
			};
			const { env } = target;
			const realNow = Date.now;
			let sweptAt = 0;
			target.env = {
				...env,
				DOCUMENT_ASSETS: {
					list: (options: R2ListOptions) => bindings.DOCUMENT_ASSETS.list(options),
					put: async (key: string, bytes: Uint8Array) => {
						// The alarm of the plan comes, and is used up, before R2 has the file.
						sweptAt = planned()! + 1;
						await state.storage.deleteAlarm();
						Date.now = () => sweptAt;
						try {
							await target.alarm();
						} finally {
							Date.now = realNow;
						}
						await bindings.DOCUMENT_ASSETS.put(key, bytes);
						throw new Error("the answer got lost");
					},
				},
			};
			try {
				await expect(target.putAsset(undefined, encode("on its way"), "image/png")).rejects.toThrow("the answer got lost");
			} finally {
				target.env = env;
			}
			return { sweptAt, at: planned(), alarm: await state.storage.getAlarm() };
		});
		expect(result.at).toBe(result.sweptAt + UNREFERENCED_ASSET_GRACE_MS + 1);
		expect(result.alarm).not.toBeNull();
		expect(result.alarm).toBeLessThanOrEqual(result.at!);
		expect(await assetRecordIds(uid, id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);

		await evict(uid, id);
		await runInDurableObject(await objectOf(uid, id), async (instance, state) => {
			const realNow = Date.now;
			Date.now = () => result.at! + 1;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = realNow;
			}
			// Nothing is on its way any more, so nothing is planned.
			expect(state.storage.sql.exec("SELECT 1 FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").toArray()).toEqual([]);
		});
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toEqual([]);
	});

	it("plans another sweep when a file on its way at the start is missing in the list, and its upload failed before the list was read", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "text");
		const prefix = await assetPrefix(uid, id);
		const result = await runInDurableObject(await objectOf(uid, id), async (instance, state) => {
			const target = instance as unknown as {
				env: Record<string, unknown>;
				alarm(): Promise<void>;
				putAsset(id: undefined, bytes: Uint8Array, mimeType: string): Promise<unknown>;
			};
			const planned = () => {
				const [row] = state.storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").toArray();
				return row && (JSON.parse(row.value) as number);
			};
			const gate = () => {
				let open!: () => void;
				const opened = new Promise<void>((resolve) => (open = resolve));
				return { open, opened };
			};
			const [putStarted, listTaken, uploadFailed] = [gate(), gate(), gate()];
			const { env } = target;
			const realNow = Date.now;
			let listed: number | undefined;
			target.env = {
				...env,
				DOCUMENT_ASSETS: {
					list: async (options: R2ListOptions) => {
						const taken = await bindings.DOCUMENT_ASSETS.list(options);
						listed = taken.objects.length;
						listTaken.open();
						await uploadFailed.opened;
						return taken;
					},
					put: async (key: string, bytes: Uint8Array) => {
						putStarted.open();
						await listTaken.opened;
						await bindings.DOCUMENT_ASSETS.put(key, bytes);
						throw new Error("the answer got lost");
					},
				},
			};
			try {
				const upload = target.putAsset(undefined, encode("on its way"), "image/png").then(
					() => "stored",
					(error: unknown) => String(error),
				);
				await putStarted.opened;
				// The alarm of the plan comes, and is used up.
				const sweptAt = planned()! + 1;
				await state.storage.deleteAlarm();
				Date.now = () => sweptAt;
				const alarm = target.alarm();
				const outcome = await upload;
				uploadFailed.open();
				await alarm;
				return { outcome, listed, sweptAt, at: planned(), alarm: await state.storage.getAlarm() };
			} finally {
				Date.now = realNow;
				target.env = env;
			}
		});
		expect(result).toMatchObject({ outcome: expect.stringContaining("the answer got lost"), listed: 0 });
		expect(result.at).toBe(result.sweptAt + UNREFERENCED_ASSET_GRACE_MS + 1);
		expect(result.alarm).not.toBeNull();
		expect(result.alarm).toBeLessThanOrEqual(result.at!);
		expect(await assetRecordIds(uid, id)).toEqual([]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);
	});

	it("sets the alarm of the sweep again when a document comes back from Trash, where it was used up", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "text");
		const session = await open(client, id);
		await session.assets.upload(encode("orphan"), "image/png");
		await session.flush();
		await client.delete(id);
		await until(() => session.connection.get().state === "rejected");
		const object = await objectOf(uid, id);
		const state = () =>
			runInDurableObject(object, async (_o, { storage }) => ({
				at: JSON.parse(storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").one().value) as number,
				alarm: await storage.getAlarm(),
			}));
		await runInDurableObject(object, async (instance, { storage }) => {
			await storage.deleteAlarm();
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
		});
		expect((await state()).alarm).toBeNull();

		const restored = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect(restored.status).toBe(200);
		await restored.text();
		const { at, alarm } = await state();
		expect(alarm).toBe(at);
	});

	it("wakes for a waiting batch before the sweep when a document with both comes back from Trash", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "text");
		const session = await open(client, id);
		await session.assets.upload(encode("orphan"), "image/png");
		await session.flush();
		await client.delete(id);
		await until(() => session.connection.get().state === "rejected");
		const object = await objectOf(uid, id);
		const nextAttemptAt = Date.now() + 5_000;
		const sweepAt = await runInDurableObject(object, async (instance, { storage }) => {
			const delivery = { batchId: "bat_waits", docId: id, occurrenceId: "occ", to: { ...ada, conversationId: "cc_1" }, createdAt: 1, status: "pending", attempts: 1, nextAttemptAt, frozenPayload: "{}" };
			storage.sql.exec("INSERT INTO records (kind, id, value) VALUES ('batch_delivery', 'bat_waits', ?)", JSON.stringify(delivery));
			await storage.deleteAlarm();
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
			expect(await storage.getAlarm()).toBeNull();
			return JSON.parse(storage.sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = 'host' AND id = 'asset-gc-at'").one().value) as number;
		});
		expect(sweepAt).toBeGreaterThan(nextAttemptAt + 60_000);

		const restored = await call(uid, "owner", `/documents/${id}/restore`, { method: "POST" });
		expect(restored.status).toBe(200);
		await restored.text();
		expect(await runInDurableObject(object, (_o, { storage }) => storage.getAlarm())).toBe(nextAttemptAt);
	});

	it("keeps the earliest of several alarms that are asked for at once, in any order", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "text");
		await runInDurableObject(await objectOf(uid, id), async (_o, { storage }) => {
			const soon = Date.now() + 60_000;
			for (const times of [[0, 1, 2], [2, 1, 0], [1, 0, 2]]) {
				await storage.deleteAlarm();
				const alarm = new EarliestAlarm(storage);
				await Promise.all(times.map((n) => alarm.wakeAt(soon + n * 3_600_000)));
				expect(await storage.getAlarm()).toBe(soon);
			}
			await storage.deleteAlarm();
			await new EarliestAlarm(storage, () => false).wakeAt(soon);
			expect(await storage.getAlarm()).toBeNull();
		});
	});

	it("skips asset GC in DocumentDO.alarm() while a healthy document is in Trash", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "trashed doc");
		const session = await open(client, id);
		const orphan = await session.assets.upload(encode("orphan-in-trash"), "image/png");
		await session.flush();
		await client.delete(id);
		await until(() => session.connection.get().state === "rejected");

		const docObj = await objectOf(uid, id);
		const futureNow = Date.now() + UNREFERENCED_ASSET_GRACE_MS + 60_000;
		await runInDurableObject(docObj, async (instance, state) => {
			const realNow = Date.now;
			state.storage.sql.exec(
				"INSERT INTO records (kind, id, value) VALUES ('host', 'asset-gc-at', ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value",
				JSON.stringify(futureNow - 1),
			);
			Date.now = () => futureNow;
			try {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			} finally {
				Date.now = realNow;
			}
		});

		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects.map((o) => o.key.slice(prefix.length))).toEqual([orphan.id]);
		expect(await assetRecordIds(uid, id)).toEqual([orphan.id]);
	});
});
