import type { AgentSession, ExtensionContext, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
	OrchestrationBoard,
	OrchestrationBoardCard,
	OrchestrationBoardCardStatus,
	OrchestrationCouncil,
	OrchestrationCouncilAdvisor,
	OrchestrationHerderRun,
	OrchestrationHerderStep,
	OrchestrationStateSnapshot,
	OrchestrationWorker,
	OrchestrationWorkerKind,
	OrchestrationWorkerStatus,
	OrchestrationWorkerWorktree,
	OrchestrationWorktreeStatus,
} from "../../orchestration-contract.ts";

export type {
	OrchestrationBoard,
	OrchestrationBoardCard,
	OrchestrationBoardCardStatus,
	OrchestrationCouncil,
	OrchestrationCouncilAdvisor,
	OrchestrationHerderRun,
	OrchestrationHerderStep,
	OrchestrationStateSnapshot,
	OrchestrationWorker,
	OrchestrationWorkerKind,
	OrchestrationWorkerStatus,
	OrchestrationWorkerWorktree,
	OrchestrationWorktreeStatus,
};

export const SESSION_LINK_TYPE = "pi-extensions.session-link";
export const NOTIFICATION_MESSAGE_TYPE = "subagent-notification";
export const HERDER_LAUNCH_MESSAGE_TYPE = "herder:launch";
export const HERDER_RUN_EVENT = "herder:run";
export const COUNCIL_REPORT_MESSAGE_TYPE = "council-report";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface RoleDefinition {
	readonly name: string;
	readonly displayName?: string;
	readonly description: string;
	readonly write: boolean;
	readonly tools: readonly string[];
	readonly model: string;
	readonly thinking: string;
	readonly prompt: string;
	readonly sha256: string;
	readonly modelVisible: boolean;
	readonly allowedSubroles?: readonly string[];
	readonly sourcePath?: string;
}

export interface WorkerUsage {
	input: number;
	output: number;
	cost?: number;
}

export type WorkerErrorClass = "transient" | "rate_limit" | "usage_limit" | "timeout" | "stall" | "invalid_output" | "fatal";

export class WorkerExecutionError extends Error {
	readonly errorClass: WorkerErrorClass;
	readonly transcriptRef?: string;
	constructor(errorClass: WorkerErrorClass, message: string, options?: { cause?: unknown; transcriptRef?: string }) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "WorkerExecutionError";
		this.errorClass = errorClass;
		this.transcriptRef = options?.transcriptRef;
	}
}

export interface WorkerSessionLinkData {
	kind: "subagent" | "herder-step";
	parentSessionId?: string;
	parentSessionFile?: string;
	parentToolCallId?: string;
	agentId?: string;
	agentType: string;
	description?: string;
	foremanArena?: boolean;
	herder?: {
		runId: string;
		stepKey: string;
		stepId: string;
		task?: string;
		role: string;
		attempt: number;
		launch?: number;
		repo: string;
	};
}

export interface ForemanArenaSpawnOptions {
	baseSha: string;
	matchId: string;
}

export interface ArenaWorktreeResult {
	hasChanges: boolean;
	branch?: string;
	commit?: string;
	recoveryPath?: string;
	error?: string;
}

export interface WorkerSpawnRequest {
	ownerSessionId: string;
	ownerSessionFile?: string;
	parentWorkerId?: string;
	parentToolCallId?: string;
	depth?: number;
	kind: OrchestrationWorkerKind;
	role: string;
	prompt: string;
	description?: string;
	cwd: string;
	agentDir?: string;
	sessionDir?: string;
	background?: boolean;
	isolation?: "inherit" | "worktree";
	model?: string;
	thinking?: ThinkingLevel;
	cardId?: string;
	runId?: string;
	stepId?: string;
	councilId?: string;
	structuredSchema?: object;
	retainSession?: boolean;
	notifyParent?: boolean;
	timeoutMs?: number;
	stallMs?: number;
	signal?: AbortSignal;
	sessionLink?: WorkerSessionLinkData;
	/** Internal Foreman Arena spawn config: detached worktree pinned to exact baseSha, hidden from parent listings/board. */
	foremanArena?: ForemanArenaSpawnOptions;
	/** Inherited Pi context used to resolve models/runtime/settings when executing real sessions. */
	parentCtx?: ExtensionContext;
	modelRuntime?: ModelRuntime;
	settingsManager?: SettingsManager;
	onEvent?: (eventType: string) => void;
	onLiveSession?: (session: AgentSession | undefined) => void;
}

export interface WorkerExecutionResult {
	workerId: string;
	executionId: string;
	status: OrchestrationWorkerStatus;
	output: string;
	data?: unknown;
	error?: string;
	errorClass?: WorkerErrorClass;
	usage: WorkerUsage;
	toolUses: number;
	durationMs: number;
	sessionId?: string;
	sessionFile?: string;
	worktree?: OrchestrationWorkerWorktree;
	arenaWorktree?: ArenaWorktreeResult;
}

export interface WorkerHandle {
	readonly workerId: string;
	readonly executionId: string;
	readonly promise: Promise<WorkerExecutionResult>;
}

export interface WorkerNotificationDetails {
	id: string;
	executionId: string;
	role: string;
	status: OrchestrationWorkerStatus;
	description?: string;
	resultPreview?: string;
	totalCost?: number;
	durationMs?: number;
	worktree?: OrchestrationWorkerWorktree;
	others?: Omit<WorkerNotificationDetails, "others">[];
}

export interface WorkerRecord {
	worker: OrchestrationWorker;
	ownerSessionId: string;
	ownerSessionFile?: string;
	executionId: string;
	depth: number;
	cwd: string;
	agentDir?: string;
	sessionDir?: string;
	retainSession: boolean;
	notifyParent: boolean;
	abortController?: AbortController;
	liveSession?: AgentSession;
	pendingSteers: string[];
	usage: WorkerUsage;
	toolUses: number;
	data?: unknown;
	errorClass?: WorkerErrorClass;
	worktreeRepoCwd?: string;
	parentCtx?: ExtensionContext;
	modelRuntime?: ModelRuntime;
	activePromise?: Promise<WorkerExecutionResult>;
	/** Preserved for resuming workers cleanly. */
	roleDefinition: RoleDefinition;
}

export interface ExecuteSessionContext {
	workerId: string;
	executionId: string;
	request: WorkerSpawnRequest;
	role: RoleDefinition;
	cwd: string;
	signal: AbortSignal;
	resumeSession?: AgentSession;
	resumeSessionFile?: string;
	onSession: (info: { id: string; file?: string; session?: AgentSession }) => void;
	onActiveTool: (toolName: string | undefined) => void;
	onToolUse: () => void;
	onEvent: (eventType: string) => void;
}

export interface ExecuteSessionResult {
	text: string;
	data?: unknown;
	usage: WorkerUsage;
	aborted?: boolean;
	session?: AgentSession;
	sessionId?: string;
	sessionFile?: string;
}

export type WorkerSessionExecutor = (ctx: ExecuteSessionContext) => Promise<ExecuteSessionResult>;

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function collapseSpace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function shortSha(sha: string | undefined): string {
	return sha ? sha.slice(0, 8) : "—";
}

export function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function clampUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	if (text.length <= maxBytes / 3 || Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	let bytes = 0;
	let i = 0;
	while (i < text.length) {
		const code = text.charCodeAt(i);
		let charBytes: number;
		let step = 1;
		if (code < 0x80) {
			charBytes = 1;
		} else if (code < 0x800) {
			charBytes = 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
			charBytes = 4;
			step = 2;
		} else {
			charBytes = 3;
		}
		if (bytes + charBytes > maxBytes) break;
		bytes += charBytes;
		i += step;
	}
	return text.slice(0, i);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function classifyProviderError(message: string): WorkerErrorClass {
	if (/usage limit|quota|billing|insufficient_quota|credit|spend limit/i.test(message)) return "usage_limit";
	if (/rate.?limit|too many requests|\b429\b|overloaded/i.test(message)) return "rate_limit";
	if (/timeout|timed out|etimedout/i.test(message)) return "timeout";
	if (/econnreset|econnrefused|epipe|socket hang up|network|50[0234]|temporarily unavailable|fetch failed/i.test(message)) {
		return "transient";
	}
	return "fatal";
}
