import { BackgroundSender } from "./background-sender.ts";
import type { DocumentsClient } from "./client.ts";
import { type LocalStore, localOnlyOf, type MarkDeleted } from "./local.ts";
import type { DocumentsRemote } from "./remote.ts";
import { LiveSession, type SessionOptions } from "./session.ts";
import { DocumentError, type DocumentSummary } from "./types.ts";

const LIST_POLL_MS = 30_000;

export function createDocumentsClient(options: {
	remote: DocumentsRemote;
	local: LocalStore;
	reconnectMs?: SessionOptions["reconnectMs"];
}): DocumentsClient {
	const { remote, reconnectMs } = options;
	let kept: () => ReadonlySet<string> = () => new Set();
	/** Whoever finds out that a document was deleted, what the owner keeps of it is asked for then. */
	const local: LocalStore = Object.create(options.local, {
		markDeleted: { value: (id: string, more?: MarkDeleted) => options.local.markDeleted(id, { ...more, keep: kept().has(id) }) },
	});
	const listeners = new Set<() => void>();
	const changed = () => {
		for (const listener of [...listeners]) listener();
	};
	const announceChange = async <T>(work: Promise<T>): Promise<T> => {
		const result = await work;
		changed();
		return result;
	};
	// Agents create and edit documents without this client taking part, so an open list looks again now and then.
	let poll: ReturnType<typeof setInterval> | undefined;
	const look = () => {
		if (globalThis.document?.visibilityState !== "hidden") changed();
	};

	/** A method that only newer servers have. */
	const needed = <T>(method: T | undefined): T => {
		if (!method) throw new DocumentError("unavailable", "This server has no folders and links of documents");
		return method;
	};

	/** The sessions somebody has open here. */
	const sessions = new Set<LiveSession>();
	const closingSessions = new Map<string, Set<Promise<void>>>();
	/** Documents currently being discarded or deleted locally: BackgroundSender must not start sending them mid-forget. */
	const forgetting = new Map<string, number>();
	const isOpen = (id: string) => (forgetting.get(id) ?? 0) > 0 || [...sessions].some((session) => session.id === id);
	const withForgetting = async (id: string, run: () => Promise<void>): Promise<void> => {
		forgetting.set(id, (forgetting.get(id) ?? 0) + 1);
		try {
			await run();
		} finally {
			const left = (forgetting.get(id) ?? 1) - 1;
			if (left <= 0) forgetting.delete(id);
			else forgetting.set(id, left);
		}
	};
	const sender = new BackgroundSender({ remote, local, isOpen, onSummary: changed, onLocal: changed, ...(reconnectMs && { reconnectMs }) });
	sender.look();

	/**
	 * What renames made here answered, until the list of the server has them. The server writes a new title into its
	 * list a moment later, so an answer from before that still has the old one.
	 */
	const renamed = new Map<string, DocumentSummary>();
	const withTitle = (summary: DocumentSummary): DocumentSummary => {
		const known = renamed.get(summary.id);
		if (!known) return summary;
		if (summary.updatedAt < known.updatedAt) return { ...summary, title: known.title };
		renamed.delete(summary.id);
		return summary;
	};

	let checking = false;
	/**
	 * `listed` is what the server has, the newest first, and with `isAll` all of it. What only this device has was deleted elsewhere, if
	 * the server says so when it is asked. Without the whole list only the few documents are asked for that would be missed.
	 */
	const forgetDeleted = async (listed: readonly DocumentSummary[], isAll: boolean): Promise<void> => {
		if (checking) return;
		checking = true;
		let any = false;
		try {
			const known = new Set(listed.map((summary) => summary.id));
			const here = await local.list();
			const [mine, missing] = [kept(), new Set(kept())];
			for (const { id, deleted, waiting } of here) {
				if (!isAll && !deleted) continue;
				missing.delete(id);
				if (known.has(id) || isOpen(id)) continue;
				if (deleted) {
					if (waiting > 0 || mine.has(id)) continue;
					// What it was kept for is gone.
					await local.markDeleted(id);
					any = true;
				} else missing.add(id);
			}
			for (const id of missing) {
				if (known.has(id) || isOpen(id)) continue;
				try {
					await remote.get(id);
					continue;
				} catch (error) {
					// Without a definite answer the next list asks again.
					if (!(error instanceof DocumentError) || (error.code !== "deleted" && error.code !== "not_found")) break;
				}
				if (isOpen(id)) continue;
				await sender.interrupt(id);
				await local.markDeleted(id);
				any = true;
			}
		} catch {
			// The storage of this device does not answer. The copies stay until it does.
		} finally {
			checking = false;
		}
		if (any) changed();
	};

	return {
		outbox: local.outbox,
		async list(query = {}) {
			const page = await remote.list(query);
			// What a filter leaves out was not deleted.
			if (!query.query?.trim() && query.folder === undefined && !query.tag && !query.cursor) void forgetDeleted(page.items, !page.next);
			return { ...page, items: page.items.map(withTitle) };
		},
		listLocal: () => local.list(),
		async discardLocal(id) {
			await withForgetting(id, async () => {
				await sender.interrupt(id);
				await local.forget(id);
			});
			changed();
		},
		keepDeleted(ids) {
			kept = ids;
		},
		get: (id) => remote.get(id),
		create: (input) => announceChange(remote.create(input)),
		async rename(id, title, options) {
			const summary = await remote.rename(id, title, options);
			renamed.set(id, summary);
			for (const session of sessions) if (session.id === id) session.renamed(summary);
			sender.renamed(summary);
			try {
				await local.saveSummary(id, summary);
			} catch {
				// The document has its new name. Only the copy on this device keeps the old one until it is opened again.
			}
			changed();
			return summary;
		},
		async delete(id, options) {
			if (!options?.discardLocal) {
				const left = await localOnlyOf(local, id);
				if (left.total > 0) {
					throw new DocumentError("conflict", "This document has edits only on this device; sync or discard them before deleting it");
				}
			}
			await remote.delete(id);
			renamed.delete(id);
			await withForgetting(id, async () => {
				await sender.interrupt(id);
				await local.forget(id);
			});
			changed();
		},
		setFolder: async (id, folder) => announceChange(needed(remote.setFolder)(id, folder)),
		listFolders: async () => needed(remote.listFolders)(),
		renameFolder: async (from, to) => announceChange(needed(remote.renameFolder)(from, to)),
		resolveTitle: async (title) => needed(remote.resolveTitle)(title),
		links: async (id, options) => needed(remote.links)(id, options),
		graph: async () => needed(remote.graph)(),
		subscribeList(listener) {
			if (listeners.size === 0) {
				poll = setInterval(look, LIST_POLL_MS);
				globalThis.addEventListener?.("focus", look);
			}
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
				if (listeners.size === 0) {
					clearInterval(poll);
					globalThis.removeEventListener?.("focus", look);
				}
			};
		},
		open(id) {
			// Rule 2: await both any closing background holder and any closing foreground session of this document before claiming.
			const waits: Promise<void>[] = [sender.interrupt(id)];
			const prevClosing = closingSessions.get(id);
			if (prevClosing) waits.push(...prevClosing);
			const waitFor = waits.length === 1 ? waits[0]! : Promise.allSettled(waits).then(() => undefined);
			const session: LiveSession = new LiveSession(id, {
				remote,
				local,
				waitFor,
				onSummary: changed,
				onLocal: changed,
				onClosed: () => {
					const connState = session.connection.get().state;
					const wasUnreachable = connState === "offline" || connState === "reconnecting";
					sessions.delete(session);
					const done = session.waitForClose().catch(() => {});
					let set = closingSessions.get(id);
					if (!set) {
						set = new Set();
						closingSessions.set(id, set);
					}
					set.add(done);
					void done.finally(() => {
						set!.delete(done);
						if (set!.size === 0) closingSessions.delete(id);
						if (wasUnreachable) sender.lookLater();
						else sender.look();
					});
				},
				...(reconnectMs && { reconnectMs }),
			});
			sessions.add(session);
			return session;
		},
	};
}
