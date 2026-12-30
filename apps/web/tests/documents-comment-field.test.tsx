/** What a field for comments does with a text that is not taken. */
import type { DocumentSession } from "@pika/documents";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftCommentField, postDraft, postQuestion } from "../src/documents/DraftNote";
import { createMemoryDraftBook, type Draft, type DraftTarget } from "../src/documents/drafts";

afterEach(cleanup);
const anchor = { kind: "text", data: {}, quote: "words", label: "Paragraph" };
const agent = { sessionId: "s", name: "Atlas" };
const closed = () => {
	throw new Error("This document is closed");
};
/** Refuses every comment, as a session does from the moment the server refused the document. */
const session = {
	createThread: closed,
	reply: closed,
	editMessage: closed,
	sendThreads: closed,
	stored: async () => {},
} as unknown as DocumentSession;
const targets: DraftTarget[] = [
	{ kind: "new", anchor },
	{ kind: "reply", threadId: "t", anchor },
	{ kind: "edit", threadId: "t", messageId: "m", anchor, prefilled: "Before" },
	{ kind: "ask", proposalId: "p", agent, anchor },
];

function mount(target: DraftTarget, onPost: (draft: Draft, write: { id: string; replaces?: string }) => void) {
	const drafts = createMemoryDraftBook();
	const view = render(
		<DraftCommentField
			drafts={drafts}
			target={target}
			label="Words"
			placeholder=""
			submitLabel="Post"
			onPost={(draft, write) => onPost(draft, write)}
		/>,
	);
	const field = () => view.container.querySelector("textarea")!;
	fireEvent.change(field(), { target: { value: "Not lost" } });
	const post = () => fireEvent.keyDown(field(), { key: "Enter" });
	return {
		drafts,
		field,
		post,
		alert: () => view.container.querySelector("[role=alert]")?.textContent,
		texts: () => drafts.all.get().map(({ text }) => text),
	};
}

describe("a text that the session does not take", () => {
	it.each(targets)("stays in the field and on the device, with the reason: $kind", (target) => {
		const notify = vi.fn();
		let done = false;
		const t = mount(target, (draft, write) => {
			if (draft.kind === "ask") postQuestion(session, draft, notify, write);
			else postDraft(session, draft, write);
			// What follows closes the field.
			done = true;
		});
		t.post();
		expect([t.field().value, t.texts(), done]).toEqual(["Not lost", ["Not lost"], false]);
		expect(t.alert()).toContain("This document is closed");
		// The reason is about the text as it was sent.
		fireEvent.change(t.field(), { target: { value: "Not lost." } });
		expect(t.alert()).toBeUndefined();
	});
	it("leaves both when it is taken", async () => {
		const createThread = vi.fn((_anchor, _text, ids?: { id?: string; replaces?: string }) => {
			if (ids?.id) {
				void t.drafts.holder
					.write({
						put: [{ id: ids.id, kind: "command", state: "pending", words: "Not lost", data: {} }],
						...(ids.replaces && { remove: [{ id: ids.replaces, into: ids.id }] }),
					})
					.catch(() => {});
			}
		});
		const t = mount(targets[0]!, (draft, write) => postDraft({ ...session, createThread } as unknown as DocumentSession, draft, write));
		t.post();
		expect([t.field().value, t.texts()]).toEqual(["", []]);
		expect(createThread).toHaveBeenCalledOnce();
		expect(createThread).toHaveBeenCalledWith(anchor, "Not lost", expect.objectContaining({ id: expect.any(String) }));
	});
});
