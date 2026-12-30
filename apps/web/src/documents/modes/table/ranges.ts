/** The range of a comment: which ids it stores, and where they stand together later. Nothing is ever guessed: all of it is found, or a reason. */
import type { DocumentSession } from "@pika/documents";
import { type ColumnId, isStaleRevision, type RowId, rowAnchor, type TablePlace, type TableRangeIds } from "@pika/documents/table";

/** An anchor holds fewer. More are not even collected, so that a selection of 100,000 rows costs nothing. */
export const MOST_RANGE_IDS = 500;

/** `overtaken`: the owner went elsewhere meanwhile. `none`: this view has nothing to select for such a range. */
export type RangeOutcome =
	| "selected"
	| "overtaken"
	| "none"
	| "unknown"
	| "some-rows"
	| "rows-hidden"
	| "columns-hidden"
	| "rows-apart"
	| "columns-apart";
export const REASONS: Partial<Record<RangeOutcome, string>> = {
	unknown: "The rest of it could not be found.",
	"some-rows": "This view does not show all rows.",
	"rows-hidden": "This view hides some of its rows.",
	"columns-hidden": "This view hides some of its columns.",
	"rows-apart": "Its rows are not next to each other in this view.",
	"columns-apart": "Its columns are not next to each other in this view.",
};

/** The first and the last of these places when they stand together, in whatever order. */
export function blockOfPlaces(places: readonly number[]): { from: number; to: number } | undefined {
	const [from, to] = [Math.min(...places), Math.max(...places)];
	return to - from + 1 === new Set(places).size ? { from, to } : undefined;
}

/** What a grid knows of its rows, counted in the whole query. */
export interface RowPlaces {
	readonly revision: string | undefined;
	readonly rows: number;
	loaded(rowId: RowId): number | undefined;
	/** Asks the server; null when the view does not have it. */
	find(rowId: RowId): Promise<number | null>;
	read(from: number, to: number): Promise<readonly { rowId: RowId }[]>;
	/** False in a folded group. */
	isShown(index: number): boolean;
}
const TRIES = 3;
/** All rows as one block of one revision. Asks for the place of two rows and the ids around one of them at most, however many there are. */
export async function findBlock(
	places: RowPlaces,
	rowIds: readonly RowId[],
): Promise<{ from: number; ids: readonly RowId[] } | RangeOutcome> {
	for (let n = 0; n < TRIES; n++) {
		const { revision } = places;
		try {
			const found = await blockNow(places, rowIds);
			if (places.revision === revision) return found;
		} catch (error) {
			if (!isStaleRevision(error)) return "unknown";
		}
	}
	return "unknown";
}
async function blockNow(places: RowPlaces, rowIds: readonly RowId[]): Promise<{ from: number; ids: readonly RowId[] } | RangeOutcome> {
	const at = new Map<RowId, number>();
	for (const rowId of rowIds) {
		const index = places.loaded(rowId);
		if (index !== undefined) at.set(rowId, index);
	}
	const isMissing = (rowId: RowId) => !at.has(rowId);
	if (rowIds.some(isMissing)) {
		const one = [...at.values()][0] ?? (await places.find(rowIds[0]!));
		if (one === null) return "rows-hidden";
		const from = Math.max(0, one - rowIds.length + 1);
		const wanted = new Set(rowIds);
		for (const [i, { rowId }] of (await places.read(from, Math.min(places.rows, one + rowIds.length))).entries())
			if (wanted.has(rowId)) at.set(rowId, from + i);
	}
	const missing = rowIds.find(isMissing);
	if (missing !== undefined) {
		const index = await places.find(missing);
		return index === null || !places.isShown(index) ? "rows-hidden" : "rows-apart";
	}
	if (![...at.values()].every((index) => places.isShown(index))) return "rows-hidden";
	const block = blockOfPlaces([...at.values()]);
	return block ? { from: block.from, ids: [...at].sort(([, a], [, b]) => a - b).map(([rowId]) => rowId) } : "rows-apart";
}

/** What of a range is deleted. Rows of which nobody can say it now, as without a connection, do not count. */
export interface Gone {
	rowIds: ReadonlySet<RowId>;
	columnIds: ReadonlySet<ColumnId>;
}
/** `wake` gets a function that ends the waiting when `superseded` has changed. */
export async function goneOf(
	session: DocumentSession,
	{ rowIds = [], columnIds = [] }: TableRangeIds,
	superseded: () => boolean,
	wake: (check: () => void) => void,
): Promise<Gone> {
	const { anchors, connection, table } = session;
	const present = new Set(table!.schema.get()?.columns.map(({ id }) => id));
	const answers = () => rowIds.map((rowId) => anchors?.resolve(rowAnchor(rowId, { quote: "", label: "" })));
	await new Promise<void>((resolve) => {
		const stops: (() => void)[] = [];
		const check = () => {
			const { state } = connection.get();
			const waits = (state === "live" || state === "connecting") && !superseded() && answers().includes(undefined);
			if (waits) return;
			for (const stop of stops) stop();
			resolve();
		};
		wake(check);
		if (anchors) stops.push(anchors.subscribe(check));
		stops.push(connection.subscribe(check));
		check();
	});
	const now = answers();
	return {
		rowIds: new Set(rowIds.filter((_, i) => now[i]?.state === "detached")),
		columnIds: new Set(columnIds.filter((id) => !present.has(id))),
	};
}
/** "2 of its 3 rows are deleted." Empty when nothing is. */
export function goneText({ rowIds = [], columnIds = [] }: TableRangeIds, gone: Gone): string {
	const part = (count: number, all: number, what: string) =>
		count === 0 ? [] : [`${count} of its ${all} ${what} ${count === 1 ? "is" : "are"} deleted.`];
	return [...part(gone.rowIds.size, rowIds.length, "rows"), ...part(gone.columnIds.size, columnIds.length, "columns")].join(" ");
}
/** The place itself, or the first of the range that is left; undefined when nothing is. */
export function firstLeft(place: TablePlace, { rowIds = [], columnIds = [] }: TableRangeIds, gone: Gone): TablePlace | undefined {
	const rowId =
		place.kind === "column" ? undefined : gone.rowIds.has(place.rowId) ? rowIds.find((id) => !gone.rowIds.has(id)) : place.rowId;
	const columnId =
		place.kind === "row"
			? undefined
			: gone.columnIds.has(place.columnId)
				? columnIds.find((id) => !gone.columnIds.has(id))
				: place.columnId;
	if (place.kind === "row") return rowId === undefined ? undefined : { kind: "row", rowId };
	if (columnId === undefined) return undefined;
	if (place.kind === "column") return { kind: "column", columnId };
	return rowId === undefined ? undefined : { kind: "cell", rowId, columnId };
}
