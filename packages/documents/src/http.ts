/** The server as a client reaches it over HTTP and WebSocket. The page supplies addresses and credentials, this file the routes. */
import type { DocumentList } from "./client.ts";
import { sha256Hex } from "./encoding.ts";
import { announcementText, type DocumentsRemote, type LiveConnection } from "./remote.ts";
import type { CsvPreview, ImportResult } from "./table.ts";
import {
	type AssetRef,
	DocumentError,
	type DocumentFolder,
	type DocumentGraph,
	type DocumentLinks,
	type DocumentMatch,
	type DocumentSummary,
	type DocumentVersion,
	type FallenText,
	isCloudBatchTarget,
} from "./types.ts";
import { fromWireError } from "./wire.ts";

export interface HttpRemoteOptions {
	/** Absolute or same-origin URL of a server path such as "/api/v1/documents?limit=5", base path included. */
	url(path: string): string;
	/** The same with `ws:` or `wss:`. */
	webSocketUrl(path: string): string;
	/** Adds whatever credentials the page uses. */
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	createWebSocket?: (url: string) => WebSocket;
}

const DOCUMENTS = "/api/v1/documents";
const seg = encodeURIComponent;

/** The signal cancels the body also while a read is pending, and before anybody read. */
function bytesOf(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<Uint8Array> {
	const reader = body.getReader();
	// It fails when the connection is lost already, and then there is nothing to cancel.
	const cancel = () => void reader.cancel().catch(() => {});
	if (signal.aborted) cancel();
	else signal.addEventListener("abort", cancel, { once: true });
	return (async function* () {
		let ended = false;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				ended = done;
				if (done) return;
				yield value;
			}
		} catch (error) {
			ended = true;
			throw new DocumentError("unavailable", `The connection was lost in the middle of the file (${error instanceof Error ? error.message : String(error)})`);
		} finally {
			signal.removeEventListener("abort", cancel);
			if (!ended) await reader.cancel();
		}
	})();
}

export function createHttpRemote(options: HttpRemoteOptions): DocumentsRemote {
	const request = async (method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> => {
		const raw = body instanceof Blob;
		let response: Response;
		try {
			response = await options.fetch(options.url(path), {
				method,
				...(signal && { signal }),
				...(body !== undefined && {
					body: raw ? body : JSON.stringify(body),
					headers: { "content-type": raw ? body.type : "application/json" },
				}),
			});
		} catch (error) {
			throw new DocumentError("unavailable", `The server cannot be reached (${error instanceof Error ? error.message : String(error)})`);
		}
		if (response.ok) return response;
		const answer: unknown = await response.json().catch(() => undefined);
		if (response.status === 401) throw new DocumentError("unauthorized", "You are signed out");
		throw fromWireError(answer, `The server answered ${response.status}`);
	};
	const read = async <T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> =>
		(await request(method, path, body, signal)).json() as Promise<T>;
	const query = (values: Record<string, string | number | undefined>) => {
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== "") params.set(key, String(value));
		return params.size > 0 ? `?${params}` : "";
	};
	const of = (id: string) => `${DOCUMENTS}/${seg(id)}`;
	const importOf = (id: string, importId: string) => `${of(id)}/csv/imports/${seg(importId)}`;
	const raw = (bytes: Uint8Array, type: string) => new Blob([bytes as Uint8Array<ArrayBuffer>], { type });

	return {
		list({ folder, ...input }) {
			const rest = query({ ...input });
			// An empty folder is a question of its own, so it has to be sent.
			return read<DocumentList>("GET", DOCUMENTS + rest + (folder === undefined ? "" : `${rest ? "&" : "?"}folder=${seg(folder)}`));
		},
		get: (id) => read<DocumentSummary>("GET", of(id)),
		create: (input) => read<DocumentSummary>("POST", DOCUMENTS, input),
		rename: (id, title, options) =>
			read<DocumentSummary>("PATCH", of(id), {
				title,
				...(options?.expectedTitle !== undefined && { expectedTitle: options.expectedTitle }),
			}),
		async delete(id) {
			await request("DELETE", of(id));
		},
		setFolder: (id, folder) => read<{ id: string; folder: string }>("PATCH", `${of(id)}/folder`, { folder }),
		listFolders: async () => (await read<{ folders: DocumentFolder[] }>("GET", `${DOCUMENTS}/folders`)).folders,
		renameFolder: (from, to) => read<{ updated: number }>("POST", `${DOCUMENTS}/folders/rename`, { from, to }),
		resolveTitle: async (title) => (await read<{ matches: DocumentMatch[] }>("GET", `${DOCUMENTS}/resolve${query({ title })}`)).matches,
		links: (id, options) => read<DocumentLinks>("GET", `${of(id)}/links${query({ depth: options?.depth })}`),
		graph: () => read<DocumentGraph>("GET", `${DOCUMENTS}/graph`),
		connect(id, handlers): LiveConnection {
			const address = options.webSocketUrl(`${of(id)}/live`);
			const socket = options.createWebSocket?.(address) ?? new WebSocket(address);
			socket.binaryType = "arraybuffer";
			let opened = false;
			socket.onopen = () => {
				opened = true;
				handlers.onOpen();
			};
			socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => handlers.onMessage(typeof data === "string" ? data : new Uint8Array(data));
			socket.onclose = ({ code, reason }) => {
				if (opened) return handlers.onClose(code, reason);
				// A browser hides why a handshake failed. Ask once over HTTP, so that "signed out" and "deleted" do not look like a bad line.
				request("GET", of(id)).then(
					() => handlers.onClose(code, reason),
					(error: unknown) => {
						const known = error instanceof DocumentError ? error.code : "unavailable";
						const final = known === "unauthorized" ? 4401 : known === "not_found" || known === "deleted" ? 4404 : code;
						handlers.onClose(final, error instanceof Error ? error.message : reason);
					},
				);
			};
			return {
				send: (data) => {
					if (socket.readyState === WebSocket.OPEN) socket.send(data as string | Uint8Array<ArrayBuffer>);
				},
				close: () => socket.close(1000),
			};
		},
		listVersions: (id, cursor, limit) => read<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }>("GET", `${of(id)}/versions${query({ cursor, limit })}`),
		async versionState(id, versionId) {
			return new Uint8Array(await (await request("GET", `${of(id)}/versions/${seg(versionId)}/state`)).arrayBuffer());
		},
		async uploadAsset(id, bytes, mimeType) {
			const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType });
			return read<AssetRef>("PUT", `${of(id)}/assets/${await sha256Hex(bytes)}`, blob);
		},
		async getAsset(id, assetId) {
			const response = await request("GET", `${of(id)}/assets/${seg(assetId)}`);
			return { bytes: new Uint8Array(await response.arrayBuffer()), mimeType: response.headers.get("content-type") ?? "application/octet-stream" };
		},
		async copyAssets(id, from, assetIds) {
			await request("POST", `${of(id)}/assets/copy`, { from, ids: assetIds });
		},
		async putOutputReport(id, report) {
			await request("PUT", `${of(id)}/assets/output-report`, report);
		},
		async putOutput(id, bytes) {
			await request("PUT", `${of(id)}/assets/output`, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/octet-stream" }));
		},
		async getOutput(id) {
			const response = await request("GET", `${of(id)}/assets/output`);
			return response.status === 204 ? undefined : new Uint8Array(await response.arrayBuffer());
		},
		async announce(document, batch, to) {
			// Cloud targets are delivered by DocumentDO over PIKA_EDGE; clients deliver Node targets only.
			if (isCloudBatchTarget(to)) return false;
			const text = announcementText(document, batch);
			const { status } = await read<{ status: string }>("POST", "/api/v1/relay/messages", { id: batch.id, to: to.sessionId, text });
			// "queued" means that its node is off now. The relay drops such a message after five minutes, so it does not count.
			return status === "delivered";
		},

		previewCsv: (id, start, format) => read<CsvPreview>("POST", `${of(id)}/csv/preview${query({ format: JSON.stringify(format) })}`, raw(start, "text/csv")),
		async sendCsvChunk(id, importId, index, bytes, signal) {
			await request("PUT", `${importOf(id, importId)}/chunks/${index}`, raw(bytes, "application/octet-stream"), signal);
		},
		commitCsv: (id, importId, input, signal) => read<ImportResult>("POST", `${importOf(id, importId)}/commit`, input, signal),
		async cancelCsv(id, importId) {
			await request("DELETE", importOf(id, importId));
		},
		async exportCsv(id, input, signal) {
			const { body } = await request("POST", `${of(id)}/csv/export`, input, signal);
			if (!body) throw new DocumentError("unavailable", "The server sent no file");
			return bytesOf(body, signal);
		},
	};
}
