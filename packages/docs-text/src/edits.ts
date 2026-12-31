/** The old and the new text of an agent's operation, as the owner reads them: what the rich view shows, without its formatting. */
import type { EditPair } from "@pika/documents";
import type { Info, RichDocument } from "./rich/index.ts";
import { outerChange } from "./source.ts";

export interface Range {
	from: number;
	to: number;
}
type RichNode = RichDocument["doc"];

/** Stand in for a hard line break and for the border of two table cells, so that only the end of a block reads as "\n". */
const BREAK = "\u2028";
const CELL = "\u2029";

/** The text of the blocks in a range of the source, one line each. Of a block that is only partly in it, that part. */
function plainIn(parsed: RichDocument, range: Range): string {
	return parsed.blocks
		.filter((block) => block.to > range.from && block.from < range.to)
		.map((block) => plainOf(block.parsed, block.info, { from: range.from - block.from, to: range.to - block.from }))
		.join("\n");
}

function plainOf(node: RichNode, info: Info, range: Range): string {
	if (node.isTextblock) {
		const { starts = [], ends = [] } = info.text ?? {};
		let first = 0;
		while (first < starts.length && ends[first] <= range.from) first++;
		let last = starts.length;
		while (last > first && starts[last - 1] >= range.to) last--;
		return node.textBetween(first, last, "", leafText);
	}
	if (node.isLeaf) return leafText(node);
	const parts: string[] = [];
	for (const [index, child] of (info.children ?? []).entries()) {
		// A cell that its row does not write has no characters, but still its place.
		const touches = child.from < range.to && (child.to > range.from || (child.from === child.to && child.to === range.from));
		if (touches && !child.blank) parts.push(plainOf(node.child(index), child, range));
	}
	return parts.join(node.type.name === "table_row" ? CELL : "\n");
}

/** Pictures read as their description and formulas as their TeX. What has no other form than its source is shown as that. */
function leafText({ type, attrs }: RichNode): string {
	switch (type.name) {
		case "hard_break":
			return BREAK;
		case "image":
			return attrs.alt;
		case "math_inline":
			return attrs.tex;
		case "raw_inline":
		case "raw_block":
			return attrs.source;
		case "wikilink":
			return attrs.raw;
		case "divider":
			return "";
		default:
			throw new Error(`No text for ${type.name}`);
	}
}

/** The end of a sentence with the space after it, and the border of a block or cell, which ends one too. */
const END = /(?:[。！？]+[”’」』）》"')]*|(?<![.!?])[.!?]+(?=\s|$))[^\S\n\u2029]*[\n\u2029]?|[\n\u2029]/g;

function sentenceStarts(text: string): number[] {
	const starts = [0];
	for (const match of text.matchAll(END)) {
		const end = match.index + match[0].length;
		if (end < text.length || /[\n\u2029]$/.test(match[0])) starts.push(end);
	}
	return starts;
}

/** The sentences a range touches; for an empty range, the one it is in. */
function sentencesAround(text: string, { from, to }: Range): Range {
	const starts = sentenceStarts(text);
	const last = Math.max(from, to - 1);
	return { from: starts.findLast((start) => start <= from) ?? 0, to: starts.find((start) => start > last) ?? text.length };
}

/** Both texts cut to the sentences around their difference, or around `same` when they do not differ. */
function changedSentences(before: string, after: string, same: Range): [string, string] {
	const change = before === after ? { ...same, insert: before.slice(same.from, same.to) } : outerChange(before, after);
	const old = sentencesAround(before, change);
	const now = sentencesAround(after, { from: change.from, to: change.from + change.insert.length });
	// What is around the difference is the same on both sides, so the longer reach is a border of sentences in both.
	const from = Math.min(old.from, now.from);
	const rest = Math.min(before.length - old.to, after.length - now.to);
	return [before.slice(from, before.length - rest), after.slice(from, after.length - rest)];
}

export interface Touched {
	old: RichDocument;
	now: RichDocument;
	/** The place in the old source; absent for an insertion. */
	was?: Range;
	/** The place in the new source; absent for a deletion. */
	is?: Range;
	/** The part of `was` that was replaced, when the rest of the place stayed: the pair then holds its sentences only. */
	part?: Range;
}

export function editPair({ old, now, was, is, part }: Touched, label: string, anchor?: number): EditPair {
	let before = was && plainIn(old, was);
	let after = is && plainIn(now, is);
	if (part && was && before !== undefined && after !== undefined) {
		const to = plainIn(old, { from: was.from, to: part.to }).length;
		const from = Math.min(to, before.length - plainIn(old, { from: part.from, to: was.to }).length);
		[before, after] = changedSentences(before, after, { from, to });
	}
	const [first, second] = [before, after].map((text) => text?.replaceAll(BREAK, "\n").replaceAll(CELL, "\t").replace(/^\s*\n/, "").trimEnd());
	// A phrase that was taken out and leaves nothing readable was deleted, whatever is left of its Markdown.
	const kind = first === undefined ? "inserted" : second === undefined || (!second && anchor === undefined) ? "deleted" : "replaced";
	return {
		kind,
		label,
		...(anchor !== undefined && { anchor }),
		...(kind !== "inserted" && { before: { text: first ?? "" } }),
		...(kind !== "deleted" && { after: { text: second ?? "" } }),
	};
}
