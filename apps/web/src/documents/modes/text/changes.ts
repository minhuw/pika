/**
 * Direct changes mark new words and draw old words. Proposals mark old words
 * and draw new words. Only the marked side belongs to the document.
 */
import { KIND_LABELS } from "@pika/docs-text";
import type { AgentChange, DocAnchor, EditPair, Proposal, ProposalEdit } from "@pika/documents";
import type { Node } from "prosemirror-model";
import { Decoration } from "prosemirror-view";
import { sanitize } from "../../../nodes/contract";
import { compareTexts, survivingText, type TextPiece } from "../../compareTexts";

/** Direct and proposed edits share one plan. Only the words on the live
 * side are marks. The other words are inert widgets in both directions. */
export type InlineChange = Pick<AgentChange, "id" | "createdAt" | "author" | "summary" | "anchors" | "edits" | "revertible"> & {
	proposal?: { group: Proposal; edit: ProposalEdit };
};

export function inlineProposals(groups: readonly Proposal[]): InlineChange[] {
	return groups.flatMap((group) => {
		const author = group.author;
		if (author.kind !== "agent") return [];
		return group.edits.flatMap((edit) => {
			if (edit.state !== "open") return [];
			const { anchor, kind, label, before, after } = edit;
			return [
				{
					id: edit.id,
					author,
					createdAt: group.updatedAt,
					summary: label,
					anchors: anchor ? [anchor] : [],
					edits: [{ kind, label, before, after, ...(anchor && { anchor: 0 }) }],
					revertible: false,
					proposal: { group, edit },
				},
			];
		});
	});
}

function reversed(pair: EditPair): EditPair {
	const kind = pair.kind === "deleted" ? "inserted" : pair.kind === "inserted" ? "deleted" : "replaced";
	return { ...pair, kind, before: pair.after, after: pair.before };
}

export interface Span {
	from: number;
	to: number;
}

/** A block of the document that holds text, or one without any, such as a divider. A table is one as a whole. */
export interface Unit extends Span {
	/** From the left edge of the page's text to that of this block, in px. */
	inset: number;
	table: boolean;
}

/** Drawn words. The proposed side of a suggestion, or the original words of a Direct edit. */
export interface OldWords {
	proposed?: true;
	/** Of the change. */
	id: string;
	/** The same as long as the same words stand for the same edit. */
	key: string;
	/** Of the edit, as in `PlacedEdits.pieces`. */
	piece: string;
	at: number;
	text: string;
	/** The server cut it; the history has the whole. */
	cut: boolean;
	/** A line of its own above the block, whose text is not shown, as with a formula. */
	above?: true;
	/** They fill more than one line, and the new words begin the next. */
	breaks?: true;
}

/** Ranges in the editable text, including the words a proposal would replace. */
export interface NewWords extends Span {
	proposed?: true;
	id: string;
	/** Of the edit, as in `PlacedEdits.pieces`. */
	piece: string;
	look?: true;
}

export interface PlacedEdits {
	proposed?: true;
	id: string;
	edits: EditPair[];
	/** Names of its edits here, the same whenever the changes are placed again. */
	pieces: string[];
	/** Nothing tells what the words were: the summary of the change has to. */
	unknown: boolean;
	/** The words are the same and look different: what can be said of that. */
	look?: string;
}

/** What is drawn as one block: neighbouring paragraphs that one change touched, with all other changes in them. */
export interface PlannedBlock {
	/** A deletion with no surviving words uses the nearest heading for its card. */
	kind: "text" | "cell" | "gone";
	units: Unit[];
	/** Position after the last unit. */
	end: number;
	/** In the order of the text. */
	changes: PlacedEdits[];
	marks: NewWords[];
	olds: OldWords[];
}

const LIST_INSET = 20;
const QUOTE_INSET = 16;

function unitAt(doc: Node, pos: number, node: Node): Unit {
	const $pos = doc.resolve(pos);
	let inset = 0;
	for (let depth = 1; depth <= $pos.depth; depth++) {
		const { name } = $pos.node(depth).type;
		if (name.endsWith("_list")) inset += LIST_INSET;
		else if (name === "blockquote") inset += QUOTE_INSET;
	}
	return { from: pos, to: pos + node.nodeSize, inset, table: node.type.spec.tableRole === "table" };
}

/** The blocks a range touches. A range inside one cell gives the cell; one over several cells the table. */
function unitsOf(doc: Node, { from, to }: Span): { units: Unit[]; cell: boolean } {
	const units: Unit[] = [];
	let cell = false;
	doc.nodesBetween(from, to, (node, pos) => {
		if (node.type.spec.tableRole === "table") {
			let cells: Unit[] = [];
			node.descendants((child, offset) => {
				const at = pos + 1 + offset;
				if (child.isTextblock && at < to && at + child.nodeSize > from) cells.push(unitAt(doc, at, child));
				return !child.isTextblock;
			});
			cell = cells.length === 1 && from > pos + 1 && to < pos + node.nodeSize - 1;
			if (!cell) cells = [unitAt(doc, pos, node)];
			units.push(...cells);
			return false;
		}
		if (!node.isTextblock && !(node.isLeaf && node.isBlock)) return true;
		units.push(unitAt(doc, pos, node));
		return false;
	});
	return { units, cell: cell && units.length === 1 };
}

/** The text of blocks as `EditPair` writes it, with the positions of each character in the document. */
interface Flat {
	text: string;
	starts: number[];
	ends: number[];
}

function flatOf(doc: Node, units: readonly Unit[]): Flat {
	const flat: Flat = { text: "", starts: [], ends: [] };
	const add = (text: string, from: number, to: number, single = false) => {
		for (let i = 0; i < text.length; i++) {
			flat.starts.push(single ? from + i : from);
			flat.ends.push(single ? from + i + 1 : to);
		}
		flat.text += text;
	};
	let row = -1;
	let first = true;
	const block = (node: Node, pos: number, inRow = -1) => {
		if (!first) add(inRow >= 0 && inRow === row ? "\t" : "\n", pos, pos);
		first = false;
		row = inRow;
		if (node.isLeaf) return add(leafText(node), pos, pos + node.nodeSize);
		node.forEach((child, offset) => {
			const at = pos + 1 + offset;
			if (child.isText) add(child.text ?? "", at, at + child.nodeSize, true);
			else add(leafText(child), at, at + child.nodeSize);
		});
	};
	for (const { from, table } of units) {
		const node = doc.nodeAt(from);
		if (!node) continue;
		if (!table) {
			block(node, from);
			continue;
		}
		node.forEach((line, offset) => {
			line.forEach((cell, inner) => block(cell, from + offset + inner + 2, from + offset));
		});
	}
	return flat;
}

function leafText({ type, attrs }: Node): string {
	if (type.name === "hard_break") return "\n";
	if (type.name === "image") return attrs.alt;
	if (type.name === "math_inline") return attrs.tex;
	if (type.name === "wikilink") return attrs.raw;
	return type.name === "raw_inline" || type.name === "raw_block" ? attrs.source : "";
}

const compared = new WeakMap<EditPair, readonly TextPiece[]>();
/** Compared once: the pair of a change never changes. */
function piecesOf(pair: EditPair): readonly TextPiece[] {
	let pieces = compared.get(pair);
	if (!pieces) {
		pieces = compareTexts(pair.before?.text ?? "", pair.after?.text ?? "");
		compared.set(pair, pieces);
	}
	return pieces;
}

/** The same words before and after, as with a new link target, or nothing readable, as with a divider. */
export function saysNothing({ kind, before, after }: EditPair): boolean {
	if (kind === "inserted" || before?.cut) return false;
	return !before?.text.trim() || (after !== undefined && !after.cut && before.text === after.text);
}

interface Placed {
	units: Unit[];
	cell: boolean;
	marks: Span[];
	olds: Pick<OldWords, "at" | "text" | "cut" | "above">[];
	unknown?: true;
	look?: string;
	/** Behind the heading of the section it was deleted from. */
	gone?: number;
}

/** A formula is one position in the editor. If an exponent changes,
 * display the other formula in full beside it, not a detached digit.
 * Several differences inside the same atom share one replacement. */
function* wholePieces(flat: Flat, pair: EditPair, start: number) {
	const pieces = piecesOf(pair);
	const inside = (at: number) =>
		at > 0 && at < flat.text.length && flat.starts[at - 1] === flat.starts[at] && flat.ends[at] === flat.starts[at]! + 1;
	for (let i = 0; i < pieces.length; i++) {
		let piece = pieces[i]!;
		let first = start + piece.from;
		while (inside(first)) first--;
		let old = flat.text.slice(first, start + piece.from) + piece.old;
		let last = start + piece.to;
		while (inside(last)) last++;
		while (i + 1 < pieces.length && start + pieces[i + 1]!.from < last) {
			const next = pieces[++i]!;
			old += flat.text.slice(start + piece.to, start + next.from) + next.old;
			piece = next;
			last = Math.max(last, start + piece.to);
			while (inside(last)) last++;
		}
		yield { first, last, old: old + flat.text.slice(start + piece.to, last) };
	}
}

/** The old and the new words of a pair whose new text stands at `start` of `flat`. */
function draw(flat: Flat, pair: EditPair, start: number, proposed = false): Pick<Placed, "marks" | "olds"> {
	const marks: Span[] = [];
	const olds: Placed["olds"] = [];
	for (const { first, last, old } of wholePieces(flat, pair, start)) {
		const atBreak = first === flat.text.length || flat.starts[first] === flat.ends[first];
		// At the end of a block the old words belong to that block, not to the next one.
		// In Review put the drawn replacement after the real, struck words.
		const at = proposed && last > first ? flat.ends[last - 1] : atBreak && first > 0 ? flat.ends[first - 1]! : flat.starts[first];
		if (old && at !== undefined) olds.push({ at, text: old, cut: false });
		if (last > first) marks.push({ from: flat.starts[first]!, to: flat.ends[last - 1]! });
	}
	return { marks: marks.filter((mark) => mark.to > mark.from), olds };
}

/** Shown as a formula or a picture; its source is hidden, and words drawn in it would be too. */
const isDrawing = ({ type, attrs }: Node): boolean =>
	type.name === "math_block" || (type.name === "code_block" && /^mermaid\b/.test(attrs.info));

/**
 * What changed about words that are the same. The record holds no formatting, so it cannot tell which; where a link is, its
 * target may be what changed, and that has to be said. Of code and pictures the summary tells more.
 */
function lookOf(doc: Node, { from, to }: Span, { before }: EditPair): string | undefined {
	if (!before?.text.trim()) return undefined;
	let words = true;
	let link = false;
	doc.nodesBetween(from, to, (node) => {
		if (node.type.spec.code || (node.isLeaf && !node.isText)) words = false;
		if (node.marks.some((mark) => mark.type.name === "link")) link = true;
	});
	if (!words) return undefined;
	return link ? "Link or formatting changed" : "Formatting changed";
}

/** The blocks as they read before a later change that waits too. What that one took out stands, without width, where it was. */
function rewound(flat: Flat, later: EditPair): Flat {
	const start = later.after?.text && !later.after.cut && !later.before?.cut ? flat.text.indexOf(later.after.text) : -1;
	if (start < 0) return flat;
	const before: Flat = { text: "", starts: [], ends: [] };
	const copy = (from: number, to: number) => {
		before.text += flat.text.slice(from, to);
		for (let i = from; i < to; i++) {
			before.starts.push(flat.starts[i]!);
			before.ends.push(flat.ends[i]!);
		}
	};
	let at = 0;
	for (const { from, to, old } of piecesOf(later)) {
		const [first, last] = [start + from, start + to];
		copy(at, first);
		const left = flat.starts[first] ?? flat.ends[first - 1] ?? 0;
		const right = to > from ? flat.ends[last - 1]! : left;
		before.text += old;
		for (let i = 0; i < old.length; i++) {
			before.starts.push(left);
			before.ends.push(right);
		}
		at = last;
	}
	copy(at, flat.text.length);
	return before;
}

/** The text as it is, then as it was before each later change: two agents may have worked on one sentence. */
function* statesOf(flat: Flat, later: readonly EditPair[]): Generator<Flat> {
	yield flat;
	let state = flat;
	for (const pair of later) {
		const before = rewound(state, pair);
		if (before === state) continue;
		state = before;
		yield state;
	}
}

/** The anchor survived an owner edit but its sentence no longer matches.
 * Strike only what the agent originally replaced. Map surviving parts of
 * the added words independently, so new typing never inherits their mark. */
function afterTyping(flat: Flat, pair: EditPair, range: Span): Pick<Placed, "marks" | "olds"> {
	const pieces = piecesOf(pair);
	if (!pieces.length) return { marks: [], olds: [] };
	const saved = pair.after!.text;
	const marks: Span[] = [];
	const olds: Placed["olds"] = [];
	// Only the context of this edit can help disambiguate repeated words.
	const left = Math.max(0, flat.ends.findIndex((end) => end > range.from) - pieces[0]!.from);
	const right = flat.starts.findLastIndex((start) => start < range.to) + 1 + saved.length - pieces.at(-1)!.to;
	const runs = survivingText(saved, flat.text.slice(left, right));
	for (const piece of pieces) {
		let at: number | undefined;
		for (const run of runs) {
			const start = Math.max(piece.from, run.from);
			const end = Math.min(piece.to, run.to);
			if (end < start) continue;
			const offset = left + run.at - run.from;
			const from = Math.max(range.from, flat.starts[offset + start] ?? range.to);
			const to = Math.min(range.to, flat.ends[offset + end - 1] ?? range.from);
			if (from < to) marks.push({ from, to });
			if (from < to || piece.from === piece.to) at ??= Math.min(from, range.to);
		}
		if (piece.old) olds.push({ at: at ?? range.from, text: piece.old, cut: false });
	}
	return { marks, olds };
}

/** `later`: the pairs that were written after this one, the last one first. */
function placeAtAnchor(doc: Node, pair: EditPair, range: Span, later: readonly EditPair[], proposed = false): Placed {
	const { units, cell } = unitsOf(doc, range);
	const { before, after } = pair;
	const whole: Placed = { units, cell, marks: [range], olds: [] };
	if (pair.kind === "inserted" && !proposed) return whole;
	if (saysNothing(pair)) {
		const look = lookOf(doc, range, pair);
		return { ...whole, unknown: true, ...(look && { look }) };
	}
	const drawing = units.length === 1 ? doc.nodeAt(units[0]!.from) : null;
	if (drawing && isDrawing(drawing))
		return {
			...whole,
			marks: [{ from: units[0]!.from, to: units[0]!.to }],
			olds: [{ at: units[0]!.from, text: before?.text ?? "", cut: before?.cut === true, above: true }],
		};
	if (after?.text && !after.cut && !before?.cut) {
		const current = flatOf(doc, units);
		for (const flat of statesOf(current, later)) {
			for (let start = flat.text.indexOf(after.text); start >= 0; start = flat.text.indexOf(after.text, start + 1)) {
				const [from, to] = [flat.starts[start]!, flat.ends[start + after.text.length - 1]!];
				if (from > range.to || to < range.from) continue;
				const drawn = draw(flat, pair, start, proposed);
				// Of a long rewritten text only the paragraphs that differ are in the block.
				const places = [...drawn.marks, ...drawn.olds.map(({ at }) => ({ from: at, to: at }))];
				const [low, high] = [Math.min(...places.map((place) => place.from)), Math.max(...places.map((place) => place.to))];
				return { units: places.length > 0 ? units.filter((unit) => unit.to > low && unit.from < high) : units, cell, ...drawn };
			}
		}
		if (proposed) return { ...whole, units: [] };
		return { units, cell, ...afterTyping(current, pair, range) };
	}
	// The server cut this pair or the edit left no readable words.
	return { ...whole, olds: [{ at: range.from, text: before?.text ?? "", cut: before?.cut === true }] };
}

/** Words that were taken out of a sentence leave no anchor, but the sentence is still there, if it is there only once. */
function placeBySentence(doc: Node, pair: EditPair, later: readonly EditPair[]): Placed | undefined {
	const { after } = pair;
	if (!after?.text || after.cut || pair.before?.cut) return undefined;
	let found: Placed | undefined;
	let count = 0;
	doc.descendants((node, pos, parent) => {
		if (!node.isTextblock) return true;
		const units = [unitAt(doc, pos, node)];
		for (const flat of statesOf(flatOf(doc, units), later)) {
			let start = flat.text.indexOf(after.text);
			if (start < 0) continue;
			found ??= { units, cell: parent?.type.spec.tableRole === "row", ...draw(flat, pair, start) };
			for (; start >= 0; start = flat.text.indexOf(after.text, start + 1)) count++;
			break;
		}
		return false;
	});
	return count === 1 ? found : undefined;
}

/** The sentence was changed since it was last drawn: the old words stay where they are, moved along with the text. */
function placeWhereDrawn(doc: Node, drawn: readonly { at: number; text: string }[]): Placed | undefined {
	const [first] = drawn;
	if (!first) return undefined;
	const $at = doc.resolve(first.at);
	if (!$at.parent.isTextblock) return undefined;
	return {
		units: [unitAt(doc, $at.before(), $at.parent)],
		cell: $at.node(-1).type.spec.tableRole === "row",
		marks: [],
		olds: drawn.map((words) => ({ ...words, cut: false })),
	};
}

const KINDS = new Set(Object.values(KIND_LABELS));

/** All that is known of a deleted block is its label, "Section · Kind". It stands below that heading, if there is one such heading. */
function placeBySection(doc: Node, pair: EditPair): Placed | undefined {
	const cut = pair.label.lastIndexOf(" · ");
	if (cut < 0 || !KINDS.has(pair.label.slice(cut + 3))) return undefined;
	const section = pair.label.slice(0, cut);
	const ends: number[] = [];
	doc.forEach((node, pos) => {
		if (node.type.name === "heading" && node.textContent.trim().slice(0, 60) === section) ends.push(pos + node.nodeSize);
	});
	const { text = "", cut: short = false } = pair.before ?? {};
	return ends.length === 1
		? {
				units: [],
				cell: false,
				marks: [],
				olds: [{ at: ends[0]!, text, cut: short }],
				gone: ends[0]!,
				...(saysNothing(pair) && { unknown: true }),
			}
		: undefined;
}

/**
 * Puts the changes in blocks, in the order of the text. A change that is in none has no place left that could be named.
 * `drawn` answers where the old words of an edit stand now, for those that have no anchor.
 */
export function planChanges(
	doc: Node,
	changes: readonly InlineChange[],
	rangeOf: (anchor: DocAnchor) => Span | null,
	drawn: (piece: string) => readonly { at: number; text: string }[] = () => [],
): PlannedBlock[] {
	const blocks: PlannedBlock[] = [];
	const add = (change: InlineChange, index: number, placed: Placed, pair?: EditPair) => {
		const { units, cell, marks, gone } = placed;
		if (units.length === 0 && gone === undefined) return;
		const kind = gone !== undefined ? "gone" : cell ? "cell" : "text";
		const end = gone ?? units.at(-1)!.to;
		// What shares a paragraph shares its block, and joins blocks that were apart.
		const shared = blocks.filter(
			(block) =>
				block.kind === kind &&
				(gone !== undefined ? block.end === end : block.units[0]!.from < end && block.units.at(-1)!.to > units[0]!.from),
		);
		const block: PlannedBlock = { kind, units: [], end, changes: [], marks: [], olds: [] };
		for (const other of shared) {
			blocks.splice(blocks.indexOf(other), 1);
			for (const known of other.changes) {
				const same = block.changes.find((each) => each.id === known.id);
				if (same) {
					same.edits.push(...known.edits);
					same.pieces.push(...known.pieces);
					same.unknown &&= known.unknown;
					if (known.look) same.look = known.look;
				} else block.changes.push(known);
			}
			block.marks.push(...other.marks);
			block.olds.push(...other.olds);
		}
		const byPlace = new Map([...shared.flatMap((other) => other.units), ...units].map((unit) => [unit.from, unit]));
		block.units = [...byPlace.values()].sort((a, b) => a.from - b.from);
		block.end = gone ?? block.units.at(-1)!.to;
		let own = block.changes.find((each) => each.id === change.id);
		if (!own) {
			own = { id: change.id, edits: [], pieces: [], unknown: true, ...(change.proposal && { proposed: true }) };
			block.changes.push(own);
		}
		if (pair) own.edits.push(pair);
		const piece = `${change.id}:${index}`;
		own.pieces.push(piece);
		if (!placed.unknown) own.unknown = false;
		if (placed.look) own.look = placed.look;
		block.marks.push(
			...marks.map((mark) => ({
				...mark,
				id: change.id,
				piece,
				...(change.proposal && { proposed: true as const }),
				...(placed.look && { look: true as const }),
			})),
		);
		for (const [n, old] of placed.olds.entries()) {
			if (!old.text.trim() && !old.cut) continue;
			const breaks =
				!old.above &&
				(change.proposal
					? marks.some((mark) => mark.to === old.at && fillsLines(doc.textBetween(mark.from, mark.to, "\n")))
					: marks.some((mark) => mark.from === old.at) && fillsLines(old.text));
			block.olds.push({
				...old,
				id: change.id,
				piece,
				...(change.proposal && { proposed: true as const }),
				key: `${piece}:${n}:${old.text}`,
				...(breaks && { breaks }),
			});
		}
		blocks.push(block);
	};
	const all = changes.flatMap((change) => (change.proposal ? [] : (change.edits ?? [])));
	for (const change of changes) {
		const edits = change.edits ?? [];
		const told = new Set(edits.map(({ anchor }) => anchor));
		for (const [index, anchor] of change.anchors.entries()) {
			const range = told.has(index) ? null : rangeOf(anchor);
			if (range) add(change, edits.length + index, { ...unitsOf(doc, range), marks: [range], olds: [], unknown: true });
		}
		for (const [index, pair] of edits.entries()) {
			const anchor = pair.anchor === undefined ? undefined : change.anchors[pair.anchor];
			const range = anchor && rangeOf(anchor);
			if (change.proposal) {
				const mirror = reversed(pair);
				if (range) add(change, index, placeAtAnchor(doc, mirror, range, [], true), pair);
				else if (!pair.before?.text && pair.after?.text) {
					// An empty document has no character on which to hang an anchor.
					const first = doc.firstChild;
					if (first?.isTextblock && !doc.textContent)
						add(
							change,
							index,
							{ units: [unitAt(doc, 0, first)], cell: false, marks: [], olds: [{ at: 1, text: pair.after.text, cut: !!pair.after.cut }] },
							pair,
						);
					else {
						const placed = placeBySection(doc, mirror);
						if (placed) add(change, index, placed, pair);
					}
				}
				continue;
			}
			const later = all.slice(all.indexOf(pair) + 1).reverse();
			const placed = range
				? placeAtAnchor(doc, pair, range, later)
				: anchor
					? undefined
					: (placeBySentence(doc, pair, later) ?? placeWhereDrawn(doc, drawn(`${change.id}:${index}`)) ?? placeBySection(doc, pair));
			if (placed) add(change, index, placed, pair);
		}
	}
	for (const block of blocks) {
		const first = (id: string) =>
			Math.min(
				...[
					...block.marks.filter((mark) => mark.id === id).map((mark) => mark.from),
					...block.olds.filter((old) => old.id === id).map((old) => old.at),
				],
			);
		const order = new Map(block.changes.map(({ id }) => [id, first(id)]));
		block.changes.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
	}
	return blocks.sort((a, b) => a.end - b.end);
}

/** Characters of Chinese in a line of the text column. */
const LINE_WIDTH = 36;
/** The longer a text, the less of it is read. */
const SHORT_LINES = 2;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const withoutBreaks = (text: string): string => text.replace(/^\n+|\n+$/g, "");

/** The start of a text that is longer than so many lines. */
export function shortened(text: string, lines = SHORT_LINES): string | undefined {
	let width = 0;
	for (const { segment, index } of graphemes.segment(text)) {
		width += segment === "\n" ? LINE_WIDTH : segment.charCodeAt(0) < 0x2e80 ? 0.5 : 1;
		if (width > lines * LINE_WIDTH && index + segment.length < text.length) return text.slice(0, index).trimEnd();
	}
	return undefined;
}

function fillsLines(old: string): boolean {
	const text = withoutBreaks(old);
	return text.includes("\n") || shortened(text, 1) !== undefined;
}

export interface OldWordsHost {
	/** What the owner opened, by key, so that it stays open when the words are drawn again. */
	opened: Set<string>;
	onHistory(): void;
	onProposed?(): void;
	/** The words were clicked. */
	onPress(id: string, pos: number | undefined): void;
}

/**
 * The words are drawn by the style sheet from an attribute. So they are no text of the page either: the browser neither
 * selects, copies, nor finds them. What they say is in the description of the block.
 */
export function drawOldWords(old: OldWords, host: OldWordsHost, getPos: () => number | undefined, block = false): HTMLElement {
	const dom = document.createElement(block ? "div" : "span");
	dom.className = `doc-old${old.proposed ? " doc-proposal" : ""}${block ? " doc-old-block" : ""}${old.breaks ? (old.proposed ? " doc-new-breaks" : " doc-old-breaks") : ""}`;
	dom.contentEditable = "false";
	dom.dataset.oldWords = old.id;
	dom.dataset.piece = old.piece;
	const text = withoutBreaks(sanitize(old.text));
	const short = old.cut ? (shortened(text) ?? text) : shortened(text);
	const words = document.createElement(old.proposed ? "ins" : "del");
	words.className = old.proposed ? "doc-add doc-suggested" : "doc-del";
	words.setAttribute("aria-hidden", "true");
	words.addEventListener("mousedown", (event) => {
		if (event.button !== 0) return;
		event.preventDefault();
		host.onPress(old.id, getPos());
	});
	if (text) dom.append(words);
	const button = document.createElement("button");
	const show = () => {
		const open = !old.cut && host.opened.has(old.key);
		words.dataset.old = short === undefined || open ? text : `${short}…`;
		// What the server cut is only in the history.
		button.textContent = old.cut ? (old.proposed ? "Show proposed" : "Show in history") : open ? "Show less" : "Show all";
		if (old.cut) return;
		button.setAttribute("aria-label", (open ? "Show less of the " : "Show all of the ") + (old.proposed ? "proposed" : "old") + " text");
		button.setAttribute("aria-expanded", String(open));
	};
	if (short !== undefined) {
		button.type = "button";
		button.className = "doc-old-more";
		button.dataset.showOld = "";
		button.addEventListener("click", () => {
			if (old.cut) return old.proposed ? host.onProposed?.() : host.onHistory();
			if (!host.opened.delete(old.key)) host.opened.add(old.key);
			show();
		});
		dom.append(button);
	}
	show();
	return dom;
}

/** Only words are decorations. Decisions belong in the margin. */
export function changeDecorations(doc: Node, blocks: readonly PlannedBlock[], host: OldWordsHost): Decoration[] {
	const found: Decoration[] = [];
	const own = { stopEvent: () => true, ignoreSelection: true };
	for (const block of blocks) {
		for (const { id, piece, from, to, look, proposed } of block.marks) {
			const attrs = {
				class: look ? "doc-look" : proposed ? "doc-del doc-replaced" : "doc-add",
				"data-doc-change": id,
				"data-piece": piece,
			};
			const node = doc.nodeAt(from);
			if (node && !node.isText && from + node.nodeSize === to) {
				// A line under the words, not one across the column.
				found.push(look && node.isTextblock ? Decoration.inline(from + 1, to - 1, attrs) : Decoration.node(from, to, attrs));
				continue;
			}
			found.push(Decoration.inline(from, to, attrs));
			// What shows no text of its own inside a longer range, such as a divider or a formula.
			doc.nodesBetween(from, to, (child, pos) => {
				if (isDrawing(child)) found.push(Decoration.node(pos, pos + child.nodeSize, attrs));
				if (child.isBlock && child.isLeaf && pos >= from && pos + child.nodeSize <= to)
					found.push(Decoration.node(pos, pos + child.nodeSize, attrs));
			});
		}
		for (const old of block.olds) {
			const redraw = (at: number): Decoration =>
				Decoration.widget(at, (_view, getPos) => drawOldWords(old, host, getPos, old.above), {
					...own,
					key: `old-${old.key}${old.breaks ? ":breaks" : ""}`,
					side: -1,
					oldWords: old,
					redraw,
				});
			found.push(redraw(old.at));
		}
	}
	return found;
}
