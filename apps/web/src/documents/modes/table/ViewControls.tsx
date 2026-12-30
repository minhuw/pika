/** What a view shows and how: stored in the view, except for the search and the quick filter. */
import { authorKey, type Sort, TABLE_LIMITS, type TableSchema, type TableView, type ViewSettings } from "@pika/documents/table";
import { ArrowDown, ArrowUp, MoreHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "../../../components/ui/dropdown-menu";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { tip } from "../../../nodes/chrome/Tooltips";
import { useComposition, useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { viewColumns, withMovedColumn, withViewColumn } from "./columns";
import { PanelButton } from "./controls";
import { ExportDialog, ImportDialog } from "./csv";
import { Check, Choice } from "./csv/parts";
import { type AuthorChoice, FilterEditor } from "./FilterEditor";
import { canGroup, canSort, countConditions, rootOf } from "./filters";
import { typeIcon } from "./GridParts";
import { ICON } from "./icons";
import { change, tableStore, useTable, type ViewInput } from "./state";

type Settings = { [K in keyof ViewSettings]?: ViewSettings[K] | null };
const some = (count: number): string | undefined => (count > 0 ? String(count) : undefined);

export function ViewControls({ schema, view, input, ...props }: ModeProps & { schema: TableSchema; view: TableView; input: ViewInput }) {
	const { session, shell } = props;
	const quickFilter = useTable(session, (state) => state.quickFilter);
	const asked = useTable(session, (state) => state.asked);
	const onTaken = useCallback(() => tableStore(session).setState({ asked: undefined }), [session]);
	const title = useStore(session.summary)?.title || "Table";
	const [menu, setMenu] = useState<HTMLElement | null>(null);
	const [dialog, setDialog] = useState<"import" | "export">();
	const { columns } = schema;
	const store = (settings: Settings) => void change(props, [{ op: "view.update", viewId: view.id, settings }]);
	const authors: AuthorChoice[] = [{ key: "owner", name: "Owner" }];
	for (const { author } of session.changes.get()) {
		if (author.kind === "agent" && !authors.some((item) => item.key === authorKey(author)))
			authors.push({ key: authorKey(author), name: author.agent.name });
	}
	const grouped = columns.find((column) => column.id === view.group?.columnId);
	const hidden = viewColumns(schema, view).filter((column) => column.hidden).length;
	return (
		<div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line px-2 py-1" data-table-controls="">
			{!shell.readOnly && (
				<>
					<PanelButton name="filter" label="Filter" detail={some(countConditions(view.filter))} active={view.filter !== undefined}>
						<FilterEditor
							columns={columns}
							authors={authors}
							value={view.filter}
							onChange={(filter) => store({ filter: filter ?? null })}
						/>
					</PanelButton>
					<PanelButton name="sort" label="Sort" detail={some(view.sorts?.length ?? 0)} active={(view.sorts?.length ?? 0) > 0}>
						<SortEditor schema={schema} sorts={view.sorts ?? []} onChange={(sorts) => store({ sorts: sorts.length > 0 ? sorts : null })} />
					</PanelButton>
					<PanelButton name="group" label="Group" detail={grouped?.name} active={view.group !== undefined}>
						<GroupEditor schema={schema} view={view} onChange={(group) => store({ group })} />
					</PanelButton>
					<PanelButton
						name="columns"
						label="Columns"
						detail={hidden > 0 ? `${hidden} hidden` : undefined}
						asked={asked?.panel === "columns" ? asked : undefined}
						onTaken={onTaken}
					>
						<ColumnsEditor schema={schema} view={view} onChange={(next) => store({ columns: next })} />
					</PanelButton>
				</>
			)}
			<PanelButton name="quick" label="Quick filter" detail={some(countConditions(quickFilter))} active={quickFilter !== undefined}>
				<p className="mb-2 text-meta text-muted">Only for you, and only until you close the table.</p>
				<FilterEditor
					live={() => tableStore(session).getState().quickFilter}
					columns={columns}
					authors={authors}
					value={quickFilter}
					onChange={(next) => {
						// "1." and "1.0" ask for nothing new, and a new object would put away what is selected.
						const now = tableStore(session).getState().quickFilter;
						if (JSON.stringify(rootOf(next)) !== JSON.stringify(rootOf(now))) tableStore(session).setState({ quickFilter: next });
					}}
				/>
			</PanelButton>
			<Search {...props} />
			{/* An old version cannot be exported yet; restored, it can. */}
			{!session.readOnly && (
				<>
					<Button
						variant="ghost"
						className="w-7 rounded-sm px-0"
						aria-label="More"
						aria-haspopup="menu"
						{...tip("More")}
						onClick={(event) => setMenu(event.currentTarget)}
						data-table-menu=""
					>
						<MoreHorizontal {...ICON} />
					</Button>
					<DropdownMenu open={menu !== null} onOpenChange={(open) => !open && setMenu(null)}>
						<DropdownMenuContent anchor={menu} align="end" className="rounded-md">
							{!shell.readOnly && (
								<DropdownMenuItem className="h-7 rounded-sm" onClick={() => setDialog("import")}>
									Import CSV…
								</DropdownMenuItem>
							)}
							<DropdownMenuItem className="h-7 rounded-sm" onClick={() => setDialog("export")}>
								Export CSV…
							</DropdownMenuItem>
						</DropdownMenuContent>
					</DropdownMenu>
				</>
			)}
			{dialog === "import" && <ImportDialog table={session.table!} onClose={() => setDialog(undefined)} />}
			{dialog === "export" && (
				<ExportDialog table={session.table!} query={{ ...input, viewId: view.id }} title={title} onClose={() => setDialog(undefined)} />
			)}
		</div>
	);
}

const SEARCH_MS = 200;
function Search({ session }: ModeProps) {
	const [text, setText] = useState(() => tableStore(session).getState().search);
	const composing = useRef(false);
	const composition = useComposition();
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const look = (search: string) => {
		clearTimeout(timer.current);
		// The letters of an input method are not what is looked for.
		if (!composing.current) timer.current = setTimeout(() => tableStore(session).setState({ search }), SEARCH_MS);
	};
	return (
		<Input
			type="search"
			aria-label="Search the rows"
			placeholder="Search"
			value={text}
			{...composition}
			onCompositionStart={(event) => {
				composition.onCompositionStart(event);
				composing.current = true;
				clearTimeout(timer.current);
			}}
			onCompositionEnd={(event) => {
				composing.current = false;
				composition.onCompositionEnd(event);
				look(event.currentTarget.value);
			}}
			onChange={(event) => {
				setText(event.target.value);
				look(event.target.value);
			}}
			className="ml-auto w-44 rounded-sm font-sans text-ui"
		/>
	);
}

function SortEditor({ schema, sorts, onChange }: { schema: TableSchema; sorts: readonly Sort[]; onChange: (sorts: Sort[]) => void }) {
	const free = schema.columns.filter((column) => canSort(column) && !sorts.some((sort) => sort.columnId === column.id));
	const [next] = free;
	const put = (i: number, sort: Sort | undefined) => onChange(sorts.flatMap((item, at) => (at === i ? (sort ?? []) : item)));
	const swap = (i: number) => onChange(sorts.map((item, at) => (at === i - 1 ? sorts[i]! : at === i ? sorts[i - 1]! : item)));
	return (
		<div className="flex w-[440px] max-w-full flex-col gap-2" data-sort-editor="">
			{sorts.length === 0 && <p className="text-muted">Not sorted. The rows have the order you give them.</p>}
			{sorts.map((sort, i) => {
				const column = schema.columns.find((item) => item.id === sort.columnId);
				return (
					<div key={sort.columnId} className="flex items-center gap-2">
						<Choice
							label="Sort by"
							name="sort-column"
							className="min-w-0 flex-1"
							value={column?.id}
							options={[...(column ? [column] : []), ...free].map(({ id, name }) => ({ value: id, label: name }))}
							onChange={(columnId) => put(i, { ...sort, columnId })}
						/>
						<Choice
							label="Direction"
							name="sort-direction"
							className="w-32"
							value={sort.direction}
							options={[
								{ value: "asc", label: "Ascending" },
								{ value: "desc", label: "Descending" },
							]}
							onChange={(direction) => put(i, { ...sort, direction: direction as Sort["direction"] })}
						/>
						<Button variant="ghost" className="rounded-sm" disabled={i === 0} onClick={() => swap(i)}>
							Move up
						</Button>
						<Button variant="ghost" className="w-7 rounded-sm px-0" aria-label="Remove sort" onClick={() => put(i, undefined)}>
							<X {...ICON} />
						</Button>
					</div>
				);
			})}
			<Button
				variant="ghost"
				className="self-start rounded-sm"
				disabled={!next || sorts.length >= TABLE_LIMITS.sorts}
				onClick={() => next && onChange([...sorts, { columnId: next.id, direction: "asc" }])}
			>
				Add sort
			</Button>
		</div>
	);
}

function GroupEditor({
	schema,
	view,
	onChange,
}: {
	schema: TableSchema;
	view: TableView;
	onChange: (group: ViewSettings["group"] | null) => void;
}) {
	const { group } = view;
	const column = schema.columns.find((item) => item.id === group?.columnId);
	const groupable = schema.columns.filter(canGroup).map(({ id, name }) => ({ value: id, label: name }));
	return (
		<div className="flex w-[280px] flex-col gap-3" data-group-editor="">
			<Choice
				label="Group by"
				name="group-column"
				value={group ? column?.id : ""}
				options={view.type === "board" ? groupable : [{ value: "", label: "No groups" }, ...groupable]}
				onChange={(columnId) => onChange(columnId ? { columnId } : null)}
			/>
			{group && (
				<>
					<Choice
						label="Order of the groups"
						name="group-direction"
						value={group.direction ?? "asc"}
						options={[
							{ value: "asc", label: "Ascending" },
							{ value: "desc", label: "Descending" },
						]}
						onChange={(direction) => onChange({ ...group, direction: direction as "asc" | "desc" })}
					/>
					{column?.type === "select" && (
						<Check
							label="Show groups without rows"
							name="empty-groups"
							checked={group.showEmptyGroups ?? false}
							onChange={(showEmptyGroups) => onChange({ ...group, showEmptyGroups })}
						/>
					)}
				</>
			)}
		</div>
	);
}

function ColumnsEditor({
	schema,
	view,
	onChange,
}: {
	schema: TableSchema;
	view: TableView;
	onChange: (columns: ViewSettings["columns"]) => void;
}) {
	const columns = viewColumns(schema, view);
	const shown = columns.filter((column) => !column.hidden).length;
	return (
		<ul className="flex w-[320px] flex-col" data-columns-editor="">
			{columns.map(({ columnId, hidden }, i) => {
				const column = schema.columns.find((item) => item.id === columnId)!;
				const Icon = typeIcon(column.type);
				const previous = columns[i - 1]?.columnId ?? null;
				const move = (before: string | null) => onChange(withMovedColumn(schema, view, columnId, before));
				return (
					<li key={columnId} className="flex h-7 items-center gap-2">
						<Icon {...ICON} className="shrink-0 text-subtle" />
						<span className="min-w-0 flex-1 truncate">{column.name}</span>
						<Button
							variant="ghost"
							className="w-7 rounded-sm px-0"
							aria-label={`Move ${column.name} up`}
							disabled={i === 0}
							onClick={() => move(previous)}
						>
							<ArrowUp {...ICON} />
						</Button>
						<Button
							variant="ghost"
							className="w-7 rounded-sm px-0"
							aria-label={`Move ${column.name} down`}
							disabled={i === columns.length - 1}
							onClick={() => move(columns[i + 2]?.columnId ?? null)}
						>
							<ArrowDown {...ICON} />
						</Button>
						<Switch
							aria-label={`Show ${column.name}`}
							checked={!hidden}
							disabled={!hidden && shown === 1}
							data-panel-column={columnId}
							onCheckedChange={(checked) => onChange(withViewColumn(schema, view, columnId, { hidden: !checked }))}
						/>
					</li>
				);
			})}
		</ul>
	);
}
