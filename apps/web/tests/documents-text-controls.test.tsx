/** The controls of a text document in the real shell: the bar at a selection, the menus, and the view switch. */

import { sourceOf, textModule } from "@pika/docs-text";
import type { AgentRef, DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { TextSelection } from "prosemirror-state";
import { CellSelection } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";
import { type RefObject, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import type { DocumentKeys } from "../src/documents/host";
import textMode from "../src/documents/modes/text";
import { INSERT_ITEMS, STYLE_ITEMS } from "../src/documents/modes/text/insertItems";
import { viewStore } from "../src/documents/modes/text/state";
import type { SurfaceContextChip } from "../src/nodes/workspace/surfaceContext";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { cancelComposition, MEANWHILE, selected } from "./support/composition";
import { renderWithApi } from "./support/render";

const ATLAS: AgentRef = { sessionId: "s-atlas", name: "Atlas", nodeId: "n1", agentId: "atlas" };
const SOURCE = "First words here.\n\n| a | b |\n| - | - |\n| one | two |\n\nLast line.\n";

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string): Promise<T> =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const control = (name: string) => `[data-text-control='${name}']`;
const click = async (selector: string, init: MouseEventInit = {}) => {
	const target = await el(selector);
	await act(async () => {
		fireEvent.click(target, init);
	});
};
const item = async (label: string) => {
	const found = await waitFor(() => {
		const row = [...document.querySelectorAll<HTMLElement>("[role='menuitem']")].find((node) => node.textContent?.startsWith(label));
		if (!row) throw new Error(`no item ${label}`);
		return row;
	});
	return found;
};
const choose = async (label: string) => {
	const row = await item(label);
	await act(async () => {
		fireEvent.click(row);
	});
};
const BAR = "[data-selection-tools]";
const COLUMN = { open: true, onOpenChange: () => {}, width: null, onWidthChange: () => {} };

async function open(source = SOURCE) {
	const backend = createMemoryDocuments({ modules: [textModule], seed: [{ id: "doc", type: "text", title: "Notes", source }] });
	let session!: DocumentSession;
	const { open: openSession } = backend.client;
	backend.client.open = (id) => {
		session = openSession(id);
		return session;
	};
	const keysRef: RefObject<DocumentKeys> = { current: {} };
	const asked: (SurfaceContextChip | null)[] = [];
	function Harness() {
		const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
		return (
			<WorkspaceShellProvider store={store}>
				<DocumentsWorkspace
					client={backend.client}
					loaders={{ text: async () => ({ default: textMode }) }}
					darwinDesktop={false}
					column={COLUMN}
					activityRail={null}
					documentId="doc"
					onOpenDocument={() => {}}
					keysRef={keysRef}
					agents={{
						targets: [{ id: "n1:atlas", label: "Atlas", ref: ATLAS }],
						missingAccess: () => undefined,
						activeId: "n1:atlas",
						select: () => {},
						track: () => {},
						ask: (chip) => asked.push(chip),
					}}
					dock={() => <div />}
				/>
			</WorkspaceShellProvider>
		);
	}
	renderWithApi(<Harness />, (async () => new Response("{}")) as typeof fetch);
	await el(".doc-prose");
	await waitFor(() => expect(sourceOf(session.doc).toString()).toBe(source));
	const view = (): EditorView => viewStore(session).getState().editor!;
	await waitFor(() => expect(view().state.doc.textContent.length).toBeGreaterThan(0));
	const at = (needle: string) => {
		let found = -1;
		view().state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
		});
		if (found < 0) throw new Error(`no ${needle}`);
		return found;
	};
	const put = (from: number, to = from) =>
		act(async () => {
			view().focus();
			view().dispatch(view().state.tr.setSelection(TextSelection.create(view().state.doc, from, to)));
		});
	return {
		backend,
		session,
		keysRef,
		asked,
		view,
		at,
		text: () => sourceOf(session.doc).toString(),
		caret: (needle: string) => put(at(needle)),
		select: (needle: string) => put(at(needle), at(needle) + needle.length),
		selected: () => view().state.doc.textBetween(view().state.selection.from, view().state.selection.to),
		key: (init: KeyboardEventInit, target: Element = view().dom) =>
			act(async () => {
				fireEvent.keyDown(target, init);
			}),
	};
}
const F10 = { key: "F10", altKey: true, keyCode: 121 };

beforeEach(() => {
	localStorage.clear();
	Element.prototype.scrollIntoView = () => {};
	document.elementFromPoint = () => null;
	window.scrollBy = () => {};
	Range.prototype.getClientRects = () => [new DOMRect(0, 0, 1, 1)] as unknown as DOMRectList;
	Range.prototype.getBoundingClientRect = () => new DOMRect(10, 200, 50, 20);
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

describe("The bar at a selection", () => {
	it("comes and goes with the selection, as one bar with the formatting and the two actions", async () => {
		const doc = await open();
		await doc.caret("words");
		expect(q(BAR)).toBeNull();
		await doc.select("words");
		expect(document.querySelectorAll("[data-document-floating]")).toHaveLength(1);
		expect(
			[...q("[data-document-floating]")!.querySelectorAll("button")].map(
				(button) => button.getAttribute("aria-label") ?? button.textContent,
			),
		).toEqual(["Paragraph style: Text", "Bold", "Italic", "Strikethrough", "Inline code", "Link", "Comment", "Request change"]);
		await doc.caret("words");
		expect(q("[data-document-floating]")).toBeNull();
	});

	for (const [name, result] of [
		["strong", "**words**"],
		["em", "*words*"],
		["strike", "~~words~~"],
		["code", "`words`"],
	] as const) {
		it(`turns ${name} on and off and keeps the selection`, async () => {
			const doc = await open();
			await doc.select("words");
			expect(q(control(name))!.getAttribute("aria-pressed")).toBe("false");
			await click(control(name));
			expect(doc.text()).toContain(`First ${result} here.`);
			expect(doc.selected()).toBe("words");
			expect(q(control(name))!.getAttribute("aria-pressed")).toBe("true");
			await click(control(name));
			expect(doc.text()).toBe(SOURCE);
			expect(doc.selected()).toBe("words");
		});
	}

	it("sets the paragraph style and a link", async () => {
		const doc = await open();
		await doc.select("words");
		await click(control("paragraph style"));
		await choose("Heading 2");
		expect(doc.text()).toContain("## First words here.");
		expect(doc.selected()).toBe("words");
		expect(q(control("paragraph style"))!.textContent).toBe("Heading 2");
		await click(control("link"));
		const field = await el<HTMLInputElement>("[aria-label='Link address']");
		await act(async () => {
			fireEvent.change(field, { target: { value: "example.com" } });
		});
		await act(async () => {
			fireEvent.submit(field.form!);
		});
		expect(doc.text()).toContain("## First [words](https://example.com) here.");
	});

	describe("while the link field is open and somebody changes the link", () => {
		const LINKED = "First [words](https://old.example) here.\n";
		const start = async () => {
			const doc = await open(LINKED);
			const beside = doc.backend.addClient().client.open("doc");
			await waitFor(() => expect(sourceOf(beside.doc).toString()).toBe(LINKED));
			await doc.select("words");
			await click(control("link"));
			const field = await el<HTMLInputElement>("[aria-label='Link address']");
			expect(field.value).toBe("https://old.example");
			const theirs = async (from: string, to: string) => {
				await act(async () => {
					const text = sourceOf(beside.doc);
					const at = text.toString().indexOf(from);
					beside.doc.transact(() => {
						text.delete(at, from.length);
						text.insert(at, to);
					}, beside.localOrigin);
				});
				await waitFor(() => expect(doc.text()).toContain(to));
			};
			return { doc, field, theirs, end: () => beside.close() };
		};
		const submit = (field: HTMLInputElement) => act(async () => void fireEvent.submit(field.form!));

		it("an address that was not touched follows it, and Apply does not bring the old one back", async () => {
			const { doc, field, theirs, end } = await start();
			await theirs("old.example", "new.example");
			await waitFor(() => expect(field.value).toBe("https://new.example"));
			expect(q("[data-link-changed]")!.textContent).toBe("");
			await submit(field);
			expect(doc.text()).toBe("First [words](https://new.example) here.\n");
			end();
		});

		it.each(MEANWHILE)("a cancelled composition over it types nothing, while %s", async (when) => {
			const { doc, field, theirs, end } = await start();
			await cancelComposition(field, when, () => theirs("old.example", "new.example"));
			const now = when === MEANWHILE[0] ? "https://old.example" : "https://new.example";
			await waitFor(() => expect(field.value).toBe(now));
			if (when === MEANWHILE[0]) expect(selected(field)).toBe(now);
			await submit(field);
			expect(doc.text()).toBe(`First [words](${now}) here.\n`);
			end();
		});

		it("one that was typed stays, and the field says what is replaced", async () => {
			const { doc, field, theirs, end } = await start();
			await act(async () => void fireEvent.change(field, { target: { value: "mine.example" } }));
			await theirs("old.example", "new.example");
			await waitFor(() => expect(q("[data-link-changed]")!.textContent).toBe("The link was changed to https://new.example meanwhile."));
			expect(field.value).toBe("mine.example");
			await submit(field);
			expect(doc.text()).toBe("First [words](https://mine.example) here.\n");
			end();
		});
	});

	it("formats selected cells, and offers no paragraph style there", async () => {
		const doc = await open();
		await act(async () => {
			const { state } = doc.view();
			const cell = (needle: string) => state.doc.resolve(doc.at(needle)).before();
			doc.view().dispatch(state.tr.setSelection(CellSelection.create(state.doc, cell("one"), cell("two"))));
		});
		expect(q<HTMLButtonElement>(control("paragraph style"))!.disabled).toBe(true);
		await click(control("strong"));
		expect(doc.text()).toMatch(/\| \*\*one\*\* \| \*\*two\*\* \|/);
	});

	it("does not offer in a code block what code cannot have", async () => {
		const doc = await open("```ts\nconst words = 1;\n```\n");
		await doc.select("words");
		expect(["strong", "em", "strike", "code", "link"].map((name) => q<HTMLButtonElement>(control(name))!.disabled)).toEqual([
			true,
			true,
			true,
			true,
			true,
		]);
		expect(q<HTMLButtonElement>(control("paragraph style"))!.disabled).toBe(false);
	});

	it("still comments and asks, by button and by shortcut", async () => {
		const doc = await open();
		await doc.select("words");
		await click("[data-ask-selection]");
		await act(async () => expect(doc.keysRef.current.askAgent!()).toBe(true));
		expect(doc.asked.map((chip) => chip?.snippet)).toEqual(["words", "words"]);
		await act(async () => expect(doc.keysRef.current.comment!()).toBe(true));
		await el("[data-new-comment] textarea");
		expect(q(BAR)).toBeNull();
	});

	it("waits until the pointer that selects is released", async () => {
		const doc = await open();
		await doc.caret("Last");
		await act(async () => {
			fireEvent.mouseDown(doc.view().dom, { button: 0 });
		});
		await doc.select("words");
		expect(q(BAR)).toBeNull();
		await act(async () => {
			fireEvent.mouseUp(window, { button: 0 });
			await new Promise((resolve) => setTimeout(resolve, 5));
		});
		expect(q(BAR)).not.toBeNull();
	});

	it("is reached with Alt+F10, walked with the arrows, and left with Escape", async () => {
		const doc = await open();
		await doc.select("words");
		await doc.key(F10);
		expect(document.activeElement).toBe(q(control("paragraph style")));
		await doc.key({ key: "ArrowRight" }, document.activeElement!);
		expect(document.activeElement).toBe(q(control("strong")));
		await doc.key({ key: "ArrowLeft" }, document.activeElement!);
		await doc.key({ key: "ArrowLeft" }, document.activeElement!);
		expect(document.activeElement).toBe(q("[data-ask-selection]"));
		await doc.key({ key: "Escape" }, document.activeElement!);
		expect(document.activeElement).toBe(doc.view().dom);
		expect(doc.selected()).toBe("words");
	});

	it("goes away with Escape until something else is selected, but not on the Escape of a composition", async () => {
		const doc = await open();
		const hidden = () => q("[data-document-floating]")!.classList.contains("invisible");
		await doc.select("words");
		await doc.key({ key: "Escape", keyCode: 229 });
		expect(hidden()).toBe(false);
		await doc.key({ key: "Escape" });
		expect(hidden()).toBe(true);
		expect(doc.selected()).toBe("words");
		await doc.key(F10);
		expect(hidden()).toBe(false);
		await doc.key({ key: "Escape" });
		await doc.select("Last");
		expect(hidden()).toBe(false);
	});

	it("does not appear in a document that is read-only", async () => {
		const doc = await open();
		await act(async () => {
			await doc.backend.addClient().client.delete("doc");
		});
		await el("[data-document-rejected]");
		await doc.select("words");
		expect(q(BAR)).toBeNull();
		expect(q("[data-comment-selection]")).toBeNull();
		expect(q("[data-ask-selection]")).not.toBeNull();
		await doc.caret("one");
		expect(q(control("table"))).toBeNull();
	});

	it("does not appear in an old version", async () => {
		const doc = await open();
		await doc.session.createVersion("One");
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-document-version] [data-show-version]");
		await el("[data-version-preview]");
		await click("[data-history-view='preview']");
		const old = await waitFor(() => {
			const found = q<HTMLElement & { pmViewDesc?: unknown }>("[data-version-preview] ~ * [data-document-canvas] .doc-prose");
			if (!found) throw new Error("no version");
			return found;
		});
		expect(old.getAttribute("contenteditable")).toBe("false");
		await act(async () => {
			getSelection()!.selectAllChildren(old);
			document.dispatchEvent(new Event("selectionchange"));
		});
		expect(q("[data-document-floating]")).toBeNull();
		await click("[data-document-menu]");
		expect((await item("Undo")).hasAttribute("data-disabled")).toBe(true);
	});

	it("leaves a composition alone that replaces the selection", async () => {
		const doc = await open();
		await doc.select("words");
		const { dom } = doc.view();
		await act(async () => {
			dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
			doc.view().dispatch(doc.view().state.tr.insertText("zhong"));
		});
		expect(doc.view().composing).toBe(true);
		expect(q(BAR)).toBeNull();
		expect(doc.view().dom).toBe(dom);
		await act(async () => {
			const { head } = doc.view().state.selection;
			doc.view().dispatch(doc.view().state.tr.insertText("中文", head - 5, head));
			dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		expect(doc.text()).toContain("First 中文 here.");
	});
});

describe("The menu of the document", () => {
	it("undoes and redoes, only when there is something to, and shows the shortcuts", async () => {
		const doc = await open();
		await click("[data-document-menu]");
		expect((await item("Undo")).hasAttribute("data-disabled")).toBe(true);
		expect((await item("Redo")).hasAttribute("data-disabled")).toBe(true);
		expect((await item("Undo")).querySelector("[data-slot='dropdown-menu-shortcut']")).not.toBeNull();
		await click("[data-document-menu]");
		await doc.caret("words");
		await act(async () => doc.view().dispatch(doc.view().state.tr.insertText("new ")));
		expect(doc.text()).toContain("First new words");

		await click("[data-document-menu]");
		expect((await item("Redo")).hasAttribute("data-disabled")).toBe(true);
		await choose("Undo");
		expect(doc.text()).toBe(SOURCE);
		await waitFor(() => expect(q("[data-text-control='undo']")).toBeNull());
		expect(document.activeElement).toBe(doc.view().dom);
		await click("[data-document-menu]");
		expect((await item("Undo")).hasAttribute("data-disabled")).toBe(true);
		await choose("Redo");
		expect(doc.text()).toContain("First new words");
	});

	// Nothing may touch the history before the edit: opening the menu first would create it.
	for (const how of ["key", "menu"] as const) {
		const step = async (doc: Awaited<ReturnType<typeof open>>, name: "Undo" | "Redo") => {
			if (how === "key") return doc.key({ key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true, shiftKey: name === "Redo" });
			await click("[data-document-menu]");
			await choose(name);
			await waitFor(() => expect(q("[role='menu']")).toBeNull());
		};
		const EDITS: Record<string, [(doc: Awaited<ReturnType<typeof open>>) => Promise<void>, string]> = {
			typing: [
				async (doc) => {
					await doc.caret("words");
					await act(async () => doc.view().dispatch(doc.view().state.tr.insertText("new ")));
				},
				"First new words here.",
			],
			formatting: [
				async (doc) => {
					await doc.select("words");
					await click(control("strong"));
				},
				"First **words** here.",
			],
			"a composition": [
				async (doc) => {
					await doc.caret("words");
					await act(async () => {
						const { dom } = doc.view();
						dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
						doc.view().dispatch(doc.view().state.tr.insertText("中文"));
						dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
						await new Promise((resolve) => setTimeout(resolve, 150));
					});
				},
				"First 中文words here.",
			],
		};
		for (const [name, [edit, result]] of Object.entries(EDITS)) {
			it(`undoes and redoes ${name} by ${how} when that is the first edit`, async () => {
				const doc = await open();
				await edit(doc);
				expect(doc.text()).toContain(result);
				await step(doc, "Undo");
				expect(doc.text()).toBe(SOURCE);
				await step(doc, "Redo");
				expect(doc.text()).toContain(result);
			});
		}
	}

	it("does not offer to undo what an agent did", async () => {
		const doc = await open();
		await act(async () => {
			const agent = doc.backend.agent(ATLAS);
			const [, address] = /@(b\S+) ~\S+\nLast line/.exec(agent.read("doc").content)!;
			agent.edit("doc", [{ op: "replace_text", address, expected: "Last line", content: "The end" }]);
		});
		await waitFor(() => expect(doc.text()).toContain("The end"));
		await click("[data-document-menu]");
		expect((await item("Undo")).hasAttribute("data-disabled")).toBe(true);
	});
});

describe("Without a selection", () => {
	const TABLE_COMMANDS = [
		"Add row below",
		"Add column before",
		"Add column after",
		"Align column left",
		"Align column center",
		"Align column right",
		"Delete row",
		"Delete column",
		"Delete table",
	];

	it("has the commands of the table while the caret is in it, by pointer and by keyboard", async () => {
		const doc = await open();
		await doc.caret("Last");
		expect(q(control("table"))).toBeNull();
		await doc.caret("one");
		await act(async () => doc.view().dom.blur());
		expect(q(control("table"))).toBeNull();
		await doc.caret("one");
		await click(control("table"));
		await item("Add row below");
		expect([...document.querySelectorAll("[role='menuitem']")].map((row) => row.textContent)).toEqual(TABLE_COMMANDS);
		await choose("Add row below");
		expect(doc.text()).toMatch(/\| one \| two \|\n\|\s+\|\s+\|/);

		await doc.key(F10);
		await choose("Align column right");
		expect(doc.text()).toMatch(/\| -+: \| -+ \|/);
		await doc.key(F10);
		await choose("Delete table");
		expect(doc.text()).toBe("First words here.\n\nLast line.\n");
		expect(q(control("table"))).toBeNull();
	});

	it("has the three alignments in one row, walked with the arrows to the side and passed with the arrows up and down", async () => {
		const doc = await open();
		await doc.caret("one");
		await doc.key(F10);
		await item("Add row below");
		const row = q("[role='group'][aria-label='Align column']")!;
		expect([...row.querySelectorAll("[role='menuitem']")].map((node) => node.textContent)).toEqual([
			"Align column left",
			"Align column center",
			"Align column right",
		]);
		const press = (key: string) => doc.key({ key }, document.activeElement!);
		const focused = () => document.activeElement?.textContent;
		await act(async () => (await item("Add column after")).focus());
		await press("ArrowDown");
		await waitFor(() => expect(focused()).toBe("Align column left"));
		for (const [key, label] of [
			["ArrowRight", "Align column center"],
			["ArrowRight", "Align column right"],
			["ArrowRight", "Align column left"],
			["ArrowLeft", "Align column right"],
			["ArrowLeft", "Align column center"],
			["ArrowDown", "Delete row"],
			["ArrowUp", "Align column right"],
			["ArrowUp", "Add column after"],
		] as const) {
			await press(key);
			await waitFor(() => expect(focused()).toBe(label));
		}
		await act(async () => (await item("Align column center")).focus());
		await press("Enter");
		expect(doc.text()).toMatch(/\| :-+: \| -+ \|/);
	});

	it("draws the language of a code block as wide as its name", async () => {
		const doc = await open("```ts\nlet a;\n```\n");
		const select = await el<HTMLSelectElement>(".doc-code-language");
		const wide = () => select.style.getPropertyValue("--chars");
		expect(wide()).toBe("2");
		await act(async () => {
			fireEvent.change(select, { target: { value: "python" } });
		});
		await waitFor(() => expect(doc.text()).toContain("```python"));
		expect(wide()).toBe("6");
		await act(async () => {
			fireEvent.change(select, { target: { value: "" } });
		});
		await waitFor(() => expect(wide()).toBe(String("Plain text".length)));
	});

	it("changes the style of the line and inserts below it with Alt+F10", async () => {
		const doc = await open();
		await doc.caret("Last");
		await doc.key(F10);
		await el("[data-block-menu]");
		await choose("Heading 1");
		expect(doc.text()).toContain("# Last line.");
		await doc.key(F10);
		await choose("Divider");
		expect(doc.text()).toMatch(/# Last line\.\n\n(?:---|\*\*\*)/);
	});

	it("inserts below a whole list, not in it", async () => {
		const doc = await open("- one\n- two\n\nEnd.\n");
		await doc.caret("one");
		await doc.key(F10);
		await choose("Table");
		expect(doc.text()).toMatch(/^- one\n- two\n\n\|/);
	});

	it("changes nothing when the menu is left", async () => {
		const doc = await open();
		await doc.caret("Last");
		await doc.key(F10);
		const menu = await el("[data-block-menu]");
		await doc.key({ key: "Escape" }, menu);
		await waitFor(() => expect(viewStore(doc.session).getState().blockMenu).toBeUndefined());
		expect(doc.text()).toBe(SOURCE);
	});
});

describe("The top bar of a text document", () => {
	it("has only the three views, by name, also in a narrow window", async () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 660, 600));
		await open();
		expect(q("[data-document-toolbar-row]")).toBeNull();
		const views = [...q("[data-text-toolbar]")!.querySelectorAll("button")];
		expect(
			views.map((view) => [view.getAttribute("aria-label"), view.dataset.tip, view.dataset.textControl, view.getAttribute("aria-pressed")]),
		).toEqual([
			["Document", "Document", "view-rich", "true"],
			["Split", "Split", "view-split", "false"],
			["Source", "Source", "view-source", "false"],
		]);
		await click(control("view-rich"));
		expect(q(control("view-rich"))!.getAttribute("aria-pressed")).toBe("true");
	});
});

describe("Focus after a command", () => {
	const inText = async (doc: Awaited<ReturnType<typeof open>>) => {
		// Menus hand the focus on after they have closed.
		await waitFor(() => expect(q("[role='menu']")).toBeNull());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 30));
		});
		expect(document.activeElement).toBe(doc.view().dom);
	};
	// A click by keyboard has no `detail`.
	for (const [how, detail] of [
		["mouse", 1],
		["keyboard", 0],
	] as const) {
		for (const name of ["strong", "em", "strike", "code"]) {
			it(`is in the text, with the selection, after ${name} by ${how}`, async () => {
				const doc = await open();
				await doc.select("words");
				await act(async () => q(control(name))!.focus());
				await click(control(name), { detail });
				await inText(doc);
				expect(doc.selected()).toBe("words");
			});
		}
		for (const style of STYLE_ITEMS) {
			it(`is in the text after the style ${style.label} by ${how}`, async () => {
				const doc = await open();
				await doc.select("words");
				await act(async () => q(control("paragraph style"))!.focus());
				await click(control("paragraph style"), { detail });
				await click(`[role='menu'] [data-block-item='${style.id}']`, { detail });
				await inText(doc);
				expect(doc.selected()).toBe("words");
			});
		}
	}
	for (const entry of INSERT_ITEMS.filter((item) => item.run !== "image")) {
		it(`is in the text after ${entry.label} from the menu of the line and from "/"`, async () => {
			const doc = await open("Alone.\n");
			await doc.caret("Alone");
			await doc.key(F10);
			await click(`[data-block-menu] [data-block-item='${entry.id}']`);
			await inText(doc);
			if (entry.id === "table") expect(doc.view().state.selection.$from.parent.type.name).toBe("table_header");
			cleanup();

			const other = await open("Alone.\n");
			await act(async () => {
				const view = other.view();
				view.focus();
				view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
				view.dispatch(view.state.tr.insertText(" /"));
			});
			const row = await waitFor(() => {
				const found = [...document.querySelectorAll("[data-slash-menu] [role='option']")].find(
					(option) => option.textContent === entry.label,
				);
				if (!found) throw new Error("no option");
				return found;
			});
			await act(async () => {
				fireEvent.mouseDown(row);
			});
			await inText(other);
			if (entry.id === "table") expect(other.view().state.selection.$from.parent.type.name).toBe("table_header");
		});
	}

	it("is in the text after every table command", async () => {
		for (const label of [
			"Add row below",
			"Add column before",
			"Add column after",
			"Align column left",
			"Align column center",
			"Align column right",
			"Delete row",
			"Delete column",
			"Delete table",
		]) {
			const doc = await open();
			await doc.caret("one");
			await click(control("table"));
			await choose(label);
			await inText(doc);
			cleanup();
		}
	});

	it("is in the text at once after undo and redo from the menu, not only when the menu has gone", async () => {
		const doc = await open();
		await doc.caret("words");
		await act(async () => doc.view().dispatch(doc.view().state.tr.insertText("new ")));
		for (const label of ["Undo", "Redo"]) {
			await click("[data-document-menu]");
			const row = await item(label);
			await act(async () => {
				fireEvent.click(row);
				await Promise.resolve();
				expect(document.activeElement).toBe(doc.view().dom);
			});
			await inText(doc);
		}
	});

	it("is in the text at once after an export, and after opening and closing the history with the pointer", async () => {
		URL.createObjectURL ??= () => "blob:test";
		URL.revokeObjectURL ??= () => {};
		const doc = await open();
		await doc.caret("words");
		for (const label of ["Export as Markdown (.md)", "History"]) {
			await click("[data-document-menu]");
			const row = await item(label);
			await act(async () => {
				fireEvent.click(row, { detail: 1 });
				// Before any key can arrive.
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(document.activeElement).toBe(doc.view().dom);
			});
			await inText(doc);
		}
		await act(async () => void fireEvent.keyDown(doc.view().dom, { key: "Escape" }));
		await waitFor(() => expect(q("[data-history-panel]")).toBeNull());
		await inText(doc);
	});
	it("is in the history when that is opened with the keyboard", async () => {
		const doc = await open();
		await doc.caret("words");
		await click("[data-document-menu]");
		const row = await item("History");
		await act(async () => void fireEvent.click(row, { detail: 0 }));
		await waitFor(() => expect(q("[role='menu']")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(q("[data-history-panel]")));
	});

	describe("stays in what was focused before the menu had gone", () => {
		/** Chooses an item, and focuses a field while the menu fades out. The menu of a table goes at once, with its control. */
		const chooseAndLeave = async (row: HTMLElement, fades = true) => {
			let fadedOut = () => {};
			const fading = { playState: "running", pending: false, finished: new Promise<void>((resolve) => (fadedOut = resolve)) };
			const running = [fading];
			Element.prototype.getAnimations = () => running as unknown as Animation[];
			const field = document.body.appendChild(document.createElement("input"));
			try {
				await act(async () => {
					fireEvent.click(row);
				});
				expect(q("[role='menu']") !== null).toBe(fades);
				await act(async () => field.focus());
				running.length = 0;
				await act(async () => fadedOut());
				await waitFor(() => expect(q("[role='menu']")).toBeNull());
				await act(async () => {
					await new Promise((resolve) => setTimeout(resolve, 30));
				});
				expect(document.activeElement).toBe(field);
			} finally {
				Reflect.deleteProperty(Element.prototype, "getAnimations");
				field.remove();
			}
		};
		for (const label of ["Undo", "Redo", "History", "Export as Markdown (.md)"]) {
			it(`from the menu "More": ${label}`, async () => {
				URL.createObjectURL ??= () => "blob:test";
				URL.revokeObjectURL ??= () => {};
				const doc = await open();
				await doc.caret("words");
				await act(async () => doc.view().dispatch(doc.view().state.tr.insertText("new ")));
				await doc.session.flush();
				if (label === "Redo") await doc.key({ key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true });
				await click("[data-document-menu]");
				await chooseAndLeave(await item(label));
			});
		}
		it("from the menu of a table, of a line, and of the paragraph style", async () => {
			const doc = await open();
			await doc.caret("one");
			await click(control("table"));
			await chooseAndLeave(await item("Add row below"), false);
			await doc.caret("Last");
			await doc.key(F10);
			await chooseAndLeave(await el("[data-block-menu] [data-block-item='h1']"));
			await doc.select("words");
			await click(control("paragraph style"));
			await chooseAndLeave(await el("[role='menu'] [data-block-item='h2']"));
		});
		it("still goes back to the button when the menu closes without a choice", async () => {
			await open();
			await click("[data-document-menu]");
			const menu = await el("[role='menu']");
			// Until then the editor has it, and rightly keeps it. A real click or key on the button takes it away from there.
			await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
			await act(async () => {
				// A synthetic click does not move focus from the editor. Send Escape
				// from inside the menu, as a keyboard user does.
				menu.focus();
				fireEvent.keyDown(menu, { key: "Escape" });
			});
			await waitFor(() => expect(q("[role='menu']")).toBeNull());
			await waitFor(() => expect(document.activeElement).toBe(q("[data-document-menu]")));
		});
	});

	it("goes to the link field and back, also when it was opened from the bar by keyboard", async () => {
		for (const end of ["submit", "Escape"]) {
			const doc = await open();
			await doc.select("words");
			await act(async () => q(control("link"))!.focus());
			await click(control("link"));
			const field = await el<HTMLInputElement>("[aria-label='Link address']");
			await waitFor(() => expect(document.activeElement).toBe(field));
			await act(async () => {
				fireEvent.change(field, { target: { value: "example.com" } });
			});
			await act(async () => {
				if (end === "submit") fireEvent.submit(field.form!);
				else fireEvent.keyDown(field, { key: "Escape" });
			});
			await waitFor(() => expect(q("[aria-label='Link address']")).toBeNull());
			await inText(doc);
			expect(doc.selected()).toBe("words");
			cleanup();
		}
	});

	it("goes to the comment field and back", async () => {
		const doc = await open();
		await doc.select("words");
		await click("[data-comment-selection]");
		const field = await el<HTMLTextAreaElement>("[data-new-comment] textarea");
		expect(document.activeElement).toBe(field);
		await doc.key({ key: "Escape" }, field);
		await inText(doc);
		expect(doc.selected()).toBe("words");
	});

	it('leaves the caret in its line when "+" is used there', async () => {
		const doc = await open();
		await doc.caret("words");
		const before = doc.view().state.selection.from;
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 30));
		await act(async () => {
			fireEvent.mouseMove(doc.view().dom, { clientX: 10, clientY: 10 });
		});
		await click(control("insert"));
		await click("[data-block-menu] [data-block-item='h2']");
		await inText(doc);
		expect(doc.view().state.selection.from).toBe(before);
	});
});
