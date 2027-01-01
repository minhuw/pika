import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isManagedRoom, isProjectRoomVisible } from "../src/components/messenger/helpers";
import { ApiError } from "../src/lib/api";
import { type CloudConversationSummary, DEFAULT_CLOUD_TOOLS } from "../src/lib/cloud";
import type { RelayRoom } from "../src/lib/types";
import { type AgentInfo, DEFAULT_CONVERSATION_TOOLS, type NodeMessage, type StopTaskTarget } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import {
	basenameOfProjectKey,
	collectLiveWorkspaceIds,
	disambiguateProjectGroups,
	groupAgentsByProject,
	normalizeRepoProjectKey,
	reconcileWorkspaceOverrides,
} from "../src/nodes/workspace/agent-grouping";
import { ConversationsSidebar } from "../src/nodes/workspace/ConversationsView";
import type { RailNode } from "../src/nodes/workspace/places";
import { railNode as buildRailNode } from "../src/nodes/workspace/places";
import { CreateWorkspaceDialog, DeleteWorkspaceDialog, RenameWorkspaceDialog } from "../src/nodes/workspace/WorkspaceDialogs";
import { gitCheckout, rail } from "./support/checkouts";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender, renderApp } from "./support/render";
import { createFakeServer } from "./support/server";
import {
	connectFakeClient,
	DEFAULT_HOME,
	jsonResponse,
	makeAgent,
	makeNodeView,
	makeThread,
	makeWorkspaceSummary,
	reply,
} from "./support/workspace";
import { type MountWorkspacePageOptions, makeRailOps, mountWorkspacePage, RailHarness } from "./support/workspaceMount";

const FORBIDDEN_SLOP_RE = /[\u{1F300}-\u{1FAFF}\u26A1\u26A0\u2295\u229E\u25D4\u2B24\u25CF\u2713]/u;
const noop = () => {};
const asyncNoop = async () => {};
const q = (sel: string, root: ParentNode = document) => root.querySelector<HTMLElement>(sel);
const rowIds = (root: ParentNode) => [...root.querySelectorAll("[data-agent-row]")].map((r) => r.getAttribute("data-agent-row")).sort();
const apiAgent = (id: string, extra?: Partial<AgentInfo>) => makeAgent(id, { cwd: `${DEFAULT_HOME}/api`, ...extra });
const makeCloudConv = (id: string, extra?: Partial<CloudConversationSummary>): CloudConversationSummary => ({
	id,
	lifecycleState: "active",
	dataAccessMode: "unrestricted",
	name: "Untitled",
	nameSource: "owner",
	provider: "magpie",
	model: "claude-sonnet-5-5",
	thinking: "medium",
	serviceTier: "standard",
	language: null,
	tools: { ...DEFAULT_CLOUD_TOOLS },
	sessionId: `sess-${id}`,
	pinned: false,
	archived: false,
	status: "idle",
	lastError: null,
	archiveState: "ok",
	createdAt: 1_798_000_000_000,
	updatedAt: 1_798_000_100_000,
	lastTurnAt: 1_798_000_100_000,
	...extra,
});

function selectGroupBy(container: HTMLElement, mode: "workspace" | "project" | "machine" | "directory" | "recents") {
	fireEvent.click(q("[data-group-by-trigger]", container)!);
	fireEvent.click(q(`[data-group-by-option='${mode}']`, q("[data-group-by-menu]")!)!);
}

async function withRfc8Workspace(
	opts: MountWorkspacePageOptions,
	run: (ctx: Awaited<ReturnType<typeof mountWorkspacePage>>) => Promise<void>,
) {
	vi.stubGlobal("crypto", nodeCrypto);
	const customFetch = opts.fetchOverride;
	const ctx = await mountWorkspacePage({
		...opts,
		fetchOverride: (url, init) => {
			const res = customFetch?.(url, init);
			if (res) return res;
			if (url.includes("/api/health"))
				return jsonResponse({
					ok: true,
					version: "0.9.0",
					revision: "rfc8",
					basePath: "/",
					features: ["nodes", "relay", "cloud_conversations"],
					cloudCapabilities: ["messages", "sse"],
				});
			if (url.includes("/api/v1/cloud/conversations")) return jsonResponse({ items: [], nextCursor: null });
			if (url.includes("/api/v1/cloud/models")) return jsonResponse({ providers: [], models: [] });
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
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = noop;
	});
	afterEach(() => localStorage.clear());

	it("supports all 5 Group by modes, pins Needs you at top, merges cross-machine repo:<url> projects, and disambiguates duplicate basenames", () => {
		const repoMac = gitCheckout("c-mac", "/home/me/api", { repository: "https://github.com/acme/api" });
		const repoLinux = gitCheckout("c-lin", "/srv/work/api", { repository: "https://github.com/acme/api.git" });
		const railNodes = new Map<string, RailNode>([
			["mac", rail("mac", [repoMac])],
			["linux", rail("linux", [repoLinux])],
		]);
		const workspaces = [
			makeWorkspaceSummary("ws-auth", { slug: "auth-migration", name: "Auth Migration", memberCount: 2, unreadCount: 1 }),
		];
		const nodes = [
			makeNodeView("mac", [
				apiAgent("ag-mac", {
					name: "API refactor",
					runState: "waiting_approval",
					projectKey: "repo:https://github.com/acme/api",
					projectName: "api",
					projectRoot: "/home/me/api",
					workspaceId: "ws-auth",
					checkoutId: repoMac.id,
					worktreePath: "/home/me/api",
				}),
				apiAgent("ag-local-a", {
					name: "Client A task",
					runState: "running",
					cwd: "/home/me/client-a/api",
					projectKey: "local:mac:hash-a",
					projectName: "api",
					projectRoot: "/home/me/client-a/api",
				}),
				apiAgent("ag-local-b", {
					name: "Client B task",
					runState: "running",
					cwd: "/home/me/client-b/api",
					projectKey: "local:mac:hash-b",
					projectName: "api",
					projectRoot: "/home/me/client-b/api",
				}),
				apiAgent("conv-1", {
					kind: "conversation",
					name: "General Q&A",
					cwd: "/home/me/.pika/conversations",
					conversationTools: { ...DEFAULT_CONVERSATION_TOOLS },
				}),
			]),
			makeNodeView("linux", [
				apiAgent("ag-linux", {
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
				railNodeOf={(id) => railNodes.get(id)}
				workspaces={workspaces}
				onOpenChatroom={onOpenChatroom}
				onAssignWorkspace={onAssignWorkspace}
			/>,
		);

		expect(q("[data-agent-row='agent:conv-1']", container)).toBeNull();
		const bell = q("[data-rail-needs-filter]", container) as HTMLButtonElement;
		if (bell.getAttribute("aria-pressed") === "false") fireEvent.click(bell);
		const pinned = q("[data-pinned-needs-you]", container)!;
		expect(pinned).not.toBeNull();
		expect(q("[data-pinned-needs-row='agent:ag-mac']", pinned)).not.toBeNull();

		const repoGroup = q("[data-project-key='repo:https://github.com/acme/api']", container)!;
		expect(repoGroup).not.toBeNull();
		expect(q("[data-node-strip]", container)).toBeNull();
		expect(q("[data-project-name]", repoGroup)?.textContent).toBe("acme/api");
		expect(rowIds(repoGroup)).toEqual(["agent:ag-linux", "agent:ag-mac"]);
		expect(q("[data-agent-node-badge]", repoGroup)).toBeNull();
		expect(q("[data-project-faces]", repoGroup)?.querySelectorAll("[data-project-face]").length).toBe(2);
		expect(q("[data-project-key='local:mac:hash-a'] [data-project-name]", container)?.textContent).toBe("client-a/api");
		expect(q("[data-project-key='local:mac:hash-a'] [data-agent-node-badge]", container)).toBeNull();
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
		const agentMenuEl = [...document.querySelectorAll<HTMLElement>("[data-agent-menu]")].find(
			(el) => el.getAttribute("data-agent-menu") === "mac\nagent:ag-mac",
		)!;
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
			{
				agents: [],
				railNode: rail("mac", []),
				check: (c, s) => {
					expect(q("[data-node]", c)).toBeNull();
					expect(q("[data-no-projects='mac']", s)).not.toBeNull();
				},
			},
			{
				agents: [apiAgent("ag-1", { checkoutId: repo.id, worktreePath: "/home/me/api" })],
				railNode: rail("mac", [repo]),
				check: (c, s) => {
					expect(q("[data-node]", c)).toBeNull();
					expect(q("[data-project-name]", s)?.textContent).toBe("api");
				},
			},
		];
		for (const { agents, railNode, check } of cases) {
			const view = render(
				<RailHarness nodes={[makeNodeView("mac", agents)]} railNodeOf={(id) => (id === "mac" ? railNode : undefined)} ops={stubOps} />,
			);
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

	it("keeps a local-only git checkout in one project group when agents carry hashed local:<nodeId>:<sha256> projectKeys", () => {
		const path = "/private/tmp/docs-qa/local/run14/repo";
		const checkout = {
			id: "co-1",
			kind: "git" as const,
			name: "repo",
			project: "repo",
			path,
			source: "configured" as const,
			settings: {},
			worktrees: [{ path, branch: "main", isMain: true, prunable: false, locked: false, detached: false }],
		};
		const nodeView = {
			info: { id: "qa", name: "qa", host: "qa.local", online: true, lastSeenAt: "2026-01-01T00:00:00Z" },
			link: { kind: "ready" as const },
			capabilities: ["agent", "files"],
			checkouts: [checkout],
			agents: [],
			terminals: [],
		} as unknown as Parameters<typeof groupAgentsByProject>[0][number];
		const rail = buildRailNode("qa", [checkout], { rows: new Map(), keyOf: () => undefined });
		const place = rail.projects[0]!.checkouts[0]!.worktrees[0]!.place;
		const chat = {
			key: "qa:ag-1",
			node: nodeView,
			place,
			agent: {
				agentId: "ag-1",
				cwd: path,
				projectKey: "local:qa:8a3f1b2c9d0e4f5a",
				projectName: "repo",
				projectRoot: path,
				status: "idle",
				updatedAt: 10,
			},
		} as unknown as Parameters<typeof groupAgentsByProject>[1][number];
		const draft = {
			key: "qa:draft-1",
			node: nodeView,
			place,
			agent: {
				agentId: "draft-1",
				cwd: path,
				status: "draft",
				updatedAt: 20,
			},
		} as unknown as Parameters<typeof groupAgentsByProject>[1][number];
		const groups = groupAgentsByProject(
			[nodeView],
			[chat, draft],
			() => rail,
			new Map([
				["qa:ag-1", 0],
				["qa:draft-1", 1],
			]),
		);
		expect(groups).toHaveLength(1);
		expect(groups[0]!.singleNodeProject?.project.id).toBe(rail.projects[0]!.id);
		expect(groups[0]!.agents.map((a) => a.agent.agentId)).toEqual(["ag-1", "draft-1"]);
	});

	it("merges a remote-less checkout whose serverKey is local:<name>@node:<nodeId> with its hashed agent bucket without merging unrelated same-name folders", () => {
		const nodeId = "474b4076-c3c9-484d-9eb7-fdd94bac409b";
		const repoPath = "/private/tmp/pika-docs-shell/design4/rev16/repo";
		const unrelatedPath = "/private/tmp/other/repo";
		const serverKey = `local:repo@node:${nodeId}`;
		const checkout = {
			id: "634aaa78c32edb4a211ad03b9bdb313c",
			kind: "git" as const,
			name: "repo",
			project: "repo",
			path: repoPath,
			source: "configured" as const,
			settings: {},
			worktrees: [{ path: repoPath, branch: "main", head: "3ec6581f", isMain: true, prunable: false, locked: false, detached: false }],
		};
		const nodeView = {
			info: { id: nodeId, name: "qa", host: "qa.local", online: true, lastSeenAt: "2026-01-01T00:00:00Z" },
			link: { kind: "ready" as const },
			capabilities: ["agent", "files"],
			checkouts: [checkout],
			agents: [],
			terminals: [],
		} as unknown as Parameters<typeof groupAgentsByProject>[0][number];
		const rows = new Map([[serverKey, { key: serverKey, name: "My Repo", collapsed: true, updatedAt: "2026-01-01T00:00:00Z" }]]);
		const rail = buildRailNode(nodeId, [checkout], {
			rows,
			keyOf: (item) => (item.repository ? `repo:${item.repository}` : item.project ? `local:${item.project}@node:${item.node}` : null),
		});
		const place = rail.projects[0]!.checkouts[0]!.worktrees[0]!.place;
		const realAgent = {
			key: `${nodeId}:01a2b513-4d04-7c57-a8aa-1baa28276a43`,
			node: nodeView,
			place,
			agent: {
				agentId: "01a2b513-4d04-7c57-a8aa-1baa28276a43",
				cwd: repoPath,
				checkoutId: checkout.id,
				worktreePath: repoPath,
				kind: "agent",
				projectKey: `local:${nodeId}:dc715eb9569282f1`,
				projectName: "repo",
				projectRoot: repoPath,
				status: "idle",
				updatedAt: 10,
			},
		} as unknown as Parameters<typeof groupAgentsByProject>[1][number];
		const draft = {
			key: `${nodeId}:draft-1`,
			node: nodeView,
			place,
			agent: {
				agentId: "draft-1",
				cwd: repoPath,
				status: "draft",
				updatedAt: 20,
			},
		} as unknown as Parameters<typeof groupAgentsByProject>[1][number];
		const unrelated = {
			key: `${nodeId}:ag-other`,
			node: nodeView,
			place: "other",
			agent: {
				agentId: "ag-other",
				cwd: unrelatedPath,
				kind: "agent",
				projectKey: `local:${nodeId}:ffffffff00001111`,
				projectName: "repo",
				projectRoot: unrelatedPath,
				status: "idle",
				updatedAt: 30,
			},
		} as unknown as Parameters<typeof groupAgentsByProject>[1][number];

		const groups = groupAgentsByProject(
			[nodeView],
			[realAgent, draft, unrelated],
			() => rail,
			new Map([
				[realAgent.key, 0],
				[draft.key, 1],
				[unrelated.key, 2],
			]),
		);
		expect(groups).toHaveLength(2);
		const repoGroup = groups.find((g) => g.singleNodeProject?.project.serverKey === serverKey);
		expect(repoGroup).toBeTruthy();
		expect(repoGroup!.projectKey).toBe(serverKey);
		expect(repoGroup!.displayName).toBe("My Repo");
		expect(repoGroup!.singleNodeProject?.project.collapsed).toBe(true);
		expect(repoGroup!.agents.map((a) => a.agent.agentId)).toEqual(["01a2b513-4d04-7c57-a8aa-1baa28276a43", "draft-1"]);
		const otherGroup = groups.find((g) => g.projectKey === `local:${nodeId}:ffffffff00001111`);
		expect(otherGroup?.agents.map((a) => a.agent.agentId)).toEqual(["ag-other"]);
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
	const member = (sessionId: string, device: string, deviceName: string, cwd?: string) => ({
		sessionId,
		device,
		deviceName,
		...(cwd ? { cwd } : {}),
		online: true,
		state: "idle" as const,
		joinedAt: "2026-01-01T00:00:00Z",
	});
	const makeRoom = (name: string, kind: RelayRoom["kind"], extra: Partial<RelayRoom>): RelayRoom => ({
		name,
		kind,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		messageCount: 0,
		members: [],
		...extra,
	});
	const [m1, m2] = [member("s1", "d1", "mac", "/home/me/api"), member("s2", "d2", "linux", "/srv/api")];
	const rooms: RelayRoom[] = [
		makeRoom("ws-auth", "workspace", { workspaceId: "ws-1", messageCount: 2, members: [m1, m2] }),
		makeRoom("proj-api-active", "project", { projectKey: "repo:https://github.com/acme/api", members: [m1, m2] }),
		makeRoom("proj-solo-quiet", "project", { projectKey: "repo:https://github.com/acme/solo", members: [member("s3", "d1", "mac")] }),
		makeRoom("general", "custom", { messageCount: 1, members: [member("s1", "d1", "mac")] }),
	];

	it("lists Workspace, Project Peer (shown when active >=2 or unread), and Custom rooms together, and hides delete/leave/add on managed rooms", async () => {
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

		await waitFor(() => expect(q("[data-room-group='rooms']", container)).not.toBeNull(), firstRender);
		for (const name of ["ws-auth", "proj-api-active", "general"]) {
			expect(q(`[data-room-group='rooms'] [data-imessage-thread='room:${name}']`, container)).not.toBeNull();
		}
		expect(q("[data-imessage-thread='room:proj-solo-quiet']", container)).toBeNull();

		fireEvent.click(q("[data-imessage-thread='room:ws-auth']", container)!);
		await waitFor(() => expect(q("[data-imessage-active-title]", container)?.textContent).toContain("ws-auth"));
		fireEvent.click(q("[data-imessage-room-menu]", container)!);
		await waitFor(() => expect(q("[data-imessage-copy-link]")).not.toBeNull());
		for (const sel of ["[data-imessage-delete-room-ask]", "[data-imessage-edit-topic]"]) expect(q(sel)).toBeNull();
		fireEvent.keyDown(q("[data-imessage-copy-link]")!, { key: "Escape" });
		await waitFor(() => expect(q("[data-imessage-copy-link]")).toBeNull());
		fireEvent.click(q("[data-imessage-manage-members]", container)!);
		await waitFor(() => expect(q("[data-imessage-member-drawer]", container)).not.toBeNull());
		expect(q("[data-imessage-add-agent]", container)).toBeNull();
		const s1 = q("[data-imessage-member='s1']", container)!;
		fireEvent.contextMenu(s1, { clientX: 10, clientY: 10 });
		await waitFor(() => expect(q("[data-menu-item='represent']")).not.toBeNull());
		expect(q("[data-menu-item='remove']")).toBeNull();
		fireEvent.keyDown(q("[data-menu-item='represent']")!, { key: "Escape" });
		await waitFor(() => expect(q("[data-menu-item='represent']")).toBeNull());
		expect(q("[title*='…/me/api']", s1)).not.toBeNull();
		expect(q("[title*='/srv/api']", q("[data-imessage-member='s2']", container)!)).not.toBeNull();

		fireEvent.click(q("[data-imessage-thread='room:general']", container)!);
		await waitFor(() => expect(q("[data-imessage-active-title]", container)?.textContent).toBe("#general"));
		fireEvent.click(q("[data-imessage-room-menu]", container)!);
		await waitFor(() => expect(q("[data-imessage-delete-room-ask]")).not.toBeNull());
	});
});

describe("Cloud-only ConversationsSidebar", () => {
	it("opens polished right-click context menus on conversation rows and empty sidebar background", () => {
		const conv = makeCloudConv("conv-42", { name: "Architecture Notes", pinned: true });
		const onNewConversation = vi.fn();
		const onTogglePin = vi.fn();
		const { container } = render(
			<ConversationsSidebar
				cloudEnabled
				conversations={[conv]}
				onSelect={vi.fn()}
				onNewConversation={onNewConversation}
				onTogglePin={onTogglePin}
				onArchive={vi.fn()}
				onDelete={vi.fn()}
			/>,
		);

		const row = q("[data-conversation-row='conv-42']", container)!;
		fireEvent.pointerDown(row, { button: 2 });
		fireEvent.contextMenu(row, { clientX: 20, clientY: 20 });
		const rowMenu = q("[data-conversation-context-menu='conv-42']")!;
		expect(rowMenu).not.toBeNull();
		expect(q("[data-conversations-bg-menu]")).toBeNull();
		expect([...rowMenu.querySelectorAll("[data-menu-item]")].map((el) => el.getAttribute("data-menu-item"))).toEqual([
			"open",
			"pin",
			"archive",
			"delete",
		]);
		fireEvent.click(q("[data-menu-item='pin']", rowMenu)!);
		expect(onTogglePin).toHaveBeenCalledWith(conv);

		const listBg = row.closest(".overflow-y-auto")!;
		fireEvent.pointerDown(listBg, { button: 2 });
		fireEvent.contextMenu(listBg, { clientX: 30, clientY: 80 });
		const bgMenu = q("[data-conversations-bg-menu]")!;
		expect(bgMenu).not.toBeNull();
		fireEvent.click(q("[data-menu-item='new-conversation']", bgMenu)!);
		expect(onNewConversation).toHaveBeenCalledTimes(1);
	});

	it("keeps ConversationsSidebar clean at rest and reveals on-demand filter via rail.filter with filtering, ArrowDown focus, and Escape collapse", () => {
		const convs = [
			makeCloudConv("conv-a", { name: "Infrastructure Benchmark Critique" }),
			makeCloudConv("conv-b", { name: "Carrel Planning Notes" }),
		];
		const commands = { current: {} as Record<string, () => void> };
		const { container } = render(
			<ConversationsSidebar cloudEnabled conversations={convs} onSelect={vi.fn()} onNewConversation={vi.fn()} commands={commands} />,
		);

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
					{
						id: "sub-grandchild",
						kind: "agent",
						parentId: "sub-parent",
						role: "explore",
						description: "Inspect tokens",
						status: "running",
						output: "Checking JWT validation",
					},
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
		const renderView = (highlightsOpen: boolean) => (
			<AgentThreadView
				node="mac"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={apiAgent("root-1", { runState: "running" })}
				thread={thread}
				connected
				highlightsOpen={highlightsOpen}
				onAttach={noop}
				onDetach={noop}
				onCommand={asyncNoop}
				onRespond={asyncNoop}
				onStop={asyncNoop}
				onStopTask={onStopTask}
			/>
		);
		const { container, rerender } = render(renderView(true));
		expect(q(".inspector-safe-stream", container)).not.toBeNull();

		const expectInspector = (kind: string) => {
			const el = q("[data-descendant-inspector]", container)!;
			expect(el.getAttribute("data-descendant-kind")).toBe(kind);
			expect(q("textarea", el)).toBeNull();
			expect(q("[data-floating-highlights]", container)).toBeNull();
			expect(q(".inspector-safe-stream", container)).toBeNull();
			return el;
		};
		const closeDescendant = (inspector: Element) => {
			fireEvent.click(q("[data-orchestration-close]", inspector)!);
			expect(q("[data-descendant-inspector]", container)).toBeNull();
			expect(q("[data-floating-highlights]", container)).not.toBeNull();
			expect(q(".inspector-safe-stream", container)).not.toBeNull();
		};

		const grandchildRow = q("[data-highlights-subagent='sub-grandchild']", container)!;
		expect(grandchildRow.getAttribute("data-subagent-depth")).toBe("1");
		fireEvent.click(within(grandchildRow).getByRole("button", { name: /^Inspect tokens/ }));
		const subInspector = expectInspector("worker");
		expect(q("[data-composer-textarea]", subInspector)).toBeNull();
		expect(q("[data-subtree-cancel-label]", subInspector)?.textContent).toContain("nested child");
		fireEvent.click(q("[data-stop-task='worker']", subInspector)!);
		await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind: "worker", workerId: "sub-grandchild" } }));
		closeDescendant(subInspector);

		// Herder steps are read-only inside the parent Herder run detail (no nested overview rows).
		fireEvent.click(within(q("[data-highlights-herder='run-42']", container)!).getByRole("button", { name: /^Migrate OAuth/ }));
		const runInspector = expectInspector("herder_run");
		expect(runInspector.textContent).toContain("Implement routes");
		expect(q("[data-highlights-herder-step]", container)).toBeNull();
		for (const kind of ["herder_launch", "herder_run"] as const) {
			fireEvent.click(q(`[data-stop-task='${kind}']`, runInspector)!);
			await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind, runId: "run-42" } }));
		}
		closeDescendant(runInspector);

		// Council advisors are read-only inside the Council detail; Stop lives on the Council itself.
		fireEvent.click(
			within(q("[data-highlights-council='council-7']", container)!).getByRole("button", { name: /Storage Engine Tradeoffs/ }),
		);
		const councilInspector = expectInspector("council");
		expect(councilInspector.textContent).toContain("Systems Advisor");
		expect(q("[data-highlights-council-advisor]", container)).toBeNull();
		expect(FORBIDDEN_SLOP_RE.test(screen.getByRole("region", { name: /Read-only inspector/ }).textContent ?? "")).toBe(false);
		closeDescendant(councilInspector);

		fireEvent.click(q("[data-highlights-stop-council='council-7']", container)!);
		await waitFor(() => expect(stopCalls).toContainEqual({ agentId: "root-1", target: { kind: "council", councilId: "council-7" } }));

		// Toggling the overview while a descendant is open closes the descendant and reopens the overview cleanly.
		fireEvent.click(
			within(q("[data-highlights-council='council-7']", container)!).getByRole("button", { name: /Storage Engine Tradeoffs/ }),
		);
		expect(q("[data-descendant-inspector]", container)).not.toBeNull();
		expect(q("[data-floating-highlights]", container)).toBeNull();
		expect(q(".inspector-safe-stream", container)).toBeNull();
		rerender(renderView(false));
		expect(q("[data-floating-highlights]", container)).toBeNull();
		expect(q(".inspector-safe-stream", container)).toBeNull();
		await waitFor(() => expect(q("[data-descendant-inspector]", container)).toBeNull());
		rerender(renderView(true));
		expect(q("[data-floating-highlights]", container)).not.toBeNull();
		expect(q("[data-descendant-inspector]", container)).toBeNull();
		expect(q(".inspector-safe-stream", container)).not.toBeNull();
	});
});

describe("RFC-008 NodesClient wire helpers (agent.command orchestration stop)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("sends agent.command (orchestration stop) over E2E channel", async () => {
		vi.stubGlobal("crypto", nodeCrypto);
		const { client, rpcCalls } = await connectFakeClient({
			nodeId: "mac",
			nodeName: "mac",
			capabilities: ["terminal", "files", "agent"],
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "agent.command" && msg.command.type === "orchestration" && msg.command.action === "stop") {
					reply(node, msg.id, {
						response: {
							command: "orchestration",
							data: { action: "stop", stopped: true, scope: msg.command.target.kind, abortedIds: ["sub-9"] },
						},
					});
					return true;
				}
			},
		});

		expect(await client.stopAgentTask("mac", "ag-root", { kind: "worker", workerId: "sub-9" })).toEqual({
			stopped: true,
			scope: "worker",
			abortedIds: ["sub-9"],
		});
		expect(rpcCalls.map((m) => m.type)).toEqual(expect.arrayContaining(["agent.command"]));
		client.dispose();
	});
});

describe("RFC-008 live workspace sync, multi-node draft providers, and Conversation ?resume routing", () => {
	beforeEach(() => {
		localStorage.clear();
		Element.prototype.scrollIntoView = noop;
	});
	afterEach(() => {
		localStorage.clear();
		vi.unstubAllGlobals();
	});

	it("reconciles live agent.status workspaceId transitions without stale override shadowing and refreshes Workspaces", async () => {
		const rec = reconcileWorkspaceOverrides(
			new Map([["mac\nag-1", "ws-1"]]),
			new Map([["mac\nag-1", "ws-2"]]),
			new Map([["mac\nag-1", "ws-1"]]),
		);
		expect(rec.changedKeys).toEqual(["mac\nag-1"]);
		expect(rec.externalChangedKeys).toEqual(["mac\nag-1"]);
		expect(rec.overrideRemoved).toBe(true);
		expect(rec.nextOverrides.has("mac\nag-1")).toBe(false);

		const repo = gitCheckout("c", "/home/me/api", { source: "configured", repository: "https://github.com/acme/api" });
		const initialAgent = apiAgent("ag-1", {
			name: "API Worker",
			runState: "running",
			checkoutId: repo.id,
			worktreePath: "/home/me/api",
			projectKey: "repo:https://github.com/acme/api",
			projectName: "api",
			projectRoot: "/home/me/api",
			workspaceId: "ws-1",
		});
		let workspaceFetchCount = 0;
		let agentsFetchCount = 0;
		const wsList = [
			makeWorkspaceSummary("ws-1", { slug: "alpha", name: "Alpha", roomName: "ws-alpha", memberCount: 1 }),
			makeWorkspaceSummary("ws-2", { slug: "beta", name: "Beta", roomName: "ws-beta", memberCount: 0 }),
		];

		await withRfc8Workspace(
			{
				checkouts: [repo],
				agents: [initialAgent],
				initialPath: "/workspace/n1/agent:ag-1",
				fetchOverride: (url) => {
					if (url.includes("/api/v1/workspaces")) {
						workspaceFetchCount += 1;
						return jsonResponse({ items: wsList });
					}
					if (url.includes("/api/v1/agents")) {
						return ++agentsFetchCount === 1
							? jsonResponse({
									items: [
										{
											nodeId: "n1",
											agentId: "ag-1",
											kind: "agent",
											workspaceId: "ws-1",
											archived: false,
											updatedAt: "2026-01-01T00:00:00Z",
										},
									],
								})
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
				await act(async () => {
					await fake.send({ type: "agent.status", agent: { ...initialAgent, workspaceId: "ws-2" } } as NodeMessage);
				});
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

		expect(
			collectLiveWorkspaceIds([
				makeNodeView("n1", [apiAgent("ag-1", { workspaceId: "ws-2" }), apiAgent("conv-1", { kind: "conversation" })]),
			]),
		).toEqual(new Map([["n1\nag-1", "ws-2"]]));
	});
});
