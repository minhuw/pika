/** Tables with several clients on `node:sqlite`. */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AgentRef, DocumentError, DocumentSession, DocumentTypeModule } from "@pika/documents";
import type { CellValue, TableOp, TableQuery, TableQueryInput, TableSchema, TableSession } from "@pika/documents/table";
import { vi } from "vitest";
import type { SqlRow } from "../../src/engine/index.ts";
import { createMemoryTables, type MemoryDatabase, type MemoryTables, nestedTransactions } from "../../src/memory/index.ts";

export const ID = "doc_table";
export const NAME = "col_name";
export const COUNT = "col_count";
export const STATUS = "col_status";
export const ada: AgentRef = { sessionId: "ses_ada", name: "Ada" };
export const bob: AgentRef = { sessionId: "ses_bob", name: "Bob" };
export const ALL: TableQueryInput = { viewId: "viw_all" };
export const SORTED: TableQueryInput = { definition: { sorts: [{ columnId: NAME, direction: "asc" }] } };
export const BOARD: TableQueryInput = { definition: { group: { columnId: STATUS, showEmptyGroups: true } } };
export const schema = (): TableSchema => ({
	revision: 1,
	primaryColumnId: NAME,
	columns: [
		{ id: NAME, name: "Name", type: "text", options: {} },
		{ id: COUNT, name: "Count", type: "number", options: { format: "percent" } },
		{ id: STATUS, name: "Status", type: "select", options: { options: [{ id: "opt_a", name: "Open", color: "gray" }, { id: "opt_b", name: "Done", color: "green" }] } },
	],
	views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
});

/** With the limits of a Durable Object, as `tests/engine/database.ts`, and with bytes. */
export function openDatabase(): MemoryDatabase {
	const raw = new DatabaseSync(":memory:");
	let statements = new Map<string, StatementSync>();
	return {
		exec(sql, ...params) {
			if (params.length > 100) throw new Error(`${params.length} parameters`);
			if (sql.length > 100_000) throw new Error(`a statement of ${sql.length} characters`);
			for (const param of params) if (typeof param === "string" && param.length > 2_000_000) throw new Error("a value over 2 MB");
			let statement = statements.get(sql);
			if (!statement) {
				if (statements.size > 500) statements = new Map();
				statements.set(sql, (statement = raw.prepare(sql)));
			}
			return statement.all(...params) as SqlRow[];
		},
		transaction: nestedTransactions((sql) => raw.exec(sql)),
	};
}
/** Not a plain import: `docs-text` is compiled with other checks. */
const TEXT: string = "@pika/docs-text";
export const loadText = async (): Promise<{ textModule: DocumentTypeModule; sourceOf(doc: DocumentSession["doc"]): { toString(): string; length: number; insert(at: number, text: string): void } }> => import(TEXT) as never;

export const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
export const rowId = (i: number) => `row_${String(i).padStart(3, "0")}`;
export const set = (id: string, value: CellValue, column = NAME): TableOp[] => [{ op: "cells.set", rows: [{ rowId: id, cells: { [column]: value } }] }];
export const insert = (id: string, after: string | null, name = id): TableOp[] => [{ op: "rows.insert", rows: [{ rowId: id, cells: { [NAME]: name } }], place: { after, before: null } }];
export const names = (query: TableQuery, from = 0, to = 10, key?: string) => Array.from({ length: to - from }, (_, i) => query.rows.get().at(from + i, key)).map((row) => (row ? String(row.cells[NAME] ?? "") : "-"));
export const ids = (query: TableQuery, from = 0, to = 10, key?: string) => Array.from({ length: to - from }, (_, i) => query.rows.get().at(from + i, key)?.id ?? "-");
export const codeOf = (promise: Promise<unknown>) => promise.then(() => "no error", (error: DocumentError) => error.code ?? String(error));
export async function opened(table: TableSession, input: TableQueryInput = ALL, to = 10): Promise<TableQuery> {
	const query = table.openQuery(input);
	query.setWindow(0, to);
	await pass();
	return query;
}

export interface Setup {
	tables: MemoryTables;
	/** The SQLite database behind the table, for tests that inspect its rows. */
	db: MemoryDatabase;
	/** The rows of the server, in their order. */
	rows(): string[];
	open(client?: Pick<MemoryTables, "client">): Promise<{ session: DocumentSession; table: TableSession }>;
	close(): void;
}
/** A table with `count` rows named n0, n1, …; the odd ones are done. */
export async function setup(count = 20): Promise<Setup> {
	const { textModule } = await loadText();
	const db = openDatabase();
	const tables = await createMemoryTables({ text: textModule, openDatabase: () => db, tables: [{ id: ID, title: "Table", schema: schema() }] });
	const table = tables.table(ID);
	if (count > 0) {
		const rows = Array.from({ length: count }, (_, i) => ({ rowId: rowId(i), cells: { [NAME]: `n${i}`, [COUNT]: i / 100, [STATUS]: i % 2 ? "opt_b" : "opt_a" } }));
		table.edit({ changeId: "chg_seed", ops: [{ op: "rows.insert", rows, place: "start" }] });
	}
	const sessions: DocumentSession[] = [];
	return {
		tables,
		db,
		rows: () => table.reads.query({ limit: 500 }).rows.map((row) => row.id),
		async open(client = tables) {
			const session = client.client.open(ID);
			sessions.push(session);
			await pass();
			return { session, table: session.table! };
		},
		close: () => {
			for (const session of sessions) session.close();
		},
	};
}
