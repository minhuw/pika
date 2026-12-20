import { agentLabel, type NodeView } from "./client";
import { sanitize, type AgentInfo } from "./contract";

export interface PaneAlert {
	node: string;
	agentId: string;
	kind: "waiting" | "done";
	title: string;
	body: string;
}

export interface PaneFocus {
	node?: string;
	agentId?: string;
	/** The page is visible (`document.visibilityState`). */
	visible: boolean;
}

const agentWaiting = (agent: AgentInfo): boolean => agent.runState === "waiting_approval" || agent.pendingRequests.length > 0;

function agentWaitingBody(agent: AgentInfo): string {
	const req = agent.pendingRequests[0];
	if (!req) return "Waiting for approval";
	return sanitize(req.title) || "Waiting for approval";
}

/**
 * Which managed agents just started waiting or just finished, for browser notifications. An agent alerts on the change
 * only, never for the state it had when the page first saw it, and never while it is the agent on screen in a visible
 * page. Agents are remembered across reconnects, so a change made while the channel was down still alerts once.
 */
export class PaneAlerts {
	#seenAgents = new Map<string, { waiting: boolean; running: boolean }>();

	update(nodes: readonly NodeView[], focus: PaneFocus): PaneAlert[] {
		const alerts: PaneAlert[] = [];
		for (const view of nodes) {
			for (const agent of view.agents ?? []) {
				if (agent.archived) continue;
				const key = `${view.info.id}\nagent:${agent.agentId}`;
				const now = { waiting: agentWaiting(agent), running: agent.runState === "running" };
				const before = this.#seenAgents.get(key);
				this.#seenAgents.set(key, now);
				if (!before) continue;
				const onScreen = focus.visible && focus.node === view.info.id && focus.agentId === agent.agentId;
				if (onScreen) continue;
				const base = { node: view.info.id, agentId: agent.agentId, title: agentLabel(agent) };
				if (now.waiting && !before.waiting) {
					alerts.push({ ...base, kind: "waiting", body: agentWaitingBody(agent) });
				} else if (before.running && (agent.runState === "waiting_input" || agent.runState === "idle")) {
					alerts.push({ ...base, kind: "done", body: `Finished on ${view.info.name}` });
				}
			}
		}
		return alerts;
	}
}

/** Managed agents waiting for the user, on every node. */
export function paneCounts(nodes: readonly NodeView[]): { waiting: number } {
	let waitingCount = 0;
	for (const view of nodes) {
		for (const agent of view.agents ?? []) {
			if (agentWaiting(agent)) waitingCount++;
		}
	}
	return { waiting: waitingCount };
}

/**
 * The tab's title with the counts in front, so a background tab shows what needs looking at; with nothing to look at,
 * how many agents work (Orca's activity badge).
 */
export function countedTitle(base: string, counts: { waiting: number }, working = 0): string {
	if (counts.waiting) return `(${counts.waiting} waiting) ${base}`;
	return working ? `(${working} working) ${base}` : base;
}
