/**
 * Isolated per-root-session `agent-host` worker process (RFC-004 §3.2, RFC-007 §3.4).
 *
 * Runs one root `AgentSession` lineage per Node child process:
 * - Disables `process.chdir` (`process.chdir.disabled === true`)
 * - Receives `{ url, token, spoolDir, nodeHome }` strictly over Node IPC into `Symbol.for("pi-pika.host-config")`
 * - Wires shared `fff` IPC backend (`Symbol.for("pi-extensions.fff.backend")`), `Symbol.for("pi-pika.relay-ipc")`,
 *   `Symbol.for("pi-pika.structured-ui")`, and live browser/desktop human lease registries
 * - Uses `DefaultResourceLoader({ noExtensions: true, noThemes: true })` with explicit
 *   `[createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()]`, `ProjectTrustStore`,
 *   and `AGENT_RUNTIME_MODULES` (`./pika/index.ts` strictly last)
 * - Coalesces delta-only `message_update` & `bash_execution_update` events at `33 ms` and flushes synchronously
 *   before lifecycle barriers (`message_end`, `entry_appended`, `turn_end`, `extension_ui_request`, `host_exit`)
 * - Cleanly hibernates after `15 min` idle via `await runtime.dispose()`, keeping `kind: "service"` alive
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	createCodemodeExtension,
	createEventBus,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	hasTrustRequiringProjectResources,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type ExtensionFactory,
	type ExtensionUIContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { resolveConversationManifest, resolveRuntimeManifest } from "@pika/agent-modules/manifest";
import {
	getCouncilHostStop,
	getHerderHostStop,
	getHostConfig,
	getOrCreateSessionModesRegistry,
	getOrCreateSwarmBoardsRegistry,
	getSubagentsHostStop,
	readActiveDescendants,
	readSessionModes,
	setBrowserHumanLeaseSlot,
	setDesktopHumanLeaseSlot,
	setFffBackendSlot,
	setHostConfig,
	setRelayIpcBridge,
	setStructuredUiBridge,
	subscribeActiveDescendants,
	type RuntimeHostConfig,
	type SessionModesRegistry,
	type SwarmBoard,
} from "@pika/agent-modules/runtime-registry";
import {
	DEFAULT_CONVERSATION_TOOLS,
	isServiceTier,
	LIMITS,
	sanitize,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentImage,
	type AgentInitialPrompt,
	type AgentKind,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentTelemetrySnapshot,
	type AgentUIResponse,
	type ConversationTools,
	type DiffReviewPayload,
	type FindingsPickerPayload,
	type HerderReviewPayload,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type ServiceTier,
	type SessionEntryRecord,
	type StopTaskTarget,
} from "@pika/protocol/protocol";
import {
	AgentTelemetryTracker,
	DEFAULT_TELEMETRY_THROTTLE_MS,
	estimateSessionContextComposition,
	estimateSessionSystemTokens,
	forwardServiceTierToSession,
	installServiceTierWrapper,
	TelemetryBroadcaster,
	type ModelCostLike,
	type ServiceTierSessionLike,
	type TelemetryEventInput,
} from "./agent-telemetry.ts";

export {
	AgentTelemetryTracker,
	DEFAULT_TELEMETRY_THROTTLE_MS,
	estimateSessionContextComposition,
	estimateSessionSystemTokens,
	forwardServiceTierToSession,
	installServiceTierWrapper,
	TelemetryBroadcaster,
};

export const IDLE_HIBERNATE_MS = 15 * 60_000;
export const PREWARM_IDLE_HIBERNATE_MS = 2 * 60_000;
export const DEFAULT_COALESCE_MS = 33;
export const APPROVAL_RESOLUTION_CUSTOM_TYPE = "pika.approval_resolution";

export interface ApprovalResolutionEntryData {
	v: 1;
	requestId: string;
	method: PendingAgentUIRequest["method"];
	title: string;
	path?: string;
	tool?: "edit" | "write";
	outcome: {
		tone: "positive" | "neutral" | "negative";
		decisionLabel: string;
		summary?: string;
		note?: string;
	};
	resolvedAt: number;
}

export const BARRIER_EVENT_TYPES = new Set(["message_end", "entry_appended", "turn_end", "extension_ui_request", "host_exit", "agent_end"]);

export interface HostConfigPayload extends RuntimeHostConfig {
	spoolDir: string;
	nodeHome: string;
	agentDir?: string;
	optionalModules?: string[];
}

export interface WorkerInitMessage {
	type: "init";
	agentId: string;
	sessionId: string;
	rootSessionId: string;
	cwd: string;
	agentDir: string;
	sessionDir: string;
	sessionKind?: AgentKind;
	conversationTools?: ConversationTools;
	sessionFile?: string;
	name?: string;
	provider?: string;
	model?: string;
	thinking?: string;
	serviceTier?: ServiceTier;
	hostConfig: HostConfigPayload;
	browserLeases?: Record<string, unknown>;
	desktopLease?: unknown;
	idleHibernateMs?: number;
	/** Shorter initial idle timeout for prewarmed workers; promoted permanently to `idleHibernateMs` on first `command`. */
	initialIdleHibernateMs?: number;
	/** Optional initial `/selfdrive` enablement dispatched right after `bindSession()` + `ready` (coding agents only). */
	initialSelfdrive?: boolean;
	/** Optional initial prompt dispatched right after `bindSession()` + `ready` (and optional `initialSelfdrive`). */
	initialPrompt?: AgentInitialPrompt;
	coalesceMs?: number;
	telemetryThrottleMs?: number;
	readOnlyDream?: boolean;
	skipAgentModules?: boolean;
	injectFauxProvider?: boolean;
}

export type ParentToWorkerMessage =
	| WorkerInitMessage
	| { type: "command"; reqId: string; command: AgentCommand }
	| { type: "set_service_tier"; reqId: string; serviceTier: ServiceTier }
	| { type: "conversation.update_tools"; reqId: string; conversationTools: ConversationTools }
	| { type: "stop_task"; reqId: string; target: StopTaskTarget }
	| { type: "ui_response"; requestId: string; response: AgentUIResponse }
	| { type: "fff.reply"; callId: string; ok: boolean; value?: unknown; error?: string }
	| { type: "relay.frame"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.close"; handleId: string; code?: number; reason?: string }
	| { type: "relay.http_reply"; callId: string; ok: boolean; value?: unknown; error?: string }
	| { type: "lease.browser"; sessionId: string; lease: unknown }
	| { type: "lease.desktop"; lease: unknown }
	| { type: "stats.query"; reqId: string }
	| { type: "hibernate"; reqId?: string; force?: boolean }
	| { type: "shutdown" };

export type WorkerToParentMessage =
	| {
			type: "ready";
			sessionId: string;
			sessionFile?: string;
			leafId: string | null;
			name?: string | null;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			contextUsage?: AgentContextUsage | null;
			telemetry?: AgentTelemetrySnapshot;
			sessionModes?: string[];
			availableCommands?: AgentSlashCommand[];
			activeDescendants?: number;
			tools: string[];
			chdirDisabled: boolean;
	  }
	| { type: "init_error"; message: string }
	| { type: "event"; event: AgentEventPayload; leafId?: string | null; rawSdkDeltas?: number; coalescedWsFrames?: number }
	| { type: "telemetry"; telemetry: AgentTelemetrySnapshot }
	| {
			type: "status";
			runState: string;
			leafId: string | null;
			sessionId?: string;
			sessionFile?: string;
			name?: string | null;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			contextUsage?: AgentContextUsage | null;
			telemetry?: AgentTelemetrySnapshot;
			sessionModes?: string[];
			availableCommands?: AgentSlashCommand[];
			activeDescendants?: number;
	  }
	| { type: "command_reply"; reqId: string; ok: boolean; data?: Record<string, unknown>; code?: string; message?: string }
	| { type: "set_service_tier_reply"; reqId: string; ok: boolean; serviceTier?: ServiceTier; code?: string; message?: string }
	| {
			type: "conversation.update_tools_reply";
			reqId: string;
			ok: boolean;
			needsRecycle?: boolean;
			tools?: string[];
			code?: string;
			message?: string;
	  }
	| { type: "stop_task_reply"; reqId: string; ok: boolean; result?: AgentStopTaskResult; code?: string; message?: string }
	| { type: "ui_request"; request: PendingAgentUIRequest }
	| { type: "fff.call"; callId: string; method: string; params: Record<string, unknown> }
	| { type: "relay.connect"; handleId: string; hello: Record<string, unknown> }
	| { type: "relay.send"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.disconnect"; handleId: string }
	| { type: "relay.http"; callId: string; options: Record<string, unknown> }
	| {
			type: "stats.reply";
			reqId: string;
			rssBytes: number;
			heapUsedBytes: number;
			rawSdkDeltas: number;
			coalescedWsFrames: number;
			activeOneShotProcesses: number;
			activeServiceProcesses: number;
			activeDescendants?: number;
	  }
	| { type: "hibernating" }
	| { type: "hibernate_declined"; reqId?: string; activeDescendants: number; reason: string }
	| { type: "initial_prompt_done" }
	| { type: "initial_prompt_error"; message: string };

// ---------------------------------------------------------------------------------------------------------------
// Delta-only 33 ms coalescer (RFC-004 §3.2.3)

interface BufferedMessageDelta {
	kind: "message_update";
	agentId: string;
	messageId: string;
	contentIndex: number;
	deltaKind: string;
	delta: string;
}

interface BufferedBashDelta {
	kind: "bash_execution_update";
	agentId: string;
	toolCallId?: string;
	command?: string;
	stream?: "stdout" | "stderr";
	delta: string;
}

type BufferedDelta = BufferedMessageDelta | BufferedBashDelta;

/**
 * Coalesces consecutive `message_update` and `bash_execution_update` deltas over `windowMs` (33 ms default),
 * flushing synchronously before any lifecycle barrier (`message_end`, `entry_appended`, `turn_end`,
 * `extension_ui_request`, `host_exit`). Tracks `rawSdkDeltas` vs `coalescedWsFrames` for RFC-006 diagnostics.
 */
export class DeltaCoalescer {
	#windowMs: number;
	#emit: (event: AgentEventPayload) => void;
	#buffer: BufferedDelta | undefined;
	#timer: NodeJS.Timeout | undefined;
	rawSdkDeltas = 0;
	coalescedWsFrames = 0;

	constructor(emit: (event: AgentEventPayload) => void, windowMs = DEFAULT_COALESCE_MS) {
		this.#emit = emit;
		this.#windowMs = windowMs;
	}

	push(event: AgentEventPayload): void {
		if (event.type === "message_update") {
			this.rawSdkDeltas++;
			const agentId = String(event.agentId ?? "");
			const messageId = String(event.messageId ?? "msg");
			const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
			const deltaKind = String(event.kind ?? "text_delta");
			const delta = String(event.delta ?? "");
			if (
				this.#buffer?.kind === "message_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.messageId === messageId &&
				this.#buffer.contentIndex === contentIndex &&
				this.#buffer.deltaKind === deltaKind
			) {
				this.#buffer.delta += delta;
				return;
			}
			this.flush();
			this.#buffer = { kind: "message_update", agentId, messageId, contentIndex, deltaKind, delta };
			this.#arm();
			return;
		}
		if (event.type === "bash_execution_update") {
			this.rawSdkDeltas++;
			const agentId = String(event.agentId ?? "");
			const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
			const command = typeof event.command === "string" ? event.command : undefined;
			const stream = event.stream === "stdout" || event.stream === "stderr" ? event.stream : undefined;
			const delta = String(event.delta ?? "");
			if (
				this.#buffer?.kind === "bash_execution_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.toolCallId === toolCallId &&
				this.#buffer.command === command &&
				this.#buffer.stream === stream
			) {
				this.#buffer.delta += delta;
				return;
			}
			this.flush();
			this.#buffer = {
				kind: "bash_execution_update",
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(command ? { command } : {}),
				...(stream ? { stream } : {}),
				delta,
			};
			this.#arm();
			return;
		}
		if (BARRIER_EVENT_TYPES.has(event.type)) {
			this.flush();
		}
		this.#emit(event);
	}

	flush(): void {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
		const buf = this.#buffer;
		if (!buf) return;
		this.#buffer = undefined;
		this.coalescedWsFrames++;
		if (buf.kind === "message_update") {
			this.#emit({
				type: "message_update",
				agentId: buf.agentId,
				messageId: buf.messageId,
				contentIndex: buf.contentIndex,
				kind: buf.deltaKind,
				delta: buf.delta,
			});
		} else {
			this.#emit({
				type: "bash_execution_update",
				agentId: buf.agentId,
				...(buf.toolCallId ? { toolCallId: buf.toolCallId } : {}),
				...(buf.command ? { command: buf.command } : {}),
				delta: buf.delta,
				...(buf.stream ? { stream: buf.stream } : {}),
			});
		}
	}

	#arm(): void {
		if (this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.flush();
		}, this.#windowMs);
		this.#timer.unref();
	}

	dispose(): void {
		this.flush();
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Synthetic interrupted tool result repair (RFC-004 §3.3.1)

/**
 * Inspects a `SessionManager`'s current branch; if the trailing assistant message contains any unmatched
 * `toolCall` blocks (from a prior worker crash / `SIGKILL`), appends synthetic `toolResult` messages so the
 * next turn never replays tool side effects automatically and remains valid for every LLM provider.
 */
export function repairUnmatchedTrailingToolCalls(sessionManager: SessionManager): string[] {
	const branch = sessionManager.getBranch();
	const unmatched = new Map<string, string>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const msg = entry.message as unknown as Record<string, unknown>;
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			unmatched.clear();
			for (const block of msg.content) {
				if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall") {
					const tc = block as { id?: unknown; name?: unknown };
					if (typeof tc.id === "string" && tc.id.length > 0) {
						unmatched.set(tc.id, typeof tc.name === "string" ? tc.name : "tool");
					}
				}
			}
		} else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
			unmatched.delete(msg.toolCallId);
		} else if (msg.role === "user") {
			unmatched.clear();
		}
	}
	const repaired: string[] = [];
	const now = Date.now();
	for (const [toolCallId, toolName] of unmatched.entries()) {
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [
				{
					type: "text",
					text: "Interrupted: agent host exited before this tool call finished. Do not assume it succeeded or failed without verifying state.",
				},
			],
			isError: true,
			timestamp: now,
		} as never);
		repaired.push(toolCallId);
	}
	return repaired;
}

/**
 * Installs `process.chdir` disabled guard per RFC-004 §3.2.2 (`process.chdir.disabled === true`).
 */
export function disableProcessChdir(): void {
	const disabled = Object.assign(
		(_dir: string): never => {
			throw new Error("chdir disabled");
		},
		{ disabled: true as const },
	);
	process.chdir = disabled as unknown as typeof process.chdir;
}

/** Parses optional module names from `hostConfig.optionalModules` and optional `PIKA_OPTIONAL_MODULES` env override. */
export function resolveEnabledOptionalModules(
	configured?: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const raw = [
		...(configured ?? []),
		...(typeof env.PIKA_OPTIONAL_MODULES === "string"
			? env.PIKA_OPTIONAL_MODULES.split(/[\s,]+/).filter(Boolean)
			: []),
	];
	const seen = new Set<string>();
	const enabled: string[] = [];
	for (const entry of raw) {
		const name = entry.trim();
		if (!name || seen.has(name)) continue;
		seen.add(name);
		enabled.push(name);
	}
	return enabled;
}

function resolveModulesRootDir(): string {
	try {
		const req = createRequire(import.meta.url);
		const candidate = dirname(req.resolve("@pika/agent-modules/manifest"));
		if (existsSync(resolve(candidate, "pika", "index.ts"))) {
			return candidate;
		}
	} catch {
		// Fall back to relative monorepo / packaged sibling layout.
	}
	const here = dirname(fileURLToPath(import.meta.url));
	return resolve(here, "..", "..", "agent-modules");
}

/** Resolves the `packages/agent-modules/` root directory and module paths with `./pika/index.ts` strictly last. */
export function resolveAgentModulePaths(enabledOptional: readonly string[] = []): {
	modulesDir: string;
	extensionPaths: string[];
	skillPaths: string[];
	promptPaths: string[];
} {
	const modulesDir = resolveModulesRootDir();
	const resolved = resolveRuntimeManifest(enabledOptional);
	const extensionPaths = resolved.runtimeModules.map((rel) => resolve(modulesDir, rel));
	const last = extensionPaths.at(-1);
	if (!last || !last.endsWith(join("pika", "index.ts"))) {
		throw new Error("AGENT_RUNTIME_MODULES invariant violated: ./pika/index.ts must be strictly last");
	}
	const skillPaths = resolved.skills.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	const promptPaths = resolved.prompts.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	return { modulesDir, extensionPaths, skillPaths, promptPaths };
}

/** Pi built-in coding tools excluded from Conversation sessions (RFC-008 §4.4). */
export const CONVERSATION_EXCLUDED_BUILTIN_TOOLS = [
	"bash",
	"read",
	"write",
	"edit",
	"grep",
	"find",
	"ls",
	"powershell",
] as const;

export const MAGPIE_WEB_SEARCH_PREFIX = "mcp__magpie_web_search__";
export const MAGPIE_WEB_SEARCH_TOOLS = new Set<string>([
	"mcp__magpie_web_search__web_search",
	"mcp__magpie_web_search__web_fetch",
]);

const CONVERSATION_EXCLUDED_BUILTIN_SET = new Set<string>(CONVERSATION_EXCLUDED_BUILTIN_TOOLS);
const MCP_RESOURCE_TOOL_NAMES = new Set<string>([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

/** Normalizes a partial `ConversationTools` object against `DEFAULT_CONVERSATION_TOOLS`. */
export function normalizeConversationTools(raw?: Partial<ConversationTools>): ConversationTools {
	return {
		browser: typeof raw?.browser === "boolean" ? raw.browser : DEFAULT_CONVERSATION_TOOLS.browser,
		mcp: typeof raw?.mcp === "boolean" ? raw.mcp : DEFAULT_CONVERSATION_TOOLS.mcp,
		memory: typeof raw?.memory === "boolean" ? raw.memory : DEFAULT_CONVERSATION_TOOLS.memory,
		web: typeof raw?.web === "boolean" ? raw.web : DEFAULT_CONVERSATION_TOOLS.web,
	};
}

/** Whether toggling Conversation tools changes loaded extension / MCP server membership and requires an idle recycle. */
export function conversationToolsRequireRecycle(prev: ConversationTools, next: ConversationTools): boolean {
	return prev.browser !== next.browser || prev.web !== next.web || prev.mcp !== next.mcp;
}

/**
 * Resolves the `packages/agent-modules/` paths for a Conversation session (`kind: "conversation"`),
 * enforcing `./pika/index.ts` strictly last and `./agent-browser/index.ts` iff `tools.browser === true`.
 */
export function resolveConversationModulePaths(tools?: Partial<ConversationTools>): {
	modulesDir: string;
	extensionPaths: string[];
	skillPaths: string[];
	promptPaths: string[];
} {
	const modulesDir = resolveModulesRootDir();
	const normalized = normalizeConversationTools(tools);
	const resolved = resolveConversationManifest(normalized);
	const extensionPaths = resolved.runtimeModules.map((rel) => resolve(modulesDir, rel));
	const last = extensionPaths.at(-1);
	if (!last || !last.endsWith(join("pika", "index.ts"))) {
		throw new Error("AGENT_CONVERSATION_MODULES invariant violated: ./pika/index.ts must be strictly last");
	}
	const skillPaths = resolved.skills.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	const promptPaths = resolved.prompts.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	return { modulesDir, extensionPaths, skillPaths, promptPaths };
}

/** Whether `toolName` is permitted for a Conversation under `tools` (RFC-008 §4.4). */
export function isConversationToolAllowed(toolName: string, tools: ConversationTools): boolean {
	if (CONVERSATION_EXCLUDED_BUILTIN_SET.has(toolName)) return false;
	if (toolName === "codemode") return false;
	if (toolName.startsWith("memory_") || toolName.startsWith("recall_")) {
		return tools.memory === true;
	}
	if (toolName === "agent_browser") {
		return tools.browser === true;
	}
	if (toolName === "tool_search") {
		return tools.mcp === true;
	}
	if (toolName.startsWith(MAGPIE_WEB_SEARCH_PREFIX)) {
		return tools.web === true && MAGPIE_WEB_SEARCH_TOOLS.has(toolName);
	}
	if (toolName.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(toolName)) {
		return tools.mcp === true;
	}
	return false;
}

/**
 * Computes the exact active tool allowlist for `session.setActiveToolsByName(allowed)` in a Conversation session,
 * preserving deferred MCP tools loaded via `tool_search` when `tools.mcp === true`.
 */
export function computeConversationAllowedTools(
	allTools: readonly { name: string; exposure?: string }[],
	tools: ConversationTools,
	currentActive: readonly string[] = [],
): string[] {
	const activeSet = new Set(currentActive);
	const allowed: string[] = [];
	const seen = new Set<string>();
	let hasIndirectUserMcp = false;

	for (const tool of allTools) {
		if (!isConversationToolAllowed(tool.name, tools)) continue;
		if (tool.exposure === "hidden") continue;
		const isUserMcp =
			(tool.name.startsWith("mcp__") && !tool.name.startsWith(MAGPIE_WEB_SEARCH_PREFIX)) ||
			MCP_RESOURCE_TOOL_NAMES.has(tool.name);
		if (isUserMcp && (tool.exposure === "deferred" || tool.exposure === "codemode")) {
			hasIndirectUserMcp = true;
		}
	}

	for (const tool of allTools) {
		const { name, exposure } = tool;
		if (seen.has(name) || !isConversationToolAllowed(name, tools) || exposure === "hidden") continue;
		if (name.startsWith("memory_") || name.startsWith("recall_") || name === "agent_browser") {
			seen.add(name);
			allowed.push(name);
			continue;
		}
		if (MAGPIE_WEB_SEARCH_TOOLS.has(name)) {
			seen.add(name);
			allowed.push(name);
			continue;
		}
		if (name === "tool_search") {
			if (activeSet.has("tool_search") || hasIndirectUserMcp) {
				seen.add(name);
				allowed.push(name);
			}
			continue;
		}
		// User MCP tools & MCP resource tools (only reachable here when tools.mcp === true)
		if (exposure === undefined || exposure === "direct" || exposure === "model-only" || activeSet.has(name)) {
			seen.add(name);
			allowed.push(name);
		}
	}
	return allowed;
}

/**
 * Extension factory installed strictly after `createMcpExtension()` in Conversation sessions so the exact
 * active-tool allowlist is re-applied after async MCP discovery (`before_agent_start`, `turn_start`,
 * `mcp_servers_change`) and enforced as a defense-in-depth `tool_call` barrier.
 */
export function createConversationToolGuardExtension(
	getTools: () => ConversationTools,
	initialMcpEnabled?: boolean,
): ExtensionFactory {
	return (pi) => {
		const mcpSectionEnabled = initialMcpEnabled ?? getTools().mcp;
		const syncAllowlist = () => {
			const tools = getTools();
			const allowed = computeConversationAllowedTools(pi.getAllTools(), tools, pi.getActiveTools());
			pi.setActiveTools(allowed);
		};
		pi.on("before_agent_start", (event) => {
			syncAllowlist();
			if (!mcpSectionEnabled && event.systemPromptOptions?.sections) {
				delete event.systemPromptOptions.sections.mcp_servers;
			}
		});
		pi.on("turn_start", () => {
			syncAllowlist();
		});
		pi.on("mcp_servers_change", () => {
			syncAllowlist();
		});
		pi.on("tool_call", (event) => {
			if (!isConversationToolAllowed(event.toolName, getTools())) {
				return {
					block: true,
					reason: `Tool "${event.toolName}" is disabled in this Conversation.`,
				};
			}
			return undefined;
		});
	};
}

/**
 * Computes total live active descendants for an `agent-host` worker:
 * `readActiveDescendants()` (subagents all depths + herder launches + council runs) +
 * `activeOneShotProcesses` + active autonomous modes (`selfdrive` / `goal`).
 */
export function computeTotalActiveDescendants(sessionId: string | undefined, activeOneShotProcesses: number): number {
	const registryCount = readActiveDescendants();
	const blockingModes = readSessionModes(sessionId).filter((m) => m === "selfdrive" || m === "goal").length;
	return registryCount + Math.max(0, Math.floor(activeOneShotProcesses)) + blockingModes;
}

/**
 * Routes typed `agent.stopTask` targets to the trusted host stop hooks in `@pika/agent-modules/runtime-registry`.
 */
export async function dispatchHostStopTask(target: StopTaskTarget): Promise<AgentStopTaskResult> {
	switch (target.kind) {
		case "subagent": {
			const stopFn = getSubagentsHostStop();
			if (!stopFn) return { stopped: false, scope: "subagent" };
			const rawIds = stopFn(target.subagentId);
			const abortedIds = Array.isArray(rawIds) ? rawIds.filter((id): id is string => typeof id === "string" && id.length > 0) : [];
			return abortedIds.length > 0
				? { stopped: true, scope: "subagent", abortedIds }
				: { stopped: false, scope: "subagent" };
		}
		case "herder_launch":
		case "herder_run": {
			const stopFn = getHerderHostStop();
			const stopped = stopFn ? Boolean(await stopFn({ kind: target.kind, runId: target.runId })) : false;
			return { stopped, scope: target.kind };
		}
		case "council": {
			const stopFn = getCouncilHostStop();
			const stopped = stopFn ? Boolean(await stopFn(target.councilId)) : false;
			return { stopped, scope: "council" };
		}
	}
}

const WIRE_PREVIEW_MAX_CHARS = 512;

/**
 * Converts a persisted `SessionEntry` into a wire-safe `AgentAttachEntry`, replacing entries
 * exceeding `LIMITS.oversizedEntryThreshold` (256 KiB) with an `OversizedSessionEntryStub`
 * matching `readSessionEntriesFromFile()`.
 */
export function toWireSessionEntry(entry: SessionEntry): AgentAttachEntry {
	const raw = JSON.stringify(entry);
	const byteLength = Buffer.byteLength(raw, "utf8");
	if (byteLength > LIMITS.oversizedEntryThreshold) {
		const cleaned = raw.replace(/\s+/g, " ").trim();
		const preview = cleaned.length > WIRE_PREVIEW_MAX_CHARS ? `${cleaned.slice(0, WIRE_PREVIEW_MAX_CHARS)}…` : cleaned;
		const stub: OversizedSessionEntryStub = {
			id: entry.id,
			type: entry.type,
			parentId: typeof entry.parentId === "string" ? entry.parentId : null,
			oversized: true,
			byteLength,
			preview,
		};
		return stub;
	}
	return entry as unknown as SessionEntryRecord;
}

/**
 * Tracks persisted `SessionManager` branch entries already forwarded over the live event stream
 * so regular LLM messages (`user`, `assistant`, `toolResult`, `bashExecution`, `compaction`, etc.)
 * are emitted in exact branch order alongside extension `entry_appended` records without gaps or
 * duplicates.
 */
export class SessionEntrySyncer {
	#emittedIds = new Set<string>();
	#lastLeafId: string | null = null;

	constructor(initialBranch: readonly SessionEntry[] = [], initialLeafId?: string | null) {
		this.seed(initialBranch, initialLeafId);
	}

	seed(branch: readonly SessionEntry[], leafId?: string | null): void {
		this.#emittedIds.clear();
		for (const entry of branch) {
			if (typeof entry.id === "string" && entry.id.length > 0) {
				this.#emittedIds.add(entry.id);
			}
		}
		this.#lastLeafId = leafId !== undefined ? leafId : (branch.at(-1)?.id ?? null);
	}

	hasEmitted(id: string): boolean {
		return this.#emittedIds.has(id);
	}

	markEmitted(id: string): void {
		if (id.length > 0) {
			this.#emittedIds.add(id);
		}
	}

	flush(sessionManager: { getLeafId(): string | null; getBranch(): SessionEntry[] }): AgentAttachEntry[] {
		const currentLeafId = sessionManager.getLeafId();
		if (currentLeafId === this.#lastLeafId) return [];
		const branch = sessionManager.getBranch();
		const out: AgentAttachEntry[] = [];
		for (const entry of branch) {
			if (typeof entry.id !== "string" || entry.id.length === 0) continue;
			if (this.#emittedIds.has(entry.id)) continue;
			this.#emittedIds.add(entry.id);
			out.push(toWireSessionEntry(entry));
		}
		this.#lastLeafId = currentLeafId;
		return out;
	}
}

/** Projects a raw pi-coding-agent `AgentSessionEvent` to an RFC-004 wire `AgentEventPayload` (delta-only). */
export function projectSessionEvent(
	agentId: string,
	event: AgentSessionEvent,
	extra?: { durationMs?: number },
): AgentEventPayload | undefined {
	if (event.type === "message_update") {
		const raw = event as unknown as {
			message?: { id?: string; timestamp?: number };
			assistantMessageEvent?: {
				type?: string;
				contentIndex?: number;
				delta?: string;
			};
		};
		const ame = raw.assistantMessageEvent;
		if (!ame || typeof ame.delta !== "string") return undefined;
		const messageId = typeof raw.message?.id === "string" && raw.message.id.length > 0 ? raw.message.id : `m${raw.message?.timestamp ?? 0}`;
		return {
			type: "message_update",
			agentId,
			messageId,
			contentIndex: typeof ame.contentIndex === "number" ? ame.contentIndex : 0,
			kind: typeof ame.type === "string" ? ame.type : "text_delta",
			delta: ame.delta,
		};
	}
	if (event.type === "bash_execution_update") {
		return {
			type: "bash_execution_update",
			agentId,
			...(typeof event.id === "string" ? { toolCallId: event.id } : {}),
			delta: event.delta,
		};
	}
	const durationMs =
		event.type === "tool_execution_end"
			? typeof extra?.durationMs === "number" && Number.isFinite(extra.durationMs) && extra.durationMs >= 0
				? Math.round(extra.durationMs)
				: typeof (event as { durationMs?: unknown }).durationMs === "number" &&
					  Number.isFinite((event as { durationMs: number }).durationMs) &&
					  (event as { durationMs: number }).durationMs >= 0
					? Math.round((event as { durationMs: number }).durationMs)
					: undefined
			: undefined;
	return {
		...(event as unknown as Record<string, unknown>),
		type: event.type,
		agentId,
		...(durationMs !== undefined ? { durationMs } : {}),
	};
}

const SLASH_COMMAND_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const MAX_COMMAND_DESCRIPTION_CHARS = 256;

/**
 * Sanitizes a Pi `session_info` display name so it strictly satisfies `@pika/protocol`'s
 * `label(LIMITS.maxAgentName)` contract (no ANSI/control characters, collapsed single-line
 * whitespace, bounded to `LIMITS.maxAgentName` UTF-16 code units without splitting a surrogate pair).
 */
export function normalizeAgentSessionName(raw: unknown): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = sanitize(raw).replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
	if (!cleaned) return undefined;
	if (cleaned.length <= LIMITS.maxAgentName) return cleaned;
	let cut = cleaned.slice(0, LIMITS.maxAgentName);
	const lastCode = cut.charCodeAt(cut.length - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		cut = cut.slice(0, -1);
	}
	return cut.trim() || undefined;
}

function extractSessionName(session?: AgentSession): string | null {
	return normalizeAgentSessionName(session?.sessionManager.getSessionName()) ?? null;
}

const CORE_BUILTIN_SLASH_COMMANDS: readonly AgentSlashCommand[] = [
	{ name: "compact", description: "Manually compact the session context", source: "builtin" },
	{ name: "new", description: "Start a new session", source: "builtin" },
];

export type SessionModesRegistryLike = SessionModesRegistry;
export { getOrCreateSessionModesRegistry, readSessionModes };

/** Reads live context usage from `session.getContextUsage?.()`, clamping `percent` to `[0, 100]`. */
export function extractContextUsage(
	session:
		| {
				getContextUsage?: () => { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
		  }
		| undefined,
): AgentContextUsage | undefined {
	if (!session || typeof session.getContextUsage !== "function") return undefined;
	try {
		const raw = session.getContextUsage();
		if (!raw || raw.tokens == null || !Number.isFinite(raw.tokens) || !Number.isFinite(raw.contextWindow) || raw.contextWindow <= 0) {
			return undefined;
		}
		const tokens = Math.max(0, Math.round(raw.tokens));
		const contextWindow = Math.round(raw.contextWindow);
		if (contextWindow <= 0) return undefined;
		const percent = Math.min(100, Math.max(0, Math.round((tokens / contextWindow) * 100)));
		return { tokens, contextWindow, percent };
	} catch {
		return undefined;
	}
}

export interface CommandCollectionSessionLike {
	extensionRunner?: {
		getRegisteredCommands?: () => readonly { invocationName?: string; name?: string; description?: string }[];
	};
	promptTemplates?: readonly { name: string; description?: string }[];
	resourceLoader?: {
		getPrompts?: () => { prompts: readonly { name: string; description?: string }[] };
		getSkills?: () => { skills: readonly { name: string; description?: string }[] };
	};
}

function normalizeSlashCommand(
	rawName: unknown,
	rawDescription: unknown,
	source: AgentSlashCommand["source"],
): AgentSlashCommand | undefined {
	if (typeof rawName !== "string") return undefined;
	const name = rawName.trim().replace(/^\/+/, "");
	if (!SLASH_COMMAND_NAME_RE.test(name)) return undefined;
	let description: string | undefined;
	if (typeof rawDescription === "string") {
		const clean = rawDescription.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
		if (clean.length > 0) {
			description = clean.length > MAX_COMMAND_DESCRIPTION_CHARS ? `${clean.slice(0, MAX_COMMAND_DESCRIPTION_CHARS - 1)}…` : clean;
		}
	}
	return {
		name,
		...(description ? { description } : {}),
		...(source ? { source } : {}),
	};
}

/**
 * Collects registered extension commands, prompt templates, skills, and core headless built-ins
 * (`compact`, `new`) into a normalized, deduplicated, sensibly bounded, sorted `AgentSlashCommand[]`.
 */
export function collectAvailableCommands(
	session: CommandCollectionSessionLike | undefined,
	limit: number = LIMITS.maxAvailableCommands,
): AgentSlashCommand[] {
	const seen = new Set<string>();
	const extensions: AgentSlashCommand[] = [];
	const builtins: AgentSlashCommand[] = [];
	const prompts: AgentSlashCommand[] = [];
	const skills: AgentSlashCommand[] = [];

	const add = (target: AgentSlashCommand[], cmd: AgentSlashCommand | undefined) => {
		if (!cmd || seen.has(cmd.name)) return;
		seen.add(cmd.name);
		target.push(cmd);
	};

	try {
		for (const cmd of session?.extensionRunner?.getRegisteredCommands?.() ?? []) {
			add(extensions, normalizeSlashCommand(cmd.invocationName ?? cmd.name, cmd.description, "extension"));
		}
	} catch {
		// Best effort.
	}

	for (const builtin of CORE_BUILTIN_SLASH_COMMANDS) {
		add(builtins, builtin);
	}

	try {
		const templates = session?.promptTemplates ?? session?.resourceLoader?.getPrompts?.().prompts ?? [];
		for (const tpl of templates) {
			add(prompts, normalizeSlashCommand(tpl.name, tpl.description, "prompt"));
		}
	} catch {
		// Best effort.
	}

	try {
		for (const skill of session?.resourceLoader?.getSkills?.().skills ?? []) {
			const raw = typeof skill.name === "string" ? skill.name.trim().replace(/^\/+/, "") : "";
			if (!raw) continue;
			const fullName = raw.startsWith("skill:") ? raw : `skill:${raw}`;
			add(skills, normalizeSlashCommand(fullName, skill.description, "skill"));
		}
	} catch {
		// Best effort.
	}

	// Prioritize built-ins and extension commands before prompts/skills when bounding the list.
	const maxItems = Math.max(0, Math.min(limit, LIMITS.maxAvailableCommands));
	return [...builtins, ...extensions, ...prompts, ...skills].slice(0, maxItems).sort((a, b) => a.name.localeCompare(b.name));
}

const MAX_APPROVAL_TITLE_CHARS = 512;
const MAX_APPROVAL_SUMMARY_CHARS = 160;
const MAX_APPROVAL_NOTE_CHARS = 240;

function truncateApprovalText(value: string, maxChars: number): string {
	const clean = sanitize(value).replace(/\s+/g, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Builds the persisted `pika.approval_resolution` custom JSONL entry payload for a resolved UI request.
 * Pi SDK strictly excludes `type: "custom"` entries from LLM prompt context while preserving chronological
 * branch order across reloads, hibernation, and multi-device `agent.attach`.
 */
export function buildApprovalResolutionEntryData(
	request: PendingAgentUIRequest,
	response: AgentUIResponse,
	resolvedAt: number = Date.now(),
): ApprovalResolutionEntryData {
	const title = truncateApprovalText(request.title?.trim() || "Approval request", MAX_APPROVAL_TITLE_CHARS) || "Approval request";
	const path = request.method === "diff_review" && request.payload.path ? truncateApprovalText(request.payload.path, 512) : undefined;
	const tool =
		request.method === "diff_review" && (request.payload.tool === "edit" || request.payload.tool === "write")
			? request.payload.tool
			: undefined;

	let tone: "positive" | "neutral" | "negative" = "positive";
	let decisionLabel = "Submitted";
	let summary: string | undefined;
	let note: string | undefined;

	if ("note" in response && typeof response.note === "string") {
		const cleanNote = truncateApprovalText(response.note, MAX_APPROVAL_NOTE_CHARS);
		if (cleanNote) note = cleanNote;
	}

	if ("cancelled" in response && response.cancelled === true) {
		tone = "neutral";
		decisionLabel = "Cancelled";
	} else if ("choice" in response) {
		if (response.choice === "apply") {
			tone = "positive";
			decisionLabel = "Applied";
		} else if (response.choice === "approve") {
			tone = "positive";
			decisionLabel = "Approved";
		} else {
			tone = "negative";
			decisionLabel = "Denied";
		}
	} else if ("confirmed" in response) {
		if (response.confirmed) {
			tone = "positive";
			decisionLabel = "Approved";
		} else {
			tone = "negative";
			decisionLabel = "Denied";
		}
	} else if ("selected" in response) {
		tone = "positive";
		decisionLabel = "Submitted";
		const total = request.method === "findings_picker" ? request.payload.findings.length : undefined;
		summary = total !== undefined ? `${response.selected.length} of ${total} selected` : `${response.selected.length} selected`;
	} else if ("value" in response) {
		tone = "positive";
		decisionLabel = request.method === "select" ? "Selected" : "Submitted";
		const trimmed = truncateApprovalText(response.value, MAX_APPROVAL_SUMMARY_CHARS);
		if (trimmed) summary = trimmed;
	}

	if (!summary) {
		switch (request.method) {
			case "diff_review":
				if (path) summary = truncateApprovalText(path, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "herder_review": {
				const text = request.payload.summary || (request.payload.kind ? `${request.payload.kind} review` : undefined);
				if (text) summary = truncateApprovalText(text, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			}
			case "confirm":
				if (request.message) summary = truncateApprovalText(request.message, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "findings_picker":
				if (request.payload.title) summary = truncateApprovalText(request.payload.title, MAX_APPROVAL_SUMMARY_CHARS);
				break;
			case "select":
			case "input":
			case "editor":
				break;
		}
	}

	return {
		v: 1,
		requestId: request.id,
		method: request.method,
		title,
		...(path ? { path } : {}),
		...(tool ? { tool } : {}),
		outcome: {
			tone,
			decisionLabel,
			...(summary ? { summary } : {}),
			...(note ? { note } : {}),
		},
		resolvedAt,
	};
}

// ---------------------------------------------------------------------------------------------------------------
// Worker main runtime (executed when spawned as child process)

function sendToParent(msg: WorkerToParentMessage): void {
	if (typeof process.send === "function" && process.connected) {
		try {
			process.send(msg);
		} catch {
			// Parent already disconnected.
		}
	}
}

function sendToParentAndExit(msg: WorkerToParentMessage, exitCode: number): void {
	if (typeof process.send === "function" && process.connected) {
		let exited = false;
		const done = () => {
			if (exited) return;
			exited = true;
			process.exit(exitCode);
		};
		const fallback = setTimeout(done, 250);
		fallback.unref();
		try {
			process.send(msg, undefined, undefined, () => {
				clearTimeout(fallback);
				done();
			});
			return;
		} catch {
			clearTimeout(fallback);
		}
	}
	process.exit(exitCode);
}

function isRunningAsEntrypoint(): boolean {
	if (!process.argv[1]) return false;
	try {
		return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
	} catch {
		return false;
	}
}

async function runWorkerMain(): Promise<void> {
	disableProcessChdir();

	const pendingFff = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const pendingRelayHttp = new Map<string, { path?: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const relayHandles = new Map<
		string,
		{
			onFrame: (frame: string | Record<string, unknown>) => void;
			onClose?: (code?: number, reason?: string) => void;
		}
	>();
	const pendingUi = new Map<
		string,
		{
			request: PendingAgentUIRequest;
			method: PendingAgentUIRequest["method"];
			resolve: (response: AgentUIResponse) => void;
			timer?: NodeJS.Timeout;
		}
	>();

	let runtime: AgentSessionRuntime | undefined;
	let coalescer: DeltaCoalescer | undefined;
	let telemetryTracker: AgentTelemetryTracker | undefined;
	let telemetryBroadcaster: TelemetryBroadcaster | undefined;
	let agentId = "";
	let currentServiceTier: ServiceTier | undefined;
	let sessionKind: AgentKind = "agent";
	let currentConversationTools: ConversationTools = { ...DEFAULT_CONVERSATION_TOOLS };
	let loadedConversationTools: ConversationTools = { ...DEFAULT_CONVERSATION_TOOLS };
	let steadyIdleHibernateMs = IDLE_HIBERNATE_MS;
	let idleHibernateMs = IDLE_HIBERNATE_MS;
	let promotedFromPrewarm = true;
	let idleTimer: NodeJS.Timeout | undefined;
	let activeOneShotProcesses = 0;
	let activeServiceProcesses = 0;
	let isBusy = false;
	let isReady = false;
	let hibernating = false;
	let lastRunState = "idle";
	let unsubActiveDescendants: (() => void) | undefined;
	let flushSessionEntries: () => void = () => {};
	let seedSessionEntries: () => void = () => {};
	let ensureProjectTrust: (session: AgentSession) => Promise<void> = async () => {};
	let initialBootstrapPromise: Promise<void> | undefined;

	const browserLeases = new Map<string, unknown>();
	const promptUiListeners = new Set<() => void>();
	const modesRegistry = getOrCreateSessionModesRegistry();
	const swarmBoardsRegistry = getOrCreateSwarmBoardsRegistry();

	const computeActiveDescendants = (): number =>
		computeTotalActiveDescendants(runtime?.session.sessionId, activeOneShotProcesses);

	const applyConversationToolAllowlist = (session: AgentSession): void => {
		if (sessionKind !== "conversation") return;
		const allowed = computeConversationAllowedTools(
			session.getAllTools(),
			currentConversationTools,
			session.getActiveToolNames(),
		);
		session.setActiveToolsByName(allowed);
	};

	const emitEvent = (event: AgentEventPayload, leafId?: string | null) => {
		sendToParent({
			type: "event",
			event,
			...(leafId !== undefined ? { leafId } : {}),
			...(coalescer ? { rawSdkDeltas: coalescer.rawSdkDeltas, coalescedWsFrames: coalescer.coalescedWsFrames } : {}),
		});
	};

	const emitStatus = (runState: string, session?: AgentSession, extra?: { availableCommands?: AgentSlashCommand[] }) => {
		lastRunState = runState;
		telemetryBroadcaster?.cancel();
		const contextUsage = extractContextUsage(session);
		const sessionModes = readSessionModes(session?.sessionId);
		const activeDescendants = computeTotalActiveDescendants(session?.sessionId ?? runtime?.session.sessionId, activeOneShotProcesses);
		const telemetry = telemetryTracker?.snapshot();
		sendToParent({
			type: "status",
			runState,
			leafId: session?.sessionManager.getLeafId() ?? null,
			...(session?.sessionId ? { sessionId: session.sessionId } : {}),
			...(session?.sessionFile ? { sessionFile: session.sessionFile } : {}),
			...(session ? { name: extractSessionName(session) } : {}),
			...(session?.model?.provider ? { provider: session.model.provider } : {}),
			...(session?.model?.id ? { model: session.model.id } : {}),
			...(session?.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
			...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
			contextUsage: contextUsage ?? null,
			...(telemetry ? { telemetry } : {}),
			sessionModes,
			activeDescendants,
			...(extra?.availableCommands ? { availableCommands: extra.availableCommands } : {}),
		});
	};

	const onSessionModesChanged = (changedSessionId: string) => {
		if (!isReady || !runtime || changedSessionId !== runtime.session.sessionId) return;
		const effectiveState = pendingUi.size > 0 ? lastRunState : isBusy || runtime.session.isStreaming ? "running" : "idle";
		emitStatus(effectiveState, runtime.session);
		resetIdleTimer();
	};

	const emitSwarmBoardSnapshot = (board: SwarmBoard) => {
		emitEvent({
			type: "swarm_board",
			agentId,
			board: {
				version: board.version,
				sessionId: board.sessionId,
				updatedAt: board.updatedAt,
				cards: board.cards.map((card) => ({
					id: card.id,
					title: card.title,
					status: card.status,
					...(card.agentId ? { agentId: card.agentId } : {}),
					...(card.agent ? { agent: card.agent } : {}),
					...(card.note ? { note: card.note } : {}),
					createdBy: card.createdBy,
					updatedBy: card.updatedBy,
					createdAt: card.createdAt,
					updatedAt: card.updatedAt,
				})),
			},
		});
	};

	const onSwarmBoardChanged = (board: SwarmBoard) => {
		if (!isReady || !runtime || board.sessionId !== runtime.session.sessionId) return;
		emitSwarmBoardSnapshot(board);
		resetIdleTimer();
	};

	const onActiveDescendantsChanged = () => {
		if (!isReady || !runtime) return;
		const effectiveState = pendingUi.size > 0 ? lastRunState : isBusy || runtime.session.isStreaming ? "running" : "idle";
		emitStatus(effectiveState, runtime.session);
		resetIdleTimer();
	};

	const canHibernateNow = (): boolean => {
		if (hibernating || !runtime) return false;
		if (isBusy || runtime.session.isStreaming) return false;
		if (pendingUi.size > 0) return false;
		if (computeActiveDescendants() > 0) return false;
		return true;
	};

	const performHibernate = async (): Promise<void> => {
		if (hibernating) return;
		hibernating = true;
		modesRegistry.listeners.delete(onSessionModesChanged);
		swarmBoardsRegistry.listeners.delete(onSwarmBoardChanged);
		unsubActiveDescendants?.();
		unsubActiveDescendants = undefined;
		if (idleTimer) clearTimeout(idleTimer);
		telemetryBroadcaster?.cancel();
		flushSessionEntries();
		coalescer?.flush();
		sendToParent({ type: "hibernating" });
		try {
			await runtime?.dispose();
		} catch (error) {
			process.stderr.write(`agent-host dispose error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
		}
		process.exit(0);
	};

	const resetIdleTimer = (): void => {
		if (idleTimer) {
			clearTimeout(idleTimer);
			idleTimer = undefined;
		}
		if (hibernating || !Number.isFinite(idleHibernateMs) || idleHibernateMs <= 0) return;
		if (!canHibernateNow()) return;
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (canHibernateNow()) {
				void performHibernate();
			} else {
				resetIdleTimer();
			}
		}, idleHibernateMs);
		idleTimer.unref();
	};

	const promoteIdleTimer = (): void => {
		if (promotedFromPrewarm) return;
		promotedFromPrewarm = true;
		idleHibernateMs = steadyIdleHibernateMs;
		resetIdleTimer();
	};

	const requestUi = (req: PendingAgentUIRequest, signal?: AbortSignal): Promise<AgentUIResponse> => {
		if (signal?.aborted) return Promise.resolve({ cancelled: true });
		return new Promise((resolvePromise) => {
			coalescer?.flush();
			const cleanup = (response: AgentUIResponse) => {
				const entry = pendingUi.get(req.id);
				if (!entry) return;
				pendingUi.delete(req.id);
				if (entry.timer) clearTimeout(entry.timer);
				if (pendingUi.size === 0 && runtime) {
					emitStatus(isBusy ? "running" : "idle", runtime.session);
					resetIdleTimer();
				}
				resolvePromise(response);
			};
			const timeoutMs = "timeout" in req && typeof req.timeout === "number" && req.timeout > 0 ? req.timeout : undefined;
			const timer = timeoutMs !== undefined ? setTimeout(() => cleanup({ cancelled: true }), timeoutMs) : undefined;
			timer?.unref();
			pendingUi.set(req.id, { request: req, method: req.method, resolve: cleanup, ...(timer ? { timer } : {}) });
			signal?.addEventListener("abort", () => cleanup({ cancelled: true }), { once: true });
			sendToParent({ type: "ui_request", request: req });
			coalescer?.push({ type: "extension_ui_request", agentId, request: req });
			if (runtime) {
				emitStatus(
					req.method === "confirm" || req.method === "diff_review" || req.method === "herder_review" ? "waiting_approval" : "waiting_input",
					runtime.session,
				);
			}
			for (const listener of [...promptUiListeners]) {
				try {
					listener();
				} catch {
					// Ignore listener errors.
				}
			}
		});
	};

	const newReqId = (): string => `ui-${randomBytes(6).toString("hex")}`;

	const buildUiContext = (): ExtensionUIContext => {
		const ctx: Record<string, unknown> = {
			async select(title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "select",
						title,
						options,
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "value" in ans ? ans.value : undefined;
			},
			async confirm(title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "confirm",
						title,
						message,
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "confirmed" in ans ? ans.confirmed : false;
			},
			async input(title: string, placeholder?: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await requestUi(
					{
						id: newReqId(),
						method: "input",
						title,
						...(placeholder !== undefined ? { placeholder } : {}),
						...(opts?.timeout ? { timeout: opts.timeout } : {}),
						createdAt: Date.now(),
					},
					opts?.signal,
				);
				return "value" in ans ? ans.value : undefined;
			},
			async editor(title: string, prefill?: string) {
				const ans = await requestUi({
					id: newReqId(),
					method: "editor",
					title,
					...(prefill !== undefined ? { prefill } : {}),
					createdAt: Date.now(),
				});
				return "value" in ans ? ans.value : undefined;
			},
			notify(message: string, type?: "info" | "warning" | "error") {
				emitEvent({ type: "notify", agentId, message, level: type ?? "info" });
			},
			setStatus() {},
			setWorkingMessage() {},
			setWidget() {},
			setFooter() {},
			setHeader() {},
			setTitle() {},
			onTerminalInput() {
				return () => {};
			},
			setEditorText() {},
			getEditorText() {
				return "";
			},
			pasteToEditor() {},
			setEditorComponent() {},
			addAutocompleteProvider() {},
			getToolsExpanded() {
				return false;
			},
			setToolsExpanded() {},
		};
		return ctx as unknown as ExtensionUIContext;
	};

	const initWorker = async (init: WorkerInitMessage): Promise<void> => {
		agentId = init.agentId;
		currentServiceTier = isServiceTier(init.serviceTier) ? init.serviceTier : undefined;
		sessionKind = init.sessionKind ?? init.hostConfig.sessionKind ?? "agent";
		currentConversationTools = normalizeConversationTools(init.conversationTools ?? init.hostConfig.conversationTools);
		loadedConversationTools = { ...currentConversationTools };
		steadyIdleHibernateMs = init.idleHibernateMs ?? IDLE_HIBERNATE_MS;
		const hasInitialIdleOverride =
			typeof init.initialIdleHibernateMs === "number" &&
			Number.isFinite(init.initialIdleHibernateMs) &&
			init.initialIdleHibernateMs > 0;
		idleHibernateMs = hasInitialIdleOverride ? init.initialIdleHibernateMs! : steadyIdleHibernateMs;
		promotedFromPrewarm = !hasInitialIdleOverride;
		coalescer = new DeltaCoalescer(
			(ev) => emitEvent(ev, runtime?.session.sessionManager.getLeafId()),
			init.coalesceMs ?? DEFAULT_COALESCE_MS,
		);
		telemetryTracker = new AgentTelemetryTracker({
			modelCostProvider: () => runtime?.session.model?.cost as ModelCostLike | undefined,
			contextProvider: () => {
				const session = runtime?.session;
				const composition = estimateSessionContextComposition(session);
				return {
					contextUsage: extractContextUsage(session),
					contextWindow: session?.model?.contextWindow,
					systemTokens: composition ? composition.systemPrompt + composition.toolDefinitions : estimateSessionSystemTokens(session),
					composition,
				};
			},
			sessionIdProvider: () => runtime?.session.sessionId,
		});
		telemetryBroadcaster = new TelemetryBroadcaster(
			(telemetry) => sendToParent({ type: "telemetry", telemetry }),
			init.telemetryThrottleMs ?? DEFAULT_TELEMETRY_THROTTLE_MS,
		);

		// 1. Strict IPC host-config injection (never ambient process.env)
		setHostConfig({
			...init.hostConfig,
			agentDir: init.hostConfig.agentDir ?? init.agentDir,
			sessionKind,
			...(sessionKind === "conversation"
				? { conversationTools: { ...currentConversationTools }, optionalModules: undefined }
				: {}),
		});

		// 2. Live human leases
		if (init.browserLeases && typeof init.browserLeases === "object") {
			for (const [k, v] of Object.entries(init.browserLeases)) {
				browserLeases.set(k, v);
			}
		}
		setBrowserHumanLeaseSlot(browserLeases);
		if (init.desktopLease !== undefined) {
			setDesktopHumanLeaseSlot(init.desktopLease);
		}

		// 3. Shared daemon-owned `fff` IPC transport
		setFffBackendSlot({
			call(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
				if (signal?.aborted) return Promise.reject(new Error("aborted"));
				const callId = `fff-${randomBytes(6).toString("hex")}`;
				return new Promise((resolvePromise, rejectPromise) => {
					const onAbort = () => {
						pendingFff.delete(callId);
						rejectPromise(new Error("aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });
					pendingFff.set(callId, {
						resolve: (value) => {
							signal?.removeEventListener("abort", onAbort);
							resolvePromise(value);
						},
						reject: (error) => {
							signal?.removeEventListener("abort", onAbort);
							rejectPromise(error);
						},
					});
					sendToParent({ type: "fff.call", callId, method, params });
				});
			},
			getPid: () => process.ppid,
		});

		// 4. Multiplexed Relay IPC bridge (zero direct Relay sockets)
		setRelayIpcBridge({
			connect(options) {
				const handleId = `rel-${randomBytes(6).toString("hex")}`;
				relayHandles.set(handleId, {
					onFrame: options.onFrame,
					...(options.onClose ? { onClose: options.onClose } : {}),
				});
				sendToParent({ type: "relay.connect", handleId, hello: options.hello as Record<string, unknown> });
				return {
					send(frame: Record<string, unknown>) {
						try {
							if (telemetryTracker?.ingestRelayFrame(frame, "out") && isReady) {
								telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), false);
							}
						} catch {
							// Best-effort chatroom tracking must never interrupt relay sends.
						}
						sendToParent({ type: "relay.send", handleId, frame });
						return true;
					},
					close() {
						relayHandles.delete(handleId);
						sendToParent({ type: "relay.disconnect", handleId });
					},
				};
			},
			fetch(options: Record<string, unknown>): Promise<unknown> {
				const callId = `rhttp-${randomBytes(6).toString("hex")}`;
				const path = typeof options?.path === "string" ? options.path : undefined;
				return new Promise((resolvePromise, rejectPromise) => {
					pendingRelayHttp.set(callId, {
						...(path ? { path } : {}),
						resolve: resolvePromise,
						reject: rejectPromise,
					});
					sendToParent({ type: "relay.http", callId, options });
				});
			},
		});

		// 5. Structured UI bridge (`diff_review`, `findings_picker`, `herder_review`)
		setStructuredUiBridge({
			async request(kind: string, payload: unknown, options?: { signal?: AbortSignal }) {
				if (kind !== "diff_review" && kind !== "findings_picker" && kind !== "herder_review") {
					return undefined;
				}
				const reqId = newReqId();
				let req: PendingAgentUIRequest;
				if (kind === "diff_review") {
					const raw = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
					const diffPayload: DiffReviewPayload = {
						path: typeof raw.path === "string" ? raw.path : "",
						before: typeof raw.before === "string" ? raw.before : "",
						after: typeof raw.after === "string" ? raw.after : "",
						...(raw.tool === "edit" || raw.tool === "write" ? { tool: raw.tool } : {}),
						...(typeof raw.existed === "boolean" ? { existed: raw.existed } : {}),
						...(typeof raw.diff === "string" ? { diff: raw.diff } : {}),
					};
					req = {
						id: reqId,
						method: "diff_review",
						title: `Review ${diffPayload.path || "change"}`,
						payload: diffPayload,
						createdAt: Date.now(),
					};
				} else if (kind === "findings_picker") {
					const fp = (payload && typeof payload === "object" ? payload : { findings: [] }) as FindingsPickerPayload;
					req = { id: reqId, method: "findings_picker", title: fp.title ?? "Select findings", payload: fp, createdAt: Date.now() };
				} else {
					const hr = (payload && typeof payload === "object" ? payload : {}) as HerderReviewPayload;
					req = { id: reqId, method: "herder_review", title: hr.summary ?? "Herder review", payload: hr, createdAt: Date.now() };
				}
				return await requestUi(req, options?.signal);
			},
		});

		// 6. Per-session EventBus forwarding (`subagents:telemetry`, `herder:run`, `processes`)
		const eventBus = createEventBus();
		eventBus.on("subagents:telemetry", (data) => {
			const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : { value: data };
			coalescer?.push({ type: "subagents_telemetry", agentId, payload });
		});
		eventBus.on("herder:run", (data) => {
			const payload = data && typeof data === "object" ? (data as Record<string, unknown>) : { value: data };
			const runId = typeof payload.runId === "string" && payload.runId ? payload.runId : "run";
			coalescer?.push({ type: "herder_run", agentId, runId, payload });
		});
		const onProcessesUpdate = (data: unknown) => {
			const list = Array.isArray(data)
				? data.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
				: data && typeof data === "object" && Array.isArray((data as { processes?: unknown }).processes)
					? (data as { processes: unknown[] }).processes.filter((item): item is Record<string, unknown> =>
							Boolean(item && typeof item === "object"),
						)
					: [];
			const prevOneShot = activeOneShotProcesses;
			activeOneShotProcesses = list.filter((p) => p.kind !== "service" && p.running !== false && p.status !== "exited").length;
			activeServiceProcesses = list.filter((p) => p.kind === "service" && p.running !== false && p.status !== "exited").length;
			coalescer?.push({ type: "processes_state", agentId, processes: list });
			if (isReady && runtime && prevOneShot !== activeOneShotProcesses) {
				const effectiveState = pendingUi.size > 0 ? lastRunState : isBusy || runtime.session.isStreaming ? "running" : "idle";
				emitStatus(effectiveState, runtime.session);
			}
			resetIdleTimer();
		};
		eventBus.on("processes", onProcessesUpdate);
		eventBus.on("processes:state", onProcessesUpdate);

		// 7. SDK ModelRuntime, ProjectTrustStore, DefaultResourceLoader (explicit built-ins + manifest modules)
		const authPath = join(init.agentDir, "auth.json");
		const modelRuntime = await ModelRuntime.create({
			authPath,
			modelsPath: join(init.agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const trustStore = new ProjectTrustStore(init.agentDir);
		const isConversation = sessionKind === "conversation";
		const initialProjectTrusted =
			!isConversation && (trustStore.get(init.cwd) === true || !hasTrustRequiringProjectResources(init.cwd));
		const settingsManager = SettingsManager.create(init.cwd, init.agentDir, {
			projectTrusted: initialProjectTrusted,
		});
		let projectTrustPromise: Promise<void> | undefined;
		ensureProjectTrust = async (session: AgentSession): Promise<void> => {
			if (isConversation) return;
			const targetCwd = init.cwd;
			if (!hasTrustRequiringProjectResources(targetCwd)) return;
			const existingTrust = trustStore.get(targetCwd);
			const applyTrustedReload = async () => {
				if (settingsManager.isProjectTrusted()) return;
				settingsManager.setProjectTrusted(true);
				try {
					await session.reload();
					installServiceTierWrapper(session as unknown as ServiceTierSessionLike, () => currentServiceTier);
					if (currentServiceTier) {
						forwardServiceTierToSession(session as unknown as ServiceTierSessionLike, currentServiceTier, () => currentServiceTier);
					}
					emitStatus(lastRunState, session, {
						availableCommands: collectAvailableCommands(session),
					});
				} catch (error) {
					process.stderr.write(
						`agent-host trust reload error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
					);
				}
			};
			if (existingTrust !== null) {
				if (existingTrust) await applyTrustedReload();
				return;
			}
			if (!projectTrustPromise) {
				projectTrustPromise = (async () => {
					const ans = await requestUi({
						id: newReqId(),
						method: "confirm",
						title: "Trust project resources?",
						message: `Allow project-local skills and configuration under ${targetCwd}?`,
						createdAt: Date.now(),
					});
					if ("confirmed" in ans) {
						trustStore.set(targetCwd, ans.confirmed);
						if (ans.confirmed) await applyTrustedReload();
					}
				})().finally(() => {
					projectTrustPromise = undefined;
				});
			}
			await projectTrustPromise;
		};
		const modulePaths = init.skipAgentModules
			? { extensionPaths: [] as string[], skillPaths: [] as string[], promptPaths: [] as string[] }
			: isConversation
				? resolveConversationModulePaths(currentConversationTools)
				: resolveAgentModulePaths(resolveEnabledOptionalModules(init.hostConfig.optionalModules));

		const extraFactories: ExtensionFactory[] = [];
		if (init.injectFauxProvider) {
			const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
			const faux = fauxProvider({
				api: "pika-host-faux-api",
				provider: "pika-host-faux",
				models: [
					{ id: "test", name: "Faux Test", reasoning: true, contextWindow: 128_000 },
					{ id: "test-small", name: "Faux Small", reasoning: false, contextWindow: 32_000 },
				],
			});
			const declaredToolNames = (messages: readonly unknown[]): string[] => {
				const names = new Set<string>();
				for (const raw of messages) {
					const m = raw as { role?: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };
					if (m?.role !== "system") continue;
					for (const t of m.toolsAdded ?? []) names.add(t.name);
					for (const t of m.toolsRemoved ?? []) names.delete(t.name);
				}
				return [...names].sort();
			};
			const extractText = (content: unknown): string => {
				if (typeof content === "string") return content;
				if (!Array.isArray(content)) return "";
				return content
					.map((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? String((b as { text?: string }).text ?? "") : ""))
					.join("\n");
			};
			const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<boolean> =>
				new Promise((resolvePromise) => {
					if (signal?.aborted) {
						resolvePromise(true);
						return;
					}
					const timer = setTimeout(() => {
						signal?.removeEventListener("abort", onAbort);
						resolvePromise(false);
					}, ms);
					const onAbort = () => {
						clearTimeout(timer);
						resolvePromise(true);
					};
					signal?.addEventListener("abort", onAbort, { once: true });
				});
			const respond = async (
				context: { messages: readonly unknown[] },
				streamOptions?: { signal?: AbortSignal },
			) => {
				faux.appendResponses([respond]);
				const messages = context?.messages ?? [];
				const tools = declaredToolNames(messages);
				const last = messages.at(-1) as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
				if (last?.role === "toolResult") {
					const text = extractText(last.content);
					const lastUser = [...messages]
						.reverse()
						.find((m) => (m as { role?: string })?.role === "user") as { content?: unknown } | undefined;
					const userText = extractText(lastUser?.content).trim();
					const tailSleep = /\s+__FAUX_THEN_SLEEP__\s+(\d+)\s*$/.exec(userText);
					if (tailSleep) {
						const ms = Math.min(60_000, Math.max(10, Number(tailSleep[1] ?? 10_000)));
						const aborted = await sleepAbortable(ms, streamOptions?.signal);
						if (aborted) return fauxAssistantMessage("aborted", { stopReason: "aborted" });
					}
					return fauxAssistantMessage(
						JSON.stringify({
							toolName: last.toolName ?? "",
							isError: Boolean(last.isError),
							text,
							tools,
						}),
					);
				}
				const text = last?.role === "user" ? extractText(last.content).trim() : "";
				if (text.startsWith("__FAUX_LIST_TOOLS__")) {
					return fauxAssistantMessage(JSON.stringify({ tools }));
				}
				if (text.startsWith("__FAUX_CALL_TOOL__ ")) {
					const rest = text.slice("__FAUX_CALL_TOOL__ ".length).replace(/\s+__FAUX_THEN_SLEEP__\s+\d+\s*$/, "").trim();
					const sp = rest.indexOf(" ");
					const toolName = (sp === -1 ? rest : rest.slice(0, sp)).trim();
					const argText = sp === -1 ? "{}" : rest.slice(sp + 1).trim();
					let args: Record<string, unknown> = {};
					try {
						args = JSON.parse(argText) as Record<string, unknown>;
					} catch {
						args = {};
					}
					return fauxAssistantMessage([fauxToolCall(toolName, args as never)], { stopReason: "toolUse" });
				}
				if (text.startsWith("__FAUX_SLEEP__")) {
					const m = /__FAUX_SLEEP__\s+(\d+)/.exec(text);
					const ms = Math.min(60_000, Math.max(10, Number(m?.[1] ?? 10_000)));
					const aborted = await sleepAbortable(ms, streamOptions?.signal);
					if (aborted) return fauxAssistantMessage("aborted", { stopReason: "aborted" });
					return fauxAssistantMessage("slept");
				}
				return fauxAssistantMessage("faux reply");
			};
			faux.setResponses(Array.from({ length: 16 }, () => respond));
			modelRuntime.registerNativeProvider(faux.provider);
			extraFactories.push((pi) => {
				pi.registerProvider(faux.provider);
			});
		}

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd: runtimeCwd,
			agentDir: runtimeAgentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			let builtinFactories: ExtensionFactory[];
			if (isConversation) {
				builtinFactories = [];
				if (currentConversationTools.web || currentConversationTools.mcp) {
					builtinFactories.push(
						createMcpExtension(
							currentConversationTools.mcp
								? {}
								: {
										loadConfig: () => ({
											servers: [],
											errors: [],
											autoEnableCodemode: false,
										}),
									},
						),
					);
				}
				if (currentConversationTools.mcp) {
					builtinFactories.push(createToolSearchExtension());
				}
				builtinFactories.push(...extraFactories);
				builtinFactories.push(
					createConversationToolGuardExtension(() => currentConversationTools, loadedConversationTools.mcp),
				);
			} else {
				builtinFactories = [
					createMcpExtension(),
					createCodemodeExtension(),
					createToolSearchExtension(),
					...extraFactories,
				];
			}
			// Never block worker startup (`ready`) on a UI confirm dialog: `agent.spawn` awaits `ready`
			// before any client attaches to render approval cards. Apply already-persisted trust here;
			// undecided projects prompt via `ensureProjectTrust` on the first interactive prompt.
			if (!isConversation && trustStore.get(runtimeCwd) === true && !settingsManager.isProjectTrusted()) {
				settingsManager.setProjectTrusted(true);
			}
			const services = await createAgentSessionServices({
				cwd: runtimeCwd,
				agentDir: runtimeAgentDir,
				settingsManager,
				modelRuntime,
				resourceLoaderOptions: {
					eventBus,
					noExtensions: true,
					noThemes: true,
					...(isConversation ? { noSkills: true, noPromptTemplates: true, noContextFiles: true } : {}),
					additionalExtensionPaths: modulePaths.extensionPaths,
					additionalSkillPaths: modulePaths.skillPaths,
					additionalPromptTemplatePaths: modulePaths.promptPaths,
					extensionFactories: builtinFactories,
				},
			});

			const selectedModel =
				init.provider && init.model
					? modelRuntime.getModel(init.provider, init.model)
					: init.injectFauxProvider
						? modelRuntime.getModel("pika-host-faux", "test")
						: undefined;

			// NEVER pass `tools: []` in Conversations (which strips extension tools!).
			// Instead explicitly exclude Pi's built-in coding tools (and magpie-web-search when web === false).
			const conversationExcludedTools = isConversation
				? currentConversationTools.web
					? [...CONVERSATION_EXCLUDED_BUILTIN_TOOLS]
					: [...CONVERSATION_EXCLUDED_BUILTIN_TOOLS, `${MAGPIE_WEB_SEARCH_PREFIX}*`]
				: undefined;

			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				...(selectedModel ? { model: selectedModel } : {}),
				...(init.thinking ? { thinkingLevel: init.thinking as never } : {}),
				...(init.readOnlyDream ? { tools: ["read", "grep", "find", "ls"] } : {}),
				...(conversationExcludedTools ? { excludeTools: conversationExcludedTools } : {}),
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};

		let sessionManager: SessionManager;
		if (init.sessionFile && existsSync(init.sessionFile)) {
			sessionManager = SessionManager.open(init.sessionFile, init.sessionDir);
			// Repair any unmatched trailing toolCall from a prior crash (never auto-replay tool side effects)
			repairUnmatchedTrailingToolCalls(sessionManager);
		} else {
			sessionManager = SessionManager.create(init.cwd, init.sessionDir, { id: init.sessionId });
		}

		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: init.cwd,
			agentDir: init.agentDir,
			sessionManager,
		});

		const uiContext = buildUiContext();
		let unsubSession: (() => void) | undefined;

		const bindSession = async (session: AgentSession): Promise<void> => {
			flushSessionEntries();
			unsubSession?.();
			await session.bindExtensions({
				mode: "rpc",
				uiContext,
				onError: (err) => {
					process.stderr.write(`extension error: ${err.error}\n`);
				},
				commandContextActions: {
					waitForIdle: () => session.waitForIdle(),
					newSession: (opts) => runtime!.newSession(opts),
					fork: (entryId, opts) => runtime!.fork(entryId, opts),
					navigateTree: (targetId, opts) => session.navigateTree(targetId, opts),
					switchSession: (sessionPath, opts) => runtime!.switchSession(sessionPath, opts),
					reload: () => session.reload(),
				},
			});
			applyConversationToolAllowlist(session);
			installServiceTierWrapper(session as unknown as ServiceTierSessionLike, () => currentServiceTier);
			if (currentServiceTier) {
				forwardServiceTierToSession(session as unknown as ServiceTierSessionLike, currentServiceTier, () => currentServiceTier);
			}
			telemetryTracker?.reset({ preserveChatrooms: true });
			try {
				telemetryTracker?.seedFromEntries(session.sessionManager.getBranch(), session.model?.cost as ModelCostLike | undefined);
			} catch {
				// Best-effort telemetry seeding from existing session history.
			}
			const onDiskAtBind = Boolean(session.sessionFile && existsSync(session.sessionFile));
			const entrySyncer = new SessionEntrySyncer(
				onDiskAtBind ? session.sessionManager.getBranch() : [],
				onDiskAtBind ? session.sessionManager.getLeafId() : null,
			);
			let deferredAfterPersist: AgentEventPayload[] = [];
			let deferredScheduled = false;

			const emitPersistedBranchDelta = (): AgentAttachEntry[] => {
				const newlyPersisted = entrySyncer.flush(session.sessionManager);
				for (const entry of newlyPersisted) {
					coalescer?.push({ type: "entry_appended", agentId, entry });
				}
				return newlyPersisted;
			};

			const drainDeferred = (): void => {
				deferredScheduled = false;
				const newlyPersisted = emitPersistedBranchDelta();
				if (deferredAfterPersist.length === 0) return;
				const batch = deferredAfterPersist;
				deferredAfterPersist = [];
				const lastMessageEntry = [...newlyPersisted].reverse().find((entry) => entry.type === "message");
				for (const ev of batch) {
					if (ev.type === "message_end" && !ev.entry && lastMessageEntry) {
						coalescer?.push({ ...ev, entry: lastMessageEntry });
					} else {
						coalescer?.push(ev);
					}
				}
			};

			flushSessionEntries = drainDeferred;
			seedSessionEntries = () => {
				if (session.sessionFile && existsSync(session.sessionFile)) {
					entrySyncer.seed(session.sessionManager.getBranch(), session.sessionManager.getLeafId());
				}
			};

			unsubSession = session.subscribe((event) => {
				// Flush any previously deferred message_end + its now-persisted SessionEntry first
				// so entries always arrive on the wire strictly in branch order.
				if (deferredAfterPersist.length > 0) {
					drainDeferred();
				}
				const telemetryOutcome = telemetryTracker?.onEvent(event as unknown as TelemetryEventInput);
				const projected = projectSessionEvent(
					agentId,
					event,
					telemetryOutcome?.durationMs !== undefined ? { durationMs: telemetryOutcome.durationMs } : undefined,
				);

				// Pi emits `message_end` synchronously BEFORE `sessionManager.appendMessage(event.message)`.
				// Flush buffered streaming deltas now and defer `message_end` to the next microtask so the
				// persisted `SessionEntry` is emitted via `entry_appended` immediately beforehand.
				if (event.type === "message_end") {
					coalescer?.flush();
					if (projected) {
						deferredAfterPersist.push(projected);
						if (!deferredScheduled) {
							deferredScheduled = true;
							queueMicrotask(drainDeferred);
						}
					}
					if (telemetryOutcome?.changed && isReady) {
						telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), telemetryOutcome.isBarrier);
					}
					return;
				}

				if (event.type === "entry_appended") {
					emitPersistedBranchDelta();
					const rawEntry = (event as { entry?: SessionEntry }).entry;
					const entryId = rawEntry && typeof rawEntry.id === "string" ? rawEntry.id : "";
					if (!entryId || !entrySyncer.hasEmitted(entryId)) {
						if (entryId) entrySyncer.markEmitted(entryId);
						if (projected) {
							coalescer?.push(
								rawEntry && entryId
									? { ...projected, entry: toWireSessionEntry(rawEntry) }
									: projected,
							);
						}
					}
					if (telemetryOutcome?.changed && isReady) {
						telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), telemetryOutcome.isBarrier);
					}
					return;
				}

				if (
					event.type === "turn_end" ||
					event.type === "compaction_end" ||
					event.type === "thinking_level_changed" ||
					event.type === "session_info_changed" ||
					event.type === "agent_end" ||
					event.type === "agent_settled"
				) {
					emitPersistedBranchDelta();
				}

				let statusEmitted = false;
				if (event.type === "agent_start") {
					isBusy = true;
					if (idleTimer) {
						clearTimeout(idleTimer);
						idleTimer = undefined;
					}
					emitStatus("running", session);
					statusEmitted = true;
				} else if (
					event.type === "turn_end" ||
					event.type === "compaction_end" ||
					event.type === "thinking_level_changed" ||
					event.type === "session_info_changed"
				) {
					emitStatus(pendingUi.size > 0 ? lastRunState : isBusy || session.isStreaming ? "running" : "idle", session);
					statusEmitted = true;
				} else if (event.type === "agent_end") {
					// Emit live metadata on agent_end without claiming idle while post-run settlement is still active.
					const settled = !session.isStreaming;
					if (settled) isBusy = false;
					emitStatus(pendingUi.size > 0 ? lastRunState : settled ? "idle" : "running", session);
					statusEmitted = true;
					if (settled) resetIdleTimer();
				} else if (event.type === "agent_settled") {
					isBusy = false;
					emitStatus(pendingUi.size > 0 ? lastRunState : "idle", session);
					statusEmitted = true;
					resetIdleTimer();
				}
				if (projected) {
					coalescer?.push(projected);
				}
				if (!statusEmitted && telemetryOutcome?.changed && isReady) {
					telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), telemetryOutcome.isBarrier);
				}
			});
			// If this bind happened after initial startup (e.g., /molt, /new, /fork, switchSession), emit updated status immediately.
			if (isReady) {
				emitStatus(pendingUi.size > 0 ? lastRunState : isBusy || session.isStreaming ? "running" : "idle", session, {
					availableCommands: collectAvailableCommands(session),
				});
				const reboundBoard = swarmBoardsRegistry.boards.get(session.sessionId);
				if (reboundBoard) emitSwarmBoardSnapshot(reboundBoard);
			}
		};

		modesRegistry.listeners.add(onSessionModesChanged);
		swarmBoardsRegistry.listeners.add(onSwarmBoardChanged);
		unsubActiveDescendants = subscribeActiveDescendants(onActiveDescendantsChanged);
		runtime.setRebindSession(bindSession);
		await bindSession(runtime.session);

		const existingSessionName = extractSessionName(runtime.session);
		if (init.name && !existingSessionName) {
			runtime.session.sessionManager.appendSessionInfo(init.name);
			seedSessionEntries();
		}

		const activeTools = isConversation
			? runtime.session.getActiveToolNames()
			: runtime.session.getAllTools().map((t) => t.name);
		const availableCommands = collectAvailableCommands(runtime.session);
		const contextUsage = extractContextUsage(runtime.session);
		const sessionModes = readSessionModes(runtime.session.sessionId);
		const activeDescendants = computeActiveDescendants();
		const initialTelemetry = telemetryTracker?.snapshot();
		const sessionName = extractSessionName(runtime.session);
		isReady = true;
		sendToParent({
			type: "ready",
			sessionId: runtime.session.sessionId,
			...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
			leafId: runtime.session.sessionManager.getLeafId(),
			name: sessionName,
			...(runtime.session.model?.provider ? { provider: runtime.session.model.provider } : {}),
			...(runtime.session.model?.id ? { model: runtime.session.model.id } : {}),
			...(runtime.session.thinkingLevel ? { thinking: runtime.session.thinkingLevel } : {}),
			...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
			contextUsage: contextUsage ?? null,
			...(initialTelemetry ? { telemetry: initialTelemetry } : {}),
			sessionModes,
			availableCommands,
			activeDescendants,
			tools: activeTools,
			chdirDisabled: Boolean((process.chdir as unknown as { disabled?: boolean }).disabled),
		});
		const initialBoard = swarmBoardsRegistry.boards.get(runtime.session.sessionId);
		if (initialBoard) emitSwarmBoardSnapshot(initialBoard);
		resetIdleTimer();

		if ((init.initialSelfdrive && !isConversation) || init.initialPrompt) {
			let resolveBootstrap!: () => void;
			initialBootstrapPromise = new Promise<void>((res) => {
				resolveBootstrap = res;
			});
			void (async () => {
				try {
					if (init.initialSelfdrive && !isConversation) {
						await runPromptCommand({ message: "/selfdrive" });
					}
					if (init.initialPrompt) {
						let settledTurn: Promise<void> | undefined;
						await runPromptCommand(
							{
								message: init.initialPrompt.message,
								...(init.initialPrompt.images ? { images: init.initialPrompt.images } : {}),
							},
							{
								onTurnPromise: (turnPromise) => {
									settledTurn = turnPromise;
								},
							},
						);
						resolveBootstrap();
						if (settledTurn) {
							await settledTurn;
						}
					} else {
						resolveBootstrap();
					}
					sendToParent({ type: "initial_prompt_done" });
				} catch (error) {
					resolveBootstrap();
					const message = error instanceof Error ? error.message : String(error);
					coalescer?.flush();
					flushSessionEntries();
					sendToParentAndExit({ type: "initial_prompt_error", message }, 1);
				}
			})();
		}
	};

	const runPromptCommand = (
		command: { message: string; images?: AgentImage[]; streamingBehavior?: "steer" | "followUp" },
		options?: { onTurnPromise?: (promise: Promise<void>) => void },
	): Promise<Record<string, unknown>> => {
		if (!runtime) {
			return Promise.reject(new Error("worker not initialized"));
		}
		const session = runtime.session;
		// Ensure any unmatched trailing toolCall from a prior crash is closed with a synthetic interrupted result
		repairUnmatchedTrailingToolCalls(session.sessionManager);
		flushSessionEntries();

		// Support core headless built-in slash commands (`/compact [instructions]`, `/new`) when not overridden by an extension command.
		const trimmed = command.message.trim();
		if (trimmed.startsWith("/")) {
			const spaceIdx = trimmed.indexOf(" ");
			const cmdName = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).trim();
			const cmdArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
			const hasExtCmd = Boolean(session.extensionRunner?.getCommand?.(cmdName));
			if (!hasExtCmd && cmdName === "compact") {
				return (async () => {
					const result = await session.compact(cmdArgs || undefined);
					flushSessionEntries();
					emitStatus(lastRunState, session);
					return {
						handledCommand: "compact",
						summary: result.summary,
						firstKeptEntryId: result.firstKeptEntryId,
						leafId: session.sessionManager.getLeafId(),
					};
				})();
			}
			if (!hasExtCmd && cmdName === "new") {
				return (async () => {
					const res = await runtime!.newSession();
					if (!res.cancelled) isBusy = false;
					emitStatus(isBusy ? lastRunState : "idle", runtime!.session, {
						availableCommands: collectAvailableCommands(runtime!.session),
					});
					resetIdleTimer();
					return {
						handledCommand: "new",
						cancelled: res.cancelled,
						sessionId: runtime!.session.sessionId,
						...(runtime!.session.sessionFile ? { sessionFile: runtime!.session.sessionFile } : {}),
						leafId: runtime!.session.sessionManager.getLeafId(),
					};
				})();
			}
		}

		const promptText = trimmed.startsWith("/") ? trimmed : command.message;
		return new Promise<Record<string, unknown>>((resolveAck, rejectAck) => {
			let replied = false;
			const replyOk = (extra: Record<string, unknown> = {}) => {
				if (replied) return;
				replied = true;
				resolveAck({ leafId: session.sessionManager.getLeafId(), ...extra });
			};
			const replyErr = (error: unknown) => {
				if (replied) return;
				replied = true;
				rejectAck(error instanceof Error ? error : new Error(String(error)));
			};

			// If an extension slash command (e.g. `/selfdrive`) awaits a UI dialog before returning,
			// acknowledge the prompt RPC immediately so the caller never times out while the user decides.
			const onUi = () => replyOk({ disposition: "waiting_ui" });
			promptUiListeners.add(onUi);

			const turnPromise = (async () => {
				await ensureProjectTrust(session);
				await session.prompt(promptText, {
					...(command.images ? { images: command.images } : {}),
					...(command.streamingBehavior ? { streamingBehavior: command.streamingBehavior } : {}),
					source: "rpc",
					preflightResult: (disposition) => {
						if (disposition === "started") {
							isBusy = true;
							if (idleTimer) {
								clearTimeout(idleTimer);
								idleTimer = undefined;
							}
							emitStatus("running", session);
						} else if (disposition === "handled" && !session.isStreaming && pendingUi.size === 0) {
							isBusy = false;
							emitStatus("idle", session);
							resetIdleTimer();
						}
						replyOk({ disposition });
					},
				});
			})()
				.then(() => {
					flushSessionEntries();
					if (!replied) {
						if (!session.isStreaming && pendingUi.size === 0) {
							isBusy = false;
							emitStatus("idle", session);
							resetIdleTimer();
						}
						replyOk();
					} else if (!session.isStreaming && pendingUi.size === 0 && (isBusy || lastRunState !== "idle")) {
						isBusy = false;
						emitStatus("idle", session);
						resetIdleTimer();
					}
				})
				.catch((error) => {
					if (!replied) {
						replyErr(error);
					} else if (options?.onTurnPromise) {
						if (!session.isStreaming && pendingUi.size === 0) {
							isBusy = false;
							emitStatus("idle", session);
							resetIdleTimer();
						}
						throw error;
					} else {
						process.stderr.write(`agent-host prompt error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
					}
					if (!session.isStreaming && pendingUi.size === 0) {
						isBusy = false;
						emitStatus("idle", session);
						resetIdleTimer();
					}
				})
				.finally(() => {
					promptUiListeners.delete(onUi);
				});

			options?.onTurnPromise?.(turnPromise);
		});
	};

	const executeCommand = async (reqId: string, command: AgentCommand): Promise<void> => {
		if (!runtime) {
			sendToParent({ type: "command_reply", reqId, ok: false, code: "io", message: "worker not initialized" });
			return;
		}
		if (command.type !== "abort" && initialBootstrapPromise) {
			await initialBootstrapPromise.catch(() => {});
		}
		const session = runtime.session;
		try {
			switch (command.type) {
				case "prompt": {
					const data = await runPromptCommand(command);
					sendToParent({ type: "command_reply", reqId, ok: true, data });
					return;
				}
				case "steer": {
					await session.steer(command.message, command.images);
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "follow_up": {
					await session.followUp(command.message, command.images);
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "abort": {
					await session.abort();
					isBusy = false;
					emitStatus("idle", session);
					resetIdleTimer();
					sendToParent({ type: "command_reply", reqId, ok: true });
					return;
				}
				case "set_model": {
					let found = runtime.services.modelRuntime.getModel(command.provider, command.modelId);
					if (!found) {
						try {
							await runtime.services.modelRuntime.refresh({
								providers: [command.provider],
								allowNetwork: true,
								force: true,
							});
							found = runtime.services.modelRuntime.getModel(command.provider, command.modelId);
						} catch {
							// Best-effort refresh on model lookup miss.
						}
					}
					if (!found) {
						sendToParent({
							type: "command_reply",
							reqId,
							ok: false,
							code: "not_found",
							message: `model ${command.provider}/${command.modelId} not found`,
						});
						return;
					}
					await session.setModel(found);
					if (command.thinking !== undefined) {
						session.setThinkingLevel(command.thinking as never);
					}
					if (command.serviceTier && isServiceTier(command.serviceTier)) {
						currentServiceTier = command.serviceTier;
						forwardServiceTierToSession(session as unknown as ServiceTierSessionLike, currentServiceTier, () => currentServiceTier);
					}
					flushSessionEntries();
					emitStatus(lastRunState, session);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							provider: found.provider,
							model: found.id,
							...(session.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
							...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
						},
					});
					return;
				}
				case "set_thinking_level": {
					session.setThinkingLevel(command.level as never);
					flushSessionEntries();
					emitStatus(lastRunState, session);
					sendToParent({ type: "command_reply", reqId, ok: true, data: { thinking: session.thinkingLevel } });
					return;
				}
				case "set_service_tier": {
					currentServiceTier = command.serviceTier;
					forwardServiceTierToSession(session as unknown as ServiceTierSessionLike, currentServiceTier, () => currentServiceTier);
					emitStatus(lastRunState, session);
					sendToParent({ type: "command_reply", reqId, ok: true, data: { serviceTier: currentServiceTier } });
					return;
				}
				case "compact": {
					const result = await session.compact(command.customInstructions);
					flushSessionEntries();
					emitStatus(lastRunState, session);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: { summary: result.summary, firstKeptEntryId: result.firstKeptEntryId, leafId: session.sessionManager.getLeafId() },
					});
					return;
				}
				case "new_session": {
					const res = await runtime.newSession(command.parentSession ? { parentSession: command.parentSession } : undefined);
					if (!res.cancelled) isBusy = false;
					emitStatus(isBusy ? lastRunState : "idle", runtime.session, {
						availableCommands: collectAvailableCommands(runtime.session),
					});
					resetIdleTimer();
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							sessionId: runtime.session.sessionId,
							...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
							leafId: runtime.session.sessionManager.getLeafId(),
						},
					});
					return;
				}
				case "fork": {
					const res = await runtime.fork(command.entryId);
					emitStatus(lastRunState, runtime.session, {
						availableCommands: collectAvailableCommands(runtime.session),
					});
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							...(res.selectedText ? { selectedText: res.selectedText } : {}),
							sessionId: runtime.session.sessionId,
							...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
							leafId: runtime.session.sessionManager.getLeafId(),
						},
					});
					return;
				}
				case "navigate_tree": {
					const res = await session.navigateTree(command.targetId, {
						...(command.summarize !== undefined ? { summarize: command.summarize } : {}),
						...(command.customInstructions !== undefined ? { customInstructions: command.customInstructions } : {}),
						...(command.replaceInstructions !== undefined ? { replaceInstructions: command.replaceInstructions } : {}),
						...(command.label !== undefined ? { label: command.label } : {}),
					});
					flushSessionEntries();
					emitStatus(lastRunState, session);
					sendToParent({
						type: "command_reply",
						reqId,
						ok: true,
						data: {
							cancelled: res.cancelled,
							aborted: res.aborted ?? false,
							leafId: session.sessionManager.getLeafId(),
						},
					});
					return;
				}
			}
		} catch (error) {
			sendToParent({
				type: "command_reply",
				reqId,
				ok: false,
				code: "io",
				message: error instanceof Error ? error.message : String(error),
			});
		}
	};

	process.on("message", (msg: ParentToWorkerMessage) => {
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "init":
				void initWorker(msg).catch((error) => {
					sendToParentAndExit(
						{
							type: "init_error",
							message: error instanceof Error ? (error.stack ?? error.message) : String(error),
						},
						1,
					);
				});
				return;
			case "command":
				promoteIdleTimer();
				void executeCommand(msg.reqId, msg.command);
				return;
			case "set_service_tier": {
				currentServiceTier = msg.serviceTier;
				if (runtime) {
					forwardServiceTierToSession(runtime.session as unknown as ServiceTierSessionLike, currentServiceTier, () => currentServiceTier);
					if (isReady) {
						const effectiveState = pendingUi.size > 0 ? lastRunState : isBusy || runtime.session.isStreaming ? "running" : "idle";
						emitStatus(effectiveState, runtime.session);
					}
				}
				sendToParent({ type: "set_service_tier_reply", reqId: msg.reqId, ok: true, serviceTier: currentServiceTier });
				return;
			}
			case "conversation.update_tools": {
				if (sessionKind !== "conversation" || !runtime) {
					sendToParent({
						type: "conversation.update_tools_reply",
						reqId: msg.reqId,
						ok: false,
						code: "invalid",
						message: "worker is not a live conversation session",
					});
					return;
				}
				currentConversationTools = normalizeConversationTools(msg.conversationTools);
				setHostConfig({
					...(getHostConfig() ?? {}),
					sessionKind: "conversation",
					conversationTools: { ...currentConversationTools },
				});
				applyConversationToolAllowlist(runtime.session);
				const needsRecycle = conversationToolsRequireRecycle(loadedConversationTools, currentConversationTools);
				sendToParent({
					type: "conversation.update_tools_reply",
					reqId: msg.reqId,
					ok: true,
					needsRecycle,
					tools: runtime.session.getActiveToolNames(),
				});
				return;
			}
			case "stop_task": {
				void dispatchHostStopTask(msg.target).then(
					(result) => {
						if (runtime) {
							const effectiveState = pendingUi.size > 0 ? lastRunState : isBusy || runtime.session.isStreaming ? "running" : "idle";
							emitStatus(effectiveState, runtime.session);
							resetIdleTimer();
						}
						sendToParent({ type: "stop_task_reply", reqId: msg.reqId, ok: true, result });
					},
					(error) => {
						sendToParent({
							type: "stop_task_reply",
							reqId: msg.reqId,
							ok: false,
							code: "io",
							message: error instanceof Error ? error.message : String(error),
						});
					},
				);
				return;
			}
			case "ui_response": {
				const pending = pendingUi.get(msg.requestId);
				if (pending) {
					if (runtime) {
						try {
							const entryData = buildApprovalResolutionEntryData(pending.request, msg.response, Date.now());
							runtime.session.sessionManager.appendCustomEntry(APPROVAL_RESOLUTION_CUSTOM_TYPE, entryData);
							flushSessionEntries();
						} catch (error) {
							process.stderr.write(
								`agent-host approval resolution persist error: ${error instanceof Error ? error.message : String(error)}\n`,
							);
						}
					}
					pending.resolve(msg.response);
				}
				return;
			}
			case "fff.reply": {
				const pending = pendingFff.get(msg.callId);
				if (!pending) return;
				pendingFff.delete(msg.callId);
				if (msg.ok) pending.resolve(msg.value);
				else pending.reject(new Error(msg.error ?? "fff call failed"));
				return;
			}
			case "relay.frame": {
				try {
					if (telemetryTracker?.ingestRelayFrame(msg.frame, "in") && isReady) {
						telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), false);
					}
				} catch {
					// Best-effort chatroom tracking must never interrupt relay delivery.
				}
				relayHandles.get(msg.handleId)?.onFrame(msg.frame);
				return;
			}
			case "relay.close": {
				const handle = relayHandles.get(msg.handleId);
				relayHandles.delete(msg.handleId);
				handle?.onClose?.(msg.code, msg.reason);
				return;
			}
			case "relay.http_reply": {
				const pending = pendingRelayHttp.get(msg.callId);
				if (!pending) return;
				pendingRelayHttp.delete(msg.callId);
				if (msg.ok) {
					try {
						if (telemetryTracker?.ingestRelayHttpReply(pending.path, msg.value) && isReady) {
							telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), false);
						}
					} catch {
						// Best-effort chatroom tracking must never interrupt relay HTTP replies.
					}
					pending.resolve(msg.value);
				} else pending.reject(new Error(msg.error ?? "relay http call failed"));
				return;
			}
			case "lease.browser": {
				if (msg.lease === undefined || msg.lease === null) browserLeases.delete(msg.sessionId);
				else browserLeases.set(msg.sessionId, msg.lease);
				return;
			}
			case "lease.desktop": {
				if (msg.lease === undefined || msg.lease === null) setDesktopHumanLeaseSlot(undefined);
				else setDesktopHumanLeaseSlot(msg.lease);
				return;
			}
			case "stats.query": {
				const mem = process.memoryUsage();
				sendToParent({
					type: "stats.reply",
					reqId: msg.reqId,
					rssBytes: mem.rss,
					heapUsedBytes: mem.heapUsed,
					rawSdkDeltas: coalescer?.rawSdkDeltas ?? 0,
					coalescedWsFrames: coalescer?.coalescedWsFrames ?? 0,
					activeOneShotProcesses,
					activeServiceProcesses,
					activeDescendants: computeActiveDescendants(),
				});
				return;
			}
			case "hibernate": {
				if (msg.force !== true && !canHibernateNow()) {
					const activeDescendants = computeActiveDescendants();
					sendToParent({
						type: "hibernate_declined",
						...(msg.reqId ? { reqId: msg.reqId } : {}),
						activeDescendants,
						reason: activeDescendants > 0 ? "active_descendants" : "busy",
					});
					return;
				}
				void performHibernate();
				return;
			}
			case "shutdown":
				void performHibernate();
				return;
		}
	});

	process.on("disconnect", () => {
		void performHibernate();
	});
}

if (isRunningAsEntrypoint()) {
	void runWorkerMain();
}

/** Helper to read the header of a session JSONL file without opening/mutating it via SessionManager. */
export function readSessionFileHeader(
	filePath: string,
): { id: string; cwd?: string; parentSession?: string; timestamp?: string } | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const content = readFileSync(filePath, "utf8");
		const nl = content.indexOf("\n");
		const firstLine = (nl >= 0 ? content.slice(0, nl) : content).trim();
		if (!firstLine) return undefined;
		const parsed = JSON.parse(firstLine) as Record<string, unknown>;
		if (parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id) return undefined;
		return {
			id: parsed.id,
			...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
			...(typeof parsed.parentSession === "string" ? { parentSession: parsed.parentSession } : {}),
			...(typeof parsed.timestamp === "string" ? { timestamp: parsed.timestamp } : {}),
		};
	} catch {
		return undefined;
	}
}

/** Helper exported for tests: validates `DefaultResourceLoader({ noExtensions: true, noThemes: true })` built-in wiring. */
export async function probeHeadlessBuiltins(cwd: string, agentDir: string): Promise<string[]> {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		noExtensions: true,
		noThemes: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
		extensionFactories: [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()],
	});
	await loader.reload();
	const exts = loader.getExtensions().extensions;
	const names: string[] = [];
	for (const ext of exts) {
		for (const toolName of ext.tools.keys()) names.push(toolName);
		for (const cmdName of ext.commands.keys()) names.push(`/${cmdName}`);
	}
	return names;
}

export type { SessionEntry };
