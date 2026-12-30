/** What the toolbar, the slash menu, and the keyboard do to the rich view. */
import { schema } from "@pika/docs-text/rich";
import { baseKeymap, chainCommands, exitCode, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import type { MarkType, Node, NodeType } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { type Command, type EditorState, NodeSelection, Selection, TextSelection } from "prosemirror-state";
import { goToNextCell, isInTable } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { returnFocusTo } from "../../returnFocus";

const { nodes, marks } = schema;

/** For `finalFocus` of a menu or field: an element returned there would hand the focus to the first control inside it, such as the checkbox of a task. */
export const focusText = (view: EditorView) => returnFocusTo(() => !view.isDestroyed && view.focus());

export const toggle = (mark: MarkType): Command => toggleMark(mark);
export const heading = (level: number): Command => setBlockType(nodes.heading, { level });
export const paragraph: Command = setBlockType(nodes.paragraph);
export const codeBlock: Command = setBlockType(nodes.code_block);
export const quote: Command = (state, dispatch, view) =>
	ancestor(state, nodes.blockquote) ? lift(state, dispatch, view) : wrapIn(nodes.blockquote)(state, dispatch, view);

function ancestor(state: EditorState, type: NodeType): { node: Node; pos: number; depth: number } | undefined {
	const { $from } = state.selection;
	for (let depth = $from.depth; depth > 0; depth--) {
		if ($from.node(depth).type === type) return { node: $from.node(depth), pos: $from.before(depth), depth };
	}
	return undefined;
}

export type ListKind = "bullet" | "ordered" | "task";

export function listKind(state: EditorState): ListKind | undefined {
	const item = ancestor(state, nodes.list_item);
	if (!item) return undefined;
	if (item.node.attrs.checked !== null) return "task";
	return state.selection.$from.node(item.depth - 1).type === nodes.ordered_list ? "ordered" : "bullet";
}

/** Makes the blocks a list of this kind, turns the list they are in into one, or takes them out of it. */
export const list =
	(kind: ListKind): Command =>
	(state, dispatch, view) => {
		const now = listKind(state);
		if (now === kind) return liftListItem(nodes.list_item)(state, dispatch, view);
		const type = kind === "ordered" ? nodes.ordered_list : nodes.bullet_list;
		const checked = kind === "task" ? false : null;
		if (now) {
			const item = ancestor(state, nodes.list_item);
			if (!item) return false;
			const { $from } = state.selection;
			const parent = $from.node(item.depth - 1);
			const pos = $from.before(item.depth - 1);
			if (!dispatch) return true;
			const { tr } = state;
			if (parent.type !== type) tr.setNodeMarkup(pos, type, { tight: parent.attrs.tight });
			parent.forEach((child, offset) => {
				if ((child.attrs.checked === null) !== (checked === null)) tr.setNodeMarkup(pos + 1 + offset, undefined, { checked });
			});
			dispatch(tr.scrollIntoView());
			return true;
		}
		return wrapInList(type)(
			state,
			dispatch &&
				((tr) => {
					if (checked !== null) {
						const { from, to } = tr.selection;
						tr.doc.nodesBetween(from, to, (node, pos) => {
							if (node.type === nodes.list_item) tr.setNodeMarkup(pos, undefined, { checked });
						});
					}
					dispatch(tr);
				}),
			view,
		);
	};

/**
 * The state with the spaces and soft line endings directly behind the selection selected too, so that a command which
 * splits the block there drops them. Markdown has no space at the start of a block: it would be written as `&#32;`.
 */
function withSpacesBehind(state: EditorState): EditorState {
	const { $from, $to } = state.selection;
	const { parent } = $to;
	if (!parent.inlineContent || parent.type.spec.tableRole || $from.parent.type.spec.code) return state;
	const behind = parent.textBetween($to.parentOffset, parent.content.size, undefined, "\ufffc");
	const spaces = behind.length - behind.replace(/^[ \t\r\n]+/, "").length;
	return spaces === 0 ? state : state.apply(state.tr.setSelection(TextSelection.create(state.doc, $from.pos, $to.pos + spaces)));
}

/** Enter in a list: a new item of the same kind, unchecked; an empty item ends the list. */
const splitItem: Command = (state, dispatch, view) => {
	const item = ancestor(state, nodes.list_item);
	return splitListItem(nodes.list_item, item && item.node.attrs.checked !== null ? { checked: false } : undefined)(state, dispatch, view);
};

const enter: Command = (state, dispatch, view) => {
	const wide = withSpacesBehind(state);
	if (splitItem(wide, dispatch, view)) return true;
	// Elsewhere a selected picture or formula is not replaced: it goes to the new block, and the spaces behind it stay.
	return baseKeymap.Enter(state.selection instanceof NodeSelection ? state : wide, dispatch, view);
};

const hardBreak: Command = (state, dispatch) => {
	if (state.selection.$from.parent.type.spec.code) return false;
	dispatch?.(state.tr.replaceSelectionWith(nodes.hard_break.create(), true).scrollIntoView());
	return true;
};

/**
 * Puts a block after the present one, or in its place when that is an empty paragraph, with the caret inside. With
 * `outside` it goes after the whole list, quote, or table around the caret.
 */
export const insertBlock =
	(make: () => Node, outside = false): Command =>
	(state, dispatch) => {
		const { $from, to } = state.selection;
		if (!outside && isInTable(state)) return false;
		if (!dispatch) return true;
		const block = make();
		const { tr } = state;
		const empty = $from.parent.type === nodes.paragraph && $from.parent.content.size === 0;
		const at = $from.depth === 0 ? to : empty ? $from.before() : $from.after(outside ? 1 : undefined);
		if (empty) tr.replaceWith(at, $from.after(), block);
		else tr.insert(at, block);
		if (!block.isTextblock && block.isLeaf && at + block.nodeSize === tr.doc.content.size)
			tr.insert(at + block.nodeSize, nodes.paragraph.create());
		tr.setSelection(Selection.near(tr.doc.resolve(block.isLeaf ? at + block.nodeSize : at + 1)));
		dispatch(tr.scrollIntoView());
		return true;
	};

export function newTable(rows = 3, columns = 3): Node {
	const row = (type: NodeType) =>
		nodes.table_row.create(
			null,
			Array.from({ length: columns }, () => type.create()),
		);
	return nodes.table.create(null, [row(nodes.table_header), ...Array.from({ length: rows - 1 }, () => row(nodes.table_cell))]);
}

export const insertInline =
	(node: Node): Command =>
	(state, dispatch) => {
		if (state.selection.$from.parent.type.spec.code) return false;
		dispatch?.(state.tr.replaceSelectionWith(node, false).scrollIntoView());
		return true;
	};

export const setLink =
	(href: string | null): Command =>
	(state, dispatch) => {
		let { from, to } = state.selection;
		if (from === to) {
			const range = linkAround(state);
			if (range) ({ from, to } = range);
		}
		const { tr } = state;
		if (href === null) tr.removeMark(from, to, marks.link);
		else if (from === to) tr.replaceSelectionWith(schema.text(href, [marks.link.create({ href })]), false);
		else tr.removeMark(from, to, marks.link).addMark(from, to, marks.link.create({ href }));
		dispatch?.(tr);
		return true;
	};

/** The whole link the caret is in. */
export function linkAround(state: EditorState): { from: number; to: number; href: string } | undefined {
	const { $from } = state.selection;
	const mark = marks.link.isInSet($from.marks()) ?? marks.link.isInSet($from.nodeAfter?.marks ?? []);
	if (!mark) return undefined;
	const { parent } = $from;
	let index = $from.index();
	if (index >= parent.childCount || !mark.isInSet(parent.child(index).marks)) index--;
	let first = index;
	while (first > 0 && mark.isInSet(parent.child(first - 1).marks)) first--;
	let from = $from.start();
	for (let i = 0; i < first; i++) from += parent.child(i).nodeSize;
	let to = from;
	for (let i = first; i < parent.childCount && mark.isInSet(parent.child(i).marks); i++) to += parent.child(i).nodeSize;
	return { from, to, href: mark.attrs.href };
}

/** Moves the selected top-level block over its neighbour. */
const moveBlock =
	(step: -1 | 1): Command =>
	(state, dispatch) => {
		const { $from, $to } = state.selection;
		if ($from.depth === 0 && !(state.selection instanceof NodeSelection)) return false;
		const first = $from.index(0);
		if ($to.index(0) !== first && $to.depth > 0) return false;
		const other = first + step;
		if (other < 0 || other >= state.doc.childCount) return false;
		if (!dispatch) return true;
		const block = state.doc.child(first);
		const from = $from.depth === 0 ? $from.pos : $from.before(1);
		const target = step < 0 ? from - state.doc.child(other).nodeSize : from + state.doc.child(other).nodeSize;
		const { tr } = state;
		tr.delete(from, from + block.nodeSize).insert(target, block);
		const offset = state.selection.from - from;
		tr.setSelection(
			state.selection instanceof NodeSelection ? NodeSelection.create(tr.doc, target) : TextSelection.near(tr.doc.resolve(target + offset)),
		);
		dispatch(tr.scrollIntoView());
		return true;
	};

/** Backspace at the start of a heading or a code block makes it a paragraph; in a first list item it leaves the list. */
const backspace: Command = (state, dispatch, view) => {
	const { $from, empty } = state.selection;
	if (!empty || $from.parentOffset > 0) return false;
	if ($from.parent.type === nodes.heading || $from.parent.type === nodes.code_block) return paragraph(state, dispatch, view);
	if ($from.depth > 1 && $from.node(-1).type === nodes.list_item && $from.index(-1) === 0)
		return liftListItem(nodes.list_item)(state, dispatch, view);
	return false;
};

export const KEYS: Record<string, Command> = {
	"Mod-b": toggle(marks.strong),
	"Mod-i": toggle(marks.em),
	"Mod-e": toggle(marks.code),
	"Mod-Shift-x": toggle(marks.strike),
	"Mod-Alt-0": paragraph,
	"Mod-Alt-1": heading(1),
	"Mod-Alt-2": heading(2),
	"Mod-Alt-3": heading(3),
	"Mod-Shift-7": list("ordered"),
	"Mod-Shift-8": list("bullet"),
	"Mod-Shift-9": list("task"),
	"Mod-Shift-b": quote,
	"Alt-ArrowUp": moveBlock(-1),
	"Alt-ArrowDown": moveBlock(1),
	"Shift-Enter": chainCommands(exitCode, hardBreak),
	"Mod-Enter": exitCode,
	Enter: enter,
	Tab: chainCommands(goToNextCell(1), sinkListItem(nodes.list_item), (state, dispatch) => {
		if (!state.selection.$from.parent.type.spec.code) return false;
		dispatch?.(state.tr.insertText("\t"));
		return true;
	}),
	"Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(nodes.list_item)),
	Backspace: backspace,
};
/** Whether no text can be written behind a node: it ends in a table, code, a formula, an image, a divider, or raw source. */
export function endsWithoutText(node: Node): boolean {
	if (node.isTextblock) return node.type.spec.code === true || (node.childCount > 0 && node.textContent === "");
	return node.isLeaf || node.type.spec.tableRole === "table" || (node.lastChild !== null && endsWithoutText(node.lastChild));
}

/** Whether nothing is below the caret, or the selected block, but the end of a document that no text can follow. */
export function atClosedEnd(state: EditorState): boolean {
	const { selection } = state;
	if (!(selection instanceof TextSelection || selection instanceof NodeSelection) || !endsWithoutText(state.doc)) return false;
	const { $to } = selection;
	for (let depth = selection instanceof NodeSelection ? $to.depth : $to.depth - 1; depth >= 0; depth--) {
		const node = $to.node(depth);
		const index = selection instanceof NodeSelection && depth === $to.depth ? $to.index(depth) - 1 : $to.index(depth);
		if (node.type !== nodes.table_row && index < node.childCount - 1) return false;
	}
	return true;
}

/** In table cells Enter goes to the cell below; a cell holds one line. The end of the document is not its affair. */
export const enterInTable: Command = (state, dispatch) => {
	if (!isInTable(state)) return false;
	const { $from } = state.selection;
	const cellDepth = $from.depth;
	if (!$from.node(cellDepth).type.spec.tableRole) return false;
	const table = $from.node(cellDepth - 2);
	const row = $from.index(cellDepth - 2);
	const column = $from.index(cellDepth - 1);
	const tablePos = $from.before(cellDepth - 2);
	if (!dispatch) return true;
	const { tr } = state;
	if (row + 1 >= table.childCount) {
		tr.setSelection(Selection.near(tr.doc.resolve(tablePos + table.nodeSize), 1));
	} else {
		let pos = tablePos + 1;
		for (let i = 0; i <= row; i++) pos += table.child(i).nodeSize;
		pos += 1;
		for (let i = 0; i < column; i++) pos += table.child(row + 1).child(i).nodeSize;
		tr.setSelection(TextSelection.create(tr.doc, pos + 1 + table.child(row + 1).child(column).content.size));
	}
	dispatch(tr.scrollIntoView());
	return true;
};
export { baseKeymap };

/** Alignment belongs to a whole column in Markdown. */
export const alignColumn =
	(align: "left" | "center" | "right"): Command =>
	(state, dispatch) => {
		const { $from } = state.selection;
		let depth = $from.depth;
		while (depth > 0 && $from.node(depth).type !== nodes.table_row) depth--;
		if (depth < 2) return false;
		const column = $from.index(depth);
		const { tr } = state;
		let rowPos = $from.start(depth - 1);
		$from.node(depth - 1).forEach((row) => {
			let pos = rowPos + 1;
			for (let i = 0; i < column && i < row.childCount; i++) pos += row.child(i).nodeSize;
			const cell = row.maybeChild(column);
			if (cell) tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align });
			rowPos += row.nodeSize;
		});
		dispatch?.(tr);
		return true;
	};
