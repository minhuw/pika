/** Cells and pages of a table that are only on this device: the words for their place, and the text itself. */
import { cellToText } from "@pika/docs-table";
import type { CellValue, LinkValue, PastedText, RefusedEdit, TableColumn, TableSchema } from "@pika/documents/table";
import { sanitize } from "../../../../nodes/contract";
import type { Kept } from "../../../OnlyHere";
import { formatNumber } from "../CellView";
import { shorten } from "../edit/value";

/** As `newId` makes them. A typed text can begin like one. */
const OPTION_ID = /^opt_[\w-]{22}$/;
/** Its column can be gone, or of another type by now. "" for a value nobody can read without it, as an option. */
function textOf(column: TableColumn | undefined, value: CellValue): string {
	if (typeof value === "string") return column?.type === "select" ? cellToText(column, value) : OPTION_ID.test(value) ? "" : value;
	if (typeof value === "number") return column?.type === "number" ? cellToText(column, value) : String(value);
	if (Array.isArray(value)) return column?.type === "multi_select" || column?.type === "file" ? cellToText(column, value) : "";
	return value !== null && typeof value === "object" ? (value as LinkValue).url : "";
}
/** What an edit wrote, a line for each row, then the names it gave. */
export function writtenIn({ rows, names = [] }: RefusedEdit, schema: TableSchema | undefined): { text: string; column?: string }[][] {
	const lines = rows.map(({ cells }) =>
		Object.entries(cells).flatMap(([columnId, value]) => {
			const column = schema?.columns.find(({ id }) => id === columnId);
			const text = textOf(column, value);
			return text === "" ? [] : [{ text, ...(column && { column: column.name }) }];
		}),
	);
	const said = new Set(lines.flat().map(({ text }) => text));
	return [...lines, ...names.filter((name) => !said.has(name)).map((text) => [{ text }])].filter((line) => line.length > 0);
}
export const asLines = (written: ReturnType<typeof writtenIn>): string =>
	written.map((line) => line.map(({ text }) => text).join("\t")).join("\n");
const counted = (n: number, one: string): string => `${formatNumber(n)} ${n === 1 ? one : `${one}s`}`;
/** "12 rows, 3 columns, from Setup", and the text of a single cell in place of its size. It never has more than the start of the text. */
export function pastedWords({ text, rows, columns, column, over }: PastedText): string {
	const name = shorten(sanitize(column));
	const isCell = rows === 1 && columns === 1;
	const start = isCell && text !== undefined ? shorten(sanitize(text.slice(0, 200)).replace(/\s+/g, " ").trim()) : "";
	const what = !isCell ? `${counted(rows, "row")}, ${counted(columns, "column")}` : start ? `“${start}”` : "1 cell";
	if (over !== undefined) return `${what} over ${counted(over, "cell")}, from ${name}`;
	return isCell ? `${what} in ${name}` : `${what}, from ${name}`;
}
export const TEXT_TOO_LARGE = "The text was too large to keep on this device.";
export function keptEdit(edit: RefusedEdit, schema: TableSchema | undefined): Kept {
	const { paste, page } = edit;
	if (page) {
		const name = page.title ? `“${shorten(sanitize(page.title))}”` : "a row";
		return { label: `Page of ${name}`, place: `on the page of ${name}`, text: sanitize(page.text) };
	}
	if (paste) {
		const what = pastedWords(paste);
		return {
			label: `Paste: ${what}`,
			place: "",
			text: "",
			paste: { what, text: paste.text },
			...(paste.text === undefined && { problem: TEXT_TOO_LARGE }),
		};
	}
	const written = writtenIn(edit, schema);
	const cells = written.flat();
	const [first] = cells;
	const text = sanitize(asLines(written));
	if (!first) return { label: "An edit without text", place: "", text };
	if (edit.rows.length === 0)
		return { label: "Name of a column, option, or view", place: "as the name of a column, option, or view", text };
	if (cells.length > 1) return { label: `${cells.length} cells`, place: `in ${cells.length} cells`, text };
	const column = first.column && sanitize(first.column);
	return { label: column ? `Cell in ${column}` : "Cell", place: column ? `in ${column}` : "in a cell", text };
}
