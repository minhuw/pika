/** Fail-closed mark-and-sweep scanner for unreferenced R2 `DOCUMENT_ASSETS` in active `DocumentDO` instances. */
import type { DocumentTypeModule } from "@pika/documents";
import { checkProposal, proposedDocument, type ProposalEntry } from "@pika/documents";
import * as Y from "yjs";
import { isAssetId } from "./names.ts";

/** Grace window before an unreferenced R2 asset becomes eligible for reclamation. */
export const UNREFERENCED_ASSET_GRACE_MS = 24 * 60 * 60 * 1000;

const ASSET_ID_LEN = 64;
/**
 * Maximum contiguous lowercase-hex run length over which we enumerate every 64-char sliding window.
 * Binary Yjs headers/footers adjacent to a 64-char hex asset id occasionally contain 1–4 bytes in
 * `[0-9a-f]`; enumerating sliding windows up to 80 bytes catches those without false negatives while
 * staying bounded on arbitrarily long hex dumps.
 */
const SLIDING_RUN_MAX = 80;
const asciiDecoder = new TextDecoder("ascii");

export interface DocumentStorageSummary {
	totalAssets: number;
	totalBytes: number;
	referencedAssets: number;
	referencedBytes: number;
	unreferencedRecentAssets: number;
	unreferencedRecentBytes: number;
	reclaimableAssets: number;
	reclaimableBytes: number;
}

export interface AssetSweepResult {
	scannedR2Objects: number;
	referencedCount: number;
	preservedRecentCount: number;
	deletedAssetIds: string[];
	reclaimedBytes: number;
	nextEligibleAt?: number;
	skippedDueToConcurrentWrite?: boolean;
}

export interface R2AssetObject {
	key: string;
	assetId: string;
	size: number;
	uploadedMs: number;
}

function isLowerHex(code: number): boolean {
	return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}

function recordHexRun(text: string, out: Set<string>): void {
	const len = text.length;
	if (len === ASSET_ID_LEN) {
		out.add(text);
		return;
	}
	if (len <= SLIDING_RUN_MAX) {
		for (let i = 0; i <= len - ASSET_ID_LEN; i++) {
			out.add(text.slice(i, i + ASSET_ID_LEN));
		}
		return;
	}
	for (let i = 0; i + ASSET_ID_LEN <= len; i += ASSET_ID_LEN) {
		out.add(text.slice(i, i + ASSET_ID_LEN));
	}
	out.add(text.slice(len - ASSET_ID_LEN));
}

export function scanStringForAssetIds(input: string, out: Set<string>): void {
	let runStart = -1;
	for (let i = 0; i < input.length; i++) {
		if (isLowerHex(input.charCodeAt(i))) {
			if (runStart === -1) runStart = i;
		} else if (runStart !== -1) {
			if (i - runStart >= ASSET_ID_LEN) {
				recordHexRun(input.slice(runStart, i), out);
			}
			runStart = -1;
		}
	}
	if (runStart !== -1 && input.length - runStart >= ASSET_ID_LEN) {
		recordHexRun(input.slice(runStart), out);
	}
}

export function scanBytesForAssetIds(bytes: Uint8Array, out: Set<string>): void {
	let runStart = -1;
	for (let i = 0; i < bytes.byteLength; i++) {
		if (isLowerHex(bytes[i]!)) {
			if (runStart === -1) runStart = i;
		} else if (runStart !== -1) {
			if (i - runStart >= ASSET_ID_LEN) {
				recordHexRun(asciiDecoder.decode(bytes.subarray(runStart, i)), out);
			}
			runStart = -1;
		}
	}
	if (runStart !== -1 && bytes.byteLength - runStart >= ASSET_ID_LEN) {
		recordHexRun(asciiDecoder.decode(bytes.subarray(runStart)), out);
	}
}

/**
 * Streaming ASCII hex-run scanner across chunked `log` rows (1 MiB parts per `seq`).
 * Keeps O(1) carry state (~SLIDING_RUN_MAX bytes) while catching asset ids split across part boundaries.
 */
class HexByteStreamScanner {
	#carry = "";
	readonly #out: Set<string>;

	constructor(out: Set<string>) {
		this.#out = out;
	}

	push(bytes: Uint8Array): void {
		if (bytes.byteLength === 0) return;
		let start = 0;
		if (this.#carry.length > 0) {
			let prefix = 0;
			while (prefix < bytes.byteLength && isLowerHex(bytes[prefix]!)) prefix++;
			if (prefix === bytes.byteLength) {
				this.#appendCarry(asciiDecoder.decode(bytes));
				return;
			}
			if (prefix > 0) {
				const combined = this.#carry + asciiDecoder.decode(bytes.subarray(0, prefix));
				if (combined.length >= ASSET_ID_LEN) recordHexRun(combined, this.#out);
			} else if (this.#carry.length >= ASSET_ID_LEN) {
				recordHexRun(this.#carry, this.#out);
			}
			this.#carry = "";
			start = prefix + 1;
		}

		let runStart = -1;
		for (let i = start; i < bytes.byteLength; i++) {
			if (isLowerHex(bytes[i]!)) {
				if (runStart === -1) runStart = i;
			} else if (runStart !== -1) {
				if (i - runStart >= ASSET_ID_LEN) {
					recordHexRun(asciiDecoder.decode(bytes.subarray(runStart, i)), this.#out);
				}
				runStart = -1;
			}
		}
		if (runStart !== -1) {
			this.#appendCarry(asciiDecoder.decode(bytes.subarray(runStart)));
		}
	}

	finish(): void {
		if (this.#carry.length >= ASSET_ID_LEN) {
			recordHexRun(this.#carry, this.#out);
		}
		this.#carry = "";
	}

	#appendCarry(segment: string): void {
		const combined = this.#carry + segment;
		if (combined.length <= SLIDING_RUN_MAX) {
			this.#carry = combined;
			return;
		}
		// Flush complete 64-byte chunks so unbounded hex streams stay O(1) memory, retaining the trailing window.
		let offset = 0;
		while (combined.length - offset > SLIDING_RUN_MAX) {
			this.#out.add(combined.slice(offset, offset + ASSET_ID_LEN));
			offset += ASSET_ID_LEN;
		}
		this.#carry = combined.slice(Math.max(offset, combined.length - (ASSET_ID_LEN - 1)));
		if (combined.length - offset >= ASSET_ID_LEN) {
			recordHexRun(combined.slice(offset), this.#out);
		}
	}
}

function toUint8Array(value: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (value instanceof Uint8Array) return value;
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function joinParts(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

function readBlob(sql: SqlStorage, key: string): Uint8Array {
	const rows = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM blobs WHERE key = ? ORDER BY part", key).toArray();
	return rows.length > 0 ? joinParts(rows.map((row) => toUint8Array(row.bytes))) : new Uint8Array(0);
}

function scanUnknownValue(value: unknown, out: Set<string>, seen: Set<object>): void {
	if (value === null || value === undefined) return;
	if (typeof value === "string") {
		scanStringForAssetIds(value, out);
		return;
	}
	if (typeof value !== "object") return;
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		scanBytesForAssetIds(toUint8Array(value), out);
		return;
	}
	if (seen.has(value)) return;
	seen.add(value);
	if (Array.isArray(value)) {
		for (const item of value) scanUnknownValue(item, out, seen);
		return;
	}
	if (value instanceof Y.AbstractType) {
		walkYType(value, out, seen);
		return;
	}
	for (const [k, v] of Object.entries(value)) {
		scanStringForAssetIds(k, out);
		scanUnknownValue(v, out, seen);
	}
}

function scanYContent(content: Y.Item["content"], out: Set<string>, seen: Set<object>): void {
	if (content instanceof Y.ContentType) {
		walkYType(content.type, out, seen);
	} else if (content instanceof Y.ContentAny || content instanceof Y.ContentJSON) {
		for (const item of content.arr) scanUnknownValue(item, out, seen);
	} else if (content instanceof Y.ContentEmbed) {
		scanUnknownValue(content.embed, out, seen);
	} else if (content instanceof Y.ContentBinary) {
		scanBytesForAssetIds(content.content, out);
	} else if (content instanceof Y.ContentString) {
		scanStringForAssetIds(content.str, out);
	} else if (content instanceof Y.ContentFormat) {
		scanStringForAssetIds(content.key, out);
		scanUnknownValue(content.value, out, seen);
	}
}

/**
 * Walks any `Y.AbstractType` (typed OR untyped after `Y.applyUpdate` into a fresh `Y.Doc`)!
 * Untyped `Y.AbstractType.prototype.toJSON()` returns `undefined` in Yjs, so traversing `_start`
 * and `_map` directly guarantees we recover references even when root schemas are unknown and even
 * when a 64-char asset id is split across multiple `Y.ContentString` structs or formatting runs.
 */
function walkYType(type: Y.AbstractType<any>, out: Set<string>, seen: Set<object>): void {
	if (seen.has(type)) return;
	seen.add(type);

	// 1. Sequence items (_start -> right), coalescing adjacent string chunks across inline formatting markers.
	let textBuf = "";
	const flushText = () => {
		if (textBuf.length > 0) {
			scanStringForAssetIds(textBuf, out);
			textBuf = "";
		}
	};
	for (let item = type._start; item !== null; item = item.right) {
		if (item.deleted) continue;
		const { content } = item;
		if (content instanceof Y.ContentString) {
			textBuf += content.str;
		} else if (content instanceof Y.ContentFormat) {
			scanStringForAssetIds(content.key, out);
			scanUnknownValue(content.value, out, seen);
		} else {
			flushText();
			scanYContent(content, out, seen);
		}
	}
	flushText();

	// 2. Map entries (_map).
	for (const [key, item] of type._map) {
		scanStringForAssetIds(key, out);
		if (item.deleted) continue;
		scanYContent(item.content, out, seen);
	}
}

function walkYDoc(doc: Y.Doc, out: Set<string>): void {
	const seen = new Set<object>();
	for (const [rootName, root] of doc.share) {
		scanStringForAssetIds(rootName, out);
		walkYType(root, out, seen);
		// Also inspect `.toJSON()` when the root is already typed (e.g., live `Y.Doc`).
		const json = root.toJSON() as unknown;
		if (json !== undefined) scanUnknownValue(json, out, seen);
	}
}

const PAGE_BLOB_KEY = /^page:([^:]+)(?::(\d+))?$/;
const SAFE_TBL_NAME = /^tbl_[A-Za-z0-9_]+$/;

/**
 * Applies every open Review proposal onto a clone of `liveYDoc` exactly as
 * accepting it would, then walks the resulting state for asset references.
 *
 * Raw regex scanning of the stored `proposal:<id>` payload can miss a 64-hex
 * asset id split across the live document and a `replace_text` suffix (or
 * carried inside a placed-review payload), so the applied state is the only
 * trustworthy mark. FAIL-CLOSED: any proposal that cannot be applied cleanly
 * (missing patch, unresolved dependencies/pending structs, failing the
 * authority's own `checkProposal`, or an apply that throws) throws, aborting
 * the sweep with ZERO deletions.
 */
function scanProposedDocument(
	liveYDoc: Y.Doc,
	module: DocumentTypeModule,
	entries: readonly ProposalEntry[],
	out: Set<string>,
): void {
	const open = entries.filter((entry) => entry.edit.status === "open");
	if (open.length === 0) return;
	for (const entry of open) {
		if (!entry.patch) throw new Error(`Asset GC aborted: open proposal ${entry.edit.id} has no patch to apply`);
	}
	// Authority-side cleanliness gate: each proposal must pass the same check
	// the accept path runs. A proposal whose base no longer matches the live
	// document is outdated, not applicable, so it cannot be marked from.
	// Placed-review modules (slides/diagram) carry JSON place deltas, not
	// Yjs updates: `checkProposal` would mis-decode them, so they are gated
	// by `proposedDocument`'s own conflict reporting below instead.
	if (!module.reviewPlaces) {
		for (const entry of open) {
			const check = checkProposal(liveYDoc, entry.patch!, module);
			if (!check.ok) {
				throw new Error(`Asset GC aborted: open proposal ${entry.edit.id} cannot be applied cleanly (${check.why})`);
			}
		}
	}
	const { doc, skipped } = proposedDocument(liveYDoc, module, entries);
	try {
		if (skipped.length > 0) {
			throw new Error(`Asset GC aborted: proposals could not be applied cleanly (${skipped.join(", ")})`);
		}
		if (doc.store.pendingStructs || doc.store.pendingDs) {
			throw new Error("Asset GC aborted: a proposal has unresolved dependencies against the live document");
		}
		walkYDoc(doc, out);
	} finally {
		doc.destroy();
	}
}

/**
 * Collects every 64-char lowercase hex asset id referenced anywhere in a `DocumentDO`'s SQLite state
 * (and optional live `Y.Doc`).
 *
 * FAIL-CLOSED: Any SQLite or Yjs decode error propagates to the caller so asset GC aborts with ZERO deletions.
 */
export function collectReferencedAssetIds(
	sql: SqlStorage,
	liveYDoc?: Y.Doc,
	proposals?: { module: DocumentTypeModule; entries: readonly ProposalEntry[] },
): Set<string> {
	const referenced = new Set<string>();

	// 1. Live Yjs document (catches split strings across uncompacted structs),
	//    plus every open proposal applied onto a clone of it: accepting a
	//    proposal must never resurrect a reference to an already-swept asset.
	if (liveYDoc) {
		walkYDoc(liveYDoc, referenced);
		if (proposals) scanProposedDocument(liveYDoc, proposals.module, proposals.entries, referenced);
	} else if (proposals && proposals.entries.some((entry) => entry.edit.status === "open")) {
		throw new Error("Asset GC aborted: open proposals cannot be applied without a live document");
	}

	// 2. All non-asset `records` rows (meta, versions, threads/comments, batches, changes, proposals, etc.).
	for (const row of sql.exec<{ value: string }>("SELECT value FROM records WHERE kind != 'asset'")) {
		if (typeof row.value === "string") scanStringForAssetIds(row.value, referenced);
	}

	// 3. All `blobs` rows (raw byte scan + Yjs state decode for base, versions, page-past, and grouped table pages).
	const blobKeys = sql
		.exec<{ key: string }>("SELECT DISTINCT key FROM blobs ORDER BY key")
		.toArray()
		.map((row) => row.key);

	const pageGroups = new Map<string, { baseKey?: string; updateKeys: Array<{ index: number; key: string }> }>();
	const otherKeys: string[] = [];

	for (const key of blobKeys) {
		const pageMatch = PAGE_BLOB_KEY.exec(key);
		if (pageMatch) {
			const rowId = pageMatch[1]!;
			const updateIndex = pageMatch[2];
			let group = pageGroups.get(rowId);
			if (!group) {
				group = { updateKeys: [] };
				pageGroups.set(rowId, group);
			}
			if (updateIndex === undefined) group.baseKey = key;
			else group.updateKeys.push({ index: Number(updateIndex), key });
		} else {
			otherKeys.push(key);
		}
	}

	for (const key of otherKeys) {
		const bytes = readBlob(sql, key);
		scanBytesForAssetIds(bytes, referenced);
		if (key === "base" || key.startsWith("version:") || key.startsWith("page-past:")) {
			const tmp = new Y.Doc();
			try {
				Y.applyUpdate(tmp, bytes);
				walkYDoc(tmp, referenced);
			} finally {
				tmp.destroy();
			}
		}
	}

	for (const group of pageGroups.values()) {
		group.updateKeys.sort((a, b) => a.index - b.index);
		const tmp = new Y.Doc({ guid: "page" });
		try {
			if (group.baseKey !== undefined) {
				const baseBytes = readBlob(sql, group.baseKey);
				scanBytesForAssetIds(baseBytes, referenced);
				Y.applyUpdate(tmp, baseBytes);
			}
			for (const { key } of group.updateKeys) {
				const updateBytes = readBlob(sql, key);
				scanBytesForAssetIds(updateBytes, referenced);
				Y.applyUpdate(tmp, updateBytes);
			}
			walkYDoc(tmp, referenced);
		} finally {
			tmp.destroy();
		}
	}

	// 4. All `log` rows (streamed per `seq` in `part` order with boundary carry so revertible history is preserved).
	let currentSeq: number | null = null;
	let stream = new HexByteStreamScanner(referenced);
	for (const row of sql.exec<{ seq: number; bytes: ArrayBuffer }>("SELECT seq, bytes FROM log ORDER BY seq, part")) {
		if (currentSeq !== row.seq) {
			if (currentSeq !== null) stream.finish();
			currentSeq = row.seq;
			stream = new HexByteStreamScanner(referenced);
		}
		stream.push(toUint8Array(row.bytes));
	}
	if (currentSeq !== null) stream.finish();

	// 5. All `tbl_*` SQLite tables for table documents (file cells, tbl_past, tbl_log, tbl_marks, tbl_staged, tbl_export_past, etc.).
	const tableNames = sql
		.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'tbl_%'")
		.toArray()
		.map((row) => row.name);
	for (const name of tableNames) {
		if (!SAFE_TBL_NAME.test(name)) {
			throw new Error(`Refusing to scan unexpected SQLite table name during asset GC: ${name}`);
		}
		for (const row of sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM "${name}"`)) {
			for (const value of Object.values(row)) {
				if (typeof value === "string") {
					scanStringForAssetIds(value, referenced);
				} else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
					scanBytesForAssetIds(toUint8Array(value), referenced);
				}
			}
		}
	}

	return referenced;
}

/**
 * Lists all R2 asset objects belonging to one document under `prefix`.
 * Skips non-asset keys (such as `<prefix>output`), and fails closed if any R2 object lacks a valid `uploaded` timestamp.
 */
export async function listDocumentAssetsInR2(bucket: R2Bucket, prefix: string): Promise<R2AssetObject[]> {
	const objects: R2AssetObject[] = [];
	let cursor: string | undefined;
	for (;;) {
		const listed = await bucket.list({ prefix, limit: 1_000, ...(cursor !== undefined && { cursor }) });
		for (const object of listed.objects) {
			if (!object.key.startsWith(prefix)) continue;
			const suffix = object.key.slice(prefix.length);
			if (!isAssetId(suffix)) continue;
			const uploadedMs = object.uploaded instanceof Date ? object.uploaded.getTime() : Number.NaN;
			if (!Number.isFinite(uploadedMs)) {
				throw new Error(`R2 asset ${object.key} is missing a valid uploaded timestamp`);
			}
			objects.push({
				key: object.key,
				assetId: suffix,
				size: object.size,
				uploadedMs,
			});
		}
		if (!listed.truncated) break;
		if (!listed.cursor) {
			throw new Error(`R2 list for ${prefix} was truncated without a cursor`);
		}
		cursor = listed.cursor;
	}
	return objects;
}
