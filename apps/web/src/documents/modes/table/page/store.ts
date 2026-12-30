/** Which row's page is open beside the grid or the board, one per open document. Anything that has the session can open one. */
import { createStore as createSessionStore, type DocumentSession } from "@pika/documents";
import { type ColumnId, isStaleRevision, type OpenRow, type RowId, type TableQuery, type TableSession } from "@pika/documents/table";
import { createStore, type StoreApi } from "zustand";
import type { Row } from "../describe";

export interface RowPageState {
	rowId: RowId | null;
	/** The field that was used or revealed last; null: the row as a whole. */
	field: ColumnId | null;
	/** What the page shows, once it is loaded. */
	content: Row | undefined;
	/** Over the whole canvas instead of at its side. */
	full: boolean;
	/** Counts up to open the same row anew, which also sends refused text once more. */
	attempt: number;
}
const stores = new WeakMap<DocumentSession, StoreApi<RowPageState>>();

export function rowPageOf(session: DocumentSession): StoreApi<RowPageState> {
	let store = stores.get(session);
	if (!store)
		stores.set(
			session,
			(store = createStore<RowPageState>(() => ({ rowId: null, field: null, content: undefined, full: false, attempt: 0 }))),
		);
	return store;
}
export function openRowPage(session: DocumentSession, rowId: RowId, { again = false }: { again?: boolean } = {}): void {
	const store = rowPageOf(session);
	const { attempt, rowId: before } = store.getState();
	store.setState({ rowId, ...(rowId !== before && { field: null, content: undefined }), ...(again && { attempt: attempt + 1 }) });
}
export function closeRowPage(session: DocumentSession): void {
	rowPageOf(session).setState({ rowId: null, field: null, content: undefined, full: false });
}

/**
 * For `reveal` of a place that no view shows: opens the page at the field and says whether the row exists. Rejects without a connection,
 * because then nobody can say. `superseded`: another place was asked for meanwhile, so nothing opens.
 */
export async function revealRowPage(
	session: DocumentSession,
	rowId: RowId,
	field: ColumnId | null = null,
	superseded: () => boolean = () => false,
): Promise<boolean> {
	const { table, connection } = session;
	if (!table) throw new Error("This document is not a table.");
	const open = openRowOf(session, rowId);
	const stops: (() => void)[] = [];
	try {
		const exists = await new Promise<boolean>((resolve, reject) => {
			const check = () => {
				const row = open.row.get();
				if (row !== undefined) resolve(row !== null);
				else if (connection.get().state !== "live" && connection.get().state !== "connecting")
					reject(new Error("The row cannot be found without a connection."));
			};
			stops.push(open.row.subscribe(check), connection.subscribe(check));
			check();
		});
		if (exists && !superseded()) {
			openRowPage(session, rowId);
			rowPageOf(session).setState({ field });
		}
		return exists;
	} finally {
		for (const stop of stops) stop();
		open.close();
	}
}

/** One row with the cells of all columns. An old version answers only queries, so there it is a query over all its rows. */
export function openRowOf(session: DocumentSession, rowId: RowId): OpenRow {
	const { table } = session;
	if (!table) throw new Error("This document is not a table.");
	if (!session.readOnly) return table.openRow(rowId);
	const query = table.openQuery({ definition: {} });
	const row = createSessionStore<ReturnType<OpenRow["row"]["get"]>>(undefined);
	const look = () => {
		const found = query.rows.get().byId(rowId);
		if (found) row.set(found);
	};
	const stops = [query.rows.subscribe(look)];
	const ask = async () => {
		try {
			const found = await query.indexOf(rowId);
			if (found) query.setWindow(found.index, found.index + 1);
			else row.set(null);
		} catch (error) {
			// Without a connection; it is asked again when there is one.
			if (session.connection.get().state !== "rejected") console.warn("pika: a row of an old version was not found yet", error);
		}
	};
	stops.push(session.connection.subscribe(() => session.connection.get().state === "live" && row.get() === undefined && void ask()));
	void ask();
	return {
		row,
		close() {
			for (const stop of stops) stop();
			query.close();
		},
	};
}

/** The next or previous row in the order of a query, across its groups; folded ones are passed over. "none" at the end, "hidden" when the query does not have the row. */
export async function rowBeside(
	table: TableSession,
	query: TableQuery,
	rowId: RowId,
	step: 1 | -1,
): Promise<{ rowId: RowId } | "none" | "hidden"> {
	for (let attempt = 0; ; attempt += 1) {
		const at = await query.indexOf(rowId);
		if (!at) return "hidden";
		const { groups, total, revision } = query.state.get();
		const group = at.groupKey === undefined ? undefined : groups?.find(({ key }) => key === at.groupKey);
		let place = { index: at.index + step, ...(at.groupKey !== undefined && { groupKey: at.groupKey }) };
		if (place.index < 0 || place.index >= (group?.count ?? total)) {
			if (!group || !groups) return "none";
			const rest = step === 1 ? groups.slice(groups.indexOf(group) + 1) : groups.slice(0, groups.indexOf(group)).reverse();
			const next = rest.find(({ count, collapsed }) => count > 0 && !collapsed);
			if (!next) return "none";
			place = { index: step === 1 ? 0 : next.count - 1, groupKey: next.key };
		}
		const loaded = query.rows.get().at(place.index, place.groupKey);
		if (loaded) return { rowId: loaded.id };
		const columnId = table.schema.get()!.primaryColumnId;
		try {
			const { index: from, ...scope } = place;
			const [row] = await table.readRange({ queryId: query.id, revision, from, to: from + 1, ...scope, columnIds: [columnId] });
			return row ? { rowId: row.rowId } : "none";
		} catch (error) {
			if (!isStaleRevision(error) || attempt > 2) throw error;
		}
	}
}
