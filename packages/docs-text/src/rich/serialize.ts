import type { Mark, Node } from "prosemirror-model";

/** How to write what Markdown has several forms for. Later attempts are uglier and more certain to be read back. */
export interface Style {
	/** Escape everything that could be syntax, instead of trusting that it is not. */
	escape: boolean;
	/** The character of emphasis. */
	em: "*" | "_";
	/** Separate the blocks of a list item with blank lines. */
	loose: boolean;
	/** Write a letter that keeps emphasis from opening or closing as a character reference: `wor&#100;**"x"**`. */
	force: boolean;
	/** The old source of what is written, and what stands in front of a new line at that place. */
	kept?: Keeper;
	/** Leave out the blank line between two blocks that can do without. */
	near?: boolean;
	prefix?: string;
}

/** What blocks that are written again keep of their source. */
export interface Keeper {
	/** Undefined unless the block was there before. */
	block(node: Node, prefix: string): string | undefined;
	item(item: Node, marker: string, prefix: string): string | undefined;
	/** What is between two blocks or items that were next to each other. */
	between(a: Node, b: Node, prefix: string): string | undefined;
	/** The spaces behind the marker. */
	gap(item: Node): string;
	/** What a heading of this level was written between. */
	heading(node: Node, prefix: string): [string, string] | undefined;
	inline(node: Node, place: { line: boolean; cell: boolean }, prefix: string): string | undefined;
}

/** What a block that is written again keeps of its source. Kept text is in the nodes as `raw_inline` stand-ins. */
export interface Spelling {
	/** Puts the kept text in the place of its stand-ins. */
	expand(text: string): string;
	/** The one of these marks that was outside of the others. */
	outermost(marks: readonly Mark[], nodes: readonly Node[]): Mark | undefined;
	/** What the mark around these nodes is written with; undefined to choose anew. */
	delimiters(mark: Mark, nodes: readonly Node[]): [string, string] | undefined;
}

interface Place {
	style: Style;
	spelling?: Spelling;
	/** One line only: table cells and headings. */
	line: boolean;
	cell: boolean;
}

/** Blocks as Markdown lines joined by "\n", without the prefix of the containers around them. */
export function blocksToMarkdown(nodes: readonly Node[], style: Style): string {
	let result = "";
	let blanks = 0;
	let previous: Node | undefined;
	for (const node of nodes) {
		if (isBlank(node)) {
			blanks++;
			continue;
		}
		const text = blockToMarkdown(avoidMerge(previous, node), style);
		if (previous) result += (blanks === 0 ? style.kept?.between(previous, node, style.prefix ?? "") : undefined) ?? "\n".repeat(2 + blanks * 2);
		else result += "\n".repeat(blanks * 2);
		result += text;
		blanks = 0;
		previous = node;
	}
	return result + "\n".repeat(blanks * 2);
}

export function isBlank(node: Node): boolean {
	return node.type.name === "paragraph" && node.content.size === 0;
}

/** Two lists next to each other would be read as one, unless their markers differ. */
export function avoidMerge(previous: Node | undefined, node: Node): Node {
	if (!previous || previous.type !== node.type || previous.attrs.marker !== node.attrs.marker) return node;
	if (node.type.name === "bullet_list") {
		return node.type.create({ ...node.attrs, marker: node.attrs.marker === "-" ? "*" : "-" }, node.content);
	}
	if (node.type.name === "ordered_list") {
		return node.type.create({ ...node.attrs, marker: node.attrs.marker === "." ? ")" : "." }, node.content);
	}
	return node;
}

function textOf(node: Node, place: Place): string {
	return place.style.kept?.inline(node, place, place.style.prefix ?? "") ?? inlineToMarkdown(children(node), place);
}

function inside(style: Style, prefix: string): Style {
	return { ...style, prefix: (style.prefix ?? "") + prefix };
}

export function blockToMarkdown(node: Node, style: Style): string {
	const copy = style.kept?.block(node, style.prefix ?? "");
	if (copy !== undefined) return copy;
	switch (node.type.name) {
		case "paragraph":
			return textOf(node, { style, line: false, cell: false });
		case "heading":
{
			const [open, close] = style.kept?.heading(node, style.prefix ?? "") ?? [`${"#".repeat(node.attrs.level)} `, ""];
			return open + textOf(node, { style, line: true, cell: false }) + close;
		}
		case "divider":
			return "---";
		case "blockquote":
			return indent(`> ${blocksToMarkdown(children(node), inside(style, "> "))}`, "> ");
		case "bullet_list":
		case "ordered_list":
			return children(node)
				.map((item, index, items) => {
					const between = index > 0 ? (style.kept?.between(items[index - 1], item, style.prefix ?? "") ?? (node.attrs.tight ? "\n" : "\n\n")) : "";
					return between + itemToMarkdown(item, markerOf(node, index), style);
				})
				.join("");
		case "code_block": {
			const { info } = node.attrs as { info: string };
			const text = node.textContent;
			const fence = longest(text, info.includes("`") ? "~" : "`", 3);
			return `${fence}${info}\n${text}${text ? "\n" : ""}${fence}`;
		}
		case "math_block":
			return `$$\n${node.textContent}${node.textContent ? "\n" : ""}$$`;
		case "table":
			return tableToMarkdown(node, style);
		case "raw_block":
			return node.attrs.source;
		default:
			throw new Error(`No Markdown form for ${node.type.name}`);
	}
}

export function markerOf(list: Node, index: number): string {
	return list.type.name === "bullet_list" ? list.attrs.marker : `${list.attrs.start + index}${list.attrs.marker}`;
}

export function itemToMarkdown(item: Node, marker: string, style: Style): string {
	const copy = style.kept?.item(item, marker, style.prefix ?? "");
	if (copy !== undefined) return copy;
	const gap = style.kept?.gap(item) ?? " ";
	const width = " ".repeat(marker.length + gap.length);
	const checkbox = item.attrs.checked === null ? "" : `[${item.attrs.checked ? "x" : " "}] `;
	const blocks = children(item);
	// Behind a checkbox only text is read as what it is. Any other block goes below it.
	let content = checkbox && blocks[0].type.name !== "paragraph" ? "\n\n" : "";
	let blanks = 0;
	let previous: Node | undefined;
	for (const block of blocks) {
		if (isBlank(block) && block !== blocks[0]) {
			blanks++;
			continue;
		}
		const text = blockToMarkdown(avoidMerge(previous, block), inside(style, width));
		if (previous) {
			const nested = blanks === 0 && !style.loose && /_list$/.test(block.type.name) && previous.type.name === "paragraph";
			content += (blanks === 0 ? style.kept?.between(previous, block, inside(style, width).prefix ?? "") : undefined) ?? (nested ? "\n" : "\n".repeat(2 + blanks * 2));
		}
		content += text;
		blanks = 0;
		previous = block;
	}
	return indent(`${marker}${gap}${checkbox}${content}${"\n".repeat(blanks * 2)}`, width);
}

/** Puts `prefix` in front of every line but the first; lines without content get it without trailing spaces. */
export function indent(text: string, prefix: string): string {
	if (prefix === "") return text;
	const empty = prefix.trimEnd();
	return text.replace(/\n([^\n]?)/g, (_match, next: string) => (next ? `\n${prefix}${next}` : `\n${empty}`));
}

function tableToMarkdown(table: Node, style: Style): string {
	const rows = children(table).map((row) =>
		children(row).map((cell) => textOf(cell, { style, line: true, cell: true })),
	);
	const width = Math.max(...rows.map((row) => row.length));
	const line = (cells: string[]) => `|${Array.from({ length: width }, (_, i) => ` ${cells[i] ?? ""} `).join("|")}|`;
	const rules = Array.from({ length: width }, (_, i) => {
		const align = table.child(0).maybeChild(i)?.attrs.align;
		return align === "left" ? ":---" : align === "center" ? ":---:" : align === "right" ? "---:" : "---";
	});
	return [line(rows[0]), line(rules), ...rows.slice(1).map(line)].join("\n");
}

export function children(node: Node): Node[] {
	const result: Node[] = [];
	node.forEach((child) => result.push(child));
	return result;
}

function longest(text: string, char: string, least: number): string {
	let run = 0;
	for (const match of text.matchAll(new RegExp(`${char}+`, "g"))) run = Math.max(run, match[0].length);
	return char.repeat(Math.max(least, run + 1));
}

/** Inline content; `open` are the marks already around it. Marks nest in the order in which they last longest, and never open or close on a space. */
export function inlineToMarkdown(nodes: readonly Node[], place: Place, open: readonly Mark[] = []): string {
	const text = write(hoistSpaces(settleBreaks(textCode(nodes))), open, place);
	if (place.cell || place.line) return place.style.escape || place.cell ? protectEnds(place.cell ? text : text.replace(/#+$/, "\\$&")) : text;
	return place.style.escape ? escapeLineStart(protectStart(text)) : text;
}

/** Code holds text only: a line break or a picture in it would be read as its source, so it goes between two pieces of code. */
function textCode(nodes: readonly Node[]): readonly Node[] {
	const { code } = nodes[0]?.type.schema.marks ?? {};
	return nodes.map((node) => (node.isText || !code?.isInSet(node.marks) || /^\ue000/.test(node.attrs.source) ? node : node.mark(code.removeFromSet(node.marks))));
}

/** Text whose first spaces Markdown would drop at the start of a line. */
function startsWithSpace(node: Node): boolean {
	return node.isText && /^\s/.test(node.text ?? "") && !node.marks.some((mark) => mark.type.name === "code");
}

function endsWithSpace(node: Node): boolean {
	return node.isText && /\s$/.test(node.text ?? "") && !node.marks.some((mark) => mark.type.name === "code");
}

/** A backslash at the end of a block is no break, two spaces take the one before them along, two spaces after a break are an empty line, and a line drops the spaces it begins with. */
function settleBreaks(nodes: readonly Node[]): readonly Node[] {
	const isBreak = (node: Node | undefined) => node?.type.name === "hard_break";
	if (!nodes.some(isBreak)) return nodes;
	return nodes.map((node, index) => {
		if (!isBreak(node)) return node;
		const form = index === nodes.length - 1 || startsWithSpace(nodes[index + 1]) ? "<br>" : node.attrs.form === "  " && (index === 0 || isBreak(nodes[index - 1]) || endsWithSpace(nodes[index - 1])) ? "\\" : node.attrs.form;
		return node.type.create({ form }, null, node.marks);
	});
}

function protectStart(text: string): string {
	return text.replace(/^[ \t]/, "&#32;");
}

function protectEnds(text: string): string {
	return protectStart(text).replace(/ $/, "&#32;");
}

const LINE_START = /^([-+>]|#{1,6}(?=\s|$)|=+\s*$|~{3,}|:?-+:?\s*\|)/;
const NUMBER = /^(\d{1,9})([.)])/;

function escapeLineStart(text: string): string {
	return text.replace(new RegExp(LINE_START, "gm"), "\\$1").replace(new RegExp(NUMBER, "gm"), "$1\\$2");
}

/** The same for the first line only. */
export function escapeStart(text: string): string {
	return text.replace(LINE_START, "\\$1").replace(NUMBER, "$1\\$2");
}

const EMPHASIS = new Set(["strong", "em", "strike"]);

/** Emphasis around the spaces at its ends has no Markdown form; the spaces go outside, where they look the same. */
function hoistSpaces(nodes: readonly Node[]): Node[] {
	const pieces: Node[] = [];
	for (const node of nodes) {
		if (!node.isText || node.marks.some((mark) => mark.type.name === "code")) {
			pieces.push(node);
			continue;
		}
		const parts = node.text?.match(/^\s+|\s+$|\S(?:.*\S)?/gsu) ?? [];
		let at = 0;
		for (const part of parts) {
			pieces.push(node.cut(at, at + part.length));
			at += part.length;
		}
	}
	return pieces.map((node, index) => {
		if (!node.isText || /\S/.test(node.text ?? "") || node.marks.some((mark) => mark.type.name === "code")) return node;
		const kept = node.marks.filter((mark) => {
			if (!EMPHASIS.has(mark.type.name)) return true;
			return covers(pieces, index, -1, mark) && covers(pieces, index, 1, mark);
		});
		return node.mark(kept);
	});
}

/** Whether the mark goes on, in one direction, to something that is not a space. */
function covers(pieces: readonly Node[], index: number, step: number, mark: Mark): boolean {
	for (let i = index + step; i >= 0 && i < pieces.length; i += step) {
		const piece = pieces[i];
		if (!mark.isInSet(piece.marks)) return false;
		if (!piece.isText || /\S/.test(piece.text ?? "")) return true;
	}
	return false;
}

function write(nodes: readonly Node[], open: readonly Mark[], place: Place): string {
	const pieces: { text: string; emphasis: boolean }[] = [];
	let index = 0;
	while (index < nodes.length) {
		const rest = nodes[index].marks.filter((mark) => !mark.isInSet(open));
		if (rest.length === 0) {
			const text = leaf(nodes[index], place);
			const last = pieces[pieces.length - 1]?.text ?? "";
			// `[[1]](u)` is a web link with brackets in its text.
			const isTarget = text.startsWith("(") && (place.spelling?.expand(last) ?? last).endsWith("]]");
			pieces.push({ text: isTarget ? `\\${text}` : text, emphasis: false });
			index++;
			continue;
		}
		const outermost = rest.length > 1 ? place.spelling?.outermost(rest, nodes.slice(index)) : undefined;
		if (outermost) rest.sort((a, b) => Number(b.eq(outermost)) - Number(a.eq(outermost)));
		let best = rest[0];
		let end = index;
		for (const mark of rest) {
			// Code goes innermost, and ends where any other mark begins or ends.
			const isCode = mark.type.name === "code";
			if (isCode && rest.length > 1) continue;
			let stop = index + 1;
			while (stop < nodes.length && (isCode ? sameMarkSet(nodes[stop], nodes[index]) : mark.isInSet(nodes[stop].marks))) stop++;
			if (stop > end) {
				best = mark;
				end = stop;
			}
		}
		pieces.push({ text: wrap(best, nodes.slice(index, end), open, place), emphasis: EMPHASIS.has(best.type.name) });
		index = end;
	}
	if (place.style.force) {
		for (const [at, piece] of pieces.entries()) {
			if (!piece.emphasis) continue;
			const before = pieces[at - 1];
			const after = pieces[at + 1];
			if (before && !before.emphasis) before.text = before.text.replace(/[\p{L}\p{N}]$/u, reference);
			if (after && !after.emphasis) after.text = after.text.replace(/^[\p{L}\p{N}]/u, reference);
		}
	}
	return pieces.map((piece) => piece.text).join("");
}

function reference(char: string): string {
	return `&#${char.codePointAt(0)};`;
}

function sameMarkSet(a: Node, b: Node): boolean {
	return a.marks.length === b.marks.length && a.marks.every((mark) => mark.isInSet(b.marks));
}

function wrap(mark: Mark, nodes: readonly Node[], open: readonly Mark[], place: Place): string {
	const inner = () => write(nodes, [...open, mark], place);
	const old = place.spelling?.delimiters(mark, nodes);
	/** Emphasis can neither open nor close on a space, and a link that begins inside of it may have left one at its end. */
	const emphasis = (open: string, close: string) => inner().replace(/^(\s*)(.*?)(\s*)$/s, (_text, before, text, after) => `${before}${open}${text}${close}${after}`);
	if (old && EMPHASIS.has(mark.type.name)) return emphasis(...old);
	if (old && mark.type.name !== "code") return `${old[0]}${inner()}${old[1]}`;
	switch (mark.type.name) {
		case "strong":
			return emphasis("**", "**");
		case "em":
			return emphasis(place.style.em, place.style.em);
		case "strike":
			return emphasis("~~", "~~");
		case "code": {
			let text = nodes.map((node) => (node.isText ? node.text : leaf(node, place))).join("");
			if (place.cell) text = text.replaceAll("|", "\\|");
			if (old) return `${old[0]}${text}${old[1]}`;
			const shown = place.spelling?.expand(text) ?? text;
			const fence = shown.includes("`") ? longest(shown, "`", 1) : "`";
			if (/^`|`$/.test(shown) || (/^ .*[^ ].* $/s.test(shown) && shown.length > 2)) text = ` ${text} `;
			return `${fence}${text}${fence}`;
		}
		case "link": {
			const { href, title, auto, ref } = mark.attrs as { href: string; title: string | null; auto: boolean; ref: string | null };
			if (auto) return nodes.map((node) => (node.isText ? node.text : leaf(node, place))).join("");
			if (ref !== null) return `[${inner()}][${ref}]`;
			return `[${inner()}](${destination(href)}${title === null ? "" : ` ${quoted(title)}`})`;
		}
		default:
			throw new Error(`No Markdown form for ${mark.type.name}`);
	}
}

export function destination(href: string): string {
	if (/^[^\s<>()\\]+$/.test(href) && !href.startsWith("<")) return href;
	if (/[\n\r]/.test(href)) return encodeURI(href);
	return `<${href.replace(/[<>\\]/g, "\\$&")}>`;
}

function quoted(title: string): string {
	return `"${title.replace(/["\\]/g, "\\$&").replace(/\n\s*\n/g, "\n")}"`;
}

function leaf(node: Node, place: Place): string {
	switch (node.type.name) {
		case "text":
			return textToMarkdown(node.text ?? "", place);
		case "hard_break":
			return place.line || node.attrs.form === "<br>" ? "<br>" : node.attrs.form === "  " ? "  \n" : "\\\n";
		case "image": {
			const { src, alt, title } = node.attrs as { src: string; alt: string; title: string | null };
			const text = `![${alt.replace(/[[\]\\]/g, "\\$&").replace(/\s*\n\s*/g, " ")}](${destination(src)}${title ? ` ${quoted(title)}` : ""})`;
			return place.cell ? text.replaceAll("|", "\\|") : text;
		}
		case "math_inline": {
			const fence = node.attrs.display ? "$$" : "$";
			const text = `${fence}${node.attrs.tex}${fence}`;
			return place.cell ? text.replace(/(?<!\\)\|/g, "\\|") : text;
		}
		case "raw_inline":
			return node.attrs.source;
		case "wikilink":
			// Other programs end the cell at a bare pipe.
			return place.cell ? node.attrs.raw.replace(/(?<!\\)\|/g, "\\|") : node.attrs.raw;
		default:
			throw new Error(`No Markdown form for ${node.type.name}`);
	}
}

export function textToMarkdown(text: string, place: Pick<Place, "style" | "cell">): string {
	const line = text.replace(/[\n\r]+/g, " ");
	if (place.style.escape) {
		return line
			.replace(/[\\`*_[\]<$|]|~(?=~|$)|(?<=~|^)~|&(?=[#a-zA-Z])/g, "\\$&")
			.replace(/!$/, "\\!")
			.replace(/(https?|ftp|mailto)(?=:)/gi, (scheme) => `${scheme}\\`)
			.replace(/\bwww(?=\.)/gi, (www) => `${www}\\`)
			.replace(/(?<=[\w.+-])@(?=[\w-])/g, "\\@");
	}
	return place.cell ? line.replace(/(?<!\\)\|/g, "\\|") : line;
}
