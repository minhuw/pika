/** Links between documents in the views of a text: what was pressed, and how a title becomes a link by id. */
import {
	type DocumentTarget,
	extractDocumentLinks,
	formatDocumentLink,
	parseDocumentHref,
	parseWikilink,
	sourceOf,
	type Wikilink,
	writeSource,
} from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import type { Node } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import * as Y from "yjs";
import type { DocumentLinking } from "../../library";

/** What `[[Target#Heading|Alias]]` reads as. */
export const wikilinkWords = ({ attrs }: Node): string =>
	attrs.alias ?? (attrs.heading ? `${attrs.target} › ${attrs.heading}` : attrs.target);

/** Words for a selection: a formula, a picture, and the like is a space, as between two words. */
export const shownWords = (node: Node): string => (node.type.name === "wikilink" ? wikilinkWords(node) : " ");

export interface HeldWikilink {
	at: number;
	/** As the source has it: in a table the bar is escaped there, and not in the node. */
	raw: string;
}

/**
 * The wikilink at an offset of the source, found again after edits of anybody. Undefined once it is gone, says something else, or is no
 * link any more: the same letters can stand in code by now, or behind a backslash.
 */
export function holdWikilink(doc: Y.Doc, from: number): () => HeldWikilink | undefined {
	const text = sourceOf(doc);
	const raw = /^\[\[[^[\]\n]+\]\]/.exec(text.toString().slice(from))?.[0];
	const place = Y.createRelativePositionFromTypeIndex(text, from);
	return () => {
		const at = Y.createAbsolutePositionFromRelativePosition(place, doc)?.index;
		if (raw === undefined || at === undefined) return undefined;
		const isLink = extractDocumentLinks(text.toString()).some((link) => link.kind === "unresolved" && link.from === at && link.raw === raw);
		return isLink ? { at, raw } : undefined;
	};
}

/** Writes `[Title](doc:cloud:<id>)` over a wikilink in the source, for the views that are no rich editor. Its alias and heading stay. */
export function writeResolved(session: DocumentSession, { at, raw }: HeldWikilink, target: DocumentTarget): void {
	const link = parseWikilink(raw);
	if (!link) return;
	const text = formatDocumentLink({ id: target.id, title: link.alias ?? target.title, ...(link.heading && { heading: link.heading }) });
	session.doc.transact(() => writeSource(session.doc, at, at + raw.length, text), session.localOrigin);
}

/**
 * For the events `click` and `auxclick` of a view. The browser never follows an address of the page itself: in a view that cannot be
 * edited it would leave the app. True when the click was for a link to a document.
 */
export function pressLink(
	view: EditorView,
	event: MouseEvent,
	links: DocumentLinking | undefined,
	follow: (pos: number, node: Node) => void,
): boolean {
	const { target } = event;
	const at = target instanceof Element ? target : null;
	const anchor = at?.closest("a[href]");
	if (anchor) event.preventDefault();
	if (!links || event.button !== 0 || event.shiftKey || event.altKey) return false;
	const wikilink = at?.closest("[data-wikilink]");
	if (wikilink) {
		const pos = view.posAtDOM(wikilink, 0);
		const node = view.state.doc.nodeAt(pos);
		if (node?.type.name !== "wikilink") return false;
		follow(pos, node);
		return true;
	}
	const document = parseDocumentHref(anchor?.getAttribute("href") ?? "");
	// Not at the end of a drag that selected words of the link.
	if (!document || view.dom.ownerDocument.getSelection()?.isCollapsed === false) return false;
	links.open(document.id);
	return true;
}

/** The link to a document at an offset of the source. */
export const linkAt = (source: string, offset: number) =>
	extractDocumentLinks(source).find(({ from, to }) => from <= offset && offset <= to);

/** `[[` and the letters behind it, directly before the caret. */
const OPEN_BRACKETS = /\[\[([^[\]\n]*)$/;
export const typedLink = (before: string): string | undefined => OPEN_BRACKETS.exec(before)?.[1];

/** Whether brackets at this offset of the source would be a link, and not code. */
export const canLinkAt = (source: string, from: number, to: number): boolean =>
	extractDocumentLinks(`${source.slice(0, from)}[[x]]${source.slice(to)}`).some((link) => link.from === from);

/** What was typed behind `[[` as a link. Undefined as long as it has no title. */
export const linkOf = (query: string): Wikilink | undefined => parseWikilink(`[[${query}]]`) ?? undefined;
