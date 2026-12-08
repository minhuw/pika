/**
 * Subagents extension: Agent / get_subagent_result / steer_subagent / SubagentWorkflow tools and `/agents` command.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	type AgentSession,
	defineTool,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	hasSessionMode,
	notifyActiveDescendantsChanged,
	registerActiveDescendantsContributor,
	registerSubagentsHostStop,
} from "../../runtime-registry.ts";
import { AgentManager, assertValidSpawnCwd, isTopLevelAgent } from "./agent-manager.js";
import {
	AGENT_RECORD_ENTRY_TYPE,
	type AgentRecordEntryData,
	agentRecordEntryData,
	findAgentRecordEntry,
	reopenTarget,
	worktreeLost,
} from "./agent-record-entry.js";
import {
	getDefaultMaxTurns,
	getGraceTurns,
	getRememberAgents,
	normalizeMaxTurns,
	resolveChildSessionRoot,
	resolveEffectiveMaxTurns,
	resolvePinnedCouncilModel,
	SUBAGENT_TOOL_NAMES,
	setDefaultMaxTurns,
	setGraceTurns,
	setRememberAgents,
	steerAgent,
} from "./agent-runner.js";
import {
	BUILTIN_TOOL_NAMES,
	getAgentConfig,
	getAllTypes,
	getAvailableTypes,
	getEnabledTypes,
	getFallbackSubagent,
	isDefaultsDisabled,
	isModelVisible,
	registerAgents,
	resolveEnabledType,
	resolveSpawnType,
	resolveType,
	setDefaultsDisabled,
	setFallbackSubagent,
} from "./agent-types.js";
import { inChildSessionContext } from "./child-context.js";
import { validateLinkData } from "./child-session-hooks.js";
import { CompletionOutbox, NOTIFICATION_HOLD_MS } from "./completion-outbox.js";
import { type RpcHandle, registerRpcHandlers, type SendDelivery } from "./cross-extension-rpc.js";
import { loadCustomAgents } from "./custom-agents.js";
import { ExternalAgentTracker } from "./external-agents.js";
import { completionKey, GroupJoinManager, type GroupMember } from "./group-join.js";
import {
	registerSubagentHost,
	releaseSubagentHost,
	resolveSubagentHostModel,
	type SubagentHost,
	type SubagentTelemetry,
	type SubagentTypeDescriptor,
} from "./host-registry.js";
import {
	errorMessage,
	isActiveStatus,
	isTerminalFailureStatus,
	resolveConfiguredModel,
	waitForRecordSettlement,
} from "./internal-helpers.js";
import {
	isolationParam,
	MODEL_OVERRIDE_ERROR,
	MODEL_SELECTION_GUIDANCE,
	maxTurnsParam,
	type NormalizedAgentToolParams,
	normalizeAgentToolParams,
	resolveAgentInvocationConfig,
	resolveJoinMode,
	serviceTierParam,
	thinkingParam,
} from "./invocation-config.js";
import { describeMention, handleBase, isReservedHandle, parseMention, resolveHandleToType, stripAgentPrefix } from "./mention.js";
import { runMentionClone } from "./mention-clone.js";
import {
	clearAgentModelOverride,
	clearSessionModelOverrides,
	getActiveModelOverride,
	isCouncilAgentName,
	type ModelOverrideScope,
	setAgentModelOverride,
} from "./model-overrides.js";
import { describeModel, type ModelRegistry, resolveModel } from "./model-resolver.js";
import { checkModelScope, isScopeModelsEnabled, setScopeModelsEnabled } from "./model-scope.js";
import { getMaxSubagentDepth, setMaxSubagentDepth } from "./nested-tools.js";
import {
	createOutputFilePath,
	ensureOutputFile,
	getOutputTranscriptDefault,
	sessionTaskDir,
	setOutputTranscriptDefault,
	streamToOutputFile,
	writeInitialEntry,
} from "./output-file.js";
import {
	getPackageAgentsGate,
	getPackageWorkflowsGate,
	invalidatePackageCache,
	seedProjectTrust,
	setPackageAgentsGate,
	setPackageWorkflowsGate,
	setProjectTrusted,
} from "./package-resources.js";
import { validateReopenSessionFile } from "./reopen.js";
import { SubagentScheduler } from "./schedule.js";
import { resolveStorePath, ScheduleStore } from "./schedule-store.js";
import { modelSupportsServiceTier } from "./service-tier.js";
import { getRecordConversation } from "./session-transcript.js";
import {
	applyAndEmitLoaded,
	defaultSettingsScope,
	loadSettings,
	type SettingsAppliers,
	type SubagentsSettings,
	type ToolDescriptionMode,
} from "./settings.js";
import { getForegroundOutcomeNote, getStatusNote, partialOutputSuffix } from "./status-note.js";
import {
	type AgentConfig,
	type AgentInvocation,
	type AgentMentionMode,
	type AgentRecord,
	type JoinMode,
	type NotificationDetails,
	type SubagentType,
	THINKING_LEVELS,
	type ViewerMarkdownMode,
	type WidgetMode,
} from "./types.js";
import {
	type AgentActivity,
	type AgentDetails,
	AgentWidget,
	buildInvocationTags,
	buildRecordInvocation,
	describeActivity,
	formatAge,
	formatCost,
	formatDuration,
	formatModelName,
	formatMs,
	formatTokens,
	getDisplayName,
	getPromptModeLabel,
	SPINNER,
	type UICtx,
} from "./ui/agent-widget.js";
import {
	getLifetimeCost,
	getLifetimeTotal,
	getSessionContextPercent,
	type LifetimeUsage,
	PendingUsagePool,
	toReportedUsage,
} from "./usage.js";
import { decideWorkflowCollision, FOREIGN_WORKFLOW_TOOL_NAMES } from "./workflow/collisions.js";
import { WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData } from "./workflow/entry.js";
import { createWorkflowHost } from "./workflow/host.js";
import { appendJournal, readJournal, type WorkflowJournalEntry } from "./workflow/journal.js";
import { extractMeta, type WorkflowMeta } from "./workflow/meta.js";
import { elapsedMs } from "./workflow/progress.js";
import { runWorkflow } from "./workflow/runtime.js";
import { resolveWorkflowScript } from "./workflow/saved.js";
import {
	completeWorkflowTask,
	createWorkflowTask,
	failWorkflowTask,
	formatWorkflowNotification,
	resolveResumeTarget,
	updateWorkflowProgressBatch,
	type WorkflowTask,
	workflowResultText,
	workflowRunId,
} from "./workflow/task.js";
import { fullWorkflowToolDescription } from "./workflow/tool-description.js";
import { isWorktreeIsolationEnabled, setWorktreeIsolationEnabled } from "./worktree.js";
import { escapeXml } from "./xml.js";

type CommandCompletionItem = { value: string; label: string; description?: string };
type DetailBase = Pick<
	AgentDetails,
	"displayName" | "description" | "subagentType" | "modelName" | "thinking" | "serviceTier" | "identity" | "tags"
>;

const STRIPPED_RPC_KEYS = [
	"metadata",
	"owner",
	"rootActionId",
	"planId",
	"parentAgentId",
	"workflowId",
	"keepSessionModel",
	"depth",
	"maxSubagentDepth",
	"configCwd",
	"rootSessionId",
	"resumeSessionFile",
	"reclaim",
	"blocking",
] as const;

const REOPEN_OPTION_KEYS = [
	"description",
	"name",
	"cwd",
	"notifyParent",
	"retain",
	"isBackground",
	"bypassQueue",
	"thinkingLevel",
] as const;

const isInteractiveUiMode = (ctx: { mode?: string }) => ctx.mode !== "rpc" && ctx.mode !== "print" && ctx.mode !== "json";

function textResult(msg: string, details?: AgentDetails) {
	return { content: [{ type: "text" as const, text: msg }], details: details as any };
}

function formatLifetimeTokens(o: { lifetimeUsage: LifetimeUsage }): string {
	const t = getLifetimeTotal(o.lifetimeUsage);
	return t > 0 ? formatTokens(t) : "";
}

function assertOptionTypes(obj: Record<string, unknown>, keys: readonly string[], expected: "boolean" | "string"): void {
	for (const key of keys) {
		if (obj[key] !== undefined && typeof obj[key] !== expected) {
			throw new Error(`${key} must be a ${expected}`);
		}
	}
}

function createActivityTracker(maxTurns?: number, onStreamUpdate?: () => void) {
	const state: AgentActivity = {
		activeTools: new Map(),
		toolUses: 0,
		turnCount: 1,
		maxTurns,
		responseText: "",
		session: undefined,
	};
	const callbacks = {
		onToolActivity: (activity: { type: "start" | "end"; toolName: string }) => {
			if (activity.type === "start") {
				state.activeTools.set(`${activity.toolName}_${Date.now()}`, activity.toolName);
			} else {
				for (const [key, name] of state.activeTools) {
					if (name === activity.toolName) {
						state.activeTools.delete(key);
						break;
					}
				}
				state.toolUses++;
			}
			onStreamUpdate?.();
		},
		onTextDelta: (_delta: string, fullText: string) => {
			state.responseText = fullText;
			onStreamUpdate?.();
		},
		onTurnEnd: (turnCount: number) => {
			state.turnCount = turnCount;
			onStreamUpdate?.();
		},
		onSessionCreated: (session: any) => {
			state.session = session;
		},
		onAssistantUsage: (_usage: LifetimeUsage) => {
			onStreamUpdate?.();
		},
	};
	return { state, callbacks };
}

function getStatusLabel(status: string, error?: string): string {
	switch (status) {
		case "error":
			return `Error: ${error ?? "unknown"}`;
		case "aborted":
			return "Aborted (max turns exceeded)";
		case "steered":
			return "Wrapped up (turn limit)";
		case "stopped":
			return "Stopped";
		default:
			return "Done";
	}
}

function formatTaskNotification(record: AgentRecord, resultMaxLen: number, showCost = false): string {
	const status = getStatusLabel(record.status, record.error);
	const invocation = buildRecordInvocation(record);
	const { modelName } = buildInvocationTags(invocation);
	const invocationXml = [
		modelName ? `<model>${escapeXml(modelName)}</model>` : null,
		invocation.thinking ? `<thinking>${escapeXml(invocation.thinking)}</thinking>` : null,
		invocation.serviceTier ? `<service_tier>${escapeXml(invocation.serviceTier)}</service_tier>` : null,
	]
		.filter(Boolean)
		.join("");
	const durationMs = record.completedAt ? record.completedAt - record.startedAt : 0;
	const totalTokens = getLifetimeTotal(record.lifetimeUsage);
	const contextPercent = getSessionContextPercent(record.session) ?? record.contextPercent ?? null;
	const ctxXml = contextPercent !== null ? `<context_percent>${Math.round(contextPercent)}</context_percent>` : "";
	const compactXml = record.compactionCount ? `<compactions>${record.compactionCount}</compactions>` : "";
	const cost = showCost ? getLifetimeCost(record.lifetimeUsage) : 0;
	const costXml = cost > 0 ? `<estimated_cost_usd>${cost.toFixed(4)}</estimated_cost_usd>` : "";
	const resultPreview = record.result
		? record.result.length > resultMaxLen
			? `${record.result.slice(0, resultMaxLen)}\n...(truncated, use get_subagent_result for full output)`
			: record.result
		: "No output.";

	return [
		"<task-notification>",
		`<task-id>${record.id}</task-id>`,
		record.executionId ? `<execution-id>${escapeXml(record.executionId)}</execution-id>` : null,
		record.toolCallId ? `<tool-use-id>${escapeXml(record.toolCallId)}</tool-use-id>` : null,
		record.outputFile ? `<output-file>${escapeXml(record.outputFile)}</output-file>` : null,
		`<status>${escapeXml(status)}</status>`,
		`<summary>${escapeXml(getDisplayName(record.type))} agent "${escapeXml(record.description)}" ${record.status}${getStatusNote(record.status)}</summary>`,
		invocationXml ? `<invocation>${invocationXml}</invocation>` : null,
		`<result>${escapeXml(resultPreview)}</result>`,
		`<usage><total_tokens>${totalTokens}</total_tokens><tool_uses>${record.toolUses}</tool_uses>${ctxXml}${compactXml}${costXml}<duration_ms>${durationMs}</duration_ms></usage>`,
		"</task-notification>",
	]
		.filter(Boolean)
		.join("\n");
}

function buildDetailBase(type: string, description: string, invocation: AgentInvocation): DetailBase {
	const { modelName, identity, tags } = buildInvocationTags(invocation);
	const modeLabel = getPromptModeLabel(type);
	const allTags = modeLabel ? [modeLabel, ...tags] : tags;
	return {
		displayName: getDisplayName(type),
		description,
		subagentType: type,
		modelName,
		thinking: invocation.thinking,
		serviceTier: invocation.serviceTier,
		identity,
		tags: allTags.length > 0 ? allTags : undefined,
	};
}

function buildDetails(
	base: DetailBase,
	record: {
		toolUses: number;
		startedAt: number;
		completedAt?: number;
		status: string;
		error?: string;
		id?: string;
		session?: any;
		lifetimeUsage: LifetimeUsage;
		turnCount?: number;
		maxTurns?: number;
	},
	activity?: AgentActivity,
	overrides?: Partial<AgentDetails>,
): AgentDetails {
	return {
		...base,
		toolUses: record.toolUses,
		tokens: formatLifetimeTokens(record),
		cost: getLifetimeCost(record.lifetimeUsage),
		turnCount: activity?.turnCount ?? record.turnCount,
		maxTurns: activity?.maxTurns ?? record.maxTurns,
		durationMs: (record.completedAt ?? Date.now()) - record.startedAt,
		status: record.status as AgentDetails["status"],
		agentId: record.id,
		error: record.error,
		...overrides,
	};
}

function buildNotificationDetails(record: AgentRecord, resultMaxLen: number, activity?: AgentActivity): NotificationDetails {
	const { modelName, identity, tags } = buildInvocationTags(buildRecordInvocation(record));
	return {
		id: record.id,
		executionId: record.executionId,
		type: record.type,
		displayName: getDisplayName(record.type),
		description: record.description,
		modelName,
		identity,
		invocationTags: tags.length > 0 ? tags : undefined,
		status: record.status,
		toolUses: record.toolUses,
		turnCount: activity?.turnCount ?? record.turnCount,
		maxTurns: activity?.maxTurns ?? record.maxTurns,
		totalTokens: getLifetimeTotal(record.lifetimeUsage),
		totalCost: getLifetimeCost(record.lifetimeUsage),
		durationMs: record.completedAt ? record.completedAt - record.startedAt : 0,
		outputFile: record.outputFile,
		error: record.error,
		resultPreview: record.result
			? record.result.length > resultMaxLen
				? `${record.result.slice(0, resultMaxLen)}…`
				: record.result
			: "No output.",
	};
}

function collectAvailableModelSpecs(registry?: ModelRegistry): string[] {
	const available = (registry?.getAvailable?.() ?? []) as Array<{ provider: string; id: string }>;
	const seen = new Set<string>();
	const specs: string[] = [];
	for (const entry of available) {
		if (!entry?.provider || !entry?.id) continue;
		const spec = `${entry.provider}/${entry.id}`;
		const lower = spec.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		specs.push(spec);
	}
	return specs;
}

/** Format an agent's built-in tool scope for the Agent tool description. */
export function formatToolsSuffix(cfg: AgentConfig | undefined): string {
	const tools = cfg?.builtinToolNames;
	if (!tools) return "*";
	if (tools.length === 0) {
		return cfg?.isolated === true || cfg?.extensions === false ? "none" : "no built-ins, extension tools only";
	}
	const isFullSet = tools.length === BUILTIN_TOOL_NAMES.length && BUILTIN_TOOL_NAMES.every((t) => tools.includes(t));
	return isFullSet ? "*" : tools.join(", ");
}

/** CLI flag that runs a workflow script at session start. */
export const WORKFLOW_FILE_FLAG = "subagents-workflow-file";

export { FOREIGN_WORKFLOW_TOOL_NAMES, WORKFLOW_ENTRY_TYPE, type WorkflowEntryData, workflowEntryData };

export default function (pi: ExtensionAPI) {
	if (inChildSessionContext()) return;

	pi.registerFlag(WORKFLOW_FILE_FLAG, {
		type: "string",
		description:
			`Run a workflow script at startup: --${WORKFLOW_FILE_FLAG}=<path>. ` +
			"Use the `=` form — the space form consumes the next argument, which would swallow a following prompt.",
	});

	let activeCwd: string | undefined;
	const bootSettings = loadSettings(activeCwd);

	const cfg = {
		strictAgentFiles: bootSettings.strictAgentFiles === true,
		reportUsage: false,
		showCost: false,
		showModel: true,
		viewerMarkdown: "assistant" as ViewerMarkdownMode,
		widgetMode: "all" as WidgetMode,
		fleetViewEnabled: false,
		agentMentionMode: "model" as AgentMentionMode,
		defaultJoinMode: "smart" as JoinMode,
		backgroundByDefault: false,
		schedulingEnabled: true,
		workflowsEnabled: false,
		workflowsPinned: false,
		toolDescriptionMode: "full" as ToolDescriptionMode,
	};

	setPackageAgentsGate(bootSettings.packageAgents);
	setPackageWorkflowsGate(bootSettings.packageWorkflows);
	seedProjectTrust(resolve(activeCwd ?? "."));

	const reloadCustomAgents = (strict = false, cwd?: string) => {
		registerAgents(loadCustomAgents(resolve(cwd ?? activeCwd ?? "."), strict));
	};
	reloadCustomAgents(cfg.strictAgentFiles);

	const agentActivity = new Map<string, AgentActivity>();
	const workflowTasks = new Map<string, WorkflowTask>();
	const activeForegroundIds = new Set<string>();
	const pendingUsage = new PendingUsagePool();
	const consumedCompletions = new Set<string>();
	const deferredCompletions = new Map<string, CapturedCompletion>();
	let turnGroupSpawns: GroupMember[] = [];
	let turnGroupCounter = 0;
	let shuttingDown = false;
	let currentCtx: ExtensionContext | undefined;
	let hostRegistration: symbol | undefined;
	let disposeHostStop: (() => void) | undefined;
	let disposeActiveDescendants: (() => void) | undefined;
	let rpcHandle: RpcHandle | undefined;

	const outbox = new CompletionOutbox(
		(message) =>
			pi.sendMessage<NotificationDetails>(
				{ customType: "subagent-notification", content: message.content, display: true, details: message.details },
				{ deliverAs: "steer", triggerTurn: true },
			),
		() => currentCtx?.signal !== undefined,
	);
	const QUEUE_WAIT_POLL_MS = Math.floor(NOTIFICATION_HOLD_MS / 4);

	const buildNotificationPayload = (record: AgentRecord, maxLen: number, withFooter: boolean) => ({
		content:
			formatTaskNotification(record, maxLen, cfg.showCost) +
			(withFooter && record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : ""),
		details: buildNotificationDetails(record, maxLen),
	});

	function sendIndividualNudge(record: AgentRecord) {
		agentActivity.delete(record.id);
		widget.markFinished(record.id);
		if (record.notifyParent === false) {
			widget.update();
			return;
		}
		try {
			const message = buildNotificationPayload(record, 500, true);
			outbox.add({ ids: [record.id], executionIds: [record.executionId], build: () => message });
		} catch {
			/* ignore stale completion side-effect errors */
		}
		widget.update();
	}

	function cancelCompletion(member: GroupMember): void {
		consumedCompletions.add(completionKey(member));
		outbox.cancel(member.id, member.executionId);
	}

	type CapturedCompletion = {
		record: AgentRecord;
		executionId?: string;
		member?: { id: string; text: string; details: NotificationDetails };
		individual?: { content: string; details: NotificationDetails };
	};

	function captureCompletion(record: AgentRecord): CapturedCompletion {
		try {
			return {
				record,
				executionId: record.executionId,
				member: { id: record.id, text: formatTaskNotification(record, 300, cfg.showCost), details: buildNotificationDetails(record, 300) },
				individual: buildNotificationPayload(record, 500, true),
			};
		} catch {
			return { record, executionId: record.executionId };
		}
	}

	function wasConsumed(captured: CapturedCompletion): boolean {
		return (
			consumedCompletions.has(completionKey({ id: captured.record.id, executionId: captured.executionId })) ||
			(captured.record.executionId === captured.executionId && !!captured.record.resultConsumed)
		);
	}

	const groupJoin = new GroupJoinManager(
		(records: CapturedCompletion[], partial) => {
			for (const { record: r, executionId } of records) {
				if (r.executionId === executionId) {
					agentActivity.delete(r.id);
					widget.markFinished(r.id);
				}
			}
			const members = records.flatMap(({ record, member }) =>
				!wasConsumed({ record, executionId: member?.details.executionId }) && record.notifyParent !== false && member ? [member] : [],
			);
			if (members.length > 0) {
				outbox.add({
					ids: members.map((m) => m.id),
					executionIds: members.map((m) => m.details.executionId),
					build: (ids, executionIds) => {
						const unread = members.filter((m) => ids.some((id, i) => id === m.id && executionIds[i] === m.details.executionId));
						const notifications = unread.map((m) => m.text).join("\n\n");
						const label = partial
							? `${unread.length} agent(s) finished (partial — others still running)`
							: `${unread.length} agent(s) finished`;
						const [first, ...rest] = unread;
						const details = first.details;
						if (rest.length > 0) details.others = rest.map((m) => m.details);
						return {
							content: `Background agent group completed: ${label}\n\n${notifications}\n\nUse get_subagent_result for full output.`,
							details,
						};
					},
				});
			}
			widget.update();
		},
		30_000,
		captureCompletion,
	);

	function buildEventData(record: AgentRecord) {
		const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
		const u = record.lifetimeUsage;
		const total = getLifetimeTotal(u);
		return {
			id: record.id,
			type: record.type,
			description: record.description,
			result: record.result,
			error: record.error,
			status: record.status,
			toolUses: record.toolUses,
			runToolUses: record.runToolUses ?? 0,
			...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
			...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
			durationMs,
			tokens: total > 0 ? { input: u.input, output: u.output, total } : undefined,
			usage: toReportedUsage(u),
		};
	}

	const activeWorkflowCount = (): number => {
		let count = 0;
		for (const task of workflowTasks.values()) {
			if (task.status === "running" || task.status === "paused") count++;
		}
		return count;
	};

	function updateActivity(): void {
		if (shuttingDown || !hostRegistration || !currentCtx) return;
		notifyActiveDescendantsChanged();
		const label = (value: string, fallback: string) =>
			value
				.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
				.trim()
				.slice(0, 240) || fallback;
		const activities = [
			...manager
				.listAgents()
				.filter((record) => !record.owner && isActiveStatus(record.status))
				.map((record) => ({
					id: `agent:${record.id}`,
					label: label(
						[record.alias || record.handle || (record.type ? getDisplayName(record.type) : "Agent"), record.description]
							.filter(Boolean)
							.join(" · "),
						"Agent",
					),
					kind: "agent" as const,
					state: "running" as const,
					startedAt: record.startedAt,
					...(record.model ? { model: label(record.model, "Unknown model") } : {}),
				})),
			...[...workflowTasks.values()]
				.filter((task) => task.status === "running" || task.status === "paused")
				.map((task) => ({
					id: `workflow:${task.id}`,
					label: label(task.workflowName || "Workflow", "Workflow"),
					kind: "workflow" as const,
					state: task.status === "paused" ? ("waiting" as const) : ("running" as const),
					startedAt: task.startTime,
					...(task.agentCount > 0 ? { progress: { completed: task.doneCount, total: task.agentCount } } : {}),
				})),
		];
		const visible =
			activities.length <= 128
				? activities
				: [...activities.slice(0, 127), { id: "overflow", label: `${activities.length - 127} more activities` }];
		pi.events.emit("pi-extensions:activity", { source: "subagents", activities: visible });
	}
	const unsubscribeActivity = pi.events.on("pi-extensions:activity-request", () => updateActivity());

	const emitTelemetry = (record: AgentRecord, phase: SubagentTelemetry["phase"]) => {
		updateActivity();
		const activeTools = [...record.activeTools];
		const activityMap = new Map(activeTools.map((name, index) => [`${index}:${name}`, name]));
		pi.events.emit("subagents:telemetry", {
			phase,
			owner: record.owner,
			rootActionId: record.rootActionId,
			planId: record.planId,
			parentAgentId: record.parentAgentId,
			agentId: record.id,
			status: record.status,
			displayName: getDisplayName(record.type),
			type: record.type,
			description: record.description,
			model: record.model,
			thinking: record.thinking,
			serviceTier: record.serviceTier,
			turnCount: record.turnCount,
			maxTurns: record.maxTurns,
			toolUses: record.toolUses,
			lifetimeTokens: getLifetimeTotal(record.lifetimeUsage),
			contextPercent: getSessionContextPercent(record.session) ?? record.contextPercent ?? null,
			compactionCount: record.compactionCount,
			activeTools,
			activity: describeActivity(activityMap, record.responseText),
			responseText: record.responseText || undefined,
			startedAt: record.startedAt,
			completedAt: record.completedAt,
			parentSessionId: record.parentSessionId,
			sessionId: record.sessionId,
		} satisfies SubagentTelemetry);
	};

	const isManagedTopLevel = (record: AgentRecord) => !shuttingDown && !record.owner && isTopLevelAgent(record);

	const manager = new AgentManager(
		(record) => {
			try {
				emitTelemetry(record, "completed");
			} catch {
				/* stale runtime */
			}
			if (!isManagedTopLevel(record)) return;

			pi.events.emit(isTerminalFailureStatus(record.status) ? "subagents:failed" : "subagents:completed", buildEventData(record));
			pi.appendEntry<AgentRecordEntryData>(AGENT_RECORD_ENTRY_TYPE, agentRecordEntryData(record));

			const inTurnGroup = turnGroupSpawns.some((member) => completionKey(member) === completionKey(record));
			if (record.resultConsumed || record.notifyParent === false) {
				if (record.resultConsumed) consumedCompletions.add(completionKey(record));
				if (inTurnGroup) deferredCompletions.set(completionKey(record), captureCompletion(record));
				else groupJoin.onAgentComplete(record);
				agentActivity.delete(record.id);
				widget.markFinished(record.id);
				widget.update();
				return;
			}
			if (inTurnGroup) {
				deferredCompletions.set(completionKey(record), captureCompletion(record));
				widget.update();
				return;
			}
			if (groupJoin.onAgentComplete(record) === "pass") sendIndividualNudge(record);
			widget.update();
		},
		undefined,
		(record) => {
			emitTelemetry(record, "started");
			if (!isManagedTopLevel(record)) return;
			if (currentCtx?.hasUI) {
				widget.ensureTimer();
				widget.update();
			}
			pi.events.emit("subagents:started", {
				id: record.id,
				type: record.type,
				description: record.description,
				...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
				...(record.sessionFile !== undefined ? { sessionFile: record.sessionFile } : {}),
			});
		},
		(record, info) => {
			emitTelemetry(record, "compacted");
			if (!isManagedTopLevel(record)) return;
			pi.events.emit("subagents:compacted", {
				id: record.id,
				type: record.type,
				description: record.description,
				reason: info.reason,
				tokensBefore: info.tokensBefore,
				compactionCount: record.compactionCount,
			});
		},
		(record) => emitTelemetry(record, "updated"),
		(record, usage) => {
			if (cfg.reportUsage) pendingUsage.add(usage);
			const reported = toReportedUsage(usage);
			if (!reported) return;
			const invocation = record.invocation;
			pi.events.emit("subagents:usage", {
				id: record.id,
				type: record.type,
				description: record.description,
				...(invocation?.modelId !== undefined ? { model: invocation.modelId } : {}),
				...(invocation?.thinking !== undefined ? { thinking: invocation.thinking } : {}),
				...(invocation?.requestedThinking !== undefined ? { requestedThinking: invocation.requestedThinking } : {}),
				depth: record.depth ?? 1,
				...(record.parentAgentId !== undefined ? { parentAgentId: record.parentAgentId } : {}),
				...(record.workflowId !== undefined ? { workflowId: record.workflowId } : {}),
				usage: reported,
			});
		},
		(record, message) => {
			if (!isManagedTopLevel(record)) return;
			pi.events.emit("subagents:steered", { id: record.id, message });
		},
	);

	const descriptorFor = (name: string): SubagentTypeDescriptor | undefined => {
		const resolved = resolveType(name);
		const config = resolved ? getAgentConfig(resolved) : undefined;
		if (!resolved || !config || !isModelVisible(config)) return undefined;
		const declared = config.builtinToolNames;
		return {
			name: resolved,
			displayName: config.displayName ?? config.name,
			description: config.description,
			builtinToolNames: declared ? [...declared] : undefined,
			readOnly: declared !== undefined && !declared.includes("edit") && !declared.includes("write"),
		};
	};

	const unsubscribeActiveCount = manager.onActiveCountChange(() => {
		if (hostRegistration && !shuttingDown) notifyActiveDescendantsChanged();
	});

	const host: SubagentHost = {
		describeTypes: () =>
			getAvailableTypes()
				.map(descriptorFor)
				.filter((value): value is SubagentTypeDescriptor => Boolean(value)),
		resolveType: descriptorFor,
		async spawnAndWait(piRef, ctx, request) {
			if (request.isolated !== true) throw new Error("Subagent host foreground delegation requires isolated: true.");
			const descriptor = descriptorFor(request.type);
			if (!descriptor) throw new Error(`Unknown or disabled agent type: ${JSON.stringify(request.type)}.`);
			const config = getAgentConfig(descriptor.name);
			if (config?.isolated === false) {
				throw new Error(`Agent "${descriptor.name}" declares isolated: false and cannot satisfy the host's mandatory isolation.`);
			}
			const effectiveModel = resolveSubagentHostModel(request.resolvedModel, config?.model, ctx.model, ctx.modelRegistry, resolveModel);
			const scopeCtx = currentCtx ?? ctx;
			const scopeVerdict = checkModelScope({
				model: effectiveModel,
				cwd: scopeCtx.cwd,
				modelRegistry: scopeCtx.modelRegistry,
				callerSupplied: Boolean(request.resolvedModel),
				agentLabel: descriptor.displayName,
				modelInput: request.resolvedModel ? `${request.resolvedModel.provider}/${request.resolvedModel.id}` : config?.model,
			});
			if (scopeVerdict.kind === "error") throw new Error(scopeVerdict.message);
			if (scopeVerdict.kind === "warn") scopeCtx.ui.notify(scopeVerdict.message, "warning");
			const effectiveThinking = config?.thinking ?? request.thinking;
			let effectiveServiceTier = config?.serviceTier ?? request.serviceTier;
			if (effectiveServiceTier && effectiveModel && !modelSupportsServiceTier(effectiveModel)) {
				if (!request.serviceTier && getActiveModelOverride(descriptor.name)) {
					effectiveServiceTier = undefined;
				} else {
					throw new Error(
						`Model "${effectiveModel.provider}/${effectiveModel.id}" does not support service tier "${effectiveServiceTier}".`,
					);
				}
			}
			const effectiveMaxTurns = normalizeMaxTurns(config?.maxTurns ?? request.maxTurns ?? getDefaultMaxTurns());
			const { record } = await manager.spawnAndWait(piRef, ctx, descriptor.name, request.prompt, {
				description: request.description,
				model: effectiveModel,
				maxTurns: effectiveMaxTurns,
				isolated: true,
				inheritContext: false,
				thinkingLevel: effectiveThinking,
				serviceTier: effectiveServiceTier,
				cwd: request.cwd,
				signal: request.signal,
				metadata: request.metadata,
				invocation: {
					modelName: formatModelName(effectiveModel),
					thinking: effectiveThinking,
					serviceTier: effectiveServiceTier,
					maxTurns: effectiveMaxTurns,
					isolated: true,
					inheritContext: false,
					runInBackground: false,
				},
			});
			return {
				id: record.id,
				status: record.status as "completed" | "steered" | "aborted" | "stopped" | "error",
				output: record.result ?? "",
				error: record.error,
				startedAt: record.startedAt,
				completedAt: record.completedAt,
				turnCount: record.turnCount,
				maxTurns: record.maxTurns,
				toolUses: record.toolUses,
				lifetimeTokens: getLifetimeTotal(record.lifetimeUsage),
				contextPercent: getSessionContextPercent(record.session) ?? record.contextPercent ?? null,
				compactionCount: record.compactionCount,
				sessionId: record.sessionId,
				parentSessionId: record.parentSessionId,
			};
		},
	};

	const spawnResolved = (piRef: any, ctxRef: any, type: string, prompt: string, options: any) => {
		reloadCustomAgents();
		const dispatch = resolveSpawnType(type, { includeHidden: true });
		if (!dispatch.ok) throw new Error(dispatch.message);
		let resolvedOptions = options;
		if (isCouncilAgentName(dispatch.type)) {
			const councilCfg = getAgentConfig(dispatch.type);
			if (options?.model != null) {
				const suppliedId = typeof options.model === "string" ? options.model : `${options.model.provider}/${options.model.id}`;
				if (suppliedId !== councilCfg?.model) {
					throw new Error(`Council advisor "${dispatch.type}" has pinned model "${councilCfg?.model}" and cannot be overridden.`);
				}
			}
			resolvedOptions = { ...options, model: resolvePinnedCouncilModel(ctxRef?.modelRegistry, councilCfg?.model, dispatch.type) };
		}
		const { state, callbacks } = createActivityTracker(resolveEffectiveMaxTurns(dispatch.type, resolvedOptions?.maxTurns));
		const id = manager.spawn(piRef, ctxRef, dispatch.type, prompt, { ...resolvedOptions, ...callbacks });
		agentActivity.set(id, state);
		return id;
	};

	const spawnTopLevel = (piRef: any, ctxRef: any, type: string, prompt: string, options: any) => {
		const safeOptions = { ...(options ?? {}) } as Record<string, unknown>;
		for (const key of STRIPPED_RPC_KEYS) delete safeOptions[key];
		assertOptionTypes(safeOptions, ["parentToolCallId"], "string");
		assertOptionTypes(safeOptions, ["notifyParent", "retain"], "boolean");
		if (safeOptions.linkData !== undefined) safeOptions.linkData = validateLinkData(safeOptions.linkData);
		return spawnResolved(piRef, ctxRef, type, prompt, safeOptions);
	};

	const sendToAgent = async (id: string, text: string): Promise<SendDelivery> => {
		const record = typeof id === "string" ? manager.getRecord(id) : undefined;
		if (!record) throw new Error(`Unknown agent "${id}"`);
		if (record.owner || !isTopLevelAgent(record)) throw new Error("Agent is owned by another agent or workflow");
		if (typeof text !== "string") throw new Error("text must be a string");
		if (isActiveStatus(record.status)) {
			if (!manager.steer(record.id, text)) throw new Error("Agent is not running");
			return "steered";
		}
		const ctx = currentCtx;
		if (!ctx) throw new Error("No active session");
		if (!manager.canResume(record)) throw new Error(`Agent "${id}" has no session to resume`);
		const resumed = await startBackgroundResume(ctx, record, text, {
			outputTranscript: getAgentConfig(record.type)?.outputTranscript ?? getOutputTranscriptDefault(),
			maxTurns: resumeTurnLimit(record),
		});
		if (!resumed) throw new Error("Agent is still running");
		return "resumed";
	};

	const reopenAgent = (
		piRef: unknown,
		ctxRef: unknown,
		sessionFile: unknown,
		type: unknown,
		prompt: unknown,
		rawOptions: unknown,
	): string => {
		const ctx = ctxRef as ExtensionContext;
		reloadCustomAgents();
		const resolvedType = resolveEnabledType(type, { includeHidden: true });
		if (!resolvedType) {
			throw new Error(
				`Unknown or disabled agent type: ${JSON.stringify(type) ?? String(type)}. Available: ${getEnabledTypes().join(", ") || "(none)"}.`,
			);
		}
		if (typeof prompt !== "string") throw new Error("prompt must be a string");
		if (rawOptions !== undefined && rawOptions !== null && (typeof rawOptions !== "object" || Array.isArray(rawOptions))) {
			throw new Error("options must be an object");
		}
		const given = (rawOptions ?? {}) as Record<string, unknown>;
		const options: Record<string, unknown> = {};
		for (const key of REOPEN_OPTION_KEYS) if (given[key] !== undefined && given[key] !== null) options[key] = given[key];
		assertOptionTypes(options, ["notifyParent", "retain", "isBackground", "bypassQueue"], "boolean");
		assertOptionTypes(options, ["description", "name", "thinkingLevel"], "string");
		assertValidSpawnCwd(options.cwd);
		const root = resolveChildSessionRoot(resolvedType, ctx, (options.cwd as string | undefined) ?? ctx.cwd);
		const file = validateReopenSessionFile(sessionFile, root);
		return spawnResolved(piRef, ctx, resolvedType, prompt, {
			...options,
			description: (options.description as string | undefined) ?? `Reopened ${resolvedType} session`,
			resumeSessionFile: file,
			keepSessionModel: true,
		});
	};

	const resolveAgentRef = (ref: string): AgentRecord | undefined => {
		const byId = manager.getRecord(ref);
		if (byId) return byId;
		const resolved = manager.resolveMention(ref);
		return resolved?.kind === "live" ? resolved.record : undefined;
	};

	const formatSavedAgentRecord = (saved: AgentRecordEntryData): string =>
		`Agent: ${saved.id}\n` +
		`Type: ${getDisplayName(saved.type)} | Status: ${saved.status}${getStatusNote(saved.status)} | Duration: ${formatDuration(saved.startedAt, saved.completedAt)}\n` +
		(saved.completedAt
			? `Finished: ${new Date(saved.completedAt).toISOString().slice(0, 16)}Z (${formatAge(saved.completedAt)} ago)\n`
			: "") +
		`Description: ${saved.description}\n` +
		"(From the session's saved record: the live record has been cleaned up, so its stats and conversation are gone.)\n\n" +
		(saved.status === "error" ? `Error: ${saved.error}${partialOutputSuffix(saved)}` : saved.result?.trim() || "No output.");

	const scheduler = new SubagentScheduler();
	function startScheduler(ctx: ExtensionContext) {
		try {
			const sessionId = ctx.sessionManager?.getSessionId?.();
			if (!sessionId) return;
			const store = new ScheduleStore(resolveStorePath(ctx.cwd, sessionId));
			scheduler.start(pi, ctx, manager, store);
			pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
		} catch (err) {
			console.warn("[pi-subagents] Failed to start scheduler:", err);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		currentCtx = ctx;
		activeCwd = ctx.cwd;
		hostRegistration ??= registerSubagentHost(host);
		if (hostRegistration) {
			disposeHostStop ??= registerSubagentsHostStop((subagentId) => manager.abortSubtree(subagentId));
			disposeActiveDescendants ??= registerActiveDescendantsContributor(
				"subagents",
				() => manager.runningCountAllDepths() + activeWorkflowCount(),
			);
		}
		updateActivity();
		setProjectTrusted(ctx.isProjectTrusted?.() === true);
		invalidatePackageCache();
		clearSessionModelOverrides();
		reloadCustomAgents(false, ctx.cwd);
		if (ctx.hasUI && isInteractiveUiMode(ctx)) widget.setUICtx(ctx.ui);
		externalAgentTracker.start();
		manager.clearCompleted(true);
		if (!rpcHandle) {
			rpcHandle = registerRpcHandlers({
				events: pi.events,
				pi,
				getCtx: () => currentCtx,
				manager: {
					spawn: spawnTopLevel,
					awaitStartup: (id) => manager.awaitStartup(id),
					getRecord: (id) => manager.getRecord(id),
					abort: (id) => manager.abort(id),
					abortSubtree: (id) => manager.abortSubtree(id),
					consumeResult: (id) => {
						const record = resolveAgentRef(id);
						if (!record || record.owner || !isTopLevelAgent(record) || isActiveStatus(record.status)) return false;
						record.resultConsumed = true;
						cancelCompletion(record);
						return true;
					},
					steer: (id, message) => manager.steer(id, message),
					send: sendToAgent,
					reopen: reopenAgent,
					release: (id) => manager.release(id),
				},
			});
			pi.events.emit("subagents:ready", {});
		}
		if (cfg.schedulingEnabled && !scheduler.isActive()) startScheduler(ctx);
		resolveWorkflowCollisions(ctx);
		runWorkflowFlag(ctx);
	});

	const startMentioned = (ctx: ExtensionContext, type: string, message: string) => {
		reloadCustomAgents(false, ctx.cwd);
		return spawnTopLevel(pi, ctx, type, message, {
			description: describeMention(message),
			isBackground: true,
			inheritContext: getAgentConfig(type)?.inheritContext,
		});
	};

	pi.on("input", async (event, ctx) => {
		if (event.source === "extension" || cfg.agentMentionMode === "off") return { action: "continue" };
		const canDispatchDirectly = ctx.mode === "tui";
		if (!canDispatchDirectly && cfg.agentMentionMode !== "model") return { action: "continue" };

		const mention = parseMention(event.text);
		if (!mention) return { action: "continue" };
		if (isReservedHandle(mention.handle)) {
			return { action: "transform", text: mention.message, ...(event.images && { images: event.images }) };
		}

		const alias = stripAgentPrefix(mention.handle);
		const resolved = manager.resolveMention(mention.handle) ?? (alias ? manager.resolveMention(alias) : undefined);
		if (resolved && !canDispatchDirectly) return { action: "continue" };

		if (resolved?.kind === "live") {
			const record = resolved.record;
			const target = `@${record.alias ?? record.handle ?? mention.handle}`;
			if (isActiveStatus(record.status)) {
				record.resultConsumed = false;
				manager.steer(record.id, mention.message);
				ctx.ui.notify(`Sent to ${target}`, "info");
				return { action: "handled" };
			}
			if (manager.canResume(record)) {
				const resumedRecord = await startBackgroundResume(ctx, record, mention.message, {
					outputTranscript: getAgentConfig(record.type)?.outputTranscript ?? getOutputTranscriptDefault(),
					maxTurns: resumeTurnLimit(record),
				});
				ctx.ui.notify(
					resumedRecord ? `Resuming ${target}` : `Could not resume ${target} — it is still running.`,
					resumedRecord ? "info" : "warning",
				);
				return { action: "handled" };
			}
			if (worktreeLost(record)) {
				ctx.ui.notify(`Could not resume ${target} — its worktree no longer exists.`, "warning");
				return { action: "handled" };
			}
			if (record.sessionFile && !existsSync(record.sessionFile)) {
				ctx.ui.notify(`Could not resume ${target} — its session is gone.`, "warning");
				return { action: "handled" };
			}
		}

		if (resolved?.kind === "tombstone") {
			const entry = resolved.entry;
			const target = `@${entry.alias ?? entry.handle}`;
			reloadCustomAgents();
			const reopen = reopenTarget(entry.type, entry.sessionFile, entry.worktreeLost, { includeHidden: true });
			if (!reopen.ok) {
				if (reopen.gone) manager.dropTombstone(entry.handle);
				ctx.ui.notify(`Could not resume ${target} — ${reopen.reason}.`, "warning");
				return { action: "handled" };
			}
			try {
				const id = spawnResolved(pi, ctx, reopen.type, mention.message, {
					description: entry.description,
					reclaim: { handle: entry.handle, alias: entry.alias },
					resumeSessionFile: entry.sessionFile,
					isBackground: true,
				});
				await manager.awaitStartup(id);
				ctx.ui.notify(`Resuming ${target}`, "info");
			} catch (err) {
				ctx.ui.notify(`Could not resume ${target}: ${errorMessage(err)}`, "warning");
			}
			return { action: "handled" };
		}

		const type =
			resolveHandleToType(mention.handle, getAvailableTypes()) ?? (alias ? resolveHandleToType(alias, getAvailableTypes()) : undefined);
		if (!type) return { action: "continue" };

		const label = `@${handleBase(type)}`;
		if (cfg.agentMentionMode === "model") {
			ctx.ui.notify(`Prompting ${label}…`, "info");
			void runMentionClone({ ctx, type, message: mention.message, agentTool: registeredAgentTool }).then(async (result) => {
				if (result.spawned) return;
				try {
					const id = startMentioned(ctx, type, mention.message);
					await manager.awaitStartup(id);
					ctx.ui.notify(`Started ${label} directly — ${result.error}`, "warning");
				} catch (err) {
					ctx.ui.notify(`Could not start ${label}: ${errorMessage(err)}`, "error");
				}
			});
			return { action: "handled" };
		}

		try {
			const id = startMentioned(ctx, type, mention.message);
			await manager.awaitStartup(id);
			ctx.ui.notify(`Started ${label}`, "info");
		} catch (err) {
			ctx.ui.notify(`Could not start ${label}: ${errorMessage(err)}`, "error");
		}
		return { action: "handled" };
	});

	pi.on("ui_prompt_end", (_event, ctx) => {
		currentCtx = ctx;
		updateActivity();
	});
	pi.on("agent_settled", async (_event, ctx) => {
		currentCtx = ctx;
		updateActivity();
		outbox.onAgentEnd();
	});
	pi.on("session_before_switch", () => {
		clearSessionModelOverrides();
		reloadCustomAgents();
		manager.clearCompleted(true);
		scheduler.stop();
	});

	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		clearSessionModelOverrides();
		unsubscribeActivity();
		unsubscribeActiveCount();
		if (hostRegistration) pi.events.emit("pi-extensions:activity", { source: "subagents", activities: [] });
		if (rpcHandle) {
			for (const unsub of Object.values(rpcHandle)) unsub();
			rpcHandle = undefined;
		}
		disposeHostStop?.();
		disposeHostStop = undefined;
		disposeActiveDescendants?.();
		disposeActiveDescendants = undefined;
		currentCtx = undefined;
		releaseSubagentHost(hostRegistration);
		hostRegistration = undefined;
		scheduler.stop();
		for (const task of workflowTasks.values()) task.abortController.abort();
		workflowTasks.clear();
		manager.abortAll();
		groupJoin.dispose();
		deferredCompletions.clear();
		consumedCompletions.clear();
		externalAgentTracker.dispose();
		widget.dispose();
		outbox.dispose();
		await manager.dispose(pi, activeCwd);
		pi.events.emit("subagents:disposed", {});
	});

	const externalAgentTracker = new ExternalAgentTracker({
		ownerSessionId: () => currentCtx?.sessionManager?.getSessionId?.(),
		onChange: () => {
			if (currentCtx?.hasUI && externalAgentTracker.list().some((view) => view.agent.status === "running")) widget.ensureTimer();
			widget.update();
		},
	});
	const widget = new AgentWidget(
		manager,
		agentActivity,
		() => cfg.widgetMode,
		() => cfg.showCost,
		() => cfg.showModel,
		() => externalAgentTracker.list(),
	);

	function joinTurnGroup(id: string, joinMode: JoinMode | undefined): GroupMember | undefined {
		if (joinMode === "group" && currentCtx?.signal !== undefined) {
			const member = { id, executionId: manager.getRecord(id)?.executionId };
			turnGroupSpawns.push(member);
			return member;
		}
	}

	function undoTurnGroupJoin(member: GroupMember | undefined): void {
		if (!member) return;
		turnGroupSpawns = turnGroupSpawns.filter((candidate) => candidate !== member);
		deferredCompletions.delete(completionKey(member));
	}

	function registerTurnGroup() {
		const members = turnGroupSpawns;
		turnGroupSpawns = [];
		if (members.length < 2) {
			const captured = members.length === 1 ? deferredCompletions.get(completionKey(members[0])) : undefined;
			if (captured) {
				deferredCompletions.delete(completionKey(members[0]));
				if (captured.record.executionId === captured.executionId) {
					agentActivity.delete(captured.record.id);
					widget.markFinished(captured.record.id);
				}
				if (!wasConsumed(captured) && captured.record.notifyParent !== false && captured.individual) {
					outbox.add({ ids: [members[0].id], executionIds: [members[0].executionId], build: () => captured.individual! });
				}
			}
			return;
		}
		const groupId = `turn-${++turnGroupCounter}`;
		groupJoin.registerGroup(groupId, members);
		for (const member of members) {
			const captured = deferredCompletions.get(completionKey(member));
			deferredCompletions.delete(completionKey(member));
			const record = manager.getRecord(member.id);
			if (record && record.executionId === member.executionId) record.groupId = groupId;
			if (captured) groupJoin.onAgentComplete({ ...captured.record, ...member }, captured);
		}
	}

	const resumeTurnLimit = (record: AgentRecord, explicit?: number): number | undefined =>
		normalizeMaxTurns(getAgentConfig(record.type)?.maxTurns ?? explicit ?? record.invocation?.maxTurns ?? getDefaultMaxTurns());

	const wireOutputStream = (id: string, session: AgentSession, cwd: string, startIndex?: number, allowOverwrite = false): void => {
		const rec = manager.getRecord(id);
		if (rec?.outputFile && (allowOverwrite || !rec.outputCleanup)) {
			rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, cwd, startIndex);
		}
	};

	async function startBackgroundResume(
		ctx: ExtensionContext,
		existing: AgentRecord,
		prompt: string,
		opts: { outputTranscript: boolean; maxTurns?: number; toolCallId?: string },
	): Promise<AgentRecord | undefined> {
		const id = existing.id;
		const joinMode = resolveJoinMode(cfg.defaultJoinMode, true);
		existing.toolCallId = opts.toolCallId;
		if (joinMode) existing.joinMode = joinMode;
		if (opts.outputTranscript) {
			existing.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
			ensureOutputFile(existing.outputFile);
		}
		const transcriptAnchor = existing.session?.messages?.length ?? existing.messageCount ?? 0;
		const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(opts.maxTurns);
		bgState.session = existing.session;

		const previousExecutionId = existing.executionId;
		const resumePromise = manager.resume(id, prompt, undefined, {
			isBackground: true,
			maxTurns: opts.maxTurns,
			onTurnEnd: bgCallbacks.onTurnEnd,
			onToolActivity: bgCallbacks.onToolActivity,
			onAssistantUsage: bgCallbacks.onAssistantUsage,
			onSessionCreated: (session) => {
				bgState.session = session;
				wireOutputStream(id, session, ctx.cwd, session.messages?.length || transcriptAnchor);
			},
			onStarted: () => {
				const rec = manager.getRecord(id);
				if (rec?.session) wireOutputStream(id, rec.session, ctx.cwd, transcriptAnchor);
			},
		});
		const member = opts.toolCallId !== undefined && existing.executionId !== previousExecutionId ? joinTurnGroup(id, joinMode) : undefined;
		let record: AgentRecord | undefined;
		try {
			record = await resumePromise;
		} catch (err) {
			undoTurnGroupJoin(member);
			throw err;
		}
		if (!record) {
			undoTurnGroupJoin(member);
			return undefined;
		}
		agentActivity.set(id, bgState);
		widget.markRunning(id);
		widget.ensureTimer();
		widget.update();
		pi.events.emit("subagents:created", { id, type: existing.type, description: existing.description, isBackground: true });
		return record;
	}

	pi.on("tool_execution_start", async (_event, ctx) => {
		activeCwd = ctx.cwd;
		if (isInteractiveUiMode(ctx)) {
			widget.setUICtx(ctx.ui as UICtx);
			widget.onTurnStart();
		}
	});
	pi.on("turn_end", (event) => {
		registerTurnGroup();
		outbox.onTurnEnd(event.message.role === "assistant" ? event.message.stopReason : undefined);
	});
	pi.on("agent_end", () => outbox.onAgentEnd());

	const firstSentence = (text: string): string => {
		const match = text.match(/^.*?[.!?](?=\s|$)/s);
		return (match ? match[0] : text).replace(/\s+/g, " ").trim();
	};
	const buildTypeListText = () =>
		getAvailableTypes()
			.map((name) => {
				const c = getAgentConfig(name);
				return `- ${name}: ${c?.description ?? name}${c?.model ? ` (${c.model})` : ""} (Tools: ${formatToolsSuffix(c)})`;
			})
			.join("\n");
	const buildCompactTypeListText = () =>
		getAvailableTypes()
			.map((name) => {
				const c = getAgentConfig(name);
				return `- ${name}: ${firstSentence(c?.description ?? name)} (Tools: ${formatToolsSuffix(c)})`;
			})
			.join("\n");

	const settingsAppliers: SettingsAppliers = {
		setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
		setMaxConcurrentForeground: (n) => manager.setMaxConcurrentForeground(n),
		setMaxConcurrentNested: (n) => manager.setMaxConcurrentNested(n),
		setDefaultMaxTurns,
		setGraceTurns,
		setDefaultJoinMode: (m) => {
			cfg.defaultJoinMode = m;
		},
		setBackgroundByDefault: (b) => {
			cfg.backgroundByDefault = b;
		},
		setSchedulingEnabled: (b) => {
			cfg.schedulingEnabled = b;
		},
		setScopeModels: setScopeModelsEnabled,
		setStrictAgentFiles: (b) => {
			cfg.strictAgentFiles = b;
		},
		setDisableDefaultAgents: (b) => {
			setDefaultsDisabled(b);
			reloadCustomAgents();
		},
		setToolDescriptionMode: (m) => {
			cfg.toolDescriptionMode = m;
		},
		setFleetView: (b) => {
			cfg.fleetViewEnabled = b;
		},
		setAgentMentions: (m) => {
			cfg.agentMentionMode = m;
		},
		setRememberAgents,
		setWidgetMode: (m) => {
			cfg.widgetMode = m;
			widget.update();
		},
		setOutputTranscript: setOutputTranscriptDefault,
		setWorktreeIsolation: setWorktreeIsolationEnabled,
		setWorkflowsEnabled: (b) => {
			cfg.workflowsEnabled = b;
			cfg.workflowsPinned = true;
		},
		setMaxSubagentDepth,
		setFallbackSubagent,
		setReportUsage: (b) => {
			cfg.reportUsage = b;
			if (!b) pendingUsage.drain();
		},
		setShowCost: (b) => {
			cfg.showCost = b;
			widget.update();
		},
		setShowModel: (b) => {
			cfg.showModel = b;
			widget.update();
		},
		setViewerMarkdown: (m) => {
			cfg.viewerMarkdown = m;
		},
		setPackageAgents: setPackageAgentsGate,
		setPackageWorkflows: setPackageWorkflowsGate,
	};
	applyAndEmitLoaded(settingsAppliers, (event, payload) => pi.events.emit(event, payload));

	const scheduleParamShape = {
		schedule: Type.Optional(
			Type.String({
				description:
					"Opt-in only — fire later instead of now. Omit to run immediately (the default, almost always correct). " +
					'Formats: 6-field cron ("0 0 9 * * 1" = 9am Mon), interval ("5m"/"1h"), one-shot ("+10m" or ISO). ' +
					"Forces run_in_background; incompatible with inherit_context and resume. Returns job ID.",
			}),
		),
	};
	const scheduleParam: Partial<typeof scheduleParamShape> = cfg.schedulingEnabled ? scheduleParamShape : {};
	const scheduleGuideline = cfg.schedulingEnabled
		? `\n- Use \`schedule\` only when the user explicitly asked for scheduled / recurring / delayed execution (e.g. "every Monday", "in an hour"). Don't auto-schedule from vague intent like "monitor X" — run once now or ask.`
		: "";
	const isolationGuideline = isWorktreeIsolationEnabled()
		? `\n- Use isolation: "worktree" to give the agent its own git worktree (safe parallel file modifications); leave it unset, or pass "off", for none. The worktree is removed when the agent finishes; if it made changes, they are committed to a branch and the branch is named in the result.`
		: "";
	const isolationCompactGuideline = isWorktreeIsolationEnabled()
		? `\n- isolation: "worktree" gives the agent its own git worktree (removed on completion); changes land on a branch named in the result.`
		: "";

	const compactAgentToolDescription = `Launch an autonomous agent for complex tasks. Agent types:
${buildCompactTypeListText()}

Custom agents: .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global).

Notes:
- ${MODEL_SELECTION_GUIDANCE}
- description: 3-5 words. Prompts must be self-contained.
- Parallel work: multiple Agent calls in one message.
- run_in_background: true requires an explicit request. Never fabricate pending results.
- Results are hidden from the user; summarize them. Verify claimed code changes before reporting completion.
- resume continues a previous agent by ID; steer_subagent messages a running one.${isolationCompactGuideline}`;

	const fullAgentToolDescription = `Launch a new agent to handle complex, multi-step tasks autonomously. Each agent type has specific capabilities and tools available to it.

Available agent types and the tools they have access to:
${buildTypeListText()}

Custom agents can be defined in .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.

When using the Agent tool, specify a subagent_type parameter to select which agent type to use.

## When not to use

If the target is already known, use a direct tool — \`read\` for a known path, \`grep\`/\`find\` for a specific symbol or string. Reserve this tool for open-ended questions that span the codebase, or tasks that match an available agent type.

## Usage notes

- Always include a short (3-5 word) description summarizing what the agent will do (shown in UI).
- When you launch multiple agents for independent work, send them in a single message with multiple tool uses so they run concurrently. If the user specifies that they want you to run agents "in parallel", you MUST send a single message with multiple Agent tool use content blocks.
- When the agent is done, it returns a single message back to you. The result is not visible to the user — to show the user, send a text message with a concise summary.
- Trust but verify: an agent's summary describes what it intended to do, not necessarily what it did. When an agent writes or edits code, check the actual changes before reporting the work as done.
- Individual agents run in the foreground by default. Use \`run_in_background: true\` only when explicitly requested. Background agents notify on completion; do not sleep or poll while waiting.
- Use SubagentWorkflow only when the user explicitly opts into a multi-agent workflow.
- **Don't race**: after launching a background agent, you know nothing about its results. Never fabricate or predict them in any format — not as prose, summary, or structured output. The completion notification arrives in a later turn; it is never something you write yourself. If the user asks before it lands, say the agent is still running — give status, not a guess.
- Use resume with an agent ID to continue a previous agent's work. A new (non-resume) Agent call starts a fresh agent with no memory of prior runs, so the prompt must be self-contained.
- Use steer_subagent to send mid-run messages to a running background agent.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, etc.), since it is not aware of the user's intent.
- If an agent's description says it should be used proactively, try to use it without the user having to ask for it first.
- ${MODEL_SELECTION_GUIDANCE}
- Use thinking to control extended thinking level.
- Use inherit_context if the agent needs the parent conversation history.${isolationGuideline}${scheduleGuideline}

## Writing the prompt

Brief the agent like a smart colleague who just walked into the room — it hasn't seen this conversation, doesn't know what you've tried, doesn't understand why this task matters.
- Explain what you're trying to accomplish and why.
- Describe what you've already learned or ruled out.
- Give enough context about the surrounding problem that the agent can make judgment calls rather than just following a narrow instruction.
- If you need a short response, say so ("report in under 200 words").
- Lookups: hand over the exact command. Investigations: hand over the question — prescribed steps become dead weight when the premise is wrong.

Terse command-style prompts produce shallow, generic work.

**Never delegate understanding.** Don't write "based on your findings, fix the bug" or "based on the research, implement it." Those phrases push synthesis onto the agent instead of doing it yourself. Write prompts that prove you understood: include file paths, line numbers, what specifically to change.`;

	const renderToolDescriptionTemplate = (template: string): string => {
		const vars: Record<string, () => string> = {
			typeList: buildTypeListText,
			compactTypeList: buildCompactTypeListText,
			agentDir: getAgentDir,
			isolationGuideline: () => isolationGuideline,
			scheduleGuideline: () => scheduleGuideline,
		};
		return template.replace(/\{\{(\w+)\}\}/g, (raw, name: string) => {
			if (vars[name]) return vars[name]();
			console.warn(`[pi-subagents] agent-tool-description.md: unknown placeholder ${raw} left as-is`);
			return raw;
		});
	};

	const loadCustomToolDescription = (): string | undefined => {
		for (const filePath of [
			join(resolve(activeCwd ?? "."), ".pi", "agent-tool-description.md"),
			join(getAgentDir(), "agent-tool-description.md"),
		]) {
			try {
				if (!existsSync(filePath)) continue;
				const text = readFileSync(filePath, "utf-8").trim();
				if (text) return renderToolDescriptionTemplate(text);
				console.warn(`[pi-subagents] ${filePath} is empty — ignoring`);
			} catch (err) {
				console.warn(`[pi-subagents] failed to read ${filePath}: ${errorMessage(err)}`);
			}
		}
		return undefined;
	};

	const agentToolDescription = (() => {
		if (cfg.toolDescriptionMode === "compact") return compactAgentToolDescription;
		if (cfg.toolDescriptionMode === "custom") {
			const custom = loadCustomToolDescription();
			if (custom) return custom.includes(MODEL_SELECTION_GUIDANCE) ? custom : `${custom}\n\n${MODEL_SELECTION_GUIDANCE}`;
			console.warn('[pi-subagents] toolDescriptionMode is "custom" but no agent-tool-description.md found — using "full"');
		}
		return fullAgentToolDescription;
	})();

	const agentTool = defineTool({
		name: SUBAGENT_TOOL_NAMES.AGENT,
		label: "Agent",
		description:
			"Individual agents run foreground unless background is explicitly requested. Scripted multi-agent workflows require explicit user opt-in.\n\n" +
			agentToolDescription,
		promptSnippet: "Launch autonomous sub-agents for complex multi-step tasks",
		promptGuidelines: [
			"Use Agent proactively when it speeds up work or protects the main context window: launch parallel subagents in a single message for independent questions or disjoint code changes, and offload multi-file exploration or high-volume command/test output so only a compact summary returns to the main conversation. Importantly, avoid duplicating work that subagents are already doing — if you delegate research to a subagent, do not also perform the same searches yourself.",
			(() => {
				const available = getAvailableTypes();
				const roleClauses = [
					available.includes("recon")
						? "For broad codebase exploration or multi-file research (5+ files or 2+ independent areas), spawn Agent with subagent_type recon (in parallel when areas are independent)"
						: "For broad codebase exploration or research, spawn Agent with an appropriate subagent_type",
					available.includes("worker")
						? `for bounded or parallelizable implementation and empirical verification use worker (${isWorktreeIsolationEnabled() ? 'pass isolation: "worktree" when parallel writers could overlap, and ' : ""}pass inherit_context: true when the main conversation already holds the needed context)`
						: "",
				].filter(Boolean);
				return `${roleClauses.join("; ")}. Otherwise use direct tools (read, grep, find, edit) when the target path or symbol is already known or edits are small and tightly sequential.`;
			})(),
			"When an agent runs in the background, you will be notified on completion — do not poll or sleep waiting for it. Continue with other work instead.",
			"Trust but verify: an agent's summary describes intent, not outcome. When an agent writes or edits code, check the actual changes before reporting work as done.",
		],
		parameters: Type.Object({
			prompt: Type.String({ description: "The task for the agent to perform." }),
			description: Type.String({ description: "A short (3-5 word) description of the task (shown in UI)." }),
			name: Type.Optional(
				Type.String({
					description:
						'Optional memorable name for this agent, e.g. "auth-audit", so it can be addressed as `@name` at the prompt and by steer_subagent / get_subagent_result. Letters, digits, `_` and `-`. Worth setting when several agents of the same type run at once; omit for one-off work. The agent stays reachable by its type either way.',
				}),
			),
			subagent_type: Type.String({
				description: `The type of specialized agent to use. Available types: ${getAvailableTypes().join(", ")}. Custom agents from .pi/agents/*.md (project) or ${getAgentDir()}/agents/*.md (global) are also available.`,
			}),
			thinking: thinkingParam(`Thinking level: ${THINKING_LEVELS.join(", ")}. Overrides agent default.`),
			service_tier: serviceTierParam(
				'Optional service tier for OpenAI-compatible models: "fast"|"standard" (or raw "priority"|"default"|"flex"|"auto"). Frontmatter service_tier is authoritative when set.',
			),
			max_turns: maxTurnsParam("Maximum number of agentic turns before stopping. Omit or pass 0 for unlimited (default)."),
			run_in_background: Type.Optional(
				Type.Boolean({
					description:
						"Defaults to false — blocks and returns the full result inline. Set true only when background execution is explicitly requested; returns an ID and notifies on completion.",
				}),
			),
			resume: Type.Optional(
				Type.String({
					description:
						"Optional agent ID to resume from. Continues from previous context. Resumes in the foreground by default; pass run_in_background: true only for explicitly requested background execution. The resumed run gets a fresh max_turns budget. An agent can only be resumed once its current run has finished — use steer_subagent to reach one mid-run.",
				}),
			),
			isolated: Type.Optional(Type.Boolean({ description: "If true, agent gets no extension/MCP tools — only built-in tools." })),
			inherit_context: Type.Optional(
				Type.Boolean({ description: "If true, fork parent conversation into the agent. Default: false (fresh context)." }),
			),
			...isolationParam(isWorktreeIsolationEnabled()),
			...scheduleParam,
		}),

		execute: async (toolCallId, callParams, signal, onUpdate, ctx) => {
			activeCwd = ctx.cwd;
			if ("model" in callParams) return { ...textResult(MODEL_OVERRIDE_ERROR), isError: true };
			const normalized = normalizeAgentToolParams(callParams);
			if (!normalized.ok) return { ...textResult(normalized.error), isError: true };
			const normalizedCallParams = normalized.params;

			if (isInteractiveUiMode(ctx)) widget.setUICtx(ctx.ui as UICtx);
			reloadCustomAgents();

			const saved =
				normalizedCallParams.resume !== undefined &&
				!normalizedCallParams.schedule &&
				manager.getRecord(normalizedCallParams.resume) === undefined
					? findAgentRecordEntry(ctx, normalizedCallParams.resume)
					: undefined;
			let reopenOptions: { resumeSessionFile: string; reclaim: { id: string; handle?: string; alias?: string } } | undefined;
			if (saved !== undefined) {
				const reopen = reopenTarget(saved.type, saved.sessionFile, saved.worktreeLost);
				if (!reopen.ok) return textResult(`Agent "${saved.id}" cannot be resumed — ${reopen.reason}.`);
				reopenOptions = {
					resumeSessionFile: reopen.sessionFile,
					reclaim: { id: saved.id, handle: saved.handle, alias: saved.alias },
				};
			}
			const params: NormalizedAgentToolParams =
				saved === undefined
					? normalizedCallParams
					: {
							prompt: normalizedCallParams.prompt,
							description: saved.description,
							subagent_type: saved.type,
							run_in_background: normalizedCallParams.run_in_background,
							max_turns: normalizedCallParams.max_turns,
							isolation: undefined,
							schedule: undefined,
						};

			const rawType = params.subagent_type as SubagentType;
			const dispatch = resolveSpawnType(rawType);
			if (!dispatch.ok && !params.resume) return textResult(dispatch.message);
			const subagentType = dispatch.ok ? dispatch.type : rawType;
			const requestedType = (dispatch.ok && dispatch.fellBackFrom) || subagentType;
			const fallbackNote =
				dispatch.ok && dispatch.fellBackFrom !== undefined
					? `Note: Unknown agent type "${dispatch.fellBackFrom}" — using ${resolveType(subagentType) ? subagentType : "the fallback agent config"}.\n\n`
					: "";

			const displayName = getDisplayName(subagentType);
			const customConfig = getAgentConfig(subagentType);
			const toolServiceTier = params.service_tier;
			const resolvedConfig = resolveAgentInvocationConfig(
				customConfig,
				{ ...params, model: undefined },
				{
					worktreeAllowed: isWorktreeIsolationEnabled(),
					defaultRunInBackground: cfg.backgroundByDefault || hasSessionMode(ctx.sessionManager?.getSessionId?.(), "swarm"),
				},
			);
			let serviceTier = resolvedConfig.serviceTierFromParams ? toolServiceTier : resolvedConfig.serviceTier;

			let model = ctx.model;
			if (isCouncilAgentName(subagentType)) {
				try {
					model = resolvePinnedCouncilModel(ctx.modelRegistry, customConfig?.model, subagentType);
				} catch (err) {
					return textResult(errorMessage(err));
				}
			} else {
				model = resolveConfiguredModel(resolvedConfig.modelInput, ctx.model, ctx.modelRegistry);
			}

			const scopeVerdict = checkModelScope({
				model,
				cwd: ctx.cwd,
				modelRegistry: ctx.modelRegistry,
				callerSupplied: false,
				agentLabel: customConfig?.displayName ?? subagentType,
				modelInput: resolvedConfig.modelInput,
			});
			if (scopeVerdict.kind === "error") return textResult(scopeVerdict.message);
			if (scopeVerdict.kind === "warn") ctx.ui.notify(scopeVerdict.message, "warning");

			const { thinking, inheritContext, runInBackground, isolated, isolation } = resolvedConfig;
			if (serviceTier && model && !modelSupportsServiceTier(model)) {
				const label = `${model.provider}/${model.id}`;
				if (resolvedConfig.serviceTierFromParams) {
					return textResult(`Model "${label}" (api: ${model.api ?? "unknown"}) does not support service_tier "${serviceTier}".`);
				}
				if (!toolServiceTier && getActiveModelOverride(subagentType)) {
					serviceTier = undefined;
				} else {
					ctx.ui.notify(
						`Agent "${customConfig?.displayName ?? subagentType}" service_tier "${serviceTier}" ignored — model ${label} does not support service tiers`,
						"warning",
					);
					serviceTier = undefined;
				}
			}

			const outputTranscript = customConfig?.outputTranscript ?? getOutputTranscriptDefault();
			const attachTranscript = (rec: AgentRecord | undefined, agentId: string): void => {
				if (!rec || !outputTranscript) return;
				rec.outputFile = createOutputFilePath(ctx.cwd, agentId, ctx.sessionManager.getSessionId());
				if (reopenOptions) ensureOutputFile(rec.outputFile);
				else writeInitialEntry(rec.outputFile, agentId, params.prompt, ctx.cwd);
			};
			const transcriptAnchor = (session: AgentSession): number | undefined => (reopenOptions ? session.messages.length : undefined);

			const { modelName, modelId } = model ? describeModel(model) : { modelName: undefined, modelId: undefined };
			const effectiveMaxTurns = normalizeMaxTurns(resolvedConfig.maxTurns ?? getDefaultMaxTurns());
			const agentInvocation: AgentInvocation = {
				modelName: formatModelName(model) ?? modelName,
				modelId,
				thinking,
				serviceTier,
				requestedThinking: resolvedConfig.overridden?.thinking,
				maxTurns: normalizeMaxTurns(resolvedConfig.maxTurns),
				isolated,
				inheritContext: reopenOptions ? undefined : inheritContext,
				runInBackground,
				isolation: reopenOptions ? undefined : isolation,
			};
			const detailBase = buildDetailBase(subagentType, params.description, agentInvocation);
			const detailBaseFor = (rec: AgentRecord | undefined): DetailBase =>
				rec ? buildDetailBase(rec.type, rec.description, buildRecordInvocation(rec)) : detailBase;

			if (params.schedule) {
				if (!cfg.schedulingEnabled) {
					return textResult("Scheduling is disabled in this project. Enable via /agents → Settings → Scheduling.");
				}
				if (params.resume) return textResult("Cannot combine `schedule` with `resume` — schedules create fresh agents.");
				if (params.inherit_context) {
					return textResult("Cannot combine `schedule` with `inherit_context` — there is no parent conversation at fire time.");
				}
				if (params.run_in_background === false) {
					return textResult("Cannot combine `schedule` with `run_in_background: false` — scheduled jobs always run in background.");
				}
				if (!scheduler.isActive()) {
					return textResult("Scheduler is not active in this session yet. Try again after the session has fully started.");
				}
				try {
					const job = scheduler.addJob({
						name: params.description,
						description: params.description,
						schedule: params.schedule,
						subagent_type: requestedType,
						prompt: params.prompt,
						thinking,
						service_tier: serviceTier,
						max_turns: effectiveMaxTurns,
						isolated,
						isolation,
					});
					return textResult(
						`${fallbackNote}Scheduled "${job.name}" (id: ${job.id}, type: ${job.scheduleType}). ` +
							`Next run: ${scheduler.getNextRun(job.id) ?? "(unknown)"}. Manage via /agents → Scheduled jobs.`,
					);
				} catch (err) {
					return textResult(errorMessage(err));
				}
			}

			if (params.resume) {
				const existing = manager.getRecord(params.resume);
				if (!existing || existing.owner || !isTopLevelAgent(existing)) {
					return textResult(`Agent not found: "${params.resume}". It may have been cleaned up.`);
				}
				if (isActiveStatus(existing.status)) {
					if (runInBackground) {
						return textResult(
							`Agent "${params.resume}" is still ${existing.status} — it can only be resumed once its current run finishes.\n` +
								"Use steer_subagent to send it a message mid-run, or get_subagent_result to wait for it.",
						);
					}
					return textResult(`Failed to resume agent "${params.resume}".`);
				}
				if (!manager.canResume(existing)) {
					if (worktreeLost(existing)) return textResult(`Agent "${params.resume}" cannot be resumed — its worktree no longer exists.`);
					if (existing.sessionFile && !existsSync(existing.sessionFile)) {
						return textResult(`Agent "${params.resume}" cannot be resumed — its session is gone.`);
					}
					return textResult(`Agent "${params.resume}" has no active session to resume.`);
				}
				const resumeMaxTurns = resumeTurnLimit(existing, params.max_turns);

				if (runInBackground) {
					const record = await startBackgroundResume(ctx, existing, params.prompt, {
						outputTranscript,
						maxTurns: resumeMaxTurns,
						toolCallId,
					});
					if (!record) return textResult(`Failed to resume agent "${params.resume}".`);
					const isQueued = record.status === "queued";
					return textResult(
						`Agent ${isQueued ? "queued" : "resumed"} in background.\n` +
							`Agent ID: ${existing.id}\n` +
							(record.executionId ? `Execution ID: ${record.executionId}\n` : "") +
							`Type: ${existing.type}\n` +
							(record.outputFile ? `Output file: ${record.outputFile}\n` : "") +
							(isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
							"\nYou will be notified when this agent completes.\n" +
							"Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.",
						{
							...detailBaseFor(record),
							toolUses: record.toolUses,
							tokens: "",
							durationMs: 0,
							status: "background" as const,
							agentId: existing.id,
							...(record.executionId ? { executionId: record.executionId } : {}),
						},
					);
				}

				const { state: resumeState, callbacks: resumeCallbacks } = createActivityTracker(resumeMaxTurns);
				resumeState.session = existing.session;
				const fgAnchor = existing.session?.messages?.length ?? existing.messageCount ?? 0;
				agentActivity.set(existing.id, resumeState);
				widget.markRunning(existing.id);
				widget.ensureTimer();
				let record: AgentRecord | undefined;
				try {
					record = await manager.resume(params.resume, params.prompt, signal, {
						maxTurns: resumeMaxTurns,
						onTurnEnd: resumeCallbacks.onTurnEnd,
						onToolActivity: resumeCallbacks.onToolActivity,
						onSessionCreated: (session) => {
							resumeState.session = session;
							wireOutputStream(existing.id, session, ctx.cwd, session.messages?.length || fgAnchor);
						},
					});
				} finally {
					agentActivity.delete(existing.id);
					widget.markFinished(existing.id);
				}
				if (!record) return textResult(`Failed to resume agent "${params.resume}".`);
				if (record.status === "error") {
					return textResult(
						`Agent failed: ${record.error}${partialOutputSuffix(record)}`,
						buildDetails(detailBaseFor(record), record, resumeState),
					);
				}
				return textResult(
					`${record.result?.trim() || "No output."}\n\nAgent resumed${getForegroundOutcomeNote(record.status)}.`,
					buildDetails(detailBaseFor(record), record, resumeState),
				);
			}

			const commonSpawnOpts = {
				description: params.description,
				name: params.name,
				model,
				maxTurns: effectiveMaxTurns,
				isolated,
				inheritContext,
				thinkingLevel: thinking,
				serviceTier,
				isolation,
				invocation: agentInvocation,
				rootSessionId: ctx.sessionManager.getSessionId(),
				parentToolCallId: toolCallId,
				...reopenOptions,
			};

			if (runInBackground) {
				const { state: bgState, callbacks: bgCallbacks } = createActivityTracker(effectiveMaxTurns);
				let id: string;
				const origBgOnSession = bgCallbacks.onSessionCreated;
				bgCallbacks.onSessionCreated = (session: any) => {
					origBgOnSession(session);
					wireOutputStream(id, session, ctx.cwd, transcriptAnchor(session), true);
				};

				id = manager.spawn(pi, ctx, subagentType, params.prompt, {
					...commonSpawnOpts,
					isBackground: true,
					...bgCallbacks,
				});
				const joinMode = resolveJoinMode(cfg.defaultJoinMode, true);
				const record = manager.getRecord(id);
				if (record && joinMode) {
					record.joinMode = joinMode;
					record.toolCallId = toolCallId;
					attachTranscript(record, id);
				}
				const member = joinTurnGroup(id, joinMode);
				try {
					await manager.awaitStartup(id);
				} catch (err) {
					undoTurnGroupJoin(member);
					throw err;
				}
				agentActivity.set(id, bgState);
				widget.ensureTimer();
				widget.update();
				pi.events.emit("subagents:created", { id, type: subagentType, description: params.description, isBackground: true });

				const isQueued = record?.status === "queued";
				const recDetail = detailBaseFor(record);
				return textResult(
					`${fallbackNote}Agent ${isQueued ? "queued" : reopenOptions ? "resumed from its saved session" : "started"} in background.\n` +
						`Agent ID: ${id}\n` +
						(record?.executionId ? `Execution ID: ${record.executionId}\n` : "") +
						`Type: ${displayName}\n` +
						`Model: ${recDetail.modelName ?? "inherit"}\n` +
						`Thinking: ${recDetail.thinking ?? "inherit"}\n` +
						`Service tier: ${recDetail.serviceTier ?? "unpinned"}\n` +
						`Description: ${params.description}\n` +
						(record?.outputFile ? `Output file: ${record.outputFile}\n` : "") +
						(isQueued ? `Position: queued (max ${manager.getMaxConcurrent()} concurrent)\n` : "") +
						"\nYou will be notified when this agent completes.\n" +
						"Use get_subagent_result to retrieve full results, or steer_subagent to send it messages.\n" +
						"Do not duplicate this agent's work.",
					{
						...recDetail,
						toolUses: 0,
						tokens: "",
						durationMs: 0,
						status: "background" as const,
						agentId: id,
						...(record?.executionId ? { executionId: record.executionId } : {}),
					},
				);
			}

			let spinnerFrame = 0;
			const startedAt = Date.now();
			let fgId: string | undefined;
			let handoffId: string | undefined;
			let queuedAhead: number | undefined;

			const streamUpdate = () => {
				const fgRecord = fgId ? manager.getRecord(fgId) : undefined;
				const details: AgentDetails = {
					...detailBaseFor(fgRecord),
					toolUses: fgState.toolUses,
					tokens: fgRecord ? formatLifetimeTokens(fgRecord) : "",
					cost: fgRecord ? getLifetimeCost(fgRecord.lifetimeUsage) : 0,
					turnCount: fgState.turnCount,
					maxTurns: fgState.maxTurns,
					durationMs: Date.now() - startedAt,
					status: "running",
					activity:
						queuedAhead === undefined
							? describeActivity(fgState.activeTools, fgState.responseText)
							: `queued — waiting for a foreground slot${queuedAhead > 0 ? ` (${queuedAhead} ahead)` : ""}`,
					spinnerFrame: spinnerFrame % SPINNER.length,
					backgroundHint: handoffId !== undefined && activeForegroundIds.values().next().value === handoffId,
				};
				onUpdate?.({ content: [{ type: "text", text: `${fgState.toolUses} tool uses...` }], details: details as any });
			};

			const { state: fgState, callbacks: fgCallbacks } = createActivityTracker(effectiveMaxTurns, streamUpdate);
			const origOnSession = fgCallbacks.onSessionCreated;
			fgCallbacks.onSessionCreated = (session: any) => {
				origOnSession(session);
				if (queuedAhead !== undefined) {
					queuedAhead = undefined;
					streamUpdate();
				}
				const match = manager.listAgents().find((a) => a.session === session);
				if (match) {
					fgId = match.id;
					agentActivity.set(match.id, fgState);
					widget.ensureTimer();
					wireOutputStream(match.id, session, ctx.cwd, transcriptAnchor(session), true);
				}
			};

			const spinnerInterval = isInteractiveUiMode(ctx)
				? setInterval(() => {
						spinnerFrame++;
						streamUpdate();
					}, 80)
				: undefined;
			streamUpdate();

			let fgResult: { record: AgentRecord };
			try {
				fgResult = await manager.spawnAndWait(
					pi,
					ctx,
					subagentType,
					params.prompt,
					{
						...commonSpawnOpts,
						signal,
						onQueued: (_id, ahead) => {
							queuedAhead = ahead;
							streamUpdate();
						},
						...fgCallbacks,
					},
					(fgAgentId) => {
						attachTranscript(manager.getRecord(fgAgentId), fgAgentId);
						handoffId = fgAgentId;
						activeForegroundIds.add(fgAgentId);
					},
				);
			} finally {
				if (spinnerInterval) clearInterval(spinnerInterval);
				if (handoffId !== undefined) activeForegroundIds.delete(handoffId);
				if (fgId) {
					agentActivity.delete(fgId);
					widget.markFinished(fgId);
				}
			}

			const record = fgResult.record;
			const tokenText = formatLifetimeTokens(record);
			const details = buildDetails(detailBaseFor(record), record, fgState, { tokens: tokenText });
			if (record.status === "error") {
				return textResult(`${fallbackNote}Agent failed: ${record.error}${partialOutputSuffix(record)}`, details);
			}
			const durationMs = (record.completedAt ?? Date.now()) - record.startedAt;
			const costText = cfg.showCost ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
			const statsParts = [`${record.toolUses} tool uses`, tokenText, costText].filter(Boolean);
			return textResult(
				`${fallbackNote}Agent completed in ${formatMs(durationMs)} (${statsParts.join(", ")})${getForegroundOutcomeNote(record.status)}.\n\n` +
					(record.result?.trim() || "No output."),
				details,
			);
		},
	});

	function withUsageReporting<T extends { execute: (...args: any[]) => any }>(tool: T): T {
		return {
			...tool,
			execute: async (toolCallId: string | undefined, ...rest: any[]) => {
				const result = await tool.execute(toolCallId, ...rest);
				if (!cfg.reportUsage || !toolCallId) return result;
				const usage = pendingUsage.drain();
				return usage ? { ...result, usage } : result;
			},
		};
	}
	const registerToolReportingUsage = (tool: any): void => pi.registerTool(withUsageReporting(tool));
	const registeredAgentTool = withUsageReporting(agentTool);
	pi.registerTool(registeredAgentTool);

	async function runWorkflowTask(ctx: ExtensionContext, task: WorkflowTask): Promise<void> {
		updateActivity();
		try {
			const result = await runWorkflow({
				script: task.script,
				args: task.args,
				signal: task.abortController.signal,
				host: createWorkflowHost({
					pi,
					ctx,
					manager,
					signal: task.abortController.signal,
					rootSessionId: ctx.sessionManager.getSessionId(),
					workflowId: task.id,
					...(task.toolCallId !== undefined ? { toolCallId: task.toolCallId } : {}),
				}),
				onProgress: (entries) => {
					updateWorkflowProgressBatch(task, entries);
					updateActivity();
				},
				onControl: (control) => {
					task.control = control;
				},
				journal: {
					...(task.replay !== undefined ? { entries: task.replay } : {}),
					...(task.journalPath !== undefined ? { append: (entry: WorkflowJournalEntry) => appendJournal(task.journalPath!, entry) } : {}),
				},
			});
			completeWorkflowTask(task, result);
		} catch (err) {
			failWorkflowTask(task, errorMessage(err));
		} finally {
			updateActivity();
		}
	}

	function notifyWorkflowFinished(task: WorkflowTask) {
		if (shuttingDown) return;
		widget.update();
		const result = workflowResultText(task);
		const message = {
			content: formatWorkflowNotification(task),
			details: {
				id: task.id,
				executionId: task.id,
				type: "workflow",
				displayName: "Workflow",
				description: `Workflow ${task.workflowName ?? task.id}`,
				status: task.status === "completed" ? "completed" : task.status === "killed" ? "stopped" : "error",
				toolUses: task.totalToolCalls,
				turnCount: 0,
				totalTokens: task.totalTokens,
				durationMs: elapsedMs(task, Date.now()),
				error: task.error,
				resultPreview: result.length > 500 ? `${result.slice(0, 500)}…` : result,
			},
		};
		outbox.add({ ids: [task.id], executionIds: [task.id], build: () => message });
	}

	const workflowTool = defineTool({
		name: SUBAGENT_TOOL_NAMES.WORKFLOW,
		label: "SubagentWorkflow",
		description:
			"Use only when the user explicitly opts into a multi-agent workflow. For individual delegation use Agent in the foreground.\n\n" +
			renderToolDescriptionTemplate(fullWorkflowToolDescription),
		promptSnippet: "Run a deterministic script that orchestrates many subagents",
		promptGuidelines: [
			"Prefer `pipeline` over `parallel` — a barrier costs wall-clock whenever the stages are unevenly sized.",
			"A workflow runs in the background and notifies you when it finishes — do not poll or sleep waiting for it.",
		],
		parameters: Type.Object({
			script: Type.Optional(
				Type.String({
					maxLength: 524288,
					description: "Inline workflow source. Must begin with `export const meta = { name, description }`.",
				}),
			),
			scriptPath: Type.Optional(
				Type.String({
					description:
						"Path to a workflow script file, absolute or relative to the project. Takes precedence over `script` — this is how you re-run an edited workflow.",
				}),
			),
			name: Type.Optional(
				Type.String({
					description:
						"Name of a saved workflow — `<name>.js` in .pi/workflows/, .agents/workflows/ or the user's agent dir. Lowest precedence: `scriptPath` and `script` both win over it.",
				}),
			),
			args: Type.Optional(Type.Any({ description: "Exposed to the script as the global `args`, verbatim. Must be JSON-shaped." })),
			resumeFromRunId: Type.Optional(
				Type.String({
					pattern: "^wf_[a-z0-9-]{6,}$",
					description:
						"Run id of an earlier workflow in this session. Its unchanged leading agent() calls return their recorded results instantly; the first changed or failed call, and everything after it, runs live. Same script and args means nothing re-runs.",
				}),
			),
			title: Type.Optional(Type.String({ description: "Ignored — set the workflow title in the script's `meta` block." })),
			description: Type.Optional(Type.String({ description: "Ignored — set the workflow description in the script's `meta` block." })),
		}),

		execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
			const resumeFrom = resolveResumeTarget(params.resumeFromRunId, workflowTasks);
			if (resumeFrom !== undefined && !resumeFrom.ok) return textResult(resumeFrom.message);
			const resolved = resolveWorkflowScript(
				params.script === undefined && params.scriptPath === undefined && params.name === undefined && resumeFrom !== undefined
					? { scriptPath: resumeFrom.scriptPath }
					: params,
				ctx.cwd,
			);
			if (!resolved.ok) return textResult(resolved.message);

			let meta: WorkflowMeta;
			try {
				meta = extractMeta(resolved.script).meta;
			} catch (err) {
				return textResult(errorMessage(err));
			}

			const runId = workflowRunId();
			let savedPath: string | undefined;
			let journalPath: string | undefined;
			try {
				const dir = sessionTaskDir(ctx.cwd, ctx.sessionManager.getSessionId());
				savedPath = join(dir, `${runId}.workflow.js`);
				writeFileSync(savedPath, resolved.script, "utf-8");
				journalPath = join(dir, `${runId}.workflow.jsonl`);
			} catch (err) {
				savedPath = undefined;
				journalPath = undefined;
				console.warn(`[pi-subagents] could not persist workflow script: ${errorMessage(err)}`);
			}

			const replay = resumeFrom !== undefined ? readJournal(resumeFrom.journalPath) : undefined;
			const task = createWorkflowTask({
				id: runId,
				script: resolved.script,
				scriptPath: resolved.scriptPath ?? savedPath,
				args: params.args,
				meta,
				toolCallId,
				...(journalPath !== undefined ? { journalPath } : {}),
				...(replay !== undefined && replay.length > 0 ? { replay, resumedFrom: resumeFrom!.runId } : {}),
			});
			workflowTasks.set(runId, task);
			widget.update();
			void runWorkflowTask(ctx, task).then(() => notifyWorkflowFinished(task));

			return {
				content: [
					{
						type: "text" as const,
						text:
							`Workflow "${meta.name}" started in the background.\n` +
							`Task ID: ${runId}\n` +
							(task.scriptPath ? `Script: ${task.scriptPath}\n` : "") +
							(task.resumedFrom !== undefined
								? `Resuming ${task.resumedFrom}: ${task.replay?.length ?? 0} recorded call(s) available to replay.\n`
								: params.resumeFromRunId !== undefined
									? `Nothing to replay from ${params.resumeFromRunId} — every agent runs live.\n`
									: "") +
							"\nYou will be notified when it finishes — do NOT poll or sleep waiting for it.\n" +
							"To iterate, edit the script file and call SubagentWorkflow again with scriptPath.",
					},
				],
				details: { taskId: runId },
			};
		},
	});
	if (cfg.workflowsEnabled) pi.registerTool(workflowTool);

	const notifyOrWarn = (ctx: ExtensionContext, message: string, level: "info" | "warning" = "warning") => {
		if (ctx.hasUI) ctx.ui.notify(message, level);
		else console.warn(`[pi-subagents] ${message}`);
	};

	let collisionsChecked = false;
	function resolveWorkflowCollisions(ctx: ExtensionContext): void {
		if (collisionsChecked) return;
		collisionsChecked = true;
		try {
			if (!cfg.workflowsEnabled) return;
			const verdict = decideWorkflowCollision({
				tools: pi.getAllTools(),
				ownDescription: workflowTool.description,
				pinned: cfg.workflowsPinned,
			});
			if (verdict.kind === "none") return;
			if (verdict.kind === "report") {
				notifyOrWarn(ctx, verdict.message);
				return;
			}
			cfg.workflowsEnabled = false;
			widget.update();
			notifyOrWarn(ctx, verdict.message);
			if (!verdict.withdraw) return;
			const active = pi.getActiveTools();
			if (active.includes(SUBAGENT_TOOL_NAMES.WORKFLOW)) {
				pi.setActiveTools(active.filter((name) => name !== SUBAGENT_TOOL_NAMES.WORKFLOW));
			}
		} catch {
			/* getAllTools/setActiveTools unavailable in some hosts */
		}
	}

	let workflowFlagHandled = false;
	function runWorkflowFlag(ctx: ExtensionContext): void {
		if (workflowFlagHandled) return;
		const flag = pi.getFlag(WORKFLOW_FILE_FLAG);
		if (flag === undefined || flag === false) return;
		workflowFlagHandled = true;
		if (!cfg.workflowsEnabled) {
			notifyOrWarn(
				ctx,
				`--${WORKFLOW_FILE_FLAG} ignored: workflows are off. Turn them on in /agents → Settings → Workflows, or set \`"workflowsEnabled": true\` in .pi/subagents.json.`,
			);
			return;
		}
		if (typeof flag !== "string" || flag.trim() === "") {
			notifyOrWarn(ctx, `--${WORKFLOW_FILE_FLAG} needs a path: --${WORKFLOW_FILE_FLAG}=<path>`);
			return;
		}
		const filePath = isAbsolute(flag.trim()) ? flag.trim() : join(ctx.cwd, flag.trim());
		let script: string;
		try {
			script = readFileSync(filePath, "utf-8");
		} catch (err) {
			notifyOrWarn(ctx, `Could not read ${filePath}: ${errorMessage(err)}`);
			return;
		}
		let meta: WorkflowMeta;
		try {
			meta = extractMeta(script).meta;
		} catch (err) {
			notifyOrWarn(ctx, errorMessage(err));
			return;
		}
		const task = createWorkflowTask({ id: workflowRunId(), script, scriptPath: filePath, meta });
		workflowTasks.set(task.id, task);
		widget.update();
		notifyOrWarn(ctx, `Running workflow ${meta.name}…`, "info");
		void runWorkflowTask(ctx, task).then(() => {
			if (shuttingDown) return;
			pi.appendEntry<WorkflowEntryData>(WORKFLOW_ENTRY_TYPE, workflowEntryData(task));
			pi.sendMessage(
				{ customType: "workflow-result", content: formatWorkflowNotification(task), display: false },
				{ deliverAs: "nextTurn" },
			);
			widget.update();
		});
	}

	registerToolReportingUsage(
		defineTool({
			name: SUBAGENT_TOOL_NAMES.GET_RESULT,
			label: "Get Agent Result",
			description:
				"Check status and retrieve a background agent's full result — its completion notification carries only a preview. Use the agent ID returned by Agent.",
			promptSnippet: "Check status and retrieve results from a background agent",
			parameters: Type.Object({
				agent_id: Type.String({
					description:
						"The agent ID to check. The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
				}),
				wait: Type.Optional(Type.Boolean({ description: "If true, wait for the agent to complete before returning. Default: false." })),
				verbose: Type.Optional(
					Type.Boolean({ description: "If true, include the agent's full conversation (messages + tool calls). Default: false." }),
				),
			}),
			execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
				const record = resolveAgentRef(params.agent_id);
				if (!record) {
					const tombstone = manager.resolveMention(params.agent_id);
					const savedId = tombstone?.kind === "tombstone" ? tombstone.entry.id : params.agent_id;
					const saved = findAgentRecordEntry(ctx, savedId, tombstone === undefined);
					if (saved) {
						cancelCompletion(saved);
						return textResult(formatSavedAgentRecord(saved));
					}
				}
				if (!record || record.owner || !isTopLevelAgent(record)) {
					return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
				}
				if (params.wait && isActiveStatus(record.status)) {
					await waitForRecordSettlement(record, (id) => manager.awaitStartup(id), signal, QUEUE_WAIT_POLL_MS);
				}

				const tokens = formatLifetimeTokens(record);
				const contextPercent = getSessionContextPercent(record.session) ?? record.contextPercent ?? null;
				const { identity, tags } = buildInvocationTags(buildRecordInvocation(record));
				const invocationParts = [identity, ...tags].filter((part): part is string => Boolean(part));
				const costText = cfg.showCost ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
				const statsParts = [
					`Tool uses: ${record.toolUses}`,
					tokens,
					costText ? `Cost: ${costText}` : "",
					contextPercent !== null ? `Context: ${Math.round(contextPercent)}%` : "",
					record.compactionCount ? `Compactions: ${record.compactionCount}` : "",
					`Duration: ${formatDuration(record.startedAt, record.completedAt)}`,
				].filter(Boolean);

				let output =
					`Agent: ${record.id}\n` +
					`Type: ${getDisplayName(record.type)} | ${invocationParts.join(" | ")}\n` +
					`Status: ${record.status}${getStatusNote(record.status)} | ${statsParts.join(" | ")}\n` +
					`Description: ${record.description}\n\n` +
					(record.status === "running"
						? "Agent is still running. Use wait: true or check back later."
						: record.status === "error"
							? `Error: ${record.error}${partialOutputSuffix(record)}`
							: record.result?.trim() || "No output.");

				if (!isActiveStatus(record.status)) {
					record.resultConsumed = true;
					cancelCompletion(record);
				}
				if (params.verbose) {
					const conversation = getRecordConversation(record);
					if (conversation) output += `\n\n--- Agent Conversation ---\n${conversation}`;
				}
				return textResult(output);
			},
		}),
	);

	registerToolReportingUsage(
		defineTool({
			name: SUBAGENT_TOOL_NAMES.STEER,
			label: "Steer Agent",
			description:
				"Send a steering message to a running agent. The message will interrupt the agent after its current tool execution " +
				"and be injected into its conversation, allowing you to redirect its work mid-run. Only works on running agents.",
			promptSnippet: "Send a steering message to redirect a running background agent",
			parameters: Type.Object({
				agent_id: Type.String({
					description:
						"The agent ID to steer (must be currently running). The agent's handle also works — its `name` if you gave it one, otherwise its type (`explore`, `explore-2`).",
				}),
				message: Type.String({
					description: "The steering message to send. This will appear as a user message in the agent's conversation.",
				}),
			}),
			execute: async (_toolCallId, params) => {
				const record = resolveAgentRef(params.agent_id);
				if (!record || record.owner || !isTopLevelAgent(record)) {
					return textResult(`Agent not found: "${params.agent_id}". It may have been cleaned up.`);
				}
				if (record.status !== "running") {
					return textResult(`Agent "${params.agent_id}" is not running (status: ${record.status}). Cannot steer a non-running agent.`);
				}
				if (!record.session) {
					(record.pendingSteers ??= []).push(params.message);
					pi.events.emit("subagents:steered", { id: record.id, message: params.message });
					return textResult(`Steering message queued for agent ${record.id}. It will be delivered once the session initializes.`);
				}
				try {
					await steerAgent(record.session, params.message);
					pi.events.emit("subagents:steered", { id: record.id, message: params.message });
					const contextPercent = getSessionContextPercent(record.session) ?? record.contextPercent ?? null;
					const stateParts = [
						formatLifetimeTokens(record),
						cfg.showCost ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "",
						`${record.toolUses} tool ${record.toolUses === 1 ? "use" : "uses"}`,
						contextPercent !== null ? `context ${Math.round(contextPercent)}% full` : "",
						record.compactionCount ? `${record.compactionCount} compaction${record.compactionCount === 1 ? "" : "s"}` : "",
					].filter(Boolean);
					return textResult(
						`Steering message sent to agent ${record.id}. The agent will process it after its current tool execution.\n` +
							`Current state: ${stateParts.join(" · ")}`,
					);
				} catch (err) {
					return textResult(`Failed to steer agent: ${errorMessage(err)}`);
				}
			},
		}),
	);

	// ---- /agents command ----

	const formatOverrideBadge = (name: string): string => {
		const active = getActiveModelOverride(name);
		return !active ? "" : active.scope === "session" ? " [session override]" : " [override]";
	};
	const formatAgentModelRow = (name: string): string => `${name} — ${getAgentConfig(name)?.model ?? "inherit"}${formatOverrideBadge(name)}`;
	const getVisibleNonCouncilAgents = (): string[] => getAllTypes().filter((name) => !isCouncilAgentName(name));

	type OverrideAction = { kind: "model"; model: string } | { kind: "inherit" } | { kind: "reset" };

	function applyModelOverrideAction(ctx: ExtensionCommandContext, name: string, action: OverrideAction, scope: ModelOverrideScope): void {
		if (action.kind === "reset") {
			clearAgentModelOverride(name, scope === "session" ? "session" : "all");
			reloadCustomAgents();
			const effectiveLabel = getAgentConfig(name)?.model ?? "inherit parent model";
			ctx.ui.notify(
				scope === "session" && getActiveModelOverride(name)
					? `${name} session model override cleared (now using ${effectiveLabel})`
					: `${name} model reset to default (${effectiveLabel})`,
				"info",
			);
			return;
		}
		try {
			setAgentModelOverride(name, action.kind === "inherit" ? { mode: "inherit" } : { mode: "model", model: action.model }, scope);
		} catch (err) {
			ctx.ui.notify(errorMessage(err), "warning");
			return;
		}
		reloadCustomAgents();
		ctx.ui.notify(
			action.kind === "inherit"
				? `${name} model set to inherit parent model (${scope})`
				: `${name} model set to ${action.model}${scope === "session" ? " (this session)" : ""}`,
			"info",
		);
	}

	async function promptAgentModelPicker(
		ctx: ExtensionCommandContext,
		name: string,
		scope: ModelOverrideScope = "persistent",
	): Promise<void> {
		const currentModel = getAgentConfig(name)?.model;
		const resolvedCurrent = currentModel && ctx.modelRegistry ? resolveModel(currentModel, ctx.modelRegistry) : undefined;
		const effectiveCurrent =
			resolvedCurrent && typeof resolvedCurrent !== "string" ? `${resolvedCurrent.provider}/${resolvedCurrent.id}` : currentModel;
		const modelSpecs = collectAvailableModelSpecs(ctx.modelRegistry);
		const currentIdx = effectiveCurrent ? modelSpecs.findIndex((spec) => spec.toLowerCase() === effectiveCurrent.toLowerCase()) : -1;
		if (currentIdx > 0) modelSpecs.unshift(...modelSpecs.splice(currentIdx, 1));

		const actionByOption = new Map<string, OverrideAction>();
		const options: string[] = [];
		for (const spec of modelSpecs) {
			const label = effectiveCurrent !== undefined && spec.toLowerCase() === effectiveCurrent.toLowerCase() ? `${spec} (current)` : spec;
			options.push(label);
			actionByOption.set(label, { kind: "model", model: spec });
		}
		options.push("Inherit parent session model");
		actionByOption.set("Inherit parent session model", { kind: "inherit" });
		if (getActiveModelOverride(name)) {
			options.push("Reset to agent default");
			actionByOption.set("Reset to agent default", { kind: "reset" });
		}

		const choice = await ctx.ui.select(`Select model for ${name}${scope === "session" ? " (this session)" : ""}`, options);
		if (!choice) return;
		const normalizedChoice = choice.endsWith(" (current)") ? choice.slice(0, -" (current)".length) : choice;
		const action =
			actionByOption.get(choice) ??
			(modelSpecs.includes(normalizedChoice) ? { kind: "model" as const, model: normalizedChoice } : undefined);
		if (action) applyModelOverrideAction(ctx, name, action, scope);
	}

	function snapshotSettings() {
		return {
			maxConcurrent: manager.getMaxConcurrent(),
			maxConcurrentForeground: manager.getMaxConcurrentForeground(),
			maxConcurrentNested: manager.getMaxConcurrentNested(),
			defaultMaxTurns: getDefaultMaxTurns() ?? 0,
			graceTurns: getGraceTurns(),
			defaultJoinMode: cfg.defaultJoinMode,
			backgroundByDefault: cfg.backgroundByDefault,
			schedulingEnabled: cfg.schedulingEnabled,
			scopeModels: isScopeModelsEnabled(),
			strictAgentFiles: cfg.strictAgentFiles,
			disableDefaultAgents: isDefaultsDisabled(),
			toolDescriptionMode: cfg.toolDescriptionMode,
			fleetView: cfg.fleetViewEnabled,
			agentMentions: cfg.agentMentionMode,
			rememberAgents: getRememberAgents(),
			widgetMode: cfg.widgetMode,
			outputTranscript: getOutputTranscriptDefault(),
			worktreeIsolation: isWorktreeIsolationEnabled(),
			workflowsEnabled: cfg.workflowsPinned ? cfg.workflowsEnabled : undefined,
			maxSubagentDepth: getMaxSubagentDepth(),
			fallbackSubagent: getFallbackSubagent(),
			reportUsage: cfg.reportUsage,
			showCost: cfg.showCost,
			showModel: cfg.showModel,
			viewerMarkdown: cfg.viewerMarkdown,
			packageAgents: getPackageAgentsGate(),
			packageWorkflows: getPackageWorkflowsGate(),
		} satisfies SubagentsSettings;
	}
	type _NoMissingSettingsKeys =
		Exclude<keyof SubagentsSettings, keyof ReturnType<typeof snapshotSettings>> extends never
			? true
			: ["snapshotSettings() is missing a SubagentsSettings key"];
	const _settingsSnapshotIsComplete: _NoMissingSettingsKeys = true;
	void _settingsSnapshotIsComplete;

	function validateConfigurableAgent(rawAgent: string, ctx: ExtensionCommandContext): string | undefined {
		if (isCouncilAgentName(rawAgent)) {
			ctx.ui.notify(`Council advisor "${rawAgent.trim().toLowerCase()}" has a pinned model and cannot be overridden.`, "warning");
			return undefined;
		}
		const resolved = resolveType(rawAgent);
		if (!resolved || isCouncilAgentName(resolved)) {
			ctx.ui.notify(`Unknown agent "${rawAgent}". Available agents: ${getVisibleNonCouncilAgents().join(", ") || "(none)"}.`, "warning");
			return undefined;
		}
		return resolved;
	}

	function resolveModelOverrideSpec(
		rawInput: string,
		registry?: ModelRegistry,
	): { ok: true; model: string } | { ok: false; message: string } {
		const input = rawInput.trim();
		const available = (registry?.getAvailable?.() ?? []) as Array<{ provider: string; id: string }>;
		const fullNames = available.map((m) => `${m.provider}/${m.id}`);
		const notFound = (matchers: string[]) => {
			const suggestions = fullNames.filter((full) => matchers.some((m) => full.toLowerCase().includes(m))).slice(0, 5);
			const suffix = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
			return { ok: false as const, message: `Model "${input}" was not found in available models.${suffix}` };
		};

		if (input.includes("/")) {
			const slashIdx = input.indexOf("/");
			const providerPart = input.slice(0, slashIdx).trim();
			const modelPart = input.slice(slashIdx + 1).trim();
			if (!providerPart || !modelPart.replace(/\//g, "").trim()) {
				return { ok: false, message: `Invalid model "${input}": expected "provider/model".` };
			}
			if (available.length === 0) return { ok: true, model: `${providerPart}/${modelPart}` };
			const exact = fullNames.find((f) => f === input) ?? fullNames.find((f) => f.toLowerCase() === input.toLowerCase());
			return exact ? { ok: true, model: exact } : notFound([input.toLowerCase(), modelPart.toLowerCase()]);
		}

		const lowerInput = input.toLowerCase();
		const matches = available.filter((m) => m.id?.toLowerCase() === lowerInput);
		if (matches.length === 1) return { ok: true, model: `${matches[0].provider}/${matches[0].id}` };
		if (matches.length > 1) {
			return {
				ok: false,
				message: `Model "${input}" matches multiple providers: ${matches.map((m) => `${m.provider}/${m.id}`).join(", ")}. Specify provider/model explicitly.`,
			};
		}
		return notFound([lowerInput]);
	}

	async function handleAgentsModelCommand(tokensAfterModel: string[], ctx: ExtensionCommandContext): Promise<void> {
		reloadCustomAgents();
		let hasSessionFlag = false;
		const positionals: string[] = [];
		for (const tok of tokensAfterModel) {
			if (tok === "--session" || tok === "-s") hasSessionFlag = true;
			else if (tok.startsWith("-")) {
				ctx.ui.notify(`Unknown flag "${tok}". Supported flags: --session (-s).`, "warning");
				return;
			} else positionals.push(tok);
		}
		if (positionals.length > 2) {
			ctx.ui.notify("Usage: /agents model [<agent> [<provider/model> | inherit | default]] [--session]", "warning");
			return;
		}

		const scope: ModelOverrideScope = hasSessionFlag ? "session" : "persistent";
		if (positionals.length === 0) {
			const names = getVisibleNonCouncilAgents();
			if (names.length === 0) {
				ctx.ui.notify("No configurable agents found.", "info");
				return;
			}
			if (!ctx.hasUI) {
				ctx.ui.notify(names.map(formatAgentModelRow).join("\n"), "info");
				return;
			}
			const rowByLabel = new Map(names.map((n) => [formatAgentModelRow(n), n]));
			const chosen = await ctx.ui.select("Select agent to configure model", [...rowByLabel.keys()]);
			if (!chosen) return;
			const chosenAgent = rowByLabel.get(chosen) ?? names.find((n) => chosen === n || chosen.startsWith(`${n} — `));
			if (chosenAgent) await promptAgentModelPicker(ctx, chosenAgent, scope);
			return;
		}

		const agentName = validateConfigurableAgent(positionals[0], ctx);
		if (!agentName) return;
		if (positionals.length === 1) {
			if (ctx.hasUI) await promptAgentModelPicker(ctx, agentName, scope);
			else ctx.ui.notify(formatAgentModelRow(agentName), "info");
			return;
		}

		const target = positionals[1].trim();
		const lowerTarget = target.toLowerCase();
		if (lowerTarget === "default" || lowerTarget === "reset" || lowerTarget === "clear") {
			applyModelOverrideAction(ctx, agentName, { kind: "reset" }, scope);
			return;
		}
		if (lowerTarget === "inherit" || lowerTarget === "parent") {
			applyModelOverrideAction(ctx, agentName, { kind: "inherit" }, scope);
			return;
		}
		const resolved = resolveModelOverrideSpec(target, ctx.modelRegistry);
		if (!resolved.ok) {
			ctx.ui.notify(resolved.message, "warning");
			return;
		}
		applyModelOverrideAction(ctx, agentName, { kind: "model", model: resolved.model }, scope);
	}

	function getAgentsArgumentCompletions(prefix: string): CommandCompletionItem[] | null {
		const words = prefix.trimStart().split(/\s+/);
		const last = words.pop() ?? "";
		const lowerLast = last.toLowerCase();

		if (words.length === 0) {
			if (lowerLast !== "model" && "model".startsWith(lowerLast)) {
				return [{ value: "model", label: "model", description: "Configure subagent model overrides" }];
			}
			return null;
		}
		if (words[0]?.toLowerCase() !== "model") return null;

		const afterModel = words.slice(1);
		const hasSessionAlready = afterModel.includes("--session") || afterModel.includes("-s");
		const positionals = afterModel.filter((w) => w !== "--session" && w !== "-s");
		const toItems = (matches: string[]) => (matches.length > 0 ? matches.map((c) => ({ value: [...words, c].join(" "), label: c })) : null);

		if (positionals.length === 0) {
			reloadCustomAgents();
			const agents = getVisibleNonCouncilAgents();
			if (agents.some((a) => a.toLowerCase() === lowerLast)) return null;
			return toItems(agents.filter((a) => a.toLowerCase().startsWith(lowerLast)));
		}
		if (positionals.length === 1) {
			const keywords = ["default", "inherit", ...(hasSessionAlready ? [] : ["--session"])];
			const modelSpecs = collectAvailableModelSpecs(currentCtx?.modelRegistry);
			const candidates = [...keywords, ...modelSpecs];
			if (candidates.some((c) => c.toLowerCase() === lowerLast)) return null;
			const prefixMatches = candidates.filter((c) => c.toLowerCase().startsWith(lowerLast));
			const substringMatches = lowerLast
				? modelSpecs.filter((c) => !c.toLowerCase().startsWith(lowerLast) && c.toLowerCase().includes(lowerLast))
				: [];
			return toItems([...prefixMatches, ...substringMatches]);
		}
		if (
			positionals.length === 2 &&
			!hasSessionAlready &&
			lowerLast !== "--session" &&
			lowerLast !== "-s" &&
			"--session".startsWith(lowerLast)
		) {
			return toItems(["--session"]);
		}
		return null;
	}

	pi.registerCommand("agents", {
		description: "Manage agents",
		getArgumentCompletions: getAgentsArgumentCompletions,
		handler: async (args, ctx) => {
			activeCwd = ctx.cwd;
			pi.appendEntry("pi-extensions.command", { command: "agents", kind: "extension", extension: "subagents" });
			const trimmed = args.trim();
			if (!trimmed) {
				reloadCustomAgents(false, ctx.cwd);
				const records = manager.listAgents();
				const external = externalAgentTracker.list();
				const types = getAvailableTypes();
				const lines: string[] = records.length
					? [`Subagents (${records.length}):`, ...records.map((r) => `  - [${r.status}] ${r.id} (${r.type}): ${r.description}`)]
					: ["No active or recent subagents in this session."];
				if (external.length) {
					lines.push(
						`External agents (${external.length}):`,
						...external.map((v) => `  - [${v.agent.status}] ${v.agent.name} (${v.agent.role})`),
					);
				}
				lines.push(
					`Available types (${types.length}): ${types.map((t) => `${t}${formatOverrideBadge(t)}`).join(", ")}`,
					"Use `/agents model [<agent> [<provider/model> | inherit | default]] [--session]` to manage model overrides.",
				);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			const tokens = trimmed.split(/\s+/);
			const sub = tokens[0].toLowerCase();
			if (sub === "model") {
				await handleAgentsModelCommand(tokens.slice(1), ctx);
			} else if (sub === "settings") {
				const s = snapshotSettings();
				ctx.ui.notify(
					[
						`Subagents settings (default scope: ${defaultSettingsScope(ctx.cwd)}):`,
						`  maxConcurrent=${s.maxConcurrent}, maxConcurrentForeground=${s.maxConcurrentForeground}, maxConcurrentNested=${s.maxConcurrentNested}`,
						`  defaultMaxTurns=${s.defaultMaxTurns ?? 0}, graceTurns=${s.graceTurns}, maxSubagentDepth=${s.maxSubagentDepth}`,
						`  defaultJoinMode=${s.defaultJoinMode}, backgroundByDefault=${s.backgroundByDefault}, workflowsEnabled=${s.workflowsEnabled}`,
						`  schedulingEnabled=${s.schedulingEnabled}, worktreeIsolation=${s.worktreeIsolation}, widgetMode=${s.widgetMode}`,
					].join("\n"),
					"info",
				);
			} else {
				ctx.ui.notify(
					`Unknown /agents subcommand "${tokens[0]}". Usage: /agents [model [<agent> [<provider/model> | inherit | default]] [--session] | settings]`,
					"warning",
				);
			}
		},
	});
}
