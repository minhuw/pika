import type { AgentRef } from "@pika/documents";
import { DOCUMENTS_CAPABILITY, LATEX_CAPABILITY, LATEX_FOLDER_CAPABILITY } from "@pika/protocol";
import { useCallback, useMemo, useState } from "react";
import { type CloudConversationsController, cloudConversationTitle } from "../../cloud/useCloudConversations";
import type {
	DocumentAgents,
	DocumentAgentTarget,
	DocumentMachine,
	DocumentMachines,
	DocumentNewAgentOption,
	MissingDocumentAccess,
	NodeUpdateRequired,
} from "../../documents/host";
import type { CloudConversationStatus } from "../../lib/cloud";
import { isPhoneViewport } from "../../lib/phone";
import type { NodeChannel } from "../../nodes/channel";
import type { NodesClient, NodesSnapshot, NodeView } from "../../nodes/client";
import { agentLabel, isConversationAgent } from "../../nodes/client";
import { sanitize } from "../../nodes/contract";
import { agentMark, type PaneMark } from "../../nodes/workspace/status";
import { fillActiveChatComposer, focusActiveChatComposer } from "../../nodes/workspace/surfaceContext";
import { errorMessage } from "./store";
import type { useSurfaceModes } from "./useSurfaceModes";
import { useWorkspaceShell } from "./WorkspaceContext";

const targetId = (node: string, agentId: string): string => `${node}:${agentId}`;

const CONVERSATION_MARKS: Record<CloudConversationStatus, PaneMark> = {
	idle: "idle",
	running: "working",
	queued: "working",
	paused: "waiting",
	interrupted: "waiting",
	error: "error",
};

/** The Cloud Conversations that can take a message. One that used outside tools is refused private documents by the server. */
function conversationTargets(cloud: Pick<CloudConversationsController, "enabled" | "conversations">): DocumentAgentTarget[] {
	if (!cloud.enabled) return [];
	return cloud.conversations
		.filter((item) => !item.archived && item.lifecycleState === "active")
		.map((item) => {
			const label = sanitize(cloudConversationTitle(item));
			const disabledReason = item.dataAccessMode === "external_tools" ? "Used web search or MCP, so it cannot read documents" : undefined;
			return {
				id: `conversation:${item.id}`,
				label,
				detail: disabledReason ?? "Cloud Conversation",
				mark: CONVERSATION_MARKS[item.status],
				ref: { sessionId: item.sessionId, conversationId: item.id, name: label },
				...(disabledReason ? { disabledReason } : {}),
			};
		});
}

/**
 * The agents a document's owner may send comments to: the sessions of every connected node, and the Cloud Conversations.
 * Only the node sessions, `dockable`, can also be docked beside the document.
 */
export function useDocumentAgents(params: {
	client: NodesClient | null;
	cloud: Pick<CloudConversationsController, "enabled" | "conversations" | "listError" | "refreshList">;
	snapshot: NodesSnapshot;
	surfaces: ReturnType<typeof useSurfaceModes>;
	activeNodeId: string | undefined;
	activeAgentId: string | undefined;
	onSelect: (node: string, agentId: string) => void;
	/** Lets the agents of a node use documents. The client then gets the changed node list by itself. */
	onAllowNode: (node: string) => Promise<void>;
}): DocumentAgents & { dockable: readonly DocumentAgentTarget[] } {
	const { client, cloud, snapshot, surfaces, activeNodeId, activeAgentId, onSelect, onAllowNode } = params;
	const shell = useWorkspaceShell();

	const hasDocumentTools = useCallback(
		(view: NodeView): boolean => {
			if (view.link.kind !== "ready") return false;
			if (client) return client.capabilities(view.info.id).has(DOCUMENTS_CAPABILITY);
			return Boolean(view.capabilities?.has(DOCUMENTS_CAPABILITY) || view.link.welcome?.capabilities.includes(DOCUMENTS_CAPABILITY));
		},
		[client],
	);

	const openNodeSettings = useCallback(
		(nodeId: string) => {
			shell.openClientSettings("nodes", nodeId);
		},
		[shell],
	);

	const updateRequired = useCallback(
		(agent: AgentRef): NodeUpdateRequired | undefined => {
			if (agent.conversationId || !agent.nodeId) return undefined;
			const view = snapshot.nodes.find((item) => item.info.id === agent.nodeId);
			if (!view || view.link.kind !== "ready" || hasDocumentTools(view)) return undefined;
			return { nodeId: view.info.id, nodeName: view.info.name, openSettings: () => openNodeSettings(view.info.id) };
		},
		[hasDocumentTools, openNodeSettings, snapshot],
	);

	const missingAccess = useCallback(
		(agent: AgentRef): MissingDocumentAccess | undefined => {
			if (agent.conversationId || !agent.nodeId) return undefined;
			const node = agent.nodeId;
			const view = snapshot.nodes.find((item) => item.info.id === node);
			if (!view) return undefined;
			// Updating pika-node takes precedence over allowing document access on a connected node without document tools.
			if (view.link.kind === "ready" && !hasDocumentTools(view)) return undefined;
			// Only a clear "no" counts: an older server says nothing, and a removed node cannot be allowed anything.
			return view.info.documentAccess === false ? { nodeName: view.info.name, allow: () => onAllowNode(node) } : undefined;
		},
		[hasDocumentTools, onAllowNode, snapshot],
	);

	const dockable = useMemo(() => {
		const out: DocumentAgentTarget[] = [];
		for (const view of snapshot.nodes) {
			if (view.link.kind !== "ready") continue;
			const nodeName = sanitize(view.info.name);
			const update: NodeUpdateRequired | undefined = hasDocumentTools(view)
				? undefined
				: { nodeId: view.info.id, nodeName: view.info.name, openSettings: () => openNodeSettings(view.info.id) };
			const welcomeHome = (view.link as { welcome?: { home?: string } }).welcome?.home;
			for (const agent of view.agents ?? []) {
				// An agent still starting has no session a comment could be sent to.
				if (agent.archived || isConversationAgent(agent) || client?.isSpawningAgent(view.info.id, agent.agentId)) continue;
				const label = agentLabel(agent, welcomeHome);
				const ref: AgentRef = { sessionId: agent.sessionId, name: label, nodeId: view.info.id, agentId: agent.agentId };
				const missing = update ? undefined : missingAccess(ref);
				out.push({
					id: targetId(view.info.id, agent.agentId),
					label,
					detail: nodeName,
					mark: agentMark({ ...agent, runState: view.agentThreads?.get(agent.agentId)?.runState ?? agent.runState }),
					ref,
					...(update
						? {
								disabledReason: `Update pika-node on ${nodeName} to use documents`,
								updateRequired: update,
							}
						: {}),
					...(missing ? { missingAccess: missing } : {}),
				});
			}
		}
		return out;
	}, [client, hasDocumentTools, missingAccess, openNodeSettings, snapshot]);
	const { enabled, conversations } = cloud;
	const targets = useMemo(() => [...dockable, ...conversationTargets({ enabled, conversations })], [dockable, enabled, conversations]);

	const newAgentMachines = useMemo((): readonly DocumentNewAgentOption[] => {
		if (!client) return [];
		const eligible: DocumentNewAgentOption[] = [];
		for (const view of snapshot.nodes) {
			if (view.link.kind !== "ready") continue;
			if (view.info.documentAccess === false) continue;
			// An agent of an older node has no document tools and could not answer.
			if (!client.capabilities(view.info.id).has("agent") || !hasDocumentTools(view)) continue;
			const nodeId = view.info.id;
			const name = sanitize(view.info.name);
			const welcomeHome = (view.link as { welcome?: { home?: string } }).welcome?.home;
			const cwd = welcomeHome || view.checkouts?.[0]?.path || "/";
			eligible.push({
				nodeId,
				name,
				start: async () => {
					const created = await client.spawnAgent(nodeId, { profile: { kind: "coding", cwd } });
					onSelect(nodeId, created.agentId);
					return {
						sessionId: created.sessionId,
						name: agentLabel(created, welcomeHome),
						nodeId,
						agentId: created.agentId,
					};
				},
			});
		}
		if (activeNodeId) {
			eligible.sort((a, b) => (a.nodeId === activeNodeId ? -1 : b.nodeId === activeNodeId ? 1 : 0));
		}
		return eligible;
	}, [activeNodeId, client, hasDocumentTools, onSelect, snapshot]);

	return {
		targets,
		dockable,
		newAgentMachines,
		...(cloud.enabled && cloud.listError
			? { conversationsFailed: { error: errorMessage(cloud.listError), retry: cloud.refreshList } }
			: {}),
		missingAccess,
		updateRequired,
		activeId: activeNodeId && activeAgentId ? targetId(activeNodeId, activeAgentId) : undefined,
		select: (id) => {
			const target = targets.find((item) => item.id === id);
			if (target?.ref.conversationId) return;
			if (!target?.ref.nodeId || !target.ref.agentId) throw new Error(`No such agent session: ${id}`);
			onSelect(target.ref.nodeId, target.ref.agentId);
		},
		track: surfaces.setDocumentSelection,
		ask: (chip, prompt) => {
			if (chip) surfaces.pinSurfaceChip(chip);
			else if (isPhoneViewport()) shell.setPhoneSheet("agent");
			else shell.setLayout({ companionOpen: true });
			if (prompt) fillActiveChatComposer(prompt);
			else focusActiveChatComposer();
		},
	};
}

/** One node as the documents see it. Its channel tells a node that connected again from one that stayed. */
interface ConnectedNode {
	id: string;
	name: string;
	canCompileLatex: boolean;
	canCompileLatexFolder: boolean;
	channel: NodeChannel;
}
interface Connected {
	nodes: readonly ConnectedNode[];
	preferredId: string | undefined;
}

const sameConnected = (a: Connected, b: Connected): boolean =>
	a.preferredId === b.preferredId &&
	a.nodes.length === b.nodes.length &&
	a.nodes.every((node, i) => {
		const other = b.nodes[i]!;
		return (
			node.id === other.id &&
			node.name === other.name &&
			node.canCompileLatex === other.canCompileLatex &&
			node.canCompileLatexFolder === other.canCompileLatexFolder &&
			node.channel === other.channel
		);
	});

/** One object per connection, so that a document can tell whether its machine is still the same. */
const machinesOf = new WeakMap<NodeChannel, DocumentMachine>();

/** The connected nodes, for documents that are compiled there. The same object until one of them changes. */
export function useDocumentMachines(
	client: Pick<NodesClient, "channel" | "capabilities"> | null,
	snapshot: NodesSnapshot,
	preferredId: string | undefined,
): DocumentMachines {
	// The snapshot is new with every word an agent writes, and a mode must not start over each time.
	const now: Connected = {
		preferredId,
		nodes: snapshot.nodes.flatMap(({ info }) => {
			const channel = client?.channel(info.id);
			if (!client || !channel) return [];
			const capabilities = client.capabilities(info.id);
			return [
				{
					id: info.id,
					name: sanitize(info.name),
					canCompileLatex: capabilities.has(LATEX_CAPABILITY),
					canCompileLatexFolder: capabilities.has(LATEX_FOLDER_CAPABILITY),
					channel,
				},
			];
		}),
	};
	const [kept, setKept] = useState(now);
	const changed = !sameConnected(kept, now);
	if (changed) setKept(now);
	const connected = changed ? now : kept;
	return useMemo(
		() => ({
			list: connected.nodes.map(({ id, name, canCompileLatex, canCompileLatexFolder }) => ({
				id,
				name,
				canCompileLatex,
				...(canCompileLatexFolder ? { canCompileLatexFolder: true } : {}),
			})),
			...(connected.preferredId ? { preferredId: connected.preferredId } : {}),
			connect: (id): DocumentMachine | undefined => {
				const node = connected.nodes.find((item) => item.id === id);
				if (!node || node.channel.state.kind !== "ready") return undefined;
				const { name, channel } = node;
				const known = machinesOf.get(channel);
				if (known) return known;
				const machine: DocumentMachine = {
					id,
					name,
					request: (type, params) => channel.request(type, params),
					onProgress: (listener) => channel.onEvent((event) => event.type === "latex.progress" && listener(event)),
				};
				machinesOf.set(channel, machine);
				return machine;
			},
		}),
		[connected],
	);
}
