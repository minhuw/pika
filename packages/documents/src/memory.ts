/** All of Pika documents in one process: the same authority, hub, and session as in production, with a pretended network. */
import { DocumentAuthority, type SharedAuthority } from "./authority.ts";
import type { DocumentsClient } from "./client.ts";
import { createDocumentsClient } from "./documents-client.ts";
import { newId, sha256Hex } from "./encoding.ts";
import { DocumentHub, type HubConnection } from "./hub.ts";
import { createMemoryLocalStore, type LocalStore } from "./local.ts";
import { type AgentOp, createModuleRegistry, type DocumentTypeModule } from "./module.ts";
import { announcementText, type CsvCommit, type DocumentsRemote } from "./remote.ts";
import { createMemoryStorage } from "./storage.ts";
import type { CsvExport, CsvFormat, CsvPreview, ImportResult } from "./table.ts";
import {
	type AgentChange,
	type AgentRef,
	acceptsAsset,
	DOCUMENT_LIMITS,
	isBetterKnown,
	DocumentError,
	type DocumentSummary,
	type DocumentType,
} from "./types.ts";
import { CLOSE_DELETED } from "./wire.ts";

/** CSV of a table: what the routes of the server call. Arguments as in `DocumentsRemote`. */
export interface MemoryCsv {
	preview(start: Uint8Array, format: Partial<CsvFormat>): CsvPreview;
	receive(importId: string, index: number, bytes: Uint8Array): void;
	commit(importId: string, input: CsvCommit): Promise<ImportResult>;
	cancel(importId: string): Promise<void>;
	export(input: CsvExport): IterableIterator<Uint8Array>;
}
/** The server half of one document. The events of a type stay between its authority and its hub. */
export interface MemoryHost {
	authority: SharedAuthority<any>;
	hub: Pick<DocumentHub, "receive" | "left" | "showAgent">;
	csv?: MemoryCsv;
}
/** A type whose content is no Yjs document. */
export interface MemoryType {
	type: DocumentType;
	create(input: { id: string; title: string; source?: string; now: () => number; connections: () => Iterable<HubConnection> }): MemoryHost;
}
interface MemoryDocument extends MemoryHost {
	connections: Set<HubConnection>;
	assets: Map<string, { bytes: Uint8Array; mimeType: string }>;
	output?: Uint8Array;
}

export interface MemoryClient {
	client: DocumentsClient;
	/** Offline closes the connections and refuses new ones; requests fail with `unavailable`. */
	setOnline(online: boolean): void;
	/** Holds messages back in both directions, in order, until `resume()`: for edits that cross each other. */
	pause(): void;
	resume(): void;
	/** How long every message and every answer travels, in milliseconds. 0 at the beginning. */
	setDelay(ms: number): void;
}
export type FailableOperation = keyof DocumentsRemote;

export interface MemoryDocuments extends MemoryClient {
	/** Another device of the owner on the same documents. Give it the same `local` to pretend a reload. */
	addClient(options?: { local?: LocalStore }): MemoryClient;
	/** What the agent tools do on the server. */
	agent(agent: AgentRef): {
		edit(
			documentId: string,
			ops: AgentOp[],
			options?: { turnId?: string; changeId?: string; proposal?: string },
		): { change: AgentChange; output: string };
		read(
			documentId: string,
			options?: { address?: string; cursor?: string; maxBytes?: number; proposal?: string },
		): { content: string; next?: string };
		comments(
			documentId: string,
			options?: { batchId?: string; status?: "open" | "resolved" | "all" },
		): ReturnType<DocumentAuthority["agentComments"]>;
		reply(documentId: string, threadId: string, text: string): void;
		output(documentId: string): ReturnType<DocumentAuthority["agentOutput"]>;
	};
	/** Announcements so far, newest last. `agentsReachable = false` pretends that their node is off. */
	announcements: { to: AgentRef; text: string; batchId: string }[];
	agentsReachable: boolean;
	/** The next call of this operation, on any client, fails with the error. */
	failNext(operation: FailableOperation, error?: DocumentError): void;
	/** Creates a document on the server at once. */
	add(input: { id?: string; type: DocumentType; title: string; source?: string }): DocumentSummary;
	/** Of a Yjs document. */
	authority(documentId: string): DocumentAuthority;
	connections(documentId: string): Iterable<HubConnection>;
}

export function createMemoryDocuments(options: {
	modules: readonly DocumentTypeModule[];
	types?: readonly MemoryType[];
	seed?: readonly { id?: string; type: DocumentType; title: string; source?: string }[];
	now?: () => number;
}): MemoryDocuments {
	const registry = createModuleRegistry(options.modules);
	const now = options.now ?? Date.now;
	const documents = new Map<string, MemoryDocument>();
	const created = new Map<string, string>();
	const failures = new Map<FailableOperation, DocumentError[]>();

	const find = (id: string): MemoryDocument => {
		const found = documents.get(id);
		if (!found) throw new DocumentError("not_found", "The document does not exist");
		return found;
	};
	const csvOf = (id: string): MemoryCsv => {
		const { csv, authority } = find(id);
		if (!csv) throw new DocumentError("unsupported_type", `Documents of type "${authority.summary().type}" have no CSV`);
		return csv;
	};
	const yjsOf = (id: string): DocumentAuthority => {
		const { authority } = find(id);
		if (!(authority instanceof DocumentAuthority)) throw new DocumentError("unsupported_type", `Documents of type "${authority.summary().type}" have no Yjs content`);
		return authority;
	};
	const add = (input: { id?: string; type: DocumentType; title: string; source?: string }): DocumentSummary => {
		const id = input.id ?? newId("doc");
		const connections = new Set<HubConnection>();
		const { title, source } = input;
		const other = options.types?.find((type) => type.type === input.type);
		if (other) {
			const host = other.create({ id, title, ...(source !== undefined && { source }), now, connections: () => connections });
			// Read anew each time: a type can pretend that its server slept.
			documents.set(id, {
				get authority() {
					return host.authority;
				},
				get hub() {
					return host.hub;
				},
				get csv() {
					return host.csv;
				},
				connections,
				assets: new Map(),
			});
			return host.authority.summary();
		}
		const module = registry.get(input.type);
		const hub: DocumentHub = new DocumentHub({ authority: () => authority, connections: () => connections, now });
		const authority: DocumentAuthority = DocumentAuthority.create(
			{ storage: createMemoryStorage(), module, now, emit: (event) => hub.publish(event) },
			{ id, title, ...(source !== undefined && { source }) },
		);
		documents.set(id, { authority, hub, connections, assets: new Map() });
		return authority.summary();
	};
	for (const seed of options.seed ?? []) add(seed);

	const shared: Pick<MemoryDocuments, "announcements" | "agentsReachable"> = { announcements: [], agentsReachable: true };

	const addClient = ({ local = createMemoryLocalStore() }: { local?: LocalStore } = {}): MemoryClient => {
		let online = true;
		let paused = false;
		let delay = 0;
		/** On the way in both directions, in order. */
		const queue: (() => void)[] = [];
		const open = new Set<() => void>();
		const travel = () => {
			const arrive = () => {
				if (!paused) queue.shift()?.();
			};
			if (delay > 0) setTimeout(arrive, delay);
			else queueMicrotask(arrive);
		};
		const deliver = (run: () => void) => {
			queue.push(run);
			travel();
		};
		const travelled = () => (delay > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delay)) : Promise.resolve());
		const enter = async (operation: FailableOperation) => {
			await travelled();
			if (!online) throw new DocumentError("unavailable", "Offline");
			const failure = failures.get(operation)?.shift();
			if (failure) throw failure;
		};
		const remote: DocumentsRemote = {
			async list({ query, cursor, limit = 50 }) {
				await enter("list");
				const wanted = query?.trim().toLowerCase();
				const all = [...documents.values()]
					.map((d) => d.authority.summary())
					.filter((s) => !wanted || s.title.toLowerCase().includes(wanted))
					.sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
				const start = cursor ? Number(cursor) : 0;
				const types = [...registry.types(), ...(options.types ?? []).map(({ type }) => type)];
				return { items: all.slice(start, start + limit), ...(start + limit < all.length && { next: String(start + limit) }), types };
			},
			async get(id) {
				await enter("get");
				return find(id).authority.summary();
			},
			async create({ idempotencyKey, ...input }) {
				await enter("create");
				const existing = created.get(idempotencyKey);
				if (existing) return find(existing).authority.summary();
				const summary = add(input);
				created.set(idempotencyKey, summary.id);
				return summary;
			},
			async rename(id, title, options) {
				await enter("rename");
				find(id).authority.execute({
					type: "rename",
					title,
					...(options?.expectedTitle !== undefined && { expectedTitle: options.expectedTitle }),
				});
				return find(id).authority.summary();
			},
			async delete(id) {
				await enter("delete");
				const document = documents.get(id);
				documents.delete(id);
				for (const connection of document?.connections ?? []) connection.close(CLOSE_DELETED, "The document was deleted");
			},
			connect(id, handlers) {
				let connected = true;
				const document = documents.get(id);
				const failure = failures.get("connect")?.shift();
				const end = (code: number, reason: string) => {
					if (!connected) return;
					connected = false;
					open.delete(drop);
					if (document?.connections.delete(connection)) document.hub.left(connection);
					queueMicrotask(() => handlers.onClose(code, reason));
				};
				const drop = () => end(1006, "offline");
				const connection: HubConnection = {
					clientId: undefined,
					send: (data) => deliver(() => connected && handlers.onMessage(typeof data === "string" ? data : data.slice())),
					// Messages sent before the close still arrive first.
					close: (code, reason) => deliver(() => end(code, reason)),
				};
				if (!online || failure) queueMicrotask(drop);
				else if (!document) queueMicrotask(() => end(CLOSE_DELETED, "The document does not exist"));
				else {
					open.add(drop);
					document.connections.add(connection);
					deliver(() => connected && handlers.onOpen());
				}
				return {
					send: (data) => deliver(() => connected && document?.hub.receive(connection, typeof data === "string" ? data : data.slice())),
					close: () => end(1000, "closed"),
				};
			},
			async listVersions(id, cursor, limit) {
				await enter("listVersions");
				return find(id).authority.listVersions(cursor, limit);
			},
			async versionState(id, versionId) {
				await enter("versionState");
				return yjsOf(id).versionState(versionId);
			},
			async uploadAsset(id, bytes, mimeType) {
				await enter("uploadAsset");
				const { assets, authority } = find(id);
				if (!acceptsAsset(authority.summary().type, mimeType)) throw new DocumentError("invalid_request", `Files of type ${mimeType} are not supported`);
				if (bytes.byteLength > DOCUMENT_LIMITS.assetBytes) {
					throw new DocumentError("too_large", `A file is at most ${DOCUMENT_LIMITS.assetBytes} bytes`, { limit: DOCUMENT_LIMITS.assetBytes });
				}
				const assetId = await sha256Hex(bytes);
				const known = assets.get(assetId);
				if (!known || isBetterKnown(known.mimeType, mimeType)) assets.set(assetId, { bytes: bytes.slice(), mimeType });
				return { id: assetId, mimeType: assets.get(assetId)!.mimeType, size: bytes.byteLength };
			},
			async getAsset(id, assetId) {
				await enter("getAsset");
				const asset = find(id).assets.get(assetId);
				if (!asset) throw new DocumentError("not_found", "This file is not part of the document");
				return asset;
			},
			async copyAssets(id, from, assetIds) {
				await enter("copyAssets");
				const [{ assets: target, authority }, { assets: source }] = [find(id), find(from)];
				const { type } = authority.summary();
				for (const assetId of assetIds) {
					const asset = source.get(assetId);
					if (!asset) throw new DocumentError("not_found", "This file is not part of the other document");
					if (!acceptsAsset(type, asset.mimeType)) throw new DocumentError("invalid_request", `Files of type ${asset.mimeType} are not supported`);
					const known = target.get(assetId);
					if (!known || isBetterKnown(known.mimeType, asset.mimeType)) target.set(assetId, asset);
				}
			},
			async putOutputReport(id, report) {
				await enter("putOutputReport");
				yjsOf(id).setOutputReport(report);
			},
			async putOutput(id, bytes) {
				await enter("putOutput");
				yjsOf(id).requireOutput();
				if (bytes.byteLength > DOCUMENT_LIMITS.outputBytes) throw new DocumentError("too_large", `An output is at most ${DOCUMENT_LIMITS.outputBytes} bytes`, { limit: DOCUMENT_LIMITS.outputBytes });
				find(id).output = bytes.slice();
			},
			async getOutput(id) {
				await enter("getOutput");
				return find(id).output;
			},
			async announce(document, batch, to) {
				await enter("announce");
				if (!shared.agentsReachable) return false;
				shared.announcements.push({ to, text: announcementText(document, batch), batchId: batch.id });
				return true;
			},
			async previewCsv(id, start, format) {
				await enter("previewCsv");
				return csvOf(id).preview(start.slice(), format);
			},
			async sendCsvChunk(id, importId, index, bytes) {
				await enter("sendCsvChunk");
				csvOf(id).receive(importId, index, bytes.slice());
			},
			async commitCsv(id, importId, input) {
				await enter("commitCsv");
				const result = await csvOf(id).commit(importId, input);
				// The rows are there, but the answer is lost.
				if (!online) throw new DocumentError("unavailable", "Offline");
				return result;
			},
			async cancelCsv(id, importId) {
				await enter("cancelCsv");
				await csvOf(id).cancel(importId);
			},
			async exportCsv(id, input, signal) {
				await enter("exportCsv");
				const pieces = csvOf(id).export(input);
				const stop = () => void pieces.return?.();
				if (signal.aborted) stop();
				else signal.addEventListener("abort", stop, { once: true });
				return (async function* () {
					try {
						for (const piece of pieces) {
							yield piece;
							await travelled();
							if (!online) throw new DocumentError("unavailable", "Offline");
						}
					} finally {
						signal.removeEventListener("abort", stop);
						stop();
					}
				})();
			},
		};
		return {
			client: createDocumentsClient({ remote, local, reconnectMs: () => 5 }),
			setOnline(next) {
				online = next;
				if (!next) for (const drop of [...open]) drop();
			},
			pause() {
				paused = true;
			},
			resume() {
				paused = false;
				for (const _ of [...queue]) travel();
			},
			setDelay(ms) {
				delay = ms;
			},
		};
	};

	return Object.assign(shared, addClient(), {
		addClient,
		agent: (agent: AgentRef): ReturnType<MemoryDocuments["agent"]> => ({
			edit(id, ops, { turnId = "turn", changeId = newId("chg"), proposal } = {}) {
				const { hub } = find(id);
				const result = yjsOf(id).applyAgentEdit({ agent, turnId, changeId, ops, ...(proposal !== undefined && { proposal }) });
				hub.showAgent(agent, result.change.anchors[0]);
				return result;
			},
			read: (id, request = {}) => yjsOf(id).agentRead({ maxBytes: 64 * 1024, ...request }, agent),
			comments: (id, request = {}) => find(id).authority.agentComments({ agent, ...request }),
			output: (id) => yjsOf(id).agentOutput(),
			reply: (id, threadId, text) => find(id).authority.agentReply({ agent, threadId, messageId: newId("msg"), text }),
		}),
		failNext(operation: FailableOperation, error = new DocumentError("unavailable", "Failed on purpose")) {
			failures.set(operation, [...(failures.get(operation) ?? []), error]);
		},
		add,
		authority: yjsOf,
		connections: (id: string) => find(id).connections,
	});
}
