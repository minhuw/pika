import type { DocumentsClient } from "@pika/documents";
import { createDocumentsClient, createHttpRemote, createIndexedDbLocalStore } from "@pika/documents/browser";
import { ApiError, type PikaApi } from "../lib/api";
import { nodeSocketUrl } from "../nodes/socket";
import { createDocumentTrashClient, type DocumentsClientWithTrash } from "./trash";

const API_PREFIX = "/api/v1/";
const clients = new WeakMap<PikaApi, DocumentsClientWithTrash>();

/** `PikaApi` adds the origin, the base path, and the prefix itself. */
function apiPath(path: string): string {
	if (!path.startsWith(API_PREFIX)) throw new Error(`Not a path of the owner API: ${path}`);
	return path.slice(API_PREFIX.length);
}

/**
 * The documents of the server behind `api`, one client per `PikaApi`.
 *
 * Requests go through `PikaApi`, which authenticates them and starts the app's sign-in when the server answers 401.
 * The socket is the browser's own in the desktop app too, not the one of `PikaDesktopBridge`: that one carries only
 * text, and document content is binary. The desktop app adds its token to both in `setupNetworkAuth`.
 *
 * The Trash methods ride on the same `PikaApi`: deleting a document soft-deletes it into the server's 30-day Trash,
 * and only this client knows the server to restore or purge it from there.
 */
export function documentsClientFor(api: PikaApi): DocumentsClientWithTrash {
	// Dev-only showcase harness hook: the screenshot runner seeds an in-memory document backend.
	// That client has no server Trash routes, which `trashOf` treats as unsupported.
	if (import.meta.env.DEV) {
		const showcase = (window as unknown as { __PIKA_SHOWCASE_DOCUMENTS_CLIENT__?: DocumentsClient }).__PIKA_SHOWCASE_DOCUMENTS_CLIENT__;
		if (showcase) return showcase as DocumentsClientWithTrash;
	}
	const known = clients.get(api);
	if (known) return known;
	if (api.desktopMode && !api.origin) throw new Error("Documents need a server. Connect this app to one first.");

	// The address of the API names the server and, in its base path, the user.
	const scope = new URL(api.url(""), window.location.href).href;
	const base = createDocumentsClient({
		remote: createHttpRemote({
			url: apiPath,
			webSocketUrl: (path) => nodeSocketUrl(api.url(apiPath(path))),
			fetch: async (path, init) => {
				try {
					return await api.fetchRaw(path, {}, init);
				} catch (error) {
					// The remote reads refusals from the response, which `PikaApi` has turned into an error.
					if (!(error instanceof ApiError)) throw error;
					return new Response(error.body === undefined ? null : JSON.stringify(error.body), { status: error.status });
				}
			},
		}),
		local: createIndexedDbLocalStore(scope),
	});
	const trash = createDocumentTrashClient(api);
	const client: DocumentsClientWithTrash = {
		...base,
		trashCapability: trash.trashCapability,
		probeTrash: trash.probeTrash,
		listTrashedDocuments: trash.listTrashedDocuments,
		restoreDocument: trash.restoreDocument,
		purgeDocument: trash.purgeDocument,
	};
	clients.set(api, client);
	return client;
}

/** The shared documents client, as `Workspace` holds it. */
export type { DocumentsClient };
