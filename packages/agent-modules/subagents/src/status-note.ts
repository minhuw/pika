/**
 * status-note.ts — Parenthetical status notes, partial output suffixes, and worktree cleanup notes.
 */

import type { AgentRecord } from "./types.js";

const STATUS_NOTES: Record<string, string> = {
	stopped: " (STOPPED BY THE USER before completion — output is partial; the task was NOT finished)",
	aborted: " (aborted — hit the turn limit before completion; output may be incomplete)",
	steered: " (wrapped up at the turn limit — output may be partial)",
};

const FOREGROUND_OUTCOME_NOTES: Record<string, string> = {
	stopped: " (STOPPED BY THE USER — everything the agent produced is above; the task is unfinished)",
	aborted: " (aborted at the turn limit — everything the agent produced is above; the task is unfinished)",
	steered: " (wrapped up at the turn limit — everything the agent produced is above; the task may be unfinished)",
};

export function getStatusNote(status: string): string {
	return STATUS_NOTES[status] ?? "";
}

export function getForegroundOutcomeNote(status: string): string {
	return FOREGROUND_OUTCOME_NOTES[status] ?? "";
}

export function partialOutputSuffix(record: Pick<AgentRecord, "result">): string {
	const partial = record.result?.trim();
	return partial ? `\n\nPartial output before the failure:\n${partial}` : "";
}

export function worktreeResultNote(result: NonNullable<AgentRecord["worktreeResult"]>, repo?: string): string {
	if (result.error !== undefined) {
		return `Worktree preservation failed: ${result.error}; work kept at \`${result.path}\`.`;
	}
	if (result.hasChanges && result.branch) {
		const repoNote = repo !== undefined ? ` in \`${repo}\`` : "";
		return `Changes saved to branch \`${result.branch}\`${repoNote}. Merge with: \`git merge ${result.branch}\`${repo !== undefined ? ` (run in \`${repo}\`)` : ""}`;
	}
	return "";
}
