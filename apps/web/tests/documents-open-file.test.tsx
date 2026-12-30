// @vitest-environment jsdom
/** The bar of a file in the document editor, the choice after a conflict, and a remark on its way to an agent. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import OpenFile from "../src/documents/OpenFile";
import { loadMode, MODE_LOADERS } from "../src/documents/registry";
import type { Requests, RequestType, Results } from "../src/nodes/contract";
import { DocumentDiskBar } from "../src/nodes/DocumentDiskBar";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";
import { Disk } from "./support/disk";
import "./support/text-document";

const PATH = "/r/docs/plan.md";
const KEY = `file:${PATH}`;
afterEach(cleanup);
// The editor is compiled with the first file, which can take longer than a test waits for a text.
beforeAll(async () => void (await loadMode(MODE_LOADERS, "text")), 60_000);
// jsdom has no layout.
Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);

async function open(agents?: FileAgents, disk = "# Plan\n\nThe lazy dog.\n") {
	const store = new EditorStore();
	const listeners = new Set<(event: never) => void>();
	const files = new NodeFiles({
		request: async <K extends RequestType>(type: K, params: Requests[K]) => {
			if (type === "fs.write") disk = (params as Requests["fs.write"]).data;
			if (type === "fs.read") return { encoding: "utf8", data: disk, stat: { size: disk.length, mtimeMs: 1, hash: disk } } as Results[K];
			if (type === "fs.write") return { stat: { size: 1, mtimeMs: 1, hash: disk } } as Results[K];
			return (
				type === "fs.watch" ? { watch: "w" } : type === "git.status" ? { top: "/r", branch: "main", entries: [], truncated: false } : {}
			) as Results[K];
		},
		onEvent: (listener) => {
			listeners.add(listener as (event: never) => void);
			return () => listeners.delete(listener as (event: never) => void);
		},
	});
	await store.setFiles(files);
	await store.open(PATH);
	function View() {
		const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		return (
			<OpenFile
				store={store}
				tab={tabs[0] as FileTab}
				nodeName="Mac Studio"
				connected={!offline}
				root="/r"
				branch="main"
				{...(agents ? { agents } : {})}
				comparison={null}
				onOpenCode={() => {}}
			/>
		);
	}
	render(<View />);
	await waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
	return {
		store,
		files,
		disk: () => disk,
		put(text: string) {
			disk = text;
			for (const listener of listeners) listener({ type: "fs.changed", watch: "w", path: PATH, kind: "change" } as never);
		},
	};
}
const state = () => document.querySelector("[data-file-state]")!.textContent;

describe("the bar", () => {
	it("explains why Review is unavailable on an older node and does not try to switch it", async () => {
		await open();
		const trigger = screen.getByRole("button", { name: "Agent edits: Direct" });
		fireEvent.click(trigger);
		expect(await screen.findByText("Update this node to use Review.")).toBeTruthy();
		expect(document.querySelector('[data-set-writes="review"]')?.getAttribute("aria-disabled")).toBe("true");
	});
	it("says where the file is, and that it is saved there", async () => {
		const { store } = await open();
		expect(document.querySelector("[data-file-bar]")!.textContent).toContain("Mac Studio/main/docs/plan.md");
		expect(state()).toBe("Saved on Mac Studio");
		// Narrow-width layout guard: breadcrumb clips its own overflow and keeps path + state shrinkable so they never overlap at 1180 px.
		const filePath = document.querySelector("[data-file-path]")!;
		const fileState = document.querySelector("[data-file-state]")!;
		expect(filePath.parentElement?.className).toContain("overflow-hidden");
		expect(filePath.parentElement?.className).toContain("min-w-0");
		expect(filePath.className).toContain("min-w-0");
		expect(fileState.className).toContain("min-w-0");
		expect(document.querySelector("[data-document-panel-toggle]")).toBeNull();
		act(() => store.editDocument(KEY, "# Plan\n\nA dog.\n"));
		expect(state()).toBe("Saving…");
		await act(async () => void (await store.setFiles(undefined)));
		expect(state()).toBe("Not saved: Mac Studio is offline");
	});
});

it("offers what fits what happened, and nothing for a file in order", async () => {
	const { store } = await open();
	const tab = store.tab(KEY) as FileTab;
	const bar = (change: Partial<FileTab>) => {
		cleanup();
		render(<DocumentDiskBar tab={{ ...tab, ...change }} store={store} nodeName="Mac Studio" connected />);
		return screen.queryAllByRole("button").map((button) => button.textContent);
	};
	const stat = { size: 1, mtimeMs: 1 };
	expect(bar({})).toEqual([]);
	const unsaved = { body: { ...tab.body, text: "mine" } as FileTab["body"] };
	expect(bar({ ...unsaved, disk: { kind: "changed", stat, text: "x" } })).toEqual(["Compare", "Use the file's", "Use mine"]);
	expect(bar({ disk: { kind: "changed", stat, text: "x", why: "branch", branch: "feature" } })).toEqual([
		"Compare",
		"Use the file's",
		"Use mine",
	]);
	expect(screen.getByRole("alert").textContent).toContain(
		"The branch is now feature. Your unsaved words in plan.md were typed on main, and the file is different now.",
	);
	const { saved } = tab.body as { saved: string };
	const typed = { ...tab.document!, branch: "main" };
	bar({ document: typed, disk: { kind: "changed", stat, text: saved, why: "branch", branch: "feature" } });
	expect(screen.getByRole("alert").textContent).toContain(
		"The branch is now feature. Your unsaved words in plan.md were typed on main. Nothing is saved",
	);
	bar({ document: typed, disk: { kind: "changed", stat, text: saved, why: "branch" } });
	expect(screen.getByRole("alert").textContent).toContain("The branch may have changed.");
	bar({ document: typed, disk: { kind: "changed", stat, text: saved, why: "branch", branch: `HEAD ${"b".repeat(40)}` } });
	expect(screen.getByRole("alert").textContent).toContain("Now commit bbbbbbb is checked out.");
	expect(bar({ disk: { kind: "changed", stat, text: saved, why: "sent" } })).toEqual(["Compare", "Use the file's", "Use mine"]);
	expect(screen.getByRole("alert").textContent).toContain("may have been saved on Mac Studio already");
	const words = () => screen.getByRole("alert").textContent;
	// The tab of this test has no unsaved words, which the bar must not claim.
	expect(bar({ disk: { kind: "changed", stat, text: "x" } })).toEqual(["Compare", "Use the file's"]);
	expect(words()).toContain("You have no unsaved words in it.");
	const at = new Date(2026, 11, 25, 21, 0).getTime();
	const back = { ...typed, restored: at };
	for (const why of ["branch", "sent", undefined] as const) {
		bar({ ...unsaved, document: back, disk: { kind: "changed", stat, text: "x", ...(why ? { why } : {}) } });
		expect(words()).toContain("Dec 25, 21:00");
		expect(document.querySelector("[data-text-restored]")).toBeNull();
	}
	const { branch: _, ...nowhere } = back;
	bar({ ...unsaved, document: nowhere, disk: { kind: "changed", stat, text: "x", why: "branch", branch: "feature" } });
	expect(words()).toContain(
		"The branch may have changed. Your unsaved words in plan.md were typed on Dec 25, 21:00, and the file is different now.",
	);
	bar({ ...unsaved, document: back, disk: { kind: "deleted" } });
	expect(words()).toContain("Your words, typed on Dec 25, 21:00, are still here.");
	expect(document.querySelector("[data-text-restored]")).toBeNull();
	expect(bar({ ...unsaved, document: back })).toEqual(["Take it out", "OK"]);
	expect(document.querySelector("[data-text-restored]")!.textContent).toContain("was not saved then. It is back here.");
	expect(bar({ disk: { kind: "deleted" } })).toEqual(["Write it again"]);
	expect(bar({ document: { marks: [], generation: 0, step: 0, unreadable: "is no longer UTF-8 text" } })).toEqual(["Copy my text"]);
});

it("hands a remark over with path, lines, and quote, and does not offer agents that have no such file", async () => {
	const ask = vi.fn(async () => true);
	await open({
		targets: [
			{ id: "here", label: "Atlas" },
			{ id: "there", label: "Nova", disabledReason: "Runs on Linux box, which does not have this file" },
		],
		activeId: "here",
		ask,
	});
	const prose = document.querySelector<HTMLElement>(".doc-prose")!;
	const words = prose.querySelector("p")!.firstChild!;
	act(() => {
		prose.focus();
		getSelection()!.setBaseAndExtent(words, 4, words, 12);
		document.dispatchEvent(new Event("selectionchange"));
	});
	const request = await screen.findByText("Request change");
	fireEvent.click(request);
	const field = await screen.findByLabelText("Remark for an agent", { selector: "textarea" });
	fireEvent.change(field, { target: { value: "Which dog?" } });
	fireEvent.click(document.querySelector("[data-remark-receiver]")!);
	const nova = await screen.findByText("Nova");
	expect(nova.closest("[role=menuitem]")!.getAttribute("aria-disabled")).toBe("true");
	expect(screen.getByText("Runs on Linux box, which does not have this file")).toBeTruthy();
	fireEvent.click(document.querySelector('[data-new-comment] button[type="submit"]')!);
	await waitFor(() =>
		expect(ask).toHaveBeenCalledWith("here", { path: PATH, startLine: 3, endLine: 3, snippet: "lazy dog" }, "Which dog?"),
	);
});

describe("the changes on the disk", () => {
	const TEXT = "# Plan\n\nThe lazy dog.\n\nOne item.\n";
	const q = (selector: string) => document.querySelector<HTMLElement>(selector);
	async function openOnDisk() {
		const disk = new Disk();
		disk.put(TEXT, PATH);
		const store = new EditorStore();
		await store.setFiles(disk.connect({ safeWrite: true }));
		await store.open(PATH);
		function View() {
			const { tabs } = useSyncExternalStore(store.subscribe, store.getSnapshot);
			return <OpenFile store={store} tab={tabs[0] as FileTab} nodeName="Mac Studio" connected comparison={null} onOpenCode={() => {}} />;
		}
		render(<View />);
		await waitFor(() => expect(q(".doc-prose")).toBeTruthy());
		return { disk };
	}
	const changed = (count: number) =>
		waitFor(() => expect(q("[data-file-changes]")?.dataset.fileChanges).toBe(String(count)), { timeout: 5_000 });
	const press = (selector: string) => act(async () => void fireEvent.click(q(selector)!));
	const none = () => waitFor(() => expect([q("[data-file-changes]"), q("[data-document-change]")]).toEqual([null, null]));

	it("are listed with their decision from the bar, and kept or reverted one by one", async () => {
		const { disk } = await openOnDisk();
		disk.put(TEXT.replace("lazy", "sleepy"), PATH);
		await changed(1);
		await press("[data-file-changes]");
		expect(q("[data-document-panel='changes'] [data-document-change]")!.textContent).toContain("lazy");
		expect(q("[data-keep-all-changes]")).toBeNull();
		await press("[data-keep-change]");
		await none();
		expect(disk.text(PATH)).toBe(TEXT.replace("lazy", "sleepy"));
		disk.put(TEXT.replace("lazy", "sleepy").replace("One item", "1 item"), PATH);
		await changed(1);
		await press("[data-revert-change]");
		await waitFor(() => expect(disk.text(PATH)).toBe(TEXT.replace("lazy", "sleepy")), { timeout: 5_000 });
		await none();
	}, 20_000);

	it("open the list when their words are pressed, where all can be kept at once", async () => {
		const { disk } = await openOnDisk();
		const now = TEXT.replace("lazy", "sleepy").replace("One item", "1 item");
		disk.put(now, PATH);
		await changed(2);
		const words = await waitFor(() => {
			const found = q(".doc-prose [data-old-words] [data-old]");
			expect(found).toBeTruthy();
			return found!;
		});
		expect(q("[data-document-panel]")).toBeNull();
		await act(async () => {
			fireEvent.mouseDown(words);
			fireEvent.click(words);
		});
		await waitFor(() => expect(q("[data-document-change][data-active='true']")).toBeTruthy());
		await press("[data-keep-all-changes]");
		await none();
		expect(disk.text(PATH)).toBe(now);
	}, 20_000);
});

describe("undo while the panel has the focus", () => {
	const PLAN = "# Plan\n\nThe lazy dog.\n\nA second line.\n";
	const NOW = "# Plan\n\nThe sleepy dog.\n\nA third line.\n";
	const press = async (key: string, init: KeyboardEventInit = {}) => {
		const event = new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true, ...init });
		await act(async () => void document.activeElement!.dispatchEvent(event));
		return event.defaultPrevented;
	};
	const cards = () => document.querySelectorAll("[data-document-panel='changes'] [data-document-change]").length;
	const click = async (selector: string) => {
		const button = document.querySelector<HTMLElement>(selector)!;
		await act(async () => {
			button.focus();
			button.click();
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	};
	const listed = async () => {
		const opened = await open(undefined, PLAN);
		await act(async () => {
			opened.put(NOW);
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		await waitFor(() => expect(document.querySelector("[data-file-changes='2']")).toBeTruthy());
		await click("[data-file-changes]");
		await waitFor(() => expect(cards()).toBe(2));
		return opened;
	};
	const text = (store: EditorStore) => ((store.tab(KEY) as FileTab).body as { text: string }).text;

	it("takes Revert back, also after the pressed card has gone, while Keep all is not undone", async () => {
		const { store } = await listed();
		await click("[data-revert-change]");
		expect(cards()).toBe(1);
		expect(document.activeElement!.closest("[data-document-panel]")).toBeTruthy();
		expect(await press("z")).toBe(true);
		expect(text(store)).toBe(NOW);
		await waitFor(() => expect(cards()).toBe(2));
		await click("[data-keep-all-changes]");
		await waitFor(() => expect(cards()).toBe(0));
		await press("z");
		expect(cards()).toBe(0);
		expect(text(store)).toBe(NOW);
	});

	it("listens to the menu too, and to nothing else", async () => {
		const { store } = await listed();
		await click("[data-revert-change]");
		const undo = (inputType: string) => {
			const event = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true });
			// As the browser does: not to the panel, which has the focus.
			act(() => void document.querySelector(".doc-prose")!.dispatchEvent(event));
			return event.defaultPrevented;
		};
		expect(undo("insertText")).toBe(false);
		expect(undo("historyUndo")).toBe(true);
		expect(text(store)).toBe(NOW);
		expect(undo("historyRedo")).toBe(true);
		expect(text(store)).not.toBe(NOW);
		expect(await press("z", { altKey: true })).toBe(false);
	});
});
