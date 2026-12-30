/** Where the columns of a CSV file go, and what has to be asked before they can be read. */
import { parseCell } from "@pika/docs-table";
import { newId } from "@pika/documents";
import {
	type ColumnType,
	type CsvColumnTarget,
	type CsvPreview,
	isKnownColumn,
	type KnownColumn,
	TABLE_LIMITS,
	type TableColumn,
	type TableSchema,
	type TextConventions,
} from "@pika/documents/table";
import { optionsOf } from "../options";

const TYPE_LABELS = {
	text: "Text",
	number: "Number",
	date: "Date",
	checkbox: "Checkbox",
	link: "Link",
	select: "Select",
	multi_select: "Multi-select",
} as const;
export type CsvType = keyof typeof TYPE_LABELS;
const isCsvType = (type: string): type is CsvType => Object.hasOwn(TYPE_LABELS, type);

/** Files and automatic columns cannot be read from text. */
export const canTake = (column: TableColumn): column is KnownColumn => isKnownColumn(column) && isCsvType(column.type);

const takesOptions = (type: string): type is "select" | "multi_select" => type === "select" || type === "multi_select";
/** What a new column can become. */
export const NEW_TYPES = Object.entries(TYPE_LABELS).map(([value, label]) => ({ value: value as CsvType, label }));

/** A select begins with the options found at the start of the file; the import adds the others when it is told to. */
export function newColumn(
	suggested: TableColumn,
	index: number,
	type: CsvType | undefined = isCsvType(suggested.type) ? suggested.type : "text",
): TableColumn {
	const name = suggested.name.trim().slice(0, TABLE_LIMITS.nameChars) || `Column ${index + 1}`;
	const { id } = suggested;
	if (type === suggested.type) return { ...suggested, name };
	if (!takesOptions(type)) return { id, name, type, options: {} };
	return {
		id,
		name,
		type,
		options: { options: takesOptions(suggested.type) ? optionsOf(suggested).map((option) => ({ ...option })) : [] },
	};
}

/** For every attempt: the ids of an import that was undone or cancelled are never taken again. */
export function withNewIds(targets: readonly CsvColumnTarget[]): CsvColumnTarget[] {
	return targets.map((target) => {
		if (target.to !== "new") return target;
		const { column } = target;
		const options = takesOptions(column.type)
			? { options: optionsOf(column).map((option) => ({ ...option, id: newId("opt") })) }
			: column.options;
		return { to: "new", column: { ...column, id: newId("col"), options } as TableColumn };
	});
}

/** The columns whose names of options are in the file, by where they are. */
export function optionColumns(targets: readonly CsvColumnTarget[], schema: TableSchema): { fresh: string[]; existing: string[] } {
	const names = (to: CsvColumnTarget["to"]) =>
		targets.flatMap((target) => {
			const column = target.to === to ? columnOf(target, schema) : undefined;
			return column && takesOptions(column.type) ? [column.name] : [];
		});
	return { fresh: names("new"), existing: names("column") };
}

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** A column of the table with the same name, else a new one of the type found. */
export function defaultTargets({ columns }: CsvPreview, schema: TableSchema): CsvColumnTarget[] {
	const free = schema.columns.filter(canTake);
	return columns.map(({ name, suggested }, index) => {
		const at = free.findIndex((column) => sameName(column.name, name));
		if (at < 0) return { to: "new", column: newColumn(suggested, index) };
		return { to: "column", columnId: free.splice(at, 1)[0]!.id };
	});
}

export function columnOf(target: CsvColumnTarget, schema: TableSchema): TableColumn | undefined {
	if (target.to === "skip") return undefined;
	return target.to === "new" ? target.column : schema.columns.find((column) => column.id === target.columnId);
}

/** Why the columns cannot be imported like this. */
export function targetsProblem(targets: readonly CsvColumnTarget[], schema: TableSchema): string | undefined {
	if (targets.every((target) => target.to === "skip")) return "Every column is skipped.";
	const count = schema.columns.length + targets.filter((target) => target.to === "new").length;
	if (count > TABLE_LIMITS.columns) return `The table would have ${count} columns, and it can have ${TABLE_LIMITS.columns}. Skip some.`;
	const used = targets.flatMap((target) => (target.to === "column" ? [target.columnId] : []));
	if (used.some((id) => !schema.columns.some((column) => column.id === id))) return "A chosen column is no longer in the table.";
	if (new Set(used).size < used.length) return "Two columns of the file go to the same column.";
	return undefined;
}

/** The first of `rows` is the header when there is one. */
export const sampleRows = ({ format, rows }: CsvPreview): string[][] => (format.header ? rows.slice(1) : rows);

export type Answers = Pick<TextConventions, "dateOrder" | "decimal">;
export interface Question {
	about: keyof Answers;
	/** Of the first column that needs the answer; one answer counts for the whole file. */
	column: string;
	/** From the file. */
	example: string;
	readings: { value: string; label: string }[];
}

const readings = {
	dateOrder: { type: "date", values: { dmy: "Day first", mdy: "Month first" } },
	decimal: { type: "number", values: { ".": "Point is the decimal sign", ",": "Comma is the decimal sign" } },
} as const satisfies Record<keyof Answers, { type: ColumnType; values: Record<string, string> }>;

const longDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
/** What a person would say the text means; undefined when it cannot be read so. */
function meaning(text: string, about: keyof Answers, value: string): string | undefined {
	const result = parseCell({ type: readings[about].type, options: {} }, text, { [about]: value });
	if (!result.ok || result.value === null) return undefined;
	if (typeof result.value === "number") return String(result.value);
	const { start } = result.value as { start: string };
	return longDay.format(new Date(`${start.slice(0, 10)}T00:00:00Z`));
}

/** What the person must say before the import, for the columns as they are mapped now. */
export function questionsOf(preview: CsvPreview, targets: readonly CsvColumnTarget[], schema: TableSchema): Question[] {
	const rows = sampleRows(preview);
	return (["dateOrder", "decimal"] as const).flatMap((about) => {
		const { type, values } = readings[about];
		const texts = (index: number) => rows.map((row) => row[index] ?? "").filter((text) => text.trim() !== "");
		const index = preview.columns.findIndex(({ ambiguous }, i) => {
			const column = columnOf(targets[i]!, schema);
			if (column?.type !== type) return false;
			// The type can be another one than the server looked at.
			return (
				ambiguous === about ||
				texts(i).some((text) => {
					const read = parseCell(column, text, preview.format.conventions);
					return !read.ok && read.refusal.reason === "ambiguous";
				})
			);
		});
		if (index < 0) return [];
		const meaningsOf = (text: string) => Object.keys(values).map((value) => meaning(text, about, value));
		const example = texts(index).find((text) => new Set(meaningsOf(text)).size > 1) ?? texts(index)[0] ?? "";
		return [
			{
				about,
				column: columnOf(targets[index]!, schema)!.name,
				example,
				readings: Object.entries(values).map(([value, label]) => ({
					value,
					label: `${label}: ${example ? (meaning(example, about, value) ?? "cannot be read") : "no example"}`,
				})),
			},
		];
	});
}

/** A moment such as 2026-03-04T10:00Z becomes the wall clock here. */
export const localTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function conventionsOf(preview: CsvPreview, answers: Answers): TextConventions {
	return { timeZone: localTimeZone(), ...preview.format.conventions, ...answers };
}
