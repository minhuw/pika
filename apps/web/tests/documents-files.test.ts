// @vitest-environment jsdom
/** A file in the document editor: one buffer with the code view, and the changes of others as changes of a document. */
import { resolveAnchorRange, sourceOf } from "@pika/docs-text";
import { hunks } from "@pika/docs-text/merge";
import type { DocumentSession } from "@pika/documents";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { FileChanges } from "../src/documents/files/changes";
import { createFileSession } from "../src/documents/files/session";
import { undoOf } from "../src/documents/modes/text/state";
import type { NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { afterOtherEdit } from "../src/nodes/document-text";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";

const TEXT = "# Plan\n\nThe quick fox jumps over the lazy dog. It was a sunny day.\n\n- one item\n- two items\n\nLast words.\n";

function changesOf(before: string, after: string) {
	const doc = new Y.Doc();
	sourceOf(doc).insert(0, after);
	const found = new FileChanges().of(doc, afterOtherEdit(before, [], hunks(before, after), 5));
	return found.map(({ change }) => {
		const range = change.anchors[0] && resolveAnchorRange(doc, change.anchors[0]);
		const [edit] = change.edits!;
		return {
			kind: edit!.kind,
			before: edit!.before?.text,
			after: edit!.after?.text,
			at: range ? after.slice(range.from, range.to) : undefined,
			label: edit!.label,
		};
	});
}

describe("changes of a file", () => {
	it("tells the sentence that a word was changed in", () => {
		expect(changesOf(TEXT, TEXT.replace("sunny", "rainy"))).toEqual([
			{ kind: "replaced", before: "It was a sunny day.", after: "It was a rainy day.", at: "rainy", label: "Plan · Paragraph" },
		]);
	});
	it("makes one change of two edits in one paragraph, and two of two list items", () => {
		expect(changesOf(TEXT, TEXT.replace("sunny", "rainy").replace("quick", "slow"))).toHaveLength(1);
		expect(changesOf(TEXT, TEXT.replace("one item", "1 item").replace("two items", "2 items")).map((each) => each.after)).toEqual([
			"1 item",
			"2 items",
		]);
	});
	it("tells words that were taken out", () => {
		expect(changesOf(TEXT, TEXT.replace(" over the lazy dog", ""))).toMatchObject([
			{ kind: "replaced", before: "The quick fox jumps over the lazy dog.", after: "The quick fox jumps." },
		]);
	});
	it("tells new and deleted paragraphs", () => {
		expect(changesOf(TEXT, TEXT.replace("Last words.", "New one.\n\nLast words."))).toMatchObject([
			{ kind: "inserted", after: "New one.", at: "New one." },
		]);
		expect(changesOf(TEXT, `${TEXT}\nAt the end.\n`)).toMatchObject([{ kind: "inserted", after: "At the end." }]);
		expect(changesOf(TEXT, TEXT.replace("Last words.\n", ""))).toMatchObject([
			{ kind: "deleted", before: "Last words.", label: "Plan · Paragraph" },
		]);
	});
	it("tells that everything went, and that all of it is new", () => {
		expect(changesOf("Only.\n", "")).toMatchObject([{ kind: "deleted", before: "Only." }]);
		expect(changesOf("", "Only.\n")).toMatchObject([{ kind: "inserted", after: "Only." }]);
	});
	it("says that the words stayed only where they did", () => {
		const summaries = (before: string, after: string) => {
			const doc = new Y.Doc();
			sourceOf(doc).insert(0, after);
			return new FileChanges().of(doc, afterOtherEdit(before, [], hunks(before, after), 5)).map(({ change }) => change.summary);
		};
		expect(summaries(TEXT, TEXT.replace("sunny", "rainy"))).toEqual(["Replaced 1 word"]);
		expect(summaries(TEXT, TEXT.replace("Last words.", "New one.\n\nLast words."))).toEqual(["Added 2 words"]);
		expect(summaries(TEXT, TEXT.replace("Last words.\n", ""))).toEqual(["Deleted 2 words"]);
		expect(summaries(TEXT, TEXT.replace("sunny", "**sunny**"))).toEqual(["Changed the Markdown, not the words"]);
	});
	it("cuts long texts and joins what is too much to show", () => {
		const long = `${"word ".repeat(2_000)}\n`;
		expect(changesOf("", long)[0]!.after).toHaveLength(2_000);
		const many = Array.from({ length: 400 }, (_, i) => `Paragraph ${i}.\n\n`).join("");
		const doc = new Y.Doc();
		const after = many.replace(/Paragraph/g, "Part");
		sourceOf(doc).insert(0, after);
		const found = new FileChanges().of(doc, afterOtherEdit(many, [], hunks(many, after), 5));
		expect(found).toHaveLength(200);
		expect(new Set(found.flatMap((each) => each.marks)).size).toBe(400);
	});
});

describe("a session on a file", () => {
	const PATH = "/r/plan.md";
	const KEY = `file:${PATH}`;
	let disk = "";
	let branch = "main";
	let listener: (event: NodeEvent) => void = () => {};
	let store: EditorStore;
	let session: DocumentSession;
	const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
	const external = async (next: string) => {
		disk = next;
		listener({ type: "fs.changed", watch: "w", path: PATH, kind: "change" });
		await settle();
	};
	const tab = () => store.tab(KEY) as FileTab;
	const shown = () => sourceOf(session.doc).toString();
	const own = (from: string, to: string) => {
		const text = sourceOf(session.doc);
		const at = text.toString().indexOf(from);
		session.doc.transact(() => {
			text.delete(at, from.length);
			text.insert(at, to);
		}, session.localOrigin);
	};
	beforeEach(async () => {
		disk = TEXT.replace(/\n/g, "\r\n");
		branch = "main";
		store = new EditorStore();
		await store.setFiles(
			new NodeFiles({
				request: async <K extends RequestType>(type: K, params: Requests[K]) => {
					if (type === "fs.write") disk = (params as Requests["fs.write"]).data;
					const answer = {
						"fs.read": { encoding: "utf8", data: disk, stat: { size: disk.length, mtimeMs: 1, hash: disk } },
						"fs.write": { stat: { size: 1, mtimeMs: 1, hash: disk } },
						"fs.watch": { watch: "w" },
						"git.status": { top: "/r", branch, entries: [], truncated: false },
					}[type as string];
					return (answer ?? {}) as Results[K];
				},
				onEvent: (next) => {
					listener = next;
					return () => {};
				},
			}),
		);
		await store.open(PATH);
		store.openDocument(KEY);
		session = createFileSession(store, tab());
	});
	afterEach(() => {
		session.close();
		store.dispose();
	});

	it("shares one buffer with the code view", async () => {
		expect(shown()).toBe(TEXT);
		own("sunny", "rainy");
		expect((tab().body as { text: string }).text).toBe(TEXT.replace("sunny", "rainy").replace(/\n/g, "\r\n"));
		store.edit(KEY, (tab().body as { text: string }).text.replace("Last", "Final"));
		expect(shown()).toBe(TEXT.replace("sunny", "rainy").replace("Last", "Final"));
		expect(session.changes.get()).toEqual([]);
	});

	it("brings distant changes one by one, and undo leaves them alone", async () => {
		undoOf(session);
		own("sunny", "rainy");
		await store.save(KEY);
		let transactions = 0;
		session.doc.on("afterTransaction", () => transactions++);
		await external(disk.replace("quick", "slow").replace("Last", "Final"));
		expect(shown()).toBe(TEXT.replace("sunny", "rainy").replace("quick", "slow").replace("Last", "Final"));
		expect(transactions).toBe(2);
		expect(session.changes.get()).toHaveLength(2);
		undoOf(session).undo();
		expect(shown()).toBe(TEXT.replace("quick", "slow").replace("Last", "Final"));
		undoOf(session).undo();
		expect(shown()).toBe(TEXT.replace("quick", "slow").replace("Last", "Final"));
	});

	describe("undo of what the owner chose in the bar or beside a change", () => {
		/** Typed over "lazy", while others changed the same word and another place. */
		const conflict = async () => {
			undoOf(session);
			own("lazy", "sleepy");
			disk = TEXT.replace("lazy", "tired").replace("one item", "1 item").replace(/\n/g, "\r\n");
			listener({ type: "fs.changed", watch: "w", path: PATH, kind: "change" });
			await settle(700);
			expect(tab().disk?.kind).toBe("changed");
		};
		const saved = async (want: string) => {
			await settle(1_300);
			expect(shown()).toBe(want);
			expect(disk).toBe(want.replace(/\n/g, "\r\n"));
		};
		const MINE = TEXT.replace("lazy", "sleepy");

		it("takes back 'Use the file's' in one plain step, and redo restores the file's words", async () => {
			await conflict();
			const theirs = TEXT.replace("lazy", "tired").replace("one item", "1 item");
			await store.reload(KEY);
			expect(shown()).toBe(theirs);
			undoOf(session).undo();
			await saved(MINE.replace("one item", "1 item"));
			expect(tab().disk).toBeUndefined();
			undoOf(session).redo();
			await saved(theirs);
		}, 15_000);

		it("takes only the owner's word back after 'Use mine'", async () => {
			await conflict();
			await store.overwrite(KEY);
			expect(shown()).toBe(MINE.replace("one item", "1 item"));
			undoOf(session).undo();
			await saved(TEXT.replace("lazy", "tired").replace("one item", "1 item"));
		}, 15_000);

		it("keeps the change of others marked after 'Use mine' on another branch, undo, and redo", async () => {
			undoOf(session);
			own("Last words.", "Last words. My own.");
			branch = "fix";
			disk = TEXT.replace("lazy", "AGENT").replace(/\n/g, "\r\n");
			listener({ type: "fs.changed", watch: "w", path: PATH, kind: "change" });
			await settle(900);
			expect(tab().disk).toMatchObject({ why: "branch", branch: "fix" });
			const both = shown().replace("lazy", "AGENT");
			await store.overwrite(KEY);
			await saved(both);
			const marked = () => tab().document!.marks.map(({ old, from, to }) => [old, shown().slice(from, to)]);
			expect(marked()).toEqual([["lazy", "AGENT"]]);
			undoOf(session).undo();
			await saved(TEXT.replace("lazy", "AGENT"));
			expect(marked()).toEqual([["lazy", "AGENT"]]);
			undoOf(session).redo();
			await saved(both);
			expect(marked()).toEqual([["lazy", "AGENT"]]);
		}, 20_000);

		it("takes back Revert alone, not what was typed before it, and brings the change back as one", async () => {
			undoOf(session);
			own("sunny", "rainy");
			await store.save(KEY);
			await external(disk.replace("quick", "slow").replace("Last", "Final"));
			const before = shown();
			const [first] = session.changes.get();
			await session.revertChange(first!.id);
			expect(shown()).toBe(before.replace("slow", "quick"));
			undoOf(session).undo();
			expect(shown()).toBe(before);
			expect(session.changes.get()).toHaveLength(2);
			await saved(before);
			undoOf(session).undo();
			await saved(before.replace("rainy", "sunny"));
		}, 15_000);

		it("does not join the next letters to it", async () => {
			await conflict();
			await store.reload(KEY);
			own("Last", "Lasting");
			undoOf(session).undo();
			expect(shown()).toBe(TEXT.replace("lazy", "tired").replace("one item", "1 item"));
			undoOf(session).undo();
			expect(shown()).toBe(MINE.replace("one item", "1 item"));
		});

		it("keeps the line ends that the file has now", async () => {
			const mixed = "\uFEFFone here\r\ntwo here\nthree here\r\n";
			await external(mixed);
			undoOf(session);
			own("two", "2");
			disk = "one here\r\ntwice here\nthree here\n";
			listener({ type: "fs.changed", watch: "w", path: PATH, kind: "change" });
			await settle(700);
			await store.reload(KEY);
			undoOf(session).undo();
			expect((tab().body as { text: string }).text).toBe("one here\r\n2 here\nthree here\n");
			await settle(1_300);
			expect(disk).toBe("one here\r\n2 here\nthree here\n");
		});
	});

	it.each([
		["typed over a word that others then changed", "lazy", "sleepy", "sleepy", "tired"],
		["finished a word that others then changed", "lazy", "lazybones", "lazybones", "tired"],
		["shortened a word that others then changed", "sunny", "sun", "sun", "hot"],
		["typed a sentence that others then wrote a word into", "Last words.", "Last words. My own sentence.", "own", "very own"],
	])("does not mix words on undo when the owner %s", async (_name, from, to, theirs, now) => {
		undoOf(session);
		own("quick", "slow");
		undoOf(session).stopCapturing();
		own(from, to);
		await store.save(KEY);
		await external(disk.replace(theirs, now));
		const both = shown();
		expect(both).toContain(now);
		undoOf(session).undo();
		// The step that others wrote over cannot be taken back; the one before it can.
		expect(shown()).toBe(both.replace("slow", "quick"));
	});

	it("keeps the line ends that a formatter wrote after Revert, on undo and redo", async () => {
		await external(TEXT);
		undoOf(session);
		await external(TEXT.replace("lazy", "quick"));
		await session.revertChange(session.changes.get()[0]!.id);
		await settle(300);
		expect(disk).toBe(TEXT);
		await external(TEXT.replace(/\n/g, "\r\n"));
		undoOf(session).undo();
		await settle(1_300);
		expect(disk).toBe(TEXT.replace("lazy", "quick").replace(/\n/g, "\r\n"));
		undoOf(session).redo();
		await settle(1_300);
		expect(disk).toBe(TEXT.replace(/\n/g, "\r\n"));
	}, 15_000);

	it("gives up a redo whose place others wrote over: Yjs would put it beside their word", async () => {
		const redone = async (keep: boolean) => {
			const undo = undoOf(session);
			own("lazy", "a long new phrase");
			undo.undo();
			await settle(300);
			const steps = [...undo.redoStack];
			await external(disk.replace("lazy", "tired"));
			if (keep) undo.redoStack.push(...steps);
			undo.redo();
			return shown();
		};
		expect(await redone(false)).toBe(TEXT.replace("lazy", "tired"));
		await external(TEXT.replace(/\n/g, "\r\n"));
		expect(await redone(true)).toMatch(/a long new phrasetired|tireda long new phrase/);
	});

	it("still undoes typing beside words that others changed", async () => {
		undoOf(session);
		own("sunny", "sunny and warm");
		await store.save(KEY);
		await external(disk.replace("day", "week"));
		undoOf(session).undo();
		expect(shown()).toBe(TEXT.replace("day", "week"));
	});

	it("keeps one change and undoes the other", async () => {
		await external(disk.replace("quick", "slow").replace("Last", "Final"));
		const [first, second] = session.changes.get();
		session.keepChange(first!.id);
		expect(await session.revertChange(second!.id)).toEqual({ ok: true });
		expect(session.changes.get()).toEqual([]);
		expect(shown()).toBe(TEXT.replace("quick", "slow"));
		await settle(300);
		expect(disk).toBe(TEXT.replace("quick", "slow").replace(/\n/g, "\r\n"));
	});
});
