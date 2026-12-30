import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { bindText } from "../src/documents/modes/source/binding";

type Model = Parameters<typeof bindText>[0];
type Range = { startColumn: number; endColumn: number };

/** The parts of a Monaco model that the binding uses. All text is one line, so a column is an offset plus one. */
function fakeModel() {
	let value = "";
	const listeners = new Set<(event: unknown) => void>();
	const change = (edits: { from: number; to: number; text: string }[]) => {
		const sorted = [...edits].map((edit, index) => ({ ...edit, index })).sort((a, b) => b.from - a.from || b.index - a.index);
		for (const { from, to, text } of sorted) value = value.slice(0, from) + text + value.slice(to);
		const changes = sorted.map(({ from, to, text }) => ({ rangeOffset: from, rangeLength: to - from, text }));
		for (const listener of listeners) listener({ changes });
	};
	const model = {
		setValue: (next: string) => void (value = next),
		setEOL: () => {},
		getValue: () => value,
		getValueLength: () => value.length,
		getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }),
		applyEdits: (edits: { range: Range; text: string }[]) =>
			change(edits.map(({ range, text }) => ({ from: range.startColumn - 1, to: range.endColumn - 1, text }))),
		onDidChangeContent: (listener: (event: unknown) => void) => {
			listeners.add(listener);
			return { dispose: () => listeners.delete(listener) };
		},
	};
	return { model: model as unknown as Model, change, value: () => value };
}

function setUp(content: string) {
	const [mine, other] = [new Y.Doc(), new Y.Doc()];
	const origin = {};
	mine.getText("t").insert(0, content);
	Y.applyUpdate(other, Y.encodeStateAsUpdate(mine));
	/** Everything the other client ever saw. */
	const seen: string[] = [];
	mine.on("update", (update: Uint8Array, from: unknown) => from !== "remote" && Y.applyUpdate(other, update, "remote"));
	other.on("update", (update: Uint8Array, from: unknown) => {
		seen.push(other.getText("t").toString());
		if (from !== "remote") Y.applyUpdate(mine, update, "remote");
	});
	const text = mine.getText("t");
	const undo = new Y.UndoManager(text, { trackedOrigins: new Set([origin]) });
	const screen = fakeModel();
	const binding = bindText(screen.model, text, origin);
	const handlers: Record<string, () => void> = {};
	const on = (name: string) => (listener: () => void) => {
		handlers[name] = listener;
		return { dispose: () => delete handlers[name] };
	};
	const settled = vi.fn();
	/** Where the selection was anchored, and its other end. */
	const selection = { anchor: 0, head: 0 };
	const events = {
		onDidCompositionStart: on("start"),
		onDidCompositionEnd: on("end"),
		onDidBlurEditorText: on("blur"),
		getSelection: () => ({
			selectionStartLineNumber: 1,
			selectionStartColumn: selection.anchor + 1,
			positionLineNumber: 1,
			positionColumn: selection.head + 1,
		}),
		setSelection: (next: { selectionStartColumn: number; positionColumn: number }) =>
			Object.assign(selection, { anchor: next.selectionStartColumn - 1, head: next.positionColumn - 1 }),
	};
	binding.watchComposition(events as unknown as Parameters<typeof binding.watchComposition>[0], undo, settled);
	const type = (from: number, to: number, next: string) => screen.change([{ from, to, text: next }]);
	/** Types letters slowly, as someone who looks for a candidate. */
	const compose = (from: number, to: number, ...steps: string[]) => {
		Object.assign(selection, { anchor: from, head: to });
		handlers.start!();
		let end = to;
		for (const step of steps) {
			type(from, end, step);
			end = from + step.length;
			vi.advanceTimersByTime(700);
		}
		return end;
	};
	return { text, other: other.getText("t"), seen, undo, screen, binding, handlers, type, compose, settled, selection };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("composing in a source editor", () => {
	it.each(["before", "after"])("writes only the result, as one step of undo, with the last change %s the end", (order) => {
		const s = setUp("one ");
		s.type(4, 4, "x");
		const end = s.compose(5, 5, "z", "zhong", "zhong wen");
		expect(s.screen.value()).toBe("one xzhong wen");
		expect(s.text.toString()).toBe("one x");
		if (order === "before") s.type(5, end, "中文");
		s.handlers.end!();
		if (order === "after") s.type(5, end, "中文");
		vi.runAllTimers();
		s.type(7, 7, "y");
		expect(s.other.toString()).toBe("one x中文y");
		expect(s.seen).toEqual(["one x", "one x中文", "one x中文y"]);
		s.undo.undo();
		expect(s.screen.value()).toBe("one x中文");
		s.undo.undo();
		expect(s.screen.value()).toBe("one x");
		s.undo.undo();
		expect(s.screen.value()).toBe("one ");
		s.undo.redo();
		s.undo.redo();
		expect(s.screen.value()).toBe("one x中文");
	});

	it("replaces a selection in the same step", () => {
		const s = setUp("one two three");
		const end = s.compose(4, 7, "b", "bei jing");
		s.type(4, end, "北京");
		s.handlers.end!();
		vi.runAllTimers();
		expect(s.seen).toEqual(["one 北京 three"]);
		s.undo.undo();
		expect(s.screen.value()).toBe("one two three");
		expect(s.text.toString()).toBe("one two three");
	});

	it("leaves nothing behind when it is cancelled", () => {
		const s = setUp("one two");
		const end = s.compose(3, 3, "z", "zh");
		s.type(3, end, "");
		s.handlers.end!();
		vi.runAllTimers();
		expect(s.seen).toEqual([]);
		expect(s.undo.undoStack).toHaveLength(0);
		expect(s.settled).toHaveBeenCalledTimes(1);
	});

	it.each(["end", "end, with the last change after it", "blur"])("brings a selection back when nothing is written over it (%s)", (way) => {
		const s = setUp("one two three");
		const end = s.compose(4, 7, "b", "bei");
		if (way.includes("after")) s.handlers.end!();
		s.type(4, end, "");
		if (way === "blur") s.handlers.blur!();
		else if (way === "end") s.handlers.end!();
		vi.runAllTimers();
		expect(s.screen.value()).toBe("one two three");
		expect(s.selection).toEqual({ anchor: 4, head: 7 });
		expect(s.seen).toEqual([]);
		expect(s.undo.undoStack).toHaveLength(0);
		expect(s.settled).toHaveBeenCalledTimes(1);
		s.type(13, 13, "!");
		expect(s.other.toString()).toBe("one two three!");
	});

	it("brings back what others left of the selection, with their edits around and in it", () => {
		const s = setUp("one two three");
		s.handlers.start!();
		Object.assign(s.selection, { anchor: 7, head: 4 });
		s.handlers.start!();
		s.type(4, 7, "bei");
		s.other.insert(4, "AGENT ");
		s.other.insert(11, "XY");
		s.other.delete(13, 1);
		s.other.insert(0, "> ");
		s.type(4, 7, "");
		s.handlers.end!();
		vi.runAllTimers();
		expect(s.other.toString()).toBe("> one AGENT tXYo three");
		expect(s.screen.value()).toBe("> one AGENT tXYo three");
		expect(s.selection).toEqual({ anchor: 16, head: 12 });
		expect(s.undo.undoStack).toHaveLength(0);
	});

	it("does not bring back a selection that others deleted", () => {
		const s = setUp("one two three");
		const end = s.compose(4, 7, "bei");
		s.other.delete(4, 3);
		s.type(4, end, "");
		s.handlers.end!();
		vi.runAllTimers();
		expect(s.screen.value()).toBe("one  three");
		expect(s.other.toString()).toBe("one  three");
		expect(s.undo.undoStack).toHaveLength(0);
	});

	it("keeps edits of others in the same line and shows them afterwards", () => {
		const s = setUp("one two three");
		const end = s.compose(4, 7, "bei");
		s.other.insert(0, "A ");
		s.other.insert(s.other.toString().indexOf("wo"), "!");
		s.other.delete(s.other.length - 2, 2);
		expect(s.screen.value()).toBe("one bei three");
		s.type(4, end, "北");
		s.handlers.end!();
		vi.runAllTimers();
		expect(s.text.toString()).toBe("A one 北! thr");
		expect(s.screen.value()).toBe("A one 北! thr");
		expect(s.other.toString()).toBe("A one 北! thr");
	});

	it("stays behind what others insert directly before it, whether a word is replaced or not", () => {
		for (const [to, before, after] of [
			[7, "one two", "one AGENT 北"],
			[4, "one ", "one AGENT 北"],
		] as const) {
			const s = setUp(before);
			const end = s.compose(4, to, "bei");
			s.other.insert(4, "AGENT ");
			s.type(4, end, "北");
			s.handlers.end!();
			vi.runAllTimers();
			expect(s.text.toString()).toBe(after);
			expect(s.screen.value()).toBe(after);
		}
	});

	it.each(["blur", "dispose", "pagehide"])("keeps what is on the screen on %s", (way) => {
		const s = setUp("one ");
		s.compose(4, 4, "ni");
		if (way === "blur") s.handlers.blur!();
		else if (way === "dispose") s.binding.dispose();
		else window.dispatchEvent(new Event("pagehide"));
		expect(s.other.toString()).toBe("one ni");
		expect(s.binding.composition).toBe("none");
		vi.runAllTimers();
		expect(s.seen).toEqual(["one ni"]);
	});

	it("ends with equal texts whatever happens meanwhile", () => {
		let seed = 11;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		for (let round = 0; round < 300; round++) {
			const s = setUp("abcdefghij");
			s.handlers.start!();
			for (let i = 0; i < 8; i++) {
				const length = random(2) ? s.other.length : s.screen.value().length;
				const from = random(length + 1);
				const count = Math.min(random(4), length - from);
				if (length === s.other.length && from + count <= s.other.length && random(2)) {
					if (count) s.other.delete(from, count);
					s.other.insert(from, "XYZ".slice(random(3)));
				} else if (from + count <= s.screen.value().length) s.type(from, from + count, "123".slice(random(4)));
			}
			const typed = s.screen.value().replace(/[^123]/g, "");
			s.handlers.end!();
			vi.runAllTimers();
			expect(s.text.toString()).toBe(s.screen.value());
			expect(s.other.toString()).toBe(s.screen.value());
			expect(s.screen.value().replace(/[^123]/g, "")).toBe(typed);
			s.undo.undo();
			expect(s.screen.value()).not.toMatch(/[123]/);
			s.binding.dispose();
		}
	});
});
