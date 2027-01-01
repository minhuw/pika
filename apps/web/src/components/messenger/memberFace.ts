/**
 * Builds what a face needs for a member of a room. An agent: the live one when a node has it, else one made of what relay
 * knows. A Bot: the same picture as in the Bots workspace.
 */
import { hashAgentId } from "../../lib/avatarPacks";
import type { NodesSnapshot } from "../../nodes/client/types";
import type { AgentInfo } from "../../nodes/contract";
import type { PeerState } from "./types";

export interface AgentMemberFace {
	agent: AgentInfo;
	node?: string;
	offline: boolean;
}
export interface BotMemberFace {
	bot: { botId: string; name: string; slot: number };
}
export type MemberFace = AgentMemberFace | BotMemberFace;

/** The agents of the connected nodes, by `sessionId`. */
export type LiveAgents = ReadonlyMap<string, { agent: AgentInfo; node: string }>;

export const NO_LIVE_AGENTS: LiveAgents = new Map();

export function liveAgentsOf(snapshot: NodesSnapshot): LiveAgents {
	const live = new Map<string, { agent: AgentInfo; node: string }>();
	for (const node of snapshot.nodes) {
		if (node.link.kind !== "ready") continue;
		for (const agent of node.agents ?? []) {
			if (live.has(agent.sessionId)) continue;
			const runState = node.agentThreads?.get(agent.agentId)?.runState ?? agent.runState;
			live.set(agent.sessionId, { agent: runState === agent.runState ? agent : { ...agent, runState }, node: node.info.id });
		}
	}
	return live;
}

function standIn(id: string, model: string | null | undefined, runState: AgentInfo["runState"]): AgentInfo {
	return {
		agentId: id,
		sessionId: id,
		rootSessionId: id,
		cwd: "/",
		runState,
		archived: false,
		pinned: false,
		generation: 0,
		leafId: null,
		pendingRequests: [],
		...(model ? { model } : {}),
	};
}

export function agentFace(
	session: { sessionId: string; model?: string; state?: PeerState },
	live: LiveAgents = NO_LIVE_AGENTS,
): AgentMemberFace {
	const known = live.get(session.sessionId);
	if (known) return { agent: known.agent, node: known.node, offline: false };
	return {
		agent: standIn(session.sessionId, session.model, session.state === "busy" ? "running" : "idle"),
		offline: session.state === "offline",
	};
}

/** `slot` is the tile of `botFaceSlots`. A deleted Bot has none, and keeps one of its id. */
export function botFace({ botId, name, slot }: { botId: string; name?: string; slot?: number }): BotMemberFace {
	return { bot: { botId, name: name || botId, slot: slot ?? hashAgentId(botId) } };
}
