import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentInfo, NodeMessage, TerminalInfo } from "../src/nodes/contract";
import { cid } from "./support/checkouts";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import { makeAgent as baseAgent, jsonResponse, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const HOME = "/home/dev";
const REPO = `${HOME}/repo`;
const CHECKOUT_ID = cid("c");
const FORBIDDEN_SLOP_RE = /[⚡🛡💬⚠⊕⊞◔]/u;

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const waitForEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document, opts?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const el = q<T>(sel, root);
		if (!el) throw new Error(`${sel} not found`);
		return el;
	}, opts);
const waitGone = (sel: string, root: ParentNode = document) => waitFor(() => expect(q(sel, root)).toBeNull());
const expectAll = (sels: readonly string[], root: ParentNode = document) => {
	for (const s of sels) expect(q(s, root)).not.toBeNull();
};
const expectNone = (sels: readonly string[], root: ParentNode = document) => {
	for (const s of sels) expect(q(s, root)).toBeNull();
};

const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({
		agentId: "ag-v2",
		sessionId: "sess-v2",
		rootSessionId: "sess-v2",
		name: "Refactor Shell",
		cwd: REPO,
		checkoutId: CHECKOUT_ID,
		worktreePath: REPO,
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		sessionModes: ["selfdrive"],
		contextUsage: { tokens: 42_000, contextWindow: 200_000, percent: 21 },
		runState: "running",
		pid: 4242,
		...overrides,
	});

let activeCleanup: (() => Promise<void>) | undefined;

async function mountWiredWorkspace(gitFiles: readonly { path: string; x?: string; y?: string }[] = []) {
	const ctx = await mountWorkspacePage({
		nodeId: "n1",
		nodeName: "mac",
		home: HOME,
		repoPath: REPO,
		repoLetter: "c",
		repoOptions: { source: "configured" },
		capabilities: ["terminal", "files", "agent", "rtc"],
		agents: [makeAgent()],
		initialPath: "/workspace/n1/agent:ag-v2",
		fetchOverride: (url) => {
			if (url.includes("/api/health"))
				return jsonResponse({ ok: true, version: "0.4.0", revision: "abc1234", basePath: "/", features: ["nodes", "relay"] });
			if (url.includes("/api/v1/sessions")) return jsonResponse({ items: [], total: 0 });
			if (url.includes("/api/v1/relay/sessions")) return jsonResponse({ items: [] });
			if (url.includes("/api/v1/relay/events")) return jsonResponse({ items: [] });
			if (url.includes("/api/v1/relay/rooms")) return jsonResponse({ items: [] });
			if (url.includes("/api/v1/chatrooms")) return jsonResponse({ rooms: [] });
		},
		onMessage: (msg, node) => {
			if (!("id" in msg)) return;
			const ok = (res: unknown) => (reply(node, msg.id, res), true);
			switch (msg.type) {
				case "git.status":
					return ok({
						top: REPO,
						branch: "main",
						entries: gitFiles.map((f) => ({ path: f.path, x: f.x ?? ".", y: f.y ?? "M", conflict: false })),
						truncated: false,
					});
				case "fs.read":
					return ok({ encoding: "utf8", data: "export const ok = true;\n", stat: { size: 24, mtimeMs: 1, mode: 0o644 } });
				case "fs.gitShow":
					return ok({ encoding: "utf8", data: "export const ok = false;\n" });
				case "fs.readDir":
					return ok({ entries: [{ name: "src", kind: "dir", size: 0, mtimeMs: 1 }], truncated: false });
				case "fs.list":
					return ok({ paths: gitFiles.map((f) => f.path), truncated: false, source: "git" });
				case "term.kill":
					return ok({});
			}
		},
	});

	activeCleanup = async () => {
		ctx.view.unmount();
		ctx.client.dispose();
		await act(() => settle(10));
	};
	await waitForEl("[data-agent-thread='ag-v2']", document, firstRender);
	return ctx;
}

beforeEach(() => localStorage.clear());
afterEach(async () => {
	await activeCleanup?.();
	activeCleanup = undefined;
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

describe("Workspace v2 Wave 2 full shell wiring", () => {
	it("renders zero WorkspaceHeader, zero WorkspaceStatusBar, borderless agent-mode strip, zero TabStrip, and passes anti-slop audit", async () => {
		await mountWiredWorkspace();
		expectAll(["[data-workspace].ws-shell", ".ws-inset-sheet", "[data-activity-rail]"]);
		expectNone(["[data-workspace-header]", "[data-workspace-status]", "[data-tab-strip]", "[data-agent-thread='ag-v2'] header"]);

		const topStrip = q("[data-workspace-bar]")!;
		expect(topStrip.getAttribute("data-borderless")).toBe("true");
		expect(topStrip.className).toContain("h-11");
		expect(topStrip.className).toContain("border-line");
		expect(q("[data-workspace-title]", topStrip)?.textContent).toBe("Refactor Shell");
		expectAll(
			["[data-agent-header-status='running']", "[data-mode-switcher-trigger][data-current-mode='agent']", "[data-agent-overflow-menu]"],
			topStrip,
		);
		expect(q("[data-major-mode-bar]", topStrip)).toBeNull();
		await waitFor(() => expect(q("[data-workspace-place]", topStrip)?.textContent).toBe("main · repo"));
		expect(q("[data-quick-open-bar]", topStrip)?.textContent?.trim()).toBe("");

		const agentRail = q("[data-agent-list]")!;
		expect(agentRail).not.toBeNull();
		expect(q("[data-file-panel]")).toBeNull();
		expect(agentRail.textContent).not.toContain("RPC");

		const railHeader = q("[data-rail-header]", agentRail)!;
		expect(railHeader.textContent).toBe("Agents");
		expect(agentRail.firstElementChild).toBe(railHeader);
		const groupBar = q("[data-group-by-bar]", agentRail)!;
		expectAll(["[data-group-by-trigger]", "[data-rail-needs-filter]", "[data-rail-add]", "[data-rail-menu]"], groupBar);
		expectNone(["[data-rail-add-project]", "[data-rail-add-machine]"], groupBar);
		expect(q("[data-open-active-fleet]", agentRail)).toBeNull();

		fireEvent.click(q("[data-rail-add]", groupBar)!);
		const createMenu = await waitForEl("[data-add-menu]");
		expect(createMenu.textContent).not.toContain("Group by");
		fireEvent.click(q("[data-menu-item='add-node']", createMenu)!);
		fireEvent.click(within(await waitForEl("[data-add-node-modal]")).getByRole("button", { name: "Cancel" }));
		await waitGone("[data-add-node-modal]");

		expect(q<HTMLButtonElement>("[data-new-rpc-agent]", agentRail)?.getAttribute("aria-label")).toBe("New Agent");
		expect(q("[data-open-project-manager]", groupBar)).not.toBeNull();

		// Left sidebar stays clean at rest (zero persistent search pill); top bar owns the single Quick Search trigger
		expect(q("[data-rail-filter-toggle]", agentRail)).toBeNull();
		expect(q("[data-agent-filter]", agentRail)).toBeNull();
		fireEvent.click(q("[data-quick-open-bar]", topStrip)!);
		const quickOpenDialog = await waitForEl("[data-quick-open]");
		expect(quickOpenDialog.textContent).toContain("Refactor Shell");
		fireEvent.keyDown(q<HTMLInputElement>("[data-quick-open-input]", quickOpenDialog)!, { key: "Escape" });
		await waitGone("[data-quick-open]");

		// Single online node hides lonely node chip; 1-worktree project flattens to 28 px rows
		expectNone(["[data-node-strip]", "[data-node]", "[data-worktree-card]"], agentRail);
		expect(q("[data-rail-list]", agentRail)?.getAttribute("data-rail-list")).toBe("project");
		expect(q("[data-project-name]", agentRail)?.textContent).toBe("repo");
		const threadRow = q("[data-agent-row='agent:ag-v2']", agentRail)!;
		expect(threadRow.className.split(" ")).not.toContain("flex-col");
		expect(threadRow.textContent).toContain("Refactor Shell");
		expect(threadRow.textContent).not.toContain("main · repo");
		expect(threadRow.getAttribute("data-tip")).toBeNull();
		expect(threadRow.querySelector("[data-agent-face]")).not.toBeNull();
		expect(threadRow.querySelector("[data-agent-row-meta]")).toBeNull();
		for (const banned of ["Nothing needs you", "Needs you"]) expect(agentRail.textContent).not.toContain(banned);

		fireEvent.click(q("[data-group-by-trigger]", agentRail)!);
		const groupMenu = await waitForEl("[data-group-by-menu]");
		fireEvent.click(q("[data-group-by-option='recents']", groupMenu)!);
		expect(q("[data-rail-list]", agentRail)?.getAttribute("data-rail-list")).toBe("recents");
		expectNone(["[data-rail-section='needs']", "[data-nothing-needs-you]", "[data-node-strip]"], agentRail);

		fireEvent.click(q("[data-group-by-trigger]", agentRail)!);
		fireEvent.click(q("[data-group-by-option='project']", await waitForEl("[data-group-by-menu]"))!);
		expect(q("[data-rail-list]", agentRail)?.getAttribute("data-rail-list")).toBe("project");

		fireEvent.click(q("[data-rail-menu]", agentRail)!);
		const optionsMenu = await waitForEl("[data-rail-options-menu]");
		expect(optionsMenu.textContent).not.toContain("Group by");
		expect(q("[data-menu-item='manage-nodes']", optionsMenu)).not.toBeNull();
		fireEvent.keyDown(optionsMenu, { key: "Escape" });

		fireEvent.click(q("[data-fleet-trigger]")!);
		const fleetCanvas = await waitForEl("[data-fleet-canvas]");
		expect(fleetCanvas.textContent).toContain("pika 0.4.0");
		expect(q("[data-status-nodes]", fleetCanvas)?.textContent).toContain("1 node online");
		expect(FORBIDDEN_SLOP_RE.test(document.body.textContent ?? "")).toBe(false);
		fireEvent.click(q("[data-fleet-trigger]")!);
		await waitForEl("[data-agent-thread='ag-v2']");
	});

	it("switches ActivityRail domains cleanly between Agents, Pika Archive, Fleet, and Bots, and reaches Chatrooms via QuickOpen with a native sidebar", async () => {
		await mountWiredWorkspace();
		expect(q("[data-rail-domain='chatrooms']")).toBeNull();

		fireEvent.click(q("[data-rail-domain='pika']")!);
		await waitForEl("[data-pika-archive-sidebar]");
		expect(q("[data-pika-archive-canvas='sessions']")).not.toBeNull();
		expect(q("[data-pika-section='active']")).toBeNull();
		expect(q("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("false");
		expect(q("[data-sign-band]")).toBeNull();

		fireEvent.click(q("[data-rail-domain='fleet']")!);
		await waitForEl("[data-fleet-canvas]");
		expect(q("[data-workspace-subview='active']")).not.toBeNull();
		expectNone(["[data-agent-list]", "[data-pika-archive-sidebar]"]);

		fireEvent.click(q("[data-rail-domain='bots']")!);
		await waitForEl("[data-bots-sidebar]");
		expect(q("[data-bots-canvas]")).not.toBeNull();
		expect(q("[data-workspace-bar]")).toBeNull();

		fireEvent.click(q("[data-rail-domain='agents']")!);
		await waitForEl("[data-agent-thread='ag-v2']");
		fireEvent.click(q("[data-quick-open-bar]")!);
		const quickOpenDialog = await waitForEl("[data-quick-open]");
		fireEvent.click(q("[data-quick-open-scope='chatrooms']", quickOpenDialog)!);
		fireEvent.click(await waitForEl("[data-kind='open-chatrooms']"));
		await waitForEl("[data-workspace-subview='chatrooms']");
		const chatroomsSidebar = await waitForEl("[data-chatrooms-sidebar]");
		expect(chatroomsSidebar.closest(".ws-inset-sheet")).toBeNull();
		expect(q("[data-workspace-bar]")).toBeNull();
		expectNone(["[data-agent-list]", "[data-pika-archive-sidebar]"]);

		fireEvent.click(q("[data-rail-domain='agents']")!);
		await waitForEl("[data-agent-thread='ag-v2']");
		expect(q("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("true");
	});

	it("keeps Fleet highlighted for a machine opened from Fleet, then Agents highlighted once an agent opens", async () => {
		await mountWiredWorkspace();
		fireEvent.click(q("[data-rail-domain='fleet']")!);
		await waitForEl("[data-fleet-canvas]");
		expect(q("[data-rail-domain='fleet']")?.dataset.active).toBe("true");
		expect(q("[data-rail-domain='agents']")?.dataset.active).toBeUndefined();

		// (a) Opening the machine shows its canvas with Fleet (not Agents) highlighted.
		const nodeRow = await waitForEl("[data-fleet-node='n1'] button");
		fireEvent.click(nodeRow);
		await waitForEl("[data-machine-canvas='n1']");
		expect(q("[data-rail-domain='fleet']")?.dataset.active).toBe("true");
		expect(q("[data-rail-domain='agents']")?.dataset.active).toBeUndefined();
		expect(q("[data-rail-domain='fleet']")?.getAttribute("aria-pressed")).toBe("true");
		expect(q("[data-agent-thread='ag-v2']")).toBeNull();

		// (b) Opening an agent from the machine canvas exits the overview cleanly:
		// the thread shows (not the machine page, not the Fleet list) and Agents is highlighted.
		fireEvent.click(q("[data-machine-agent-row='ag-v2'] button")!);
		await waitForEl("[data-agent-thread='ag-v2']");
		expect(q("[data-machine-canvas='n1']")).toBeNull();
		expect(q("[data-fleet-canvas]")).toBeNull();
		expect(q("[data-rail-domain='agents']")?.dataset.active).toBe("true");
		expect(q("[data-rail-domain='fleet']")?.dataset.active).toBeUndefined();
	});

	it("switches the Mode-Native Left Sidebar between Agent Threads and Code Explorer/Changes, and toggles Highlights", async () => {
		await mountWiredWorkspace();
		expect(q("[data-agent-list]")).not.toBeNull();
		expectNone(["[data-file-panel]", "[data-floating-highlights]"]);

		fireEvent.click(q("[data-toggle-highlights]")!);
		const card = await waitForEl("[data-floating-highlights]");
		expect(card.tagName).toBe("ASIDE");
		const cardClasses = card.className.split(/\s+/);
		for (const cls of [
			"surface-popover",
			"pointer-events-auto",
			"absolute",
			"top-3",
			"right-3",
			"z-20",
			"w-[288px]",
			"max-h-[calc(100%-24px)]",
			"flex-col",
			"overflow-hidden",
			"text-ui",
			"text-ink",
			"select-none",
		])
			expect(cardClasses).toContain(cls);
		for (const cls of ["rounded-md", "border", "border-line", "bg-float", "h-full", "shrink-0", "border-l", "bg-page", "surface-inspector"])
			expect(cardClasses).not.toContain(cls);
		expect(card.querySelector(".divide-y")).toBeNull();
		expect(card.querySelector("[data-highlights-close]")).toBeNull();
		expect(card.querySelector("h2")?.className).toContain("sr-only");
		const canvas = card.parentElement as HTMLElement;
		expect(canvas.className).toContain("relative");
		expect(canvas.className).toContain("min-h-0");
		expect(canvas.className).toContain("flex-1");
		expect(canvas.querySelector("[data-agent-stream]")).not.toBeNull();
		expect(canvas.querySelector("[data-thread-composer-slot='agent']")).toBeNull();
		const mainColumn = canvas.parentElement as HTMLElement;
		expect(mainColumn.className).toContain("flex-col");
		expect(q("[data-thread-composer-slot='agent']")?.parentElement).toBe(mainColumn);
		const threadShell = q("[data-thread-shell='agent']")!;
		expect(Array.from(threadShell.children)).not.toContain(card);
		expect(q(".inspector-safe-stream")).not.toBeNull();
		fireEvent.click(q("[data-toggle-highlights]")!);
		await waitGone("[data-floating-highlights]");
		expect(q(".inspector-safe-stream")).toBeNull();

		fireEvent.click(q("[data-mode-switcher-trigger]")!);
		fireEvent.click(q("[data-major-mode='code']", await waitForEl("[data-mode-arc-overlay]"))!);
		await waitForEl("[data-file-panel]");
		expect(q("[data-agent-list]")).toBeNull();
		expect(q("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("false");
		expectAll(["[data-file-panel] [data-activity='changes']", "[data-file-panel] [data-activity='files']"]);

		fireEvent.keyDown(window, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true });
		await waitForEl("[data-agent-list]");
		expect(q("[data-file-panel]")).toBeNull();
		expect(q("[data-workspace-bar]")?.getAttribute("data-borderless")).toBe("true");

		const toggleKey = { key: "H", code: "KeyH", ctrlKey: true, shiftKey: true, altKey: true };
		fireEvent.keyDown(window, toggleKey);
		await waitForEl("[data-floating-highlights]");
		fireEvent.keyDown(window, toggleKey);
		await waitGone("[data-floating-highlights]");
	});

	it("moves focus into the floating Inspector opened from a running composer, closes on Escape without aborting, and restores focus", async () => {
		const ctx = await mountWiredWorkspace();
		const composer = q<HTMLTextAreaElement>("[data-composer-textarea]")!;
		composer.focus();
		expect(document.activeElement).toBe(composer);
		fireEvent.click(q("[data-toggle-highlights]")!);
		const card = await waitForEl("[data-floating-highlights]");
		expect(card.contains(document.activeElement)).toBe(true);
		expect(document.activeElement).not.toBe(composer);

		fireEvent.keyDown(document.activeElement!, { key: "Escape" });
		await waitGone("[data-floating-highlights]");
		expect(document.activeElement).toBe(composer);
		expect(ctx.rpcCalls.some((m) => m.type === "agent.command" && m.command.type === "abort")).toBe(false);
	});

	it("reserves draft composer clearance beside the floating Inspector and drops it when closed", async () => {
		await mountWiredWorkspace();
		fireEvent.click(q("[data-new-rpc-agent]")!);
		await waitForEl("[data-draft-thread]");
		expect(q("[data-thread-composer-slot='draft']")).not.toBeNull();

		fireEvent.click(q("[data-toggle-highlights]")!);
		const card = await waitForEl("[data-floating-highlights]");
		expect(card.parentElement?.hasAttribute("data-workspace")).toBe(true);
		expect(card.parentElement?.className).toContain("relative");
		expect(card.parentElement?.contains(q("[data-draft-thread]"))).toBe(true);
		const slot = q("[data-thread-composer-slot='draft']")!;
		const slotClasses = slot.className.split(/\s+/);
		expect(slotClasses).toContain("inspector-safe-draft");
		expect(slotClasses).toContain("pl-5");
		expect(slotClasses).not.toContain("pr-5");
		expect(slot.parentElement?.className).toContain("@container");
		expect(q(".inspector-safe-stream")).toBeNull();

		fireEvent.click(q("[data-toggle-highlights]")!);
		await waitGone("[data-floating-highlights]");
		const closedClasses = q("[data-thread-composer-slot='draft']")!.className.split(/\s+/);
		expect(closedClasses).not.toContain("inspector-safe-draft");
		expect(closedClasses).toContain("pr-5");
	});

	it("opens a changed file's diff and switches to code-mode when clicked inside FloatingHighlightsCard", async () => {
		await mountWiredWorkspace([{ path: "src/auth.ts", x: ".", y: "M" }]);
		fireEvent.click(q("[data-toggle-highlights]")!);
		const changesRow = await waitForEl<HTMLButtonElement>("[data-floating-highlights] [data-highlights-summary='changes']");
		fireEvent.click(changesRow);
		const fileButton = await waitForEl<HTMLButtonElement>(`[data-floating-highlights] [data-highlights-file="${REPO}/src/auth.ts"]`);
		expect(fileButton.textContent).toContain("auth.ts");
		fireEvent.click(fileButton);

		await waitForEl("[data-mode-switcher-trigger][data-current-mode='code']");
		await waitForEl("[data-file-panel]");
		expect(q("[data-file-panel] [data-activity='changes']")?.getAttribute("aria-pressed")).toBe("true");
		await waitForEl("[data-workspace-bar] [data-tab-kind='diff']");
		expect(q("[data-tab-strip]")).toBeNull();
	});

	it("surfaces live Board alerts in the top strip, opens the per-agent Board from the Composer Board chip, jumps to a worker, and dispatches typed board_clear RPC", async () => {
		const ctx = await mountWiredWorkspace();
		await act(async () => {
			await ctx.fake.send({ type: "agent.status", agent: makeAgent({ checkoutId: ctx.repo.id, sessionModes: ["swarm"] }) } as NodeMessage);
			await ctx.fake.send({
				type: "agent.event",
				agentId: "ag-v2",
				event: {
					type: "orchestration_state",
					agentId: "ag-v2",
					snapshot: {
						version: 1,
						sessionId: "sess-v2",
						updatedAt: 1_765_152_000_000,
						swarmActive: true,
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
						workers: [],
						herderRuns: [],
						councils: [],
					},
				},
			} as NodeMessage);
			await settle(20);
		});

		await waitForEl("[data-highlights-activity-dot][data-highlights-alert='true']");
		const boardChip = await waitFor(() => {
			const el = q<HTMLButtonElement>("[data-board-chip]");
			if (!el || !el.textContent?.includes("Board 1/4")) throw new Error("Board chip not ready");
			return el;
		});
		expect(boardChip.dataset.swarmBlocked).toBe("1");
		expect(boardChip.dataset.boardDone).toBe("1");
		expect(boardChip.dataset.boardTotal).toBe("4");
		expect(boardChip.textContent).not.toContain("·");

		fireEvent.click(boardChip);
		const board = await waitForEl("[data-agent-board]");
		expect(q("[data-board-breadcrumb]")?.textContent).toContain("Refactor Shell");
		expect(q("[data-board-breadcrumb]")?.textContent).toContain("Board");
		expect(Array.from(board.querySelectorAll<HTMLElement>("[data-board-card]")).map((el) => el.dataset.boardCard)).toEqual(
			expect.arrayContaining(["c-done", "c-todo", "c-doing", "c-blocked"]),
		);
		expect(q('[data-board-card="c-blocked"] [data-board-card-note]')?.textContent).toContain("Waiting on API contract");

		// Clicking a card's worker chip opens that worker/card detail without leaving the board.
		fireEvent.click(q<HTMLButtonElement>('[data-board-card="c-blocked"] [data-board-worker-chip]')!);
		const descendant = await waitForEl("[data-descendant-inspector]");
		expect(descendant.getAttribute("data-descendant-kind")).toBe("swarm_card");
		fireEvent.click(q("[data-orchestration-close]", descendant)!);
		await waitGone("[data-descendant-inspector]");

		fireEvent.click(q<HTMLButtonElement>("[data-board-clear]")!);
		await waitFor(() =>
			expect(
				ctx.rpcCalls.some(
					(m) =>
						m.type === "agent.command" && m.agentId === "ag-v2" && m.command.type === "orchestration" && m.command.action === "board_clear",
				),
			).toBe(true),
		);

		fireEvent.click(q("[data-board-back]")!);
		await waitGone("[data-agent-board]");
		await waitForEl("[data-agent-stream]");
	});

	it("lists only current-project terminals in the floating Inspector, switches to a terminal while keeping Inspector available, and removes exited or confirms killing live terminals", async () => {
		const ctx = await mountWiredWorkspace();
		const otherCheckoutId = cid("d");
		const liveTerm: TerminalInfo = {
			terminalId: "t-proj-live",
			title: "pnpm dev",
			label: "Dev Server",
			cwd: REPO,
			checkoutId: CHECKOUT_ID,
			worktreePath: REPO,
			cols: 80,
			rows: 24,
			pid: 2222,
			createdAt: Date.now() - 10_000,
			argv: ["zsh"],
		};
		const exitedTerm: TerminalInfo = {
			terminalId: "t-proj-exited",
			title: "vitest",
			cwd: `${REPO}/apps/web`,
			checkoutId: CHECKOUT_ID,
			worktreePath: REPO,
			cols: 80,
			rows: 24,
			pid: 3333,
			createdAt: Date.now() - 60_000,
			argv: ["zsh"],
			exited: { code: 0, signal: null },
		};
		const otherProjTerm: TerminalInfo = {
			terminalId: "t-other-proj",
			title: "htop",
			cwd: `${HOME}/unrelated`,
			checkoutId: otherCheckoutId,
			worktreePath: `${HOME}/unrelated`,
			cols: 80,
			rows: 24,
			pid: 4444,
			createdAt: Date.now(),
			argv: ["zsh"],
		};

		await act(async () => {
			await ctx.fake.send({ type: "term.created", terminal: liveTerm } as NodeMessage);
			await ctx.fake.send({ type: "term.created", terminal: exitedTerm } as NodeMessage);
			await ctx.fake.send({ type: "term.created", terminal: otherProjTerm } as NodeMessage);
			await settle(20);
		});

		// Activity dot turns on while Inspector is closed and current-project terminal is live.
		await waitForEl("[data-highlights-activity-dot]");

		fireEvent.click(q("[data-toggle-highlights]")!);
		const termSection = await waitForEl("[data-floating-highlights] [data-highlights-section='terminals']");
		expect(q("[data-highlights-terminal='t-proj-live']", termSection)).not.toBeNull();
		expect(q("[data-highlights-terminal='t-proj-exited']", termSection)).not.toBeNull();
		expect(q("[data-highlights-terminal='t-other-proj']", termSection)).toBeNull();

		// Clicking the live terminal reveals it AND keeps the floating Inspector + top-bar toggle available on the terminal tab.
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-terminal='t-proj-live']", termSection)!);
		await waitForEl("[data-tab-kind='terminal']");
		expect(q("[data-toggle-highlights]")).not.toBeNull();
		const termSectionOnTab = await waitForEl("[data-floating-highlights] [data-highlights-section='terminals']");
		expect(q("[data-highlights-terminal='t-proj-live']", termSectionOnTab)?.getAttribute("aria-current")).toBe("true");

		// Clicking Remove on an exited terminal dispatches term.kill immediately (no modal).
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-kill-terminal='t-proj-exited']", termSectionOnTab)!);
		await waitFor(() => expect(ctx.rpcCalls).toContainEqual(expect.objectContaining({ type: "term.kill", terminalId: "t-proj-exited" })));

		// Clicking Kill on a live terminal opens the confirmation alertdialog rather than killing unprompted.
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-kill-terminal='t-proj-live']", termSectionOnTab)!);
		const confirmDialog = await waitForEl("[role='alertdialog']");
		expect(confirmDialog.textContent).toContain("Dev Server");
		fireEvent.click(within(confirmDialog).getByRole("button", { name: /^Kill/i }));
		await waitFor(() => expect(ctx.rpcCalls).toContainEqual(expect.objectContaining({ type: "term.kill", terminalId: "t-proj-live" })));
	});

	it("shows the agent and machine list instead of 'Connect a node' when returning from Code -> Bots -> Agents with no node selected", async () => {
		const ctx = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			home: HOME,
			repoPath: REPO,
			repoLetter: "c",
			repoOptions: { source: "configured" },
			capabilities: ["terminal", "files", "agent"],
			agents: [makeAgent()],
			initialPath: "/workspace",
			fetchOverride: (url) => {
				if (url.includes("/api/health"))
					return jsonResponse({ ok: true, version: "0.4.0", revision: "abc1234", basePath: "/", features: ["nodes", "relay"] });
				if (url.includes("/api/v1/bots")) return jsonResponse({ bots: [] });
				if (url.includes("/api/v1/sessions")) return jsonResponse({ items: [], total: 0 });
				if (url.includes("/api/v1/relay/sessions")) return jsonResponse({ items: [] });
				if (url.includes("/api/v1/chatrooms")) return jsonResponse({ rooms: [] });
			},
		});
		activeCleanup = async () => {
			ctx.view.unmount();
			ctx.client.dispose();
			await act(() => settle(10));
		};
		await waitForEl("[data-agent-list]", document, firstRender);
		// Switch to Code mode, then Bots, then back to Agents while no node is selected on /workspace.
		fireEvent.click(q("[data-mode-switcher-trigger]")!);
		fireEvent.click(q("[data-major-mode='code']", await waitForEl("[data-mode-arc-overlay]"))!);
		fireEvent.click(q("[data-rail-domain='bots']")!);
		await waitForEl("[data-bots-sidebar]");
		fireEvent.click(q("[data-rail-domain='agents']")!);
		await waitForEl("[data-agent-list]");
		expect(document.body.textContent).not.toContain("Connect a node to browse files.");
	});
});
