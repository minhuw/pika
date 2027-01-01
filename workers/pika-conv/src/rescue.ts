import { apply, type Op } from "@earendil-works/chord/delta";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { type EntryRecord, type InboxItem, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { utf8ByteLength } from "./auth.ts";
import { type HistoryReader, HistoryUnavailableError, SealAttemptExpiredError } from "./history.ts";
import { stripCompactionSummaryWrapper } from "./projector.ts";
import { IncrementalSha256 } from "./sha256.ts";
import {
	EXPORT_PAGE_MAX_BYTES,
	MAX_SQLITE_BIND_PARAMS,
	RESCUE_INBOX_DELTA_PAGE_MAX_BYTES,
	RESCUE_INBOX_DELTA_PAGE_ROWS,
} from "./types.ts";

const textEncoder = new TextEncoder();

export interface NormalizedWireEntry {
	id: number;
	entryId: string;
	conversationId: EntryRecord["conversationId"];
	kind: string;
	type: "message" | "compaction" | "system" | "custom";
	role?: string;
	timestamp?: number;
	head?: EntryRecord["head"];
	edits?: EntryRecord["edits"];
	message?: Record<string, unknown>;
	summary?: string;
	customType?: string;
	content?: unknown;
	data?: unknown;
	truncated?: boolean;
}

/** Splits an array into chunks of at most `chunkSize` (default `<= 90` SQLite bind params; P1-05). */
export function chunkArray<T>(items: readonly T[], chunkSize = MAX_SQLITE_BIND_PARAMS): T[][] {
	const safeSize = Math.max(1, Math.min(MAX_SQLITE_BIND_PARAMS, Math.trunc(chunkSize)));
	const chunks: T[][] = [];
	for (let i = 0; i < items.length; i += safeSize) {
		chunks.push(items.slice(i, i + safeSize));
	}
	return chunks;
}

function extractTextFromWireUserContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: "text"; text: string } =>
				Boolean(b) &&
				typeof b === "object" &&
				(b as { type?: unknown }).type === "text" &&
				typeof (b as { text?: unknown }).text === "string",
		)
		.map((b) => b.text)
		.join("\n");
}

/**
 * Normalizes a `pi-durable` `EntryRecord` into the canonical lightweight wire shape consumed
 * by `apps/web` WITHOUT duplicating heavy raw `model` / `data` payloads once mapped into
 * `message` / `summary` / `content` (RFC-010 P1-06).
 */
export function normalizeEntryForWire(entry: EntryRecord): NormalizedWireEntry {
	const id = Number(entry.id);
	const entryId = `e_${id}`;
	const firstMsg = entry.model?.[0] as
		| (Record<string, unknown> & { role?: unknown; content?: unknown; timestamp?: unknown })
		| undefined;
	const timestamp =
		typeof firstMsg?.timestamp === "number" && Number.isFinite(firstMsg.timestamp)
			? firstMsg.timestamp
			: undefined;
	const baseMeta = {
		id,
		entryId,
		conversationId: entry.conversationId,
		kind: entry.kind,
		...(entry.head !== undefined ? { head: entry.head } : {}),
		...(entry.edits !== undefined ? { edits: entry.edits } : {}),
		...(timestamp !== undefined ? { timestamp } : {}),
	};

	if (entry.kind === "pi.user" || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result") {
		const fallbackRole =
			entry.kind === "pi.user" ? "user" : entry.kind === "pi.assistant" ? "assistant" : "toolResult";
		const role = typeof firstMsg?.role === "string" ? firstMsg.role : fallbackRole;
		const message = firstMsg ? { ...firstMsg, role } : { role };
		return {
			...baseMeta,
			type: "message",
			role,
			message,
		};
	}

	if (entry.kind === "pi.compaction") {
		const rawText =
			firstMsg && firstMsg.role === "user" ? extractTextFromWireUserContent(firstMsg.content) : "";
		const summary = stripCompactionSummaryWrapper(rawText);
		return {
			...baseMeta,
			type: "compaction",
			summary,
		};
	}

	if (entry.kind === "pi.system") {
		const message = firstMsg ? { ...firstMsg, role: "system" } : { role: "system" };
		return {
			...baseMeta,
			type: "system",
			role: "system",
			message,
		};
	}

	const customType = entry.kind === "pika.language" ? "language" : entry.kind;
	const dataObj =
		entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
			? (entry.data as Record<string, unknown>)
			: undefined;
	const content =
		dataObj && dataObj.content !== undefined
			? dataObj.content
			: firstMsg?.content !== undefined
				? firstMsg.content
				: entry.data;

	// Retain lightweight non-content metadata (e.g., `display: false` on `pika.language`) without duplicating `content`
	let lightData: Record<string, unknown> | undefined;
	if (dataObj) {
		const rest: Record<string, unknown> = {};
		let hasKeys = false;
		for (const [k, v] of Object.entries(dataObj)) {
			if (k === "content") continue;
			rest[k] = v;
			hasKeys = true;
		}
		if (hasKeys) lightData = rest;
	}

	return {
		...baseMeta,
		type: "custom",
		role: "custom",
		customType,
		...(content !== undefined ? { content } : {}),
		...(lightData !== undefined ? { data: lightData } : {}),
	};
}

export class SchemaSkewError extends Error {
	readonly storedVersion: number;
	readonly supportedVersion: number;

	constructor(storedVersion: number, supportedVersion: number) {
		super(
			`Pi SQLite schema version ${storedVersion} is newer than supported version ${supportedVersion}`,
		);
		this.name = "SchemaSkewError";
		this.storedVersion = storedVersion;
		this.supportedVersion = supportedVersion;
	}
}

export interface RescueInboxResult {
	items: InboxItem[];
	incomplete: boolean;
	reason?: string;
}

export type SqliteReader = Pick<SqliteDatabase, "get" | "all">;

export interface AtomicExportSnapshot {
	schemaVersion: number;
	snapshotMaxEntryId: number;
	inboxItems: InboxItem[];
	inboxIncomplete: boolean;
	inboxIncompleteReason?: string;
}

export interface CanonicalExportManifest {
	snapshotMaxEntryId: number;
	sealedEntryId: number;
	sealedEntryCount: number;
	sealedInboxCount: number;
	sealedSha256: string;
	totalBytes: number;
	incomplete: boolean;
	incompleteReason?: string;
	inboxItems: readonly InboxItem[];
}

export interface ExportBundleResult {
	ndjson: string;
	sealedEntryId: number;
	sealedEntryCount: number;
	sealedInboxCount: number;
	sealedSha256: string;
	incomplete: boolean;
	incompleteReason?: string;
}

/**
 * Shared canonical NDJSON line encoder for a committed `pi_entry` (used by BOTH streaming
 * `seal` manifest computation and streaming `GET /export` so two encoders can never diverge).
 */
export function encodeCanonicalExportEntryLine(entry: EntryRecord): string {
	return `${JSON.stringify({ type: "pi_entry", entry })}\n`;
}

/**
 * Shared canonical NDJSON line encoder for a queued `cloud_pending_inbox` trailer.
 */
export function encodeCanonicalExportInboxLine(item: InboxItem): string {
	return `${JSON.stringify({
		type: "cloud_pending_inbox",
		submissionId: item.id,
		mode: item.mode,
		...(item.mode === "write"
			? { entry: item.entry }
			: {
					content: item.content,
					...(item.entry !== undefined ? { entry: item.entry } : {}),
					...(item.onAbort !== undefined ? { onAbort: item.onAbort } : {}),
				}),
	})}\n`;
}

/**
 * Checks `pi_durable_schema.version` read-only without running migrations or creating tables.
 * Returns `0` when the schema table does not yet exist; throws `SchemaSkewError` if newer than supported.
 */
export async function checkPiSchemaVersionReadOnly(db: SqliteReader): Promise<number> {
	const tbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_durable_schema'`,
	);
	if (!tbl) return 0;
	const row = await db.get<{ version: number }>(
		`SELECT version FROM pi_durable_schema WHERE singleton = 1`,
	);
	const version = Number(row?.version ?? 0);
	if (version > CURRENT_SQLITE_SCHEMA_VERSION) {
		throw new SchemaSkewError(version, CURRENT_SQLITE_SCHEMA_VERSION);
	}
	return version;
}

export interface RescueReadInboxOptions {
	pageBudgetBytes?: number;
	maxRowsPerPage?: number;
}

/**
 * Version-pinned zero-migration read-only `pi_document_revisions` base+delta rescue reader
 * for `pi.inbox` (RFC-010 §4.2.5). Works even when `SQLITE_FULL` prevents opening `Harness`,
 * paginating delta revisions by sequence + cumulative byte budget so long-lived non-empty
 * inboxes never load unbounded delta history into isolate memory in a single query (Astra P2-03).
 */
export async function rescueReadInbox(
	db: SqliteReader,
	conversationId: number = Number(ROOT_CONVERSATION_ID),
	opts?: RescueReadInboxOptions,
): Promise<RescueInboxResult> {
	const schemaVersion = await checkPiSchemaVersionReadOnly(db);
	if (schemaVersion === 0) {
		return { items: [], incomplete: false };
	}

	const docsTbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_documents'`,
	);
	if (!docsTbl) return { items: [], incomplete: false };

	// Schema v1/v2 stored JSON-encoded string literals (`"pi.inbox"`); v3 stores plain text (`pi.inbox`).
	const docRow = await db.get<{ id: number; record: string }>(
		`SELECT id, record FROM pi_documents
		 WHERE kind IN ('pi.inbox', '"pi.inbox"')
		   AND scope_kind = 'conversation'
		   AND owner_id = ?
		   AND family = 0
		   AND retired_at IS NULL
		 ORDER BY created_at DESC
		 LIMIT 1`,
		conversationId,
	);
	if (!docRow) {
		return { items: [], incomplete: false };
	}

	const base = await db.get<{ seq: number; kind: string; version: number; content: string }>(
		`SELECT seq, kind, version, content FROM pi_document_revisions
		 WHERE document_id = ? AND kind = 'base'
		 ORDER BY seq DESC
		 LIMIT 1`,
		docRow.id,
	);
	if (!base) {
		return { items: [], incomplete: true, reason: "pi_inbox_missing_base_revision" };
	}
	if (base.version !== 1) {
		return {
			items: [],
			incomplete: true,
			reason: `unsupported_pi_inbox_doc_version_${base.version}`,
		};
	}

	let value: unknown;
	try {
		value = JSON.parse(base.content);
	} catch {
		return { items: [], incomplete: true, reason: "pi_inbox_corrupt_base_json" };
	}

	const pageBudgetBytes = Math.max(1024, opts?.pageBudgetBytes ?? RESCUE_INBOX_DELTA_PAGE_MAX_BYTES);
	const maxRowsPerPage = Math.max(
		1,
		Math.min(MAX_SQLITE_BIND_PARAMS - 1, opts?.maxRowsPerPage ?? RESCUE_INBOX_DELTA_PAGE_ROWS),
	);
	let afterSeq = Number(base.seq);

	for (;;) {
		const metaRows = await db.all<{ seq: number; byte_len: number }>(
			`SELECT seq, length(CAST(content AS BLOB)) AS byte_len
			 FROM pi_document_revisions
			 WHERE document_id = ? AND seq > ?
			 ORDER BY seq ASC
			 LIMIT ?`,
			docRow.id,
			afterSeq,
			maxRowsPerPage,
		);
		if (metaRows.length === 0) break;

		const selectedSeqs: number[] = [];
		let accBytes = 0;
		for (const row of metaRows) {
			const len = Math.max(0, Number(row.byte_len) || 0);
			if (selectedSeqs.length > 0 && accBytes + len > pageBudgetBytes) {
				break;
			}
			selectedSeqs.push(Number(row.seq));
			accBytes += len;
		}
		if (selectedSeqs.length === 0) break;

		const deltas: Array<{ seq: number; kind: string; version: number; content: string }> = [];
		for (const seqChunk of chunkArray(selectedSeqs, MAX_SQLITE_BIND_PARAMS - 1)) {
			const placeholders = seqChunk.map(() => "?").join(", ");
			const part = await db.all<{ seq: number; kind: string; version: number; content: string }>(
				`SELECT seq, kind, version, content
				 FROM pi_document_revisions
				 WHERE document_id = ? AND seq IN (${placeholders})
				 ORDER BY seq ASC`,
				docRow.id,
				...seqChunk,
			);
			deltas.push(...part);
		}
		if (deltas.length === 0) break;

		for (const rev of deltas) {
			if (rev.kind !== "delta" || rev.version !== base.version) {
				return {
					items: [],
					incomplete: true,
					reason: `pi_inbox_revision_boundary_mismatch_seq_${rev.seq}`,
				};
			}
			try {
				const ops = JSON.parse(rev.content) as Op[];
				value = apply(value, ops);
			} catch {
				return {
					items: [],
					incomplete: true,
					reason: `pi_inbox_delta_apply_failed_seq_${rev.seq}`,
				};
			}
			afterSeq = Number(rev.seq);
		}
	}

	if (!value || typeof value !== "object" || !Array.isArray((value as { items?: unknown }).items)) {
		return { items: [], incomplete: true, reason: "pi_inbox_invalid_materialized_shape" };
	}

	return {
		items: (value as { items: InboxItem[] }).items,
		incomplete: false,
	};
}

/**
 * Read-only paged `pi_entries` loader that never runs migrations or writes to SQLite, through
 * the single `HistoryReader` (RFC-010 P1-05 & P1-06).
 */
export async function rescueReadEntriesPage(
	db: SqliteDatabase,
	history: HistoryReader,
	opts: { afterId?: number; beforeId?: number; limit: number; maxBytes: number },
): Promise<{ entries: NormalizedWireEntry[]; hasMore: boolean }> {
	if ((await checkPiSchemaVersionReadOnly(db)) === 0) return { entries: [], hasMore: false };
	const page = await history.page({ after: opts.afterId, before: opts.beforeId, limit: opts.limit, maxBytes: opts.maxBytes });
	return { entries: page.entries.map(normalizeEntryForWire), hasMore: page.hasMore };
}

/**
 * Atomically captures `(snapshotMaxEntryId, inboxItems, inboxIncomplete)` inside ONE SQLite
 * transaction so an active conversation migrating an item from `pi.inbox` into `pi_entries`
 * mid-export can NEVER cause that item to be omitted or duplicated (Astra P1-02).
 */
export async function captureAtomicExportSnapshot(
	db: SqliteDatabase,
	conversationId: number = Number(ROOT_CONVERSATION_ID),
): Promise<AtomicExportSnapshot> {
	const readPointInTime = async (reader: SqliteReader): Promise<AtomicExportSnapshot> => {
		const schemaVersion = await checkPiSchemaVersionReadOnly(reader);
		if (schemaVersion === 0) {
			return {
				schemaVersion: 0,
				snapshotMaxEntryId: 0,
				inboxItems: [],
				inboxIncomplete: false,
			};
		}
		const entriesTbl = await reader.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		let snapshotMaxEntryId = 0;
		if (entriesTbl) {
			const maxRow = await reader.get<{ max_id: number }>(
				`SELECT COALESCE(MAX(id), 0) AS max_id FROM pi_entries WHERE conversation_id = ?`,
				conversationId,
			);
			snapshotMaxEntryId = Number(maxRow?.max_id ?? 0);
		}
		const inbox = await rescueReadInbox(reader, conversationId);
		return {
			schemaVersion,
			snapshotMaxEntryId,
			inboxItems: inbox.items,
			inboxIncomplete: inbox.incomplete,
			...(inbox.reason ? { inboxIncompleteReason: inbox.reason } : {}),
		};
	};

	try {
		return await db.transaction(async (tx) => readPointInTime(tx));
	} catch (err) {
		if (err instanceof SchemaSkewError) {
			throw err;
		}
		// Fallback for SQLITE_FULL / read-only mock environments where opening a tx fails:
		// read non-transactionally and mark snapshot incomplete so caller sets X-Pika-Export-Incomplete: 1.
		const fallback = await readPointInTime(db);
		return {
			...fallback,
			inboxIncomplete: true,
			inboxIncompleteReason:
				fallback.inboxIncompleteReason ??
				`atomic_snapshot_fallback:${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

/**
 * O(1)-memory streaming Pass 1 over `pi_entries` + `pi.inbox` (RFC-010 P0-02 & Astra P1-02):
 * captures an atomic point-in-time `(snapshotMaxEntryId, inboxItems)` snapshot inside ONE
 * SQLite transaction, then paginates `pi_entries WHERE id <= snapshotMaxEntryId` with a fixed
 * byte budget (`<= 512 KiB` per page, `<= 90` bind params) and computes the deterministic manifest
 * using pure-TS `IncrementalSha256` without accumulating the full NDJSON in isolate memory!
 */
export async function computeCanonicalExportManifest(
	db: SqliteDatabase,
	history: HistoryReader,
	opts?: {
		conversationId?: number;
		maxEntryId?: number;
		overrideInboxItems?: readonly InboxItem[];
		forceIncomplete?: boolean;
		forceIncompleteReason?: string;
		pageBudgetBytes?: number;
		/** Checked before each page of rows and each segment read (seal deadline). */
		expired?: () => boolean;
		/** Optional test hook invoked between atomic snapshot capture and Pass 1 entry scan. */
		onAfterAtomicSnapshotForTest?: () => Promise<void> | void;
	},
): Promise<CanonicalExportManifest> {
	const convId = opts?.conversationId ?? Number(ROOT_CONVERSATION_ID);
	const pageBudgetBytes = Math.max(1024, opts?.pageBudgetBytes ?? EXPORT_PAGE_MAX_BYTES);
	let incomplete = opts?.forceIncomplete ?? false;
	let incompleteReason = opts?.forceIncompleteReason;

	let schemaVersion = 0;
	let snapshotMaxEntryId: number | undefined = opts?.maxEntryId;
	let inboxItems: readonly InboxItem[];

	if (opts?.overrideInboxItems !== undefined) {
		try {
			schemaVersion = await checkPiSchemaVersionReadOnly(db);
		} catch (err) {
			if (err instanceof SchemaSkewError) {
				throw err;
			}
			incomplete = true;
			incompleteReason = err instanceof Error ? err.message : String(err);
		}
		if (schemaVersion > 0 && snapshotMaxEntryId === undefined) {
			const entriesTbl = await db.get<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
			);
			if (entriesTbl) {
				const maxRow = await db.get<{ max_id: number }>(
					`SELECT COALESCE(MAX(id), 0) AS max_id FROM pi_entries WHERE conversation_id = ?`,
					convId,
				);
				snapshotMaxEntryId = Number(maxRow?.max_id ?? 0);
			} else {
				snapshotMaxEntryId = 0;
			}
		}
		inboxItems = opts.overrideInboxItems;
	} else {
		try {
			const snap = await captureAtomicExportSnapshot(db, convId);
			schemaVersion = snap.schemaVersion;
			if (snapshotMaxEntryId === undefined) {
				snapshotMaxEntryId = snap.snapshotMaxEntryId;
			}
			inboxItems = snap.inboxItems;
			if (snap.inboxIncomplete) {
				incomplete = true;
				incompleteReason = incompleteReason ?? snap.inboxIncompleteReason;
			}
		} catch (err) {
			if (err instanceof SchemaSkewError) {
				throw err;
			}
			incomplete = true;
			incompleteReason = err instanceof Error ? err.message : String(err);
			inboxItems = [];
			snapshotMaxEntryId = 0;
		}
	}

	if (opts?.onAfterAtomicSnapshotForTest) {
		await opts.onAfterAtomicSnapshotForTest();
	}

	const effectiveMaxEntryId = snapshotMaxEntryId ?? 0;
	const hasher = new IncrementalSha256();
	let sealedEntryId = 0;
	let sealedEntryCount = 0;
	let totalBytes = 0;

	if (schemaVersion > 0 && effectiveMaxEntryId > 0) {
		const entriesTbl = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		if (entriesTbl) {
			for (;;) {
				if (opts?.expired?.()) throw new SealAttemptExpiredError();
				const { entries } = await history.page({
					after: sealedEntryId,
					through: effectiveMaxEntryId,
					limit: 64,
					maxBytes: pageBudgetBytes,
				});
				if (opts?.expired?.()) throw new SealAttemptExpiredError();
				if (entries.length === 0) break;
				for (const entry of entries) {
					const encoded = textEncoder.encode(encodeCanonicalExportEntryLine(entry));
					hasher.update(encoded);
					totalBytes += encoded.byteLength;
					sealedEntryId = Number(entry.id);
					sealedEntryCount++;
				}
			}
			if (sealedEntryId !== effectiveMaxEntryId) {
				throw new HistoryUnavailableError(
					`export ended at entry ${sealedEntryId}, expected ${effectiveMaxEntryId}`,
				);
			}
		}
	}

	for (const item of inboxItems) {
		const line = encodeCanonicalExportInboxLine(item);
		const encoded = textEncoder.encode(line);
		hasher.update(encoded);
		totalBytes += encoded.byteLength;
	}

	return {
		snapshotMaxEntryId: effectiveMaxEntryId,
		sealedEntryId,
		sealedEntryCount,
		sealedInboxCount: inboxItems.length,
		sealedSha256: hasher.digestHex(),
		totalBytes,
		incomplete,
		...(incompleteReason ? { incompleteReason } : {}),
		inboxItems,
	};
}

/**
 * O(1)-memory pull-based `ReadableStream<Uint8Array>` emitter (Pass 2 of streaming `GET /export`)
 * sharing the exact same fixed-byte-budget SQLite pagination and canonical NDJSON line encoders
 * as `computeCanonicalExportManifest` (RFC-010 P0-02).
 */
export function createCanonicalExportStream(
	db: SqliteDatabase,
	history: HistoryReader,
	opts: {
		maxEntryId?: number;
		inboxItems: readonly InboxItem[];
		pageBudgetBytes?: number;
		onDone?: () => void;
	},
): ReadableStream<Uint8Array> {
	const pageBudgetBytes = Math.max(1024, opts.pageBudgetBytes ?? EXPORT_PAGE_MAX_BYTES);
	let doneCalled = false;
	const finish = () => {
		if (!doneCalled) {
			doneCalled = true;
			opts.onDone?.();
		}
	};

	let phase: "check" | "entries" | "inbox" | "done" = "check";
	let afterId = 0;
	let inboxCursor = 0;

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				for (;;) {
					if (phase === "done") {
						controller.close();
						finish();
						return;
					}

					if (phase === "check") {
						const schemaVersion = await checkPiSchemaVersionReadOnly(db);
						if (schemaVersion === 0 || opts.maxEntryId === 0) {
							phase = "inbox";
							continue;
						}
						const entriesTbl = await db.get<{ name: string }>(
							`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
						);
						phase = entriesTbl ? "entries" : "inbox";
						continue;
					}

					if (phase === "entries") {
						const { entries } = await history.page({
							after: afterId,
							through: opts.maxEntryId,
							limit: 64,
							maxBytes: pageBudgetBytes,
						});
						if (entries.length === 0) {
							phase = "inbox";
							continue;
						}
						afterId = Number(entries.at(-1)!.id);
						controller.enqueue(textEncoder.encode(entries.map(encodeCanonicalExportEntryLine).join("")));
						return;
					}

					if (phase === "inbox") {
						if (inboxCursor >= opts.inboxItems.length) {
							phase = "done";
							controller.close();
							finish();
							return;
						}
						const chunks: Uint8Array[] = [];
						let totalLen = 0;
						while (inboxCursor < opts.inboxItems.length) {
							const encoded = textEncoder.encode(encodeCanonicalExportInboxLine(opts.inboxItems[inboxCursor]!));
							if (chunks.length > 0 && totalLen + encoded.byteLength > pageBudgetBytes) {
								break;
							}
							chunks.push(encoded);
							totalLen += encoded.byteLength;
							inboxCursor++;
						}
						if (totalLen > 0) {
							const merged = new Uint8Array(totalLen);
							let off = 0;
							for (const c of chunks) {
								merged.set(c, off);
								off += c.byteLength;
							}
							controller.enqueue(merged);
							return;
						}
					}
				}
			} catch (err) {
				finish();
				controller.error(err);
			}
		},
		cancel() {
			phase = "done";
			finish();
		},
	});
}

/**
 * Convenience helper for small unit tests (production `seal` and `GET /export` use
 * `computeCanonicalExportManifest` + `createCanonicalExportStream` directly for O(1) memory).
 */
export async function buildCanonicalExportBundle(
	db: SqliteDatabase,
	history: HistoryReader,
	opts?: {
		conversationId?: number;
		overrideInboxItems?: readonly InboxItem[];
		forceIncomplete?: boolean;
		forceIncompleteReason?: string;
	},
): Promise<ExportBundleResult> {
	const manifest = await computeCanonicalExportManifest(db, history, opts);
	const stream = createCanonicalExportStream(db, history, {
		maxEntryId: manifest.snapshotMaxEntryId,
		inboxItems: manifest.inboxItems,
	});
	const reader = stream.getReader();
	const decoder = new TextDecoder("utf-8");
	let ndjson = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) ndjson += decoder.decode(value, { stream: true });
		}
		ndjson += decoder.decode();
	} finally {
		reader.releaseLock();
	}

	return {
		ndjson,
		sealedEntryId: manifest.sealedEntryId,
		sealedEntryCount: manifest.sealedEntryCount,
		sealedInboxCount: manifest.sealedInboxCount,
		sealedSha256: manifest.sealedSha256,
		incomplete: manifest.incomplete,
		...(manifest.incompleteReason ? { incompleteReason: manifest.incompleteReason } : {}),
	};
}

/**
 * Truncates a single normalized wire entry defensively if even 1 solitary entry somehow exceeds
 * `maxBytes` when serialized to JSON, guaranteeing cursor progression within budget (P1-06).
 */
export function fitSingleWireEntryToBudget(entry: NormalizedWireEntry, maxBytes: number): NormalizedWireEntry {
	if (utf8ByteLength(JSON.stringify(entry)) <= maxBytes) {
		return entry;
	}
	return {
		id: entry.id,
		entryId: entry.entryId,
		conversationId: entry.conversationId,
		kind: entry.kind,
		type: entry.type,
		...(entry.role !== undefined ? { role: entry.role } : {}),
		...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
		...(entry.customType !== undefined ? { customType: entry.customType } : {}),
		...(entry.message !== undefined
			? {
					message: {
						role: entry.message.role ?? entry.role ?? "user",
						content: "[Message exceeds 2 MiB single-page wire budget; use GET /export for full lossless content]",
						...(entry.message.timestamp !== undefined ? { timestamp: entry.message.timestamp } : {}),
					},
				}
			: entry.summary !== undefined
				? { summary: "[Summary exceeds 2 MiB single-page wire budget; use GET /export for full lossless content]" }
				: { content: "[Entry exceeds 2 MiB single-page wire budget; use GET /export for full lossless content]" }),
		truncated: true,
	};
}
