import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiContext, PikaApi } from "../src/lib/api";
import type { AgentAttachEntry } from "../src/nodes/contract";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { extractSessionMemoryRefs, type InspectorMemoryItem, MAX_MEMORY_OVERVIEW_ROWS } from "../src/nodes/workspace/inspectorMemory";
import type { OrchestrationSelection } from "../src/nodes/workspace/orchestration";
import { installMatchMedia } from "./support/media";

const noop = () => {};
const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function makeToolResultEntry(
	id: string,
	toolName: string,
	details: Record<string, unknown>,
	extra?: { isError?: boolean; timestamp?: number },
): AgentAttachEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(extra?.timestamp ?? 1_770_000_000_000).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: `tc-${id}`,
			toolName,
			content: [{ type: "text", text: "ok" }],
			details,
			isError: extra?.isError ?? false,
			timestamp: extra?.timestamp ?? 1_770_000_000_000,
		},
	} as unknown as AgentAttachEntry;
}

function makeMemoryItem(id: string, overrides: Partial<InspectorMemoryItem> = {}): InspectorMemoryItem {
	return {
		id,
		title: `Note ${id}`,
		hook: `Hook summary for ${id}`,
		body: `Detailed body for **${id}**.`,
		scopeKey: "project:pika",
		scopeKind: "project",
		scopeLabel: "pika",
		category: "project",
		tier: "pinned",
		provenance: "agent",
		updatedAt: "2026-12-24T09:00:00Z",
		lastUsedAt: "2026-12-24T09:10:00Z",
		referredAt: Date.parse("2026-12-24T09:10:00Z"),
		...overrides,
	};
}

function makePane(width: number): HTMLDivElement {
	const pane = document.createElement("div");
	pane.getBoundingClientRect = () =>
		({ x: 0, y: 0, top: 0, left: 0, right: width, bottom: 800, width, height: 800, toJSON: () => ({}) }) as DOMRect;
	document.body.appendChild(pane);
	return pane;
}

function NarrowInspectorHarness({ onClose }: { onClose: () => void }) {
	const [descendant, setDescendant] = useState<OrchestrationSelection | null>(null);
	if (descendant) return <div data-descendant-stub={descendant.kind} />;
	return (
		<FloatingHighlightsCard
			open
			onClose={onClose}
			onSelectDescendant={setDescendant}
			orchestrationState={{
				version: 1,
				sessionId: "s-1",
				updatedAt: 1,
				swarmActive: true,
				board: { version: 1, sessionId: "s-1", updatedAt: 1, cards: [] },
				workers: [{ id: "w-1", kind: "agent", role: "verifier", status: "running" }],
				herderRuns: [],
				councils: [],
			}}
		/>
	);
}

function FocusInspectorHarness({ memories, onClose }: { memories: readonly InspectorMemoryItem[]; onClose: () => void }) {
	const [open, setOpen] = useState(false);
	return (
		<div>
			<button type="button" data-opener="" onClick={() => setOpen(true)}>
				Open inspector
			</button>
			<FloatingHighlightsCard
				open={open}
				onClose={() => {
					onClose();
					setOpen(false);
				}}
				memories={memories}
			/>
		</div>
	);
}

afterEach(() => {
	cleanup();
});

describe("extractSessionMemoryRefs", () => {
	it("extracts memory_read and memory_save references, ignores errors, and drops forgotten notes", () => {
		const entries: AgentAttachEntry[] = [
			makeToolResultEntry("e1", "memory_read", { noteIds: ["n-read-1", "n-forgot"] }, { timestamp: 1000 }),
			makeToolResultEntry(
				"e2",
				"memory_save",
				{
					note: {
						id: "n-saved-1",
						title: "Use Graphite flat surfaces",
						hook: "Zero 1px shadow rings",
						body: "Keep --shadow-* clean.",
						scope: { kind: "project", key: "project:pika", label: "pika" },
						category: "project",
						tier: "pinned",
						provenance: "agent",
						updatedAt: "2026-12-24T09:20:00Z",
					},
				},
				{ timestamp: 2000 },
			),
			// Later reading a saved note preserves its "saved" action badge.
			makeToolResultEntry("e3", "memory_read", { noteIds: ["n-saved-1"] }, { timestamp: 3000 }),
			// Error results are ignored.
			makeToolResultEntry("e4", "memory_read", { noteIds: ["n-err"] }, { isError: true, timestamp: 4000 }),
			// Forgotten notes are stripped out.
			makeToolResultEntry("e5", "memory_forget", { note: { id: "n-forgot" } }, { timestamp: 5000 }),
		];

		const extracted = extractSessionMemoryRefs(entries);
		expect([...extracted.refs.keys()]).toEqual(["n-read-1", "n-saved-1"]);
		expect(extracted.refs.get("n-read-1")?.action).toBe("read");
		expect(extracted.refs.get("n-saved-1")?.action).toBe("saved");
		expect(extracted.refs.get("n-saved-1")?.inlineNote?.title).toBe("Use Graphite flat surfaces");
		expect(extracted.forgottenIds.has("n-forgot")).toBe(true);
		expect(extracted.refs.has("n-err")).toBe(false);
	});
});

describe("FloatingHighlightsCard Memory & in-place drill-downs", () => {
	it("ties Inspector clearance to the floating card and pane container instead of a >=1024px viewport gate", () => {
		const css = readFileSync("src/styles.css", "utf8");
		expect(css).toContain("@container (min-width: 640px)");
		expect(css).toContain(":has(> [data-floating-highlights]) .inspector-safe-stream");
		expect(css).toContain(":has(> [data-floating-highlights]) .inspector-safe-draft");
		expect(css).toContain("100cqi");
		expect(css).toContain("calc(100cqi - 240px)");
		expect(css).toContain("--inspector-card-width: 288px;");
		expect(css).toContain("--inspector-card-width: 360px;");
		expect(css).toContain(':has(> [data-floating-highlights]:not([data-inspector-mode="overview"]))');
		expect(css).not.toMatch(/@media \(min-width: 1024px\)\s*\{[^}]*\.inspector-safe-stream/);
	});

	it("falls back to the Sheet when its parent pane narrows below 640px inside a wider viewport", () => {
		const onClose = vi.fn();
		let resizeCallback: ResizeObserverCallback | undefined;
		vi.stubGlobal("innerWidth", 768);
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(callback: ResizeObserverCallback) {
					resizeCallback = callback;
				}
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
		const pane = makePane(520);
		try {
			const { unmount } = render(<FloatingHighlightsCard open onClose={onClose} />, { container: pane });
			const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
			expect(sheet).not.toBeNull();
			expect(sheet?.hasAttribute("data-floating-highlights")).toBe(true);
			expect(sheet?.textContent).toContain("Inspector");
			expect(pane.querySelector("[data-floating-highlights]")).toBeNull();

			act(() => {
				resizeCallback?.([{ target: pane, contentRect: { width: 760 } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
			});
			expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
			expect(pane.querySelector<HTMLElement>("[data-floating-highlights]")?.tagName).toBe("ASIDE");

			act(() => {
				resizeCallback?.([{ target: pane, contentRect: { width: 520 } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
			});
			expect(document.querySelector('[data-slot="sheet-content"]')).not.toBeNull();
			expect(pane.querySelector("[data-floating-highlights]")).toBeNull();
			unmount();
		} finally {
			pane.remove();
			vi.unstubAllGlobals();
		}
	});

	it("switches to the Sheet when a drilldown opens in a 680px pane even though the overview still floats", () => {
		const pane = makePane(660);
		try {
			const { unmount } = render(<FloatingHighlightsCard open onClose={noop} memories={[makeMemoryItem("m-1")]} />, {
				container: pane,
			});
			expect(pane.querySelector("aside[data-floating-highlights]")).not.toBeNull();
			fireEvent.click(pane.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!);
			fireEvent.click(pane.querySelector<HTMLButtonElement>('[data-highlights-memory="m-1"]')!);
			const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
			expect(sheet).not.toBeNull();
			expect(sheet?.getAttribute("data-inspector-mode")).toBe("memory");
			expect(pane.querySelector("[data-floating-highlights]")).toBeNull();
			unmount();
		} finally {
			pane.remove();
		}
	});

	it("renders a floating top-right Inspector window on wide screens and a Sheet fallback on narrow viewports", () => {
		const onClose = vi.fn();
		const wide = render(<FloatingHighlightsCard open onClose={onClose} />);
		const card = wide.container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		expect(card.tagName).toBe("ASIDE");
		const classes = card.className.split(/\s+/);
		for (const cls of [
			"absolute",
			"top-3",
			"right-3",
			"z-20",
			"w-[288px]",
			"max-h-[calc(100%-24px)]",
			"surface-popover",
			"pointer-events-auto",
			"text-ui",
			"text-ink",
			"select-none",
			"flex",
			"flex-col",
			"overflow-hidden",
		])
			expect(classes).toContain(cls);
		for (const cls of ["rounded-md", "border", "border-line", "bg-float", "h-full", "shrink-0", "border-l", "bg-page", "surface-inspector"])
			expect(classes).not.toContain(cls);
		expect(card.querySelector("h2")?.className).toContain("sr-only");
		expect(card.querySelector("[data-highlights-close]")).toBeNull();
		wide.unmount();

		const restore = installMatchMedia((query) => query.includes("max-width: 639px"));
		try {
			const narrow = render(<NarrowInspectorHarness onClose={onClose} />);
			const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]');
			expect(sheet).not.toBeNull();
			expect(sheet?.hasAttribute("data-floating-highlights")).toBe(true);
			expect(sheet?.textContent).toContain("Inspector");
			expect(sheet?.querySelector("[data-highlights-close]")).not.toBeNull();
			const sheetHeading = sheet?.querySelector("h2");
			expect(sheetHeading?.textContent).toBe("Inspector");
			expect(sheetHeading?.className).not.toContain("sr-only");
			expect(sheetHeading?.parentElement?.className).toContain("h-11");
			expect(sheetHeading?.parentElement?.className).toContain("border-line");
			fireEvent.click(sheet!.querySelector<HTMLButtonElement>('[data-highlights-worker="w-1"] button')!);
			expect(document.querySelector('[data-descendant-stub="worker"]')).not.toBeNull();
			expect(document.querySelector('[data-slot="sheet-content"]')).toBeNull();
			expect(onClose).not.toHaveBeenCalled();
			narrow.unmount();
		} finally {
			restore();
		}
	});

	it("folds Memory by default, caps recently referred overview rows to 3, and drills down in-place with scope tabs and Manage link", () => {
		const onOpenMemory = vi.fn();
		const memories: InspectorMemoryItem[] = [
			makeMemoryItem("m-saved", { title: "Saved decision", sessionAction: "saved", referredAt: 5000 }),
			makeMemoryItem("m-read-1", { title: "Read auth note", sessionAction: "read", referredAt: 4000 }),
			makeMemoryItem("m-used-1", {
				title: "Room protocol convention",
				scopeKey: "room:ws-auth",
				scopeKind: "room",
				scopeLabel: "ws-auth",
				referredAt: 3000,
			}),
			makeMemoryItem("m-used-2", {
				title: "User preferred language",
				scopeKey: "user",
				scopeKind: "user",
				scopeLabel: "user",
				referredAt: 2000,
			}),
			makeMemoryItem("m-idle", {
				title: "Unreferenced archival note",
				lastUsedAt: null,
				referredAt: 0,
				tier: "archival",
			}),
		];

		const { container } = render(<FloatingHighlightsCard open onClose={noop} memories={memories} onOpenMemory={onOpenMemory} />);

		const card = container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		expect(card.textContent).not.toContain("·");

		const memToggle = card.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!;
		expect(memToggle.getAttribute("aria-expanded")).toBe("false");
		expect(card.querySelector("[data-memory-header-saved]")).toBeNull();
		expect(card.querySelectorAll("[data-highlights-memory]")).toHaveLength(0);

		// Expand Memory section: strictly capped to MAX_MEMORY_OVERVIEW_ROWS (3) recently referred notes.
		fireEvent.click(memToggle);
		expect(memToggle.getAttribute("aria-expanded")).toBe("true");
		const overviewRows = [...card.querySelectorAll<HTMLButtonElement>("[data-highlights-memory]")];
		expect(overviewRows).toHaveLength(MAX_MEMORY_OVERVIEW_ROWS);
		expect(overviewRows.map((el) => el.getAttribute("data-highlights-memory"))).toEqual(["m-saved", "m-read-1", "m-used-1"]);
		expect(overviewRows[0]?.textContent).toContain("Saved decision");
		expect(overviewRows[0]?.textContent).toContain("saved");
		expect(overviewRows[1]?.textContent).toContain("read");
		expect(overviewRows[0]?.getAttribute("data-tip")).toContain("pika");
		expect(overviewRows[0]?.innerHTML).not.toContain("bg-green-soft");
		expect(card.querySelector("[data-highlights-memory-all]")?.textContent).toContain("Browse all (5)");

		// Clicking a memory row drills down in-place with that note expanded inside the wider floating shell.
		fireEvent.click(overviewRows[0]!);
		expect(card.getAttribute("data-inspector-mode")).toBe("memory");
		expect(card.className.split(/\s+/)).toContain("w-[min(360px,calc(100%-24px))]");
		expect(card.querySelector("[data-inspector-memory-view]")).not.toBeNull();
		expect(card.querySelector("[data-inspector-back]")).not.toBeNull();
		expect(card.querySelector("[data-highlights-close]")).toBeNull();
		const savedCard = card.querySelector<HTMLElement>("[data-inspector-memory-card='m-saved']")!;
		expect(savedCard.className).toContain("bg-soft");
		expect(savedCard.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
		expect(savedCard.textContent).toContain("Detailed body for m-saved.");

		// Switch to Project scope tab to see unreferenced notes too, then click Manage ↗.
		fireEvent.click(card.querySelector<HTMLButtonElement>('[data-memory-scope-tab="project:pika"]')!);
		expect(card.querySelector("[data-inspector-memory-card='m-idle']")).not.toBeNull();
		fireEvent.click(card.querySelector<HTMLButtonElement>("[data-inspector-open-full-memory]")!);
		expect(onOpenMemory).toHaveBeenCalledWith("project:pika");

		// Escape returns cleanly to the overview width.
		fireEvent.keyDown(card, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		expect(card.className.split(/\s+/)).toContain("w-[288px]");
	});

	it("moves focus into the floating aside on open, keeps it across drilldown/back, closes on Escape from real focus, and restores the opener", () => {
		const onClose = vi.fn();
		const memories = [makeMemoryItem("m-focus", { title: "Focus note" })];
		const { container } = render(<FocusInspectorHarness memories={memories} onClose={onClose} />);

		const opener = container.querySelector<HTMLButtonElement>("[data-opener]")!;
		opener.focus();
		expect(document.activeElement).toBe(opener);
		fireEvent.click(opener);
		const card = container.querySelector<HTMLElement>("[data-floating-highlights]")!;
		expect(card).not.toBeNull();
		expect(document.activeElement).toBe(card);

		fireEvent.click(card.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!);
		const row = card.querySelector<HTMLButtonElement>("[data-highlights-memory='m-focus']")!;
		row.focus();
		fireEvent.click(row);
		expect(card.getAttribute("data-inspector-mode")).toBe("memory");
		expect(card.contains(document.activeElement)).toBe(true);

		// Escape from the actually focused element returns to the overview and keeps focus inside the aside.
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		expect(card.contains(document.activeElement)).toBe(true);

		// Opening the drilldown again and using Back with real focus keeps focus inside too.
		const rowAgain = card.querySelector<HTMLButtonElement>("[data-highlights-memory='m-focus']")!;
		rowAgain.focus();
		fireEvent.click(rowAgain);
		const back = card.querySelector<HTMLButtonElement>("[data-inspector-back]")!;
		back.focus();
		fireEvent.click(back);
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		expect(card.contains(document.activeElement)).toBe(true);

		// Escape from the focused aside closes the inspector and restores the opener that is still in the DOM.
		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(container.querySelector("[data-floating-highlights]")).toBeNull();
		expect(document.activeElement).toBe(opener);
	});

	it("surfaces inline memory_save entries even without server API and drops forgotten ones", () => {
		const entries: AgentAttachEntry[] = [
			makeToolResultEntry("e1", "memory_save", {
				note: {
					id: "n-live-save",
					title: "Inspector stays compact by default",
					hook: "Fold Chatrooms and Memory",
					body: "Show max 3 recent notes.",
					scope: { kind: "project", key: "project:pika", label: "pika" },
					category: "project",
					tier: "pinned",
					updatedAt: "2026-12-24T09:30:00Z",
				},
			}),
		];

		const { container } = render(<FloatingHighlightsCard open onClose={noop} entries={entries} />);
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!);
		const row = container.querySelector<HTMLButtonElement>("[data-highlights-memory='n-live-save']")!;
		expect(row).not.toBeNull();
		expect(row.textContent).toContain("Inspector stays compact by default");
		fireEvent.click(row);
		expect(container.querySelector("[data-inspector-memory-card='n-live-save']")?.textContent).toContain("Show max 3 recent notes.");
	});

	it("drills down into a live Chatroom in-place, sends a quick reply, and opens full view via Full ↗", async () => {
		const sentBodies: Array<Record<string, unknown>> = [];
		const messages = [
			{
				id: "m1",
				room: "ws-auth",
				from: { sessionId: "s-worker", name: "node-worker", node: "mac" },
				text: "Token rotation patch ready for review.",
				at: "2026-12-24T09:15:00Z",
			},
		];
		const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/relay/rooms/ws-auth")) {
				return jsonResponse({
					room: {
						name: "ws-auth",
						representative: "s-worker",
						members: [{ sessionId: "s-worker", name: "node-worker", node: "mac", online: true, state: "idle" }],
					},
					messages,
				});
			}
			if (url.includes("/api/v1/relay/messages") && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as Record<string, unknown>;
				sentBodies.push(body);
				messages.push({
					id: "m2",
					room: "ws-auth",
					from: { sessionId: "owner", name: "You", node: "web" },
					text: String(body.text),
					at: "2026-12-24T09:16:00Z",
				});
				return jsonResponse({ ok: true, id: "m2" });
			}
			if (url.includes("/api/v1/memory/scopes")) {
				return jsonResponse({ scopes: [] });
			}
			return jsonResponse({ items: [] });
		});

		const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
		const onSelectChatroom = vi.fn();

		const { container } = render(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard
					open
					onClose={noop}
					chatrooms={[{ room: "ws-auth", unread: 1, peerCount: 2, lastSender: "node-worker", lastPreview: "Token rotation patch ready" }]}
					onSelectChatroom={onSelectChatroom}
				/>
			</ApiContext.Provider>,
		);

		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-highlights-toggle="chatrooms"]')!);
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-highlights-chatroom='ws-auth']")!);

		// Stays inside floating Inspector in room drill-down mode without calling full-page navigation yet.
		expect(onSelectChatroom).not.toHaveBeenCalled();
		await waitFor(() => {
			expect(container.querySelector("[data-inspector-room-msg='m1']")?.textContent).toContain("Token rotation patch ready");
		});

		// Send quick reply in-place (quiet bg-soft field on the float, never a bg-page slab).
		const input = container.querySelector<HTMLInputElement>("[data-inspector-room-input]")!;
		expect(input.closest("form")?.className).not.toContain("bg-page");
		expect(input.parentElement?.className).toContain("bg-soft");
		expect(input.parentElement?.className).not.toContain("bg-raised");
		fireEvent.change(input, { target: { value: "Looks good, merge it" } });
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-inspector-room-send]")!);

		await waitFor(() => {
			expect(sentBodies).toHaveLength(1);
			expect(sentBodies[0]).toMatchObject({ room: "ws-auth", text: "Looks good, merge it", urgent: false });
			expect(container.querySelector("[data-inspector-room-msg='m2']")?.textContent).toContain("Looks good, merge it");
		});

		// Full ↗ hands off to full Chatrooms view.
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-inspector-open-full-room='ws-auth']")!);
		expect(onSelectChatroom).toHaveBeenCalledWith("ws-auth");

		// Back returns to overview.
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-inspector-back]")!);
		expect(container.querySelector("[data-floating-highlights]")?.getAttribute("data-inspector-mode")).toBe("overview");
	});

	it("lazily fetches only relevant memory scopes when open and merges server lastUsedAt with session memory_read refs", async () => {
		const requestedUrls: string[] = [];
		const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			requestedUrls.push(url);
			if (url.endsWith("/api/v1/memory")) {
				return jsonResponse({
					scopes: [
						{
							key: "project:pika",
							kind: "project",
							label: "pika",
							noteCount: 2,
							indexLines: 38,
							limitLines: 200,
							updatedAt: "2026-12-24T09:00:00Z",
						},
						{ key: "project:other", kind: "project", label: "other", noteCount: 5, updatedAt: "2026-12-24T09:00:00Z" },
						{ key: "room:ws-auth", kind: "room", label: "ws-auth", noteCount: 1, updatedAt: "2026-12-24T09:00:00Z" },
						{ key: "room:unrelated", kind: "room", label: "unrelated", noteCount: 4, updatedAt: "2026-12-24T09:00:00Z" },
						{ key: "user", kind: "user", label: "user", noteCount: 1, updatedAt: "2026-12-24T09:00:00Z" },
					],
				});
			}
			if (url.includes("scopeKey=project%3Apika")) {
				return jsonResponse({
					notes: [
						{
							id: "n-read-by-session",
							scope: { key: "project:pika", kind: "project", label: "pika" },
							category: "project",
							tier: "pinned",
							title: "Session read memory",
							hook: "Loaded via memory_read",
							body: "Body read by agent.",
							provenance: "agent",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: null,
						},
						{
							id: "n-never-used",
							scope: { key: "project:pika", kind: "project", label: "pika" },
							category: "project",
							tier: "pinned",
							title: "Idle project note",
							hook: "Never used yet",
							body: "Idle body.",
							provenance: "dream",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: null,
						},
					],
				});
			}
			if (url.includes("scopeKey=room%3Aws-auth")) {
				return jsonResponse({
					notes: [
						{
							id: "n-room-used",
							scope: { key: "room:ws-auth", kind: "room", label: "ws-auth" },
							category: "project",
							tier: "pinned",
							title: "Auth migration cutoff",
							hook: "Used recently in room",
							body: "Cutoff is Friday.",
							provenance: "agent",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: "2026-12-24T09:12:00Z",
						},
					],
				});
			}
			if (url.includes("scopeKey=user")) {
				return jsonResponse({ notes: [] });
			}
			return jsonResponse({ items: [] });
		});

		const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
		const entries: AgentAttachEntry[] = [
			makeToolResultEntry("e1", "memory_read", { noteIds: ["n-read-by-session"] }, { timestamp: Date.parse("2026-12-24T09:15:00Z") }),
		];

		// While closed, zero memory network requests are issued.
		const { container, rerender } = render(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard
					open={false}
					onClose={noop}
					entries={entries}
					projectName="pika"
					chatrooms={[{ room: "ws-auth", unread: 0, peerCount: 2 }]}
				/>
			</ApiContext.Provider>,
		);
		expect(requestedUrls).toHaveLength(0);

		// Opening Inspector fetches scopes + only relevant scopes (pika, ws-auth, user).
		rerender(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard
					open
					onClose={noop}
					entries={entries}
					projectName="pika"
					chatrooms={[{ room: "ws-auth", unread: 0, peerCount: 2 }]}
				/>
			</ApiContext.Provider>,
		);

		await waitFor(() => {
			expect(container.querySelector('[data-highlights-toggle="memory"]')).not.toBeNull();
		});
		expect(requestedUrls.some((u) => u.includes("project%3Aother"))).toBe(false);
		expect(requestedUrls.some((u) => u.includes("room%3Aunrelated"))).toBe(false);

		// Expanding Memory shows only the 2 recently referred notes (excluding n-never-used) + Browse all (3).
		fireEvent.click(container.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!);
		const rows = [...container.querySelectorAll<HTMLButtonElement>("[data-highlights-memory]")];
		expect(rows.map((r) => r.getAttribute("data-highlights-memory"))).toEqual(["n-read-by-session", "n-room-used"]);
		expect(container.querySelector("[data-highlights-memory-all]")?.textContent).toContain("Browse all (3)");
	});

	it("discovers server chatrooms via GET /api/v1/relay/rooms when telemetry.chatrooms is empty and shows Memory once notes load", async () => {
		const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/relay/rooms")) {
				return jsonResponse({
					items: [
						{
							name: "proj-pika",
							kind: "project",
							projectKey: "repo:github.com/minhuw/pika",
							updatedAt: "2026-12-24T09:10:00Z",
							members: [{ sessionId: "s-peer", handle: "Milo", online: true, state: "idle" }],
							lastMessage: {
								id: "rm-1",
								room: "proj-pika",
								from: { kind: "session", sessionId: "s-peer", handle: "Milo" },
								text: "Ready for review",
								at: "2026-12-24T09:10:00Z",
							},
						},
					],
				});
			}
			if (url.endsWith("/api/v1/memory")) {
				return jsonResponse({
					scopes: [
						{ key: "repo:github.com/minhuw/pika", kind: "project", label: "minhuw/pika", noteCount: 1, updatedAt: "2026-12-24T09:00:00Z" },
					],
				});
			}
			if (url.includes("scopeKey=repo%3Agithub.com%2Fminhuw%2Fpika")) {
				return jsonResponse({
					notes: [
						{
							id: "n-norm",
							scope: { key: "repo:github.com/minhuw/pika", kind: "project", label: "minhuw/pika" },
							category: "project",
							tier: "pinned",
							title: "Normalized repo scope note",
							hook: "Matched across https/bare repo URL formats",
							body: "Works reliably.",
							provenance: "agent",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: "2026-12-24T09:05:00Z",
						},
					],
				});
			}
			return jsonResponse({ items: [] });
		});

		const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
		const onSelectChatroom = vi.fn();
		const onOpenMemory = vi.fn();

		const { container } = render(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard
					open
					onClose={noop}
					projectKey="repo:https://github.com/minhuw/pika.git"
					projectName="pika"
					onSelectChatroom={onSelectChatroom}
					onOpenMemory={onOpenMemory}
				/>
			</ApiContext.Provider>,
		);

		// Chatrooms is folded by default; Memory appears folded once its notes load.
		const chatToggle = container.querySelector<HTMLButtonElement>('[data-highlights-toggle="chatrooms"]')!;
		expect(chatToggle.getAttribute("aria-expanded")).toBe("false");
		await waitFor(() => {
			expect(container.querySelector('[data-highlights-toggle="memory"]')).not.toBeNull();
		});
		const memToggle = container.querySelector<HTMLButtonElement>('[data-highlights-toggle="memory"]')!;
		expect(memToggle.getAttribute("aria-expanded")).toBe("false");

		// Expanding Chatrooms surfaces server-fetched room even with zero telemetry.chatrooms.
		fireEvent.click(chatToggle);
		await waitFor(() => {
			expect(container.querySelector("[data-highlights-chatroom='proj-pika']")).not.toBeNull();
		});

		// Expanding Memory surfaces the normalized project scope note.
		fireEvent.click(memToggle);
		await waitFor(() => {
			expect(container.querySelector("[data-highlights-memory='n-norm']")).not.toBeNull();
		});

		// Header icon button on Chatrooms opens full Chatrooms view even with empty room slug.
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-highlights-chatrooms-open]")!);
		expect(onSelectChatroom).toHaveBeenCalledWith("");
	});

	it("omits empty Memory while keeping empty Chatrooms folded by default with one clean empty row", () => {
		const onSelectChatroom = vi.fn();
		const onOpenMemory = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard open onClose={noop} onSelectChatroom={onSelectChatroom} onOpenMemory={onOpenMemory} />,
		);

		const chatToggle = container.querySelector<HTMLButtonElement>('[data-highlights-toggle="chatrooms"]')!;
		expect(chatToggle.getAttribute("aria-expanded")).toBe("false");
		expect(chatToggle.textContent).toBe("Chatrooms");
		expect(container.querySelector("[data-highlights-chatrooms-open]")).toBeNull();
		expect(container.querySelector('[data-highlights-toggle="memory"]')).toBeNull();
		expect(container.querySelector('[data-highlights-section="memory"]')).toBeNull();
		expect(container.querySelector("[data-highlights-memory-browse]")).toBeNull();
		expect(container.querySelector("[data-highlights-memory-empty]")).toBeNull();
		expect(container.querySelector("[data-highlights-memory-open]")).toBeNull();

		// Expanding Chatrooms reveals a single clean row with one action button.
		fireEvent.click(chatToggle);
		expect(container.querySelector("[data-highlights-chatrooms-empty]")?.textContent).toContain("No rooms yet");
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-highlights-chatrooms-open]")!);
		expect(onSelectChatroom).toHaveBeenCalledWith("");
		expect(onOpenMemory).not.toHaveBeenCalled();
	});
});
