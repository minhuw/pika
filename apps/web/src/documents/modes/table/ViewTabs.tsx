/** The views of the table as tabs. The menu of a view opens with a second click on its tab, or the other mouse button. */
import { isKnownView, TABLE_LIMITS, type TableSchema, type TableView, type ViewType } from "@pika/documents/table";
import { ChevronDown, Plus } from "lucide-react";
import { type DragEvent, type KeyboardEvent, useState } from "react";
import { flushSync } from "react-dom";
import { cn } from "../../../components/ui";
import {
	AlertDialog,
	AlertDialogClose,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogTitle,
} from "../../../components/ui/alert-dialog";
import { Button } from "../../../components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "../../../components/ui/dropdown-menu";
import { Tabs, TabsList, TabsTab } from "../../../components/ui/tabs";
import type { ModeProps } from "../../mode";
import { Rename } from "../../parts";
import { RING_INSIDE } from "./focusRing";
import { INLINE_ICON } from "./icons";
import { change, tableStore } from "./state";
import { duplicateView, moveView, newView } from "./views";

const ITEM = "h-7 rounded-sm";

export function ViewTabs({ schema, view, ...props }: ModeProps & { schema: TableSchema; view: TableView }) {
	const { session, shell } = props;
	const { views } = schema;
	const [menu, setMenu] = useState<{ view: TableView; anchor: HTMLElement }>();
	const [adding, setAdding] = useState<HTMLElement | null>(null);
	const [renaming, setRenaming] = useState<string>();
	const [deleting, setDeleting] = useState<TableView>();
	const [dragged, setDragged] = useState<string>();
	const open = (viewId: string) => tableStore(session).setState({ viewId });
	const full = views.length >= TABLE_LIMITS.views;
	const add = (type: ViewType) => {
		const made = newView(schema, type);
		void change(props, [{ op: "view.add", view: made }]);
		open(made.id);
	};
	const rename = (viewId: string, name: string | null) => {
		setRenaming(undefined);
		if (name) void change(props, [{ op: "view.update", viewId, name }]);
	};
	const onKeyDown = (event: KeyboardEvent, i: number) => {
		const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: views.length - 1 }[event.key];
		if (to === undefined || !views[to]) return;
		event.preventDefault();
		// Drawn at once, because the chosen tab is wider.
		flushSync(() => open(views[to]!.id));
		const tab = event.currentTarget.parentElement?.children[to] as HTMLElement | undefined;
		tab?.focus();
		// The focus alone leaves a tab that is partly visible where it is, with its ring cut.
		tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
	};
	const onDrop = (event: DragEvent, i: number) => {
		event.preventDefault();
		if (!dragged) return;
		const box = event.currentTarget.getBoundingClientRect();
		void change(props, moveView(schema, dragged, event.clientX < box.left + box.width / 2 ? i : i + 1));
		setDragged(undefined);
	};
	const at = menu ? views.findIndex((item) => item.id === menu.view.id) : -1;
	return (
		<Tabs
			value={view.id}
			onValueChange={(next) => next && open(next)}
			className="flex h-11 shrink-0 items-center gap-1 border-b border-line px-2"
			data-view-tabs=""
		>
			<TabsList aria-label="Views" className={cn("flex shrink min-w-0 items-center gap-1 overflow-x-auto", RING_INSIDE)}>
				{views.map((item, i) =>
					renaming === item.id ? (
						<Rename
							key={item.id}
							initial={item.name}
							label="Name of the view"
							className="w-40 flex-none"
							onCancel={() => setRenaming(undefined)}
							onCommit={(name) => rename(item.id, name)}
						/>
					) : (
						<TabsTab
							key={item.id}
							value={item.id}
							draggable={!shell.readOnly}
							onDragStart={(event) => {
								event.dataTransfer?.setData("text/plain", item.id);
								if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
								setDragged(item.id);
							}}
							onDragEnd={() => setDragged(undefined)}
							onDragOver={(event) => dragged && event.preventDefault()}
							onDrop={(event) => onDrop(event, i)}
							onKeyDown={(event) => onKeyDown(event, i)}
							onClick={(event) =>
								item.id === view.id && !shell.readOnly ? setMenu({ view: item, anchor: event.currentTarget }) : open(item.id)
							}
							onContextMenu={(event) => {
								if (shell.readOnly) return;
								event.preventDefault();
								setMenu({ view: item, anchor: event.currentTarget });
							}}
							className={cn(
								"h-7 max-w-[200px] gap-1 rounded-sm px-2 text-ui text-muted hover:bg-hover hover:text-ink",
								item.id === view.id && "bg-hover font-medium text-ink",
							)}
							data-view={item.id}
						>
							<span className="truncate">{item.name}</span>
							{item.id === view.id && !shell.readOnly && <ChevronDown {...INLINE_ICON} className="shrink-0 text-muted" />}
						</TabsTab>
					),
				)}
			</TabsList>
			{!shell.readOnly && (
				<Button
					variant="ghost"
					className="gap-1 rounded-sm px-2 text-ui"
					disabled={full}
					title={full ? `A table has at most ${TABLE_LIMITS.views} views` : undefined}
					onClick={(event) => setAdding(event.currentTarget)}
				>
					<Plus {...INLINE_ICON} />
					New view
				</Button>
			)}
			<DropdownMenu open={adding !== null} onOpenChange={(next) => !next && setAdding(null)}>
				<DropdownMenuContent anchor={adding} className="rounded-md">
					<DropdownMenuItem className={ITEM} onClick={() => add("table")}>
						Table
					</DropdownMenuItem>
					<DropdownMenuItem className={ITEM} onClick={() => add("board")}>
						Board
					</DropdownMenuItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu open={menu !== undefined} onOpenChange={(next) => !next && setMenu(undefined)}>
				<DropdownMenuContent anchor={menu?.anchor ?? null} className="rounded-md" finalFocus={false}>
					{menu && (
						<>
							<DropdownMenuItem className={ITEM} onClick={() => setRenaming(menu.view.id)}>
								Rename
							</DropdownMenuItem>
							<DropdownMenuItem
								className={ITEM}
								disabled={full || !isKnownView(menu.view)}
								onClick={() => void change(props, [duplicateView(schema, menu.view)])}
							>
								Duplicate
							</DropdownMenuItem>
							<DropdownMenuItem
								className={ITEM}
								disabled={at <= 0}
								onClick={() => void change(props, moveView(schema, menu.view.id, at - 1))}
							>
								Move left
							</DropdownMenuItem>
							<DropdownMenuItem
								className={ITEM}
								disabled={at === views.length - 1}
								onClick={() => void change(props, moveView(schema, menu.view.id, at + 2))}
							>
								Move right
							</DropdownMenuItem>
							<DropdownMenuSeparator />
							<DropdownMenuItem className={ITEM} variant="destructive" disabled={views.length === 1} onClick={() => setDeleting(menu.view)}>
								Delete…
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
			{deleting && (
				<AlertDialog open onOpenChange={(next) => !next && setDeleting(undefined)}>
					<AlertDialogContent className="max-w-[400px] rounded-md">
						<AlertDialogTitle className="text-read tracking-normal">Delete the view “{deleting.name}”?</AlertDialogTitle>
						<AlertDialogDescription>Its filter, order, and widths go. The rows and columns of the table stay.</AlertDialogDescription>
						<AlertDialogFooter>
							<AlertDialogClose render={<Button variant="outline">Cancel</Button>} />
							<Button
								variant="destructive"
								onClick={() => {
									void change(props, [{ op: "view.delete", viewId: deleting.id }]);
									setDeleting(undefined);
								}}
							>
								Delete the view
							</Button>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			)}
		</Tabs>
	);
}
