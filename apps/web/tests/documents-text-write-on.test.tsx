// @vitest-environment jsdom
/** Writing on behind a last block that takes no text: the empty paragraph there is only in the view until it has content. */
import { sourceOf } from "@pika/docs-text";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { NodeSelection, Selection } from "prosemirror-state";
import { describe, expect, it, vi } from "vitest";
import { atClosedEnd, insertBlock, newTable } from "../src/documents/modes/text/commands";
import { RichView } from "../src/documents/modes/text/RichView";
import { undoStep, viewStore } from "../src/documents/modes/text/state";
import { noLetters, openRich, openTwice, SHELL, wait } from "./support/text-document";

const TABLE = "| a | b |\n| - | - |\n| c | d |";

const CLOSED = [
	["a document that is only a table", `${TABLE}\n`],
	["a table without a line end behind it", `Top.\n\n${TABLE}`],
	["code", "```js\ncode\n```\n"],
	["a formula", "$$\nx^2\n$$\n"],
	["a diagram", "```mermaid\ngraph LR\n```\n"],
	["an image", "Top.\n\n![alt](https://example.com/a.png)\n"],
	["a divider", "Top.\n\n---\n"],
	["raw source", "Top.\n\n<div>raw</div>\n"],
	["a quote that ends in code", "> Said.\n>\n> ```\n> code\n> ```\n"],
	["a list that ends in code", "- one\n\n  ```\n  code\n  ```\n"],
	["several blank lines", `${TABLE}\n\n`],
] as const;

describe("the empty paragraph behind the last block", () => {
	for (const [name, source] of CLOSED) {
		it(`is only in the view, and one step with its first text, behind ${name}`, async () => {
			const { view, binding, both, local, undo, errors, text } = await openRich(source);
			const blocks = view.state.doc.childCount;
			expect(binding.writeOn()).toBe(true);
			expect(view.state.doc.childCount).toBe(blocks + 1);
			expect(view.state.selection.$from.parent).toBe(view.state.doc.lastChild);
			binding.writeOn();
			expect(view.state.doc.childCount).toBe(blocks + 1);
			await wait(20);
			expect(local).toEqual([]);
			expect(undo.undoStack).toHaveLength(0);
			for (const letter of "Then") view.dispatch(view.state.tr.insertText(letter));
			expect(text().startsWith(source.trimEnd())).toBe(true);
			expect(text().trimEnd().endsWith("\n\nThen")).toBe(true);
			await both(text());
			expect(view.state.doc.childCount).toBe(blocks + 1);
			undo.undo();
			await both(source);
			expect(view.state.doc.childCount).toBe(blocks);
			expect(errors).toEqual([]);
		});
	}

	for (const [name, source] of [
		["a paragraph", `${TABLE}\n\nText.\n`],
		["a heading", "# Head\n"],
		["a list", "- one\n- two\n"],
		["an empty document", ""],
	] as const) {
		it(`is not made behind ${name}: the caret goes to the end of the text`, async () => {
			const { view, binding, local } = await openRich(source);
			const { doc } = view.state;
			binding.writeOn();
			expect(view.state.doc.eq(doc)).toBe(true);
			expect(view.state.selection.$from.parentOffset).toBe(view.state.selection.$from.parent.content.size);
			expect(view.state.selection.eq(Selection.atEnd(doc))).toBe(true);
			expect(local).toEqual([]);
		});
	}

	it("goes when the caret leaves it", async () => {
		const { view, binding, local, select, find, errors } = await openRich(`Top.\n\n${TABLE}\n`);
		binding.writeOn();
		select(find("Top"));
		expect(view.state.doc.childCount).toBe(2);
		expect(view.state.selection.from).toBe(1);
		view.dispatch(view.state.tr.insertText("On "));
		expect(local).toHaveLength(1);
		expect(errors).toEqual([]);
	});

	it("is apart from what was typed just before", async () => {
		const { view, binding, both, select, find, undo } = await openRich(`${TABLE}\n`);
		select(find("d") + 1);
		view.dispatch(view.state.tr.insertText("!"));
		binding.writeOn();
		view.dispatch(view.state.tr.insertText("x"));
		await both(`${TABLE.replace("d", "d!")}\n\nx\n`);
		undo.undo();
		await both(`${TABLE.replace("d", "d!")}\n`);
	});

	it("stays under the caret when others write, and keeps their text", async () => {
		const { view, binding, both, remote, undo, errors, seen } = await openRich(`Top.\n\n${TABLE}\n`);
		binding.writeOn();
		await remote("Top.", "A new top.\n\nMore.");
		await remote("| c | d |\n", "| c | d |\n\nFrom an agent.\n");
		expect(binding.inSpare).toBe(true);
		expect(view.state.doc.childCount).toBe(5);
		view.dispatch(view.state.tr.insertText("Mine"));
		const top = `A new top.\n\nMore.\n\n${TABLE}\n\nFrom an agent.\n`;
		await both(`${top}\nMine\n`);
		undo.undo();
		await both(top);
		expect(errors).toEqual([]);
		expect(seen).toHaveLength(4);
	});

	it("takes a composition as one step, with a remote edit meanwhile, and nothing from a cancelled one", async () => {
		const { binding, both, remote, undo, begin, show, end, seen, local, caretBehind, errors } = await openRich(`Top.\n\n${TABLE}\n`);
		binding.writeOn();
		begin();
		show("zhong");
		end("");
		await wait(100);
		expect(local).toEqual([]);
		expect(binding.inSpare).toBe(true);
		begin();
		show("zhong");
		await remote("Top", "The top");
		end("中文");
		await both(`The top.\n\n${TABLE}\n\n中文\n`);
		expect(caretBehind()).toBe("中文");
		noLetters(seen);
		undo.undo();
		await both(`The top.\n\n${TABLE}\n`);
		undo.redo();
		await both(`The top.\n\n${TABLE}\n\n中文\n`);
		expect(caretBehind()).toBe("中文");
		expect(errors).toEqual([]);
	});

	it("takes an inserted block as one step, and an empty paragraph made with Enter counts", async () => {
		const { view, binding, both, undo, text, local } = await openRich(`${TABLE}\n`);
		binding.writeOn();
		insertBlock(() => newTable(2, 2))(view.state, view.dispatch);
		expect(local).toHaveLength(1);
		expect(view.state.doc.childCount).toBe(2);
		await both(text());
		undo.undo();
		await both(`${TABLE}\n`);
		binding.writeOn();
		view.dispatch(view.state.tr.split(view.state.selection.from));
		expect(view.state.doc.childCount).toBe(3);
		expect(text()).toBe(`${TABLE}\n\n\n\n\n`);
		undo.undo();
		await both(`${TABLE}\n`);
	});

	it("is below the last row, the last code, and a selected last leaf only", async () => {
		const table = await openRich(`${TABLE}\n`);
		const at = (needle: string) => {
			table.select(table.find(needle));
			return atClosedEnd(table.view.state);
		};
		expect(["a", "b", "c", "d"].map(at)).toEqual([false, false, true, true]);
		const nested = await openRich("> x\n>\n> ```\n> code\n> ```\n");
		nested.select(nested.find("code"));
		expect(atClosedEnd(nested.view.state)).toBe(true);
		nested.select(nested.find("x"));
		expect(atClosedEnd(nested.view.state)).toBe(false);
		const { view } = await openRich("---\n\nTop.\n\n---\n");
		const select = (pos: number) => view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
		select(0);
		expect(atClosedEnd(view.state)).toBe(false);
		select(view.state.doc.content.size - 1);
		expect(atClosedEnd(view.state)).toBe(true);
	});
});

describe("clicks and keys in the rich view", () => {
	async function openView(source: string, readOnly = false) {
		const two = await openTwice(source);
		const { container } = render(<RichView session={two.session} shell={{ ...SHELL, readOnly } as never} />);
		const view = viewStore(two.session).getState().editor;
		const scroller = container.querySelector<HTMLElement>("[data-text-view]");
		if (!view || !scroller) throw new Error("no view");
		const click = (from: number, to = from, target: Element = scroller) => {
			fireEvent.mouseDown(target, { clientY: from });
			fireEvent.click(target, { clientY: to });
		};
		return { ...two, container, view, click };
	}

	it("writes on after a click below, not after a drag to there, and not in a read-only version", async () => {
		const { view, click, local, both, session } = await openView(`${TABLE}\n`);
		act(() => click(-10, 400));
		expect(view.state.doc.childCount).toBe(1);
		act(() => click(400));
		expect(view.state.doc.childCount).toBe(2);
		expect(local).toEqual([]);
		act(() => view.dispatch(view.state.tr.insertText("Then")));
		await both(`${TABLE}\n\nThen\n`);
		expect(sourceOf(session.doc).toString()).toBe(`${TABLE}\n\nThen\n`);
		const old = await openView(`${TABLE}\n`, true);
		act(() => old.click(400));
		expect(old.view.state.doc.childCount).toBe(1);
	});

	it("takes a click on the page around the text, and none in the column of the notes", async () => {
		// The press reaches the editor itself, which asks for the place under the pointer; jsdom has none.
		document.elementFromPoint = () => null;
		for (const [selector, blocks] of [
			[".doc-view", 2],
			[".doc-page", 2],
			[".doc-prose", 2],
			[".doc-notes", 1],
		] as const) {
			const { container, view, click } = await openView(`${TABLE}\n`);
			act(() => click(400, 400, container.querySelector(selector)!));
			expect([selector, view.state.doc.childCount]).toEqual([selector, blocks]);
			cleanup();
		}
	});

	it("undoes the first edit after the document was opened", async () => {
		const { view, session } = await openView("Hello.\n");
		act(() => view.dispatch(view.state.tr.insertText("New ", 1)));
		expect(sourceOf(session.doc).toString()).toBe("New Hello.\n");
		act(() => undoStep(session, "undo"));
		expect(sourceOf(session.doc).toString()).toBe("Hello.\n");
	});

	it("writes on with Enter in the last row", async () => {
		const { view, local } = await openView(`${TABLE}\n`);
		const enter = () => act(() => void fireEvent.keyDown(view.dom, { key: "Enter", keyCode: 13 }));
		act(() => view.dispatch(view.state.tr.setSelection(Selection.atStart(view.state.doc))));
		enter();
		expect(view.state.doc.childCount).toBe(1);
		enter();
		expect(view.state.doc.childCount).toBe(2);
		expect(view.state.selection.$from.parent.type.name).toBe("paragraph");
		await wait(20);
		expect(local).toEqual([]);
	});

	it("replaces the unfinished letters with the item chosen in the slash menu", async () => {
		const { view, local, both, session } = await openView("Top.\n\nx\n");
		// jsdom has no layout.
		view.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 0 });
		act(() => {
			const { tr } = view.state;
			tr.delete(tr.doc.content.size - 2, tr.doc.content.size - 1);
			view.dispatch(tr.setSelection(Selection.atEnd(tr.doc)).insertText("/"));
		});
		await vi.waitFor(() => expect(document.querySelector("[data-slash-menu]")).not.toBeNull());
		act(() => {
			view.focus();
			view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
			view.dispatch(view.state.tr.insertText("zhong"));
		});
		const item = [...document.querySelectorAll("[role=option]")].find((each) => each.textContent === "Code block");
		if (!item) throw new Error("no item");
		act(() => void fireEvent.mouseDown(item));
		await both(sourceOf(session.doc).toString());
		expect(view.state.doc.lastChild?.type.name).toBe("code_block");
		expect(view.state.doc.textContent).toBe("Top.");
		noLetters(local);
	});
});
