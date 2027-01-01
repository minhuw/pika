/** Folders and links as the client asks for them, and the one spelling of a folder. */
import { expect, it, vi } from "vitest";
import { createDocumentsClient, createHttpRemote, createMemoryLocalStore } from "../src/browser.ts";
import { normalizeFolder, normalizeTitle } from "../src/folders.ts";
import type { DocumentsRemote } from "../src/remote.ts";

function server(answer: unknown) {
	const calls: unknown[][] = [];
	const remote = createHttpRemote({
		url: (path) => path,
		webSocketUrl: (path) => path,
		fetch: async (url, init) => {
			calls.push([init?.method ?? "GET", url, ...(init?.body ? [JSON.parse(String(init.body)) as unknown] : [])]);
			return Response.json(answer);
		},
	});
	return { calls, remote, client: createDocumentsClient({ remote, local: createMemoryLocalStore() }) };
}

it("asks the routes of the server", async () => {
	const { calls, client } = server({ folders: [], matches: [], items: [] });
	await client.setFolder("doc_1", "A/B");
	expect(await client.listFolders()).toEqual([]);
	await client.renameFolder("A", "");
	expect(await client.resolveTitle("C# & more")).toEqual([]);
	await client.links("doc_1");
	await client.links("doc_1", { depth: 2 });
	await client.graph();
	await client.list({ folder: "", limit: 5 });
	await client.list({ folder: "A & B/c", tag: "x" });
	await client.list({ folder: "" });
	expect(calls).toEqual([
		["PATCH", "/api/v1/documents/doc_1/folder", { folder: "A/B" }],
		["GET", "/api/v1/documents/folders"],
		["POST", "/api/v1/documents/folders/rename", { from: "A", to: "" }],
		["GET", "/api/v1/documents/resolve?title=C%23+%26+more"],
		["GET", "/api/v1/documents/doc_1/links"],
		["GET", "/api/v1/documents/doc_1/links?depth=2"],
		["GET", "/api/v1/documents/graph"],
		["GET", "/api/v1/documents?limit=5&folder="],
		["GET", "/api/v1/documents?tag=x&folder=A%20%26%20B%2Fc"],
		["GET", "/api/v1/documents?folder="],
	]);
});

it("tells an open list of a move, and says so when the server has no folders", async () => {
	const { client, remote } = server({ id: "doc_1", folder: "A", updated: 1 });
	const changed = vi.fn();
	const stop = client.subscribeList(changed);
	await client.setFolder("doc_1", "A");
	await client.renameFolder("A", "B");
	expect(changed).toHaveBeenCalledTimes(2);
	stop();
	const { graph: _graph, setFolder: _setFolder, ...old } = remote;
	const older = createDocumentsClient({ remote: old as DocumentsRemote, local: createMemoryLocalStore() });
	await expect(older.graph()).rejects.toMatchObject({ code: "unavailable" });
	await expect(older.setFolder("doc_1", "A")).rejects.toMatchObject({ code: "unavailable" });
});

it("does not take a document for deleted that a filter leaves out", async () => {
	const local = createMemoryLocalStore();
	const summary = { id: "doc_1", type: "text", title: "Kept", createdAt: 1, updatedAt: 1, openThreads: 0 };
	await local.saveSummary("doc_1", summary);
	const list = vi.spyOn(local, "list");
	const { remote } = server({ items: [] });
	const client = createDocumentsClient({ remote, local });
	await vi.waitFor(() => expect(list).toHaveBeenCalled());
	list.mockClear();
	await client.list({ folder: "" });
	await client.list({ tag: "x" });
	expect(list).not.toHaveBeenCalled();
	await client.list({});
	expect(list).toHaveBeenCalled();
});

it("has one spelling for each folder", () => {
	expect(["", " / ", "a", "/a//b/", " a / b c ", "Cafe\u0301"].map(normalizeFolder)).toEqual(["", "", "a", "a/b", "a/b c", "Café"]);
	expect(normalizeFolder("x".repeat(200))).toHaveLength(200);
	for (const bad of ["..", "a/../b", ".", "a\\b", "a\tb", "a\u007fb", "a\u2028b", "x".repeat(201), "1/2/3/4/5/6/7/8/9", null, 1]) {
		expect(() => normalizeFolder(bad), String(bad)).toThrow();
	}
	expect(normalizeTitle("  Launch \n PLAN ")).toBe("launch plan");
});
