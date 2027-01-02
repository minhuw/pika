import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { encodeCanonicalExportEntryLine, type SqliteReader } from "./rescue.ts";

export const SEGMENT_TARGET_BYTES = 1024 * 1024;
export const HISTORY_GET_TIMEOUT_MS = 5_000;
export const HISTORY_PUT_TIMEOUT_MS = 30_000;
export const HISTORY_LIST_TIMEOUT_MS = 5_000;
export const HISTORY_DELETE_TIMEOUT_MS = 5_000;
export const HISTORY_AMBIGUOUS_PUT_MS = 60_000;
export const HISTORY_MAX_CONSECUTIVE_FAILURES = 5;
export const SEAL_MAX_HISTORY_SEGMENTS = 1_000;
const SEGMENT_MAX_ROWS = 512;
const LINE_START = '{"type":"pi_entry","entry":';
const LINE_END = "}\n";
const LINE_OVERHEAD = LINE_START.length + LINE_END.length;
const encoder = new TextEncoder();

export interface HistoryBucket {
	put(key: string, value: Uint8Array, options: { sha256: string }): Promise<{ size: number } | null>;
	get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
	list(options: { prefix: string; cursor?: string; limit?: number }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
	delete(keys: string[]): Promise<void>;
}

/** Stands for every entry with `after_id < id <= last_id`. `after_id` is the previous segment's `last_id`. */
export interface Segment {
	last_id: number;
	after_id: number;
	first_id: number;
	entry_count: number;
	bytes: number;
	sha256: string;
}

export const HISTORY_DDL = `CREATE TABLE IF NOT EXISTS host_history_segments (
	last_id INTEGER PRIMARY KEY,
	after_id INTEGER NOT NULL UNIQUE,
	first_id INTEGER NOT NULL,
	entry_count INTEGER NOT NULL,
	bytes INTEGER NOT NULL,
	sha256 TEXT NOT NULL
) STRICT`;

export const HISTORY_COLUMNS = [
	"history_evicted_to INTEGER NOT NULL DEFAULT 0",
	"history_evicting INTEGER NOT NULL DEFAULT 0",
	"history_put_at INTEGER",
	"history_failures INTEGER NOT NULL DEFAULT 0",
];

/**
 * A segment cannot be read: no bucket, a failed or late `GET`, a missing or damaged object, or a
 * gap in the ledger. `transient` marks the `GET` failures that must not count as a repair failure.
 */
export class HistoryUnavailableError extends Error {
	readonly transient: boolean;

	constructor(message: string, opts?: { transient?: boolean }) {
		super(message);
		this.name = "HistoryUnavailableError";
		this.transient = opts?.transient ?? false;
	}
}

/** The seal attempt passed its deadline while reading old history. */
export class SealAttemptExpiredError extends Error {
	constructor() {
		super("seal_attempt_expired");
		this.name = "SealAttemptExpiredError";
	}
}

export const historyPrefix = (uid: string, conversationId: string) => `u/${uid}/cc/${conversationId}/`;
const pad = (id: number) => String(id).padStart(12, "0");
export const segmentKey = (prefix: string, s: Pick<Segment, "first_id" | "last_id" | "sha256">) =>
	`${prefix}${pad(s.first_id)}-${pad(s.last_id)}-${s.sha256}.ndjson`;

const decoder = new TextDecoder("utf-8", { fatal: true });

async function sha256Hex(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The last entry that is only on R2. It moves up in the transaction that deletes the rows. 0 on an old database. */
export async function evictedTo(db: SqliteReader): Promise<number> {
	// Read paths do not add columns: a 0.12.0 chat has no history_evicted_to until #ensureHostSchemaColumns runs,
	// and a full database must stay readable and exportable.
	const row = await db.get<{ history_evicted_to?: number }>(`SELECT * FROM host_meta WHERE singleton = 1`);
	return row?.history_evicted_to ?? 0;
}

/** The oldest entry the model still sees. 0 without a marker, or when the entry it names is not there. */
export async function historyCut(db: SqliteReader): Promise<number> {
	const row = await db.get<{ cut: number }>(
		`SELECT kept.id AS cut
		 FROM (SELECT id, head FROM pi_entries WHERE conversation_id = 1 AND head IS NOT NULL ORDER BY id DESC LIMIT 1) marker
		 JOIN pi_entries kept ON kept.id = marker.head AND kept.conversation_id = 1 AND kept.id <= marker.id`,
	);
	return row?.cut ?? 0;
}

async function withTimeout<T>(work: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(onTimeout()), ms);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function readSegment(
	bucket: HistoryBucket | undefined,
	prefix: string,
	s: Segment,
	getTimeoutMs: number,
): Promise<Uint8Array> {
	if (!bucket) throw new HistoryUnavailableError("no history bucket is bound");
	const key = segmentKey(prefix, s);
	let bytes: Uint8Array;
	try {
		bytes = await withTimeout(
			(async () => {
				const object = await bucket.get(key);
				if (!object) throw new HistoryUnavailableError(`segment ${key} is missing`);
				return new Uint8Array(await object.arrayBuffer());
			})(),
			getTimeoutMs,
			() => new HistoryUnavailableError(`segment ${key} GET timed out`, { transient: true }),
		);
	} catch (err) {
		if (err instanceof HistoryUnavailableError) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		throw new HistoryUnavailableError(`segment ${key} GET failed: ${msg}`, { transient: true });
	}
	if (bytes.byteLength !== s.bytes || (await sha256Hex(bytes)) !== s.sha256) {
		throw new HistoryUnavailableError(`segment ${key} is damaged`);
	}
	return bytes;
}

// #region reader
export interface PageQuery {
	/** Oldest first, from the entry after this one. Without it: newest first, from the entry before `before`. */
	after?: number;
	before?: number;
	/** Nothing newer than this entry. */
	through?: number;
	limit: number;
	maxBytes: number;
}

export interface Page {
	entries: EntryRecord[];
	hasMore: boolean;
}

const EMPTY: Page = { entries: [], hasMore: false };

function fitting(sizes: number[], limit: number, maxBytes: number): number {
	let total = 0;
	let take = 0;
	while (take < sizes.length && take < limit && (take === 0 || total + sizes[take]! <= maxBytes)) total += sizes[take++]!;
	return take;
}

/**
 * The only reader of old entries. Rows leave the database from the oldest end only, together with the border, so a
 * read of rows is complete if the border, read AFTER them, has not passed the place they start from.
 */
export class HistoryReader {
	readonly #db: SqliteReader;
	readonly #bucket: HistoryBucket | undefined;
	readonly #prefix: string;
	readonly #getTimeoutMs: number;
	#kept: { last: number; lines: { entry: EntryRecord; size: number }[] } | undefined;

	constructor(
		db: SqliteReader,
		bucket: HistoryBucket | undefined,
		prefix: string,
		opts?: { getTimeoutMs?: number },
	) {
		this.#db = db;
		this.#bucket = bucket;
		this.#prefix = prefix;
		this.#getTimeoutMs = opts?.getTimeoutMs ?? HISTORY_GET_TIMEOUT_MS;
	}

	async page(q: PageQuery): Promise<Page> {
		const up = q.after !== undefined;
		const low = q.after ?? 0;
		const high = Math.min(q.before ?? Number.MAX_SAFE_INTEGER, (q.through ?? Number.MAX_SAFE_INTEGER - 1) + 1);
		if (low + 1 >= high) return EMPTY;
		if (!up || low >= (await evictedTo(this.#db))) {
			const page = await this.#rows(up, low, high, q);
			const border = await evictedTo(this.#db);
			if (up && low >= border) return page;
			if (!up && border === 0) return page;
			if (!up && page.entries.length > 0) {
				// Rows above the border are complete, so a border above 0 always leaves cold entries below;
				// a ledger that does not reach the border is an error, never a shorter history.
				await this.#assertLedgerCoversBorder(border);
				return { ...page, hasMore: true };
			}
		}
		return this.#cold(up, low, high, q);
	}

	async #rows(up: boolean, low: number, high: number, q: PageQuery): Promise<Page> {
		const order = up ? "ASC" : "DESC";
		const sizes = await this.#db.all<{ id: number; n: number }>(
			`SELECT id, octet_length(record) AS n FROM pi_entries WHERE conversation_id = 1 AND id > ? AND id < ? ORDER BY id ${order} LIMIT ?`,
			low,
			high,
			q.limit + 1,
		);
		if (sizes.length === 0) return EMPTY;
		const take = fitting(sizes.map((s) => s.n), q.limit, q.maxBytes);
		// By ID and not by LIMIT: an entry appended between the two reads must not push out the last one.
		const ends = [sizes[0]!.id, sizes[take - 1]!.id];
		const rows = await this.#db.all<{ record: string }>(
			`SELECT record FROM pi_entries WHERE conversation_id = 1 AND id BETWEEN ? AND ? ORDER BY id ${order}`,
			Math.min(...ends),
			Math.max(...ends),
		);
		let entries: EntryRecord[];
		try {
			entries = rows.map((r) => {
				const parsed = JSON.parse(r.record) as unknown;
				if (
					!parsed ||
					typeof parsed !== "object" ||
					Array.isArray(parsed) ||
					typeof (parsed as { id?: unknown }).id !== "number" ||
					typeof (parsed as { kind?: unknown }).kind !== "string"
				) {
					throw new Error("not an entry record");
				}
				return parsed as EntryRecord;
			});
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new HistoryUnavailableError(`entry row cannot be parsed: ${msg}`);
		}
		return { entries, hasMore: take < sizes.length };
	}

	async #assertLedgerCoversBorder(border: number): Promise<void> {
		const s = await this.#db.get<{ last_id: number }>(
			`SELECT last_id FROM host_history_segments WHERE last_id >= ? ORDER BY last_id LIMIT 1`,
			border,
		);
		if (!s || s.last_id !== border) {
			throw new HistoryUnavailableError(`no segment for entry ${border}`);
		}
	}

	async #cold(up: boolean, low: number, high: number, q: PageQuery): Promise<Page> {
		let s = await this.#segmentWith(up ? low + 1 : Math.min(high - 1, await evictedTo(this.#db)));
		if (!up && s.first_id >= high) {
			if (s.after_id === 0) return EMPTY;
			s = await this.#segmentWith(s.after_id);
		}
		const lines = (await this.#lines(s)).filter(({ entry }) => Number(entry.id) > low && Number(entry.id) < high);
		if (!up) lines.reverse();
		const take = fitting(lines.map((l) => l.size), q.limit, q.maxBytes);
		// Above the border there is always the newest compaction's tail, so an unbounded upward page is never the last one.
		const beyond = up ? s.last_id + 1 < high : s.after_id > 0;
		return { entries: lines.slice(0, take).map((l) => l.entry), hasMore: take < lines.length || beyond };
	}

	/** The segment whose range has `id` in it. The ranges join up, so a lost ledger row cannot go unnoticed. */
	async #segmentWith(id: number): Promise<Segment> {
		const s = await this.#db.get<Segment>(
			`SELECT * FROM host_history_segments WHERE last_id >= ? ORDER BY last_id LIMIT 1`,
			id,
		);
		if (!s || s.after_id >= id) throw new HistoryUnavailableError(`no segment for entry ${id}`);
		return s;
	}

	/** Keeps the last segment: the projector takes four entries at a time and would fetch the object for each four. */
	async #lines(s: Segment) {
		if (this.#kept?.last !== s.last_id) {
			const key = segmentKey(this.#prefix, s);
			const bytes = await readSegment(this.#bucket, this.#prefix, s, this.#getTimeoutMs);
			const lines: { entry: EntryRecord; size: number }[] = [];
			for (let at = 0; at < bytes.length; ) {
				const nl = bytes.indexOf(10, at);
				if (nl === -1) throw new HistoryUnavailableError(`segment ${key} is damaged`);
				const end = nl + 1;
				let entry: EntryRecord;
				try {
					const parsed = JSON.parse(decoder.decode(bytes.subarray(at, end))) as { entry?: EntryRecord };
					if (!parsed || typeof parsed !== "object" || !parsed.entry) {
						throw new Error("missing entry");
					}
					entry = parsed.entry;
				} catch {
					throw new HistoryUnavailableError(`segment ${key} is damaged`);
				}
				lines.push({ entry, size: end - at });
				at = end;
			}
			if (
				lines.length === 0 ||
				lines.length !== s.entry_count ||
				Number(lines[0]!.entry.id) !== s.first_id ||
				Number(lines[lines.length - 1]!.entry.id) !== s.last_id
			) {
				throw new HistoryUnavailableError(`segment ${key} is damaged`);
			}
			this.#kept = { last: s.last_id, lines };
		}
		return this.#kept.lines;
	}
}
// #endregion

// #region writer
export class HistoryWriter {
	#upload: Promise<unknown> | undefined;

	/**
	 * Copies the next segment below the cut, or returns `"none"` when there is nothing to copy and `"busy"`
	 * while this object's PUT is still open (unsettled and less than 60 s after `history_put_at`).
	 */
	async copyNext(
		db: SqliteDatabase,
		bucket: HistoryBucket | undefined,
		prefix: string,
		stopped: () => boolean,
		now: () => number,
		target = SEGMENT_TARGET_BYTES,
		putTimeoutMs = HISTORY_PUT_TIMEOUT_MS,
	): Promise<Segment | "none" | "busy"> {
		const meta = await db.get<{ history_put_at?: number | null }>(`SELECT * FROM host_meta WHERE singleton = 1`);
		const putAt = meta?.history_put_at ?? null;
		if (this.#upload !== undefined && (putAt === null || now() - putAt < HISTORY_AMBIGUOUS_PUT_MS)) {
			return "busy";
		}
		const top = await db.get<{ id: number | null }>(`SELECT MAX(last_id) AS id FROM host_history_segments`);
		const after = top?.id ?? 0;
		const cut = await historyCut(db);
		if (cut <= after) return "none";
		const sizes = await db.all<{ id: number; n: number }>(
			`SELECT id, octet_length(record) AS n FROM pi_entries
			 WHERE conversation_id = 1 AND id > ? AND id < ? ORDER BY id LIMIT ?`,
			after,
			cut,
			SEGMENT_MAX_ROWS,
		);
		if (sizes.length === 0) return "none";
		const take = fitting(sizes.map((s) => s.n + LINE_OVERHEAD), SEGMENT_MAX_ROWS, target);
		const last = sizes[take - 1]!.id;
		const rows = await db.all<{ record: string }>(
			`SELECT record FROM pi_entries WHERE conversation_id = 1 AND id > ? AND id <= ? ORDER BY id`,
			after,
			last,
		);
		let body: Uint8Array;
		try {
			body = encoder.encode(rows.map((r) => encodeCanonicalExportEntryLine(JSON.parse(r.record) as EntryRecord)).join(""));
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			throw new HistoryUnavailableError(`entry row cannot be parsed: ${msg}`);
		}
		const s: Segment = {
			last_id: last,
			after_id: after,
			first_id: sizes[0]!.id,
			entry_count: rows.length,
			bytes: body.byteLength,
			sha256: await sha256Hex(body),
		};
		if (!bucket) throw new HistoryUnavailableError("no history bucket is bound");
		const key = segmentKey(prefix, s);
		// Purge asks R2 only when this mark or a ledger row exists, so it must be there before the first byte leaves.
		await db.run(`UPDATE host_meta SET history_put_at = ? WHERE singleton = 1`, now());
		const putPromise = bucket.put(key, body, { sha256: s.sha256 });
		this.#upload = putPromise;
		const settled = () => {
			if (this.#upload === putPromise) this.#upload = undefined;
		};
		putPromise.then(settled, settled);
		let stored: { size: number } | null;
		try {
			stored = await withTimeout(
				putPromise,
				putTimeoutMs,
				() => new HistoryUnavailableError(`PUT ${key} timed out`),
			);
		} catch (err) {
			if (err instanceof HistoryUnavailableError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			throw new HistoryUnavailableError(`PUT ${key} failed: ${msg}`);
		}
		if (stored?.size !== s.bytes) {
			throw new HistoryUnavailableError(`PUT ${key} stored ${stored?.size ?? 0} bytes, expected ${s.bytes}`);
		}
		if (stopped()) return "none";
		await db.run(
			`INSERT INTO host_history_segments (last_id, after_id, first_id, entry_count, bytes, sha256) VALUES (?, ?, ?, ?, ?, ?)`,
			s.last_id,
			s.after_id,
			s.first_id,
			s.entry_count,
			s.bytes,
			s.sha256,
		);
		return s;
	}
}

export interface PassOptions {
	db: SqliteDatabase;
	bucket: HistoryBucket | undefined;
	prefix: string;
	writer: HistoryWriter;
	now: () => number;
	stopped: () => boolean;
	maxSegments?: number;
	target?: number;
	putTimeoutMs?: number;
	/** Current database size in bytes; when given, the pass also marks and deletes old history. */
	size?: () => number;
	/** Half of the database limit: history_evicting is set at or above this size. */
	high?: number;
	/** Quarter of the database limit: deletion stops once the size is at or below it. */
	low?: number;
	/** True while a seal waits or runs, or the object is purged. */
	busy?: () => boolean;
	/** Called after each deleted segment, with its key, row count and time (never content). */
	onDeleted?: (key: string, rows: number, at: number) => Promise<void> | void;
}

type NextSegment = Segment & { evicted_to: number; closed: number };

const nextSegment = (db: SqliteReader) =>
	db.get<NextSegment>(
		`SELECT s.*, m.history_evicted_to AS evicted_to, m.sealed + m.released AS closed
		 FROM host_meta m JOIN host_history_segments s ON s.last_id > m.history_evicted_to
		 WHERE m.singleton = 1 ORDER BY s.last_id LIMIT 1`,
	);

/**
 * Deletes the oldest segment that is still in the database. `"busy"` means try again later and `"none"` means nothing
 * is copied; anything that does not match throws. In all three cases the database is unchanged.
 * `busy()` is the state only the object knows: purged, or a seal that waits or runs.
 */
export async function evictNextSegment(
	db: SqliteDatabase,
	bucket: HistoryBucket | undefined,
	prefix: string,
	busy: () => boolean,
): Promise<Segment | "busy" | "none"> {
	const s = await nextSegment(db);
	if (!s) return "none";
	const key = segmentKey(prefix, s);
	const copy = decoder.decode(await readSegment(bucket, prefix, s, HISTORY_GET_TIMEOUT_MS));
	// Only `tx` inside: a call on `db`, R2 or the harness would wait for this transaction for ever.
	return db.transaction(async (tx) => {
		if (busy() || s.closed !== 0 || JSON.stringify(await nextSegment(tx)) !== JSON.stringify(s)) return "busy";
		const live = await tx.get(`SELECT 1 FROM pi_tasks WHERE status <> 'terminal' LIMIT 1`);
		if (live || s.last_id >= (await historyCut(tx))) return "busy";
		const other = await tx.get(`SELECT 1 FROM pi_conversations WHERE id <> 1 LIMIT 1`);
		if (other) throw new HistoryUnavailableError("more than one conversation");
		const rows = await tx.all<{ record: string }>(
			`SELECT record FROM pi_entries WHERE id > ? AND id <= ? ORDER BY id`,
			s.evicted_to,
			s.last_id,
		);
		// The stored text itself, not a parsed copy: what is deleted comes back byte for byte.
		if (s.after_id !== s.evicted_to || rows.map((r) => LINE_START + r.record + LINE_END).join("") !== copy) {
			throw new HistoryUnavailableError(`segment ${key} is not the rows it stands for`);
		}
		const deleted = await tx.runCounted(`DELETE FROM pi_entries WHERE id > ? AND id <= ?`, s.evicted_to, s.last_id);
		if (deleted !== s.entry_count) throw new HistoryUnavailableError(`segment ${key} has a wrong count`);
		await tx.run(`UPDATE host_meta SET history_evicted_to = ? WHERE singleton = 1`, s.last_id);
		return s;
	});
}

/** One background pass. `"again"`: more to do now. `"busy"`: retry later. `"rest"`: wait for the next compaction or open. */
export async function historyPass(o: PassOptions): Promise<"again" | "busy" | "rest"> {
	const max = o.maxSegments ?? 8;
	const busy = o.busy ?? (() => false);
	let copied = 0;
	let putBusy = false;
	for (;;) {
		if (o.stopped()) return "rest";
		if (copied >= max) break;
		const result = await o.writer.copyNext(
			o.db,
			o.bucket,
			o.prefix,
			o.stopped,
			o.now,
			o.target,
			o.putTimeoutMs,
		);
		if (result === "busy") {
			putBusy = true;
			break;
		}
		if (result === "none") break;
		copied++;
	}
	if (o.size !== undefined) {
		const size = o.size;
		const high = o.high ?? Number.POSITIVE_INFINITY;
		const low = o.low ?? 0;
		const row = await o.db.get<{ on: number }>(`SELECT history_evicting AS "on" FROM host_meta WHERE singleton = 1`);
		const mark = (on: number) => o.db.run(`UPDATE host_meta SET history_evicting = ? WHERE singleton = 1`, on);
		if (row?.on !== 1) {
			if (size() < high) {
				if (putBusy) return "busy";
				return copied === max ? "again" : "rest";
			}
			await mark(1);
		}
		for (let n = 0; size() > low; n++) {
			if (n === max) return "again";
			const r = o.stopped() ? "none" : await evictNextSegment(o.db, o.bucket, o.prefix, busy);
			if (r === "busy") return "busy";
			if (r !== "none") {
				await o.onDeleted?.(segmentKey(o.prefix, r), r.entry_count, o.now());
			}
			// Nothing left to delete: the mark stays, and the next compaction goes on from here.
			if (r === "none") {
				if (putBusy) return "busy";
				return copied === max ? "again" : "rest";
			}
		}
		await mark(0);
	}
	if (putBusy) return "busy";
	return copied === max ? "again" : "rest";
}
// #endregion

// #region purge
/**
 * Removes the objects before the caller wipes the database; throws to keep the purge pending.
 * A chat that never sent anything does not need the bucket, and a halted init (tables, no host_meta row) sent nothing.
 */
export async function purgeHistory(
	db: SqliteDatabase,
	bucket: HistoryBucket | undefined,
	prefix: string,
	now: number,
): Promise<void> {
	const table = await db.get(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_history_segments'`);
	if (!table) return;
	const sent = await db.get<{ put_at: number | null; copied: number }>(
		`SELECT history_put_at AS put_at, EXISTS (SELECT 1 FROM host_history_segments) AS copied FROM host_meta WHERE singleton = 1`,
	);
	if (!sent) return;
	if (sent.put_at === null && sent.copied === 0) return;
	if (sent.put_at !== null && now - sent.put_at < HISTORY_AMBIGUOUS_PUT_MS) {
		throw new HistoryUnavailableError("an upload may still be under way");
	}
	if (!bucket) throw new HistoryUnavailableError("no history bucket is bound");
	for (;;) {
		let page: { objects: { key: string }[] };
		try {
			page = await withTimeout(
				bucket.list({ prefix, limit: 1_000 }),
				HISTORY_LIST_TIMEOUT_MS,
				() => new HistoryUnavailableError(`LIST ${prefix} timed out`),
			);
		} catch (err) {
			if (err instanceof HistoryUnavailableError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			throw new HistoryUnavailableError(`LIST ${prefix} failed: ${msg}`);
		}
		if (page.objects.length === 0) break;
		const keys = page.objects.slice(0, 1_000).map((o) => o.key);
		try {
			await withTimeout(
				bucket.delete(keys),
				HISTORY_DELETE_TIMEOUT_MS,
				() => new HistoryUnavailableError(`DELETE ${prefix} timed out`),
			);
		} catch (err) {
			if (err instanceof HistoryUnavailableError) throw err;
			const msg = err instanceof Error ? err.message : String(err);
			throw new HistoryUnavailableError(`DELETE ${prefix} failed: ${msg}`);
		}
	}
}
// #endregion
