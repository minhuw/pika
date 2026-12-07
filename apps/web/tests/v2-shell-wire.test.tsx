import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import type { AgentInfo, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const HOME = "/home/dev";
const REPO = `${HOME}/repo`;
const FORBIDDEN_SLOP_RE = /[⚡🛡💬⚠⊕⊞◔]/u;

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-v2",
		sessionId: "sess-v2",
		rootSessionId: "sess-v2",
		name: "Refactor Shell",
		cwd: REPO,
		checkoutId: "c1",
		worktreePath: REPO,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		sessionModes: ["selfdrive"],
		contextUsage: { tokens: 42_000, contextWindow: 200_000, percent: 21 },
		runState: "running",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		pid: 4242,
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

async function mountWiredWorkspace({
	gitFiles = [],
	initialPath = "/workspace/n1/agent:ag-v2",
}: {
	gitFiles?: readonly { path: string; x?: string; y?: string }[];
	initialPath?: string;
} = {}) {
	const fake = await FakeNode.create("n1");
	const repo = gitCheckout("c", REPO, { source: "configured" });
	const agent = makeAgent({ checkoutId: repo.id });
	const baseWelcome = fake.welcome.bind(fake);
	fake.welcome = () => ({
		...baseWelcome(),
		home: HOME,
		capabilities: [...baseWelcome().capabilities, "agent", "checkouts", "files", "git.status", "rtc"],
	});

	const commands: Array<{ agentId: string; command: unknown }> = [];
	const baseOnMessage = fake.onMessage;
	fake.onMessage = (message: ClientMessage, node: FakeNode) => {
		if ("id" in message) {
			if (message.type === "agent.command") {
				commands.push({ agentId: message.agentId, command: message.command });
				return void node.send({ type: "reply", id: message.id, result: { ok: true } } as NodeMessage);
			}
			if (message.type === "term.list") {
				return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
			}
			if (message.type === "checkouts.list") {
				return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
			}
			if (message.type === "agent.list") {
				return void node.send({ type: "reply", id: message.id, result: { agents: [agent] } } as NodeMessage);
			}
			if (message.type === "agent.attach") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: agent.runState },
				} as NodeMessage);
			}
			if (message.type === "git.status") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: {
						top: REPO,
						branch: "main",
						entries: gitFiles.map((file) => ({
							path: file.path,
							x: file.x ?? ".",
							y: file.y ?? "M",
							conflict: false,
						})),
						truncated: false,
					},
				} as NodeMessage);
			}
			if (message.type === "fs.read") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { encoding: "utf8", data: "export const ok = true;\n", stat: { size: 24, mtimeMs: 1, mode: 0o644 } },
				} as NodeMessage);
			}
			if (message.type === "fs.gitShow") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { encoding: "utf8", data: "export const ok = false;\n" },
				} as NodeMessage);
			}
			if (message.type === "fs.readDir") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { entries: [{ name: "src", kind: "dir", size: 0, mtimeMs: 1 }], truncated: false },
				} as NodeMessage);
			}
			if (message.type === "fs.list") {
				return void node.send({
					type: "reply",
					id: message.id,
					result: { paths: gitFiles.map((f) => f.path), truncated: false, source: "git" },
				} as NodeMessage);
			}
		}
		baseOnMessage(message, node);
	};

	const store = new MemoryKeyStore();
	const id = await clientIdentity(store);
	fake.allowed.add(id.fingerprint);
	await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

	let client: NodesClient | undefined;
	const factory = (options: ConstructorParameters<typeof NodesClient>[0]) => {
		client = new NodesClient({ ...options, store, socket: { create: socketTo(fake) } });
		return client;
	};

	const fakeFetch = (async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/api/health")) {
			return new Response(
				JSON.stringify({ ok: true, version: "0.4.0", revision: "abc1234", basePath: "/", features: ["nodes", "relay"] }),
				{ status: 200 },
			);
		}
		if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
		if (url.includes("/api/v1/sessions")) return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
		if (url.includes("/api/v1/relay/sessions")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
		if (url.includes("/api/v1/chatrooms")) return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
		return new Response(JSON.stringify({}), { status: 200 });
	}) as typeof fetch;

	const view = renderWithApi(
		<NodesClientFactory.Provider value={factory}>
			<Routes>
				<Route path="/workspace/active" element={<WorkspacePage />} />
				<Route path="/workspace/chatrooms/*" element={<WorkspacePage />} />
				<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
			</Routes>
		</NodesClientFactory.Provider>,
		fakeFetch,
		initialPath,
	);

	await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-v2']")).not.toBeNull());

	return {
		view,
		fake,
		repo,
		commands,
		cleanup: async () => {
			view.unmount();
			client?.dispose();
			await act(() => settle(10));
		},
	};
}

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("Workspace v2 Wave 2 full shell wiring", () => {
	it("renders zero WorkspaceHeader, zero WorkspaceStatusBar, borderless agent-mode strip, zero TabStrip, and passes anti-slop audit", async () => {
		const ctx = await mountWiredWorkspace();
		try {
			// Codex recessed shell + rounded inset canvas sheet
			expect(document.querySelector("[data-workspace].ws-shell")).not.toBeNull();
			expect(document.querySelector(".ws-inset-sheet")).not.toBeNull();
			expect(document.querySelector("[data-activity-rail]")).not.toBeNull();

			// Zero legacy double/triple chin chrome
			expect(document.querySelector("[data-workspace-header]")).toBeNull();
			expect(document.querySelector("[data-workspace-status]")).toBeNull();
			expect(document.querySelector("[data-tab-strip]")).toBeNull();
			expect(document.querySelector("[data-agent-thread='ag-v2'] header")).toBeNull();

			// Harmonized 44 px hairline top strip with quiet title, borderless status, worktree selector, Major Modes, compact Quick Open icon, and single overflow menu
			const topStrip = document.querySelector<HTMLElement>("[data-workspace-bar]")!;
			expect(topStrip.getAttribute("data-borderless")).toBe("true");
			expect(topStrip.className).toContain("h-11");
			expect(topStrip.className).toContain("border-line");
			expect(topStrip.querySelector("[data-workspace-title]")?.textContent).toBe("Refactor Shell");
			expect(topStrip.querySelector("[data-agent-header-status='running']")).not.toBeNull();
			await waitFor(() => expect(topStrip.querySelector("[data-workspace-place]")?.textContent).toBe("main · repo"));
			expect(topStrip.querySelector("[data-major-mode-bar]")).toBeNull();
			expect(topStrip.querySelector("[data-mode-switcher-trigger][data-current-mode='agent']")).not.toBeNull();
			expect(topStrip.querySelector("[data-agent-overflow-menu]")).not.toBeNull();

			// Compact 28 px Quick Open search icon button (no 440 px "Go to file…" box text)
			const quickOpen = topStrip.querySelector("[data-quick-open-bar]")!;
			expect(quickOpen).not.toBeNull();
			expect(quickOpen.textContent?.trim()).toBe("");

			// Slim flat Left Sidebar without RPC micro-badges and zero separate right Explorer
			const agentRail = document.querySelector<HTMLElement>("[data-agent-list]")!;
			expect(agentRail).not.toBeNull();
			expect(document.querySelector("[data-file-panel]")).toBeNull();
			expect(agentRail.textContent).not.toContain("RPC");

			// Antigravity + Codex sidebar craft invariants:
			// 1. Aligned 40 px top header (first child of sidebar, zero dead vertical gap) + Orca-style Search pill, Quick Nav, and Section Action Toolbar
			const railHeader = agentRail.querySelector<HTMLElement>("[data-rail-header]")!;
			expect(railHeader.className).toContain("h-10");
			expect(agentRail.firstElementChild).toBe(railHeader);
			expect(railHeader.querySelectorAll("button")).toHaveLength(2);
			const groupBar = agentRail.querySelector<HTMLElement>("[data-group-by-bar]")!;
			expect(groupBar.querySelector("[data-group-by-trigger]")).not.toBeNull();
			expect(groupBar.querySelector("[data-rail-needs-filter]")).not.toBeNull();
			expect(groupBar.querySelector("[data-rail-add-project]")).not.toBeNull();
			expect(groupBar.querySelector("[data-rail-add-machine]")).not.toBeNull();
			expect(groupBar.querySelector("[data-rail-quick-add]")).not.toBeNull();
			expect(agentRail.querySelector("[data-open-active-fleet]")).not.toBeNull();
			// Clicking Add Machine opens AddNodeModal directly in place inside Workspace
			fireEvent.click(groupBar.querySelector("[data-rail-add-machine]")!);
			const addNodeModal = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-add-node-modal]");
				if (!el) throw new Error("add node modal did not open");
				return el;
			});
			fireEvent.click(within(addNodeModal).getByRole("button", { name: "Cancel" }));
			await waitFor(() => expect(document.querySelector("[data-add-node-modal]")).toBeNull());
			// 2. Clean full-width flat "New thread" action row
			const newThreadRow = agentRail.querySelector<HTMLButtonElement>("[data-new-rpc-agent]")!;
			expect(newThreadRow).not.toBeNull();
			expect(newThreadRow.textContent).toContain("New thread");
			// 3. Filter input hidden by default; toggle reveals & focuses it, Escape collapses it back
			expect(agentRail.querySelector("[data-agent-filter]")).toBeNull();
			fireEvent.click(agentRail.querySelector("[data-rail-filter-toggle]")!);
			const filterInput = agentRail.querySelector<HTMLInputElement>("[data-agent-filter]")!;
			expect(filterInput).not.toBeNull();
			expect(document.activeElement).toBe(filterInput);
			fireEvent.keyDown(filterInput, { key: "Escape" });
			expect(agentRail.querySelector("[data-agent-filter]")).toBeNull();
			// 4. Single online node hides lonely node chip / header
			expect(agentRail.querySelector("[data-node-strip]")).toBeNull();
			expect(agentRail.querySelector("[data-node]")).toBeNull();
			// 5. Project view is default; 1-worktree project flattens cleanly to single-line compact 28 px thread rows
			expect(agentRail.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("project");
			expect(agentRail.querySelector("[data-project-name]")?.textContent).toBe("repo");
			expect(agentRail.querySelector("[data-worktree-card]")).toBeNull();
			const threadRow = agentRail.querySelector<HTMLElement>("[data-agent-row='agent:ag-v2']")!;
			expect(threadRow.className).toContain("h-[28px]");
			expect(threadRow.textContent).toContain("Refactor Shell");
			expect(threadRow.textContent).not.toContain("main · repo");
			expect(threadRow.getAttribute("data-tip")).toContain("main · repo");
			// 6. Hidden-when-empty "Needs you" and zero "Quiet" / "Nothing needs you" jargon in Recents view too
			expect(agentRail.textContent).not.toContain("Nothing needs you");
			expect(agentRail.textContent).not.toContain("Needs you");
			expect(agentRail.textContent).not.toContain("Quiet");
			fireEvent.click(agentRail.querySelector("[data-rail-menu]")!);
			const optionsMenu = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-rail-options-menu]");
				if (!el) throw new Error("rail options menu not open");
				return el;
			});
			expect(optionsMenu.querySelector("[data-menu-item='add-node']")).not.toBeNull();
			fireEvent.click(optionsMenu.querySelector("[data-menu-item='view-recents']")!);
			expect(agentRail.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("recents");
			expect(agentRail.querySelector("[data-rail-section='needs']")).toBeNull();
			expect(agentRail.querySelector("[data-nothing-needs-you]")).toBeNull();
			expect(agentRail.querySelector("[data-node-strip]")).toBeNull();
			// Switch back to Project view cleanly
			fireEvent.click(agentRail.querySelector("[data-rail-menu]")!);
			const backMenu = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-rail-options-menu]");
				if (!el) throw new Error("rail options menu not open");
				return el;
			});
			fireEvent.click(backMenu.querySelector("[data-menu-item='view-project']")!);
			expect(agentRail.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("project");

			// Health Dot popover in Activity Rail replaces WorkspaceStatusBar
			fireEvent.click(document.querySelector("[data-health-trigger]")!);
			const healthPopover = await waitFor(() => {
				const el = document.querySelector("[data-health-popover]");
				if (!el) throw new Error("health popover not open");
				return el;
			});
			expect(healthPopover.textContent).toContain("pika 0.4.0");
			expect(healthPopover.querySelector("[data-status-nodes]")?.textContent).toContain("1 node online");

			// Anti-slop audit: zero forbidden emojis or raw Unicode icon glyphs anywhere in shell text
			expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
		} finally {
			await ctx.cleanup();
		}
	});

	it("switches ActivityRail domains cleanly between Workspaces, embedded Pika Archive, and Chatrooms", async () => {
		const ctx = await mountWiredWorkspace();
		try {
			// Switch to embedded Pika Archive: Left Sidebar becomes PikaArchiveSidebar, Inset Sheet renders PikaArchiveCanvas
			fireEvent.click(document.querySelector("[data-rail-domain='pika']")!);
			await waitFor(() => expect(document.querySelector("[data-pika-archive-sidebar]")).not.toBeNull());
			expect(document.querySelector("[data-pika-archive-canvas='sessions']")).not.toBeNull();
			expect(document.querySelector("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("false");
			expect(document.querySelector("[data-sign-band]")).toBeNull();

			// Switch embedded Pika Archive section to Active fleet
			fireEvent.click(document.querySelector("[data-pika-section='active']")!);
			await waitFor(() => expect(document.querySelector("[data-pika-archive-canvas='active']")).not.toBeNull());
			expect(document.querySelector("[data-workspace-subview='active']")).not.toBeNull();

			// Switch to Chatrooms: no duplicate Workspace Left Sidebar
			fireEvent.click(document.querySelector("[data-rail-domain='chatrooms']")!);
			await waitFor(() => expect(document.querySelector("[data-workspace-subview='chatrooms']")).not.toBeNull());
			expect(document.querySelector("[data-agent-list]")).toBeNull();
			expect(document.querySelector("[data-pika-archive-sidebar]")).toBeNull();

			// Switch back to Agents: live agent thread and borderless strip are intact
			fireEvent.click(document.querySelector("[data-rail-domain='agents']")!);
			await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-v2']")).not.toBeNull());
			expect(document.querySelector("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("true");
		} finally {
			await ctx.cleanup();
		}
	});

	it("switches the Mode-Native Left Sidebar between Agent Threads and Code Explorer/Changes, and toggles Highlights", async () => {
		const ctx = await mountWiredWorkspace();
		try {
			// Initially in agent-mode: Left Sidebar is Agent Threads and docked Inspector rail is closed by default
			expect(document.querySelector("[data-agent-list]")).not.toBeNull();
			expect(document.querySelector("[data-file-panel]")).toBeNull();
			expect(document.querySelector("[data-floating-highlights]")).toBeNull();

			// Toggle Inspector rail via top strip button
			fireEvent.click(document.querySelector("[data-toggle-highlights]")!);
			await waitFor(() => expect(document.querySelector("[data-floating-highlights]")).not.toBeNull());
			fireEvent.click(document.querySelector("[data-toggle-highlights]")!);
			await waitFor(() => expect(document.querySelector("[data-floating-highlights]")).toBeNull());

			// Switch to Code Major Mode via ModeArcSwitcher pill -> Arc Fan card
			fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
			const arcOverlay = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-mode-arc-overlay]");
				if (!el) throw new Error("ModeArcSwitcher overlay did not open");
				return el;
			});
			fireEvent.click(arcOverlay.querySelector("[data-major-mode='code']")!);
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			expect(document.querySelector("[data-agent-list]")).toBeNull();
			expect(document.querySelector("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("false");
			expect(document.querySelector("[data-file-panel] [data-activity='changes']")).not.toBeNull();
			expect(document.querySelector("[data-file-panel] [data-activity='files']")).not.toBeNull();

			// Switch back to Agent Major Mode via keyboard shortcut (`mode.agent`: Ctrl+Shift+F1 on non-mac, Cmd+Alt+Shift+1 on mac)
			fireEvent.keyDown(window, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true });
			await waitFor(() => expect(document.querySelector("[data-agent-list]")).not.toBeNull());
			expect(document.querySelector("[data-file-panel]")).toBeNull();
			expect(document.querySelector("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("true");

			// Toggle Inspector rail via keyboard shortcut (`highlights.toggle`: Ctrl+Shift+Alt+H on non-mac)
			fireEvent.keyDown(window, { key: "H", code: "KeyH", ctrlKey: true, shiftKey: true, altKey: true });
			await waitFor(() => expect(document.querySelector("[data-floating-highlights]")).not.toBeNull());
			fireEvent.keyDown(window, { key: "H", code: "KeyH", ctrlKey: true, shiftKey: true, altKey: true });
			await waitFor(() => expect(document.querySelector("[data-floating-highlights]")).toBeNull());
		} finally {
			await ctx.cleanup();
		}
	});

	it("opens a changed file's diff and switches to code-mode when clicked inside FloatingHighlightsCard", async () => {
		const ctx = await mountWiredWorkspace({
			gitFiles: [{ path: "src/auth.ts", x: ".", y: "M" }],
		});
		try {
			// Open the docked right Inspector rail (closed by default)
			fireEvent.click(document.querySelector("[data-toggle-highlights]")!);
			const changedPath = `${REPO}/src/auth.ts`;
			const fileButton = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>(`[data-floating-highlights] [data-highlights-file="${changedPath}"]`);
				if (!el) throw new Error("changed file not yet listed in FloatingHighlightsCard");
				return el;
			});

			expect(fileButton.textContent).toContain("auth.ts");
			fireEvent.click(fileButton);

			// Clicking a changed file opens its diff tab and switches to code-mode with Left Sidebar Changes
			await waitFor(() => expect(document.querySelector("[data-mode-switcher-trigger][data-current-mode='code']")).not.toBeNull());
			await waitFor(() => expect(document.querySelector("[data-file-panel]")).not.toBeNull());
			expect(document.querySelector("[data-file-panel] [data-activity='changes']")?.getAttribute("aria-pressed")).toBe("true");
			await waitFor(() => expect(document.querySelector("[data-workspace-bar] [data-tab-kind='diff']")).not.toBeNull());
			expect(document.querySelector("[data-tab-strip]")).toBeNull();
		} finally {
			await ctx.cleanup();
		}
	});

	it("surfaces live Swarm Board alerts in the top strip, opens the floating Inspector from the Composer Swarm chip, sorts cards by priority, and dispatches /swarm board clear", async () => {
		const ctx = await mountWiredWorkspace();
		try {
			// Push a live `swarm_board` event containing blocked, doing, todo, and done cards.
			await act(async () => {
				await ctx.fake.send({
					type: "agent.status",
					agent: makeAgent({ checkoutId: ctx.repo.id, sessionModes: ["selfdrive", "swarm"] }),
				} as NodeMessage);
				await ctx.fake.send({
					type: "agent.event",
					agentId: "ag-v2",
					event: {
						type: "swarm_board",
						board: {
							version: 1,
							sessionId: "sess-v2",
							updatedAt: 1_765_152_000_000,
							cards: [
								{ id: "c-done", title: "Settled task", status: "done", agent: "worker-3", updatedAt: 100 },
								{ id: "c-todo", title: "Queued task", status: "todo", updatedAt: 200 },
								{ id: "c-doing", title: "Active task", status: "doing", agent: "worker-2", updatedAt: 300 },
								{
									id: "c-blocked",
									title: "Blocked decision",
									status: "blocked",
									agent: "worker-1",
									note: "Waiting on API contract",
									updatedAt: 400,
								},
							],
						},
					},
				} as NodeMessage);
				await settle(20);
			});

			// 1. Top strip Inspector toggle shows amber alert dot while Inspector is closed.
			await waitFor(() => expect(document.querySelector("[data-highlights-activity-dot][data-highlights-alert='true']")).not.toBeNull());

			// 2. Composer Swarm chip displays `1 blocked` without middle dots and opens the floating Inspector on click.
			const swarmChip = await waitFor(() => {
				const el = document.querySelector<HTMLButtonElement>("[data-swarm-chip]");
				if (!el || !el.textContent?.includes("1 blocked")) throw new Error("Swarm blocked chip not ready");
				return el;
			});
			expect(swarmChip.dataset.swarmBlocked).toBe("1");
			expect(swarmChip.textContent).not.toContain("·");

			fireEvent.click(swarmChip);
			const swarmSection = await waitFor(() => {
				const el = document.querySelector<HTMLElement>("[data-floating-highlights] [data-highlights-section='swarm']");
				if (!el) throw new Error("Swarm Board section not visible in Inspector");
				return el;
			});

			// 3. Cards are sorted strictly `blocked -> doing -> todo -> done` and show notes + summary counts.
			const renderedIds = Array.from(swarmSection.querySelectorAll<HTMLElement>("[data-highlights-swarm-card]")).map(
				(el) => el.dataset.highlightsSwarmCard,
			);
			expect(renderedIds).toEqual(["c-blocked", "c-doing", "c-todo", "c-done"]);
			expect(swarmSection.querySelector("[data-highlights-swarm-summary]")?.textContent).toContain("1 blocked");
			expect(swarmSection.querySelector("[data-swarm-card-note]")?.textContent).toContain("Waiting on API contract");

			// 4. Clicking Clear dispatches `/swarm board clear`.
			const clearBtn = swarmSection.querySelector<HTMLButtonElement>("[data-highlights-clear-swarm]")!;
			expect(clearBtn).not.toBeNull();
			fireEvent.click(clearBtn);
			await waitFor(() =>
				expect(
					ctx.commands.some(
						(entry) =>
							entry.agentId === "ag-v2" &&
							(entry.command as { type?: string; message?: string }).type === "prompt" &&
							(entry.command as { type?: string; message?: string }).message === "/swarm board clear",
					),
				).toBe(true),
			);
		} finally {
			await ctx.cleanup();
		}
	});
});
