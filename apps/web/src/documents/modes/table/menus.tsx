/** The menu of the selected cells and their rows, and the one below a column that chooses what it adds up to. */
import type { DocumentSession } from "@pika/documents";
import type { TableColumn, TableSchema, TableView } from "@pika/documents/table";
import { Check } from "lucide-react";
import { flushSync } from "react-dom";
import { useStore as useGridStore } from "zustand";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
} from "../../../components/ui/dropdown-menu";
import { actionShortcut } from "../../../nodes/keys";
import { useStore, useStorePart } from "../../hooks";
import type { ModeProps } from "../../mode";
import { formatNumber, SUMMARY_NAMES } from "./CellView";
import { viewColumns, withViewColumn } from "./columns";
import type { GridController } from "./controller";
import { INLINE_ICON } from "./icons";
import { rangeRows } from "./selection";
import { change } from "./state";
import type { CellActions } from "./StatusLine";
import { summariesOf } from "./transfer";

type Anchor = Element | { getBoundingClientRect(): DOMRect };
const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.platform);
const ITEM = "h-7 rounded-sm";

/** Only of loaded rows it is known that they have no page. */
function canHavePages(grid: GridController): boolean {
	const { top, bottom } = grid.range;
	for (let index = top; index <= bottom; index += 1) {
		const row = grid.rowAt(index);
		if (!row || row.hasPage) return true;
	}
	return false;
}
const NEVER = { get: () => false, subscribe: () => () => {} };

export function RowMenu({
	session,
	grid,
	actions,
	anchor,
	onClose,
}: {
	session: DocumentSession;
	grid: GridController;
	actions: CellActions | undefined;
	anchor: Anchor;
	onClose: () => void;
}) {
	const count = rangeRows(grid.range);
	const rows = count === 1 ? "row" : `${formatNumber(count)} rows`;
	const row = count === 1 ? grid.rowAt(grid.range.top) : undefined;
	const fixed = grid.fixedOrder;
	const live = useStorePart(session.connection, ({ state }) => state === "live");
	const copiesPages = useStore(grid.table.copiesPages ?? NEVER);
	const losesPages = useGridStore(grid.store, () => !copiesPages && canHavePages(grid));
	const notDuplicated = !live ? "Duplicating needs a connection." : losesPages ? "Pages cannot be copied now." : undefined;
	/** An item takes the keyboard once more after its click, and the menu gives it back to the cell: it must be gone before the action moves it elsewhere. */
	const leaveFor = (action: () => void) => {
		flushSync(onClose);
		action();
	};
	return (
		<DropdownMenu open onOpenChange={(open) => !open && onClose()}>
			<DropdownMenuContent anchor={anchor} className="rounded-md" finalFocus={false}>
				<DropdownMenuItem className={ITEM} disabled={!row || row.deleted === true} onClick={() => grid.openRow(row)}>
					Open page
					<DropdownMenuShortcut>{IS_MAC ? "⌘" : "Ctrl+"}Enter</DropdownMenuShortcut>
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} onClick={() => grid.insertRow("above")}>
					Insert above
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} onClick={() => grid.insertRow("below")}>
					Insert below
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} disabled={notDuplicated !== undefined} onClick={() => void grid.duplicateRows()}>
					Duplicate {rows}
				</DropdownMenuItem>
				{notDuplicated && <p className="max-w-[240px] px-2 py-1 text-meta text-muted">{notDuplicated}</p>}
				<DropdownMenuSeparator />
				{actions?.comment && (
					<DropdownMenuItem className={ITEM} onClick={() => leaveFor(actions.comment!)}>
						Comment
						<DropdownMenuShortcut>{actionShortcut("doc.comment")}</DropdownMenuShortcut>
					</DropdownMenuItem>
				)}
				{actions?.ask && (
					<DropdownMenuItem className={ITEM} onClick={() => leaveFor(actions.ask!)}>
						Request change
						<DropdownMenuShortcut>{actionShortcut("chat.addSelection")}</DropdownMenuShortcut>
					</DropdownMenuItem>
				)}
				{(actions?.comment || actions?.ask) && <DropdownMenuSeparator />}
				<DropdownMenuItem className={ITEM} disabled={fixed !== undefined} onClick={() => void grid.moveBy(-1)}>
					Move up
					<DropdownMenuShortcut>Alt+ArrowUp</DropdownMenuShortcut>
				</DropdownMenuItem>
				<DropdownMenuItem className={ITEM} disabled={fixed !== undefined} onClick={() => void grid.moveBy(1)}>
					Move down
					<DropdownMenuShortcut>Alt+ArrowDown</DropdownMenuShortcut>
				</DropdownMenuItem>
				{fixed && <p className="max-w-[240px] px-2 py-1 text-meta text-muted">{fixed}</p>}
				<DropdownMenuSeparator />
				<DropdownMenuItem className={ITEM} variant="destructive" onClick={() => grid.deleteRows()}>
					Delete {rows}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function SummaryMenu({
	schema,
	view,
	column,
	anchor,
	onClose,
	...props
}: ModeProps & { schema: TableSchema; view: TableView; column: TableColumn; anchor: Anchor; onClose: () => void }) {
	const chosen = viewColumns(schema, view).find((item) => item.columnId === column.id)?.summaries ?? [];
	return (
		<DropdownMenu open onOpenChange={(open) => !open && onClose()}>
			<DropdownMenuContent anchor={anchor} side="top" className="rounded-md" finalFocus={false}>
				{summariesOf(column).map((kind) => (
					<DropdownMenuItem
						key={kind}
						role="menuitemcheckbox"
						aria-checked={chosen.includes(kind)}
						className={ITEM}
						onClick={() => {
							const summaries = chosen.includes(kind) ? chosen.filter((item) => item !== kind) : [...chosen, kind];
							void change(props, [
								{ op: "view.update", viewId: view.id, settings: { columns: withViewColumn(schema, view, column.id, { summaries }) } },
							]);
						}}
					>
						<DropdownMenuIcon>{chosen.includes(kind) && <Check {...INLINE_ICON} />}</DropdownMenuIcon>
						{SUMMARY_NAMES[kind]}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
