import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isManagedRoom, isProjectRoomVisible } from "../src/components/messenger/helpers";
import { ApiError } from "../src/lib/api";
import type { RelayRoom } from "../src/lib/types";
import { isConversationAgent } from "../src/nodes/client";
import { DEFAULT_CONVERSATION_TOOLS, type AgentInfo, type ClientRole, type NodeMessage, type StopTaskTarget } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { ConversationCanvas, ConversationsSidebar, conversationKey, listConversations } from "../src/nodes/workspace/ConversationsView";
import { CreateWorkspaceDialog, DeleteWorkspaceDialog, RenameWorkspaceDialog } from "../src/nodes/workspace/WorkspaceDialogs";
import { basenameOfProjectKey, collectLiveWorkspaceIds, disambiguateProjectGroups, normalizeRepoProjectKey, reconcileWorkspaceOverrides } from "../src/nodes/workspace/agent-grouping";
import { loadModelPreferences, type HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import type { RailNode } from "../src/nodes/workspace/places";
import { gitCheckout, rail } from "./support/checkouts";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import { connectFakeClient, DEFAULT_HOME, jsonResponse, makeAgent, makeNodeView, makeThread, makeWorkspaceSummary, reply } from "./support/workspace";
import { makeRailOps, mountWorkspacePage, type MountWorkspacePageOptions, RailHarness } from "./support/workspaceMount";

const FORBIDDEN_SLOP_RE = /[\u{1F300}-\u{1FAFF}\u26A1\u26A0\u2295\u229E\u25D4\u2B24\u25CF\u2713]/u;
const noop = () => {};
const asyncNoop = async () => {};
const q = (sel: string, root: ParentNode = document) => root.querySelector<HTMLElement>(sel);
const rowIds = (root: ParentNode) => [...root.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")).sort();
const apiAgent = (id: string, extra?: Partial<AgentInfo>) => makeAgent(id, { cwd: `${DEFAULT_HOME}/api`, ...extra });
const canvasBase = { onSpawnConversation: asyncNoop, onUpdateTools: asyncNoop, onAttach: noop, onDetach: noop, onCommand: asyncNoop, onRespond: asyncNoop, onStop: asyncNoop };

function selectGroupBy(container: HTMLElement, mode: "workspace" | "project" | "machine" | "directory" | "recents") {
	fireEvent.click(q("[data-group-by-trigger]", container)!);
	fireEvent.click(q(`[data-group-by-option='${mode}']`, q("[data-group-by-menu]")!)!);
}

async function withRfc8Workspace(opts: MountWorkspacePageOptions, run: (ctx: Awaited<ReturnType<typeof mountWorkspacePage>>) => Promise<void>) {
	vi.stubGlobal("crypto", nodeCrypto);
	const customFetch = opts.fetchOverride;
	const ctx = await mountWorkspacePage({
		...opts,
		fetchOverride: (url, init) => {
			const res = customFetch?.(url, init);
			if (res) return res;
			if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.9.0", revision: "rfc8", basePath: "/", features: ["nodes", "relay"] });
			if (url.includes("/api/v1/workspace/projects")) return jsonResponse({ projects: [] });
			if (url.includes("/api/v1/relay/sessions")) return jsonResponse({ items: [] });
		},
	});
	try {
		await run(ctx);
	} finally {
		ctx.view.unmount();
		ctx.client.dispose();
		await act(() => settle(10));
	}
}

describe("RFC-008 Agents Sidebar Group by (5 modes), canonical Project merge/disambiguation, & Workspaces", () => {
	beforeEach(() => { localStorage.clear(); Element.prototype.scrollIntoView = noop; });
	afterEach(() => localStorage.clear());

	it("supports all 5 Group by modes, pins Needs you at top, merges cross-machine repo:<url> projects, and disambiguates duplicate basenames", () => {
		const repoMac = gitCheckout("c-mac", "/home/me/api", { repository: "https://github.com/acme/api" });
		const repoLinux = gitCheckout("c-lin", "/srv/work/api", { repository: "https://github.com/acme/api.git" });
		const railNodes = new Map<string, RailNode>([["mac", rail("mac", [repoMac])], ["linux", rail("linux", [repoLinux])]]);
		const workspaces = [makeWorkspaceSummary("ws-auth", { slug: "auth-migration", name: "Auth Migration", memberCount: 2, unreadCount: 1 })];
		const nodes = [
			makeNodeView("mac", [
				apiAgent("ag-mac", { name: "API refactor", runState: "waiting_approval", projectKey: "repo:https://github.com/acme/api", projectName: "api", projectRoot: "/home/me/api", workspaceId: "ws-auth", checkoutId: repoMac.id, worktreePath: "/home/me/api" }),
				apiAgent("ag-local-a", { name: "Client A task", runState: "running", cwd: "/home/me/client-a/api", projectKey: "local:mac:hash-a", projectName: "api", projectRoot: "/home/me/client-a/api" }),
				apiAgent("ag-local-b", { name: "Client B task", cwd: "/home/me/client-b/api", projectKey: "local:mac:hash-b", projectName: "api", projectRoot: "/home/me/client-b/api" }),
				apiAgent("conv-1", { kind: "conversation", name: "General Q&A", cwd: "/home/me/.pika/conversations", conversationTools: { ...DEFAULT_CONVERSATION_TOOLS } }),
			]),
			makeNodeView("linux", [
				apiAgent("ag-linux", { name: "Linux worker", runState: "running", cwd: "/srv/work/api", projectKey: "repo:https://github.com/acme/api", projectName: "api", projectRoot: "/srv/work/api", workspaceId: "ws-auth", checkoutId: repoLinux.id, worktreePath: "/srv/work/api" }),
			]),
		];
		const onOpenChatroom = vi.fn();
		const onAssignWorkspace = vi.fn();
		const { container } = render(<RailHarness nodes={nodes} railNodeOf={(id) => railNodes.get(id)} workspaces={workspaces} onOpenChatroom={onOpenChatroom} onAssignWorkspace={onAssignWorkspace} />);

		expect(q("[data-agent-row='agent:conv-1']", container)).toBeNull();
		const pinned = q("[data-pinned-needs-you]", container)!;
		expect(pinned).not.toBeNull();
		expect(q("[data-pinned-needs-row='agent:ag-mac']", pinned)).not.toBeNull();

		const repoGroup = q("[data-project-key='repo:https://github.com/acme/api']", container)!;
		expect(repoGroup).not.toBeNull();
		expect(q("[data-project-name]", repoGroup)?.textContent).toBe("acme/api");
		expect(rowIds(repoGroup)).toEqual(["agent:ag-linux", "agent:ag-mac"]);
		expect(q("[data-agent-node-badge='mac']", repoGroup)).not.toBeNull();
		expect(q("[data-agent-node-badge='linux']", repoGroup)).not.toBeNull();
		expect(q("[data-project-key='local:mac:hash-a'] [data-project-name]", container)?.textContent).toBe("client-a/api");
		expect(q("[data-project-key='local:mac:hash-b'] [data-project-name]", container)?.textContent).toBe("client-b/api");

		selectGroupBy(container, "workspace");
		expect(q("[data-rail-list]", container)?.getAttribute("data-rail-list")).toBe("workspace");
		const wsGroup = q("[data-workspace-group='ws-auth']", container)!;
		expect(wsGroup).not.toBeNull();
		expect(q("[data-workspace-name]", wsGroup)?.textContent).toBe("Auth Migration");
		expect(q("[data-workspace-count]", wsGroup)?.textContent).toBe("2");
		expect(q("[data-workspace-unread]", wsGroup)).not.toBeNull();
		expect(rowIds(wsGroup)).toEqual(["agent:ag-linux", "agent:ag-mac"]);
		expect(rowIds(q("[data-workspace-group='ungrouped']", container)!)).toEqual(["agent:ag-local-a", "agent:ag-local-b"]);

		fireEvent.click(q("[data-workspace-open-chatroom='ws-auth']", wsGroup)!);
		expect(onOpenChatroom).toHaveBeenCalledWith(workspaces[0]);

		fireEvent.contextMenu(q("[data-agent-row='agent:ag-mac']", wsGroup)!, { clientX: 20, clientY: 20 });
		const agentMenuEl = [...document.querySelectorAll<HTMLElement>("[data-agent-menu]")].find((el) => el.getAttribute("data-agent-menu") === "mac\nagent:ag-mac")!;
		const moveItem = q("[data-menu-item='move-workspace']", agentMenuEl)!;
		expect(moveItem).not.toBeNull();
		fireEvent.pointerMove(moveItem);
		fireEvent.mouseEnter(moveItem);
		fireEvent.click(moveItem);
		const ungroupBtn = q("[data-menu-item='ungroup-workspace']");
		if (ungroupBtn) {
			fireEvent.click(ungroupBtn);
			expect(onAssignWorkspace).toHaveBeenCalledWith("mac", "ag-mac", null);
		} else {
			fireEvent.keyDown(agentMenuEl, { key: "Escape" });
		}

		selectGroupBy(container, "machine");
		expect(q("[data-rail-list]", container)?.getAttribute("data-rail-list")).toBe("machine");
		expect(container.querySelectorAll("[data-machine-group]")).toHaveLength(2);
		expect(q("[data-machine-group='linux'] [data-agent-row='agent:ag-linux']", container)).not.toBeNull();

		selectGroupBy(container, "directory");
		expect(q("[data-rail-list]", container)?.getAttribute("data-rail-list")).toBe("directory");
		expect(q("[data-directory-cwd='/srv/work/api']", container)).not.toBeNull();
		expect(q("[data-directory-cwd='/home/me/client-a/api']", container)).not.toBeNull();

		selectGroupBy(container, "recents");
		expect(q("[data-rail-list]", container)?.getAttribute("data-rail-list")).toBe("recents");
		expect(q("[data-rail-section='needs'] [data-agent-row='agent:ag-mac']", container)).not.toBeNull();
		expect(FORBIDDEN_SLOP_RE.test(container.textContent ?? "")).toBe(false);
	});

	it("exposes data-node-projects and data-node-state='online' in Project view for a single online node both empty and with projects", () => {
		const stubOps = { ...makeRailOps({}, []), can: () => true };
		const repo = gitCheckout("c-mac", "/home/me/api", { repository: "https://github.com/acme/api" });
		const cases: Array<{ agents: AgentInfo[]; railNode?: RailNode; check: (c: HTMLElement, s: HTMLElement) => void }> = [
			{ agents: [], check: (_c, s) => expect(s.textContent).toContain("Listing repositories") },
			{ agents: [], railNode: rail("mac", []), check: (c, s) => { expect(q("[data-node]", c)).toBeNull(); expect(q("[data-no-projects='mac']", s)).not.toBeNull(); } },
			{ agents: [apiAgent("ag-1", { checkoutId: repo.id, worktreePath: "/home/me/api" })], railNode: rail("mac", [repo]), check: (c, s) => { expect(q("[data-node]", c)).toBeNull(); expect(q("[data-project-name]", s)?.textContent).toBe("api"); } },
		];
		for (const { agents, railNode, check } of cases) {
			const view = render(<RailHarness nodes={[makeNodeView("mac", agents)]} railNodeOf={(id) => (id === "mac" ? railNode : undefined)} ops={stubOps} />);
			expect(q("[data-node-strip]", view.container)).toBeNull();
			const section = q("[data-node-projects='mac'][data-node-state='online']", view.container);
			expect(section).not.toBeNull();
			check(view.container, section!);
			expect(view.container.querySelectorAll("[data-node-state]")).toHaveLength(1);
			view.unmount();
		}
	});

	it("normalizes canonical repo:<url> keys identically to Rust repo_project_key and disambiguates remote host collisions", () => {
		for (const [input, expected] of [
			["HTTPS://GitHub.com/Acme/Api.git/", "repo:https://github.com/Acme/Api"],
			["http://Git.Internal:8080/Team/App.git", "repo:http://git.internal:8080/Team/App"],
			["git@github.com:Acme/Api.git", "repo:https://github.com/Acme/Api"],
			["ssh://git@github.com/Acme/Api.git", "repo:https://github.com/Acme/Api"],
			["repo:https://github.com/Acme/Api", "repo:https://github.com/Acme/Api"],
			["repo:github.com/Acme/Api", "repo:https://github.com/Acme/Api"],
		] as const) {
			expect(normalizeRepoProjectKey(input)).toBe(expected);
		}
		expect(basenameOfProjectKey("repo:https://github.com/acme/api")).toBe("api");
		expect(
			disambiguateProjectGroups([
				{ projectKey: "repo:https://github.com/acme/api", baseName: "api", nodeNames: ["mac"] },
				{ projectKey: "repo:https://gitlab.com/acme/api", baseName: "api", nodeNames: ["mac"] },
			]).map((r) => r.displayName),
		).toEqual(["github.com/acme/api", "gitlab.com/acme/api"]);
	});

	it("handles Create (including 429 workspace_limit_reached), Rename, and Delete Workspace dialogs", async () => {
		const submitInput = (sel: string, value: string) => {
			const el = document.querySelector<HTMLInputElement>(sel)!;
			fireEvent.change(el, { target: { value } });
			fireEvent.submit(el.closest("form")!);
		};
		const onCreate = vi.fn().mockRejectedValueOnce(new ApiError(429, "workspace_limit_reached", "workspace_limit_reached"));
		const createView = render(<CreateWorkspaceDialog onCreate={onCreate} onCancel={noop} />);
		submitInput("[data-workspace-name-input]", "Release 2.0");
		await waitFor(() => expect(q("[data-workspace-dialog-error]")?.textContent).toContain("Workspace limit reached"));
		createView.unmount();

		const ws = makeWorkspaceSummary("ws-1", { slug: "release-2-0", name: "Release 2.0", memberCount: 3 });
		const onRename = vi.fn().mockResolvedValue(undefined);
		const renameView = render(<RenameWorkspaceDialog workspace={ws} onRename={onRename} onCancel={noop} />);
		submitInput("[data-workspace-rename-input]", "Release 2.1");
		await waitFor(() => expect(onRename).toHaveBeenCalledWith("ws-1", "Release 2.1"));
		renameView.unmount();

		const onDelete = vi.fn().mockResolvedValue(undefined);
		render(<DeleteWorkspaceDialog workspace={ws} onDelete={onDelete} onCancel={noop} />);
		fireEvent.click(q("[data-workspace-delete-confirm]")!);
		await waitFor(() => expect(onDelete).toHaveBeenCalledWith("ws-1"));
	});
});

describe("RFC-008 Chatrooms Relay v2 grouping & managed room guards", () => {
	const member = (sessionId: string, device: string, deviceName: string, cwd?: string) => ({ sessionId, device, deviceName, ...(cwd ? { cwd } : {}), online: true, state: "idle" as const, joinedAt: "2026-01-01T00:00:00Z" });
	const makeRoom = (name: string, kind: RelayRoom["kind"], extra: Partial<RelayRoom>): RelayRoom => ({ name, kind, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", messageCount: 0, members: [], ...extra });
	const [m1, m2] = [member("s1", "d1", "mac", "/home/me/api"), member("s2", "d2", "linux", "/srv/api")];
	const rooms: RelayRoom[] = [
		makeRoom("ws-auth", "workspace", { workspaceId: "ws-1", messageCount: 2, members: [m1, m2] }),
		makeRoom("proj-api-active", "project", { projectKey: "repo:https://github.com/acme/api", members: [m1, m2] }),
		makeRoom("proj-solo-quiet", "project", { projectKey: "repo:https://github.com/acme/solo", members: [member("s3", "d1", "mac")] }),
		makeRoom("general", "custom", { messageCount: 1, members: [member("s1", "d1", "mac")] }),
	];

	it("groups Workspace, Project Peer (shown when active >=2 or unread), and Custom rooms, and hides delete/leave/add on managed rooms", async () => {
		expect([isManagedRoom(rooms[0]!), isManagedRoom(rooms[1]!), isManagedRoom(rooms[3]!)]).toEqual([true, true, false]);
		expect([isProjectRoomVisible(rooms[1]!), isProjectRoomVisible(rooms[2]!)]).toEqual([true, false]);

		const source = createFakeServer({ relay: true });
		const { container } = renderApp("/chatrooms", async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/v1/relay/rooms")) {
				const parsed = new URL(url, "http://localhost");
				if (parsed.pathname === "/api/v1/relay/rooms") return jsonResponse({ items: rooms });
				const found = rooms.find((r) => r.name === decodeURIComponent(parsed.pathname.slice("/api/v1/relay/rooms/".length)));
				if (found) return jsonResponse({ room: found, messages: [] });
			}
			return source.fetch(input, init);
		});

		await waitFor(() => expect(q("[data-room-group='workspace']", container)).not.toBeNull(), firstRender);
		expect(q("[data-room-group='workspace'] [data-imessage-thread='room:ws-auth']", container)).not.toBeNull();
		expect(q("[data-room-group='project'] [data-imessage-thread='room:proj-api-active']", container)).not.toBeNull();
		expect(q("[data-imessage-thread='room:proj-solo-quiet']", container)).toBeNull();
		expect(q("[data-room-group='custom'] [data-imessage-thread='room:general']", container)).not.toBeNull();

		fireEvent.click(q("[data-imessage-thread='room:ws-auth']", container)!);
		await waitFor(() => expect(q("[data-imessage-active-title]", container)?.textContent).toContain("ws-auth"));
		for (const sel of ["[data-imessage-delete-room-ask]", "[data-imessage-edit-topic]"]) expect(q(sel, container)).toBeNull();
		fireEvent.click(q("[data-imessage-manage-members]", container)!);
		await waitFor(() => expect(q("[data-imessage-member-drawer]", container)).not.toBeNull());
		for (const sel of ["[data-imessage-add-members]", "[data-imessage-toggle-member]"]) expect(q(sel, container)).toBeNull();
		expect(q("[data-imessage-managed-room-note]", container)).not.toBeNull();
		expect(q("[data-imessage-represent-member='s1']", container)).not.toBeNull();
		expect(q("[data-imessage-member-drawer]", container)?.textContent).toContain("…/me/api");
		expect(q("[data-imessage-member-drawer]", container)?.textContent).toContain("/srv/api");

		fireEvent.click(q("[data-imessage-thread='room:general']", container)!);
		await waitFor(() => expect(q("[data-imessage-delete-room-ask]", container)).not.toBeNull());
	});
});

describe("RFC-008 Alma / Cherry Studio Conversations domain", () => {
	it("renders zero code/git/worktree/Major-Mode chrome, spawns via agent.spawn, and reads/toggles live conversationTools", async () => {
		const convAgent = apiAgent("conv-42", { kind: "conversation", name: "Architecture Notes", pinned: true, conversationTools: { browser: false, mcp: true, memory: true, web: false } });
		const capableNode = makeNodeView("mac", [convAgent], { capabilities: ["terminal", "files", "agent"] });
		expect(isConversationAgent(convAgent)).toBe(true);
		expect(listConversations([capableNode])).toHaveLength(1);

		const onSpawnConversation = vi.fn().mockResolvedValue(undefined);
		const onUpdateTools = vi.fn().mockResolvedValue(undefined);
		const draft = render(<ConversationCanvas {...canvasBase} nodes={[capableNode]} onSpawnConversation={onSpawnConversation} onUpdateTools={onUpdateTools} />);
		expect(q("[data-conversation-tool='memory']", draft.container)?.getAttribute("aria-pressed")).toBe("true");
		expect(q("[data-conversation-tool='web']", draft.container)?.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(q("[data-conversation-tool='web']", draft.container)!);
		expect(q("[data-conversation-tool='web']", draft.container)?.getAttribute("aria-pressed")).toBe("true");
		fireEvent.change(q("[data-conversation-input]", draft.container)!, { target: { value: "Summarize RFC-008" } });
		fireEvent.click(q("[data-conversation-send]", draft.container)!);
		await waitFor(() => expect(onSpawnConversation).toHaveBeenCalledWith("mac", expect.objectContaining({ message: "Summarize RFC-008", conversationTools: { browser: false, mcp: false, memory: true, web: true } })));
		draft.unmount();

		const active = render(<ConversationCanvas {...canvasBase} nodes={[capableNode]} active={{ key: conversationKey("mac", convAgent.agentId), node: capableNode, agent: convAgent }} onSpawnConversation={onSpawnConversation} onUpdateTools={onUpdateTools} />);
		expect(q("[data-conversation-tool='mcp']", active.container)?.getAttribute("aria-pressed")).toBe("true");
		expect(q("[data-conversation-tool='browser']", active.container)?.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(q("[data-conversation-tool='browser']", active.container)!);
		await waitFor(() => expect(onUpdateTools).toHaveBeenCalledWith("mac", "conv-42", { browser: true, mcp: true, memory: true, web: false }));
		for (const sel of ["[data-mode-switcher-trigger]", "[data-floating-highlights]", "[data-workspace-place]", "[data-selfdrive-toggle]"]) expect(q(sel, active.container)).toBeNull();
		expect(FORBIDDEN_SLOP_RE.test(active.container.textContent ?? "")).toBe(false);
	});

	it("opens polished right-click context menus on conversation rows and empty sidebar background", () => {
		const convAgent = apiAgent("conv-42", { kind: "conversation", name: "Architecture Notes", pinned: true });
		const capableNode = makeNodeView("mac", [convAgent], { capabilities: ["terminal", "files", "agent"] });
		const onNewConversation = vi.fn();
		const onTogglePin = vi.fn();
		const { container } = render(<ConversationsSidebar nodes={[capableNode]} onSelect={vi.fn()} onNewConversation={onNewConversation} onTogglePin={onTogglePin} onArchive={vi.fn()} onDelete={vi.fn()} />);

		const row = q("[data-conversation-row='conv-42']", container)!;
		fireEvent.pointerDown(row, { button: 2 });
		fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
		const rowMenu = q("[data-conversation-context-menu='conv-42']")!;
		expect(rowMenu).not.toBeNull();
		expect(q("[data-conversations-bg-menu]")).toBeNull();
		expect([...rowMenu.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"))).toEqual(["open", "pin", "copy-session", "archive", "delete"]);
		fireEvent.click(q("[data-menu-item='pin']", rowMenu)!);
		expect(onTogglePin).toHaveBeenCalledWith("mac", convAgent);

		const listBg = row.closest(".overflow-y-auto")!;
		fireEvent.pointerDown(listBg, { button: 2 });
		fireEvent.contextMenu(listBg, { clientX: 30, clientY: 80 });
		const bgMenu = q("[data-conversations-bg-menu]")!;
		expect(bgMenu).not.toBeNull();
		fireEvent.click(q("[data-menu-item='new-conversation']", bgMenu)!);
		expect(onNewConversation).toHaveBeenCalledTimes(1);
	});

	it("keeps ConversationsSidebar clean at rest and reveals on-demand filter via rail.filter with filtering, ArrowDown focus, and Escape collapse", () => {
		const capableNode = makeNodeView("mac", [apiAgent("conv-a", { kind: "conversation", name: "Infrastructure Benchmark Critique" }), apiAgent("conv-b", { kind: "conversation", name: "Carrel Planning Notes" })], { capabilities: ["terminal", "files", "agent"] });
		const commands = { current: {} as Record<string, () => void> };
		const { container } = render(<ConversationsSidebar nodes={[capableNode]} onSelect={vi.fn()} onNewConversation={vi.fn()} commands={commands} />);

		expect(q("[data-conversations-search-toggle]", container)).toBeNull();
		expect(q("[data-rail-filter-toggle]", container)).toBeNull();
		expect(q("[data-conversations-search]", container)).toBeNull();
		expect(typeof commands.current["rail.filter"]).toBe("function");

		act(() => commands.current["rail.filter"]!());
		const input = container.querySelector<HTMLInputElement>("[data-conversations-search]")!;
		expect(input).not.toBeNull();
		expect(document.activeElement).toBe(input);

		fireEvent.change(input, { target: { value: "benchmark" } });
		expect(q("[data-conversation-row='conv-a']", container)).not.toBeNull();
		expect(q("[data-conversation-row='conv-b']", container)).toBeNull();
		fireEvent.keyDown(input, { key: "ArrowDown" });
		expect(document.activeElement).toBe(q("[data-conversation-row='conv-a']", container));

		fireEvent.keyDown(input, { key: "Escape" });
		expect(q("[data-conversations-search]", container)).toBeNull();
		expect(q("[data-conversation-row='conv-b']", container)).not.toBeNull();
	});
});

describe("RFC-008 Orchestration Inspector & Typed Stop Controls", () => {
	it("opens inspector for nested Workers, Herder runs/steps, and Council deliberations/advisors with exact Stop scopes", async () => {
		const thread = makeThread({
			agentId: "root-1",
			runState: "running",
			orchestrationState: {
				version: 1,
				sessionId: "sess-root-1",
				updatedAt: 1,
				swarmActive: false,
				board: { version: 1, sessionId: "sess-root-1", updatedAt: 1, cards: [] },
				workers: [
					{ id: "sub-parent", kind: "agent", role: "explore", description: "Explore auth", status: "running" },
					{ id: "sub-grandchild", kind: "agent", parentId: "sub-parent", role: "explore", description: "Inspect tokens", status: "running", output: "Checking JWT validation" },
				],
				herderRuns: [
					{
						runId: "run-42",
						title: "Migrate OAuth",
						status: "launching",
						running: true,
						launchActive: true,
						completedSteps: 1,
						totalSteps: 2,
						steps: [
							{ stepId: "step-1", label: "Plan schema", status: "done", running: false, role: "planner" },
							{ stepId: "step-2", label: "Implement routes", status: "running", running: true, role: "worker" },
						],
					},
				],
				councils: [
					{
						councilId: "council-7",
						title: "Storage Engine Tradeoffs",
						status: "running",
						running: true,
						phase: "deliberation",
						advisors: [{ advisorId: "adv-1", label: "Systems Advisor", status: "running", running: true, role: "systems" }],
					},
				],
			},
		});
		const stopCalls: Array<{ agentId: string; target: StopTaskTarget }> = [];
		const onStopTask = vi.fn(async (agentId: string, target: StopTaskTarget) => {
			stopCalls.push({ agentId, target });
			return { stopped: true, scope: target.kind };
		});
		const { container } = render(
			<AgentThreadView node="mac" nodeName="mac" home={DEFAULT_HOME} agent={apiAgent("root-1", { runState: "running" })} thread={thread} connected highlightsOpen onAttach={noop} onDetach={noop} onCommand={asyncNoop} onRespond={asyncNoop} onStop={asyncNoop} onStopTask={onStopTask} />,
		);

		const expectInspector = (kind: string) => {
			const el = q("[data-descendant-inspector]", container)!;
			expect(el.getAttribute("data-descendant-kind")).toBe(kind);
			expect(q("textarea", el)).toBeNull();
			return el;
		};

		const grandchildRow = q("[data-highlights-subagent='sub-grandchild']", container)!;
		expect(grandchildRow.getAttribute("data-subagent-depth")).toBe("1");
		fireEvent.click(within(grandchildRow).getByRole("button", { name: /^Inspect tokens/ }));
		const subInspector = expectInspector("worker");
		expect(q("[data-composer-textarea]", subInspector)).toBeNull();
		expect(q("[data-subtree-cancel-label]", subInspector)?.textContent).toContain("nested child");
		fireEvent.click(q("[data-stop-task='worker']", subInspector)!);
		await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind: "worker", workerId: "sub-grandchild" } }));

		const stepRow = q("[data-highlights-herder-step='step-2']", container)!;
		expect(q("[data-stop-task]", stepRow)).toBeNull();
		fireEvent.click(within(stepRow).getByRole("button"));
		const stepInspector = expectInspector("herder_step");
		expect(stepInspector.getAttribute("data-descendant-readonly")).toBe("true");
		expect(q("[data-stop-task]", stepInspector)).toBeNull();
		expect(q("[data-herder-step-readonly-note]", stepInspector)).not.toBeNull();

		fireEvent.click(within(q("[data-highlights-herder='run-42']", container)!).getByRole("button", { name: /^Migrate OAuth/ }));
		const runInspector = expectInspector("herder_run");
		for (const kind of ["herder_launch", "herder_run"] as const) {
			fireEvent.click(q(`[data-stop-task='${kind}']`, runInspector)!);
			await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind, runId: "run-42" } }));
		}

		const advisorRow = q("[data-highlights-council-advisor='adv-1']", container)!;
		expect(q("[data-stop-task]", advisorRow)).toBeNull();
		fireEvent.click(within(advisorRow).getByRole("button"));
		expect(q("[data-stop-task]", expectInspector("council_advisor"))).toBeNull();

		fireEvent.click(q("[data-highlights-stop-council='council-7']", container)!);
		await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind: "council", councilId: "council-7" } }));
		expect(FORBIDDEN_SLOP_RE.test(screen.getByRole("region", { name: /Read-only inspector/ }).textContent ?? "")).toBe(false);
	});
});

describe("RFC-008 NodesClient wire helpers (agent.spawn conversation, conversation.updateTools, agent.command orchestration stop)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("sends agent.spawn (conversation profile), conversation.updateTools, and agent.command (orchestration stop) over E2E channel", async () => {
		vi.stubGlobal("crypto", nodeCrypto);
		const { client, rpcCalls } = await connectFakeClient({
			nodeId: "mac",
			nodeName: "mac",
			capabilities: ["terminal", "files", "agent"],
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "agent.spawn" && msg.profile.kind === "conversation") { reply(node, msg.id, { agent: apiAgent("conv-rpc-1", { kind: "conversation", conversationTools: msg.profile.tools ?? { ...DEFAULT_CONVERSATION_TOOLS } }) }); return true; }
				if (msg.type === "conversation.updateTools") { reply(node, msg.id, { agent: apiAgent(msg.agentId, { kind: "conversation", conversationTools: msg.conversationTools }) }); return true; }
				if (msg.type === "agent.command" && msg.command.type === "orchestration" && msg.command.action === "stop") { reply(node, msg.id, { response: { command: "orchestration", data: { action: "stop", stopped: true, scope: msg.command.target.kind, abortedIds: ["sub-9"] } } }); return true; }
			},
		});

		const spawned = await client.spawnConversation("mac", { tools: { browser: false, mcp: true, memory: true, web: true } });
		expect(spawned.kind).toBe("conversation");
		expect(spawned.conversationTools).toEqual({ browser: false, mcp: true, memory: true, web: true });
		expect((await client.updateConversationTools("mac", "conv-rpc-1", { browser: true, mcp: true, memory: true, web: true })).conversationTools?.browser).toBe(true);
		expect(await client.stopAgentTask("mac", "ag-root", { kind: "worker", workerId: "sub-9" })).toEqual({ stopped: true, scope: "worker", abortedIds: ["sub-9"] });
		expect(rpcCalls.map((m) => m.type)).toEqual(expect.arrayContaining(["agent.spawn", "conversation.updateTools", "agent.command"]));
		client.dispose();
	});
});

describe("RFC-008 live workspace sync, multi-node draft providers, and Conversation ?resume routing", () => {
	beforeEach(() => { localStorage.clear(); Element.prototype.scrollIntoView = noop; });
	afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });

	it("reconciles live agent.status workspaceId transitions without stale override shadowing and refreshes Workspaces", async () => {
		const rec = reconcileWorkspaceOverrides(new Map([["mac\nag-1", "ws-1"]]), new Map([["mac\nag-1", "ws-2"]]), new Map([["mac\nag-1", "ws-1"]]));
		expect(rec.changedKeys).toEqual(["mac\nag-1"]);
		expect(rec.externalChangedKeys).toEqual(["mac\nag-1"]);
		expect(rec.overrideRemoved).toBe(true);
		expect(rec.nextOverrides.has("mac\nag-1")).toBe(false);

		const repo = gitCheckout("c", "/home/me/api", { source: "configured", repository: "https://github.com/acme/api" });
		const initialAgent = apiAgent("ag-1", { name: "API Worker", checkoutId: repo.id, worktreePath: "/home/me/api", projectKey: "repo:https://github.com/acme/api", projectName: "api", projectRoot: "/home/me/api", workspaceId: "ws-1" });
		let workspaceFetchCount = 0;
		let agentsFetchCount = 0;
		const wsList = [makeWorkspaceSummary("ws-1", { slug: "alpha", name: "Alpha", roomName: "ws-alpha", memberCount: 1 }), makeWorkspaceSummary("ws-2", { slug: "beta", name: "Beta", roomName: "ws-beta", memberCount: 0 })];

		await withRfc8Workspace(
			{
				checkouts: [repo],
				agents: [initialAgent],
				initialPath: "/workspace/n1/agent:ag-1",
				fetchOverride: (url) => {
					if (url.includes("/api/v1/workspaces")) { workspaceFetchCount += 1; return jsonResponse({ items: wsList }); }
					if (url.includes("/api/v1/agents")) {
						return ++agentsFetchCount === 1
							? jsonResponse({ items: [{ nodeId: "n1", agentId: "ag-1", kind: "agent", workspaceId: "ws-1", archived: false, updatedAt: "2026-01-01T00:00:00Z" }] })
							: new Response("error", { status: 500 });
					}
				},
			},
			async ({ fake }) => {
				await waitFor(() => expect(q("[data-agent-thread='ag-1']")).not.toBeNull());
				await waitFor(() => expect(workspaceFetchCount).toBeGreaterThanOrEqual(1));
				await waitFor(() => expect(agentsFetchCount).toBeGreaterThanOrEqual(1));

				selectGroupBy(document.body, "workspace");
				await waitFor(() => expect(q("[data-workspace-group='ws-1'] [data-agent-row='agent:ag-1']")).not.toBeNull());

				const beforeMove = workspaceFetchCount;
				await act(async () => { await fake.send({ type: "agent.status", agent: { ...initialAgent, workspaceId: "ws-2" } } as NodeMessage); });
				await waitFor(() => expect(q("[data-workspace-group='ws-2'] [data-agent-row='agent:ag-1']")).not.toBeNull());
				expect(q("[data-workspace-group='ws-1'] [data-agent-row='agent:ag-1']")).toBeNull();
				await waitFor(() => expect(workspaceFetchCount).toBeGreaterThan(beforeMove));

				const beforeSwitch = workspaceFetchCount;
				fireEvent.click(q("[data-rail-domain='conversations']")!);
				await waitFor(() => expect(q("[data-workspace-subview='conversations']")).not.toBeNull());
				fireEvent.click(q("[data-rail-domain='agents']")!);
				await waitFor(() => expect(workspaceFetchCount).toBeGreaterThan(beforeSwitch));
			},
		);

		expect(collectLiveWorkspaceIds([makeNodeView("n1", [apiAgent("ag-1", { workspaceId: "ws-2" }), apiAgent("conv-1", { kind: "conversation" })])])).toEqual(new Map([["n1\nag-1", "ws-2"]]));
	});

	it("targets the selected node's providers, clientRole, and ModelsPanel in multi-node Draft Conversations", async () => {
		const nodes = [
			makeNodeView("node-a", [], { capabilities: ["terminal", "files", "agent"], name: "Studio A" }),
			makeNodeView("node-b", [], { capabilities: ["terminal", "files", "agent"], name: "Studio B" }),
		];
		const prov = (providerId: string, name: string, modelId: string, modelName: string, reasoning = true): HarnessModelProvider[] => [{ providerId, name, configured: true, models: [{ id: modelId, name: modelName, reasoning }] }];
		const providersByNode = new Map<string, readonly HarnessModelProvider[]>([
			["node-a", prov("prov-a", "Provider A", "model-a1", "Alpha Model")],
			["node-b", prov("prov-b", "Provider B", "model-b1", "Beta Model")],
		]);
		const roles: Record<string, ClientRole> = { "node-a": "member", "node-b": "admin" };
		const onConnectProvider = vi.fn();
		render(<ConversationCanvas {...canvasBase} nodes={nodes} providersByNode={providersByNode} clientRoleOf={(nodeId) => roles[nodeId]} onConnectProvider={onConnectProvider} />);

		expect(q("[data-conversation-canvas]")?.getAttribute("data-conversation-node-id")).toBe("node-a");
		fireEvent.click(q("[data-model-picker-trigger]")!);
		await waitFor(() => expect(q("[data-model-picker-list]")?.textContent).toContain("Alpha Model"));
		expect(q("[data-model-connect-provider]")).toBeNull();
		fireEvent.click(q("[data-model-picker-trigger]")!);

		fireEvent.click(q("[data-conversation-node-select]")!);
		const nodeBOption = await screen.findByRole("option", { name: "Studio B" });
		fireEvent.pointerDown(nodeBOption);
		fireEvent.click(nodeBOption);
		await waitFor(() => expect(q("[data-conversation-canvas]")?.getAttribute("data-conversation-node-id")).toBe("node-b"));
		fireEvent.click(q("[data-model-picker-trigger]")!);
		await waitFor(() => expect(q("[data-model-picker-list]")?.textContent).toContain("Beta Model"));
		expect(q("[data-model-picker-list]")?.textContent).not.toContain("Alpha Model");
		const connectBtn = document.querySelector<HTMLButtonElement>("[data-model-connect-provider]")!;
		expect(connectBtn).not.toBeNull();
		fireEvent.click(connectBtn);
		expect(onConnectProvider).toHaveBeenCalledWith(undefined, "node-b");
	});

	it("keeps draft model and thinking preferences live-synced with ModelPickerPopover without clobbering localStorage", async () => {
		localStorage.clear();
		const nodes = [makeNodeView("node-a", [], { capabilities: ["terminal", "files", "agent"], name: "Alpha" })];
		const providers: HarnessModelProvider[] = [
			{
				providerId: "anthropic",
				name: "Anthropic",
				configured: true,
				models: [
					{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
					{ id: "claude-opus-4-6", name: "Claude Opus 4.6", reasoning: true, contextWindow: 200_000 },
				],
			},
		];
		render(<ConversationCanvas {...canvasBase} nodes={nodes} providers={providers} />);

		fireEvent.click(q("[data-model-picker-trigger]")!);
		await waitFor(() => expect(q("[data-model-option='anthropic/claude-opus-4-6']")).not.toBeNull());
		fireEvent.click(q("[data-model-option='anthropic/claude-opus-4-6']")!);
		expect(loadModelPreferences().lastModel).toEqual({ provider: "anthropic", modelId: "claude-opus-4-6" });

		// Change thinking effort in draft mode, then favorite another model in the popover:
		// ctrl.modelPrefs must stay live-synced so favoriting does not overwrite lastModel/lastThinking.
		fireEvent.click(q("[data-thinking-picker]")!);
		await waitFor(() => expect(q("[data-thinking-option='high']")).not.toBeNull());
		fireEvent.click(q("[data-thinking-option='high']")!);
		expect(loadModelPreferences().lastThinking).toBe("high");

		fireEvent.click(q("[data-model-picker-trigger]")!);
		await waitFor(() => expect(q("[data-model-favorite-toggle='anthropic/claude-sonnet-4-5']")).not.toBeNull());
		fireEvent.click(q("[data-model-favorite-toggle='anthropic/claude-sonnet-4-5']")!);

		const prefs = loadModelPreferences();
		expect(prefs.lastModel).toEqual({ provider: "anthropic", modelId: "claude-opus-4-6" });
		expect(prefs.lastThinking).toBe("high");
		expect(prefs.favorites).toContain("anthropic/claude-sonnet-4-5");
		expect(q("[data-model-section='recent']")?.textContent).toContain("Claude Opus 4.6");
	});

	it("routes ?resume=<sessionId> for a Conversation into the Conversations domain without opening a coding Agent tab", async () => {
		const resumedConversation = apiAgent("conv-resumed", { kind: "conversation", sessionId: "sess-conv-resume", rootSessionId: "sess-conv-resume", name: "Resumed Chat", cwd: "/home/me/.pika/conversations/sess-conv-resume", conversationTools: { browser: false, mcp: true, memory: true, web: true } });
		await withRfc8Workspace(
			{
				checkouts: [],
				initialPath: "/workspace/n1?resume=sess-conv-resume",
				onMessage: (msg, node) => {
					if ("id" in msg && msg.type === "agent.resume" && msg.sessionId === "sess-conv-resume") { reply(node, msg.id, { agent: resumedConversation }); return true; }
				},
			},
			async () => {
				await waitFor(() => expect(q("[data-workspace-subview='conversations'] [data-conversation-id='conv-resumed']")).not.toBeNull());
				expect(q("[data-conversation-title]")?.textContent).toBe("Resumed Chat");
				await waitFor(() => expect(q("[data-testid='loc']")?.textContent).not.toContain("resume="));
				expect(q("[data-agent-thread='conv-resumed']")).toBeNull();
			},
		);
	});
});
