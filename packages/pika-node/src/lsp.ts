/**
 * Per-node LSP lifecycle manager, serialized `docLane`, admission-strict `lsp.request`,
 * unique-event `8 MiB` `diagPool`, direct detached spawn + `fd 3` `lsp-watchdog.mjs`,
 * group-RSS memory watchdog, and host/managed server routing (RFC-011 §4.1.1–§4.1.5).
 */
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { open as fsOpen, readFile as fsReadFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	LSP_LIMITS,
	type LspCatalogEntry,
	type LspChangeResult,
	type LspConfigSetResult,
	type LspInstallCancelResult,
	type LspInstallResult,
	type LspOpenResult,
	type LspRange,
	type LspReadTargetResult,
	type LspRequestReply,
	type LspRequestType,
	type LspRestartResult,
	type LspRootTrustStatus,
	type LspSaveResult,
	type LspServerStatus,
	type LspStatusResult,
	type LspTrustRootResult,
	type LspUninstallResult,
	type NodeEvent,
	parseNodeMessage,
	type Request,
	type Requests,
	utf8Length,
} from "@pika/protocol/protocol";

type LspDiagnosticsEvent = Extract<NodeEvent, { type: "lsp.diagnostics" }>;
type LspDocStateEvent = Extract<NodeEvent, { type: "lsp.doc_state" }>;
type LspStateEvent = Extract<NodeEvent, { type: "lsp.state" }>;
type LspRequestMessage = Extract<Request, { type: LspRequestType }>;
import { inside } from "./checkouts.ts";
import type { Peer } from "./daemon.ts";
import { redactSecrets } from "./diagnostics.ts";
import { NodeError } from "./errors.ts";
import {
	assertAllowedLspRoot,
	buildSanitizedLspEnv,
	discoverHostReadableRoots,
	findLspSpecById,
	findLspSpecByLanguage,
	isAllowedLspRoot,
	LSP_CATALOG,
	type LspServerSpec,
	resolveLspProjectRoot,
	resolveTrustedHostBinary,
} from "./lsp-catalog.ts";
import {
	applyIncrementalChangesUtf16,
	computeLineStarts,
	copyFlatUtf16,
	decodeUtf8TextStrict,
	encodeLspFrame,
	groupAliveNonZombie,
	isSingleLineIdentChange,
	lineBoundsUtf16,
	LspFrameParser,
	normalizeDiskTextForLsp,
	projectRange4,
	sampleProcessGroupRssBytes,
	sanitizeOptionalLabel,
	sanitizeTriggerChars,
	sha256Hex,
	terminateProcessGroup,
	truncateUtf8,
} from "./lsp-framing.ts";
import {
	normalizeRawDiagnostics,
	type OutboundUriPolicy,
	packDiagnosticsEvent,
	projectCodeActionResult,
	projectCompletionResolveResult,
	projectCompletionResult,
	projectHoverResult,
	projectLocationsResult,
	projectSignatureHelpResult,
} from "./lsp-projection.ts";
import { type MemoryBudget, memoryFloorBytes } from "./memory.ts";
import { type Paths, writeAtomic } from "./paths.ts";
import {
	assertAllowedNodePath,
	type Config,
	effectiveLspConfig,
	isDeniedNodePath,
	type NodeLspConfig,
	type NodeLspTrustedRoot,
	type PathPolicyOptions,
	resolveRealPathForPolicy,
} from "./store.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

const MAX_OPEN_DOCS = 128;
const MAX_DOCS_PER_PEER = 32;
const MAX_BINDINGS_PER_PEER = 64;
const MAX_SUBSCRIBERS_GLOBAL = 512;
const MAX_LOCAL_SOCKETS = 16;
const MAX_QUEUED_CHANGES_PER_BINDING = 4;
const MAX_TEXT_UTF16_BYTES = 64 * MiB;
const MAX_SERIALIZATION_BYTES = 16 * MiB;
const MAX_INFLIGHT_REQUEST_BODY_BYTES = 4 * MiB;
const MAX_STDIN_QUEUE_BYTES = 4 * MiB;
const MAX_INFLIGHT_REQUESTS_PER_SERVER = 16;
const MAX_DIAG_POOL_BYTES = 8 * MiB;
const MAX_DIAG_EVENTS_PER_SEC = 8;
const MAX_DIAG_BYTES_PER_SEC = 1 * MiB;
const DIAG_DEFER_PEER_BUFFERED_BYTES = 512 * KiB;
const MAX_RESOLVE_STASH_SLOTS = 2;
const MAX_RESOLVE_STASH_ITEMS_PER_BINDING = 400;
const MAX_RESOLVE_STASH_BYTES_PER_BINDING = 512 * KiB;
const MAX_RESOLVE_STASH_GLOBAL_BYTES = 16 * MiB;
const MAX_READ_TARGET_QUEUE = 4;
const MAX_READ_TARGET_SCAN_BYTES = 16 * MiB;
const MAX_STDERR_TAIL_BYTES = 8 * KiB;
const MAX_PROGRESS_TOKENS = 128;
const PROGRESS_TOKEN_MAX_AGE_MS = 180_000;
const PROGRESS_TOKEN_ACTIVE_WINDOW_MS = 60_000;
const CRASH_WINDOW_MS = 5 * 60_000;
const RECYCLE_WINDOW_MS = 15 * 60_000;
const MAX_CRASHES_IN_WINDOW = 3;
const MAX_RECYCLES_IN_WINDOW = 3;
const MIN_SPAWN_RESERVE_BYTES = 512 * MiB;
const SPAWN_HEADROOM_BYTES = 256 * MiB;
const SUPPORTED_METHODS: readonly string[] = [
	"hover",
	"definition",
	"typeDefinition",
	"references",
	"completion",
	"completionResolve",
	"signatureHelp",
	"codeAction",
];
const FULL_RANGE: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

export interface LspProcessLease {
	leaseId: string;
	leaseFilePath?: string;
	/** Non-locking synchronous release (must NEVER acquire `serverLocks`!). */
	release(): void;
	/** Optional atomic metadata update (e.g. pgid / watchdogPid) before handing off to watchdog. */
	updateMeta?(patch: Record<string, unknown>): void;
}

export interface ManagedServerResolution {
	entryPath: string;
	args: string[];
	version: string;
	sdkVersion?: string;
	updateAvailable?: boolean;
	generationId: string;
	stdlibRoots: string[];
	envExtra?: Record<string, string>;
}

export interface LspInstallerBridge {
	readonly ready: Promise<void>;
	isProvisioningSupported(): boolean;
	resolveManagedServer(serverId: string): ManagedServerResolution | undefined;
	getInstalledVersion(serverId: string): string | undefined;
	acquireProcessLease?(target: {
		serverId: string;
		targetKind: "generation" | "stage";
		targetDirName: string;
	}): Promise<LspProcessLease>;
	acquireReadLease?(canonicalPath: string): { generationId?: string; release(): void } | undefined;
	getReadableManagedRoots?(): Array<{ root: string; generationId: string }>;
	install?(peer: Peer, serverId: string): Promise<LspInstallResult>;
	installCancel?(peer: Peer, serverId: string): Promise<LspInstallCancelResult>;
	uninstall?(peer: Peer, serverId: string, forceClearQuarantine?: boolean): Promise<LspUninstallResult>;
	cancelActiveInstallForMemoryPressure?(): Promise<boolean>;
	dispose?(): Promise<void>;
}

export interface HostBinaryResolution {
	command: string;
	args: string[];
	readableRoots?: string[];
}

export interface LspManagerOptions {
	paths: Paths;
	config: () => Config;
	saveConfig: (config: Config) => void;
	rawWorkspaceRoots: () => Promise<ReadonlySet<string>> | ReadonlySet<string>;
	memoryBudget: MemoryBudget;
	isPeerRegistered: (peer: Peer) => boolean;
	effectiveProducerBudget: (peer?: Peer) => number;
	hasLiveAgents?: () => boolean;
	hasQueuedAgents?: () => boolean;
	notifyMemoryReclaimed?: () => void;
	userHome?: string;
	log: (line: string) => void;
	installer?: LspInstallerBridge;
	/** Test / injection hooks */
	hostBinaryResolver?: (spec: LspServerSpec, projectRoot?: string) => HostBinaryResolution | undefined;
	watchdogScriptSource?: string;
	watchdogSpawnOverride?: (args: string[], options: SpawnOptions) => ChildProcess | undefined;
	sampleGroupRss?: (pgids: ReadonlySet<number>) => Promise<Map<number, number>>;
	now?: () => number;
	initializeTimeoutMs?: number;
	requestTimeoutMs?: number;
	cancelTimeoutMs?: number;
	initialLoadGraceMs?: number;
	unserviceableMaxMs?: number;
	stdinDrainTimeoutMs?: number;
	closeStdinTimeoutMs?: number;
	recheckCooldownMs?: number;
	watchdogIntervalMs?: number;
	maintenanceIntervalMs?: number;
	progressThrottleMs?: number;
	frameIdleTimeoutMs?: number;
	frameMaxDurationMs?: number;
	memoryEvictionCooldownBaseMs?: number;
	postReadyReserveCapMs?: number;
}

type SubscriberKey = `${number}:${string}`;

interface SubscriberState {
	peer: Peer;
	peerId: number;
	bindingId: string;
	rawFilePath: string;
	subIncarnation: number;
	docVersion: number;
	ackHash: string;
	visible: boolean;
	lastActiveAt: number;
	pendingDiagId?: number;
}

interface RecentEditMeta {
	serverDocVersion: number;
	authorKey: SubscriberKey;
	ranges: LspRange[];
	textLen: number;
	singleLineIdentOnly: boolean;
}

interface OpenDocState {
	docKey: string;
	serverKey: string;
	canonicalFilePath: string;
	uri: string;
	languageId: string;
	docInstanceId: number;
	openedInChild: boolean;
	subscribers: Map<SubscriberKey, SubscriberState>;
	ownerKey: SubscriberKey | null;
	docEpoch: number;
	serverDocVersion: number;
	lastText: string;
	lastTextUtf16Bytes: number;
	lastHash: string;
	recentEdits: RecentEditMeta[];
	dispatchPendingCount: number;
	cachedDiagId?: number;
	diagnosticsEvicted: boolean;
	lastRecheckAt: number;
	lastDiagPubSeq: number;
}

interface PeerBinding {
	peer: Peer;
	peerId: number;
	bindingId: string;
	subKey: SubscriberKey;
	serverKey: string;
	docKey: string;
	rawFilePath: string;
	canonicalFilePath: string;
	projectRoot: string;
	serverId: string;
	watchedSymlinkPaths: Set<string>;
	queuedChanges: number;
}

interface DiagPoolEntry {
	eventId: number;
	docKey: string;
	serverKey: string;
	diagPubSeq: number;
	event: LspDiagnosticsEvent;
	bytes: number;
	inCache: boolean;
	pendingSubscribers: Set<SubscriberKey>;
	lastTouchedAt: number;
}

interface PeerDiagThrottleState {
	sentTimestamps: Array<{ at: number; bytes: number }>;
	flushTimer?: NodeJS.Timeout;
}

interface RequestDocSnapshot {
	serverGen: number;
	docInstanceId: number;
	subIncarnation: number;
	docEpoch: number;
	startOwnerKey: SubscriberKey | null;
	docVersion: number;
	ackHash: string;
	serverDocVersion: number;
	cursorLine: number;
	cursorChar: number;
	cursorPrefix: string;
	cursorLineSliceStart: number;
	cursorLineSlice: string;
	lineCount: number;
}

interface ResolveStashItem {
	token: string;
	rawItem: Record<string, unknown>;
	bytes: number;
	stamp: {
		serverGen: number;
		docInstanceId: number;
		subIncarnation: number;
		docEpoch: number;
		serverDocVersion: number;
		startOwnerKey: SubscriberKey | null;
		cursorLine: number;
		identStartChar: number;
	};
}

interface ResolveStashSlot {
	items: Map<string, ResolveStashItem>;
	bytes: number;
	createdAt: number;
}

interface PendingLspRpc {
	jsonRpcId: number;
	peer: Peer;
	peerId: number;
	clientRequestId: string;
	method: string;
	startedAt: number;
	bodyBytes: number;
	timer: NodeJS.Timeout;
	cancelTimer?: NodeJS.Timeout;
	cancelled: boolean;
	settled: boolean;
	resolve: (result: { ok: true; value: unknown } | { ok: false; reason: string }) => void;
}

type ServerTeardownKind = "crash" | "recycle" | "restart" | "memory_pressured" | "idle_stop" | "disabled" | "dispose";

interface ServerHistory {
	crashTimestamps: number[];
	stickyCrashed: boolean;
	nextAllowedSpawnAt: number;
	recycleTimestamps: number[];
	memoryEvictionCount: number;
	memoryCooldownUntil: number;
	lastObservedGroupRssBytes: number;
}

interface ServerInstance {
	serverKey: string;
	serverId: string;
	spec: LspServerSpec;
	projectRoot: string;
	generation: number;
	state: string;
	source: "host" | "managed";
	version?: string;
	sdkVersion?: string;
	updateAvailable?: boolean;
	generationId?: string;
	child?: ChildProcess;
	pgid?: number;
	watchdog?: ChildProcess;
	watchdogPipe?: Writable;
	watchdogExitPromise?: Promise<number | null>;
	watchdogExited: boolean;
	lease?: LspProcessLease;
	parser?: LspFrameParser;
	syncKind: 1 | 2;
	saveSupported: boolean;
	saveIncludeText: boolean;
	completionTriggerCharacters?: string[];
	signatureTriggerCharacters?: string[];
	nextJsonRpcId: number;
	discardedUpToReqId: number;
	inFlightRequests: Map<number, PendingLspRpc>;
	pendingInit?: {
		jsonRpcId: number;
		timer: NodeJS.Timeout;
		resolve: () => void;
		reject: (err: Error) => void;
	};
	initPromise?: Promise<void>;
	docVersions: Map<string, number>;
	openDocs: Map<string, OpenDocState>;
	progressTokens: Map<string, { startedAt: number; lastReportAt: number }>;
	lastProgressBroadcastAt: number;
	pendingProgressTimer?: NodeJS.Timeout;
	latestProgress?: { phase: string; bytesDone?: number; bytesTotal?: number };
	startedAt: number;
	readyAt?: number;
	lastActivityAt: number;
	lastNonProgressStdoutAt: number;
	unserviceableSince: number | null;
	consecutiveHealthFailures: number;
	lastHealthFailureAt: number;
	otherStdinQueuedBytes: number;
	stderrChunks: Buffer[];
	stderrBytes: number;
	readableTargetRoots: string[];
	lastObservedGroupRssBytes: number;
	reserveRelease?: () => void;
	postReadyReserveTimer?: NodeJS.Timeout;
	tearingDown: boolean;
	physicallyDead: boolean;
	cleanupPromise?: Promise<void>;
	stuckForProbe: boolean;
	pendingSpawnReleased: boolean;
}

interface ReadTargetJob {
	peer: Peer;
	params: Requests["lsp.read_target"];
	resolve: (val: LspReadTargetResult) => void;
	reject: (err: unknown) => void;
}

function defaultWatchdogSource(): string {
	return readFileSync(new URL("./lsp-watchdog.mjs", import.meta.url), "utf8");
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Collects every symlink hop and symlinked directory prefix traversed while resolving `rawFilePath`. */
function collectWatchedSymlinkPaths(rawFilePath: string): { canonicalPath: string; watchedPaths: Set<string> } {
	const abs = resolve(rawFilePath);
	const watched = new Set<string>([abs]);

	// Walk every directory prefix of `abs` to catch ancestor symlinked directories.
	const parts = abs.split("/").filter((p) => p.length > 0);
	let prefix = "";
	for (const part of parts) {
		prefix += `/${part}`;
		watched.add(prefix);
		let hopCursor = prefix;
		for (let hops = 0; hops < 40; hops++) {
			try {
				const lst = lstatSync(hopCursor);
				if (!lst.isSymbolicLink()) break;
				watched.add(hopCursor);
				const linkTarget = readlinkSync(hopCursor);
				const next = resolve(dirname(hopCursor), linkTarget);
				watched.add(next);
				hopCursor = next;
			} catch {
				break;
			}
		}
	}

	const canonicalPath = resolveRealPathForPolicy(abs);
	watched.add(canonicalPath);
	return { canonicalPath, watchedPaths: watched };
}

function extractCursorPrefix(lineSlice: string, cursorInSlice: number): string {
	let start = Math.max(0, Math.min(lineSlice.length, cursorInSlice));
	while (start > 0) {
		const ch = lineSlice.charCodeAt(start - 1);
		const isIdent =
			(ch >= 65 && ch <= 90) ||
			(ch >= 97 && ch <= 122) ||
			(ch >= 48 && ch <= 57) ||
			ch === 95 ||
			ch === 36;
		if (!isIdent) break;
		start--;
	}
	const rawStart = Math.max(start, cursorInSlice - 256);
	return copyFlatUtf16(lineSlice, rawStart, cursorInSlice);
}

export class LspManager {
	#options: LspManagerOptions;
	#policy: PathPolicyOptions;
	#watchdogSource: string;
	#watchdogSha256: string;
	#watchdogPath: string;
	#emptyCwd: string;
	#installer?: LspInstallerBridge;

	#disposed = false;
	#nextPeerId = 1;
	#peerIds = new Map<Peer, number>();
	#interactedPeers = new Set<Peer>();
	#interactedLocalSockets = new Set<Peer>();
	#peerBindings = new Map<Peer, Map<string, PeerBinding>>();
	#aliasPathIndex = new Map<string, Set<SubscriberKey>>();
	#inFlightOpens = new Map<SubscriberKey, { cancelled: boolean; hasRealpath: boolean }>();

	#servers = new Map<string, ServerInstance>();
	#tearingDownServers = new Set<ServerInstance>();
	#stuckServers = new Set<ServerInstance>();
	#serverHistory = new Map<string, ServerHistory>();
	#docLanes = new Map<string, Promise<unknown>>();
	#gitTopCache = new Map<string, { at: number; top: string | undefined }>();
	#trustedRootLru = new Map<string, number>();

	#nextServerGen = 0;
	#nextDocInstanceId = 0;
	#nextSubIncarnation = 0;
	#nextDiagEventId = 0;
	#pendingSpawns = 0;
	#pendingSpawnServerIds = new Map<string, number>();
	#queuedAgentCooldownUntil = 0;

	// Combined committed + pending admission counters (RFC-011 §4.1.3)
	#committedOpenDocs = 0;
	#pendingOpenSlots = 0;
	#committedSubscribers = 0;
	#pendingSubscribers = 0;
	#committedTextUtf16Bytes = 0;
	#pendingTextUtf16Bytes = 0;
	#pendingSerializationBytes = 0;
	#inFlightRequestBodyBytes = 0;

	// Unique-event diagnostics pool (`<= 8 MiB`) + per-peer throttler
	#diagPool = new Map<number, DiagPoolEntry>();
	#diagPoolBytes = 0;
	#peerDiagThrottle = new Map<Peer, PeerDiagThrottleState>();

	// 2-slot completionResolve stash per `(peer, bindingId)`, global LRU `<= 16 MiB`
	#resolveStashByBinding = new Map<SubscriberKey, ResolveStashSlot[]>();
	#resolveTokenIndex = new Map<string, { subKey: SubscriberKey; slot: ResolveStashSlot; item: ResolveStashItem }>();
	#resolveStashGlobalBytes = 0;

	// Globally serialized `lsp.read_target` queue (`1` in flight, queue `4`)
	#readTargetActive = false;
	#readTargetQueue: ReadTargetJob[] = [];

	// Timers
	#watchdogTimer: NodeJS.Timeout;
	#maintenanceTimer: NodeJS.Timeout;

	constructor(options: LspManagerOptions) {
		this.#options = options;
		this.#installer = options.installer;
		this.#policy = {
			nodeHome: options.paths.home,
			uploadsDir: options.paths.uploads,
			userHome: options.userHome,
		};

		// Boot-snapshot watchdog bytes and stage atomically into `$PIKA_NODE_HOME/tools/lsp/`.
		this.#watchdogSource = options.watchdogScriptSource ?? defaultWatchdogSource();
		this.#watchdogSha256 = sha256Hex(this.#watchdogSource);
		const hash8 = this.#watchdogSha256.slice(0, 8);
		this.#watchdogPath = join(options.paths.toolsLspDir, `.watchdog-${hash8}.mjs`);
		this.#emptyCwd = join(options.paths.toolsLspDir, ".empty-cwd");
		this.#ensureWatchdogAndEmptyCwd();

		this.#watchdogTimer = setInterval(() => {
			void this.#runMemoryWatchdog();
		}, options.watchdogIntervalMs ?? 10_000);
		this.#watchdogTimer.unref?.();

		this.#maintenanceTimer = setInterval(() => {
			void this.#runMaintenance();
		}, options.maintenanceIntervalMs ?? 60_000);
		this.#maintenanceTimer.unref?.();
	}

	/** Optional Step 2 installer attachment (used when Daemon constructs LspInstaller alongside LspManager). */
	setInstaller(installer: LspInstallerBridge): void {
		this.#installer = installer;
	}

	/** Exposes current staged watchdog path and SHA-256 for Step 2 installer reuse and tests. */
	get watchdogInfo(): { path: string; sha256: string; emptyCwd: string } {
		this.#ensureWatchdogAndEmptyCwd();
		return { path: this.#watchdogPath, sha256: this.#watchdogSha256, emptyCwd: this.#emptyCwd };
	}

	/** Diagnostic snapshot of combined committed + pending counters (for tests and inspection). */
	stats(): {
		committedOpenDocs: number;
		pendingOpenSlots: number;
		committedSubscribers: number;
		pendingSubscribers: number;
		committedTextUtf16Bytes: number;
		pendingTextUtf16Bytes: number;
		pendingSerializationBytes: number;
		inFlightRequestBodyBytes: number;
		diagPoolBytes: number;
		diagPoolSize: number;
		activeServers: number;
		stuckServers: number;
		pendingSpawns: number;
	} {
		return {
			committedOpenDocs: this.#committedOpenDocs,
			pendingOpenSlots: this.#pendingOpenSlots,
			committedSubscribers: this.#committedSubscribers,
			pendingSubscribers: this.#pendingSubscribers,
			committedTextUtf16Bytes: this.#committedTextUtf16Bytes,
			pendingTextUtf16Bytes: this.#pendingTextUtf16Bytes,
			pendingSerializationBytes: this.#pendingSerializationBytes,
			inFlightRequestBodyBytes: this.#inFlightRequestBodyBytes,
			diagPoolBytes: this.#diagPoolBytes,
			diagPoolSize: this.#diagPool.size,
			activeServers: this.#servers.size,
			stuckServers: this.#stuckServers.size,
			pendingSpawns: this.#pendingSpawns,
		};
	}

	/** Secret-redacted `<= 8 KiB` stderr tails for `node.diagnostics` (`admin` + `includeLogs`). */
	stderrTails(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const server of this.#servers.values()) {
			if (server.stderrBytes === 0) continue;
			const text = Buffer.concat(server.stderrChunks, server.stderrBytes).toString("utf8");
			const redacted = redactSecrets(text).trim();
			if (redacted.length > 0) {
				const key = `lsp:${server.serverId}:${sha256Hex(server.projectRoot).slice(0, 8)}`;
				out[key] = redacted;
			}
		}
		return out;
	}

	#now(): number {
		return this.#options.now ? this.#options.now() : Date.now();
	}

	#ensureWatchdogAndEmptyCwd(): void {
		mkdirSync(this.#options.paths.toolsLspDir, { recursive: true, mode: 0o700 });
		mkdirSync(this.#emptyCwd, { recursive: true, mode: 0o700 });
		try {
			chmodSync(this.#options.paths.toolsLspDir, 0o700);
			chmodSync(this.#emptyCwd, 0o700);
		} catch {
			// Ignore chmod failures on non-POSIX filesystems.
		}
		let valid = false;
		if (existsSync(this.#watchdogPath)) {
			try {
				const existing = readFileSync(this.#watchdogPath, "utf8");
				if (sha256Hex(existing) === this.#watchdogSha256) valid = true;
			} catch {
				valid = false;
			}
		}
		if (!valid) {
			writeAtomic(this.#watchdogPath, this.#watchdogSource, 0o600);
		}
	}

	#ensurePeerRegistered(peer: Peer): number {
		if (!this.#options.isPeerRegistered(peer) || peer.closed) {
			throw new NodeError("unsupported", "lsp requires a registered peer");
		}
		if (peer.clientFingerprint === "local-socket-admin" && !this.#interactedLocalSockets.has(peer)) {
			if (this.#interactedLocalSockets.size >= MAX_LOCAL_SOCKETS) {
				throw new NodeError("limit", `at most ${MAX_LOCAL_SOCKETS} concurrent local LSP sockets`);
			}
			this.#interactedLocalSockets.add(peer);
		}
		this.#interactedPeers.add(peer);
		let pid = this.#peerIds.get(peer);
		if (pid === undefined) {
			pid = this.#nextPeerId++;
			if (this.#nextPeerId > 2_147_483_647) this.#nextPeerId = 1;
			this.#peerIds.set(peer, pid);
		}
		return pid;
	}

	#assertAdminLive(peer: Peer, operation: string): void {
		if (!this.#options.isPeerRegistered(peer) || peer.closed) {
			throw new NodeError("unsupported", `${operation} requires a live registered peer`);
		}
	}

	#subKey(peerId: number, bindingId: string): SubscriberKey {
		return `${peerId}:${bindingId}`;
	}

	/** Sends a validated `NodeEvent` to `peer`, asserting `parseNodeMessage` before `peer.send()`. */
	#sendValidatedEvent(peer: Peer, event: NodeEvent): void {
		if (peer.closed || !this.#options.isPeerRegistered(peer)) return;
		const checked = parseNodeMessage(event);
		if (!checked.ok) {
			this.#options.log(`lsp: refused to send invalid ${event.type} event (${checked.reason})`);
			return;
		}
		peer.send(event);
	}

	#broadcastLspState(event: LspStateEvent): void {
		const checked = parseNodeMessage(event);
		if (!checked.ok) {
			this.#options.log(`lsp: refused to broadcast invalid lsp.state event (${checked.reason})`);
			return;
		}
		for (const peer of this.#interactedPeers) {
			if (!peer.closed && this.#options.isPeerRegistered(peer)) {
				peer.send(event);
			}
		}
	}

	#historyFor(serverKey: string): ServerHistory {
		let h = this.#serverHistory.get(serverKey);
		if (!h) {
			h = {
				crashTimestamps: [],
				stickyCrashed: false,
				nextAllowedSpawnAt: 0,
				recycleTimestamps: [],
				memoryEvictionCount: 0,
				memoryCooldownUntil: 0,
				lastObservedGroupRssBytes: 0,
			};
			this.#serverHistory.set(serverKey, h);
		}
		return h;
	}

	#serverStatus(server: ServerInstance): LspServerStatus {
		return {
			serverId: server.serverId,
			projectRoot: server.projectRoot,
			state: server.state,
			source: server.source,
			...(server.version ? { version: server.version } : {}),
			...(server.sdkVersion ? { sdkVersion: server.sdkVersion } : {}),
			...(server.updateAvailable ? { updateAvailable: true } : {}),
			openDocs: server.openDocs.size,
			...(server.pgid ? { pid: server.pgid } : {}),
			...(server.completionTriggerCharacters ? { completionTriggerCharacters: server.completionTriggerCharacters } : {}),
			...(server.signatureTriggerCharacters ? { signatureTriggerCharacters: server.signatureTriggerCharacters } : {}),
		};
	}

	async #resolveHostBinary(spec: LspServerSpec, projectRoot?: string): Promise<HostBinaryResolution | undefined> {
		if (this.#options.hostBinaryResolver) {
			return this.#options.hostBinaryResolver(spec, projectRoot);
		}
		const rawRoots = await this.#options.rawWorkspaceRoots();
		const bin = resolveTrustedHostBinary(spec.hostBinaries, {
			projectRoot,
			rawWorkspaceRoots: rawRoots,
			userHome: this.#options.userHome,
		});
		if (!bin) return undefined;
		return {
			command: bin,
			args: [...spec.hostArgs],
			readableRoots: discoverHostReadableRoots(spec.serverId, bin, this.#policy),
		};
	}

	async #buildCatalogEntries(projectRoot?: string): Promise<LspCatalogEntry[]> {
		const provisioningSupported = this.#installer?.isProvisioningSupported() ?? false;
		const entries: LspCatalogEntry[] = [];
		for (const spec of LSP_CATALOG) {
			const installedVersion = this.#installer?.getInstalledVersion(spec.serverId);
			const hostDetected = Boolean(await this.#resolveHostBinary(spec, projectRoot));
			entries.push({
				serverId: spec.serverId,
				displayName: spec.displayName,
				languageIds: [...spec.languageIds],
				pinnedVersion: spec.pinnedVersion,
				trustRequired: spec.trustRequired,
				installSupported: provisioningSupported && spec.installSupported,
				...(installedVersion ? { installedVersion: sanitizeOptionalLabel(installedVersion, 64) } : {}),
				hostDetected,
			});
		}
		return entries;
	}

	#isRootTrusted(projectRoot: string, serverId: string, trustedRoots: readonly NodeLspTrustedRoot[]): boolean {
		const entry = trustedRoots.find((t) => t.projectRoot === projectRoot && t.serverId === serverId);
		if (!entry) return false;
		if (entry.rootDev !== undefined || entry.rootIno !== undefined) {
			try {
				const st = statSync(projectRoot, { bigint: true });
				if (entry.rootDev !== undefined && String(st.dev) !== entry.rootDev) return false;
				if (entry.rootIno !== undefined && String(st.ino) !== entry.rootIno) return false;
				if (
					process.platform === "darwin" &&
					entry.rootBirthtimeMs !== undefined &&
					Math.abs(Number(st.birthtimeMs) - entry.rootBirthtimeMs) > 1
				) {
					return false;
				}
			} catch {
				return false;
			}
		}
		this.#trustedRootLru.set(`${projectRoot}\0${serverId}`, this.#now());
		return true;
	}

	#withDocLane<T>(docKey: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.#docLanes.get(docKey) ?? Promise.resolve();
		const run = prev.then(fn, fn);
		const tracked = run
			.then(
				() => {},
				() => {},
			)
			.finally(() => {
				if (this.#docLanes.get(docKey) === tracked) {
					this.#docLanes.delete(docKey);
				}
			});
		this.#docLanes.set(docKey, tracked);
		return run;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Peer Lifecycle, Files Write Hook, Worktree Reconciliation, & Memory Preemption

	detachPeer(peer: Peer): void {
		this.#interactedPeers.delete(peer);
		this.#interactedLocalSockets.delete(peer);
		const peerId = this.#peerIds.get(peer);
		this.#peerIds.delete(peer);

		// Cancel throttle timer
		const throttle = this.#peerDiagThrottle.get(peer);
		if (throttle?.flushTimer) clearTimeout(throttle.flushTimer);
		this.#peerDiagThrottle.delete(peer);

		// Cancel all in-flight RPCs belonging to this peer
		if (peerId !== undefined) {
			for (const server of this.#servers.values()) {
				for (const rpc of server.inFlightRequests.values()) {
					if (rpc.peerId === peerId && !rpc.settled) {
						this.#cancelInFlightRpc(server, rpc, "peer_disconnected");
					}
				}
			}
			// Cancel any in-flight `lsp.open` calls for this peer
			for (const [subKey, attempt] of this.#inFlightOpens.entries()) {
				if (subKey.startsWith(`${peerId}:`)) {
					attempt.cancelled = true;
				}
			}
		}

		// Close all peer bindings cleanly through their docLanes
		const bindings = this.#peerBindings.get(peer);
		this.#peerBindings.delete(peer);
		if (bindings) {
			for (const binding of bindings.values()) {
				this.#removeAliasIndexForBinding(binding);
				this.#clearResolveStashForBinding(binding.subKey);
				void this.#withDocLane(binding.docKey, async () => {
					await this.#removeSubscriberInLane(binding.serverKey, binding.canonicalFilePath, binding.subKey);
				});
			}
		}
	}

	onClientRevoked(fingerprint: string): void {
		for (const peer of [...this.#interactedPeers]) {
			if (peer.clientFingerprint === fingerprint) {
				this.detachPeer(peer);
			}
		}
	}

	/** Invoked by `Files.onFileWritten` after any successful `fs.write` (e.g. `DiffReviewControls` hunk revert). */
	onFileWritten(writtenPath: string): void {
		if (this.#disposed || this.#aliasPathIndex.size === 0) return;
		this.#revalidateAliasPaths(writtenPath);
	}

	/** Invoked when a worktree is being removed (`worktree.remove`). */
	async onWorktreeRemoved(worktreePath: string): Promise<void> {
		const canonical = resolveRealPathForPolicy(worktreePath);
		const matchingServers = [...this.#servers.values()].filter((s) => inside(s.projectRoot, canonical));
		await Promise.allSettled(matchingServers.map((s) => this.#stopServer(s, "idle_stop")));
		this.#pruneTrustedRoots((entry) => inside(entry.projectRoot, canonical));
	}

	/** Invoked after `Daemon.#checkoutsScanned`. */
	onCheckoutsScanned(): void {
		if (this.#disposed) return;
		void this.#checkMissingServerRoots();
	}

	/** Invoked by `AgentManager` when an agent waits on hydration memory — sets 30 s cooldown & preempts LSPs. */
	async evictForMemoryPressure(): Promise<boolean> {
		this.#queuedAgentCooldownUntil = this.#now() + 30_000;
		let freed = false;

		// Evict LSP servers in priority order: LRU openDocs===0 -> LRU non-visible -> LRU visible
		const candidates = [...this.#servers.values()].filter((s) => !s.tearingDown);
		candidates.sort((a, b) => {
			const tierA = this.#evictionTier(a);
			const tierB = this.#evictionTier(b);
			if (tierA !== tierB) return tierA - tierB;
			return a.lastActivityAt - b.lastActivityAt;
		});

		for (const server of candidates) {
			await this.#stopServer(server, "memory_pressured");
			freed = true;
			const sample = await this.#options.memoryBudget.ensureFreshSample(0, 1_000);
			this.#options.notifyMemoryReclaimed?.();
			if (sample && sample.free - this.#options.memoryBudget.reservedLspSpawnBytes >= memoryFloorBytes(sample.total)) {
				return true;
			}
		}

		// If still below floor, cancel any active Step 2 installer job.
		if (this.#installer?.cancelActiveInstallForMemoryPressure) {
			const cancelled = await this.#installer.cancelActiveInstallForMemoryPressure();
			if (cancelled) {
				freed = true;
				await this.#options.memoryBudget.ensureFreshSample(0, 1_000);
				this.#options.notifyMemoryReclaimed?.();
			}
		}
		return freed;
	}

	#evictionTier(server: ServerInstance): number {
		if (server.openDocs.size === 0) return 0;
		for (const doc of server.openDocs.values()) {
			for (const sub of doc.subscribers.values()) {
				if (sub.visible) return 2;
			}
		}
		return 1;
	}

	/** Parallel daemon shutdown settling deterministically in `<= 900 ms` (RFC-011 §4.1.4 #1). */
	async dispose(): Promise<void> {
		if (this.#disposed) return;
		this.#disposed = true;
		clearInterval(this.#watchdogTimer);
		clearInterval(this.#maintenanceTimer);

		for (const throttle of this.#peerDiagThrottle.values()) {
			if (throttle.flushTimer) clearTimeout(throttle.flushTimer);
		}
		this.#peerDiagThrottle.clear();

		// Reject queued `lsp.read_target` jobs immediately.
		for (const job of this.#readTargetQueue.splice(0)) {
			job.reject(new NodeError("exited", "daemon shutting down"));
		}

		const servers = [...this.#servers.values()];
		const stops = servers.map((s) => this.#stopServer(s, "dispose"));
		const installerDispose = this.#installer?.dispose?.() ?? Promise.resolve();
		await Promise.allSettled([...stops, installerDispose]);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Public Request & Notice Entrypoints

	async request(peer: Peer, request: LspRequestMessage): Promise<object> {
		if (this.#disposed) throw new NodeError("exited", "daemon shutting down");
		const peerId = this.#ensurePeerRegistered(peer);
		switch (request.type) {
			case "lsp.status":
				return await this.#handleStatus(peer, request);
			case "lsp.open":
				return await this.#handleOpen(peer, peerId, request);
			case "lsp.change":
				return await this.#handleChange(peer, peerId, request);
			case "lsp.save":
				return await this.#handleSave(peer, peerId, request);
			case "lsp.close":
				return await this.#handleClose(peer, peerId, request);
			case "lsp.request":
				return await this.#handleLspRequest(peer, peerId, request);
			case "lsp.read_target":
				return await this.#handleReadTarget(peer, request);
			case "lsp.restart":
				return await this.#handleRestart(peer, request);
			case "lsp.trust_root":
				return await this.#handleTrustRoot(peer, request);
			case "lsp.config_set":
				return await this.#handleConfigSet(peer, request);
			case "lsp.install":
				return await this.#handleInstall(peer, request);
			case "lsp.install_cancel":
				return await this.#handleInstallCancel(peer, request);
			case "lsp.uninstall":
				return await this.#handleUninstall(peer, request);
		}
	}

	notice(peer: Peer, notice: { type: "lsp.focus"; bindingId: string; projectRoot?: string; filePath?: string; visible: boolean } | { type: "lsp.cancel"; requestId: string }): void {
		if (this.#disposed) return;
		const peerId = this.#ensurePeerRegistered(peer);
		if (notice.type === "lsp.focus") {
			this.#handleFocusNotice(peer, peerId, notice);
		} else if (notice.type === "lsp.cancel") {
			this.#handleCancelNotice(peerId, notice.requestId);
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// RPC Handlers

	async #handleStatus(peer: Peer, request: Requests["lsp.status"]): Promise<LspStatusResult> {
		const cfg = effectiveLspConfig(this.#options.config());
		let canonicalRoot: string | undefined;
		let rootTrust: LspRootTrustStatus | undefined;

		if (request.rootPath) {
			canonicalRoot = resolveRealPathForPolicy(request.rootPath);
			assertAllowedLspRoot(canonicalRoot, this.#policy);
			rootTrust = {
				projectRoot: canonicalRoot,
				entries: LSP_CATALOG.map((spec) => ({
					serverId: spec.serverId,
					trustRequired: spec.trustRequired,
					trusted: !spec.trustRequired || this.#isRootTrusted(canonicalRoot!, spec.serverId, cfg.trustedRoots),
				})),
			};
		}

		const catalog = await this.#buildCatalogEntries(canonicalRoot);
		const allServers = [...this.#servers.values()]
			.filter((s) => !canonicalRoot || s.projectRoot === canonicalRoot)
			.map((s) => this.#serverStatus(s));

		// Pack strictly within `<= 256 KiB` (catalog first, then servers sliced with `serversTruncated: true`).
		const budget = Math.min(LSP_LIMITS.maxReplyJsonBytes, this.#options.effectiveProducerBudget(peer));
		const base: LspStatusResult = {
			provisioningSupported: this.#installer?.isProvisioningSupported() ?? false,
			supportedMethods: [...SUPPORTED_METHODS],
			policy: cfg.installPolicy,
			servers: [],
			catalog,
			...(rootTrust ? { rootTrust } : {}),
		};
		let usedBytes = utf8Length(JSON.stringify({ ...base, serversTruncated: true }));
		const servers: LspServerStatus[] = [];
		let serversTruncated = false;

		for (const srv of allServers) {
			if (servers.length >= 128) {
				serversTruncated = true;
				break;
			}
			const itemBytes = utf8Length(JSON.stringify(srv)) + (servers.length > 0 ? 1 : 0);
			if (usedBytes + itemBytes > budget) {
				serversTruncated = true;
				break;
			}
			usedBytes += itemBytes;
			servers.push(srv);
		}

		return {
			...base,
			servers,
			...(serversTruncated ? { serversTruncated: true } : {}),
		};
	}

	async #handleOpen(peer: Peer, peerId: number, params: Requests["lsp.open"]): Promise<LspOpenResult> {
		const subKey = this.#subKey(peerId, params.bindingId);
		const attempt = { cancelled: false, hasRealpath: false };
		this.#inFlightOpens.set(subKey, attempt);

		let reservedOpenSlot = false;
		let reservedSubscriber = false;
		let reservedTextBytes = 0;
		let reservedSerBytes = 0;

		const releasePending = () => {
			if (reservedOpenSlot) {
				this.#pendingOpenSlots = Math.max(0, this.#pendingOpenSlots - 1);
				reservedOpenSlot = false;
			}
			if (reservedSubscriber) {
				this.#pendingSubscribers = Math.max(0, this.#pendingSubscribers - 1);
				reservedSubscriber = false;
			}
			if (reservedTextBytes > 0) {
				this.#pendingTextUtf16Bytes = Math.max(0, this.#pendingTextUtf16Bytes - reservedTextBytes);
				reservedTextBytes = 0;
			}
			if (reservedSerBytes > 0) {
				this.#pendingSerializationBytes = Math.max(0, this.#pendingSerializationBytes - reservedSerBytes);
				reservedSerBytes = 0;
			}
		};

		try {
			// Check per-peer binding cap early (unless updating an existing bindingId).
			const existingPeerBindings = this.#peerBindings.get(peer);
			const existingBinding = existingPeerBindings?.get(params.bindingId);
			if (!existingBinding && (existingPeerBindings?.size ?? 0) >= MAX_BINDINGS_PER_PEER) {
				throw new NodeError("limit", `at most ${MAX_BINDINGS_PER_PEER} open LSP bindings per peer`);
			}

			// Language lookup
			const spec = findLspSpecByLanguage(params.languageId);
			if (!spec) {
				return { status: "unsupported", serverId: null, state: "unsupported" };
			}

			// Synchronous arrival admission for text payload size (before any awaits).
			if (params.text !== undefined) {
				if (utf8Length(params.text) > LSP_LIMITS.maxRawTextBytes) {
					return { status: "too_large", serverId: spec.serverId, state: "stopped" };
				}
				if (sha256Hex(params.text) !== params.bufHash) {
					throw new NodeError("invalid", "lsp.open text does not match bufHash");
				}
			}

			// Path canonicalization & policy
			assertAllowedNodePath(params.filePath, this.#policy);
			const { canonicalPath: canonicalFilePath, watchedPaths } = collectWatchedSymlinkPaths(params.filePath);
			assertAllowedNodePath(canonicalFilePath, this.#policy);
			attempt.hasRealpath = true;

			if (attempt.cancelled || peer.closed) {
				return { status: "closed", serverId: null, state: "stopped" };
			}

			// Revalidate any cross-peer symlink aliases pointing at this path
			this.#revalidateAliasPaths(params.filePath);

			// Project root resolution + bidirectional root isolation
			if (params.rootPath) {
				assertAllowedLspRoot(resolveRealPathForPolicy(params.rootPath), this.#policy);
			}
			const projectRoot = await resolveLspProjectRoot(spec.serverId, canonicalFilePath, {
				rootPathHint: params.rootPath,
				policy: this.#policy,
				gitTopCache: this.#gitTopCache,
			});

			if (attempt.cancelled || peer.closed) {
				return { status: "closed", serverId: null, state: "stopped" };
			}

			const serverKey = `${spec.serverId}\0${projectRoot}`;
			const docKey = `${serverKey}\0${canonicalFilePath}`;

			// Duplicate bindingId check across different canonical file/server
			if (existingBinding && existingBinding.docKey !== docKey) {
				throw new NodeError("conflict", `bindingId ${params.bindingId} is already bound to a different document`);
			}

			const cfg = effectiveLspConfig(this.#options.config());
			if (cfg.disabledServers.includes(spec.serverId)) {
				return { status: "disabled", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "disabled" };
			}

			if (spec.trustRequired && !this.#isRootTrusted(projectRoot, spec.serverId, cfg.trustedRoots)) {
				return { status: "untrusted", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "untrusted" };
			}

			// Resolve content: either supplied `text` or disk-read verified against `expectedDiskHash` + `bufHash`.
			let normalizedText: string;
			if (params.text !== undefined) {
				normalizedText = params.text;
			} else {
				let rawBytes: Buffer;
				try {
					const st = statSync(canonicalFilePath);
					if (!st.isFile()) {
						return { status: "unsupported", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "stopped" };
					}
					if (st.size > LSP_LIMITS.maxRawTextBytes) {
						return { status: "too_large", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "stopped" };
					}
					rawBytes = await fsReadFile(canonicalFilePath);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") {
						throw new NodeError("not_found", `file not found: ${canonicalFilePath}`);
					}
					throw error;
				}
				if (attempt.cancelled || peer.closed) {
					return { status: "closed", serverId: null, state: "stopped" };
				}
				if (rawBytes.length > LSP_LIMITS.maxRawTextBytes) {
					return { status: "too_large", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "stopped" };
				}
				const decoded = decodeUtf8TextStrict(rawBytes);
				if (decoded === undefined) {
					return { status: "unsupported", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "stopped" };
				}
				const diskHash = sha256Hex(rawBytes);
				const norm = normalizeDiskTextForLsp(decoded);
				// Post-normalization 512 KiB gate (e.g. 512 KiB CR-only expanding to 1 MiB CRLF)!
				if (utf8Length(norm.normalizedText) > LSP_LIMITS.maxRawTextBytes) {
					return { status: "too_large", serverId: spec.serverId, projectRoot, canonicalFilePath, state: "stopped" };
				}
				const currentBufHash = sha256Hex(norm.normalizedText);
				if (diskHash !== params.expectedDiskHash || currentBufHash !== params.bufHash) {
					return {
						status: "stale",
						serverId: spec.serverId,
						projectRoot,
						canonicalFilePath,
						currentDiskHash: diskHash,
						currentBufHash,
						state: this.#servers.get(serverKey)?.state ?? "stopped",
					};
				}
				normalizedText = norm.normalizedText;
			}

			// Duplicate `lsp.open` on same `(peer, bindingId, file)` routes through unified `lsp.change` atomic commit!
			const existingServer = this.#servers.get(serverKey);
			if (existingBinding && existingServer && !existingServer.tearingDown && existingServer.openDocs.has(canonicalFilePath)) {
				const changeRes = await this.#handleChange(peer, peerId, {
					projectRoot,
					filePath: params.filePath,
					bindingId: params.bindingId,
					docVersion: params.docVersion,
					text: normalizedText,
					resultHash: params.bufHash,
					claimOwnership: false,
				});
				if (changeRes.stale) {
					return {
						status: "stale",
						serverId: spec.serverId,
						projectRoot,
						canonicalFilePath,
						state: existingServer.state,
					};
				}
				if (changeRes.tooLarge) {
					return {
						status: "too_large",
						serverId: spec.serverId,
						projectRoot,
						canonicalFilePath,
						state: existingServer.state,
					};
				}
				if (changeRes.resyncRequired) {
					return {
						status: "resync_required",
						serverId: spec.serverId,
						projectRoot,
						canonicalFilePath,
						state: existingServer.state,
					};
				}
				const doc = existingServer.openDocs.get(canonicalFilePath);
				return {
					status: doc?.openedInChild ? "opened" : "starting",
					serverId: spec.serverId,
					projectRoot,
					canonicalFilePath,
					...(doc ? { docInstanceId: doc.docInstanceId, serverDocVersion: doc.serverDocVersion } : {}),
					isOwner: changeRes.isOwner,
					inSync: changeRes.inSync,
					state: existingServer.state,
					source: existingServer.source,
					...(existingServer.version ? { version: existingServer.version } : {}),
					...(existingServer.sdkVersion ? { sdkVersion: existingServer.sdkVersion } : {}),
					...(existingServer.completionTriggerCharacters
						? { completionTriggerCharacters: existingServer.completionTriggerCharacters }
						: {}),
					...(existingServer.signatureTriggerCharacters
						? { signatureTriggerCharacters: existingServer.signatureTriggerCharacters }
						: {}),
				};
			}

			// Ensure server exists (or start cold spawn asynchronously) BEFORE allocating OpenDocState.
			let server = this.#servers.get(serverKey);
			if (!server || server.tearingDown) {
				const launchOutcome = await this.#ensureServerForOpen(peer, spec, projectRoot, params.visible !== false, cfg);
				if (!launchOutcome.ok) {
					return {
						...launchOutcome.reply,
						serverId: spec.serverId,
						projectRoot,
						canonicalFilePath,
					};
				}
				server = launchOutcome.server;
			}

			if (attempt.cancelled || peer.closed || server.tearingDown) {
				return { status: "closed", serverId: null, state: "stopped" };
			}

			// Synchronous combined admission inequalities BEFORE awaiting docLane!
			const docAlreadyOpen = server.openDocs.has(canonicalFilePath);
			const peerDistinctDocs = this.#countDistinctDocsForPeer(peer);
			const peerAlreadyHasDoc = this.#peerHasDoc(peer, docKey);

			if (!docAlreadyOpen) {
				if (this.#committedOpenDocs + this.#pendingOpenSlots + 1 > MAX_OPEN_DOCS) {
					throw new NodeError("limit", `at most ${MAX_OPEN_DOCS} open LSP documents`);
				}
			}
			if (!peerAlreadyHasDoc && peerDistinctDocs >= MAX_DOCS_PER_PEER) {
				throw new NodeError("limit", `at most ${MAX_DOCS_PER_PEER} distinct open LSP documents per peer`);
			}
			if (this.#committedSubscribers + this.#pendingSubscribers + 1 > MAX_SUBSCRIBERS_GLOBAL) {
				throw new NodeError("limit", `at most ${MAX_SUBSCRIBERS_GLOBAL} global LSP subscribers`);
			}

			const estUtf16Bytes = docAlreadyOpen ? 0 : normalizedText.length * 2;
			if (this.#committedTextUtf16Bytes + this.#pendingTextUtf16Bytes + estUtf16Bytes > MAX_TEXT_UTF16_BYTES) {
				throw new NodeError("limit", "global LSP document memory limit exceeded (64 MiB UTF-16)");
			}
			const estSerBytes = utf8Length(normalizedText) + 512;
			if (this.#pendingSerializationBytes + estSerBytes > MAX_SERIALIZATION_BYTES) {
				throw new NodeError("busy", "LSP serialization queue full (16 MiB)");
			}

			if (!docAlreadyOpen) {
				this.#pendingOpenSlots++;
				reservedOpenSlot = true;
			}
			this.#pendingSubscribers++;
			reservedSubscriber = true;
			if (estUtf16Bytes > 0) {
				this.#pendingTextUtf16Bytes += estUtf16Bytes;
				reservedTextBytes = estUtf16Bytes;
			}
			this.#pendingSerializationBytes += estSerBytes;
			reservedSerBytes = estSerBytes;

			const serverRef = server;
			const serverGen = serverRef.generation;

			return await this.#withDocLane<LspOpenResult>(docKey, async () => {
				if (attempt.cancelled || peer.closed) {
					return { status: "closed", serverId: null, state: "stopped" };
				}
				if (this.#servers.get(serverKey) !== serverRef || serverRef.generation !== serverGen || serverRef.tearingDown) {
					return { status: "resync_required", serverId: spec.serverId, projectRoot, canonicalFilePath, state: serverRef.state };
				}

				const now = this.#now();
				serverRef.lastActivityAt = now;
				let openDoc = serverRef.openDocs.get(canonicalFilePath);

				if (!openDoc) {
					// First subscriber (0 -> 1)
					const actualUtf16Bytes = normalizedText.length * 2;
					const delta = actualUtf16Bytes - reservedTextBytes;
					if (delta > 0 && this.#committedTextUtf16Bytes + this.#pendingTextUtf16Bytes + delta > MAX_TEXT_UTF16_BYTES) {
						throw new NodeError("limit", "global LSP document memory limit exceeded (64 MiB UTF-16)");
					}
					if (!reservedOpenSlot && this.#committedOpenDocs + this.#pendingOpenSlots + 1 > MAX_OPEN_DOCS) {
						throw new NodeError("limit", `at most ${MAX_OPEN_DOCS} open LSP documents`);
					}

					const uri = pathToFileURL(canonicalFilePath).href;
					const nextServerDocVersion = this.#peekNextDocVersion(serverRef, uri);
					let openedInChild = false;

					if (serverRef.state === "ready") {
						const frame = encodeLspFrame({
							jsonrpc: "2.0",
							method: "textDocument/didOpen",
							params: {
								textDocument: {
									uri,
									languageId: params.languageId,
									version: nextServerDocVersion,
									text: normalizedText,
								},
							},
						});
						const admitted = await this.#admitAndWriteStdin(serverRef, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
						if (!admitted) {
							throw new NodeError("busy", "LSP stdin backpressure timeout on didOpen");
						}
						// Re-verify liveness after await!
						if (attempt.cancelled || peer.closed) {
							// didOpen was written; send best-effort didClose so child doesn't leak doc!
							if (this.#servers.get(serverKey) === serverRef && !serverRef.tearingDown) {
								this.#commitDocVersion(serverRef, uri, nextServerDocVersion);
								this.#writeDidCloseBestEffort(serverRef, uri);
							}
							return { status: "closed", serverId: null, state: "stopped" };
						}
						if (this.#servers.get(serverKey) !== serverRef || serverRef.generation !== serverGen || serverRef.tearingDown) {
							return { status: "resync_required", serverId: spec.serverId, projectRoot, canonicalFilePath, state: serverRef.state };
						}
						openedInChild = true;
					}

					this.#commitDocVersion(serverRef, uri, nextServerDocVersion);
					const sub: SubscriberState = {
						peer,
						peerId,
						bindingId: params.bindingId,
						rawFilePath: params.filePath,
						subIncarnation: ++this.#nextSubIncarnation,
						docVersion: params.docVersion,
						ackHash: params.bufHash,
						visible: params.visible !== false,
						lastActiveAt: now,
					};
					openDoc = {
						docKey,
						serverKey,
						canonicalFilePath,
						uri,
						languageId: params.languageId,
						docInstanceId: ++this.#nextDocInstanceId,
						openedInChild,
						subscribers: new Map([[subKey, sub]]),
						ownerKey: subKey,
						docEpoch: 1,
						serverDocVersion: nextServerDocVersion,
						lastText: normalizedText,
						lastTextUtf16Bytes: actualUtf16Bytes,
						lastHash: params.bufHash,
						recentEdits: [],
						dispatchPendingCount: 0,
						diagnosticsEvicted: false,
						lastRecheckAt: 0,
						lastDiagPubSeq: 0,
					};
					serverRef.openDocs.set(canonicalFilePath, openDoc);

					// Transfer pending -> committed atomically
					if (reservedOpenSlot) {
						this.#pendingOpenSlots = Math.max(0, this.#pendingOpenSlots - 1);
						reservedOpenSlot = false;
					}
					this.#committedOpenDocs++;
					if (reservedSubscriber) {
						this.#pendingSubscribers = Math.max(0, this.#pendingSubscribers - 1);
						reservedSubscriber = false;
					}
					this.#committedSubscribers++;
					if (reservedTextBytes > 0) {
						this.#pendingTextUtf16Bytes = Math.max(0, this.#pendingTextUtf16Bytes - reservedTextBytes);
						reservedTextBytes = 0;
					}
					this.#committedTextUtf16Bytes += actualUtf16Bytes;

					this.#registerPeerBinding(peer, peerId, params.bindingId, serverRef, docKey, params.filePath, canonicalFilePath, watchedPaths);
					return this.#buildOpenReply(serverRef, openDoc, true, true);
				}

				// Joining subscriber (k -> k+1)
				const sub: SubscriberState = {
					peer,
					peerId,
					bindingId: params.bindingId,
					rawFilePath: params.filePath,
					subIncarnation: ++this.#nextSubIncarnation,
					docVersion: params.docVersion,
					ackHash: params.bufHash,
					visible: params.visible !== false,
					lastActiveAt: now,
				};
				openDoc.subscribers.set(subKey, sub);
				if (reservedSubscriber) {
					this.#pendingSubscribers = Math.max(0, this.#pendingSubscribers - 1);
					reservedSubscriber = false;
				}
				this.#committedSubscribers++;

				const matchesDoc = params.bufHash === openDoc.lastHash;
				let isOwner = false;
				if (openDoc.ownerKey === null && matchesDoc) {
					openDoc.ownerKey = subKey;
					openDoc.docEpoch += 1;
					isOwner = true;
				}

				this.#registerPeerBinding(peer, peerId, params.bindingId, serverRef, docKey, params.filePath, canonicalFilePath, watchedPaths);

				// Reply-before-event ordering: schedule cached diagnostics replay (or diagnostics_evicted) via setImmediate!
				if (matchesDoc) {
					this.#scheduleCachedDiagnosticsReplay(serverRef, openDoc, sub, subKey);
				}

				return this.#buildOpenReply(serverRef, openDoc, isOwner, matchesDoc);
			});
		} finally {
			releasePending();
			if (this.#inFlightOpens.get(subKey) === attempt) {
				this.#inFlightOpens.delete(subKey);
			}
		}
	}

	#buildOpenReply(server: ServerInstance, openDoc: OpenDocState, isOwner: boolean, inSync: boolean): LspOpenResult {
		return {
			status: openDoc.openedInChild ? "opened" : "starting",
			serverId: server.serverId,
			projectRoot: server.projectRoot,
			canonicalFilePath: openDoc.canonicalFilePath,
			docInstanceId: openDoc.docInstanceId,
			serverDocVersion: openDoc.serverDocVersion,
			isOwner,
			inSync,
			state: server.state,
			source: server.source,
			...(server.version ? { version: server.version } : {}),
			...(server.sdkVersion ? { sdkVersion: server.sdkVersion } : {}),
			...(server.completionTriggerCharacters ? { completionTriggerCharacters: server.completionTriggerCharacters } : {}),
			...(server.signatureTriggerCharacters ? { signatureTriggerCharacters: server.signatureTriggerCharacters } : {}),
		};
	}

	async #handleChange(peer: Peer, _peerId: number, params: Requests["lsp.change"]): Promise<LspChangeResult> {
		const binding = this.#peerBindings.get(peer)?.get(params.bindingId);
		if (!binding) {
			return { synced: false, isOwner: false, inSync: false, resyncRequired: true };
		}
		if (binding.queuedChanges >= MAX_QUEUED_CHANGES_PER_BINDING) {
			throw new NodeError("busy", `at most ${MAX_QUEUED_CHANGES_PER_BINDING} queued lsp.change calls per binding`);
		}

		// Preliminary arrival reservations BEFORE awaiting docLane
		const arrivalServer = this.#servers.get(binding.serverKey);
		const arrivalDoc = arrivalServer?.openDocs.get(binding.canonicalFilePath);
		const arrivalUtf16 = arrivalDoc?.lastTextUtf16Bytes ?? 0;
		const isIncremental = params.text === undefined && params.recheck !== true;
		const nextEstUtf16 =
			params.recheck === true
				? arrivalUtf16
				: isIncremental
					? arrivalUtf16 + (params.changes ?? []).reduce((n, c) => n + c.text.length, 0) * 2
					: (params.text?.length ?? 0) * 2;
		const prelimDelta = Math.max(0, nextEstUtf16 - arrivalUtf16);
		if (this.#committedTextUtf16Bytes + this.#pendingTextUtf16Bytes + prelimDelta > MAX_TEXT_UTF16_BYTES) {
			throw new NodeError("limit", "global LSP document memory limit exceeded (64 MiB UTF-16)");
		}
		const prelimSerBytes =
			params.recheck === true
				? Math.max(512, arrivalUtf16)
				: isIncremental
					? (params.changes ?? []).reduce((n, c) => n + utf8Length(c.text) + 96, 256)
					: utf8Length(params.text ?? "") + 512;
		if (this.#pendingSerializationBytes + prelimSerBytes > MAX_SERIALIZATION_BYTES) {
			throw new NodeError("busy", "LSP serialization queue full (16 MiB)");
		}

		binding.queuedChanges++;
		let reservedTextDelta = prelimDelta;
		this.#pendingTextUtf16Bytes += reservedTextDelta;
		let reservedSerBytes = prelimSerBytes;
		this.#pendingSerializationBytes += reservedSerBytes;

		const releasePending = () => {
			if (reservedTextDelta > 0) {
				this.#pendingTextUtf16Bytes = Math.max(0, this.#pendingTextUtf16Bytes - reservedTextDelta);
				reservedTextDelta = 0;
			}
			if (reservedSerBytes > 0) {
				this.#pendingSerializationBytes = Math.max(0, this.#pendingSerializationBytes - reservedSerBytes);
				reservedSerBytes = 0;
			}
		};

		try {
			return await this.#withDocLane<LspChangeResult>(binding.docKey, async () => {
				const server = this.#servers.get(binding.serverKey);
				const openDoc = server?.openDocs.get(binding.canonicalFilePath);
				const subKey = binding.subKey;
				const sub = openDoc?.subscribers.get(subKey);
				if (!server || server.tearingDown || !openDoc || !sub) {
					return { synced: false, isOwner: false, inSync: false, resyncRequired: true };
				}
				const serverGen = server.generation;
				const docInstanceId = openDoc.docInstanceId;
				const now = this.#now();
				server.lastActivityAt = now;
				sub.lastActiveAt = now;

				if (params.docVersion <= sub.docVersion) {
					return {
						synced: false,
						isOwner: subKey === openDoc.ownerKey,
						inSync: sub.ackHash === openDoc.lastHash,
						serverDocVersion: openDoc.serverDocVersion,
						stale: true,
					};
				}

				const wasInSync = sub.ackHash === openDoc.lastHash;

				// Explicit diagnostics re-check branch (`recheck: true`, rate-limited 1 / 5 s, ZERO mutation before admission!)
				if (params.recheck === true) {
					if (sub.ackHash !== openDoc.lastHash || params.resultHash !== openDoc.lastHash) {
						return {
							synced: false,
							isOwner: subKey === openDoc.ownerKey,
							inSync: false,
							serverDocVersion: openDoc.serverDocVersion,
							divergent: true,
						};
					}
					const cooldownMs = this.#options.recheckCooldownMs ?? 5_000;
					if (
						!openDoc.openedInChild ||
						!openDoc.diagnosticsEvicted ||
						(openDoc.lastRecheckAt > 0 && now - openDoc.lastRecheckAt < cooldownMs)
					) {
						sub.docVersion = params.docVersion;
						return {
							synced: true,
							isOwner: subKey === openDoc.ownerKey,
							inSync: true,
							serverDocVersion: openDoc.serverDocVersion,
						};
					}

					const nextServerDocVersion = this.#peekNextDocVersion(server, openDoc.uri);
					const frame = encodeLspFrame({
						jsonrpc: "2.0",
						method: "textDocument/didChange",
						params: {
							textDocument: { uri: openDoc.uri, version: nextServerDocVersion },
							contentChanges: [{ text: openDoc.lastText }],
						},
					});
					// Adjust serialization reservation to exact framed bytes
					const serDelta = frame.length - reservedSerBytes;
					if (serDelta > 0 && this.#pendingSerializationBytes + serDelta > MAX_SERIALIZATION_BYTES) {
						throw new NodeError("busy", "LSP serialization queue full (16 MiB)");
					}
					this.#pendingSerializationBytes = Math.max(0, this.#pendingSerializationBytes + serDelta);
					reservedSerBytes = frame.length;

					openDoc.dispatchPendingCount++;
					let admitted = false;
					try {
						admitted = await this.#admitAndWriteStdin(server, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
					} finally {
						openDoc.dispatchPendingCount = Math.max(0, openDoc.dispatchPendingCount - 1);
					}
					if (!admitted) {
						throw new NodeError("busy", "LSP stdin backpressure timeout on recheck");
					}
					if (
						this.#servers.get(binding.serverKey) !== server ||
						server.generation !== serverGen ||
						server.tearingDown ||
						server.openDocs.get(binding.canonicalFilePath)?.docInstanceId !== docInstanceId
					) {
						return { synced: false, isOwner: false, inSync: false, resyncRequired: true };
					}

					// Atomic commit AFTER write()!
					this.#commitDocVersion(server, openDoc.uri, nextServerDocVersion);
					openDoc.serverDocVersion = nextServerDocVersion;
					openDoc.docEpoch += 1;
					sub.docVersion = params.docVersion;
					openDoc.recentEdits.length = 0;
					openDoc.lastRecheckAt = now;
					this.#clearDocDiagnostics(openDoc);
					openDoc.diagnosticsEvicted = false;

					for (const [sKey, s] of openDoc.subscribers.entries()) {
						this.#emitDocState(s, server, openDoc, sKey === openDoc.ownerKey, s.ackHash === openDoc.lastHash, "synced");
					}
					return {
						synced: true,
						isOwner: subKey === openDoc.ownerKey,
						inSync: true,
						serverDocVersion: nextServerDocVersion,
					};
				}

				// Non-owner without claim and different hash -> divergent (zero didChange)
				if (subKey !== openDoc.ownerKey && params.claimOwnership !== true && params.resultHash !== openDoc.lastHash) {
					sub.docVersion = params.docVersion;
					sub.ackHash = params.resultHash;
					return {
						synced: false,
						isOwner: false,
						inSync: false,
						serverDocVersion: openDoc.serverDocVersion,
						divergent: true,
					};
				}

				// Candidate validation STRICTLY BEFORE same-hash branch!
				let nextText: string;
				if (isIncremental) {
					if (!params.baseHash || params.baseHash !== openDoc.lastHash || !params.changes || params.changes.length === 0) {
						return {
							synced: false,
							isOwner: subKey === openDoc.ownerKey,
							inSync: false,
							serverDocVersion: openDoc.serverDocVersion,
							resyncRequired: true,
						};
					}
					const applied = applyIncrementalChangesUtf16(openDoc.lastText, params.changes);
					if (applied === undefined || sha256Hex(applied) !== params.resultHash) {
						return {
							synced: false,
							isOwner: subKey === openDoc.ownerKey,
							inSync: false,
							serverDocVersion: openDoc.serverDocVersion,
							resyncRequired: true,
						};
					}
					nextText = applied;
				} else {
					const suppliedText = params.text ?? "";
					if (sha256Hex(suppliedText) !== params.resultHash) {
						return {
							synced: false,
							isOwner: subKey === openDoc.ownerKey,
							inSync: false,
							serverDocVersion: openDoc.serverDocVersion,
							resyncRequired: true,
						};
					}
					nextText = suppliedText;
				}

				// Validated same-hash branch (zero didChange needed!)
				if (params.resultHash === openDoc.lastHash) {
					sub.docVersion = params.docVersion;
					sub.ackHash = params.resultHash;
					const prevOwnerKey = openDoc.ownerKey;
					if ((params.claimOwnership === true && subKey !== openDoc.ownerKey) || openDoc.ownerKey === null) {
						openDoc.ownerKey = subKey;
						openDoc.docEpoch += 1;
						if (prevOwnerKey && prevOwnerKey !== subKey) {
							const prevOwner = openDoc.subscribers.get(prevOwnerKey);
							if (prevOwner) {
								this.#emitDocState(prevOwner, server, openDoc, false, prevOwner.ackHash === openDoc.lastHash, "ownership_lost");
							}
						}
						this.#emitDocState(sub, server, openDoc, true, true, "ownership_gained");
					}
					// Unconditional `!wasInSync -> inSync` diagnostics replay (independent of ownership transfer!)
					if (!wasInSync) {
						this.#scheduleCachedDiagnosticsReplay(server, openDoc, sub, subKey);
					}
					return {
						synced: true,
						isOwner: subKey === openDoc.ownerKey,
						inSync: true,
						serverDocVersion: openDoc.serverDocVersion,
					};
				}

				// Validated authoritative update (`(subKey === ownerKey || claimOwnership === true) && resultHash !== lastHash`)
				// 1. Post-application normalized UTF-8 size gate (512 KiB)
				if (utf8Length(nextText) > LSP_LIMITS.maxRawTextBytes) {
					return {
						synced: false,
						isOwner: subKey === openDoc.ownerKey,
						inSync: false,
						serverDocVersion: openDoc.serverDocVersion,
						tooLarge: true,
					};
				}

				// 2. Reconcile exact UTF-16 delta against live predecessor `openDoc.lastTextUtf16Bytes`
				const nextUtf16Bytes = nextText.length * 2;
				const actualDelta = Math.max(0, nextUtf16Bytes - openDoc.lastTextUtf16Bytes);
				const adjustDelta = actualDelta - reservedTextDelta;
				if (adjustDelta > 0 && this.#committedTextUtf16Bytes + this.#pendingTextUtf16Bytes + adjustDelta > MAX_TEXT_UTF16_BYTES) {
					throw new NodeError("limit", "global LSP document memory limit exceeded (64 MiB UTF-16)");
				}
				this.#pendingTextUtf16Bytes = Math.max(0, this.#pendingTextUtf16Bytes + adjustDelta);
				reservedTextDelta = actualDelta;

				// 3. Prepare projected metadata & complete framed payload BEFORE any irreversible write
				const prevOwnerKey = openDoc.ownerKey;
				const ownershipChanged = prevOwnerKey !== subKey ? 1 : 0;
				const textChanged = 1;
				const nextServerDocVersion = this.#peekNextDocVersion(server, openDoc.uri);
				const allSingleLineIdent =
					isIncremental && (params.changes ?? []).every((c) => isSingleLineIdentChange(c));
				const editMeta: RecentEditMeta = {
					serverDocVersion: nextServerDocVersion,
					authorKey: subKey,
					ranges: allSingleLineIdent ? (params.changes ?? []).map((c) => projectRange4(c.range)) : [FULL_RANGE],
					textLen: isIncremental
						? (params.changes ?? []).reduce((n, c) => n + c.text.length, 0)
						: nextText.length,
					singleLineIdentOnly: allSingleLineIdent,
				};

				if (openDoc.openedInChild) {
					const contentChanges =
						server.syncKind === 2 && isIncremental
							? (params.changes ?? []).map((c) => ({ range: projectRange4(c.range), text: c.text }))
							: [{ text: nextText }];
					const frame = encodeLspFrame({
						jsonrpc: "2.0",
						method: "textDocument/didChange",
						params: {
							textDocument: { uri: openDoc.uri, version: nextServerDocVersion },
							contentChanges,
						},
					});
					const serDelta = frame.length - reservedSerBytes;
					if (serDelta > 0 && this.#pendingSerializationBytes + serDelta > MAX_SERIALIZATION_BYTES) {
						throw new NodeError("busy", "LSP serialization queue full (16 MiB)");
					}
					this.#pendingSerializationBytes = Math.max(0, this.#pendingSerializationBytes + serDelta);
					reservedSerBytes = frame.length;

					openDoc.dispatchPendingCount++;
					let admitted = false;
					try {
						admitted = await this.#admitAndWriteStdin(server, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
					} finally {
						openDoc.dispatchPendingCount = Math.max(0, openDoc.dispatchPendingCount - 1);
					}
					if (!admitted) {
						throw new NodeError("busy", "LSP stdin backpressure timeout on didChange");
					}
					if (
						this.#servers.get(binding.serverKey) !== server ||
						server.generation !== serverGen ||
						server.tearingDown ||
						server.openDocs.get(binding.canonicalFilePath)?.docInstanceId !== docInstanceId
					) {
						return { synced: false, isOwner: false, inSync: false, resyncRequired: true };
					}
				}

				// 4. ONE shared atomic commit step (for BOTH `!openedInChild` cold-start AND live `openedInChild`!)
				this.#commitDocVersion(server, openDoc.uri, nextServerDocVersion);
				const oldUtf16Bytes = openDoc.lastTextUtf16Bytes;
				openDoc.ownerKey = subKey;
				openDoc.docEpoch += textChanged + ownershipChanged;
				openDoc.serverDocVersion = nextServerDocVersion;
				openDoc.lastText = nextText;
				openDoc.lastTextUtf16Bytes = nextUtf16Bytes;
				openDoc.lastHash = params.resultHash;

				// Transfer pending -> committed UTF-16 bytes atomically
				if (reservedTextDelta > 0) {
					this.#pendingTextUtf16Bytes = Math.max(0, this.#pendingTextUtf16Bytes - reservedTextDelta);
					reservedTextDelta = 0;
				}
				this.#committedTextUtf16Bytes = Math.max(0, this.#committedTextUtf16Bytes - oldUtf16Bytes + nextUtf16Bytes);

				sub.docVersion = params.docVersion;
				sub.ackHash = params.resultHash;
				openDoc.recentEdits.push(editMeta);
				if (openDoc.recentEdits.length > 8) {
					openDoc.recentEdits.shift();
				}
				this.#clearDocDiagnostics(openDoc);
				openDoc.diagnosticsEvicted = false;

				// Notify subscribers of ownership/divergence changes
				for (const [otherKey, otherSub] of openDoc.subscribers.entries()) {
					if (otherKey === subKey) {
						if (ownershipChanged) {
							this.#emitDocState(otherSub, server, openDoc, true, true, "ownership_gained");
						}
					} else {
						const otherInSync = otherSub.ackHash === openDoc.lastHash;
						const reason = otherKey === prevOwnerKey ? "ownership_lost" : otherInSync ? "synced" : "diverged";
						this.#emitDocState(otherSub, server, openDoc, false, otherInSync, reason);
					}
				}

				return {
					synced: true,
					isOwner: true,
					inSync: true,
					serverDocVersion: nextServerDocVersion,
				};
			});
		} finally {
			binding.queuedChanges = Math.max(0, binding.queuedChanges - 1);
			releasePending();
		}
	}

	async #handleSave(peer: Peer, _peerId: number, params: Requests["lsp.save"]): Promise<LspSaveResult> {
		const binding = this.#peerBindings.get(peer)?.get(params.bindingId);
		if (!binding) {
			return { notified: false, reason: "resync_required" };
		}

		return await this.#withDocLane<LspSaveResult>(binding.docKey, async () => {
			// FIRST re-verify canonical path (even when `skipDidSave === true` or `!openDoc.openedInChild`!).
			const reval = this.#revalidateAliasPaths(binding.rawFilePath, binding.docKey);
			if (reval.inLaneCleanup) await reval.inLaneCleanup;
			if (reval.invalidatedInLane || !this.#peerBindings.get(peer)?.has(params.bindingId)) {
				return { notified: false, reason: "resync_required" };
			}

			const server = this.#servers.get(binding.serverKey);
			const openDoc = server?.openDocs.get(binding.canonicalFilePath);
			const sub = openDoc?.subscribers.get(binding.subKey);
			if (!server || server.tearingDown || !openDoc || !sub) {
				return { notified: false, reason: "resync_required" };
			}

			if (!openDoc.openedInChild) {
				return { notified: false, reason: "starting" };
			}
			if (params.skipDidSave === true) {
				return { notified: false, reason: "skipped" };
			}
			if (binding.subKey !== openDoc.ownerKey) {
				return { notified: false, reason: "not_owner" };
			}
			if (params.savedDocVersion !== sub.docVersion || params.savedBufHash !== openDoc.lastHash) {
				return { notified: false, reason: "stale" };
			}

			if (!server.saveSupported) {
				return { notified: true };
			}

			const frame = encodeLspFrame({
				jsonrpc: "2.0",
				method: "textDocument/didSave",
				params: {
					textDocument: { uri: openDoc.uri },
					...(server.saveIncludeText ? { text: openDoc.lastText } : {}),
				},
			});
			if (this.#pendingSerializationBytes + frame.length > MAX_SERIALIZATION_BYTES) {
				throw new NodeError("busy", "LSP serialization queue full (16 MiB)");
			}
			this.#pendingSerializationBytes += frame.length;
			try {
				const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
				if (!admitted) {
					throw new NodeError("busy", "LSP stdin backpressure timeout on didSave");
				}
			} finally {
				this.#pendingSerializationBytes = Math.max(0, this.#pendingSerializationBytes - frame.length);
			}
			server.lastActivityAt = this.#now();
			return { notified: true };
		});
	}

	async #handleClose(peer: Peer, peerId: number, params: Requests["lsp.close"]): Promise<Record<string, never>> {
		const subKey = this.#subKey(peerId, params.bindingId);
		// Immediately cancel any in-flight `lsp.open` (even pre-`realpath`!)
		const inFlight = this.#inFlightOpens.get(subKey);
		if (inFlight) {
			inFlight.cancelled = true;
		}

		const peerMap = this.#peerBindings.get(peer);
		const binding = peerMap?.get(params.bindingId);
		if (!binding) return {};
		peerMap!.delete(params.bindingId);
		if (peerMap!.size === 0) this.#peerBindings.delete(peer);
		this.#removeAliasIndexForBinding(binding);
		this.#clearResolveStashForBinding(subKey);

		await this.#withDocLane(binding.docKey, async () => {
			await this.#removeSubscriberInLane(binding.serverKey, binding.canonicalFilePath, subKey);
		});
		return {};
	}

	#handleFocusNotice(
		peer: Peer,
		_peerId: number,
		notice: { bindingId: string; visible: boolean },
	): void {
		const binding = this.#peerBindings.get(peer)?.get(notice.bindingId);
		if (!binding) return;
		const server = this.#servers.get(binding.serverKey);
		const openDoc = server?.openDocs.get(binding.canonicalFilePath);
		const sub = openDoc?.subscribers.get(binding.subKey);
		if (!sub || !server) return;
		sub.visible = notice.visible;
		sub.lastActiveAt = this.#now();
		server.lastActivityAt = sub.lastActiveAt;
	}

	#handleCancelNotice(peerId: number, requestId: string): void {
		// Peer-scoped lookup by `(peerId, requestId)` so Peer A's `r1` NEVER cancels Peer B's `r1`!
		for (const server of this.#servers.values()) {
			for (const rpc of server.inFlightRequests.values()) {
				if (rpc.peerId === peerId && rpc.clientRequestId === requestId && !rpc.settled) {
					this.#cancelInFlightRpc(server, rpc, "cancelled");
					return;
				}
			}
		}
	}

	async #handleLspRequest(
		peer: Peer,
		peerId: number,
		params: Requests["lsp.request"] & { id: string },
	): Promise<LspRequestReply> {
		if (!SUPPORTED_METHODS.includes(params.method)) {
			return { ok: false, reason: "unsupported" };
		}
		const binding = this.#peerBindings.get(peer)?.get(params.bindingId);
		if (!binding) {
			return { ok: false, reason: "resync_required" };
		}

		const bodyBytes = utf8Length(JSON.stringify(params));
		if (this.#inFlightRequestBodyBytes + bodyBytes > MAX_INFLIGHT_REQUEST_BODY_BYTES) {
			throw new NodeError("busy", "global in-flight LSP request body limit exceeded (4 MiB)");
		}
		this.#inFlightRequestBodyBytes += bodyBytes;

		try {
			// Step 1: Strict admission & O(1) lone-surrogate-safe snapshot INSIDE `docLane`
			const admission = await this.#withDocLane<
				| { ok: true; server: ServerInstance; snap: RequestDocSnapshot; uri: string; resolveRaw?: Record<string, unknown> }
				| { ok: false; reason: string }
			>(binding.docKey, async () => {
				const server = this.#servers.get(binding.serverKey);
				const openDoc = server?.openDocs.get(binding.canonicalFilePath);
				const sub = openDoc?.subscribers.get(binding.subKey);
				if (!server || server.tearingDown || !openDoc || !sub) {
					return { ok: false, reason: "resync_required" };
				}
				if (!openDoc.openedInChild || server.state === "starting") {
					return { ok: false, reason: "starting" };
				}
				// Strict admission for EVERY method (zero divergent-subscriber leaks!)
				if (params.docVersion !== sub.docVersion) {
					return { ok: false, reason: "stale" };
				}
				if (sub.ackHash !== openDoc.lastHash) {
					return { ok: false, reason: "divergent" };
				}
				if (server.inFlightRequests.size >= MAX_INFLIGHT_REQUESTS_PER_SERVER) {
					return { ok: false, reason: "busy" };
				}

				const lineStarts = computeLineStarts(openDoc.lastText);
				let cursorLine = params.position?.line ?? params.range?.start.line ?? 0;
				let cursorChar = params.position?.character ?? params.range?.start.character ?? 0;
				let resolveRaw: Record<string, unknown> | undefined;

				if (params.method === "completionResolve") {
					const ctx = isRecord(params.context) ? (params.context as Record<string, unknown>) : undefined;
					const token = typeof ctx?.resolveToken === "string" ? ctx.resolveToken : undefined;
					if (!token) return { ok: false, reason: "invalid" };
					const entry = this.#resolveTokenIndex.get(token);
					if (!entry || entry.subKey !== binding.subKey) {
						return { ok: false, reason: "stale" };
					}
					const st = entry.item.stamp;
					const stampSnap: RequestDocSnapshot = {
						serverGen: st.serverGen,
						docInstanceId: st.docInstanceId,
						subIncarnation: st.subIncarnation,
						docEpoch: st.docEpoch,
						startOwnerKey: st.startOwnerKey,
						docVersion: sub.docVersion,
						ackHash: sub.ackHash,
						serverDocVersion: st.serverDocVersion,
						cursorLine: st.cursorLine,
						cursorChar: st.identStartChar,
						cursorPrefix: "",
						cursorLineSliceStart: 0,
						cursorLineSlice: "",
						lineCount: lineStarts.length,
					};
					if (!this.#isCompatibleCompletionReply(server, openDoc, sub, stampSnap, binding.subKey)) {
						return { ok: false, reason: "stale" };
					}
					resolveRaw = entry.item.rawItem;
					cursorLine = st.cursorLine;
					cursorChar = st.identStartChar;
				} else if (params.position) {
					const bounds = lineBoundsUtf16(openDoc.lastText, lineStarts, params.position.line);
					if (!bounds || params.position.character > bounds.end - bounds.start) {
						return { ok: false, reason: "stale" };
					}
				} else if (params.range) {
					const bStart = lineBoundsUtf16(openDoc.lastText, lineStarts, params.range.start.line);
					const bEnd = lineBoundsUtf16(openDoc.lastText, lineStarts, params.range.end.line);
					if (!bStart || !bEnd || params.range.start.line > params.range.end.line) {
						return { ok: false, reason: "stale" };
					}
				}

				// Materialize strictly bounded, lone-surrogate-preserving flat UTF-16 slices (<= 1,536 B slices + <= 406 B meta = <= 1,942 B!)
				let cursorLineSliceStart = 0;
				let cursorLineSlice = "";
				let cursorPrefix = "";
				const bounds = lineBoundsUtf16(openDoc.lastText, lineStarts, cursorLine);
				if (bounds) {
					const lineLen = bounds.end - bounds.start;
					const clampedChar = Math.max(0, Math.min(lineLen, cursorChar));
					const sliceStart = Math.max(0, clampedChar - 256);
					const sliceEnd = Math.min(lineLen, sliceStart + 512);
					cursorLineSliceStart = sliceStart;
					cursorLineSlice = copyFlatUtf16(openDoc.lastText, bounds.start + sliceStart, bounds.start + sliceEnd);
					cursorPrefix = extractCursorPrefix(cursorLineSlice, clampedChar - sliceStart);
				}

				const snap: RequestDocSnapshot = {
					serverGen: server.generation,
					docInstanceId: openDoc.docInstanceId,
					subIncarnation: sub.subIncarnation,
					docEpoch: openDoc.docEpoch,
					startOwnerKey: openDoc.ownerKey,
					docVersion: sub.docVersion,
					ackHash: copyFlatUtf16(sub.ackHash),
					serverDocVersion: openDoc.serverDocVersion,
					cursorLine,
					cursorChar,
					cursorPrefix,
					cursorLineSliceStart,
					cursorLineSlice,
					lineCount: lineStarts.length,
				};

				server.lastActivityAt = this.#now();
				sub.lastActiveAt = server.lastActivityAt;
				return { ok: true, server, snap, uri: openDoc.uri, resolveRaw };
			});

			if (!admission.ok) {
				if (admission.reason === "busy") {
					throw new NodeError("busy", "too many concurrent LSP requests for server");
				}
				return { ok: false, reason: admission.reason };
			}

			const { server, snap, uri, resolveRaw } = admission;
			const lspReq = this.#buildLspJsonRpcRequest(params, uri, resolveRaw);
			if (!lspReq) {
				return { ok: false, reason: "invalid" };
			}

			// Step 2: Send JSON-RPC request outside docLane under `10 s` hard deadline
			const rpcOutcome = await this.#sendLspJsonRpcRequest(
				server,
				peer,
				peerId,
				params.id,
				lspReq.method,
				lspReq.params,
				bodyBytes,
			);
			if (!rpcOutcome.ok) {
				return { ok: false, reason: rpcOutcome.reason };
			}

			// Step 3: Reply-time fence & typed projection INSIDE `docLane`
			return await this.#withDocLane<LspRequestReply>(binding.docKey, async () => {
				const liveServer = this.#servers.get(binding.serverKey);
				const openDoc = liveServer?.openDocs.get(binding.canonicalFilePath);
				const currentSub = openDoc?.subscribers.get(binding.subKey);
				if (!liveServer || liveServer !== server || liveServer.generation !== snap.serverGen || liveServer.tearingDown || !openDoc || !currentSub) {
					return { ok: false, reason: "stale" };
				}

				const isCompletionMethod = params.method === "completion" || params.method === "completionResolve";
				if (isCompletionMethod) {
					if (!this.#isCompatibleCompletionReply(liveServer, openDoc, currentSub, snap, binding.subKey)) {
						return { ok: false, reason: "stale" };
					}
				} else {
					const exactMatch =
						openDoc.docInstanceId === snap.docInstanceId &&
						openDoc.serverDocVersion === snap.serverDocVersion &&
						openDoc.docEpoch === snap.docEpoch &&
						currentSub.subIncarnation === snap.subIncarnation &&
						currentSub.docVersion === snap.docVersion &&
						currentSub.ackHash === snap.ackHash &&
						currentSub.ackHash === openDoc.lastHash;
					if (!exactMatch) {
						return { ok: false, reason: "stale" };
					}
				}

				const peerBudget = Math.min(LSP_LIMITS.maxReplyJsonBytes, this.#options.effectiveProducerBudget(peer));
				const uriCtx: OutboundUriPolicy = {
					policy: this.#policy,
					readableTargetRoots: liveServer.readableTargetRoots,
				};

				switch (params.method) {
					case "hover": {
						const projected = projectHoverResult(rpcOutcome.value);
						if (projected === undefined) return { ok: false, reason: "invalid_server_result" };
						return { ok: true, result: projected };
					}
					case "definition":
					case "typeDefinition":
					case "references": {
						const projected = projectLocationsResult(rpcOutcome.value, uriCtx, peerBudget);
						if (!projected) return { ok: false, reason: "invalid_server_result" };
						return {
							ok: true,
							result: projected.result,
							...(projected.truncated ? { truncated: true } : {}),
						};
					}
					case "completion": {
						const slot = this.#allocateResolveStashSlot(binding.subKey);
						const stamp = {
							serverGen: snap.serverGen,
							docInstanceId: snap.docInstanceId,
							subIncarnation: snap.subIncarnation,
							docEpoch: snap.docEpoch,
							serverDocVersion: snap.serverDocVersion,
							startOwnerKey: snap.startOwnerKey,
							cursorLine: snap.cursorLine,
							identStartChar: Math.max(0, snap.cursorChar - snap.cursorPrefix.length),
						};
						const projected = projectCompletionResult(
							rpcOutcome.value,
							{
								cursorLine: snap.cursorLine,
								cursorChar: snap.cursorChar,
								cursorPrefix: snap.cursorPrefix,
								cursorLineSliceStart: snap.cursorLineSliceStart,
								cursorLineSlice: snap.cursorLineSlice,
							},
							peerBudget,
							(rawItem, itemBytes) => this.#stashCompletionItem(binding.subKey, slot, rawItem, itemBytes, stamp),
						);
						if (!projected) return { ok: false, reason: "invalid_server_result" };
						return {
							ok: true,
							result: projected.result,
							...(projected.truncated ? { truncated: true } : {}),
						};
					}
					case "completionResolve": {
						const projected = projectCompletionResolveResult(rpcOutcome.value);
						if (!projected) return { ok: false, reason: "invalid_server_result" };
						return { ok: true, result: projected };
					}
					case "signatureHelp": {
						const projected = projectSignatureHelpResult(rpcOutcome.value, peerBudget);
						if (projected === undefined) return { ok: false, reason: "invalid_server_result" };
						return { ok: true, result: projected };
					}
					case "codeAction": {
						const projected = projectCodeActionResult(
							rpcOutcome.value,
							openDoc.canonicalFilePath,
							openDoc.lastText,
							liveServer.spec.allowNoopTsCodeActionCommand,
							peerBudget,
						);
						if (!projected) return { ok: false, reason: "invalid_server_result" };
						return {
							ok: true,
							result: projected.result,
							...(projected.truncated ? { truncated: true } : {}),
						};
					}
					default:
						return { ok: false, reason: "unsupported" };
				}
			});
		} finally {
			this.#inFlightRequestBodyBytes = Math.max(0, this.#inFlightRequestBodyBytes - bodyBytes);
		}
	}

	#isCompatibleCompletionReply(
		server: ServerInstance,
		openDoc: OpenDocState,
		currentSub: SubscriberState | undefined,
		snap: RequestDocSnapshot,
		key: SubscriberKey,
	): boolean {
		// Mandatory live-sync precondition on EVERY branch
		if (
			server.generation !== snap.serverGen ||
			openDoc.docInstanceId !== snap.docInstanceId ||
			!currentSub ||
			currentSub.subIncarnation !== snap.subIncarnation ||
			currentSub.ackHash !== openDoc.lastHash
		) {
			return false;
		}
		// Exact-version branch
		if (
			openDoc.serverDocVersion === snap.serverDocVersion &&
			openDoc.docEpoch === snap.docEpoch &&
			currentSub.docVersion === snap.docVersion &&
			currentSub.ackHash === snap.ackHash
		) {
			return true;
		}
		// Contiguous single-owner type-ahead branch
		if (key !== snap.startOwnerKey || openDoc.ownerKey !== snap.startOwnerKey) {
			return false;
		}
		const delta = openDoc.serverDocVersion - snap.serverDocVersion;
		// Exact algebraic uninterrupted-ownership invariant:
		if (openDoc.docEpoch - snap.docEpoch !== delta) {
			return false;
		}
		// Complete contiguous `recentEdits` coverage (zero ring-overflow gaps!)
		if (delta < 1 || delta > 8) {
			return false;
		}
		const identStart = Math.max(0, snap.cursorChar - snap.cursorPrefix.length);
		for (let expectedVer = snap.serverDocVersion + 1; expectedVer <= openDoc.serverDocVersion; expectedVer++) {
			const edit = openDoc.recentEdits.find((e) => e.serverDocVersion === expectedVer);
			if (!edit) return false;
			if (edit.authorKey !== key || !edit.singleLineIdentOnly) return false;
			for (const r of edit.ranges) {
				if (r.start.line !== snap.cursorLine || r.end.line !== snap.cursorLine) return false;
				if (r.start.character < identStart) return false;
			}
		}
		return true;
	}

	#buildLspJsonRpcRequest(
		params: Requests["lsp.request"],
		uri: string,
		resolveRaw?: Record<string, unknown>,
	): { method: string; params: unknown } | undefined {
		switch (params.method) {
			case "hover":
				if (!params.position) return undefined;
				return { method: "textDocument/hover", params: { textDocument: { uri }, position: params.position } };
			case "definition":
				if (!params.position) return undefined;
				return { method: "textDocument/definition", params: { textDocument: { uri }, position: params.position } };
			case "typeDefinition":
				if (!params.position) return undefined;
				return { method: "textDocument/typeDefinition", params: { textDocument: { uri }, position: params.position } };
			case "references": {
				if (!params.position) return undefined;
				const ctx = isRecord(params.context) ? (params.context as Record<string, unknown>) : undefined;
				return {
					method: "textDocument/references",
					params: {
						textDocument: { uri },
						position: params.position,
						context: { includeDeclaration: ctx?.includeDeclaration === true },
					},
				};
			}
			case "completion": {
				if (!params.position) return undefined;
				const ctx = isRecord(params.context) ? (params.context as Record<string, unknown>) : undefined;
				return {
					method: "textDocument/completion",
					params: {
						textDocument: { uri },
						position: params.position,
						...(ctx
							? {
									context: {
										triggerKind: ctx.triggerKind ?? 1,
										...(typeof ctx.triggerCharacter === "string" ? { triggerCharacter: ctx.triggerCharacter } : {}),
									},
								}
							: {}),
					},
				};
			}
			case "completionResolve":
				if (!resolveRaw) return undefined;
				return { method: "completionItem/resolve", params: resolveRaw };
			case "signatureHelp": {
				if (!params.position) return undefined;
				const ctx = isRecord(params.context) ? (params.context as Record<string, unknown>) : undefined;
				return {
					method: "textDocument/signatureHelp",
					params: {
						textDocument: { uri },
						position: params.position,
						...(ctx
							? {
									context: {
										triggerKind: ctx.triggerKind ?? 1,
										...(typeof ctx.triggerCharacter === "string" ? { triggerCharacter: ctx.triggerCharacter } : {}),
										isRetrigger: ctx.isRetrigger === true,
									},
								}
							: {}),
					},
				};
			}
			case "codeAction": {
				if (!params.range) return undefined;
				const ctx = isRecord(params.context) ? (params.context as Record<string, unknown>) : undefined;
				return {
					method: "textDocument/codeAction",
					params: {
						textDocument: { uri },
						range: projectRange4(params.range),
						context: {
							diagnostics: Array.isArray(ctx?.diagnostics) ? ctx.diagnostics : [],
							...(Array.isArray(ctx?.only) ? { only: ctx.only } : {}),
						},
					},
				};
			}
			default:
				return undefined;
		}
	}

	async #handleReadTarget(peer: Peer, params: Requests["lsp.read_target"]): Promise<LspReadTargetResult> {
		if (this.#readTargetActive && this.#readTargetQueue.length >= MAX_READ_TARGET_QUEUE) {
			throw new NodeError("busy", "lsp.read_target queue full");
		}
		return await new Promise<LspReadTargetResult>((resolvePromise, rejectPromise) => {
			this.#readTargetQueue.push({ peer, params, resolve: resolvePromise, reject: rejectPromise });
			void this.#drainReadTargetQueue();
		});
	}

	async #drainReadTargetQueue(): Promise<void> {
		if (this.#readTargetActive) return;
		const next = this.#readTargetQueue.shift();
		if (!next) return;
		this.#readTargetActive = true;
		try {
			const res = await this.#executeReadTarget(next.peer, next.params);
			next.resolve(res);
		} catch (error) {
			next.reject(error);
		} finally {
			this.#readTargetActive = false;
			if (this.#readTargetQueue.length > 0 && !this.#disposed) {
				void this.#drainReadTargetQueue();
			}
		}
	}

	async #executeReadTarget(peer: Peer, params: Requests["lsp.read_target"]): Promise<LspReadTargetResult> {
		const canonicalPath = resolveRealPathForPolicy(params.path);
		const toolsLspReal = resolveRealPathForPolicy(this.#options.paths.toolsLspDir);
		const isUnderToolsLsp = inside(canonicalPath, toolsLspReal);

		// Host-mode `lsp.read_target` NEVER awaits `installer.ready`!
		if (isUnderToolsLsp && this.#installer) {
			await this.#installer.ready;
		}

		// Validate canonicalPath sits inside an active server's readableTargetRoots OR managed roots
		let allowed = false;
		let generationId: string | undefined;
		for (const server of this.#servers.values()) {
			if (server.readableTargetRoots.some((root) => inside(canonicalPath, root))) {
				allowed = true;
				if (isUnderToolsLsp && server.generationId) generationId = server.generationId;
				break;
			}
		}
		if (!allowed && isUnderToolsLsp && this.#installer?.getReadableManagedRoots) {
			for (const entry of this.#installer.getReadableManagedRoots()) {
				if (inside(canonicalPath, entry.root)) {
					allowed = true;
					generationId = entry.generationId;
					break;
				}
			}
		}
		if (!allowed) {
			throw new NodeError("permission_denied", `path is not an allowed read-only LSP target: ${canonicalPath}`);
		}

		const readLease = isUnderToolsLsp ? this.#installer?.acquireReadLease?.(canonicalPath) : undefined;
		if (readLease?.generationId) generationId = readLease.generationId;

		try {
			const startLine = params.startLine ?? 1;
			const maxLines = params.maxLines ?? 2_000;
			const maxJsonBytes = Math.min(LSP_LIMITS.maxOpenChangeJsonBytes, this.#options.effectiveProducerBudget(peer));
			const baseOverhead = utf8Length(
				JSON.stringify({
					path: canonicalPath,
					startLine,
					endLine: startLine + maxLines,
					totalLines: 1_000_000,
					text: "",
					truncated: true,
					lineTruncated: true,
					...(generationId ? { generationId } : {}),
					readOnly: true,
				}),
			);
			const textJsonBudget = Math.max(0, maxJsonBytes - baseOverhead);

			const handle = await fsOpen(canonicalPath, "r");
			try {
				const st = await handle.stat();
				if (!st.isFile()) {
					throw new NodeError("not_found", `target is not a regular file: ${canonicalPath}`);
				}

				const CHUNK = 64 * KiB;
				const buf = Buffer.allocUnsafe(CHUNK);
				let totalScanned = 0;
				let reachedEof = false;
				let lineNum = 1;
				let carry = "";
				const collected: string[] = [];
				let collectedRawBytes = 0;
				let truncated = false;
				let lineTruncated = false;
				let stoppedCollecting = false;
				let sawStartLine = startLine === 1;

				const acceptLine = (rawLine: string) => {
					const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
					if (lineNum >= startLine && !stoppedCollecting) {
						sawStartLine = true;
						if (collected.length >= maxLines) {
							truncated = true;
							stoppedCollecting = true;
						} else {
							const sepBytes = collected.length > 0 ? 1 : 0;
							const lineBytes = utf8Length(clean);
							if (collectedRawBytes + sepBytes + lineBytes <= LSP_LIMITS.maxRawTextBytes) {
								const candidateText = collected.length > 0 ? `${collected.join("\n")}\n${clean}` : clean;
								if (utf8Length(JSON.stringify(candidateText)) <= textJsonBudget) {
									collected.push(clean);
									collectedRawBytes += sepBytes + lineBytes;
								} else if (collected.length === 0) {
									// Single oversized line -> truncate line cleanly
									const fit = this.#fitSingleLineToJsonBudget(clean, Math.min(LSP_LIMITS.maxRawTextBytes, textJsonBudget));
									collected.push(fit);
									collectedRawBytes = utf8Length(fit);
									lineTruncated = true;
									truncated = true;
									stoppedCollecting = true;
								} else {
									truncated = true;
									stoppedCollecting = true;
								}
							} else if (collected.length === 0) {
								const fit = this.#fitSingleLineToJsonBudget(clean, Math.min(LSP_LIMITS.maxRawTextBytes, textJsonBudget));
								collected.push(fit);
								collectedRawBytes = utf8Length(fit);
								lineTruncated = true;
								truncated = true;
								stoppedCollecting = true;
							} else {
								truncated = true;
								stoppedCollecting = true;
							}
						}
					}
					lineNum++;
				};

				const decoder = new TextDecoder("utf-8", { fatal: true });
				while (totalScanned < MAX_READ_TARGET_SCAN_BYTES) {
					const toRead = Math.min(CHUNK, MAX_READ_TARGET_SCAN_BYTES - totalScanned);
					const { bytesRead } = await handle.read(buf, 0, toRead, totalScanned);
					if (bytesRead === 0) {
						reachedEof = true;
						break;
					}
					const slice = buf.subarray(0, bytesRead);
					if (slice.includes(0)) {
						throw new NodeError("unsupported", "read-only LSP target is binary");
					}
					totalScanned += bytesRead;
					let chunkStr: string;
					try {
						chunkStr = decoder.decode(slice, { stream: true });
					} catch {
						throw new NodeError("unsupported", "read-only LSP target is not valid UTF-8");
					}
					const combined = carry + chunkStr;
					let pos = 0;
					for (;;) {
						const nl = combined.indexOf("\n", pos);
						if (nl < 0) break;
						acceptLine(combined.slice(pos, nl));
						pos = nl + 1;
					}
					carry = combined.slice(pos);
					if (!stoppedCollecting && utf8Length(carry) > LSP_LIMITS.maxRawTextBytes && lineNum >= startLine) {
						// Guard against a multi-megabyte single line without newlines
						acceptLine(carry);
						carry = "";
					}
				}

				if (reachedEof) {
					try {
						carry += decoder.decode();
					} catch {
						throw new NodeError("unsupported", "read-only LSP target is not valid UTF-8");
					}
					if (carry.length > 0 || lineNum === 1) {
						acceptLine(carry);
					}
				} else {
					// Check if file ended exactly at MAX_READ_TARGET_SCAN_BYTES
					if (st.size <= totalScanned) {
						reachedEof = true;
						if (carry.length > 0) acceptLine(carry);
					} else {
						truncated = true;
					}
				}

				if (!sawStartLine && !reachedEof) {
					throw new NodeError("too_large", `startLine ${startLine} lies past 16 MiB scan limit`);
				}

				const totalLines = reachedEof ? lineNum - 1 : undefined;
				const text = collected.join("\n");
				const endLine = collected.length > 0 ? startLine + collected.length - 1 : 0;

				return {
					path: canonicalPath,
					startLine,
					endLine,
					...(totalLines !== undefined ? { totalLines } : {}),
					text,
					truncated,
					...(lineTruncated ? { lineTruncated: true } : {}),
					...(generationId ? { generationId } : {}),
					readOnly: true,
				};
			} finally {
				await handle.close();
			}
		} finally {
			readLease?.release();
		}
	}

	#fitSingleLineToJsonBudget(line: string, maxBudget: number): string {
		let hi = Math.min(line.length, maxBudget);
		let lo = 0;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = truncateUtf8(line.slice(0, mid), maxBudget);
			if (utf8Length(JSON.stringify(candidate)) <= maxBudget) {
				lo = mid;
			} else {
				hi = mid - 1;
			}
		}
		return truncateUtf8(line.slice(0, lo), maxBudget);
	}

	async #handleRestart(peer: Peer, params: Requests["lsp.restart"]): Promise<LspRestartResult> {
		this.#assertAdminLive(peer, "lsp.restart");
		const spec = findLspSpecById(params.serverId);
		if (!spec) throw new NodeError("not_found", `unknown LSP server ${params.serverId}`);
		const canonicalRoot = resolveRealPathForPolicy(params.projectRoot);
		assertAllowedLspRoot(canonicalRoot, this.#policy);

		const serverKey = `${spec.serverId}\0${canonicalRoot}`;
		const existing = this.#servers.get(serverKey);
		if (existing) {
			await this.#stopServer(existing, "restart");
		}
		// Reset sticky crash & memory cooldown state on explicit admin restart!
		const history = this.#historyFor(serverKey);
		history.crashTimestamps = [];
		history.stickyCrashed = false;
		history.nextAllowedSpawnAt = 0;
		history.recycleTimestamps = [];
		history.memoryEvictionCount = 0;
		history.memoryCooldownUntil = 0;

		const cfg = effectiveLspConfig(this.#options.config());
		if (cfg.disabledServers.includes(spec.serverId)) {
			throw new NodeError("conflict", `LSP server ${spec.serverId} is disabled`);
		}
		if (spec.trustRequired && !this.#isRootTrusted(canonicalRoot, spec.serverId, cfg.trustedRoots)) {
			throw new NodeError("forbidden", `project root ${canonicalRoot} is not trusted for ${spec.serverId}`);
		}

		// Re-verify live admin right before side-effect spawn
		this.#assertAdminLive(peer, "lsp.restart");
		const launch = await this.#ensureServerForOpen(peer, spec, canonicalRoot, true, cfg);
		if (!launch.ok) {
			return {
				server: {
					serverId: spec.serverId,
					projectRoot: canonicalRoot,
					state: launch.reply.state,
					openDocs: 0,
				},
			};
		}
		// Await init completion (bounded by initializeTimeoutMs <= 30 s; client has 35 s timeout)
		if (launch.server.initPromise) {
			await launch.server.initPromise.catch(() => {});
		}
		return { server: this.#serverStatus(launch.server) };
	}

	async #handleTrustRoot(peer: Peer, params: Requests["lsp.trust_root"]): Promise<LspTrustRootResult> {
		this.#assertAdminLive(peer, "lsp.trust_root");
		const spec = findLspSpecById(params.serverId);
		if (!spec) throw new NodeError("not_found", `unknown LSP server ${params.serverId}`);
		const canonicalRoot = resolveRealPathForPolicy(params.projectRoot);
		assertAllowedLspRoot(canonicalRoot, this.#policy);

		const currentConfig = this.#options.config();
		const rawLsp: NodeLspConfig =
			currentConfig.lsp && typeof currentConfig.lsp === "object" && !Array.isArray(currentConfig.lsp)
				? structuredClone(currentConfig.lsp)
				: {};
		const eff = effectiveLspConfig(currentConfig);
		let nextTrusted = [...eff.trustedRoots];

		if (params.trusted) {
			let devStr: string | undefined;
			let inoStr: string | undefined;
			let birthtimeMs: number | undefined;
			try {
				const st = statSync(canonicalRoot, { bigint: true });
				devStr = String(st.dev);
				inoStr = String(st.ino);
				if (process.platform === "darwin" && typeof st.birthtimeMs === "bigint") {
					birthtimeMs = Number(st.birthtimeMs);
				}
			} catch {
				throw new NodeError("not_found", `project root does not exist: ${canonicalRoot}`);
			}
			const now = this.#now();
			const key = `${canonicalRoot}\0${spec.serverId}`;
			this.#trustedRootLru.set(key, now);
			nextTrusted = nextTrusted.filter((t) => !(t.projectRoot === canonicalRoot && t.serverId === spec.serverId));
			nextTrusted.push({
				projectRoot: canonicalRoot,
				serverId: spec.serverId,
				trustedAt: now,
				...(devStr !== undefined ? { rootDev: devStr } : {}),
				...(inoStr !== undefined ? { rootIno: inoStr } : {}),
				...(birthtimeMs !== undefined ? { rootBirthtimeMs: birthtimeMs } : {}),
			});
			// Cap at 64 entries evicting LRU
			while (nextTrusted.length > 64) {
				let oldestIdx = 0;
				let oldestAt = Number.POSITIVE_INFINITY;
				for (let i = 0; i < nextTrusted.length; i++) {
					const e = nextTrusted[i]!;
					const eKey = `${e.projectRoot}\0${e.serverId}`;
					const at = this.#trustedRootLru.get(eKey) ?? e.trustedAt ?? 0;
					if (at < oldestAt) {
						oldestAt = at;
						oldestIdx = i;
					}
				}
				const [evicted] = nextTrusted.splice(oldestIdx, 1);
				if (evicted) this.#trustedRootLru.delete(`${evicted.projectRoot}\0${evicted.serverId}`);
			}
		} else {
			nextTrusted = nextTrusted.filter((t) => !(t.projectRoot === canonicalRoot && t.serverId === spec.serverId));
			this.#trustedRootLru.delete(`${canonicalRoot}\0${spec.serverId}`);
		}

		// Re-verify live admin right before committing config.json
		this.#assertAdminLive(peer, "lsp.trust_root");
		rawLsp.trustedRoots = nextTrusted;
		this.#options.saveConfig({ ...currentConfig, lsp: rawLsp });

		if (!params.trusted && spec.trustRequired) {
			const server = this.#servers.get(`${spec.serverId}\0${canonicalRoot}`);
			if (server) {
				await this.#stopServer(server, "idle_stop");
			}
		}

		return { projectRoot: canonicalRoot, serverId: spec.serverId, trusted: params.trusted };
	}

	async #handleConfigSet(peer: Peer, params: Requests["lsp.config_set"]): Promise<LspConfigSetResult> {
		this.#assertAdminLive(peer, "lsp.config_set");
		const currentConfig = this.#options.config();
		// Preserve ALL raw/future keys on `config.lsp`; update ONLY explicitly supplied keys!
		const rawLsp: NodeLspConfig =
			currentConfig.lsp && typeof currentConfig.lsp === "object" && !Array.isArray(currentConfig.lsp)
				? structuredClone(currentConfig.lsp)
				: {};

		if (params.installPolicy !== undefined) rawLsp.installPolicy = params.installPolicy;
		if (params.idleMinutes !== undefined) rawLsp.idleMinutes = params.idleMinutes;
		if (params.maxServers !== undefined) rawLsp.maxServers = params.maxServers;
		if (params.disabledServers !== undefined) rawLsp.disabledServers = [...new Set(params.disabledServers)];

		// Re-verify live admin right before committing
		this.#assertAdminLive(peer, "lsp.config_set");
		const nextConfig: Config = { ...currentConfig, lsp: rawLsp };
		this.#options.saveConfig(nextConfig);

		const eff = effectiveLspConfig(nextConfig);
		if (params.disabledServers !== undefined) {
			const disabledSet = new Set(eff.disabledServers);
			const toStop = [...this.#servers.values()].filter((s) => disabledSet.has(s.serverId));
			await Promise.allSettled(toStop.map((s) => this.#stopServer(s, "disabled")));
		}

		return {
			updated: true,
			policy: eff.installPolicy,
			idleMinutes: eff.idleMinutes,
			maxServers: eff.maxServers,
			disabledServers: eff.disabledServers,
		};
	}

	async #handleInstall(peer: Peer, params: Requests["lsp.install"]): Promise<LspInstallResult> {
		this.#assertAdminLive(peer, "lsp.install");
		if (!this.#installer?.install || !this.#installer.isProvisioningSupported()) {
			throw new NodeError("unsupported", "automatic LSP provisioning is not enabled in this build");
		}
		return await this.#installer.install(peer, params.serverId);
	}

	async #handleInstallCancel(peer: Peer, params: Requests["lsp.install_cancel"]): Promise<LspInstallCancelResult> {
		this.#assertAdminLive(peer, "lsp.install_cancel");
		if (!this.#installer?.installCancel || !this.#installer.isProvisioningSupported()) {
			throw new NodeError("unsupported", "automatic LSP provisioning is not enabled in this build");
		}
		return await this.#installer.installCancel(peer, params.serverId);
	}

	async #handleUninstall(peer: Peer, params: Requests["lsp.uninstall"]): Promise<LspUninstallResult> {
		this.#assertAdminLive(peer, "lsp.uninstall");
		if (!this.#installer?.uninstall || !this.#installer.isProvisioningSupported()) {
			throw new NodeError("unsupported", "automatic LSP provisioning is not enabled in this build");
		}
		return await this.#installer.uninstall(peer, params.serverId, params.forceClearQuarantine === true);
	}

	/** Returns true if any active, tearing-down, stuck, or pending-spawn server matches `serverId` (used by GC). */
	hasActiveServer(serverId: string): boolean {
		if ((this.#pendingSpawnServerIds.get(serverId) ?? 0) > 0) return true;
		for (const server of this.#servers.values()) {
			if (server.serverId === serverId) return true;
		}
		for (const server of this.#tearingDownServers) {
			if (server.serverId === serverId) return true;
		}
		for (const stuck of this.#stuckServers) {
			if (stuck.serverId === serverId) return true;
		}
		return false;
	}

	/** Stops all live servers for `serverId` (used by Step 2 `LspInstaller.uninstall` / promotion). */
	async stopServersForId(serverId: string, reason: ServerTeardownKind = "idle_stop"): Promise<void> {
		const matching = [...this.#servers.values()].filter((s) => s.serverId === serverId);
		await Promise.allSettled(matching.map((s) => this.#stopServer(s, reason)));
	}

	/** Resets sticky crash caps for `serverId` after Step 2 `lsp.install` promotes a fresh generation. */
	clearStickyCrashForServerId(serverId: string): void {
		for (const [key, history] of this.#serverHistory.entries()) {
			if (key.startsWith(`${serverId}\0`)) {
				history.crashTimestamps = [];
				history.stickyCrashed = false;
				history.nextAllowedSpawnAt = 0;
			}
		}
	}

	/** Broadcasts an installer progress/state event to `interactedPeers` (used by Step 2 `LspInstaller`). */
	broadcastState(event: LspStateEvent): void {
		this.#broadcastLspState(event);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Server Startup, Direct Detached Spawn, Watchdog, & Initialize Handshake

	async #ensureServerForOpen(
		peer: Peer,
		spec: LspServerSpec,
		projectRoot: string,
		visible: boolean,
		cfg: ReturnType<typeof effectiveLspConfig>,
	): Promise<{ ok: true; server: ServerInstance } | { ok: false; reply: Omit<LspOpenResult, "serverId" | "projectRoot" | "canonicalFilePath"> }> {
		const serverKey = `${spec.serverId}\0${projectRoot}`;
		const existing = this.#servers.get(serverKey);
		if (existing && !existing.tearingDown) {
			return { ok: true, server: existing };
		}
		for (const stuck of this.#stuckServers) {
			if (stuck.serverKey === serverKey) {
				return { ok: false, reply: { status: "deferred", state: "crashed", retryAfterMs: 1_000 } };
			}
		}

		// Only spawn for `visible: true` tabs!
		if (!visible) {
			return { ok: false, reply: { status: "deferred", state: "stopped" } };
		}

		// Resolve host binary first, then managed install second
		const hostBin = await this.#resolveHostBinary(spec, projectRoot);
		const managed = !hostBin ? this.#installer?.resolveManagedServer(spec.serverId) : undefined;
		if (!hostBin && !managed) {
			const catalogEntry = (await this.#buildCatalogEntries(projectRoot)).find((c) => c.serverId === spec.serverId);
			const installAvailable = Boolean(this.#installer?.isProvisioningSupported() && spec.installSupported);
			// Opt-in `"auto"` triggers install ONLY on deliberate visible file-open by a live peer
			if (cfg.installPolicy === "auto" && installAvailable && this.#installer?.install) {
				void this.#installer.install(peer, spec.serverId).catch(() => {});
			}
			return {
				ok: false,
				reply: {
					status: "missing",
					state: "missing",
					installAvailable,
					...(catalogEntry ? { catalogEntry } : {}),
				},
			};
		}

		const now = this.#now();
		const history = this.#historyFor(serverKey);

		// Sticky crash cap (3 crashes in 5 min) -> awaits explicit admin lsp.restart!
		if (history.stickyCrashed) {
			return { ok: false, reply: { status: "deferred", state: "crashed" } };
		}
		if (now < history.nextAllowedSpawnAt) {
			return {
				ok: false,
				reply: { status: "deferred", state: "crashed", retryAfterMs: Math.max(1, history.nextAllowedSpawnAt - now) },
			};
		}
		if (now < history.memoryCooldownUntil) {
			return {
				ok: false,
				reply: {
					status: "memory_pressured",
					state: "memory_pressured",
					retryAfterMs: Math.max(1, history.memoryCooldownUntil - now),
				},
			};
		}
		if (this.#options.hasQueuedAgents?.() || now < this.#queuedAgentCooldownUntil) {
			const retryAfterMs = Math.max(1_000, this.#queuedAgentCooldownUntil - now);
			return { ok: false, reply: { status: "memory_pressured", state: "memory_pressured", retryAfterMs } };
		}

		// Concurrency: at most 1 cold spawn in flight at a time (`pendingSpawns <= 1`)!
		if (this.#pendingSpawns >= 1) {
			return { ok: false, reply: { status: "deferred", state: "stopped", retryAfterMs: 1_000 } };
		}

		// Capacity check: activeServers + stuckServers + pendingSpawns < maxServers
		const occupiedSlots = this.#servers.size + this.#stuckServers.size + this.#pendingSpawns;
		if (occupiedSlots >= cfg.maxServers) {
			// Evict LRU openDocs === 0 -> LRU non-visible -> else `limit`
			const evictable = [...this.#servers.values()]
				.filter((s) => !s.tearingDown && this.#evictionTier(s) < 2)
				.sort((a, b) => this.#evictionTier(a) - this.#evictionTier(b) || a.lastActivityAt - b.lastActivityAt);
			if (evictable.length === 0) {
				throw new NodeError("limit", `at most ${cfg.maxServers} active LSP servers`);
			}
			await this.#stopServer(evictable[0]!, "idle_stop");
			// Re-check after async eviction
			const raced = this.#servers.get(serverKey);
			if (raced && !raced.tearingDown) return { ok: true, server: raced };
			if (this.#pendingSpawns >= 1) {
				return { ok: false, reply: { status: "deferred", state: "stopped", retryAfterMs: 1_000 } };
			}
		}

		// Reserve cold spawn slot & MemoryBudget BEFORE spawning
		this.#pendingSpawns++;
		this.#pendingSpawnServerIds.set(spec.serverId, (this.#pendingSpawnServerIds.get(spec.serverId) ?? 0) + 1);
		let pendingReleased = false;
		const releasePendingSpawn = () => {
			if (!pendingReleased) {
				pendingReleased = true;
				this.#pendingSpawns = Math.max(0, this.#pendingSpawns - 1);
				const prev = this.#pendingSpawnServerIds.get(spec.serverId) ?? 0;
				if (prev <= 1) this.#pendingSpawnServerIds.delete(spec.serverId);
				else this.#pendingSpawnServerIds.set(spec.serverId, prev - 1);
			}
		};

		const requestedReserve = Math.max(MIN_SPAWN_RESERVE_BYTES, history.lastObservedGroupRssBytes);
		let memAdmit: Awaited<ReturnType<MemoryBudget["admitOptionalReservation"]>>;
		try {
			memAdmit = await this.#options.memoryBudget.admitOptionalReservation(requestedReserve, {
				headroomBytes: SPAWN_HEADROOM_BYTES,
				maxAgeMs: 2_000,
				timeoutMs: 1_000,
			});
		} catch (error) {
			releasePendingSpawn();
			throw error;
		}
		if (!memAdmit.ok) {
			releasePendingSpawn();
			const cooldown = this.#recordMemoryCooldown(history);
			return {
				ok: false,
				reply: { status: "memory_pressured", state: "memory_pressured", retryAfterMs: cooldown },
			};
		}

		// Re-check if another caller raced or daemon disposed while awaiting memory sample
		if (this.#disposed) {
			memAdmit.release();
			releasePendingSpawn();
			return { ok: false, reply: { status: "closed", state: "stopped" } };
		}
		const racedAfterMem = this.#servers.get(serverKey);
		if (racedAfterMem && !racedAfterMem.tearingDown) {
			memAdmit.release();
			releasePendingSpawn();
			return { ok: true, server: racedAfterMem };
		}

		const source: "host" | "managed" = hostBin ? "host" : "managed";
		const command = hostBin ? hostBin.command : process.execPath;
		const args = hostBin ? hostBin.args : [managed!.entryPath, ...managed!.args];
		const readableTargetRoots = hostBin ? (hostBin.readableRoots ?? []) : managed!.stdlibRoots;

		// Acquire Step 2 durable lease if managed, else Step 1 host-only random leaseId
		let lease: LspProcessLease;
		try {
			if (managed && this.#installer?.acquireProcessLease) {
				lease = await this.#installer.acquireProcessLease({
					serverId: spec.serverId,
					targetKind: "generation",
					targetDirName: managed.generationId,
				});
			} else {
				lease = {
					leaseId: randomBytes(8).toString("hex"),
					release: () => {},
				};
			}
		} catch (error) {
			memAdmit.release();
			releasePendingSpawn();
			throw error;
		}

		const server: ServerInstance = {
			serverKey,
			serverId: spec.serverId,
			spec,
			projectRoot,
			generation: ++this.#nextServerGen,
			state: "starting",
			source,
			...(managed?.version ? { version: sanitizeOptionalLabel(managed.version, 64) } : {}),
			...(managed?.sdkVersion ? { sdkVersion: sanitizeOptionalLabel(managed.sdkVersion, 64) } : {}),
			...(managed?.updateAvailable ? { updateAvailable: true } : {}),
			...(managed?.generationId ? { generationId: managed.generationId } : {}),
			watchdogExited: false,
			lease,
			syncKind: 2,
			saveSupported: true,
			saveIncludeText: false,
			nextJsonRpcId: 1,
			discardedUpToReqId: 0,
			inFlightRequests: new Map(),
			docVersions: new Map(),
			openDocs: new Map(),
			progressTokens: new Map(),
			lastProgressBroadcastAt: 0,
			startedAt: this.#now(),
			lastActivityAt: this.#now(),
			lastNonProgressStdoutAt: this.#now(),
			unserviceableSince: null,
			consecutiveHealthFailures: 0,
			lastHealthFailureAt: 0,
			otherStdinQueuedBytes: 0,
			stderrChunks: [],
			stderrBytes: 0,
			readableTargetRoots,
			lastObservedGroupRssBytes: history.lastObservedGroupRssBytes,
			reserveRelease: memAdmit.release,
			tearingDown: false,
			physicallyDead: false,
			stuckForProbe: false,
			pendingSpawnReleased: false,
		};

		this.#servers.set(serverKey, server);
		this.#broadcastLspState({
			type: "lsp.state",
			serverId: server.serverId,
			projectRoot: server.projectRoot,
			state: "starting",
			source: server.source,
			...(server.version ? { version: server.version } : {}),
			...(server.sdkVersion ? { sdkVersion: server.sdkVersion } : {}),
			openDocs: 0,
		});

		// Spawn directly detached + minimal `fd 3` watchdog!
		const spawned = this.#spawnServerAndWatchdog(server, command, args, managed?.envExtra);
		if (!spawned) {
			releasePendingSpawn();
			server.pendingSpawnReleased = true;
			await this.#stopServer(server, "crash", "failed to spawn LSP server process");
			return {
				ok: false,
				reply: { status: "deferred", state: "crashed" },
			};
		}

		// Launch initialize -> initialized asynchronously so `lsp.open` returns immediately (`status: "starting"`).
		server.initPromise = this.#runInitializeHandshake(server).finally(() => {
			releasePendingSpawn();
			server.pendingSpawnReleased = true;
		});

		return { ok: true, server };
	}

	#spawnServerAndWatchdog(
		server: ServerInstance,
		command: string,
		args: string[],
		envExtra?: Record<string, string>,
	): boolean {
		this.#ensureWatchdogAndEmptyCwd();
		const env = buildSanitizedLspEnv(process.env, {
			userHome: this.#options.userHome,
			extraEnv: {
				...(envExtra ?? {}),
				PIKA_LSP_LEASE: server.lease!.leaseId,
			},
		});

		let child: ChildProcess;
		try {
			child = spawn(command, args, {
				detached: true,
				cwd: this.#emptyCwd,
				env,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			this.#options.log(`lsp ${server.serverId}: spawn threw: ${error instanceof Error ? error.message : String(error)}`);
			server.physicallyDead = true;
			server.lease?.release();
			return false;
		}

		if (!child.pid) {
			child.on("error", () => {});
			server.physicallyDead = true;
			server.lease?.release();
			return false;
		}

		server.child = child;
		server.pgid = child.pid;
		// Step 2 lease meta update BEFORE spawning watchdog (sole writer!).
		server.lease?.updateMeta?.({ pgid: child.pid, watchdogPid: null, state: "running" });

		// Spawn minimal detached `fd 3` liveness watchdog
		const watchdogArgs = [
			this.#watchdogPath,
			"--pgid",
			String(child.pid),
			"--lease-id",
			server.lease!.leaseId,
			...(server.lease!.leaseFilePath ? ["--lease-file", server.lease!.leaseFilePath] : []),
		];
		const watchdogOpts: SpawnOptions = {
			detached: true,
			cwd: this.#emptyCwd,
			stdio: ["ignore", "ignore", "ignore", "pipe"],
		};

		let watchdog: ChildProcess | undefined;
		try {
			watchdog = this.#options.watchdogSpawnOverride
				? this.#options.watchdogSpawnOverride(watchdogArgs, watchdogOpts)
				: spawn(process.execPath, watchdogArgs, watchdogOpts);
		} catch (error) {
			this.#options.log(`lsp ${server.serverId}: watchdog spawn threw: ${error instanceof Error ? error.message : String(error)}`);
			watchdog = undefined;
		}

		if (!watchdog || !watchdog.pid || !watchdog.stdio[3]) {
			// Watchdog failed to spawn -> zero blind window: tear down child directly immediately!
			watchdog?.kill?.("SIGKILL");
			server.watchdogExited = true;
			void this.#stopServer(server, "crash", "LSP watchdog failed to start");
			return false;
		}

		watchdog.unref?.();
		server.watchdog = watchdog;
		server.watchdogPipe = watchdog.stdio[3] as Writable;
		server.watchdogPipe.on("error", () => {});
		server.lease?.updateMeta?.({ watchdogPid: watchdog.pid });

		server.watchdogExitPromise = new Promise<number | null>((resolveExit) => {
			let done = false;
			const finish = (code: number | null) => {
				if (done) return;
				done = true;
				server.watchdogExited = true;
				resolveExit(code);
				// If watchdog exited unexpectedly while server is NOT tearing down, tear down -pgid directly (ZERO blind window)!
				if (!server.tearingDown && !server.physicallyDead) {
					this.#options.log(`lsp ${server.serverId}: watchdog exited unexpectedly (code=${code}); tearing down server`);
					void this.#stopServer(server, "crash", "LSP watchdog exited unexpectedly");
				}
			};
			watchdog!.once("exit", (code) => finish(code));
			watchdog!.once("error", () => finish(1));
		});

		// Wire strict byte-level stdout parser
		const parser = new LspFrameParser(
			{
				onMessage: (message) => this.#onServerMessage(server, message),
				onSkippedOversized: (bodyBytes) => this.#onServerOversizedFrame(server, bodyBytes),
				onProtocolError: (reason) => {
					this.#options.log(`lsp ${server.serverId}: framing protocol error: ${reason}`);
					void this.#stopServer(server, "crash", `LSP framing error: ${reason}`);
				},
			},
			{
				idleTimeoutMs: this.#options.frameIdleTimeoutMs,
				maxFrameDurationMs: this.#options.frameMaxDurationMs,
			},
		);
		server.parser = parser;

		child.stdout?.on("data", (chunk: Buffer) => {
			if (!server.tearingDown) parser.push(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			this.#appendStderrTail(server, chunk);
		});
		child.stdin?.on("error", (err) => {
			if (!server.tearingDown) {
				this.#options.log(`lsp ${server.serverId}: stdin error: ${err.message}`);
				void this.#stopServer(server, "crash", `LSP stdin error: ${err.message}`);
			}
		});
		child.once("error", (err) => {
			if (!server.tearingDown) {
				this.#options.log(`lsp ${server.serverId}: child error: ${err.message}`);
				void this.#stopServer(server, "crash", `LSP spawn/process error: ${err.message}`);
			}
		});
		child.once("exit", (code, signal) => {
			if (!server.tearingDown) {
				// Even unsolicited `exit 0` after `ready` (or during `starting`) is classified as an unexpected crash!
				const detail = signal ? `LSP exited with signal ${signal}` : `LSP exited unexpectedly with code ${code ?? "null"}`;
				this.#options.log(`lsp ${server.serverId}: ${detail}`);
				void this.#stopServer(server, "crash", detail);
			}
		});

		return true;
	}

	async #runInitializeHandshake(server: ServerInstance): Promise<void> {
		const timeoutMs = this.#options.initializeTimeoutMs ?? 30_000;
		const rootUri = pathToFileURL(server.projectRoot).href;
		const initId = server.nextJsonRpcId++;
		const initPayload = {
			jsonrpc: "2.0",
			id: initId,
			method: "initialize",
			params: {
				processId: process.pid,
				clientInfo: { name: "pika-node" },
				rootUri,
				workspaceFolders: [{ uri: rootUri, name: basename(server.projectRoot) || server.projectRoot }],
				capabilities: {
					general: { positionEncodings: ["utf-16"] },
					textDocument: {
						synchronization: { dynamicRegistration: false, didSave: true },
						publishDiagnostics: {
							relatedInformation: true,
							tagSupport: { valueSet: [1, 2] },
							versionSupport: true,
						},
						completion: {
							completionItem: {
								snippetSupport: true,
								resolveSupport: { properties: ["documentation", "detail"] },
								insertReplaceSupport: true,
							},
						},
						hover: { contentFormat: ["markdown", "plaintext"] },
						definition: { linkSupport: true },
						typeDefinition: { linkSupport: true },
						signatureHelp: {},
						references: {},
						codeAction: {
							codeActionLiteralSupport: {
								codeActionKind: { valueSet: ["quickfix", "refactor", "source.organizeImports"] },
							},
						},
					},
					window: { workDoneProgress: true },
					workspace: {
						configuration: true,
						didChangeWatchedFiles: { dynamicRegistration: false },
					},
				},
			},
		};

		try {
			const initResult = await new Promise<unknown>((resolveInit, rejectInit) => {
				const timer = setTimeout(() => {
					if (server.pendingInit?.jsonRpcId === initId) {
						server.pendingInit = undefined;
						rejectInit(new Error(`LSP initialize timed out after ${timeoutMs} ms`));
					}
				}, timeoutMs);
				timer.unref?.();
				server.pendingInit = {
					jsonRpcId: initId,
					timer,
					resolve: () => {},
					reject: rejectInit,
				};
				// Store actual typed resolver via closure wrapper
				server.pendingInit.resolve = ((val: unknown) => {
					clearTimeout(timer);
					server.pendingInit = undefined;
					resolveInit(val);
				}) as () => void;

				const frame = encodeLspFrame(initPayload);
				if (!server.child?.stdin || server.child.stdin.destroyed) {
					clearTimeout(timer);
					server.pendingInit = undefined;
					rejectInit(new Error("LSP stdin unavailable for initialize"));
					return;
				}
				server.child.stdin.write(frame);
			});

			if (server.tearingDown || this.#servers.get(server.serverKey) !== server) return;

			// Validate initialize response capabilities
			if (!isRecord(initResult) || !isRecord(initResult.capabilities)) {
				throw new Error("LSP initialize reply missing capabilities");
			}
			const caps = initResult.capabilities;
			if (caps.positionEncoding !== undefined && caps.positionEncoding !== "utf-16") {
				throw new Error(`unsupported LSP positionEncoding: ${String(caps.positionEncoding)}`);
			}

			// Accept BOTH numeric `textDocumentSync` (1 Full / 2 Incremental) and object form!
			let syncKind: 0 | 1 | 2 = 2;
			let saveSupported = true;
			let saveIncludeText = false;
			if (typeof caps.textDocumentSync === "number") {
				if (caps.textDocumentSync === 0) syncKind = 0;
				else if (caps.textDocumentSync === 1) syncKind = 1;
				else if (caps.textDocumentSync === 2) syncKind = 2;
				else syncKind = 1;
			} else if (isRecord(caps.textDocumentSync)) {
				const ch = caps.textDocumentSync.change;
				if (ch === 0) syncKind = 0;
				else if (ch === 1) syncKind = 1;
				else if (ch === 2) syncKind = 2;
				else syncKind = 1;
				if (caps.textDocumentSync.save === false) {
					saveSupported = false;
				} else if (isRecord(caps.textDocumentSync.save)) {
					saveSupported = true;
					saveIncludeText = caps.textDocumentSync.save.includeText === true;
				}
			}
			if (syncKind === 0) {
				throw new Error("LSP server does not support document synchronization (textDocumentSync = 0)");
			}
			server.syncKind = syncKind;
			server.saveSupported = saveSupported;
			server.saveIncludeText = saveIncludeText;

			// Clamp trigger characters (`<= 32` entries each `<= 4` UTF-8 bytes)
			if (isRecord(caps.completionProvider)) {
				server.completionTriggerCharacters = sanitizeTriggerChars(caps.completionProvider.triggerCharacters);
			}
			if (isRecord(caps.signatureHelpProvider)) {
				server.signatureTriggerCharacters = sanitizeTriggerChars(caps.signatureHelpProvider.triggerCharacters);
			}
			if (isRecord(initResult.serverInfo) && typeof initResult.serverInfo.version === "string" && !server.version) {
				server.version = sanitizeOptionalLabel(initResult.serverInfo.version, 64);
			}

			// Send `initialized` notification before any `didOpen`
			const initializedFrame = encodeLspFrame({ jsonrpc: "2.0", method: "initialized", params: {} });
			if (!server.child?.stdin || server.child.stdin.destroyed) {
				throw new Error("LSP stdin closed before initialized notification");
			}
			server.child.stdin.write(initializedFrame);

			// Transition to `"ready"` and arm post-ready reservation release cap (`30 s`)
			server.state = "ready";
			server.readyAt = this.#now();
			server.lastActivityAt = server.readyAt;
			server.lastNonProgressStdoutAt = server.readyAt;
			this.#armPostReadyReserveRelease(server);

			// Flush `didOpen` for all surviving `openedInChild === false` documents using their latest coalesced state!
			await this.#flushColdStartDocs(server);

			if (server.tearingDown || this.#servers.get(server.serverKey) !== server) return;

			this.#broadcastLspState({
				type: "lsp.state",
				serverId: server.serverId,
				projectRoot: server.projectRoot,
				state: "ready",
				source: server.source,
				...(server.version ? { version: server.version } : {}),
				...(server.sdkVersion ? { sdkVersion: server.sdkVersion } : {}),
				...(server.completionTriggerCharacters ? { completionTriggerCharacters: server.completionTriggerCharacters } : {}),
				...(server.signatureTriggerCharacters ? { signatureTriggerCharacters: server.signatureTriggerCharacters } : {}),
				openDocs: server.openDocs.size,
				...(server.pgid ? { pid: server.pgid } : {}),
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.#options.log(`lsp ${server.serverId}: initialize failed: ${msg}`);
			if (!server.tearingDown) {
				await this.#stopServer(server, "crash", msg);
			}
		}
	}

	async #flushColdStartDocs(server: ServerInstance): Promise<void> {
		const docPaths = [...server.openDocs.keys()];
		for (const canonicalFilePath of docPaths) {
			if (server.tearingDown || this.#servers.get(server.serverKey) !== server) return;
			const docKey = `${server.serverKey}\0${canonicalFilePath}`;
			await this.#withDocLane(docKey, async () => {
				if (server.tearingDown || this.#servers.get(server.serverKey) !== server) return;
				const openDoc = server.openDocs.get(canonicalFilePath);
				if (!openDoc || openDoc.openedInChild) return;

				const frame = encodeLspFrame({
					jsonrpc: "2.0",
					method: "textDocument/didOpen",
					params: {
						textDocument: {
							uri: openDoc.uri,
							languageId: openDoc.languageId,
							version: openDoc.serverDocVersion,
							text: openDoc.lastText,
						},
					},
				});
				const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
				if (!admitted) {
					// Close ONLY this doc locally with `resync_required` without killing unrelated docs!
					this.#dropSingleDocInLane(server, openDoc, "resync_required");
					return;
				}
				if (server.tearingDown || server.openDocs.get(canonicalFilePath) !== openDoc) return;
				openDoc.openedInChild = true;
			});
		}
	}

	#armPostReadyReserveRelease(server: ServerInstance): void {
		if (!server.reserveRelease) return;
		if (server.postReadyReserveTimer) clearTimeout(server.postReadyReserveTimer);
		server.postReadyReserveTimer = setTimeout(() => {
			server.postReadyReserveTimer = undefined;
			if (!server.tearingDown && server.state === "ready" && server.reserveRelease) {
				const release = server.reserveRelease;
				server.reserveRelease = undefined;
				release();
				this.#options.notifyMemoryReclaimed?.();
			}
		}, this.#options.postReadyReserveCapMs ?? 30_000);
		server.postReadyReserveTimer.unref?.();
	}

	#maybeReleasePostReadyReserveEarly(server: ServerInstance): void {
		if (server.tearingDown || server.state !== "ready" || !server.reserveRelease) return;
		if (server.postReadyReserveTimer) {
			clearTimeout(server.postReadyReserveTimer);
			server.postReadyReserveTimer = undefined;
		}
		const release = server.reserveRelease;
		server.reserveRelease = undefined;
		void this.#options.memoryBudget.ensureFreshSample(0, 1_000).finally(() => {
			release();
			this.#options.notifyMemoryReclaimed?.();
		});
	}

	// -----------------------------------------------------------------------------------------------------------
	// Incoming LSP JSON-RPC Messages, Diagnostics Pool, & Health Tracking

	#onServerMessage(server: ServerInstance, raw: unknown): void {
		if (server.tearingDown || !isRecord(raw)) return;
		const now = this.#now();

		// Response to a client request (has `id`, no `method`)
		if (("result" in raw || "error" in raw) && !("method" in raw) && typeof raw.id === "number") {
			server.lastNonProgressStdoutAt = now;
			// Initialize response
			if (server.pendingInit && server.pendingInit.jsonRpcId === raw.id) {
				const pending = server.pendingInit;
				if ("error" in raw && raw.error) {
					clearTimeout(pending.timer);
					server.pendingInit = undefined;
					const errMsg = isRecord(raw.error) && typeof raw.error.message === "string" ? raw.error.message : "initialize error";
					pending.reject(new Error(errMsg));
				} else {
					(pending.resolve as unknown as (v: unknown) => void)(raw.result);
				}
				return;
			}

			// Discard responses superseded by oversized-frame skip (`discardedUpToReqId`)
			if (raw.id <= server.discardedUpToReqId) return;

			const rpc = server.inFlightRequests.get(raw.id);
			if (!rpc || rpc.settled) return;
			server.inFlightRequests.delete(raw.id);
			clearTimeout(rpc.timer);
			if (rpc.cancelTimer) clearTimeout(rpc.cancelTimer);
			rpc.settled = true;

			if ("error" in raw && raw.error) {
				const code = isRecord(raw.error) ? raw.error.code : undefined;
				// LSP RequestCancelled (-32800) / ContentModified (-32801)
				const reason = code === -32800 ? "cancelled" : code === -32801 ? "stale" : "server_error";
				rpc.resolve({ ok: false, reason });
			} else {
				// Actual successful request response resets health & degrades back to ready!
				this.#onServerServiceableProgress(server);
				rpc.resolve({ ok: true, value: raw.result });
			}
			return;
		}

		// Server -> Client Request (has BOTH `method` and `id`)
		if (typeof raw.method === "string" && ("id" in raw && raw.id !== undefined && raw.id !== null)) {
			server.lastNonProgressStdoutAt = now;
			this.#handleServerRequest(server, raw.id, raw.method, raw.params);
			return;
		}

		// Server -> Client Notification (has `method`, no `id`)
		if (typeof raw.method === "string") {
			if (raw.method === "$/progress") {
				this.#handleProgressNotification(server, raw.params);
			} else {
				server.lastNonProgressStdoutAt = now;
				if (server.unserviceableSince === null || now - server.unserviceableSince <= (this.#options.unserviceableMaxMs ?? 180_000)) {
					server.consecutiveHealthFailures = 0;
				}
				if (raw.method === "textDocument/publishDiagnostics") {
					this.#handlePublishDiagnostics(server, raw.params);
				}
			}
		}
	}

	#onServerServiceableProgress(server: ServerInstance): void {
		server.unserviceableSince = null;
		server.consecutiveHealthFailures = 0;
		const history = this.#historyFor(server.serverKey);
		history.memoryEvictionCount = 0;
		this.#maybeReleasePostReadyReserveEarly(server);

		if (server.state === "degraded") {
			server.state = "ready";
			this.#broadcastLspState({
				type: "lsp.state",
				serverId: server.serverId,
				projectRoot: server.projectRoot,
				state: "ready",
				source: server.source,
				...(server.version ? { version: server.version } : {}),
				...(server.sdkVersion ? { sdkVersion: server.sdkVersion } : {}),
				...(server.completionTriggerCharacters ? { completionTriggerCharacters: server.completionTriggerCharacters } : {}),
				...(server.signatureTriggerCharacters ? { signatureTriggerCharacters: server.signatureTriggerCharacters } : {}),
				openDocs: server.openDocs.size,
				...(server.pgid ? { pid: server.pgid } : {}),
			});
		}
	}

	#handleServerRequest(server: ServerInstance, id: unknown, method: string, params: unknown): void {
		let reply: object;
		if (method === "workspace/configuration") {
			const items = isRecord(params) && Array.isArray(params.items) ? params.items : [];
			const values = items.map((item) => {
				const section = isRecord(item) && typeof item.section === "string" ? item.section : "";
				return this.#lookupWorkspaceConfig(server, section);
			});
			reply = { jsonrpc: "2.0", id, result: values };
		} else if (method === "window/workDoneProgress/create") {
			const token = isRecord(params) && (typeof params.token === "string" || typeof params.token === "number")
				? String(params.token)
				: undefined;
			if (token) {
				this.#trackProgressToken(server, token);
			}
			reply = { jsonrpc: "2.0", id, result: null };
		} else if (method === "client/registerCapability") {
			reply = { jsonrpc: "2.0", id, result: null };
		} else if (method === "workspace/applyEdit") {
			reply = { jsonrpc: "2.0", id, result: { applied: false, failureReason: "unsupported" } };
		} else {
			reply = { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
		}
		if (server.child?.stdin && !server.child.stdin.destroyed) {
			server.child.stdin.write(encodeLspFrame(reply));
		}
	}

	#lookupWorkspaceConfig(server: ServerInstance, section: string): unknown {
		const rootObj: Record<string, unknown> = structuredClone(server.spec.workspaceConfiguration);
		if (server.serverId === "rust-analyzer") {
			rootObj.cargo = { ...(isRecord(rootObj.cargo) ? rootObj.cargo : {}), targetDir: join(server.projectRoot, "target", "rust-analyzer") };
		}
		if (!section) return rootObj;
		let cur: unknown = rootObj;
		for (const part of section.split(".")) {
			if (!isRecord(cur) || !(part in cur)) return null;
			cur = cur[part];
		}
		return cur;
	}

	#trackProgressToken(server: ServerInstance, token: string): void {
		const now = this.#now();
		if (server.progressTokens.has(token)) {
			server.progressTokens.get(token)!.lastReportAt = now;
			return;
		}
		if (server.progressTokens.size >= MAX_PROGRESS_TOKENS) {
			const oldest = server.progressTokens.keys().next().value;
			if (oldest !== undefined) server.progressTokens.delete(oldest);
		}
		server.progressTokens.set(token, { startedAt: now, lastReportAt: now });
	}

	#handleProgressNotification(server: ServerInstance, params: unknown): void {
		if (!isRecord(params)) return;
		const token =
			typeof params.token === "string" || typeof params.token === "number" ? String(params.token) : undefined;
		const val = isRecord(params.value) ? params.value : undefined;
		if (!token || !val) return;
		const now = this.#now();
		const kind = val.kind;

		if (kind === "begin") {
			this.#trackProgressToken(server, token);
			const title = sanitizeOptionalLabel(val.title, 64) ?? "indexing";
			this.#queueProgressBroadcast(server, { phase: title });
		} else if (kind === "report") {
			const existing = server.progressTokens.get(token);
			if (existing) existing.lastReportAt = now;
			else this.#trackProgressToken(server, token);
			const phase = sanitizeOptionalLabel(val.message, 64) ?? "indexing";
			const pct = typeof val.percentage === "number" && Number.isFinite(val.percentage) ? Math.max(0, Math.min(100, Math.floor(val.percentage))) : undefined;
			this.#queueProgressBroadcast(server, {
				phase,
				...(pct !== undefined ? { bytesDone: pct, bytesTotal: 100 } : {}),
			});
		} else if (kind === "end") {
			server.progressTokens.delete(token);
		}
	}

	#queueProgressBroadcast(server: ServerInstance, progress: { phase: string; bytesDone?: number; bytesTotal?: number }): void {
		server.latestProgress = progress;
		const throttleMs = this.#options.progressThrottleMs ?? 250;
		const now = this.#now();
		const elapsed = now - server.lastProgressBroadcastAt;
		const emit = () => {
			server.pendingProgressTimer = undefined;
			if (server.tearingDown || !server.latestProgress) return;
			const p = server.latestProgress;
			server.latestProgress = undefined;
			server.lastProgressBroadcastAt = this.#now();
			this.#broadcastLspState({
				type: "lsp.state",
				serverId: server.serverId,
				projectRoot: server.projectRoot,
				state: server.state,
				source: server.source,
				progress: p,
				openDocs: server.openDocs.size,
				...(server.pgid ? { pid: server.pgid } : {}),
			});
		};
		if (elapsed >= throttleMs) {
			if (server.pendingProgressTimer) {
				clearTimeout(server.pendingProgressTimer);
				server.pendingProgressTimer = undefined;
			}
			emit();
		} else if (!server.pendingProgressTimer) {
			server.pendingProgressTimer = setTimeout(emit, throttleMs - elapsed);
			server.pendingProgressTimer.unref?.();
		}
	}

	#hasBoundedActiveProgressToken(server: ServerInstance, now: number): boolean {
		for (const [token, info] of server.progressTokens.entries()) {
			if (now - info.startedAt > PROGRESS_TOKEN_MAX_AGE_MS) {
				server.progressTokens.delete(token);
				continue;
			}
			if (now - info.lastReportAt <= PROGRESS_TOKEN_ACTIVE_WINDOW_MS) {
				return true;
			}
		}
		return false;
	}

	#onServerOversizedFrame(server: ServerInstance, bodyBytes: number): void {
		this.#options.log(`lsp ${server.serverId}: skipped oversized server frame (${bodyBytes} bytes)`);
		let maxReqId = server.discardedUpToReqId;
		for (const [id, rpc] of [...server.inFlightRequests.entries()]) {
			if (id > maxReqId) maxReqId = id;
			server.inFlightRequests.delete(id);
			clearTimeout(rpc.timer);
			if (rpc.cancelTimer) clearTimeout(rpc.cancelTimer);
			if (!rpc.settled) {
				rpc.settled = true;
				rpc.resolve({ ok: false, reason: "too_large" });
			}
		}
		server.discardedUpToReqId = maxReqId;
		if (server.state === "ready") {
			server.state = "degraded";
		}
		this.#broadcastLspState({
			type: "lsp.state",
			serverId: server.serverId,
			projectRoot: server.projectRoot,
			state: "degraded",
			source: server.source,
			error: truncateUtf8(redactSecrets("oversized server message skipped"), 1_024),
			openDocs: server.openDocs.size,
			...(server.pgid ? { pid: server.pgid } : {}),
		});
	}

	#handlePublishDiagnostics(server: ServerInstance, params: unknown): void {
		if (!isRecord(params) || typeof params.uri !== "string" || !Array.isArray(params.diagnostics)) return;
		const uri = params.uri;
		let canonicalPath: string;
		try {
			canonicalPath = resolveRealPathForPolicy(fileURLToPath(uri));
		} catch {
			return;
		}
		const openDoc = server.openDocs.get(canonicalPath);
		if (!openDoc || !openDoc.openedInChild) return;

		const hasVersion = typeof params.version === "number" && Number.isSafeInteger(params.version);
		if (hasVersion) {
			if (params.version !== openDoc.serverDocVersion) return;
		} else {
			// Unversioned: drop while `dispatchPendingCount > 0`
			if (openDoc.dispatchPendingCount > 0) return;
		}

		// Valid publishDiagnostics resets health failures & unserviceableSince!
		this.#onServerServiceableProgress(server);

		const uriCtx: OutboundUriPolicy = {
			policy: this.#policy,
			readableTargetRoots: server.readableTargetRoots,
		};
		const { diagnostics, totalCount } = normalizeRawDiagnostics(params.diagnostics, uriCtx);
		const diagPubSeq = ++openDoc.lastDiagPubSeq;
		openDoc.diagnosticsEvicted = false;

		const header: Omit<LspDiagnosticsEvent, "diagnostics" | "totalCount" | "truncated"> = {
			type: "lsp.diagnostics",
			projectRoot: server.projectRoot,
			filePath: openDoc.canonicalFilePath,
			serverId: server.serverId,
			docInstanceId: openDoc.docInstanceId,
			serverDocVersion: openDoc.serverDocVersion,
			diagPubSeq,
			docHash: openDoc.lastHash,
			...(!hasVersion ? { unversioned: true } : {}),
		};
		const packed = packDiagnosticsEvent(header, diagnostics, totalCount, LSP_LIMITS.maxDiagnosticsJsonBytes);

		// Replace previous cached entry & any stale pending refs for this doc
		this.#clearDocDiagnostics(openDoc);

		const cacheable = hasVersion || server.spec.unversionedDiagnosticsFallback;
		const eventId = ++this.#nextDiagEventId;
		const pendingSubs = new Set<SubscriberKey>();
		for (const [sKey, sub] of openDoc.subscribers.entries()) {
			if (sub.ackHash === openDoc.lastHash) {
				sub.pendingDiagId = eventId;
				pendingSubs.add(sKey);
			}
		}

		const entry: DiagPoolEntry = {
			eventId,
			docKey: openDoc.docKey,
			serverKey: server.serverKey,
			diagPubSeq,
			event: packed.event,
			bytes: packed.bytes,
			inCache: cacheable,
			pendingSubscribers: pendingSubs,
			lastTouchedAt: this.#now(),
		};

		if (cacheable || pendingSubs.size > 0) {
			this.#insertDiagPoolEntry(entry);
			if (cacheable) {
				openDoc.cachedDiagId = eventId;
			}
			// Attempt immediate delivery (subject to per-peer throttle & buffered deferral)
			for (const sKey of [...pendingSubs]) {
				const sub = openDoc.subscribers.get(sKey);
				if (sub) {
					this.#tryDeliverPendingDiag(sub.peer);
				}
			}
		}
	}

	#insertDiagPoolEntry(entry: DiagPoolEntry): void {
		// Evict deterministically while `diagPoolBytes + entry.bytes > 8 MiB`
		while (this.#diagPoolBytes + entry.bytes > MAX_DIAG_POOL_BYTES && this.#diagPool.size > 0) {
			const victim = this.#selectDiagPoolVictim();
			if (!victim) break;
			this.#evictDiagPoolEntry(victim);
		}
		this.#diagPool.set(entry.eventId, entry);
		this.#diagPoolBytes += entry.bytes;
	}

	#selectDiagPoolVictim(): DiagPoolEntry | undefined {
		let best: DiagPoolEntry | undefined;
		let bestRank = Number.POSITIVE_INFINITY;
		let bestTime = Number.POSITIVE_INFINITY;

		for (const entry of this.#diagPool.values()) {
			const server = this.#servers.get(entry.serverKey);
			const openDoc = server ? this.#findDocByKey(server, entry.docKey) : undefined;
			let isVisible = false;
			if (openDoc) {
				for (const sub of openDoc.subscribers.values()) {
					if (sub.visible) {
						isVisible = true;
						break;
					}
				}
			}
			const hasPending = entry.pendingSubscribers.size > 0;
			// Tier order: (0) non-visible + no pending, (1) non-visible + pending, (2) visible + no pending, (3) visible + pending
			const rank = (isVisible ? 2 : 0) + (hasPending ? 1 : 0);
			if (rank < bestRank || (rank === bestRank && entry.lastTouchedAt < bestTime)) {
				best = entry;
				bestRank = rank;
				bestTime = entry.lastTouchedAt;
			}
		}
		return best;
	}

	#evictDiagPoolEntry(victim: DiagPoolEntry): void {
		this.#diagPool.delete(victim.eventId);
		this.#diagPoolBytes = Math.max(0, this.#diagPoolBytes - victim.bytes);

		const server = this.#servers.get(victim.serverKey);
		const openDoc = server ? this.#findDocByKey(server, victim.docKey) : undefined;
		if (openDoc) {
			if (openDoc.cachedDiagId === victim.eventId) {
				openDoc.cachedDiagId = undefined;
				openDoc.diagnosticsEvicted = true;
			}
			for (const sKey of victim.pendingSubscribers) {
				const sub = openDoc.subscribers.get(sKey);
				if (sub && sub.pendingDiagId === victim.eventId) {
					sub.pendingDiagId = undefined;
					this.#emitDocState(
						sub,
						server!,
						openDoc,
						sKey === openDoc.ownerKey,
						sub.ackHash === openDoc.lastHash,
						"diagnostics_evicted",
					);
				}
			}
		}
		victim.pendingSubscribers.clear();
	}

	#clearDocDiagnostics(openDoc: OpenDocState): void {
		if (openDoc.cachedDiagId !== undefined) {
			const cached = this.#diagPool.get(openDoc.cachedDiagId);
			if (cached) {
				cached.inCache = false;
				if (cached.pendingSubscribers.size === 0) {
					this.#diagPool.delete(cached.eventId);
					this.#diagPoolBytes = Math.max(0, this.#diagPoolBytes - cached.bytes);
				}
			}
			openDoc.cachedDiagId = undefined;
		}
		for (const [sKey, sub] of openDoc.subscribers.entries()) {
			this.#clearSubscriberPendingDiag(sub, sKey);
		}
	}

	#clearSubscriberPendingDiag(sub: SubscriberState, sKey: SubscriberKey): void {
		if (sub.pendingDiagId === undefined) return;
		const entry = this.#diagPool.get(sub.pendingDiagId);
		sub.pendingDiagId = undefined;
		if (!entry) return;
		entry.pendingSubscribers.delete(sKey);
		if (!entry.inCache && entry.pendingSubscribers.size === 0) {
			this.#diagPool.delete(entry.eventId);
			this.#diagPoolBytes = Math.max(0, this.#diagPoolBytes - entry.bytes);
		}
	}

	#scheduleCachedDiagnosticsReplay(
		server: ServerInstance,
		openDoc: OpenDocState,
		sub: SubscriberState,
		subKey: SubscriberKey,
	): void {
		const snapServerGen = server.generation;
		const snapDocInstanceId = openDoc.docInstanceId;
		const snapSubIncarnation = sub.subIncarnation;
		const snapPubSeq = openDoc.lastDiagPubSeq;
		const snapCachedId = openDoc.cachedDiagId;
		const snapEvicted = openDoc.diagnosticsEvicted;

		setImmediate(() => {
			if (this.#disposed || sub.peer.closed || server.tearingDown || server.generation !== snapServerGen) return;
			const liveDoc = server.openDocs.get(openDoc.canonicalFilePath);
			if (!liveDoc || liveDoc.docInstanceId !== snapDocInstanceId) return;
			const liveSub = liveDoc.subscribers.get(subKey);
			if (!liveSub || liveSub.subIncarnation !== snapSubIncarnation) return;
			if (liveSub.ackHash !== liveDoc.lastHash) return;
			// Abort replay if a newer publication already arrived!
			if (liveDoc.lastDiagPubSeq !== snapPubSeq) return;

			if (liveDoc.diagnosticsEvicted || snapEvicted) {
				this.#emitDocState(liveSub, server, liveDoc, subKey === liveDoc.ownerKey, true, "diagnostics_evicted");
				return;
			}
			if (snapCachedId === undefined || liveDoc.cachedDiagId !== snapCachedId) return;
			const entry = this.#diagPool.get(snapCachedId);
			if (!entry) {
				this.#emitDocState(liveSub, server, liveDoc, subKey === liveDoc.ownerKey, true, "diagnostics_evicted");
				return;
			}
			liveSub.pendingDiagId = entry.eventId;
			entry.pendingSubscribers.add(subKey);
			this.#tryDeliverPendingDiag(liveSub.peer);
		});
	}

	#tryDeliverPendingDiag(peer: Peer): void {
		if (this.#disposed || peer.closed || !this.#options.isPeerRegistered(peer)) return;
		const bindings = this.#peerBindings.get(peer);
		if (!bindings || bindings.size === 0) return;

		let throttle = this.#peerDiagThrottle.get(peer);
		if (!throttle) {
			throttle = { sentTimestamps: [] };
			this.#peerDiagThrottle.set(peer, throttle);
		}

		// Collect all pending subscribers for this peer, prioritizing `visible === true` first!
		const pendingList: Array<{ server: ServerInstance; openDoc: OpenDocState; sub: SubscriberState; subKey: SubscriberKey; entry: DiagPoolEntry }> = [];
		for (const binding of bindings.values()) {
			const server = this.#servers.get(binding.serverKey);
			const openDoc = server?.openDocs.get(binding.canonicalFilePath);
			const sub = openDoc?.subscribers.get(binding.subKey);
			if (!server || !openDoc || !sub || sub.pendingDiagId === undefined) continue;
			const entry = this.#diagPool.get(sub.pendingDiagId);
			if (!entry) {
				sub.pendingDiagId = undefined;
				continue;
			}
			// Re-verify correlation before sending!
			if (
				server.tearingDown ||
				entry.event.docInstanceId !== openDoc.docInstanceId ||
				entry.event.serverDocVersion !== openDoc.serverDocVersion ||
				sub.ackHash !== openDoc.lastHash ||
				entry.diagPubSeq !== openDoc.lastDiagPubSeq
			) {
				this.#clearSubscriberPendingDiag(sub, binding.subKey);
				continue;
			}
			pendingList.push({ server, openDoc, sub, subKey: binding.subKey, entry });
		}
		if (pendingList.length === 0) return;

		// Visible docs first, then most recently active
		pendingList.sort((a, b) => Number(b.sub.visible) - Number(a.sub.visible) || b.sub.lastActiveAt - a.sub.lastActiveAt);

		const now = this.#now();
		throttle.sentTimestamps = throttle.sentTimestamps.filter((s) => now - s.at < 1_000);
		let windowEvents = throttle.sentTimestamps.length;
		let windowBytes = throttle.sentTimestamps.reduce((n, s) => n + s.bytes, 0);
		let deferredAny = false;

		const peerBudget = Math.min(LSP_LIMITS.maxDiagnosticsJsonBytes, this.#options.effectiveProducerBudget(peer));

		for (const item of pendingList) {
			if (peer.buffered() > DIAG_DEFER_PEER_BUFFERED_BYTES) {
				deferredAny = true;
				break;
			}
			// Re-slice on the fly if this peer has a smaller `effectiveProducerBudget(peer)` than the cached pool entry!
			let eventToSend = item.entry.event;
			let sendBytes = item.entry.bytes;
			if (sendBytes > peerBudget) {
				const resliced = packDiagnosticsEvent(
					{
						type: "lsp.diagnostics",
						projectRoot: item.entry.event.projectRoot,
						filePath: item.entry.event.filePath,
						serverId: item.entry.event.serverId,
						docInstanceId: item.entry.event.docInstanceId,
						serverDocVersion: item.entry.event.serverDocVersion,
						diagPubSeq: item.entry.event.diagPubSeq,
						docHash: item.entry.event.docHash,
						...(item.entry.event.unversioned ? { unversioned: true } : {}),
					},
					item.entry.event.diagnostics,
					item.entry.event.totalCount,
					peerBudget,
				);
				eventToSend = resliced.event;
				sendBytes = resliced.bytes;
			}

			if (windowEvents + 1 > MAX_DIAG_EVENTS_PER_SEC || (windowBytes > 0 && windowBytes + sendBytes > MAX_DIAG_BYTES_PER_SEC)) {
				deferredAny = true;
				break;
			}

			this.#clearSubscriberPendingDiag(item.sub, item.subKey);
			item.entry.lastTouchedAt = now;
			throttle.sentTimestamps.push({ at: now, bytes: sendBytes });
			windowEvents++;
			windowBytes += sendBytes;
			this.#sendValidatedEvent(peer, eventToSend);
		}

		if (deferredAny && !throttle.flushTimer) {
			const oldestAt = throttle.sentTimestamps[0]?.at ?? now;
			const waitMs = Math.max(25, Math.min(250, 1_000 - (now - oldestAt) + 5));
			throttle.flushTimer = setTimeout(() => {
				throttle!.flushTimer = undefined;
				this.#tryDeliverPendingDiag(peer);
			}, waitMs);
			throttle.flushTimer.unref?.();
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// JSON-RPC Request Dispatch, Timeouts, Cancel, & Health Recycle

	async #sendLspJsonRpcRequest(
		server: ServerInstance,
		peer: Peer,
		peerId: number,
		clientRequestId: string,
		method: string,
		params: unknown,
		bodyBytes: number,
	): Promise<{ ok: true; value: unknown } | { ok: false; reason: string }> {
		if (server.tearingDown || !server.child?.stdin || server.child.stdin.destroyed) {
			return { ok: false, reason: "server_stopped" };
		}

		const jsonRpcId = server.nextJsonRpcId++;
		const frame = encodeLspFrame({ jsonrpc: "2.0", id: jsonRpcId, method, params });

		// Admit stdin write before creating pending entry
		const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.stdinDrainTimeoutMs ?? 2_000);
		if (!admitted) {
			throw new NodeError("busy", "LSP stdin backpressure timeout on request");
		}
		if (server.tearingDown) {
			return { ok: false, reason: "server_stopped" };
		}

		const reqTimeoutMs = this.#options.requestTimeoutMs ?? 10_000;
		const startedAt = this.#now();

		return await new Promise<{ ok: true; value: unknown } | { ok: false; reason: string }>((resolveRpc) => {
			const rpc: PendingLspRpc = {
				jsonRpcId,
				peer,
				peerId,
				clientRequestId,
				method,
				startedAt,
				bodyBytes,
				cancelled: false,
				settled: false,
				resolve: resolveRpc,
				timer: setTimeout(() => {
					if (rpc.settled) return;
					rpc.settled = true;
					server.inFlightRequests.delete(jsonRpcId);
					if (rpc.cancelTimer) clearTimeout(rpc.cancelTimer);
					// Send `$/cancelRequest` on timeout!
					this.#sendCancelRequestBestEffort(server, jsonRpcId);
					this.#onRequestTimeoutHealthCheck(server, startedAt);
					resolveRpc({ ok: false, reason: "timeout" });
				}, reqTimeoutMs),
			};
			rpc.timer.unref?.();
			server.inFlightRequests.set(jsonRpcId, rpc);
		});
	}

	#cancelInFlightRpc(server: ServerInstance, rpc: PendingLspRpc, immediateReason?: string): void {
		if (rpc.settled || rpc.cancelled) return;
		rpc.cancelled = true;
		this.#sendCancelRequestBestEffort(server, rpc.jsonRpcId);

		if (immediateReason === "peer_disconnected") {
			rpc.settled = true;
			clearTimeout(rpc.timer);
			if (rpc.cancelTimer) clearTimeout(rpc.cancelTimer);
			server.inFlightRequests.delete(rpc.jsonRpcId);
			rpc.resolve({ ok: false, reason: "cancelled" });
			return;
		}

		const cancelTimeoutMs = this.#options.cancelTimeoutMs ?? 2_000;
		rpc.cancelTimer = setTimeout(() => {
			if (rpc.settled) return;
			rpc.settled = true;
			clearTimeout(rpc.timer);
			server.inFlightRequests.delete(rpc.jsonRpcId);
			rpc.resolve({ ok: false, reason: "cancelled" });
		}, cancelTimeoutMs);
		rpc.cancelTimer.unref?.();
	}

	#sendCancelRequestBestEffort(server: ServerInstance, jsonRpcId: number): void {
		if (server.tearingDown || !server.child?.stdin || server.child.stdin.destroyed) return;
		try {
			server.child.stdin.write(encodeLspFrame({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: jsonRpcId } }));
		} catch {
			// Ignore broken pipe
		}
	}

	#onRequestTimeoutHealthCheck(server: ServerInstance, requestStartedAt: number): void {
		if (server.tearingDown) return;
		const now = this.#now();
		if (server.unserviceableSince === null) {
			server.unserviceableSince = now;
		}
		const initialGraceMs = this.#options.initialLoadGraceMs ?? 45_000;
		const unserviceableMaxMs = this.#options.unserviceableMaxMs ?? 180_000;
		const reqWindowMs = this.#options.requestTimeoutMs ?? 10_000;

		const withinInitialGrace = server.readyAt !== undefined && now - server.readyAt < initialGraceMs;
		const exceededUnserviceableCap = server.unserviceableSince !== null && now - server.unserviceableSince > unserviceableMaxMs;
		const silentWindow =
			!this.#hasBoundedActiveProgressToken(server, now) &&
			server.lastNonProgressStdoutAt < requestStartedAt;

		if (exceededUnserviceableCap || (!withinInitialGrace && silentWindow)) {
			this.#recordIndependentHealthFailure(server, now, reqWindowMs, "LSP server unserviceable / timed out");
		}
	}

	#onZeroDrainStdinStall(server: ServerInstance): void {
		if (server.tearingDown) return;
		const now = this.#now();
		if (server.unserviceableSince === null) {
			server.unserviceableSince = now;
		}
		// Count at most once per independent failure interval (`10 s` default, scaled if requestTimeoutMs shortened in tests)
		const intervalMs = Math.min(10_000, this.#options.requestTimeoutMs ?? 10_000);
		this.#recordIndependentHealthFailure(server, now, intervalMs, "LSP stdin zero-drain wedge");
	}

	#recordIndependentHealthFailure(server: ServerInstance, now: number, intervalMs: number, reason: string): void {
		if (server.lastHealthFailureAt > 0 && now - server.lastHealthFailureAt < intervalMs) {
			return;
		}
		server.lastHealthFailureAt = now;
		server.consecutiveHealthFailures++;
		if (server.consecutiveHealthFailures < 3) return;

		// Enforce `3 / 15 min` recycle cap (excluded from sticky 3 / 5 min crash cap!)
		const history = this.#historyFor(server.serverKey);
		history.recycleTimestamps = history.recycleTimestamps.filter((ts) => now - ts < RECYCLE_WINDOW_MS);
		if (history.recycleTimestamps.length >= MAX_RECYCLES_IN_WINDOW) {
			this.#options.log(`lsp ${server.serverId}: recycle cap (${MAX_RECYCLES_IN_WINDOW}/15m) reached; entering degraded`);
			server.state = "degraded";
			this.#broadcastLspState({
				type: "lsp.state",
				serverId: server.serverId,
				projectRoot: server.projectRoot,
				state: "degraded",
				source: server.source,
				error: truncateUtf8(redactSecrets(reason), 1_024),
				openDocs: server.openDocs.size,
				...(server.pgid ? { pid: server.pgid } : {}),
			});
			return;
		}
		history.recycleTimestamps.push(now);
		this.#options.log(`lsp ${server.serverId}: recycling server after 3 consecutive health failures (${reason})`);
		void this.#stopServer(server, "recycle", reason);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Stdin Backpressure Admission (`4 MiB`, `2 s` drain)

	async #admitAndWriteStdin(server: ServerInstance, payload: Buffer, timeoutMs: number): Promise<boolean> {
		if (payload.length > MAX_STDIN_QUEUE_BYTES) return false;
		const stdin = server.child?.stdin;
		if (!stdin || stdin.destroyed || server.tearingDown) return false;

		const fitsNow = () =>
			!server.tearingDown &&
			!stdin.destroyed &&
			stdin.writableLength + server.otherStdinQueuedBytes + payload.length <= MAX_STDIN_QUEUE_BYTES;

		if (fitsNow()) {
			stdin.write(payload);
			return true;
		}

		// Wait up to `timeoutMs` for `'drain'` without counting our own payload inside `otherStdinQueuedBytes`!
		const initialWritableLength = stdin.writableLength;
		const admitted = await new Promise<boolean>((resolveWait) => {
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				stdin.off("drain", onDrain);
				stdin.off("close", onFail);
				stdin.off("error", onFail);
				resolveWait(ok);
			};
			const onDrain = () => {
				if (fitsNow()) finish(true);
			};
			const onFail = () => finish(false);
			const timer = setTimeout(() => {
				finish(fitsNow());
			}, timeoutMs);
			timer.unref?.();
			stdin.on("drain", onDrain);
			stdin.once("close", onFail);
			stdin.once("error", onFail);
		});

		if (!admitted) {
			// Zero-drain stdin wedge detection (`writableLength > 0` drained ZERO bytes during the wait!)
			if (!server.tearingDown && !stdin.destroyed && initialWritableLength > 0 && stdin.writableLength >= initialWritableLength) {
				this.#onZeroDrainStdinStall(server);
			}
			return false;
		}

		if (server.tearingDown || stdin.destroyed) return false;
		stdin.write(payload);
		return true;
	}

	#writeDidCloseBestEffort(server: ServerInstance, uri: string): void {
		if (server.tearingDown || !server.child?.stdin || server.child.stdin.destroyed) return;
		try {
			server.child.stdin.write(
				encodeLspFrame({
					jsonrpc: "2.0",
					method: "textDocument/didClose",
					params: { textDocument: { uri } },
				}),
			);
		} catch {
			// Ignore
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// Document Teardown, Subscriber Removal, Owner-Departure Disk Revert, & Alias Revalidation

	async #removeSubscriberInLane(serverKey: string, canonicalFilePath: string, subKey: SubscriberKey): Promise<void> {
		const server = this.#servers.get(serverKey);
		const openDoc = server?.openDocs.get(canonicalFilePath);
		if (!server || server.tearingDown || !openDoc) return;
		const sub = openDoc.subscribers.get(subKey);
		if (!sub) return;

		this.#clearSubscriberPendingDiag(sub, subKey);
		openDoc.subscribers.delete(subKey);
		this.#committedSubscribers = Math.max(0, this.#committedSubscribers - 1);

		// Last subscriber departing (`1 -> 0`)
		if (openDoc.subscribers.size === 0) {
			const wasOpenedInChild = openDoc.openedInChild;
			const uri = openDoc.uri;
			this.#clearDocDiagnostics(openDoc);
			server.openDocs.delete(canonicalFilePath);
			this.#committedOpenDocs = Math.max(0, this.#committedOpenDocs - 1);
			this.#committedTextUtf16Bytes = Math.max(0, this.#committedTextUtf16Bytes - openDoc.lastTextUtf16Bytes);
			server.lastActivityAt = this.#now();

			if (!wasOpenedInChild) {
				// Cold-startup local cancel: ZERO `didClose`, server stays alive for sibling docs!
				return;
			}
			const frame = encodeLspFrame({
				jsonrpc: "2.0",
				method: "textDocument/didClose",
				params: { textDocument: { uri } },
			});
			const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.closeStdinTimeoutMs ?? 1_000);
			if (!admitted && !server.tearingDown) {
				// Mandatory teardown if didClose cannot admit stdin within 1 s
				await this.#stopServer(server, "crash", "LSP stdin backpressure timeout on didClose");
			}
			return;
		}

		// Non-owner departed -> nothing else to do
		if (openDoc.ownerKey !== subKey) return;

		// Owner departed while other subscribers remain: promote any matching subscriber immediately!
		for (const [otherKey, otherSub] of openDoc.subscribers.entries()) {
			if (otherSub.ackHash === openDoc.lastHash) {
				openDoc.ownerKey = otherKey;
				openDoc.docEpoch += 1;
				this.#emitDocState(otherSub, server, openDoc, true, true, "ownership_gained");
				return;
			}
		}

		// No matching subscriber: SYNCHRONOUSLY clear ownerKey = null & bump docEpoch += 1 BEFORE releasing docLane!
		openDoc.ownerKey = null;
		openDoc.docEpoch += 1;
		const revertFence = {
			serverGen: server.generation,
			docInstanceId: openDoc.docInstanceId,
			docEpoch: openDoc.docEpoch,
		};
		const docKey = openDoc.docKey;

		// Perform async disk read OUTSIDE `docLane`, then re-enter `docLane` to commit atomically!
		setImmediate(() => {
			void this.#runOwnerlessDiskRevert(serverKey, canonicalFilePath, docKey, revertFence);
		});
	}

	async #runOwnerlessDiskRevert(
		serverKey: string,
		canonicalFilePath: string,
		docKey: string,
		fence: { serverGen: number; docInstanceId: number; docEpoch: number },
	): Promise<void> {
		let diskText: string | undefined;
		let diskBufHash: string | undefined;
		let diskReadable = false;

		try {
			const st = statSync(canonicalFilePath);
			if (st.isFile() && st.size <= LSP_LIMITS.maxRawTextBytes) {
				const rawBytes = await fsReadFile(canonicalFilePath);
				if (rawBytes.length <= LSP_LIMITS.maxRawTextBytes) {
					const decoded = decodeUtf8TextStrict(rawBytes);
					if (decoded !== undefined) {
						const norm = normalizeDiskTextForLsp(decoded);
						if (utf8Length(norm.normalizedText) <= LSP_LIMITS.maxRawTextBytes) {
							diskText = norm.normalizedText;
							diskBufHash = sha256Hex(norm.normalizedText);
							diskReadable = true;
						}
					}
				}
			}
		} catch {
			diskReadable = false;
		}

		await this.#withDocLane(docKey, async () => {
			const server = this.#servers.get(serverKey);
			const openDoc = server?.openDocs.get(canonicalFilePath);
			if (
				!server ||
				server.tearingDown ||
				server.generation !== fence.serverGen ||
				!openDoc ||
				openDoc.docInstanceId !== fence.docInstanceId ||
				openDoc.docEpoch !== fence.docEpoch ||
				openDoc.subscribers.size === 0
			) {
				return;
			}

			// Re-check if any subscriber matches current openDoc.lastHash first
			for (const [otherKey, otherSub] of openDoc.subscribers.entries()) {
				if (otherSub.ackHash === openDoc.lastHash) {
					openDoc.ownerKey = otherKey;
					openDoc.docEpoch += 1;
					this.#emitDocState(otherSub, server, openDoc, true, true, "ownership_gained");
					return;
				}
			}

			if (!diskReadable || diskText === undefined || diskBufHash === undefined) {
				await this.#dropDocAndCloseInLane(server, openDoc, "resync_required");
				return;
			}

			const nextUtf16Bytes = diskText.length * 2;
			const delta = Math.max(0, nextUtf16Bytes - openDoc.lastTextUtf16Bytes);
			if (this.#committedTextUtf16Bytes + this.#pendingTextUtf16Bytes + delta > MAX_TEXT_UTF16_BYTES) {
				await this.#dropDocAndCloseInLane(server, openDoc, "resync_required");
				return;
			}

			let nextOwnerKey: SubscriberKey | null = null;
			for (const [otherKey, otherSub] of openDoc.subscribers.entries()) {
				if (otherSub.ackHash === diskBufHash) {
					nextOwnerKey = otherKey;
					break;
				}
			}
			const ownershipChanged = nextOwnerKey !== null ? 1 : 0;
			const textChanged = diskBufHash !== openDoc.lastHash ? 1 : 0;
			const nextServerDocVersion = textChanged ? this.#peekNextDocVersion(server, openDoc.uri) : openDoc.serverDocVersion;

			if (openDoc.openedInChild && textChanged) {
				const frame = encodeLspFrame({
					jsonrpc: "2.0",
					method: "textDocument/didChange",
					params: {
						textDocument: { uri: openDoc.uri, version: nextServerDocVersion },
						contentChanges: [{ text: diskText }],
					},
				});
				const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.closeStdinTimeoutMs ?? 1_000);
				if (!admitted) {
					await this.#dropDocAndCloseInLane(server, openDoc, "resync_required");
					return;
				}
				if (
					this.#servers.get(serverKey) !== server ||
					server.generation !== fence.serverGen ||
					server.tearingDown ||
					server.openDocs.get(canonicalFilePath)?.docInstanceId !== fence.docInstanceId
				) {
					return;
				}
			}

			if (textChanged) {
				this.#commitDocVersion(server, openDoc.uri, nextServerDocVersion);
				const oldUtf16Bytes = openDoc.lastTextUtf16Bytes;
				openDoc.lastText = diskText;
				openDoc.lastTextUtf16Bytes = nextUtf16Bytes;
				openDoc.lastHash = diskBufHash;
				openDoc.serverDocVersion = nextServerDocVersion;
				this.#committedTextUtf16Bytes = Math.max(0, this.#committedTextUtf16Bytes - oldUtf16Bytes + nextUtf16Bytes);
			}
			openDoc.ownerKey = nextOwnerKey;
			openDoc.docEpoch += textChanged + ownershipChanged;
			openDoc.recentEdits.length = 0;
			this.#clearDocDiagnostics(openDoc);
			openDoc.diagnosticsEvicted = false;

			for (const [otherKey, otherSub] of openDoc.subscribers.entries()) {
				const isOwner = otherKey === nextOwnerKey;
				const inSync = otherSub.ackHash === openDoc.lastHash;
				const reason = isOwner ? "ownership_gained" : "reverted_to_disk";
				this.#emitDocState(otherSub, server, openDoc, isOwner, inSync, reason);
			}
		});
	}

	async #dropDocAndCloseInLane(server: ServerInstance, openDoc: OpenDocState, reason: string): Promise<void> {
		const wasOpenedInChild = openDoc.openedInChild;
		const uri = openDoc.uri;
		this.#dropSingleDocInLane(server, openDoc, reason);
		if (wasOpenedInChild && !server.tearingDown) {
			const frame = encodeLspFrame({
				jsonrpc: "2.0",
				method: "textDocument/didClose",
				params: { textDocument: { uri } },
			});
			const admitted = await this.#admitAndWriteStdin(server, frame, this.#options.closeStdinTimeoutMs ?? 1_000);
			if (!admitted && !server.tearingDown) {
				await this.#stopServer(server, "crash", "LSP stdin timeout on revert didClose");
			}
		}
	}

	#dropSingleDocInLane(server: ServerInstance, openDoc: OpenDocState, reason: string): void {
		this.#clearDocDiagnostics(openDoc);
		for (const [sKey, sub] of openDoc.subscribers.entries()) {
			this.#committedSubscribers = Math.max(0, this.#committedSubscribers - 1);
			const peerMap = this.#peerBindings.get(sub.peer);
			const b = peerMap?.get(sub.bindingId);
			if (b) {
				peerMap!.delete(sub.bindingId);
				if (peerMap!.size === 0) this.#peerBindings.delete(sub.peer);
				this.#removeAliasIndexForBinding(b);
			}
			this.#clearResolveStashForBinding(sKey);
			this.#emitDocState(sub, server, openDoc, false, false, reason);
		}
		openDoc.subscribers.clear();
		server.openDocs.delete(openDoc.canonicalFilePath);
		this.#committedOpenDocs = Math.max(0, this.#committedOpenDocs - 1);
		this.#committedTextUtf16Bytes = Math.max(0, this.#committedTextUtf16Bytes - openDoc.lastTextUtf16Bytes);
	}

	#emitDocState(
		sub: SubscriberState,
		server: ServerInstance,
		openDoc: OpenDocState,
		isOwner: boolean,
		inSync: boolean,
		reason: string,
	): void {
		const event: LspDocStateEvent = {
			type: "lsp.doc_state",
			projectRoot: server.projectRoot,
			filePath: sub.rawFilePath,
			bindingId: sub.bindingId,
			docInstanceId: openDoc.docInstanceId,
			serverDocVersion: openDoc.serverDocVersion,
			isOwner,
			inSync,
			currentBufHash: openDoc.lastHash,
			reason,
		};
		this.#sendValidatedEvent(sub.peer, event);
	}

	/**
	 * Cross-peer symlink-chain revalidation (RFC-011 §4.1.2 #1):
	 * Normalizes `triggerPath` both lexically and via parent-realpath, finds every binding whose
	 * `watchedSymlinkPaths` matches or shares a directory prefix, re-runs `resolveRealPathForPolicy`,
	 * invalidates matching `inLaneDocKey` bindings synchronously and dispatches sibling-doc invalidations
	 * asynchronously (zero AB-BA `docLane` deadlock!).
	 */
	#revalidateAliasPaths(
		triggerPath: string,
		inLaneDocKey?: string,
	): { invalidatedInLane: boolean; inLaneCleanup?: Promise<void> } {
		const abs = resolve(triggerPath);
		const parentRealChild = join(resolveRealPathForPolicy(dirname(abs)), basename(abs));
		const realTrigger = resolveRealPathForPolicy(abs);
		const candidates = new Set<string>([abs, parentRealChild, realTrigger]);

		const subKeysToCheck = new Set<SubscriberKey>();
		for (const cand of candidates) {
			const exact = this.#aliasPathIndex.get(cand);
			if (exact) {
				for (const k of exact) subKeysToCheck.add(k);
			}
		}
		// Also check symlinked ancestor directories or paths inside a replaced directory
		for (const [indexedPath, keys] of this.#aliasPathIndex.entries()) {
			for (const cand of candidates) {
				if (inside(indexedPath, cand) || inside(cand, indexedPath)) {
					for (const k of keys) subKeysToCheck.add(k);
					break;
				}
			}
		}

		let invalidatedInLane = false;
		const inLaneCleanups: Promise<void>[] = [];
		const siblingInvalidations: PeerBinding[] = [];

		for (const peerMap of this.#peerBindings.values()) {
			for (const binding of [...peerMap.values()]) {
				if (!subKeysToCheck.has(binding.subKey)) continue;
				const newCanonical = resolveRealPathForPolicy(binding.rawFilePath);
				const stillAllowed =
					!isDeniedNodePath(newCanonical, this.#policy) &&
					isAllowedLspRoot(binding.projectRoot, this.#policy);
				if (newCanonical === binding.canonicalFilePath && stillAllowed) continue;

				if (inLaneDocKey && binding.docKey === inLaneDocKey) {
					invalidatedInLane = true;
					const cleanup = this.#invalidateBindingSyncInLane(binding);
					if (cleanup) inLaneCleanups.push(cleanup);
				} else {
					siblingInvalidations.push(binding);
				}
			}
		}

		// Dispatch sibling-doc invalidations asynchronously outside any nested `docLane` wait!
		for (const binding of siblingInvalidations) {
			const peerMap = this.#peerBindings.get(binding.peer);
			if (peerMap?.get(binding.bindingId) === binding) {
				peerMap.delete(binding.bindingId);
				if (peerMap.size === 0) this.#peerBindings.delete(binding.peer);
				this.#removeAliasIndexForBinding(binding);
				this.#clearResolveStashForBinding(binding.subKey);
			}
			setImmediate(() => {
				void this.#withDocLane(binding.docKey, async () => {
					const server = this.#servers.get(binding.serverKey);
					const openDoc = server?.openDocs.get(binding.canonicalFilePath);
					const sub = openDoc?.subscribers.get(binding.subKey);
					if (server && openDoc && sub) {
						this.#emitDocState(sub, server, openDoc, false, false, "resync_required");
						await this.#removeSubscriberInLane(binding.serverKey, binding.canonicalFilePath, binding.subKey);
					}
				});
			});
		}

		return {
			invalidatedInLane,
			...(inLaneCleanups.length > 0 ? { inLaneCleanup: Promise.all(inLaneCleanups).then(() => {}) } : {}),
		};
	}

	#invalidateBindingSyncInLane(binding: PeerBinding): Promise<void> | undefined {
		const peerMap = this.#peerBindings.get(binding.peer);
		if (peerMap?.get(binding.bindingId) === binding) {
			peerMap.delete(binding.bindingId);
			if (peerMap.size === 0) this.#peerBindings.delete(binding.peer);
		}
		this.#removeAliasIndexForBinding(binding);
		this.#clearResolveStashForBinding(binding.subKey);

		const server = this.#servers.get(binding.serverKey);
		const openDoc = server?.openDocs.get(binding.canonicalFilePath);
		const sub = openDoc?.subscribers.get(binding.subKey);
		if (server && openDoc && sub) {
			this.#emitDocState(sub, server, openDoc, false, false, "resync_required");
			return this.#removeSubscriberInLane(binding.serverKey, binding.canonicalFilePath, binding.subKey);
		}
		return undefined;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Unified Drop-on-Teardown Server Stop, Watchdog Handoff, & Crash/Memory History

	async #stopServer(server: ServerInstance, kind: ServerTeardownKind, errorText?: string): Promise<void> {
		if (server.cleanupPromise) return await server.cleanupPromise;
		server.tearingDown = true;

		const cleanup = (async () => {
			if (server.postReadyReserveTimer) {
				clearTimeout(server.postReadyReserveTimer);
				server.postReadyReserveTimer = undefined;
			}
			if (server.pendingProgressTimer) {
				clearTimeout(server.pendingProgressTimer);
				server.pendingProgressTimer = undefined;
			}
			if (server.pendingInit) {
				clearTimeout(server.pendingInit.timer);
				const rej = server.pendingInit.reject;
				server.pendingInit = undefined;
				rej(new Error(errorText ?? `server stopped (${kind})`));
			}

			// Remove from live map immediately so new opens see clean state / cooldown
			this.#tearingDownServers.add(server);
			if (this.#servers.get(server.serverKey) === server) {
				this.#servers.delete(server.serverKey);
			}

			// 1. Settle all in-flight LSP requests immediately
			const rpcReason = kind === "memory_pressured" ? "memory_pressured" : "server_stopped";
			for (const [id, rpc] of [...server.inFlightRequests.entries()]) {
				server.inFlightRequests.delete(id);
				clearTimeout(rpc.timer);
				if (rpc.cancelTimer) clearTimeout(rpc.cancelTimer);
				if (!rpc.settled) {
					rpc.settled = true;
					rpc.resolve({ ok: false, reason: rpcReason });
				}
			}

			// 2. Drop ALL OpenDocStates & release ALL committed doc / subscriber / UTF-16 counters IMMEDIATELY!
			const docStateReason =
				kind === "crash"
					? "server_crashed"
					: kind === "recycle" || kind === "restart"
						? "restarting"
						: kind === "memory_pressured"
							? "memory_pressured"
							: "server_stopped";

			for (const openDoc of [...server.openDocs.values()]) {
				this.#dropSingleDocInLane(server, openDoc, docStateReason);
			}

			server.parser?.dispose();
			server.parser = undefined;

			// 3. Compute state / backoff & broadcast `lsp.state` per RFC-011 §4.1.4 #3 transition table
			const history = this.#historyFor(server.serverKey);
			const now = this.#now();

			if (kind === "crash") {
				server.state = "crashed";
				history.crashTimestamps = history.crashTimestamps.filter((ts) => now - ts < CRASH_WINDOW_MS);
				history.crashTimestamps.push(now);
				let retryAfterMs: number | undefined;
				if (history.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
					history.stickyCrashed = true;
					history.nextAllowedSpawnAt = 0;
				} else {
					retryAfterMs = history.crashTimestamps.length === 1 ? 1_000 : 5_000;
					history.nextAllowedSpawnAt = now + retryAfterMs;
				}
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "crashed",
					source: server.source,
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
					...(errorText ? { error: truncateUtf8(redactSecrets(errorText), 1_024) } : {}),
					openDocs: 0,
				});
			} else if (kind === "recycle") {
				server.state = "degraded";
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "degraded",
					source: server.source,
					...(errorText ? { error: truncateUtf8(redactSecrets(errorText), 1_024) } : {}),
					openDocs: 0,
				});
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "starting",
					source: server.source,
					retryAfterMs: 500,
					openDocs: 0,
				});
			} else if (kind === "restart") {
				server.state = "stopped";
			} else if (kind === "memory_pressured") {
				server.state = "memory_pressured";
				const retryAfterMs = this.#recordMemoryCooldown(history);
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "memory_pressured",
					source: server.source,
					retryAfterMs,
					openDocs: 0,
				});
			} else if (kind === "disabled") {
				server.state = "disabled";
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "disabled",
					source: server.source,
					openDocs: 0,
				});
			} else if (kind === "idle_stop") {
				server.state = "stopped";
				this.#broadcastLspState({
					type: "lsp.state",
					serverId: server.serverId,
					projectRoot: server.projectRoot,
					state: "stopped",
					source: server.source,
					openDocs: 0,
				});
			}

			// 4. Physical process group cleanup (`<= 800 ms` via watchdog `fd 3` EOF, or direct fallback!)
			try {
				await this.#terminateServerProcessGroup(server, kind);
			} finally {
				this.#tearingDownServers.delete(server);
			}
		})();

		server.cleanupPromise = cleanup;
		await cleanup;
	}

	async #terminateServerProcessGroup(server: ServerInstance, kind: ServerTeardownKind): Promise<void> {
		if (server.physicallyDead || !server.pgid) {
			server.physicallyDead = true;
			this.#releaseServerPhysicalResources(server);
			return;
		}

		// Graceful LSP `shutdown` -> `exit` (up to 500 ms) ONLY on ordinary runtime stops (`idle_stop` / `restart`),
		// NEVER during `dispose()` (which must settle in parallel `<= 900 ms`!).
		const stdin = server.child?.stdin;
		if ((kind === "idle_stop" || kind === "restart") && stdin && !stdin.destroyed) {
			try {
				const shutdownId = server.nextJsonRpcId++;
				stdin.write(encodeLspFrame({ jsonrpc: "2.0", id: shutdownId, method: "shutdown", params: null }));
				await new Promise<void>((r) => {
					const t = setTimeout(r, 250);
					t.unref?.();
					server.child?.once("exit", () => {
						clearTimeout(t);
						r();
					});
				});
			} catch {
				// Proceed to hard teardown
			}
		}

		// Best-effort non-blocking LSP `exit` notice & close child stdin
		if (stdin && !stdin.destroyed) {
			try {
				stdin.write(encodeLspFrame({ jsonrpc: "2.0", method: "exit" }));
				stdin.end();
			} catch {
				// Ignore broken pipe
			}
		}

		let confirmedDead = false;
		if (server.watchdogPipe && !server.watchdogExited && server.watchdogExitPromise) {
			// Close `fd 3` liveness pipe -> triggers watchdog's `<= 800 ms` teardown (`0` dead / `75` stuck)
			try {
				server.watchdogPipe.end();
				server.watchdogPipe.destroy();
			} catch {
				// Ignore
			}
			const exitCode = await Promise.race([
				server.watchdogExitPromise,
				new Promise<number | null>((resolveTimeout) => {
					const t = setTimeout(() => resolveTimeout(75), 900);
					t.unref?.();
				}),
			]);
			if (exitCode === 0) {
				confirmedDead = true;
			} else {
				// Verify directly with remaining quick check
				confirmedDead = !(await groupAliveNonZombie(server.pgid, Date.now() + 80));
			}
		} else {
			// Watchdog already exited or never started -> daemon executes direct `terminateProcessGroup`!
			confirmedDead = await terminateProcessGroup(server.pgid, 800);
		}

		if (confirmedDead) {
			server.physicallyDead = true;
			this.#releaseServerPhysicalResources(server);
		} else {
			// Hold live slot & `reservedLspSpawnBytes` strictly until 60 s probe confirms exit!
			server.stuckForProbe = true;
			this.#stuckServers.add(server);
			this.#options.log(`lsp ${server.serverId}: process group ${server.pgid} stuck after teardown; retaining slot until dead`);
		}
	}

	#releaseServerPhysicalResources(server: ServerInstance): void {
		this.#tearingDownServers.delete(server);
		this.#stuckServers.delete(server);
		if (server.postReadyReserveTimer) {
			clearTimeout(server.postReadyReserveTimer);
			server.postReadyReserveTimer = undefined;
		}
		if (server.reserveRelease) {
			const rel = server.reserveRelease;
			server.reserveRelease = undefined;
			rel();
			this.#options.notifyMemoryReclaimed?.();
		}
		server.lease?.release();
		server.lease = undefined;
	}

	#recordMemoryCooldown(history: ServerHistory): number {
		const base = this.#options.memoryEvictionCooldownBaseMs ?? 30_000;
		const mult = Math.min(4, 2 ** history.memoryEvictionCount);
		history.memoryEvictionCount = Math.min(3, history.memoryEvictionCount + 1);
		const delay = base * mult;
		history.memoryCooldownUntil = this.#now() + delay;
		return delay;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Periodic Watchdog (`10 s`) & Maintenance (`60 s`)

	async #runMemoryWatchdog(): Promise<void> {
		if (this.#disposed || this.#servers.size === 0) return;
		const pgids = new Set<number>();
		for (const server of this.#servers.values()) {
			if (server.pgid && !server.tearingDown) pgids.add(server.pgid);
		}
		if (pgids.size === 0) return;

		const sampler = this.#options.sampleGroupRss ?? sampleProcessGroupRssBytes;
		const rssMap = await sampler(pgids).catch(() => new Map<number, number>());
		for (const server of this.#servers.values()) {
			if (server.pgid && rssMap.has(server.pgid)) {
				const bytes = rssMap.get(server.pgid)!;
				server.lastObservedGroupRssBytes = bytes;
				this.#historyFor(server.serverKey).lastObservedGroupRssBytes = bytes;
			}
		}

		// While ANY LSP AND ANY live agent worker coexist, enforce RAM floor!
		if (this.#options.hasLiveAgents?.()) {
			const sample = await this.#options.memoryBudget.ensureFreshSample(2_000, 1_000);
			if (sample && sample.free < memoryFloorBytes(sample.total)) {
				await this.evictForMemoryPressure();
			}
		}
	}

	async #runMaintenance(): Promise<void> {
		if (this.#disposed) return;
		const now = this.#now();

		// 1. Re-probe any stuck server PGIDs
		for (const stuck of [...this.#stuckServers]) {
			if (!stuck.pgid) {
				this.#releaseServerPhysicalResources(stuck);
				continue;
			}
			const alive = await groupAliveNonZombie(stuck.pgid, Date.now() + 200);
			if (!alive) {
				stuck.physicallyDead = true;
				this.#releaseServerPhysicalResources(stuck);
			}
		}

		// 2. Check missing active server roots (`ENOENT`) & prune trust
		await this.#checkMissingServerRoots();

		// 3. Idle timeout eviction & 5 min continuous ready crash-history clear & progress token GC
		const cfg = effectiveLspConfig(this.#options.config());
		const idleMs = cfg.idleMinutes * 60_000;
		for (const server of [...this.#servers.values()]) {
			if (server.tearingDown) continue;
			for (const [tok, info] of server.progressTokens.entries()) {
				if (now - info.startedAt > PROGRESS_TOKEN_MAX_AGE_MS) {
					server.progressTokens.delete(tok);
				}
			}
			if (server.state === "ready" && server.readyAt !== undefined && now - server.readyAt >= CRASH_WINDOW_MS) {
				const h = this.#historyFor(server.serverKey);
				h.crashTimestamps = [];
				h.stickyCrashed = false;
			}
			if (server.openDocs.size === 0 && now - server.lastActivityAt >= idleMs) {
				await this.#stopServer(server, "idle_stop");
			}
		}
	}

	async #checkMissingServerRoots(): Promise<void> {
		const missingRoots: string[] = [];
		for (const server of [...this.#servers.values()]) {
			if (server.tearingDown) continue;
			if (!existsSync(server.projectRoot)) {
				missingRoots.push(server.projectRoot);
				await this.#stopServer(server, "idle_stop");
			}
		}
		if (missingRoots.length > 0) {
			const missingSet = new Set(missingRoots);
			this.#pruneTrustedRoots((entry) => missingSet.has(entry.projectRoot));
		}
	}

	#pruneTrustedRoots(predicate: (entry: NodeLspTrustedRoot) => boolean): void {
		const cfg = this.#options.config();
		const eff = effectiveLspConfig(cfg);
		const kept = eff.trustedRoots.filter((e) => !predicate(e));
		if (kept.length === eff.trustedRoots.length) return;
		const rawLsp: NodeLspConfig =
			cfg.lsp && typeof cfg.lsp === "object" && !Array.isArray(cfg.lsp) ? structuredClone(cfg.lsp) : {};
		rawLsp.trustedRoots = kept;
		this.#options.saveConfig({ ...cfg, lsp: rawLsp });
	}

	// -----------------------------------------------------------------------------------------------------------
	// Small Bookkeeping Helpers

	#peekNextDocVersion(server: ServerInstance, uri: string): number {
		return (server.docVersions.get(uri) ?? 0) + 1;
	}

	#commitDocVersion(server: ServerInstance, uri: string, version: number): void {
		const prev = server.docVersions.get(uri) ?? 0;
		if (version > prev) {
			server.docVersions.set(uri, version);
		}
	}

	#findDocByKey(server: ServerInstance, docKey: string): OpenDocState | undefined {
		for (const doc of server.openDocs.values()) {
			if (doc.docKey === docKey) return doc;
		}
		return undefined;
	}

	#countDistinctDocsForPeer(peer: Peer): number {
		const bindings = this.#peerBindings.get(peer);
		if (!bindings) return 0;
		const docs = new Set<string>();
		for (const b of bindings.values()) docs.add(b.docKey);
		return docs.size;
	}

	#peerHasDoc(peer: Peer, docKey: string): boolean {
		const bindings = this.#peerBindings.get(peer);
		if (!bindings) return false;
		for (const b of bindings.values()) {
			if (b.docKey === docKey) return true;
		}
		return false;
	}

	#registerPeerBinding(
		peer: Peer,
		peerId: number,
		bindingId: string,
		server: ServerInstance,
		docKey: string,
		rawFilePath: string,
		canonicalFilePath: string,
		watchedSymlinkPaths: Set<string>,
	): void {
		let peerMap = this.#peerBindings.get(peer);
		if (!peerMap) {
			peerMap = new Map();
			this.#peerBindings.set(peer, peerMap);
		}
		const subKey = this.#subKey(peerId, bindingId);
		const binding: PeerBinding = {
			peer,
			peerId,
			bindingId,
			subKey,
			serverKey: server.serverKey,
			docKey,
			rawFilePath,
			canonicalFilePath,
			projectRoot: server.projectRoot,
			serverId: server.serverId,
			watchedSymlinkPaths,
			queuedChanges: 0,
		};
		peerMap.set(bindingId, binding);
		for (const p of watchedSymlinkPaths) {
			let set = this.#aliasPathIndex.get(p);
			if (!set) {
				set = new Set();
				this.#aliasPathIndex.set(p, set);
			}
			set.add(subKey);
		}
	}

	#removeAliasIndexForBinding(binding: PeerBinding): void {
		for (const p of binding.watchedSymlinkPaths) {
			const set = this.#aliasPathIndex.get(p);
			if (!set) continue;
			set.delete(binding.subKey);
			if (set.size === 0) this.#aliasPathIndex.delete(p);
		}
	}

	#appendStderrTail(server: ServerInstance, chunk: Buffer): void {
		if (chunk.length === 0) return;
		const slice = chunk.length > MAX_STDERR_TAIL_BYTES ? chunk.subarray(chunk.length - MAX_STDERR_TAIL_BYTES) : chunk;
		server.stderrChunks.push(Buffer.from(slice));
		server.stderrBytes += slice.length;
		while (server.stderrBytes > MAX_STDERR_TAIL_BYTES && server.stderrChunks.length > 0) {
			const first = server.stderrChunks[0]!;
			const excess = server.stderrBytes - MAX_STDERR_TAIL_BYTES;
			if (first.length <= excess) {
				server.stderrChunks.shift();
				server.stderrBytes -= first.length;
			} else {
				server.stderrChunks[0] = first.subarray(excess);
				server.stderrBytes -= excess;
			}
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// 2-Slot `completionResolve` Stash (<= 400 items / 512 KiB per binding, <= 16 MiB global LRU)

	#allocateResolveStashSlot(subKey: SubscriberKey): ResolveStashSlot {
		let slots = this.#resolveStashByBinding.get(subKey);
		if (!slots) {
			slots = [];
			this.#resolveStashByBinding.set(subKey, slots);
		}
		while (slots.length >= MAX_RESOLVE_STASH_SLOTS) {
			const evicted = slots.shift()!;
			this.#evictResolveSlot(evicted);
		}
		const slot: ResolveStashSlot = { items: new Map(), bytes: 0, createdAt: this.#now() };
		slots.push(slot);
		return slot;
	}

	#stashCompletionItem(
		subKey: SubscriberKey,
		slot: ResolveStashSlot,
		rawItem: Record<string, unknown>,
		itemBytes: number,
		stamp: ResolveStashItem["stamp"],
	): string | undefined {
		if (itemBytes > MAX_RESOLVE_STASH_BYTES_PER_BINDING) return undefined;
		const slots = this.#resolveStashByBinding.get(subKey);
		if (!slots) return undefined;
		const bindingTotalItems = slots.reduce((n, s) => n + s.items.size, 0);
		const bindingTotalBytes = slots.reduce((n, s) => n + s.bytes, 0);
		if (
			bindingTotalItems >= MAX_RESOLVE_STASH_ITEMS_PER_BINDING ||
			bindingTotalBytes + itemBytes > MAX_RESOLVE_STASH_BYTES_PER_BINDING
		) {
			return undefined;
		}

		// Evict oldest slots globally if `resolveStashGlobalBytes + itemBytes > 16 MiB`
		while (this.#resolveStashGlobalBytes + itemBytes > MAX_RESOLVE_STASH_GLOBAL_BYTES) {
			let oldestKey: SubscriberKey | undefined;
			let oldestTime = Number.POSITIVE_INFINITY;
			for (const [k, sList] of this.#resolveStashByBinding.entries()) {
				const first = sList[0];
				if (first && first !== slot && first.createdAt < oldestTime) {
					oldestTime = first.createdAt;
					oldestKey = k;
				}
			}
			if (!oldestKey) return undefined;
			const list = this.#resolveStashByBinding.get(oldestKey)!;
			const oldestSlot = list.shift()!;
			this.#evictResolveSlot(oldestSlot);
			if (list.length === 0) this.#resolveStashByBinding.delete(oldestKey);
		}

		const token = `cr_${randomBytes(8).toString("hex")}`;
		const entry: ResolveStashItem = { token, rawItem, bytes: itemBytes, stamp };
		slot.items.set(token, entry);
		slot.bytes += itemBytes;
		this.#resolveStashGlobalBytes += itemBytes;
		this.#resolveTokenIndex.set(token, { subKey, slot, item: entry });
		return token;
	}

	#evictResolveSlot(slot: ResolveStashSlot): void {
		for (const token of slot.items.keys()) {
			this.#resolveTokenIndex.delete(token);
		}
		this.#resolveStashGlobalBytes = Math.max(0, this.#resolveStashGlobalBytes - slot.bytes);
		slot.items.clear();
		slot.bytes = 0;
	}

	#clearResolveStashForBinding(subKey: SubscriberKey): void {
		const slots = this.#resolveStashByBinding.get(subKey);
		if (!slots) return;
		for (const slot of slots) this.#evictResolveSlot(slot);
		this.#resolveStashByBinding.delete(subKey);
	}
}
