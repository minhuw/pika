/** Local document snapshots (`snapshots` store only) paired with the shared `@pika/outbox`. */
import { createMemoryDevice, createOutbox, type Device, type Entry, type Holder, type HolderPut, openDatabase, Outbox } from "@pika/outbox";
import type { DocumentCommand } from "./commands.ts";
import type { CellValue, ColumnId, PastedText, RefusedEdit, RowId, SelectOption, TableOp } from "./table.ts";
import type { DocumentErrorCode, DocumentSummary, LocalDocument, RefusedComment, Thread } from "./types.ts";

export const docAddress = (documentId: string): string => `doc:${documentId}`;
export const docIdOf = (address: string): string | undefined => (address.startsWith("doc:") ? address.slice(4) : undefined);

export interface SnapshotState {
	/** Encoded document as last seen, for opening it offline. */
	state?: Uint8Array;
	summary?: DocumentSummary;
	threads?: Thread[];
	/** Deleted on another device while edits waited here. */
	deleted?: true;
}

/**
 * One that was refused. With `comment` it is no edit of a table, but a comment in a document of any type, and `rows` is empty. The same
 * with `lost`: words typed locally into a container this page already knew was deleted elsewhere.
 */
export type RefusedItem = RefusedEdit & { readonly comment?: Omit<RefusedComment, "id" | "message">; readonly lost?: string };
/** `place`: the update has only the place of a new comment, whose words are in a `command`. */
export type UnsavedItem =
	| { update: Uint8Array; place?: true }
	| { command: DocumentCommand; quote?: string; code?: DocumentErrorCode }
	| { table: TableItem }
	| { page: RowPageItem }
	| { refused: RefusedItem };
/** An edit of the page of a row. */
export interface RowPageItem {
	rowId: RowId;
	update: Uint8Array;
	/** What the page had besides, as far as no earlier item on this device has it: the update continues it, and the server can lose it with the row. */
	base?: Uint8Array;
	/** The text of the row in the primary column, when it was another one than in the item before. */
	title?: string;
	/** Plain text captured when a page update is refused and becomes `returned`. */
	text?: string;
}
/** An edit of a table, or the reversal of one. The change id is repeated with it, so that it never applies twice. `paste`: only for this device, and never sent. */
export type TableItem = { changeId: string; ops: TableOp[]; paste?: PastedText } | { changeId: string; target: string };

export interface MarkDeleted {
	keep?: boolean;
	summary?: DocumentSummary | undefined;
}

export interface LocalStore {
	readonly outbox: Outbox;
	list(): Promise<LocalDocument[]>;
	loadSnapshot(documentId: string): Promise<SnapshotState>;
	/** Saves the snapshot, then removes the confirmed outbox entries in `contained` through `holder`. */
	saveSnapshot(
		documentId: string,
		snapshot: { state: Uint8Array; summary: DocumentSummary; threads: Thread[] },
		contained?: readonly string[],
		holder?: Holder,
	): Promise<void>;
	/** A new summary for a document that has a snapshot, whose state stays. Does nothing for others. */
	saveSummary(documentId: string, summary: DocumentSummary): Promise<void>;
	/** The server no longer has the document: forgets it, or keeps it marked while edits wait or `keep` says so. */
	markDeleted(documentId: string, options?: MarkDeleted): Promise<void>;
	/** Everything about the document (snapshot and all outbox entries, whoever holds them). */
	forget(documentId: string): Promise<void>;
}

export const SESSION_KINDS = new Set(["yjs", "command", "table", "page"]);
export const isSessionKind = (kind: string): boolean => SESSION_KINDS.has(kind);

export interface SingleCellEdit {
	readonly rowId: RowId;
	readonly columnId: ColumnId;
	readonly value: CellValue;
	readonly created: readonly SelectOption[];
}

/** Returns the cell details when `table` is a single non-paste cell edit with a non-empty value (not a clear or checkbox toggle). */
export function singleCellOf(table: TableItem): SingleCellEdit | undefined {
	if (!("ops" in table) || table.paste) return undefined;
	let found: { rowId: RowId; columnId: ColumnId; value: CellValue } | undefined;
	const created: SelectOption[] = [];
	for (const op of table.ops) {
		if (op.op === "option.add") {
			created.push(...op.options);
			continue;
		}
		if (op.op !== "cells.set") return undefined;
		for (const row of op.rows) {
			for (const [columnId, value] of Object.entries(row.cells)) {
				if (found || value === null || typeof value === "boolean" || value === "" || (Array.isArray(value) && value.length === 0)) return undefined;
				found = { rowId: row.rowId, columnId, value };
			}
		}
	}
	return found ? { ...found, created } : undefined;
}

export const kindOfItem = (item: UnsavedItem): string => {
	if ("update" in item) return "yjs";
	if ("command" in item) return "command";
	if ("table" in item) return "table";
	if ("page" in item) return "page";
	if (item.refused.lost !== undefined) return "lost";
	if (item.refused.comment !== undefined) return "command";
	if (item.refused.page !== undefined) return "page";
	return "table";
};

function tableWordsOf(table: TableItem): string {
	if (!("ops" in table)) return "";
	if (table.paste?.text) return table.paste.text;
	const parts: string[] = [];
	const pushCell = (value: unknown) => {
		if (typeof value === "string" && value) parts.push(value);
		else if (typeof value === "number") parts.push(String(value));
		else if (value && typeof value === "object" && "url" in value && typeof (value as { url?: unknown }).url === "string") {
			parts.push((value as { url: string }).url);
		}
	};
	for (const op of table.ops) {
		if (op.op === "cells.set" || op.op === "rows.insert") {
			for (const row of op.rows) {
				if (row.cells) for (const value of Object.values(row.cells)) pushCell(value);
			}
		} else if (op.op === "rows.move" && op.set) {
			for (const value of Object.values(op.set)) pushCell(value);
		} else if (op.op === "range.set") {
			for (const row of op.values) for (const value of row) pushCell(value);
		} else if (op.op === "column.add" && op.column.name) {
			parts.push(op.column.name);
		} else if ((op.op === "column.update" || op.op === "option.update" || op.op === "view.update") && op.name) {
			parts.push(op.name);
		} else if (op.op === "option.add") {
			for (const option of op.options) if (option.name) parts.push(option.name);
		} else if (op.op === "view.add" && op.view.name) {
			parts.push(op.view.name);
		}
	}
	return parts.join("\n");
}

export const wordsOfItem = (item: UnsavedItem): string => {
	if ("command" in item && "text" in item.command) return item.command.text;
	if ("table" in item) return tableWordsOf(item.table);
	if ("page" in item) return item.page.text ?? "";
	if ("refused" in item) return item.refused.comment?.text ?? item.refused.lost ?? item.refused.page?.text ?? item.refused.paste?.text ?? "";
	return "";
};

export const entryForItem = (
	id: string,
	item: UnsavedItem,
	opts: { state?: Entry["state"]; theirs?: true; reason?: string } = {},
): HolderPut<UnsavedItem> => ({
	id,
	kind: kindOfItem(item),
	state: opts.state ?? ("refused" in item ? "returned" : "pending"),
	words: wordsOfItem(item),
	data: item,
	...(opts.theirs && { theirs: true as const }),
	...(opts.reason !== undefined && { reason: opts.reason }),
});

/** Drops auxiliary paste source text (only when `ops` still holds the values) or row-page base when storage quota is tight. */
export function withoutAuxiliary(item: UnsavedItem): UnsavedItem {
	if ("page" in item && item.page.base) {
		const { base: _, ...page } = item.page;
		return { page };
	}
	if ("table" in item && "paste" in item.table && item.table.paste?.text !== undefined) {
		const { text: _, ...paste } = item.table.paste;
		return { table: { ...item.table, paste } };
	}
	return item;
}

export function trimDocEntry(entry: Entry): Entry | undefined {
	if (!entry.address.startsWith("doc:") || typeof entry.data !== "object" || entry.data === null) return undefined;
	const item = entry.data as UnsavedItem;
	const slim = withoutAuxiliary(item);
	return slim === item ? undefined : { ...entry, words: wordsOfItem(slim), data: slim };
}

/** Keeps table/refused `changeId` equal to `entry.id` when holder carry-over mints a new id (Rule 1 & 6). */
export function rekeyDocEntry(entry: Entry, newId: string): Entry {
	if (!entry.address.startsWith("doc:") || typeof entry.data !== "object" || entry.data === null) return { ...entry, id: newId };
	const item = entry.data as UnsavedItem;
	if ("table" in item && item.table.changeId !== newId) {
		return { ...entry, id: newId, data: { ...item, table: { ...item.table, changeId: newId } } };
	}
	if ("refused" in item && item.refused.changeId !== newId) {
		return { ...entry, id: newId, data: { ...item, refused: { ...item.refused, changeId: newId } } };
	}
	return { ...entry, id: newId };
}

/** Only this device has it and it is listed/counted: not text of others, not confirmed, not open in a living window, and not an unposted comment draft while the document lives. */
export const isOnlyHere = (entry: Entry): boolean =>
	!entry.theirs && entry.state !== "confirmed" && entry.state !== "open" && entry.kind !== "draft";

/** Everything this device keeps of a document that remains unconfirmed on the server: deleting it would forget all of it. */
export interface LocalOnlyCounts {
	/** Comment drafts that were never posted. */
	readonly drafts: number;
	/** Table cells the server refused, or returned table entries with a single cell. */
	readonly cells: number;
	/** Field and title entries the server refused. */
	readonly fields: number;
	/** Edits, comments, table changes, and row pages that still wait to be sent (typed body edits included). */
	readonly unsynced: number;
	/** Returned entries besides cells and fields: refused replies or edits, and lost texts that cannot be saved. */
	readonly refused: number;
	/** Sum of every category above. */
	readonly total: number;
}

const LOCAL_ONLY_ZERO: LocalOnlyCounts = { drafts: 0, cells: 0, fields: 0, unsynced: 0, refused: 0, total: 0 };

const isCellEntry = (entry: Entry): boolean => {
	if (entry.kind === "cell") return true;
	if (entry.kind !== "table") return false;
	const item = entry.data as UnsavedItem | undefined;
	return item !== undefined && typeof item === "object" && "table" in item && singleCellOf(item.table) !== undefined;
};

/** Counts the outbox entries of one document that would be lost if this device forgot it. */
export function countLocalOnly(entries: readonly Entry[]): LocalOnlyCounts {
	let drafts = 0;
	let cells = 0;
	let fields = 0;
	let unsynced = 0;
	let refused = 0;
	for (const entry of entries) {
		if (entry.theirs || entry.state === "confirmed") continue;
		if (entry.kind === "draft") {
			drafts++;
			continue;
		}
		if (entry.state === "returned") {
			if (entry.kind === "field" || entry.kind === "title") fields++;
			else if (isCellEntry(entry)) cells++;
			else refused++;
		} else {
			// `open` and `pending`: still only on this device and not confirmed by the server yet.
			unsynced++;
		}
	}
	const total = drafts + cells + fields + unsynced + refused;
	return total === 0 ? LOCAL_ONLY_ZERO : { drafts, cells, fields, unsynced, refused, total };
}

/** Reads the outbox once and counts what deleting `documentId` would forget. */
export async function localOnlyOf(local: Pick<LocalStore, "outbox">, documentId: string): Promise<LocalOnlyCounts> {
	const listing = (await local.outbox.list()).find((item) => item.address === docAddress(documentId));
	return countLocalOnly(listing?.entries ?? []);
}
const isOnlyHereWhenDeleted = (entry: Entry): boolean =>
	!entry.theirs && entry.state !== "confirmed" && (entry.kind === "draft" || entry.state !== "open");
const keepsDocument = (entry: Entry): boolean => !entry.theirs && entry.state !== "confirmed";

/** An item as its author counts edits: the page of a row once, however often a key was pressed. */
function editOf(entry: Entry): { edit?: string; isTyped?: true } {
	const item = entry.data as UnsavedItem | undefined;
	if (!item || typeof item !== "object") return { edit: entry.id };
	if ("update" in item) return item.place ? {} : { isTyped: true };
	if ("page" in item) return { edit: `page:${item.page.rowId}` };
	return { edit: "table" in item ? item.table.changeId : "refused" in item ? item.refused.changeId : entry.id };
}

function countEdits(edits: ReturnType<typeof editOf>[], isTable: boolean): number | undefined {
	// The document of a table has only the places of its comments.
	if (!isTable && edits.some(({ isTyped }) => isTyped)) return undefined;
	return new Set(edits.flatMap(({ edit }) => edit ?? [])).size;
}

export const editsOnlyHere = (entries: readonly Entry[], isTable: boolean): number | undefined =>
	countEdits(entries.filter(isOnlyHere).map(editOf), isTable);

function combineList(snapshots: Iterable<[string, SnapshotState]>, listings: readonly { address: string; entries: readonly Entry[] }[]): LocalDocument[] {
	const found = new Map<string, LocalDocument>();
	for (const [id, { summary, deleted }] of snapshots) {
		if (summary || deleted) found.set(id, { id, waiting: 0, ...(summary && { summary }), ...(deleted && { deleted }) });
	}
	const byDoc = new Map<string, readonly Entry[]>();
	for (const listing of listings) {
		const id = docIdOf(listing.address);
		if (!id || listing.entries.length === 0) continue;
		byDoc.set(id, listing.entries);
		if (!found.has(id)) found.set(id, { id, waiting: 0 });
	}
	return [...found.values()].map((doc) => {
		const list = byDoc.get(doc.id) ?? [];
		const visible = list.filter(doc.deleted ? isOnlyHereWhenDeleted : isOnlyHere);
		const waiting = visible.length;
		const edits = countEdits(visible.map(editOf), doc.summary?.type === "table");
		return { ...doc, waiting, ...(edits && { edits }) };
	});
}

interface SnapshotBacking {
	all(): Promise<Iterable<[string, SnapshotState]>>;
	get(id: string): Promise<SnapshotState>;
	put(id: string, snapshot: SnapshotState): Promise<void>;
	saveSummary(id: string, summary: DocumentSummary): Promise<void>;
	delete(id: string): Promise<void>;
}

function buildLocalStore(snapshots: SnapshotBacking, outbox: Outbox): LocalStore {
	return {
		outbox,
		list: async () => {
			const [snaps, listings] = await Promise.all([snapshots.all(), outbox.list()]);
			return combineList(snaps, listings);
		},
		loadSnapshot: (id) => snapshots.get(id),
		saveSnapshot: async (id, snapshot, contained = [], holder?: Holder) => {
			await snapshots.put(id, { ...snapshot });
			if (contained.length > 0 && holder && holder.ended.get() === undefined) {
				const stillConfirmed = contained.filter((key) => holder.get(key)?.state === "confirmed");
				if (stillConfirmed.length > 0) await holder.letGo(stillConfirmed, { because: "contained in the snapshot" });
			}
		},
		saveSummary: (id, summary) => snapshots.saveSummary(id, summary),
		markDeleted: async (id, { keep = false, summary } = {}) => {
			const address = docAddress(id);
			const listing = (await outbox.list()).find((item) => item.address === address);
			const entries = listing?.entries ?? [];
			if (!keep && !entries.some(keepsDocument)) {
				await snapshots.delete(id);
				if (entries.length > 0) await outbox.removeAll(address);
			} else {
				const prev = await snapshots.get(id);
				await snapshots.put(id, { ...(summary && { summary }), ...prev, deleted: true });
			}
		},
		forget: async (id) => {
			await outbox.removeAll(docAddress(id));
			await snapshots.delete(id);
		},
	};
}

export function createMemoryLocalStore(device: Device = createMemoryDevice()): LocalStore {
	const map = new Map<string, SnapshotState>();
	const outbox = new Outbox(device, { openThrottleMs: 0, trim: trimDocEntry, rekey: rekeyDocEntry });
	return buildLocalStore(
		{
			all: async () => map.entries(),
			get: async (id) => ({ ...(map.get(id) ?? {}) }),
			put: async (id, snapshot) => void map.set(id, snapshot),
			saveSummary: async (id, summary) => {
				const cur = map.get(id);
				if (cur?.summary) map.set(id, { ...cur, summary });
			},
			delete: async (id) => void map.delete(id),
		},
		outbox,
	);
}

const request = <T>(req: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
	});

const SNAPSHOT_IO_TIMEOUT_MS = 5_000;

const withTimeout = <T>(promise: Promise<T>, label: string): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			reject(new Error(label));
		}, SNAPSHOT_IO_TIMEOUT_MS);
		void promise.then(
			(value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				reject(error);
			},
		);
	});

/** `scope` separates servers and accounts that share one browser profile. Snapshots live in `pika-documents-snapshots:${scope}`, entries in `pika-outbox:${scope}`. */
export function createIndexedDbLocalStore(scope: string): LocalStore {
	const outbox = createOutbox(scope, { trim: trimDocEntry, rekey: rekeyDocEntry });
	const snapshotsDb = openDatabase({
		name: `pika-documents-snapshots:${scope}`,
		version: 1,
		upgrade: (db) => {
			if (!db.objectStoreNames?.contains?.("snapshots")) db.createObjectStore("snapshots");
		},
	});
	const runWithTimeout = <T>(run: (db: IDBDatabase) => Promise<T>, label: string): Promise<T> =>
		withTimeout(snapshotsDb.withRetry(run), label);
	const write = (run: (store: IDBObjectStore) => void) =>
		runWithTimeout(async (db) => {
			const tx = db.transaction(["snapshots"], "readwrite");
			const done = new Promise<void>((resolve, reject) => {
				tx.oncomplete = () => resolve();
				tx.onabort = tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
			});
			run(tx.objectStore("snapshots"));
			await done;
		}, "IndexedDB snapshot write timed out");
	const each = <C extends IDBCursor>(req: IDBRequest<C | null>, use: (cursor: C) => void) =>
		new Promise<void>((resolve, reject) => {
			req.onsuccess = () => {
				const cursor = req.result;
				if (!cursor) return resolve();
				use(cursor);
				cursor.continue();
			};
			req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
		});
	return buildLocalStore(
		{
			all: () =>
				runWithTimeout(async (db) => {
					const found: [string, SnapshotState][] = [];
					await each(db.transaction(["snapshots"]).objectStore("snapshots").openCursor(), ({ key, value }) => {
						const { summary, deleted } = value as SnapshotState;
						found.push([String(key), { ...(summary && { summary }), ...(deleted && { deleted }) }]);
					});
					return found;
				}, "IndexedDB snapshot list timed out"),
			get: (id) =>
				runWithTimeout(
					async (db) => ((await request(db.transaction(["snapshots"]).objectStore("snapshots").get(id))) as SnapshotState | undefined) ?? {},
					"IndexedDB snapshot read timed out",
				),
			put: (id, snapshot) => write((store) => void store.put(snapshot, id)),
			saveSummary: (id, summary) =>
				write((store) => {
					const saved = store.get(id) as IDBRequest<SnapshotState | undefined>;
					saved.onsuccess = () => {
						if (saved.result?.summary) store.put({ ...saved.result, summary }, id);
					};
				}),
			delete: (id) => write((store) => void store.delete(id)),
		},
		outbox,
	);
}
