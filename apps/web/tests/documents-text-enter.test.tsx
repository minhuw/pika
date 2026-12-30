// @vitest-environment jsdom
/** Enter in front of a space or a soft line ending: Markdown has no space at the start of a block, so none is left there. */
import { sourceOf } from "@pika/docs-text";
import { act, render } from "@testing-library/react";
import { NodeSelection, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, it, vi } from "vitest";
import { RichView } from "../src/documents/modes/text/RichView";
import { undoStep, viewStore } from "../src/documents/modes/text/state";
import { openTwice, SHELL } from "./support/text-document";

async function open(source: string) {
	const two = await openTwice(source);
	render(<RichView session={two.session} shell={SHELL as never} />);
	const view = await vi.waitFor((): EditorView => {
		const { editor } = viewStore(two.session).getState();
		if (!editor) throw new Error("no editor");
		return editor;
	});
	const select = (from: number, to = from) =>
		act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))));
	const enter = (init: KeyboardEventInit = {}) => {
		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", keyCode: 13, ...init });
		act(() => void view.dom.dispatchEvent(event));
		return event;
	};
	return { ...two, view, select, enter, source: () => sourceOf(two.session.doc).toString() };
}

/** Where the text of the document with `|` in it has them. A soft line ending is `⏎` or a space there. */
function places(view: EditorView, marked: string): number[] {
	const positions: number[] = [];
	let text = "";
	view.state.doc.descendants((node, pos) => {
		if (!node.isText) return;
		for (let i = 0; i < node.nodeSize; i++) positions.push(pos + i);
		text += node.text;
	});
	const parts = marked.split("|");
	const flat = text.replace(/[\n\r]/g, " ");
	const start = flat.indexOf(parts.join(""));
	if (start < 0 || flat.indexOf(parts.join(""), start + 1) >= 0) throw new Error(`not once: ${marked} in ${flat}`);
	let at = start;
	return parts.slice(0, -1).map((part) => {
		at += part.length;
		// Behind the character before it: the same place, also where a block or a mark ends.
		return (positions[at - 1] ?? positions[at]! - 1) + 1;
	});
}

/** The source, the caret or the two ends of the selection in the text, the source after Enter, and the text behind the caret then. */
const CASES: Record<string, [source: string, at: string, expected: string, behind: string]> = {
	"a paragraph": ["One two.\n", "One| two", "One\n\ntwo.\n", "two."],
	"several spaces": ["One   two.\n", "One|   two", "One\n\ntwo.\n", "two."],
	"between two spaces: the one in front stays": ["One  two.\n", "One | two", "One \n\ntwo.\n", "two."],
	"behind a space, as before": ["One two.\n", "One |two", "One \n\ntwo.\n", "two."],
	"a soft line ending": ["EXPRESS OR\nIMPLIED, x\n", "OR| IMPLIED", "EXPRESS OR\n\nIMPLIED, x\n", "IMPLIED, x"],
	"a soft line ending with a space": ["One \n  two\nthree\n", "One| ", "One\n\ntwo\nthree\n", "two three"],
	"an item": ["- one two\n- three\n", "one| two", "- one\n- two\n- three\n", "two"],
	"a wrapped item": ["1. one\n   two\n2. three\n", "one| two", "1. one\n2. two\n3. three\n", "two"],
	"the second paragraph of an item": ["- one\n\n  two three\n", "two| three", "- one\n\n  two\n\n- three\n", "three"],
	"a task": ["- [x] one two\n", "one| two", "- [x] one\n- [ ] two\n", "two"],
	"a quote": ["> one two\n", "one| two", "> one\n>\n> two\n", "two"],
	"a wrapped quote": ["> one\n> two\n", "one| two", "> one\n>\n> two\n", "two"],
	"a heading": ["## One two\n", "One| two", "## One\n\n## two\n", "two"],
	"an underlined heading": ["One\ntwo\n===\n", "One| two", "One\n===\n\ntwo\n===\n", "two"],
	"inside bold text": ["a **b c** d\n", "b| c", "a **b**\n\n**c** d\n", "c d"],
	"the end of bold text": ["a **b** c\n", "b| c", "a **b**\n\nc\n", "c"],
	"the start of a mark behind the space": ["a **b** c\n", "a| b", "a\n\n**b** c\n", "b c"],
	"spaces on both sides of the start of a mark": ["a ` b` c\n", "a|  b", "a\n\n`b` c\n", "b c"],
	"a break behind the space": ["a <br>b\n", "a| b", "a\n\n<br>b\n", "b"],
	"nothing but a space left, in an item": ["- one \n- two\n", "one| two", "- one\n- \n- two\n", ""],
	"nothing but a space left, in a paragraph": ["One \n\nTwo.\n", "One| Two", "One\n\n\n\nTwo.\n", ""],
	"inside a link": ["[a b](/u) c\n", "a| b", "[a](/u)\n\n[b](/u) c\n", "b c"],
	"the end of a link": ["[a](/u) c\n", "a| c", "[a](/u)\n\nc\n", "c"],
	"inside code in a line": ["x `a b` c\n", "a| b", "x `a`\n\n`b` c\n", "b c"],
	"a selection": ["One two three.\n", "One |two| three", "One \n\nthree.\n", "three."],
	"a selection in an item": ["- one two three\n", "one| two| three", "- one\n- three\n", "three"],
	"a selection up to a soft line ending": ["One two\nthree\n", "One| two| three", "One\n\nthree\n", "three"],
	"a selection over two paragraphs": ["One two.\n\nThree four.\n", "One| two.Three| four", "One\n\nfour.\n", "four."],
	// What is left of the two items is one, and its text is split as everywhere: ProseMirror makes a new item only from a selection inside one.
	"a selection from a paragraph into code, whose rest becomes a paragraph": [
		"One two.\n\n```\nab  c\n```\n",
		"One| two.ab|  c",
		"One\n\nc\n",
		"c",
	],
	"a selection over two items": ["- one two\n- three four\n", "one| twothree| four", "- one\n\n  four\n", "four"],
};

describe("Enter drops the spaces behind the caret:", () => {
	for (const [name, [source, at, expected, behind]] of Object.entries(CASES)) {
		it(`${name}, as one step`, async () => {
			const doc = await open(source);
			const [from, to] = places(doc.view, at);
			doc.select(from!, to);
			expect(doc.enter().defaultPrevented).toBe(true);
			expect(doc.source()).not.toMatch(/&#(?:32|x20|10|9);/);
			expect(doc.source()).toBe(expected);
			await doc.both(expected);
			const { $from, empty } = doc.view.state.selection;
			expect([empty, $from.parentOffset, $from.parent.textContent.replace(/\n/g, " ")]).toEqual([true, 0, behind]);
			expect(doc.local).toHaveLength(1);
			act(() => void undoStep(doc.session, "undo"));
			await doc.both(source);
		});
	}

	it("and replaces a picture that is selected in an item, but not one in a paragraph", async () => {
		for (const [source, expected] of [
			["- a![i](u) b\n", "- a\n- b\n"],
			["a![i](u) b\n", "a\n\n![i](u) b\n"],
		] as const) {
			const doc = await open(source);
			let at = -1;
			doc.view.state.doc.descendants((node, pos) => {
				if (node.type.name === "image") at = pos;
			});
			act(() => doc.view.dispatch(doc.view.state.tr.setSelection(NodeSelection.create(doc.view.state.doc, at))));
			doc.enter();
			expect(doc.source()).toBe(expected);
		}
	});
});

describe("Enter leaves the spaces", () => {
	it("in a code block", async () => {
		const doc = await open("```\na  b\n```\n");
		doc.select(places(doc.view, "a|  b")[0]!);
		doc.enter();
		expect(doc.source()).toBe("```\na\n  b\n```\n");
	});

	it("behind a selection from code into a paragraph, whose rest becomes code", async () => {
		const doc = await open("```\nab\n```\n\nOne two.\n");
		const [from, to] = places(doc.view, "a|bOne| two");
		doc.select(from!, to);
		doc.enter();
		expect(doc.source()).toBe("```\na\n```\n\n```\n two.\n```\n");
	});

	it("in a table, where it goes to the cell below", async () => {
		const source = "| a b | c |\n| - | - |\n| d | e |\n";
		const doc = await open(source);
		doc.select(places(doc.view, "a| b")[0]!);
		doc.enter();
		expect(doc.source()).toBe(source);
		expect(doc.view.state.selection.$from.parent.textContent).toBe("d");
	});

	it("while an input method composes", async () => {
		const doc = await open("One two.\n");
		doc.select(places(doc.view, "One| two")[0]!);
		act(() => void doc.view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
		const event = doc.enter({ isComposing: true, keyCode: 229 });
		expect(event.defaultPrevented).toBe(false);
		expect(doc.view.state.doc.childCount).toBe(1);
		expect(doc.view.state.doc.textContent).toBe("One two.");
		expect(doc.local).toEqual([]);
	});
});
