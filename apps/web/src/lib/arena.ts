// What the Arena page shows of a match: the wire shape, checked, and stripped of whatever its phase must not reveal.
import { bareModel } from "./model";
import type { ArenaAdoption, ArenaCandidate, ArenaFailure, ArenaIdentity, ArenaPhase, ArenaRanking, ArenaVerdict } from "./types";

export const ARENA_PHASES: readonly ArenaPhase[] = ["dispatch", "ready", "failed", "verdict", "adoption"];

export type ArenaSide = "A" | "B";

const FAILURES: readonly ArenaFailure[] = ["quota", "timeout", "cancelled", "error"];
const VERDICTS: readonly ArenaVerdict[] = ["A", "B", "tie", "neither", "inconclusive"];
const ADOPTIONS: readonly ArenaAdoption[] = ["A", "B", "both", "neither"];

/**
 * A match as the page shows it. A phase this client does not know reads as `unknown`, which shows as little as a
 * pending one: only a match that has reached its verdict reveals anything about who took part.
 */
export interface ArenaView {
	matchId: string;
	sessionId?: string;
	project: string | null;
	startedAt?: string;
	description: string;
	category: string;
	phase: ArenaPhase | "unknown";
	judge?: ArenaIdentity;
	workers?: Partial<Record<ArenaSide, ArenaCandidate>>;
	failure?: ArenaFailure;
	verdict?: ArenaVerdict;
	reason?: string;
	adopted?: ArenaAdoption;
	repaired?: boolean;
}

export interface ArenaPageView {
	items: ArenaView[];
	rankings?: ArenaRanking[];
	nextCursor: string | null;
	/** Entries that carry no usable match id; the page says how many it left out. */
	unreadable: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-blank string, as sent. */
function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function count(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
	return typeof value === "string" && allowed.includes(value as T) ? (value as T) : undefined;
}

function identity(value: unknown): ArenaIdentity | undefined {
	if (!isRecord(value)) return undefined;
	const provider = text(value.provider);
	const modelId = text(value.modelId);
	if (!provider || !modelId) return undefined;
	const thinking = text(value.thinking);
	return { provider, modelId, ...(thinking ? { thinking } : {}) };
}

function candidate(value: unknown): ArenaCandidate | undefined {
	const base = identity(value);
	if (!base || !isRecord(value)) return undefined;
	const durationMs = count(value.durationMs);
	const tokens = count(value.tokens);
	const sessionId = text(value.sessionId);
	const commit = text(value.commit);
	return {
		...base,
		...(durationMs !== undefined ? { durationMs } : {}),
		...(tokens !== undefined ? { tokens } : {}),
		...(sessionId ? { sessionId } : {}),
		...(commit ? { commit } : {}),
	};
}

/** Whether the match has passed its blind vote: only then may its candidates, judge, and verdict be shown. */
export function arenaRevealed(phase: ArenaView["phase"]): boolean {
	return phase === "verdict" || phase === "adoption";
}

/**
 * One match of the response, or `undefined` when it carries no usable match id. What a phase must keep hidden is
 * dropped here rather than in the page, so no view of a pending match can leak a model, session, commit, or vote.
 */
export function readArenaMatch(value: unknown): ArenaView | undefined {
	if (!isRecord(value)) return undefined;
	const matchId = text(value.matchId);
	if (!matchId) return undefined;
	const reported = oneOf(value.phase, ARENA_PHASES) ?? "unknown";
	const verdict = arenaRevealed(reported) ? oneOf(value.verdict, VERDICTS) : undefined;
	const phase = arenaRevealed(reported) && !verdict ? "unknown" : reported;
	const revealed = verdict !== undefined;
	const workers: Record<string, unknown> = isRecord(value.workers) ? value.workers : {};
	const A = revealed ? candidate(workers.A) : undefined;
	const B = revealed ? candidate(workers.B) : undefined;
	const judge = revealed ? identity(value.judge) : undefined;
	const reason = revealed ? text(value.reason) : undefined;
	const adopted = phase === "adoption" ? oneOf(value.adopted, ADOPTIONS) : undefined;
	const repaired = phase === "adoption" && typeof value.repaired === "boolean" ? value.repaired : undefined;
	const failure = phase === "failed" ? oneOf(value.failure, FAILURES) : undefined;
	const sessionId = text(value.sessionId);
	const timestamp = text(value.startedAt);
	const startedAt = timestamp && Number.isFinite(Date.parse(timestamp)) ? timestamp : undefined;
	return {
		matchId,
		phase,
		project: text(value.project) ?? null,
		description: text(value.description) ?? "",
		category: text(value.category) ?? "",
		...(sessionId ? { sessionId } : {}),
		...(startedAt ? { startedAt } : {}),
		...(A || B ? { workers: { ...(A ? { A } : {}), ...(B ? { B } : {}) } } : {}),
		...(judge ? { judge } : {}),
		...(verdict ? { verdict } : {}),
		...(reason ? { reason } : {}),
		...(adopted ? { adopted } : {}),
		...(repaired !== undefined ? { repaired } : {}),
		...(failure ? { failure } : {}),
	};
}

function isRanking(row: unknown): row is ArenaRanking {
	return (
		isRecord(row) &&
		Boolean(text(row.provider)) &&
		Boolean(text(row.modelId)) &&
		Number.isSafeInteger(row.elo) &&
		[row.wins, row.draws, row.losses].every((n) => Number.isSafeInteger(n) && typeof n === "number" && n >= 0)
	);
}

/** One page of the response, in the server's order. A response that is not a page of matches is an error, not an empty list. */
export function readArenaPage(value: unknown): ArenaPageView {
	if (!isRecord(value) || !Array.isArray(value.items)) throw new Error("The server's answer was not a page of Arena matches.");
	const items: ArenaView[] = [];
	let unreadable = 0;
	for (const entry of value.items) {
		const match = readArenaMatch(entry);
		if (match) items.push(match);
		else unreadable += 1;
	}
	const { rankings } = value;
	if (rankings !== undefined && (!Array.isArray(rankings) || !rankings.every(isRanking))) {
		throw new Error("The server returned invalid Arena rankings.");
	}
	return { items, rankings, nextCursor: text(value.nextCursor) ?? null, unreadable };
}

export type ArenaTone = "neutral" | "accent" | "red" | "green" | "yellow" | "blue";

/** The match's stage in a few words, with what failed it when it failed. */
export function statusLabel(match: ArenaView): string {
	if (match.phase === "failed") return match.failure ? `Failed: ${match.failure}` : "Failed";
	switch (match.phase) {
		case "dispatch":
			return "Running";
		case "ready":
			return "Awaiting verdict";
		case "verdict":
			return "Voted";
		case "adoption":
			return "Closed";
		default:
			return "Unknown stage";
	}
}

export function statusTone(phase: ArenaView["phase"]): ArenaTone {
	switch (phase) {
		case "dispatch":
			return "blue";
		case "ready":
			return "yellow";
		case "failed":
			return "red";
		case "verdict":
			return "accent";
		default:
			return "neutral";
	}
}

/** What the stage means for this match, in one sentence. */
export function stageNote(match: ArenaView): string {
	switch (match.phase) {
		case "dispatch":
			return "The workers received the same task. Their results are still pending.";
		case "ready":
			return "Both workers finished. The judge can now compare their changes anonymously.";
		default:
			return "This record has an unknown or incomplete status. Candidate details are hidden.";
	}
}

export function failureNote(failure: ArenaFailure | undefined): string {
	switch (failure) {
		case "quota":
			return "A worker ran out of quota.";
		case "timeout":
			return "The match timed out.";
		case "cancelled":
			return "The match was cancelled.";
		case "error":
			return "The match failed with an error.";
		default:
			return "The match failed before the candidates were compared.";
	}
}

export function verdictNote(verdict: ArenaVerdict): string {
	switch (verdict) {
		case "A":
		case "B":
			return `The judge picked ${verdict}.`;
		case "tie":
			return "The judge called a tie.";
		case "neither":
			return "The judge picked neither.";
		case "inconclusive":
			return "The judge was inconclusive.";
	}
}

export function adoptionNote(adopted: ArenaAdoption): string {
	switch (adopted) {
		case "A":
		case "B":
			return `${adopted} was adopted.`;
		case "both":
			return "Both were adopted.";
		case "neither":
			return "Neither was adopted.";
	}
}

/**
 * How the adoption departs from the blind verdict, when it does: the judge picked a side and the coordinator adopted
 * the other one, or adopted neither. A tie, an inconclusive vote, or a pick that was kept is not a disagreement.
 */
export function arenaDisagreement(match: ArenaView): string | undefined {
	const { verdict, adopted } = match;
	if (!adopted || adopted === verdict) return undefined;
	if (verdict === "neither") return `The judge picked neither candidate. ${adoptionNote(adopted)}`;
	if ((verdict !== "A" && verdict !== "B") || adopted === "both") return undefined;
	return adopted === "neither"
		? `The judge picked ${verdict}, but neither side was adopted.`
		: `The judge picked ${verdict}, but ${adopted} was adopted.`;
}

/** Display only. Distinct rated models can share a label. */
export function arenaModelLabel(modelId: string): string {
	return bareModel(modelId).toLowerCase();
}

/** Whether the match answers to a search of its task, project, and the models it names (only a revealed match names any). */
export function arenaMatchesQuery(match: ArenaView, query: string): boolean {
	const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return true;
	const models = [match.judge, match.workers?.A, match.workers?.B].flatMap((who) =>
		who ? [who.provider, who.modelId, bareModel(who.modelId)] : [],
	);
	const haystack = [match.description, match.project ?? "", match.category, ...models].join("\n").toLowerCase();
	return terms.every((term) => haystack.includes(term));
}
