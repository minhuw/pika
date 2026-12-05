#!/usr/bin/env node
/**
 * Independent, zero-dependency upgrade activation & rollback supervisor for `pika-node`
 * (`COMPATIBILITY.md` §1.5).
 *
 * Uses ONLY Node.js built-ins so it can execute outside the target runtime even if the
 * candidate release is missing dependencies or crashes on import.
 *
 * Lifecycle:
 * 1. Stops the previous daemon (if running) after optional RPC flush delay.
 * 2. Atomically points `runtime/current` -> `targetDir` (recording `runtime/previous` & `pending-upgrade.json`).
 * 3. Starts the candidate daemon from `targetDir` (or lets an external OS supervisor pointing at
 *    `runtime/current` respawn it).
 * 4. Probes `run/daemon.sock` (`hello` -> `welcome`) until readiness, early child exit, or timeout.
 * 5. Commits `config.buildNumber` and removes `pending-upgrade.json` ONLY when `welcome.version`
 *    and `welcome.buildNumber` match the signed manifest EXACTLY.
 * 6. On exit, timeout, or version/buildNumber mismatch: restores `runtime/current` FIRST,
 *    terminates the failed candidate, deletes `pending-upgrade.json`, and restarts the previous
 *    daemon so the node never bricks.
 */
import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_RESTORE_TIMEOUT_MS = 10_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isPidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function readPidFile(pidPath) {
	if (!existsSync(pidPath)) return undefined;
	try {
		const pid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

function readSymlinkSafe(linkPath) {
	try {
		return readlinkSync(linkPath);
	} catch {
		return undefined;
	}
}

function atomicSymlink(target, linkPath) {
	mkdirSync(dirname(linkPath), { recursive: true, mode: 0o700 });
	const tmp = `${linkPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
	symlinkSync(target, tmp);
	renameSync(tmp, linkPath);
}

function writeAtomic(filePath, content, mode = 0o600) {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
	writeFileSync(tmp, content, { mode });
	try {
		chmodSync(tmp, mode);
	} catch {
		// Best effort on non-POSIX filesystems.
	}
	renameSync(tmp, filePath);
}

export function resolveRunnableEntry(rootDir) {
	if (!rootDir) return null;
	const candidates = [
		{ entry: join(rootDir, "packages", "pika-node", "src", "cli.ts"), needsNode: true },
		{ entry: join(rootDir, "src", "cli.ts"), needsNode: true },
		{ entry: join(rootDir, "packages", "pika-node", "bin", "pika-node"), needsNode: false },
		{ entry: join(rootDir, "bin", "pika-node"), needsNode: false },
	];
	for (const c of candidates) {
		if (existsSync(c.entry)) return c;
	}
	return null;
}

export function probeDaemonSocketWelcome(socketPath, timeoutMs = 1_500) {
	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve({ reachable: false, error: "socket_not_found" });
			return;
		}
		let settled = false;
		let buffer = "";
		const socket = connect(socketPath);
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => finish({ reachable: false, error: "timeout" }), timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", (err) => finish({ reachable: false, error: err.message }));
		socket.once("close", () => finish({ reachable: false, error: "closed_before_welcome" }));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "supervisor", protocolVersion: 1 })}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const nl = buffer.indexOf("\n");
				if (nl < 0) break;
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg && msg.type === "welcome") {
					finish({
						reachable: true,
						version: typeof msg.version === "string" ? msg.version : undefined,
						buildNumber:
							typeof msg.buildNumber === "number" && Number.isSafeInteger(msg.buildNumber)
								? msg.buildNumber
								: undefined,
						activeRuns:
							typeof msg.activeRuns === "number" && Number.isSafeInteger(msg.activeRuns)
								? msg.activeRuns
								: undefined,
					});
					return;
				}
			}
		});
	});
}

async function stopPidGracefully(pid, socketPath, timeoutMs = DEFAULT_STOP_TIMEOUT_MS, allowForceKill = false) {
	if (!pid || !isPidAlive(pid)) return true;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return !isPidAlive(pid);
	}
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) {
			// Give socket unlink a brief moment to settle.
			await sleep(50);
			return true;
		}
		await sleep(100);
	}
	if (allowForceKill && isPidAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Ignore.
		}
		const killDeadline = Date.now() + 2_000;
		while (Date.now() < killDeadline) {
			if (!isPidAlive(pid)) return true;
			await sleep(50);
		}
	}
	return !isPidAlive(pid) && !(await probeDaemonSocketWelcome(socketPath, 300)).reachable;
}

function spawnDaemonEntry(entrySpec, home, daemonLog, nodeExecPath = process.execPath) {
	mkdirSync(dirname(daemonLog), { recursive: true, mode: 0o700 });
	const logFd = openSync(daemonLog, "a", 0o600);
	const cmd = entrySpec.needsNode ? nodeExecPath : entrySpec.entry;
	const args = entrySpec.needsNode ? [entrySpec.entry, "run"] : ["run"];
	const child = spawn(cmd, args, {
		detached: true,
		stdio: ["ignore", logFd, logFd],
		env: { ...process.env, PIKA_NODE_HOME: home },
		cwd: "/",
	});
	return child;
}

function commitConfigBuildNumber(configPath, buildNumber) {
	let raw = { version: 1 };
	if (existsSync(configPath)) {
		const parsed = JSON.parse(readFileSync(configPath, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			raw = parsed;
		}
	}
	raw.buildNumber = buildNumber;
	writeAtomic(configPath, `${JSON.stringify(raw, null, 2)}\n`, 0o600);
}

function writeUpgradeResult(resultPath, payload) {
	try {
		writeAtomic(resultPath, `${JSON.stringify({ ...payload, at: Date.now() }, null, 2)}\n`, 0o600);
	} catch {
		// Best effort.
	}
}

function restoreSymlink(runtimeLink, previousTarget, pendingUpgradePath) {
	try {
		if (previousTarget) {
			atomicSymlink(previousTarget, runtimeLink);
		} else {
			rmSync(runtimeLink, { force: true });
		}
	} catch {
		// Best effort.
	}
	try {
		rmSync(pendingUpgradePath, { force: true });
	} catch {
		// Best effort.
	}
}

/**
 * Independently activates a staged `pika-node` release, verifies exact `version` and `buildNumber`
 * over `run/daemon.sock`, commits `config.buildNumber` on exact match, or rolls back `runtime/current`
 * and restarts the previous daemon on failure, early exit, timeout, or version/build mismatch.
 */
export async function runSupervisedActivation(options) {
	const home = options.home;
	const targetDir = options.targetDir;
	const targetVersion = options.targetVersion;
	const targetBuildNumber = options.targetBuildNumber;
	const runDir = join(home, "run");
	const socketPath = join(runDir, "daemon.sock");
	const pidPath = join(runDir, "daemon.pid");
	const configPath = join(home, "config.json");
	const daemonLog = join(home, "daemon.log");
	const pendingUpgradePath = join(runDir, "pending-upgrade.json");
	const upgradeResultPath = join(runDir, "upgrade-result.json");
	const runtimeLink = join(home, "runtime", "current");
	const previousRuntimeLink = join(home, "runtime", "previous");
	const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
	const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
	const restoreTimeoutMs = options.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS;
	const nodeExecPath = options.nodeExecPath ?? process.execPath;
	const log = options.log ?? ((line) => process.stderr.write(`${new Date().toISOString()} [upgrade-supervisor] ${line}\n`));

	if (options.delayMs && options.delayMs > 0) {
		await sleep(options.delayMs);
	}

	const targetEntry = resolveRunnableEntry(targetDir);
	if (!targetEntry) {
		throw new Error(`target release directory ${targetDir} has no runnable pika-node entry point`);
	}

	const currentLinkBefore = readSymlinkSafe(runtimeLink);
	const previousTarget = options.previousDir ?? (currentLinkBefore && currentLinkBefore !== targetDir ? currentLinkBefore : undefined);
	const previousEntry = options.previousEntry
		? { entry: options.previousEntry, needsNode: /\.(ts|mjs|cjs|js)$/i.test(options.previousEntry) }
		: resolveRunnableEntry(previousTarget);

	const initialPid = options.previousPid ?? readPidFile(pidPath);
	const initialProbe = await probeDaemonSocketWelcome(socketPath, 1_000);
	const wasRunning = Boolean((initialPid && isPidAlive(initialPid)) || initialProbe.reachable);

	// 1. Stop previous daemon cleanly before switching if it was running.
	if (initialPid && isPidAlive(initialPid)) {
		log(`stopping previous daemon pid ${initialPid}`);
		const stopped = await stopPidGracefully(initialPid, socketPath, stopTimeoutMs, false);
		if (!stopped) {
			const msg = `previous daemon pid ${initialPid} did not stop within ${stopTimeoutMs}ms; aborting activation without switching runtime`;
			writeUpgradeResult(upgradeResultPath, {
				status: "aborted",
				reason: msg,
				targetVersion,
				targetBuildNumber,
			});
			throw new Error(msg);
		}
	}

	// 2. Snapshot previous link, write pending marker, and atomically switch runtime/current -> targetDir.
	if (previousTarget && previousTarget !== targetDir) {
		atomicSymlink(previousTarget, previousRuntimeLink);
	}
	const pending = {
		targetVersion,
		targetBuildNumber,
		previousVersion: options.previousVersion ?? initialProbe.version ?? "",
		previousBuildNumber: options.previousBuildNumber ?? initialProbe.buildNumber ?? 0,
		releaseDir: targetDir,
		...(previousTarget && previousTarget !== targetDir ? { previousReleaseDir: previousTarget } : {}),
		stagedAt: Date.now(),
	};
	writeAtomic(pendingUpgradePath, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
	atomicSymlink(targetDir, runtimeLink);

	// 3. Start candidate daemon (unless an OS supervisor already respawned one on runtime/current).
	let candidateChild = null;
	let candidateExited = null;
	let candidateSpawnError = null;
	const existingAfterStop = await probeDaemonSocketWelcome(socketPath, 300);
	if (!existingAfterStop.reachable) {
		log(`starting candidate daemon v${targetVersion} (build ${targetBuildNumber}) from ${targetEntry.entry}`);
		try {
			candidateChild = spawnDaemonEntry(targetEntry, home, daemonLog, nodeExecPath);
			candidateChild.once("exit", (code, signal) => {
				candidateExited = { code, signal };
			});
			candidateChild.once("error", (err) => {
				candidateSpawnError = err;
			});
		} catch (error) {
			candidateSpawnError = error;
		}
	}

	// 4. Wait for live daemon.sock `welcome` matching exact targetVersion & targetBuildNumber.
	let failureReason = null;
	let verifiedWelcome = null;
	const deadline = Date.now() + readyTimeoutMs;
	while (Date.now() < deadline) {
		if (candidateSpawnError) {
			failureReason = `candidate spawn failed: ${candidateSpawnError instanceof Error ? candidateSpawnError.message : String(candidateSpawnError)}`;
			break;
		}
		const probe = await probeDaemonSocketWelcome(socketPath, 500);
		if (probe.reachable) {
			if (probe.version === targetVersion && probe.buildNumber === targetBuildNumber) {
				verifiedWelcome = probe;
				break;
			}
			failureReason = `candidate daemon reported v${probe.version ?? "?"} build ${probe.buildNumber ?? "?"} (expected exact v${targetVersion} build ${targetBuildNumber})`;
			break;
		}
		if (candidateExited) {
			failureReason = `candidate daemon exited before socket readiness (code=${candidateExited.code}, signal=${candidateExited.signal})`;
			break;
		}
		await sleep(100);
	}
	if (!verifiedWelcome && !failureReason) {
		failureReason = `candidate daemon did not answer on ${socketPath} within ${readyTimeoutMs}ms`;
	}

	// 5. Exact match -> commit config.buildNumber & remove pending-upgrade.json!
	if (verifiedWelcome) {
		commitConfigBuildNumber(configPath, targetBuildNumber);
		try {
			rmSync(pendingUpgradePath, { force: true });
		} catch {
			// Best effort.
		}
		writeUpgradeResult(upgradeResultPath, {
			status: "committed",
			version: verifiedWelcome.version,
			buildNumber: verifiedWelcome.buildNumber,
			releaseDir: targetDir,
		});
		if (!wasRunning && options.stopIfPreviouslyStopped) {
			const newPid = readPidFile(pidPath) ?? candidateChild?.pid;
			if (newPid) {
				await stopPidGracefully(newPid, socketPath, stopTimeoutMs, true);
			}
		} else if (candidateChild) {
			candidateChild.unref();
		}
		log(`committed upgrade to v${verifiedWelcome.version} (build ${verifiedWelcome.buildNumber})`);
		return {
			status: "committed",
			version: verifiedWelcome.version,
			buildNumber: verifiedWelcome.buildNumber,
		};
	}

	// 6. Failure -> restore runtime/current FIRST, terminate failed candidate, and restart previous daemon!
	log(`activation failed (${failureReason}); rolling back runtime/current`);
	restoreSymlink(runtimeLink, previousTarget, pendingUpgradePath);

	const failedPid = candidateChild?.pid ?? readPidFile(pidPath);
	if (failedPid && failedPid !== initialPid && isPidAlive(failedPid)) {
		await stopPidGracefully(failedPid, socketPath, 3_000, true);
	}

	let restoredPrevious = false;
	if (wasRunning && previousEntry && existsSync(previousEntry.entry)) {
		log(`restarting previous daemon from ${previousEntry.entry}`);
		const prevChild = spawnDaemonEntry(previousEntry, home, daemonLog, nodeExecPath);
		const restoreDeadline = Date.now() + restoreTimeoutMs;
		let prevExited = null;
		prevChild.once("exit", (code, signal) => {
			prevExited = { code, signal };
		});
		while (Date.now() < restoreDeadline) {
			const probe = await probeDaemonSocketWelcome(socketPath, 500);
			if (probe.reachable) {
				restoredPrevious = true;
				break;
			}
			if (prevExited) break;
			await sleep(100);
		}
		if (restoredPrevious) {
			prevChild.unref();
			log("previous daemon restored and answering on socket");
		} else {
			log("warning: previous daemon did not answer on socket within restore timeout");
		}
	}

	writeUpgradeResult(upgradeResultPath, {
		status: "rolled_back",
		reason: failureReason,
		targetVersion,
		targetBuildNumber,
		restoredPrevious,
	});
	throw new Error(`upgrade activation failed (${failureReason}); rolled back runtime/current${restoredPrevious ? " and restored previous daemon" : ""}`);
}

function parseCliArgs(argv) {
	const opts = {};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => {
			if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
			i += 1;
			return argv[i];
		};
		switch (arg) {
			case "--home":
				opts.home = next();
				break;
			case "--target-dir":
				opts.targetDir = next();
				break;
			case "--target-version":
				opts.targetVersion = next();
				break;
			case "--target-build":
				opts.targetBuildNumber = Number.parseInt(next(), 10);
				break;
			case "--previous-dir":
				opts.previousDir = next();
				break;
			case "--previous-entry":
				opts.previousEntry = next();
				break;
			case "--previous-pid":
				opts.previousPid = Number.parseInt(next(), 10);
				break;
			case "--previous-version":
				opts.previousVersion = next();
				break;
			case "--previous-build":
				opts.previousBuildNumber = Number.parseInt(next(), 10);
				break;
			case "--delay-ms":
				opts.delayMs = Number.parseInt(next(), 10);
				break;
			case "--ready-timeout-ms":
				opts.readyTimeoutMs = Number.parseInt(next(), 10);
				break;
			case "--stop-timeout-ms":
				opts.stopTimeoutMs = Number.parseInt(next(), 10);
				break;
			case "--stop-if-previously-stopped":
				opts.stopIfPreviouslyStopped = true;
				break;
			default:
				throw new Error(`unknown supervisor argument: ${arg}`);
		}
	}
	if (!opts.home || !opts.targetDir || !opts.targetVersion || !Number.isSafeInteger(opts.targetBuildNumber)) {
		throw new Error("usage: upgrade-supervisor.mjs --home <dir> --target-dir <dir> --target-version <v> --target-build <n>");
	}
	return opts;
}

const isEntrypoint =
	process.argv[1] !== undefined &&
	(() => {
		try {
			return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
		} catch {
			return false;
		}
	})();

if (isEntrypoint) {
	runSupervisedActivation(parseCliArgs(process.argv.slice(2))).catch((err) => {
		process.stderr.write(`pika-node upgrade-supervisor: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exit(1);
	});
}
