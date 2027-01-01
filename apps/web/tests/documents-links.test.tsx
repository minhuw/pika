/** Links between documents in the real shell: written, followed, resolved, and listed. */
import { slidesModule } from "@pika/docs-slides";
import { sourceOf, textModule, writeSource } from "@pika/docs-text";
import { schema } from "@pika/docs-text/rich";
import { DocumentError, type DocumentSession, type DocumentSummary, type DocumentsClient, newId } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { NodeSelection, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentLinking } from "../src/documents/library";
import type { ModeSelection } from "../src/documents/mode";
import { withLibrary } from "../src/documents/dev/memoryLibrary";
import { keptGraph } from "../src/documents/graphLayout";
import textMode from "../src/documents/modes/text";
import { planChanges } from "../src/documents/modes/text/changes";
import { RichView } from "../src/documents/modes/text/RichView";
import { setViewKind, viewStore } from "../src/documents/modes/text/state";
import slidesMode from "../src/documents/modes/slides";
import { SidebarContent } from "../src/nodes/chrome/SidebarColumn";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { createCanvas2dStub } from "./setup";
import { renderWithApi } from "./support/render";
import { openTwice, SHELL } from "./support/text-document";

const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };
const [HOME, PLAN, OTHER_PLAN, DECK] = [newId("doc"), newId("doc"), newId("doc"), newId("doc")];

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (target: string | Element, init: MouseEventInit = {}) => {
	const at = typeof target === "string" ? await el(target) : target;
	let notPrevented = true;
	await act(async () => {
		notPrevented = fireEvent.click(at, init);
	});
	return { isPrevented: !notPrevented };
};

async function open(source: string, { start = HOME as string | undefined, wrap = (client: DocumentsClient) => client } = {}) {
	const memory = createMemoryDocuments({
		modules: [textModule, slidesModule],
		seed: [
			{ id: HOME, type: "text", title: "Home", source },
			{ id: PLAN, type: "text", title: "Plan", source: "Plan words. #later\n" },
			{ id: DECK, type: "slides", title: "Deck" },
		],
	});
	const library = withLibrary(memory);
	library.file(HOME, "Work/Notes");
	library.file(PLAN, "Work");
	const client = wrap(library.client);
	const sessions = new Map<string, DocumentSession>();
	const shown: (string | undefined)[] = [];
	const watched: DocumentsClient = {
		...client,
		open(id) {
			const session = client.open(id);
			sessions.set(id, session);
			return session;
		},
	};
	let go!: (id: string | undefined) => void;
	function Harness() {
		const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
		const [id, setId] = useState(start);
		go = (next) => {
			shown.push(next);
			setId(next);
		};
		return (
			<WorkspaceShellProvider store={store}>
				<DocumentsWorkspace
					client={watched}
					loaders={{ text: async () => ({ default: textMode }), slides: async () => ({ default: slidesMode }) }}
					darwinDesktop={false}
					column={COLUMN}
					activityRail={<SidebarContent />}
					{...(id ? { documentId: id } : {})}
					onOpenDocument={go}
					keysRef={{ current: {} }}
					agents={{ targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} }}
				/>
			</WorkspaceShellProvider>
		);
	}
	renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
	const session = () => sessions.get(HOME)!;
	const text = () => sourceOf(memory.authority(HOME).doc).toString();
	const view = async (): Promise<EditorView> => {
		const found = await waitFor(() => {
			const { editor } = viewStore(session()).getState();
			if (!editor || session().connection.get().state !== "live") throw new Error("no editor");
			return editor;
		});
		// jsdom has no layout.
		found.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 0 });
		return found;
	};
	/** Each letter as the browser gives it: what the rules take is not inserted. */
	const type = async (words: string) => {
		const editor = await view();
		for (const letter of words) {
			await act(async () => {
				const { from, to } = editor.state.selection;
				const deflt = () => editor.state.tr.insertText(letter, from, to);
				if (!editor.someProp("handleTextInput", (handle) => handle(editor, from, to, letter, deflt))) editor.dispatch(deflt());
			});
		}
	};
	const toEnd = async () => {
		const editor = await view();
		act(() => editor.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc))));
	};
	return { memory, library, client, shown, session, text, view, type, toEnd, go: (id: string | undefined) => act(async () => go(id)) };
}
/** jsdom has no layout: nothing measures as a place. */
function noLayout() {
	document.elementFromPoint ??= () => null;
	Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
	Range.prototype.getBoundingClientRect ??= () => new DOMRect();
	vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
	vi.spyOn(Range.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect());
}

/** A press in the source with Ctrl, where the editor is part of the shell. jsdom has no layout to find the place by. */
async function pressInSource(words: string) {
	const { monaco } = await import("../src/nodes/monaco/setup");
	const editor = await waitFor(() => {
		const found = monaco.editor.getEditors().find((each) => each.getModel()?.getValue().includes(words));
		if (!found) throw new Error("no source");
		return found as import("monaco-editor").editor.IStandaloneCodeEditor;
	});
	const model = editor.getModel()!;
	const position = model.getPositionAt(model.getValue().indexOf(words));
	await act(async () => {
		editor.setPosition(position);
		const inner = editor as unknown as { _onMouseUp: { fire(event: unknown): void } };
		inner._onMouseUp.fire({ target: { position }, event: { leftButton: true, metaKey: false, ctrlKey: true } });
	});
}
/** Follows the only wikilink of the text in one of the views. */
async function followIn(kind: "rich" | "source" | "split", session: () => DocumentSession, words: string) {
	await el("[data-wikilink]");
	noLayout();
	if (kind !== "rich") act(() => setViewKind(session(), kind));
	if (kind === "source") await pressInSource(words);
	else await click(kind === "split" ? "[data-text-view=preview] [data-wikilink]" : "[data-wikilink]");
}

/** What a view does with links, without the shell. `follow` keeps how to settle. */
function spies() {
	const found = { id: PLAN, type: "text", title: "Plan", folder: "Work" } as DocumentSummary;
	return {
		search: vi.fn<DocumentLinking["search"]>(async (query) => ("plan".includes(query.toLowerCase()) ? [found] : [])),
		open: vi.fn<DocumentLinking["open"]>(),
		follow: vi.fn<DocumentLinking["follow"]>(),
	};
}

/** The rich view alone, on a document that is open in another window too. */
async function openView(source: string, { readOnly = false } = {}) {
	noLayout();
	const two = await openTwice(source);
	const links = spies();
	const selections: (ModeSelection | null)[] = [];
	const shell = { ...SHELL, readOnly, links, setSelection: (next: ModeSelection | null) => void selections.push(next) };
	render(<RichView session={two.session} shell={shell as never} />);
	const view = viewStore(two.session).getState().editor!;
	const select = (from: number, to = from) =>
		act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))));
	const type = async (words: string) => {
		for (const letter of words) await act(async () => view.dispatch(view.state.tr.insertText(letter)));
	};
	return { ...two, links, selections, view, select, type };
}

/** The source in Monaco, in the same way. */
async function openSource(source: string, { readOnly = false } = {}) {
	const two = await openTwice(source);
	const links = spies();
	const { default: SourceView } = await import("../src/documents/modes/text/SourceView");
	const { monaco } = await import("../src/nodes/monaco/setup");
	const known = new Set(monaco.editor.getEditors());
	render(<SourceView session={two.session} shell={{ ...SHELL, readOnly, links } as never} />);
	const editor = monaco.editor.getEditors().find((each) => !known.has(each)) as import("monaco-editor").editor.IStandaloneCodeEditor;
	const model = editor.getModel()!;
	const caret = (offset: number) => act(() => editor.setPosition(model.getPositionAt(offset)));
	const type = async (words: string) => {
		for (const letter of words) await act(async () => editor.trigger("keyboard", "type", { text: letter }));
	};
	const key = (name: string) =>
		act(async () => void fireEvent.keyDown(editor.getDomNode()!.querySelector("textarea, .native-edit-context")!, { key: name }));
	/** A press at an offset. jsdom has no layout to find the place by, so the editor is told. */
	const press = (offset: number, event: { metaKey?: boolean; ctrlKey?: boolean } = {}) =>
		act(async () => {
			editor.setPosition(model.getPositionAt(offset));
			const inner = editor as unknown as { _onMouseUp: { fire(event: unknown): void } };
			inner._onMouseUp.fire({
				target: { position: model.getPositionAt(offset) },
				event: { leftButton: true, metaKey: false, ctrlKey: false, ...event },
			});
		});
	return { ...two, links, editor, model, caret, type, key, press };
}
const menuItems = () => [...document.querySelectorAll("[data-wikilink-menu] [role=option]")].map((item) => item.textContent);

describe("writing a link", () => {
	it("offers documents of the whole library behind [[, and stores the one that is taken by its id", async () => {
		const { type, toEnd, view, text } = await open("See\n");
		await toEnd();
		await type(" [[pla");
		await waitFor(() => expect(menuItems()).toEqual(["PlanWork", "Create [[pla]]"]));
		fireEvent.keyDown((await view()).dom, { key: "Enter" });
		await waitFor(() => expect(text()).toBe(`See [Plan](doc:cloud:${PLAN})\n`));
		// What is written next is no part of the link.
		await type(" on");
		await waitFor(() => expect(text()).toBe(`See [Plan](doc:cloud:${PLAN}) on\n`));
		expect(q("[data-wikilink-menu]")).toBeNull();
	});

	it("says so when a document has an id that no link can hold, and leaves what was typed", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const { type, toEnd, view, text } = await open("See\n", {
			wrap: (real) => ({
				...real,
				list: async (query) => {
					const page = await real.list(query);
					return { ...page, items: page.items.map((item) => (item.title === "Plan" ? { ...item, id: "doc_plan" } : item)) };
				},
			}),
		});
		await toEnd();
		await type(" [[pla");
		await waitFor(() => expect(menuItems()[0]).toBe("PlanWork"));
		fireEvent.keyDown((await view()).dom, { key: "Enter" });
		await waitFor(() => expect(document.body.textContent).toContain('"Plan" cannot be linked: its id is not valid.'));
		expect(text()).toBe("See [[pla\n");
		expect(q("[data-wikilink-menu]")).toBeNull();
		await type("n");
		await waitFor(() => expect(text()).toBe("See [[plan\n"));
		expect(errors).not.toHaveBeenCalled();
		errors.mockRestore();
	});

	it("keeps a title that no document has as [[…]], from the menu and from typed brackets", async () => {
		const { type, toEnd, view, text } = await open("See\n");
		await toEnd();
		await type(" [[New idea");
		await waitFor(() => expect(menuItems()).toEqual(["Create [[New idea]]"]));
		fireEvent.keyDown((await view()).dom, { key: "Enter" });
		await waitFor(() => expect(text()).toBe("See [[New idea]]\n"));
		await type(" and [[Another|that one]]");
		await waitFor(() => expect(text()).toBe("See [[New idea]] and [[Another|that one]]\n"));
		expect((await view()).state.doc.firstChild?.lastChild?.type).toBe(schema.nodes.wikilink);
	});

	it("shows no answer for words that were typed over since", async () => {
		const answers = new Map<string, () => void>();
		const { type, toEnd, client } = await open("See\n", {
			wrap: (real) => ({
				...real,
				list: async (query) => {
					if (query?.query) await new Promise<void>((resolve) => answers.set(query.query!, resolve));
					return real.list(query);
				},
			}),
		});
		await toEnd();
		await type(" [[");
		await waitFor(() => expect(menuItems()).toContain("PlanWork"));
		await type("pl");
		await waitFor(() => expect(answers.has("pl")).toBe(true));
		await type("x");
		await waitFor(() => expect(answers.has("plx")).toBe(true));
		await act(async () => answers.get("plx")!());
		await waitFor(() => expect(menuItems()).toEqual(["Create [[plx]]"]));
		await act(async () => answers.get("pl")!());
		await client.graph();
		expect(menuItems()).toEqual(["Create [[plx]]"]);
	});

	it("does not open in code, and not for the files of a checkout", async () => {
		const { type, toEnd } = await open("```\nif\n```\n");
		await toEnd();
		await type(" [[");
		expect(q("[data-wikilink-menu]")).toBeNull();
	});
});

describe("following a link", () => {
	it("opens a document in the app and never lets the browser go there", async () => {
		const { shown } = await open(`See [Plan](doc:cloud:${PLAN}).\n`);
		expect((await click("a[data-document]")).isPrevented).toBe(true);
		expect(shown).toEqual([PLAN]);
	});

	it("keeps the browser in the app from a view that cannot be edited, too", async () => {
		const { shown, session } = await open(`See [Plan](doc:cloud:${PLAN}) and [web](https://example.com) and [file](notes.md).\n`);
		await el("a[data-document]");
		noLayout();
		act(() => setViewKind(session(), "split"));
		const preview = await el("[data-text-view=preview] a[data-document]");
		const openWindow = vi.spyOn(window, "open").mockReturnValue(null);
		for (const link of document.querySelectorAll("[data-text-view=preview] a[href]:not([data-document])"))
			expect((await click(link)).isPrevented).toBe(true);
		// Only the address of the web gets a window, and it is a new one.
		expect(openWindow.mock.calls).toEqual([["https://example.com", "_blank", "noopener,noreferrer"]]);
		expect((await click(preview)).isPrevented).toBe(true);
		expect(shown).toEqual([PLAN]);
	});

	it("resolves a title that one document has, in place, with its heading and other words", async () => {
		const { shown, text } = await open("See [[plan#Costs|the costs]] now.\n");
		await click("[data-wikilink]");
		await waitFor(() => expect(shown).toEqual([PLAN]));
		await waitFor(() => expect(text()).toBe(`See [the costs](doc:cloud:${PLAN}#Costs) now.\n`));
	});

	it("finds a document by the title it had before", async () => {
		const { client, shown, text } = await open("See [[Plan]].\n");
		await el("[data-wikilink]");
		await act(async () => void (await client.rename(PLAN, "Roadmap")));
		await click("[data-wikilink]");
		await waitFor(() => expect(shown).toEqual([PLAN]));
		await waitFor(() => expect(text()).toBe(`See [Roadmap](doc:cloud:${PLAN}).\n`));
	});

	it("asks which one is meant when several have the title", async () => {
		const { memory, library, shown, text } = await open("See [[Plan]].\n");
		memory.add({ id: OTHER_PLAN, type: "text", title: "Plan" });
		library.file(OTHER_PLAN, "Old");
		await click("[data-wikilink]");
		const chooser = await el("[data-link-chooser]");
		expect(shown).toEqual([]);
		expect(text()).toBe("See [[Plan]].\n");
		expect(chooser.textContent).toContain("Old");
		await click(`[data-link-choice='${OTHER_PLAN}']`);
		expect(shown).toEqual([OTHER_PLAN]);
		await waitFor(() => expect(text()).toBe(`See [Plan](doc:cloud:${OTHER_PLAN}).\n`));
		expect(q("[data-link-chooser]")).toBeNull();
	});

	it("creates what no document is called, once, in the folder of this one", async () => {
		const { client, library, shown, text } = await open("See [[New idea]].\n");
		const link = await el("[data-wikilink]");
		await act(async () => {
			fireEvent.click(link);
			fireEvent.click(link);
		});
		await waitFor(() => expect(shown).toHaveLength(1));
		const { items } = await client.list({ query: "New idea" });
		expect(items.map(({ id, type }) => [id, type])).toEqual([[shown[0], "text"]]);
		expect(library.folderOf(shown[0]!)).toBe("Work/Notes");
		await waitFor(() => expect(text()).toBe(`See [New idea](doc:cloud:${shown[0]}).\n`));
	});

	it("writes the link where the title stands after edits of others", async () => {
		let answer!: () => void;
		const { view, text } = await open("See [[Plan]].\n", {
			wrap: (real) => ({
				...real,
				resolveTitle: async (title) => {
					await new Promise<void>((resolve) => {
						answer = resolve;
					});
					return real.resolveTitle(title);
				},
			}),
		});
		await click("[data-wikilink]");
		const editor = await view();
		act(() => editor.dispatch(editor.state.tr.insertText("First. ", 1)));
		await act(async () => answer());
		await waitFor(() => expect(text()).toBe(`First. See [Plan](doc:cloud:${PLAN}).\n`));
	});

	it("says why when the server cannot tell, and changes nothing", async () => {
		const { shown, text, client } = await open("See [[Nowhere]].\n", {
			wrap: (real) => ({ ...real, resolveTitle: async () => Promise.reject(new Error("The server is away")) }),
		});
		await click("[data-wikilink]");
		await waitFor(() => expect(document.body.textContent).toContain('"Nowhere" could not be opened: The server is away'));
		expect([shown, text(), (await client.list()).items.length]).toEqual([[], "See [[Nowhere]].\n", 3]);
	});

	it("works with the keyboard", async () => {
		const { view, shown } = await open("[[Plan]]\n");
		const editor = await view();
		act(() => editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 1))));
		fireEvent.keyDown(editor.dom, { key: "Enter", ctrlKey: true, metaKey: false });
		await waitFor(() => expect(shown).toEqual([PLAN]));
	});
});

describe("a link whose title is long", () => {
	// 190 characters, and another document is called like the first 160 of them.
	const WHOLE = `${"Long title ".repeat(17)}end`;
	const PREFIX = WHOLE.slice(0, 160).trim();

	it.each(["rich", "source", "split"] as const)("is followed by its whole title from the %s view", async (kind) => {
		expect([WHOLE.length, PREFIX.length]).toEqual([190, 160]);
		const resolveTitle = vi.fn<DocumentsClient["resolveTitle"]>();
		const { memory, client, session, shown, text } = await open(`See [[${WHOLE}]].\n`, {
			wrap: (real) => ({ ...real, resolveTitle: resolveTitle.mockImplementation(real.resolveTitle) }),
		});
		const { id: prefixId } = memory.add({ type: "text", title: PREFIX });
		await followIn(kind, session, WHOLE);
		await waitFor(() => expect(shown).toHaveLength(1));
		expect(resolveTitle.mock.calls).toEqual([[WHOLE]]);
		expect(shown[0]).not.toBe(prefixId);
		expect((await client.get(shown[0]!)).title).toBe(WHOLE);
		await waitFor(() => expect(text()).toBe(`See [${WHOLE}](doc:cloud:${shown[0]}).\n`));
	});
});

describe("a link that becomes code while its title is looked up", () => {
	/** Follows `[[Plan]]`, lets somebody else write, and only then gives the answer. */
	async function change(kind: "rich" | "source" | "split", source: string, from: string, to: string) {
		let answer: (() => void) | undefined;
		const { memory, session, shown, text } = await open(source, {
			wrap: (real) => ({
				...real,
				resolveTitle: async (title) => {
					await new Promise<void>((resolve) => {
						answer = resolve;
					});
					return real.resolveTitle(title);
				},
			}),
		});
		await followIn(kind, session, "Plan]]");
		expect(answer).toBeDefined();
		const other = memory.addClient().client.open(HOME);
		try {
			await waitFor(() => expect(other.connection.get().state).toBe("live"));
			const at = sourceOf(other.doc).toString().indexOf(from);
			act(() => other.doc.transact(() => writeSource(other.doc, at, at + from.length, to), other.localOrigin));
			const changed = source.replace(from, () => to);
			await waitFor(() => expect([text(), sourceOf(session().doc).toString()]).toEqual([changed, changed]));
			await act(async () => answer!());
			await waitFor(() => expect(shown).toEqual([PLAN]));
			// What was written here would be on its way to the server.
			await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
			return { text: text(), changed };
		} finally {
			other.close();
		}
	}

	it.each([
		["source", "backticks", "`[[Plan]]`"],
		["source", "a code fence", "\n\n```\n[[Plan]]\n```\n\n"],
		["source", "a backslash before it", "\\[[Plan]]"],
		["split", "backticks", "`[[Plan]]`"],
		["split", "a code fence", "\n\n```\n[[Plan]]\n```\n\n"],
		["rich", "backticks", "`[[Plan]]`"],
	] as const)("is opened and not written, from the %s view with %s", async (kind, _, to) => {
		const { text, changed } = await change(kind, "First. See [[Plan]] now.\n", "[[Plan]]", to);
		expect(text).toBe(changed);
	});

	it.each(["source", "split"] as const)("is written when the edit was elsewhere, from the %s view", async (kind) => {
		const { text } = await change(kind, "First. See [[Plan]] now.\n", "First.", "`First`, and more.");
		expect(text).toBe(`\`First\`, and more. See [Plan](doc:cloud:${PLAN}) now.\n`);
	});
});

describe("words of a wikilink", () => {
	it("are what was selected, as they are shown", async () => {
		const { view, selections, select } = await openView("See [[Plan|the plan]] now.\n");
		select(1, view.state.doc.content.size - 1);
		expect(selections.at(-1)?.quote).toBe("See the plan now.");
	});

	it("leave the quote to the source when nothing but space is selected", async () => {
		const { selections, select } = await openView("See [[Plan|the plan]] now.\n");
		select(4, 5);
		const last = selections.at(-1);
		expect(last?.anchor.quote).toBeTruthy();
		expect(last?.quote).toBe(last?.anchor.quote);
	});

	it("are found for a change in the paragraph", () => {
		const doc = schema.node("doc", null, [
			schema.node("paragraph", null, [
				schema.text("See "),
				schema.nodes.wikilink.create({ target: "Plan", raw: "[[Plan]]" }),
				schema.text(" right now."),
			]),
		]);
		const change = {
			id: "c1",
			createdAt: 1,
			author: { kind: "agent" as const, agent: { sessionId: "s", name: "Atlas" } },
			summary: "",
			anchors: [{ kind: "text", data: {}, label: "", quote: "" }],
			edits: [
				{
					kind: "replaced" as const,
					label: "",
					anchor: 0,
					before: { text: "See [[Plan]] later." },
					after: { text: "See [[Plan]] right now." },
				},
			],
			revertible: true,
		};
		const [block] = planChanges(doc, [change] as never, () => ({ from: 1, to: doc.content.size - 1 }));
		const marked = block!.marks.map(({ from, to }) => doc.textBetween(from, to, "", "¤"));
		expect(marked.join("|")).toBe("right now");
		expect(block!.olds.map(({ text }) => text)).toEqual(["later"]);
	});
});

describe("the links of a document", () => {
	it("lists what links here, what it links to, and its tags", async () => {
		const { shown, go } = await open(`To [Plan](doc:cloud:${PLAN}) and [[Nothing yet]].\n`);
		await go(PLAN);
		await click("[data-links-trigger]");
		const back = await el(`[data-backlink='${HOME}']`);
		expect(back.textContent).toContain("Home");
		expect(back.textContent).toContain("Work/Notes");
		expect(back.textContent).toContain("To Plan and");
		expect(q("[data-links-lists]")!.textContent).toContain("No links to documents");
		await click("[data-tag='later']");
		expect(shown.at(-1)).toBeUndefined();
		expect((await el("[data-filter-chip='tag']")).textContent).toContain("later");
		await waitFor(() => expect([...document.querySelectorAll("[data-open-document]")]).toHaveLength(1));
	});

	it("follows a title without a document from the list", async () => {
		const { shown, client } = await open("To [[Nothing yet]].\n");
		await click("[data-links-trigger]");
		await click("[data-outgoing='Nothing yet']");
		await waitFor(() => expect(shown).toHaveLength(1));
		expect((await client.get(shown[0]!)).title).toBe("Nothing yet");
	});

	describe("with a title that the server has cut", () => {
		const REASON = "Title too long, open it from the text";
		const PREFIX = "x".repeat(160);
		/** The links popover of a document with a link to `title`. Another document has the first 160 characters as its title. */
		async function openLinks(title: string, prefixes = 1) {
			const resolveTitle = vi.fn<DocumentsClient["resolveTitle"]>();
			const create = vi.fn<DocumentsClient["create"]>();
			const opened = await open(`To [[${title}]].\n`, {
				wrap: (real) => ({
					...real,
					resolveTitle: resolveTitle.mockImplementation(real.resolveTitle),
					create: create.mockImplementation(real.create),
				}),
			});
			for (let i = 0; i < prefixes; i++) opened.memory.add({ type: "text", title: PREFIX });
			await click("[data-links-trigger]");
			const nothingHappened = () => {
				expect([resolveTitle.mock.calls, create.mock.calls, opened.shown]).toEqual([[], [], []]);
				expect(q("[data-links-popover]")).not.toBeNull();
				expect(q("[data-link-chooser]")).toBeNull();
			};
			return { ...opened, resolveTitle, nothingHappened };
		}
		const showList = async () => {
			vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
			vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(600);
			// With a size, the graph is drawn.
			const ctx = Object.assign(createCanvas2dStub(), { setLineDash: () => {}, strokeText: () => {} });
			vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
			await click([...document.querySelectorAll("[data-links-popover] button")].find((each) => each.textContent === "Graph")!);
			await click("[data-graph-list-toggle]");
			return el("[data-graph-node^='unresolved:']");
		};

		it.each([
			["190 characters", "x".repeat(190), PREFIX],
			["an emoji at the cut", `${"x".repeat(159)}😀 and more`, "x".repeat(159)],
			["exactly 160 characters, which reads the same", "y".repeat(160), "y".repeat(160)],
		])("says why its row does nothing: %s", async (_, title, cut) => {
			const { nothingHappened } = await openLinks(title);
			const row = await el<HTMLButtonElement>("[data-outgoing]");
			expect(row.dataset.outgoing).toBe(cut);
			expect(row.textContent).toContain(REASON);
			expect(row.textContent).not.toContain("Not created");
			expect(row.disabled).toBe(true);
			await click(row);
			nothingHappened();
		});

		it("does nothing in the graph around the document either", async () => {
			const { nothingHappened } = await openLinks("x".repeat(190));
			await el("[data-outgoing]");
			const row = await showList();
			expect(row.getAttribute("aria-label")).toBe(`${PREFIX}, ${REASON}, 1 link`);
			await click(row);
			expect(q("[data-graph-selected]")?.textContent).toContain(REASON);
			expect(q("[data-graph-open]")).toBeNull();
			await act(async () => void fireEvent.doubleClick(row));
			nothingHappened();
			await act(async () => void fireEvent.keyDown(q("[role=listbox]")!, { key: "Enter" }));
			nothingHappened();
			// At rest, the node that is chosen stays in the middle of the canvas.
			const key = row.dataset.graphNode!;
			await waitFor(() => expect(keptGraph(`around:${HOME}`).places.has(key)).toBe(true));
			await click(row);
			const canvas = q("[data-links-popover] canvas")!;
			const middle = { clientX: 300, clientY: 200, pointerId: 1, button: 0 };
			await act(async () => {
				fireEvent.pointerDown(canvas, middle);
				fireEvent.pointerUp(canvas, middle);
			});
			expect(q("[data-graph-selected]")?.dataset.graphSelected).toBe(key);
			await act(async () => void fireEvent.dblClick(canvas, middle));
			nothingHappened();
		});

		it("still follows a title that is a little shorter, from the list and from the graph", async () => {
			const title = "x".repeat(158);
			const { resolveTitle, shown, client, go } = await openLinks(title);
			const row = await el<HTMLButtonElement>("[data-outgoing]");
			expect(row.textContent).toContain("Not created");
			await click(row);
			await waitFor(() => expect(shown).toHaveLength(1));
			expect(resolveTitle.mock.calls).toEqual([[title]]);
			expect((await client.get(shown[0]!)).title).toBe(title);
			await go(HOME);
			// The text has the title still, and now it means the new document.
			await click("[data-links-trigger]");
			await waitFor(() => expect(q("[data-outgoing]")?.textContent).not.toContain("Not created"));
		});

		it("follows a shorter title from the graph", async () => {
			const title = "x".repeat(158);
			const { resolveTitle, shown } = await openLinks(title);
			await el("[data-outgoing]");
			await act(async () => void fireEvent.doubleClick(await showList()));
			await waitFor(() => expect(shown).toHaveLength(1));
			expect(resolveTitle.mock.calls).toEqual([[title]]);
		});
	});

	it("is there for documents that are no text, with the graph around them", async () => {
		const { memory } = await open("", { start: DECK });
		memory.add({ type: "text", title: "Talk", source: `For [Deck](doc:cloud:${DECK}) and [Plan](doc:cloud:${PLAN})\n` });
		await click("[data-links-trigger]");
		await waitFor(() => expect(q("[data-links-lists]")?.textContent).toContain("Talk"));
		await click([...document.querySelectorAll("[data-links-popover] button")].find((each) => each.textContent === "Graph")!);
		// jsdom has no layout, and a list without a height shows no rows.
		vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(400);
		await click("[data-graph-list-toggle]");
		await waitFor(() => expect(document.querySelectorAll("[data-graph-node]")).toHaveLength(2));
		await click([...document.querySelectorAll("[data-graph-depth] button")].find((each) => each.textContent === "2 hops")!);
		await waitFor(() => expect(document.querySelectorAll("[data-graph-node]")).toHaveLength(3));
	});

	describe("from the menu of a narrow bar", () => {
		const openItem = async (detail: number) => {
			vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 700, 600));
			const opened = await open(`To [Plan](doc:cloud:${PLAN}).\n`);
			await opened.view();
			await waitFor(() => expect(q("[data-links-trigger]")).toBeNull());
			await click("[data-document-menu]");
			await click("[data-document-links-item]", { detail });
			await el("[data-links-popover]");
			await waitFor(() => expect(q("[role='menu']")).toBeNull());
			return opened;
		};
		const closeWithEscape = async () => {
			await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
			await waitFor(() => expect(q("[data-links-popover]")).toBeNull());
		};

		it("takes the focus when it is opened with the keyboard, and gives it to the text with Escape", async () => {
			const { view } = await openItem(0);
			await waitFor(() => expect(document.activeElement?.closest("[data-links-popover]")).not.toBeNull());
			await closeWithEscape();
			const text = (await view()).dom;
			await waitFor(() => expect(document.activeElement).toBe(text));
		});

		it("leaves the focus on the button of the menu when it is opened with the pointer", async () => {
			await openItem(1);
			await waitFor(() => expect(document.activeElement).toBe(q("[data-document-menu]")));
			await closeWithEscape();
		});
	});

	it("says so when the server keeps no links", async () => {
		await open("Text\n", {
			wrap: (real) => {
				const missing = async () => Promise.reject(new DocumentErrorLike());
				return { ...real, links: missing, listFolders: missing };
			},
		});
		await click("[data-links-trigger]");
		expect((await el("[data-links-failed]")).textContent).toBe("Links are not available on this server.");
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
		await click("[data-document-menu]");
		await el("[data-document-panel-toggle='history']");
		expect(q("[data-move-document]")).toBeNull();
	});
});

describe("a link in the rich view", () => {
	it("goes where the brackets stand after edits of others", async () => {
		const { type, select, view, remote, both } = await openView("First.\n\nSee\n");
		select(view.state.doc.content.size - 1);
		await type(" [[pla");
		await waitFor(() => expect(menuItems()).toEqual(["PlanWork", "Create [[pla]]"]));
		await act(() => remote("First.", "A much longer first paragraph."));
		await waitFor(() => expect(menuItems()).toEqual(["PlanWork", "Create [[pla]]"]));
		fireEvent.keyDown(view.dom, { key: "Enter" });
		await both(`A much longer first paragraph.\n\nSee [Plan](doc:cloud:${PLAN})\n`);
	});

	it("is not selected once it is followed, so that no actions float over the titles to choose from", async () => {
		const { view, links, selections } = await openView("See [[Plan]].\n");
		// What the editor does when the button goes down, before the click.
		act(() => view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 5))));
		expect(selections.at(-1)?.quote).toBe("Plan");
		await click("[data-wikilink]");
		expect(links.follow).toHaveBeenCalledTimes(1);
		expect(selections.at(-1)).toBeNull();
		expect(view.state.selection.empty).toBe(true);
	});

	it("is resolved in a table, where the source escapes the bar", async () => {
		const { type, select, view, text, links } = await openView("| a | b |\n| - | - |\n| c | d |\n");
		let at = 0;
		view.state.doc.descendants((node, pos) => {
			if (node.text === "d") at = pos + 1;
		});
		select(at);
		await type(" [[Idea|it");
		await waitFor(() => expect(menuItems()).toEqual(["Create [[Idea]]"]));
		fireEvent.keyDown(view.dom, { key: "Enter" });
		expect(text()).toContain("d [[Idea\\|it]]");
		await click("[data-wikilink]");
		const settle = links.follow.mock.calls[0]![2]!;
		act(() => settle({ id: PLAN, title: "Plan" }));
		expect(text()).toContain(`d [it](doc:cloud:${PLAN})`);
	});
});

describe("a search for titles that fails", () => {
	const note = () => q("[data-wikilink-menu] [role=status]")?.textContent;
	const FAILED = "Documents could not be searched: The server is away";

	it("says so until the next answer, and not anew with every letter", async () => {
		const { type, select, view, links } = await openView("See\n");
		links.search.mockRejectedValue(new Error("The server is away"));
		select(4);
		await type(" [[p");
		await waitFor(() => expect(note()).toBe(FAILED));
		expect(menuItems()).toEqual(["Create [[p]]"]);
		let answer!: (found: DocumentSummary[]) => void;
		links.search.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		await type("l");
		expect([note(), menuItems()]).toEqual([FAILED, ["Create [[pl]]"]]);
		await waitFor(() => expect(links.search).toHaveBeenLastCalledWith("pl"));
		expect([note(), menuItems()]).toEqual([FAILED, ["Create [[pl]]"]]);
		await act(async () => answer([{ id: PLAN, type: "text", title: "Plan" } as DocumentSummary]));
		expect([note(), menuItems()]).toEqual([undefined, ["Plan", "Create [[pl]]"]]);
		expect(view.state.doc.textContent).toBe("See [[pl");
	});

	it("is forgotten once the menu is closed", async () => {
		const { type, select, view, links } = await openView("See\n");
		links.search.mockRejectedValue(new Error("The server is away"));
		select(4);
		await type(" [[p");
		await waitFor(() => expect(note()).toBe(FAILED));
		fireEvent.keyDown(view.dom, { key: "Escape" });
		links.search.mockReturnValue(new Promise(() => {}));
		await type(" [[");
		expect(note()).toBe("Searching…");
	});
});

describe("a rich view that cannot be edited", () => {
	it("opens a document in the app, and never lets the browser go there", async () => {
		const { links } = await openView(`See [Plan](doc:cloud:${PLAN}).\n`, { readOnly: true });
		for (const init of [{}, { ctrlKey: true }, { metaKey: true }]) expect((await click("a[data-document]", init)).isPrevented).toBe(true);
		expect(links.open.mock.calls).toEqual([[PLAN], [PLAN], [PLAN]]);
		// Keys that ask for another window get none: the address is none of the web.
		expect((await click("a[data-document]", { shiftKey: true })).isPrevented).toBe(true);
		const middle = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
		act(() => void q("a[data-document]")!.dispatchEvent(middle));
		expect(middle.defaultPrevented).toBe(true);
		expect(links.open).toHaveBeenCalledTimes(3);
	});

	it("follows a title, and writes nothing", async () => {
		const { links, text, local } = await openView("See [[Plan#Costs|it]].\n", { readOnly: true });
		await click("[data-wikilink]");
		expect(links.follow).toHaveBeenCalledTimes(1);
		const [title, , settle] = links.follow.mock.calls[0]!;
		expect(title).toBe("Plan");
		act(() => settle?.({ id: PLAN, title: "Plan" }));
		expect(text()).toBe("See [[Plan#Costs|it]].\n");
		expect(local).toEqual([]);
	});
});

describe("links in the source", () => {
	it("offers documents behind [[, and writes the one that is taken by its id", async () => {
		const { caret, type, key, both, editor, model } = await openSource("See \n");
		caret(4);
		await type("[[pla");
		await waitFor(() => expect(menuItems()).toEqual(["PlanWork", "Create [[pla]]"]));
		await key("Enter");
		const link = `[Plan](doc:cloud:${PLAN})`;
		await both(`See ${link}\n`);
		expect(model.getOffsetAt(editor.getPosition()!)).toBe(4 + link.length);
		expect(q("[data-wikilink-menu]")).toBeNull();
	});

	it("keeps a title that no document has as [[…]]", async () => {
		const { caret, type, key, both } = await openSource("See \n");
		caret(4);
		await type("[[New idea");
		await waitFor(() => expect(menuItems()).toEqual(["Create [[New idea]]"]));
		await key("Enter");
		await both("See [[New idea]]\n");
		await type(" on");
		await both("See [[New idea]] on\n");
	});

	it("leaves the brackets around it", async () => {
		const { caret, type, key, both } = await openSource("[see ]] \n");
		caret(5);
		await type("[[pla");
		await waitFor(() => expect(menuItems()).toContain("PlanWork"));
		await key("Enter");
		await both(`[see [Plan](doc:cloud:${PLAN})]] \n`);
	});

	it("closes the menu with Escape, and does not open in code", async () => {
		const { caret, type, key, text } = await openSource("See \n\n```\nif \n```\n");
		caret(4);
		await type("[[p");
		await waitFor(() => expect(menuItems()).toContain("PlanWork"));
		await key("Escape");
		expect(q("[data-wikilink-menu]")).toBeNull();
		caret(text().indexOf("if ") + 3);
		await type("[[");
		expect(q("[data-wikilink-menu]")).toBeNull();
	});

	it("writes where the brackets stand after edits of others", async () => {
		const { caret, type, key, remote, both } = await openSource("First.\n\nSee \n");
		caret(12);
		await type("[[pla");
		await waitFor(() => expect(menuItems()).toContain("PlanWork"));
		await act(() => remote("First.", "A much longer first paragraph."));
		await key("Enter");
		await both(`A much longer first paragraph.\n\nSee [Plan](doc:cloud:${PLAN})\n`);
	});

	it("keeps the menu while an input method composes the title", async () => {
		const { caret, type, key, both, editor } = await openSource("See \n");
		caret(4);
		await type("[[");
		await waitFor(() => expect(menuItems()).toContain("PlanWork"));
		const inner = editor as unknown as Record<"_onDidCompositionStart" | "_onDidCompositionEnd", { fire(): void }>;
		await act(async () => inner._onDidCompositionStart.fire());
		await type("计划");
		expect(q("[data-wikilink-menu]")).not.toBeNull();
		await act(async () => inner._onDidCompositionEnd.fire());
		await waitFor(() => expect(menuItems()).toEqual(["Create [[计划]]"]));
		await key("Enter");
		await both("See [[计划]]\n");
	});

	it("follows links with Cmd or Ctrl only", async () => {
		const { press, links, both, text } = await openSource(`See [Plan](doc:cloud:${PLAN}) and [[Other#Costs|it]].\n`);
		await press(6);
		await press(text().indexOf("Other"));
		expect([links.open.mock.calls, links.follow.mock.calls]).toEqual([[], []]);
		await press(6, { metaKey: true });
		await press(6, { ctrlKey: true });
		expect(links.open.mock.calls).toEqual([[PLAN], [PLAN]]);
		await press(text().indexOf("Other"), { metaKey: true });
		const [title, , settle] = links.follow.mock.calls[0]!;
		expect(title).toBe("Other");
		act(() => settle?.({ id: DECK, title: "Other" }));
		await both(`See [Plan](doc:cloud:${PLAN}) and [it](doc:cloud:${DECK}#Costs).\n`);
	});

	it("follows with a plain press where nothing can be edited, and writes nothing", async () => {
		const { press, links, local } = await openSource("See [[Other]].\n", { readOnly: true });
		await press(7);
		links.follow.mock.calls[0]![2]?.({ id: DECK, title: "Other" });
		expect(local).toEqual([]);
	});
});

class DocumentErrorLike extends DocumentError {
	constructor() {
		super("not_found", "No such route");
	}
}
