/**
 * Ordered failure classification for `failedTurn.kind`: quota, network, auth, context, or no kind for
 * fixed non-provider failures. Raw provider wording never leaves this classifier.
 */
import { describe, expect, it } from "vitest";
import { classifyFailure, ownerReason, turnFailure, turnFailureReason } from "../src/agent-summary.ts";

const REFUSED = "The model provider refused the request:";

describe("turnFailure classification", () => {
	const cases: ReadonlyArray<readonly [string, string | undefined, string | undefined]> = [
		// quota (rate limits, throttling, billing exhaustion)
		["429 Too Many Requests: rate limit exceeded", `${REFUSED} its limit is used up for now.`, "quota"],
		["Rate limit reached for requests", `${REFUSED} its limit is used up for now.`, "quota"],
		["rate_limit_exceeded", `${REFUSED} its limit is used up for now.`, "quota"],
		["You exceeded your current quota, please check your plan", `${REFUSED} its limit is used up for now.`, "quota"],
		["insufficient_quota", `${REFUSED} the account has no credit left.`, "quota"],
		["Your credit balance is too low to access the Anthropic API", `${REFUSED} the account has no credit left.`, "quota"],
		["billing hard limit has been reached", `${REFUSED} the account has no credit left.`, "quota"],
		["HTTP 402 Payment Required", `${REFUSED} the account has no credit left.`, "quota"],
		["usage limit reached", `${REFUSED} its limit is used up for now.`, "quota"],
		["Amazon Bedrock: Throttling error: Too many tokens", `${REFUSED} its limit is used up for now.`, "quota"],
		["ThrottlingException: Too many tokens", `${REFUSED} its limit is used up for now.`, "quota"],
		// network (connectivity, timeouts, provider 5xx/overload)
		["ECONNREFUSED 127.0.0.1:443", "The model provider could not be reached.", "network"],
		["connect ETIMEDOUT 10.0.0.1:443", "It took too long to answer.", "network"],
		["getaddrinfo ENOTFOUND api.example.com", "The model provider could not be reached.", "network"],
		["read ECONNRESET", "The model provider could not be reached.", "network"],
		["write EPIPE", "The model provider could not be reached.", "network"],
		["Connection closed.", "The model provider could not be reached.", "network"],
		["terminated", "The model provider could not be reached.", "network"],
		["fetch failed", "The model provider could not be reached.", "network"],
		["socket hang up", "The model provider could not be reached.", "network"],
		["503 Service Unavailable", "The model provider has a problem and did not answer.", "network"],
		["502 Bad Gateway", "The model provider has a problem and did not answer.", "network"],
		["500 Internal Server Error", "The model provider has a problem and did not answer.", "network"],
		["504 Gateway Timeout", "The model provider has a problem and did not answer.", "network"],
		["520 Web Server Returned an Unknown Error", "The model provider has a problem and did not answer.", "network"],
		["529 overloaded_error", "The model provider has a problem and did not answer.", "network"],
		["Overloaded", "The model provider has a problem and did not answer.", "network"],
		// auth (401/403, credentials)
		["401 Unauthorized", `${REFUSED} the key is not valid.`, "auth"],
		["403 Forbidden", `${REFUSED} the account may not use this model.`, "auth"],
		["invalid api key", `${REFUSED} the key is not valid.`, "auth"],
		["Authentication failed", `${REFUSED} the key is not valid.`, "auth"],
		["permission_error: model access denied", `${REFUSED} the account may not use this model.`, "auth"],
		// context (context window / payload size)
		["context length exceeded", "The work became too long for the model.", "context"],
		["prompt is too long: 210000 tokens > 200000 maximum", "The work became too long for the model.", "context"],
		["prompt too long", "The work became too long for the model.", "context"],
		["input too long for model", "The work became too long for the model.", "context"],
		["413 request_too_large", "The work became too long for the model.", "context"],
		["maximum context length is 128000 tokens", "The work became too long for the model.", "context"],
		["token limit exceeded", "The work became too long for the model.", "context"],
		// fixed non-provider reasons stay without a kind
		["something odd at /Users/x", undefined, undefined],
		["maxTurns limit (12)", "It took longer than the limit of 12 turns.", undefined],
	];

	for (const [error, reason, kind] of cases) {
		it(`classifies ${JSON.stringify(error.slice(0, 48))}`, () => {
			const result = turnFailure(error);
			expect(result).toEqual({ ...(reason ? { reason } : {}), ...(kind ? { kind } : {}) });
			expect(turnFailureReason(error)).toBe(reason);
			expect(classifyFailure(error).reason).toBe(reason);
			expect(ownerReason(error)).toBe(reason ?? "Something went wrong. See the run for details.");
		});
	}

	it("keeps bot-specific fixed reasons out of agent turns", () => {
		const botOnly: ReadonlyArray<readonly [string, string]> = [
			["access to protected node or agent state path is denied", "The bot is not allowed to work in its folder."],
			["unknown model foo", "The model of the bot is not available on this machine."],
			["agent host exited (code=1, signal=null)", "The process of the bot ended before the work was done."],
			["worker exited", "The process of the bot ended before the work was done."],
			["interrupted: the daemon stopped while the run was working", "The machine or Pika stopped while the bot was working."],
		];
		for (const [error, owner] of botOnly) {
			expect(turnFailure(error)).toEqual({});
			expect(turnFailureReason(error)).toBeUndefined();
			expect(ownerReason(error)).toBe(owner);
		}
	});

	it("returns an empty classification for unknown or missing errors", () => {
		expect(turnFailure(undefined)).toEqual({});
		expect(turnFailure("")).toEqual({});
		expect(ownerReason(undefined)).toBe("Something went wrong. See the run for details.");
	});
});
