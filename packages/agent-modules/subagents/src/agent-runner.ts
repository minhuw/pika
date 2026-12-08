/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	type ExtensionAPI,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { forwardAbortSignal } from "./abort-signal.js";
import {
	BUILTIN_TOOL_NAMES,
	getAgentConfig,
	getConfig,
	getMemoryToolNames,
	getReadOnlyMemoryToolNames,
	getToolNamesForType,
} from "./agent-types.js";
import { runInChildSessionContext } from "./child-context.js";
import {
	buildSubagentSessionLink,
	childSessionHookFactories,
	getChildSessionHooks,
	SESSION_LINK_CUSTOM_TYPE,
} from "./child-session-hooks.js";
import { buildParentContext, extractText } from "./context.js";
import { loadBoundedContextFiles } from "./context-files.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { shutdownChildSessionImpl } from "./internal-helpers.js";
import { normalizeOptionalString } from "./invocation-config.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { isCouncilAgentName } from "./model-overrides.js";
import { createNestedSubagentTools, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { buildAgentPrompt, inheritableParentPrompt, type PromptExtras } from "./prompts.js";
import { applyServiceTier, modelSupportsServiceTier, type ServiceTierInput } from "./service-tier.js";
import { formatConversationMessages } from "./session-transcript.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import type { SubagentType, ThinkingLevel } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/** Tool names registered by this extension (single source of truth for registration and exclusion). */
export const SUBAGENT_TOOL_NAMES = {
	AGENT: "Agent",
	WORKFLOW: "SubagentWorkflow",
	GET_RESULT: "get_subagent_result",
	STEER: "steer_subagent",
} as const;

const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/** Lowercased canonical extension name (parent dir for `index.{ts,js}`, else basename sans extension). */
export function extensionCanonicalName(extPath: string): string {
	const base = basename(extPath);
	const name = base === "index.ts" || base === "index.js" ? basename(dirname(extPath)) : base.replace(/\.(ts|js)$/, "");
	return name.toLowerCase();
}

/** Unscoped lowercased npm short name of the pi package declaring `extPath` in `pi.extensions`, if any. */
function extensionPackageName(extPath: string): string | undefined {
	if (extPath.startsWith("builtin:") || extPath.startsWith("<")) return undefined;
	const entry = resolve(extPath);
	let dir = dirname(extPath);
	for (;;) {
		if (basename(dir) === "node_modules") return undefined;
		let pkg: { name?: unknown; pi?: { extensions?: unknown } };
		try {
			pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
		} catch {
			const parent = dirname(dir);
			if (parent === dir) return undefined;
			dir = parent;
			continue;
		}
		const entries = pkg.pi?.extensions;
		if (
			typeof pkg.name === "string" &&
			Array.isArray(entries) &&
			entries.some((e) => {
				if (typeof e !== "string") return false;
				const declared = resolve(dir, e);
				return declared === entry || entry.startsWith(`${declared}${sep}`);
			})
		) {
			const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
			return short.toLowerCase();
		}
		return undefined;
	}
}

/** All lowercased names an extension answers to: path-derived canonical name plus declaring package short name. */
export function extensionCanonicalNames(extPath: string): string[] {
	const canonical = extensionCanonicalName(extPath);
	const pkg = extensionPackageName(extPath);
	return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/** Classify `extensions: string[]` entries into canonical names, resolved paths, and `"*"` wildcard flag. */
export function parseExtensionsSpec(entries: string[], cwd: string): { names: Set<string>; paths: string[]; wildcard: boolean } {
	const names = new Set<string>();
	const paths: string[] = [];
	let wildcard = false;
	for (const entry of entries) {
		if (!entry) continue;
		if (entry === "*") {
			wildcard = true;
			continue;
		}
		if (!entry.includes("/") && !entry.includes("\\") && !entry.startsWith("~")) {
			names.add(entry.toLowerCase());
			continue;
		}
		const expanded = entry === "~" || entry.startsWith("~/") || entry.startsWith("~\\") ? homedir() + entry.slice(1) : entry;
		const abs = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
		paths.push(abs);
		names.add(extensionCanonicalName(abs));
	}
	return { names, paths, wildcard };
}

/** Parse `ext:<name>` / `ext:<name>/<tool>` selectors into extension names and per-extension tool narrowing. */
export function parseExtSelectors(entries: string[]): {
	extNames: Set<string>;
	narrowing: Map<string, Set<string>>;
} {
	const extNames = new Set<string>();
	const narrowing = new Map<string, Set<string>>();
	for (const raw of entries) {
		if (!raw) continue;
		const body = raw.slice("ext:".length);
		const slash = body.indexOf("/");
		const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
		if (!name) continue;
		extNames.add(name);
		if (slash === -1) continue;
		const tool = body.slice(slash + 1).trim();
		if (!tool) continue;
		let set = narrowing.get(name);
		if (!set) {
			set = new Set();
			narrowing.set(name, set);
		}
		set.add(tool);
	}
	return { extNames, narrowing };
}

const MCP_RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
const MCP_BRIDGE_TOOL_NAMES = new Set(["codemode", "tool_search"]);
const isMcpToolName = (name: string) => name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);

function matchesToolPattern(name: string, patterns: readonly string[]): boolean {
	return patterns.some((p) =>
		p.includes("*")
			? new RegExp(
					`^${p
						.split("*")
						.map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
						.join(".*")}$`,
				).test(name)
			: p === name,
	);
}

/** Keep a subagent's active tool set and tool-call guard scoped as extensions register tools dynamically. */
export function installExtensionToolScope(
	session: AgentSession,
	ctx: {
		loader: DefaultResourceLoader;
		toolNames: string[];
		disallowedSet: Set<string> | undefined;
		extNames: Set<string>;
		narrowing: Map<string, Set<string>>;
		mcpToolPatterns: string[] | undefined;
		readmitToolNames: Set<string>;
		nestedCallGate: NestedCallGate;
		hookToolCanonicalName?: (extPath: string) => string | null | undefined;
	},
): void {
	const {
		loader,
		toolNames,
		disallowedSet,
		extNames,
		narrowing,
		mcpToolPatterns,
		readmitToolNames,
		nestedCallGate,
		hookToolCanonicalName,
	} = ctx;

	const inScope = (): Set<string> => {
		const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
		const optInActive = extNames.size > 0;
		for (const extension of loader.getExtensions().extensions) {
			const hookCanon = hookToolCanonicalName?.(extension.path);
			if (hookCanon === null) continue;
			const canons = hookCanon !== undefined ? [hookCanon] : extensionCanonicalNames(extension.path);
			if (optInActive && !canons.some((c) => extNames.has(c))) continue;
			const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
			for (const name of extension.tools.keys()) {
				if ((narrowed && !narrowed.has(name)) || disallowedSet?.has(name)) continue;
				keep.add(name);
			}
		}
		if (mcpToolPatterns) {
			for (const name of keep) {
				if (isMcpToolName(name) && !matchesToolPattern(name, mcpToolPatterns)) keep.delete(name);
			}
			for (const extension of loader.getExtensions().extensions) {
				for (const name of extension.tools.keys()) {
					if (disallowedSet?.has(name)) continue;
					if (MCP_BRIDGE_TOOL_NAMES.has(name) || matchesToolPattern(name, mcpToolPatterns)) keep.add(name);
				}
			}
		}
		for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
		for (const name of readmitToolNames) keep.add(name);
		return keep;
	};

	const named = new Set([
		...toolNames,
		...readmitToolNames,
		...[...narrowing.values()].flatMap((s) => [...s]),
		...(mcpToolPatterns ?? []).filter((p) => !p.includes("*")),
	]);

	const renarrow = () => {
		const allowed = inScope();
		const current = session.getActiveToolNames();
		const active = new Set(current);
		const next = session
			.getAllTools()
			.filter(({ name, exposure = "direct" }) => {
				if (!allowed.has(name)) return false;
				if (active.has(name)) return true;
				if (exposure !== "direct" && exposure !== "model-only") return false;
				return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
			})
			.map((t) => t.name);
		if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
			session.setActiveToolsByName(next);
		}
	};

	renarrow();
	session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "turn_end") renarrow();
	});

	nestedCallGate.allows = (name) => inScope().has(name);

	const priorBeforeToolCall = session.agent.beforeToolCall;
	session.agent.beforeToolCall = async (context, signal) => {
		if (!inScope().has(context.toolCall.name)) {
			return { block: true, reason: `Tool "${context.toolCall.name}" is not available to this subagent.` };
		}
		return priorBeforeToolCall?.(context, signal);
	};
}

type NestedCallGate = { allows?: (name: string) => boolean };
const SCOPE_GATE_NAME = "pi-subagents-scope";

function scopeGateExtension(gate: NestedCallGate): InlineExtension {
	return {
		name: SCOPE_GATE_NAME,
		hidden: true,
		factory: (ext) => {
			ext.on("tool_call", (event) =>
				gate.allows?.(event.toolName) === false
					? { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` }
					: undefined,
			);
		},
	};
}

let defaultMaxTurns: number | undefined;
export function normalizeMaxTurns(n: number | undefined): number | undefined {
	return n == null || n === 0 ? undefined : Math.max(1, n);
}
export function getDefaultMaxTurns(): number | undefined {
	return defaultMaxTurns;
}
export function setDefaultMaxTurns(n: number | undefined): void {
	defaultMaxTurns = normalizeMaxTurns(n);
}

/** Resolved turn limit for `type`: explicit > agent config > project default (`undefined` = unlimited). */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
	return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

let rememberAgents = true;
export function getRememberAgents(): boolean {
	return rememberAgents;
}
export function setRememberAgents(b: boolean): void {
	rememberAgents = b;
}

let graceTurns = 5;
export function getGraceTurns(): number {
	return graceTurns;
}
export function setGraceTurns(n: number): void {
	graceTurns = Math.max(1, n);
}

/** Resolve model with priority: explicit (caller) > `configModel` (if available) > `parentModel`. */
export function resolveDefaultModel(
	parentModel: Model<any> | undefined,
	registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
	configModel?: string,
): Model<any> | undefined {
	if (configModel) {
		const slashIdx = configModel.indexOf("/");
		if (slashIdx !== -1) {
			const provider = configModel.slice(0, slashIdx);
			const modelId = configModel.slice(slashIdx + 1);
			const available = registry.getAvailable?.();
			const availableKeys = available ? new Set(available.map((m: any) => `${m.provider}/${m.id}`)) : undefined;
			const found = registry.find(provider, modelId);
			if (found && (!availableKeys || availableKeys.has(`${provider}/${modelId}`))) return found;
		}
	}
	return parentModel;
}

/** Resolve a council advisor's pinned model strictly (never falls back to parent model). */
export function resolvePinnedCouncilModel(
	registry:
		| {
				find(provider: string, modelId: string): Model<any> | undefined;
				getAvailable?(): Model<any>[];
				hasConfiguredAuth?(model: Model<any>): boolean;
		  }
		| undefined,
	configModel: string | undefined,
	agentType: string,
): Model<any> {
	if (!configModel) throw new Error(`Council advisor "${agentType}" has no pinned model configured.`);
	if (!registry || typeof registry.find !== "function") {
		throw new Error(
			`Pinned model "${configModel}" for council advisor "${agentType}" cannot be verified because modelRegistry is unavailable.`,
		);
	}
	const slashIdx = configModel.indexOf("/");
	const provider = slashIdx > 0 ? configModel.slice(0, slashIdx) : "";
	const modelId = slashIdx > 0 ? configModel.slice(slashIdx + 1) : "";
	const found = provider && modelId ? registry.find(provider, modelId) : undefined;
	if (!found) {
		throw new Error(`Pinned model "${configModel}" for council advisor "${agentType}" is not registered.`);
	}
	const available = typeof registry.getAvailable === "function" ? registry.getAvailable() : undefined;
	const inAvailable = available ? available.some((m: any) => m.provider === provider && m.id === modelId) : undefined;
	const hasAuth = typeof registry.hasConfiguredAuth === "function" ? registry.hasConfiguredAuth(found) : undefined;
	if (hasAuth === false || inAvailable === false) {
		throw new Error(
			`Pinned model "${configModel}" for council advisor "${agentType}" is not available (missing credentials or unavailable provider).`,
		);
	}
	return found;
}

export interface ToolActivity {
	type: "start" | "end";
	toolName: string;
}

export interface RunOptions {
	pi: ExtensionAPI;
	agentId?: string;
	model?: Model<any>;
	maxTurns?: number;
	signal?: AbortSignal;
	isolated?: boolean;
	inheritContext?: boolean;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTierInput;
	resumeSessionFile?: string;
	keepSessionModel?: boolean;
	linkData?: Record<string, unknown>;
	nested?: boolean;
	workflow?: boolean;
	cwd?: string;
	worktreeBase?: string;
	configCwd?: string;
	onToolActivity?: (activity: ToolActivity) => void;
	onTextDelta?: (delta: string, fullText: string) => void;
	onSessionCreated?: (session: AgentSession) => void;
	onTurnEnd?: (turnCount: number) => void;
	onAssistantUsage?: (usage: LifetimeUsage) => void;
	onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
	structuredOutput?: CompiledSchema;
	nestedRuntime?: {
		manager: NestedAgentManager;
		parentAgentId: string;
		depth: number;
		maxSubagentDepth?: number;
	};
	parentToolCallId?: string;
	parentAgentId?: string;
	workflowId?: string;
	description?: string;
}

export interface RunResult {
	responseText: string;
	session: AgentSession;
	aborted: boolean;
	steered: boolean;
	failure?: string;
	structuredJson?: string;
	structuredRetried?: boolean;
}

function getLastAssistantText(session: AgentSession, startIndex = 0): string {
	for (let i = session.messages.length - 1; i >= startIndex; i--) {
		const msg = session.messages[i];
		if (msg.role !== "assistant") continue;
		const text = extractText(msg.content).trim();
		if (text) return text;
	}
	return "";
}

function finalTurnError(session: AgentSession, startIndex = 0): string | undefined {
	for (let i = session.messages.length - 1; i >= startIndex; i--) {
		const msg = session.messages[i];
		if (msg.role !== "assistant") continue;
		if (msg.stopReason === "error") {
			return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
		}
		if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
			return "run hit the output token limit before producing any text";
		}
		return undefined;
	}
	return undefined;
}

/** Error message for a `require_tool_use` agent that finished without calling any tool. */
export function noToolUseFailure(type: string): string {
	return (
		`${type} finished without calling any tool, though its role requires tools; the model may not have ` +
		"received its tool definitions. Its reply is kept below. Retry, or check the model route."
	);
}

function trackRequiredToolUse(session: AgentSession, type: SubagentType, signal?: AbortSignal) {
	const required = getAgentConfig(type)?.requireToolUse === true && (session.getActiveToolNames?.()?.length ?? 0) > 0;
	if (!required) return { unsubscribe: () => {}, failure: () => undefined as string | undefined };
	let calls = 0;
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "tool_execution_end") calls++;
	});
	return {
		unsubscribe,
		failure: () => (calls === 0 && signal?.aborted !== true ? noToolUseFailure(type) : undefined),
	};
}

type RunObserverOptions = Pick<RunOptions, "onTurnEnd" | "onTextDelta" | "onToolActivity" | "onAssistantUsage" | "onCompaction"> & {
	maxTurns?: number;
};

function collectResponseText(session: AgentSession) {
	let text = "";
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "message_start" && event.message.role === "assistant") text = "";
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			text += event.assistantMessageEvent.delta;
		}
	});
	return { getText: () => text, unsubscribe };
}

/** Observe a single run (spawn or resume): forward telemetry and enforce turn limits. */
function observeRun(session: AgentSession, options: RunObserverOptions) {
	let turnCount = 0;
	let currentMessageText = "";
	const run = {
		steered: false,
		aborted: false,
		unsubscribe: () => {},
	};
	run.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "turn_end") {
			turnCount++;
			options.onTurnEnd?.(turnCount);
			if (options.maxTurns != null) {
				if (!run.steered && turnCount >= options.maxTurns) {
					run.steered = true;
					session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
				} else if (run.steered && turnCount >= options.maxTurns + graceTurns) {
					run.aborted = true;
					session.abort();
				}
			}
		} else if (event.type === "message_start") {
			currentMessageText = "";
		} else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			const delta = event.assistantMessageEvent.delta;
			currentMessageText += delta;
			options.onTextDelta?.(delta, currentMessageText);
		} else if (event.type === "tool_execution_start") {
			options.onToolActivity?.({ type: "start", toolName: event.toolName });
		} else if (event.type === "tool_execution_end") {
			options.onToolActivity?.({ type: "end", toolName: event.toolName });
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const u = (event.message as any).usage;
			if (u) {
				options.onAssistantUsage?.({
					input: u.input ?? 0,
					output: u.output ?? 0,
					cacheWrite: u.cacheWrite ?? 0,
					cacheRead: u.cacheRead ?? 0,
					cost: u.cost?.total ?? 0,
				});
			}
		} else if (event.type === "compaction_end" && !event.aborted && event.result) {
			options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
		}
	});
	return run;
}

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
	if (!sessionDir) return undefined;
	if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
	return isAbsolute(sessionDir) ? sessionDir : resolve(cwd, sessionDir);
}

/** Root directory where persisted top-level child sessions for `type` are stored. */
export function resolveChildSessionRoot(type: string, ctx: ExtensionContext, cwd: string): string {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted?.() === true });
	return resolveChildSessionDir(getAgentConfig(type)?.sessionDir, cwd, settingsManager) ?? join(agentDir, "sessions");
}

export function resolveChildSessionDir(
	agentSessionDir: string | undefined,
	cwd: string,
	settingsManager: SettingsManager,
): string | undefined {
	return resolveConfiguredSessionDir(agentSessionDir, cwd) ?? process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
}

function reopenSession(
	file: string,
	parentSessionFile: string | undefined,
	sessionDir: string | undefined,
	keepSessionModel?: boolean,
): SessionManager {
	const opened = SessionManager.open(file, sessionDir);
	if (keepSessionModel) return opened;
	const owner = opened.getHeader?.()?.parentSession;
	if (owner === undefined || owner === parentSessionFile) return opened;
	return SessionManager.forkFrom(file, opened.getCwd(), sessionDir, { parentSession: parentSessionFile });
}

export async function runAgent(ctx: ExtensionContext, type: SubagentType, prompt: string, options: RunOptions): Promise<RunResult> {
	options.signal?.throwIfAborted();
	const config = getConfig(type);
	const agentConfig = getAgentConfig(type);
	const emitDiag = (toolName: string) => options.onToolActivity?.({ type: "end", toolName });

	const effectiveCwd = normalizeOptionalString(options.cwd) ?? ctx.cwd;
	const configCwd = normalizeOptionalString(options.configCwd) ?? effectiveCwd;

	const env = await detectEnv(options.pi, effectiveCwd);
	options.signal?.throwIfAborted();

	const parentSystemPrompt = inheritableParentPrompt(ctx.getSystemPrompt(), ctx.cwd);
	const extras: PromptExtras = {};
	if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
	if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

	const isolated = agentConfig?.isolated ?? options.isolated;
	const extensions = isolated ? false : config.extensions;
	const excludeExtensions = isolated ? undefined : config.excludeExtensions;
	const skills = isolated ? false : config.skills;

	if (Array.isArray(skills)) {
		const loaded = preloadSkills(skills, configCwd);
		if (loaded.length > 0) extras.skillBlocks = loaded;
	}

	let toolNames = getToolNamesForType(type);
	if (agentConfig?.memory) {
		const existingNames = new Set(toolNames);
		const denied = agentConfig.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;
		const hasWriteTools = (existingNames.has("write") && !denied?.has("write")) || (existingNames.has("edit") && !denied?.has("edit"));
		const extraNames = hasWriteTools ? getMemoryToolNames(existingNames) : getReadOnlyMemoryToolNames(existingNames);
		if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
		extras.memoryBlock = hasWriteTools
			? buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd)
			: buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
	}

	const loadContextFiles = agentConfig?.contextFiles === true;
	const ownPrompt = loadContextFiles && agentConfig?.promptMode === "append";
	const disallowedSet = agentConfig?.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;

	const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
	const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth ? options.nestedRuntime : undefined;
	const builtinInWorkflow = options.workflow === true && agentConfig?.isDefault === true;
	const nestedTools =
		agentConfig?.allowedSubagents && nestedRuntime && !isolated && !builtinInWorkflow
			? createNestedSubagentTools({
					manager: nestedRuntime.manager,
					pi: options.pi,
					parentAgentId: nestedRuntime.parentAgentId,
					depth: nestedRuntime.depth,
					maxSubagentDepth: effectiveMaxDepth,
					allowedSubagents: agentConfig.allowedSubagents,
					configCwd,
				})
			: [];
	const nestedToolNames = new Set(nestedTools.map((tool) => tool.name));
	if (agentConfig?.isDefault && nestedToolNames.has("Agent") && !disallowedSet?.has("Agent")) {
		extras.delegationGuideline = true;
	}

	let systemPrompt: string;
	if (agentConfig) {
		systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras, { addendumOnly: ownPrompt });
	} else {
		const fallback = DEFAULT_AGENTS.get("worker");
		if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
		systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
	}

	const noSkills = skills === false || Array.isArray(skills);
	const agentDir = getAgentDir();
	const { extNames, narrowing } = parseExtSelectors(isolated ? [] : (agentConfig?.extSelectors ?? []));
	const noExtensions = extensions === false;
	const childSessionHooks = getChildSessionHooks();
	const hookExtensionPaths = new Set(childSessionHooks.map((hook) => `<inline:${hook.name}>`));

	const extensionsSpec = Array.isArray(extensions) ? parseExtensionsSpec(extensions, configCwd) : undefined;
	const keepNames = extensionsSpec?.names ?? new Set<string>();
	const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
	const hasExcludes = excludeNames.size > 0;
	const loadAll = extensions === true || extensionsSpec?.wildcard === true;
	const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;

	const hookToolCanonicalName = (extPath: string): string | null | undefined => {
		if (!hookExtensionPaths.has(extPath)) return undefined;
		const hookCanon = extPath.slice("<inline:".length, -1).toLowerCase();
		return !noExtensions && !excludeNames.has(hookCanon) && (loadAll || keepNames.has(hookCanon)) ? hookCanon : null;
	};
	const admittedHookNames = new Set(
		[...hookExtensionPaths].map((p) => hookToolCanonicalName(p)).filter((n): n is string => typeof n === "string"),
	);

	let discoveredNames: Set<string> | undefined;
	const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
		noExtensions || (loadAll && !hasExcludes)
			? undefined
			: (base) => {
					discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
					return {
						...base,
						extensions: base.extensions.filter((e) => {
							if (e.path === `<inline:${SCOPE_GATE_NAME}>` || hookExtensionPaths.has(e.path)) return true;
							const canons = extensionCanonicalNames(e.path);
							if (canons.some((n) => excludeNames.has(n))) return false;
							return loadAll || canons.some((n) => keepNames.has(n));
						}),
					};
				};

	const projectTrusted = ctx.isProjectTrusted();
	const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
	const sessionSettingsManager =
		resolve(effectiveCwd) === resolve(configCwd)
			? settingsManager
			: Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), { isProjectTrusted: () => false });
	const nestedCallGate: NestedCallGate = {};

	const loader = new DefaultResourceLoader({
		settingsManager,
		extensionFactories: [
			{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
			{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
			{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
			...(noExtensions ? [] : [scopeGateExtension(nestedCallGate)]),
			...childSessionHookFactories(childSessionHooks),
		],
		disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
			? ["codemode", "tool-search", "mcp"]
			: process.argv.includes("--no-mcp")
				? ["mcp"]
				: undefined,
		cwd: configCwd,
		agentDir,
		noExtensions,
		additionalExtensionPaths,
		extensionsOverride,
		noSkills,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: !loadContextFiles,
		...(loadContextFiles && {
			agentsFilesOverride: () => ({ agentsFiles: loadBoundedContextFiles(effectiveCwd, agentDir) }),
		}),
		...(ownPrompt
			? { appendSystemPromptOverride: (base: string[]) => [...base, systemPrompt] }
			: { systemPromptOverride: () => systemPrompt, appendSystemPromptOverride: () => [] }),
	});
	await runInChildSessionContext(() => loader.reload());
	options.signal?.throwIfAborted();

	if (agentConfig?.builtinToolNames?.length) {
		const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
		for (const name of agentConfig.builtinToolNames) {
			if (!knownBuiltins.has(name)) emitDiag(`tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`);
		}
	}
	if (agentConfig?.mcpToolPatterns && noExtensions) {
		emitDiag(`tools-error:${agentConfig.mcpToolPatterns.join(", ")} requested by agent "${type}" need extensions, but it loads none`);
	}
	if (hasExcludes && noExtensions) {
		emitDiag(`extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`);
	}
	if (hasExcludes && discoveredNames && agentConfig?.isDefault !== true) {
		for (const name of excludeNames) {
			if (!discoveredNames.has(name)) {
				emitDiag(`extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`);
			}
		}
	}

	const loadedNames = new Set([
		...loader
			.getExtensions()
			.extensions.filter((e) => e.path !== `<inline:${SCOPE_GATE_NAME}>` && !hookExtensionPaths.has(e.path))
			.flatMap((e) => extensionCanonicalNames(e.path)),
		...admittedHookNames,
	]);
	if ((keepNames.size > 0 || extNames.size > 0) && agentConfig?.isDefault !== true) {
		for (const name of keepNames) {
			if (!loadedNames.has(name)) {
				emitDiag(
					excludeNames.has(name)
						? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
						: `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
				);
			}
		}
		for (const name of extNames) {
			if (!loadedNames.has(name)) {
				emitDiag(
					`extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
				);
			}
		}
	}

	let model: Model<any> | undefined;
	if (isCouncilAgentName(type)) {
		if (options.model && `${options.model.provider}/${options.model.id}` !== agentConfig?.model) {
			throw new Error(`Council advisor "${type}" has pinned model "${agentConfig?.model}" and cannot be overridden.`);
		}
		model = resolvePinnedCouncilModel(ctx.modelRegistry, agentConfig?.model, type);
	} else {
		model = options.model ?? resolveDefaultModel(ctx.model, ctx.modelRegistry, agentConfig?.model);
	}

	const keepSessionModel = options.keepSessionModel === true && options.resumeSessionFile !== undefined;
	const explicitThinkingLevel = normalizeOptionalString(options.thinkingLevel) as ThinkingLevel | undefined;
	const configThinkingLevel = normalizeOptionalString(agentConfig?.thinking) as ThinkingLevel | undefined;
	const thinkingLevel = explicitThinkingLevel ?? (keepSessionModel ? undefined : (configThinkingLevel ?? ctx.thinkingLevel));

	const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
	const structuredTools =
		options.structuredOutput && structuredCapture ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)] : [];
	const structuredToolNames = new Set(structuredTools.map((tool) => tool.name));
	const readmitToolNames = new Set([...[...nestedToolNames].filter((n) => !disallowedSet?.has(n)), ...structuredToolNames]);

	const unrecognized = agentConfig?.builtinToolNames?.filter((n) => !BUILTIN_TOOL_NAMES.includes(n)) ?? [];
	const unmatched = [...extNames].filter((n) => !loadedNames.has(n));
	const extensionToolsPossible =
		loadedNames.size > 0 && (extNames.size === 0 || unmatched.length < extNames.size || !!agentConfig?.mcpToolPatterns);
	if (
		(unrecognized.length > 0 || unmatched.length > 0) &&
		toolNames.every((n) => !BUILTIN_TOOL_NAMES.includes(n) || disallowedSet?.has(n)) &&
		readmitToolNames.size === 0 &&
		!extensionToolsPossible
	) {
		const reasons = [
			unrecognized.length > 0 ? `unrecognized [${unrecognized.join(", ")}]` : "",
			unmatched.length > 0 ? `recognized but matched no tools in this session [${unmatched.map((n) => `ext:${n}`).join(", ")}]` : "",
		].filter(Boolean);
		throw new Error(
			`Agent '${type}' would be spawned with zero tools — refusing. Its tools list resolved to nothing: ` +
				`${reasons.join("; ")}. Fix the agent's tools frontmatter or pass a different subagent_type.`,
		);
	}

	const builtinToolNameSet = new Set(toolNames);
	let sessionTools: string[] | undefined;
	let sessionExcludeTools: string[] | undefined;
	if (noExtensions) {
		sessionTools = [
			...toolNames.filter((t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t)),
			...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
			...structuredToolNames,
		];
	} else {
		const denyTools = new Set<string>(EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)));
		for (const name of BUILTIN_TOOL_NAMES) {
			if (!builtinToolNameSet.has(name)) denyTools.add(name);
		}
		if (disallowedSet) {
			for (const name of disallowedSet) {
				if (!structuredToolNames.has(name)) denyTools.add(name);
			}
		}
		sessionExcludeTools = [...denyTools];
	}

	const childSessionDir = resolveChildSessionDir(agentConfig?.sessionDir, effectiveCwd, settingsManager);
	const persistSession = childSessionHooks.length > 0 || (agentConfig?.persistSession ?? (options.nested ? false : rememberAgents));
	const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
	const sessionManager = options.resumeSessionFile
		? reopenSession(options.resumeSessionFile, parentSessionFile, childSessionDir, keepSessionModel)
		: persistSession
			? SessionManager.create(effectiveCwd, childSessionDir, { parentSession: parentSessionFile })
			: SessionManager.inMemory(effectiveCwd);

	let sessionModel = model;
	if (keepSessionModel && !options.model && !isCouncilAgentName(type)) {
		const saved = sessionManager.buildSessionContext().model;
		const restored = saved ? ctx.modelRegistry?.find(saved.provider, saved.modelId) : undefined;
		if (restored) sessionModel = restored;
	}

	const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
	const sessionOpts: Parameters<typeof createAgentSession>[0] = {
		cwd: effectiveCwd,
		agentDir,
		sessionManager,
		settingsManager: sessionSettingsManager,
		...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime }),
		model: sessionModel,
		tools: sessionTools,
		customTools: [...nestedTools, ...structuredTools],
		resourceLoader: loader,
		...(sessionExcludeTools && { excludeTools: sessionExcludeTools }),
		...(thinkingLevel && { thinkingLevel }),
	};

	const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));

	let run: ReturnType<typeof observeRun> | undefined;
	let toolUse: { unsubscribe: () => void; failure: () => string | undefined } | undefined;
	let collector: ReturnType<typeof collectResponseText> | undefined;
	let cleanupAbort: (() => void) | undefined;
	let effectivePrompt = prompt;
	let startLen: number;

	try {
		if (childSessionHooks.length > 0 && !options.resumeSessionFile) {
			sessionManager.appendCustomEntry(
				SESSION_LINK_CUSTOM_TYPE,
				buildSubagentSessionLink(
					{
						parentSessionId: ctx.sessionManager?.getSessionId?.(),
						parentSessionFile: ctx.sessionManager?.getSessionFile?.(),
						parentToolCallId: options.parentToolCallId,
						agentId: options.agentId,
						parentAgentId: options.parentAgentId,
						workflowId: options.workflowId,
						agentType: type,
						description: options.description,
					},
					options.linkData,
				),
			);
		}

		const serviceTier = (normalizeOptionalString(options.serviceTier) as ServiceTierInput | undefined) ?? agentConfig?.serviceTier;
		if (serviceTier && modelSupportsServiceTier(session.model)) applyServiceTier(session, serviceTier);

		const baseSessionName = agentConfig?.name ?? type;
		session.setSessionName(options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName);

		await session.bindExtensions({
			onError: (err) => emitDiag(`extension-error:${err.extensionPath}`),
		});

		if (!noExtensions) {
			installExtensionToolScope(session, {
				loader,
				toolNames,
				disallowedSet,
				extNames,
				narrowing,
				mcpToolPatterns: isolated ? undefined : agentConfig?.mcpToolPatterns,
				readmitToolNames,
				nestedCallGate,
				hookToolCanonicalName,
			});
		}

		options.onSessionCreated?.(session);

		run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(type, options.maxTurns) });
		toolUse = options.resumeSessionFile
			? { unsubscribe: () => {}, failure: () => undefined as string | undefined }
			: trackRequiredToolUse(session, type, options.signal);
		collector = collectResponseText(session);
		cleanupAbort = forwardAbortSignal(session, options.signal);

		if (options.inheritContext && !options.resumeSessionFile) {
			const parentContext = buildParentContext(ctx);
			if (parentContext) effectivePrompt = parentContext + prompt;
		}
		startLen = session.messages.length;
	} catch (err) {
		try {
			run?.unsubscribe();
		} catch {
			/* ignore */
		}
		try {
			toolUse?.unsubscribe();
		} catch {
			/* ignore */
		}
		try {
			collector?.unsubscribe();
		} catch {
			/* ignore */
		}
		try {
			cleanupAbort?.();
		} catch {
			/* ignore */
		}
		await shutdownChildSessionImpl(session);
		throw err;
	}

	let structuredRetried = false;
	try {
		if (options.signal?.aborted !== true) await session.prompt(effectivePrompt);
		if (structuredCapture !== undefined && structuredCapture.json === undefined && !run.aborted && options.signal?.aborted !== true) {
			structuredRetried = true;
			await session.prompt(structuredRetryPrompt(structuredCapture));
		}
	} finally {
		run.unsubscribe();
		toolUse.unsubscribe();
		collector.unsubscribe();
		cleanupAbort();
	}

	const responseText = collector.getText().trim() || getLastAssistantText(session, startLen);
	const structuredFailure =
		structuredCapture !== undefined && structuredCapture.json === undefined
			? structuredCapture.lastError !== undefined
				? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
				: "The agent did not report its answer through StructuredOutput."
			: undefined;
	return {
		responseText,
		session,
		aborted: run.aborted,
		steered: run.steered,
		failure: finalTurnError(session, startLen) ?? structuredFailure ?? toolUse.failure(),
		...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
		...(structuredRetried ? { structuredRetried } : {}),
	};
}

/** Send a new prompt to an existing session (resume), enforcing the resolved turn limit afresh. */
export async function resumeAgent(
	session: AgentSession,
	prompt: string,
	options: Pick<
		RunOptions,
		"maxTurns" | "onTextDelta" | "onTurnEnd" | "onToolActivity" | "onAssistantUsage" | "onCompaction" | "signal"
	> & {
		type: SubagentType;
	},
): Promise<{ text: string; failure?: string } & Pick<RunResult, "aborted" | "steered">> {
	const startLen = session.messages.length;
	const collector = collectResponseText(session);
	const cleanupAbort = forwardAbortSignal(session, options.signal);
	const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(options.type, options.maxTurns) });

	try {
		if (options.signal?.aborted !== true) await session.prompt(prompt);
	} finally {
		collector.unsubscribe();
		run.unsubscribe();
		cleanupAbort();
	}

	return {
		text: collector.getText().trim() || getLastAssistantText(session, startLen),
		failure: finalTurnError(session, startLen),
		aborted: run.aborted,
		steered: run.steered,
	};
}

/** Send a steering message to a running subagent. */
export async function steerAgent(session: AgentSession, message: string): Promise<void> {
	await session.steer(message);
}

/** Get the subagent's conversation messages as formatted text. */
export function getAgentConversation(session: AgentSession): string {
	return formatConversationMessages(session.messages);
}
