/** A table of the production engine in memory for the tests of the table mode, and a second window of the owner beside it. */

import { TableEngine } from "@pika/docs-table/engine";
import { createMemoryTables, type MemoryDatabase, type MemoryTables } from "@pika/docs-table/memory";
import { textModule } from "@pika/docs-text";
import { DocumentError, type DocumentSession, newId } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import type { MemoryClient } from "@pika/documents/memory";
import type { CellValue, RowId, SelectOption, TableColumn, TableOp, TableQuery, TableSession, ViewSettings } from "@pika/documents/table";
import { openDatabase } from "../../../packages/docs-table/tests/host/setup.ts";

const DOCUMENT = "doc_table";
export const VIEW = "viw_tests";
/** Rows with values the tests know: "Task 5" and 50 in the first two columns. */
const KNOWN_ROWS = 200;

const CHOICES = ["Not started", "In progress", "进行中", "Waiting for review", "Done", "已完成", "Blocked"];
const choices = (col: number): SelectOption[] => CHOICES.map((name, n) => ({ id: `opt_${col}_${n}`, name, color: "gray" }));
export const COLUMNS: TableColumn[] = [
	{ id: "col_0", name: "Task", type: "text", options: {} },
	{ id: "col_1", name: "Estimate", type: "number", options: {} },
	{ id: "col_2", name: "Status", type: "select", options: { options: choices(2) } },
	{ id: "col_3", name: "Tags", type: "multi_select", options: { options: choices(3) } },
	{ id: "col_4", name: "Due", type: "date", options: {} },
	{ id: "col_5", name: "Done", type: "checkbox", options: {} },
	{ id: "col_6", name: "Source", type: "link", options: {} },
];
/** The id of the row that was made as the n-th, from 0. */
export const id = (n: number): RowId => `row_${String(n + 1).padStart(7, "0")}`;

export interface TestTable {
	memory: MemoryTables;
	session: DocumentSession;
	table: TableSession;
	/** The line of this window. */
	net: Pick<MemoryClient, "setOnline" | "pause" | "resume">;
	/** The window is closed and opened again on the same device, with a line: `session`, `table`, and `net` are new. */
	reload(): Promise<void>;
	/** An edit in the other window. */
	other(ops: TableOp[]): void;
	/** The value the other window sees, once it has been told. */
	seen(rowId: RowId, columnId: string): CellValue;
	refuseNext(message: string): void;
	/** The server sleeps and forgets what is in memory. An order that is held comes back from the history. */
	forget(): void;
	/** As `forget`, and the history from which a held order could come back is gone too; the next message of a client finds out. */
	loseOrder(): void;
	/** As a server that does not know `expected`, until the next connection. */
	checksExpected(supported: boolean): void;
	/** The value that the server has stored. */
	stored(rowId: RowId, columnId: string): CellValue;
	close(): void;
}

/** `pass` lets the pretended network work, with fake timers. */
export async function openTestTable(
	options: {
		rows?: number;
		columns?: TableColumn[];
		view?: Partial<ViewSettings> /** Keeps what is unsent, for `reload`. */;
		device?: boolean;
	},
	pass: () => Promise<unknown>,
): Promise<TestTable> {
	const { rows = KNOWN_ROWS, columns = COLUMNS, view = {}, device = false } = options;
	let database: MemoryDatabase | undefined;
	const memory = await createMemoryTables({
		text: textModule,
		openDatabase: () => (database = openDatabase()),
		tables: [{ id: DOCUMENT, title: "Tasks", rows, columns, seed: 3 }],
	});
	const beside = memory.addClient().client.open(DOCUMENT);
	await pass();
	const known = Array.from({ length: Math.min(rows, KNOWN_ROWS) }, (_, n) => ({
		rowId: id(n),
		cells: { col_0: `Task ${n}`, col_1: n * 10, col_5: null },
	}));
	beside.table!.edit([
		...(known.length > 0 ? [{ op: "cells.set" as const, rows: known }] : []),
		{
			op: "view.add",
			view: { id: VIEW, name: "Tests", type: "table", columns: columns.map((column) => ({ columnId: column.id })), ...view },
		},
	]);
	const mirror: TableQuery = beside.table!.openQuery({ definition: {} });
	mirror.setWindow(0, 500);
	// Nothing is sent in the background, so a test decides when it goes.
	const local = { ...createMemoryLocalStore(), list: async () => [] };
	const net = device ? memory.addClient({ local }) : memory;
	const session = net.client.open(DOCUMENT);
	await pass();
	const source: TestTable = {
		memory,
		session,
		table: session.table!,
		net,
		async reload() {
			if (!device) throw new Error("This window has no device that outlives it");
			source.session.close();
			await pass();
			const next = memory.addClient({ local });
			const again = next.client.open(DOCUMENT);
			await pass();
			Object.assign(source, { net: next, session: again, table: again.table! });
		},
		other: (ops) => void beside.table!.edit(ops),
		seen: (rowId, columnId) => mirror.rows.get().byId(rowId)?.cells[columnId] ?? null,
		refuseNext: (message) => memory.refuseNextEdit(new DocumentError("invalid_operation", message)),
		forget: () => memory.hibernate(DOCUMENT),
		loseOrder() {
			// The newest change is never trimmed, so there are two after the last one that the client can know.
			for (const text of ["Later", "Later still"])
				memory
					.table(DOCUMENT)
					.edit({ changeId: newId("chg"), ops: [{ op: "cells.set", rows: [{ rowId: id(rows - 1), cells: { col_0: text } }] }] });
			new TableEngine(database!).trimHistory(0);
			memory.hibernate(DOCUMENT);
		},
		checksExpected(supported) {
			const store = source.table.checksExpected as unknown as { put(value: boolean): (() => void)[] };
			for (const listener of store.put(supported)) listener();
		},
		stored: (rowId, columnId) =>
			new TableEngine(database!).row({ row: rowId }).row.cells[columns.find((column) => column.id === columnId)!.name] ?? null,
		close() {
			source.session.close();
			beside.close();
		},
	};
	return source;
}
