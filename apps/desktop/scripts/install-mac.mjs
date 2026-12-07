import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_BUNDLE_NAME = "pika.app";
export const APP_EXECUTABLE_NAME = "pika";
export const APP_BUNDLE_ID = "dev.pika.desktop";
export const DEFAULT_INSTALL_DIR = "/Applications";
export const LAUNCHD_LABEL = "com.pika.node";

const VALID_ARCHES = new Set(["arm64", "x64", "universal"]);
const ACTIVE_RUN_STATES = new Set(["running", "waiting_input", "waiting_approval", "queued"]);
const DEFAULT_SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_APP_ROOT = resolve(dirname(DEFAULT_SCRIPT_PATH), "..");

const errMsg = (error) => (error instanceof Error ? error.message : String(error));
const toPosInt = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const toNonNegInt = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const expandHome = (p, homeDir = homedir()) => (p === "~" ? homeDir : p.startsWith("~/") ? join(homeDir, p.slice(2)) : p);

const INSTALL_BOOL_FLAGS = {
	"-h": ["help", true],
	"--help": ["help", true],
	"--no-launch": ["launch", false],
	"--no-verify": ["verify", false],
	"--no-restart-node": ["restartNode", false],
	"--force-restart-node": ["forceRestartNode", true],
	"--dry-run": ["dryRun", true],
};

export function parseInstallArgs(argv) {
	const parsed = {
		source: null,
		dest: null,
		arch: null,
		launch: true,
		verify: true,
		restartNode: true,
		forceRestartNode: false,
		dryRun: false,
		help: false,
	};

	const setArch = (nextArch) => {
		if (!VALID_ARCHES.has(nextArch)) {
			throw new Error(`Invalid architecture: ${nextArch || "<empty>"} (expected "arm64", "x64", or "universal").`);
		}
		if (parsed.arch !== null && parsed.arch !== nextArch) {
			throw new Error(`Conflicting architecture flags: --${parsed.arch} and --${nextArch}. Specify at most one.`);
		}
		parsed.arch = nextArch;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") continue;
		if (arg in INSTALL_BOOL_FLAGS) {
			const [key, val] = INSTALL_BOOL_FLAGS[arg];
			parsed[key] = val;
			continue;
		}
		if (arg === "--source" || arg.startsWith("--source=") || arg === "--dest" || arg.startsWith("--dest=")) {
			const isSource = arg.startsWith("--source");
			const flag = isSource ? "--source" : "--dest";
			const val = arg === flag ? argv[++i] : arg.slice(flag.length + 1);
			if (!val || (arg === flag && val.startsWith("-"))) throw new Error(`Missing value for ${flag}.`);
			parsed[isSource ? "source" : "dest"] = val;
			continue;
		}
		if (arg === "--arch" || arg.startsWith("--arch=")) {
			const val = arg === "--arch" ? argv[++i] : arg.slice("--arch=".length);
			if (arg === "--arch" && !val) throw new Error('Missing value for --arch (expected "arm64", "x64", or "universal").');
			setArch(val);
			continue;
		}
		if (arg === "--arm64" || arg === "--x64" || arg === "--universal") {
			setArch(arg.slice(2));
			continue;
		}
		throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
	}
	return parsed;
}

export function formatInstallUsage() {
	return [
		"Usage: node scripts/install-mac.mjs [options]",
		"",
		"Atomically installs a built macOS pika.app bundle into /Applications (or --dest),",
		"restarts the com.pika.node LaunchAgent when loaded, and relaunches pika.app.",
		"",
		"Options:",
		"  --source <path>           Path to built pika.app bundle [default: auto-detect under dist/]",
		"  --dest <path>             Target directory or .app path [default: /Applications/pika.app]",
		"  --arm64|--x64|--universal Pick a specific dist/mac-* architecture directory",
		"  --no-launch               Install without opening pika.app afterward",
		"  --no-verify               Skip codesign --verify checks (for unsigned local builds)",
		"  --no-restart-node         Skip restarting the com.pika.node LaunchAgent after swap",
		"  --force-restart-node      Interrupt active agent runs when restarting com.pika.node",
		"  --dry-run                 Print resolved paths and steps without modifying the system",
		"  -h, --help                Show this help message",
	].join("\n");
}

export function getDistAppCandidates({ appRoot = DEFAULT_APP_ROOT, arch = null, hostArch = process.arch } = {}) {
	const distDir = resolve(appRoot, "dist");
	const dirs =
		arch === "arm64"
			? ["mac-arm64"]
			: arch === "x64"
				? ["mac-x64", "mac"]
				: arch === "universal"
					? ["mac-universal"]
					: hostArch === "x64"
						? ["mac-x64", "mac", "mac-universal", "mac-arm64"]
						: ["mac-arm64", "mac-universal", "mac", "mac-x64"];
	return dirs.map((dir) => join(distDir, dir, APP_BUNDLE_NAME));
}

export function resolveSourceAppPath({
	source = null,
	appRoot = DEFAULT_APP_ROOT,
	arch = null,
	hostArch = process.arch,
	cwd = process.cwd(),
	homeDir = homedir(),
	exists = existsSync,
} = {}) {
	if (source !== null) return resolve(cwd, expandHome(source, homeDir));
	const candidates = getDistAppCandidates({ appRoot, arch, hostArch });
	const found = candidates.find((c) => exists(c));
	if (found) return found;
	throw new Error(
		`Built ${APP_BUNDLE_NAME} not found (checked: ${candidates.join(", ")}). Run 'pnpm run build:web && pnpm --filter @pika/desktop run pack:mac:signed -- --no-op' or 'dist:mac' first.`,
	);
}

export function resolveDestAppPath({ dest = null, cwd = process.cwd(), homeDir = homedir() } = {}) {
	if (dest === null) return join(DEFAULT_INSTALL_DIR, APP_BUNDLE_NAME);
	const expanded = resolve(cwd, expandHome(dest, homeDir));
	return expanded.endsWith(".app") ? expanded : join(expanded, APP_BUNDLE_NAME);
}

export function validateAppBundle(bundlePath, { exists = existsSync, readFile = readFileSync } = {}) {
	if (!bundlePath.endsWith(".app")) throw new Error(`Expected a .app bundle path, got: ${bundlePath}`);
	if (!exists(bundlePath)) throw new Error(`Application bundle not found: ${bundlePath}`);
	const plistPath = join(bundlePath, "Contents", "Info.plist");
	const execPath = join(bundlePath, "Contents", "MacOS", APP_EXECUTABLE_NAME);
	if (!exists(plistPath) || !exists(execPath)) {
		throw new Error(`Invalid ${APP_BUNDLE_NAME} bundle at ${bundlePath}: missing Contents/Info.plist or Contents/MacOS/${APP_EXECUTABLE_NAME}.`);
	}
	let version = null;
	let bundleId = null;
	try {
		const plist = readFile(plistPath, "utf8");
		version = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
		bundleId = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? null;
	} catch {
		// Best-effort metadata inspection (binary plists are still valid bundles).
	}
	return { plistPath, execPath, version, bundleId };
}

export function findAppProcesses(psOutput, appPathOrPaths) {
	const resolvedApps = [...new Set((Array.isArray(appPathOrPaths) ? appPathOrPaths : [appPathOrPaths]).filter(Boolean).map((p) => resolve(p)))];
	const prefixes = resolvedApps.map((app) => ({
		macOsPrefix: `${app}/Contents/MacOS/`,
		frameworksPrefix: `${app}/Contents/Frameworks/`,
		mainExec: `${app}/Contents/MacOS/${APP_EXECUTABLE_NAME}`,
	}));
	const mainPids = [];
	const allPids = [];
	for (const rawLine of String(psOutput).split(/\r?\n/)) {
		const match = /^\s*(\d+)\s+(.+)$/.exec(rawLine);
		if (!match) continue;
		const pid = Number.parseInt(match[1], 10);
		const command = match[2].trim();
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
		const matched = prefixes.find((e) => command.startsWith(e.macOsPrefix) || command.startsWith(e.frameworksPrefix));
		if (!matched) continue;
		allPids.push(pid);
		if (command === matched.mainExec || (command.startsWith(`${matched.mainExec} `) && !command.includes("--type="))) {
			mainPids.push(pid);
		}
	}
	return { mainPids, allPids };
}

const defaultExec = (file, args, options = {}) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queryRunningAppProcesses = (appPath, execFn) => findAppProcesses(execFn("ps", ["-axo", "pid=,command="]), appPath);

function signalPids(pids, sig, killFn) {
	for (const pid of pids) {
		try {
			killFn(pid, sig);
		} catch {
			// Ignore already-exited PIDs.
		}
	}
}

async function waitForAppExit(appPaths, execFn, sleepFn, pollMs, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	let remaining = queryRunningAppProcesses(appPaths, execFn);
	while (remaining.allPids.length > 0 && Date.now() < deadline) {
		await sleepFn(pollMs);
		remaining = queryRunningAppProcesses(appPaths, execFn);
	}
	return remaining;
}

export async function quitRunningApp(
	appPathOrPaths,
	{ execFn = defaultExec, killFn = process.kill.bind(process), sleepFn = defaultSleep, timeoutMs = 8000, pollMs = 200, log = console.log } = {},
) {
	const labelPath = Array.isArray(appPathOrPaths) ? (appPathOrPaths[0] ?? APP_BUNDLE_NAME) : appPathOrPaths;
	const initial = queryRunningAppProcesses(appPathOrPaths, execFn);
	if (initial.allPids.length === 0) return { wasRunning: false, terminatedPids: [] };

	const primaryTargets = initial.mainPids.length > 0 ? initial.mainPids : initial.allPids;
	log(`[install-mac] Stopping running ${basename(labelPath)} (pid ${primaryTargets.join(", ")})...`);
	signalPids(primaryTargets, "SIGTERM", killFn);
	let remaining = await waitForAppExit(appPathOrPaths, execFn, sleepFn, pollMs, timeoutMs);

	if (remaining.allPids.length > 0) {
		log(`[install-mac] Sending SIGTERM to remaining helper processes (${remaining.allPids.join(", ")})...`);
		signalPids(remaining.allPids, "SIGTERM", killFn);
		remaining = await waitForAppExit(appPathOrPaths, execFn, sleepFn, pollMs, 2500);
	}
	if (remaining.allPids.length > 0) {
		log(`[install-mac] Force-stopping unresponsive processes (${remaining.allPids.join(", ")})...`);
		signalPids(remaining.allPids, "SIGKILL", killFn);
		await sleepFn(pollMs);
	}
	return { wasRunning: true, terminatedPids: initial.allPids };
}

export function atomicSwapAppBundle(
	sourcePath,
	destPath,
	{
		execFn = defaultExec,
		exists = existsSync,
		mkdir = mkdirSync,
		rename = renameSync,
		rm = rmSync,
		now = Date.now,
		pid = process.pid,
		deferBackupCleanup = false,
		log = console.log,
	} = {},
) {
	const parentDir = dirname(destPath);
	const base = basename(destPath);
	const stamp = `${pid}-${now()}`;
	const stagingPath = join(parentDir, `.${base}.staging-${stamp}`);
	const backupPath = join(parentDir, `.${base}.backup-${stamp}`);

	if (!exists(parentDir)) mkdir(parentDir, { recursive: true });
	for (const p of [stagingPath, backupPath]) if (exists(p)) rm(p, { recursive: true, force: true });

	let movedExistingToBackup = false;
	try {
		execFn("ditto", [sourcePath, stagingPath]);
		try {
			execFn("xattr", ["-dr", "com.apple.quarantine", stagingPath]);
		} catch {
			// Local builds typically have no quarantine attribute.
		}
		if (exists(destPath)) {
			rename(destPath, backupPath);
			movedExistingToBackup = true;
		}
		rename(stagingPath, destPath);
	} catch (error) {
		if (movedExistingToBackup && exists(backupPath) && !exists(destPath)) {
			try {
				rename(backupPath, destPath);
			} catch {
				// Best-effort rollback.
			}
		}
		rm(stagingPath, { recursive: true, force: true });
		throw error;
	}

	let backupCleaned = false;
	const cleanupBackup = () => {
		if (!movedExistingToBackup || backupCleaned) return { removed: false, skipped: true };
		try {
			rm(backupPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			backupCleaned = true;
			return { removed: true };
		} catch (error) {
			const message = errMsg(error);
			log(`[install-mac] Warning: could not remove backup bundle ${backupPath} (${message}); remove it manually if needed.`);
			return { removed: false, error: message };
		}
	};
	if (!deferBackupCleanup) cleanupBackup();
	return { stagingPath, backupPath, replacedExisting: movedExistingToBackup, cleanupBackup };
}

export function defaultIsPidAlive(pid) {
	if (!toPosInt(pid)) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function parseLaunchctlPrintPid(output) {
	if (typeof output !== "string" || !output.trim()) return undefined;
	const m = /\bpid\s*=\s*([1-9]\d*)/i.exec(output) ?? /"PID"\s*=\s*([1-9]\d*)\s*;/.exec(output);
	return m?.[1] ? toPosInt(Number.parseInt(m[1], 10)) : undefined;
}

export function probeDaemonSocketIdle(socketPath, { timeoutMs = 1_500 } = {}) {
	return new Promise((resolvePromise) => {
		if (!existsSync(socketPath)) return resolvePromise({ reachable: false, error: "socket_not_found" });
		let settled = false;
		let buffer = "";
		let welcome;
		let waitingForAgents = false;
		const reqId = `install_probe_${process.pid}_${Date.now()}`;
		const socket = connect(socketPath);
		const finish = (result) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolvePromise(result);
		};
		const finishPending = (error) => finish(welcome ? { reachable: true, activeRuns: welcome.activeRuns } : { reachable: false, error });
		const timer = setTimeout(() => finishPending("timeout"), timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", (err) => finish({ reachable: false, error: err.message }));
		socket.once("close", () => finishPending("closed_before_welcome"));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "install-mac", protocolVersion: 1 })}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk;
			for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
				const line = buffer.slice(0, nl).trim();
				buffer = buffer.slice(nl + 1);
				if (!line) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg?.type === "welcome" && !welcome) {
					const activeRuns = toNonNegInt(msg.activeRuns);
					welcome = { activeRuns };
					if (activeRuns !== undefined) return finish({ reachable: true, activeRuns });
					waitingForAgents = true;
					socket.write(`${JSON.stringify({ type: "agent.list", id: reqId })}\n`);
				} else if (waitingForAgents && msg?.type === "reply" && msg.id === reqId) {
					const agents = msg?.result?.agents;
					const activeRuns = Array.isArray(agents)
						? agents.filter((a) => typeof a?.runState === "string" && ACTIVE_RUN_STATES.has(a.runState)).length
						: undefined;
					return finish({ reachable: true, activeRuns });
				}
			}
		});
	});
}

const idleResultFromCount = (activeRuns) => ({
	running: true,
	confirmedIdle: activeRuns === 0,
	activeRuns,
	reason: activeRuns === 0 ? "confirmed-idle" : "active-runs",
});

/** Fail-closed daemon idle confirmation shared with Desktop `localNode.ts` (`COMPATIBILITY.md` §1.5). */
export async function confirmLocalNodeIdle({
	homeDir = homedir(),
	nodeHome = process.env.PIKA_NODE_HOME || join(homeDir, ".pika-node"),
	exists = existsSync,
	readFile = readFileSync,
	isPidAlive = defaultIsPidAlive,
	knownRunningPid,
	probeSocket = probeDaemonSocketIdle,
} = {}) {
	const runDir = join(nodeHome, "run");
	const [socketPath, pidPath, statePath] = [join(runDir, "daemon.sock"), join(runDir, "daemon.pid"), join(runDir, "state.json")];

	let state;
	if (exists(statePath)) {
		try {
			const parsed = JSON.parse(String(readFile(statePath, "utf8")));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
		} catch {
			state = undefined;
		}
	}
	let pidFromFile;
	if (exists(pidPath)) {
		try {
			pidFromFile = toPosInt(Number.parseInt(String(readFile(pidPath, "utf8")).trim(), 10));
		} catch {
			pidFromFile = undefined;
		}
	}

	const statePid = toPosInt(state?.pid);
	const livePid = [knownRunningPid, pidFromFile, statePid].find((p) => p !== undefined && isPidAlive(p));

	const sock = await probeSocket(socketPath);
	if (sock?.reachable) {
		const activeRuns = toNonNegInt(sock.activeRuns);
		return activeRuns !== undefined ? idleResultFromCount(activeRuns) : { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
	}
	if (livePid === undefined) return { running: false, confirmedIdle: true, activeRuns: 0, reason: "not-running" };

	const stateActiveRuns = statePid === livePid ? toNonNegInt(state?.activeRuns) : undefined;
	return stateActiveRuns !== undefined ? idleResultFromCount(stateActiveRuns) : { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
}

export async function restartLocalNodeLaunchAgent({
	homeDir = homedir(),
	nodeHome = process.env.PIKA_NODE_HOME || join(homeDir, ".pika-node"),
	uid = typeof process.getuid === "function" ? process.getuid() : undefined,
	destPath = null,
	forceRestartNode = false,
	exists = existsSync,
	readFile = readFileSync,
	writeFile = writeFileSync,
	execFn = defaultExec,
	isPidAlive = defaultIsPidAlive,
	probeSocket = probeDaemonSocketIdle,
	log = console.log,
} = {}) {
	const plistPath = join(homeDir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
	if (!exists(plistPath) || uid === undefined) return { restarted: false, reason: "not-installed" };
	const serviceTarget = `gui/${uid}/${LAUNCHD_LABEL}`;

	// 1. Inspect live launchd state FIRST and compute any plist update in memory without touching disk.
	let serviceLoaded = true;
	let launchdPid;
	try {
		launchdPid = parseLaunchctlPrintPid(execFn("launchctl", ["print", serviceTarget]));
	} catch {
		serviceLoaded = false;
	}

	let updatedPlistContent = null;
	let expectedCli = null;
	if (destPath) {
		const candidateCli = join(destPath, "Contents", "Resources", "pika-node", "packages", "pika-node", "src", "cli.ts");
		if (exists(candidateCli)) {
			try {
				const rawPlist = readFile(plistPath, "utf8");
				const bundledCliRe = /<string>[^<]*?\.app\/Contents\/Resources\/pika-node\/packages\/pika-node\/src\/cli\.ts<\/string>/;
				const match = bundledCliRe.exec(rawPlist);
				const desiredTag = `<string>${candidateCli}</string>`;
				if (match && match[0] !== desiredTag) {
					updatedPlistContent = rawPlist.replace(bundledCliRe, desiredTag);
					expectedCli = candidateCli;
				}
			} catch {
				// Best-effort plist reconciliation.
			}
		}
	}
	if (!serviceLoaded && updatedPlistContent === null) return { restarted: false, reason: "not-loaded" };

	// 2. Fail-closed idle confirmation BEFORE writing plist or restarting launchd (`COMPATIBILITY.md` §1.5).
	if (!forceRestartNode) {
		const idle = await confirmLocalNodeIdle({ homeDir, nodeHome, exists, readFile, isPidAlive, knownRunningPid: launchdPid, probeSocket });
		if (!idle.confirmedIdle) {
			const detail =
				idle.reason === "active-runs"
					? `${idle.activeRuns} active agent run(s) in progress`
					: "daemon is running but idle status could not be confirmed";
			log(`[install-mac] Deferred restarting ${LAUNCHD_LABEL}: ${detail} (pass --force-restart-node to interrupt, or restart when idle).`);
			return {
				restarted: false,
				reason: idle.reason,
				...(idle.activeRuns !== undefined ? { activeRuns: idle.activeRuns } : {}),
				deferred: true,
				serviceTarget,
				...(updatedPlistContent !== null ? { plistUpdateDeferred: true } : {}),
			};
		}
	}

	// 3. Apply plist update (if needed) and reload/kickstart launchd.
	if (updatedPlistContent !== null) {
		try {
			writeFile(plistPath, updatedPlistContent, "utf8");
			log(`[install-mac] Updated ${LAUNCHD_LABEL} plist to ${expectedCli}.`);
		} catch (error) {
			const message = errMsg(error);
			log(`[install-mac] Warning: could not write ${LAUNCHD_LABEL} plist (${message}).`);
			return { restarted: false, reason: "plist-write-failed", error: message };
		}
		try {
			execFn("launchctl", ["bootout", serviceTarget]);
		} catch {
			// Service may not be loaded yet.
		}
		try {
			execFn("launchctl", ["bootstrap", `gui/${uid}`, plistPath]);
			execFn("launchctl", ["kickstart", "-k", serviceTarget]);
			log(`[install-mac] Reloaded ${LAUNCHD_LABEL} LaunchAgent (${serviceTarget}).`);
			return { restarted: true, serviceTarget, reloaded: true };
		} catch (error) {
			const message = errMsg(error);
			log(`[install-mac] Warning: could not reload ${LAUNCHD_LABEL} (${message}); ${APP_BUNDLE_NAME} will reconcile it on launch.`);
			return { restarted: false, reason: "reload-failed", error: message };
		}
	}

	try {
		execFn("launchctl", ["kickstart", "-k", serviceTarget]);
		log(`[install-mac] Restarted ${LAUNCHD_LABEL} LaunchAgent (${serviceTarget}).`);
		return { restarted: true, serviceTarget };
	} catch (error) {
		const message = errMsg(error);
		log(`[install-mac] Warning: could not restart ${LAUNCHD_LABEL} (${message}); ${APP_BUNDLE_NAME} will reconcile it on launch.`);
		return { restarted: false, reason: "kickstart-failed", error: message };
	}
}

export async function installMacApp(options = {}) {
	const platform = options.platform ?? process.platform;
	const appRoot = options.appRoot ?? DEFAULT_APP_ROOT;
	const cwd = options.cwd ?? process.cwd();
	const homeDir = options.homeDir ?? homedir();
	const exists = options.exists ?? existsSync;
	const readFile = options.readFile ?? readFileSync;
	const execFn = options.execFn ?? defaultExec;
	const log = options.log ?? console.log;

	const sourcePath = resolveSourceAppPath({
		source: options.source ?? null,
		appRoot,
		arch: options.arch ?? null,
		hostArch: options.hostArch ?? process.arch,
		cwd,
		homeDir,
		exists,
	});
	const destPath = resolveDestAppPath({ dest: options.dest ?? null, cwd, homeDir });
	if (resolve(sourcePath) === resolve(destPath)) {
		throw new Error(`Source and destination paths are identical (${destPath}). Refusing to overwrite in place.`);
	}

	const metadata = validateAppBundle(sourcePath, { exists, readFile });
	const verify = options.verify !== false;
	const launch = options.launch !== false;
	const restartNode = options.restartNode !== false;
	const dryRun = options.dryRun === true;

	log(`[install-mac] source: ${sourcePath}${metadata.version ? ` (v${metadata.version})` : ""}`);
	log(`[install-mac] dest:   ${destPath}`);
	log(`[install-mac] flags:  verify=${verify} restartNode=${restartNode} launch=${launch}`);
	if (dryRun) {
		log("[install-mac] --dry-run set; skipping install.");
		return { sourcePath, destPath, dryRun: true, metadata };
	}
	if (platform !== "darwin") throw new Error(`macOS installation must run on macOS (current platform: ${platform}).`);

	if (verify) {
		log("[install-mac] Verifying source bundle signature...");
		execFn("codesign", ["--verify", "--deep", "--strict", sourcePath]);
	}
	await quitRunningApp([destPath, sourcePath], {
		execFn,
		killFn: options.killFn,
		sleepFn: options.sleepFn,
		timeoutMs: options.quitTimeoutMs,
		pollMs: options.quitPollMs,
		log,
	});

	log(`[install-mac] Copying into ${destPath} via ditto (atomic swap)...`);
	const swap = atomicSwapAppBundle(sourcePath, destPath, {
		execFn,
		exists,
		mkdir: options.mkdir,
		rename: options.rename,
		rm: options.rm,
		now: options.now,
		pid: options.pid,
		deferBackupCleanup: true,
		log,
	});

	if (verify) {
		log("[install-mac] Verifying installed bundle signature...");
		execFn("codesign", ["--verify", "--deep", "--strict", destPath]);
	}

	const nodeRestart = restartNode
		? await restartLocalNodeLaunchAgent({
				homeDir,
				nodeHome: options.nodeHome,
				uid: options.uid,
				destPath,
				forceRestartNode: options.forceRestartNode === true,
				exists,
				readFile,
				writeFile: options.writeFile,
				execFn,
				isPidAlive: options.isPidAlive,
				probeSocket: options.probeSocket,
				log,
			})
		: { restarted: false, reason: "disabled" };

	const backupCleanup = swap.cleanupBackup();
	if (launch) {
		log(`[install-mac] Launching ${destPath}...`);
		execFn("open", ["-a", destPath]);
	}
	log(`[install-mac] Installed ${APP_BUNDLE_NAME} -> ${destPath}`);
	return {
		sourcePath,
		destPath,
		dryRun: false,
		metadata,
		replacedExisting: swap.replacedExisting,
		backupCleanup,
		nodeRestart,
		launched: launch,
	};
}

export async function main(argv = process.argv.slice(2), options = {}) {
	const parsed = parseInstallArgs(argv);
	if (parsed.help) {
		console.log(formatInstallUsage());
		return 0;
	}
	await installMacApp({ ...parsed, ...options });
	return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === DEFAULT_SCRIPT_PATH) {
	main()
		.then((exitCode) => {
			process.exitCode = exitCode;
		})
		.catch((error) => {
			console.error(`[install-mac] Error: ${errMsg(error)}`);
			process.exitCode = 1;
		});
}
