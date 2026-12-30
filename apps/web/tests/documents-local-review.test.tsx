// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, expect, it, vi } from "vitest";
import OpenFile from "../src/documents/OpenFile";
import type { FileProposal, FileReview, NodeEvent, Requests, RequestType, Results } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { ReviewCopies } from "../src/nodes/ReviewCopies";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import { liveFileChip } from "../src/nodes/workspace/fileReview";
import { Disk } from "./support/disk";
import "./support/text-document";

const path = "/repo/notes.md";
const original = "# Plan\n\nSeats 120\n";
const change = original.replace("120", "96");
afterEach(cleanup);
Range.prototype.getBoundingClientRect ??= () => new DOMRect(0, 0, 10, 10);

function View({ store, branch = "main" }: { store: EditorStore; branch?: string }) {
	const { tabs, offline } = useSyncExternalStore(store.subscribe, store.getSnapshot);
	return (
		<OpenFile
			store={store}
			tab={tabs[0] as FileTab}
			nodeName="Studio"
			connected={!offline}
			branch={branch}
			comparison={null}
			onOpenCode={() => {}}
		/>
	);
}

async function setup(gate?: Promise<void>) {
	const disk = new Disk();
	const item: FileProposal = {
		id: "draft",
		agentId: "writer",
		name: "Atlas",
		sessionId: "thread",
		createdAt: 1,
		updatedAt: 1,
		state: "open",
		tree: "/copy",
		copyPath: "/copy/notes.md",
		basePath: "/base",
	};
	disk.put(original);
	disk.put(original, item.basePath);
	disk.put(change, item.copyPath);
	const list: FileReview = { path, mode: "direct", proposals: [] };
	const channel = disk.connect().channel;
	const events = new Set<(event: NodeEvent) => void>();
	const commands: Requests["review.set"]["change"][] = [];
	const files = new NodeFiles(
		{
			onEvent(listener) {
				events.add(listener);
				const stop = channel.onEvent(listener);
				return () => {
					events.delete(listener);
					stop();
				};
			},
			async request<K extends RequestType>(type: K, params: Requests[K]): Promise<Results[K]> {
				if (type === "review.list") {
					await gate;
					return structuredClone("path" in params ? list : { documents: [list] }) as Results[K];
				}
				if (type === "review.set") {
					const { change } = params as Requests["review.set"];
					commands.push(change);
					if (change.kind === "mode") list.mode = change.mode;
					if (change.kind === "discard") list.proposals = [];
					return structuredClone(list) as Results[K];
				}
				return channel.request(type, params);
			},
		},
		{ fileReview: true },
	);
	const store = new EditorStore();
	await store.setFiles(files);
	await store.open(path);
	const changed = () =>
		act(() => {
			for (const fn of events) fn({ type: "review.changed", path });
		});
	return { disk, files, item, list, store, commands, changed };
}

it("follows the switch and proposals of another window and keeps Proposed off disk", async () => {
	const { disk, item, list, store, changed } = await setup();
	render(<View store={store} />);
	await screen.findByRole("button", { name: "Agent edits: Direct" });
	list.mode = "review";
	list.proposals = [item];
	changed();
	await screen.findByRole("button", { name: "Agent edits: Review" });
	await screen.findByRole("button", { name: "Next change, 1 waiting" });
	fireEvent.click(screen.getByText("Proposed"));
	await waitFor(() => expect(document.querySelector(".doc-prose")?.textContent).toContain("96"));
	expect(disk.writes).toEqual([]);
	expect(disk.text()).toBe(original);
	fireEvent.click(screen.getByText("Current"));
	await waitFor(() => expect(document.querySelector(".doc-prose")?.textContent).toContain("120"));
	expect(disk.writes).toEqual([]);
});

it("a folder without Git says why the switch is unavailable", async () => {
	const { list, store } = await setup();
	list.issue = "Review needs a Git checkout with a commit.";
	render(<View store={store} />);
	fireEvent.click(await screen.findByRole("button", { name: "Agent edits: Direct" }));
	expect(await screen.findByText(list.issue)).toBeTruthy();
});

it("a lost file remains discoverable from Files and discarding its copy always asks", async () => {
	const { list, item, commands, files } = await setup();
	list.proposals = [{ ...item, issue: "File was renamed", otherFiles: ["output.txt"], otherFileCount: 1 }];
	const open = vi.fn();
	render(<ReviewCopies files={files} open={open} />);
	fireEvent.click(await screen.findByText("Review copies · 1"));
	fireEvent.click(screen.getByText("Open copy"));
	expect(open).toHaveBeenCalledWith(item.copyPath);
	fireEvent.click(screen.getByText("Discard"));
	expect(await screen.findByText("output.txt")).toBeTruthy();
	expect(commands).toEqual([]);
	fireEvent.click(screen.getByText("Cancel"));
	expect(commands).toEqual([]);
	fireEvent.click(screen.getByText("Discard"));
	fireEvent.click(screen.getAllByText("Discard").at(-1)!);
	await waitFor(() => expect(commands).toEqual([{ kind: "discard", proposalId: item.id, remove: true }]));
});

it("sends the automatic Markdown chip to the existing agent with only that agent's copy path", async () => {
	const { files, list, item, commands } = await setup();
	list.mode = "review";
	list.proposals = [item];
	const chip = liveFileChip(
		files,
		{ path, startLine: 3, snippet: "Seats 120" },
		{ agentId: item.agentId, sessionId: item.sessionId },
		vi.fn(),
	);
	const onSubmit = vi.fn();
	render(<ComposerDock onSubmit={onSubmit} surfaceChips={[chip]} />);
	const field = document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
	fireEvent.change(field, { target: { value: "Please check" } });
	expect(commands).toEqual([]);
	fireEvent.keyDown(field, { key: "Enter" });
	await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
	const { message } = onSubmit.mock.calls[0]![0];
	expect(message).toContain(item.copyPath);
	expect(message).not.toContain(path);
	expect(message).toContain("Please check");
	expect(commands).toEqual([{ kind: "prepare", agentId: item.agentId, sessionId: item.sessionId }]);
});

it("never reports Direct before the shared switch is known", async () => {
	let release!: () => void;
	const { list, store } = await setup(
		new Promise<void>((resolve) => {
			release = resolve;
		}),
	);
	list.mode = "review";
	render(<View store={store} />);
	await waitFor(() => expect(document.querySelector("[data-file-bar]")).toBeTruthy());
	expect(screen.queryByRole("button", { name: "Agent edits: Direct" })).toBeNull();
	expect(document.querySelector("[data-agent-writes]:enabled")).toBeNull();
	release();
	expect(await screen.findByRole("button", { name: "Agent edits: Review" })).toBeTruthy();
});

it("requires confirmation before rejecting several places", async () => {
	const { list, store, disk, item, commands } = await setup();
	list.proposals = [item];
	disk.put(change.replace("Plan", "Overview"), item.copyPath);
	render(<View store={store} />);
	await screen.findByRole("button", { name: "Next change, 2 waiting" });
	fireEvent.click(document.querySelector("[data-change-menu]")!);
	fireEvent.click(await screen.findByText("Reject all"));
	await screen.findByRole("dialog");
	expect(commands).toHaveLength(0);
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	expect(commands).toHaveLength(0);
});

it("attributes a new image only to the edit containing its reference", async () => {
	const { list, store, disk, item } = await setup();
	list.proposals = [{ ...item, pictures: [{ path: "img/photo.png" }] }];
	disk.put(original.replace("Plan", "Overview") + "\n![东门](img/photo.png)\n", item.copyPath);
	render(<View store={store} />);
	await screen.findByRole("button", { name: "Next change, 2 waiting" });
	fireEvent.click(document.querySelector("[data-next-change]")!);
	await waitFor(() => expect(document.querySelector("[data-proposal]")).toBeTruthy());
	const card = () => document.querySelector("[data-proposal]")!.textContent;
	expect(card()).not.toContain("photo.png");
	fireEvent.click(document.querySelector("[data-next-change]")!);
	await waitFor(() => expect(card()).toContain("Includes picture"));
});

it("keeps each rejected comparison in History, with both versions available to copy", async () => {
	const { list, store, disk, item, commands } = await setup();
	list.proposals = [item];
	disk.put(change.replace("Plan", "Overview"), item.copyPath);
	render(<View store={store} />);
	await screen.findByRole("button", { name: "Next change, 2 waiting" });
	fireEvent.click(document.querySelector("[data-change-menu]")!);
	fireEvent.click(await screen.findByText("Reject all"));
	const dialog = await screen.findByRole("dialog");
	fireEvent.click(Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "Reject all")!);
	await waitFor(() => expect(commands[0]?.kind).toBe("reject"));
	fireEvent.click(document.querySelector("[data-file-menu]")!);
	await waitFor(() => expect(document.querySelector("[data-file-history]")).toBeTruthy());
	fireEvent.click(document.querySelector("[data-file-history]")!);
	fireEvent.click(await screen.findByText("Rejected text"));
	expect(screen.getAllByRole("button", { name: "Copy before" })).toHaveLength(2);
	expect(screen.getAllByRole("button", { name: "Copy proposed" })).toHaveLength(2);
	const pairs = Array.from(document.querySelectorAll("[data-recent-decisions] details > div"), (el) =>
		Array.from(el.querySelectorAll("p"), (p) => p.textContent),
	);
	expect(pairs).toEqual([
		["Plan", "Overview"],
		["120", "96"],
	]);
	expect(disk.writes).toEqual([]);
});

it("folds Current | Proposed into the Review menu and shortens the count in a narrow file bar", async () => {
	const { list, store, disk, item } = await setup();
	list.mode = "review";
	list.proposals = [item];
	disk.put(change.replace("Plan", "Overview"), item.copyPath);
	const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		if (this.hasAttribute("data-file-bar")) return new DOMRect(0, 0, 408, 44);
		return new DOMRect(0, 0, 0, 0);
	});
	try {
		render(<View store={store} />);
		await screen.findByRole("button", { name: "Next change, 2 proposals waiting" });
		expect(document.querySelector('[role="radiogroup"][aria-label="Show document"]')).toBeNull();
		expect(document.querySelector("[data-next-change]")!.textContent).toBe("2");
		fireEvent.click(screen.getByRole("button", { name: "Agent edits: Review" }));
		const proposed = await screen.findByRole("menuitemradio", { name: "Proposed" });
		fireEvent.click(proposed);
		await waitFor(() => expect(document.querySelector(".doc-prose")?.textContent).toContain("Overview"));
		expect(screen.getByRole("button", { name: "Agent edits: Review · Proposed" })).toBeTruthy();
	} finally {
		rectSpy.mockRestore();
	}
});

it("unblocks Review automatically when the worktree switches away and back to the original branch without changing the file", async () => {
	const { list, store, item } = await setup();
	list.mode = "review";
	list.proposals = [item];
	const { rerender } = render(<View store={store} branch="main" />);
	await screen.findByRole("button", { name: "Next change, 1 waiting" });
	// Switch to another branch where the file text is identical (tab.document.branch does not change).
	item.issue = "The checkout or branch changed. Review the original branch before accepting.";
	rerender(<View store={store} branch="other" />);
	fireEvent.click(document.querySelector("[data-next-change]")!);
	await waitFor(() => expect(document.querySelector("[data-proposal]")?.textContent).toContain("The checkout or branch changed."));
	// Switch back to main: Review must reload and clear the branch warning without reopening the file.
	delete item.issue;
	rerender(<View store={store} branch="main" />);
	await waitFor(() => expect(document.querySelector("[data-proposal]")?.textContent).not.toContain("The checkout or branch changed."));
	expect(screen.getByRole("button", { name: "Accept" }).hasAttribute("disabled")).toBe(false);
});
