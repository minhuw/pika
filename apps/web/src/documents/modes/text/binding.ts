/**
 * Keeps a ProseMirror view and the Markdown source of a document the same. Every edit of the view becomes the smallest
 * change of the source that says it; every other change of the source is parsed and shown as the smallest change of the view.
 *
 * What an input method composes is one edit that is held back: its letters are only on the screen, and edits from elsewhere
 * wait, because the DOM around the caret belongs to it. At its end the result is written, as one step of undo, to where its
 * place has moved. When it ends without a result, the text that was selected at its start is put back and selected again.
 *
 * Behind a last block that text cannot follow, such as a table, the view can show one empty paragraph that the source does
 * not have: `spare`. It is left out wherever the two are compared, and becomes a part of the document with its first content.
 */
import { diffText, outerChange, parsedOf, sourceOf, type TextChange, writeSource } from "@pika/docs-text";
import { type RichDocument, schema, writeEdit } from "@pika/docs-text/rich";
import type { DocumentSession } from "@pika/documents";
import type { Node } from "prosemirror-model";
import { type EditorState, NodeSelection, Selection, TextSelection, type Transaction } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import type * as Y from "yjs";
import { endsWithoutText } from "./commands";
import { undoOf } from "./state";

/** Set on transactions that bring the view to the source; they are not edits. */
export const FROM_SOURCE = "pika-from-source";

export type Delta = Y.YTextEvent["delta"];

/** Where an offset of the old text is after `delta`. Text inserted exactly there goes before it when `side` is 1. */
export function mapOffset(offset: number, delta: Delta, side: -1 | 1): number {
	let old = 0;
	let now = 0;
	for (const step of delta) {
		if (step.retain !== undefined) {
			if (offset < old + step.retain) return now + (offset - old);
			old += step.retain;
			now += step.retain;
		} else if (step.delete !== undefined) {
			if (offset < old + step.delete) return now;
			old += step.delete;
		} else if (typeof step.insert === "string") {
			if (offset === old && side < 0) return now;
			now += step.insert.length;
		}
	}
	return now + (offset - old);
}

/** Where a range of the old text is after `deltas`: around what others wrote inside it, and without what they wrote at its ends. */
export function mapRange({ from, to }: { from: number; to: number }, deltas: readonly Delta[]): { from: number; to: number } {
	const start = deltas.reduce((at, delta) => mapOffset(at, delta, 1), from);
	return {
		from: start,
		to: Math.max(
			start,
			deltas.reduce((at, delta) => mapOffset(at, delta, -1), to),
		),
	};
}

/** What was selected in `start` and what `doc` has in its place, as text. Undefined when `doc` differs elsewhere too. */
function inPlaceOf({ doc: before, selection }: EditorState, doc: Node): { selected: string; now: string } | undefined {
	const from = Math.min(...selection.ranges.map((range) => range.$from.pos));
	const to = Math.max(...selection.ranges.map((range) => range.$to.pos));
	const flat = (node: Node, start = 0, end = node.content.size) => node.textBetween(start, end, "", "\ufffc");
	const [head, selected, tail, now] = [flat(before, 0, from), flat(before, from, to), flat(before, to), flat(doc)];
	if (now.length < head.length + tail.length || !now.startsWith(head) || !now.endsWith(tail)) return undefined;
	return { selected, now: now.slice(head.length, now.length - tail.length) };
}

/** Whether `doc` is the document of `start` without some of what was selected there, and with nothing new. */
function onlyRemoved(start: EditorState, doc: Node): boolean {
	const place = inPlaceOf(start, doc);
	return place !== undefined && outerChange(place.selected, place.now).insert === "";
}

/** Where the old text between two offsets is after `delta`, without what others wrote inside it. */
function remaining({ from, to }: { from: number; to: number }, delta: Delta): { from: number; to: number }[] {
	const parts: { from: number; to: number }[] = [];
	let old = 0;
	let now = 0;
	for (const step of [...delta, { retain: Number.POSITIVE_INFINITY }] as Delta) {
		if (step.retain !== undefined) {
			const [start, end] = [Math.max(from, old), Math.min(to, old + step.retain)];
			if (start < end) parts.push({ from: now + start - old, to: now + end - old });
			old += step.retain;
			now += step.retain;
		} else if (step.delete !== undefined) old += step.delete;
		else if (typeof step.insert === "string") now += step.insert.length;
	}
	return parts;
}

/**
 * Writes a change of `base` into the document, which `waited` has changed since. Only characters of `base` are deleted.
 * Returns where `caret`, an offset of the changed `base`, is now. Call it in a transaction.
 */
export function writeHeld(doc: Y.Doc, base: string, change: TextChange, waited: readonly Delta[], caret: number): number {
	if (waited.length === 0) {
		writeSource(doc, change.from, change.to, change.insert);
		return caret;
	}
	const now = (offset: number) => waited.reduce((at, delta) => mapOffset(at, delta, 1), offset);
	let place: number | undefined;
	/** How far the changes so far have moved the text behind them, in the changed `base` and in the document. */
	let [moved, shift] = [0, 0];
	for (const { from, to, insert } of diffText(base.slice(change.from, change.to), change.insert)) {
		const start = change.from + from;
		const at = now(start) + shift;
		const inside = caret - (start + moved);
		if (inside <= insert.length) place ??= inside < 0 ? now(caret - moved) + shift : at + inside;
		const parts = waited.reduce((all, delta) => all.flatMap((part) => remaining(part, delta)), [{ from: start, to: change.from + to }]);
		for (const part of parts.reverse()) writeSource(doc, part.from + shift, part.to + shift, "");
		writeSource(doc, at, at, insert);
		moved += insert.length - (to - from);
		shift += insert.length - parts.reduce((sum, part) => sum + part.to - part.from, 0);
	}
	return place ?? now(caret - moved) + shift;
}

export class RichBinding {
	/** What the view shows. Its source is the document's, except while `composing`: then it is what the composition began from. */
	rich: RichDocument;
	/** Runs when a composition was written, or left nothing to write. */
	onSettled: () => void = () => {};
	private view: EditorView | undefined;
	private writing = false;
	/** The edits of others since a composition began. Undefined when there is none. */
	private held: Delta[] | undefined;
	private ending: ReturnType<typeof setTimeout> | undefined;
	/** While the next composition begins, the one before it is written. */
	private beginning = false;
	/** The view when the composition began, with its marks. */
	private start: EditorState | undefined;
	/** What the input method shows or has committed. */
	private letters = "";
	/** Whether the browser changed more than the selected text that the composition replaces. */
	private strayed = false;
	/** Whether the last node of the view is the empty paragraph to write on in. */
	private spare = false;
	private readonly text: Y.Text;

	constructor(
		private readonly session: DocumentSession,
		private readonly onError: (error: unknown) => void,
	) {
		this.text = sourceOf(session.doc);
		this.rich = parsedOf(session.doc);
	}

	/** Whether the view shows letters that are not written yet. */
	get composing(): boolean {
		return this.held !== undefined;
	}

	/** Whether an input method works in the view. It must stay editable until then: the browser drops what is committed elsewhere. */
	get occupied(): boolean {
		return this.composing || this.beginning;
	}

	/** Whether positions of the view and offsets of the document belong together now. */
	get current(): boolean {
		return !this.held && this.rich.source === this.text.toString();
	}

	/** The source offset of a position in the view. What is behind the last block counts as its end. */
	toSource(pos: number, side: -1 | 1): number {
		return this.rich.toSource(Math.min(pos, this.rich.doc.content.size), side);
	}

	/** Puts the caret at the end of the document, in an empty paragraph where the last block cannot take text. */
	writeOn(): boolean {
		this.settle();
		const { view } = this;
		if (!view?.editable) return false;
		const { tr } = view.state;
		if (!this.spare && endsWithoutText(tr.doc)) {
			this.spare = true;
			tr.insert(tr.doc.content.size, schema.nodes.paragraph.create()).setMeta(FROM_SOURCE, true).setMeta("addToHistory", false);
		}
		view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView());
		return true;
	}

	/** Whether the caret is in the paragraph that the source does not have. */
	get inSpare(): boolean {
		const { view } = this;
		return this.spare && view !== undefined && view.state.selection.from >= view.state.doc.content.size - 2;
	}

	/** The view's document as the source should have it. */
	private withoutSpare(doc: Node): Node {
		return this.spare ? doc.copy(doc.content.cut(0, doc.content.size - 2)) : doc;
	}

	/** The spare paragraph goes when the caret has left it. */
	private leaveSpare(): void {
		if (!this.spare || this.held || this.inSpare) return;
		this.spare = false;
		this.align();
	}

	attach(view: EditorView): () => void {
		this.view = view;
		const observe = (event: Y.YTextEvent) => {
			if (this.writing) return;
			if (this.held) this.held.push(event.delta);
			else this.show(event.transaction.origin === undoOf(this.session));
		};
		const begin = (event: CompositionEvent) => {
			// A field inside of the page, such as the source of a formula or a note, is not the text.
			if (event.target instanceof Element && event.target.closest("textarea, input, [contenteditable=false]")) return;
			this.beginning = true;
			try {
				this.settle();
			} finally {
				this.beginning = false;
			}
			// The browser tells of a new selection a little later. A composition that begins before that replaces what is selected on the
			// page, not what the view still has: ProseMirror reads it now, as it does at the event.
			view.dom.ownerDocument.dispatchEvent(new Event("selectionchange"));
			this.held = [];
			this.start = view.state;
			this.letters = "";
			this.strayed = false;
			const { selection, tr } = view.state;
			if (selection instanceof NodeSelection && selection.node.isLeaf) {
				// The browser cannot compose in place of a formula, a divider, and the like: it writes into the block beside it, or
				// deletes the text in front of it. So the caret is put there first.
				const { from, to, node } = selection;
				if (node.isBlock) tr.replaceWith(from, to, schema.nodes.paragraph.create());
				else tr.delete(from, to);
				view.dispatch(tr.setSelection(TextSelection.create(tr.doc, node.isBlock ? from + 1 : from)));
			} else if (selection instanceof TextSelection && !selection.empty && selection.$from.sameParent(selection.$to)) {
				const { from, to, $from, $to } = selection;
				if (view.domAtPos(from, 1).node === view.domAtPos(to, -1).node) return;
				// Over several pieces of text, as beside the words of a change, Chrome keeps a last letter that is the same and
				// composes in two of them. When one is drawn anew, its next step replaces the paragraph from the start.
				view.dispatch(tr.delete(from, to).ensureMarks($from.marksAcross($to) ?? []));
			}
		};
		const update = (event: CompositionEvent) => {
			this.letters = event.data;
		};
		// ProseMirror reads the last composed text from the DOM shortly after the event, and Markdown rules run after that.
		const end = () => {
			if (!this.held) return;
			clearTimeout(this.ending);
			this.ending = setTimeout(settle, 60);
		};
		const settle = () => this.settle();
		const onKey = (event: KeyboardEvent) => {
			if (!this.held) return;
			// Safari sends the key that ended the composition after its end, with the code 229.
			if (!event.isComposing && event.keyCode !== 229) this.settle();
			else if (this.ending !== undefined && event.key === "Backspace") event.stopImmediatePropagation();
			else if ((event.metaKey || event.ctrlKey) && /^[zy]$/i.test(event.key)) event.preventDefault();
		};
		this.text.observe(observe);
		// Before ProseMirror's own listener, which deletes a selection over several blocks.
		view.dom.addEventListener("compositionstart", begin, true);
		view.dom.addEventListener("keydown", onKey, true);
		view.dom.addEventListener("compositionupdate", update, true);
		view.dom.addEventListener("compositionend", update, true);
		view.dom.addEventListener("compositionend", end);
		view.dom.addEventListener("blur", end);
		window.addEventListener("pagehide", settle);
		return () => {
			this.onSettled = () => {};
			this.settle();
			this.text.unobserve(observe);
			view.dom.removeEventListener("compositionstart", begin, true);
			view.dom.removeEventListener("keydown", onKey, true);
			view.dom.removeEventListener("compositionupdate", update, true);
			view.dom.removeEventListener("compositionend", update, true);
			view.dom.removeEventListener("compositionend", end);
			view.dom.removeEventListener("blur", end);
			window.removeEventListener("pagehide", settle);
			this.view = undefined;
		};
	}

	/** The view's `dispatchTransaction`. */
	dispatch(view: EditorView, tr: Transaction): void {
		const next: EditorState = view.state.apply(tr);
		const shown = tr.getMeta(FROM_SOURCE);
		// A composition that goes on after it was written, as when the window was left and entered again.
		if (view.composing && tr.docChanged && !shown) this.held ??= [];
		const { doc } = view.state;
		view.updateState(next);
		// Input rules change other text on purpose; what is read from the page while text is replaced must not.
		const { start } = this;
		if (start?.selection instanceof TextSelection && !start.selection.empty && tr.docChanged && tr.getMeta("composition"))
			this.strayed ||= !inPlaceOf(start, next.doc);
		if (next.doc !== doc && next.doc !== this.rich.doc && !shown && !this.held) this.write();
		this.leaveSpare();
	}

	/** Writes a composition as the view shows it, then shows everything that arrived meanwhile. */
	settle(): void {
		clearTimeout(this.ending);
		this.ending = undefined;
		const { held, start, view } = this;
		if (!held) return;
		this.held = undefined;
		this.start = undefined;
		if (view && start && this.letters === "" && (this.strayed || onlyRemoved(start, view.state.doc))) this.restore(view, start, held);
		else {
			// Not what the page holds, but what was asked for: the letters in place of the selection.
			if (view && start && this.strayed)
				view.updateState(start.apply(start.tr.insertText(this.letters, start.selection.from, start.selection.to)));
			this.write(held);
		}
		this.leaveSpare();
		this.onSettled();
	}

	/** Before undo: writes a composition that has ended. False while one runs. */
	finish(): boolean {
		if (this.held && this.ending === undefined) return false;
		this.settle();
		return true;
	}

	/** After a composition without a result: the view as it was at its start, then with the edits of others. Nothing is written. */
	private restore(view: EditorView, start: EditorState, held: readonly Delta[]): void {
		view.updateState(start);
		if (held.length === 0) return;
		const { selection } = start;
		const { from, to } = selection;
		const now = selection.empty
			? mapRange({ from: this.toSource(from, -1), to: this.toSource(from, -1) }, held)
			: mapRange({ from: this.toSource(from, 1), to: this.toSource(to, -1) }, held);
		/** Where a node at `pos` is now. */
		const place = (pos: number) => {
			const { depth } = start.doc.resolve(pos);
			const offset = held.reduce((at, delta) => mapOffset(at, delta, 1), this.toSource(pos, 1));
			return () => {
				const $pos = view.state.doc.resolve(this.rich.toPos(offset, -1));
				return $pos.depth > depth ? $pos.before(depth + 1) : $pos.pos;
			};
		};
		const nodes =
			selection instanceof NodeSelection
				? [place(from)]
				: selection instanceof CellSelection
					? [place(selection.$anchorCell.pos), place(selection.$headCell.pos)]
					: [];
		this.rich = parsedOf(this.session.doc);
		this.align(selection.anchor <= selection.head ? { anchor: now.from, head: now.to } : { anchor: now.to, head: now.from });
		if (nodes.length === 0) return;
		const { doc, tr } = view.state;
		const [anchor, head = anchor] = nodes.map((find) => find());
		const [first, last] = [doc.nodeAt(anchor), doc.nodeAt(head)];
		let next: Selection = Selection.near(doc.resolve(this.rich.toPos(now.from, -1)));
		if (selection instanceof NodeSelection) {
			if (first?.type === selection.node.type) next = NodeSelection.create(doc, anchor);
		} else if (
			/^table_(cell|header)$/.test(first?.type.name ?? "") &&
			/^table_(cell|header)$/.test(last?.type.name ?? "") &&
			doc.resolve(anchor).node(-1) === doc.resolve(head).node(-1)
		) {
			next = CellSelection.create(doc, anchor, head);
		}
		view.dispatch(tr.setSelection(next).setMeta(FROM_SOURCE, true));
	}

	/** Writes what the view shows and `rich` does not. `held` is what others did since, when it was held back. */
	private write(held?: readonly Delta[]): void {
		const { view, rich: base } = this;
		if (!view) return;
		const { doc } = this.session;
		const { head } = view.state.selection;
		const last = view.state.doc.lastChild;
		if (
			this.spare &&
			!(last?.type === schema.nodes.paragraph && last.content.size === 0 && view.state.doc.childCount === base.doc.childCount + 1)
		) {
			// Its first content brings the paragraph into the document, apart from what was typed before.
			this.spare = false;
			undoOf(this.session).stopCapturing();
		}
		let caret: number | undefined;
		try {
			const written = writeEdit(base, this.withoutSpare(view.state.doc));
			if (written) {
				const { change, next } = written;
				const at = next.toSource(Math.min(head, next.doc.content.size), -1);
				const now = this.transact(() => writeHeld(doc, base.source, change, held ?? [], at), held !== undefined);
				if (held?.length) caret = now;
				this.rich = next;
			} else if (held?.length)
				caret = held.reduce((at, delta) => mapOffset(at, delta, 1), base.toSource(Math.min(head, base.doc.content.size), -1));
		} catch (error) {
			// The source is the truth: show it again rather than text that is stored nowhere.
			this.rich = parsedOf(doc);
			this.onError(error);
		}
		if (held?.length) this.rich = parsedOf(doc);
		this.align(caret === undefined ? undefined : { anchor: caret, head: caret });
	}

	/** `apart` makes it a step of undo of its own. */
	private transact(run: () => number, apart: boolean): number {
		const undo = apart ? undoOf(this.session) : undefined;
		undo?.stopCapturing();
		this.writing = true;
		try {
			return this.session.doc.transact(run, this.session.localOrigin);
		} finally {
			this.writing = false;
			undo?.stopCapturing();
		}
	}

	/** Shows the present source, with the selection on the characters it was on, or behind what undo or redo brought back. */
	private show(byUndo: boolean): void {
		const { view } = this;
		if (!view) return;
		const before = this.rich;
		const next = parsedOf(this.session.doc);
		const { from, to, insert } = outerChange(before.source, next.source);
		const move = (pos: number) => {
			if (byUndo) return from + insert.replace(/\n+$/, "").length;
			const offset = before.toSource(Math.min(pos, before.doc.content.size), -1);
			if (offset <= from) return offset;
			return offset >= to ? offset + insert.length - (to - from) : from + Math.min(offset - from, insert.length);
		};
		const { anchor, head } = view.state.selection;
		this.rich = next;
		this.align({ anchor: move(anchor), head: move(head) });
	}

	/** What the view has to show. */
	private target(): Node {
		const { doc } = this.rich;
		return this.spare ? doc.copy(doc.content.addToEnd(schema.nodes.paragraph.create())) : doc;
	}

	/** Changes the view where it differs from `rich`. `selection` is in offsets of the source. */
	private align(selection?: { anchor: number; head: number }): void {
		const { view } = this;
		if (!view) return;
		const { doc } = view.state;
		const target = this.target();
		const start = doc.content.findDiffStart(target.content);
		if (start === null) {
			this.rich = this.rich.withNodes(this.withoutSpare(doc));
			return;
		}
		const ends = doc.content.findDiffEnd(target.content);
		if (!ends) return;
		const overlap = Math.max(0, start - Math.min(ends.a, ends.b));
		const tr = view.state.tr.replace(start, ends.a + overlap, target.slice(start, ends.b + overlap));
		// Fitting may refuse a slice that is only right as a whole.
		if (!tr.doc.eq(target)) {
			const whole = view.state.tr.replaceWith(0, doc.content.size, target.content);
			return this.apply(view, whole, selection);
		}
		this.apply(view, tr, selection);
	}

	private apply(view: EditorView, tr: Transaction, selection?: { anchor: number; head: number }): void {
		if (!tr.doc.eq(this.target())) throw new Error("The view could not be brought to the source");
		const { inSpare } = this;
		this.rich = this.rich.withNodes(this.withoutSpare(tr.doc));
		if (inSpare) tr.setSelection(Selection.atEnd(tr.doc));
		else if (selection && view.state.selection instanceof TextSelection) {
			const at = (offset: number) => tr.doc.resolve(this.rich.toPos(offset, -1));
			tr.setSelection(TextSelection.between(at(selection.anchor), at(selection.head)));
		}
		view.dispatch(tr.setMeta(FROM_SOURCE, true).setMeta("addToHistory", false));
	}
}
