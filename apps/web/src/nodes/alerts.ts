import { readLocal, writeLocal } from "../lib/storage";
import { agentLabel, type NodeView } from "./client";
import { type AgentInfo, sanitize } from "./contract";
import { agentRawSection, cutOffByRestart, isBotControlledAskOnly, ownerPendingRequests } from "./workspace/inbox";

export interface PaneAlert {
	node: string;
	/** Absent in the one alert for the many agents of a `restart`. */
	agentId?: string;
	restart?: string;
	kind: "waiting" | "done" | "failed" | "interrupted";
	title: string;
	body: string;
}

export interface PaneScreen {
	/** The threads on screen by their inbox key (`threadsOnScreen`). */
	shown: { has(key: string): boolean };
	/** False while the browser may not show notifications: an interruption then keeps its alert for later, the rest does not. */
	canAlert?: boolean;
}

const INTERRUPTIONS_KEY = "pika-interruptions-alerted";
const MAX_INTERRUPTIONS = 500;
/** From so many agents on, a restart gets one alert instead of one for each. */
const GROUP_FROM = 4;

/**
 * What alerted (interruptions by agent or restart, turns, questions) with its time, in the browser's storage: a page that opens later still
 * alerts, a reload does not alert again, and of several windows the first one does.
 */
class ToldEvents {
	#own = new Map<string, number>();

	/** True the first time `key` is told: a turn, a question, or a restart, whose agents have times of their own. */
	takeOnce(key: string, at: number): boolean {
		return !this.#own.has(key) && !this.#read().has(key) && this.take(key, at);
	}

	/** True the first time an interruption is told. */
	take(key: string, at: number): boolean {
		const stored = this.#read();
		if (Math.max(this.#own.get(key) ?? 0, stored.get(key) ?? 0) >= at) return false;
		this.#own.set(key, at);
		stored.set(key, at);
		const newest = [...stored].sort((a, b) => b[1] - a[1]).slice(0, MAX_INTERRUPTIONS);
		writeLocal(INTERRUPTIONS_KEY, JSON.stringify(Object.fromEntries(newest)));
		return true;
	}

	#read(): Map<string, number> {
		try {
			const raw: unknown = JSON.parse(readLocal(INTERRUPTIONS_KEY) ?? "{}");
			return new Map(Object.entries(raw ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === "number"));
		} catch {
			return new Map(); // Someone else's text in the storage; the next write replaces it.
		}
	}
}

const agentWaiting = (agent: AgentInfo): boolean =>
	ownerPendingRequests(agent).length > 0 || (agent.runState === "waiting_approval" && !isBotControlledAskOnly(agent));

function agentWaitingBody(agent: AgentInfo): string {
	const req = ownerPendingRequests(agent)[0];
	if (!req) return "Waiting for approval";
	return sanitize(req.title) || "Waiting for approval";
}

/**
 * Which managed agents just started waiting or just finished, for browser notifications. An agent alerts on the change
 * only, never for the state it had when the page first saw it, and never while its thread is on screen: what happens
 * then counts as told, also when the transcript is scrolled away from its end. Agents are remembered across
 * reconnects, so a change made while the channel was down still alerts once. An agent that a restart cut off alerts
 * once in this browser, also when the page first sees it like that. The node says how many agents the restart cut off,
 * so the first of many is enough for the one alert of all.
 */
export class PaneAlerts {
	#seenAgents = new Map<string, { waiting: boolean; running: boolean; turn?: number }>();
	#told = new ToldEvents();

	/** `unread` are the finished turns that the owner has not read, and `loaded` whether the server has told that. */
	update(nodes: readonly NodeView[], screen: PaneScreen, unread?: { has(key: string): boolean }, loaded = true): PaneAlert[] {
		const alerts: PaneAlert[] = [];
		for (const view of nodes) {
			for (const agent of view.agents ?? []) {
				if (agent.archived) continue;
				const key = `${view.info.id}\nagent:${agent.agentId}`;
				const onScreen = screen.shown.has(key);
				const now = { waiting: agentWaiting(agent), running: agent.runState === "running", turn: agent.completedTurn };
				const before = this.#seenAgents.get(key);
				const restart = cutOffByRestart(agent);
				const finished =
					before !== undefined &&
					(now.turn !== undefined && before.turn !== undefined
						? now.turn > before.turn
						: before.running && (agent.runState === "waiting_input" || agent.runState === "idle"));
				// Whether a turn is unread is known once the server has answered, and once the agent rests. Till then it is kept.
				const section = agentRawSection(agent);
				const undecided =
					finished &&
					!onScreen &&
					now.turn !== undefined &&
					unread !== undefined &&
					(!loaded || section === "working" || (section === "needs" && !restart));
				this.#seenAgents.set(key, undecided && before ? { ...now, turn: before.turn } : now);

				const base = {
					node: view.info.id,
					agentId: agent.agentId,
					title: agentLabel(agent, view.link.kind === "ready" ? view.link.welcome?.home : undefined),
				};
				if (finished && onScreen) {
					if (now.turn !== undefined) this.#told.takeOnce(`${key}\nturn:${now.turn}`, Date.now());
				} else if (
					finished &&
					!undecided &&
					screen.canAlert !== false &&
					(!unread || unread.has(key)) &&
					(now.turn === undefined || this.#told.takeOnce(`${key}\nturn:${now.turn}`, Date.now()))
				) {
					const failed = agent.failedTurn && agent.failedTurn.turn > (before?.turn ?? 0) ? agent.failedTurn : undefined;
					if (failed) {
						const why = failed.reason ? `. ${sanitize(failed.reason)}` : "";
						alerts.push({ ...base, kind: "failed", body: `Failed on ${view.info.name}${why}` });
					} else alerts.push({ ...base, kind: "done", body: `Finished on ${view.info.name}` });
				}
				if (before && now.waiting && !before.waiting && screen.canAlert !== false) {
					const ask = ownerPendingRequests(agent)[0]?.id;
					// On screen it has been seen, which counts as told.
					if ((ask === undefined || this.#told.takeOnce(`${key}\nask:${ask}`, Date.now())) && !onScreen)
						alerts.push({ ...base, kind: "waiting", body: agentWaitingBody(agent) });
				}
				if (!restart || (!onScreen && screen.canAlert === false)) continue;
				if (restart.restart && restart.restart.agents >= GROUP_FROM) {
					const { id, agents } = restart.restart;
					if (!onScreen && this.#told.takeOnce(`${view.info.id}\nrestart:${id}`, restart.at)) {
						const body = `${agents} agents were interrupted by a restart on ${view.info.name}`;
						alerts.push({ node: view.info.id, restart: id, kind: "interrupted", title: view.info.name, body });
					}
				} else if (this.#told.take(key, restart.at) && !onScreen) {
					const doing = restart.doing ? `: ${restart.doing}` : "";
					alerts.push({ ...base, kind: "interrupted", body: `Interrupted by a restart on ${view.info.name}${doing}` });
				}
			}
		}
		return alerts;
	}
}

/** Managed agents waiting for the user, on every node, by the rule of "Needs you" in the sidebar. */
export function paneCounts(nodes: readonly NodeView[]): { waiting: number } {
	let waitingCount = 0;
	for (const view of nodes) {
		for (const agent of view.agents ?? []) {
			if (agentRawSection(agent) === "needs") waitingCount++;
		}
	}
	return { waiting: waitingCount };
}

/** Total items waiting for the owner across local agents, Bots, and unified Cloud attention ("Needs you"). */
export function totalNeedsYouCount(localNeeds: number, botNeeds: number, openAttention: number): number {
	return localNeeds + Math.max(botNeeds, openAttention);
}

/**
 * The tab's title with the counts in front, so a background tab shows what needs looking at; with nothing to look at,
 * how many agents work (Orca's activity badge).
 */
export function countedTitle(base: string, counts: { waiting: number }, working = 0): string {
	if (counts.waiting) return `(${counts.waiting} waiting) ${base}`;
	return working ? `(${working} working) ${base}` : base;
}
