import type { RootContent } from "mdast";
import type { Node } from "prosemirror-model";
import { frontMatterOf } from "../links.ts";
import { collectRefs, hasDefinitions, NO_REFS, parsePart, type Refs, span } from "../parse.ts";
import { type Info, newlines, projectBlock } from "./project.ts";
import { schema } from "./schema.ts";

/** A change of the source: `from..to` of the old text becomes `insert`. */
export interface Change {
	from: number;
	to: number;
	insert: string;
}

export interface Block {
	from: number;
	to: number;
	/** What a view shows. It can differ from `parsed` in ways that `sameContent` allows. */
	node: Node;
	/** What the source says, exactly. */
	parsed: Node;
	/** Offsets relative to `from`. */
	info: Info;
	/** Defines link targets or footnotes, which other blocks depend on. */
	defines: boolean;
}

/** A child of the rich document: a block of the source, or an empty paragraph at `at`. */
export type Slot = { block: Block } | { at: number };

/**
 * The rich view of one state of the Markdown source, and the way between positions in the two. Immutable. `update`
 * parses only the blocks around a change: a block that starts at the same place with the same text parses the same,
 * and so does everything after it.
 */
export class RichDocument {
	readonly source: string;
	readonly blocks: readonly Block[];
	readonly refs: Refs;
	readonly slots: readonly Slot[];
	readonly doc: Node;

	private constructor(source: string, blocks: readonly Block[], refs: Refs) {
		this.source = source;
		this.blocks = blocks;
		this.refs = refs;
		this.slots = slotsOf(source, blocks);
		this.doc = schema.nodes.doc.create(
			null,
			this.slots.map((slot) => ("block" in slot ? slot.block.node : schema.nodes.paragraph.create())),
		);
	}

	static parse(source: string): RichDocument {
		const front = frontMatter(source);
		const start = front?.to ?? 0;
		const children = parsePart(source.slice(start));
		const refs = collectRefs(children);
		const blocks = children.map((node) => toBlock(source.slice(start), node, refs, start));
		return new RichDocument(source, front ? [front, ...blocks] : blocks, refs.prelude === "" ? NO_REFS : refs);
	}

	/** The same source with `nodes`, one per slot, as the document: keeps the identity of nodes a view already shows. */
	withNodes(doc: Node): RichDocument {
		if (doc === this.doc) return this;
		if (doc.childCount !== this.slots.length) throw new Error("The view does not match the source it was built from");
		const blocks: Block[] = [];
		for (const [index, slot] of this.slots.entries()) {
			if (!("block" in slot)) continue;
			const node = doc.child(index);
			blocks.push(node === slot.block.node ? slot.block : { ...slot.block, node });
		}
		const next = new RichDocument(this.source, blocks, this.refs);
		(next as { doc: Node }).doc = doc;
		return next;
	}

	update(change: Change): RichDocument {
		const source = this.source.slice(0, change.from) + change.insert + this.source.slice(change.to);
		const { blocks } = this;
		const delta = change.insert.length - (change.to - change.from);
		let first = blocks.findIndex((block) => block.to >= change.from);
		if (first === -1) first = blocks.length;
		first = Math.max(0, first - 1);
		// Front matter exists only at the start, but the line that ends it can be written anywhere.
		const front = blocks[0]?.info.from === 0 && blocks[0].node.attrs.kind === "front-matter";
		if (front !== (frontMatter(source) !== undefined)) return RichDocument.parse(source);
		if (first === 0 && front) {
			if (change.from <= blocks[0].to) return RichDocument.parse(source);
			first = 1;
		}
		let after = blocks.findIndex((block) => block.from > change.to);
		if (after === -1) after = blocks.length;
		if (blocks.slice(first, after).some((block) => block.defines)) return RichDocument.parse(source);
		const start = first === 0 && blocks[0]?.node.attrs.kind !== "front-matter" ? 0 : lineStart(source, blocks[first]?.from ?? change.from);

		// `anchor` is the block the parse has to arrive at again. Without one, everything to the end is parsed.
		for (let lookahead = 1; ; lookahead *= 4) {
			const last = after + lookahead - 1;
			const anchor: Block | undefined = blocks[last];
			const end = anchor ? anchor.to + delta : source.length;
			const part = source.slice(start, end);
			const nodes = parsePart(part, this.refs);
			if (anchor) {
				const final = nodes[nodes.length - 1];
				if (!final || span(final).from + start !== anchor.from + delta) continue;
			}
			const kept = anchor ? nodes.slice(0, -1) : nodes;
			if (kept.some(hasDefinitions)) return RichDocument.parse(source);
			const middle = kept.map((node) => reuse(toBlock(part, node, this.refs, start), blocks, first, last, change, delta, source, this.source));
			const tail = anchor ? blocks.slice(last).map((block) => shift(block, delta)) : [];
			return new RichDocument(source, [...blocks.slice(0, first), ...middle, ...tail], this.refs);
		}
	}

	/** The source offset of a position in the rich document. `side` picks the end of the unit before or the start of the one after. */
	toSource(pos: number, side: -1 | 1): number {
		const $pos = this.doc.resolve(pos);
		if ($pos.depth === 0) {
			const slot = this.slots[$pos.index(0)];
			const before = this.slots[$pos.index(0) - 1];
			if (side > 0 || !before) return slot ? slotFrom(slot) : this.source.length;
			return "block" in before ? before.block.to : before.at;
		}
		const slot = this.slots[$pos.index(0)];
		if (!("block" in slot)) return slot.at;
		const base = slot.block.from;
		let info = slot.block.info;
		for (let depth = 1; depth < $pos.depth; depth++) {
			const child = info.children?.[$pos.index(depth)];
			if (!child) return base + info.from;
			info = child;
		}
		if ($pos.parent.isTextblock) return base + unitToSource(info, $pos.parentOffset, side);
		const index = $pos.index($pos.depth);
		const next = info.children?.[index];
		const previous = info.children?.[index - 1];
		if (side > 0 || !previous) return base + (next ? next.from : info.to);
		return base + previous.to;
	}

	/** The position of a source offset. An offset inside syntax goes to the nearest text on `side`. */
	toPos(offset: number, side: -1 | 1): number {
		let pos = 0;
		for (const [index, slot] of this.slots.entries()) {
			const node = this.doc.child(index);
			const next = this.slots[index + 1];
			if (!next || offset < slotFrom(next)) {
				if (!("block" in slot)) return pos + 1;
				const { block } = slot;
				if (offset > block.to && next && side > 0) return start(this.doc.child(index + 1), pos + node.nodeSize);
				return within(node, block.info, pos, offset - block.from, side);
			}
			pos += node.nodeSize;
		}
		return Math.min(1, this.doc.content.size);
	}

	/** The top-level block whose source contains the offset. */
	blockAt(offset: number): { index: number; block: Block } | undefined {
		const index = this.blocks.findIndex((block) => block.from <= offset && offset <= block.to);
		return index === -1 ? undefined : { index, block: this.blocks[index] };
	}
}

function slotFrom(slot: Slot): number {
	return "block" in slot ? slot.block.from : slot.at;
}

function start(node: Node, pos: number): number {
	return node.isTextblock ? pos + 1 : node.isLeaf || !node.firstChild ? pos : start(node.firstChild, pos + 1);
}

function unitToSource(info: Info, unit: number, side: -1 | 1): number {
	const { text } = info;
	if (!text) return info.from;
	const { starts, ends, textFrom } = text;
	if (side < 0) return unit === 0 ? textFrom : ends[unit - 1];
	return unit < starts.length ? starts[unit] : unit === 0 ? textFrom : ends[unit - 1];
}

function within(node: Node, info: Info, pos: number, offset: number, side: -1 | 1): number {
	if (node.isTextblock) {
		const { text } = info;
		if (!text) return pos + 1;
		const { starts, ends } = text;
		// First unit that ends after the offset.
		let low = 0;
		let high = ends.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (ends[middle] > offset) high = middle;
			else low = middle + 1;
		}
		if (low < starts.length && starts[low] < offset && side > 0 && ends[low] - starts[low] > 1) {
			while (low < starts.length && starts[low] < offset) low++;
		}
		return pos + 1 + low;
	}
	if (node.isLeaf || !info.children || info.children.length === 0) return side > 0 ? pos + node.nodeSize : pos;
	let childPos = pos + 1;
	for (let index = 0; index < node.childCount; index++) {
		const next = info.children[index + 1];
		if (!next || offset < next.from) return within(node.child(index), info.children[index], childPos, offset, side);
		childPos += node.child(index).nodeSize;
	}
	return childPos;
}

function lineStart(source: string, offset: number): number {
	let at = offset;
	while (at > 0 && source[at - 1] !== "\n" && source[at - 1] !== "\r") at--;
	return at;
}

function frontMatter(source: string): Block | undefined {
	const text = frontMatterOf(source);
	if (text === "") return undefined;
	const to = text.length;
	const node = schema.nodes.raw_block.create({ source: text, kind: "front-matter" });
	return { from: 0, to, node, parsed: node, info: { from: 0, to }, defines: false };
}

function toBlock(part: string, node: RootContent, refs: Refs, base: number): Block {
	const { from } = span(node);
	const projected = projectBlock(part, node, refs);
	return {
		from: base + from,
		to: base + from + projected.info.to,
		node: projected.node,
		parsed: projected.node,
		info: projected.info,
		defines: hasDefinitions(node),
	};
}

function shift(block: Block, delta: number): Block {
	return delta === 0 ? block : { ...block, from: block.from + delta, to: block.to + delta };
}

/** Keeps the old node of a block that was parsed again but did not change. */
function reuse(
	block: Block,
	old: readonly Block[],
	first: number,
	last: number,
	change: Change,
	delta: number,
	source: string,
	oldSource: string,
): Block {
	for (let index = first; index <= last && index < old.length; index++) {
		const candidate = old[index];
		const moved = candidate.from >= change.to ? delta : 0;
		if (candidate.from + moved !== block.from || candidate.to + moved !== block.to) continue;
		if (oldSource.slice(candidate.from, candidate.to) === source.slice(block.from, block.to) && candidate.node.type === block.node.type) {
			return { ...block, node: candidate.node };
		}
	}
	return block;
}

/** Top-level blocks and the empty paragraphs between them: one for every two surplus line endings. */
function slotsOf(source: string, blocks: readonly Block[]): Slot[] {
	const slots: Slot[] = [];
	const blanks = (count: number, at: number) => {
		for (let i = 0; i < count; i++) slots.push({ at });
	};
	if (blocks.length === 0) {
		blanks(1 + Math.floor(newlines(source, 0, source.length) / 2), 0);
		return slots;
	}
	blanks(Math.floor(newlines(source, 0, blocks[0].from) / 2), 0);
	for (const [index, block] of blocks.entries()) {
		const previous = blocks[index - 1];
		if (previous) blanks(Math.max(0, Math.floor((newlines(source, previous.to, block.from) - 2) / 2)), previous.to);
		slots.push({ block });
	}
	const end = blocks[blocks.length - 1].to;
	blanks(Math.max(0, Math.floor((newlines(source, end, source.length) - 1) / 2)), end);
	return slots;
}
