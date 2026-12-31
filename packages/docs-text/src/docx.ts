/**
 * Word export: the rich document as WordprocessingML with Word's own heading, list, and table structures.
 * Formulas are written as their TeX, diagrams as their source, and Markdown without a rich form as itself.
 */
import { strToU8, zipSync } from "fflate";
import type { Mark, Node } from "prosemirror-model";

export interface DocxImage {
	bytes: Uint8Array;
	extension: "png" | "jpeg" | "gif";
	/** In CSS pixels. */
	width: number;
	height: number;
}

const NS =
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const EMU = 9525;
/** The text width of the page, in pixels and in twentieths of a point. */
const PAGE_PX = 602;
const PAGE_TWIPS = 9026;
const TWIPS_PER_PX = 15;
/** The left and right cell margins of the TableGrid style together. */
const CELL_MARGINS = 200;
/** The width an image keeps when words need the rest of the page: an inch. */
const IMAGE_TWIPS = 1440;
/** Word refuses a longer screen tip. */
const TOOLTIP_LENGTH = 260;

/** XML text; characters XML 1.0 cannot hold are left out. */
export function xml(text: string): string {
	return text
		.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
		.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);
}

/**
 * An address as a valid URI reference, percent-encoding only what is not one already: Word may call a file with any
 * other relationship target corrupt. Undefined for an address nothing can open: executable, empty, or malformed.
 */
function linkTarget(href: string): string | undefined {
	let address = href.trim();
	if (address === "" || /^(?:javascript|data|vbscript):/i.test(address.replace(/[\0- ]/g, ""))) return undefined;
	// Authorities that are not plain ASCII (a Chinese host name, backslashes, no slashes) are for the URL parser.
	if (
		/^(?:https?|ftp|file):/i.test(address) &&
		!/^\w+:\/\/(?:[\w.~%!$&'()*+,;=:-]*@)?(?:[\w.~-]*|\[[\da-f:.]+\])(?::\d*)?(?:[/?#]|$)/i.test(address)
	) {
		address = parseUrl(address)?.href ?? "";
		if (address === "") return undefined;
	}
	const authority = /^(?:[a-z][a-z\d+.-]*:)?\/\/[^/?#\\]*/i.exec(address)?.[0] ?? "";
	// Brackets belong to an IPv6 host only.
	if (/\[.*@/.test(authority)) return undefined;
	const [rest, ...fragment] = address.slice(authority.length).split("#");
	let target = encode(authority, /%(?![\da-fA-F]{2})|[^\w.~:/@!$&'()*+,;=%[\]-]/gu) + encode(rest);
	if (fragment.length > 0) target += `#${encode(fragment.join("%23"))}`;
	if (/^[a-z][a-z\d+.-]*:/i.test(target)) return parseUrl(target) ? target : undefined;
	if (target.startsWith("//")) return parseUrl(`https:${target}`) ? target : undefined;
	// What stands before a colon in the first segment would be read as a scheme.
	return /^[^/?#]*:/.test(target) ? `./${target}` : target;
}

function encode(text: string, invalid = /%(?![\da-fA-F]{2})|[^\w.~:/?@!$&'()*+,;=%-]/gu): string {
	return text.replace(/[\uD800-\uDFFF]/gu, "\uFFFD").replace(invalid, encodeURIComponent);
}

function parseUrl(address: string): URL | undefined {
	return URL.canParse(address) ? new URL(address) : undefined;
}

/** The anchor GitHub gives a heading; repeated ones are numbered by the caller. */
function slug(heading: Node): string {
	return heading
		.textBetween(0, heading.content.size, "", (leaf) => (leaf.type.name === "math_inline" ? leaf.attrs.tex : leaf.type.name === "wikilink" ? plain(leaf) : ""))
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{Nd}\p{M}_ -]/gu, "")
		.replaceAll(" ", "-");
}

/** Bookmark names for the headings the document links to: by the heading's anchor, and by its number in the document. */
function headingBookmarks(doc: Node): { byAnchor: Map<string, string>; byHeading: Map<number, string> } {
	const headings = new Map<string, number>();
	const repeats = new Map<string, number>();
	const linked = new Set<string>();
	let count = 0;
	doc.descendants((node) => {
		if (node.type.name === "heading") {
			const base = slug(node);
			let anchor = base;
			let repeat = repeats.get(base) ?? 0;
			while (headings.has(anchor)) anchor = `${base}-${++repeat}`;
			repeats.set(base, repeat);
			headings.set(anchor, count++);
		}
		for (const mark of node.marks) if (mark.type.name === "link" && mark.attrs.href.startsWith("#")) linked.add(anchorOf(mark.attrs.href));
	});
	const byAnchor = new Map<string, string>();
	const byHeading = new Map<number, string>();
	for (const anchor of linked) {
		const heading = anchor === "" ? undefined : headings.get(anchor);
		if (heading === undefined) continue;
		byAnchor.set(anchor, `heading_${heading + 1}`);
		byHeading.set(heading, `heading_${heading + 1}`);
	}
	return { byAnchor, byHeading };
}

function anchorOf(href: string): string {
	const fragment = href.slice(1);
	try {
		return decodeURIComponent(fragment).toLowerCase();
	} catch {
		// A stray "%": the fragment is not percent-encoded.
		return fragment.toLowerCase();
	}
}

/** Consecutive inline nodes of one link, or one node outside links. */
interface Piece {
	nodes: Node[];
	/** The opening tag of the link, when it leads somewhere. */
	open?: string;
	/** Written after the text of a link that must not or cannot be opened. */
	note: string;
}

interface Place {
	style?: string;
	quote: number;
	list?: { num: number; level: number };
	/** Indentation of what follows the first paragraph of a list item. */
	indent: number;
}

class Writer {
	readonly relations: string[] = [];
	readonly media: Record<string, Uint8Array> = {};
	/** For each list its kind and its first number. */
	readonly lists: { ordered: boolean; start: number; level: number }[] = [];
	private readonly targets = new Map<string, string>();
	private readonly embedded = new Map<string, string>();
	private drawings = 0;

	private headings = 0;

	private readonly images: ReadonlyMap<string, DocxImage>;
	private readonly bookmarks: ReturnType<typeof headingBookmarks>;

	constructor(doc: Node, images: ReadonlyMap<string, DocxImage>) {
		this.images = images;
		this.bookmarks = headingBookmarks(doc);
	}

	private relate(type: string, target: string, external: boolean): string {
		const key = `${type} ${target}`;
		const known = this.targets.get(key);
		if (known) return known;
		const id = `rId${this.relations.length + 10}`;
		this.targets.set(key, id);
		this.relations.push(
			`<Relationship Id="${id}" Type="${REL}/${type}" Target="${xml(target)}"${external ? ' TargetMode="External"' : ""}/>`,
		);
		return id;
	}

	blocks(parent: Node, place: Place): string {
		let out = "";
		parent.forEach((node) => {
			out += this.block(node, place);
		});
		return out;
	}

	private block(node: Node, place: Place): string {
		switch (node.type.name) {
			case "paragraph":
				return paragraph(place, this.inline(node));
			case "heading":
				return paragraph({ ...place, style: `Heading${node.attrs.level}` }, this.heading(node));
			case "blockquote":
				return this.blocks(node, { ...place, quote: place.quote + 1 });
			case "bullet_list":
			case "ordered_list":
				return this.list(node, place);
			case "code_block":
			case "math_block":
				return paragraph({ ...place, style: "Code" }, lines(node.textContent, ""));
			case "raw_block":
				return paragraph({ ...place, style: "Code" }, lines(node.attrs.source, ""));
			case "divider":
				return '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr></w:pPr></w:p>';
			case "table":
				return this.table(node);
			default:
				throw new Error(`No Word form for ${node.type.name}`);
		}
	}

	/** Every heading comes through here, in document order: that is how it finds its bookmark. */
	private heading(node: Node): string {
		const number = this.headings++;
		const name = this.bookmarks.byHeading.get(number);
		const content = this.inline(node);
		return name ? `<w:bookmarkStart w:id="${number}" w:name="${name}"/>${content}<w:bookmarkEnd w:id="${number}"/>` : content;
	}

	private list(node: Node, place: Place): string {
		const level = Math.min(8, place.list ? place.list.level + 1 : Math.round(place.indent / 360));
		this.lists.push({ ordered: node.type.name === "ordered_list", start: node.attrs.start ?? 1, level });
		const num = this.lists.length;
		let out = "";
		node.forEach((item) => {
			const inside: Place = { quote: place.quote, indent: (level + 1) * 360 };
			const { checked } = item.attrs;
			item.forEach((child, _offset, index) => {
				if (index > 0 || !child.isTextblock || child.type.spec.code) {
					out += this.block(child, inside);
				} else if (checked === null) out += this.block(child, { quote: place.quote, indent: 0, list: { num, level } });
				else {
					const heading = child.type.name === "heading";
					const content = heading ? this.heading(child) : this.inline(child);
					out += paragraph(
						{ ...inside, style: heading ? `Heading${child.attrs.level}` : undefined },
						run(checked ? "☑ " : "☐ ", "") + content,
					);
				}
			});
		});
		return out;
	}

	private table(node: Node): string {
		const widths = this.columnWidths(node);
		const total = widths.reduce((sum, width) => sum + width, 0);
		let out = `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${total}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${widths.map((width) => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>`;
		node.forEach((row, _offset, index) => {
			out += `<w:tr>${index === 0 ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}`;
			row.forEach((cell, _at, column) => {
				const width = widths[column];
				const room = Math.max(1, Math.floor((width - CELL_MARGINS) / TWIPS_PER_PX));
				const align = cell.attrs.align ? `<w:jc w:val="${cell.attrs.align}"/>` : "";
				const shade = index === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : "";
				out += `<w:tc><w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shade}</w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/>${align}</w:pPr>${this.inline(cell, index === 0 ? "<w:b/>" : "", room)}</w:p></w:tc>`;
			});
			out += "</w:tr>";
		});
		// Word needs a paragraph between two tables and after the last.
		return `${out}</w:tbl><w:p/>`;
	}

	private columnWidths(table: Node): number[] {
		const columns: { word: number; line: number }[] = [];
		table.forEach((row, _offset, index) => {
			row.forEach((cell, _at, column) => {
				const size = this.measure(cell, index === 0, Math.min(IMAGE_TWIPS, PAGE_TWIPS / row.childCount - CELL_MARGINS));
				const widest = columns[column] ?? { word: 0, line: 0 };
				columns[column] = { word: Math.max(widest.word, size.word), line: Math.max(widest.line, size.line) };
			});
		});
		// Our character widths are estimates, and Word splits a word that is a hair too wide: 4 % and a point on top.
		const outer = (width: number) => Math.ceil(width * 1.04) + 20 + CELL_MARGINS;
		return share(
			columns.map(({ word }) => outer(word)),
			columns.map(({ line }) => Math.min(PAGE_TWIPS, outer(line))),
		);
	}

	/** The widest unbreakable word and the widest line of a cell. An image shrinks to its column, so it asks for `imageRoom` at most. */
	private measure(cell: Node, header: boolean, imageRoom: number): { word: number; line: number } {
		const ruler = new Ruler();
		for (const { nodes, note } of this.pieces(cell)) {
			for (const node of nodes) {
				const has = (name: string) => node.marks.some((mark) => mark.type.name === name);
				const font = has("code") ? "code" : header || has("strong") ? "bold" : "text";
				const image = node.type.name === "image" ? this.images.get(node.attrs.src) : undefined;
				if (image) {
					const width = Math.min(PAGE_PX, image.width) * TWIPS_PER_PX;
					ruler.box(Math.min(width, imageRoom), width);
				} else if (node.type.name === "hard_break") ruler.newline();
				else if (node.type.name === "math_inline") ruler.text(node.attrs.tex, "math");
				else ruler.text(plain(node), font);
			}
			ruler.text(note, header ? "bold" : "text");
		}
		return ruler.done();
	}

	private pieces(parent: Node): Piece[] {
		const pieces: Piece[] = [];
		let last: Mark | undefined;
		parent.forEach((node) => {
			const link = node.marks.find((mark) => mark.type.name === "link");
			if (link && last?.eq(link)) pieces[pieces.length - 1].nodes.push(node);
			else pieces.push({ nodes: [node], note: "", open: link && this.openLink(link) });
			last = link;
		});
		for (const piece of pieces) {
			const link = piece.nodes[0].marks.find((mark) => mark.type.name === "link");
			if (!link || piece.open || link.attrs.href === "") continue;
			// An autolink already shows its address.
			if (piece.nodes.map(plain).join("") !== link.attrs.href) piece.note = ` (${link.attrs.href})`;
		}
		return pieces;
	}

	private openLink(link: Mark): string | undefined {
		const href: string = link.attrs.href;
		const title = link.attrs.title ? ` w:tooltip="${xml(link.attrs.title.slice(0, TOOLTIP_LENGTH))}"` : "";
		const bookmark = href.startsWith("#") ? this.bookmarks.byAnchor.get(anchorOf(href)) : undefined;
		if (bookmark) return `<w:hyperlink w:anchor="${bookmark}"${title}>`;
		const target = linkTarget(href);
		return target === undefined ? undefined : `<w:hyperlink r:id="${this.relate("hyperlink", target, true)}"${title}>`;
	}

	/** `room` is the width for images, in pixels. */
	private inline(parent: Node, base = "", room = PAGE_PX): string {
		let out = "";
		for (const { nodes, open, note } of this.pieces(parent)) {
			const content = nodes.map((node) => this.leaf(node, properties(node.marks, base, open !== undefined), room)).join("");
			out += open ? `${open}${content}</w:hyperlink>` : content;
			if (note) out += run(note, base);
		}
		return out;
	}

	private leaf(node: Node, props: string, room: number): string {
		switch (node.type.name) {
			case "text":
			case "raw_inline":
			case "wikilink":
				return run(plain(node), props);
			case "hard_break":
				return "<w:r><w:br/></w:r>";
			case "math_inline":
				return run(node.attrs.tex, '<w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>');
			case "image": {
				const image = this.images.get(node.attrs.src);
				return image ? this.drawing(node.attrs.src, node.attrs.alt, image, room) : run(plain(node), props);
			}
			default:
				throw new Error(`No Word form for ${node.type.name}`);
		}
	}

	private drawing(src: string, alt: string, image: DocxImage, room: number): string {
		let relation = this.embedded.get(src);
		if (!relation) {
			const target = `media/image${this.embedded.size + 1}.${image.extension}`;
			this.media[`word/${target}`] = image.bytes;
			relation = this.relate("image", target, false);
			this.embedded.set(src, relation);
		}
		const id = ++this.drawings;
		const scale = Math.min(1, room / image.width);
		const size = `cx="${Math.round(image.width * scale * EMU)}" cy="${Math.round(image.height * scale * EMU)}"`;
		return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent ${size}/><wp:docPr id="${id}" name="Image ${id}" descr="${xml(alt)}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Image ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relation}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ${size}/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
	}
}

/** The text of an inline node, with what is written for an image that is missing. */
function plain(node: Node): string {
	switch (node.type.name) {
		case "raw_inline":
			return node.attrs.source;
		case "wikilink":
			return node.attrs.alias ?? node.attrs.target;
		case "image":
			return `[${node.attrs.alt || "Image"}: ${node.attrs.src}]`;
		default:
			return node.text ?? "";
	}
}

/**
 * Column widths that fill the page. No column is narrower than its longest word while those fit; when they do not, only
 * the widest columns give way. What is left over goes to the columns whose lines are longer than that.
 */
function share(words: readonly number[], linesOf: readonly number[]): number[] {
	const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
	const spare = PAGE_TWIPS - sum(words);
	let widths: number[];
	if (spare < 0) {
		let room = PAGE_TWIPS;
		let cap = 0;
		for (const [index, word] of words.toSorted((a, b) => a - b).entries()) {
			cap = room / (words.length - index);
			if (word > cap) break;
			room -= word;
		}
		widths = words.map((word) => Math.floor(Math.min(word, cap)));
	} else {
		const wanted = linesOf.map((line, column) => line - words[column]);
		const all = sum(wanted);
		widths =
			spare < all
				? words.map((word, column) => Math.floor(word + (spare * wanted[column]) / all))
				: linesOf.map((line) => Math.floor(line + ((spare - all) * line) / sum(linesOf)));
	}
	// The rest of the rounding.
	widths[widths.indexOf(Math.max(...widths))] += PAGE_TWIPS - sum(widths);
	return widths;
}

/** 11 points. */
const EM = 220;
/** Advance widths of Calibri for U+0020 to U+007E, in 2048ths of an em. */
const CALIBRI = [
	463, 667, 821, 1020, 1038, 1464, 1397, 452, 621, 621, 1020, 1020, 511, 627, 517, 791, 1038, 1038, 1038, 1038, 1038, 1038, 1038, 1038,
	1038, 1038, 548, 548, 1020, 1020, 1020, 949, 1831, 1185, 1114, 1092, 1260, 1000, 941, 1292, 1276, 516, 653, 1064, 861, 1751, 1322, 1356,
	1058, 1378, 1112, 941, 998, 1314, 1162, 1822, 1063, 998, 959, 628, 791, 628, 1020, 1020, 596, 981, 1076, 866, 1076, 1019, 625, 964, 1076,
	470, 490, 931, 470, 1636, 1076, 1080, 1076, 1076, 714, 801, 686, 1076, 925, 1464, 887, 927, 809, 644, 943, 644, 1020,
];
/** Bold Calibri and Cambria Math against Calibri; Consolas has one width for all characters. */
const FONTS = { text: 1, bold: 1.06, math: 1.2, code: 1 };
const WIDE = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFF}]/u;
/** Chinese punctuation that cannot start a line, and that cannot end one. */
const CLOSING = /[、。，．：；！？）］｝」』】〕》〉”’…]/;
const OPENING = /[（［｛「『【〔《〈“‘]/;

/** Estimates the widths of text in twips, rather too wide than too narrow. Words may run across nodes. */
class Ruler {
	private word = 0;
	private line = 0;
	private widestWord = 0;
	private widestLine = 0;
	private before = "";
	private hyphenated = false;

	text(text: string, font: keyof typeof FONTS): void {
		for (const char of text) {
			const width = font === "code" && !WIDE.test(char) ? 0.55 * EM : advance(char) * FONTS[font];
			const letter = /[\p{L}\p{N}]/u.test(char);
			if (/[ \t\r\n]/.test(char)) this.endWord();
			else {
				const wide = WIDE.test(char) || WIDE.test(this.before);
				if ((wide && !CLOSING.test(char) && !OPENING.test(this.before)) || (this.hyphenated && letter)) this.endWord();
				this.word += width;
			}
			this.line += width;
			// "-5" and "--flag" stay whole.
			this.hyphenated = char === "-" && /[\p{L}\p{N}]/u.test(this.before);
			this.before = char;
		}
	}

	/** Something that does not break: `least` is what it needs, `width` what it would like. */
	box(least: number, width: number): void {
		this.endWord();
		this.word = least;
		this.endWord();
		this.line += width;
	}

	newline(): void {
		this.endWord();
		this.widestLine = Math.max(this.widestLine, this.line);
		this.line = 0;
	}

	done(): { word: number; line: number } {
		this.newline();
		return { word: this.widestWord, line: Math.max(this.widestLine, this.widestWord) };
	}

	private endWord(): void {
		this.widestWord = Math.max(this.widestWord, this.word);
		this.word = 0;
		this.before = "";
		this.hyphenated = false;
	}
}

function advance(char: string): number {
	const ascii = CALIBRI[(char.codePointAt(0) ?? 0) - 32];
	if (ascii !== undefined) return (ascii / 2048) * EM;
	if (/[\p{M}\p{Cf}]/u.test(char)) return 0;
	return !WIDE.test(char) && /[\p{L}\p{N}]/u.test(char) ? 0.75 * EM : EM;
}

function properties(marks: readonly Mark[], base: string, live: boolean): string {
	const has = (name: string) => marks.some((mark) => mark.type.name === name);
	// The order of the schema: style, fonts, bold, italic, strike.
	return `${live ? '<w:rStyle w:val="Hyperlink"/>' : ""}${has("code") ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : ""}${base || (has("strong") ? "<w:b/>" : "")}${has("em") ? "<w:i/>" : ""}${has("strike") ? "<w:strike/>" : ""}`;
}

function run(text: string, props: string): string {
	return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ""}<w:t xml:space="preserve">${xml(text)}</w:t></w:r>`;
}

function lines(text: string, props: string): string {
	return text
		.split("\n")
		.map((line) => run(line, props))
		.join("<w:r><w:br/></w:r>");
}

function paragraph(place: Place, content: string): string {
	const style = place.style ?? (place.quote > 0 ? "Quote" : place.list ? "ListParagraph" : undefined);
	const indent = place.indent + place.quote * 360;
	const props = [
		style ? `<w:pStyle w:val="${style}"/>` : "",
		place.list ? `<w:numPr><w:ilvl w:val="${place.list.level}"/><w:numId w:val="${place.list.num}"/></w:numPr>` : "",
		!place.list && indent > 0 ? `<w:ind w:left="${indent}"/>` : "",
	].join("");
	return `<w:p>${props ? `<w:pPr>${props}</w:pPr>` : ""}${content}</w:p>`;
}

function numbering(lists: Writer["lists"]): string {
	const level = (ordered: boolean, i: number) => {
		const format = ordered ? ["decimal", "lowerLetter", "lowerRoman"][i % 3] : "bullet";
		const text = ordered ? `%${i + 1}.` : ["•", "◦", "▪"][i % 3];
		return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${(i + 1) * 360}" w:hanging="360"/></w:pPr></w:lvl>`;
	};
	const abstract = (id: number, ordered: boolean) =>
		`<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${Array.from({ length: 9 }, (_, i) => level(ordered, i)).join("")}</w:abstractNum>`;
	const nums = lists.map(
		(list, i) =>
			`<w:num w:numId="${i + 1}"><w:abstractNumId w:val="${list.ordered ? 1 : 0}"/>${list.ordered ? `<w:lvlOverride w:ilvl="${list.level}"><w:startOverride w:val="${list.start}"/></w:lvlOverride>` : ""}</w:num>`,
	);
	return `${HEAD}<w:numbering ${NS}>${abstract(0, false)}${abstract(1, true)}${nums.join("")}</w:numbering>`;
}

function styles(): string {
	const style = (id: string, name: string, paragraphProps: string, runProps: string, based = '<w:basedOn w:val="Normal"/>') =>
		`<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${name}"/>${based}<w:qFormat/><w:pPr>${paragraphProps}</w:pPr><w:rPr>${runProps}</w:rPr></w:style>`;
	const sizes = [36, 28, 24, 22, 22, 22];
	const border = (side: string) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
	return `${HEAD}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${sizes
		.map((size, i) => style(`Heading${i + 1}`, `heading ${i + 1}`, `<w:keepNext/><w:spacing w:before="280" w:after="100"/><w:outlineLvl w:val="${i}"/>`, `<w:b/><w:sz w:val="${size}"/>`))
		.join("")}${style("ListParagraph", "List Paragraph", '<w:spacing w:after="60"/>', "")}${style("Quote", "Quote", '<w:pBdr><w:left w:val="single" w:sz="12" w:space="8" w:color="BFBFBF"/></w:pBdr>', '<w:color w:val="595959"/>')}${style("Code", "Code", '<w:shd w:val="clear" w:color="auto" w:fill="F5F5F3"/><w:spacing w:line="252" w:lineRule="auto"/>', '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/>')}<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders><w:tblCellMar><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`;
}

/** Every image address of the document, for loading them before `toDocx`. */
export function imageSources(doc: Node): string[] {
	const found = new Set<string>();
	doc.descendants((node) => {
		if (node.type.name === "image") found.add(node.attrs.src);
	});
	return [...found];
}

/** Images missing from the map are written as their address. */
export function toDocx(doc: Node, images: ReadonlyMap<string, DocxImage> = new Map()): Uint8Array {
	const writer = new Writer(doc, images);
	const body = writer.blocks(doc, { quote: 0, indent: 0 });
	const document = `${HEAD}<w:document ${NS}><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
	const part = (name: string, type: string) => `<Override PartName="/word/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`;
	const relations = (content: string) => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${content}</Relationships>`;
	const files: Record<string, string> = {
		"[Content_Types].xml": `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="gif" ContentType="image/gif"/>${part("document", "document.main")}${part("styles", "styles")}${part("numbering", "numbering")}${part("settings", "settings")}</Types>`,
		"_rels/.rels": relations(`<Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/>`),
		"word/document.xml": document,
		"word/styles.xml": styles(),
		"word/numbering.xml": numbering(writer.lists),
		// Without a compatibility mode Word treats the file as one of Word 2007.
		"word/settings.xml": `${HEAD}<w:settings ${NS}><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
		"word/_rels/document.xml.rels": relations(
			`<Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/><Relationship Id="rId3" Type="${REL}/settings" Target="settings.xml"/>${writer.relations.join("")}`,
		),
	};
	return zipSync({ ...Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])), ...writer.media });
}
