import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Exact custom session entry type & follow-up message type parsed by Pika server
 * (`arena.rs` / `derive/session.rs` / `hidden.rs` / `read/redaction.rs`).
 *
 * DO NOT alter field names, `customType`, or `version: 1` without coordinating with Pika server/UI.
 */
export const ARENA_ENTRY_TYPE = "foreman-arena";
export const ARENA_READY_MESSAGE_TYPE = "foreman-arena-ready";

export const VERDICTS = ["A", "B", "tie", "neither", "inconclusive"] as const;
export const ADOPTIONS = ["A", "B", "both", "neither"] as const;

export type ArenaVerdict = (typeof VERDICTS)[number];
export type ArenaAdoption = (typeof ADOPTIONS)[number];
export type Sides<T> = { A: T; B: T };
export type Failure = "quota" | "timeout" | "cancelled" | "error";

export interface ArenaIdentity {
	provider: string;
	modelId: string;
	thinking?: string;
}

export interface ArenaWorkerRecord {
	sessionId?: string;
	durationMs?: number;
	tokens?: number;
	branch?: string;
	commit?: string;
	recoveryPath?: string;
	tree?: string;
	failure?: Failure;
}

export interface ArenaDispatchTransition {
	phase: "dispatch";
	description: string;
	category: string;
	baseSha: string;
	pairKey: string;
	reset: boolean;
	mapping: Sides<ArenaIdentity>;
	judge?: ArenaIdentity;
}

export type ArenaTransition =
	| ArenaDispatchTransition
	| { phase: "ready"; workers: Sides<ArenaWorkerRecord> }
	| { phase: "failed"; failure: Failure; workers: Sides<ArenaWorkerRecord> }
	| { phase: "verdict"; verdict: ArenaVerdict; reason: string; judge?: ArenaIdentity }
	| { phase: "adoption"; adopted: ArenaAdoption; repaired: boolean };

export type ArenaEntryData = { version: 1; matchId: string } & ArenaTransition;

/** Never serialize a model object, worker result, prompt, or report into the private journal. */
export function arenaJudge(ctx: ExtensionContext, pi?: ExtensionAPI): ArenaIdentity | undefined {
	const model = ctx.model;
	if (!model) return undefined;
	const thinking =
		(typeof pi?.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined) ??
		(ctx as { thinkingLevel?: string }).thinkingLevel;
	return {
		provider: model.provider,
		modelId: model.id,
		...(thinking !== undefined ? { thinking } : {}),
	};
}

/** Short task labels and the judge's own rationale are the only free text persisted in the journal. */
export function arenaSummary(text: string, max: number): string {
	if (
		/\b(?:bearer\s+|[\w-]{0,64}(?:authorization|password|token|api[_-]?key|secret)["' ]*[:=]|(?:sk-|gh[pousr]_|github_pat_)[\w-]{8})|:\/\/[^/\s]+@|-----BEGIN .*PRIVATE KEY/i.test(
			text,
		)
	) {
		return "[redacted]";
	}
	return text.trim().replace(/\s+/g, " ").slice(0, max);
}

export function recordArenaEvent(pi: ExtensionAPI, matchId: string, change: ArenaTransition): void {
	try {
		pi.appendEntry<ArenaEntryData>(ARENA_ENTRY_TYPE, { version: 1, matchId, ...change });
	} catch {
		throw new Error("Could not save the Arena match in this session.");
	}
}

export interface ArenaBranchHistory {
	matches: Map<string, { dispatch: ArenaDispatchTransition; last: ArenaTransition }>;
	used: string[];
	pending?: string;
}

/**
 * Replays only the current branch. Mirrors `services/pika/src/read/arena.rs`:
 * - A dispatch spends a pair even if a worker fails or the session closes.
 * - Only the currently pending ballot can transition from `ready` -> `verdict` or `failed`.
 */
export function arenaHistory(ctx: ExtensionContext): ArenaBranchHistory {
	const matches = new Map<string, { dispatch: ArenaDispatchTransition; last: ArenaTransition }>();
	const used: string[] = [];
	let pending: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== ARENA_ENTRY_TYPE) continue;
		const data = entry.data as ArenaEntryData | undefined;
		if (data?.version !== 1 || typeof data.matchId !== "string" || !data.matchId.trim()) continue;
		const { matchId } = data;
		const match = matches.get(matchId);
		if (data.phase === "dispatch" && !match && typeof data.pairKey === "string") {
			if (data.reset) used.length = 0;
			used.push(data.pairKey);
			matches.set(matchId, { dispatch: data, last: data });
			continue;
		}
		if (!match) continue;
		const from = match.last.phase;
		if (from === "dispatch" && (data.phase === "ready" || data.phase === "failed")) {
			if (data.phase === "ready") pending = matchId;
		} else if (from === "ready" && pending === matchId && (data.phase === "verdict" || data.phase === "failed")) {
			// A failed delivery closes the ballot; the dispatch still counts toward this pair cycle.
			pending = undefined;
		} else if (from !== "verdict" || data.phase !== "adoption") {
			continue;
		}
		match.last = data;
	}
	return { matches, used, ...(pending !== undefined ? { pending } : {}) };
}
