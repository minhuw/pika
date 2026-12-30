/**
 * The text of a file that the document editor shows. The editor holds "\n" only; the file keeps the line ends it has.
 * Marks are what others changed since the file was opened: the owner decides on them, and never sees one on their own words.
 */
import { applyChanges, hunks, type TextChange } from "@pika/docs-text/merge";

export type LocalDocumentMode = "text" | "latex" | "typst" | "web";

/** The document mode for files that open in the document editor. */
export const documentModeOf = (path: string): LocalDocumentMode | undefined =>
	/\.(?:md|markdown|mdown)$/i.test(path)
		? "text"
		: /\.tex$/i.test(path)
			? "latex"
			: /\.typ$/i.test(path)
				? "typst"
				: /\.html?$/i.test(path)
					? "web"
					: undefined;

/** Files that open in the document editor. */
export const isDocumentPath = (path: string): boolean => documentModeOf(path) !== undefined;

export const toLf = (raw: string): string => (raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw);

/**
 * `raw` changed so that it reads `next`. Only what differs is touched, and a new line ends as the one before it, or else
 * after it. A lone "\r" is a line end of its own: where an edit would put it before a "\n", it becomes "\n", because the
 * two would read as one.
 */
export function spliceRaw(raw: string, next: string): string {
	if (!raw.includes("\r")) return toLf(next);
	const changes = hunks(toLf(raw), toLf(next));
	if (changes.length === 0) return raw;
	let out = "";
	const add = (piece: string) => {
		// Several in a row all change: the last alone would join the one before it.
		out = (piece.startsWith("\n") ? out.replace(/\r+$/, (ends) => "\n".repeat(ends.length)) : out) + piece;
	};
	/** Offsets in `raw` and in its "\n" form that are the same place. */
	let [at, plain, copied] = [0, 0, 0];
	const advance = (to: number) => {
		for (; plain < to; plain++) at += raw[at] === "\r" && raw[at + 1] === "\n" ? 2 : 1;
	};
	for (const { from, to, insert } of changes) {
		advance(from);
		add(raw.slice(copied, at));
		add(insert.includes("\n") ? insert.replaceAll("\n", lineEndAt(raw, at)) : insert);
		advance(to);
		copied = at;
	}
	add(raw.slice(copied));
	return out;
}

function lineEndAt(raw: string, at: number): string {
	const before = /(\r\n|\r|\n)[^\r\n]*$/.exec(raw.slice(0, at));
	const after = before ?? /\r\n|\r|\n/.exec(raw.slice(at));
	return after?.[1] ?? after?.[0] ?? "\n";
}

/** What others changed in one place: `[from, to)` of the present text stands where `old` stood. */
export interface Mark {
	id: string;
	from: number;
	to: number;
	old: string;
	at: number;
}

let made = 0;
const newMarkId = (): string => `mark-${++made}`;

/** The text as it was before the marked changes. */
export const withoutMarks = (text: string, marks: readonly Mark[]): string =>
	applyChanges(
		text,
		marks.map(({ from, to, old }) => ({ from, to, insert: old })),
	);

/** Moves the marks along with an edit of the owner (`letterHunks`). What the owner wrote inside a mark splits it, and is not marked. */
export function afterOwnEdit(marks: readonly Mark[], changes: readonly TextChange[]): readonly Mark[] {
	if (marks.length === 0) return marks;
	let now = [...marks];
	// From the end, so that no change moves the place of another.
	for (const { from, to, insert } of [...changes].reverse()) {
		const shift = insert.length - (to - from);
		now = now.flatMap((mark): Mark[] => {
			if (mark.to <= from) return [mark];
			if (mark.from >= to) return [{ ...mark, from: mark.from + shift, to: mark.to + shift }];
			// The owner replaced all of it, or the place where something was deleted: that is a decision too.
			if (from <= mark.from && to >= mark.to) return [];
			const before = { ...mark, to: Math.max(mark.from, from) };
			const after = { ...mark, from: Math.max(to, mark.from) + shift, to: mark.to + shift };
			if (from <= mark.from) return [after];
			if (to >= mark.to) return [before];
			return [before, { ...after, id: newMarkId(), old: "" }];
		});
	}
	return now;
}

/** Marks what others changed in `text`. A change over an earlier mark keeps the words from before both. */
export function afterOtherEdit(text: string, marks: readonly Mark[], changes: readonly TextChange[], at: number): readonly Mark[] {
	let now = [...marks];
	let current = text;
	for (const change of [...changes].reverse()) {
		const touched = now.filter((mark) => mark.to >= change.from && mark.from <= change.to);
		const from = Math.min(change.from, ...touched.map((mark) => mark.from));
		const to = Math.max(change.to, ...touched.map((mark) => mark.to));
		const shift = change.insert.length - (change.to - change.from);
		const old = applyChanges(
			current,
			touched.map((mark) => ({ from: mark.from, to: mark.to, insert: mark.old })),
			from,
			to,
		);
		const after = current.slice(from, change.from) + change.insert + current.slice(change.to, to);
		let grown = 0;
		const fresh = hunks(old, after).map((piece): Mark => {
			const start = from + piece.from + grown;
			grown += piece.insert.length - (piece.to - piece.from);
			return { id: newMarkId(), from: start, to: start + piece.insert.length, old: old.slice(piece.from, piece.to), at };
		});
		now = [
			...now.filter((mark) => mark.to < change.from),
			...fresh,
			...now.filter((mark) => mark.from > change.to).map((mark) => ({ ...mark, from: mark.from + shift, to: mark.to + shift })),
		];
		current = current.slice(0, change.from) + change.insert + current.slice(change.to);
	}
	return now;
}
