/**
 * Per-root-session `agent-host` worker pool manager (RFC-004 §3.2–3.3, RFC-007 §3.4).
 *
 * Replaces the legacy `pi --mode rpc` subprocess runner with:
 * - 1 isolated `agent-host` child process per hydrated root session (`MAX_HOST_WORKERS = 32`,
 *   `execArgv: ["--max-old-space-size=1536"]`, `os.freemem() >= max(2 GiB, 0.10 * os.totalmem())`
 *   evicting oldest warm-idle unpinned worker or FIFO-queueing `busy_queued`)
 * - Persistent catalog `$PIKA_NODE_HOME/node.sqlite` (`sessions` + `session_index`, `MAX_CATALOG_AGENTS = 512`)
 * - Shared daemon-owned `FffHost` IPC sidecar serving workers
 * - Lossless paged/ranged `agent.attach`, `agent.entries`, `agent.entry_read` (`<= 512 KiB` chunks for
 *   `> 256 KiB` oversized entry stubs up to `32 MiB`)
 * - `host_exit` crash isolation (invalidating `pendingRequests`, `runState: "interrupted"`, never auto-replaying)
 * - `agent.archive`, header-verified `agent.resume` (`origin_unavailable`), and recursive `agent.delete` +
 *   offline `pending_deletes` draining
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type {
	DaemonAgentHttpRequest,
	DaemonAgentHttpResponse,
	DaemonIngestIpcBridge,
} from "@pika/agent-modules/host-context";
import { activeOrchestrationChildSessionIds } from "@pika/agent-modules/orchestration-contract";
import {
	isProjectId,
	isServiceTier,
	LIMITS,
	normalizeAgentLanguage,
	producerJsonBudgetForFrame,
	timing,
	utf8Length,
	type AgentAttachEntry,
	type AgentChatroomSummary,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentContextCategory,
	type AgentContextDetailsResult,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentImage,
	type AgentInfo,
	type AgentInitialPrompt,
	type AgentKind,
	type AgentPrewarmStatus,
	type AgentProcessControlResult,
	type AgentRunState,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentTelemetrySnapshot,
	type AgentUIResponse,
	type AskUserAnswer,
	type AskUserQuestion,
	type Checkout,
	type FailedTurn,
	type InterruptedByRestart,
	type NodeEvent,
	type NodeWorkerDiagnostic,
	type OrchestrationBoardCard,
	type OrchestrationStateSnapshot,
	type PendingAgentUIRequest,
	type ProcessControlAction,
	type Requests,
	type Results,
	type ServiceTier,
} from "@pika/protocol/protocol";
import {
	DEFAULT_COALESCE_MS,
	IDLE_HIBERNATE_MS,
	PREWARM_IDLE_HIBERNATE_MS,
	type HostConfigPayload,
	type ParentToWorkerMessage,
	type TurnEnd,
	type WorkerInitMessage,
	type WorkerSandboxSnapshot,
	type WorkerToParentMessage,
} from "./agent-host.ts";
import { extractBranchContextDetails } from "./agent-telemetry.ts";
import { turnFailure } from "./agent-summary.ts";
import { inside, place, resolveDirectoryProjectIdentity, type Placement } from "./checkouts.ts";
import { bindWorktreeAllocation, detachAllocationsForDeletedSessions } from "./allocations.ts";
import type { DirectoryRemovalLease } from "./directory-lease.ts";
import { openToolCalls, parseStoredActivity, toolsLine, waitingLine, type StoredActivity } from "./cut-off.ts";
import { sampleProcessRssBytes } from "./diagnostics.ts";
import type { LocalReview } from "./local-review.ts";
import { readAgentController, type CloudAgentSessionBinding } from "./cloud-agent.ts";
import { effectiveSandboxConfig } from "./sandbox-config.ts";
import { NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import { MemoryBudget, triggerAsyncAvailMemRefresh } from "./memory.ts";
import type { CachedModelMetadata } from "./models.ts";
import { openNodeDb, runInTransaction } from "./node-db.ts";
import { ensureDirs, type Paths } from "./paths.ts";
import { normalizeChatroomName } from "./relay.ts";
import { deriveProjectIdentity } from "./repository.ts";
import {
	buildBranchOrder,
	invalidateSessionFileIndex,
	toWireSessionEntry,
	MAX_SESSION_JSONL_LINE_BYTES,
	normalizeAgentSessionName,
	readLatestAssistantTextAsync,
	readPersistedSwarmModeFromIndexedBranch,
	readSessionActiveBranchEntriesAsync,
	readSessionBranchSliceAsync,
	readSessionEntriesFromFile,
	readSessionEntryChunkAsync,
	readSessionFileHeaderAsync,
	readSessionFileIndexAsync,
	readSessionHeaderAndLinksAsync,
	type SessionFileIndex,
} from "./session-jsonl.ts";
import { assertAllowedNodePath, DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB, type Config } from "./store.ts";

export { readSessionEntriesFromFile, readSessionNameFromFile } from "./session-jsonl.ts";

const MAX_STDERR_TAIL_BYTES = LIMITS.maxDiagnosticsLogBytes;
const MAX_AGENT_EVENT_WIRE_BYTES = producerJsonBudgetForFrame();
const MAX_LIST_WIRE_BYTES = producerJsonBudgetForFrame();
const MAX_AGENT_REPLY_WIRE_BYTES = producerJsonBudgetForFrame();
const REPLY_WRAPPER_OVERHEAD_BYTES = 160;
const ATTACH_MIN_ENTRIES_HEADROOM_BYTES = 256 * 1024;
/** The daemon's end cuts these off: a turn, a question that is open (`waiting_input` is one, too), a place in the queue. */
const CUT_OFF_STATES: ReadonlySet<string> = new Set<AgentRunState>(["running", "waiting_approval", "waiting_input", "queued"]);
const CATALOG_COALESCE_FLUSH_MS = 250;
const PROJECT_PROBE_CONCURRENCY = 4;
const DELETE_SCAN_CONCURRENCY = 8;

function sliceUtf16Safe(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	let cut = maxChars;
	const last = text.charCodeAt(cut - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
	return text.slice(0, cut);
}

interface CachedSnapshotEvent {
	event: AgentEventPayload;
	/** Original broadcast sequence number, when this event was broadcast to at least one peer. */
	seq?: number;
}

/**
 * Compacts an oversized but schema-valid `OrchestrationStateSnapshot` to fit the agent event frame budget
 * by trimming/deleting optional heavy text first, then trailing optional collection entries as a last resort.
 */
function compactOrchestrationSnapshotForFrame(
	snapshot: unknown,
	fits: (snapshot: OrchestrationStateSnapshot) => boolean,
): OrchestrationStateSnapshot | undefined {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return undefined;
	let candidate: Record<string, unknown>;
	try {
		candidate = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	const asSnapshot = () => candidate as unknown as OrchestrationStateSnapshot;
	if (fits(asSnapshot())) return asSnapshot();
	const workers = Array.isArray(candidate.workers) ? (candidate.workers as Array<Record<string, unknown>>) : [];
	const board =
		candidate.board && typeof candidate.board === "object" && !Array.isArray(candidate.board)
			? (candidate.board as Record<string, unknown>)
			: undefined;
	const cards = board && Array.isArray(board.cards) ? (board.cards as Array<Record<string, unknown>>) : [];
	const runs = Array.isArray(candidate.herderRuns) ? (candidate.herderRuns as Array<Record<string, unknown>>) : [];
	const councils = Array.isArray(candidate.councils) ? (candidate.councils as Array<Record<string, unknown>>) : [];
	const steps: Array<Record<string, unknown>> = [];
	const stepArrays: Array<Array<unknown>> = [];
	for (const run of runs) {
		if (Array.isArray(run.steps)) {
			const runSteps = run.steps as Array<Record<string, unknown>>;
			steps.push(...runSteps);
			stepArrays.push(runSteps);
		}
	}
	const advisors: Array<Record<string, unknown>> = [];
	const advisorArrays: Array<Array<unknown>> = [];
	for (const council of councils) {
		if (Array.isArray(council.advisors)) {
			const councilAdvisors = council.advisors as Array<Record<string, unknown>>;
			advisors.push(...councilAdvisors);
			advisorArrays.push(councilAdvisors);
		}
	}
	const clamp = (obj: Record<string, unknown> | undefined, key: string, max: number) => {
		if (!obj) return;
		const value = obj[key];
		if (typeof value === "string" && value.length > max) obj[key] = `${value.slice(0, max)}…`;
	};
	for (const worker of workers) {
		clamp(worker, "output", 1024);
		clamp(worker, "error", 512);
		clamp(worker, "description", 512);
		if (worker.worktree && typeof worker.worktree === "object" && !Array.isArray(worker.worktree)) {
			clamp(worker.worktree as Record<string, unknown>, "diffStat", 512);
		}
	}
	for (const card of cards) clamp(card, "note", 512);
	for (const run of runs) {
		clamp(run, "goal", 512);
		clamp(run, "planSummary", 512);
	}
	for (const step of steps) clamp(step, "summary", 256);
	for (const advisor of advisors) clamp(advisor, "summary", 256);
	if (fits(asSnapshot())) return asSnapshot();
	for (const worker of workers) {
		delete worker.output;
		delete worker.error;
		delete worker.description;
		if (worker.worktree && typeof worker.worktree === "object" && !Array.isArray(worker.worktree)) {
			delete (worker.worktree as Record<string, unknown>).diffStat;
		}
	}
	for (const card of cards) delete card.note;
	for (const run of runs) {
		delete run.goal;
		delete run.planSummary;
	}
	for (const step of steps) delete step.summary;
	for (const advisor of advisors) delete advisor.summary;
	if (fits(asSnapshot())) return asSnapshot();
	const arrays: Array<Array<unknown>> = [workers, cards, runs, councils, ...stepArrays, ...advisorArrays];
	while (!fits(asSnapshot())) {
		let longest: Array<unknown> | undefined;
		for (const array of arrays) {
			if (array.length > 0 && (!longest || array.length > longest.length)) longest = array;
		}
		if (!longest) return undefined;
		longest.pop();
	}
	return asSnapshot();
}

export function compactAgentInfo(info: AgentInfo, maxBytes: number): AgentInfo {
	if (utf8Length(JSON.stringify(info)) <= maxBytes) return info;

	const telemetry = info.telemetry;
	if (telemetry) {
		const light: AgentTelemetrySnapshot = {
			...(telemetry.recent ? { recent: telemetry.recent } : {}),
			...(telemetry.contextBreakdown ? { contextBreakdown: telemetry.contextBreakdown } : {}),
			...(telemetry.usage ? { usage: telemetry.usage } : {}),
			...(telemetry.compactions !== undefined ? { compactions: telemetry.compactions } : {}),
			...(telemetry.models ? { models: telemetry.models } : {}),
		};
		if (Object.keys(light).length > 0) {
			const trimmed: AgentInfo = { ...info, telemetry: light };
			if (utf8Length(JSON.stringify(trimmed)) <= maxBytes) return trimmed;
		}
		if (telemetry.contextBreakdown) {
			const withoutBreakdown: AgentTelemetrySnapshot = { ...light };
			delete withoutBreakdown.contextBreakdown;
			if (Object.keys(withoutBreakdown).length > 0) {
				const trimmed: AgentInfo = { ...info, telemetry: withoutBreakdown };
				if (utf8Length(JSON.stringify(trimmed)) <= maxBytes) return trimmed;
			}
		}
	}

	const { telemetry: _telemetry, ...withoutTelemetry } = info;
	let candidate: AgentInfo = withoutTelemetry;
	if (utf8Length(JSON.stringify(candidate)) <= maxBytes) return candidate;

	const {
		contextUsage: _contextUsage,
		sessionModes: _sessionModes,
		sessionFile: _sessionFile,
		worktreePath: _worktreePath,
		projectRoot: _projectRoot,
		projectName: _projectName,
		projectKey: _projectKey,
		exited: _exited,
		...withoutExtras
	} = candidate;
	candidate = withoutExtras;
	if (utf8Length(JSON.stringify(candidate)) <= maxBytes) return candidate;

	if (candidate.pendingRequests.length > 0) {
		const baseWithoutReqs: AgentInfo = { ...candidate, pendingRequests: [] };
		let reqBytes = utf8Length(JSON.stringify(baseWithoutReqs));
		const keptReqs: PendingAgentUIRequest[] = [];
		for (const req of candidate.pendingRequests) {
			const itemBytes = utf8Length(JSON.stringify(req)) + (keptReqs.length > 0 ? 1 : 0);
			if (reqBytes + itemBytes <= maxBytes) {
				keptReqs.push(req);
				reqBytes += itemBytes;
			}
		}
		candidate = { ...baseWithoutReqs, pendingRequests: keptReqs };
		if (utf8Length(JSON.stringify(candidate)) <= maxBytes) return candidate;
	}

	return {
		agentId: info.agentId,
		sessionId: info.sessionId,
		rootSessionId: info.rootSessionId,
		cwd: info.cwd,
		runState: info.runState,
		archived: info.archived,
		pinned: info.pinned,
		generation: info.generation,
		leafId: info.leafId,
		completedTurn: info.completedTurn ?? 0,
		...(info.failedTurn ? { failedTurn: info.failedTurn } : {}),
		pendingRequests: [],
		...(info.kind ? { kind: info.kind } : {}),
		...(info.face !== undefined ? { face: info.face } : {}),
		...(info.subagents !== undefined ? { subagents: info.subagents } : {}),
		...(info.projectId !== undefined ? { projectId: info.projectId } : {}),
		...(info.interruptedByRestart ? { interruptedByRestart: info.interruptedByRestart } : {}),
		...(info.controller ? { controller: info.controller } : {}),
	};
}

/** Active child/worker session ids reported by a live worker's latest orchestration snapshot. */
function collectActiveChildSessionIds(snapshot: unknown): Set<string> {
	if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return new Set();
	return new Set(activeOrchestrationChildSessionIds(snapshot as OrchestrationStateSnapshot));
}

function agentListPriority(session: ManagedSession): number {
	if (session.record.archived) return 2;
	const isLiveOrActive =
		session.worker !== undefined ||
		session.attachments.size > 0 ||
		session.interruptedByRestart !== undefined ||
		(session.record.runState !== "hibernated" && session.exited === undefined);
	return isLiveOrActive ? 0 : 1;
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
	if (items.length === 0) return;
	let nextIndex = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (nextIndex < items.length) {
			const idx = nextIndex++;
			await fn(items[idx]!);
		}
	});
	await Promise.all(workers);
}

export interface AgentPeer {
	readonly name: string;
	readonly closed: boolean;
	send(message: NodeEvent): void;
}

export interface RelayWorkerBridge {
	onConnect(
		agentId: string,
		sessionId: string,
		handleId: string,
		hello: Record<string, unknown>,
		sendFrame: (frame: Record<string, unknown>) => void,
		sendClose: (code?: number, reason?: string) => void,
		sendState?: (online: boolean) => void,
		sendUnsupported?: (reason: string) => void,
	): void;
	onSend(handleId: string, frame: Record<string, unknown>): void;
	onDisconnect(handleId: string): void;
	onHttp?(options: Record<string, unknown>, sessionId?: string, botControlled?: boolean): Promise<DaemonAgentHttpResponse>;
	onCatalogChanged?(): void;
	onAgentUpsert?(record: CatalogAgentRecord): void;
	onAgentRemoved?(agentId: string): void;
	onSessionArchived?(sessionId: string, archived: boolean, pinned: boolean): void;
	onSessionDeleted?(sessionId: string): void;
	onSessionRotated?(oldSessionId: string, newSessionId: string): void;
	onBoardUpdate?(sessionId: string, cards: readonly OrchestrationBoardCard[], immediate?: boolean): void;
	getChatrooms?(sessionId: string): AgentChatroomSummary[] | undefined;
}

export interface AgentManagerOptions {
	review?: LocalReview;
	paths: Paths;
	config: () => Config;
	place: (realCwd: string) => Placement | undefined;
	broadcast: (message: NodeEvent, exclude?: AgentPeer) => void;
	log: (line: string) => void;
	nodeId?: () => string;
	userHome?: string;
	onChanged?: () => void;
	onSessionWake?: (cwd: string, sessionId: string) => void;
	onRunSettled?: (cwd: string, sessionId: string) => void;
	fffHost?: FffHost;
	relayBridge?: RelayWorkerBridge;
	ingestBridge?: DaemonIngestIpcBridge;
	/** Optional override for `/api/node/agent/*` HTTP proxy calls in tests. */
	agentHttpHandler?: (request: DaemonAgentHttpRequest) => Promise<DaemonAgentHttpResponse>;
	fetchFn?: typeof fetch;
	lookupModelInfo?: (providerId?: string, modelId?: string) => CachedModelMetadata | undefined;
	resolveModelInfo?: (providerId?: string, modelId?: string) => Promise<CachedModelMetadata | undefined>;
	/** Test overrides */
	maxHostWorkers?: number;
	maxCatalogAgents?: number;
	idleHibernateMs?: number;
	prewarmIdleHibernateMs?: number;
	coalesceMs?: number;
	telemetryThrottleMs?: number;
	workerPath?: string;
	skipAgentModules?: boolean;
	injectFauxProvider?: boolean;
	memoryProvider?: () => { free: number; total: number };
	memoryBudget?: MemoryBudget;
	/** Optional agent-priority memory preemption hook invoked before evicting warm idle agent workers. */
	onMemoryPressure?: () => Promise<boolean>;
	/** Optional daemon-owned in-process directory removal lease coordinator (RFC-017 §4.3). */
	directoryLease?: DirectoryRemovalLease;
}

export interface SessionIndexEntry {
	agentId: string;
	kind: AgentKind;
	sessionFile?: string;
}

export interface CatalogAgentRecord {
	completedTurn?: number;
	/** The last of these that ended with an error. */
	failedTurn?: FailedTurn;
	agentId: string;
	sessionId: string;
	rootSessionId: string;
	sessionIds?: string[];
	kind?: AgentKind;
	cwd: string;
	realCwd: string;
	name?: string;
	archived: boolean;
	pinned: boolean;
	face?: number;
	generation: number;
	leafId: string | null;
	provider?: string;
	model?: string;
	thinking?: string;
	serviceTier?: ServiceTier;
	contextWindow?: number;
	sessionFile?: string;
	/** Tri-state logical Project binding: `string` = explicit logical Project ID, `null` = explicitly Unscoped, `undefined` = legacy default repo→project resolution. */
	projectId?: string | null;
	projectKey?: string;
	projectName?: string;
	projectRoot?: string;
	workspaceId?: string;
	createdAt: number;
	updatedAt: number;
	runState: AgentRunState;
}

export interface WorkspaceAssignmentUpdate {
	agentId: string;
	workspaceId: string | null;
	rooms?: string[];
}

interface PendingWorkerRequest<T = unknown> {
	reqId: string;
	command?: string;
	resolve: (value: T) => void;
	reject: (error: NodeError) => void;
	resolveOnExit?: () => T;
	timer: NodeJS.Timeout;
}

interface LiveWorker {
	child: ChildProcess;
	pid: number;
	startedAt: number;
	hibernating: boolean;
	evicting: boolean;
	stopping: boolean;
	deleting: boolean;
	prewarmedOnly: boolean;
	deferredHydration: boolean;
	pendingInitialPrompt: boolean;
	/** The worker said that it runs, and has not come to rest since. A question in between does not end the turn. */
	inTurn: boolean;
	extensionErrorEmitted: boolean;
	hostExitEmitted: boolean;
	initErrorMessage?: string;
	lastIdleAt: number;
	rssBytes: number;
	heapUsedBytes: number;
	rawSdkDeltas: number;
	coalescedWsFrames: number;
	activeOneShotProcesses: number;
	activeServiceProcesses: number;
	activeDescendants: number;
	subagents: number;
	stderrChunks: string[];
	stderrBytes: number;
	relayHandleIds: Set<string>;
	openIngestStreams: Set<string>;
	pendingRequests: Map<string, PendingWorkerRequest<unknown>>;
	onHibernateDeclined?: (activeDescendants: number) => void;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	rejectReady: (err: Error) => void;
	releaseDirectoryLease?: () => void;
}

interface HydrateOptions {
	queueIfFull?: boolean;
	prewarm?: boolean;
	deferredHydration?: boolean;
	initialPrompt?: AgentInitialPrompt;
	maxTurns?: number;
}

interface QueuedHydration {
	agentId: string;
	resolve: () => void;
	reject: (err: NodeError) => void;
	releaseLease?: () => void;
}

interface PersistedTelemetrySummary {
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: AgentContextUsage;
}

/** Last 64 accepted client `messageId`s with their answers remembered per agent in `sessions.message_ids_json`. */
export const MAX_REMEMBERED_MESSAGE_IDS = 64;

interface RememberedMessageEntry {
	id: string;
	response: AgentCommandResponse;
	spawn?: {
		clientNonce?: string;
		attached?: boolean;
		promptAccepted: true;
	};
}

function parseRememberedMessages(raw: string | null | undefined): Map<string, RememberedMessageEntry> {
	const out = new Map<string, RememberedMessageEntry>();
	if (!raw) return out;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return out;
		for (const item of parsed) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.id !== "string" || !rec.id) continue;
			const resp = rec.response;
			if (!resp || typeof resp !== "object" || Array.isArray(resp)) continue;
			const respRec = resp as Record<string, unknown>;
			if (typeof respRec.command !== "string") continue;
			const response: AgentCommandResponse = {
				command: respRec.command,
				...(respRec.data && typeof respRec.data === "object" && !Array.isArray(respRec.data)
					? { data: respRec.data as Record<string, unknown> }
					: {}),
			};
			let spawn: RememberedMessageEntry["spawn"];
			if (rec.spawn && typeof rec.spawn === "object" && !Array.isArray(rec.spawn)) {
				const sp = rec.spawn as Record<string, unknown>;
				if (sp.promptAccepted === true) {
					spawn = {
						...(typeof sp.clientNonce === "string" ? { clientNonce: sp.clientNonce } : {}),
						...(sp.attached === true ? { attached: true } : {}),
						promptAccepted: true,
					};
				}
			}
			if (out.has(rec.id)) out.delete(rec.id);
			out.set(rec.id, { id: rec.id, response, ...(spawn ? { spawn } : {}) });
			while (out.size > MAX_REMEMBERED_MESSAGE_IDS) {
				const oldest = out.keys().next().value;
				if (oldest === undefined) break;
				out.delete(oldest);
			}
		}
	} catch {
		return new Map();
	}
	return out;
}

function serializeRememberedMessages(map: Map<string, RememberedMessageEntry>): string | null {
	if (map.size === 0) return null;
	return JSON.stringify([...map.values()]);
}

function stripTransientChatrooms(telemetry: AgentTelemetrySnapshot | undefined): AgentTelemetrySnapshot | undefined {
	if (!telemetry) return undefined;
	const { chatrooms: _dropped, ...rest } = telemetry;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Terminal/persisted telemetry never claims a step is still running. */
function stripLiveRecent(telemetry: AgentTelemetrySnapshot | undefined): AgentTelemetrySnapshot | undefined {
	if (!telemetry?.recent?.some((step) => step.live === true)) return telemetry;
	return {
		...telemetry,
		recent: telemetry.recent.map(({ live: _live, ...step }) => step),
	};
}

const MAX_TELEMETRY_MODELS = 5;

/** Keeps `telemetry.models` ordered distinct with the active model first (up to 5 entries). */
function withActiveTelemetryModel(
	telemetry: AgentTelemetrySnapshot | undefined,
	model: string | undefined,
	createIfMissing = false,
): AgentTelemetrySnapshot | undefined {
	const id = typeof model === "string" ? model.trim().slice(0, 160) : "";
	if (!id) return telemetry;
	if (!telemetry && !createIfMissing) return telemetry;
	const existing = telemetry?.models ?? [];
	const next = [id, ...existing.filter((entry) => entry !== id)].slice(0, MAX_TELEMETRY_MODELS);
	if (
		telemetry?.models &&
		telemetry.models.length === next.length &&
		telemetry.models.every((entry, index) => entry === next[index])
	) {
		return telemetry;
	}
	return { ...(telemetry ?? {}), models: next };
}

function serializeTelemetrySummary(session: ManagedSession): string | null {
	const telemetry = stripTransientChatrooms(stripLiveRecent(session.telemetry));
	const contextUsage = session.contextUsage;
	if (!telemetry && !contextUsage) return null;
	const summary: PersistedTelemetrySummary = {
		...(telemetry ? { telemetry } : {}),
		...(contextUsage ? { contextUsage } : {}),
	};
	return JSON.stringify(summary);
}

function parseTelemetrySummary(raw: string | null | undefined): PersistedTelemetrySummary {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const rec = parsed as Record<string, unknown>;
		const telemetry =
			rec.telemetry && typeof rec.telemetry === "object" && !Array.isArray(rec.telemetry)
				? stripTransientChatrooms(stripLiveRecent(rec.telemetry as AgentTelemetrySnapshot))
				: undefined;
		const contextUsage =
			rec.contextUsage && typeof rec.contextUsage === "object" && !Array.isArray(rec.contextUsage)
				? (rec.contextUsage as AgentContextUsage)
				: undefined;
		return {
			...(telemetry ? { telemetry } : {}),
			...(contextUsage ? { contextUsage } : {}),
		};
	} catch {
		return {};
	}
}

export interface AgentQuestion {
	question: string;
	options: Array<{ label: string; detail?: string }>;
}

export interface AgentQuestionClose {
	answers?: string[];
	from?: string;
}

interface AskedQuestionState {
	requestId: string;
	questions: AgentQuestion[];
	payloadQuestions: AskUserQuestion[];
	answerSent?: { answers?: string[]; from: string };
}

/** Maps an `ask_user` UI response to one plain answer per payload question, in order. */
function askUserAnswerTexts(
	payloadQuestions: readonly AskUserQuestion[],
	answers: readonly AskUserAnswer[],
): string[] {
	const byId = new Map(answers.map((answer) => [answer.questionId, answer]));
	return payloadQuestions.map((question, index) => {
		const answer = byId.get(question.id) ?? answers[index];
		const other = answer?.otherText?.trim();
		if (other) return other;
		return (answer?.selected ?? [])
			.map((optionId) => question.options?.find((option) => option.id === optionId)?.label ?? optionId)
			.join(", ");
	});
}

interface ManagedSession {
	record: CatalogAgentRecord;
	/** RFC-013 sandbox switch cache (display + hibernated fast-path). */
	sandboxEnabled?: boolean;
	sandboxPendingOverride?: boolean | null;
	sandboxStatus?: import("@pika/protocol/protocol").AgentSandboxState;
	placed: Placement | undefined;
	pendingRequests: Map<string, PendingAgentUIRequest>;
	/** Bot-controlled Agents' `ask_user` requests, kept until the worker confirms the close. */
	askedQuestions: Map<string, AskedQuestionState>;
	attachments: Set<AgentPeer>;
	eventSeq: number;
	/** Latest live snapshots cached for late-attach replay; cleared on worker exit/hibernation/rotation/disposal. */
	latestProcessesState?: CachedSnapshotEvent;
	latestOrchestrationState?: CachedSnapshotEvent;
	/** Child/worker session ids currently active inside this session's live worker (from orchestration_state). */
	activeChildSessionIds?: Set<string>;
	/** Live child session ids pushed by the worker (includes hidden Arena candidates; cleared on exit/hibernation). */
	liveChildSessionIds?: Set<string>;
	exited?: { code: number | null; signal: string | null };
	/**
	 * A restart cut the agent off, and the owner has not acted on it yet: only what they write (`command`) or dismiss
	 * ends it. `record.runState` stays the true state, so another agent may wake this one; `#shownState` lays the
	 * interruption over it while it rests.
	 */
	interruptedByRestart?: InterruptedByRestart;
	contextUsage?: AgentContextUsage;
	telemetry?: AgentTelemetrySnapshot;
	workspaceRooms?: string[];
	sessionModes?: string[];
	availableCommands?: AgentSlashCommand[];
	initialLanguage?: string;
	worker?: LiveWorker;
	hydrating?: Promise<void>;
	evictPromise?: Promise<void>;
	prewarmPromoted?: boolean;
	cancelled?: boolean;
	servicePids: Set<number>;
	rememberedMessages: Map<string, RememberedMessageEntry>;
	inFlightMessages: Map<string, Promise<{ response: AgentCommandResponse; agent?: AgentInfo }>>;
	/** RFC-015 Cloud controller binding for a controlled `kind: "agent"` session. */
	cloud?: CloudAgentSessionBinding;
	/** Immutable bot epoch of the currently running turn (checked on live `bot_epoch_sync`). */
	runningTurnEpoch?: number;
	/** True while a Cloud-dispatched turn is in flight. */
	cloudTurnActive?: boolean;
	/** Whether the in-flight Cloud turn carries an Owner Hint (`humanHinted: true`). */
	cloudTurnHumanHinted?: boolean;
	/** Immutable per-op attribution of the in-flight turn (never the mutable session binding). */
	cloudTurnAdmissionId?: string;
	cloudTurnOpId?: string;
}

function normalizeAgentKind(kind: unknown): AgentKind {
	return kind === "conversation" ? "conversation" : "agent";
}

type SessionLinkResult = "rotated" | "unchanged" | "rejected";

const safeRealpath = (p: string): string => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};

const killChild = (child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void => {
	try {
		if (child.exitCode === null) child.kill(signal);
	} catch {
		/* already exited */
	}
};

/**
 * Graceful worker termination (RFC-013 Step 1): sends `shutdown` IPC / SIGTERM, waits up to
 * `timeoutMs` for a clean exit (flushing entries and disposing the runtime), then escalates to SIGKILL.
 */
const stopWorkerGracefully = (worker: LiveWorker, log?: (line: string) => void, timeoutMs = 3_000): Promise<void> =>
	new Promise<void>((resolve) => {
		const child = worker.child;
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve();
			return;
		}
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(termTimer);
			clearTimeout(killTimer);
			child.off("exit", finish);
			resolve();
		};
		child.once("exit", finish);
		try {
			if (child.connected) child.send({ type: "shutdown" });
		} catch {
			/* IPC closed */
		}
		const termTimer = setTimeout(() => {
			try {
				if (child.exitCode === null) child.kill("SIGTERM");
			} catch {
				/* gone */
			}
		}, Math.floor(timeoutMs / 2));
		const killTimer = setTimeout(() => {
			log?.(`worker pid ${worker.pid} did not exit within ${timeoutMs}ms; sending SIGKILL`);
			killChild(child, "SIGKILL");
			finish();
		}, timeoutMs);
		termTimer.unref?.();
		killTimer.unref?.();
	});

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const newId = (): string => `a${randomBytes(8).toString("hex")}`;

function readFileSyncSafe(path: string): string { try { return readFileSync(path, "utf8"); } catch { return "{}"; } }

function dirIdentityOf(dir: string): string | undefined {
	try {
		const stat = statSync(dir, { bigint: true });
		if (!stat.isDirectory()) return undefined;
		const real = realpathSync(dir);
		if (real !== dir) return undefined;
		return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
	} catch {
		return undefined;
	}
}
const defaultWorkerPath = (): string => join(dirname(fileURLToPath(import.meta.url)), "agent-host.ts");

function normalizeSessionIds(rootSessionId: string, sessionId: string, existing?: readonly string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (sid: unknown) => {
		if (typeof sid !== "string" || !sid || seen.has(sid)) return;
		seen.add(sid);
		out.push(sid);
	};
	add(rootSessionId);
	if (Array.isArray(existing)) {
		for (const sid of existing) add(sid);
	}
	add(sessionId);
	return out;
}

function walkFiles(dir: string, visit: (fullPath: string, name: string) => void): void {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkFiles(full, visit);
		else if (entry.isFile()) visit(full, entry.name);
	}
}

function isWorkerActive(worker: LiveWorker | undefined, allowEvicting = false): worker is LiveWorker {
	return Boolean(
		worker && !worker.hibernating && (allowEvicting || !worker.evicting) && !worker.stopping && !worker.deleting,
	);
}

export class AgentManager {
	readonly memoryBudget: MemoryBudget;
	#options: AgentManagerOptions;
	#fffHost: FffHost;
	#ownsFffHost: boolean;
	#db: DatabaseSync | undefined;
	#dbWriteProtectedReason: string | undefined;
	#stmtUpsertSession: StatementSync | undefined;
	#stmtDeleteSession: StatementSync | undefined;
	#stmtUpsertIndex: StatementSync | undefined;
	#stmtDeleteIndex: StatementSync | undefined;
	#stmtUpsertLineage: StatementSync | undefined;
	#stmtSelectLineageByParent: StatementSync | undefined;
	#stmtDeleteLineageBySession: StatementSync | undefined;
	#dirtySessions = new Set<string>();
	/** Marked while loading and not yet on the disk (`#saveCutOffs`). */
	readonly #unsavedCutOffs: ManagedSession[] = [];
	#deletedSessions = new Set<string>();
	#dirtyIndex = new Set<string>();
	#deletedIndex = new Set<string>();
	#dirtyLineage: Array<{ parentId: string; childId: string; childFile?: string }> = [];
	#deletedLineageSids = new Set<string>();
	#lineageScannedFiles = new Map<
		string,
		{
			mtimeNs: bigint;
			ctimeNs: bigint;
			ino: bigint;
			size: bigint;
			headerId?: string;
			parentSession?: string;
			links: Array<{ childId: string; childFile?: string }>;
		}
	>();
	#lineageDiskScanCount = 0;
	#catalogFlushTimer: NodeJS.Timeout | undefined;
	#sessions = new Map<string, ManagedSession>();
	#bySessionId = new Map<string, ManagedSession>();
	#sessionIndex = new Map<string, SessionIndexEntry>();
	#inFlightSpawnsByAgentId = new Map<string, { messageId?: string; promise: Promise<Results["agent.spawn"]> }>();
	#inFlightSpawnsByMessageId = new Map<
		string,
		{ agentId: string; kind: "agent"; promise: Promise<Results["agent.spawn"]> }
	>();
	#hydrationQueue: QueuedHydration[] = [];
	#browserLeases = new Map<string, unknown>();
	#desktopLease: unknown = undefined;
	#totalRawSdkDeltas = 0;
	#totalCoalescedWsFrames = 0;
	#drainWaiters: (() => void)[] = [];
	#disposed = false;
	#projectRefreshEpoch = new Map<string, number>();
	#runCompletionWaiters = new Map<
		string,
		Set<{
			onRunning: () => void;
			onIdle: () => void;
			onFail: (outcome: { ok: false; error?: string; aborted?: boolean }) => void;
		}>
	>();

	constructor(options: AgentManagerOptions) {
		this.#options = options;
		this.memoryBudget = options.memoryBudget ?? new MemoryBudget({ memoryProvider: options.memoryProvider });
		this.#ownsFffHost = !options.fffHost;
		this.#fffHost = options.fffHost ?? new FffHost({ log: options.log });
		if (this.memoryBudget.usesDefaultProvider && (process.platform === "darwin" || process.platform === "linux")) {
			triggerAsyncAvailMemRefresh();
		}
		this.#loadCatalog();
	}

	#countSessions(pred: (s: ManagedSession) => boolean): number {
		let n = 0;
		for (const s of this.#sessions.values()) if (pred(s)) n++;
		return n;
	}

	get count(): number {
		return this.#sessions.size;
	}
	get liveCount(): number {
		return this.#countSessions((s) => Boolean(s.worker));
	}
	get hydratingCount(): number {
		return this.#countSessions((s) => Boolean(s.hydrating));
	}
	get queuedCount(): number {
		return this.#hydrationQueue.length;
	}
	get maxHostWorkers(): number {
		return this.#options.maxHostWorkers ?? LIMITS.maxHostWorkers;
	}
	get maxCatalogAgents(): number {
		return this.#options.maxCatalogAgents ?? LIMITS.maxCatalogAgents;
	}

	#faceProjectScope(record: Pick<CatalogAgentRecord, "projectId" | "projectKey" | "realCwd">): string {
		if (typeof record.projectId === "string" && record.projectId.length > 0) return `p:${record.projectId}`;
		if (record.projectKey) return `k:${record.projectKey}`;
		return `c:${record.realCwd}`;
	}

	/** Least-used avatar face slot (`0..24`) among top-level agents of the same project. */
	#assignFace(record: CatalogAgentRecord): number | undefined {
		if (normalizeAgentKind(record.kind) !== "agent") return undefined;
		const scope = this.#faceProjectScope(record);
		const counts = new Array<number>(25).fill(0);
		for (const session of this.#sessions.values()) {
			const existing = session.record;
			if (normalizeAgentKind(existing.kind) !== "agent") continue;
			if (existing.face === undefined) continue;
			if (this.#faceProjectScope(existing) !== scope) continue;
			counts[existing.face] = (counts[existing.face] ?? 0) + 1;
		}
		let best = 0;
		for (let slot = 1; slot < 25; slot++) if ((counts[slot] ?? 0) < (counts[best] ?? 0)) best = slot;
		return best;
	}

	#makeSession(record: CatalogAgentRecord, placed: Placement | undefined): ManagedSession {
		return {
			record,
			placed,
			pendingRequests: new Map(),
			askedQuestions: new Map(),
			attachments: new Set(),
			eventSeq: 0,
			servicePids: new Set(),
			rememberedMessages: new Map(),
			inFlightMessages: new Map(),
		};
	}

	#rememberMessage(session: ManagedSession, entry: RememberedMessageEntry): void {
		if (session.rememberedMessages.has(entry.id)) {
			session.rememberedMessages.delete(entry.id);
		}
		session.rememberedMessages.set(entry.id, entry);
		while (session.rememberedMessages.size > MAX_REMEMBERED_MESSAGE_IDS) {
			const oldest = session.rememberedMessages.keys().next().value;
			if (oldest === undefined) break;
			session.rememberedMessages.delete(oldest);
		}
	}

	#commandReply(session: ManagedSession, response: AgentCommandResponse): { response: AgentCommandResponse; agent?: AgentInfo } {
		const responseBytes = utf8Length(JSON.stringify(response));
		const maxAgentBytes = Math.max(2_048, MAX_AGENT_REPLY_WIRE_BYTES - REPLY_WRAPPER_OVERHEAD_BYTES - responseBytes - 64);
		return { response, agent: compactAgentInfo(this.#info(session), maxAgentBytes) };
	}

	#spawnReplayResult(
		peer: AgentPeer | undefined,
		session: ManagedSession,
		entry: RememberedMessageEntry,
		params: { autoAttach?: boolean; clientNonce?: string },
	): Results["agent.spawn"] {
		const attached = Boolean(params.autoAttach && peer);
		if (attached && peer) session.attachments.add(peer);
		const clientNonce = entry.spawn?.clientNonce ?? params.clientNonce;
		return {
			agent: this.#info(session),
			...(clientNonce ? { clientNonce } : {}),
			...(attached || entry.spawn?.attached ? { attached: true } : {}),
			promptAccepted: true,
			...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
		};
	}

	#joinExistingSpawn(
		peer: AgentPeer | undefined,
		scope: { kind: "agent" },
		params: { agentId?: string; autoAttach?: boolean; clientNonce?: string; initialPrompt?: AgentInitialPrompt },
	): Promise<Results["agent.spawn"]> | undefined {
		const messageId = params.initialPrompt?.messageId;
		const requestedAgentId = params.agentId;
		const matchesScope = (kind: AgentKind): boolean => kind === scope.kind;

		if (messageId) {
			const inFlightByMsg = this.#inFlightSpawnsByMessageId.get(messageId);
			if (inFlightByMsg) {
				if (
					(requestedAgentId && requestedAgentId !== inFlightByMsg.agentId) ||
					!matchesScope(inFlightByMsg.kind)
				) {
					throw new NodeError("conflict", `messageId ${messageId} conflicts with in-flight spawn`);
				}
				return inFlightByMsg.promise.then((result) => {
					const session = this.#sessions.get(result.agent.agentId);
					if (session && params.autoAttach && peer) {
						session.attachments.add(peer);
						return { ...result, agent: this.#info(session), attached: true };
					}
					return session ? { ...result, agent: this.#info(session) } : result;
				});
			}
		}

		if (requestedAgentId) {
			if (this.#inFlightSpawnsByAgentId.has(requestedAgentId)) {
				throw new NodeError("conflict", `agent ${requestedAgentId} already exists`);
			}
			const existing = this.#sessions.get(requestedAgentId);
			if (existing) {
				if (messageId && matchesScope(normalizeAgentKind(existing.record.kind))) {
					const remembered = existing.rememberedMessages.get(messageId);
					if (remembered?.spawn) {
						return Promise.resolve(this.#spawnReplayResult(peer, existing, remembered, params));
					}
				}
				throw new NodeError("conflict", `agent ${requestedAgentId} already exists`);
			}
		}

		if (messageId) {
			for (const existing of this.#sessions.values()) {
				const remembered = existing.rememberedMessages.get(messageId);
				if (!remembered?.spawn) continue;
				if (
					(requestedAgentId && requestedAgentId !== existing.record.agentId) ||
					!matchesScope(normalizeAgentKind(existing.record.kind))
				) {
					throw new NodeError("conflict", `messageId ${messageId} already belongs to another agent`);
				}
				return Promise.resolve(this.#spawnReplayResult(peer, existing, remembered, params));
			}
		}

		return undefined;
	}

	async #runReservedSpawn(
		resolvedAgentId: string,
		scope: { kind: "agent" },
		messageId: string | undefined,
		run: () => Promise<Results["agent.spawn"]>,
	): Promise<Results["agent.spawn"]> {
		let promise!: Promise<Results["agent.spawn"]>;
		promise = (async () => {
			try {
				return await run();
			} finally {
				const byAgent = this.#inFlightSpawnsByAgentId.get(resolvedAgentId);
				if (byAgent?.promise === promise) this.#inFlightSpawnsByAgentId.delete(resolvedAgentId);
				if (messageId) {
					const byMsg = this.#inFlightSpawnsByMessageId.get(messageId);
					if (byMsg?.promise === promise) this.#inFlightSpawnsByMessageId.delete(messageId);
				}
			}
		})();
		this.#inFlightSpawnsByAgentId.set(resolvedAgentId, { ...(messageId ? { messageId } : {}), promise });
		if (messageId) {
			this.#inFlightSpawnsByMessageId.set(messageId, {
				agentId: resolvedAgentId,
				kind: scope.kind,
				promise,
			});
		}
		return await promise;
	}

	#broadcastStatus(session: ManagedSession, availableCommands?: AgentSlashCommand[]): void {
		const commandsBytes =
			availableCommands !== undefined ? utf8Length(JSON.stringify(availableCommands)) + 32 : 0;
		let commands = availableCommands;
		let maxAgentBytes = MAX_AGENT_EVENT_WIRE_BYTES - 128 - commandsBytes;
		if (maxAgentBytes < 4_096 && commands !== undefined) {
			commands = undefined;
			maxAgentBytes = MAX_AGENT_EVENT_WIRE_BYTES - 128;
		}
		const info = compactAgentInfo(this.#info(session), Math.max(2_048, maxAgentBytes));
		this.#options.broadcast({
			type: "agent.status",
			agent: info,
			...(commands !== undefined ? { availableCommands: commands } : {}),
		});
	}

	#setIndexEntry(sid: string, agentId: string, kind: AgentKind, sessionFile?: string, markDirty = true): void {
		const prev = this.#sessionIndex.get(sid);
		const file = sessionFile || prev?.sessionFile;
		if (prev && prev.agentId === agentId && prev.kind === kind && prev.sessionFile === file) {
			return;
		}
		this.#sessionIndex.set(sid, { agentId, kind, ...(file ? { sessionFile: file } : {}) });
		if (markDirty) {
			this.#deletedIndex.delete(sid);
			this.#dirtyIndex.add(sid);
		}
	}

	#markSessionDirty(agentId: string): void {
		this.#deletedSessions.delete(agentId);
		this.#dirtySessions.add(agentId);
	}

	get lineageDiskScanCount(): number {
		return this.#lineageDiskScanCount;
	}

	#markSessionDeleted(agentId: string): void {
		this.#dirtySessions.delete(agentId);
		this.#deletedSessions.add(agentId);
	}

	#markIndexDeleted(sid: string): void {
		this.#dirtyIndex.delete(sid);
		this.#deletedIndex.add(sid);
	}

	#markLineageEdge(parentId: string, childId: string, childFile?: string): void {
		if (!parentId || !childId || parentId === childId) return;
		this.#dirtyLineage.push(childFile ? { parentId, childId, childFile } : { parentId, childId });
	}

	#clearPreparedStatements(): void {
		this.#stmtUpsertSession = undefined;
		this.#stmtDeleteSession = undefined;
		this.#stmtUpsertIndex = undefined;
		this.#stmtDeleteIndex = undefined;
		this.#stmtUpsertLineage = undefined;
		this.#stmtSelectLineageByParent = undefined;
		this.#stmtDeleteLineageBySession = undefined;
	}

	#ensureStatements(db: DatabaseSync): void {
		if (this.#stmtUpsertSession) return;
		this.#stmtUpsertSession = db.prepare(`
			INSERT INTO sessions (
				agent_id, session_id, root_session_id, session_ids_json, kind, cwd, real_cwd, name,
				archived, pinned, generation, leaf_id, provider, model, thinking, service_tier,
				context_window, session_file, workspace_id, project_id, project_id_explicit, project_key, project_name, project_root,
				conversation_tools_json, bot_id, bot_permission_mode, bot_trigger_kind, bot_tools_json,
				run_state, telemetry_summary_json, activity_json, message_ids_json, completed_turn, sandbox_enabled, sandbox_pending_override, face, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(agent_id) DO UPDATE SET
				session_id = excluded.session_id,
				root_session_id = excluded.root_session_id,
				session_ids_json = excluded.session_ids_json,
				kind = excluded.kind,
				cwd = excluded.cwd,
				real_cwd = excluded.real_cwd,
				name = excluded.name,
				archived = excluded.archived,
				pinned = excluded.pinned,
				generation = excluded.generation,
				leaf_id = excluded.leaf_id,
				provider = excluded.provider,
				model = excluded.model,
				thinking = excluded.thinking,
				service_tier = excluded.service_tier,
				context_window = excluded.context_window,
				session_file = excluded.session_file,
				workspace_id = excluded.workspace_id,
				project_id = excluded.project_id,
				project_id_explicit = excluded.project_id_explicit,
				project_key = excluded.project_key,
				project_name = excluded.project_name,
				project_root = excluded.project_root,
				conversation_tools_json = excluded.conversation_tools_json,
				bot_id = excluded.bot_id,
				bot_permission_mode = excluded.bot_permission_mode,
				bot_trigger_kind = excluded.bot_trigger_kind,
				bot_tools_json = excluded.bot_tools_json,
				run_state = excluded.run_state,
				telemetry_summary_json = excluded.telemetry_summary_json,
				activity_json = excluded.activity_json,
				message_ids_json = excluded.message_ids_json,
				completed_turn = excluded.completed_turn,
				sandbox_enabled = excluded.sandbox_enabled,
				sandbox_pending_override = excluded.sandbox_pending_override,
				face = excluded.face,
				created_at = excluded.created_at,
				updated_at = excluded.updated_at
		`);
		this.#stmtDeleteSession = db.prepare("DELETE FROM sessions WHERE agent_id = ?");
		this.#stmtUpsertIndex = db.prepare(`
			INSERT INTO session_index (session_id, agent_id, kind, session_file)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET
				agent_id = excluded.agent_id,
				kind = excluded.kind,
				session_file = COALESCE(excluded.session_file, session_index.session_file)
		`);
		this.#stmtDeleteIndex = db.prepare("DELETE FROM session_index WHERE session_id = ?");
		this.#stmtUpsertLineage = db.prepare(`
			INSERT INTO session_lineage (parent_session_id, child_session_id, child_file)
			VALUES (?, ?, ?)
			ON CONFLICT(parent_session_id, child_session_id) DO UPDATE SET
				child_file = COALESCE(excluded.child_file, session_lineage.child_file)
		`);
		this.#stmtSelectLineageByParent = db.prepare(
			"SELECT child_session_id, child_file FROM session_lineage WHERE parent_session_id = ?",
		);
		this.#stmtDeleteLineageBySession = db.prepare(
			"DELETE FROM session_lineage WHERE parent_session_id = ? OR child_session_id = ?",
		);
	}

	#resolveSessionBySid(sessionId: string): ManagedSession | undefined {
		const indexed = this.#sessionIndex.get(sessionId);
		return (indexed ? this.#sessions.get(indexed.agentId) : undefined) ?? this.#bySessionId.get(sessionId);
	}

	setRelayBridge(bridge: RelayWorkerBridge | undefined): void {
		this.#options.relayBridge = bridge;
	}

	setIngestBridge(bridge: DaemonIngestIpcBridge | undefined): void {
		this.#options.ingestBridge = bridge;
	}

	#nodeId(): string {
		const id = this.#options.nodeId?.();
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : "local";
	}

	/** Builds the wave-2 sandbox host config for a core `kind: "agent"` worker (RFC-013 §8/Step 3). */
	#sandboxHostConfig(session: ManagedSession, cfg: Config): import("@pika/agent-modules/host-context").RuntimeHostSandboxConfig {
		const paths = this.#options.paths;
		const userHome = this.#options.userHome ?? homedir();
		const deniedRoots = [safeRealpath(paths.home), safeRealpath(join(userHome, ".pi", "agent"))];
		const effective = effectiveSandboxConfig(cfg, paths.agentDir);
		const cloud = session.cloud;
		const execFloor = cloud?.execFloor;
		let verifiedAllocation: import("@pika/agent-modules/host-context").RuntimeHostSandboxConfig["verifiedAllocation"];
		if (cloud?.allocationId) {
			try {
				const db = this.#openDb(false);
				const row = db?.prepare("SELECT canonical_dest, dir_identity, kind FROM node_allocations WHERE allocation_id = ? AND status = 'active'").get(cloud.allocationId) as { canonical_dest?: string; dir_identity?: string; kind?: string } | undefined;
				if (row?.canonical_dest && row.dir_identity) {
					const current = dirIdentityOf(row.canonical_dest);
					if (current && current === row.dir_identity) {
						const kind = row.kind === "agent_scratch" ? "agent_scratch" : row.kind === "worktree" ? "worktree" : undefined;
						if (kind) {
							const tmpDir = join(paths.home, "agent-tmp", session.record.agentId);
							const tmpIdentity = dirIdentityOf(tmpDir);
							verifiedAllocation = { allocationId: cloud.allocationId, kind, canonicalDest: row.canonical_dest, dirIdentity: row.dir_identity, ...(tmpIdentity ? { sessionTmpDir: tmpDir, sessionTmpIdentity: tmpIdentity } : {}) };
						}
					}
				}
			} catch { /* no allocation: ordinary layout under execFloor */ }
		}
		if (!verifiedAllocation && execFloor === "propose-only") {
			const scratchDir = join(paths.home, "agent-scratch", session.record.agentId);
			const dirIdentity = dirIdentityOf(scratchDir);
			const tmpDir = join(paths.home, "agent-tmp", session.record.agentId);
			const tmpIdentity = dirIdentityOf(tmpDir);
			if (dirIdentity) {
				verifiedAllocation = { allocationId: `local:${session.record.agentId}`, kind: "agent_scratch", canonicalDest: scratchDir, dirIdentity, ...(tmpIdentity ? { sessionTmpDir: tmpDir, sessionTmpIdentity: tmpIdentity } : {}) };
			}
		}
		const lockedByExecFloor = execFloor === "read-only" || execFloor === "propose-only";
		const configDefaultEnabled =
			effective.source === "config.json"
				? effective.enabled
				: typeof cfg.sandbox?.enabled === "boolean"
					? cfg.sandbox.enabled
					: undefined;
		return {
			...(configDefaultEnabled !== undefined ? { nodeDefaultEnabled: configDefaultEnabled } : {}),
			...(effective.error ? { configError: effective.error } : {}),
			deniedRoots,
			...(execFloor ? { execFloor } : {}),
			...(verifiedAllocation ? { verifiedAllocation } : {}),
			...(!lockedByExecFloor && session.sandboxPendingOverride !== null && session.sandboxPendingOverride !== undefined
				? { pendingSessionOverride: session.sandboxPendingOverride }
				: {}),
		};
	}

	#readDaemonSandboxGrants(session: ManagedSession): { projectGrants: Array<{path:string;kind:string}>; sessionGrants: Array<{path:string;kind:string}>; legacyPaths: string[] } {
		const grantsFile = join(session.record.realCwd, ".pi", "scratch", "sandbox-grants.json");
		const policyFile = join(session.record.realCwd, ".pi", "scratch", "policy.json");
		let projectGrants: Array<{path:string;kind:string}> = [];
		try {
			const raw = JSON.parse(readFileSyncSafe(grantsFile)) as { grants?: unknown };
			if (Array.isArray(raw.grants)) {
				projectGrants = raw.grants.filter((g): g is {path:string;kind:string} => !!g && typeof (g as {path?:unknown}).path === "string" && typeof (g as {kind?:unknown}).kind === "string").slice(0,64).map(g=>({path:g.path,kind:g.kind}));
			}
		} catch { /* absent */ }
		let legacyPaths: string[] = [];
		try {
			const raw = JSON.parse(readFileSyncSafe(policyFile)) as { allowedPaths?: unknown };
			if (Array.isArray(raw.allowedPaths)) legacyPaths = raw.allowedPaths.filter((x): x is string => typeof x === "string").slice(0,64);
		} catch { /* absent */ }
		return { projectGrants, sessionGrants: [], legacyPaths };
	}

	#sandboxStateFor(session: ManagedSession): import("@pika/protocol/protocol").AgentSandboxState | undefined {
		if (normalizeAgentKind(session.record.kind) !== "agent") return undefined;
		const floor = session.cloud?.execFloor;
		const locked = floor === "read-only" || floor === "propose-only";
		const backend: import("@pika/protocol/protocol").AgentSandboxState["backend"] =
			process.platform === "darwin" ? "seatbelt" : process.platform === "linux" ? "bubblewrap" : "unsupported";
		if (locked) {
			return { enabled: true, source: "exec_floor", backend, locked: true };
		}
		if (session.sandboxStatus) return session.sandboxStatus;
		const cfg = this.#options.config();
		const effective = effectiveSandboxConfig(cfg, this.#options.paths.agentDir);
		if (effective.error) {
			return {
				enabled: true,
				source: effective.overrideFilePresent ? "sandbox_json" : "config",
				backend,
				blocked: true,
				reason: effective.error,
			};
		}
		if (session.sandboxEnabled !== undefined) {
			return { enabled: session.sandboxEnabled, source: "user", backend };
		}
		return {
			enabled: effective.enabled,
			source:
				effective.source === "config.json"
					? "config"
					: effective.source === "sandbox.json"
						? "sandbox_json"
						: "default",
			backend,
		};
	}

	#applyWorkerSandbox(session: ManagedSession, raw: WorkerSandboxSnapshot): boolean {
		const state: import("@pika/protocol/protocol").AgentSandboxState = {
			enabled: raw.enabled,
			source: raw.source,
			backend: raw.backend,
			...(raw.locked ? { locked: true } : {}),
			...(raw.blocked ? { blocked: true } : {}),
			...(raw.reason ? { reason: raw.reason } : {}),
		};
		session.sandboxStatus = state;
		let persistedChanged = false;
		const isSessionOverride = raw.source === "user" || raw.source === "fork";
		if (isSessionOverride) {
			if (session.sandboxEnabled !== raw.enabled) {
				session.sandboxEnabled = raw.enabled;
				persistedChanged = true;
			}
			if (raw.persistedOnDisk) {
				if (session.sandboxPendingOverride !== null && session.sandboxPendingOverride !== undefined) {
					session.sandboxPendingOverride = null;
					persistedChanged = true;
				}
			} else if (session.sandboxPendingOverride !== raw.enabled) {
				// Pi flushes brand-new session JSONL files lazily on the first message;
				// keep `sandboxPendingOverride` synchronized until the JSONL file exists on disk.
				session.sandboxPendingOverride = raw.enabled;
				persistedChanged = true;
			}
		} else if (raw.committedPendingOverride && session.sandboxPendingOverride !== null && session.sandboxPendingOverride !== undefined) {
			session.sandboxPendingOverride = null;
			persistedChanged = true;
		}
		return persistedChanged;
	}

	sessionIndexSnapshot(): Record<string, SessionIndexEntry> {
		const out: Record<string, SessionIndexEntry> = {};
		for (const [sid, entry] of this.#sessionIndex.entries()) {
			out[sid] = { ...entry };
		}
		return out;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Catalog persistence (`$PIKA_NODE_HOME/node.sqlite`: `sessions` & `session_index` tables)

	#openDb(create: boolean): DatabaseSync | undefined {
		if (this.#dbWriteProtectedReason) return undefined;
		if (this.#db) return this.#db;
		if (!create && !existsSync(this.#options.paths.db)) return undefined;
		try {
			this.#db = openNodeDb(this.#options.paths.db);
			return this.#db;
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			if (msg.includes("unsupported node.sqlite schema version")) {
				this.#dbWriteProtectedReason = msg;
				this.#options.log(`refusing to load or overwrite ${this.#options.paths.db}: ${msg}; restore a v1 backup or upgrade pika-node`);
			} else {
				this.#options.log(`failed to open ${this.#options.paths.db}: ${msg}`);
			}
			return undefined;
		}
	}

	#loadCatalog(): void {
		const db = this.#openDb(false);
		if (!db) return;

		interface IndexRow {
			session_id: string;
			agent_id: string;
			kind: string;
			session_file: string | null;
		}
		for (const row of db.prepare("SELECT session_id, agent_id, kind, session_file FROM session_index").all() as unknown as IndexRow[]) {
			if (!row.session_id || !row.agent_id || (row.kind !== "agent" && row.kind !== "conversation")) continue;
			this.#sessionIndex.set(row.session_id, {
				agentId: row.agent_id,
				kind: row.kind,
				...(row.session_file ? { sessionFile: row.session_file } : {}),
			});
		}

		interface SessionRow {
			agent_id: string;
			session_id: string;
			root_session_id: string;
			session_ids_json: string;
			kind: string;
			cwd: string;
			real_cwd: string;
			name: string | null;
			archived: number;
			pinned: number;
			generation: number;
			leaf_id: string | null;
			provider: string | null;
			model: string | null;
			thinking: string | null;
			service_tier: string | null;
			context_window: number | null;
			session_file: string | null;
			workspace_id: string | null;
			project_id?: string | null;
			project_id_explicit?: number | null;
			project_key: string | null;
			project_name: string | null;
			project_root: string | null;
			conversation_tools_json: string | null;
			bot_id: string | null;
			bot_permission_mode: string | null;
			bot_trigger_kind: string | null;
			bot_tools_json: string | null;
			run_state: string;
			telemetry_summary_json: string | null;
			activity_json: string | null;
			message_ids_json: string | null;
			completed_turn: number;
			sandbox_enabled?: number | null;
			sandbox_pending_override?: number | null;
			face?: number | null;
			created_at: number;
			updated_at: number;
		}

		// Load only `kind = 'agent'` sessions, cleanly skipping legacy v1 'conversation' and 'bot' rows.
		const rows = db
			.prepare(
				`SELECT * FROM sessions
				 WHERE kind = 'agent'
				 ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
			)
			.all(this.maxCatalogAgents) as unknown as SessionRow[];
		for (const row of rows) {
			if (!row.agent_id || !row.session_id || !row.cwd) continue;
			if (row.kind !== "agent") continue;
			if (this.#sessions.size >= this.maxCatalogAgents) continue;
			const resolvedKind: AgentKind = "agent";
			const rootSessionId = row.root_session_id || row.session_id;
			let parsedSids: string[] | undefined;
			try {
				const rawSids = JSON.parse(row.session_ids_json) as unknown;
				if (Array.isArray(rawSids)) parsedSids = rawSids.filter((x): x is string => typeof x === "string");
			} catch {
				/* fallback */
			}
			const sessionIds = normalizeSessionIds(rootSessionId, row.session_id, parsedSids);
			const resolvedName = normalizeAgentSessionName(row.name ?? undefined);

			const persistedProjectId: string | null | undefined =
				typeof row.project_id === "string" && isProjectId(row.project_id)
					? row.project_id
					: row.project_id_explicit === 1
						? null
						: undefined;

			const normalized: CatalogAgentRecord = {
				agentId: row.agent_id,
				sessionId: row.session_id,
				rootSessionId,
				sessionIds,
				kind: resolvedKind,
				cwd: row.cwd,
				realCwd: row.real_cwd || row.cwd,
				...(resolvedName ? { name: resolvedName } : {}),
				archived: row.archived === 1,
				pinned: row.pinned === 1,
				...(typeof row.face === "number" && Number.isInteger(row.face) && row.face >= 0 && row.face <= 24 ? { face: row.face } : {}),
				generation: typeof row.generation === "number" ? row.generation : 1,
				leafId: row.leaf_id ?? null,
				completedTurn: row.completed_turn,
				...(row.provider ? { provider: row.provider } : {}),
				...(row.model ? { model: row.model } : {}),
				...(row.thinking ? { thinking: row.thinking } : {}),
				...(isServiceTier(row.service_tier) ? { serviceTier: row.service_tier } : {}),
				...(typeof row.context_window === "number" && Number.isFinite(row.context_window) && row.context_window > 0
					? { contextWindow: Math.round(row.context_window) }
					: {}),
				...(row.session_file ? { sessionFile: row.session_file } : {}),
				...(persistedProjectId !== undefined ? { projectId: persistedProjectId } : {}),
				...(row.project_key ? { projectKey: row.project_key } : {}),
				...(row.project_name ? { projectName: row.project_name } : {}),
				...(row.project_root ? { projectRoot: row.project_root } : {}),
				...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
				createdAt: typeof row.created_at === "number" ? row.created_at : Date.now(),
				updatedAt: typeof row.updated_at === "number" ? row.updated_at : Date.now(),
				// No workers survive a daemon restart. What was cut off is told apart from what had finished below.
				runState: row.run_state === "interrupted" ? "interrupted" : "hibernated",
			};

			const session = this.#makeSession(normalized, this.#options.place(normalized.realCwd));
			// P0 (Astra 6.3): restore durable Cloud controller bounds BEFORE any hydration so a
			// restarted daemon never wakes a Cloud-controlled session unbounded.
			try {
				const controller = readAgentController(db, normalized.sessionId, normalized.agentId);
				// P1-2: restore ONLY attached rows. Detached Take-over rows keep an empty
				// allowlist for audit/history; binding them would deny-all owner tools.
				if (controller && controller.controller_actor !== "actor:human:owner") {
					let allowedTools: string[] = [];
					let allowedMemoryScopes: string[] = [];
					try { allowedTools = JSON.parse(controller.allowed_tools_json) as string[]; } catch { /* keep [] */ }
					try { allowedMemoryScopes = JSON.parse(controller.allowed_memory_scopes_json) as string[]; } catch { /* keep [] */ }
					session.cloud = {
						pairingId: "",
						pairingGen: controller.pairing_gen,
						sessionId: controller.session_id,
						agentId: controller.agent_id,
						controllerActor: controller.controller_actor,
						...(controller.bot_id ? { botId: controller.bot_id } : {}),
						...(controller.conversation_id ? { conversationId: controller.conversation_id } : {}),
						controllerGeneration: controller.controller_generation,
						...(controller.bot_epoch !== null ? { botEpoch: controller.bot_epoch } : {}),
						trustClass: controller.trust_class,
						projectId: controller.project_id,
						execFloor: controller.exec_floor,
						...(controller.allocation_id ? { allocationId: controller.allocation_id } : {}),
						allowedTools,
						allowedMemoryScopes,
						...(controller.max_turns !== null ? { maxTurns: controller.max_turns } : {}),
					};
				}
			} catch {
				/* v1 catalog without v2 tables: no Cloud binding to restore */
			}
			session.sandboxEnabled = row.sandbox_enabled === null || row.sandbox_enabled === undefined ? undefined : row.sandbox_enabled === 1;
			session.sandboxPendingOverride = row.sandbox_pending_override === null || row.sandbox_pending_override === undefined ? null : row.sandbox_pending_override === 1;
			session.rememberedMessages = parseRememberedMessages(row.message_ids_json);
			const summary = parseTelemetrySummary(row.telemetry_summary_json);
			if (summary.telemetry) session.telemetry = summary.telemetry;
			if (summary.contextUsage) session.contextUsage = summary.contextUsage;
			let activity: StoredActivity | undefined;
			try {
				activity = parseStoredActivity(row.activity_json, normalized.generation);
			} catch (error) {
				this.#options.log(`unreadable activity_json of ${normalized.agentId}: ${errMsg(error)}`);
			}
			if (activity?.failedTurn) session.record.failedTurn = activity.failedTurn;
			if (CUT_OFF_STATES.has(row.run_state) || activity?.background) {
				// The daemon had no time to say it: a crash, a power cut, a SIGKILL. The last thing written is the last sign of life.
				const written = normalized.sessionFile && existsSync(normalized.sessionFile) ? Math.round(statSync(normalized.sessionFile).mtimeMs) : 0;
				const at = Math.min(Date.now(), Math.max(normalized.updatedAt, written));
				this.#markCutOff(session, row.run_state, activity?.waiting, at);
				this.#unsavedCutOffs.push(session);
			} else if (activity?.interrupted) {
				session.interruptedByRestart = activity.interrupted;
				session.record.runState = "hibernated";
			}

			this.#sessions.set(normalized.agentId, session);
			for (const sid of sessionIds) {
				this.#bySessionId.set(sid, session);
				this.#setIndexEntry(sid, normalized.agentId, resolvedKind, sid === normalized.sessionId ? normalized.sessionFile : undefined, false);
			}
		}

		this.#nameRestart(this.#unsavedCutOffs);

		// Re-link any sessionIndex entries pointing to loaded sessions
		for (const [sid, entry] of this.#sessionIndex.entries()) {
			const session = this.#sessions.get(entry.agentId);
			if (session && !this.#bySessionId.has(sid)) {
				this.#bySessionId.set(sid, session);
			}
		}
	}

	#upsertSessionRow(session: ManagedSession): void {
		const r = session.record;
		const kind = normalizeAgentKind(r.kind);
		const sessionIds = normalizeSessionIds(r.rootSessionId, r.sessionId, r.sessionIds);
		r.sessionIds = sessionIds;
		this.#stmtUpsertSession!.run(
			r.agentId,
			r.sessionId,
			r.rootSessionId,
			JSON.stringify(sessionIds),
			kind,
			r.cwd,
			r.realCwd,
			r.name ?? null,
			r.archived ? 1 : 0,
			r.pinned ? 1 : 0,
			r.generation,
			r.leafId ?? null,
			r.provider ?? null,
			r.model ?? null,
			r.thinking ?? null,
			r.serviceTier ?? null,
			r.contextWindow ?? null,
			r.sessionFile ?? null,
			kind === "agent" ? (r.workspaceId ?? null) : null,
			kind === "agent" && typeof r.projectId === "string" && r.projectId.length > 0 ? r.projectId : null,
			kind === "agent" && r.projectId !== undefined ? 1 : null,
			kind === "agent" ? (r.projectKey ?? null) : null,
			kind === "agent" ? (r.projectName ?? null) : null,
			kind === "agent" ? (r.projectRoot ?? null) : null,
			null,
			null,
			null,
			null,
			null,
			this.#shownState(session),
			serializeTelemetrySummary(session),
			this.#serializeActivity(session),
			serializeRememberedMessages(session.rememberedMessages),
			r.completedTurn ?? 0,
			kind === "agent" ? (session.sandboxEnabled === undefined ? null : session.sandboxEnabled ? 1 : 0) : null,
			kind === "agent" ? (session.sandboxPendingOverride === null || session.sandboxPendingOverride === undefined ? null : session.sandboxPendingOverride ? 1 : 0) : null,
			kind === "agent" && r.face !== undefined ? r.face : null,
			r.createdAt,
			r.updatedAt,
		);
	}

	/** Kept with every write, so that also a daemon that is killed can say afterwards what it cut off. */
	#serializeActivity(session: ManagedSession): string | null {
		const { generation } = session.record;
		const request = session.pendingRequests.values().next().value;
		const activity: StoredActivity = {
			generation,
			...(request ? { waiting: waitingLine(request) } : {}),
			...(!this.#disposed && session.worker && session.worker.activeDescendants > 0 ? { background: true } : {}),
			...(session.interruptedByRestart ? { interrupted: session.interruptedByRestart } : {}),
			...(session.record.failedTurn ? { failedTurn: session.record.failedTurn } : {}),
		};
		return Object.keys(activity).length > 1 ? JSON.stringify(activity) : null;
	}

	/**
	 * Marks a session that worked or waited for the owner as cut off by the end of the daemon. A run of a bot is left
	 * out: its own record (`bot_runs`) tells how it ended.
	 */
	#markCutOff(session: ManagedSession, runState: string, waiting: string | undefined, at: number): void {
		const doing = this.#describeCutOff(session, runState, waiting);
		session.interruptedByRestart = { at, ...(doing ? { doing } : {}) };
		session.pendingRequests.clear();
		this.#closeAskedQuestions(session);
		session.record.runState = "hibernated";
		session.record.updatedAt = at;
	}

	/** Tells the agents that one restart cut off apart from those of another, and how many they are: the owner gets one alert. */
	#nameRestart(sessions: readonly ManagedSession[]): void {
		const restart = { id: newId(), agents: Math.max(1, sessions.filter((session) => !session.record.archived).length) };
		for (const session of sessions) session.interruptedByRestart = { ...session.interruptedByRestart!, restart };
	}

	/**
	 * Loading does not write: a second daemon that finds the first one alive has loaded, too, and must leave its rows
	 * alone. Whoever is asked for the agents serves the node, and what it tells must be the same after the next start.
	 */
	#saveCutOffs(): void {
		if (this.#unsavedCutOffs.length === 0) return;
		for (const session of this.#unsavedCutOffs.splice(0)) if (this.#sessions.has(session.record.agentId)) this.#markSessionDirty(session.record.agentId);
		this.#flushDirtyCatalog();
	}

	/** What the owner is told: an interruption they have not acted on, unless the agent works or asks right now. */
	#shownState(session: ManagedSession): AgentRunState {
		const { runState } = session.record;
		return session.interruptedByRestart && (runState === "idle" || runState === "hibernated") ? "interrupted" : runState;
	}

	#describeCutOff(session: ManagedSession, runState: string, waiting: string | undefined): string | undefined {
		if (runState === "queued") return "Waiting for its turn to start";
		if (runState === "waiting_approval") return waiting ?? "Waiting for your approval";
		if (runState === "waiting_input") return waiting ?? "Waiting for your answer";
		if (runState !== "running") return "Working in the background";
		const file = session.record.sessionFile;
		// The file comes with the first answer.
		if (!file || !existsSync(file)) return "Working on an answer";
		try {
			return toolsLine(openToolCalls(file)) ?? "Working on an answer";
		} catch (error) {
			this.#options.log(`cannot read what ${session.record.agentId} was doing: ${errMsg(error)}`);
			return undefined;
		}
	}

	#scheduleCatalogFlush(session?: ManagedSession): void {
		if (session) this.#markSessionDirty(session.record.agentId);
		if (this.#catalogFlushTimer || this.#disposed) return;
		this.#catalogFlushTimer = setTimeout(() => {
			this.#catalogFlushTimer = undefined;
			this.#flushDirtyCatalog();
		}, CATALOG_COALESCE_FLUSH_MS);
		this.#catalogFlushTimer.unref();
	}

	#persistSessionNow(session: ManagedSession): void {
		this.#markSessionDirty(session.record.agentId);
		this.#flushDirtyCatalog();
	}

	#flushDirtyCatalog(extra?: {
		detachAllocations?: {
			deletedAgentIds: ReadonlySet<string>;
			deletedSessionIds: ReadonlySet<string>;
			deletedRealCwds: ReadonlySet<string>;
		};
	}): void {
		if (this.#catalogFlushTimer) {
			clearTimeout(this.#catalogFlushTimer);
			this.#catalogFlushTimer = undefined;
		}
		const hasDetach =
			extra?.detachAllocations !== undefined &&
			(extra.detachAllocations.deletedAgentIds.size > 0 ||
				extra.detachAllocations.deletedSessionIds.size > 0 ||
				extra.detachAllocations.deletedRealCwds.size > 0);
		if (
			this.#dirtySessions.size === 0 &&
			this.#deletedSessions.size === 0 &&
			this.#dirtyIndex.size === 0 &&
			this.#deletedIndex.size === 0 &&
			this.#dirtyLineage.length === 0 &&
			this.#deletedLineageSids.size === 0 &&
			!hasDetach
		) {
			return;
		}
		if (this.#dbWriteProtectedReason) {
			this.#options.log(`skipped persisting ${this.#options.paths.db}: ${this.#dbWriteProtectedReason}`);
			this.#dirtySessions.clear();
			this.#deletedSessions.clear();
			this.#dirtyIndex.clear();
			this.#deletedIndex.clear();
			this.#dirtyLineage.length = 0;
			this.#deletedLineageSids.clear();
			return;
		}
		const db = this.#openDb(true);
		if (!db) return;

		const dirtySessions = [...this.#dirtySessions];
		const deletedSessions = [...this.#deletedSessions];
		const dirtyIndex = [...this.#dirtyIndex];
		const deletedIndex = [...this.#deletedIndex];
		const dirtyLineage = this.#dirtyLineage.splice(0);
		const deletedLineageSids = [...this.#deletedLineageSids];
		this.#dirtySessions.clear();
		this.#deletedSessions.clear();
		this.#dirtyIndex.clear();
		this.#deletedIndex.clear();
		this.#deletedLineageSids.clear();

		try {
			this.#ensureStatements(db);
			runInTransaction(db, () => {
				for (const agentId of deletedSessions) {
					this.#stmtDeleteSession!.run(agentId);
				}
				for (const agentId of dirtySessions) {
					const session = this.#sessions.get(agentId);
					if (session) this.#upsertSessionRow(session);
				}
				for (const sid of deletedIndex) {
					this.#stmtDeleteIndex!.run(sid);
				}
				for (const sid of dirtyIndex) {
					const entry = this.#sessionIndex.get(sid);
					if (entry) {
						this.#stmtUpsertIndex!.run(sid, entry.agentId, entry.kind, entry.sessionFile ?? null);
					}
				}
				for (const edge of dirtyLineage) {
					this.#stmtUpsertLineage!.run(edge.parentId, edge.childId, edge.childFile ?? null);
				}
				for (const sid of deletedLineageSids) {
					this.#stmtDeleteLineageBySession!.run(sid, sid);
				}
				if (hasDetach && extra?.detachAllocations) {
					detachAllocationsForDeletedSessions(db, extra.detachAllocations);
				}
			});
		} catch (error) {
			this.#options.log(`failed to persist sessions catalog to node.sqlite: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	#acceptWorkerSessionId(session: ManagedSession, nextSessionId: string): boolean {
		if (session.cloud && nextSessionId !== session.cloud.sessionId) return false;
		const indexed = this.#sessionIndex.get(nextSessionId);
		if (indexed && indexed.agentId !== session.record.agentId) return false;
		const byId = this.#bySessionId.get(nextSessionId);
		if (byId && byId !== session) return false;
		return true;
	}

	#recordSessionLink(session: ManagedSession, nextSessionId: string, nextSessionFile?: string): SessionLinkResult {
		const r = session.record;
		const prevSessionId = r.sessionId;
		const requestedSessionId = nextSessionId || prevSessionId;
		if (
			requestedSessionId &&
			requestedSessionId !== prevSessionId &&
			!this.#acceptWorkerSessionId(session, requestedSessionId)
		) {
			this.#options.log(
				`ignored session id ${requestedSessionId} reported for ${r.agentId}: belongs to another session`,
			);
			return "rejected";
		}
		const kind: AgentKind = normalizeAgentKind(r.kind);
		// Preserve prior session's file in sessionIndex before rotating away from it.
		if (prevSessionId) {
			this.#setIndexEntry(prevSessionId, r.agentId, kind, r.sessionFile);
			this.#bySessionId.set(prevSessionId, session);
		}
		const rotated = Boolean(nextSessionId && nextSessionId !== prevSessionId);
		const targetSessionId = nextSessionId || prevSessionId;
		r.sessionIds = normalizeSessionIds(r.rootSessionId, targetSessionId, r.sessionIds);
		r.sessionId = targetSessionId;
		if (nextSessionFile) r.sessionFile = nextSessionFile;
		this.#setIndexEntry(targetSessionId, r.agentId, kind, nextSessionFile);
		this.#bySessionId.set(targetSessionId, session);
		if (rotated) {
			// Telemetry belongs to the active sessionId: never carry it across a session switch/rotation.
			session.telemetry = undefined;
			session.contextUsage = undefined;
			this.#clearCachedSnapshots(session);
			this.#markLineageEdge(prevSessionId, targetSessionId, nextSessionFile);
			if (r.rootSessionId && r.rootSessionId !== prevSessionId) {
				this.#markLineageEdge(r.rootSessionId, targetSessionId, nextSessionFile);
			}
			this.#options.relayBridge?.onSessionRotated?.(prevSessionId, targetSessionId);
		}
		return rotated ? "rotated" : "unchanged";
	}

	residentConversation(tree: string): string | undefined {
		for (const { record } of this.#sessions.values()) {
			if (inside(record.cwd, tree)) return record.name ? `${record.name} (${record.agentId})` : record.agentId;
		}
		return undefined;
	}

	/** A resident host may refresh its own folder. Its children and services may still be writing there. */
	reviewActivity(agentId: string) {
		const session = this.#sessions.get(agentId);
		const worker = session?.worker;
		return {
			hostPid: worker?.pid,
			background: !!session?.servicePids.size || (!!worker && worker.activeDescendants > 0),
		};
	}

	usesDirectory(tree: string, agentId?: string): boolean {
		const agent = agentId ? this.#sessions.get(agentId) : undefined;
		if (agent?.worker && (agent.record.runState !== "idle" || agent.worker.activeDescendants > 0 || agent.servicePids.size > 0)) return true;
		if (agent && (agent.hydrating || agent.record.runState === "queued")) return true;
		return this.residentConversation(tree) !== undefined;
	}

	/**
	 * Reports live and hydrating agents whose root or child (subagent/council) cwd lies inside
	 * `tree` (RFC-013 Step 1 `#releaseWorktree` busy check: live + hydrating + child-cwd).
	 * Child sessions share the root worker's process but run in their own cwd, tracked via the
	 * session lineage (`session_lineage`) + `session_index` records by session id.
	 */
	worktreeUsage(tree: string): { live: number; hydrating: number } {
		let live = 0;
		let hydrating = 0;
		const inTree = (session: ManagedSession) =>
			inside(session.record.cwd, tree) || inside(session.record.realCwd, tree) || this.#hasChildCwdInTree(session, tree);
		for (const session of this.#sessions.values()) {
			if (!inTree(session)) continue;
			if (session.worker && !session.worker.hibernating && !session.worker.evicting) live++;
			else if (session.hydrating || session.record.runState === "queued") hydrating++;
		}
		for (const queued of this.#hydrationQueue) {
			const session = this.#sessions.get(queued.agentId);
			if (session && inTree(session)) hydrating++;
		}
		return { live, hydrating };
	}

	/** True when any child session (subagent/council lineage) of `session` runs inside `tree`. */
	#hasChildCwdInTree(session: ManagedSession, tree: string): boolean {
		const rootSessionId = session.record.sessionId;
		if (!rootSessionId) return false;
		for (const other of this.#sessions.values()) {
			if (other === session) continue;
			if (!inside(other.record.cwd, tree) && !inside(other.record.realCwd, tree)) continue;
			// Same worker lineage: child shares the root's worker (in-process subagents/council).
			if (other.worker && session.worker && other.worker === session.worker) return true;
			// Lineage-linked child: the child's index entry points back at this root session,
			// or the child's record belongs to the same rootSessionId lineage.
			if (other.record.sessionId && this.#sessionIndex.get(other.record.sessionId)?.agentId === session.record.agentId) return true;
			if (other.record.rootSessionId && other.record.rootSessionId === rootSessionId) return true;
		}
		return false;
	}

	/**
	 * Stops every live or hydrating agent inside `tree` gracefully (shutdown IPC/SIGTERM, then SIGKILL
	 * after `timeoutMs`) so `worktree.remove({ force: true })` and `agent.delete` never SIGKILL a worker
	 * mid-write before it has a chance to flush. Returns remaining live/hydrating counts.
	 */
	async releaseDirectory(tree: string, timeoutMs = 5_000): Promise<{ live: number; hydrating: number }> {
		const matching: ManagedSession[] = [];
		for (const session of this.#sessions.values()) {
			if (inside(session.record.cwd, tree) || inside(session.record.realCwd, tree) || this.#hasChildCwdInTree(session, tree)) matching.push(session);
		}
		for (const queued of [...this.#hydrationQueue]) {
			const session = this.#sessions.get(queued.agentId);
			if (!session) continue;
			if (!inside(session.record.cwd, tree) && !inside(session.record.realCwd, tree) && !this.#hasChildCwdInTree(session, tree)) continue;
			const idx = this.#hydrationQueue.indexOf(queued);
			if (idx >= 0) this.#hydrationQueue.splice(idx, 1);
			queued.releaseLease?.();
			queued.releaseLease = undefined;
			queued.reject(new NodeError("exited", `agent ${queued.agentId} stopped while queued for worktree removal`));
		}
		for (const session of matching) {
			if (session.hydrating) {
				await Promise.race([
					session.hydrating.catch(() => {}),
					new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
				]);
			}
			if (session.worker) {
				await this.#evictWorker(session, { force: true });
			}
		}
		return this.worktreeUsage(tree);
	}

	catalogRecords(): CatalogAgentRecord[] {
		return [...this.#sessions.values()].map((s) => this.#recordSnapshot(s));
	}

	resolveForBrowser(agentId: string): { agentId: string; sessionId: string; cwd: string } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session) return undefined;
		return { agentId: session.record.agentId, sessionId: session.record.sessionId, cwd: session.record.cwd };
	}

	// -----------------------------------------------------------------------------------------------------------
	// Lease broadcasting (RFC-005 §3.4)

	broadcastBrowserLease(sessionId: string, lease: unknown): void {
		if (lease === undefined || lease === null) this.#browserLeases.delete(sessionId);
		else this.#browserLeases.set(sessionId, lease);
		for (const s of this.#sessions.values()) {
			this.#sendToWorker(s.worker, { type: "lease.browser", sessionId, lease: lease ?? null });
		}
	}

	broadcastDesktopLease(lease: unknown): void {
		this.#desktopLease = lease ?? undefined;
		for (const s of this.#sessions.values()) {
			this.#sendToWorker(s.worker, { type: "lease.desktop", lease: lease ?? null });
		}
	}

	/** Notifies all active live `agent-host` workers to reload `auth.json` + `models.json` in `ModelRuntime`. */
	refreshProviderSnapshots(): number {
		let notified = 0;
		for (const s of this.#sessions.values()) {
			if (!isWorkerActive(s.worker)) continue;
			this.#sendToWorker(s.worker, { type: "models.refresh" });
			notified++;
		}
		return notified;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Info & Listing

	notifyChatroomsChanged(sessionId: string): void {
		const session = this.#resolveSessionBySid(sessionId);
		if (!session) return;
		this.#broadcastStatus(session);
	}

	#telemetryForInfo(session: ManagedSession): AgentTelemetrySnapshot | undefined {
		const base = stripTransientChatrooms(session.telemetry);
		const relayRooms = this.#options.relayBridge?.getChatrooms?.(session.record.sessionId) ?? [];
		const workspaceRooms = session.workspaceRooms ?? [];
		if (!base && relayRooms.length === 0 && workspaceRooms.length === 0) return undefined;
		if (relayRooms.length === 0 && workspaceRooms.length === 0) return base;
		const seen = new Set(relayRooms.map((c) => c.room));
		const merged: AgentChatroomSummary[] = [...relayRooms];
		for (const room of workspaceRooms) {
			if (merged.length >= 32) break;
			if (!seen.has(room)) {
				seen.add(room);
				merged.push({ room, unread: 0, peerCount: 1 });
			}
		}
		return {
			...(base ?? {}),
			...(merged.length > 0 ? { chatrooms: merged } : {}),
		};
	}

	#applySessionName(session: ManagedSession, rawName: string | null | undefined): boolean {
		if (rawName === undefined) return false;
		const next = rawName === null ? undefined : normalizeAgentSessionName(rawName);
		if (next === session.record.name) return false;
		if (next) {
			session.record.name = next;
		} else {
			delete session.record.name;
		}
		return true;
	}

	#effectiveProjectId(session: ManagedSession): string | null | undefined {
		const raw = session.cloud ? session.cloud.projectId : session.record.projectId;
		if (raw === null) return null;
		if (typeof raw === "string" && isProjectId(raw)) return raw;
		return undefined;
	}

	#info(session: ManagedSession): AgentInfo {
		const r = session.record;
		const runState = this.#shownState(session);
		const kind = normalizeAgentKind(r.kind);
		const activeDescendants = session.worker ? Math.max(0, Math.floor(session.worker.activeDescendants)) : 0;
		const telemetry = this.#telemetryForInfo(session);
		const safeName = normalizeAgentSessionName(r.name);
		const effectiveProjectId = kind === "agent" ? this.#effectiveProjectId(session) : undefined;
		return {
			agentId: r.agentId,
			sessionId: r.sessionId,
			rootSessionId: r.rootSessionId,
			cwd: r.cwd,
			...(safeName ? { name: safeName } : {}),
			runState,
			archived: r.archived,
			pinned: r.pinned,
			generation: r.generation,
			leafId: r.leafId,
			completedTurn: r.completedTurn ?? 0,
			...(r.failedTurn ? { failedTurn: r.failedTurn } : {}),
			...(r.face !== undefined ? { face: r.face } : {}),
			pendingRequests: [...session.pendingRequests.values()],
			...(session.worker ? { pid: session.worker.pid } : {}),
			createdAt: r.createdAt,
			updatedAt: r.updatedAt,
			...(r.provider ? { provider: r.provider } : {}),
			...(r.model ? { model: r.model } : {}),
			...(r.thinking ? { thinking: r.thinking } : {}),
			...(r.serviceTier ? { serviceTier: r.serviceTier } : {}),
			...(r.sessionFile ? { sessionFile: r.sessionFile } : {}),
			...(session.exited ? { exited: session.exited } : {}),
			...(runState === "interrupted" && session.interruptedByRestart ? { interruptedByRestart: session.interruptedByRestart } : {}),
			...(session.placed
				? { checkoutId: session.placed.checkoutId, worktreePath: session.placed.worktreePath }
				: {}),
			...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
			...(telemetry ? { telemetry } : {}),
			...(session.sessionModes !== undefined ? { sessionModes: session.sessionModes } : {}),
			kind,
			...(r.workspaceId ? { workspaceId: r.workspaceId } : {}),
			...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
			...(r.projectKey ? { projectKey: r.projectKey } : {}),
			...(r.projectName ? { projectName: r.projectName } : {}),
			...(r.projectRoot ? { projectRoot: r.projectRoot } : {}),
			activeDescendants,
			...(session.worker ? { subagents: Math.max(0, Math.floor(session.worker.subagents)) } : {}),
			...(() => { const s = this.#sandboxStateFor(session); return s ? { sandbox: s } : {}; })(),
			...(session.cloud
				? {
						controller: {
							actor: session.cloud.controllerActor,
							actorKind:
								session.cloud.controllerActor.startsWith("actor:bot:") || Boolean(session.cloud.botId)
									? ("bot" as const)
									: ("human" as const),
							...(session.cloud.botId ? { botId: session.cloud.botId } : {}),
							...(session.cloud.conversationId ? { conversationId: session.cloud.conversationId } : {}),
							controllerGeneration: session.cloud.controllerGeneration,
							...(session.cloud.botEpoch !== undefined ? { botEpoch: session.cloud.botEpoch } : {}),
							execFloor: session.cloud.execFloor,
							scratchRestricted: session.cloud.execFloor === "propose-only",
						},
					}
				: {}),
		};
	}

	list(options: { includeArchived?: boolean } = {}): { agents: AgentInfo[]; truncated?: boolean } {
		this.#saveCutOffs();
		const includeArchived = options.includeArchived === true;
		const sorted = [...this.#sessions.values()]
			.filter((s) => includeArchived || !s.record.archived)
			.sort(
				(a, b) =>
					agentListPriority(a) - agentListPriority(b) ||
					b.record.updatedAt - a.record.updatedAt ||
					(a.record.agentId < b.record.agentId ? 1 : -1),
			);
		const agents: AgentInfo[] = [];
		const envelopeOverhead = REPLY_WRAPPER_OVERHEAD_BYTES + 48; // {"agents":[],"truncated":false} + reply wrapper
		const maxSingleItemBytes = Math.max(0, MAX_LIST_WIRE_BYTES - envelopeOverhead);
		let wireBytes = envelopeOverhead;
		let truncated = false;
		for (const session of sorted) {
			let info = this.#info(session);
			const sep = agents.length > 0 ? 1 : 0;
			let itemBytes = utf8Length(JSON.stringify(info)) + sep;
			if (itemBytes > maxSingleItemBytes) {
				info = compactAgentInfo(info, Math.max(0, maxSingleItemBytes - sep));
				itemBytes = utf8Length(JSON.stringify(info)) + sep;
			}
			if (wireBytes + itemBytes > MAX_LIST_WIRE_BYTES) {
				if (agents.length === 0) {
					info = compactAgentInfo(info, Math.max(0, MAX_LIST_WIRE_BYTES - wireBytes));
					itemBytes = utf8Length(JSON.stringify(info));
					if (wireBytes + itemBytes > MAX_LIST_WIRE_BYTES) {
						truncated = true;
						break;
					}
				} else {
					truncated = true;
					break;
				}
			}
			wireBytes += itemBytes;
			agents.push(info);
		}
		if (agents.length < sorted.length) truncated = true;
		return { agents, truncated };
	}

	#applyProjectIdentityIfChanged(
		session: ManagedSession,
		next: { projectKey: string; projectName: string; projectRoot: string },
		nodeId: string,
	): boolean {
		const effectiveNextKey = this.#effectiveProjectKey(session.record, next, nodeId);
		if (
			effectiveNextKey === session.record.projectKey &&
			next.projectName === session.record.projectName &&
			next.projectRoot === session.record.projectRoot
		) {
			return false;
		}
		session.record.projectKey = effectiveNextKey;
		session.record.projectName = next.projectName;
		session.record.projectRoot = next.projectRoot;
		session.record.updatedAt = Date.now();
		this.#markSessionDirty(session.record.agentId);
		return true;
	}

	reconcileCheckouts(checkouts: readonly Checkout[]): void {
		const checkoutById = new Map<string, Checkout>(checkouts.map((c) => [c.id, c]));
		const nodeId = this.#nodeId();
		const matchedUpdated: ManagedSession[] = [];
		const unmatchedByCwd = new Map<string, Array<{ session: ManagedSession; epoch: number }>>();

		for (const session of this.#sessions.values()) {
			if (normalizeAgentKind(session.record.kind) !== "agent") continue;
			const next = place(session.record.realCwd, checkouts);
			const placedChanged =
				next?.checkoutId !== session.placed?.checkoutId || next?.worktreePath !== session.placed?.worktreePath;
			if (placedChanged) {
				session.placed = next;
			}
			const matchedCheckout = next ? checkoutById.get(next.checkoutId) : undefined;
			if (matchedCheckout && (matchedCheckout.kind === "git" || session.record.realCwd === matchedCheckout.path)) {
				// Bump epoch to cancel any stale in-flight async probe for this session.
				const id = session.record.agentId;
				this.#projectRefreshEpoch.set(id, (this.#projectRefreshEpoch.get(id) ?? 0) + 1);
				const identity = deriveProjectIdentity({
					nodeId,
					canonicalRootPath: matchedCheckout.path,
					...(matchedCheckout.repository ? { repository: matchedCheckout.repository } : {}),
					projectName: matchedCheckout.project,
				});
				const identChanged = this.#applyProjectIdentityIfChanged(session, identity, nodeId);
				if (identChanged) {
					matchedUpdated.push(session);
				} else if (placedChanged) {
					this.#broadcastStatus(session);
				}
			} else {
				if (placedChanged) this.#broadcastStatus(session);
				if (existsSync(session.record.realCwd)) {
					const id = session.record.agentId;
					const epoch = (this.#projectRefreshEpoch.get(id) ?? 0) + 1;
					this.#projectRefreshEpoch.set(id, epoch);
					let group = unmatchedByCwd.get(session.record.realCwd);
					if (!group) {
						group = [];
						unmatchedByCwd.set(session.record.realCwd, group);
					}
					group.push({ session, epoch });
				}
			}
		}

		if (matchedUpdated.length > 0) {
			this.#flushDirtyCatalog();
			for (const session of matchedUpdated) {
				this.#broadcastStatus(session);
				this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
			}
		}

		if (unmatchedByCwd.size > 0) {
			void this.#probeUnmatchedCwds(unmatchedByCwd, nodeId).catch(() => {});
		}
	}

	async #probeUnmatchedCwds(
		byCwd: Map<string, Array<{ session: ManagedSession; epoch: number }>>,
		nodeId: string,
	): Promise<boolean> {
		const updated: ManagedSession[] = [];
		await mapLimit([...byCwd.entries()], PROJECT_PROBE_CONCURRENCY, async ([realCwd, entries]) => {
			if (this.#disposed) return;
			const next = await resolveDirectoryProjectIdentity(realCwd, nodeId);
			for (const { session, epoch } of entries) {
				if (this.#projectRefreshEpoch.get(session.record.agentId) !== epoch) continue;
				if (!this.#sessions.has(session.record.agentId)) continue;
				if (this.#applyProjectIdentityIfChanged(session, next, nodeId)) {
					updated.push(session);
				}
			}
		});
		if (updated.length > 0) {
			this.#flushDirtyCatalog();
			for (const session of updated) {
				this.#broadcastStatus(session);
				this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
			}
			return true;
		}
		return false;
	}

	#effectiveProjectKey(
		existing: { projectKey?: string; projectRoot?: string },
		next: { projectKey: string; projectRoot: string },
		nodeId: string,
	): string {
		// If currently offline (`nodeId === "local"`) and directory still has no remote,
		// preserve any previously persisted real nodeId key for the same canonical root.
		if (
			nodeId === "local" &&
			next.projectKey.startsWith("local:local:") &&
			typeof existing.projectKey === "string" &&
			existing.projectKey.startsWith("local:") &&
			!existing.projectKey.startsWith("local:local:") &&
			existing.projectRoot === next.projectRoot
		) {
			return existing.projectKey;
		}
		return next.projectKey;
	}

	/**
	 * Re-derives canonical `projectKey` / `projectName` / `projectRoot` for one or all coding Agents
	 * (detecting newly initialized Git repos or newly added remotes without mutating historical records).
	 * Deduplicates directory probes by `realCwd`, bounds concurrency, and persists once after the pass.
	 */
	async refreshProjectIdentity(agentId?: string): Promise<boolean> {
		const targets = agentId
			? (() => {
					const s = this.#sessions.get(agentId);
					return s ? [s] : [];
				})()
			: [...this.#sessions.values()];
		const nodeId = this.#nodeId();
		const byCwd = new Map<string, Array<{ session: ManagedSession; epoch: number }>>();
		for (const session of targets) {
			if (normalizeAgentKind(session.record.kind) !== "agent") continue;
			if (!existsSync(session.record.realCwd)) continue;
			const id = session.record.agentId;
			const epoch = (this.#projectRefreshEpoch.get(id) ?? 0) + 1;
			this.#projectRefreshEpoch.set(id, epoch);
			let group = byCwd.get(session.record.realCwd);
			if (!group) {
				group = [];
				byCwd.set(session.record.realCwd, group);
			}
			group.push({ session, epoch });
		}
		if (byCwd.size === 0) return false;
		return this.#probeUnmatchedCwds(byCwd, nodeId);
	}

	/**
	 * Applies server-authoritative `workspace.sync` / `agent.sync` Workspace assignments to local `agents.json`
	 * read-through cache and broadcasts `agent.status` to attached clients (RFC-008 §4.2).
	 */
	applyWorkspaceSync(updates: readonly WorkspaceAssignmentUpdate[]): boolean {
		let changed = false;
		const updatedSessions: ManagedSession[] = [];
		for (const item of updates) {
			if (!item || typeof item.agentId !== "string") continue;
			const session = this.#sessions.get(item.agentId);
			if (!session || normalizeAgentKind(session.record.kind) !== "agent") continue;
			const nextWorkspaceId =
				typeof item.workspaceId === "string" && item.workspaceId.trim().length > 0 ? item.workspaceId.trim() : undefined;
			const nextRooms = Array.isArray(item.rooms)
				? [...new Set(item.rooms.map((r) => normalizeChatroomName(r)).filter((r): r is string => r !== undefined))].slice(0, 32)
				: undefined;
			const roomsChanged =
				nextRooms !== undefined &&
				(nextRooms.length !== (session.workspaceRooms?.length ?? 0) ||
					nextRooms.some((r, idx) => r !== session.workspaceRooms?.[idx]));
			const wsChanged = session.record.workspaceId !== nextWorkspaceId;
			if (!wsChanged && !roomsChanged) continue;
			if (wsChanged) {
				session.record.workspaceId = nextWorkspaceId;
				session.record.updatedAt = Date.now();
			}
			if (roomsChanged) {
				session.workspaceRooms = nextRooms.length > 0 ? nextRooms : undefined;
			}
			changed = true;
			updatedSessions.push(session);
		}
		if (changed) {
			for (const session of updatedSessions) this.#markSessionDirty(session.record.agentId);
			this.#flushDirtyCatalog();
			for (const session of updatedSessions) this.#broadcastStatus(session);
		}
		return changed;
	}

	#recordSnapshot(session: ManagedSession): CatalogAgentRecord {
		const r = session.record;
		return {
			...r,
			kind: normalizeAgentKind(r.kind),
			sessionIds: normalizeSessionIds(r.rootSessionId, r.sessionId, r.sessionIds),
		};
	}

	// -----------------------------------------------------------------------------------------------------------
	// Worker hydration, memory envelope, eviction & FIFO queue

	#hasEnoughMemory(): boolean {
		return this.memoryBudget.hasEnoughMemoryForAgent();
	}

	/**
	 * Strict 3-condition pre-warm headroom guard (Locked Decision #1):
	 * 1. Slot headroom: `activeSlots < max(1, maxHostWorkers - min(4, floor(maxHostWorkers / 4)))`
	 * 2. Memory headroom: `free - reservedLspSpawnBytes >= max(3 GiB, floor(0.20 * total))`
	 * 3. Concurrent cold-fork cap: `hydratingCount < 2`
	 */
	#hasPrewarmHeadroom(): boolean {
		if (this.#hydrationQueue.length > 0) return false;
		const slotCap = Math.max(1, this.maxHostWorkers - Math.min(4, Math.floor(this.maxHostWorkers / 4)));
		let activeSlots = 0;
		for (const s of this.#sessions.values()) {
			if (s.worker || s.hydrating) activeSlots++;
		}
		if (activeSlots >= slotCap) return false;
		if (!this.memoryBudget.hasPrewarmMemoryHeadroom()) return false;
		if (this.hydratingCount >= 2) return false;
		return true;
	}

	#findOldestWarmIdleUnpinnedWorker(excludeAgentId?: string, skipAgentIds?: Set<string>): ManagedSession | undefined {
		let oldest: ManagedSession | undefined;
		for (const session of this.#sessions.values()) {
			if (!session.worker) continue;
			if (session.record.agentId === excludeAgentId) continue;
			if (skipAgentIds?.has(session.record.agentId)) continue;
			if (session.record.pinned) continue;
			if (session.record.runState !== "idle") continue;
			if (session.pendingRequests.size > 0) continue;
			if (!isWorkerActive(session.worker)) continue;
			if (session.worker.activeDescendants > 0) continue;
			if (!oldest || session.worker.lastIdleAt < oldest.worker!.lastIdleAt) {
				oldest = session;
			}
		}
		return oldest;
	}

	async #evictWorker(session: ManagedSession, options: { force?: boolean } = {}): Promise<boolean> {
		const worker = session.worker;
		if (!worker || worker.hibernating || worker.evicting) return false;
		if (!options.force && worker.activeDescendants > 0) {
			return false;
		}
		worker.evicting = true;
		if (options.force) {
			worker.hibernating = true;
		}
		const reqId = `hib-${randomBytes(6).toString("hex")}`;
		return await new Promise<boolean>((resolvePromise) => {
			let settled = false;
			const finish = (evicted: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				worker.evicting = false;
				if (worker.onHibernateDeclined === onDeclined) {
					worker.onHibernateDeclined = undefined;
				}
				worker.child.off("exit", onExit);
				resolvePromise(evicted);
			};
			const onExit = () => {
				finish(true);
			};
			const onDeclined = (activeDescendants: number) => {
				worker.hibernating = false;
				worker.activeDescendants = Math.max(0, Math.floor(activeDescendants));
				this.#broadcastStatus(session);
				finish(false);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				worker.hibernating = true;
				killChild(worker.child);
				finish(true);
			}, 3_000);
			timer.unref();
			worker.child.once("exit", onExit);
			if (!options.force) {
				worker.onHibernateDeclined = onDeclined;
				this.#sendToWorker(worker, { type: "hibernate", reqId, force: false });
			} else {
				this.#sendToWorker(worker, { type: "shutdown" });
			}
		});
	}

	#hasWorkerSlot(): boolean {
		return this.liveCount < this.maxHostWorkers && this.#hasEnoughMemory();
	}

	#sessionLeasePaths(session: ManagedSession): string[] {
		const paths = this.#options.paths;
		return [
			session.record.realCwd || session.record.cwd,
			join(paths.home, "agent-scratch", session.record.agentId),
			join(paths.home, "agent-tmp", session.record.agentId),
		];
	}

	#acquireUseLeases(targetPaths: readonly string[]): () => void {
		const lease = this.#options.directoryLease;
		if (!lease) return () => {};
		const unique = [...new Set(targetPaths.filter((p) => typeof p === "string" && p.length > 0))];
		const acquired: Array<() => void> = [];
		for (const p of unique) {
			const rel = lease.tryAcquireUse(p);
			if (!rel) {
				for (const done of acquired) done();
				throw new NodeError("busy", `${p} is currently being removed`);
			}
			acquired.push(rel);
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const done of acquired) done();
		};
	}

	async #ensureHydrated(session: ManagedSession, options: HydrateOptions = {}): Promise<void> {
		if (session.evictPromise) {
			await session.evictPromise;
		}
		if (session.hydrating) {
			return session.hydrating;
		}
		if (isWorkerActive(session.worker)) {
			await session.worker.readyPromise;
			return;
		}
		const releaseHydrateLease = this.#acquireUseLeases(this.#sessionLeasePaths(session));
		let handedOffToQueue = false;
		session.cancelled = false;
		const run = (async () => {
			if (session.evictPromise) {
				await session.evictPromise;
			}
			if (!this.#hasEnoughMemory() && this.#options.onMemoryPressure) {
				try {
					const reclaimed = await this.#options.onMemoryPressure();
					if (reclaimed && !this.#hasEnoughMemory() && this.memoryBudget.usesDefaultProvider) {
						await this.memoryBudget.ensureFreshSample(0);
					}
				} catch (err) {
					this.#options.log(`onMemoryPressure hook failed: ${errMsg(err)}`);
				}
				if (this.#disposed || session.cancelled || !this.#sessions.has(session.record.agentId)) {
					return;
				}
			}
			const declined = new Set<string>();
			while (!this.#hasWorkerSlot()) {
				const victim = this.#findOldestWarmIdleUnpinnedWorker(session.record.agentId, declined);
				if (!victim) break;
				const evicted = await this.#evictWorker(victim);
				if (!evicted) {
					declined.add(victim.record.agentId);
				}
			}
			if (!this.#hasWorkerSlot()) {
				session.record.runState = "queued";
				session.record.updatedAt = Date.now();
				this.#persistSessionNow(session);
				this.#options.onChanged?.();
				this.#broadcastStatus(session);
				if (options.queueIfFull) {
					await new Promise<void>((resolvePromise, rejectPromise) => {
						this.#hydrationQueue.push({ agentId: session.record.agentId, resolve: resolvePromise, reject: rejectPromise });
					});
				} else {
					// Register FIFO intent so when a slot opens we know order, and inform caller with `busy_queued`.
					handedOffToQueue = true;
					this.#hydrationQueue.push({
						agentId: session.record.agentId,
						releaseLease: releaseHydrateLease,
						resolve: () => {
							const target = this.#sessions.get(session.record.agentId);
							if (target && !target.worker && !target.cancelled && target.record.runState === "queued") {
								void this.#spawnWorkerFor(target, options)
									.catch((err) => {
										this.#options.log(
											`queued hydration failed for ${target.record.agentId}: ${err instanceof Error ? err.message : String(err)}`,
										);
									})
									.finally(() => {
										releaseHydrateLease();
									});
							} else {
								releaseHydrateLease();
							}
						},
						reject: () => {
							releaseHydrateLease();
						},
					});
					throw new NodeError(
						"busy_queued",
						`host worker pool full (${this.liveCount}/${this.maxHostWorkers}) or memory pressured; session ${session.record.agentId} queued FIFO`,
					);
				}
			} else if (options.deferredHydration) {
				await new Promise<void>((res) => setImmediate(res));
			}
			if (this.#disposed || session.cancelled || !this.#sessions.has(session.record.agentId)) {
				return;
			}
			await this.#spawnWorkerFor(session, options);
		})().finally(() => {
			if (session.hydrating === run) session.hydrating = undefined;
			if (!handedOffToQueue) releaseHydrateLease();
		});
		session.hydrating = run;
		return run;
	}

	#drainHydrationQueue(): void {
		while (this.#hydrationQueue.length > 0 && this.#hasWorkerSlot()) {
			const next = this.#hydrationQueue.shift()!;
			next.resolve();
		}
		this.#checkDrainWaiters();
	}

	/**
	 * Notifies the agent manager that an optional subsystem (e.g. an LSP server) reclaimed memory
	 * so queued hydrations can drain promptly.
	 */
	notifyMemoryReclaimed(): void {
		if (this.#disposed) return;
		this.#drainHydrationQueue();
		if (this.#hydrationQueue.length > 0 && !this.#hasEnoughMemory() && this.memoryBudget.usesDefaultProvider) {
			void this.memoryBudget.ensureFreshSample(0).then(() => {
				if (!this.#disposed) this.#drainHydrationQueue();
			});
		}
	}

	async #spawnWorkerFor(session: ManagedSession, options: HydrateOptions = {}): Promise<void> {
		if (this.#disposed) throw new NodeError("exited", "daemon shutting down");
		if (session.cancelled || !this.#sessions.has(session.record.agentId)) return;
		ensureDirs(this.#options.paths);
		const cfg = this.#options.config();
		const maxOldSpaceMb = cfg.hostWorkerMaxOldSpaceMb ?? DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB;
		const workerScript = this.#options.workerPath ?? defaultWorkerPath();

		// Never leak PIKA_TOKEN or PIKA_URL through ambient child env, and root Pi's agentDir under $PIKA_NODE_HOME/agent.
		const cleanEnv: NodeJS.ProcessEnv = {};
		for (const [k, v] of Object.entries(process.env)) {
			if (k === "PIKA_TOKEN" || k === "PIKA_URL" || k === "PIKA_NODE_CREDENTIAL") continue;
			cleanEnv[k] = v;
		}
		cleanEnv.PI_CODING_AGENT_DIR = this.#options.paths.agentDir;
		cleanEnv.PIKA_AGENT_SESSION = "1";

		const sessionKind: AgentKind = normalizeAgentKind(session.record.kind);
		const isBotControlled = Boolean(session.cloud?.botId || session.cloud?.controllerActor?.startsWith("actor:bot:"));

		if (sessionKind === "agent") {
			this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		} else if (!existsSync(session.record.cwd)) {
			mkdirSync(session.record.cwd, { recursive: true, mode: 0o700 });
			chmodSync(session.record.cwd, 0o700);
		}

		const prewarmedOnly = Boolean(options.prewarm && !session.prewarmPromoted);
		if (!prewarmedOnly) {
			session.prewarmPromoted = false;
		}

		const releaseWorkerLease = this.#acquireUseLeases(this.#sessionLeasePaths(session));
		let child: ChildProcess;
		try {
			child = fork(workerScript, [], {
				cwd: session.record.cwd,
				stdio: ["ignore", "ignore", "pipe", "ipc"],
				execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
				env: cleanEnv,
			});
		} catch (error) {
			releaseWorkerLease();
			throw error;
		}

		let resolveReady!: () => void;
		let rejectReady!: (err: Error) => void;
		const readyPromise = new Promise<void>((res, rej) => {
			resolveReady = res;
			rejectReady = rej;
		});

		const worker: LiveWorker = {
			child,
			pid: child.pid ?? 0,
			startedAt: Date.now(),
			hibernating: false,
			evicting: false,
			stopping: false,
			deleting: false,
			prewarmedOnly,
			deferredHydration: Boolean(options.deferredHydration),
			pendingInitialPrompt: Boolean(options.initialPrompt),
			inTurn: false,
			extensionErrorEmitted: false,
			hostExitEmitted: false,
			lastIdleAt: Date.now(),
			rssBytes: 0,
			heapUsedBytes: 0,
			rawSdkDeltas: 0,
			coalescedWsFrames: 0,
			activeOneShotProcesses: 0,
			activeServiceProcesses: 0,
			activeDescendants: 0,
			subagents: 0,
			stderrChunks: [],
			stderrBytes: 0,
			relayHandleIds: new Set(),
			openIngestStreams: new Set(),
			pendingRequests: new Map(),
			readyPromise,
			resolveReady,
			rejectReady,
			releaseDirectoryLease: releaseWorkerLease,
		};

		session.worker = worker;
		this.#clearCachedSnapshots(session);
		session.exited = undefined;
		session.record.generation += 1;
		if (!prewarmedOnly) {
			session.record.runState = worker.pendingInitialPrompt ? "running" : "idle";
		}
		session.record.updatedAt = Date.now();

		child.stderr?.on("data", (chunk) => {
			const text = String(chunk);
			const bytes = Buffer.byteLength(text, "utf8");
			worker.stderrChunks.push(text);
			worker.stderrBytes += bytes;
			while (worker.stderrBytes > MAX_STDERR_TAIL_BYTES && worker.stderrChunks.length > 1) {
				const dropped = worker.stderrChunks.shift()!;
				worker.stderrBytes -= Buffer.byteLength(dropped, "utf8");
			}
		});

		const readyTimer = setTimeout(() => {
			const stderrTail = worker.stderrChunks.join("").trim();
			this.#options.log(
				`agent-host worker startup timed out for ${session.record.agentId} after ${timing.agentStartupTimeoutMs}ms${stderrTail ? `\n${stderrTail}` : ""}`,
			);
			worker.rejectReady(new NodeError("io", `agent-host worker startup timed out for ${session.record.agentId}`));
			killChild(child);
		}, timing.agentStartupTimeoutMs);
		readyTimer.unref();

		child.on("message", (msg: WorkerToParentMessage) => {
			this.#onWorkerMessage(session, worker, msg, readyTimer);
		});

		child.once("exit", (code, signal) => {
			clearTimeout(readyTimer);
			this.#onWorkerExit(session, worker, code, signal);
		});

		child.once("error", (error) => {
			clearTimeout(readyTimer);
			worker.releaseDirectoryLease?.();
			worker.releaseDirectoryLease = undefined;
			if (session.worker === worker) {
				session.worker = undefined;
				session.telemetry = stripLiveRecent(session.telemetry);
			}
			worker.rejectReady(new NodeError("io", `agent-host spawn error: ${error.message}`));
		});

		const sessionDir = this.#options.paths.agentSessions;

		const memoryConfig =
			cfg.memory || cfg.dreamIdleMinutes !== undefined
				? {
						...(cfg.dreamIdleMinutes !== undefined ? { dreamIdleMinutes: cfg.dreamIdleMinutes } : {}),
						...(cfg.memory ?? {}),
					}
				: undefined;
		const effectiveProjectId = sessionKind === "agent" ? this.#effectiveProjectId(session) : undefined;
		const hostConfig: HostConfigPayload = {
			// Security invariant (Wave 2): NEVER pass `pkn_` credentials to worker processes.
			// Workers receive only the non-secret server URL for status display; all server HTTP/WS runs in daemon.
			...(cfg.server ? { serverUrl: cfg.server.url } : { disabled: true }),
			nodeHome: this.#options.paths.home,
			agentDir: this.#options.paths.agentDir,
			sessionKind,
			...(!isBotControlled && sessionKind === "agent" && cfg.optionalModules?.length ? { optionalModules: cfg.optionalModules } : {}),
			...(memoryConfig ? { memory: memoryConfig } : {}),
			...(cfg.relay ? { relay: { ...cfg.relay } } : {}),
			...(session.initialLanguage ? { defaultLanguage: session.initialLanguage } : {}),
			...(effectiveProjectId !== undefined ? { projectId: effectiveProjectId } : {}),
			...(sessionKind === "agent" ? { sandbox: this.#sandboxHostConfig(session, cfg) } : {}),
		};

		const init: WorkerInitMessage = {
			fileReview: this.#options.review !== undefined,
			type: "init",
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			rootSessionId: session.record.rootSessionId,
			cwd: session.record.cwd,
			agentDir: this.#options.paths.agentDir,
			sessionDir,
			sessionKind,
			...(session.cloud ? { cloudControl: session.cloud } : {}),
			...(typeof options.maxTurns === "number" && options.maxTurns > 0 ? { maxTurns: options.maxTurns } : {}),
			...(session.record.sessionFile ? { sessionFile: session.record.sessionFile } : {}),
			...(session.record.name ? { name: session.record.name } : {}),
			...(session.record.provider ? { provider: session.record.provider } : {}),
			...(session.record.model ? { model: session.record.model } : {}),
			...(session.record.thinking ? { thinking: session.record.thinking } : {}),
			...(session.record.serviceTier ? { serviceTier: session.record.serviceTier } : {}),
			hostConfig,
			browserLeases: Object.fromEntries(this.#browserLeases.entries()),
			...(this.#desktopLease !== undefined ? { desktopLease: this.#desktopLease } : {}),
			idleHibernateMs: this.#options.idleHibernateMs ?? IDLE_HIBERNATE_MS,
			...(prewarmedOnly
				? { initialIdleHibernateMs: this.#options.prewarmIdleHibernateMs ?? PREWARM_IDLE_HIBERNATE_MS }
				: {}),
			...(options.initialPrompt ? { initialPrompt: options.initialPrompt } : {}),
			coalesceMs: this.#options.coalesceMs ?? DEFAULT_COALESCE_MS,
			...(this.#options.telemetryThrottleMs !== undefined ? { telemetryThrottleMs: this.#options.telemetryThrottleMs } : {}),
			...(stripTransientChatrooms(session.telemetry) ? { initialTelemetry: stripTransientChatrooms(session.telemetry) } : {}),
			...(this.#options.skipAgentModules ? { skipAgentModules: true } : {}),
			...(this.#options.injectFauxProvider ? { injectFauxProvider: true } : {}),
		};
		this.#sendToWorker(worker, init);
		await readyPromise;
		this.#persistSessionNow(session);
		this.#options.onChanged?.();
	}

	#sendToWorker(worker: LiveWorker | undefined, msg: ParentToWorkerMessage): void {
		if (!worker || !worker.child.connected || worker.child.exitCode !== null) return;
		try {
			worker.child.send(msg);
		} catch {
			// Worker disconnecting.
		}
	}

	#sendWorkerRequest<T>(
		worker: LiveWorker,
		prefix: string,
		buildMsg: (reqId: string) => ParentToWorkerMessage,
		opts: {
			timeoutMs?: number;
			timeoutError?: string;
			command?: string;
			resolveOnTimeout?: () => T;
			resolveOnExit?: () => T;
		},
	): Promise<T> {
		const reqId = `${prefix}-${randomBytes(6).toString("hex")}`;
		return new Promise<T>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				worker.pendingRequests.delete(reqId);
				if (opts.resolveOnTimeout) resolvePromise(opts.resolveOnTimeout());
				else rejectPromise(new NodeError("io", opts.timeoutError ?? `${prefix} timed out`));
			}, opts.timeoutMs ?? timing.agentCommandTimeoutMs);
			timer.unref();
			worker.pendingRequests.set(reqId, {
				reqId,
				...(opts.command ? { command: opts.command } : {}),
				resolve: resolvePromise as (value: unknown) => void,
				reject: rejectPromise,
				...(opts.resolveOnExit ? { resolveOnExit: opts.resolveOnExit as () => unknown } : {}),
				timer,
			});
			this.#sendToWorker(worker, buildMsg(reqId));
		});
	}

	#takePendingRequest<T>(worker: LiveWorker, reqId: string): PendingWorkerRequest<T> | undefined {
		const pending = worker.pendingRequests.get(reqId);
		if (!pending) return undefined;
		worker.pendingRequests.delete(reqId);
		clearTimeout(pending.timer);
		return pending as PendingWorkerRequest<T>;
	}

	#notifyRelayUpsert(session: ManagedSession, includeCatalog: boolean): void {
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		if (includeCatalog && normalizeAgentKind(session.record.kind) === "agent") {
			this.#options.relayBridge?.onCatalogChanged?.();
		}
	}

	#notifyRunWaitersRunning(agentId: string): void {
		const waiters = this.#runCompletionWaiters.get(agentId);
		if (!waiters) return;
		for (const w of [...waiters]) w.onRunning();
	}

	#notifyRunWaitersIdle(agentId: string): void {
		const waiters = this.#runCompletionWaiters.get(agentId);
		if (!waiters) return;
		for (const w of [...waiters]) w.onIdle();
	}

	#notifyRunWaitersFail(agentId: string, outcome: { ok: false; error?: string; aborted?: boolean }): void {
		const waiters = this.#runCompletionWaiters.get(agentId);
		if (!waiters || waiters.size === 0) return;
		this.#runCompletionWaiters.delete(agentId);
		for (const w of [...waiters]) w.onFail(outcome);
	}

	/** Extracts the latest assistant text response from a session's persisted JSONL branch asynchronously via index + range read. */
	async readLatestAssistantTextAsync(agentId: string): Promise<string | undefined> {
		const session = this.#sessions.get(agentId);
		if (!session?.record.sessionFile) return undefined;
		return readLatestAssistantTextAsync(session.record.sessionFile, session.record.leafId);
	}

	/**
	 * Sums persisted assistant `usage` across the whole active branch (every model step of every
	 * tool-loop iteration, not just the last reply) for RFC-015 turn accounting. Reads the sync
	 * JSONL branch (`readSessionEntriesFromFile` + `buildBranchOrder`) so cost/token totals include
	 * intermediate tool-call steps that telemetry `turns[]` collapses into a single last entry.
	 * Returns cumulative branch totals; callers delta against the pre-turn watermark.
	 */
	readBranchAssistantUsage(agentId: string): { tokens: number; costUsd: number } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session?.record.sessionFile || !existsSync(session.record.sessionFile)) return undefined;
		const parsed = readSessionEntriesFromFile(session.record.sessionFile);
		const branch = buildBranchOrder(parsed, session.record.leafId);
		let tokens = 0;
		let costUsd = 0;
		let seen = false;
		for (const item of branch) {
			const entry = item.parsed as {
				type?: unknown;
				message?: { role?: unknown; stopReason?: unknown; usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown; output?: unknown; totalTokens?: unknown; cost?: { total?: unknown } } };
			} | undefined;
			if (!entry || entry.type !== "message" || entry.message?.role !== "assistant" || !entry.message.usage) continue;
			if (entry.message.stopReason === "aborted" || entry.message.stopReason === "error") continue;
			const u = entry.message.usage;
			const nonNeg = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
			const sum = nonNeg(u.input) + nonNeg(u.cacheRead) + nonNeg(u.cacheWrite) + nonNeg(u.output);
			const total = Math.max(nonNeg(u.totalTokens), sum);
			const cost = typeof u.cost?.total === "number" && Number.isFinite(u.cost.total) && u.cost.total > 0 ? u.cost.total : 0;
			if (total > 0 || cost > 0) {
				tokens += total;
				costUsd += cost;
				seen = true;
			}
		}
		return seen ? { tokens, costUsd } : undefined;
	}

	/** Cumulative telemetry usage snapshot for RFC-015 per-op delta accounting (all completed turns + live usage). */
	telemetryUsageSnapshot(agentId: string): { tokens: number; costUsd: number } | undefined {
		const session = this.#sessions.get(agentId);
		const snap = session ? stripTransientChatrooms(session.telemetry) : undefined;
		const usage = snap?.usage;
		if (!usage) return undefined;
		const tokens = Math.max(0, Math.floor(usage.totalTokens ?? 0));
		const costUsd = typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd) && usage.costUsd > 0 ? usage.costUsd : 0;
		return tokens > 0 || costUsd > 0 ? { tokens, costUsd } : undefined;
	}

	/** Extracts the latest assistant text response from a session's persisted JSONL branch (sync compat). */
	readLatestAssistantText(agentId: string): string | undefined {
		const session = this.#sessions.get(agentId);
		if (!session?.record.sessionFile || !existsSync(session.record.sessionFile)) return undefined;
		const parsed = readSessionEntriesFromFile(session.record.sessionFile);
		const branch = buildBranchOrder(parsed, session.record.leafId);
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]?.parsed as { type?: unknown; message?: { role?: unknown; content?: unknown } } | undefined;
			if (!entry || entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const content = entry.message.content;
			if (typeof content === "string") {
				const trimmed = content.trim();
				if (trimmed) return trimmed;
			} else if (Array.isArray(content)) {
				const parts: string[] = [];
				for (const block of content) {
					if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
						const text = (block as { text?: unknown }).text;
						if (typeof text === "string" && text.trim()) parts.push(text.trim());
					}
				}
				if (parts.length > 0) return parts.join("\n");
			}
		}
		return undefined;
	}

	/**
	 * Executes a prompt on a hydrated agent/bot session and waits for the turn(s) to settle to idle
	 * (or fail/abort), returning the latest assistant text summary.
	 */
	async runPromptToCompletion(
		agentId: string,
		prompt: { message: string; images?: AgentImage[] },
		signal?: AbortSignal,
	): Promise<{ ok: boolean; summary?: string; error?: string; aborted?: boolean }> {
		if (signal?.aborted) return { ok: false, aborted: true, error: "aborted" };
		let seenRunning = false;
		let finishWaiter!: (outcome: { ok: boolean; summary?: string; error?: string; aborted?: boolean }) => void;

		const completion = new Promise<{ ok: boolean; summary?: string; error?: string; aborted?: boolean }>((resolvePromise) => {
			let settled = false;
			const cleanup = () => {
				signal?.removeEventListener("abort", onAbort);
				const set = this.#runCompletionWaiters.get(agentId);
				set?.delete(waiter);
				if (set && set.size === 0) this.#runCompletionWaiters.delete(agentId);
			};
			finishWaiter = (outcome) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolvePromise(outcome);
			};
			const onAbort = () => {
				void this.command(agentId, { type: "abort" }).catch(() => {});
				finishWaiter({ ok: false, aborted: true, error: "aborted" });
			};
			const waiter = {
				onRunning: () => {
					seenRunning = true;
				},
				onIdle: () => {
					if (seenRunning) {
						finishWaiter({ ok: true });
					}
				},
				onFail: (outcome: { ok: false; error?: string; aborted?: boolean }) => {
					finishWaiter(outcome);
				},
			};
			let set = this.#runCompletionWaiters.get(agentId);
			if (!set) {
				set = new Set();
				this.#runCompletionWaiters.set(agentId, set);
			}
			set.add(waiter);
			signal?.addEventListener("abort", onAbort, { once: true });
		});

		try {
			const reply = await this.command(agentId, {
				type: "prompt",
				message: prompt.message,
				...(prompt.images ? { images: prompt.images } : {}),
			});
			const disposition = reply.response.data?.disposition;
			const session = this.#sessions.get(agentId);
			if (disposition !== "started" && (!seenRunning || session?.record.runState === "idle")) {
				finishWaiter({ ok: true });
			}
		} catch (error) {
			finishWaiter({ ok: false, error: errMsg(error) });
		}
		const outcome = await completion;
		if (outcome.ok && !outcome.summary) {
			const text = await this.readLatestAssistantTextAsync(agentId);
			if (text) return { ...outcome, summary: text };
		}
		return outcome;
	}

	/** Promptly hibernates a live idle worker (e.g., immediately after an automated bot run completes). */
	async hibernateWorker(agentId: string): Promise<boolean> {
		const session = this.#sessions.get(agentId);
		if (!session?.worker) return false;
		if (session.evictPromise) {
			await session.evictPromise;
			return true;
		}
		let evicted = false;
		const evict = this.#evictWorker(session)
			.then((ok) => {
				evicted = ok;
			})
			.catch(() => {})
			.finally(() => {
				if (session.evictPromise === evict) session.evictPromise = undefined;
			});
		session.evictPromise = evict;
		await evict;
		return evicted;
	}

	#applyWorkerMetadata(
		session: ManagedSession,
		worker: LiveWorker,
		msg: {
			name?: string | null;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: unknown;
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
		},
	): { nameChanged: boolean; sandboxChanged: boolean } {
		const nameChanged = this.#applySessionName(session, msg.name);
		if (msg.provider) session.record.provider = msg.provider;
		if (msg.model) session.record.model = msg.model;
		if (msg.thinking) session.record.thinking = msg.thinking;
		if (isServiceTier(msg.serviceTier)) session.record.serviceTier = msg.serviceTier;
		if (msg.contextUsage !== undefined) {
			session.contextUsage = msg.contextUsage ?? undefined;
			if (msg.contextUsage && msg.contextUsage.contextWindow > 0) {
				session.record.contextWindow = Math.round(msg.contextUsage.contextWindow);
			}
		}
		if (msg.telemetry !== undefined) session.telemetry = msg.telemetry;
		if (msg.model) session.telemetry = withActiveTelemetryModel(session.telemetry, msg.model);
		if (msg.sessionModes !== undefined) session.sessionModes = msg.sessionModes;
		if (msg.availableCommands !== undefined) session.availableCommands = msg.availableCommands;
		if (typeof msg.activeDescendants === "number" && Number.isFinite(msg.activeDescendants)) {
			worker.activeDescendants = Math.max(0, Math.floor(msg.activeDescendants));
		}
		if (typeof msg.subagents === "number" && Number.isFinite(msg.subagents)) {
			worker.subagents = Math.max(0, Math.floor(msg.subagents));
		}
		if (Array.isArray(msg.liveChildSessionIds)) {
			const ids = new Set<string>();
			for (const sid of msg.liveChildSessionIds) {
				if (typeof sid === "string" && sid.length > 0 && sid.length <= 128) ids.add(sid);
			}
			session.liveChildSessionIds = ids;
		}
		if (typeof msg.rssBytes === "number" && Number.isFinite(msg.rssBytes) && msg.rssBytes > 0) {
			worker.rssBytes = msg.rssBytes;
		}
		if (typeof msg.heapUsedBytes === "number" && Number.isFinite(msg.heapUsedBytes) && msg.heapUsedBytes > 0) {
			worker.heapUsedBytes = msg.heapUsedBytes;
		}
		const sandboxChanged = msg.sandbox ? this.#applyWorkerSandbox(session, msg.sandbox) : false;
		session.record.updatedAt = Date.now();
		return { nameChanged, sandboxChanged };
	}

	#markSessionInterrupted(
		session: ManagedSession,
		opts: {
			code: number | null;
			signal: string | null;
			lostRun: boolean;
			extensionError?: string;
			worker?: LiveWorker;
		},
	): void {
		this.#clearCachedSnapshots(session);
		session.telemetry = stripLiveRecent(session.telemetry);
		session.pendingRequests.clear();
		this.#closeAskedQuestions(session);
		if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
		session.exited = { code: opts.code, signal: opts.signal };
		session.record.runState = "interrupted";
		session.record.generation += 1;
		session.record.updatedAt = Date.now();
		this.#persistSessionNow(session);
		if (opts.extensionError !== undefined && (!opts.worker || !opts.worker.extensionErrorEmitted)) {
			if (opts.worker) opts.worker.extensionErrorEmitted = true;
			this.#deliverEvent(session, { type: "extension_error", agentId: session.record.agentId, error: opts.extensionError });
		}
		if (opts.worker) opts.worker.hostExitEmitted = true;
		this.#deliverEvent(session, {
			type: "host_exit",
			agentId: session.record.agentId,
			code: opts.code,
			signal: opts.signal,
			lostRun: opts.lostRun,
		});
		this.#broadcastStatus(session);
		this.#options.onChanged?.();
	}

	/** A turn came to its end. One that the owner aborted is not finished; one that failed is, and says so. */
	#countTurn(session: ManagedSession, end: TurnEnd | undefined): void {
		if (this.#disposed || end?.stopReason === "aborted") return;
		const turn = (session.record.completedTurn ?? 0) + 1;
		session.record.completedTurn = turn;
		if (end?.stopReason !== "error") return;
		const failure = turnFailure(end.errorMessage);
		session.record.failedTurn = {
			turn,
			...(failure.reason ? { reason: failure.reason } : {}),
			...(failure.kind ? { kind: failure.kind } : {}),
		};
	}

	/** The turns of an agent that has a row but is not loaded, because newer ones fill the catalog. */
	#storedTurns(agentId: string): Pick<CatalogAgentRecord, "completedTurn" | "failedTurn"> {
		const row = this.#openDb(false)?.prepare("SELECT completed_turn, activity_json FROM sessions WHERE agent_id = ?").get(agentId) as
			| { completed_turn: number; activity_json: string | null }
			| undefined;
		if (!row) return {};
		let failedTurn: FailedTurn | undefined;
		try {
			failedTurn = parseStoredActivity(row.activity_json, 0)?.failedTurn;
		} catch (error) {
			this.#options.log(`unreadable activity_json of ${agentId}: ${errMsg(error)}`);
		}
		return { completedTurn: row.completed_turn, ...(failedTurn ? { failedTurn } : {}) };
	}

	/** The daemon stops and has marked this session: what its worker still says on the way out is not news. */
	#cutOffNow(session: ManagedSession): boolean {
		return this.#disposed && session.interruptedByRestart !== undefined;
	}

	#preemptDreamPeers(cwd: string, excludeAgentId?: string): void {
		const targetReal = safeRealpath(cwd);
		for (const other of this.#sessions.values()) {
			if (excludeAgentId && other.record.agentId === excludeAgentId) continue;
			if (!isWorkerActive(other.worker, true)) continue;
			if (other.record.realCwd === targetReal) {
				this.#sendToWorker(other.worker, { type: "dream.preempt", cwd });
			}
		}
	}

	async #handleAgentHttp(
		session: ManagedSession,
		request: Omit<DaemonAgentHttpRequest, "signal">,
	): Promise<DaemonAgentHttpResponse> {
		const explicitProjectId = this.#effectiveProjectId(session);
		const isProjectMemoryPath =
			request.path === "/memory" ||
			request.path === "/memory/search" ||
			request.path === "/memory/used" ||
			request.path === "/memory/dream/lease" ||
			(request.path.startsWith("/memory/notes/") && request.path.endsWith("/forget"));
		const applyProjectScope =
			request.resolveProjectScope === true ||
			(explicitProjectId !== undefined && isProjectMemoryPath);

		let resolvedScopeKey: string | undefined;
		let resolvedProjectName: string | undefined;
		if (applyProjectScope) {
			if (explicitProjectId === null) {
				// Explicitly Unscoped: never resolve physical repo/folder identity or fall back to default Project A.
				resolvedScopeKey = undefined;
				resolvedProjectName = undefined;
			} else if (typeof explicitProjectId === "string" && explicitProjectId.length > 0) {
				// Explicitly bound logical Project ID: route directly to `project:<id>`.
				resolvedScopeKey = `project:${explicitProjectId}`;
				resolvedProjectName = undefined;
			} else {
				const targetCwd = request.cwd || session.record.cwd;
				if (targetCwd) {
					try {
						const ident = await resolveDirectoryProjectIdentity(safeRealpath(targetCwd), this.#nodeId());
						resolvedScopeKey = ident.projectKey;
						resolvedProjectName = ident.projectName;
					} catch {
						/* fall back to session metadata */
					}
				}
				resolvedScopeKey ??= session.record.projectKey;
				resolvedProjectName ??= session.record.projectName;
			}
		}

		let enrichedQuery = request.query;
		if (request.method === "GET" && applyProjectScope) {
			if (explicitProjectId === null) {
				if (request.query) {
					const { scopeKey: _droppedSk, projectName: _droppedPn, ...restQuery } = request.query;
					enrichedQuery = restQuery;
				}
			} else if (typeof explicitProjectId === "string" && explicitProjectId.length > 0) {
				const { scopeKey: _droppedSk, projectName: _droppedPn, ...restQuery } = request.query ?? {};
				enrichedQuery = {
					...restQuery,
					...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				};
			} else {
				enrichedQuery = {
					...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
					...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
					...(request.query ?? {}),
				};
			}
		}

		let enrichedBody = request.body;
		if (request.method !== "GET" && applyProjectScope) {
			const baseBody =
				request.body && typeof request.body === "object" && !Array.isArray(request.body)
					? (request.body as Record<string, unknown>)
					: {};
			if (explicitProjectId === null) {
				const { scopeKey: _droppedSk, projectName: _droppedPn, ...restBody } = baseBody;
				enrichedBody = restBody;
			} else if (typeof explicitProjectId === "string" && explicitProjectId.length > 0) {
				const { scopeKey: _droppedSk, projectName: _droppedPn, ...restBody } = baseBody;
				enrichedBody = {
					...restBody,
					...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				};
			} else {
				enrichedBody = {
					...(resolvedScopeKey && baseBody.scopeKey === undefined ? { scopeKey: resolvedScopeKey } : {}),
					...(resolvedProjectName && baseBody.projectName === undefined ? { projectName: resolvedProjectName } : {}),
					...baseBody,
				};
			}
		}

		if (this.#options.agentHttpHandler) {
			const resp = await this.#options.agentHttpHandler({
				...request,
				...(enrichedQuery ? { query: enrichedQuery } : {}),
				...(enrichedBody !== undefined ? { body: enrichedBody } : {}),
			});
			return {
				...resp,
				...(resolvedScopeKey && !resp.scopeKey ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName && !resp.projectName ? { projectName: resolvedProjectName } : {}),
			};
		}

		const server = this.#options.config().server;
		if (!server?.url || !server.credential) {
			return {
				ok: false,
				status: 0,
				error: "pika server is not configured",
				errorKind: "network",
				...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
			};
		}

		if (
			typeof request.path !== "string" ||
			!request.path.startsWith("/") ||
			request.path.includes("..") ||
			/%2e/i.test(request.path) ||
			request.path.includes("\\") ||
			request.path.includes("//") ||
			/[\u0000-\u001f\u007f]/.test(request.path)
		) {
			return { ok: false, status: 400, error: "invalid agent HTTP path", code: "invalid", errorKind: "http" };
		}

		let baseUrl: URL;
		let url: URL;
		try {
			baseUrl = new URL(server.url);
			const basePath = baseUrl.pathname.replace(/\/+$/, "");
			url = new URL(`${baseUrl.origin}${basePath}/api/node/agent${request.path}`);
		} catch {
			return { ok: false, status: 400, error: "invalid agent HTTP URL", code: "invalid", errorKind: "http" };
		}
		const expectedPrefix = `${baseUrl.pathname.replace(/\/+$/, "")}/api/node/agent/`;
		if (url.origin !== baseUrl.origin || !url.pathname.startsWith(expectedPrefix) || url.pathname.includes("..")) {
			return { ok: false, status: 400, error: "invalid agent HTTP path", code: "invalid", errorKind: "http" };
		}
		if (enrichedQuery) {
			for (const [k, v] of Object.entries(enrichedQuery)) {
				if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
			}
		}

		const fetchFn = this.#options.fetchFn ?? fetch;
		const timeoutMs =
			typeof request.timeoutMs === "number" && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
				? request.timeoutMs
				: 15_000;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${server.credential}`,
		};
		// RFC-015 §4.3 turn-specific daemon-injected Cloud tool attribution (never trusted from raw JSON body).
		const cloud = session.cloud;
		if (cloud) {
			headers["X-Pika-Pairing-Id"] = cloud.pairingId;
			headers["X-Pika-Session-Id"] = cloud.sessionId;
			headers["X-Pika-Agent-Id"] = cloud.agentId;
			headers["X-Pika-Controller-Gen"] = String(cloud.controllerGeneration);
			if (cloud.issuingAdmissionId) headers["X-Pika-Issuing-Admission-Id"] = cloud.issuingAdmissionId;
			// Per-op immutable attribution wins over the mutable session binding (Astra 6.3 P1-4).
			const turnAdmission = (session as { cloudTurnAdmissionId?: string }).cloudTurnAdmissionId;
			if (turnAdmission) headers["X-Pika-Issuing-Admission-Id"] = turnAdmission;
			const turnEpoch = (session as { runningTurnEpoch?: number }).runningTurnEpoch;
			if (typeof turnEpoch === "number") headers["X-Pika-Bot-Epoch"] = String(turnEpoch);
			else if (typeof cloud.botEpoch === "number") headers["X-Pika-Bot-Epoch"] = String(cloud.botEpoch);
		}
		let bodyText: string | undefined;
		if (request.method !== "GET" && enrichedBody !== undefined) {
			headers["Content-Type"] = "application/json";
			bodyText = typeof enrichedBody === "string" ? enrichedBody : JSON.stringify(enrichedBody);
		}

		try {
			const res = await fetchFn(url, {
				method: request.method,
				headers,
				...(bodyText !== undefined ? { body: bodyText } : {}),
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
			});
			const text = await res.text();
			let parsed: unknown;
			if (text.trim()) {
				try {
					parsed = JSON.parse(text) as unknown;
				} catch {
					if (res.ok) {
						return {
							ok: false,
							status: res.status,
							error: "unreadable JSON response from server",
							errorKind: "unreadable",
							...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
							...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
						};
					}
				}
			}
			if (res.ok) {
				return {
					ok: true,
					status: res.status,
					data: parsed ?? {},
					...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
					...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
				};
			}
			const bodyObj =
				parsed && typeof parsed === "object" && !Array.isArray(parsed)
					? (parsed as Record<string, unknown>)
					: undefined;
			const code = typeof bodyObj?.error === "string" ? bodyObj.error : undefined;
			return {
				ok: false,
				status: res.status,
				...(code ? { code } : {}),
				...(bodyObj ? { body: bodyObj } : {}),
				error: code ?? `HTTP ${res.status}`,
				errorKind: "http",
				...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
			};
		} catch (error) {
			const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
			return {
				ok: false,
				status: 0,
				error: error instanceof Error ? error.message : String(error),
				errorKind: isTimeout ? "timeout" : "network",
				...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
			};
		}
	}

	#enrichIngestMeta(
		session: ManagedSession,
		rawMeta: Record<string, unknown> | undefined,
	): Record<string, unknown> | undefined {
		const effectiveProjectId = this.#effectiveProjectId(session);
		if (effectiveProjectId === undefined) return rawMeta;
		return { ...(rawMeta ?? {}), projectId: effectiveProjectId };
	}

	#replyBridgeCall(worker: LiveWorker, type: "fff.reply", callId: string, promise: Promise<unknown>): void {
		void promise.then(
			(value) => this.#sendToWorker(worker, { type, callId, ok: true, value }),
			(error) => this.#sendToWorker(worker, { type, callId, ok: false, error: errMsg(error) }),
		);
	}

	#onWorkerMessage(session: ManagedSession, worker: LiveWorker, msg: WorkerToParentMessage, readyTimer: NodeJS.Timeout): void {
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "ready": {
				clearTimeout(readyTimer);
				const link = this.#recordSessionLink(session, msg.sessionId || session.record.sessionId, msg.sessionFile);
				if (link !== "rejected") session.record.leafId = msg.leafId ?? session.record.leafId;
				const rotated = link === "rotated";
				const { nameChanged, sandboxChanged } = this.#applyWorkerMetadata(session, worker, msg);
				if (!this.#cutOffNow(session)) session.record.runState = worker.pendingInitialPrompt ? "running" : "idle";
				worker.resolveReady();
				if (rotated || nameChanged || sandboxChanged) {
					this.#persistSessionNow(session);
					if (rotated || nameChanged) this.#notifyRelayUpsert(session, nameChanged);
				} else {
					this.#scheduleCatalogFlush(session);
				}
				this.#options.onChanged?.();
				this.#broadcastStatus(session, msg.availableCommands);
				return;
			}
			case "init_error": {
				clearTimeout(readyTimer);
				worker.initErrorMessage = msg.message;
				worker.rejectReady(new NodeError("io", msg.message));
				return;
			}
			case "initial_prompt_done": {
				worker.pendingInitialPrompt = false;
				this.#notifyRunWaitersIdle(session.record.agentId);
				return;
			}
			case "initial_prompt_error": {
				worker.pendingInitialPrompt = true;
				this.#notifyRunWaitersFail(session.record.agentId, { ok: false, error: msg.message });
				if (!worker.extensionErrorEmitted) {
					worker.extensionErrorEmitted = true;
					this.#deliverEvent(session, {
						type: "extension_error",
						agentId: session.record.agentId,
						error: msg.message,
					});
				}
				return;
			}
			case "event": {
				if (typeof msg.rawSdkDeltas === "number") {
					const diff = msg.rawSdkDeltas - worker.rawSdkDeltas;
					if (diff > 0) this.#totalRawSdkDeltas += diff;
					worker.rawSdkDeltas = msg.rawSdkDeltas;
				}
				if (typeof msg.coalescedWsFrames === "number") {
					const diff = msg.coalescedWsFrames - worker.coalescedWsFrames;
					if (diff > 0) this.#totalCoalescedWsFrames += diff;
					worker.coalescedWsFrames = msg.coalescedWsFrames;
				}
				if (msg.leafId !== undefined) session.record.leafId = msg.leafId;
				if (msg.event.type === "agent_end" || msg.event.type === "agent_settled" || msg.event.type === "turn_end") {
					worker.pendingInitialPrompt = false;
				}
				if (msg.event.type === "processes_state" && Array.isArray(msg.event.processes)) {
					const activeServicePids = new Set<number>();
					for (const proc of msg.event.processes) {
						if (
							proc &&
							typeof proc === "object" &&
							proc.kind === "service" &&
							typeof proc.pid === "number" &&
							proc.status !== "exited" &&
							proc.status !== "stopped" &&
							proc.status !== "killed"
						) {
							activeServicePids.add(proc.pid);
						}
					}
					session.servicePids = activeServicePids;
				}
				if (msg.event.type === "orchestration_state") {
					const snap = msg.event.snapshot as { sessionId?: string; board?: { cards?: OrchestrationBoardCard[] } } | undefined;
					if (snap?.board && Array.isArray(snap.board.cards)) {
						this.#options.relayBridge?.onBoardUpdate?.(snap.sessionId || session.record.sessionId, snap.board.cards);
					}
				}
				if (msg.event.type === "entry_appended" && msg.event.entry && typeof msg.event.entry === "object") {
					const rawEntry = msg.event.entry as {
						type?: unknown;
						customType?: unknown;
						data?: { sessionId?: unknown; sessionFile?: unknown };
					};
					if (
						rawEntry.type === "custom" &&
						rawEntry.customType === "pi-extensions.session-link" &&
						typeof rawEntry.data?.sessionId === "string" &&
						rawEntry.data.sessionId
					) {
						const childFile = typeof rawEntry.data.sessionFile === "string" ? rawEntry.data.sessionFile : undefined;
						this.#markLineageEdge(session.record.sessionId, rawEntry.data.sessionId, childFile);
						this.#scheduleCatalogFlush();
					}
				}
				this.#deliverEvent(session, msg.event);
				return;
			}
			case "telemetry": {
				session.telemetry = msg.telemetry;
				// Broadcast live telemetry without rewriting the persistent catalog on disk.
				this.#broadcastStatus(session);
				return;
			}
			case "status": {
				const prev = session.record.runState;
				const busy = worker.activeDescendants > 0;
				// A worker that is told to stop reports idle on its way out: it did not finish.
				const next = this.#cutOffNow(session) ? prev : (msg.runState as AgentRunState);
				// Count completions even with no browser attached. Repeated idle
				// statuses, metadata edits, sleep and wake must not advance it.
				if (next === "running") worker.inTurn = true;
				else if (next === "idle" && worker.inTurn) {
					worker.inTurn = false;
					this.#countTurn(session, msg.turnEnd);
				}
				session.record.runState = next;
				const link: SessionLinkResult = msg.sessionId
					? this.#recordSessionLink(session, msg.sessionId, msg.sessionFile)
					: "unchanged";
				if (link !== "rejected") {
					session.record.leafId = msg.leafId;
					if (!msg.sessionId && msg.sessionFile) {
						this.#recordSessionLink(session, session.record.sessionId, msg.sessionFile);
					}
				}
				const rotated = link === "rotated";
				const { nameChanged, sandboxChanged } = this.#applyWorkerMetadata(session, worker, msg);
				if (next === "running") {
					this.#notifyRunWaitersRunning(session.record.agentId);
				} else if (next === "idle") {
					worker.lastIdleAt = Date.now();
					if ((prev !== "idle" || busy) && !worker.activeDescendants) {
						this.#options.review?.release(session.record.agentId);
					}
					if (prev === "running" || prev === "waiting_input" || prev === "waiting_approval") {
						worker.pendingInitialPrompt = false;
						if (normalizeAgentKind(session.record.kind) === "agent") {
							this.#options.onRunSettled?.(session.record.cwd, session.record.sessionId);
							void this.refreshProjectIdentity(session.record.agentId).catch(() => {});
						}
					}
					this.#notifyRunWaitersIdle(session.record.agentId);
					this.#checkDrainWaiters();
					// P1-4: pump on EVERY idle transition (incl. idle->idle status repeats) so a
					// Cloud Human follow-up queued while locally idle never stalls.
					if ((next === "idle" || prev !== "idle" || session.cloudTurnActive) && this.#onSessionIdle) {
						const idleAgentId = session.record.agentId;
						queueMicrotask(() => this.#onSessionIdle?.(idleAgentId));
					}
				}
				if (prev !== next || rotated || nameChanged || sandboxChanged) {
					this.#persistSessionNow(session);
				} else {
					this.#scheduleCatalogFlush(session);
				}
				if (prev !== next || nameChanged) this.#options.onChanged?.();
				if (rotated || nameChanged) this.#notifyRelayUpsert(session, true);
				this.#broadcastStatus(session, msg.availableCommands);
				return;
			}
			case "ui_request": {
				session.pendingRequests.set(msg.request.id, msg.request);
				if (msg.request.method === "ask_user" && this.#isBotControlled(session)) {
					const payloadQuestions = msg.request.payload.questions;
					const questions: AgentQuestion[] = payloadQuestions.map((question) => ({
						question: question.prompt,
						options: (question.options ?? []).map((option) => ({
							label: option.label,
							...(option.description ? { detail: option.description } : {}),
						})),
					}));
					session.askedQuestions.set(msg.request.id, {
						requestId: msg.request.id,
						questions,
						payloadQuestions,
					});
					this.#onAgentQuestionAsked?.(session.record.agentId, msg.request.id, questions);
				}
				this.#persistSessionNow(session);
				this.#broadcastStatus(session);
				return;
			}
			case "ui_request_closed": {
				const hadPending = session.pendingRequests.delete(msg.requestId);
				const asked = session.askedQuestions.get(msg.requestId);
				if (!hadPending && !asked) return;
				if (asked) {
					session.askedQuestions.delete(msg.requestId);
					this.#onAgentQuestionClosed?.(
						session.record.agentId,
						msg.requestId,
						asked.answerSent ? { ...asked.answerSent } : {},
					);
				}
				this.#persistSessionNow(session);
				this.#broadcastStatus(session);
				return;
			}
			case "process.control_reply": {
				const pending = this.#takePendingRequest<AgentProcessControlResult>(worker, msg.reqId);
				if (!pending) return;
				if (!msg.ok) {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "process control failed"));
					return;
				}
				if (!msg.data) {
					pending.reject(new NodeError("io", "process control returned no result"));
					return;
				}
				pending.resolve(msg.data);
				return;
			}
			case "command_reply": {
				const pending = this.#takePendingRequest<AgentCommandResponse>(worker, msg.reqId);
				if (!pending) return;
				if (!msg.ok) {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent command failed"));
					return;
				}
				let replyData = msg.data;
				if (msg.data) {
					const nextSid = typeof msg.data.sessionId === "string" ? msg.data.sessionId : undefined;
					const nextFile = typeof msg.data.sessionFile === "string" ? msg.data.sessionFile : undefined;
					const link: SessionLinkResult = nextSid
						? this.#recordSessionLink(session, nextSid, nextFile)
						: "unchanged";
					if (link === "rejected") {
						// A rejected identity report changes nothing at all, including the leaf and the
						// identity metadata returned to the caller.
						const { sessionFile: _discardedFile, ...rest } = msg.data;
						replyData = {
							...rest,
							sessionId: session.record.sessionId,
							...(session.record.sessionFile ? { sessionFile: session.record.sessionFile } : {}),
							...("leafId" in msg.data ? { leafId: session.record.leafId } : {}),
						};
					} else {
						const rotated = link === "rotated";
						if (!nextSid && nextFile) this.#recordSessionLink(session, session.record.sessionId, nextFile);
						if (typeof msg.data.leafId === "string" || msg.data.leafId === null) session.record.leafId = msg.data.leafId;
						if (typeof msg.data.provider === "string") session.record.provider = msg.data.provider;
						if (typeof msg.data.model === "string") {
							session.record.model = msg.data.model;
							session.telemetry = withActiveTelemetryModel(session.telemetry, msg.data.model);
						}
						if (typeof msg.data.thinking === "string") session.record.thinking = msg.data.thinking;
						if (isServiceTier(msg.data.serviceTier)) session.record.serviceTier = msg.data.serviceTier;
						if (
							pending.command === "set_sandbox" &&
							typeof msg.data.enabled === "boolean" &&
							typeof msg.data.source === "string" &&
							typeof msg.data.backend === "string"
						) {
							this.#applyWorkerSandbox(session, {
								enabled: msg.data.enabled,
								source: msg.data.source as WorkerSandboxSnapshot["source"],
								backend: msg.data.backend as WorkerSandboxSnapshot["backend"],
								...(msg.data.locked === true ? { locked: true } : {}),
								...(msg.data.blocked === true ? { blocked: true } : {}),
								...(typeof msg.data.reason === "string" ? { reason: msg.data.reason } : {}),
								...(typeof msg.data.persistedOnDisk === "boolean" ? { persistedOnDisk: msg.data.persistedOnDisk } : {}),
							});
							const { persistedOnDisk: _internalPersistedOnDisk, ...publicData } = msg.data;
							replyData = publicData;
						}
						this.#persistSessionNow(session);
						if (rotated) this.#notifyRelayUpsert(session, true);
					}
				}
				pending.resolve({ command: pending.command ?? "", ...(replyData ? { data: replyData } : {}) });
				return;
			}
			case "context_details.reply": {
				const pending = this.#takePendingRequest<AgentContextDetailsResult>(worker, msg.reqId);
				if (!pending) return;
				if (msg.ok && msg.result) pending.resolve(msg.result);
				else pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent.context_details failed"));
				return;
			}
			case "review.call": {
				const { agentId, sessionId } = session.record;
				const check = this.#options.review?.call(agentId, sessionId, msg.request, session.record.name) ?? Promise.resolve(undefined);
				void check.then(
					reason => this.#sendToWorker(worker, { type: "review.reply", callId: msg.callId, reason }),
					error => this.#sendToWorker(worker, { type: "review.reply", callId: msg.callId, reason: `Review: ${errMsg(error)}` }),
				);
				return;
			}
			case "fff.call": {
				this.#replyBridgeCall(worker, "fff.reply", msg.callId, this.#fffHost.call(msg.method, msg.params));
				return;
			}
			case "agent.http": {
				void this.#handleAgentHttp(session, msg.request).then((response) => {
					this.#sendToWorker(worker, { type: "agent.http_reply", callId: msg.callId, response });
				});
				return;
			}
			case "ingest.open_stream": {
				worker.openIngestStreams.add(msg.sessionId);
				const meta = this.#enrichIngestMeta(session, msg.meta);
				this.#options.ingestBridge?.openStream({
					sessionId: msg.sessionId,
					sessionFile: msg.sessionFile,
					cwd: msg.cwd,
					...(meta ? { meta } : {}),
				});
				return;
			}
			case "ingest.set_meta": {
				const meta = this.#enrichIngestMeta(session, msg.meta) ?? msg.meta;
				this.#options.ingestBridge?.setMeta({ sessionId: msg.sessionId, meta });
				return;
			}
			case "ingest.poke": {
				this.#options.ingestBridge?.poke(msg.sessionId);
				return;
			}
			case "ingest.close_stream": {
				worker.openIngestStreams.delete(msg.sessionId);
				this.#options.ingestBridge?.closeStream(msg.sessionId);
				return;
			}
			case "ingest.herder_run": {
				this.#options.ingestBridge?.herderRun({
					runId: msg.runId,
					journalPath: msg.journalPath,
					...(msg.goalPath ? { goalPath: msg.goalPath } : {}),
					...(msg.planPath ? { planPath: msg.planPath } : {}),
					...(msg.meta ? { meta: msg.meta } : {}),
				});
				return;
			}
			case "ingest.status": {
				const bridge = this.#options.ingestBridge;
				if (!bridge) {
					this.#sendToWorker(worker, {
						type: "ingest.status_reply",
						callId: msg.callId,
						status: { enabled: false, state: "disabled", pendingBytes: 0, trackedStreams: 0 },
					});
					return;
				}
				void bridge.status().then(
					(status) => this.#sendToWorker(worker, { type: "ingest.status_reply", callId: msg.callId, status }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "ingest.status_reply",
							callId: msg.callId,
							status: { enabled: false, state: "offline", pendingBytes: 0, trackedStreams: 0, lastError: errMsg(error) },
						}),
				);
				return;
			}
			case "dream.activity": {
				this.#preemptDreamPeers(msg.cwd, session.record.agentId);
				return;
			}
			case "relay.connect": {
				worker.relayHandleIds.add(msg.handleId);
				this.#options.relayBridge?.onConnect(
					session.record.agentId,
					session.record.sessionId,
					msg.handleId,
					msg.hello,
					(frame) => this.#sendToWorker(worker, { type: "relay.frame", handleId: msg.handleId, frame }),
					(code, reason) =>
						this.#sendToWorker(worker, {
							type: "relay.close",
							handleId: msg.handleId,
							...(code !== undefined ? { code } : {}),
							...(reason !== undefined ? { reason } : {}),
						}),
					(online) => this.#sendToWorker(worker, { type: "relay.state", handleId: msg.handleId, online }),
					(reason) => this.#sendToWorker(worker, { type: "relay.unsupported", handleId: msg.handleId, reason }),
				);
				return;
			}
			case "relay.send": {
				try {
					this.#options.relayBridge?.onSend(msg.handleId, msg.frame);
				} catch (error) {
					const reason = errMsg(error);
					this.#options.log(`refused relay frame from ${session.record.agentId}: ${reason}`);
					worker.relayHandleIds.delete(msg.handleId);
					this.#options.relayBridge?.onDisconnect(msg.handleId);
					this.#sendToWorker(worker, { type: "relay.unsupported", handleId: msg.handleId, reason });
				}
				return;
			}
			case "relay.disconnect": {
				worker.relayHandleIds.delete(msg.handleId);
				this.#options.relayBridge?.onDisconnect(msg.handleId);
				return;
			}
			case "relay.http": {
				const bridge = this.#options.relayBridge;
				if (!bridge?.onHttp) {
					this.#sendToWorker(worker, {
						type: "relay.http_reply",
						callId: msg.callId,
						response: { ok: false, status: 0, error: "relay http bridge unavailable", errorKind: "network" },
					});
					return;
				}
				void bridge.onHttp(msg.options, session.cloud?.sessionId ?? session.record.sessionId, this.#isBotControlled(session)).then(
					(response) => this.#sendToWorker(worker, { type: "relay.http_reply", callId: msg.callId, response }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "relay.http_reply",
							callId: msg.callId,
							response: { ok: false, status: 0, error: errMsg(error), errorKind: "network" },
						}),
				);
				return;
			}
			case "stats.reply": {
				if (typeof msg.rssBytes === "number" && Number.isFinite(msg.rssBytes) && msg.rssBytes >= 0) {
					worker.rssBytes = msg.rssBytes;
				}
				if (typeof msg.heapUsedBytes === "number" && Number.isFinite(msg.heapUsedBytes) && msg.heapUsedBytes >= 0) {
					worker.heapUsedBytes = msg.heapUsedBytes;
				}
				worker.activeOneShotProcesses = msg.activeOneShotProcesses;
				worker.activeServiceProcesses = msg.activeServiceProcesses;
				if (typeof msg.activeDescendants === "number" && Number.isFinite(msg.activeDescendants)) {
					worker.activeDescendants = Math.max(0, Math.floor(msg.activeDescendants));
				}
				const pending = this.#takePendingRequest<boolean>(worker, msg.reqId);
				pending?.resolve(true);
				return;
			}
			case "hibernating": {
				worker.hibernating = true;
				return;
			}
			case "hibernate_declined": {
				worker.activeDescendants = Math.max(0, Math.floor(msg.activeDescendants));
				worker.onHibernateDeclined?.(worker.activeDescendants);
				return;
			}
		}
	}

	/**
	 * Deterministically releases daemon-tracked service PIDs after a worker exits.
	 * Each managed service is its own detached process group (pgid === pid); crash teardown SIGKILLs the
	 * group immediately instead of retaining a PID that could outlive the watchdog sweep and later collide.
	 */
	#releaseServicePids(session: ManagedSession, signal: NodeJS.Signals): void {
		if (session.servicePids.size === 0) return;
		const pids = [...session.servicePids];
		session.servicePids.clear();
		for (const pid of pids) {
			if (!Number.isSafeInteger(pid) || pid <= 1) continue;
			try {
				process.kill(-pid, signal);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code === "ESRCH") continue;
				try {
					process.kill(pid, signal);
				} catch {
					/* already gone */
				}
			}
		}
	}

	#onWorkerExit(session: ManagedSession, worker: LiveWorker, code: number | null, signal: NodeJS.Signals | null): void {
		this.#failCloudTurn(session, `agent host exited (code=${code}, signal=${signal})`);
		const hadRelayHandles = worker.relayHandleIds.size > 0;
		for (const handleId of worker.relayHandleIds) {
			this.#options.relayBridge?.onDisconnect(handleId);
		}
		worker.relayHandleIds.clear();
		if (hadRelayHandles) this.#options.relayBridge?.onCatalogChanged?.();
		for (const sid of worker.openIngestStreams) {
			this.#options.ingestBridge?.closeStream(sid);
		}
		worker.openIngestStreams.clear();

		const exitErr = new NodeError("exited", `agent host exited (code=${code}, signal=${signal})`);
		this.#notifyRunWaitersFail(session.record.agentId, {
			ok: false,
			aborted: worker.stopping || worker.deleting,
			error: worker.initErrorMessage || `agent host exited (code=${code}, signal=${signal})`,
		});
		for (const pending of worker.pendingRequests.values()) {
			clearTimeout(pending.timer);
			if (pending.resolveOnExit) pending.resolve(pending.resolveOnExit());
			else pending.reject(exitErr);
		}
		worker.pendingRequests.clear();
		worker.onHibernateDeclined = undefined;
		worker.rejectReady(new NodeError("exited", `agent host exited before ready (code=${code}, signal=${signal})`));
		worker.releaseDirectoryLease?.();
		worker.releaseDirectoryLease = undefined;

		if (session.worker !== worker) return;
		this.#clearCachedSnapshots(session);
		session.worker = undefined;
		session.telemetry = stripLiveRecent(session.telemetry);
		session.sandboxStatus = undefined;
		this.#options.review?.release(session.record.agentId);
		const cleanExit =
			worker.deleting ||
			worker.hibernating ||
			worker.prewarmedOnly ||
			(worker.evicting && code === 0 && signal === null);
		this.#releaseServicePids(session, cleanExit ? "SIGTERM" : "SIGKILL");

		if (worker.deleting || worker.hostExitEmitted) {
			this.#drainHydrationQueue();
			return;
		}

		// Prewarm-only crash/exit hygiene (Locked Decision #1) & clean hibernation/eviction:
		const isPrewarmExit = worker.prewarmedOnly;
		if (isPrewarmExit || worker.hibernating || (worker.evicting && code === 0 && signal === null)) {
			session.record.runState = "hibernated";
			session.record.updatedAt = Date.now();
			session.pendingRequests.clear();
			this.#closeAskedQuestions(session);
			if (isPrewarmExit) session.exited = undefined;
			if (session.sessionModes && session.sessionModes.length > 0) {
				// Preserve persistent branch modes (`swarm`) on clean hibernation; drop volatile runtime-only modes.
				session.sessionModes = !isPrewarmExit && session.sessionModes.includes("swarm") ? ["swarm"] : [];
			}
			this.#persistSessionNow(session);
			this.#broadcastStatus(session);
			this.#options.onChanged?.();
			this.#drainHydrationQueue();
			return;
		}

		// Unexpected crash (SIGKILL / OOM / fatal error) or explicit stop: RFC-004 §3.3.1 `host_exit`
		const lostRun =
			worker.pendingInitialPrompt ||
			session.record.runState === "running" ||
			session.record.runState === "waiting_input" ||
			session.record.runState === "waiting_approval";
		this.#markSessionInterrupted(session, {
			code,
			signal: signal ?? null,
			lostRun,
			worker,
			...(worker.deferredHydration || worker.pendingInitialPrompt
				? { extensionError: worker.initErrorMessage || `agent host exited (code=${code}, signal=${signal ?? "null"})` }
				: {}),
		});
		this.#drainHydrationQueue();
	}

	#reportAsyncHydrationFailure(session: ManagedSession, error: unknown): void {
		if (this.#disposed || session.cancelled || !this.#sessions.has(session.record.agentId)) return;
		const message = error instanceof Error ? error.message : String(error);
		const worker = session.worker;
		if (worker) {
			if (!worker.extensionErrorEmitted) {
				worker.extensionErrorEmitted = true;
				this.#deliverEvent(session, { type: "extension_error", agentId: session.record.agentId, error: message });
			}
			if (worker.hostExitEmitted) return;
			this.#markSessionInterrupted(session, {
				code: worker.child.exitCode ?? 1,
				signal: null,
				lostRun: true,
				worker,
			});
			killChild(worker.child);
			return;
		}
		if (session.record.runState === "interrupted" && session.exited !== undefined) return;
		this.#markSessionInterrupted(session, { code: 1, signal: null, lostRun: true, extensionError: message });
	}

	#clearCachedSnapshots(session: ManagedSession): void {
		session.latestProcessesState = undefined;
		session.latestOrchestrationState = undefined;
		session.activeChildSessionIds = undefined;
		session.liveChildSessionIds = undefined;
	}

	#cacheSnapshotEvent(session: ManagedSession, event: AgentEventPayload, seq?: number): void {
		if (typeof event.agentId === "string" && event.agentId !== session.record.agentId) return;
		const cached: CachedSnapshotEvent = { event, ...(seq !== undefined ? { seq } : {}) };
		if (event.type === "processes_state") {
			if (Array.isArray((event as { processes?: unknown }).processes)) {
				session.latestProcessesState = cached;
			}
			return;
		}
		if (event.type === "orchestration_state") {
			const snapshot = (event as { snapshot?: { sessionId?: unknown } }).snapshot;
			if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return;
			if (typeof snapshot.sessionId === "string" && snapshot.sessionId !== session.record.sessionId) return;
			session.latestOrchestrationState = cached;
			session.activeChildSessionIds = collectActiveChildSessionIds(snapshot);
		}
	}

	#buildEventFrame(session: ManagedSession, event: AgentEventPayload, seq: number | undefined): NodeEvent | undefined {
		let safeEvent = event;
		const makeFrame = (ev: AgentEventPayload): NodeEvent => ({
			type: "agent.event",
			agentId: session.record.agentId,
			generation: session.record.generation,
			...(seq !== undefined ? { seq } : {}),
			event: ev,
		});
		let frame: NodeEvent = makeFrame(safeEvent);
		// Fast-path small streaming deltas so the 60 Hz token path avoids double JSON.stringify.
		const safeRecord = safeEvent as Record<string, unknown>;
		const isGuaranteedSmallDelta =
			safeEvent.type === "message_update" &&
			typeof safeEvent.delta === "string" &&
			safeEvent.delta.length < 32_768 &&
			Object.keys(safeRecord).every((k) => {
				if (k === "delta") return true;
				const v = safeRecord[k];
				return (
					v === null ||
					v === undefined ||
					typeof v === "number" ||
					typeof v === "boolean" ||
					(typeof v === "string" && v.length <= 512)
				);
			});
		let wireBytes = isGuaranteedSmallDelta ? 0 : Buffer.byteLength(JSON.stringify(frame), "utf8");
		if (wireBytes > MAX_AGENT_EVENT_WIRE_BYTES) {
			const originalType = typeof safeEvent.type === "string" ? safeEvent.type.slice(0, 128) : "unknown";
			const originalBytes = wireBytes;
			if (safeEvent.type === "entry_appended" && safeEvent.entry && typeof safeEvent.entry === "object") {
				const rawEntry = safeEvent.entry as { id?: unknown; type?: unknown; parentId?: unknown };
				if (typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
					safeEvent = {
						type: "entry_appended",
						agentId: session.record.agentId,
						entry: toWireSessionEntry({
							...rawEntry,
							id: rawEntry.id,
							type: rawEntry.type,
							parentId: typeof rawEntry.parentId === "string" ? rawEntry.parentId : null,
						}),
					};
				}
			} else if (safeEvent.type === "extension_error" || safeEvent.type === "error" || safeEvent.type === "notify") {
				safeEvent = {
					type: safeEvent.type,
					agentId: session.record.agentId,
					...(typeof safeEvent.error === "string" ? { error: `${sliceUtf16Safe(safeEvent.error, 4096)}…` } : {}),
					...(typeof safeEvent.message === "string" ? { message: `${sliceUtf16Safe(safeEvent.message, 4096)}…` } : {}),
					...(typeof safeEvent.level === "string" ? { level: safeEvent.level } : {}),
				};
			} else if (safeEvent.type === "message_update" && typeof safeEvent.delta === "string") {
				safeEvent = {
					type: "message_update",
					agentId: session.record.agentId,
					messageId: typeof safeEvent.messageId === "string" ? safeEvent.messageId : "streaming",
					contentIndex: typeof safeEvent.contentIndex === "number" ? safeEvent.contentIndex : 0,
					kind: typeof safeEvent.kind === "string" ? safeEvent.kind : "text_delta",
					delta: `${sliceUtf16Safe(safeEvent.delta, 32_768)}…`,
					...(typeof safeEvent.toolName === "string" ? { toolName: safeEvent.toolName.slice(0, 128) } : {}),
				};
			} else if (safeEvent.type === "bash_execution_update" && typeof safeEvent.delta === "string") {
				safeEvent = {
					type: "bash_execution_update",
					agentId: session.record.agentId,
					...(typeof safeEvent.toolCallId === "string" ? { toolCallId: safeEvent.toolCallId.slice(0, 128) } : {}),
					...(typeof safeEvent.command === "string" ? { command: sliceUtf16Safe(safeEvent.command, 4096) } : {}),
					delta: `${sliceUtf16Safe(safeEvent.delta, 32_768)}…`,
					...(safeEvent.stream === "stdout" || safeEvent.stream === "stderr" ? { stream: safeEvent.stream } : {}),
				};
			} else if (
				safeEvent.type === "message_end" ||
				safeEvent.type === "turn_end" ||
				safeEvent.type === "agent_end" ||
				safeEvent.type === "agent_settled"
			) {
				const rawEntry = safeEvent.entry && typeof safeEvent.entry === "object"
					? (safeEvent.entry as { id?: unknown; type?: unknown; parentId?: unknown })
					: undefined;
				let stubEntry: AgentAttachEntry | undefined;
				if (rawEntry && typeof rawEntry.id === "string" && typeof rawEntry.type === "string") {
					stubEntry = toWireSessionEntry({
						...rawEntry,
						id: rawEntry.id,
						type: rawEntry.type,
						parentId: typeof rawEntry.parentId === "string" ? rawEntry.parentId : null,
					});
				}
				const rawMsg = safeEvent.message && typeof safeEvent.message === "object"
					? (safeEvent.message as { role?: unknown })
					: undefined;
				safeEvent = {
					type: safeEvent.type,
					agentId: session.record.agentId,
					...(stubEntry ? { entry: stubEntry } : {}),
					...(typeof rawMsg?.role === "string" ? { message: { role: rawMsg.role } } : {}),
					...(typeof safeEvent.aborted === "boolean" ? { aborted: safeEvent.aborted } : {}),
				};
			} else if (safeEvent.type === "orchestration_state" && safeEvent.snapshot && typeof safeEvent.snapshot === "object") {
				const compacted = compactOrchestrationSnapshotForFrame(safeEvent.snapshot, (snapshot) =>
					Buffer.byteLength(
						JSON.stringify(makeFrame({ type: "orchestration_state", agentId: session.record.agentId, snapshot })),
						"utf8",
					) <= MAX_AGENT_EVENT_WIRE_BYTES,
				);
				if (compacted) {
					safeEvent = { type: "orchestration_state", agentId: session.record.agentId, snapshot: compacted };
				}
			} else if (safeEvent.type === "processes_state" && Array.isArray(safeEvent.processes)) {
				const rows = [...safeEvent.processes];
				while (
					rows.length > 0 &&
					Buffer.byteLength(
						JSON.stringify(makeFrame({ type: "processes_state", agentId: session.record.agentId, processes: rows })),
						"utf8",
					) > MAX_AGENT_EVENT_WIRE_BYTES
				) {
					rows.pop();
				}
				safeEvent = { type: "processes_state", agentId: session.record.agentId, processes: rows };
			}
			frame = makeFrame(safeEvent);
			wireBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
			if (wireBytes > MAX_AGENT_EVENT_WIRE_BYTES) {
				// Emit a compact resync/truncation marker carrying `seq` so sequence numbers stay contiguous
				// without silently dropping frames and creating sequence gaps on attached peers.
				safeEvent = {
					type: "event_truncated",
					agentId: session.record.agentId,
					originalType,
					byteLength: originalBytes,
					resync: true,
					...(session.record.leafId ? { leafId: session.record.leafId } : {}),
				};
				frame = makeFrame(safeEvent);
				wireBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
				this.#options.log(
					`truncated oversized agent.event (${originalType}, ${originalBytes} bytes > ${MAX_AGENT_EVENT_WIRE_BYTES}) for ${session.record.agentId} to protect shared E2E channel`,
				);
				if (wireBytes > MAX_AGENT_EVENT_WIRE_BYTES) {
					return undefined;
				}
			}
		}
		return frame;
	}

	#deliverEvent(session: ManagedSession, event: AgentEventPayload): void {
		let hasOpenPeer = false;
		for (const peer of session.attachments) {
			if (!peer.closed) {
				hasOpenPeer = true;
				break;
			}
		}
		if (!hasOpenPeer) {
			this.#cacheSnapshotEvent(session, event);
			return;
		}
		const nextSeq = session.eventSeq + 1;
		const frame = this.#buildEventFrame(session, event, nextSeq);
		if (!frame) return;
		session.eventSeq = nextSeq;
		this.#cacheSnapshotEvent(session, event, nextSeq);
		for (const peer of session.attachments) {
			if (!peer.closed) peer.send(frame);
		}
	}

	#replayCachedSnapshots(session: ManagedSession, peer: AgentPeer): void {
		const cached = [session.latestOrchestrationState, session.latestProcessesState]
			.filter((entry): entry is CachedSnapshotEvent => Boolean(entry))
			.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		for (const entry of cached) {
			const frame = this.#buildEventFrame(session, entry.event, entry.seq);
			if (!frame) continue;
			if (!peer.closed) peer.send(frame);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Public RPC methods (`agent.*`)

	async #spawnSession(
		peer: AgentPeer | undefined,
		setup: {
			kind: AgentKind;
			agentId: string;
			sessionId: string;
			cwd: string;
			realCwd: string;
			placed: Placement | undefined;
			extraRecord: Partial<CatalogAgentRecord>;
			maxTurns?: number;
			/** Durable Cloud controller bounds, installed BEFORE any hydration (P0 pre-hydration bounds). */
			cloud?: CloudAgentSessionBinding;
			onFailCleanup?: () => void;
		},
		params: {
			name?: string;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			language?: string;
			clientNonce?: string;
			autoAttach?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
			sandbox?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
		// Re-check synchronously immediately before inserting to close any async TOCTOU window (e.g. git identity probe).
		if (this.#sessions.has(setup.agentId)) {
			setup.onFailCleanup?.();
			throw new NodeError("conflict", `agent ${setup.agentId} already exists`);
		}
		if (this.#sessions.size >= this.maxCatalogAgents) {
			setup.onFailCleanup?.();
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		const now = Date.now();
		const deferHydration = params.deferHydration === true;
		const attached = Boolean(params.autoAttach && peer);
		const record: CatalogAgentRecord = {
			agentId: setup.agentId,
			sessionId: setup.sessionId,
			rootSessionId: setup.sessionId,
			sessionIds: [setup.sessionId],
			kind: setup.kind,
			cwd: setup.cwd,
			realCwd: setup.realCwd,
			...(params.name ? { name: params.name } : {}),
			archived: false,
			pinned: false,
			generation: 0,
			leafId: null,
			...(params.provider ? { provider: params.provider } : {}),
			...(params.model ? { model: params.model } : {}),
			...(params.thinking ? { thinking: params.thinking } : {}),
			...(params.serviceTier && isServiceTier(params.serviceTier) ? { serviceTier: params.serviceTier } : {}),
			...setup.extraRecord,
			createdAt: now,
			updatedAt: now,
			runState: deferHydration && params.initialPrompt ? "running" : "hibernated",
		};
		if (record.face === undefined) {
			const face = this.#assignFace(record);
			if (face !== undefined) record.face = face;
		}
		const session = this.#makeSession(record, setup.placed);
		const normalizedLanguage = normalizeAgentLanguage(params.language);
		if (normalizedLanguage) session.initialLanguage = normalizedLanguage;
		// P0 (Astra 6.3): durable Cloud bounds must be live before `#ensureHydrated` spawns the
		// worker, otherwise the first turn runs with the worker's default (unbounded) launch.
		if (setup.cloud) session.cloud = { ...setup.cloud, agentId: setup.agentId, sessionId: setup.sessionId };
		// RFC-013: apply explicit `agent.spawn` `sandbox` override immediately and persist to SQLite,
		// while preserving non-bypassable Bot `execFloor` (`read-only` / `propose-only`) locks.
		const lockedByExecFloor =
			session.cloud?.execFloor === "read-only" || session.cloud?.execFloor === "propose-only";
		if (setup.kind === "agent" && typeof params.sandbox === "boolean" && !lockedByExecFloor) {
			session.sandboxEnabled = params.sandbox;
			session.sandboxPendingOverride = params.sandbox;
		}
		const initialMessageId = params.initialPrompt?.messageId;
		const spawnRememberEntry: RememberedMessageEntry | undefined = initialMessageId
			? {
					id: initialMessageId,
					response: { command: "prompt" },
					spawn: {
						...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
						...(attached ? { attached: true } : {}),
						promptAccepted: true,
					},
				}
			: undefined;
		if (deferHydration && spawnRememberEntry) {
			this.#rememberMessage(session, spawnRememberEntry);
		}
		this.#sessions.set(setup.agentId, session);
		this.#recordSessionLink(session, setup.sessionId);
		if (attached && peer) session.attachments.add(peer);
		this.#persistSessionNow(session);
		if (setup.kind === "agent") {
			const db = this.#openDb(false);
			if (db) {
				try {
					bindWorktreeAllocation(db, {
						agentId: setup.agentId,
						sessionId: setup.sessionId,
						realCwd: setup.realCwd,
						...(setup.cloud?.allocationId ? { allocationId: setup.cloud.allocationId } : {}),
					});
				} catch {
					/* best effort */
				}
			}
		}

		const broadcastCreated = (info: AgentInfo) => {
			this.#options.broadcast(
				{ type: "agent.created", agent: info, ...(params.clientNonce ? { clientNonce: params.clientNonce } : {}) },
				peer,
			);
			this.#notifyRelayUpsert(session, true);
		};

		const hydrateOpts: HydrateOptions = {
			...(setup.maxTurns ? { maxTurns: setup.maxTurns } : {}),
			...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
		};

		if (deferHydration) {
			broadcastCreated(this.#info(session));
			void this.#ensureHydrated(session, { ...hydrateOpts, queueIfFull: true, deferredHydration: true }).catch((error) => {
				this.#reportAsyncHydrationFailure(session, error);
			});
			return {
				agent: this.#info(session),
				...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
				attached,
				promptAccepted: Boolean(params.initialPrompt),
				...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
			};
		}

		let resolveInitialCmd: ((value: { response: AgentCommandResponse; agent?: AgentInfo }) => void) | undefined;
		let rejectInitialCmd: ((error: unknown) => void) | undefined;
		if (initialMessageId) {
			const cmdPromise = new Promise<{ response: AgentCommandResponse; agent?: AgentInfo }>((res, rej) => {
				resolveInitialCmd = res;
				rejectInitialCmd = rej;
			});
			// Prevent unhandled rejection when no concurrent `agent.command` is awaiting this promise.
			cmdPromise.catch(() => {});
			session.inFlightMessages.set(initialMessageId, cmdPromise);
		}

		try {
			await this.#ensureHydrated(session, hydrateOpts);
		} catch (error) {
			if (initialMessageId) session.inFlightMessages.delete(initialMessageId);
			if (error instanceof NodeError && error.code === "busy_queued") {
				if (spawnRememberEntry) {
					this.#rememberMessage(session, spawnRememberEntry);
					this.#persistSessionNow(session);
				}
				rejectInitialCmd?.(error);
				broadcastCreated(this.#info(session));
				throw error;
			}
			rejectInitialCmd?.(error);
			this.#sessions.delete(setup.agentId);
			this.#options.review?.release(setup.agentId);
			this.#bySessionId.delete(setup.sessionId);
			this.#sessionIndex.delete(setup.sessionId);
			this.#markSessionDeleted(setup.agentId);
			this.#markIndexDeleted(setup.sessionId);
			setup.onFailCleanup?.();
			// Roll back the allocation binding too: `bindWorktreeAllocation` above already
			// pointed the allocation at this stillborn session, and `#deleteBatch`'s detach
			// would only run through `delete()`. Without this the row stays `active`-bound to a
			// session that never existed (P1-4). `detachAllocationsForDeletedSessions` re-checks
			// survivors/ops/controllers, so a shared allocation is rebound, never stranded.
			this.#flushDirtyCatalog({
				detachAllocations: {
					deletedAgentIds: new Set([setup.agentId]),
					deletedSessionIds: new Set([setup.sessionId]),
					deletedRealCwds: new Set([setup.realCwd]),
				},
			});
			throw error;
		}

		if (spawnRememberEntry && initialMessageId) {
			this.#rememberMessage(session, spawnRememberEntry);
			this.#persistSessionNow(session);
			session.inFlightMessages.delete(initialMessageId);
			resolveInitialCmd?.(this.#commandReply(session, spawnRememberEntry.response));
		}

		const info = this.#info(session);
		broadcastCreated(info);
		return {
			agent: info,
			...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			...(attached ? { attached: true } : {}),
			...(params.initialPrompt ? { promptAccepted: true } : {}),
			...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
		};
	}

	#onSessionIdle: ((agentId: string) => void) | undefined;
	#onCloudTurnFailed: ((agentId: string, opId?: string, reason?: string) => void) | undefined;
	#onOwnerHint:
		| ((agentId: string, command: AgentCommand) => Promise<{ response: AgentCommandResponse; agent?: AgentInfo }>)
		| undefined;
	#onAgentQuestionAsked:
		| ((agentId: string, requestId: string, questions: AgentQuestion[]) => void)
		| undefined;
	#onAgentQuestionClosed:
		| ((agentId: string, requestId: string, close: AgentQuestionClose) => void)
		| undefined;

	setOnSessionIdle(callback: ((agentId: string) => void) | undefined): void {
		this.#onSessionIdle = callback;
	}

	setOnCloudTurnFailed(callback: ((agentId: string, opId?: string, reason?: string) => void) | undefined): void {
		this.#onCloudTurnFailed = callback;
	}

	setOnAgentQuestionAsked(
		callback: ((agentId: string, requestId: string, questions: AgentQuestion[]) => void) | undefined,
	): void {
		this.#onAgentQuestionAsked = callback;
	}

	setOnAgentQuestionClosed(
		callback: ((agentId: string, requestId: string, close: AgentQuestionClose) => void) | undefined,
	): void {
		this.#onAgentQuestionClosed = callback;
	}

	setOnOwnerHint(
		callback:
			| ((agentId: string, command: AgentCommand) => Promise<{ response: AgentCommandResponse; agent?: AgentInfo }>)
			| undefined,
	): void {
		this.#onOwnerHint = callback;
	}

	/** Whether a session currently has an active or queued turn (idle dispatch must wait). */
	isCloudTurnBusy(agentId: string): boolean {
		const session = this.#sessions.get(agentId);
		if (!session) return true;
		if (session.cloudTurnActive) return true;
		const rs = session.record.runState;
		if (rs === "running" || rs === "waiting_input" || rs === "waiting_approval" || rs === "queued") return true;
		if (session.worker?.inTurn) return true;
		return false;
	}

	/** Reads the active Cloud turn marker WITHOUT clearing it (safe pre-snapshot for usage deltas). */
	peekCloudTurn(agentId: string): { humanHinted: boolean; admissionId?: string; botEpoch?: number; opId?: string } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session?.cloudTurnActive) return undefined;
		const humanHinted = session.cloudTurnHumanHinted === true;
		const admissionId = session.cloudTurnAdmissionId;
		const botEpoch = session.runningTurnEpoch;
		const opId = session.cloudTurnOpId;
		return { humanHinted, ...(admissionId ? { admissionId } : {}), ...(botEpoch !== undefined ? { botEpoch } : {}), ...(opId ? { opId } : {}) };
	}

	/** Snapshot of the agent's finished-turn counters, read with a Cloud turn's usage before its summary. */
	peekTurnOutcome(agentId: string): { completedTurn: number; failedTurn?: FailedTurn } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session) return undefined;
		return {
			completedTurn: session.record.completedTurn ?? 0,
			...(session.record.failedTurn ? { failedTurn: session.record.failedTurn } : {}),
		};
	}

	/** Atomically clears a Cloud turn marker and notifies the daemon's per-opId `turn_failed` emitter once. */
	#failCloudTurn(session: ManagedSession, reason?: string): boolean {
		if (!session.cloudTurnActive) return false;
		const failedOpId = session.cloudTurnOpId;
		session.cloudTurnActive = false;
		session.cloudTurnHumanHinted = undefined;
		session.cloudTurnAdmissionId = undefined;
		session.cloudTurnOpId = undefined;
		session.runningTurnEpoch = undefined;
		this.#onCloudTurnFailed?.(session.record.agentId, failedOpId, reason);
		return true;
	}

	/** Consumes the completion marker for an in-flight Cloud turn (returns undefined for Human turns). */
	consumeCloudTurn(agentId: string): { humanHinted: boolean; admissionId?: string; botEpoch?: number; opId?: string } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session?.cloudTurnActive) return undefined;
		const humanHinted = session.cloudTurnHumanHinted === true;
		const admissionId = session.cloudTurnAdmissionId;
		const botEpoch = session.runningTurnEpoch;
		const opId = session.cloudTurnOpId;
		session.cloudTurnActive = false;
		session.cloudTurnHumanHinted = undefined;
		session.cloudTurnAdmissionId = undefined;
		session.cloudTurnOpId = undefined;
		session.runningTurnEpoch = undefined;
		return { humanHinted, ...(admissionId ? { admissionId } : {}), ...(botEpoch !== undefined ? { botEpoch } : {}), ...(opId ? { opId } : {}) };
	}

	/** Sends a data-only Cloud follow-up/Owner Hint prompt IPC (never a mid-turn SDK steer). */
	async sendCloudPrompt(
		agentId: string,
		params: {
			message: string;
			images?: AgentImage[];
			botEpoch?: number;
			dataOnly?: boolean;
			resetMaxTurns?: boolean;
			humanHinted?: boolean;
			admissionId?: string;
			opId?: string;
		},
	): Promise<AgentCommandResponse> {
		const session = this.#requireAgent(agentId);
		// P1-4: reserve the single in-flight Cloud turn BEFORE awaiting hydration so a second
		// concurrent dispatch during one cold wake cannot also enter this session.
		if (session.cloudTurnActive) throw new NodeError("busy", `agent ${agentId} already has a Cloud turn in flight`);
		session.cloudTurnActive = true;
		session.cloudTurnAdmissionId = params.admissionId;
		session.cloudTurnOpId = params.opId;
		session.runningTurnEpoch = params.botEpoch ?? session.cloud?.botEpoch ?? 0;
		session.cloudTurnHumanHinted = params.humanHinted === true;
		try {
			// Hydration/startup timeout and missing-worker failures take the exact same per-opId
			// failure path as prompt IPC timeout/rejection (`#onCloudTurnFailed` -> daemon atomic
			// settle + `turn_failed` exactly once); never let a startup timeout settle early
			// without `turn_failed`.
			if (session.hydrating) await session.hydrating.catch(() => {});
			await this.#ensureHydrated(session, { queueIfFull: true });
			const worker = session.worker;
			if (!worker) throw new NodeError("exited", `agent ${agentId} worker is not running`);
			const command: AgentCommand = {
				type: "prompt",
				message: params.message,
				...(params.images ? { images: params.images } : {}),
			};
			return await this.#sendWorkerRequest<AgentCommandResponse>(
				worker,
				"cmd",
				(reqId) => ({
					type: "command",
					reqId,
					command,
					cloudTurn: {
						dataOnly: params.dataOnly !== false,
						...(params.resetMaxTurns ? { resetMaxTurns: true } : {}),
						...(params.botEpoch !== undefined ? { botEpoch: params.botEpoch } : {}),
					},
				}),
				{ command: "prompt", timeoutError: "agent prompt timed out", timeoutMs: process.env.PIKA_NODE_AGENT_COMMAND_TIMEOUT_MS ? Math.max(1, Math.floor(Number(process.env.PIKA_NODE_AGENT_COMMAND_TIMEOUT_MS) || 0)) || undefined : undefined },
			);
		} catch (error) {
			// Any post-reservation failure (hydration/startup timeout, worker missing, prompt IPC
			// rejection/timeout, worker exit racing the reply) settles the Cloud turn as failed
			// exactly once by opId. `#failCloudTurn` is idempotent via the active marker.
			this.#failCloudTurn(session, error instanceof Error ? error.message : String(error));
			throw error;
		}
	}

	/** Sets/replaces the Cloud controller binding for a controlled session (daemon is the sole writer). */
	setCloudBinding(agentId: string, binding: CloudAgentSessionBinding | undefined): void {
		const session = this.#sessions.get(agentId);
		if (!session) return;
		session.sandboxStatus = undefined;
		if (binding) {
			session.cloud = binding;
			if (binding.projectId !== undefined && session.record.projectId !== binding.projectId) {
				session.record.projectId = binding.projectId;
				session.record.updatedAt = Date.now();
				this.#persistSessionNow(session);
			}
		} else {
			delete session.cloud;
		}
	}

	getCloudBinding(agentId: string): CloudAgentSessionBinding | undefined {
		return this.#sessions.get(agentId)?.cloud;
	}

	/** The daemon is the sole authority on whether a Bot currently controls this session. */
	#isBotControlled(session: ManagedSession): boolean {
		return Boolean(session.cloud?.botId || session.cloud?.controllerActor?.startsWith("actor:bot:"));
	}

	findByAgentId(agentId: string): { agentId: string; sessionId: string; runState: AgentRunState; cloud?: CloudAgentSessionBinding } | undefined {
		const session = this.#sessions.get(agentId);
		if (!session) return undefined;
		return {
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			runState: session.record.runState,
			...(session.cloud ? { cloud: session.cloud } : {}),
		};
	}

	broadcastAgentStatus(agentId: string): void {
		const session = this.#sessions.get(agentId);
		if (!session) return;
		this.#broadcastStatus(session);
	}

	findBySessionId(sessionId: string): { agentId: string; sessionId: string; runState: AgentRunState; cloud?: CloudAgentSessionBinding } | undefined {
		const session = this.#bySessionId.get(sessionId) ?? [...this.#sessions.values()].find((s) => s.record.sessionId === sessionId);
		if (!session) return undefined;
		return {
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			runState: session.record.runState,
			...(session.cloud ? { cloud: session.cloud } : {}),
		};
	}

	/** Stops a controlled session's active worker turn/descendants while preserving its binding. */
	stopCloudSession(sessionId: string, signal: AgentSignal = "SIGTERM"): { agentId?: string; stopped: boolean } {
		const located = this.#bySessionId.get(sessionId) ?? [...this.#sessions.values()].find((s) => s.record.sessionId === sessionId);
		if (!located) return { stopped: false };
		const agentId = located.record.agentId;
		if (located.worker) {
			located.worker.stopping = true;
			killChild(located.worker.child, signal);
		}
		located.cloudTurnActive = false;
		located.cloudTurnHumanHinted = undefined;
		located.cloudTurnAdmissionId = undefined;
		located.cloudTurnOpId = undefined;
		located.runningTurnEpoch = undefined;
		return { agentId, stopped: true };
	}

	/** Stops active Bot-controlled turns whose immutable running turn epoch is `< minEpoch` (RFC-015 §4.1). */
	stopBotTurnsBelowEpoch(botId: string, minEpoch: number): { stopped: number; preserved: number; stoppedAgentIds: string[] } {
		let stopped = 0;
		let preserved = 0;
		const stoppedAgentIds: string[] = [];
		for (const session of this.#sessions.values()) {
			const cloud = session.cloud;
			if (!cloud || cloud.botId !== botId) continue;
			const turnEpoch = session.runningTurnEpoch ?? cloud.botEpoch ?? 0;
			const active = Boolean(session.worker && !session.worker.hibernating && !session.worker.evicting);
			if (!active) continue;
			if (turnEpoch < minEpoch) {
				session.worker!.stopping = true;
				killChild(session.worker!.child, "SIGTERM");
				session.cloudTurnActive = false;
				session.cloudTurnHumanHinted = undefined;
				session.runningTurnEpoch = undefined;
				stopped++;
				stoppedAgentIds.push(session.record.agentId);
			} else {
				preserved++;
			}
		}
		return { stopped, preserved, stoppedAgentIds };
	}

	/** Gracefully stops a session's worker and managed processes before a Bot re-assign restart. */
	async quiesceSessionForReassign(agentId: string): Promise<void> {
		const session = this.#sessions.get(agentId);
		if (!session) return;
		if (session.hydrating) await session.hydrating.catch(() => {});
		if (session.worker) {
			session.worker.evicting = true;
			await stopWorkerGracefully(session.worker, this.#options.log, 3_000);
			session.worker = undefined;
			this.#clearCachedSnapshots(session);
			session.telemetry = stripLiveRecent(session.telemetry);
			session.record.runState = "hibernated";
			session.record.updatedAt = Date.now();
			this.#persistSessionNow(session);
			this.#broadcastStatus(session);
		}
		for (const pid of [...session.servicePids]) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				/* gone */
			}
		}
		session.servicePids.clear();
		// Clear transient memory_pin mode flag; worker-side memoryExtension scopes JSONL `pika-memory`
		// pins by `host.config.projectId` and re-fetches whenever `Assign`/`Take over` changes project.
		session.sessionModes = (session.sessionModes ?? []).filter((mode) => mode !== "memory_pin");
	}

	/** Spawns a fresh bounded worker from the updated `agent_controllers` binding (Assign restart). */
	async restartWorkerForCloud(agentId: string): Promise<void> {
		const session = this.#sessions.get(agentId);
		if (!session) throw new NodeError("not_found", `no agent ${agentId}`);
		const releaseUse = this.#acquireUseLeases(this.#sessionLeasePaths(session));
		try {
			if (session.worker) {
				await this.#evictWorker(session, { force: true });
			}
			session.cancelled = false;
			await this.#ensureHydrated(session, { queueIfFull: true });
		} finally {
			releaseUse();
		}
	}

	/** Evicts every worker gracefully (used by safe hard reset to quiesce all worker `ModelRuntime`s). */
	async quiesceAllWorkers(): Promise<void> {
		const evictions: Promise<boolean>[] = [];
		for (const session of this.#sessions.values()) {
			if (session.worker) evictions.push(this.#evictWorker(session, { force: true }));
			if (session.hydrating) await session.hydrating.catch(() => {});
			if (session.worker && !evictions.length) evictions.push(this.#evictWorker(session, { force: true }));
		}
		await Promise.allSettled(evictions);
	}

	/** Spawns a Cloud-controlled core `kind: "agent"` session (same directory, no JSONL moves). */
	async spawnCloudControlled(
		params: {
			agentId?: string;
			name?: string;
			cwd: string;
			allowManagedRoot?: boolean;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
			sandbox?: boolean;
			maxTurns?: number;
			cloud: CloudAgentSessionBinding;
			/** Pre-allocated session id so the daemon can commit controller+receipt BEFORE hydration (P1-3). */
			sessionId?: string;
		},
	): Promise<Results["agent.spawn"]> {
		const spawnScope = { kind: "agent" as const };
		const resolvedAgentId = params.agentId ?? newId();
		if (this.#sessions.size >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		return await this.#runReservedSpawn(resolvedAgentId, spawnScope, params.initialPrompt?.messageId, async () => {
			const releaseUse = this.#acquireUseLeases([
				params.cwd,
				join(this.#options.paths.home, "agent-scratch", resolvedAgentId),
				join(this.#options.paths.home, "agent-tmp", resolvedAgentId),
			]);
			try {
				if (!params.allowManagedRoot) {
					assertAllowedNodePath(params.cwd, {
						nodeHome: this.#options.paths.home,
						uploadsDir: this.#options.paths.uploads,
						...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
					});
				} else if (!existsSync(params.cwd)) {
					mkdirSync(params.cwd, { recursive: true, mode: 0o700 });
					chmodSync(params.cwd, 0o700);
				}
				let stat;
				try {
					stat = statSync(params.cwd);
				} catch {
					throw new NodeError("not_found", `no directory ${params.cwd}`);
				}
				if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${params.cwd} is not a directory`);
				const realCwd = safeRealpath(params.cwd);
				const project = await resolveDirectoryProjectIdentity(realCwd, this.#nodeId());
				const result = await this.#spawnSession(
					undefined,
					{
						kind: "agent",
						agentId: resolvedAgentId,
						sessionId: params.sessionId ?? `sess_${randomBytes(12).toString("hex")}`,
						cwd: params.cwd,
						realCwd,
						placed: this.#options.place(realCwd),
						extraRecord: {
							...(project ? { projectKey: project.projectKey, projectName: project.projectName, projectRoot: realCwd } : {}),
							...(params.cloud.projectId !== undefined ? { projectId: params.cloud.projectId } : {}),
						},
						...(params.maxTurns ? { maxTurns: params.maxTurns } : {}),
						cloud: params.cloud,
					},
					{
						...(params.name ? { name: params.name } : {}),
						...(params.provider ? { provider: params.provider } : {}),
						...(params.model ? { model: params.model } : {}),
						...(params.thinking ? { thinking: params.thinking } : {}),
						...(params.serviceTier ? { serviceTier: params.serviceTier } : {}),
						...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
						...(params.deferHydration ? { deferHydration: true } : {}),
						...(typeof params.sandbox === "boolean" ? { sandbox: params.sandbox } : {}),
					},
				);
				return result;
			} finally {
				releaseUse();
			}
		});
	}

	/** Publishes a Cloud agent's status fast-path (hibernated sessions served without cold-booting a worker). */
	async cloudStatus(agentId: string): Promise<Record<string, unknown>> {
		const session = this.#sessions.get(agentId);
		if (!session) throw new NodeError("not_found", `no agent ${agentId}`);
		const lastSummary = await this.readLatestAssistantTextAsync(agentId);
		return {
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			runState: this.#shownState(session),
			...(session.cloud ? { controllerGeneration: session.cloud.controllerGeneration } : {}),
			...(lastSummary ? { lastSummary } : {}),
			...(session.record.sessionFile ? { sessionFile: session.record.sessionFile } : {}),
		};
	}

	async spawn(
		peer: AgentPeer | undefined,
		params: Requests["agent.spawn"],
	): Promise<Results["agent.spawn"]> {
		const { profile, ...base } = params;
		if (profile.kind === "conversation") {
			throw new NodeError("unsupported", "Local node conversations have been removed; use Cloud Conversations");
		}
		const spawnScope = { kind: "agent" as const };
		const joined = this.#joinExistingSpawn(peer, spawnScope, base);
		if (joined) return await joined;
		const resolvedAgentId = base.agentId ?? newId();
		if (this.#sessions.size >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		return await this.#runReservedSpawn(resolvedAgentId, spawnScope, base.initialPrompt?.messageId, async () => {
			const cwd = profile.cwd;
			assertAllowedNodePath(cwd, {
				nodeHome: this.#options.paths.home,
				uploadsDir: this.#options.paths.uploads,
				...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
			});
			const releaseUse = this.#acquireUseLeases([
				cwd,
				join(this.#options.paths.home, "agent-scratch", resolvedAgentId),
				join(this.#options.paths.home, "agent-tmp", resolvedAgentId),
			]);
			try {
				let stat;
				try {
					stat = statSync(cwd);
				} catch {
					throw new NodeError("not_found", `no directory ${cwd}`);
				}
				if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${cwd} is not a directory`);

				const realCwd = safeRealpath(cwd);

				const project = await resolveDirectoryProjectIdentity(realCwd, this.#nodeId());
				return await this.#spawnSession(
					peer,
					{
						kind: "agent",
						agentId: resolvedAgentId,
						sessionId: `sess_${randomBytes(12).toString("hex")}`,
						cwd,
						realCwd,
						placed: this.#options.place(realCwd),
						extraRecord: {
							projectKey: project.projectKey,
							projectName: project.projectName,
							projectRoot: project.projectRoot,
							...(base.projectId !== undefined ? { projectId: base.projectId } : {}),
						},
					},
					base,
				);
			} finally {
				releaseUse();
			}
		});
	}

	/**
	 * Silent typing-triggered hibernated pre-warm (`"agent.prewarm"`, Locked Decision #1):
	 * Never evicts, never queues (`#hydrationQueue`), never throws `busy_queued`.
	 */
	prewarm(agentId: string): { status: AgentPrewarmStatus; agentId: string } {
		const session = this.#requireAgent(agentId);
		if (session.hydrating) return { status: "hydrating", agentId };
		if (isWorkerActive(session.worker)) return { status: "already_warm", agentId };
		if (
			this.#disposed ||
			session.record.archived ||
			session.record.runState !== "hibernated" ||
			session.interruptedByRestart ||
			session.evictPromise
		) {
			return { status: "skipped_state", agentId };
		}
		if (!this.#hasPrewarmHeadroom()) return { status: "skipped_headroom", agentId };
		const releasePrewarmLease = this.#acquireUseLeases(this.#sessionLeasePaths(session));

		session.prewarmPromoted = false;
		session.cancelled = false;
		const run = (async () => {
			await new Promise<void>((res) => setImmediate(res));
			if (this.#disposed || session.cancelled || !this.#sessions.has(session.record.agentId) || session.record.archived) {
				return;
			}
			if (isWorkerActive(session.worker)) {
				await session.worker.readyPromise;
				return;
			}
			await this.#spawnWorkerFor(session, { prewarm: !session.prewarmPromoted });
		})().finally(() => {
			if (session.hydrating === run) session.hydrating = undefined;
			releasePrewarmLease();
		});
		session.hydrating = run;
		void run.catch((error) => {
			this.#options.log(`prewarm failed for ${session.record.agentId}: ${error instanceof Error ? error.message : String(error)}`);
			if (!session.worker && !session.prewarmPromoted && this.#sessions.has(session.record.agentId)) {
				if (session.record.runState !== "hibernated") {
					session.record.runState = "hibernated";
					session.record.updatedAt = Date.now();
					this.#persistSessionNow(session);
					this.#broadcastStatus(session);
				}
			}
		});
		return { status: "hydrating", agentId };
	}

	#requireAgent(agentId: string): ManagedSession {
		const session = this.#sessions.get(agentId);
		if (!session) throw new NodeError("not_found", `no agent ${agentId}`);
		return session;
	}

	#indexLineageFromIndex(index: SessionFileIndex): void {
		if (!index.headerId) return;
		let added = false;
		if (index.parentSession && index.parentSession !== index.headerId) {
			this.#markLineageEdge(index.parentSession, index.headerId, index.filePath);
			added = true;
		}
		for (const edge of index.links) {
			if (edge.childId && edge.childId !== index.headerId) {
				this.#markLineageEdge(index.headerId, edge.childId, edge.childFile);
				added = true;
			}
		}
		if (added) this.#scheduleCatalogFlush();
	}

	#prepareAttachReplyMeta(
		session: ManagedSession,
		leafId: string | null,
		pendingRequests: PendingAgentUIRequest[],
	): {
		agent?: AgentInfo;
		availableCommands?: AgentSlashCommand[];
		shellBytes: number;
	} {
		const measureShell = (agent: AgentInfo | undefined, availableCommands: AgentSlashCommand[] | undefined): number =>
			REPLY_WRAPPER_OVERHEAD_BYTES +
			utf8Length(
				JSON.stringify({
					generation: session.record.generation,
					sessionId: session.record.sessionId,
					leafId,
					entries: [],
					hasMoreBefore: false,
					resync: false,
					runState: this.#shownState(session),
					pendingRequests,
					...(agent ? { agent } : {}),
					...(availableCommands ? { availableCommands } : {}),
				}),
			);

		let agent: AgentInfo | undefined = this.#info(session);
		let availableCommands = session.availableCommands;
		const shellSoftTarget = MAX_AGENT_REPLY_WIRE_BYTES - ATTACH_MIN_ENTRIES_HEADROOM_BYTES;
		let shellBytes = measureShell(agent, availableCommands);

		// Avoid duplicating large `pendingRequests` inside `agent` when metadata would crowd entries;
		// both N and N-1 Web clients overwrite `agent.pendingRequests` from top-level `pendingRequests`.
		if (shellBytes > shellSoftTarget && pendingRequests.length > 0 && agent.pendingRequests.length > 0) {
			agent = { ...agent, pendingRequests: [] };
			shellBytes = measureShell(agent, availableCommands);
		}
		if (shellBytes > shellSoftTarget) {
			const agentBytes = utf8Length(JSON.stringify(agent));
			const maxAgentBytes = Math.max(4_096, shellSoftTarget - (shellBytes - agentBytes));
			agent = compactAgentInfo(agent, maxAgentBytes);
			shellBytes = measureShell(agent, availableCommands);
		}
		if (shellBytes > shellSoftTarget && availableCommands) {
			availableCommands = undefined;
			shellBytes = measureShell(agent, availableCommands);
		}
		if (shellBytes > MAX_AGENT_REPLY_WIRE_BYTES && agent) {
			agent = compactAgentInfo(agent, 2_048);
			shellBytes = measureShell(agent, availableCommands);
		}
		if (shellBytes > MAX_AGENT_REPLY_WIRE_BYTES && agent) {
			agent = undefined;
			shellBytes = measureShell(agent, availableCommands);
		}
		return {
			...(agent ? { agent } : {}),
			...(availableCommands ? { availableCommands } : {}),
			shellBytes,
		};
	}

	async attach(
		peer: AgentPeer,
		params: { agentId: string; afterEntryId?: string; limit?: number },
	): Promise<{
		generation: number;
		sessionId: string;
		leafId: string | null;
		entries: AgentAttachEntry[];
		hasMoreBefore: boolean;
		resync: boolean;
		runState: AgentRunState;
		pendingRequests: PendingAgentUIRequest[];
		agent?: AgentInfo;
		availableCommands?: AgentSlashCommand[];
	}> {
		const session = this.#requireAgent(params.agentId);
		const limit = Math.min(Math.max(1, params.limit ?? 200), LIMITS.maxAgentPageLimit);
		const pendingRequests = [...session.pendingRequests.values()];
		let entries: AgentAttachEntry[] = [];
		let hasMoreBefore = false;
		let resync = false;
		let latestLeaf = session.record.leafId ?? null;

		const estimatedMeta = this.#prepareAttachReplyMeta(session, latestLeaf, pendingRequests);
		if (estimatedMeta.shellBytes > MAX_AGENT_REPLY_WIRE_BYTES) {
			throw new NodeError(
				"too_large",
				`agent.attach reply metadata exceeds wire budget (${estimatedMeta.shellBytes} > ${MAX_AGENT_REPLY_WIRE_BYTES})`,
			);
		}
		// Reserve a small slack for leafId / sessionName / sessionModes updates discovered during index read.
		const estimatedEntriesBudget = Math.max(0, MAX_AGENT_REPLY_WIRE_BYTES - estimatedMeta.shellBytes - 2_048);

		if (session.record.sessionFile) {
			const result = await readSessionBranchSliceAsync(session.record.sessionFile, session.record.leafId, {
				limit,
				...(params.afterEntryId !== undefined ? { afterEntryId: params.afterEntryId } : {}),
				maxEntriesBytes: estimatedEntriesBudget,
			});
			this.#indexLineageFromIndex(result.index);
			latestLeaf = result.branch.at(-1)?.id ?? session.record.leafId ?? null;
			session.record.leafId = latestLeaf;
			if (!session.record.name && typeof result.index.sessionName === "string") {
				if (this.#applySessionName(session, result.index.sessionName)) {
					this.#persistSessionNow(session);
					this.#notifyRelayUpsert(session, true);
				}
			}
			if (!session.worker) {
				if (readPersistedSwarmModeFromIndexedBranch(result.branch)) {
					session.sessionModes = ["swarm"];
				} else if (session.sessionModes?.includes("swarm")) {
					session.sessionModes = session.sessionModes.filter((m) => m !== "swarm");
				}
			}
			entries = result.entries;
			hasMoreBefore = result.hasMoreBefore;
			resync = result.resync;
		} else if (params.afterEntryId) {
			resync = true;
		}

		const finalMeta = this.#prepareAttachReplyMeta(session, latestLeaf, pendingRequests);
		const buildReply = () => ({
			generation: session.record.generation,
			sessionId: session.record.sessionId,
			leafId: latestLeaf,
			entries,
			hasMoreBefore,
			resync,
			runState: this.#shownState(session),
			pendingRequests,
			...(finalMeta.agent ? { agent: finalMeta.agent } : {}),
			...(finalMeta.availableCommands ? { availableCommands: finalMeta.availableCommands } : {}),
		});

		let reply = buildReply();
		let wireBytes = REPLY_WRAPPER_OVERHEAD_BYTES + utf8Length(JSON.stringify(reply));
		while (wireBytes > MAX_AGENT_REPLY_WIRE_BYTES && entries.length > 0) {
			entries = entries.slice(1);
			hasMoreBefore = true;
			if (params.afterEntryId !== undefined) resync = true;
			reply = buildReply();
			wireBytes = REPLY_WRAPPER_OVERHEAD_BYTES + utf8Length(JSON.stringify(reply));
		}
		if (wireBytes > MAX_AGENT_REPLY_WIRE_BYTES) {
			throw new NodeError(
				"too_large",
				`agent.attach reply exceeds wire budget (${wireBytes} > ${MAX_AGENT_REPLY_WIRE_BYTES})`,
			);
		}

		// Commit peer attachment strictly AFTER reply assembly & budget verification so an oversized
		// or failed attach never leaves a ghost attachment behind.
		const alreadyAttached = session.attachments.has(peer);
		session.attachments.add(peer);
		if (!alreadyAttached) this.#replayCachedSnapshots(session, peer);
		return reply;
	}

	async entries(params: { agentId: string; beforeEntryId: string; limit: number }): Promise<{
		generation: number;
		sessionId: string;
		entries: AgentAttachEntry[];
		hasMoreBefore: boolean;
	}> {
		const session = this.#requireAgent(params.agentId);
		const limit = Math.min(Math.max(1, params.limit), LIMITS.maxAgentPageLimit);
		if (!session.record.sessionFile) {
			throw new NodeError("not_found", `entry ${params.beforeEntryId} not found in session ${session.record.sessionId}`);
		}
		const baseShellBytes =
			REPLY_WRAPPER_OVERHEAD_BYTES +
			utf8Length(
				JSON.stringify({
					generation: session.record.generation,
					sessionId: session.record.sessionId,
					entries: [],
					hasMoreBefore: false,
				}),
			);
		const maxEntriesBytes = Math.max(0, MAX_AGENT_REPLY_WIRE_BYTES - baseShellBytes);
		const result = await readSessionBranchSliceAsync(session.record.sessionFile, session.record.leafId, {
			limit,
			beforeEntryId: params.beforeEntryId,
			maxEntriesBytes,
		});
		if (!result.branch.some((item) => item.id === params.beforeEntryId)) {
			throw new NodeError("not_found", `entry ${params.beforeEntryId} not found in session ${session.record.sessionId}`);
		}
		let entries = result.entries;
		let hasMoreBefore = result.hasMoreBefore;
		let reply = {
			generation: session.record.generation,
			sessionId: session.record.sessionId,
			entries,
			hasMoreBefore,
		};
		let wireBytes = REPLY_WRAPPER_OVERHEAD_BYTES + utf8Length(JSON.stringify(reply));
		while (wireBytes > MAX_AGENT_REPLY_WIRE_BYTES && entries.length > 0) {
			entries = entries.slice(1);
			hasMoreBefore = true;
			reply = {
				generation: session.record.generation,
				sessionId: session.record.sessionId,
				entries,
				hasMoreBefore,
			};
			wireBytes = REPLY_WRAPPER_OVERHEAD_BYTES + utf8Length(JSON.stringify(reply));
		}
		if (wireBytes > MAX_AGENT_REPLY_WIRE_BYTES) {
			throw new NodeError(
				"too_large",
				`agent.entries reply exceeds wire budget (${wireBytes} > ${MAX_AGENT_REPLY_WIRE_BYTES})`,
			);
		}
		return reply;
	}

	async entryRead(params: { agentId: string; entryId: string; offset: number; length: number }): Promise<{
		entryId: string;
		offset: number;
		byteLength: number;
		data: string;
		encoding: "utf8";
		eof: boolean;
	}> {
		if (params.length <= 0 || params.length > LIMITS.maxEntryReadBytes) {
			throw new NodeError("too_large", `entry_read length must be in 1..${LIMITS.maxEntryReadBytes}`);
		}
		if (params.offset < 0) throw new NodeError("invalid", "offset must be >= 0");
		const session = this.#requireAgent(params.agentId);
		if (!session.record.sessionFile || !existsSync(session.record.sessionFile)) {
			throw new NodeError("not_found", `session file not found for agent ${params.agentId}`);
		}
		const shellBytes =
			REPLY_WRAPPER_OVERHEAD_BYTES +
			utf8Length(
				JSON.stringify({
					entryId: params.entryId,
					offset: params.offset,
					byteLength: MAX_SESSION_JSONL_LINE_BYTES,
					data: "",
					encoding: "utf8",
					eof: false,
				}),
			);
		// `shellBytes` already includes the 2 quote bytes of `"data":""`, so add 2 back for `JSON.stringify(data)`.
		const maxSerializedDataBytes = Math.max(1_024, MAX_AGENT_REPLY_WIRE_BYTES - shellBytes + 2);
		const chunk = await readSessionEntryChunkAsync(
			session.record.sessionFile,
			params.entryId,
			params.offset,
			params.length,
			{ maxSerializedDataBytes },
		);
		if (!chunk) throw new NodeError("not_found", `entry ${params.entryId} not found`);
		return {
			entryId: params.entryId,
			offset: params.offset,
			byteLength: chunk.byteLength,
			data: chunk.data,
			encoding: "utf8",
			eof: chunk.eof,
		};
	}

	/**
	 * Read-only context window detail inspection (`agent.context_details`).
	 * Queries the live `agent-host` worker when active; falls back to reading the active JSONL branch
	 * on disk without waking hibernated workers so inspection stays 0 MB RAM for cold sessions.
	 */
	async contextDetails(
		agentId: string,
		category?: AgentContextCategory,
		maxWireBytes?: number,
	): Promise<AgentContextDetailsResult> {
		const session = this.#requireAgent(agentId);
		const safeBudget = Math.max(
			16_384,
			Math.min(maxWireBytes ?? MAX_AGENT_REPLY_WIRE_BYTES, MAX_AGENT_REPLY_WIRE_BYTES) - REPLY_WRAPPER_OVERHEAD_BYTES - 1_024,
		);
		const liveWorker = isWorkerActive(session.worker) ? session.worker : undefined;
		if (liveWorker) {
			try {
				return await this.#sendWorkerRequest<AgentContextDetailsResult>(
					liveWorker,
					"ctx",
					(reqId) => ({
						type: "context_details.query",
						reqId,
						...(category ? { category } : {}),
						maxBytes: safeBudget,
					}),
					{ timeoutMs: 10_000, timeoutError: "agent.context_details timed out" },
				);
			} catch {
				// Fall through to disk snapshot if worker exited mid-query.
			}
		}

		const branchEntries =
			session.record.sessionFile && existsSync(session.record.sessionFile)
				? await readSessionActiveBranchEntriesAsync(session.record.sessionFile, session.record.leafId)
				: [];
		const contextWindow =
			session.contextUsage?.contextWindow ??
			session.telemetry?.contextBreakdown?.window ??
			session.record.contextWindow ??
			(session.record.provider && session.record.model
				? this.#options.lookupModelInfo?.(session.record.provider, session.record.model)?.contextWindow
				: undefined);
		return extractBranchContextDetails(branchEntries, {
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			...(category ? { category } : {}),
			...(session.record.provider ? { provider: session.record.provider } : {}),
			...(session.record.model ? { model: session.record.model } : {}),
			...(contextWindow ? { contextWindow } : {}),
			...(session.contextUsage?.tokens ? { contextUsageTokens: session.contextUsage.tokens } : {}),
			...(session.telemetry?.contextBreakdown ? { breakdownOverride: session.telemetry.contextBreakdown } : {}),
			maxBytes: safeBudget,
		});
	}

	detach(peer: AgentPeer, agentId: string): void {
		this.#sessions.get(agentId)?.attachments.delete(peer);
	}

	detachPeer(peer: AgentPeer): void {
		for (const session of this.#sessions.values()) {
			session.attachments.delete(peer);
		}
	}

	/** A command from an app, so the act of the owner. Other agents and the daemon itself wake a worker by other ways. */
	async command(agentId: string, command: AgentCommand): Promise<{ response: AgentCommandResponse; agent?: AgentInfo }> {
		const session = this.#requireAgent(agentId);
		const messageId =
			(command.type === "prompt" || command.type === "steer" || command.type === "follow_up") && command.messageId
				? command.messageId
				: undefined;
		if (messageId) {
			const remembered = session.rememberedMessages.get(messageId);
			if (remembered) {
				return this.#commandReply(session, remembered.response);
			}
			const inFlight = session.inFlightMessages.get(messageId);
			if (inFlight) {
				const res = await inFlight;
				return this.#sessions.has(agentId) ? this.#commandReply(session, res.response) : res;
			}
			let runPromise!: Promise<{ response: AgentCommandResponse; agent?: AgentInfo }>;
			runPromise = (async () => {
				try {
					return await this.#executeCommand(agentId, session, command, messageId);
				} finally {
					if (session.inFlightMessages.get(messageId) === runPromise) {
						session.inFlightMessages.delete(messageId);
					}
				}
			})();
			session.inFlightMessages.set(messageId, runPromise);
			return await runPromise;
		}
		return await this.#executeCommand(agentId, session, command, undefined);
	}

	async #executeCommand(
		agentId: string,
		session: ManagedSession,
		command: AgentCommand,
		messageId: string | undefined,
	): Promise<{ response: AgentCommandResponse; agent?: AgentInfo }> {
		const botControlled = session.cloud?.controllerActor?.startsWith("actor:bot:") === true;
		if (botControlled) {
			if (command.type === "prompt" || command.type === "steer") {
				if (this.#onOwnerHint) {
					const hintCommand: AgentCommand =
						command.type === "steer"
							? {
									type: "prompt",
									message: command.message,
									...(command.images ? { images: command.images } : {}),
									...(command.messageId ? { messageId: command.messageId } : {}),
								}
							: command;
					const res = await this.#onOwnerHint(agentId, hintCommand);
					if (messageId) {
						this.#rememberMessage(session, { id: messageId, response: res.response });
						this.#persistSessionNow(session);
					}
					return res.agent ? res : this.#commandReply(session, res.response);
				}
				throw new NodeError("controller_active_takeover_required", "Bot-controlled agent requires explicit Take over");
			}
			const refused = new Set([
				"follow_up",
				"set_model",
				"set_thinking_level",
				"set_service_tier",
				"new_session",
				"fork",
				"navigate_tree",
				"orchestration",
			]);
			if (refused.has(command.type)) {
				throw new NodeError(
					"controller_active_takeover_required",
					`Bot-controlled agent refuses ${command.type} until the owner explicitly takes over`,
				);
			}
		}
		session.cancelled = false;
		// RFC-013 §8.3 sandbox commands: forbidden under read-only/propose-only floors.
		if (command.type === "set_sandbox" || command.type === "sandbox_allow" || command.type === "sandbox_deny" || command.type === "sandbox_status") {
			const floor = session.cloud?.execFloor;
			const locked = floor === "read-only" || floor === "propose-only";
			if (locked && command.type !== "sandbox_status") {
				throw new NodeError("forbidden", "Sandbox is locked ON by the execution floor for this session.");
			}
			const live = isWorkerActive(session.worker) ? session.worker : undefined;
			if (command.type === "sandbox_status" && !live) {
				const st = this.#sandboxStateFor(session);
				const grants = this.#readDaemonSandboxGrants(session);
				return { response: { command: "sandbox_status", data: { status: st, projectGrants: grants.projectGrants, sessionGrants: grants.sessionGrants, legacyPaths: grants.legacyPaths } }, agent: this.#info(session) };
			}
			if (command.type === "set_sandbox" && !live && !session.hydrating && !session.evictPromise) {
				session.sandboxEnabled = command.enabled;
				session.sandboxPendingOverride = command.enabled;
				session.sandboxStatus = undefined;
				session.record.updatedAt = Date.now();
				this.#persistSessionNow(session);
				const info = this.#info(session);
				this.#options.broadcast({ type: "agent.status", agent: info });
				return { response: { command: "set_sandbox", data: { enabled: command.enabled, pending: true } }, agent: info };
			}
			if (!live) {
				// Live-only sandbox mutations wake the worker (except set_sandbox handled above).
				await this.#ensureHydrated(session);
			}
		}
		const isConfigCommand =
			command.type === "set_model" || command.type === "set_thinking_level" || command.type === "set_service_tier";
		const liveWorker = isWorkerActive(session.worker) ? session.worker : undefined;
		// Persist model/thinking/tier switches directly on hibernated/non-hydrated sessions without
		// cold-booting an `agent-host` worker (keeps hibernated sessions at 0 MB RAM and avoids
		// multi-second startup stalls on dropdown selection; applied immediately on next wake).
		if (
			isConfigCommand &&
			!liveWorker &&
			!session.hydrating &&
			!session.evictPromise
		) {
			let data: Record<string, unknown>;
			if (command.type === "set_model") {
				session.record.provider = command.provider;
				session.record.model = command.modelId;
				session.telemetry = withActiveTelemetryModel(session.telemetry, command.modelId, true);
				const nextWindow = this.#options.lookupModelInfo?.(command.provider, command.modelId)?.contextWindow;
				if (nextWindow && nextWindow > 0) {
					session.record.contextWindow = nextWindow;
					if (session.contextUsage) {
						session.contextUsage = {
							tokens: session.contextUsage.tokens,
							contextWindow: nextWindow,
							percent: Math.min(100, Math.max(0, Math.round((session.contextUsage.tokens / nextWindow) * 100))),
						};
					}
					if (session.telemetry?.contextBreakdown) {
						session.telemetry = {
							...session.telemetry,
							contextBreakdown: { ...session.telemetry.contextBreakdown, window: nextWindow },
						};
					}
				} else {
					delete session.record.contextWindow;
				}
				if (command.thinking !== undefined) {
					session.record.thinking = command.thinking;
				}
				if (command.serviceTier && isServiceTier(command.serviceTier)) {
					session.record.serviceTier = command.serviceTier;
				}
				data = {
					provider: session.record.provider,
					model: session.record.model,
					...(session.record.thinking ? { thinking: session.record.thinking } : {}),
					...(session.record.serviceTier ? { serviceTier: session.record.serviceTier } : {}),
				};
			} else if (command.type === "set_thinking_level") {
				session.record.thinking = command.level;
				data = { thinking: session.record.thinking };
			} else {
				session.record.serviceTier = command.serviceTier;
				data = { serviceTier: session.record.serviceTier };
			}
			session.record.updatedAt = Date.now();
			this.#persistSessionNow(session);
			const info = this.#info(session);
			this.#options.broadcast({ type: "agent.status", agent: info });
			return { response: { command: command.type, data }, agent: info };
		}

		if (command.type === "orchestration" && command.action === "stop" && !isWorkerActive(session.worker, true)) {
			return {
				response: {
					command: "orchestration",
					data: { action: "stop", stopped: false, scope: command.target.kind },
				},
				agent: this.#info(session),
			};
		}
		// Promote any in-flight or active prewarmed worker permanently on first real command.
		session.prewarmPromoted = true;
		if (session.worker) {
			session.worker.prewarmedOnly = false;
		}

		if (normalizeAgentKind(session.record.kind) === "agent") {
			this.#preemptDreamPeers(session.record.cwd, session.record.agentId);
			this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		}
		while (session.evictPromise) {
			await session.evictPromise;
		}
		await this.#ensureHydrated(session);
		const worker = session.worker;
		if (!worker) throw new NodeError("exited", `agent ${agentId} worker is not running`);
		worker.prewarmedOnly = false;

		// What the owner writes, Continue among it, ends an interruption; a setting or an abort does not. A new session
		// does, too, but only once it has begun: an extension may refuse it.
		const before = session.interruptedByRestart;
		const ended =
			command.type === "prompt" || command.type === "steer" || command.type === "follow_up" ? session.interruptedByRestart : undefined;
		if (ended) {
			session.interruptedByRestart = undefined;
			this.#markSessionDirty(agentId);
		}
		let response: AgentCommandResponse;
		try {
			response = await this.#sendWorkerRequest<AgentCommandResponse>(
				worker,
				"cmd",
				(reqId) => ({ type: "command", reqId, command }),
				{ command: command.type, timeoutError: `agent command ${command.type} timed out` },
			);
		} catch (error) {
			// The words did not arrive. A stop of the daemon meanwhile has written a newer interruption, which stays.
			if (ended && !session.interruptedByRestart) {
				session.interruptedByRestart = ended;
				this.#markSessionDirty(agentId);
				if (!this.#disposed) {
					this.#flushDirtyCatalog();
					this.#broadcastStatus(session);
				}
			}
			throw error;
		}
		const left = command.type === "new_session" && response.data?.cancelled === false && before !== undefined;
		// A stop of the daemon meanwhile has written a newer one, which stays.
		if (left && session.interruptedByRestart === before) {
			session.interruptedByRestart = undefined;
			this.#markSessionDirty(agentId);
		}
		if (messageId) {
			this.#rememberMessage(session, { id: messageId, response });
			this.#persistSessionNow(session);
		} else if (ended || left) {
			this.#flushDirtyCatalog();
		}
		if (ended || left || command.type === "set_sandbox") {
			this.#broadcastStatus(session);
		}
		return this.#commandReply(session, response);
	}

	/** Capability-gated direct process control (`agent.process`) for the agent's live worker. */
	async processControl(
		agentId: string,
		processId: string,
		action: ProcessControlAction,
		tailBytes?: number,
	): Promise<AgentProcessControlResult> {
		const session = this.#requireAgent(agentId);
		const botControlled = session.cloud?.controllerActor?.startsWith("actor:bot:") === true;
		if (botControlled && action !== "logs") {
			throw new NodeError(
				"controller_active_takeover_required",
				`Bot-controlled agent refuses process ${action} until the owner explicitly takes over`,
			);
		}
		const liveWorker = isWorkerActive(session.worker) ? session.worker : undefined;
		if (!liveWorker) throw new NodeError("not_found", `Unknown process "${processId}" for agent ${agentId}`);
		return await this.#sendWorkerRequest<AgentProcessControlResult>(
			liveWorker,
			"proc",
			(reqId) => ({
				type: "process.control",
				reqId,
				processId,
				action,
				...(tailBytes !== undefined ? { tailBytes } : {}),
			}),
			{ command: `process.${action}`, timeoutError: `process ${action} timed out` },
		);
	}

	respond(agentId: string, requestId: string, response: AgentUIResponse, place?: string): AgentInfo {
		const session = this.#requireAgent(agentId);
		if (!session.pendingRequests.has(requestId)) {
			if (session.askedQuestions.has(requestId)) {
				throw new NodeError("already_answered", `request ${requestId} for agent ${agentId} was already answered`);
			}
			throw new NodeError("not_found", `no pending request ${requestId} for agent ${agentId}`);
		}
		const asked = session.askedQuestions.get(requestId);
		if (asked) {
			const answers =
				"answers" in response ? askUserAnswerTexts(asked.payloadQuestions, response.answers) : undefined;
			asked.answerSent = {
				...(answers !== undefined ? { answers } : {}),
				from: place?.trim() || "agent",
			};
		}
		session.pendingRequests.delete(requestId);
		this.#sendToWorker(session.worker, { type: "ui_response", requestId, response });
		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		return info;
	}

	/** Reads a waiting UI request (used by the daemon to map `agent_question_answer` frames). */
	getPendingRequest(agentId: string, requestId: string): PendingAgentUIRequest | undefined {
		return this.#sessions.get(agentId)?.pendingRequests.get(requestId);
	}

	/** Reads the answer sent for a Bot-controlled `ask_user` request until its worker confirms the close. */
	getAskedQuestionAnswer(agentId: string, requestId: string): { answers?: string[]; from: string } | undefined {
		const sent = this.#sessions.get(agentId)?.askedQuestions.get(requestId)?.answerSent;
		if (!sent) return undefined;
		return { ...sent, ...(sent.answers ? { answers: [...sent.answers] } : {}) };
	}

	/** Clears open Bot-controlled questions and reports each as cancelled to the daemon. */
	#closeAskedQuestions(session: ManagedSession): void {
		if (session.askedQuestions.size === 0) return;
		const asked = [...session.askedQuestions.values()];
		session.askedQuestions.clear();
		for (const question of asked) {
			this.#onAgentQuestionClosed?.(session.record.agentId, question.requestId, {});
		}
	}

	/** The owner has seen the interruption and wants nothing done: the agent then sleeps like a finished one. */
	dismissInterruption(agentId: string): AgentInfo {
		const session = this.#requireAgent(agentId);
		// Gone already when another window was faster.
		if (session.interruptedByRestart) {
			session.interruptedByRestart = undefined;
			if (session.record.runState === "interrupted") {
				session.record.runState = "hibernated";
				session.exited = undefined;
			}
			this.#persistSessionNow(session);
			this.#broadcastStatus(session);
			this.#options.onChanged?.();
		}
		return this.#info(session);
	}

	async archive(params: { agentId: string; archived: boolean; pinned?: boolean }): Promise<AgentInfo> {
		const session = this.#requireAgent(params.agentId);
		session.record.archived = params.archived;
		if (params.pinned !== undefined) session.record.pinned = params.pinned;
		session.record.updatedAt = Date.now();
		this.#persistSessionNow(session);
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		if (normalizeAgentKind(session.record.kind) === "agent") {
			this.#options.relayBridge?.onSessionArchived?.(session.record.sessionId, session.record.archived, session.record.pinned);
		}
		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		if (params.archived && session.worker && !session.evictPromise) {
			const evict = this.#evictWorker(session)
				.then(() => {})
				.catch((error) => {
					this.#options.log(
						`background archive eviction failed for ${session.record.agentId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				})
				.finally(() => {
					if (session.evictPromise === evict) session.evictPromise = undefined;
				});
			session.evictPromise = evict;
		}
		return info;
	}

	/**
	 * Header-verified `agent.resume({ sessionId })` (RFC-004 §3.3.2, RFC-008 §4.1):
	 * Resolves `sessionId` via the persisted `sessionIndex` first (returning the existing `agentId` and preserving
	 * its `workspaceId` & history across `/new`/`/fork`/`/molt`), verifies the `.jsonl` file exists and its header
	 * `id === sessionId` (throwing `origin_unavailable` otherwise so `SessionManager.open` never creates a blank
	 * file), then unarchives and hydrates the worker.
	 */
	async resume(sessionId: string): Promise<AgentInfo> {
		for (const parent of this.#sessions.values()) {
			if (!isWorkerActive(parent.worker)) continue;
			if (parent.record.sessionId === sessionId) continue;
			const active = new Set<string>(parent.liveChildSessionIds ?? []);
			for (const sid of parent.activeChildSessionIds ??
				collectActiveChildSessionIds(
					(parent.latestOrchestrationState?.event as { snapshot?: unknown } | undefined)?.snapshot,
				)) {
				active.add(sid);
			}
			if (active.has(sessionId)) {
				throw new NodeError("busy", "Cannot resume a subagent session while it is still running inside its parent agent.");
			}
		}
		const indexed = this.#sessionIndex.get(sessionId);
		let session = this.#resolveSessionBySid(sessionId);
		if (session?.cloud?.controllerActor?.startsWith("actor:bot:") || (indexed?.agentId && this.#sessions.get(indexed.agentId)?.cloud?.controllerActor?.startsWith("actor:bot:"))) {
			throw new NodeError("controller_active_takeover_required", "Bot-controlled agent requires explicit Take over before resume");
		}

		// Resolve exact JSONL file for `sessionId` (never blindly using a newer rotated session's file!)
		let sessionFile: string | undefined;
		if (indexed?.sessionFile && existsSync(indexed.sessionFile) && (await readSessionFileHeaderAsync(indexed.sessionFile))?.id === sessionId) {
			sessionFile = indexed.sessionFile;
		}
		if (
			!sessionFile &&
			session?.record.sessionId === sessionId &&
			session.record.sessionFile &&
			existsSync(session.record.sessionFile) &&
			(await readSessionFileHeaderAsync(session.record.sessionFile))?.id === sessionId
		) {
			sessionFile = session.record.sessionFile;
		}
		if (!sessionFile) {
			sessionFile = await this.#findSessionFileByIdAsync(sessionId);
		}
		if (!sessionFile || !existsSync(sessionFile)) {
			throw new NodeError("origin_unavailable", `session ${sessionId} file is missing on this node`);
		}
		const header = await readSessionFileHeaderAsync(sessionFile);
		if (!header || header.id !== sessionId) {
			throw new NodeError("origin_unavailable", `session ${sessionId} JSONL header is missing or mismatched`);
		}
		const fileIndex = await readSessionFileIndexAsync(sessionFile);
		this.#indexLineageFromIndex(fileIndex);
		const resumedName = typeof fileIndex.sessionName === "string" ? fileIndex.sessionName : undefined;

		const targetCwd = session
			? session.record.realCwd || session.record.cwd
			: header.cwd && existsSync(header.cwd)
				? header.cwd
				: this.#options.paths.home;
		const resumeAgentId = session?.record.agentId ?? indexed?.agentId;
		const releaseResumeLease = this.#acquireUseLeases([
			targetCwd,
			...(resumeAgentId
				? [
						join(this.#options.paths.home, "agent-scratch", resumeAgentId),
						join(this.#options.paths.home, "agent-tmp", resumeAgentId),
					]
				: []),
		]);
		try {
			if (!session) {
				const inConvDir = inside(sessionFile, this.#options.paths.conversationsDir);
				const kind: AgentKind = indexed?.kind ?? (inConvDir ? "conversation" : fileIndex.kind ?? "agent");
				if (kind === "conversation") {
					throw new NodeError("unsupported", "Legacy local conversations are read-only in Pika Archive; use Cloud Conversations for new chats");
				}
				if (this.#sessions.size >= this.maxCatalogAgents) {
					throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
				}
				const cwd = header.cwd && existsSync(header.cwd) ? header.cwd : this.#options.paths.home;
				const realCwd = safeRealpath(cwd);
				const agentId = indexed?.agentId ?? newId();
				const now = Date.now();
				const project = kind === "agent" ? await resolveDirectoryProjectIdentity(realCwd, this.#nodeId()) : undefined;
				const record: CatalogAgentRecord = {
					agentId,
					sessionId,
					rootSessionId: sessionId,
					sessionIds: [sessionId],
					kind,
					cwd,
					realCwd,
					...(resumedName ? { name: resumedName } : {}),
					archived: false,
					pinned: false,
					generation: 0,
					leafId: null,
					// The server remembers how far the owner has read, so the count must go on where it was.
					...this.#storedTurns(agentId),
					sessionFile,
					...(project ? { projectKey: project.projectKey, projectName: project.projectName, projectRoot: project.projectRoot } : {}),
					createdAt: now,
					updatedAt: now,
					runState: "hibernated",
				};
				const face = this.#assignFace(record);
				if (face !== undefined) record.face = face;
				session = this.#makeSession(record, kind === "agent" ? this.#options.place(realCwd) : undefined);
				this.#sessions.set(agentId, session);
				this.#recordSessionLink(session, sessionId, sessionFile);
			} else {
				session.cancelled = false;
				if (session.evictPromise) {
					await session.evictPromise;
				}
				const switchingSession = session.record.sessionId !== sessionId;
				if (switchingSession && session.worker) {
					const evicted = await this.#evictWorker(session);
					if (!evicted && session.worker) {
						throw new NodeError("busy", `agent ${session.record.agentId} has active descendants and cannot switch sessions`);
					}
				}
				if (switchingSession || !session.worker) this.#clearCachedSnapshots(session);
				this.#recordSessionLink(session, sessionId, sessionFile);
				if (switchingSession || !session.record.name) {
					this.#applySessionName(session, resumedName ?? null);
				}
				session.record.archived = false;
				session.record.updatedAt = Date.now();
				if (normalizeAgentKind(session.record.kind) === "agent" && existsSync(session.record.realCwd)) {
					const nodeId = this.#nodeId();
					const project = await resolveDirectoryProjectIdentity(session.record.realCwd, nodeId);
					session.record.projectKey = this.#effectiveProjectKey(session.record, project, nodeId);
					session.record.projectName = project.projectName;
					session.record.projectRoot = project.projectRoot;
				}
			}

			this.#persistSessionNow(session);
			await this.#ensureHydrated(session);
			const info = this.#info(session);
			this.#options.broadcast({ type: "agent.status", agent: info });
			this.#notifyRelayUpsert(session, true);
			return info;
		} finally {
			releaseResumeLease();
		}
	}

	/**
	 * Recursive owner-first `agent.delete({ sessionId })` (RFC-004 §3.3.2, RFC-017 §4.2):
	 * Enforces explicit Take over before deleting a Bot-controlled agent, kills lineage workers & tracked
	 * service PIDs, purges spool cursors, unlinks root + child `.jsonl` files idempotently, removes
	 * catalog records, transitions unreferenced bound `node_allocations` rows `active -> closing`, and
	 * notifies Relay.
	 */
	async delete(
		sessionId: string,
		options?: { allowBotControlled?: boolean },
	): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }> {
		// Fast in-memory preflight first (covers the common single-owner case with the exact
		// error the RPC surface expects); `#deleteBatch` re-checks the full lineage against its
		// freshly built graph so a Bot descendant discovered only during the disk scan (or
		// committed to `agent_controllers` since) still refuses before ANY row/file mutation.
		if (!options?.allowBotControlled) {
			this.#assertNoActiveBotControllerForDelete(sessionId);
		}
		const [res] = await this.#deleteBatch([sessionId], { skipBotPreflight: options?.allowBotControlled === true });
		return res ?? { sessionId, deleted: true, deletedFiles: 0 };
	}

	/**
	 * Preflight for `agent.delete` / pending-delete drains: refuse deletion when the target root OR
	 * any recursive descendant (in-memory lineage winners, `session_lineage` rows, or Bot-shaped
	 * `agent_controllers` rows) is still Bot-controlled. Runs BEFORE any row/file mutation so a
	 * refused multi-root batch leaves every target untouched.
	 */
	#assertNoActiveBotControllerForDelete(sessionId: string, lineageGraph?: { childrenByParent: Map<string, Set<string>> }): void {
		const checkSession = (session: ManagedSession | undefined): void => {
			if (session?.cloud?.controllerActor?.startsWith("actor:bot:")) {
				throw new NodeError(
					"controller_active_takeover_required",
					"Bot-controlled agent requires explicit Take over before deleting",
				);
			}
		};
		// One in-memory BFS over the full lineage: `childrenByParent` when the caller already built
		// the session-file graph (`#deleteBatch`), otherwise the in-memory root fan-out.
		const lineageIds = new Set<string>([sessionId]);
		const queue = [sessionId];
		while (queue.length > 0) {
			const current = queue.shift()!;
			for (const kid of lineageGraph?.childrenByParent.get(current) ?? this.#lineageChildrenInMemory(current)) {
				if (!lineageIds.has(kid)) {
					lineageIds.add(kid);
					queue.push(kid);
				}
			}
		}
		for (const sid of lineageIds) {
			checkSession(this.#resolveSessionBySid(sid));
			const indexed = this.#sessionIndex.get(sid);
			if (indexed?.agentId) checkSession(this.#sessions.get(indexed.agentId));
		}
		const db = this.#openDb(false);
		if (db) {
			const agentIds = new Set<string>();
			for (const sid of lineageIds) {
				const resolved = this.#resolveSessionBySid(sid);
				if (resolved?.record.agentId) agentIds.add(resolved.record.agentId);
				const indexed = this.#sessionIndex.get(sid);
				if (indexed?.agentId) agentIds.add(indexed.agentId);
			}
			const sessionPlaceholders = [...lineageIds].map(() => "?").join(",");
			const agentPlaceholders = [...agentIds].map(() => "?").join(",");
			const clauses: string[] = [];
			const params: string[] = [];
			if (sessionPlaceholders) {
				clauses.push(`session_id IN (${sessionPlaceholders})`);
				params.push(...lineageIds);
			}
			if (agentPlaceholders) {
				clauses.push(`agent_id IN (${agentPlaceholders})`);
				params.push(...agentIds);
			}
			if (clauses.length > 0) {
				const row = db
					.prepare(
						`SELECT 1 AS hit FROM agent_controllers
						 WHERE (${clauses.join(" OR ")})
						   AND controller_actor LIKE 'actor:bot:%'
						 LIMIT 1`,
					)
					.get(...params) as { hit?: number } | undefined;
				if (row?.hit) {
					throw new NodeError(
						"controller_active_takeover_required",
						"Bot-controlled agent requires explicit Take over before deleting",
					);
				}
			}
			// Walk the persisted lineage edges in the same pass: memory may lag behind (e.g. a
			// descendant controller already committed to the DB but its file not yet scanned).
			// Reuse `lineageIds` as the visited set so the walk stays a single BFS.
			try {
				this.#ensureStatements(db);
				const dbQueue = [...lineageIds];
				while (dbQueue.length > 0) {
					const parent = dbQueue.shift()!;
					const rows = this.#stmtSelectLineageByParent!.all(parent) as Array<{ child_session_id?: string }>;
					for (const row of rows) {
						if (!row.child_session_id) continue;
						checkSession(this.#resolveSessionBySid(row.child_session_id));
						const indexed = this.#sessionIndex.get(row.child_session_id);
						if (indexed?.agentId) checkSession(this.#sessions.get(indexed.agentId));
						if (!lineageIds.has(row.child_session_id)) {
							lineageIds.add(row.child_session_id);
							dbQueue.push(row.child_session_id);
						}
					}
				}
				// One controller lookup over the (now complete) lineage id set — covers DB-only descendants.
				const placeholders = [...lineageIds].map(() => "?").join(",");
				const bySession = db
					.prepare(`SELECT 1 AS hit FROM agent_controllers WHERE session_id IN (${placeholders}) AND controller_actor LIKE 'actor:bot:%' LIMIT 1`)
					.get(...lineageIds) as { hit?: number } | undefined;
				if (bySession?.hit) {
					throw new NodeError(
						"controller_active_takeover_required",
						"Bot-controlled agent requires explicit Take over before deleting",
					);
				}
			} catch (error) {
				if (error instanceof NodeError && error.code === "controller_active_takeover_required") throw error;
				/* lineage table/statement unavailable: in-memory + controller preflight already ran */
			}
		}
	}

	/** Direct in-memory children of one session id (root fan-out + linked session ids). */
	#lineageChildrenInMemory(parentSid: string): Set<string> {
		const out = new Set<string>();
		for (const s of this.#sessions.values()) {
			if (s.record.rootSessionId !== parentSid) continue;
			for (const sid of normalizeSessionIds(s.record.rootSessionId, s.record.sessionId, s.record.sessionIds)) {
				if (sid !== parentSid) out.add(sid);
			}
		}
		return out;
	}

	/**
	 * Drains `pending_deletes` pushed by the hub on `NodeSocket` connect (RFC-004 §3.3.2)
	 * in a single batched pass (at most one lineage disk scan, one spool walk, and one SQLite transaction).
	 */
	async drainPendingDeletes(sessionIds: readonly string[]): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }[]> {
		const validIds = sessionIds.filter((sid): sid is string => typeof sid === "string" && sid.length > 0);
		if (validIds.length === 0) return [];
		return this.#deleteBatch(validIds);
	}

	async #deleteBatch(
		rootSessionIds: readonly string[],
		options?: { skipBotPreflight?: boolean },
	): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }[]> {
		this.#flushDirtyCatalog();
		const lineageGraph = await this.#buildLineageGraphAsync(rootSessionIds);
		// Bot Take-over preflight over the FULL lineage of every root, BEFORE any worker kill,
		// file unlink, or catalog mutation. A refused root is skipped (not deleted) and excluded
		// from `results`, so `drainPendingDeletes` callers can ack only actually-completed roots.
		// (#deleteBatch is only reached from `delete()` / `drainPendingDeletes();` the one
		// allowBotControlled caller — Cloud spawn rollback — passes `skipBotPreflight`.)
		const blockedRoots = new Set<string>();
		if (!options?.skipBotPreflight) {
			for (const rootSessionId of rootSessionIds) {
				try {
					this.#assertNoActiveBotControllerForDelete(rootSessionId, lineageGraph);
				} catch {
					blockedRoots.add(rootSessionId);
				}
			}
		}
		const deletableRootIds = rootSessionIds.filter((id) => !blockedRoots.has(id));
		const allDeletedSessionIds = new Set<string>();
		const allDeletedAgentIds = new Set<string>();
		const allDeletedRealCwds = new Set<string>();
		const removedConversationDirs = new Set<string>();
		const results: { sessionId: string; deleted: boolean; deletedFiles: number }[] = [];

		for (const rootSessionId of deletableRootIds) {
			const targetSessionIds = new Set<string>([rootSessionId]);
			const targetFiles = new Set<string>();
			const queue = [rootSessionId];
			while (queue.length > 0) {
				const current = queue.shift()!;
				const f = lineageGraph.fileById.get(current);
				if (f) targetFiles.add(f);
				for (const kid of lineageGraph.childrenByParent.get(current) ?? []) {
					if (!targetSessionIds.has(kid)) {
						targetSessionIds.add(kid);
						queue.push(kid);
					}
				}
			}

			for (const s of this.#sessions.values()) {
				if (s.record.rootSessionId === rootSessionId || targetSessionIds.has(s.record.sessionId)) {
					targetSessionIds.add(s.record.sessionId);
					if (s.record.sessionFile) targetFiles.add(s.record.sessionFile);
				}
			}

			// Kill live workers & services for any session in the lineage
			for (const sid of [...targetSessionIds]) {
				const session = this.#resolveSessionBySid(sid);
				if (!session) {
					const indexed = this.#sessionIndex.get(sid);
					if (indexed?.sessionFile) {
						targetFiles.add(indexed.sessionFile);
						if (inside(indexed.sessionFile, this.#options.paths.conversationsDir)) {
							removedConversationDirs.add(dirname(indexed.sessionFile));
						}
					}
					if (indexed?.agentId) {
						allDeletedAgentIds.add(indexed.agentId);
						this.#markSessionDeleted(indexed.agentId);
					}
					if (this.#sessionIndex.delete(sid)) this.#markIndexDeleted(sid);
					this.#deletedLineageSids.add(sid);
					continue;
				}
				allDeletedAgentIds.add(session.record.agentId);
				if (session.record.realCwd) allDeletedRealCwds.add(session.record.realCwd);
				session.cancelled = true;
				for (let qi = this.#hydrationQueue.length - 1; qi >= 0; qi--) {
					if (this.#hydrationQueue[qi]!.agentId === session.record.agentId) {
						const [queued] = this.#hydrationQueue.splice(qi, 1);
						queued?.releaseLease?.();
						if (queued) queued.releaseLease = undefined;
						queued?.reject(new NodeError("exited", `agent ${session.record.agentId} deleted while queued`));
					}
				}
				if (session.worker) {
					session.worker.deleting = true;
					await stopWorkerGracefully(session.worker, this.#options.log, 3_000);
					session.worker = undefined;
				}
				for (const pid of session.servicePids) {
					try {
						process.kill(pid, "SIGTERM");
					} catch {
						/* gone */
					}
				}
				session.servicePids.clear();
				const allAgentSessionIds = normalizeSessionIds(
					session.record.rootSessionId,
					session.record.sessionId,
					session.record.sessionIds,
				);
				for (const linkedSid of allAgentSessionIds) {
					targetSessionIds.add(linkedSid);
					const entry = this.#sessionIndex.get(linkedSid);
					if (entry?.sessionFile) targetFiles.add(entry.sessionFile);
					this.#bySessionId.delete(linkedSid);
					if (this.#sessionIndex.delete(linkedSid)) this.#markIndexDeleted(linkedSid);
					this.#deletedLineageSids.add(linkedSid);
					this.#options.relayBridge?.onSessionDeleted?.(linkedSid);
				}
				if (session.record.sessionFile) targetFiles.add(session.record.sessionFile);
				if (session.record.kind === "conversation" && inside(session.record.cwd, this.#options.paths.conversationsDir)) {
					removedConversationDirs.add(session.record.cwd);
				}
				this.#sessions.delete(session.record.agentId);
				this.#options.review?.release(session.record.agentId);
				this.#markSessionDeleted(session.record.agentId);
				this.#options.broadcast({ type: "agent.removed", agentId: session.record.agentId });
				this.#options.relayBridge?.onAgentRemoved?.(session.record.agentId);
			}

			for (const sid of targetSessionIds) {
				allDeletedSessionIds.add(sid);
				this.#deletedLineageSids.add(sid);
			}

			let deletedFiles = 0;
			for (const filePath of targetFiles) {
				invalidateSessionFileIndex(filePath);
				this.#lineageScannedFiles.delete(filePath);
				try {
					if (existsSync(filePath)) {
						unlinkSync(filePath);
						deletedFiles++;
					}
				} catch {
					/* idempotent */
				}
			}
			results.push({ sessionId: rootSessionId, deleted: true, deletedFiles });
		}

		for (const convDir of removedConversationDirs) {
			try {
				if (existsSync(convDir) && readdirSync(convDir).length === 0) {
					rmSync(convDir, { recursive: true, force: true });
				}
			} catch {
				/* ignore */
			}
		}

		// Purge spool cursors in ONE pass and detach unreferenced allocations atomically in the catalog TX.
		this.#purgeSpoolCursors(allDeletedSessionIds);
		this.#flushDirtyCatalog({
			detachAllocations: {
				deletedAgentIds: allDeletedAgentIds,
				deletedSessionIds: allDeletedSessionIds,
				deletedRealCwds: allDeletedRealCwds,
			},
		});
		this.#options.onChanged?.();
		this.#drainHydrationQueue();

		return results;
	}

	stop(agentId: string, signal: AgentSignal = "SIGTERM"): void {
		const session = this.#requireAgent(agentId);
		session.cancelled = true;
		const queueIdx = this.#hydrationQueue.findIndex((q) => q.agentId === agentId);
		if (queueIdx >= 0) {
			const [queued] = this.#hydrationQueue.splice(queueIdx, 1);
			queued?.releaseLease?.();
			if (queued) queued.releaseLease = undefined;
			queued?.reject(new NodeError("exited", `agent ${agentId} stopped while queued`));
		}
		if (!session.worker) {
			if (session.record.runState === "queued" || session.record.runState === "running") {
				session.record.runState = "interrupted";
				session.record.updatedAt = Date.now();
				this.#persistSessionNow(session);
				this.#broadcastStatus(session);
				this.#options.onChanged?.();
			}
			return;
		}
		session.worker.stopping = true;
		killChild(session.worker.child, signal);
	}

	/** Wakes a hibernated session (used by Relay on 1:1 messages & room @mentions). */
	async wakeSession(sessionId: string): Promise<ManagedSession | undefined> {
		const session = this.#bySessionId.get(sessionId);
		if (!session) return undefined;
		const releaseUse = this.#acquireUseLeases(this.#sessionLeasePaths(session));
		try {
			this.#preemptDreamPeers(session.record.cwd, session.record.agentId);
			this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
			await this.#ensureHydrated(session, { queueIfFull: true });
			return session;
		} finally {
			releaseUse();
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Diagnostics, Drain, & Shutdown

	workerDiagnostics(): NodeWorkerDiagnostic[] {
		const now = Date.now();
		const out: NodeWorkerDiagnostic[] = [];
		for (const session of this.#sessions.values()) {
			if (!session.worker) continue;
			out.push({
				agentId: session.record.agentId,
				rootSessionId: session.record.rootSessionId,
				pid: session.worker.pid,
				rssBytes: session.worker.rssBytes,
				heapUsedBytes: session.worker.heapUsedBytes,
				runState: session.record.runState,
				uptimeMs: Math.max(0, now - session.worker.startedAt),
			});
		}
		return out;
	}

	/**
	 * Refreshes live worker RSS / heap stats with bounded latency before returning worker diagnostics:
	 * queries responsive workers over IPC `stats.query` (tight timeout so wedged workers never stall
	 * diagnostics) and falls back to POSIX OS RSS sampling by PID when IPC does not answer or reports `0`.
	 */
	async collectWorkerDiagnostics(options?: { timeoutMs?: number }): Promise<NodeWorkerDiagnostic[]> {
		const targets: Array<{ session: ManagedSession; worker: LiveWorker }> = [];
		for (const session of this.#sessions.values()) {
			if (session.worker) targets.push({ session, worker: session.worker });
		}
		if (targets.length === 0) return [];

		const timeoutMs = Math.max(50, options?.timeoutMs ?? 500);
		const replied = await Promise.all(
			targets.map(({ worker }) => {
				if (!isWorkerActive(worker, true) || !worker.child.connected) {
					return Promise.resolve(false);
				}
				return this.#sendWorkerRequest<boolean>(
					worker,
					"stats",
					(reqId) => ({ type: "stats.query", reqId }),
					{
						timeoutMs,
						resolveOnTimeout: () => false,
						resolveOnExit: () => false,
					},
				);
			}),
		);

		const fallbackWorkers: Array<{ session: ManagedSession; worker: LiveWorker }> = [];
		const fallbackPids = new Set<number>();
		for (let i = 0; i < targets.length; i++) {
			const entry = targets[i]!;
			if (entry.session.worker !== entry.worker) continue;
			if (!replied[i] || entry.worker.rssBytes <= 0) {
				if (entry.worker.pid > 0) {
					fallbackWorkers.push(entry);
					fallbackPids.add(entry.worker.pid);
				}
			}
		}

		if (fallbackPids.size > 0) {
			const sampled = await sampleProcessRssBytes(fallbackPids, Math.min(timeoutMs, 400));
			for (const { session, worker } of fallbackWorkers) {
				if (session.worker !== worker) continue;
				const rss = sampled.get(worker.pid);
				if (rss !== undefined && rss > 0) {
					worker.rssBytes = rss;
				}
			}
		}

		return this.workerDiagnostics();
	}

	activeProcessesCount(): number {
		let total = 0;
		for (const s of this.#sessions.values()) {
			if (s.worker) {
				total += Math.max(0, s.worker.activeOneShotProcesses) + Math.max(0, s.worker.activeServiceProcesses);
				// Host stats may not have answered `stats.query` yet; daemon-observed live service PIDs cover that gap without double counting.
				if (s.worker.activeServiceProcesses <= 0) total += s.servicePids.size;
			} else {
				total += s.servicePids.size;
			}
		}
		return total;
	}

	activeRunCount(): number {
		return this.#countSessions(
			(s) =>
				s.record.runState === "running" ||
				s.record.runState === "waiting_input" ||
				s.record.runState === "waiting_approval" ||
				s.record.runState === "queued",
		);
	}

	waitForDrain(timeoutMs: number): Promise<boolean> {
		if (this.activeRunCount() === 0) return Promise.resolve(true);
		return new Promise((resolvePromise) => {
			const timer = setTimeout(() => {
				this.#drainWaiters = this.#drainWaiters.filter((w) => w !== check);
				resolvePromise(this.activeRunCount() === 0);
			}, timeoutMs);
			timer.unref();
			const check = () => {
				if (this.activeRunCount() === 0) {
					clearTimeout(timer);
					this.#drainWaiters = this.#drainWaiters.filter((w) => w !== check);
					resolvePromise(true);
				}
			};
			this.#drainWaiters.push(check);
		});
	}

	#checkDrainWaiters(): void {
		if (this.activeRunCount() === 0) {
			for (const w of [...this.#drainWaiters]) w();
		}
	}

	coalescingStats(): { rawSdkDeltas: number; coalescedWsFrames: number } {
		return {
			rawSdkDeltas: this.#totalRawSdkDeltas,
			coalescedWsFrames: this.#totalCoalescedWsFrames,
		};
	}

	workerStderrTails(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const session of this.#sessions.values()) {
			if (!session.worker || session.worker.stderrChunks.length === 0) continue;
			out[session.record.agentId] = session.worker.stderrChunks.join("");
		}
		return out;
	}

	async shutdown(): Promise<void> {
		this.#disposed = true;
		for (const session of this.#sessions.values()) this.#clearCachedSnapshots(session);
		// First, and on the disk at once: the workers get 3 s to go, and an upgrade may kill the daemon before that.
		const now = Date.now();
		const cutOff: ManagedSession[] = [];
		for (const session of this.#sessions.values()) {
			const { runState } = session.record;
			const background = (session.worker?.activeDescendants ?? 0) > 0;
			if (!(CUT_OFF_STATES.has(runState) || (background && runState !== "interrupted"))) continue;
			const request = session.pendingRequests.values().next().value;
			this.#markCutOff(session, runState, request && waitingLine(request), now);
			this.#markSessionDirty(session.record.agentId);
			cutOff.push(session);
		}
		this.#nameRestart(cutOff);
		this.#flushDirtyCatalog();
		for (const session of cutOff) this.#broadcastStatus(session);
		for (const q of this.#hydrationQueue.splice(0)) {
			q.releaseLease?.();
			q.releaseLease = undefined;
			q.reject(new NodeError("exited", "daemon shutting down"));
		}
		const workers: Promise<boolean>[] = [];
		for (const session of this.#sessions.values()) {
			if (session.worker) {
				workers.push(this.#evictWorker(session, { force: true }));
			}
		}
		await Promise.allSettled(workers);
		if (this.#ownsFffHost) {
			await this.#fffHost.dispose();
		}
		this.#flushDirtyCatalog();
		this.#clearPreparedStatements();
		if (this.#db) {
			try {
				this.#db.close();
			} catch {
				/* ignore */
			}
			this.#db = undefined;
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Internal filesystem helpers (session discovery, lineage traversal, spool purge)

	#allSessionJsonlFiles(): string[] {
		const out: string[] = [];
		for (const dir of [this.#options.paths.agentSessions, this.#options.paths.conversationsDir]) {
			if (existsSync(dir)) {
				walkFiles(dir, (full, name) => {
					if (name.endsWith(".jsonl")) out.push(full);
				});
			}
		}
		return out;
	}

	async #findSessionFileByIdAsync(sessionId: string): Promise<string | undefined> {
		for (const file of this.#allSessionJsonlFiles()) {
			if ((await readSessionFileHeaderAsync(file))?.id === sessionId) return file;
		}
		return undefined;
	}

	async #buildLineageGraphAsync(
		rootSessionIds: readonly string[],
	): Promise<{ fileById: Map<string, string>; childrenByParent: Map<string, Set<string>> }> {
		const fileById = new Map<string, string>();
		const childrenByParent = new Map<string, Set<string>>();
		const addChild = (parentId: string, childId: string) => {
			if (!parentId || !childId || parentId === childId) return;
			let set = childrenByParent.get(parentId);
			if (!set) {
				set = new Set();
				childrenByParent.set(parentId, set);
			}
			set.add(childId);
		};

		// 1. Seed from in-memory catalog & session index
		for (const [sid, entry] of this.#sessionIndex.entries()) {
			if (entry.sessionFile) fileById.set(sid, entry.sessionFile);
		}
		for (const s of this.#sessions.values()) {
			if (s.record.sessionFile) fileById.set(s.record.sessionId, s.record.sessionFile);
			const sids = normalizeSessionIds(s.record.rootSessionId, s.record.sessionId, s.record.sessionIds);
			for (const sid of sids) {
				if (sid !== s.record.rootSessionId) addChild(s.record.rootSessionId, sid);
			}
		}

		// 2. Seed from persistent `session_lineage` SQLite index (breadth-first expansion for requested roots)
		const db = this.#openDb(false);
		if (db) {
			try {
				this.#ensureStatements(db);
				const visited = new Set<string>();
				const queue = [...rootSessionIds];
				while (queue.length > 0) {
					const parent = queue.shift()!;
					if (visited.has(parent)) continue;
					visited.add(parent);
					const rows = this.#stmtSelectLineageByParent!.all(parent) as Array<{
						child_session_id?: string;
						child_file?: string | null;
					}>;
					for (const row of rows) {
						if (!row.child_session_id) continue;
						addChild(parent, row.child_session_id);
						if (row.child_file) fileById.set(row.child_session_id, row.child_file);
						if (!visited.has(row.child_session_id)) queue.push(row.child_session_id);
					}
				}
			} catch {
				/* fallback to disk scan below */
			}
		}

		// 3. Incremental bounded-concurrency disk scan: only read new or modified `.jsonl` files
		//    (unchanged files reuse their stat-verified cached header/links and already-persisted `session_lineage` rows).
		const allFiles = this.#allSessionJsonlFiles();
		const currentFileSet = new Set(allFiles);
		for (const cachedPath of this.#lineageScannedFiles.keys()) {
			if (!currentFileSet.has(cachedPath)) {
				this.#lineageScannedFiles.delete(cachedPath);
			}
		}
		const fileToId = new Map<string, string>();
		const pendingParentFiles: Array<{ parentFile: string; childId: string; childFile: string; newlyDiscovered: boolean }> = [];
		await mapLimit(allFiles, DELETE_SCAN_CONCURRENCY, async (file) => {
			const st = await statAsync(file, { bigint: true }).catch(() => undefined);
			if (!st) {
				this.#lineageScannedFiles.delete(file);
				return;
			}
			const cached = this.#lineageScannedFiles.get(file);
			if (
				cached &&
				cached.mtimeNs === st.mtimeNs &&
				cached.ctimeNs === st.ctimeNs &&
				cached.ino === st.ino &&
				cached.size === st.size
			) {
				if (cached.headerId) {
					fileById.set(cached.headerId, file);
					fileToId.set(file, cached.headerId);
					if (cached.parentSession) {
						pendingParentFiles.push({
							parentFile: cached.parentSession,
							childId: cached.headerId,
							childFile: file,
							newlyDiscovered: false,
						});
					}
					for (const edge of cached.links) {
						addChild(cached.headerId, edge.childId);
						if (edge.childFile) fileById.set(edge.childId, edge.childFile);
					}
				}
				return;
			}
			this.#lineageDiskScanCount++;
			const { header, links } = await readSessionHeaderAndLinksAsync(file);
			this.#lineageScannedFiles.set(file, {
				mtimeNs: st.mtimeNs,
				ctimeNs: st.ctimeNs,
				ino: st.ino,
				size: st.size,
				...(header?.id ? { headerId: header.id } : {}),
				...(header?.parentSession ? { parentSession: header.parentSession } : {}),
				links,
			});
			if (!header) return;
			fileById.set(header.id, file);
			fileToId.set(file, header.id);
			if (header.parentSession) {
				pendingParentFiles.push({
					parentFile: header.parentSession,
					childId: header.id,
					childFile: file,
					newlyDiscovered: true,
				});
			}
			for (const edge of links) {
				addChild(header.id, edge.childId);
				if (edge.childFile) fileById.set(edge.childId, edge.childFile);
				this.#markLineageEdge(header.id, edge.childId, edge.childFile);
			}
		});
		for (const { parentFile, childId, childFile, newlyDiscovered } of pendingParentFiles) {
			let parentId = fileToId.get(parentFile);
			if (!parentId && existsSync(parentFile)) {
				parentId = (await readSessionFileHeaderAsync(parentFile))?.id;
			}
			const resolvedParent = parentId ?? parentFile;
			addChild(resolvedParent, childId);
			if (newlyDiscovered) {
				this.#markLineageEdge(resolvedParent, childId, childFile);
			}
		}

		return { fileById, childrenByParent };
	}

	#purgeSpoolCursors(sessionIds: Set<string>): void {
		const spoolDir = this.#options.paths.spoolDir;
		if (!existsSync(spoolDir)) return;
		walkFiles(spoolDir, (full, name) => {
			for (const sid of sessionIds) {
				if (name.includes(sid)) {
					try {
						rmSync(full, { force: true });
					} catch {
						/* ignore */
					}
					break;
				}
			}
		});
	}
}
