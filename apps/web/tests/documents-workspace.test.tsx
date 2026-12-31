import { CAPABILITIES, DOCUMENTS_CAPABILITY } from "@pika/protocol";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { BrowserRouter } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppProviders, AppRoutes } from "../src/App";
import { PikaApi } from "../src/lib/api";
import type { CloudConversationSummary } from "../src/lib/cloud";
import type { NodesSnapshot } from "../src/nodes/client";
import type { EditorSnapshot } from "../src/nodes/editor";
import { EditorStores } from "../src/nodes/editor-stores";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { useDocumentAgents } from "../src/pages/workspace/useDocumentAgents";
import { WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender, preloadWorkspace, renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { jsonResponse, makeAgent, reply } from "./support/workspace";
import { LocationProbe, mountWorkspacePage } from "./support/workspaceMount";

const SUMMARY = { id: "doc_1", type: "text", title: "Release notes", createdAt: 1_000, updatedAt: 2_000, openThreads: 0 };

let sockets: string[];
class SilentSocket {
	static readonly OPEN = 1;
	readyState = 0;
	onopen = null;
	onmessage = null;
	onclose = null;
	onerror = null;
	constructor(url: string) {
		sockets.push(url);
	}
	send(): void {}
	close(): void {}
}

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const el = (selector: string, options?: Parameters<typeof waitFor>[1]) =>
	waitFor(() => {
		const found = q(selector);
		if (!found) throw new Error(`${selector} not found`);
		return found;
	}, options);
const path = () => q("[data-testid='loc']")?.textContent;

/** The whole app on a server without any node. */
function openApp(at: string, features: string[]) {
	const server = createFakeServer({ features });
	const asked: string[] = [];
	const fetchImpl: typeof fetch = async (input, init) => {
		const url = String(input);
		if (!url.includes("/api/v1/documents")) return server.fetch(input, init);
		asked.push(url);
		return jsonResponse(url.includes("doc_1") ? SUMMARY : { items: [SUMMARY] });
	};
	renderWithApi(
		<>
			<LocationProbe />
			<AppRoutes />
		</>,
		fetchImpl,
		at,
	);
	return { asked };
}

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeAll(preloadWorkspace, 60_000);
beforeEach(() => {
	sockets = [];
	vi.stubGlobal("WebSocket", SilentSocket);
});
afterEach(cleanup);

describe("Documents in the workspace", () => {
	it("has no rail button and redirects /workspace/documents on a server without documents", async () => {
		const { asked } = openApp("/workspace/documents", ["nodes"]);
		await el("[data-rail-domain='agents']", firstRender);
		await waitFor(() => expect(path()).toBe("/workspace"));
		expect(q("[data-rail-domain='documents']")).toBeNull();
		expect(q("[data-workspace-subview='documents']")).toBeNull();
		expect(asked).toEqual([]);
	});

	it.each([
		[false, ["nodes"]],
		[true, ["nodes", "documents"]],
	])("lists Documents in the mode switcher: %s", async (listed, features) => {
		const { view, client } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			agents: [makeAgent("atlas")],
			initialPath: "/workspace/n1/agent:atlas",
			fetchOverride: (url) =>
				url.includes("/api/health") ? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features }) : undefined,
		});
		fireEvent.click(await el("[data-mode-switcher-trigger]", firstRender));
		await el("[data-mode-arc-overlay] [data-major-mode='code']");
		expect(q("[data-mode-arc-overlay] [data-major-mode='documents']") !== null).toBe(listed);
		expect(q("[data-rail-domain='documents']") !== null).toBe(listed);
		view.unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("has no mode switcher in Documents, from where its key goes to Agents and opens it", async () => {
		const { view, client } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			agents: [makeAgent("atlas")],
			initialPath: "/workspace/n1/agent:atlas",
			fetchOverride: (url) =>
				url.includes("/api/health")
					? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] })
					: url.includes("/api/v1/documents")
						? jsonResponse({ items: [SUMMARY] })
						: undefined,
		});
		const press = () => fireEvent.keyDown(window, { key: "M", code: "KeyM", ctrlKey: true, altKey: true, shiftKey: true });
		await el("[data-mode-switcher-trigger]", firstRender);
		press();
		await el("[data-mode-arc-overlay]");
		press();
		await waitFor(() => expect(q("[data-mode-arc-overlay]")).toBeNull());

		fireEvent.click(await el("[data-rail-domain='documents']"));
		await el("[data-workspace-subview='documents']", firstRender);
		expect(q("[data-mode-switcher-trigger]")).toBeNull();
		press();
		await el("[data-mode-arc-overlay]");
		expect(q("[data-rail-domain='agents']")!.getAttribute("data-active")).toBe("true");
		expect(q("[data-workspace-subview='documents']")).toBeNull();
		view.unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("lists the documents while no node is connected", async () => {
		const { asked } = openApp("/workspace/documents", ["documents"]);
		const row = await el("[data-document-row='doc_1']", firstRender);
		expect(row.textContent).toContain("Release notes");
		expect(path()).toBe("/workspace/documents");
		expect(asked[0]).toMatch(/^\/api\/v1\/documents(\?|$)/);
	});

	it.each([
		["", false],
		[", also with a Markdown file of that node open in a tab", true],
	])("retains the document's bound composer and draft when its node goes offline%s", async (_also, fileOpen) => {
		let stores: EditorStores | undefined;
		const { follow } = EditorStores.prototype;
		const following = vi.spyOn(EditorStores.prototype, "follow").mockImplementation(function (this: EditorStores, client) {
			stores = this;
			return follow.call(this, client);
		});
		const { view, client, fake } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			agents: [makeAgent("atlas")],
			initialPath: "/workspace/documents/doc_1",
			routePattern: "/workspace/documents/:documentId",
			fetchOverride: (url) =>
				url.includes("/api/health")
					? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] })
					: url.includes("/api/v1/documents")
						? jsonResponse(SUMMARY)
						: undefined,
		});
		try {
			await el("[data-toggle-companion]", firstRender);
			if (!q("[data-companion-agent]")) fireEvent.click(q("[data-toggle-companion]")!);
			const selector = '[data-companion-agent] [data-agent-thread="atlas"] [data-composer-textarea]';
			const composer = await el(selector, firstRender);
			fireEvent.change(composer, { target: { value: "A question about the draft" } });
			// Drain the initial file listing and attachment before removing
			// the transport. The offline node cannot answer further requests.
			await act(() => settle(10));
			fake.onMessage = () => {};
			// Such a tab holds the node on the screen of its files, which is not this one.
			if (fileOpen) {
				const snapshot = {
					tabs: [{ kind: "file", key: "file:/repo/a.md", path: "/repo/a.md", body: { kind: "loading" }, document: {} }],
				} as unknown as EditorSnapshot;
				vi.spyOn(stores!.for("n1"), "getSnapshot").mockReturnValue(snapshot);
			}
			await act(async () => {
				fake.closeChannel("node_offline");
			});
			await el("[data-composer-offline]");
			expect(q(selector)).toBe(composer);
			expect((composer as HTMLTextAreaElement).value).toBe("A question about the draft");
			expect((composer as HTMLTextAreaElement).disabled).toBe(false);
			expect(q<HTMLButtonElement>("[data-companion-agent] [data-composer-send]")!.disabled).toBe(true);
			fireEvent.keyDown(composer, { key: "Enter" });
			expect((composer as HTMLTextAreaElement).value).toBe("A question about the draft");
		} finally {
			following.mockRestore();
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("keeps Bot assignment and the project context selector in the docked Documents Agent header owner menu", async () => {
		const repoKey = "repo:https://github.com/acme/repo";
		const at = "2026-12-30T00:00:00Z";
		const link = (projectId: string, isLegacyDefault: boolean) => ({
			projectId,
			repoKey,
			isLegacyDefault,
			reboundTo: null,
			createdAt: at,
			updatedAt: at,
		});
		const projects = [
			{
				id: "proj_a",
				key: repoKey,
				name: "Platform Core",
				collapsed: false,
				published: false,
				repos: [link("proj_a", true), link("proj_b", false)],
				createdAt: at,
				updatedAt: at,
			},
			{
				id: "proj_b",
				key: repoKey,
				name: "Customer Portal",
				collapsed: false,
				published: false,
				repos: [link("proj_b", false)],
				createdAt: at,
				updatedAt: at,
			},
		];
		const assignBodies: unknown[] = [];
		const { view, client } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent", "cloud_agent_v1"],
			agents: [makeAgent("atlas", { projectKey: repoKey })],
			initialPath: "/workspace/documents/doc_1",
			routePattern: "/workspace/documents/:documentId",
			fetchOverride: (url, init) => {
				if (url.includes("/assign")) {
					assignBodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
					return jsonResponse({ agentId: "atlas", botId: "bot-1", conversationId: "cc-1" });
				}
				if (url.includes("/api/health")) {
					return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents", "cloud_bots"] });
				}
				if (url.includes("/api/v1/documents")) return jsonResponse(SUMMARY);
				if (url.includes("/api/v1/bots")) {
					return jsonResponse({
						bots: [{ id: "bot-1", name: "Release Shepherd", slug: "release-shepherd", preset: "operator", enabled: true, paused: false }],
					});
				}
				if (url.includes("/api/v1/projects")) return jsonResponse({ projects });
				return undefined;
			},
		});
		try {
			await el("[data-toggle-companion]", firstRender);
			if (!q("[data-companion-agent]")) fireEvent.click(q("[data-toggle-companion]")!);
			const trigger = await el("[data-companion-agent] [data-agent-owner-menu]", firstRender);
			fireEvent.click(trigger);
			const botItem = await el("[data-assign-bot='bot-1']", firstRender);
			expect(botItem).toBeTruthy();
			const projectTrigger = await el("[data-assign-project-context]", firstRender);
			expect(projectTrigger.textContent).toContain("Platform Core");
			fireEvent.click(projectTrigger);
			const option = await el("[data-project-context-option='proj_b']", firstRender);
			fireEvent.click(option);
			fireEvent.click(q("[data-assign-bot='bot-1']")!);
			fireEvent.click(q("[data-assign-confirm-action]")!);
			await waitFor(() => expect(assignBodies).toHaveLength(1));
			expect(assignBodies[0]).toEqual({
				botId: "bot-1",
				sessionId: "sess-atlas",
				projectId: "proj_b",
			});
		} finally {
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("navigates from a docked Documents Agent collaboration peer link to the peer conversation", async () => {
		const relayEntry = {
			type: "custom_message",
			id: "e-relay-nav",
			customType: "relay-message",
			display: true,
			timestamp: "2026-12-07T10:00:00.000Z",
			content: "[relay] nav",
			details: {
				id: "m-nav",
				from: { kind: "session", sessionId: "sess-peer-dm", handle: "pika-dev", device: "mini" },
				text: "Open this conversation",
			},
		};
		const { view, client } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			agents: [makeAgent("atlas")],
			attachEntries: [relayEntry],
			initialPath: "/workspace/documents/doc_1",
			routePattern: "/workspace/documents/:documentId",
			fetchOverride: (url) => {
				if (url.includes("/api/health")) {
					return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] });
				}
				if (url.includes("/api/v1/documents")) return jsonResponse(SUMMARY);
				return undefined;
			},
		});
		try {
			await el("[data-toggle-companion]", firstRender);
			if (!q("[data-companion-agent]")) fireEvent.click(q("[data-toggle-companion]")!);
			const link = await el("[data-companion-agent] [data-collaboration-peer-link='@pika-dev']", firstRender);
			fireEvent.click(link);
			await waitFor(() => expect(path()).toBe("/workspace/chatrooms?dm=sess-peer-dm"));
		} finally {
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("returns to the open document through the rail", async () => {
		openApp("/workspace/documents/doc_1", ["nodes", "documents"]);
		await el("[data-close-document]", firstRender);
		await waitFor(() => expect(sockets.filter((url) => url.endsWith("/api/v1/documents/doc_1/live"))).toHaveLength(1));

		fireEvent.click(await el("[data-rail-domain='agents']"));
		await waitFor(() => expect(path()).toBe("/workspace"));
		expect(q("[data-close-document]")).toBeNull();

		fireEvent.click(await el("[data-rail-domain='documents']"));
		await el("[data-close-document]");
		expect(path()).toBe("/workspace/documents/doc_1");
		await waitFor(() => expect(sockets.filter((url) => url.endsWith("/api/v1/documents/doc_1/live"))).toHaveLength(2));
	});

	it("shows the document again when Back comes before the other page is rendered", async () => {
		const server = createFakeServer({ features: ["nodes", "documents"] });
		const api = new PikaApi("/", async (input, init) =>
			String(input).includes("/api/v1/documents") ? jsonResponse(SUMMARY) : server.fetch(input, init),
		);
		window.history.replaceState(null, "", "/workspace/documents/doc_1");
		render(
			<AppProviders api={api} queryClient={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<BrowserRouter>
					<AppRoutes />
				</BrowserRouter>
			</AppProviders>,
		);
		await el("[data-close-document]", firstRender);
		const agents = await el("[data-rail-domain='agents']");
		await act(async () => {
			const back = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
			agents.click();
			expect(window.location.pathname).toBe("/workspace");
			window.history.back();
			await back;
		});
		expect(window.location.pathname).toBe("/workspace/documents/doc_1");
		await el("[data-close-document]");
		expect(q("[data-rail-domain='documents']")?.dataset.active).toBe("true");
	});
});

describe("Receivers of comments", () => {
	const conversation = (id: string, overrides: Partial<CloudConversationSummary> = {}) =>
		({
			id,
			name: id,
			sessionId: `sess-${id}`,
			archived: false,
			lifecycleState: "active",
			dataAccessMode: "unrestricted",
			status: "idle",
			...overrides,
		}) as CloudConversationSummary;

	it("offers active Cloud Conversations beside the node sessions, and docks only the latter", () => {
		const onSelect = vi.fn();
		const onAllowNode = vi.fn(async () => {});
		const ready = { kind: "ready", welcome: { capabilities: [...CAPABILITIES] } };
		const snapshot = {
			nodes: [
				{ info: { id: "n1", name: "mac", documentAccess: true }, link: ready, agents: [makeAgent("atlas")] },
				{ info: { id: "n2", name: "studio", documentAccess: false }, link: ready, agents: [makeAgent("echo")] },
				{ info: { id: "n3", name: "old" }, link: ready, agents: [] },
				{ info: { id: "n4", name: "off", documentAccess: false }, link: { kind: "offline" } },
			],
		} as unknown as NodesSnapshot;
		const cloud = {
			enabled: true,
			listError: new Error("Failed to fetch"),
			refreshList: async () => {},
			conversations: [
				conversation("plan"),
				conversation("searched", { dataAccessMode: "external_tools" }),
				conversation("sealed", { lifecycleState: "sealed" }),
				conversation("old", { archived: true }),
			],
		};
		const store = new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false });
		const { result } = renderHook(
			() =>
				useDocumentAgents({
					client: null,
					cloud,
					snapshot,
					surfaces: { setDocumentSelection: () => {} } as unknown as Parameters<typeof useDocumentAgents>[0]["surfaces"],
					activeNodeId: undefined,
					activeAgentId: undefined,
					onSelect,
					onAllowNode,
				}),
			{ wrapper: ({ children }: { children: ReactNode }) => <WorkspaceShellProvider store={store}>{children}</WorkspaceShellProvider> },
		);
		const { targets, dockable, select } = result.current;
		expect(result.current.conversationsFailed?.error).toBe("Failed to fetch");
		expect(targets.map((target) => target.id)).toEqual(["n1:atlas", "n2:echo", "conversation:plan", "conversation:searched"]);
		expect(dockable.map((target) => target.id)).toEqual(["n1:atlas", "n2:echo"]);
		expect(targets[2]!.ref).toEqual({ sessionId: "sess-plan", conversationId: "plan", name: "plan" });
		expect(targets.map((target) => target.disabledReason)).toEqual([
			undefined,
			undefined,
			undefined,
			expect.stringContaining("web search or MCP"),
		]);
		expect(targets.map((target) => target.missingAccess?.nodeName)).toEqual([undefined, "studio", undefined, undefined]);
		// Known for a node that is offline; unknown, and so no warning, on an older server or for a node that is gone.
		const on = (nodeId: string) => result.current.missingAccess({ sessionId: "s", name: "x", nodeId })?.nodeName;
		expect(["n1", "n2", "n3", "n4", "gone"].map(on)).toEqual([undefined, "studio", undefined, "off", undefined]);
		void targets[1]!.missingAccess!.allow();
		expect(onAllowNode).toHaveBeenCalledWith("n2");

		select("conversation:plan");
		expect(onSelect).not.toHaveBeenCalled();
		select("n1:atlas");
		expect(onSelect).toHaveBeenCalledWith("n1", "atlas");
		expect(() => select("n1:gone")).toThrow("No such agent session");
	});

	it("disables agents on nodes lacking the documents capability by capability rather than version, and opens that machine in Settings", () => {
		// Exact capabilities advertised by published pika-node v0.9.1 (git show v0.9.1:packages/protocol/src/protocol.ts).
		const V0_9_1_CAPS = ["terminal", "files", "agent", "bots", "browser", "desktop", "rtc", "lsp", "search", "magpie-quota"];
		const snapshot = {
			nodes: [
				// High version number without the capability is still disabled.
				{
					info: { id: "n-old", name: "old-box", version: "9.9.9", documentAccess: true },
					link: { kind: "ready", welcome: { capabilities: V0_9_1_CAPS } },
					agents: [makeAgent("nova")],
				},
				// Also lacks documentAccess: updating pika-node takes priority over allowing documents.
				{
					info: { id: "n-old-noaccess", name: "mini", version: "0.9.1", documentAccess: false },
					link: { kind: "ready", welcome: { capabilities: V0_9_1_CAPS } },
					agents: [makeAgent("sage")],
				},
				// Low version number WITH the capability is allowed (decided by capability, not version).
				{
					info: { id: "n-cap", name: "compat", version: "0.9.1", documentAccess: true },
					link: { kind: "ready", welcome: { capabilities: [...V0_9_1_CAPS, DOCUMENTS_CAPABILITY] } },
					agents: [makeAgent("atlas")],
				},
				// Offline node: capabilities are unknown, so never falsely marked as needing an update.
				{ info: { id: "n-off", name: "away", documentAccess: false }, link: { kind: "offline" } },
			],
		} as unknown as NodesSnapshot;
		const store = new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false });
		const { result } = renderHook(
			() =>
				useDocumentAgents({
					client: null,
					cloud: { enabled: false, conversations: [], listError: null, refreshList: async () => {} },
					snapshot,
					surfaces: { setDocumentSelection: () => {} } as unknown as Parameters<typeof useDocumentAgents>[0]["surfaces"],
					activeNodeId: undefined,
					activeAgentId: undefined,
					onSelect: () => {},
					onAllowNode: async () => {},
				}),
			{ wrapper: ({ children }: { children: ReactNode }) => <WorkspaceShellProvider store={store}>{children}</WorkspaceShellProvider> },
		);

		const [nova, sage, atlas] = result.current.targets;
		expect(nova!.disabledReason).toBe("Update pika-node on old-box to use documents");
		expect(nova!.missingAccess).toBeUndefined();
		expect(nova!.updateRequired?.nodeId).toBe("n-old");
		expect(nova!.updateRequired?.nodeName).toBe("old-box");

		expect(sage!.disabledReason).toBe("Update pika-node on mini to use documents");
		expect(sage!.missingAccess).toBeUndefined();
		expect(sage!.updateRequired?.nodeId).toBe("n-old-noaccess");

		expect(atlas!.disabledReason).toBeUndefined();
		expect(atlas!.updateRequired).toBeUndefined();

		expect(result.current.updateRequired?.({ sessionId: "s", name: "nova", nodeId: "n-old" })?.nodeId).toBe("n-old");
		expect(result.current.updateRequired?.({ sessionId: "s", name: "atlas", nodeId: "n-cap" })).toBeUndefined();
		expect(result.current.updateRequired?.({ sessionId: "s", name: "away", nodeId: "n-off" })).toBeUndefined();
		expect(result.current.missingAccess({ sessionId: "s", name: "sage", nodeId: "n-old-noaccess" })).toBeUndefined();
		expect(result.current.missingAccess({ sessionId: "s", name: "away", nodeId: "n-off" })?.nodeName).toBe("away");

		act(() => nova!.updateRequired!.openSettings());
		expect(store.getState().clientSettingsSection).toBe("nodes");
		expect(store.getState().settingsDirectNodeId).toBe("n-old");
	});

	it("offers new-agent machines only for connected nodes that may use documents and spawns on demand", async () => {
		const onSelect = vi.fn();
		const spawnAgent = vi.fn().mockResolvedValue({
			agentId: "ag_fresh",
			sessionId: "ses_fresh",
			name: "",
			cwd: "/home/dev",
			runState: "idle",
		});
		const client = {
			isSpawningAgent: () => false,
			capabilities: (id: string) =>
				new Set(id === "n_no_agent" ? ["files", "documents"] : id === "n_old" ? ["agent", "files"] : ["agent", "files", "documents"]),
			spawnAgent,
		} as unknown as Parameters<typeof useDocumentAgents>[0]["client"];
		const snapshot: NodesSnapshot = {
			status: "open",
			nodes: [
				{
					info: { id: "n_denied", name: "studio", online: true, documentAccess: false },
					link: { kind: "ready", welcome: { home: "/home/studio" } } as unknown as NodesSnapshot["nodes"][number]["link"],
					terminals: [],
					listed: true,
					agents: [],
					epoch: 1,
				},
				{
					info: { id: "n_allowed", name: "laptop", online: true, documentAccess: true },
					link: { kind: "ready", welcome: { home: "/home/dev" } } as unknown as NodesSnapshot["nodes"][number]["link"],
					terminals: [],
					listed: true,
					agents: [],
					epoch: 1,
				},
				{
					info: { id: "n_no_agent", name: "files-only", online: true, documentAccess: true },
					link: { kind: "ready", welcome: { home: "/home/files" } } as unknown as NodesSnapshot["nodes"][number]["link"],
					terminals: [],
					listed: true,
					agents: [],
					epoch: 1,
				},
				{
					info: { id: "n_old", name: "outdated", online: true, documentAccess: true },
					link: { kind: "ready", welcome: { home: "/home/old" } } as unknown as NodesSnapshot["nodes"][number]["link"],
					terminals: [],
					listed: true,
					agents: [],
					epoch: 1,
				},
				{
					info: { id: "n_offline", name: "offline", online: false, documentAccess: true },
					link: { kind: "idle" },
					terminals: [],
					listed: false,
					agents: [],
					epoch: 0,
				},
			],
		};
		const store = new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false });
		const { result } = renderHook(
			() =>
				useDocumentAgents({
					client,
					cloud: { enabled: false, conversations: [], listError: null, refreshList: async () => {} },
					snapshot,
					surfaces: { setDocumentSelection: () => {} } as unknown as Parameters<typeof useDocumentAgents>[0]["surfaces"],
					activeNodeId: undefined,
					activeAgentId: undefined,
					onSelect,
					onAllowNode: async () => {},
				}),
			{ wrapper: ({ children }: { children: ReactNode }) => <WorkspaceShellProvider store={store}>{children}</WorkspaceShellProvider> },
		);
		expect(result.current.targets).toEqual([]);
		expect(result.current.newAgentMachines?.map((m) => ({ nodeId: m.nodeId, name: m.name }))).toEqual([
			{ nodeId: "n_allowed", name: "laptop" },
		]);
		const ref = await result.current.newAgentMachines![0]!.start();
		expect(spawnAgent).toHaveBeenCalledWith("n_allowed", { profile: { kind: "coding", cwd: "/home/dev" } });
		expect(onSelect).toHaveBeenCalledWith("n_allowed", "ag_fresh");
		expect(ref).toEqual({ sessionId: "ses_fresh", name: "Coding agent", nodeId: "n_allowed", agentId: "ag_fresh" });
	});

	it("opens the exact thread beside a document via Open in Agent view and mode.agent, even with identical name, workspace, and machine", async () => {
		const sameRepo = "/home/dev/repo";
		const agStops = makeAgent("ag-stops", { name: "", cwd: sameRepo });
		const agWalk = makeAgent("ag-walk", { name: "", cwd: sameRepo });
		const { view, client, rpcCalls } = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "Field desk",
			repoPath: sameRepo,
			capabilities: ["terminal", "files", "agent", DOCUMENTS_CAPABILITY],
			agents: [agStops, agWalk],
			initialPath: "/workspace/n1/agent:ag-stops",
			routePattern: "/workspace/documents/:documentId",
			moreRoutes: ["/workspace/documents", "/workspace/:node?/:terminal?"],
			fetchOverride: (url) =>
				url.includes("/api/health")
					? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] })
					: url.includes("/api/v1/documents")
						? jsonResponse(url.includes("doc_1") ? SUMMARY : { items: [SUMMARY] })
						: undefined,
		});
		try {
			// Thread 1 ("List the stops in order.") is active in Agents.
			await el('[data-agent-thread="ag-stops"]', firstRender);
			expect(path()).toBe("/workspace/n1/agent:ag-stops");

			// Switch to Documents and open the document.
			fireEvent.click(await el("[data-rail-domain='documents']"));
			const docRow = await el("[data-document-row='doc_1']", firstRender);
			fireEvent.click(docRow.querySelector("button") ?? docRow);
			await el("[data-toggle-companion]", firstRender);
			if (!q("[data-companion-agent]")) fireEvent.click(q("[data-toggle-companion]")!);
			await el("[data-companion-session-picker]", firstRender);

			// Both choices share the same name ("repo"), workspace, and machine ("Field desk"). Select Thread 2 ("ag-walk").
			fireEvent.click(q("[data-companion-session-picker]")!);
			fireEvent.click(await el('[data-companion-session-option="n1:ag-walk"]'));
			await el('[data-companion-agent] [data-agent-thread="ag-walk"]', firstRender);

			// Click "Open in Agent view" -> must open Thread 2, NOT Thread 1.
			fireEvent.click(await el("[data-companion-expand]"));
			await waitFor(() => {
				expect(q('[data-agent-thread="ag-walk"]')).not.toBeNull();
				expect(q('[data-agent-thread="ag-stops"]')).toBeNull();
				expect(path()).toBe("/workspace/n1/agent:ag-walk");
			});

			// Sending an answer goes to ag-walk, never ag-stops.
			const composer = await el('[data-agent-thread="ag-walk"] [data-composer-textarea]');
			fireEvent.change(composer, { target: { value: "At the north gate." } });
			fireEvent.click(await el('[data-agent-thread="ag-walk"] [data-composer-send]'));
			await waitFor(() => expect(rpcCalls.some((call) => call.type === "agent.command" && call.agentId === "ag-walk")).toBe(true));
			expect(rpcCalls.some((call) => call.type === "agent.command" && call.agentId === "ag-stops")).toBe(false);

			// Same path via keyboard shortcut (`mode.agent` = Ctrl+Shift+F1) from Documents with ag-stops docked -> switches back to ag-stops.
			fireEvent.click(await el("[data-rail-domain='documents']"));
			await el("[data-companion-session-picker]", firstRender);
			fireEvent.click(q("[data-companion-session-picker]")!);
			fireEvent.click(await el('[data-companion-session-option="n1:ag-stops"]'));
			await el('[data-companion-agent] [data-agent-thread="ag-stops"]', firstRender);
			fireEvent.keyDown(window, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true });
			await waitFor(() => {
				expect(q('[data-agent-thread="ag-stops"]')).not.toBeNull();
				expect(q('[data-agent-thread="ag-walk"]')).toBeNull();
				expect(path()).toBe("/workspace/n1/agent:ag-stops");
			});
		} finally {
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("opens the docked thread from Documents when Agents was never opened and when the thread was just started", async () => {
		const sameRepo = "/home/dev/repo";
		const agStops = makeAgent("ag-stops", { name: "", cwd: sameRepo });
		const agWalk = makeAgent("ag-walk", { name: "", cwd: sameRepo });
		let finishSpawn: (() => void) | undefined;
		const { view, client } = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "Field desk",
			repoPath: sameRepo,
			capabilities: ["terminal", "files", "agent", DOCUMENTS_CAPABILITY],
			agents: [agStops, agWalk],
			initialPath: "/workspace/documents/doc_1",
			routePattern: "/workspace/documents/:documentId",
			moreRoutes: ["/workspace/documents", "/workspace/:node?/:terminal?"],
			fetchOverride: (url) =>
				url.includes("/api/health")
					? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] })
					: url.includes("/api/v1/documents")
						? jsonResponse(url.includes("doc_1") ? SUMMARY : { items: [SUMMARY] })
						: undefined,
			onMessage: (msg, node) => {
				if (msg.type === "agent.spawn") {
					const created = makeAgent(typeof msg.agentId === "string" ? msg.agentId : "ag-fresh", {
						name: "",
						cwd: sameRepo,
					});
					finishSpawn = () => reply(node, msg.id, { agent: created });
					return true;
				}
			},
		});
		try {
			// Case A: Agents was never opened; select ag-walk beside the document and expand it.
			await el("[data-toggle-companion]", firstRender);
			if (!q("[data-companion-agent]")) fireEvent.click(q("[data-toggle-companion]")!);
			await el("[data-companion-session-picker]", firstRender);
			fireEvent.click(q("[data-companion-session-picker]")!);
			fireEvent.click(await el('[data-companion-session-option="n1:ag-walk"]'));
			await el('[data-companion-agent] [data-agent-thread="ag-walk"]', firstRender);

			fireEvent.click(await el("[data-companion-expand]"));
			await waitFor(() => {
				expect(q('[data-agent-thread="ag-walk"]')).not.toBeNull();
				expect(q('[data-agent-thread="ag-stops"]')).toBeNull();
				expect(path()).toBe("/workspace/n1/agent:ag-walk");
			});

			// Case B: Start a brand-new thread beside the document and click "Open in Agent view" while it is still spawning.
			fireEvent.click(await el("[data-rail-domain='documents']"));
			await el("[data-companion-new]", firstRender);
			fireEvent.click(q("[data-companion-new]")!);
			const draftBox = await el("[data-companion-agent] [data-composer-textarea]", firstRender);
			fireEvent.change(draftBox, { target: { value: "Just started" } });
			fireEvent.click(await el("[data-companion-agent] [data-composer-send]"));
			const spawningEl = await el("[data-companion-agent] [data-agent-thread]", firstRender);
			const freshId = spawningEl.getAttribute("data-agent-thread")!;
			expect(freshId).not.toBe("ag-stops");
			expect(freshId).not.toBe("ag-walk");
			await waitFor(() => expect(finishSpawn).toBeTypeOf("function"));

			fireEvent.click(await el("[data-companion-expand]"));
			await waitFor(() => {
				expect(q(`[data-agent-thread="${freshId}"]`)).not.toBeNull();
				expect(q('[data-agent-thread="ag-walk"]')).toBeNull();
			});

			// Once spawn finishes, the brand-new thread stays active and its URL settles on its own id.
			await act(async () => {
				finishSpawn!();
				await settle(20);
			});
			await waitFor(() => {
				expect(q(`[data-agent-thread="${freshId}"]`)).not.toBeNull();
				expect(path()).toBe(`/workspace/n1/agent:${freshId}`);
			});
		} finally {
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});

	it("keeps an unsent draft open in Agents when switching to Code, Browser, or Desktop and back to Agent", async () => {
		const sameRepo = "/home/dev/repo";
		const agBound = makeAgent("ag-bound", { name: "", cwd: sameRepo });
		const { view, client } = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "Field desk",
			repoPath: sameRepo,
			capabilities: ["terminal", "files", "agent", DOCUMENTS_CAPABILITY],
			agents: [agBound],
			initialPath: "/workspace/n1/agent:ag-bound",
			routePattern: "/workspace/documents/:documentId",
			moreRoutes: ["/workspace/documents", "/workspace/:node?/:terminal?"],
			fetchOverride: (url) =>
				url.includes("/api/health")
					? jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "documents"] })
					: url.includes("/api/v1/documents")
						? jsonResponse(url.includes("doc_1") ? SUMMARY : { items: [SUMMARY] })
						: undefined,
		});
		try {
			await el('[data-agent-thread="ag-bound"]', firstRender);

			// Open an unsent new thread (draft) in Agents and type a draft message.
			fireEvent.click(await el("[data-new-rpc-agent]", firstRender));
			const draftBox = await el("[data-draft-thread] [data-composer-textarea]", firstRender);
			fireEvent.change(draftBox, { target: { value: "Unsent draft text" } });
			expect(q('[data-agent-thread="ag-bound"]')).toBeNull();

			// Switch to Code via shortcut and back to Agent via shortcut -> draft must remain open, not ag-bound.
			fireEvent.keyDown(window, { key: "F2", code: "F2", ctrlKey: true, shiftKey: true });
			await waitFor(() => expect(q("[data-draft-thread]")).toBeNull());
			fireEvent.keyDown(window, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true });
			await waitFor(() => {
				expect(q("[data-draft-thread]")).not.toBeNull();
				expect(q('[data-agent-thread="ag-bound"]')).toBeNull();
			});

			// Switch to Browser via shortcut and back to Agent via the rail -> draft must remain open.
			fireEvent.keyDown(window, { key: "F4", code: "F4", ctrlKey: true, shiftKey: true });
			await waitFor(() => expect(q("[data-draft-thread]")).toBeNull());
			fireEvent.click(await el("[data-rail-domain='agents']"));
			await waitFor(() => {
				expect(q("[data-draft-thread]")).not.toBeNull();
				expect(q('[data-agent-thread="ag-bound"]')).toBeNull();
			});

			// Switch to Desktop via shortcut and back to Agent via shortcut -> draft must remain open.
			fireEvent.keyDown(window, { key: "F5", code: "F5", ctrlKey: true, shiftKey: true });
			await waitFor(() => expect(q("[data-draft-thread]")).toBeNull());
			fireEvent.keyDown(window, { key: "F1", code: "F1", ctrlKey: true, shiftKey: true });
			await waitFor(() => {
				expect(q("[data-draft-thread]")).not.toBeNull();
				expect(q('[data-agent-thread="ag-bound"]')).toBeNull();
			});
		} finally {
			view.unmount();
			client.dispose();
			await act(() => settle(10));
		}
	});
});
