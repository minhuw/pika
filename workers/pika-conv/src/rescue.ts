import { apply, type Op } from "@earendil-works/chord/delta";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { type EntryRecord, type InboxItem, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { sha256Hex } from "./auth.ts";
import { stripCompactionSummaryWrapper } from "./projector.ts";

export interface NormalizedWireEntry extends Omit<EntryRecord, "id"> {
	id: number;
	entryId: string;
	type: "message" | "compaction" | "system" | "custom";
	role?: string;
	timestamp?: number;
	message?: Record<string, unknown>;
	summary?: string;
	customType?: string;
	content?: unknown;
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
 * Normalizes a `pi-durable` `EntryRecord` into the canonical wire shape consumed by `apps/web`
 * while preserving all raw `EntryRecord` fields (`kind`, `model`, `data`, `head`, `edits`, etc.).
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

	if (entry.kind === "pi.user" || entry.kind === "pi.assistant" || entry.kind === "pi.tool-result") {
		const fallbackRole =
			entry.kind === "pi.user" ? "user" : entry.kind === "pi.assistant" ? "assistant" : "toolResult";
		const role = typeof firstMsg?.role === "string" ? firstMsg.role : fallbackRole;
		const message = firstMsg ? { ...firstMsg, role } : { role };
		return {
			...entry,
			id,
			entryId,
			type: "message",
			role,
			...(timestamp !== undefined ? { timestamp } : {}),
			message,
			...(firstMsg?.content !== undefined ? { content: firstMsg.content } : {}),
		};
	}

	if (entry.kind === "pi.compaction") {
		const rawText =
			firstMsg && firstMsg.role === "user" ? extractTextFromWireUserContent(firstMsg.content) : "";
		const summary = stripCompactionSummaryWrapper(rawText);
		return {
			...entry,
			id,
			entryId,
			type: "compaction",
			...(timestamp !== undefined ? { timestamp } : {}),
			summary,
			content: summary,
		};
	}

	if (entry.kind === "pi.system") {
		const message = firstMsg ? { ...firstMsg, role: "system" } : { role: "system" };
		return {
			...entry,
			id,
			entryId,
			type: "system",
			role: "system",
			...(timestamp !== undefined ? { timestamp } : {}),
			message,
			...(firstMsg?.content !== undefined ? { content: firstMsg.content } : {}),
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

	return {
		...entry,
		id,
		entryId,
		type: "custom",
		role: "custom",
		customType,
		...(timestamp !== undefined ? { timestamp } : {}),
		...(content !== undefined ? { content } : {}),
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
 * Checks `pi_durable_schema.version` read-only without running migrations or creating tables.
 * Returns `0` when the schema table does not yet exist; throws `SchemaSkewError` if newer than supported.
 */
export async function checkPiSchemaVersionReadOnly(db: SqliteDatabase): Promise<number> {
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

/**
 * Version-pinned zero-migration read-only `pi_document_revisions` base+delta rescue reader
 * for `pi.inbox` (RFC-010 §4.2.5). Works even when `SQLITE_FULL` prevents opening `Harness`.
 */
export async function rescueReadInbox(
	db: SqliteDatabase,
	conversationId: number = Number(ROOT_CONVERSATION_ID),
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

	const deltas = await db.all<{ seq: number; kind: string; version: number; content: string }>(
		`SELECT seq, kind, version, content FROM pi_document_revisions
		 WHERE document_id = ? AND seq > ?
		 ORDER BY seq ASC`,
		docRow.id,
		base.seq,
	);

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
 * Read-only paged `pi_entries` loader that never runs migrations or writes to SQLite.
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
		`SELECT id, length(record) AS byte_len FROM pi_entries WHERE ${clauses.join(" AND ")} ORDER BY id ${dir} LIMIT ?`,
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

	const placeholders = selectedIds.map(() => "?").join(", ");
	const rows = await db.all<{ id: number; record: string }>(
		`SELECT id, record FROM pi_entries WHERE id IN (${placeholders}) ORDER BY id ${dir}`,
		...selectedIds,
	);
	const entries = rows.map((r) => normalizeEntryForWire(JSON.parse(r.record) as EntryRecord));
	return { entries, hasMore };
}

/**
 * Builds the complete deterministic untruncated NDJSON export (all committed `pi_entries`
 * followed by `cloud_pending_inbox` trailers) using strictly read-only SQLite access so
 * both normal `seal`/`GET /export` AND `SQLITE_FULL` rescue paths share one canonical format
 * and SHA-256 hash!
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
	const convId = opts?.conversationId ?? Number(ROOT_CONVERSATION_ID);
	let incomplete = opts?.forceIncomplete ?? false;
	let incompleteReason = opts?.forceIncompleteReason;

	let schemaVersion = 0;
	try {
		schemaVersion = await checkPiSchemaVersionReadOnly(db);
	} catch (err) {
		if (err instanceof SchemaSkewError) {
			throw err;
		}
		incomplete = true;
		incompleteReason = err instanceof Error ? err.message : String(err);
	}

	const lines: string[] = [];
	let sealedEntryId = 0;
	let sealedEntryCount = 0;

	if (schemaVersion > 0) {
		const entriesTbl = await db.get<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_entries'`,
		);
		if (entriesTbl) {
			let afterId = -1;
			for (;;) {
				const rows = await db.all<{ id: number; record: string }>(
					`SELECT id, record FROM pi_entries WHERE conversation_id = ? AND id > ? ORDER BY id ASC LIMIT 32`,
					convId,
					afterId,
				);
				if (rows.length === 0) break;
				for (const row of rows) {
					afterId = Number(row.id);
					try {
						const parsed = JSON.parse(row.record) as EntryRecord;
						lines.push(JSON.stringify({ type: "pi_entry", entry: parsed }));
						sealedEntryId = Math.max(sealedEntryId, Number(parsed.id));
						sealedEntryCount++;
					} catch {
						incomplete = true;
						incompleteReason = `corrupt_pi_entry_${row.id}`;
					}
				}
			}
		}
	}

	let inboxItems: readonly InboxItem[];
	if (opts?.overrideInboxItems !== undefined) {
		inboxItems = opts.overrideInboxItems;
	} else {
		const rescued = await rescueReadInbox(db, convId);
		inboxItems = rescued.items;
		if (rescued.incomplete) {
			incomplete = true;
			incompleteReason = incompleteReason ?? rescued.reason;
		}
	}

	for (const item of inboxItems) {
		lines.push(
			JSON.stringify({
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
			}),
		);
	}

	const ndjson = lines.length > 0 ? `${lines.join("\n")}\n` : "";
	const sealedSha256 = await sha256Hex(ndjson);

	return {
		ndjson,
		sealedEntryId,
		sealedEntryCount,
		sealedInboxCount: inboxItems.length,
		sealedSha256,
		incomplete,
		...(incompleteReason ? { incompleteReason } : {}),
	};
}
