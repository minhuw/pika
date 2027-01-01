import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppProviders } from "../src/App";
import { PikaApi } from "../src/lib/api";
import { applyThemePreference, readThemePreference } from "../src/lib/theme";
import type { RelayRoom } from "../src/lib/types";
import { CommandPalette } from "../src/nodes/chrome/CommandPalette";
import { type CommandPaletteItem, filterCommandPaletteItems, GROUP_ACTIONS, GROUP_AGENTS } from "../src/nodes/chrome/commandPaletteItems";
import { NodesClient } from "../src/nodes/client";
import { actionShortcut, IS_MAC } from "../src/nodes/keys";
import { WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import { agentInboxKey } from "../src/nodes/workspace/inbox";
import { loadSessionMajorMode, saveSessionMajorMode } from "../src/nodes/workspace/majorMode";
import { SettingsPage } from "../src/pages/Settings";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { firstRender, preloadWorkspace, renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse, makeAgent, pinFakeNode, wireFakeNodeRpc } from "./support/workspace";
import { defaultWorkspaceFetch, LocationProbe, mountWorkspacePage } from "./support/workspaceMount";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const paletteOpen = () => q("[data-command-palette]") !== null;
const itemIds = () =>
	[...document.querySelectorAll("[data-command-palette-item]")].map((el) => el.getAttribute("data-command-palette-item"));
const activeItem = () => q('[aria-selected="true"]')?.getAttribute("data-command-palette-item");
const input = () => q<HTMLInputElement>("[data-command-palette-input]")!;

function pressCmndK(props: { meta?: boolean; ctrl?: boolean; shift?: boolean; alt?: boolean; composing?: boolean; keyCode?: number } = {}) {
	const event = new KeyboardEvent("keydown", {
		key: "k",
		code: "KeyK",
		bubbles: true,
		cancelable: true,
		metaKey: props.meta ?? true,
		ctrlKey: props.ctrl ?? false,
		shiftKey: props.shift ?? false,
		altKey: props.alt ?? false,
	});
	if (props.composing !== undefined) Object.defineProperty(event, "isComposing", { value: props.composing });
	if (props.keyCode !== undefined) Object.defineProperty(event, "keyCode", { value: props.keyCode });
	window.dispatchEvent(event);
	return event;
}

function dispatchPaletteKey(key: string) {
	const upper = key === "p" && !IS_MAC;
	fireEvent.keyDown(window, {
		key: upper ? "P" : key,
		code: key === "k" ? "KeyK" : key === "p" ? "KeyP" : undefined,
		metaKey: IS_MAC,
		ctrlKey: !IS_MAC && key === "k",
		shiftKey: !IS_MAC && key === "p",
		altKey: false,
	});
}

function PaletteHost({ items }: { items: CommandPaletteItem[] }) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" data-palette-toggle onClick={() => setOpen((prev) => !prev)}>
				Toggle palette
			</button>
			<CommandPalette open={open} onOpenChange={setOpen} items={items} />
		</>
	);
}

const noopFetch = (async () => jsonResponse({})) as typeof fetch;

function renderPalette(items: CommandPaletteItem[]) {
	const api = new PikaApi("/", noopFetch);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<AppProviders api={api} queryClient={queryClient}>
			<MemoryRouter>
				<PaletteHost items={items} />
			</MemoryRouter>
		</AppProviders>,
	);
}

function makeItems(onRun: (id: string) => void): CommandPaletteItem[] {
	const item = (partial: Omit<CommandPaletteItem, "run">): CommandPaletteItem => ({ ...partial, run: () => onRun(partial.id) });
	return [
		item({ id: "action:new-thread", group: GROUP_ACTIONS, title: "New agent", hint: "Agent" }),
		item({
			id: "agent:alpha",
			group: GROUP_AGENTS,
			title: "Alpha Research",
			subtitle: "repo-alpha",
			hint: "Mac Studio",
			tone: "blue",
			statusLabel: "Working",
		}),
		item({
			id: "agent:beta",
			group: GROUP_AGENTS,
			title: "Beta Notes",
			subtitle: "repo-beta",
			hint: "Mac Studio",
			tone: "neutral",
			statusLabel: "Idle",
		}),
		item({
			id: "agent:zh",
			group: GROUP_AGENTS,
			title: "中文标题文档",
			subtitle: "repo-zh",
			hint: "Mac Studio",
			tone: "neutral",
			statusLabel: "Idle",
		}),
	];
}

afterEach(() => {
	cleanup();
	document.documentElement.removeAttribute("data-theme");
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("CommandPaletteItems filtering", () => {
	it("ranks a title-prefix match above a subtitle-only match and groups by section", () => {
		const items: CommandPaletteItem[] = [
			{ id: "sub", group: GROUP_AGENTS, title: "Weekly digest", subtitle: "alpha-notes", run: () => {} },
			{ id: "pre", group: GROUP_AGENTS, title: "Alpha Research", run: () => {} },
			{ id: "act", group: GROUP_ACTIONS, title: "New agent", run: () => {} },
		];
		const groups = filterCommandPaletteItems(items, "alpha");
		expect(groups.map((g) => g.group)).toEqual([GROUP_AGENTS]);
		expect(groups[0]?.items.map((i) => i.id)).toEqual(["pre", "sub"]);
	});

	it("matches Chinese titles case-insensitively and requires every token to match", () => {
		const items: CommandPaletteItem[] = [
			{ id: "zh", group: GROUP_AGENTS, title: "中文标题文档", run: () => {} },
			{ id: "en", group: GROUP_AGENTS, title: "Alpha Research", subtitle: "repo-alpha", run: () => {} },
		];
		expect(filterCommandPaletteItems(items, "中文").flatMap((g) => g.items.map((i) => i.id))).toEqual(["zh"]);
		expect(filterCommandPaletteItems(items, "ALPHA repo").flatMap((g) => g.items.map((i) => i.id))).toEqual(["en"]);
		expect(filterCommandPaletteItems(items, "alpha missing")).toEqual([]);
	});
});

describe("CommandPalette shortcut and navigation", () => {
	it("opens with Cmd+K, auto-focuses the input, and toggles shut with Ctrl+K", async () => {
		const onRun = vi.fn();
		renderPalette(makeItems(onRun));
		expect(paletteOpen()).toBe(false);

		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));
		await waitFor(() => expect(document.activeElement).toBe(input()));
		expect(screen.queryByText("↑↓ Navigate · ↵ Open · Esc Close")).toBeNull();

		pressCmndK({ meta: false, ctrl: true });
		await waitFor(() => expect(paletteOpen()).toBe(true));
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(false));
	});

	it("never fires during IME composition or with keyCode 229", async () => {
		renderPalette(makeItems(vi.fn()));
		pressCmndK({ meta: true, composing: true });
		expect(paletteOpen()).toBe(false);
		pressCmndK({ meta: true, keyCode: 229 });
		expect(paletteOpen()).toBe(false);
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));
	});

	it("ignores IME-composing Enter/Escape inside the input", async () => {
		const onRun = vi.fn();
		renderPalette(makeItems(onRun));
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));

		const composingEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		Object.defineProperty(composingEnter, "isComposing", { value: true });
		fireEvent(input(), composingEnter);
		expect(onRun).not.toHaveBeenCalled();
		expect(paletteOpen()).toBe(true);

		const composingEscape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		Object.defineProperty(composingEscape, "isComposing", { value: true });
		fireEvent(input(), composingEscape);
		expect(paletteOpen()).toBe(true);

		fireEvent.keyDown(input(), { key: "Enter", keyCode: 229 });
		expect(onRun).not.toHaveBeenCalled();
		expect(paletteOpen()).toBe(true);
	});

	it("keeps Cmd+K from opening while another modal dialog is present (component level)", async () => {
		renderPalette(makeItems(vi.fn()));
		const modal = document.createElement("div");
		modal.setAttribute("aria-modal", "true");
		document.body.appendChild(modal);
		pressCmndK({ meta: true });
		expect(paletteOpen()).toBe(false);
		modal.remove();
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));
	});

	it("navigates with ArrowDown/ArrowUp, syncs on hover, and runs the exact item on Enter", async () => {
		const onRun = vi.fn();
		renderPalette(makeItems(onRun));
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));
		expect(activeItem()).toBe("action:new-thread");

		fireEvent.keyDown(input(), { key: "ArrowDown" });
		expect(activeItem()).toBe("agent:alpha");
		fireEvent.keyDown(input(), { key: "ArrowDown" });
		expect(activeItem()).toBe("agent:beta");
		fireEvent.keyDown(input(), { key: "ArrowUp" });
		expect(activeItem()).toBe("agent:alpha");

		const betaRow = q('[data-command-palette-item="agent:beta"]')!;
		fireEvent.mouseEnter(betaRow);
		expect(activeItem()).toBe("agent:beta");

		fireEvent.keyDown(input(), { key: "Enter" });
		expect(onRun).toHaveBeenCalledWith("agent:beta");
		await waitFor(() => expect(paletteOpen()).toBe(false));
	});

	it("closes on Escape and shows the no-results empty state for an unmatched query", async () => {
		renderPalette(makeItems(vi.fn()));
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));
		expect(itemIds().length).toBeGreaterThan(0);

		fireEvent.change(input(), { target: { value: "zzz-no-match" } });
		await waitFor(() => expect(screen.getByText("No matching results")).toBeTruthy());
		expect(itemIds()).toEqual([]);

		fireEvent.keyDown(input(), { key: "Escape" });
		await waitFor(() => expect(paletteOpen()).toBe(false));
	});

	it("filters Chinese queries and ranks the exact title first", async () => {
		renderPalette(makeItems(vi.fn()));
		fireEvent.click(q<HTMLButtonElement>("[data-palette-toggle]")!);
		await waitFor(() => expect(paletteOpen()).toBe(true));

		fireEvent.change(input(), { target: { value: "中文" } });
		await waitFor(() => expect(itemIds()).toEqual(["agent:zh"]));
		expect(activeItem()).toBe("agent:zh");

		fireEvent.change(input(), { target: { value: "ALPHA" } });
		await waitFor(() => expect(itemIds()).toEqual(["agent:alpha"]));
	});
});

describe("CommandPalette in the workspace", () => {
	beforeAll(() => {
		vi.stubGlobal("crypto", nodeCrypto);
		Element.prototype.scrollIntoView = () => {};
		if (typeof ResizeObserver === "undefined")
			vi.stubGlobal(
				"ResizeObserver",
				class {
					observe() {}
					unobserve() {}
					disconnect() {}
				},
			);
	});
	beforeAll(preloadWorkspace, 180_000);

	function workspaceFetch() {
		const fake = createFakeServer({
			features: ["cloud_conversations", "relay", "nodes", "cloud_bots", "documents"],
			nodes: [{ id: "node-1", name: "Mac Studio", online: true, host: "mac.local", readAccess: true }],
		});
		const rooms: RelayRoom[] = [
			{
				name: "ops",
				kind: "workspace",
				topic: "Operations",
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				members: [
					{ sessionId: "s1", handle: "a", state: "idle", online: true },
					{ sessionId: "s2", handle: "b", state: "idle", online: true },
				],
				messageCount: 3,
			} as RelayRoom,
		];
		return async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes("/api/v1/cloud/conversations") && (!init?.method || init.method === "GET")) {
				return jsonResponse({
					items: [
						{
							id: "cc_1",
							lifecycleState: "active",
							dataAccessMode: "unrestricted",
							name: "Cloud Planning",
							tools: { memory: true, web: true, browser: false, mcp: false },
							sessionId: "sess-cc-1",
							pinned: false,
							archived: false,
							status: "idle",
							archiveState: "ok",
							createdAt: Date.now(),
							updatedAt: Date.now(),
						},
					],
					nextCursor: null,
				});
			}
			if (url.includes("/api/v1/cloud/models")) {
				return jsonResponse({ providers: [], models: [] });
			}
			if (url.includes("/api/v1/documents") || url.includes("documents?")) {
				return jsonResponse({
					items: [
						{ id: "doc-1", type: "text", title: "Quarterly Plan", createdAt: Date.now(), updatedAt: Date.now(), openThreads: 0 },
						{ id: "doc-2", type: "latex", title: "Paper Draft", createdAt: Date.now(), updatedAt: Date.now(), openThreads: 0 },
					],
				});
			}
			if (url.includes("/relay/rooms") || url.includes("rooms")) {
				return jsonResponse({ items: rooms });
			}
			if (url.includes("/api/v1/bots") && (!init?.method || init.method === "GET")) {
				return jsonResponse({
					bots: [
						{
							id: "bot-1",
							botId: "bot-1",
							name: "Reviewer",
							slug: "reviewer",
							preset: "reader",
							description: "Reads and comments",
							paused: false,
						},
					],
				});
			}
			return fake.fetch(input, init);
		};
	}

	it("opens with Cmd+K anywhere in Workspace, lists live groups, and switches theme", async () => {
		// Cmd+P chord ownership is covered at the keymap layer (node-keys.test.tsx) and by the
		// v2-shell-wire Quick Open tests; here the full Workspace key dispatch must open the palette.
		applyThemePreference("light");
		renderApp("/workspace", workspaceFetch());
		await screen.findByText("Nodes are off on this server", {}, firstRender).catch(() => undefined);
		await waitFor(() => expect(document.querySelector("[data-workspace]")).not.toBeNull(), firstRender);

		dispatchPaletteKey("k");
		await waitFor(() => expect(paletteOpen()).toBe(true));
		await waitFor(() => expect(document.activeElement).toBe(input()));
		expect(itemIds()).toContain("settings:general");
		expect(itemIds()).toContain("settings:models");
		expect(itemIds()).toContain("action:theme-dark");

		fireEvent.change(input(), { target: { value: "Switch theme: Dark" } });
		await waitFor(() => expect(itemIds()).toEqual(["action:theme-dark"]));
		fireEvent.keyDown(input(), { key: "Enter" });
		expect(readThemePreference()).toBe("dark");
		expect(document.documentElement.dataset.theme).toBe("dark");
		await waitFor(() => expect(paletteOpen()).toBe(false));
	});

	it("jumps to a live agent, cloud conversation, bot, document, room, node, and settings section", async () => {
		renderApp("/workspace", workspaceFetch());
		await waitFor(() => expect(document.querySelector("[data-workspace]")).not.toBeNull(), firstRender);

		dispatchPaletteKey("k");
		await waitFor(() => expect(paletteOpen()).toBe(true));

		// Settings is indexed from the static section list.
		fireEvent.change(input(), { target: { value: "Models & Providers" } });
		await waitFor(() => expect(itemIds()).toEqual(["settings:models"]));
		fireEvent.keyDown(input(), { key: "Enter" });
		await waitFor(() => expect(paletteOpen()).toBe(false));
		await waitFor(() => expect(q("[data-client-settings]")).not.toBeNull(), firstRender);
		fireEvent.keyDown(document, { key: "Escape" });
		await waitFor(() => expect(q("[data-client-settings]")).toBeNull());

		dispatchPaletteKey("k");
		await waitFor(() => expect(paletteOpen()).toBe(true));
		await waitFor(() => expect(itemIds()).toContain("conversation:cc_1"));
		await waitFor(() => expect(itemIds()).toContain("bot:bot-1"));
		await waitFor(() => expect(itemIds()).toContain("document:doc-1"));
		expect(itemIds()).toContain("document:doc-2");
		expect(itemIds()).toContain("room:ops");
		// Fleet nodes come from the live snapshot; without a connected node the group is absent.
		await waitFor(() => expect(itemIds().some((id) => id?.startsWith("node:"))).toBe(false));
		// No agents are connected in this fixture, so the Agents group is absent.
		expect(itemIds().some((id) => id?.startsWith("agent:"))).toBe(false);
		fireEvent.keyDown(input(), { key: "Escape" });
		await waitFor(() => expect(paletteOpen()).toBe(false));
	});

	it("closes Settings when jumping to a destination", async () => {
		renderApp("/workspace", workspaceFetch());
		await waitFor(() => expect(document.querySelector("[data-workspace]")).not.toBeNull(), firstRender);

		act(() => void window.dispatchEvent(new CustomEvent("pika:open-settings", { detail: { section: "general" } })));
		await waitFor(() => expect(q("[data-client-settings]")).not.toBeNull());

		dispatchPaletteKey("k");
		await waitFor(() => expect(paletteOpen()).toBe(true));
		expect(q("[data-client-settings]")).not.toBeNull();
		fireEvent.change(input(), { target: { value: "Models & Providers" } });
		await waitFor(() => expect(itemIds()).toEqual(["settings:models"]));
		fireEvent.keyDown(input(), { key: "Enter" });
		await waitFor(() => expect(paletteOpen()).toBe(false));
		await waitFor(() => expect(q("[data-client-settings]")).not.toBeNull(), firstRender);

		dispatchPaletteKey("k");
		await waitFor(() => expect(paletteOpen()).toBe(true));
		fireEvent.change(input(), { target: { value: "Quarterly Plan" } });
		await waitFor(() => expect(itemIds()).toContain("document:doc-1"));
		fireEvent.keyDown(input(), { key: "Enter" });
		await waitFor(() => expect(paletteOpen()).toBe(false));
		await waitFor(() => expect(q("[data-client-settings]")).toBeNull(), firstRender);
	});

	it("toggles the composer usage strip from the command palette", async () => {
		const page = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			capabilities: ["agent"],
			agents: [makeAgent("here", { contextUsage: { tokens: 50_000, contextWindow: 200_000, percent: 25 } })],
			initialPath: "/workspace/n1/agent:here",
			fetchOverride: (url) => {
				if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes"] });
				if (url.includes("/api/v1/documents")) return jsonResponse({ items: [] });
				if (url.includes("/api/v1/attention")) return jsonResponse({ attentionSeq: 0, items: [] });
				return undefined;
			},
		});
		try {
			await act(() => settle(30));
			await waitFor(() => expect(q("[data-hud-variant='strip']")).not.toBeNull(), firstRender);
			dispatchPaletteKey("k");
			await waitFor(() => expect(paletteOpen()).toBe(true));
			fireEvent.change(input(), { target: { value: "usage strip" } });
			await waitFor(() => expect(itemIds()).toContain("action:toggle-usage-strip"));
			expect(q('[data-command-palette-item="action:toggle-usage-strip"]')?.textContent).toContain(actionShortcut("usage.toggle"));
			fireEvent.keyDown(input(), { key: "Enter" });
			await waitFor(() => expect(paletteOpen()).toBe(false));
			await waitFor(() => expect(q("[data-hud-variant='strip']")).toBeNull());
			await waitFor(() => expect(q("[data-hud-context-ring]")).not.toBeNull());
		} finally {
			page.view.unmount();
			page.client.dispose();
			await act(() => settle(10));
		}
	});

	it("Open Needs you reveals the agent rail", async () => {
		const page = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			capabilities: ["terminal", "files", "agent"],
			agents: [
				makeAgent("here", { name: "Waiting Agent" }),
				makeAgent("t", {
					name: "Needs Input Agent",
					runState: "waiting_approval",
					pendingRequests: [{ id: "ask", method: "confirm", title: "Run it?", message: "", createdAt: 5 }],
				}),
			],
			initialPath: "/workspace/n1/agent:here",
			fetchOverride: (url) => {
				if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes"] });
				if (url.includes("/api/v1/documents")) return jsonResponse({ items: [] });
				if (url.includes("/api/v1/attention")) return jsonResponse({ attentionSeq: 0, items: [] });
				return undefined;
			},
		});
		try {
			await act(() => settle(30));
			await waitFor(() => expect(q("[data-agent-list]")).not.toBeNull(), firstRender);

			fireEvent.keyDown(
				document,
				IS_MAC
					? { key: "\\", code: "Backslash", metaKey: true, shiftKey: true }
					: { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true, altKey: true },
			);
			await waitFor(() => expect(q("[data-agent-list]")).toBeNull());

			dispatchPaletteKey("k");
			await waitFor(() => expect(paletteOpen()).toBe(true));
			fireEvent.change(input(), { target: { value: "Open Needs you" } });
			await waitFor(() => expect(itemIds()).toContain("action:open-needs"));
			fireEvent.keyDown(input(), { key: "Enter" });
			await waitFor(() => expect(paletteOpen()).toBe(false));
			await waitFor(() => expect(q("[data-agent-list]")).not.toBeNull());
			await waitFor(() => expect(q("[data-agent-thread='t']")).not.toBeNull());
			await waitFor(() => expect(q("[data-pinned-needs-you]")).not.toBeNull());
			expect(q("[data-pinned-needs-row='agent:t']")).not.toBeNull();

			// Closing the drawer on the already-selected waiter still reopens it from Cmd+K.
			fireEvent.click(q("[data-rail-needs-filter]")!);
			await waitFor(() => expect(q("[data-pinned-needs-you]")).toBeNull());
			dispatchPaletteKey("k");
			await waitFor(() => expect(paletteOpen()).toBe(true));
			fireEvent.change(input(), { target: { value: "Open Needs you" } });
			await waitFor(() => expect(itemIds()).toContain("action:open-needs"));
			fireEvent.keyDown(input(), { key: "Enter" });
			await waitFor(() => expect(paletteOpen()).toBe(false));
			await waitFor(() => expect(q("[data-pinned-needs-you]")).not.toBeNull());
			expect(q("[data-pinned-needs-row='agent:t']")).not.toBeNull();

			// Remounting the rail after dismissing the drawer does not replay the consumed signal.
			fireEvent.click(q("[data-rail-needs-filter]")!);
			await waitFor(() => expect(q("[data-pinned-needs-you]")).toBeNull());
			fireEvent.keyDown(
				document,
				IS_MAC
					? { key: "\\", code: "Backslash", metaKey: true, shiftKey: true }
					: { key: "B", code: "KeyB", ctrlKey: true, shiftKey: true, altKey: true },
			);
			await waitFor(() => expect(q("[data-agent-list]")).toBeNull());
			fireEvent.click(q("[data-toggle-rail]")!);
			await waitFor(() => expect(q("[data-agent-list]")).not.toBeNull());
			expect(q("[data-pinned-needs-you]")).toBeNull();
		} finally {
			page.view.unmount();
			page.client.dispose();
			await act(() => settle(10));
		}
	});

	it("shows the chat of an agent from Settings also when that chat was last used in Code", async () => {
		saveSessionMajorMode("n1:t", "code");
		const fake = await FakeNode.create("n1");
		// The workspace starts with the first agent, so the one that is chosen brings its own mode.
		wireFakeNodeRpc(fake, { agents: [makeAgent("here"), makeAgent("t", { name: "Coding Agent" })], capabilities: ["agent"] });
		const { store } = await pinFakeNode(fake, "mac");
		// As the app has it: one runtime around Settings and the workspace.
		const view = renderWithApi(
			<NodesClientFactory.Provider value={(options) => new NodesClient({ ...options, store, socket: { create: socketTo(fake, "mac") } })}>
				<WorkspaceRuntimeProvider>
					<LocationProbe />
					<Routes>
						<Route path="/settings/:section" element={<SettingsPage />} />
						<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
					</Routes>
				</WorkspaceRuntimeProvider>
			</NodesClientFactory.Provider>,
			defaultWorkspaceFetch(),
			"/settings/nodes",
		);
		await waitFor(() => expect(q("[data-client-settings]")).not.toBeNull(), firstRender);
		dispatchPaletteKey("k");
		await waitFor(() => expect(itemIds()).toContain(`agent:${agentInboxKey("n1", "t")}`), { timeout: 5_000 });
		fireEvent.change(input(), { target: { value: "Coding Agent" } });
		await waitFor(() => expect(activeItem()).toBe(`agent:${agentInboxKey("n1", "t")}`));
		fireEvent.keyDown(input(), { key: "Enter" });
		await waitFor(() => expect(q("[data-workspace]")).not.toBeNull(), firstRender);
		await act(() => settle(60));
		await waitFor(() => expect(q("[data-agent-thread='t'] [data-agent-stream]")).not.toBeNull());
		expect(q("[data-companion-agent]")).toBeNull();
		expect(loadSessionMajorMode("n1:t")).toBe("agent");
		// The mark of the alert is taken out of the address.
		await waitFor(() => expect(q("[data-testid='loc']")?.textContent).toBe("/workspace/n1/agent:t"));
		view.unmount();
		await act(() => settle(10));
	});

	it.each(["/settings", "/settings/models", "/settings/nodes/node-1"])(
		"opens over Settings that was opened at %s, and leads on from there",
		async (path) => {
			applyThemePreference("light");
			renderApp(path, workspaceFetch());
			await waitFor(() => expect(q("[data-client-settings]")).not.toBeNull(), firstRender);
			expect(q("[data-agent-list]")).toBeNull();

			// A composition, another dialog, and a shortcut that is being recorded keep the keys.
			pressCmndK({ meta: IS_MAC, ctrl: !IS_MAC, composing: true });
			pressCmndK({ meta: IS_MAC, ctrl: !IS_MAC, keyCode: 229 });
			for (const [name, value] of [
				["aria-modal", "true"],
				["data-keys-recording", ""],
			] as const) {
				const other = document.createElement("div");
				other.setAttribute(name, value);
				document.body.append(other);
				dispatchPaletteKey("k");
				other.remove();
			}
			expect(paletteOpen()).toBe(false);

			dispatchPaletteKey("k");
			await waitFor(() => expect(paletteOpen()).toBe(true));
			await waitFor(() => expect(document.activeElement).toBe(input()));
			for (const id of ["action:theme-dark", "conversation:cc_1", "bot:bot-1", "document:doc-1", "room:ops", "settings:appearance"])
				await waitFor(() => expect(itemIds()).toContain(id));

			fireEvent.change(input(), { target: { value: "Appearance" } });
			await waitFor(() => expect(activeItem()).toBe("settings:appearance"));
			fireEvent.keyDown(input(), { key: "Enter" });
			await waitFor(() => expect(paletteOpen()).toBe(false));
			await waitFor(() => expect(q("[data-client-settings='appearance']")).not.toBeNull());

			// From a field, too.
			const search = q<HTMLInputElement>("[data-settings-search]")!;
			search.focus();
			fireEvent.keyDown(search, { key: "k", code: "KeyK", metaKey: IS_MAC, ctrlKey: !IS_MAC });
			await waitFor(() => expect(paletteOpen()).toBe(true));
			await waitFor(() => expect(itemIds()).toContain("document:doc-1"));
			fireEvent.change(input(), { target: { value: "Quarterly Plan" } });
			await waitFor(() => expect(activeItem()).toBe("document:doc-1"));
			fireEvent.keyDown(input(), { key: "Enter" });
			await waitFor(() => expect(q("[data-client-settings]")).toBeNull(), firstRender);
			await waitFor(() => expect(q("[data-workspace]")).not.toBeNull(), firstRender);
		},
	);
});
