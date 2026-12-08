import * as piAi from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AgentError, type ErrorClass } from "../types.ts";
import { errorMessage } from "../utils.ts";

const MESSAGE_RULES: [ErrorClass, RegExp][] = [
	["rate_limit", /quota.*\bper[ _-]?(?:minute|second)\b|\b(?:rpm|tpm|rps|qpm)\b/i],
	["usage_limit", /insufficient[_ ](?:quota|credits?|balance|funds)|exceeded your (?:current )?quota|quota (?:exceeded|exhausted)|usage[_ ]limit|credit balance is too low|out of (?:credits|budget)|billing|payment required|\b402\b/i],
	["rate_limit", /\b429\b|rate[_ -]?limit|too many requests|throttl/i],
	["auth", /\b40[13]\b|unauthori[sz]ed|forbidden|authentication|invalid[_ ](?:api[_ ]?key|x-api-key|token|credentials?)|incorrect api key|(?:missing|no) api key|api key (?:is )?(?:missing|invalid|not (?:found|set|configured))|no (?:model )?credentials|not logged in|(?:oauth )?token (?:has )?expired/i],
	["transient", /\b(?:500|502|503|504|520|522|524|529)\b|overloaded|internal server error|bad gateway|service unavailable|gateway time-?out|temporarily unavailable|econnreset|econnrefused|econnaborted|etimedout|epipe|eai_again|enotfound|socket hang up|fetch failed|network error|connection (?:reset|closed|refused|error|terminated)|premature close|stream (?:ended|closed|interrupted|disconnected)|ended without|timed out|timeout|\bterminated\b|other side closed|provider returned (?:an )?error|server[_ ]error|internal error/i],
];

const { isRetryableAssistantError } = piAi as Partial<Pick<typeof piAi, "isRetryableAssistantError">>;
const statusClass = (s: number): ErrorClass | undefined =>
	s === 429 ? "rate_limit" : s === 402 ? "usage_limit" : s === 401 || s === 403 ? "auth" : s === 408 || s >= 500 ? "transient" : undefined;

export function classifyMessage(message: string): ErrorClass {
	return MESSAGE_RULES.find(([, re]) => re.test(message))?.[0]
		?? (isRetryableAssistantError?.({ stopReason: "error", errorMessage: message } as AssistantMessage) ? "transient" : "fatal");
}

export function classifyError(error: unknown): ErrorClass {
	if (error instanceof AgentError) return error.errorClass;
	const byMessage = classifyMessage(errorMessage(error));
	if (byMessage === "usage_limit") return byMessage;
	const r = typeof error === "object" && error !== null ? (error as { status?: unknown; statusCode?: unknown }) : {};
	const status = typeof r.status === "number" ? r.status : typeof r.statusCode === "number" ? r.statusCode : undefined;
	return (status === undefined ? undefined : statusClass(status)) ?? byMessage;
}

export const toAgentError = (error: unknown): AgentError =>
	error instanceof AgentError ? error : new AgentError(classifyError(error), errorMessage(error), { cause: error });
