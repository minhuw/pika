/**
 * Links in Cloud Conversations and Bot chats: an Agent with its sign and live state, and a Cloud document through
 * the existing DocumentLink. Everywhere else these links stay their words.
 */
import { createContext, type ReactNode, useContext } from "react";
import { AgentFace } from "../components/AgentFace";
import { DocumentLink, DocumentPlacesContext } from "../components/DocumentEmbed";
import { agentLabel, type NodeView } from "../nodes/client";
import type { AgentInfo } from "../nodes/contract";
import { NODE_STATE_LABELS, type NodeLinkState, nodeLinkState } from "../nodes/workspace/inbox";
import { agentMark, markLabel } from "../nodes/workspace/status";
import type { Reference } from "./links";

export interface LiveAgentRef {
	agent: AgentInfo;
	node?: string;
	state?: NodeLinkState;
}

/** What a transcript gives its answer: the Agents this client knows, and how to open one. */
export interface LiveLinks {
	agent?: (id: string) => LiveAgentRef | undefined;
	openAgent?: (id: string) => void;
}

/** True in Cloud Conversations and Bot chats only; everywhere else a rich link stays its words. */
export const LiveLinksEnabledContext = createContext(false);
/** True while the message that holds a link is still streaming: nothing in it may be clicked yet. */
export const LiveStreamingContext = createContext(false);
export const LiveLinksContext = createContext<LiveLinks | undefined>(undefined);

/** Every Agent of every node that lists its agents, with its live state and whether its machine is online. */
export function liveAgentsFromNodes(nodes: readonly NodeView[]): Map<string, LiveAgentRef> {
	const agents = new Map<string, LiveAgentRef>();
	const own = new Set<string>();
	const roots: { key: string; ref: LiveAgentRef }[] = [];
	for (const view of nodes) {
		if (!view.agents) continue;
		const state = nodeLinkState(view);
		for (const agent of view.agents) {
			if (agent.archived) continue;
			const ref = { agent, node: view.info.id, state };
			for (const key of [agent.agentId, agent.sessionId]) {
				if (!key) continue;
				own.add(key);
				agents.set(key, ref);
			}
			if (agent.rootSessionId) roots.push({ key: agent.rootSessionId, ref });
		}
	}
	for (const { key, ref } of roots) if (!own.has(key)) agents.set(key, ref);
	return agents;
}

/** Opens an Agent linked in an answer through the workspace's own mode switch, as Bot Home does. */
export function openLiveAgent(
	agents: ReadonlyMap<string, LiveAgentRef>,
	select: (mode: "agent", target: { node: string; agentId: string }) => void,
	agentId: string,
): boolean {
	const found = agents.get(agentId);
	if (!found?.node) return false;
	select("agent", { node: found.node, agentId: found.agent.agentId });
	return true;
}

const wordsOf = (children: ReactNode): string | undefined =>
	typeof children === "string"
		? children
		: Array.isArray(children) && children.every((part) => typeof part === "string")
			? children.join("")
			: undefined;

function AgentReference({ reference, streaming, children }: { reference: Reference; streaming: boolean; children: ReactNode }) {
	const links = useContext(LiveLinksContext);
	const known = links?.openAgent ? links.agent?.(reference.id) : undefined;
	if (!known || !links) return <>{children}</>;
	if (streaming) {
		return (
			<>
				<span className="mr-1 inline-block size-4 align-middle" aria-hidden="true" />
				{children}
			</>
		);
	}
	const nodeState = known.state ?? "online";
	const offline = nodeState !== "online";
	const mark = offline ? "idle" : agentMark(known.agent);
	const state = offline ? NODE_STATE_LABELS[nodeState] : markLabel(mark);
	const name = agentLabel(known.agent);
	const words = wordsOf(children);
	return (
		// biome-ignore lint/a11y/useValidAnchor: an app link handled by the transcript's onClick; href keeps it a link for keyboard and screen readers.
		<a
			href="#open"
			data-app-link=""
			data-live-link="agent"
			data-reference={reference.id}
			data-pane-mark={mark}
			data-agent-state={state}
			title={`${name} · ${state}`}
			onClick={(event) => {
				event.preventDefault();
				links.openAgent?.(reference.id);
			}}
			onAuxClick={(event) => event.preventDefault()}
		>
			<AgentFace agent={known.agent} node={known.node} dim={16} offline={offline} className="mr-1 align-middle" />
			{children}
			<span className="sr-only select-none"> — {state}</span>
			{words && words !== name && <span className="sr-only select-none"> ({name})</span>}
		</a>
	);
}

function DocumentReference({ reference, streaming, children }: { reference: Reference; streaming: boolean; children: ReactNode }) {
	const places = useContext(DocumentPlacesContext);
	if (!places) return <>{children}</>;
	if (streaming) {
		return (
			<>
				<span className="mr-1 inline-block size-3.5 align-[-2px]" aria-hidden="true" />
				{children}
			</>
		);
	}
	return <DocumentLink id={reference.id}>{children}</DocumentLink>;
}

/** A link to an Agent or a Cloud document in a sentence. Unknown ids stay plain words; while streaming nothing is a link. */
export function LiveReferenceLink({ reference, children }: { reference: Reference; children: ReactNode }) {
	const enabled = useContext(LiveLinksEnabledContext);
	const streaming = useContext(LiveStreamingContext);
	if (!enabled) return <>{children}</>;
	return reference.kind === "agent" ? (
		<AgentReference reference={reference} streaming={streaming}>
			{children}
		</AgentReference>
	) : (
		<DocumentReference reference={reference} streaming={streaming}>
			{children}
		</DocumentReference>
	);
}
