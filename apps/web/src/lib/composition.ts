/** Input methods (Pinyin, Kana, and others) in plain fields, and undo there. */
import type { CompositionEvent, FocusEvent, InputEvent, KeyboardEvent } from "react";
import { IS_MAC } from "../nodes/keys";
import { type Field, historyOf } from "./fieldHistory";

/** Whether the key belongs to an input method. Safari reports the key that ends a composition only by its code, 229. */
export const isComposing = (event: KeyboardEvent): boolean => event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;

function undoOf({ key, metaKey, ctrlKey, altKey, shiftKey }: KeyboardEvent): -1 | 1 | undefined {
	if (altKey || (IS_MAC ? !metaKey || ctrlKey : !ctrlKey || metaKey)) return undefined;
	if (key.toLowerCase() === "z") return shiftKey ? 1 : -1;
	return !IS_MAC && !shiftKey && key.toLowerCase() === "y" ? 1 : undefined;
}

/**
 * A composition that ends without a result, by Escape or by Backspace, changes nothing: the text it began over is there
 * again, and selected. The browser alone leaves it deleted. Spread the result on an input or textarea element, controlled
 * or not; a field with handlers of its own for these events calls both.
 *
 * Undo and redo of the field are its own (see `FieldHistory`), and never go on to those of the document around it.
 *
 * Letters that are on the screen when the field is left stay, as the browser keeps them.
 *
 * `onEnd` runs when a composition is over, with or without a result, after the text is back: a field that keeps a draft
 * drops it there when nothing has changed.
 */
export function useComposition(onEnd?: () => void) {
	return {
		onFocusCapture({ currentTarget }: FocusEvent<Field>) {
			historyOf(currentTarget);
		},
		onCompositionStart({ currentTarget }: CompositionEvent<Field>) {
			historyOf(currentTarget).compositionStart();
		},
		onCompositionEnd({ currentTarget, data }: CompositionEvent<Field>) {
			if (historyOf(currentTarget).compositionEnd(data ?? "")) onEnd?.();
		},
		onInput({ currentTarget }: InputEvent<Field>) {
			if (historyOf(currentTarget).lateInput()) onEnd?.();
		},
		onKeyDownCapture(event: KeyboardEvent<Field>) {
			const history = historyOf(event.currentTarget);
			const by = history.isComposing ? undefined : undoOf(event);
			if (by) {
				event.preventDefault();
				event.stopPropagation();
				history.go(by);
			} else if (isComposing(event)) {
				// A browser empties a field of type "search" on Escape, also when the key only cancels a composition.
				if (event.key === "Escape" && event.currentTarget.type === "search") event.preventDefault();
				// Enter does not send, and Escape does not close: neither the field nor what is around it gets the key.
				event.stopPropagation();
			} else {
				// What this key removes is no longer the composition's.
				history.settle();
				history.noticeCaret();
			}
		},
		onBlurCapture({ currentTarget }: FocusEvent<Field>) {
			const history = historyOf(currentTarget);
			history.settle();
			history.close();
		},
	};
}

