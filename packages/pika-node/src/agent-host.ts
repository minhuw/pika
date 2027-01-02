/**
 * Isolated per-root-session `agent-host` worker process (RFC-004 §3.2, RFC-007 §3.4, Wave 2):
 *
 * Runs one root `AgentSession` lineage per Node child process:
 * - Disables `process.chdir` (`process.chdir.disabled === true`)
 * - Receives ONLY non-secret `AgentHostConfig` over Node IPC (ZERO `pkn_` tokens or direct server HTTP/WS!)
 * - Instantiates ONE typed `AgentHostContext` per worker and binds all modules statically via
 *   `createRuntimeExtensions` (zero `Symbol.for`
 *   process globals, zero `DefaultResourceLoader` dynamic `additionalExtensionPaths`, `pika` strictly last)
 * - Delegates `/api/node/agent/*` HTTP, JSONL/Herder ingest, multiplexed Relay RPCs, dream preemption,
 *   `fff` IPC, structured UI, and human leases strictly through typed daemon IPC
 * - Coalesces delta-only `message_update` & `bash_execution_update` events at `33 ms` and flushes synchronously
 *   before lifecycle barriers (`message_end`, `entry_appended`, `turn_end`, `extension_ui_request`, `host_exit`)
 * - Cleanly hibernates after `15 min` idle via `await runtime.dispose()`, keeping `kind: "service"` alive
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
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
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionUIContext,
	type InlineExtension,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
	createAgentHostContext,
	type AgentHostConfig,
	type AgentHostContext,
	type DaemonAgentHttpRequest,
	type DaemonAgentHttpResponse,
	type DaemonIngestStatus,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	type OrchestrationStopTarget,
	type SandboxHostBridge,
	type SandboxHostStatus,
	type SessionModesStore,
} from "@pika/agent-modules/host-context";
import {
	createRuntimeExtensions,
	resolveRuntimeManifest,
} from "@pika/agent-modules/manifest";
import {
	controlProcess,
	ProcessControlError,
	type SharedState as ProcessesSharedState,
} from "@pika/agent-modules/processes";
import { activeOrchestrationChildSessionIds } from "@pika/agent-modules/orchestration-contract";
import type { LaunchGate } from "@pika/agent-modules/sandbox-contract";
import {
	BOT_ASK_LIMITS,
	isAgentProcessInfo,
	isServiceTier,
	LIMITS,
	sanitize,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentImage,
	type AgentInitialPrompt,
	type AgentKind,
	type AgentProcessControlResult,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentTelemetrySnapshot,
	type AgentUIResponse,
	type AskUserAnswer,
	type AskUserOption,
	type AskUserPayload,
	type AskUserQuestion,
	type DiffReviewPayload,
	type ErrorCode,
	type FindingsPickerPayload,
	type HerderReviewPayload,
	type PendingAgentUIRequest,
	type ProcessControlAction,
	type ServiceTier,
	type StopTaskTarget,
} from "@pika/protocol/protocol";
import {
	CONTROL_CHARS_RE,
	normalizeAgentSessionName,
	toWireSessionEntry,
} from "./session-jsonl.ts";

export { normalizeAgentSessionName, readSessionFileHeader, toWireSessionEntry } from "./session-jsonl.ts";
import {
	AgentTelemetryTracker,
	DEFAULT_TELEMETRY_THROTTLE_MS,
	estimateSessionContextComposition,
	extractSessionContextDetails,
	forwardServiceTierToSession,
	installServiceTierWrapper,
	TelemetryBroadcaster,
	type ModelCostLike,
	type ServiceTierSessionLike,
	type TelemetryEventInput,
} from "./agent-telemetry.ts";
import { reviewGuard } from "./review-guard.ts";
import { redactSecrets } from "./diagnostics.ts";
import type { CloudAgentSessionBinding } from "./cloud-agent.ts";
import type { ReviewCall } from "./local-review.ts";
import type { NodeMemoryConfig, NodeRelayConfig } from "./store.ts";

export {
	AgentTelemetryTracker,
	DEFAULT_TELEMETRY_THROTTLE_MS,
	estimateSessionContextComposition,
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

export interface HostConfigPayload extends AgentHostConfig {
	nodeHome: string;
	agentDir?: string;
	optionalModules?: string[];
	memory?: NodeMemoryConfig;
	relay?: NodeRelayConfig;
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
	/** RFC-015 Cloud controller binding (Bot-controlled core `kind: "agent"`). */
	cloudControl?: CloudAgentSessionBinding;
	/** Maximum completed turns before aborting an automated bot run. */
	maxTurns?: number;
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
	/** Optional initial prompt dispatched right after `bindSession()` + `ready`. */
	initialPrompt?: AgentInitialPrompt;
	coalesceMs?: number;
	telemetryThrottleMs?: number;
	initialTelemetry?: AgentTelemetrySnapshot;
	readOnlyDream?: boolean;
	fileReview?: boolean;
	skipAgentModules?: boolean;
	injectFauxProvider?: boolean;
}

export type ParentToWorkerMessage =
	| WorkerInitMessage
	| {
			type: "command";
			reqId: string;
			command: AgentCommand;
			cloudTurn?: { dataOnly?: boolean; resetMaxTurns?: boolean; botEpoch?: number };
	  }
	| { type: "process.control"; reqId: string; processId: string; action: ProcessControlAction; tailBytes?: number }
	| { type: "ui_response"; requestId: string; response: AgentUIResponse }
	| { type: "review.reply"; callId: string; reason?: string }
	| { type: "fff.reply"; callId: string; ok: boolean; value?: unknown; error?: string }
	| { type: "agent.http_reply"; callId: string; response: DaemonAgentHttpResponse }
	| { type: "ingest.status_reply"; callId: string; status: DaemonIngestStatus }
	| { type: "relay.frame"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.state"; handleId: string; online: boolean }
	| { type: "relay.unsupported"; handleId: string; reason: string }
	| { type: "relay.close"; handleId: string; code?: number; reason?: string }
	| { type: "relay.http_reply"; callId: string; response: DaemonAgentHttpResponse }
	| { type: "dream.preempt"; cwd: string }
	| { type: "lease.browser"; sessionId: string; lease: unknown }
	| { type: "lease.desktop"; lease: unknown }
	| { type: "models.refresh" }
	| { type: "stats.query"; reqId: string }
	| { type: "context_details.query"; reqId: string; category?: AgentContextCategory; maxBytes?: number }
	| { type: "hibernate"; reqId?: string; force?: boolean }
	| { type: "shutdown" };

export interface WorkerSandboxSnapshot {
	enabled: boolean;
	source: SandboxHostStatus["source"];
	backend: SandboxHostStatus["backend"];
	locked?: boolean;
	blocked?: boolean;
	reason?: string;
	committedPendingOverride?: boolean;
	persistedOnDisk?: boolean;
}

interface WorkerSnapshotFields {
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
	subagents?: number;
	liveChildSessionIds?: string[];
	sandbox?: WorkerSandboxSnapshot;
	rssBytes?: number;
	heapUsedBytes?: number;
}

/** How the last turn ended: pi's `stopReason` ("stop", "error", "aborted", …). The words of an error stay on this machine. */
export interface TurnEnd {
	stopReason: string;
	errorMessage?: string;
}

export type WorkerToParentMessage =
	| ({ type: "ready"; sessionId: string; tools: string[]; chdirDisabled: boolean } & WorkerSnapshotFields)
	| { type: "init_error"; message: string }
	| { type: "event"; event: AgentEventPayload; leafId?: string | null; rawSdkDeltas?: number; coalescedWsFrames?: number }
	| { type: "telemetry"; telemetry: AgentTelemetrySnapshot }
	| ({ type: "status"; runState: string; sessionId?: string; turnEnd?: TurnEnd } & WorkerSnapshotFields)
	| { type: "command_reply"; reqId: string; ok: boolean; data?: Record<string, unknown>; code?: string; message?: string }
	| { type: "process.control_reply"; reqId: string; ok: boolean; data?: AgentProcessControlResult; code?: string; message?: string }
	| { type: "ui_request"; request: PendingAgentUIRequest }
	| { type: "ui_request_closed"; requestId: string }
	| { type: "review.call"; callId: string; request: ReviewCall }
	| { type: "fff.call"; callId: string; method: string; params: Record<string, unknown> }
	| { type: "agent.http"; callId: string; request: Omit<DaemonAgentHttpRequest, "signal"> }
	| { type: "ingest.open_stream"; sessionId: string; sessionFile: string; cwd: string; meta?: Record<string, unknown> }
	| { type: "ingest.set_meta"; sessionId: string; meta: Record<string, unknown> }
	| { type: "ingest.poke"; sessionId: string }
	| { type: "ingest.close_stream"; sessionId: string }
	| { type: "ingest.herder_run"; runId: string; journalPath: string; goalPath?: string; planPath?: string; meta?: Record<string, unknown> }
	| { type: "ingest.status"; callId: string }
	| { type: "relay.connect"; handleId: string; hello: Record<string, unknown> }
	| { type: "relay.send"; handleId: string; frame: Record<string, unknown> }
	| { type: "relay.disconnect"; handleId: string }
	| { type: "relay.http"; callId: string; options: Record<string, unknown> }
	| { type: "dream.activity"; cwd: string }
	| { type: "stats.reply"; reqId: string; rssBytes: number; heapUsedBytes: number; rawSdkDeltas: number; coalescedWsFrames: number; activeOneShotProcesses: number; activeServiceProcesses: number; activeDescendants?: number }
	| { type: "context_details.reply"; reqId: string; ok: boolean; result?: AgentContextDetailsResult; code?: string; message?: string }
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
	toolName?: string;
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

export const DEFAULT_MAX_COALESCED_DELTA_BYTES = 192 * 1024;

function splitUtf8SafeChunks(text: string, maxBytes: number): string[] {
	if (maxBytes <= 0 || Buffer.byteLength(text, "utf8") <= maxBytes) return [text];
	const chunks: string[] = [];
	let start = 0;
	const len = text.length;
	while (start < len) {
		// Upper-bound slice length by maxBytes (at least 1 byte per UTF-16 code unit, except surrogate pair = 4 bytes for 2 code units).
		let lo = 1;
		let hi = Math.min(len - start, maxBytes);
		// Ensure we don't land on the second half of a surrogate pair when probing
		if (Buffer.byteLength(text.slice(start, start + hi), "utf8") <= maxBytes) {
			let end = start + hi;
			if (end < len) {
				const code = text.charCodeAt(end - 1);
				if (code >= 0xd800 && code <= 0xdbff && end - start > 1) end--;
			}
			chunks.push(text.slice(start, end));
			start = end;
			continue;
		}
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			if (Buffer.byteLength(text.slice(start, start + mid), "utf8") <= maxBytes) {
				lo = mid;
			} else {
				hi = mid - 1;
			}
		}
		let end = start + lo;
		if (end < len) {
			const lastCode = text.charCodeAt(end - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				if (end - start > 1) {
					end--;
				} else {
					// Single surrogate pair exceeds maxBytes (only possible if maxBytes < 4); advance by 2 to guarantee progress.
					end = Math.min(len, start + 2);
				}
			}
		}
		chunks.push(text.slice(start, end));
		start = end;
	}
	return chunks;
}

/**
 * Coalesces consecutive `message_update` and `bash_execution_update` deltas over `windowMs` (33 ms default),
 * flushing early when buffered delta bytes would exceed `maxDeltaBytes` (192 KiB default) and chunking
 * oversized incoming deltas so no single event approaches the 1 MiB E2E record limit.
 * Flushes synchronously before any lifecycle barrier (`message_end`, `entry_appended`, `turn_end`,
 * `extension_ui_request`, `host_exit`). Tracks `rawSdkDeltas` vs `coalescedWsFrames` for RFC-006 diagnostics.
 */
export class DeltaCoalescer {
	#windowMs: number;
	#maxDeltaBytes: number;
	#emit: (event: AgentEventPayload) => void;
	#buffer: BufferedDelta | undefined;
	#bufferBytes = 0;
	#timer: NodeJS.Timeout | undefined;
	rawSdkDeltas = 0;
	coalescedWsFrames = 0;

	constructor(
		emit: (event: AgentEventPayload) => void,
		windowMs = DEFAULT_COALESCE_MS,
		maxDeltaBytes = DEFAULT_MAX_COALESCED_DELTA_BYTES,
	) {
		this.#emit = emit;
		this.#windowMs = windowMs;
		this.#maxDeltaBytes = Math.max(4, Math.floor(maxDeltaBytes));
	}

	push(event: AgentEventPayload): void {
		if (event.type === "message_update") {
			this.rawSdkDeltas++;
			const agentId = String(event.agentId ?? "");
			const messageId = String(event.messageId ?? "msg");
			const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : 0;
			const deltaKind = String(event.kind ?? "text_delta");
			const delta = String(event.delta ?? "");
			const toolName = typeof event.toolName === "string" && event.toolName ? event.toolName : undefined;
			const deltaBytes = Buffer.byteLength(delta, "utf8");
			if (deltaBytes > this.#maxDeltaBytes) {
				this.flush();
				for (const chunk of splitUtf8SafeChunks(delta, this.#maxDeltaBytes)) {
					this.coalescedWsFrames++;
					this.#emit({
						type: "message_update",
						agentId,
						messageId,
						contentIndex,
						kind: deltaKind,
						delta: chunk,
						...(toolName ? { toolName } : {}),
					});
				}
				return;
			}
			if (
				this.#buffer?.kind === "message_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.messageId === messageId &&
				this.#buffer.contentIndex === contentIndex &&
				this.#buffer.deltaKind === deltaKind &&
				this.#buffer.toolName === toolName
			) {
				if (this.#bufferBytes + deltaBytes > this.#maxDeltaBytes) {
					this.flush();
				} else {
					this.#buffer.delta += delta;
					this.#bufferBytes += deltaBytes;
					return;
				}
			} else {
				this.flush();
			}
			this.#buffer = {
				kind: "message_update",
				agentId,
				messageId,
				contentIndex,
				deltaKind,
				delta,
				...(toolName ? { toolName } : {}),
			};
			this.#bufferBytes = deltaBytes;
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
			const deltaBytes = Buffer.byteLength(delta, "utf8");
			if (deltaBytes > this.#maxDeltaBytes) {
				this.flush();
				for (const chunk of splitUtf8SafeChunks(delta, this.#maxDeltaBytes)) {
					this.coalescedWsFrames++;
					this.#emit({
						type: "bash_execution_update",
						agentId,
						...(toolCallId ? { toolCallId } : {}),
						...(command ? { command } : {}),
						delta: chunk,
						...(stream ? { stream } : {}),
					});
				}
				return;
			}
			if (
				this.#buffer?.kind === "bash_execution_update" &&
				this.#buffer.agentId === agentId &&
				this.#buffer.toolCallId === toolCallId &&
				this.#buffer.command === command &&
				this.#buffer.stream === stream
			) {
				if (this.#bufferBytes + deltaBytes > this.#maxDeltaBytes) {
					this.flush();
				} else {
					this.#buffer.delta += delta;
					this.#bufferBytes += deltaBytes;
					return;
				}
			} else {
				this.flush();
			}
			this.#buffer = {
				kind: "bash_execution_update",
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(command ? { command } : {}),
				...(stream ? { stream } : {}),
				delta,
			};
			this.#bufferBytes = deltaBytes;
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
		this.#bufferBytes = 0;
		this.coalescedWsFrames++;
		if (buf.kind === "message_update") {
			this.#emit({
				type: "message_update",
				agentId: buf.agentId,
				messageId: buf.messageId,
				contentIndex: buf.contentIndex,
				kind: buf.deltaKind,
				delta: buf.delta,
				...(buf.toolName ? { toolName: buf.toolName } : {}),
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

function resolveManifestPaths(
	resolved: { runtimeModules: readonly string[]; skills: readonly string[]; prompts: readonly string[] },
	invariantName: string,
): { modulesDir: string; extensionPaths: string[]; skillPaths: string[]; promptPaths: string[] } {
	const modulesDir = resolveModulesRootDir();
	const extensionPaths = resolved.runtimeModules.map((rel) => resolve(modulesDir, rel));
	const last = extensionPaths.at(-1);
	if (!last || !last.endsWith(join("pika", "index.ts"))) {
		throw new Error(`${invariantName} invariant violated: ./pika/index.ts must be strictly last`);
	}
	const skillPaths = resolved.skills.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	const promptPaths = resolved.prompts.map((rel) => resolve(modulesDir, rel)).filter((p) => existsSync(p));
	return { modulesDir, extensionPaths, skillPaths, promptPaths };
}

/** Resolves the `packages/agent-modules/` root directory and module paths with `./pika/index.ts` strictly last. */
export function resolveAgentModulePaths(enabledOptional: readonly string[] = []): {
	modulesDir: string;
	extensionPaths: string[];
	skillPaths: string[];
	promptPaths: string[];
} {
	return resolveManifestPaths(resolveRuntimeManifest(enabledOptional), "AGENT_RUNTIME_MODULES");
}

/**
 * Builds the static formatting guidance injected into `systemPromptOptions.sections.formatting`
 * (pinned for the lifetime of the session so prompt prefix caches hold).
 */
export function buildFormattingPromptSection(options: { includeFileLinks: boolean }): string {
	const lines = [
		"Response formatting:",
		options.includeFileLinks
			? "- Wrap code identifiers, types, commands, CLI flags, config keys, environment variables, version tags, and route/directory snippets (e.g. `/api/health`, `src/`) in inline backticks (`like_this`), not plain text."
			: "- Wrap code identifiers, types, commands, CLI flags, config keys, environment variables, version tags, and path snippets in inline backticks (`like_this`), not plain text.",
		"- Keep HTTP(S) URLs bare or as standard Markdown links (never inside backticks).",
	];
	if (options.includeFileLinks) {
		lines.push(
			"- When referencing workspace files, prefer clickable Markdown links using the basename (or `basename:line`) and an absolute `file://` URL — e.g. `[schema.rs](file:///abs/path/schema.rs)` or `[global.css:273](file:///abs/path/global.css#L273)` (do not wrap the link label in backticks).",
		);
	}
	return lines.join("\n");
}

/** Pins static `systemPromptOptions.sections.formatting` on `before_agent_start` without breaking prefix cache. */
export function createFormattingPromptExtension(options: { includeFileLinks: boolean }): ExtensionFactory {
	const section = buildFormattingPromptSection(options);
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			if (event.systemPromptOptions) {
				event.systemPromptOptions.sections ??= {};
				event.systemPromptOptions.sections.formatting = section;
			}
		});
	};
}

function cleanAskLabel(raw: unknown, maxLen: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = sanitize(raw).replace(/\s+/g, " ").trim();
	if (!clean) return undefined;
	return clean.length <= maxLen ? clean : clean.slice(0, maxLen).trim();
}

function cleanAskText(raw: unknown, maxLen: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const clean = sanitize(raw).trim();
	if (!clean) return undefined;
	return clean.length <= maxLen ? clean : clean.slice(0, maxLen).trim();
}

function uniqueAskId(raw: unknown, fallback: string, used: Set<string>): string {
	const candidate = cleanAskLabel(raw, 64)?.replace(/[\r\n]/g, "") || fallback;
	let id = candidate;
	let suffix = 2;
	while (used.has(id)) {
		const nextSuffix = `_${suffix++}`;
		id = `${candidate.slice(0, Math.max(1, 64 - nextSuffix.length))}${nextSuffix}`;
	}
	used.add(id);
	return id;
}

/** Normalizes raw LLM or bridge input into a strictly bounded `AskUserPayload`. */
export function normalizeAskUserPayload(raw: unknown): AskUserPayload | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	if (!Array.isArray(rec.questions) || rec.questions.length === 0) return null;

	const usedQIds = new Set<string>();
	const questions: AskUserQuestion[] = [];

	for (let qi = 0; qi < rec.questions.length && questions.length < 8; qi++) {
		const item = rec.questions[qi];
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const q = item as Record<string, unknown>;
		const prompt = cleanAskText(q.prompt ?? q.question, 4096);
		if (!prompt) continue;

		const usedOptIds = new Set<string>();
		const options: AskUserOption[] = [];
		if (Array.isArray(q.options)) {
			for (let oi = 0; oi < q.options.length && options.length < 16; oi++) {
				const rawOpt = q.options[oi];
				if (typeof rawOpt === "string") {
					const optLabel = cleanAskText(rawOpt, 512);
					if (!optLabel) continue;
					options.push({ id: uniqueAskId(undefined, `opt${options.length + 1}`, usedOptIds), label: optLabel });
					continue;
				}
				if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) continue;
				const opt = rawOpt as Record<string, unknown>;
				const optLabel = cleanAskText(opt.label ?? opt.title, 512);
				if (!optLabel) continue;
				const optDesc = cleanAskText(opt.description, 2048);
				const optBadge = cleanAskLabel(opt.badge, 64);
				options.push({
					id: uniqueAskId(opt.id, `opt${options.length + 1}`, usedOptIds),
					label: optLabel,
					...(optDesc ? { description: optDesc } : {}),
					...(optBadge ? { badge: optBadge } : {}),
					...(opt.recommended === true ? { recommended: true } : {}),
				});
			}
		}

		const rawKind = q.kind;
		const kind: "single" | "multi" | "text" =
			rawKind === "single" || rawKind === "multi" || rawKind === "text"
				? rawKind === "text" || options.length > 0
					? rawKind
					: "text"
				: options.length > 0
					? "single"
					: "text";

		const header = cleanAskLabel(q.header, 64);
		const description = cleanAskText(q.description, 4096);
		const placeholder = cleanAskText(q.placeholder, 512);
		const allowOther = kind === "text" ? undefined : q.allowOther === false ? false : true;
		const required = q.required === false ? false : true;

		questions.push({
			id: uniqueAskId(q.id, `q${questions.length + 1}`, usedQIds),
			prompt,
			...(header ? { header } : {}),
			...(description ? { description } : {}),
			kind,
			...(options.length > 0 ? { options } : {}),
			...(allowOther !== undefined ? { allowOther } : {}),
			...(placeholder ? { placeholder } : {}),
			...(required === false ? { required: false } : {}),
		});
	}

	if (questions.length === 0) return null;
	const title = cleanAskText(rec.title, 1024);
	const description = cleanAskText(rec.description, 4096);
	const submitLabel = cleanAskLabel(rec.submitLabel, 64);
	return {
		...(title ? { title } : {}),
		...(description ? { description } : {}),
		questions,
		...(submitLabel ? { submitLabel } : {}),
	};
}

/** Summarizes submitted `ask_user` answers into a concise 1-line decision summary for persisted timeline rows. */
export function summarizeAskUserAnswers(
	payload: AskUserPayload,
	answers: readonly AskUserAnswer[],
): string | undefined {
	const byId = new Map(answers.map((ans) => [ans.questionId, ans]));
	const parts: string[] = [];

	for (const question of payload.questions) {
		const ans = byId.get(question.id);
		if (!ans) continue;
		const optionLabels = (ans.selected ?? [])
			.map((optId) => question.options?.find((opt) => opt.id === optId)?.label ?? optId)
			.filter(Boolean);
		const custom = ans.otherText?.trim();
		const valueParts = [...optionLabels, ...(custom ? [custom] : [])];
		if (valueParts.length === 0) continue;
		const valueText = valueParts.join(", ");
		if (payload.questions.length === 1) {
			parts.push(valueText);
		} else {
			const prefix = question.header?.trim();
			parts.push(prefix ? `${prefix}: ${valueText}` : valueText);
		}
	}

	if (parts.length === 0) {
		return answers.length > 0 ? `${answers.length} answered` : undefined;
	}
	return truncateApprovalText(parts.join(" · "), MAX_APPROVAL_SUMMARY_CHARS) || undefined;
}

function formatAskUserToolResult(
	payload: AskUserPayload,
	response: AgentUIResponse,
): { text: string; details: Record<string, unknown> } {
	if ("cancelled" in response && response.cancelled === true) {
		return {
			text: "User dismissed the interactive question card without answering.",
			details: { status: "cancelled", questionCount: payload.questions.length },
		};
	}
	if (!("answers" in response)) {
		return {
			text: "Interactive question card returned an unexpected response.",
			details: { status: "cancelled", questionCount: payload.questions.length },
		};
	}

	const byId = new Map(response.answers.map((ans) => [ans.questionId, ans]));
	const resolvedItems: Array<{
		questionId: string;
		header?: string;
		prompt: string;
		selected: Array<{ id: string; label: string }>;
		otherText?: string;
	}> = [];
	const lines: string[] = ["User answered the interactive questions:"];

	for (const question of payload.questions) {
		const ans = byId.get(question.id);
		const selected = (ans?.selected ?? []).map((optId) => ({
			id: optId,
			label: question.options?.find((opt) => opt.id === optId)?.label ?? optId,
		}));
		const otherText = ans?.otherText?.trim() || undefined;
		resolvedItems.push({
			questionId: question.id,
			...(question.header ? { header: question.header } : {}),
			prompt: question.prompt,
			selected,
			...(otherText ? { otherText } : {}),
		});
		const heading = question.header ? `${question.header} (${question.prompt})` : question.prompt;
		const renderedParts = [
			...selected.map((s) => `${s.label} [${s.id}]`),
			...(otherText ? [`Custom: ${otherText}`] : []),
		];
		lines.push(`- ${heading}: ${renderedParts.length > 0 ? renderedParts.join("; ") : "(skipped)"}`);
	}

	const note = response.note?.trim();
	if (note) {
		lines.push(`- Note: ${note}`);
	}

	return {
		text: lines.join("\n"),
		details: {
			status: "answered",
			questionCount: payload.questions.length,
			summary: summarizeAskUserAnswers(payload, response.answers),
			answers: resolvedItems,
			...(note ? { note } : {}),
		},
	};
}

const ASK_USER_TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["questions"],
	properties: {
		title: {
			type: "string",
			description: "Optional concise card heading (e.g. 'Design decisions' or 'Clarify scope').",
		},
		description: {
			type: "string",
			description: "Optional short context shown above the questions.",
		},
		submitLabel: {
			type: "string",
			description: "Optional custom submit button text (defaults to 'Submit').",
		},
		questions: {
			type: "array",
			minItems: 1,
			maxItems: 8,
			description: "1 to 8 focused questions to present to the user in a structured interactive card.",
			items: {
				type: "object",
				additionalProperties: false,
				required: ["prompt"],
				properties: {
					id: { type: "string", description: "Stable short identifier (auto-generated if omitted)." },
					header: { type: "string", description: "Short tab label (1–3 words) shown when asking multiple questions." },
					prompt: { type: "string", description: "Clear question text for the user." },
					description: { type: "string", description: "Optional helper note clarifying trade-offs." },
					kind: {
						type: "string",
						enum: ["single", "multi", "text"],
						description: "Selection mode: 'single' (default when options provided), 'multi', or 'text' (free-form).",
					},
					allowOther: {
						type: "boolean",
						description: "Whether to include a built-in custom 'Other' input (defaults to true for single/multi).",
					},
					placeholder: { type: "string", description: "Placeholder text for 'text' or 'Other' inputs." },
					required: { type: "boolean", description: "Whether an answer is required before submit (defaults to true)." },
					options: {
						type: "array",
						maxItems: 16,
						description: "Structured choices for 'single' or 'multi' questions (do not add a manual 'Other' option).",
						items: {
							type: "object",
							additionalProperties: false,
							required: ["label"],
							properties: {
								id: { type: "string", description: "Stable option ID (auto-generated if omitted)." },
								label: { type: "string", description: "Concise choice title." },
								description: { type: "string", description: "Brief explanation of implications or trade-offs." },
								badge: { type: "string", description: "Optional short metadata tag (e.g. 'Low risk', 'Breaking')." },
								recommended: { type: "boolean", description: "Marks the recommended default choice." },
							},
						},
					},
				},
			},
		},
	},
} as const;

const ASK_USER_TOOL_DESCRIPTION =
	"Ask the user 1–8 structured clarifying questions or present architectural/UX choices in an interactive Graphite UI card (single-select, multi-select, or free-text, with built-in custom 'Other' support and recommended option badges). Use this instead of numbered plain-text lists whenever real user input or trade-off decisions are needed; skip it for trivial yes/no checks or facts you can verify by reading the codebase.";

const BOT_ASK_USER_TOOL_DESCRIPTION =
	`Ask the owner ${BOT_ASK_LIMITS.minQuestions} to ${BOT_ASK_LIMITS.maxQuestions} questions with ${BOT_ASK_LIMITS.minOptions} to ${BOT_ASK_LIMITS.maxOptions} options each. Each question is at most ${BOT_ASK_LIMITS.questionChars} characters, each label at most ${BOT_ASK_LIMITS.labelChars} characters and each detail at most ${BOT_ASK_LIMITS.detailChars} characters; labels in one question must differ. The call waits for the answer, from the Bot or the owner. Ask only if you cannot go on. Put the option you recommend first. The owner can always answer in their own words.`;

/** `bot_ask` schema without `item`: what a Bot-controlled Agent may ask through the Bot first. */
const BOT_ASK_USER_TOOL_PARAMETERS = {
	type: "object",
	additionalProperties: false,
	required: ["questions"],
	properties: {
		questions: {
			type: "array",
			minItems: BOT_ASK_LIMITS.minQuestions,
			maxItems: BOT_ASK_LIMITS.maxQuestions,
			items: {
				type: "object",
				additionalProperties: false,
				required: ["question", "options"],
				properties: {
					question: {
						type: "string",
						maxLength: BOT_ASK_LIMITS.questionChars,
						description: `At most ${BOT_ASK_LIMITS.questionChars} characters.`,
					},
					options: {
						type: "array",
						minItems: BOT_ASK_LIMITS.minOptions,
						maxItems: BOT_ASK_LIMITS.maxOptions,
						items: {
							type: "object",
							additionalProperties: false,
							required: ["label"],
							properties: {
								label: {
									type: "string",
									maxLength: BOT_ASK_LIMITS.labelChars,
									description: `At most ${BOT_ASK_LIMITS.labelChars} characters; must differ within one question.`,
								},
								detail: {
									type: "string",
									maxLength: BOT_ASK_LIMITS.detailChars,
									description: `At most ${BOT_ASK_LIMITS.detailChars} characters.`,
								},
							},
						},
					},
				},
			},
		},
	},
} as const;

type AskUserNormalizeResult =
	| { ok: true; payload: AskUserPayload }
	| { ok: false; error: string };

function botAskInvalid(message: string): AskUserNormalizeResult {
	return { ok: false, error: `Invalid ask_user parameters: ${message}` };
}

/** Sanitizes one Bot `ask_user` text field without truncating; over-limit or non-string fails. */
function cleanBotAskText(
	raw: unknown,
	place: string,
	maxLen: number,
	required: boolean,
): { ok: true; value: string | undefined } | { ok: false; error: string } {
	if (raw === undefined || raw === null) {
		return required ? { ok: false, error: `${place} is required.` } : { ok: true, value: undefined };
	}
	if (typeof raw !== "string") return { ok: false, error: `${place} must be a string.` };
	const clean = sanitize(raw).trim();
	if (!clean) {
		return required ? { ok: false, error: `${place} is required.` } : { ok: true, value: undefined };
	}
	if (clean.length > maxLen) {
		return { ok: false, error: `${place} is ${clean.length} characters; the limit is ${maxLen}.` };
	}
	return { ok: true, value: clean };
}

/** Maps the Bot `ask_user` schema to single-select questions with an own answer. */
function normalizeBotAskUserPayload(raw: unknown): AskUserNormalizeResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return botAskInvalid("questions is required.");
	}
	const rec = raw as Record<string, unknown>;
	const { minQuestions, maxQuestions, minOptions, maxOptions, questionChars, labelChars, detailChars } =
		BOT_ASK_LIMITS;
	if (!Array.isArray(rec.questions)) {
		return botAskInvalid(`questions must be an array of ${minQuestions} to ${maxQuestions} questions.`);
	}
	if (rec.questions.length < minQuestions) {
		return botAskInvalid(`questions is ${rec.questions.length} entries; the minimum is ${minQuestions}.`);
	}
	if (rec.questions.length > maxQuestions) {
		return botAskInvalid(`questions is ${rec.questions.length} entries; the limit is ${maxQuestions}.`);
	}
	const questions: AskUserQuestion[] = [];
	for (let qi = 0; qi < rec.questions.length; qi++) {
		const item = rec.questions[qi];
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return botAskInvalid(`questions[${qi}] must be an object.`);
		}
		const q = item as Record<string, unknown>;
		const promptResult = cleanBotAskText(q.question, `questions[${qi}].question`, questionChars, true);
		if (!promptResult.ok) return botAskInvalid(promptResult.error);
		const prompt = promptResult.value;
		if (!prompt) return botAskInvalid(`questions[${qi}].question is required.`);
		if (!Array.isArray(q.options)) {
			return botAskInvalid(
				`questions[${qi}].options must be an array of ${minOptions} to ${maxOptions} options.`,
			);
		}
		if (q.options.length < minOptions) {
			return botAskInvalid(
				`questions[${qi}].options is ${q.options.length} entries; the minimum is ${minOptions}.`,
			);
		}
		if (q.options.length > maxOptions) {
			return botAskInvalid(
				`questions[${qi}].options is ${q.options.length} entries; the limit is ${maxOptions}.`,
			);
		}
		const options: AskUserOption[] = [];
		const labels = new Map<string, number>();
		for (let oi = 0; oi < q.options.length; oi++) {
			const rawOpt = q.options[oi];
			if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) {
				return botAskInvalid(`questions[${qi}].options[${oi}] must be an object.`);
			}
			const opt = rawOpt as Record<string, unknown>;
			const labelResult = cleanBotAskText(
				opt.label,
				`questions[${qi}].options[${oi}].label`,
				labelChars,
				true,
			);
			if (!labelResult.ok) return botAskInvalid(labelResult.error);
			const label = labelResult.value;
			if (!label) return botAskInvalid(`questions[${qi}].options[${oi}].label is required.`);
			const previous = labels.get(label);
			if (previous !== undefined) {
				return botAskInvalid(
					`questions[${qi}].options[${oi}].label is the same as questions[${qi}].options[${previous}].label; labels must differ.`,
				);
			}
			labels.set(label, oi);
			const detailResult = cleanBotAskText(
				opt.detail,
				`questions[${qi}].options[${oi}].detail`,
				detailChars,
				false,
			);
			if (!detailResult.ok) return botAskInvalid(detailResult.error);
			const detail = detailResult.value;
			options.push({
				id: `opt${oi + 1}`,
				label,
				...(detail ? { description: detail } : {}),
			});
		}
		questions.push({
			id: `q${qi + 1}`,
			prompt,
			kind: "single",
			allowOther: true,
			required: true,
			options,
		});
	}
	return { ok: true, payload: { questions } };
}

function registerAskUserTool(
	pi: ExtensionAPI,
	options: {
		host: AgentHostContext;
		parameters: unknown;
		description: string;
		normalize: (raw: unknown) => AskUserNormalizeResult;
	},
): void {
	const { host, parameters, description, normalize } = options;
	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description,
		parameters: parameters as Parameters<ExtensionAPI["registerTool"]>[0]["parameters"],
		async execute(_toolCallId, params, signal) {
			const normalized = normalize(params);
			if (!normalized.ok) {
				return {
					content: [{ type: "text", text: normalized.error }],
					details: { status: "invalid" },
					isError: true,
				};
			}
			const payload = normalized.payload;
			if (!host.structuredUi) {
				return {
					content: [
						{
							type: "text",
							text: "Interactive ask_user UI is unavailable in this non-interactive session. Ask the user concisely in plain text instead.",
						},
					],
					details: { status: "unavailable" },
				};
			}
			const rawResponse = await host.structuredUi.request("ask_user", payload, { signal });
			if (!rawResponse || typeof rawResponse !== "object") {
				return {
					content: [{ type: "text", text: "User dismissed the interactive question card without answering." }],
					details: { status: "cancelled", questionCount: payload.questions.length },
				};
			}
			const formatted = formatAskUserToolResult(payload, rawResponse as AgentUIResponse);
			return {
				content: [{ type: "text", text: formatted.text }],
				details: formatted.details,
			};
		},
	});
}

/**
 * Registers the built-in interactive `ask_user` tool so models can present structured single-select,
 * multi-select, and free-text decision cards through Pika's E2E encrypted `structuredUi` bridge.
 * Bot-controlled Agents get the `bot_ask` schema (without `item`) mapped to single questions.
 */
export function createAskUserExtension(
	host: AgentHostContext,
	options?: { botControlled?: boolean },
): ExtensionFactory {
	if (options?.botControlled) {
		return (pi) => {
			registerAskUserTool(pi, {
				host,
				parameters: BOT_ASK_USER_TOOL_PARAMETERS,
				description: BOT_ASK_USER_TOOL_DESCRIPTION,
				normalize: normalizeBotAskUserPayload,
			});
		};
	}
	return (pi) => {
		registerAskUserTool(pi, {
			host,
			parameters: ASK_USER_TOOL_PARAMETERS,
			description: ASK_USER_TOOL_DESCRIPTION,
			normalize: (raw) => {
				const payload = normalizeAskUserPayload(raw);
				return payload
					? { ok: true, payload }
					: {
							ok: false,
							error:
								"Invalid ask_user parameters: provide at least 1 question with a non-empty prompt.",
						};
			},
		});
	};
}

export interface InitialModelLookupRuntime {
	getModel(providerId: string, modelId: string): ReturnType<ModelRuntime["getModel"]>;
	getAvailableSnapshot(): ReturnType<ModelRuntime["getAvailableSnapshot"]>;
	getModels(providerId?: string): ReturnType<ModelRuntime["getModels"]>;
	hasConfiguredAuth(providerId: string): boolean;
}

/**
 * Resolves the initial `Model` for a worker session, supporting both explicit `(provider, model)`
 * pairs and bare `model` IDs (or `"provider/model"` strings passed without `provider`), without
 * pairing a bare model ID with an unrelated provider.
 */
export function resolveInitialModel(
	modelRuntime: InitialModelLookupRuntime,
	provider: string | undefined,
	model: string | undefined,
	injectFauxProvider = false,
	allowBareModelFallback = true,
): ReturnType<ModelRuntime["getModel"]> {
	const cleanProvider = provider?.trim() || undefined;
	const cleanModel = model?.trim() || undefined;
	if (cleanProvider && cleanModel) {
		const exact = modelRuntime.getModel(cleanProvider, cleanModel);
		if (exact) return exact;
		return injectFauxProvider ? modelRuntime.getModel("pika-host-faux", "test") : undefined;
	}
	if (cleanModel) {
		// RFC-016 §6.1: Cloud-controlled agents require an exact (provider, model) match; bare-ID fallback is disabled.
		if (!allowBareModelFallback) return injectFauxProvider ? modelRuntime.getModel("pika-host-faux", "test") : undefined;
		const slash = cleanModel.indexOf("/");
		if (slash > 0 && slash < cleanModel.length - 1) {
			const splitMatch = modelRuntime.getModel(cleanModel.slice(0, slash), cleanModel.slice(slash + 1));
			if (splitMatch) return splitMatch;
		}
		const availableMatch = modelRuntime.getAvailableSnapshot().find((m) => m.id === cleanModel);
		if (availableMatch) return availableMatch;
		const allModels = modelRuntime.getModels();
		const configuredMatch = allModels.find((m) => m.id === cleanModel && modelRuntime.hasConfiguredAuth(m.provider));
		if (configuredMatch) return configuredMatch;
		const anyMatch = allModels.find((m) => m.id === cleanModel);
		if (anyMatch) return anyMatch;
		return injectFauxProvider ? modelRuntime.getModel("pika-host-faux", "test") : undefined;
	}
	return injectFauxProvider ? modelRuntime.getModel("pika-host-faux", "test") : undefined;
}

/**
 * Extension factory enforcing `maxTurns` on bounded automated Bot runs:
 * counts completed turns and blocks further tool calls + triggers abort once the budget is reached.
 */
export interface MaxTurnsGuardState {
	limit: number;
	completedTurns: number;
	tripped: boolean;
}

export function createBotMaxTurnsGuardExtension(
	maxTurns: number | MaxTurnsGuardState,
	onLimitReached: () => void,
): ExtensionFactory {
	const state: MaxTurnsGuardState = typeof maxTurns === "number" ? { limit: maxTurns, completedTurns: 0, tripped: false } : maxTurns;
	return (pi) => {
		pi.on("turn_end", () => {
			state.completedTurns++;
			if (!state.tripped && state.completedTurns >= state.limit) {
				state.tripped = true;
				onLimitReached();
			}
		});
		pi.on("tool_call", () => {
			if (state.tripped || state.completedTurns >= state.limit) {
				return {
					block: true,
					reason: `Bot run reached its maxTurns limit (${state.limit}).`,
				};
			}
			return undefined;
		});
	};
}

/**
 * Computes total live active descendants for an `agent-host` worker directly from `AgentHostContext`:
 * `Math.max(host.activeDescendants.readTotal(), host.orchestrationBridge?.countActive() ?? 0)`
 * + active autonomous modes (`goal`). Managed processes register once through
 * `host.activeDescendants.register("processes", () => liveCount)` (RFC-013 §6.4; no double count).
 */
export function computeTotalActiveDescendants(
	host: AgentHostContext,
	sessionId: string | undefined,
): number {
	const registryCount = host.activeDescendants.readTotal();
	let bridgeCount = 0;
	try {
		const raw = host.orchestrationBridge?.countActive();
		if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
			bridgeCount = Math.floor(raw);
		}
	} catch {
		bridgeCount = 0;
	}
	const blockingModes = host.sessionModes.read(sessionId).filter((m) => m === "goal").length;
	return Math.max(registryCount, bridgeCount) + blockingModes;
}

/** Active subagent count from the orchestration bridge only (excludes processes and goal mode). */
export function computeSubagents(host: AgentHostContext, sessionId: string | undefined): number {
	try {
		const raw = host.orchestrationBridge?.countActive(sessionId);
		return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
	} catch {
		return 0;
	}
}

/** All live child session ids (visible workers + hidden Arena candidates) owned by `sessionId`. */
export function liveChildSessionIdsFor(host: AgentHostContext, sessionId: string | undefined): string[] {
	if (!sessionId) return [];
	const bridge = host.orchestrationBridge;
	if (typeof bridge?.liveChildSessionIds === "function") {
		try {
			const raw = bridge.liveChildSessionIds(sessionId);
			if (Array.isArray(raw)) {
				const ids = new Set<string>();
				for (const sid of raw) {
					if (typeof sid === "string" && sid.length > 0 && sid.length <= 128 && !CONTROL_CHARS_RE.test(sid)) ids.add(sid);
				}
				return [...ids];
			}
		} catch {
			// Fall back to the visible orchestration snapshot below.
		}
	}
	try {
		return activeOrchestrationChildSessionIds(bridge?.getSnapshot(sessionId));
	} catch {
		return [];
	}
}

/** Live-only process ownership set: current root session + currently live child sessions. */
export function computeProcessOwners(host: AgentHostContext, rootSessionId: string | undefined): Set<string> | undefined {
	if (!rootSessionId) return undefined;
	const owners = new Set<string>([rootSessionId]);
	for (const sid of liveChildSessionIdsFor(host, rootSessionId)) owners.add(sid);
	return owners;
}

/** Sanitizes any `agent.process` error: redacts CLI/env secrets and replaces host log paths. */
export function sanitizeProcessControlError(message: string, logPaths: ReadonlySet<string> = new Set()): string {
	let out = redactSecrets(redactProcessCommandSecrets(message));
	for (const logPath of logPaths) {
		if (!logPath) continue;
		out = out.split(`${logPath}.1`).join("[log]").split(logPath).join("[log]");
	}
	out = out.replace(/[^\s"'`]*[\\/]processes[\\/][^\s"'`]*\.log(?:\.1)?/g, "[log]");
	const cleaned = sanitize(out).replace(/\s+/g, " ").trim();
	if (!cleaned) return "Process control failed.";
	return cleaned.length <= 1_024 ? cleaned : `${cleaned.slice(0, 1_023)}…`;
}

function toOrchestrationStopTarget(target: StopTaskTarget): { targetId: string; orchTarget: OrchestrationStopTarget } {
	switch (target.kind) {
		case "worker":
			return { targetId: target.workerId, orchTarget: { kind: "worker", id: target.workerId, workerId: target.workerId } };
		case "herder_launch":
			return { targetId: target.runId, orchTarget: { kind: "herder_launch", id: target.runId, runId: target.runId } };
		case "herder_run":
			return { targetId: target.runId, orchTarget: { kind: "herder_run", id: target.runId, runId: target.runId } };
		case "council":
			return { targetId: target.councilId, orchTarget: { kind: "council", id: target.councilId, councilId: target.councilId } };
	}
}

function classifyOrchestrationErrorCode(message: string): ErrorCode {
	return /not found|does not belong|unknown orchestration session|no active/i.test(message) ? "not_found" : "io";
}

const STOP_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Routes all 4 typed stop target kinds (`worker`, `herder_launch`, `herder_run`, `council`)
 * exclusively through `host.orchestrationBridge.stopTarget(sessionId, target)`.
 */
export async function dispatchHostStopTask(
	host: AgentHostContext,
	target: StopTaskTarget,
	sessionId = "",
): Promise<AgentStopTaskResult> {
	const bridge = host.orchestrationBridge;
	if (!bridge) return { stopped: false, scope: target.kind };
	const { targetId, orchTarget } = toOrchestrationStopTarget(target);
	const res = await bridge.stopTarget(sessionId, orchTarget);
	if (!res.ok) {
		if (res.alreadyStopped) return { stopped: false, scope: target.kind };
		throw new Error(res.error ?? `Failed to stop ${target.kind} "${targetId}"`);
	}
	if (!res.stopped) {
		return { stopped: false, scope: target.kind };
	}
	const rawIds = Array.isArray(res.abortedIds)
		? res.abortedIds
				.filter((id): id is string => typeof id === "string" && STOP_SAFE_ID_RE.test(id) && !id.includes(".."))
				.slice(0, 1_024)
		: [];
	const abortedIds =
		rawIds.length > 0
			? rawIds
			: target.kind === "worker"
				? [targetId]
				: undefined;
	return abortedIds ? { stopped: true, scope: target.kind, abortedIds } : { stopped: true, scope: target.kind };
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

	flush(sessionManager: {
		getLeafId(): string | null;
		getBranch(): SessionEntry[];
		getEntry?(id: string): SessionEntry | undefined;
	}): AgentAttachEntry[] {
		const currentLeafId = sessionManager.getLeafId();
		if (currentLeafId === this.#lastLeafId) return [];
		const newlyFound: SessionEntry[] = [];
		if (currentLeafId && typeof sessionManager.getEntry === "function") {
			const visited = new Set<string>();
			let cur: string | null = currentLeafId;
			while (cur && !visited.has(cur) && !this.#emittedIds.has(cur)) {
				visited.add(cur);
				const entry = sessionManager.getEntry(cur);
				if (!entry) break;
				newlyFound.push(entry);
				const parentId = (entry as { parentId?: unknown }).parentId;
				cur = typeof parentId === "string" && parentId.length > 0 ? parentId : null;
			}
			newlyFound.reverse();
		} else {
			const branch = sessionManager.getBranch();
			for (let i = branch.length - 1; i >= 0; i--) {
				const entry = branch[i]!;
				if (typeof entry.id !== "string" || entry.id.length === 0) continue;
				if (this.#emittedIds.has(entry.id)) break;
				newlyFound.push(entry);
			}
			newlyFound.reverse();
		}
		const out: AgentAttachEntry[] = [];
		for (const entry of newlyFound) {
			if (typeof entry.id !== "string" || entry.id.length === 0) continue;
			if (this.#emittedIds.has(entry.id)) continue;
			this.#emittedIds.add(entry.id);
			out.push(toWireSessionEntry(entry));
		}
		this.#lastLeafId = currentLeafId;
		return out;
	}
}

const MAX_EVENT_STRING_CHARS = 4096;

function clampEventString(value: unknown, maxChars = MAX_EVENT_STRING_CHARS): string | undefined {
	if (typeof value !== "string") return undefined;
	return value.length <= maxChars ? value : `${value.slice(0, maxChars)}…`;
}

// ---------------------------------------------------------------------------------------------------------------
// Live `processes_state` bridge (host EventBus `processes:changed` / `processes:request:list`)

const PROCESSES_CHANGED_CHANNEL = "processes:changed";
const PROCESSES_REQUEST_LIST_CHANNEL = "processes:request:list";
const PROCESSES_STATE_MAX_ROWS = 64;
const PROCESSES_STATE_MAX_BYTES = 512 * 1024;
const PROCESS_WIRE_STATUSES = new Set(["starting", "running", "ready", "stopping", "exited", "stopped"]);
const PROCESS_WIRE_LIVE_STATUSES = new Set(["starting", "running", "ready", "stopping"]);

export interface ProcessesEventBusLike {
	on(channel: string, handler: (data: unknown) => void): () => void;
	emit(channel: string, data: unknown): void;
}

export interface ProcessesBridgeSnapshot {
	processes: Array<Record<string, unknown>>;
	servicePids: Set<number>;
	activeOneShotProcesses: number;
	activeServiceProcesses: number;
	liveCount: number;
}

export interface ProcessesStateBridgeOptions {
	eventBus: ProcessesEventBusLike;
	/** Raw `ProcessInfo[]` source (e.g. the processes module's host-scoped manager), preserving raw statuses. */
	getRawProcesses?: () => unknown;
	/** Active session owners (root + child sessions) whose rows may be published. */
	getAllowedOwners?: () => ReadonlySet<string> | undefined;
	onSnapshot?: (snapshot: ProcessesBridgeSnapshot, changed: boolean) => void;
}

const PROCESS_SECRET_FLAG_EQ_RE =
	/(--(?:password|passwd|token|secret|api-key|apikey|auth-token)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const PROCESS_SECRET_FLAG_SPACE_RE =
	/(--(?:password|passwd|token|secret|api-key|apikey|auth-token)\s+)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;
const PROCESS_SECRET_ENV_RE =
	/\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY)\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"']+)/gi;

/** Redacts common CLI secret flags and secret env assignments before generic secret rules run. */
export function redactProcessCommandSecrets(command: string): string {
	return command
		.replace(PROCESS_SECRET_FLAG_EQ_RE, "$1[REDACTED]")
		.replace(PROCESS_SECRET_FLAG_SPACE_RE, "$1[REDACTED]")
		.replace(PROCESS_SECRET_ENV_RE, "$1[REDACTED]");
}

function cleanProcessWireString(value: unknown, maxChars: number, redactCommand = false): string | undefined {
	if (typeof value !== "string") return undefined;
	const prepared = redactCommand ? redactProcessCommandSecrets(value) : value;
	const cleaned = sanitize(redactSecrets(prepared)).trim();
	if (!cleaned) return undefined;
	return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function normalizeProcessWireStatus(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	if (PROCESS_WIRE_STATUSES.has(value)) return value;
	// Footer-protocol fallback vocabulary when only the mapped reply is available.
	if (value === "terminating") return "stopping";
	if (value === "killed") return "stopped";
	return undefined;
}

function normalizeProcessWireRow(
	raw: unknown,
	allowedOwners?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const row = raw as Record<string, unknown>;
	if (row.attached === true) return undefined;
	if (allowedOwners && !allowedOwners.has(String(row.owner ?? ""))) return undefined;
	const id = cleanProcessWireString(row.id, 128);
	const name = cleanProcessWireString(row.name, 128);
	const command = cleanProcessWireString(row.command, 2048, true);
	const cwd = cleanProcessWireString(row.cwd, 1024);
	const owner = cleanProcessWireString(row.owner, 128);
	const status = normalizeProcessWireStatus(row.status);
	if (!id || !name || !command || !cwd || !owner || !status) return undefined;
	const kind = row.kind === "task" ? "task" : "service";
	const urls: string[] = [];
	if (Array.isArray(row.urls)) {
		for (const rawUrl of row.urls) {
			if (urls.length >= 4) break;
			const url = cleanProcessWireString(rawUrl, 1024);
			if (url && /^https?:\/\//i.test(url)) urls.push(url);
		}
	}
	const startedAt =
		typeof row.startedAt === "number" && Number.isFinite(row.startedAt) && row.startedAt >= 0
			? Math.floor(row.startedAt)
			: Date.now();
	const entry: Record<string, unknown> = { id, name, command, cwd, owner, status, kind, urls, startedAt };
	if (typeof row.pid === "number" && Number.isFinite(row.pid) && row.pid > 0) entry.pid = Math.floor(row.pid);
	if (typeof row.readyAt === "number" && Number.isFinite(row.readyAt) && row.readyAt >= 0) entry.readyAt = Math.floor(row.readyAt);
	if (typeof row.endedAt === "number" && Number.isFinite(row.endedAt) && row.endedAt >= 0) entry.endedAt = Math.floor(row.endedAt);
	if (row.exitCode === null || (typeof row.exitCode === "number" && Number.isFinite(row.exitCode))) {
		entry.exitCode = row.exitCode === null ? null : Math.floor(row.exitCode as number);
	}
	if (row.signal === null) {
		entry.signal = null;
	} else if (typeof row.signal === "string") {
		const signal = cleanProcessWireString(row.signal, 32);
		if (signal) entry.signal = signal;
	}
	entry.restarts =
		typeof row.restarts === "number" && Number.isFinite(row.restarts) && row.restarts >= 0 ? Math.floor(row.restarts) : 0;
	if (typeof row.logBytes === "number" && Number.isFinite(row.logBytes) && row.logBytes >= 0) {
		entry.logBytes = Math.floor(row.logBytes);
	}
	return entry;
}

/** Projects raw process rows into the bounded, secret-redacted wire shape for `processes_state`. */
export function projectProcessesForWire(
	rawRows: unknown,
	allowedOwners?: ReadonlySet<string>,
): Array<Record<string, unknown>> {
	if (!Array.isArray(rawRows)) return [];
	const out: Array<Record<string, unknown>> = [];
	for (const raw of rawRows) {
		if (out.length >= PROCESSES_STATE_MAX_ROWS) break;
		const entry = normalizeProcessWireRow(raw, allowedOwners);
		if (entry) out.push(entry);
	}
	while (out.length > 1 && Buffer.byteLength(JSON.stringify(out), "utf8") > PROCESSES_STATE_MAX_BYTES) out.pop();
	return out;
}

/** Computes live process stats from ALL filtered rows (before the display row cap). */
export function summarizeProcessesForWire(
	rawRows: unknown,
	allowedOwners?: ReadonlySet<string>,
): { servicePids: Set<number>; activeOneShotProcesses: number; activeServiceProcesses: number; liveCount: number } {
	const servicePids = new Set<number>();
	let activeOneShotProcesses = 0;
	let activeServiceProcesses = 0;
	let liveCount = 0;
	if (!Array.isArray(rawRows)) {
		return { servicePids, activeOneShotProcesses, activeServiceProcesses, liveCount };
	}
	for (const raw of rawRows) {
		const entry = normalizeProcessWireRow(raw, allowedOwners);
		if (!entry) continue;
		if (!PROCESS_WIRE_LIVE_STATUSES.has(String(entry.status))) continue;
		liveCount++;
		if (typeof entry.pid === "number") servicePids.add(entry.pid);
		if (entry.kind === "service") activeServiceProcesses++;
		else activeOneShotProcesses++;
	}
	return { servicePids, activeOneShotProcesses, activeServiceProcesses, liveCount };
}

/**
 * Bridges the in-process processes module EventBus protocol to bounded wire snapshots and live PID/count stats.
 * Prefers raw `ProcessInfo[]` rows from the shared host manager (preserving raw statuses) and falls back to
 * `processes:request:list` replies when no manager is reachable.
 */
export class ProcessesStateBridge {
	#eventBus: ProcessesEventBusLike;
	#getRawProcesses?: () => unknown;
	#getAllowedOwners?: () => ReadonlySet<string> | undefined;
	#onSnapshot?: (snapshot: ProcessesBridgeSnapshot, changed: boolean) => void;
	#unsub: (() => void) | undefined;
	#servicePids = new Set<number>();
	#activeOneShotProcesses = 0;
	#activeServiceProcesses = 0;
	#lastKey: string | undefined;

	constructor(options: ProcessesStateBridgeOptions) {
		this.#eventBus = options.eventBus;
		this.#getRawProcesses = options.getRawProcesses;
		this.#getAllowedOwners = options.getAllowedOwners;
		this.#onSnapshot = options.onSnapshot;
	}

	get servicePids(): ReadonlySet<number> {
		return this.#servicePids;
	}

	get activeOneShotProcesses(): number {
		return this.#activeOneShotProcesses;
	}

	get activeServiceProcesses(): number {
		return this.#activeServiceProcesses;
	}

	start(): void {
		if (this.#unsub) return;
		this.#unsub = this.#eventBus.on(PROCESSES_CHANGED_CHANNEL, () => {
			try {
				this.refresh(true);
			} catch {
				// Extension event bus listeners must never throw into process changes.
			}
		});
	}

	dispose(): void {
		this.#unsub?.();
		this.#unsub = undefined;
	}

	#readRawProcesses(): unknown {
		let replied: unknown;
		try {
			this.#eventBus.emit(PROCESSES_REQUEST_LIST_CHANNEL, {
				reply: (rows: unknown) => {
					if (replied === undefined) replied = rows;
				},
			});
		} catch {
			// A listener may reject malformed requests; fall through to the raw manager or empty list.
		}
		if (this.#getRawProcesses) {
			try {
				const raw = this.#getRawProcesses();
				if (Array.isArray(raw)) return raw;
			} catch {
				// Manager unavailable (shutting down); use the reply fallback.
			}
		}
		return Array.isArray(replied) ? replied : [];
	}

	refresh(emit = true, force = false): ProcessesBridgeSnapshot {
		const allowedOwners = this.#getAllowedOwners?.();
		const rawRows = this.#readRawProcesses();
		const processes = projectProcessesForWire(rawRows, allowedOwners);
		const stats = summarizeProcessesForWire(rawRows, allowedOwners);
		this.#servicePids = new Set(stats.servicePids);
		this.#activeOneShotProcesses = stats.activeOneShotProcesses;
		this.#activeServiceProcesses = stats.activeServiceProcesses;
		const snapshot: ProcessesBridgeSnapshot = {
			processes,
			servicePids: new Set(stats.servicePids),
			activeOneShotProcesses: stats.activeOneShotProcesses,
			activeServiceProcesses: stats.activeServiceProcesses,
			liveCount: stats.liveCount,
		};
		const key = JSON.stringify(processes);
		const changed = this.#lastKey !== key;
		if (emit && (changed || force)) {
			this.#lastKey = key;
			this.#onSnapshot?.(snapshot, changed);
		}
		return snapshot;
	}

	clear(emit = true): ProcessesBridgeSnapshot {
		const snapshot: ProcessesBridgeSnapshot = {
			processes: [],
			servicePids: new Set<number>(),
			activeOneShotProcesses: 0,
			activeServiceProcesses: 0,
			liveCount: 0,
		};
		this.#servicePids = new Set<number>();
		this.#activeOneShotProcesses = 0;
		this.#activeServiceProcesses = 0;
		if (emit && this.#lastKey !== "[]") {
			this.#lastKey = "[]";
			this.#onSnapshot?.(snapshot, true);
		}
		return snapshot;
	}
}

/** Projects a raw pi-coding-agent `AgentSessionEvent` to an RFC-004 wire `AgentEventPayload` (allowlist-only, delta-only). */
export function projectSessionEvent(
	agentId: string,
	event: AgentSessionEvent,
	extra?: { durationMs?: number },
): AgentEventPayload | undefined {
	const raw = event as unknown as Record<string, unknown>;
	const eventType: string = event.type;
	switch (eventType) {
		case "message_update": {
			const rawMsg = raw.message as { id?: string; timestamp?: number } | undefined;
			const ame = raw.assistantMessageEvent as
				| {
						type?: string;
						contentIndex?: number;
						delta?: string;
						partial?: { content?: Array<{ type?: string; name?: string }> };
						toolCall?: { name?: string };
				  }
				| undefined;
			if (!ame || typeof ame.type !== "string") return undefined;
			const messageId =
				typeof rawMsg?.id === "string" && rawMsg.id.length > 0 ? rawMsg.id : `m${rawMsg?.timestamp ?? 0}`;
			const contentIndex = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;

			if (ame.type === "text_delta" || ame.type === "thinking_delta") {
				if (typeof ame.delta !== "string") return undefined;
				return {
					type: "message_update",
					agentId,
					messageId,
					contentIndex,
					kind: ame.type,
					delta: ame.delta,
				};
			}
			if (ame.type === "toolcall_start") {
				const block = Array.isArray(ame.partial?.content) ? ame.partial.content[contentIndex] : undefined;
				const rawToolName =
					(block?.type === "toolCall" && typeof block.name === "string" && block.name.trim()) ||
					(typeof ame.toolCall?.name === "string" && ame.toolCall.name.trim()) ||
					"";
				const toolName = rawToolName ? rawToolName.slice(0, 128) : undefined;
				// Keep `delta: ""` so older clients that only check `isThinking` never append tool names into prose text.
				return {
					type: "message_update",
					agentId,
					messageId,
					contentIndex,
					kind: "toolcall_start",
					delta: "",
					...(toolName ? { toolName } : {}),
				};
			}
			// Never stream raw `toolcall_delta` JSON argument chunks as chat text; telemetry already ran on the raw event.
			return undefined;
		}
		case "bash_execution_update": {
			const toolCallId =
				typeof raw.toolCallId === "string" ? raw.toolCallId : typeof raw.id === "string" ? raw.id : undefined;
			const command = clampEventString(raw.command, 512);
			const stream = raw.stream === "stdout" || raw.stream === "stderr" ? raw.stream : undefined;
			return {
				type: "bash_execution_update",
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(command ? { command } : {}),
				...(stream ? { stream } : {}),
				delta: typeof raw.delta === "string" ? raw.delta : "",
			};
		}
		case "tool_execution_start":
		case "tool_execution_update": {
			const toolCallId = typeof raw.toolCallId === "string" ? raw.toolCallId : undefined;
			const toolName = typeof raw.toolName === "string" ? raw.toolName.slice(0, 256) : undefined;
			return {
				type: event.type,
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(toolName ? { toolName } : {}),
			};
		}
		case "tool_execution_end": {
			const toolCallId = typeof raw.toolCallId === "string" ? raw.toolCallId : undefined;
			const toolName = typeof raw.toolName === "string" ? raw.toolName.slice(0, 256) : undefined;
			const isError = typeof raw.isError === "boolean" ? raw.isError : undefined;
			const durationMs =
				typeof extra?.durationMs === "number" && Number.isFinite(extra.durationMs) && extra.durationMs >= 0
					? Math.round(extra.durationMs)
					: typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
						? Math.round(raw.durationMs)
						: undefined;
			return {
				type: "tool_execution_end",
				agentId,
				...(toolCallId ? { toolCallId } : {}),
				...(toolName ? { toolName } : {}),
				...(isError !== undefined ? { isError } : {}),
				...(durationMs !== undefined ? { durationMs } : {}),
			};
		}
		case "message_start":
		case "message_end": {
			const rawMessage = raw.message as { role?: unknown } | undefined;
			const role = typeof rawMessage?.role === "string" ? rawMessage.role : undefined;
			return {
				type: event.type,
				agentId,
				...(role ? { message: { role } } : {}),
			};
		}
		case "turn_start":
			return {
				type: "turn_start",
				agentId,
				...(typeof raw.turnIndex === "number" && Number.isFinite(raw.turnIndex) ? { turnIndex: raw.turnIndex } : {}),
			};
		case "turn_end":
			return {
				type: "turn_end",
				agentId,
				...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
				...(typeof raw.turnIndex === "number" && Number.isFinite(raw.turnIndex) ? { turnIndex: raw.turnIndex } : {}),
			};
		case "agent_start":
			return { type: "agent_start", agentId };
		case "agent_end":
		case "agent_settled":
			return {
				type: event.type,
				agentId,
				...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
			};
		case "entry_appended":
			return {
				type: "entry_appended",
				agentId,
				...(raw.entry !== undefined ? { entry: raw.entry } : {}),
			};
		case "session_info_changed":
			return {
				type: "session_info_changed",
				agentId,
				...(typeof raw.name === "string" || raw.name === null ? { name: raw.name } : {}),
			};
		case "thinking_level_changed":
			return {
				type: "thinking_level_changed",
				agentId,
				...(typeof raw.thinkingLevel === "string" ? { thinkingLevel: raw.thinkingLevel } : {}),
			};
		case "compaction_start":
			return {
				type: "compaction_start",
				agentId,
				...(typeof raw.reason === "string" ? { reason: clampEventString(raw.reason, 512) } : {}),
			};
		case "compaction_end":
			return {
				type: "compaction_end",
				agentId,
				...(typeof raw.aborted === "boolean" ? { aborted: raw.aborted } : {}),
				...(typeof raw.willRetry === "boolean" ? { willRetry: raw.willRetry } : {}),
				...(typeof raw.errorMessage === "string" ? { errorMessage: clampEventString(raw.errorMessage, 2048) } : {}),
			};
		case "auto_retry_start":
		case "auto_retry_end":
			return {
				type: event.type,
				agentId,
				...(typeof raw.attempt === "number" ? { attempt: raw.attempt } : {}),
				...(typeof raw.maxAttempts === "number" ? { maxAttempts: raw.maxAttempts } : {}),
				...(typeof raw.delayMs === "number" ? { delayMs: raw.delayMs } : {}),
				...(typeof raw.success === "boolean" ? { success: raw.success } : {}),
				...(typeof raw.errorMessage === "string" ? { errorMessage: clampEventString(raw.errorMessage, 2048) } : {}),
				...(typeof raw.finalError === "string" ? { finalError: clampEventString(raw.finalError, 2048) } : {}),
			};
		case "orchestration_state":
			return {
				type: "orchestration_state",
				agentId,
				...(raw.snapshot !== undefined ? { snapshot: raw.snapshot } : {}),
			};
		case "processes_state":
			return {
				type: "processes_state",
				agentId,
				...(Array.isArray(raw.processes) ? { processes: raw.processes } : {}),
			};
		case "extension_ui_request":
			return {
				type: "extension_ui_request",
				agentId,
				...(raw.request !== undefined ? { request: raw.request } : {}),
			};
		case "extension_ui_resolved":
			return {
				type: "extension_ui_resolved",
				agentId,
				...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
				...(typeof raw.id === "string" ? { id: raw.id } : {}),
			};
		case "extension_error":
		case "error":
			return {
				type: eventType,
				agentId,
				...(typeof raw.error === "string" ? { error: clampEventString(raw.error) } : {}),
				...(typeof raw.message === "string" ? { message: clampEventString(raw.message) } : {}),
				...(typeof raw.extensionPath === "string" ? { extensionPath: clampEventString(raw.extensionPath, 512) } : {}),
				...(typeof raw.event === "string" ? { event: clampEventString(raw.event, 128) } : {}),
			};
		case "notify":
			return {
				type: "notify",
				agentId,
				...(typeof raw.message === "string" ? { message: clampEventString(raw.message) } : {}),
				...(typeof raw.level === "string" ? { level: raw.level } : {}),
			};
		case "host_exit":
			return {
				type: "host_exit",
				agentId,
				...(typeof raw.code === "number" || raw.code === null ? { code: raw.code } : {}),
				...(typeof raw.signal === "string" || raw.signal === null ? { signal: raw.signal } : {}),
				...(typeof raw.lostRun === "boolean" ? { lostRun: raw.lostRun } : {}),
			};
		default: {
			const projected: AgentEventPayload = { type: eventType, agentId };
			for (const [k, v] of Object.entries(raw)) {
				if (k === "type" || k === "agentId") continue;
				if (typeof v === "boolean" || typeof v === "number" || v === null) {
					projected[k] = v;
				} else if (typeof v === "string") {
					projected[k] = clampEventString(v);
				}
			}
			return projected;
		}
	}
}

const SLASH_COMMAND_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:/-]{0,127}$/;
const MAX_COMMAND_DESCRIPTION_CHARS = 256;

function extractSessionName(session?: AgentSession): string | null {
	return normalizeAgentSessionName(session?.sessionManager.getSessionName()) ?? null;
}

const CORE_BUILTIN_SLASH_COMMANDS: readonly AgentSlashCommand[] = [
	{ name: "compact", description: "Manually compact the session context", source: "builtin" },
	{ name: "new", description: "Start a new session", source: "builtin" },
];

export type SessionModesRegistryLike = SessionModesStore;
export { createAgentHostContext };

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
		[tone, decisionLabel] = ["neutral", "Cancelled"];
	} else if ("choice" in response) {
		[tone, decisionLabel] =
			response.choice === "apply" ? ["positive", "Applied"] : response.choice === "approve" ? ["positive", "Approved"] : ["negative", "Denied"];
	} else if ("confirmed" in response) {
		[tone, decisionLabel] = response.confirmed ? ["positive", "Approved"] : ["negative", "Denied"];
	} else if ("selected" in response) {
		[tone, decisionLabel] = ["positive", "Submitted"];
		const total = request.method === "findings_picker" ? request.payload.findings.length : undefined;
		summary = total !== undefined ? `${response.selected.length} of ${total} selected` : `${response.selected.length} selected`;
	} else if ("answers" in response) {
		[tone, decisionLabel] = ["positive", "Answered"];
		if (request.method === "ask_user") {
			summary = summarizeAskUserAnswers(request.payload, response.answers);
		} else {
			summary = `${response.answers.length} answered`;
		}
	} else if ("value" in response) {
		[tone, decisionLabel] = ["positive", request.method === "select" ? "Selected" : "Submitted"];
		summary = truncateApprovalText(response.value, MAX_APPROVAL_SUMMARY_CHARS) || undefined;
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
			case "ask_user":
				if (request.payload.questions.length > 0) {
					summary = `${request.payload.questions.length} ${request.payload.questions.length === 1 ? "question" : "questions"}`;
				}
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

	const pendingReview = new Map<string, (reason?: string) => void>();
	const pendingFff = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	const pendingAgentHttp = new Map<string, { resolve: (v: DaemonAgentHttpResponse) => void; timer?: NodeJS.Timeout }>();
	const pendingIngestStatus = new Map<string, { resolve: (v: DaemonIngestStatus) => void; timer?: NodeJS.Timeout }>();
	const pendingRelayHttp = new Map<string, { path?: string; resolve: (v: DaemonAgentHttpResponse) => void; timer?: NodeJS.Timeout }>();
	const dreamPreemptListeners = new Set<(cwd: string) => void>();
	const relayHandles = new Map<
		string,
		{
			onFrame: (frame: Record<string, unknown>) => void;
			onState?: (online: boolean) => void;
			onUnsupported?: (reason: string) => void;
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
	let host: AgentHostContext = createAgentHostContext();
	let coalescer: DeltaCoalescer | undefined;
	let processesBridge: ProcessesStateBridge | undefined;
	let lastReportedLiveProcesses = 0;
	let telemetryTracker: AgentTelemetryTracker | undefined;
	let telemetryBroadcaster: TelemetryBroadcaster | undefined;
	let pendingInitialTelemetry: AgentTelemetrySnapshot | undefined;
	let agentId = "";
	let currentServiceTier: ServiceTier | undefined;
	let sessionKind: AgentKind = "agent";
	let cloudControl: CloudAgentSessionBinding | undefined;
	let maxTurnsState: MaxTurnsGuardState | undefined;
	let steadyIdleHibernateMs = IDLE_HIBERNATE_MS;
	let idleHibernateMs = IDLE_HIBERNATE_MS;
	let promotedFromPrewarm = true;
	let idleTimer: NodeJS.Timeout | undefined;
	let isBusy = false;
	let isReady = false;
	let hibernating = false;
	let lastRunState = "idle";
	let pendingModelsRefresh = false;
	let modelsRefreshInFlight: Promise<void> | undefined;

	const runModelsRefresh = async (): Promise<void> => {
		if (!runtime) {
			pendingModelsRefresh = true;
			return;
		}
		pendingModelsRefresh = false;
		const activeRuntime = runtime;
		const modelRuntime = activeRuntime.services.modelRuntime;
		try {
			await modelRuntime.refresh({ allowNetwork: false });
			(activeRuntime.session as unknown as { _refreshCurrentModelFromRegistry?: () => void })
				._refreshCurrentModelFromRegistry?.();
			const offline = ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.toLowerCase() ?? "");
			if (!offline && modelRuntime.getProvider("magpie") && modelRuntime.hasConfiguredAuth("magpie")) {
				void modelRuntime
					.refresh({ providers: ["magpie"], allowNetwork: true, force: true })
					.then(() => {
						if (!isBusy && runtime && !runtime.session.isStreaming) {
							(runtime.session as unknown as { _refreshCurrentModelFromRegistry?: () => void })
								._refreshCurrentModelFromRegistry?.();
						}
					})
					.catch(() => {});
			}
		} catch (error) {
			process.stderr.write(
				`agent-host models.refresh error: ${error instanceof Error ? error.message : String(error)}\n`,
			);
		}
	};

	const flushPendingModelsRefresh = async (): Promise<void> => {
		if (modelsRefreshInFlight) {
			await modelsRefreshInFlight.catch(() => {});
		}
		if (!pendingModelsRefresh || !runtime) return;
		const run = runModelsRefresh().finally(() => {
			if (modelsRefreshInFlight === run) modelsRefreshInFlight = undefined;
		});
		modelsRefreshInFlight = run;
		await run;
		if (pendingModelsRefresh && !isBusy && runtime && !runtime.session.isStreaming) {
			await flushPendingModelsRefresh();
		}
	};

	const scheduleModelsRefresh = (): void => {
		pendingModelsRefresh = true;
		if (!runtime || !isReady || isBusy || runtime.session.isStreaming) return;
		void flushPendingModelsRefresh();
	};
	let unsubSessionModes: (() => void) | undefined;
	let unsubActiveDescendants: (() => void) | undefined;
	let subscribedOrchestrationBridge: OrchestrationHostBridge | undefined;
	let unsubOrchestration: (() => void) | undefined;
	let unsubLiveChildSessions: (() => void) | undefined;
	let subscribedSandboxBridge: SandboxHostBridge | undefined;
	let unsubSandbox: (() => void) | undefined;
	let emittedOrchestrationSeq = 0;
	let lastReportedActiveDescendants = 0;
	let lastReportedSubagents = 0;
	let flushSessionEntries: () => void = () => {};
	let seedSessionEntries: () => void = () => {};
	let ensureProjectTrust: (session: AgentSession) => Promise<void> = async () => {};
	let initialBootstrapPromise: Promise<void> | undefined;

	const browserLeases = new Map<string, unknown>();
	const promptUiListeners = new Set<() => void>();

	const computeActiveDescendants = (): number =>
		computeTotalActiveDescendants(host, runtime?.session.sessionId);

	/** Live-only process owners: current root session plus currently live child sessions. */
	const currentProcessOwners = (): Set<string> | undefined =>
		computeProcessOwners(host, runtime?.session.sessionId);

	const emitEvent = (event: AgentEventPayload, leafId?: string | null) => {
		sendToParent({
			type: "event",
			event,
			...(leafId !== undefined ? { leafId } : {}),
			...(coalescer ? { rawSdkDeltas: coalescer.rawSdkDeltas, coalescedWsFrames: coalescer.coalescedWsFrames } : {}),
		});
	};

	const effectiveRunState = (session: AgentSession): string =>
		pendingUi.size > 0 ? lastRunState : isBusy || session.isStreaming ? "running" : "idle";

	const sandboxSnapshotFor = (session?: AgentSession): WorkerSandboxSnapshot | undefined => {
		const sid = session?.sessionId;
		if (!sid) return undefined;
		const status = host.sandboxBridge?.getStatus(sid);
		if (!status) return undefined;
		const persistedOnDisk = Boolean(session.sessionFile && existsSync(session.sessionFile));
		return {
			enabled: status.enabled,
			source: status.source,
			backend: status.backend,
			...(status.lockedByExecFloor ? { locked: true } : {}),
			...(status.blocked ? { blocked: true } : {}),
			...(status.reason ? { reason: status.reason } : {}),
			...(status.committedPendingOverride && persistedOnDisk ? { committedPendingOverride: true } : {}),
			persistedOnDisk,
		};
	};

	const sessionSnapshotFields = (session?: AgentSession) => {
		const contextUsage = extractContextUsage(session);
		const telemetry = telemetryTracker?.snapshot();
		const sessionId = session?.sessionId ?? runtime?.session.sessionId;
		const activeDescendants = computeTotalActiveDescendants(host, sessionId);
		lastReportedActiveDescendants = activeDescendants;
		const subagents = computeSubagents(host, sessionId);
		lastReportedSubagents = subagents;
		const liveChildSessionIds = liveChildSessionIdsFor(host, sessionId);
		const sandbox = sandboxSnapshotFor(session);
		const mem = process.memoryUsage();
		return {
			leafId: session?.sessionManager.getLeafId() ?? null,
			...(session?.sessionFile ? { sessionFile: session.sessionFile } : {}),
			...(session?.model?.provider ? { provider: session.model.provider } : {}),
			...(session?.model?.id ? { model: session.model.id } : {}),
			...(session?.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
			...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
			contextUsage: contextUsage ?? null,
			...(telemetry ? { telemetry } : {}),
			sessionModes: host.sessionModes.read(session?.sessionId),
			activeDescendants,
			subagents,
			liveChildSessionIds,
			...(sandbox ? { sandbox } : {}),
			rssBytes: mem.rss,
			heapUsedBytes: mem.heapUsed,
		};
	};

	let turnEnd: TurnEnd | undefined;

	const emitStatus = (runState: string, session?: AgentSession, extra?: { availableCommands?: AgentSlashCommand[] }) => {
		lastRunState = runState;
		telemetryBroadcaster?.cancel();
		sendToParent({
			type: "status",
			runState,
			...sessionSnapshotFields(session),
			...(session?.sessionId ? { sessionId: session.sessionId } : {}),
			...(session ? { name: extractSessionName(session) } : {}),
			...(runState === "idle" && turnEnd ? { turnEnd } : {}),
			...(extra?.availableCommands ? { availableCommands: extra.availableCommands } : {}),
		});
	};

	const onSessionModesChanged = (changedSessionId: string) => {
		if (!isReady || !runtime || changedSessionId !== runtime.session.sessionId) return;
		emitStatus(effectiveRunState(runtime.session), runtime.session);
		resetIdleTimer();
	};

	const emitOrchestrationSnapshot = (snapshot: OrchestrationStateSnapshot) => {
		emittedOrchestrationSeq++;
		coalescer?.push({
			type: "orchestration_state",
			agentId,
			snapshot,
		});
	};

	const pushCurrentOrchestrationSnapshot = (sessionId: string | undefined) => {
		if (!sessionId) return;
		const snapshot = host.orchestrationBridge?.getSnapshot(sessionId);
		if (snapshot) emitOrchestrationSnapshot(snapshot);
	};

	const onOrchestrationChanged = (snapshot: OrchestrationStateSnapshot) => {
		if (!isReady || !runtime || snapshot.sessionId !== runtime.session.sessionId) return;
		emitOrchestrationSnapshot(snapshot);
		const sessionId = runtime.session.sessionId;
		const nextActiveDescendants = computeTotalActiveDescendants(host, sessionId);
		const nextSubagents = computeSubagents(host, sessionId);
		if (nextActiveDescendants !== lastReportedActiveDescendants || nextSubagents !== lastReportedSubagents) {
			emitStatus(effectiveRunState(runtime.session), runtime.session);
		}
		resetIdleTimer();
	};

	const onLiveChildSessionsChanged = (ownerSessionId: string) => {
		if (!isReady || !runtime || ownerSessionId !== runtime.session.sessionId) return;
		processesBridge?.refresh(true);
		emitStatus(effectiveRunState(runtime.session), runtime.session);
		resetIdleTimer();
	};

	const ensureOrchestrationSubscription = () => {
		const bridge = host.orchestrationBridge;
		if (bridge === subscribedOrchestrationBridge) return;
		unsubOrchestration?.();
		unsubOrchestration = undefined;
		unsubLiveChildSessions?.();
		unsubLiveChildSessions = undefined;
		subscribedOrchestrationBridge = bridge;
		if (bridge) {
			unsubOrchestration = bridge.subscribe(onOrchestrationChanged);
			unsubLiveChildSessions = bridge.subscribeLiveChildSessionIds?.(onLiveChildSessionsChanged);
		}
	};

	const onSandboxChanged = (changedSessionId: string) => {
		if (!isReady || !runtime || changedSessionId !== runtime.session.sessionId) return;
		emitStatus(effectiveRunState(runtime.session), runtime.session);
		resetIdleTimer();
	};

	const ensureSandboxSubscription = () => {
		const bridge = host.sandboxBridge;
		if (bridge === subscribedSandboxBridge) return;
		unsubSandbox?.();
		unsubSandbox = undefined;
		subscribedSandboxBridge = bridge;
		if (bridge) {
			unsubSandbox = bridge.subscribe(onSandboxChanged);
		}
	};

	const onActiveDescendantsChanged = () => {
		if (!isReady || !runtime) return;
		emitStatus(effectiveRunState(runtime.session), runtime.session);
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
		unsubSessionModes?.();
		unsubSessionModes = undefined;
		unsubOrchestration?.();
		unsubOrchestration = undefined;
		unsubLiveChildSessions?.();
		unsubLiveChildSessions = undefined;
		subscribedOrchestrationBridge = undefined;
		unsubSandbox?.();
		unsubSandbox = undefined;
		subscribedSandboxBridge = undefined;
		unsubActiveDescendants?.();
		unsubActiveDescendants = undefined;
		if (idleTimer) clearTimeout(idleTimer);
		for (const [callId, entry] of pendingAgentHttp.entries()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.resolve({ ok: false, status: 0, error: "worker hibernating", errorKind: "aborted" });
			pendingAgentHttp.delete(callId);
		}
		for (const [callId, entry] of pendingRelayHttp.entries()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.resolve({ ok: false, status: 0, error: "worker hibernating", errorKind: "aborted" });
			pendingRelayHttp.delete(callId);
		}
		for (const [callId, entry] of pendingIngestStatus.entries()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.resolve({ enabled: false, state: "disabled", pendingBytes: 0, trackedStreams: 0 });
			pendingIngestStatus.delete(callId);
		}
		telemetryBroadcaster?.cancel();
		processesBridge?.clear(true);
		processesBridge?.dispose();
		processesBridge = undefined;
		lastReportedLiveProcesses = 0;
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

	const clearIdleTimer = (): void => {
		if (!idleTimer) return;
		clearTimeout(idleTimer);
		idleTimer = undefined;
	};

	const applyTierToSession = (session: AgentSession, installWrapper = false): void => {
		const target = session as unknown as ServiceTierSessionLike;
		if (installWrapper) installServiceTierWrapper(target, () => currentServiceTier);
		if (currentServiceTier) forwardServiceTierToSession(target, currentServiceTier, () => currentServiceTier);
	};

	const scheduleTelemetry = (outcome: { changed: boolean; isBarrier: boolean } | undefined): void => {
		if (outcome?.changed && isReady) {
			telemetryBroadcaster?.schedule(() => telemetryTracker?.snapshot(), outcome.isBarrier);
		}
	};

	const resetIdleTimer = (): void => {
		clearIdleTimer();
		if (hibernating || !Number.isFinite(idleHibernateMs) || idleHibernateMs <= 0 || !canHibernateNow()) return;
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			if (canHibernateNow()) void performHibernate();
			else resetIdleTimer();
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
				sendToParent({ type: "ui_request_closed", requestId: req.id });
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
		const noop = () => {};
		const ask = (body: Record<string, unknown>, opts?: { timeout?: number; signal?: AbortSignal }) =>
			requestUi(
				{ id: newReqId(), ...body, ...(opts?.timeout ? { timeout: opts.timeout } : {}), createdAt: Date.now() } as PendingAgentUIRequest,
				opts?.signal,
			);
		return {
			async select(title: string, options: string[], opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await ask({ method: "select", title, options }, opts);
				return "value" in ans ? ans.value : undefined;
			},
			async confirm(title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await ask({ method: "confirm", title, message }, opts);
				return "confirmed" in ans ? ans.confirmed : false;
			},
			async input(title: string, placeholder?: string, opts?: { timeout?: number; signal?: AbortSignal }) {
				const ans = await ask({ method: "input", title, ...(placeholder !== undefined ? { placeholder } : {}) }, opts);
				return "value" in ans ? ans.value : undefined;
			},
			async editor(title: string, prefill?: string) {
				const ans = await ask({ method: "editor", title, ...(prefill !== undefined ? { prefill } : {}) });
				return "value" in ans ? ans.value : undefined;
			},
			notify(message: string, type?: "info" | "warning" | "error") {
				emitEvent({ type: "notify", agentId, message, level: type ?? "info" });
				try {
					// `/ps` clear/stop/restart notifies without a manager `changed` event; resync on every notification.
					processesBridge?.refresh(true);
				} catch {
					// Process state refresh must never break notifications.
				}
			},
			setStatus: noop,
			setWorkingMessage: noop,
			setWidget: noop,
			setFooter: noop,
			setHeader: noop,
			setTitle: noop,
			onTerminalInput: () => noop,
			setEditorText: noop,
			getEditorText: () => "",
			pasteToEditor: noop,
			setEditorComponent: noop,
			addAutocompleteProvider: noop,
			getToolsExpanded: () => false,
			setToolsExpanded: noop,
		} as unknown as ExtensionUIContext;
	};

	const initWorker = async (init: WorkerInitMessage): Promise<void> => {
		agentId = init.agentId;
		cloudControl = init.cloudControl;
		currentServiceTier = isServiceTier(init.serviceTier) ? init.serviceTier : undefined;
		sessionKind = init.sessionKind ?? init.hostConfig.sessionKind ?? "agent";
		if (sessionKind === "conversation") {
			throw new Error("Local node conversations have been removed; use Cloud Conversations");
		}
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
		pendingInitialTelemetry = init.initialTelemetry;
		telemetryTracker = new AgentTelemetryTracker({
			modelCostProvider: () => runtime?.session.model?.cost as ModelCostLike | undefined,
			modelProvider: () => runtime?.session.model?.id,
			contextProvider: () => {
				const session = runtime?.session;
				const composition = estimateSessionContextComposition(session);
				return {
					contextUsage: extractContextUsage(session),
					contextWindow: session?.model?.contextWindow,
					composition,
				};
			},
		});
		telemetryBroadcaster = new TelemetryBroadcaster(
			(telemetry) => sendToParent({ type: "telemetry", telemetry }),
			init.telemetryThrottleMs ?? DEFAULT_TELEMETRY_THROTTLE_MS,
		);

		// 1. Direct typed AgentHostContext (zero `Symbol.for` process globals, zero `pkn_` credentials)
		const isBotControlled = Boolean(cloudControl?.botId || cloudControl?.controllerActor?.startsWith("actor:bot:"));
		const nextHostConfig: HostConfigPayload = {
			...init.hostConfig,
			agentDir: init.hostConfig.agentDir ?? init.agentDir,
			sessionKind,
			...(isBotControlled ? { optionalModules: undefined } : {}),
		};
		host = createAgentHostContext({ config: nextHostConfig });

		// 2. Live human leases
		if (init.browserLeases && typeof init.browserLeases === "object") {
			for (const [k, v] of Object.entries(init.browserLeases)) {
				browserLeases.set(k, v);
			}
		}
		host.browserHumanLease = browserLeases;
		if (init.desktopLease !== undefined) {
			host.desktopHumanLease = init.desktopLease;
		}

		// 3. Shared daemon-owned `fff` IPC transport
		host.fffBackend = {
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
		};

		// 4. Typed Daemon IPC bridge (`/api/node/agent/*` HTTP, Relay RPCs, Ingest, Dream preemption)
		host.daemon = {
			agentHttp: <T = unknown>(request: DaemonAgentHttpRequest): Promise<DaemonAgentHttpResponse<T>> => {
				if (request.signal?.aborted) {
					return Promise.resolve({ ok: false, status: 0, error: "aborted", errorKind: "aborted" });
				}
				const callId = `ahttp-${randomBytes(6).toString("hex")}`;
				const { signal, ...wireReq } = request;
				const timeoutMs = request.timeoutMs ?? 20_000;
				return new Promise<DaemonAgentHttpResponse<T>>((resolvePromise) => {
					const finish = (response: DaemonAgentHttpResponse) => {
						const entry = pendingAgentHttp.get(callId);
						if (!entry) return;
						pendingAgentHttp.delete(callId);
						if (entry.timer) clearTimeout(entry.timer);
						signal?.removeEventListener("abort", onAbort);
						resolvePromise(response as DaemonAgentHttpResponse<T>);
					};
					const onAbort = () => finish({ ok: false, status: 0, error: "aborted", errorKind: "aborted" });
					const timer = setTimeout(
						() => finish({ ok: false, status: 0, error: `daemon agentHttp timed out after ${timeoutMs}ms`, errorKind: "timeout" }),
						timeoutMs + 2_000,
					);
					timer.unref();
					pendingAgentHttp.set(callId, { resolve: finish, timer });
					signal?.addEventListener("abort", onAbort, { once: true });
					sendToParent({ type: "agent.http", callId, request: wireReq });
				});
			},
			relay: {
				connect(options) {
					const handleId = `rel-${randomBytes(6).toString("hex")}`;
					relayHandles.set(handleId, {
						onFrame: options.onFrame,
						...(options.onState ? { onState: options.onState } : {}),
						...(options.onUnsupported ? { onUnsupported: options.onUnsupported } : {}),
						...(options.onClose ? { onClose: options.onClose } : {}),
					});
					sendToParent({ type: "relay.connect", handleId, hello: options.hello });
					return {
						send(frame: Record<string, unknown>) {
							sendToParent({ type: "relay.send", handleId, frame });
							return true;
						},
						close() {
							relayHandles.delete(handleId);
							sendToParent({ type: "relay.disconnect", handleId });
						},
					};
				},
				http<T = unknown>(options: {
					path: string;
					method?: "GET" | "POST" | "PUT" | "DELETE";
					body?: unknown;
					timeoutMs?: number;
					signal?: AbortSignal;
				}): Promise<DaemonAgentHttpResponse<T>> {
					if (options.signal?.aborted) {
						return Promise.resolve({ ok: false, status: 0, error: "aborted", errorKind: "aborted" });
					}
					const callId = `rhttp-${randomBytes(6).toString("hex")}`;
					const { signal, ...wireOpts } = options;
					const timeoutMs = options.timeoutMs ?? 15_000;
					return new Promise<DaemonAgentHttpResponse<T>>((resolvePromise) => {
						const finish = (response: DaemonAgentHttpResponse) => {
							const entry = pendingRelayHttp.get(callId);
							if (!entry) return;
							pendingRelayHttp.delete(callId);
							if (entry.timer) clearTimeout(entry.timer);
							signal?.removeEventListener("abort", onAbort);
							resolvePromise(response as DaemonAgentHttpResponse<T>);
						};
						const onAbort = () => finish({ ok: false, status: 0, error: "aborted", errorKind: "aborted" });
						const timer = setTimeout(
							() => finish({ ok: false, status: 0, error: `relay http timed out after ${timeoutMs}ms`, errorKind: "timeout" }),
							timeoutMs + 2_000,
						);
						timer.unref();
						pendingRelayHttp.set(callId, { path: options.path, resolve: finish, timer });
						signal?.addEventListener("abort", onAbort, { once: true });
						sendToParent({ type: "relay.http", callId, options: wireOpts });
					});
				},
			},
			ingest: {
				openStream: (params) => {
					sendToParent({
						type: "ingest.open_stream",
						sessionId: params.sessionId,
						sessionFile: params.sessionFile,
						cwd: params.cwd,
						...(params.meta ? { meta: params.meta } : {}),
					});
				},
				setMeta: (params) => {
					sendToParent({ type: "ingest.set_meta", sessionId: params.sessionId, meta: params.meta });
				},
				poke: (sessionId) => {
					sendToParent({ type: "ingest.poke", sessionId });
				},
				closeStream: (sessionId) => {
					sendToParent({ type: "ingest.close_stream", sessionId });
				},
				herderRun: (params) => {
					sendToParent({
						type: "ingest.herder_run",
						runId: params.runId,
						journalPath: params.journalPath,
						...(params.goalPath ? { goalPath: params.goalPath } : {}),
						...(params.planPath ? { planPath: params.planPath } : {}),
						...(params.meta ? { meta: params.meta } : {}),
					});
				},
				status: (): Promise<DaemonIngestStatus> => {
					const callId = `ing-${randomBytes(6).toString("hex")}`;
					return new Promise<DaemonIngestStatus>((resolvePromise) => {
						const timer = setTimeout(() => {
							pendingIngestStatus.delete(callId);
							resolvePromise({ enabled: false, state: "offline", pendingBytes: 0, trackedStreams: 0, lastError: "ingest status timed out" });
						}, 5_000);
						timer.unref();
						pendingIngestStatus.set(callId, { resolve: resolvePromise, timer });
						sendToParent({ type: "ingest.status", callId });
					});
				},
			},
			dream: {
				notifyActivity: (cwd: string) => {
					sendToParent({ type: "dream.activity", cwd });
				},
				onPreempt: (listener: (cwd: string) => void) => {
					dreamPreemptListeners.add(listener);
					return () => {
						dreamPreemptListeners.delete(listener);
					};
				},
			},
		};

		// 5. Structured UI bridge (`diff_review`, `findings_picker`, `herder_review`, `ask_user`)
		host.structuredUi = {
			async request(kind: string, payload: unknown, options?: { signal?: AbortSignal }) {
				if (kind !== "diff_review" && kind !== "findings_picker" && kind !== "herder_review" && kind !== "ask_user") {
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
				} else if (kind === "ask_user") {
					const au = normalizeAskUserPayload(payload);
					if (!au) return undefined;
					req = {
						id: reqId,
						method: "ask_user",
						title: au.title ?? (au.questions.length === 1 ? au.questions[0]!.prompt : `${au.questions.length} questions`),
						payload: au,
						createdAt: Date.now(),
					};
				} else {
					const hr = (payload && typeof payload === "object" ? payload : {}) as HerderReviewPayload;
					req = { id: reqId, method: "herder_review", title: hr.summary ?? "Herder review", payload: hr, createdAt: Date.now() };
				}
				return await requestUi(req, options?.signal);
			},
		};

		// 6. Per-session EventBus (`pika` uploader listens on `herder:run` directly)
		const eventBus = createEventBus();
		processesBridge?.dispose();
		processesBridge = new ProcessesStateBridge({
			eventBus,
			getRawProcesses: () => {
				const state = host.getState<{ manager?: { list?: () => unknown } }>("processes.state");
				const manager = state?.manager;
				if (!manager || typeof manager.list !== "function") return undefined;
				return manager.list();
			},
			getAllowedOwners: currentProcessOwners,
			onSnapshot: (snapshot) => {
				coalescer?.push({ type: "processes_state", agentId, processes: snapshot.processes });
				const liveChanged = snapshot.liveCount !== lastReportedLiveProcesses;
				lastReportedLiveProcesses = snapshot.liveCount;
				if (!hibernating && isReady && runtime && liveChanged) {
					emitStatus(effectiveRunState(runtime.session), runtime.session);
				}
				resetIdleTimer();
			},
		});
		processesBridge.start();

		// 7. SDK ModelRuntime, ProjectTrustStore, DefaultResourceLoader (explicit built-ins + manifest modules)
		const authPath = join(init.agentDir, "auth.json");
		const modelRuntime = await ModelRuntime.create({
			authPath,
			modelsPath: join(init.agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const trustStore = new ProjectTrustStore(init.agentDir);
		const initialProjectTrusted = trustStore.get(init.cwd) === true || !hasTrustRequiringProjectResources(init.cwd);
		const settingsManager = SettingsManager.create(init.cwd, init.agentDir, {
			projectTrusted: initialProjectTrusted,
		});
		let projectTrustPromise: Promise<void> | undefined;
		ensureProjectTrust = async (session: AgentSession): Promise<void> => {
			if (cloudControl) return;
			const targetCwd = init.cwd;
			if (!hasTrustRequiringProjectResources(targetCwd)) return;
			const existingTrust = trustStore.get(targetCwd);
			const applyTrustedReload = async () => {
				if (settingsManager.isProjectTrusted()) return;
				settingsManager.setProjectTrusted(true);
				try {
					await session.reload();
					ensureOrchestrationSubscription();
					applyTierToSession(session, true);
					emitStatus(lastRunState, session, {
						availableCommands: collectAvailableCommands(session),
					});
					pushCurrentOrchestrationSnapshot(session.sessionId);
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
		const enabledOptional = isBotControlled ? [] : resolveEnabledOptionalModules(init.hostConfig.optionalModules);
		const modulePaths = init.skipAgentModules
			? { skillPaths: [] as string[], promptPaths: [] as string[] }
			: resolveAgentModulePaths(enabledOptional);
		const moduleExtensions: InlineExtension[] = init.skipAgentModules
			? []
			: createRuntimeExtensions(host, enabledOptional).extensions;

		const review = reviewGuard((request) => new Promise((resolveCall) => {
			const callId = randomBytes(12).toString("hex");
			const timer = setTimeout(() => {
				pendingReview.delete(callId);
				resolveCall("Review did not answer in time. Retry before editing the file.");
			}, 90_000);
			timer.unref();
			pendingReview.set(callId, (reason) => {
				clearTimeout(timer);
				pendingReview.delete(callId);
				resolveCall(reason);
			});
			sendToParent({ type: "review.call", callId, request });
		}));
		if (init.fileReview) host.childSessionHooks.sync("file-review", { name: "file-review", extensionFactory: review.child }, true);
		const extraFactories: ExtensionFactory[] = init.fileReview ? [review.root] : [];
		if (!init.skipAgentModules) {
			extraFactories.push(createFormattingPromptExtension({ includeFileLinks: true }));
			extraFactories.push(createAskUserExtension(host, { botControlled: Boolean(cloudControl?.botId) }));
		}
		const maxTurnsLimit =
			typeof init.maxTurns === "number" && Number.isSafeInteger(init.maxTurns) && init.maxTurns > 0
				? init.maxTurns
				: cloudControl?.maxTurns;
		if (cloudControl && typeof maxTurnsLimit === "number" && maxTurnsLimit > 0) {
			maxTurnsState = { limit: maxTurnsLimit, completedTurns: 0, tripped: false };
			extraFactories.push(
				createBotMaxTurnsGuardExtension(maxTurnsState!, () => {
					void runtime?.session.abort().catch(() => {});
				}),
			);
		}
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
				context: { systemPrompt?: string; messages: readonly unknown[] },
				streamOptions?: { signal?: AbortSignal },
			) => {
				faux.appendResponses([respond]);
				const messages = context?.messages ?? [];
				const tools = declaredToolNames(messages);
				const selectTurnUserText = (endExclusive: number): string => {
					let fallback = "";
					for (let i = endExclusive - 1; i >= 0; i--) {
						const m = messages[i] as { role?: string; content?: unknown } | undefined;
						if (m?.role === "system") continue;
						if (m?.role !== "user") break;
						const candidate = extractText(m.content).trim();
						if (!fallback) fallback = candidate;
						if (candidate.startsWith("__FAUX_")) return candidate;
					}
					return fallback;
				};
				const last = messages.at(-1) as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
				if (last?.role === "toolResult") {
					const text = extractText(last.content);
					let lastUserIdx = -1;
					for (let i = messages.length - 2; i >= 0; i--) {
						if ((messages[i] as { role?: string } | undefined)?.role === "user") {
							lastUserIdx = i;
							break;
						}
					}
					const userText = lastUserIdx >= 0 ? selectTurnUserText(lastUserIdx + 1) : "";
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
				const text = selectTurnUserText(messages.length);
				if (text.startsWith("__FAUX_ECHO_SYSTEM__")) {
					const sysParts: string[] = [];
					if (typeof context?.systemPrompt === "string" && context.systemPrompt) sysParts.push(context.systemPrompt);
					for (const m of messages) {
						const rec = m as { role?: string; content?: unknown; sections?: Record<string, string> };
						if (rec?.role !== "system") continue;
						if (rec.sections && typeof rec.sections === "object") {
							for (const val of Object.values(rec.sections)) {
								if (typeof val === "string" && val) sysParts.push(val);
							}
						}
						const t = extractText(rec.content);
						if (t) sysParts.push(t);
					}
					return fauxAssistantMessage(sysParts.join("\n\n"));
				}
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
				if (text.startsWith("__FAUX_ERROR__ ")) {
					return fauxAssistantMessage("", { stopReason: "error", errorMessage: text.slice("__FAUX_ERROR__ ".length) });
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
			const builtinFactories: ExtensionFactory[] = [
				createMcpExtension(),
				createCodemodeExtension(),
				createToolSearchExtension(),
				...extraFactories,
			];
			// Never block worker startup (`ready`) on a UI confirm dialog: `agent.spawn` awaits `ready`
			// before any client attaches to render approval cards. Apply already-persisted trust here;
			// undecided projects prompt via `ensureProjectTrust` on the first interactive prompt.
			if (trustStore.get(runtimeCwd) === true && !settingsManager.isProjectTrusted()) {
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
					additionalExtensionPaths: [],
					additionalSkillPaths: modulePaths.skillPaths,
					additionalPromptTemplatePaths: modulePaths.promptPaths,
					extensionFactories: [...builtinFactories, ...moduleExtensions],
				},
			});

			const selectedModel = resolveInitialModel(
				modelRuntime,
				init.provider,
				init.model,
				Boolean(init.injectFauxProvider),
				!cloudControl,
			);
			if (cloudControl && !selectedModel) {
				throw new Error(`model_unavailable: ${init.provider ?? "?"}/${init.model ?? "?"} is not registered exactly`);
			}

			const excludedTools: string[] | undefined = cloudControl && !cloudControl.botId ? ["ask_user"] : undefined;

			const created = await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				...(selectedModel ? { model: selectedModel } : {}),
				...(init.thinking ? { thinkingLevel: init.thinking as never } : {}),
				...(init.readOnlyDream ? { tools: ["read", "grep", "find", "ls"] } : {}),
				...(excludedTools ? { excludeTools: excludedTools } : {}),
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
			ensureOrchestrationSubscription();
			ensureSandboxSubscription();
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
			ensureOrchestrationSubscription();
			ensureSandboxSubscription();
			if (cloudControl) {
				// P0 (Astra 6.3): an empty allowlist on a Cloud-controlled session is deny-all,
				// never unrestricted. Filter unconditionally through the concrete allowlist.
				const allowed = new Set(cloudControl.allowedTools ?? []);
				const current = session.getActiveToolNames();
				const filtered = current.filter((name) => allowed.has(name));
				if (filtered.length !== current.length) session.setActiveToolsByName(filtered);
			}
			applyTierToSession(session, true);
			if (pendingInitialTelemetry) {
				telemetryTracker?.restoreSnapshot(pendingInitialTelemetry);
				pendingInitialTelemetry = undefined;
			} else {
				telemetryTracker?.reset();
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
				emitPersistedBranchDelta();
				if (deferredAfterPersist.length === 0) return;
				const batch = deferredAfterPersist;
				deferredAfterPersist = [];
				for (const ev of batch) {
					// Persisted message entries were already emitted immediately above via `entry_appended`;
					// avoid duplicating the entire entry payload onto `message_end`.
					coalescer?.push(ev);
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
					if (event.message.role === "assistant") {
						const { stopReason, errorMessage } = event.message;
						turnEnd = { stopReason, ...(errorMessage ? { errorMessage: clampEventString(errorMessage, 2048) } : {}) };
					}
					coalescer?.flush();
					if (projected) {
						deferredAfterPersist.push(projected);
						if (!deferredScheduled) {
							deferredScheduled = true;
							queueMicrotask(drainDeferred);
						}
					}
					scheduleTelemetry(telemetryOutcome);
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
					scheduleTelemetry(telemetryOutcome);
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
					turnEnd = undefined;
					isBusy = true;
					clearIdleTimer();
					emitStatus("running", session);
					statusEmitted = true;
				} else if (
					event.type === "turn_end" ||
					event.type === "compaction_end" ||
					event.type === "thinking_level_changed" ||
					event.type === "session_info_changed"
				) {
					emitStatus(effectiveRunState(session), session);
					statusEmitted = true;
				} else if (event.type === "agent_end") {
					// Emit live metadata on agent_end without claiming idle while post-run settlement is still active.
					const settled = !session.isStreaming;
					if (settled) isBusy = false;
					emitStatus(pendingUi.size > 0 ? lastRunState : settled ? "idle" : "running", session);
					statusEmitted = true;
					if (settled) {
						resetIdleTimer();
						if (pendingModelsRefresh) void flushPendingModelsRefresh();
					}
				} else if (event.type === "agent_settled") {
					// An abort between two tries leaves the error of the first as the last message.
					if (event.aborted) turnEnd = { stopReason: "aborted" };
					isBusy = false;
					emitStatus(pendingUi.size > 0 ? lastRunState : "idle", session);
					statusEmitted = true;
					resetIdleTimer();
					if (pendingModelsRefresh) void flushPendingModelsRefresh();
				}
				if (projected) coalescer?.push(projected);
				if (!statusEmitted) scheduleTelemetry(telemetryOutcome);
			});
			// If this bind happened after initial startup (e.g., /molt, /new, /fork, switchSession), emit updated status immediately.
			if (isReady) {
				emitStatus(effectiveRunState(session), session, {
					availableCommands: collectAvailableCommands(session),
				});
				pushCurrentOrchestrationSnapshot(session.sessionId);
				// Force a fresh snapshot after a session rotation so the daemon never replays the prior session's cache.
				processesBridge?.refresh(true, true);
			}
		};

		unsubSessionModes = host.sessionModes.subscribe(onSessionModesChanged);
		unsubActiveDescendants = host.activeDescendants.subscribe(onActiveDescendantsChanged);
		runtime.setRebindSession(bindSession);
		await bindSession(runtime.session);
		if (!init.skipAgentModules) processesBridge?.refresh(true);

		const existingSessionName = extractSessionName(runtime.session);
		if (init.name && !existingSessionName) {
			runtime.session.sessionManager.appendSessionInfo(init.name);
			seedSessionEntries();
		}

		const activeTools = runtime.session.getAllTools().map((t) => t.name);
		const availableCommands = collectAvailableCommands(runtime.session);
		isReady = true;
		sendToParent({
			type: "ready",
			sessionId: runtime.session.sessionId,
			name: extractSessionName(runtime.session),
			...sessionSnapshotFields(runtime.session),
			availableCommands,
			tools: activeTools,
			chdirDisabled: Boolean((process.chdir as unknown as { disabled?: boolean }).disabled),
		});
		pushCurrentOrchestrationSnapshot(runtime.session.sessionId);
		resetIdleTimer();
		if (pendingModelsRefresh && !isBusy && !runtime.session.isStreaming) {
			void flushPendingModelsRefresh();
		}

		if (init.initialPrompt) {
			let resolveBootstrap!: () => void;
			initialBootstrapPromise = new Promise<void>((res) => {
				resolveBootstrap = res;
			});
			void (async () => {
				try {
					let settledTurn: Promise<void> | undefined;
					await enqueuePrompt((slot) =>
						runPromptCommand(
							{
								message: init.initialPrompt!.message,
								...(init.initialPrompt!.images ? { images: init.initialPrompt!.images } : {}),
							},
							{
								onTurnPromise: (turnPromise) => {
									settledTurn = turnPromise;
								},
								slot,
							},
						),
					);
					resolveBootstrap();
					if (settledTurn) {
						await settledTurn;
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

	const settleIdleIfReady = (session: AgentSession): void => {
		if (!session.isStreaming && pendingUi.size === 0) {
			isBusy = false;
			emitStatus("idle", session);
			resetIdleTimer();
			if (pendingModelsRefresh) void flushPendingModelsRefresh();
		}
	};

	const compactSession = async (session: AgentSession, instructions?: string): Promise<Record<string, unknown>> => {
		const result = await session.compact(instructions);
		flushSessionEntries();
		emitStatus(lastRunState, session);
		return { summary: result.summary, firstKeptEntryId: result.firstKeptEntryId, leafId: session.sessionManager.getLeafId() };
	};

	const startNewSession = async (parentSession?: string): Promise<Record<string, unknown>> => {
		const res = await runtime!.newSession(parentSession ? { parentSession } : undefined);
		if (!res.cancelled) isBusy = false;
		emitStatus(isBusy ? lastRunState : "idle", runtime!.session, {
			availableCommands: collectAvailableCommands(runtime!.session),
		});
		resetIdleTimer();
		return {
			cancelled: res.cancelled,
			sessionId: runtime!.session.sessionId,
			...(runtime!.session.sessionFile ? { sessionFile: runtime!.session.sessionFile } : {}),
			leafId: runtime!.session.sessionManager.getLeafId(),
		};
	};

	// Serialize prompt/steer/follow_up acceptance so concurrent commands arriving together (e.g. while
	// a hibernated worker wakes up) cannot pass `session.isStreaming` concurrently before the first run starts.
	// Commands that do not start a run via this path (`/compact` and extension slash commands) release their slot
	// as soon as they are recognised. Commands queued behind a prompt waiting on owner UI (`waiting_ui`, e.g.
	// project trust confirmation) are acknowledged immediately as `waiting_ui` so `agentCommandTimeoutMs` never
	// rejects a message that will still run once the dialog settles.
	type PromptSlot = {
		markAccepted: () => void;
		markWaitingUi: () => void;
	};
	let promptAcceptTail: Promise<void> = Promise.resolve();
	let activeSlotWaitingUi = false;
	const waitingUiHolders = new Set<() => void>();
	const enqueuePrompt = <T extends Record<string, unknown> | undefined>(
		fn: (slot: PromptSlot) => Promise<T>,
	): Promise<T> => {
		const prev = promptAcceptTail;
		let release!: () => void;
		promptAcceptTail = new Promise<void>((resolve) => {
			release = resolve;
		});
		let settled = false;
		let waitingUiForThisSlot = false;
		const markAccepted = () => {
			if (settled) return;
			settled = true;
			if (waitingUiForThisSlot) {
				waitingUiForThisSlot = false;
				activeSlotWaitingUi = false;
			}
			release();
		};
		const markWaitingUi = () => {
			if (settled || waitingUiForThisSlot) return;
			waitingUiForThisSlot = true;
			activeSlotWaitingUi = true;
			for (const notify of [...waitingUiHolders]) {
				waitingUiHolders.delete(notify);
				notify();
			}
		};

		return new Promise<T>((resolveRpc, rejectRpc) => {
			let rpcSettled = false;
			const ackRpcOk = (data: T) => {
				if (rpcSettled) return;
				rpcSettled = true;
				resolveRpc(data);
			};
			const ackRpcErr = (error: unknown) => {
				if (rpcSettled) return;
				rpcSettled = true;
				rejectRpc(error);
			};
			const notifyHeldByUi = () => {
				const leafId = runtime?.session.sessionManager.getLeafId() ?? null;
				ackRpcOk({ leafId, disposition: "waiting_ui" } as unknown as T);
			};

			if (activeSlotWaitingUi) {
				notifyHeldByUi();
			} else {
				waitingUiHolders.add(notifyHeldByUi);
			}

			void (async () => {
				await prev;
				waitingUiHolders.delete(notifyHeldByUi);
				try {
					const result = await fn({ markAccepted, markWaitingUi });
					ackRpcOk(result);
				} catch (error) {
					markAccepted();
					if (!rpcSettled) {
						ackRpcErr(error);
					} else {
						process.stderr.write(
							`agent-host queued prompt error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
						);
					}
				}
			})();
		});
	};

	const runPromptCommand = (
		command: { message: string; images?: AgentImage[]; streamingBehavior?: "steer" | "followUp" },
		options?: {
			onTurnPromise?: (promise: Promise<void>) => void;
			slot?: PromptSlot;
			dataOnly?: boolean;
			resetMaxTurns?: boolean;
		},
	): Promise<Record<string, unknown>> => {
		if (!runtime) return Promise.reject(new Error("worker not initialized"));
		const session = runtime.session;
		// Ensure any unmatched trailing toolCall from a prior crash is closed with a synthetic interrupted result,
		// but never while a live turn is streaming (an in-flight tool call has not persisted its toolResult yet).
		if (!session.isStreaming) {
			repairUnmatchedTrailingToolCalls(session.sessionManager);
			flushSessionEntries();
		}

		if (options?.resetMaxTurns && maxTurnsState) {
			maxTurnsState.completedTurns = 0;
			maxTurnsState.tripped = false;
		}
		// Support core headless built-in slash commands (`/compact [instructions]`, `/new`) when not overridden by an extension command.
		// Data-only Cloud/Owner Hint prompts never execute slash commands (`/new`, `/compact` stay literal text).
		const trimmed = command.message.trim();
		if (!options?.dataOnly && trimmed.startsWith("/")) {
			const spaceIdx = trimmed.indexOf(" ");
			const cmdName = (spaceIdx === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIdx)).trim();
			const cmdArgs = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
			if (session.extensionRunner?.getCommand?.(cmdName)) {
				// Extension slash commands do not start a run via this path; release the slot immediately.
				options?.slot?.markAccepted();
			} else if (cmdName === "compact") {
				// Compaction does not start a run via this path; release the slot immediately so prompts
				// arriving during compaction are refused at once by Pi instead of timing out and running later.
				options?.slot?.markAccepted();
				return compactSession(session, cmdArgs || undefined).then((r) => ({ handledCommand: "compact", ...r }));
			} else if (cmdName === "new") {
				// Keep the slot across session rotation so the next message runs on the new session.
				return startNewSession()
					.then((r) => ({ handledCommand: "new", ...r }))
					.finally(() => options?.slot?.markAccepted());
			}
		}

		const promptText = !options?.dataOnly && trimmed.startsWith("/") ? trimmed : command.message;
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

			// If a prompt or extension slash command awaits a UI dialog before returning,
			// acknowledge the prompt RPC immediately so the caller never times out while the user decides.
			// For a prompt holding the acceptance slot (e.g. project trust), mark the slot as waiting on UI
			// so messages behind it are also answered as `waiting_ui` instead of timing out.
			const onUi = () => {
				replyOk({ disposition: "waiting_ui" });
				options?.slot?.markWaitingUi();
			};
			promptUiListeners.add(onUi);

			const turnPromise = (async () => {
				if (!isBusy && !session.isStreaming && (pendingModelsRefresh || modelsRefreshInFlight)) {
					await flushPendingModelsRefresh();
				}
				if (!session.isStreaming) {
					await ensureProjectTrust(session);
				}
				await session.prompt(promptText, {
					...(command.images ? { images: command.images } : {}),
					streamingBehavior: command.streamingBehavior ?? (options?.dataOnly ? "followUp" : "steer"),
					source: "rpc",
					preflightResult: (disposition) => {
						promptUiListeners.delete(onUi);
						if (disposition === "started") {
							isBusy = true;
							clearIdleTimer();
							emitStatus("running", session);
						} else if (disposition === "queued") {
							isBusy = true;
							clearIdleTimer();
							emitStatus(effectiveRunState(session), session);
						} else if (disposition === "handled") {
							settleIdleIfReady(session);
						}
						replyOk({ disposition });
						options?.slot?.markAccepted();
					},
				});
			})()
				.then(() => {
					flushSessionEntries();
					if (!replied) {
						settleIdleIfReady(session);
						replyOk();
					} else if (isBusy || lastRunState !== "idle") {
						settleIdleIfReady(session);
					}
				})
				.catch((error) => {
					if (!replied) {
						replyErr(error);
					} else if (options?.onTurnPromise) {
						settleIdleIfReady(session);
						throw error;
					} else {
						process.stderr.write(`agent-host prompt error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
					}
					settleIdleIfReady(session);
				})
				.finally(() => {
					promptUiListeners.delete(onUi);
					options?.slot?.markAccepted();
				});

			options?.onTurnPromise?.(turnPromise);
		});
	};

	const executeCommand = async (
		reqId: string,
		command: AgentCommand,
		cloudTurn?: { dataOnly?: boolean; resetMaxTurns?: boolean; botEpoch?: number },
	): Promise<void> => {
		const replyOk = (data?: Record<string, unknown>) =>
			sendToParent({ type: "command_reply", reqId, ok: true, ...(data ? { data } : {}) });
		const replyErr = (code: ErrorCode, message: string) =>
			sendToParent({ type: "command_reply", reqId, ok: false, code, message });
		if (!runtime) {
			replyErr("io", "worker not initialized");
			return;
		}
		if (command.type !== "abort" && initialBootstrapPromise) {
			await initialBootstrapPromise.catch(() => {});
		}
		const session = runtime.session;
		try {
			switch (command.type) {
				case "set_sandbox": {
					const bridge = host.sandboxBridge;
					if (!bridge) { replyErr("unsupported", "sandbox bridge is not available in this session"); return; }
					try {
						const status = await bridge.setEnabled(session.sessionId, command.enabled);
						const persistedOnDisk = Boolean(session.sessionFile && existsSync(session.sessionFile));
						replyOk({
							enabled: status.enabled,
							source: status.source,
							backend: status.backend,
							...(status.lockedByExecFloor ? { locked: true } : {}),
							...(status.blocked ? { blocked: true } : {}),
							...(status.reason ? { reason: status.reason } : {}),
							persistedOnDisk,
						});
					} catch (error) { replyErr("forbidden", error instanceof Error ? error.message : String(error)); }
					return;
				}
				case "sandbox_allow": {
					const bridge = host.sandboxBridge;
					if (!bridge) { replyErr("unsupported", "sandbox bridge is not available in this session"); return; }
					try { const result = await bridge.allowPath(session.sessionId, { path: command.path, scope: command.scope, kind: command.kind, createIfMissing: command.createIfMissing }); replyOk({ path: result.path, kind: result.kind }); }
					catch (error) { replyErr("forbidden", error instanceof Error ? error.message : String(error)); }
					return;
				}
				case "sandbox_deny": {
					const bridge = host.sandboxBridge;
					if (!bridge) { replyErr("unsupported", "sandbox bridge is not available in this session"); return; }
					try { const result = await bridge.denyPath(session.sessionId, command.path); replyOk({ removed: result.removed }); }
					catch (error) { replyErr("forbidden", error instanceof Error ? error.message : String(error)); }
					return;
				}
				case "sandbox_status": {
					const bridge = host.sandboxBridge;
					if (!bridge) { replyErr("unsupported", "sandbox bridge is not available in this session"); return; }
					try {
						const rawStatus = bridge.getStatus(session.sessionId);
						const status = rawStatus
							? {
									enabled: rawStatus.enabled,
									source: rawStatus.source,
									backend: rawStatus.backend,
									...(rawStatus.lockedByExecFloor ? { locked: true } : {}),
									...(rawStatus.blocked ? { blocked: true } : {}),
									...(rawStatus.reason ? { reason: rawStatus.reason } : {}),
								}
							: undefined;
						const grants = await bridge.listGrants(session.sessionId);
						replyOk({ status, projectGrants: grants.projectGrants, sessionGrants: grants.sessionGrants, legacyPaths: grants.legacyPaths });
					} catch (error) { replyErr("forbidden", error instanceof Error ? error.message : String(error)); }
					return;
				}
				case "prompt":
					replyOk(await enqueuePrompt((slot) => runPromptCommand(command, { ...cloudTurn, slot })));
					return;
				case "steer":
					replyOk(
						await enqueuePrompt(async (slot) => {
							const current = runtime?.session;
							if (!current) throw new Error("worker not initialized");
							if (current.isStreaming) {
								await current.steer(command.message, command.images);
								slot.markAccepted();
								return undefined;
							}
							return await runPromptCommand(
								{
									message: command.message,
									...(command.images ? { images: command.images } : {}),
									streamingBehavior: "steer",
								},
								{ ...cloudTurn, slot },
							);
						}),
					);
					return;
				case "follow_up":
					replyOk(
						await enqueuePrompt(async (slot) => {
							const current = runtime?.session;
							if (!current) throw new Error("worker not initialized");
							if (current.isStreaming) {
								await current.followUp(command.message, command.images);
								slot.markAccepted();
								return undefined;
							}
							return await runPromptCommand(
								{
									message: command.message,
									...(command.images ? { images: command.images } : {}),
									streamingBehavior: "followUp",
								},
								{ ...cloudTurn, slot },
							);
						}),
					);
					return;
				case "abort":
					await session.abort();
					isBusy = false;
					emitStatus("idle", session);
					resetIdleTimer();
					replyOk();
					return;
				case "set_model": {
					if (!isBusy && !session.isStreaming && (pendingModelsRefresh || modelsRefreshInFlight)) {
						await flushPendingModelsRefresh();
					}
					let found = runtime.services.modelRuntime.getModel(command.provider, command.modelId);
					if (!found) {
						try {
							await runtime.services.modelRuntime.refresh({ providers: [command.provider], allowNetwork: true, force: true });
							found = runtime.services.modelRuntime.getModel(command.provider, command.modelId);
						} catch {
							// Best-effort refresh on model lookup miss.
						}
					}
					if (!found) {
						replyErr("not_found", `model ${command.provider}/${command.modelId} not found`);
						return;
					}
					await session.setModel(found);
					if (command.thinking !== undefined) session.setThinkingLevel(command.thinking as never);
					if (command.serviceTier && isServiceTier(command.serviceTier)) {
						currentServiceTier = command.serviceTier;
						applyTierToSession(session);
					}
					flushSessionEntries();
					emitStatus(lastRunState, session);
					replyOk({
						provider: found.provider,
						model: found.id,
						...(session.thinkingLevel ? { thinking: session.thinkingLevel } : {}),
						...(currentServiceTier ? { serviceTier: currentServiceTier } : {}),
					});
					return;
				}
				case "set_thinking_level":
					session.setThinkingLevel(command.level as never);
					flushSessionEntries();
					emitStatus(lastRunState, session);
					replyOk({ thinking: session.thinkingLevel });
					return;
				case "set_service_tier":
					currentServiceTier = command.serviceTier;
					applyTierToSession(session);
					emitStatus(lastRunState, session);
					replyOk({ serviceTier: currentServiceTier });
					return;
				case "compact":
					replyOk(await compactSession(session, command.customInstructions));
					return;
				case "new_session":
					replyOk(await startNewSession(command.parentSession));
					return;
				case "fork": {
					const res = await runtime.fork(command.entryId);
					emitStatus(lastRunState, runtime.session, { availableCommands: collectAvailableCommands(runtime.session) });
					replyOk({
						cancelled: res.cancelled,
						...(res.selectedText ? { selectedText: res.selectedText } : {}),
						sessionId: runtime.session.sessionId,
						...(runtime.session.sessionFile ? { sessionFile: runtime.session.sessionFile } : {}),
						leafId: runtime.session.sessionManager.getLeafId(),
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
					replyOk({ cancelled: res.cancelled, aborted: res.aborted ?? false, leafId: session.sessionManager.getLeafId() });
					return;
				}
				case "orchestration": {
					ensureOrchestrationSubscription();
					if (command.action === "stop") {
						const seqBefore = emittedOrchestrationSeq;
						try {
							const stopResult = await dispatchHostStopTask(host, command.target, session.sessionId);
							flushSessionEntries();
							const snapshot = host.orchestrationBridge?.getSnapshot(session.sessionId);
							if (snapshot && emittedOrchestrationSeq === seqBefore) {
								emitOrchestrationSnapshot(snapshot);
							}
							emitStatus(effectiveRunState(session), session);
							resetIdleTimer();
							replyOk({
								action: "stop",
								...stopResult,
								...(snapshot ? { updatedAt: snapshot.updatedAt, swarmActive: snapshot.swarmActive } : {}),
								leafId: session.sessionManager.getLeafId(),
							});
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							replyErr(classifyOrchestrationErrorCode(msg), msg);
						}
						return;
					}
					const bridge = host.orchestrationBridge;
					if (!bridge) {
						replyErr("unsupported", "orchestration bridge is not available in this session");
						return;
					}
					const seqBefore = emittedOrchestrationSeq;
					const result = await bridge.dispatchCommand(session.sessionId, command);
					if (!result.ok) {
						const msg = result.error ?? `orchestration command ${command.action} failed`;
						replyErr(classifyOrchestrationErrorCode(msg), msg);
						return;
					}
					flushSessionEntries();
					const snapshot = result.snapshot ?? bridge.getSnapshot(session.sessionId);
					if (snapshot && emittedOrchestrationSeq === seqBefore) {
						emitOrchestrationSnapshot(snapshot);
					}
					emitStatus(effectiveRunState(session), session);
					resetIdleTimer();
					replyOk({
						action: command.action,
						...(snapshot ? { updatedAt: snapshot.updatedAt, swarmActive: snapshot.swarmActive } : {}),
						leafId: session.sessionManager.getLeafId(),
					});
					return;
				}
			}
		} catch (error) {
			replyErr("io", error instanceof Error ? error.message : String(error));
		}
	};

	const resolveProcessLaunchGate = async (ownerSessionId: string): Promise<LaunchGate | undefined> => {
		const state = host.getState<ProcessesSharedState>("processes.state");
		const resolver = state?.gateResolvers.get(ownerSessionId);
		const sessionObject = state?.sessionObjects.get(ownerSessionId);
		if (resolver && sessionObject) return await resolver(sessionObject);
		// Never substitute the root session's authority for a child-owned process.
		throw new ProcessControlError(
			"forbidden",
			"Launch policy for the owning session is unavailable; refusing to restart.",
		);
	};

	const handleProcessControl = async (msg: {
		reqId: string;
		processId: string;
		action: ProcessControlAction;
		tailBytes?: number;
	}): Promise<void> => {
		const reply = (payload: { ok: true; data: AgentProcessControlResult } | { ok: false; code: string; message: string }) => {
			sendToParent({ type: "process.control_reply", reqId: msg.reqId, ...payload });
		};
		try {
			const state = host.getState<ProcessesSharedState>("processes.state");
			const manager = state?.manager;
			if (!state || !manager) {
				reply({ ok: false, code: "not_found", message: "The process manager is not running." });
				return;
			}
			const owners = currentProcessOwners();
			if (!owners) {
				reply({ ok: false, code: "not_found", message: "The session is not initialized." });
				return;
			}
			const outcome = await controlProcess({
				manager,
				state,
				action: msg.action,
				processId: msg.processId,
				allowedOwners: owners,
				...(msg.tailBytes !== undefined ? { tailBytes: msg.tailBytes } : {}),
				resolveLaunchGate: resolveProcessLaunchGate,
				redactLogs: (text) => sanitize(redactSecrets(redactProcessCommandSecrets(text))),
			});
			processesBridge?.refresh(true);
			const projected = projectProcessesForWire([outcome.process], owners)[0];
			if (!projected || !isAgentProcessInfo(projected)) {
				reply({ ok: false, code: "io", message: "Process state could not be projected for the wire." });
				return;
			}
			reply({
				ok: true,
				data: {
					ok: true,
					process: projected,
					...(outcome.logs !== undefined ? { logs: outcome.logs } : {}),
					...(outcome.truncated !== undefined ? { truncated: outcome.truncated } : {}),
					...(outcome.nextCursor !== undefined ? { nextCursor: outcome.nextCursor } : {}),
				},
			});
		} catch (error) {
			const logPaths = new Set<string>();
			try {
				const state = host.getState<ProcessesSharedState>("processes.state");
				for (const proc of state?.manager?.list() ?? []) {
					if (typeof proc.logPath === "string" && proc.logPath) logPaths.add(proc.logPath);
				}
			} catch {
				// Best-effort log-path collection for sanitization.
			}
			reply({
				ok: false,
				code: error instanceof ProcessControlError ? error.code : "io",
				message: sanitizeProcessControlError(error instanceof Error ? error.message : String(error), logPaths),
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
				void executeCommand(msg.reqId, msg.command, msg.cloudTurn);
				return;
			case "process.control":
				promoteIdleTimer();
				void handleProcessControl(msg);
				return;
			case "agent.http_reply": {
				const pending = pendingAgentHttp.get(msg.callId);
				if (pending) pending.resolve(msg.response);
				return;
			}
			case "ingest.status_reply": {
				const pending = pendingIngestStatus.get(msg.callId);
				if (!pending) return;
				pendingIngestStatus.delete(msg.callId);
				if (pending.timer) clearTimeout(pending.timer);
				pending.resolve(msg.status);
				return;
			}
			case "dream.preempt": {
				for (const listener of [...dreamPreemptListeners]) {
					try {
						listener(msg.cwd);
					} catch {
						// Ignore listener failures.
					}
				}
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
			case "review.reply":
				pendingReview.get(msg.callId)?.(msg.reason);
				return;
			case "fff.reply": {
				const pending = pendingFff.get(msg.callId);
				if (!pending) return;
				pendingFff.delete(msg.callId);
				if (msg.ok) pending.resolve(msg.value);
				else pending.reject(new Error(msg.error ?? "fff call failed"));
				return;
			}
			case "relay.frame": {
				relayHandles.get(msg.handleId)?.onFrame(msg.frame);
				return;
			}
			case "relay.state": {
				relayHandles.get(msg.handleId)?.onState?.(msg.online);
				return;
			}
			case "relay.unsupported": {
				const handle = relayHandles.get(msg.handleId);
				relayHandles.delete(msg.handleId);
				handle?.onUnsupported?.(msg.reason);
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
				pending.resolve(msg.response);
				return;
			}
			case "lease.browser": {
				if (msg.lease === undefined || msg.lease === null) browserLeases.delete(msg.sessionId);
				else browserLeases.set(msg.sessionId, msg.lease);
				return;
			}
			case "lease.desktop": {
				host.desktopHumanLease = msg.lease === undefined || msg.lease === null ? undefined : msg.lease;
				return;
			}
			case "models.refresh": {
				scheduleModelsRefresh();
				return;
			}
			case "stats.query": {
				const mem = process.memoryUsage();
				const processes = processesBridge?.refresh(false);
				sendToParent({
					type: "stats.reply",
					reqId: msg.reqId,
					rssBytes: mem.rss,
					heapUsedBytes: mem.heapUsed,
					rawSdkDeltas: coalescer?.rawSdkDeltas ?? 0,
					coalescedWsFrames: coalescer?.coalescedWsFrames ?? 0,
					activeOneShotProcesses: processes?.activeOneShotProcesses ?? 0,
					activeServiceProcesses: processes?.activeServiceProcesses ?? 0,
					activeDescendants: computeActiveDescendants(),
				});
				return;
			}
			case "context_details.query": {
				const session = runtime?.session;
				if (!session) {
					sendToParent({
						type: "context_details.reply",
						reqId: msg.reqId,
						ok: false,
						code: "not_found",
						message: "agent session is not initialized",
					});
					return;
				}
				try {
					const usage = extractContextUsage(session);
					const snap = telemetryTracker?.snapshot();
					const result = extractSessionContextDetails(session, {
						agentId,
						sessionId: session.sessionId,
						...(msg.category ? { category: msg.category } : {}),
						...(session.model?.provider ? { provider: session.model.provider } : {}),
						...(session.model?.id ? { model: session.model.id } : {}),
						...(session.model?.contextWindow ? { contextWindow: session.model.contextWindow } : {}),
						...(usage?.tokens ? { contextUsageTokens: usage.tokens } : {}),
						...(snap?.contextBreakdown ? { breakdownOverride: snap.contextBreakdown } : {}),
						...(msg.maxBytes !== undefined ? { maxBytes: msg.maxBytes } : {}),
					});
					sendToParent({ type: "context_details.reply", reqId: msg.reqId, ok: true, result });
				} catch (error) {
					sendToParent({
						type: "context_details.reply",
						reqId: msg.reqId,
						ok: false,
						code: "io",
						message: error instanceof Error ? error.message : String(error),
					});
				}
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
