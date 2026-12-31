/**
 * The spelling of links between documents, without dependencies: the scanner, the Markdown grammar, and the rich view
 * all read it from here.
 */

/** `[[Target#Heading|Alias]]`: a link to a document by its title, before anybody has said which document that is. */
export interface Wikilink {
	target: string;
	heading?: string;
	alias?: string;
}

/** The most characters between the brackets. */
export const MAX_WIKILINK_CHARS = 1_000;

/**
 * Reads a whole `[[…]]`. The pipe may be escaped, as it has to be in a table. Null without a target, so also for
 * `[[#Heading]]`, and for `[[^1]]`, which is a footnote in brackets.
 */
export function parseWikilink(raw: string): Wikilink | null {
	if (!raw.startsWith("[[") || !raw.endsWith("]]") || raw.length < 5) return null;
	const body = raw.slice(2, -2);
	if (body.length > MAX_WIKILINK_CHARS || /[[\]\n\r]|\\$/.test(body)) return null;
	const pipe = /\\?\|/.exec(body);
	const place = pipe ? body.slice(0, pipe.index) : body;
	const hash = place.indexOf("#");
	const target = (hash === -1 ? place : place.slice(0, hash)).trim();
	if (target === "" || target.startsWith("^")) return null;
	const heading = hash === -1 ? "" : place.slice(hash + 1).trim();
	const alias = pipe
		? body
				.slice(pipe.index + pipe[0].length)
				.replaceAll("\\|", "|")
				.trim()
		: "";
	return { target, ...(heading && { heading }), ...(alias && { alias }) };
}

/**
 * The wikilink that starts at `at`. Before `(`, and before the label of a definition, the brackets are the text of an
 * ordinary link, as in `[[1]](https://…)` and `[[1]][ref]`.
 */
export function wikilinkAt(text: string, at: number): string | undefined {
	if (text[at] !== "[" || text[at + 1] !== "[") return undefined;
	let end = at + 2;
	const limit = Math.min(text.length, end + MAX_WIKILINK_CHARS + 1);
	for (; end < limit; end++) {
		const char = text[end];
		if (char === "[" || char === "]" || char === "\n" || char === "\r") break;
	}
	if (text[end] !== "]" || text[end + 1] !== "]") return undefined;
	if (text[end + 2] === "(" || isReferenceAt(text, end + 2)) return undefined;
	const raw = text.slice(at, end + 2);
	return parseWikilink(raw) ? raw : undefined;
}

/** The most characters of a label in CommonMark. */
export const MAX_LABEL_CHARS = 999;

/**
 * Whether `[label]` at `at` can only name a definition. Brackets that have a target of their own are the next link, as
 * in `[[A]][B](…)` and `[[A]][B][ref]`, and a label holds no brackets, as in `[[A]][[B]]`.
 */
function isReferenceAt(text: string, at: number): boolean {
	if (text[at] !== "[") return false;
	let isEmpty = true;
	for (let end = at + 1; end <= at + 1 + MAX_LABEL_CHARS && end < text.length; end++) {
		const char = text[end]!;
		if (char === "[" || char === "\n" || char === "\r") return false;
		if (char === "]") return !isEmpty && text[end + 1] !== "(" && (text[end + 1] !== "[" || text[end + 2] === "[");
		if (char !== " " && char !== "\t") isEmpty = false;
		if (char === "\\" && /[[\\\]]/.test(text[end + 1] ?? "")) end++;
	}
	return false;
}

/** Writes a wikilink. Undefined when it has no such form: brackets, a line ending, or no target. */
export function formatWikilink({ target, heading, alias }: Wikilink): string | undefined {
	const raw = `[[${target.trim()}${heading?.trim() ? `#${heading.trim()}` : ""}${alias?.trim() ? `|${alias.trim()}` : ""}]]`;
	const read = parseWikilink(raw);
	const same =
		read?.target === target.trim() && (read.heading ?? "") === (heading?.trim() ?? "") && (read.alias ?? "") === (alias?.trim() ?? "");
	return same ? raw : undefined;
}

const DOCUMENT_HREF = /^doc:cloud:(doc_[A-Za-z0-9_-]{22})(?:#(.*))?$/s;

/** The document that `doc:cloud:<id>` or `doc:cloud:<id>#<heading>` names; null for any other address. */
export function parseDocumentHref(href: string): { id: string; heading?: string } | null {
	const match = DOCUMENT_HREF.exec(href);
	if (!match) return null;
	let heading = match[2] ?? "";
	try {
		heading = decodeURIComponent(heading);
	} catch {
		// Typed by hand, with a percent sign that stands for itself.
	}
	heading = heading.trim();
	return { id: match[1]!, ...(heading && { heading }) };
}

/** Everything that would end or change a Markdown link target, also inside of a table, is percent-encoded; letters of any language stay. */
export function documentHref(id: string, heading?: string): string {
	const anchor = heading
		?.trim()
		.replace(/[\s%&<>()\\|`$]/g, (char) => (char === "(" ? "%28" : char === ")" ? "%29" : encodeURIComponent(char)));
	const href = `doc:cloud:${id}${anchor ? `#${anchor}` : ""}`;
	if (!DOCUMENT_HREF.test(href)) throw new Error(`Not a document id: ${id}`);
	return href;
}

/** A document that a link leads to, and the text to show for it. */
export interface DocumentTarget {
	id: string;
	title: string;
	heading?: string;
}

/** The text of a link to a document: one line, and never empty, because an empty link cannot be seen. */
export function documentLabel(title: string): string {
	return title.replace(/\s+/g, " ").trim() || "Untitled";
}

/** `[Title](doc:cloud:<id>#<heading>)` as Markdown source. */
export function formatDocumentLink({ id, title, heading }: DocumentTarget): string {
	return `[${documentLabel(title).replace(/[\\`*_[\]<$|~&]/g, "\\$&")}](${documentHref(id, heading)})`;
}
