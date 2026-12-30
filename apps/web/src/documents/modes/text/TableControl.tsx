/** The commands of the table the caret is in, left of its row: by pointer, or with Alt+F10. */
import { type LucideIcon, Table, TextAlignCenter, TextAlignEnd, TextAlignStart } from "lucide-react";
import type { Command } from "prosemirror-state";
import { addColumnAfter, addColumnBefore, addRowAfter, deleteColumn, deleteRow, deleteTable, isInTable } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { IconButton } from "../../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { tip } from "../../../nodes/chrome/Tooltips";
import type { ModeProps } from "../../mode";
import { focusAfterChoice } from "../../returnFocus";
import { alignColumn, focusText } from "./commands";
import { MENU_KEYS } from "./shortcuts";
import { useView, viewStore } from "./state";

const ADD: { label: string; run: Command }[] = [
	{ label: "Add row below", run: addRowAfter },
	{ label: "Add column before", run: addColumnBefore },
	{ label: "Add column after", run: addColumnAfter },
];
const ALIGN: { label: string; icon: LucideIcon; run: Command }[] = [
	{ label: "Align column left", icon: TextAlignStart, run: alignColumn("left") },
	{ label: "Align column center", icon: TextAlignCenter, run: alignColumn("center") },
	{ label: "Align column right", icon: TextAlignEnd, run: alignColumn("right") },
];
const DELETE: { label: string; run: Command }[] = [
	{ label: "Delete row", run: deleteRow },
	{ label: "Delete column", run: deleteColumn },
	{ label: "Delete table", run: deleteTable },
];

/** The menu walks its items as one column. In the row of alignments, left and right go around, and up and down leave the row. */
function walkRow(event: KeyboardEvent<HTMLElement>) {
	const items = [...event.currentTarget.querySelectorAll<HTMLElement>("[role=menuitem]")];
	const at = items.indexOf(event.target as HTMLElement);
	if (at < 0) return;
	const all = [...(event.currentTarget.closest("[role=menu]")?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
	const next = {
		ArrowLeft: items.at(at - 1),
		ArrowRight: items[(at + 1) % items.length],
		ArrowUp: all[all.indexOf(items[0]!) - 1],
		ArrowDown: all[all.indexOf(items.at(-1)!) + 1],
	}[event.key];
	if (!next) return;
	event.preventDefault();
	event.stopPropagation();
	next.focus();
}

const WIDTH = 24;

/** Level with the row of the caret, but never beside the first one: there the handle of the whole table appears. */
function spotOf(view: EditorView, box: HTMLElement): { left: number; top: number } | undefined {
	const { $head } = view.state.selection;
	let depth = $head.depth;
	while (depth > 0 && $head.node(depth).type.spec.tableRole !== "row") depth--;
	if (depth < 2) return undefined;
	const row = view.nodeDOM($head.before(depth));
	const table = view.nodeDOM($head.before(depth - 1));
	if (!(row instanceof Element) || !(table instanceof Element)) return undefined;
	const frame = box.getBoundingClientRect();
	const at = row.getBoundingClientRect();
	const top = Math.max(at.top + (at.height - WIDTH) / 2, table.getBoundingClientRect().top + WIDTH + 8);
	return { left: view.dom.getBoundingClientRect().left - frame.left - WIDTH - 8, top: top - frame.top + box.scrollTop };
}

export function TableControl({ session, scroller }: { session: ModeProps["session"]; scroller: RefObject<HTMLDivElement | null> }) {
	const view = useView(session, (state) => state.editor);
	const state = useView(session, (current) => current.editorState);
	const open = useView(session, (current) => current.tableMenu);
	const [spot, setSpot] = useState<{ left: number; top: number }>();
	const inTable = state !== undefined && isInTable(state);
	const [focused, setFocused] = useState(false);
	useEffect(() => {
		if (!view) return;
		const { dom } = view;
		const look = () => setFocused(dom.ownerDocument.activeElement === dom);
		look();
		dom.addEventListener("focus", look);
		dom.addEventListener("blur", look);
		return () => {
			dom.removeEventListener("focus", look);
			dom.removeEventListener("blur", look);
		};
	}, [view]);
	useLayoutEffect(() => {
		void state;
		if (view && inTable && scroller.current) setSpot(spotOf(view, scroller.current));
	}, [view, state, inTable, scroller]);
	useEffect(() => {
		if (!view || !inTable) return;
		const observer = new ResizeObserver(() => scroller.current && setSpot(spotOf(view, scroller.current)));
		observer.observe(view.dom);
		if (scroller.current) observer.observe(scroller.current);
		return () => observer.disconnect();
	}, [view, inTable, scroller]);
	if (!view || !inTable || !spot || !(focused || open)) return null;
	const act = (run: Command) => () => {
		run(view.state, view.dispatch, view);
		focusAfterChoice(() => view.focus());
	};
	return (
		<DropdownMenu open={open} onOpenChange={(next) => viewStore(session).setState({ tableMenu: next })}>
			<DropdownMenuTrigger
				render={<IconButton label="Table" size="icon-xs" />}
				tabIndex={-1}
				className="absolute z-10 rounded-xs"
				style={spot}
				// The focus, and with it this control, stays until the menu is open.
				onMouseDown={(event) => event.preventDefault()}
				data-text-control="table"
				{...tip("Rows, columns, alignment")}
				data-tip-keys={MENU_KEYS}
			>
				<Table {...uiIcon(14)} />
			</DropdownMenuTrigger>
			<DropdownMenuContent finalFocus={focusText(view)} aria-label="Table">
				{ADD.map(({ label, run }) => (
					<DropdownMenuItem key={label} onClick={act(run)}>
						{label}
					</DropdownMenuItem>
				))}
				<DropdownMenuGroup aria-label="Align column" className="flex h-7 items-center pl-2" onKeyDown={walkRow}>
					<span className="mr-auto" aria-hidden="true">
						Align column
					</span>
					{ALIGN.map(({ label, icon: Icon, run }) => (
						<DropdownMenuItem key={label} className="w-7 justify-center px-0" onClick={act(run)} {...tip(label)}>
							<Icon {...uiIcon(14)} />
							<span className="sr-only">{label}</span>
						</DropdownMenuItem>
					))}
				</DropdownMenuGroup>
				<DropdownMenuSeparator />
				{DELETE.map(({ label, run }) => (
					<DropdownMenuItem key={label} variant={label === "Delete table" ? "destructive" : "default"} onClick={act(run)}>
						{label}
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
