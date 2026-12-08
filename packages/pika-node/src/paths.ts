/**
 * Where a node keeps its state: `~/.pika-node/`, or `$PIKA_NODE_HOME` (tests, side installs).
 */
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const VERSION = "0.3.0";
export const BUILD_NUMBER = 3;

export interface Paths {
	home: string;
	run: string;
	socket: string;
	pid: string;
	state: string;
	daemonLog: string;
	logs: string;
	config: string;
	identity: string;
	clients: string;
	pending: string;
	agents: string;
	conversations: string;
	conversationsDir: string;
	botsDir: string;
	sessionIndex: string;
	agentDir: string;
	agentAuth: string;
	agentSessions: string;
	spoolDir: string;
	uploads: string;
	leasesDir: string;
	relayDedupe: string;
	magpieSyncState: string;
	pendingUpgrade: string;
	upgradeResult: string;
	supervisorScript: string;
	runtimeLink: string;
	previousRuntimeLink: string;
}

export function paths(home = process.env.PIKA_NODE_HOME?.trim() || join(homedir(), ".pika-node")): Paths {
	const run = join(home, "run");
	const agentDir = join(home, "agent");
	return {
		home,
		run,
		socket: join(run, "daemon.sock"),
		pid: join(run, "daemon.pid"),
		state: join(run, "state.json"),
		daemonLog: join(home, "daemon.log"),
		logs: join(home, "logs"),
		config: join(home, "config.json"),
		identity: join(home, "identity.json"),
		clients: join(home, "clients.json"),
		pending: join(home, "pending.json"),
		agents: join(home, "agents.json"),
		conversations: join(home, "conversations.json"),
		conversationsDir: join(home, "conversations"),
		botsDir: join(home, "bots"),
		sessionIndex: join(home, "session-index.json"),
		agentDir,
		agentAuth: join(agentDir, "auth.json"),
		agentSessions: join(agentDir, "sessions"),
		spoolDir: join(home, "pika"),
		uploads: join(home, "uploads"),
		leasesDir: join(run, "leases"),
		relayDedupe: join(run, "relay-dedupe.json"),
		magpieSyncState: join(run, "magpie-sync.json"),
		pendingUpgrade: join(run, "pending-upgrade.json"),
		upgradeResult: join(run, "upgrade-result.json"),
		supervisorScript: join(home, "runtime", "supervisor.mjs"),
		runtimeLink: join(home, "runtime", "current"),
		previousRuntimeLink: join(home, "runtime", "previous"),
	};
}

/** Creates the state directories with mode 0700 (and tightens them when they already exist). */
export function ensureDirs(p: Paths): void {
	for (const dir of [p.home, p.run, p.logs, p.leasesDir, p.agentDir, p.agentSessions, p.conversationsDir, p.botsDir, p.spoolDir]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(dir, 0o700);
		} catch {
			// Ignore chmod failures on non-POSIX filesystems.
		}
	}
}

/** Writes a file atomically (temporary file in the same directory, then rename) with the given mode. */
export function writeAtomic(path: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(temporary, content, { mode });
	try {
		chmodSync(temporary, mode);
	} catch {
		// Ignore chmod failures on non-POSIX filesystems.
	}
	renameSync(temporary, path);
}
