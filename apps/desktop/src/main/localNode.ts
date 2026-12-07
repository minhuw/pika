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
import { errorMessage, escapeXml, inspectRtcHelperApp, installRtcHelperApp, writeAtomicFile } from "./rtcHelper";

export { writeAtomicFile };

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
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;
const POSIX_STANDARD_BINS = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const ACTIVE_AGENT_RUN_STATES = new Set(["running", "waiting_input", "waiting_approval", "queued"]);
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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const toPosInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const toNonNegInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const toBase64Url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const firstNonEmpty = (...vals: unknown[]): string =>
	vals.find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
const currentUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

function fromBase64Url(encoded: string): Uint8Array | null {
	if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
	try {
		return new Uint8Array(Buffer.from(encoded, "base64url"));
	} catch {
		return null;
	}
}

function readJsonSafe<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function dedupeStrings(items: Array<string | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const trimmed = item?.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

export function parseNodeSemver(raw: string): [number, number, number] | null {
	const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
	return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isSupportedNodeVersion(raw: string): boolean {
	const parsed = parseNodeSemver(raw);
	return Boolean(parsed && (parsed[0] > MIN_NODE_MAJOR || (parsed[0] === MIN_NODE_MAJOR && parsed[1] >= MIN_NODE_MINOR)));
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
		if (process.platform !== "win32") accessSync(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

export function buildServicePathEnv(options: {
	homeDir: string;
	nodePath?: string;
	envPath?: string;
	platform?: NodeJS.Platform;
}): string {
	const platform = options.platform ?? process.platform;
	const sep = platform === "win32" ? ";" : ":";
	return dedupeStrings([
		options.nodePath ? dirname(options.nodePath) : undefined,
		...(platform !== "win32" ? [join(options.homeDir, ".local", "bin"), ...POSIX_STANDARD_BINS] : []),
		...(options.envPath ? options.envPath.split(sep) : []),
	]).join(sep);
}

/** Discovers a real Node.js (`>= 22.19.0`) binary for OS service supervision, never an Electron binary. */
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
	if (options.explicitNodePath?.trim()) return { nodePath: options.explicitNodePath.trim() };
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const execFn = options.execFn ?? defaultExec;
	const fileExists = options.pathExists ?? existsSync;
	const canExec = options.isExecutable ?? defaultIsExecutable;
	const exeName = platform === "win32" ? "node.exe" : "node";

	const rawCandidates: Array<string | undefined> = [env.PIKA_NODE_NODE];
	if (options.pikaNodeRootDir) {
		const dotNodePath = join(options.pikaNodeRootDir, ".node-path");
		if (fileExists(dotNodePath)) {
			try {
				rawCandidates.push(readFileSync(dotNodePath, "utf8").trim());
			} catch {
				// Ignore unreadable .node-path.
			}
		}
	}
	if (env.PATH) {
		for (const dir of env.PATH.split(platform === "win32" ? ";" : delimiter)) {
			if (dir.trim()) rawCandidates.push(join(dir.trim(), exeName));
		}
	}
	if (platform !== "win32") {
		rawCandidates.push(
			...POSIX_STANDARD_BINS.map((d) => join(d, exeName)),
			join(homeDir, ".volta", "bin", exeName),
			join(homeDir, ".fnm", "current", "bin", exeName),
			join(homeDir, ".local", "share", "mise", "shims", exeName),
			join(homeDir, ".asdf", "shims", exeName),
		);
		const nvmDir = join(homeDir, ".nvm", "versions", "node");
		if (fileExists(nvmDir)) {
			try {
				const versions = readdirSync(nvmDir)
					.map((entry) => ({ entry, semver: parseNodeSemver(entry) }))
					.filter((item): item is { entry: string; semver: [number, number, number] } => item.semver !== null)
					.sort((a, b) => b.semver[0] - a.semver[0] || b.semver[1] - a.semver[1] || b.semver[2] - a.semver[2]);
				rawCandidates.push(...versions.map((v) => join(nvmDir, v.entry, "bin", exeName)));
			} catch {
				// Ignore unreadable nvm directory.
			}
		}
	}

	const candidates = dedupeStrings(rawCandidates).filter((c) => !isElectronBinaryPath(c));
	const seen = new Set(candidates);
	let foundTooOld: { path: string; version: string } | undefined;

	const checkCandidate = (candidate: string): string | undefined => {
		if (!canExec(candidate)) return undefined;
		const versionOut = execFn(candidate, ["-v"]);
		if (!versionOut) return undefined;
		if (isSupportedNodeVersion(versionOut)) return candidate;
		foundTooOld ??= { path: candidate, version: versionOut.trim() };
		return undefined;
	};

	for (const candidate of candidates) {
		const ok = checkCandidate(candidate);
		if (ok) return { nodePath: ok };
	}

	// Final POSIX fallback: ask the user's login shell where `node` lives.
	if (platform !== "win32") {
		const shellPath = env.SHELL?.trim() || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
		const loginNode = execFn(shellPath, ["-lc", "command -v node"])?.trim().split(/\r?\n/).at(-1)?.trim();
		if (loginNode && isAbsolute(loginNode) && !seen.has(loginNode) && !isElectronBinaryPath(loginNode)) {
			const ok = checkCandidate(loginNode);
			if (ok) return { nodePath: ok };
		}
	}

	return {
		error: foundTooOld
			? `Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required to run local pika-node (found ${foundTooOld.version} at ${foundTooOld.path}).`
			: `Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} was not found on this machine. Install Node.js (for example via Homebrew: brew install node) so local pika-node can start.`,
	};
}

const ENTRY_SPECS: ReadonlyArray<readonly [string[], string[], boolean]> = [
	[["packages", "pika-node", "src", "cli.ts"], ["packages", "pika-node"], true],
	[["src", "cli.ts"], [], true],
	[["packages", "pika-node", "bin", "pika-node"], ["packages", "pika-node"], false],
	[["bin", "pika-node"], [], false],
];

function resolvePikaNodeEntryFromDir(rootDir: string, fileExists: (p: string) => boolean) {
	for (const [entrySegs, pkgSegs, needsNode] of ENTRY_SPECS) {
		const entry = join(rootDir, ...entrySegs);
		if (fileExists(entry)) return { entry, packageDir: pkgSegs.length ? join(rootDir, ...pkgSegs) : rootDir, needsNode };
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
	const explicitNode = options.explicitNodePath?.trim();
	if (options.explicitBinPath?.trim()) {
		return { binPath: options.explicitBinPath.trim(), ...(explicitNode ? { nodePath: explicitNode } : {}), runnable: true, source: "explicit" };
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
			return resolvedNode.nodePath
				? { binPath: targetEntry, nodePath: resolvedNode.nodePath, runnable: true, source }
				: { binPath: targetEntry, runnable: false, source, error: resolvedNode.error ?? "Node.js >= 22.19 is required to run local pika-node." };
		}
		return { binPath: targetEntry, ...(explicitNode ? { nodePath: explicitNode } : {}), runnable: true, source };
	};

	// 1. Explicit env override (`PIKA_NODE_BIN`).
	const envBin = env.PIKA_NODE_BIN?.trim();
	if (envBin && fileExists(envBin)) {
		const isScript = /\.(ts|mjs|cjs|js)$/i.test(envBin);
		return finalizeEntry(envBin, isScript ? resolve(dirname(envBin), "..") : undefined, isScript, "env");
	}

	// 2-4. Upgraded runtime symlink, packaged bundle, or unpackaged workspace fallback.
	const dirCandidates: Array<[string | undefined, ResolvedLocalNodeRuntime["source"]]> = [
		[join(options.nodeHome, "runtime", "current"), "runtime-link"],
		[options.resourcesPath ? join(options.resourcesPath, "pika-node") : undefined, "bundled"],
		[!options.isPackaged && options.devRepoRoot ? join(options.devRepoRoot, "packages", "pika-node") : undefined, "workspace"],
	];
	for (const [dir, source] of dirCandidates) {
		const found = dir ? resolvePikaNodeEntryFromDir(dir, fileExists) : null;
		if (found) return finalizeEntry(found.entry, found.packageDir, found.needsNode, source);
	}

	// 5. Installed `pika-node` on PATH or standard user/Homebrew bin directories.
	const exeName = platform === "win32" ? "pika-node.exe" : "pika-node";
	const searchDirs = dedupeStrings([
		...(env.PATH ? env.PATH.split(platform === "win32" ? ";" : delimiter) : []),
		...(platform !== "win32" ? [join(options.homeDir, ".local", "bin"), ...POSIX_STANDARD_BINS] : []),
	]);
	for (const dir of searchDirs) {
		const candidate = join(dir, exeName);
		if (canExec(candidate)) return finalizeEntry(candidate, undefined, false, "path");
	}

	return {
		binPath: "pika-node",
		...(explicitNode ? { nodePath: explicitNode } : {}),
		runnable: false,
		source: "fallback",
		error: "Local pika-node runtime was not found. Reinstall pika.app or install pika-node in PATH.",
	};
}

export function parseLaunchctlServicePid(output: string | undefined): number | undefined {
	if (typeof output !== "string" || !output.trim()) return undefined;
	const match = /"PID"\s*=\s*([1-9]\d*)\s*;/.exec(output);
	return match?.[1] ? toPosInt(Number.parseInt(match[1], 10)) : undefined;
}

const quoteSystemdArg = (arg: string): string =>
	/^[A-Za-z0-9_./:@+-]+$/.test(arg) ? arg : `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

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

export function probeLocalDaemonSocketIdle(socketPath: string, timeoutMs = 1_500): Promise<{ reachable: boolean; activeRuns?: number }> {
	return new Promise((resolvePromise) => {
		if (!existsSync(socketPath)) return resolvePromise({ reachable: false });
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
			resolvePromise(result);
		};
		const finishFromWelcome = () =>
			finish(welcome ? { reachable: true, ...(welcome.activeRuns !== undefined ? { activeRuns: welcome.activeRuns } : {}) } : { reachable: false });
		const timer = setTimeout(finishFromWelcome, timeoutMs);
		timer.unref();
		socket.setEncoding("utf8");
		socket.once("error", () => finish({ reachable: false }));
		socket.once("close", finishFromWelcome);
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ type: "hello", role: "client", version: "desktop", protocolVersion: 1 })}\n`);
		});
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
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
					const activeRuns = toNonNegInt(msg.activeRuns);
					welcome = activeRuns !== undefined ? { activeRuns } : {};
					if (activeRuns !== undefined) return finish({ reachable: true, activeRuns });
					waitingForAgents = true;
					socket.write(`${JSON.stringify({ type: "agent.list", id: reqId })}\n`);
				} else if (waitingForAgents && msg.type === "reply" && msg.id === reqId) {
					const agents = (msg.result as { agents?: Array<{ runState?: unknown }> } | undefined)?.agents;
					const activeRuns = Array.isArray(agents)
						? agents.filter((a) => typeof a?.runState === "string" && ACTIVE_AGENT_RUN_STATES.has(a.runState)).length
						: undefined;
					return finish({ reachable: true, ...(activeRuns !== undefined ? { activeRuns } : {}) });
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

export function detectLocalServicePlatform(platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): LocalNodeServicePlatform {
	const p = platform ?? process.platform;
	const e = env ?? process.env;
	if (e.container?.trim() || e.PIKA_CONTAINER === "1" || e.KUBERNETES_SERVICE_HOST || (p === "linux" && existsSync("/.dockerenv"))) {
		return "container";
	}
	return p === "darwin" || p === "linux" || p === "win32" ? p : "container";
}

export function checkLinuxLinger(user?: string, execFn?: ServiceExecFn): LocalNodeLingerInfo {
	let targetUser = user;
	if (!targetUser) {
		try {
			targetUser = process.env.USER || userInfo().username;
		} catch {
			targetUser = process.env.USER || "";
		}
	}
	if (!targetUser) return { status: "unknown" };
	const output = (execFn ?? defaultExec)("loginctl", ["show-user", targetUser, "-p", "Linger"]);
	const match = output !== undefined ? /^\s*Linger\s*=\s*(yes|no)\s*$/im.exec(output) : null;
	if (!match?.[1]) return { status: "unknown" };
	return match[1].toLowerCase() === "yes" ? { status: "enabled" } : { status: "disabled", guidance: `Run: loginctl enable-linger ${targetUser}` };
}

export function renderLaunchdPlist(options: {
	paths: LocalNodePaths;
	binPath: string;
	nodePath?: string;
	homeDir?: string;
	pathEnv?: string;
}): string {
	const args = options.nodePath ? [options.nodePath, options.binPath, "run"] : [options.binPath, "run"];
	const envEntries: Array<[string, string]> = [["PIKA_NODE_HOME", options.paths.home]];
	if (options.homeDir) envEntries.push(["HOME", options.homeDir]);
	const resolvedPath =
		options.pathEnv ?? buildServicePathEnv({ homeDir: options.homeDir ?? homedir(), nodePath: options.nodePath, platform: "darwin" });
	if (resolvedPath) envEntries.push(["PATH", resolvedPath]);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((a) => `\t\t<string>${escapeXml(a)}</string>`).join("\n")}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${envEntries.map(([k, v]) => `\t\t<key>${escapeXml(k)}</key>\n\t\t<string>${escapeXml(v)}</string>`).join("\n")}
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

export function renderSystemdUnit(options: { paths: LocalNodePaths; binPath: string; nodePath?: string }): string {
	const execParts = options.nodePath
		? [quoteSystemdArg(options.nodePath), quoteSystemdArg(options.binPath), "run"]
		: [quoteSystemdArg(options.binPath), "run"];
	const envLine = options.paths.home.includes(" ")
		? `Environment="PIKA_NODE_HOME=${options.paths.home.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
		: `Environment=PIKA_NODE_HOME=${options.paths.home}`;
	return `[Unit]\nDescription=Pika Node Daemon\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${execParts.join(" ")}\nRestart=always\nRestartSec=2\n${envLine}\n\n[Install]\nWantedBy=default.target\n`;
}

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
				pathEnv: buildServicePathEnv({ homeDir: resolvedHome, nodePath: options.nodePath, envPath: options.env?.PATH, platform: "darwin" }),
			}),
			commands: [`launchctl unload ${targetPath}`, `launchctl load -w ${targetPath}`],
			lingerStatus: "not_applicable",
		};
	}
	if (servicePlatform === "linux") {
		const linger = checkLinuxLinger(options.user, options.execFn);
		return {
			platform: "linux",
			targetPath: join(resolvedHome, ".config", "systemd", "user", SYSTEMD_UNIT_NAME),
			content: renderSystemdUnit(options),
			commands: ["systemctl --user daemon-reload", `systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`],
			lingerStatus: linger.status,
			...(linger.guidance ? { lingerGuidance: linger.guidance } : {}),
		};
	}
	if (servicePlatform === "win32") {
		const command = `schtasks ${renderWindowsSchtasksArgs(options).join(" ")}`;
		return { platform: "win32", content: `${command}\n`, commands: [command], lingerStatus: "not_applicable" };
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

/** Computes `SHA-256("pika-node/1 join" || pktSecret || nodeSpkiBytes)`. */
export function buildLocalJoinSigningPayload(pktSecret: string, nodeSpkiBytes: Uint8Array): Uint8Array {
	return new Uint8Array(createHash("sha256").update(JOIN_SIGN_PREFIX, "utf8").update(pktSecret, "utf8").update(nodeSpkiBytes).digest());
}

async function importStoredIdentity(stored: StoredP256Identity): Promise<LoadedP256Identity> {
	if (stored?.version !== 1 || typeof stored.publicKey !== "string" || !stored.privateKey) {
		throw new Error("invalid stored P-256 identity");
	}
	const spki = fromBase64Url(stored.publicKey);
	if (!spki || spki.length === 0) throw new Error("invalid stored P-256 SPKI");
	const subtle = globalThis.crypto.subtle;
	const spkiBuf = new Uint8Array(spki);
	const publicKey = await subtle.importKey("spki", spkiBuf, ECDSA_P256, true, ["verify"]);
	const privateKey = await subtle.importKey("jwk", stored.privateKey, ECDSA_P256, false, ["sign"]);
	const probe = new TextEncoder().encode("pika-node/1 identity-check");
	const sig = await subtle.sign(ECDSA_SIGN, privateKey, probe);
	if (!(await subtle.verify(ECDSA_SIGN, publicKey, sig, probe))) throw new Error("stored P-256 identity keypair mismatch");
	return { publicKey, privateKey, spki: spkiBuf, publicKeyBase64Url: stored.publicKey, fingerprint: sha256Hex(spkiBuf) };
}

export async function loadOrCreateP256Identity(identityPath: string): Promise<LoadedP256Identity> {
	if (existsSync(identityPath)) {
		return importStoredIdentity(JSON.parse(readFileSync(identityPath, "utf8")) as StoredP256Identity);
	}
	const subtle = globalThis.crypto.subtle;
	const pair = await subtle.generateKey(ECDSA_P256, true, ["sign", "verify"]);
	const spki = new Uint8Array(await subtle.exportKey("spki", pair.publicKey));
	const stored: StoredP256Identity = {
		version: 1,
		publicKey: toBase64Url(spki),
		privateKey: await subtle.exportKey("jwk", pair.privateKey),
	};
	writeAtomicFile(identityPath, `${JSON.stringify(stored)}\n`, 0o600);
	return importStoredIdentity(stored);
}

export async function signLocalJoinTicket(identity: LoadedP256Identity, pktSecret: string): Promise<string> {
	const payload = buildLocalJoinSigningPayload(pktSecret, identity.spki);
	return toBase64Url(new Uint8Array(await globalThis.crypto.subtle.sign(ECDSA_SIGN, identity.privateKey, new Uint8Array(payload))));
}

export function readLocalClientsFile(clientsPath: string): LocalClientsFile {
	if (!existsSync(clientsPath)) return { version: 1, clients: [] };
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

/** Atomically upserts a `ClientKey` into `$PIKA_NODE_HOME/clients.json` (`0600`), preserving unknown v1 fields. */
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

function readNodeConfigRaw(configPath: string): Record<string, unknown> {
	if (!existsSync(configPath)) return { version: 1 };
	const raw = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${configPath}: expected a JSON object`);
	const obj = { ...(raw as Record<string, unknown>) };
	if (obj.version !== 1) throw new Error(`${configPath}: expected { "version": 1, ... }`);
	return obj;
}

const writeNodeConfigRaw = (configPath: string, config: Record<string, unknown>): void =>
	writeAtomicFile(configPath, `${JSON.stringify({ ...config, version: 1 }, null, 2)}\n`, 0o600);

function readIdentitySummary(filePath: string, requireVersion1: boolean): { publicKey: string; fingerprint: string } | undefined {
	const stored = readJsonSafe<Partial<StoredP256Identity>>(filePath);
	if (!stored || (requireVersion1 && stored.version !== 1) || typeof stored.publicKey !== "string") return undefined;
	const spki = fromBase64Url(stored.publicKey);
	return spki && spki.length > 0 ? { publicKey: stored.publicKey, fingerprint: sha256Hex(spki) } : undefined;
}

function needsServiceFileRewrite(targetPath: string, expectedContent: string): boolean {
	if (!existsSync(targetPath)) return true;
	try {
		return readFileSync(targetPath, "utf8") !== expectedContent;
	} catch {
		return true;
	}
}

function writeServiceFile(targetPath: string, content: string): void {
	mkdirSync(dirname(targetPath), { recursive: true });
	writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o644 });
}

const idleResultFromCount = (activeRuns: number): DaemonIdleProbeResult => ({
	running: true,
	confirmedIdle: activeRuns === 0,
	activeRuns,
	reason: activeRuns === 0 ? "confirmed-idle" : "active-runs",
});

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

export class LocalNodeController {
	private readonly paths: LocalNodePaths;
	private readonly homeDir: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly execFn: ServiceExecFn;
	private readonly fetchFn: typeof fetch;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly probeSocket: (socketPath: string) => Promise<{ reachable: boolean; activeRuns?: number }>;
	private readonly pathExists: (filePath: string) => boolean;
	private readonly isExecutable: (filePath: string) => boolean;
	private readonly opts: LocalNodeControllerOptions;
	private cachedRuntime?: ResolvedLocalNodeRuntime;
	private lastStartError?: string;

	constructor(options: LocalNodeControllerOptions) {
		this.opts = options;
		this.homeDir = options.homeDir ?? homedir();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.paths = resolveLocalNodePaths(options.nodeHome ?? (this.env.PIKA_NODE_HOME?.trim() || join(this.homeDir, ".pika-node")));
		this.execFn = options.execFn ?? defaultExec;
		this.fetchFn = options.fetchFn ?? globalThis.fetch;
		this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
		this.probeSocket = options.probeSocket ?? probeLocalDaemonSocketIdle;
		this.pathExists = options.pathExists ?? existsSync;
		this.isExecutable = options.isExecutable ?? defaultIsExecutable;
	}

	resolveRuntime(forceRefresh = false): ResolvedLocalNodeRuntime {
		if (!forceRefresh && this.cachedRuntime?.runnable && (this.cachedRuntime.source === "explicit" || this.pathExists(this.cachedRuntime.binPath))) {
			return this.cachedRuntime;
		}
		this.cachedRuntime = resolveLocalNodeRuntime({
			explicitBinPath: this.opts.binPath,
			explicitNodePath: this.opts.nodePath,
			nodeHome: this.paths.home,
			homeDir: this.homeDir,
			resourcesPath: this.opts.resourcesPath ?? this.opts.rtcHelperResourcesPath,
			isPackaged: this.opts.isPackaged ?? false,
			devRepoRoot: this.opts.devRepoRoot,
			env: this.env,
			platform: this.platform,
			execFn: this.execFn,
			pathExists: this.pathExists,
			isExecutable: this.isExecutable,
		});
		return this.cachedRuntime;
	}

	getNodeHome(): string {
		return this.paths.home;
	}

	getPaths(): LocalNodePaths {
		return { ...this.paths };
	}

	getClientIdentityPath(): string {
		return join(this.opts.userDataDir, DESKTOP_CLIENT_IDENTITY_FILE);
	}

	getSettingsPath(): string {
		return join(this.opts.userDataDir, LOCAL_NODE_SETTINGS_FILE);
	}

	getStopLocalNodeOnQuit(): boolean {
		return readJsonSafe<Partial<LocalNodeSettings>>(this.getSettingsPath())?.stopLocalNodeOnQuit === true;
	}

	setStopLocalNodeOnQuit(enabled: boolean): boolean {
		const value = Boolean(enabled);
		writeAtomicFile(this.getSettingsPath(), `${JSON.stringify({ stopLocalNodeOnQuit: value }, null, 2)}\n`, 0o600);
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
			user: this.opts.user,
			execFn: this.execFn,
		});
	}

	getLingerStatus(): LocalNodeLingerInfo {
		return detectLocalServicePlatform(this.platform, this.env) === "linux"
			? checkLinuxLinger(this.opts.user, this.execFn)
			: { status: "not_applicable" };
	}

	getRtcHelperStatus(): RtcHelperStatus {
		return inspectRtcHelperApp({ homeDir: this.homeDir, installDir: this.opts.rtcHelperInstallDir, platform: this.platform });
	}

	installRtcHelper(): RtcHelperInstallResult {
		return installRtcHelperApp({
			sourceAppPath: this.opts.rtcHelperSourceAppPath,
			sourceBinaryPath: this.opts.rtcHelperSourceBinaryPath,
			resourcesPath: this.opts.rtcHelperResourcesPath ?? this.opts.resourcesPath,
			installDir: this.opts.rtcHelperInstallDir,
			homeDir: this.homeDir,
			platform: this.platform,
			nodeHome: this.paths.home,
			updateNodeConfig: true,
		});
	}

	private readDaemonPid(): number | undefined {
		if (!existsSync(this.paths.pid)) return undefined;
		try {
			return toPosInt(Number.parseInt(readFileSync(this.paths.pid, "utf8").trim(), 10));
		} catch {
			return undefined;
		}
	}

	private isServiceInstalled(spec: LocalNodeServiceSpec): boolean {
		if (spec.targetPath) return existsSync(spec.targetPath);
		return spec.platform === "win32" && this.execFn("schtasks", ["/QUERY", "/TN", WINDOWS_TASK_NAME]) !== undefined;
	}

	private detectRunningPid(spec: LocalNodeServiceSpec, daemonPid: number | undefined): number | undefined {
		if (daemonPid !== undefined && this.isPidAlive(daemonPid)) return daemonPid;
		return spec.platform === "darwin" ? parseLaunchctlServicePid(this.execFn("launchctl", ["list", LAUNCHD_LABEL])) : undefined;
	}

	private isServiceRunning(spec: LocalNodeServiceSpec, pid: number | undefined): boolean {
		if (this.detectRunningPid(spec, pid) !== undefined) return true;
		return spec.platform === "linux" && this.execFn("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME])?.trim() === "active";
	}

	private readRegisteredServerUrl(): string | undefined {
		if (!existsSync(this.paths.config)) return undefined;
		try {
			const srv = readNodeConfigRaw(this.paths.config).server as { url?: unknown; credential?: unknown } | undefined;
			if (typeof srv?.url === "string" && typeof srv?.credential === "string" && NODE_CREDENTIAL_RE.test(srv.credential)) {
				return srv.url.replace(/\/+$/, "");
			}
		} catch {
			// Ignore unreadable config.
		}
		return undefined;
	}

	isRegisteredForServer(serverUrl: string): boolean {
		const registered = this.readRegisteredServerUrl();
		return Boolean(registered && registered === serverUrl.trim().replace(/\/+$/, ""));
	}

	private reloadLaunchdService(targetPath: string): void {
		this.execFn("launchctl", ["unload", targetPath]);
		if (this.execFn("launchctl", ["load", "-w", targetPath]) === undefined) {
			const uid = currentUid();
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
				const desktop = readNodeConfigRaw(this.paths.config).desktop;
				if (isValidDesktopPolicy(desktop)) policy = desktop;
			} catch {
				policy = "off";
			}
		}
		return { policy, configPath: this.paths.config, rtcHelper: this.getRtcHelperStatus() };
	}

	setDesktopPolicy(policy: unknown, options?: DesktopPolicySetOptions): DesktopPolicyResult {
		const current = this.getDesktopPolicy();
		const fail = (error: string): DesktopPolicyResult => ({ ok: false, policy: current.policy, error, rtcHelper: current.rtcHelper });
		if (!isValidDesktopPolicy(policy)) return fail('Invalid desktop policy. Expected "off", "view", or "control".');
		if (options?.confirmed !== true) return fail("Explicit local confirmation is required before changing the desktop capability policy.");
		try {
			ensureLocalNodeDirs(this.paths);
			const config = readNodeConfigRaw(this.paths.config);
			config.desktop = policy;
			if ((policy === "view" || policy === "control") && current.rtcHelper.supported && current.rtcHelper.installed && typeof config.rtcHelperPath !== "string") {
				config.rtcHelperPath = current.rtcHelper.binaryPath;
			}
			writeNodeConfigRaw(this.paths.config, config);
			return { ok: true, policy, rtcHelper: this.getRtcHelperStatus() };
		} catch (err) {
			return fail(errorMessage(err));
		}
	}

	getStatus(): LocalNodeStatus {
		const runtime = this.resolveRuntime();
		const spec = this.getServiceSpec(runtime);
		const daemonPid = this.readDaemonPid();
		const detectedPid = this.detectRunningPid(spec, daemonPid);
		const running = detectedPid !== undefined || this.isServiceRunning(spec, daemonPid);
		const desktop = this.getDesktopPolicy();
		const serverUrl = this.readRegisteredServerUrl();
		const nodeIdentity = readIdentitySummary(this.paths.identity, true);
		const adminKeyFingerprint = readIdentitySummary(this.getClientIdentityPath(), false)?.fingerprint;
		const effectiveStartError = this.lastStartError ?? (!runtime.runnable ? runtime.error : undefined);

		return {
			installed: this.isServiceInstalled(spec),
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
			nodeRegistered: serverUrl !== undefined,
			...(nodeIdentity ? { nodePublicKey: nodeIdentity.publicKey, nodeFingerprint: nodeIdentity.fingerprint } : {}),
			...(adminKeyFingerprint ? { adminKeyFingerprint } : {}),
			...(runtime.runnable ? { binPath: runtime.binPath } : {}),
			...(runtime.nodePath ? { nodePath: runtime.nodePath } : {}),
			...(effectiveStartError && !running ? { startError: effectiveStartError } : {}),
			rtcHelper: desktop.rtcHelper,
		};
	}

	/** Fail-closed daemon idle confirmation shared with `install-mac.mjs` (`COMPATIBILITY.md` §1.5). */
	async confirmDaemonIdle(spec: LocalNodeServiceSpec = this.getServiceSpec(), knownPid?: number): Promise<DaemonIdleProbeResult> {
		const daemonPid = knownPid ?? this.readDaemonPid();
		const detectedPid = this.detectRunningPid(spec, daemonPid);
		const running = detectedPid !== undefined || this.isServiceRunning(spec, daemonPid);

		const sock = await this.probeSocket(this.paths.socket);
		if (sock.reachable) {
			const activeRuns = toNonNegInt(sock.activeRuns);
			return activeRuns !== undefined ? idleResultFromCount(activeRuns) : { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
		}
		if (!running) return { running: false, confirmedIdle: true, activeRuns: 0, reason: "not-running" };

		const raw = readJsonSafe<Record<string, unknown>>(this.paths.state);
		const statePid = toPosInt(raw?.pid);
		const activeRuns = toNonNegInt(raw?.activeRuns);
		if (statePid !== undefined && this.isPidAlive(statePid) && (detectedPid === undefined || statePid === detectedPid) && activeRuns !== undefined) {
			return idleResultFromCount(activeRuns);
		}
		return { running: true, confirmedIdle: false, reason: "active-runs-unknown" };
	}

	private async deferIfNotIdle(
		spec: LocalNodeServiceSpec,
		running: boolean,
		runningPid: number | undefined,
		forceRestart?: boolean,
	): Promise<LocalNodeActionResult | null> {
		if (!running || forceRestart) return null;
		const idle = await this.confirmDaemonIdle(spec, runningPid);
		if (idle.confirmedIdle) return null;
		this.lastStartError = undefined;
		return { ok: true, deferredRestart: true, deferredReason: idle.reason, status: this.getStatus(), spec };
	}

	private failStartAction(error: string, spec?: LocalNodeServiceSpec): LocalNodeActionResult {
		this.lastStartError = error;
		return { ok: false, error, status: this.getStatus(), ...(spec ? { spec } : {}) };
	}

	async installService(options: { dryRun?: boolean; forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (options.dryRun) return { ok: true, status: this.getStatus(), spec };
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		const runningPid = this.detectRunningPid(spec, this.readDaemonPid());
		const deferred = await this.deferIfNotIdle(spec, runningPid !== undefined || this.isServiceRunning(spec, runningPid), runningPid, options.forceRestart);
		if (deferred) return deferred;

		try {
			ensureLocalNodeDirs(this.paths);
			if (spec.platform === "darwin" && spec.targetPath) {
				writeServiceFile(spec.targetPath, spec.content);
				this.reloadLaunchdService(spec.targetPath);
			} else if (spec.platform === "linux" && spec.targetPath) {
				writeServiceFile(spec.targetPath, spec.content);
				this.execFn("systemctl", ["--user", "daemon-reload"]);
				this.execFn("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", renderWindowsSchtasksArgs({ paths: this.paths, binPath: runtime.binPath, nodePath: runtime.nodePath }));
			}
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		} catch (err) {
			return this.failStartAction(errorMessage(err), spec);
		}
	}

	async start(options: { forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		try {
			ensureLocalNodeDirs(this.paths);
			const runningPid = this.detectRunningPid(spec, this.readDaemonPid());
			const running = runningPid !== undefined || this.isServiceRunning(spec, runningPid);
			if ((spec.platform === "darwin" || spec.platform === "linux") && spec.targetPath) {
				const needsRewrite = needsServiceFileRewrite(spec.targetPath, spec.content);
				if (needsRewrite) {
					const deferred = await this.deferIfNotIdle(spec, running, runningPid, options.forceRestart);
					if (deferred) return deferred;
					writeServiceFile(spec.targetPath, spec.content);
					if (spec.platform === "darwin") this.reloadLaunchdService(spec.targetPath);
					else this.execFn("systemctl", ["--user", "daemon-reload"]);
				} else if (spec.platform === "darwin") {
					if (this.execFn("launchctl", ["load", "-w", spec.targetPath]) === undefined) {
						const uid = currentUid();
						if (uid !== undefined) {
							this.execFn("launchctl", ["bootstrap", `gui/${uid}`, spec.targetPath]);
							if (!running || options.forceRestart) this.execFn("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
						}
					} else {
						this.execFn("launchctl", ["start", LAUNCHD_LABEL]);
					}
				}
				if (spec.platform === "linux") this.execFn("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", ["/RUN", "/TN", WINDOWS_TASK_NAME]);
			}
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		} catch (err) {
			return this.failStartAction(errorMessage(err), spec);
		}
	}

	async ensureRunning(
		options: { requireRegistered?: boolean; expectedServerUrl?: string; forceRestart?: boolean } = {},
	): Promise<LocalNodeActionResult> {
		const registeredUrl = this.readRegisteredServerUrl();
		if ((options.requireRegistered ?? true) && !registeredUrl) {
			return { ok: false, error: "Local pika-node is not registered with a server yet.", status: this.getStatus() };
		}
		if (options.expectedServerUrl && registeredUrl) {
			const expected = options.expectedServerUrl.trim().replace(/\/+$/, "");
			if (expected && registeredUrl !== expected) {
				return { ok: false, error: `Local pika-node is registered to ${registeredUrl}, not ${expected}.`, status: this.getStatus() };
			}
		}

		const runtime = this.resolveRuntime(true);
		const spec = this.getServiceSpec(runtime);
		if (spec.platform === "container") {
			return { ok: false, error: "OS service supervision is unavailable in a container environment.", status: this.getStatus(), spec };
		}
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		const pid = this.readDaemonPid();
		const running = this.isServiceRunning(spec, pid);
		const configMatches = !spec.targetPath || !needsServiceFileRewrite(spec.targetPath, spec.content);
		if (running && configMatches) {
			this.lastStartError = undefined;
			return { ok: true, status: this.getStatus(), spec };
		}
		const deferred = await this.deferIfNotIdle(spec, running, pid, options.forceRestart);
		if (deferred) return deferred;
		return this.installService({ forceRestart: options.forceRestart });
	}

	stopSync(): LocalNodeActionResult {
		const spec = this.getServiceSpec();
		try {
			if (spec.platform === "darwin" && spec.targetPath) {
				this.execFn("launchctl", ["unload", spec.targetPath]);
				const uid = currentUid();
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
			return { ok: false, error: errorMessage(err), status: this.getStatus(), spec };
		}
	}

	async stop(): Promise<LocalNodeActionResult> {
		return this.stopSync();
	}

	handleAppQuit(): LocalQuitResult {
		if (!this.getStopLocalNodeOnQuit()) return { stopped: false, reason: "keep_running_on_quit" };
		if (detectLocalServicePlatform(this.platform, this.env) === "container") return { stopped: false, reason: "unsupported_platform" };
		this.stopSync();
		return { stopped: true, reason: "stopped_on_quit" };
	}

	async bootstrapLocalAdminKey(label?: string): Promise<LocalNodeAdminBootstrapResult> {
		try {
			ensureLocalNodeDirs(this.paths);
			const identity = await loadOrCreateP256Identity(this.getClientIdentityPath());
			const entry = upsertLocalClient(this.paths.clients, {
				fingerprint: identity.fingerprint,
				publicKey: identity.publicKeyBase64Url,
				label: sanitizeClientLabel(label, "pika Desktop"),
				addedAt: Date.now(),
				role: "admin",
			});
			return { ok: true, fingerprint: entry.fingerprint, publicKey: entry.publicKey, label: entry.label, clientsPath: this.paths.clients };
		} catch (err) {
			return { ok: false, clientsPath: this.paths.clients, error: errorMessage(err) };
		}
	}

	async trustLocalClientKey(publicKeyBase64Url: string, label?: string): Promise<LocalNodeClientTrustResult> {
		const fail = (error: string): LocalNodeClientTrustResult => ({ ok: false, clientsPath: this.paths.clients, error });
		const trimmedKey = typeof publicKeyBase64Url === "string" ? publicKeyBase64Url.trim() : "";
		const spki = fromBase64Url(trimmedKey);
		if (!spki || spki.length === 0) return fail("Invalid client P-256 public key format.");
		try {
			await globalThis.crypto.subtle.importKey("spki", new Uint8Array(spki), ECDSA_P256, true, ["verify"]);
		} catch {
			return fail("Client public key is not a valid ECDSA P-256 SPKI key.");
		}
		const serverUrl = this.readRegisteredServerUrl();
		const nodeIdentity = readIdentitySummary(this.paths.identity, true);
		if (!serverUrl || !nodeIdentity) return fail("Local pika-node is not registered yet.");
		try {
			ensureLocalNodeDirs(this.paths);
			const clientFingerprint = sha256Hex(spki);
			upsertLocalClient(this.paths.clients, {
				fingerprint: clientFingerprint,
				publicKey: trimmedKey,
				label: sanitizeClientLabel(label, "pika Desktop"),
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
			return fail(errorMessage(err));
		}
	}

	/**
	 * Redeems PKCE `localJoinTicket` signed with local P-256 identity, persists `pkn_` credential,
	 * and bootstraps ONLY Electron's own local P-256 admin key (NEVER trusting hub-supplied `adminClient`).
	 */
	async redeemLocalJoinTicket(options: LocalJoinBootstrapOptions): Promise<LocalJoinBootstrapResult> {
		const ticket = options.localJoinTicket.trim();
		if (!LOCAL_JOIN_TICKET_RE.test(ticket)) return { ok: false, error: "Invalid localJoinTicket format; expected pkt_<secret>." };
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
				const canRetry = () => attempt < maxRetries && Date.now() + retryDelayMs <= deadline;
				try {
					const candidate = await fetchFn(endpoint, {
						method: "POST",
						headers: { "content-type": "application/json", accept: "application/json" },
						body: requestBody,
					});
					if (candidate.status >= 500 && candidate.status < 600) {
						lastError = `Local node join failed with HTTP ${candidate.status}`;
						if (canRetry()) {
							await sleep(retryDelayMs);
							continue;
						}
						return { ok: false, error: lastError };
					}
					response = candidate;
					break;
				} catch (err) {
					lastError = errorMessage(err);
					if (canRetry()) {
						await sleep(retryDelayMs);
						continue;
					}
					return { ok: false, error: `Local node join failed: ${lastError}` };
				}
			}

			if (!response) return { ok: false, error: lastError ?? "Local node join failed without response." };
			const rawData = (await response.json().catch(() => undefined)) as RawJoinResponse | undefined;
			if (!response.ok || !rawData || typeof rawData !== "object") {
				return { ok: false, error: firstNonEmpty(rawData?.message, rawData?.error) || `Local node join rejected with HTTP ${response.status}` };
			}
			const credential = firstNonEmpty(rawData.credential, rawData.token);
			if (!NODE_CREDENTIAL_RE.test(credential)) return { ok: false, error: "Join response contained an invalid pkn_ credential." };
			const nodeId = firstNonEmpty(rawData.nodeId, rawData.node?.id);
			if (!nodeId) return { ok: false, error: "Join response missing nodeId." };
			const nodeName = firstNonEmpty(rawData.nodeName, rawData.name, rawData.node?.name, options.nodeName?.trim(), hostname());

			// CRITICAL SECURITY INVARIANT (RFC-004 §3.1.2): NEVER trust hub-supplied `adminClient`!
			const ignoredHubAdminClient = rawData.adminClient !== undefined && rawData.adminClient !== null;
			const adminBootstrap = await this.bootstrapLocalAdminKey(options.clientLabel);
			if (!adminBootstrap.ok || !adminBootstrap.fingerprint || !adminBootstrap.publicKey) {
				return { ok: false, error: adminBootstrap.error ?? "Failed to bootstrap local admin client key." };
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
			return { ok: false, error: errorMessage(err) };
		}
	}
}
