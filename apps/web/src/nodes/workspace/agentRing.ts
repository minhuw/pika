import type { AgentInfo } from "../contract";
import { cutOffByRestart, needKind, type Placement, type Section } from "./inbox";

/** The fourteen GPU-only rings of an agent face, in the canonical priority order (`ringOf`). */
export type AgentRing =
	| "approve"
	| "ask"
	| "cutoff"
	| "failed"
	| "quota"
	| "network"
	| "done"
	| "retry"
	| "delegate"
	| "stalled"
	| "edit"
	| "run"
	| "think"
	| "queued";

const liveKinds = (agent: AgentInfo): ReadonlySet<string> => {
	const recent = agent.telemetry?.recent;
	if (!recent || recent.length === 0) return new Set();
	return new Set(recent.filter((step) => step.live).map((step) => step.kind));
};

/**
 * The one priority rule that chooses an agent's ring (undefined = `rest`, no ring). Section wins over everything
 * else; within Working, an explicit queued state or a live tool phase wins over subagents, staleness, and thinking.
 */
export function ringOf(agent: AgentInfo, placement: Placement, section: Section = placement.section): AgentRing | undefined {
	if (section === "needs") {
		if (cutOffByRestart(agent)) return "cutoff";
		if (needKind(agent) === "permission") return "approve";
		return "ask";
	}
	if (section === "failed") {
		const kind = !agent.exited && agent.runState !== "interrupted" ? agent.failedTurn?.kind : undefined;
		if (kind === "quota") return "quota";
		if (kind === "network") return "network";
		return "failed";
	}
	if (section === "done") return "done";
	if (section === "quiet") return undefined;
	// Working.
	if (agent.runState === "queued") return "queued";
	const live = liveKinds(agent);
	if (live.has("retry")) return "retry";
	// An active own edit/run step wins over delegate; delegate shows while the parent waits on subagents.
	if (live.has("edit")) return "edit";
	if (live.has("run") || live.has("read") || live.has("web") || live.has("tool")) return "run";
	if ((agent.subagents ?? 0) > 0) return "delegate";
	if (placement.stale) return "stalled";
	return "think";
}

export const AGENT_RING_LABELS: Readonly<Record<AgentRing | "rest", string>> = {
	approve: "Needs approval",
	ask: "Has a question",
	cutoff: "Interrupted",
	failed: "Failed",
	quota: "Out of quota",
	network: "Provider not answering",
	done: "Done",
	retry: "Trying again",
	delegate: "Working with subagents",
	stalled: "No news for a while",
	edit: "Editing",
	run: "Running",
	think: "Working",
	queued: "Queued",
	rest: "Idle",
};
