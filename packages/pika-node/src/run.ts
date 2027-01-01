/**
 * The daemon process (`pika-node run`, which `pika-node start` launches detached): the unix socket,
 * the single multiplexed `/api/node/ws` server link + Relay/board controller, daemon-owned ingest,
 * and the pid/state files.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Daemon, type DaemonOptions } from "./daemon.ts";
import { IngestService } from "./ingest.ts";
import { Link } from "./link.ts";
import { BUILD_NUMBER, ensureDirs, paths as defaultPaths, rotateLogCopyTruncateAsync, VERSION, writeAtomic, type Paths } from "./paths.ts";
import { RelayV2Client } from "./relay.ts";
import { accept, bind } from "./socket.ts";
import { ensureSpawnHelper } from "./spawn.ts";
import { loadConfig, loadIdentity } from "./store.ts";
import { commitNonStagedBuildNumberOnBoot, commitStageOnlyUpgradeOnBoot } from "./cloud-agent.ts";

const log = (line: string): void => {
	process.stderr.write(`${new Date().toISOString()} ${line}\n`);
};

export interface Running {
	daemon: Daemon;
	link: Link;
	relay: RelayV2Client;
	ingest: IngestService;
	stop: (reason: string) => Promise<void>;
}

/** Starts the daemon in this process; undefined when another daemon already answers on the socket. */
export async function runDaemon(
	p: Paths = defaultPaths(),
	options: { exitOnStop?: boolean; daemonOptions?: Partial<DaemonOptions> } = {},
): Promise<Running | undefined> {
	ensureDirs(p);
	ensureSpawnHelper();
	const identity = await loadIdentity(p);
	let link: Link | undefined;
	const daemon = new Daemon({
		paths: p,
		log,
		nodeId: () => link?.node ?? "local",
		nodeName: () => link?.nodeName || undefined,
		nodeFingerprint: () => identity.fingerprint,
		lastHubPongAt: () => link?.lastHubPongAt ?? Date.now(),
		rttMs: () => link?.rttMs,
		onClientsChanged: (removedFp) => link?.syncAllowlistNow(removedFp),
		onPairApproved: (pid, client) => link?.approveWaitingPair(pid, client),
		onPairRejected: (pid, code) => link?.rejectWaitingPair(pid, code),
		...options.daemonOptions,
		// Daemon-owned config commit (P1-1): reconnect the link after a server switch.
		onServerConfigCommitted: () => {
			options.daemonOptions?.onServerConfigCommitted?.();
			link?.reconnectNow();
		},
		// RFC-015 §3 staged classification by binary path: the daemon entry (`cli.ts` via
		// `pika-node run`) inside `$PIKA_NODE_HOME/runtime/releases/*` is ALWAYS staged.
		cloudEntryPath: options.daemonOptions?.cloudEntryPath ?? fileURLToPath(import.meta.url),
		lspInstallerOptions: {
			autoRecover: false,
			...options.daemonOptions?.lspInstallerOptions,
		},
	});
	const server = createServer((socket) => accept(daemon, socket, log));
	if (!(await bind(server, p.socket))) {
		log(`another daemon answers on ${p.socket}; exiting`);
		await daemon.shutdown();
		return undefined;
	}
	// Only the process that holds the socket settles turns the last one cut off.
	daemon.failCutOffCloudTurns();
	// A losing contender must never settle the active daemon's proposals.
	daemon.review.recover();
	// Sweep leftover LSP staging directories after socket bind succeeds.
	void daemon.lspInstaller?.recoverAndSweep();
	writeAtomic(p.pid, `${process.pid}\n`);
	const startedAt = Date.now();
	const getServer = () => {
		try {
			return loadConfig(p).server;
		} catch {
			return undefined;
		}
	};
	const ingest = new IngestService({
		dir: p.spoolDir,
		getServer,
		log,
	});
	link = new Link({ paths: p, daemon, identity, log });
	const relay = new RelayV2Client({
		paths: p,
		getServer,
		getCatalog: () => daemon.agents.catalogRecords(),
		deliverMessage: async (message) => {
			const woke = await daemon.agents.wakeSession(message.toSessionId);
			if (!woke) throw new Error(`target session ${message.toSessionId} not found on node`);
		},
		onWorkspaceSync: (updates) => {
			daemon.agents.applyWorkspaceSync(updates);
		},
		onChatroomsChanged: (sessionId) => {
			daemon.agents.notifyChatroomsChanged(sessionId);
		},
		sendRaw: (frame) => link!.sendRaw(frame),
		log,
	});
	link.setRelay(relay);
	daemon.agents.setRelayBridge(relay.createWorkerBridge());
	daemon.agents.setIngestBridge(ingest.createWorkerBridge());

	let stopped = false;
	const writeState = () =>
		stopped ||
		writeAtomic(
			p.state,
			`${JSON.stringify(
				{
					version: VERSION,
					buildNumber: BUILD_NUMBER,
					pid: process.pid,
					startedAt,
					socket: p.socket,
					fingerprint: identity.fingerprint,
					terminals: daemon.terminalCount,
					liveTerminals: daemon.liveTerminals,
					agents: daemon.agents.count,
					liveAgents: daemon.agents.liveCount,
					activeRuns: daemon.agents.activeRunCount(),
					link: link.state,
				},
				null,
				2,
			)}\n`,
		);
	let wasOnline = false;
	let lastLinkNode: string | undefined;
	let standaloneRefreshed = false;
	link.onState = (state) => {
		writeState();
		if (state.state === "online" && (!wasOnline || (state.node && state.node !== lastLinkNode))) {
			wasOnline = true;
			lastLinkNode = state.node;
			void daemon.agents.refreshProjectIdentity().catch((err) => {
				log(`project identity refresh failed: ${err instanceof Error ? err.message : String(err)}`);
			});
		} else {
			wasOnline = false;
			if (state.state === "disabled" && !standaloneRefreshed) {
				standaloneRefreshed = true;
				void daemon.agents.refreshProjectIdentity().catch((err) => {
					log(`project identity refresh failed: ${err instanceof Error ? err.message : String(err)}`);
				});
			}
		}
	};
	daemon.onTerminalsChanged = writeState;
	writeState();
	// When launched by `upgrade-supervisor.mjs` (`PIKA_UPGRADE_SUPERVISED=1`), let the supervisor remain the
	// sole owner of committing `config.buildNumber` after live socket `welcome` verification so a crash right
	// after socket bind cannot leave `config.buildNumber` advanced across a rollback.
	// RFC-015 §3 / RFC-013 §8.1:
	// - `0.11.0+` `"mode": "stage-only"` markers commit after live daemon.sock readiness + symlink check.
	// - Legacy unmarked `0.10.0` markers are NEVER auto-committed on elapsed time alone (wait for supervisor or `--confirm`).
	// - Non-staged / Desktop-bundled daemons write `config.buildNumber` ONLY after startup + socket readiness.
	if (process.env.PIKA_UPGRADE_SUPERVISED !== "1") {
		const stageOnly = commitStageOnlyUpgradeOnBoot(p, VERSION, BUILD_NUMBER);
		if (stageOnly.committed) {
			log(`upgrade committed on boot (stage-only): v${VERSION} (build ${BUILD_NUMBER})`);
		} else if (existsSync(p.pendingUpgrade)) {
			if (stageOnly.reason !== "no_pending_upgrade") {
				log(`pending upgrade marker left untouched (${stageOnly.reason}); supervisor or \`pika-node upgrade --confirm\` will commit it`);
			}
		} else if (commitNonStagedBuildNumberOnBoot(p)) {
			log(`config.buildNumber updated to ${BUILD_NUMBER} (non-staged install after socket readiness)`);
		}
	}
	daemon.setCloudTransport((frame) => link!.sendRaw(frame));
	daemon.setHardResetHook(async (reason) => {
		await options.daemonOptions?.onHardReset?.(reason);
		await ingest.drain(2_000).catch(() => {});
		await ingest.stop().catch(() => {});
		relay.stop();
	});
	link.start();
	if (process.env.PIKA_NODE_DISABLE_AUTO_UPGRADE !== "1") {
		daemon.autoUpgrade.start();
	}
	const logRotateTimer = setInterval(() => {
		void rotateLogCopyTruncateAsync(p.daemonLog);
	}, 5 * 60_000);
	logRotateTimer.unref?.();
	log(`pika-node ${VERSION} (build ${BUILD_NUMBER}) daemon ${process.pid} listening on ${p.socket}; node fingerprint ${identity.fingerprint}`);

	let stopping: Promise<void> | undefined;
	const stop = (reason: string): Promise<void> =>
		(stopping ??= (async () => {
			log(`stopping (${reason})`);
			stopped = true;
			clearInterval(logRotateTimer);
			await ingest.drain(2_000).catch(() => {});
			await ingest.stop().catch(() => {});
			relay.stop();
			link.stop();
			server.close();
			await daemon.shutdown();
			try {
				if (readFileSync(p.pid, "utf8").trim() === String(process.pid)) {
					rmSync(p.pid, { force: true });
					rmSync(p.socket, { force: true });
					rmSync(p.state, { force: true });
				}
			} catch {
				/* gone */
			}
			if (options.exitOnStop) process.exit(0);
		})());
	if (options.exitOnStop) {
		for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void stop(signal));
		process.on("SIGHUP", () => log("ignoring SIGHUP"));
		process.on("uncaughtException", (error) => log(`uncaught: ${error.stack ?? error}`));
		process.on("unhandledRejection", (error) => log(`unhandled: ${(error as Error)?.stack ?? error}`));
	}
	return { daemon, link, relay, ingest, stop };
}
