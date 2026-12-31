import type { Nodes } from "mdast";
import { frontMatterOf } from "../../src/links.ts";
import { parse } from "../../src/parse.ts";
import { RichDocument, schema } from "../../src/rich/index.ts";
import { type DocumentLink, parseDocumentHref, parseWikilink } from "../../src/index.ts";

/** What a link is, without where it stands. */
export interface Target {
	to: string;
	heading?: string;
	alias?: string;
}

export function targetOf(link: DocumentLink): Target {
	return {
		to: link.targetDocId ?? `[[${link.targetTitle}]]`,
		...(link.heading && { heading: link.heading }),
		...(link.alias && { alias: link.alias }),
	};
}

/** The links that the Markdown grammar of the editor finds, with their offsets. */
export function grammarLinks(source: string): { to: string; at: [number, number] }[] {
	const start = frontMatterOf(source).length;
	const root = parse(source.slice(start));
	const targets = new Map<string, string>();
	const each = (node: Nodes, run: (node: Nodes) => void) => {
		run(node);
		if ("children" in node) for (const child of node.children) each(child, run);
	};
	each(root, (node) => {
		if (node.type === "definition" && !targets.has(node.identifier)) targets.set(node.identifier, node.url);
	});
	const found: { to: string; at: [number, number] }[] = [];
	each(root, (node) => {
		const at = (): [number, number] => [start + node.position!.start.offset!, start + node.position!.end.offset!];
		if (node.type === "wikilink") found.push({ to: `[[${parseWikilink(node.value)?.target}]]`, at: at() });
		if ((node.type !== "link" && node.type !== "linkReference") || node.children.length === 0) return;
		const document = parseDocumentHref(node.type === "link" ? node.url : (targets.get(node.identifier) ?? ""));
		if (document) found.push({ to: document.id, at: at() });
	});
	return found;
}

/** The links that the rich view shows: wikilink nodes, and text with the mark of a link to a document. */
export function richLinks(source: string): Target[] {
	const found: Target[] = [];
	let last: { href: string; target: Target; end: number } | undefined;
	RichDocument.parse(source).doc.descendants((node, pos) => {
		const href: string | undefined = node.marks.find((mark) => mark.type === schema.marks.link)?.attrs.href;
		const document = href === undefined ? null : parseDocumentHref(href);
		if (document && href !== undefined) {
			const text = node.isText ? (node.text ?? "") : (node.attrs.raw ?? "");
			if (last?.href === href && last.end === pos) {
				last.target.alias += text;
				last.end = pos + node.nodeSize;
			} else {
				last = {
					href,
					target: { to: document.id, ...(document.heading && { heading: document.heading }), alias: text },
					end: pos + node.nodeSize,
				};
				found.push(last.target);
			}
		}
		if (node.type !== schema.nodes.wikilink) return;
		const { target, heading, alias } = node.attrs;
		found.push({ to: `[[${target}]]`, ...(heading && { heading }), ...(alias && { alias }) });
	});
	return found;
}
