/**
 * What others changed in a file, as the changes of a document: the same block in the text shows them. The marks say where
 * and what stood there; here they get the words around them, one change for each paragraph, list item, or cell.
 */
import { createTextAnchor, editPair, labelAt, outerChange, parsedOf, placeOfRange, type Range } from "@pika/docs-text";
import { RichDocument } from "@pika/docs-text/rich";
import { type AgentChange, DOCUMENT_LIMITS, type EditPair, type EditText } from "@pika/documents";
import type * as Y from "yjs";
import { type Mark, withoutMarks } from "../../nodes/document-text";
import { changeDescription } from "../changeDescription";

export interface FileChange {
	change: AgentChange;
	marks: readonly string[];
}

/** Nothing on the disk tells who wrote it. */
const AUTHOR = { kind: "agent" as const, agent: { sessionId: "disk", name: "Changed on disk" } };

/** A mark with its place in the text from before the changes. */
interface Placed {
	mark: Mark;
	was: Range;
}

function trimmed(source: string, { from, to }: Range): Range {
	while (from < to && /\s/.test(source[from]!)) from++;
	while (to > from && /\s/.test(source[to - 1]!)) to--;
	return { from, to };
}
const isEmpty = ({ from, to }: Range): boolean => from >= to;
const covers = (outer: Range, inner: Range): boolean => outer.from <= inner.from && outer.to >= inner.to;

/** Of a long text the start: comparing it word by word would take the page's time and memory. */
const limited = (text: EditText | undefined): EditText | undefined =>
	text && text.text.length > DOCUMENT_LIMITS.editTextChars ? { text: text.text.slice(0, DOCUMENT_LIMITS.editTextChars), cut: true } : text;

interface Group {
	was?: Range;
	is?: Range;
	placed: Placed[];
}

/** Makes the changes of one document again and again, and gives the same object for one that stayed the same. */
export class FileChanges {
	#before: RichDocument | undefined;
	#known = new Map<string, { key: string; found: FileChange }>();

	of(doc: Y.Doc, marks: readonly Mark[]): FileChange[] {
		if (marks.length === 0) {
			this.#before = undefined;
			this.#known.clear();
			return [];
		}
		const now = parsedOf(doc);
		const source = withoutMarks(now.source, marks);
		const old = !this.#before
			? RichDocument.parse(source)
			: this.#before.source === source
				? this.#before
				: this.#before.update(outerChange(this.#before.source, source));
		this.#before = old;
		let shift = 0;
		const placed = marks.map((mark): Placed => {
			const from = mark.from + shift;
			shift += mark.old.length - (mark.to - mark.from);
			return { mark, was: { from, to: from + mark.old.length } };
		});
		const groups = groupsOf(now, old, placed);
		const shown = groups.slice(0, DOCUMENT_LIMITS.pendingChanges - 1);
		const rest = groups.slice(shown.length).flatMap((group) => group.placed);
		const found = shown.map((group) => this.#change(doc, now, old, group));
		if (rest.length > 0) found.push(restOf(doc, rest));
		const next = new Map(found.map((each) => [each.change.id, { key: JSON.stringify([each.marks, each.change.edits]), found: each }]));
		const same = [...next.values()].map((each) => {
			const known = this.#known.get(each.found.change.id);
			return known?.key === each.key ? known : each;
		});
		this.#known = new Map(same.map((each) => [each.found.change.id, each]));
		return same.map((each) => each.found);
	}

	#change(doc: Y.Doc, now: RichDocument, old: RichDocument, { was, is, placed }: Group): FileChange {
		const [first, last] = [placed[0]!, placed.at(-1)!];
		const label = is ? labelAt(now, first.mark.from) : labelAt(old, was!.from);
		const part =
			is && was ? { from: Math.max(was.from, first.was.from), to: Math.min(was.to, Math.max(first.was.from, last.was.to)) } : undefined;
		const pair = editPair(
			{ old, now, ...(was && { was }), ...(is && { is }), ...(part && part.to >= part.from && { part }) },
			label,
			is ? 0 : undefined,
		);
		const edit: EditPair = {
			...pair,
			...(pair.before && { before: limited(pair.before) }),
			...(pair.after && { after: limited(pair.after) }),
		};
		// Where words were only taken out, their neighbours hold the place.
		const at = is && (last.mark.to > first.mark.from ? trimmed(now.source, { from: first.mark.from, to: last.mark.to }) : undefined);
		const held = is && (at && !isEmpty(at) ? at : { from: Math.max(is.from, first.mark.from - 1), to: Math.min(is.to, last.mark.to + 1) });
		return {
			marks: placed.map(({ mark }) => mark.id),
			change: {
				id: first.mark.id,
				author: AUTHOR,
				turnId: String(first.mark.at),
				createdAt: Math.max(...placed.map(({ mark }) => mark.at)),
				summary: summaryOf(edit),
				anchors: held && !isEmpty(held) ? [createTextAnchor(doc, held.from, held.to)] : [],
				edits: [edit],
				status: "pending",
				revertible: true,
			},
		};
	}
}

/** The card always shows it, so it must be true of words that changed too. */
function summaryOf(edit: EditPair): string {
	const { before, after } = edit;
	const sameWords = !before?.cut && !after?.cut && (before?.text ?? "").trim() === (after?.text ?? "").trim();
	return sameWords ? "Changed the Markdown, not the words" : changeDescription([edit]);
}

function restOf(doc: Y.Doc, placed: readonly Placed[]): FileChange {
	const [first] = placed;
	return {
		marks: placed.map(({ mark }) => mark.id),
		change: {
			id: first!.mark.id,
			author: AUTHOR,
			turnId: String(first!.mark.at),
			createdAt: first!.mark.at,
			summary: `${placed.length} more places changed`,
			anchors: placed.filter(({ mark }) => mark.to > mark.from).map(({ mark }) => createTextAnchor(doc, mark.from, mark.to)),
			status: "pending",
			revertible: true,
		},
	};
}

function groupsOf(now: RichDocument, old: RichDocument, placed: readonly Placed[]): Group[] {
	const groups: Group[] = [];
	/** The place in the old text of a place of the present one, whose borders no mark crosses, or which lie at its edge. */
	const before = (range: Range): Range => {
		const at = (offset: number, end: boolean) => {
			let result = offset;
			for (const { mark } of placed) {
				if (mark.to < offset || (mark.to === offset && (end || mark.from < mark.to))) result += mark.old.length - (mark.to - mark.from);
				else if (mark.from < offset) result += mark.from - offset + (end ? mark.old.length : 0);
				else break;
			}
			return result;
		};
		return trimmed(old.source, { from: at(range.from, false), to: Math.max(at(range.from, false), at(range.to, true)) });
	};
	for (const each of placed) {
		const { mark, was } = each;
		const written = trimmed(now.source, mark);
		const gone = trimmed(old.source, was);
		const oldPlace = isEmpty(gone) || old.blocks.length === 0 ? undefined : placeOfRange(old, gone.from, gone.to);
		if (now.blocks.length === 0) {
			if (oldPlace) groups.push({ was: { from: oldPlace.from, to: oldPlace.to }, placed: [each] });
			continue;
		}
		const place = isEmpty(written) ? placeOfRange(now, mark.from, mark.from) : placeOfRange(now, written.from, written.to);
		const is = { from: place.from, to: place.to };
		if (isEmpty(written) && oldPlace && covers(gone, oldPlace)) {
			groups.push({ was: { from: oldPlace.from, to: oldPlace.to }, placed: [each] });
			continue;
		}
		if (isEmpty(gone) && !isEmpty(written) && covers(written, is)) {
			groups.push({ is, placed: [each] });
			continue;
		}
		const last = groups.at(-1);
		// One change for the marks of one paragraph.
		if (last?.is && last.was && is.from < last.is.to) {
			last.is = { from: Math.min(last.is.from, is.from), to: Math.max(last.is.to, is.to) };
			last.was = before(last.is);
			last.placed.push(each);
			continue;
		}
		const wasPlace = before(is);
		groups.push({ is, ...(isEmpty(wasPlace) ? {} : { was: wasPlace }), placed: [each] });
	}
	return groups;
}
