/** An input method in a plain field, with the events of Chromium. */
import { act, fireEvent } from "@testing-library/react";

type Field = HTMLInputElement | HTMLTextAreaElement;

/** When somebody else writes: not at all, before the first letter is there, or in the middle. */
export const MEANWHILE = [
	"nobody else writes",
	"somebody else writes before the first letter",
	"somebody else writes between the letters",
] as const;
export type Meanwhile = (typeof MEANWHILE)[number];

/** Selects all of the field, composes over it, and gives up. */
export async function cancelComposition(field: Field, when: Meanwhile, others: () => unknown): Promise<void> {
	const shows = (text: string) =>
		act(async () => {
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
			fireEvent.input(field, { isComposing: true });
		});
	await act(async () => {
		field.focus();
		field.setSelectionRange(0, field.value.length, "forward");
		fireEvent.compositionStart(field, { data: field.value });
	});
	if (when === MEANWHILE[1]) await others();
	await shows("zhong");
	if (when === MEANWHILE[2]) await others();
	fireEvent.keyDown(field, { key: "Escape", isComposing: true, keyCode: 229 });
	await shows("");
	await act(async () => void fireEvent.compositionEnd(field, { data: "" }));
}

export const selected = (field: Field): string => field.value.slice(field.selectionStart!, field.selectionEnd!);

/** Composes over a part of the text, until the letters on the screen are `letters`. No end of it is sent, as when the page ends meanwhile. */
export function composeOver(field: Field, words: string, letters: readonly string[]): void {
	const from = field.value.indexOf(words);
	if (from < 0) throw new Error(`no ${words}`);
	const [before, after] = [field.value.slice(0, from), field.value.slice(from + words.length)];
	act(() => {
		field.focus();
		field.setSelectionRange(from, from + words.length);
	});
	fireEvent.compositionStart(field, { data: words });
	for (const text of letters) {
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, before + text + after);
		fireEvent.input(field, { isComposing: true });
	}
}
