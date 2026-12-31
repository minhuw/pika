/** The table of one document on its database. It knows no sockets: it takes plain data and returns the messages of the contract. */

import {
	type AgentRef,
	type AnchorResolution,
	type Author,
	DocumentError,
	type DocumentVersion,
	newId,
	type PlaceDelta,
} from "@pika/documents";
import {
	addressOfPlace, type AgentEditRowsRequest, type AgentEditRowsResult, type AgentQueryRequest, type AgentQueryResult, type AgentRowEdit, type AgentRowRequest, type AgentRowResult, type AgentSchemaEdit,
	type AgentSchemaResult, type AgentSummaryRequest, type AgentSummaryResult, type AgentTableDescription, type ColumnChangePreview, type ColumnId, type ColumnTarget, type CsvExport, type CsvExportInfo, queryLost, type RowId, staleRevision, TABLE_LIMITS,
	type TableRangeIds,
	type TableOp, type TableSchema, type TableServerMessage, type UndoResult, type WireEditResult,
} from "@pika/documents/table";
import { Agents, type PageChange, type RowPages } from "./agents.ts";
import { resolveAddresses } from "./anchors.ts";
import { markerOf, Stage } from "./bulk.ts";
import { Change, type Touched, touchedNothing } from "./change.ts";
import { compile } from "./compile.ts";
import { previewColumnChange } from "./convert.ts";
import { Editor, Refused, type RowsIn } from "./edits.ts";
import { type ExportOptions, inspectExport, TableExport } from "./export.ts";
import { afterOf, type Block } from "./log.ts";
import { type LiveContext, LiveQuery, type QueryRequest, type ServerMessage } from "./live.ts";
import { type Reversal, reverseChanges } from "./reverse.ts";
import { applySchemaOp, newSchema, type SchemaOp } from "./schema.ts";
import { type SeedOptions, seedTable } from "./seed.ts";
import { type Refusal, Script, SCRIPT_LIMITS, type TransactResult, type TransactTable } from "./script.ts";
import { chunks, type TableSql } from "./sql.ts";
import { STAGED, Store } from "./store.ts";
import { type TrimResult, type VersionInput, Versions } from "./versions.ts";
import type { TableOpSnapshot } from "../review.ts";
import { applyOperations, capture, checkOperations } from "./review.ts";

export interface EngineOptions {
	now?: () => number;
	pages?: RowPages;
}
/** Who makes a change. The same `changeId` never applies twice: the answer of the first time comes again. */
export interface ChangeInput {
	changeId: string;
	author: Author;
	/** Changes of one agent turn share it. */
	turnId?: string;
	at?: number;
}
/** What the connection that makes an edit has open. */
export interface Client {
	/** By query id. */
	queries: ReadonlyMap<string, LiveQuery>;
	openRows?: readonly RowId[];
}
export interface Commit<T> {
	result: T;
	changeId: string;
	/** Undefined when nothing was written: refused, repeated, or nothing to do. */
	touched?: Touched;
}
/** What an agent changes in one go. */
export interface AgentTableEdit {
	/** `revision` when the agent read the table. When it is another one now, nothing is changed. */
	expectedRevision?: number;
	/** Applied first; at most 100. */
	schema?: AgentSchemaEdit[];
	/** At most `rowsPerEdit`. They can name the columns `schema` adds, whose cells are expected to be `null`. */
	rows?: AgentRowEdit[];
	/** As in `AgentEditRowsRequest`. */
	createOptions?: boolean;
}
export type AgentTableEditResult =
	| {
			ok: true;
			changeId: string;
			/** Ids of new columns, options, and views, with the index in `schema`. */
			created: { index: number; id: string }[];
			/** With the index in `rows`. */
			rows: { index: number; row: RowId; address: string }[];
			createdOptions?: { column: string; name: string }[];
	  }
	/** Nothing was applied. */
	| ({ ok: false } & WithoutCall<Exclude<Refusal, { part: "call" | "patches" | "cells" }>>);
type WithoutCall<R> = R extends unknown ? Omit<R, "call"> : never;
/** Of an edit or a reversal by a client. */
export interface OwnCommit<T> extends Commit<T> {
	/** The number of the change, also of a repeated one. Undefined when none is stored. */
	seq?: number;
	/**
	 * All that it causes on the connection of the client, in the order to send it, before the `ack`: the schema, then for each query at
	 * most one revision, then the open rows. Queries of other connections learn of it by `others`.
	 */
	messages: TableServerMessage[];
}
export type ChangeState = "pending" | "kept" | "reverted";
export interface ChangeInfo {
	id: string;
	author: Author;
	turnId?: string;
	at: number;
	/** Only of agents. */
	state?: ChangeState;
	revertible: boolean;
}
interface ChangeRow {
	seq: number;
	id: string;
	author: number;
	turn: string | null;
	at: number;
	kind: string;
	targets: string | null;
	state: "pending" | "kept" | null;
	reversed: number | null;
	expired: number | null;
	revision: number;
	result: string;
}
type Instead<T> = { refusal: T };

/** Leaves a transaction that is not to be kept. */
class Leave extends Error {
	readonly value: unknown;
	constructor(value: unknown) {
		super("leave");
		this.value = value;
	}
}

export class TableEngine {
	readonly #store: Store;
	readonly #versions: Versions;
	readonly #agents: Agents;
	readonly #now: () => number;
	readonly #pages: RowPages | undefined;
	readonly #queries = new Set<LiveQuery>();
	readonly #revisions = newId("r").slice(0, 10);
	#revision = 0;
	/** "Now" for everything a script reads. */
	#frozen: number | undefined;
	/** The highest `revision` anybody can have seen. */
	#seen = 0;
	readonly #exports = new Set<TableExport>();
	#exported = 0;
	/** The change that is being made turned out to be none. */
	#unrecorded = false;

	constructor(sql: TableSql, { now = Date.now, pages }: EngineOptions = {}) {
		this.#store = new Store(sql);
		this.#versions = new Versions(this.#store);
		this.#agents = new Agents(this.#store, this.#versions, () => this.#frozen ?? now(), pages);
		this.#now = now;
		this.#pages = pages;
	}

	// ------------------------------------------------------------------ schema

	get exists(): boolean {
		return this.#store.exists;
	}
	get schema(): TableSchema {
		return this.#store.schema;
	}
	get rowCount(): number {
		return this.#store.rowCount;
	}
	/**
	 * Grows with every change of cells, rows, columns, or views, whoever makes it, and with reversals and restored versions; not with the
	 * text of pages. It is stored, never goes back, and never names two states.
	 */
	get revision(): number {
		return this.#store.meta<number>("revision") ?? 0;
	}
	schemaMessage(): ServerMessage<"table.schema"> {
		return { t: "table.schema", schema: this.#store.schema };
	}
	/** One text column "Name" and one view, or the schema given. */
	create(input: ChangeInput, schema: TableSchema = newSchema()): void {
		if (this.#store.exists) throw new DocumentError("invalid_operation", "This table exists already");
		this.#transaction(() => {
			const seq = this.#record(input, "create");
			this.#store.putState({ schema, numbers: Object.fromEntries(schema.columns.map(({ id }, i) => [id, i + 1])) }, seq);
			this.#raise(seq);
		});
		this.#seen = this.revision;
	}
	/** The change made a new revision. */
	#raise(seq: number): void {
		this.#store.setMeta("revision", this.revision + 1);
		this.#store.db.run("UPDATE tbl_changes SET revision = ? WHERE seq = ?", this.revision, seq);
	}
	/** When a transaction around calls of the engine was rolled back after one of them had returned, see `transact`. Open queries end: they answer `table.lost`. */
	reset(): void {
		this.#store.reload();
		// Somebody may have read in the transaction: its numbers must not come again for other contents.
		if (this.revision < this.#seen) {
			this.#store.setMeta("revision", ++this.#seen);
			this.#store.db.run("INSERT INTO tbl_raised (revision, seq) VALUES (?, ?)", this.#seen, this.#versions.lastSeq());
		}
		for (const query of [...this.#queries]) query.close();
	}

	// ------------------------------------------------------------------ changes

	#transaction<T>(run: () => T): T {
		try {
			return this.#store.db.transaction(run);
		} catch (error) {
			this.#store.reload();
			throw error;
		}
	}
	#row(changeId: string): ChangeRow | undefined {
		return this.#store.db.first<ChangeRow>("SELECT * FROM tbl_changes WHERE id = ?", changeId);
	}
	#record({ changeId, author, turnId, at = this.#now() }: ChangeInput, kind: string, { n } = this.#store.author(author)): number {
		if (typeof changeId !== "string" || changeId === "") throw new DocumentError("invalid_request", "A change needs an id");
		return this.#store.db.first<{ seq: number }>(
			"INSERT INTO tbl_changes (id, author, turn, at, kind, state) VALUES (?, ?, ?, ?, ?, ?) RETURNING seq",
			changeId, n, turnId ?? null, at, kind, author.kind === "agent" && kind === "edit" ? "pending" : null,
		)!.seq;
	}
	/** `run` writes the change; when it throws something `refusal` understands, nothing of it stays. */
	#commit<T>(input: ChangeInput, kind: string, run: (change: Change) => T, refusal: (error: unknown) => Instead<T> | undefined = () => undefined, targets?: number[]): Commit<T> {
		const { changeId } = input;
		if (this.#store.open !== undefined) throw new Error("a change cannot be made inside another one");
		const known = this.#row(changeId);
		if (known) return { result: JSON.parse(known.result) as T, changeId };
		let done: { result: T; touched?: Touched };
		let kept = false;
		try {
			done = this.#transaction(() => {
				const author = this.#store.author(input.author);
				const change = new Change(this.#store, this.#record(input, kind, author), input.author, input.at ?? this.#now(), true, author);
				change.restores = kind === "reverse" || kind === "restore";
				const { seq, touched } = change;
				const { db } = this.#store;
				this.#store.open = seq;
				const result = run(change);
				if (this.#unrecorded) {
					// Only read: there is nothing to keep or to take back. What the reads built stays, and so does what the host wrote.
					db.run("DELETE FROM tbl_changes WHERE seq = ?", seq);
					return { result };
				}
				change.finish();
				const { bytes } = change;
				db.run("UPDATE tbl_changes SET result = ?, bytes = ?, targets = ? WHERE seq = ?", JSON.stringify(result), bytes, targets ? JSON.stringify(targets) : null, seq);
				if (touched.marks) this.#store.setMeta("marked", 1);
				if (kind === "edit" && input.author.kind === "agent" && !touched.schema && !touched.pages && touched.order.size === 0) {
					db.run("UPDATE tbl_changes SET cells = (SELECT count(*) FROM tbl_marks WHERE seq = ?) WHERE seq = ?", seq, seq);
				}
				if (touched.schema || touched.order.size > 0 || [...touched.columns].some((n) => n > 0)) this.#raise(seq);
				else db.run("UPDATE tbl_changes SET revision = ? WHERE seq = ?", this.revision, seq);
				return { result, touched };
			});
			this.#seen = this.revision;
			kept = true;
		} catch (error) {
			const refused = refusal(error);
			if (!refused) throw error;
			return { result: refused.refusal, changeId };
		} finally {
			this.#store.open = undefined;
			this.#unrecorded = false;
			this.#agents.ended(!kept);
		}
		if (done.touched) this.#publish(done.touched);
		return { ...done, changeId };
	}
	#publish(touched: Touched): void {
		for (const query of this.#queries) query.pending.push(touched);
	}

	/** Nothing for a refused or repeated change: the client has its effects from its subscriptions. */
	#own<T>(made: Commit<T>, client: Client | undefined): OwnCommit<T> {
		const { touched } = made;
		const seq = touched?.seq ?? this.#row(made.changeId)?.seq;
		const commit = { ...made, ...(seq !== undefined && { seq }) };
		if (!touched || !client) return { ...commit, messages: [] };
		return {
			...commit,
			messages: [
				...(touched.schema ? [this.schemaMessage()] : []),
				...[...client.queries.values()].flatMap((query) => query.own(touched)),
				...this.rowMessages(client.openRows ?? [], touched),
			],
		};
	}
	/** For the connections that did not make the change; queries have `others`, which can be called later, for several changes at once. */
	messagesFor(touched: Touched, openRows: readonly RowId[]): TableServerMessage[] {
		return [...(touched.schema ? [this.schemaMessage()] : []), ...this.rowMessages(openRows, touched)];
	}

	/**
	 * One change, all or nothing. Ranges name queries of `client`; one of an old revision throws
	 * `staleRevision`, one of a query that is not open `queryLost`. Afterwards call
	 * `others` of the queries of all other connections, at once or later.
	 */
	edit(input: ChangeInput & { ops: TableOp[]; client?: Client }): OwnCommit<WireEditResult> {
		const { ops, client, author } = input;
		const queryOf = (queryId: string): LiveQuery => {
			const query = client?.queries.get(queryId);
			if (!query) throw queryLost();
			return query;
		};
		const rowsIn: RowsIn = (range) => queryOf(range.queryId).rowsIn(range);
		// Not refusals of rows: the client has to select again. A repeated change has its answer already.
		if (!this.#row(input.changeId)) {
			for (const op of Array.isArray(ops) ? ops : []) {
				if (!("range" in op)) continue;
				const { revision } = queryOf(op.range.queryId);
				if (op.range.revision !== revision) throw staleRevision(revision);
			}
		}
		const commit = this.#commit<WireEditResult>(
			input,
			"edit",
			(change) => {
				const editor = new Editor(this.#store, change, rowsIn, author.kind === "agent" ? TABLE_LIMITS.rowsPerEdit : TABLE_LIMITS.ownerRowsPerEdit, () => this.#agents.writePages(), { changeId: input.changeId, author });
				editor.run(ops);
				return { ok: true as const, rows: change.touched.rows.size };
			},
			(error) => {
				if (!(error instanceof Refused)) return undefined;
				const [first] = error.refused;
				const more = error.refused.length > 1 ? `${error.refused.length} parts of the edit were refused. The first: ` : "";
				return { refusal: { ok: false, error: first!.code, message: more + first!.message, refused: error.refused } };
			},
		);
		return this.#own(commit, client);
	}

	/** Rows for one large change, stored in many steps while others go on editing. `id`: a number that no other stage has. */
	stage(id: number): Stage {
		return new Stage(this.#store, id);
	}
	/**
	 * The rows of the stage become visible. `schema`: the new columns it made room for, and new options that its cells name. Whether the
	 * other columns are still those the cells were read for must be checked before.
	 */
	commitStage<T>({ stage, schema, result, ...input }: ChangeInput & { stage: Stage; schema: readonly SchemaOp[]; result: T }): Commit<T> {
		return this.#commit(input, "import", (change) => {
			if (schema.length > 0) change.setSchema(schema.reduce(applySchemaOp, this.#store.schema), stage.numbers);
			change.step++;
			change.adoptRows(stage.id, markerOf(stage.id));
			return result;
		});
	}

	/**
	 * Takes a change back as a new one: undo, redo, and the reversal of an agent's change. `client` as in `edit`. `kept`: what stays because
	 * somebody wrote there since. It is not stored: undefined when the reversal was made already, or there was nothing to do.
	 */
	reverse(input: ChangeInput & { target: string; client?: Client }): OwnCommit<UndoResult> & { kept?: Reversal["kept"] } {
		const target = this.#row(input.target);
		const { kept, ...commit } = !target || target.kind === "create" ? { ...this.#nothing(input), kept: undefined } : this.#reverse(input, [target]);
		return { ...this.#own(commit, input.client), ...(kept && { kept }) };
	}
	/** All pending changes of one agent turn. */
	reverseTurn(input: ChangeInput & { agent: AgentRef; target: string }): Commit<UndoResult> & { kept?: Reversal["kept"] } {
		const { n } = this.#store.author({ kind: "agent", agent: input.agent });
		return this.#reverse(input, this.#store.db.all<ChangeRow>("SELECT * FROM tbl_changes WHERE turn = ? AND author = ? AND state = 'pending' AND reversed IS NULL ORDER BY seq DESC", input.target, n));
	}
	#nothing({ changeId }: ChangeInput): Commit<UndoResult> {
		const known = this.#row(changeId);
		return { changeId, result: known ? (JSON.parse(known.result) as UndoResult) : { changeId, undone: 0, refused: [] } };
	}
	#reverse(input: ChangeInput, targets: ChangeRow[]): Commit<UndoResult> & { kept?: Reversal["kept"] } {
		const { changeId } = input;
		let left: Reversal["kept"] | undefined;
		const open = targets.filter((target) => target.reversed === null);
		if (this.#row(changeId) || open.length === 0) return this.#nothing(input);
		if (open.some((target) => target.expired !== null)) throw new DocumentError("history_expired", "This change is too old to be taken back on its own; restore an earlier version instead");
		const { db } = this.#store;
		const commit = this.#commit<UndoResult>(
			input,
			"reverse",
			(change) => {
				const { undone, refused, kept }: Reversal = reverseChanges(this.#store, change, open.map((target) => target.seq), this.#pages);
				for (const { seq, targets: earlier } of open) {
					db.run("UPDATE tbl_changes SET reversed = ? WHERE seq = ?", change.seq, seq);
					// What an undo took back is there again after a redo.
					if (earlier !== null) db.run("UPDATE tbl_changes SET reversed = NULL WHERE seq IN (SELECT value FROM json_each(?))", earlier);
				}
				left = kept;
				return { changeId, undone, refused, ...(kept.rows > 0 && { kept: kept.rows }) };
			},
			undefined,
			open.map((target) => target.seq),
		);
		return { ...commit, ...(left && { kept: left }) };
	}

	change(changeId: string): ChangeInfo | undefined {
		const row = this.#row(changeId);
		return row && this.#info(row);
	}
	#info({ id, author, turn, at, state, reversed, expired }: ChangeRow): ChangeInfo {
		return {
			id, author: this.#store.authorOf(author), at, revertible: reversed === null && expired === null,
			...(turn !== null && { turnId: turn }), ...(state !== null && { state: reversed === null ? state : "reverted" }),
		};
	}
	/** Whether the change added the row. */
	added(changeId: string, rowId: RowId): boolean {
		return this.#store.db.first("SELECT 1 FROM tbl_rows r JOIN tbl_changes c ON c.seq = r.born WHERE r.rid = ? AND c.id = ?", rowId, changeId) !== undefined;
	}
	/** The owner accepts an agent's change: its marks go, and those of earlier changes to the same cells. */
	keep(changeId: string): Commit<null> {
		const target = this.#row(changeId);
		if (target?.state !== "pending") return { result: null, changeId };
		const { db } = this.#store;
		const touched = touchedNothing(target.seq);
		this.#transaction(() => {
			db.run("UPDATE tbl_changes SET state = 'kept' WHERE seq = ?", target.seq);
			for (const { row } of db.all<{ row: number }>("SELECT DISTINCT row FROM tbl_marks WHERE seq = ?", target.seq)) touched.rows.add(row);
			const cells = "(row, col) IN (SELECT row, col FROM tbl_marks WHERE seq = ?)";
			db.run(`UPDATE tbl_marks SET hidden = 1 WHERE seq <= ? AND ${cells}`, target.seq, target.seq);
			// An earlier change that still waits needs them, see `overwritten`.
			db.run(
				`DELETE FROM tbl_marks AS m WHERE hidden = 1 AND ${cells} AND NOT EXISTS (
					SELECT 1 FROM tbl_marks w JOIN tbl_changes c ON c.seq = w.seq WHERE w.row = m.row AND w.col = m.col AND w.seq <= m.seq AND c.state = 'pending' AND c.reversed IS NULL)`, target.seq,
			);
		});
		touched.marks = true;
		this.#publish(touched);
		return { result: null, changeId, touched };
	}
	/**
	 * Of the changes `seqs` those that wait for the owner, by id: whether the change wrote only cells, and the owner wrote another value into
	 * each of them later that is there now.
	 */
	overwritten(seqs: Iterable<number>): Map<string, boolean> {
		const { db } = this.#store;
		const found = new Map<string, boolean>();
		for (const seq of seqs) {
			const change = db.first<{ id: string; cells: number | null }>("SELECT id, cells FROM tbl_changes WHERE seq = ? AND state = 'pending' AND reversed IS NULL", seq);
			if (change) found.set(change.id, change.cells !== null && change.cells > 0 && !db.first("SELECT 1 FROM tbl_marks INDEXED BY tbl_marks_standing WHERE seq = ? AND owner IS NULL LIMIT 1", seq));
		}
		return found;
	}
	/** The names of the present columns in which the change wrote cells, in their order. */
	columnsOf({ columns }: Touched): string[] {
		return this.#store.columns.filter(({ n }) => columns.has(n)).map(({ column }) => column.name);
	}
	/** Addresses of what the change touched, for its anchors: at most 100. */
	placesOf(changeId: string, wanted = 20): string[] {
		const limit = Math.min(wanted, 100);
		const target = this.#row(changeId);
		if (!target) return [];
		const { db } = this.#store;
		const ids = new Map(db.all<{ n: number; id: string }>("SELECT n, id FROM tbl_columns").map(({ n, id }) => [n, id]));
		const places = new Set<string>();
		for (const { n, kind, col, rid, before } of db.all<{ n: number; kind: string; col: number | null; rid: string | null; before: string | null }>(
			"SELECT l.n, l.kind, l.col, r.rid, CASE WHEN l.kind IN ('i', 's') THEN l.before END AS before FROM tbl_log l LEFT JOIN tbl_rows r ON r.id = l.row WHERE l.seq = ? ORDER BY l.n LIMIT ?", target.seq, limit,
		)) {
			if (places.size >= limit) break;
			if (kind === "b") {
				// One at a time: a block has some thousand cells.
				const block = JSON.parse(db.first<{ before: string }>("SELECT before FROM tbl_log WHERE n = ?", n)!.before) as Block;
				const rows = this.#store.publicIds(block.i.slice(0, limit));
				for (const [i, id] of block.i.slice(0, limit).entries()) {
					for (const [c, column] of block.c.entries()) {
						if (block.b[c]![i] !== afterOf(block.a, c, i) && rows.has(id)) places.add(addressOfPlace({ kind: "cell", rowId: rows.get(id)!, columnId: ids.get(column)! }));
					}
				}
			} else if (kind === "c" && rid !== null) places.add(addressOfPlace({ kind: "cell", rowId: rid, columnId: ids.get(col!)! }));
			else if (kind === "o" && rid !== null) places.add(addressOfPlace({ kind: "row", rowId: rid }));
			else if (kind === "i") {
				for (const rowId of this.#store.publicIds((JSON.parse(before!) as [number, string][]).slice(0, limit).map(([id]) => id)).values()) places.add(addressOfPlace({ kind: "row", rowId }));
			}
		}
		// New or converted columns.
		for (const { n } of db.all<{ n: number }>("SELECT DISTINCT n FROM tbl_columns WHERE changed = ? AND gone IS NULL ORDER BY n", target.seq)) {
			if (db.first("SELECT 1 FROM tbl_log WHERE seq = ? AND kind = 's' LIMIT 1", target.seq)) places.add(addressOfPlace({ kind: "column", columnId: ids.get(n)! }));
		}
		return [...places].slice(0, limit);
	}
	/** True while the row still has a record in the table (live or deleted-but-not-purged; excludes bulk-staged rows). */
	hasRow(rowId: RowId): boolean {
		const row = this.#store.db.first<{ gone: number | null }>("SELECT gone FROM tbl_rows WHERE rid = ?", rowId);
		return row !== undefined && (row.gone === null || row.gone < STAGED);
	}
	/** Those of the ids of which no row is left, not even a deleted one: nothing can bring them back. */
	purgedOf(rowIds: readonly RowId[]): RowId[] {
		const gone = "SELECT j.value AS rid FROM json_each(?) j WHERE NOT EXISTS (SELECT 1 FROM tbl_rows WHERE rid = j.value)";
		return [...chunks(rowIds, 5_000)].flatMap((part) => this.#store.db.all<{ rid: string }>(gone, JSON.stringify(part)).map((row) => row.rid));
	}
	/** Somebody wrote on the page of a row. */
	pageChanged({ rowId, hasPage, author, at = this.#now() }: { rowId: RowId; hasPage: boolean; author: Author; at?: number }): Touched | undefined {
		const row = this.#store.find([rowId]).get(rowId);
		if (!row) return undefined;
		const touched = this.#transaction(() => {
			const change = new Change(this.#store, this.#versions.lastSeq(), author, at, false);
			change.setPage(row.id, hasPage);
			return change.touched;
		});
		this.#publish(touched);
		return touched;
	}

	// ------------------------------------------------------------------ queries, rows, and anchors

	#context(read: LiveContext["read"], closed: LiveContext["closed"]): LiveContext {
		return { store: this.#store, now: this.#now, nextRevision: () => `${this.#revisions}.${++this.#revision}`, closed, read };
	}
	/** For the queries on the present state. */
	#past(): NonNullable<LiveContext["past"]> {
		return {
			made: (revision) => revision.startsWith(`${this.#revisions}.`),
			last: () => this.#versions.lastSeq(),
			at: (seq, columns, run) => {
				const changed = this.#versions.changedAfter(seq, columns);
				return changed && this.#rolledBack((change) => this.#versions.goTo(change, seq, true, columns), () => run(changed));
			},
		};
	}
	/** `q` is only used in the messages. To put another query in its place, call `open` of the query. */
	openQuery(q: string, request: QueryRequest): { query: LiveQuery; message: ServerMessage<"table.revision"> } {
		if (this.#queries.size >= TABLE_LIMITS.queriesPerDocument) {
			throw new DocumentError("too_large", `At most ${TABLE_LIMITS.queriesPerDocument} queries can be open on a table`, { limit: TABLE_LIMITS.queriesPerDocument });
		}
		const query = new LiveQuery(q, request.query, { ...this.#context((run) => run(), (closed) => void this.#queries.delete(closed)), past: this.#past() });
		const message = query.open(request);
		this.#queries.add(query);
		return { query, message };
	}
	/** With `after`, only those the change touched. */
	rowMessages(rowIds: readonly RowId[], after?: Touched): ServerMessage<"table.row">[] {
		const found = this.#store.find(rowIds);
		return rowIds.flatMap((rowId) => {
			const at = found.get(rowId);
			if (after && !after.schema && !(at && after.rows.has(at.id))) return [];
			const row = at && !at.gone ? this.#store.read([at.id], this.#store.columns)[0]!.row : null;
			return [{ t: "table.row", rowId, row }];
		});
	}
	resolve(addresses: readonly string[]): Record<string, AnchorResolution> {
		return resolveAddresses(this.#store, addresses);
	}
	/** Those of the ids that no row and no column has now. */
	deletedOf({ rowIds = [], columnIds = [] }: TableRangeIds): { rowIds: Set<RowId>; columnIds: Set<ColumnId> } {
		const rows = this.#store.find([...rowIds]);
		const columns = new Set(this.#store.columns.map(({ column }) => column.id));
		return {
			rowIds: new Set(rowIds.filter((id) => rows.get(id)?.gone !== false)),
			columnIds: new Set(columnIds.filter((id) => !columns.has(id))),
		};
	}
	previewColumnChange(columnId: ColumnId, next: ColumnTarget): ColumnChangePreview {
		return previewColumnChange(this.#store, columnId, next);
	}

	/** The table, or a query, as CSV in pieces of 64 KiB, as it is now, whatever happens until the last piece. */
	openExport(input: CsvExport, options?: ExportOptions): TableExport {
		const opened = new TableExport(this.#store, ++this.#exported, input, this.#now, (closed) => void this.#exports.delete(closed), options);
		this.#exports.add(opened);
		return opened;
	}
	inspectExport(input: Pick<CsvExport, "query">): CsvExportInfo {
		return inspectExport(this.#store, input, this.#now());
	}

	// ------------------------------------------------------------------ agents

	describe(): AgentTableDescription {
		return this.#agents.describe();
	}
	query(request: AgentQueryRequest): AgentQueryResult {
		return this.#agents.query(request);
	}
	row(request: AgentRowRequest): AgentRowResult {
		return this.#agents.row(request);
	}
	summarize(request: AgentSummaryRequest): AgentSummaryResult {
		return this.#agents.summarize(request);
	}
	/**
	 * Runs a script inside one change: its reads see what it wrote so far, which nobody else does. All or nothing, one `changeId`, and
	 * taken back as one. A throw from `run` takes everything back and comes out here; a refused write does so too, whatever `run` makes
	 * of it, and is the result. `run` is synchronous, and must not call the engine except by `table`. Without a call that writes no change
	 * is recorded. The value must be JSON: a repeated `changeId` gets it again, and `run` is not called.
	 *
	 * `revision` is the token for `since`: the one the change made, also when its `changeId` is repeated, and the present one when there is
	 * no change.
	 *
	 * `dryRun` does all of this for any `changeId`, takes everything back, and records nothing.
	 *
	 * After a throw, a refusal, or a dry run the engine is as before, and open queries go on. That holds also inside a transaction of the
	 * host, whether that one is kept or not. The host must call `reset` only when its own transaction was rolled back after a call of the
	 * engine that had returned, a read included: only then the engine believes in something that is gone. So what must succeed or fail
	 * together with the script belongs into `run`.
	 */
	transact<T>(input: ChangeInput & { expectedRevision?: number; dryRun?: boolean }, run: (table: TransactTable) => T): Commit<TransactResult<T> & { revision: number }> {
		const { result, ...commit } = this.#transact(input, run, SCRIPT_LIMITS.rows);
		const revision = (input.dryRun ? undefined : this.#row(input.changeId)?.revision) ?? this.revision;
		return { ...commit, result: { ...result, revision } };
	}
	/** Only a trusted proposal read from this document can supply operations. */
	review<T>(input: ChangeInput & { expectedRevision?: number }, run: (table: TransactTable) => T, prior: TableOpSnapshot[] = []) {
		let finish: (() => PlaceDelta[]) | undefined;
		const initial = this.schema;
		const overlayPages = prior.some((op) => op.op === "page" || (op.op === "row" && op.after?.page));
		let result: TransactResult<T>;
		try {
			({ result } = this.#transact({ ...input, dryRun: true }, run, SCRIPT_LIMITS.rows, {
				before: (change) => {
					if (prior.length) applyOperations(this.#store, this.#pages, change, prior, input);
				},
				after: (change) => {
					finish = capture(this.#store, this.#pages, change.touched, initial);
				},
			}));
		} finally {
			if (overlayPages) this.#pages?.rolledBack();
		}
		return { result, wrote: !!finish, parts: result.ok && finish ? finish() : [] };
	}
	inspectReview(ops: TableOpSnapshot[]) {
		return checkOperations(this.#store, this.#pages, ops);
	}
	acceptReview(input: ChangeInput, ops: TableOpSnapshot[]) {
		return this.#commit(input, "edit", (change) => {
			applyOperations(this.#store, this.#pages, change, ops, input);
			return { ok: true };
		});
	}
	#transact<T>(
		input: ChangeInput & { expectedRevision?: number; dryRun?: boolean },
		run: (table: TransactTable) => T,
		rowLimit: number,
		review?: { before(change: Change): void; after(change: Change): void },
	): Commit<TransactResult<T>> {
		const { changeId, author, turnId, at = this.#now(), expectedRevision, dryRun = false } = input;
		const page = { changeId, author, at, ...(turnId !== undefined && { turnId }) };
		let script: Script | undefined;
		const work = (change: Change): TransactResult<T> => {
			const { revision } = this;
			if (expectedRevision !== undefined && expectedRevision !== revision) {
				throw new Leave({ ok: false, part: "revision", code: "conflict", message: "The table was changed since it was read; read it again", revision });
			}
			review?.before(change);
			script = new Script(this.#agents, this.#editor(change, page), change, page, rowLimit);
			const value = script.run(run);
			if (script.wrote) review?.after(change);
			if (dryRun) throw new Leave({ ok: true, value });
			this.#unrecorded = !script.wrote;
			return { ok: true, value };
		};
		const now = this.#frozen;
		this.#frozen = at;
		try {
			const commit = this.#commit<TransactResult<T>>({ ...page, ...(dryRun && { changeId: newId("dry") }) }, "edit", work, (error) => {
				if (script?.refusal) return { refusal: { ok: false, ...script.refusal } };
				return error instanceof Leave ? { refusal: error.value as TransactResult<T> } : undefined;
			});
			return { ...commit, changeId };
		} finally {
			this.#frozen = now;
		}
	}
	/** Columns, views, and rows in one change, without a script. */
	editTable(input: ChangeInput & AgentTableEdit): Commit<AgentTableEditResult> {
		const { schema, rows, createOptions = false, ...change } = input;
		const given = (list: unknown) => list !== undefined && !(Array.isArray(list) && list.length === 0);
		const { result, ...commit } = this.#transact(change, (table) => {
			if (!given(schema) && !given(rows)) throw new DocumentError("invalid_request", "There is nothing to edit");
			const created = given(schema) ? table.editSchema(schema!) : [];
			return { created, ...(given(rows) ? table.editRows(rows!, { createOptions }) : { rows: [] }) };
		}, TABLE_LIMITS.rowsPerEdit);
		if (result.ok) return { ...commit, result: { ok: true, changeId: input.changeId, ...result.value } };
		if (result.part === "call" || result.part === "patches" || result.part === "cells") throw new DocumentError(result.code, result.message);
		const { call: _call, ...refusal } = { call: 0, ...result };
		return { ...commit, result: refusal };
	}
	/** `editTable` with rows alone. */
	editRows({ request, ...input }: ChangeInput & { request: AgentEditRowsRequest }): Commit<AgentEditRowsResult> {
		const { edits, createOptions } = request;
		const { result, ...commit } = this.editTable({ ...input, rows: edits, ...(createOptions !== undefined && { createOptions }) });
		if (result.ok) {
			const { created: _created, ...rest } = result;
			return { ...commit, result: rest };
		}
		if (result.part !== "rows") throw new Error(`an edit of rows was refused for its ${result.part}`);
		return { ...commit, result: { ok: false, refused: result.refused } };
	}
	/** `editTable` with the schema alone. */
	editSchema({ edits, ...input }: ChangeInput & { edits: AgentSchemaEdit[] }): Commit<AgentSchemaResult> {
		const { result, ...commit } = this.editTable({ ...input, schema: edits });
		if (result.ok) return { ...commit, result: { ok: true, changeId: result.changeId, created: result.created } };
		if (result.part !== "schema") throw new Error(`an edit of the schema was refused for its ${result.part}`);
		const { part: _part, ...refusal } = result;
		return { ...commit, result: refusal };
	}
	#editor(change: Change, page: PageChange): Editor {
		const none: RowsIn = () => {
			throw new DocumentError("invalid_operation", "Agents have no ranges");
		};
		return new Editor(this.#store, change, none, TABLE_LIMITS.rowsPerEdit, () => this.#agents.writePages(), page);
	}

	// ------------------------------------------------------------------ versions

	recordVersion(input: VersionInput): DocumentVersion {
		return this.#transaction(() => this.#versions.record(input));
	}
	versions(): DocumentVersion[] {
		return this.#versions.list();
	}
	newestVersion(): string | undefined {
		return this.#versions.newest();
	}
	renameVersion(id: string, name: string | null): void {
		this.#versions.rename(id, name);
	}
	deleteVersion(id: string): void {
		this.#transaction(() => this.#versions.delete(id));
	}
	/** The newest version before each change that can still be taken back. */
	protectedVersionIds(): Set<string> {
		return this.#versions.protectedIds();
	}
	/** Whether anything changed since the version. */
	changedSince(versionId: string): boolean {
		return this.#versions.lastSeq() > this.#versions.seqOf(versionId);
	}
	/** The log position of a version; refuses when it does not exist. */
	versionSeq(versionId: string): number {
		return this.#versions.seqOf(versionId);
	}
	/** Writes only what differs, as one change that can be taken back. */
	restoreVersion(input: ChangeInput & { versionId: string; seq?: number }): Commit<{ rows: number }> {
		// Read the target's position before anything can thin it; a repeated change id changes nothing.
		const seq = input.seq ?? (this.#row(input.changeId) ? undefined : this.#versions.seqOf(input.versionId));
		return this.#commit(input, "restore", (change) => {
			// Its own entry in the list of changes comes after everything the version lacks.
			this.#versions.goTo(change, seq ?? this.#versions.seqOf(input.versionId), false);
			return { rows: change.touched.rows.size };
		});
	}
	openVersion(versionId: string): TableVersion {
		const seq = this.#versions.seqOf(versionId);
		return new TableVersion(this.#store, this.#versions, seq, (read) => this.#context(read, () => {}), (run) => this.#at(versionId, seq, run));
	}
	/** Brings the database back to the version, reads, and takes the transaction back. */
	#at<T>(versionId: string, seq: number, run: () => T): T {
		return this.#rolledBack((change) => {
			this.#versions.goTo(change, seq, true);
			const pages = this.#pages?.contentAt?.(versionId) ?? [];
			if (pages.length > 0) {
				const list = JSON.stringify(pages.map(({ rowId, hasContent }) => [rowId, hasContent ? 1 : null]));
				this.#store.db.run("UPDATE tbl_rows SET page = j.value->>1 FROM json_each(?) j WHERE tbl_rows.rid = j.value->>0", list);
			}
		}, run);
	}
	/** Reads after `write`, of which nothing stays. */
	#rolledBack<T>(write: (change: Change) => void, read: () => T): T {
		try {
			return this.#store.db.transaction(() => {
				write(new Change(this.#store, this.#versions.lastSeq() + 1, { kind: "owner" }, this.#now(), false));
				throw new Leave(read());
			});
		} catch (error) {
			if (error instanceof Leave) return error.value as T;
			throw error;
		} finally {
			this.#store.reload();
		}
	}
	/** Does nothing while an export goes on, which needs the history. One that nobody read for some minutes is ended. */
	trimHistory(budgetBytes: number): TrimResult {
		for (const open of this.#exports) if (open.isIdle) open.fail(new DocumentError("unavailable", "The export was not read for too long; start it again"));
		if (this.#exports.size > 0) return { bytes: this.historyBytes(), more: false, expired: [], droppedVersions: [] };
		return this.#transaction(() => this.#versions.trim(budgetBytes));
	}
	historyBytes(): number {
		const { log, past } = this.#versions.bytes();
		return log + past;
	}

	/** Fills a new table with rows for tests and the development page. They cannot be undone. */
	seed(options: SeedOptions): void {
		if (this.#store.exists) throw new DocumentError("invalid_operation", "Only a new table can be seeded");
		const input: ChangeInput = { changeId: newId("chg"), author: { kind: "owner" } };
		this.#transaction(() => {
			const seq = this.#record(input, "create");
			const change = new Change(this.#store, seq, input.author, this.#now(), false);
			seedTable(this.#store, change, options);
			this.#raise(seq);
		});
		this.#seen = this.revision;
	}
}

/**
 * An old version, read only, with the queries of the contract. Every call costs as much as restoring the version would, because it does
 * that and takes it back: time grows with what changed since, and nothing is stored.
 */
export class TableVersion {
	readonly schema: TableSchema;
	readonly #store: Store;
	readonly #context: LiveContext;
	readonly #at: <T>(run: () => T) => T;

	constructor(store: Store, versions: Versions, seq: number, context: (read: LiveContext["read"]) => LiveContext, at: <T>(run: () => T) => T) {
		this.#store = store;
		this.schema = versions.schemaAt(seq).schema;
		this.#state = versions.schemaAt(seq);
		let inside = false;
		this.#at = (run) => {
			if (inside) return run();
			inside = true;
			try {
				return at(run);
			} finally {
				inside = false;
			}
		};
		this.#context = context((run) => this.#at(run));
	}
	readonly #state;
	/** Edits do not reach the query; `apply` changes nothing. */
	openQuery(q: string, request: QueryRequest): { query: LiveQuery; message: ServerMessage<"table.revision"> } {
		// Made outside the transaction, or it would be made again by every call.
		this.#store.ensureDerived(compile(this.#store, request.query, { now: this.#context.now(), state: this.#state }).needs);
		const query = new LiveQuery(q, request.query, this.#context);
		return { query, message: query.open(request) };
	}
	rowMessages(rowIds: readonly RowId[]): ServerMessage<"table.row">[] {
		return this.#at(() => {
			const found = this.#store.find(rowIds);
			return rowIds.map((rowId) => {
				const at = found.get(rowId);
				return { t: "table.row", rowId, row: at && !at.gone ? this.#store.read([at.id], this.#store.columns)[0]!.row : null };
			});
		});
	}
}
