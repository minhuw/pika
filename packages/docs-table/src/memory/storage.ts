/** `DocumentStorage` on the database that also has the table, so that both are in one transaction. */
import type { JsonValue } from "@pika/documents";
import type { DocumentStorage } from "@pika/documents/storage";
import type { SqlParam, SqlRow } from "../engine/index.ts";

/** A database in memory. `TableSql` and bytes. */
export interface MemoryDatabase {
	exec(sql: string, ...params: (SqlParam | Uint8Array)[]): Iterable<SqlRow>;
	/** Calls can be nested. */
	transaction<T>(run: () => T): T;
}

export function createDatabaseStorage(db: MemoryDatabase): DocumentStorage {
	const all = <T>(sql: string, ...params: (SqlParam | Uint8Array)[]) => [...db.exec(sql, ...params)] as T[];
	all("CREATE TABLE IF NOT EXISTS doc_records (n INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, UNIQUE (kind, id))");
	all("CREATE TABLE IF NOT EXISTS doc_blobs (key TEXT PRIMARY KEY, bytes BLOB NOT NULL) WITHOUT ROWID");
	const noLog = (): never => {
		throw new Error("a table keeps its history in the engine");
	};
	return {
		transaction: (run) => db.transaction(run),
		getRecord(kind, id) {
			const [row] = all<{ value: string }>("SELECT value FROM doc_records WHERE kind = ? AND id = ?", kind, id);
			return row && (JSON.parse(row.value) as JsonValue);
		},
		putRecord: (kind, id, value) =>
			void all("INSERT INTO doc_records (kind, id, value) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET value = excluded.value", kind, id, JSON.stringify(value)),
		deleteRecord: (kind, id) => void all("DELETE FROM doc_records WHERE kind = ? AND id = ?", kind, id),
		listRecords: (kind) => all<{ value: string }>("SELECT value FROM doc_records WHERE kind = ? ORDER BY n", kind).map((row) => JSON.parse(row.value) as JsonValue),
		recordIds: (kind) => all<{ id: string }>("SELECT id FROM doc_records WHERE kind = ?", kind).map((row) => row.id),
		getBlob: (key) => all<{ bytes: Uint8Array }>("SELECT bytes FROM doc_blobs WHERE key = ?", key)[0]?.bytes,
		putBlob: (key, bytes) => void all("INSERT INTO doc_blobs (key, bytes) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET bytes = excluded.bytes", key, bytes),
		deleteBlob: (key) => void all("DELETE FROM doc_blobs WHERE key = ?", key),
		blobKeys: (prefix) => all<{ key: string }>("SELECT key FROM doc_blobs WHERE key >= ? AND key < ?", prefix, `${prefix}\uffff`).map((row) => row.key),
		appendLog: noLog,
		readLog: noLog,
		trimLog: noLog,
		logStats: noLog,
	};
}

/** Transactions that nest, for a database that knows only statements. */
export function nestedTransactions(run: (sql: string) => void): MemoryDatabase["transaction"] {
	let depth = 0;
	return (work) => {
		const name = `s${depth}`;
		run(depth === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
		depth++;
		try {
			const result = work();
			depth--;
			run(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
			return result;
		} catch (error) {
			depth--;
			if (depth === 0) run("ROLLBACK");
			else {
				run(`ROLLBACK TO ${name}`);
				run(`RELEASE ${name}`);
			}
			throw error;
		}
	};
}
