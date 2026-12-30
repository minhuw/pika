// @vitest-environment jsdom
/** A comment stays on its words when the owner or an agent replaces them, and after undo and redo, in every window. */
import { createTextAnchor, resolveAnchorRange, sourceOf, textModule } from "@pika/docs-text";
import { type AgentRef, anchorsOf, type DocumentSession } from "@pika/documents";
import { render } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { undoOf } from "../src/documents/modes/text/state";
import { openRich, openTwice, SHELL } from "./support/text-document";

const ADA: AgentRef = { sessionId: "s-ada", name: "Ada" };
const SOURCE = "Please [Join Friday] at noon.\n";

/** The text with brackets around what the first comment marks. */
function marked(session: DocumentSession): string {
	const text = sourceOf(session.doc).toString();
	const thread = session.threads.get()[0];
	const range = thread && resolveAnchorRange(session.doc, thread.anchor);
	return range ? `${text.slice(0, range.from)}[${text.slice(range.from, range.to)}]${text.slice(range.to)}` : text;
}

function comment(session: DocumentSession, words: string) {
	const at = sourceOf(session.doc).toString().indexOf(words);
	if (at < 0) throw new Error(`no ${words}`);
	return session.createThread(createTextAnchor(session.doc, at, at + words.length), "Why?");
}

type Two = Awaited<ReturnType<typeof openTwice>>;
/** Both windows show the comment on these words. */
const shows = ({ session, other }: Two, expected: string) =>
	vi.waitFor(() => expect([marked(session), marked(other)]).toEqual([expected, expected]));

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

/** Opens a document with one comment on the words in brackets. `over` types over words in the view. */
async function open(view: "rich" | "source", source = SOURCE) {
	const words = /\[([^\]]*)\]/.exec(source)![1]!;
	const plain = source.replace(/[[\]]/g, "");
	if (view === "rich") {
		const rich = await openRich(plain);
		comment(rich.session, words);
		await shows(rich, source);
		const over = (old: string, next: string) => {
			const at = rich.find(old);
			rich.select(at, at + old.length);
			for (const letter of next) rich.view.dispatch(rich.view.state.tr.insertText(letter));
		};
		const paste = (old: string, next: string) => {
			const at = rich.find(old);
			rich.view.dispatch(rich.view.state.tr.insertText(next, at, at + old.length));
		};
		return { ...rich, over, paste };
	}
	const two = await openTwice(plain);
	comment(two.session, words);
	await shows(two, source);
	const { default: SourceView } = await import("../src/documents/modes/text/SourceView");
	const { monaco } = await import("../src/nodes/monaco/setup");
	const known = new Set(monaco.editor.getEditors());
	render(<SourceView session={two.session} shell={SHELL as never} />);
	const editor = monaco.editor.getEditors().find((each) => !known.has(each))!;
	const model = editor.getModel()!;
	const select = (old: string) => {
		const at = model.getValue().indexOf(old);
		if (at < 0) throw new Error(`no ${old}`);
		editor.setSelection(monaco.Range.fromPositions(model.getPositionAt(at), model.getPositionAt(at + old.length)));
	};
	const over = (old: string, next: string) => {
		select(old);
		for (const letter of next) editor.trigger("keyboard", "type", { text: letter });
	};
	const paste = (old: string, next: string) => {
		select(old);
		editor.trigger("keyboard", "paste", { text: next });
	};
	return { ...two, undo: undoOf(two.session), over, paste };
}

for (const view of ["rich", "source"] as const) {
	describe(`a comment in the ${view} view`, () => {
		for (const [what, old, next, expected] of [
			["its end", "Friday", "tomorrow", "Please [Join tomorrow] at noon.\n"],
			["its beginning", "Join", "Meet", "Please [Meet Friday] at noon.\n"],
			["all of its words", "Join Friday", "Come over", "Please [Come over] at noon.\n"],
		] as const) {
			it(`has the new words when ${what} is replaced at once, and undo and redo take it along`, async () => {
				const doc = await open(view);
				doc.paste(old, next);
				await shows(doc, expected);
				for (let i = 0; i < 3; i++) {
					doc.undo.undo();
					await shows(doc, SOURCE);
					doc.undo.redo();
					await shows(doc, expected);
				}
				expect([doc.undo.undoStack.length, doc.undo.redoStack.length]).toEqual([1, 0]);
			});
		}

		it("is as before after typing over its end or its beginning, letter by letter, and one undo", async () => {
			const doc = await open(view);
			for (const [old, next] of [
				["Friday", "Monday"],
				["Join", "Meet"],
			] as const) {
				doc.over(old, next);
				await vi.waitFor(() => expect(sourceOf(doc.other.doc).toString()).toBe(SOURCE.replace(/[[\]]/g, "").replace(old, next)));
				if (old === "Join") await shows(doc, "Please [Meet Friday] at noon.\n");
				expect(doc.undo.undoStack).toHaveLength(1);
				doc.undo.undo();
				await shows(doc, SOURCE);
				doc.undo.stopCapturing();
			}
		});
	});
}

describe("undo and comments", () => {
	it("neither removes nor brings back what was done to comments between two edits", async () => {
		const doc = await open("rich");
		const first = doc.session.threads.get()[0]!;
		doc.paste("Friday", "tomorrow");
		doc.session.reply(first.id, "Because.");
		const second = comment(doc.session, "noon");
		doc.session.resolve(first.id);
		await doc.session.flush();
		const state = () =>
			doc.session.threads.get().map(({ id, status, messages }) => ({ id, status, messages: messages.map((message) => message.text) }));
		const before = state();
		expect(before).toHaveLength(2);
		doc.paste("Please", "Now");
		// Both edits are one step.
		doc.undo.undo();
		await shows(doc, SOURCE);
		expect(state()).toEqual(before);
		const place = resolveAnchorRange(doc.other.doc, anchorsOf(doc.other.doc).get(`thread:${second.id}`)!)!;
		expect(sourceOf(doc.other.doc).toString().slice(place.from, place.to)).toBe("noon");
		doc.undo.redo();
		await shows(doc, "Now [Join tomorrow] at noon.\n");
		expect(state()).toEqual(before);
		expect([...anchorsOf(doc.session.doc).keys()].sort()).toEqual([`thread:${first.id}`, `thread:${second.id}`].sort());
	});

	it("does not write the place of a comment that was deleted since", async () => {
		const doc = await open("rich");
		const { id } = doc.session.threads.get()[0]!;
		doc.paste("Friday", "tomorrow");
		doc.session.deleteThread(id);
		await doc.session.flush();
		await vi.waitFor(() => expect(anchorsOf(doc.session.doc).size).toBe(0));
		for (const step of ["undo", "redo", "undo"] as const) {
			doc.undo[step]();
			await doc.both(step === "undo" ? "Please Join Friday at noon.\n" : "Please Join tomorrow at noon.\n");
			await vi.waitFor(() => expect([anchorsOf(doc.session.doc).size, anchorsOf(doc.other.doc).size]).toEqual([0, 0]));
		}
	});

	it("keeps a comment on words that were deleted and brought back, through undo and redo", async () => {
		const doc = await open("rich");
		doc.paste(" Join Friday at", "");
		await doc.both("Please noon.\n");
		for (let i = 0; i < 2; i++) {
			doc.undo.undo();
			await shows(doc, SOURCE);
			const { id } = doc.session.threads.get()[0]!;
			doc.undo.redo();
			await doc.both("Please noon.\n");
			expect(anchorsOf(doc.session.doc).has(`thread:${id}`)).toBe(true);
		}
		doc.undo.undo();
		await shows(doc, SOURCE);
	});

	it("leaves what others wrote, and where they moved the comment to", async () => {
		const doc = await open("rich");
		doc.paste("Friday", "tomorrow");
		await shows(doc, "Please [Join tomorrow] at noon.\n");
		await doc.remote("Join", "Come");
		await doc.remote("noon", "one");
		await shows(doc, "Please [Come tomorrow] at one.\n");
		doc.undo.undo();
		await doc.both("Please Come Friday at one.\n");
		expect(doc.session.threads.get()).toHaveLength(1);
		expect(marked(doc.other)).toMatch(/\[Come /);
		expect(marked(doc.session)).toBe(marked(doc.other));
		expect(doc.undo.undoStack).toHaveLength(0);
	});

	it("does not undo an agent's change of the marked words", async () => {
		const doc = await open("rich");
		const [, address] = /^@(\S+) ~/m.exec(textModule.read(doc.session.doc, { maxBytes: 10_000 }).content)!;
		doc.agent(ADA).edit("doc_1", [{ op: "replace_text", address: address!, expected: "Friday", content: "tomorrow" }]);
		await shows(doc, "Please [Join tomorrow] at noon.\n");
		expect(doc.undo.undoStack).toHaveLength(0);
	});
});
