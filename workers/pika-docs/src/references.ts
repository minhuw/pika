/** What a text document tells the library about its links and tags. */
import { type DocumentLink, extractDocumentReferences, hashExtractedLinks, MAX_LINK_HEADING_CHARS, MAX_SNIPPET_CHARS } from "@pika/docs-text/links";
import { DOCUMENT_LIMITS as LIMITS } from "@pika/documents";

export interface StoredLink {
	/** Of a link by id. */
	targetId?: string;
	/** The title that a link by title names, or the text that a link by id shows. */
	title?: string;
	heading?: string;
	snippet: string;
}
export interface References {
	links: StoredLink[];
	tags: string[];
	refsHash: string;
}

/** One more than a title can have, so that one cut here is never taken for the title of a document. */
const MAX_TITLE_CHARS = LIMITS.titleChars + 1;
const MAX_TAG_CHARS = 100;

const oneLine = (text: string, limit: number) =>
	text
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, limit)
		.replace(/[\ud800-\udbff]$/, "");

/** Short in every part, and without the source of the link. */
function bounded({ kind, targetDocId, targetTitle, heading, alias, snippet }: DocumentLink): DocumentLink {
	const place = {
		...(heading && { heading: oneLine(heading, MAX_LINK_HEADING_CHARS) }),
		raw: "",
		from: 0,
		to: 0,
		snippet: oneLine(snippet, MAX_SNIPPET_CHARS),
	};
	// The alias of a link by title is part of its snippet already.
	return kind === "resolved"
		? { kind, targetDocId, ...(alias && { alias: oneLine(alias, MAX_TITLE_CHARS) }), ...place }
		: { kind, targetTitle: oneLine(targetTitle, MAX_TITLE_CHARS), ...place };
}

const stored = ({ targetDocId, targetTitle, alias, heading, snippet }: DocumentLink): StoredLink => {
	const title = targetTitle ?? alias;
	return { ...(targetDocId !== undefined && { targetId: targetDocId }), ...(title && { title }), ...(heading && { heading }), snippet };
};

/** The hash is of what is stored, after everything was cut. */
export function referencesOf(markdown: string): References {
	const found = extractDocumentReferences(markdown, LIMITS.linksPerDocument);
	const links = found.links.map(bounded);
	const tags = found.tags.filter((tag) => tag.length <= MAX_TAG_CHARS).slice(0, LIMITS.tagsPerDocument);
	return { links: links.map(stored), tags, refsHash: hashExtractedLinks(links, tags) };
}
