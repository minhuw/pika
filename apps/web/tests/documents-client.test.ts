import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentsClientFor } from "../src/documents/client";
import { PikaApi } from "../src/lib/api";
import { jsonResponse } from "./support/workspace";

const SUMMARY = { id: "doc_1", type: "text", title: "Notes", createdAt: 1, updatedAt: 2, openThreads: 0 };

class RecordedSocket {
	static readonly OPEN = 1;
	static all: RecordedSocket[] = [];
	readyState = 0;
	binaryType = "blob";
	onopen: (() => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onclose: ((event: { code: number; reason: string }) => void) | null = null;
	constructor(readonly url: string) {
		RecordedSocket.all.push(this);
	}
	send(): void {}
	close(): void {}
}
const socket = (): Promise<RecordedSocket> =>
	vi.waitFor(() => {
		const last = RecordedSocket.all.at(-1);
		if (!last) throw new Error("no socket was opened");
		return last;
	});

function connect(answer: () => Response | Promise<Response>, { base = "/", origin = "", desktop = false } = {}) {
	const requests: { url: string; init: RequestInit; headers: Headers }[] = [];
	const api = new PikaApi(
		base,
		async (input, init = {}) => {
			requests.push({ url: String(input), init, headers: new Headers(init.headers) });
			return answer();
		},
		false,
		origin,
		desktop,
	);
	const signedOut = vi.fn();
	api.onUnauthorized(signedOut);
	return { api, client: documentsClientFor(api), requests, signedOut };
}

let databases: string[];
beforeEach(() => {
	RecordedSocket.all = [];
	databases = [];
	vi.stubGlobal("WebSocket", RecordedSocket);
	vi.stubGlobal("indexedDB", {
		open: (name: string) => {
			databases.push(name);
			throw new Error("No storage in this test");
		},
	});
});
afterEach(() => {
	delete window.electronAPI;
	vi.unstubAllGlobals();
});

describe("documentsClientFor", () => {
	it("keeps one client per PikaApi", () => {
		const { api, client } = connect(() => jsonResponse({}));
		expect(documentsClientFor(api)).toBe(client);
		expect(connect(() => jsonResponse({})).client).not.toBe(client);
	});

	it("tracks Trash capability from GET /api/v1/documents/trash and probes once", async () => {
		const status = 200;
		const { client, requests } = connect(() =>
			status === 200 ? jsonResponse({ items: [] }) : jsonResponse({ error: "not_found" }, status),
		);
		expect(client.trashCapability.get()).toBe("unknown");
		expect(await client.probeTrash()).toBe("supported");
		expect(client.trashCapability.get()).toBe("supported");
		expect(requests.map(({ url }) => url)).toEqual(["/api/v1/documents/trash?limit=1"]);
		await client.probeTrash();
		expect(requests).toHaveLength(1);

		const old = connect(() => jsonResponse({ error: "not_found" }, 404));
		expect(await old.client.probeTrash()).toBe("unsupported");
		expect(old.client.trashCapability.get()).toBe("unsupported");
		expect(old.requests.map(({ url }) => url)).toEqual(["/api/v1/documents/trash?limit=1"]);

		const broken = connect(() => jsonResponse({ error: "unavailable" }, 503));
		expect(await broken.client.probeTrash()).toBe("unknown");
		expect(broken.client.trashCapability.get()).toBe("unknown");
	});

	it("asks under the base path with the browser's cookie, and writes JSON", async () => {
		const { client, requests } = connect(() => jsonResponse({ ...SUMMARY, items: [] }), { base: "/u/alice" });
		await client.list({ query: "a b", limit: 5 });
		await client.rename("doc/1", "New");
		expect(requests.map(({ url }) => url)).toEqual(["/u/alice/api/v1/documents?query=a+b&limit=5", "/u/alice/api/v1/documents/doc%2F1"]);
		expect(requests.map(({ init }) => init.credentials)).toEqual(["same-origin", "same-origin"]);
		const write = requests[1]!;
		expect([write.init.method, write.init.body, write.headers.get("content-type")]).toEqual([
			"PATCH",
			'{"title":"New"}',
			"application/json",
		]);
		expect(write.headers.get("x-pika-req-id")).toMatch(/^[A-Za-z0-9_-]{8,24}$/);
	});

	it("opens the socket at the page's origin, and keeps the storage of each user apart", async () => {
		const { client } = connect(() => jsonResponse(SUMMARY), { base: "/u/alice" });
		const session = client.open("doc_1");
		const page = new URL(window.location.href);
		expect((await socket()).url).toBe(`ws://${page.host}/u/alice/api/v1/documents/doc_1/live`);
		session.close();
		const other = connect(() => jsonResponse(SUMMARY), { base: "/u/bob" }).client.open("doc_1");
		await vi.waitFor(() => expect(new Set(databases).size).toBe(4));
		other.close();
		expect(new Set(databases)).toEqual(
			new Set([
				`pika-documents-snapshots:${page.origin}/u/alice/api/v1/`,
				`pika-outbox:${page.origin}/u/alice/api/v1/`,
				`pika-documents-snapshots:${page.origin}/u/bob/api/v1/`,
				`pika-outbox:${page.origin}/u/bob/api/v1/`,
			]),
		);
	});

	it("reaches the server from the desktop app, with a socket that carries binary", async () => {
		const createWebSocket = vi.fn();
		window.electronAPI = { createWebSocket } as unknown as NonNullable<typeof window.electronAPI>;
		const { client, requests } = connect(() => jsonResponse({ items: [] }), {
			base: "/u/alice",
			origin: "https://pika.example.com",
			desktop: true,
		});
		await client.list();
		expect(requests[0]!.url).toBe("https://pika.example.com/u/alice/api/v1/documents");
		expect(requests[0]!.init.credentials).toBe("omit");
		const session = client.open("doc_1");
		const opened = await socket();
		expect([opened.url, opened.binaryType]).toEqual(["wss://pika.example.com/u/alice/api/v1/documents/doc_1/live", "arraybuffer"]);
		expect(createWebSocket).not.toHaveBeenCalled();
		session.close();
	});

	it("refuses a desktop app without a server instead of asking app://pika", () => {
		expect(() => connect(() => jsonResponse({}), { desktop: true })).toThrow("Documents need a server");
	});

	it("starts the app's sign-in on a 401, also when the socket is refused", async () => {
		const { client, signedOut } = connect(() => jsonResponse({ error: "unauthorized" }, 401));
		await expect(client.list()).rejects.toMatchObject({ code: "unauthorized" });
		expect(signedOut).toHaveBeenCalledTimes(1);

		const session = client.open("doc_1");
		(await socket()).onclose!({ code: 1006, reason: "" });
		await vi.waitFor(() => expect(session.connection.get()).toMatchObject({ state: "rejected", error: { code: "unauthorized" } }));
		expect(signedOut).toHaveBeenCalledTimes(2);
		session.close();
	});

	it("keeps the server's other refusals apart from a broken line", async () => {
		const gone = connect(() => jsonResponse({ error: "not_found", message: "No such document" }, 404));
		await expect(gone.client.get("doc_1")).rejects.toMatchObject({ code: "not_found", message: "No such document" });
		expect(gone.signedOut).not.toHaveBeenCalled();
		const gateway = connect(() => new Response("<html>", { status: 502 }));
		await expect(gateway.client.get("doc_1")).rejects.toMatchObject({ code: "unavailable", message: "The server answered 502" });
		const down = connect(() => Promise.reject(new TypeError("Failed to fetch")));
		await expect(down.client.get("doc_1")).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("Failed to fetch"),
		});
	});
});
