/**
 * Bounded, secret-free turn/run summaries and owner-facing failure reasons (RFC-015 / RFC-016).
 * Fixed sentences only: nothing of an error's text enters them, so no secret, path, stack, or `@name` can.
 */
export const MISSED_REASON = "The machine was off, or Pika did not run on it.";
/** `BotRunRecord.error` of a run that the daemon did not see end. */
export const INTERRUPTED_ERROR = "interrupted: the daemon stopped while the run was working";

const REFUSED = "The model provider refused the request:";

/** Coarse failure class stored in `failedTurn.kind`; clients draw a ring per class. */
export type FailureKind = "quota" | "network" | "auth" | "context";

export interface FailureClassification {
	reason?: string;
	kind?: FailureKind;
}

/**
 * Ordered failure classifier. Quota matches before context-length because providers report rate limits and
 * throttling with words like "too many tokens"; connection errors match before generic process exits.
 */
export const FAILURE_REASONS: readonly (readonly [RegExp, string, FailureKind?])[] = [
	[/^interrupted: the daemon stopped/, "The machine or Pika stopped while the bot was working."],
	[/access to protected node or agent state path is denied/i, "The bot is not allowed to work in its folder."],
	[/credit balance|billing|insufficient[_ ](?:quota|credit|funds|balance)|\b402\b/i, `${REFUSED} the account has no credit left.`, "quota"],
	[/rate[-_ ]?limit|too many requests|usage limit|quota|\b429\b|throttl/i, `${REFUSED} its limit is used up for now.`, "quota"],
	[/api[-_ ]?key|authentication|unauthori[sz]ed|\b401\b|(?:token|credentials?) (?:is |has |are )?(?:invalid|expired)/i, `${REFUSED} the key is not valid.`, "auth"],
	[/permission_error|forbidden|\b403\b/i, `${REFUSED} the account may not use this model.`, "auth"],
	[/context[-_ ](?:length|window)|context_length_exceeded|(?:prompt|input)\s+(?:is\s+)?too\s+long|maximum context|token limit|too many tokens|request_too_large|\b413\b/i, "The work became too long for the model.", "context"],
	[/no model|unknown model|model[^\n]{0,80}(?:not found|not available|does not exist)|not_found_error/i, "The model of the bot is not available on this machine."],
	[/overloaded|overload|internal server error|bad gateway|service unavailable|\b(?:500|502|503|504|520|529)\b/i, "The model provider has a problem and did not answer.", "network"],
	[/fetch failed|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|connection closed|network error|connection error|\bterminated\b/i, "The model provider could not be reached.", "network"],
	[/timed? ?out|ETIMEDOUT/i, "It took too long to answer.", "network"],
	[/^at most \d+ catalog agents/, "This machine has too many sessions."],
	[/agent host (?:exited|terminated)|worker (?:exited|terminated)/i, "The process of the bot ended before the work was done."],
];

/** The fixed reason and optional class for an error, without any of the provider's words. */
export function classifyFailure(error: string | null | undefined): FailureClassification {
	const text = error ?? "";
	const turns = /maxTurns limit \((\d{1,4})\)/.exec(text)?.[1];
	if (turns) return { reason: `It took longer than the limit of ${turns} ${turns === "1" ? "turn" : "turns"}.` };
	for (const [pattern, reason, kind] of FAILURE_REASONS) {
		if (!pattern.test(text)) continue;
		return kind ? { reason, kind } : { reason };
	}
	return {};
}

/** The reason for the owner. The error itself stays in the run, where the owner can read it. */
export function ownerReason(error: string | null | undefined): string {
	return classifyFailure(error).reason ?? "Something went wrong. See the run for details.";
}

/** The same for the turn of an agent that is no bot: undefined when no sentence fits, or when it speaks of a bot. */
export function turnFailureReason(error: string | undefined): string | undefined {
	return turnFailure(error).reason;
}

/** Fixed reason + optional kind for a failed agent turn; empty when no sentence fits or it speaks of a bot. */
export function turnFailure(error: string | undefined): FailureClassification {
	const classified = classifyFailure(error);
	if (!classified.reason || /\bbot\b/.test(classified.reason)) return {};
	return classified;
}

/** Bounded, secret-free summary for a Cloud agent turn/status event (`<= maxChars`). */
export function boundedSummary(text: string | undefined | null, maxChars = 2_000): string | undefined {
	if (typeof text !== "string") return undefined;
	const normalized = text.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	return normalized.length > maxChars ? `${normalized.slice(0, Math.max(1, maxChars - 1))}…` : normalized;
}
