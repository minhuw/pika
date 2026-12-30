/** What can be put into a document: the slash menu and the menu of a line show the same list. */
import { schema } from "@pika/docs-text/rich";
import {
	Code,
	Heading1,
	Heading2,
	Heading3,
	Image,
	List,
	ListChecks,
	ListOrdered,
	type LucideIcon,
	Minus,
	Pilcrow,
	Quote,
	Sigma,
	Table,
	Workflow,
} from "lucide-react";
import type { Node } from "prosemirror-model";
import type { Command, EditorState } from "prosemirror-state";
import { codeBlock, heading, insertBlock, list, listKind, newTable, paragraph, quote } from "./commands";

export interface InsertItem {
	id: string;
	label: string;
	/** Further words to find it by. */
	words: string;
	icon: LucideIcon;
	run: Command | "image";
	/** The block it puts in; without it, it changes the block the caret is in. */
	make?: () => Node;
}

const { nodes } = schema;
const block = (make: () => Node) => ({ make, run: insertBlock(make) });

export const INSERT_ITEMS: readonly InsertItem[] = [
	{ id: "text", label: "Text", words: "paragraph plain 正文 段落", icon: Pilcrow, run: paragraph },
	{ id: "h1", label: "Heading 1", words: "title 标题", icon: Heading1, run: heading(1) },
	{ id: "h2", label: "Heading 2", words: "section 标题", icon: Heading2, run: heading(2) },
	{ id: "h3", label: "Heading 3", words: "subsection 标题", icon: Heading3, run: heading(3) },
	{ id: "bullet", label: "Bulleted list", words: "unordered ul 列表", icon: List, run: list("bullet") },
	{ id: "ordered", label: "Numbered list", words: "ordered ol 列表 编号", icon: ListOrdered, run: list("ordered") },
	{ id: "task", label: "Task list", words: "todo checkbox 任务 待办", icon: ListChecks, run: list("task") },
	{ id: "quote", label: "Quote", words: "blockquote 引用", icon: Quote, run: quote },
	{ id: "code", label: "Code block", words: "pre 代码", icon: Code, run: codeBlock },
	{ id: "table", label: "Table", words: "grid 表格", icon: Table, ...block(() => newTable()) },
	{ id: "image", label: "Image", words: "picture photo 图片", icon: Image, run: "image" },
	{ id: "math", label: "Formula", words: "math latex equation 公式", icon: Sigma, ...block(() => nodes.math_block.create()) },
	{
		id: "mermaid",
		label: "Mermaid diagram",
		words: "chart graph flow 图表",
		icon: Workflow,
		...block(() => nodes.code_block.create({ info: "mermaid" }, schema.text("graph LR\n  A --> B"))),
	},
	{ id: "divider", label: "Divider", words: "hr line rule 分割线", icon: Minus, ...block(() => nodes.divider.create()) },
];

export function findItems(query: string): InsertItem[] {
	const words = query.toLowerCase();
	return INSERT_ITEMS.filter(
		(item) =>
			`${item.label} ${item.words}`
				.toLowerCase()
				.split(" ")
				.some((word) => word.startsWith(words)) || item.label.toLowerCase().includes(words),
	);
}

/** What a paragraph can be made; the others put something new in. */
export const STYLE_ITEMS = INSERT_ITEMS.filter((item) => !item.make && item.run !== "image");
export const BLOCK_ITEMS = INSERT_ITEMS.filter((item) => !STYLE_ITEMS.includes(item));

/** The style of the block the caret is in: the id of its item where there is one, and its name. */
export function styleOf(state: EditorState): { id?: string; label: string } {
	const { parent } = state.selection.$from;
	if (parent.type === nodes.heading) return { id: `h${parent.attrs.level}`, label: `Heading ${parent.attrs.level}` };
	if (parent.type === nodes.code_block) return { id: "code", label: "Code" };
	if (parent.type === nodes.math_block) return { label: "Formula" };
	const kind = listKind(state);
	if (kind) return { id: kind, label: kind === "task" ? "Task list" : kind === "ordered" ? "Numbered list" : "Bulleted list" };
	return { id: "text", label: "Text" };
}
