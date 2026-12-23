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
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type {
	BotReportNeedInput,
	BotReportNeedResult,
	BotSessionMetadata,
	BotUpdateMemoryInput,
	BotUpdateMemoryResult,
	DaemonAgentHttpRequest,
	DaemonAgentHttpResponse,
	DaemonIngestIpcBridge,
} from "@pika/agent-modules/host-context";
import {
	DEFAULT_CONVERSATION_TOOLS,
	isBotPermissionMode,
	isBotTriggerKind,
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
	type AgentRunState,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentTelemetrySnapshot,
	type AgentUIResponse,
	type BotPermissionMode,
	type BotToolsConfig,
	type BotTriggerKind,
	type Checkout,
	type ConversationTools,
	type NodeEvent,
	type NodeWorkerDiagnostic,
	type OrchestrationBoardCard,
	type PendingAgentUIRequest,
	type Requests,
	type Results,
	type ServiceTier,
} from "@pika/protocol/protocol";
import {
	conversationToolsRequireRecycle,
	DEFAULT_COALESCE_MS,
	IDLE_HIBERNATE_MS,
	normalizeConversationTools,
	PREWARM_IDLE_HIBERNATE_MS,
	type HostConfigPayload,
	type ParentToWorkerMessage,
	type WorkerInitMessage,
	type WorkerToParentMessage,
} from "./agent-host.ts";
import { extractBranchContextDetails } from "./agent-telemetry.ts";
import { inside, place, resolveDirectoryProjectIdentity, type Placement } from "./checkouts.ts";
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
	makeOversizedEntryStub,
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
const MAX_COMPLETED_AUTOMATED_BOT_RUNS = 64;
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

function compactAgentInfo(info: AgentInfo, maxBytes: number): AgentInfo {
	if (utf8Length(JSON.stringify(info)) <= maxBytes) return info;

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
		pendingRequests: [],
		...(info.kind ? { kind: info.kind } : {}),
	};
}

function agentListPriority(session: ManagedSession): number {
	if (session.record.archived) return 2;
	const isLiveOrActive =
		session.worker !== undefined ||
		session.attachments.size > 0 ||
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

export function isAutomatedBotRecord(record: Pick<CatalogAgentRecord, "kind" | "botTriggerKind">): boolean {
	return normalizeAgentKind(record.kind) === "bot" && record.botTriggerKind !== undefined && record.botTriggerKind !== "chat";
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
	onHttp?(options: Record<string, unknown>, sessionId?: string): Promise<DaemonAgentHttpResponse>;
	onCatalogChanged?(): void;
	onAgentUpsert?(record: CatalogAgentRecord): void;
	onAgentRemoved?(agentId: string): void;
	onSessionArchived?(sessionId: string, archived: boolean, pinned: boolean): void;
	onSessionDeleted?(sessionId: string): void;
	onSessionRotated?(oldSessionId: string, newSessionId: string): void;
	onBoardUpdate?(sessionId: string, cards: readonly OrchestrationBoardCard[], immediate?: boolean): void;
	getChatrooms?(sessionId: string): AgentChatroomSummary[] | undefined;
}

export interface BotWorkerBridge {
	reportNeed(botId: string, runId: string | undefined, input: BotReportNeedInput): Promise<BotReportNeedResult>;
	updateMemory(botId: string, runId: string | undefined, input: BotUpdateMemoryInput): Promise<BotUpdateMemoryResult>;
	resolveBotSessionConfig?(botId: string): { metadata: BotSessionMetadata; tools?: BotToolsConfig } | undefined;
}

export interface AgentManagerOptions {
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
	botBridge?: BotWorkerBridge;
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
}

export interface SessionIndexEntry {
	agentId: string;
	kind: AgentKind;
	sessionFile?: string;
}

export interface CatalogAgentRecord {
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
	generation: number;
	leafId: string | null;
	provider?: string;
	model?: string;
	thinking?: string;
	serviceTier?: ServiceTier;
	contextWindow?: number;
	sessionFile?: string;
	projectKey?: string;
	projectName?: string;
	projectRoot?: string;
	workspaceId?: string;
	conversationTools?: ConversationTools;
	botId?: string;
	botPermissionMode?: BotPermissionMode;
	botTriggerKind?: BotTriggerKind;
	botTools?: BotToolsConfig;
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
	pendingRecycle: boolean;
	prewarmedOnly: boolean;
	deferredHydration: boolean;
	pendingInitialPrompt: boolean;
	extensionErrorEmitted: boolean;
	hostExitEmitted: boolean;
	initErrorMessage?: string;
	loadedConversationTools?: ConversationTools;
	lastIdleAt: number;
	rssBytes: number;
	heapUsedBytes: number;
	rawSdkDeltas: number;
	coalescedWsFrames: number;
	activeOneShotProcesses: number;
	activeServiceProcesses: number;
	activeDescendants: number;
	stderrChunks: string[];
	stderrBytes: number;
	relayHandleIds: Set<string>;
	openIngestStreams: Set<string>;
	pendingRequests: Map<string, PendingWorkerRequest<unknown>>;
	onHibernateDeclined?: (activeDescendants: number) => void;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	rejectReady: (err: Error) => void;
}

interface HydrateOptions {
	queueIfFull?: boolean;
	prewarm?: boolean;
	deferredHydration?: boolean;
	initialPrompt?: AgentInitialPrompt;
	botMetadata?: BotSessionMetadata;
	botTools?: BotToolsConfig;
	maxTurns?: number;
}

interface QueuedHydration {
	agentId: string;
	resolve: () => void;
	reject: (err: NodeError) => void;
}

interface PersistedTelemetrySummary {
	telemetry?: AgentTelemetrySnapshot;
	contextUsage?: AgentContextUsage;
}

function stripTransientChatrooms(telemetry: AgentTelemetrySnapshot | undefined): AgentTelemetrySnapshot | undefined {
	if (!telemetry) return undefined;
	const { chatrooms: _dropped, ...rest } = telemetry;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

function serializeTelemetrySummary(session: ManagedSession): string | null {
	const telemetry = stripTransientChatrooms(session.telemetry);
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
				? stripTransientChatrooms(rec.telemetry as AgentTelemetrySnapshot)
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

interface ManagedSession {
	record: CatalogAgentRecord;
	placed: Placement | undefined;
	pendingRequests: Map<string, PendingAgentUIRequest>;
	attachments: Set<AgentPeer>;
	eventSeq: number;
	exited?: { code: number | null; signal: string | null };
	contextUsage?: AgentContextUsage;
	telemetry?: AgentTelemetrySnapshot;
	workspaceRooms?: string[];
	sessionModes?: string[];
	availableCommands?: AgentSlashCommand[];
	botMetadata?: BotSessionMetadata;
	initialLanguage?: string;
	worker?: LiveWorker;
	hydrating?: Promise<void>;
	toolsUpdatePromise?: Promise<void>;
	recyclePromise?: Promise<void>;
	evictPromise?: Promise<void>;
	prewarmPromoted?: boolean;
	cancelled?: boolean;
	servicePids: Set<number>;
}

function normalizeAgentKind(kind: unknown): AgentKind {
	return kind === "conversation" ? "conversation" : kind === "bot" ? "bot" : "agent";
}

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

const errMsg = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const newId = (): string => `a${randomBytes(8).toString("hex")}`;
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

	#interactiveCatalogCount(): number {
		return this.#countSessions((s) => !isAutomatedBotRecord(s.record));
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

	#makeSession(record: CatalogAgentRecord, placed: Placement | undefined): ManagedSession {
		return {
			record,
			placed,
			pendingRequests: new Map(),
			attachments: new Set(),
			eventSeq: 0,
			servicePids: new Set(),
		};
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
				context_window, session_file, workspace_id, project_key, project_name, project_root,
				conversation_tools_json, bot_id, bot_permission_mode, bot_trigger_kind, bot_tools_json,
				run_state, telemetry_summary_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

	#maybeRecycleConversation(session: ManagedSession): void {
		if (
			session.record.kind === "conversation" &&
			session.worker?.pendingRecycle &&
			this.#canRecycleWorkerNow(session, session.worker)
		) {
			void this.#recycleConversationWorker(session, true).catch(() => {});
		}
	}

	setRelayBridge(bridge: RelayWorkerBridge | undefined): void {
		this.#options.relayBridge = bridge;
	}

	setIngestBridge(bridge: DaemonIngestIpcBridge | undefined): void {
		this.#options.ingestBridge = bridge;
	}

	setBotBridge(bridge: BotWorkerBridge | undefined): void {
		this.#options.botBridge = bridge;
	}

	/** Returns true when `sessionId` belongs to a bot session for `botId` (used for Chatroom loop prevention). */
	isBotSession(sessionId: string, botId: string): boolean {
		const session = this.#resolveSessionBySid(sessionId);
		return Boolean(session && session.record.kind === "bot" && session.record.botId === botId);
	}

	#nodeId(): string {
		const id = this.#options.nodeId?.();
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : "local";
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
			if (!row.session_id || !row.agent_id || (row.kind !== "agent" && row.kind !== "conversation" && row.kind !== "bot")) continue;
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
			created_at: number;
			updated_at: number;
		}

		const interactiveRows = db
			.prepare(
				`SELECT * FROM sessions
				 WHERE NOT (kind = 'bot' AND bot_trigger_kind IS NOT NULL AND bot_trigger_kind != 'chat')
				 ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
			)
			.all(this.maxCatalogAgents) as unknown as SessionRow[];
		const automatedBotRows = db
			.prepare(
				`SELECT * FROM sessions
				 WHERE kind = 'bot' AND bot_trigger_kind IS NOT NULL AND bot_trigger_kind != 'chat'
				 ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
			)
			.all(MAX_COMPLETED_AUTOMATED_BOT_RUNS) as unknown as SessionRow[];
		const rows = [...interactiveRows, ...automatedBotRows];
		for (const row of rows) {
			if (!row.agent_id || !row.session_id || !row.cwd) continue;
			const resolvedKind: AgentKind = normalizeAgentKind(row.kind);
			const isAutoBot = resolvedKind === "bot" && row.bot_trigger_kind !== null && row.bot_trigger_kind !== "chat";
			if (!isAutoBot && this.#interactiveCatalogCount() >= this.maxCatalogAgents) continue;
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
			let parsedConvTools: Partial<ConversationTools> | undefined;
			if (resolvedKind === "conversation" && row.conversation_tools_json) {
				try {
					const obj = JSON.parse(row.conversation_tools_json) as unknown;
					if (obj && typeof obj === "object" && !Array.isArray(obj)) parsedConvTools = obj as Partial<ConversationTools>;
				} catch {
					/* fallback */
				}
			}
			let parsedBotTools: BotToolsConfig | undefined;
			if (resolvedKind === "bot" && row.bot_tools_json) {
				try {
					const obj = JSON.parse(row.bot_tools_json) as unknown;
					if (obj && typeof obj === "object" && !Array.isArray(obj)) parsedBotTools = obj as BotToolsConfig;
				} catch {
					/* fallback */
				}
			}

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
				generation: typeof row.generation === "number" ? row.generation : 1,
				leafId: row.leaf_id ?? null,
				...(row.provider ? { provider: row.provider } : {}),
				...(row.model ? { model: row.model } : {}),
				...(row.thinking ? { thinking: row.thinking } : {}),
				...(isServiceTier(row.service_tier) ? { serviceTier: row.service_tier } : {}),
				...(typeof row.context_window === "number" && Number.isFinite(row.context_window) && row.context_window > 0
					? { contextWindow: Math.round(row.context_window) }
					: {}),
				...(row.session_file ? { sessionFile: row.session_file } : {}),
				...(resolvedKind === "agent"
					? {
							...(row.project_key ? { projectKey: row.project_key } : {}),
							...(row.project_name ? { projectName: row.project_name } : {}),
							...(row.project_root ? { projectRoot: row.project_root } : {}),
							...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
						}
					: resolvedKind === "bot"
						? {
								...(row.bot_id ? { botId: row.bot_id } : {}),
								...(isBotPermissionMode(row.bot_permission_mode) ? { botPermissionMode: row.bot_permission_mode } : {}),
								...(isBotTriggerKind(row.bot_trigger_kind) ? { botTriggerKind: row.bot_trigger_kind } : {}),
								...(parsedBotTools ? { botTools: parsedBotTools } : {}),
							}
						: { conversationTools: normalizeConversationTools(parsedConvTools) }),
				createdAt: typeof row.created_at === "number" ? row.created_at : Date.now(),
				updatedAt: typeof row.updated_at === "number" ? row.updated_at : Date.now(),
				// No workers survive a daemon restart; previously active runs become hibernated/interrupted.
				runState: row.run_state === "interrupted" ? "interrupted" : "hibernated",
			};

			const session = this.#makeSession(normalized, resolvedKind === "agent" ? this.#options.place(normalized.realCwd) : undefined);
			const summary = parseTelemetrySummary(row.telemetry_summary_json);
			if (summary.telemetry) session.telemetry = summary.telemetry;
			if (summary.contextUsage) session.contextUsage = summary.contextUsage;

			this.#sessions.set(normalized.agentId, session);
			for (const sid of sessionIds) {
				this.#bySessionId.set(sid, session);
				this.#setIndexEntry(sid, normalized.agentId, resolvedKind, sid === normalized.sessionId ? normalized.sessionFile : undefined, false);
			}
		}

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
			kind === "agent" ? (r.projectKey ?? null) : null,
			kind === "agent" ? (r.projectName ?? null) : null,
			kind === "agent" ? (r.projectRoot ?? null) : null,
			kind === "conversation" ? JSON.stringify(normalizeConversationTools(r.conversationTools)) : null,
			kind === "bot" ? (r.botId ?? null) : null,
			kind === "bot" ? (r.botPermissionMode ?? null) : null,
			kind === "bot" ? (r.botTriggerKind ?? null) : null,
			kind === "bot" && r.botTools ? JSON.stringify(r.botTools) : null,
			r.runState,
			serializeTelemetrySummary(session),
			r.createdAt,
			r.updatedAt,
		);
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

	#flushDirtyCatalog(): void {
		if (this.#catalogFlushTimer) {
			clearTimeout(this.#catalogFlushTimer);
			this.#catalogFlushTimer = undefined;
		}
		if (
			this.#dirtySessions.size === 0 &&
			this.#deletedSessions.size === 0 &&
			this.#dirtyIndex.size === 0 &&
			this.#deletedIndex.size === 0 &&
			this.#dirtyLineage.length === 0 &&
			this.#deletedLineageSids.size === 0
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
			});
		} catch (error) {
			this.#options.log(`failed to persist sessions catalog to node.sqlite: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	#recordSessionLink(session: ManagedSession, nextSessionId: string, nextSessionFile?: string): boolean {
		const r = session.record;
		const prevSessionId = r.sessionId;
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
			this.#markLineageEdge(prevSessionId, targetSessionId, nextSessionFile);
			if (r.rootSessionId && r.rootSessionId !== prevSessionId) {
				this.#markLineageEdge(r.rootSessionId, targetSessionId, nextSessionFile);
			}
			this.#options.relayBridge?.onSessionRotated?.(prevSessionId, targetSessionId);
		}
		return rotated;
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

	#info(session: ManagedSession): AgentInfo {
		const r = session.record;
		const kind = normalizeAgentKind(r.kind);
		const isConversation = kind === "conversation";
		const isBot = kind === "bot";
		const activeDescendants = session.worker ? Math.max(0, Math.floor(session.worker.activeDescendants)) : 0;
		const telemetry = this.#telemetryForInfo(session);
		const safeName = normalizeAgentSessionName(r.name);
		return {
			agentId: r.agentId,
			sessionId: r.sessionId,
			rootSessionId: r.rootSessionId,
			cwd: r.cwd,
			...(safeName ? { name: safeName } : {}),
			runState: r.runState,
			archived: r.archived,
			pinned: r.pinned,
			generation: r.generation,
			leafId: r.leafId,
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
			...(!isConversation && !isBot && session.placed
				? { checkoutId: session.placed.checkoutId, worktreePath: session.placed.worktreePath }
				: {}),
			...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
			...(telemetry ? { telemetry } : {}),
			...(session.sessionModes !== undefined ? { sessionModes: session.sessionModes } : {}),
			kind,
			...(!isConversation && !isBot && r.workspaceId ? { workspaceId: r.workspaceId } : {}),
			...(!isConversation && !isBot && r.projectKey ? { projectKey: r.projectKey } : {}),
			...(!isConversation && !isBot && r.projectName ? { projectName: r.projectName } : {}),
			...(!isConversation && !isBot && r.projectRoot ? { projectRoot: r.projectRoot } : {}),
			...(isConversation ? { conversationTools: normalizeConversationTools(r.conversationTools) } : {}),
			...(isBot && r.botId ? { botId: r.botId } : {}),
			...(isBot && r.botPermissionMode ? { botPermissionMode: r.botPermissionMode } : {}),
			...(isBot && r.botTriggerKind ? { botTriggerKind: r.botTriggerKind } : {}),
			activeDescendants,
		};
	}

	list(options: { includeArchived?: boolean } = {}): { agents: AgentInfo[]; truncated?: boolean } {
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
			...(r.conversationTools ? { conversationTools: { ...r.conversationTools } } : {}),
			...(r.botTools ? { botTools: { ...r.botTools } } : {}),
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
			if (session.worker.activeOneShotProcesses > 0) continue;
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
		if (!options.force && (worker.activeDescendants > 0 || worker.activeOneShotProcesses > 0)) {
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

	async #ensureHydrated(session: ManagedSession, options: HydrateOptions = {}): Promise<void> {
		if (session.evictPromise) {
			await session.evictPromise;
		}
		if (isWorkerActive(session.worker)) {
			await session.worker.readyPromise;
			return;
		}
		if (session.hydrating) {
			return session.hydrating;
		}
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
					this.#hydrationQueue.push({
						agentId: session.record.agentId,
						resolve: () => {
							const target = this.#sessions.get(session.record.agentId);
							if (target && !target.worker && !target.cancelled && target.record.runState === "queued") {
								void this.#spawnWorkerFor(target, options).catch((err) => {
									this.#options.log(
										`queued hydration failed for ${target.record.agentId}: ${err instanceof Error ? err.message : String(err)}`,
									);
								});
							}
						},
						reject: () => {},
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

		const sessionKind: AgentKind = normalizeAgentKind(session.record.kind);
		const isConversation = sessionKind === "conversation";
		const isBot = sessionKind === "bot";

		if (sessionKind === "agent") {
			this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		} else if (!existsSync(session.record.cwd)) {
			mkdirSync(session.record.cwd, { recursive: true, mode: 0o700 });
			chmodSync(session.record.cwd, 0o700);
		}

		const conversationTools = isConversation ? normalizeConversationTools(session.record.conversationTools) : undefined;
		const resolvedBotConfig =
			isBot && session.record.botId && !options.botMetadata && !session.botMetadata
				? this.#options.botBridge?.resolveBotSessionConfig?.(session.record.botId)
				: undefined;
		const botMetadata = isBot ? (options.botMetadata ?? session.botMetadata ?? resolvedBotConfig?.metadata) : undefined;
		const botTools = isBot ? (options.botTools ?? session.record.botTools ?? resolvedBotConfig?.tools) : undefined;
		if (isBot && botMetadata) {
			session.botMetadata = botMetadata;
		}
		const prewarmedOnly = Boolean(options.prewarm && !session.prewarmPromoted);
		if (!prewarmedOnly) {
			session.prewarmPromoted = false;
		}

		const child = fork(workerScript, [], {
			cwd: session.record.cwd,
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			execArgv: [`--max-old-space-size=${maxOldSpaceMb}`],
			env: cleanEnv,
		});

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
			pendingRecycle: false,
			prewarmedOnly,
			deferredHydration: Boolean(options.deferredHydration),
			pendingInitialPrompt: Boolean(options.initialPrompt),
			extensionErrorEmitted: false,
			hostExitEmitted: false,
			...(conversationTools ? { loadedConversationTools: { ...conversationTools } } : {}),
			lastIdleAt: Date.now(),
			rssBytes: 0,
			heapUsedBytes: 0,
			rawSdkDeltas: 0,
			coalescedWsFrames: 0,
			activeOneShotProcesses: 0,
			activeServiceProcesses: 0,
			activeDescendants: 0,
			stderrChunks: [],
			stderrBytes: 0,
			relayHandleIds: new Set(),
			openIngestStreams: new Set(),
			pendingRequests: new Map(),
			readyPromise,
			resolveReady,
			rejectReady,
		};

		session.worker = worker;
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
			worker.rejectReady(new NodeError("io", `agent-host spawn error: ${error.message}`));
		});

		const sessionDir = isConversation
			? session.record.sessionFile
				? dirname(session.record.sessionFile)
				: session.record.cwd
			: this.#options.paths.agentSessions;

		const memoryConfig =
			cfg.memory || cfg.dreamIdleMinutes !== undefined
				? {
						...(cfg.dreamIdleMinutes !== undefined ? { dreamIdleMinutes: cfg.dreamIdleMinutes } : {}),
						...(cfg.memory ?? {}),
					}
				: undefined;
		const hostConfig: HostConfigPayload = {
			// Security invariant (Wave 2): NEVER pass `pkn_` credentials to worker processes.
			// Workers receive only the non-secret server URL for status display; all server HTTP/WS runs in daemon.
			...(cfg.server ? { serverUrl: cfg.server.url } : { disabled: true }),
			nodeHome: this.#options.paths.home,
			agentDir: this.#options.paths.agentDir,
			sessionKind,
			...(conversationTools ? { conversationTools: { ...conversationTools } } : {}),
			...(isBot && session.record.botId ? { botId: session.record.botId } : {}),
			...(isBot && (botMetadata?.permissionMode ?? session.record.botPermissionMode)
				? { botPermissionMode: botMetadata?.permissionMode ?? session.record.botPermissionMode }
				: {}),
			...(sessionKind === "agent" && cfg.optionalModules?.length ? { optionalModules: cfg.optionalModules } : {}),
			...(memoryConfig ? { memory: memoryConfig } : {}),
			...(cfg.relay ? { relay: { ...cfg.relay } } : {}),
			...(session.initialLanguage ? { defaultLanguage: session.initialLanguage } : {}),
		};

		const init: WorkerInitMessage = {
			type: "init",
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			rootSessionId: session.record.rootSessionId,
			cwd: session.record.cwd,
			agentDir: this.#options.paths.agentDir,
			sessionDir,
			sessionKind,
			...(conversationTools ? { conversationTools: { ...conversationTools } } : {}),
			...(botMetadata ? { botMetadata } : {}),
			...(botTools ? { botTools } : {}),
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

	/**
	 * Ring-buffers completed automated bot run catalog records (`kind === "bot"` with non-`"chat"` trigger)
	 * so automated cron/webhook/chatroom runs never exhaust the interactive `maxCatalogAgents` cap.
	 */
	pruneAutomatedBotSessions(maxCompleted = MAX_COMPLETED_AUTOMATED_BOT_RUNS): number {
		const candidates: ManagedSession[] = [];
		for (const s of this.#sessions.values()) {
			if (!isAutomatedBotRecord(s.record)) continue;
			if (s.worker || s.hydrating || s.attachments.size > 0 || s.record.pinned) continue;
			if (
				s.record.runState === "running" ||
				s.record.runState === "queued" ||
				s.record.runState === "waiting_input" ||
				s.record.runState === "waiting_approval"
			) {
				continue;
			}
			candidates.push(s);
		}
		const excess = candidates.length - Math.max(0, maxCompleted);
		if (excess <= 0) return 0;
		candidates.sort((a, b) => a.record.updatedAt - b.record.updatedAt || (a.record.agentId < b.record.agentId ? -1 : 1));
		const toRemove = candidates.slice(0, excess);
		for (const session of toRemove) {
			const sids = normalizeSessionIds(session.record.rootSessionId, session.record.sessionId, session.record.sessionIds);
			for (const sid of sids) {
				this.#bySessionId.delete(sid);
				this.#sessionIndex.delete(sid);
				this.#markIndexDeleted(sid);
			}
			this.#sessions.delete(session.record.agentId);
			this.#markSessionDeleted(session.record.agentId);
			this.#options.broadcast({ type: "agent.removed", agentId: session.record.agentId });
			this.#options.relayBridge?.onAgentRemoved?.(session.record.agentId);
		}
		this.#flushDirtyCatalog();
		return toRemove.length;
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
		},
	): boolean {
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
		if (msg.sessionModes !== undefined) session.sessionModes = msg.sessionModes;
		if (msg.availableCommands !== undefined) session.availableCommands = msg.availableCommands;
		if (typeof msg.activeDescendants === "number" && Number.isFinite(msg.activeDescendants)) {
			worker.activeDescendants = Math.max(0, Math.floor(msg.activeDescendants));
		}
		session.record.updatedAt = Date.now();
		return nameChanged;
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
		session.pendingRequests.clear();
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
		let resolvedScopeKey: string | undefined;
		let resolvedProjectName: string | undefined;
		if (request.resolveProjectScope) {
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

		const enrichedQuery =
			request.method === "GET" && request.resolveProjectScope
				? {
						...(resolvedScopeKey ? { scopeKey: resolvedScopeKey } : {}),
						...(resolvedProjectName ? { projectName: resolvedProjectName } : {}),
						...(request.query ?? {}),
					}
				: request.query;

		let enrichedBody = request.body;
		if (request.method !== "GET" && request.resolveProjectScope) {
			const baseBody =
				request.body && typeof request.body === "object" && !Array.isArray(request.body)
					? (request.body as Record<string, unknown>)
					: {};
			enrichedBody = {
				...(resolvedScopeKey && baseBody.scopeKey === undefined ? { scopeKey: resolvedScopeKey } : {}),
				...(resolvedProjectName && baseBody.projectName === undefined ? { projectName: resolvedProjectName } : {}),
				...baseBody,
			};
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
				const rotated = this.#recordSessionLink(session, msg.sessionId || session.record.sessionId, msg.sessionFile);
				session.record.leafId = msg.leafId ?? session.record.leafId;
				const nameChanged = this.#applyWorkerMetadata(session, worker, msg);
				session.record.runState = worker.pendingInitialPrompt ? "running" : "idle";
				worker.resolveReady();
				if (rotated || nameChanged) {
					this.#persistSessionNow(session);
					this.#notifyRelayUpsert(session, nameChanged);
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
				const next = msg.runState as AgentRunState;
				session.record.runState = next;
				session.record.leafId = msg.leafId;
				const rotated = msg.sessionId ? this.#recordSessionLink(session, msg.sessionId, msg.sessionFile) : false;
				if (!msg.sessionId && msg.sessionFile) {
					this.#recordSessionLink(session, session.record.sessionId, msg.sessionFile);
				}
				const nameChanged = this.#applyWorkerMetadata(session, worker, msg);
				if (next === "running") {
					this.#notifyRunWaitersRunning(session.record.agentId);
				} else if (next === "idle") {
					worker.lastIdleAt = Date.now();
					if (prev === "running" || prev === "waiting_input" || prev === "waiting_approval") {
						worker.pendingInitialPrompt = false;
						if (normalizeAgentKind(session.record.kind) === "agent") {
							this.#options.onRunSettled?.(session.record.cwd, session.record.sessionId);
							void this.refreshProjectIdentity(session.record.agentId).catch(() => {});
						}
					}
					this.#notifyRunWaitersIdle(session.record.agentId);
					this.#checkDrainWaiters();
				}
				if (prev !== next || rotated || nameChanged) {
					this.#persistSessionNow(session);
				} else {
					this.#scheduleCatalogFlush(session);
				}
				if (prev !== next || nameChanged) this.#options.onChanged?.();
				if (rotated || nameChanged) this.#notifyRelayUpsert(session, true);
				this.#broadcastStatus(session, msg.availableCommands);
				this.#maybeRecycleConversation(session);
				return;
			}
			case "ui_request": {
				session.pendingRequests.set(msg.request.id, msg.request);
				this.#broadcastStatus(session);
				return;
			}
			case "command_reply": {
				const pending = this.#takePendingRequest<AgentCommandResponse>(worker, msg.reqId);
				if (!pending) return;
				if (!msg.ok) {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent command failed"));
					return;
				}
				if (msg.data) {
					const nextSid = typeof msg.data.sessionId === "string" ? msg.data.sessionId : undefined;
					const nextFile = typeof msg.data.sessionFile === "string" ? msg.data.sessionFile : undefined;
					const rotated = nextSid ? this.#recordSessionLink(session, nextSid, nextFile) : false;
					if (!nextSid && nextFile) this.#recordSessionLink(session, session.record.sessionId, nextFile);
					if (typeof msg.data.leafId === "string" || msg.data.leafId === null) session.record.leafId = msg.data.leafId;
					if (typeof msg.data.provider === "string") session.record.provider = msg.data.provider;
					if (typeof msg.data.model === "string") session.record.model = msg.data.model;
					if (typeof msg.data.thinking === "string") session.record.thinking = msg.data.thinking;
					if (isServiceTier(msg.data.serviceTier)) session.record.serviceTier = msg.data.serviceTier;
					this.#persistSessionNow(session);
					if (rotated) this.#notifyRelayUpsert(session, true);
				}
				pending.resolve({ command: pending.command ?? "", ...(msg.data ? { data: msg.data } : {}) });
				return;
			}
			case "conversation.update_tools_reply": {
				const pending = this.#takePendingRequest<{ needsRecycle: boolean; tools?: string[] }>(worker, msg.reqId);
				if (!pending) return;
				if (msg.ok) pending.resolve({ needsRecycle: Boolean(msg.needsRecycle), ...(msg.tools ? { tools: msg.tools } : {}) });
				else pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "conversation.updateTools failed"));
				return;
			}
			case "context_details.reply": {
				const pending = this.#takePendingRequest<AgentContextDetailsResult>(worker, msg.reqId);
				if (!pending) return;
				if (msg.ok && msg.result) pending.resolve(msg.result);
				else pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent.context_details failed"));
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
				this.#options.ingestBridge?.openStream({
					sessionId: msg.sessionId,
					sessionFile: msg.sessionFile,
					cwd: msg.cwd,
					...(msg.meta ? { meta: msg.meta } : {}),
				});
				return;
			}
			case "ingest.set_meta": {
				this.#options.ingestBridge?.setMeta({ sessionId: msg.sessionId, meta: msg.meta });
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
				this.#options.relayBridge?.onSend(msg.handleId, msg.frame);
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
				void bridge.onHttp(msg.options, session.record.sessionId).then(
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
			case "bot.report_need": {
				const bridge = this.#options.botBridge;
				if (!bridge) {
					this.#sendToWorker(worker, {
						type: "bot.report_need_reply",
						callId: msg.callId,
						result: { ok: false, error: "bot host bridge unavailable" },
					});
					return;
				}
				void bridge.reportNeed(msg.botId, msg.runId, msg.input).then(
					(result) => this.#sendToWorker(worker, { type: "bot.report_need_reply", callId: msg.callId, result }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "bot.report_need_reply",
							callId: msg.callId,
							result: { ok: false, error: errMsg(error) },
						}),
				);
				return;
			}
			case "bot.update_memory": {
				const bridge = this.#options.botBridge;
				if (!bridge) {
					this.#sendToWorker(worker, {
						type: "bot.update_memory_reply",
						callId: msg.callId,
						result: { ok: false, error: "bot host bridge unavailable" },
					});
					return;
				}
				void bridge.updateMemory(msg.botId, msg.runId, msg.input).then(
					(result) => this.#sendToWorker(worker, { type: "bot.update_memory_reply", callId: msg.callId, result }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "bot.update_memory_reply",
							callId: msg.callId,
							result: { ok: false, error: errMsg(error) },
						}),
				);
				return;
			}
			case "stats.reply": {
				worker.rssBytes = msg.rssBytes;
				worker.heapUsedBytes = msg.heapUsedBytes;
				worker.activeOneShotProcesses = msg.activeOneShotProcesses;
				worker.activeServiceProcesses = msg.activeServiceProcesses;
				if (typeof msg.activeDescendants === "number" && Number.isFinite(msg.activeDescendants)) {
					worker.activeDescendants = Math.max(0, Math.floor(msg.activeDescendants));
				}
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

	#onWorkerExit(session: ManagedSession, worker: LiveWorker, code: number | null, signal: NodeJS.Signals | null): void {
		for (const handleId of worker.relayHandleIds) {
			this.#options.relayBridge?.onDisconnect(handleId);
		}
		worker.relayHandleIds.clear();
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

		if (session.worker !== worker) return;
		session.worker = undefined;
		// Prune dead detached service PIDs so exited PIDs cannot accumulate or collide on OS PID reuse.
		for (const pid of [...session.servicePids]) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException)?.code === "ESRCH") {
					session.servicePids.delete(pid);
				}
			}
		}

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

	#deliverEvent(session: ManagedSession, event: AgentEventPayload): void {
		let hasOpenPeer = false;
		for (const peer of session.attachments) {
			if (!peer.closed) {
				hasOpenPeer = true;
				break;
			}
		}
		if (!hasOpenPeer) return;

		const nextSeq = session.eventSeq + 1;
		let safeEvent = event;
		let frame: NodeEvent = {
			type: "agent.event",
			agentId: session.record.agentId,
			generation: session.record.generation,
			seq: nextSeq,
			event: safeEvent,
		};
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
					const rawEntryJson = JSON.stringify(rawEntry);
					safeEvent = {
						type: "entry_appended",
						agentId: session.record.agentId,
						entry: makeOversizedEntryStub(
							rawEntry.id,
							rawEntry.type,
							typeof rawEntry.parentId === "string" ? rawEntry.parentId : null,
							rawEntryJson,
							Buffer.byteLength(rawEntryJson, "utf8"),
						),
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
					const rawEntryJson = JSON.stringify(rawEntry);
					stubEntry = makeOversizedEntryStub(
						rawEntry.id,
						rawEntry.type,
						typeof rawEntry.parentId === "string" ? rawEntry.parentId : null,
						rawEntryJson,
						Buffer.byteLength(rawEntryJson, "utf8"),
					);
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
			}
			frame = {
				type: "agent.event",
				agentId: session.record.agentId,
				generation: session.record.generation,
				seq: nextSeq,
				event: safeEvent,
			};
			wireBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
			if (wireBytes > MAX_AGENT_EVENT_WIRE_BYTES) {
				// Emit a compact resync/truncation marker carrying `nextSeq` so sequence numbers stay contiguous
				// without silently dropping frames and creating sequence gaps on attached peers.
				safeEvent = {
					type: "event_truncated",
					agentId: session.record.agentId,
					originalType,
					byteLength: originalBytes,
					resync: true,
					...(session.record.leafId ? { leafId: session.record.leafId } : {}),
				};
				frame = {
					type: "agent.event",
					agentId: session.record.agentId,
					generation: session.record.generation,
					seq: nextSeq,
					event: safeEvent,
				};
				wireBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
				this.#options.log(
					`truncated oversized agent.event (${originalType}, ${originalBytes} bytes > ${MAX_AGENT_EVENT_WIRE_BYTES}) for ${session.record.agentId} to protect shared E2E channel`,
				);
				if (wireBytes > MAX_AGENT_EVENT_WIRE_BYTES) {
					return;
				}
			}
		}
		session.eventSeq = nextSeq;
		for (const peer of session.attachments) {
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
			botMetadata?: BotSessionMetadata;
			botTools?: BotToolsConfig;
			maxTurns?: number;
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
		},
	): Promise<Results["agent.spawn"]> {
		// Re-check synchronously immediately before inserting to close any async TOCTOU window (e.g. git identity probe).
		if (this.#sessions.has(setup.agentId)) {
			setup.onFailCleanup?.();
			throw new NodeError("conflict", `agent ${setup.agentId} already exists`);
		}
		const isAutoBot = isAutomatedBotRecord({ kind: setup.kind, botTriggerKind: setup.extraRecord.botTriggerKind });
		if (isAutoBot) {
			this.pruneAutomatedBotSessions(Math.max(0, MAX_COMPLETED_AUTOMATED_BOT_RUNS - 1));
		} else if (this.#interactiveCatalogCount() >= this.maxCatalogAgents) {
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
		const session = this.#makeSession(record, setup.placed);
		const normalizedLanguage = normalizeAgentLanguage(params.language);
		if (normalizedLanguage) session.initialLanguage = normalizedLanguage;
		if (setup.botMetadata) session.botMetadata = setup.botMetadata;
		this.#sessions.set(setup.agentId, session);
		this.#recordSessionLink(session, setup.sessionId);
		if (attached && peer) session.attachments.add(peer);
		this.#persistSessionNow(session);

		const broadcastCreated = (info: AgentInfo) => {
			this.#options.broadcast(
				{ type: "agent.created", agent: info, ...(params.clientNonce ? { clientNonce: params.clientNonce } : {}) },
				peer,
			);
			this.#notifyRelayUpsert(session, true);
		};

		const hydrateOpts: HydrateOptions = {
			...(setup.botMetadata ? { botMetadata: setup.botMetadata } : {}),
			...(setup.botTools ? { botTools: setup.botTools } : {}),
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

		try {
			await this.#ensureHydrated(session, hydrateOpts);
		} catch (error) {
			if (error instanceof NodeError && error.code === "busy_queued") {
				broadcastCreated(this.#info(session));
				throw error;
			}
			this.#sessions.delete(setup.agentId);
			this.#bySessionId.delete(setup.sessionId);
			this.#sessionIndex.delete(setup.sessionId);
			this.#markSessionDeleted(setup.agentId);
			this.#markIndexDeleted(setup.sessionId);
			setup.onFailCleanup?.();
			this.#flushDirtyCatalog();
			throw error;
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

	async spawn(
		peer: AgentPeer | undefined,
		params: Requests["agent.spawn"],
	): Promise<Results["agent.spawn"]> {
		const { profile, ...base } = params;
		if (profile.kind === "conversation") {
			return await this.spawnConversation(peer, {
				...base,
				...(profile.tools ? { conversationTools: profile.tools } : {}),
			});
		}
		if (profile.kind === "bot") {
			const resolved = this.#options.botBridge?.resolveBotSessionConfig?.(profile.botId);
			if (!resolved) {
				throw new NodeError("not_found", `bot ${profile.botId} is not materialized on this node`);
			}
			return await this.spawnBotSession(peer, {
				...base,
				botId: profile.botId,
				botPermissionMode: resolved.metadata.permissionMode,
				botTriggerKind: resolved.metadata.triggerKind,
				botMetadata: resolved.metadata,
				...(resolved.tools ? { botTools: resolved.tools } : {}),
				cwd: resolved.metadata.botDir ? join(resolved.metadata.botDir, "workspace") : this.#options.paths.home,
				allowManagedBotWorkspace: true,
			});
		}
		const resolvedAgentId = base.agentId ?? newId();
		if (base.agentId && this.#sessions.has(base.agentId)) {
			throw new NodeError("conflict", `agent ${base.agentId} already exists`);
		}
		if (this.#interactiveCatalogCount() >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		const cwd = profile.cwd;
		assertAllowedNodePath(cwd, {
			nodeHome: this.#options.paths.home,
			uploadsDir: this.#options.paths.uploads,
			...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
		});
		let stat;
		try {
			stat = statSync(cwd);
		} catch {
			throw new NodeError("not_found", `no directory ${cwd}`);
		}
		if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${cwd} is not a directory`);

		const realCwd = safeRealpath(cwd);

		const project = await resolveDirectoryProjectIdentity(realCwd, this.#nodeId());
		return this.#spawnSession(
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
				},
			},
			base,
		);
	}

	/** Spawns a managed `"bot"` Pi RPC session with `resolveBotManifest` and `BotHostBridge` injected. */
	async spawnBotSession(
		peer: AgentPeer | undefined,
		params: {
			agentId?: string;
			botId: string;
			botPermissionMode: BotPermissionMode;
			botTriggerKind?: BotTriggerKind;
			botMetadata: BotSessionMetadata;
			botTools?: BotToolsConfig;
			cwd: string;
			allowManagedBotWorkspace?: boolean;
			maxTurns?: number;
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
		},
	): Promise<Results["agent.spawn"]> {
		const resolvedAgentId = params.agentId ?? newId();
		if (params.agentId && this.#sessions.has(params.agentId)) {
			throw new NodeError("conflict", `agent ${params.agentId} already exists`);
		}
		const resolvedTriggerKind = params.botTriggerKind ?? params.botMetadata.triggerKind;
		const isAutoBot = resolvedTriggerKind !== undefined && resolvedTriggerKind !== "chat";
		if (!isAutoBot && this.#interactiveCatalogCount() >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		if (!params.allowManagedBotWorkspace) {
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
		return this.#spawnSession(
			peer,
			{
				kind: "bot",
				agentId: resolvedAgentId,
				sessionId: `sess_${randomBytes(12).toString("hex")}`,
				cwd: params.cwd,
				realCwd,
				placed: undefined,
				extraRecord: {
					botId: params.botId,
					botPermissionMode: params.botPermissionMode,
					botTriggerKind: resolvedTriggerKind,
					...(params.botTools ? { botTools: { ...params.botTools } } : {}),
				},
				botMetadata: params.botMetadata,
				...(params.botTools ? { botTools: params.botTools } : {}),
				...(params.maxTurns ? { maxTurns: params.maxTurns } : {}),
			},
			params,
		);
	}

	async spawnConversation(
		peer: AgentPeer | undefined,
		params: {
			agentId?: string;
			name?: string;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			language?: string;
			conversationTools?: ConversationTools;
			clientNonce?: string;
			autoAttach?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
		const resolvedAgentId = params.agentId ?? newId();
		if (params.agentId && this.#sessions.has(params.agentId)) {
			throw new NodeError("conflict", `agent ${params.agentId} already exists`);
		}
		if (this.#interactiveCatalogCount() >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		ensureDirs(this.#options.paths);
		const sessionId = `sess_${randomBytes(12).toString("hex")}`;
		const convDir = join(this.#options.paths.conversationsDir, sessionId);
		mkdirSync(convDir, { recursive: true, mode: 0o700 });
		chmodSync(convDir, 0o700);
		const realCwd = safeRealpath(convDir);

		return this.#spawnSession(
			peer,
			{
				kind: "conversation",
				agentId: resolvedAgentId,
				sessionId,
				cwd: convDir,
				realCwd,
				placed: undefined,
				extraRecord: { conversationTools: normalizeConversationTools(params.conversationTools) },
				onFailCleanup: () => {
					try {
						rmSync(convDir, { recursive: true, force: true });
					} catch {
						/* ignore */
					}
				},
			},
			params,
		);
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
			session.recyclePromise ||
			session.evictPromise
		) {
			return { status: "skipped_state", agentId };
		}
		if (!this.#hasPrewarmHeadroom()) return { status: "skipped_headroom", agentId };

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

	#canRecycleWorkerNow(session: ManagedSession, worker: LiveWorker): boolean {
		return (
			isWorkerActive(worker) &&
			session.record.runState === "idle" &&
			session.pendingRequests.size === 0 &&
			worker.activeDescendants === 0 &&
			worker.activeOneShotProcesses === 0
		);
	}

	async #recycleConversationWorker(session: ManagedSession, rehydrate: boolean): Promise<void> {
		if (session.recyclePromise) {
			await session.recyclePromise;
			return;
		}
		const worker = session.worker;
		if (!worker || !worker.pendingRecycle || !this.#canRecycleWorkerNow(session, worker)) return;
		const run = (async () => {
			worker.pendingRecycle = false;
			const evicted = await this.#evictWorker(session);
			if (!evicted) {
				if (session.worker === worker) worker.pendingRecycle = true;
				return;
			}
			if (rehydrate && !this.#disposed && this.#sessions.has(session.record.agentId)) {
				await this.#ensureHydrated(session);
			}
		})();
		session.recyclePromise = run;
		try {
			await run;
		} finally {
			if (session.recyclePromise === run) session.recyclePromise = undefined;
		}
	}

	#sendUpdateToolsToWorker(
		worker: LiveWorker,
		conversationTools: ConversationTools,
	): Promise<{ needsRecycle: boolean; tools?: string[] }> {
		return this.#sendWorkerRequest(
			worker,
			"ctools",
			(reqId) => ({ type: "conversation.update_tools", reqId, conversationTools }),
			{ timeoutError: "conversation.updateTools timed out" },
		);
	}

	async #applyToolsUpdateToWorker(session: ManagedSession, worker: LiveWorker, tools: ConversationTools): Promise<void> {
		const reply = await this.#sendUpdateToolsToWorker(worker, tools);
		if (session.worker === worker) worker.pendingRecycle = reply.needsRecycle;
		if (reply.needsRecycle && this.#canRecycleWorkerNow(session, worker)) {
			await this.#recycleConversationWorker(session, true);
		}
	}

	async updateConversationTools(agentId: string, tools: ConversationTools): Promise<AgentInfo> {
		const session = this.#requireAgent(agentId);
		if (session.record.kind !== "conversation") {
			throw new NodeError("invalid", `agent ${agentId} is not a conversation`);
		}
		const nextTools = normalizeConversationTools(tools);
		session.record.conversationTools = nextTools;
		session.record.updatedAt = Date.now();
		this.#persistSessionNow(session);

		const worker = session.worker;
		const workerLive = isWorkerActive(worker, true);
		const needsImmediateLowRamRecycle =
			workerLive &&
			Boolean(worker.loadedConversationTools && conversationToolsRequireRecycle(worker.loadedConversationTools, nextTools)) &&
			this.#canRecycleWorkerNow(session, worker) &&
			!this.#hasEnoughMemory();

		if (needsImmediateLowRamRecycle && worker) {
			try {
				if (session.toolsUpdatePromise) await session.toolsUpdatePromise;
				await this.#applyToolsUpdateToWorker(session, worker, nextTools);
				return this.#info(session);
			} finally {
				this.#broadcastStatus(session);
			}
		}

		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });

		if (workerLive || session.hydrating || session.recyclePromise) {
			const prev = session.toolsUpdatePromise;
			const task = (async () => {
				if (prev) await prev.catch(() => {});
				if (session.hydrating) await session.hydrating.catch(() => {});
				if (session.recyclePromise) await session.recyclePromise.catch(() => {});
				if (this.#disposed || !this.#sessions.has(session.record.agentId)) return;
				const currentWorker = session.worker;
				if (!isWorkerActive(currentWorker)) return;
				await this.#applyToolsUpdateToWorker(session, currentWorker, normalizeConversationTools(session.record.conversationTools));
			})()
				.catch((error) => {
					this.#options.log(
						`background conversation.updateTools failed for ${session.record.agentId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				})
				.finally(() => {
					if (session.toolsUpdatePromise === task) session.toolsUpdatePromise = undefined;
				});
			session.toolsUpdatePromise = task;
		}
		return info;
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
					runState: session.record.runState,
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
			if (!session.worker && session.record.kind !== "conversation") {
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
			runState: session.record.runState,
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
		session.attachments.add(peer);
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

	async command(agentId: string, command: AgentCommand): Promise<{ response: AgentCommandResponse; agent?: AgentInfo }> {
		const session = this.#requireAgent(agentId);
		if (command.type === "orchestration" && session.record.kind === "conversation") {
			throw new NodeError("unsupported", "orchestration commands are not supported in conversation sessions");
		}
		session.cancelled = false;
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
			!session.recyclePromise &&
			!session.toolsUpdatePromise &&
			!session.evictPromise
		) {
			let data: Record<string, unknown>;
			if (command.type === "set_model") {
				session.record.provider = command.provider;
				session.record.model = command.modelId;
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
		while (session.toolsUpdatePromise || session.recyclePromise || session.evictPromise) {
			if (session.toolsUpdatePromise) await session.toolsUpdatePromise;
			if (session.recyclePromise) await session.recyclePromise;
			if (session.evictPromise) await session.evictPromise;
		}
		if (
			session.record.kind === "conversation" &&
			session.worker?.pendingRecycle &&
			this.#canRecycleWorkerNow(session, session.worker)
		) {
			await this.#recycleConversationWorker(session, true);
		}
		await this.#ensureHydrated(session);
		const worker = session.worker;
		if (!worker) throw new NodeError("exited", `agent ${agentId} worker is not running`);
		worker.prewarmedOnly = false;

		const response = await this.#sendWorkerRequest<AgentCommandResponse>(
			worker,
			"cmd",
			(reqId) => ({ type: "command", reqId, command }),
			{ command: command.type, timeoutError: `agent command ${command.type} timed out` },
		);
		const responseBytes = utf8Length(JSON.stringify(response));
		const maxAgentBytes = Math.max(2_048, MAX_AGENT_REPLY_WIRE_BYTES - REPLY_WRAPPER_OVERHEAD_BYTES - responseBytes - 64);
		return { response, agent: compactAgentInfo(this.#info(session), maxAgentBytes) };
	}

	respond(agentId: string, requestId: string, response: AgentUIResponse): AgentInfo {
		const session = this.#requireAgent(agentId);
		if (!session.pendingRequests.has(requestId)) {
			throw new NodeError("not_found", `no pending request ${requestId} for agent ${agentId}`);
		}
		session.pendingRequests.delete(requestId);
		this.#sendToWorker(session.worker, { type: "ui_response", requestId, response });
		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		this.#maybeRecycleConversation(session);
		return info;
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
		const indexed = this.#sessionIndex.get(sessionId);
		let session = this.#resolveSessionBySid(sessionId);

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

		if (!session) {
			if (this.#interactiveCatalogCount() >= this.maxCatalogAgents) {
				throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
			}
			const inConvDir = inside(sessionFile, this.#options.paths.conversationsDir);
			const kind: AgentKind = indexed?.kind ?? (inConvDir ? "conversation" : fileIndex.kind ?? "agent");
			const cwd = header.cwd && existsSync(header.cwd) ? header.cwd : kind === "conversation" ? dirname(sessionFile) : this.#options.paths.home;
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
				sessionFile,
				...(project ? { projectKey: project.projectKey, projectName: project.projectName, projectRoot: project.projectRoot } : {}),
				...(kind === "conversation" ? { conversationTools: { ...DEFAULT_CONVERSATION_TOOLS } } : {}),
				createdAt: now,
				updatedAt: now,
				runState: "hibernated",
			};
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
	}

	/**
	 * Recursive owner-first `agent.delete({ sessionId })` (RFC-004 §3.3.2):
	 * Kills lineage workers & tracked service PIDs, purges spool cursors, unlinks root + child `.jsonl` files
	 * idempotently, removes catalog records, and notifies Relay.
	 */
	async delete(sessionId: string): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }> {
		const [res] = await this.#deleteBatch([sessionId]);
		return res ?? { sessionId, deleted: true, deletedFiles: 0 };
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

	async #deleteBatch(rootSessionIds: readonly string[]): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }[]> {
		this.#flushDirtyCatalog();
		const lineageGraph = await this.#buildLineageGraphAsync(rootSessionIds);
		const allDeletedSessionIds = new Set<string>();
		const removedConversationDirs = new Set<string>();
		const results: { sessionId: string; deleted: boolean; deletedFiles: number }[] = [];

		for (const rootSessionId of rootSessionIds) {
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
					if (this.#sessionIndex.delete(sid)) this.#markIndexDeleted(sid);
					this.#deletedLineageSids.add(sid);
					continue;
				}
				if (session.worker) {
					session.worker.deleting = true;
					killChild(session.worker.child);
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

		// Purge spool cursors in ONE pass for the entire batch
		this.#purgeSpoolCursors(allDeletedSessionIds);
		this.#flushDirtyCatalog();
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
		this.#preemptDreamPeers(session.record.cwd, session.record.agentId);
		this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		await this.#ensureHydrated(session, { queueIfFull: true });
		return session;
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

	activeProcessesCount(): number {
		let total = 0;
		for (const s of this.#sessions.values()) {
			if (s.worker) total += s.worker.activeOneShotProcesses + s.worker.activeServiceProcesses;
			total += s.servicePids.size;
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
		for (const q of this.#hydrationQueue.splice(0)) {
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
