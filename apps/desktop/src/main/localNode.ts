/**
 * Independent OS-service supervision for local `pika-node`, direct `$PIKA_NODE_HOME/clients.json`
 * (`0600`) `role: "admin"` bootstrap, PKCE `localJoinTicket` redemption, `⌘Q` survival policy,
 * and local `desktop: off|view|control` capability confirmation (RFC-004 Phase 3 & RFC-005 Phase 3).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants as fsConstants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { homedir, hostname, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
	type DesktopPolicy,
	type DesktopPolicyResult,
	type DesktopPolicySetOptions,
	type DesktopPolicyState,
	isValidDesktopPolicy,
	type LocalNodeActionResult,
	type LocalNodeAdminBootstrapResult,
	type LocalNodeClientTrustResult,
	type LocalNodeLingerInfo,
	type LocalNodeServicePlatform,
	type LocalNodeServiceSpec,
	type LocalNodeStatus,
	type RtcHelperInstallResult,
	type RtcHelperStatus,
	sanitizeClientLabel,
} from "../shared/ipc";
import { joinServerPath } from "./auth";
import { inspectRtcHelperApp, installRtcHelperApp } from "./rtcHelper";

export const LAUNCHD_LABEL = "com.pika.node";
export const SYSTEMD_UNIT_NAME = "pika-node.service";
export const WINDOWS_TASK_NAME = "PikaNode";
export const JOIN_SIGN_PREFIX = "pika-node/1 join";
export const LOCAL_JOIN_TICKET_RE = /^pkt_[A-Za-z0-9_-]{16,128}$/;
export const NODE_CREDENTIAL_RE = /^pkn_[A-Za-z0-9_-]{43}$/;

const LOCAL_NODE_SETTINGS_FILE = "local-node-settings.json";
const DESKTOP_CLIENT_IDENTITY_FILE = "client-identity.json";
const JOIN_RETRY_WINDOW_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRIES = 3;

const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export type ServiceExecFn = (cmd: string, args: string[]) => string | undefined;

export interface LocalNodePaths {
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
	leasesDir: string;
	agentDir: string;
	agentSessions: string;
	spoolDir: string;
}

export interface DaemonIdleProbeResult {
	running: boolean;
	confirmedIdle: boolean;
	activeRuns?: number;
	reason: "not-running" | "confirmed-idle" | "active-runs" | "active-runs-unknown";
}

export interface StoredP256Identity {
	version: 1;
	publicKey: string;
	privateKey: JsonWebKey;
}

export interface LoadedP256Identity {
	publicKey: CryptoKey;
	privateKey: CryptoKey;
	spki: Uint8Array;
	publicKeyBase64Url: string;
	fingerprint: string;
}

export interface LocalClientKey {
	fingerprint: string;
	publicKey: string;
	label: string;
	addedAt: number;
	role: "admin" | "member";
}

export interface LocalClientsFile {
	version: 1;
	clients: LocalClientKey[];
}

export interface LocalNodeSettings {
	stopLocalNodeOnQuit: boolean;
}

export interface LocalQuitResult {
	stopped: boolean;
	reason: "keep_running_on_quit" | "stopped_on_quit" | "unsupported_platform";
}

export interface LocalJoinBootstrapOptions {
	origin: string;
	basePath: string;
	localJoinTicket: string;
	nodeName?: string;
	clientLabel?: string;
	fetchFn?: typeof fetch;
	retryDelayMs?: number;
	maxRetries?: number;
}

export interface LocalJoinBootstrapResult {
	ok: boolean;
	nodeId?: string;
	nodeName?: string;
	adminClient?: LocalClientKey;
	ignoredHubAdminClient?: boolean;
	error?: string;
}

export interface LocalNodeControllerOptions {
	userDataDir: string;
	nodeHome?: string;
	homeDir?: string;
	binPath?: string;
	nodePath?: string;
	resourcesPath?: string;
	isPackaged?: boolean;
	devRepoRoot?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	user?: string;
	execFn?: ServiceExecFn;
	fetchFn?: typeof fetch;
	isPidAlive?: (pid: number) => boolean;
	probeSocket?: (socketPath: string) => Promise<{ reachable: boolean; activeRuns?: number }>;
	pathExists?: (filePath: string) => boolean;
	isExecutable?: (filePath: string) => boolean;
	rtcHelperInstallDir?: string;
	rtcHelperResourcesPath?: string;
	rtcHelperSourceAppPath?: string;
	rtcHelperSourceBinaryPath?: string;
}

export interface ResolvedLocalNodeRuntime {
	binPath: string;
	nodePath?: string;
	runnable: boolean;
	source: "explicit" | "env" | "runtime-link" | "bundled" | "workspace" | "path" | "fallback";
	error?: string;
}

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;
const POSIX_STANDARD_BINS = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function parseNodeSemver(raw: string): [number, number, number] | null {
	const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSupportedNodeVersion(raw: string): boolean {
	const parsed = parseNodeSemver(raw);
	if (!parsed) return false;
	const [major, minor] = parsed;
	return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
}

function isElectronBinaryPath(candidate: string): boolean {
	const normalized = candidate.replace(/\\/g, "/");
	if (normalized.includes(".app/Contents/MacOS/")) return true;
	const base = basename(normalized).toLowerCase();
	return base === "electron" || base === "electron.exe" || base === "pika" || base === "pika.exe";
}

function defaultIsExecutable(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) return false;
		if (process.platform !== "win32") {
			accessSync(filePath, fsConstants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

function compareSemverDesc(a: [number, number, number], b: [number, number, number]): number {
	return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
}

export function buildServicePathEnv(options: {
	homeDir: string;
	nodePath?: string;
	envPath?: string;
	platform?: NodeJS.Platform;
}): string {
	const platform = options.platform ?? process.platform;
	const sep = platform === "win32" ? ";" : ":";
	const parts: string[] = [];
	if (options.nodePath) {
		parts.push(dirname(options.nodePath));
	}
	if (platform !== "win32") {
		parts.push(join(options.homeDir, ".local", "bin"));
		parts.push(...POSIX_STANDARD_BINS);
	}
	if (options.envPath) {
		parts.push(...options.envPath.split(sep).filter(Boolean));
	}
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const part of parts) {
		const trimmed = part.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		deduped.push(trimmed);
	}
	return deduped.join(sep);
}

/**
 * Discovers a real Node.js (`>= 22.19.0`) binary suitable for `launchd`/`systemd` supervision.
 * Never returns an Electron binary because `FuseV1Options.RunAsNode` is disabled.
 */
export function resolveNodeExecutable(options: {
	explicitNodePath?: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	pikaNodeRootDir?: string;
	platform?: NodeJS.Platform;
	execFn?: ServiceExecFn;
	pathExists?: (filePath: string) => boolean;
	isExecutable?: (filePath: string) => boolean;
}): { nodePath?: string; error?: string } {
	if (options.explicitNodePath?.trim()) {
		return { nodePath: options.explicitNodePath.trim() };
	}

	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const execFn = options.execFn ?? defaultExec;
	const fileExists = options.pathExists ?? existsSync;
	const canExec = options.isExecutable ?? defaultIsExecutable;
	const exeName = platform === "win32" ? "node.exe" : "node";

	const candidates: string[] = [];
	const seen = new Set<string>();
	const pushCandidate = (candidate: string | undefined) => {
		const trimmed = candidate?.trim();
		if (!trimmed || seen.has(trimmed)) return;
		if (isElectronBinaryPath(trimmed)) return;
		seen.add(trimmed);
		candidates.push(trimmed);
	};

	pushCandidate(env.PIKA_NODE_NODE);

	if (options.pikaNodeRootDir) {
		const dotNodePath = join(options.pikaNodeRootDir, ".node-path");
		if (fileExists(dotNodePath)) {
			try {
				pushCandidate(readFileSync(dotNodePath, "utf8").trim());
			} catch {
				// Ignore unreadable .node-path.
			}
		}
	}

	if (env.PATH) {
		for (const dir of env.PATH.split(platform === "win32" ? ";" : delimiter)) {
			if (dir.trim()) pushCandidate(join(dir.trim(), exeName));
		}
	}

	if (platform !== "win32") {
		for (const dir of POSIX_STANDARD_BINS) {
			pushCandidate(join(dir, exeName));
		}
		pushCandidate(join(homeDir, ".volta", "bin", exeName));
		pushCandidate(join(homeDir, ".fnm", "current", "bin", exeName));
		pushCandidate(join(homeDir, ".local", "share", "mise", "shims", exeName));
		pushCandidate(join(homeDir, ".asdf", "shims", exeName));

		const nvmDir = join(homeDir, ".nvm", "versions", "node");
		if (fileExists(nvmDir)) {
			try {
				const versions = readdirSync(nvmDir)
					.map((entry) => ({ entry, semver: parseNodeSemver(entry) }))
					.filter((item): item is { entry: string; semver: [number, number, number] } => item.semver !== null)
					.sort((a, b) => compareSemverDesc(a.semver, b.semver));
				for (const item of versions) {
					pushCandidate(join(nvmDir, item.entry, "bin", exeName));
				}
			} catch {
				// Ignore unreadable nvm directory.
			}
		}
	}

	let foundTooOld: { path: string; version: string } | undefined;

	const checkCandidate = (candidate: string): string | undefined => {
		if (!canExec(candidate)) return undefined;
		const versionOut = execFn(candidate, ["-v"]);
		if (!versionOut) return undefined;
		if (isSupportedNodeVersion(versionOut)) return candidate;
		if (!foundTooOld) {
			foundTooOld = { path: candidate, version: versionOut.trim() };
		}
		return undefined;
	};

	for (const candidate of candidates) {
		const ok = checkCandidate(candidate);
		if (ok) return { nodePath: ok };
	}

	// Final fallback on POSIX: ask the user's login shell where `node` lives (handles custom PATH setups).
	if (platform !== "win32") {
		const shellPath = env.SHELL?.trim() || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
		const loginNode = execFn(shellPath, ["-lc", "command -v node"])?.trim().split(/\r?\n/).at(-1)?.trim();
		if (loginNode && isAbsolute(loginNode) && !seen.has(loginNode) && !isElectronBinaryPath(loginNode)) {
			const ok = checkCandidate(loginNode);
			if (ok) return { nodePath: ok };
		}
	}

	if (foundTooOld) {
		return {
			error: `Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required to run local pika-node (found ${foundTooOld.version} at ${foundTooOld.path}).`,
		};
	}
	return {
		error: `Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} was not found on this machine. Install Node.js (for example via Homebrew: brew install node) so local pika-node can start.`,
	};
}

function resolvePikaNodeEntryFromDir(rootDir: string, fileExists: (p: string) => boolean): { entry: string; packageDir: string; needsNode: boolean } | null {
	const nestedCli = join(rootDir, "packages", "pika-node", "src", "cli.ts");
	if (fileExists(nestedCli)) {
		return { entry: nestedCli, packageDir: join(rootDir, "packages", "pika-node"), needsNode: true };
	}
	const flatCli = join(rootDir, "src", "cli.ts");
	if (fileExists(flatCli)) {
		return { entry: flatCli, packageDir: rootDir, needsNode: true };
	}
	const nestedBin = join(rootDir, "packages", "pika-node", "bin", "pika-node");
	if (fileExists(nestedBin)) {
		return { entry: nestedBin, packageDir: join(rootDir, "packages", "pika-node"), needsNode: false };
	}
	const flatBin = join(rootDir, "bin", "pika-node");
	if (fileExists(flatBin)) {
		return { entry: flatBin, packageDir: rootDir, needsNode: false };
	}
	return null;
}

export function resolveLocalNodeRuntime(options: {
	explicitBinPath?: string;
	explicitNodePath?: string;
	nodeHome: string;
	homeDir: string;
	resourcesPath?: string;
	isPackaged?: boolean;
	devRepoRoot?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	execFn?: ServiceExecFn;
	pathExists?: (filePath: string) => boolean;
	isExecutable?: (filePath: string) => boolean;
}): ResolvedLocalNodeRuntime {
	if (options.explicitBinPath?.trim()) {
		return {
			binPath: options.explicitBinPath.trim(),
			...(options.explicitNodePath?.trim() ? { nodePath: options.explicitNodePath.trim() } : {}),
			runnable: true,
			source: "explicit",
		};
	}

	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const fileExists = options.pathExists ?? existsSync;
	const canExec = options.isExecutable ?? defaultIsExecutable;
	const execFn = options.execFn ?? defaultExec;

	const finalizeEntry = (
		entry: string,
		packageDir: string | undefined,
		needsNode: boolean,
		source: ResolvedLocalNodeRuntime["source"],
	): ResolvedLocalNodeRuntime => {
		// If a launcher script `.../bin/pika-node` has a sibling `../src/cli.ts`, prefer invoking Node + `src/cli.ts`
		// directly so `launchd` does not rely on `/bin/sh` or `PATH` to locate `node`.
		let targetEntry = entry;
		let targetNeedsNode = needsNode;
		let targetPackageDir = packageDir;
		if (!needsNode && basename(entry) === "pika-node") {
			const siblingCli = resolve(dirname(entry), "..", "src", "cli.ts");
			if (fileExists(siblingCli)) {
				targetEntry = siblingCli;
				targetNeedsNode = true;
				targetPackageDir = resolve(dirname(entry), "..");
			}
		}

		if (targetNeedsNode) {
			const resolvedNode = resolveNodeExecutable({
				explicitNodePath: options.explicitNodePath,
				env,
				homeDir: options.homeDir,
				pikaNodeRootDir: targetPackageDir,
				platform,
				execFn,
				pathExists: fileExists,
				isExecutable: canExec,
			});
			if (!resolvedNode.nodePath) {
				return {
					binPath: targetEntry,
					runnable: false,
					source,
					error: resolvedNode.error ?? "Node.js >= 22.19 is required to run local pika-node.",
				};
			}
			return {
				binPath: targetEntry,
				nodePath: resolvedNode.nodePath,
				runnable: true,
				source,
			};
		}

		return {
			binPath: targetEntry,
			...(options.explicitNodePath?.trim() ? { nodePath: options.explicitNodePath.trim() } : {}),
			runnable: true,
			source,
		};
	};

	// 1. Explicit env override (`PIKA_NODE_BIN`).
	const envBin = env.PIKA_NODE_BIN?.trim();
	if (envBin && fileExists(envBin)) {
		const isScript = /\.(ts|mjs|cjs|js)$/i.test(envBin);
		return finalizeEntry(envBin, isScript ? resolve(dirname(envBin), "..") : undefined, isScript, "env");
	}

	// 2. Upgraded runtime symlink (`$PIKA_NODE_HOME/runtime/current`).
	const runtimeLink = join(options.nodeHome, "runtime", "current");
	const fromRuntimeLink = resolvePikaNodeEntryFromDir(runtimeLink, fileExists);
	if (fromRuntimeLink) {
		return finalizeEntry(fromRuntimeLink.entry, fromRuntimeLink.packageDir, fromRuntimeLink.needsNode, "runtime-link");
	}

	// 3. Bundled runtime inside packaged Electron app (`Contents/Resources/pika-node`).
	if (options.resourcesPath) {
		const bundledDir = join(options.resourcesPath, "pika-node");
		const fromBundled = resolvePikaNodeEntryFromDir(bundledDir, fileExists);
		if (fromBundled) {
			return finalizeEntry(fromBundled.entry, fromBundled.packageDir, fromBundled.needsNode, "bundled");
		}
	}

	// 4. Monorepo dev fallback when unpackaged.
	if (!options.isPackaged && options.devRepoRoot) {
		const workspaceDir = join(options.devRepoRoot, "packages", "pika-node");
		const fromWorkspace = resolvePikaNodeEntryFromDir(workspaceDir, fileExists);
		if (fromWorkspace) {
			return finalizeEntry(fromWorkspace.entry, fromWorkspace.packageDir, fromWorkspace.needsNode, "workspace");
		}
	}

	// 5. Installed `pika-node` on PATH or standard user/Homebrew bin directories.
	const exeName = platform === "win32" ? "pika-node.exe" : "pika-node";
	const searchDirs = [
		...(env.PATH ? env.PATH.split(platform === "win32" ? ";" : delimiter).filter(Boolean) : []),
		...(platform !== "win32" ? [join(options.homeDir, ".local", "bin"), ...POSIX_STANDARD_BINS] : []),
	];
	const seenDirs = new Set<string>();
	for (const dir of searchDirs) {
		const trimmed = dir.trim();
		if (!trimmed || seenDirs.has(trimmed)) continue;
		seenDirs.add(trimmed);
		const candidate = join(trimmed, exeName);
		if (canExec(candidate)) {
			return finalizeEntry(candidate, undefined, false, "path");
		}
	}

	return {
		binPath: "pika-node",
		...(options.explicitNodePath?.trim() ? { nodePath: options.explicitNodePath.trim() } : {}),
		runnable: false,
		source: "fallback",
		error: "Local pika-node runtime was not found. Reinstall pika.app or install pika-node in PATH.",
	};
}

export function parseLaunchctlServicePid(output: string | undefined): number | undefined {
	if (typeof output !== "string" || output.trim().length === 0) return undefined;
	const dictMatch = /"PID"\s*=\s*([1-9]\d*)\s*;/.exec(output);
	if (dictMatch?.[1]) {
		const pid = Number.parseInt(dictMatch[1], 10);
		return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
	}
	return undefined;
}

const defaultExec: ServiceExecFn = (cmd, args) => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		return undefined;
	}
};

const defaultIsPidAlive = (pid: number): boolean => {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function escapeXml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function quoteSystemdArg(arg: string): string {
	if (/^[A-Za-z0-9_./:@+-]+$/.test(arg)) return arg;
	return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function toBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(encoded: string): Uint8Array | null {
	if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
	try {
		return new Uint8Array(Buffer.from(encoded, "base64url"));
	} catch {
		return null;
	}
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function writeAtomicFile(filePath: string, content: string, mode = 0o600): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(tmp, content, { encoding: "utf8", mode });
	try {
		chmodSync(tmp, mode);
	} catch {
		// Ignore chmod failures on non-POSIX filesystems.
	}
	renameSync(tmp, filePath);
}

export function resolveLocalNodePaths(nodeHome = process.env.PIKA_NODE_HOME?.trim() || join(homedir(), ".pika-node")): LocalNodePaths {
	const run = join(nodeHome, "run");
	const agentDir = join(nodeHome, "agent");
	return {
		home: nodeHome,
		run,
		socket: join(run, "daemon.sock"),
		pid: join(run, "daemon.pid"),
		state: join(run, "state.json"),
		daemonLog: join(nodeHome, "daemon.log"),
		logs: join(nodeHome, "logs"),
		config: join(nodeHome, "config.json"),
		identity: join(nodeHome, "identity.json"),
		clients: join(nodeHome, "clients.json"),
		pending: join(nodeHome, "pending.json"),
		leasesDir: join(run, "leases"),
		agentDir,
		agentSessions: join(agentDir, "sessions"),
		spoolDir: join(nodeHome, "pika"),
	};
}

const ACTIVE_AGENT_RUN_STATES = new Set(["running", "waiting_input", "waiting_approval", "queued"]);

export function probeLocalDaemonSocketIdle(socketPath: string, timeoutMs = 1_500): Promise<{ reachable: boolean; activeRuns?: number }> {
	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve({ reachable: false });
			return;
		}
		let settled = false;
		let buffer = "";
		let welcome: { activeRuns?: number } | undefined;
		let waitingForAgents = false;
		const reqId = `desktop_probe_${process.pid}_${Date.now()}`;
		const socket = connect(socketPath);
		const finish = (result: { reachable: boolean; activeRuns?: number }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(result);
		};
		const timer = setTimeout(() => {
			if (welcome) finish({ reachable: true, ...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}) });
			else finish({ reachable: false });
		}, timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", () => finish({ reachable: false }));
		socket.once("close", () => {
			if (welcome) finish({ reachable: true, ...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}) });
			else finish({ reachable: false });
		});
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "desktop", protocolVersion: 1 })}\n`);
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
					const activeRuns =
						typeof msg.activeRuns === "number" && Number.isSafeInteger(msg.activeRuns) && msg.activeRuns >= 0
							? msg.activeRuns
							: undefined;
					welcome = { ...(activeRuns !== undefined ? { activeRuns } : {}) };
					if (activeRuns !== undefined) {
						finish({ reachable: true, activeRuns });
						return;
					}
					waitingForAgents = true;
					socket.write(`${JSON.stringify({ type: "agent.list", id: reqId })}\n`);
					continue;
				}
				if (waitingForAgents && msg.type === "reply" && msg.id === reqId) {
					const agents = (msg.result as { agents?: Array<{ runState?: unknown }> } | undefined)?.agents;
					const activeRuns = Array.isArray(agents)
						? agents.filter((a) => typeof a?.runState === "string" && ACTIVE_AGENT_RUN_STATES.has(a.runState)).length
						: undefined;
					finish({ reachable: true, ...(activeRuns !== undefined ? { activeRuns } : {}) });
					return;
				}
			}
		});
	});
}

export function ensureLocalNodeDirs(paths: LocalNodePaths): void {
	for (const dir of [paths.home, paths.run, paths.logs, paths.leasesDir, paths.agentDir, paths.agentSessions, paths.spoolDir]) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(dir, 0o700);
		} catch {
			// Ignore chmod failures on non-POSIX filesystems.
		}
	}
}

/**
 * Mirrors `packages/pika-node/src/service.ts:detectServicePlatform`.
 */
export function detectLocalServicePlatform(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): LocalNodeServicePlatform {
	const resolvedPlatform = platform ?? process.platform;
	const resolvedEnv = env ?? process.env;

	if (
		(typeof resolvedEnv.container === "string" && resolvedEnv.container.trim().length > 0) ||
		resolvedEnv.PIKA_CONTAINER === "1" ||
		(typeof resolvedEnv.KUBERNETES_SERVICE_HOST === "string" && resolvedEnv.KUBERNETES_SERVICE_HOST.length > 0)
	) {
		return "container";
	}
	if (resolvedPlatform === "linux" && existsSync("/.dockerenv")) {
		return "container";
	}
	if (resolvedPlatform === "darwin") return "darwin";
	if (resolvedPlatform === "linux") return "linux";
	if (resolvedPlatform === "win32") return "win32";
	return "container";
}

/**
 * Checks whether `systemd` user lingering is enabled via `loginctl show-user <user> -p Linger`.
 */
export function checkLinuxLinger(user?: string, execFn?: ServiceExecFn): LocalNodeLingerInfo {
	let targetUser = user;
	if (!targetUser) {
		try {
			targetUser = process.env.USER || userInfo().username;
		} catch {
			targetUser = process.env.USER || "";
		}
	}
	if (!targetUser) {
		return { status: "unknown" };
	}

	const run = execFn ?? defaultExec;
	const output = run("loginctl", ["show-user", targetUser, "-p", "Linger"]);
	if (output === undefined) {
		return { status: "unknown" };
	}

	const match = /^\s*Linger\s*=\s*(yes|no)\s*$/im.exec(output);
	if (!match?.[1]) {
		return { status: "unknown" };
	}
	if (match[1].toLowerCase() === "yes") {
		return { status: "enabled" };
	}
	return {
		status: "disabled",
		guidance: `Run: loginctl enable-linger ${targetUser}`,
	};
}

/**
 * Renders the macOS LaunchAgent plist (`com.pika.node`) aligned with `packages/pika-node/src/service.ts`.
 */
export function renderLaunchdPlist(options: {
	paths: LocalNodePaths;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	pathEnv?: string;
}): string {
	const args = options.nodePath ? [options.nodePath, options.binPath, "run"] : [options.binPath, "run"];
	const argLines = args.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`).join("\n");
	const envEntries: Array<[string, string]> = [["PIKA_NODE_HOME", options.paths.home]];
	if (options.homeDir) {
		envEntries.push(["HOME", options.homeDir]);
	}
	const resolvedPath =
		options.pathEnv ??
		buildServicePathEnv({
			homeDir: options.homeDir ?? homedir(),
			nodePath: options.nodePath,
			platform: "darwin",
		});
	if (resolvedPath) {
		envEntries.push(["PATH", resolvedPath]);
	}
	const envLines = envEntries
		.map(([key, value]) => `\t\t<key>${escapeXml(key)}</key>\n\t\t<string>${escapeXml(value)}</string>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${argLines}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envLines}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>StandardOutPath</key>
\t<string>${escapeXml(options.paths.daemonLog)}</string>
\t<key>StandardErrorPath</key>
\t<string>${escapeXml(options.paths.daemonLog)}</string>
</dict>
</plist>
`;
}

/**
 * Renders the Linux `systemd --user` unit (`pika-node.service`) aligned with `packages/pika-node/src/service.ts`.
 */
export function renderSystemdUnit(options: { paths: LocalNodePaths; binPath: string; nodePath?: string }): string {
	const execParts = options.nodePath
		? [quoteSystemdArg(options.nodePath), quoteSystemdArg(options.binPath), "run"]
		: [quoteSystemdArg(options.binPath), "run"];
	const envLine = options.paths.home.includes(" ")
		? `Environment="PIKA_NODE_HOME=${options.paths.home.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
		: `Environment=PIKA_NODE_HOME=${options.paths.home}`;
	return `[Unit]
Description=Pika Node Daemon
After=network-online.target

[Service]
Type=simple
ExecStart=${execParts.join(" ")}
Restart=always
RestartSec=2
${envLine}

[Install]
WantedBy=default.target
`;
}

/**
 * Builds `schtasks /CREATE /F /SC ONLOGON /TN PikaNode /TR ...` arguments aligned with `packages/pika-node/src/service.ts`.
 */
export function renderWindowsSchtasksArgs(options: { paths: LocalNodePaths; binPath: string; nodePath?: string }): string[] {
	const taskRun = options.nodePath ? `"${options.nodePath}" "${options.binPath}" run` : `"${options.binPath}" run`;
	return ["/CREATE", "/F", "/SC", "ONLOGON", "/TN", WINDOWS_TASK_NAME, "/TR", taskRun];
}

export function buildLocalServiceSpec(options: {
	paths: LocalNodePaths;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	user?: string;
	execFn?: ServiceExecFn;
}): LocalNodeServiceSpec {
	const servicePlatform = detectLocalServicePlatform(options.platform, options.env);
	const resolvedHome = options.homeDir ?? homedir();

	if (servicePlatform === "darwin") {
		const targetPath = join(resolvedHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
		return {
			platform: "darwin",
			targetPath,
			content: renderLaunchdPlist({
				paths: options.paths,
				binPath: options.binPath,
				nodePath: options.nodePath,
				homeDir: resolvedHome,
				pathEnv: buildServicePathEnv({
					homeDir: resolvedHome,
					nodePath: options.nodePath,
					envPath: options.env?.PATH,
					platform: "darwin",
				}),
			}),
			commands: [`launchctl unload ${targetPath}`, `launchctl load -w ${targetPath}`],
			lingerStatus: "not_applicable",
		};
	}

	if (servicePlatform === "linux") {
		const targetPath = join(resolvedHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
		const linger = checkLinuxLinger(options.user, options.execFn);
		return {
			platform: "linux",
			targetPath,
			content: renderSystemdUnit(options),
			commands: ["systemctl --user daemon-reload", `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`],
			lingerStatus: linger.status,
			...(linger.guidance ? { lingerGuidance: linger.guidance } : {}),
		};
	}

	if (servicePlatform === "win32") {
		const args = renderWindowsSchtasksArgs(options);
		const command = `schtasks ${args.join(" ")}`;
		return {
			platform: "win32",
			content: `${command}\n`,
			commands: [command],
			lingerStatus: "not_applicable",
		};
	}

	const runCmd = options.nodePath
		? `PIKA_NODE_HOME=${options.paths.home} ${options.nodePath} ${options.binPath} run`
		: `PIKA_NODE_HOME=${options.paths.home} ${options.binPath} run`;
	return {
		platform: "container",
		content: `# Container environment detected; run pika-node in the foreground under your container supervisor:\n${runCmd}\n`,
		commands: [runCmd],
		lingerStatus: "not_applicable",
	};
}

/**
 * Computes `SHA-256("pika-node/1 join" || pktSecret || nodeSpkiBytes)` matching
 * `packages/pika-node/src/join.ts` and `crates/pika-backend/src/nodes_v2.rs`.
 */
export function buildLocalJoinSigningPayload(pktSecret: string, nodeSpkiBytes: Uint8Array): Uint8Array {
	const digest = createHash("sha256").update(JOIN_SIGN_PREFIX, "utf8").update(pktSecret, "utf8").update(nodeSpkiBytes).digest();
	return new Uint8Array(digest);
}

async function importStoredIdentity(stored: StoredP256Identity): Promise<LoadedP256Identity> {
	if (stored?.version !== 1 || typeof stored.publicKey !== "string" || !stored.privateKey) {
		throw new Error("invalid stored P-256 identity");
	}
	const spki = fromBase64Url(stored.publicKey);
	if (!spki || spki.length === 0) {
		throw new Error("invalid stored P-256 SPKI");
	}
	const subtle = globalThis.crypto.subtle;
	const spkiBuf = new Uint8Array(spki);
	const publicKey = await subtle.importKey("spki", spkiBuf, ECDSA_P256, true, ["verify"]);
	const privateKey = await subtle.importKey("jwk", stored.privateKey, ECDSA_P256, false, ["sign"]);
	const probe = new TextEncoder().encode("pika-node/1 identity-check");
	const sig = await subtle.sign(ECDSA_SIGN, privateKey, probe);
	const valid = await subtle.verify(ECDSA_SIGN, publicKey, sig, probe);
	if (!valid) {
		throw new Error("stored P-256 identity keypair mismatch");
	}
	return {
		publicKey,
		privateKey,
		spki: spkiBuf,
		publicKeyBase64Url: stored.publicKey,
		fingerprint: sha256Hex(spkiBuf),
	};
}

export async function loadOrCreateP256Identity(identityPath: string): Promise<LoadedP256Identity> {
	if (existsSync(identityPath)) {
		const raw = JSON.parse(readFileSync(identityPath, "utf8")) as StoredP256Identity;
		return importStoredIdentity(raw);
	}
	const subtle = globalThis.crypto.subtle;
	const pair = await subtle.generateKey(ECDSA_P256, true, ["sign", "verify"]);
	const spki = new Uint8Array(await subtle.exportKey("spki", pair.publicKey));
	const jwk = await subtle.exportKey("jwk", pair.privateKey);
	const stored: StoredP256Identity = {
		version: 1,
		publicKey: toBase64Url(spki),
		privateKey: jwk,
	};
	writeAtomicFile(identityPath, `${JSON.stringify(stored)}\n`, 0o600);
	// Reload so privateKey is non-extractable in memory.
	return importStoredIdentity(stored);
}

export async function signLocalJoinTicket(identity: LoadedP256Identity, pktSecret: string): Promise<string> {
	const payload = buildLocalJoinSigningPayload(pktSecret, identity.spki);
	const sig = await globalThis.crypto.subtle.sign(ECDSA_SIGN, identity.privateKey, new Uint8Array(payload));
	return toBase64Url(new Uint8Array(sig));
}

export function readLocalClientsFile(clientsPath: string): LocalClientsFile {
	if (!existsSync(clientsPath)) {
		return { version: 1, clients: [] };
	}
	const raw = JSON.parse(readFileSync(clientsPath, "utf8")) as Partial<LocalClientsFile> & Record<string, unknown>;
	if (raw?.version !== 1 || !Array.isArray(raw.clients)) {
		throw new Error(`${clientsPath}: expected { "version": 1, "clients": [...] }`);
	}
	return {
		...raw,
		version: 1,
		clients: raw.clients.map((entry) => ({
			...(entry && typeof entry === "object" ? entry : {}),
			fingerprint: String(entry.fingerprint),
			publicKey: String(entry.publicKey),
			label: String(entry.label),
			addedAt: typeof entry.addedAt === "number" ? entry.addedAt : Date.now(),
			role: entry.role === "admin" ? "admin" : "member",
		})),
	};
}

/**
 * Atomically upserts a local `ClientKey` into `$PIKA_NODE_HOME/clients.json` with mode `0600`,
 * preserving all other existing allowed clients and unknown optional fields.
 */
export function upsertLocalClient(clientsPath: string, entry: LocalClientKey): LocalClientKey {
	const file = readLocalClientsFile(clientsPath);
	const existing = file.clients.find((row) => row.fingerprint === entry.fingerprint);
	const normalized: LocalClientKey = {
		...(existing ?? {}),
		fingerprint: entry.fingerprint,
		publicKey: entry.publicKey,
		label: entry.label,
		addedAt: entry.addedAt,
		role: entry.role === "admin" ? "admin" : "member",
	};
	file.clients = [...file.clients.filter((row) => row.fingerprint !== normalized.fingerprint), normalized];
	writeAtomicFile(clientsPath, `${JSON.stringify(file, null, 2)}\n`, 0o600);
	return normalized;
}

interface RawNodeConfig {
	version?: unknown;
	server?: { url?: unknown; credential?: unknown };
	desktop?: unknown;
	rtcHelperPath?: unknown;
	[key: string]: unknown;
}

function readNodeConfigRaw(configPath: string): Record<string, unknown> {
	if (!existsSync(configPath)) {
		return { version: 1 };
	}
	const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`${configPath}: expected a JSON object`);
	}
	const obj = { ...(raw as RawNodeConfig) };
	if (obj.version !== 1) {
		throw new Error(`${configPath}: expected { "version": 1, ... }`);
	}
	return obj;
}

function writeNodeConfigRaw(configPath: string, config: Record<string, unknown>): void {
	writeAtomicFile(configPath, `${JSON.stringify({ ...config, version: 1 }, null, 2)}\n`, 0o600);
}

interface RawJoinResponse {
	nodeId?: unknown;
	name?: unknown;
	nodeName?: unknown;
	token?: unknown;
	credential?: unknown;
	adminClient?: unknown;
	node?: { id?: unknown; name?: unknown };
	error?: unknown;
	message?: unknown;
}

/**
 * Supervises the user's local `pika-node` as an independent user-level OS service,
 * manages `stopLocalNodeOnQuit` (default `false` so `⌘Q` leaves active runs alive),
 * bootstraps Electron's own P-256 `admin` key directly into local `$PIKA_NODE_HOME/clients.json`,
 * redeems PKCE `localJoinTicket`s, and manages local `desktop` policy + `PikaRtcHelper.app`.
 */
export class LocalNodeController {
	private readonly userDataDir: string;
	private readonly paths: LocalNodePaths;
	private readonly homeDir: string;
	private readonly explicitBinPath?: string;
	private readonly explicitNodePath?: string;
	private readonly resourcesPath?: string;
	private readonly isPackaged: boolean;
	private readonly devRepoRoot?: string;
	private readonly platform: NodeJS.Platform;
	private readonly env: NodeJS.ProcessEnv;
	private readonly user?: string;
	private readonly execFn: ServiceExecFn;
	private readonly fetchFn: typeof fetch;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly probeSocket: (socketPath: string) => Promise<{ reachable: boolean; activeRuns?: number }>;
	private readonly pathExists: (filePath: string) => boolean;
	private readonly isExecutable: (filePath: string) => boolean;
	private readonly rtcHelperInstallDir?: string;
	private readonly rtcHelperResourcesPath?: string;
	private readonly rtcHelperSourceAppPath?: string;
	private readonly rtcHelperSourceBinaryPath?: string;
	private cachedRuntime?: ResolvedLocalNodeRuntime;
	private lastStartError?: string;

	constructor(options: LocalNodeControllerOptions) {
		this.userDataDir = options.userDataDir;
		this.homeDir = options.homeDir ?? homedir();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.user = options.user;
		this.paths = resolveLocalNodePaths(options.nodeHome ?? (this.env.PIKA_NODE_HOME?.trim() || join(this.homeDir, ".pika-node")));
		this.explicitBinPath = options.binPath;
		this.explicitNodePath = options.nodePath;
		this.resourcesPath = options.resourcesPath ?? options.rtcHelperResourcesPath;
		this.isPackaged = options.isPackaged ?? false;
		this.devRepoRoot = options.devRepoRoot;
		this.execFn = options.execFn ?? defaultExec;
		this.fetchFn = options.fetchFn ?? globalThis.fetch;
		this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
		this.probeSocket = options.probeSocket ?? probeLocalDaemonSocketIdle;
		this.pathExists = options.pathExists ?? existsSync;
		this.isExecutable = options.isExecutable ?? defaultIsExecutable;
		this.rtcHelperInstallDir = options.rtcHelperInstallDir;
		this.rtcHelperResourcesPath = options.rtcHelperResourcesPath ?? options.resourcesPath;
		this.rtcHelperSourceAppPath = options.rtcHelperSourceAppPath;
		this.rtcHelperSourceBinaryPath = options.rtcHelperSourceBinaryPath;
	}

	resolveRuntime(forceRefresh = false): ResolvedLocalNodeRuntime {
		if (!forceRefresh && this.cachedRuntime?.runnable) {
			if (this.cachedRuntime.source === "explicit" || this.pathExists(this.cachedRuntime.binPath)) {
				return this.cachedRuntime;
			}
		}
		const resolved = resolveLocalNodeRuntime({
			explicitBinPath: this.explicitBinPath,
			explicitNodePath: this.explicitNodePath,
			nodeHome: this.paths.home,
			homeDir: this.homeDir,
			resourcesPath: this.resourcesPath,
			isPackaged: this.isPackaged,
			devRepoRoot: this.devRepoRoot,
			env: this.env,
			platform: this.platform,
			execFn: this.execFn,
			pathExists: this.pathExists,
			isExecutable: this.isExecutable,
		});
		this.cachedRuntime = resolved;
		return resolved;
	}

	getNodeHome(): string {
		return this.paths.home;
	}

	getPaths(): LocalNodePaths {
		return { ...this.paths };
	}

	getClientIdentityPath(): string {
		return join(this.userDataDir, DESKTOP_CLIENT_IDENTITY_FILE);
	}

	getSettingsPath(): string {
		return join(this.userDataDir, LOCAL_NODE_SETTINGS_FILE);
	}

	getStopLocalNodeOnQuit(): boolean {
		const settingsPath = this.getSettingsPath();
		if (!existsSync(settingsPath)) return false;
		try {
			const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Partial<LocalNodeSettings>;
			return parsed.stopLocalNodeOnQuit === true;
		} catch {
			return false;
		}
	}

	setStopLocalNodeOnQuit(enabled: boolean): boolean {
		const value = Boolean(enabled);
		const payload: LocalNodeSettings = { stopLocalNodeOnQuit: value };
		writeAtomicFile(this.getSettingsPath(), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
		return value;
	}

	getServiceSpec(runtime: ResolvedLocalNodeRuntime = this.resolveRuntime()): LocalNodeServiceSpec {
		return buildLocalServiceSpec({
			paths: this.paths,
			binPath: runtime.binPath,
			nodePath: runtime.nodePath,
			homeDir: this.homeDir,
			platform: this.platform,
			env: this.env,
			user: this.user,
			execFn: this.execFn,
		});
	}

	getLingerStatus(): LocalNodeLingerInfo {
		const servicePlatform = detectLocalServicePlatform(this.platform, this.env);
		if (servicePlatform !== "linux") {
			return { status: "not_applicable" };
		}
		return checkLinuxLinger(this.user, this.execFn);
	}

	getRtcHelperStatus(): RtcHelperStatus {
		return inspectRtcHelperApp({
			homeDir: this.homeDir,
			installDir: this.rtcHelperInstallDir,
			platform: this.platform,
		});
	}

	installRtcHelper(): RtcHelperInstallResult {
		return installRtcHelperApp({
			sourceAppPath: this.rtcHelperSourceAppPath,
			sourceBinaryPath: this.rtcHelperSourceBinaryPath,
			resourcesPath: this.rtcHelperResourcesPath,
			installDir: this.rtcHelperInstallDir,
			homeDir: this.homeDir,
			platform: this.platform,
			nodeHome: this.paths.home,
			updateNodeConfig: true,
		});
	}

	private readDaemonPid(): number | undefined {
		if (!existsSync(this.paths.pid)) return undefined;
		try {
			const raw = readFileSync(this.paths.pid, "utf8").trim();
			const pid = Number.parseInt(raw, 10);
			return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
		} catch {
			return undefined;
		}
	}

	private isServiceInstalled(spec: LocalNodeServiceSpec): boolean {
		if (spec.targetPath) {
			return existsSync(spec.targetPath);
		}
		if (spec.platform === "win32") {
			return this.execFn("schtasks", ["/QUERY", "/TN", WINDOWS_TASK_NAME]) !== undefined;
		}
		return false;
	}

	private detectRunningPid(spec: LocalNodeServiceSpec, daemonPid: number | undefined): number | undefined {
		if (daemonPid !== undefined && this.isPidAlive(daemonPid)) {
			return daemonPid;
		}
		if (spec.platform === "darwin") {
			const out = this.execFn("launchctl", ["list", LAUNCHD_LABEL]);
			return parseLaunchctlServicePid(out);
		}
		return undefined;
	}

	private isServiceRunning(spec: LocalNodeServiceSpec, pid: number | undefined): boolean {
		if (this.detectRunningPid(spec, pid) !== undefined) {
			return true;
		}
		if (spec.platform === "linux") {
			const out = this.execFn("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]);
			return typeof out === "string" && out.trim() === "active";
		}
		return false;
	}

	private readConfiguredAdminFingerprint(): string | undefined {
		const idPath = this.getClientIdentityPath();
		if (!existsSync(idPath)) return undefined;
		try {
			const stored = JSON.parse(readFileSync(idPath, "utf8")) as Partial<StoredP256Identity>;
			if (typeof stored.publicKey !== "string") return undefined;
			const spki = fromBase64Url(stored.publicKey);
			if (!spki || spki.length === 0) return undefined;
			return sha256Hex(spki);
		} catch {
			return undefined;
		}
	}

	private readLocalNodeIdentitySummary(): { publicKey: string; fingerprint: string } | undefined {
		if (!existsSync(this.paths.identity)) return undefined;
		try {
			const stored = JSON.parse(readFileSync(this.paths.identity, "utf8")) as Partial<StoredP256Identity>;
			if (stored.version !== 1 || typeof stored.publicKey !== "string") return undefined;
			const spki = fromBase64Url(stored.publicKey);
			if (!spki || spki.length === 0) return undefined;
			return {
				publicKey: stored.publicKey,
				fingerprint: sha256Hex(spki),
			};
		} catch {
			return undefined;
		}
	}

	private readRegisteredServerUrl(): string | undefined {
		if (!existsSync(this.paths.config)) return undefined;
		try {
			const raw = readNodeConfigRaw(this.paths.config);
			const srv = raw.server as { url?: unknown; credential?: unknown } | undefined;
			if (typeof srv?.url === "string" && typeof srv?.credential === "string" && NODE_CREDENTIAL_RE.test(srv.credential)) {
				return srv.url.replace(/\/+$/, "");
			}
		} catch {
			// Ignore unreadable config.
		}
		return undefined;
	}

	/**
	 * Returns true when local `$PIKA_NODE_HOME/config.json` already has a valid `pkn_` credential
	 * registered against the same server URL so desktop re-pairing does not re-enroll a duplicate node.
	 */
	isRegisteredForServer(serverUrl: string): boolean {
		const registered = this.readRegisteredServerUrl();
		if (!registered) return false;
		return registered === serverUrl.trim().replace(/\/+$/, "");
	}

	private reloadLaunchdService(targetPath: string): void {
		this.execFn("launchctl", ["unload", targetPath]);
		const loaded = this.execFn("launchctl", ["load", "-w", targetPath]);
		if (loaded === undefined) {
			const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (uid !== undefined) {
				this.execFn("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
				this.execFn("launchctl", ["bootstrap", `gui/${uid}`, targetPath]);
				this.execFn("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
				return;
			}
		}
		this.execFn("launchctl", ["start", LAUNCHD_LABEL]);
	}

	getDesktopPolicy(): DesktopPolicyState {
		let policy: DesktopPolicy = "off";
		if (existsSync(this.paths.config)) {
			try {
				const raw = readNodeConfigRaw(this.paths.config);
				if (isValidDesktopPolicy(raw.desktop)) {
					policy = raw.desktop;
				}
			} catch {
				policy = "off";
			}
		}
		return {
			policy,
			configPath: this.paths.config,
			rtcHelper: this.getRtcHelperStatus(),
		};
	}

	/**
	 * Updates `desktop: "off" | "view" | "control"` inside `$PIKA_NODE_HOME/config.json` (`0600`).
	 * Requires explicit local confirmation (`options.confirmed === true`) per RFC-005 §3.3.
	 */
	setDesktopPolicy(policy: unknown, options?: DesktopPolicySetOptions): DesktopPolicyResult {
		const current = this.getDesktopPolicy();
		if (!isValidDesktopPolicy(policy)) {
			return {
				ok: false,
				policy: current.policy,
				error: 'Invalid desktop policy. Expected "off", "view", or "control".',
				rtcHelper: current.rtcHelper,
			};
		}
		if (options?.confirmed !== true) {
			return {
				ok: false,
				policy: current.policy,
				error: "Explicit local confirmation is required before changing the desktop capability policy.",
				rtcHelper: current.rtcHelper,
			};
		}

		try {
			ensureLocalNodeDirs(this.paths);
			const config = readNodeConfigRaw(this.paths.config);
			config.desktop = policy;
			if (
				(policy === "view" || policy === "control") &&
				current.rtcHelper.supported &&
				current.rtcHelper.installed &&
				typeof config.rtcHelperPath !== "string"
			) {
				config.rtcHelperPath = current.rtcHelper.binaryPath;
			}
			writeNodeConfigRaw(this.paths.config, config);
			return {
				ok: true,
				policy,
				rtcHelper: this.getRtcHelperStatus(),
			};
		} catch (err) {
			return {
				ok: false,
				policy: current.policy,
				error: err instanceof Error ? err.message : String(err),
				rtcHelper: current.rtcHelper,
			};
		}
	}

	getStatus(): LocalNodeStatus {
		const runtime = this.resolveRuntime();
		const spec = this.getServiceSpec(runtime);
		const daemonPid = this.readDaemonPid();
		const installed = this.isServiceInstalled(spec);
		const detectedPid = this.detectRunningPid(spec, daemonPid);
		const running = detectedPid !== undefined || this.isServiceRunning(spec, daemonPid);
		const desktop = this.getDesktopPolicy();

		const serverUrl = this.readRegisteredServerUrl();
		const nodeRegistered = serverUrl !== undefined;
		const nodeIdentity = this.readLocalNodeIdentitySummary();
		const adminKeyFingerprint = this.readConfiguredAdminFingerprint();
		const effectiveStartError = this.lastStartError ?? (!runtime.runnable ? runtime.error : undefined);

		return {
			installed,
			running,
			...(detectedPid !== undefined && running ? { pid: detectedPid } : {}),
			nodeHome: this.paths.home,
			platform: spec.platform,
			...(spec.targetPath ? { servicePath: spec.targetPath } : {}),
			lingerStatus: spec.lingerStatus,
			...(spec.lingerGuidance ? { lingerGuidance: spec.lingerGuidance } : {}),
			stopLocalNodeOnQuit: this.getStopLocalNodeOnQuit(),
			desktopPolicy: desktop.policy,
			...(serverUrl ? { serverUrl } : {}),
			nodeRegistered,
			...(nodeIdentity ? { nodePublicKey: nodeIdentity.publicKey, nodeFingerprint: nodeIdentity.fingerprint } : {}),
			...(adminKeyFingerprint ? { adminKeyFingerprint } : {}),
			...(runtime.runnable ? { binPath: runtime.binPath } : {}),
			...(runtime.nodePath ? { nodePath: runtime.nodePath } : {}),
			...(effectiveStartError && !running ? { startError: effectiveStartError } : {}),
			rtcHelper: desktop.rtcHelper,
		};
	}

	/**
	 * Fail-closed daemon idle confirmation shared with `install-mac.mjs` (`COMPATIBILITY.md` §1.5).
	 * Queries `daemon.sock` (`welcome.activeRuns` or `agent.list` fallback), falls back to `run/state.json`
	 * only when explicit numeric `activeRuns` matches the live PID, and fails closed when a live daemon's
	 * idle status cannot be confirmed.
	 */
	async confirmDaemonIdle(spec: LocalNodeServiceSpec = this.getServiceSpec(), knownPid?: number): Promise<DaemonIdleProbeResult> {
		const daemonPid = knownPid ?? this.readDaemonPid();
		const detectedPid = this.detectRunningPid(spec, daemonPid);
		const running = detectedPid !== undefined || this.isServiceRunning(spec, daemonPid);

		const sock = await this.probeSocket(this.paths.socket);
		if (sock.reachable) {
			if (typeof sock.activeRuns === "number" && Number.isSafeInteger(sock.activeRuns) && sock.activeRuns >= 0) {
				return {
					running: true,
					confirmedIdle: sock.activeRuns === 0,
					activeRuns: sock.activeRuns,
					reason: sock.activeRuns === 0 ? "confirmed-idle" : "active-runs",
				};
			}
			return { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
		}

		if (!running) {
			return { running: false, confirmedIdle: true, activeRuns: 0, reason: "not-running" };
		}

		if (existsSync(this.paths.state)) {
			try {
				const raw = JSON.parse(readFileSync(this.paths.state, "utf8")) as Record<string, unknown>;
				const statePid = typeof raw?.pid === "number" && Number.isSafeInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined;
				const activeRuns =
					typeof raw?.activeRuns === "number" && Number.isSafeInteger(raw.activeRuns) && raw.activeRuns >= 0
						? raw.activeRuns
						: undefined;
				if (
					statePid !== undefined &&
					this.isPidAlive(statePid) &&
					(detectedPid === undefined || statePid === detectedPid) &&
					activeRuns !== undefined
				) {
					return {
						running: true,
						confirmedIdle: activeRuns === 0,
						activeRuns,
						reason: activeRuns === 0 ? "confirmed-idle" : "active-runs",
					};
				}
			} catch {
				// Fall through to fail-closed unconfirmed-idle.
			}
		}

		return { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
	}

	async installService(options: { dryRun?: boolean; forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (options.dryRun) {
			return { ok: true, status: this.getStatus(), spec };
		}
		if (!runtime.runnable) {
			const error = runtime.error ?? "Local pika-node runtime was not found.";
			this.lastStartError = error;
			return { ok: false, error, status: this.getStatus(), spec };
		}

		const runningPid = this.detectRunningPid(spec, this.readDaemonPid());
		if ((runningPid !== undefined || this.isServiceRunning(spec, runningPid)) && !options.forceRestart) {
			const idle = await this.confirmDaemonIdle(spec, runningPid);
			if (!idle.confirmedIdle) {
				this.lastStartError = undefined;
				return {
					ok: true,
					deferredRestart: true,
					deferredReason: idle.reason,
					status: this.getStatus(),
					spec,
				};
			}
		}

		try {
			ensureLocalNodeDirs(this.paths);
			if (spec.platform === "darwin" && spec.targetPath) {
				mkdirSync(dirname(spec.targetPath), { recursive: true });
				writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
				this.reloadLaunchdService(spec.targetPath);
			} else if (spec.platform === "linux" && spec.targetPath) {
				mkdirSync(dirname(spec.targetPath), { recursive: true });
				writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
				this.execFn("systemctl", ["--user", "daemon-reload"]);
				this.execFn("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn(
					"schtasks",
					renderWindowsSchtasksArgs({ paths: this.paths, binPath: runtime.binPath, nodePath: runtime.nodePath }),
				);
			}
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			this.lastStartError = error;
			return {
				ok: false,
				error,
				status: this.getStatus(),
				spec,
			};
		}
	}

	async start(options: { forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (!runtime.runnable) {
			const error = runtime.error ?? "Local pika-node runtime was not found.";
			this.lastStartError = error;
			return { ok: false, error, status: this.getStatus(), spec };
		}

		try {
			ensureLocalNodeDirs(this.paths);
			const runningPid = this.detectRunningPid(spec, this.readDaemonPid());
			const running = runningPid !== undefined || this.isServiceRunning(spec, runningPid);
			if (spec.platform === "darwin" && spec.targetPath) {
				let needsRewrite = !existsSync(spec.targetPath);
				if (!needsRewrite) {
					try {
						needsRewrite = readFileSync(spec.targetPath, "utf8") !== spec.content;
					} catch {
						needsRewrite = true;
					}
				}
				if (needsRewrite) {
					if (running && !options.forceRestart) {
						const idle = await this.confirmDaemonIdle(spec, runningPid);
						if (!idle.confirmedIdle) {
							this.lastStartError = undefined;
							return { ok: true, deferredRestart: true, deferredReason: idle.reason, status: this.getStatus(), spec };
						}
					}
					mkdirSync(dirname(spec.targetPath), { recursive: true });
					writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
					this.reloadLaunchdService(spec.targetPath);
				} else {
					const loaded = this.execFn("launchctl", ["load", "-w", spec.targetPath]);
					if (loaded === undefined) {
						const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
						if (uid !== undefined) {
							this.execFn("launchctl", ["bootstrap", `gui/${uid}`, spec.targetPath]);
							if (!running || options.forceRestart) {
								this.execFn("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
							}
						}
					} else {
						this.execFn("launchctl", ["start", LAUNCHD_LABEL]);
					}
				}
			} else if (spec.platform === "linux" && spec.targetPath) {
				let needsRewrite = !existsSync(spec.targetPath);
				if (!needsRewrite) {
					try {
						needsRewrite = readFileSync(spec.targetPath, "utf8") !== spec.content;
					} catch {
						needsRewrite = true;
					}
				}
				if (needsRewrite) {
					if (running && !options.forceRestart) {
						const idle = await this.confirmDaemonIdle(spec, runningPid);
						if (!idle.confirmedIdle) {
							this.lastStartError = undefined;
							return { ok: true, deferredRestart: true, deferredReason: idle.reason, status: this.getStatus(), spec };
						}
					}
					mkdirSync(dirname(spec.targetPath), { recursive: true });
					writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
					this.execFn("systemctl", ["--user", "daemon-reload"]);
				}
				this.execFn("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", ["/RUN", "/TN", WINDOWS_TASK_NAME]);
			}
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			this.lastStartError = error;
			return {
				ok: false,
				error,
				status: this.getStatus(),
				spec,
			};
		}
	}

	/**
	 * Ensures the local `pika-node` OS service is installed with up-to-date paths and running.
	 * Leaves an already-running daemon untouched when config matches OR when active runs exist /
	 * idle status cannot be confirmed (`COMPATIBILITY.md` §1.5), so active sessions are never interrupted.
	 */
	async ensureRunning(
		options: { requireRegistered?: boolean; expectedServerUrl?: string; forceRestart?: boolean } = {},
	): Promise<LocalNodeActionResult> {
		const requireRegistered = options.requireRegistered ?? true;
		const registeredUrl = this.readRegisteredServerUrl();
		if (requireRegistered && !registeredUrl) {
			return {
				ok: false,
				error: "Local pika-node is not registered with a server yet.",
				status: this.getStatus(),
			};
		}
		if (options.expectedServerUrl && registeredUrl) {
			const expected = options.expectedServerUrl.trim().replace(/\/+$/, "");
			if (expected && registeredUrl !== expected) {
				return {
					ok: false,
					error: `Local pika-node is registered to ${registeredUrl}, not ${expected}.`,
					status: this.getStatus(),
				};
			}
		}

		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (spec.platform === "container") {
			return { ok: false, error: "OS service supervision is unavailable in a container environment.", status: this.getStatus(), spec };
		}
		if (!runtime.runnable) {
			const error = runtime.error ?? "Local pika-node runtime was not found.";
			this.lastStartError = error;
			return { ok: false, error, status: this.getStatus(), spec };
		}

		const pid = this.readDaemonPid();
		const running = this.isServiceRunning(spec, pid);
		let configMatches = true;
		if (spec.targetPath) {
			if (!existsSync(spec.targetPath)) {
				configMatches = false;
			} else {
				try {
					configMatches = readFileSync(spec.targetPath, "utf8") === spec.content;
				} catch {
					configMatches = false;
				}
			}
		}
		if (running && configMatches) {
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		}
		if (running && !options.forceRestart) {
			const idle = await this.confirmDaemonIdle(spec, pid);
			if (!idle.confirmedIdle) {
				this.lastStartError = undefined;
				return {
					ok: true,
					deferredRestart: true,
					deferredReason: idle.reason,
					status: this.getStatus(),
					spec,
				};
			}
		}
		return this.installService({ forceRestart: options.forceRestart });
	}

	stopSync(): LocalNodeActionResult {
		const spec = this.getServiceSpec();
		try {
			if (spec.platform === "darwin" && spec.targetPath) {
				this.execFn("launchctl", ["unload", spec.targetPath]);
				const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
				if (uid !== undefined && this.isServiceRunning(spec, this.readDaemonPid())) {
					this.execFn("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
				}
			} else if (spec.platform === "linux") {
				this.execFn("systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", ["/END", "/TN", WINDOWS_TASK_NAME]);
			}
			return { ok: true, status: this.getStatus(), spec };
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
				status: this.getStatus(),
				spec,
			};
		}
	}

	async stop(): Promise<LocalNodeActionResult> {
		return this.stopSync();
	}

	/**
	 * Called on `⌘Q` / `app.on("will-quit")` (RFC-004 Phase 3).
	 * By default (`stopLocalNodeOnQuit === false`), leaves the independent OS `pika-node` service
	 * running so active local runs and remote Workspace sessions survive quitting Electron.
	 * Stops the local node ONLY when the user has explicitly enabled `stopLocalNodeOnQuit`.
	 */
	handleAppQuit(): LocalQuitResult {
		if (!this.getStopLocalNodeOnQuit()) {
			return { stopped: false, reason: "keep_running_on_quit" };
		}
		const servicePlatform = detectLocalServicePlatform(this.platform, this.env);
		if (servicePlatform === "container") {
			return { stopped: false, reason: "unsupported_platform" };
		}
		this.stopSync();
		return { stopped: true, reason: "stopped_on_quit" };
	}

	/**
	 * Generates or loads Electron's own local P-256 identity and writes it directly into
	 * `$PIKA_NODE_HOME/clients.json` (`0600`) with `role: "admin"`, preserving existing clients.
	 */
	async bootstrapLocalAdminKey(label?: string): Promise<LocalNodeAdminBootstrapResult> {
		try {
			ensureLocalNodeDirs(this.paths);
			const identity = await loadOrCreateP256Identity(this.getClientIdentityPath());
			const cleanLabel = sanitizeClientLabel(label, "pika Desktop");
			const entry = upsertLocalClient(this.paths.clients, {
				fingerprint: identity.fingerprint,
				publicKey: identity.publicKeyBase64Url,
				label: cleanLabel,
				addedAt: Date.now(),
				role: "admin",
			});
			return {
				ok: true,
				fingerprint: entry.fingerprint,
				publicKey: entry.publicKey,
				label: entry.label,
				clientsPath: this.paths.clients,
			};
		} catch (err) {
			return {
				ok: false,
				clientsPath: this.paths.clients,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	/**
	 * Authorizes the Electron renderer's own non-extractable WebCrypto P-256 SPKI directly in
	 * local `$PIKA_NODE_HOME/clients.json` (`0600`, `role: "admin"`) and returns the authentic
	 * local node identity read directly from `$PIKA_NODE_HOME/identity.json` (zero hub trust).
	 */
	async trustLocalClientKey(publicKeyBase64Url: string, label?: string): Promise<LocalNodeClientTrustResult> {
		const trimmedKey = typeof publicKeyBase64Url === "string" ? publicKeyBase64Url.trim() : "";
		const spki = fromBase64Url(trimmedKey);
		if (!spki || spki.length === 0) {
			return {
				ok: false,
				clientsPath: this.paths.clients,
				error: "Invalid client P-256 public key format.",
			};
		}

		try {
			await globalThis.crypto.subtle.importKey("spki", new Uint8Array(spki), ECDSA_P256, true, ["verify"]);
		} catch {
			return {
				ok: false,
				clientsPath: this.paths.clients,
				error: "Client public key is not a valid ECDSA P-256 SPKI key.",
			};
		}

		const serverUrl = this.readRegisteredServerUrl();
		const nodeIdentity = this.readLocalNodeIdentitySummary();
		if (!serverUrl || !nodeIdentity) {
			return {
				ok: false,
				clientsPath: this.paths.clients,
				error: "Local pika-node is not registered yet.",
			};
		}

		try {
			ensureLocalNodeDirs(this.paths);
			const clientFingerprint = sha256Hex(spki);
			const cleanLabel = sanitizeClientLabel(label, "pika Desktop");
			upsertLocalClient(this.paths.clients, {
				fingerprint: clientFingerprint,
				publicKey: trimmedKey,
				label: cleanLabel,
				addedAt: Date.now(),
				role: "admin",
			});
			return {
				ok: true,
				serverUrl,
				nodePublicKey: nodeIdentity.publicKey,
				nodeFingerprint: nodeIdentity.fingerprint,
				clientFingerprint,
				role: "admin",
				clientsPath: this.paths.clients,
			};
		} catch (err) {
			return {
				ok: false,
				clientsPath: this.paths.clients,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	/**
	 * Redeems a PKCE-issued single-use `localJoinTicket` (`pkt_...`) against
	 * `POST {origin}{basePath}/api/v1/nodes/join` signed with local `$PIKA_NODE_HOME/identity.json`
	 * (`SHA-256("pika-node/1 join" || pktSecret || nodeSpki)`), persists the `pkn_` credential in
	 * `$PIKA_NODE_HOME/config.json`, and directly bootstraps Electron's own local P-256 `role: "admin"`
	 * key into `$PIKA_NODE_HOME/clients.json` (`0600`) — NEVER trusting any hub-supplied `adminClient`!
	 */
	async redeemLocalJoinTicket(options: LocalJoinBootstrapOptions): Promise<LocalJoinBootstrapResult> {
		const ticket = options.localJoinTicket.trim();
		if (!LOCAL_JOIN_TICKET_RE.test(ticket)) {
			return { ok: false, error: "Invalid localJoinTicket format; expected pkt_<secret>." };
		}

		let parsedOrigin: URL;
		try {
			parsedOrigin = new URL(options.origin);
		} catch {
			return { ok: false, error: "Invalid server origin for local node join." };
		}
		if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") {
			return { ok: false, error: "Server origin must use http:// or https://." };
		}

		try {
			ensureLocalNodeDirs(this.paths);
			const nodeIdentity = await loadOrCreateP256Identity(this.paths.identity);
			const signature = await signLocalJoinTicket(nodeIdentity, ticket);
			const endpoint = joinServerPath(options.origin, options.basePath, "api/v1/nodes/join");
			const serverUrl = joinServerPath(options.origin, options.basePath, "").replace(/\/+$/, "");

			const requestBody = JSON.stringify({
				ticket,
				nodeSpki: nodeIdentity.publicKeyBase64Url,
				signature,
				host: hostname(),
				...(options.nodeName?.trim() ? { name: options.nodeName.trim().slice(0, 64) } : {}),
			});

			const fetchFn = options.fetchFn ?? this.fetchFn;
			const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
			const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
			const deadline = Date.now() + JOIN_RETRY_WINDOW_MS;

			let response: Response | undefined;
			let lastError: string | undefined;

			for (let attempt = 0; attempt <= maxRetries; attempt++) {
				try {
					const candidate = await fetchFn(endpoint, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json",
						},
						body: requestBody,
					});
					if (candidate.status >= 500 && candidate.status < 600) {
						lastError = `Local node join failed with HTTP ${candidate.status}`;
						if (attempt < maxRetries && Date.now() + retryDelayMs <= deadline) {
							await sleep(retryDelayMs);
							continue;
						}
						return { ok: false, error: lastError };
					}
					response = candidate;
					break;
				} catch (err) {
					lastError = err instanceof Error ? err.message : String(err);
					if (attempt < maxRetries && Date.now() + retryDelayMs <= deadline) {
						await sleep(retryDelayMs);
						continue;
					}
					return { ok: false, error: `Local node join failed: ${lastError}` };
				}
			}

			if (!response) {
				return { ok: false, error: lastError ?? "Local node join failed without response." };
			}

			const rawData = (await response.json().catch(() => undefined)) as RawJoinResponse | undefined;
			if (!response.ok || !rawData || typeof rawData !== "object") {
				const errMsg =
					typeof rawData?.message === "string"
						? rawData.message
						: typeof rawData?.error === "string"
							? rawData.error
							: `Local node join rejected with HTTP ${response.status}`;
				return { ok: false, error: errMsg };
			}

			const credential =
				typeof rawData.credential === "string" ? rawData.credential : typeof rawData.token === "string" ? rawData.token : "";
			if (!NODE_CREDENTIAL_RE.test(credential)) {
				return { ok: false, error: "Join response contained an invalid pkn_ credential." };
			}

			const nodeId =
				typeof rawData.nodeId === "string" && rawData.nodeId.length > 0
					? rawData.nodeId
					: typeof rawData.node?.id === "string" && rawData.node.id.length > 0
						? rawData.node.id
						: "";
			if (!nodeId) {
				return { ok: false, error: "Join response missing nodeId." };
			}

			const nodeName =
				typeof rawData.nodeName === "string" && rawData.nodeName.length > 0
					? rawData.nodeName
					: typeof rawData.name === "string" && rawData.name.length > 0
						? rawData.name
						: typeof rawData.node?.name === "string" && rawData.node.name.length > 0
							? rawData.node.name
							: options.nodeName?.trim() || hostname();

			// CRITICAL SECURITY INVARIANT (RFC-004 §3.1.2):
			// NEVER trust or write any hub-supplied `adminClient` payload into local `$PIKA_NODE_HOME/clients.json`!
			// Always generate/load Electron's OWN local P-256 identity and write ONLY that key locally.
			const ignoredHubAdminClient = rawData.adminClient !== undefined && rawData.adminClient !== null;
			const adminBootstrap = await this.bootstrapLocalAdminKey(options.clientLabel);
			if (!adminBootstrap.ok || !adminBootstrap.fingerprint || !adminBootstrap.publicKey) {
				return {
					ok: false,
					error: adminBootstrap.error ?? "Failed to bootstrap local admin client key.",
				};
			}

			const config = readNodeConfigRaw(this.paths.config);
			config.server = { url: serverUrl, credential };
			writeNodeConfigRaw(this.paths.config, config);

			return {
				ok: true,
				nodeId,
				nodeName,
				adminClient: {
					fingerprint: adminBootstrap.fingerprint,
					publicKey: adminBootstrap.publicKey,
					label: adminBootstrap.label ?? sanitizeClientLabel(options.clientLabel),
					addedAt: Date.now(),
					role: "admin",
				},
				ignoredHubAdminClient,
			};
		} catch (err) {
			return {
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}
}
