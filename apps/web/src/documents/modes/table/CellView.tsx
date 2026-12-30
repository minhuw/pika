/** How the value of a cell looks while it is not edited. */
import { type ColumnLike, columnType, fits, shownValue } from "@pika/docs-table";
import type { CellValue, FileValue, LinkValue, SelectColor, SelectOption, Summaries, SummaryKind, TableColumn } from "@pika/documents/table";
import { Check, Paperclip } from "lucide-react";
import { cn } from "../../../components/ui";
import { sanitize } from "../../../nodes/contract";
import { INLINE_ICON } from "./icons";
import { chosenOptions, hasOptions } from "./options";

/** Colours of the document's own options, calm in both themes. Unknown ones are gray. */
const TONES: Record<string, string> = {
	gray: "bg-hover text-muted",
	brown: "bg-k-compaction/12 text-k-compaction",
	red: "bg-red-soft text-red",
	orange: "bg-cli-rust-bg text-cli-rust",
	yellow: "bg-cli-amber-bg text-cli-amber",
	green: "bg-cli-sage-bg text-cli-sage",
	teal: "bg-cli-teal-bg text-cli-teal",
	blue: "bg-cli-blue-bg text-cli-blue",
	purple: "bg-cli-violet-bg text-cli-violet",
	pink: "bg-k-llm/12 text-k-llm",
};
export const toneOf = (color: SelectColor): string => TONES[color] ?? TONES.gray!;

export function OptionTag({ option }: { option: Pick<SelectOption, "name" | "color"> }) {
	return (
		<span className={cn("max-w-full shrink-0 truncate rounded-xs px-1 text-meta", toneOf(option.color))}>
			{option.name}
		</span>
	);
}

/** The whole of a very long text would cost layout for what is cut off anyway. */
const SHOWN_CHARACTERS = 300;
/** Moments are shown in the zone of the device. Dates have none and are never shifted. */
const HERE = { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
export { fits };
export const shownText = (column: ColumnLike, value: CellValue): string => shownValue(column, value, HERE);

const numbers = new Intl.NumberFormat("en-US", { maximumFractionDigits: 10 });
export const formatNumber = (value: number): string => numbers.format(value);

/** Without signs that turn the direction of the text: they can make "x.html" read as "x.jpg". */
export const shownName = (name: string): string => sanitize(name).replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\s+/g, " ");

export function CellView({ column, value }: { column: TableColumn; value: CellValue | undefined }) {
	if (column.type === "checkbox") {
		return (
			<span
				className={cn(
					"flex size-4 items-center justify-center rounded-xs border",
					value === true ? "border-accent bg-accent text-on-accent" : "border-line-strong bg-raised",
				)}
				data-cell-check=""
			>
				{value === true && <Check {...INLINE_ICON} />}
			</span>
		);
	}
	if (value === undefined || value === null) return null;
	if (!fits(column, value)) return <span className="truncate">{shownText(column, value).slice(0, SHOWN_CHARACTERS).replaceAll("\n", " ")}</span>;
	if (hasOptions(column)) {
		return (
			<span className="flex min-w-0 gap-1 overflow-hidden">
				{chosenOptions(column, value).map((option) => (
					<OptionTag key={option.id} option={option} />
				))}
			</span>
		);
	}
	if (column.type === "file") {
		return (
			<span className="flex min-w-0 gap-2 overflow-hidden">
				{(value as unknown as FileValue[]).map((file, i) => (
					<span key={`${i} ${file.id}`} className="flex max-w-full min-w-0 items-center gap-1" title={shownName(file.name)}>
						<Paperclip {...INLINE_ICON} className="shrink-0 text-subtle" />
						<span className="truncate">{shownName(file.name)}</span>
					</span>
				))}
			</span>
		);
	}
	const text = shownText(column, value);
	if (column.type === "link") {
		return (
			<a
				href={(value as LinkValue).url}
				target="_blank"
				rel="noopener noreferrer"
				tabIndex={-1}
				className="truncate underline decoration-subtle underline-offset-3"
				// A click selects the cell, as everywhere in the grid; with Cmd or Ctrl it follows the link.
				onClick={(event) => !event.metaKey && !event.ctrlKey && event.preventDefault()}
			>
				{text.replace(/^https?:\/\//, "").slice(0, SHOWN_CHARACTERS)}
			</a>
		);
	}
	const tabular = columnType(column.type).sortKeyKind === "number" || column.type === "date";
	return (
		<span
			className={cn(
				"truncate",
				column.type === "number" && "ml-auto",
				tabular && "tnum",
				!columnType(column.type).editable && "text-muted",
			)}
		>
			{text.slice(0, SHOWN_CHARACTERS).replaceAll("\n", " ")}
		</span>
	);
}

export const SUMMARY_NAMES: Record<SummaryKind, string> = {
	count: "Count",
	filled: "Filled",
	empty: "Empty",
	sum: "Sum",
	average: "Average",
	min: "Min",
	max: "Max",
};
const COUNTED: readonly string[] = ["count", "filled", "empty"];
export const summaryText = (column: TableColumn, kind: SummaryKind, value: CellValue): string =>
	value === null ? "–" : COUNTED.includes(kind) ? formatNumber(value as number) : shownText(column, value);

/** What a column adds up to; several next to each other. */
export function SummaryView({ column, summary }: { column: TableColumn; summary: Summaries[string] | undefined }) {
	const shown = Object.entries(summary ?? {}) as [SummaryKind, CellValue][];
	const text = shown.map(([kind, value]) => `${SUMMARY_NAMES[kind]} ${summaryText(column, kind, value)}`).join(", ");
	return (
		<span
			className="flex min-w-0 flex-1 items-center justify-end gap-2 overflow-hidden text-meta"
			title={text || undefined}
		>
			{shown.map(([kind, value]) => (
				<span key={kind} className="flex min-w-0 gap-1">
					<span className="shrink-0 text-subtle">{SUMMARY_NAMES[kind]}</span>
					<span className="truncate text-muted tnum">{summaryText(column, kind, value)}</span>
				</span>
			))}
		</span>
	);
}

/** The value a group stands for. */
export function GroupName({ column, value }: { column: TableColumn; value: CellValue }) {
	if (column.type === "checkbox") return <span>{value === true ? "Checked" : "Not checked"}</span>;
	if (value === null) return <span className="text-muted">No {column.name}</span>;
	const [option] = chosenOptions(column, value);
	return hasOptions(column) && option ? <OptionTag option={option} /> : <span className="truncate">{shownText(column, value)}</span>;
}
