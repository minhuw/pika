/** What floats over the rich view: the slash menu, the link field, the handle that moves a block, and the menu of a line. */
import { Check, GripVertical, Plus } from "lucide-react";
import { NodeSelection, Selection, TextSelection } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { uiIcon } from "../../../components/icons";
import { Button, cn, Pressable } from "../../../components/ui";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuIcon,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "../../../components/ui/dropdown-menu";
import { Input } from "../../../components/ui/input";
import { Popover, PopoverContent } from "../../../components/ui/popover";
import { tip } from "../../../nodes/chrome/Tooltips";
import { useComposition } from "../../hooks";
import type { ModeProps } from "../../mode";
import { focusAfterChoice } from "../../returnFocus";
import { focusText, insertBlock, linkAround, setLink } from "./commands";
import { BLOCK_ITEMS, findItems, type InsertItem, STYLE_ITEMS, styleOf } from "./insertItems";
import { MENU_KEYS } from "./shortcuts";
import { useView, viewStore } from "./state";

export const caretAnchor = (view: EditorView, pos: number) => ({
	getBoundingClientRect: () => {
		const { left, top, bottom } = view.coordsAtPos(Math.min(pos, view.state.doc.content.size));
		return new DOMRect(left, top, 0, bottom - top);
	},
});

/** From the first to the last line of what is selected. */
const selectionAnchor = (view: EditorView) => ({
	getBoundingClientRect: () => {
		const { from, to } = view.state.selection;
		const [start, end] = [view.coordsAtPos(from), view.coordsAtPos(to, -1)];
		return new DOMRect(start.left, start.top, 0, Math.max(start.bottom, end.bottom) - start.top);
	},
});

export function SlashMenu({ session, onImage }: ModeProps & { onImage: () => void }) {
	const slash = useView(session, (state) => state.slash);
	const view = useView(session, (state) => state.editor);
	const [index, setIndex] = useState(0);
	const query = slash?.query;
	useEffect(() => {
		void query;
		setIndex(0);
	}, [query]);
	const items = slash ? findItems(slash.query) : [];
	const listRef = useRef<HTMLDivElement>(null);
	const choose = (item: InsertItem | undefined) => {
		if (!item || !view || !slash) return;
		// Unfinished letters of an input method are not in `slash`. Without the focus they are at rest, and go with the rest.
		if (view.composing) view.dom.blur();
		view.dispatch(view.state.tr.delete(slash.from, Math.max(slash.to, view.state.selection.head)));
		viewStore(session).setState({ slash: undefined });
		view.focus();
		if (item.run === "image") onImage();
		else item.run(view.state, view.dispatch, view);
		viewStore(session).getState().finish?.();
	};
	const latest = useRef({ items, index, choose });
	latest.current = { items, index, choose };
	const open = slash !== undefined && items.length > 0;
	useEffect(() => {
		if (!open || !view) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.isComposing || event.keyCode === 229) return;
			const now = latest.current;
			const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
			if (step) setIndex((now.index + step + now.items.length) % now.items.length);
			else if (event.key === "Enter" || event.key === "Tab") now.choose(now.items[now.index]);
			else if (event.key === "Escape") viewStore(session).setState({ slash: undefined });
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		view.dom.addEventListener("keydown", onKey, true);
		return () => view.dom.removeEventListener("keydown", onKey, true);
	}, [open, view, session]);
	useLayoutEffect(() => {
		listRef.current?.children[index]?.scrollIntoView({ block: "nearest" });
	}, [index]);
	if (!open || !view) return null;
	const at = view.coordsAtPos(Math.min(slash.from, view.state.doc.content.size));
	const above = at.bottom + 300 > window.innerHeight;
	return (
		<div
			ref={listRef}
			role="listbox"
			aria-label="Insert"
			data-slash-menu=""
			className="surface-popover fixed z-50 max-h-[284px] w-[232px] overflow-y-auto p-1"
			style={{
				left: Math.min(at.left, window.innerWidth - 244),
				...(above ? { bottom: window.innerHeight - at.top + 4 } : { top: at.bottom + 4 }),
			}}
		>
			{items.map((item, i) => (
				<div
					key={item.id}
					role="option"
					tabIndex={-1}
					aria-selected={i === index}
					onMouseDown={(event) => {
						event.preventDefault();
						choose(item);
					}}
					onMouseMove={() => i !== index && setIndex(i)}
					className={cn("flex h-7 cursor-default items-center gap-2 rounded-xs px-2 text-ui text-ink", i === index && "bg-menu-hi")}
				>
					<item.icon {...uiIcon(14)} className="shrink-0 text-muted" />
					{item.label}
				</div>
			))}
		</div>
	);
}

export function LinkField({ session }: ModeProps) {
	const open = useView(session, (state) => state.linkOpen);
	const view = useView(session, (state) => state.editor);
	const close = () => {
		viewStore(session).setState({ linkOpen: false });
		view?.focus();
	};
	if (!open || !view) return null;
	return (
		<Popover open onOpenChange={(next) => !next && close()}>
			<PopoverContent anchor={selectionAnchor(view)} finalFocus={focusText(view)} className="p-2">
				<LinkForm session={session} view={view} close={close} />
			</PopoverContent>
		</Popover>
	);
}

/** "example.com" means a web address; anything with a scheme, a path, or a fragment stays as typed. */
export function linkAddress(value: string): string | null {
	const text = value.trim();
	if (!text) return null;
	if (/^(?:javascript|data|vbscript):/i.test(text)) return null;
	return /^[\w-]+(?:\.[\w-]+)+(?:[/?#:]|$)/.test(text) && !/^\w+:/.test(text) ? `https://${text}` : text;
}

function LinkForm({ session, view, close }: { session: ModeProps["session"]; view: EditorView; close: () => void }) {
	// Somebody else can change the link while the field is open: an address nobody has typed here follows it.
	const present = useView(session, ({ editorState }) => linkAround(editorState ?? view.state)?.href);
	const [began] = useState(present);
	const [typed, setTyped] = useState<string>();
	const value = typed ?? present ?? "";
	/** The address a composition began over, when nobody had typed one. */
	const untyped = useRef<string>(undefined);
	/** After a composition without a result nothing is typed, and the field follows the link again. */
	const composition = useComposition(() => setTyped((now) => (now === untyped.current ? undefined : now)));
	const address = linkAddress(value);
	const changed = typed !== undefined && present !== began;
	const apply = (href: string | null) => {
		setLink(href)(view.state, view.dispatch);
		close();
	};
	return (
		<form
			className="flex flex-wrap items-center gap-1"
			onSubmit={(event) => {
				event.preventDefault();
				if (address) apply(address);
			}}
		>
			<Input
				{...composition}
				// Before its first letter: another address put into the field then would end the composition.
				onCompositionStart={(event) => {
					composition.onCompositionStart(event);
					untyped.current = typed === undefined ? value : undefined;
					setTyped(value);
				}}
				autoFocus
				mono
				value={value}
				onChange={(event) => setTyped(event.target.value)}
				placeholder="https://"
				aria-label="Link address"
				className="w-[260px]"
			/>
			<Button type="submit" size="sm" disabled={!address}>
				Apply
			</Button>
			{present !== undefined && (
				<>
					{/^https?:/i.test(present) && (
						<Button type="button" size="sm" variant="ghost" onClick={() => window.open(present, "_blank", "noopener,noreferrer")}>
							Open
						</Button>
					)}
					<Button type="button" size="sm" variant="ghost" onClick={() => apply(null)}>
						Remove
					</Button>
				</>
			)}
			{/* There before the words, so that they are read. */}
			<p role="status" className="max-w-[420px] basis-full px-1 text-meta break-words text-muted empty:hidden" data-link-changed="">
				{changed && (present === undefined ? "The link was removed meanwhile." : `The link was changed to ${present} meanwhile.`)}
			</p>
		</form>
	);
}

/** The menu of the line the caret is in: what it can become, and what can be put below it. "+" and Alt+F10 open it. */
export function BlockMenu({ session }: { session: ModeProps["session"] }) {
	const at = useView(session, (state) => state.blockMenu);
	const view = useView(session, (state) => state.editor);
	const state = useView(session, (current) => current.editorState);
	// While the menu closes it stays where it was.
	const [last, setLast] = useState(at);
	if (at && at !== last) setLast(at);
	if (!view || !state || !last) return null;
	const style = styleOf(state);
	const choose = (item: InsertItem) => {
		view.focus();
		if (item.run === "image") viewStore(session).getState().addImage?.();
		else (item.make ? insertBlock(item.make, true) : item.run)(view.state, view.dispatch, view);
		focusAfterChoice(() => view.focus());
	};
	const row = (item: InsertItem) => (
		<DropdownMenuItem key={item.id} onClick={() => choose(item)} data-block-item={item.id}>
			<DropdownMenuIcon>
				<item.icon {...uiIcon()} />
			</DropdownMenuIcon>
			{item.label}
			{!item.make && item.id === style.id && <Check {...uiIcon(14)} className="ml-auto" />}
		</DropdownMenuItem>
	);
	return (
		<DropdownMenu open={at !== undefined} onOpenChange={(open) => !open && viewStore(session).setState({ blockMenu: undefined })}>
			<DropdownMenuContent
				anchor={{ getBoundingClientRect: () => last }}
				finalFocus={focusText(view)}
				aria-label="Insert"
				data-block-menu=""
			>
				{state.selection.$from.parent.isTextblock && !isInTable(state) && (
					<>
						<DropdownMenuGroup>
							<DropdownMenuLabel>Turn into</DropdownMenuLabel>
							{STYLE_ITEMS.map(row)}
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
					</>
				)}
				<DropdownMenuGroup>
					<DropdownMenuLabel>Insert</DropdownMenuLabel>
					{BLOCK_ITEMS.map(row)}
				</DropdownMenuGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** From the left edge of the text: "+", then the grip. The page leaves at least 32 px there. */
const GUTTER_BUTTON = "flex h-6 items-center justify-center rounded-xs text-subtle hover:bg-hover hover:text-ink";

/** Left of the block under the pointer: "+" opens its menu; dragging the grip drags the block, and clicking it selects the block. */
export function BlockHandle({ session, scroller }: { session: ModeProps["session"]; scroller: RefObject<HTMLDivElement | null> }) {
	const view = useView(session, (state) => state.editor);
	const [spot, setSpot] = useState<{ pos: number; left: number; top: number; width: number }>();
	const dragging = useRef(false);
	useEffect(() => {
		const box = scroller.current;
		if (!box || !view) return;
		const onMove = (event: MouseEvent) => {
			if (event.buttons !== 0 || dragging.current) return;
			const area = view.dom.getBoundingClientRect();
			const frame = box.getBoundingClientRect();
			if (event.clientX < area.left - 40 || event.clientX > area.right) return setSpot(undefined);
			for (const child of view.dom.children) {
				if (child.classList.contains("ProseMirror-widget")) continue;
				const rect = child.getBoundingClientRect();
				if (event.clientY < rect.top - 4 || event.clientY > rect.bottom + 4) continue;
				const pos = view.posAtDOM(child, 0);
				const $pos = view.state.doc.resolve(pos);
				const before = $pos.depth > 0 ? $pos.before(1) : pos;
				const width = area.left - frame.left >= 44 ? 20 : 16;
				return setSpot({
					pos: before,
					width,
					left: area.left - frame.left - 2 * width,
					top: rect.top - frame.top + box.scrollTop + Math.min(3, rect.height / 4),
				});
			}
		};
		const hide = () => !dragging.current && setSpot(undefined);
		box.addEventListener("mousemove", onMove);
		box.addEventListener("mouseleave", hide);
		view.dom.addEventListener("keydown", hide);
		return () => {
			box.removeEventListener("mousemove", onMove);
			box.removeEventListener("mouseleave", hide);
			view.dom.removeEventListener("keydown", hide);
		};
	}, [scroller, view]);
	if (!spot || !view?.editable) return null;
	const select = () => {
		if (spot.pos >= view.state.doc.content.size) return false;
		view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, spot.pos)));
		return true;
	};
	const openMenu = (button: HTMLElement) => {
		const { doc, tr } = view.state;
		const node = doc.nodeAt(spot.pos);
		if (!node) return;
		const end = spot.pos + 1 + node.content.size;
		const { from, to } = view.state.selection;
		// The caret stays where it is in its own line.
		if (from <= spot.pos || to > end)
			view.dispatch(
				tr.setSelection(
					node.isTextblock
						? TextSelection.create(doc, end)
						: node.isLeaf
							? NodeSelection.create(doc, spot.pos)
							: Selection.near(doc.resolve(spot.pos + 1)),
				),
			);
		viewStore(session).setState({ blockMenu: button.getBoundingClientRect() });
	};
	return (
		<div className="absolute z-10 flex" style={{ left: spot.left, top: spot.top }}>
			<Pressable
				tabIndex={-1}
				aria-label="Insert"
				aria-haspopup="menu"
				data-text-control="insert"
				className={GUTTER_BUTTON}
				style={{ width: spot.width }}
				onMouseDown={(event) => event.preventDefault()}
				onClick={(event) => openMenu(event.currentTarget)}
				{...tip("Insert or change the style")}
				data-tip-keys={MENU_KEYS}
			>
				<Plus {...uiIcon(14)} />
			</Pressable>
			<Pressable
				draggable
				tabIndex={-1}
				aria-label="Move block"
				data-block-handle=""
				className={cn(GUTTER_BUTTON, "cursor-grab")}
				style={{ width: spot.width }}
				onClick={() => {
					if (select()) view.focus();
				}}
				onDragStart={(event) => {
					if (!select()) return event.preventDefault();
					dragging.current = true;
					const slice = view.state.selection.content();
					const { dom, text } = view.serializeForClipboard(slice);
					event.dataTransfer.clearData();
					event.dataTransfer.setData("text/html", dom.innerHTML);
					event.dataTransfer.setData("text/plain", text);
					event.dataTransfer.effectAllowed = "copyMove";
					const image = view.nodeDOM(spot.pos);
					if (image instanceof Element) event.dataTransfer.setDragImage(image, 0, 0);
					view.dragging = { slice, move: true };
				}}
				onDragEnd={() => {
					dragging.current = false;
					view.dragging = null;
					setSpot(undefined);
				}}
			>
				<GripVertical {...uiIcon(14)} />
			</Pressable>
		</div>
	);
}
