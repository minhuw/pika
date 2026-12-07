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
 *   offline `pending_node_deletes` draining
 */
import { execFileSync, fork, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_CONVERSATION_TOOLS,
	isServiceTier,
	LIMITS,
	timing,
	type AgentAttachEntry,
	type AgentChatroomSummary,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentInfo,
	type AgentInitialPrompt,
	type AgentKind,
	type AgentPrewarmStatus,
	type AgentRunState,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentStopTaskResult,
	type AgentTelemetrySnapshot,
	type AgentUIResponse,
	type Checkout,
	type ConversationTools,
	type NodeEvent,
	type NodeWorkerDiagnostic,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type Results,
	type ServiceTier,
	type SessionEntryRecord,
	type StopTaskTarget,
} from "@pika/protocol/protocol";
import {
	conversationToolsRequireRecycle,
	DEFAULT_COALESCE_MS,
	IDLE_HIBERNATE_MS,
	normalizeAgentSessionName,
	normalizeConversationTools,
	PREWARM_IDLE_HIBERNATE_MS,
	readSessionFileHeader,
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
import { ensureDirs, writeAtomic, type Paths } from "./paths.ts";
import { deriveProjectIdentity } from "./repository.ts";
import { assertAllowedNodePath, DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB, type Config } from "./store.ts";

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const MAX_LINE_BYTES = 32 * MiB;
const MAX_STDERR_TAIL_BYTES = LIMITS.maxDiagnosticsLogBytes;
const PREVIEW_MAX_CHARS = 512;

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
	): void;
	onSend(handleId: string, frame: Record<string, unknown>): void;
	onDisconnect(handleId: string): void;
	onHttp?(options: Record<string, unknown>): Promise<unknown>;
	onCatalogChanged?(): void;
	onAgentUpsert?(record: CatalogAgentRecord): void;
	onAgentRemoved?(agentId: string): void;
	onSessionArchived?(sessionId: string, archived: boolean, pinned: boolean): void;
	onSessionDeleted?(sessionId: string): void;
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
	createdAt: number;
	updatedAt: number;
	runState: AgentRunState;
}

export interface WorkspaceAssignmentUpdate {
	agentId: string;
	workspaceId: string | null;
	rooms?: string[];
}

interface PendingCommand {
	reqId: string;
	command: string;
	resolve: (response: AgentCommandResponse) => void;
	reject: (error: NodeError) => void;
	timer: NodeJS.Timeout;
}

interface PendingUpdateTools {
	reqId: string;
	resolve: (reply: { needsRecycle: boolean; tools?: string[] }) => void;
	reject: (error: NodeError) => void;
	timer: NodeJS.Timeout;
}

interface PendingStopTask {
	reqId: string;
	resolve: (result: AgentStopTaskResult) => void;
	reject: (error: NodeError) => void;
	timer: NodeJS.Timeout;
}

interface PendingSetServiceTier {
	reqId: string;
	resolve: (serviceTier: ServiceTier) => void;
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
	pendingCommands: Map<string, PendingCommand>;
	pendingUpdateTools: Map<string, PendingUpdateTools>;
	pendingStopTasks: Map<string, PendingStopTask>;
	pendingSetServiceTier: Map<string, PendingSetServiceTier>;
	onHibernateDeclined?: (activeDescendants: number) => void;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	rejectReady: (err: Error) => void;
}

interface HydrateOptions {
	queueIfFull?: boolean;
	prewarm?: boolean;
	deferredHydration?: boolean;
	initialSelfdrive?: boolean;
	initialPrompt?: AgentInitialPrompt;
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
	"agentId",
	"sessionId",
	"rootSessionId",
	"sessionIds",
	"kind",
	"cwd",
	"realCwd",
	"name",
	"archived",
	"pinned",
	"generation",
	"leafId",
	"provider",
	"model",
	"thinking",
	"serviceTier",
	"contextWindow",
	"sessionFile",
	"projectKey",
	"projectName",
	"projectRoot",
	"workspaceId",
	"conversationTools",
	"createdAt",
	"updatedAt",
	"runState",
]);
const KNOWN_SESSION_INDEX_ENTRY_KEYS = new Set(["agentId", "kind", "sessionFile"]);

function extractExtraFields(raw: unknown, knownKeys: ReadonlySet<string>): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	let extras: Record<string, unknown> | undefined;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (knownKeys.has(key) || value === undefined) continue;
		extras ??= {};
		extras[key] = value;
	}
	return extras;
}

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

/**
 * Reads the latest `session_info` display name from a JSONL session file, matching Pi's
 * `SessionManager.getSessionName()` (latest `session_info` wins; empty name clears the title).
 */
export function readSessionNameFromFile(filePath: string): string | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const text = readFileSync(filePath, "utf8");
		if (!text.includes('"session_info"')) return undefined;
		let latest: string | undefined;
		for (const line of text.split("\n")) {
			if (!line.includes('"session_info"')) continue;
			try {
				const parsed = JSON.parse(line) as { type?: unknown; name?: unknown };
				if (parsed.type === "session_info") {
					latest = normalizeAgentSessionName(parsed.name);
				}
			} catch {
				/* ignore malformed line */
			}
		}
		return latest;
	} catch {
		return undefined;
	}
}

function readSessionNameFromParsedEntries(entries: ParsedSessionLines["entries"]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const parsed = entries[i]?.parsed as { type?: unknown; name?: unknown } | undefined;
		if (parsed?.type === "session_info") {
			return normalizeAgentSessionName(parsed.name);
		}
	}
	return undefined;
}

/** Reads persisted branch swarm mode (`customType: "swarm"`), matching `delegation/swarm.ts` `active ?? base`. */
function readPersistedSwarmModeFromBranch(branch: ParsedSessionLines["entries"]): boolean {
	let pin: boolean | undefined;
	let active: boolean | undefined;
	for (const item of branch) {
		const parsed = item.parsed as { type?: unknown; customType?: unknown; data?: { base?: unknown; active?: unknown } } | undefined;
		if (!parsed || parsed.type !== "custom" || parsed.customType !== "swarm" || !parsed.data || typeof parsed.data !== "object") {
			continue;
		}
		if (typeof parsed.data.base === "boolean") pin = parsed.data.base;
		else if (typeof parsed.data.active === "boolean") active = parsed.data.active;
	}
	return (active ?? pin) === true;
}

function readSessionKindFromFile(filePath: string): AgentKind | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		const text = readFileSync(filePath, "utf8");
		if (!text.includes("pi-extensions.session-kind")) return undefined;
		let kind: AgentKind | undefined;
		for (const line of text.split("\n")) {
			if (!line.includes("pi-extensions.session-kind")) continue;
			try {
				const parsed = JSON.parse(line) as { type?: string; customType?: string; data?: { kind?: unknown } };
				if (parsed.type === "custom" && parsed.customType === "pi-extensions.session-kind") {
					if (parsed.data?.kind === "conversation" || parsed.data?.kind === "agent") {
						kind = parsed.data.kind;
					}
				}
			} catch {
				/* ignore */
			}
		}
		return kind;
	} catch {
		return undefined;
	}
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

function previewText(rawLine: string): string {
	const cleaned = rawLine.replace(/\s+/g, " ").trim();
	return cleaned.length > PREVIEW_MAX_CHARS ? `${cleaned.slice(0, PREVIEW_MAX_CHARS)}…` : cleaned;
}

function extractEntryMeta(
	rawLine: string,
	parsed?: Record<string, unknown>,
): { id: string; type: string; parentId: string | null } | undefined {
	if (parsed && typeof parsed.id === "string" && typeof parsed.type === "string") {
		return {
			id: parsed.id,
			type: parsed.type,
			parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
		};
	}
	const head = rawLine.slice(0, 4096);
	const tail = rawLine.length > 4096 ? rawLine.slice(-4096) : "";
	const matchField = (re: RegExp): RegExpExecArray | null => re.exec(head) ?? (tail ? re.exec(tail) : null);
	const idMatch = matchField(/"id"\s*:\s*"([^"]+)"/);
	const typeMatch = matchField(/"type"\s*:\s*"([^"]+)"/);
	if (!idMatch?.[1] || !typeMatch?.[1]) return undefined;
	const parentMatch = matchField(/"parentId"\s*:\s*(?:"([^"]+)"|null)/);
	return {
		id: idMatch[1],
		type: typeMatch[1],
		parentId: parentMatch?.[1] ?? null,
	};
}

interface ParsedSessionLines {
	headerId?: string;
	entries: {
		id: string;
		parentId: string | null;
		rawLine: string;
		byteLength: number;
		parsed?: SessionEntryRecord;
		stub?: OversizedSessionEntryStub;
	}[];
	byId: Map<
		string,
		{
			id: string;
			parentId: string | null;
			rawLine: string;
			byteLength: number;
			parsed?: SessionEntryRecord;
			stub?: OversizedSessionEntryStub;
		}
	>;
}

/** Reads a JSONL session file, substituting oversized stubs for lines `> 256 KiB` (up to `32 MiB`). */
export function readSessionEntriesFromFile(filePath: string): ParsedSessionLines {
	const byId = new Map<string, ParsedSessionLines["entries"][number]>();
	const entries: ParsedSessionLines["entries"] = [];
	if (!existsSync(filePath)) return { entries, byId };
	const content = readFileSync(filePath, "utf8");
	let headerId: string | undefined;
	for (const rawLine of content.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const byteLength = Buffer.byteLength(trimmed, "utf8");
		if (byteLength > MAX_LINE_BYTES) continue;
		if (byteLength > LIMITS.oversizedEntryThreshold) {
			const meta = extractEntryMeta(trimmed);
			if (!meta || meta.type === "session") {
				if (meta?.type === "session" && !headerId) headerId = meta.id;
				continue;
			}
			const stub: OversizedSessionEntryStub = {
				id: meta.id,
				type: meta.type,
				parentId: meta.parentId,
				oversized: true,
				byteLength,
				preview: previewText(trimmed),
			};
			const item = { id: meta.id, parentId: meta.parentId, rawLine: trimmed, byteLength, stub };
			entries.push(item);
			byId.set(meta.id, item);
			continue;
		}
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (parsed.type === "session") {
			if (typeof parsed.id === "string") headerId = parsed.id;
			continue;
		}
		if (typeof parsed.id !== "string" || typeof parsed.type !== "string") continue;
		const parentId = typeof parsed.parentId === "string" ? parsed.parentId : null;
		const item = {
			id: parsed.id,
			parentId,
			rawLine: trimmed,
			byteLength,
			parsed: parsed as SessionEntryRecord,
		};
		entries.push(item);
		byId.set(parsed.id, item);
	}
	return { ...(headerId ? { headerId } : {}), entries, byId };
}

function buildBranchOrder(parsed: ParsedSessionLines, leafId: string | null): ParsedSessionLines["entries"] {
	if (parsed.entries.length === 0) return [];
	const targetLeaf = leafId && parsed.byId.has(leafId) ? leafId : parsed.entries.at(-1)!.id;
	const chain: ParsedSessionLines["entries"] = [];
	const seen = new Set<string>();
	let cur: string | null = targetLeaf;
	while (cur && !seen.has(cur)) {
		const item = parsed.byId.get(cur);
		if (!item) break;
		seen.add(cur);
		chain.push(item);
		cur = item.parentId;
	}
	chain.reverse();
	return chain.length > 0 ? chain : parsed.entries;
}

function sliceUtf8Chunk(rawLine: string, offset: number, maxLength: number): { data: string; byteLength: number; eof: boolean } {
	const buf = Buffer.from(rawLine, "utf8");
	const total = buf.length;
	if (offset >= total) {
		return { data: "", byteLength: total, eof: true };
	}
	let end = Math.min(total, offset + maxLength);
	// Never split a multi-byte UTF-8 character across chunk boundaries unless the limit is < 4 bytes.
	if (end < total) {
		let adjusted = end;
		while (adjusted > offset && (buf[adjusted]! & 0xc0) === 0x80) {
			adjusted--;
		}
		if (adjusted > offset) end = adjusted;
	}
	const data = buf.subarray(offset, end).toString("utf8");
	return { data, byteLength: total, eof: end >= total };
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

	constructor(options: AgentManagerOptions) {
		this.#options = options;
		this.#ownsFffHost = !options.fffHost;
		this.#fffHost = options.fffHost ?? new FffHost({ log: options.log });
		this.#loadCatalog();
	}

	get count(): number {
		return this.#sessions.size;
	}
	get liveCount(): number {
		let n = 0;
		for (const s of this.#sessions.values()) if (s.worker) n++;
		return n;
	}
	get hydratingCount(): number {
		let n = 0;
		for (const s of this.#sessions.values()) if (s.hydrating) n++;
		return n;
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

	setRelayBridge(bridge: RelayWorkerBridge | undefined): void {
		this.#options.relayBridge = bridge;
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

	#loadSessionIndex(): void {
		const indexPath = this.#options.paths.sessionIndex;
		if (!existsSync(indexPath)) return;
		try {
			const raw = JSON.parse(readFileSync(indexPath, "utf8")) as {
				version?: unknown;
				entries?: Record<string, SessionIndexEntry>;
			};
			if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.version !== undefined && raw.version !== 1) {
				this.#sessionIndexWriteProtectedReason = `unsupported schema version ${String(raw.version)} (supported: 1)`;
				this.#options.log(
					`refusing to load or overwrite ${indexPath}: ${this.#sessionIndexWriteProtectedReason}; restore a v1 backup or upgrade pika-node`,
				);
				return;
			}
			if (raw?.version !== 1 || !raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) return;
			this.#sessionIndexFileExtras = extractExtraFields(raw, new Set(["version", "entries"]));
			for (const [sid, entry] of Object.entries(raw.entries)) {
				if (
					!sid ||
					!entry ||
					typeof entry.agentId !== "string" ||
					!entry.agentId ||
					(entry.kind !== "agent" && entry.kind !== "conversation")
				) {
					continue;
				}
				const entryExtras = extractExtraFields(entry, KNOWN_SESSION_INDEX_ENTRY_KEYS);
				if (entryExtras) {
					this.#sessionIndexEntryExtras.set(sid, entryExtras);
				}
				this.#sessionIndex.set(sid, {
					agentId: entry.agentId,
					kind: entry.kind,
					...(typeof entry.sessionFile === "string" && entry.sessionFile ? { sessionFile: entry.sessionFile } : {}),
				});
			}
		} catch (error) {
			this.#options.log(`failed to load session index ${indexPath}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	#loadCatalog(): void {
		this.#loadSessionIndex();
		let backfilledNames = false;

		// 1. Coding Agents (`$PIKA_NODE_HOME/agents.json` — strictly kind: "agent")
		const agentsPath = this.#options.paths.agents;
		if (existsSync(agentsPath)) {
			try {
				const raw = JSON.parse(readFileSync(agentsPath, "utf8")) as { version?: unknown; agents?: CatalogAgentRecord[] };
				if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.version !== undefined && raw.version !== 1) {
					this.#agentsWriteProtectedReason = `unsupported schema version ${String(raw.version)} (supported: 1)`;
					this.#options.log(
						`refusing to load or overwrite ${agentsPath}: ${this.#agentsWriteProtectedReason}; restore a v1 backup or upgrade pika-node`,
					);
				} else if (raw?.version === 1 && Array.isArray(raw.agents)) {
					this.#agentsFileExtras = extractExtraFields(raw, new Set(["version", "agents"]));
					for (const rec of raw.agents.slice(0, this.maxCatalogAgents)) {
						if (!rec || typeof rec.agentId !== "string" || typeof rec.sessionId !== "string" || typeof rec.cwd !== "string") continue;
						if (rec.kind === "conversation") continue;
						const extraFields = extractExtraFields(rec, KNOWN_CATALOG_RECORD_KEYS);
						const rootSessionId = rec.rootSessionId || rec.sessionId;
						const realCwd = rec.realCwd || rec.cwd;
						const sessionIds = normalizeSessionIds(rootSessionId, rec.sessionId, rec.sessionIds);
						const fallbackIdentity =
							!rec.projectKey || !rec.projectName || !rec.projectRoot
								? deriveProjectIdentity({
										nodeId: this.#nodeId(),
										canonicalRootPath: rec.projectRoot || realCwd,
										...(rec.projectName ? { projectName: rec.projectName } : {}),
									})
								: undefined;
						const catalogName = normalizeAgentSessionName(rec.name);
						const resolvedName =
							catalogName ?? (typeof rec.sessionFile === "string" && rec.sessionFile ? readSessionNameFromFile(rec.sessionFile) : undefined);
						if (resolvedName && resolvedName !== rec.name) backfilledNames = true;
						const normalized: CatalogAgentRecord = {
							agentId: rec.agentId,
							sessionId: rec.sessionId,
							rootSessionId,
							sessionIds,
							kind: "agent",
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
							projectKey: typeof rec.projectKey === "string" && rec.projectKey ? rec.projectKey : fallbackIdentity!.projectKey,
							projectName: typeof rec.projectName === "string" && rec.projectName ? rec.projectName : fallbackIdentity!.projectName,
							projectRoot: typeof rec.projectRoot === "string" && rec.projectRoot ? rec.projectRoot : fallbackIdentity!.projectRoot,
							...(typeof rec.workspaceId === "string" && rec.workspaceId ? { workspaceId: rec.workspaceId } : {}),
							createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
							updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
							// No workers survive a daemon restart; previously active runs become hibernated/interrupted.
							runState: rec.runState === "interrupted" ? "interrupted" : "hibernated",
						};
						const session: ManagedSession = {
							record: normalized,
							...(extraFields ? { extraFields } : {}),
							placed: this.#options.place(normalized.realCwd),
							pendingRequests: new Map(),
							attachments: new Set(),
							eventSeq: 0,
							servicePids: new Set(),
						};
						this.#sessions.set(normalized.agentId, session);
						for (const sid of sessionIds) {
							this.#bySessionId.set(sid, session);
							const prev = this.#sessionIndex.get(sid);
							this.#sessionIndex.set(sid, {
								agentId: normalized.agentId,
								kind: "agent",
								...(sid === normalized.sessionId && normalized.sessionFile
									? { sessionFile: normalized.sessionFile }
									: prev?.sessionFile
										? { sessionFile: prev.sessionFile }
										: {}),
							});
						}
					}
				}
			} catch (error) {
				this.#options.log(`failed to load agents catalog ${agentsPath}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		// 2. Conversations (`$PIKA_NODE_HOME/conversations.json` — strictly kind: "conversation")
		const conversationsPath = this.#options.paths.conversations;
		if (existsSync(conversationsPath)) {
			try {
				const raw = JSON.parse(readFileSync(conversationsPath, "utf8")) as {
					version?: unknown;
					conversations?: CatalogAgentRecord[];
				};
				if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.version !== undefined && raw.version !== 1) {
					this.#conversationsWriteProtectedReason = `unsupported schema version ${String(raw.version)} (supported: 1)`;
					this.#options.log(
						`refusing to load or overwrite ${conversationsPath}: ${this.#conversationsWriteProtectedReason}; restore a v1 backup or upgrade pika-node`,
					);
				} else if (raw?.version === 1 && Array.isArray(raw.conversations)) {
					this.#conversationsFileExtras = extractExtraFields(raw, new Set(["version", "conversations"]));
					for (const rec of raw.conversations) {
						if (this.#sessions.size >= this.maxCatalogAgents) break;
						if (!rec || typeof rec.agentId !== "string" || typeof rec.sessionId !== "string" || typeof rec.cwd !== "string") continue;
						const extraFields = extractExtraFields(rec, KNOWN_CATALOG_RECORD_KEYS);
						const rootSessionId = rec.rootSessionId || rec.sessionId;
						const realCwd = rec.realCwd || rec.cwd;
						const sessionIds = normalizeSessionIds(rootSessionId, rec.sessionId, rec.sessionIds);
						const catalogName = normalizeAgentSessionName(rec.name);
						const resolvedName =
							catalogName ?? (typeof rec.sessionFile === "string" && rec.sessionFile ? readSessionNameFromFile(rec.sessionFile) : undefined);
						if (resolvedName && resolvedName !== rec.name) backfilledNames = true;
						const normalized: CatalogAgentRecord = {
							agentId: rec.agentId,
							sessionId: rec.sessionId,
							rootSessionId,
							sessionIds,
							kind: "conversation",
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
							conversationTools: normalizeConversationTools(rec.conversationTools),
							createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
							updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
							runState: rec.runState === "interrupted" ? "interrupted" : "hibernated",
						};
						const session: ManagedSession = {
							record: normalized,
							...(extraFields ? { extraFields } : {}),
							placed: undefined,
							pendingRequests: new Map(),
							attachments: new Set(),
							eventSeq: 0,
							servicePids: new Set(),
						};
						this.#sessions.set(normalized.agentId, session);
						for (const sid of sessionIds) {
							this.#bySessionId.set(sid, session);
							const prev = this.#sessionIndex.get(sid);
							this.#sessionIndex.set(sid, {
								agentId: normalized.agentId,
								kind: "conversation",
								...(sid === normalized.sessionId && normalized.sessionFile
									? { sessionFile: normalized.sessionFile }
									: prev?.sessionFile
										? { sessionFile: prev.sessionFile }
										: {}),
							});
						}
					}
				}
			} catch (error) {
				this.#options.log(
					`failed to load conversations catalog ${conversationsPath}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}

		// Re-link any sessionIndex entries pointing to loaded sessions
		for (const [sid, entry] of this.#sessionIndex.entries()) {
			const session = this.#sessions.get(entry.agentId);
			if (session && !this.#bySessionId.has(sid)) {
				this.#bySessionId.set(sid, session);
			}
		}

		if (backfilledNames) {
			this.#saveCatalog();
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
				const { workspaceId: _w, projectKey: _pk, projectName: _pn, projectRoot: _pr, ...conv } = r;
				conversations.push({
					...(session.extraFields ?? {}),
					...conv,
					kind: "conversation",
					sessionIds,
					conversationTools: normalizeConversationTools(r.conversationTools),
				});
			} else {
				const { conversationTools: _ct, ...agent } = r;
				agents.push({
					...(session.extraFields ?? {}),
					...agent,
					kind: "agent",
					sessionIds,
				});
			}
		}
		if (this.#agentsWriteProtectedReason) {
			this.#options.log(`skipped persisting ${this.#options.paths.agents}: ${this.#agentsWriteProtectedReason}`);
		} else {
			try {
				writeAtomic(
					this.#options.paths.agents,
					`${JSON.stringify({ ...(this.#agentsFileExtras ?? {}), version: 1, agents }, null, 2)}\n`,
					0o600,
				);
			} catch (error) {
				this.#options.log(`failed to persist agents catalog: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		if (conversations.length > 0 || existsSync(this.#options.paths.conversations)) {
			if (this.#conversationsWriteProtectedReason) {
				this.#options.log(`skipped persisting ${this.#options.paths.conversations}: ${this.#conversationsWriteProtectedReason}`);
			} else {
				try {
					writeAtomic(
						this.#options.paths.conversations,
						`${JSON.stringify({ ...(this.#conversationsFileExtras ?? {}), version: 1, conversations }, null, 2)}\n`,
						0o600,
					);
				} catch (error) {
					this.#options.log(`failed to persist conversations catalog: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
		if (this.#sessionIndex.size > 0 || existsSync(this.#options.paths.sessionIndex)) {
			if (this.#sessionIndexWriteProtectedReason) {
				this.#options.log(`skipped persisting ${this.#options.paths.sessionIndex}: ${this.#sessionIndexWriteProtectedReason}`);
			} else {
				try {
					const entries: Record<string, Record<string, unknown>> = {};
					for (const [sid, entry] of this.#sessionIndex.entries()) {
						const extras = this.#sessionIndexEntryExtras.get(sid);
						entries[sid] = { ...(extras ?? {}), ...entry };
					}
					writeAtomic(
						this.#options.paths.sessionIndex,
						`${JSON.stringify({ ...(this.#sessionIndexFileExtras ?? {}), version: 1, entries }, null, 2)}\n`,
						0o600,
					);
				} catch (error) {
					this.#options.log(`failed to persist session index: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
		}
	}

	#recordSessionLink(session: ManagedSession, nextSessionId: string, nextSessionFile?: string): boolean {
		const r = session.record;
		const kind: AgentKind = r.kind === "conversation" ? "conversation" : "agent";
		// Preserve prior session's file in sessionIndex before rotating away from it.
		if (r.sessionId) {
			const prevEntry = this.#sessionIndex.get(r.sessionId);
			this.#sessionIndex.set(r.sessionId, {
				agentId: r.agentId,
				kind,
				...(r.sessionFile ? { sessionFile: r.sessionFile } : prevEntry?.sessionFile ? { sessionFile: prevEntry.sessionFile } : {}),
			});
			this.#bySessionId.set(r.sessionId, session);
		}
		const rotated = Boolean(nextSessionId && nextSessionId !== r.sessionId);
		const targetSessionId = nextSessionId || r.sessionId;
		r.sessionIds = normalizeSessionIds(r.rootSessionId, targetSessionId, r.sessionIds);
		r.sessionId = targetSessionId;
		if (nextSessionFile) r.sessionFile = nextSessionFile;
		const existingEntry = this.#sessionIndex.get(targetSessionId);
		this.#sessionIndex.set(targetSessionId, {
			agentId: r.agentId,
			kind,
			...(nextSessionFile
				? { sessionFile: nextSessionFile }
				: existingEntry?.sessionFile
					? { sessionFile: existingEntry.sessionFile }
					: {}),
		});
		this.#bySessionId.set(targetSessionId, session);
		return rotated;
	}

	catalogRecords(): CatalogAgentRecord[] {
		return [...this.#sessions.values()].map((s) => ({
			...s.record,
			kind: s.record.kind === "conversation" ? "conversation" : "agent",
			sessionIds: normalizeSessionIds(s.record.rootSessionId, s.record.sessionId, s.record.sessionIds),
			...(s.record.conversationTools ? { conversationTools: { ...s.record.conversationTools } } : {}),
		}));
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
		const isConversation = r.kind === "conversation";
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
			...(!isConversation && session.placed
				? { checkoutId: session.placed.checkoutId, worktreePath: session.placed.worktreePath }
				: {}),
			...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
			...(telemetry ? { telemetry } : {}),
			...(session.sessionModes !== undefined ? { sessionModes: session.sessionModes } : {}),
			kind: isConversation ? "conversation" : "agent",
			...(!isConversation && r.workspaceId ? { workspaceId: r.workspaceId } : {}),
			...(!isConversation && r.projectKey ? { projectKey: r.projectKey } : {}),
			...(!isConversation && r.projectName ? { projectName: r.projectName } : {}),
			...(!isConversation && r.projectRoot ? { projectRoot: r.projectRoot } : {}),
			...(isConversation ? { conversationTools: normalizeConversationTools(r.conversationTools) } : {}),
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
			if (session.record.kind === "conversation") continue;
			const next = place(session.record.realCwd, checkouts);
			if (next?.checkoutId !== session.placed?.checkoutId || next?.worktreePath !== session.placed?.worktreePath) {
				session.placed = next;
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
			if (session.record.kind === "conversation") continue;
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
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
			if (!session || session.record.kind === "conversation") continue;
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
			for (const session of updatedSessions) {
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
			}
		}
		return changed;
	}

	#recordSnapshot(session: ManagedSession): CatalogAgentRecord {
		const r = session.record;
		return {
			...r,
			kind: r.kind === "conversation" ? "conversation" : "agent",
			sessionIds: normalizeSessionIds(r.rootSessionId, r.sessionId, r.sessionIds),
			...(r.conversationTools ? { conversationTools: { ...r.conversationTools } } : {}),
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
			if (session.worker.hibernating || session.worker.evicting || session.worker.stopping || session.worker.deleting) continue;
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
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
				finish(false);
			};
			const timer = setTimeout(() => {
				if (settled) return;
				worker.hibernating = true;
				try {
					worker.child.kill("SIGKILL");
				} catch {
					/* exited */
				}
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
		if (session.worker && !session.worker.hibernating && !session.worker.evicting && !session.worker.stopping && !session.worker.deleting) {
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
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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

		if (session.record.kind !== "conversation") {
			this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		} else if (!existsSync(session.record.cwd)) {
			mkdirSync(session.record.cwd, { recursive: true, mode: 0o700 });
			chmodSync(session.record.cwd, 0o700);
		}

		const isConversation = session.record.kind === "conversation";
		const conversationTools = isConversation ? normalizeConversationTools(session.record.conversationTools) : undefined;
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
			pendingCommands: new Map(),
			pendingUpdateTools: new Map(),
			pendingStopTasks: new Map(),
			pendingSetServiceTier: new Map(),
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
			try {
				child.kill("SIGKILL");
			} catch {
				/* exited */
			}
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

		const sessionKind: AgentKind = isConversation ? "conversation" : "agent";
		const sessionDir = isConversation
			? session.record.sessionFile
				? dirname(session.record.sessionFile)
				: session.record.cwd
			: this.#options.paths.agentSessions;

		const hostConfig: HostConfigPayload = {
			...(cfg.server ? { url: cfg.server.url, token: cfg.server.credential } : { disabled: true }),
			spoolDir: this.#options.paths.spoolDir,
			nodeHome: this.#options.paths.home,
			agentDir: this.#options.paths.agentDir,
			sessionKind,
			...(conversationTools ? { conversationTools: { ...conversationTools } } : {}),
			...(!isConversation && cfg.optionalModules?.length ? { optionalModules: cfg.optionalModules } : {}),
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
			...(!isConversation && options.initialSelfdrive ? { initialSelfdrive: true } : {}),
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

	#onWorkerMessage(session: ManagedSession, worker: LiveWorker, msg: WorkerToParentMessage, readyTimer: NodeJS.Timeout): void {
		if (!msg || typeof msg !== "object") return;
		switch (msg.type) {
			case "ready": {
				clearTimeout(readyTimer);
				const rotated = this.#recordSessionLink(session, msg.sessionId || session.record.sessionId, msg.sessionFile);
				const nameChanged = this.#applySessionName(session, msg.name);
				session.record.leafId = msg.leafId ?? session.record.leafId;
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
				session.record.runState = worker.pendingInitialPrompt ? "running" : "idle";
				session.record.updatedAt = Date.now();
				worker.resolveReady();
				if (rotated || nameChanged) {
					this.#saveCatalog();
					this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
					if (nameChanged && session.record.kind !== "conversation") {
						this.#options.relayBridge?.onCatalogChanged?.();
					}
				}
				this.#options.onChanged?.();
				this.#options.broadcast({
					type: "agent.status",
					agent: this.#info(session),
					...(msg.availableCommands !== undefined ? { availableCommands: msg.availableCommands } : {}),
				});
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
				return;
			}
			case "initial_prompt_error": {
				worker.pendingInitialPrompt = true;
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
				if (msg.leafId !== undefined) {
					session.record.leafId = msg.leafId;
				}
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
				this.#deliverEvent(session, msg.event);
				return;
			}
			case "telemetry": {
				session.telemetry = msg.telemetry;
				// Broadcast live telemetry without rewriting the persistent catalog on disk.
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
				if (next === "idle") {
					worker.lastIdleAt = Date.now();
					if (prev === "running" || prev === "waiting_input" || prev === "waiting_approval") {
						worker.pendingInitialPrompt = false;
						if (session.record.kind !== "conversation") {
							this.#options.onRunSettled?.(session.record.cwd, session.record.sessionId);
							void this.refreshProjectIdentity(session.record.agentId).catch(() => {});
						}
					}
					this.#checkDrainWaiters();
				}
				this.#saveCatalog();
				if (prev !== next || nameChanged) {
					this.#options.onChanged?.();
				}
				if (rotated || nameChanged) {
					this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
					if (session.record.kind !== "conversation") {
						this.#options.relayBridge?.onCatalogChanged?.();
					}
				}
				this.#options.broadcast({
					type: "agent.status",
					agent: this.#info(session),
					...(msg.availableCommands !== undefined ? { availableCommands: msg.availableCommands } : {}),
				});
				if (
					session.record.kind === "conversation" &&
					worker.pendingRecycle &&
					this.#canRecycleWorkerNow(session, worker)
				) {
					void this.#recycleConversationWorker(session, true).catch(() => {});
				}
				return;
			}
			case "ui_request": {
				session.pendingRequests.set(msg.request.id, msg.request);
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
				return;
			}
			case "command_reply": {
				const pending = worker.pendingCommands.get(msg.reqId);
				if (!pending) return;
				worker.pendingCommands.delete(msg.reqId);
				clearTimeout(pending.timer);
				if (msg.ok) {
					let rotated = false;
					if (msg.data) {
						const nextSid = typeof msg.data.sessionId === "string" ? msg.data.sessionId : undefined;
						const nextFile = typeof msg.data.sessionFile === "string" ? msg.data.sessionFile : undefined;
						if (nextSid) {
							rotated = this.#recordSessionLink(session, nextSid, nextFile);
						} else if (nextFile) {
							this.#recordSessionLink(session, session.record.sessionId, nextFile);
						}
						if (typeof msg.data.leafId === "string" || msg.data.leafId === null) session.record.leafId = msg.data.leafId;
						if (typeof msg.data.provider === "string") session.record.provider = msg.data.provider;
						if (typeof msg.data.model === "string") session.record.model = msg.data.model;
						if (typeof msg.data.thinking === "string") session.record.thinking = msg.data.thinking;
						if (isServiceTier(msg.data.serviceTier)) session.record.serviceTier = msg.data.serviceTier;
						this.#saveCatalog();
						if (rotated) {
							this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
							if (session.record.kind !== "conversation") {
								this.#options.relayBridge?.onCatalogChanged?.();
							}
						}
					}
					pending.resolve({ command: pending.command, ...(msg.data ? { data: msg.data } : {}) });
				} else {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent command failed"));
				}
				return;
			}
			case "conversation.update_tools_reply": {
				const pending = worker.pendingUpdateTools.get(msg.reqId);
				if (!pending) return;
				worker.pendingUpdateTools.delete(msg.reqId);
				clearTimeout(pending.timer);
				if (msg.ok) {
					pending.resolve({ needsRecycle: Boolean(msg.needsRecycle), ...(msg.tools ? { tools: msg.tools } : {}) });
				} else {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "conversation.updateTools failed"));
				}
				return;
			}
			case "stop_task_reply": {
				const pending = worker.pendingStopTasks.get(msg.reqId);
				if (!pending) return;
				worker.pendingStopTasks.delete(msg.reqId);
				clearTimeout(pending.timer);
				if (msg.ok && msg.result) {
					pending.resolve(msg.result);
				} else {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent.stopTask failed"));
				}
				return;
			}
			case "set_service_tier_reply": {
				const pending = worker.pendingSetServiceTier.get(msg.reqId);
				if (!pending) return;
				worker.pendingSetServiceTier.delete(msg.reqId);
				clearTimeout(pending.timer);
				if (msg.ok && isServiceTier(msg.serviceTier)) {
					session.record.serviceTier = msg.serviceTier;
				}
				pending.resolve(session.record.serviceTier ?? "standard");
				return;
			}
			case "fff.call": {
				void this.#fffHost.call(msg.method, msg.params).then(
					(value) => this.#sendToWorker(worker, { type: "fff.reply", callId: msg.callId, ok: true, value }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "fff.reply",
							callId: msg.callId,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
						}),
				);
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
					this.#sendToWorker(worker, { type: "relay.http_reply", callId: msg.callId, ok: false, error: "relay http bridge unavailable" });
					return;
				}
				void bridge.onHttp(msg.options).then(
					(value) => this.#sendToWorker(worker, { type: "relay.http_reply", callId: msg.callId, ok: true, value }),
					(error) =>
						this.#sendToWorker(worker, {
							type: "relay.http_reply",
							callId: msg.callId,
							ok: false,
							error: error instanceof Error ? error.message : String(error),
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

		for (const [, pending] of worker.pendingCommands) {
			clearTimeout(pending.timer);
			pending.reject(new NodeError("exited", `agent host exited (code=${code}, signal=${signal})`));
		}
		worker.pendingCommands.clear();
		for (const [, pending] of worker.pendingUpdateTools) {
			clearTimeout(pending.timer);
			pending.reject(new NodeError("exited", `agent host exited (code=${code}, signal=${signal})`));
		}
		worker.pendingUpdateTools.clear();
		for (const [, pending] of worker.pendingStopTasks) {
			clearTimeout(pending.timer);
			pending.reject(new NodeError("exited", `agent host exited (code=${code}, signal=${signal})`));
		}
		worker.pendingStopTasks.clear();
		for (const [, pending] of worker.pendingSetServiceTier) {
			clearTimeout(pending.timer);
			pending.resolve(session.record.serviceTier ?? "standard");
		}
		worker.pendingSetServiceTier.clear();
		worker.onHibernateDeclined = undefined;
		worker.rejectReady(new NodeError("exited", `agent host exited before ready (code=${code}, signal=${signal})`));

		if (session.worker !== worker) return;
		session.worker = undefined;

		if (worker.deleting) {
			this.#drainHydrationQueue();
			return;
		}

		if (worker.hostExitEmitted) {
			this.#drainHydrationQueue();
			return;
		}

		// Prewarm-only crash/exit hygiene (Locked Decision #1): if a prewarmed worker fails boot or exits
		// before any real command promotes it, revert silently to `hibernated` instead of `interrupted`.
		if (worker.prewarmedOnly) {
			session.record.runState = "hibernated";
			session.record.updatedAt = Date.now();
			session.pendingRequests.clear();
			session.exited = undefined;
			if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
			this.#saveCatalog();
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
			this.#options.onChanged?.();
			this.#drainHydrationQueue();
			return;
		}

		if (worker.hibernating || (worker.evicting && code === 0 && signal === null)) {
			session.record.runState = "hibernated";
			session.record.updatedAt = Date.now();
			session.pendingRequests.clear();
			if (session.sessionModes && session.sessionModes.length > 0) {
				// Preserve persistent branch modes (`swarm`); drop volatile runtime-only modes (`selfdrive`, `goal`, `herder`).
				session.sessionModes = session.sessionModes.includes("swarm") ? ["swarm"] : [];
			}
			this.#saveCatalog();
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
		session.pendingRequests.clear();
		if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
		session.exited = { code, signal: signal ?? null };
		session.record.runState = "interrupted";
		session.record.generation += 1;
		session.record.updatedAt = Date.now();
		this.#saveCatalog();

		if ((worker.deferredHydration || worker.pendingInitialPrompt) && !worker.extensionErrorEmitted) {
			worker.extensionErrorEmitted = true;
			const errMsg = worker.initErrorMessage || `agent host exited (code=${code}, signal=${signal ?? "null"})`;
			this.#deliverEvent(session, {
				type: "extension_error",
				agentId: session.record.agentId,
				error: errMsg,
			});
		}

		worker.hostExitEmitted = true;
		this.#deliverEvent(session, {
			type: "host_exit",
			agentId: session.record.agentId,
			code,
			signal: signal ?? null,
			lostRun,
		});
		this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
		this.#options.onChanged?.();
		this.#drainHydrationQueue();
	}

	#reportAsyncHydrationFailure(session: ManagedSession, error: unknown): void {
		if (this.#disposed || session.cancelled || !this.#sessions.has(session.record.agentId)) return;
		const message = error instanceof Error ? error.message : String(error);
		const worker = session.worker;
		if (worker) {
			if (!worker.extensionErrorEmitted) {
				worker.extensionErrorEmitted = true;
				this.#deliverEvent(session, {
					type: "extension_error",
					agentId: session.record.agentId,
					error: message,
				});
			}
			if (worker.hostExitEmitted) return;
			worker.hostExitEmitted = true;
			const exitCode = worker.child.exitCode ?? 1;
			session.pendingRequests.clear();
			if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
			session.exited = { code: exitCode, signal: null };
			session.record.runState = "interrupted";
			session.record.generation += 1;
			session.record.updatedAt = Date.now();
			this.#saveCatalog();
			this.#deliverEvent(session, {
				type: "host_exit",
				agentId: session.record.agentId,
				code: exitCode,
				signal: null,
				lostRun: true,
			});
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
			this.#options.onChanged?.();
			try {
				if (worker.child.exitCode === null) worker.child.kill("SIGKILL");
			} catch {
				/* exited */
			}
			return;
		}
		if (session.record.runState === "interrupted" && session.exited !== undefined) {
			return;
		}
		session.pendingRequests.clear();
		if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
		session.exited = { code: 1, signal: null };
		session.record.runState = "interrupted";
		session.record.generation += 1;
		session.record.updatedAt = Date.now();
		this.#saveCatalog();
		this.#deliverEvent(session, {
			type: "extension_error",
			agentId: session.record.agentId,
			error: message,
		});
		this.#deliverEvent(session, {
			type: "host_exit",
			agentId: session.record.agentId,
			code: 1,
			signal: null,
			lostRun: true,
		});
		this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
		this.#options.onChanged?.();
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

	async spawn(
		peer: AgentPeer | undefined,
		params: {
			cwd: string;
			name?: string;
			provider?: string;
			model?: string;
			thinking?: string;
			serviceTier?: ServiceTier;
			clientNonce?: string;
			autoAttach?: boolean;
			selfdrive?: boolean;
			initialPrompt?: AgentInitialPrompt;
			deferHydration?: boolean;
		},
	): Promise<Results["agent.spawn"]> {
		if (this.#sessions.size >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		assertAllowedNodePath(params.cwd, {
			nodeHome: this.#options.paths.home,
			uploadsDir: this.#options.paths.uploads,
			...(this.#options.userHome ? { userHome: this.#options.userHome } : {}),
		});
		let stat;
		try {
			stat = statSync(params.cwd);
		} catch {
			throw new NodeError("not_found", `no directory ${params.cwd}`);
		}
		if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${params.cwd} is not a directory`);

		let realCwd = params.cwd;
		try {
			realCwd = realpathSync(params.cwd);
		} catch {
			/* keep given */
		}

		const project = await resolveDirectoryProjectIdentity(realCwd, this.#nodeId());
		const agentId = newId();
		const sessionId = `sess_${randomBytes(12).toString("hex")}`;
		const now = Date.now();
		const deferHydration = params.deferHydration === true;
		const attached = Boolean(params.autoAttach && peer);
		const record: CatalogAgentRecord = {
			agentId,
			sessionId,
			rootSessionId: sessionId,
			sessionIds: [sessionId],
			kind: "agent",
			cwd: params.cwd,
			realCwd,
			...(params.name ? { name: params.name } : {}),
			archived: false,
			pinned: false,
			generation: 0,
			leafId: null,
			...(params.provider ? { provider: params.provider } : {}),
			...(params.model ? { model: params.model } : {}),
			...(params.thinking ? { thinking: params.thinking } : {}),
			...(params.serviceTier && isServiceTier(params.serviceTier) ? { serviceTier: params.serviceTier } : {}),
			projectKey: project.projectKey,
			projectName: project.projectName,
			projectRoot: project.projectRoot,
			createdAt: now,
			updatedAt: now,
			runState: deferHydration && params.initialPrompt ? "running" : "hibernated",
		};
		const session: ManagedSession = {
			record,
			placed: this.#options.place(realCwd),
			pendingRequests: new Map(),
			attachments: new Set(),
			eventSeq: 0,
			servicePids: new Set(),
		};
		this.#sessions.set(agentId, session);
		this.#recordSessionLink(session, sessionId);
		if (attached && peer) {
			session.attachments.add(peer);
		}
		this.#saveCatalog();

		if (deferHydration) {
			const createdEvent: NodeEvent = {
				type: "agent.created",
				agent: this.#info(session),
				...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			};
			this.#options.broadcast(createdEvent, peer);
			if (!params.clientNonce && peer && !peer.closed) {
				setImmediate(() => {
					if (!peer.closed) peer.send({ type: "agent.created", agent: this.#info(session) });
				});
			}
			this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
			this.#options.relayBridge?.onCatalogChanged?.();

			void this.#ensureHydrated(session, {
				queueIfFull: true,
				deferredHydration: true,
				...(params.selfdrive ? { initialSelfdrive: true } : {}),
				...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
			}).catch((error) => {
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
			await this.#ensureHydrated(session, {
				...(params.selfdrive ? { initialSelfdrive: true } : {}),
				...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
			});
		} catch (error) {
			if (error instanceof NodeError && error.code === "busy_queued") {
				// Keep catalog record in `queued` state and rethrow `busy_queued` so caller knows it is FIFO-queued.
				this.#options.broadcast(
					{
						type: "agent.created",
						agent: this.#info(session),
						...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
					},
					peer,
				);
				this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
				this.#options.relayBridge?.onCatalogChanged?.();
				throw error;
			}
			this.#sessions.delete(agentId);
			this.#bySessionId.delete(sessionId);
			this.#sessionIndex.delete(sessionId);
			this.#saveCatalog();
			throw error;
		}

		const info = this.#info(session);
		this.#options.broadcast(
			{
				type: "agent.created",
				agent: info,
				...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			},
			peer,
		);
		if (!params.clientNonce && peer && !peer.closed) {
			setImmediate(() => {
				if (!peer.closed) peer.send({ type: "agent.created", agent: this.#info(session) });
			});
		}
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		this.#options.relayBridge?.onCatalogChanged?.();
		return {
			agent: info,
			...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			...(attached ? { attached: true } : {}),
			...(params.initialPrompt ? { promptAccepted: true } : {}),
			...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
		};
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
	): Promise<Results["conversation.spawn"]> {
		if (this.#sessions.size >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
		ensureDirs(this.#options.paths);
		const agentId = newId();
		const sessionId = `sess_${randomBytes(12).toString("hex")}`;
		const convDir = join(this.#options.paths.conversationsDir, sessionId);
		mkdirSync(convDir, { recursive: true, mode: 0o700 });
		chmodSync(convDir, 0o700);
		let realCwd = convDir;
		try {
			realCwd = realpathSync(convDir);
		} catch {
			/* keep given */
		}

		const conversationTools = normalizeConversationTools(params.conversationTools);
		const now = Date.now();
		const deferHydration = params.deferHydration === true;
		const attached = Boolean(params.autoAttach && peer);
		const record: CatalogAgentRecord = {
			agentId,
			sessionId,
			rootSessionId: sessionId,
			sessionIds: [sessionId],
			kind: "conversation",
			cwd: convDir,
			realCwd,
			...(params.name ? { name: params.name } : {}),
			archived: false,
			pinned: false,
			generation: 0,
			leafId: null,
			...(params.provider ? { provider: params.provider } : {}),
			...(params.model ? { model: params.model } : {}),
			...(params.thinking ? { thinking: params.thinking } : {}),
			...(params.serviceTier && isServiceTier(params.serviceTier) ? { serviceTier: params.serviceTier } : {}),
			conversationTools,
			createdAt: now,
			updatedAt: now,
			runState: deferHydration && params.initialPrompt ? "running" : "hibernated",
		};
		const session: ManagedSession = {
			record,
			placed: undefined,
			pendingRequests: new Map(),
			attachments: new Set(),
			eventSeq: 0,
			servicePids: new Set(),
		};
		this.#sessions.set(agentId, session);
		this.#recordSessionLink(session, sessionId);
		if (attached && peer) {
			session.attachments.add(peer);
		}
		this.#saveCatalog();

		if (deferHydration) {
			const createdEvent: NodeEvent = {
				type: "agent.created",
				agent: this.#info(session),
				...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			};
			this.#options.broadcast(createdEvent, peer);
			if (!params.clientNonce && peer && !peer.closed) {
				setImmediate(() => {
					if (!peer.closed) peer.send({ type: "agent.created", agent: this.#info(session) });
				});
			}
			this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));

			void this.#ensureHydrated(session, {
				queueIfFull: true,
				deferredHydration: true,
				...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
			}).catch((error) => {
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
			await this.#ensureHydrated(session, {
				...(params.initialPrompt ? { initialPrompt: params.initialPrompt } : {}),
			});
		} catch (error) {
			if (error instanceof NodeError && error.code === "busy_queued") {
				this.#options.broadcast(
					{
						type: "agent.created",
						agent: this.#info(session),
						...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
					},
					peer,
				);
				this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
				throw error;
			}
			this.#sessions.delete(agentId);
			this.#bySessionId.delete(sessionId);
			this.#sessionIndex.delete(sessionId);
			try {
				rmSync(convDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
			this.#saveCatalog();
			throw error;
		}

		const info = this.#info(session);
		this.#options.broadcast(
			{
				type: "agent.created",
				agent: info,
				...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			},
			peer,
		);
		if (!params.clientNonce && peer && !peer.closed) {
			setImmediate(() => {
				if (!peer.closed) peer.send({ type: "agent.created", agent: this.#info(session) });
			});
		}
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		return {
			agent: info,
			...(params.clientNonce ? { clientNonce: params.clientNonce } : {}),
			...(attached ? { attached: true } : {}),
			...(params.initialPrompt ? { promptAccepted: true } : {}),
			...(session.availableCommands ? { availableCommands: session.availableCommands } : {}),
		};
	}

	/**
	 * Silent typing-triggered hibernated pre-warm (`"agent.prewarm"`, Locked Decision #1):
	 * Never evicts, never queues (`#hydrationQueue`), never throws `busy_queued`.
	 */
	prewarm(agentId: string): { status: AgentPrewarmStatus; agentId: string } {
		const session = this.#requireAgent(agentId);
		if (session.hydrating) {
			return { status: "hydrating", agentId };
		}
		if (
			session.worker &&
			!session.worker.hibernating &&
			!session.worker.evicting &&
			!session.worker.stopping &&
			!session.worker.deleting
		) {
			return { status: "already_warm", agentId };
		}
		if (
			this.#disposed ||
			session.record.archived ||
			session.record.runState !== "hibernated" ||
			session.recyclePromise ||
			session.evictPromise
		) {
			return { status: "skipped_state", agentId };
		}
		if (!this.#hasPrewarmHeadroom()) {
			return { status: "skipped_headroom", agentId };
		}

		session.prewarmPromoted = false;
		session.cancelled = false;
		const run = (async () => {
			await new Promise<void>((res) => setImmediate(res));
			if (
				this.#disposed ||
				session.cancelled ||
				!this.#sessions.has(session.record.agentId) ||
				session.record.archived
			) {
				return;
			}
			if (
				session.worker &&
				!session.worker.hibernating &&
				!session.worker.evicting &&
				!session.worker.stopping &&
				!session.worker.deleting
			) {
				await session.worker.readyPromise;
				return;
			}
			await this.#spawnWorkerFor(session, { prewarm: !session.prewarmPromoted });
		})().finally(() => {
			if (session.hydrating === run) session.hydrating = undefined;
		});
		session.hydrating = run;
		void run.catch((error) => {
			this.#options.log(
				`prewarm failed for ${session.record.agentId}: ${error instanceof Error ? error.message : String(error)}`,
			);
			if (!session.worker && !session.prewarmPromoted && this.#sessions.has(session.record.agentId)) {
				if (session.record.runState !== "hibernated") {
					session.record.runState = "hibernated";
					session.record.updatedAt = Date.now();
					this.#saveCatalog();
					this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
				}
			}
		});
		return { status: "hydrating", agentId };
	}

	#canRecycleWorkerNow(session: ManagedSession, worker: LiveWorker): boolean {
		return (
			!worker.hibernating &&
			!worker.evicting &&
			!worker.stopping &&
			!worker.deleting &&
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
		if (!worker || !worker.pendingRecycle || !this.#canRecycleWorkerNow(session, worker)) {
			return;
		}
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
			if (session.recyclePromise === run) {
				session.recyclePromise = undefined;
			}
		}
	}

	#sendUpdateToolsToWorker(
		worker: LiveWorker,
		conversationTools: ConversationTools,
	): Promise<{ needsRecycle: boolean; tools?: string[] }> {
		const reqId = `ctools-${randomBytes(6).toString("hex")}`;
		return new Promise<{ needsRecycle: boolean; tools?: string[] }>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				worker.pendingUpdateTools.delete(reqId);
				rejectPromise(new NodeError("io", "conversation.updateTools timed out"));
			}, timing.agentCommandTimeoutMs);
			timer.unref();
			worker.pendingUpdateTools.set(reqId, { reqId, resolve: resolvePromise, reject: rejectPromise, timer });
			this.#sendToWorker(worker, { type: "conversation.update_tools", reqId, conversationTools });
		});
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
		const workerLive = Boolean(worker && !worker.hibernating && !worker.stopping && !worker.deleting);
		const needsImmediateLowRamRecycle =
			workerLive &&
			worker !== undefined &&
			Boolean(worker.loadedConversationTools && conversationToolsRequireRecycle(worker.loadedConversationTools, nextTools)) &&
			this.#canRecycleWorkerNow(session, worker) &&
			!this.#hasEnoughMemory();

		if (needsImmediateLowRamRecycle && worker) {
			try {
				if (session.toolsUpdatePromise) {
					await session.toolsUpdatePromise;
				}
				const reply = await this.#sendUpdateToolsToWorker(worker, nextTools);
				if (session.worker === worker) {
					worker.pendingRecycle = reply.needsRecycle;
				}
				if (reply.needsRecycle && this.#canRecycleWorkerNow(session, worker)) {
					await this.#recycleConversationWorker(session, true);
				}
				return this.#info(session);
			} finally {
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
				const latestTools = normalizeConversationTools(session.record.conversationTools);
				const currentWorker = session.worker;
				if (
					!currentWorker ||
					currentWorker.hibernating ||
					currentWorker.evicting ||
					currentWorker.stopping ||
					currentWorker.deleting
				) {
					return;
				}
				const reply = await this.#sendUpdateToolsToWorker(currentWorker, latestTools);
				if (session.worker === currentWorker) {
					currentWorker.pendingRecycle = reply.needsRecycle;
				}
				if (reply.needsRecycle && this.#canRecycleWorkerNow(session, currentWorker)) {
					await this.#recycleConversationWorker(session, true);
				}
			})()
				.catch((error) => {
					this.#options.log(
						`background conversation.updateTools failed for ${session.record.agentId}: ${error instanceof Error ? error.message : String(error)}`,
					);
				})
				.finally(() => {
					if (session.toolsUpdatePromise === task) {
						session.toolsUpdatePromise = undefined;
					}
				});
			session.toolsUpdatePromise = task;
		}
		return info;
	}

	async stopTask(agentId: string, target: StopTaskTarget): Promise<AgentStopTaskResult> {
		const session = this.#requireAgent(agentId);
		const worker = session.worker;
		if (!worker || worker.hibernating || worker.stopping || worker.deleting) {
			return { stopped: false, scope: target.kind };
		}
		const reqId = `stop-${randomBytes(6).toString("hex")}`;
		return await new Promise<AgentStopTaskResult>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				worker.pendingStopTasks.delete(reqId);
				rejectPromise(new NodeError("io", `agent.stopTask (${target.kind}) timed out`));
			}, timing.agentCommandTimeoutMs);
			timer.unref();
			worker.pendingStopTasks.set(reqId, { reqId, resolve: resolvePromise, reject: rejectPromise, timer });
			this.#sendToWorker(worker, { type: "stop_task", reqId, target });
		});
	}

	/**
	 * Persists `serviceTier` (`standard` | `fast` | `flex`) on the agent record and forwards it to
	 * any live worker, degrading gracefully without error on hibernated sessions or older Pi builds.
	 */
	async setServiceTier(agentId: string, serviceTier: ServiceTier): Promise<AgentInfo> {
		if (!isServiceTier(serviceTier)) {
			throw new NodeError("invalid", `invalid serviceTier ${String(serviceTier)}`);
		}
		const session = this.#requireAgent(agentId);
		session.record.serviceTier = serviceTier;
		session.record.updatedAt = Date.now();
		this.#saveCatalog();

		const worker = session.worker;
		if (worker && !worker.hibernating && !worker.stopping && !worker.deleting) {
			const reqId = `tier-${randomBytes(6).toString("hex")}`;
			await new Promise<ServiceTier>((resolvePromise) => {
				const timer = setTimeout(() => {
					worker.pendingSetServiceTier.delete(reqId);
					resolvePromise(serviceTier);
				}, Math.min(timing.agentCommandTimeoutMs, 3_000));
				timer.unref();
				worker.pendingSetServiceTier.set(reqId, { reqId, resolve: resolvePromise, timer });
				this.#sendToWorker(worker, { type: "set_service_tier", reqId, serviceTier });
			});
		}

		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		return info;
	}

	#requireAgent(agentId: string): ManagedSession {
		const session = this.#sessions.get(agentId);
		if (!session) throw new NodeError("not_found", `no agent ${agentId}`);
		return session;
	}

	/**
	 * Reconstructs HUD telemetry (`usage`, `contextBreakdown`, `turns`, `toolStats`, `tokensPerSec`, `ttftMs`)
	 * and `contextUsage` from local JSONL branch entries for hibernated sessions without waking a worker.
	 * Preserves exact live runtime telemetry if already populated in memory before hibernation.
	 */
	#seedHibernatedTelemetryFromBranch(session: ManagedSession, branch: ParsedSessionLines["entries"]): void {
		if (session.worker || branch.length === 0) return;
		if (session.telemetry && session.contextUsage) return;

		const rawBranch = branch.map((item) => item.parsed ?? item.stub);
		let detectedProvider = session.record.provider;
		let detectedModel = session.record.model;
		for (const item of rawBranch) {
			if (!item || typeof item !== "object") continue;
			const rec = item as {
				type?: unknown;
				provider?: unknown;
				modelId?: unknown;
				message?: { role?: unknown; provider?: unknown; model?: unknown };
			};
			if (rec.type === "model_change") {
				if (typeof rec.provider === "string" && rec.provider) detectedProvider = rec.provider;
				if (typeof rec.modelId === "string" && rec.modelId) detectedModel = rec.modelId;
			} else if (rec.type === "message" && rec.message?.role === "assistant") {
				if (typeof rec.message.provider === "string" && rec.message.provider) detectedProvider = rec.message.provider;
				if (typeof rec.message.model === "string" && rec.message.model) detectedModel = rec.message.model;
			}
		}

		const cachedModel = this.#options.lookupModelInfo?.(detectedProvider, detectedModel);
		const cachedCost = cachedModel?.cost
			? {
					input: cachedModel.cost.input,
					output: cachedModel.cost.output,
					cacheRead: cachedModel.cost.cacheRead ?? 0,
					cacheWrite: cachedModel.cost.cacheWrite ?? 0,
				}
			: undefined;
		const knownWindow = session.record.contextWindow ?? cachedModel?.contextWindow;
		if (session.telemetry && !knownWindow) {
			this.#scheduleModelWindowHydration(session, detectedProvider, detectedModel);
			return;
		}

		const reconstructed = reconstructTelemetryFromBranchEntries(rawBranch, {
			...(detectedProvider ? { provider: detectedProvider } : {}),
			...(detectedModel ? { model: detectedModel } : {}),
			...(knownWindow ? { contextWindow: knownWindow } : {}),
			...(cachedCost ? { modelCost: cachedCost } : {}),
		});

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
		if (catalogDirty) {
			this.#saveCatalog();
		}
		if (reconstructed.telemetry && !session.contextUsage) {
			this.#scheduleModelWindowHydration(
				session,
				reconstructed.provider ?? detectedProvider,
				reconstructed.model ?? detectedModel,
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
				const parsed = readSessionEntriesFromFile(current.record.sessionFile);
				const branch = buildBranchOrder(parsed, current.record.leafId);
				if (branch.length === 0) return;
				const hydratedCost = meta.cost
					? {
							input: meta.cost.input,
							output: meta.cost.output,
							cacheRead: meta.cost.cacheRead ?? 0,
							cacheWrite: meta.cost.cacheWrite ?? 0,
						}
					: undefined;
				const reconstructed = reconstructTelemetryFromBranchEntries(
					branch.map((item) => item.parsed ?? item.stub),
					{
						...(provider ? { provider } : {}),
						...(model ? { model } : {}),
						contextWindow: meta.contextWindow,
						...(hydratedCost ? { modelCost: hydratedCost } : {}),
					},
				);
				if (reconstructed.contextUsage) current.contextUsage = reconstructed.contextUsage;
				if (reconstructed.telemetry) {
					current.telemetry = current.telemetry
						? {
								...current.telemetry,
								...(reconstructed.telemetry.contextBreakdown
									? { contextBreakdown: reconstructed.telemetry.contextBreakdown }
									: {}),
							}
						: reconstructed.telemetry;
				}
				this.#saveCatalog();
				this.#options.broadcast({ type: "agent.status", agent: this.#info(current) });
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
				this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
				if (session.record.kind !== "conversation") {
					this.#options.relayBridge?.onCatalogChanged?.();
				}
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

		let slice: ParsedSessionLines["entries"];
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
		session.cancelled = false;
		const isConfigCommand =
			command.type === "set_model" || command.type === "set_thinking_level" || command.type === "set_service_tier";
		const liveWorker =
			session.worker &&
			!session.worker.hibernating &&
			!session.worker.evicting &&
			!session.worker.stopping &&
			!session.worker.deleting
				? session.worker
				: undefined;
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
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
			return { response: { command: command.type, data } };
		}

		// Promote any in-flight or active prewarmed worker permanently on first real command.
		session.prewarmPromoted = true;
		if (session.worker) {
			session.worker.prewarmedOnly = false;
		}

		if (session.record.kind !== "conversation") {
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

		const reqId = `cmd-${randomBytes(6).toString("hex")}`;
		const response = await new Promise<AgentCommandResponse>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				worker.pendingCommands.delete(reqId);
				rejectPromise(new NodeError("io", `agent command ${command.type} timed out`));
			}, timing.agentCommandTimeoutMs);
			timer.unref();
			worker.pendingCommands.set(reqId, { reqId, command: command.type, resolve: resolvePromise, reject: rejectPromise, timer });
			this.#sendToWorker(worker, { type: "command", reqId, command });
		});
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
		if (
			session.record.kind === "conversation" &&
			session.worker?.pendingRecycle &&
			this.#canRecycleWorkerNow(session, session.worker)
		) {
			void this.#recycleConversationWorker(session, true).catch(() => {});
		}
		return info;
	}

	async archive(params: { agentId: string; archived: boolean; pinned?: boolean }): Promise<AgentInfo> {
		const session = this.#requireAgent(params.agentId);
		session.record.archived = params.archived;
		if (params.pinned !== undefined) session.record.pinned = params.pinned;
		session.record.updatedAt = Date.now();
		this.#saveCatalog();
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		if (session.record.kind !== "conversation") {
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
		let session = (indexed ? this.#sessions.get(indexed.agentId) : undefined) ?? this.#bySessionId.get(sessionId);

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
			let realCwd = cwd;
			try {
				realCwd = realpathSync(cwd);
			} catch {
				/* keep */
			}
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
			session = {
				record,
				placed: kind === "agent" ? this.#options.place(realCwd) : undefined,
				pendingRequests: new Map(),
				attachments: new Set(),
				eventSeq: 0,
				servicePids: new Set(),
			};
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
			if (session.record.kind !== "conversation" && existsSync(session.record.realCwd)) {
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
		this.#options.relayBridge?.onAgentUpsert?.(this.#recordSnapshot(session));
		if (session.record.kind !== "conversation") {
			this.#options.relayBridge?.onCatalogChanged?.();
		}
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
			const indexed = this.#sessionIndex.get(sid);
			const session = (indexed ? this.#sessions.get(indexed.agentId) : undefined) ?? this.#bySessionId.get(sid);
			if (!session) {
				this.#sessionIndex.delete(sid);
				this.#sessionIndexEntryExtras.delete(sid);
				continue;
			}
			if (session.worker) {
				session.worker.deleting = true;
				try {
					session.worker.child.kill("SIGKILL");
				} catch {
					/* exited */
				}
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

	/** Drains `pending_node_deletes` pushed by the hub on `NodeSocket` connect (RFC-004 §3.3.2). */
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
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
				this.#options.onChanged?.();
			}
			return;
		}
		session.worker.stopping = true;
		try {
			session.worker.child.kill(signal);
		} catch {
			// Already gone.
		}
	}

	/** Wakes a hibernated session (used by Relay v2 on 1:1 messages & room @mentions). */
	async wakeSession(sessionId: string): Promise<ManagedSession | undefined> {
		const session = this.#bySessionId.get(sessionId);
		if (!session) return undefined;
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
		let count = 0;
		for (const s of this.#sessions.values()) {
			if (
				s.record.runState === "running" ||
				s.record.runState === "waiting_input" ||
				s.record.runState === "waiting_approval" ||
				s.record.runState === "queued"
			) {
				count++;
			}
		}
		return count;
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
		const roots = [this.#options.paths.agentSessions, this.#options.paths.conversationsDir];
		const out: string[] = [];
		const walk = (current: string) => {
			let entries;
			try {
				entries = readdirSync(current, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const full = join(current, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
			}
		};
		for (const dir of roots) {
			if (existsSync(dir)) walk(dir);
		}
		return out;
	}

	#findSessionFileById(sessionId: string): string | undefined {
		for (const file of this.#allSessionJsonlFiles()) {
			const header = readSessionFileHeader(file);
			if (header?.id === sessionId) return file;
		}
		return undefined;
	}

	#collectLineageFiles(rootSessionId: string): { sessionIds: Set<string>; files: Set<string> } {
		const files = new Set<string>();
		const sessionIds = new Set<string>([rootSessionId]);
		const allFiles = this.#allSessionJsonlFiles();

		// Also include known sessionFile from catalog
		const rootSession = this.#bySessionId.get(rootSessionId);
		if (rootSession?.record.sessionFile) files.add(rootSession.record.sessionFile);

		// Parse headers & session-link edges across all local session files to find recursive closure
		const fileById = new Map<string, string>();
		const childrenByParent = new Map<string, Set<string>>();
		const fileToId = new Map<string, string>();

		for (const file of allFiles) {
			const header = readSessionFileHeader(file);
			if (!header) continue;
			fileById.set(header.id, file);
			fileToId.set(file, header.id);
			if (header.parentSession) {
				// parentSession may be a file path or a session id
				const parentId = fileToId.get(header.parentSession) ?? readSessionFileHeader(header.parentSession)?.id ?? header.parentSession;
				let set = childrenByParent.get(parentId);
				if (!set) {
					set = new Set();
					childrenByParent.set(parentId, set);
				}
				set.add(header.id);
			}
			// Check for `pi-extensions.session-link` entries linking child sessions
			try {
				const text = readFileSync(file, "utf8");
				if (text.includes("pi-extensions.session-link")) {
					for (const line of text.split("\n")) {
						if (!line.includes("pi-extensions.session-link")) continue;
						try {
							const parsed = JSON.parse(line) as { type?: string; customType?: string; data?: Record<string, unknown> };
							if (parsed.type === "custom" && parsed.customType === "pi-extensions.session-link" && parsed.data) {
								const childId =
									typeof parsed.data.sessionId === "string"
										? parsed.data.sessionId
										: typeof parsed.data.childSessionId === "string"
											? parsed.data.childSessionId
											: undefined;
								const childFile = typeof parsed.data.sessionFile === "string" ? parsed.data.sessionFile : undefined;
								if (childId) {
									let set = childrenByParent.get(header.id);
									if (!set) {
										set = new Set();
										childrenByParent.set(header.id, set);
									}
									set.add(childId);
									if (childFile) fileById.set(childId, childFile);
								}
							}
						} catch {
							/* ignore malformed line */
						}
					}
				}
			} catch {
				/* unreadable */
			}
		}

		const queue = [rootSessionId];
		while (queue.length > 0) {
			const current = queue.shift()!;
			const f = fileById.get(current);
			if (f) files.add(f);
			const kids = childrenByParent.get(current);
			if (kids) {
				for (const kid of kids) {
					if (!sessionIds.has(kid)) {
						sessionIds.add(kid);
						queue.push(kid);
					}
				}
			}
		}

		// Also include any catalog entry whose rootSessionId matches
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
		const walk = (dir: string) => {
			let entries;
			try {
				entries = readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const full = join(dir, entry.name);
				if (entry.isDirectory()) {
					walk(full);
				} else if (entry.isFile()) {
					for (const sid of sessionIds) {
						if (entry.name.includes(sid)) {
							try {
								rmSync(full, { force: true });
							} catch {
								/* ignore */
							}
							break;
						}
					}
				}
			}
		};
		walk(spoolDir);
	}
}
