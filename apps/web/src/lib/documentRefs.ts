/**
 * Documents named in the text of a message: an id (`doc_…`), its canonical address (`doc:cloud:doc_…#heading`), or a
 * link to one on the same server. They are found in the source, before Markdown runs, because an id may hold `-_` and
 * `_-`, which Markdown reads as emphasis.
 */

const ID = "doc_[A-Za-z0-9_-]{22}";
/** The rule of the server (`workers/pika-docs/src/names.ts`). */
export const DOCUMENT_ID = new RegExp(`^${ID}$`);
/** `[Document](pika-document:doc_…)`: how a reference inside a sentence is handed to Markdown. */
const DOCUMENT_LINK_SCHEME = "pika-document:";
/** The rule of `packages/docs-text/src/wikilink.ts`. It names no server, so it means this one. */
const CLOUD_SCHEME = "doc:cloud:";
export const MAX_DOCUMENT_CARDS = 3;
/** Stands for the title until, and unless, the document says it. */
export const DOCUMENT_WORD = "Document";

export type MessagePart = { kind: "text"; text: string } | { kind: "card"; id: string };

/** The document that an address of one of the two schemes names. A heading is allowed, and dropped. */
export function addressedDocument(address: string): string | undefined {
	const id = address.startsWith(CLOUD_SCHEME)
		? address.slice(CLOUD_SCHEME.length).replace(/#[\s\S]*$/, "")
		: address.startsWith(DOCUMENT_LINK_SCHEME)
			? address.slice(DOCUMENT_LINK_SCHEME.length)
			: "";
	return DOCUMENT_ID.test(id) ? id : undefined;
}

/** The address of the server behind `api.url("")`, with its base path. In the desktop app that is not the address of the page. */
export function serverAddress(apiUrl: string): string {
	const url = new URL(apiUrl, typeof window === "undefined" ? undefined : window.location.href);
	return url.origin + url.pathname.replace(/api\/(?:v1|public)\/?$/, "").replace(/\/*$/, "/");
}

// --- What is code --------------------------------------------------------------------------------------------------

type Range = [start: number, end: number];

const FENCE = /^(`{3,}(?!.*`)|~{3,})/;
const LIST_ITEM = /^([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const DEFINITION = /^\[[^\]\n^][^\]\n]*\]:/;
/** A line that starts a block of its own, so that no code span reaches over it. */
const STARTS_BLOCK = /^(?:[-*+][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|\|)/;

function indentOf(line: string): number {
	let columns = 0;
	for (const char of line) {
		if (char === " ") columns += 1;
		else if (char === "\t") columns += 4 - (columns % 4);
		else break;
	}
	return columns;
}

/** The code spans of one block. A run of backticks ends at the next run of the same length. */
function codeSpans(text: string, from: number, to: number, out: Range[]): void {
	const runs = [...text.slice(from, to).matchAll(/`+/g)].map((run) => ({ at: from + run.index, length: run[0].length }));
	for (let i = 0; i < runs.length; i++) {
		let { at, length } = runs[i]!;
		let slashes = 0;
		while (at - slashes > from && text[at - slashes - 1] === "\\") slashes++;
		if (slashes % 2 === 1) {
			at += 1;
			length -= 1;
		}
		if (length === 0) continue;
		let close = i + 1;
		while (close < runs.length && runs[close]!.length !== length) close++;
		if (close === runs.length) continue;
		out.push([at, runs[close]!.at + length]);
		i = close;
	}
}

/** Where nothing is a reference: code blocks, code spans, and definitions of links. `openFence`: a code block that never ends. */
function literalRanges(text: string): { ranges: Range[]; openFence?: string } {
	const ranges: Range[] = [];
	let fence: { mark: string; from: number; quotes: number; inside: number } | undefined;
	/** Where the text of the open list items starts, the innermost last. */
	const lists: number[] = [];
	let afterBlank = true;
	let inIndented = false;
	let quotesBefore = 0;
	let blockFrom = 0;
	const endBlock = (at: number, next = at) => {
		if (at > blockFrom) codeSpans(text, blockFrom, at, ranges);
		blockFrom = next;
	};
	for (let at = 0; at < text.length; ) {
		const newline = text.indexOf("\n", at);
		const end = newline < 0 ? text.length : newline;
		const next = newline < 0 ? text.length : newline + 1;
		const quote = /^(?: {0,3}>[ \t]?)*/.exec(text.slice(at, end))![0];
		const quotes = quote.split(">").length - 1;
		const line = text.slice(at + quote.length, end).replace(/\r$/, "");
		const bare = line.trimStart();
		const blank = bare === "";
		const indent = indentOf(line);

		if (fence) {
			// The end of its quote or list item ends a fence, too.
			const left = quotes < fence.quotes || (!blank && indent < fence.inside);
			const closing = quotes === fence.quotes ? /^(`{3,}|~{3,})\s*$/.exec(bare)?.[1] : undefined;
			if (!left && !(closing && closing[0] === fence.mark[0] && closing.length >= fence.mark.length)) {
				at = next;
				continue;
			}
			ranges.push([fence.from, left ? at : end]);
			fence = undefined;
			blockFrom = left ? at : next;
			afterBlank = true;
			if (!left) {
				at = next;
				continue;
			}
		}
		if (blank) {
			endBlock(at, next);
			afterBlank = true;
			at = next;
			continue;
		}
		if (quotes > quotesBefore) afterBlank = true;
		quotesBefore = quotes;
		if (afterBlank) while (lists.length > 0 && indent < lists.at(-1)!) lists.pop();
		const inside = lists.at(-1) ?? 0;
		if (indent >= inside + 4 && (afterBlank || inIndented)) {
			endBlock(at, next);
			ranges.push([at, end]);
			inIndented = true;
			afterBlank = false;
			at = next;
			continue;
		}
		inIndented = false;
		// One line can open several items: "- 1. text".
		let content = bare;
		let column = indent;
		let item = LIST_ITEM.exec(content);
		if (item) while (lists.length > 0 && indent < lists.at(-1)!) lists.pop();
		while (item) {
			const [all, mark, gap] = item as unknown as [string, string, string];
			const width = gap.length > 4 || gap === "" ? 1 : gap.length;
			lists.push(column + mark.length + width);
			column += all.length;
			content = content.slice(all.length);
			item = LIST_ITEM.exec(content);
		}
		const opening = FENCE.exec(content)?.[1];
		if (opening) {
			endBlock(at);
			fence = { mark: opening, from: at, quotes, inside: lists.at(-1) ?? 0 };
		} else {
			if (STARTS_BLOCK.test(bare)) endBlock(at);
			if (DEFINITION.test(bare)) ranges.push([at, end]);
			// After a card a new text begins, and after a heading a new block.
			afterBlank = /^#{1,6}[ \t]/.test(bare) || (quotes === 0 && indent < 4 && LONE.test(bare));
		}
		at = next;
	}
	if (fence) ranges.push([fence.from, text.length]);
	else endBlock(text.length);
	ranges.sort((a, b) => a[0] - b[0]);
	return { ranges, ...(fence ? { openFence: fence.mark } : {}) };
}

// --- References ----------------------------------------------------------------------------------------------------

interface Reference {
	start: number;
	end: number;
	id: string;
	/** The author's own words for it. */
	label?: string;
}

/** What the canonical form leaves as it is in a heading. */
const HEADING = "(?:#[^\\s<>()\\\\|`]*)?";
/** Inside a sentence a heading ends before brackets, Chinese punctuation, and the marks behind its last word. */
const HEADING_IN_SENTENCE = /^#(?:[^[\]“”\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20]*[^[\]“”\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\p{P}~])?/u;
const LONE = new RegExp(`^(?:${ID}|<?${CLOUD_SCHEME}${ID}${HEADING}>?|<?https?://\\S*/workspace/documents/${ID}/?>?)\\s*$`);
const LABEL = String.raw`\[((?:[^\[\]\\]|\\[\s\S]|\[[^\[\]]{0,500}\]){0,1000})\]`;
const TARGET = String.raw`(<[^<>\n]*>|[^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*)`;
const TITLE = String.raw`(?:\s+(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^()\\])*\)))?`;
/** Whole links come before bare ids, so that an id within a link to somewhere else stays part of it. */
const CANDIDATE = new RegExp(
	[
		String.raw`<!--[\s\S]*?(?:-->|$)`,
		String.raw`<(?<auto>(?:https?://|${CLOUD_SCHEME})[^\s<>]+)>`,
		String.raw`</?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?/?>`,
		String.raw`(?<image>!?)${LABEL.replace("(", "(?<label>")}\(\s*${TARGET.replace("(", "(?<target>")}${TITLE}\s*\)`,
		"(?<url>https?://[^\\s<>`]+)",
		`(?<![A-Za-z0-9_/\\\\-])(?<cloud>${CLOUD_SCHEME}${ID})(?<heading>${HEADING})(?![A-Za-z0-9_/-]|[.?%][A-Za-z0-9])`,
		// The id of a `doc:` address that is not valid is no reference either.
		`(?<![A-Za-z0-9_/\\\\-])(?<id>${ID})(?<!doc:(?:cloud|local):[\\w:-]*)(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9])`,
	].join("|"),
	"gi",
);

const LINK = new RegExp(
	`^(https?://[^\\s/?#<>]+)(/[^\\s?#<>]*?)workspace/documents/(${ID})(?![A-Za-z0-9_-])/?(?:[?#][\\w./=&%~:+#?-]*)?`,
	"i",
);

/**
 * The document a link leads to, and how much of `link` it takes: what follows it can be a full stop, or Chinese text
 * without a space. Without a `server`, a link to any server counts.
 */
function linkedDocument(link: string, server: string | undefined): { id: string; length: number } | undefined {
	const found = LINK.exec(link);
	if (!found) return undefined;
	const [all, origin, base, id] = found as unknown as [string, string, string, string];
	const whole = all.replace(/[.:]+$/, "");
	// It goes on: another page, not the document.
	const rest = link.slice(whole.length);
	if (/^(?:\/|\.[A-Za-z0-9])/.test(rest) || (whole.endsWith("/") && /^[\w-]/.test(rest))) return undefined;
	if (server !== undefined) {
		try {
			if (new URL(origin).origin + base !== server) return undefined;
		} catch {
			return undefined;
		}
	}
	return DOCUMENT_ID.test(id) ? { id, length: whole.length } : undefined;
}

/** Where a labelled link leads: an address of a document, a link, or a bare id. */
function targetDocument(target: string, server: string | undefined): string | undefined {
	const inner = target.replace(/^<|>$/g, "");
	const addressed = addressedDocument(inner);
	if (addressed) return addressed;
	const address = inner.trim();
	if (DOCUMENT_ID.test(address)) return address;
	const linked = linkedDocument(address, server);
	return linked && linked.length === address.length ? linked.id : undefined;
}

function references(text: string, server: string | undefined): Reference[] {
	if (!text.includes("doc_")) return [];
	const { ranges } = literalRanges(text);
	const literalAt = (at: number): Range | undefined => ranges.find(([from, to]) => at >= from && at < to);
	const out: Reference[] = [];
	const candidate = new RegExp(CANDIDATE);
	for (let found = candidate.exec(text); found; found = candidate.exec(text)) {
		const start = found.index;
		const literal = literalAt(start);
		if (literal) {
			candidate.lastIndex = literal[1];
			continue;
		}
		const { auto, image, label, target, url, cloud, heading, id } = found.groups!;
		const end = start + found[0].length;
		if (target !== undefined) {
			// The brackets belong together only when no code begins between them.
			if (literalAt(end - 1)) {
				candidate.lastIndex = start + 1;
				continue;
			}
			const named = image ? undefined : targetDocument(target, server);
			const words = label?.trim() ?? "";
			const own = words !== "" && !targetDocument(words, server);
			if (named) out.push({ start, end, id: named, ...(own ? { label: words } : {}) });
		} else if (auto !== undefined) {
			const named = targetDocument(auto, server);
			if (named) out.push({ start, end, id: named });
		} else if (url !== undefined) {
			const linked = linkedDocument(url, server);
			if (!linked) continue;
			candidate.lastIndex = start + linked.length;
			out.push({ start, end: start + linked.length, id: linked.id });
		} else if (cloud !== undefined) {
			const named = addressedDocument(cloud);
			if (!named) continue;
			const whole = { start, end, id: named };
			if (!loneLine(text, whole)) whole.end = start + cloud.length + (HEADING_IN_SENTENCE.exec(heading!)?.[0].length ?? 0);
			candidate.lastIndex = whole.end;
			out.push(whole);
		} else if (id !== undefined && DOCUMENT_ID.test(id)) {
			out.push({ start, end, id });
		}
	}
	return out;
}

/** The line that holds nothing but the reference, or undefined. */
function loneLine(text: string, { start, end, label }: Reference): Range | undefined {
	if (label !== undefined) return undefined;
	const from = text.lastIndexOf("\n", start - 1) + 1;
	const newline = text.indexOf("\n", end);
	const to = newline < 0 ? text.length : newline;
	return /^ {0,3}$/.test(text.slice(from, start)) && text.slice(end, to).trim() === "" ? [from, to] : undefined;
}

function replaceReferences(text: string, found: readonly Reference[], write: (reference: Reference) => string): string {
	let out = "";
	let at = 0;
	for (const reference of found) {
		out += text.slice(at, reference.start);
		const words = write(reference);
		// An exclamation mark in front of a link would make it a picture.
		if (words.startsWith("[") && /(?<!\\)!$/.test(out)) out = `${out.slice(0, -1)}\\!`;
		out += words;
		at = reference.end;
	}
	return out + text.slice(at);
}

const asLink = ({ id, label }: Reference): string => `[${label ?? DOCUMENT_WORD}](${DOCUMENT_LINK_SCHEME}${id})`;

/** The message as text and cards: a reference alone on its line is a card, up to three; all others are links in the text. */
export function splitMessage(text: string, server: string): MessagePart[] {
	const found = references(text, server);
	if (found.length === 0) return [{ kind: "text", text }];
	const parts: MessagePart[] = [];
	let cards = 0;
	let at = 0;
	let inline: Reference[] = [];
	const pushText = (to: number) => {
		const from = at;
		const words = replaceReferences(
			text.slice(from, to),
			inline.map((each) => ({ ...each, start: each.start - from, end: each.end - from })),
			asLink,
		);
		inline = [];
		if (words.trim() === "") return;
		// Beside a card the blank lines go; the indentation of the first line has a meaning.
		parts.push({ kind: "text", text: from > 0 || to < text.length ? words.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() : words });
	};
	for (const reference of found) {
		const line = cards < MAX_DOCUMENT_CARDS ? loneLine(text, reference) : undefined;
		if (!line) {
			inline.push(reference);
			continue;
		}
		pushText(line[0]);
		parts.push({ kind: "card", id: reference.id });
		cards += 1;
		at = Math.min(line[1] + 1, text.length);
	}
	pushText(text.length);
	return parts;
}

/** The documents a message names, each once, in order. */
export function documentIds(text: string, server: string): string[] {
	return [...new Set(references(text, server).map(({ id }) => id))];
}

/** The document, when `text` is nothing but its id or its link: a pasted link becomes a chip. */
export function standaloneDocument(text: string, server: string): string | undefined {
	const clean = text.trim();
	const [only, more] = references(clean, server);
	return only && !more && only.label === undefined && only.start === 0 && only.end === clean.length ? only.id : undefined;
}

/** The text with each id on a line of its own at the end. */
export function withDocuments(text: string, ids: readonly string[]): string {
	if (ids.length === 0) return text;
	const body = text.trimEnd();
	if (body === "") return ids.join("\n");
	// In a code block that was never closed, the ids would be code.
	const { openFence } = literalRanges(body);
	return [body, ...(openFence ? [openFence] : []), ...ids].join("\n");
}

/** References as the word "Document", or as the author named them. For a line of plain words, which has no title to show. */
export function plainDocuments(text: string): string {
	return replaceReferences(text, references(text, undefined), ({ label }) => label ?? DOCUMENT_WORD);
}

// --- The way back ----------------------------------------------------------------------------------------------------

/** The router state of a document that was opened from a room: what the way back is called, and where it leads. */
export interface RoomReturn {
	name: string;
	address: string;
}
export function roomReturnOf(state: unknown): RoomReturn | undefined {
	const { room } = (state ?? {}) as { room?: Partial<RoomReturn> };
	return typeof room?.name === "string" && typeof room.address === "string" ? { name: room.name, address: room.address } : undefined;
}
