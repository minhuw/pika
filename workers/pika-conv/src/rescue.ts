import { apply, type Op } from "@earendil-works/chord/delta";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { type EntryRecord, type InboxItem, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { utf8ByteLength } from "./auth.ts";
import { stripCompactionSummaryWrapper } from "./projector.ts";
import { IncrementalSha256 } from "./sha256.ts";
import {
	type AdmissionEntry,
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

export interface ReconciliationResult {
	ok: boolean;
	checkedCount: number;
	missingSubmissionIds: number[];
	reason?: string;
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
 * Read-only paged `pi_entries` loader that never runs migrations or writes to SQLite,
 * pre-selecting by true UTF-8 byte length (`length(CAST(record AS BLOB))`) and strictly
 * chunking `IN (...)` queries to `<= 90` bind parameters (RFC-010 P1-05 & P1-06).
 */
export async function rescueReadEntriesPage(
	db: SqliteDatabase,
	opts: {
		conversationId?: number;
		order: "ascending" | "descending";
		afterId?: number;
		beforeId?: number;
		limit: number;
		maxBytes: number;
	},
): Promise<{ entries: NormalizedWireEntry[]; hasMore: boolean }> {
	const schemaVersion = await checkPiSchemaVersionReadOnly(db);
	if (schemaVersion === 0) return { entries: [], hasMore: false };

	const convId = opts.conversationId ?? Number(ROOT_CONVERSATION_ID);
	const clauses = ["conversation_id = ?"];
	const params: Array<number | string | null> = [convId];
	if (opts.afterId !== undefined) {
		clauses.push("id > ?");
		params.push(opts.afterId);
	}
	if (opts.beforeId !== undefined) {
		clauses.push("id < ?");
		params.push(opts.beforeId);
	}
	params.push(opts.limit + 1);
	const dir = opts.order === "ascending" ? "ASC" : "DESC";

	const metaRows = await db.all<{ id: number; byte_len: number }>(
		`SELECT id, length(CAST(record AS BLOB)) AS byte_len FROM pi_entries WHERE ${clauses.join(" AND ")} ORDER BY id ${dir} LIMIT ?`,
		...params,
	);

	const selectedIds: number[] = [];
	let accBytes = 0;
	let hasMore = false;
	for (const row of metaRows) {
		if (selectedIds.length >= opts.limit) {
			hasMore = true;
			break;
		}
		const len = Math.max(0, Number(row.byte_len) || 0);
		if (selectedIds.length > 0 && accBytes + len > opts.maxBytes) {
			hasMore = true;
			break;
		}
		selectedIds.push(Number(row.id));
		accBytes += len;
	}

	if (selectedIds.length === 0) return { entries: [], hasMore: false };

	const rows: Array<{ id: number; record: string }> = [];
	for (const idChunk of chunkArray(selectedIds, MAX_SQLITE_BIND_PARAMS)) {
		const placeholders = idChunk.map(() => "?").join(", ");
		const chunkRows = await db.all<{ id: number; record: string }>(
			`SELECT id, record FROM pi_entries WHERE id IN (${placeholders}) ORDER BY id ${dir}`,
			...idChunk,
		);
		rows.push(...chunkRows);
	}
	const entries = rows.map((r) => normalizeEntryForWire(JSON.parse(r.record) as EntryRecord));
	return { entries, hasMore };
}

/**
 * Fetches ONE fixed-byte-budget page of raw `pi_entries` rows (`<= 512 KiB`, `<= 90` bind params)
 * in ascending ID order. Always advances by at least 1 entry when rows exist.
 */
async function readRawEntriesExportPage(
	db: SqliteDatabase,
	opts: {
		conversationId: number;
		afterId: number;
		maxEntryId?: number;
		pageBudgetBytes: number;
		maxRows?: number;
	},
): Promise<{ rows: Array<{ id: number; record: string }>; lastId: number }> {
	const maxRows = Math.max(1, Math.min(MAX_SQLITE_BIND_PARAMS, opts.maxRows ?? 64));
	const clauses = ["conversation_id = ?", "id > ?"];
	const params: Array<number | string | null> = [opts.conversationId, opts.afterId];
	if (opts.maxEntryId !== undefined) {
		clauses.push("id <= ?");
		params.push(opts.maxEntryId);
	}
	params.push(maxRows);

	const metaRows = await db.all<{ id: number; byte_len: number }>(
		`SELECT id, length(CAST(record AS BLOB)) AS byte_len
		 FROM pi_entries
		 WHERE ${clauses.join(" AND ")}
		 ORDER BY id ASC
		 LIMIT ?`,
		...params,
	);
	if (metaRows.length === 0) {
		return { rows: [], lastId: opts.afterId };
	}

	const selectedIds: number[] = [];
	let accBytes = 0;
	for (const row of metaRows) {
		const len = Math.max(0, Number(row.byte_len) || 0);
		if (selectedIds.length > 0 && accBytes + len > opts.pageBudgetBytes) {
			break;
		}
		selectedIds.push(Number(row.id));
		accBytes += len;
	}

	const rows: Array<{ id: number; record: string }> = [];
	for (const idChunk of chunkArray(selectedIds, MAX_SQLITE_BIND_PARAMS)) {
		const placeholders = idChunk.map(() => "?").join(", ");
		const part = await db.all<{ id: number; record: string }>(
			`SELECT id, record FROM pi_entries WHERE id IN (${placeholders}) ORDER BY id ASC`,
			...idChunk,
		);
		rows.push(...part);
	}
	const lastId = rows.length > 0 ? Number(rows.at(-1)!.id) : Number(selectedIds.at(-1)!);
	return { rows, lastId };
}

/**
 * Reconciles EVERY admitted non-cancelled user submission (from both `PikaAdmissionDoc.entries`
 * and Pi's durable `pi_submissions` table) against committed `pi_entries` and `InboxDoc.items`
 * using O(1) memory and `<= 90` SQLite bind parameters per query (RFC-010 P0-01).
 */
export async function reconcileAdmittedSubmissions(
	db: SqliteDatabase,
	opts: {
		conversationId?: number;
		admissionEntries: readonly AdmissionEntry[];
		inboxItems: readonly InboxItem[];
	},
): Promise<ReconciliationResult> {
	const convId = opts.conversationId ?? Number(ROOT_CONVERSATION_ID);
	const inboxIds = new Set<number>(opts.inboxItems.map((i) => Number(i.id)));
	const expectedAdmissionIds = new Set<number>(opts.admissionEntries.map((e) => Number(e.submissionId)));
	const seenAdmissionIds = new Set<number>();
	const missingSubmissionIds: number[] = [];
	let checkedCount = 0;

	const subTbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_submissions'`,
	);
	if (!subTbl) {
		if (expectedAdmissionIds.size > 0) {
			return {
				ok: false,
				checkedCount: 0,
				missingSubmissionIds: [...expectedAdmissionIds],
				reason: "pi_submissions_table_missing",
			};
		}
		return { ok: true, checkedCount: 0, missingSubmissionIds: [] };
	}

	const entriesTbl = await db.get<{ name: string }>(
		`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
	);

	let afterSubId = -1;
	const pageSize = 64; // <= 64 entry IDs per batch => <= 65 SQLite bind params!

	for (;;) {
		const subRows = await db.all<{ id: number; status: string; record: string }>(
			`SELECT id, status, record
			 FROM pi_submissions
			 WHERE conversation_id = ? AND id > ?
			 ORDER BY id ASC
			 LIMIT ?`,
			convId,
			afterSubId,
			pageSize,
		);
		if (subRows.length === 0) break;

		const entryChecks: Array<{ subId: number; entryId: number }> = [];

		for (const row of subRows) {
			const subId = Number(row.id);
			afterSubId = subId;
			if (expectedAdmissionIds.has(subId)) {
				seenAdmissionIds.add(subId);
			}

			let parsed: { type?: unknown; status?: unknown; entry?: unknown; reason?: unknown };
			try {
				parsed = JSON.parse(row.record) as { type?: unknown; status?: unknown; entry?: unknown; reason?: unknown };
			} catch {
				return {
					ok: false,
					checkedCount,
					missingSubmissionIds: [subId],
					reason: `corrupt_submission_record_${subId}`,
				};
			}

			const isTrackedUserInput = parsed.type === "input" || expectedAdmissionIds.has(subId);
			if (!isTrackedUserInput) continue;

			const status = typeof parsed.status === "string" ? parsed.status : row.status;
			const reason = typeof parsed.reason === "string" ? parsed.reason : undefined;
			const entryId =
				typeof parsed.entry === "number" && Number.isSafeInteger(parsed.entry) ? parsed.entry : undefined;

			// Explicitly cancelled submission (never placed and explicitly marked cancelled)
			if (status === "unanswered" && entryId === undefined && reason === "cancelled") {
				continue;
			}

			checkedCount++;

			if (entryId !== undefined) {
				entryChecks.push({ subId, entryId });
			} else if (status === "queued") {
				if (!inboxIds.has(subId)) {
					missingSubmissionIds.push(subId);
				}
			} else {
				// Neither placed in pi_entries nor present in pi.inbox -> lost admitted submission!
				missingSubmissionIds.push(subId);
			}
		}

		if (entryChecks.length > 0) {
			if (!entriesTbl) {
				for (const chk of entryChecks) missingSubmissionIds.push(chk.subId);
			} else {
				const uniqueEntryIds = [...new Set(entryChecks.map((c) => c.entryId))];
				const foundIds = new Set<number>();
				// Reserve 1 bind param for conversation_id -> chunk size <= MAX_SQLITE_BIND_PARAMS - 1 (89)
				for (const chunk of chunkArray(uniqueEntryIds, MAX_SQLITE_BIND_PARAMS - 1)) {
					const placeholders = chunk.map(() => "?").join(", ");
					const existingRows = await db.all<{ id: number }>(
						`SELECT id FROM pi_entries WHERE conversation_id = ? AND id IN (${placeholders})`,
						convId,
						...chunk,
					);
					for (const r of existingRows) {
						foundIds.add(Number(r.id));
					}
				}
				for (const chk of entryChecks) {
					if (!foundIds.has(chk.entryId)) {
						missingSubmissionIds.push(chk.subId);
					}
				}
			}
		}
	}

	for (const expectedId of expectedAdmissionIds) {
		if (!seenAdmissionIds.has(expectedId)) {
			missingSubmissionIds.push(expectedId);
		}
	}

	if (missingSubmissionIds.length > 0) {
		return {
			ok: false,
			checkedCount,
			missingSubmissionIds,
			reason: `missing_admitted_submissions:${missingSubmissionIds.slice(0, 8).join(",")}`,
		};
	}

	return { ok: true, checkedCount, missingSubmissionIds: [] };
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
	opts?: {
		conversationId?: number;
		maxEntryId?: number;
		overrideInboxItems?: readonly InboxItem[];
		forceIncomplete?: boolean;
		forceIncompleteReason?: string;
		pageBudgetBytes?: number;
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
			let afterId = -1;
			for (;;) {
				const { rows, lastId } = await readRawEntriesExportPage(db, {
					conversationId: convId,
					afterId,
					maxEntryId: effectiveMaxEntryId,
					pageBudgetBytes,
				});
				if (rows.length === 0) break;
				afterId = lastId;
				for (const row of rows) {
					try {
						const parsed = JSON.parse(row.record) as EntryRecord;
						const line = encodeCanonicalExportEntryLine(parsed);
						const encoded = textEncoder.encode(line);
						hasher.update(encoded);
						totalBytes += encoded.byteLength;
						sealedEntryId = Math.max(sealedEntryId, Number(parsed.id));
						sealedEntryCount++;
					} catch {
						incomplete = true;
						incompleteReason = incompleteReason ?? `corrupt_pi_entry_${row.id}`;
					}
				}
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
	opts: {
		conversationId?: number;
		maxEntryId?: number;
		inboxItems: readonly InboxItem[];
		pageBudgetBytes?: number;
		onDone?: () => void;
	},
): ReadableStream<Uint8Array> {
	const convId = opts.conversationId ?? Number(ROOT_CONVERSATION_ID);
	const pageBudgetBytes = Math.max(1024, opts.pageBudgetBytes ?? EXPORT_PAGE_MAX_BYTES);
	let doneCalled = false;
	const finish = () => {
		if (!doneCalled) {
			doneCalled = true;
			opts.onDone?.();
		}
	};

	let phase: "check" | "entries" | "inbox" | "done" = "check";
	let afterId = -1;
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
						const { rows, lastId } = await readRawEntriesExportPage(db, {
							conversationId: convId,
							afterId,
							maxEntryId: opts.maxEntryId,
							pageBudgetBytes,
						});
						if (rows.length === 0) {
							phase = "inbox";
							continue;
						}
						afterId = lastId;
						const chunks: Uint8Array[] = [];
						let totalLen = 0;
						for (const row of rows) {
							try {
								const parsed = JSON.parse(row.record) as EntryRecord;
								const encoded = textEncoder.encode(encodeCanonicalExportEntryLine(parsed));
								chunks.push(encoded);
								totalLen += encoded.byteLength;
							} catch {
								// Corrupt rows are already flagged via `incomplete` in Pass 1
							}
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
						continue;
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
	opts?: {
		conversationId?: number;
		overrideInboxItems?: readonly InboxItem[];
		forceIncomplete?: boolean;
		forceIncompleteReason?: string;
	},
): Promise<ExportBundleResult> {
	const manifest = await computeCanonicalExportManifest(db, opts);
	const stream = createCanonicalExportStream(db, {
		conversationId: opts?.conversationId,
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
