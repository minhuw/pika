/** The tables of the engine, what is kept in memory of them, and reading rows. */
import type { Author } from "@pika/documents";
import { DocumentError, type JsonObject } from "@pika/documents";
import { authorKey, type CellValue, type ColumnId, type SelectOption, type TableColumn, type TableSchema, type WireRow } from "@pika/documents/table";
import { sortKeyOf } from "../registry.ts";
import { chunks, Database, joined, type SqlParam, type TableSql } from "./sql.ts";
import { AUTOMATIC, type ColumnDef, decode, FOLDED, foldOf, keyOf } from "./values.ts";

/** The schema and the number of the SQL column behind each column. A converted column gets a new number and keeps its id. */
export interface SchemaState {
	schema: TableSchema;
	numbers: Record<ColumnId, number>;
}
export interface PlacedColumn {
	column: TableColumn;
	n: number;
}
type Kind = "fold" | "keys";
const DERIVED = { fold: { table: "tbl_fold", prefix: "f", of: foldOf }, keys: { table: "tbl_keys", prefix: "k", of: keyOf } } as const;

/** In `gone`, from here on: rows and columns of a change that is not made yet, see `Stage`. Above every change, so that neither trimming nor an undo takes them for deleted ones. */
export const STAGED = 2 ** 52;
/** In `gone`: an SQL column without cells, left by a change that was given up. The next new column takes it: dropping it would rewrite every row. */
const SPARE = 2 ** 51;
/** Size of `tbl_past`. */
export const PAST_BYTES = "sum(24 + CASE typeof(before) WHEN 'text' THEN length(before) ELSE 8 END)";
/** Besides the cells, `tbl_rows` has 10 columns, and SQLite in a Durable Object allows 100. */
export const SQL_COLUMNS = 88;
/** JSON of the whole schema. One change logs it twice, and a row of the database has 2 MB. */
const SCHEMA_BYTES = 900_000;

const TABLES = [
	"tbl_meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID",
	// `gone`, `born`: the change that did it. `page`: the page has content.
	`tbl_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, rid TEXT NOT NULL UNIQUE, ord TEXT NOT NULL, born INTEGER NOT NULL, gone INTEGER,
		made_at INTEGER NOT NULL, made_by INTEGER NOT NULL, edit_at INTEGER NOT NULL, edit_by INTEGER NOT NULL, page INTEGER)`,
	"tbl_fold (id INTEGER PRIMARY KEY)",
	"tbl_keys (id INTEGER PRIMARY KEY)",
	// `def`: type and options. `changed`: the last change of its cells. `dropped`: only the id is left, so that it is not used again.
	// `born`: the change that made it. Null in tables from before this column: it was always there.
	"tbl_columns (n INTEGER PRIMARY KEY, id TEXT NOT NULL, def TEXT NOT NULL, gone INTEGER, dropped INTEGER, changed INTEGER NOT NULL, born INTEGER)",
	"tbl_options (col INTEGER NOT NULL, id TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (col, id)) WITHOUT ROWID",
	"tbl_authors (n INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, sort TEXT NOT NULL, author TEXT NOT NULL)",
	// `state`: null, "pending", "kept". `reversed`: the change that took it back. `expired`: its log is gone. `revision`: of the table after it.
	// `cells`: how many an agent wrote, if it wrote nothing else; null in changes from before this column, and once marks of it are gone.
	`tbl_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, author INTEGER NOT NULL, turn TEXT, at INTEGER NOT NULL, kind TEXT NOT NULL,
		targets TEXT, state TEXT, reversed INTEGER, expired INTEGER, bytes INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, result TEXT, cells INTEGER)`,
	// Revisions that no change made, see `TableEngine.reset`. `seq`: the last change then.
	"tbl_raised (revision INTEGER PRIMARY KEY, seq INTEGER NOT NULL)",
	"tbl_log (n INTEGER PRIMARY KEY AUTOINCREMENT, seq INTEGER NOT NULL, step INTEGER NOT NULL, kind TEXT NOT NULL, col INTEGER, row INTEGER, before, after, at0 INTEGER, by0 INTEGER)",
	// `col` 0: the row itself. `owner`: 1 while the cell has a later value of the owner that is another one than `after`. `hidden`: a change that wrote the cell later, or this one, was kept.
	"tbl_marks (row INTEGER NOT NULL, col INTEGER NOT NULL, seq INTEGER NOT NULL, after, owner INTEGER, hidden INTEGER, PRIMARY KEY (row, col, seq)) WITHOUT ROWID",
	"tbl_versions (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, name TEXT, summary TEXT, authors TEXT NOT NULL, bytes INTEGER NOT NULL)",
	// What cells were at the version `span`, as far as the change after it is no longer in the log.
	"tbl_past (span INTEGER NOT NULL, row INTEGER NOT NULL, col INTEGER NOT NULL, before, PRIMARY KEY (span, row, col)) WITHOUT ROWID",
	// Rows of a change that is not made yet, see `Stage`: ids from `first` to `last`, and `rows` as the log will have them.
	"tbl_staged (stage INTEGER NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (stage, first)) WITHOUT ROWID",
	// What cells were when an export began that is not finished.
	"tbl_export_past (export INTEGER NOT NULL, row INTEGER NOT NULL, col INTEGER NOT NULL, before, PRIMARY KEY (export, row, col)) WITHOUT ROWID",
];
/** Columns that tables from earlier builds do not have. */
const ADDED = [["tbl_columns", "born INTEGER"], ["tbl_changes", "cells INTEGER"], ["tbl_marks", "owner INTEGER"], ["tbl_marks", "hidden INTEGER"], ["tbl_versions", "summary TEXT"]] as const;
const INDEXES = [
	"tbl_rows_ord ON tbl_rows (ord, gone)",
	"tbl_log_seq ON tbl_log (seq)",
	"tbl_changes_turn ON tbl_changes (turn)",
	"tbl_marks_seq ON tbl_marks (seq)",
	// Finds at once whether the owner wrote over all cells of a change.
	"tbl_marks_standing ON tbl_marks (seq) WHERE owner IS NULL",
];

interface RawRow {
	id: number;
	rid: string;
	gone: number | null;
	page: number | null;
	made_at: number;
	made_by: number;
	edit_at: number;
	edit_by: number;
	[cell: `c${number}`]: SqlParam;
}
export interface ReadRow {
	id: number;
	gone: boolean;
	row: WireRow;
}

export class Store {
	readonly db: Database;
	/** The change that is being made. */
	open: number | undefined;
	#state: SchemaState | undefined;
	#derived: Record<Kind, Set<number>> = { fold: new Set(), keys: new Set() };
	/** SQL columns of spare ones in `tbl_fold`. All their texts are null. */
	#spareFold = new Set<number>();
	#rowCount: number | undefined;
	#authors = new Map<number, Author>();
	#placed: PlacedColumn[] = [];

	constructor(sql: TableSql) {
		this.db = new Database(sql);
		this.db.transaction(() => {
			for (const table of TABLES) this.db.run(`CREATE TABLE IF NOT EXISTS ${table}`);
			for (const [table, column] of ADDED) {
				if (!this.db.first("SELECT 1 FROM sqlite_master WHERE name = ? AND instr(sql, ?) > 0", table, column)) this.db.run(`ALTER TABLE ${table} ADD COLUMN ${column}`);
			}
			for (const index of INDEXES) this.db.run(`CREATE INDEX IF NOT EXISTS ${index}`);
			// Exports live in memory: those of an earlier process have ended.
			this.db.run("DELETE FROM tbl_export_past");
		});
		this.reload();
	}

	/** After a transaction was rolled back. */
	reload(): void {
		const state = this.meta<string>("schema");
		this.#setState(state === undefined ? undefined : (JSON.parse(state) as SchemaState));
		const { fold, keys, spare = [] } = JSON.parse(this.meta<string>("derived") ?? '{"fold":[],"keys":[]}') as Record<Kind, number[]> & { spare?: number[] };
		this.#derived = { fold: new Set(fold), keys: new Set(keys) };
		this.#spareFold = new Set(spare);
		this.#rowCount = undefined;
		this.#authors.clear();
	}
	#setState(state: SchemaState | undefined): void {
		this.#state = state;
		this.#placed = state ? state.schema.columns.map((column) => ({ column, n: state.numbers[column.id]! })) : [];
	}

	meta<T extends SqlParam>(key: string): T | undefined {
		return this.db.first<{ value: T }>("SELECT value FROM tbl_meta WHERE key = ?", key)?.value;
	}
	setMeta(key: string, value: SqlParam): void {
		this.db.run("INSERT INTO tbl_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
	}

	// ------------------------------------------------------------------ schema

	get exists(): boolean {
		return this.#state !== undefined;
	}
	get state(): SchemaState {
		if (!this.#state) throw new DocumentError("not_found", "This table was not created yet");
		return this.#state;
	}
	get schema(): TableSchema {
		return this.state.schema;
	}
	get columns(): readonly PlacedColumn[] {
		return this.#placed;
	}
	columnById(id: ColumnId): PlacedColumn | undefined {
		return this.#placed.find(({ column }) => column.id === id);
	}
	columnByNumber(n: number): PlacedColumn | undefined {
		return this.#placed.find((placed) => placed.n === n);
	}
	/** Of a column that is no longer in the schema too. */
	definition(n: number): ColumnDef {
		const placed = this.columnByNumber(n);
		if (placed) return placed.column;
		return JSON.parse(this.db.first<{ def: string }>("SELECT def FROM tbl_columns WHERE n = ?", n)!.def) as ColumnDef;
	}
	/** Stores the schema and everything that depends on it. `seq` is the change that does it. */
	putState(next: SchemaState, seq: number): string {
		const text = JSON.stringify(next);
		if (new TextEncoder().encode(text).byteLength > SCHEMA_BYTES) throw new DocumentError("too_large", "The columns, options, and views are too large together");
		const before = new Map(this.#placed.map(({ column, n }) => [n, column]));
		const changed: [number, ColumnDef][] = [];
		/** Their cells were stored with this definition already. */
		const adopted = new Set<number>();
		for (const column of next.schema.columns) {
			const n = next.numbers[column.id]!;
			const def = JSON.stringify({ type: column.type, options: column.options });
			const known = this.db.first<{ def: string; gone: number | null; dropped: number | null }>("SELECT def, gone, dropped FROM tbl_columns WHERE n = ?", n);
			const isStaged = known !== undefined && known.gone !== null && known.gone >= STAGED;
			const isSpare = known?.gone === SPARE;
			if (known?.dropped) throw new DocumentError("history_expired", `This would bring back column ${JSON.stringify(column.name)}, whose cells were removed for good to make room for new columns`);
			if (!known) {
				this.db.run("INSERT INTO tbl_columns (n, id, def, changed, born) VALUES (?, ?, ?, ?, ?)", n, column.id, def, seq, seq);
				this.db.run(`ALTER TABLE tbl_rows ADD COLUMN c${n}`);
			} else if (isSpare) {
				this.db.run("UPDATE tbl_columns SET id = ?, def = ?, gone = NULL, changed = ?, born = ? WHERE n = ?", column.id, def, seq, seq, n);
			} else if (known.gone !== null || known.def !== def) {
				this.db.run("UPDATE tbl_columns SET gone = NULL, def = ? WHERE n = ?", def, n);
			}
			if (isStaged) this.db.run("UPDATE tbl_columns SET born = ? WHERE n = ?", seq, n);
			if (isStaged && known.def === def) adopted.add(n);
			if (known?.def !== def || isStaged || isSpare) {
				changed.push([n, column]);
				this.#putOptions(n, column);
			}
			if (!known || isSpare) this.#foldEmpty(n, column.type);
			before.delete(n);
		}
		for (const n of before.keys()) this.db.run("UPDATE tbl_columns SET gone = ? WHERE n = ?", seq, n);
		this.setMeta("schema", text);
		this.#setState(next);
		// Their text or key can depend on the options.
		const stale = (kind: Kind) => changed.filter(([n, { type }]) => !adopted.has(n) && this.#derived[kind].has(n) && type === (kind === "keys" ? "multi_select" : "number"));
		for (const kind of ["fold", "keys"] as const) if (stale(kind).length > 0) this.#derive(kind, stale(kind).map(([n]) => n));
		return text;
	}
	#putOptions(n: number, { type, options }: ColumnDef): void {
		if (type !== "select") return;
		this.db.run("DELETE FROM tbl_options WHERE col = ?", n);
		const ids = (options as { options: SelectOption[] }).options.map((option) => option.id);
		this.db.run("INSERT INTO tbl_options (col, id, pos) SELECT ?, value, key FROM json_each(?)", n, JSON.stringify(ids));
	}
	/** Numbers of SQL columns for new columns. Makes room for them all at once, because that takes a pass over all rows. */
	freshNumbers(count: number): number[] {
		if (count === 0) return [];
		this.#makeRoom(count);
		const spare = this.db.all<{ n: number }>("SELECT n FROM tbl_columns WHERE gone = ? ORDER BY n LIMIT ?", SPARE, count).map(({ n }) => n);
		const last = this.db.first<{ n: number | null }>("SELECT max(n) AS n FROM tbl_columns")!.n ?? 0;
		return [...spare, ...Array.from({ length: count - spare.length }, (_, i) => last + 1 + i)];
	}
	/** Columns that were deleted or converted keep their cells for undo and versions, as long as there is room. */
	#makeRoom(count: number): void {
		const { used } = this.db.first<{ used: number }>("SELECT count(*) AS used FROM tbl_columns WHERE dropped IS NULL AND gone IS NOT ?", SPARE)!;
		const missing = used + count - SQL_COLUMNS;
		if (missing <= 0) return;
		// What the change that is being made deleted itself is still needed, to take it back and to compare with.
		const found = this.unneededColumns(this.open ?? SPARE, missing);
		if (found.length < missing) throw new DocumentError("too_large", "Too many deleted columns are kept for old versions; delete old versions first");
		this.recycleColumns(found);
	}
	/** Columns deleted before the change `before` that no version has, the oldest first. A version has those that were made up to it, and deleted later. */
	unneededColumns(before: number, limit = SQL_COLUMNS): number[] {
		return this.db.all<{ n: number }>(
			`SELECT n FROM tbl_columns c WHERE dropped IS NULL AND gone < ? AND NOT EXISTS (SELECT 1 FROM tbl_versions v WHERE v.seq >= ifnull(c.born, 0) AND v.seq < c.gone)
				ORDER BY gone, n LIMIT ?`, Math.min(before, SPARE), limit,
		).map(({ n }) => n);
	}
	/** Which of the SQL columns do not exist any more. */
	droppedAmong(numbers: Iterable<number>): number[] {
		return this.db.all<{ n: number }>("SELECT n FROM tbl_columns WHERE dropped = 1 AND n IN (SELECT value FROM json_each(?))", JSON.stringify([...numbers])).map(({ n }) => n);
	}
	/** SQL columns for columns that nobody sees yet. `marker` stands in `gone` until `putState` takes them into the schema. */
	reserveColumns(columns: readonly TableColumn[], marker: number): number[] {
		for (const { id } of columns) {
			if (this.db.first("SELECT 1 FROM tbl_columns WHERE id = ?", id)) throw new DocumentError("invalid_operation", "A column with this id exists already, or did once");
		}
		const numbers = this.freshNumbers(columns.length);
		for (const [i, { id, type, options }] of columns.entries()) {
			const n = numbers[i]!;
			const def = JSON.stringify({ type, options });
			if (this.db.first("SELECT 1 FROM tbl_columns WHERE n = ?", n)) this.db.run("UPDATE tbl_columns SET id = ?, def = ?, gone = ? WHERE n = ?", id, def, marker, n);
			else {
				this.db.run("INSERT INTO tbl_columns (n, id, def, gone, changed) VALUES (?, ?, ?, ?, 0)", n, id, def, marker);
				this.db.run(`ALTER TABLE tbl_rows ADD COLUMN c${n}`);
			}
			this.#foldEmpty(n, type);
		}
		return numbers;
	}
	/** Their rows must be gone. The ids can be used again: nobody has seen them. */
	releaseColumns(marker: number): void {
		for (const { n } of this.db.all<{ n: number }>("SELECT n FROM tbl_columns WHERE gone = ?", marker)) {
			if (this.#derived.fold.delete(n)) this.#spareFold.add(n);
			// Not an id that a column can have.
			this.db.run("UPDATE tbl_columns SET id = ?, def = '{}', gone = ?, changed = 0 WHERE n = ?", `spare:${n}`, SPARE, n);
		}
		this.#putDerived();
	}
	/**
	 * The cells go for good, and the SQL columns become spare ones. Emptying them takes one pass over the rows, however many they are;
	 * `DROP COLUMN` takes one for each. They get new numbers, because the log still names the old ones.
	 */
	recycleColumns(numbers: readonly number[]): void {
		if (numbers.length === 0) return;
		const { db } = this;
		const empty = (table: string, names: readonly string[]) => {
			if (names.length > 0) db.run(`UPDATE ${table} SET ${names.map((name) => `${name} = NULL`).join(", ")} WHERE ${joined(names.map((name) => `${name} IS NOT NULL`), "OR")}`);
		};
		const folded = numbers.filter((n) => this.#derived.fold.has(n));
		empty("tbl_rows", numbers.map((n) => `c${n}`));
		empty("tbl_fold", folded.map((n) => `f${n}`));
		const list = JSON.stringify(numbers);
		const past = db.first<{ bytes: number | null }>(`SELECT ${PAST_BYTES} AS bytes FROM tbl_past WHERE col IN (SELECT value FROM json_each(?))`, list)!.bytes;
		if (past !== null) this.setMeta("past_bytes", (this.meta<number>("past_bytes") ?? 0) - past);
		this.forgetMarks("col", list);
		for (const table of ["tbl_past", "tbl_options"]) db.run(`DELETE FROM ${table} WHERE col IN (SELECT value FROM json_each(?))`, list);
		let next = db.first<{ n: number }>("SELECT max(n) AS n FROM tbl_columns")!.n;
		for (const n of numbers) {
			const spare = ++next;
			db.run(`ALTER TABLE tbl_rows RENAME COLUMN c${n} TO c${spare}`);
			if (this.#derived.fold.delete(n)) {
				db.run(`ALTER TABLE tbl_fold RENAME COLUMN f${n} TO f${spare}`);
				this.#spareFold.add(spare);
			}
			if (this.#derived.keys.delete(n)) db.run(`ALTER TABLE tbl_keys DROP COLUMN k${n}`);
			db.run("UPDATE tbl_columns SET dropped = 1 WHERE n = ?", n);
			// Not an id that a column can have.
			db.run("INSERT INTO tbl_columns (n, id, def, gone, changed) VALUES (?, ?, '{}', ?, 0)", spare, `spare:${spare}`, SPARE);
		}
		this.#putDerived();
	}

	/** Of rows or columns that are gone for good: nobody can tell any more whether the owner wrote over the changes that had them. */
	forgetMarks(of: "row" | "col", list: string): void {
		const gone = `FROM tbl_marks WHERE ${of} IN (SELECT value FROM json_each(?))`;
		this.db.run(`UPDATE tbl_changes SET cells = NULL WHERE cells IS NOT NULL AND seq IN (SELECT seq ${gone})`, list);
		this.db.run(`DELETE ${gone}`, list);
	}

	// ------------------------------------------------------------------ derived texts and keys

	#putDerived(): void {
		this.setMeta("derived", JSON.stringify({ fold: [...this.#derived.fold], keys: [...this.#derived.keys], spare: [...this.#spareFold] }));
	}
	/**
	 * The search text of a column that has no cells yet. Every column gets it at once and keeps it from then on: building it later, for all
	 * columns of a large table together, would hold up everybody for seconds. The keys for sorting are built when a column is sorted.
	 */
	#foldEmpty(n: number, type: string): void {
		if (!FOLDED.has(type)) return;
		// While no column had any, new rows got no entry.
		if (this.#derived.fold.size === 0) this.db.run("INSERT OR IGNORE INTO tbl_fold (id) SELECT id FROM tbl_rows");
		if (!this.#spareFold.delete(n)) this.db.run(`ALTER TABLE tbl_fold ADD COLUMN f${n}`);
		this.#derived.fold.add(n);
		this.#putDerived();
	}
	/** Builds what a query needs and nobody needed before. From then on it follows every change. */
	ensureDerived(needs: Record<Kind, ReadonlySet<number>>): void {
		for (const kind of ["fold", "keys"] as const) {
			const missing = [...needs[kind]].filter((n) => !this.#derived[kind].has(n));
			if (missing.length === 0) continue;
			this.db.transaction(() => {
				for (const n of missing) this.db.run(`ALTER TABLE ${DERIVED[kind].table} ADD COLUMN ${DERIVED[kind].prefix}${n}`);
				this.#derive(kind, missing);
				for (const n of missing) this.#derived[kind].add(n);
				this.#putDerived();
			});
		}
	}
	#derive(kind: Kind, numbers: readonly number[]): void {
		const cells = numbers.map((n) => `c${n}`).join(", ");
		for (let last = 0; ; ) {
			const rows = this.db.all<RawRow>(`SELECT id, ${cells} FROM tbl_rows WHERE id > ? ORDER BY id LIMIT 2000`, last);
			if (rows.length === 0) return;
			last = rows.at(-1)!.id;
			this.#putDerivedRows(kind, numbers, rows.map((row) => row.id), (c, i) => rows[i]![`c${numbers[c]!}`]!);
		}
	}
	#putDerivedRows(kind: Kind, numbers: readonly number[], ids: readonly number[], cell: (column: number, row: number) => SqlParam): void {
		const { table, prefix, of } = DERIVED[kind];
		const defs = numbers.map((n) => this.definition(n));
		const names = numbers.map((n) => `${prefix}${n}`);
		const sql = `INSERT INTO ${table} (id, ${names.join(", ")}) SELECT value->>0, ${names.map((_, c) => `value->>${c + 1}`).join(", ")} FROM json_each(?) WHERE 1
			ON CONFLICT (id) DO UPDATE SET ${names.map((name) => `${name} = excluded.${name}`).join(", ")}`;
		const rows = ids.map((id, i) => [id, ...defs.map((def, c) => of(def, cell(c, i)))]);
		// A statement takes a parameter of at most 2 MB.
		let part: string[] = [];
		let size = 0;
		const flush = () => {
			if (part.length > 0) this.db.run(sql, `[${part.join(",")}]`);
			part = [];
			size = 0;
		};
		for (const row of rows) {
			const text = JSON.stringify(row);
			if (size + text.length > 500_000) flush();
			part.push(text);
			size += text.length;
		}
		flush();
	}
	/** A new row needs an entry for each, empty or not. */
	get derivedNumbers(): number[] {
		return [...new Set([...this.#derived.fold, ...this.#derived.keys])];
	}
	/** After these cells were written. */
	follow(numbers: readonly number[], ids: readonly number[], cell: (column: number, row: number) => SqlParam): void {
		for (const kind of ["fold", "keys"] as const) {
			const at = numbers.flatMap((n, c) => (this.#derived[kind].has(n) ? [c] : []));
			if (at.length > 0) this.#putDerivedRows(kind, at.map((c) => numbers[c]!), ids, (c, i) => cell(at[c]!, i));
		}
	}

	// ------------------------------------------------------------------ authors

	/** One entry per `authorKey`. An agent that comes back with another name is renamed everywhere; `renamed` says so. */
	author(author: Author): { n: number; renamed: boolean } {
		const [key, text] = [authorKey(author), JSON.stringify(author)];
		const sort = sortKeyOf({ type: "created_by", options: {} }, author as unknown as JsonObject) as string;
		const known = this.db.first<{ n: number; author: string; sort: string }>("SELECT n, author, sort FROM tbl_authors WHERE key = ?", key);
		if (known?.author === text) return { n: known.n, renamed: false };
		this.#authors.clear();
		const { n } = this.db.first<{ n: number }>(
			"INSERT INTO tbl_authors (key, sort, author) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET sort = excluded.sort, author = excluded.author RETURNING n",
			key, sort, text,
		)!;
		// A new author can match a search by name just as well.
		return { n, renamed: true };
	}
	authorOf(n: number): Author {
		let author = this.#authors.get(n);
		if (!author) {
			for (const row of this.db.all<{ n: number; author: string }>("SELECT n, author FROM tbl_authors")) this.#authors.set(row.n, JSON.parse(row.author) as Author);
			author = this.#authors.get(n);
		}
		if (!author) throw new Error(`author ${n} is not stored`);
		return author;
	}

	/** The last change of each SQL column. */
	columnsChangedAt(): Map<number, number> {
		return new Map(this.db.all<{ n: number; changed: number }>("SELECT n, changed FROM tbl_columns").map(({ n, changed }) => [n, changed]));
	}

	// ------------------------------------------------------------------ rows

	get rowCount(): number {
		this.#rowCount ??= this.db.first<{ n: number }>("SELECT count(*) AS n FROM tbl_rows WHERE gone IS NULL")!.n;
		return this.#rowCount;
	}
	/** After rows came or went. A count that was not read before is read when it is needed, and has them already. */
	countRows(change: number): void {
		if (this.#rowCount !== undefined) this.#rowCount += change;
	}
	/** By public id, also deleted ones. */
	find(rowIds: readonly string[]): Map<string, { id: number; gone: boolean }> {
		const found = new Map<string, { id: number; gone: boolean }>();
		for (const part of chunks(rowIds, 2_000)) {
			const rows = this.db.all<{ id: number; rid: string; gone: number | null }>("SELECT id, rid, gone FROM tbl_rows WHERE rid IN (SELECT value FROM json_each(?))", JSON.stringify(part));
			for (const { id, rid, gone } of rows) found.set(rid, { id, gone: gone !== null });
		}
		return found;
	}
	/** Those of the rows whose page has content. */
	withPage(ids: readonly number[]): Set<number> {
		return new Set([...chunks(ids, 5_000)].flatMap((part) => this.db.all<{ id: number }>("SELECT id FROM tbl_rows WHERE page IS NOT NULL AND id IN (SELECT value FROM json_each(?))", JSON.stringify(part)).map(({ id }) => id)));
	}
	publicIds(ids: readonly number[]): Map<number, string> {
		const found = new Map<number, string>();
		for (const part of chunks(ids, 5_000)) {
			for (const { id, rid } of this.db.all<{ id: number; rid: string }>("SELECT id, rid FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))", JSON.stringify(part))) found.set(id, rid);
		}
		return found;
	}
	#cell({ column: { type }, n }: PlacedColumn, row: RawRow): CellValue {
		const automatic = AUTOMATIC[type];
		if (!automatic) return decode(type, row[`c${n}`]!);
		if (type.endsWith("_time")) return type === "created_time" ? row.made_at : row.edit_at;
		return this.authorOf(type === "created_by" ? row.made_by : row.edit_by) as unknown as CellValue;
	}
	/** In the order of `ids`; ids that do not exist are left out. */
	read(ids: readonly number[], columns: readonly PlacedColumn[], withMarks = true): ReadRow[] {
		const cells = columns.filter(({ column }) => !AUTOMATIC[column.type]).map(({ n }) => `, r.c${n}`);
		const rows: ReadRow[] = [];
		for (const part of chunks(ids, 500)) {
			const list = JSON.stringify(part);
			const found = this.db.all<RawRow>(
				`SELECT r.id, r.rid, r.gone, r.page, r.made_at, r.made_by, r.edit_at, r.edit_by${cells.join("")} FROM json_each(?) j CROSS JOIN tbl_rows r ON r.id = j.value ORDER BY j.key`,
				list,
			);
			const marks = withMarks ? this.#marks(list, columns) : undefined;
			for (const raw of found) {
				const values: Record<ColumnId, CellValue> = {};
				for (const placed of columns) {
					const value = this.#cell(placed, raw);
					if (value !== null) values[placed.column.id] = value;
				}
				const { cells: marked, insertedBy } = marks?.get(raw.id) ?? {};
				const row: WireRow = {
					id: raw.rid,
					cells: values,
					...(marked && { marks: marked }),
					...(insertedBy !== undefined && { insertedBy }),
					...(raw.page !== null && { hasPage: true }),
				};
				rows.push({ id: raw.id, gone: raw.gone !== null, row });
			}
		}
		return rows;
	}
	/** A mark counts while the cell still has the value the agent gave it; so an undo of the owner brings it back. */
	#marks(ids: string, columns: readonly PlacedColumn[]): Map<number, { cells?: Record<ColumnId, string>; insertedBy?: string }> {
		const found = new Map<number, { cells?: Record<ColumnId, string>; insertedBy?: string }>();
		const marks = this.db.all<{ row: number; col: number; id: string; after: SqlParam }>(
			"SELECT m.row, m.col, c.id, m.after FROM json_each(?) j CROSS JOIN tbl_marks m ON m.row = j.value JOIN tbl_changes c ON c.seq = m.seq WHERE m.hidden IS NULL ORDER BY m.seq",
			ids,
		);
		if (marks.length === 0) return found;
		const numbers = new Map(columns.map(({ column, n }) => [n, column.id]));
		const used = [...new Set(marks.map((mark) => mark.col))].filter((n) => numbers.has(n));
		const present = new Map(
			used.length === 0 ? [] : this.db.all<RawRow>(`SELECT id, ${used.map((n) => `c${n}`).join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`, ids).map((row) => [row.id, row]),
		);
		for (const { row, col, id, after } of marks) {
			const entry = found.get(row) ?? {};
			if (col === 0) entry.insertedBy = id;
			else {
				const columnId = numbers.get(col);
				if (columnId === undefined || present.get(row)?.[`c${col}`] !== after) continue;
				entry.cells = { ...entry.cells, [columnId]: id };
			}
			found.set(row, entry);
		}
		return found;
	}
}
