/**
 * The daemon's inner-protocol core (NODE.md §4–5, RFC-004/005/006/007):
 * terminals (with `(writerEpoch, inSeq)` input dedupe across `pika-term/1` <-> Plane 1),
 * files & checkouts (with `$PIKA_NODE_HOME` / `~/.pi/agent` path deny), per-session `agent-host` pool,
 * cancelable `models.*`, CDP `browser.*`, parent-bound `rtc.*`, `node.diagnostics`, `node.upgrade`,
 * and explicit `admin` vs `"member"` privilege boundaries.
 */
import { randomBytes } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	CAPABILITIES,
	LIMITS,
	parseClientMessage,
	PROTOCOL_VERSION,
	SETUP_ENV,
	SETUP_ROLE,
	timing,
	utf8Length,
	type BridgeStatus,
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
import { BotManager, type BotManagerOptions } from "./bot.ts";
import { BrowserManager, type BrowserManagerOptions } from "./browser.ts";
import { Checkouts, inside, place, type CheckoutList, type Placement } from "./checkouts.ts";
import { collectDiagnostics } from "./diagnostics.ts";
import { DreamScheduler } from "./dream.ts";
import { asNodeError, NodeError } from "./errors.ts";
import { FffHost } from "./fff-host.ts";
import { Files } from "./files.ts";
import { ModelsManager, type ModelsManagerOptions } from "./models.ts";
import { Pane } from "./pane.ts";
import { BUILD_NUMBER, VERSION, type Paths } from "./paths.ts";
import { RtcManager, type RtcManagerOptions, type RtcPeer } from "./rtc.ts";
import { checkLinuxLinger, detectServicePlatform, type LingerStatus } from "./service.ts";
import { account, spawnCommand, spawnEnv, SpawnError, type Account } from "./spawn.ts";
import {
	allowPending,
	loadConfig,
	normalizeClientRole,
	readClients,
	readPending,
	removeClient,
	roots,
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

interface Item {
	message: NodeMessage;
	bytes: number;
	seq?: number;
}

interface Attachment {
	peer: Peer;
	queue: Item[];
	queuedBytes: number;
	mode: "live" | "resync" | "snapshotting";
	minSeq: number;
}

interface Pty {
	id: string;
	terminal: Terminal;
	pane: Pane;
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
	bridge: object | undefined;
	label: string | undefined;
}

export interface DaemonOptions {
	paths: Paths;
	nodeId?: () => string;
	nodeName?: () => string | undefined;
	lastHubPongAt?: () => number;
	rttMs?: () => number | undefined;
	onClientsChanged?: (removedFingerprint?: string) => void;
	log?: (line: string) => void;
	account?: Account;
	/** Optional overrides for tests. */
	agentOptions?: Partial<AgentManagerOptions>;
	botOptions?: Partial<BotManagerOptions>;
	modelsOptions?: Partial<ModelsManagerOptions>;
	browserOptions?: Partial<BrowserManagerOptions>;
	rtcOptions?: Partial<RtcManagerOptions>;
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

const ADMIN_ONLY_REQUESTS = new Set<Request["type"]>([
	"clients.allow",
	"clients.remove",
	"checkout.clone",
	"checkout.create",
	"agent.delete",
	"models.status",
	"models.login_start",
	"models.login_respond",
	"models.login_cancel",
	"models.logout",
	"models.sync_magpie",
	"node.upgrade",
]);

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
	readonly files: Files;
	readonly checkouts: Checkouts;
	readonly fffHost: FffHost;
	readonly agents: AgentManager;
	readonly bots: BotManager;
	readonly dream: DreamScheduler;
	readonly models: ModelsManager;
	readonly browser: BrowserManager;
	readonly rtc: RtcManager;
	#terminals = new Map<string, Pty>();
	#peers = new Set<Peer>();
	#rtcTermPeers = new Map<string, Peer>();
	#options: DaemonOptions;
	#log: (line: string) => void;
	#startedAt = Date.now();
	#pumpTimer: NodeJS.Timeout | undefined;
	#foregroundTimer: NodeJS.Timeout;
	#pongCheckTimer: NodeJS.Timeout;
	#cwdPoll: Promise<void> | undefined;
	#lingerStatus: LingerStatus;
	#upgradeInFlight = false;
	onTerminalsChanged: () => void = () => {};

	constructor(options: DaemonOptions) {
		this.#options = options;
		this.paths = options.paths;
		this.account = options.account ?? account();
		this.#log = options.log ?? (() => {});
		this.#lingerStatus = detectServicePlatform() === "linux" ? checkLinuxLinger().status : "not_applicable";

		this.files = new Files({
			uploads: this.paths.uploads,
			nodeHome: this.paths.home,
			userHome: this.account.home,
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
			log: this.#log,
		});

		this.fffHost = new FffHost({ log: this.#log });

		this.dream = new DreamScheduler({
			idleMs: () => (this.config().dreamIdleMinutes ?? 20) * 60_000,
			runDream: async (cwd, signal) => {
				if (signal.aborted) return;
				this.#log(`dream: idle consolidation triggered for ${cwd}`);
			},
			log: this.#log,
		});

		this.models = new ModelsManager({
			paths: this.paths,
			log: this.#log,
			...options.modelsOptions,
		});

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
			onSessionWake: (cwd) => {
				this.dream.onSessionWake(cwd);
			},
			onRunSettled: (cwd) => {
				this.dream.onRunSettled(cwd);
			},
			fffHost: this.fffHost,
			lookupModelInfo: (providerId, modelId) => this.models.lookupCachedModel(providerId, modelId),
			resolveModelInfo: (providerId, modelId) => this.models.resolveModelInfo(providerId, modelId),
			...options.agentOptions,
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

		this.checkouts.poke();
		this.#foregroundTimer = setInterval(() => {
			this.#pollForeground();
			this.#pollCwds().catch((error: Error) => this.#log(`cwd poll failed: ${error.message}`));
		}, timing.foregroundPollMs);
		this.#foregroundTimer.unref();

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
			role: normalizeClientRole(peer?.role),
			capabilities: [...CAPABILITIES],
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
		this.files.closePeer(peer);
	}

	/** 0 s revocation fence on `clients.remove` or allowlist removal (RFC-005 §3.1.1). */
	onClientRevoked(fingerprint: string, reason = "client_removed"): void {
		this.rtc.onClientRemoved(fingerprint);
		this.browser.revokeFingerprint(fingerprint, reason);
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
		for (const pty of this.#terminals.values()) {
			pty.attachments.delete(peer);
			if (pty.owner === peer) pty.owner = undefined;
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

	#requireAdmin(peer: Peer, operation: string): void {
		if (normalizeClientRole(peer.role) !== "admin") {
			throw new NodeError("forbidden", `${operation} requires admin role`);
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
			role: normalizeClientRole(peer.role),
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
				return { type: "reply", id: request.id, result: await this.#request(peer, request) } as NodeMessage;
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
		if (ADMIN_ONLY_REQUESTS.has(request.type)) {
			this.#requireAdmin(peer, request.type);
		}
		switch (request.type) {
			// Terminals
			case "term.create":
				return { terminal: this.#announce(peer, this.create(request, peer)) };
			case "term.list":
				return {
					terminals: [...this.#terminals.values()]
						.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
						.map((pty) => this.#info(pty)),
				};
			case "term.attach": {
				const pty = this.#terminal(request.terminalId);
				const snapshot = await this.#attach(pty, peer);
				return { terminal: this.#info(pty), snapshot, writerEpoch: pty.deduper.assignEpoch(this.#clientKey(peer)) };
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

			// Clients allowlist & roles (RFC-004 §3.1.4)
			case "clients.list":
				return { clients: readClients(this.paths).clients, pending: readPending(this.paths) };
			case "clients.allow":
				return mapNotFound(() => {
					const client = allowPending(this.paths, request.fingerprint, Date.now(), {
						role: request.role ?? "member",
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

			// Headless agent-host pool (RFC-004 §3.2–3.3)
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
			case "agent.detach":
				this.agents.detach(peer, request.agentId);
				return {};
			case "agent.command":
				return await this.agents.command(request.agentId, request.command);
			case "agent.set_service_tier":
				return { agent: await this.agents.setServiceTier(request.agentId, request.serviceTier) };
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
			case "agent.stopTask":
				return await this.agents.stopTask(request.agentId, request.target);
			case "agent.models":
				return await this.models.catalog();
			case "conversation.spawn":
				return await this.agents.spawnConversation(peer, request);
			case "conversation.updateTools":
				return { agent: await this.agents.updateConversationTools(request.agentId, request.conversationTools) };

			// Native Pika Bots (`docs/specs/BOTS.md` §6.2)
			case "bot.list":
				return this.bots.list();
			case "bot.sync":
				return await this.bots.sync(request);
			case "bot.chat.spawn":
				return await this.bots.spawnChat(peer, request);
			case "bot.run.trigger":
				return this.bots.triggerRun(request);
			case "bot.run.stop":
				return this.bots.stopRun(request);
			case "bot.runs.list":
				return this.bots.listRuns(request);
			case "bot.needs.list":
				return this.bots.listNeeds(request);
			case "bot.needs.resolve":
				return await this.bots.resolveNeed(request);
			case "bot.memory.read":
				return this.bots.readMemory(request);
			case "bot.memory.write":
				return await this.bots.writeMemory(request);
			case "bot.memory.undo":
				return await this.bots.undoMemory(request);

			// Models & provider auth (RFC-004 §3.3.3, admin-only)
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
						workerStderrTails: () => this.agents.workerStderrTails(),
						lingerStatus: () => this.#lingerStatus,
					},
					{ includeLogs: request.includeLogs === true, role: normalizeClientRole(peer.role) },
				);
			case "node.upgrade": {
				if (this.#upgradeInFlight) {
					throw new NodeError("conflict", "an upgrade is already in progress");
				}
				this.#upgradeInFlight = true;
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

			default:
				return this.files.request(peer, request);
		}
	}

	/** Handles `pika-term/1` DataChannel frames (same `term.attach`, `term.input`, `term.resize`, `term.detach` semantics + dedupe). */
	#handleRtcTerminalData(rtcPeer: RtcPeer, rtcId: string, data: Buffer): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(data.toString("utf8"));
		} catch {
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
				send: (msg) => {
					this.rtc.sendChannelData(rtcId, "pika-term/1", Buffer.from(JSON.stringify(msg), "utf8"), false);
				},
				buffered: () => 0,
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
			case "pane.seen": {
				const pty = this.#terminal(notice.terminalId);
				if (pty.pane.seen()) this.#paneChanged(pty);
				return;
			}
			case "pane.unread": {
				const pty = this.#terminal(notice.terminalId);
				if (pty.terminal.exited) throw new NodeError("exited", "the terminal has exited");
				if (pty.pane.markUnread()) this.#paneChanged(pty);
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
		}
	}

	#terminal(id: string): Pty {
		const pty = this.#terminals.get(id);
		if (!pty) throw new NodeError("not_found", `no terminal ${id}`);
		return pty;
	}

	#info(pty: Pty): TerminalInfo {
		const status = pty.pane.view();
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
			...(status ? { status } : {}),
			...(pty.label ? { label: pty.label } : {}),
			...(pty.placed ? { checkoutId: pty.placed.checkoutId, worktreePath: pty.placed.worktreePath } : {}),
			...(pty.role ? { role: pty.role } : {}),
		};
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
			env = spawnEnv({ account: this.account, socket: this.paths.socket, paneId: id, env: params.env, lang: process.env.LANG });
		} catch (error) {
			if (error instanceof SpawnError) throw new NodeError("invalid", error.message);
			throw error;
		}
		const { file, args } = spawnCommand(this.account.shell, params.argv);
		const pane = new Pane();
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
				program: (status) => {
					if (pty && pty.pane.setProgram(status, pty.terminal.foreground)) this.#paneChanged(pty);
				},
				exit: (code, signal) => {
					if (!pty) return;
					this.#broadcast({ type: "term.exit", terminalId: id, code, signal }, pty);
					if (pty.pane.exit()) this.#paneChanged(pty);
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
			pane,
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
			bridge: undefined,
			label: undefined,
		};
		this.#terminals.set(id, pty);
		this.#log(`terminal ${id} pid ${terminal.pid}: ${[file, ...args].join(" ")}`);
		this.onTerminalsChanged();
		this.checkouts.poke();
		return pty;
	}

	#remove(pty: Pty, replacedBy?: string): void {
		this.#terminals.delete(pty.id);
		pty.terminal.dispose();
		this.#broadcast({ type: "term.removed", terminalId: pty.id, ...(replacedBy ? { replacedBy } : {}) });
		this.onTerminalsChanged();
	}

	#output(pty: Pty, seq: number, data: string): void {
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

	async #attach(pty: Pty, peer: Peer): Promise<Snapshot> {
		let attachment = pty.attachments.get(peer);
		if (!attachment) {
			attachment = { peer, queue: [], queuedBytes: 0, mode: "snapshotting", minSeq: 1 };
			pty.attachments.set(peer, attachment);
		}
		attachment.mode = "snapshotting";
		let snapshot: Snapshot;
		try {
			snapshot = await pty.terminal.snapshot();
		} catch (error) {
			pty.attachments.delete(peer);
			throw new NodeError("too_large", (error as Error).message);
		}
		setImmediate(() => this.#resume(pty, attachment, snapshot));
		return snapshot;
	}

	#resume(pty: Pty, attachment: Attachment, snapshot: Snapshot): void {
		attachment.minSeq = snapshot.outputSequence + 1;
		attachment.queue = attachment.queue.filter((item) => item.seq === undefined || item.seq >= attachment.minSeq);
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
			attachment.queue = attachment.queue.filter((row) => row.seq === undefined);
			attachment.queuedBytes = attachment.queue.reduce((total, row) => total + row.bytes, 0);
		}
		this.#pump(pty, attachment);
	}

	#pump(pty: Pty, attachment: Attachment): void {
		const { peer } = attachment;
		if (peer.closed || pty.attachments.get(peer) !== attachment) return;
		if (attachment.mode === "snapshotting") return;
		while (attachment.queue.length && peer.buffered() < PUMP_HIGH) {
			const item = attachment.queue.shift()!;
			attachment.queuedBytes -= item.bytes;
			peer.send(item.message);
		}
		if (attachment.mode === "resync" && attachment.queue.length === 0 && peer.buffered() < RESYNC_BELOW) {
			attachment.mode = "snapshotting";
			pty.terminal.snapshot().then(
				(snapshot) => {
					if (peer.closed || pty.attachments.get(peer) !== attachment) return;
					peer.send({ type: "term.snapshot", terminalId: pty.id, snapshot });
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
		if (attachment.queue.length || attachment.mode === "resync") this.#schedulePump();
	}

	#schedulePump(): void {
		this.#pumpTimer ??= setTimeout(() => {
			this.#pumpTimer = undefined;
			for (const pty of this.#terminals.values()) for (const attachment of pty.attachments.values()) this.#pump(pty, attachment);
		}, 10);
	}

	// -----------------------------------------------------------------------------------------------------------
	// Pane status & Checkouts

	#paneChanged(pty: Pty): void {
		this.#broadcast({ type: "pane.status", terminalId: pty.id, status: pty.pane.view() });
	}

	#pollForeground(): void {
		for (const pty of this.#terminals.values()) {
			if (pty.terminal.exited || !pty.pane.program) continue;
			if (pty.pane.foreground(pty.terminal.foreground)) this.#paneChanged(pty);
		}
	}

	#checkoutsScanned(list: CheckoutList, changed: boolean): void {
		setImmediate(() => {
			if (changed) this.#broadcast({ type: "checkouts.changed", checkouts: list.checkouts, truncated: list.truncated });
			for (const pty of this.#terminals.values()) this.#place(pty);
			this.agents.reconcileCheckouts(list.checkouts);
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

	#moved(pty: Pty, cwd: string): void {
		if (pty.terminal.exited || cwd === (pty.liveCwd ?? pty.realCwd)) {
			pty.liveCwd = cwd;
			return;
		}
		pty.liveCwd = cwd;
		this.#place(pty);
		this.checkouts.poke();
	}

	#pollCwds(): Promise<void> {
		return (this.#cwdPoll ??= (async () => {
			const live = [...this.#terminals.values()].filter((pty) => !pty.terminal.exited);
			const cwds = await processCwds(live.map((pty) => pty.terminal.pid));
			for (const pty of live) {
				const cwd = cwds.get(pty.terminal.pid);
				if (cwd) this.#moved(pty, cwd);
			}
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

	// -----------------------------------------------------------------------------------------------------------
	// Bridge (§5)

	bridgeHello(paneId: string, token: object): void {
		const pty = this.#terminals.get(paneId);
		if (!pty || pty.terminal.exited) throw new NodeError("not_found", `no live terminal ${paneId}`);
		pty.bridge = token;
	}

	#bridgePane(paneId: string, token: object): Pty | undefined {
		const pty = this.#terminals.get(paneId);
		return pty && pty.bridge === token ? pty : undefined;
	}

	bridgeStatus(paneId: string, token: object, status: BridgeStatus): void {
		const pty = this.#bridgePane(paneId, token);
		if (pty && !pty.terminal.exited && pty.pane.setBridge(status)) this.#paneChanged(pty);
	}

	bridgeClosed(paneId: string, token: object): void {
		const pty = this.#bridgePane(paneId, token);
		if (!pty) return;
		pty.bridge = undefined;
		if (pty.pane.bridgeClosed()) this.#paneChanged(pty);
	}

	bridgeRequest(
		paneId: string,
		token: object,
		request: { type: "open"; path: string; line?: number; column?: number } | { type: "diff"; path: string; staged?: boolean },
	): number {
		if (!this.#bridgePane(paneId, token)) throw new NodeError("not_found", "this bridge connection was replaced");
		const resolved = this.contain(request.path, request.type === "diff");
		if (request.type === "open") {
			let stat;
			try {
				stat = statSync(resolved);
			} catch {
				throw new NodeError("not_found", `no file ${request.path}`);
			}
			if (stat.isDirectory()) throw new NodeError("is_a_directory", `${request.path} is a directory`);
			if (!stat.isFile()) throw new NodeError("not_found", `${request.path} is not a regular file`);
			return this.#broadcast({
				type: "pane.open",
				terminalId: paneId,
				path: resolved,
				...(request.line ? { line: request.line } : {}),
				...(request.column ? { column: request.column } : {}),
			});
		}
		return this.#broadcast({ type: "pane.diff", terminalId: paneId, path: resolved, staged: request.staged === true });
	}

	contain(path: string, allowMissing: boolean): string {
		let resolved: string;
		try {
			resolved = realpathSync(path);
		} catch {
			if (!allowMissing) throw new NodeError("not_found", `no file ${path}`);
			try {
				resolved = join(realpathSync(dirname(path)), basename(path));
			} catch {
				throw new NodeError("not_found", `no directory ${dirname(path)}`);
			}
		}
		const contained = roots(this.config()).some((root) => {
			let real: string;
			try {
				real = realpathSync(root);
			} catch {
				return false;
			}
			return inside(resolved, real);
		});
		if (!contained) throw new NodeError("outside_roots", `${path} is outside the configured roots`);
		return resolved;
	}

	async shutdown(): Promise<void> {
		clearInterval(this.#foregroundTimer);
		clearInterval(this.#pongCheckTimer);
		this.checkouts.dispose();
		if (this.#pumpTimer) clearTimeout(this.#pumpTimer);
		this.files.shutdown();
		this.browser.dispose();
		this.rtc.dispose();
		const botsDone = this.bots.dispose();
		const dreamDone = this.dream.dispose();
		const modelsDone = this.models.dispose();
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
		await Promise.allSettled([botsDone, agentsDone, dreamDone, modelsDone, this.fffHost.dispose()]);
	}
}

const messageBytes = (message: NodeMessage): number => utf8Length(JSON.stringify(message));
