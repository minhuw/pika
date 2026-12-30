/** What the sidebar and the canvas of one open table share: the view that is shown, and what is looked for in it. */
import type { DocumentSession } from "@pika/documents";
import {
	type ColumnId,
	type FilterNode,
	isStaleRevision,
	type TableOp,
	type TableQueryInput,
	type TableSchema,
	type TableView,
	type ViewId,
} from "@pika/documents/table";
import { createStore, type StoreApi, useStore as useZustand } from "zustand";
import { errorText, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import type { BoardController } from "./board";
import type { GridController } from "./controller";

/** What is looked for in a view, for its query beside the settings of the view. */
export type ViewInput = Pick<TableQueryInput, "reviewRows" | "search" | "quickFilter" | "timeZone">;

/** A panel above the table that is asked for from elsewhere, with the focus on the control of one column. */
export interface PanelRequest {
	panel: "columns";
	columnId: ColumnId;
	/** Where the focus goes when the panel closes. Null: to the button above the table. */
	returnTo: () => HTMLElement | null;
}

export interface TableState {
	/** The one that was chosen; it can be gone by now, see `presentView`. */
	viewId: ViewId | undefined;
	/** Neither is stored in the view. */
	search: string;
	quickFilter: FilterNode | undefined;
	/** At most one of the two is open. */
	grid: GridController | undefined;
	board: BoardController | undefined;
	/** The shell has a selection of the grid, so its actions are offered below the rows and in the menu of a cell. */
	chosen: boolean;
	/** The canvas is mounted: later the session is closed, and its open edits end without an answer. */
	mounted: boolean;
	/** Goes to the header of a column and gives the grid the focus. There while the canvas is. */
	goToColumn?: ((columnId: ColumnId) => void) | undefined;
	/** Taken and cleared by the controls above the table. */
	asked?: PanelRequest | undefined;
}

const stores = new WeakMap<DocumentSession, StoreApi<TableState>>();
export function tableStore(session: DocumentSession): StoreApi<TableState> {
	let store = stores.get(session);
	if (!store) {
		store = createStore<TableState>(() => ({
			viewId: undefined,
			search: "",
			quickFilter: undefined,
			grid: undefined,
			board: undefined,
			chosen: false,
			mounted: false,
		}));
		stores.set(session, store);
	}
	return store;
}
export const useTable = <T>(session: DocumentSession, select: (state: TableState) => T): T => useZustand(tableStore(session), select);

export const presentView = ({ views }: TableSchema, viewId: ViewId | undefined): TableView =>
	views.find((view) => view.id === viewId) ?? views[0]!;

const NO_SCHEMA = { get: () => undefined, subscribe: () => () => {} };
/** Undefined until the server said what the table looks like. */
export function useSchema(session: DocumentSession): { schema: TableSchema; view: TableView } | undefined {
	const schema = useStore<TableSchema | undefined>(session.table?.schema ?? NO_SCHEMA);
	const viewId = useTable(session, (state) => state.viewId);
	return schema && { schema, view: presentView(schema, viewId) };
}

/** The name the owner typed; a new column or view gets its first one by itself. */
function typedName(ops: readonly TableOp[]): string | undefined {
	for (const op of ops) {
		if (op.op === "option.add") return op.options[0]?.name;
		if ((op.op === "column.update" || op.op === "option.update" || op.op === "view.update") && op.name !== undefined) return op.name;
	}
	return undefined;
}
/** One change of columns or views, and one step of undo. False when it was refused, which is said. One that still waits on this device was not. */
export async function change({ session, shell }: ModeProps, ops: TableOp[]): Promise<boolean> {
	if (ops.length === 0) return true;
	const store = tableStore(session);
	const refused = (reason: string) => {
		const name = typedName(ops);
		shell.notify(name === undefined ? reason : `The name “${name}” was not saved: ${reason}`, "error");
	};
	try {
		const answer = await session.table!.edit(ops).result;
		// What waits on this device is told by the table.
		if (!answer.ok && answer.waits) return true;
		if (!answer.ok) refused(isStaleRevision(answer.error) ? "The table changed in the meantime. Try again." : answer.error.message);
		return answer.ok;
	} catch (error) {
		// Closed before the answer: the edit is kept on the device and sent again.
		if (store.getState().mounted) refused(errorText(error));
		return false;
	}
}
