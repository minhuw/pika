import type { Mark, Node } from "prosemirror-model";
import type { Transform } from "prosemirror-transform";
import { type DocumentTarget, documentHref, documentLabel, formatWikilink, type Wikilink } from "../wikilink.ts";
import { schema, wikilinkNode } from "./schema.ts";

/** The mark of a link to a document. */
export function documentLinkMark(id: string, heading?: string): Mark {
	return schema.marks.link.create({ href: documentHref(id, heading) });
}

function documentText({ id, title, heading }: DocumentTarget, marks: readonly Mark[]): Node {
	return schema.text(documentLabel(title), documentLinkMark(id, heading).addToSet(marks));
}

/** The marks for a link at a place: those around it, except code and another link. Undefined where no link can be. */
function marksAt(doc: Node, from: number, to: number): readonly Mark[] | undefined {
	const $from = doc.resolve(from);
	if (!$from.parent.isTextblock || $from.parent.type.spec.code || !$from.sameParent(doc.resolve(to))) return undefined;
	const marks = (from < to ? $from.marksAcross(doc.resolve(to)) : null) ?? $from.marks();
	return marks.filter((mark) => mark.type !== schema.marks.link && mark.type !== schema.marks.code);
}

/**
 * Turns the wikilink at `pos` into `[Title](doc:cloud:<id>)`. Its alias and heading stay unless the target names a
 * heading. Undefined when no wikilink is at `pos`, as after an edit of somebody else.
 */
export function resolveWikilink<T extends Transform>(tr: T, pos: number, target: DocumentTarget): T | undefined {
	const node = pos >= 0 && pos < tr.doc.content.size ? tr.doc.nodeAt(pos) : null;
	if (node?.type !== schema.nodes.wikilink) return undefined;
	const { alias, heading } = node.attrs as { alias: string | null; heading: string | null };
	const text = documentText({ id: target.id, title: alias ?? target.title, heading: target.heading ?? heading ?? undefined }, node.marks);
	return tr.replaceWith(pos, pos + node.nodeSize, text) as T;
}

/** Puts `[Title](doc:cloud:<id>)` in the place of `from..to`, such as `[[` and the letters behind it. Undefined in code. */
export function insertDocumentLink<T extends Transform>(tr: T, from: number, to: number, target: DocumentTarget): T | undefined {
	const marks = marksAt(tr.doc, from, to);
	return marks && (tr.replaceWith(from, to, documentText(target, marks)) as T);
}

/** Puts `[[Target#Heading|Alias]]` in the place of `from..to`. Undefined in code, and for a title that has no such form. */
export function insertWikilink<T extends Transform>(tr: T, from: number, to: number, link: Wikilink): T | undefined {
	const marks = marksAt(tr.doc, from, to);
	const raw = formatWikilink(link);
	return marks && raw !== undefined ? (tr.replaceWith(from, to, wikilinkNode(raw, marks)) as T) : undefined;
}
