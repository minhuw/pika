/**
 * Live local-socket and fail-closed state probe for `pika-node` daemons.
 *
 * Used by CLI `upgrade`, `upgrade-supervisor.mjs`, Desktop `localNode.ts`, and macOS `install-mac.mjs`
 * (mirrored in zero-dep `.mjs` scripts) to:
 * 1. Read exact live `{ version, buildNumber, activeRuns }` directly from `daemon.sock` (`hello` -> `welcome`).
 * 2. Fall back to `agent.list` over `daemon.sock` when probing an older daemon whose `welcome` lacks `activeRuns`.
 * 3. Fail closed when a daemon process is alive but idle status cannot be confirmed (e.g., an older daemon whose
 *    `run/state.json` lacks `activeRuns` and whose socket cannot be queried).
 */
import { existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { PROTOCOL_VERSION } from "@pika/protocol/protocol";
import type { Paths } from "./paths.ts";

const ACTIVE_RUN_STATES = new Set(["running", "waiting_input", "waiting_approval", "queued"]);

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

function defaultIsPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Connects to `socketPath`, sends a local client `hello`, reads `welcome` (including live `version`,
 * `buildNumber`, and `activeRuns` on current daemons), and optionally queries `agent.list` on older
 * daemons whose `welcome` does not include `activeRuns`.
 */
export function probeDaemonOverSocket(
	socketPath: string,
	options: { timeoutMs?: number; queryActiveRuns?: boolean } = {},
): Promise<DaemonSocketProbeResult> {
	const timeoutMs = options.timeoutMs ?? 2_000;
	const queryActiveRuns = options.queryActiveRuns ?? true;

	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve({ reachable: false, error: "socket_not_found" });
			return;
		}

		let settled = false;
		let buffer = "";
		let welcome: { version?: string; buildNumber?: number; activeRuns?: number } | undefined;
		let waitingForAgents = false;
		const reqId = `probe_${process.pid}_${Date.now()}`;

		const socket = connect(socketPath);
		const finish = (result: DaemonSocketProbeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};

		const timer = setTimeout(() => {
			if (welcome) {
				finish({
					reachable: true,
					...(welcome.version ? { version: welcome.version } : {}),
					...(welcome.buildNumber !== undefined ? { buildNumber: welcome.buildNumber } : {}),
					...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}),
				});
			} else {
				finish({ reachable: false, error: "timeout" });
			}
		}, timeoutMs);
		timer.unref();

		socket.setEncoding("utf8");
		socket.once("error", (err) => {
			finish({ reachable: false, error: err.message });
		});
		socket.once("close", () => {
			if (welcome) {
				finish({
					reachable: true,
					...(welcome.version ? { version: welcome.version } : {}),
					...(welcome.buildNumber !== undefined ? { buildNumber: welcome.buildNumber } : {}),
					...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}),
				});
			} else {
				finish({ reachable: false, error: "closed_before_welcome" });
			}
		});
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "probe", protocolVersion: PROTOCOL_VERSION })}\n`);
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
				if (msg.type === "welcome" && !welcome) {
					welcome = {
						...(typeof msg.version === "string" ? { version: msg.version } : {}),
						...(typeof msg.buildNumber === "number" && Number.isSafeInteger(msg.buildNumber) && msg.buildNumber >= 1
							? { buildNumber: msg.buildNumber }
							: {}),
						...(typeof msg.activeRuns === "number" && Number.isSafeInteger(msg.activeRuns) && msg.activeRuns >= 0
							? { activeRuns: msg.activeRuns }
							: {}),
					};
					if (!queryActiveRuns || welcome.activeRuns !== undefined) {
						finish({
							reachable: true,
							...(welcome.version ? { version: welcome.version } : {}),
							...(welcome.buildNumber !== undefined ? { buildNumber: welcome.buildNumber } : {}),
							...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}),
						});
						return;
					}
					waitingForAgents = true;
					socket.write(`${JSON.stringify({ type: "agent.list", id: reqId })}\n`);
					continue;
				}
				if (waitingForAgents && msg.type === "reply" && msg.id === reqId) {
					const result = msg.result as { agents?: Array<{ runState?: unknown }> } | undefined;
					let activeRuns: number | undefined;
					if (result && Array.isArray(result.agents)) {
						activeRuns = result.agents.filter(
							(agent) => typeof agent?.runState === "string" && ACTIVE_RUN_STATES.has(agent.runState),
						).length;
					}
					finish({
						reachable: true,
						...(welcome?.version ? { version: welcome.version } : {}),
						...(welcome?.buildNumber !== undefined ? { buildNumber: welcome.buildNumber } : {}),
						...(activeRuns !== undefined ? { activeRuns } : {}),
					});
					return;
				}
			}
		});
	});
}

function readPidFile(pidPath: string): number | undefined {
	if (!existsSync(pidPath)) return undefined;
	try {
		const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

function readStateFile(statePath: string): { pid?: number; version?: string; buildNumber?: number; activeRuns?: number } | undefined {
	if (!existsSync(statePath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const pid = typeof raw.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined;
		const version = typeof raw.version === "string" ? raw.version : undefined;
		const buildNumber =
			typeof raw.buildNumber === "number" && Number.isSafeInteger(raw.buildNumber) && raw.buildNumber >= 1
				? raw.buildNumber
				: undefined;
		const activeRuns =
			typeof raw.activeRuns === "number" && Number.isSafeInteger(raw.activeRuns) && raw.activeRuns >= 0
				? raw.activeRuns
				: undefined;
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

/**
 * Confirms whether a local `pika-node` daemon is idle and safe to restart automatically.
 * Fails closed (`confirmedIdle: false, reason: "unconfirmed_idle"`) whenever the daemon is alive
 * but its active run count cannot be confirmed (for example, an older daemon lacking `activeRuns`).
 */
export async function confirmDaemonIdle(
	p: Pick<Paths, "socket" | "pid" | "state">,
	options: {
		timeoutMs?: number;
		isPidAlive?: (pid: number) => boolean;
		knownRunningPid?: number;
		probeSocket?: typeof probeDaemonOverSocket;
	} = {},
): Promise<DaemonIdleConfirmation> {
	const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
	const probeSocket = options.probeSocket ?? probeDaemonOverSocket;
	const state = readStateFile(p.state);
	const pidFromFile = readPidFile(p.pid);
	const livePid =
		options.knownRunningPid !== undefined && isPidAlive(options.knownRunningPid)
			? options.knownRunningPid
			: pidFromFile !== undefined && isPidAlive(pidFromFile)
				? pidFromFile
				: state?.pid !== undefined && isPidAlive(state.pid)
					? state.pid
					: undefined;

	const sock = await probeSocket(p.socket, { timeoutMs: options.timeoutMs ?? 2_000, queryActiveRuns: true });
	if (sock.reachable) {
		if (sock.activeRuns === undefined) {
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
			confirmedIdle: sock.activeRuns === 0,
			activeRuns: sock.activeRuns,
			...(livePid !== undefined ? { pid: livePid } : {}),
			...(sock.version ? { version: sock.version } : {}),
			...(sock.buildNumber !== undefined ? { buildNumber: sock.buildNumber } : {}),
			reason: sock.activeRuns === 0 ? "confirmed_idle" : "active_runs",
		};
	}

	if (livePid === undefined) {
		return {
			running: false,
			confirmedIdle: true,
			activeRuns: 0,
			reason: "not_running",
		};
	}

	// Daemon process is alive, but socket was unreachable. Only trust state.json if its PID matches and
	// it explicitly records a numeric `activeRuns` field; otherwise fail closed.
	if (state && state.pid === livePid && state.activeRuns !== undefined) {
		return {
			running: true,
			confirmedIdle: state.activeRuns === 0,
			activeRuns: state.activeRuns,
			pid: livePid,
			...(state.version ? { version: state.version } : {}),
			...(state.buildNumber !== undefined ? { buildNumber: state.buildNumber } : {}),
			reason: state.activeRuns === 0 ? "confirmed_idle" : "active_runs",
		};
	}

	return {
		running: true,
		confirmedIdle: false,
		pid: livePid,
		...(state?.version ? { version: state.version } : {}),
		...(state?.buildNumber !== undefined ? { buildNumber: state.buildNumber } : {}),
		reason: "unconfirmed_idle",
	};
}
