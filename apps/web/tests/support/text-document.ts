/** A text document open in this window and in another one, for tests of the editors. */
import { sourceOf, textModule, writeSource } from "@pika/docs-text";
import { createMemoryDocuments } from "@pika/documents/memory";
import { cleanup as unmount } from "@testing-library/react";
import { EditorState, Selection, TextSelection } from "prosemirror-state";
import { tableEditing } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { afterEach, expect, vi } from "vitest";
import { RichBinding } from "../../src/documents/modes/text/binding";
import { markdownRules } from "../../src/documents/modes/text/rules";
import { undoOf } from "../../src/documents/modes/text/state";

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the time in which the undo manager joins edits to one step. */
export const PAUSE = 650;
export const cleanup: (() => void)[] = [];
afterEach(() => {
	unmount();
	for (const run of cleanup.splice(0).reverse()) run();
});

/** A document in this window and in another one, whose text is recorded at every update. */
export async function openTwice(source: string) {
	const memory = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc_1", type: "text", title: "T", source }] });
	const session = memory.client.open("doc_1");
	const other = memory.addClient().client.open("doc_1");
	cleanup.push(
		() => session.close(),
		() => other.close(),
	);
	await vi.waitFor(() => {
		for (const each of [session, other]) if (each.connection.get().state !== "live") throw new Error("not live");
	});
	const seen: string[] = [];
	const local: string[] = [];
	other.doc.on("update", () => seen.push(sourceOf(other.doc).toString()));
	session.doc.on("update", () => local.push(sourceOf(session.doc).toString()));
	const remote = async (from: string, to: string) => {
		const at = sourceOf(other.doc).toString().indexOf(from);
		if (at < 0) throw new Error(`no ${from}`);
		other.doc.transact(() => writeSource(other.doc, at, at + from.length, to), other.localOrigin);
		await vi.waitFor(() => expect(sourceOf(session.doc).toString()).toBe(sourceOf(other.doc).toString()));
	};
	const text = () => sourceOf(session.doc).toString();
	/** Both windows hold this text. */
	const both = (expected: string) => vi.waitFor(() => expect([text(), sourceOf(other.doc).toString()]).toEqual([expected, expected]));
	return { session, other, seen, local, remote, text, both, agent: memory.agent };
}

export async function openRich(source: string) {
	const two = await openTwice(source);
	const { session } = two;
	const errors: unknown[] = [];
	const undo = undoOf(session);
	const binding = new RichBinding(session, (error) => errors.push(error));
	const place = document.body.appendChild(document.createElement("div"));
	const view: EditorView = new EditorView(place, {
		state: EditorState.create({ doc: binding.rich.doc, plugins: [markdownRules(), tableEditing()] }),
		dispatchTransaction: (tr) => binding.dispatch(view, tr),
	});
	let detached = false;
	const detachOnce = binding.attach(view);
	const detach = () => {
		if (!detached) detachOnce();
		detached = true;
	};
	cleanup.push(() => {
		detach();
		view.destroy();
		place.remove();
	});
	const find = (needle: string) => {
		let found = -1;
		view.state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
		});
		if (found < 0) throw new Error(`no ${needle} in ${view.state.doc}`);
		return found;
	};
	const select = (from: number, to = from) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
	const fire = (type: string, data = "") => view.dom.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
	let shown = 0;
	const begin = () => {
		fire("compositionstart");
		shown = 0;
	};
	const show = (letters: string) => {
		const { from, to } = view.state.selection;
		const start = shown > 0 ? to - shown : from;
		const { tr } = view.state;
		if (letters || shown > 0 || from !== to) {
			tr.insertText(letters, start, to);
			// Behind the letters, also where a selected picture was.
			tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(to)), -1));
		}
		view.dispatch(tr);
		shown = letters.length;
	};
	const end = (data: string) => {
		show(data);
		fire("compositionend", data);
	};
	/** Letters, a look at the candidates, and the choice. */
	const compose = async (result: string, pause = PAUSE) => {
		begin();
		for (const letters of ["zh", "zhong", "zhong wen"]) show(letters);
		await wait(pause);
		end(result);
	};
	/** Letters, then Escape or Backspace: the input method ends with nothing. */
	const cancel = async (by: "Escape" | "Backspace" = "Escape", pause = 0) => {
		begin();
		for (const letters of by === "Escape" ? ["zh", "zhong"] : ["zh", "z"]) {
			fire("compositionupdate", letters);
			show(letters);
		}
		await wait(pause);
		view.dom.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: by, keyCode: 229, isComposing: true }));
		fire("compositionupdate", "");
		end("");
	};
	const caretBehind = () => view.state.doc.textBetween(Math.max(0, view.state.selection.head - 2), view.state.selection.head);
	return { ...two, view, binding, undo, errors, detach, find, select, begin, show, end, compose, cancel, caretBehind };
}
export const SHELL = {
	readOnly: false,
	threads: [],
	changes: [],
	pending: [],
	activeChange: null,
	showHistory() {},
	bind: () => () => {},
	setSelection() {},
	notify() {},
	layoutChanged() {},
	activateThread() {},
	activateChange() {},
};
export const noLetters = (states: string[]) => {
	for (const state of states) expect(state).not.toMatch(/zh/);
};
