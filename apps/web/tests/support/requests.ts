// Pi context payload fixtures matching client-side reconstructed `fidelity: "context"` requests.
import type { ModelRequest } from "../../src/lib/types";

const SYSTEM = [
	"You are an expert coding assistant.",
	"",
	"<tools>",
	"- read: Read file contents",
	"</tools>",
	"",
	"# Project Context",
	"Use conventional commits.",
].join("\n");

export function modelRequest(id: string, payload: unknown, extra: Partial<ModelRequest> = {}): ModelRequest {
	return {
		id,
		sessionId: "s1",
		fidelity: "context",
		api: "anthropic-messages",
		model: "claude-sonnet-4-5",
		at: "2026-10-20T09:00:02.000Z",
		complete: true,
		payload,
		...extra,
	};
}

export const piContextPayload = {
	systemPrompt: SYSTEM,
	tools: [
		{ name: "read", description: "Read the contents of a file.", parameters: { type: "object", properties: { path: { type: "string" } } } },
	],
	messages: [
		{ role: "user", content: "Fix the failing test", timestamp: 1 },
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Look at api.ts first." },
				{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "src/api.ts" } },
			],
			timestamp: 2,
		},
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "export const base = '/';" }],
			isError: false,
			timestamp: 3,
		},
	],
};
