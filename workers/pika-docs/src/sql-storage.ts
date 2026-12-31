/** `DocumentStorage` on the SQLite database of a Durable Object. */
import type { JsonValue } from "@pika/documents";
import type { DocumentStorage, LogEntry } from "@pika/documents/storage";

/** A row is limited to 2 MB. */
const PART_BYTES = 1024 * 1024;

export function hasTables(sql: SqlStorage): boolean {
	return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'records'").toArray().length > 0;
}

/** Additive only: old and new code run side by side during a deploy (COMPATIBILITY.md §1.4). */
export function createTables(sql: SqlStorage): void {
	sql.exec(`
		CREATE TABLE IF NOT EXISTS records (n INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (kind, id));
		CREATE TABLE IF NOT EXISTS blobs (key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (key, part)) WITHOUT ROWID;
		CREATE TABLE IF NOT EXISTS log (seq INTEGER NOT NULL, part INTEGER NOT NULL, at INTEGER NOT NULL, change_id TEXT, bytes BLOB NOT NULL, PRIMARY KEY (seq, part));
	`);
}

function* partsOf(bytes: Uint8Array): Generator<[number, ArrayBuffer]> {
	for (let part = 0; part === 0 || part * PART_BYTES < bytes.byteLength; part++) {
		yield [part, bytes.slice(part * PART_BYTES, (part + 1) * PART_BYTES).buffer as ArrayBuffer];
	}
}
function join(parts: Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out;
}

export function createSqlStorage(storage: DurableObjectStorage): DocumentStorage {
	const { sql } = storage;
	return {
		transaction: (run) => storage.transactionSync(run),
		getRecord(kind, id) {
			const [row] = sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = ? AND id = ?", kind, id).toArray();
			return row && (JSON.parse(row.value) as JsonValue);
		},
		putRecord: (kind, id, value) =>
			void sql.exec("INSERT INTO records (kind, id, value) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value", kind, id, JSON.stringify(value)),
		deleteRecord: (kind, id) => void sql.exec("DELETE FROM records WHERE kind = ? AND id = ?", kind, id),
		listRecords: (kind) =>
			sql.exec<{ value: string }>("SELECT value FROM records WHERE kind = ? ORDER BY n", kind).toArray().map((row) => JSON.parse(row.value) as JsonValue),
		recordIds: (kind) => sql.exec<{ id: string }>("SELECT id FROM records WHERE kind = ?", kind).toArray().map((row) => row.id),
		getBlob(key) {
			const rows = sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM blobs WHERE key = ? ORDER BY part", key).toArray();
			return rows.length > 0 ? join(rows.map((row) => new Uint8Array(row.bytes))) : undefined;
		},
		putBlob(key, bytes) {
			sql.exec("DELETE FROM blobs WHERE key = ?", key);
			for (const [part, chunk] of partsOf(bytes)) sql.exec("INSERT INTO blobs (key, part, bytes) VALUES (?, ?, ?)", key, part, chunk);
		},
		deleteBlob: (key) => void sql.exec("DELETE FROM blobs WHERE key = ?", key),
		blobKeys: (prefix) =>
			sql.exec<{ key: string }>("SELECT DISTINCT key FROM blobs WHERE key >= ? AND key < ?", prefix, `${prefix}\uffff`).toArray().map((row) => row.key),
		appendLog({ seq, at, changeId, bytes }) {
			for (const [part, chunk] of partsOf(bytes)) {
				sql.exec("INSERT INTO log (seq, part, at, change_id, bytes) VALUES (?, ?, ?, ?, ?)", seq, part, at, changeId ?? null, chunk);
			}
		},
		*readLog(after) {
			// Entry by entry, so that a long log is never in memory as a whole.
			let last = after;
			for (;;) {
				const [next] = sql.exec<{ seq: number }>("SELECT seq FROM log WHERE seq > ? ORDER BY seq LIMIT 1", last).toArray();
				if (!next) return;
				last = next.seq;
				const rows = sql.exec<{ at: number; change_id: string | null; bytes: ArrayBuffer }>("SELECT at, change_id, bytes FROM log WHERE seq = ? ORDER BY part", last).toArray();
				const { at, change_id } = rows[0]!;
				yield { seq: last, at, ...(change_id !== null && { changeId: change_id }), bytes: join(rows.map((row) => new Uint8Array(row.bytes))) } satisfies LogEntry;
			}
		},
		trimLog: (through) => void sql.exec("DELETE FROM log WHERE seq <= ?", through),
		logStats() {
			const row = sql.exec<{ bytes: number | null; first: number | null }>("SELECT SUM(LENGTH(bytes)) AS bytes, MIN(seq) AS first FROM log").one();
			return { bytes: row.bytes ?? 0, firstSeq: row.first ?? undefined };
		},
	};
}
