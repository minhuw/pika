import type { Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildAgentRegistry, getAgentConfigIn, getAvailableTypesIn, resolveEnabledTypeIn, resolveTypeIn } from "./agent-types.js";
import { loadCustomAgents } from "./custom-agents.js";
import { errorMessage, isActiveStatus, resolveConfiguredModel, waitForRecordSettlement } from "./internal-helpers.js";
import {
	isolationParam,
	MODEL_OVERRIDE_ERROR,
	MODEL_SELECTION_GUIDANCE,
	maxTurnsParam,
	normalizeAgentToolParams,
	resolveAgentInvocationConfig,
	thinkingParam,
} from "./invocation-config.js";
import { checkModelScope } from "./model-scope.js";
import { createOutputFilePath, getOutputTranscriptDefault, streamToOutputFile, writeInitialEntry } from "./output-file.js";
import { getRecordConversation } from "./session-transcript.js";
import { getForegroundOutcomeNote, getStatusNote, partialOutputSuffix } from "./status-note.js";
import type { AgentConfig, AgentInvocation, AgentRecord, IsolationMode, ServiceTierInput, ThinkingLevel } from "./types.js";
import { addUsage, type LifetimeUsage } from "./usage.js";
import { isWorktreeIsolationEnabled } from "./worktree.js";

let maxSubagentDepth = 2;

export function getMaxSubagentDepth(): number {
	return maxSubagentDepth;
}
export function setMaxSubagentDepth(n: number): void {
	maxSubagentDepth = Math.max(0, Math.floor(n));
}

const NESTED_TOOL_NAMES = ["Agent", "get_subagent_result", "steer_subagent"] as const;

interface NestedSpawnOptions {
	description: string;
	model?: Model<any>;
	maxTurns?: number;
	isolated?: boolean;
	inheritContext?: boolean;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTierInput;
	isBackground?: boolean;
	isolation?: IsolationMode;
	invocation?: AgentInvocation;
	signal?: AbortSignal;
	onAssistantUsage?: (usage: LifetimeUsage) => void;
	onSessionCreated?: (session: AgentSession) => void;
	depth: number;
	parentAgentId: string;
	maxSubagentDepth: number;
	configCwd?: string;
	rootSessionId?: string;
	parentToolCallId?: string;
}

export interface NestedAgentManager {
	spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: string, prompt: string, options: NestedSpawnOptions): string;
	awaitStartup(id: string): Promise<void>;
	spawnAndWait(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		type: string,
		prompt: string,
		options: Omit<NestedSpawnOptions, "isBackground">,
		onSpawned?: (id: string) => void,
	): Promise<{ id: string; record: AgentRecord }>;
	getRecord(id: string): AgentRecord | undefined;
	resume(
		id: string,
		prompt: string,
		signal?: AbortSignal,
		options?: { maxTurns?: number; onAssistantUsage?: (usage: LifetimeUsage) => void },
	): Promise<AgentRecord | undefined>;
}

export interface NestedToolContext {
	manager: NestedAgentManager;
	pi: ExtensionAPI;
	parentAgentId: string;
	depth: number;
	maxSubagentDepth: number;
	allowedSubagents: "all" | string[];
	configCwd: string;
}

function textResult(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], isError, details: {} };
}

function ownsRecord(record: AgentRecord | undefined, parentAgentId: string): record is AgentRecord {
	return record?.parentAgentId === parentAgentId;
}

type ResultPosition = "inline" | "fetched";

function formatRecord(record: AgentRecord, position: ResultPosition): string {
	if (record.status === "error") return `Agent failed: ${record.error ?? "unknown error"}${partialOutputSuffix(record)}`;
	if (isActiveStatus(record.status)) return `Agent ${record.id} is ${record.status}.`;
	const text = record.result?.trim() || record.error?.trim() || "No output.";
	const note = position === "inline" ? getForegroundOutcomeNote(record.status) : getStatusNote(record.status);
	return note ? `Nested agent${note}.\n\n${text}` : text;
}

/** Build child-safe orchestration tools scoped to one parent agent instance. */
export function createNestedSubagentTools(context: NestedToolContext): ToolDefinition[] {
	const loadRegistry = () => buildAgentRegistry(loadCustomAgents(context.configCwd));
	const allowedTypesIn = (registry: Map<string, AgentConfig>): Set<string> | undefined =>
		context.allowedSubagents === "all" ? undefined : new Set(context.allowedSubagents.map((name) => resolveTypeIn(registry, name) ?? name));
	const availableIn = (registry: Map<string, AgentConfig>): string[] => {
		const allowed = allowedTypesIn(registry);
		return getAvailableTypesIn(registry).filter((name) => allowed === undefined || allowed.has(name));
	};

	const forwardAssistantUsage = (usage: LifetimeUsage): void => {
		for (let id: string | undefined = context.parentAgentId; id !== undefined; ) {
			const ancestor = context.manager.getRecord(id);
			if (!ancestor) break;
			addUsage(ancestor.lifetimeUsage, usage);
			id = ancestor.parentAgentId;
		}
	};

	const agentTool = defineTool({
		name: NESTED_TOOL_NAMES[0],
		label: "Agent",
		description:
			"Launch a child-safe nested subagent for bounded delegated work. " +
			"Only use agent types allowed by this parent agent; nesting is depth-limited. " +
			MODEL_SELECTION_GUIDANCE +
			" " +
			"A background nested agent does NOT notify you when it finishes: collect each one with get_subagent_result (wait: true) before you end your turn, or it is stopped and its work is lost.",
		parameters: Type.Object({
			prompt: Type.String({ description: "Self-contained task for the nested agent." }),
			description: Type.String({ description: "Short 3-5 word task description." }),
			subagent_type: Type.String({
				description: `Allowed nested agent type. Available: ${availableIn(loadRegistry()).join(", ") || "none"}.`,
			}),
			thinking: thinkingParam("Optional thinking level."),
			max_turns: maxTurnsParam(),
			run_in_background: Type.Optional(
				Type.Boolean({
					description:
						"Defaults to false for nested spawns — the call blocks and returns the child's result inline. Set true only for work you will collect later with get_subagent_result; a detached child is stopped when you finish.",
				}),
			),
			resume: Type.Optional(Type.String({ description: "Resume a nested agent owned by this parent." })),
			isolated: Type.Optional(Type.Boolean()),
			inherit_context: Type.Optional(Type.Boolean()),
			...isolationParam(isWorktreeIsolationEnabled()),
		}),
		execute: async (toolCallId, rawParams, signal, _onUpdate, ctx) => {
			if ("model" in rawParams) return textResult(MODEL_OVERRIDE_ERROR, true);
			const normalized = normalizeAgentToolParams(rawParams);
			if (!normalized.ok) return textResult(normalized.error, true);
			const params = normalized.params;

			if (params.resume) {
				const existing = context.manager.getRecord(params.resume);
				if (!ownsRecord(existing, context.parentAgentId)) {
					return textResult(`Nested agent not found or not owned by this parent: "${params.resume}".`, true);
				}
				const resumeOptions: { maxTurns?: number; onAssistantUsage?: (usage: LifetimeUsage) => void } = {
					maxTurns: getAgentConfigIn(loadRegistry(), existing.type)?.maxTurns ?? params.max_turns,
					...(context.manager.getRecord(context.parentAgentId) ? { onAssistantUsage: forwardAssistantUsage } : {}),
				};
				const resumed = await context.manager.resume(params.resume, params.prompt, signal, resumeOptions);
				return resumed
					? textResult(formatRecord(resumed, "inline"), resumed.status === "error")
					: textResult(`Failed to resume nested agent "${params.resume}".`, true);
			}

			if (context.depth >= context.maxSubagentDepth) {
				return textResult(
					`Nested subagent call blocked (depth=${context.depth}, max=${context.maxSubagentDepth}). Complete the task directly.`,
					true,
				);
			}

			const registry = loadRegistry();
			const rawType = params.subagent_type;
			const resolvedType = resolveEnabledTypeIn(registry, rawType);
			if (resolvedType === undefined) {
				return textResult(
					`Unknown or disabled nested agent type: "${rawType}". Allowed: ${availableIn(registry).join(", ") || "none"}.`,
					true,
				);
			}
			const allowed = allowedTypesIn(registry);
			if (allowed !== undefined && !allowed.has(resolvedType)) {
				return textResult(`Nested agent type "${resolvedType}" is not allowed for this parent. Allowed: ${[...allowed].join(", ")}.`, true);
			}

			const config = getAgentConfigIn(registry, resolvedType);
			const invocation = resolveAgentInvocationConfig(
				config,
				{ ...params, model: undefined },
				{ worktreeAllowed: isWorktreeIsolationEnabled(), defaultRunInBackground: false },
			);
			const model = resolveConfiguredModel(invocation.modelInput, ctx.model, ctx.modelRegistry);

			const scopeVerdict = checkModelScope({
				model,
				cwd: context.configCwd,
				modelRegistry: ctx.modelRegistry,
				callerSupplied: false,
				agentLabel: config?.displayName ?? resolvedType,
				modelInput: invocation.modelInput,
			});
			if (scopeVerdict.kind === "error") return textResult(scopeVerdict.message, true);

			const rootSessionId = context.manager.getRecord(context.parentAgentId)?.rootSessionId;
			const options: NestedSpawnOptions = {
				description: params.description,
				model,
				maxTurns: invocation.maxTurns,
				isolated: invocation.isolated,
				inheritContext: invocation.inheritContext,
				thinkingLevel: invocation.thinking,
				serviceTier: invocation.serviceTier,
				isolation: invocation.isolation,
				invocation: {
					thinking: invocation.thinking,
					serviceTier: invocation.serviceTier,
					maxTurns: invocation.maxTurns,
					isolated: invocation.isolated,
					inheritContext: invocation.inheritContext,
					runInBackground: invocation.runInBackground,
					isolation: invocation.isolation,
				},
				onAssistantUsage: forwardAssistantUsage,
				depth: context.depth + 1,
				parentAgentId: context.parentAgentId,
				maxSubagentDepth: context.maxSubagentDepth,
				configCwd: context.configCwd,
				rootSessionId,
				parentToolCallId: toolCallId,
			};

			const transcriptSessionId =
				rootSessionId !== undefined && (config?.outputTranscript ?? getOutputTranscriptDefault()) ? rootSessionId : undefined;
			let childId: string | undefined;
			const attachTranscript = (id: string): void => {
				childId = id;
				if (transcriptSessionId === undefined) return;
				const rec = context.manager.getRecord(id);
				if (!rec) return;
				rec.outputFile = createOutputFilePath(context.configCwd, id, transcriptSessionId);
				writeInitialEntry(rec.outputFile, id, params.prompt, ctx.cwd);
			};
			options.onSessionCreated = (session) => {
				const rec = childId === undefined ? undefined : context.manager.getRecord(childId);
				if (rec?.outputFile && childId !== undefined) {
					rec.outputCleanup = streamToOutputFile(session, rec.outputFile, childId, ctx.cwd);
				}
			};

			try {
				if (invocation.runInBackground) {
					const id = context.manager.spawn(context.pi, ctx, resolvedType, params.prompt, { ...options, isBackground: true });
					attachTranscript(id);
					await context.manager.awaitStartup(id);
					return textResult(`Nested agent started in background. Agent ID: ${id}`);
				}
				const { record } = await context.manager.spawnAndWait(
					context.pi,
					ctx,
					resolvedType,
					params.prompt,
					{ ...options, signal },
					attachTranscript,
				);
				return textResult(formatRecord(record, "inline"), record.status === "error");
			} catch (err) {
				return textResult(errorMessage(err), true);
			}
		},
	});

	const resultTool = defineTool({
		name: NESTED_TOOL_NAMES[1],
		label: "Get Nested Agent Result",
		description: "Check or wait for a background nested agent owned by this parent.",
		parameters: Type.Object({
			agent_id: Type.String(),
			wait: Type.Optional(Type.Boolean()),
			verbose: Type.Optional(Type.Boolean()),
		}),
		execute: async (_toolCallId, params, signal) => {
			const record = context.manager.getRecord(params.agent_id);
			if (!ownsRecord(record, context.parentAgentId)) {
				return textResult(`Nested agent not found or not owned by this parent: "${params.agent_id}".`, true);
			}
			const startupError =
				params.wait && isActiveStatus(record.status)
					? await waitForRecordSettlement(record, (id) => context.manager.awaitStartup(id), signal, 250)
					: undefined;
			const unresolvedStartupFailure = startupError !== undefined && isActiveStatus(record.status);
			let output = unresolvedStartupFailure
				? `Agent failed: ${startupError}${partialOutputSuffix(record)}`
				: formatRecord(record, "fetched");
			if (params.verbose) {
				const conversation = getRecordConversation(record);
				if (conversation) output += `\n\n--- Agent Conversation ---\n${conversation}`;
			}
			return textResult(output, record.status === "error" || unresolvedStartupFailure);
		},
	});

	const steerTool = defineTool({
		name: NESTED_TOOL_NAMES[2],
		label: "Steer Nested Agent",
		description: "Send guidance to a running nested agent owned by this parent.",
		parameters: Type.Object({
			agent_id: Type.String(),
			message: Type.String(),
		}),
		execute: async (_toolCallId, params) => {
			const record = context.manager.getRecord(params.agent_id);
			if (!ownsRecord(record, context.parentAgentId) || record.status !== "running") {
				return textResult(`Running nested agent not found or not owned by this parent: "${params.agent_id}".`, true);
			}
			if (!record.session) {
				record.pendingSteers ??= [];
				record.pendingSteers.push(params.message);
				return textResult(`Steering message queued for nested agent ${params.agent_id}.`);
			}
			try {
				await record.session.steer(params.message);
			} catch (err) {
				return textResult(`Failed to steer nested agent: ${errorMessage(err)}`, true);
			}
			return textResult(`Steering message sent to nested agent ${params.agent_id}.`);
		},
	});

	return [agentTool, resultTool, steerTool];
}
