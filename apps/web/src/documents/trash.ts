/**
 * The 30-day Trash of cloud documents: what is listed, restored, and purged after a document is moved to Trash.
 * `DELETE /documents/:id` soft-deletes server-side (the shared documents client's `delete`), hides the document from
 * the active list, and keeps it here for `DOCUMENT_TRASH_RETENTION_MS` (30 days) before it is purged for good.
 * Restore and purge are owner-only routes of the same owner API, so they live beside the client that authenticates
 * them rather than in the shared package, which has no notion of Trash.
 */
import { createStore, type DocumentList, type DocumentSummary, type Store } from "@pika/documents";
import { ApiError, apiErrorCode, type PikaApi } from "../lib/api";

/** Whether the server behind this client serves the Trash routes: confirmed by the Trash route itself. */
export type TrashCapability = "unknown" | "supported" | "unsupported";

/** One document in Trash: the active summary plus when it was deleted and when it is removed for good. */
export interface TrashedDocument extends DocumentSummary {
	trashedAt: number;
	purgeAt: number;
}

/** A page of Trash, newest deletion first, as the server paginates it. */
export interface TrashedDocumentList {
	items: TrashedDocument[];
	next?: string;
}

/** The Trash routes of the shared documents client: added here because they speak only to the owner API. */
export interface DocumentTrashClient {
	/** Capability of this server's Trash routes, updated by the probe and every Trash list call. */
	readonly trashCapability: Store<TrashCapability>;
	/** Asks `GET /documents/trash` once: 2xx marks Trash supported, 404 marks it unsupported, other failures stay unknown. */
	probeTrash(): Promise<TrashCapability>;
	listTrashedDocuments(input?: { query?: string; cursor?: string; limit?: number }): Promise<TrashedDocumentList>;
	restoreDocument(id: string): Promise<DocumentSummary>;
	/** `expectedTrashedAt` guards against a stale Trash view purging a document re-trashed in another tab. */
	purgeDocument(id: string, expectedTrashedAt?: number): Promise<void>;
}

/** The documents client plus its Trash methods, when the documents the page lists come from this server. */
export type DocumentsClientWithTrash = import("@pika/documents").DocumentsClient & DocumentTrashClient;

/**
 * Whether `client` can reach Trash: only the client this page built for its server can, because only it carries the
 * owner API behind it. The in-memory clients of tests and the offline device lists have no Trash to ask.
 */
export function trashOf(client: unknown): DocumentTrashClient | undefined {
	if (!client || typeof client !== "object") return undefined;
	const candidate = client as Partial<DocumentTrashClient>;
	return typeof candidate.listTrashedDocuments === "function" &&
		typeof candidate.restoreDocument === "function" &&
		typeof candidate.purgeDocument === "function" &&
		typeof candidate.probeTrash === "function" &&
		candidate.trashCapability !== undefined
		? (candidate as DocumentTrashClient)
		: undefined;
}

/**
 * Whether the document is already gone from Trash: the server answered 404 (purged or never trashed) or 410 for it.
 * The row is then stale in this view and leaves it, with a word that it is already gone.
 */
export function alreadyPurged(error: unknown): boolean {
	return error instanceof ApiError && (error.status === 404 || error.status === 410);
}

/** Whether the server does not serve the Trash routes (for example a v0.11.0 server that predates Trash). */
export function trashUnsupported(error: unknown): boolean {
	return error instanceof ApiError && error.status === 404;
}

/** Whether a purge was refused because the row changed after the dialog was opened. */
export function purgeConflict(error: unknown): boolean {
	return error instanceof ApiError && error.status === 409;
}

/** The server's word for a failure of a Trash action, named cleanly for the owner. */
export function trashFailure(error: unknown): string {
	if (alreadyPurged(error)) return "It was already permanently removed.";
	const code = apiErrorCode(error);
	if (code === "conflict") return "It is no longer in Trash.";
	return error instanceof Error ? error.message : String(error);
}

/**
 * The Trash of the server behind `api`, speaking to the same owner API the documents client speaks to. The base path
 * and the prefix are added by `PikaApi` itself, so the routes here are relative to `/api/v1/`; `fetchRaw` carries the
 * same credentials, request id, and sign-in handling as every other owner call.
 */
export function createDocumentTrashClient(api: PikaApi): DocumentTrashClient {
	const call = async <T>(path: string, init?: RequestInit): Promise<T> => {
		const response = await api.fetchRaw(path, {}, init);
		const text = await response.text();
		return (text ? JSON.parse(text) : undefined) as T;
	};
	const trashCapability = createStore<TrashCapability>("unknown");
	let probing: Promise<TrashCapability> | undefined;
	const listTrashedDocuments: DocumentTrashClient["listTrashedDocuments"] = async (input = {}) => {
		const params = new URLSearchParams();
		if (input.query) params.set("query", input.query);
		if (input.cursor) params.set("cursor", input.cursor);
		if (input.limit !== undefined) params.set("limit", String(input.limit));
		const query = params.size > 0 ? `?${params}` : "";
		try {
			const page = await call<TrashedDocumentList>(`documents/trash${query}`);
			trashCapability.set("supported");
			return page;
		} catch (error) {
			if (trashUnsupported(error)) trashCapability.set("unsupported");
			throw error;
		}
	};
	const probeTrash = (): Promise<TrashCapability> => {
		const known = trashCapability.get();
		if (known !== "unknown") return Promise.resolve(known);
		probing ??= listTrashedDocuments({ limit: 1 })
			.then(() => "supported" as const)
			.catch((error: unknown) => (trashUnsupported(error) ? "unsupported" : "unknown") as TrashCapability)
			.finally(() => {
				probing = undefined;
			});
		return probing;
	};
	return {
		trashCapability,
		probeTrash,
		listTrashedDocuments,
		restoreDocument: (id) =>
			call<DocumentSummary>(`documents/${encodeURIComponent(id)}/restore`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}),
		purgeDocument: async (id, expectedTrashedAt) => {
			await call(`documents/${encodeURIComponent(id)}/purge`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(expectedTrashedAt === undefined ? {} : { expectedTrashedAt }),
			});
		},
	};
}

/** Re-exported so callers read a page of Trash without naming the active list type twice. */
export type { DocumentList };
