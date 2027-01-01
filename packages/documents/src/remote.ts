import type { DocumentList, DocumentQuery } from "./client.ts";
import type { CsvExport, CsvFormat, CsvImport, CsvPreview, ImportResult } from "./table.ts";
import type { AgentRef, AssetRef, CommentBatch, DocumentFolder, DocumentGraph, DocumentLinks, DocumentMatch, DocumentOutputReport, DocumentSummary, DocumentType, DocumentVersion, FallenText } from "./types.ts";

export interface LiveConnection {
	send(data: string | Uint8Array): void;
	close(): void;
}
export interface LiveHandlers {
	onOpen(): void;
	onMessage(data: string | Uint8Array): void;
	/** `code` as in a WebSocket close event. */
	onClose(code: number, reason: string): void;
}

/** Ends the upload of a CSV file and applies it. `chunks` and `bytes` say how much must have arrived. */
export type CsvCommit = Pick<CsvImport, "format" | "columns" | "invalid" | "createOptions"> & { chunks: number; bytes: number };

/** The server as a client sees it. `createDocumentsClient` builds the whole `DocumentsClient` on top of it. */
export interface DocumentsRemote {
	list(query: DocumentQuery): Promise<DocumentList>;
	get(id: string): Promise<DocumentSummary>;
	create(input: { type: DocumentType; title: string; idempotencyKey: string; source?: string }): Promise<DocumentSummary>;
	rename(id: string, title: string, options?: { expectedTitle?: string }): Promise<DocumentSummary>;
	delete(id: string): Promise<void>;
	connect(id: string, handlers: LiveHandlers): LiveConnection;
	listVersions(id: string, cursor?: string, limit?: number): Promise<{ items: DocumentVersion[]; next?: string; fallen?: FallenText[] }>;
	versionState(id: string, versionId: string): Promise<Uint8Array>;
	uploadAsset(id: string, bytes: Uint8Array, mimeType: string): Promise<AssetRef>;
	getAsset(id: string, assetId: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
	copyAssets(id: string, from: string, assetIds: string[]): Promise<void>;
	putOutputReport(id: string, report: DocumentOutputReport): Promise<void>;
	putOutput(id: string, bytes: Uint8Array): Promise<void>;
	getOutput(id: string): Promise<Uint8Array | undefined>;
	/** Tells the agent that a batch waits for it. True when its session received the message, false when it could not be reached now. */
	announce(document: DocumentSummary, batch: CommentBatch, to: AgentRef): Promise<boolean>;

	/** Folders, links, and the graph, as in `DocumentsClient`. Only of a server that keeps an index of links. */
	setFolder?(id: string, folder: string): Promise<{ id: string; folder: string }>;
	listFolders?(): Promise<DocumentFolder[]>;
	renameFolder?(from: string, to: string): Promise<{ updated: number }>;
	resolveTitle?(title: string): Promise<DocumentMatch[]>;
	links?(id: string, options?: { depth?: 1 | 2 }): Promise<DocumentLinks>;
	graph?(): Promise<DocumentGraph>;

	/** For tables, and only of a server with `TABLE_FEATURE`. `start`: the first bytes of the file. */
	previewCsv?(id: string, start: Uint8Array, format: Partial<CsvFormat>): Promise<CsvPreview>;
	/** In order from 0. Repeating the last one changes nothing. */
	sendCsvChunk?(id: string, importId: string, index: number, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
	/** One change. Repeated, it gives the first answer. */
	commitCsv?(id: string, importId: string, input: CsvCommit, signal: AbortSignal): Promise<ImportResult>;
	/** Forgets the upload, or takes the import back when it was applied. Nothing with this id is accepted afterwards. */
	cancelCsv?(id: string, importId: string): Promise<void>;
	/** Resolves when the server begins to answer. */
	exportCsv?(id: string, input: CsvExport, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>>;
}

/** The message that announces a batch. The comments themselves are read with the document tools. */
export function announcementText(document: DocumentSummary, batch: CommentBatch): string {
	const count = batch.threadIds.length;
	return [
		`[pika documents] The owner sent you ${count} comment${count === 1 ? "" : "s"} on the document ${JSON.stringify(document.title)}.`,
		JSON.stringify({ event: "document.comments", documentId: document.id, documentType: document.type, batchId: batch.id, comments: count }),
		...(batch.note ? [`Note from the owner: ${batch.note.slice(0, 8_000)}`] : []),
		"Read them with document_comments (documentId and batchId above), change the document with document_edit, and answer each one with document_reply. Only the owner resolves comments.",
		"If you already handled this batchId, ignore this message.",
	].join("\n");
}
