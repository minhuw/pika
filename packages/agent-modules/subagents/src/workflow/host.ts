/**
 * host.ts — Binds workflow handles to AgentManager records, gates, and saved workflows.
 */

import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { checkStandingApprovalCommands } from "../../../runtime-registry.ts";
import type { AgentManager } from "../agent-manager.js";
import { reopenTarget, worktreeLost } from "../agent-record-entry.js";
import type { ToolActivity } from "../agent-runner.js";
import { getAgentConfig, resolveSpawnType } from "../agent-types.js";
import { errorMessage, resolveConfiguredModel } from "../internal-helpers.js";
import { MODEL_OVERRIDE_ERROR } from "../invocation-config.js";
import { checkModelScope } from "../model-scope.js";
import type { AgentRecord, ThinkingLevel } from "../types.js";
import { getLifetimeTotal } from "../usage.js";
import type { WorkflowGateResult, WorkflowHost, WorkflowSpawnRequest, WorkflowSpawnResult } from "./runtime.js";
import { resolveWorkflowSource } from "./saved.js";

export const DEFAULT_GATE_TIMEOUT_MS = 10 * 60_000;

export interface WorkflowHostOptions {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	manager: AgentManager;
	signal?: AbortSignal;
	rootSessionId?: string;
	workflowId?: string;
	toolCallId?: string;
	gateTimeoutMs?: number;
}

function childCwd(record: AgentRecord): string | undefined {
	const path = record.worktree?.path;
	return path !== undefined && existsSync(path) ? path : undefined;
}

function succeeded(record: AgentRecord | undefined): boolean {
	return record?.status === "completed" || record?.status === "steered";
}

function resolvedInfo(record: AgentRecord | undefined) {
	const invocation = record?.invocation;
	if (invocation?.modelName === undefined) return undefined;
	return {
		modelName: invocation.modelName,
		modelId: invocation.modelId,
		thinking: invocation.thinking,
		requestedThinking: invocation.requestedThinking,
		requestedModel: invocation.requestedModel,
	};
}

type InvocationUsage = Required<Pick<WorkflowSpawnResult, "tokens" | "outputTokens" | "toolCalls">>;

function usageSince(record: AgentRecord, baseline?: InvocationUsage): InvocationUsage {
	return {
		tokens: getLifetimeTotal(record.lifetimeUsage) - (baseline?.tokens ?? 0),
		outputTokens: (record.lifetimeUsage?.output ?? 0) - (baseline?.outputTokens ?? 0),
		toolCalls: record.toolUses - (baseline?.toolCalls ?? 0),
	};
}

function progressHooks(report: () => void) {
	return {
		onToolActivity: (activity: ToolActivity) => {
			if (activity.type === "end") report();
		},
		onAssistantUsage: report,
	};
}

function toSpawnResult(record: AgentRecord, baseline?: InvocationUsage): WorkflowSpawnResult {
	const { tokens, outputTokens, toolCalls } = usageSince(record, baseline);
	const cwd = childCwd(record);
	const common = {
		...(tokens > 0 ? { tokens } : {}),
		...(outputTokens > 0 ? { outputTokens } : {}),
		...(toolCalls > 0 ? { toolCalls } : {}),
		...(cwd !== undefined ? { cwd } : {}),
	};

	if (succeeded(record)) {
		return {
			...common,
			ok: true,
			text: record.structuredJson ?? record.result ?? "",
			...(record.structuredRetried ? { structuredRetried: true } : {}),
		};
	}
	if (record.status === "stopped") {
		return { ...common, ok: false, skipped: true, error: record.error ?? "Stopped." };
	}
	return { ...common, ok: false, error: record.error ?? `Agent ${record.status}.` };
}

const GATE_SHELL: readonly [string, string] = process.platform === "win32" ? ["cmd", "/c"] : ["sh", "-c"];

export function createWorkflowHost(deps: WorkflowHostOptions): WorkflowHost {
	const { pi, ctx, manager } = deps;
	const records = new Map<string, string>();
	const settled = new Map<string, Pick<AgentRecord, "type" | "description" | "sessionFile"> & { worktreeLost: boolean }>();
	const warnedScopeMessages = new Set<string>();

	const remember = (record: AgentRecord): void => {
		settled.set(record.id, {
			type: record.type,
			description: record.description,
			sessionFile: record.sessionFile,
			worktreeLost: worktreeLost(record),
		});
	};

	const reportRecordProgress = (
		getId: () => string | undefined,
		onProgress: WorkflowSpawnRequest["onProgress"],
		baseline?: InvocationUsage,
	) => {
		const id = getId();
		const record = id === undefined ? undefined : manager.getRecord(id);
		if (record !== undefined) onProgress?.(usageSince(record, baseline));
	};

	const emitResolvedInfo = (record: AgentRecord | undefined, onResolved: WorkflowSpawnRequest["onResolved"]) => {
		const info = resolvedInfo(record);
		if (info !== undefined) onResolved?.(info);
	};

	async function executeGate(command: string, cwd: string): Promise<WorkflowGateResult> {
		const blocked = checkStandingApprovalCommands(command, cwd);
		if (blocked !== undefined) return { ok: false, output: blocked };
		const result = await pi.exec(GATE_SHELL[0], [GATE_SHELL[1], command], {
			cwd,
			timeout: deps.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
			...(deps.signal !== undefined ? { signal: deps.signal } : {}),
		});
		const output = [result.stdout, result.stderr]
			.map((stream) => stream.trim())
			.filter(Boolean)
			.join("\n");
		if (result.killed) return { ok: false, output: output || `Gate command timed out: ${command}` };
		return { ok: result.code === 0, output };
	}

	async function reopenAgent(
		id: string,
		prompt: string,
		onResolved: WorkflowSpawnRequest["onResolved"],
		onProgress: WorkflowSpawnRequest["onProgress"],
	): Promise<WorkflowSpawnResult> {
		const kept = settled.get(id);
		if (kept === undefined) return { ok: false, error: `Agent ${id} cannot be resumed — it never finished a run to resume from.` };
		const reopen = reopenTarget(kept.type, kept.sessionFile, kept.worktreeLost);
		if (!reopen.ok) return { ok: false, error: `Agent ${id} cannot be resumed — ${reopen.reason}.` };
		const config = getAgentConfig(reopen.type);
		const reportProgress = () => reportRecordProgress(() => id, onProgress);
		try {
			const { record } = await manager.spawnAndWait(
				pi,
				ctx,
				reopen.type,
				prompt,
				{
					description: kept.description,
					resumeSessionFile: reopen.sessionFile,
					reclaim: { id },
					...(config?.isolated !== undefined ? { isolated: config.isolated } : {}),
					...(deps.workflowId !== undefined ? { workflowId: deps.workflowId } : {}),
					...(deps.signal !== undefined ? { signal: deps.signal } : {}),
					...(deps.rootSessionId !== undefined ? { rootSessionId: deps.rootSessionId } : {}),
					...progressHooks(reportProgress),
				},
				() => {
					onResolved?.({ recordId: id });
					reportProgress();
				},
			);
			remember(record);
			emitResolvedInfo(record, onResolved);
			return toSpawnResult(record);
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}
	}

	return {
		async spawnAgent(request) {
			if ("model" in request) return { ok: false, error: MODEL_OVERRIDE_ERROR };
			const dispatch = resolveSpawnType(request.agentType);
			if (!dispatch.ok) return { ok: false, error: dispatch.message };

			const config = getAgentConfig(dispatch.type);
			const modelInput = config?.model;
			const model = resolveConfiguredModel(modelInput, ctx.model, ctx.modelRegistry);

			const scopeVerdict = checkModelScope({
				model,
				cwd: ctx.cwd,
				modelRegistry: ctx.modelRegistry,
				callerSupplied: false,
				agentLabel: config?.displayName ?? dispatch.type,
				modelInput,
			});
			if (scopeVerdict.kind === "error") return { ok: false, error: scopeVerdict.message };
			if (scopeVerdict.kind === "warn" && !warnedScopeMessages.has(scopeVerdict.message)) {
				warnedScopeMessages.add(scopeVerdict.message);
				ctx.ui.notify(scopeVerdict.message, "warning");
			}

			let gate: WorkflowGateResult | undefined;
			let spawnedId: string | undefined;
			let sessionReady = false;
			const reportResolved = () => {
				if (!sessionReady || spawnedId === undefined) return;
				emitResolvedInfo(manager.getRecord(spawnedId), request.onResolved);
			};
			const reportProgress = () => reportRecordProgress(() => spawnedId, request.onProgress);
			const command = request.gate;
			const onBeforeWorktreeCleanup =
				command === undefined
					? undefined
					: async (worktreePath: string): Promise<void> => {
							if (spawnedId === undefined || !succeeded(manager.getRecord(spawnedId))) return;
							try {
								gate = await executeGate(command, worktreePath);
							} catch (error) {
								gate = { ok: false, output: errorMessage(error) };
							}
						};

			try {
				const { record } = await manager.spawnAndWait(
					pi,
					ctx,
					dispatch.type,
					request.prompt,
					{
						description: request.label,
						serviceTier: config?.serviceTier,
						...(config?.isolated !== undefined ? { isolated: config.isolated } : {}),
						...(deps.workflowId !== undefined ? { workflowId: deps.workflowId } : {}),
						...(model !== undefined ? { model } : {}),
						...(request.effort !== undefined ? { thinkingLevel: request.effort as ThinkingLevel } : {}),
						invocation: {
							serviceTier: config?.serviceTier,
							...(request.effort !== undefined ? { thinking: request.effort as ThinkingLevel } : {}),
						},
						onSessionCreated: () => {
							sessionReady = true;
							reportResolved();
						},
						...progressHooks(reportProgress),
						...(request.schema !== undefined ? { structuredOutput: request.schema } : {}),
						...(request.isolation !== undefined ? { isolation: request.isolation } : {}),
						...(deps.signal !== undefined ? { signal: deps.signal } : {}),
						...(deps.rootSessionId !== undefined ? { rootSessionId: deps.rootSessionId } : {}),
						...(deps.toolCallId !== undefined ? { parentToolCallId: deps.toolCallId } : {}),
						...(onBeforeWorktreeCleanup !== undefined ? { onBeforeWorktreeCleanup } : {}),
					},
					(id) => {
						spawnedId = id;
						records.set(request.agentId, id);
						request.onResolved?.({ recordId: id });
						reportResolved();
						reportProgress();
					},
				);
				remember(record);
				return { ...toSpawnResult(record), ...(gate !== undefined ? { gate } : {}) };
			} catch (error) {
				return { ok: false, error: errorMessage(error) };
			}
		},

		abortAgent(agentId) {
			const id = records.get(agentId);
			if (id !== undefined) manager.abort(id);
		},

		async resumeAgent(agentId, prompt, onResolved, onProgress) {
			const id = records.get(agentId);
			if (id === undefined) return { ok: false, error: `Cannot resume "${agentId}" — it never started.` };
			const previous = manager.getRecord(id);
			const baseline = previous === undefined ? undefined : usageSince(previous);
			const record = await manager.resume(
				id,
				prompt,
				deps.signal,
				progressHooks(() => reportRecordProgress(() => id, onProgress, baseline)),
			);
			if (record === undefined) return reopenAgent(id, prompt, onResolved, onProgress);
			onResolved?.({ recordId: id });
			emitResolvedInfo(record, onResolved);
			return toSpawnResult(record, baseline);
		},

		loadWorkflow(ref) {
			return resolveWorkflowSource(ref, ctx.cwd);
		},

		async runGate(command, gate) {
			return await executeGate(command, gate.cwd ?? ctx.cwd);
		},
	};
}
