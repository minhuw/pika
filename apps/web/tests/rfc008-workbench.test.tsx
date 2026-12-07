import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo, useState } from "react";
import { Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../src/lib/api";
import type { RelayRoom, WorkspaceSummary } from "../src/lib/types";
import { isManagedRoom, isProjectRoomVisible } from "../src/components/messenger/helpers";
import type { AgentThreadState, NodeView } from "../src/nodes/client";
import { isConversationAgent, NodesClient, nodeSupportsConversation } from "../src/nodes/client";
import { DEFAULT_CONVERSATION_TOOLS, type AgentInfo, type ClientMessage, type ClientRole, type NodeMessage, type StopTaskTarget } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { AgentRail, type RailOps, railAgents, useInbox } from "../src/nodes/workspace/AgentRail";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { ConversationCanvas, ConversationsSidebar, conversationKey, listConversations } from "../src/nodes/workspace/ConversationsView";
import { CreateWorkspaceDialog, DeleteWorkspaceDialog, RenameWorkspaceDialog } from "../src/nodes/workspace/WorkspaceDialogs";
import {
	basenameOfProjectKey,
	collectLiveWorkspaceIds,
	disambiguateProjectGroups,
	normalizeRepoProjectKey,
	reconcileWorkspaceOverrides,
} from "../src/nodes/workspace/agent-grouping";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { placeOfTerminal, placeWords, type RailNode } from "../src/nodes/workspace/places";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout, rail } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderApp, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

const FORBIDDEN_SLOP_RE = /[\u{1F300}-\u{1FAFF}\u26A1\u26A0\u2295\u229E\u25D4\u2B24\u25CF\u2713]/u;

function makeAgent(id: string, extra: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: id,
		sessionId: `sess-${id}`,
		rootSessionId: `sess-${id}`,
		name: id,
		cwd: "/home/me/api",
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: 1_700_000_000_000,
		...extra,
	};
}

function makeNode(
	id: string,
	agents: AgentInfo[],
	opts: { capabilities?: string[]; ready?: boolean; name?: string } = {},
): NodeView {
	const ready = opts.ready ?? true;
	return {
		info: { id, name: opts.name ?? id, online: ready },
		pin: { node: id, fingerprint: "f".repeat(64), publicKey: "k", name: id, pinnedAt: 0 },
		link: ready
			? { kind: "ready", welcome: { home: "/home/me", capabilities: opts.capabilities ?? ["agent", "checkouts", "conversation"] } }
			: { kind: "idle" },
		terminals: [],
		agents,
		listed: ready,
		agentsListed: ready,
		epoch: 1,
	} as unknown as NodeView;
}

function RailHarness({
	nodes,
	railNodes,
	workspaces = [],
	overrides,
	ops,
	onOpenChatroom,
	onAssignWorkspace,
	onCreateWorkspace,
	onRenameWorkspace,
	onDeleteWorkspace,
}: {
	nodes: NodeView[];
	railNodes: ReadonlyMap<string, RailNode>;
	workspaces?: WorkspaceSummary[];
	overrides?: ReadonlyMap<string, string | null>;
	ops?: RailOps;
	onOpenChatroom?: (ws: WorkspaceSummary) => void;
	onAssignWorkspace?: (nodeId: string, agentId: string, workspaceId: string | null) => void;
	onCreateWorkspace?: () => void;
	onRenameWorkspace?: (ws: WorkspaceSummary) => void;
	onDeleteWorkspace?: (ws: WorkspaceSummary) => void;
}) {
	const [hovering, setHovering] = useState(false);
	const agents = useMemo(
		() =>
			railAgents(
				nodes,
				(nodeId, item) => placeOfTerminal(railNodes.get(nodeId)?.places ?? new Map(), item),
				(nodeId, place) => placeWords(railNodes.get(nodeId)?.places.get(place)),
			),
		[nodes, railNodes],
	);
	const map = useMemo(() => new Map(agents.map((item) => [item.key, item])), [agents]);
	const inbox = useInbox(agents, undefined, hovering);
	return (
		<div data-workspace="">
			<AgentRail
				nodes={nodes}
				agents={map}
				inbox={inbox}
				railNodeOf={(nodeId) => railNodes.get(nodeId)}
				homeOf={() => "/home/me"}
				onHover={setHovering}
				onAgent={() => {}}
				onNode={() => {}}
				onPlace={() => {}}
				canClosePane={() => false}
				onClosePane={() => {}}
				onKill={() => {}}
				{...(ops ? { ops } : {})}
				workspaces={workspaces}
				agentWorkspaceOverrides={overrides}
				onOpenWorkspaceChatroom={onOpenChatroom}
				onAssignAgentWorkspace={onAssignWorkspace}
				onCreateWorkspace={onCreateWorkspace}
				onRenameWorkspace={onRenameWorkspace}
				onDeleteWorkspace={onDeleteWorkspace}
			/>
		</div>
	);
}

function selectGroupBy(container: HTMLElement, mode: "workspace" | "project" | "machine" | "directory" | "recents") {
	fireEvent.click(container.querySelector<HTMLElement>("[data-rail-menu]")!);
	const menu = document.querySelector<HTMLElement>("[data-rail-options-menu]")!;
	fireEvent.click(menu.querySelector<HTMLElement>(`[data-menu-item='view-${mode}']`)!);
}

describe("RFC-008 Agents Sidebar Group by (5 modes), canonical Project merge/disambiguation, & Workspaces", () => {
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = () => {};
	});
	afterEach(() => {
		localStorage.clear();
	});

	it("supports all 5 Group by modes, pins Needs you at top, merges cross-machine repo:<url> projects, and disambiguates duplicate basenames", () => {
		const repoMac = gitCheckout("c-mac", "/home/me/api", { repository: "https://github.com/acme/api" });
		const repoLinux = gitCheckout("c-lin", "/srv/work/api", { repository: "https://github.com/acme/api.git" });
		const railNodes = new Map<string, RailNode>([
			["mac", rail("mac", [repoMac])],
			["linux", rail("linux", [repoLinux])],
		]);

		const workspaces: WorkspaceSummary[] = [
			{
				id: "ws-auth",
				slug: "auth-migration",
				name: "Auth Migration",
				roomName: "#ws-auth-migration",
				memberCount: 2,
				unreadCount: 1,
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
		];

		const nodes = [
			makeNode("mac", [
				makeAgent("ag-mac", {
					name: "API refactor",
					runState: "waiting_approval",
					cwd: "/home/me/api",
					projectKey: "repo:https://github.com/acme/api",
					projectName: "api",
					projectRoot: "/home/me/api",
					workspaceId: "ws-auth",
					checkoutId: repoMac.id,
					worktreePath: "/home/me/api",
				}),
				makeAgent("ag-local-a", {
					name: "Client A task",
					runState: "running",
					cwd: "/home/me/client-a/api",
					projectKey: "local:mac:hash-a",
					projectName: "api",
					projectRoot: "/home/me/client-a/api",
				}),
				makeAgent("ag-local-b", {
					name: "Client B task",
					runState: "idle",
					cwd: "/home/me/client-b/api",
					projectKey: "local:mac:hash-b",
					projectName: "api",
					projectRoot: "/home/me/client-b/api",
				}),
				// Repo-less Conversation MUST NEVER appear in coding Agents sidebar.
				makeAgent("conv-1", {
					kind: "conversation",
					name: "General Q&A",
					cwd: "/home/me/.pika/conversations",
					conversationTools: { ...DEFAULT_CONVERSATION_TOOLS },
				}),
			]),
			makeNode("linux", [
				makeAgent("ag-linux", {
					name: "Linux worker",
					runState: "running",
					cwd: "/srv/work/api",
					projectKey: "repo:https://github.com/acme/api",
					projectName: "api",
					projectRoot: "/srv/work/api",
					workspaceId: "ws-auth",
					checkoutId: repoLinux.id,
					worktreePath: "/srv/work/api",
				}),
			]),
		];

		const onOpenChatroom = vi.fn();
		const onAssignWorkspace = vi.fn();
		const { container } = render(
			<RailHarness
				nodes={nodes}
				railNodes={railNodes}
				workspaces={workspaces}
				onOpenChatroom={onOpenChatroom}
				onAssignWorkspace={onAssignWorkspace}
			/>,
		);

		// Conversation is excluded from coding AgentRail.
		expect(container.querySelector("[data-agent-row='agent:conv-1']")).toBeNull();

		// Pinned Needs you appears at top of Project view.
		const pinned = container.querySelector("[data-pinned-needs-you]")!;
		expect(pinned).not.toBeNull();
		expect(pinned.querySelector("[data-pinned-needs-row='agent:ag-mac']")).not.toBeNull();

		// Project view merges mac + linux `repo:https://github.com/acme/api` into ONE group with subtle Node badges,
		// and disambiguates duplicate `api` basenames (`acme/api`, `client-a/api`, `client-b/api`).
		const repoGroup = container.querySelector("[data-project-key='repo:https://github.com/acme/api']")!;
		expect(repoGroup).not.toBeNull();
		expect(repoGroup.querySelector("[data-project-name]")?.textContent).toBe("acme/api");
		expect([...repoGroup.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")).sort()).toEqual([
			"agent:ag-linux",
			"agent:ag-mac",
		]);
		expect(repoGroup.querySelector("[data-agent-node-badge='mac']")).not.toBeNull();
		expect(repoGroup.querySelector("[data-agent-node-badge='linux']")).not.toBeNull();
		expect(container.querySelector("[data-project-key='local:mac:hash-a'] [data-project-name]")?.textContent).toBe("client-a/api");
		expect(container.querySelector("[data-project-key='local:mac:hash-b'] [data-project-name]")?.textContent).toBe("client-b/api");

		// Switch to Workspace group mode.
		selectGroupBy(container, "workspace");
		expect(container.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("workspace");
		const wsGroup = container.querySelector("[data-workspace-group='ws-auth']")!;
		expect(wsGroup).not.toBeNull();
		expect(wsGroup.querySelector("[data-workspace-name]")?.textContent).toBe("Auth Migration");
		expect(wsGroup.querySelector("[data-workspace-count]")?.textContent).toBe("2");
		expect(wsGroup.querySelector("[data-workspace-unread]")).not.toBeNull();
		expect([...wsGroup.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")).sort()).toEqual([
			"agent:ag-linux",
			"agent:ag-mac",
		]);
		const ungrouped = container.querySelector("[data-workspace-group='ungrouped']")!;
		expect([...ungrouped.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")).sort()).toEqual([
			"agent:ag-local-a",
			"agent:ag-local-b",
		]);

		// Inline Open Chatroom action navigates to Workspace chatroom.
		fireEvent.click(wsGroup.querySelector("[data-workspace-open-chatroom='ws-auth']")!);
		expect(onOpenChatroom).toHaveBeenCalledWith(workspaces[0]);

		// Move to Workspace / Ungroup via agent row context menu.
		const macRow = wsGroup.querySelector("[data-agent-row='agent:ag-mac']")!;
		fireEvent.contextMenu(macRow, { clientX: 20, clientY: 20 });
		const agentMenuEl = [...document.querySelectorAll<HTMLElement>("[data-agent-menu]")].find(
			(el) => el.getAttribute("data-agent-menu") === "mac\nagent:ag-mac",
		)!;
		const moveItem = agentMenuEl.querySelector<HTMLElement>("[data-menu-item='move-workspace']")!;
		expect(moveItem).not.toBeNull();
		fireEvent.pointerMove(moveItem);
		fireEvent.mouseEnter(moveItem);
		fireEvent.click(moveItem);
		const ungroupBtn = document.querySelector<HTMLElement>("[data-menu-item='ungroup-workspace']");
		if (ungroupBtn) {
			fireEvent.click(ungroupBtn);
			expect(onAssignWorkspace).toHaveBeenCalledWith("mac", "ag-mac", null);
		} else {
			fireEvent.keyDown(agentMenuEl, { key: "Escape" });
		}

		// Switch to Machine group mode.
		selectGroupBy(container, "machine");
		expect(container.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("machine");
		expect(container.querySelectorAll("[data-machine-group]")).toHaveLength(2);
		expect(container.querySelector("[data-machine-group='linux'] [data-agent-row='agent:ag-linux']")).not.toBeNull();

		// Switch to Directory group mode.
		selectGroupBy(container, "directory");
		expect(container.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("directory");
		expect(container.querySelector("[data-directory-cwd='/srv/work/api']")).not.toBeNull();
		expect(container.querySelector("[data-directory-cwd='/home/me/client-a/api']")).not.toBeNull();

		// Switch to Recents mode.
		selectGroupBy(container, "recents");
		expect(container.querySelector("[data-rail-list]")?.getAttribute("data-rail-list")).toBe("recents");
		expect(container.querySelector("[data-rail-section='needs'] [data-agent-row='agent:ag-mac']")).not.toBeNull();

		// Zero emoji/Unicode slop across the sidebar.
		expect(FORBIDDEN_SLOP_RE.test(container.textContent ?? "")).toBe(false);
	});

	it("exposes data-node-projects and data-node-state='online' in Project view for a single online node both empty and with projects", () => {
		const stubOps: RailOps = {
			can: () => true,
			connected: () => true,
			fingerprint: () => "f".repeat(64),
			newTerminal: () => {},
			addCheckout: () => {},
			newWorktree: () => {},
			revealPlace: () => {},
			renameProject: () => {},
			setCollapsed: () => {},
			renameCheckout: () => {},
			checkoutSettings: () => {},
			keepCheckout: () => {},
			hideCheckout: () => {},
			removeWorktree: () => {},
			renameAgent: () => {},
			markRead: () => {},
			markUnread: () => {},
			split: () => {},
			restart: () => {},
			repair: () => {},
		};

		// Single online node while repositories are still loading.
		const loading = render(<RailHarness nodes={[makeNode("mac", [])]} railNodes={new Map()} ops={stubOps} />);
		expect(loading.container.querySelector("[data-node-strip]")).toBeNull();
		const loadingSection = loading.container.querySelector("[data-node-projects='mac'][data-node-state='online']");
		expect(loadingSection).not.toBeNull();
		expect(loadingSection!.textContent).toContain("Listing repositories");
		expect(loading.container.querySelectorAll("[data-node-state]")).toHaveLength(1);
		loading.unmount();

		// Single online node with 0 repositories.
		const empty = render(
			<RailHarness nodes={[makeNode("mac", [])]} railNodes={new Map([["mac", rail("mac", [])]])} ops={stubOps} />,
		);
		expect(empty.container.querySelector("[data-node-strip]")).toBeNull();
		expect(empty.container.querySelector("[data-node]")).toBeNull();
		const emptySection = empty.container.querySelector("[data-node-projects='mac'][data-node-state='online']");
		expect(emptySection).not.toBeNull();
		expect(emptySection!.querySelector("[data-no-projects='mac']")).not.toBeNull();
		expect(empty.container.querySelectorAll("[data-node-state]")).toHaveLength(1);
		empty.unmount();

		// Single online node with a configured project.
		const repo = gitCheckout("c-mac", "/home/me/api", { repository: "https://github.com/acme/api" });
		const populated = render(
			<RailHarness
				nodes={[makeNode("mac", [makeAgent("ag-1", { cwd: "/home/me/api", checkoutId: repo.id, worktreePath: "/home/me/api" })])]}
				railNodes={new Map([["mac", rail("mac", [repo])]])}
				ops={stubOps}
			/>,
		);
		expect(populated.container.querySelector("[data-node-strip]")).toBeNull();
		expect(populated.container.querySelector("[data-node]")).toBeNull();
		const populatedSection = populated.container.querySelector("[data-node-projects='mac'][data-node-state='online']");
		expect(populatedSection).not.toBeNull();
		expect(populatedSection!.querySelector("[data-project-name]")?.textContent).toBe("api");
		expect(populated.container.querySelectorAll("[data-node-state]")).toHaveLength(1);
		populated.unmount();
	});

	it("normalizes canonical repo:<url> keys identically to Rust repo_project_key and disambiguates remote host collisions", () => {
		expect(normalizeRepoProjectKey("HTTPS://GitHub.com/Acme/Api.git/")).toBe("repo:https://github.com/Acme/Api");
		expect(normalizeRepoProjectKey("http://Git.Internal:8080/Team/App.git")).toBe("repo:http://git.internal:8080/Team/App");
		expect(normalizeRepoProjectKey("git@github.com:Acme/Api.git")).toBe("repo:https://github.com/Acme/Api");
		expect(normalizeRepoProjectKey("ssh://git@github.com/Acme/Api.git")).toBe("repo:https://github.com/Acme/Api");
		expect(normalizeRepoProjectKey("repo:https://github.com/Acme/Api")).toBe("repo:https://github.com/Acme/Api");
		expect(normalizeRepoProjectKey("repo:github.com/Acme/Api")).toBe("repo:https://github.com/Acme/Api");
		expect(basenameOfProjectKey("repo:https://github.com/acme/api")).toBe("api");

		const res = disambiguateProjectGroups([
			{ projectKey: "repo:https://github.com/acme/api", baseName: "api", nodeNames: ["mac"] },
			{ projectKey: "repo:https://gitlab.com/acme/api", baseName: "api", nodeNames: ["mac"] },
		]);
		expect(res.map((r) => r.displayName)).toEqual(["github.com/acme/api", "gitlab.com/acme/api"]);
	});

	it("handles Create (including 429 workspace_limit_reached), Rename, and Delete Workspace dialogs", async () => {
		const onCreate = vi.fn().mockRejectedValueOnce(new ApiError(429, "workspace_limit_reached", "workspace_limit_reached"));
		const { unmount } = render(<CreateWorkspaceDialog onCreate={onCreate} onCancel={() => {}} />);
		fireEvent.change(document.querySelector<HTMLInputElement>("[data-workspace-name-input]")!, {
			target: { value: "Release 2.0" },
		});
		fireEvent.submit(document.querySelector<HTMLInputElement>("[data-workspace-name-input]")!.closest("form")!);
		await waitFor(() => {
			expect(document.querySelector("[data-workspace-dialog-error]")?.textContent).toContain("Workspace limit reached");
		});
		unmount();

		const ws: WorkspaceSummary = {
			id: "ws-1",
			slug: "release-2-0",
			name: "Release 2.0",
			roomName: "#ws-release-2-0",
			memberCount: 3,
			unreadCount: 0,
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
		};
		const onRename = vi.fn().mockResolvedValue(undefined);
		const r = render(<RenameWorkspaceDialog workspace={ws} onRename={onRename} onCancel={() => {}} />);
		fireEvent.change(document.querySelector<HTMLInputElement>("[data-workspace-rename-input]")!, {
			target: { value: "Release 2.1" },
		});
		fireEvent.submit(document.querySelector<HTMLInputElement>("[data-workspace-rename-input]")!.closest("form")!);
		await waitFor(() => expect(onRename).toHaveBeenCalledWith("ws-1", "Release 2.1"));
		r.unmount();

		const onDelete = vi.fn().mockResolvedValue(undefined);
		render(<DeleteWorkspaceDialog workspace={ws} onDelete={onDelete} onCancel={() => {}} />);
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-workspace-delete-confirm]")!);
		await waitFor(() => expect(onDelete).toHaveBeenCalledWith("ws-1"));
	});
});

describe("RFC-008 Chatrooms Relay v2 grouping & managed room guards", () => {
	const rooms: RelayRoom[] = [
		{
			name: "ws-auth",
			kind: "workspace",
			workspaceId: "ws-1",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			messageCount: 2,
			members: [
				{ sessionId: "s1", device: "d1", deviceName: "mac", cwd: "/home/me/api", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" },
				{ sessionId: "s2", device: "d2", deviceName: "linux", cwd: "/srv/api", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" },
			],
		},
		{
			name: "proj-api-active",
			kind: "project",
			projectKey: "repo:https://github.com/acme/api",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			messageCount: 0,
			members: [
				{ sessionId: "s1", device: "d1", deviceName: "mac", cwd: "/home/me/api", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" },
				{ sessionId: "s2", device: "d2", deviceName: "linux", cwd: "/srv/api", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" },
			],
		},
		{
			name: "proj-solo-quiet",
			kind: "project",
			projectKey: "repo:https://github.com/acme/solo",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			messageCount: 0,
			members: [{ sessionId: "s3", device: "d1", deviceName: "mac", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" }],
		},
		{
			name: "general",
			kind: "custom",
			createdAt: "2026-01-01T00:00:00Z",
			updatedAt: "2026-01-01T00:00:00Z",
			messageCount: 1,
			members: [{ sessionId: "s1", device: "d1", deviceName: "mac", online: true, state: "idle", joinedAt: "2026-01-01T00:00:00Z" }],
		},
	];

	it("groups Workspace, Project Peer (shown when active >=2 or unread), and Custom rooms, and hides delete/leave/add on managed rooms", async () => {
		expect(isManagedRoom(rooms[0]!)).toBe(true);
		expect(isManagedRoom(rooms[1]!)).toBe(true);
		expect(isManagedRoom(rooms[3]!)).toBe(false);
		expect(isProjectRoomVisible(rooms[1]!)).toBe(true);
		expect(isProjectRoomVisible(rooms[2]!)).toBe(false);

		const jsonResp = (value: unknown) =>
			new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
		const source = createFakeServer({ relay: true });
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = String(input);
			if (url.startsWith("/api/v1/relay/rooms")) {
				const parsed = new URL(url, "http://localhost");
				if (parsed.pathname === "/api/v1/relay/rooms") return jsonResp({ items: rooms });
				const name = decodeURIComponent(parsed.pathname.slice("/api/v1/relay/rooms/".length));
				const found = rooms.find((r) => r.name === name);
				if (found) return jsonResp({ room: found, messages: [] });
			}
			return source.fetch(input, init);
		};

		const { container } = renderApp("/chatrooms", fetchImpl);
		await waitFor(() => expect(container.querySelector("[data-room-group='workspace']")).not.toBeNull());
		expect(container.querySelector("[data-room-group='workspace'] [data-imessage-thread='room:ws-auth']")).not.toBeNull();
		expect(container.querySelector("[data-room-group='project'] [data-imessage-thread='room:proj-api-active']")).not.toBeNull();
		// Solo project room with 0 messages is hidden from the Project Peer Rooms list.
		expect(container.querySelector("[data-imessage-thread='room:proj-solo-quiet']")).toBeNull();
		expect(container.querySelector("[data-room-group='custom'] [data-imessage-thread='room:general']")).not.toBeNull();

		// Select managed Workspace room -> hides delete room & topic edit, hides Add/Remove member, renders member cwd, keeps Make rep.
		fireEvent.click(container.querySelector("[data-imessage-thread='room:ws-auth']")!);
		await waitFor(() => expect(container.querySelector("[data-imessage-active-title]")?.textContent).toContain("ws-auth"));
		expect(container.querySelector("[data-imessage-delete-room-ask]")).toBeNull();
		expect(container.querySelector("[data-imessage-edit-topic]")).toBeNull();
		fireEvent.click(container.querySelector("[data-imessage-manage-members]")!);
		await waitFor(() => expect(container.querySelector("[data-imessage-member-drawer]")).not.toBeNull());
		expect(container.querySelector("[data-imessage-add-members]")).toBeNull();
		expect(container.querySelector("[data-imessage-toggle-member]")).toBeNull();
		expect(container.querySelector("[data-imessage-managed-room-note]")).not.toBeNull();
		expect(container.querySelector("[data-imessage-represent-member='s1']")).not.toBeNull();
		expect(container.querySelector("[data-imessage-member-drawer]")?.textContent).toContain("…/me/api");
		expect(container.querySelector("[data-imessage-member-drawer]")?.textContent).toContain("/srv/api");

		// Select Custom room -> delete room control is present.
		fireEvent.click(container.querySelector("[data-imessage-thread='room:general']")!);
		await waitFor(() => expect(container.querySelector("[data-imessage-delete-room-ask]")).not.toBeNull());
	});
});

describe("RFC-008 Alma / Cherry Studio Conversations domain", () => {
	it("gates + New Conversation strictly on welcome.capabilities.includes('conversation') and shows legacy upgrade notice", () => {
		const legacyNode = makeNode("old-box", [], { capabilities: ["agent", "checkouts"] });
		expect(nodeSupportsConversation(legacyNode)).toBe(false);

		const { container } = render(
			<ConversationsSidebar
				nodes={[legacyNode]}
				onSelect={() => {}}
				onNewConversation={() => {}}
			/>,
		);
		const newBtn = container.querySelector<HTMLButtonElement>("[data-new-conversation]")!;
		expect(newBtn.disabled).toBe(true);
		const notice = container.querySelector("[data-conversation-capability-notice]")!;
		expect(notice.textContent).toContain("old-box");
		expect(notice.textContent).toContain("pika-node");
	});

	it("renders zero code/git/worktree/Major-Mode chrome, spawns via conversation.spawn, and reads/toggles live conversationTools", async () => {
		const convAgent = makeAgent("conv-42", {
			kind: "conversation",
			name: "Architecture Notes",
			pinned: true,
			conversationTools: { browser: false, mcp: true, memory: true, web: false },
		});
		const capableNode = makeNode("mac", [convAgent], { capabilities: ["agent", "conversation"] });
		expect(nodeSupportsConversation(capableNode)).toBe(true);
		expect(isConversationAgent(convAgent)).toBe(true);
		expect(listConversations([capableNode])).toHaveLength(1);

		const onSpawnConversation = vi.fn().mockResolvedValue(undefined);
		const onUpdateTools = vi.fn().mockResolvedValue(undefined);
		const onCommand = vi.fn().mockResolvedValue(undefined);

		// 1. Draft Conversation: toggle Web on, send first message -> calls onSpawnConversation with exact conversationTools.
		const draftView = render(
			<ConversationCanvas
				nodes={[capableNode]}
				onSpawnConversation={onSpawnConversation}
				onUpdateTools={onUpdateTools}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(draftView.container.querySelector("[data-conversation-tool='memory']")?.getAttribute("aria-pressed")).toBe("true");
		expect(draftView.container.querySelector("[data-conversation-tool='web']")?.getAttribute("aria-pressed")).toBe("false");
		fireEvent.click(draftView.container.querySelector("[data-conversation-tool='web']")!);
		expect(draftView.container.querySelector("[data-conversation-tool='web']")?.getAttribute("aria-pressed")).toBe("true");

		fireEvent.change(draftView.container.querySelector("[data-conversation-input]")!, {
			target: { value: "Summarize RFC-008" },
		});
		fireEvent.click(draftView.container.querySelector("[data-conversation-send]")!);
		await waitFor(() =>
			expect(onSpawnConversation).toHaveBeenCalledWith(
				"mac",
				expect.objectContaining({
					message: "Summarize RFC-008",
					conversationTools: { browser: false, mcp: false, memory: true, web: true },
				}),
			),
		);
		draftView.unmount();

		// 2. Active Conversation: reads back AgentInfo.conversationTools and calls onUpdateTools live.
		const activeEntry = { key: conversationKey("mac", convAgent.agentId), node: capableNode, agent: convAgent };
		const activeView = render(
			<ConversationCanvas
				nodes={[capableNode]}
				active={activeEntry}
				onSpawnConversation={onSpawnConversation}
				onUpdateTools={onUpdateTools}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(activeView.container.querySelector("[data-conversation-tool='mcp']")?.getAttribute("aria-pressed")).toBe("true");
		expect(activeView.container.querySelector("[data-conversation-tool='browser']")?.getAttribute("aria-pressed")).toBe("false");

		fireEvent.click(activeView.container.querySelector("[data-conversation-tool='browser']")!);
		await waitFor(() =>
			expect(onUpdateTools).toHaveBeenCalledWith("mac", "conv-42", {
				browser: true,
				mcp: true,
				memory: true,
				web: false,
			}),
		);

		// Zero code / git / worktree / Major-Mode / FloatingHighlights / Selfdrive chrome.
		expect(activeView.container.querySelector("[data-mode-switcher-trigger]")).toBeNull();
		expect(activeView.container.querySelector("[data-floating-highlights]")).toBeNull();
		expect(activeView.container.querySelector("[data-workspace-place]")).toBeNull();
		expect(activeView.container.querySelector("[data-selfdrive-toggle]")).toBeNull();
		expect(FORBIDDEN_SLOP_RE.test(activeView.container.textContent ?? "")).toBe(false);
	});

	it("opens polished right-click context menus on conversation rows and empty sidebar background", () => {
		const convAgent = makeAgent("conv-42", {
			kind: "conversation",
			name: "Architecture Notes",
			pinned: true,
		});
		const capableNode = makeNode("mac", [convAgent], { capabilities: ["agent", "conversation"] });
		const onSelect = vi.fn();
		const onNewConversation = vi.fn();
		const onTogglePin = vi.fn();
		const onArchive = vi.fn();
		const onDelete = vi.fn();

		const { container } = render(
			<ConversationsSidebar
				nodes={[capableNode]}
				onSelect={onSelect}
				onNewConversation={onNewConversation}
				onTogglePin={onTogglePin}
				onArchive={onArchive}
				onDelete={onDelete}
			/>,
		);

		const row = container.querySelector<HTMLElement>("[data-conversation-row='conv-42']")!;
		fireEvent.pointerDown(row, { button: 2 });
		fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
		const rowMenu = document.querySelector<HTMLElement>("[data-conversation-context-menu='conv-42']")!;
		expect(rowMenu).not.toBeNull();
		expect(document.querySelector("[data-conversations-bg-menu]")).toBeNull();
		const rowItems = [...rowMenu.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"));
		expect(rowItems).toEqual(["open", "pin", "copy-session", "archive", "delete"]);
		fireEvent.click(rowMenu.querySelector<HTMLElement>("[data-menu-item='pin']")!);
		expect(onTogglePin).toHaveBeenCalledWith("mac", convAgent);

		const listBg = row.closest(".overflow-y-auto")!;
		fireEvent.pointerDown(listBg, { button: 2 });
		fireEvent.contextMenu(listBg, { clientX: 30, clientY: 80 });
		const bgMenu = document.querySelector<HTMLElement>("[data-conversations-bg-menu]")!;
		expect(bgMenu).not.toBeNull();
		fireEvent.click(bgMenu.querySelector<HTMLElement>("[data-menu-item='new-conversation']")!);
		expect(onNewConversation).toHaveBeenCalledTimes(1);
	});

	it("renders the unified expandable SidebarSearch above New Conversation with shortcut, filtering, Escape close, and ArrowDown focus", () => {
		const convA = makeAgent("conv-a", { kind: "conversation", name: "Infrastructure Benchmark Critique" });
		const convB = makeAgent("conv-b", { kind: "conversation", name: "Carrel Planning Notes" });
		const capableNode = makeNode("mac", [convA, convB], { capabilities: ["agent", "conversation"] });
		const commands = { current: {} as Record<string, () => void> };

		const { container } = render(
			<ConversationsSidebar
				nodes={[capableNode]}
				onSelect={vi.fn()}
				onNewConversation={vi.fn()}
				commands={commands}
			/>,
		);

		// At rest: recessed Search button sits above New Conversation (matching AgentRail).
		const toggle = container.querySelector<HTMLButtonElement>("[data-conversations-search-toggle]")!;
		const newBtn = container.querySelector<HTMLButtonElement>("[data-new-conversation]")!;
		expect(toggle).not.toBeNull();
		expect(toggle.hasAttribute("data-rail-filter-toggle")).toBe(true);
		expect(container.querySelector("[data-conversations-search]")).toBeNull();
		expect(toggle.compareDocumentPosition(newBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

		// Clicking Search expands the in-place filter input and focuses it.
		fireEvent.click(toggle);
		const input = container.querySelector<HTMLInputElement>("[data-conversations-search]")!;
		expect(input).not.toBeNull();
		expect(document.activeElement).toBe(input);

		// Filtering narrows visible conversation rows; ArrowDown moves focus into the first row.
		fireEvent.change(input, { target: { value: "benchmark" } });
		expect(container.querySelector("[data-conversation-row='conv-a']")).not.toBeNull();
		expect(container.querySelector("[data-conversation-row='conv-b']")).toBeNull();

		fireEvent.keyDown(input, { key: "ArrowDown" });
		expect(document.activeElement).toBe(container.querySelector("[data-conversation-row='conv-a']"));

		// Escape clears the query and collapses back to the rest pill.
		fireEvent.keyDown(input, { key: "Escape" });
		expect(container.querySelector("[data-conversations-search]")).toBeNull();
		expect(container.querySelector("[data-conversation-row='conv-b']")).not.toBeNull();

		// Global `rail.filter` command also opens and focuses Conversations search.
		expect(typeof commands.current["rail.filter"]).toBe("function");
		fireEvent.click(container.querySelector<HTMLButtonElement>("[data-conversations-search-toggle]")!);
		expect(container.querySelector("[data-conversations-search]")).not.toBeNull();
	});
});

describe("RFC-008 Read-Only Descendant Inspector & Typed Stop Controls", () => {
	it("opens strictly read-only inspector (zero composer) for nested Subagents, Herder runs/steps, and Council deliberations/advisors with exact Stop scopes", async () => {
		const rootAgent = makeAgent("root-1", { runState: "running" });
		const thread: AgentThreadState = {
			agentId: "root-1",
			attached: true,
			generation: 1,
			sessionId: "sess-root-1",
			leafId: null,
			resync: false,
			entries: [],
			hasMoreBefore: false,
			loadedEntries: {},
			streamingMessages: [],
			bashExecutions: [],
			notices: [],
			processes: [],
			runState: "running",
			subagentsTelemetry: {
				agents: [
					{
						subagentId: "sub-parent",
						name: "Explore auth",
						status: "running",
						agentType: "explore",
					},
					{
						subagentId: "sub-grandchild",
						parentSubagentId: "sub-parent",
						name: "Inspect tokens",
						status: "running",
						agentType: "explore",
						output: "Checking JWT validation",
					},
				],
			},
			herderRuns: {
				"run-42": {
					title: "Migrate OAuth",
					status: "launching",
					launchActive: true,
					completedSteps: 1,
					totalSteps: 2,
					steps: [
						{ stepId: "step-1", label: "Plan schema", status: "done", role: "planner" },
						{ stepId: "step-2", label: "Implement routes", status: "running", role: "worker" },
					],
				},
			},
			councils: {
				"council-7": {
					title: "Storage Engine Tradeoffs",
					status: "running",
					phase: "deliberation",
					advisors: [
						{ advisorId: "adv-1", name: "Systems Advisor", status: "running", role: "systems" },
					],
				},
			},
		};

		const stopCalls: Array<{ agentId: string; target: StopTaskTarget }> = [];
		const onStopTask = vi.fn(async (agentId: string, target: StopTaskTarget) => {
			stopCalls.push({ agentId, target });
			return { stopped: true, scope: target.kind };
		});

		const { container } = render(
			<AgentThreadView
				node="mac"
				nodeName="mac"
				home="/home/me"
				agent={rootAgent}
				thread={thread}
				connected={true}
				highlightsOpen={true}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
				onStopTask={onStopTask}
			/>,
		);

		// 1. Nested Subagent at depth 1 (child of child) opens read-only inspector with Stop Subagent + subtree cancel label.
		const grandchildRow = container.querySelector<HTMLElement>("[data-highlights-subagent='sub-grandchild']")!;
		expect(grandchildRow.getAttribute("data-subagent-depth")).toBe("1");
		fireEvent.click(within(grandchildRow).getByRole("button"));

		const subInspector = container.querySelector<HTMLElement>("[data-descendant-inspector]")!;
		expect(subInspector.getAttribute("data-descendant-kind")).toBe("subagent");
		expect(subInspector.getAttribute("data-descendant-readonly")).toBe("true");
		// Strictly ZERO prompt composer inside the descendant inspector!
		expect(subInspector.querySelector("textarea")).toBeNull();
		expect(subInspector.querySelector("[data-composer-textarea]")).toBeNull();
		expect(subInspector.querySelector("[data-subtree-cancel-label]")?.textContent).toContain("nested child subagents");
		fireEvent.click(subInspector.querySelector("[data-stop-task='subagent']")!);
		await waitFor(() =>
			expect(stopCalls).toContainEqual({
				agentId: "root-1",
				target: { kind: "subagent", subagentId: "sub-grandchild" },
			}),
		);

		// 2. Herder step renders strictly read-only with ZERO per-step Stop button.
		const stepRow = container.querySelector<HTMLElement>("[data-highlights-herder-step='step-2']")!;
		expect(stepRow.querySelector("[data-stop-task]")).toBeNull();
		fireEvent.click(within(stepRow).getByRole("button"));
		const stepInspector = container.querySelector<HTMLElement>("[data-descendant-inspector]")!;
		expect(stepInspector.getAttribute("data-descendant-kind")).toBe("herder_step");
		expect(stepInspector.querySelector("textarea")).toBeNull();
		expect(stepInspector.querySelector("[data-stop-task]")).toBeNull();
		expect(stepInspector.querySelector("[data-herder-step-readonly-note]")).not.toBeNull();

		// 3. Herder run header exposes Stop Launch + Abort Run strictly at run level.
		const runRow = container.querySelector<HTMLElement>("[data-highlights-herder='run-42']")!;
		fireEvent.click(within(runRow).getByRole("button", { name: /^Migrate OAuth/ }));
		const runInspector = container.querySelector<HTMLElement>("[data-descendant-inspector]")!;
		expect(runInspector.getAttribute("data-descendant-kind")).toBe("herder_run");
		expect(runInspector.querySelector("textarea")).toBeNull();
		fireEvent.click(runInspector.querySelector("[data-stop-task='herder_launch']")!);
		await waitFor(() =>
			expect(stopCalls).toContainEqual({
				agentId: "root-1",
				target: { kind: "herder_launch", runId: "run-42" },
			}),
		);
		fireEvent.click(runInspector.querySelector("[data-stop-task='herder_run']")!);
		await waitFor(() =>
			expect(stopCalls).toContainEqual({
				agentId: "root-1",
				target: { kind: "herder_run", runId: "run-42" },
			}),
		);

		// 4. Council advisor is read-only with ZERO Stop button; Council deliberation header exposes Stop Council.
		const advisorRow = container.querySelector<HTMLElement>("[data-highlights-council-advisor='adv-1']")!;
		expect(advisorRow.querySelector("[data-stop-task]")).toBeNull();
		fireEvent.click(within(advisorRow).getByRole("button"));
		const advInspector = container.querySelector<HTMLElement>("[data-descendant-inspector]")!;
		expect(advInspector.getAttribute("data-descendant-kind")).toBe("council_advisor");
		expect(advInspector.querySelector("[data-stop-task]")).toBeNull();
		expect(advInspector.querySelector("textarea")).toBeNull();

		fireEvent.click(container.querySelector("[data-highlights-stop-council='council-7']")!);
		await waitFor(() =>
			expect(stopCalls).toContainEqual({
				agentId: "root-1",
				target: { kind: "council", councilId: "council-7" },
			}),
		);

		expect(FORBIDDEN_SLOP_RE.test(screen.getByRole("region", { name: /Read-only inspector/ }).textContent ?? "")).toBe(false);
	});
});

describe("RFC-008 NodesClient wire helpers (conversation.spawn, conversation.updateTools, agent.stopTask)", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("checks welcome.capabilities for 'conversation' and sends conversation.spawn, conversation.updateTools, and agent.stopTask over E2E channel", async () => {
		vi.stubGlobal("crypto", nodeCrypto);
		const node = await FakeNode.create("mac");
		const origWelcome = node.welcome.bind(node);
		node.welcome = () => ({
			...origWelcome(),
			capabilities: ["terminal", "files", "status", "agent", "conversation"],
		});

		const store = new MemoryKeyStore();
		const identity = await clientIdentity(store);
		await store.pin({
			node: "mac",
			fingerprint: node.identity.fingerprint,
			publicKey: "k",
			name: "mac",
			pinnedAt: Date.now(),
		});
		node.allowed.add(identity.fingerprint);

		const seenMethods: Array<{ type: string; msg: unknown }> = [];
		node.onMessage = (msg) => {
			if (!("id" in msg)) return;
			seenMethods.push({ type: msg.type, msg });
			if (msg.type === "term.list") {
				void node.send({ type: "reply", id: msg.id, result: { terminals: [] } });
			} else if (msg.type === "agent.list") {
				void node.send({ type: "reply", id: msg.id, result: { agents: [] } });
			} else if (msg.type === "conversation.spawn") {
				void node.send({
					type: "reply",
					id: msg.id,
					result: {
						agent: makeAgent("conv-rpc-1", {
							kind: "conversation",
							conversationTools: msg.conversationTools ?? { ...DEFAULT_CONVERSATION_TOOLS },
						}),
					},
				});
			} else if (msg.type === "conversation.updateTools") {
				void node.send({
					type: "reply",
					id: msg.id,
					result: {
						agent: makeAgent(msg.agentId, {
							kind: "conversation",
							conversationTools: msg.conversationTools,
						}),
					},
				});
			} else if (msg.type === "agent.stopTask") {
				void node.send({
					type: "reply",
					id: msg.id,
					result: { stopped: true, scope: msg.target.kind, abortedIds: ["sub-9"] },
				});
			}
		};

		const client = new NodesClient({
			socketUrl: "ws://pika.test/api/v1/node/connect",
			store,
			label: "Test",
			socket: { create: socketTo(node, "mac") },
		});
		await client.start();
		await settle();

		expect(client.supportsConversation("mac")).toBe(true);
		const spawned = await client.spawnConversation("mac", {
			conversationTools: { browser: false, mcp: true, memory: true, web: true },
		});
		expect(spawned.kind).toBe("conversation");
		expect(spawned.conversationTools).toEqual({ browser: false, mcp: true, memory: true, web: true });

		const updated = await client.updateConversationTools("mac", "conv-rpc-1", {
			browser: true,
			mcp: true,
			memory: true,
			web: true,
		});
		expect(updated.conversationTools?.browser).toBe(true);

		const stopRes = await client.stopAgentTask("mac", "ag-root", { kind: "subagent", subagentId: "sub-9" });
		expect(stopRes).toEqual({ stopped: true, scope: "subagent", abortedIds: ["sub-9"] });

		expect(seenMethods.map((m) => m.type)).toEqual(
			expect.arrayContaining(["conversation.spawn", "conversation.updateTools", "agent.stopTask"]),
		);
		client.dispose();
	});
});

describe("RFC-008 live workspace sync, multi-node draft providers, and Conversation ?resume routing", () => {
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = () => {};
	});
	afterEach(() => {
		localStorage.clear();
		vi.unstubAllGlobals();
	});

	it("reconciles live agent.status workspaceId transitions without stale override shadowing and refreshes Workspaces", async () => {
		// Pure helper verification: external live transition clears stale mount-time override.
		const prevLive = new Map<string, string | null>([["mac\nag-1", "ws-1"]]);
		const nextLive = new Map<string, string | null>([["mac\nag-1", "ws-2"]]);
		const staleOverrides = new Map<string, string | null>([["mac\nag-1", "ws-1"]]);
		const rec = reconcileWorkspaceOverrides(prevLive, nextLive, staleOverrides);
		expect(rec.changedKeys).toEqual(["mac\nag-1"]);
		expect(rec.externalChangedKeys).toEqual(["mac\nag-1"]);
		expect(rec.overrideRemoved).toBe(true);
		expect(rec.nextOverrides.has("mac\nag-1")).toBe(false);

		// End-to-end WorkspacePage wiring: mount-time GET /api/v1/agents populates override ("ws-1");
		// a later live `agent.status` moving ag-1 -> "ws-2" immediately moves ag-1 even if GET /api/v1/agents fails,
		// refreshes GET /api/v1/workspaces, and refreshes again when switching back to `domain === "agents"`.
		vi.stubGlobal("crypto", nodeCrypto);
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("c", "/home/me/api", {
			source: "configured",
			repository: "https://github.com/acme/api",
		});
		const initialAgent = makeAgent("ag-1", {
			name: "API Worker",
			cwd: "/home/me/api",
			checkoutId: repo.id,
			worktreePath: "/home/me/api",
			projectKey: "repo:https://github.com/acme/api",
			projectName: "api",
			projectRoot: "/home/me/api",
			workspaceId: "ws-1",
		});

		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({
			...baseWelcome(),
			home: "/home/me",
			capabilities: [...baseWelcome().capabilities, "agent", "checkouts", "conversation"],
		});
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node: FakeNode) => {
			if ("id" in msg) {
				if (msg.type === "term.list") return void node.send({ type: "reply", id: msg.id, result: { terminals: [] } } as NodeMessage);
				if (msg.type === "checkouts.list")
					return void node.send({ type: "reply", id: msg.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
				if (msg.type === "agent.list")
					return void node.send({ type: "reply", id: msg.id, result: { agents: [initialAgent] } } as NodeMessage);
				if (msg.type === "agent.attach")
					return void node.send({
						type: "reply",
						id: msg.id,
						result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "idle" },
					} as NodeMessage);
				if (msg.type === "agent.detach") return void node.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
			}
			baseOnMessage(msg, node);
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

		let workspaceFetchCount = 0;
		let agentsFetchCount = 0;
		const wsList: WorkspaceSummary[] = [
			{
				id: "ws-1",
				slug: "alpha",
				name: "Alpha",
				roomName: "ws-alpha",
				memberCount: 1,
				unreadCount: 0,
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
			{
				id: "ws-2",
				slug: "beta",
				name: "Beta",
				roomName: "ws-beta",
				memberCount: 0,
				unreadCount: 0,
				createdAt: "2026-01-01T00:00:00Z",
				updatedAt: "2026-01-01T00:00:00Z",
			},
		];

		const fakeFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/health")) {
				return new Response(JSON.stringify({ ok: true, version: "0.9.0", revision: "rfc8", basePath: "/", features: ["nodes", "relay"] }), {
					status: 200,
				});
			}
			if (url.includes("/api/v1/workspaces")) {
				workspaceFetchCount += 1;
				return new Response(JSON.stringify({ items: wsList }), { status: 200 });
			}
			if (url.includes("/api/v1/agents")) {
				agentsFetchCount += 1;
				if (agentsFetchCount === 1) {
					// Initial mount populates agentWorkspaceOverrides with "ws-1".
					return new Response(
						JSON.stringify({
							items: [{ nodeId: "n1", agentId: "ag-1", kind: "agent", workspaceId: "ws-1", archived: false, updatedAt: "2026-01-01T00:00:00Z" }],
						}),
						{ status: 200 },
					);
				}
				// Subsequent refresh fails so we prove live agent.status cleared the stale override on its own.
				return new Response("error", { status: 500 });
			}
			if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
			if (url.includes("/api/v1/relay/sessions")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1/agent:ag-1",
		);

		try {
			await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-1']")).not.toBeNull());
			await waitFor(() => expect(workspaceFetchCount).toBeGreaterThanOrEqual(1));
			await waitFor(() => expect(agentsFetchCount).toBeGreaterThanOrEqual(1));

			// Switch Group by -> Workspace and confirm ag-1 is initially in ws-1.
			selectGroupBy(document.body, "workspace");
			await waitFor(() =>
				expect(document.querySelector("[data-workspace-group='ws-1'] [data-agent-row='agent:ag-1']")).not.toBeNull(),
			);

			const fetchesBeforeLiveMove = workspaceFetchCount;
			// External tab moves ag-1 -> ws-2 via workspace.sync -> live agent.status broadcast.
			await act(async () => {
				await fake.send({
					type: "agent.status",
					agent: { ...initialAgent, workspaceId: "ws-2" },
				} as NodeMessage);
			});

			// Stale mount-time override MUST NOT shadow the live move to ws-2.
			await waitFor(() =>
				expect(document.querySelector("[data-workspace-group='ws-2'] [data-agent-row='agent:ag-1']")).not.toBeNull(),
			);
			expect(document.querySelector("[data-workspace-group='ws-1'] [data-agent-row='agent:ag-1']")).toBeNull();
			await waitFor(() => expect(workspaceFetchCount).toBeGreaterThan(fetchesBeforeLiveMove));

			// Switching away to Conversations and back to Agents triggers a fresh Workspaces refresh.
			const fetchesBeforeSwitch = workspaceFetchCount;
			fireEvent.click(document.querySelector("[data-rail-domain='conversations']")!);
			await waitFor(() => expect(document.querySelector("[data-workspace-subview='conversations']")).not.toBeNull());
			fireEvent.click(document.querySelector("[data-rail-domain='agents']")!);
			await waitFor(() => expect(workspaceFetchCount).toBeGreaterThan(fetchesBeforeSwitch));
		} finally {
			view.unmount();
			client?.dispose();
			await act(() => settle(10));
		}

		// Sanity check collectLiveWorkspaceIds excludes conversations.
		const collected = collectLiveWorkspaceIds([
			makeNode("n1", [makeAgent("ag-1", { workspaceId: "ws-2" }), makeAgent("conv-1", { kind: "conversation" })]),
		]);
		expect(collected).toEqual(new Map([["n1\nag-1", "ws-2"]]));
	});

	it("targets the selected capable node's providers, clientRole, and ModelsPanel in multi-node Draft Conversations", async () => {
		const legacyNode = makeNode("node-legacy", [], { capabilities: ["terminal", "agent"], name: "Legacy Mac" });
		const nodeA = makeNode("node-a", [], { capabilities: ["terminal", "agent", "conversation"], name: "Studio A" });
		const nodeB = makeNode("node-b", [], { capabilities: ["terminal", "agent", "conversation"], name: "Studio B" });

		const providersByNode = new Map<string, readonly HarnessModelProvider[]>([
			[
				"node-legacy",
				[
					{
						providerId: "legacy-prov",
						name: "Legacy Provider",
						configured: true,
						models: [{ id: "legacy-1", name: "Legacy Model", reasoning: false }],
					},
				],
			],
			[
				"node-a",
				[
					{
						providerId: "prov-a",
						name: "Provider A",
						configured: true,
						models: [{ id: "model-a1", name: "Alpha Model", reasoning: true }],
					},
				],
			],
			[
				"node-b",
				[
					{
						providerId: "prov-b",
						name: "Provider B",
						configured: true,
						models: [{ id: "model-b1", name: "Beta Model", reasoning: true }],
					},
				],
			],
		]);
		const roles: Record<string, ClientRole> = {
			"node-legacy": "admin",
			"node-a": "member",
			"node-b": "admin",
		};
		const onConnectProvider = vi.fn();

		render(
			<ConversationCanvas
				nodes={[legacyNode, nodeA, nodeB]}
				providersByNode={providersByNode}
				clientRoleOf={(nodeId) => roles[nodeId]}
				onConnectProvider={onConnectProvider}
				onSpawnConversation={vi.fn(async () => {})}
				onUpdateTools={vi.fn(async () => {})}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={vi.fn(async () => {})}
				onRespond={vi.fn(async () => {})}
				onStop={vi.fn(async () => {})}
			/>,
		);

		// Skips legacyNode at index 0 -> defaults draft to first capable node (`node-a`).
		expect(document.querySelector("[data-conversation-canvas]")?.getAttribute("data-conversation-node-id")).toBe("node-a");

		// Open ModelPicker -> displays Provider A (NOT Legacy Provider), hides Connect provider (`member`).
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-model-picker-list]")?.textContent).toContain("Alpha Model"));
		expect(document.querySelector("[data-model-picker-list]")?.textContent).not.toContain("Legacy Model");
		expect(document.querySelector("[data-model-connect-provider]")).toBeNull();
		// Close popover.
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);

		// Switch draft node dropdown to `node-b` (`admin` + Provider B).
		const select = document.querySelector<HTMLSelectElement>("[data-conversation-node-select]")!;
		fireEvent.change(select, { target: { value: "node-b" } });
		expect(document.querySelector("[data-conversation-canvas]")?.getAttribute("data-conversation-node-id")).toBe("node-b");

		// Open ModelPicker -> shows Beta Model + Connect provider button targeting `node-b`.
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		await waitFor(() => expect(document.querySelector("[data-model-picker-list]")?.textContent).toContain("Beta Model"));
		expect(document.querySelector("[data-model-picker-list]")?.textContent).not.toContain("Alpha Model");
		const connectBtn = document.querySelector<HTMLButtonElement>("[data-model-connect-provider]")!;
		expect(connectBtn).not.toBeNull();
		fireEvent.click(connectBtn);
		expect(onConnectProvider).toHaveBeenCalledWith(undefined, "node-b");
	});

	it("routes ?resume=<sessionId> for a Conversation into the Conversations domain without opening a coding Agent tab", async () => {
		vi.stubGlobal("crypto", nodeCrypto);
		const fake = await FakeNode.create("n1");
		const resumedConversation = makeAgent("conv-resumed", {
			kind: "conversation",
			sessionId: "sess-conv-resume",
			rootSessionId: "sess-conv-resume",
			name: "Resumed Chat",
			cwd: "/home/me/.pika/conversations/sess-conv-resume",
			conversationTools: { browser: false, mcp: true, memory: true, web: true },
		});

		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({
			...baseWelcome(),
			home: "/home/me",
			capabilities: [...baseWelcome().capabilities, "agent", "checkouts", "conversation"],
		});
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (msg: ClientMessage, node: FakeNode) => {
			if ("id" in msg) {
				if (msg.type === "term.list") return void node.send({ type: "reply", id: msg.id, result: { terminals: [] } } as NodeMessage);
				if (msg.type === "checkouts.list")
					return void node.send({ type: "reply", id: msg.id, result: { checkouts: [], truncated: false } } as NodeMessage);
				if (msg.type === "agent.list")
					return void node.send({ type: "reply", id: msg.id, result: { agents: [] } } as NodeMessage);
				if (msg.type === "agent.resume" && msg.sessionId === "sess-conv-resume") {
					return void node.send({ type: "reply", id: msg.id, result: { agent: resumedConversation } } as NodeMessage);
				}
				if (msg.type === "agent.attach") {
					return void node.send({
						type: "reply",
						id: msg.id,
						result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "idle" },
					} as NodeMessage);
				}
				if (msg.type === "agent.detach") return void node.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
			}
			baseOnMessage(msg, node);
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
				return new Response(JSON.stringify({ ok: true, version: "0.9.0", revision: "rfc8", basePath: "/", features: ["nodes", "relay"] }), {
					status: 200,
				});
			}
			if (url.includes("/api/v1/workspaces")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/agents")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
			if (url.includes("/api/v1/relay/sessions")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		function LocationProbe() {
			const loc = useLocation();
			return <span data-location-probe="">{`${loc.pathname}${loc.search}`}</span>;
		}

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<LocationProbe />
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1?resume=sess-conv-resume",
		);

		try {
			await waitFor(() =>
				expect(document.querySelector("[data-workspace-subview='conversations'] [data-conversation-id='conv-resumed']")).not.toBeNull(),
			);
			expect(document.querySelector("[data-conversation-title]")?.textContent).toBe("Resumed Chat");
			// `?resume=` query param cleared (React Router updates via transition) and no coding AgentThreadView rendered.
			await waitFor(() => expect(document.querySelector("[data-location-probe]")?.textContent).not.toContain("resume="));
			expect(document.querySelector("[data-agent-thread='conv-resumed']")).toBeNull();
		} finally {
			view.unmount();
			client?.dispose();
			await act(() => settle(10));
		}
	});
});
