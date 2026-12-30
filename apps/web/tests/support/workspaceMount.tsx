import { waitFor } from "@testing-library/react";
import { useMemo, useRef, useState } from "react";
import { Route, Routes, useLocation } from "react-router";
import type { WorkspaceSummary } from "../../src/lib/types";
import { NodesClient, type NodeView } from "../../src/nodes/client";
import type { Checkout } from "../../src/nodes/contract";
import type { PageCommands } from "../../src/nodes/keys";
import { AgentRail, type RailOps, railAgents, useInbox } from "../../src/nodes/workspace/AgentRail";
import type { UnreadTurn } from "../../src/nodes/workspace/inbox";
import { placeOfTerminal, placeWords, type RailNode } from "../../src/nodes/workspace/places";
import { NodesClientFactory, WorkspacePage } from "../../src/pages/Workspace";
import { gitCheckout } from "./checkouts";
import { FakeNode, socketTo } from "./fakeNode";
import { renderWithApi } from "./render";
import { DEFAULT_HOME, type FakeNodeRpcOptions, jsonResponse, pinFakeNode, wireFakeNodeRpc } from "./workspace";

export function LocationProbe() {
	const loc = useLocation();
	return (
		<output data-location-path={loc.pathname} data-testid="loc">
			{loc.pathname}
			{loc.search}
		</output>
	);
}

export function defaultWorkspaceFetch(
	override?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const custom = await override?.(url, init);
		if (custom) return custom;
		if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes"] });
		if (url.includes("/api/v1/bots")) return jsonResponse({ bots: [] });
		if (url.includes("/api/v1/workspace/project-keys")) return jsonResponse({ keys: [] });
		if (url.includes("/api/v1/workspace/projects") || url.includes("/api/v1/workspaces") || url.includes("/api/v1/agents")) {
			return jsonResponse({ items: [] });
		}
		return jsonResponse({});
	}) as typeof fetch;
}

export interface MountWorkspacePageOptions extends FakeNodeRpcOptions {
	nodeId?: string;
	nodeName?: string;
	repoPath?: string;
	repoLetter?: string;
	repoOptions?: Partial<Checkout>;
	initialPath?: string;
	routePattern?: string;
	/** Further addresses that show the page, as the app has them for Documents. */
	moreRoutes?: readonly string[];
	waitForCatalog?: boolean;
	fetch?: typeof fetch;
	fetchOverride?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;
}

export async function mountWorkspacePage(options: MountWorkspacePageOptions = {}) {
	const nodeId = options.nodeId ?? "n1";
	const nodeName = options.nodeName ?? "mac";
	const home = options.home ?? DEFAULT_HOME;
	const repoPath = options.repoPath ?? `${home}/repo`;
	const fake = await FakeNode.create(nodeId);
	const repo = gitCheckout(options.repoLetter ?? "a", repoPath, options.repoOptions);
	const checkouts = options.checkouts ?? [repo];
	const agents = [...(options.agents ?? [])];
	const wired = wireFakeNodeRpc(fake, { ...options, home, checkouts, agents });
	const { store } = await pinFakeNode(fake, nodeName);

	let client!: NodesClient;
	const factory = (opts: ConstructorParameters<typeof NodesClient>[0]) => {
		client = new NodesClient({ ...opts, store, socket: { create: socketTo(fake, nodeName) } });
		return client;
	};

	const view = renderWithApi(
		<NodesClientFactory.Provider value={factory}>
			<LocationProbe />
			<Routes>
				<Route path={options.routePattern ?? "/workspace/:node?/:terminal?"} element={<WorkspacePage />} />
				{options.moreRoutes?.map((path) => (
					<Route key={path} path={path} element={<WorkspacePage />} />
				))}
			</Routes>
		</NodesClientFactory.Provider>,
		options.fetch ?? defaultWorkspaceFetch(options.fetchOverride),
		options.initialPath ?? `/workspace/${nodeId}`,
	);

	if (options.waitForCatalog) {
		await waitFor(
			() => {
				if (wired.getCatalogCalls() < 1) throw new Error("waiting for catalog");
			},
			{ timeout: 5_000 },
		);
	}
	await waitFor(
		() => {
			const nv = client.getSnapshot().nodes.find((n) => n.info.id === nodeId);
			if (nv?.link.kind !== "ready" || !nv.agentsListed) throw new Error("waiting for ready node");
		},
		{ timeout: 5_000 },
	);

	return { fake, repo, client, store, view, ...wired };
}

export type RailOpCalls = Record<string, unknown[][]>;

export function makeRailOps(calls: RailOpCalls, capabilities: readonly string[]): RailOps {
	const rec =
		(name: string) =>
		(...args: unknown[]) => {
			(calls[name] ??= []).push(args);
		};
	return {
		can: (_node, capability) => capabilities.includes(capability),
		connected: () => true,
		fingerprint: () => "f".repeat(64),
		newTerminal: rec("newTerminal"),
		newRpcAgent: rec("newRpcAgent"),
		addCheckout: rec("addCheckout"),
		newWorktree: rec("newWorktree"),
		revealPlace: rec("revealPlace"),
		renameProject: rec("renameProject"),
		setCollapsed: rec("setCollapsed"),
		renameCheckout: rec("renameCheckout"),
		checkoutSettings: rec("checkoutSettings"),
		keepCheckout: rec("keepCheckout"),
		hideCheckout: rec("hideCheckout"),
		removeProject: rec("removeProject"),
		removeWorktree: rec("removeWorktree"),
		repair: rec("repair"),
	};
}

export interface RailHarnessProps {
	nodes: NodeView[];
	railNodeOf: (nodeId: string) => RailNode | undefined;
	home?: string;
	selected?: string;
	/** Keys of unread rows; a map also says how the turn ended. */
	unreadKeys?: ReadonlySet<string> | ReadonlyMap<string, UnreadTurn>;
	currentNode?: string;
	currentPlace?: string;
	darwinDesktop?: boolean;
	ops?: RailOps;
	workspaces?: WorkspaceSummary[];
	overrides?: ReadonlyMap<string, string | null>;
	commandsRef?: React.RefObject<PageCommands>;
	wrapper?: "workspace" | "aside";
	onAgent?: (key: string) => void;
	onNode?: (nodeId: string) => void;
	onPlace?: (nodeId: string, place: string) => void;
	canClosePane?: (key: string) => boolean;
	onClosePane?: (key: string) => void;
	onKill?: (key: string) => void;
	onNewThread?: () => void;
	canNewThread?: boolean;
	onAddNode?: () => void;
	onManageNodes?: () => void;
	onOpenChatroom?: (ws: WorkspaceSummary) => void;
	onAssignWorkspace?: (nodeId: string, agentId: string, workspaceId: string | null) => void;
	onCreateWorkspace?: () => void;
	onRenameWorkspace?: (ws: WorkspaceSummary) => void;
	onDeleteWorkspace?: (ws: WorkspaceSummary) => void;
}

export function RailHarness({
	nodes,
	railNodeOf,
	home = DEFAULT_HOME,
	selected,
	unreadKeys,
	currentNode,
	currentPlace,
	darwinDesktop,
	ops,
	workspaces,
	overrides,
	commandsRef,
	wrapper = "workspace",
	onAgent = () => {},
	onNode = () => {},
	onPlace = () => {},
	canClosePane = () => false,
	onClosePane = () => {},
	onKill = () => {},
	onNewThread,
	canNewThread,
	onAddNode,
	onManageNodes,
	onOpenChatroom,
	onAssignWorkspace,
	onCreateWorkspace,
	onRenameWorkspace,
	onDeleteWorkspace,
}: RailHarnessProps) {
	const [hovering, setHovering] = useState(false);
	const fallbackCommands = useRef<PageCommands>({});
	const agents = useMemo(
		() =>
			railAgents(
				nodes,
				(nodeId, item) => placeOfTerminal(railNodeOf(nodeId)?.places ?? new Map(), item),
				(nodeId, place) => placeWords(railNodeOf(nodeId)?.places.get(place)),
			).map((item) =>
				unreadKeys?.has(item.key) ? { ...item, unread: "get" in unreadKeys ? unreadKeys.get(item.key)! : ("finished" as const) } : item,
			),
		[nodes, railNodeOf, unreadKeys],
	);
	const map = useMemo(() => new Map(agents.map((item) => [item.key, item])), [agents]);
	const inbox = useInbox(agents, selected, hovering);
	const railEl = (
		<AgentRail
			nodes={nodes}
			agents={map}
			inbox={inbox}
			railNodeOf={railNodeOf}
			homeOf={() => home}
			onHover={setHovering}
			onAgent={onAgent}
			onNode={onNode}
			onPlace={onPlace}
			canClosePane={canClosePane}
			onClosePane={onClosePane}
			onKill={onKill}
			{...(selected ? { selected } : {})}
			{...(currentNode ? { currentNode } : {})}
			{...(currentPlace ? { currentPlace } : {})}
			{...(darwinDesktop !== undefined ? { darwinDesktop } : {})}
			{...(ops ? { ops } : {})}
			{...(workspaces ? { workspaces } : {})}
			{...(overrides ? { agentWorkspaceOverrides: overrides } : {})}
			{...(commandsRef ? { commands: commandsRef } : wrapper === "aside" ? { commands: fallbackCommands } : {})}
			{...(onNewThread ? { onNewThread } : {})}
			{...(canNewThread !== undefined ? { canNewThread } : {})}
			{...(onAddNode ? { onAddNode } : {})}
			{...(onManageNodes ? { onManageNodes } : {})}
			{...(onOpenChatroom ? { onOpenWorkspaceChatroom: onOpenChatroom } : {})}
			{...(onAssignWorkspace ? { onAssignAgentWorkspace: onAssignWorkspace } : {})}
			{...(onCreateWorkspace ? { onCreateWorkspace } : {})}
			{...(onRenameWorkspace ? { onRenameWorkspace } : {})}
			{...(onDeleteWorkspace ? { onDeleteWorkspace } : {})}
		/>
	);
	return wrapper === "aside" ? <aside data-agent-list="">{railEl}</aside> : <div data-workspace="">{railEl}</div>;
}
