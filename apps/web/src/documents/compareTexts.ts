/**
 * What an edit changed, for a reader: words of Latin text, characters of Chinese. Few whole pieces are easier to read
 * than an exact scatter, so pieces that are close become one, and a sentence that is mostly different changes as a whole.
 */
export interface TextPiece {
	/** The new words, as offsets in the new text; empty where words only went. */
	from: number;
	to: number;
	/** The words that stood there before; empty where words were only added. */
	old: string;
}

/** Between two changes at least this much has to be the same to stay unmarked; see `weight`. */
const APART = 4;
/** With less than this share the same, a sentence counts as rewritten. */
const MOSTLY_SAME = 0.5;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** A word with its inner marks, as "don't" and "3.5"; or anything else, which is taken by character. */
const WORDS =
	/(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_])+(?:['’.](?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}_])+)*/gu;
const SENTENCES = /[\s\S]*?(?:[。！？]+[”’」』）》"')]*|[.!?]+(?=\s)[^\S\n]*|\n|$)/g;

function tokensOf(text: string): string[] {
	const tokens: string[] = [];
	const others = (part: string) => {
		for (const { segment } of graphemes.segment(part)) tokens.push(segment);
	};
	let at = 0;
	for (const match of text.matchAll(WORDS)) {
		others(text.slice(at, match.index));
		tokens.push(match[0]);
		at = match.index + match[0].length;
	}
	others(text.slice(at));
	return tokens;
}

const sentencesOf = (text: string): string[] => (text.match(SENTENCES) ?? []).filter(Boolean);

/** How much of a text one reads: a word counts as two characters of Chinese, spaces and punctuation not at all. */
function weight(tokens: readonly string[]): number {
	let sum = 0;
	for (const token of tokens)
		if (/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(token))
			sum += /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(token) ? 1 : 2;
	return sum;
}

interface Hunk {
	/** Ranges of items in the two lists. */
	a: [number, number];
	b: [number, number];
}

/**
 * The places where two lists differ, by their longest common part. The table has one cell for each pair of items; the
 * texts of an edit have at most 2,000 characters, which makes 8 MB for a moment.
 */
function hunksOf(a: readonly string[], b: readonly string[]): Hunk[] {
	let start = 0;
	while (start < a.length && start < b.length && a[start] === b[start]) start++;
	let end = 0;
	while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
	const [rows, columns] = [a.length - end - start, b.length - end - start];
	if (rows === 0 && columns === 0) return [];
	if (rows === 0 || columns === 0) return [{ a: [start, start + rows], b: [start, start + columns] }];
	// Expanded cards and speaker notes can show a full document field.
	// Keep the common ends without allocating a quadratic matrix for it.
	if (rows * columns > 4_000_000) return [{ a: [start, start + rows], b: [start, start + columns] }];
	const width = columns + 1;
	const common = new Uint16Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = columns - 1; j >= 0; j--) {
			common[i * width + j] =
				a[start + i] === b[start + j]
					? common[(i + 1) * width + j + 1]! + 1
					: Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	const hunks: Hunk[] = [];
	let [i, j] = [0, 0];
	while (i < rows || j < columns) {
		if (i < rows && j < columns && a[start + i] === b[start + j]) {
			i++;
			j++;
			continue;
		}
		const [fromA, fromB] = [i, j];
		while ((i < rows || j < columns) && !(i < rows && j < columns && a[start + i] === b[start + j])) {
			if (j === columns || (i < rows && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) i++;
			else j++;
		}
		hunks.push({ a: [start + fromA, start + i], b: [start + fromB, start + j] });
	}
	return hunks;
}

/** Changes inside texts that were found to differ. */
/** Map surviving graphemes of a saved edit to the current text. Unlike the
 * word comparison, this must leave the owner's typing in the middle unmarked.
 * Keep the same bound as hunksOf even if the paragraph has since grown. */
export function survivingText(saved: string, current: string): { from: number; to: number; at: number }[] {
	if (saved.length * current.length > 4_000_000) return [];
	const split = (text: string) => Array.from(graphemes.segment(text), ({ segment }) => segment);
	const [a, b] = [split(saved), split(current)];
	const runs: { from: number; to: number; at: number }[] = [];
	let from = 0;
	let at = 0;
	let start = 0;
	for (const hunk of hunksOf(a, b)) {
		const to = from + a.slice(start, hunk.a[0]).join("").length;
		if (to > from) runs.push({ from, to, at });
		at += to - from + b.slice(...hunk.b).join("").length;
		from = to + a.slice(...hunk.a).join("").length;
		start = hunk.a[1];
	}
	if (from < saved.length) runs.push({ from, to: saved.length, at });
	return runs;
}

function compareWords(before: string, after: string, base: number): TextPiece[] {
	const [a, b] = [tokensOf(before), tokensOf(after)];
	const hunks: Hunk[] = [];
	for (const hunk of hunksOf(a, b)) {
		const last = hunks.at(-1);
		if (last && weight(b.slice(last.b[1], hunk.b[0])) < APART) [last.a[1], last.b[1]] = [hunk.a[1], hunk.b[1]];
		else hunks.push(hunk);
	}
	const gone = weight(hunks.flatMap((hunk) => a.slice(...hunk.a)));
	const added = weight(hunks.flatMap((hunk) => b.slice(...hunk.b)));
	const [all, now] = [weight(a), weight(b)];
	// Where text was only added or only taken out, the rest is as it was, however little that is.
	const oneWay = hunks.every((hunk) => hunk.a[0] === hunk.a[1]) || hunks.every((hunk) => hunk.b[0] === hunk.b[1]);
	if (!oneWay && (all - gone + now - added) / (all + now) < MOSTLY_SAME) return [{ from: base, to: base + after.length, old: before }];
	const offsets = [0];
	for (const token of b) offsets.push(offsets.at(-1)! + token.length);
	return hunks.map((hunk) => ({ from: base + offsets[hunk.b[0]]!, to: base + offsets[hunk.b[1]]!, old: a.slice(...hunk.a).join("") }));
}

/** The pieces that differ, in ascending order, none touching the next. */
export function compareTexts(before: string, after: string): TextPiece[] {
	const [a, b] = [sentencesOf(before), sentencesOf(after)];
	const pieces: TextPiece[] = [];
	const add = (piece: TextPiece) => {
		const last = pieces.at(-1);
		if (last?.to === piece.from) [last.to, last.old] = [piece.to, last.old + piece.old];
		else pieces.push(piece);
	};
	let base = 0;
	let next = 0;
	for (const hunk of hunksOf(a, b)) {
		for (; next < hunk.b[0]; next++) base += b[next]!.length;
		const [old, now] = [a.slice(...hunk.a), b.slice(...hunk.b)];
		// As many sentences as before: each is compared with its own. Otherwise all of them as one text.
		const pairs =
			old.length === now.length ? old.map((text, index) => [text, now[index]!] as const) : [[old.join(""), now.join("")] as const];
		for (const [was, is] of pairs) {
			for (const piece of compareWords(was, is, base)) add(piece);
			base += is.length;
		}
		next = hunk.b[1];
	}
	return pieces;
}
