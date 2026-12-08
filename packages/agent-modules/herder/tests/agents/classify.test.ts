import { describe, expect, it } from "vitest";
import { classifyError, classifyMessage, toAgentError } from "../../src/agents/classify.ts";
import { AgentError, type ErrorClass } from "../../src/types.ts";

const CASES: [ErrorClass, string[]][] = [
	["rate_limit", [
		"429 Too Many Requests", "rate_limit_error: Number of request tokens has exceeded your per-minute rate limit", "Request was throttled. Please wait",
		"429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Generate Content API requests per minute'",
		"Quota exceeded: tokens per minute (TPM) limit reached", "RPM limit exceeded for this model", "Quota exceeded for requests per second",
	]],
	["usage_limit", [
		"429 You exceeded your current quota, please check your plan and billing details", "insufficient_quota",
		"Your credit balance is too low to access the Anthropic API", "You've hit your usage limit. Upgrade to Pro", "402 Payment Required",
		"429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'requests per day'", "Monthly usage limit reached", "out of budget",
	]],
	["auth", [
		"401 Unauthorized", "403 Forbidden", "invalid x-api-key", "Incorrect API key provided: sk-***",
		"No API key found for anthropic", "authentication_error: OAuth token has expired", "No model credentials configured",
	]],
	["transient", [
		"529 overloaded_error: Overloaded", "503 Service Unavailable", "500 Internal Server Error", "read ECONNRESET", "socket hang up",
		"fetch failed", "Request timed out", "getaddrinfo EAI_AGAIN api.example.com", "terminated", "other side closed",
		"Provider returned error", "server_error: An error occurred while processing your request", "internal error",
		"stream ended without producing a message", "Anthropic stream ended before message_stop", "The upstream provider returned an error",
		"model is at capacity", "http2 request did not get a response",
	]],
	["fatal", ["prompt is too long: 250000 tokens > 200000 maximum", "400 invalid_request_error: messages.0.content is empty", "something unexpected"]],
];

describe("classifyMessage", () => {
	it.each(CASES.flatMap(([expected, messages]) => messages.map((m) => [m, expected] as const)))("%j → %s", (msg, expected) => {
		expect(classifyMessage(msg)).toBe(expected);
	});
});

describe("classifyError", () => {
	it("preserves AgentError classes, classifies HTTP statuses with quota precedence, and wraps unknown errors", () => {
		for (const cls of ["stall", "timeout", "invalid_output", "transient"] as const) {
			expect(classifyError(new AgentError(cls, "429 would otherwise look like a rate limit"))).toBe(cls);
		}
		const withStatus = (status: number, msg = "request failed") => Object.assign(new Error(msg), { status });
		const pairs: [unknown, ErrorClass][] = [
			[withStatus(429), "rate_limit"], [withStatus(401), "auth"], [withStatus(502), "transient"],
			[withStatus(429, "insufficient_quota"), "usage_limit"], [Object.assign(new Error("x"), { statusCode: 403 }), "auth"],
			[withStatus(400, "bad request"), "fatal"], ["plain string 503", "transient"],
			[withStatus(429, "Quota exceeded for quota metric 'requests per minute'"), "rate_limit"], [new TypeError("terminated"), "transient"],
		];
		for (const [err, expected] of pairs) expect(classifyError(err)).toBe(expected);

		const cause = new Error("read ECONNRESET");
		expect(toAgentError(cause)).toMatchObject({ errorClass: "transient", message: "read ECONNRESET", cause });
		const original = new AgentError("auth", "no key");
		expect(toAgentError(original)).toBe(original);
	});
});
