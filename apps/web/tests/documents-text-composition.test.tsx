// @vitest-environment jsdom
/** An input method's letters stay on the screen: only what it commits is written, as one step that can be undone. */
import { createTextAnchor, resolveAnchorRange, sourceOf, textModule } from "@pika/docs-text";
import type { DocumentSession, DocumentsClient } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, render } from "@testing-library/react";
import { NodeSelection, type Selection, TextSelection } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { type ComponentType, useSyncExternalStore } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { useDocumentSession } from "../src/documents/hooks";
import type { ModeProps } from "../src/documents/mode";
import { undoOf, undoStep, viewStore } from "../src/documents/modes/text/state";
import { cleanup, noLetters, openRich, openTwice, PAUSE, SHELL, wait } from "./support/text-document";

const PLACES = [
	["a paragraph", "One two.\n", (find: (needle: string) => number) => find("two"), "One 中文two.\n"],
	["the end of bold text", "a **bold** b\n", (find) => find("bold") + 4, "a **bold中文** b\n"],
	["a filled table cell", "| a | b |\n| - | - |\n| full | x |\n", (find) => find("full") + 4, "| a | b |\n| - | - |\n| full中文 | x |\n"],
	["an empty table cell", "| a | b |\n| - | - |\n|  | x |\n", (find) => find("x") - 2, "| a | b |\n| - | - |\n| 中文 | x |\n"],
	["a list item", "- first\n- b\n", (find) => find("first") + 5, "- first中文\n- b\n"],
	["a heading", "# Head\n", (find) => find("Head") + 4, "# Head中文\n"],
	["a code block", "```\ncode\n```\n", (find) => find("code") + 4, "```\ncode中文\n```\n"],
] as const satisfies readonly (readonly [string, string, (find: (needle: string) => number) => number, string])[];

/** Opens and leaves the document as the app does. */
function Page({ client, View }: { client: DocumentsClient; View: ComponentType<ModeProps> }) {
	const session = useDocumentSession(client, "doc_1");
	const connection = useSyncExternalStore(
		(listener) => session?.connection.subscribe(listener) ?? (() => {}),
		() => session?.connection.get().state,
	);
	return session && connection === "live" ? <View session={session} shell={SHELL as never} /> : null;
}

describe("a composition in the rich view", () => {
	for (const [where, source, at, expected] of PLACES) {
		it(`writes only the result in ${where}, as one step`, async () => {
			const { select, find, compose, both, seen, local, undo, view, errors, caretBehind, text } = await openRich(source);
			select(at(find));
			await compose("中文");
			await both(expected);
			noLetters([...seen, ...local]);
			expect(local).toHaveLength(1);
			expect(caretBehind()).toBe("中文");
			undo.undo();
			await both(source);
			expect(view.state.doc.textContent).not.toMatch(/zh|中/);
			undo.redo();
			await both(expected);
			expect(caretBehind()).toBe("中文");
			expect(text()).toBe(expected);
			expect(errors).toEqual([]);
		});
	}

	it("is a step apart from the typing around it", async () => {
		const { select, find, compose, both, undo, view } = await openRich("One.\n");
		select(find("."));
		view.dispatch(view.state.tr.insertText("a"));
		await compose("中文", 0);
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "b", keyCode: 66 }));
		view.dispatch(view.state.tr.insertText("b"));
		await both("Onea中文b.\n");
		undo.undo();
		await both("Onea中文.\n");
		undo.undo();
		await both("Onea.\n");
		undo.undo();
		await both("One.\n");
	});

	it("brings back the text that was selected, with one step", async () => {
		const { select, find, compose, both, undo, seen } = await openRich("One two three.\n");
		select(find("two"), find("two") + 3);
		await compose("中文");
		await both("One 中文 three.\n");
		undo.undo();
		await both("One two three.\n");
		noLetters(seen);
	});

	it("brings back a selection over several blocks", async () => {
		const { select, find, compose, both, undo, seen } = await openRich("One two.\n\n- a\n- b\n\nThree four.\n");
		select(find("two"), find("Three") + 5);
		await compose("中文");
		await both("One 中文 four.\n");
		undo.undo();
		await both("One two.\n\n- a\n- b\n\nThree four.\n");
		expect(seen).toHaveLength(2);
	});

	// Chrome composes in the last of the selected cells and leaves the others.
	it("brings back the text of selected cells", async () => {
		const source = "| a | b |\n| - | - |\n| c | d |\n";
		const { view, find, compose, both, undo, seen, errors } = await openRich(source);
		view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, find("a") - 1, find("d") - 1)));
		expect(view.state.selection).toBeInstanceOf(CellSelection);
		await compose("中文");
		await vi.waitFor(() => expect(seen).toHaveLength(1));
		expect(view.state.doc.textContent).toBe("abc中文");
		undo.undo();
		await both(source);
		expect(errors).toEqual([]);
	});

	it("leaves nothing when it is cancelled", async () => {
		const { select, find, compose, text, local, undo, view } = await openRich("One two.\n");
		select(find("two"));
		await compose("");
		await wait(150);
		expect(text()).toBe("One two.\n");
		expect(local).toEqual([]);
		expect(undo.undoStack).toHaveLength(0);
		expect(view.state.doc.textContent).toBe("One two.");
	});

	it("keeps what others write in the same paragraph, on both sides of it", async () => {
		const { select, find, begin, show, end, remote, both, undo, seen, view, caretBehind, errors } =
			await openRich("One two three.\n\nEnd.\n");
		select(find("two") + 3);
		begin();
		show("zhong");
		await remote("One", "Now one");
		await remote("three", "three or four");
		expect(view.state.doc.textContent).toBe("One twozhong three.End.");
		await wait(PAUSE);
		end("中文");
		await both("Now one two中文 three or four.\n\nEnd.\n");
		expect(caretBehind()).toBe("中文");
		noLetters(seen);
		undo.undo();
		await both("Now one two three or four.\n\nEnd.\n");
		undo.redo();
		await both("Now one two中文 three or four.\n\nEnd.\n");
		expect(errors).toEqual([]);
	});

	it("keeps what others write inside the replaced text", async () => {
		const { select, find, begin, show, end, remote, both, undo, caretBehind } = await openRich("One two three four.\n");
		select(find("two"), find("four"));
		begin();
		show("zhong");
		await remote("three", "three KEPT");
		end("中文");
		await both("One 中文 KEPTfour.\n");
		expect(caretBehind()).toBe("中文");
		undo.undo();
		await both("One two three KEPT four.\n");
	});

	it("writes what is seen when the view goes away in the middle", async () => {
		const { select, find, begin, show, detach, remote, both, text } = await openRich("One two.\n");
		select(find("two"));
		begin();
		show("zhong");
		await remote("One", "Number one");
		expect(text()).toBe("Number one two.\n");
		detach();
		await both("Number one zhongtwo.\n");
	});

	for (const [name, leave] of [
		["the focus leaves", (view: EditorView) => view.dom.dispatchEvent(new FocusEvent("blur"))],
		["the page goes away", () => window.dispatchEvent(new Event("pagehide"))],
	] as const) {
		it(`writes what is seen when ${name}`, async () => {
			const { select, find, begin, show, text, view, local } = await openRich("One two.\n");
			select(find("two"));
			begin();
			show("zhong");
			expect(text()).toBe("One two.\n");
			leave(view);
			await vi.waitFor(() => expect(text()).toBe("One zhongtwo.\n"));
			expect(local).toHaveLength(1);
		});
	}

	it("writes each word of a sentence typed without a pause, as its own step", async () => {
		const { select, find, compose, both, undo, seen, remote, begin, show, end, view } = await openRich("One.\n\nEnd.\n");
		select(find("."));
		await compose("中文", 0);
		// The next one begins before the first was written.
		await compose("输入", 0);
		begin();
		show("zhong");
		await remote("End", "The end");
		end("法");
		await compose("好", 0);
		await both("One中文输入法好.\n\nThe end.\n");
		expect(view.state.doc.textContent).toBe("One中文输入法好.The end.");
		noLetters(seen);
		for (const rest of ["中文输入法", "中文输入", "中文", ""]) {
			undo.undo();
			await both(`One${rest}.\n\nThe end.\n`);
		}
	});

	it("does not undo by key while letters are unfinished, and waits for the last key of Safari", async () => {
		const { select, find, begin, show, end, text, view, both } = await openRich("One two.\n");
		select(find("two"));
		begin();
		show("zhong");
		const undoKey = new KeyboardEvent("keydown", {
			bubbles: true,
			cancelable: true,
			key: "z",
			metaKey: true,
			isComposing: true,
			keyCode: 229,
		});
		view.dom.dispatchEvent(undoKey);
		expect(undoKey.defaultPrevented).toBe(true);
		expect(view.state.doc.textContent).toBe("One zhongtwo.");
		end("中文");
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " ", keyCode: 229 }));
		expect(text()).toBe("One two.\n");
		await both("One 中文two.\n");
	});

	it("applies the Markdown rules to the result in the same step", async () => {
		const { select, find, begin, show, end, both, undo, local, view } = await openRich("One [two](x.\n");
		select(find("(x") + 2);
		begin();
		show("zh");
		end(")");
		await both("One [two](x).\n");
		expect(local).toHaveLength(1);
		expect(view.state.doc.textContent).toBe("One two.");
		undo.undo();
		await both("One [two](x.\n");
	});
});

type Rich = Awaited<ReturnType<typeof openRich>>;
const words =
	(from: string, to: string) =>
	({ view, find }: Rich) =>
		TextSelection.create(view.state.doc, find(from), find(to) + to.length);
const node =
	(type: string) =>
	({ view }: Rich) => {
		let at = -1;
		view.state.doc.descendants((each, pos) => {
			if (each.type.name === type) at = pos;
		});
		return NodeSelection.create(view.state.doc, at);
	};
const TABLE = "| a | b |\n| - | - |\n| c | d |\n";
const SELECTED: readonly (readonly [string, string, (rich: Rich) => Selection])[] = [
	["a word", "One two three.\n", words("two", "two")],
	["a letter like its neighbour", "One aaa.\n", ({ view, find }) => TextSelection.create(view.state.doc, find("aaa"), find("aaa") + 1)],
	["words, backwards", "One two three.\n", ({ view, find }) => TextSelection.create(view.state.doc, find("three"), find("two"))],
	["formatted text", "One **two** and *three* four.\n", words("two", "three")],
	["a whole paragraph", "One.\n\nTwo.\n", words("Two.", "Two.")],
	["several blocks", "One two.\n\n- a\n- b\n\nThree four.\n", words("two", "Three")],
	["a whole cell", TABLE, words("d", "d")],
	["several cells", TABLE, ({ view, find }) => CellSelection.create(view.state.doc, find("a") - 1, find("d") - 1)],
	["an image", "One ![x](https://example.com/a.png) two.\n", node("image")],
	["a formula", "One $x^2$ two.\n", node("math_inline")],
	["a formula block", "One.\n\n$$\nx^2\n$$\n\nTwo.\n", node("math_block")],
	["a divider", "One.\n\n---\n\nTwo.\n", node("divider")],
];

describe("a cancelled composition over a selection in the rich view", () => {
	for (const [name, source, choose] of SELECTED) {
		it(`leaves ${name} as it was, selected, and a second one replaces it in one step`, async () => {
			const rich = await openRich(source);
			const { view, cancel, compose, text, local, seen, undo, both, errors } = rich;
			const before = view.state.doc;
			const selection = choose(rich);
			view.dispatch(view.state.tr.setSelection(selection));
			for (const by of ["Escape", "Backspace"] as const) {
				await cancel(by, by === "Escape" ? PAUSE : 0);
				await wait(120);
				expect(view.state.doc.eq(before)).toBe(true);
				expect(view.state.selection.toJSON()).toEqual(selection.toJSON());
			}
			expect([text(), local, seen]).toEqual([source, [], []]);
			expect(undo.undoStack).toHaveLength(0);
			await compose("中文", 0);
			await vi.waitFor(() => expect(seen).toHaveLength(1));
			expect(text()).toContain("中文");
			noLetters(seen);
			undo.undo();
			await both(source);
			expect(undo.undoStack).toHaveLength(0);
			expect(errors).toEqual([]);
		});
	}

	it("shows what others wrote before, inside, and behind the kept selection, and moves the selection", async () => {
		const { view, find, select, begin, show, end, remote, both, local, undo } = await openRich("One two three four.\n");
		select(find("two"), find("three") + 5);
		begin();
		show("zhong");
		await remote("One", "Now one");
		await remote("two", "two KEPT");
		await remote("four", "four more");
		end("");
		await both("Now one two KEPT three four more.\n");
		await vi.waitFor(() => expect(view.state.doc.textContent).toBe("Now one two KEPT three four more."));
		const { from, to } = view.state.selection;
		expect(view.state.doc.textBetween(from, to)).toBe("two KEPT three");
		expect(local).toHaveLength(3);
		expect(undo.undoStack).toHaveLength(0);
	});

	for (const [name, source, choose] of [SELECTED[7], SELECTED[8], SELECTED[9], SELECTED[10], SELECTED[11]] as const) {
		it(`moves the selection of ${name} with what others wrote around it`, async () => {
			const rich = await openRich(`Top.\n\n${source}\nEnd.\n`);
			const { view, begin, show, end, remote } = rich;
			const selection = choose(rich);
			view.dispatch(view.state.tr.setSelection(selection));
			begin();
			show("zhong");
			await remote("Top.", "A new top.\n\nMore.");
			await remote("End", "The end");
			end("");
			await vi.waitFor(() => expect(view.state.doc.textContent).toContain("The end"));
			expect(view.state.selection.constructor).toBe(selection.constructor);
			expect(view.state.selection.content().eq(selection.content())).toBe(true);
			expect(view.state.selection.from).toBeGreaterThan(selection.from);
		});
	}

	it("does not bring back what others deleted meanwhile, and selects the rest", async () => {
		for (const [gone, rest, kept] of [
			["two three ", "One four.", ""],
			["two ", "One three four.", "three "],
			["wo thr", "One tee four.", "tee "],
		]) {
			const { view, find, select, begin, show, end, remote, both, undo } = await openRich("One two three four.\n");
			select(find("two"), find("four"));
			begin();
			show("zhong");
			await remote(gone, "");
			end("");
			await vi.waitFor(() => expect(view.state.doc.textContent).toBe(rest));
			await both(`${rest}\n`);
			const { from, to } = view.state.selection;
			expect(from).toBe(5);
			expect(view.state.doc.textBetween(from, to)).toBe(kept);
			expect(undo.undoStack).toHaveLength(0);
		}
	});

	it("leaves a composition in a field inside of the page alone", async () => {
		const { session, local } = await openTwice("One.\n\n<div>raw</div>\n\nTwo.\n");
		const { RichView } = await import("../src/documents/modes/text/RichView");
		const { container } = render(<RichView session={session} shell={SHELL as never} />);
		const store = viewStore(session);
		const view = store.getState().editor;
		if (!view) throw new Error("no view");
		act(() => view.dispatch(view.state.tr.setSelection(node("raw_block")({ view } as Rich))));
		const { doc } = view.state;
		act(() => void container.querySelector(".doc-block-source")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
		const field = container.querySelector("textarea.doc-source-field");
		expect(field).not.toBeNull();
		act(() => void field?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" })));
		// It is false while a composition of the text runs.
		expect(store.getState().finish?.()).toBe(true);
		expect(view.state.doc.eq(doc)).toBe(true);
		expect(local).toEqual([]);
	});

	it("writes nothing from a formula or source field that is left as it was opened, also when others changed it meanwhile", async () => {
		const { RichView } = await import("../src/documents/modes/text/RichView");
		for (const [source, holder, old, theirs] of [
			["One $x^2$ two.\n", ".doc-inline-source", "x^2", "y^3"],
			["One.\n\n<div>raw</div>\n\nTwo.\n", ".doc-block-source", "raw", "new"],
		] as const)
			for (const typed of [false, true])
				for (const way of ["blur", "Enter"]) {
					const { session, local, remote, text, both } = await openTwice(source);
					const { container, unmount } = render(<RichView session={session} shell={SHELL as never} />);
					act(() => void container.querySelector(holder)!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
					const field = container.querySelector<HTMLTextAreaElement>("textarea.doc-source-field")!;
					const opened = field.value;
					if (typed) field.value = `${opened} more`;
					await act(async () => void (await remote(old, theirs)));
					if (typed) field.value = opened;
					act(
						() =>
							void field.dispatchEvent(
								way === "blur" ? new FocusEvent("blur") : new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
							),
					);
					await act(() => wait(50));
					await both(source.replace(old, theirs));
					expect(text()).toBe(source.replace(old, theirs));
					// Only what the other window wrote.
					expect(local).toHaveLength(1);
					unmount();
				}
	});

	it("puts the caret where a selected image was that others deleted", async () => {
		const { view, begin, show, end, remote, both } = await openRich("One ![x](a.png) two.\n");
		view.dispatch(view.state.tr.setSelection(node("image")({ view } as Rich)));
		begin();
		show("zhong");
		await remote("![x](a.png) ", "");
		end("");
		await wait(100);
		await both("One two.\n");
		expect(view.state.selection.toJSON()).toEqual(TextSelection.create(view.state.doc, 5).toJSON());
	});

	it("counts a commit as a result, also when it equals the selection or a part of it", async () => {
		for (const [result, expected] of [
			["two", "One two three.\n"],
			["tw", "One tw three.\n"],
		]) {
			const { view, find, select, compose, both } = await openRich("One two three.\n");
			select(find("two"), find("two") + 3);
			await compose(result, 0);
			await wait(100);
			await both(expected);
			expect(view.state.selection.empty).toBe(true);
			expect(view.state.selection.head).toBe(5 + result.length);
		}
	});

	it("keeps a deletion made before the composition", async () => {
		const { view, find, select, cancel, both, undo } = await openRich("One two three.\n");
		select(find("two"), find("two") + 3);
		view.dispatch(view.state.tr.deleteSelection());
		await cancel();
		await wait(100);
		await both("One  three.\n");
		undo.undo();
		await both("One two three.\n");
	});

	it("gives a normal key right after it the selection, and the last key of Safari nothing", async () => {
		const { view, find, select, cancel, both, text } = await openRich("One.\n\ntwo three.\n");
		select(find("two"), find("two") + 3);
		const { selection } = view.state;
		await cancel("Backspace");
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Backspace", keyCode: 229 }));
		expect(view.state.doc.childCount).toBe(2);
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "x", keyCode: 88 }));
		expect(view.state.selection.eq(selection)).toBe(true);
		expect(text()).toBe("One.\n\ntwo three.\n");
		view.dispatch(view.state.tr.insertText("x"));
		await both("One.\n\nx three.\n");
	});

	for (const [change, was, now, expected] of [
		["grew", "wo", "two", "One 中文 three.\n"],
		["shrank", "two", "wo", "One t中文 three.\n"],
	] as const) {
		it(`replaces what is selected on the page when the selection ${change} right before it`, async () => {
			const { view, select, find, begin, show, end, cancel, both, text, errors } = await openRich("One two three.\n");
			view.dom.tabIndex = 0;
			view.focus();
			select(find(was), find(was) + was.length);
			// The browser has not told of this selection yet.
			const [from, to] = [view.domAtPos(find(now)), view.domAtPos(find(now) + now.length)];
			document.getSelection()!.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
			const selected = () => view.state.doc.textBetween(view.state.selection.from, view.state.selection.to);
			expect(selected()).toBe(was);
			await cancel();
			await wait(150);
			expect([text(), selected()]).toEqual(["One two three.\n", now]);
			begin();
			show("zhong");
			end("中文");
			await both(expected);
			expect(errors).toEqual([]);
		});
	}

	it("is replaced by a composition that begins right after it", async () => {
		const { find, select, cancel, compose, both, undo } = await openRich("One two three.\n");
		select(find("two"), find("two") + 3);
		await cancel();
		await compose("中文", 0);
		await both("One 中文 three.\n");
		undo.undo();
		await both("One two three.\n");
	});

	it("does not trust the page when it lost more than the selection", async () => {
		for (const [result, expected] of [
			["", "One two **three** four.\n"],
			["中文", "One 中文 four.\n"],
		]) {
			const { view, find, select, begin, show, both, undo, local } = await openRich("One two **three** four.\n");
			select(find("two"), find("three") + 5);
			begin();
			show("zh");
			view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: "zhong" }));
			// As Chrome did: the whole paragraph is replaced.
			view.dispatch(view.state.tr.insertText("zhong", 1, view.state.doc.content.size - 1).setMeta("composition", 1));
			view.dispatch(view.state.tr.insertText(result, 1, view.state.doc.content.size - 1).setMeta("composition", 1));
			view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: result }));
			await wait(120);
			await both(expected);
			expect(local).toHaveLength(result ? 1 : 0);
			if (!result) {
				expect(view.state.doc.textBetween(view.state.selection.from, view.state.selection.to)).toBe("two three");
				continue;
			}
			expect(view.state.selection.head).toBe(7);
			undo.undo();
			await both("One two **three** four.\n");
		}
	});

	it("puts a caret in place of a selection over several pieces of text before the browser composes, with their marks", async () => {
		const { view, find, select, begin, show, end, both, undo } = await openRich("One **two** three.\n");
		select(find("two"), find("three") + 1);
		begin();
		expect(view.state.doc.textContent).toBe("One hree.");
		expect(view.state.selection.empty).toBe(true);
		show("zh");
		end("中文");
		await both("One **中文**hree.\n");
		undo.undo();
		await both("One **two** three.\n");
		// In one piece the browser replaces the selection itself.
		select(find("three"), find("three") + 5);
		begin();
		expect(view.state.doc.textContent).toBe("One two three.");
	});

	it("does not run the Markdown rules", async () => {
		for (const selected of [1, 0]) {
			const { view, find, select, cancel, text, local } = await openRich("One \\*\\*two\\*\\*x.\n");
			const { doc } = view.state;
			select(find("**x") + 2, find("**x") + 2 + selected);
			await cancel();
			await wait(100);
			expect(view.state.doc.eq(doc)).toBe(true);
			expect(local).toEqual([]);
			expect(text()).toBe("One \\*\\*two\\*\\*x.\n");
		}
	});

	it("writes nothing when the document is left before the first letter", async () => {
		const { find, select, begin, view, detach, text } = await openRich("One two.\n\nThree four.\n");
		select(find("two"), find("Three") + 5);
		begin();
		view.dispatch(view.state.tr.deleteSelection());
		detach();
		expect(text()).toBe("One two.\n\nThree four.\n");
	});
});

describe("a composition in the Markdown source", () => {
	beforeAll(() => {
		vi.stubGlobal("matchMedia", () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		}));
		vi.stubGlobal(
			"ResizeObserver",
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	});

	async function openSource(source: string) {
		const two = await openTwice(source);
		const { default: SourceView } = await import("../src/documents/modes/text/SourceView");
		const { monaco } = await import("../src/nodes/monaco/setup");
		const known = new Set(monaco.editor.getEditors());
		const shell = {
			readOnly: false,
			threads: [],
			changes: [],
			bind: () => () => {},
			setSelection: vi.fn(),
			notify: vi.fn(),
			layoutChanged() {},
			activateThread() {},
			activateChange() {},
		};
		const { unmount: close } = render(<SourceView session={two.session as DocumentSession} shell={shell as never} />);
		const editor = monaco.editor.getEditors().find((each) => !known.has(each));
		const model = editor?.getModel();
		if (!editor || !model) throw new Error("no editor");
		const caret = (from: number, to = from) =>
			editor.setSelection(monaco.Range.fromPositions(model.getPositionAt(from), model.getPositionAt(to)));
		let shown = 0;
		const begin = () => {
			editor.trigger("keyboard", "compositionStart", {});
			shown = 0;
		};
		const show = (letters: string) => {
			// As Monaco itself: the first letters are typed over the selection.
			if (shown === 0) editor.trigger("keyboard", "type", { text: letters });
			else
				editor.trigger("keyboard", "compositionType", {
					text: letters,
					replacePrevCharCnt: shown,
					replaceNextCharCnt: 0,
					positionDelta: 0,
				});
			shown = letters.length;
		};
		const end = (result: string) => {
			show(result);
			editor.trigger("keyboard", "compositionEnd", {});
		};
		const compose = async (result: string, pause = PAUSE) => {
			begin();
			for (const letters of ["zh", "zhong", "zhong wen"]) show(letters);
			await wait(pause);
			end(result);
		};
		const head = () => model.getOffsetAt(editor.getPosition() ?? { lineNumber: 1, column: 1 });
		return {
			...two,
			editor,
			model,
			caret,
			begin,
			show,
			end,
			compose,
			head,
			undo: undoOf(two.session),
			close: () => act(() => close()),
			shell,
		};
	}

	it("writes only the result, as one step", async () => {
		const { caret, compose, both, seen, local, undo, model, head } = await openSource("# One\n\nTwo three.\n");
		caret(11, 16);
		await compose("中文");
		await both("# One\n\nTwo 中文.\n");
		expect(head()).toBe(13);
		noLetters([...seen, ...local]);
		expect(local).toHaveLength(1);
		undo.undo();
		await both("# One\n\nTwo three.\n");
		expect(model.getValue()).toBe("# One\n\nTwo three.\n");
		expect(head()).toBe(16);
		caret(0);
		undo.redo();
		await both("# One\n\nTwo 中文.\n");
		expect(head()).toBe(13);
	});

	it("leaves nothing when it is cancelled, and writes every word of a sentence", async () => {
		const { caret, compose, both, seen, local, undo } = await openSource("One.\n");
		caret(3);
		await compose("");
		expect(local).toEqual([]);
		await compose("中文", 0);
		await compose("输入", 0);
		await both("One中文输入.\n");
		noLetters(seen);
		undo.undo();
		await both("One中文.\n");
	});

	it("keeps what others write in the same line, and the caret after the result", async () => {
		const { caret, begin, show, end, remote, both, model, head, seen } = await openSource("One two three.\n");
		caret(7);
		begin();
		show("zhong");
		await remote("One", "Now one");
		await remote("three", "three or four");
		end("中文");
		await both("Now one two中文 three or four.\n");
		expect(model.getValue()).toBe("Now one two中文 three or four.\n");
		expect(head()).toBe(13);
		noLetters(seen);
	});

	it("does not move the text under a composition that begins right after another", async () => {
		const { caret, begin, show, end, remote, both, model, head, undo, seen } = await openSource("One two three.\n");
		caret(7);
		begin();
		show("zhong");
		await remote("One", "Now one");
		await remote("three", "three or four");
		end("中文");
		begin();
		expect(model.getValue()).toBe("One two中文 three.\n");
		await both("Now one two中文 three or four.\n");
		show("zh");
		await remote("Now", "And now");
		end("好");
		await both("And now one two中文好 three or four.\n");
		expect(model.getValue()).toBe("And now one two中文好 three or four.\n");
		expect(head()).toBe(18);
		noLetters(seen);
		undo.undo();
		await both("And now one two中文 three or four.\n");
		undo.undo();
		await both("And now one two three or four.\n");
	});

	it("writes what is seen when the view goes away in the middle", async () => {
		const { caret, begin, show, close, both } = await openSource("One two.\n");
		caret(4);
		begin();
		show("zhong");
		close();
		await both("One zhongtwo.\n");
	});

	for (const kind of ["rich", "source"] as const) {
		it(`keeps what is seen when the document is left in the middle, in the ${kind} view`, async () => {
			const memory = createMemoryDocuments({
				modules: [textModule],
				seed: [{ id: "doc_1", type: "text", title: "T", source: "One two.\n" }],
			});
			const { monaco } = await import("../src/nodes/monaco/setup");
			const View =
				kind === "rich"
					? (await import("../src/documents/modes/text/RichView")).RichView
					: (await import("../src/documents/modes/text/SourceView")).default;
			const known = new Set(monaco.editor.getEditors());
			const { unmount: leave, container } = render(<Page client={memory.client} View={View} />);
			await vi.waitFor(() => expect(container.querySelector("[data-text-view]")).not.toBeNull());
			if (kind === "source") {
				const editor = monaco.editor.getEditors().find((each) => !known.has(each));
				editor?.setPosition({ lineNumber: 1, column: 5 });
				editor?.trigger("keyboard", "compositionStart", {});
				editor?.trigger("keyboard", "type", { text: "zhong" });
			} else {
				const text = await vi.waitFor(() => {
					const found = container.querySelector(".doc-prose p")?.firstChild;
					if (!found) throw new Error("no text");
					return found as Text;
				});
				text.parentElement?.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
				text.data = "One zhongtwo.";
				await act(() => wait(20));
			}
			const other = memory.addClient().client.open("doc_1");
			cleanup.push(() => other.close());
			await vi.waitFor(() => expect(sourceOf(other.doc).toString()).toBe("One two.\n"));
			leave();
			await vi.waitFor(() => expect(sourceOf(other.doc).toString()).toBe("One zhongtwo.\n"));
		});
	}

	it("changes nothing when it is cancelled over a selection, and a second one replaces it in one step", async () => {
		const { caret, compose, both, local, seen, undo, model, editor, shell } = await openSource("One two three.\n\nFour.\n");
		for (const to of [7, 20]) {
			caret(4, to);
			const selection = editor.getSelection();
			shell.setSelection.mockClear();
			await compose("");
			await wait(30);
			expect(model.getValue()).toBe("One two three.\n\nFour.\n");
			expect(editor.getSelection()?.equalsSelection(selection as never)).toBe(true);
			expect(shell.setSelection).not.toHaveBeenCalledWith(null);
			expect([local, seen, undo.undoStack]).toEqual([[], [], []]);
		}
		caret(4, 7);
		await compose("");
		await wait(30);
		await compose("中文", 0);
		await both("One 中文 three.\n\nFour.\n");
		undo.undo();
		await both("One two three.\n\nFour.\n");
		expect(undo.undoStack).toHaveLength(0);
	});

	it("is cancelled at every cursor, and shows what others wrote meanwhile", async () => {
		const { begin, show, end, remote, both, undo, model, editor } = await openSource("One two three four.\n");
		const { monaco } = await import("../src/nodes/monaco/setup");
		editor.setSelections([new monaco.Selection(1, 5, 1, 8), new monaco.Selection(1, 19, 1, 15)]);
		begin();
		show("zhong");
		expect(model.getValue()).toBe("One zhong three zhong.\n");
		await remote("One", "Now one");
		await remote("two", "t KEPT wo");
		end("");
		await wait(30);
		await both("Now one t KEPT wo three four.\n");
		expect(model.getValue()).toBe("Now one t KEPT wo three four.\n");
		expect(editor.getSelections()?.map((each) => model.getValueInRange(each))).toEqual(["t KEPT wo", "four"]);
		expect(editor.getSelections()?.map((each) => each.getDirection())).toEqual([0, 1]);
		expect(undo.undoStack).toHaveLength(0);
	});

	it("does not bring back what others deleted meanwhile, and selects the rest", async () => {
		for (const [gone, rest, kept] of [
			["two three ", "One four.\n", ""],
			["two ", "One three four.\n", "three "],
			["wo thr", "One tee four.\n", "tee "],
		]) {
			const { caret, begin, show, end, remote, both, undo, model, editor } = await openSource("One two three four.\n");
			caret(4, 14);
			begin();
			show("zhong");
			await remote(gone, "");
			end("");
			await wait(30);
			await both(rest);
			expect(model.getValue()).toBe(rest);
			const selection = editor.getSelection();
			expect(selection?.startColumn).toBe(5);
			expect(selection && model.getValueInRange(selection)).toBe(kept);
			expect(undo.undoStack).toHaveLength(0);
		}
	});

	it("counts a commit that equals the selection as a result", async () => {
		const { caret, compose, editor, head, text } = await openSource("One two three.\n");
		caret(4, 7);
		await compose("two", 0);
		await wait(30);
		expect(text()).toBe("One two three.\n");
		expect(editor.getSelection()?.isEmpty()).toBe(true);
		expect(head()).toBe(7);
	});

	it("keeps the anchors of comments where they were", async () => {
		const { caret, compose, session, both } = await openSource("One two three.\n");
		const anchor = createTextAnchor(session.doc, 8, 13);
		caret(4, 7);
		await compose("中文");
		await both("One 中文 three.\n");
		expect(resolveAnchorRange(session.doc, anchor)).toEqual({ from: 7, to: 12 });
	});

	it("keeps what others write inside the replaced text", async () => {
		const { caret, begin, show, end, remote, both, undo, head } = await openSource("One two three four.\n");
		caret(4, 13);
		begin();
		show("zhong");
		await remote("two", "two KEPT");
		end("中文");
		await both("One 中文 KEPT four.\n");
		expect(head()).toBe(6);
		undo.undo();
		await both("One two KEPT three four.\n");
	});

	it("does not tell the shell of unfinished letters, and does not undo", async () => {
		const { caret, begin, show, end, both, shell, session, text } = await openSource("One two.\n");
		caret(4, 7);
		shell.setSelection.mockClear();
		begin();
		show("zhong");
		await wait(50);
		undoStep(session, "undo");
		expect(text()).toBe("One two.\n");
		expect(shell.setSelection).not.toHaveBeenCalled();
		end("中文");
		await both("One 中文.\n");
		expect(shell.setSelection).toHaveBeenLastCalledWith(null);
	});
});
