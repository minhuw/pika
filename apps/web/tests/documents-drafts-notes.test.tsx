/** The marks of texts that were not posted, in the narrow margin of a source editor, which belongs to the file that is shown. */
import { createStore, type DocAnchor, type DocumentSession, type Thread } from "@pika/documents";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createMemoryDraftBook, type DraftTarget } from "../src/documents/drafts";
import type { DocumentAgents } from "../src/documents/host";
import { Notes, type NotesProps } from "../src/documents/Notes";

const at = (file: string, line: number): DocAnchor => ({
	kind: "range",
	data: { file, line },
	quote: `words of ${file}`,
	label: `${file}, line ${line}`,
});
const thread = (id: string, anchor: DocAnchor): Thread => ({
	id,
	anchor,
	status: "open",
	createdAt: 1,
	messages: [{ id: `msg_${id}`, author: { kind: "owner" }, text: "Posted", createdAt: 1 }],
});
const AGENTS: DocumentAgents = { targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} };

beforeEach(() => {
	Element.prototype.scrollIntoView = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
			unobserve() {}
		},
	);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("a text for another file than the one that is shown", () => {
	const setup = () => {
		const host = document.createElement("div");
		document.body.append(host);
		const drafts = createMemoryDraftBook();
		const session = {
			doc: new Y.Doc(),
			summary: createStore(undefined),
			batches: createStore([]),
			reply: vi.fn(),
			stored: async () => {},
		} as unknown as DocumentSession;
		const onReveal = vi.fn();
		const show = (file: string, threads: readonly Thread[], places: readonly DocAnchor[]) => {
			const cards = drafts.all
				.get()
				.flatMap((draft) =>
					places.includes(draft.anchor) ? [{ item: { id: draft.id, anchor: draft.anchor, draft }, place: undefined, order: 1 }] : [],
				);
			const handle = {
				notesHost: host,
				notePlace: (anchor: DocAnchor) => ((anchor.data as { file: string }).file === file ? new DOMRect(0, 40, 10, 20) : "elsewhere"),
				rectOf: () => null,
				reveal: () => true,
				focus() {},
			} as unknown as NotesProps["handle"];
			return (
				<Notes
					handle={handle}
					threads={threads.map((item) => ({ item, place: undefined }))}
					drafts={drafts}
					draftCards={cards}
					wide={false}
					revision={0}
					session={session}
					agents={AGENTS}
					lastAgent={undefined}
					activeThread={null}
					readOnly={false}
					onThread={() => {}}
					onReveal={onReveal}
					notify={() => {}}
				/>
			);
		};
		const write = (target: DraftTarget, text: string) => drafts.field(target).write(text);
		const marks = () => [...host.querySelectorAll<HTMLElement>("[data-note-mark]")].map((mark) => mark.getAttribute("aria-label"));
		return { drafts, session, show, write, marks, onReveal, host };
	};

	it("still has a mark, for a new comment and for a reply, whose card names the file and leads there", async () => {
		const { show, write, marks, onReveal, session, host } = setup();
		const [place, other] = [at("chapter.typ", 3), thread("thr_1", at("notes.typ", 5))];
		write({ kind: "new", anchor: place }, "New one");
		write({ kind: "reply", threadId: other.id, anchor: other.anchor }, "My reply");
		render(show("main.typ", [other], [place]));
		expect(marks()).toEqual([
			expect.stringMatching(/^Comment on “words of chapter.typ”.*Not posted/),
			expect.stringMatching(/^Reply on “words of notes.typ”.*Not posted/),
		]);
		const open = async (index: number) => {
			await act(async () => void fireEvent.click(host.querySelectorAll("[data-note-mark]")[index]!));
			const card = document.querySelector<HTMLElement>("[data-document-draft]")!;
			return [card.querySelector("[data-note-heading]")!.textContent, card.querySelector("textarea")!.value];
		};
		expect(await open(0)).toEqual(["chapter.typ, line 3words of chapter.typ", "New one"]);
		expect(await open(1)).toEqual(["notes.typ, line 5words of notes.typ", "My reply"]);
		await act(async () => void fireEvent.click(document.querySelector("[data-document-draft] [data-note-heading] button")!));
		expect(onReveal).toHaveBeenCalledWith(other.anchor);
		await act(async () => void fireEvent.keyDown(document.querySelector("[data-document-draft] textarea")!, { key: "Enter" }));
		expect(session.reply).toHaveBeenCalledWith(
			"thr_1",
			"My reply",
			expect.any(String),
			expect.objectContaining({ id: expect.any(String) }),
		);
	});

	it("leaves other comments of another file out, and shows a reply once in its own file", () => {
		const { show, write, marks } = setup();
		const [with_, without] = [thread("thr_1", at("chapter.typ", 3)), thread("thr_2", at("chapter.typ", 9))];
		write({ kind: "reply", threadId: with_.id, anchor: with_.anchor }, "My reply");
		const view = render(show("main.typ", [with_, without], []));
		expect(marks()).toEqual([expect.stringContaining("Reply on “words of chapter.typ”")]);
		view.rerender(show("chapter.typ", [with_], []));
		expect(marks()).toEqual([expect.stringMatching(/^Comment by You.*Not posted/)]);
		// One that has a card of its own already, as under a comment that was sent meanwhile, is not shown twice.
		view.rerender(show("main.typ", [with_], [with_.anchor]));
		expect(marks()).toHaveLength(1);
	});
});
