/**
 * Versions are positions in the log. The state at a version is the present one with everything that came later taken back: for each cell
 * the first `before` behind the position. So a version costs nothing until something changes, and then as much as changed.
 *
 * When the log is trimmed, exactly these first values move to `tbl_past`, and nothing else of the trimmed changes stays.
 */
import type { Author, DocumentVersion } from "@pika/documents";
import { cleanVersionSummary, DocumentError, droppableVersions } from "@pika/documents";
import type { Change } from "./change.ts";
import { afterOf, type Block } from "./log.ts";
import type { LogRow } from "./reverse.ts";
import { chunks, type Database, type SqlParam } from "./sql.ts";
import { PAST_BYTES, type SchemaState, type Store } from "./store.ts";

/** What `col` means in `tbl_past` besides an SQL column; the schema is in row 0. */
const [ALIVE, ORD, EDITED_AT, EDITED_BY, SCHEMA] = [0, -1, -2, -3, -9];
/** `tbl_past` of the state that is being built, inside one transaction. */
const SCRATCH = -1;
/**
 * Values that `changedAfter` looks at before it gives up; a cell that was written alone has three. Going back over 10,000 such cells took
 * 0.2 s with 100,000 rows in Node, over 50,000 of them 0.8 s.
 */
const LOOKED_AT = 30_000;
/** Cells one call of `trim` moves, at most one change more. */
const TRIM_CELLS = 500_000;

export interface VersionInput {
	id: string;
	kind: DocumentVersion["kind"];
	name?: string;
	summary?: string;
	at: number;
}
interface VersionRow {
	id: string;
	seq: number;
	at: number;
	kind: DocumentVersion["kind"];
	name: string | null;
	summary: string | null;
	authors: string;
	bytes: number;
}
export interface TrimResult {
	/** Of log and older versions together, afterwards. */
	bytes: number;
	/** The limit of work was reached: call again. */
	more: boolean;
	/** Changes that cannot be taken back any more. */
	expired: string[];
	/** Automatic versions that had to go. */
	droppedVersions: string[];
	/** Rows with a page that nothing can bring back: their pages can go too. */
	purgedPages: string[];
}

const sizeOf = (value: SqlParam) => 24 + (typeof value === "string" ? value.length : 8);

/** Whether the value decides about the order of a query that depends on `columns`. */
const placing = (col: number, columns: ReadonlySet<number>) => col === ALIVE || col === ORD || columns.has(col);

/** Every value a log entry replaced: internal row, `col`, and the value before. */
export function eachBefore(entry: LogRow, emit: (row: number, col: number, before: SqlParam) => void): void {
	const list = () => JSON.parse(entry.before as string) as unknown;
	switch (entry.kind) {
		case "c":
			emit(entry.row!, entry.col!, entry.before);
			emit(entry.row!, EDITED_AT, entry.at0);
			emit(entry.row!, EDITED_BY, entry.by0);
			return;
		case "b": {
			const block = list() as Block;
			for (const [i, id] of block.i.entries()) {
				for (const [c, n] of block.c.entries()) if (block.b[c]![i] !== afterOf(block.a, c, i)) emit(id, n, block.b[c]![i]!);
				emit(id, EDITED_AT, block.t[i]!);
				emit(id, EDITED_BY, block.y[i]!);
			}
			return;
		}
		case "o":
			return emit(entry.row!, ORD, entry.before);
		case "i":
			for (const [id] of list() as [number, string][]) emit(id, ALIVE, 0);
			return;
		case "d":
			for (const id of list() as number[]) emit(id, ALIVE, 1);
			return;
		case "u":
			for (const id of list() as number[]) emit(id, ALIVE, 0);
			return;
		case "s":
			return emit(0, SCHEMA, entry.before);
		default:
			throw new Error(`unknown log entry ${entry.kind}`);
	}
}

/** The log from the entry `first` on. */
export function* logFrom(db: Database, first: number): Generator<LogRow> {
	for (let from = first; ; ) {
		const rows = db.all<{ n: number; kind: string }>("SELECT n, kind FROM tbl_log WHERE n >= ? ORDER BY n LIMIT 1000", from);
		if (rows.length === 0) return;
		for (let i = 0; i < rows.length; ) {
			// Blocks are large: one at a time.
			let end = i + 1;
			if (rows[i]!.kind !== "b") while (end < rows.length && rows[end]!.kind !== "b") end++;
			yield* db.all<LogRow>("SELECT * FROM tbl_log WHERE n BETWEEN ? AND ? ORDER BY n", rows[i]!.n, rows[end - 1]!.n);
			i = end;
		}
		from = rows.at(-1)!.n + 1;
	}
}

export class Versions {
	readonly #store: Store;
	constructor(store: Store) {
		this.#store = store;
	}
	get #db() {
		return this.#store.db;
	}
	#row(id: string): VersionRow {
		const row = this.#db.first<VersionRow>("SELECT * FROM tbl_versions WHERE id = ?", id);
		if (!row) throw new DocumentError("not_found", "This version does not exist");
		return row;
	}
	seqOf(id: string): number {
		return this.#row(id).seq;
	}
	lastSeq(): number {
		return this.#db.first<{ seq: number | null }>("SELECT max(seq) AS seq FROM tbl_changes")!.seq ?? 0;
	}
	/**
	 * The last change of a revision of the table, not counting the one that is being made. "gone": changes after it are no longer in the
	 * log. So the oldest revision that has an answer is the one the newest trimmed change made. Undefined: there never was one.
	 */
	seqAt(revision: number): number | "gone" | undefined {
		if (!Number.isSafeInteger(revision) || revision < 1) return undefined;
		const open = this.#store.open ?? Number.MAX_SAFE_INTEGER;
		const { seq } = this.#db.first<{ seq: number | null }>(
			"SELECT max(seq) AS seq FROM (SELECT seq FROM tbl_changes WHERE revision = ? AND seq < ? UNION ALL SELECT seq FROM tbl_raised WHERE revision = ?)", revision, open, revision,
		)!;
		if (seq !== null) return seq < this.#floor ? "gone" : seq;
		const { first } = this.#db.first<{ first: number }>("SELECT min(revision) AS first FROM tbl_changes WHERE seq < ?", open)!;
		return revision < first ? "gone" : undefined;
	}
	/** Everything up to here is no longer in the log. */
	get #floor(): number {
		return this.#store.meta<number>("floor") ?? 0;
	}

	record({ id, kind, name, summary, at }: VersionInput): DocumentVersion {
		const known = this.#db.first<VersionRow>("SELECT * FROM tbl_versions WHERE id = ?", id);
		if (known) return this.#public(known);
		const seq = this.lastSeq();
		const prev = this.#db.first<{ seq: number; authors: string }>("SELECT seq, authors FROM tbl_versions ORDER BY seq DESC, rowid DESC LIMIT 1");
		const last = prev?.seq ?? 0;
		const authors =
			seq > last
				? this.#db
						.all<{ author: number }>("SELECT author FROM tbl_changes WHERE seq > ? AND seq <= ? GROUP BY author ORDER BY min(seq)", last, seq)
						.map((row) => this.#store.authorOf(row.author))
				: prev
					? (JSON.parse(prev.authors) as Author[])
					: [];
		const { bytes } = this.#db.first<{ bytes: number | null }>("SELECT sum(bytes) AS bytes FROM tbl_changes WHERE seq > ? AND seq <= ?", last, seq)!;
		const clean = cleanVersionSummary(summary);
		this.#db.run("INSERT INTO tbl_versions (id, seq, at, kind, name, summary, authors, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, seq, at, kind, name ?? null, clean ?? null, JSON.stringify(authors), bytes ?? 0);
		return this.#public(this.#row(id));
	}
	newest(): string | undefined {
		return this.#db.first<{ id: string }>("SELECT id FROM tbl_versions ORDER BY seq DESC, rowid DESC LIMIT 1")?.id;
	}
	/** The newest version before each change that can still be taken back. */
	protectedIds(): Set<string> {
		const ids = new Set<string>();
		const versions = this.#db.all<{ id: string; seq: number }>("SELECT id, seq FROM tbl_versions ORDER BY seq, rowid");
		for (const { seq } of this.#db.all<{ seq: number }>("SELECT seq FROM tbl_changes WHERE expired IS NULL AND reversed IS NULL")) {
			let lo = 0;
			let hi = versions.length - 1;
			let found: { id: string; seq: number } | undefined;
			while (lo <= hi) {
				const mid = (lo + hi) >> 1;
				const version = versions[mid]!;
				if (version.seq < seq) {
					found = version;
					lo = mid + 1;
				} else hi = mid - 1;
			}
			if (found) ids.add(found.id);
		}
		return ids;
	}
	/** The oldest first. `bytes` is the size of the changes since the version before. */
	list(): DocumentVersion[] {
		return this.#db.all<VersionRow>("SELECT * FROM tbl_versions ORDER BY seq, rowid").map((row) => this.#public(row));
	}
	#public({ id, at, authors, name, summary, kind, bytes }: VersionRow): DocumentVersion {
		return { id, createdAt: at, authors: JSON.parse(authors) as Author[], ...(name !== null && { name }), ...(summary !== null && summary !== "" && { summary }), kind, bytes };
	}
	rename(id: string, name: string | null): void {
		this.#row(id);
		this.#db.run("UPDATE tbl_versions SET name = ? WHERE id = ?", name, id);
	}
	/** What only this version needed goes; what the one before it needs too moves there. */
	delete(id: string): void {
		const { seq } = this.#row(id);
		this.#db.run("DELETE FROM tbl_versions WHERE id = ?", id);
		if (this.#db.first("SELECT 1 FROM tbl_versions WHERE seq = ?", seq)) return;
		const before = this.#db.first<{ seq: number | null }>("SELECT max(seq) AS seq FROM tbl_versions WHERE seq < ?", seq)!.seq;
		if (before !== null) this.#db.run("INSERT OR IGNORE INTO tbl_past (span, row, col, before) SELECT ?, row, col, before FROM tbl_past WHERE span = ?", before, seq);
		this.#db.run("DELETE FROM tbl_past WHERE span = ?", seq);
		this.#store.setMeta("past_bytes", this.#measurePast());
	}

	// ------------------------------------------------------------------ the state at a version

	/** Later changes have later entries. */
	*#logAfter(seq: number): Generator<LogRow> {
		const { n } = this.#db.first<{ n: number | null }>("SELECT min(n) AS n FROM tbl_log WHERE seq > ?", seq)!;
		if (n !== null) yield* logFrom(this.#db, n);
	}
	/**
	 * Rows that came, went, or moved after the change `seq`, or whose cells in `columns` were written. Undefined when the log does not go
	 * back that far, when the schema changed, or when too much was written to look at.
	 */
	changedAfter(seq: number, columns: ReadonlySet<number>): Set<number> | undefined {
		if (!Number.isSafeInteger(seq) || seq < Math.max(1, this.#floor) || seq >= this.lastSeq()) return undefined;
		const rows = new Set<number>();
		let looked = 0;
		for (const entry of this.#logAfter(seq)) {
			if (entry.kind === "s") return undefined;
			eachBefore(entry, (row, col) => {
				looked++;
				if (placing(col, columns)) rows.add(row);
			});
			if (looked > LOOKED_AT) return undefined;
		}
		return rows;
	}
	schemaAt(seq: number): SchemaState {
		const past = this.#db.first<{ before: string }>("SELECT before FROM tbl_past WHERE span >= ? AND row = 0 AND col = ? ORDER BY span LIMIT 1", seq, SCHEMA);
		const text = past?.before ?? this.#db.first<{ before: string }>("SELECT before FROM tbl_log WHERE seq > ? AND kind = 's' ORDER BY n LIMIT 1", Math.max(seq, this.#floor))?.before;
		return text === undefined ? this.#store.state : (JSON.parse(text) as SchemaState);
	}
	/**
	 * Brings rows and schema back to the version, as part of `change`; only what differs is written.
	 * `exact`: also when and by whom rows were edited. A restored version was edited now.
	 * `only`: of the cells, those in these columns.
	 */
	goTo(change: Change, seq: number, exact: boolean, only?: ReadonlySet<number>): void {
		const db = this.#db;
		const keep = "INSERT OR IGNORE INTO tbl_past (span, row, col, before) VALUES (?, ?, ?, ?)";
		db.run("DELETE FROM tbl_past WHERE span = ?", SCRATCH);
		for (const { span } of db.all<{ span: number }>("SELECT DISTINCT span FROM tbl_past WHERE span >= ? ORDER BY span", seq)) {
			db.run("INSERT OR IGNORE INTO tbl_past (span, row, col, before) SELECT ?, row, col, before FROM tbl_past WHERE span = ?", SCRATCH, span);
		}
		for (const entry of this.#logAfter(Math.max(seq, this.#floor))) {
			eachBefore(entry, (row, col, before) => {
				if (!only || placing(col, only)) db.run(keep, SCRATCH, row, col, before);
			});
		}

		const schema = db.first<{ before: string }>("SELECT before FROM tbl_past WHERE span = ? AND row = 0 AND col = ?", SCRATCH, SCHEMA);
		if (schema) {
			const state = JSON.parse(schema.before) as SchemaState;
			change.setSchema(state.schema, state.numbers);
			for (const n of Object.values(state.numbers)) change.touchColumn(n);
		}
		change.step++;
		const ids = (sql: string, ...params: SqlParam[]) => db.all<{ id: number }>(sql, ...params).map((row) => row.id);
		const born = ids("SELECT r.id FROM tbl_past p CROSS JOIN tbl_rows r ON r.id = p.row WHERE p.span = ? AND p.col = 0 AND p.before = 0 AND r.gone IS NULL", SCRATCH);
		if (born.length > 0) change.deleteRows(born);
		const lost = ids("SELECT r.id FROM tbl_past p CROSS JOIN tbl_rows r ON r.id = p.row WHERE p.span = ? AND p.col = 0 AND p.before = 1 AND r.gone IS NOT NULL", SCRATCH);
		if (lost.length > 0) change.restoreRows(lost);
		change.step++;
		const moved = db.all<{ id: number; before: string; after: string }>(
			"SELECT r.id AS id, r.ord AS before, p.before AS after FROM tbl_past p CROSS JOIN tbl_rows r ON r.id = p.row WHERE p.span = ? AND p.col = ? AND r.ord <> p.before", SCRATCH, ORD,
		);
		if (moved.length > 0) change.moveRows(moved);
		change.step++;
		this.#cells(change);
		if (exact) {
			for (const [col, name] of [[EDITED_AT, "edit_at"], [EDITED_BY, "edit_by"]] as const) {
				db.run(`UPDATE tbl_rows SET ${name} = p.before FROM tbl_past p WHERE p.span = ? AND p.col = ? AND p.row = tbl_rows.id`, SCRATCH, col);
			}
		}
		db.run("DELETE FROM tbl_past WHERE span = ?", SCRATCH);
	}
	/** Row by row, so that a row with many cells is written once; rows with cells in the same columns together. */
	#cells(change: Change): void {
		const { count } = this.#db.first<{ count: number }>("SELECT count(*) AS count FROM tbl_past WHERE span = ? AND col > 0", SCRATCH)!;
		// Columns the version does not have keep their cells: nobody sees them, and an undo brings them back as they are.
		const known = new Set(this.#store.columns.map(({ n }) => n));
		for (let last = 0; ; ) {
			const rows = this.#db.all<{ row: number }>("SELECT DISTINCT row FROM tbl_past WHERE span = ? AND row > ? AND col > 0 ORDER BY row LIMIT 1000", SCRATCH, last).map(({ row }) => row);
			if (rows.length === 0) return;
			const cells = this.#db.all<{ row: number; col: number; before: SqlParam }>("SELECT row, col, before FROM tbl_past WHERE span = ? AND row > ? AND row <= ? AND col > 0 ORDER BY row, col", SCRATCH, last, rows.at(-1)!);
			last = rows.at(-1)!;
			const byRow = new Map<number, [number, SqlParam][]>();
			for (const { row, col, before } of cells) {
				if (!known.has(col)) continue;
				const list = byRow.get(row);
				if (list) list.push([col, before]);
				else byRow.set(row, [[col, before]]);
			}
			const alike = new Map<string, { columns: number[]; ids: number[]; each: SqlParam[][] }>();
			for (const [id, list] of byRow) {
				const key = list.map(([col]) => col).join();
				let group = alike.get(key);
				if (!group) alike.set(key, (group = { columns: list.map(([col]) => col), ids: [], each: list.map(() => []) }));
				group.ids.push(id);
				for (const [c, [, before]] of list.entries()) group.each[c]!.push(before);
			}
			for (const { columns, ids, each } of alike.values()) change.setCells(columns, ids, { each }, count);
		}
	}

	// ------------------------------------------------------------------ trimming

	bytes(): { log: number; past: number } {
		return {
			log: this.#db.first<{ bytes: number | null }>("SELECT sum(bytes) AS bytes FROM tbl_changes WHERE expired IS NULL")!.bytes ?? 0,
			past: this.#store.meta<number>("past_bytes") ?? 0,
		};
	}
	/**
	 * Takes the oldest changes out of the log until log and versions fit the budget. The newest change always stays. If all that is not
	 * enough, the oldest unprotected automatic versions go; named ones and those a revert needs never do, so `bytes` can still be above the budget.
	 */
	trim(budget: number): TrimResult {
		const db = this.#db;
		let { log, past } = this.bytes();
		const result: TrimResult = { bytes: log + past, more: false, expired: [], droppedVersions: [], purgedPages: [] };
		const last = this.lastSeq();
		const dropped = new Set(db.all<{ n: number }>("SELECT n FROM tbl_columns WHERE dropped = 1").map(({ n }) => n));
		let work = 0;
		while (log + past > budget) {
			if (work > TRIM_CELLS) {
				result.more = true;
				break;
			}
			const oldest = db.first<{ seq: number; id: string; bytes: number }>("SELECT seq, id, bytes FROM tbl_changes WHERE expired IS NULL AND seq < ? ORDER BY seq LIMIT 1", last);
			if (oldest) {
				const span = db.first<{ seq: number | null }>("SELECT max(seq) AS seq FROM tbl_versions WHERE seq < ?", oldest.seq)!.seq;
				if (span !== null) {
					for (const { n } of db.all<{ n: number }>("SELECT n FROM tbl_log WHERE seq = ? ORDER BY n", oldest.seq)) {
						eachBefore(db.first<LogRow>("SELECT * FROM tbl_log WHERE n = ?", n)!, (row, col, before) => {
							work++;
							if (!dropped.has(col) && db.first("INSERT OR IGNORE INTO tbl_past (span, row, col, before) VALUES (?, ?, ?, ?) RETURNING 1", span, row, col, before)) past += sizeOf(before);
						});
					}
				}
				db.run("DELETE FROM tbl_log WHERE seq = ?", oldest.seq);
				db.run("UPDATE tbl_changes SET expired = 1 WHERE seq = ?", oldest.seq);
				this.#store.setMeta("floor", oldest.seq);
				log -= oldest.bytes;
				result.expired.push(oldest.id);
				continue;
			}
			// Named versions, versions that a revert still needs, and the newest one never go.
			const version = droppableVersions(this.list(), this.protectedIds())[0];
			if (!version || past === 0) break;
			// `delete` leaves the size alone when another version is at the same place.
			this.#store.setMeta("past_bytes", past);
			this.delete(version.id);
			result.droppedVersions.push(version.id);
			past = this.bytes().past;
		}
		this.#store.setMeta("past_bytes", past);
		result.purgedPages = this.#purge();
		result.bytes = log + this.bytes().past;
		return result;
	}
	#measurePast(): number {
		return this.#db.first<{ bytes: number | null }>(`SELECT ${PAST_BYTES} AS bytes FROM tbl_past`)!.bytes ?? 0;
	}
	/** Deleted rows and columns that neither an undo nor a version can bring back. */
	#purge(): string[] {
		const db = this.#db;
		const oldest = db.first<{ seq: number | null }>("SELECT min(seq) AS seq FROM tbl_versions")!.seq;
		const through = Math.min(this.#floor, oldest ?? Number.MAX_SAFE_INTEGER);
		const rows = db.all<{ id: number; rid: string; page: number | null }>("SELECT id, rid, page FROM tbl_rows WHERE gone <= ?", through);
		for (const part of chunks(rows.map((row) => row.id), 5_000)) {
			const list = JSON.stringify(part);
			this.#store.forgetMarks("row", list);
			for (const [table, column] of [["tbl_rows", "id"], ["tbl_fold", "id"], ["tbl_keys", "id"]]) db.run(`DELETE FROM ${table} WHERE ${column} IN (SELECT value FROM json_each(?))`, list);
		}
		this.#store.recycleColumns(this.#store.unneededColumns(this.#floor + 1));
		// Their answers were needed for repeated messages only.
		db.run("DELETE FROM tbl_changes WHERE expired = 1 AND seq < ? - 10000 AND seq < (SELECT max(seq) FROM tbl_changes)", this.#floor);
		db.run("DELETE FROM tbl_raised WHERE seq < ?", this.#floor);
		return rows.flatMap((row) => (row.page === null ? [] : [row.rid]));
	}
}
