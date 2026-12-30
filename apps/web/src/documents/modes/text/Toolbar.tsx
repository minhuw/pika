/** What a text document has in the top bar: the switch between its views, and undo and redo in the menu "More". */
import { Check, Code, Columns2, File, type LucideIcon, Redo2, Undo2 } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import {
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
} from "../../../components/ui/dropdown-menu";
import { SegmentedControl, SegmentedControlItem } from "../../../components/ui/segmented-control";
import { usePhoneViewport } from "../../../lib/phone";
import { tip } from "../../../nodes/chrome/Tooltips";
import type { ModeProps } from "../../mode";
import { SHORTCUTS } from "./shortcuts";
import { setViewKind, undoStep, useUndoState, useView, type ViewKind } from "./state";

const VIEWS: { kind: ViewKind; label: string; icon: LucideIcon }[] = [
	{ kind: "rich", label: "Document", icon: File },
	{ kind: "split", label: "Split", icon: Columns2 },
	{ kind: "source", label: "Source", icon: Code },
];

export function Toolbar({ session }: ModeProps) {
	const kind = useView(session, (state) => state.kind);
	return (
		<SegmentedControl
			label="View"
			value={kind}
			onChange={(next) => setViewKind(session, next)}
			size="sm"
			variant="quiet"
			data-text-toolbar=""
			data-text-control="view"
		>
			{VIEWS.map((view) => (
				<SegmentedControlItem
					key={view.kind}
					icon
					value={view.kind}
					aria-label={view.label}
					data-text-control={`view-${view.kind}`}
					{...tip(view.label)}
				>
					<view.icon {...uiIcon(14)} />
				</SegmentedControlItem>
			))}
		</SegmentedControl>
	);
}

export function MenuItems({ session, shell, toCanvas }: ModeProps & { toCanvas: () => void }) {
	const phone = usePhoneViewport();
	const kind = useView(session, (state) => state.kind);
	const { canUndo, canRedo } = useUndoState(session);
	const run = (step: "undo" | "redo") => {
		undoStep(session, step);
		toCanvas();
	};
	return (
		<>
			{phone && (
				<>
					<DropdownMenuGroup>
						<DropdownMenuLabel>View</DropdownMenuLabel>
						{VIEWS.map((view) => (
							<DropdownMenuItem
								key={view.kind}
								onClick={() => {
									setViewKind(session, view.kind);
									toCanvas();
								}}
								data-text-control={`view-${view.kind}`}
							>
								<DropdownMenuIcon>
									<view.icon {...uiIcon(14)} />
								</DropdownMenuIcon>
								<span className="flex-1">{view.label}</span>
								{kind === view.kind && <Check {...uiIcon(14)} />}
							</DropdownMenuItem>
						))}
					</DropdownMenuGroup>
					<DropdownMenuSeparator />
				</>
			)}
			<DropdownMenuItem disabled={shell.readOnly || !canUndo} onClick={() => run("undo")} data-text-control="undo">
				<DropdownMenuIcon>
					<Undo2 {...uiIcon()} />
				</DropdownMenuIcon>
				Undo
				<DropdownMenuShortcut>{SHORTCUTS.undo}</DropdownMenuShortcut>
			</DropdownMenuItem>
			<DropdownMenuItem disabled={shell.readOnly || !canRedo} onClick={() => run("redo")} data-text-control="redo">
				<DropdownMenuIcon>
					<Redo2 {...uiIcon()} />
				</DropdownMenuIcon>
				Redo
				<DropdownMenuShortcut>{SHORTCUTS.redo}</DropdownMenuShortcut>
			</DropdownMenuItem>
			<DropdownMenuSeparator />
		</>
	);
}
