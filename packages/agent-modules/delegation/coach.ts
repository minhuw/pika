import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { swarmBoards, type SwarmBoard } from "./board.ts";

/** Context nudge threshold, idle/active-tool stall thresholds, and polling interval. */
export const COACH = { contextShare: 50, stallMs: 10 * 60_000, activeToolStallMs: 25 * 60_000, checkMs: 60_000 } as const;

const ENTRY = "swarm-coach";
const COORDINATOR = "coordinator";

export const contextText = (percent: number) =>
	`Swarm mode: your context is ${percent}% full. Delegate the remaining investigation and implementation to background agents and keep only their summaries.`;

interface StalledAgent { agentId: string; type: string; description: string; idleMs: number; activeTools?: readonly string[] }
interface BlockedCard { id: string; title: string; agent?: string; agentId?: string; note?: string }
interface Telemetry { phase: "started" | "updated" | "compacted" | "completed"; owner?: string; parentAgentId?: string; agentId: string; status: string; type: string; description: string; activeTools: string[]; parentSessionId?: string }
interface Tracked { telemetry: Telemetry; receivedAt: number; reported: boolean }
export interface CoachOptions { stallMs?: number; activeToolStallMs?: number; checkMs?: number; now?: () => number }

export const stallText = (agents: readonly StalledAgent[]) => {
	const hasTools = (a: StalledAgent) => (a.activeTools?.length ?? 0) > 0;
	const anyActive = agents.some(hasTools);
	const allActive = agents.every(hasTools);
	const list = agents.map(({ agentId, type, description, idleMs, activeTools }) => {
		const mins = Math.floor(idleMs / 60_000);
		const detail = activeTools?.length ? `running ${activeTools.join(", ")} for ${mins} min` : `idle ${mins} min`;
		return `${agentId} (${type}, "${description}", ${detail})`;
	}).join("; ");
	const subject = agents.length === 1 ? "a background agent has" : `${agents.length} background agents have`;
	const reason = !anyActive ? "run no tool and reported nothing for a while"
		: allActive ? "been stuck in a tool call with no telemetry for a while" : "stalled with no telemetry for a while";
	return `Swarm mode: ${subject} ${reason}: ${list}. `
		+ "Check each with get_subagent_result (pass verbose: true to inspect progress; do not pass wait: true), redirect it with steer_subagent, or drop its card on swarm_board to stop and relaunch it.";
};

export const blockedText = (cards: readonly BlockedCard[]) => {
	const list = cards.map(({ id, title, agent, agentId, note }) => {
		const who = [agent, agentId].filter(Boolean).join(" ");
		return `${id} (${who ? `${who}, ` : ""}"${title}")${note ? `: ${note}` : ""}`;
	}).join("; ");
	return `Swarm mode: ${cards.length === 1 ? "a subagent marked a board card" : `${cards.length} board cards were marked`} blocked: ${list}. `
		+ "Inspect the blocker, unblock or steer the subagent, or take over the card.";
};

/** Hidden `swarm-coach` messages while swarm mode is on: context nudges, stall wake-ups, and blocked-card alerts. */
export function registerCoach(pi: ExtensionAPI, isOn: (ctx: ExtensionContext) => boolean, options: CoachOptions = {}): void {
	const { stallMs = COACH.stallMs, activeToolStallMs = COACH.activeToolStallMs, checkMs = COACH.checkMs, now = Date.now } = options;
	let nudged = false;
	let current: ExtensionContext | undefined;
	const agents = new Map<string, Tracked>();
	const reportedBlocked = new Map<string, string>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const sessionIdOf = (ctx: ExtensionContext): string | undefined => { try { return ctx.sessionManager.getSessionId(); } catch { return undefined; } };
	const isActive = (ctx: ExtensionContext): boolean => { try { return isOn(ctx); } catch { return false; } };
	const stopTimer = () => { if (timer !== undefined) clearInterval(timer); timer = undefined; };
	const sendSteer = (content: string, triggerTurn?: boolean): boolean => {
		try {
			pi.sendMessage({ customType: ENTRY, content, display: false }, triggerTurn ? { deliverAs: "steer", triggerTurn: true } : { deliverAs: "steer" });
			return true;
		} catch { return false; }
	};

	function seedBlocked(ctx: ExtensionContext): void {
		reportedBlocked.clear();
		const sid = sessionIdOf(ctx);
		const board = sid ? swarmBoards().boards.get(sid) : undefined;
		for (const c of board?.cards ?? []) if (c.status === "blocked") reportedBlocked.set(c.id, c.note ?? "");
	}

	function onBoard(board: SwarmBoard): void {
		const ctx = current;
		if (!ctx || board.sessionId !== sessionIdOf(ctx)) return;
		const blockedIds = new Set(board.cards.filter((c) => c.status === "blocked").map((c) => c.id));
		for (const id of reportedBlocked.keys()) if (!blockedIds.has(id)) reportedBlocked.delete(id);
		if (!isActive(ctx)) return;
		const newlyBlocked = board.cards.filter(
			(c) => c.status === "blocked" && c.updatedBy !== COORDINATOR && reportedBlocked.get(c.id) !== (c.note ?? ""),
		);
		if (newlyBlocked.length > 0 && sendSteer(blockedText(newlyBlocked), true)) {
			for (const c of newlyBlocked) reportedBlocked.set(c.id, c.note ?? "");
		}
	}

	function check(): void {
		const ctx = current;
		if (!ctx || !isActive(ctx)) return;
		const at = now();
		const marked = [...agents.values()].filter(({ telemetry: t, receivedAt, reported }) =>
			!reported && t.status === "running" && at - receivedAt >= (t.activeTools.length > 0 ? activeToolStallMs : stallMs),
		);
		const stalled = marked.map(({ telemetry: t, receivedAt }) => ({
			agentId: t.agentId, type: t.type, description: t.description, idleMs: at - receivedAt,
			...(t.activeTools.length > 0 ? { activeTools: t.activeTools } : {}),
		}));
		if (stalled.length > 0 && sendSteer(stallText(stalled), true)) {
			for (const tracked of marked) tracked.reported = true;
		}
	}

	const resetContext = (ctx: ExtensionContext) => { nudged = false; current = ctx; seedBlocked(ctx); };
	pi.on("session_start", (_event, ctx) => { agents.clear(); stopTimer(); resetContext(ctx); swarmBoards().listeners.add(onBoard); });
	pi.on("session_tree", (_event, ctx) => resetContext(ctx));
	pi.on("session_compact", () => { nudged = false; });
	pi.on("session_shutdown", () => {
		current = undefined;
		agents.clear();
		reportedBlocked.clear();
		stopTimer();
		swarmBoards().listeners.delete(onBoard);
	});

	pi.events.on("subagents:telemetry", (data) => {
		const telemetry = data as Telemetry;
		const ctx = current;
		if (!ctx || telemetry.owner !== undefined || telemetry.parentAgentId !== undefined) return;
		const sid = sessionIdOf(ctx);
		if (!sid || (telemetry.parentSessionId !== undefined && telemetry.parentSessionId !== sid)) return;
		if (telemetry.phase === "completed") agents.delete(telemetry.agentId);
		else agents.set(telemetry.agentId, { telemetry, receivedAt: now(), reported: false });
		if (agents.size === 0) stopTimer();
		else if (timer === undefined) { timer = setInterval(check, checkMs); timer.unref?.(); }
	});

	pi.on("turn_end", (event, ctx) => {
		if (nudged || event.toolResults.length === 0 || ctx.isIdle()) return;
		const percent = ctx.getContextUsage()?.percent;
		if (percent == null || percent < COACH.contextShare || !isOn(ctx)) return;
		nudged = true;
		sendSteer(contextText(Math.floor(percent)));
	});
}
