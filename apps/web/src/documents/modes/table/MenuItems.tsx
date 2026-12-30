/** Undo and redo in the menu "More" of the top bar, for the mouse. */
import { Redo2, Undo2 } from "lucide-react";
import { DropdownMenuIcon, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut } from "../../../components/ui/dropdown-menu";
import { useStore } from "../../hooks";
import type { ModeProps } from "../../mode";
import { takeBack } from "./edit/send";
import { ICON } from "./icons";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(?:hone|ad)/.test(navigator.platform);
const NEVER = { get: () => false, subscribe: () => () => {} };

export function MenuItems({ session, shell, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const { table } = session;
	const canUndo = useStore(table?.canUndo ?? NEVER);
	const canRedo = useStore(table?.canRedo ?? NEVER);
	const run = (way: "undo" | "redo") => {
		takeBack(table!, way, (notice) => shell.notify(notice, "error"));
		toCanvas();
	};
	return (
		<>
			<DropdownMenuItem disabled={shell.readOnly || !canUndo} onClick={() => run("undo")} data-table-undo="">
				<DropdownMenuIcon>
					<Undo2 {...ICON} />
				</DropdownMenuIcon>
				Undo
				<DropdownMenuShortcut>{IS_MAC ? "⌘Z" : "Ctrl+Z"}</DropdownMenuShortcut>
			</DropdownMenuItem>
			<DropdownMenuItem disabled={shell.readOnly || !canRedo} onClick={() => run("redo")} data-table-redo="">
				<DropdownMenuIcon>
					<Redo2 {...ICON} />
				</DropdownMenuIcon>
				Redo
				<DropdownMenuShortcut>{IS_MAC ? "⇧⌘Z" : "Ctrl+Shift+Z"}</DropdownMenuShortcut>
			</DropdownMenuItem>
			<DropdownMenuSeparator />
		</>
	);
}
