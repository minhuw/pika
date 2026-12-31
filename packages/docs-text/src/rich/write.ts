import type { Mark, Node } from "prosemirror-model";
import { type Change, RichDocument, type Slot } from "./document.ts";
import { Kept, type Old, prefixAt } from "./kept.ts";
import { type Info, newlines } from "./project.ts";
import { type Part, Respelling, variants } from "./respell.ts";
import { sameAttrs, sameContent } from "./same.ts";
import {
	avoidMerge,
	blocksToMarkdown,
	blockToMarkdown,
	children,
	indent,
	inlineToMarkdown,
	isBlank,
	itemToMarkdown,
	markerOf,
	type Style,
	textToMarkdown,
} from "./serialize.ts";

const STYLES: Style[] = [
	{ escape: false, em: "*", loose: false, force: false },
	{ escape: true, em: "*", loose: false, force: false },
	{ escape: true, em: "*", loose: true, force: true },
	{ escape: true, em: "_", loose: true, force: false },
];

export interface Written {
	/** The rich document of the new source. It shows the nodes of the edited one wherever they say the same. */
	next: RichDocument;
	change: Change;
	/** False when Markdown cannot say what the edit made; `next` is then the closest it can, and the view must follow it. */
	exact: boolean;
}

/**
 * Turns an edit of the rich document into a change of the source: the smallest one of a list of candidates that,
 * parsed again, says what the edited document says. Text outside the change is not looked at, let alone rewritten.
 * Text that reads `[[Title]]` is escaped: only a `wikilink` node is a link.
 */
export function writeEdit(before: RichDocument, edited: Node): Written | undefined {
	if (edited === before.doc || edited.eq(before.doc)) return undefined;
	let closest: Written | undefined;
	const tried = new Set<string>();
	for (const change of candidates(before, edited)) {
		const key = `${change.from} ${change.to} ${change.insert}`;
		if (tried.has(key)) continue;
		tried.add(key);
		const next = before.update(change);
		if (sameContent(next.doc, edited)) return { next: next.withNodes(edited), change, exact: true };
		const [now, best] = [similarity(next.doc, edited), closest ? similarity(closest.next.doc, edited) : -1];
		// Of two that say the same, the one that leaves more of the source alone.
		if (!closest || now > best || (now === best && size(change) <= size(closest.change))) closest = { next, change, exact: false };
	}
	if (!closest) throw new Error("The edit has no form in the source");
	return closest;
}

function size({ from, to, insert }: Change): number {
	return to - from + insert.length;
}

/** A wikilink is not the same as text that reads like it. */
function wordsOf(node: Node): string {
	return node.textBetween(0, node.content.size, "", ({ type, attrs }) => (type.name === "wikilink" ? `\ufffc${attrs.target}` : ""));
}

function similarity(a: Node, b: Node): number {
	const start = a.content.findDiffStart(b.content);
	if (start === null) return Number.POSITIVE_INFINITY;
	const end = a.content.findDiffEnd(b.content);
	const text = wordsOf(a) === wordsOf(b) ? 1e9 : 0;
	return text + start + (end ? a.content.size - end.a : 0);
}

function* candidates(before: RichDocument, edited: Node): Generator<Change> {
	const slots = before.slots.map((slot): Info => slotInfo(slot));
	yield* container({ source: before.source, base: 0 }, before.doc, edited, { from: 0, to: before.source.length, children: slots }, before.slots);
}

function slotInfo(slot: Slot): Info {
	if (!("block" in slot)) return { from: slot.at, to: slot.at, blank: true };
	return { from: slot.block.from, to: slot.block.to };
}

interface Scope {
	source: string;
	/** What the offsets of the infos below are relative to. */
	base: number;
}

function* container(scope: Scope, before: Node, after: Node, info: Info, slots?: readonly Slot[]): Generator<Change> {
	const infos = info.children;
	if (!infos) return;
	let start = 0;
	const least = Math.min(before.childCount, after.childCount);
	while (start < least && before.child(start).eq(after.child(start))) start++;
	let end = 0;
	while (end < least - start && before.child(before.childCount - 1 - end).eq(after.child(after.childCount - 1 - end))) end++;
	const oldEnd = before.childCount - end;
	const newEnd = after.childCount - end;

	const olds = (from: number, to: number): Old[] =>
		children(before)
			.slice(from, to)
			.flatMap((node, index) => {
				const slot = slots?.[from + index];
				if (slot) return "block" in slot ? [{ node, info: slot.block.info, base: slot.block.from }] : [];
				return infos[from + index].blank ? [] : [{ node, info: infos[from + index], base: scope.base }];
			});
	/** Whether the only change is in the text of one block, for which `inline` has tried everything. */
	let isRespelled = false;
	if (oldEnd - start === 1 && newEnd - start === 1) {
		const a = before.child(start);
		const b = after.child(start);
		if (a.type === b.type && sameAttrs(a, b)) {
			const slot = slots?.[start];
			const inner = slot && "block" in slot ? { source: scope.source, base: slot.block.from } : scope;
			const child = slot && "block" in slot ? slot.block.info : infos[start];
			isRespelled = a.isTextblock;
			if (a.isTextblock) yield* inline(inner, a, b, child);
			else yield* container(inner, a, b, child);
		}
	}
	if (oldEnd - start > 1 && oldEnd === newEnd) yield* texts(scope.source, olds(start, oldEnd), children(after).slice(start, newEnd));
	if (before.type.name === "table_row" && oldEnd - start === 1 && newEnd - start === 1) yield* cellEnds(scope, after.child(start), info, start);
	if (before.type.name === "table" || before.type.name === "table_row") return;
	if (oldEnd - start === 1 && newEnd - start === 1 && infos[start].blank) yield* filled(scope, after.child(start), info, start, slots !== undefined);
	const isList = /_list$/.test(before.type.name);
	const write = (style: Style) =>
		isList ? items(scope, before, after, infos, start, oldEnd, newEnd, style) : flow(scope, before, after, info, start, oldEnd, newEnd, style, slots !== undefined);
	if (!isRespelled) {
		const kept = new Kept(scope.source, olds(start, isList ? before.childCount : oldEnd), children(after).slice(start, isList ? after.childCount : newEnd));
		const spans = infos.slice(Math.max(0, start - 1), oldEnd + 1);
		const isNear = !isList && spans.some((span, index) => index > 0 && newlines(scope.source, scope.base + spans[index - 1].to, scope.base + span.from) === 1);
		for (const variant of keptVariants(kept)) {
			for (const near of isNear ? [true, false] : [false]) {
				const change = write({ ...variant.style, near });
				if (change) yield tighten(scope.source, { ...change, insert: kept.expand(change.insert) });
			}
		}
	}
	for (const style of STYLES) {
		const change = write(style);
		if (change) yield change;
	}
}

/** The ways to write blocks again, with their old source wherever it still says the same. */
function* keptVariants(kept: Kept): Generator<{ style: Style }> {
	for (const loose of [false, true]) {
		for (const variant of variants(loose ? 0 : kept.marks)) {
			kept.variant = variant;
			yield { style: { ...variant.style, loose, kept } };
		}
	}
}

/** Writes the text of several blocks that are otherwise the same, as when a mark is set on all of them. */
function* texts(source: string, olds: readonly Old[], news: readonly Node[]): Generator<Change> {
	const places: { node: Node; from: number; to: number }[] = [];
	const collect = (old: Old, node: Node): boolean => {
		if (old.node.eq(node)) return true;
		const { info, base } = old;
		if (old.node.type !== node.type || !sameAttrs(old.node, node)) return false;
		if (node.isTextblock) {
			if (!info.text || node.type.spec.code) return false;
			places.push({ node, from: base + info.text.textFrom, to: base + info.text.textTo });
			return true;
		}
		if (old.node.childCount !== node.childCount || !info.children) return false;
		return children(node).every((child, index) => {
			const childInfo = info.children?.[index];
			return childInfo !== undefined && collect({ node: old.node.child(index), info: childInfo, base }, child);
		});
	};
	if (olds.length !== news.length || !olds.every((old, index) => collect(old, news[index])) || places.length === 0) return;
	const kept = new Kept(source, olds, news);
	const from = places[0].from;
	const to = places[places.length - 1].to;
	for (const variant of variants(kept.marks)) {
		kept.variant = variant;
		let insert = "";
		let at = from;
		for (const place of places) {
			const cell = place.node.type.spec.tableRole !== undefined;
			const text = kept.inline(place.node, { line: cell || place.node.type.name === "heading", cell }, prefixAt(source, place.from));
			if (text === undefined) return;
			insert += source.slice(at, place.from) + kept.expand(text);
			at = place.to;
		}
		yield tighten(source, { from, to, insert });
	}
}

function* inline(scope: Scope, before: Node, after: Node, info: Info): Generator<Change> {
	const { text } = info;
	if (!text) return;
	const { source, base } = scope;
	const from = before.content.findDiffStart(after.content);
	const ends = before.content.findDiffEnd(after.content);
	if (from === null || !ends) return;
	const overlap = Math.max(0, from - Math.min(ends.a, ends.b));
	const to = ends.a + overlap;
	const inserted = after.cut(from, ends.b + overlap);
	const left = from === 0 ? text.textFrom : text.ends[from - 1];
	const right = from < text.starts.length ? text.starts[from] : left;
	const stop = to === from ? right : text.ends[to - 1];

	if (before.type.spec.code) {
		const prefix = prefixAt(source, base + text.textFrom);
		const at = to === from ? left : text.starts[from];
		const insert = inserted.textContent.replace(/\n/g, `\n${prefix}`);
		yield { from: base + at, to: base + Math.max(at, to === from ? left : stop), insert };
		return;
	}
	const cell = before.type.spec.tableRole !== undefined;
	const line = cell || before.type.name === "heading";
	const nodes = children(inserted);
	const plain = nodes.every((node) => node.isText);
	// An encoded space was only needed while it stood at the edge; writing it again gets rid of it.
	const slice = (a: number, b: number) => source.slice(base + a, base + b);
	const origin = { node: before, text, slice };
	const parts: Part[] = [{ origin, from: 0, to: from }, { nodes }, { origin, from: to, to: text.starts.length }];
	const respelling = new Respelling(parts);
	const prefix = prefixAt(source, base + text.textFrom);
	const openAt = (at: number) => (text.wraps ?? []).filter((wrap) => wrap.open <= at && at <= wrap.close).map((wrap) => wrap.mark);
	const spots =
		to > from
			? [{ from: text.starts[from], to: stop }]
			: sameMarks(before, from, nodes[0]?.marks) === "right"
				? [right, left].map((at) => ({ from: at, to: at }))
				: [left, right].map((at) => ({ from: at, to: at }));
	for (const style of STYLES.slice(0, respelling.encoded ? 0 : 2)) {
		for (const spot of spots) {
			if (plain) {
				yield { from: base + spot.from, to: base + spot.to, insert: textToMarkdown(inserted.textContent, { style, cell }) };
			}
			yield { from: base + spot.from, to: base + spot.to, insert: indent(inlineToMarkdown(nodes, { style, line, cell }, openAt(spot.from)), prefix) };
		}
	}
	// The first word of a line is gone, and Markdown drops the space behind it there. It goes in front of the line ending.
	if (nodes.length === 0 && from > 0 && to < text.starts.length) {
		const ending = source.slice(base + text.starts[from - 1], base + text.ends[from - 1]);
		if (/^[\n\r]/.test(ending) && source.slice(base + text.starts[to], base + text.ends[to]) === " ") {
			yield { from: base + text.starts[from - 1], to: base + text.ends[to], insert: ` ${ending}` };
		}
	}
	const block = (whole: string, padded: boolean): Change => {
		const pad = (edge: string | undefined) => (padded && whole !== "" && edge !== " " ? " " : "");
		const insert = pad(source[base + text.textFrom - 1]) + whole + pad(source[base + text.textTo]);
		return { from: base + text.textFrom, to: base + text.textTo, insert };
	};
	for (const variant of variants(respelling.marks.length)) yield tighten(source, block(respelling.write(variant, { line, cell, prefix }), false));
	for (const style of STYLES) yield block(indent(inlineToMarkdown(children(after), { style, line, cell }), prefix), cell);
}

/** The change without what it leaves as it is. */
function tighten(source: string, { from, to, insert }: Change): Change {
	const shorter = Math.min(to - from, insert.length);
	let start = 0;
	while (start < shorter && source[from + start] === insert[start]) start++;
	let end = 0;
	while (end < shorter - start && source[to - 1 - end] === insert[insert.length - 1 - end]) end++;
	return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

/** Which neighbour of a spot has exactly these marks. */
function sameMarks(node: Node, offset: number, marks: readonly Mark[] | undefined): "left" | "right" | undefined {
	if (!marks) return undefined;
	const equal = (other: Node | null | undefined) =>
		other !== null && other !== undefined && other.marks.length === marks.length && other.marks.every((mark, i) => mark.eq(marks[i]));
	const spot = node.childBefore(offset);
	const after = node.childAfter(offset);
	return equal(spot.node) ? "left" : equal(after.node) ? "right" : undefined;
}

/** Writes a cell together with the pipes that its row can do without as long as every cell has text, or that a short row lacks. */
function* cellEnds({ source, base }: Scope, cell: Node, info: Info, index: number): Generator<Change> {
	const infos = info.children ?? [];
	const { from, to, text } = infos[index];
	const content = inlineToMarkdown(children(cell), { style: STYLES[0], line: true, cell: true });
	const closed = /(?<!\\)\|[ \t]*$/.test(source.slice(base + info.from, base + info.to));
	if (!text) {
		const missing = infos.slice(0, index).filter((child) => !child.text).length;
		const at = base + info.to;
		yield { from: at, to: at, insert: `${closed ? "" : " |"}${"  |".repeat(missing)} ${content}${closed ? " |" : ""}` };
		return;
	}
	if (content !== "") return;
	if (source[base + from] !== "|") yield { from: base + from, to: base + text.textTo, insert: "|" };
	if (!closed) yield { from: base + text.textFrom, to: base + to, insert: " |" };
}

/**
 * Writes a block into the blank lines at the start of a file, all of which stay. Anywhere else the blank lines of an empty paragraph
 * go once it has text: Enter made them, and one is left between two blocks.
 */
function* filled(scope: Scope, block: Node, info: Info, index: number, top: boolean): Generator<Change> {
	const { source, base } = scope;
	const infos = info.children ?? [];
	if (!top || infos.slice(0, index).some((child) => !child.blank)) return;
	const next = infos.slice(index).find((child) => !child.blank);
	// At the very end of a file nothing is kept from it: these are the lines that Enter made in an empty document.
	if (!next) return;
	const to = base + next.from;
	// Two line endings for every empty paragraph before this one.
	const least = index * 2;
	const lines = [...source.slice(base, to).matchAll(/\r\n|\n|\r/g)].map((line) => ({ at: base + line.index, next: base + line.index + line[0].length }));
	// The later of two lines that would do leaves the blank line at the start of a file there.
	for (const count of [least + 1, least]) {
		const start = count === 0 ? base : lines[count - 1]?.next;
		if (start === undefined) continue;
		const at = lines[count]?.at ?? to;
		for (const style of STYLES.slice(0, 2)) yield { from: at, to: at, insert: blockToMarkdown(block, style) };
	}
}

/** Whether two blocks stay apart without a blank line between them. */
function isApart(a: Node, b: Node): boolean {
	return a.attrs.kind === "front-matter" || /^(heading|divider|code_block|math_block)$/.test(a.type.name) || /^(heading|code_block|blockquote|bullet_list|ordered_list)$/.test(b.type.name);
}

/** Rewrites the changed blocks of the document, a quote, or a list item, and the empty lines around them. */
function flow(
	scope: Scope,
	before: Node,
	after: Node,
	info: Info,
	start: number,
	oldEnd: number,
	newEnd: number,
	style: Style,
	top: boolean,
): Change | undefined {
	const { source, base } = scope;
	const infos = info.children ?? [];
	let first = start;
	while (first > 0 && isBlank(before.child(first - 1)) && !infos[first - 1].text) first--;
	let last = oldEnd;
	while (last < before.childCount && isBlank(before.child(last)) && !infos[last].text) last++;
	const newLast = newEnd + (last - oldEnd);
	const previous = first > 0 ? { node: before.child(first - 1), info: infos[first - 1] } : undefined;
	const next = last < before.childCount ? { node: before.child(last), info: infos[last] } : undefined;
	// An item starts on the line of its marker, so its first block cannot be written without the item.
	if (before.type.name === "list_item" && !previous) return undefined;
	const inserted = children(after).slice(first, newLast);
	const changed = start < oldEnd && !infos[start].blank ? infos[start] : infos[0];
	const prefix = top ? "" : prefixAt(source, base + (changed?.from ?? info.from));
	const from = previous ? previous.info.to : top ? 0 : (infos[0]?.from ?? 0);
	const to = next ? next.info.from : top ? source.length : Math.max(info.to, from);
	const range = { from: base + from, to: base + to };
	const lines = (count: number, more: boolean, last = prefix) => `\n${prefix.trimEnd()}`.repeat(Math.max(0, count - 1)) + (count > 0 ? `\n${more ? last : last.trimEnd()}` : "");
	const nextPrefix = next && !top ? prefixAt(source, to + base) : prefix;
	const between = (a: Node, b: Node, blanks: number) => {
		const nested = before.type.name === "list_item" && !style.loose && blanks === 0 && a.type.name === "paragraph" && /_list$/.test(b.type.name);
		return nested || (style.near && blanks === 0 && isApart(a, b)) ? 1 : 2 + blanks * 2;
	};

	const blanksBefore = leadingBlanks(inserted);
	if (blanksBefore === inserted.length) {
		const end = top && source.endsWith("\n") ? 1 : 0;
		if (previous && next) return { ...range, insert: lines(between(previous.node, next.node, blanksBefore), true, nextPrefix) };
		if (previous) return { ...range, insert: lines(blanksBefore === 0 ? end : blanksBefore * 2 + (top ? 1 : 0), false) };
		if (next) return { ...range, insert: lines(blanksBefore * 2, true, nextPrefix) };
		return { ...range, insert: lines(Math.max(0, blanksBefore - 1) * 2, false) };
	}

	const blanksAfter = leadingBlanks([...inserted].reverse());
	const filled = inserted.slice(blanksBefore, inserted.length - blanksAfter);
	const own = new Map<Node, Info>();
	before.forEach((node, _offset, index) => {
		if (infos[index] && !infos[index].blank) own.set(node, infos[index]);
	});
	let text = "";
	let blanks = 0;
	let tailBlock: Node | undefined = previous?.node;
	let headBlock: Node | undefined;
	for (const [index, node] of filled.entries()) {
		if (isBlank(node)) {
			blanks++;
			continue;
		}
		let block = avoidMerge(tailBlock, node);
		if (index === filled.length - 1 && next) block = avoidMerge(next.node, block);
		const kept = block === node ? own.get(node) : undefined;
		if (headBlock && tailBlock) text += (blanks === 0 ? style.kept?.between(tailBlock, block, prefix) : undefined) ?? lines(between(tailBlock, block, blanks), true);
		text += kept ? source.slice(base + kept.from, base + kept.to) : indent(blockToMarkdown(block, { ...style, prefix }), prefix);
		blanks = 0;
		headBlock ??= block;
		tailBlock = block;
	}
	if (!headBlock || !tailBlock) return undefined;

	// The old space around the blocks stays when it still means the same.
	const old = infos.slice(first, last).map((child, index) => ({ child, blank: isBlank(before.child(first + index)) }));
	const oldFirst = old.findIndex((entry) => !entry.blank);
	const oldLast = old.findLastIndex((entry) => !entry.blank);
	const keep = !style.loose && oldFirst !== -1;
	const isEnough = (a: number, b: number, left: Node, right: Node) => newlines(source, a, b) !== 1 || (style.near === true && isApart(left, right));
	let head: string;
	if (keep && oldFirst === blanksBefore && (!previous || isEnough(base + from, base + old[oldFirst].child.from, previous.node, headBlock))) head = source.slice(base + from, base + old[oldFirst].child.from);
	else head = lines(previous ? between(previous.node, headBlock, blanksBefore) : blanksBefore * 2, true);
	let tail: string;
	if (keep && old.length - 1 - oldLast === blanksAfter && (!next || isEnough(base + old[oldLast].child.to, base + to, tailBlock, next.node))) tail = source.slice(base + old[oldLast].child.to, base + to);
	else if (next) tail = lines(between(tailBlock, next.node, blanksAfter), true, nextPrefix);
	else if (blanksAfter > 0) tail = lines(blanksAfter * 2 + (top ? 1 : 0), false);
	else tail = top && source.endsWith("\n") ? "\n" : "";
	return { ...range, insert: head + text + tail };
}

function leadingBlanks(nodes: readonly Node[]): number {
	const filled = nodes.findIndex((node) => !isBlank(node));
	return filled === -1 ? nodes.length : filled;
}

/** Rewrites the changed items of a list, and the numbers of those after them. */
function items(
	scope: Scope,
	before: Node,
	after: Node,
	infos: readonly Info[],
	start: number,
	oldEnd: number,
	newEnd: number,
	style: Style,
): Change | undefined {
	const { source, base } = scope;
	const ordered = before.type.name === "ordered_list";
	const numbers = infos.map((info) => Number.parseInt(source.slice(base + info.from, base + info.from + 10), 10));
	const counting = ordered && (numbers.length < 2 || numbers[1] !== numbers[0]);
	const renumber = counting && oldEnd !== newEnd;
	const stop = renumber ? before.childCount : oldEnd;
	const newStop = renumber ? after.childCount : newEnd;
	const own = new Map<Node, Info>();
	before.forEach((node, _offset, index) => own.set(node, infos[index]));
	const prefix = prefixAt(source, base + infos[0].from);
	const separator = `${before.attrs.tight && !style.loose ? "\n" : `\n${prefix.trimEnd()}\n`}${prefix}`;
	const written: string[] = [];
	for (let index = start; index < newStop; index++) {
		const item = after.child(index);
		const marker = ordered ? `${counting ? after.attrs.start + index : numbers[0]}${before.attrs.marker}` : markerOf(before, index);
		const info = own.get(item);
		const old = info ? source.slice(base + info.from, base + info.to) : undefined;
		// Two items that stay next to each other keep what is between them.
		const last = own.get(after.maybeChild(index - 1) ?? item);
		if (index > start) written.push(info && last && last === infos[infos.indexOf(info) - 1] ? source.slice(base + last.to, base + info.from) : separator);
		const oldMarker = old === undefined ? undefined : /^(?:[-*+]|\d{1,9}[.)])/.exec(old)?.[0];
		if (old !== undefined && oldMarker?.length === marker.length) written.push(marker + old.slice(marker.length));
		else written.push(indent(itemToMarkdown(item, marker, { ...style, prefix }), prefix));
	}
	if (written.length > 0) {
		if (stop > start) return { from: base + infos[start].from, to: base + infos[stop - 1].to, insert: written.join("") };
		if (start > 0) {
			const at = base + infos[start - 1].to;
			return { from: at, to: at, insert: separator + written.join("") };
		}
		const at = base + infos[0].from;
		return { from: at, to: at, insert: written.join("") + separator };
	}
	if (stop >= infos.length) return { from: base + infos[start - 1].to, to: base + infos[stop - 1].to, insert: "" };
	return { from: base + infos[start].from, to: base + infos[stop].from, insert: "" };
}

/** A whole document. */
export function toMarkdown(doc: Node): string {
	const text = blocksToMarkdown(children(doc), STYLES[0]);
	if (sameContent(RichDocument.parse(text).doc, doc)) return text;
	return blocksToMarkdown(children(doc), STYLES[1]);
}
