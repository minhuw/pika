/**
 * Per-root-session `agent-host` worker pool manager (RFC-004 §3.2–3.3, RFC-007 §3.4).
 *
 * Replaces the legacy `pi --mode rpc` subprocess runner with:
 * - 1 isolated `agent-host` child process per hydrated root session (`MAX_HOST_WORKERS = 32`,
 *   `execArgv: ["--max-old-space-size=1536"]`, `os.freemem() >= max(2 GiB, 0.10 * os.totalmem())`
 *   evicting oldest warm-idle unpinned worker or FIFO-queueing `busy_queued`)
 * - Persistent catalog `$PIKA_NODE_HOME/agents.json` (`MAX_CATALOG_AGENTS = 512`)
 * - Shared daemon-owned `FffHost` IPC sidecar serving workers
 * - Lossless paged/ranged `agent.attach`, `agent.entries`, `agent.entry_read` (`<= 512 KiB` chunks for
 *   `> 256 KiB` oversized entry stubs up to `32 MiB`)
 * - `host_exit` crash isolation (invalidating `pendingRequests`, `runState: "interrupted"`, never auto-replaying)
 * - `agent.archive`, header-verified `agent.resume` (`origin_unavailable`), and recursive `agent.delete` +
 *   offline `pending_deletes` draining
 */
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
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
	timing,
	type AgentAttachEntry,
	type AgentChatroomSummary,
	type AgentCommand,
	type AgentCommandResponse,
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
import { normalizeChatroomName, reconstructTelemetryFromBranchEntries } from "./agent-telemetry.ts";
import { inside, place, resolveDirectoryProjectIdentity, type Placement } from "./checkouts.ts";
import { NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import type { CachedModelMetadata } from "./models.ts";
import { ensureDirs, type Paths } from "./paths.ts";
import {
	buildBranchOrder,
	detectBranchModelAndContext,
	normalizeAgentSessionName,
	readPersistedSwarmModeFromBranch,
	readSessionEntriesFromFile,
	readSessionFileHeader,
	readSessionKindFromFile,
	readSessionLinksFromFile,
	readSessionNameFromFile,
	readSessionNameFromParsedEntries,
	sliceUtf8Chunk,
	type ParsedSessionEntry,
} from "./session-jsonl.ts";
import { assertAllowedNodePath, DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB, type Config } from "./store.ts";
import { extractUnknownFields, readVersionedJson, writeVersionedJson } from "./versioned-json.ts";

export { readSessionEntriesFromFile, readSessionNameFromFile } from "./session-jsonl.ts";

const GiB = 1024 * 1024 * 1024;
const MAX_STDERR_TAIL_BYTES = LIMITS.maxDiagnosticsLogBytes;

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
	onHttp?(options: Record<string, unknown>): Promise<DaemonAgentHttpResponse>;
	onCatalogChanged?(): void;
	onAgentUpsert?(record: CatalogAgentRecord): void;
	onAgentRemoved?(agentId: string): void;
	onSessionArchived?(sessionId: string, archived: boolean, pinned: boolean): void;
	onSessionDeleted?(sessionId: string): void;
	onBoardUpdate?(sessionId: string, cards: readonly OrchestrationBoardCard[], immediate?: boolean): void;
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

interface ManagedSession {
	record: CatalogAgentRecord;
	/** Unknown optional fields loaded from disk on a `version: 1` catalog record; preserved round-trip on save. */
	extraFields?: Record<string, unknown>;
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
	worker?: LiveWorker;
	hydrating?: Promise<void>;
	toolsUpdatePromise?: Promise<void>;
	recyclePromise?: Promise<void>;
	evictPromise?: Promise<void>;
	prewarmPromoted?: boolean;
	cancelled?: boolean;
	servicePids: Set<number>;
}

const KNOWN_CATALOG_RECORD_KEYS = new Set([
	"agentId", "sessionId", "rootSessionId", "sessionIds", "kind", "cwd", "realCwd", "name",
	"archived", "pinned", "generation", "leafId", "provider", "model", "thinking", "serviceTier",
	"contextWindow", "sessionFile", "projectKey", "projectName", "projectRoot", "workspaceId",
	"conversationTools", "botId", "botPermissionMode", "botTriggerKind", "botTools", "createdAt", "updatedAt", "runState",
]);
const KNOWN_SESSION_INDEX_ENTRY_KEYS = new Set(["agentId", "kind", "sessionFile"]);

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

let cachedAvailMem: { at: number; free: number; total: number } | undefined;

function readDarwinAvailableBytes(): number | undefined {
	try {
		const out = execFileSync("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: 1_000, stdio: ["ignore", "pipe", "ignore"] });
		const pageMatch = /page size of (\d+) bytes/i.exec(out);
		const pageSize = pageMatch?.[1] ? Number(pageMatch[1]) : 4096;
		const metric = (label: string): number => {
			const m = new RegExp(`${label}:\\s+(\\d+)`, "i").exec(out);
			return m?.[1] ? Number(m[1]) : 0;
		};
		const pages = metric("Pages free") + metric("Pages inactive") + metric("Pages speculative") + metric("Pages purgeable");
		return pages > 0 ? pages * pageSize : undefined;
	} catch {
		return undefined;
	}
}

function readLinuxAvailableBytes(): number | undefined {
	try {
		const text = readFileSync("/proc/meminfo", "utf8");
		const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
		return m?.[1] ? Number(m[1]) * 1024 : undefined;
	} catch {
		return undefined;
	}
}

function defaultMemoryProvider(): { free: number; total: number } {
	const total = totalmem();
	let free = freemem();
	const floor = Math.max(3 * GiB, Math.floor(0.2 * total));
	if (free < floor) {
		const now = Date.now();
		if (cachedAvailMem && now - cachedAvailMem.at < 2_000) {
			return { free: cachedAvailMem.free, total: cachedAvailMem.total };
		}
		const reclaimable =
			process.platform === "darwin" ? readDarwinAvailableBytes() : process.platform === "linux" ? readLinuxAvailableBytes() : undefined;
		if (reclaimable !== undefined && reclaimable > free) {
			free = reclaimable;
		}
		cachedAvailMem = { at: now, free, total };
	}
	return { free, total };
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

function toModelCost(cost: CachedModelMetadata["cost"]):
	| { input: number; output: number; cacheRead: number; cacheWrite: number }
	| undefined {
	return cost
		? { input: cost.input, output: cost.output, cacheRead: cost.cacheRead ?? 0, cacheWrite: cost.cacheWrite ?? 0 }
		: undefined;
}

export class AgentManager {
	#options: AgentManagerOptions;
	#fffHost: FffHost;
	#ownsFffHost: boolean;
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
	#agentsWriteProtectedReason: string | undefined;
	#conversationsWriteProtectedReason: string | undefined;
	#sessionIndexWriteProtectedReason: string | undefined;
	#agentsFileExtras: Record<string, unknown> | undefined;
	#conversationsFileExtras: Record<string, unknown> | undefined;
	#sessionIndexFileExtras: Record<string, unknown> | undefined;
	#sessionIndexEntryExtras = new Map<string, Record<string, unknown>>();
	#projectRefreshEpoch = new Map<string, number>();
	#hydratingModelWindow = new Set<string>();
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
		this.#ownsFffHost = !options.fffHost;
		this.#fffHost = options.fffHost ?? new FffHost({ log: options.log });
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

	#makeSession(
		record: CatalogAgentRecord,
		placed: Placement | undefined,
		extraFields?: Record<string, unknown>,
	): ManagedSession {
		return {
			record,
			...(extraFields ? { extraFields } : {}),
			placed,
			pendingRequests: new Map(),
			attachments: new Set(),
			eventSeq: 0,
			servicePids: new Set(),
		};
	}

	#broadcastStatus(session: ManagedSession, availableCommands?: AgentSlashCommand[]): void {
		this.#options.broadcast({
			type: "agent.status",
			agent: this.#info(session),
			...(availableCommands !== undefined ? { availableCommands } : {}),
		});
	}

	#setIndexEntry(sid: string, agentId: string, kind: AgentKind, sessionFile?: string): void {
		const prev = this.#sessionIndex.get(sid);
		const file = sessionFile || prev?.sessionFile;
		this.#sessionIndex.set(sid, { agentId, kind, ...(file ? { sessionFile: file } : {}) });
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
	// Catalog persistence ($PIKA_NODE_HOME/agents.json, conversations.json, session-index.json)

	#loadVersionedJson(
		filePath: string,
		label: string,
		setProtected: (reason: string) => void,
	): Record<string, unknown> | undefined {
		const res = readVersionedJson(filePath);
		if (res.status === "missing") return undefined;
		if (res.status === "unsupported_version") {
			setProtected(res.reason);
			this.#options.log(`refusing to load or overwrite ${filePath}: ${res.reason}; restore a v1 backup or upgrade pika-node`);
			return undefined;
		}
		if (res.status === "invalid") {
			this.#options.log(`failed to load ${label} ${filePath}: ${res.reason}`);
			return undefined;
		}
		return res.data;
	}

	#loadSessionIndex(): void {
		const raw = this.#loadVersionedJson(this.#options.paths.sessionIndex, "session index", (reason) => {
			this.#sessionIndexWriteProtectedReason = reason;
		}) as { entries?: Record<string, SessionIndexEntry> } | undefined;
		if (!raw?.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) return;
		const fileExtras = extractUnknownFields(raw, new Set(["version", "entries"]));
		if (Object.keys(fileExtras).length > 0) this.#sessionIndexFileExtras = fileExtras;
		for (const [sid, entry] of Object.entries(raw.entries)) {
			if (
				!sid ||
				!entry ||
				typeof entry.agentId !== "string" ||
				!entry.agentId ||
				(entry.kind !== "agent" && entry.kind !== "conversation" && entry.kind !== "bot")
			) {
				continue;
			}
			const entryExtras = extractUnknownFields(entry, KNOWN_SESSION_INDEX_ENTRY_KEYS);
			if (Object.keys(entryExtras).length > 0) this.#sessionIndexEntryExtras.set(sid, entryExtras);
			this.#sessionIndex.set(sid, {
				agentId: entry.agentId,
				kind: entry.kind,
				...(typeof entry.sessionFile === "string" && entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
			});
		}
	}

	#loadCatalogFile(kind: AgentKind, filePath: string, listKey: "agents" | "conversations"): void {
		const raw = this.#loadVersionedJson(filePath, `${listKey} catalog`, (reason) => {
			if (kind === "agent") this.#agentsWriteProtectedReason = reason;
			else this.#conversationsWriteProtectedReason = reason;
		});
		const records = raw?.[listKey];
		if (!raw || !Array.isArray(records)) return;
		const fileExtras = extractUnknownFields(raw, new Set(["version", listKey]));
		const nonEmptyFileExtras = Object.keys(fileExtras).length > 0 ? fileExtras : undefined;
		if (kind === "agent") this.#agentsFileExtras = nonEmptyFileExtras;
		else this.#conversationsFileExtras = nonEmptyFileExtras;

		for (const rec of records as CatalogAgentRecord[]) {
			if (this.#sessions.size >= this.maxCatalogAgents) break;
			if (!rec || typeof rec.agentId !== "string" || typeof rec.sessionId !== "string" || typeof rec.cwd !== "string") continue;
			if (kind === "agent" && rec.kind === "conversation") continue;
			const resolvedKind: AgentKind = kind === "agent" && rec.kind === "bot" ? "bot" : kind;
			const rawExtras = extractUnknownFields(rec, KNOWN_CATALOG_RECORD_KEYS);
			const extraFields = Object.keys(rawExtras).length > 0 ? rawExtras : undefined;
			const rootSessionId = rec.rootSessionId || rec.sessionId;
			const realCwd = rec.realCwd || rec.cwd;
			const sessionIds = normalizeSessionIds(rootSessionId, rec.sessionId, rec.sessionIds);
			const resolvedName = normalizeAgentSessionName(rec.name);

			const normalized: CatalogAgentRecord = {
				agentId: rec.agentId,
				sessionId: rec.sessionId,
				rootSessionId,
				sessionIds,
				kind: resolvedKind,
				cwd: rec.cwd,
				realCwd,
				...(resolvedName ? { name: resolvedName } : {}),
				archived: Boolean(rec.archived),
				pinned: Boolean(rec.pinned),
				generation: typeof rec.generation === "number" ? rec.generation : 1,
				leafId: typeof rec.leafId === "string" ? rec.leafId : null,
				...(rec.provider ? { provider: rec.provider } : {}),
				...(rec.model ? { model: rec.model } : {}),
				...(rec.thinking ? { thinking: rec.thinking } : {}),
				...(isServiceTier(rec.serviceTier) ? { serviceTier: rec.serviceTier } : {}),
				...(typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0
					? { contextWindow: Math.round(rec.contextWindow) }
					: {}),
				...(rec.sessionFile ? { sessionFile: rec.sessionFile } : {}),
				...(resolvedKind === "agent"
					? {
							...(typeof rec.projectKey === "string" && rec.projectKey ? { projectKey: rec.projectKey } : {}),
							...(typeof rec.projectName === "string" && rec.projectName ? { projectName: rec.projectName } : {}),
							...(typeof rec.projectRoot === "string" && rec.projectRoot ? { projectRoot: rec.projectRoot } : {}),
							...(typeof rec.workspaceId === "string" && rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
						}
					: resolvedKind === "bot"
						? {
								...(typeof rec.botId === "string" && rec.botId ? { botId: rec.botId } : {}),
								...(isBotPermissionMode(rec.botPermissionMode) ? { botPermissionMode: rec.botPermissionMode } : {}),
								...(isBotTriggerKind(rec.botTriggerKind) ? { botTriggerKind: rec.botTriggerKind } : {}),
								...(rec.botTools && typeof rec.botTools === "object" ? { botTools: rec.botTools } : {}),
							}
						: { conversationTools: normalizeConversationTools(rec.conversationTools) }),
				createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
				updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
				// No workers survive a daemon restart; previously active runs become hibernated/interrupted.
				runState: rec.runState === "interrupted" ? "interrupted" : "hibernated",
			};

			const session = this.#makeSession(
				normalized,
				resolvedKind === "agent" ? this.#options.place(normalized.realCwd) : undefined,
				extraFields,
			);
			this.#sessions.set(normalized.agentId, session);
			for (const sid of sessionIds) {
				this.#bySessionId.set(sid, session);
				this.#setIndexEntry(sid, normalized.agentId, resolvedKind, sid === normalized.sessionId ? normalized.sessionFile : undefined);
			}
		}
	}

	#loadCatalog(): void {
		this.#loadSessionIndex();
		this.#loadCatalogFile("agent", this.#options.paths.agents, "agents");
		this.#loadCatalogFile("conversation", this.#options.paths.conversations, "conversations");

		// Re-link any sessionIndex entries pointing to loaded sessions
		for (const [sid, entry] of this.#sessionIndex.entries()) {
			const session = this.#sessions.get(entry.agentId);
			if (session && !this.#bySessionId.has(sid)) {
				this.#bySessionId.set(sid, session);
			}
		}
	}

	#saveCatalog(): void {
		const agents: Record<string, unknown>[] = [];
		const conversations: Record<string, unknown>[] = [];
		for (const session of this.#sessions.values()) {
			const r = session.record;
			const sessionIds = normalizeSessionIds(r.rootSessionId, r.sessionId, r.sessionIds);
			r.sessionIds = sessionIds;
			if (r.kind === "conversation") {
				const {
					workspaceId: _w,
					projectKey: _pk,
					projectName: _pn,
					projectRoot: _pr,
					botId: _bid,
					botPermissionMode: _bpm,
					botTriggerKind: _btk,
					botTools: _bt,
					...conv
				} = r;
				conversations.push({
					...(session.extraFields ?? {}),
					...conv,
					kind: "conversation",
					sessionIds,
					conversationTools: normalizeConversationTools(r.conversationTools),
				});
			} else if (r.kind === "bot") {
				const { conversationTools: _ct, ...botRec } = r;
				agents.push({ ...(session.extraFields ?? {}), ...botRec, kind: "bot", sessionIds });
			} else {
				const {
					conversationTools: _ct,
					botId: _bid,
					botPermissionMode: _bpm,
					botTriggerKind: _btk,
					botTools: _bt,
					...agent
				} = r;
				agents.push({ ...(session.extraFields ?? {}), ...agent, kind: "agent", sessionIds });
			}
		}
		writeVersionedJson(
			this.#options.paths.agents,
			{ agents },
			{
				...(this.#agentsFileExtras ? { extras: this.#agentsFileExtras } : {}),
				...(this.#agentsWriteProtectedReason ? { writeProtectedReason: this.#agentsWriteProtectedReason } : {}),
				log: this.#options.log,
				label: "agents catalog",
			},
		);
		if (conversations.length > 0 || existsSync(this.#options.paths.conversations)) {
			writeVersionedJson(
				this.#options.paths.conversations,
				{ conversations },
				{
					...(this.#conversationsFileExtras ? { extras: this.#conversationsFileExtras } : {}),
					...(this.#conversationsWriteProtectedReason ? { writeProtectedReason: this.#conversationsWriteProtectedReason } : {}),
					log: this.#options.log,
					label: "conversations catalog",
				},
			);
		}
		if (this.#sessionIndex.size > 0 || existsSync(this.#options.paths.sessionIndex)) {
			const entries: Record<string, Record<string, unknown>> = {};
			for (const [sid, entry] of this.#sessionIndex.entries()) {
				entries[sid] = { ...(this.#sessionIndexEntryExtras.get(sid) ?? {}), ...entry };
			}
			writeVersionedJson(
				this.#options.paths.sessionIndex,
				{ entries },
				{
					...(this.#sessionIndexFileExtras ? { extras: this.#sessionIndexFileExtras } : {}),
					...(this.#sessionIndexWriteProtectedReason ? { writeProtectedReason: this.#sessionIndexWriteProtectedReason } : {}),
					log: this.#options.log,
					label: "session index",
				},
			);
		}
	}

	#recordSessionLink(session: ManagedSession, nextSessionId: string, nextSessionFile?: string): boolean {
		const r = session.record;
		const kind: AgentKind = normalizeAgentKind(r.kind);
		// Preserve prior session's file in sessionIndex before rotating away from it.
		if (r.sessionId) {
			this.#setIndexEntry(r.sessionId, r.agentId, kind, r.sessionFile);
			this.#bySessionId.set(r.sessionId, session);
		}
		const rotated = Boolean(nextSessionId && nextSessionId !== r.sessionId);
		const targetSessionId = nextSessionId || r.sessionId;
		r.sessionIds = normalizeSessionIds(r.rootSessionId, targetSessionId, r.sessionIds);
		r.sessionId = targetSessionId;
		if (nextSessionFile) r.sessionFile = nextSessionFile;
		this.#setIndexEntry(targetSessionId, r.agentId, kind, nextSessionFile);
		this.#bySessionId.set(targetSessionId, session);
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

	#telemetryForInfo(session: ManagedSession): AgentTelemetrySnapshot | undefined {
		const base = session.telemetry;
		const workspaceRooms = session.workspaceRooms;
		if (!base && (!workspaceRooms || workspaceRooms.length === 0)) return undefined;
		if (!workspaceRooms || workspaceRooms.length === 0) return base;
		const existing = base?.chatrooms ?? [];
		const seen = new Set(existing.map((c) => c.room));
		const merged: AgentChatroomSummary[] = [...existing];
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
		const all = [...this.#sessions.values()]
			.filter((s) => includeArchived || !s.record.archived)
			.sort((a, b) => b.record.updatedAt - a.record.updatedAt || (a.record.agentId < b.record.agentId ? 1 : -1))
			.map((s) => this.#info(s));
		return { agents: all, truncated: false };
	}

	reconcileCheckouts(checkouts: readonly Checkout[]): void {
		for (const session of this.#sessions.values()) {
			if (normalizeAgentKind(session.record.kind) !== "agent") continue;
			const next = place(session.record.realCwd, checkouts);
			if (next?.checkoutId !== session.placed?.checkoutId || next?.worktreePath !== session.placed?.worktreePath) {
				session.placed = next;
				this.#broadcastStatus(session);
			}
			void this.refreshProjectIdentity(session.record.agentId).catch(() => {});
		}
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
	 */
	async refreshProjectIdentity(agentId?: string): Promise<boolean> {
		const targets = agentId
			? (() => {
					const s = this.#sessions.get(agentId);
					return s ? [s] : [];
				})()
			: [...this.#sessions.values()];
		let anyChanged = false;
		const nodeId = this.#nodeId();
		for (const session of targets) {
			if (normalizeAgentKind(session.record.kind) !== "agent") continue;
			if (!existsSync(session.record.realCwd)) continue;
			const id = session.record.agentId;
			const epoch = (this.#projectRefreshEpoch.get(id) ?? 0) + 1;
			this.#projectRefreshEpoch.set(id, epoch);
			const next = await resolveDirectoryProjectIdentity(session.record.realCwd, nodeId);
			if (this.#projectRefreshEpoch.get(id) !== epoch) continue;
			const effectiveNextKey = this.#effectiveProjectKey(session.record, next, nodeId);
			if (
				effectiveNextKey === session.record.projectKey &&
				next.projectName === session.record.projectName &&
				next.projectRoot === session.record.projectRoot
			) {
				continue;
			}
			session.record.projectKey = effectiveNextKey;
			session.record.projectName = next.projectName;
			session.record.projectRoot = next.projectRoot;
			session.record.updatedAt = Date.now();
			anyChanged = true;
			this.#saveCatalog();
			this.#broadcastStatus(session);
			this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		}
		return anyChanged;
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
			this.#saveCatalog();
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
		const { free, total } = (this.#options.memoryProvider ?? defaultMemoryProvider)();
		const floor = Math.max(2 * GiB, Math.floor(0.1 * total));
		return free >= floor;
	}

	/**
	 * Strict 3-condition pre-warm headroom guard (Locked Decision #1):
	 * 1. Slot headroom: `activeSlots < max(1, maxHostWorkers - min(4, floor(maxHostWorkers / 4)))`
	 * 2. Memory headroom: `free >= max(3 GiB, floor(0.20 * total))`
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
		const { free, total } = (this.#options.memoryProvider ?? defaultMemoryProvider)();
		const minFree = Math.max(3 * GiB, Math.floor(0.2 * total));
		if (free < minFree) return false;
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
				this.#saveCatalog();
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
			...(this.#options.skipAgentModules ? { skipAgentModules: true } : {}),
			...(this.#options.injectFauxProvider ? { injectFauxProvider: true } : {}),
		};
		this.#sendToWorker(worker, init);
		await readyPromise;
		this.#saveCatalog();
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

	/** Extracts the latest assistant text response from a session's persisted JSONL branch. */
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
						finishWaiter({ ok: true, summary: this.readLatestAssistantText(agentId) });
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
				finishWaiter({ ok: true, summary: this.readLatestAssistantText(agentId) });
			}
		} catch (error) {
			finishWaiter({ ok: false, error: errMsg(error) });
		}
		const outcome = await completion;
		if (outcome.ok && !outcome.summary) {
			const text = this.readLatestAssistantText(agentId);
			if (text) return { ...outcome, summary: text };
		}
		return outcome;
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
		this.#saveCatalog();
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
				if (v !== undefined) url.searchParams.set(k, String(v));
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
					this.#saveCatalog();
					this.#notifyRelayUpsert(session, nameChanged);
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
					for (const proc of msg.event.processes) {
						if (proc && typeof proc === "object" && proc.kind === "service" && typeof proc.pid === "number") {
							session.servicePids.add(proc.pid);
						}
					}
				}
				if (msg.event.type === "orchestration_state") {
					const snap = msg.event.snapshot as { sessionId?: string; board?: { cards?: OrchestrationBoardCard[] } } | undefined;
					if (snap?.board && Array.isArray(snap.board.cards)) {
						this.#options.relayBridge?.onBoardUpdate?.(snap.sessionId || session.record.sessionId, snap.board.cards);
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
				this.#saveCatalog();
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
					this.#saveCatalog();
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
				void bridge.onHttp(msg.options).then(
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
			this.#saveCatalog();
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
		const seq = ++session.eventSeq;
		const frame: NodeEvent = {
			type: "agent.event",
			agentId: session.record.agentId,
			generation: session.record.generation,
			seq,
			event,
		};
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
			clientNonce?: string;
			autoAttach?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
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
		if (setup.botMetadata) session.botMetadata = setup.botMetadata;
		this.#sessions.set(setup.agentId, session);
		this.#recordSessionLink(session, setup.sessionId);
		if (attached && peer) session.attachments.add(peer);
		this.#saveCatalog();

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
			setup.onFailCleanup?.();
			this.#saveCatalog();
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
		if (this.#sessions.size >= this.maxCatalogAgents) {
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
				agentId: newId(),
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
			clientNonce?: string;
			autoAttach?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
		if (this.#sessions.size >= this.maxCatalogAgents) {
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
		const resolvedTriggerKind = params.botTriggerKind ?? params.botMetadata.triggerKind;
		return this.#spawnSession(
			peer,
			{
				kind: "bot",
				agentId: newId(),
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
			name?: string;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			conversationTools?: ConversationTools;
			clientNonce?: string;
			autoAttach?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
		if (this.#sessions.size >= this.maxCatalogAgents) {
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
				agentId: newId(),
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
					this.#saveCatalog();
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
		this.#saveCatalog();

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

	#mergeReconstructedTelemetry(
		session: ManagedSession,
		reconstructed: ReturnType<typeof reconstructTelemetryFromBranchEntries>,
	): boolean {
		let catalogDirty = false;
		if (!session.telemetry && reconstructed.telemetry) {
			session.telemetry = reconstructed.telemetry;
		} else if (session.telemetry && reconstructed.telemetry?.contextBreakdown && !session.telemetry.contextBreakdown) {
			session.telemetry = { ...session.telemetry, contextBreakdown: reconstructed.telemetry.contextBreakdown };
		}
		if (!session.contextUsage && reconstructed.contextUsage) {
			session.contextUsage = reconstructed.contextUsage;
		}
		if (!session.record.contextWindow && reconstructed.contextWindow && reconstructed.contextWindow > 0) {
			session.record.contextWindow = reconstructed.contextWindow;
			catalogDirty = true;
		}
		return catalogDirty;
	}

	/**
	 * Reconstructs HUD telemetry (`usage`, `contextBreakdown`, `turns`, `toolStats`, `tokensPerSec`, `ttftMs`)
	 * and `contextUsage` from local JSONL branch entries for hibernated sessions without waking a worker.
	 * Preserves exact live runtime telemetry if already populated in memory before hibernation.
	 */
	#seedHibernatedTelemetryFromBranch(session: ManagedSession, branch: ParsedSessionEntry[]): void {
		if (session.worker || branch.length === 0) return;
		if (session.telemetry && session.contextUsage) return;

		const rawBranch = branch.map((item) => item.parsed ?? item.stub);
		const detected = detectBranchModelAndContext(rawBranch, {
			...(session.record.provider ? { provider: session.record.provider } : {}),
			...(session.record.model ? { model: session.record.model } : {}),
		});
		const cachedModel = this.#options.lookupModelInfo?.(detected.provider, detected.model);
		const cachedCost = toModelCost(cachedModel?.cost);
		const knownWindow = session.record.contextWindow ?? cachedModel?.contextWindow;
		if (session.telemetry && !knownWindow) {
			this.#scheduleModelWindowHydration(session, detected.provider, detected.model);
			return;
		}

		const reconstructed = reconstructTelemetryFromBranchEntries(rawBranch, {
			...(detected.provider ? { provider: detected.provider } : {}),
			...(detected.model ? { model: detected.model } : {}),
			...(knownWindow ? { contextWindow: knownWindow } : {}),
			...(cachedCost ? { modelCost: cachedCost } : {}),
		});

		if (this.#mergeReconstructedTelemetry(session, reconstructed)) {
			this.#saveCatalog();
		}
		if (reconstructed.telemetry && !session.contextUsage) {
			this.#scheduleModelWindowHydration(
				session,
				reconstructed.provider ?? detected.provider,
				reconstructed.model ?? detected.model,
			);
		}
	}

	#scheduleModelWindowHydration(session: ManagedSession, provider: string | undefined, model: string | undefined): void {
		if (!this.#options.resolveModelInfo || (!provider && !model)) return;
		const agentId = session.record.agentId;
		if (this.#hydratingModelWindow.has(agentId)) return;
		this.#hydratingModelWindow.add(agentId);
		void this.#options
			.resolveModelInfo(provider, model)
			.then((meta) => {
				if (this.#disposed || !meta?.contextWindow || meta.contextWindow <= 0) return;
				const current = this.#sessions.get(agentId);
				if (!current || current.worker || current.contextUsage) return;
				current.record.contextWindow = meta.contextWindow;
				if (!current.record.sessionFile || !existsSync(current.record.sessionFile)) return;
				const branch = buildBranchOrder(readSessionEntriesFromFile(current.record.sessionFile), current.record.leafId);
				if (branch.length === 0) return;
				const hydratedCost = toModelCost(meta.cost);
				const reconstructed = reconstructTelemetryFromBranchEntries(
					branch.map((item) => item.parsed ?? item.stub),
					{
						...(provider ? { provider } : {}),
						...(model ? { model } : {}),
						contextWindow: meta.contextWindow,
						...(hydratedCost ? { modelCost: hydratedCost } : {}),
					},
				);
				this.#mergeReconstructedTelemetry(current, reconstructed);
				this.#saveCatalog();
				this.#broadcastStatus(current);
			})
			.catch(() => {
				/* best effort */
			})
			.finally(() => {
				this.#hydratingModelWindow.delete(agentId);
			});
	}

	attach(
		peer: AgentPeer,
		params: { agentId: string; afterEntryId?: string; limit?: number },
	): {
		generation: number;
		sessionId: string;
		leafId: string | null;
		entries: AgentAttachEntry[];
		hasMoreBefore: boolean;
		resync: boolean;
		runState: AgentRunState;
		pendingRequests: PendingAgentUIRequest[];
		agent: AgentInfo;
		availableCommands?: AgentSlashCommand[];
	} {
		const session = this.#requireAgent(params.agentId);
		const limit = Math.min(Math.max(1, params.limit ?? 200), LIMITS.maxAgentPageLimit);
		const parsed = session.record.sessionFile ? readSessionEntriesFromFile(session.record.sessionFile) : { entries: [], byId: new Map() };
		const branch = buildBranchOrder(parsed, session.record.leafId);
		const latestLeaf = branch.at(-1)?.id ?? session.record.leafId ?? null;
		session.record.leafId = latestLeaf;
		if (!session.record.name && parsed.entries.length > 0) {
			const fileName = readSessionNameFromParsedEntries(parsed.entries);
			if (fileName && this.#applySessionName(session, fileName)) {
				this.#saveCatalog();
				this.#notifyRelayUpsert(session, true);
			}
		}
		this.#seedHibernatedTelemetryFromBranch(session, branch);
		if (!session.worker && session.record.kind !== "conversation") {
			if (readPersistedSwarmModeFromBranch(branch)) {
				session.sessionModes = ["swarm"];
			} else if (session.sessionModes?.includes("swarm")) {
				session.sessionModes = session.sessionModes.filter((m) => m !== "swarm");
			}
		}

		let slice: ParsedSessionEntry[];
		let hasMoreBefore = false;
		let resync = false;

		if (params.afterEntryId) {
			const idx = branch.findIndex((item) => item.id === params.afterEntryId);
			if (idx >= 0) {
				slice = branch.slice(idx + 1);
				hasMoreBefore = false;
				resync = false;
			} else {
				resync = true;
				hasMoreBefore = branch.length > limit;
				slice = branch.slice(Math.max(0, branch.length - limit));
			}
		} else {
			hasMoreBefore = branch.length > limit;
			slice = branch.slice(Math.max(0, branch.length - limit));
		}

		const entries: AgentAttachEntry[] = slice.map((item) => item.stub ?? item.parsed!);
		session.attachments.add(peer);

		return {
			generation: session.record.generation,
			sessionId: session.record.sessionId,
			leafId: latestLeaf,
			entries,
			hasMoreBefore,
			resync,
			runState: session.record.runState,
			pendingRequests: [...session.pendingRequests.values()],
			agent: this.#info(session),
			...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
		};
	}

	entries(params: { agentId: string; beforeEntryId: string; limit: number }): {
		generation: number;
		sessionId: string;
		entries: AgentAttachEntry[];
		hasMoreBefore: boolean;
	} {
		const session = this.#requireAgent(params.agentId);
		const limit = Math.min(Math.max(1, params.limit), LIMITS.maxAgentPageLimit);
		const parsed = session.record.sessionFile ? readSessionEntriesFromFile(session.record.sessionFile) : { entries: [], byId: new Map() };
		const branch = buildBranchOrder(parsed, session.record.leafId);
		const idx = branch.findIndex((item) => item.id === params.beforeEntryId);
		if (idx < 0) throw new NodeError("not_found", `entry ${params.beforeEntryId} not found in session ${session.record.sessionId}`);
		const start = Math.max(0, idx - limit);
		const slice = branch.slice(start, idx);
		return {
			generation: session.record.generation,
			sessionId: session.record.sessionId,
			entries: slice.map((item) => item.stub ?? item.parsed!),
			hasMoreBefore: start > 0,
		};
	}

	entryRead(params: { agentId: string; entryId: string; offset: number; length: number }): {
		entryId: string;
		offset: number;
		byteLength: number;
		data: string;
		encoding: "utf8";
		eof: boolean;
	} {
		if (params.length <= 0 || params.length > LIMITS.maxEntryReadBytes) {
			throw new NodeError("too_large", `entry_read length must be in 1..${LIMITS.maxEntryReadBytes}`);
		}
		if (params.offset < 0) throw new NodeError("invalid", "offset must be >= 0");
		const session = this.#requireAgent(params.agentId);
		if (!session.record.sessionFile || !existsSync(session.record.sessionFile)) {
			throw new NodeError("not_found", `session file not found for agent ${params.agentId}`);
		}
		const parsed = readSessionEntriesFromFile(session.record.sessionFile);
		const entry = parsed.byId.get(params.entryId);
		if (!entry) throw new NodeError("not_found", `entry ${params.entryId} not found`);
		const chunk = sliceUtf8Chunk(entry.rawLine, params.offset, params.length);
		return {
			entryId: params.entryId,
			offset: params.offset,
			byteLength: chunk.byteLength,
			data: chunk.data,
			encoding: "utf8",
			eof: chunk.eof,
		};
	}

	detach(peer: AgentPeer, agentId: string): void {
		this.#sessions.get(agentId)?.attachments.delete(peer);
	}

	detachPeer(peer: AgentPeer): void {
		for (const session of this.#sessions.values()) {
			session.attachments.delete(peer);
		}
	}

	async command(agentId: string, command: AgentCommand): Promise<{ response: AgentCommandResponse }> {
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
			this.#saveCatalog();
			this.#broadcastStatus(session);
			return { response: { command: command.type, data } };
		}

		if (command.type === "orchestration" && command.action === "stop" && !isWorkerActive(session.worker, true)) {
			return {
				response: {
					command: "orchestration",
					data: { action: "stop", stopped: false, scope: command.target.kind },
				},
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
		return { response };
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
		this.#saveCatalog();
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
		if (indexed?.sessionFile && existsSync(indexed.sessionFile) && readSessionFileHeader(indexed.sessionFile)?.id === sessionId) {
			sessionFile = indexed.sessionFile;
		}
		if (
			!sessionFile &&
			session?.record.sessionId === sessionId &&
			session.record.sessionFile &&
			existsSync(session.record.sessionFile) &&
			readSessionFileHeader(session.record.sessionFile)?.id === sessionId
		) {
			sessionFile = session.record.sessionFile;
		}
		if (!sessionFile) {
			sessionFile = this.#findSessionFileById(sessionId);
		}
		if (!sessionFile || !existsSync(sessionFile)) {
			throw new NodeError("origin_unavailable", `session ${sessionId} file is missing on this node`);
		}
		const header = readSessionFileHeader(sessionFile);
		if (!header || header.id !== sessionId) {
			throw new NodeError("origin_unavailable", `session ${sessionId} JSONL header is missing or mismatched`);
		}

		if (!session) {
			if (this.#sessions.size >= this.maxCatalogAgents) {
				throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
			}
			const inConvDir = inside(sessionFile, this.#options.paths.conversationsDir);
			const kind: AgentKind = indexed?.kind ?? (inConvDir ? "conversation" : readSessionKindFromFile(sessionFile) ?? "agent");
			const cwd = header.cwd && existsSync(header.cwd) ? header.cwd : kind === "conversation" ? dirname(sessionFile) : this.#options.paths.home;
			const realCwd = safeRealpath(cwd);
			const agentId = indexed?.agentId ?? newId();
			const now = Date.now();
			const project = kind === "agent" ? await resolveDirectoryProjectIdentity(realCwd, this.#nodeId()) : undefined;
			const resumedName = readSessionNameFromFile(sessionFile);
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
				this.#applySessionName(session, readSessionNameFromFile(sessionFile) ?? null);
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

		this.#saveCatalog();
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
		const lineage = this.#collectLineageFiles(sessionId);
		const targetSessionIds = new Set<string>([sessionId, ...lineage.sessionIds]);
		const removedConversationDirs = new Set<string>();

		// Kill live workers & services for any session in the lineage
		for (const sid of [...targetSessionIds]) {
			const session = this.#resolveSessionBySid(sid);
			if (!session) {
				this.#sessionIndex.delete(sid);
				this.#sessionIndexEntryExtras.delete(sid);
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
				if (entry?.sessionFile) lineage.files.add(entry.sessionFile);
				this.#bySessionId.delete(linkedSid);
				this.#sessionIndex.delete(linkedSid);
				this.#sessionIndexEntryExtras.delete(linkedSid);
				this.#options.relayBridge?.onSessionDeleted?.(linkedSid);
			}
			if (session.record.sessionFile) lineage.files.add(session.record.sessionFile);
			if (session.record.kind === "conversation" && inside(session.record.cwd, this.#options.paths.conversationsDir)) {
				removedConversationDirs.add(session.record.cwd);
			}
			this.#sessions.delete(session.record.agentId);
			this.#options.broadcast({ type: "agent.removed", agentId: session.record.agentId });
			this.#options.relayBridge?.onAgentRemoved?.(session.record.agentId);
		}

		let deletedFiles = 0;
		for (const filePath of lineage.files) {
			try {
				if (existsSync(filePath)) {
					unlinkSync(filePath);
					deletedFiles++;
				}
			} catch {
				/* idempotent */
			}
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

		// Purge spool cursors under $PIKA_NODE_HOME/pika/ matching any deleted session id
		this.#purgeSpoolCursors(targetSessionIds);
		this.#saveCatalog();
		this.#options.onChanged?.();
		this.#drainHydrationQueue();

		return { sessionId, deleted: true, deletedFiles };
	}

	/** Drains `pending_deletes` pushed by the hub on `NodeSocket` connect (RFC-004 §3.3.2). */
	async drainPendingDeletes(sessionIds: readonly string[]): Promise<{ sessionId: string; deleted: boolean; deletedFiles: number }[]> {
		const results: { sessionId: string; deleted: boolean; deletedFiles: number }[] = [];
		for (const sid of sessionIds) {
			if (typeof sid !== "string" || !sid) continue;
			results.push(await this.delete(sid));
		}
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
				this.#saveCatalog();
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
		this.#saveCatalog();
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

	#findSessionFileById(sessionId: string): string | undefined {
		for (const file of this.#allSessionJsonlFiles()) {
			if (readSessionFileHeader(file)?.id === sessionId) return file;
		}
		return undefined;
	}

	#collectLineageFiles(rootSessionId: string): { sessionIds: Set<string>; files: Set<string> } {
		const files = new Set<string>();
		const sessionIds = new Set<string>([rootSessionId]);
		const allFiles = this.#allSessionJsonlFiles();

		const rootSession = this.#bySessionId.get(rootSessionId);
		if (rootSession?.record.sessionFile) files.add(rootSession.record.sessionFile);

		const fileById = new Map<string, string>();
		const childrenByParent = new Map<string, Set<string>>();
		const fileToId = new Map<string, string>();
		const addChild = (parentId: string, childId: string) => {
			let set = childrenByParent.get(parentId);
			if (!set) {
				set = new Set();
				childrenByParent.set(parentId, set);
			}
			set.add(childId);
		};

		for (const file of allFiles) {
			const header = readSessionFileHeader(file);
			if (!header) continue;
			fileById.set(header.id, file);
			fileToId.set(file, header.id);
			if (header.parentSession) {
				const parentId = fileToId.get(header.parentSession) ?? readSessionFileHeader(header.parentSession)?.id ?? header.parentSession;
				addChild(parentId, header.id);
			}
			for (const edge of readSessionLinksFromFile(file)) {
				addChild(header.id, edge.childId);
				if (edge.childFile) fileById.set(edge.childId, edge.childFile);
			}
		}

		const queue = [rootSessionId];
		while (queue.length > 0) {
			const current = queue.shift()!;
			const f = fileById.get(current);
			if (f) files.add(f);
			for (const kid of childrenByParent.get(current) ?? []) {
				if (!sessionIds.has(kid)) {
					sessionIds.add(kid);
					queue.push(kid);
				}
			}
		}

		for (const s of this.#sessions.values()) {
			if (s.record.rootSessionId === rootSessionId || sessionIds.has(s.record.sessionId)) {
				sessionIds.add(s.record.sessionId);
				if (s.record.sessionFile) files.add(s.record.sessionFile);
			}
		}

		return { sessionIds, files };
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
