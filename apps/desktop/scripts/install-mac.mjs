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
const DEFAULT_SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_APP_ROOT = resolve(dirname(DEFAULT_SCRIPT_PATH), "..");

function expandHome(inputPath, homeDir = homedir()) {
	if (inputPath === "~") return homeDir;
	if (inputPath.startsWith("~/")) {
		return join(homeDir, inputPath.slice(2));
	}
	return inputPath;
}

/**
 * Parse CLI arguments for `scripts/install-mac.mjs`.
 *
 * Supported flags:
 * - `--source <path>` / `--source=<path>`
 * - `--dest <path>` / `--dest=<path>`
 * - `--arch <arm64|x64|universal>` / `--arch=<...>` / `--arm64` / `--x64` / `--universal`
 * - `--no-launch`
 * - `--no-verify`
 * - `--no-restart-node`
 * - `--dry-run`
 * - `-h` / `--help`
 */
export function parseInstallArgs(argv) {
	let source = null;
	let dest = null;
	let arch = null;
	let launch = true;
	let verify = true;
	let restartNode = true;
	let forceRestartNode = false;
	let dryRun = false;
	let help = false;

	const setArch = (nextArch) => {
		if (!VALID_ARCHES.has(nextArch)) {
			throw new Error(`Invalid architecture: ${nextArch || "<empty>"} (expected "arm64", "x64", or "universal").`);
		}
		if (arch !== null && arch !== nextArch) {
			throw new Error(`Conflicting architecture flags: --${arch} and --${nextArch}. Specify at most one.`);
		}
		arch = nextArch;
	};

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--") {
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}
		if (arg === "--source") {
			const next = argv[i + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("Missing value for --source.");
			}
			source = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--source=")) {
			const value = arg.slice("--source=".length);
			if (!value) {
				throw new Error("Missing value for --source.");
			}
			source = value;
			continue;
		}
		if (arg === "--dest") {
			const next = argv[i + 1];
			if (!next || next.startsWith("-")) {
				throw new Error("Missing value for --dest.");
			}
			dest = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--dest=")) {
			const value = arg.slice("--dest=".length);
			if (!value) {
				throw new Error("Missing value for --dest.");
			}
			dest = value;
			continue;
		}
		if (arg === "--arch") {
			const next = argv[i + 1];
			if (!next) {
				throw new Error('Missing value for --arch (expected "arm64", "x64", or "universal").');
			}
			setArch(next);
			i += 1;
			continue;
		}
		if (arg.startsWith("--arch=")) {
			setArch(arg.slice("--arch=".length));
			continue;
		}
		if (arg === "--arm64" || arg === "--x64" || arg === "--universal") {
			setArch(arg.slice(2));
			continue;
		}
		if (arg === "--no-launch") {
			launch = false;
			continue;
		}
		if (arg === "--no-verify") {
			verify = false;
			continue;
		}
		if (arg === "--no-restart-node") {
			restartNode = false;
			continue;
		}
		if (arg === "--force-restart-node") {
			forceRestartNode = true;
			continue;
		}
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		throw new Error(`Unknown argument: ${arg}. Run with --help for usage.`);
	}

	return { source, dest, arch, launch, verify, restartNode, forceRestartNode, dryRun, help };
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

/**
 * Candidate output subdirectories produced by `electron-builder` v26 on macOS.
 */
export function getDistAppCandidates({ appRoot = DEFAULT_APP_ROOT, arch = null, hostArch = process.arch } = {}) {
	const distDir = resolve(appRoot, "dist");
	if (arch === "arm64") {
		return [join(distDir, "mac-arm64", APP_BUNDLE_NAME)];
	}
	if (arch === "x64") {
		return [join(distDir, "mac-x64", APP_BUNDLE_NAME), join(distDir, "mac", APP_BUNDLE_NAME)];
	}
	if (arch === "universal") {
		return [join(distDir, "mac-universal", APP_BUNDLE_NAME)];
	}

	const preferred =
		hostArch === "x64" ? ["mac-x64", "mac", "mac-universal", "mac-arm64"] : ["mac-arm64", "mac-universal", "mac", "mac-x64"];
	return preferred.map((dir) => join(distDir, dir, APP_BUNDLE_NAME));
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
	if (source !== null) {
		return resolve(cwd, expandHome(source, homeDir));
	}

	const candidates = getDistAppCandidates({ appRoot, arch, hostArch });
	for (const candidate of candidates) {
		if (exists(candidate)) {
			return candidate;
		}
	}

	throw new Error(
		`Built ${APP_BUNDLE_NAME} not found (checked: ${candidates.join(", ")}). ` +
			"Run 'pnpm run build:web && pnpm --filter @pika/desktop run pack:mac:signed -- --no-op' or 'dist:mac' first.",
	);
}

export function resolveDestAppPath({ dest = null, cwd = process.cwd(), homeDir = homedir() } = {}) {
	if (dest === null) {
		return join(DEFAULT_INSTALL_DIR, APP_BUNDLE_NAME);
	}
	const expanded = resolve(cwd, expandHome(dest, homeDir));
	if (expanded.endsWith(".app")) {
		return expanded;
	}
	return join(expanded, APP_BUNDLE_NAME);
}

/**
 * Validate that `bundlePath` looks like a real `pika.app` macOS application bundle.
 */
export function validateAppBundle(bundlePath, { exists = existsSync, readFile = readFileSync } = {}) {
	if (!bundlePath.endsWith(".app")) {
		throw new Error(`Expected a .app bundle path, got: ${bundlePath}`);
	}
	if (!exists(bundlePath)) {
		throw new Error(`Application bundle not found: ${bundlePath}`);
	}
	const plistPath = join(bundlePath, "Contents", "Info.plist");
	const execPath = join(bundlePath, "Contents", "MacOS", APP_EXECUTABLE_NAME);
	if (!exists(plistPath) || !exists(execPath)) {
		throw new Error(
			`Invalid ${APP_BUNDLE_NAME} bundle at ${bundlePath}: missing Contents/Info.plist or Contents/MacOS/${APP_EXECUTABLE_NAME}.`,
		);
	}

	let version = null;
	let bundleId = null;
	try {
		const plist = readFile(plistPath, "utf8");
		const versionMatch = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
		const idMatch = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
		version = versionMatch?.[1] ?? null;
		bundleId = idMatch?.[1] ?? null;
	} catch {
		// Best-effort metadata inspection (binary plists are still valid bundles).
	}

	return { plistPath, execPath, version, bundleId };
}

/**
 * Parse `ps -axo pid=,command=` output and split processes running inside `appPath`
 * (or any of an array of `.app` paths) into the main app executable PIDs vs
 * helper/renderer process PIDs.
 */
export function findAppProcesses(psOutput, appPathOrPaths) {
	const rawPaths = Array.isArray(appPathOrPaths) ? appPathOrPaths : [appPathOrPaths];
	const resolvedApps = [...new Set(rawPaths.filter(Boolean).map((p) => resolve(p)))];
	const prefixes = resolvedApps.map((resolvedApp) => ({
		macOsPrefix: `${resolvedApp}/Contents/MacOS/`,
		frameworksPrefix: `${resolvedApp}/Contents/Frameworks/`,
		mainExec: `${resolvedApp}/Contents/MacOS/${APP_EXECUTABLE_NAME}`,
	}));
	const mainPids = [];
	const allPids = [];

	for (const rawLine of String(psOutput).split(/\r?\n/)) {
		const match = /^\s*(\d+)\s+(.+)$/.exec(rawLine);
		if (!match) continue;
		const pid = Number.parseInt(match[1], 10);
		const command = match[2].trim();
		if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
		// Match only executables launched directly from the .app bundle (main binary and
		// Electron helpers under Contents/Frameworks), never background daemons such as
		// `node .../Contents/Resources/pika-node/...` managed by launchd.
		const matched = prefixes.find((entry) => command.startsWith(entry.macOsPrefix) || command.startsWith(entry.frameworksPrefix));
		if (!matched) continue;

		allPids.push(pid);
		if (command === matched.mainExec || (command.startsWith(`${matched.mainExec} `) && !command.includes("--type="))) {
			mainPids.push(pid);
		}
	}

	return { mainPids, allPids };
}

function defaultExec(file, args, options = {}) {
	return execFileSync(file, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	});
}

function defaultSleep(ms) {
	return new Promise((resolvePromise) => {
		setTimeout(resolvePromise, ms);
	});
}

function queryRunningAppProcesses(appPath, execFn) {
	const out = execFn("ps", ["-axo", "pid=,command="]);
	return findAppProcesses(out, appPath);
}

/**
 * Gracefully terminates any running instance of `appPath` using POSIX `SIGTERM`
 * (avoiding macOS Automation / Apple Events TCC prompts), escalating to `SIGKILL`
 * only if processes remain after the grace period.
 */
export async function quitRunningApp(
	appPathOrPaths,
	{
		execFn = defaultExec,
		killFn = process.kill.bind(process),
		sleepFn = defaultSleep,
		timeoutMs = 8000,
		pollMs = 200,
		log = console.log,
	} = {},
) {
	const labelPath = Array.isArray(appPathOrPaths) ? (appPathOrPaths[0] ?? APP_BUNDLE_NAME) : appPathOrPaths;
	const initial = queryRunningAppProcesses(appPathOrPaths, execFn);
	if (initial.allPids.length === 0) {
		return { wasRunning: false, terminatedPids: [] };
	}

	const primaryTargets = initial.mainPids.length > 0 ? initial.mainPids : initial.allPids;
	log(`[install-mac] Stopping running ${basename(labelPath)} (pid ${primaryTargets.join(", ")})...`);
	for (const pid of primaryTargets) {
		try {
			killFn(pid, "SIGTERM");
		} catch {
			// Process may have exited already.
		}
	}

	const deadline = Date.now() + timeoutMs;
	let remaining = queryRunningAppProcesses(appPathOrPaths, execFn);
	while (remaining.allPids.length > 0 && Date.now() < deadline) {
		await sleepFn(pollMs);
		remaining = queryRunningAppProcesses(appPathOrPaths, execFn);
	}

	if (remaining.allPids.length > 0) {
		log(`[install-mac] Sending SIGTERM to remaining helper processes (${remaining.allPids.join(", ")})...`);
		for (const pid of remaining.allPids) {
			try {
				killFn(pid, "SIGTERM");
			} catch {
				// Ignore exited PIDs.
			}
		}
		const secondDeadline = Date.now() + 2500;
		remaining = queryRunningAppProcesses(appPathOrPaths, execFn);
		while (remaining.allPids.length > 0 && Date.now() < secondDeadline) {
			await sleepFn(pollMs);
			remaining = queryRunningAppProcesses(appPathOrPaths, execFn);
		}
	}

	if (remaining.allPids.length > 0) {
		log(`[install-mac] Force-stopping unresponsive processes (${remaining.allPids.join(", ")})...`);
		for (const pid of remaining.allPids) {
			try {
				killFn(pid, "SIGKILL");
			} catch {
				// Ignore exited PIDs.
			}
		}
		await sleepFn(pollMs);
	}

	return { wasRunning: true, terminatedPids: initial.allPids };
}

/**
 * Copies `sourcePath` into a sibling staging path using `ditto`, strips quarantine xattrs,
 * and atomically swaps it into `destPath` with automatic rollback on failure.
 *
 * When `deferBackupCleanup` is `true`, the previous bundle moved to `backupPath` is kept on
 * disk until the caller invokes the returned `cleanupBackup()` helper (e.g. after restarting
 * background daemons that may still hold open files inside the old bundle).
 */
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

	if (!exists(parentDir)) {
		mkdir(parentDir, { recursive: true });
	}

	if (exists(stagingPath)) {
		rm(stagingPath, { recursive: true, force: true });
	}
	if (exists(backupPath)) {
		rm(backupPath, { recursive: true, force: true });
	}

	let movedExistingToBackup = false;
	try {
		execFn("ditto", [sourcePath, stagingPath]);
		try {
			execFn("xattr", ["-dr", "com.apple.quarantine", stagingPath]);
		} catch {
			// Best-effort: local builds typically have no quarantine attribute.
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
		if (!movedExistingToBackup || backupCleaned) {
			return { removed: false, skipped: true };
		}
		try {
			rm(backupPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
			backupCleaned = true;
			return { removed: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			log(`[install-mac] Warning: could not remove backup bundle ${backupPath} (${message}); remove it manually if needed.`);
			return { removed: false, error: message };
		}
	};

	if (!deferBackupCleanup) {
		cleanupBackup();
	}

	return { stagingPath, backupPath, replacedExisting: movedExistingToBackup, cleanupBackup };
}

export function defaultIsPidAlive(pid) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

const ACTIVE_RUN_STATES = new Set(["running", "waiting_input", "waiting_approval", "queued"]);

function parseLaunchctlPrintPid(output) {
	if (typeof output !== "string" || !output.trim()) return undefined;
	const m = /\bpid\s*=\s*([1-9]\d*)/i.exec(output) ?? /"PID"\s*=\s*([1-9]\d*)\s*;/.exec(output);
	if (!m?.[1]) return undefined;
	const pid = Number.parseInt(m[1], 10);
	return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

export function probeDaemonSocketIdle(socketPath, { timeoutMs = 1_500 } = {}) {
	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve({ reachable: false, error: "socket_not_found" });
			return;
		}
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
			resolve(result);
		};
		const timer = setTimeout(() => {
			if (welcome) {
				finish({ reachable: true, activeRuns: welcome.activeRuns });
			} else {
				finish({ reachable: false, error: "timeout" });
			}
		}, timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", (err) => finish({ reachable: false, error: err.message }));
		socket.once("close", () => {
			if (welcome) finish({ reachable: true, activeRuns: welcome.activeRuns });
			else finish({ reachable: false, error: "closed_before_welcome" });
		});
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "install-mac", protocolVersion: 1 })}\n`);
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
				if (msg?.type === "welcome" && !welcome) {
					const activeRuns =
						typeof msg.activeRuns === "number" && Number.isSafeInteger(msg.activeRuns) && msg.activeRuns >= 0
							? msg.activeRuns
							: undefined;
					welcome = { activeRuns };
					if (activeRuns !== undefined) {
						finish({ reachable: true, activeRuns });
						return;
					}
					waitingForAgents = true;
					socket.write(`${JSON.stringify({ type: "agent.list", id: reqId })}\n`);
					continue;
				}
				if (waitingForAgents && msg?.type === "reply" && msg.id === reqId) {
					const agents = msg?.result?.agents;
					const activeRuns = Array.isArray(agents)
						? agents.filter((a) => typeof a?.runState === "string" && ACTIVE_RUN_STATES.has(a.runState)).length
						: undefined;
					finish({ reachable: true, activeRuns });
					return;
				}
			}
		});
	});
}

/**
 * Fail-closed daemon idle confirmation shared with Desktop `localNode.ts` (`COMPATIBILITY.md` §1.5):
 * 1. Queries live `daemon.sock` (`welcome.activeRuns` or `agent.list` fallback for older daemons).
 * 2. Falls back to `run/state.json` ONLY if it has a live PID AND an explicit numeric `activeRuns`.
 * 3. If a daemon process is alive (`state.json`, `daemon.pid`, or `launchctl print` PID) and idle
 *    cannot be confirmed (e.g. old daemon without `activeRuns` and unreachable socket), fails closed
 *    (`confirmedIdle: false, reason: "active-runs-unknown"`).
 */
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
	const socketPath = join(runDir, "daemon.sock");
	const pidPath = join(runDir, "daemon.pid");
	const statePath = join(runDir, "state.json");

	let state;
	if (exists(statePath)) {
		try {
			const raw = readFile(statePath, "utf8");
			if (typeof raw === "string" && raw.trim()) {
				const parsed = JSON.parse(raw);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					state = parsed;
				}
			}
		} catch {
			state = undefined;
		}
	}

	let pidFromFile;
	if (exists(pidPath)) {
		try {
			const parsedPid = Number.parseInt(String(readFile(pidPath, "utf8")).trim(), 10);
			if (Number.isSafeInteger(parsedPid) && parsedPid > 0) pidFromFile = parsedPid;
		} catch {
			pidFromFile = undefined;
		}
	}

	const statePid = typeof state?.pid === "number" && Number.isSafeInteger(state.pid) && state.pid > 0 ? state.pid : undefined;
	const livePid =
		knownRunningPid !== undefined && isPidAlive(knownRunningPid)
			? knownRunningPid
			: pidFromFile !== undefined && isPidAlive(pidFromFile)
				? pidFromFile
				: statePid !== undefined && isPidAlive(statePid)
					? statePid
					: undefined;

	const sock = await probeSocket(socketPath);
	if (sock?.reachable) {
		if (typeof sock.activeRuns === "number" && Number.isSafeInteger(sock.activeRuns) && sock.activeRuns >= 0) {
			return {
				running: true,
				confirmedIdle: sock.activeRuns === 0,
				activeRuns: sock.activeRuns,
				reason: sock.activeRuns === 0 ? "confirmed-idle" : "active-runs",
			};
		}
		return {
			running: true,
			confirmedIdle: false,
			reason: "active-runs-unknown",
		};
	}

	if (livePid === undefined) {
		return { running: false, confirmedIdle: true, activeRuns: 0, reason: "not-running" };
	}

	const hasExplicitActiveRuns =
		state &&
		statePid === livePid &&
		typeof state.activeRuns === "number" &&
		Number.isSafeInteger(state.activeRuns) &&
		state.activeRuns >= 0;
	if (hasExplicitActiveRuns) {
		return {
			running: true,
			confirmedIdle: state.activeRuns === 0,
			activeRuns: state.activeRuns,
			reason: state.activeRuns === 0 ? "confirmed-idle" : "active-runs",
		};
	}

	// Daemon is alive, but activeRuns is missing or unconfirmed (e.g. older pika-node without `activeRuns`).
	return {
		running: true,
		confirmedIdle: false,
		reason: "active-runs-unknown",
	};
}

/**
 * Restarts the `com.pika.node` macOS LaunchAgent if installed and loaded so the local
 * daemon picks up the newly installed `Contents/Resources/pika-node` immediately.
 * Defers restart when active agent runs are reported OR when a live daemon cannot be
 * confirmed idle unless `forceRestartNode` is true (`COMPATIBILITY.md` §1.5).
 * When `destPath` is provided and the plist still references a bundled `cli.ts` inside
 * a different `.app` bundle (e.g. `apps/desktop/dist/...`), rewrites it to `destPath`
 * and reloads launchd cleanly.
 */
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
	if (!exists(plistPath) || uid === undefined) {
		return { restarted: false, reason: "not-installed" };
	}

	const serviceTarget = `gui/${uid}/${LAUNCHD_LABEL}`;

	// 1. Inspect live launchd state FIRST (never skip `launchctl print` when plist needs updating),
	//    and compute any plist reconciliation in memory without touching disk until idle is confirmed.
	let serviceLoaded = true;
	let launchdPid;
	try {
		const printOut = execFn("launchctl", ["print", serviceTarget]);
		launchdPid = parseLaunchctlPrintPid(printOut);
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

	if (!serviceLoaded && updatedPlistContent === null) {
		return { restarted: false, reason: "not-loaded" };
	}

	// 2. Confirm daemon is idle (fail closed on active runs or unconfirmed live legacy daemon)
	//    BEFORE writing plist or calling launchctl bootout/kickstart.
	if (!forceRestartNode) {
		const idle = await confirmLocalNodeIdle({
			homeDir,
			nodeHome,
			exists,
			readFile,
			isPidAlive,
			knownRunningPid: launchdPid,
			probeSocket,
		});
		if (!idle.confirmedIdle) {
			const detail =
				idle.reason === "active-runs"
					? `${idle.activeRuns} active agent run(s) in progress`
					: "daemon is running but idle status could not be confirmed";
			log(
				`[install-mac] Deferred restarting ${LAUNCHD_LABEL}: ${detail} (pass --force-restart-node to interrupt, or restart when idle).`,
			);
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

	// 3. Safe to apply plist update (if needed) and reload/kickstart launchd.
	if (updatedPlistContent !== null) {
		try {
			writeFile(plistPath, updatedPlistContent, "utf8");
			log(`[install-mac] Updated ${LAUNCHD_LABEL} plist to ${expectedCli}.`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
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
			const message = error instanceof Error ? error.message : String(error);
			log(`[install-mac] Warning: could not reload ${LAUNCHD_LABEL} (${message}); ${APP_BUNDLE_NAME} will reconcile it on launch.`);
			return { restarted: false, reason: "reload-failed", error: message };
		}
	}

	try {
		execFn("launchctl", ["kickstart", "-k", serviceTarget]);
		log(`[install-mac] Restarted ${LAUNCHD_LABEL} LaunchAgent (${serviceTarget}).`);
		return { restarted: true, serviceTarget };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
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

	if (platform !== "darwin") {
		throw new Error(`macOS installation must run on macOS (current platform: ${platform}).`);
	}

	if (verify) {
		log("[install-mac] Verifying source bundle signature...");
		execFn("codesign", ["--verify", "--deep", "--strict", sourcePath]);
	}

	// Stop both the installed bundle and any leftover unpacked source bundle so two instances
	// never contend for the same Chromium userData IndexedDB LevelDB lock.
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

	await installMacApp({
		source: parsed.source,
		dest: parsed.dest,
		arch: parsed.arch,
		launch: parsed.launch,
		verify: parsed.verify,
		restartNode: parsed.restartNode,
		forceRestartNode: parsed.forceRestartNode,
		dryRun: parsed.dryRun,
		...options,
	});
	return 0;
}

const isDirectExecution = process.argv[1] !== undefined && resolve(process.argv[1]) === DEFAULT_SCRIPT_PATH;
if (isDirectExecution) {
	main()
		.then((exitCode) => {
			process.exitCode = exitCode;
		})
		.catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[install-mac] Error: ${message}`);
			process.exitCode = 1;
		});
}
