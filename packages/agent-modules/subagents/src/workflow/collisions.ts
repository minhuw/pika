/**
 * collisions.ts — Policy for yielding when another extension registers a competing workflow tool.
 */

import { SUBAGENT_TOOL_NAMES } from "../agent-runner.js";

export const FOREIGN_WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAMES.WORKFLOW, "Workflow", "workflow"]);

export interface RegisteredToolInfo {
	name: string;
	description?: string;
	sourceInfo?: { source?: string };
}

export type WorkflowCollision =
	| { kind: "none" }
	| { kind: "report"; message: string }
	| { kind: "standDown"; message: string; withdraw: boolean };

/** Decide whether to continue, report a shadowed registration, or stand down based on registered tools. */
export function decideWorkflowCollision(input: {
	tools: readonly RegisteredToolInfo[];
	ownDescription: string;
	pinned: boolean;
}): WorkflowCollision {
	const foreign = input.tools.find((tool) => FOREIGN_WORKFLOW_TOOL_NAMES.has(tool.name) && tool.description !== input.ownDescription);
	if (foreign === undefined) return { kind: "none" };

	const source = foreign.sourceInfo?.source ?? "unknown source";
	const tookOurName = foreign.name === SUBAGENT_TOOL_NAMES.WORKFLOW;

	if (input.pinned) {
		if (!tookOurName) return { kind: "none" };
		return {
			kind: "report",
			message:
				`Another extension (${source}) already registers a "${SUBAGENT_TOOL_NAMES.WORKFLOW}" tool. ` +
				"Pi keeps the first registration, so this extension's workflow tool is not offered to the " +
				"model. Disable one of the two.",
		};
	}

	return {
		kind: "standDown",
		message:
			`Another extension (${source}) already provides a "${foreign.name}" tool, so this extension's ` +
			"workflows are disabled for this session to avoid offering the model two orchestrators. " +
			'Set `"workflowsEnabled": true` in .pi/subagents.json to keep both.',
		withdraw: !tookOurName,
	};
}
