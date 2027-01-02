/**
 * The daemon's inner-protocol core (NODE.md §4–5, RFC-004/005/006/007):
 * terminals (with `(writerEpoch, inSeq)` input dedupe across `pika-term/1` <-> Plane 1),
 * files & checkouts (with `$PIKA_NODE_HOME` / `~/.pi/agent` path deny), per-session `agent-host` pool,
 * cancelable `models.*`, CDP `browser.*`, parent-bound `rtc.*`, `node.diagnostics`, `node.upgrade`,
 * and unified allowlisted client privileges.
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CAPABILITIES,
	MAGPIE_IMAGES_CAPABILITY,
	LATEX_CAPABILITY,
	NODE_GC_CAPABILITY,
	LATEX_FOLDER_CAPABILITY,
	LIMITS,
	maxInnerJsonForFrame,
	parseClientMessage,
	producerJsonBudgetForFrame,
	PROTOCOL_VERSION,
	SETUP_ENV,
	SETUP_ROLE,
	timing,
	utf8Length,
	type AgentCommand,
	type AgentCommandResponse,
	type AgentImage,
	type AgentInfo,
	type AgentUIResponse,
	type AskUserAnswer,
	type ChannelCloseCode,
	type Checkout,
	type ClientKey,
	type ClientRole,
	type NodeEvent,
	type NodeMessage,
	type Notice,
	type Request,
	type Requests,
	type Snapshot,
	type TerminalInfo,
	type Welcome,
	type Worktree,
} from "@pika/protocol/protocol";
import { AgentManager, type AgentManagerOptions } from "./agent.ts";
import {
	bindWorktreeAllocation,
	dirIdentityOfPath,
	ensurePrivateAgentDir,
	markWorktreeAllocationReleased,
	upsertPrivateAgentAllocation,
	upsertUserWorktreeAllocation,
} from "./allocations.ts";
import { AutoUpgradeManager, type AutoUpgradeManagerOptions } from "./auto-upgrade.ts";
import { BrowserManager, type BrowserManagerOptions } from "./browser.ts";
import { Checkouts, cloudWorktreeTarget, inside, place, type CheckoutList, type Placement } from "./checkouts.ts";
import { DirectoryRemovalLease } from "./directory-lease.ts";
import { NodeGc, type NodeGcOptions } from "./gc.ts";
import {
	ackSourceTransition,
	allocateInactivePairing,
	appendSourceTransition,
	buildCloudAgentEventFrameFromTransition,
	commitCloudControllerActivation,
	computeCloudOpId,
	computeCloudPayloadDigest,
	currentPairingGen,
	evaluateActivationGate,
	hasUnackedSourceTransitions,
	insertCloudAgentOp,
	invalidatePriorPairing,
	isExecFloor,
	listUnackedSourceTransitions,
	minExecFloor,
	modeExecFloorCeiling,
	nextQueuedCloudOp,
	nodeCapabilitiesCheckoutFilter,
	pruneExpiredSettledOps,
	readAgentController,
	readAgentControllerByAgentId,
	readCloudAgentOp,
	readNodeBotMinEpoch,
	readSourceTransition,
	recordWelcomePairing,
	setNodeBotMinEpoch,
	settleCloudAgentOp,
	settleLatestDispatchedOp,
	updateAgentControllerBotEpoch,
	upsertAgentController,
	type AgentControllerRow,
	type BotEpochAckFrame,
	type CloudAgentOp,
	type CloudAgentOpRow,
	type CloudAgentResponseFrame,
	type CloudAgentSessionBinding,
	type CloudAuthorityContext,
	type ConcreteNodeBounds,
	type SourceTransitionRow,
} from "./cloud-agent.ts";
import { boundedSummary } from "./agent-summary.ts";
import { collectDiagnostics } from "./diagnostics.ts";
import { getSandboxDiagnostic, invalidateSandboxPreflight } from "./sandbox-config.ts";
import { asNodeError, NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import { LocalReview } from "./local-review.ts";
import { Files } from "./files.ts";
import { LatexService, type LatexServiceOptions } from "./latex/service.ts";
import { LspManager, type LspManagerOptions } from "./lsp.ts";
import { LspInstaller, type LspInstallerOptions } from "./lsp-installer.ts";
import { MemoryBudget } from "./memory.ts";
import { ModelsManager, type ModelsManagerOptions } from "./models.ts";
import { openNodeDb, runInTransaction } from "./node-db.ts";
import { BUILD_NUMBER, LATEX_SUPPORTED, LSP_ENABLED, LSP_PLATFORM_SUPPORTED, projectCapabilities, VERSION, writeAtomic, type Paths } from "./paths.ts";
import { PairTokens } from "./pair-tokens.ts";
import { RtcManager, type RtcManagerOptions, type RtcPeer } from "./rtc.ts";
import { checkLinuxLinger, detectServicePlatform, type LingerStatus } from "./service.ts";
import { account, spawnCommand, spawnEnv, SpawnError, type Account } from "./spawn.ts";
import {
	allowPending,
	effectiveCloudControlConfig,
	loadConfig,
	loadIdentity,
	readClients,
	readPending,
	removeClient,
	saveConfig,
	upsertClient,
	type Config,
} from "./store.ts";
import { processCwd, processCwds, Terminal, TerminalInputDeduper } from "./terminal.ts";
import { performUpgrade, spawnDetachedUpgradeSupervisor } from "./upgrade.ts";

/** One inner-protocol endpoint. `send` is ordered and never throws; after `closed`, messages are dropped. */
export interface Peer {
	readonly name: string;
	readonly closed: boolean;
	readonly isLocal?: boolean;
	readonly channelId?: string;
	readonly clientFingerprint?: string;
	readonly clientLabel?: string;
	readonly role?: ClientRole;
	/** Optional effective pre-seal inner JSON UTF-8 byte ceiling for this peer's transport. */
	maxInnerJsonBytes?(): number;
	send(message: NodeMessage): void;
	/** Bytes handed to the transport but not yet written out (for channels: sealing plus the server socket's buffer). */
	buffered(): number;
}

const KiB = 1024;
const MiB = 1024 * KiB;
const PUMP_HIGH = 256 * KiB;
const RESYNC_BELOW = 256 * KiB;
const TRANSPORT_LIMIT = 4 * MiB;
const MAX_TERMINALS = 128;
const FORCE_EXIT_MS = 5_000;
const MAX_CWD_POLL_MS = 15_000;
/** A dispatched turn older than this is an old leftover and must not wake the Bot for a paid turn. */
const CUT_OFF_TURN_MAX_AGE_MS = 24 * 60 * 60_000;
const RESTART_FAILURE_REASON = "The machine restarted.";

interface Item {
	message: NodeMessage;
	bytes: number;
	seq?: number;
}

interface Attachment {
	peer: Peer;
	queue: Item[];
	head: number;
	queuedBytes: number;
	mode: "live" | "resync" | "snapshotting";
	minSeq: number;
}

interface Pty {
	id: string;
	terminal: Terminal;
	deduper: TerminalInputDeduper;
	cwd: string;
	realCwd: string;
	liveCwd: string | undefined;
	placed: Placement | undefined;
	argv: string[];
	spawn: { argv?: string[]; env?: Record<string, string> };
	role: string | undefined;
	createdAt: number;
	owner: Peer | undefined;
	attachments: Map<Peer, Attachment>;
	label: string | undefined;
	releaseDirectoryLease?: () => void;
}

export interface DaemonOptions {
	paths: Paths;
	nodeId?: () => string;
	nodeName?: () => string | undefined;
	nodeFingerprint?: () => string | undefined;
	lastHubPongAt?: () => number;
	rttMs?: () => number | undefined;
	maxFrameBytes?: () => number | undefined;
	onClientsChanged?: (removedFingerprint?: string) => void;
	onPairApproved?: (pid: string, client: ClientKey) => void;
	onPairRejected?: (pid: string, code: ChannelCloseCode) => void;
	log?: (line: string) => void;
	account?: Account;
	/** Optional overrides for tests. */
	agentOptions?: Partial<AgentManagerOptions>;
	modelsOptions?: Partial<ModelsManagerOptions>;
	browserOptions?: Partial<BrowserManagerOptions>;
	rtcOptions?: Partial<RtcManagerOptions>;
	/** Test/E2E override for the compile-time `LSP_ENABLED` release-freeze gate (always `false` on win32). */
	enableLsp?: boolean;
	lspOptions?: Partial<LspManagerOptions>;
	latexOptions?: Partial<LatexServiceOptions>;
	lspInstallerOptions?: Partial<LspInstallerOptions>;
	autoUpgradeOptions?: Partial<AutoUpgradeManagerOptions>;
	gcOptions?: Partial<NodeGcOptions>;
	/** Override independent upgrade supervisor dispatch (defaults to detached `runtime/supervisor.mjs`). */
	onUpgradeStaged?: (ctx: {
		releaseDir: string;
		entry: string;
		previousDir?: string;
		targetVersion: string;
		targetBuildNumber: number;
		supervisorScript: string;
	}) => void;
	/** Safe hard reset hook (run.ts drains/stops ingest & relay; tests can observe). */
	onHardReset?: (reason: string) => Promise<void> | void;
	/** Fired after the daemon commits a new server config (run.ts reconnects the link). */
	onServerConfigCommitted?: () => void;
	/** Test override for the activation gate entry path. */
	cloudEntryPath?: string;
	/** Retransmit interval for unacknowledged `source_transitions` (`cloud_agent.event`), default 5000 ms. */
	cloudTransitionRetryMs?: number;
}

const newId = (): string => `t${randomBytes(8).toString("hex")}`;

const RTC_TERM_ALLOWED_TYPES = new Set<string>(["term.attach", "term.input", "term.resize", "term.detach"]);

function clampUtf8Text(text: string, maxBytes: number): string {
	if (maxBytes <= 0 || text.length === 0) return "";
	if (utf8Length(text) <= maxBytes) return text;
	const buf = Buffer.from(text, "utf8");
	let end = Math.min(buf.length, maxBytes);
	while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
	return buf.subarray(0, end).toString("utf8");
}

interface AgentControllerRowLike {
	session_id: string;
	agent_id: string;
	controller_generation: number;
	exec_floor: "read-only" | "propose-only" | "full";
}

/** True when the agent currently runs a turn (Assign must be idle-checked, RFC-015 §6.1). */
function locatedBusy(agents: Daemon["agents"], agentId: string): boolean {
	return agents.isCloudTurnBusy(agentId);
}
/** Canonical `dev:ino:birthtimeNs` identity of a directory (allocation binding, P1-8). */
function dirIdentityOf(path: string): string {
	const st = lstatSync(path, { bigint: true });
	return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

/**
 * Authenticated non-local E2E owner peer: a real E2E channel peer (`!peer.isLocal`) whose
 * allowlisted role is `admin`. Local unix-socket peers (`socket.ts` `SocketPeer.isLocal === true`)
 * and `member` E2E peers are excluded — they can neither call `node.gc_scan` / `node.gc_run`
 * nor see the `node-gc` capability in `welcome` (P1-1).
 */
function isAuthenticatedOwnerE2ePeer(peer?: Peer): boolean {
	return peer !== undefined && peer.isLocal !== true && peer.role === "admin";
}

function mapNotFound<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		throw new NodeError("not_found", error instanceof Error ? error.message : String(error));
	}
}

/**
 * Derives the per-turn `usage` payload persisted into a `turn_settled` transition from the
 * agent's latest completed-turn telemetry (RFC-015 §4.4 sink 3). Returns `undefined` when the
 * turn reported no token/cost usage so failed or usage-less turns never fabricate spend.
 * `turnUuid` is the caller-supplied stable per-turn key (`sessionId:controllerGen:opId`), which
 * `PikaDO` keys the append-only usage ledger as `node:<nodeId>:<sessionId>:<turnUuid>`.
 */
export function cloudTurnUsageFromTelemetry(
	telemetry: AgentInfo["telemetry"],
	turnUuid: string,
): { turnUuid: string; usdMicros: number; tokens: number; pricingStatus: "priced" | "unpriced"; priceSourceVersion: string } | undefined {
	const turns = telemetry?.turns;
	if (!turns || turns.length === 0) return undefined;
	// Sum EVERY completed turn in the telemetry window (all model steps of the settled
	// cloud turn), not just the last entry — a multi-step tool-loop turn is one cloud op
	// whose intermediate assistant steps each carry their own token/cost usage.
	let tokens = 0;
	let costUsd = 0;
	for (const turn of turns) {
		tokens += Math.max(0, Math.floor((turn.thinkingTokens ?? 0) + (turn.outputTokens ?? 0)));
		costUsd += typeof turn.costUsd === "number" && Number.isFinite(turn.costUsd) && turn.costUsd > 0 ? turn.costUsd : 0;
	}
	if (tokens === 0 && costUsd === 0) return undefined;
	const usdMicros = Math.max(0, Math.round(costUsd * 1_000_000));
	return {
		turnUuid,
		usdMicros,
		tokens,
		pricingStatus: usdMicros > 0 ? "priced" : "unpriced",
		priceSourceVersion: "node-telemetry-v1",
	};
}

/**
 * Per-op usage delta (RFC-015 §4.4 sink 3, Astra P1-2): the settled cloud turn's spend is the
 * post-turn cumulative totals minus the pre-turn watermark captured at dispatch. Preferring the
 * persisted-branch sum (`readBranchAssistantUsage`, every assistant step incl. tool-loop
 * intermediates) and falling back to cumulative telemetry `usage` totals keeps multi-step turns
 * fully accounted even when telemetry `turns[]` only retains the last window entry.
 */
export function cloudUsageDelta(
	before: { tokens: number; costUsd: number } | undefined,
	after: { tokens: number; costUsd: number } | undefined,
	turnUuid: string,
): { turnUuid: string; usdMicros: number; tokens: number; pricingStatus: "priced" | "unpriced"; priceSourceVersion: string } | undefined {
	if (!after) return undefined;
	const tokens = Math.max(0, Math.floor(after.tokens - (before?.tokens ?? 0)));
	const costUsd = Math.max(0, after.costUsd - (before?.costUsd ?? 0));
	if (tokens === 0 && costUsd === 0) return undefined;
	const usdMicros = Math.max(0, Math.round(costUsd * 1_000_000));
	return {
		turnUuid,
		tokens,
		usdMicros,
		pricingStatus: usdMicros > 0 ? "priced" : "unpriced",
		priceSourceVersion: "node-branch-usage-v1",
	};
}

export class Daemon {
	readonly paths: Paths;
	readonly account: Account;
	readonly memoryBudget: MemoryBudget;
	readonly files: Files;
	readonly review: LocalReview;
	readonly directoryLease = new DirectoryRemovalLease();
	readonly checkouts: Checkouts;
	readonly fffHost: FffHost;
	readonly agents: AgentManager;
	readonly models: ModelsManager;
	readonly browser: BrowserManager;
	readonly rtc: RtcManager;
	readonly lsp: LspManager | undefined;
	readonly lspInstaller: LspInstaller | undefined;
	readonly latex: LatexService | undefined;
	readonly autoUpgrade: AutoUpgradeManager;
	readonly gc: NodeGc;
	readonly pairTokens = new PairTokens();
	#lspEnabled: boolean;
	#terminals = new Map<string, Pty>();
	#restartingTerminalIds = new Set<string>();
	#peers = new Set<Peer>();
	#rtcTermPeers = new Map<string, Peer>();
	#options: DaemonOptions;
	#log: (line: string) => void;
	#startedAt = Date.now();
	#pumpTimer: NodeJS.Timeout | undefined;
	#cwdTimer: NodeJS.Timeout | undefined;
	#cwdIdleStreak = 0;
	#cwdDisposed = false;
	#pongCheckTimer: NodeJS.Timeout;
	#cwdPoll: Promise<void> | undefined;
	#lingerStatus: LingerStatus;
	#upgradeInFlight = false;
	#transportMaxFrameBytes: number | undefined;
	#cloudSend: ((frame: Record<string, unknown>) => boolean) | undefined;
	#cloudControlReady = false;
	#cloudLegacyServer = false;
	#cloudTenantId: string | undefined;
	#cloudPairingGen = 1;
	#cloudSnapshotRev = 0;
	#cloudSnapshotLoaded = false;
	#cloudCommittedSnapshotRev: number | undefined;
	#cloudLastMode: "off" | "propose-only" | "full";
	#cloudModeTimer: NodeJS.Timeout | undefined;
	#cloudTransitionTimer: NodeJS.Timeout | undefined;
	#cloudTransitionRetryMs: number;
	#cloudDisposed = false;
	/** Per-op pre-turn cumulative usage watermarks (Astra P1-2): keyed by `opId`, captured at dispatch. */
	#cloudUsageBefore = new Map<string, { tokens: number; costUsd: number }>();
	onTerminalsChanged: () => void = () => {};

	constructor(options: DaemonOptions) {
		this.#options = options;
		this.paths = options.paths;
		this.account = options.account ?? account();
		this.#log = options.log ?? (() => {});
		this.#lingerStatus = detectServicePlatform() === "linux" ? checkLinuxLinger().status : "not_applicable";
		this.#lspEnabled = (options.enableLsp ?? LSP_ENABLED) && LSP_PLATFORM_SUPPORTED;
		this.memoryBudget =
			options.agentOptions?.memoryBudget ??
			new MemoryBudget(
				options.agentOptions?.memoryProvider ? { memoryProvider: options.agentOptions.memoryProvider } : {},
			);

		this.fffHost = new FffHost({ log: this.#log });

		this.files = new Files({
			uploads: this.paths.uploads,
			draftHistoryDir: this.paths.draftHistoryDir,
			nodeHome: this.paths.home,
			userHome: this.account.home,
			maxJsonBytes: (peer) => this.effectiveProducerBudget(peer),
			fffHost: this.fffHost,
			...(this.#lspEnabled ? { onFileWritten: (writtenPath: string) => this.lsp?.onFileWritten(writtenPath) } : {}),
			log: this.#log,
		});

		this.review = new LocalReview({
			nodeHome: this.paths.home,
			userHome: this.account.home,
			uploadsDir: this.paths.uploads,
			files: this.files,
			changed: (path) => { this.#broadcast({ type: "review.changed", path }); },
			log: this.#log,
			resident: (tree) => this.agents.residentConversation(tree),
			activity: (agentId) => this.agents.reviewActivity(agentId),
			inUse: (tree, agentId) => this.agents.usesDirectory(tree, agentId)
				|| [...this.#terminals.values()].some(pty => !pty.terminal.exited && inside(pty.liveCwd ?? pty.realCwd, tree)),
		});

		this.checkouts = new Checkouts({
			config: () => this.config(),
			save: (config) => saveConfig(this.paths, config),
			terminalCwds: () => [...this.#terminals.values()].filter((pty) => !pty.terminal.exited).map((pty) => pty.liveCwd ?? pty.realCwd),
			scanned: (list, changed) => this.#checkoutsScanned(list, changed),
			nodeHome: this.paths.home,
			uploadsDir: this.paths.uploads,
			userHome: this.account.home,
			maxJsonBytes: () => this.effectiveProducerBudget(),
			directoryLease: this.directoryLease,
			log: this.#log,
		});

		this.models = new ModelsManager({
			paths: this.paths,
			log: this.#log,
			...options.modelsOptions,
		});

		const baseOnMemoryPressure = options.agentOptions?.onMemoryPressure;
		const onMemoryPressure =
			this.#lspEnabled || baseOnMemoryPressure
				? async () => {
						const lspFreed = this.lsp ? await this.lsp.evictForMemoryPressure() : false;
						const extraFreed = baseOnMemoryPressure ? await baseOnMemoryPressure() : false;
						return lspFreed || extraFreed;
					}
				: undefined;

		this.agents = new AgentManager({
			review: this.review,
			paths: this.paths,
			config: () => this.config(),
			place: (realCwd) => place(realCwd, this.checkouts.list.checkouts),
			broadcast: (message, exclude) => {
				this.#broadcast(message, undefined, exclude as Peer | undefined);
			},
			log: this.#log,
			nodeId: () => this.#options.nodeId?.() ?? "local",
			userHome: this.account.home,
			onChanged: () => this.onTerminalsChanged(),
			fffHost: this.fffHost,
			lookupModelInfo: (providerId, modelId) => this.models.lookupCachedModel(providerId, modelId),
			resolveModelInfo: (providerId, modelId) => this.models.resolveModelInfo(providerId, modelId),
			...options.agentOptions,
			memoryBudget: this.memoryBudget,
			directoryLease: this.directoryLease,
			...(onMemoryPressure ? { onMemoryPressure } : {}),
		});

		this.rtc = new RtcManager({
			paths: this.paths,
			config: () => this.config(),
			lastHubPongAt: () => this.#options.lastHubPongAt?.() ?? Date.now(),
			onDesktopLeaseChanged: (lease) => {
				this.agents.broadcastDesktopLease(lease);
			},
			onTerminalDataChannel: (peer, rtcId, data) => {
				this.#handleRtcTerminalData(peer, rtcId, data);
			},
			log: this.#log,
			...options.rtcOptions,
		});

		this.browser = new BrowserManager({
			paths: this.paths,
			resolveAgent: (agentId) => this.agents.resolveForBrowser(agentId),
			onLeaseChanged: (sessionId, lease) => {
				this.agents.broadcastBrowserLease(sessionId, lease);
			},
			sendRtcBrowserFrame: (peer, frame) => {
				if (!peer.channelId || !peer.clientFingerprint) return false;
				return this.rtc.sendBrowserFrameToPeer({ channelId: peer.channelId, clientFingerprint: peer.clientFingerprint }, frame);
			},
			log: this.#log,
			...options.browserOptions,
		});

		if (this.#lspEnabled) {
			this.lsp = new LspManager({
				paths: this.paths,
				config: () => this.config(),
				saveConfig: (config) => saveConfig(this.paths, config),
				rawWorkspaceRoots: () => this.checkouts.rawWorkspaceRoots(),
				memoryBudget: this.memoryBudget,
				isPeerRegistered: (peer) => this.#peers.has(peer),
				effectiveProducerBudget: (peer) => this.effectiveProducerBudget(peer),
				hasLiveAgents: () => this.agents.liveCount > 0,
				hasQueuedAgents: () => this.agents.list().agents.some((a) => a.runState === "queued"),
				notifyMemoryReclaimed: () => this.agents.notifyMemoryReclaimed(),
				userHome: this.account.home,
				log: this.#log,
				...options.lspOptions,
			});
			if (!options.lspOptions?.installer) {
				this.lspInstaller = new LspInstaller({
					paths: this.paths,
					memoryBudget: this.memoryBudget,
					rawWorkspaceRoots: () => this.checkouts.rawWorkspaceRoots(),
					getWatchdogInfo: () => this.lsp!.watchdogInfo,
					stopServersForId: (serverId) => this.lsp!.stopServersForId(serverId),
					clearStickyCrashForServerId: (serverId) => this.lsp!.clearStickyCrashForServerId(serverId),
					broadcastState: (event) => this.lsp!.broadcastState(event),
					isPeerRegistered: (peer) => this.#peers.has(peer),
					userHome: this.account.home,
					log: this.#log,
					...options.lspInstallerOptions,
				});
				this.lsp.setInstaller(this.lspInstaller);
			}
		}

		if (LATEX_SUPPORTED) {
			this.latex = new LatexService({
				directory: this.paths.latexDir,
				toolsDirectory: this.paths.toolsTectonicDir,
				pathPolicy: { nodeHome: this.paths.home, uploadsDir: this.paths.uploads, userHome: this.account.home },
				log: this.#log,
				...options.latexOptions,
			});
		}

		this.autoUpgrade = new AutoUpgradeManager({
			paths: this.paths,
			config: () => this.config(),
			saveConfig: (next) => saveConfig(this.paths, next),
			currentVersion: VERSION,
			currentBuildNumber: BUILD_NUMBER,
			isIdleForAutoUpgrade: () =>
				this.agents.activeRunCount() === 0 &&
				this.liveTerminals === 0 &&
				this.rtc.stats().activeCount === 0 &&
				!this.browser.hasActiveSession() &&
				!this.lspInstaller?.hasActiveInstall() &&
				!this.latex?.active,
			isUpgradeInFlight: () => this.#upgradeInFlight,
			acquireUpgradeLock: () => {
				if (this.#upgradeInFlight) return false;
				this.#upgradeInFlight = true;
				return true;
			},
			releaseUpgradeLock: () => {
				this.#upgradeInFlight = false;
			},
			onLaunchSupervisor: (ctx) => {
				if (this.#options.onUpgradeStaged) {
					this.#options.onUpgradeStaged(ctx);
					return;
				}
				const cfg = this.config();
				const currentBuildNumber = Math.max(BUILD_NUMBER, cfg.buildNumber ?? 0);
				const currentCliEntry = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
				spawnDetachedUpgradeSupervisor({
					paths: this.paths,
					supervisorScript: ctx.supervisorScript,
					targetDir: ctx.releaseDir,
					targetVersion: ctx.targetVersion,
					targetBuildNumber: ctx.targetBuildNumber,
					...(ctx.previousDir ? { previousDir: ctx.previousDir } : {}),
					previousEntry: currentCliEntry,
					previousPid: process.pid,
					previousVersion: VERSION,
					previousBuildNumber: currentBuildNumber,
					delayMs: 250,
				});
			},
			log: this.#log,
			...options.autoUpgradeOptions,
		});

		this.gc = new NodeGc({
			paths: this.paths,
			config: () => this.config(),
			checkouts: this.checkouts,
			directoryLease: this.directoryLease,
			files: this.files,
			...(this.lsp ? { lsp: this.lsp } : {}),
			...(this.lspInstaller ? { lspInstaller: this.lspInstaller } : {}),
			...(this.latex ? { latex: this.latex } : {}),
			autoUpgrade: this.autoUpgrade,
			isUpgradeInFlight: () => this.#upgradeInFlight,
			getActiveTerminalIds: () => {
				const ids = new Set<string>(this.#terminals.keys());
				for (const id of this.#restartingTerminalIds) ids.add(id);
				return ids;
			},
			getLiveTerminalCwds: () =>
				[...this.#terminals.values()].filter((pty) => !pty.terminal.exited).map((pty) => pty.liveCwd ?? pty.realCwd),
			worktreeUsage: (tree) => this.agents.worktreeUsage(tree),
			...(options.cloudEntryPath ? { cloudEntryPath: options.cloudEntryPath } : {}),
			log: this.#log,
			...options.gcOptions,
		});
		this.gc.start();

		this.#cloudTransitionRetryMs = Math.max(10, Math.floor(options.cloudTransitionRetryMs ?? 5_000));
		try {
			this.#cloudPairingGen = currentPairingGen(this.config());
		} catch {
			this.#cloudPairingGen = 1;
		}
		this.#cloudLastMode = effectiveCloudControlConfig(this.config()).mode;
		this.agents.setOnSessionIdle((agentId) => void this.#cloudOnTurnSettled(agentId));
		this.agents.setOnCloudTurnFailed((agentId, opId, reason) => void this.#cloudOnTurnFailed(agentId, opId, reason));
		this.agents.setOnOwnerHint((agentId, command) => this.#handleOwnerHint(agentId, command));
		this.agents.setOnAgentQuestionAsked((agentId, requestId, questions) => {
			this.#appendAgentQuestionEvent(agentId, { type: "question_asked", requestId, questions });
		});
		this.agents.setOnAgentQuestionClosed((agentId, requestId, close) => {
			this.#appendAgentQuestionEvent(agentId, {
				type: "question_closed",
				requestId,
				...(close.answers ? { answers: close.answers } : {}),
				...(close.from ? { from: close.from } : {}),
			});
		});
		this.#cloudModeTimer = setInterval(() => this.#checkCloudModeTightening(), 1_000);
		this.#cloudModeTimer.unref?.();
		this.checkouts.poke();
		this.#scheduleCwdPoll(timing.foregroundPollMs);

		this.#pongCheckTimer = setInterval(() => {
			this.rtc.checkHubPongStaleness();
		}, 5_000);
		this.#pongCheckTimer.unref();
	}

	config(): Config {
		return loadConfig(this.paths);
	}

	get terminalCount(): number {
		return this.#terminals.size;
	}
	get liveTerminals(): number {
		return [...this.#terminals.values()].filter((t) => !t.terminal.exited).length;
	}

	/** Records the active server WS `welcome.limits.maxFrameBytes` observed by `Link`. */
	setTransportMaxFrameBytes(maxFrameBytes: number | undefined): void {
		this.#transportMaxFrameBytes = maxFrameBytes;
	}

	/** Effective pre-seal inner UTF-8 JSON ceiling for `peer` (or active server link / 1 MiB default). */
	effectiveMaxInnerJson(peer?: Peer): number {
		const peerMax = peer?.maxInnerJsonBytes?.();
		if (typeof peerMax === "number" && Number.isFinite(peerMax) && peerMax > 0) {
			return peerMax;
		}
		return maxInnerJsonForFrame(this.#transportMaxFrameBytes ?? this.#options.maxFrameBytes?.());
	}

	/** Target serialized inner UTF-8 JSON budget for daemon producers (`<= 700 KiB` for 1 MiB server frames). */
	effectiveProducerBudget(peer?: Peer): number {
		const peerMax = peer?.maxInnerJsonBytes?.();
		if (typeof peerMax === "number" && Number.isFinite(peerMax) && peerMax > 0) {
			return Math.min(LIMITS.maxProducerJsonBytes, Math.max(0, peerMax - 60 * KiB));
		}
		return producerJsonBudgetForFrame(this.#transportMaxFrameBytes ?? this.#options.maxFrameBytes?.());
	}

	// -----------------------------------------------------------------------------------------------------------
	// Peers & Revocation Fencing

	welcome(peer?: Peer): Welcome {
		return {
			type: "welcome",
			node: this.#options.nodeId?.() ?? "local",
			name: this.#options.nodeName?.() || hostname().slice(0, 64) || "pika-node",
			host: hostname().slice(0, 255) || "localhost",
			home: this.account.home,
			version: VERSION,
			buildNumber: BUILD_NUMBER,
			activeRuns: this.agents.activeRunCount(),
			protocolVersion: PROTOCOL_VERSION,
			role: "admin",
			// `node-gc` is advertised ONLY to authenticated non-local E2E owner peers: the base
			// capability list contains it, so filter it out for local-socket and `member` peers
			// (and for the peer-less internal welcome) instead of trusting the handler gate alone.
			capabilities: projectCapabilities(CAPABILITIES, { enableLsp: this.#lspEnabled }).filter(
				(cap) => cap !== NODE_GC_CAPABILITY || isAuthenticatedOwnerE2ePeer(peer),
			)
				.concat(this.models.magpieImagesAvailable() ? [MAGPIE_IMAGES_CAPABILITY] : [])
				.concat(this.latex ? [LATEX_CAPABILITY, LATEX_FOLDER_CAPABILITY] : []),
			limits: {
				maxRecordBytes: LIMITS.maxRecordBytes,
				maxSnapshotBytes: LIMITS.maxSnapshotBytes,
				maxReadBytes: LIMITS.maxReadBytes,
				maxUploadBytes: LIMITS.maxUploadBytes,
				maxUploadChunkBytes: LIMITS.maxUploadChunkBytes,
			},
		};
	}

	addPeer(peer: Peer): void {
		this.#peers.add(peer);
		peer.send(this.welcome(peer));
		const rtcPeer = this.#asRtcPeer(peer);
		if (rtcPeer) {
			this.rtc.onPlane1Reconnect(rtcPeer);
		}
	}

	removePeer(peer: Peer): void {
		if (!this.#peers.delete(peer)) return;
		if (peer.channelId) {
			this.rtc.onPlane1Disconnect(peer.channelId);
			this.browser.suspendChannel(peer.channelId, "plane1_disconnect");
			this.#detachMatchingRtcTermPeers((tp) => tp.channelId === peer.channelId);
		}
		this.#detachPeerFromPtys(peer);
		this.browser.detachPeer(peer);
		this.models.cancelPeer(peer);
		this.agents.detachPeer(peer);
		this.lsp?.detachPeer(peer);
		this.latex?.detachPeer(peer);
		this.files.closePeer(peer);
		this.gc.onPeerDisconnected(peer);
	}

	/** 0 s revocation fence on `clients.remove` or allowlist removal (RFC-005 §3.1.1). */
	onClientRevoked(fingerprint: string, reason = "client_removed"): void {
		this.rtc.onClientRemoved(fingerprint);
		this.browser.revokeFingerprint(fingerprint, reason);
		this.lsp?.onClientRevoked(fingerprint);
		this.gc.onClientRevoked(fingerprint);
		this.#detachMatchingRtcTermPeers((tp) => tp.clientFingerprint === fingerprint);
	}

	/** 0 s revocation fence on hub `4401` revocation (RFC-005 §3.1.1). */
	onHubRevoked(): void {
		this.rtc.onHubRevoked();
		this.#detachMatchingRtcTermPeers(() => true);
		for (const [, lease] of this.browser.getAllActiveLeases()) {
			if (lease.holderFingerprint) this.browser.revokeFingerprint(lease.holderFingerprint, "revoked");
		}
	}

	#detachPeerFromPtys(peer: Peer): void {
		const key = this.#clientKey(peer);
		for (const pty of this.#terminals.values()) {
			const removed = pty.attachments.delete(peer);
			if (pty.owner === peer) pty.owner = undefined;
			if (removed) {
				let stillAttached = false;
				for (const other of pty.attachments.keys()) {
					if (this.#clientKey(other) === key) {
						stillAttached = true;
						break;
					}
				}
				if (!stillAttached) {
					pty.deduper.removeClient(key);
				}
			}
		}
	}

	#detachRtcTermPeer(rtcId: string): void {
		const termPeer = this.#rtcTermPeers.get(rtcId);
		if (!termPeer) return;
		this.#rtcTermPeers.delete(rtcId);
		this.#detachPeerFromPtys(termPeer);
	}

	#detachMatchingRtcTermPeers(pred: (termPeer: Peer) => boolean): void {
		for (const [rtcId, termPeer] of [...this.#rtcTermPeers.entries()]) {
			if (pred(termPeer)) this.#detachRtcTermPeer(rtcId);
		}
	}

	#asRtcPeer(peer: Peer): RtcPeer | undefined {
		if (!peer.channelId || !peer.clientFingerprint) return undefined;
		return {
			name: peer.name,
			get closed() {
				return peer.closed;
			},
			channelId: peer.channelId,
			clientFingerprint: peer.clientFingerprint,
			...(peer.clientLabel ? { clientLabel: peer.clientLabel } : {}),
			role: "admin",
			send: (msg) => peer.send(msg),
		};
	}

	#clientKey(peer: Peer): string {
		return peer.clientFingerprint ?? peer.channelId ?? peer.name;
	}

	#sendOrdered(peer: Peer, message: NodeMessage, pty?: Pty): void {
		const attachment = pty?.attachments.get(peer);
		if (attachment) this.#enqueue(pty!, attachment, { message, bytes: messageBytes(message) });
		else peer.send(message);
	}

	/** Broadcasts encrypted pairing lifecycle events (`clients.pair_requested`, `clients.pair_resolved`) to all open authorized peers. */
	broadcastPairEvent(event: Extract<NodeEvent, { type: "clients.pair_requested" | "clients.pair_resolved" }>): void {
		this.#broadcast(event);
	}

	/** Broadcasts an additive `clients.changed` notification to all open authorized peers. */
	broadcastClientsChanged(): void {
		this.#broadcast({ type: "clients.changed" });
	}

	/** Sends to every peer; to an attached one through its terminal queue, so it stays ordered with output. */
	#broadcast(message: NodeEvent, pty?: Pty, exclude?: Peer): number {
		let delivered = 0;
		for (const peer of this.#peers) {
			if (peer === exclude) continue;
			this.#sendOrdered(peer, message, pty);
			delivered++;
		}
		return delivered;
	}

	// -----------------------------------------------------------------------------------------------------------
	// Messages

	/** Single removal path used by both web `clients.remove` and CLI `local.clients_remove` over the socket. */
	removeClientByPrefix(prefixOrFingerprint: string): ClientKey {
		const removed = removeClient(this.paths, prefixOrFingerprint);
		this.onClientRevoked(removed.fingerprint, "clients.remove");
		const cancelledPids = this.pairTokens.cancelForClient(removed.fingerprint);
		this.#options.onClientsChanged?.(removed.fingerprint);
		for (const pid of cancelledPids) {
			this.#options.onPairRejected?.(pid, "client_removed");
			this.#broadcast({ type: "clients.pair_resolved", pid, outcome: "cancelled" });
		}
		this.broadcastClientsChanged();
		return removed;
	}

	/** Handles local-only Unix socket commands (never reachable by remote E2E channels). */
	#handleLocalControl(peer: Peer, value: unknown): boolean {
		if (!peer.isLocal || !value || typeof value !== "object") return false;
		const msg = value as Record<string, unknown>;
		const type = typeof msg.type === "string" ? msg.type : "";
		if (!type.startsWith("local.")) return false;
		const id = typeof msg.id === "string" ? msg.id : "";
		if (!id) return true;

		void (async (): Promise<NodeMessage> => {
			try {
				if (type === "local.pair_create") {
					const nodeId = this.#options.nodeId?.();
					if (!nodeId || nodeId === "local") {
						throw new NodeError("not_ready", "daemon is not online with a server (run `pika-node status` or `pika-node join <url>` first)");
					}
					const token = this.pairTokens.createDirect();
					const nodeFingerprint = this.#options.nodeFingerprint?.() ?? (await loadIdentity(this.paths)).fingerprint;
					return {
						type: "reply",
						id,
						result: {
							pid: token.pid,
							secret: token.secret,
							nodeId,
							nodeFingerprint,
							remainingMs: token.remainingMs,
						},
					};
				}
				if (type === "local.pair_status") {
					const pid = typeof msg.pid === "string" ? msg.pid : "";
					if (!pid) throw new NodeError("invalid", "pid is required");
					return { type: "reply", id, result: { status: this.pairTokens.getStatus(pid) ?? null } };
				}
				if (type === "local.pair_cancel") {
					const pid = typeof msg.pid === "string" ? msg.pid : "";
					if (!pid) throw new NodeError("invalid", "pid is required");
					const { changed } = this.pairTokens.cancel(pid);
					return { type: "reply", id, result: { cancelled: changed } };
				}
				if (type === "local.server_switch_prepare") {
					// Stage a credential/account switch through the running daemon: verify the
					// daemon-confirmed tenant identity, then quiesce (hard reset) BEFORE the CLI
					// publishes the new server config, so rotation never bypasses quiescence and
					// a same-account rotation hot-refreshes without wiping state.
					const nextUrl = typeof msg.url === "string" ? msg.url.replace(/\/+$/, "") : "";
					const nextCredential = typeof msg.credential === "string" ? msg.credential : "";
					const current = this.config().server;
					const sameUrl = Boolean(current && nextUrl && current.url.replace(/\/+$/, "") === nextUrl);
					const sameCredential = Boolean(current && nextCredential && current.credential === nextCredential);
					const daemonTenantId = this.#cloudTenantId;
					const storedTenantId = this.config().tenantId;
					const tenantMismatch = Boolean(daemonTenantId && storedTenantId && daemonTenantId !== storedTenantId);
					const rotation = sameUrl && !sameCredential && !tenantMismatch;
					if (!rotation) await this.hardReset("server_switch");
					// P1-1: the daemon OWNS the config commit. Persist the new server config from
					// fresh daemon state (never the CLI's stale snapshot) and ask the link to
					// reconnect, so CLI can never overwrite the reset with stale pairing state.
					if (nextUrl && nextCredential) {
						const fresh = this.config();
						fresh.server = { url: nextUrl, credential: nextCredential };
						saveConfig(this.paths, fresh);
						this.#options.onServerConfigCommitted?.();
					}
					return {
						type: "reply",
						id,
						result: { rotation, committed: true, tenantId: daemonTenantId ?? storedTenantId ?? null, pairingGen: this.#cloudPairingGen },
					};
				}
				if (type === "local.clients_remove") {
					const prefix = typeof msg.prefix === "string" ? msg.prefix : "";
					if (!prefix) throw new NodeError("invalid", "fingerprint prefix is required");
					const client = mapNotFound(() => this.removeClientByPrefix(prefix));
					return { type: "reply", id, result: { client, removed: true } };
				}
				throw new NodeError("unsupported", `unknown local request ${type}`);
			} catch (error) {
				const failure = asNodeError(error);
				return { type: "reply", id, error: { code: failure.code, message: failure.message } };
			}
		})().then((reply) => peer.send(reply));
		return true;
	}

	/** Handles one inner message from a peer (already decrypted and JSON-parsed). */
	handle(peer: Peer, value: unknown): void {
		if (this.#handleLocalControl(peer, value)) return;
		const parsed = parseClientMessage(value);
		if (!parsed.ok) {
			if (parsed.id) {
				const code = parsed.reason === "unknown" ? "unsupported" : "invalid";
				peer.send({
					type: "reply",
					id: parsed.id,
					error: {
						code,
						message: parsed.reason === "unknown" ? `unknown request ${parsed.type ?? ""}`.trim() : `invalid ${parsed.type} parameters`,
					},
				});
			} else if (parsed.reason === "invalid") {
				peer.send({ type: "error", code: "invalid", message: `invalid ${parsed.type} message` });
			}
			return;
		}
		const message = parsed.message;
		if (!("id" in message)) {
			try {
				this.#notice(peer, message);
			} catch (error) {
				const failure = asNodeError(error);
				const terminalId = "terminalId" in message ? message.terminalId : undefined;
				peer.send({ type: "error", code: failure.code, message: failure.message, ...(terminalId ? { terminalId } : {}) });
			}
			return;
		}
		const request = message;
		void (async () => {
			try {
				const reply: NodeMessage = { type: "reply", id: request.id, result: await this.#request(peer, request) };
				const maxBytes = this.effectiveMaxInnerJson(peer);
				const replyBytes = utf8Length(JSON.stringify(reply));
				if (replyBytes > maxBytes) {
					this.#log(`request ${request.type} reply exceeded max inner JSON (${replyBytes} > ${maxBytes} bytes); substituting too_large`);
					return {
						type: "reply",
						id: request.id,
						error: {
							code: "too_large",
							message: `${request.type} reply exceeds ${maxBytes} bytes (${replyBytes} bytes)`,
						},
					} as NodeMessage;
				}
				return reply;
			} catch (error) {
				const failure = asNodeError(error);
				if (failure.code === "io" && !(error instanceof NodeError))
					this.#log(`request ${request.type} failed: ${(error as Error).stack ?? error}`);
				return {
					type: "reply",
					id: request.id,
					error: { code: failure.code, message: failure.message, ...(failure.current ? { current: failure.current } : {}) },
				} as NodeMessage;
			}
		})().then((reply) => peer.send(reply));
	}

	#requireRtcPeer(peer: Peer): RtcPeer {
		const rtcPeer = this.#asRtcPeer(peer);
		if (!rtcPeer) throw new NodeError("unsupported", "rtc requires an authenticated channel");
		return rtcPeer;
	}

	async #request(peer: Peer, request: Request): Promise<object> {
		switch (request.type) {
			// Terminals
			case "term.create":
				return { terminal: this.#announce(peer, this.create(request, peer)) };
			case "term.list":
				return this.#listTerminals(peer, request.id);
			case "term.attach": {
				const pty = this.#terminal(request.terminalId);
				return await this.#attach(pty, peer, request.id);
			}
			case "term.detach":
				this.#terminal(request.terminalId).attachments.delete(peer);
				return {};
			case "term.cwd": {
				const pty = this.#terminal(request.terminalId);
				if (pty.terminal.exited) throw new NodeError("exited", "the terminal has exited");
				const live = await processCwd(pty.terminal.pid);
				if (live) this.#moved(pty, live);
				return { cwd: live ?? pty.cwd };
			}
			case "term.rename": {
				const pty = this.#terminal(request.terminalId);
				const label = request.label?.trim() || undefined;
				if (label !== pty.label) {
					pty.label = label;
					this.#broadcast({ type: "term.renamed", terminalId: pty.id, label: label ?? null }, pty);
				}
				return { terminal: this.#info(pty) };
			}
			case "term.kill": {
				const pty = this.#terminal(request.terminalId);
				if (pty.terminal.exited) this.#remove(pty);
				else pty.terminal.kill(request.signal ?? "SIGTERM");
				return {};
			}
			case "term.restart":
				return { terminal: this.#restart(peer, this.#terminal(request.terminalId)) };

			// Clients allowlist (every allowlisted client has unified owner privileges; `role` defaults to `"admin"` on the wire)
			case "clients.list":
				return {
					clients: readClients(this.paths).clients,
					pending: readPending(this.paths),
					pairRequests: this.pairTokens.listPendingRequests(),
				};
			case "clients.allow":
				return mapNotFound(() => {
					const client = allowPending(this.paths, request.fingerprint, Date.now(), {
						role: request.role ?? "admin",
						...(request.label ? { label: request.label } : {}),
					});
					this.#options.onClientsChanged?.();
					this.broadcastClientsChanged();
					return { client };
				});
			case "clients.remove":
				return mapNotFound(() => {
					this.removeClientByPrefix(request.fingerprint);
					return { removed: true };
				});
			case "clients.pair_create": {
				const { token, replacedPid } = this.pairTokens.createConfirm(peer.clientFingerprint);
				if (replacedPid) {
					this.#options.onPairRejected?.(replacedPid, "pair_denied");
					this.#broadcast({ type: "clients.pair_resolved", pid: replacedPid, outcome: "cancelled" });
				}
				const nodeFingerprint = this.#options.nodeFingerprint?.() ?? (await loadIdentity(this.paths)).fingerprint;
				return {
					pid: token.pid,
					secret: token.secret,
					nodeFingerprint,
					remainingMs: token.remainingMs,
				};
			}
			case "clients.pair_cancel": {
				const { changed } = this.pairTokens.cancel(request.pid);
				this.#options.onPairRejected?.(request.pid, "pair_denied");
				if (changed) {
					this.#broadcast({ type: "clients.pair_resolved", pid: request.pid, outcome: "cancelled" });
				}
				return { cancelled: changed };
			}
			case "clients.pair_approve": {
				let writeFailed = false;
				let client: ClientKey;
				try {
					client = this.pairTokens.approve(request.pid, request.checkCode, (entry) => {
						try {
							return upsertClient(this.paths, entry);
						} catch (error) {
							writeFailed = true;
							throw error;
						}
					});
				} catch (error) {
					if (writeFailed) {
						this.#options.onPairRejected?.(request.pid, "closed");
						this.#broadcast({ type: "clients.pair_resolved", pid: request.pid, outcome: "cancelled" });
					}
					throw error;
				}
				this.#options.onClientsChanged?.();
				this.broadcastClientsChanged();
				this.#broadcast({ type: "clients.pair_resolved", pid: request.pid, outcome: "approved" });
				this.#options.onPairApproved?.(request.pid, client);
				return { client };
			}
			case "clients.pair_deny": {
				const { changed } = this.pairTokens.deny(request.pid);
				this.#options.onPairRejected?.(request.pid, "pair_denied");
				if (changed) {
					this.#broadcast({ type: "clients.pair_resolved", pid: request.pid, outcome: "denied" });
				}
				return { denied: changed };
			}

			// Checkouts & worktrees
			case "checkouts.list":
				return await this.checkouts.scan();
			case "checkout.add":
				return { checkout: await this.checkouts.add(request.path) };
			case "checkout.clone":
				return { checkout: await this.checkouts.clone(request) };
			case "checkout.create":
				return { checkout: await this.checkouts.create(request) };
			case "checkout.hide":
				await this.checkouts.hide(request.checkoutId);
				return {};
			case "checkout.unhide":
				return { checkout: await this.checkouts.unhide(request.checkoutId) };
			case "checkout.update":
				return { checkout: await this.checkouts.update(request.checkoutId, request) };
			case "worktree.create":
				return this.#worktreeCreate(peer, request);
			case "worktree.remove":
				return this.checkouts.removeWorktree(request.checkoutId, request.path, {
					deleteBranch: request.deleteBranch === true,
					ready: (checkout, worktree) => this.#releaseWorktree(checkout, worktree, request.force === true),
					verifyUnderRemoveLease: (checkout, worktree) => this.#verifyWorktreeRemovalUnderLease(checkout, worktree),
					afterRemove: (checkout, worktree) => this.#afterWorktreeRemoved(checkout, worktree),
				});

			// Headless agent-host pool (RFC-004 §3.2–3.3, Wave 2 polymorphic `agent.spawn`)
			case "agent.list":
				return this.agents.list({ includeArchived: request.includeArchived });
			case "agent.spawn":
				return await this.agents.spawn(peer, request);
			case "agent.prewarm":
				return this.agents.prewarm(request.agentId);
			case "agent.attach":
				return this.agents.attach(peer, request);
			case "agent.entries":
				return this.agents.entries(request);
			case "agent.entry_read":
				return this.agents.entryRead(request);
			case "agent.context_details":
				return await this.agents.contextDetails(request.agentId, request.category, this.effectiveProducerBudget(peer));
			case "agent.detach":
				this.agents.detach(peer, request.agentId);
				return {};
			case "agent.command":
				return await this.agents.command(request.agentId, request.command);
			case "agent.process":
				return await this.agents.processControl(request.agentId, request.processId, request.action, request.tailBytes);
			case "agent.respond":
				return { agent: this.agents.respond(request.agentId, request.requestId, request.response) };
			case "agent.archive":
				return { agent: await this.agents.archive(request) };
			case "agent.dismiss_interruption":
				return { agent: this.agents.dismissInterruption(request.agentId) };
			case "agent.resume":
				return { agent: await this.agents.resume(request.sessionId) };
			case "agent.delete":
				return await this.agents.delete(request.sessionId);
			case "agent.stop":
				this.agents.stop(request.agentId, request.signal);
				return {};
			case "agent.take_over":
				return await this.#e2eAgentTakeOver(request);
			case "agent.models":
				return await this.models.catalog();
			case "conversation.updateTools":
				throw new NodeError("unsupported", "Local node conversations have been removed; use Cloud Conversations");

			// Models & provider auth
			case "models.status":
				return await this.models.status();
			case "models.login_start":
			case "models.login_respond":
			case "models.logout":
			case "models.sync_magpie": {
				// RFC-016 §6.1: paired nodes receive tenant providers from the Cloud Vault snapshot; local mutation is banned.
				if (this.config().tenantId) {
					throw new NodeError("forbidden", "provider credentials are managed by the Cloud Vault; local mutation is disabled while paired");
				}
				if (request.type === "models.login_start") return await this.models.loginStart(peer, request);
				if (request.type === "models.login_respond") {
					this.models.loginRespond(peer, request);
					return {};
				}
				if (request.type === "models.logout") {
					await this.models.logout(request.providerId);
					return {};
				}
				return await this.models.syncMagpie(request);
			}
			case "models.login_cancel":
				this.models.loginCancel(peer, request.loginId);
				return {};
			case "magpie.quota":
				return await this.models.magpieQuota(request);
			case "images.listModels":
				return await this.models.imagesListModels();
			case "images.generate":
				return await this.models.imagesGenerate(request);
			case "images.read":
				return this.models.imagesRead(request, this.effectiveProducerBudget(peer));
			case "images.release":
				this.models.imagesRelease(request.jobId);
				return {};

			// Node operational RPCs (RFC-004 §3.1.3 & RFC-006 §3.3)
			case "node.diagnostics":
				return await collectDiagnostics(
					{
						paths: this.paths,
						startedAt: this.#startedAt,
						checkoutPaths: () => this.checkouts.list.checkouts.map((c) => c.path),
						workers: () => this.agents.collectWorkerDiagnostics(),
						activeProcessesCount: () => this.agents.activeProcessesCount(),
						rttMs: () => this.#options.rttMs?.(),
						rtcStats: () => this.rtc.stats(),
						coalescingStats: () => this.agents.coalescingStats(),
						workerStderrTails: () => ({
							...this.agents.workerStderrTails(),
							...(this.lsp ? this.lsp.stderrTails() : {}),
						}),
						lingerStatus: () => this.#lingerStatus,
						sandbox: async () => {
							const d = await getSandboxDiagnostic(this.paths, { config: this.config() });
							const { overrideFilePath, overrideFilePresent, ...diag } = d;
							return diag;
						},
					},
					{ includeLogs: request.includeLogs === true },
				);
			case "node.sandbox_status": {
				const d = await getSandboxDiagnostic(this.paths, { refresh: request.refreshProbe === true, config: this.config() });
				const { overrideFilePath, overrideFilePresent, ...diag } = d;
				return { diagnostic: diag, overrideFilePath, overrideFilePresent };
			}
			case "node.sandbox_config": {
				const cfg = this.config();
				const prev = cfg.sandbox && typeof cfg.sandbox === "object" ? { ...cfg.sandbox } : {};
				if (request.enabled === null) delete prev.enabled;
				else if (request.enabled !== undefined) prev.enabled = request.enabled;
				cfg.sandbox = prev;
				saveConfig(this.paths, cfg);
				if (request.clearOverrideFile === true) {
					try { const { rmSync } = await import("node:fs"); rmSync(join(this.paths.agentDir, "sandbox.json"), { force: true }); } catch { /* absent */ }
				}
				invalidateSandboxPreflight();
				const d = await getSandboxDiagnostic(this.paths, { refresh: true, config: this.config() });
				const { overrideFilePath, overrideFilePresent, ...diag } = d;
				return { diagnostic: diag, overrideFilePath, overrideFilePresent };
			}
			case "node.cloud_control_status": {
				const eff = effectiveCloudControlConfig(this.config());
				return {
					mode: eff.mode,
					source: eff.source === "default" ? "default" : "config",
				};
			}
			case "node.cloud_control_set": {
				const prevMode = effectiveCloudControlConfig(this.config()).mode;
				const cfg = this.config();
				cfg.cloudControl = { mode: request.mode };
				saveConfig(this.paths, cfg);
				this.#cloudLastMode = request.mode;
				const rank = { off: 0, "propose-only": 1, full: 2 } as const;
				if (rank[request.mode] < rank[prevMode]) {
					await this.#cloudEnforceModeTightening(request.mode);
				}
				return { mode: request.mode, source: "config" as const };
			}
			case "node.gc_scan": {
				if (!this.#peers.has(peer) || !isAuthenticatedOwnerE2ePeer(peer)) {
					throw new NodeError("forbidden", "node.gc_scan is restricted to authorized owner E2E channels");
				}
				return await this.gc.scan(peer, request, this.effectiveProducerBudget(peer));
			}
			case "node.gc_run": {
				if (!this.#peers.has(peer) || !isAuthenticatedOwnerE2ePeer(peer)) {
					throw new NodeError("forbidden", "node.gc_run is restricted to authorized owner E2E channels");
				}
				return await this.gc.run(peer, request);
			}
			case "node.upgrade_status":
				return await this.autoUpgrade.status({ checkNow: request.checkNow === true });
			case "node.upgrade_config":
				return await this.autoUpgrade.updateConfig({
					...(request.autoUpgrade !== undefined ? { autoUpgrade: request.autoUpgrade } : {}),
					...(request.checkIntervalMinutes !== undefined ? { checkIntervalMinutes: request.checkIntervalMinutes } : {}),
				});
			case "node.upgrade": {
				if (this.#upgradeInFlight) {
					throw new NodeError("conflict", "an upgrade is already in progress");
				}
				this.#upgradeInFlight = true;
				this.autoUpgrade.onManualUpgradeStarted();
				let handedOffToSupervisor = false;
				try {
					const cfg = this.config();
					const currentBuildNumber = Math.max(BUILD_NUMBER, cfg.buildNumber ?? 0);
					const currentCliEntry = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
					return await performUpgrade({
						paths: this.paths,
						config: cfg,
						saveConfig: (next) => saveConfig(this.paths, next),
						currentVersion: VERSION,
						currentBuildNumber,
						...(request.version ? { targetVersion: request.version } : {}),
						...(request.force !== undefined ? { force: request.force } : {}),
						...(request.drainTimeoutSec !== undefined ? { drainTimeoutSec: request.drainTimeoutSec } : {}),
						activeRunsCount: () => this.agents.activeRunCount(),
						waitForDrain: (ms) => this.agents.waitForDrain(ms),
						deferRuntimeSwitch: true,
						onStagedForSupervisor: (ctx) => {
							handedOffToSupervisor = true;
							if (this.#options.onUpgradeStaged) {
								this.#options.onUpgradeStaged(ctx);
								return;
							}
							spawnDetachedUpgradeSupervisor({
								paths: this.paths,
								supervisorScript: ctx.supervisorScript,
								targetDir: ctx.releaseDir,
								targetVersion: ctx.targetVersion,
								targetBuildNumber: ctx.targetBuildNumber,
								...(ctx.previousDir ? { previousDir: ctx.previousDir } : {}),
								previousEntry: currentCliEntry,
								previousPid: process.pid,
								previousVersion: VERSION,
								previousBuildNumber: currentBuildNumber,
								delayMs: 250,
							});
						},
						log: this.#log,
					});
				} finally {
					if (!handedOffToSupervisor) this.#upgradeInFlight = false;
				}
			}

			// RFC-005 BrowserTab
			case "browser.attach":
				return await this.browser.attach(peer, request);
			case "browser.detach":
				await this.browser.detach(peer, request.agentId);
				return {};
			case "browser.control":
				if (request.mode === "interactive" && request.pauseRun) {
					await this.agents.command(request.agentId, { type: "abort" }).catch(() => {});
				}
				return await this.browser.control(peer, request);
			case "browser.inspect":
				return await this.browser.inspect(peer, request);

			// RFC-005 WebRTC Plane 2
			case "rtc.open":
				return await this.rtc.open(this.#requireRtcPeer(peer), request);
			case "rtc.close": {
				const rtcPeer = this.#requireRtcPeer(peer);
				this.#detachRtcTermPeer(request.rtcId);
				await this.rtc.close(rtcPeer, request.rtcId, request.reason);
				return {};
			}
			case "rtc.control":
				return await this.rtc.control(this.#requireRtcPeer(peer), request);
			case "rtc.clipboard":
				await this.rtc.clipboard(this.#requireRtcPeer(peer), request);
				return {};

			// RFC-011 Automatic LSP support
			case "lsp.status":
			case "lsp.open":
			case "lsp.change":
			case "lsp.save":
			case "lsp.close":
			case "lsp.request":
			case "lsp.read_target":
			case "lsp.restart":
			case "lsp.trust_root":
			case "lsp.config_set":
			case "lsp.install":
			case "lsp.install_cancel":
			case "lsp.uninstall": {
				if (!this.#lspEnabled || !this.lsp) {
					throw new NodeError("unsupported", "LSP is not enabled on this node");
				}
				if (!this.#peers.has(peer)) {
					throw new NodeError("unsupported", "LSP requires a registered peer");
				}
				return await this.lsp.request(peer, request);
			}

			case "review.list":
			case "review.set":
				return this.review.request(request);

			case "latex.status":
			case "latex.put":
			case "latex.compile":
			case "latex.compileFolder":
			case "latex.read":
				if (!this.latex) throw new NodeError("unsupported", "LaTeX is not available on this machine");
				return await this.latex.request(peer, request);

			default:
				return this.files.request(peer, request);
		}
	}

	/** Handles `pika-term/1` DataChannel frames, restricted strictly to documented terminal ops (`NODE.md`). */
	#handleRtcTerminalData(rtcPeer: RtcPeer, rtcId: string, data: Buffer): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(data.toString("utf8"));
		} catch {
			return;
		}
		const sendRtcTermMessage = (msg: NodeMessage): void => {
			if (!rtcPeer.closed) {
				this.rtc.sendChannelData(rtcId, "pika-term/1", Buffer.from(JSON.stringify(msg), "utf8"), false);
			}
		};
		const checked = parseClientMessage(parsed);
		if (!checked.ok) {
			if (checked.type && !RTC_TERM_ALLOWED_TYPES.has(checked.type)) {
				sendRtcTermMessage(
					checked.id
						? {
								type: "reply",
								id: checked.id,
								error: { code: "unsupported", message: `${checked.type} is not allowed on pika-term/1` },
							}
						: {
								type: "error",
								code: "unsupported",
								message: `${checked.type} is not allowed on pika-term/1`,
							},
				);
				return;
			}
			if (checked.id) {
				const code = checked.reason === "unknown" ? "unsupported" : "invalid";
				sendRtcTermMessage({
					type: "reply",
					id: checked.id,
					error: {
						code,
						message: checked.reason === "unknown" ? `unknown request ${checked.type ?? ""}`.trim() : `invalid ${checked.type} parameters`,
					},
				});
			} else if (checked.reason === "invalid") {
				sendRtcTermMessage({ type: "error", code: "invalid", message: `invalid ${checked.type} message` });
			}
			return;
		}
		if (!RTC_TERM_ALLOWED_TYPES.has(checked.message.type)) {
			sendRtcTermMessage(
				"id" in checked.message
					? {
							type: "reply",
							id: checked.message.id,
							error: { code: "unsupported", message: `${checked.message.type} is not allowed on pika-term/1` },
						}
					: {
							type: "error",
							code: "unsupported",
							message: `${checked.message.type} is not allowed on pika-term/1`,
						},
			);
			return;
		}
		let termPeer = this.#rtcTermPeers.get(rtcId);
		if (!termPeer) {
			termPeer = {
				name: `rtc-term:${rtcId.slice(0, 8)}`,
				channelId: rtcPeer.channelId,
				clientFingerprint: rtcPeer.clientFingerprint,
				...(rtcPeer.clientLabel ? { clientLabel: rtcPeer.clientLabel } : {}),
				role: rtcPeer.role,
				get closed() {
					return rtcPeer.closed;
				},
				maxInnerJsonBytes: () => this.effectiveMaxInnerJson(),
				send: (msg) => {
					sendRtcTermMessage(msg);
				},
				buffered: () => this.rtc.buffered(rtcId),
			};
			this.#rtcTermPeers.set(rtcId, termPeer);
		}
		this.handle(termPeer, parsed);
	}

	/** Tells every other channel of a new terminal now, and its creator after the reply (which goes out first). */
	#announce(peer: Peer, pty: Pty): TerminalInfo {
		const terminal = this.#info(pty);
		for (const other of this.#peers) if (other !== peer) other.send({ type: "term.created", terminal });
		setImmediate(() => {
			if (!peer.closed) peer.send({ type: "term.created", terminal: this.#info(pty) });
		});
		return terminal;
	}

	#restart(peer: Peer, old: Pty): TerminalInfo {
		if (!old.terminal.exited) throw new NodeError("busy", "the terminal is still running");
		this.#restartingTerminalIds.add(old.id);
		this.#terminals.delete(old.id);
		let pty: Pty;
		try {
			pty = this.create(
				{
					cols: old.terminal.cols,
					rows: old.terminal.rows,
					cwd: old.cwd,
					...(old.spawn.argv ? { argv: old.spawn.argv } : {}),
					...(old.spawn.env ? { env: old.spawn.env } : {}),
					...(old.role ? { role: old.role } : {}),
				},
				peer,
			);
		} catch (error) {
			this.#terminals.set(old.id, old);
			this.#restartingTerminalIds.delete(old.id);
			throw error;
		}
		pty.label = old.label;
		const terminal = this.#announce(peer, pty);
		setImmediate(() => {
			this.#remove(old, pty.id);
			this.#restartingTerminalIds.delete(old.id);
		});
		return terminal;
	}

	#notice(peer: Peer, notice: Notice): void {
		switch (notice.type) {
			case "term.input": {
				const pty = this.#terminal(notice.terminalId);
				if (pty.terminal.exited) throw new NodeError("exited", "the terminal has exited");
				this.#nudgeCwdPoll();
				if (notice.writerEpoch !== undefined && notice.inSeq !== undefined) {
					const { apply, upToInSeq } = pty.deduper.accept(this.#clientKey(peer), notice.writerEpoch, notice.inSeq);
					if (apply) {
						pty.terminal.write(notice.data);
					}
					peer.send({
						type: "term.input_ack",
						terminalId: pty.id,
						writerEpoch: notice.writerEpoch,
						upToInSeq,
					});
				} else {
					pty.terminal.write(notice.data);
				}
				return;
			}
			case "term.resize": {
				const pty = this.#terminal(notice.terminalId);
				this.#resize(pty, peer, notice.cols, notice.rows, notice.claim === true);
				return;
			}
			case "browser.ack": {
				this.browser.ack(peer, notice.agentId, notice.frameSeq);
				return;
			}
			case "browser.input": {
				void this.browser.input(peer, notice.agentId, notice.event).catch((error) => {
					const failure = asNodeError(error);
					peer.send({ type: "error", code: failure.code, message: failure.message });
				});
				return;
			}
			case "rtc.offer":
				this.rtc.handleOffer(this.#requireRtcPeer(peer), notice);
				return;
			case "rtc.answer":
				this.rtc.handleAnswer(this.#requireRtcPeer(peer), notice);
				return;
			case "rtc.ice":
				this.rtc.handleIce(this.#requireRtcPeer(peer), notice);
				return;
			case "lsp.focus":
			case "lsp.cancel": {
				if (!this.#lspEnabled || !this.lsp) {
					throw new NodeError("unsupported", "LSP is not enabled on this node");
				}
				if (!this.#peers.has(peer)) {
					throw new NodeError("unsupported", "LSP requires a registered peer");
				}
				this.lsp.notice(peer, notice);
				return;
			}
		}
	}

	#terminal(id: string): Pty {
		const pty = this.#terminals.get(id);
		if (!pty) throw new NodeError("not_found", `no terminal ${id}`);
		return pty;
	}

	#info(pty: Pty): TerminalInfo {
		return {
			terminalId: pty.id,
			title: pty.terminal.title,
			cwd: pty.cwd,
			cols: pty.terminal.cols,
			rows: pty.terminal.rows,
			pid: pty.terminal.pid,
			createdAt: pty.createdAt,
			argv: pty.argv,
			...(pty.terminal.exited ? { exited: pty.terminal.exited } : {}),
			...(pty.label ? { label: pty.label } : {}),
			...(pty.placed ? { checkoutId: pty.placed.checkoutId, worktreePath: pty.placed.worktreePath } : {}),
			...(pty.role ? { role: pty.role } : {}),
		};
	}

	#compactTerminalArgv(info: TerminalInfo): TerminalInfo {
		const rawFirst = info.argv[0] ?? "";
		const first = utf8Length(rawFirst) > 256 ? `${clampUtf8Text(rawFirst, 253)}...` : rawFirst;
		const argv = info.argv.length > 1 ? [first, "..."] : [first];
		return { ...info, argv };
	}

	#listTerminals(peer: Peer, requestId: string): { terminals: TerminalInfo[]; truncated?: true } {
		const budget = this.effectiveProducerBudget(peer);
		const sorted = [...this.#terminals.values()].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
		const envelopeBytes = utf8Length(
			JSON.stringify({ type: "reply", id: requestId, result: { terminals: [], truncated: true } }),
		);
		const terminals: TerminalInfo[] = [];
		let totalBytes = envelopeBytes;
		let truncated = false;
		for (const pty of sorted) {
			const sep = terminals.length > 0 ? 1 : 0;
			let info = this.#info(pty);
			let itemBytes = utf8Length(JSON.stringify(info)) + sep;
			if (totalBytes + itemBytes > budget) {
				const compacted = this.#compactTerminalArgv(info);
				const compactedBytes = utf8Length(JSON.stringify(compacted)) + sep;
				if (totalBytes + compactedBytes <= budget) {
					info = compacted;
					itemBytes = compactedBytes;
					truncated = true;
				} else {
					truncated = true;
					break;
				}
			}
			totalBytes += itemBytes;
			terminals.push(info);
		}
		if (terminals.length < sorted.length) truncated = true;
		return truncated ? { terminals, truncated: true } : { terminals };
	}

	// -----------------------------------------------------------------------------------------------------------
	// Terminals

	#logTerminalError(id: string, step: string, error: unknown): void {
		const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
		this.#log(`terminal ${id}: ${step}: ${detail}`);
	}

	/** Releases the lease and tells clients once that the terminal exited; every step runs though one may throw. */
	#endTerminal(pty: Pty, code: number | null, signal: string | null): void {
		const step = (name: string, run: () => void) => {
			try { run(); } catch (error) { this.#logTerminalError(pty.id, name, error); }
		};
		step("release lease", () => { const release = pty.releaseDirectoryLease; pty.releaseDirectoryLease = undefined; release?.(); });
		step("broadcast exit", () => this.#broadcast({ type: "term.exit", terminalId: pty.id, code, signal }, pty));
		step("notify change", () => this.onTerminalsChanged());
		step("poke checkouts", () => this.checkouts.poke());
	}

	create(
		params: { cols: number; rows: number; cwd?: string; argv?: string[]; env?: Record<string, string>; role?: string },
		owner?: Peer,
	): Pty {
		if (this.#terminals.size >= MAX_TERMINALS) throw new NodeError("limit", `at most ${MAX_TERMINALS} terminals`);
		const cwd = params.cwd ?? this.account.home;
		const releaseDirectoryLease = this.directoryLease.tryAcquireUse(cwd);
		if (!releaseDirectoryLease) {
			throw new NodeError("busy", `${cwd} is currently being removed`);
		}
		try {
			let stat;
			try {
				stat = statSync(cwd);
			} catch {
				throw new NodeError("not_found", `no directory ${cwd}`);
			}
			if (!stat.isDirectory()) throw new NodeError("not_a_directory", `${cwd} is not a directory`);
			const id = newId();
			let env;
			try {
				env = spawnEnv({ account: this.account, env: params.env, lang: process.env.LANG });
			} catch (error) {
				if (error instanceof SpawnError) throw new NodeError("invalid", error.message);
				throw error;
			}
			const { file, args } = spawnCommand(this.account.shell, params.argv);
			const deduper = new TerminalInputDeduper();
			let pty: Pty | undefined;
			const terminal = new Terminal({
				file,
				args,
				cwd,
				env,
				cols: params.cols,
				rows: params.rows,
				logPath: join(this.paths.logs, `${id}.log`),
				hooks: {
					output: (seq, data) => {
						if (pty) this.#output(pty, seq, data);
					},
					title: (title) => {
						if (pty) this.#broadcast({ type: "term.title", terminalId: id, title }, pty);
					},
					exit: (code, signal) => {
						if (pty) this.#endTerminal(pty, code, signal);
					},
					error: (step, error) => this.#logTerminalError(id, step, error),
				},
			});
			let realCwd = cwd;
			try {
				realCwd = realpathSync(cwd);
			} catch {
				/* gone since the check; placed by its live cwd later */
			}
			pty = {
				id,
				terminal,
				deduper,
				cwd,
				realCwd,
				liveCwd: undefined,
				placed: place(realCwd, this.checkouts.list.checkouts),
				argv: params.argv ?? [this.account.shell, "-l"],
				spawn: { ...(params.argv ? { argv: params.argv } : {}), ...(params.env ? { env: params.env } : {}) },
				role: params.role,
				createdAt: Date.now(),
				owner,
				attachments: new Map(),
				label: undefined,
				releaseDirectoryLease,
			};
			this.#terminals.set(id, pty);
			this.#log(`terminal ${id} pid ${terminal.pid}: ${[file, ...args].join(" ")}`);
			try {
				this.onTerminalsChanged();
			} catch (error) {
				this.#logTerminalError(id, "notify change", error);
			}
			this.checkouts.poke();
			this.#nudgeCwdPoll();
			return pty;
		} catch (error) {
			releaseDirectoryLease();
			throw error;
		}
	}

	#remove(pty: Pty, replacedBy?: string): void {
		pty.releaseDirectoryLease?.();
		pty.releaseDirectoryLease = undefined;
		this.#terminals.delete(pty.id);
		pty.terminal.dispose();
		this.#broadcast({ type: "term.removed", terminalId: pty.id, ...(replacedBy ? { replacedBy } : {}) });
		this.onTerminalsChanged();
	}

	#output(pty: Pty, seq: number, data: string): void {
		this.#nudgeCwdPoll();
		if (pty.attachments.size === 0) return;
		const message: NodeMessage = { type: "term.output", terminalId: pty.id, seq, data };
		const bytes = messageBytes(message);
		for (const attachment of pty.attachments.values()) this.#enqueue(pty, attachment, { message, bytes, seq });
	}

	#resize(pty: Pty, peer: Peer, cols: number, rows: number, claim: boolean): void {
		if (claim || !pty.owner || pty.owner.closed) pty.owner = peer;
		if (pty.owner !== peer) {
			this.#sendOrdered(
				peer,
				{ type: "term.resized", terminalId: pty.id, cols: pty.terminal.cols, rows: pty.terminal.rows, owned: false },
				pty,
			);
			return;
		}
		if (cols !== pty.terminal.cols || rows !== pty.terminal.rows) pty.terminal.resize(cols, rows);
		for (const attachment of pty.attachments.values()) {
			const message: NodeMessage = { type: "term.resized", terminalId: pty.id, cols, rows, owned: attachment.peer === pty.owner };
			this.#enqueue(pty, attachment, { message, bytes: messageBytes(message) });
		}
		if (!pty.attachments.has(peer)) peer.send({ type: "term.resized", terminalId: pty.id, cols, rows, owned: true });
	}

	// -----------------------------------------------------------------------------------------------------------
	// Attachments and backpressure

	async #attach(
		pty: Pty,
		peer: Peer,
		requestId: string,
	): Promise<{ terminal: TerminalInfo; snapshot: Snapshot; writerEpoch: number }> {
		const existed = pty.attachments.has(peer);
		let attachment = pty.attachments.get(peer);
		const prevMode = attachment?.mode;
		if (!attachment) {
			attachment = { peer, queue: [], head: 0, queuedBytes: 0, mode: "snapshotting", minSeq: 1 };
			pty.attachments.set(peer, attachment);
		}
		attachment.mode = "snapshotting";
		const rollback = () => {
			if (!existed) {
				if (pty.attachments.get(peer) === attachment) pty.attachments.delete(peer);
			} else if (prevMode && pty.attachments.get(peer) === attachment) {
				attachment.mode = prevMode;
				if (prevMode === "live") this.#pump(pty, attachment);
			}
		};
		let snapshot: Snapshot;
		try {
			snapshot = await pty.terminal.snapshot();
		} catch (error) {
			rollback();
			throw new NodeError("too_large", (error as Error).message);
		}
		const terminal = this.#info(pty);
		const maxBytes = this.effectiveMaxInnerJson(peer);
		const probeBytes = utf8Length(
			JSON.stringify({
				type: "reply",
				id: requestId,
				result: { terminal, snapshot, writerEpoch: Number.MAX_SAFE_INTEGER },
			}),
		);
		if (probeBytes > maxBytes) {
			rollback();
			throw new NodeError("too_large", `term.attach reply exceeds ${maxBytes} bytes (${probeBytes} bytes)`);
		}
		const writerEpoch = pty.deduper.assignEpoch(this.#clientKey(peer));
		const result = { terminal, snapshot, writerEpoch };
		setImmediate(() => {
			if (!peer.closed && pty.attachments.get(peer) === attachment) {
				this.#resume(pty, attachment, snapshot);
			}
		});
		return result;
	}

	#resume(pty: Pty, attachment: Attachment, snapshot: Snapshot): void {
		attachment.minSeq = snapshot.outputSequence + 1;
		const active = attachment.head > 0 ? attachment.queue.slice(attachment.head) : attachment.queue;
		attachment.queue = active.filter((item) => item.seq === undefined || item.seq >= attachment.minSeq);
		attachment.head = 0;
		attachment.queuedBytes = attachment.queue.reduce((total, item) => total + item.bytes, 0);
		attachment.mode = "live";
		this.#pump(pty, attachment);
	}

	#enqueue(pty: Pty, attachment: Attachment, item: Item): void {
		if (item.seq !== undefined && (attachment.mode === "resync" || item.seq < attachment.minSeq)) return;
		attachment.queue.push(item);
		attachment.queuedBytes += item.bytes;
		if (
			item.seq !== undefined &&
			attachment.mode === "live" &&
			(attachment.queuedBytes > LIMITS.maxClientBacklogBytes || attachment.peer.buffered() > TRANSPORT_LIMIT)
		) {
			this.#log(`terminal ${pty.id}: ${attachment.peer.name} fell behind (${attachment.queuedBytes} bytes queued); resyncing`);
			attachment.mode = "resync";
			const active = attachment.head > 0 ? attachment.queue.slice(attachment.head) : attachment.queue;
			attachment.queue = active.filter((row) => row.seq === undefined);
			attachment.head = 0;
			attachment.queuedBytes = attachment.queue.reduce((total, row) => total + row.bytes, 0);
		}
		this.#pump(pty, attachment);
	}

	#pump(pty: Pty, attachment: Attachment): void {
		const { peer } = attachment;
		if (peer.closed || pty.attachments.get(peer) !== attachment) return;
		if (attachment.mode === "snapshotting") return;
		while (attachment.head < attachment.queue.length && peer.buffered() < PUMP_HIGH) {
			const item = attachment.queue[attachment.head++]!;
			attachment.queue[attachment.head - 1] = undefined as unknown as Item;
			attachment.queuedBytes -= item.bytes;
			peer.send(item.message);
		}
		if (attachment.head === attachment.queue.length) {
			attachment.queue.length = 0;
			attachment.head = 0;
		} else if (attachment.head >= 64 && attachment.head * 2 >= attachment.queue.length) {
			attachment.queue = attachment.queue.slice(attachment.head);
			attachment.head = 0;
		}
		if (attachment.mode === "resync" && attachment.head === attachment.queue.length && peer.buffered() < RESYNC_BELOW) {
			attachment.mode = "snapshotting";
			pty.terminal.snapshot().then(
				(snapshot) => {
					if (peer.closed || pty.attachments.get(peer) !== attachment) return;
					const msg: NodeMessage = { type: "term.snapshot", terminalId: pty.id, snapshot };
					const maxBytes = this.effectiveMaxInnerJson(peer);
					if (utf8Length(JSON.stringify(msg)) > maxBytes) {
						this.#log(`terminal ${pty.id}: resync snapshot exceeds max inner JSON (${maxBytes} bytes)`);
						pty.attachments.delete(peer);
						peer.send({ type: "error", code: "too_large", message: "terminal snapshot exceeds transport frame limit", terminalId: pty.id });
						return;
					}
					peer.send(msg);
					this.#resume(pty, attachment, snapshot);
				},
				(error: Error) => {
					this.#log(`terminal ${pty.id}: resync snapshot failed: ${error.message}`);
					pty.attachments.delete(peer);
					peer.send({ type: "error", code: "too_large", message: error.message, terminalId: pty.id });
				},
			);
			return;
		}
		if (attachment.head < attachment.queue.length || attachment.mode === "resync") this.#schedulePump();
	}

	#schedulePump(): void {
		this.#pumpTimer ??= setTimeout(() => {
			this.#pumpTimer = undefined;
			for (const pty of this.#terminals.values()) for (const attachment of pty.attachments.values()) this.#pump(pty, attachment);
		}, 10);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Checkouts

	#checkoutsScanned(list: CheckoutList, changed: boolean): void {
		setImmediate(() => {
			if (changed) {
				this.#broadcast({ type: "checkouts.changed", checkouts: list.checkouts, truncated: list.truncated });
				this.agents.reconcileCheckouts(list.checkouts);
				this.lsp?.onCheckoutsScanned();
			}
			for (const pty of this.#terminals.values()) this.#place(pty);
		});
	}

	#place(pty: Pty): void {
		const listed = this.checkouts.list.checkouts;
		const placed = pty.terminal.exited
			? pty.placed && listed.some((checkout) => checkout.id === pty.placed!.checkoutId)
				? pty.placed
				: undefined
			: place(pty.liveCwd ?? pty.realCwd, listed);
		if (placed?.checkoutId === pty.placed?.checkoutId && placed?.worktreePath === pty.placed?.worktreePath) return;
		pty.placed = placed;
		this.#broadcast(
			{ type: "term.placed", terminalId: pty.id, checkoutId: placed?.checkoutId ?? null, worktreePath: placed?.worktreePath ?? null },
			pty,
		);
	}

	#moved(pty: Pty, cwd: string): boolean {
		if (pty.terminal.exited || cwd === (pty.liveCwd ?? pty.realCwd)) {
			pty.liveCwd = cwd;
			return false;
		}
		pty.liveCwd = cwd;
		// Swap lease to the shell's current directory so `cd`ing out of a worktree releases its lease immediately.
		const nextLease = this.directoryLease.tryAcquireUse(cwd) ?? undefined;
		pty.releaseDirectoryLease?.();
		pty.releaseDirectoryLease = nextLease;
		this.#place(pty);
		this.checkouts.poke();
		return true;
	}

	#scheduleCwdPoll(delayMs: number): void {
		if (this.#cwdDisposed) return;
		if (this.#cwdTimer) clearTimeout(this.#cwdTimer);
		this.#cwdTimer = setTimeout(() => {
			this.#cwdTimer = undefined;
			this.#pollCwds()
				.catch((error: Error) => this.#log(`cwd poll failed: ${error.message}`))
				.finally(() => {
					const base = timing.foregroundPollMs;
					const nextDelay =
						this.liveTerminals === 0
							? MAX_CWD_POLL_MS
							: Math.min(MAX_CWD_POLL_MS, base * Math.pow(2, Math.min(this.#cwdIdleStreak, 3)));
					this.#scheduleCwdPoll(nextDelay);
				});
		}, delayMs);
		this.#cwdTimer.unref();
	}

	#nudgeCwdPoll(): void {
		if (this.#cwdDisposed) return;
		const wasBackedOff = this.#cwdIdleStreak > 0;
		this.#cwdIdleStreak = 0;
		if (wasBackedOff) {
			this.#scheduleCwdPoll(timing.foregroundPollMs);
		}
	}

	#pollCwds(): Promise<void> {
		return (this.#cwdPoll ??= (async () => {
			const live = [...this.#terminals.values()].filter((pty) => !pty.terminal.exited);
			if (live.length === 0) {
				this.#cwdIdleStreak = Math.min(this.#cwdIdleStreak + 1, 4);
				return;
			}
			const cwds = await processCwds(live.map((pty) => pty.terminal.pid));
			let anyMoved = false;
			for (const pty of live) {
				const cwd = cwds.get(pty.terminal.pid);
				if (cwd && this.#moved(pty, cwd)) anyMoved = true;
			}
			this.#cwdIdleStreak = anyMoved ? 0 : Math.min(this.#cwdIdleStreak + 1, 4);
		})().finally(() => {
			this.#cwdPoll = undefined;
		}));
	}

	async #worktreeCreate(peer: Peer, request: Requests["worktree.create"]): Promise<object> {
		let setupTerminal: TerminalInfo | undefined;
		const { checkout, worktree } = await this.checkouts.createWorktree(request.checkoutId, request.name, request.base, {
			onCreated: ({ checkout: freshCheckout, worktree: createdWorktree, main, commonDir, slug }) => {
				const dirIdentity = dirIdentityOfPath(createdWorktree.path) ?? dirIdentityOf(createdWorktree.path);
				const db = openNodeDb(this.paths.db);
				try {
					upsertUserWorktreeAllocation(db, {
						commonDir,
						checkoutId: freshCheckout.id,
						mainPath: main,
						worktreePath: createdWorktree.path,
						slug,
						...(createdWorktree.branch ? { branch: createdWorktree.branch } : {}),
						dirIdentity,
					});
				} finally {
					db.close();
				}
				const script = freshCheckout.settings.setupScript;
				if (!script) return;
				try {
					const pty = this.create(
						{
							cols: request.cols ?? 80,
							rows: request.rows ?? 24,
							cwd: createdWorktree.path,
							argv: ["sh", "-c", script],
							env: {
								[SETUP_ENV.worktree]: createdWorktree.path,
								[SETUP_ENV.checkout]: main,
								[SETUP_ENV.branch]: request.name,
							},
							role: SETUP_ROLE,
						},
						peer,
					);
					setupTerminal = this.#announce(peer, pty);
				} catch (error) {
					if (error instanceof NodeError && error.code === "limit") return;
					throw error;
				}
			},
		});
		return setupTerminal ? { checkout, worktree, setupTerminal } : { checkout, worktree };
	}

	async #releaseWorktree(checkout: Checkout, worktree: Worktree, force: boolean): Promise<void> {
		if (existsSync(this.paths.db)) {
			const db = openNodeDb(this.paths.db);
			try {
				const botBound = db
					.prepare(
						`SELECT 1 AS hit
						 FROM node_allocations a
						 JOIN agent_controllers c ON c.allocation_id = a.allocation_id
						 WHERE a.kind = 'worktree' AND a.status = 'active'
						   AND a.canonical_dest = ?
						   AND c.controller_actor LIKE 'actor:bot:%'
						 LIMIT 1`,
					)
					.get(worktree.path) as { hit?: number } | undefined;
				if (botBound?.hit) {
					throw new NodeError(
						"controller_active_takeover_required",
						`worktree ${worktree.path} is bound to a Bot-controlled agent; take over before removing`,
					);
				}
			} finally {
				db.close();
			}
		}
		await this.#pollCwds();
		const using = () =>
			[...this.#terminals.values()].filter(
				(pty) => !pty.terminal.exited && pty.placed?.checkoutId === checkout.id && pty.placed.worktreePath === worktree.path,
			);
		// RFC-013 Step 1: busy check (live terminals + live/hydrating agents + child cwds) runs BEFORE LSP teardown.
		const describe = (terminals: number, agents: { live: number; hydrating: number }) => {
			const parts: string[] = [];
			if (terminals > 0) parts.push(`${terminals} live terminal${terminals === 1 ? "" : "s"}`);
			if (agents.live > 0) parts.push(`${agents.live} live agent${agents.live === 1 ? "" : "s"}`);
			if (agents.hydrating > 0) parts.push(`${agents.hydrating} hydrating agent${agents.hydrating === 1 ? "" : "s"}`);
			return parts.join(" and ");
		};
		const busy = using();
		const agentUsage = this.agents.worktreeUsage(worktree.path);
		const hasAgents = agentUsage.live > 0 || agentUsage.hydrating > 0;
		if (busy.length === 0 && !hasAgents) {
			return;
		}
		const verb = (n: number) => (n === 1 ? "uses" : "use");
		const total = busy.length + agentUsage.live + agentUsage.hydrating;
		if (!force) throw new NodeError("busy", `${describe(busy.length, agentUsage)} ${verb(total)} ${worktree.path}`);
		// Graceful shutdown before SIGKILL: terminals get SIGHUP, agents get shutdown IPC/SIGTERM, both awaited.
		for (const pty of busy) pty.terminal.kill("SIGHUP");
		const remainingAgents = await this.agents.releaseDirectory(worktree.path, FORCE_EXIT_MS);
		for (let waited = 0; waited < FORCE_EXIT_MS && busy.some((pty) => !pty.terminal.exited); waited += 50)
			await new Promise((resolve) => setTimeout(resolve, 50));
		const leftTerminals = busy.filter((pty) => !pty.terminal.exited).length;
		if (leftTerminals > 0 || remainingAgents.live > 0 || remainingAgents.hydrating > 0) {
			throw new NodeError(
				"busy",
				`${describe(leftTerminals, remainingAgents)} did not exit gracefully and still ${verb(leftTerminals + remainingAgents.live + remainingAgents.hydrating)} ${worktree.path}`,
			);
		}
	}

	async #verifyWorktreeRemovalUnderLease(checkout: Checkout, worktree: Worktree): Promise<void> {
		const liveTerm = [...this.#terminals.values()].some(
			(pty) => !pty.terminal.exited && pty.placed?.checkoutId === checkout.id && pty.placed.worktreePath === worktree.path,
		);
		const agentUsage = this.agents.worktreeUsage(worktree.path);
		if (liveTerm || agentUsage.live > 0 || agentUsage.hydrating > 0) {
			throw new NodeError("busy", `${worktree.path} became busy before removal`);
		}
		await this.lsp?.onWorktreeRemoved(worktree.path);
	}

	#afterWorktreeRemoved(checkout: Checkout, worktree: Worktree): void {
		const commonDir = checkout.commonDir ?? checkout.path;
		const cloudRoot = join(commonDir, "pika", "worktrees", "cloud");
		if (inside(worktree.path, cloudRoot) && worktree.path !== cloudRoot) {
			try {
				rmSync(join(dirname(worktree.path), `${basename(worktree.path)}.claim.json`), { force: true });
			} catch {
				/* best effort */
			}
		}
		if (existsSync(this.paths.db)) {
			const db = openNodeDb(this.paths.db);
			try {
				markWorktreeAllocationReleased(db, worktree.path);
			} finally {
				db.close();
			}
		}
	}

	// -----------------------------------------------------------------------------------------------------------
	// RFC-015 Cloud-to-Node core `Agent` control protocol (pika-node side)

	setCloudTransport(send: ((frame: Record<string, unknown>) => boolean) | undefined): void {
		this.#cloudSend = send;
	}

	setHardResetHook(hook: ((reason: string) => Promise<void> | void) | undefined): void {
		this.#options.onHardReset = hook;
	}

	cloudControlState(): {
		controlReady: boolean;
		legacyServer: boolean;
		tenantId?: string;
		pairingGen: number;
		snapshotRev: number;
		snapshotLoaded: boolean;
	} {
		return {
			controlReady: this.#cloudControlReady,
			legacyServer: this.#cloudLegacyServer,
			...(this.#cloudTenantId ? { tenantId: this.#cloudTenantId } : {}),
			pairingGen: this.#cloudPairingGen,
			snapshotRev: this.#cloudSnapshotRev,
			snapshotLoaded: this.#cloudSnapshotLoaded,
		};
	}

	setCloudControlReady(ready: boolean, snapshotLoaded?: boolean): void {
		this.#cloudControlReady = ready;
		if (snapshotLoaded !== undefined) this.#cloudSnapshotLoaded = snapshotLoaded;
		if (!ready) {
			this.#clearCloudTransitionRetryTimer();
			return;
		}
		if (!this.#cloudLegacyServer) {
			this.#flushPendingCloudTransitions();
		}
	}

	/** Records a committed provider snapshot for the active pairing and hot-refreshes live workers on same-gen bumps. */
	recordCommittedProviderSnapshot(tenantId: string, pairingGen: number, revision: number): boolean {
		if (this.#cloudLegacyServer) return false;
		if (!tenantId || !Number.isSafeInteger(pairingGen) || pairingGen < 1) return false;
		if (!Number.isSafeInteger(revision) || revision < 0) return false;
		if (this.#cloudTenantId && this.#cloudTenantId !== tenantId) return false;
		if (this.#cloudPairingGen !== pairingGen) return false;
		if (this.#cloudCommittedSnapshotRev !== undefined && revision < this.#cloudCommittedSnapshotRev) {
			return false;
		}
		const prevCommitted = this.#cloudCommittedSnapshotRev;
		this.#cloudTenantId = tenantId;
		this.#cloudSnapshotRev = revision;
		this.#cloudSnapshotLoaded = true;
		this.#cloudCommittedSnapshotRev = revision;
		if (prevCommitted === undefined || revision > prevCommitted) {
			this.agents.refreshProviderSnapshots();
		}
		return true;
	}

	/** Flushes up to 64 unacknowledged `source_transitions` (`cloud_agent.event`) for the active `pairingGen`. */
	flushPendingCloudTransitions(): number {
		return this.#flushPendingCloudTransitions();
	}

	/**
	 * A daemon that was killed leaves its in-flight turns `dispatched` in `node.sqlite`. Called by
	 * the process that claimed the daemon socket, every such op is settled as `unknown`. The Bot
	 * gets one `turn_failed` with `The machine restarted.` only when the turn is the controller's
	 * present generation, the controller is still the Bot, and the op is younger than a day: old
	 * leftovers must not wake Bots for paid turns. A database that cannot be opened is logged and
	 * the daemon still starts; the turns stay dispatched until the next start.
	 */
	failCutOffCloudTurns(): void {
		if (!existsSync(this.paths.db)) return;
		let db: DatabaseSync | undefined;
		try {
			db = openNodeDb(this.paths.db);
			const database = db;
			const ops = database
				.prepare("SELECT * FROM cloud_agent_ops WHERE status = 'dispatched' ORDER BY created_at ASC, rowid ASC")
				.all() as unknown as CloudAgentOpRow[];
			const now = Date.now();
			const pairingGen = this.#currentCloudPairingGen();
			runInTransaction(database, () => {
				for (const op of ops) {
					settleCloudAgentOp(database, op.op_id, { outcome: "unknown" });
					if (!op.session_id || !op.agent_id || op.controller_generation === null) continue;
					const controller = readAgentController(database, op.session_id, op.agent_id);
					if (!controller) continue;
					if (controller.controller_generation !== op.controller_generation) continue;
					if (!controller.controller_actor.startsWith("actor:bot:")) continue;
					if (now - op.created_at >= CUT_OFF_TURN_MAX_AGE_MS) continue;
					appendSourceTransition(database, op.session_id, op.controller_generation, pairingGen, {
						type: "turn_failed",
						agentId: op.agent_id,
						reason: RESTART_FAILURE_REASON,
						...(op.bot_epoch !== null && op.bot_epoch !== undefined ? { botEpoch: op.bot_epoch } : {}),
						opId: op.op_id,
					});
				}

				// Every `question_asked` without a `question_closed` is cancelled by the restart.
				const transitionRows = database
					.prepare(
						`SELECT session_id, controller_generation, event_seq, pairing_gen, payload_json, acked, created_at
						 FROM source_transitions WHERE pairing_gen = ?
						 ORDER BY created_at ASC, controller_generation ASC, event_seq ASC`,
					)
					.all(pairingGen) as unknown as SourceTransitionRow[];
				const openAsked = new Map<string, { sessionId: string; agentId: string; requestId: string; generation: number }>();
				const closedAsked = new Set<string>();
				for (const row of transitionRows) {
					let payload: Record<string, unknown>;
					try {
						const parsed = JSON.parse(row.payload_json) as unknown;
						if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
						payload = parsed as Record<string, unknown>;
					} catch {
						continue;
					}
					const agentId = typeof payload.agentId === "string" ? payload.agentId : "";
					const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
					if (!agentId || !requestId) continue;
					const key = `${row.session_id}\0${requestId}`;
					if (payload.type === "question_asked") {
						if (!openAsked.has(key)) {
							openAsked.set(key, {
								sessionId: row.session_id,
								agentId,
								requestId,
								generation: row.controller_generation,
							});
						}
					} else if (payload.type === "question_closed") {
						closedAsked.add(key);
					}
				}
				for (const [key, asked] of openAsked) {
					if (closedAsked.has(key)) continue;
					const controller =
						readAgentController(database, asked.sessionId, asked.agentId) ??
						readAgentControllerByAgentId(database, asked.agentId);
					const generation = controller?.controller_generation ?? asked.generation;
					appendSourceTransition(
						database,
						controller?.session_id ?? asked.sessionId,
						generation,
						pairingGen,
						{
							type: "question_closed",
							agentId: controller?.agent_id ?? asked.agentId,
							requestId: asked.requestId,
						},
					);
				}
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.#log(`failed to settle cut-off cloud turns in ${this.paths.db}: ${msg}`);
		} finally {
			db?.close();
		}
	}

	#currentCloudPairingGen(): number {
		try {
			return Math.max(this.#cloudPairingGen, currentPairingGen(this.config()));
		} catch {
			return this.#cloudPairingGen;
		}
	}

	#clearCloudTransitionRetryTimer(): void {
		if (this.#cloudTransitionTimer) {
			clearTimeout(this.#cloudTransitionTimer);
			this.#cloudTransitionTimer = undefined;
		}
	}

	#armCloudTransitionRetryTimer(): void {
		if (this.#cloudDisposed || !this.#cloudControlReady || this.#cloudLegacyServer || !this.#cloudSend) return;
		if (this.#cloudTransitionTimer) return;
		this.#cloudTransitionTimer = setTimeout(() => {
			this.#cloudTransitionTimer = undefined;
			this.#flushPendingCloudTransitions();
		}, this.#cloudTransitionRetryMs);
		this.#cloudTransitionTimer.unref?.();
	}

	#emitCloudTransition(row: SourceTransitionRow): boolean {
		if (this.#cloudDisposed || !this.#cloudControlReady || this.#cloudLegacyServer || !this.#cloudSend) {
			return false;
		}
		const frame = buildCloudAgentEventFrameFromTransition(row, this.#options.nodeId?.() ?? "local");
		const sent = this.#sendCloudFrame(frame);
		this.#armCloudTransitionRetryTimer();
		return sent;
	}

	#flushPendingCloudTransitions(): number {
		if (this.#cloudDisposed || !this.#cloudControlReady || this.#cloudLegacyServer || !this.#cloudSend) {
			return 0;
		}
		if (!existsSync(this.paths.db)) {
			this.#clearCloudTransitionRetryTimer();
			return 0;
		}
		const pairingGen = this.#currentCloudPairingGen();
		const db = openNodeDb(this.paths.db);
		let rows: SourceTransitionRow[];
		try {
			rows = listUnackedSourceTransitions(db, pairingGen, 64);
		} finally {
			db.close();
		}
		if (rows.length === 0) {
			this.#clearCloudTransitionRetryTimer();
			return 0;
		}
		const nodeId = this.#options.nodeId?.() ?? "local";
		let sent = 0;
		for (const row of rows) {
			const frame = buildCloudAgentEventFrameFromTransition(row, nodeId);
			if (!this.#sendCloudFrame(frame)) break;
			sent++;
		}
		this.#armCloudTransitionRetryTimer();
		return sent;
	}

	/**
	 * Handles a server `welcome` for the zero-brick `"cloud_agent_v1"` handshake (RFC-015 §4.1):
	 * - Legacy `0.10.0` server omitting `tenantId`/`pairingGen`: keep E2E relay, no cloud sync, ZERO hard reset.
	 * - Present `tenantId` differing from `storedTenantId`: safe hard reset.
	 * - Matching pairing: persist `node_bot_min_epoch`, stop older Bot turns, cancel older queued ops, ACK.
	 */
	async handleCloudWelcome(raw: Record<string, unknown>): Promise<{
		legacyServer: boolean;
		mismatch?: boolean;
		tenantId?: string;
		pairingGen?: number;
		snapshotRev?: number;
	}> {
		const pairing = recordWelcomePairing(this.paths, { tenantId: raw.tenantId, pairingGen: raw.pairingGen });
		if (pairing.legacyServer) {
			this.#cloudLegacyServer = true;
			this.#cloudControlReady = false;
			this.#cloudSnapshotLoaded = false;
			this.#cloudCommittedSnapshotRev = undefined;
			return { legacyServer: true };
		}
		if (pairing.mismatch) {
			await this.hardReset("tenant_mismatch");
			return { legacyServer: false, mismatch: true };
		}
		const nextPairingGen = pairing.pairingGen ?? currentPairingGen(this.config());
		const pairingChanged = this.#cloudTenantId !== pairing.tenantId || this.#cloudPairingGen !== nextPairingGen;
		this.#cloudLegacyServer = false;
		this.#cloudTenantId = pairing.tenantId;
		this.#cloudPairingGen = nextPairingGen;
		if (pairingChanged) {
			this.#cloudSnapshotLoaded = false;
			this.#cloudCommittedSnapshotRev = undefined;
		}
		const welcomeRev =
			typeof raw.snapshotRev === "number" && Number.isSafeInteger(raw.snapshotRev) && raw.snapshotRev >= 0
				? raw.snapshotRev
				: 0;
		this.#cloudSnapshotRev =
			this.#cloudCommittedSnapshotRev !== undefined ? Math.max(this.#cloudCommittedSnapshotRev, welcomeRev) : welcomeRev;
		const epochs = this.#parseBotMinEpochs(raw.botMinEpochs);
		const db = openNodeDb(this.paths.db);
		try {
			runInTransaction(db, () => {
				pruneExpiredSettledOps(db);
				for (const [botId, minEpoch] of epochs) {
					setNodeBotMinEpoch(db, botId, this.#cloudPairingGen, minEpoch);
					this.#cancelQueuedOpsBelowEpoch(db, botId, minEpoch);
				}
			});
		} finally {
			db.close();
		}
		for (const [botId, minEpoch] of epochs) {
			this.agents.stopBotTurnsBelowEpoch(botId, minEpoch);
			this.#sendCloudFrame({ type: "bot_epoch_ack", botId, ackedEpoch: minEpoch } satisfies BotEpochAckFrame);
		}
		return {
			legacyServer: false,
			...(pairing.tenantId ? { tenantId: pairing.tenantId } : {}),
			...(pairing.pairingGen !== undefined ? { pairingGen: pairing.pairingGen } : {}),
			snapshotRev: this.#cloudSnapshotRev,
		};
	}

	#parseBotMinEpochs(raw: unknown): Array<[string, number]> {
		const out: Array<[string, number]> = [];
		const push = (botId: unknown, minEpoch: unknown) => {
			if (typeof botId === "string" && botId.length > 0 && typeof minEpoch === "number" && Number.isSafeInteger(minEpoch) && minEpoch >= 0) {
				out.push([botId, minEpoch]);
			}
		};
		if (Array.isArray(raw)) {
			for (const item of raw) {
				if (item && typeof item === "object") {
					const rec = item as Record<string, unknown>;
					push(rec.botId, rec.minEpoch);
				}
			}
		} else if (raw && typeof raw === "object") {
			for (const [botId, minEpoch] of Object.entries(raw as Record<string, unknown>)) push(botId, minEpoch);
		}
		return out;
	}

	#cancelQueuedOpsBelowEpoch(db: DatabaseSync, botId: string, minEpoch: number): number {
		const result = db
			.prepare(
				`UPDATE cloud_agent_ops
				 SET status = 'settled', response_json = ?
				 WHERE status = 'queued' AND bot_epoch IS NOT NULL AND bot_epoch < ?
				   AND session_id IN (SELECT session_id FROM agent_controllers WHERE bot_id = ?)`,
			)
			.run(JSON.stringify({ outcome: "cancelled" }), minEpoch, botId);
		return Number(result.changes ?? 0);
	}

	/** Live pause sync (`bot_epoch_sync { botId, minEpoch }`): persist MAX, stop older turns, cancel older queued ops, ACK. */
	handleBotEpochSync(raw: Record<string, unknown>): BotEpochAckFrame | undefined {
		const botId = typeof raw.botId === "string" ? raw.botId : "";
		const minEpoch = typeof raw.minEpoch === "number" && Number.isSafeInteger(raw.minEpoch) && raw.minEpoch >= 0 ? raw.minEpoch : undefined;
		if (!botId || minEpoch === undefined) return undefined;
		const db = openNodeDb(this.paths.db);
		let ackedEpoch = minEpoch;
		try {
			runInTransaction(db, () => {
				ackedEpoch = setNodeBotMinEpoch(db, botId, this.#cloudPairingGen, minEpoch);
				this.#cancelQueuedOpsBelowEpoch(db, botId, minEpoch);
			});
		} finally {
			db.close();
		}
		const stop = this.agents.stopBotTurnsBelowEpoch(botId, minEpoch);
		if (stop.stoppedAgentIds.length > 0) void this.#resumeStoppedBotAgents(stop.stoppedAgentIds);
		const ack: BotEpochAckFrame = { type: "bot_epoch_ack", botId, ackedEpoch };
		this.#sendCloudFrame(ack);
		return ack;
	}

	/** Handles `cloud_agent.event_ack { sessionId, controllerGen, eventSeq }` from `PikaDO` (RFC-015 §4.4). */
	handleCloudAgentEventAck(raw: Record<string, unknown>): boolean {
		const sessionId = typeof raw.sessionId === "string" && raw.sessionId.length > 0 ? raw.sessionId : "";
		const controllerGen =
			typeof raw.controllerGen === "number" && Number.isSafeInteger(raw.controllerGen) && raw.controllerGen >= 0
				? raw.controllerGen
				: undefined;
		const eventSeq =
			typeof raw.eventSeq === "number" && Number.isSafeInteger(raw.eventSeq) && raw.eventSeq >= 1
				? raw.eventSeq
				: undefined;
		if (!sessionId || controllerGen === undefined || eventSeq === undefined) return false;
		const pairingGen = this.#currentCloudPairingGen();
		const db = openNodeDb(this.paths.db);
		let acked = false;
		let remaining = false;
		try {
			acked = ackSourceTransition(db, sessionId, controllerGen, eventSeq) > 0;
			remaining = hasUnackedSourceTransitions(db, pairingGen);
		} finally {
			db.close();
		}
		if (!remaining) {
			this.#clearCloudTransitionRetryTimer();
		}
		return acked;
	}

	/**
	 * Answers or dismisses an Agent's `ask_user` request (`agent_question_answer`). The first answer wins;
	 * a repeated answer resends the receipt, and an unknown/stale request is closed without an answer.
	 */
	handleAgentQuestionAnswer(raw: Record<string, unknown>): boolean {
		const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
		const controllerGen =
			typeof raw.controllerGen === "number" && Number.isSafeInteger(raw.controllerGen) && raw.controllerGen >= 0
				? raw.controllerGen
				: undefined;
		const requestId = typeof raw.requestId === "string" ? raw.requestId.trim() : "";
		if (!sessionId || controllerGen === undefined || !requestId) return false;
		let answers: string[] | undefined;
		if (raw.answers !== undefined) {
			if (!Array.isArray(raw.answers) || !raw.answers.every((value) => typeof value === "string")) return false;
			answers = raw.answers as string[];
		}
		const from = typeof raw.from === "string" && raw.from.trim().length > 0 ? raw.from.trim() : "agent";

		let controller: AgentControllerRow | undefined;
		const db = openNodeDb(this.paths.db);
		try {
			controller = readAgentController(db, sessionId);
		} finally {
			db.close();
		}
		const agentId = controller?.agent_id ?? this.agents.findBySessionId(sessionId)?.agentId;
		if (!agentId) return false;

		const pending = this.agents.getPendingRequest(agentId, requestId);
		if (controller && controller.controller_generation === controllerGen && pending?.method === "ask_user") {
			const payloadQuestions = pending.payload.questions;
			let response: AgentUIResponse;
			if (answers === undefined) {
				response = { cancelled: true };
			} else {
				const mapped: AskUserAnswer[] = [];
				for (let i = 0; i < payloadQuestions.length; i++) {
					const question = payloadQuestions[i]!;
					const text = answers[i];
					if (typeof text !== "string") continue;
					const option = (question.options ?? []).find((candidate) => candidate.label === text);
					if (option) mapped.push({ questionId: question.id, selected: [option.id] });
					else mapped.push({ questionId: question.id, otherText: text });
				}
				response = { answers: mapped };
			}
			try {
				this.agents.respond(agentId, requestId, response, from);
				return true;
			} catch (error) {
				if (error instanceof NodeError && error.code === "already_answered") {
					const sent = this.agents.getAskedQuestionAnswer(agentId, requestId);
					this.#appendAgentQuestionEvent(agentId, {
						type: "question_closed",
						requestId,
						...(sent?.answers ? { answers: sent.answers } : {}),
						...(sent?.from ? { from: sent.from } : {}),
					});
					return true;
				}
			}
		}
		const sent = this.agents.getAskedQuestionAnswer(agentId, requestId);
		return this.#appendAgentQuestionEvent(agentId, {
			type: "question_closed",
			requestId,
			...(sent?.answers ? { answers: sent.answers } : {}),
			...(sent?.from ? { from: sent.from } : {}),
		});
	}

	/** Appends a `question_asked`/`question_closed` transition under the controller's CURRENT generation. */
	#appendAgentQuestionEvent(agentId: string, payload: Record<string, unknown>): boolean {
		let db: DatabaseSync | undefined;
		let transitionRow: SourceTransitionRow | undefined;
		try {
			db = openNodeDb(this.paths.db);
			const database = db;
			const pairingGen = this.#currentCloudPairingGen();
			runInTransaction(database, () => {
				const controller = readAgentControllerByAgentId(database, agentId);
				if (!controller) return;
				const eventSeq = appendSourceTransition(
					database,
					controller.session_id,
					controller.controller_generation,
					pairingGen,
					{
						...payload,
						agentId,
						...(controller.bot_epoch != null ? { botEpoch: controller.bot_epoch } : {}),
					},
				);
				transitionRow = readSourceTransition(
					database,
					controller.session_id,
					controller.controller_generation,
					eventSeq,
				);
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			this.#log(`failed to append agent question event for ${agentId}: ${msg}`);
			return false;
		} finally {
			db?.close();
		}
		if (!transitionRow) return false;
		this.#emitCloudTransition(transitionRow);
		return true;
	}

	/** Owner-authenticated E2E Take over (`RFC-015` §6.1): atomic detach keeping monotone row, cancel queued ops, restart worker, emit `handed_off`. */
	async #e2eAgentTakeOver(request: Requests["agent.take_over"]): Promise<{
		agentId: string;
		sessionId: string;
		controllerGeneration: number;
		controllerActor: "actor:human:owner";
		handedOff: true;
	}> {
		const sessionId = request.sessionId;
		const agentId = request.agentId;
		const pairingGen = this.#currentCloudPairingGen();
		let resolvedAgentId = "";
		let resolvedSessionId = "";
		let nextGeneration = 0;
		let transitionRow: SourceTransitionRow | undefined;
		let alreadyDetached = false;
		const db = openNodeDb(this.paths.db);
		try {
			const row = sessionId
				? readAgentController(db, sessionId, agentId)
				: agentId
					? readAgentControllerByAgentId(db, agentId)
					: undefined;
			if (!row) {
				const existing =
					(agentId ? this.agents.findByAgentId(agentId) : undefined) ??
					(sessionId ? this.agents.findBySessionId(sessionId) : undefined);
				if (existing) {
					throw new NodeError("conflict", "agent is not controlled by a Bot or Cloud controller");
				}
				throw new NodeError("not_found", "agent not found");
			}
			resolvedAgentId = row.agent_id;
			resolvedSessionId = row.session_id;
			if (row.controller_actor === "actor:human:owner" && !row.bot_id && !row.conversation_id) {
				nextGeneration = row.controller_generation;
				alreadyDetached = true;
			} else {
				nextGeneration = row.controller_generation + 1;
				runInTransaction(db, () => {
					upsertAgentController(db, {
						sessionId: row.session_id,
						agentId: row.agent_id,
						pairingGen,
						controllerActor: "actor:human:owner",
						botId: null,
						conversationId: null,
						controllerGeneration: nextGeneration,
						botEpoch: null,
						trustClass: row.trust_class,
						projectId: row.project_id,
						execFloor: "full",
						allocationId: row.allocation_id,
						allowedTools: [],
						allowedMemoryScopes: [],
						maxTurns: null,
					});
					db.prepare(
						`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
						 WHERE status IN ('queued', 'dispatched') AND session_id = ? AND controller_generation = ?`,
					).run(JSON.stringify({ outcome: "cancelled" }), row.session_id, row.controller_generation);
					const eventSeq = appendSourceTransition(db, row.session_id, nextGeneration, pairingGen, {
						type: "handed_off",
						handedOff: true,
						agentId: row.agent_id,
						controllerActor: "actor:human:owner",
					});
					transitionRow = readSourceTransition(db, row.session_id, nextGeneration, eventSeq);
				});
			}
		} finally {
			db.close();
		}
		if (!alreadyDetached) {
			this.agents.setCloudBinding(resolvedAgentId, undefined);
			this.agents.stopCloudSession(resolvedSessionId, "SIGTERM");
			await this.agents.restartWorkerForCloud(resolvedAgentId).catch(() => {});
			this.agents.broadcastAgentStatus(resolvedAgentId);
			if (transitionRow) {
				this.#emitCloudTransition(transitionRow);
			}
		}
		return {
			agentId: resolvedAgentId,
			sessionId: resolvedSessionId,
			controllerGeneration: nextGeneration,
			controllerActor: "actor:human:owner",
			handedOff: true,
		};
	}

	/**
	 * Safe hard reset (RFC-015 §6.2): strict triggers only (explicit revoked/node_revoked, account switch,
	 * tenant mismatch). Allocates durable inactive `pairingGen + 1`, invalidates prior-pairing rows,
	 * quarantines queued ops until expiry, quiesces all workers/ingest/relay, and wipes cached tenant creds.
	 */
	async hardReset(reason: string): Promise<void> {
		this.#log(`cloud hard reset (${reason})`);
		this.#clearCloudTransitionRetryTimer();
		const cfg = this.config();
		const nextGen = allocateInactivePairing(cfg);
		saveConfig(this.paths, cfg);
		const db = openNodeDb(this.paths.db);
		try {
			invalidatePriorPairing(db, nextGen);
		} finally {
			db.close();
		}
		this.#cloudControlReady = false;
		this.#cloudLegacyServer = false;
		this.#cloudTenantId = undefined;
		this.#cloudPairingGen = nextGen;
		this.#cloudSnapshotRev = 0;
		this.#cloudSnapshotLoaded = false;
		this.#cloudCommittedSnapshotRev = undefined;
		await this.agents.quiesceAllWorkers().catch(() => {});
		await this.models.clearTenantProviders().catch(() => {});
		try {
			await this.#options.onHardReset?.(reason);
		} catch (error) {
			this.#log(`hard reset hook failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	#sendCloudFrame(frame: object): boolean {
		return this.#cloudSend?.(frame as Record<string, unknown>) ?? false;
	}

	#cloudError(opId: string, connGen: number, code: string, message: string, retryable = false): CloudAgentResponseFrame {
		return {
			type: "cloud_agent.res",
			opId,
			connGen,
			ok: false,
			error: { code, message, ...(retryable ? { retryable: true } : {}) },
		};
	}

	#cloudOk(opId: string, connGen: number, result: Record<string, unknown>): CloudAgentResponseFrame {
		return { type: "cloud_agent.res", opId, connGen, ok: true, result };
	}

	/** Dispatches a verified `cloud_agent.req` frame from `PikaDO` (RFC-015 §4.2). */
	async handleCloudAgentRequest(raw: Record<string, unknown>): Promise<CloudAgentResponseFrame> {
		const opId = typeof raw.opId === "string" ? raw.opId : "";
		const connGen = typeof raw.connGen === "number" ? raw.connGen : 0;
		const op = typeof raw.op === "string" ? (raw.op as CloudAgentOp) : ("" as CloudAgentOp);
		const authority = raw.authority as CloudAuthorityContext | undefined;
		const params = raw.params && typeof raw.params === "object" && !Array.isArray(raw.params)
			? (raw.params as Record<string, unknown>)
			: {};
		const runEpoch = typeof raw.runEpoch === "number" ? raw.runEpoch : 0;
		const taskId = typeof raw.taskId === "string" ? raw.taskId : "";
		const payloadDigest = typeof raw.payloadDigest === "string" ? raw.payloadDigest : "";
		if (!opId || !authority || typeof authority !== "object") {
			return this.#cloudError(opId, connGen, "invalid", "malformed cloud_agent.req frame");
		}
		// RFC-017 §4.4: node GC is strictly owner E2E only — unconditionally deny cloud_agent.req / Bots.
		if ((raw.op as string) === "node.gc_scan" || (raw.op as string) === "node.gc_run") {
			return this.#cloudError(opId, connGen, "forbidden", "node GC is restricted to owner E2E channels");
		}
		if (this.#cloudLegacyServer || !this.#cloudControlReady) {
			return this.#cloudError(opId, connGen, "control_not_ready", "cloud control handshake is not ready", true);
		}
		const mode = effectiveCloudControlConfig(this.config()).mode;
		const now = Date.now();
		// 1. Arrival-only expiry check for worktree.create and agent.send (BEFORE reading cloud_agent_ops).
		if ((op === "worktree.create" || op === "agent.send") && now >= authority.expiresAt) {
			return this.#cloudError(opId, connGen, "op_expired", "operation expired on arrival");
		}
		// 2. Verify opId + payloadDigest.
		const tenantId = this.#cloudTenantId ?? "";
		const controller = authority.controller;
		const expectedOpId = computeCloudOpId({
			tenantId,
			pairingGen: this.#cloudPairingGen,
			conversationId: controller?.conversationId ?? "",
			runEpoch,
			taskId,
			op,
			nodeId: this.#options.nodeId?.() ?? "local",
			expiresAt: authority.expiresAt,
		});
		if (opId !== expectedOpId) return this.#cloudError(opId, connGen, "invalid_op_id", "opId verification failed");
		const expectedDigest = computeCloudPayloadDigest({
			tenantId,
			pairingGen: this.#cloudPairingGen,
			authority,
			params,
			runEpoch,
			taskId,
			expiresAt: authority.expiresAt,
		});
		if (payloadDigest !== expectedDigest) return this.#cloudError(opId, connGen, "op_digest_mismatch", "payloadDigest mismatch");
		const db = openNodeDb(this.paths.db);
		try {
			// 3. Bot epoch fence: authority.controller.botEpoch >= max(node_bot_min_epoch[botId], session_bot_epoch ?? 0).
			if (authority.actor?.kind === "bot") {
				const botId = authority.actor.id;
				const requestedEpoch = controller?.botEpoch ?? 0;
				const nodeMin = readNodeBotMinEpoch(db, botId);
				const requestedSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
				const requestedAgentId = typeof params.agentId === "string" ? params.agentId : undefined;
				const row =
					requestedSessionId && requestedAgentId
						? readAgentController(db, requestedSessionId, requestedAgentId)
						: requestedSessionId
							? readAgentController(db, requestedSessionId)
							: requestedAgentId
								? readAgentControllerByAgentId(db, requestedAgentId)
								: undefined;
				const sessionEpoch = row?.bot_epoch ?? 0;
				if (requestedEpoch < Math.max(nodeMin, sessionEpoch)) {
					return this.#cloudError(opId, connGen, "stale_bot_epoch", "botEpoch is behind max(minEpoch, sessionBotEpoch)");
				}
			}
			// 4. Mutating-op idempotency lookup in cloud_agent_ops.
			if (op !== "node.capabilities" && op !== "agent.status") {
				const existing = readCloudAgentOp(db, opId);
				if (existing) {
					if (existing.payload_digest !== payloadDigest) {
						return this.#cloudError(opId, connGen, "op_digest_mismatch", "opId reused with a different payload digest");
					}
					if (existing.status === "settled") {
						let cached: Record<string, unknown> = {};
						try {
							cached = existing.response_json ? (JSON.parse(existing.response_json) as Record<string, unknown>) : {};
						} catch {
							cached = {};
						}
						return this.#cloudOk(opId, connGen, cached);
					}
					return this.#cloudOk(opId, connGen, {
						agentId: existing.agent_id,
						sessionId: existing.session_id,
						controllerGeneration: existing.controller_generation,
						runState: existing.status,
						deduplicated: true,
					});
				}
			}
			switch (op) {
				case "node.capabilities":
					return this.#cloudOk(opId, connGen, this.#cloudCapabilities(mode, params));
				case "agent.spawn":
					return await this.#cloudAgentSpawn(opId, connGen, authority, params, mode, db, runEpoch, taskId, payloadDigest);
				case "agent.assign":
					return await this.#cloudAgentAssign(opId, connGen, authority, params, mode, db, runEpoch, taskId, payloadDigest);
				case "agent.status": {
					if (mode === "off") return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
					const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
					const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
					const located = sessionId ? this.agents.findBySessionId(sessionId) : undefined;
					const resolvedAgentId = agentId ?? located?.agentId;
					if (!resolvedAgentId) return this.#cloudError(opId, connGen, "not_found", "agent not found");
					const row = readAgentControllerByAgentId(db, resolvedAgentId);
					if (!row || row.controller_generation !== controller?.controllerGeneration) {
						return this.#cloudError(opId, connGen, "stale_controller", "controller binding mismatch");
					}
					return this.#cloudOk(opId, connGen, await this.agents.cloudStatus(resolvedAgentId));
				}
				case "agent.stop": {
					const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
					const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
					const row = sessionId
						? readAgentController(db, sessionId, agentId)
						: agentId
							? readAgentControllerByAgentId(db, agentId)
							: undefined;
					if (!row || row.controller_generation !== controller?.controllerGeneration) {
						return this.#cloudError(opId, connGen, "stale_controller", "controller binding mismatch");
					}
					// Bot-preserving urgent stop: cancel queued ops as "cancelled" and stop worker turn.
					runInTransaction(db, () => {
						db.prepare(
							`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
							 WHERE status = 'queued' AND session_id = ? AND controller_generation = ?`,
						).run(JSON.stringify({ outcome: "cancelled" }), row.session_id, row.controller_generation);
						db.prepare(
							`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
							 WHERE status = 'dispatched' AND session_id = ? AND controller_generation = ?`,
						).run(JSON.stringify({ outcome: "stopped" }), row.session_id, row.controller_generation);
						db.prepare(
							`INSERT OR REPLACE INTO cloud_agent_ops (
								op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, bot_epoch,
								unique_claim_id, status, agent_id, session_id, controller_generation, allocation_id,
								immutable_command_json, response_json, created_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'settled', ?, ?, ?, NULL, NULL, ?, ?)`,
						).run(
							opId,
							this.#cloudPairingGen,
							op,
							runEpoch,
							taskId,
							payloadDigest,
							authority.expiresAt,
							authority.actor?.kind === "bot" ? (controller?.botEpoch ?? null) : null,
							row.agent_id,
							row.session_id,
							row.controller_generation,
							JSON.stringify({ stopped: true, outcome: "cancelled" }),
							now,
						);
					});
					const stopped = this.agents.stopCloudSession(row.session_id, "SIGTERM");
					return this.#cloudOk(opId, connGen, { stopped: stopped.stopped, agentId: row.agent_id, sessionId: row.session_id });
				}
				case "agent.take_over": {
					const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
					const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
					const row = sessionId
						? readAgentController(db, sessionId, agentId)
						: agentId
							? readAgentControllerByAgentId(db, agentId)
							: undefined;
					if (!row) return this.#cloudError(opId, connGen, "not_found", "agent not found");
					if (authority.actor?.kind !== "human") {
						return this.#cloudError(opId, connGen, "forbidden", "only the owner may take over");
					}
					// Exact controller validation: a Take over must name the current generation.
					if (controller?.controllerGeneration !== undefined && controller.controllerGeneration !== row.controller_generation) {
						return this.#cloudError(opId, connGen, "stale_controller", "controllerGeneration mismatch");
					}
					// Idempotent dedup: a repeat Take over for an already-detached row replays the
					// original receipt instead of bumping the generation again.
					if (row.controller_actor === "actor:human:owner" && !row.bot_id && !row.conversation_id) {
						const prior = db.prepare("SELECT response_json FROM cloud_agent_ops WHERE op = 'agent.take_over' AND session_id = ? ORDER BY created_at DESC LIMIT 1").get(row.session_id) as { response_json?: string } | undefined;
						let cached: Record<string, unknown> = {};
						try { cached = prior?.response_json ? (JSON.parse(prior.response_json) as Record<string, unknown>) : {}; } catch { cached = {}; }
						if (cached && typeof cached === "object" && Object.keys(cached).length > 0) return this.#cloudOk(opId, connGen, cached);
					}
					const nextGeneration = row.controller_generation + 1;
					const takeOverReceipt: Record<string, unknown> = {
						agentId: row.agent_id,
						sessionId: row.session_id,
						controllerGeneration: nextGeneration,
						controllerActor: "actor:human:owner",
						handedOff: true,
					};
					const pairingGen = this.#currentCloudPairingGen();
					let transitionRow: SourceTransitionRow | undefined;
					runInTransaction(db, () => {
						upsertAgentController(db, {
							sessionId: row.session_id,
							agentId: row.agent_id,
							pairingGen,
							controllerActor: "actor:human:owner",
							botId: null,
							conversationId: null,
							controllerGeneration: nextGeneration,
							botEpoch: null,
							trustClass: row.trust_class,
							projectId: row.project_id,
							execFloor: "full",
							allocationId: row.allocation_id,
							allowedTools: [],
							allowedMemoryScopes: [],
							maxTurns: null,
						});
						db.prepare(
							`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
							 WHERE status IN ('queued', 'dispatched') AND session_id = ? AND controller_generation = ?`,
						).run(JSON.stringify({ outcome: "cancelled" }), row.session_id, row.controller_generation);
						// Persist the Take over receipt in the same TX so retries deduplicate exactly.
						db.prepare(
							`INSERT OR REPLACE INTO cloud_agent_ops (
								op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, bot_epoch,
								unique_claim_id, status, agent_id, session_id, controller_generation, allocation_id,
								immutable_command_json, response_json, created_at
							) VALUES (?, ?, 'agent.take_over', ?, ?, ?, ?, ?, NULL, 'settled', ?, ?, ?, ?, NULL, ?, ?)`,
						).run(opId, pairingGen, runEpoch, taskId, payloadDigest, authority.expiresAt, null, row.agent_id, row.session_id, nextGeneration, row.allocation_id, JSON.stringify(takeOverReceipt), Date.now());
						const eventSeq = appendSourceTransition(db, row.session_id, nextGeneration, pairingGen, {
							type: "handed_off",
							handedOff: true,
							agentId: row.agent_id,
							controllerActor: "actor:human:owner",
							...(authority.admissionId ? { admissionId: authority.admissionId } : {}),
							opId,
						});
						transitionRow = readSourceTransition(db, row.session_id, nextGeneration, eventSeq);
					});
					this.agents.setCloudBinding(row.agent_id, undefined);
					this.agents.stopCloudSession(row.session_id, "SIGTERM");
					await this.agents.restartWorkerForCloud(row.agent_id).catch(() => {});
					this.agents.broadcastAgentStatus(row.agent_id);
					if (transitionRow) {
						this.#emitCloudTransition(transitionRow);
					}
					return this.#cloudOk(opId, connGen, takeOverReceipt);
				}
				case "worktree.create":
					return await this.#cloudWorktreeCreate(opId, connGen, authority, params, mode, db, runEpoch, taskId, payloadDigest);
				case "agent.send":
					return await this.#cloudAgentSend(opId, connGen, authority, params, mode, db, runEpoch, taskId, payloadDigest);
				default:
					return this.#cloudError(opId, connGen, "unsupported", `unknown cloud_agent op ${String(op)}`);
			}
		} catch (error) {
			const code = error instanceof NodeError ? error.code : "io";
			const message = error instanceof Error ? error.message : String(error);
			return this.#cloudError(opId, connGen, code, message, code === "upgrade_activation_pending" || code === "busy_queued");
		} finally {
			db.close();
		}
	}

	#cloudCapabilities(mode: "off" | "propose-only" | "full", params: Record<string, unknown>): Record<string, unknown> {
		const filtered = nodeCapabilitiesCheckoutFilter(this.checkouts.list.checkouts, mode, params);
		let checkouts = filtered.checkouts;
		let truncated = filtered.truncated;
		while (checkouts.length > 0 && utf8Length(JSON.stringify({ mode, checkouts, truncated })) > 128 * 1024) {
			checkouts = checkouts.slice(0, Math.max(0, checkouts.length - 1));
			truncated = true;
		}
		return { mode, checkouts, truncated };
	}

	#cloudControllerActor(authority: CloudAuthorityContext): string {
		return `actor:${authority.actor.kind}:${authority.actor.id}`;
	}

	#cloudBotEpoch(authority: CloudAuthorityContext): number | null {
		return authority.actor.kind === "bot" ? (authority.controller?.botEpoch ?? 0) : null;
	}

	#cloudExecFloor(bounds: ConcreteNodeBounds, mode: "off" | "propose-only" | "full"): "read-only" | "propose-only" | "full" | undefined {
		const ceiling = modeExecFloorCeiling(mode);
		if (!ceiling) return undefined;
		const requested = isExecFloor(bounds?.execFloor) ? bounds.execFloor : "read-only";
		return minExecFloor(requested, ceiling);
	}

	async #cloudAgentSpawn(
		opId: string,
		connGen: number,
		authority: CloudAuthorityContext,
		params: Record<string, unknown>,
		mode: "off" | "propose-only" | "full",
		db: DatabaseSync,
		runEpoch: number,
		taskId: string,
		payloadDigest: string,
	): Promise<CloudAgentResponseFrame> {
		if (mode === "off") return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
		const gate = evaluateActivationGate(this.paths, { entryPath: this.#options.cloudEntryPath });
		if (!gate.activated) {
			return this.#cloudError(
				opId,
				connGen,
				"upgrade_activation_pending",
				`node.sqlite v2 activation pending (${gate.reasons.join(", ") || "not activated"})`,
				true,
			);
		}
		const bounds = authority.bounds ?? ({} as ConcreteNodeBounds);
		const execFloor = this.#cloudExecFloor(bounds, mode);
		if (!execFloor) return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
		const provider = typeof params.provider === "string" ? params.provider : undefined;
		const model = typeof params.model === "string" ? params.model : undefined;
		const snapshotRev = typeof params.snapshotRev === "number" ? params.snapshotRev : undefined;
		if (snapshotRev !== undefined && this.#cloudSnapshotLoaded && snapshotRev !== this.#cloudSnapshotRev) {
			return this.#cloudError(opId, connGen, "model_unavailable", `provider snapshot rev ${snapshotRev} does not match committed rev ${this.#cloudSnapshotRev}`);
		}
		if (provider || model) {
			if (!provider || !model) return this.#cloudError(opId, connGen, "model_unavailable", "exact (provider, model) required");
			const catalog = await this.models.catalog();
			const exact = catalog.providers.some(
				(p) => p.providerId === provider && p.models.some((m) => m.id === model),
			);
			if (!exact) return this.#cloudError(opId, connGen, "model_unavailable", `model ${provider}/${model} is not registered`);
		}
		const requestedAgentId = typeof params.agentId === "string" && params.agentId.length > 0 ? params.agentId : undefined;
		// Generate agentId and sessionId FIRST so agent-scratch/<agentId> and agent-tmp/<agentId> match the final agentId.
		const agentId = requestedAgentId ?? `a${randomBytes(8).toString("hex")}`;
		const sessionId = `sess_${randomBytes(12).toString("hex")}`;
		const name = typeof params.name === "string" ? params.name : undefined;
		const thinking = typeof params.thinking === "string" ? params.thinking : undefined;
		let cwd = typeof params.cwd === "string" ? params.cwd : bounds.worktreePath;
		let allowManagedRoot = false;
		// P0 (Astra 6.3): when bounds carry an allocationId, cwd must match the durable
		// `node_allocations.canonical_dest` — never trust a caller-supplied path alone.
		if (bounds.allocationId) {
			const alloc = db.prepare("SELECT canonical_dest, status FROM node_allocations WHERE allocation_id = ?").get(bounds.allocationId) as
				| { canonical_dest?: string; status?: string }
				| undefined;
			if (!alloc || alloc.status !== "active" || typeof alloc.canonical_dest !== "string") {
				return this.#cloudError(opId, connGen, "not_found", `no active allocation ${bounds.allocationId}`);
			}
			let canonicalWant: string | undefined;
			try { canonicalWant = realpathSync(alloc.canonical_dest); } catch { canonicalWant = alloc.canonical_dest; }
			let canonicalCwd: string | undefined;
			if (cwd) { try { canonicalCwd = realpathSync(cwd); } catch { canonicalCwd = cwd; } }
			if (canonicalCwd !== canonicalWant) {
				if (cwd) return this.#cloudError(opId, connGen, "conflict", "cwd does not match the durable allocation destination");
				cwd = alloc.canonical_dest;
			}
		}
		if (!cwd) {
			cwd = join(this.paths.home, "agent-scratch", agentId);
			allowManagedRoot = true;
		}
		const tmpDirPath = join(this.paths.home, "agent-tmp", agentId);
		const resolvedCwd = cwd;
		const releaseCwdLease = this.directoryLease.tryAcquireUse(resolvedCwd);
		if (!releaseCwdLease) {
			return this.#cloudError(opId, connGen, "busy", `${resolvedCwd} is currently being removed`);
		}
		const releaseTmpLease = this.directoryLease.tryAcquireUse(tmpDirPath);
		if (!releaseTmpLease) {
			releaseCwdLease();
			return this.#cloudError(opId, connGen, "busy", `${tmpDirPath} is currently being removed`);
		}
		try {
			const scratchInfo = allowManagedRoot ? ensurePrivateAgentDir(this.paths.home, "agent_scratch", agentId) : undefined;
			const effectiveCwd = scratchInfo ? scratchInfo.destDir : resolvedCwd;
			const tmpInfo = ensurePrivateAgentDir(this.paths.home, "agent_tmp", agentId);
			const effectiveAllocationId = bounds.allocationId ?? (scratchInfo ? `alloc_scratch_${agentId}` : undefined);
			const binding: CloudAgentSessionBinding = {
				pairingId: `${this.#cloudTenantId ?? ""}:${this.#cloudPairingGen}`,
				...(this.#cloudTenantId ? { tenantId: this.#cloudTenantId } : {}),
				pairingGen: this.#cloudPairingGen,
				sessionId,
				agentId,
				controllerActor: this.#cloudControllerActor(authority),
				...(authority.actor.kind === "bot" ? { botId: authority.actor.id } : {}),
				...(authority.controller?.conversationId ? { conversationId: authority.controller.conversationId } : {}),
				controllerGeneration: authority.controller?.controllerGeneration ?? 1,
				...(authority.controller?.botEpoch !== undefined ? { botEpoch: authority.controller.botEpoch } : {}),
				issuingAdmissionId: authority.admissionId,
				trustClass: authority.trustClass,
				projectId: authority.projectId,
				execFloor,
				...(effectiveAllocationId ? { allocationId: effectiveAllocationId } : {}),
				allowedTools: [...(bounds.allowedTools ?? [])],
				allowedMemoryScopes: [...(bounds.allowedMemoryScopes ?? [])],
				...(bounds.maxTurns !== undefined ? { maxTurns: bounds.maxTurns } : {}),
			};
			const initialPrompt =
				params.initialPrompt && typeof params.initialPrompt === "object"
					? (params.initialPrompt as Record<string, unknown>)
					: params.message && typeof params.message === "string"
						? { message: params.message }
						: undefined;
			// P1-3: pre-allocate ids and commit private dir allocations + controller + receipt BEFORE hydration.
			let committed: AgentControllerRow;
			try {
				committed = commitCloudControllerActivation(
					this.paths,
					(tx) => {
						const createdByJson = JSON.stringify(authority.actor);
						const controllerJson = JSON.stringify(authority.controller);
						const allocGen = binding.controllerGeneration;
						if (scratchInfo) {
							upsertPrivateAgentAllocation(tx, {
								kind: "agent_scratch",
								agentId,
								sessionId,
								...scratchInfo,
								createdByJson,
								controllerJson,
								controllerGeneration: allocGen,
							});
						}
						upsertPrivateAgentAllocation(tx, {
							kind: "agent_tmp",
							agentId,
							sessionId,
							...tmpInfo,
							createdByJson,
							controllerJson,
							controllerGeneration: allocGen,
						});
						if (bounds.allocationId) {
							bindWorktreeAllocation(tx, {
								agentId,
								sessionId,
								realCwd: effectiveCwd,
								allocationId: bounds.allocationId,
							});
						}
						const row = upsertAgentController(tx, {
							sessionId,
							agentId,
							pairingGen: this.#cloudPairingGen,
							controllerActor: binding.controllerActor,
							botId: binding.botId ?? null,
							conversationId: binding.conversationId ?? null,
							controllerGeneration: binding.controllerGeneration,
							botEpoch: this.#cloudBotEpoch(authority),
							trustClass: authority.trustClass,
							projectId: authority.projectId,
							execFloor,
							allocationId: effectiveAllocationId ?? null,
							allowedTools: binding.allowedTools,
							allowedMemoryScopes: binding.allowedMemoryScopes,
							maxTurns: bounds.maxTurns ?? null,
						});
						tx.prepare(
							`INSERT INTO cloud_agent_ops (
								op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, bot_epoch,
								unique_claim_id, status, agent_id, session_id, controller_generation, allocation_id,
								immutable_command_json, response_json, created_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'queued', ?, ?, ?, ?, ?, NULL, ?)`,
						).run(
							opId,
							this.#cloudPairingGen,
							"agent.spawn",
							runEpoch,
							taskId,
							payloadDigest,
							authority.expiresAt,
							row.bot_epoch,
							agentId,
							sessionId,
							row.controller_generation,
							row.allocation_id,
							initialPrompt
								? JSON.stringify({
										...initialPrompt,
										...(authority.admissionId ? { admissionId: authority.admissionId } : {}),
									})
								: null,
							Date.now(),
						);
						return row;
					},
					{ entryPath: this.#options.cloudEntryPath, db },
				);
			} catch (error) {
				// Commit failed before any spawn: nothing to roll back.
				throw error;
			}
			let spawned: Awaited<ReturnType<AgentManager["spawnCloudControlled"]>> | undefined;
			try {
				spawned = await this.agents.spawnCloudControlled({
					agentId,
					sessionId,
					...(name ? { name } : {}),
					cwd: effectiveCwd,
					allowManagedRoot,
					...(provider ? { provider } : {}),
					...(model ? { model } : {}),
					...(thinking ? { thinking } : {}),
					...(typeof params.sandbox === "boolean" ? { sandbox: params.sandbox } : {}),
					...(bounds.maxTurns !== undefined ? { maxTurns: bounds.maxTurns } : {}),
					cloud: binding,
				});
			} catch (error) {
				// busy_queued (pool full) is NOT an orphan: controller+receipt are already durable
				// and the session waits FIFO. Only a hard failure rolls the catalog row back.
				if (error instanceof NodeError && error.code === "busy_queued") {
					const fullBinding: CloudAgentSessionBinding = { ...binding, sessionId, agentId, controllerGeneration: committed.controller_generation };
					this.agents.setCloudBinding(agentId, fullBinding);
					return this.#cloudOk(opId, connGen, { agentId, sessionId, controllerGeneration: committed.controller_generation, runState: "queued" });
				}
				// P1-4: settle the failed Cloud op FIRST (atomically, in one TX) and only then detach
				// the allocation via `agent.delete`'s rollback. Settling first makes the op invisible to
				// `detachAllocationsForDeletedSessions`' active-op fence, so the scratch/tmp/worktree
				// allocations committed above transition `active -> closing` instead of staying stuck
				// `active` behind a still-`queued` op. `busy_queued` above never reaches here (the
				// session legitimately waits in the pool).
				runInTransaction(db, () => {
					settleCloudAgentOp(db, opId, {
						outcome: "error",
						reason: error instanceof Error ? error.message : String(error),
						agentId,
						sessionId,
					});
				});
				await this.agents.delete(sessionId, { allowBotControlled: true }).catch(() => {});
				throw error;
			}
			const session = this.agents.findBySessionId(sessionId);
			const fullBinding: CloudAgentSessionBinding = {
				...binding,
				sessionId,
				agentId,
				controllerGeneration: committed.controller_generation,
			};
			this.agents.setCloudBinding(agentId, fullBinding);
			this.agents.broadcastAgentStatus(agentId);
			// P1-3: pump the durable initial-prompt op (queued at spawn commit) through idle dispatch.
			void this.#cloudDispatchIdle(agentId).catch(() => {});
			return this.#cloudOk(opId, connGen, {
				agentId,
				sessionId,
				controllerGeneration: committed.controller_generation,
				execFloor,
				scratchRestricted: execFloor === "propose-only",
				runState: session?.runState ?? spawned.agent.runState ?? "hibernated",
			});
		} finally {
			releaseTmpLease();
			releaseCwdLease();
		}
	}

	async #cloudAgentAssign(
		opId: string,
		connGen: number,
		authority: CloudAuthorityContext,
		params: Record<string, unknown>,
		mode: "off" | "propose-only" | "full",
		db: DatabaseSync,
		runEpoch: number,
		taskId: string,
		payloadDigest: string,
	): Promise<CloudAgentResponseFrame> {
		if (mode === "off") return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
		if (authority.actor?.kind !== "human" || authority.actor.id !== "owner") {
			return this.#cloudError(opId, connGen, "forbidden", "only the owner may assign an agent to a Bot");
		}
		const gate = evaluateActivationGate(this.paths, { entryPath: this.#options.cloudEntryPath });
		if (!gate.activated) {
			return this.#cloudError(
				opId,
				connGen,
				"upgrade_activation_pending",
				`node.sqlite v2 activation pending (${gate.reasons.join(", ") || "not activated"})`,
				true,
			);
		}
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
		const existingRow = sessionId
			? readAgentController(db, sessionId, agentId)
			: agentId
				? readAgentControllerByAgentId(db, agentId)
				: undefined;
		const fallbackSession =
			(sessionId ? this.agents.findBySessionId(sessionId) : undefined) ??
			(agentId ? this.agents.findByAgentId(agentId) : undefined);
		const resolvedAgentId = agentId ?? existingRow?.agent_id ?? fallbackSession?.agentId;
		const resolvedSessionId = sessionId ?? existingRow?.session_id ?? fallbackSession?.sessionId;
		if (!resolvedAgentId || !resolvedSessionId) {
			return this.#cloudError(opId, connGen, "not_found", "agent/session not found for assignment");
		}
		const botId = typeof params.botId === "string" ? params.botId : undefined;
		if (!botId) return this.#cloudError(opId, connGen, "invalid", "botId required for assignment");
		if (authority.trustClass !== "owner_trusted") {
			return this.#cloudError(opId, connGen, "forbidden", "assignment requires owner_trusted trust class");
		}
		// Serialized against Bot Pause + generation CAS (RFC-015 §4.2/§6.1): reject a stale
		// botEpoch behind max(nodeBotMinEpoch, sessionBotEpoch) and a stale expectedGen.
		{
			const minEpoch = Math.max(readNodeBotMinEpoch(db, botId), existingRow?.bot_epoch ?? 0);
			const assignEpoch = authority.controller?.botEpoch ?? 0;
			if (assignEpoch < minEpoch) {
				return this.#cloudError(opId, connGen, "stale_bot_epoch", "botEpoch is behind max(minEpoch, sessionBotEpoch)");
			}
			const expectedGen = typeof params.expectedControllerGeneration === "number" ? params.expectedControllerGeneration : undefined;
			if (expectedGen !== undefined && existingRow && expectedGen !== existingRow.controller_generation) {
				return this.#cloudError(opId, connGen, "stale_controller", "controllerGeneration mismatch");
			}
		}
		// Stop any live unrestricted Human worker & processes FIRST (graceful shutdown before restart).
		const located = this.agents.findBySessionId(resolvedSessionId) ?? this.agents.findByAgentId(resolvedAgentId);
		if (!located) {
			return this.#cloudError(opId, connGen, "not_found", "agent/session not found for assignment");
		}
		{
			const existingSession = this.agents.getCloudBinding(located.agentId);
			if (!existingSession || existingSession.controllerActor === "actor:human:owner") {
				await this.agents.quiesceSessionForReassign(located.agentId);
			}
		}
		// Idle-checked at commit (RFC-015 §6.1): never upsert over a still-live turn. A Human
		// worker was just quiesced above; a live Bot turn (not quiesced) rejects as busy.
		if (locatedBusy(this.agents, resolvedAgentId)) {
			return this.#cloudError(opId, connGen, "busy", "agent is busy; stop the active turn before assigning");
		}
		const bounds = authority.bounds ?? ({} as ConcreteNodeBounds);
		const execFloor = this.#cloudExecFloor(bounds, mode) ?? "propose-only";
		const scratchRestricted = execFloor === "propose-only";
		const expectedGen = typeof params.expectedControllerGeneration === "number" ? params.expectedControllerGeneration : undefined;
		const assignEpoch = authority.controller?.botEpoch ?? 0;
		const assignTmpInfo = ensurePrivateAgentDir(this.paths.home, "agent_tmp", resolvedAgentId);
		const committed = commitCloudControllerActivation(
			this.paths,
			(tx) => {
				// Post-await CAS (Astra 6.3): re-read + re-validate pause/epoch/generation/idle
				// INSIDE the TX instead of trusting pre-quiesce state captured before the awaits.
				const fresh = sessionId || agentId ? readAgentController(tx, resolvedSessionId, resolvedAgentId) : existingRow;
				if (expectedGen !== undefined && fresh && expectedGen !== fresh.controller_generation) {
					throw new NodeError("stale_controller", "controllerGeneration mismatch");
				}
				const freshMin = Math.max(readNodeBotMinEpoch(tx, botId), fresh?.bot_epoch ?? 0);
				if (assignEpoch < freshMin) throw new NodeError("stale_bot_epoch", "botEpoch is behind max(minEpoch, sessionBotEpoch)");
				if (locatedBusy(this.agents, resolvedAgentId)) throw new NodeError("busy", "agent is busy; stop the active turn before assigning");
				const nextGeneration = (fresh?.controller_generation ?? 0) + 1;
				upsertPrivateAgentAllocation(tx, {
					kind: "agent_tmp",
					agentId: resolvedAgentId,
					sessionId: resolvedSessionId,
					...assignTmpInfo,
					createdByJson: JSON.stringify(authority.actor),
					controllerJson: JSON.stringify(authority.controller),
					controllerGeneration: nextGeneration,
				});
				if (bounds.allocationId) {
					bindWorktreeAllocation(tx, {
						agentId: resolvedAgentId,
						sessionId: resolvedSessionId,
						realCwd: this.agents.resolveForBrowser(resolvedAgentId)?.cwd ?? "",
						allocationId: bounds.allocationId,
					});
				}
				const row = upsertAgentController(tx, {
					sessionId: resolvedSessionId,
					agentId: resolvedAgentId,
					pairingGen: this.#cloudPairingGen,
					controllerActor: `actor:bot:${botId}`,
					botId,
					conversationId: authority.controller?.conversationId ?? null,
					controllerGeneration: nextGeneration,
					botEpoch: authority.controller?.botEpoch ?? 0,
					trustClass: "owner_trusted",
					projectId: authority.projectId,
					execFloor,
					allocationId: bounds.allocationId ?? null,
					allowedTools: [...(bounds.allowedTools ?? [])],
					allowedMemoryScopes: [...(bounds.allowedMemoryScopes ?? [])],
					maxTurns: bounds.maxTurns ?? null,
				});
				const assignReceipt: Record<string, unknown> = {
					agentId: resolvedAgentId,
					sessionId: resolvedSessionId,
					botId,
					controllerGeneration: row.controller_generation,
					controllerActor: `actor:bot:${botId}`,
					execFloor,
					scratchRestricted,
					...(scratchRestricted
						? { warning: "Propose-only Bot: writes stay in isolated worktrees and scratch on this node." }
						: {}),
					restarted: true,
				};
				tx.prepare(
					`INSERT OR REPLACE INTO cloud_agent_ops (
						op_id, pairing_gen, op, run_epoch, task_id, payload_digest, expires_at, bot_epoch,
						unique_claim_id, status, agent_id, session_id, controller_generation, allocation_id,
						immutable_command_json, response_json, created_at
					) VALUES (?, ?, 'agent.assign', ?, ?, ?, ?, ?, NULL, 'settled', ?, ?, ?, ?, NULL, ?, ?)`,
				).run(
					opId,
					this.#cloudPairingGen,
					runEpoch,
					taskId,
					payloadDigest,
					authority.expiresAt,
					row.bot_epoch,
					resolvedAgentId,
					resolvedSessionId,
					row.controller_generation,
					row.allocation_id,
					JSON.stringify(assignReceipt),
					Date.now(),
				);
				return row;
			},
			{ entryPath: this.#options.cloudEntryPath, db },
		);
		const binding: CloudAgentSessionBinding = {
			pairingId: `${this.#cloudTenantId ?? ""}:${this.#cloudPairingGen}`,
			...(this.#cloudTenantId ? { tenantId: this.#cloudTenantId } : {}),
			pairingGen: this.#cloudPairingGen,
			sessionId: resolvedSessionId,
			agentId: resolvedAgentId,
			controllerActor: `actor:bot:${botId}`,
			botId,
			...(authority.controller?.conversationId ? { conversationId: authority.controller.conversationId } : {}),
			controllerGeneration: committed.controller_generation,
			botEpoch: committed.bot_epoch ?? 0,
			issuingAdmissionId: authority.admissionId,
			trustClass: "owner_trusted",
			projectId: authority.projectId,
			execFloor,
			...(bounds.allocationId ? { allocationId: bounds.allocationId } : {}),
			allowedTools: [...(bounds.allowedTools ?? [])],
			allowedMemoryScopes: [...(bounds.allowedMemoryScopes ?? [])],
			...(bounds.maxTurns !== undefined ? { maxTurns: bounds.maxTurns } : {}),
		};
		this.agents.setCloudBinding(resolvedAgentId, binding);
		// Fresh bot_bounded worker restart from agent_controllers.
		await this.agents.restartWorkerForCloud(resolvedAgentId);
		this.agents.broadcastAgentStatus(resolvedAgentId);
		return this.#cloudOk(opId, connGen, {
			agentId: resolvedAgentId,
			sessionId: resolvedSessionId,
			botId,
			controllerGeneration: committed.controller_generation,
			controllerActor: `actor:bot:${botId}`,
			execFloor,
			scratchRestricted,
			...(scratchRestricted
				? { warning: "Propose-only Bot: writes stay in isolated worktrees and scratch on this node." }
				: {}),
			restarted: true,
		});
	}

	// -----------------------------------------------------------------------------------------------------------
	// RFC-015 Phase 2 — daemon-owned follow-up queue, single-TX worktree.create, 3-action collaboration

	#cloudResolveCheckout(params: Record<string, unknown>): Checkout {
		const checkouts = this.checkouts.list.checkouts;
		const checkoutId = typeof params.checkoutId === "string" ? params.checkoutId : undefined;
		if (checkoutId) {
			const found = checkouts.find((c) => c.id === checkoutId);
			if (!found) throw new NodeError("not_found", `no checkout ${checkoutId}`);
			return found;
		}
		const repoKey = typeof params.repoKey === "string" ? params.repoKey : undefined;
		if (repoKey) {
			const found = checkouts.find((c) => c.repository === repoKey || c.project === repoKey);
			if (!found) throw new NodeError("not_found", `no checkout for repo ${repoKey}`);
			return found;
		}
		const path = typeof params.path === "string" ? params.path : typeof params.sourcePath === "string" ? params.sourcePath : undefined;
		if (path) {
			const real = (() => {
				try {
					return realpathSync(path);
				} catch {
					return path;
				}
			})();
			const found = checkouts.find((c) => c.path === real || inside(real, c.path));
			if (found) return found;
		}
		throw new NodeError("not_found", "no checkout matches worktree.create source");
	}

	async #cloudWorktreeCreate(
		opId: string,
		connGen: number,
		authority: CloudAuthorityContext,
		params: Record<string, unknown>,
		mode: "off" | "propose-only" | "full",
		db: DatabaseSync,
		runEpoch: number,
		taskId: string,
		payloadDigest: string,
	): Promise<CloudAgentResponseFrame> {
		if (mode === "off") return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
		const checkout = this.#cloudResolveCheckout(params);
		const uniqueClaimId =
			typeof params.uniqueClaimId === "string" && params.uniqueClaimId.length > 0
				? params.uniqueClaimId
				: opId.replace(/^op_/, "").slice(0, 48);
		const commonDir = checkout.commonDir ?? checkout.path;
		const targetPath = cloudWorktreeTarget(commonDir, uniqueClaimId);
		const releaseUse = this.directoryLease.tryAcquireUse(targetPath);
		if (!releaseUse) {
			return this.#cloudError(opId, connGen, "busy", `${targetPath} is currently being removed`);
		}
		try {
			const markerPath = join(commonDir, "pika", "worktrees", "cloud", `${uniqueClaimId}.claim.json`);
			let pinnedBaseSha: string | undefined;
			let reuse = false;
			let markerDirIdentity: string | undefined;
			if (existsSync(markerPath) && existsSync(targetPath)) {
				try {
					const marker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
					if (
						marker.opId === opId &&
						marker.payloadDigest === payloadDigest &&
						marker.uniqueClaimId === uniqueClaimId &&
						typeof marker.pinnedBaseSha === "string"
					) {
						pinnedBaseSha = marker.pinnedBaseSha;
						if (typeof marker.dirIdentity === "string") markerDirIdentity = marker.dirIdentity;
						reuse = true;
					} else {
						return this.#cloudError(opId, connGen, "conflict", "worktree claim marker belongs to another operation");
					}
				} catch {
					return this.#cloudError(opId, connGen, "io", "unreadable worktree claim marker");
				}
			}
			const branch = reuse
				? undefined
				: typeof params.branch === "string"
					? params.branch
					: typeof params.name === "string"
						? params.name
						: undefined;
			const base = reuse ? pinnedBaseSha : typeof params.base === "string" ? params.base : undefined;
			const created = await this.checkouts.createCloudWorktree(checkout.id, {
				uniqueClaimId,
				...(base ? { base } : {}),
				...(branch ? { branch } : {}),
				reuseExisting: reuse,
				...(markerDirIdentity ? { expectedDirIdentity: markerDirIdentity } : {}),
			});
			if (reuse && pinnedBaseSha && created.pinnedBaseSha !== pinnedBaseSha) {
				return this.#cloudError(opId, connGen, "conflict", "existing worktree HEAD does not match claim marker");
			}
			const createdStat = lstatSync(created.targetPath, { bigint: true });
			const markerPayload = {
				opId,
				payloadDigest,
				pinnedBaseSha: created.pinnedBaseSha,
				uniqueClaimId,
				dirIdentity: `${createdStat.dev}:${createdStat.ino}:${createdStat.birthtimeNs}`,
			};
			if (!reuse) writeAtomic(markerPath, `${JSON.stringify(markerPayload, null, 2)}\n`, 0o600);
			// Re-verify immutable marker before committing.
			let verifiedMarker: Record<string, unknown> | undefined;
			try {
				verifiedMarker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
			} catch {
				verifiedMarker = undefined;
			}
			if (
				!verifiedMarker ||
				verifiedMarker.opId !== opId ||
				verifiedMarker.payloadDigest !== payloadDigest ||
				verifiedMarker.pinnedBaseSha !== created.pinnedBaseSha ||
				verifiedMarker.uniqueClaimId !== uniqueClaimId ||
				(reuse && typeof verifiedMarker.dirIdentity === "string" && verifiedMarker.dirIdentity !== dirIdentityOf(created.targetPath))
			) {
				return this.#cloudError(opId, connGen, "io", "worktree claim marker verification failed");
			}
			// Re-verify `!localOptOut && botEpoch >= minEpoch` (NO post-arrival expiry recheck — NodeControlTakeover.tla).
			const currentMode = effectiveCloudControlConfig(this.config()).mode;
			if (currentMode === "off") return this.#cloudError(opId, connGen, "fenced", "local cloudControl.mode opted out after reservation");
			if (authority.actor?.kind === "bot") {
				const botId = authority.actor.id;
				const requestedEpoch = authority.controller?.botEpoch ?? 0;
				const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
				const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
				const row = sessionId
					? readAgentController(db, sessionId, agentId)
					: agentId
						? readAgentControllerByAgentId(db, agentId)
						: undefined;
				const minEpoch = Math.max(readNodeBotMinEpoch(db, botId), row?.bot_epoch ?? 0);
				if (requestedEpoch < minEpoch) {
					return this.#cloudError(opId, connGen, "stale_bot_epoch", "botEpoch is behind minEpoch after worktree reservation");
				}
			}
			const allocationId = `alloc_${uniqueClaimId}`;
			const stat = lstatSync(created.targetPath, { bigint: true });
			const dirIdentity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
			const result: Record<string, unknown> = {
				allocationId,
				uniqueClaimId,
				path: created.targetPath,
				checkoutId: created.checkout.id,
				pinnedBaseSha: created.pinnedBaseSha,
				...(created.worktree.branch ? { branch: created.worktree.branch } : {}),
				checkout: created.checkout,
				worktree: created.worktree,
			};
			runInTransaction(db, () => {
				db.prepare(
					`INSERT OR REPLACE INTO node_allocations (
						allocation_id, unique_claim_id, kind, purpose, canonical_source, canonical_dest, parent_identity, dir_identity,
						checkout_id, branch, created_by_json, controller_json, controller_generation,
						protected_root_exception, status, created_at
					) VALUES (?, ?, 'worktree', 'cloud', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?)`,
				).run(
					allocationId,
					uniqueClaimId,
					created.main,
					created.targetPath,
					commonDir,
					dirIdentity,
					created.checkout.id,
					created.worktree.branch ?? null,
					JSON.stringify(authority.actor),
					JSON.stringify(authority.controller),
					authority.controller?.controllerGeneration ?? 1,
					Date.now(),
				);
				insertCloudAgentOp(db, {
					opId,
					pairingGen: this.#cloudPairingGen,
					op: "worktree.create",
					runEpoch,
					taskId,
					payloadDigest,
					expiresAt: authority.expiresAt,
					botEpoch: authority.actor?.kind === "bot" ? (authority.controller?.botEpoch ?? 0) : null,
					uniqueClaimId,
					status: "settled",
					agentId: typeof params.agentId === "string" ? params.agentId : null,
					sessionId: typeof params.sessionId === "string" ? params.sessionId : null,
					controllerGeneration: authority.controller?.controllerGeneration ?? 1,
					allocationId,
					responseJson: JSON.stringify(result),
				});
			});
			return this.#cloudOk(opId, connGen, result);
		} finally {
			releaseUse();
		}
	}

	async #cloudAgentSend(
		opId: string,
		connGen: number,
		authority: CloudAuthorityContext,
		params: Record<string, unknown>,
		mode: "off" | "propose-only" | "full",
		db: DatabaseSync,
		runEpoch: number,
		taskId: string,
		payloadDigest: string,
	): Promise<CloudAgentResponseFrame> {
		if (mode === "off") return this.#cloudError(opId, connGen, "cloud_control_disabled", "cloud control is off");
		const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
		const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
		const row = sessionId
			? readAgentController(db, sessionId, agentId)
			: agentId
				? readAgentControllerByAgentId(db, agentId)
				: undefined;
		if (!row) return this.#cloudError(opId, connGen, "not_found", "no controller row for agent.send");
		if (authority.controller?.controllerGeneration !== undefined && row.controller_generation !== authority.controller.controllerGeneration) {
			return this.#cloudError(opId, connGen, "stale_controller", "controllerGeneration mismatch");
		}
		if (authority.actor?.kind === "bot" && row.bot_id !== authority.actor.id) {
			return this.#cloudError(opId, connGen, "stale_controller", "bot controller mismatch");
		}
		const ceiling = modeExecFloorCeiling(mode);
		if (!ceiling || minExecFloor(ceiling, row.exec_floor) !== row.exec_floor) {
			return this.#cloudError(opId, connGen, "fenced", "local cloudControl.mode fences this execFloor");
		}
		const located = this.agents.findBySessionId(row.session_id);
		if (!located) return this.#cloudError(opId, connGen, "not_found", `no agent for session ${row.session_id}`);
		const message =
			typeof params.message === "string"
				? params.message
				: params.command && typeof params.command === "object" && typeof (params.command as Record<string, unknown>).message === "string"
					? ((params.command as Record<string, unknown>).message as string)
					: "";
		if (!message.trim()) return this.#cloudError(opId, connGen, "invalid", "agent.send requires a non-empty message");
		const images = Array.isArray(params.images) ? (params.images as AgentImage[]) : undefined;
		const requestedEpoch = authority.controller?.botEpoch ?? row.bot_epoch ?? 0;
		runInTransaction(db, () => {
			const fresh = readAgentController(db, row.session_id, row.agent_id);
			if (!fresh || fresh.controller_generation !== row.controller_generation) {
				throw new NodeError("stale_controller", "controllerGeneration changed while enqueueing");
			}
			const minEpoch = Math.max(fresh.bot_id ? readNodeBotMinEpoch(db, fresh.bot_id) : 0, fresh.bot_epoch ?? 0);
			if (authority.actor?.kind === "bot" && requestedEpoch < minEpoch) {
				throw new NodeError("stale_bot_epoch", "botEpoch is behind max(minEpoch, sessionBotEpoch)");
			}
			insertCloudAgentOp(db, {
				opId,
				pairingGen: currentPairingGen(this.config()),
				op: "agent.send",
				runEpoch,
				taskId,
				payloadDigest,
				expiresAt: authority.expiresAt,
				botEpoch: requestedEpoch,
				status: "queued",
				agentId: fresh.agent_id,
				sessionId: fresh.session_id,
				controllerGeneration: fresh.controller_generation,
				immutableCommandJson: JSON.stringify({ message, ...(images ? { images } : {}), admissionId: authority.admissionId, botEpoch: requestedEpoch }),
			});
			if (requestedEpoch > (fresh.bot_epoch ?? 0)) {
				updateAgentControllerBotEpoch(db, fresh.session_id, fresh.agent_id, requestedEpoch);
			}
		});
		const binding = this.agents.getCloudBinding(row.agent_id);
		if (binding && requestedEpoch > (binding.botEpoch ?? 0)) {
			this.agents.setCloudBinding(row.agent_id, { ...binding, botEpoch: requestedEpoch });
		}
		void this.#cloudDispatchIdle(row.agent_id);
		return this.#cloudOk(opId, connGen, {
			agentId: row.agent_id,
			sessionId: row.session_id,
			controllerGeneration: row.controller_generation,
			status: "queued",
		});
	}

	async #resumeStoppedBotAgents(agentIds: readonly string[]): Promise<void> {
		for (const agentId of agentIds) {
			try {
				await this.agents.restartWorkerForCloud(agentId);
			} catch {
				/* worker may have been deleted */
			}
			await this.#cloudDispatchIdle(agentId).catch(() => {});
		}
	}

	/** Idle after-turn dispatch: ONE `node.sqlite` TX `queued -> dispatched` + data-only prompt IPC. */
	async #cloudDispatchIdle(agentId: string): Promise<boolean> {
		const initialBinding = this.agents.getCloudBinding(agentId);
		if (!initialBinding) return false; // P1-3: pump Bot AND Cloud Human controllers (epoch fence below is bot-scoped)
		const db = openNodeDb(this.paths.db);
		try {
			for (let attempt = 0; attempt < 8; attempt++) {
				if (this.agents.isCloudTurnBusy(agentId)) return false;
				const config = this.config();
				const mode = effectiveCloudControlConfig(config).mode;
				const pairingGen = currentPairingGen(config);
				const outcome = runInTransaction(db, () => {
					const row = readAgentController(db, initialBinding.sessionId, initialBinding.agentId);
					if (!row) return undefined;
					const ceiling = modeExecFloorCeiling(mode);
					const fenced = !ceiling || minExecFloor(ceiling, row.exec_floor) !== row.exec_floor;
					if (fenced || row.controller_generation !== initialBinding.controllerGeneration) {
						db.prepare(
							`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
							 WHERE status = 'queued' AND session_id = ? AND controller_generation = ?`,
						).run(JSON.stringify({ outcome: "fenced" }), row.session_id, row.controller_generation);
						return { kind: "settled" as const };
					}
					const next = nextQueuedCloudOp(db, row.session_id, row.controller_generation);
					if (!next) return undefined;
					if (next.pairing_gen !== pairingGen) {
						settleCloudAgentOp(db, next.op_id, { outcome: "fenced" });
						return { kind: "settled" as const };
					}
					const minEpoch = Math.max(row.bot_id ? readNodeBotMinEpoch(db, row.bot_id) : 0, row.bot_epoch ?? 0);
					const itemEpoch = next.bot_epoch ?? 0;
					if (itemEpoch < minEpoch) {
						settleCloudAgentOp(db, next.op_id, { outcome: "cancelled" });
						return { kind: "settled" as const };
					}
					db.prepare("UPDATE cloud_agent_ops SET status = 'dispatched' WHERE op_id = ?").run(next.op_id);
					if (itemEpoch > (row.bot_epoch ?? 0)) {
						updateAgentControllerBotEpoch(db, row.session_id, row.agent_id, itemEpoch);
					}
					return { kind: "dispatched" as const, op: { ...next, status: "dispatched" as const, bot_epoch: itemEpoch }, row: { ...row, bot_epoch: itemEpoch } };
				});
				if (!outcome) return false;
				if (outcome.kind === "settled") continue;
				const op = outcome.op;
				let command: Record<string, unknown> = {};
				try {
					command = op.immutable_command_json ? (JSON.parse(op.immutable_command_json) as Record<string, unknown>) : {};
				} catch {
					command = {};
				}
				const message = typeof command.message === "string" ? command.message : "";
				if (!message) {
					runInTransaction(db, () => settleCloudAgentOp(db, op.op_id, { outcome: "error", reason: "empty_command" }));
					return false;
				}
				const images = Array.isArray(command.images) ? (command.images as AgentImage[]) : undefined;
				// Astra P1-2: capture the pre-turn cumulative watermark BEFORE awaiting the prompt so
				// `#cloudOnTurnSettled` can delta ALL steps of this op (branch sum preferred).
				const usageBefore = this.agents.readBranchAssistantUsage(agentId) ?? this.agents.telemetryUsageSnapshot(agentId);
				if (usageBefore) this.#cloudUsageBefore.set(op.op_id, usageBefore);
				const epoch = op.bot_epoch ?? outcome.row.bot_epoch ?? 0;
				this.agents.setCloudBinding(agentId, {
					...initialBinding,
					controllerGeneration: outcome.row.controller_generation,
					botEpoch: epoch,
				});
				try {
					await this.agents.sendCloudPrompt(agentId, {
						message,
						...(images ? { images } : {}),
						botEpoch: epoch,
						dataOnly: true,
						resetMaxTurns: true,
						humanHinted: command.humanHinted === true,
						admissionId:
							typeof command.admissionId === "string"
								? command.admissionId
								: command.humanHinted === true
									? undefined
									: initialBinding.issuingAdmissionId,
						opId: op.op_id,
					});
					return true;
				} catch (error) {
					// `sendCloudPrompt` routes hydration/startup timeouts and prompt IPC failures through
					// the same `#onCloudTurnFailed` per-opId settle + `turn_failed` emitter. Re-run that
					// exact emitter here as a safety net if the op is still dispatched (callback not
					// wired / binding vanished), never a silent raw settle that skips `turn_failed`.
					const reason = error instanceof Error ? error.message : String(error);
					this.#cloudUsageBefore.delete(op.op_id);
					if (readCloudAgentOp(db, op.op_id)?.status === "dispatched") {
						await this.#cloudOnTurnFailed(agentId, op.op_id, reason).catch(() => {});
					}
					if (readCloudAgentOp(db, op.op_id)?.status === "dispatched") {
						runInTransaction(db, () => settleCloudAgentOp(db, op.op_id, { outcome: "unknown", reason }));
					}
					return false;
				}
			}
			return false;
		} finally {
			db.close();
		}
	}

	async #cloudOnTurnSettled(agentId: string): Promise<void> {
		const preview = this.agents.peekCloudTurn(agentId);
		if (!preview) return;
		const binding = this.agents.getCloudBinding(agentId);
		if (!binding) {
			this.agents.consumeCloudTurn(agentId);
			return;
		}
		// Snapshot ALL cost/token deltas for the finishing op BEFORE clearing the active/idle
		// marker or awaiting the summary so a concurrently starting next send cannot contaminate
		// this op's usage (Astra 6.3 P1 usage-delta race).
		const turnUuid = `${binding.sessionId}:${binding.controllerGeneration}:${preview.opId ?? preview.admissionId ?? "turn"}`;
		const usageBefore = preview.opId ? this.#cloudUsageBefore.get(preview.opId) : undefined;
		const usageAfter = this.agents.readBranchAssistantUsage(agentId) ?? this.agents.telemetryUsageSnapshot(agentId);
		// Take the finished-turn counters with the usage, before awaiting the summary: a turn that
		// starts right afterwards could change them.
		const turnOutcome = this.agents.peekTurnOutcome(agentId);
		const failedTurn =
			turnOutcome?.failedTurn && turnOutcome.failedTurn.turn === turnOutcome.completedTurn ? turnOutcome.failedTurn : undefined;
		const usage =
			cloudUsageDelta(usageBefore, usageAfter, turnUuid) ??
			(usageBefore ? undefined : cloudTurnUsageFromTelemetry(this.agents.list().agents.find((a) => a.agentId === agentId)?.telemetry, turnUuid));
		const turn = this.agents.consumeCloudTurn(agentId);
		if (!turn) return;
		if (turn.opId) this.#cloudUsageBefore.delete(turn.opId);
		const summary = boundedSummary(await this.agents.readLatestAssistantTextAsync(agentId).catch(() => undefined));
		const failureReason = failedTurn ? boundedSummary(failedTurn.reason, 512) : undefined;
		const pairingGen = this.#currentCloudPairingGen();
		const effectiveBotEpoch = turn.botEpoch ?? binding.botEpoch;
		const effectiveAdmissionId = turn.admissionId ?? (turn.humanHinted ? undefined : binding.issuingAdmissionId);
		let transitionRow: SourceTransitionRow | undefined;
		const db = openNodeDb(this.paths.db);
		try {
			runInTransaction(db, () => {
				// Single atomic terminal-outcome guard per opId across BOTH settle/failure paths:
				// re-check AFTER `await summary` (idle can arrive before an awaited prompt rejection
				// settles the same op as `turn_failed`; never overwrite it or emit `turn_settled`).
				if (turn.opId) {
					const existing = readCloudAgentOp(db, turn.opId);
					if (!existing || existing.status === "settled") return;
					settleCloudAgentOp(db, turn.opId, {
						outcome: failedTurn ? "error" : "ok",
						humanHinted: turn.humanHinted,
						...(effectiveAdmissionId ? { admissionId: effectiveAdmissionId } : {}),
						...(effectiveBotEpoch !== undefined ? { botEpoch: effectiveBotEpoch } : {}),
						...(failedTurn ? (failureReason ? { reason: failureReason } : {}) : summary ? { summary } : {}),
					});
				} else {
					const settled = settleLatestDispatchedOp(db, binding.sessionId, binding.controllerGeneration, {
						outcome: failedTurn ? "error" : "ok",
						humanHinted: turn.humanHinted,
						...(failedTurn ? (failureReason ? { reason: failureReason } : {}) : summary ? { summary } : {}),
					});
					if (!settled) return;
				}
				const eventSeq = appendSourceTransition(db, binding.sessionId, binding.controllerGeneration, pairingGen, {
					type: failedTurn ? "turn_failed" : "turn_settled",
					agentId: binding.agentId,
					...(failedTurn ? {} : { humanHinted: turn.humanHinted }),
					...(effectiveAdmissionId ? { admissionId: effectiveAdmissionId } : {}),
					...(effectiveBotEpoch !== undefined ? { botEpoch: effectiveBotEpoch } : {}),
					...(turn.opId ? { opId: turn.opId } : {}),
					...(failedTurn ? (failureReason ? { reason: failureReason } : {}) : summary ? { summary } : {}),
					...(usage ? { usage } : {}),
				});
				transitionRow = readSourceTransition(db, binding.sessionId, binding.controllerGeneration, eventSeq);
			});
		} finally {
			db.close();
		}
		if (transitionRow) {
			this.#emitCloudTransition(transitionRow);
		}
		if (transitionRow) {
			await this.#cloudDispatchIdle(agentId).catch(() => {});
		}
	}

	async #cloudOnTurnFailed(agentId: string, opId?: string, reason?: string): Promise<void> {
		const binding = this.agents.getCloudBinding(agentId);
		if (!binding) return;
		const pairingGen = this.#currentCloudPairingGen();
		const failureReason = boundedSummary(reason, 512);
		let transitionRow: SourceTransitionRow | undefined;
		const db = openNodeDb(this.paths.db);
		try {
			runInTransaction(db, () => {
				// Exactly-once settlement by the turn's own opId: a prompt timeout/rejection and a
				// worker exit racing it both invoke this callback, but only the first finds the op
				// still `dispatched`; the loser sees `settled` and must NOT append a second
				// `turn_failed`. Fall back to the latest dispatched op only when no opId was carried
				// (legacy exit path). Failure settles `"unknown"` without auto-replay (RFC-015 §4.2).
				let settledOpId: string | undefined;
				let settledBotEpoch = binding.botEpoch;
				if (opId) {
					const existing = readCloudAgentOp(db, opId);
					if (!existing || existing.status === "settled") return;
					settleCloudAgentOp(db, opId, {
						outcome: "unknown",
						...(failureReason ? { reason: failureReason } : {}),
					});
					settledOpId = opId;
					if (existing.bot_epoch !== null && existing.bot_epoch !== undefined) settledBotEpoch = existing.bot_epoch;
				} else {
					const settled = settleLatestDispatchedOp(db, binding.sessionId, binding.controllerGeneration, {
						outcome: "unknown",
						...(failureReason ? { reason: failureReason } : {}),
					});
					if (!settled) return;
					settledOpId = settled.op_id;
					if (settled.bot_epoch !== null && settled.bot_epoch !== undefined) settledBotEpoch = settled.bot_epoch;
				}
				const eventSeq = appendSourceTransition(db, binding.sessionId, binding.controllerGeneration, pairingGen, {
					type: "turn_failed",
					agentId: binding.agentId,
					...(settledBotEpoch !== undefined ? { botEpoch: settledBotEpoch } : {}),
					...(failureReason ? { reason: failureReason } : {}),
					opId: settledOpId,
				});
				transitionRow = readSourceTransition(db, binding.sessionId, binding.controllerGeneration, eventSeq);
			});
		} finally {
			db.close();
		}
		if (transitionRow) {
			this.#emitCloudTransition(transitionRow);
		}
	}

	/** Default direct Human typing in a Bot's Agent = Owner Hint / Nudge (data-only, keeps Bot controller). */
	async #handleOwnerHint(
		agentId: string,
		command: AgentCommand,
	): Promise<{ response: AgentCommandResponse; agent?: AgentInfo }> {
		const binding = this.agents.getCloudBinding(agentId);
		if (!binding || !binding.controllerActor.startsWith("actor:bot:")) {
			throw new NodeError("controller_active_takeover_required", "only Bot-controlled agents use Owner Hint");
		}
		if (command.type !== "prompt") throw new NodeError("invalid", "Owner Hint requires a prompt command");
		const config = this.config();
		const mode = effectiveCloudControlConfig(config).mode;
		const pairingGen = currentPairingGen(config);
		const message = command.message;
		if (typeof message !== "string" || !message.trim()) throw new NodeError("invalid", "empty Owner Hint message");
		const db = openNodeDb(this.paths.db);
		try {
			runInTransaction(db, () => {
				const row = readAgentController(db, binding.sessionId, binding.agentId);
				if (!row || row.controller_generation !== binding.controllerGeneration || row.controller_actor !== binding.controllerActor) {
					throw new NodeError("controller_active_takeover_required", "controller binding is stale");
				}
				if (row.trust_class !== "owner_trusted") {
					throw new NodeError("controller_active_takeover_required", "Bot controller is untrusted");
				}
				const ceiling = modeExecFloorCeiling(mode);
				if (!ceiling || minExecFloor(ceiling, row.exec_floor) !== row.exec_floor) {
					throw new NodeError("controller_active_takeover_required", "Bot controller is fenced by local cloudControl.mode");
				}
				const botEpoch = binding.botEpoch ?? row.bot_epoch ?? 0;
				const minEpoch = Math.max(row.bot_id ? readNodeBotMinEpoch(db, row.bot_id) : 0, row.bot_epoch ?? 0);
				if (botEpoch < minEpoch) {
					throw new NodeError("controller_active_takeover_required", "Bot controller is stale/fenced");
				}
				insertCloudAgentOp(db, {
					opId: `hint_${randomBytes(12).toString("hex")}`,
					pairingGen,
					op: "agent.send",
					runEpoch: 0,
					taskId: "owner_hint",
					payloadDigest: "owner_hint",
					expiresAt: Date.now() + 7 * 24 * 60 * 60_000,
					botEpoch,
					status: "queued",
					agentId: row.agent_id,
					sessionId: row.session_id,
					controllerGeneration: row.controller_generation,
					immutableCommandJson: JSON.stringify({
						message,
						...(command.images ? { images: command.images } : {}),
						humanHinted: true,
					}),
				});
			});
		} finally {
			db.close();
		}
		const dispatched = await this.#cloudDispatchIdle(agentId);
		return {
			response: {
				command: "prompt",
				data: { disposition: dispatched ? "started" : "queued", humanHinted: true },
			},
		};
	}

	#checkCloudModeTightening(): void {
		let mode: "off" | "propose-only" | "full";
		try {
			mode = effectiveCloudControlConfig(this.config()).mode;
		} catch {
			return;
		}
		if (mode === this.#cloudLastMode) return;
		const rank = { off: 0, "propose-only": 1, full: 2 } as const;
		const prev = this.#cloudLastMode;
		this.#cloudLastMode = mode;
		if (rank[mode] >= rank[prev]) return;
		void this.#cloudEnforceModeTightening(mode);
	}

	async #cloudEnforceModeTightening(mode: "off" | "propose-only" | "full"): Promise<void> {
		const db = openNodeDb(this.paths.db);
		const affectedAgentIds: string[] = [];
		try {
			const rows = db.prepare("SELECT * FROM agent_controllers WHERE controller_actor LIKE 'actor:bot:%'").all() as unknown as AgentControllerRowLike[];
			for (const row of rows) {
				const ceiling = modeExecFloorCeiling(mode);
				const fenced = !ceiling || minExecFloor(ceiling, row.exec_floor) !== row.exec_floor;
				if (!fenced) continue;
				const nextGeneration = row.controller_generation + 1;
				runInTransaction(db, () => {
					db.prepare(
						"UPDATE agent_controllers SET controller_generation = ?, updated_at = ? WHERE session_id = ? AND agent_id = ?",
					).run(nextGeneration, Date.now(), row.session_id, row.agent_id);
					db.prepare(
						`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
						 WHERE status = 'queued' AND session_id = ? AND controller_generation = ?`,
					).run(JSON.stringify({ outcome: "fenced" }), row.session_id, row.controller_generation);
					db.prepare(
						`UPDATE cloud_agent_ops SET status = 'settled', response_json = ?
						 WHERE status = 'dispatched' AND session_id = ? AND controller_generation = ?`,
					).run(JSON.stringify({ outcome: "unknown" }), row.session_id, row.controller_generation);
				});
				const binding = this.agents.getCloudBinding(row.agent_id);
				if (binding) this.agents.setCloudBinding(row.agent_id, { ...binding, controllerGeneration: nextGeneration });
				this.agents.stopCloudSession(row.session_id, "SIGTERM");
				affectedAgentIds.push(row.agent_id);
			}
		} finally {
			db.close();
		}
		for (const agentId of affectedAgentIds) {
			await this.agents.quiesceSessionForReassign(agentId).catch(() => {});
			this.agents.broadcastAgentStatus(agentId);
		}
	}

	async shutdown(): Promise<void> {
		this.#cwdDisposed = true;
		this.#cloudDisposed = true;
		const gcDrain = this.gc.beginShutdown();
		const drainRemovalLeases = this.directoryLease.beginShutdownAndDrain();
		this.#clearCloudTransitionRetryTimer();
		if (this.#cloudModeTimer) clearInterval(this.#cloudModeTimer);
		this.pairTokens.clear();
		this.autoUpgrade.stop();
		if (this.#cwdTimer) clearTimeout(this.#cwdTimer);
		clearInterval(this.#pongCheckTimer);
		this.checkouts.dispose();
		if (this.#pumpTimer) clearTimeout(this.#pumpTimer);
		this.browser.dispose();
		this.rtc.dispose();
		const modelsDone = this.models.dispose();
		const lspDone = this.lsp ? this.lsp.dispose() : Promise.resolve();
		const ptys = [...this.#terminals.values()];
		for (const pty of ptys) pty.terminal.kill("SIGHUP");
		const agentsDone = this.agents.shutdown();
		for (let waited = 0; waited < 2_000 && ptys.some((pty) => !pty.terminal.exited); waited += 50)
			await new Promise((resolve) => setTimeout(resolve, 50));
		for (const pty of ptys) {
			if (!pty.terminal.exited) pty.terminal.kill("SIGKILL");
			pty.releaseDirectoryLease?.();
			pty.releaseDirectoryLease = undefined;
			this.#terminals.delete(pty.id);
			pty.terminal.dispose();
		}
		await Promise.allSettled([agentsDone, modelsDone, lspDone, this.latex?.dispose(), this.fffHost.dispose(), gcDrain, drainRemovalLeases]);
		await this.review.close();
		this.files.shutdown();
	}
}

function messageBytes(message: NodeMessage): number {
	switch (message.type) {
		case "term.output":
			return utf8Length(message.data) + 96;
		case "term.resized":
		case "term.exit":
		case "term.input_ack":
			return 96;
		case "term.title":
			return utf8Length(message.title) + 80;
		case "term.placed":
			return 160;
		default:
			return utf8Length(JSON.stringify(message));
	}
}
