/**
 * structured-output.ts — Synthetic `StructuredOutput` tool for `agent(prompt, { schema })`.
 */

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { CompiledSchema } from "./workflow/json-schema.js";

export const STRUCTURED_OUTPUT_TOOL_NAME = "StructuredOutput";

export interface StructuredCapture {
	json?: string;
	lastError?: string;
	called: boolean;
}

export function createStructuredCapture(): StructuredCapture {
	return { called: false };
}

export function createStructuredOutputTool(compiled: CompiledSchema, capture: StructuredCapture): ToolDefinition {
	return defineTool({
		name: STRUCTURED_OUTPUT_TOOL_NAME,
		label: "Structured Output",
		description:
			"Report your final answer. Call this exactly once, with the complete result, and put everything the " +
			"caller needs inside the arguments — text written outside this call is discarded. If a call is " +
			"rejected for not matching the schema, fix the reported fields and call it again.",
		promptSnippet: "Report your final answer as structured data",
		promptGuidelines: ["Your final answer MUST be reported by calling StructuredOutput. Prose outside that call is discarded."],
		parameters: compiled.schema as never,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments: (args: unknown) => {
			if (typeof args !== "string") return args as never;
			try {
				return JSON.parse(args) as never;
			} catch {
				return args as never;
			}
		},
		execute: async (_toolCallId, params) => {
			capture.called = true;
			const verdict = compiled.check(params);
			if (verdict !== true) {
				capture.lastError = verdict;
				return {
					content: [
						{
							type: "text",
							text: `StructuredOutput did not match the required schema:\n${verdict}\nCall it again with a corrected value.`,
						},
					],
					isError: true,
					details: {},
				};
			}
			capture.json = JSON.stringify(params);
			capture.lastError = undefined;
			return { content: [{ type: "text", text: "Recorded." }], details: {} };
		},
	}) as ToolDefinition;
}

export function structuredRetryPrompt(capture: StructuredCapture): string {
	const reason =
		capture.called && capture.lastError !== undefined
			? `Your last ${STRUCTURED_OUTPUT_TOOL_NAME} call did not match the required schema: ${capture.lastError}`
			: `You did not call ${STRUCTURED_OUTPUT_TOOL_NAME}, so your answer was not recorded.`;
	return `${reason}\n\nCall ${STRUCTURED_OUTPUT_TOOL_NAME} now with your complete final answer. Do not reply with prose.`;
}
