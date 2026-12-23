/**
 * The daemon's inner-protocol core (NODE.md §4–5, RFC-004/005/006/007):
 * terminals (with `(writerEpoch, inSeq)` input dedupe across `pika-term/1` <-> Plane 1),
 * files & checkouts (with `$PIKA_NODE_HOME` / `~/.pi/agent` path deny), per-session `agent-host` pool,
 * cancelable `models.*`, CDP `browser.*`, parent-bound `rtc.*`, `node.diagnostics`, `node.upgrade`,
 * and unified allowlisted client privileges.
 */
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CAPABILITIES,
	LIMITS,
	maxInnerJsonForFrame,
	parseClientMessage,
	producerJsonBudgetForFrame,
	PROTOCOL_VERSION,
	SETUP_ENV,
	SETUP_ROLE,
	timing,
	utf8Length,
	type Checkout,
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
import { AutoUpgradeManager, type AutoUpgradeManagerOptions } from "./auto-upgrade.ts";
import { BotManager, type BotManagerOptions } from "./bot.ts";
import { BrowserManager, type BrowserManagerOptions } from "./browser.ts";
import { Checkouts, place, type CheckoutList, type Placement } from "./checkouts.ts";
import { collectDiagnostics } from "./diagnostics.ts";
import { asNodeError, NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import { Files } from "./files.ts";
import { LspManager, type LspManagerOptions } from "./lsp.ts";
import { LspInstaller, type LspInstallerOptions } from "./lsp-installer.ts";
import { MemoryBudget } from "./memory.ts";
import { ModelsManager, type ModelsManagerOptions } from "./models.ts";
import { BUILD_NUMBER, LSP_ENABLED, LSP_PLATFORM_SUPPORTED, projectCapabilities, VERSION, type Paths } from "./paths.ts";
import { RtcManager, type RtcManagerOptions, type RtcPeer } from "./rtc.ts";
import { checkLinuxLinger, detectServicePlatform, type LingerStatus } from "./service.ts";
import { account, spawnCommand, spawnEnv, SpawnError, type Account } from "./spawn.ts";
import {
	allowPending,
	loadConfig,
	readClients,
	readPending,
	removeClient,
	saveConfig,
	type Config,
} from "./store.ts";
import { processCwd, processCwds, Terminal, TerminalInputDeduper } from "./terminal.ts";
import { performUpgrade, spawnDetachedUpgradeSupervisor } from "./upgrade.ts";

/** One inner-protocol endpoint. `send` is ordered and never throws; after `closed`, messages are dropped. */
export interface Peer {
	readonly name: string;
	readonly closed: boolean;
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
}

export interface DaemonOptions {
	paths: Paths;
	nodeId?: () => string;
	nodeName?: () => string | undefined;
	lastHubPongAt?: () => number;
	rttMs?: () => number | undefined;
	maxFrameBytes?: () => number | undefined;
	onClientsChanged?: (removedFingerprint?: string) => void;
	log?: (line: string) => void;
	account?: Account;
	/** Optional overrides for tests. */
	agentOptions?: Partial<AgentManagerOptions>;
	botOptions?: Partial<BotManagerOptions>;
	modelsOptions?: Partial<ModelsManagerOptions>;
	browserOptions?: Partial<BrowserManagerOptions>;
	rtcOptions?: Partial<RtcManagerOptions>;
	/** Test/E2E override for the compile-time `LSP_ENABLED` release-freeze gate (always `false` on win32). */
	enableLsp?: boolean;
	lspOptions?: Partial<LspManagerOptions>;
	lspInstallerOptions?: Partial<LspInstallerOptions>;
	autoUpgradeOptions?: Partial<AutoUpgradeManagerOptions>;
	/** Override independent upgrade supervisor dispatch (defaults to detached `runtime/supervisor.mjs`). */
	onUpgradeStaged?: (ctx: {
		releaseDir: string;
		entry: string;
		previousDir?: string;
		targetVersion: string;
		targetBuildNumber: number;
		supervisorScript: string;
	}) => void;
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

function mapNotFound<T>(fn: () => T): T {
	try {
		return fn();
	} catch (error) {
		throw new NodeError("not_found", error instanceof Error ? error.message : String(error));
	}
}

export class Daemon {
	readonly paths: Paths;
	readonly account: Account;
	readonly memoryBudget: MemoryBudget;
	readonly files: Files;
	readonly checkouts: Checkouts;
	readonly fffHost: FffHost;
	readonly agents: AgentManager;
	readonly bots: BotManager;
	readonly models: ModelsManager;
	readonly browser: BrowserManager;
	readonly rtc: RtcManager;
	readonly lsp: LspManager | undefined;
	readonly lspInstaller: LspInstaller | undefined;
	readonly autoUpgrade: AutoUpgradeManager;
	#lspEnabled: boolean;
	#terminals = new Map<string, Pty>();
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
			nodeHome: this.paths.home,
			userHome: this.account.home,
			maxJsonBytes: (peer) => this.effectiveProducerBudget(peer),
			fffHost: this.fffHost,
			...(this.#lspEnabled ? { onFileWritten: (writtenPath: string) => this.lsp?.onFileWritten(writtenPath) } : {}),
			log: this.#log,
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
			...(onMemoryPressure ? { onMemoryPressure } : {}),
		});

		this.bots = new BotManager({
			paths: this.paths,
			agents: this.agents,
			broadcast: (message) => {
				this.#broadcast(message);
			},
			nodeId: () => this.#options.nodeId?.() ?? "local",
			nodeName: () => this.#options.nodeName?.(),
			userHome: this.account.home,
			maxJsonBytes: () => this.effectiveProducerBudget(),
			log: this.#log,
			...options.botOptions,
		});
		this.agents.setBotBridge(this.bots.createAgentBridge());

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
				!this.lspInstaller?.hasActiveInstall(),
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

	welcome(_peer?: Peer): Welcome {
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
			capabilities: projectCapabilities(CAPABILITIES, this.#lspEnabled),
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
		this.files.closePeer(peer);
	}

	/** 0 s revocation fence on `clients.remove` or allowlist removal (RFC-005 §3.1.1). */
	onClientRevoked(fingerprint: string, reason = "client_removed"): void {
		this.rtc.onClientRemoved(fingerprint);
		this.browser.revokeFingerprint(fingerprint, reason);
		this.lsp?.onClientRevoked(fingerprint);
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

	/** Handles one inner message from a peer (already decrypted and JSON-parsed). */
	handle(peer: Peer, value: unknown): void {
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
				return { clients: readClients(this.paths).clients, pending: readPending(this.paths) };
			case "clients.allow":
				return mapNotFound(() => {
					const client = allowPending(this.paths, request.fingerprint, Date.now(), {
						role: request.role ?? "admin",
						...(request.label ? { label: request.label } : {}),
					});
					this.#options.onClientsChanged?.();
					return { client };
				});
			case "clients.remove":
				return mapNotFound(() => {
					const removed = removeClient(this.paths, request.fingerprint);
					this.onClientRevoked(removed.fingerprint, "clients.remove");
					this.#options.onClientsChanged?.(removed.fingerprint);
					return { removed: true };
				});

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
				});

			// Headless agent-host pool (RFC-004 §3.2–3.3, Wave 2 polymorphic `agent.spawn`)
			case "agent.list":
				return this.agents.list({ includeArchived: request.includeArchived });
			case "agent.spawn":
				if (request.profile.kind === "bot") {
					const { profile, ...rest } = request;
					return await this.bots.spawnChat(peer, {
						botId: profile.botId,
						...(rest.agentId !== undefined ? { agentId: rest.agentId } : {}),
						...(rest.name !== undefined ? { name: rest.name } : {}),
						...(rest.provider !== undefined ? { provider: rest.provider } : {}),
						...(rest.model !== undefined ? { model: rest.model } : {}),
						...(rest.thinking !== undefined ? { thinking: rest.thinking } : {}),
						...(rest.serviceTier !== undefined ? { serviceTier: rest.serviceTier } : {}),
						...(rest.clientNonce !== undefined ? { clientNonce: rest.clientNonce } : {}),
						...(rest.autoAttach !== undefined ? { autoAttach: rest.autoAttach } : {}),
						...(rest.initialPrompt !== undefined ? { initialPrompt: rest.initialPrompt } : {}),
						...(rest.deferHydration !== undefined ? { deferHydration: rest.deferHydration } : {}),
					});
				}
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
			case "agent.respond":
				return { agent: this.agents.respond(request.agentId, request.requestId, request.response) };
			case "agent.archive":
				return { agent: await this.agents.archive(request) };
			case "agent.resume":
				return { agent: await this.agents.resume(request.sessionId) };
			case "agent.delete":
				return await this.agents.delete(request.sessionId);
			case "agent.stop":
				this.agents.stop(request.agentId, request.signal);
				return {};
			case "agent.models":
				return await this.models.catalog();
			case "conversation.updateTools":
				throw new NodeError("unsupported", "Local node conversations have been removed; use Cloud Conversations");

			// Native Pika Bots (`docs/specs/BOTS.md` §6.2)
			case "bot.list":
				return this.bots.list(this.effectiveProducerBudget(peer));
			case "bot.sync":
				return await this.bots.sync(request);
			case "bot.run.trigger":
				return this.bots.triggerRun(request);
			case "bot.run.stop":
				return this.bots.stopRun(request);
			case "bot.runs.list":
				return this.bots.listRuns(request, this.effectiveProducerBudget(peer));
			case "bot.needs.list":
				return this.bots.listNeeds(request, this.effectiveProducerBudget(peer));
			case "bot.needs.resolve":
				return await this.bots.resolveNeed(request);
			case "bot.memory.read":
				return this.bots.readMemory(request);
			case "bot.memory.write":
				return await this.bots.writeMemory(request, this.effectiveProducerBudget(peer));
			case "bot.memory.undo":
				return await this.bots.undoMemory(request, this.effectiveProducerBudget(peer));

			// Models & provider auth
			case "models.status":
				return await this.models.status();
			case "models.login_start":
				return await this.models.loginStart(peer, request);
			case "models.login_respond":
				this.models.loginRespond(peer, request);
				return {};
			case "models.login_cancel":
				this.models.loginCancel(peer, request.loginId);
				return {};
			case "models.logout":
				await this.models.logout(request.providerId);
				return {};
			case "models.sync_magpie":
				return await this.models.syncMagpie(request);
			case "magpie.quota":
				return await this.models.magpieQuota(request);

			// Node operational RPCs (RFC-004 §3.1.3 & RFC-006 §3.3)
			case "node.diagnostics":
				return await collectDiagnostics(
					{
						paths: this.paths,
						startedAt: this.#startedAt,
						checkoutPaths: () => this.checkouts.list.checkouts.map((c) => c.path),
						workers: () => this.agents.workerDiagnostics(),
						activeProcessesCount: () => this.agents.activeProcessesCount(),
						rttMs: () => this.#options.rttMs?.(),
						rtcStats: () => this.rtc.stats(),
						coalescingStats: () => this.agents.coalescingStats(),
						workerStderrTails: () => ({
							...this.agents.workerStderrTails(),
							...(this.lsp ? this.lsp.stderrTails() : {}),
						}),
						lingerStatus: () => this.#lingerStatus,
					},
					{ includeLogs: request.includeLogs === true },
				);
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
			throw error;
		}
		pty.label = old.label;
		const terminal = this.#announce(peer, pty);
		setImmediate(() => this.#remove(old, pty.id));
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

	create(
		params: { cols: number; rows: number; cwd?: string; argv?: string[]; env?: Record<string, string>; role?: string },
		owner?: Peer,
	): Pty {
		if (this.#terminals.size >= MAX_TERMINALS) throw new NodeError("limit", `at most ${MAX_TERMINALS} terminals`);
		const cwd = params.cwd ?? this.account.home;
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
					if (!pty) return;
					this.#broadcast({ type: "term.exit", terminalId: id, code, signal }, pty);
					this.onTerminalsChanged();
					this.checkouts.poke();
				},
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
		};
		this.#terminals.set(id, pty);
		this.#log(`terminal ${id} pid ${terminal.pid}: ${[file, ...args].join(" ")}`);
		this.onTerminalsChanged();
		this.checkouts.poke();
		this.#nudgeCwdPoll();
		return pty;
	}

	#remove(pty: Pty, replacedBy?: string): void {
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
		const { checkout, worktree, main } = await this.checkouts.createWorktree(request.checkoutId, request.name, request.base);
		const script = checkout.settings.setupScript;
		if (!script) return { checkout, worktree };
		let pty: Pty;
		try {
			pty = this.create(
				{
					cols: request.cols ?? 80,
					rows: request.rows ?? 24,
					cwd: worktree.path,
					argv: ["sh", "-c", script],
					env: { [SETUP_ENV.worktree]: worktree.path, [SETUP_ENV.checkout]: main, [SETUP_ENV.branch]: request.name },
					role: SETUP_ROLE,
				},
				peer,
			);
		} catch (error) {
			if (error instanceof NodeError && error.code === "limit") return { checkout, worktree };
			throw error;
		}
		return { checkout, worktree, setupTerminal: this.#announce(peer, pty) };
	}

	async #releaseWorktree(checkout: Checkout, worktree: Worktree, force: boolean): Promise<void> {
		await this.#pollCwds();
		await this.lsp?.onWorktreeRemoved(worktree.path);
		const using = () =>
			[...this.#terminals.values()].filter(
				(pty) => !pty.terminal.exited && pty.placed?.checkoutId === checkout.id && pty.placed.worktreePath === worktree.path,
			);
		const busy = using();
		if (busy.length === 0) return;
		const count = (n: number) => `${n} live terminal${n === 1 ? "" : "s"}`;
		const use = (n: number) => (n === 1 ? "uses" : "use");
		if (!force) throw new NodeError("busy", `${count(busy.length)} ${use(busy.length)} ${worktree.path}`);
		for (const pty of busy) pty.terminal.kill("SIGHUP");
		for (let waited = 0; waited < FORCE_EXIT_MS && busy.some((pty) => !pty.terminal.exited); waited += 50)
			await new Promise((resolve) => setTimeout(resolve, 50));
		const left = busy.filter((pty) => !pty.terminal.exited).length;
		if (left) throw new NodeError("busy", `${count(left)} did not exit after SIGHUP and still ${use(left)} ${worktree.path}`);
	}

	async shutdown(): Promise<void> {
		this.#cwdDisposed = true;
		this.autoUpgrade.stop();
		if (this.#cwdTimer) clearTimeout(this.#cwdTimer);
		clearInterval(this.#pongCheckTimer);
		this.checkouts.dispose();
		if (this.#pumpTimer) clearTimeout(this.#pumpTimer);
		this.files.shutdown();
		this.browser.dispose();
		this.rtc.dispose();
		const botsDone = this.bots.dispose();
		const modelsDone = this.models.dispose();
		const lspDone = this.lsp ? this.lsp.dispose() : Promise.resolve();
		const ptys = [...this.#terminals.values()];
		for (const pty of ptys) pty.terminal.kill("SIGHUP");
		const agentsDone = this.agents.shutdown();
		for (let waited = 0; waited < 2_000 && ptys.some((pty) => !pty.terminal.exited); waited += 50)
			await new Promise((resolve) => setTimeout(resolve, 50));
		for (const pty of ptys) {
			if (!pty.terminal.exited) pty.terminal.kill("SIGKILL");
			this.#terminals.delete(pty.id);
			pty.terminal.dispose();
		}
		await Promise.allSettled([botsDone, agentsDone, modelsDone, lspDone, this.fffHost.dispose()]);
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
