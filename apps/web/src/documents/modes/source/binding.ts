/**
 * Keeps a Monaco model and a `Y.Text` equal. Both count UTF-16 code units, and the model's line end is "\n".
 *
 * While an input method composes, they may differ: its letters stay on the screen, and edits of others wait, because a
 * change of the editor's text can break the composition off. `Draft` records both, and `settle` brings them together:
 * the result becomes one edit and one step of undo. A composition that replaces a selection and ends without any text
 * was cancelled: the browser has deleted the selection by then, so it comes back and nothing is written.
 */
import type * as Y from "yjs";
import type { monaco } from "../../../nodes/monaco/setup";
import { Draft } from "./draft";

const LF = 0 as monaco.editor.EndOfLineSequence;

type CompositionEvents = Pick<
	monaco.editor.ICodeEditor,
	"onDidCompositionStart" | "onDidCompositionEnd" | "onDidBlurEditorText" | "getSelection" | "setSelection"
>;

export interface TextBinding {
	/** The text changed from outside the editor: a remote edit, an undo, or another view. */
	onOutsideChange(listener: (lastOffset: number) => void): void;
	/** Holds back what an input method composes in this editor. `settled` runs when the text and the document are equal again. */
	watchComposition(editor: CompositionEvents, undo: Pick<Y.UndoManager, "stopCapturing">, settled: () => void): void;
	/** "ending": the composition is over, but its last change may still arrive. */
	readonly composition: "none" | "running" | "ending";
	/** Ends a composition now and keeps what is on the screen. */
	settle(): void;
	dispose(): void;
}

export type SourceEdit = { from: number; to: number; text: string };

export function bindText(
	model: monaco.editor.ITextModel,
	text: Y.Text,
	origin: unknown,
	beforeApply?: (edits: readonly SourceEdit[]) => (() => void) | undefined,
): TextBinding {
	const { doc } = text;
	if (!doc) throw new Error("The text is not part of a document");
	let typing = false;
	let following = false;
	let draft: Draft | null = null;
	let ending: ReturnType<typeof setTimeout> | undefined;
	let stopCapturing = () => {};
	let onSettled = () => {};
	/** Set while a composition runs that began over a selection. */
	let replaced: { backward: boolean } | null = null;
	let select = (_from: number, _to: number, _backward: boolean) => {};
	const listeners = new Set<(lastOffset: number) => void>();
	const cleanups: (() => void)[] = [];
	model.setValue(text.toString());
	model.setEOL(LF);

	const check = () => {
		// A difference would send every later edit to a wrong place, so stop at once.
		if (model.getValueLength() !== text.length)
			throw new Error("The editor and the document differ. Reload the page; the document itself is safe.");
	};
	/** Changes the document; `follow` must not send it back to the editor. */
	const write = (run: () => void) => {
		typing = true;
		try {
			doc.transact(run, origin);
		} finally {
			typing = false;
		}
	};
	/** Changes the editor, not on its undo stack: undo belongs to the document. */
	const show = (edits: SourceEdit[]) => {
		const restore = beforeApply?.(edits);
		following = true;
		try {
			model.applyEdits(
				edits.map(({ from, to, text: next }) => {
					const [a, b] = [model.getPositionAt(from), model.getPositionAt(to)];
					// An insertion moves no caret that stands exactly there.
					return {
						range: { startLineNumber: a.lineNumber, startColumn: a.column, endLineNumber: b.lineNumber, endColumn: b.column },
						text: next,
						forceMoveMarkers: false,
					};
				}),
			);
			restore?.();
		} finally {
			following = false;
		}
	};
	const typed = model.onDidChangeContent((event) => {
		if (following) return;
		const changes = [...event.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
		if (draft) {
			for (const change of changes) draft.type(change.rangeOffset, change.rangeLength, change.text.length);
			return;
		}
		write(() => {
			for (const change of changes) {
				if (change.rangeLength > 0) text.delete(change.rangeOffset, change.rangeLength);
				if (change.text) text.insert(change.rangeOffset, change.text);
			}
		});
		check();
	});
	const follow = (event: Y.YTextEvent) => {
		if (typing) return;
		if (draft) {
			draft.receive(event.delta);
			return;
		}
		const edits: SourceEdit[] = [];
		let before = 0;
		let last = 0;
		let after = 0;
		for (const part of event.delta) {
			if (part.retain !== undefined) {
				before += part.retain;
				after += part.retain;
			} else if (part.delete !== undefined) {
				edits.push({ from: before, to: before + part.delete, text: "" });
				before += part.delete;
				last = after;
			} else if (typeof part.insert === "string") {
				edits.push({ from: before, to: before, text: part.insert });
				after += part.insert.length;
				last = after;
			}
		}
		show(edits);
		check();
		for (const listener of listeners) listener(last);
	};
	text.observe(follow);

	const settle = () => {
		clearTimeout(ending);
		ending = undefined;
		if (!draft) return;
		const { toDocument, toScreen, restored } = draft.settle(model.getValue(), text.toString(), replaced !== null && draft.empty);
		const backward = replaced?.backward ?? false;
		draft = null;
		replaced = null;
		if (toDocument.length > 0) {
			stopCapturing();
			write(() => {
				for (const { at, remove, insert } of toDocument) {
					if (remove > 0) text.delete(at, remove);
					if (insert) text.insert(at, insert);
				}
			});
			stopCapturing();
		}
		if (toScreen.length > 0) show(toScreen);
		check();
		if (restored) select(restored.from, restored.to, backward);
		onSettled();
	};

	return {
		onOutsideChange: (listener) => void listeners.add(listener),
		watchComposition(editor, undo, settled) {
			stopCapturing = () => undo.stopCapturing();
			onSettled = settled;
			select = (from, to, backward) => {
				const [anchor, head] = [model.getPositionAt(backward ? to : from), model.getPositionAt(backward ? from : to)];
				editor.setSelection({
					selectionStartLineNumber: anchor.lineNumber,
					selectionStartColumn: anchor.column,
					positionLineNumber: head.lineNumber,
					positionColumn: head.column,
				});
			};
			const subscriptions = [
				editor.onDidCompositionStart(() => {
					settle();
					draft = new Draft(text.length);
					const now = editor.getSelection();
					const order = now && (now.selectionStartLineNumber - now.positionLineNumber || now.selectionStartColumn - now.positionColumn);
					replaced = order ? { backward: order > 0 } : null;
				}),
				editor.onDidCompositionEnd(() => {
					// Browsers differ in whether the last change comes before or after this.
					if (draft && ending === undefined) ending = setTimeout(settle);
				}),
				editor.onDidBlurEditorText(settle),
			];
			cleanups.push(() => subscriptions.forEach((subscription) => subscription.dispose()));
			window.addEventListener("pagehide", settle);
			cleanups.push(() => window.removeEventListener("pagehide", settle));
		},
		get composition() {
			return !draft ? "none" : ending === undefined ? "running" : "ending";
		},
		settle,
		dispose() {
			for (const cleanup of cleanups) cleanup();
			// Nobody looks at the editor any more, but what was typed in it counts.
			onSettled = () => {};
			select = () => {};
			settle();
			typed.dispose();
			text.unobserve(follow);
		},
	};
}
