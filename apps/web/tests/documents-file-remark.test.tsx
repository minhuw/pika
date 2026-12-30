// @vitest-environment jsdom
/** The words of a remark on a file that was not handed to an agent yet: where they are after the field went away. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OpenFile from "../src/documents/OpenFile";
import type { NodesClient } from "../src/nodes/client";
import type { FileTab } from "../src/nodes/editor";
import { EditorStores } from "../src/nodes/editor-stores";
import { createMemoryKeptStorage, KeptTexts } from "../src/nodes/kept-text";
import type { FileAgents } from "../src/nodes/workspace/fileAgents";
import { Disk } from "./support/disk";
import "./support/text-document";

const PATH = "/repo/plan.md";
const TEXT = "# Plan\n\nThe lazy dog.\n\nOne item.\n";
const ALICE = "https://pika.test/u/alice/api/v1/";
// jsdom has no layout.
Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);

const opened: EditorStores[] = [];
const closeWindow = () => {
	cleanup();
	for (const stores of opened.splice(0)) stores.dispose();
};
beforeEach(() => localStorage.clear());
afterEach(closeWindow);

const field = () => screen.queryByLabelText<HTMLTextAreaElement>("Remark for an agent", { selector: "textarea" });
const shown = (words: string) => waitFor(() => expect(field()?.value).toBe(words));
const reason = () => document.querySelector("[data-new-comment] [role=alert]")?.textContent;
const send = () => act(async () => void fireEvent.keyDown(field()!, { key: "Enter" }));
const kept = () => Object.entries({ ...localStorage }).filter(([, value]) => String(value).includes("Which dog?"));
const taking = (ask: FileAgents["ask"] = async () => true): FileAgents => ({
	targets: [{ id: "here", label: "Atlas" }],
	activeId: "here",
	ask,
});

/** A window of the app with the file open in the document editor. */
async function open({
	disk = new Disk(),
	scope = ALICE,
	node = "mac",
	path = PATH,
	agents = taking(),
}: {
	disk?: Disk;
	scope?: string;
	node?: string;
	path?: string;
	agents?: FileAgents;
} = {}) {
	if (disk.text(path) === undefined) disk.put(TEXT, path);
	const stores = new EditorStores(
		scope,
		() => new KeptTexts(createMemoryKeptStorage(), { take: async () => () => {}, taken: async () => new Set() }),
	);
	opened.push(stores);
	const files = disk.connect({ safeWrite: true });
	const client = { files: () => files, subscribe: () => () => {}, getSnapshot: () => ({ nodes: [] }) } as unknown as NodesClient;
	const store = stores.for(node, client);
	await store.open(path);
	function View({ is, by }: { is: "document" | "comparing" | "away"; by: FileAgents | null }) {
		const { tabs } = useSyncExternalStore(store.subscribe, store.getSnapshot);
		const tab = tabs[0] as FileTab;
		if (is === "away") return null;
		const now: FileTab =
			is === "comparing" ? { ...tab, compare: true, disk: { kind: "changed", stat: { size: 1, mtimeMs: 1 }, text: "x" } } : tab;
		return (
			<OpenFile
				store={store}
				tab={now}
				nodeName="Mac Studio"
				connected
				{...(by ? { agents: by } : {})}
				comparison={<p data-comparison="" />}
				onOpenCode={() => {}}
			/>
		);
	}
	const view = render(<View is="document" by={agents} />);
	const ready = () => waitFor(() => expect(document.querySelector(".doc-prose")).toBeTruthy());
	await ready();
	const show = async (is: "document" | "comparing" | "away", by: FileAgents | null = agents) => {
		await act(async () => view.rerender(<View is={is} by={by} />));
		if (is === "document") await ready();
	};
	return { disk, store, show };
}
const button = () => document.querySelector<HTMLElement>("[data-file-remark]");
const press = () => act(async () => void fireEvent.click(button()!));
const leaveField = () => act(async () => void fireEvent.keyDown(field()!, { key: "Escape" }));
/** Nothing covers the text by itself; the button in the bar opens the field. */
async function reopen() {
	await waitFor(() => expect(button()).toBeTruthy());
	expect(field()).toBeNull();
	await press();
}
/** Selects "lazy dog", or "item" of the second paragraph. */
function select(paragraph = 0) {
	const prose = document.querySelector<HTMLElement>(".doc-prose")!;
	const text = prose.querySelectorAll("p")[paragraph]!.firstChild!;
	act(() => {
		prose.focus();
		getSelection()!.setBaseAndExtent(text, 4, text, paragraph ? 8 : 12);
		document.dispatchEvent(new Event("selectionchange"));
	});
}
/** Selects the words and writes the remark. */
async function write(words = "Which dog?", paragraph = 0) {
	select(paragraph);
	fireEvent.click(await screen.findByText("Request change"));
	await waitFor(() => expect(field()).toBeTruthy());
	if (words) fireEvent.change(field()!, { target: { value: words } });
}

describe("a remark that was not sent is there again, without selecting its words,", () => {
	it("after another tab, or the file as code", async () => {
		const { show } = await open();
		await write();
		await show("away");
		expect(field()).toBeNull();
		await show("document");
		await reopen();
		await shown("Which dog?");
	});
	it("after a comparison", async () => {
		const { show } = await open();
		await write();
		await show("comparing");
		expect([field(), document.querySelector("[data-comparison]") !== null]).toEqual([null, true]);
		await show("document");
		await shown("Which dog?");
	});
	it("after a reload, for the same place in a file that changed meanwhile", async () => {
		const { disk } = await open();
		await write();
		closeWindow();
		disk.put(`New first line.\n\n${TEXT}`, PATH);
		const ask = vi.fn(async () => true);
		await open({ disk, agents: taking(ask) });
		await reopen();
		await shown("Which dog?");
		await send();
		expect(ask).toHaveBeenCalledWith("here", { path: PATH, startLine: 5, endLine: 5, snippet: "lazy dog" }, "Which dog?");
	});
	it("after its words were edited and the page was loaded again", async () => {
		const { disk, store } = await open();
		await write();
		act(() => store.editDocument(`file:${PATH}`, TEXT.replace("lazy dog", "lazy old dog")));
		await waitFor(() => expect(disk.text(PATH)).toContain("lazy old dog"), { timeout: 5_000 });
		closeWindow();
		const ask = vi.fn(async () => true);
		await open({ disk, agents: taking(ask) });
		await reopen();
		await shown("Which dog?");
		await send();
		expect(ask).toHaveBeenCalledWith("here", expect.objectContaining({ snippet: "lazy old dog" }), "Which dog?");
	});
	it("with a button in the bar that gives the field the focus", async () => {
		await open();
		expect(button()).toBeNull();
		await write();
		(document.activeElement as HTMLElement).blur();
		expect(button()!.textContent).toBe("Remark not sent");
		await press();
		expect(document.activeElement).toBe(field());
	});
	it("while no agent can take it", async () => {
		const { show } = await open();
		await write();
		await show("document", null);
		expect(field()?.value).toBe("Which dog?");
		expect(reason()).toContain("No agent");
		await show("document");
		expect([field()?.value, reason()]).toEqual(["Which dog?", undefined]);
	});
});

it("is never shown for another account, node or file, nor among the drafts of documents", async () => {
	const { disk } = await open();
	await write();
	expect(kept()).toHaveLength(1);
	expect(kept()[0]![0]).not.toMatch(/^pika-document-draft:/);
	for (const other of [{ scope: "https://pika.test/u/bob/api/v1/" }, { node: "linux" }, { path: "/repo/other.md" }]) {
		closeWindow();
		await open({ disk, ...other });
		expect([field(), document.querySelector("[data-file-remark]")]).toEqual([null, null]);
	}
	closeWindow();
	await open({ disk });
	await reopen();
	await shown("Which dog?");
});

describe("sending", () => {
	it("keeps the text, with the reason, when the words it is about are gone", async () => {
		const ask = vi.fn(async () => true);
		const { store } = await open({ agents: taking(ask) });
		await write();
		act(() => store.editDocument(`file:${PATH}`, TEXT.replace("The lazy dog.\n\n", "")));
		await send();
		expect(ask).not.toHaveBeenCalled();
		expect(field()?.value).toBe("Which dog?");
		expect(reason()).toContain("no longer in the file");
		expect(kept()).toHaveLength(1);
		act(() => store.editDocument(`file:${PATH}`, TEXT));
		await send();
		expect(ask).toHaveBeenCalledWith("here", expect.objectContaining({ snippet: "lazy dog" }), "Which dog?");
	});
	it("takes the remark from the device only when an agent has it", async () => {
		const answers: ((taken: boolean) => void)[] = [];
		const { disk } = await open({ agents: taking(() => new Promise((done) => answers.push(done))) });
		await write();
		await send();
		expect([field(), kept().length]).toEqual([null, 1]);
		await act(async () => answers[0]!(false));
		await shown("Which dog?");
		expect(document.querySelector("[data-document-notice=error]")!.textContent).toContain("still here");
		await send();
		await act(async () => answers[1]!(true));
		expect([field(), kept().length]).toEqual([null, 0]);
		closeWindow();
		await open({ disk });
		expect([field(), button()]).toEqual([null, null]);
	});
	it("keeps it when the way to the agent fails", async () => {
		await open({ agents: taking(() => Promise.reject(new Error("No way"))) });
		await write();
		await send();
		await shown("Which dog?");
		expect(document.querySelector("[data-document-notice=error]")!.textContent).toContain("No way");
	});
});

describe("out of the way", () => {
	it.each(["Escape", "Cancel"])("%s closes the field and keeps the words, also after a reload", async (by) => {
		const { disk } = await open();
		await write();
		if (by === "Escape") await leaveField();
		else await act(async () => void fireEvent.click(screen.getByText("Cancel")));
		expect([field(), kept().length]).toEqual([null, 1]);
		await press();
		expect([field()?.value, document.activeElement === field()]).toEqual(["Which dog?", true]);
		await leaveField();
		closeWindow();
		await open({ disk });
		await reopen();
		await shown("Which dog?");
	});
	it("an Escape of an input method does nothing, and an untouched or emptied field leaves nothing", async () => {
		const { disk } = await open();
		const before = { ...localStorage };
		await write("");
		await leaveField();
		expect([field(), button(), { ...localStorage }]).toEqual([null, null, before]);
		await write();
		fireEvent.keyDown(field()!, { key: "Escape", isComposing: true, keyCode: 229 });
		expect(field()?.value).toBe("Which dog?");
		fireEvent.change(field()!, { target: { value: "" } });
		await leaveField();
		expect([field(), button(), kept()]).toEqual([null, null, []]);
		closeWindow();
		await open({ disk });
		expect([field(), button()]).toEqual([null, null]);
	});
	it("is discarded for good only after a question", async () => {
		await open();
		await write();
		const discard = () => document.querySelector("[data-new-comment] [data-discard-draft]");
		await act(async () => void fireEvent.click(document.querySelector("[data-new-comment] [data-ask-discard]")!));
		expect([field()?.value, kept().length]).toEqual(["Which dog?", 1]);
		await act(async () => void fireEvent.click(discard()!));
		expect([field(), button(), kept().length]).toEqual([null, null, 0]);
	});
	it("leaves the bar for a selection, and a second remark on other words loses neither", async () => {
		const asked: unknown[] = [];
		await open({ agents: taking(async (_id, { snippet }, words) => (asked.push([snippet, words]), true)) });
		await write();
		await leaveField();
		await write("How many?", 1);
		expect(field()?.value).toBe("How many?");
		expect(button()!.textContent).toBe("2 remarks not sent");
		await leaveField();
		const seen = new Set<string>();
		for (let i = 0; i < 2; i++) {
			await press();
			seen.add(field()!.value);
		}
		expect([...seen].sort()).toEqual(["How many?", "Which dog?"]);
		// Each goes with its own words.
		await send();
		expect(button()!.textContent).toBe("Remark not sent");
		await press();
		await send();
		expect(asked.sort()).toEqual([
			["item", "How many?"],
			["lazy dog", "Which dog?"],
		]);
		expect([field(), button()]).toEqual([null, null]);
	});
	it("goes on with its text when the same words are selected again", async () => {
		await open();
		await write();
		await leaveField();
		await write("");
		expect(field()?.value).toBe("Which dog?");
		expect(button()!.textContent).toBe("Remark not sent");
	});
	it("closes when another window has sent it", async () => {
		const { disk } = await open();
		await write();
		// Window 1 closes so the remark becomes returned; then Window 1 reloads and opens it while Window 2 sends it.
		closeWindow();
		await open({ disk });
		await reopen();
		await shown("Which dog?");
		const [[key, raw]] = kept() as [[string, string]];
		const row = JSON.parse(raw) as { address: string; id: string; rev: number };
		await act(async () => {
			localStorage.setItem(
				key,
				JSON.stringify({ v: 1, address: row.address, id: row.id, rev: row.rev + 1, lastBy: "other", removed: true, at: Date.now() }),
			);
			window.dispatchEvent(new StorageEvent("storage", { key }));
		});
		await waitFor(() => expect([field(), button()]).toEqual([null, null]));
	});
});
