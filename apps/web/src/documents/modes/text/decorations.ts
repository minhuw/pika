/** Colors in the rich view: code, and the places of comments and agent changes; and the caret beside words that are only drawn. */
import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { highlightCodeSync, isHighlighterLoaded, loadHighlighter } from "../../../lib/highlight";
import { keepLoading } from "../../../lib/late";

/** The place of a comment. */
export interface MarkRange {
	id: string;
	from: number;
	to: number;
	active: boolean;
	/** The owner has the next word. */
	waiting: boolean;
}

export interface Marks {
	threads: readonly MarkRange[];
	/** What `changeDecorations` made. */
	changes: readonly Decoration[];
}

export const marksKey = new PluginKey<DecorationSet>("pika-marks");

export function marksPlugin(onClick: (kind: "thread" | "change", id: string) => void): Plugin {
	return new Plugin<DecorationSet>({
		key: marksKey,
		state: {
			init: () => DecorationSet.empty,
			apply(tr, old) {
				const marks = tr.getMeta(marksKey) as Marks | undefined;
				if (!marks) return moved(old, tr);
				return DecorationSet.create(tr.doc, [
					...marks.changes,
					...markedChips(tr.doc, marks.threads),
					...marks.threads.map((range) => {
						const attrs = {
							class: `doc-mark doc-mark-thread${range.waiting ? " doc-mark-waiting" : ""}${range.active ? " doc-mark-active" : ""}`,
							"data-doc-thread": range.id,
						};
						const node = tr.doc.nodeAt(range.from);
						const whole = node && !node.isText && range.from + node.nodeSize === range.to;
						return whole ? Decoration.node(range.from, range.to, attrs) : Decoration.inline(range.from, range.to, attrs);
					}),
				]);
			},
		},
		props: {
			decorations: (state) => marksKey.getState(state),
			// Not called for a drag. What is selected is what was before the click: a revealed thread has its own text selected.
			handleClick(view, _pos, event) {
				const mark = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-doc-thread], [data-doc-change]") : null;
				if (!mark || !view.dom.contains(mark) || event.shiftKey) return false;
				if (mark.dataset.docThread) onClick("thread", mark.dataset.docThread);
				else if (mark.dataset.docChange) onClick("change", mark.dataset.docChange);
				return false;
			},
		},
	});
}

/** A letter erased before old words would take their drawing with it until the marks are made anew. */
function moved(old: DecorationSet, tr: Transaction): DecorationSet {
	if (!tr.docChanged) return old;
	const lost = new Set<unknown>();
	const next = old.map(tr.mapping, tr.doc, { onRemove: (spec) => spec.oldWords && lost.add(spec) });
	if (lost.size === 0) return next;
	return next.add(
		tr.doc,
		old.find(undefined, undefined, (spec) => lost.has(spec)).map((words) => words.spec.redraw(tr.mapping.map(words.from, -1))),
	);
}

/** Where the old words of an edit are drawn now: they move along with the text. */
export function drawnWords(state: EditorState, piece: string): { at: number; text: string }[] {
	const found = marksKey.getState(state)?.find(undefined, undefined, (spec) => spec.oldWords?.piece === piece) ?? [];
	return found.map(({ from, spec }) => ({ at: from, text: spec.oldWords.text }));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * The caret beside drawn old words. For the browser there is a place on both sides of them, for the document only one:
 * left to it, the caret needs two steps to pass them, and Backspace takes the drawing instead of a letter.
 */
export function besideOldWords(): Plugin {
	const isAt = (state: EditorState, pos: number): boolean =>
		(marksKey.getState(state)?.find(pos, pos, (spec) => spec.oldWords !== undefined).length ?? 0) > 0;
	/** Puts the caret of the page behind the old words, where the document has it and where the next letter goes. */
	const settle = (view: EditorView) => {
		const { selection } = view.state;
		if (
			view.composing ||
			!view.hasFocus() ||
			!(selection instanceof TextSelection) ||
			!selection.empty ||
			!isAt(view.state, selection.head)
		)
			return;
		const shown = view.dom.ownerDocument.getSelection();
		const { node, offset } = view.domAtPos(selection.head, 1);
		if (!shown?.isCollapsed || (shown.anchorNode === node && shown.anchorOffset === offset)) return;
		shown.collapse(node, offset);
	};
	return new Plugin({
		props: {
			handleKeyDown(view, event) {
				const dir = { ArrowLeft: -1, ArrowRight: 1, Backspace: -1, Delete: 1 }[event.key];
				if (!dir || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return false;
				const { selection, doc, tr } = view.state;
				const erase = event.key === "Backspace" || event.key === "Delete";
				if (!(selection instanceof TextSelection) || (!selection.empty && (erase || !event.shiftKey))) return false;
				const { $head } = selection;
				const node = dir < 0 ? $head.nodeBefore : $head.nodeAfter;
				if (!node?.isText || !node.text) return false;
				const letters = [...graphemes.segment(node.text)];
				const next = $head.pos + dir * (dir < 0 ? letters.at(-1)! : letters[0]!).segment.length;
				if (!isAt(view.state, $head.pos) && !isAt(view.state, next)) return false;
				if (erase) tr.delete(Math.min($head.pos, next), Math.max($head.pos, next));
				else tr.setSelection(TextSelection.create(doc, event.shiftKey ? selection.anchor : next, next));
				view.dispatch(tr.scrollIntoView());
				return true;
			},
		},
		view(view) {
			const onSelection = () => settle(view);
			const page = view.dom.ownerDocument;
			page.addEventListener("selectionchange", onSelection);
			return { destroy: () => page.removeEventListener("selectionchange", onSelection) };
		},
	});
}

/** Inline code that lies in a comment from end to end. */
function markedChips(doc: Node, ranges: readonly MarkRange[]): Decoration[] {
	const found: Decoration[] = [];
	for (const { from, to } of ranges) {
		doc.nodesBetween(from, to, (node, pos, parent, index) => {
			if (!node.isText || !isCode(node) || pos < from || pos + node.nodeSize > to) return;
			// Partly bold code is several nodes in one chip.
			if (isCode(parent?.maybeChild(index - 1)) || isCode(parent?.maybeChild(index + 1))) return;
			found.push(Decoration.inline(pos, pos + node.nodeSize, { class: "doc-mark-chip" }));
		});
	}
	return found;
}
const isCode = (node: Node | null | undefined): boolean => node?.marks.some((mark) => mark.type.name === "code") ?? false;

const highlighted = new WeakMap<Node, { from: number; to: number; className: string }[]>();

function tokens(node: Node): { from: number; to: number; className: string }[] {
	const known = highlighted.get(node);
	if (known) return known;
	const found: { from: number; to: number; className: string }[] = [];
	const html = highlightCodeSync(node.textContent, /^\S*/.exec(node.attrs.info)?.[0]);
	if (html) {
		const template = document.createElement("template");
		template.innerHTML = html;
		let at = 0;
		const visit = (parent: globalThis.Node, className: string) => {
			for (const child of parent.childNodes) {
				if (child instanceof Element) visit(child, child.getAttribute("class") ?? className);
				else {
					const { length } = child.textContent ?? "";
					if (className && length) found.push({ from: at, to: at + length, className });
					at += length;
				}
			}
		};
		visit(template.content, "");
		if (at !== node.textContent.length) found.length = 0;
	}
	if (isHighlighterLoaded()) highlighted.set(node, found);
	return found;
}

const codeKey = new PluginKey<DecorationSet>("pika-code");

function codeDecorations(doc: Node): DecorationSet {
	const all: Decoration[] = [];
	doc.descendants((node, pos) => {
		if (node.type.name === "code_block")
			for (const token of tokens(node)) all.push(Decoration.inline(pos + 1 + token.from, pos + 1 + token.to, { class: token.className }));
		return !node.isTextblock;
	});
	return DecorationSet.create(doc, all);
}

export function codePlugin(): Plugin {
	return new Plugin<DecorationSet>({
		key: codeKey,
		state: {
			init: (_config, state) => codeDecorations(state.doc),
			apply(tr, old, before, after) {
				if (tr.getMeta(codeKey)) return codeDecorations(after.doc);
				if (!tr.docChanged) return old;
				// Text outside of code leaves the code nodes identical; then moving the colors along is enough.
				const start = before.doc.content.findDiffStart(after.doc.content);
				if (
					start !== null &&
					!after.doc.resolve(Math.min(start, after.doc.content.size)).parent.type.spec.code &&
					after.doc.childCount === before.doc.childCount
				) {
					return old.map(tr.mapping, tr.doc);
				}
				return codeDecorations(after.doc);
			},
		},
		props: { decorations: (state) => codeKey.getState(state) },
		view(view: EditorView) {
			let open = true;
			const stop = isHighlighterLoaded()
				? undefined
				: keepLoading(
						() => loadHighlighter().then(() => open && view.dispatch(view.state.tr.setMeta(codeKey, true))),
						(error) => console.error("pika: code highlighting did not load", error),
					);
			return {
				destroy: () => {
					open = false;
					stop?.();
				},
			};
		},
	});
}
