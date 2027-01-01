/**
 * Finds the links to other documents, and the tags, in Markdown. It reads blocks and inline syntax just far enough to
 * tell a link from code, math, HTML, front matter, and escaped brackets, in one pass and without a syntax tree, because
 * a whole library is scanned. No dependencies, so the document service, the node, and the web app can share it. What it
 * finds has to be what `parse.ts` finds; `tests/link-parity.test.ts` compares the two.
 */
import { hashText } from "./hash.ts";
import { parseDocumentHref, parseWikilink, wikilinkAt } from "./wikilink.ts";

interface LinkPlace {
	/** The part behind `#`, or its first `MAX_LINK_HEADING_CHARS` characters. */
	heading?: string;
	/** The text shown for the link. */
	alias?: string;
	/** The source of the link: `markdown.slice(from, to)`, in UTF-16 units. */
	raw: string;
	from: number;
	to: number;
	/** The line around the link, for a list of backlinks: one line, at most `MAX_SNIPPET_CHARS` long. */
	snippet: string;
}
/** `[Label](doc:cloud:<id>#<heading>)`. */
export interface ResolvedDocumentLink extends LinkPlace {
	kind: "resolved";
	targetDocId: string;
	targetTitle?: undefined;
}
/** `[[Title#Heading|Alias]]`. */
export interface UnresolvedDocumentLink extends LinkPlace {
	kind: "unresolved";
	targetTitle: string;
	targetDocId?: undefined;
}
export type DocumentLink = ResolvedDocumentLink | UnresolvedDocumentLink;

export interface DocumentReferences {
	/** In the order of the text. */
	links: DocumentLink[];
	/** Lower case, each once, in the order in which they first occur. */
	tags: string[];
}

export const MAX_SNIPPET_CHARS = 160;
/** The target of a definition can be as long as the document, and any number of links can name it. */
export const MAX_LINK_HEADING_CHARS = 120;

const FRONT_MATTER = /^---[ \t]*\r?\n(?:[\w-]+[ \t]*:[\s\S]*?\r?\n)?---[ \t]*(?=\r?\n|$)/;
/**
 * Empty lines and comments come before the first property. A rule with a heading below it begins the same way, so here
 * every line up to the end has to be one that a list of properties can have.
 */
const LATE_FRONT_MATTER =
	/^---[ \t]*\r?\n(?:[ \t]*(?:#.*)?\r?\n)+[\w-]+[ \t]*:(?=\s).*\r?\n(?:(?!---[ \t]*(?:\r?\n|$))(?:[ \t#\-\]}].*|(?=[^\r\n]*:[ \t\r\n])[^\s#\-\]}].*)?\r?\n)*---[ \t]*(?=\r?\n|$)/;

/** The front matter of a text, for the rich view as well: only at its very start, and only when it reads like a list of properties. Empty without one. */
export function frontMatterOf(markdown: string): string {
	return (FRONT_MATTER.exec(markdown) ?? LATE_FRONT_MATTER.exec(markdown))?.[0] ?? "";
}

export function extractDocumentLinks(markdown: string): DocumentLink[] {
	return extractDocumentReferences(markdown).links;
}

export function extractDocumentTags(markdown: string): string[] {
	return extractDocumentReferences(markdown).tags;
}

/** Links and tags in one pass. Of more than `maxLinks` links, the first ones in the text are given. */
export function extractDocumentReferences(markdown: string, maxLinks = Number.POSITIVE_INFINITY): DocumentReferences {
	const front = frontMatterOf(markdown);
	const tags = new Set(frontMatterTags(front));
	const links: DocumentLink[] = [];
	const { runs, definitions, footnotes } = readBlocks(markdown, front.length);
	const targets: Targets = new Map();
	for (const run of runs) {
		if (!/[[#]|<doc:/.test(run.text)) continue;
		const found = scanInline(run.text, definitions, footnotes, targets);
		for (const link of found.links.slice(0, maxLinks - links.length)) links.push(locate(markdown, run, link));
		for (const { tag } of found.tags) tags.add(tag);
	}
	return { links, tags: [...tags] };
}

/**
 * A name for everything that is stored about the links and tags of a document. It stays the same when other text changes,
 * when links move, and when they are only written differently; it changes with a snippet, which is stored too.
 */
export function hashExtractedLinks(links: readonly DocumentLink[], tags: readonly string[] = []): string {
	const rows = links.map((link) =>
		JSON.stringify([link.kind, link.targetDocId ?? link.targetTitle, link.heading ?? "", link.alias ?? "", link.snippet]),
	);
	return hashText(JSON.stringify([rows.sort(), [...new Set(tags)].sort()]));
}

// Blocks

/** Text that inline syntax can span: a paragraph, a heading, or a table cell, without what containers put in front of its lines. */
interface Run {
	text: string;
	lines: Line[];
}
interface Line {
	/** Where the line begins in the text of the run, and in the source. */
	at: number;
	source: number;
	/** The whole line in the source, for the snippet. */
	from: number;
	to: number;
}

interface Container {
	quote: boolean;
	/** The columns that a line needs to stay in a list item or footnote. */
	width: number;
	/** The marker of a list. */
	marker: string;
	/** Nothing is behind the marker yet: after a second empty line the item is over. */
	empty: boolean;
}

type Leaf =
	| { type: "paragraph"; lines: { from: number; to: number }[] }
	/** Lines up to the one that `isEnd` accepts, or up to an empty one. */
	| { type: "opaque"; isEnd?: (line: string) => boolean; untilBlank?: boolean }
	| { type: "table" };

const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_MARKER = /^(?:[-*+]|(\d{1,9})([.)]))(?=[ \t]|$)/;
const FOOTNOTE = /^\[\^((?:\\[[\\\]]|[^\\[\]\s]|\\(?![[\\\]]))+)\]:[ \t]*/;
const DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const HTML_BLOCK =
	/^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:\s|\/?>|$)/i;
const ATTRIBUTE = "\\s+[A-Za-z_:][\\w.:-]*(?:\\s*=\\s*(?:[^\\s\"'=<>`]+|'[^']*'|\"[^\"]*\"))?";
const TAG = `<(?:[A-Za-z][A-Za-z0-9-]*(?:${ATTRIBUTE})*\\s*\\/?|\\/[A-Za-z][A-Za-z0-9-]*\\s*)>`;
const HTML_LINE = new RegExp(`^${TAG}[ \\t]*$`);

function readBlocks(source: string, start: number) {
	const runs: Run[] = [];
	const definitions = new Map<string, string>();
	const footnotes = new Set<string>();
	const containers: Container[] = [];
	let leaf: Leaf | undefined;

	let pos = start;
	let end = start;
	let column = 0;
	/** Columns of a tab that are left when a container took only a part of it. */
	let rest = 0;

	const indent = () => {
		let width = rest;
		for (let at = pos; at < end; at++) {
			if (source[at] === " ") width++;
			else if (source[at] === "\t") width += 4 - ((column + width) % 4);
			else break;
		}
		return width;
	};
	const textStart = () => {
		let at = pos;
		while (at < end && (source[at] === " " || source[at] === "\t")) at++;
		return at;
	};
	const isBlank = () => textStart() === end;
	const skip = (columns: number) => {
		let left = columns;
		while (left > 0) {
			if (rest === 0) {
				if (pos >= end) return;
				rest = source[pos] === "\t" ? 4 - (column % 4) : 1;
				pos++;
			}
			const step = Math.min(rest, left);
			rest -= step;
			left -= step;
			column += step;
		}
	};
	const closeLeaf = () => {
		if (leaf?.type === "paragraph") paragraph(leaf.lines);
		leaf = undefined;
	};
	const paragraph = (lines: readonly { from: number; to: number }[]) => {
		let text = lines.map((line) => source.slice(line.from, line.to)).join("\n");
		let from = 0;
		while (text[from] === "[") {
			const definition = readDefinition(text, from);
			if (!definition) break;
			if (!definitions.has(definition.label)) definitions.set(definition.label, definition.href);
			from = definition.end + 1;
		}
		if (from >= text.length) return;
		text = text.slice(from);
		const placed: Line[] = [];
		let at = -from;
		for (const line of lines) {
			if (at >= 0) placed.push({ at, source: line.from, from: line.from, to: line.to });
			at += line.to - line.from + 1;
		}
		runs.push({ text, lines: placed });
	};
	const row = (from: number, to: number) => {
		for (const cell of cellsOf(source.slice(from, to)).cells) {
			runs.push({ text: source.slice(from + cell.from, from + cell.to), lines: [{ at: 0, source: from + cell.from, from, to }] });
		}
	};
	/** Turns the last line of the paragraph into the head of a table when this line says so. */
	const startsTable = (line: string) => {
		if (leaf?.type !== "paragraph" || !/[|:]/.test(line) || !DELIMITER_ROW.test(line)) return false;
		const head = leaf.lines[leaf.lines.length - 1]!;
		if (cellsOf(source.slice(head.from, head.to)).count !== (line.match(/-+/g)?.length ?? 0)) return false;
		leaf.lines.pop();
		closeLeaf();
		row(head.from, head.to);
		leaf = { type: "table" };
		return true;
	};

	const LINE_END = /\r\n?|\n/g;
	LINE_END.lastIndex = start;
	for (let next = start; next < source.length; ) {
		const ending = LINE_END.exec(source);
		pos = next;
		end = ending ? ending.index : source.length;
		next = ending ? LINE_END.lastIndex : source.length;
		column = 0;
		rest = 0;

		let matched = 0;
		for (; matched < containers.length; matched++) {
			const container = containers[matched]!;
			const width = indent();
			if (container.quote) {
				if (width > 3 || source[textStart()] !== ">") break;
				skip(width + 1);
				if (indent() > 0) skip(1);
			} else if (isBlank()) {
				if (container.empty) break;
				skip(Math.min(width, container.width));
			} else if (width >= container.width) {
				skip(container.width);
			} else break;
		}
		for (const container of containers) container.empty = false;
		const isLazy = matched < containers.length;
		const leave = () => {
			if (containers.length > matched) {
				closeLeaf();
				containers.length = matched;
			}
		};

		if (leaf?.type === "opaque" && !isLazy) {
			const line = source.slice(pos, end);
			if (leaf.untilBlank ? isBlank() : leaf.isEnd?.(line)) leaf = undefined;
			continue;
		}
		if (isBlank()) {
			leave();
			closeLeaf();
			continue;
		}

		let isPlaced = false;
		while (!isPlaced) {
			const interrupts = leaf?.type === "paragraph" && containers.length === matched;
			const width = indent();
			if (width > 3) {
				if (leaf?.type === "paragraph") break;
				leave();
				closeLeaf();
				isPlaced = true;
				break;
			}
			const textFrom = textStart();
			const char = source[textFrom]!;
			if (!/[>#`~$<=\-*+_\d[|:]/.test(char)) break;
			const line = source.slice(textFrom, end);
			const place = (opened?: Leaf) => {
				leave();
				closeLeaf();
				leaf = opened;
				isPlaced = true;
			};
			const enter = (container: Omit<Container, "empty">) => {
				leave();
				closeLeaf();
				containers.push({ ...container, empty: !container.quote && container.marker !== "[^" && isBlank() });
				matched = containers.length;
			};
			if (char === ">") {
				leave();
				skip(width + 1);
				if (indent() > 0) skip(1);
				enter({ quote: true, width: 0, marker: ">" });
				if (isBlank()) isPlaced = true;
				continue;
			}
			const footnote = char === "[" ? FOOTNOTE.exec(line) : null;
			if (footnote) {
				leave();
				footnotes.add(normalizeLabel(footnote[1]!));
				skip(width);
				skip(footnote[0].trimEnd().length);
				skip(indent());
				enter({ quote: false, width: 4, marker: "[^" });
				if (isBlank()) isPlaced = true;
				continue;
			}
			if (interrupts && !isLazy && /^(?:=+|-+)[ \t]*$/.test(line)) {
				place();
				break;
			}
			if (THEMATIC_BREAK.test(line)) {
				place();
				break;
			}
			const marker = LIST_MARKER.exec(line);
			if (marker && !(interrupts && (line.trimEnd() === marker[0] || (marker[1] !== undefined && marker[1] !== "1")))) {
				leave();
				skip(width + marker[0].length);
				const gap = indent();
				const isEmpty = isBlank();
				const taken = isEmpty || gap > 4 ? 1 : gap;
				if (!isEmpty) skip(taken);
				enter({ quote: false, width: width + marker[0].length + taken, marker: marker[2] ?? marker[0] });
				if (isEmpty) isPlaced = true;
				continue;
			}
			if (interrupts && !isLazy && startsTable(line)) {
				isPlaced = true;
				break;
			}
			if (/^#{1,6}(?:[ \t]|$)/.test(line)) {
				place();
				const from = textFrom + (/^#+[ \t]*/.exec(line)?.[0].length ?? 0);
				if (from < end) runs.push({ text: source.slice(from, end), lines: [{ at: 0, source: from, from, to: end }] });
				break;
			}
			const fence = /^(?:(`{3,})[^`]*|(~{3,}).*|(\${2,})[^$]*)$/.exec(line);
			if (fence) {
				const open = fence[1] ?? fence[2] ?? fence[3]!;
				const close = new RegExp(`^ {0,3}\\${open[0]}{${open.length},}[ \\t]*$`);
				place({ type: "opaque", isEnd: (text) => close.test(text) });
				break;
			}
			const html = char === "<" ? htmlBlock(line, interrupts || (leaf?.type === "paragraph" && !isLazy)) : undefined;
			if (html) {
				place(html.isEnd?.(line) ? undefined : html);
				break;
			}
			break;
		}
		if (isPlaced) continue;

		const width = indent();
		skip(width);
		if (leaf?.type === "paragraph") {
			leaf.lines.push({ from: pos, to: end });
			continue;
		}
		if (leaf?.type === "table" && !isLazy) {
			row(pos, end);
			continue;
		}
		leave();
		closeLeaf();
		leaf = { type: "paragraph", lines: [{ from: pos, to: end }] };
	}
	closeLeaf();
	return { runs, definitions, footnotes };
}

function htmlBlock(line: string, interrupts: boolean): (Leaf & { type: "opaque" }) | undefined {
	const until = (ending: RegExp): Leaf & { type: "opaque" } => ({ type: "opaque", isEnd: (text) => ending.test(text) });
	if (/^<(?:script|pre|style|textarea)(?:\s|>|$)/i.test(line)) return until(/<\/(?:script|pre|style|textarea)>/i);
	if (line.startsWith("<!--")) return until(/-->/);
	if (line.startsWith("<?")) return until(/\?>/);
	if (line.startsWith("<![CDATA[")) return until(/\]\]>/);
	if (/^<![A-Za-z]/.test(line)) return until(/>/);
	if (HTML_BLOCK.test(line) || (!interrupts && HTML_LINE.test(line))) return { type: "opaque", untilBlank: true };
	return undefined;
}

/** The cells of a table row. The pipe of a wikilink does not end one. `count` is what the row counts for as a head. */
function cellsOf(row: string): { cells: { from: number; to: number }[]; count: number } {
	const cells: { from: number; to: number }[] = [];
	let count = 0;
	let from = 0;
	let isNew = !/^[ \t]*\|/.test(row);
	for (let at = 0; at < row.length; at++) {
		const char = row[at]!;
		if (char === " " || char === "\t") continue;
		if (isNew) count++;
		isNew = false;
		if (char === "|") {
			if (at > from) cells.push({ from, to: at });
			from = at + 1;
			isNew = true;
		} else if (char === "\\") at++;
		else if (char === "[" && row[at - 1] !== "!") at += (wikilinkAt(row, at)?.length ?? 1) - 1;
	}
	if (from < row.length) cells.push({ from, to: row.length });
	return { cells, count };
}

const LABEL = /\[((?:\\[[\\\]]|[^\\[\]]|\\(?![[\\\]])){1,999})\]/y;
const LITERAL_DESTINATION = /<((?:\\[<>\\]|[^<>\n\\]|\\(?![<>\\]))*)>/y;
const TITLE = /"(?:\\["\\]|[^"\\]|\\(?!["\\]))*"|'(?:\\['\\]|[^'\\]|\\(?!['\\]))*'|\((?:\\[()\\]|[^)\\]|\\(?![()\\]))*\)/y;
const SPACES = /[ \t\n]*/y;

function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
	pattern.lastIndex = at;
	return pattern.exec(text);
}

function normalizeLabel(label: string): string {
	return label
		.replace(/[\t\n\r ]+/g, " ")
		.trim()
		.toLowerCase()
		.toUpperCase();
}

/** The target of a link or definition: its source, and where it ends. */
function readDestination(text: string, at: number, depth: number): { href: string; end: number } | undefined {
	if (text[at] === "<") {
		const literal = matchAt(LITERAL_DESTINATION, text, at);
		return literal ? { href: literal[1]!, end: at + literal[0].length } : undefined;
	}
	let open = 0;
	let end = at;
	for (; end < text.length; end++) {
		const code = text.charCodeAt(end);
		if (code <= 32 || code === 127) break;
		if (code === 92 && /[()\\]/.test(text[end + 1] ?? "")) end++;
		else if (code === 40 && ++open > depth) return undefined;
		else if (code === 41 && --open < 0) break;
	}
	return end === at || open > 0 ? undefined : { href: text.slice(at, end), end };
}

function readDefinition(text: string, at: number): { label: string; href: string; end: number } | undefined {
	const label = matchAt(LABEL, text, at);
	if (!label || label[1]!.trim() === "" || text[at + label[0].length] !== ":") return undefined;
	const from = afterSpaces(text, at + label[0].length + 1);
	const target = readDestination(text, from, Number.POSITIVE_INFINITY);
	if (!target) return undefined;
	const lineEnd = (from: number) => {
		const end = from + (/^[ \t]*/.exec(text.slice(from, from + 1_000))?.[0].length ?? 0);
		return end === text.length || text[end] === "\n" ? end : undefined;
	};
	const titleAt = afterSpaces(text, target.end);
	const title = titleAt > target.end ? matchAt(TITLE, text, titleAt) : null;
	const end = (title ? lineEnd(titleAt + title[0].length) : undefined) ?? lineEnd(target.end);
	return end === undefined ? undefined : { label: normalizeLabel(label[1]!), href: target.href, end };
}

function afterSpaces(text: string, at: number): number {
	return at + (matchAt(SPACES, text, at)?.[0].length ?? 0);
}

// Inline

interface Found {
	link: { kind: "resolved"; id: string } | { kind: "unresolved"; title: string };
	heading?: string;
	alias?: string;
	from: number;
	to: number;
}

const AUTOLINK = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/y;
const MAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+(?<=[A-Za-z])(?![\w-])/y;
const HTML_TAG = new RegExp(TAG, "y");
const TAG_NAME = /#((?:[\p{L}\p{M}\p{N}\p{Extended_Pictographic}_\-/]|\u200d)+)/uy;
const BEFORE_TAG = /[\s({"'“‘（【「『《〈,;:，；：、。！？!?*~>|—–]/;
const PUNCTUATION = /[!-/:-@[-`{-~]/;

const headingStart = (heading: string) => heading.slice(0, MAX_LINK_HEADING_CHARS).replace(/[\ud800-\udbff]$/, "");

/** What each address leads to, so that one that many links share is read once. */
type Targets = Map<string, ReturnType<typeof parseDocumentHref>>;

function targetOf(href: string, targets: Targets): ReturnType<typeof parseDocumentHref> {
	let target = targets.get(href);
	if (target === undefined) {
		target = parseDocumentHref(decodeText(href));
		if (target?.heading) target.heading = headingStart(target.heading);
		targets.set(href, target);
	}
	return target;
}

/** Finds links and tags as CommonMark finds links: what binds tighter than brackets is skipped, and brackets are matched on a stack. */
function scanInline(text: string, definitions: ReadonlyMap<string, string>, footnotes: ReadonlySet<string>, targets: Targets) {
	const links: Found[] = [];
	const tags: { tag: string }[] = [];
	const openers: { at: number; isImage: boolean; isInactive: boolean; links: number; tags: number }[] = [];
	const code = new CodeSpans(text);
	const missing = new Set<string>();
	const resolve = (href: string, from: number, to: number, label: string) => {
		const target = /doc/.test(href.slice(0, 200)) ? targetOf(href, targets) : null;
		if (!target) return;
		const alias = plain(label);
		links.push({
			link: { kind: "resolved", id: target.id },
			...(target.heading && { heading: target.heading }),
			...(alias && { alias }),
			from,
			to,
		});
	};
	const next = /[\\`<$[\]!#@]|https?:\/\/|www\./gi;
	for (let at = 0; at < text.length; ) {
		next.lastIndex = at;
		const match = next.exec(text);
		if (!match) break;
		const start = at;
		at = match.index;
		const char = match[0];
		switch (char) {
			case "@":
				at = openers.length > 0 ? at + 1 : skipMail(text, start, at);
				continue;
			case "\\":
				at += PUNCTUATION.test(text[at + 1] ?? "") ? 2 : 1;
				continue;
			case "`":
				at = code.skip(at);
				continue;
			case "$":
				at = skipMath(text, at);
				continue;
			case "<": {
				const link = matchAt(AUTOLINK, text, at);
				if (link) resolve(link[1]!, at, at + link[0].length, "");
				at = link ? at + link[0].length : skipHtml(text, at, missing);
				continue;
			}
			case "#": {
				const tag = at === 0 || BEFORE_TAG.test(text[at - 1]!) ? matchAt(TAG_NAME, text, at) : null;
				const name = tag && !text.startsWith("://", at + tag[0].length) && inlineTag(tag[1]!);
				if (name) tags.push({ tag: name });
				// A web address may begin right behind it.
				at++;
				continue;
			}
			case "!":
				if (text[at + 1] === "[") {
					openers.push({ at: at + 1, isImage: true, isInactive: false, links: links.length, tags: tags.length });
					at++;
				}
				at++;
				continue;
			case "[": {
				const raw = wikilinkAt(text, at);
				const wikilink = raw && parseWikilink(raw);
				if (raw && wikilink) {
					const { target, heading, alias } = wikilink;
					links.push({
						link: { kind: "unresolved", title: target },
						...(heading && { heading: headingStart(heading) }),
						...(alias && { alias }),
						from: at,
						to: at + raw.length,
					});
					at += raw.length;
					continue;
				}
				const footnote = text[at + 1] === "^" ? matchAt(LABEL, text, at) : null;
				if (footnote && footnotes.has(normalizeLabel(footnote[1]!.slice(1)))) {
					at += footnote[0].length;
					continue;
				}
				openers.push({ at, isImage: false, isInactive: false, links: links.length, tags: tags.length });
				at++;
				continue;
			}
			case "]": {
				const opener = openers.pop();
				const end = opener && !opener.isInactive ? closeBracket(text, opener.at + 1, at, definitions) : undefined;
				at++;
				if (!opener || !end) continue;
				tags.length = opener.tags;
				if (opener.isImage) links.length = opener.links;
				else {
					// A link cannot hold another one.
					for (const other of openers) if (!other.isImage) other.isInactive = true;
					const label = text.slice(opener.at + 1, at - 1);
					if (label !== "") resolve(end.href, opener.at, end.end, label);
				}
				at = end.end;
				continue;
			}
			default:
				at = openers.length > 0 ? at + char.length : skipUrl(text, at, char);
		}
	}
	links.sort((a, b) => a.from - b.from || b.to - a.to);
	return { links, tags };
}

/** What makes the brackets `from..at` a link: a target in parentheses, or the label of a definition. */
function closeBracket(
	text: string,
	from: number,
	at: number,
	definitions: ReadonlyMap<string, string>,
): { href: string; end: number } | undefined {
	const next = text[at + 1];
	if (next === "(") {
		const resource = readResource(text, at + 2);
		if (resource) return resource;
	}
	if (definitions.size === 0) return undefined;
	const own = at - from < 1_000 ? definitions.get(normalizeLabel(text.slice(from, at))) : undefined;
	if (next !== "[") return own === undefined ? undefined : { href: own, end: at + 1 };
	if (text[at + 2] === "]") return own === undefined ? undefined : { href: own, end: at + 3 };
	const label = matchAt(LABEL, text, at + 1);
	const href = label ? definitions.get(normalizeLabel(label[1]!)) : undefined;
	return label && href !== undefined ? { href, end: at + 1 + label[0].length } : undefined;
}

function readResource(text: string, from: number): { href: string; end: number } | undefined {
	let at = afterSpaces(text, from);
	if (text[at] === ")") return { href: "", end: at + 1 };
	const target = readDestination(text, at, 32);
	if (!target) return undefined;
	at = afterSpaces(text, target.end);
	if (at > target.end) {
		const title = matchAt(TITLE, text, at);
		if (title) at = afterSpaces(text, at + title[0].length);
	}
	return text[at] === ")" ? { href: target.href, end: at + 1 } : undefined;
}

class CodeSpans {
	/** Where runs of backticks begin, by their length. */
	private runs: Map<number, number[]> | undefined;
	private readonly text: string;
	constructor(text: string) {
		this.text = text;
	}
	/** The end of the code that begins here, or of the backticks when nothing closes them. */
	skip(at: number): number {
		let end = at;
		while (this.text[end] === "`") end++;
		if (!this.runs) {
			this.runs = new Map();
			for (const { 0: run, index } of this.text.matchAll(/`+/g)) {
				const starts = this.runs.get(run.length);
				if (starts) starts.push(index);
				else this.runs.set(run.length, [index]);
			}
			for (const starts of this.runs.values()) starts.reverse();
		}
		const starts = this.runs.get(end - at) ?? [];
		while (starts.length > 0 && starts[starts.length - 1]! < end) starts.pop();
		const close = starts[starts.length - 1];
		return close === undefined ? end : close + end - at;
	}
}

/** The same rule as `math-text.ts`. Returns the end of the math, or of the dollars when they are only that. */
function skipMath(text: string, at: number): number {
	let start = at;
	while (text[start] === "$") start++;
	const open = start - at;
	if (open > 2 || (open === 1 && /^\s?$/.test(text[start] ?? ""))) return start;
	for (let end = text.indexOf("$", start); end !== -1; end = text.indexOf("$", end + 1)) {
		let slashes = 0;
		while (end - slashes > start && text[end - 1 - slashes] === "\\") slashes++;
		if (slashes % 2 === 1) continue;
		let close = end;
		while (text[close] === "$") close++;
		const isMath = close - end === open && (open === 2 || !(/\s/.test(text[end - 1]!) || /\d/.test(text[close] ?? "")));
		return isMath ? close : start;
	}
	return start;
}

/** `missing` holds the endings that are not in the rest of the text, so that it is searched for each only once. */
function skipHtml(text: string, at: number, missing: Set<string>): number {
	const until = (ending: string, from: number) => {
		const end = missing.has(ending) ? -1 : text.indexOf(ending, from);
		if (end === -1) missing.add(ending);
		return end === -1 ? at + 1 : end + ending.length;
	};
	if (text.startsWith("<!--", at)) {
		const short = /^<!--(?:>|->)/.exec(text.slice(at, at + 6));
		return short ? at + short[0].length : until("-->", at + 4);
	}
	if (text.startsWith("<?", at)) return until("?>", at + 2);
	if (text.startsWith("<![CDATA[", at)) return until("]]>", at + 9);
	if (/[A-Za-z]/.test(text[at + 2] ?? "") && text[at + 1] === "!") return until(">", at + 2);
	const tag = matchAt(HTML_TAG, text, at);
	return at + (tag?.[0].length ?? 1);
}

/** A bare mail address, with its `@` at `at`: it can end in letters that would begin a web address. */
function skipMail(text: string, start: number, at: number): number {
	let from = at;
	while (from > start && /[\w.+-]/.test(text[from - 1]!)) from--;
	const mail = from < at && text[from - 1] !== "/" ? matchAt(MAIL, text, from) : null;
	return mail ? from + mail[0].length : at + 1;
}

/** A bare web address takes brackets along, except where they close a label. The rules are those of GFM. */
function skipUrl(text: string, at: number, scheme: string): number {
	const isWww = /^www/i.test(scheme);
	const before = text[at - 1];
	const mail = before === undefined || !/[\w.+/-]/.test(before) ? matchAt(MAIL, text, at) : null;
	if (mail) return at + mail[0].length;
	if (before !== undefined && (isWww ? !/[\s(*_[\]~]/.test(before) : /[A-Za-z]/.test(before))) return at + scheme.length;
	let end = isWww ? at : at + scheme.length;
	const domainAt = end;
	while (end < text.length) {
		const char = text[end]!;
		if (/\s/.test(char) || (/[\p{P}\p{S}]/u.test(char) && !/[-._]/.test(char))) break;
		if (/[._]/.test(char) && trailEnd(text, end).isEnd) break;
		end++;
	}
	const domain = text.slice(domainAt, end);
	if (
		domain === "" ||
		(!isWww && /^[-._]/.test(domain)) ||
		domain
			.split(".")
			.slice(-2)
			.some((part) => part.includes("_"))
	)
		return at + scheme.length;
	let depth = 0;
	/** No punctuation up to here ends the address. */
	let known = end;
	while (end < text.length) {
		const char = text[end]!;
		if (/\s/.test(char)) break;
		if (char === "(") depth++;
		else if (char === ")" && depth > 0) depth--;
		else if (end >= known && /[!"&')*,.:;<?\]_~]/.test(char)) {
			const trail = trailEnd(text, end);
			if (trail.isEnd) break;
			known = trail.at;
		}
		end++;
	}
	return end;
}

/** Follows punctuation that does not belong to an address when nothing but it is left. */
function trailEnd(text: string, from: number): { isEnd: boolean; at: number } {
	let at = from;
	while (at < text.length) {
		const char = text[at]!;
		if (char === "<" || /\s/.test(char)) return { isEnd: true, at };
		if (char === "&") {
			const reference = /^&[A-Za-z]+;/.exec(text.slice(at, at + 40));
			if (!reference) break;
			at += reference[0].length;
		} else if (char === "]") {
			at++;
			if (/^[\s([]?$/.test(text[at] ?? "")) return { isEnd: true, at };
		} else if (/[!"')*,.:;?_~]/.test(char)) at++;
		else break;
	}
	return { isEnd: at >= text.length, at: Math.max(at, from + 1) };
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

/** Backslash escapes and the character references that people write. */
function decodeText(text: string): string {
	return text.replace(/\\([!-/:-@[-`{-~])|&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|(\w+));/g, (whole, escaped, decimal, hex, name) => {
		if (escaped !== undefined) return escaped;
		if (name !== undefined) return NAMED[name] ?? whole;
		const point = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex, 16);
		return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "\ufffd";
	});
}

/** Markdown as a reader sees it, roughly: labels without their targets, and no signs of emphasis or code. Wikilinks stay. */
function plain(markdown: string): string {
	let text = markdown;
	// Most text has none of these, and this runs for every link.
	if (text.includes("](")) text = text.replace(/!?\[([^[\]]*)\]\((?:<[^<>\n]*>|[^\s()]*)(?:\s+"[^"]*")?\)/g, "$1");
	if (/[*_~`]/.test(text)) {
		text = text.replace(/(?<!\\)(?:\*\*|~~|`+)/g, "").replace(/(?<![\\\w*])([*_]{1,2})(?=\S)([^*_\n]*[^\s*_\\])\1(?![\w*])/g, "$2");
	}
	if (/[\\&]/.test(text)) text = decodeText(text);
	if (/[^\S ]| {2}/.test(text)) text = text.replace(/\s+/g, " ");
	return text.trim();
}

/** How much source on each side of a link is looked at for its snippet. */
const AROUND = 1.5 * MAX_SNIPPET_CHARS;

function locate(markdown: string, run: Run, found: Found): DocumentLink {
	const { lines } = run;
	const lineAt = (offset: number) => {
		let low = 0;
		let high = lines.length - 1;
		while (low < high) {
			const middle = (low + high + 1) >> 1;
			if (lines[middle]!.at <= offset) low = middle;
			else high = middle - 1;
		}
		return lines[low]!;
	};
	const first = lineAt(found.from);
	const last = lineAt(found.to - 1);
	const from = first.source + found.from - first.at;
	const to = last.source + found.to - last.at;
	const raw = markdown.slice(from, to);
	const { link } = found;
	const shown = link.kind === "resolved" ? (found.alias ?? raw) : raw.replace("\\|", "|");
	const before = markdown.slice(Math.max(first.from, from - AROUND), from).replace(/^\s*\|/, "");
	const after = markdown.slice(to, Math.min(last.to, to + AROUND));
	const isRowEnd = /^\s*\|/.test(markdown.slice(first.from, first.from + 20)) && after.trimEnd().endsWith("|");
	const place = {
		...(found.heading !== undefined && { heading: found.heading }),
		...(found.alias !== undefined && { alias: found.alias }),
		raw,
		from,
		to,
		snippet: snippetOf(before, shown, isRowEnd ? after.trimEnd().slice(0, -1) : after),
	};
	return link.kind === "resolved"
		? { kind: "resolved", targetDocId: link.id, ...place }
		: { kind: "unresolved", targetTitle: link.title, ...place };
}

function snippetOf(before: string, link: string, after: string): string {
	const space = (text: string, edge: RegExp) => (edge.test(text) ? " " : "");
	const middle = clip(link.replace(/\s+/g, " "), MAX_SNIPPET_CHARS, 1);
	const head = plain(before);
	const tail = plain(after);
	const left = head && head + space(before, /\s$/);
	const right = tail && space(after, /^\s/) + tail;
	const room = MAX_SNIPPET_CHARS - middle.length;
	const leftRoom = Math.max(Math.floor(room / 2), room - right.length);
	const start = clip(left, leftRoom, -1);
	return (start + middle + clip(right, room - start.length, 1)).trim();
}

/** The first or last characters of a text, with an ellipsis where it was cut. */
function clip(text: string, length: number, side: -1 | 1): string {
	if (text.length <= length) return text;
	if (length < 2) return "";
	if (side > 0) return `${text.slice(0, length - 1).replace(/[\ud800-\udbff]$/, "")}…`;
	return `…${text.slice(text.length - length + 1).replace(/^[\udc00-\udfff]/, "")}`;
}

// Tags

/** Lower case and composed, without the leading `#`. Levels are separated by one slash. */
function normalizeTag(tag: string): string {
	return tag
		.normalize("NFC")
		.replace(/^[\s#]+/, "")
		.split("/")
		.map((level) => level.trim().replace(/\s+/g, " "))
		.filter(Boolean)
		.join("/")
		.toLowerCase();
}

/** Undefined for a color such as `#fff`, and for a number such as `#12`, which names an issue. */
function inlineTag(name: string): string | undefined {
	if (/^(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(name) || !/[\p{L}\p{Extended_Pictographic}]/u.test(name)) return undefined;
	return normalizeTag(name) || undefined;
}

/** `tags` of the front matter: `[a, b]`, one to a line, or in one line with commas or spaces. What is in quotes is one tag. */
function frontMatterTags(front: string): string[] {
	const values: string[] = [];
	for (const key of front.matchAll(/^tags?[ \t]*:(?=[ \t\r\n])/gim)) {
		let at = key.index + key[0].length;
		const inline = readScalars(front, at, "\n");
		if (inline.values.length > 0 && !/^[ \t]*\[/.test(front.slice(at, at + 200))) {
			values.push(...inline.values);
			continue;
		}
		for (;;) {
			at += matchAt(YAML_SPACE, front, at)?.[0].length ?? 0;
			if (front[at] === "[") {
				values.push(...readScalars(front, at + 1, "]").values);
				break;
			}
			if (!/^-[ \t]/.test(front.slice(at, at + 2))) break;
			const item = readScalars(front, at + 1, "item");
			values.push(...item.values);
			at = item.end;
		}
	}
	return values.map(normalizeTag).filter(Boolean);
}

/** Spaces, line endings, comments, and list markers with nothing behind them. */
const YAML_SPACE = /(?:\s|#(?=\s).*|-(?=[ \t]*\r?\n)(?!--))*/y;

/** Reads values up to the end of the line, or up to the bracket that ends a list. A list item is one value. */
function readScalars(text: string, from: number, until: "\n" | "]" | "item"): { values: string[]; end: number } {
	const values: string[] = [];
	let value = "";
	const flush = () => {
		if (value.trim() !== "") values.push(value.trim());
		value = "";
	};
	let at = from;
	while (at < text.length) {
		const char = text[at]!;
		if ((char === '"' || char === "'") && value.trim() === "") {
			const quoted = matchAt(char === '"' ? DOUBLE_QUOTED : SINGLE_QUOTED, text, at);
			if (quoted) {
				const inner = quoted[0].slice(1, -1);
				value = char === "'" ? inner.replaceAll("''", "'") : inner.replace(/\\(?:u([\da-fA-F]{4})|(.))/gs, unescapeYaml);
				values.push(value);
				value = "";
				at += quoted[0].length;
				continue;
			}
		}
		if (char === "#" && /\s/.test(text[at - 1]!) && /\s/.test(text[at + 1] ?? " ")) {
			while (at < text.length && text[at] !== "\n") at++;
			continue;
		}
		if (char === "\n" && (until !== "]" || /^(?:[\w-]+[ \t]*:\s|---)/.test(text.slice(at + 1, at + 200)))) break;
		if (char === until) break;
		if (until !== "item" && (char === "," || (until === "\n" && /\s/.test(char)))) flush();
		else value += char;
		at++;
	}
	flush();
	return { values, end: at };
}

const DOUBLE_QUOTED = /"(?:[^"\\]|\\[\s\S])*"/y;
const SINGLE_QUOTED = /'(?:[^']|'')*'/y;

function unescapeYaml(_whole: string, code: string | undefined, char: string): string {
	return code ? String.fromCharCode(Number.parseInt(code, 16)) : /[nrt\s]/.test(char) ? " " : char;
}
