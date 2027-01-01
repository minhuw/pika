import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { Messenger } from "../src/components/Messenger";
import { MessageList } from "../src/components/messenger/MessageList";
import type { ChatMessage } from "../src/components/messenger/types";
import type { DirEntry } from "../src/nodes/contract";
import { Explorer, flattenFileTree } from "../src/nodes/FilePanel";
import { type FilesChannel, NodeFiles } from "../src/nodes/files";
import type { TreeSnapshot } from "../src/nodes/tree";
import { onlineSession, relayEvent } from "./support/fixtures";
import { mockLayout, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

function makeEntry(name: string, kind: DirEntry["kind"] = "file"): DirEntry {
	return { name, kind, size: kind === "dir" ? 0 : 128, mtimeMs: 1_700_000_000_000 };
}

function makeMockFiles(dirs: ReadonlyMap<string, { entries: DirEntry[]; truncated?: boolean; error?: string }>): NodeFiles {
	let watchSeq = 0;
	const channel: FilesChannel = {
		request: (async (type: string, params: Record<string, unknown>) => {
			if (type === "fs.readDir") {
				const path = String(params.path);
				const listing = dirs.get(path);
				if (!listing) throw new Error(`ENOENT: ${path}`);
				if (listing.error) throw new Error(listing.error);
				return { entries: listing.entries, truncated: Boolean(listing.truncated) };
			}
			if (type === "fs.watch") {
				return { watch: `w-${++watchSeq}` };
			}
			if (type === "fs.unwatch") {
				return {};
			}
			throw new Error(`Unexpected request: ${type}`);
		}) as FilesChannel["request"],
		onEvent: () => () => {},
	};
	return new NodeFiles(channel);
}

function makeChatMessage(index: number, extra: Partial<ChatMessage> = {}): ChatMessage {
	return {
		id: `m-${index}`,
		seq: index + 1,
		at: new Date(1_760_000_000_000 + index * 1_000).toISOString(),
		from: { kind: "session", sessionId: "s-lead", device: "mini", name: "Lead", project: "pika" },
		text: `Message payload ${index}`,
		urgent: false,
		hops: 1,
		...extra,
	};
}

function MessageListHarness({
	messages,
	initialHighlightedId = null,
	onJumpSpy,
	onAtBottomSpy,
}: {
	messages: readonly ChatMessage[];
	initialHighlightedId?: string | null;
	onJumpSpy?: (id: string) => void;
	onAtBottomSpy?: (atBottom: boolean) => void;
}) {
	const streamRef = useRef<HTMLDivElement>(null);
	const [highlightedId, setHighlightedId] = useState<string | null>(initialHighlightedId);
	const [scrolledUp, setScrolledUp] = useState(false);
	const messagesById = new Map(messages.map((message) => [message.id, message]));

	return (
		<MemoryRouter>
			<MessageList
				streamRef={streamRef}
				messages={messages}
				messagesById={messagesById}
				canLinkSession={() => false}
				now={1_760_001_000_000}
				readerMode={false}
				highlightedId={highlightedId}
				expanded={new Set()}
				scrolledUp={scrolledUp}
				roomLoadError={null}
				retryingRoom={false}
				onRetryRoom={() => {}}
				dmLoadError={null}
				retryingDm={false}
				onRetryDm={() => {}}
				emptyConversation={<div>Empty</div>}
				onAtBottomChange={(atBottom) => {
					setScrolledUp(!atBottom);
					onAtBottomSpy?.(atBottom);
				}}
				onJumpLatest={() => {
					setScrolledUp(false);
					streamRef.current?.scrollTo({ top: streamRef.current.scrollHeight });
				}}
				onRead={() => {}}
				onInspect={() => {}}
				onReply={() => {}}
				onJumpToMessage={(id) => {
					setHighlightedId(id);
					onJumpSpy?.(id);
				}}
			/>
		</MemoryRouter>
	);
}

let restoreLayout: (() => void) | null = null;
afterEach(() => {
	restoreLayout?.();
	restoreLayout = null;
});

describe("flattenFileTree", () => {
	it("flattens expanded nested dirs, dotfiles toggle, and status/notice rows deterministically", () => {
		const view: TreeSnapshot = {
			root: "/repo",
			expanded: new Set(["/repo", "/repo/src", "/repo/broken", "/repo/pending", "/repo/empty-dir"]),
			dirs: new Map([
				[
					"/repo",
					{
						status: "ready",
						watched: false,
						truncated: true,
						entries: [
							makeEntry("zeta.ts"),
							makeEntry(".env"),
							makeEntry("src", "dir"),
							makeEntry("broken", "dir"),
							makeEntry("pending", "dir"),
							makeEntry("empty-dir", "dir"),
						],
					},
				],
				[
					"/repo/src",
					{
						status: "ready",
						watched: true,
						truncated: false,
						entries: [makeEntry("index.ts"), makeEntry(".hidden.ts")],
					},
				],
				["/repo/broken", { status: "failed", watched: false, truncated: false, entries: [], error: "EACCES" }],
				["/repo/pending", { status: "loading", watched: false, truncated: false, entries: [] }],
				["/repo/empty-dir", { status: "ready", watched: true, truncated: false, entries: [makeEntry(".keep")] }],
			]),
		};

		const hiddenOff = flattenFileTree(view, "/repo", false);
		expect(hiddenOff.map((row) => `${row.kind}@${row.depth}:${row.key}`)).toEqual([
			"unwatched@0:unwatched:/repo",
			"dir@0:entry:/repo/broken",
			"error@1:error:/repo/broken",
			"dir@0:entry:/repo/empty-dir",
			"empty@1:empty:/repo/empty-dir",
			"dir@0:entry:/repo/pending",
			"loading@1:loading:/repo/pending",
			"dir@0:entry:/repo/src",
			"file@1:entry:/repo/src/index.ts",
			"file@0:entry:/repo/zeta.ts",
			"truncated@0:truncated:/repo",
		]);
		const emptyRow = hiddenOff.find((row) => row.kind === "empty");
		expect(emptyRow?.kind === "empty" && emptyRow.onlyDotfiles).toBe(true);

		const hiddenOn = flattenFileTree(view, "/repo", true);
		expect(hiddenOn.some((row) => row.kind === "file" && row.path === "/repo/.env")).toBe(true);
		expect(hiddenOn.some((row) => row.kind === "file" && row.path === "/repo/src/.hidden.ts")).toBe(true);
		expect(hiddenOn.some((row) => row.kind === "file" && row.path === "/repo/empty-dir/.keep")).toBe(true);
		expect(hiddenOn.some((row) => row.kind === "empty")).toBe(false);
	});
});

describe("FilePanel Explorer virtualization", () => {
	it("windows 600+ file rows to a bounded DOM slice under mockLayout while preserving ARIA, clicks, context menu, dotfiles, and keyboard nav", async () => {
		restoreLayout = mockLayout({ viewport: 520, rowHeight: 28 });
		const rootEntries: DirEntry[] = [
			makeEntry("dir-alpha", "dir"),
			makeEntry(".secret-config"),
			...Array.from({ length: 600 }, (_, i) => makeEntry(`file-${String(i).padStart(4, "0")}.ts`)),
		];
		const files = makeMockFiles(
			new Map([
				["/repo", { entries: rootEntries }],
				["/repo/dir-alpha", { entries: [makeEntry("nested-a.ts"), makeEntry("nested-b.ts")] }],
			]),
		);

		const opened: Array<{ path: string; how: string }> = [];
		function ExplorerHarness() {
			const [hidden, setHidden] = useState(false);
			return (
				<Explorer
					files={files}
					home="/home/dev"
					root="/repo"
					roots={[{ path: "/repo", label: "repo" }]}
					onRoot={() => {}}
					hidden={hidden}
					onHidden={setHidden}
					activePath="/repo/file-0000.ts"
					onOpenFile={(path, how) => opened.push({ path, how })}
				/>
			);
		}

		const { container } = render(<ExplorerHarness />);
		const tree = container.querySelector<HTMLElement>('[role="tree"][data-file-tree="/repo"]')!;
		expect(tree).toBeTruthy();

		await waitFor(() => {
			expect(tree.querySelectorAll('[role="treeitem"]').length).toBeGreaterThan(0);
		});

		const initialItems = [...tree.querySelectorAll<HTMLElement>('[role="treeitem"]')];
		// 520px viewport / 28px row = 19 visible + 12 overscan => well under 80 nodes out of 601 entries.
		expect(initialItems.length).toBeLessThan(80);
		expect(tree.querySelector('[data-tree-entry="/repo/file-0599.ts"]')).toBeNull();

		// ARIA & active selection preserved.
		const dirBtn = tree.querySelector<HTMLElement>('[data-tree-entry="/repo/dir-alpha"]')!;
		expect(dirBtn.getAttribute("aria-level")).toBe("1");
		expect(dirBtn.getAttribute("aria-expanded")).toBe("false");
		expect(dirBtn.getAttribute("data-kind")).toBe("dir");
		// Lucide chevron SVG uses Lucide classes rather than legacy 10x10 hand-drawn paths.
		expect(dirBtn.querySelector('svg[viewBox="0 0 10 10"]')).toBeNull();
		expect(container.querySelector('[data-file-root] svg[viewBox="0 0 10 10"]')).toBeNull();

		const file0 = tree.querySelector<HTMLElement>('[data-tree-entry="/repo/file-0000.ts"]')!;
		expect(file0.getAttribute("aria-selected")).toBe("true");
		expect(file0.getAttribute("aria-level")).toBe("1");
		fireEvent.click(file0);
		fireEvent.doubleClick(file0);
		expect(opened).toEqual([
			{ path: "/repo/file-0000.ts", how: "preview" },
			{ path: "/repo/file-0000.ts", how: "open" },
		]);

		// Expand directory via click -> child renders with aria-level="2".
		fireEvent.click(dirBtn);
		await waitFor(() => {
			const nested = tree.querySelector<HTMLElement>('[data-tree-entry="/repo/dir-alpha/nested-a.ts"]');
			expect(nested).toBeTruthy();
			expect(nested!.getAttribute("aria-level")).toBe("2");
		});
		expect(dirBtn.getAttribute("aria-expanded")).toBe("true");

		// Context menu opens on right-click.
		fireEvent.contextMenu(file0, { clientX: 40, clientY: 60 });
		expect(document.querySelector('[data-tree-menu="/repo/file-0000.ts"]')).toBeTruthy();
		fireEvent.keyDown(document.querySelector('[data-tree-menu="/repo/file-0000.ts"]')!, { key: "Escape" });

		// Dotfiles toggle reveals `.secret-config`.
		expect(tree.querySelector('[data-tree-entry="/repo/.secret-config"]')).toBeNull();
		fireEvent.click(container.querySelector("[data-show-hidden]")!);
		await waitFor(() => {
			expect(tree.querySelector('[data-tree-entry="/repo/.secret-config"]')).toBeTruthy();
		});

		// Scroll down to near the bottom of the 600+ file tree -> top unmounts, bottom mounts, still bounded.
		await act(async () => {
			tree.scrollTop = 15_080;
			tree.dispatchEvent(new Event("scroll"));
		});
		await waitFor(() => {
			expect(tree.querySelector('[data-tree-entry="/repo/file-0540.ts"]')).toBeTruthy();
		});
		expect(tree.querySelector('[data-tree-entry="/repo/file-0000.ts"]')).toBeNull();
		expect(tree.querySelectorAll('[role="treeitem"]').length).toBeLessThan(80);

		// Keyboard navigation: Home jumps back to the very first row, ArrowLeft collapses expanded dir, ArrowRight expands it again.
		const midItem = tree.querySelector<HTMLElement>('[data-tree-entry="/repo/file-0540.ts"]')!;
		midItem.focus();
		fireEvent.keyDown(midItem, { key: "Home" });
		await waitFor(() => {
			expect(tree.querySelector('[data-tree-entry="/repo/dir-alpha"]')).toBeTruthy();
		});
		const topDir = tree.querySelector<HTMLElement>('[data-tree-entry="/repo/dir-alpha"]')!;
		fireEvent.keyDown(topDir, { key: "ArrowLeft" });
		await waitFor(() => {
			expect(topDir.getAttribute("aria-expanded")).toBe("false");
		});
		fireEvent.keyDown(topDir, { key: "ArrowRight" });
		await waitFor(() => {
			expect(topDir.getAttribute("aria-expanded")).toBe("true");
		});
		fireEvent.keyDown(topDir, { key: "End" });
		await waitFor(() => {
			expect(tree.querySelector('[data-tree-entry="/repo/file-0599.ts"]')).toBeTruthy();
		});
		files.dispose();
	});

	it("gracefully renders all rows in plain jsdom without layout mocks (0x0 fallback)", async () => {
		const files = makeMockFiles(
			new Map([["/repo", { entries: Array.from({ length: 40 }, (_, i) => makeEntry(`item-${String(i).padStart(2, "0")}.ts`)) }]]),
		);

		const { container } = render(
			<Explorer
				files={files}
				home="/home/dev"
				root="/repo"
				roots={[{ path: "/repo", label: "repo" }]}
				onRoot={() => {}}
				hidden={false}
				onHidden={() => {}}
				onOpenFile={() => {}}
			/>,
		);

		await waitFor(() => {
			expect(container.querySelectorAll('[role="treeitem"]').length).toBe(40);
		});
		expect(container.querySelector('[data-tree-entry="/repo/item-39.ts"]')).toBeTruthy();
		files.dispose();
	});
});

describe("MessageList virtualization", () => {
	it("goes to the end of a stream that fitted by its estimate and is taller once its rows are measured", async () => {
		restoreLayout = mockLayout({ viewport: 800, rowHeight: 100 });
		const { container } = render(<MessageListHarness messages={Array.from({ length: 3 }, (_, i) => makeChatMessage(i))} />);
		const stream = container.querySelector<HTMLElement>("[data-imessage-stream]")!;
		await waitFor(() => expect(stream.scrollHeight).toBe(900));
		expect(stream.scrollTop).toBe(100);
	});

	it("windows 600 messages to a bounded DOM slice under mockLayout, preserves scroll state, and supports reply jump to unmounted messages", async () => {
		restoreLayout = mockLayout({ viewport: 800, rowHeight: 100 });
		const messages: ChatMessage[] = Array.from({ length: 600 }, (_, i) => makeChatMessage(i, i === 599 ? { replyTo: "m-5" } : {}));
		const jumps: string[] = [];
		const bottomStates: boolean[] = [];

		const { container } = render(
			<MessageListHarness
				messages={messages}
				onJumpSpy={(id) => jumps.push(id)}
				onAtBottomSpy={(atBottom) => bottomStates.push(atBottom)}
			/>,
		);

		const stream = container.querySelector<HTMLElement>("[data-imessage-stream]")!;
		expect(stream).toBeTruthy();

		await waitFor(() => {
			expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeGreaterThan(0);
		});
		expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeLessThan(60);
		expect(stream.querySelector('[data-imessage-bubble="m-0"]')).toBeTruthy();
		expect(stream.querySelector('[data-imessage-bubble="m-599"]')).toBeNull();

		// Scroll down to the last message -> top unmounts, m-599 mounts, window stays bounded.
		await act(async () => {
			stream.scrollTop = stream.scrollHeight - stream.clientHeight;
			stream.dispatchEvent(new Event("scroll"));
		});
		await waitFor(() => {
			expect(stream.querySelector('[data-imessage-bubble="m-599"]')).toBeTruthy();
		});
		expect(stream.querySelector('[data-imessage-bubble="m-0"]')).toBeNull();
		expect(stream.querySelector('[data-imessage-bubble="m-5"]')).toBeNull();
		expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeLessThan(60);
		expect(bottomStates.at(-1)).toBe(true);

		// Jump from m-599's reply context back to unmounted m-5 via virtualizer.scrollToIndex.
		const replyJumpBtn = stream.querySelector<HTMLButtonElement>('[data-imessage-reply-context="m-5"] button')!;
		expect(replyJumpBtn).toBeTruthy();
		fireEvent.click(replyJumpBtn);

		await waitFor(() => {
			const jumped = stream.querySelector('[data-imessage-bubble="m-5"]');
			expect(jumped).toBeTruthy();
			expect(jumped!.hasAttribute("data-highlighted")).toBe(true);
		});
		expect(jumps).toEqual(["m-5"]);
		expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeLessThan(60);
		expect(bottomStates.at(-1)).toBe(false);
	});

	it("mounts full Messenger sticky-at-bottom with 500 pre-loaded DM events in a bounded virtual window", async () => {
		restoreLayout = mockLayout({ viewport: 800, rowHeight: 100 });
		const events = Array.from({ length: 500 }, (_, i) =>
			relayEvent(`dm-${500 - i}`, (i + 1) * 1_000, {
				from: { kind: "session", sessionId: "s-web", device: "mini", name: "Frontend" },
				to: { sessionId: "s-rev", name: "Reviewer" },
				text: `DM payload ${500 - i}`,
			}),
		);
		const sessions = [onlineSession("s-web", { name: "Frontend" })];
		const server = createFakeServer({ online: sessions, relayEvents: events });
		const { container } = renderWithApi(
			<Messenger
				sessions={sessions}
				events={events}
				now={Date.now()}
				selectedThread={{ kind: "dm", sessionId: "s-web" }}
				hasUrlSelection
			/>,
			server.fetch,
			"/chatrooms?dm=s-web",
		);

		const stream = container.querySelector<HTMLElement>("[data-imessage-stream]")!;
		await waitFor(() => {
			expect(stream.querySelector('[data-imessage-bubble="dm-500"]')).toBeTruthy();
		});
		expect(stream.querySelector('[data-imessage-bubble="dm-1"]')).toBeNull();
		expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeLessThan(60);
	});

	it("scrolls to an unmounted message when highlightedId changes externally (e.g. from MessageReader)", async () => {
		restoreLayout = mockLayout({ viewport: 800, rowHeight: 100 });
		const messages = Array.from({ length: 500 }, (_, i) => makeChatMessage(i));
		let setExternalHighlight: ((id: string | null) => void) | undefined;

		function ExternalJumpHarness() {
			const streamRef = useRef<HTMLDivElement>(null);
			const [highlightedId, setHighlightedId] = useState<string | null>(null);
			setExternalHighlight = setHighlightedId;
			return (
				<MemoryRouter>
					<MessageList
						streamRef={streamRef}
						messages={messages}
						messagesById={new Map(messages.map((m) => [m.id, m]))}
						canLinkSession={() => false}
						now={1_760_001_000_000}
						readerMode
						highlightedId={highlightedId}
						expanded={new Set()}
						scrolledUp={false}
						roomLoadError={null}
						retryingRoom={false}
						onRetryRoom={() => {}}
						dmLoadError={null}
						retryingDm={false}
						onRetryDm={() => {}}
						emptyConversation={<div>Empty</div>}
						onAtBottomChange={() => {}}
						onJumpLatest={() => {}}
						onRead={() => {}}
						onInspect={() => {}}
						onReply={() => {}}
						onJumpToMessage={() => {}}
					/>
				</MemoryRouter>
			);
		}

		const { container } = render(<ExternalJumpHarness />);
		const stream = container.querySelector<HTMLElement>("[data-imessage-stream]")!;
		await waitFor(() => {
			expect(stream.querySelector('[data-imessage-bubble="m-0"]')).toBeTruthy();
		});
		expect(stream.querySelector('[data-imessage-bubble="m-420"]')).toBeNull();

		act(() => {
			setExternalHighlight?.("m-420");
		});
		await waitFor(() => {
			const target = stream.querySelector('[data-imessage-bubble="m-420"]');
			expect(target).toBeTruthy();
			expect(target!.hasAttribute("data-highlighted")).toBe(true);
		});
		expect(stream.querySelectorAll("[data-imessage-bubble]").length).toBeLessThan(60);
	});

	it("gracefully renders all messages in plain jsdom without layout mocks (0x0 fallback)", () => {
		const messages = Array.from({ length: 50 }, (_, i) => makeChatMessage(i));
		const { container } = render(<MessageListHarness messages={messages} />);
		expect(container.querySelectorAll("[data-imessage-bubble]").length).toBe(50);
		expect(container.querySelector('[data-imessage-bubble="m-49"]')).toBeTruthy();
	});
});
