/**
 * entry.ts — Plain-JSON session transcript snapshot for settled workflow runs.
 */

import type { WorkflowMeta } from "./meta.js";
import type { WorkflowEntry, WorkflowRunStatus } from "./progress.js";
import type { WorkflowTask } from "./task.js";

export const WORKFLOW_ENTRY_TYPE = "subagents:workflow";

export interface WorkflowEntryData {
	name: string;
	status: WorkflowRunStatus;
	startTime: number;
	endTime?: number;
	progress: WorkflowEntry[];
	agentCount: number;
	totalTokens: number;
	meta?: WorkflowMeta;
}

export function workflowEntryData(task: WorkflowTask): WorkflowEntryData {
	return {
		name: task.workflowName ?? task.id,
		status: task.status,
		startTime: task.startTime,
		endTime: task.endTime,
		progress: task.workflowProgress,
		agentCount: task.agentCount,
		totalTokens: task.totalTokens,
		...(task.meta !== undefined ? { meta: task.meta } : {}),
	};
}
