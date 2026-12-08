/**
 * agent-record-entry.ts — Persisted session snapshots of finished top-level agents and reopen eligibility checks.
 */

import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveSpawnType } from "./agent-types.js";
import type { AgentRecord, SubagentType } from "./types.js";

export const AGENT_RECORD_ENTRY_TYPE = "subagents:record";

export interface AgentRecordEntryData {
	id: string;
	executionId?: string;
	type: AgentRecord["type"];
	description: string;
	status: AgentRecord["status"];
	result?: string;
	error?: string;
	startedAt: number;
	completedAt?: number;
	sessionId?: string;
	sessionFile?: string;
	outputFile?: string;
	toolCallId?: string;
	handle?: string;
	alias?: string;
	worktreeLost?: boolean;
}

/** True when a record ran in a worktree that was not removed cleanly (changes committed/lost). */
export function worktreeLost(record: Pick<AgentRecord, "worktree" | "worktreeResult">): boolean {
	return record.worktree !== undefined && record.worktreeResult?.hasChanges !== false;
}

export function agentRecordEntryData(record: AgentRecord): AgentRecordEntryData {
	const spawningToolCallId = record.parentToolCallId ?? record.toolCallId;
	return {
		id: record.id,
		...(record.executionId !== undefined ? { executionId: record.executionId } : {}),
		type: record.type,
		description: record.description,
		status: record.status,
		result: record.result,
		error: record.error,
		startedAt: record.startedAt,
		completedAt: record.completedAt,
		...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
		sessionFile: record.sessionFile,
		...(record.outputFile !== undefined ? { outputFile: record.outputFile } : {}),
		...(spawningToolCallId !== undefined ? { toolCallId: spawningToolCallId } : {}),
		handle: record.handle,
		alias: record.alias,
		worktreeLost: worktreeLost(record) || undefined,
	};
}

function isAgentRecordEntryData(data: unknown): data is AgentRecordEntryData {
	if (typeof data !== "object" || data === null) return false;
	const { id, type, status, startedAt } = data as Record<string, unknown>;
	return typeof id === "string" && typeof type === "string" && typeof status === "string" && typeof startedAt === "number";
}

/** Find the latest persisted record of `id` (or handle/alias when `matchHandle` is true) on the active branch. */
export function findAgentRecordEntry(ctx: ExtensionContext, id: string, matchHandle = false): AgentRecordEntryData | undefined {
	const entries = ctx.sessionManager.getBranch();
	const wanted = id.toLowerCase();
	let named: AgentRecordEntryData | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "custom" || entry.customType !== AGENT_RECORD_ENTRY_TYPE || !isAgentRecordEntryData(entry.data)) continue;
		if (entry.data.id === id) return entry.data;
		if (matchHandle && named === undefined && (entry.data.handle?.toLowerCase() === wanted || entry.data.alias?.toLowerCase() === wanted)) {
			named = entry.data;
		}
	}
	return named;
}

/** Validate whether an evicted agent's saved conversation can be reopened and under which type. */
export function reopenTarget(
	type: string,
	sessionFile: string | undefined,
	worktreeLost?: boolean,
	options?: { includeHidden?: boolean },
): { ok: true; type: SubagentType; sessionFile: string } | { ok: false; reason: string; gone: boolean } {
	if (sessionFile === undefined) {
		return { ok: false, reason: "its conversation was not saved (`rememberAgents` or `persist_session` was off)", gone: true };
	}
	if (!existsSync(sessionFile)) return { ok: false, reason: "its session is gone", gone: true };
	if (worktreeLost) return { ok: false, reason: "its worktree no longer exists", gone: true };
	const dispatch = resolveSpawnType(type, options);
	if (!dispatch.ok || dispatch.fellBackFrom !== undefined) {
		return { ok: false, reason: `the ${type} agent is no longer available`, gone: false };
	}
	return { ok: true, type: dispatch.type, sessionFile };
}
