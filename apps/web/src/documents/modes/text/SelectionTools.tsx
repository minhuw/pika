/** Formatting of the selected text, in the bar that floats at the selection. */
import { schema } from "@pika/docs-text/rich";
import { Bold, Check, ChevronDown, Code, Italic, Link, type LucideIcon, Strikethrough } from "lucide-react";
import type { MarkType } from "prosemirror-model";
import type { Command, EditorState } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { uiIcon } from "../../../components/icons";
import { Button, cn } from "../../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu";
import { tip } from "../../../nodes/chrome/Tooltips";
import type { ModeProps } from "../../mode";
import { focusAfterChoice } from "../../returnFocus";
import { focusText, toggle } from "./commands";
import { STYLE_ITEMS, styleOf } from "./insertItems";
import { SHORTCUTS } from "./shortcuts";
import { useView, viewStore } from "./state";

const { marks } = schema;
const BUTTON =
	"inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 rounded-sm px-1.5 text-ui disabled:opacity-45 disabled:hover:bg-transparent";
const LINE = <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-line" />;

const hasMark = (state: EditorState, type: MarkType): boolean =>
	state.selection.ranges.some(({ $from, $to }) => state.doc.rangeHasMark($from.pos, $to.pos, type));

export function SelectionTools({ session, shell }: ModeProps) {
	const view = useView(session, (state) => state.editor);
	const state = useView(session, (current) => current.editorState);
	const linkOpen = useView(session, (current) => current.linkOpen);
	if (!view || !state || shell.readOnly) return null;
	const run = (command: Command) => command(view.state, view.dispatch, view);
	const mark = (type: MarkType, label: string, icon: LucideIcon, keys: string, onClick?: () => void) => (
		<Tool
			label={label}
			icon={icon}
			keys={keys}
			name={type.name}
			pressed={hasMark(state, type)}
			disabled={!toggle(type)(state)}
			onClick={() => {
				if (onClick) return onClick();
				run(toggle(type));
				view.focus();
			}}
		/>
	);
	const style = styleOf(state);
	return (
		<div className="flex items-center gap-0.5" data-selection-tools={linkOpen ? "busy" : ""}>
			<DropdownMenu>
				<DropdownMenuTrigger
					render={<Button variant="ghost" />}
					aria-label={`Paragraph style: ${style.label}`}
					disabled={isInTable(state) || !state.selection.$from.parent.isTextblock}
					className={cn(BUTTON, "px-2")}
					data-text-control="paragraph style"
					{...tip("Paragraph style")}
				>
					{style.label}
					<ChevronDown {...uiIcon(14)} />
				</DropdownMenuTrigger>
				<DropdownMenuContent sideOffset={6} finalFocus={focusText(view)} aria-label="Paragraph style">
					{STYLE_ITEMS.map((item) => (
						<DropdownMenuItem
							key={item.id}
							onClick={() => {
								run(item.run as Command);
								focusAfterChoice(() => view.focus());
							}}
							data-block-item={item.id}
						>
							<DropdownMenuIcon>
								<item.icon {...uiIcon()} />
							</DropdownMenuIcon>
							{item.label}
							{item.id === style.id && <Check {...uiIcon(14)} className="ml-auto" />}
						</DropdownMenuItem>
					))}
				</DropdownMenuContent>
			</DropdownMenu>
			{LINE}
			{mark(marks.strong, "Bold", Bold, SHORTCUTS.strong)}
			{mark(marks.em, "Italic", Italic, SHORTCUTS.em)}
			{mark(marks.strike, "Strikethrough", Strikethrough, SHORTCUTS.strike)}
			{mark(marks.code, "Inline code", Code, SHORTCUTS.code)}
			{mark(marks.link, "Link", Link, SHORTCUTS.link, () => viewStore(session).setState({ linkOpen: true }))}
			{LINE}
		</div>
	);
}

function Tool({
	label,
	icon: Icon,
	keys,
	name,
	pressed,
	disabled,
	onClick,
}: {
	label: string;
	icon: LucideIcon;
	keys: string;
	name: string;
	pressed: boolean;
	disabled: boolean;
	onClick: () => void;
}) {
	return (
		<Button
			variant="ghost"
			size="icon-sm"
			aria-label={label}
			aria-pressed={pressed}
			disabled={disabled}
			onClick={onClick}
			className={cn(BUTTON, pressed && "bg-hover text-ink")}
			data-text-control={name}
			{...tip(label)}
			data-tip-keys={keys}
		>
			<Icon {...uiIcon(14)} />
		</Button>
	);
}
