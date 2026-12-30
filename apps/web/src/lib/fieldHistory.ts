/**
 * Undo and redo of one plain field. The browser's own steps cannot be used where an input method writes: every letter of
 * a composition is a step of its own, and so is the text that a cancelled one leaves empty. A value that is set, as React
 * does, leaves the steps at wrong places. So the field keeps the texts that were there at rest, and nothing else can come
 * back: typing is joined as Chromium joins it, a composition is one step, or none when it was cancelled.
 *
 * The browser still counts its steps, but they only serve as a signal: an Undo from a menu reaches the page as `beforeinput`
 * with `historyUndo`, and only while the browser has a step.
 */
import { flushSync } from "react-dom";

export type Field = HTMLInputElement | HTMLTextAreaElement;

export interface Selected {
	start: number;
	end: number;
	direction: "forward" | "backward" | "none";
}
interface Step {
	value: string;
	/** The selection when the text was reached, for redo, and when it was left, for undo. */
	reached: Selected;
	left: Selected;
	/** Where the text was that the step deleted. Undo selects it, as Chromium does. */
	gone?: { start: number; end: number };
}

const MOST = 200;
const selectionOf = (field: Field): Selected => ({
	start: field.selectionStart ?? 0,
	end: field.selectionEnd ?? 0,
	direction: field.selectionDirection ?? "none",
});
const TYPED = /^insert(Text|LineBreak|Paragraph)$/;
const DELETED = /^delete(Content|Word|SoftLine|HardLine)/;

export class FieldHistory {
	private steps: Step[];
	private at = 0;
	/** What the last step does, while more typing can still join it. */
	private open: "typed" | "back" | "forward" | "dragged" | undefined;
	/** From the start of a composition until its end; "ending" when it is over, but its letters are still to be removed. */
	private composing: "running" | "ending" | undefined;
	/** What the field held when the composition began, and what was selected. */
	private base: { value: string; left: Selected } | undefined;
	/** The field holds this, but it stands for the first step: an empty field over a cell that shows its text (`restart`). */
	private blank: string | undefined;
	/** The last step is the result of a composition whose last change may still arrive. */
	private late = false;
	/** This class writes: the owner of the field shall hear of it ("write"), or nobody ("signal"). */
	private busy: "write" | "signal" | undefined;

	constructor(private readonly field: Field) {
		this.steps = [this.now()];
		field.addEventListener("beforeinput", (event) => this.beforeInput(event as InputEvent));
		field.addEventListener("input", (event) => this.input(event as InputEvent));
	}

	get isComposing(): boolean {
		return this.composing === "running";
	}

	private now(): Step {
		const selection = selectionOf(this.field);
		return { value: this.field.value, reached: selection, left: selection };
	}
	/** Another value came from the owner of the field, such as that of another person. Undo is for what was written here. */
	private look(): Step {
		const { value } = this.field;
		if (value !== this.steps[this.at]!.value && value !== this.blank) this.begin([this.now()]);
		return this.steps[this.at]!;
	}
	private begin(steps: Step[]): void {
		this.steps = steps;
		this.at = steps.length - 1;
		this.open = undefined;
		this.blank = undefined;
	}
	/** Undo comes back to the selection that is there before a change. */
	private leave(): void {
		const step = this.look();
		if (step.value === this.field.value) step.left = selectionOf(this.field);
	}

	/**
	 * Forgets all steps, for an element that serves another text from now on, as the one field of a grid serves every cell.
	 * `shown` is what the owner saw there before the present text was written over it: when it is another text, it is the one
	 * step before the present one. Undo gives it back with all of it selected, as when the first letter replaced it.
	 *
	 * It writes nothing into the field, and sends no event. When to call it:
	 * - After a text was put into the field that is no edit: without `shown`.
	 * - After the `input` of the first letter or paste over `shown`. More letters join that letter, as in any typing.
	 * - After `compositionStart` and until its end, or after `compositionEnd`. What the composition ends with is one step after
	 *   `shown`, and letters after it are another. A cancelled one leaves the field as it was before, and that text is no step:
	 *   undo does nothing then, and what is written next is the step after `shown`. Without `shown`, the text from before the
	 *   composition is the first step.
	 * Not with `shown` before anything is written: the present text, also an empty one, would be a step.
	 *
	 * The browser keeps its steps of the old text. They do no harm: its Undo and Redo only tell this class to go.
	 */
	restart(shown?: string): void {
		const { value } = this.field;
		const all = (text: string): Step => {
			const selection = { start: 0, end: text.length, direction: "none" } as const;
			return { value: text, reached: selection, left: selection };
		};
		if (this.composing && this.base) {
			const { base } = this;
			const over = shown !== undefined && shown !== base.value;
			this.begin([over ? all(shown) : { value: base.value, reached: base.left, left: base.left }]);
			if (over) this.blank = base.value;
			return;
		}
		const over = shown !== undefined && shown !== value;
		const typed = over && this.open === "typed" && this.steps[this.at]!.value === value;
		this.begin(over ? [all(shown), this.now()] : [this.now()]);
		if (typed) this.open = "typed";
		// The rest of a result can still arrive; it must not change the first step.
		if (!over) this.late = false;
	}

	private beforeInput(event: InputEvent): void {
		if (this.busy) return;
		if (/^history/.test(event.inputType)) {
			// Where it cannot be cancelled, `input` puts the right text in the place of the browser's.
			if (!event.cancelable) return;
			event.preventDefault();
			if (!this.isComposing) this.go(event.inputType === "historyUndo" ? -1 : 1);
		} else if (!this.composing) this.leave();
	}
	private input(event: InputEvent): void {
		if (this.busy === "signal") event.stopImmediatePropagation();
		if (this.busy || this.composing) return;
		const { inputType = "" } = event;
		if (/^history/.test(inputType)) {
			event.stopImmediatePropagation();
			this.go(inputType === "historyUndo" ? -1 : 1, true);
		} else if (this.late && /Composition/.test(inputType)) this.amend();
		else if (this.open === "dragged" && inputType === "insertFromDrop") {
			// Words that are moved inside of the field are taken out and put in with two events, but it is one step.
			this.amend();
			this.close();
		} else this.record(inputType);
		this.late = false;
	}

	private record(inputType: string): void {
		const { value, reached } = this.now();
		const last = this.steps[this.at]!;
		this.blank = undefined;
		if (value === last.value) return;
		const kind = TYPED.test(inputType) ? "typed" : DELETED.test(inputType) ? (/Forward$/.test(inputType) ? "forward" : "back") : undefined;
		const { left } = last;
		const stayed = left.start === left.end && left.start === last.reached.start && last.reached.start === last.reached.end;
		// As in Chromium: letters join what was typed or deleted right before them, a deletion only one in the same direction.
		if (kind && this.open && this.open !== "dragged" && stayed && (kind === "typed" || this.open === kind)) {
			const count = last.value.length - value.length;
			if (kind === "back" && last.gone) last.gone.start -= count;
			if (kind === "forward" && last.gone) last.gone.end += count;
			last.value = value;
			last.reached = last.left = reached;
		} else {
			this.steps.length = this.at + 1;
			const { start } = reached;
			this.steps.push({
				value,
				reached,
				left: reached,
				...((kind === "back" || kind === "forward") && { gone: { start, end: start + last.value.length - value.length } }),
			});
			if (this.steps.length > MOST) this.steps.shift();
			this.at = this.steps.length - 1;
		}
		this.open = inputType === "deleteByDrag" ? "dragged" : kind;
	}
	/** The last step goes on: the result of a composition reached the field only after its end, or dragged words arrive. */
	private amend(): void {
		const last = this.steps[this.at]!;
		const { value, reached } = this.now();
		last.value = value;
		last.reached = last.left = reached;
		// A step that ends where it began is none.
		if (this.at === 0 || this.steps[this.at]!.value !== this.steps[this.at - 1]!.value) return;
		this.steps.length = this.at;
		this.at -= 1;
	}

	/** The next typing is a step of its own. */
	close(): void {
		this.open = undefined;
	}
	/** Before every key: the caret was moved since the last typing, and may go back there before the next. */
	noticeCaret(): void {
		const { start, end } = this.steps[this.at]!.reached;
		if (this.field.selectionStart !== start || this.field.selectionEnd !== end) this.close();
	}

	compositionStart(): void {
		this.settle();
		this.leave();
		this.base = { value: this.field.value, left: selectionOf(this.field) };
		this.late = false;
		this.composing = "running";
	}
	/**
	 * False while the letters of a composition without a result are still in the field: WebKit can remove them only after
	 * `compositionend`, with an `input` of its own.
	 */
	compositionEnd(data: string): boolean {
		if (!this.composing) return true;
		if (!this.giveBack() && data === "") {
			this.composing = "ending";
			return false;
		}
		const began = this.steps[this.at];
		this.settle();
		this.late = this.steps[this.at] !== began;
		return true;
	}
	/** After an `input`. True when it was the one that a composition still waited for. */
	lateInput(): boolean {
		if (this.composing !== "ending") return false;
		this.settle();
		return true;
	}
	/** Ends a composition with what the field shows: nothing came of it, or its text is one step. */
	settle(): void {
		if (!this.composing) return;
		this.composing = undefined;
		const cancelled = this.giveBack();
		this.open = undefined;
		if (!cancelled) this.record("");
		// The browser forgot what could be redone when the composition began.
		this.signalRedo();
	}
	/**
	 * The first letters replaced what was selected. When none is left, only the selected text is missing: it comes back, and is
	 * selected as before. True when the text is that from before the composition.
	 */
	private giveBack(): boolean {
		const { value, left } = this.base!;
		if (this.field.value === value) return true;
		if (this.field.value !== value.slice(0, left.start) + value.slice(left.end)) return false;
		this.write(value, left);
		return true;
	}

	/** `always`: the browser has changed the text already, so it is written even when there is nowhere to go. */
	go(by: -1 | 1, always = false): void {
		this.settle();
		if (!always) this.look();
		const gone = by < 0 ? this.steps[this.at]!.gone : undefined;
		const step = this.steps[this.at + by];
		if (step) this.at += by;
		else if (!always) return;
		this.open = undefined;
		const { value, left, reached } = this.steps[this.at]!;
		if (!step && this.blank !== undefined)
			return this.write(this.blank, { start: this.blank.length, end: this.blank.length, direction: "none" });
		this.write(value, step && gone ? { ...gone, direction: "none" } : by < 0 ? left : reached);
		this.signalRedo();
	}

	/** Writes as a user would, past the value that React remembers, so that the owner of a controlled field hears of it. */
	private write(value: string, { start, end, direction }: Selected): void {
		const { field } = this;
		this.busy = "write";
		try {
			// Now, and not after the event: a field that is being left is saved by the next handler, with the state it was drawn with.
			flushSync(() => {
				Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
				field.dispatchEvent(new Event("input", { bubbles: true }));
			});
			field.setSelectionRange(start, end, direction);
		} finally {
			this.busy = undefined;
		}
	}
	/**
	 * An undo that the page did itself leaves the browser with nothing to redo, and then "Redo" of a menu tells nobody. So
	 * the browser gets a step to redo: a change that is taken back at once, unseen.
	 */
	private signalRedo(): void {
		const { field } = this;
		if (
			this.at === this.steps.length - 1 ||
			document.activeElement !== field ||
			!document.execCommand ||
			document.queryCommandEnabled("redo")
		)
			return;
		const { value } = field;
		const { start, end, direction } = selectionOf(field);
		this.busy = "signal";
		try {
			field.setSelectionRange(0, 0);
			// A full field takes no letter, but it can lose its text.
			if (!document.execCommand("insertText", false, "x") || field.value === value) {
				field.setSelectionRange(0, value.length);
				document.execCommand("delete");
			}
			if (field.value !== value) document.execCommand("undo");
			if (field.value !== value) Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
			field.setSelectionRange(start, end, direction);
		} finally {
			this.busy = undefined;
		}
	}
}

const histories = new WeakMap<Field, FieldHistory>();
/** The history of a field, as long as the field is there. */
export function historyOf(field: Field): FieldHistory {
	let history = histories.get(field);
	if (!history) histories.set(field, (history = new FieldHistory(field)));
	return history;
}
