/**
 * Live local-socket and fail-closed state probe for `pika-node` daemons (`COMPATIBILITY.md` §1.5).
 *
 * Shared by CLI `upgrade`, Desktop `localNode.ts`, and macOS `install-mac.mjs` via `@pika/node/setup` to:
 * 1. Read exact live `{ version, buildNumber, activeRuns }` directly from `daemon.sock` (`hello` -> `welcome`).
 * 2. Fall back to `run/state.json` when the socket is unreachable, and fail closed when a daemon process
 *    is alive but idle status cannot be confirmed.
 */
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { PROTOCOL_VERSION } from "@pika/protocol/protocol";
import type { Paths } from "./paths.ts";

export interface DaemonSocketProbeResult {
	reachable: boolean;
	version?: string;
	buildNumber?: number;
	activeRuns?: number;
	error?: string;
}

export interface DaemonIdleConfirmation {
	running: boolean;
	confirmedIdle: boolean;
	activeRuns?: number;
	pid?: number;
	version?: string;
	buildNumber?: number;
	reason: "not_running" | "confirmed_idle" | "active_runs" | "unconfirmed_idle";
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function safeIntAtLeast(value: unknown, min: number): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= min ? value : undefined;
}

function reachableWelcomeResult(welcome: {
	version?: string;
	buildNumber?: number;
	activeRuns?: number;
}): DaemonSocketProbeResult {
	return {
		reachable: true,
		...(welcome.version ? { version: welcome.version } : {}),
		...(welcome.buildNumber !== undefined ? { buildNumber: welcome.buildNumber } : {}),
		...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}),
	};
}

/**
 * Connects to `socketPath`, sends a local client `hello`, and reads `welcome` (including live
 * `version`, `buildNumber`, and `activeRuns`).
 */
export function probeDaemonOverSocket(
	socketPath: string,
	options: { timeoutMs?: number; clientVersion?: string } = {},
): Promise<DaemonSocketProbeResult> {
	const timeoutMs = options.timeoutMs ?? 2_000;
	const clientVersion = options.clientVersion ?? "probe";

	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve({ reachable: false, error: "socket_not_found" });
			return;
		}

		let settled = false;
		let buffer = "";

		const socket = connect(socketPath);
		const finish = (result: DaemonSocketProbeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};

		const timer = setTimeout(() => {
			finish({ reachable: false, error: "timeout" });
		}, timeoutMs);
		timer.unref();

		socket.setEncoding("utf8");
		socket.once("error", (err) => finish({ reachable: false, error: err.message }));
		socket.once("close", () => {
			finish({ reachable: false, error: "closed_before_welcome" });
		});
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: clientVersion, protocolVersion: PROTOCOL_VERSION })}\n`);
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let msg: Record<string, unknown>;
				try {
					msg = JSON.parse(line) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (msg.type === "welcome") {
					const buildNumber = safeIntAtLeast(msg.buildNumber, 1);
					const activeRuns = safeIntAtLeast(msg.activeRuns, 0);
					finish(
						reachableWelcomeResult({
							...(typeof msg.version === "string" ? { version: msg.version } : {}),
							...(buildNumber !== undefined ? { buildNumber } : {}),
							...(activeRuns !== undefined ? { activeRuns } : {}),
						}),
					);
					return;
				}
			}
		});
	});
}

function readPidFile(
	pidPath: string,
	exists: (path: string) => boolean,
	readFile: (path: string, encoding: BufferEncoding) => string,
): number | undefined {
	if (!exists(pidPath)) return undefined;
	try {
		return safeIntAtLeast(Number.parseInt(String(readFile(pidPath, "utf8")).trim(), 10), 1);
	} catch {
		return undefined;
	}
}

function readStateFile(
	statePath: string,
	exists: (path: string) => boolean,
	readFile: (path: string, encoding: BufferEncoding) => string,
): { pid?: number; version?: string; buildNumber?: number; activeRuns?: number } | undefined {
	if (!exists(statePath)) return undefined;
	try {
		const raw = JSON.parse(String(readFile(statePath, "utf8"))) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const pid = safeIntAtLeast(raw.pid, 1);
		const version = typeof raw.version === "string" ? raw.version : undefined;
		const buildNumber = safeIntAtLeast(raw.buildNumber, 1);
		const activeRuns = safeIntAtLeast(raw.activeRuns, 0);
		return {
			...(pid !== undefined ? { pid } : {}),
			...(version !== undefined ? { version } : {}),
			...(buildNumber !== undefined ? { buildNumber } : {}),
			...(activeRuns !== undefined ? { activeRuns } : {}),
		};
	} catch {
		return undefined;
	}
}

export interface ConfirmDaemonIdleOptions {
	timeoutMs?: number;
	clientVersion?: string;
	running?: boolean;
	isPidAlive?: (pid: number) => boolean;
	knownRunningPid?: number;
	exists?: (path: string) => boolean;
	readFile?: (path: string, encoding: BufferEncoding) => string;
	probeSocket?: (socketPath: string, options?: { timeoutMs?: number; clientVersion?: string }) => Promise<DaemonSocketProbeResult>;
}

/**
 * Confirms whether a local `pika-node` daemon is idle and safe to restart automatically.
 * Fails closed (`confirmedIdle: false, reason: "unconfirmed_idle"`) whenever the daemon is alive
 * but its active run count cannot be confirmed.
 */
export async function confirmDaemonIdle(
	p: Pick<Paths, "socket" | "pid" | "state">,
	options: ConfirmDaemonIdleOptions = {},
): Promise<DaemonIdleConfirmation> {
	const checkPidAlive = options.isPidAlive ?? isPidAlive;
	const probeSocket = options.probeSocket ?? probeDaemonOverSocket;
	const exists = options.exists ?? existsSync;
	const readFile = options.readFile ?? ((path: string, encoding: BufferEncoding) => readFileSync(path, encoding));
	const state = readStateFile(p.state, exists, readFile);
	const pidFromFile = readPidFile(p.pid, exists, readFile);
	const livePid =
		options.knownRunningPid !== undefined && checkPidAlive(options.knownRunningPid)
			? options.knownRunningPid
			: pidFromFile !== undefined && checkPidAlive(pidFromFile)
				? pidFromFile
				: state?.pid !== undefined && checkPidAlive(state.pid)
					? state.pid
					: undefined;
	const isRunning = options.running ?? livePid !== undefined;

	const sock = await probeSocket(p.socket, {
		timeoutMs: options.timeoutMs ?? 2_000,
		...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
	});
	if (sock.reachable) {
		const activeRuns = safeIntAtLeast(sock.activeRuns, 0);
		if (activeRuns === undefined) {
			return {
				running: true,
				confirmedIdle: false,
				...(livePid !== undefined ? { pid: livePid } : {}),
				...(sock.version ? { version: sock.version } : {}),
				...(sock.buildNumber !== undefined ? { buildNumber: sock.buildNumber } : {}),
				reason: "unconfirmed_idle",
			};
		}
		return {
			running: true,
			confirmedIdle: activeRuns === 0,
			activeRuns,
			...(livePid !== undefined ? { pid: livePid } : {}),
			...(sock.version ? { version: sock.version } : {}),
			...(sock.buildNumber !== undefined ? { buildNumber: sock.buildNumber } : {}),
			reason: activeRuns === 0 ? "confirmed_idle" : "active_runs",
		};
	}

	if (!isRunning) {
		return {
			running: false,
			confirmedIdle: true,
			activeRuns: 0,
			reason: "not_running",
		};
	}

	// Daemon process is alive, but socket was unreachable. Only trust state.json if its PID is live,
	// matches `livePid` when known, and explicitly records a numeric `activeRuns` field; otherwise fail closed.
	if (
		state &&
		state.pid !== undefined &&
		checkPidAlive(state.pid) &&
		(livePid === undefined || state.pid === livePid) &&
		state.activeRuns !== undefined
	) {
		return {
			running: true,
			confirmedIdle: state.activeRuns === 0,
			activeRuns: state.activeRuns,
			pid: state.pid,
			...(state.version ? { version: state.version } : {}),
			...(state.buildNumber !== undefined ? { buildNumber: state.buildNumber } : {}),
			reason: state.activeRuns === 0 ? "confirmed_idle" : "active_runs",
		};
	}

	return {
		running: true,
		confirmedIdle: false,
		...(livePid !== undefined ? { pid: livePid } : {}),
		...(state?.version ? { version: state.version } : {}),
		...(state?.buildNumber !== undefined ? { buildNumber: state.buildNumber } : {}),
		reason: "unconfirmed_idle",
	};
}
