#!/usr/bin/env node
/**
 * Independent, zero-dependency upgrade activation & rollback supervisor for `pika-node`
 * (`COMPATIBILITY.md` §1.5).
 *
 * Uses ONLY Node.js built-ins so it can execute outside the target runtime even if the
 * candidate release is missing dependencies or crashes on import.
 *
 * Lifecycle:
 * 1. Atomically flips `runtime/current` -> `targetDir` FIRST (recording `runtime/previous` &
 *    `run/pending-upgrade.json`) so `launchd` (`KeepAlive`) / `systemd` (`Restart=always`) never
 *    race-respawn the old version during shutdown.
 * 2. If an active OS service (`launchd` / `systemd`) manages this exact `PIKA_NODE_HOME`, updates
 *    its entrypoint to the stable `runtime/current` symlink (backing up the original file) and
 *    reloads/restarts the service; otherwise stops the old PID and spawns the candidate directly
 *    with `PIKA_UPGRADE_SUPERVISED=1` (preventing premature boot-time commit races).
 * 3. Probes `run/daemon.sock` (`hello` -> `welcome`) until readiness, early child exit, or timeout.
 * 4. Commits `config.buildNumber` and removes `pending-upgrade.json` ONLY when `welcome.version`
 *    and `welcome.buildNumber` match the signed manifest EXACTLY.
 * 5. On exit, timeout, or version/buildNumber mismatch: restores `runtime/current` AND any modified
 *    OS service config FIRST, stops the failed candidate, clears `pending-upgrade.json`, and
 *    restarts/reloads the previous daemon so the node never bricks.
 */
import { execFileSync, spawn } from "node:child_process";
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
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_STOP_TIMEOUT_MS = 10_000;
const DEFAULT_READY_TIMEOUT_MS = 15_000;
const DEFAULT_RESTORE_TIMEOUT_MS = 10_000;
const LAUNCHD_LABEL = "com.pika.node";
const SYSTEMD_UNIT_NAME = "pika-node.service";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defaultExec(cmd, args) {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		return undefined;
	}
}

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

function escapeXml(value) {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function unescapeXml(value) {
	return value.replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
}

function quoteSystemdArg(arg) {
	if (/^[A-Za-z0-9_./:@+-]+$/.test(arg)) return arg;
	return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function rewriteLaunchdPlistEntry(rawPlist, stableEntryPath, nodeExecPath) {
	// Match existing cli.ts or bin/pika-node entry in ProgramArguments and point it to `runtime/current/...`.
	const cliRe = /<string>([^<]*?(?:\/src\/cli\.ts|\/bin\/pika-node))<\/string>/;
	const match = cliRe.exec(rawPlist);
	if (!match) return rawPlist;
	const currentPath = unescapeXml(match[1]);
	if (currentPath === stableEntryPath) return rawPlist;
	// If original ran `bin/pika-node` directly without nodeExecPath and new entry is `.ts`, prepend nodeExecPath.
	if (currentPath.endsWith("/bin/pika-node") && stableEntryPath.endsWith(".ts") && !rawPlist.includes(`>${escapeXml(nodeExecPath)}<`)) {
		return rawPlist.replace(
			cliRe,
			`<string>${escapeXml(nodeExecPath)}</string>\n\t\t<string>${escapeXml(stableEntryPath)}</string>`,
		);
	}
	return rawPlist.replace(cliRe, `<string>${escapeXml(stableEntryPath)}</string>`);
}

function rewriteSystemdUnitEntry(rawUnit, stableEntryPath, nodeExecPath) {
	const execRe = /^ExecStart=(.+)$/m;
	const match = execRe.exec(rawUnit);
	if (!match) return rawUnit;
	const existing = match[1].trim();
	if (existing.includes(stableEntryPath)) return rawUnit;
	const nextExec = stableEntryPath.endsWith(".ts")
		? `${quoteSystemdArg(nodeExecPath)} ${quoteSystemdArg(stableEntryPath)} run`
		: `${quoteSystemdArg(stableEntryPath)} run`;
	return rawUnit.replace(execRe, `ExecStart=${nextExec}`);
}

/**
 * Detects an active user-level OS service (`launchd` on macOS, `systemd --user` on Linux)
 * managing THIS exact `PIKA_NODE_HOME` so upgrades never fight `KeepAlive` / `Restart=always`.
 */
function detectManagedOsService({
	home,
	platform,
	homeDir,
	uid,
	execFn,
	stableEntryPath,
	nodeExecPath,
	serviceConfigPath,
	disableServiceIntegration,
}) {
	if (disableServiceIntegration) return null;

	if (platform === "darwin" && uid !== undefined) {
		const plistPath = serviceConfigPath ?? join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		if (!existsSync(plistPath)) return null;
		let originalContent;
		try {
			originalContent = readFileSync(plistPath, "utf8");
		} catch {
			return null;
		}
		const homeTagRe = /<key>PIKA_NODE_HOME<\/key>\s*<string>([^<]+)<\/string>/;
		const homeMatch = homeTagRe.exec(originalContent);
		if (!homeMatch?.[1] || unescapeXml(homeMatch[1].trim()) !== home) return null;

		const serviceTarget = `gui/${uid}/${LAUNCHD_LABEL}`;
		const printOut = execFn("launchctl", ["print", serviceTarget]);
		if (printOut === undefined) return null;

		const updatedContent = rewriteLaunchdPlistEntry(originalContent, stableEntryPath, nodeExecPath);
		return {
			platform: "darwin",
			configPath: plistPath,
			serviceTarget,
			uid,
			originalContent,
			updatedContent,
			needsConfigUpdate: updatedContent !== originalContent,
		};
	}

	if (platform === "linux") {
		const unitPath = serviceConfigPath ?? join(homeDir, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
		if (!existsSync(unitPath)) return null;
		let originalContent;
		try {
			originalContent = readFileSync(unitPath, "utf8");
		} catch {
			return null;
		}
		const envMatch = /^Environment=(?:"PIKA_NODE_HOME=([^"]+)"|PIKA_NODE_HOME=(.+))$/m.exec(originalContent);
		const configuredHome = (envMatch?.[1] ?? envMatch?.[2] ?? "").replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
		if (configuredHome !== home) return null;

		const activeOut = execFn("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]);
		if (typeof activeOut !== "string" || activeOut.trim() !== "active") return null;

		const updatedContent = rewriteSystemdUnitEntry(originalContent, stableEntryPath, nodeExecPath);
		return {
			platform: "linux",
			configPath: unitPath,
			originalContent,
			updatedContent,
			needsConfigUpdate: updatedContent !== originalContent,
		};
	}

	return null;
}

function reloadManagedOsService(service, execFn, contentToWrite, { fullReload = false } = {}) {
	if (contentToWrite !== undefined) {
		writeAtomic(service.configPath, contentToWrite, 0o644);
	}
	if (service.platform === "darwin") {
		if (fullReload) {
			execFn("launchctl", ["bootout", service.serviceTarget]);
			execFn("launchctl", ["bootstrap", `gui/${service.uid}`, service.configPath]);
		}
		execFn("launchctl", ["kickstart", "-k", service.serviceTarget]);
		return;
	}
	if (service.platform === "linux") {
		if (fullReload) {
			execFn("systemctl", ["--user", "daemon-reload"]);
		}
		execFn("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
	}
}

async function waitForPidExit(pid, timeoutMs) {
	if (!pid || !isPidAlive(pid)) return true;
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!isPidAlive(pid)) {
			await sleep(50);
			return true;
		}
		await sleep(100);
	}
	return !isPidAlive(pid);
}

async function stopPidGracefully(pid, socketPath, timeoutMs = DEFAULT_STOP_TIMEOUT_MS, allowForceKill = false) {
	if (!pid || !isPidAlive(pid)) return true;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		return !isPidAlive(pid);
	}
	if (await waitForPidExit(pid, timeoutMs)) return true;
	if (allowForceKill && isPidAlive(pid)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Ignore.
		}
		if (await waitForPidExit(pid, 2_000)) return true;
	}
	return !isPidAlive(pid) && !(await probeDaemonSocketWelcome(socketPath, 300)).reachable;
}

function spawnDaemonEntry(entrySpec, home, daemonLog, nodeExecPath = process.execPath, extraEnv = {}) {
	mkdirSync(dirname(daemonLog), { recursive: true, mode: 0o700 });
	const logFd = openSync(daemonLog, "a", 0o600);
	const cmd = entrySpec.needsNode ? nodeExecPath : entrySpec.entry;
	const args = entrySpec.needsNode ? [entrySpec.entry, "run"] : ["run"];
	const child = spawn(cmd, args, {
		detached: true,
		stdio: ["ignore", logFd, logFd],
		env: { ...process.env, ...extraEnv, PIKA_NODE_HOME: home },
		cwd: "/",
	});
	return child;
}

function readConfigBuildNumber(configPath) {
	if (!existsSync(configPath)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8"));
		if (raw && typeof raw === "object" && !Array.isArray(raw) && typeof raw.buildNumber === "number" && Number.isSafeInteger(raw.buildNumber) && raw.buildNumber >= 1) {
			return raw.buildNumber;
		}
	} catch {
		// Ignore.
	}
	return undefined;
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

function restoreConfigBuildNumberOnRollback(configPath, targetBuildNumber, previousBuildNumber) {
	if (!existsSync(configPath)) return;
	try {
		const raw = JSON.parse(readFileSync(configPath, "utf8"));
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		if (raw.buildNumber !== targetBuildNumber) return;
		if (Number.isSafeInteger(previousBuildNumber) && previousBuildNumber >= 1) {
			raw.buildNumber = previousBuildNumber;
		} else {
			delete raw.buildNumber;
		}
		writeAtomic(configPath, `${JSON.stringify(raw, null, 2)}\n`, 0o600);
	} catch {
		// Best effort.
	}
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
 * (and any updated OS service config) and restarts the previous daemon on failure, early exit,
 * timeout, or version/build mismatch.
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
	const platform = options.platform ?? process.platform;
	const homeDir = options.homeDir ?? homedir();
	const uid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
	const execFn = options.execFn ?? defaultExec;
	const log = options.log ?? ((line) => process.stderr.write(`${new Date().toISOString()} [upgrade-supervisor] ${line}\n`));

	if (options.delayMs && options.delayMs > 0) {
		await sleep(options.delayMs);
	}

	const targetEntry = resolveRunnableEntry(targetDir);
	if (!targetEntry) {
		throw new Error(`target release directory ${targetDir} has no runnable pika-node entry point`);
	}
	const stableEntryPath = join(runtimeLink, relative(targetDir, targetEntry.entry));

	const currentLinkBefore = readSymlinkSafe(runtimeLink);
	const previousTarget = options.previousDir ?? (currentLinkBefore && currentLinkBefore !== targetDir ? currentLinkBefore : undefined);
	const previousEntry = options.previousEntry
		? { entry: options.previousEntry, needsNode: /\.(ts|mjs|cjs|js)$/i.test(options.previousEntry) }
		: resolveRunnableEntry(previousTarget);

	const initialPid = options.previousPid ?? readPidFile(pidPath);
	const initialProbe = await probeDaemonSocketWelcome(socketPath, 1_000);
	const wasRunning = Boolean((initialPid && isPidAlive(initialPid)) || initialProbe.reachable);

	const managedService = detectManagedOsService({
		home,
		platform,
		homeDir,
		uid,
		execFn,
		stableEntryPath,
		nodeExecPath,
		serviceConfigPath: options.serviceConfigPath,
		disableServiceIntegration: options.disableServiceIntegration === true,
	});

	// 1. Snapshot previous link, write pending marker, and atomically switch `runtime/current` -> `targetDir`
	//    BEFORE stopping the old daemon so `launchd` (`KeepAlive`) / `systemd` (`Restart=always`) never
	//    race-respawn the old version during shutdown.
	if (previousTarget && previousTarget !== targetDir) {
		atomicSymlink(previousTarget, previousRuntimeLink);
	}
	const initialConfigBuildNumber = readConfigBuildNumber(configPath);
	const pending = {
		targetVersion,
		targetBuildNumber,
		previousVersion: options.previousVersion ?? initialProbe.version ?? "",
		previousBuildNumber: options.previousBuildNumber ?? initialProbe.buildNumber ?? initialConfigBuildNumber ?? 0,
		releaseDir: targetDir,
		...(previousTarget && previousTarget !== targetDir ? { previousReleaseDir: previousTarget } : {}),
		stagedAt: Date.now(),
	};
	writeAtomic(pendingUpgradePath, `${JSON.stringify(pending, null, 2)}\n`, 0o600);
	atomicSymlink(targetDir, runtimeLink);

	// 2. Restart via OS service manager if active, OR stop previous PID and spawn candidate directly.
	let candidateChild = null;
	let candidateExited = null;
	let candidateSpawnError = null;
	let serviceConfigModified = false;

	if (managedService) {
		log(`reloading managed ${managedService.platform} service (${managedService.configPath}) for v${targetVersion} (build ${targetBuildNumber})`);
		try {
			if (managedService.needsConfigUpdate) {
				serviceConfigModified = true;
				reloadManagedOsService(managedService, execFn, managedService.updatedContent, { fullReload: true });
			} else {
				reloadManagedOsService(managedService, execFn, undefined, { fullReload: false });
			}
		} catch (error) {
			candidateSpawnError = error;
		}
		if (initialPid) {
			await waitForPidExit(initialPid, stopTimeoutMs);
		}
	} else {
		if (initialPid && isPidAlive(initialPid)) {
			log(`stopping previous daemon pid ${initialPid}`);
			const stopped = await stopPidGracefully(initialPid, socketPath, stopTimeoutMs, false);
			if (!stopped) {
				restoreSymlink(runtimeLink, previousTarget, pendingUpgradePath);
				const msg = `previous daemon pid ${initialPid} did not stop within ${stopTimeoutMs}ms; restored runtime/current and aborted activation`;
				writeUpgradeResult(upgradeResultPath, {
					status: "aborted",
					reason: msg,
					targetVersion,
					targetBuildNumber,
				});
				throw new Error(msg);
			}
		}

		log(`starting candidate daemon v${targetVersion} (build ${targetBuildNumber}) from ${targetEntry.entry}`);
		try {
			candidateChild = spawnDaemonEntry(targetEntry, home, daemonLog, nodeExecPath, {
				PIKA_UPGRADE_SUPERVISED: "1",
			});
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

	// 3. Wait for live daemon.sock `welcome` matching exact targetVersion & targetBuildNumber.
	let failureReason = null;
	let verifiedWelcome = null;
	const deadline = Date.now() + readyTimeoutMs;
	while (Date.now() < deadline) {
		if (candidateSpawnError) {
			failureReason = `candidate spawn failed: ${candidateSpawnError instanceof Error ? candidateSpawnError.message : String(candidateSpawnError)}`;
			break;
		}
		const livePidNow = readPidFile(pidPath);
		const oldStillOwningPid = initialPid !== undefined && livePidNow === initialPid && isPidAlive(initialPid);
		if (!oldStillOwningPid) {
			const probe = await probeDaemonSocketWelcome(socketPath, 500);
			if (probe.reachable) {
				if (probe.version === targetVersion && probe.buildNumber === targetBuildNumber) {
					verifiedWelcome = probe;
					break;
				}
				failureReason = `candidate daemon reported v${probe.version ?? "?"} build ${probe.buildNumber ?? "?"} (expected exact v${targetVersion} build ${targetBuildNumber})`;
				break;
			}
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

	// 4. Exact match -> single-owner atomic commit of config.buildNumber & pending-upgrade cleanup!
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
		if (!wasRunning && !managedService && options.stopIfPreviouslyStopped) {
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

	// 5. Failure -> restore runtime/current AND original OS service config FIRST, terminate failed
	//    candidate, and restart/reload previous daemon!
	log(`activation failed (${failureReason}); rolling back runtime/current`);
	restoreSymlink(runtimeLink, previousTarget, pendingUpgradePath);
	restoreConfigBuildNumberOnRollback(configPath, targetBuildNumber, pending.previousBuildNumber);

	let restoredPrevious = false;
	if (managedService) {
		try {
			reloadManagedOsService(
				managedService,
				execFn,
				serviceConfigModified ? managedService.originalContent : undefined,
				{ fullReload: serviceConfigModified },
			);
			const restoreDeadline = Date.now() + restoreTimeoutMs;
			while (Date.now() < restoreDeadline) {
				const probe = await probeDaemonSocketWelcome(socketPath, 500);
				if (probe.reachable) {
					restoredPrevious = true;
					break;
				}
				await sleep(100);
			}
		} catch {
			// Best effort; fall through to log warning.
		}
	} else {
		const failedPid = candidateChild?.pid ?? readPidFile(pidPath);
		if (failedPid && failedPid !== initialPid && isPidAlive(failedPid)) {
			await stopPidGracefully(failedPid, socketPath, 3_000, true);
		}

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
