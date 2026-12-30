/** Texts that were not posted, in the open document: what is there after it was left. */
import { type AgentRef, CLOSE_UNAUTHORIZED } from "@pika/documents";
import { createMemoryLocalStore, docAddress, type LocalStore } from "@pika/documents/browser";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { createMemoryDevice, type Device } from "@pika/outbox";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { DocumentAgents } from "../src/documents/host";
import type { ModeLoaders } from "../src/documents/registry";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { renderWithApi } from "./support/render";

const CLOUD: AgentRef = { sessionId: "c", name: "Cloud", conversationId: "c" };
const SOURCE = "The first line stays.\nThe second line will change.\nThe third line is long.";
const loaders: ModeLoaders = { text: async () => ({ default: sampleMode }) };
const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target));
};
const type = async (selector: string, value: string) => {
	const input = await el<HTMLTextAreaElement>(selector);
	await act(async () => void fireEvent.change(input, { target: { value } }));
	return input;
};
const press = (input: Element, key: string) => act(async () => void fireEvent.keyDown(input, { key }));

function Page({ backend }: { backend: MemoryDocuments }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	const [id, setId] = useState<string | undefined>("doc");
	const agents: DocumentAgents = {
		targets: [{ id: "conversation:c", label: "Cloud", ref: CLOUD }],
		missingAccess: () => undefined,
		activeId: "conversation:c",
		select: () => {},
		track: () => {},
		ask: () => {},
	};
	return (
		<WorkspaceShellProvider store={store}>
			<DocumentsWorkspace
				client={backend.client}
				loaders={loaders}
				darwinDesktop={false}
				column={COLUMN}
				activityRail={null}
				{...(id ? { documentId: id } : {})}
				onOpenDocument={setId}
				keysRef={{ current: {} }}
				agents={agents}
			/>
		</WorkspaceShellProvider>
	);
}
const memory = () =>
	createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: SOURCE }] });
function mount(backend = memory()) {
	renderWithApi(<Page backend={backend} />, (async () => new Response("{}")) as typeof fetch);
	return backend;
}
const leaveAndReturn = async () => {
	await click("[data-close-document]");
	await click("[data-open-document='doc']");
	await el("[data-document-canvas] textarea");
};
async function select(quote: string) {
	const area = await el<HTMLTextAreaElement>("[data-document-canvas] textarea");
	await waitFor(() => expect(area.value).toContain(quote));
	const from = area.value.indexOf(quote);
	await act(async () => {
		area.focus();
		area.setSelectionRange(from, from + quote.length);
		fireEvent.select(area);
	});
}
async function startComment(quote: string) {
	await select(quote);
	await click("[data-comment-selection]");
}
async function comment(quote: string, text: string) {
	await startComment(quote);
	await press(await type("[data-new-comment] textarea", text), "Enter");
	await el("[data-document-thread]");
}

beforeEach(() => {
	localStorage.clear();
	Element.prototype.scrollIntoView = () => {};
	vi.stubGlobal("innerWidth", 1_512);
	vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(1_200);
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
	vi.restoreAllMocks();
});

const page = () => document.body.textContent + [...document.querySelectorAll("textarea")].map(({ value }) => value).join("\n");

describe("a text that was not posted, after the document was left and opened again", () => {
	it("is in the document for a reply", async () => {
		mount();
		await comment("first line", "Posted");
		await type("[data-document-thread] textarea", "Reply not posted yet");
		await leaveAndReturn();
		await el("[data-document-thread]");
		await waitFor(() => expect(page()).toContain("Reply not posted yet"));
	});

	it("is in the document for a new comment, without selecting its words again", async () => {
		mount();
		await startComment("second line");
		await type("[data-new-comment] textarea", "New comment not posted yet");
		await leaveAndReturn();
		await waitFor(() => expect(page()).toContain("New comment not posted yet"));
	});

	it("is in the document for an edited comment", async () => {
		mount();
		await comment("first line", "Posted");
		await click("[data-edit-message]");
		await type("[aria-label='Edit comment'], [data-thread-message] textarea", "Edit not posted yet");
		await leaveAndReturn();
		await el("[data-document-thread]");
		await waitFor(() => expect(page()).toContain("Edit not posted yet"));
	});

	it("is in the document for a question about a proposal", async () => {
		const backend = mount();
		await el("[data-document-canvas] textarea");
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await act(async () => void backend.agent(CLOUD).edit("doc", [{ op: "replace", expected: "second", text: "next" }]));
		await click("[data-next-change]");
		await click("[data-ask-proposal]");
		await type(".surface-popover [data-comment-field] textarea", "Question not posted yet");
		await leaveAndReturn();
		await waitFor(() => expect(page()).toContain("Question not posted yet"));
	});
});

describe("the card of a text that was not posted", () => {
	const card = "[data-document-draft]";
	const textOf = async (selector: string) => (await el<HTMLTextAreaElement>(selector + " textarea")).value;

	it("stays in the card of its thread, closed and open, and posts once", async () => {
		const backend = mount();
		await comment("first line", "Posted");
		await type("[data-document-thread] textarea", "Later");
		await leaveAndReturn();
		const line = await el("[data-document-thread] [data-not-posted]");
		expect(line.textContent).toContain("Not posted: Later");
		await click("[data-continue-draft]");
		const field = await el<HTMLTextAreaElement>("[data-document-thread] textarea");
		expect([field.value, document.activeElement === field]).toEqual(["Later", true]);
		await press(field, "Enter");
		await waitFor(() =>
			expect(
				backend
					.authority("doc")
					.threads()[0]!
					.messages.map(({ text }) => text),
			).toEqual(["Posted", "Later"]),
		);
		expect(field.value).toBe("");
		expect(q("[data-not-posted]")).toBeNull();
		await leaveAndReturn();
		await el("[data-document-thread]");
		expect(q("[data-not-posted]")).toBeNull();
	});

	it("shows a cancelled new comment at its place at once, and posts it from there", async () => {
		const backend = mount();
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "Kept"), "Escape");
		expect(q("[data-new-comment]")).toBeNull();
		expect(await textOf(card)).toBe("Kept");
		// The field at the words and the card are never there together.
		await startComment("second line");
		expect(await textOf("[data-new-comment]")).toBe("Kept");
		expect(q(card)).toBeNull();
		await press(q("[data-new-comment] textarea")!, "Escape");
		await press(await type(card + " textarea", "Kept, and longer"), "Enter");
		await waitFor(() =>
			expect(
				backend
					.authority("doc")
					.threads()
					.map(({ messages }) => messages[0]!.text),
			).toEqual(["Kept, and longer"]),
		);
		expect(q(card)).toBeNull();
	});

	it("shows a cancelled question at once, though the pointer rests on the card of its proposal, and holds the cards otherwise", async () => {
		const backend = mount();
		await el("[data-document-canvas] textarea");
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		const propose = (expected: string, text: string) =>
			act(async () => void backend.agent(CLOUD).edit("doc", [{ op: "replace", expected, text }]));
		await propose("second", "next");
		await click("[data-next-change]");
		const cards = () => [...document.querySelectorAll<HTMLElement>("[data-note]")].map((note) => note.dataset.note!);
		const proposal = (await el("[data-ask-proposal]")).closest<HTMLElement>("[data-note-card]")!;
		const matches = proposal.matches.bind(proposal);
		let over = true;
		vi.spyOn(proposal, "matches").mockImplementation((selector) => (selector === ":hover" ? over : matches(selector)));
		const enter = () => act(async () => void fireEvent.pointerEnter(proposal));
		const frame = () => act(async () => void (await new Promise((done) => requestAnimationFrame(done))));
		await enter();
		await click("[data-ask-proposal]");
		await press(await type(".surface-popover textarea", "Why this word?"), "Escape");
		await frame();
		expect(await textOf("[data-document-draft='ask']")).toBe("Why this word?");
		// The pointer still rests there: a card that nobody asked for waits until it leaves.
		await enter();
		const before = cards();
		await propose("first", "top");
		await el("[data-document-change-count='2']");
		await frame();
		expect(cards()).toEqual(before);
		over = false;
		await act(async () => void fireEvent.pointerLeave(proposal));
		await waitFor(() => expect(cards()).toHaveLength(before.length + 1));
	});

	it("asks before it discards, and an Escape of an input method does nothing", async () => {
		mount();
		await startComment("second line");
		const input = await type("[data-new-comment] textarea", "Kept");
		await act(async () => void fireEvent.keyDown(input, { key: "Escape", isComposing: true, keyCode: 229 }));
		expect(q("[data-new-comment]")).not.toBeNull();
		await press(input, "Escape");
		await el(card);
		await click("[data-ask-discard]");
		expect(q(card)).not.toBeNull();
		await click("[data-discard-draft]");
		expect(q(card)).toBeNull();
	});

	it("says that the place is gone, and keeps the text to copy", async () => {
		const backend = mount();
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "About the second"), "Escape");
		await act(async () => void backend.agent(CLOUD).edit("doc", [{ op: "replace", expected: "The second line will change.\n", text: "" }]));
		await waitFor(() => expect(q(card + " [data-not-posted]")?.textContent).toContain("This place is no longer in the document."));
		expect(q(card + " [data-draft-text]")?.textContent).toBe("About the second");
		expect(q(card + " textarea")).toBeNull();
		expect(q(card + " [data-copy-draft]")).not.toBeNull();
	});

	it("keeps an edit that was cancelled, and shows it again in its field", async () => {
		const backend = mount();
		await comment("first line", "Posted");
		await click("[data-edit-message]");
		await press(await type("[data-thread-message] textarea", "Changed"), "Escape");
		expect((await el("[data-thread-message] [data-not-posted]")).textContent).toContain("Changed");
		expect(backend.authority("doc").threads()[0]!.messages[0]!.text).toBe("Posted");
		await click("[data-thread-message] [data-continue-draft]");
		const field = q<HTMLTextAreaElement>("[data-thread-message] textarea")!;
		expect(field.value).toBe("Changed");
		await press(field, "Enter");
		await waitFor(() => expect(backend.authority("doc").threads()[0]!.messages[0]!.text).toBe("Changed"));
		expect(q("[data-thread-message] [data-not-posted]")).toBeNull();
	});

	it("does not lose a reply whose comment was resolved or deleted elsewhere", async () => {
		const backend = mount();
		await comment("first line", "Posted");
		await type("[data-document-thread] textarea", "My answer");
		const threadId = backend.authority("doc").threads()[0]!.id;
		await act(async () => void backend.authority("doc").execute({ type: "thread.resolve", threadId }));
		await waitFor(() => expect(q(card)?.textContent).toContain("The comment is resolved."));
		await click("[data-reopen-draft]");
		await waitFor(async () => expect(await textOf("[data-document-thread]")).toBe("My answer"));
		expect(q(card)).toBeNull();
		await act(async () => void backend.authority("doc").execute({ type: "thread.delete", threadId }));
		await waitFor(() => expect(q(card)?.textContent).toContain("The comment was deleted."), { timeout: 4_000 });
		expect(q(card + " [data-draft-text]")?.textContent).toBe("My answer");
	});

	it("has no field, but the text, in a document that takes no comments", async () => {
		const backend = mount();
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "Still here"), "Escape");
		await act(async () => void (await backend.addClient().client.delete("doc")));
		await el("[data-document-rejected]");
		expect((await el("[data-left] [data-kept-text]")).textContent).toBe("Still here");
		// Listed once: it has no card, and no field.
		expect(q(card)).toBeNull();
		expect(document.querySelectorAll("textarea")).toHaveLength(1);
	});

	const asking = ".surface-popover [data-comment-field]";
	const ask = async (backend: MemoryDocuments, words: string) => {
		await el("[data-document-canvas] textarea");
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await act(async () => void backend.agent(CLOUD).edit("doc", [{ op: "replace", expected: "second", text: "next" }]));
		await click("[data-next-change]");
		await click("[data-ask-proposal]");
		await type(`${asking} textarea`, words);
	};
	it("blocks the field of a question with the reason, and keeps its text, in a document that takes no comments", async () => {
		const backend = mount();
		await ask(backend, "Why this word?");
		await act(async () => [...backend.connections("doc")][0]!.close(CLOSE_UNAUTHORIZED, "Sign in"));
		await el("[data-document-rejected]");
		await press(q(`${asking} textarea`)!, "Enter");
		expect(q<HTMLTextAreaElement>(`${asking} textarea`)?.value).toBe("Why this word?");
		expect(q(asking)!.textContent).toContain("This document no longer takes comments.");
		await press(q(`${asking} textarea`)!, "Escape");
		expect((await el("[data-document-draft='ask'] [data-draft-text]")).textContent).toBe("Why this word?");
	});
	it("lists a question once, without its field, when the document was deleted elsewhere", async () => {
		const backend = mount();
		await ask(backend, "Why this word?");
		await act(async () => void (await backend.addClient().client.delete("doc")));
		await el("[data-document-rejected]");
		expect((await el("[data-left] [data-kept-text]")).textContent).toBe("Why this word?");
		expect(document.querySelectorAll("[data-left]")).toHaveLength(1);
		expect([q(asking), q(card)]).toEqual([null, null]);
	});

	it("shows no draft in an old version", async () => {
		mount();
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "Not in a version"), "Escape");
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-show-version], [data-document-panel='history'] li button");
		await el("[data-version-preview]");
		expect(q(card)).toBeNull();
		await click("[data-close-version]");
		await el(card);
	});
});

describe("the texts on this device", () => {
	const stored = async (local: LocalStore) =>
		(await local.outbox.list())
			.filter((l) => l.address === docAddress("doc"))
			.flatMap((l) => l.entries.filter((e) => e.kind === "draft"));

	it("are there after a reload, and never for another account", async () => {
		const backend = memory();
		const aliceLocal = createMemoryLocalStore();
		const bobLocal = createMemoryLocalStore();
		const visit = (local: LocalStore) => {
			cleanup();
			const { client } = backend.addClient({ local });
			mount({ ...backend, client });
		};
		visit(aliceLocal);
		await comment("first line", "Posted");
		await type("[data-document-thread] textarea", "Reply of Alice");
		await startComment("second line");
		await type("[data-new-comment] textarea", "Comment of Alice");
		visit(bobLocal);
		await el("[data-document-thread]");
		expect(page()).not.toContain("of Alice");
		visit(aliceLocal);
		await waitFor(() => expect(page()).toContain("Comment of Alice"));
		expect(page()).toContain("Reply of Alice");
	});

	it("has a question about a proposal after a reload, without the prompt that nobody changed, and says when the proposal is gone", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		const visit = () => {
			cleanup();
			const { client } = backend.addClient({ local });
			mount({ ...backend, client });
		};
		const asking = ".surface-popover textarea";
		const ask = async () => {
			await click("[data-next-change]");
			await click("[data-ask-proposal]");
			return el<HTMLTextAreaElement>(asking);
		};
		visit();
		await click("[data-agent-writes='direct']");
		await click("[data-set-writes='review']");
		await el("[data-agent-writes='review']");
		await act(async () => void backend.agent(CLOUD).edit("doc", [{ op: "replace", expected: "second", text: "next" }]));
		await press(await ask(), "Escape");
		expect(await stored(local)).toHaveLength(0);
		await ask();
		await type(asking, "Why this word?");
		visit();
		await waitFor(() => expect(q<HTMLTextAreaElement>("[data-document-draft='ask'] textarea")?.value).toBe("Why this word?"));
		expect((await ask()).value).toBe("Why this word?");
		// The field of the proposal has it now, so the card does not.
		expect(q("[data-document-draft]")).toBeNull();
		await press(q(asking)!, "Escape");
		await act(
			async () => void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Reject")!),
		);
		await waitFor(() => expect(q("[data-document-draft='ask']")?.textContent).toContain("This proposal is no longer open."), {
			timeout: 4_000,
		});
		expect(q("[data-document-draft='ask'] [data-draft-text]")?.textContent).toBe("Why this word?");
	});

	it("shows a draft in a second window once the first window closes, and never overwrites a focused field", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		const winA = backend.addClient({ local });
		mount({ ...backend, client: winA.client });
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "Here"), "Escape");
		await waitFor(async () => expect((await stored(local)).map((e) => e.words)).toEqual(["Here"]));
		// Close window A so window B claims the draft under Rule 2.
		cleanup();
		const winB = backend.addClient({ local });
		mount({ ...backend, client: winB.client });
		const field = () => el<HTMLTextAreaElement>("[data-document-draft] textarea");
		await waitFor(async () => expect((await field()).value).toBe("Here"));
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		await act(async () => (await field()).focus());
		await type("[data-document-draft] textarea", "Here, by hand");
		await waitFor(async () => expect((await stored(local)).map((e) => e.words)).toEqual(["Here, by hand"]));
	});

	it("are removed with the document that the owner deletes", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		const own = backend.addClient({ local });
		mount({ ...backend, client: own.client });
		await startComment("second line");
		await type("[data-new-comment] textarea", "Gone with it");
		await click("[data-close-document]");
		await waitFor(async () => expect(await stored(local)).toHaveLength(1));
		await click("[data-document-actions='doc']");
		await click("[data-delete-document]");
		await act(async () => void fireEvent.click(await el("[data-ack-local-edits]")));
		expect(document.body.textContent).toContain("1 comment that was not posted will be lost for good.");
		await act(
			async () => void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Delete")!),
		);
		await waitFor(async () => expect(await stored(local)).toHaveLength(0));
	});

	it("says in the field that the text could not be kept, and goes on", async () => {
		const backend = memory();
		const mem = createMemoryDevice();
		const fullDevice: Device = {
			...mem,
			casWrite: () => Promise.reject(new DOMException("full", "QuotaExceededError")),
			saveCopy: () => false,
		};
		const own = backend.addClient({ local: createMemoryLocalStore(fullDevice) });
		mount({ ...backend, client: own.client });
		await startComment("second line");
		const field = await type("[data-new-comment] textarea", "No room");
		expect(field.value).toBe("No room");
		expect((await el("[data-draft-unkept]")).textContent).toContain("could not be kept on this device");
		await leaveAndReturn();
		await waitFor(() => expect(page()).toContain("No room"));
	});
});

describe("a comment that the server does not take", () => {
	const notices = () => [...document.querySelectorAll("[data-only-here] [data-refused-edit]")].map((notice) => notice.textContent);

	it("says what happened to a reply under a deleted comment, copies its text, and asks before it is discarded", async () => {
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
		const backend = mount();
		await comment("first line", "Posted");
		const [thread] = backend.authority("doc").threads();
		await act(async () => backend.pause());
		await press(await type("[data-document-thread] textarea", "Late reply"), "Enter");
		backend.authority("doc").execute({ type: "thread.delete", threadId: thread!.id });
		await act(async () => backend.resume());
		await waitFor(() => expect(notices()).toHaveLength(1));
		expect(notices()[0]).toContain("Your reply on “first line” was not saved: The comment was deleted.");
		expect(notices()[0]).toContain("Late reply");
		expect(q("[data-document-connection]")!.textContent).toBe("1 edit not saved");
		expect(notices()[0]).toContain("The text is only on this device.");
		await click("[data-only-here] [data-copy-edit]");
		expect(writeText).toHaveBeenCalledWith("Late reply");
		await leaveAndReturn();
		await waitFor(() => expect(notices()).toHaveLength(1));
		await click("[data-only-here] [data-discard-edit]");
		expect(notices()).toHaveLength(1);
		await act(
			async () =>
				void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Discard the text")!),
		);
		expect(notices()).toHaveLength(0);
		await waitFor(() => expect(q("[data-document-connection]")!.textContent).toBe("Saved"));
		await waitFor(() => expect(document.activeElement).toBe(q("[data-document-canvas] textarea")));
	});

	it("shows the words of a comment that waited when the document was deleted elsewhere, once", async () => {
		const backend = mount();
		await el("[data-document-canvas] textarea");
		await act(async () => backend.pause());
		await comment("second line", "Never sent");
		await act(async () => void (await backend.addClient().client.delete("doc")));
		await act(async () => backend.resume());
		await el("[data-document-rejected]");
		await waitFor(() => expect(document.querySelectorAll("[data-left]")).toHaveLength(1));
		expect(q("[data-left]")!.textContent).toContain("Comment on “second line”Never sent");
		expect(q("[data-left] [data-copy-left]")).not.toBeNull();
		// Not a second time in the margin.
		expect(q("[data-document-thread]")).toBeNull();
		expect(q("[data-document-connection]")!.textContent).toBe("1 edit not saved");
		await click("[data-left] [data-discard-left]");
		await act(
			async () =>
				void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === "Discard the text")!),
		);
		await waitFor(() => expect(q("[data-document-connection]")!.textContent).toBe("Deleted elsewhere"));
		// The button that had the focus is gone; the keyboard stays in the document.
		await waitFor(() => expect(document.activeElement).toBe(q("[data-only-here]")));
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await waitFor(() => expect(q("[data-document-row='doc']")).toBeNull());
	});
});

describe("a document that was deleted elsewhere, with texts that were not posted", () => {
	const stored = async (local: LocalStore) =>
		(await local.outbox.list())
			.filter((l) => l.address === docAddress("doc"))
			.flatMap((l) => l.entries.filter((e) => e.kind === "draft"));
	const row = () => q("[data-document-row='doc']");
	const mark = () => q("[data-document-row='doc'] [data-document-mark]")?.textContent;
	const card = "[data-left] [data-kept-text]";
	const press2 = (name: string) =>
		act(async () => void fireEvent.click([...document.querySelectorAll("button")].find((button) => button.textContent === name)!));
	/** A page of the app on this device. The one before it is gone. */
	const visit = (backend: MemoryDocuments, local: LocalStore) => {
		cleanup();
		const own = backend.addClient({ local });
		mount({ ...backend, ...own });
		return own;
	};
	const write = async () => {
		await startComment("second line");
		await press(await type("[data-new-comment] textarea", "Not posted before it went"), "Escape");
		await el("[data-document-draft]");
	};
	const discard = async () => {
		await click("[data-document-actions='doc']");
		await click("[data-discard-document]");
		await waitFor(() => expect(document.body.textContent).toContain("It was deleted elsewhere."));
	};

	it("stays in the list and opens with them, deleted while it was open here", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		visit(backend, local);
		await write();
		await act(async () => void (await backend.client.delete("doc")));
		await el("[data-document-rejected]");
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		expect(row()!.textContent).toContain("Notes");
		await click("[data-open-document='doc']");
		await el("[data-document-rejected]");
		expect((await el(card)).textContent).toBe("Not posted before it went");
		expect(q("[data-left] [data-copy-left]")).not.toBeNull();
		expect(q("[data-document-draft] textarea")).toBeNull();
		expect(q<HTMLTextAreaElement>("[data-document-canvas] textarea")!.value).toBe(SOURCE);
	});

	it("stays in the list and opens with them, deleted while the app was closed, until they are discarded", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		visit(backend, local);
		await write();
		cleanup();
		await backend.client.delete("doc");
		visit(backend, local);
		await el("[data-document-rejected]");
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		await click("[data-open-document='doc']");
		expect((await el(card)).textContent).toBe("Not posted before it went");
		await click("[data-close-document]");
		await discard();
		expect(document.body.textContent).toContain("1 edit only on this device will be lost for good.");
		expect(document.body.textContent).not.toContain("Your edits that were never sent");
		await press2("Discard");
		await waitFor(() => expect(row()).toBeNull());
		expect(await stored(local)).toHaveLength(0);
		expect(await local.list()).toEqual([]);
	});

	it("is found from the list alone, without opening it, and leaves once its last text is discarded", async () => {
		const backend = memory();
		const local = createMemoryLocalStore();
		visit(backend, local);
		await write();
		await click("[data-close-document]");
		await waitFor(() => expect(row()).not.toBeNull());
		expect(mark()).toBeUndefined();
		await act(async () => void (await backend.client.delete("doc")));
		await act(async () => void window.dispatchEvent(new Event("focus")));
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		await click("[data-open-document='doc']");
		await el(card);
		await click("[data-discard-left]");
		await press2("Discard the text");
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await waitFor(() => expect(row()).toBeNull());
		await waitFor(async () => expect(await local.list()).toEqual([]));
	});

	it("shows the texts and the words they are about when this device has nothing else of it, and does not invent a title", async () => {
		const backend = memory();
		const device = createMemoryDevice();
		visit(backend, createMemoryLocalStore(device));
		await write();
		cleanup();
		await backend.client.delete("doc");
		// The snapshot store was emptied, while the outbox still keeps the unposted comment.
		visit(backend, createMemoryLocalStore(device));
		await el("[data-document-problem]");
		await click("[data-close-document]");
		await waitFor(() => expect(mark()).toBe("Deleted elsewhere · 1 edit not saved"));
		expect(row()!.textContent).toContain("Title not known");
		await click("[data-open-document='doc']");
		const problem = await el("[data-document-problem]");
		await waitFor(() => expect(problem.textContent).toContain("Not posted before it went"));
		expect(problem.textContent).toContain("This document was deleted elsewhere");
		expect(problem.textContent).toContain("second line");
		expect(q("[data-document-problem] [data-copy-left]")).not.toBeNull();
	});

	it("is not listed for another account", async () => {
		const backend = memory();
		const aliceLocal = createMemoryLocalStore();
		const bobLocal = createMemoryLocalStore();
		visit(backend, aliceLocal);
		await write();
		cleanup();
		await backend.client.delete("doc");
		visit(backend, bobLocal);
		await el("[data-document-problem]");
		await click("[data-close-document]");
		await el("[data-documents-list]");
		await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
		expect(row()).toBeNull();
		expect(page()).not.toContain("Not posted");
		expect(await stored(aliceLocal)).toHaveLength(1);
	});

	it("says in the dialog that such texts go with the document, only when there are any", async () => {
		const backend = memory();
		visit(backend, createMemoryLocalStore());
		const ask = async () => {
			await click("[data-close-document]");
			await click("[data-document-actions='doc']");
			await click("[data-delete-document]");
			await waitFor(() => expect(document.body.textContent).toContain("are deleted for good."));
		};
		await el("[data-document-canvas] textarea");
		await ask();
		expect(document.body.textContent).not.toContain("not posted");
		await press2("Cancel");
		await click("[data-open-document='doc']");
		await write();
		await startComment("third line");
		await press(await type("[data-new-comment] textarea", "Another"), "Escape");
		await ask();
		expect(document.body.textContent).toContain("2 comments that were not posted will be lost for good.");
	});
});
