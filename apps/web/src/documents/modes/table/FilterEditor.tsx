/** Conditions with "and" or "or", and one level of groups. The stored filter and the quick filter are edited with the same parts. */
import { parseCell } from "@pika/docs-table";
import type { JsonValue } from "@pika/documents";
import {
	type DayOperand,
	type FilterCondition,
	type FilterGroup,
	type FilterNode,
	isFilterGroup,
	TABLE_LIMITS,
	type TableColumn,
} from "@pika/documents/table";
import { Check, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuIcon, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { isComposing } from "../../hooks";
import { OptionTag } from "./CellView";
import { CommitInput } from "./controls";
import { Choice } from "./csv/parts";
import {
	canFilter,
	countConditions,
	newCondition,
	operandKind,
	operatorName,
	operatorsOf,
	replaceNode,
	rootOf,
	storedFilter,
	withOperator,
} from "./filters";
import { ICON, INLINE_ICON } from "./icons";
import { optionsOf } from "./options";

/** Who can stand in "created by": the key of `authorKey` and a name. */
export interface AuthorChoice {
	key: string;
	name: string;
}
interface Shared {
	columns: readonly TableColumn[];
	authors: readonly AuthorChoice[];
	root: FilterGroup;
	/** Changes the present conditions, which can be newer than the drawn ones. `waits`: after the pause in the typing. */
	onRoot: (change: Change, waits?: boolean) => void;
	/** A value counts while it is typed. Not for a stored filter: everybody sees that one, and each letter would be an edit. */
	live: boolean;
}
/** Returns the same object where there is nothing to change. */
type Change = (root: FilterGroup) => FilterGroup;

/** From the last letter until the filter runs, which can take longer than the time between two letters. */
const PAUSE_MS = 140;
/** Who goes on typing without a pause sees rows after this time all the same. */
const LONG_MS = 2_000;
/** Then the last letter is drawn before the filter runs. */
const FRAME_MS = 16;

/** The value that is being typed waits here, and becomes part of any other change that comes first. */
function useChanges(
	live: (() => FilterNode | undefined) | undefined,
	value: FilterNode | undefined,
	onChange: (next: FilterNode | undefined) => void,
) {
	const latest = useRef({ live, value, onChange });
	const waiting = useRef<{ change: Change; since: number }>(undefined);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const hold = () => clearTimeout(timer.current);
	const now = (change: Change) => {
		const { live, value, onChange } = latest.current;
		const typed = waiting.current?.change;
		hold();
		waiting.current = undefined;
		const root = rootOf(live ? live() : value);
		onChange(storedFilter(change(typed ? typed(root) : root)));
	};
	const finish = () => {
		if (waiting.current) now((root) => root);
	};
	const again = () => {
		hold();
		if (!waiting.current) return;
		const left = waiting.current.since + LONG_MS - Date.now();
		timer.current = setTimeout(finish, Math.max(FRAME_MS, Math.min(PAUSE_MS, left)));
	};
	const later = (change: Change) => {
		const { change: typed, since = Date.now() } = waiting.current ?? {};
		waiting.current = { change: typed ? (root) => change(typed(root)) : change, since };
		again();
	};
	useLayoutEffect(() => {
		latest.current = { live, value, onChange };
	});
	// Its condition was taken away elsewhere: it must not come back with the next one at that place.
	useEffect(() => {
		const root = rootOf(value);
		if (waiting.current?.change(root) !== root) return;
		clearTimeout(timer.current);
		waiting.current = undefined;
	}, [value]);
	const end = useRef(finish);
	useEffect(() => () => end.current(), []);
	return { now, later, finish, again, hold };
}

export function FilterEditor({
	columns,
	authors,
	value,
	onChange,
	live,
}: Pick<Shared, "columns" | "authors"> & {
	value: FilterNode | undefined;
	onChange: (next: FilterNode | undefined) => void;
	/** A value counts soon after it is typed. Gives the present filter, which `value` can be behind. */
	live?: () => FilterNode | undefined;
}) {
	const root = rootOf(value);
	const changes = useChanges(live, value, onChange);
	const shared: Shared = {
		columns,
		authors,
		live: live !== undefined,
		root,
		onRoot: (change, waits) => (waits ? changes.later(change) : changes.now(change)),
	};
	return (
		<div
			className="flex w-[680px] max-w-full flex-col gap-2"
			data-filter-editor=""
			// Half a number is a letter too: the last whole one goes on waiting.
			onInput={(event) => !(event.nativeEvent as InputEvent).isComposing && changes.again()}
			// What waits is only a part of what is being written now. It goes on waiting where the composition gives nothing.
			onCompositionStart={changes.hold}
			onCompositionEnd={changes.again}
			// After the field, which has told its last value by then unless that is only half a one.
			onBlur={changes.finish}
			onKeyDown={(event) => event.key === "Enter" && !isComposing(event) && changes.finish()}
		>
			{root.filters.length === 0 && <p className="text-muted">No conditions. Every row is shown.</p>}
			<Conditions group={root} path={[]} {...shared} />
			<AddButtons group={root} path={[]} {...shared} />
		</div>
	);
}

type At = { path: readonly number[] };

/** Changes what is at a path now. Nothing where nothing is any more. */
function changeNode(root: FilterGroup, path: readonly number[], change: (node: FilterNode) => FilterNode | undefined): FilterGroup {
	const node = path.reduce<FilterNode | undefined>((at, i) => (at && isFilterGroup(at) ? at.filters[i] : undefined), root);
	if (!node) return root;
	const next = change(node);
	return next === node ? root : replaceNode(root, path, next);
}

function Conditions({ group, path, ...shared }: Shared & At & { group: FilterGroup }) {
	return group.filters.map((node, i) => {
		const at = [...path, i];
		return (
			<div key={i} className="flex items-start gap-2">
				<div className="w-18 shrink-0">
					{i === 0 ? (
						<span className="block px-2 leading-[28px] text-muted">Where</span>
					) : i === 1 ? (
						<Choice
							label="How the conditions are joined"
							name="join"
							value={group.op}
							options={[
								{ value: "and", label: "and" },
								{ value: "or", label: "or" },
							]}
							onChange={(op) =>
								shared.onRoot((root) => changeNode(root, path, (now) => (isFilterGroup(now) ? { ...now, op: op as "and" | "or" } : now)))
							}
						/>
					) : (
						<span className="block px-2 leading-[28px] text-muted">{group.op}</span>
					)}
				</div>
				{isFilterGroup(node) ? (
					<div className="flex min-w-0 flex-1 flex-col gap-2 border-l border-line pl-2" data-filter-group="">
						{path.length === 0 ? (
							<>
								<Conditions group={node} path={at} {...shared} />
								<AddButtons group={node} path={at} {...shared} />
							</>
						) : (
							<p className="leading-[28px] text-muted">{countConditions(node)} more conditions, made elsewhere</p>
						)}
					</div>
				) : (
					<Condition condition={node} path={at} {...shared} />
				)}
				<Button
					variant="ghost"
					className="w-7 rounded-sm px-0"
					aria-label={isFilterGroup(node) ? "Remove group" : "Remove condition"}
					onClick={() => shared.onRoot((root) => changeNode(root, at, () => undefined))}
				>
					<X {...ICON} />
				</Button>
			</div>
		);
	});
}

function AddButtons({ group, path, columns, root, onRoot }: Shared & At & { group: FilterGroup }) {
	const first = columns.find(canFilter);
	const full = countConditions(root) >= TABLE_LIMITS.filterConditions;
	if (!first) return <p className="text-muted">No column can be filtered.</p>;
	const add = (node: FilterNode) =>
		onRoot((root) => changeNode(root, path, (now) => (isFilterGroup(now) ? { ...now, filters: [...now.filters, node] } : now)));
	return (
		<div className="flex gap-1">
			<Button variant="ghost" className="rounded-sm" disabled={full} onClick={() => add(newCondition(first))}>
				Add condition
			</Button>
			{path.length === 0 && (
				<Button
					variant="ghost"
					className="rounded-sm"
					disabled={full}
					onClick={() => add({ op: group.op === "and" ? "or" : "and", filters: [newCondition(first)] })}
				>
					Add group
				</Button>
			)}
			{full && <span className="leading-[28px] text-muted">A filter has at most {TABLE_LIMITS.filterConditions} conditions.</span>}
		</div>
	);
}

function Condition({ condition, path, columns, authors, live, onRoot }: Shared & At & { condition: FilterCondition }) {
	const column = columns.find((item) => item.id === condition.columnId);
	const kind = operandKind(condition.type, condition.op);
	/** Only where the condition still asks for such a value: the place can have been given to another one. */
	const put = (change: (now: FilterCondition) => FilterCondition, waits?: boolean) =>
		onRoot(
			(root) =>
				changeNode(root, path, (now) =>
					isFilterGroup(now) || now.columnId !== condition.columnId || now.type !== condition.type || operandKind(now.type, now.op) !== kind
						? now
						: change(now),
				),
			waits,
		);
	const usable = column?.type === condition.type;
	return (
		<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2" data-filter-condition="">
			<Choice
				label="Column"
				name="column"
				className="w-36"
				value={column?.id}
				options={columns.filter(canFilter).map(({ id, name }) => ({ value: id, label: name }))}
				onChange={(id) => put(() => newCondition(columns.find((item) => item.id === id)!))}
			/>
			{usable ? (
				<>
					<Choice
						label="Operator"
						name="operator"
						className="w-36"
						value={condition.op}
						options={operatorsOf(column).map((op) => ({ value: op, label: operatorName(op) }))}
						onChange={(op) => put((now) => withOperator(column, now, op))}
					/>
					{/* Conditions are known by their place: a value being written must not go on in another one that takes it. */}
					<Operand
						key={column.id}
						column={column}
						condition={condition}
						authors={authors}
						live={live}
						onChange={(value, waits) => put((now) => newCondition(column, now.op, value), waits)}
					/>
				</>
			) : (
				<span className="text-muted">{column ? "The column has another type now. Choose it again." : "This column was deleted."}</span>
			)}
		</div>
	);
}

function Operand({
	column,
	condition,
	authors,
	live,
	onChange,
}: {
	column: TableColumn;
	condition: FilterCondition;
	authors: readonly AuthorChoice[];
	live: boolean;
	onChange: (value: JsonValue | undefined, waits?: boolean) => void;
}) {
	const [problem, setProblem] = useState<string>();
	const value = condition.value;
	switch (operandKind(column.type, condition.op)) {
		case "none":
			return null;
		case "checked":
			return (
				<Choice
					label="Value"
					name="value"
					className="w-32"
					value={value === false ? "no" : "yes"}
					options={[
						{ value: "yes", label: "Checked" },
						{ value: "no", label: "Not checked" },
					]}
					onChange={(next) => onChange(next === "yes")}
				/>
			);
		case "choices":
			return <Choices column={column} authors={authors} value={Array.isArray(value) ? (value as string[]) : []} onChange={onChange} />;
		case "day":
			return <Day live={live} value={value as DayOperand | undefined} onChange={(day, waits) => onChange(day as JsonValue, waits)} />;
		case "number":
			return (
				<span className="flex min-w-0 flex-col">
					<CommitInput
						live={live}
						aria-label="Value"
						aria-invalid={problem !== undefined}
						className="w-32"
						inputMode="decimal"
						value={typeof value === "number" ? String(value) : ""}
						onCommit={(text, finished) => {
							const parsed = parseCell({ type: "number", options: {} }, text);
							setProblem(parsed.ok || !finished ? undefined : parsed.refusal.message);
							if (parsed.ok) onChange((parsed.value as number | null) ?? undefined, !finished);
						}}
					/>
					{problem && <span className="text-meta text-red">{problem}</span>}
				</span>
			);
		case "text":
			return (
				<CommitInput
					live={live}
					aria-label="Value"
					className="w-32"
					value={typeof value === "string" ? value : ""}
					onCommit={(text, finished) => onChange(text || undefined, !finished)}
				/>
			);
	}
}

const RELATIVE = [
	{ value: "0", label: "today" },
	{ value: "-1", label: "yesterday" },
	{ value: "1", label: "tomorrow" },
];
function Day({
	value,
	live,
	onChange,
}: {
	value: DayOperand | undefined;
	live: boolean;
	onChange: (value: DayOperand | undefined, waits?: boolean) => void;
}) {
	const [problem, setProblem] = useState<string>();
	/** While a number of days is typed: the 1 of 14 is not "yesterday", which has no field to go on in. */
	const [writing, setWriting] = useState<"ago" | "ahead">();
	const offset = typeof value === "object" ? value.daysFromToday : undefined;
	const near = offset !== undefined && Math.abs(offset) <= 1;
	const kind = offset === undefined ? "date" : near ? (writing ?? String(offset)) : offset < 0 ? "ago" : "ahead";
	const pick = (next: string) => {
		setProblem(undefined);
		setWriting(undefined);
		onChange(next === "date" ? undefined : { daysFromToday: next === "ago" ? -7 : next === "ahead" ? 7 : Number(next) });
	};
	return (
		<span className="flex min-w-0 flex-wrap items-center gap-2" onBlur={() => setWriting(undefined)}>
			<Choice
				label="Which day"
				name="day"
				className="w-32"
				value={kind}
				options={[
					{ value: "date", label: "a date" },
					...RELATIVE,
					{ value: "ago", label: "days ago" },
					{ value: "ahead", label: "days from now" },
				]}
				onChange={pick}
			/>
			{kind === "date" ? (
				<CommitInput
					key="date"
					live={live}
					aria-label="Date"
					aria-invalid={problem !== undefined}
					placeholder="2026-12-24"
					className="w-28"
					value={typeof value === "string" ? value : ""}
					onCommit={(text, finished) => {
						const parsed = parseCell({ type: "date", options: {} }, text);
						setProblem(parsed.ok || !finished ? undefined : parsed.refusal.message);
						if (parsed.ok) onChange((parsed.value as { start: string } | null)?.start.slice(0, 10), !finished);
					}}
				/>
			) : (
				(kind === "ago" || kind === "ahead") && (
					<CommitInput
						key="days"
						live={live}
						aria-label="Number of days"
						inputMode="numeric"
						className="w-16"
						value={String(Math.abs(offset!))}
						onCommit={(text, finished) => {
							const days = Number(text);
							const fits = /^\d{1,5}$/.test(text.trim());
							setProblem(fits || !finished ? undefined : "Write a number of days");
							setWriting(finished ? undefined : kind);
							if (fits) onChange({ daysFromToday: kind === "ago" ? -days : days }, !finished);
						}}
					/>
				)
			)}
			{problem && <span className="text-meta text-red">{problem}</span>}
		</span>
	);
}

function Choices({
	column,
	authors,
	value,
	onChange,
}: {
	column: TableColumn;
	authors: readonly AuthorChoice[];
	value: readonly string[];
	onChange: (value: string[] | undefined) => void;
}) {
	const [anchor, setAnchor] = useState<HTMLElement | null>(null);
	const options = optionsOf(column);
	const known = options.length > 0 || column.type.includes("select") ? options.map(({ id, name }) => ({ key: id, name })) : authors;
	const names = value.map((key) => known.find((item) => item.key === key)?.name ?? "a deleted option");
	const toggle = (key: string) => {
		const next = value.includes(key) ? value.filter((item) => item !== key) : [...value, key];
		onChange(next.length > 0 ? next : undefined);
	};
	return (
		<>
			<Button
				variant="outline"
				className="max-w-[200px] min-w-32 justify-start rounded-sm"
				aria-label="Values"
				aria-haspopup="menu"
				onClick={(event) => setAnchor(event.currentTarget)}
			>
				<span className="truncate">{names.length > 0 ? names.join(", ") : "Choose…"}</span>
			</Button>
			<DropdownMenu open={anchor !== null} onOpenChange={(open) => !open && setAnchor(null)}>
				<DropdownMenuContent anchor={anchor} className="max-h-[280px] rounded-md">
					{known.length === 0 && <p className="px-2 py-1 text-subtle">This column has no options yet.</p>}
					{known.map(({ key, name }) => {
						const option = options.find((item) => item.id === key);
						return (
							<DropdownMenuItem
								key={key}
								closeOnClick={false}
								aria-checked={value.includes(key)}
								role="menuitemcheckbox"
								onClick={() => toggle(key)}
								className="h-7 rounded-sm"
							>
								<DropdownMenuIcon>{value.includes(key) && <Check {...INLINE_ICON} />}</DropdownMenuIcon>
								{option ? <OptionTag option={option} /> : name}
							</DropdownMenuItem>
						);
					})}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
