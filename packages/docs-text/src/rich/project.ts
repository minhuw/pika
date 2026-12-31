import { decodeNamedCharacterReference } from "decode-named-character-reference";
import type { BlockContent, DefinitionContent, List, ListItem, Nodes, PhrasingContent, RootContent, Table, Text } from "mdast";
import type { Mark, Node } from "prosemirror-model";
import { type Refs, span } from "../parse.ts";
import { schema, wikilinkNode } from "./schema.ts";

/**
 * Where a rich node lives in the Markdown source, as offsets from the start of its top-level block. `children` runs
 * parallel to the node's children. For a node with inline content, unit `i` (a UTF-16 unit of text, or one inline
 * leaf) comes from `starts[i]..ends[i]`, and `textFrom..textTo` is the whole region its content is written in.
 */
export interface Info {
	from: number;
	to: number;
	children?: Info[];
	text?: TextInfo;
	/** An empty paragraph: it has no characters of its own, only surplus blank lines. */
	blank?: boolean;
}
export interface TextInfo {
	textFrom: number;
	textTo: number;
	starts: number[];
	ends: number[];
	/** The marks that have delimiters. Left out where there are none by nature, as in code. */
	wraps?: Wrap[];
}

/** One mark of the source around units `start..end`. Its delimiters are `from..open` and `close..to`. */
export interface Wrap {
	mark: Mark;
	start: number;
	end: number;
	from: number;
	open: number;
	close: number;
	to: number;
}

/** The source has a form this projection does not map; the block is then shown as its source. */
export class UnmappedError extends Error {}

type Container = { quote: true } | { quote: false; width: number };
type Block = BlockContent | DefinitionContent | RootContent;

interface Context {
	source: string;
	refs: Refs;
	containers: readonly Container[];
	inCell: boolean;
}

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const LINE = /\r\n|\n|\r/g;

export function newlines(source: string, from: number, to: number): number {
	return source.slice(from, to).match(LINE)?.length ?? 0;
}

/** Projects one top-level block. `source` offsets of the result are relative to `base`. */
export function projectBlock(source: string, node: RootContent, refs: Refs): { node: Node; info: Info } {
	const context: Context = { source, refs, containers: [], inCell: false };
	try {
		const result = project(context, node as Block);
		rebase(result.info, result.info.from);
		return result;
	} catch (error) {
		if (!(error instanceof UnmappedError)) throw error;
		const result = raw(context, node, "unmapped");
		rebase(result.info, result.info.from);
		return result;
	}
}

function rebase(info: Info, base: number): void {
	info.from -= base;
	info.to -= base;
	if (info.text) {
		const { text } = info;
		text.textFrom -= base;
		text.textTo -= base;
		for (let i = 0; i < text.starts.length; i++) {
			text.starts[i] -= base;
			text.ends[i] -= base;
		}
		for (const wrap of text.wraps ?? []) {
			wrap.from -= base;
			wrap.open -= base;
			wrap.close -= base;
			wrap.to -= base;
		}
	}
	if (info.children) for (const child of info.children) rebase(child, base);
}

function project(context: Context, node: Block): { node: Node; info: Info } {
	const { source } = context;
	const { from, to } = span(node);
	switch (node.type) {
		case "paragraph": {
			// The paragraph of a task that begins with a mark is said to begin with the checkbox.
			const textFrom = node.children[0] ? span(node.children[0]).from : from;
			const text = inline(context, node.children, textFrom, trailing(source, to));
			return { node: schema.nodes.paragraph.create(null, text.nodes), info: { from: textFrom, to: text.info.textTo, text: text.info } };
		}
		case "heading": {
			const first = node.children[0];
			const last = node.children[node.children.length - 1];
			let textFrom: number;
			let textTo: number;
			if (first && last) {
				textFrom = span(first).from;
				textTo = trailing(source, span(last).to);
			} else {
				textFrom = from + node.depth;
				while (textFrom < to && source[textFrom] === " ") textFrom++;
				textTo = textFrom;
			}
			const text = inline(context, node.children, textFrom, textTo);
			return {
				node: schema.nodes.heading.create({ level: node.depth }, text.nodes),
				info: { from, to: Math.max(to, text.info.textTo), text: text.info },
			};
		}
		case "thematicBreak":
			return { node: schema.nodes.divider.create(), info: { from, to } };
		case "blockquote": {
			const inner = { ...context, containers: [...context.containers, { quote: true } as const] };
			const content = flow(inner, node.children, from, to);
			return { node: schema.nodes.blockquote.create(null, content.nodes), info: { from, to: Math.max(to, content.to), children: content.infos } };
		}
		case "list":
			return list(context, node);
		case "code": {
			const fenced = /^[`~]/.test(source.slice(from, from + 1));
			const info = [node.lang, node.meta].filter(Boolean).join(" ");
			const lines = codeLines(context, node.value, from, to, fenced);
			return { node: schema.nodes.code_block.create({ info }, node.value ? schema.text(node.value) : null), info: { from, to, text: lines } };
		}
		case "math": {
			if (node.meta) throw new UnmappedError("text after the opening $$");
			const lines = codeLines(context, node.value, from, to, true);
			return { node: schema.nodes.math_block.create(null, node.value ? schema.text(node.value) : null), info: { from, to, text: lines } };
		}
		case "table":
			return table(context, node);
		case "html":
		case "definition":
		case "footnoteDefinition":
			return raw(context, node, node.type);
		default:
			throw new UnmappedError(`block ${node.type}`);
	}
}

function raw(context: Context, node: Nodes, kind: string): { node: Node; info: Info } {
	const { from, to } = span(node);
	return { node: schema.nodes.raw_block.create({ source: dedent(context, from, to), kind }), info: { from, to } };
}

/** Paragraphs and headings keep the spaces at their end, which Markdown drops: they are there while someone types. */
function trailing(source: string, to: number): number {
	let end = to;
	while (source[end] === " " || source[end] === "\t") end++;
	return end === source.length || source[end] === "\n" || source[end] === "\r" ? end : to;
}

/**
 * The blocks of a container, with an empty paragraph for every two blank lines beyond the one that separates blocks.
 */
function flow(
	context: Context,
	children: readonly Block[],
	from: number,
	to: number,
): { nodes: Node[]; infos: Info[]; to: number } {
	const nodes: Node[] = [];
	const infos: Info[] = [];
	const blanks = (count: number, at: number) => {
		for (let i = 0; i < count; i++) {
			nodes.push(schema.nodes.paragraph.create());
			infos.push({ from: at, to: at, blank: true });
		}
	};
	let end = from;
	for (const child of children) {
		const projected = project(context, child);
		const lines = newlines(context.source, end, projected.info.from);
		if (nodes.length > 0) blanks(Math.max(0, Math.floor((lines - 2) / 2)), end);
		nodes.push(projected.node);
		infos.push(projected.info);
		end = projected.info.to;
	}
	if (nodes.length > 0) blanks(Math.floor(newlines(context.source, end, to) / 2), end);
	if (nodes.length === 0) blanks(1, to);
	return { nodes, infos, to: end };
}

function list(context: Context, node: List): { node: Node; info: Info } {
	const { from, to } = span(node);
	const items = node.children.map((item) => listItem(context, item));
	const tight = !node.spread && node.children.every((item) => !item.spread);
	const marker = items[0].marker;
	const type = node.ordered ? schema.nodes.ordered_list : schema.nodes.bullet_list;
	const attrs = node.ordered ? { start: node.start ?? 1, tight, marker } : { tight, marker };
	const infos = items.map((item) => item.info);
	return {
		node: type.create(
			attrs,
			items.map((item) => item.node),
		),
		info: { from, to: Math.max(to, infos[infos.length - 1].to), children: infos },
	};
}

function listItem(context: Context, item: ListItem): { node: Node; info: Info; marker: string } {
	const { source } = context;
	const { from, to } = span(item);
	const marker = /^(?:[-*+]|\d{1,9}([.)]))/.exec(source.slice(from, from + 11));
	if (!marker) throw new UnmappedError("list marker");
	const afterMarker = from + marker[0].length;
	let contentAt = afterMarker;
	while (source[contentAt] === " ") contentAt++;
	const gap = contentAt - afterMarker;
	const sameLine = contentAt < source.length && source[contentAt] !== "\n" && source[contentAt] !== "\r";
	const width = marker[0].length + (sameLine && gap >= 1 && gap <= 4 ? gap : 1);
	const inner: Context = { ...context, containers: [...context.containers, { quote: false, width }] };
	const kind = marker[1] ?? marker[0];
	const children = [...item.children];

	// `- [ ] ` without text is a task somebody is about to type; GFM calls it a paragraph that says "[ ]".
	const only = children[0];
	const task = only?.type === "paragraph" ? /^\[([ xX])\]\s*$/.exec(source.slice(span(only).from, span(only).to)) : null;
	if (item.checked == null && task && only) {
		const end = trailing(source, span(only).to);
		children.shift();
		const rest = children.length > 0 ? flow(inner, children, end, to) : { nodes: [], infos: [], to: end };
		const empty: Info = { from: end, to: end, text: { textFrom: end, textTo: end, starts: [], ends: [] } };
		return {
			node: schema.nodes.list_item.create({ checked: task[1] !== " " }, [schema.nodes.paragraph.create(), ...rest.nodes]),
			info: { from, to: Math.max(to, end, rest.to), children: [empty, ...rest.infos] },
			marker: kind,
		};
	}
	if (children.length === 0) {
		const at = Math.min(contentAt, sameLine ? afterMarker : contentAt);
		const empty: Info = { from: at, to: at, text: { textFrom: at, textTo: at, starts: [], ends: [] } };
		return {
			node: schema.nodes.list_item.create({ checked: item.checked ?? null }, schema.nodes.paragraph.create()),
			info: { from, to: Math.max(to, at), children: [empty] },
			marker: kind,
		};
	}
	const content = flow(inner, children, afterMarker, to);
	return {
		node: schema.nodes.list_item.create({ checked: item.checked ?? null }, content.nodes),
		info: { from, to: Math.max(to, content.to), children: content.infos },
		marker: kind,
	};
}

function table(context: Context, node: Table): { node: Node; info: Info } {
	const { source } = context;
	const inner: Context = { ...context, inCell: true };
	const align = node.align ?? [];
	// A row wider than the header is a mistake that other renderers hide by dropping cells; here the table is widened.
	const width = Math.max(...node.children.map((row) => row.children.length));
	const rows: Node[] = [];
	const infos: Info[] = [];
	for (const [index, row] of node.children.entries()) {
		const type = index === 0 ? schema.nodes.table_header : schema.nodes.table_cell;
		const cells: Node[] = [];
		const cellInfos: Info[] = [];
		for (let column = 0; column < width; column++) {
			const attrs = { align: align[column] ?? null };
			const cell = row.children[column];
			if (!cell) {
				cells.push(type.create(attrs));
				cellInfos.push({ from: span(row).to, to: span(row).to });
				continue;
			}
			const { from, to } = span(cell);
			const first = cell.children[0];
			const last = cell.children[cell.children.length - 1];
			let textFrom = first ? span(first).from : from + (source[from] === "|" ? 1 : 0);
			if (!first && source[textFrom] === " " && textFrom < to) textFrom++;
			const text = inline(inner, cell.children, textFrom, last ? span(last).to : textFrom);
			cells.push(type.create(attrs, text.nodes));
			cellInfos.push({ from, to, text: text.info });
		}
		rows.push(schema.nodes.table_row.create(null, cells));
		infos.push({ ...span(row), children: cellInfos });
	}
	return { node: schema.nodes.table.create(null, rows), info: { ...span(node), children: infos } };
}

/** Skips what the containers put in front of a line's content. A lazy line may lack some of it. */
function skipPrefix(context: Context, lineStart: number, limit: number): number {
	const { source } = context;
	let at = lineStart;
	for (const container of context.containers) {
		if (container.quote) {
			let marker = at;
			while (marker < limit && marker - at < 3 && source[marker] === " ") marker++;
			if (source[marker] === ">") {
				at = marker + 1;
				if (source[at] === " " || source[at] === "\t") at++;
			}
		} else {
			for (let i = 0; i < container.width && at < limit; i++) {
				if (source[at] === "\t") {
					at++;
					break;
				}
				if (source[at] !== " ") break;
				at++;
			}
		}
	}
	return Math.min(at, limit);
}

function dedent(context: Context, from: number, to: number): string {
	const { source } = context;
	if (context.containers.length === 0) return source.slice(from, to);
	let result = "";
	let at = from;
	while (at < to) {
		const newline = nextLine(source, at, to);
		result += source.slice(at, newline.at);
		if (newline.at < to) result += "\n";
		at = newline.next < to ? skipPrefix(context, newline.next, to) : to;
	}
	return result;
}

function nextLine(source: string, from: number, to: number): { at: number; next: number } {
	for (let at = from; at < to; at++) {
		if (source[at] === "\n") return { at, next: at + 1 };
		if (source[at] === "\r") return { at, next: source[at + 1] === "\n" ? at + 2 : at + 1 };
	}
	return { at: to, next: to };
}

/** Maps the lines of a code or math block: every line of the value ends its line of the source. */
function codeLines(context: Context, value: string, from: number, to: number, fenced: boolean): TextInfo {
	const { source } = context;
	const starts: number[] = [];
	const ends: number[] = [];
	let line = from;
	if (fenced) {
		const opening = nextLine(source, from, to);
		if (opening.at === to) {
			if (value) throw new UnmappedError("code without a line");
			return { textFrom: to, textTo: to, starts, ends };
		}
		line = opening.next;
	}
	const lines = value.split(/\r\n|\n|\r/);
	let textFrom = -1;
	let textTo = -1;
	for (const [index, text] of lines.entries()) {
		const { at: lineEnd, next } = nextLine(source, line, to);
		const at = lineEnd - text.length;
		if (at < line || source.slice(at, lineEnd) !== text) {
			if (value === "") return { textFrom: line, textTo: line, starts, ends };
			throw new UnmappedError("code line");
		}
		if (index === 0) textFrom = at;
		else {
			// The line ending and the next line's prefix are one unit, so that nothing can be put between them.
			ends[ends.length - 1] = at;
		}
		for (let i = 0; i < text.length; i++) {
			starts.push(at + i);
			ends.push(at + i + 1);
		}
		textTo = lineEnd;
		if (index < lines.length - 1) {
			const length = value.startsWith("\r\n", starts.length) ? 2 : 1;
			for (let i = 0; i < length; i++) {
				starts.push(lineEnd + i);
				ends.push(lineEnd + i + 1);
			}
		}
		line = next;
	}
	return { textFrom, textTo, starts, ends };
}

class Inline {
	readonly nodes: Node[] = [];
	readonly starts: number[] = [];
	readonly ends: number[] = [];
	readonly wraps: Wrap[] = [];

	unit(from: number, to: number): void {
		this.starts.push(from);
		this.ends.push(to);
	}
	leaf(node: Node, from: number, to: number): void {
		this.nodes.push(node);
		this.unit(from, to);
	}
	/** Notes the delimiters around what was added since `start`. */
	wrap(mark: Mark, start: number, from: number, open: number, close: number, to: number): void {
		if (this.starts.length > start) this.wraps.push({ mark, start, end: this.starts.length, from, open, close, to });
	}
	text(value: string, marks: readonly Mark[]): void {
		if (value) this.nodes.push(schema.text(value, marks));
	}
}

function inline(context: Context, children: readonly PhrasingContent[], textFrom: number, textTo: number): { nodes: Node[]; info: TextInfo } {
	const out = new Inline();
	phrasing(context, children, [], out);
	const covered = out.ends.length > 0 ? out.ends[out.ends.length - 1] : textFrom;
	const last = children[children.length - 1];
	const rest = last ? span(last).to : textFrom;
	const tail = context.inCell ? "" : context.source.slice(Math.max(rest, covered), textTo);
	if (tail) {
		if (!/^[ \t]*$/.test(tail)) throw new UnmappedError("text after the last inline node");
		out.text(tail.replaceAll("\t", " "), []);
		for (let i = 0; i < tail.length; i++) out.unit(textTo - tail.length + i, textTo - tail.length + i + 1);
	}
	return { nodes: joinText(out.nodes), info: { textFrom, textTo: Math.max(textTo, covered), starts: out.starts, ends: out.ends, wraps: out.wraps } };
}

function joinText(nodes: Node[]): Node[] {
	const joined: Node[] = [];
	for (const node of nodes) {
		const last = joined[joined.length - 1];
		if (last?.isText && node.isText && last.sameMarkup(node)) joined[joined.length - 1] = schema.text(`${last.text}${node.text}`, last.marks);
		else joined.push(node);
	}
	return joined;
}

function phrasing(context: Context, children: readonly PhrasingContent[], marks: readonly Mark[], out: Inline): void {
	const { source, refs } = context;
	for (const node of children) {
		const { from, to } = span(node);
		const verbatim = () => out.leaf(schema.nodes.raw_inline.create({ source: dedent(context, from, to) }, null, marks), from, to);
		const nested = (mark: Mark) => {
			if (!("children" in node) || node.children.length === 0) return verbatim();
			const start = out.starts.length;
			phrasing(context, node.children as PhrasingContent[], mark.addToSet(marks), out);
			if (!mark.attrs.auto) out.wrap(mark, start, from, span(node.children[0]).from, span(node.children[node.children.length - 1]).to, to);
		};
		switch (node.type) {
			case "text":
				text(context, node, marks, out);
				break;
			case "strong":
				nested(schema.marks.strong.create());
				break;
			case "emphasis":
				nested(schema.marks.em.create());
				break;
			case "delete":
				nested(schema.marks.strike.create());
				break;
			case "link": {
				const bare = source[from] !== "[" && source[from] !== "<";
				nested(schema.marks.link.create({ href: node.url, title: node.title ?? null, auto: bare }));
				break;
			}
			case "linkReference": {
				const target = refs.definitions.get(node.identifier);
				if (!target) verbatim();
				else nested(schema.marks.link.create({ href: target.url, title: target.title, ref: node.label ?? node.identifier }));
				break;
			}
			case "inlineCode":
				code(context, node.value, from, to, schema.marks.code.create().addToSet(marks), out);
				break;
			case "break":
				out.leaf(schema.nodes.hard_break.create({ form: source[from] === "\\" ? "\\" : "  " }, null, marks), from, afterBreak(context, from, to));
				break;
			case "html":
				if (/^<br\s*\/?>$/i.test(node.value)) out.leaf(schema.nodes.hard_break.create({ form: "<br>" }, null, marks), from, to);
				else verbatim();
				break;
			case "image":
				out.leaf(schema.nodes.image.create({ src: node.url, alt: node.alt ?? "", title: node.title ?? null }, null, marks), from, to);
				break;
			case "inlineMath": {
				const display = source.startsWith("$$", from);
				out.leaf(schema.nodes.math_inline.create({ tex: node.value, display }, null, marks), from, to);
				break;
			}
			case "wikilink":
				out.leaf(wikilinkNode(source.slice(from, to), marks), from, to);
				break;
			case "footnoteReference":
			case "imageReference":
				verbatim();
				break;
			default:
				throw new UnmappedError(`inline ${(node as PhrasingContent).type}`);
		}
	}
}

/** A hard break owns its line ending and the prefix of the next line. */
function afterBreak(context: Context, from: number, to: number): number {
	const { source } = context;
	const line = nextLine(source, from, source.length);
	let at = skipPrefix(context, Math.max(line.next, to), source.length);
	while (source[at] === " " || source[at] === "\t") at++;
	return at;
}

const REFERENCE = /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([A-Za-z][A-Za-z\d]{0,31}));/y;

function text(context: Context, node: Text, marks: readonly Mark[], out: Inline): void {
	const { source } = context;
	const { from, to } = span(node);
	const { value } = node;
	// A text node after a break or a line ending starts where that one ended.
	let at = Math.max(from, out.ends.length > 0 ? out.ends[out.ends.length - 1] : from);
	let result = "";
	for (let i = 0; i < value.length; ) {
		const char = value[i];
		if (char === "\n" || char === "\r") {
			while (source[at] === " " || source[at] === "\t") {
				result += " ";
				out.unit(at, at + 1);
				at++;
			}
			const line = nextLine(source, at, source.length);
			if (line.at !== at) throw new UnmappedError("line ending");
			let next = skipPrefix(context, line.next, source.length);
			while (source[next] === " " || source[next] === "\t") next++;
			result += " ";
			out.unit(at, next);
			at = next;
			i += char === "\r" && value[i + 1] === "\n" ? 2 : 1;
			continue;
		}
		if (source[at] === "\\" && source[at + 1] === char && PUNCTUATION.test(char)) {
			result += char;
			out.unit(at, at + 2);
			at += 2;
			i++;
			continue;
		}
		if (source[at] === "&") {
			REFERENCE.lastIndex = at;
			const match = REFERENCE.exec(source);
			const decoded = match ? decode(match) : false;
			if (match && decoded !== false && value.startsWith(decoded, i)) {
				result += decoded;
				for (let unit = 0; unit < decoded.length; unit++) out.unit(at, at + match[0].length);
				at += match[0].length;
				i += decoded.length;
				continue;
			}
		}
		if (source[at] !== char || at >= to) throw new UnmappedError("text");
		result += char === "\t" ? " " : char;
		out.unit(at, at + 1);
		at++;
		i++;
	}
	out.text(result, marks);
}

function decode(match: RegExpExecArray): string | false {
	if (match[3]) return decodeNamedCharacterReference(match[3]);
	const point = match[1] ? Number.parseInt(match[1], 10) : Number.parseInt(match[2], 16);
	return point > 0x10ffff ? false : String.fromCodePoint(point);
}

function code(context: Context, value: string, from: number, to: number, marks: readonly Mark[], out: Inline): void {
	const { source } = context;
	let fence = 0;
	while (source[from + fence] === "`") fence++;
	let at = from + fence;
	const end = to - fence;
	const padded = value !== "" && /^[ \n\r]/.test(source.slice(at, at + 1)) && /[ \n\r]$/.test(source.slice(at, end)) && /[^ \n\r]/.test(source.slice(at, end));
	if (padded) {
		const line = nextLine(source, at, end);
		at = line.at === at ? skipPrefix(context, line.next, end) : at + 1;
	}
	const start = out.starts.length;
	const opened = at;
	for (let i = 0; i < value.length; i++) {
		const line = value[i] === " " || value[i] === "\n" ? nextLine(source, at, end) : undefined;
		if (line && line.at === at && at < end) {
			const next = skipPrefix(context, line.next, end);
			out.unit(at, next);
			at = next;
		} else if (context.inCell && value[i] === "|" && source[at] === "\\" && source[at + 1] === "|") {
			out.unit(at, at + 2);
			at += 2;
		} else {
			if (source[at] !== value[i] || at >= end) throw new UnmappedError("inline code");
			out.unit(at, at + 1);
			at++;
		}
	}
	out.text(value.replace(/[\n\r\t]/g, " "), marks);
	out.wrap(schema.marks.code.create(), start, from, opened, at, to);
}
