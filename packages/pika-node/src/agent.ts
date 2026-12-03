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
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	LIMITS,
	timing,
	type AgentAttachEntry,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentContextUsage,
	type AgentEventPayload,
	type AgentInfo,
	type AgentRunState,
	type AgentSignal,
	type AgentSlashCommand,
	type AgentUIResponse,
	type Checkout,
	type NodeEvent,
	type NodeWorkerDiagnostic,
	type OversizedSessionEntryStub,
	type PendingAgentUIRequest,
	type SessionEntryRecord,
} from "@pika/protocol/protocol";
import {
	DEFAULT_COALESCE_MS,
	IDLE_HIBERNATE_MS,
	readSessionFileHeader,
	type HostConfigPayload,
	type ParentToWorkerMessage,
	type WorkerInitMessage,
	type WorkerToParentMessage,
} from "./agent-host.ts";
import { place, type Placement } from "./checkouts.ts";
import { NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import { ensureDirs, writeAtomic, type Paths } from "./paths.ts";
import { DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB, type Config } from "./store.ts";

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
	onSessionArchived?(sessionId: string, archived: boolean, pinned: boolean): void;
	onSessionDeleted?(sessionId: string): void;
}

export interface AgentManagerOptions {
	paths: Paths;
	config: () => Config;
	place: (realCwd: string) => Placement | undefined;
	broadcast: (message: NodeEvent, exclude?: AgentPeer) => void;
	log: (line: string) => void;
	onChanged?: () => void;
	onSessionWake?: (cwd: string, sessionId: string) => void;
	onRunSettled?: (cwd: string, sessionId: string) => void;
	fffHost?: FffHost;
	relayBridge?: RelayWorkerBridge;
	/** Test overrides */
	maxHostWorkers?: number;
	maxCatalogAgents?: number;
	idleHibernateMs?: number;
	coalesceMs?: number;
	workerPath?: string;
	skipAgentModules?: boolean;
	injectFauxProvider?: boolean;
	memoryProvider?: () => { free: number; total: number };
}

export interface CatalogAgentRecord {
	agentId: string;
	sessionId: string;
	rootSessionId: string;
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
	sessionFile?: string;
	createdAt: number;
	updatedAt: number;
	runState: AgentRunState;
}

interface PendingCommand {
	reqId: string;
	command: string;
	resolve: (response: AgentCommandResponse) => void;
	reject: (error: NodeError) => void;
	timer: NodeJS.Timeout;
}

interface LiveWorker {
	child: ChildProcess;
	pid: number;
	startedAt: number;
	hibernating: boolean;
	stopping: boolean;
	deleting: boolean;
	lastIdleAt: number;
	rssBytes: number;
	heapUsedBytes: number;
	rawSdkDeltas: number;
	coalescedWsFrames: number;
	activeOneShotProcesses: number;
	activeServiceProcesses: number;
	stderrChunks: string[];
	stderrBytes: number;
	relayHandleIds: Set<string>;
	pendingCommands: Map<string, PendingCommand>;
	readyPromise: Promise<void>;
	resolveReady: () => void;
	rejectReady: (err: Error) => void;
}

interface QueuedHydration {
	agentId: string;
	resolve: () => void;
	reject: (err: NodeError) => void;
}

interface ManagedSession {
	record: CatalogAgentRecord;
	placed: Placement | undefined;
	pendingRequests: Map<string, PendingAgentUIRequest>;
	attachments: Set<AgentPeer>;
	eventSeq: number;
	exited?: { code: number | null; signal: string | null };
	contextUsage?: AgentContextUsage;
	sessionModes?: string[];
	availableCommands?: AgentSlashCommand[];
	worker?: LiveWorker;
	hydrating?: Promise<void>;
	servicePids: Set<number>;
}

const newId = (): string => randomBytes(9).toString("base64url");
const defaultWorkerPath = (): string => join(dirname(fileURLToPath(import.meta.url)), "agent-host.ts");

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
	const floor = Math.max(2 * GiB, Math.floor(0.1 * total));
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
	#hydrationQueue: QueuedHydration[] = [];
	#browserLeases = new Map<string, unknown>();
	#desktopLease: unknown = undefined;
	#totalRawSdkDeltas = 0;
	#totalCoalescedWsFrames = 0;
	#drainWaiters: (() => void)[] = [];
	#disposed = false;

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

	// -----------------------------------------------------------------------------------------------------------
	// Catalog persistence ($PIKA_NODE_HOME/agents.json)

	#loadCatalog(): void {
		const path = this.#options.paths.agents;
		if (!existsSync(path)) return;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as { version?: number; agents?: CatalogAgentRecord[] };
			if (raw?.version !== 1 || !Array.isArray(raw.agents)) return;
			for (const rec of raw.agents.slice(0, this.maxCatalogAgents)) {
				if (!rec || typeof rec.agentId !== "string" || typeof rec.sessionId !== "string" || typeof rec.cwd !== "string") continue;
				const normalized: CatalogAgentRecord = {
					...rec,
					rootSessionId: rec.rootSessionId || rec.sessionId,
					realCwd: rec.realCwd || rec.cwd,
					archived: Boolean(rec.archived),
					pinned: Boolean(rec.pinned),
					generation: typeof rec.generation === "number" ? rec.generation : 1,
					leafId: typeof rec.leafId === "string" ? rec.leafId : null,
					// No workers survive a daemon restart; previously active runs become hibernated/interrupted.
					runState: rec.runState === "interrupted" ? "interrupted" : "hibernated",
				};
				const session: ManagedSession = {
					record: normalized,
					placed: this.#options.place(normalized.realCwd),
					pendingRequests: new Map(),
					attachments: new Set(),
					eventSeq: 0,
					servicePids: new Set(),
				};
				this.#sessions.set(normalized.agentId, session);
				this.#bySessionId.set(normalized.sessionId, session);
			}
		} catch (error) {
			this.#options.log(`failed to load agents catalog ${path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	#saveCatalog(): void {
		const agents = [...this.#sessions.values()].map((s) => s.record);
		try {
			writeAtomic(this.#options.paths.agents, `${JSON.stringify({ version: 1, agents }, null, 2)}\n`, 0o600);
		} catch (error) {
			this.#options.log(`failed to persist agents catalog: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	catalogRecords(): CatalogAgentRecord[] {
		return [...this.#sessions.values()].map((s) => ({ ...s.record }));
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

	#info(session: ManagedSession): AgentInfo {
		const r = session.record;
		return {
			agentId: r.agentId,
			sessionId: r.sessionId,
			rootSessionId: r.rootSessionId,
			cwd: r.cwd,
			...(r.name ? { name: r.name } : {}),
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
			...(r.sessionFile ? { sessionFile: r.sessionFile } : {}),
			...(session.exited ? { exited: session.exited } : {}),
			...(session.placed ? { checkoutId: session.placed.checkoutId, worktreePath: session.placed.worktreePath } : {}),
			...(session.contextUsage ? { contextUsage: session.contextUsage } : {}),
			...(session.sessionModes !== undefined ? { sessionModes: session.sessionModes } : {}),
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
			const next = place(session.record.realCwd, checkouts);
			if (next?.checkoutId === session.placed?.checkoutId && next?.worktreePath === session.placed?.worktreePath) continue;
			session.placed = next;
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Worker hydration, memory envelope, eviction & FIFO queue

	#hasEnoughMemory(): boolean {
		const { free, total } = (this.#options.memoryProvider ?? defaultMemoryProvider)();
		const floor = Math.max(2 * GiB, Math.floor(0.1 * total));
		return free >= floor;
	}

	#findOldestWarmIdleUnpinnedWorker(excludeAgentId?: string): ManagedSession | undefined {
		let oldest: ManagedSession | undefined;
		for (const session of this.#sessions.values()) {
			if (!session.worker) continue;
			if (session.record.agentId === excludeAgentId) continue;
			if (session.record.pinned) continue;
			if (session.record.runState !== "idle") continue;
			if (session.pendingRequests.size > 0) continue;
			if (session.worker.hibernating || session.worker.stopping || session.worker.deleting) continue;
			if (session.worker.activeOneShotProcesses > 0) continue;
			if (!oldest || session.worker.lastIdleAt < oldest.worker!.lastIdleAt) {
				oldest = session;
			}
		}
		return oldest;
	}

	async #evictWorker(session: ManagedSession): Promise<void> {
		const worker = session.worker;
		if (!worker || worker.hibernating) return;
		worker.hibernating = true;
		await new Promise<void>((resolvePromise) => {
			const timer = setTimeout(() => {
				try {
					worker.child.kill("SIGKILL");
				} catch {
					/* exited */
				}
				resolvePromise();
			}, 3_000);
			timer.unref();
			worker.child.once("exit", () => {
				clearTimeout(timer);
				resolvePromise();
			});
			this.#sendToWorker(worker, { type: "hibernate" });
		});
	}

	#hasWorkerSlot(): boolean {
		return this.liveCount < this.maxHostWorkers && this.#hasEnoughMemory();
	}

	async #ensureHydrated(session: ManagedSession, options: { queueIfFull?: boolean } = {}): Promise<void> {
		if (session.worker && !session.worker.hibernating && !session.worker.stopping && !session.worker.deleting) {
			await session.worker.readyPromise;
			return;
		}
		if (session.hydrating) {
			return session.hydrating;
		}
		const run = (async () => {
			if (!this.#hasWorkerSlot()) {
				const victim = this.#findOldestWarmIdleUnpinnedWorker(session.record.agentId);
				if (victim) {
					await this.#evictWorker(victim);
				}
			}
			if (!this.#hasWorkerSlot()) {
				session.record.runState = "queued";
				session.record.updatedAt = Date.now();
				this.#saveCatalog();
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
							if (target && !target.worker && target.record.runState === "queued") {
								void this.#spawnWorkerFor(target).catch((err) => {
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
			}
			await this.#spawnWorkerFor(session);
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

	async #spawnWorkerFor(session: ManagedSession): Promise<void> {
		if (this.#disposed) throw new NodeError("exited", "daemon shutting down");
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

		this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);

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
			stopping: false,
			deleting: false,
			lastIdleAt: Date.now(),
			rssBytes: 0,
			heapUsedBytes: 0,
			rawSdkDeltas: 0,
			coalescedWsFrames: 0,
			activeOneShotProcesses: 0,
			activeServiceProcesses: 0,
			stderrChunks: [],
			stderrBytes: 0,
			relayHandleIds: new Set(),
			pendingCommands: new Map(),
			readyPromise,
			resolveReady,
			rejectReady,
		};

		session.worker = worker;
		session.exited = undefined;
		session.record.generation += 1;
		session.record.runState = "idle";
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

		const hostConfig: HostConfigPayload = {
			...(cfg.server ? { url: cfg.server.url, token: cfg.server.credential } : { disabled: true }),
			spoolDir: this.#options.paths.spoolDir,
			nodeHome: this.#options.paths.home,
			agentDir: this.#options.paths.agentDir,
			...(cfg.optionalModules?.length ? { optionalModules: cfg.optionalModules } : {}),
		};

		const init: WorkerInitMessage = {
			type: "init",
			agentId: session.record.agentId,
			sessionId: session.record.sessionId,
			rootSessionId: session.record.rootSessionId,
			cwd: session.record.cwd,
			agentDir: this.#options.paths.agentDir,
			sessionDir: this.#options.paths.agentSessions,
			...(session.record.sessionFile ? { sessionFile: session.record.sessionFile } : {}),
			...(session.record.name ? { name: session.record.name } : {}),
			...(session.record.provider ? { provider: session.record.provider } : {}),
			...(session.record.model ? { model: session.record.model } : {}),
			...(session.record.thinking ? { thinking: session.record.thinking } : {}),
			hostConfig,
			browserLeases: Object.fromEntries(this.#browserLeases.entries()),
			...(this.#desktopLease !== undefined ? { desktopLease: this.#desktopLease } : {}),
			idleHibernateMs: this.#options.idleHibernateMs ?? IDLE_HIBERNATE_MS,
			coalesceMs: this.#options.coalesceMs ?? DEFAULT_COALESCE_MS,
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
				session.record.sessionId = msg.sessionId || session.record.sessionId;
				if (msg.sessionFile) session.record.sessionFile = msg.sessionFile;
				session.record.leafId = msg.leafId ?? session.record.leafId;
				if (msg.provider) session.record.provider = msg.provider;
				if (msg.model) session.record.model = msg.model;
				if (msg.thinking) session.record.thinking = msg.thinking;
				if (msg.contextUsage !== undefined) session.contextUsage = msg.contextUsage ?? undefined;
				if (msg.sessionModes !== undefined) session.sessionModes = msg.sessionModes;
				if (msg.availableCommands !== undefined) session.availableCommands = msg.availableCommands;
				session.record.runState = "idle";
				session.record.updatedAt = Date.now();
				this.#bySessionId.set(session.record.sessionId, session);
				worker.resolveReady();
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
				return;
			}
			case "init_error": {
				clearTimeout(readyTimer);
				worker.rejectReady(new NodeError("io", msg.message));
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
			case "status": {
				const prev = session.record.runState;
				const next = msg.runState as AgentRunState;
				session.record.runState = next;
				session.record.leafId = msg.leafId;
				if (msg.sessionId) {
					session.record.sessionId = msg.sessionId;
					this.#bySessionId.set(msg.sessionId, session);
				}
				if (msg.sessionFile) session.record.sessionFile = msg.sessionFile;
				if (msg.provider) session.record.provider = msg.provider;
				if (msg.model) session.record.model = msg.model;
				if (msg.thinking) session.record.thinking = msg.thinking;
				if (msg.contextUsage !== undefined) session.contextUsage = msg.contextUsage ?? undefined;
				if (msg.sessionModes !== undefined) session.sessionModes = msg.sessionModes;
				if (msg.availableCommands !== undefined) session.availableCommands = msg.availableCommands;
				session.record.updatedAt = Date.now();
				if (next === "idle") {
					worker.lastIdleAt = Date.now();
					if (prev === "running" || prev === "waiting_input" || prev === "waiting_approval") {
						this.#options.onRunSettled?.(session.record.cwd, session.record.sessionId);
					}
					this.#checkDrainWaiters();
				}
				this.#saveCatalog();
				this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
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
					if (msg.data) {
						if (typeof msg.data.sessionId === "string") {
							session.record.sessionId = msg.data.sessionId;
							this.#bySessionId.set(msg.data.sessionId, session);
						}
						if (typeof msg.data.sessionFile === "string") session.record.sessionFile = msg.data.sessionFile;
						if (typeof msg.data.leafId === "string" || msg.data.leafId === null) session.record.leafId = msg.data.leafId;
						if (typeof msg.data.provider === "string") session.record.provider = msg.data.provider;
						if (typeof msg.data.model === "string") session.record.model = msg.data.model;
						if (typeof msg.data.thinking === "string") session.record.thinking = msg.data.thinking;
						this.#saveCatalog();
					}
					pending.resolve({ command: pending.command, ...(msg.data ? { data: msg.data } : {}) });
				} else {
					pending.reject(new NodeError(msg.code ?? "io", msg.message ?? "agent command failed"));
				}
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
				return;
			}
			case "hibernating": {
				worker.hibernating = true;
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
		worker.rejectReady(new NodeError("exited", `agent host exited before ready (code=${code}, signal=${signal})`));

		if (session.worker !== worker) return;
		session.worker = undefined;

		if (worker.deleting) {
			this.#drainHydrationQueue();
			return;
		}

		if (worker.hibernating) {
			session.record.runState = "hibernated";
			session.record.updatedAt = Date.now();
			session.pendingRequests.clear();
			if (session.sessionModes && session.sessionModes.length > 0) session.sessionModes = [];
			this.#saveCatalog();
			this.#options.broadcast({ type: "agent.status", agent: this.#info(session) });
			this.#options.onChanged?.();
			this.#drainHydrationQueue();
			return;
		}

		// Unexpected crash (SIGKILL / OOM / fatal error) or explicit stop: RFC-004 §3.3.1 `host_exit`
		const lostRun =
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
		params: { cwd: string; name?: string; provider?: string; model?: string; thinking?: string },
	): Promise<AgentInfo> {
		if (this.#sessions.size >= this.maxCatalogAgents) {
			throw new NodeError("limit", `at most ${this.maxCatalogAgents} catalog agents`);
		}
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

		const agentId = newId();
		const sessionId = `sess_${randomBytes(12).toString("hex")}`;
		const now = Date.now();
		const record: CatalogAgentRecord = {
			agentId,
			sessionId,
			rootSessionId: sessionId,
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
			createdAt: now,
			updatedAt: now,
			runState: "hibernated",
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
		this.#bySessionId.set(sessionId, session);
		this.#saveCatalog();

		try {
			await this.#ensureHydrated(session);
		} catch (error) {
			if (error instanceof NodeError && error.code === "busy_queued") {
				// Keep catalog record in `queued` state and rethrow `busy_queued` so caller knows it is FIFO-queued.
				this.#options.broadcast({ type: "agent.created", agent: this.#info(session) }, peer);
				this.#options.relayBridge?.onCatalogChanged?.();
				throw error;
			}
			this.#sessions.delete(agentId);
			this.#bySessionId.delete(sessionId);
			this.#saveCatalog();
			throw error;
		}

		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.created", agent: info }, peer);
		if (peer && !peer.closed) {
			setImmediate(() => {
				if (!peer.closed) peer.send({ type: "agent.created", agent: this.#info(session) });
			});
		}
		this.#options.relayBridge?.onCatalogChanged?.();
		return info;
	}

	#requireAgent(agentId: string): ManagedSession {
		const session = this.#sessions.get(agentId);
		if (!session) throw new NodeError("not_found", `no agent ${agentId}`);
		return session;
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
		this.#options.onSessionWake?.(session.record.cwd, session.record.sessionId);
		await this.#ensureHydrated(session);
		const worker = session.worker;
		if (!worker) throw new NodeError("exited", `agent ${agentId} worker is not running`);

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
		return info;
	}

	async archive(params: { agentId: string; archived: boolean; pinned?: boolean }): Promise<AgentInfo> {
		const session = this.#requireAgent(params.agentId);
		session.record.archived = params.archived;
		if (params.pinned !== undefined) session.record.pinned = params.pinned;
		session.record.updatedAt = Date.now();
		if (params.archived && session.worker) {
			await this.#evictWorker(session);
		}
		this.#saveCatalog();
		this.#options.relayBridge?.onSessionArchived?.(session.record.sessionId, session.record.archived, session.record.pinned);
		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		return info;
	}

	/**
	 * Header-verified `agent.resume({ sessionId })` (RFC-004 §3.3.2):
	 * Resolves `sessionId` strictly from the node's local index/sessions dir, verifies the `.jsonl` file
	 * exists and its header `id === sessionId` (throwing `origin_unavailable` otherwise so `SessionManager.open`
	 * never creates a blank file), then unarchives and hydrates the worker.
	 */
	async resume(sessionId: string): Promise<AgentInfo> {
		let session = this.#bySessionId.get(sessionId);
		let sessionFile = session?.record.sessionFile;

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
			const cwd = header.cwd && existsSync(header.cwd) ? header.cwd : this.#options.paths.home;
			let realCwd = cwd;
			try {
				realCwd = realpathSync(cwd);
			} catch {
				/* keep */
			}
			const agentId = newId();
			const now = Date.now();
			const record: CatalogAgentRecord = {
				agentId,
				sessionId,
				rootSessionId: sessionId,
				cwd,
				realCwd,
				archived: false,
				pinned: false,
				generation: 0,
				leafId: null,
				sessionFile,
				createdAt: now,
				updatedAt: now,
				runState: "hibernated",
			};
			session = {
				record,
				placed: this.#options.place(realCwd),
				pendingRequests: new Map(),
				attachments: new Set(),
				eventSeq: 0,
				servicePids: new Set(),
			};
			this.#sessions.set(agentId, session);
			this.#bySessionId.set(sessionId, session);
		} else {
			session.record.sessionFile = sessionFile;
			session.record.archived = false;
			session.record.updatedAt = Date.now();
		}

		this.#saveCatalog();
		await this.#ensureHydrated(session);
		const info = this.#info(session);
		this.#options.broadcast({ type: "agent.status", agent: info });
		this.#options.relayBridge?.onCatalogChanged?.();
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

		// Kill live workers & services for any session in the lineage
		for (const sid of targetSessionIds) {
			const session = this.#bySessionId.get(sid);
			if (!session) continue;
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
			this.#sessions.delete(session.record.agentId);
			this.#bySessionId.delete(sid);
			this.#options.broadcast({ type: "agent.removed", agentId: session.record.agentId });
			this.#options.relayBridge?.onSessionDeleted?.(sid);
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
		if (!session.worker) return;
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
			if (s.record.runState === "running" || s.record.runState === "waiting_input" || s.record.runState === "waiting_approval") {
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
		const workers: Promise<void>[] = [];
		for (const session of this.#sessions.values()) {
			if (session.worker) {
				workers.push(this.#evictWorker(session));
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
		const dir = this.#options.paths.agentSessions;
		if (!existsSync(dir)) return [];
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
		walk(dir);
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
