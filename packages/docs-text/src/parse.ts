import type { Definition, FootnoteDefinition, Nodes, Root, RootContent } from "mdast";
import { type Extension as FromMarkdownExtension, fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";
import { gfmAutolinkLiteral } from "micromark-extension-gfm-autolink-literal";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { math } from "micromark-extension-math";
import type { Extension } from "micromark-util-types";
import { mathTextExtension } from "./math-text.ts";
import { tableExtension, wikilinkExtension, wikilinkFromMarkdown } from "./wikilink-syntax.ts";

/**
 * The one Markdown dialect of text documents: CommonMark and GFM, `$` math, and emphasis that also closes next to
 * Chinese punctuation (`**注意：**请` is bold). `~x~` stays text, because Chinese ranges are written `5~10`.
 * `[[Title]]` is a link to another document.
 */
const syntax: Extension[] = [
	gfmAutolinkLiteral(),
	gfmFootnote(),
	tableExtension(),
	gfmTaskListItem(),
	cjkFriendlyExtension(),
	gfmStrikethroughCjkFriendly({ singleTilde: false }),
	{ flow: math().flow },
	mathTextExtension,
	wikilinkExtension,
];

/** Without tree transforms: those create nodes that have no position in the source. */
function withoutTransforms(extensions: FromMarkdownExtension[]): FromMarkdownExtension[] {
	return extensions.map(({ transforms: _transforms, ...rest }) => rest);
}
const tree: FromMarkdownExtension[] = withoutTransforms([...(gfmFromMarkdown() as FromMarkdownExtension[]), mathFromMarkdown(), wikilinkFromMarkdown]);

/** Closes whatever a prelude opened, so that the text after it starts at the top level. */
const PRELUDE_END = "\n\n<!-- -->\n\n";

export interface Refs {
	/** Link targets by normalized identifier. */
	definitions: Map<string, { url: string; title: string | null }>;
	/** Source that defines the same identifiers, put in front of a part of the document before it is parsed alone. */
	prelude: string;
}

export const NO_REFS: Refs = { definitions: new Map(), prelude: "" };

/** Parses one part of a document that starts at a top-level block. Offsets are relative to `source`. */
export function parsePart(source: string, refs: Refs = NO_REFS): RootContent[] {
	if (refs.prelude === "") return parse(source).children;
	const lead = refs.prelude + PRELUDE_END;
	const children = parse(lead + source).children.filter((node) => offsetOf(node.position?.start.offset) >= lead.length);
	const shift = (node: Nodes) => {
		if (node.position) {
			node.position.start.offset = offsetOf(node.position.start.offset) - lead.length;
			node.position.end.offset = offsetOf(node.position.end.offset) - lead.length;
		}
		if ("children" in node) for (const child of node.children) shift(child);
	};
	for (const child of children) shift(child);
	return children;
}

export function parse(source: string): Root {
	return fromMarkdown(source, { extensions: syntax, mdastExtensions: tree });
}

function offsetOf(offset: number | undefined): number {
	if (offset === undefined) throw new Error("Markdown node without a source offset");
	return offset;
}

export function span(node: Nodes): { from: number; to: number } {
	return { from: offsetOf(node.position?.start.offset), to: offsetOf(node.position?.end.offset) };
}

/** Every link and footnote definition, at any depth; the first of a name wins, as in CommonMark. */
export function collectRefs(nodes: readonly RootContent[]): Refs {
	const definitions: Refs["definitions"] = new Map();
	const lines: string[] = [];
	const footnotes = new Set<string>();
	const visit = (node: Nodes) => {
		if (node.type === "definition") {
			const { identifier, label, url, title } = node as Definition;
			if (!definitions.has(identifier)) {
				definitions.set(identifier, { url, title: title ?? null });
				lines.push(`[${label ?? identifier}]: <x>`);
			}
		} else if (node.type === "footnoteDefinition") {
			const { identifier, label } = node as FootnoteDefinition;
			if (!footnotes.has(identifier)) {
				footnotes.add(identifier);
				lines.push(`[^${label ?? identifier}]: x`);
			}
		}
		if ("children" in node) for (const child of node.children) visit(child);
	};
	for (const node of nodes) visit(node);
	return { definitions, prelude: lines.join("\n\n") };
}

export function hasDefinitions(node: Nodes): boolean {
	if (node.type === "definition" || node.type === "footnoteDefinition") return true;
	return "children" in node && node.children.some((child) => hasDefinitions(child));
}
