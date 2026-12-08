import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Check, Errors } from "typebox/value";
import { errorMessage, isPlainObject } from "./types.ts";

export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
export const STRUCTURED_OUTPUT_MAX_REJECTIONS = 3;
const MAX_MESSAGES = 8;

export function checkSchema(schema: unknown): string[] {
	if (!isPlainObject(schema)) return ["schema must be a JSON Schema object"];
	if (schema.type !== "object") return ['schema must have type: "object" at its root'];
	try {
		Check(schema, {});
	} catch (error) {
		return [`schema cannot be validated: ${errorMessage(error)}`];
	}
	return [];
}

export function validateSchema(schema: object, value: unknown): string[] {
	try {
		if (Check(schema, value)) return [];
		const messages: string[] = [];
		for (const error of Errors(schema, value)) {
			messages.push(`${error.instancePath ? `$${error.instancePath.replace(/\//g, ".")}` : "$"}: ${error.message}`);
			if (messages.length >= MAX_MESSAGES) break;
		}
		return messages.length ? messages : ["$: value does not match the schema"];
	} catch (error) {
		return [`$: value could not be validated: ${errorMessage(error)}`];
	}
}

export interface StructuredCapture {
	accepted: boolean;
	data?: unknown;
	rejections: number;
	lastError?: string;
}

export function createStructuredOutputTool(schema: object, capture: StructuredCapture): ToolDefinition {
	return defineTool({
		name: STRUCTURED_OUTPUT_TOOL,
		label: "Structured Output",
		description:
			"Report your final answer as structured data matching the required schema. Text outside this call is not recorded. If a call is rejected, fix the reported problems and call it again.",
		promptSnippet: "Report your final answer as structured data",
		promptGuidelines: [`Your final answer MUST be reported by calling ${STRUCTURED_OUTPUT_TOOL}. Prose outside that call is not recorded.`],
		parameters: schema as never,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		prepareArguments: (args: unknown) => {
			if (typeof args !== "string") return args as never;
			try {
				return JSON.parse(args) as never;
			} catch {
				return args as never;
			}
		},
		execute: async (_id, params) => {
			const problems = validateSchema(schema, params);
			if (problems.length) {
				return {
					content: [
						{
							type: "text",
							text: `${STRUCTURED_OUTPUT_TOOL} rejected the payload:\n${problems.map((l) => `- ${l}`).join("\n")}\nCall it again with a corrected value.`,
						},
					],
					isError: true,
					details: {},
				};
			}
			capture.accepted = true;
			capture.data = params;
			return { content: [{ type: "text", text: "Recorded. End your turn now." }], details: {} };
		},
	}) as ToolDefinition;
}

export function structuredReminder(capture: StructuredCapture): string {
	const reason = capture.lastError
		? `Your last ${STRUCTURED_OUTPUT_TOOL} call was rejected:\n${capture.lastError}`
		: `You did not call ${STRUCTURED_OUTPUT_TOOL}, so your answer was not recorded.`;
	return `${reason}\n\nCall ${STRUCTURED_OUTPUT_TOOL} now with your complete final answer (${STRUCTURED_OUTPUT_MAX_REJECTIONS - capture.rejections} attempt(s) left).`;
}
