/** Synchronous storage of one document. A Durable Object implements it on SQLite, tests and the in-memory client on maps. */
import type { JsonValue } from "./types.ts";

export interface LogEntry {
	seq: number;
	at: number;
	/** Set when the update is one agent change. */
	changeId?: string;
	bytes: Uint8Array;
}

export interface DocumentStorage {
	/** Everything in `run` is stored, or nothing. */
	transaction<T>(run: () => T): T;
	getRecord(kind: string, id: string): JsonValue | undefined;
	putRecord(kind: string, id: string, value: JsonValue): void;
	deleteRecord(kind: string, id: string): void;
	/** In order of first insertion. */
	listRecords(kind: string): JsonValue[];
	/** Without reading the values, which can be large. */
	recordIds(kind: string): string[];
	getBlob(key: string): Uint8Array | undefined;
	putBlob(key: string, bytes: Uint8Array): void;
	deleteBlob(key: string): void;
	/** Those that begin with `prefix`. */
	blobKeys(prefix: string): string[];
	appendLog(entry: LogEntry): void;
	/** Entries with `seq > after`, oldest first. */
	readLog(after: number): Iterable<LogEntry>;
	/** Deletes entries with `seq <= through`. */
	trimLog(through: number): void;
	/** Size and first `seq` of the log. */
	logStats(): { bytes: number; firstSeq: number | undefined };
}

export function createMemoryStorage(): DocumentStorage {
	let records = new Map<string, Map<string, string>>();
	let blobs = new Map<string, Uint8Array>();
	let log: LogEntry[] = [];
	let depth = 0;
	const kindOf = (kind: string) => {
		let map = records.get(kind);
		if (!map) records.set(kind, (map = new Map()));
		return map;
	};
	return {
		transaction(run) {
			if (depth > 0) return run();
			const saved = { records: new Map([...records].map(([k, v]) => [k, new Map(v)])), blobs: new Map(blobs), log: [...log] };
			depth++;
			try {
				return run();
			} catch (error) {
				({ records, blobs, log } = saved);
				throw error;
			} finally {
				depth--;
			}
		},
		getRecord: (kind, id) => {
			const text = kindOf(kind).get(id);
			return text === undefined ? undefined : (JSON.parse(text) as JsonValue);
		},
		putRecord: (kind, id, value) => void kindOf(kind).set(id, JSON.stringify(value)),
		deleteRecord: (kind, id) => void kindOf(kind).delete(id),
		listRecords: (kind) => [...kindOf(kind).values()].map((text) => JSON.parse(text) as JsonValue),
		recordIds: (kind) => [...kindOf(kind).keys()],
		getBlob: (key) => blobs.get(key),
		putBlob: (key, bytes) => void blobs.set(key, bytes.slice()),
		deleteBlob: (key) => void blobs.delete(key),
		blobKeys: (prefix) => [...blobs.keys()].filter((key) => key.startsWith(prefix)),
		appendLog: (entry) => void log.push({ ...entry, bytes: entry.bytes.slice() }),
		readLog: (after) => log.filter((entry) => entry.seq > after),
		trimLog(through) {
			log = log.filter((entry) => entry.seq > through);
		},
		logStats: () => ({ bytes: log.reduce((sum, entry) => sum + entry.bytes.byteLength, 0), firstSeq: log[0]?.seq }),
	};
}
