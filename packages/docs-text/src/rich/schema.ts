import { type DOMOutputSpec, type Mark, type MarkSpec, type Node, type NodeSpec, Schema } from "prosemirror-model";
import { parseDocumentHref, parseWikilink } from "../wikilink.ts";

/**
 * The rich view's document. Every node has a Markdown form, so the schema is also the list of what a text document can
 * hold. What it has no editable form for (HTML, footnotes, definitions, front matter) is a `raw_*` node with the source.
 */
const nodes = {
	doc: { content: "block+" },
	paragraph: { content: "inline*", group: "block", parseDOM: [{ tag: "p" }], toDOM: (): DOMOutputSpec => ["p", 0] },
	heading: {
		attrs: { level: { default: 1, validate: "number" } },
		content: "inline*",
		group: "block",
		defining: true,
		parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
		toDOM: (node): DOMOutputSpec => [`h${node.attrs.level}`, 0],
	},
	blockquote: {
		content: "block+",
		group: "block",
		defining: true,
		parseDOM: [{ tag: "blockquote" }],
		toDOM: (): DOMOutputSpec => ["blockquote", 0],
	},
	bullet_list: {
		attrs: { tight: { default: true }, marker: { default: "-" } },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ul" }],
		toDOM: (node): DOMOutputSpec => ["ul", node.attrs.tight ? { "data-tight": "" } : {}, 0],
	},
	ordered_list: {
		attrs: { start: { default: 1 }, tight: { default: true }, marker: { default: "." } },
		content: "list_item+",
		group: "block",
		parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ start: (dom as HTMLOListElement).start ?? 1 }) }],
		toDOM: (node): DOMOutputSpec => ["ol", { start: String(node.attrs.start), ...(node.attrs.tight ? { "data-tight": "" } : {}) }, 0],
	},
	list_item: {
		attrs: { checked: { default: null } },
		content: "block+",
		defining: true,
		parseDOM: [
			{
				tag: "li",
				getAttrs: (dom) => {
					const value = (dom as HTMLElement).getAttribute("data-checked");
					return { checked: value === null ? null : value === "true" };
				},
			},
		],
		toDOM: (node): DOMOutputSpec => ["li", node.attrs.checked === null ? {} : { "data-checked": String(node.attrs.checked) }, 0],
	},
	code_block: {
		attrs: { info: { default: "" } },
		content: "text*",
		marks: "",
		group: "block",
		code: true,
		defining: true,
		parseDOM: [
			{
				tag: "pre",
				preserveWhitespace: "full",
				getAttrs: (dom) => {
					const element = dom as HTMLElement;
					const language = /(?:^|\s)(?:language|lang|highlight-source)-([\w+#.-]+)/.exec(
						`${element.className} ${element.querySelector("code")?.className ?? ""} ${element.parentElement?.className ?? ""}`,
					);
					return { info: element.getAttribute("data-info") ?? language?.[1] ?? "" };
				},
			},
		],
		toDOM: (node): DOMOutputSpec => ["pre", { "data-info": node.attrs.info }, ["code", 0]],
	},
	math_block: {
		content: "text*",
		marks: "",
		group: "block",
		code: true,
		defining: true,
		parseDOM: [{ tag: "div[data-math-block]", preserveWhitespace: "full" }],
		toDOM: (): DOMOutputSpec => ["div", { "data-math-block": "" }, 0],
	},
	divider: { group: "block", parseDOM: [{ tag: "hr" }], toDOM: (): DOMOutputSpec => ["hr"] },
	table: {
		content: "table_row+",
		tableRole: "table",
		isolating: true,
		group: "block",
		parseDOM: [{ tag: "table" }],
		toDOM: (): DOMOutputSpec => ["table", ["tbody", 0]],
	},
	table_row: {
		content: "(table_cell | table_header)+",
		tableRole: "row",
		parseDOM: [{ tag: "tr" }],
		toDOM: (): DOMOutputSpec => ["tr", 0],
	},
	table_cell: cell("td", "cell"),
	table_header: cell("th", "header_cell"),
	raw_block: {
		attrs: { source: {}, kind: { default: "html" } },
		group: "block",
		atom: true,
		parseDOM: [
			{
				tag: "div[data-raw-block]",
				getAttrs: (dom) => ({
					source: (dom as HTMLElement).getAttribute("data-raw-block"),
					kind: (dom as HTMLElement).getAttribute("data-kind") ?? "html",
				}),
			},
		],
		toDOM: (node): DOMOutputSpec => ["div", { "data-raw-block": node.attrs.source, "data-kind": node.attrs.kind }, node.attrs.source],
	},
	text: { group: "inline" },
	hard_break: {
		attrs: { form: { default: "\\" } },
		inline: true,
		group: "inline",
		selectable: false,
		linebreakReplacement: true,
		parseDOM: [{ tag: "br" }],
		toDOM: (): DOMOutputSpec => ["br"],
	},
	image: {
		attrs: { src: {}, alt: { default: "" }, title: { default: null } },
		inline: true,
		group: "inline",
		draggable: true,
		parseDOM: [
			{
				tag: "img[src]",
				getAttrs: (dom) => {
					const image = dom as HTMLElement;
					return {
						src: image.getAttribute("data-src") ?? image.getAttribute("src"),
						alt: image.getAttribute("alt") ?? "",
						title: image.getAttribute("title"),
					};
				},
			},
		],
		toDOM: (node): DOMOutputSpec => ["img", { "data-src": node.attrs.src, src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }],
	},
	math_inline: {
		attrs: { tex: {}, display: { default: false } },
		inline: true,
		group: "inline",
		atom: true,
		parseDOM: [
			{
				tag: "span[data-tex]",
				getAttrs: (dom) => ({
					tex: (dom as HTMLElement).getAttribute("data-tex"),
					display: (dom as HTMLElement).hasAttribute("data-display"),
				}),
			},
		],
		toDOM: (node): DOMOutputSpec => [
			"span",
			{ "data-tex": node.attrs.tex, ...(node.attrs.display ? { "data-display": "" } : {}) },
			node.attrs.tex,
		],
	},
	raw_inline: {
		attrs: { source: {} },
		inline: true,
		group: "inline",
		atom: true,
		parseDOM: [{ tag: "span[data-raw]", getAttrs: (dom) => ({ source: (dom as HTMLElement).getAttribute("data-raw") }) }],
		toDOM: (node): DOMOutputSpec => ["span", { "data-raw": node.attrs.source }, node.attrs.source],
	},
	/** `[[Target#Heading|Alias]]`: a link to a document that nobody has chosen yet. `raw` is its source; the other attributes are read from it. */
	wikilink: {
		attrs: { target: {}, heading: { default: null }, alias: { default: null }, raw: {} },
		inline: true,
		group: "inline",
		atom: true,
		leafText: (node) => node.attrs.raw,
		parseDOM: [
			{
				tag: "span[data-wikilink]",
				getAttrs: (dom) => wikilinkAttrs((dom as HTMLElement).getAttribute("data-wikilink") ?? "") ?? false,
			},
		],
		toDOM: (node): DOMOutputSpec => ["span", { "data-wikilink": node.attrs.raw }, node.attrs.raw],
	},
} satisfies Record<string, NodeSpec>;

function wikilinkAttrs(raw: string): { target: string; heading: string | null; alias: string | null; raw: string } | null {
	const link = parseWikilink(raw);
	return link && { target: link.target, heading: link.heading ?? null, alias: link.alias ?? null, raw };
}

function cell(tag: "td" | "th", tableRole: string): NodeSpec {
	return {
		attrs: { align: { default: null }, colspan: { default: 1 }, rowspan: { default: 1 }, colwidth: { default: null } },
		content: "inline*",
		tableRole,
		isolating: true,
		parseDOM: [
			{
				tag,
				getAttrs: (dom) => {
					const align = (dom as HTMLElement).style.textAlign || (dom as HTMLElement).getAttribute("align");
					return { align: align === "left" || align === "center" || align === "right" ? align : null };
				},
			},
		],
		toDOM: (node): DOMOutputSpec => [tag, node.attrs.align ? { style: `text-align: ${node.attrs.align}` } : {}, 0],
	};
}

/** Outermost first: the order in which nested marks are written. */
const marks = {
	link: {
		/**
		 * `auto`: a bare URL the parser linked; its text is its source. `ref`: the label of a reference link. A link to a document
		 * has the `href` `doc:cloud:<id>`, and its element the id in `data-document`.
		 */
		attrs: { href: {}, title: { default: null }, auto: { default: false }, ref: { default: null } },
		inclusive: false,
		parseDOM: [
			{
				tag: "a[href]",
				getAttrs: (dom) => ({ href: (dom as HTMLElement).getAttribute("href"), title: (dom as HTMLElement).getAttribute("title") }),
			},
		],
		toDOM: (mark): DOMOutputSpec => {
			const document = parseDocumentHref(mark.attrs.href);
			const attrs = { href: mark.attrs.href, title: mark.attrs.title, rel: "noopener noreferrer" };
			return ["a", document ? { ...attrs, "data-document": document.id } : attrs, 0];
		},
	},
	strong: {
		parseDOM: [
			{ tag: "strong" },
			{ tag: "b", getAttrs: (dom) => ((dom as HTMLElement).style.fontWeight === "normal" ? false : null) },
			{ style: "font-weight", getAttrs: (value) => (/^(bold(er)?|[6-9]\d\d)$/.test(value as string) ? null : false) },
		],
		toDOM: (): DOMOutputSpec => ["strong", 0],
	},
	em: {
		parseDOM: [{ tag: "i" }, { tag: "em" }, { style: "font-style=italic" }],
		toDOM: (): DOMOutputSpec => ["em", 0],
	},
	strike: {
		parseDOM: [
			{ tag: "s" },
			{ tag: "del" },
			{ tag: "strike" },
			{ style: "text-decoration", getAttrs: (value) => (/line-through/.test(value as string) ? null : false) },
		],
		toDOM: (): DOMOutputSpec => ["s", 0],
	},
	code: { code: true, parseDOM: [{ tag: "code" }, { tag: "tt" }], toDOM: (): DOMOutputSpec => ["code", 0] },
} satisfies Record<string, MarkSpec>;

export const schema = new Schema<keyof typeof nodes, keyof typeof marks>({ nodes, marks });

/** The node of a whole `[[…]]`. */
export function wikilinkNode(raw: string, marks?: readonly Mark[]): Node {
	const attrs = wikilinkAttrs(raw);
	if (!attrs) throw new Error(`Not a wikilink: ${raw.slice(0, 200)}`);
	return schema.nodes.wikilink.create(attrs, null, marks);
}
