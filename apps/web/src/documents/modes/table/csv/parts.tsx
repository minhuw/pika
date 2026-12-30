/** What the two CSV dialogs share. */
import type { InvalidCsvCell } from "@pika/documents/table";
import type { ReactNode } from "react";
import { Checkbox } from "../../../../components/ui/checkbox";
import { DialogContent, DialogTitle } from "../../../../components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../../../components/ui/select";
import { cn } from "../../../../components/ui/utils";
import { sanitize } from "../../../../nodes/contract";
import type { CsvProblem } from "./errors";

/** The two sizes of an icon. */
export const ICON = { size: 16, strokeWidth: 1.5, absoluteStrokeWidth: true, "aria-hidden": true } as const;

export function Sheet({ title, className, children }: { title: string; className?: string; children: ReactNode }) {
	return (
		<DialogContent className={cn("flex max-h-[calc(100dvh-48px)] flex-col gap-4 rounded-md p-6 text-ui", className)}>
			<DialogTitle className="text-[15px] leading-6 tracking-normal">{title}</DialogTitle>
			{children}
		</DialogContent>
	);
}

export interface ChoiceOption {
	value: string;
	label: string;
	disabled?: boolean;
}
export function Choice({
	label,
	value,
	options,
	onChange,
	className,
	name,
}: {
	label: string;
	/** Undefined: nothing is chosen yet. */
	value: string | undefined;
	options: readonly ChoiceOption[];
	onChange: (value: string) => void;
	className?: string;
	name: string;
}) {
	const shown = options.find((option) => option.value === value)?.label;
	return (
		<Select value={value ?? null} onValueChange={(next: string | null) => next !== null && onChange(next)}>
			<SelectTrigger aria-label={label} className={cn("rounded-sm", className)} data-csv-choice={name}>
				<SelectValue className={cn(shown === undefined && "text-muted")}>{() => shown ?? "Choose…"}</SelectValue>
			</SelectTrigger>
			<SelectContent className="rounded-md">
				{options.map((option) => (
					<SelectItem
						key={option.value}
						value={option.value}
						disabled={option.disabled ?? false}
						className="h-7"
						data-csv-option={option.value}
					>
						{option.label}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex min-w-0 flex-col gap-1">
			<span className="text-[12px] leading-5 text-muted">{label}</span>
			{children}
		</div>
	);
}

export function Check({
	label,
	hint,
	checked,
	onChange,
	name,
	disabled,
}: {
	label: string;
	hint?: ReactNode;
	checked: boolean;
	onChange: (checked: boolean) => void;
	name: string;
	disabled?: boolean;
}) {
	return (
		// biome-ignore lint/a11y/noLabelWithoutControl: the checkbox inside is the control.
		<label className="flex items-start gap-2">
			<Checkbox
				checked={checked}
				onCheckedChange={onChange}
				disabled={disabled ?? false}
				className="mt-[3px] rounded-xs"
				data-csv-check={name}
			/>
			<span className="min-w-0">
				<span className="block">{label}</span>
				{hint && <span className="block text-meta text-muted">{hint}</span>}
			</span>
		</label>
	);
}

/** Without a `share` nobody knows how much is left. */
export function Progress({ label, share }: { label: string; share?: number }) {
	const percent = share === undefined ? undefined : Math.round(Math.min(1, share) * 100);
	return (
		<div className="flex flex-col gap-2" data-csv-progress="">
			<p role="status" className="tnum">
				{label}
			</p>
			<div
				role="progressbar"
				aria-label={label}
				{...(percent !== undefined && { "aria-valuenow": percent, "aria-valuemin": 0, "aria-valuemax": 100 })}
				className="h-1 overflow-hidden rounded-full bg-hover"
			>
				<div
					className={cn("h-full rounded-full bg-blue-glyph", percent === undefined && "w-1/3 animate-pulse motion-reduce:animate-none")}
					{...(percent !== undefined && { style: { width: `${percent}%` } })}
				/>
			</div>
		</div>
	);
}

export function Problem({ message, cells, count = cells.length }: CsvProblem) {
	return (
		<div role="alert" className="flex flex-col gap-2" data-csv-problem="">
			<p className="break-words text-red">
				{sanitize(message)}
				{cells.length > 0 && count > cells.length && ` These are the first ${cells.length}.`}
			</p>
			{cells.length > 0 && <InvalidCells cells={cells} />}
		</div>
	);
}

export function InvalidCells({ cells }: { cells: readonly InvalidCsvCell[] }) {
	const head = "sticky top-0 border-b border-line bg-float px-2 py-1 text-left font-medium text-muted";
	const cell = "border-b border-line px-2 py-1 align-top break-words";
	return (
		// biome-ignore lint/a11y/noNoninteractiveTabindex: a list that scrolls must be reachable with the keyboard.
		<section
			aria-label="Cells that could not be read"
			tabIndex={0}
			className="max-h-[240px] overflow-y-auto rounded-sm border border-line"
			data-csv-invalid=""
		>
			<table className="w-full table-fixed border-separate border-spacing-0 text-[12px] leading-5">
				<thead>
					<tr>
						<th scope="col" className={cn(head, "w-16")}>
							Line
						</th>
						<th scope="col" className={cn(head, "w-1/5")}>
							Column
						</th>
						<th scope="col" className={cn(head, "w-1/4")}>
							Text
						</th>
						<th scope="col" className={head}>
							Reason
						</th>
					</tr>
				</thead>
				<tbody>
					{cells.map(({ line, column, text, refusal }) => (
						<tr key={`${line}:${column}`}>
							<td className={cn(cell, "tnum")}>{line}</td>
							<td className={cell}>{sanitize(column)}</td>
							<td className={cell}>
								<span className="line-clamp-2">{sanitize(text)}</span>
							</td>
							<td className={cell}>{sanitize(refusal.message)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</section>
	);
}
