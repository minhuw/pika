/** The menu of a column and what it opens. Every item is one edit, or a dialog that says first what the edit does. */
import type {
	ColumnChangePreview,
	ColumnId,
	ColumnTarget,
	NumberOptions,
	SelectOption,
	TableColumn,
	TableSchema,
	TableView,
} from "@pika/documents/table";
import { SELECT_COLORS, TABLE_LIMITS } from "@pika/documents/table";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../../components/ui/button";
import { Dialog, DialogFooter } from "../../../components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
} from "../../../components/ui/dropdown-menu";
import { errorText, useComposition } from "../../hooks";
import type { ModeProps } from "../../mode";
import { formatNumber, OptionTag } from "./CellView";
import { isEditable, viewColumns, withViewColumn } from "./columns";
import { CommitInput } from "./controls";
import { Check, Choice, Field, Sheet } from "./csv/parts";
import { canGroup, canSort } from "./filters";
import { ICON } from "./icons";
import { hasOptions, newOption, optionsOf } from "./options";
import { change } from "./state";
import { addColumn, afterOf, freeName, newColumn, TARGET_TYPES, targetOf, TYPE_NAMES, typeName } from "./views";

export type ColumnDialog = { kind: "rename" | "settings" | "options" | "delete" } | { kind: "convert"; target: ColumnTarget };
type Anchor = Element | { getBoundingClientRect(): DOMRect };
interface Shown extends ModeProps {
	schema: TableSchema;
	view: TableView;
	column: TableColumn;
}
const ITEM = "h-7 rounded-sm";

export function ColumnMenu({
	anchor,
	onClose,
	onDialog,
	...shown
}: Shown & { anchor: Anchor; onClose: () => void; onDialog: (dialog: ColumnDialog) => void }) {
	const { schema, view, column } = shown;
	const primary = column.id === schema.primaryColumnId;
	const visible = viewColumns(schema, view).filter((item) => !item.hidden).length;
	const editable = isEditable(column);
	const full = schema.columns.length >= TABLE_LIMITS.columns;
	const set = (
		settings: Parameters<typeof change>[1][0] extends infer O ? (O extends { op: "view.update"; settings?: infer S } ? S : never) : never,
	) => void change(shown, [{ op: "view.update", viewId: view.id, settings }]);
	const insert = (side: "left" | "right") =>
		void change(shown, addColumn(schema, view, newColumn("text", freeName("Text", schema.columns)), { columnId: column.id, side }));
	const sort = (direction: "asc" | "desc") => set({ sorts: [{ columnId: column.id, direction }] });
	return (
		<DropdownMenu open onOpenChange={(open) => !open && onClose()}>
			<DropdownMenuContent anchor={anchor} className="rounded-md" finalFocus={false}>
				<DropdownMenuItem className={ITEM} onClick={() => onDialog({ kind: "rename" })}>
					Rename…
				</DropdownMenuItem>
				{editable && (
					<DropdownMenuSub>
						<DropdownMenuSubTrigger className={ITEM}>Change type</DropdownMenuSubTrigger>
						<DropdownMenuSubContent className="rounded-md">
							{TARGET_TYPES.filter((type) => type !== column.type).map((type) => (
								<DropdownMenuItem key={type} className={ITEM} onClick={() => onDialog({ kind: "convert", target: targetOf(type, column) })}>
									{TYPE_NAMES[type]}
								</DropdownMenuItem>
							))}
						</DropdownMenuSubContent>
					</DropdownMenuSub>
				)}
				{(column.type === "number" || column.type === "date") && (
					<DropdownMenuItem className={ITEM} onClick={() => onDialog({ kind: "settings" })}>
						{column.type === "number" ? "Number format…" : "Date settings…"}
					</DropdownMenuItem>
				)}
				{hasOptions(column) && (
					<DropdownMenuItem className={ITEM} onClick={() => onDialog({ kind: "options" })}>
						Edit options…
					</DropdownMenuItem>
				)}
				<DropdownMenuSeparator />
				<DropdownMenuItem className={ITEM} disabled={full} onClick={() => insert("left")}>
					Insert left
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} disabled={full} onClick={() => insert("right")}>
					Insert right
				</DropdownMenuItem>
				<DropdownMenuItem
					className={ITEM}
					disabled={visible === 1}
					onClick={() => set({ columns: withViewColumn(schema, view, column.id, { hidden: true }) })}
				>
					Hide
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem className={ITEM} disabled={!canSort(column)} onClick={() => sort("asc")}>
					Sort ascending
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} disabled={!canSort(column)} onClick={() => sort("desc")}>
					Sort descending
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} disabled={!canGroup(column)} onClick={() => set({ group: { columnId: column.id } })}>
					Group by it
				</DropdownMenuItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem
					className={ITEM}
					disabled={primary}
					onClick={() => void change(shown, [{ op: "column.set_primary", columnId: column.id }])}
				>
					{primary ? "Names the rows" : "Use as the name of rows"}
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} variant="destructive" disabled={primary} onClick={() => onDialog({ kind: "delete" })}>
					Delete…
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function ColumnDialogs({ dialog, onClose, ...shown }: Shown & { dialog: ColumnDialog; onClose: () => void }) {
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			{dialog.kind === "rename" && <Rename {...shown} onClose={onClose} />}
			{dialog.kind === "settings" &&
				(shown.column.type === "number" ? <NumberSettings {...shown} onClose={onClose} /> : <DateSettings {...shown} onClose={onClose} />)}
			{dialog.kind === "options" && <Options {...shown} onClose={onClose} />}
			{dialog.kind === "convert" && <Convert {...shown} target={dialog.target} onClose={onClose} />}
			{dialog.kind === "delete" && <Delete {...shown} onClose={onClose} />}
		</Dialog>
	);
}
type InDialog = Shown & { onClose: () => void };

function Rename({ column, onClose, ...rest }: InDialog) {
	const [name, setName] = useState(column.name);
	/** Somebody else may rename it while this is open. */
	const [began] = useState(column.name);
	const composition = useComposition();
	return (
		<Sheet title="Rename the column" className="max-w-[360px]">
			<form
				className="flex flex-col gap-4"
				onSubmit={(event) => {
					event.preventDefault();
					if (!name.trim()) return;
					if (name.trim() !== began) void change(rest, [{ op: "column.update", columnId: column.id, name: name.trim() }]);
					onClose();
				}}
			>
				<input
					autoFocus
					aria-label="Name"
					maxLength={TABLE_LIMITS.nameChars}
					{...composition}
					value={name}
					onChange={(event) => setName(event.target.value)}
					className="h-7 rounded-sm border border-line-strong bg-raised px-2 text-ui text-ink outline-none focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)]"
				/>
				<DialogFooter className="mt-0">
					<Button type="button" variant="outline" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit" disabled={!name.trim()}>
						Rename
					</Button>
				</DialogFooter>
			</form>
		</Sheet>
	);
}

function NumberSettings({ column, onClose, ...rest }: InDialog) {
	const { format = "plain", decimals, unit = "", unitPosition = "after" } = column.options as NumberOptions;
	const set = (options: { [K in keyof NumberOptions]?: NumberOptions[K] | null }) =>
		void change(rest, [{ op: "column.update", columnId: column.id, options }]);
	return (
		<Sheet title={`Number format of ${column.name}`} className="max-w-[400px]">
			<Field label="Format">
				<Choice
					label="Format"
					name="format"
					value={format}
					options={[
						{ value: "plain", label: "1234.5" },
						{ value: "thousands", label: "1,234.5" },
						{ value: "percent", label: "Percent" },
					]}
					onChange={(next) => set({ format: next as "plain" | "thousands" | "percent" })}
				/>
			</Field>
			<Field label="Digits after the point">
				<Choice
					label="Digits after the point"
					name="decimals"
					value={decimals === undefined ? "" : String(decimals)}
					options={[{ value: "", label: "All" }, ...Array.from({ length: 11 }, (_, n) => ({ value: String(n), label: String(n) }))]}
					onChange={(next) => set({ decimals: next === "" ? null : Number(next) })}
				/>
			</Field>
			<Field label="Unit">
				<CommitInput
					aria-label="Unit"
					maxLength={TABLE_LIMITS.nameChars}
					value={unit}
					onCommit={(text) => set({ unit: text.trim() || null })}
				/>
			</Field>
			<Field label="Place of the unit">
				<Choice
					label="Place of the unit"
					name="unit-position"
					value={unitPosition}
					options={[
						{ value: "after", label: "After the number" },
						{ value: "before", label: "Before the number" },
					]}
					onChange={(next) => set({ unitPosition: next as "before" | "after" })}
				/>
			</Field>
			<Done onClose={onClose} />
		</Sheet>
	);
}
const Done = ({ onClose }: { onClose: () => void }) => (
	<DialogFooter className="mt-0">
		<Button onClick={onClose}>Done</Button>
	</DialogFooter>
);

function DateSettings({ column, onClose, ...rest }: InDialog) {
	const { time = false, end = false } = column.options as { time?: boolean; end?: boolean };
	const set = (options: { time?: boolean; end?: boolean }) => void change(rest, [{ op: "column.update", columnId: column.id, options }]);
	return (
		<Sheet title={`Date settings of ${column.name}`} className="max-w-[400px]">
			<p className="text-muted">What the editor offers. Dates that have a time or an end already keep them.</p>
			<Check label="With a time" name="time" checked={time} onChange={(next) => set({ time: next })} />
			<Check label="With an end" name="end" checked={end} onChange={(next) => set({ end: next })} />
			<Done onClose={onClose} />
		</Sheet>
	);
}

function Options({ column, onClose, ...rest }: InDialog) {
	const options = optionsOf(column);
	const [deleting, setDeleting] = useState<{ option: SelectOption; replaceWith: string }>();
	const [name, setName] = useState("");
	const composition = useComposition();
	const columnId = column.id;
	const ids = options.map((option) => option.id);
	const move = (optionId: string, index: number) => {
		const after = afterOf(ids, optionId, index);
		if (after !== undefined) void change(rest, [{ op: "option.move", columnId, optionId, after }]);
	};
	const full = options.length >= TABLE_LIMITS.optionsPerColumn;
	return (
		<Sheet title={`Options of ${column.name}`} className="max-w-[560px]">
			<ul className="flex min-h-0 flex-col gap-1 overflow-y-auto" data-options-editor="">
				{options.length === 0 && <li className="text-muted">No options yet.</li>}
				{options.map((option, i) => (
					<li key={option.id} className="flex flex-col gap-1">
						<div className="flex items-center gap-2">
							<CommitInput
								aria-label={`Name of ${option.name}`}
								maxLength={TABLE_LIMITS.nameChars}
								className="min-w-0 flex-1"
								value={option.name}
								onCommit={(text) =>
									text.trim() && void change(rest, [{ op: "option.update", columnId, optionId: option.id, name: text.trim() }])
								}
							/>
							<Choice
								label={`Colour of ${option.name}`}
								name="color"
								className="w-28"
								value={option.color}
								options={SELECT_COLORS.map((color) => ({ value: color, label: color[0]!.toUpperCase() + color.slice(1) }))}
								onChange={(color) => void change(rest, [{ op: "option.update", columnId, optionId: option.id, color }])}
							/>
							<span className="flex w-24 overflow-hidden">
								<OptionTag option={option} />
							</span>
							<Button
								variant="ghost"
								className="w-7 rounded-sm px-0"
								aria-label={`Move ${option.name} up`}
								disabled={i === 0}
								onClick={() => move(option.id, i - 1)}
							>
								<ArrowUp {...ICON} />
							</Button>
							<Button
								variant="ghost"
								className="w-7 rounded-sm px-0"
								aria-label={`Move ${option.name} down`}
								disabled={i === options.length - 1}
								onClick={() => move(option.id, i + 2)}
							>
								<ArrowDown {...ICON} />
							</Button>
							<Button variant="ghost" className="rounded-sm" onClick={() => setDeleting({ option, replaceWith: "" })}>
								Delete
							</Button>
						</div>
						{deleting?.option.id === option.id && (
							<div className="flex flex-wrap items-center gap-2 border-l border-line pl-2" data-delete-option="">
								<span>Cells with it become</span>
								<Choice
									label="Replacement"
									name="replacement"
									className="w-36"
									value={deleting.replaceWith}
									options={[
										{ value: "", label: "without it" },
										...options.filter((item) => item !== option).map((item) => ({ value: item.id, label: item.name })),
									]}
									onChange={(replaceWith) => setDeleting({ option, replaceWith })}
								/>
								<Button
									variant="destructive"
									onClick={() => {
										void change(rest, [
											{
												op: "option.delete",
												columnId,
												optionId: option.id,
												...(deleting.replaceWith && { replaceWith: deleting.replaceWith }),
											},
										]);
										setDeleting(undefined);
									}}
								>
									Delete the option
								</Button>
								<Button variant="outline" onClick={() => setDeleting(undefined)}>
									Cancel
								</Button>
							</div>
						)}
					</li>
				))}
			</ul>
			<form
				className="flex gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (!name.trim() || full) return;
					void change(rest, [{ op: "option.add", columnId, options: [newOption(name, options.length)] }]);
					setName("");
				}}
			>
				<input
					aria-label="New option"
					placeholder="New option"
					maxLength={TABLE_LIMITS.nameChars}
					{...composition}
					value={name}
					onChange={(event) => setName(event.target.value)}
					className="h-7 min-w-0 flex-1 rounded-sm border border-line-strong bg-raised px-2 text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)]"
				/>
				<Button type="submit" variant="outline" disabled={!name.trim() || full}>
					Add
				</Button>
			</form>
			{full && <p className="text-muted">A column has at most {TABLE_LIMITS.optionsPerColumn} options.</p>}
			<Done onClose={onClose} />
		</Sheet>
	);
}

const cells = (n: number): string => `${formatNumber(n)} ${n === 1 ? "cell" : "cells"}`;

function Convert({ column, target, onClose, ...rest }: InDialog & { target: ColumnTarget }) {
	const table = rest.session.table!;
	const [attempt, setAttempt] = useState(0);
	const [found, setFound] = useState<{ preview: ColumnChangePreview } | { failure: string }>();
	const [running, setRunning] = useState(false);
	useEffect(() => {
		void attempt;
		let current = true;
		setFound(undefined);
		table.previewColumnChange(column.id, target).then(
			(preview) => current && setFound({ preview }),
			(error: unknown) => current && setFound({ failure: errorText(error) }),
		);
		return () => {
			current = false;
		};
	}, [table, column.id, target, attempt]);
	const preview = found && "preview" in found ? found.preview : undefined;
	const apply = async (token: string) => {
		setRunning(true);
		const done = await change(rest, [{ op: "column.convert", columnId: column.id, to: target, token }]);
		setRunning(false);
		// Refused when the column changed since the preview: look at it again.
		if (done) onClose();
		else setAttempt((n) => n + 1);
	};
	return (
		<Sheet title={`Change ${column.name} from ${typeName(column.type)} to ${typeName(target.type)}`} className="max-w-[560px]">
			{!found && <p role="status">Reading the column…</p>}
			{found && "failure" in found && (
				<p role="alert" className="text-red">
					{found.failure}
				</p>
			)}
			{preview && (
				<>
					<div data-convert-counts="" className="tnum">
						<p>Keep their value: {cells(preview.converted)}.</p>
						<p className={preview.lost > 0 ? "font-medium text-red" : "text-muted"}>Lose it, or a part of it: {cells(preview.lost)}.</p>
						<p className="text-muted">Empty: {cells(preview.empty)}.</p>
					</div>
					{preview.newOptions.length > 0 && (
						<p>
							{preview.newOptions.length === 1 ? "1 new option" : `${preview.newOptions.length} new options`}:{" "}
							{preview.newOptions.slice(0, 20).join(", ")}
							{preview.newOptions.length > 20 && ", …"}
						</p>
					)}
					{preview.samples.length > 0 && (
						<table className="w-full table-fixed text-left text-meta">
							<thead className="text-muted">
								<tr>
									<th className="py-1 pr-2 font-normal">Now</th>
									<th className="py-1 font-normal">Afterwards</th>
								</tr>
							</thead>
							<tbody>
								{preview.samples.map(({ rowId, before, after, refusal }) => (
									<tr key={rowId} className="border-t border-line">
										<td className="truncate py-1 pr-2">{before}</td>
										<td className="truncate py-1" title={refusal?.message}>
											{after || <span className="text-red">empty</span>}
										</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
				</>
			)}
			<DialogFooter className="mt-0">
				<Button variant="outline" onClick={onClose}>
					Cancel
				</Button>
				{found && "failure" in found ? (
					<Button onClick={() => setAttempt((n) => n + 1)}>Try again</Button>
				) : (
					<Button disabled={!preview || running} onClick={() => preview && void apply(preview.token)}>
						{running ? "Changing…" : "Change the type"}
					</Button>
				)}
			</DialogFooter>
		</Sheet>
	);
}

/** Counted by a query of its own, which is closed with the dialog. */
function useFilled({ session }: ModeProps, columnId: ColumnId): number | string | undefined {
	const [filled, setFilled] = useState<number | string>();
	useEffect(() => {
		try {
			const query = session.table!.openQuery({ definition: { columnIds: [columnId], summaries: [{ columnId, kinds: ["filled"] }] } });
			const read = () => {
				const { status, error, summaries } = query.state.get();
				if (status === "error") setFilled(error?.message ?? "The cells could not be counted");
				else if (status === "ready") setFilled(Number(summaries[columnId]?.filled ?? 0));
			};
			read();
			const stop = query.state.subscribe(read);
			return () => {
				stop();
				query.close();
			};
		} catch (error) {
			setFilled(errorText(error));
			return undefined;
		}
	}, [session, columnId]);
	return filled;
}
function Delete({ column, onClose, ...rest }: InDialog) {
	const filled = useFilled(rest, column.id);
	return (
		<Sheet title={`Delete the column “${column.name}”?`} className="max-w-[400px]">
			<p role="status" data-filled="">
				{filled === undefined
					? "Counting its cells…"
					: typeof filled === "string"
						? `Its cells were not counted: ${filled}`
						: filled === 0
							? "It is empty."
							: `${cells(filled)} of it have a value, and go with it.`}
			</p>
			<DialogFooter className="mt-0">
				<Button variant="outline" onClick={onClose}>
					Cancel
				</Button>
				<Button
					variant="destructive"
					disabled={filled === undefined}
					onClick={() => {
						void change(rest, [{ op: "column.delete", columnId: column.id }]);
						onClose();
					}}
				>
					Delete the column
				</Button>
			</DialogFooter>
		</Sheet>
	);
}
