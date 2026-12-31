/** The pages of rows: one Yjs document each, stored beside the table in the same transactions. */
import {
	type AgentOp,
	type Author,
	DocumentError,
	type DocumentTypeModule,
	fromBase64,
	type JsonValue,
	DOCUMENT_LIMITS as LIMITS,
	toBase64,
} from "@pika/documents";
import { restoreContent, revertChange } from "@pika/documents/authority";
import type { DocumentStorage } from "@pika/documents/storage";
import type { RowId } from "@pika/documents/table";
import * as Y from "yjs";
import type { PageChange, PageWriter, RowPages } from "../engine/index.ts";
import { canonical } from "../engine/schema.ts";
import { hash } from "../engine/values.ts";

/** Updates are stored one by one, and written into one piece after so many of them. */
const COMPACT_UPDATES = 50;
const COMPACT_BYTES = 256 * 1024;
/** Pages in memory. Any other one is read again when it is needed. */
const CACHED = 20;
/** Counted for each entry of a version, besides its state. */
const PAST_ENTRY_BYTES = 100;

export interface PageEvent {
	type: "page";
	rowId: RowId;
	bytes: Uint8Array;
	/** Set when an agent wrote it. */
	changeId?: string;
	source?: unknown;
}
interface Page {
	doc: Y.Doc;
	/** Stored updates that are not in the base yet, and their bytes. */
	updates: number;
	waiting: number;
	/** Upper bound of the encoded size. */
	size: number;
	/** Null before the first write; undefined when an older build wrote the page. */
	first: FirstWrite | null | undefined;
}
/** The change that wrote the page first, and the hash of what it left. Without `changeId` the page was written alone, and was empty before. */
interface FirstWrite {
	changeId?: string;
	/** Taken once, when somebody else writes. Null when the content could not be read. */
	hash?: string | null;
}
/**
 * The last writer is noted with every write, because the record is stored then anyway. A build that does not know the note drops it, and
 * the page counts as written by somebody.
 */
interface PageRecord extends Partial<PageWriter> {
	updates: number;
	first?: FirstWrite;
}
const OWNER: Author = { kind: "owner" };
/**
 * What a page was at a version. It is kept when the page is written for the first time after its newest version, so a version costs nothing
 * until then. A page without an entry at a version was the same at the next one that has an entry, or is still the same.
 */
interface PastRecord {
	rowId: RowId;
	/** Of the state; 0 when there was no page yet, and then no blob. */
	bytes: number;
	hasContent: boolean;
}
const pastKind = (versionId: string) => `page-past:${versionId}`;
const pastKey = (versionId: string, rowId: RowId) => `page-past:${versionId}:${rowId}`;
/** What an agent's change did to a page: the state before it, and the update. */
const undoKey = (changeId: string, rowId: RowId, part: "before" | "update") => `page-undo:${changeId}:${rowId}:${part}`;
/** Nothing reads the `guid`. Yjs would make a random one, which took 40% of the time to copy 10,000 pages. */
const newDoc = () => new Y.Doc({ guid: "page" });
/** Runs with the same formatting are one, however the edits left them. */
function plain(value: unknown): unknown {
	if (value instanceof Y.Text) {
		const runs: { insert: unknown; attributes?: unknown }[] = [];
		for (const { insert, attributes } of value.toDelta() as typeof runs) {
			const last = runs.at(-1);
			if (typeof insert === "string" && typeof last?.insert === "string" && canonical(last.attributes) === canonical(attributes)) last.insert += insert;
			else runs.push({ insert: plain(insert), attributes });
		}
		return { text: runs, attributes: value.getAttributes() };
	}
	if (value instanceof Y.Map) return { map: Object.fromEntries([...value.entries()].map(([key, item]) => [key, plain(item)])) };
	if (value instanceof Y.Array) return { array: value.toArray().map(plain) };
	if (value instanceof Y.AbstractType) throw new Error(`cannot compare a ${value.constructor.name}`);
	return { value };
}
const updateOf = (update: Uint8Array): Uint8Array => {
	if (update.byteLength > LIMITS.updateBytes) throw new DocumentError("too_large", `One edit is at most ${LIMITS.updateBytes} bytes`, { limit: LIMITS.updateBytes });
	try {
		Y.decodeUpdate(update);
	} catch {
		throw new DocumentError("invalid_request", "Malformed update");
	}
	return update;
};

export class TablePages implements RowPages {
	readonly #storage: DocumentStorage;
	readonly #module: DocumentTypeModule;
	/** The one used last is last. */
	#pages = new Map<RowId, Page>();
	#events: PageEvent[] = [];
	/** Ids, the oldest first. */
	readonly #versions: { all(): string[]; newest(): string | undefined };

	constructor(storage: DocumentStorage, module: DocumentTypeModule, versions: { all(): string[]; newest(): string | undefined }) {
		this.#storage = storage;
		this.#module = module;
		this.#versions = versions;
	}

	// ------------------------------------------------------------------ storage

	#page(rowId: RowId): Page {
		let page = this.#pages.get(rowId);
		if (page) this.#pages.delete(rowId);
		else {
			const base = this.#storage.getBlob(`page:${rowId}`);
			const record = this.#storage.getRecord("page", rowId) as PageRecord | undefined;
			const updates = record?.updates ?? 0;
			const doc = newDoc();
			if (base) Y.applyUpdate(doc, base);
			page = { doc, updates, waiting: 0, size: base?.byteLength ?? 0, first: record ? record.first : null };
			for (let i = 0; i < updates; i++) {
				const update = this.#storage.getBlob(`page:${rowId}:${i}`);
				if (!update) throw new Error(`update ${i} of the page of ${rowId} is missing`);
				Y.applyUpdate(doc, update);
				page.waiting += update.byteLength;
			}
			page.size += page.waiting;
		}
		this.#pages.set(rowId, page);
		for (const [id, { doc }] of this.#pages) {
			if (this.#pages.size <= CACHED) break;
			doc.destroy();
			this.#pages.delete(id);
		}
		return page;
	}
	#write(rowId: RowId, update: Uint8Array, { author, changeId }: PageWriter, source?: unknown): void {
		const page = this.#page(rowId);
		if (page.size + update.byteLength > LIMITS.documentBytes) {
			// The bound counts deleted content too, so measure before refusing.
			const copy = this.#copy(page);
			Y.applyUpdate(copy, update);
			const size = Y.encodeStateAsUpdate(copy).byteLength;
			copy.destroy();
			if (size > LIMITS.documentBytes) throw new DocumentError("too_large", `The page would be larger than ${LIMITS.documentBytes} bytes`, { limit: LIMITS.documentBytes });
			page.size = size;
		}
		this.#keepPast(rowId, page);
		const { first } = page;
		if (first === null) page.first = changeId === undefined ? {} : { changeId };
		else if (first?.changeId !== undefined && first.hash === undefined && first.changeId !== changeId) page.first = { ...first, hash: this.#hashOf(page.doc) };
		Y.applyUpdate(page.doc, update);
		if (page.updates + 1 >= COMPACT_UPDATES || page.waiting + update.byteLength >= COMPACT_BYTES) {
			const base = Y.encodeStateAsUpdate(page.doc);
			this.#storage.putBlob(`page:${rowId}`, base);
			for (let i = 0; i < page.updates; i++) this.#storage.deleteBlob(`page:${rowId}:${i}`);
			Object.assign(page, { updates: 0, waiting: 0, size: base.byteLength });
		} else {
			this.#storage.putBlob(`page:${rowId}:${page.updates++}`, update);
			page.waiting += update.byteLength;
			page.size += update.byteLength;
		}
		this.#storage.putRecord("page", rowId, { updates: page.updates, author, ...(changeId !== undefined && { changeId }), ...(page.first && { first: page.first }) } satisfies PageRecord as unknown as JsonValue);
		this.#events.push({ type: "page", rowId, bytes: update, ...(author.kind === "agent" && changeId !== undefined && { changeId }), ...(source !== undefined && { source }) });
	}

	/** Of the content, not of the Yjs state: the same after any edits that lead to the same. Null when it cannot be told. */
	#hashOf(doc: Y.Doc): string | null {
		const { roots } = this.#module;
		const { pendingStructs, pendingDs } = doc.store;
		if (pendingStructs !== null || pendingDs !== null || [...doc.share.keys()].some((name) => !(name in roots))) return null;
		try {
			const text = canonical(Object.entries(roots).map(([name, kind]) => plain(kind === "text" ? doc.getText(name) : kind === "map" ? doc.getMap(name) : doc.getArray(name))));
			return `${text.length}:${hash(text)}`;
		} catch {
			return null;
		}
	}
	isAsAdded(rowId: RowId, changeId: string): boolean {
		let page: Page;
		try {
			page = this.#page(rowId);
		} catch {
			// A page that cannot be read keeps its row.
			return false;
		}
		const { doc, first } = page;
		if (!first) return false;
		// When another one wrote first, the row was added without a page.
		const added = first.changeId === changeId ? first.hash : this.#hashOf(newDoc());
		return typeof added === "string" && added === this.#hashOf(doc);
	}

	// ------------------------------------------------------------------ versions

	#keepPast(rowId: RowId, { doc, size }: Page): void {
		const version = this.#versions.newest();
		if (version === undefined || this.#storage.getRecord(pastKind(version), rowId)) return;
		const state = size > 0 ? Y.encodeStateAsUpdate(doc) : new Uint8Array();
		this.#putPast(version, { rowId, bytes: state.byteLength, hasContent: this.hasContent(rowId) }, state);
		this.#countPast(state.byteLength + PAST_ENTRY_BYTES);
	}
	#putPast(version: string, record: PastRecord, state: Uint8Array): void {
		this.#storage.putRecord(pastKind(version), record.rowId, record as unknown as JsonValue);
		if (record.bytes > 0) this.#storage.putBlob(pastKey(version, record.rowId), state);
	}
	#pastOf(version: string): PastRecord[] {
		return this.#storage.listRecords(pastKind(version)) as unknown as PastRecord[];
	}
	/** Of all states that are kept for versions. */
	get pastBytes(): number {
		return (this.#storage.getRecord("page-past", "bytes") as number | undefined) ?? 0;
	}
	#countPast(change: number): void {
		this.#storage.putRecord("page-past", "bytes", this.pastBytes + change);
	}
	/** Pages that were written since the version, with the version that has what they were then. */
	#writtenSince(versionId: string): Map<RowId, { version: string; record: PastRecord }> {
		const all = this.#versions.all();
		const found = new Map<RowId, { version: string; record: PastRecord }>();
		const at = all.indexOf(versionId);
		// A version that is gone meanwhile has nothing.
		for (const version of at < 0 ? [] : all.slice(at)) {
			for (const record of this.#pastOf(version)) if (!found.has(record.rowId)) found.set(record.rowId, { version, record });
		}
		return found;
	}
	#pastState(version: string, { rowId, bytes }: PastRecord): Uint8Array | undefined {
		if (bytes === 0) return undefined;
		const state = this.#storage.getBlob(pastKey(version, rowId));
		if (!state) throw new Error(`the page of ${rowId} at version ${version} is missing`);
		return state;
	}
	contentAt(versionId: string): { rowId: RowId; hasContent: boolean }[] {
		return [...this.#writtenSince(versionId).values()].map(({ record: { rowId, hasContent } }) => ({ rowId, hasContent }));
	}
	/** The Yjs document of the page at the version; undefined when there was none. */
	stateAt(versionId: string, rowId: RowId): Uint8Array | undefined {
		const past = this.#writtenSince(versionId).get(rowId);
		if (past) return this.#pastState(past.version, past.record);
		const page = this.#page(rowId);
		return page.size > 0 ? Y.encodeStateAsUpdate(page.doc) : undefined;
	}
	/** Writes the old content of each page as an edit, and returns the pages that are others now. */
	restore(versionId: string, exists: (rowId: RowId) => boolean): RowId[] {
		const restored: RowId[] = [];
		for (const [rowId, { version, record }] of this.#writtenSince(versionId)) {
			if (!exists(rowId)) continue;
			const old = new Y.Doc();
			const copy = this.#copy(this.#page(rowId));
			try {
				const state = this.#pastState(version, record);
				if (state) Y.applyUpdate(old, state);
				const before = Y.encodeStateVector(copy);
				let changed = false;
				copy.on("update", () => void (changed = true));
				this.#restoreInto(copy, old);
				if (!changed) continue;
				this.#write(rowId, Y.encodeStateAsUpdate(copy, before), { author: OWNER });
				restored.push(rowId);
			} finally {
				copy.destroy();
				old.destroy();
			}
		}
		return restored;
	}
	#restoreInto(live: Y.Doc, old: Y.Doc): void {
		live.transact(() => (this.#module.restore ? this.#module.restore(live, old) : restoreContent(live, old, this.#module.roots)));
	}
	/** A version was deleted. The one before it takes over what it lacks; without one it goes. */
	versionGone(versionId: string, before: string | undefined): void {
		for (const record of this.#pastOf(versionId)) {
			const { rowId, bytes } = record;
			if (before !== undefined && !this.#storage.getRecord(pastKind(before), rowId)) this.#putPast(before, record, this.#pastState(versionId, record) ?? new Uint8Array());
			else this.#countPast(-bytes - PAST_ENTRY_BYTES);
			this.#storage.deleteRecord(pastKind(versionId), rowId);
			if (bytes > 0) this.#storage.deleteBlob(pastKey(versionId, rowId));
		}
	}

	#copy({ doc }: Page): Y.Doc {
		const copy = new Y.Doc();
		Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
		return copy;
	}
	/** Rows that have a page, also an empty one. */
	rowIds(): RowId[] {
		return this.#storage.recordIds("page");
	}
	delete(rowId: RowId): void {
		const updates = (this.#storage.getRecord("page", rowId) as PageRecord | undefined)?.updates ?? 0;
		for (let i = 0; i < updates; i++) this.#storage.deleteBlob(`page:${rowId}:${i}`);
		this.#storage.deleteBlob(`page:${rowId}`);
		this.#storage.deleteRecord("page", rowId);
		this.#pages.get(rowId)?.doc.destroy();
		this.#pages.delete(rowId);
	}
	/** Something was rolled back: what is in memory may never have been stored. */
	forget(): void {
		for (const { doc } of this.#pages.values()) doc.destroy();
		this.#pages.clear();
		this.#events = [];
	}
	/** What was written since the last call. Take it once the write cannot be taken back any more by the engine alone. */
	events(): PageEvent[] {
		return this.#events.splice(0);
	}

	// ------------------------------------------------------------------ the owner

	missing(rowId: RowId, vector: Uint8Array): Uint8Array {
		const { doc } = this.#page(rowId);
		try {
			return Y.encodeStateAsUpdate(doc, vector);
		} catch {
			throw new DocumentError("invalid_request", "Malformed state vector");
		}
	}
	hasContent(rowId: RowId): boolean {
		const { doc } = this.#page(rowId);
		return Object.entries(this.#module.roots).some(([name, kind]) => {
			if (kind === "map") return doc.getMap(name).size > 0;
			return (kind === "text" ? doc.getText(name) : doc.getArray(name)).length > 0;
		});
	}
	apply(rowId: RowId, update: Uint8Array, source: unknown): void {
		this.#write(rowId, updateOf(update), { author: OWNER }, source);
	}

	// ------------------------------------------------------------------ called by the engine inside its transaction

	read(rowId: RowId, request: { cursor?: string; maxBytes: number }): { content: string; next?: string } | undefined {
		return this.hasContent(rowId) ? this.#module.read(this.#page(rowId).doc, request) : undefined;
	}
	lastWriter(rowId: RowId): Partial<PageWriter> | undefined {
		return this.#storage.getRecord("page", rowId) as unknown as PageRecord | undefined;
	}
	create(rowId: RowId, markdown: string, by: PageChange): void {
		const doc = new Y.Doc();
		try {
			doc.transact(() => this.#module.initialize(doc, { title: "", source: markdown }));
			this.#write(rowId, updateOf(Y.encodeStateAsUpdate(doc)), by);
		} finally {
			doc.destroy();
		}
	}
	contentOf(rowId: RowId): Uint8Array {
		const fresh = newDoc();
		try {
			this.#restoreInto(fresh, this.#page(rowId).doc);
			return Y.encodeStateAsUpdate(fresh);
		} finally {
			fresh.destroy();
		}
	}
	put(rowId: RowId, content: Uint8Array, by: PageWriter): void {
		this.#write(rowId, content, by);
	}
	edit(rowId: RowId, ops: AgentOp[], by: PageChange): boolean {
		if (ops.length === 0 || ops.length > LIMITS.opsPerEdit || ops.some((op) => typeof op?.op !== "string")) {
			throw new DocumentError("invalid_operation", `The edit of a page has 1 to ${LIMITS.opsPerEdit} operations, each with \`op\``);
		}
		const copy = this.#copy(this.#page(rowId));
		try {
			const before = Y.encodeStateAsUpdate(copy);
			const vector = Y.encodeStateVector(copy);
			copy.transact(() => this.#module.apply(copy, ops));
			const update = updateOf(Y.encodeStateAsUpdate(copy, vector));
			this.#write(rowId, update, by);
			this.#keepUndo(by.changeId, rowId, before, update);
		} finally {
			copy.destroy();
		}
		return this.hasContent(rowId);
	}
	pageChanges() {
		return new Set(this.#events.map((e) => e.rowId));
	}
	snapshot(rowId: string) {
		return toBase64(Y.encodeStateAsUpdate(this.#page(rowId).doc));
	}
	applySnapshot(rowId: string, after: string, by: Pick<PageChange, "changeId" | "author">) {
		const before = Y.encodeStateAsUpdate(this.#page(rowId).doc);
		if (!after) throw new DocumentError("conflict", "This page can no longer be restored.");
		const update = Y.diffUpdate(fromBase64(after), Y.encodeStateVectorFromUpdate(before));
		this.#write(rowId, update, by);
		this.#keepUndo(by.changeId, rowId, before, update);
		return this.hasContent(rowId);
	}
	rolledBack(): void {
		this.forget();
	}

	// ------------------------------------------------------------------ taking an agent's change back

	#undoRows(changeId: string): RowId[] {
		return (this.#storage.getRecord("page-undo", changeId) as RowId[] | undefined) ?? [];
	}
	#keepUndo(changeId: string, rowId: RowId, before: Uint8Array, update: Uint8Array): void {
		const rows = this.#undoRows(changeId);
		if (rows.includes(rowId)) {
			const key = undoKey(changeId, rowId, "update");
			this.#storage.putBlob(key, Y.mergeUpdates([this.#storage.getBlob(key)!, update]));
			return;
		}
		this.#storage.putBlob(undoKey(changeId, rowId, "before"), before);
		this.#storage.putBlob(undoKey(changeId, rowId, "update"), update);
		this.#storage.putRecord("page-undo", changeId, [...rows, rowId]);
	}
	/** Takes back what the change did to pages. Those that somebody edited at the same place since stay as they are. */
	revert(changeId: string, exists: (rowId: RowId) => boolean): { undone: RowId[]; refused: { rowId: RowId; detail: string }[] } {
		const undone: RowId[] = [];
		const refused: { rowId: RowId; detail: string }[] = [];
		for (const rowId of this.#undoRows(changeId)) {
			if (!exists(rowId)) continue;
			const { doc } = this.#page(rowId);
			const [before, update] = [this.#storage.getBlob(undoKey(changeId, rowId, "before"))!, this.#storage.getBlob(undoKey(changeId, rowId, "update"))!];
			const vectorAfter = Y.encodeStateVectorFromUpdate(Y.mergeUpdates([before, update]));
			const outcome = revertChange({
				base: before,
				// Everything written since, as one update.
				updates: [{ bytes: update, isChange: true }, { bytes: Y.encodeStateAsUpdate(doc, vectorAfter), isChange: false }],
				roots: this.#module.roots,
				liveVector: Y.encodeStateVector(doc),
			});
			if (outcome.ok) {
				this.#write(rowId, outcome.update, { author: OWNER });
				undone.push(rowId);
			} else refused.push({ rowId, detail: outcome.detail });
		}
		return { undone, refused };
	}
	/** Changes that have something to take back. */
	undoIds(): string[] {
		return this.#storage.recordIds("page-undo");
	}
	/** The change is kept or taken back, or too old for it. */
	forgetUndo(changeId: string): void {
		const rows = this.#undoRows(changeId);
		if (rows.length === 0) return;
		for (const rowId of rows) for (const part of ["before", "update"] as const) this.#storage.deleteBlob(undoKey(changeId, rowId, part));
		this.#storage.deleteRecord("page-undo", changeId);
	}
}
