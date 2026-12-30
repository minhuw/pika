/** Names that only the server can take: what becomes of one that is typed offline, refused, or left on its way. */
import { createMemoryLocalStore, docAddress } from "@pika/documents/browser";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentsWorkspace } from "../src/documents/DocumentsWorkspace";
import { sampleMode, sampleModule } from "../src/documents/dev/sampleMode";
import type { DocumentAgents } from "../src/documents/host";
import type { DocumentMode } from "../src/documents/mode";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { composeOver } from "./support/composition";
import { renderWithApi } from "./support/render";

const agents: DocumentAgents = { targets: [], missingAccess: () => undefined, activeId: undefined, select() {}, track() {}, ask() {} };
const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const el = <T extends Element = HTMLElement>(selector: string) =>
	waitFor(() => {
		const found = q<T>(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	});
const click = async (selector: string) => {
	const target = await el(selector);
	await act(async () => void fireEvent.click(target));
};
const NAME = "[data-inline-rename]";
const field = () => q<HTMLInputElement>(NAME);
const type = async (value: string) => {
	const input = await el<HTMLInputElement>(NAME);
	await act(async () => void fireEvent.change(input, { target: { value } }));
};
const press = (key: string, more = {}) => act(async () => void fireEvent.keyDown(field()!, { key, ...more }));
const reason = () => q("[data-name-refused]")?.textContent ?? "";
const listed = () => [...document.querySelectorAll("[data-only-here] [data-refused-edit]")].map((item) => item.textContent);

function start(at: string | null = "doc", mode: DocumentMode = sampleMode) {
	const local = createMemoryLocalStore();
	const backend = createMemoryDocuments({ modules: [sampleModule], seed: [{ id: "doc", type: "text", title: "Notes", source: "One" }] });
	const own = backend.addClient({ local });
	function Page() {
		const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
		const [id, setId] = useState(at ?? undefined);
		return (
			<WorkspaceShellProvider store={store}>
				<DocumentsWorkspace
					client={own.client}
					loaders={{ text: async () => ({ default: mode }) }}
					darwinDesktop={false}
					column={{ open: true, onOpenChange() {}, width: null, onWidthChange() {} }}
					activityRail={null}
					{...(id ? { documentId: id } : {})}
					onOpenDocument={setId}
					keysRef={{ current: {} }}
					agents={agents}
				/>
			</WorkspaceShellProvider>
		);
	}
	renderWithApi(<Page />, (async () => new Response("{}")) as typeof fetch);
	const title = async () => (await backend.client.list()).items[0]!.title;
	const titleEntries = async () =>
		(await local.outbox.list()).filter((l) => l.address === docAddress("doc")).flatMap((l) => l.entries.filter((e) => e.kind === "title"));
	return { backend: { ...backend, ...own }, local, title, titleEntries };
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
const refuse = (client: ReturnType<typeof start>["backend"]["client"]) =>
	vi.spyOn(client, "rename").mockRejectedValueOnce(new Error("This needs a connection."));

describe("the title of an open document", () => {
	it("that is not taken stays in its field with the reason, and Enter tries again", async () => {
		const { backend, title } = start();
		const rename = refuse(backend.client);
		await click("[data-document-title]");
		await type("Plan 计划");
		await press("Enter", { isComposing: true, keyCode: 229 });
		expect(rename).not.toHaveBeenCalled();
		await press("Enter");
		await waitFor(() => expect(reason()).toBe("Not saved: This needs a connection."));
		expect(field()!.value).toBe("Plan 计划");
		// Leaving it does not send the same again, nor lose it.
		await act(async () => void fireEvent.blur(field()!));
		expect([field()?.value, rename.mock.calls.length]).toEqual(["Plan 计划", 1]);
		await press("Enter");
		await waitFor(() => expect(field()).toBeNull());
		expect(await title()).toBe("Plan 计划");
		expect(listed()).toEqual([]);
	});
	it("is listed when the document was left with it, and there again in its field", async () => {
		const { backend } = start();
		refuse(backend.client);
		await click("[data-document-title]");
		await type("Plan");
		await press("Enter");
		await waitFor(() => expect(reason()).not.toBe(""));
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await waitFor(() =>
			expect(listed()).toEqual([expect.stringMatching(/Title of the document was not saved: This needs a connection\..*Plan/s)]),
		);
		await click("[data-document-title]");
		expect([field()!.value, listed()]).toEqual(["Plan", []]);
		await press("Escape");
		expect([field(), listed()]).toEqual([null, []]);
	});
	it("is saved when its field is taken away, and is on this device until then", async () => {
		const { title, titleEntries } = start();
		await click("[data-document-title]");
		await type("Plan");
		await waitFor(async () => expect((await titleEntries()).map((e) => e.words)).toEqual(["Plan"]));
		await click("[data-close-document]");
		await waitFor(async () => expect(await title()).toBe("Plan"));
		await waitFor(async () => expect(await titleEntries()).toEqual([]));
	});
	it("returns the title to Only here when another window renamed the document meanwhile (conflict)", async () => {
		const { backend, title } = start();
		await click("[data-document-title]");
		await type("My Title");
		// Another window renames the document while the owner is editing.
		await act(async () => void (await backend.addClient().client.rename("doc", "Other Title")));
		await press("Enter");
		await waitFor(() => expect(reason()).toContain("The title changed while you were editing"));
		expect(field()!.value).toBe("My Title");
		expect(await title()).toBe("Other Title");
		// Closing and returning lists the refused title in "Only here" without silently overwriting.
		await click("[data-close-document]");
		await click("[data-open-document='doc']");
		await waitFor(() =>
			expect(listed()).toEqual([
				expect.stringMatching(/Title of the document was not saved: The title changed while you were editing\..*My Title/s),
			]),
		);
		expect(await title()).toBe("Other Title");
	});
	it("lists the unsaved title in Only here when the document is deleted elsewhere while renaming (case A19)", async () => {
		const { backend } = start();
		await click("[data-document-title]");
		await type("Lost Title");
		await act(async () => void (await backend.addClient().client.delete("doc")));
		await el("[data-document-rejected]");
		await waitFor(() => expect(q("[data-left] [data-kept-text]")?.textContent).toBe("Lost Title"));
		expect(q("[data-left]")!.textContent).toContain("Title of the document");
	});
});

it("keeps the words that a composition began over, for a page that ends before its result", async () => {
	const { titleEntries } = start();
	await click("[data-document-title]");
	for (const words of ["Plan", "Plan 计划"]) {
		await type("Plan 计划");
		composeOver(field()!, words, ["z", ""]);
		await waitFor(async () => expect((await titleEntries()).map((e) => e.words)).toEqual(["Plan 计划"]));
		fireEvent.compositionEnd(field()!, { data: "" });
	}
});

describe("the name of a version", () => {
	it("that is not taken stays in its field with the reason", async () => {
		const { backend } = start();
		await el("[data-document-canvas] textarea");
		await click("[data-document-menu]");
		await click("[data-document-panel-toggle='history']");
		await click("[data-name-current-version]");
		await type("Before the talk");
		await act(async () => backend.setOnline(false));
		await press("Enter");
		await waitFor(() => expect(reason()).toContain("Not saved"));
		expect(field()!.value).toBe("Before the talk");
		await act(async () => backend.setOnline(true));
		await waitFor(() => expect(q("[data-document-connection]")!.dataset.documentConnection).toBe("live"), { timeout: 5_000 });
		await press("Enter");
		await waitFor(() => expect(field()).toBeNull());
		await waitFor(() => expect(q("[data-document-history]")!.textContent).toContain("Before the talk"));
	});
});

describe("a rename in the list", () => {
	const begin = async (name: string) => {
		await click("[data-document-actions='doc']");
		await click("[data-rename-document]");
		await type(name);
	};
	it("is done while an export runs", async () => {
		let finish!: () => void;
		const slow: DocumentMode = {
			...sampleMode,
			exports: [{ id: "txt", label: "Text", run: () => new Promise<void>((done) => (finish = done)) }],
		};
		const { title } = start(null, slow);
		await click("[data-document-actions='doc']");
		await click("[data-export-document='txt']");
		await waitFor(() => expect(finish).toBeTypeOf("function"));
		await begin("Plan");
		await press("Enter");
		await waitFor(async () => expect(await title()).toBe("Plan"));
		await act(async () => finish());
	});
	it("that is not taken stays in its field with the reason", async () => {
		const { backend } = start(null);
		refuse(backend.client);
		await begin("Plan");
		await press("Enter");
		await waitFor(() => expect(reason()).toContain("This needs a connection"));
		expect(field()!.value).toBe("Plan");
	});
	it("stacks the rename error beneath the input on narrow viewports and keeps a desktop min-width floor", async () => {
		const { backend } = start();
		refuse(backend.client);
		await click("[data-document-title]");
		await type("Ferry times");
		await press("Enter");
		await waitFor(() => expect(reason()).toContain("This needs a connection"));
		const input = field()!;
		const wrapper = input.parentElement!;
		// Mobile-first vertical stack prevents a long error from crushing the input to ~10 px at 390 px,
		// and `sm:min-w-28` keeps a usable floor when horizontal on wider viewports.
		expect(wrapper.className).toContain("flex-col");
		expect(wrapper.className).toContain("sm:flex-row");
		expect(input.className).toContain("w-full");
		expect(input.className).toContain("sm:min-w-28");
		expect(input.className).not.toMatch(/(?:^|\s)flex-1(?:\s|$)/);
	});
});
