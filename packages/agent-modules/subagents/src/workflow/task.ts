/**
 * task.ts — Background task record, progress updates, pause/resume accounting, and notifications for workflow runs.
 */

import { randomUUID } from "node:crypto";
import { escapeXml } from "../xml.js";
import type { WorkflowJournalEntry } from "./journal.js";
import type { WorkflowMeta } from "./meta.js";
import { collapse, elapsedMs, stats, type WorkflowEntry, type WorkflowRunStatus } from "./progress.js";
import type { WorkflowControl, WorkflowRunResult } from "./runtime.js";

/** `wf_` + 12 hex chars. */
export function workflowRunId(): string {
	return `wf_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export interface WorkflowTask {
	type: "local_workflow";
	id: string;
	status: WorkflowRunStatus;
	script: string;
	scriptPath?: string;
	args?: unknown;
	meta?: WorkflowMeta;
	workflowName?: string;
	toolCallId?: string;
	control?: WorkflowControl;
	pausedAt?: number;
	journalPath?: string;
	replay?: readonly WorkflowJournalEntry[];
	resumedFrom?: string;
	replayedCount: number;
	workflowProgress: WorkflowEntry[];
	agentSlots: Map<number, number>;
	progressVersion: number;
	agentCount: number;
	doneCount: number;
	totalTokens: number;
	totalToolCalls: number;
	logs: string[];
	abortController: AbortController;
	startTime: number;
	endTime?: number;
	totalPausedMs: number;
	value?: unknown;
	error?: string;
}

export function createWorkflowTask(init: {
	id: string;
	script: string;
	scriptPath?: string;
	args?: unknown;
	meta?: WorkflowMeta;
	toolCallId?: string;
	startTime?: number;
	journalPath?: string;
	replay?: readonly WorkflowJournalEntry[];
	resumedFrom?: string;
}): WorkflowTask {
	return {
		type: "local_workflow",
		id: init.id,
		status: "running",
		script: init.script,
		scriptPath: init.scriptPath,
		args: init.args,
		meta: init.meta,
		workflowName: init.meta?.name,
		toolCallId: init.toolCallId,
		journalPath: init.journalPath,
		replay: init.replay,
		resumedFrom: init.resumedFrom,
		replayedCount: 0,
		workflowProgress: [],
		agentSlots: new Map(),
		progressVersion: 0,
		agentCount: 0,
		doneCount: 0,
		totalTokens: 0,
		totalToolCalls: 0,
		logs: [],
		abortController: new AbortController(),
		startTime: init.startTime ?? Date.now(),
		totalPausedMs: 0,
	};
}

/** Apply a batch of progress entries in place and recompute aggregate counters. */
export function updateWorkflowProgressBatch(task: WorkflowTask, entries: readonly WorkflowEntry[]): void {
	if (entries.length === 0) return;
	for (const entry of entries) {
		const slot = entry.type === "workflow_agent" ? task.agentSlots.get(entry.index) : undefined;
		if (slot !== undefined) {
			task.workflowProgress[slot] = entry;
			continue;
		}
		if (entry.type === "workflow_agent") task.agentSlots.set(entry.index, task.workflowProgress.length);
		task.workflowProgress.push(entry);
	}
	task.progressVersion++;

	const { agents, logs } = collapse(task.workflowProgress);
	task.logs = logs;
	task.agentCount = Math.max(task.agentCount, agents.length);

	let totalTokens = 0;
	let totalToolCalls = 0;
	let done = 0;
	for (const agent of agents) {
		totalTokens += agent.tokens ?? 0;
		totalToolCalls += agent.toolCalls ?? 0;
		if (agent.state === "done") done++;
	}
	task.totalTokens = totalTokens;
	task.totalToolCalls = totalToolCalls;
	task.doneCount = done;
}

function bankPausedTime(task: WorkflowTask, now: number): void {
	if (task.pausedAt === undefined) return;
	task.totalPausedMs = (task.totalPausedMs ?? 0) + Math.max(0, now - task.pausedAt);
	task.pausedAt = undefined;
}

export function pauseWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
	if (task.status !== "running" || task.control === undefined) return false;
	task.control.pause();
	task.status = "paused";
	task.pausedAt = now;
	return true;
}

export function resumeWorkflowTask(task: WorkflowTask, now = Date.now()): boolean {
	if (task.status !== "paused" || task.control === undefined) return false;
	task.control.resume();
	task.status = "running";
	bankPausedTime(task, now);
	return true;
}

export function completeWorkflowTask(task: WorkflowTask, result: WorkflowRunResult): void {
	bankPausedTime(task, Date.now());
	task.control = undefined;
	task.status = result.status;
	task.meta ??= result.meta;
	task.workflowName ??= result.meta.name;
	task.agentCount = Math.max(task.agentCount, result.agentCount);
	task.replayedCount = result.replayedCount;
	task.value = result.value;
	task.error = result.error;
	task.endTime = Date.now();
}

export function failWorkflowTask(task: WorkflowTask, error: string): void {
	task.control = undefined;
	task.pausedAt = undefined;
	task.status = "failed";
	task.error = error;
	task.endTime = Date.now();
}

export function workflowResultText(task: WorkflowTask): string {
	if (task.error !== undefined) return task.error;
	if (task.value === undefined) return "No output.";
	return typeof task.value === "string" ? task.value : JSON.stringify(task.value, null, 2);
}

/** Resolve a same-session `resumeFromRunId` target. */
export function resolveResumeTarget(
	runId: string | undefined,
	tasks: ReadonlyMap<string, WorkflowTask>,
): undefined | { ok: true; runId: string; journalPath: string; scriptPath: string } | { ok: false; message: string } {
	const id = runId?.trim();
	if (!id) return undefined;

	const prior = tasks.get(id);
	if (prior === undefined) {
		const known = [...tasks.keys()];
		return {
			ok: false,
			message:
				`No workflow run "${id}" in this session. ` +
				(known.length > 0 ? `Runs this session: ${known.join(", ")}.` : "Nothing has run yet — call this without `resumeFromRunId`."),
		};
	}
	if (prior.status === "running") {
		return { ok: false, message: `Workflow "${id}" is still running. Stop it from /agents → Workflows before resuming it.` };
	}
	if (prior.journalPath === undefined) {
		return { ok: false, message: `Workflow "${id}" has no journal to resume from.` };
	}
	return { ok: true, runId: id, journalPath: prior.journalPath, scriptPath: prior.scriptPath ?? "" };
}

/** Format `<task-notification>` XML for a settled workflow task. */
export function formatWorkflowNotification(task: WorkflowTask, now = Date.now()): string {
	const totals = stats(task.workflowProgress, task.agentCount);
	const status = task.status === "completed" ? "Done" : task.status === "killed" ? "Stopped" : `Error: ${task.error ?? "unknown"}`;
	const result = workflowResultText(task);
	return [
		`<task-notification>`,
		`<task-id>${task.id}</task-id>`,
		`<execution-id>${escapeXml(task.id)}</execution-id>`,
		task.toolCallId ? `<tool-use-id>${escapeXml(task.toolCallId)}</tool-use-id>` : null,
		task.scriptPath ? `<script>${escapeXml(task.scriptPath)}</script>` : null,
		`<status>${escapeXml(status)}</status>`,
		`<summary>Workflow "${escapeXml(task.workflowName ?? task.id)}" ${task.status} — ${totals.done}/${totals.total} agents${
			task.replayedCount > 0 ? `, ${task.replayedCount} replayed from ${escapeXml(task.resumedFrom ?? "an earlier run")}` : ""
		}</summary>`,
		`<result>${escapeXml(result.length > 4000 ? `${result.slice(0, 4000)}\n...(truncated)` : result)}</result>`,
		`<usage><total_tokens>${task.totalTokens}</total_tokens><tool_uses>${task.totalToolCalls}</tool_uses><duration_ms>${elapsedMs(task, now)}</duration_ms></usage>`,
		`</task-notification>`,
	]
		.filter(Boolean)
		.join("\n");
}
