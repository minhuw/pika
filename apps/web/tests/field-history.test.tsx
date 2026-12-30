import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposition } from "../src/lib/composition";
import { historyOf } from "../src/lib/fieldHistory";

type Field = HTMLInputElement | HTMLTextAreaElement;
const TEXT = "Meet at 东门 today.";
const GAP = "Meet at  today.";

const documentKey = vi.fn();
let elsewhere: (value: string) => void;
afterEach(() => {
	cleanup();
	documentKey.mockClear();
});

function Plain({ tag: Tag, controlled, initial }: { tag: "input" | "textarea"; controlled: boolean; initial: string }) {
	const [value, setValue] = useState(initial);
	elsewhere = setValue;
	const props = controlled ? { value, onChange: (event: { target: Field }) => setValue(event.target.value) } : { defaultValue: initial };
	return (
		<div onKeyDown={documentKey}>
			<Tag {...useComposition()} {...props} />
		</div>
	);
}
const open = (tag: "input" | "textarea" = "input", controlled = true, initial = TEXT) => {
	const field = render(<Plain tag={tag} controlled={controlled} initial={initial} />).container.querySelector<Field>(tag)!;
	act(() => field.focus());
	return field;
};

/** What the browser does to the field: its text and caret change, then it tells of it. */
const shows = (field: Field, value: string, start: number, end: number, init: InputEventInit) => {
	Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
	field.setSelectionRange(start, end);
	act(() => void field.dispatchEvent(new InputEvent("input", { bubbles: true, ...init })));
};
/** False when the page prevents it, and then the browser changes nothing. */
const before = (field: Field, inputType: string, init: InputEventInit = {}) => {
	let goesOn = true;
	act(() => {
		goesOn = field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: true, inputType, ...init }));
	});
	return goesOn;
};
const put = (field: Field, text: string, inputType: string) => {
	if (!before(field, inputType)) return;
	const { value, selectionStart: from, selectionEnd: to } = field as { value: string; selectionStart: number; selectionEnd: number };
	const start = /^delete/.test(inputType) && from === to ? Math.max(0, from - 1) : from;
	shows(field, value.slice(0, start) + text + value.slice(to), start + text.length, start + text.length, { inputType });
};
const type = (field: Field, text: string) => {
	for (const letter of text) put(field, letter, "insertText");
};
const select = (field: Field, words: string) =>
	field.setSelectionRange(field.value.indexOf(words), field.value.indexOf(words) + words.length);
const compose = (field: Field, result: string) => {
	const { value, selectionStart: from, selectionEnd: to } = field as { value: string; selectionStart: number; selectionEnd: number };
	const letters = (text: string) =>
		shows(field, value.slice(0, from) + text + value.slice(to), from + text.length, from + text.length, {
			inputType: "insertCompositionText",
			isComposing: true,
		});
	fireEvent.compositionStart(field, { data: value.slice(from, to) });
	letters("d");
	letters("dong");
	letters(result);
	fireEvent.compositionEnd(field, { data: result });
};
/** The browser would go to `browser`; without it, its stack is empty and it says nothing. */
const step = (field: Field, inputType: "historyUndo" | "historyRedo", browser = "WRONG") => {
	if (before(field, inputType)) shows(field, browser, 0, 0, { inputType });
};
const undo = (field: Field, browser?: string) => step(field, "historyUndo", browser);
const redo = (field: Field, browser?: string) => step(field, "historyRedo", browser);
const state = (field: Field) => [field.value, field.value.slice(field.selectionStart!, field.selectionEnd!)];

/**
 * The order of the real input method of macOS (Pinyin, Electron 45.5), from a log in a plain field without any script:
 *
 *   keydown d 229 → compositionstart → compositionupdate → beforeinput, input insertCompositionText (composing)
 *   … the same for every letter, with isComposing true from the second keydown on …
 *   keydown Escape 229 (composing) → compositionupdate "" → beforeinput insertCompositionText "" (composing)
 *   → input deleteContentBackward, NOT composing → compositionend "" → keyup Escape 27
 *   keydown z 90 meta → beforeinput historyUndo → input historyUndo
 *
 * So the last letters go away with an event that looks like typing, before the end. And every letter is a step of the
 * browser: its Undo shows the letters again, one after the other. Backspace sends the same as Escape for the last letter.
 * Each line is: event, type or key, data, text after it, caret.
 */
const START = `
keydown d 229
compositionstart 东门
beforeinput insertCompositionText d composing
input insertCompositionText d composing|Meet at d today.|9,9
keydown o 229 composing
beforeinput insertCompositionText do composing
input insertCompositionText do composing|Meet at do today.|10,10`;
const ESCAPE = `
keydown Escape 229 composing
beforeinput insertCompositionText - composing
input deleteContentBackward -|Meet at  today.|8,8
compositionend -
keyup Escape 27`;
const BACKSPACE = `
keydown Backspace 229 composing
beforeinput insertCompositionText d composing
input insertCompositionText d composing|Meet at d today.|9,9
keydown Backspace 229 composing
beforeinput insertCompositionText - composing
input deleteContentBackward -|Meet at  today.|8,8
compositionend -
keyup Backspace 8`;
function replay(field: Field, log: string) {
	const { value } = field;
	const rest = value.slice(TEXT.length);
	for (const line of log.trim().split("\n")) {
		const [event = "", text = "", caret = ""] = line.split("|");
		const [name, kind = "", third = ""] = event.split(" ");
		const isComposing = event.endsWith("composing");
		if (name === "keydown" || name === "keyup")
			fireEvent[name === "keydown" ? "keyDown" : "keyUp"](field, { key: kind, keyCode: Number(third), isComposing });
		else if (name === "compositionstart") fireEvent.compositionStart(field, { data: kind });
		else if (name === "compositionend") fireEvent.compositionEnd(field, { data: "" });
		else if (name === "beforeinput") before(field, kind, { isComposing, data: third === "-" ? "" : third });
		else {
			const [start, end] = caret.split(",").map(Number);
			shows(field, text + rest, start!, end!, { inputType: kind, isComposing, data: third === "-" ? null : third });
		}
	}
}

describe.each([
	["input", true],
	["input", false],
	["textarea", true],
	["textarea", false],
] as const)("undo after a cancelled composition of the real input method: %s, controlled: %s", (tag, controlled) => {
	describe.each([
		["Escape", START + ESCAPE, ["do", "d"]],
		["Backspace", START + BACKSPACE, ["d", "do"]],
	])("%s", (_name, log, spelled) => {
		const browser = [GAP, ...spelled.map((letters) => TEXT.replace("东门", letters))];

		it("does nothing when nothing was edited before", () => {
			const field = open(tag, controlled);
			select(field, "东门");
			replay(field, log);
			expect(state(field)).toEqual([TEXT, "东门"]);
			for (const wrong of browser) {
				undo(field, wrong);
				expect(state(field)).toEqual([TEXT, "东门"]);
			}
			for (const wrong of browser.toReversed()) {
				redo(field, wrong);
				expect(state(field)).toEqual([TEXT, "东门"]);
			}
		});

		it("undoes the edit from before", () => {
			const field = open(tag, controlled);
			field.setSelectionRange(TEXT.length, TEXT.length);
			type(field, " x");
			select(field, "东门");
			replay(field, log);
			undo(field, `${GAP} x`);
			expect(field.value).toBe(TEXT);
			undo(field, browser[1]);
			expect(field.value).toBe(TEXT);
			redo(field, GAP);
			redo(field, GAP);
			expect(field.value).toBe(`${TEXT} x`);
		});

		it("is the same after two of them", () => {
			const field = open(tag, controlled);
			select(field, "东门");
			replay(field, log);
			replay(field, log);
			undo(field, browser[0]);
			undo(field, browser[1]);
			redo(field, browser[0]);
			expect(state(field)).toEqual([TEXT, "东门"]);
		});
	});
});

describe("the history of a field", () => {
	it("joins letters, and keeps deletions, pastes, results and moved carets apart, each with its selection", () => {
		const field = open("input", true, "");
		type(field, "one two");
		put(field, "", "deleteContentBackward");
		put(field, "", "deleteContentBackward");
		type(field, "en");
		put(field, " PASTED", "insertFromPaste");
		field.setSelectionRange(0, 3);
		compose(field, "一");
		put(field, "", "deleteByCut");
		const texts = [];
		for (let i = 0; i < 8; i += 1) {
			texts.push(state(field).join("|"));
			undo(field);
		}
		expect(texts).toEqual([" ten PASTED|", "一 ten PASTED|", "one ten PASTED|one", "one ten|", "one two|wo", "|", "|", "|"]);
		for (let i = 0; i < 8; i += 1) redo(field);
		expect(field.value).toBe(" ten PASTED");
	});

	it("starts a new step where the caret was moved, also when it came back", () => {
		const field = open("input", true, "");
		type(field, "ab");
		fireEvent.keyDown(field, { key: "ArrowRight", keyCode: 39 });
		type(field, "c");
		fireEvent.keyDown(field, { key: "ArrowLeft", keyCode: 37 });
		field.setSelectionRange(2, 2);
		fireEvent.keyDown(field, { key: "ArrowRight", keyCode: 39 });
		field.setSelectionRange(3, 3);
		type(field, "d");
		undo(field);
		expect(field.value).toBe("abc");
		undo(field);
		expect(field.value).toBe("");
	});

	it("takes words that are dragged inside of the field as one step, and those dragged out of it as gone", () => {
		const field = open();
		select(field, "Meet ");
		put(field, "", "deleteByDrag");
		field.setSelectionRange(3, 3);
		put(field, "Meet ", "insertFromDrop");
		expect(field.value).toBe("at Meet 东门 today.");
		undo(field);
		expect(state(field)).toEqual([TEXT, "Meet "]);
		redo(field);
		expect(field.value).toBe("at Meet 东门 today.");
		undo(field);
		select(field, "Meet ");
		put(field, "", "deleteByDrag");
		type(field, "x");
		undo(field);
		expect(field.value).toBe("at 东门 today.");
		undo(field);
		expect(field.value).toBe(TEXT);
	});

	it("selects a deletion that is undone", () => {
		const field = open("input", true, "abcd");
		field.setSelectionRange(3, 3);
		put(field, "", "deleteContentBackward");
		put(field, "", "deleteContentBackward");
		undo(field);
		expect(state(field)).toEqual(["abcd", "bc"]);
	});

	it("forgets what was undone when something else is written", () => {
		const field = open("input", true, "");
		type(field, "ab");
		undo(field);
		type(field, "c");
		redo(field);
		expect(field.value).toBe("c");
	});

	it("keeps what can be redone through a cancelled composition", () => {
		const field = open();
		field.setSelectionRange(TEXT.length, TEXT.length);
		type(field, "!");
		undo(field);
		select(field, "东门");
		compose(field, "");
		expect(field.value).toBe(TEXT);
		redo(field);
		expect(field.value).toBe(`${TEXT}!`);
	});

	it("does not undo what somebody else wrote, nor go back behind it", () => {
		const field = open();
		field.setSelectionRange(TEXT.length, TEXT.length);
		type(field, "!");
		act(() => elsewhere("Theirs"));
		undo(field);
		redo(field);
		expect(field.value).toBe("Theirs");
		type(field, "?");
		undo(field);
		expect(field.value).toBe("Theirs");
	});

	it("takes the result of a composition that reaches the field only after the end", () => {
		const field = open();
		field.setSelectionRange(TEXT.length, TEXT.length);
		type(field, "!");
		select(field, "东门");
		fireEvent.compositionStart(field, { data: "东门" });
		shows(field, `${TEXT.replace("东门", "bei")}!`, 11, 11, { inputType: "insertCompositionText", isComposing: true });
		fireEvent.compositionEnd(field, { data: "北门" });
		shows(field, `${TEXT.replace("东门", "北门")}!`, 10, 10, { inputType: "insertFromComposition" });
		undo(field);
		expect(state(field)).toEqual([`${TEXT}!`, "东门"]);
		undo(field);
		expect(field.value).toBe(TEXT);
	});

	it("puts the right text in place where the browser cannot be stopped", () => {
		const field = open();
		select(field, "东门");
		compose(field, "");
		act(() => void field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: false, inputType: "historyUndo" })));
		shows(field, GAP, 8, 8, { inputType: "historyUndo" });
		expect(state(field)).toEqual([TEXT, "东门"]);
	});

	it("takes the keys too, and keeps them from the document, also with nothing left to undo", () => {
		const field = open("input", true, "");
		const press = (init: KeyboardEventInit) => fireEvent.keyDown(field, { ctrlKey: true, ...init });
		type(field, "ab");
		expect(press({ key: "z" })).toBe(false);
		expect(field.value).toBe("");
		expect(press({ key: "z" })).toBe(false);
		press({ key: "Z", shiftKey: true });
		expect(field.value).toBe("ab");
		press({ key: "z" });
		press({ key: "y" });
		expect(field.value).toBe("ab");
		expect(press({ key: "y" })).toBe(false);
		expect(documentKey).not.toHaveBeenCalled();
		press({ key: "k" });
		expect(documentKey).toHaveBeenCalledOnce();
	});

	it("does nothing on undo while an input method composes", () => {
		const field = open();
		select(field, "东门");
		fireEvent.compositionStart(field, { data: "东门" });
		shows(field, TEXT.replace("东门", "dong"), 12, 12, { inputType: "insertCompositionText", isComposing: true });
		undo(field, TEXT);
		expect(field.value).toBe(TEXT.replace("东门", "dong"));
	});

	it.each(Array.from({ length: 40 }, (_, seed) => seed))("reaches only texts that were there at rest, by any steps (%i)", (seed) => {
		let random = seed * 7919 + 1;
		const next = (n: number) => {
			random = (random * 48271) % 2147483647;
			return random % n;
		};
		const field = open(seed % 2 ? "input" : "textarea", seed % 4 < 2);
		let seen = new Set([field.value]);
		for (let i = 0; i < 60; i += 1) {
			const length = field.value.length;
			const what = next(12);
			if (what < 3) type(field, "abc"[next(3)]!);
			else if (what === 3) put(field, "", "deleteContentBackward");
			else if (what === 4) put(field, "PASTE", "insertFromPaste");
			else if (what === 5) field.setSelectionRange(next(length + 1), length);
			else if (what === 6) compose(field, "");
			else if (what === 7) compose(field, "北门");
			else if (what === 8 && seed % 4 < 2) {
				act(() => elsewhere(`Theirs ${i}`));
				seen = new Set();
			} else {
				step(field, next(3) ? "historyUndo" : "historyRedo");
				expect(seen).toContain(field.value);
			}
			seen.add(field.value);
		}
		const last = field.value;
		for (let i = 0; i < 80; i += 1) {
			undo(field);
			expect(seen).toContain(field.value);
		}
		for (let i = 0; i < 80; i += 1) redo(field);
		expect(seen).toContain(last);
		expect(seen).toContain(field.value);
	});
});

describe("a field that begins anew", () => {
	const SHOWN = "Meet at 东门";
	/** What the owner of the field hears. */
	const heard = vi.fn();
	const grid = () => {
		const field = open("textarea", false, "");
		heard.mockClear();
		field.addEventListener("input", heard);
		return field;
	};
	/** Another cell: its text is put into the field, which is no edit. */
	const begin = (field: Field, text: string, shown?: string) => {
		field.value = text;
		field.setSelectionRange(text.length, text.length);
		historyOf(field).restart(shown);
	};
	const goes = {
		"by keys": (field: Field, by: "z" | "y") => void fireEvent.keyDown(field, { key: by, ctrlKey: true }),
		"by the signal of a menu": (field: Field, by: "z" | "y") => step(field, by === "z" ? "historyUndo" : "historyRedo", "OLD CELL"),
		"by a signal that cannot be prevented": (field: Field, by: "z" | "y") => {
			const inputType = by === "z" ? "historyUndo" : "historyRedo";
			act(() => void field.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, cancelable: false, inputType })));
			shows(field, "OLD CELL", 0, 0, { inputType });
		},
	};

	it.each(Object.entries(goes))("never reaches the text of the cell before, %s", (_name, go) => {
		const field = grid();
		begin(field, "first");
		type(field, "!");
		put(field, "PASTE", "insertFromPaste");
		go(field, "z");
		begin(field, "second");
		for (const by of ["z", "z", "y", "y"] as const) {
			go(field, by);
			expect(field.value).toBe("second");
		}
		type(field, "?");
		for (const by of ["z", "z", "z"] as const) go(field, by);
		expect(field.value).toBe("second");
		go(field, "y");
		expect(field.value).toBe("second?");
		// Typed over a third one, and back in the first.
		begin(field, "");
		type(field, "x");
		historyOf(field).restart(SHOWN);
		for (const by of ["z", "z"] as const) go(field, by);
		expect(state(field)).toEqual([SHOWN, SHOWN]);
		begin(field, "first!");
		go(field, "z");
		expect(field.value).toBe("first!");
	});

	it("also when the next cell has the same text", () => {
		const field = grid();
		begin(field, "a");
		type(field, "b");
		begin(field, "ab");
		undo(field);
		expect(field.value).toBe("ab");
	});

	it("goes back to what the cell showed, all of it selected, and joins the letters after the first", () => {
		const field = grid();
		begin(field, "");
		type(field, "x");
		heard.mockClear();
		historyOf(field).restart(SHOWN);
		expect(heard).not.toHaveBeenCalled();
		expect([field.value, field.selectionStart]).toEqual(["x", 1]);
		type(field, "yz");
		undo(field);
		expect(state(field)).toEqual([SHOWN, SHOWN]);
		undo(field);
		expect(field.value).toBe(SHOWN);
		redo(field);
		expect(field.value).toBe("xyz");
	});

	it("does not join letters to a paste over the cell, nor to a letter that is what it showed", () => {
		const field = grid();
		begin(field, "");
		put(field, "PASTE", "insertFromPaste");
		historyOf(field).restart(SHOWN);
		type(field, "x");
		undo(field);
		expect(field.value).toBe("PASTE");
		undo(field);
		expect(field.value).toBe(SHOWN);
		begin(field, "");
		type(field, "a");
		historyOf(field).restart("a");
		type(field, "b");
		undo(field);
		undo(field);
		expect(field.value).toBe("a");
	});

	const letters = (field: Field, text: string) =>
		shows(field, text, text.length, text.length, { inputType: "insertCompositionText", isComposing: true });
	/** A composition that opens the cell, with `restart` at one of its moments. */
	const composeOver = (field: Field, when: string, result: string) => {
		const at = (now: string) => now === when && historyOf(field).restart(SHOWN);
		begin(field, "");
		fireEvent.compositionStart(field, { data: "" });
		at("before the first letter");
		letters(field, "dong");
		at("between the letters");
		letters(field, result);
		fireEvent.compositionEnd(field, { data: result });
		at("after the end");
	};
	const MOMENTS = ["before the first letter", "between the letters", "after the end"];

	it.each(MOMENTS)("takes the result of a composition as one step after what the cell showed: %s", (when) => {
		const field = grid();
		composeOver(field, when, "北门");
		type(field, "x");
		undo(field);
		expect(field.value).toBe("北门");
		undo(field);
		expect(state(field)).toEqual([SHOWN, SHOWN]);
		undo(field);
		expect(field.value).toBe(SHOWN);
		redo(field);
		redo(field);
		expect(field.value).toBe("北门x");
	});

	it.each(MOMENTS.slice(0, 2))("has no step with an empty text after a cancelled composition: %s", (when) => {
		const field = grid();
		composeOver(field, when, "");
		expect(field.value).toBe("");
		heard.mockClear();
		for (const go of [undo, redo]) go(field);
		goes["by a signal that cannot be prevented"](field, "z");
		expect(field.value).toBe("");
		// Another one with a result, and then letters.
		compose(field, "北门");
		type(field, "x");
		undo(field);
		undo(field);
		expect(state(field)).toEqual([SHOWN, SHOWN]);
		undo(field);
		expect(field.value).toBe(SHOWN);
	});

	it("takes what arrives only after the end as part of the result", () => {
		const field = grid();
		begin(field, "");
		fireEvent.compositionStart(field, { data: "" });
		historyOf(field).restart(SHOWN);
		letters(field, "bei");
		fireEvent.compositionEnd(field, { data: "北门" });
		shows(field, "北门", 2, 2, { inputType: "insertFromComposition" });
		undo(field);
		expect(field.value).toBe(SHOWN);
		redo(field);
		expect(field.value).toBe("北门");
	});

	it("keeps the text from before a composition when it is called in the middle without another one", () => {
		const field = grid();
		begin(field, SHOWN);
		type(field, "!");
		select(field, "东门");
		fireEvent.compositionStart(field, { data: "东门" });
		letters(field, "Meet at dong!");
		historyOf(field).restart();
		shows(field, "Meet at !", 8, 8, { inputType: "deleteContentBackward" });
		fireEvent.compositionEnd(field, { data: "" });
		expect(state(field)).toEqual([`${SHOWN}!`, "东门"]);
		undo(field);
		expect(field.value).toBe(`${SHOWN}!`);
	});
});
