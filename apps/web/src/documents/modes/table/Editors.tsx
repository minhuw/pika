/** What opens below a cell while it is edited: the options, or a month. The text field keeps the focus throughout. */
import { parseCell } from "@pika/docs-table";
import type { CellValue, DateValue, TableColumn } from "@pika/documents/table";
import { Check, ChevronLeft, ChevronRight, Plus, X } from "lucide-react";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { cn } from "../../../components/ui";
import { Button } from "../../../components/ui/button";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { Pressable } from "../../../components/ui/pressable";
import { OptionTag, shownName, shownText } from "./CellView";
import { type AuthorOf, type By, type Editing, type Picker, shorten, writerOf } from "./edit/value";
import { ICON } from "./icons";
import { hasOptions } from "./options";

/** "Atlas changed this to South gate". */
function theirWords(column: TableColumn, value: CellValue, by: By): string {
	const text = value === null || column.type === "checkbox" ? "" : shorten(shownName(shownText(column, value)).trim());
	const did =
		column.type === "checkbox"
			? value === true
				? "checked this"
				: "unchecked this"
			: value === null
				? "cleared this"
				: text
					? `changed this to ${text}`
					: "changed this";
	return `${by ?? "You"} ${did}${by === null ? " in another window" : ""}`;
}

const keepFocus = (event: MouseEvent): void => event.preventDefault();

export function CellPopover({
	editor,
	column,
	editing,
	anchor,
	listId,
}: {
	editor: Picker;
	column: TableColumn;
	editing: Editing;
	anchor: () => Element | null;
	listId: string;
}) {
	const options = hasOptions(column);
	if (!options && column.type !== "date") return null;
	return (
		// The grid opens and closes it: Escape and clicks outside belong to the open cell.
		<Popover open modal={false}>
			<PopoverContent
				anchor={anchor}
				initialFocus={false}
				finalFocus={false}
				onMouseDown={keepFocus}
				data-cell-list=""
				className={cn("rounded-md p-1 tracking-normal", options ? "max-h-[280px] w-[240px]" : "w-[232px]")}
			>
				{options ? (
					<OptionList editor={editor} column={column} editing={editing} listId={listId} />
				) : (
					<Month editor={editor} column={column} text={editing.text} />
				)}
			</PopoverContent>
		</Popover>
	);
}

/** What somebody else wrote into the open cell, and why it cannot be written; above it, because the options and the month open below. */
export function CellNotes({
	editing,
	column,
	authorOf,
	anchor,
}: {
	editing: Editing;
	column: TableColumn;
	authorOf: AuthorOf | undefined;
	anchor: () => Element | null;
}) {
	const { problem, theirs } = editing;
	const words = theirs && theirWords(column, theirs.value, writerOf(theirs, authorOf));
	return (
		<>
			{/* There before the words, so that they are read, and once. */}
			<span role="status" className="sr-only" data-theirs-said="">
				{words}
			</span>
			{(problem || words) && <NotesPopover problem={problem} words={words} anchor={anchor} />}
		</>
	);
}
/** It lies on the cells above and has nothing to press, so every press goes to what is below it. */
function NotesPopover({
	problem,
	words,
	anchor,
}: {
	problem: string | undefined;
	words: string | undefined;
	anchor: () => Element | null;
}) {
	return (
		<Popover open modal={false}>
			<PopoverContent
				// Near the lower edge the list opens above the cell too: then this stands above the list.
				anchor={() => document.querySelector("[data-cell-list][data-side=top]") ?? anchor()}
				side="top"
				initialFocus={false}
				finalFocus={false}
				className="pointer-events-none max-w-[360px] rounded-md"
				data-press-through=""
			>
				{words && (
					<p aria-hidden="true" className="px-2 py-1 text-meta tracking-normal break-words text-muted" data-theirs="">
						{words}
					</p>
				)}
				{problem && (
					<p role="alert" className="flex gap-2 px-2 py-1 text-ui tracking-normal">
						<X {...ICON} className="mt-0.5 shrink-0 text-red" />
						{problem}
					</p>
				)}
			</PopoverContent>
		</Popover>
	);
}

function OptionList({ editor, column, editing, listId }: { editor: Picker; column: TableColumn; editing: Editing; listId: string }) {
	const entries = editor.entries(column, editing);
	const active = useRef<HTMLDivElement>(null);
	const index = editing.active;
	useEffect(() => {
		if (index >= 0) active.current?.scrollIntoView({ block: "nearest" });
	}, [index]);
	return (
		<div role="listbox" id={listId} aria-label={column.name} aria-multiselectable={column.type === "multi_select"} data-option-list="">
			{entries.length === 0 && <p className="px-2 py-1 text-meta text-subtle">No options yet. Type a name to create one.</p>}
			{entries.map((entry, i) => {
				const chosen = "option" in entry && editing.chosen.includes(entry.option.id);
				return (
					<div
						key={"option" in entry ? entry.option.id : "create"}
						id={`${listId}-${i}`}
						ref={i === index ? active : undefined}
						role="option"
						tabIndex={-1}
						aria-selected={chosen}
						onClick={() => editor.pick(i)}
						className={cn("flex h-7 items-center gap-2 rounded-sm px-2 text-ui hover:bg-menu-hi", i === index && "bg-menu-hi")}
					>
						{"option" in entry ? (
							<>
								<OptionTag option={entry.option} />
								{chosen && <Check {...ICON} className="ml-auto shrink-0 text-muted" />}
							</>
						) : (
							<>
								<Plus {...ICON} className="shrink-0 text-muted" />
								<span className="truncate">Create “{entry.create}”</span>
							</>
						)}
					</div>
				);
			})}
		</div>
	);
}

/** Another day at the same time. An end that would come before it goes. */
function withDay(date: DateValue | null, day: string): string {
	const start = `${day}${date?.start.slice(10) ?? ""}`;
	return date?.end && date.end >= start ? `${start}/${date.end}` : start;
}

const two = (value: number): string => String(value).padStart(2, "0");
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const monthName = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

function Month({ editor, column, text }: { editor: Picker; column: TableColumn; text: string }) {
	const parsed = parseCell(column, text);
	const date = parsed.ok ? (parsed.value as DateValue | null) : null;
	const value = date?.start.slice(0, 10);
	const [now] = useState(() => new Date());
	const today = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
	/** Months away from the one of the typed date. */
	const [turned, setTurned] = useState({ from: value, by: 0 });
	const by = turned.from === value ? turned.by : 0;
	const [year, month] = (value ?? today).split("-").map(Number) as [number, number];
	const first = new Date(Date.UTC(year, month - 1 + by, 1));
	const blank = (first.getUTCDay() + 6) % 7;
	const days = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
	return (
		<div className="p-1" data-month="">
			<div className="mb-1 flex items-center justify-between">
				<Button
					variant="ghost"
					className="w-7 rounded-sm px-0"
					aria-label="Previous month"
					tabIndex={-1}
					onClick={() => setTurned({ from: value, by: by - 1 })}
				>
					<ChevronLeft {...ICON} />
				</Button>
				<span className="text-ui font-medium">{monthName.format(first)}</span>
				<Button
					variant="ghost"
					className="w-7 rounded-sm px-0"
					aria-label="Next month"
					tabIndex={-1}
					onClick={() => setTurned({ from: value, by: by + 1 })}
				>
					<ChevronRight {...ICON} />
				</Button>
			</div>
			<div className="grid grid-cols-7 text-center text-ui tnum">
				{WEEKDAYS.map((name) => (
					<span key={name} className="py-1 text-meta text-subtle">
						{name}
					</span>
				))}
				{Array.from({ length: days }, (_, i) => {
					const day = `${first.getUTCFullYear()}-${two(first.getUTCMonth() + 1)}-${two(i + 1)}`;
					return (
						<Pressable
							key={day}
							tabIndex={-1}
							aria-label={day}
							aria-pressed={day === value}
							onClick={() => editor.pickDate(withDay(date, day))}
							style={i === 0 ? { gridColumnStart: blank + 1 } : undefined}
							className={cn(
								"h-7 justify-center rounded-sm hover:bg-menu-hi",
								day === today && "font-medium underline underline-offset-4",
								day === value && "bg-accent text-on-accent hover:bg-accent",
							)}
						>
							{i + 1}
						</Pressable>
					);
				})}
			</div>
		</div>
	);
}
