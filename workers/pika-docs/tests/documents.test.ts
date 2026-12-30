import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DocumentError, sha256Hex } from "@pika/documents";
import { createTestModule, testAnchor } from "@pika/documents/testing";
import { HEADER_AUTH, HEADER_SCOPE, sign } from "../src/auth.ts";
import { assetPrefix, libraryName } from "../src/names.ts";
import { ada, agent, bindings, bob, body, call, create, edit, evict, newTenant, objectOf, open, ownerOf, SECRET, sessions, type, until, worker } from "./people.ts";

describe("editing together", () => {
	it("merges two clients and an agent", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two three");
		const [a, b] = [await open(client, id), await open(ownerOf(uid), id)];
		type(a, 0, "A ");
		type(b, 13, " B");
		expect((await edit(uid, ada, id, { op: "replace", expected: "two", content: "TWO" })).status).toBe(200);
		await a.flush();
		await b.flush();
		await until(() => body(a).toString() === "A one TWO three B" && body(b).toString() === "A one TWO three B", "convergence");
		await until(() => a.changes.get().length === 1, "the change to show");
		expect(a.changes.get()).toMatchObject([{ author: { kind: "agent", agent: { name: "Ada", nodeId: "node_1" } }, status: "pending" }]);
		await until(() => a.presence.get().some((p) => p.label === "Ada"), "the agent to show");
	});

	it("refuses the second of two agents that replace the same title at the same moment", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "TITLE");
		const answers = await Promise.all([
			edit(uid, ada, id, { op: "replace", expected: "TITLE", content: "ALPHA" }),
			edit(uid, bob, id, { op: "replace", expected: "TITLE", content: "BRAVO" }),
		]);
		expect(answers.map((x) => x.status).sort()).toEqual([200, 409]);
		expect(answers.find((x) => x.status === 409)?.body).toMatchObject({ error: "conflict", details: { conflicts: [{ expected: "TITLE" }] } });
		const { content } = (await agent<{ content: string }>(uid, ada, `/documents/${id}/read`, {})).body;
		expect(["ALPHA\n---\n", "BRAVO\n---\n"]).toContain(content);
	});
});

describe("durability", () => {
	it("loses nothing when the object is evicted, and clients reconnect by themselves", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "start");
		const a = await open(client, id);
		for (let i = 0; i < 230; i++) type(a, body(a).length, `${i % 10}`);
		const thread = a.createThread(testAnchor(a.doc, "start"), "note");
		await a.flush();
		const text = body(a).toString();
		await evict(uid, id);
		await until(() => a.connection.get().state !== "live", "the connection to drop");
		type(a, 0, ">");
		await until(() => a.connection.get().state === "live", "reconnection");
		await a.flush();
		await evict(uid, id);
		const fresh = await open(ownerOf(uid), id);
		expect(body(fresh).toString()).toBe(`>${text}`);
		expect(fresh.threads.get()).toMatchObject([{ id: thread.id, messages: [{ text: "note" }] }]);
	});

	it("keeps the old and new text of a pending change through an eviction, and lets it go with the change", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two");
		const { change } = (await edit(uid, ada, id, { op: "replace", expected: "one", content: "1" })).body;
		const edits = [{ kind: "replaced", label: "Body", anchor: 0, before: { text: "one" }, after: { text: "1" } }];
		expect(change).toMatchObject({ edits });
		await evict(uid, id);
		const session = await open(client, id);
		expect(session.changes.get()).toMatchObject([{ id: change.id, status: "pending", edits }]);
		expect(await session.revertChange(change.id)).toEqual({ ok: true });
		await until(() => session.changes.get()[0]?.status === "reverted", "the revert");
		expect(session.changes.get()[0]).not.toHaveProperty("edits");
	});

	it("restores a version, and reverts one change after an eviction", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two three");
		const a = await open(client, id);
		const named = await a.createVersion("Before");
		const first = (await edit(uid, ada, id, { op: "replace", expected: "one", content: "1" })).body.change;
		await edit(uid, bob, id, { op: "replace", expected: "three", content: "3" });
		await evict(uid, id);
		await until(() => a.connection.get().state !== "live");
		await until(() => a.connection.get().state === "live");
		expect(await a.revertChange(first.id)).toEqual({ ok: true });
		await until(() => body(a).toString() === "one two 3");
		await a.restoreVersion(named.id);
		await until(() => body(a).toString() === "one two three");
		const { items } = await a.listVersions();
		expect(items[0]?.kind).toBe("restore");
		const before = await a.openVersion(items[1]!.id);
		expect(body(before).toString()).toBe("one two 3");
		before.close();
	});

	it("stores content above the 2 MB row limit and refuses more than a document may have", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "x".repeat(3 * 1024 * 1024));
		const a = await open(client, id);
		type(a, 0, "y".repeat(3 * 1024 * 1024));
		await a.flush();
		await evict(uid, id);
		const b = await open(ownerOf(uid), id);
		expect(body(b).length).toBe(6 * 1024 * 1024);
		type(b, 0, "z".repeat(3 * 1024 * 1024));
		await until(() => b.connection.get().state === "rejected", "rejection");
		expect(b.connection.get().error).toMatchObject({ code: "too_large", details: { limit: 8 * 1024 * 1024 } });
	});
});

describe("comments", () => {
	it("stores a batch, gives it to the agent once, and shows a detached place as detached", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "one two three");
		const a = await open(client, id);
		const thread = a.createThread(testAnchor(a.doc, "two"), "Why?");
		// This suite has no relay: announcing fails, and the batch has to survive that.
		const batch = await a.sendThreads({ threadIds: [thread.id], to: { ...ada, nodeId: "node_1" } });
		expect(batch.delivery).toBe("stored");
		await edit(uid, bob, id, { op: "replace", expected: "one two three", content: "one three" });
		const read = () => agent(uid, ada, `/documents/${id}/comments`, { batchId: batch.id });
		expect((await read()).body).toMatchObject({ batch: { alreadyRead: false }, threads: [{ detached: true, quote: "two", messages: [{ text: "Why?" }] }] });
		expect((await read()).body).toMatchObject({ batch: { alreadyRead: true } });
		expect((await agent(uid, ada, `/documents/${id}/reply`, { threadId: thread.id, text: "Because", requestId: "r1" })).status).toBe(200);
		await until(() => a.threads.get()[0]?.messages.length === 2 && a.batches.get()[0]?.readAt !== undefined);
		expect(createTestModule().resolveAnchor(a.doc, a.threads.get()[0]!.anchor).state).toBe("detached");
	});
});

describe("files", () => {
	it("keeps files with their document, copies them, and never serves them as a page", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const [first, second] = [await create(client), await create(client)];
		const [a, b] = [await open(client, first.id), await open(client, second.id)];
		const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
		const asset = await a.assets.upload(svg, "image/svg+xml");
		expect(asset).toEqual({ id: await sha256Hex(svg), mimeType: "image/svg+xml", size: svg.byteLength });
		await expect(b.assets.get(asset.id)).rejects.toMatchObject({ code: "not_found" });
		await b.assets.copyFrom(first.id, [asset.id]);
		expect((await b.assets.get(asset.id)).bytes).toEqual(svg);
		const response = await call(uid, "owner", `/documents/${first.id}/assets/${asset.id}`);
		expect(response.headers.get("content-security-policy")).toContain("sandbox");
		expect(response.headers.get("content-disposition")).toBe("attachment");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		await response.arrayBuffer();
		await expect(a.assets.upload(svg, "text/html")).rejects.toMatchObject({ code: "invalid_request" });
		const added = await agent(uid, ada, `/documents/${first.id}/assets`, { mimeType: "image/png", base64: btoa("png") });
		expect(added).toMatchObject({ status: 200, body: { size: 3, mimeType: "image/png" } });
	});
});

describe("deleting", () => {
	it("moves to Trash on default delete, and deletes content, history, comments, and files on permanent purge", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "secret");
		const a = await open(client, id);
		await a.assets.upload(new TextEncoder().encode("png"), "image/png");
		a.createThread(testAnchor(a.doc, "secret"), "note");
		await a.flush();
		const prefix = await assetPrefix(uid, id);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);
		// Default DELETE soft-deletes into Trash: closes windows, hides from active list, blocks access with 410, keeps content/R2 intact.
		await client.delete(id);
		await until(() => a.connection.get().state === "rejected");
		expect(a.connection.get().error?.code).toBe("deleted");
		expect((await client.list()).items).toEqual([]);
		await expect(client.get(id)).rejects.toMatchObject({ code: "deleted" });
		expect((await edit(uid, ada, id, { op: "append", content: "x" })).status).toBe(410);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toHaveLength(1);
		// Permanent purge wipes SQLite and R2 completely and returns 404 thereafter.
		const purge = await call(uid, "owner", `/documents/${id}/purge`, { method: "POST" });
		expect([purge.status, purge.headers.get("cache-control")]).toEqual([204, "no-store"]);
		expect((await bindings.DOCUMENT_ASSETS.list({ prefix })).objects).toEqual([]);
		const tables = await runInDurableObject(await objectOf(uid, id), (_o, state) =>
			state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").toArray().map((t) => t.name).filter((name) => !name.startsWith("_cf")),
		);
		expect(tables.filter((name) => name !== "sqlite_sequence")).toEqual([]);
		expect((await client.list()).items).toEqual([]);
		await expect(client.get(id)).rejects.toMatchObject({ code: "not_found" });
		expect((await edit(uid, ada, id, { op: "append", content: "x" })).status).toBe(404);
	});

	it("answers without content, and not for a cache", async () => {
		const uid = newTenant();
		const [{ id }, { id: from }] = [await create(ownerOf(uid)), await create(ownerOf(uid))];
		for (const [method, path, body] of [["POST", `/documents/${id}/assets/copy`, JSON.stringify({ from, ids: [] })], ["DELETE", `/documents/${id}`, null]] as const) {
			const response = await call(uid, "owner", path, { method, body });
			expect([response.status, response.headers.get("cache-control")], method).toEqual([204, "no-store"]);
		}
	});

	it("finishes an interrupted deletion later", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "secret");
		const library = bindings.LIBRARY_DO.getByName(await libraryName(uid));
		await runInDurableObject(library, async (_o, state) => {
			state.storage.sql.exec("UPDATE documents SET state = 'deleting' WHERE id = ?", id);
			await state.storage.setAlarm(Date.now() + 60_000);
		});
		expect((await client.list()).items).toEqual([]);
		expect(await runDurableObjectAlarm(library)).toBe(true);
		await expect(client.get(id)).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("the list", () => {
	it("creates once per key, pages by time, searches, and follows edits and renames", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const input = { type: "text", title: "100% done", idempotencyKey: "key-1" };
		const [one, again] = [await client.create(input), await client.create(input)];
		expect(again.id).toBe(one.id);
		for (let i = 0; i < 4; i++) await create(client, `${i}`);
		const page = await client.list({ limit: 3 });
		const rest = await client.list({ limit: 3, cursor: page.next! });
		expect(new Set([...page.items, ...rest.items].map((d) => d.id)).size).toBe(5);
		expect(rest.next).toBeUndefined();
		// A page offers a newer type only when the server says that it can create one.
		expect(page.types).toEqual(expect.arrayContaining(["text", "slides", "table"]));
		expect((await client.list({ query: "0%" })).items.map((d) => d.id)).toEqual([one.id]);
		expect((await client.list({ query: "_" })).items).toEqual([]);
		await client.rename(one.id, "Renamed");
		await edit(uid, ada, one.id, { op: "append", content: "x" });
		await until(async () => {
			const [first] = (await client.list()).items;
			return first?.id === one.id && first.title === "Renamed" && first.lastAgent?.name === "Ada";
		}, "the list to follow");
		await expect(client.create({ type: "spreadsheet", title: "x", idempotencyKey: "k" })).rejects.toMatchObject({ code: "unsupported_type" });
	});
});

describe("access", () => {
	it("refuses requests without a valid signature, and signatures for something else", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "secret");
		const url = `https://pika-docs.internal/u/${uid}/documents/${id}`;
		const send = async (headers: Record<string, string>, address = url, method = "GET") => {
			const response = await worker.fetch(new Request(address, { method, headers }));
			await response.text();
			return response.status;
		};
		const target = `/u/${uid}/documents/${id}`;
		const good = await sign(SECRET, { uid, scope: "owner", method: "GET", target, timestampMs: Date.now() });
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: good })).toBe(200);
		expect(await send({})).toBe(401);
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: good }, url, "DELETE")).toBe(401);
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: good }, `${url}/versions`)).toBe(401);
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: good }, url.replace(uid, "somebody"))).toBe(401);
		const node = await sign(SECRET, { uid, scope: "node:n", method: "GET", target, timestampMs: Date.now() });
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: node })).toBe(401);
		const old = await sign(SECRET, { uid, scope: "owner", method: "GET", target, timestampMs: Date.now() - 301_000 });
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: old })).toBe(401);
		const wrong = await sign("another secret", { uid, scope: "owner", method: "GET", target, timestampMs: Date.now() });
		expect(await send({ [HEADER_SCOPE]: "owner", [HEADER_AUTH]: wrong })).toBe(401);
	});

	it("signs like the edge", async () => {
		// The same vector as in crates/pika-backend/src/docs_auth.rs.
		const signature = await sign(SECRET, { uid: "übung", scope: "node:node_1", method: "post", target: "/u/%C3%BCbung/documents/doc_x/edit?a=1", timestampMs: 1_700_000_000_000 });
		expect(signature).toBe("v1.1700000000000.210b91b95bffe6dfb2174baa52bdf4d16fe97116019efaf66116c2ceda36fcbf");
	});

	it("shows one tenant nothing of another", async () => {
		const [mine, theirs] = [newTenant(), newTenant()];
		const { id } = await create(ownerOf(mine), "secret");
		const other = ownerOf(theirs);
		expect((await other.list()).items).toEqual([]);
		await expect(other.get(id)).rejects.toBeInstanceOf(DocumentError);
		expect((await agent(theirs, ada, `/documents/${id}/read`, {})).status).toBe(404);
		const session = other.open(id);
		sessions.push(session);
		await until(() => session.connection.get().state === "rejected", "rejection");
		await other.delete(id);
		expect((await ownerOf(mine).get(id)).id).toBe(id);
	});

	it("keeps agents to reading, editing, and replying, under the identity of their node", async () => {
		const uid = newTenant();
		const { id } = await create(ownerOf(uid), "x");
		for (const [method, path] of [["DELETE", ""], ["PATCH", ""], ["POST", "/commands"], ["GET", "/live"], ["GET", "/versions"]] as const) {
			const response = await call(uid, "node:node_1", `/documents/${id}${path}`, { method, ...(method !== "GET" && { body: JSON.stringify({ type: "thread.resolve" }) }) });
			expect(response.status, `${method} ${path}`).toBe(404);
			await response.text();
		}
		await agent(uid, { ...ada, nodeId: "node_2" } as typeof ada, `/documents/${id}/edit`, { turnId: "t", requestId: "claimed-1", ops: [{ op: "append", content: "y" }] });
		const a = await open(ownerOf(uid), id);
		expect(a.changes.get()[0]?.author.agent.nodeId).toBe("node_1");
	});

	it("closes all live connections of one owner on request of the edge, and only then", async () => {
		const [uid, neighbour] = [newTenant(), newTenant()];
		const [client, other] = [ownerOf(uid), ownerOf(neighbour)];
		const [a, b, c] = [await open(client, (await create(client, "a")).id), await open(client, (await create(client, "b")).id), await open(other, (await create(other, "c")).id)];
		const states: string[] = [];
		for (const session of [a, b, c]) session.connection.subscribe(() => states.push(`${session === a ? "a" : session === b ? "b" : "c"} ${session.connection.get().state}`));
		for (const [scope, method, path] of [["node:node_1", "DELETE", "/connections"], ["owner", "GET", "/connections"], ["owner", "DELETE", "/connections/x"]] as const) {
			expect((await call(uid, scope, path, { method })).status).toBe(404);
		}
		expect(states).toEqual([]);
		expect((await call(uid, "owner", "/connections", { method: "DELETE" })).status).toBe(204);
		await until(() => states.includes("a live") && states.includes("b live"), "both to connect again");
		expect(states).toContain("a reconnecting");
		expect(states.filter((state) => state.startsWith("c"))).toEqual([]);
	});

	it("closes a live connection after a while, so that a signed-out client has to prove itself again", async () => {
		const uid = newTenant();
		const client = ownerOf(uid);
		const { id } = await create(client, "x");
		const a = await open(client, id);
		const object = await objectOf(uid, id);
		await runInDurableObject(object, (_o, state) => {
			for (const ws of state.getWebSockets()) ws.serializeAttachment({ ...ws.deserializeAttachment(), openedAt: Date.now() - 16 * 60_000 });
		});
		await runDurableObjectAlarm(object);
		await until(() => a.connection.get().state === "reconnecting", "the connection to close");
		await until(() => a.connection.get().state === "live", "reconnection");
	});
});
