/**
 * Independent OS-service supervision for local `pika-node`, direct `$PIKA_NODE_HOME/node.sqlite`
 * (`0600`) `role: "admin"` bootstrap, PKCE `localJoinTicket` redemption, `⌘Q` survival policy,
 * and local `desktop: off|view|control` capability confirmation (RFC-004 Phase 3 & RFC-005 Phase 3).
 *
 * Delegates canonical path layout, OS service spec rendering, WebCrypto identity management,
 * versioned state store, join ticket signing/retry, and fail-closed idle probing to
 * `@pika/node/setup` and `@pika/protocol/crypto` (zero native dependencies).
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { access, readdir, readFile, rename, rm, stat, truncate } from "node:fs/promises";
import { homedir, hostname, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import {
	buildJoinSigningPayload,
	buildServicePathEnv,
	buildServiceSpec,
	CREDENTIAL,
	checkLinuxLinger,
	confirmDaemonIdle,
	type DaemonSocketProbeResult,
	detectServicePlatform,
	ensureDirs,
	isPidAlive as defaultIsPidAlive,
	JOIN_SIGN_PREFIX,
	LAUNCHD_LABEL,
	LOCAL_JOIN_TICKET_RE,
	loadConfig,
	loadIdentity,
	loadIdentityFile,
	type Paths,
	POSIX_STANDARD_BINS,
	parseLaunchctlServicePid,
	parseServiceNodeHome,
	paths as resolveNodePaths,
	postJoinRequest,
	probeDaemonOverSocket,
	readClientsFile,
	renderLaunchdPlist,
	renderSystemdUnit,
	renderWindowsSchtasksArgs,
	SYSTEMD_UNIT_NAME,
	type ServiceExecFn,
	saveConfig,
	signJoinTicket,
	upsertClient,
	upsertClientFile,
	WINDOWS_TASK_NAME,
	writeAtomic,
} from "@pika/node/setup";
import { fingerprint as computeSpkiFingerprint, type Identity, type StoredIdentity } from "@pika/protocol/crypto";
import { type ClientKey, type ClientsFile, fromBase64Url, toBase64Url } from "@pika/protocol/protocol";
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
	type LocalNodeLinkState,
	type LocalNodeServiceSpec,
	type LocalNodeStatus,
	type RtcHelperInstallResult,
	type RtcHelperStatus,
	sanitizeClientLabel,
} from "../shared/ipc";
import { joinServerPath } from "./auth";
import { errorMessage, inspectRtcHelperApp, installRtcHelperApp, writeAtomicAsync } from "./rtcHelper";

export {
	buildJoinSigningPayload as buildLocalJoinSigningPayload,
	buildServicePathEnv,
	buildServiceSpec as buildLocalServiceSpec,
	CREDENTIAL as NODE_CREDENTIAL_RE,
	checkLinuxLinger,
	detectServicePlatform as detectLocalServicePlatform,
	ensureDirs as ensureLocalNodeDirs,
	JOIN_SIGN_PREFIX,
	LAUNCHD_LABEL,
	LOCAL_JOIN_TICKET_RE,
	parseLaunchctlServicePid,
	parseServiceNodeHome,
	readClientsFile as readLocalClientsFile,
	renderLaunchdPlist,
	renderSystemdUnit,
	renderWindowsSchtasksArgs,
	resolveNodePaths as resolveLocalNodePaths,
	SYSTEMD_UNIT_NAME,
	type ServiceExecFn,
	upsertClientFile as upsertLocalClient,
	WINDOWS_TASK_NAME,
	writeAtomic as writeAtomicFile,
};

export type AsyncServiceExecFn = (cmd: string, args: string[]) => Promise<string | undefined> | string | undefined;
export type AsyncPathPredicate = (filePath: string) => Promise<boolean> | boolean;

export type LocalNodePaths = Paths;
export type StoredP256Identity = StoredIdentity;
export type LocalClientKey = ClientKey;
export type LocalClientsFile = ClientsFile;

export interface DaemonIdleProbeResult {
	running: boolean;
	confirmedIdle: boolean;
	activeRuns?: number;
	reason: "not-running" | "confirmed-idle" | "active-runs" | "unconfirmed-idle";
}

export interface LoadedP256Identity extends Identity {
	publicKeyBase64Url: string;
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
	execFn?: AsyncServiceExecFn;
	fetchFn?: typeof fetch;
	isPidAlive?: (pid: number) => boolean;
	probeSocket?: (socketPath: string) => Promise<DaemonSocketProbeResult>;
	pathExists?: AsyncPathPredicate;
	isExecutable?: AsyncPathPredicate;
	rtcHelperInstallDir?: string;
	rtcHelperResourcesPath?: string;
	rtcHelperSourceAppPath?: string;
	rtcHelperSourceBinaryPath?: string;
	now?: () => number;
	runtimeNegativeCacheTtlMs?: number;
	statusCacheTtlMs?: number;
	lingerCacheTtlMs?: number;
	rtcHelperCacheTtlMs?: number;
	daemonLogMaxBytes?: number;
}

export interface ResolvedLocalNodeRuntime {
	binPath: string;
	nodePath?: string;
	runnable: boolean;
	source: "explicit" | "env" | "runtime-link" | "bundled" | "workspace" | "path" | "fallback";
	error?: string;
}

const LOCAL_NODE_SETTINGS_FILE = "local-node-settings.json";
const DESKTOP_CLIENT_IDENTITY_FILE = "client-identity.json";
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRIES = 3;
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;
const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

export const DEFAULT_RUNTIME_NEGATIVE_CACHE_TTL_MS = 45_000;
export const DEFAULT_STATUS_CACHE_TTL_MS = 1_500;
export const DEFAULT_LINGER_CACHE_TTL_MS = 30_000;
export const DEFAULT_RTC_HELPER_CACHE_TTL_MS = 10_000;
export const DEFAULT_DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;

const defaultExecSync: ServiceExecFn = (cmd, args) => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	} catch {
		return undefined;
	}
};

function defaultExecAsync(cmd: string, args: string[]): Promise<string | undefined> {
	return new Promise((resolveOut) => {
		execFile(cmd, args, { encoding: "utf8", timeout: 5_000, windowsHide: true }, (err, stdout) => {
			if (err) resolveOut(undefined);
			else resolveOut(typeof stdout === "string" ? stdout : String(stdout ?? ""));
		});
	});
}

async function defaultPathExistsAsync(filePath: string): Promise<boolean> {
	try {
		await access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function defaultIsExecutableAsync(filePath: string): Promise<boolean> {
	try {
		if (!(await stat(filePath)).isFile()) return false;
		if (process.platform !== "win32") await access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

const toPosInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const firstNonEmpty = (...vals: unknown[]): string => vals.find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
const currentUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

function readJsonSafeSync<T>(filePath: string): T | undefined {
	if (!existsSync(filePath)) return undefined;
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

async function readJsonSafeAsync<T>(filePath: string): Promise<T | undefined> {
	try {
		return JSON.parse(await readFile(filePath, "utf8")) as T;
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

/** Discovers a real Node.js (`>= 22.19.0`) binary for OS service supervision, never an Electron binary. */
export async function resolveNodeExecutable(options: {
	explicitNodePath?: string;
	env?: NodeJS.ProcessEnv;
	homeDir?: string;
	pikaNodeRootDir?: string;
	platform?: NodeJS.Platform;
	execFn?: AsyncServiceExecFn;
	pathExists?: AsyncPathPredicate;
	isExecutable?: AsyncPathPredicate;
}): Promise<{ nodePath?: string; error?: string }> {
	if (options.explicitNodePath?.trim()) return { nodePath: options.explicitNodePath.trim() };
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? homedir();
	const platform = options.platform ?? process.platform;
	const execFn = options.execFn ?? defaultExecAsync;
	const fileExists = options.pathExists;
	const canExec = options.isExecutable ?? defaultIsExecutableAsync;
	const exeName = platform === "win32" ? "node.exe" : "node";

	const rawCandidates: Array<string | undefined> = [env.PIKA_NODE_NODE];
	if (options.pikaNodeRootDir) {
		const dotNodePath = join(options.pikaNodeRootDir, ".node-path");
		if (!fileExists || (await fileExists(dotNodePath))) {
			try {
				rawCandidates.push((await readFile(dotNodePath, "utf8")).trim());
			} catch {
				// Ignore unreadable or missing .node-path.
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
		if (!fileExists || (await fileExists(nvmDir))) {
			try {
				const versions = (await readdir(nvmDir))
					.map((entry) => ({ entry, semver: parseNodeSemver(entry) }))
					.filter((item): item is { entry: string; semver: [number, number, number] } => item.semver !== null)
					.sort((a, b) => b.semver[0] - a.semver[0] || b.semver[1] - a.semver[1] || b.semver[2] - a.semver[2]);
				rawCandidates.push(...versions.map((v) => join(nvmDir, v.entry, "bin", exeName)));
			} catch {
				// Ignore unreadable or missing nvm directory.
			}
		}
	}

	const candidates = dedupeStrings(rawCandidates).filter((c) => !isElectronBinaryPath(c));
	const seen = new Set(candidates);
	let foundTooOld: { path: string; version: string } | undefined;

	const checkCandidate = async (candidate: string): Promise<string | undefined> => {
		if (!(await canExec(candidate))) return undefined;
		const versionOut = await execFn(candidate, ["-v"]);
		if (!versionOut) return undefined;
		if (isSupportedNodeVersion(versionOut)) return candidate;
		foundTooOld ??= { path: candidate, version: versionOut.trim() };
		return undefined;
	};

	for (const candidate of candidates) {
		const ok = await checkCandidate(candidate);
		if (ok) return { nodePath: ok };
	}

	// Final POSIX fallback: ask the user's login shell where `node` lives.
	if (platform !== "win32") {
		const shellPath = env.SHELL?.trim() || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
		const loginNode = (await execFn(shellPath, ["-lc", "command -v node"]))?.trim().split(/\r?\n/).at(-1)?.trim();
		if (loginNode && isAbsolute(loginNode) && !seen.has(loginNode) && !isElectronBinaryPath(loginNode)) {
			const ok = await checkCandidate(loginNode);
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

async function resolvePikaNodeEntryFromDir(rootDir: string, fileExists: AsyncPathPredicate) {
	for (const [entrySegs, pkgSegs, needsNode] of ENTRY_SPECS) {
		const entry = join(rootDir, ...entrySegs);
		if (await fileExists(entry)) return { entry, packageDir: pkgSegs.length ? join(rootDir, ...pkgSegs) : rootDir, needsNode };
	}
	return null;
}

export async function resolveLocalNodeRuntime(options: {
	explicitBinPath?: string;
	explicitNodePath?: string;
	nodeHome: string;
	homeDir: string;
	resourcesPath?: string;
	isPackaged?: boolean;
	devRepoRoot?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	execFn?: AsyncServiceExecFn;
	pathExists?: AsyncPathPredicate;
	isExecutable?: AsyncPathPredicate;
}): Promise<ResolvedLocalNodeRuntime> {
	const explicitNode = options.explicitNodePath?.trim();
	if (options.explicitBinPath?.trim()) {
		return { binPath: options.explicitBinPath.trim(), ...(explicitNode ? { nodePath: explicitNode } : {}), runnable: true, source: "explicit" };
	}
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const fileExists = options.pathExists ?? defaultPathExistsAsync;
	const canExec = options.isExecutable ?? defaultIsExecutableAsync;
	const execFn = options.execFn ?? defaultExecAsync;

	const finalizeEntry = async (
		entry: string,
		packageDir: string | undefined,
		needsNode: boolean,
		source: ResolvedLocalNodeRuntime["source"],
	): Promise<ResolvedLocalNodeRuntime> => {
		let targetEntry = entry;
		let targetNeedsNode = needsNode;
		let targetPackageDir = packageDir;
		if (!needsNode && basename(entry) === "pika-node") {
			const siblingCli = resolve(dirname(entry), "..", "src", "cli.ts");
			if (await fileExists(siblingCli)) {
				targetEntry = siblingCli;
				targetNeedsNode = true;
				targetPackageDir = resolve(dirname(entry), "..");
			}
		}
		if (targetNeedsNode) {
			const resolvedNode = await resolveNodeExecutable({
				explicitNodePath: options.explicitNodePath,
				env,
				homeDir: options.homeDir,
				pikaNodeRootDir: targetPackageDir,
				platform,
				execFn,
				pathExists: options.pathExists,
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
	if (envBin && (await fileExists(envBin))) {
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
		const found = dir ? await resolvePikaNodeEntryFromDir(dir, fileExists) : null;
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
		if (await canExec(candidate)) return finalizeEntry(candidate, undefined, false, "path");
	}

	return {
		binPath: "pika-node",
		...(explicitNode ? { nodePath: explicitNode } : {}),
		runnable: false,
		source: "fallback",
		error: "Local pika-node runtime was not found. Reinstall pika.app or install pika-node in PATH.",
	};
}

export function probeLocalDaemonSocketIdle(socketPath: string, timeoutMs = 1_500): Promise<DaemonSocketProbeResult> {
	return probeDaemonOverSocket(socketPath, { timeoutMs, clientVersion: "desktop" });
}

export async function loadOrCreateP256Identity(identityPath: string): Promise<LoadedP256Identity> {
	const identity = await loadIdentityFile(identityPath, true);
	return { ...identity, publicKeyBase64Url: toBase64Url(identity.spki) };
}

export function signLocalJoinTicket(identity: Pick<Identity, "privateKey" | "spki">, pktSecret: string): Promise<string> {
	return signJoinTicket(identity, pktSecret);
}

async function readIdentitySummaryAsync(
	filePath: string,
	requireVersion1: boolean,
): Promise<{ publicKey: string; fingerprint: string } | undefined> {
	const stored = await readJsonSafeAsync<Partial<StoredIdentity>>(filePath);
	if (!stored || (requireVersion1 && stored.version !== 1) || typeof stored.publicKey !== "string") return undefined;
	const spki = fromBase64Url(stored.publicKey);
	return spki && spki.length > 0 ? { publicKey: stored.publicKey, fingerprint: sha256Hex(spki) } : undefined;
}

async function needsServiceFileRewrite(targetPath: string, expectedContent: string): Promise<boolean> {
	try {
		return (await readFile(targetPath, "utf8")) !== expectedContent;
	} catch {
		return true;
	}
}

async function writeServiceFile(targetPath: string, content: string): Promise<void> {
	await writeAtomicAsync(targetPath, content, 0o644);
}

async function checkLinuxLingerAsync(user: string | undefined, execFn: AsyncServiceExecFn): Promise<LocalNodeLingerInfo> {
	let targetUser = user;
	if (!targetUser) {
		try {
			targetUser = process.env.USER || userInfo().username;
		} catch {
			targetUser = process.env.USER || "";
		}
	}
	if (!targetUser) return { status: "unknown" };

	const output = await execFn("loginctl", ["show-user", targetUser, "-p", "Linger"]);
	if (output === undefined) return { status: "unknown" };

	const match = /^\s*Linger\s*=\s*(yes|no)\s*$/im.exec(output);
	if (!match?.[1]) return { status: "unknown" };
	if (match[1].toLowerCase() === "yes") return { status: "enabled" };
	return { status: "disabled", guidance: `Run: loginctl enable-linger ${targetUser}` };
}

interface RawJoinResponse {
	nodeId?: unknown;
	name?: unknown;
	credential?: unknown;
	adminClient?: unknown;
	error?: unknown;
	message?: unknown;
}

interface ConfigSummary {
	serverUrl?: string;
	desktopPolicy: DesktopPolicy;
}

export class LocalNodeController {
	private readonly paths: Paths;
	private readonly homeDir: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly execFn: AsyncServiceExecFn;
	private readonly syncExecFn: ServiceExecFn;
	private readonly fetchFn: typeof fetch;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly probeSocket: (socketPath: string) => Promise<DaemonSocketProbeResult>;
	private readonly pathExists: AsyncPathPredicate;
	private readonly isExecutable: AsyncPathPredicate;
	private readonly opts: LocalNodeControllerOptions;
	private readonly now: () => number;
	private readonly runtimeNegativeCacheTtlMs: number;
	private readonly statusCacheTtlMs: number;
	private readonly lingerCacheTtlMs: number;
	private readonly rtcHelperCacheTtlMs: number;
	private readonly daemonLogMaxBytes: number;

	private cachedRuntime?: { value: ResolvedLocalNodeRuntime; expiresAt?: number };
	private runtimeInFlight?: Promise<ResolvedLocalNodeRuntime>;
	private runtimeGen = 0;

	private cachedLinger?: { value: LocalNodeLingerInfo; expiresAt: number };
	private lingerInFlight?: Promise<LocalNodeLingerInfo>;

	private cachedRtcHelper?: { value: RtcHelperStatus; expiresAt: number };
	private rtcHelperInFlight?: Promise<RtcHelperStatus>;

	private statusCache?: { value: LocalNodeStatus; expiresAt: number };
	private statusInFlight?: Promise<LocalNodeStatus>;
	private statusCacheGen = 0;

	private lifecycleChain: Promise<void> = Promise.resolve();
	private lastStartError?: string;

	constructor(options: LocalNodeControllerOptions) {
		this.opts = options;
		this.homeDir = options.homeDir ?? homedir();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.paths = resolveNodePaths(options.nodeHome ?? (this.env.PIKA_NODE_HOME?.trim() || join(this.homeDir, ".pika-node")));
		this.execFn = options.execFn ?? defaultExecAsync;
		this.syncExecFn = options.execFn
			? (cmd, args) => {
					try {
						const res = options.execFn!(cmd, args);
						return typeof res === "string" ? res : undefined;
					} catch {
						return undefined;
					}
				}
			: defaultExecSync;
		this.fetchFn = options.fetchFn ?? globalThis.fetch;
		this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
		this.probeSocket = options.probeSocket ?? probeLocalDaemonSocketIdle;
		this.pathExists = options.pathExists ?? defaultPathExistsAsync;
		this.isExecutable = options.isExecutable ?? defaultIsExecutableAsync;
		this.now = options.now ?? (() => Date.now());
		this.runtimeNegativeCacheTtlMs = options.runtimeNegativeCacheTtlMs ?? DEFAULT_RUNTIME_NEGATIVE_CACHE_TTL_MS;
		this.statusCacheTtlMs = options.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS;
		this.lingerCacheTtlMs = options.lingerCacheTtlMs ?? DEFAULT_LINGER_CACHE_TTL_MS;
		this.rtcHelperCacheTtlMs = options.rtcHelperCacheTtlMs ?? DEFAULT_RTC_HELPER_CACHE_TTL_MS;
		this.daemonLogMaxBytes = options.daemonLogMaxBytes ?? DEFAULT_DAEMON_LOG_MAX_BYTES;
	}

	private async execAsync(cmd: string, args: string[]): Promise<string | undefined> {
		try {
			return await this.execFn(cmd, args);
		} catch {
			return undefined;
		}
	}

	private invalidateStatusCache(): void {
		this.statusCacheGen++;
		this.statusCache = undefined;
		this.statusInFlight = undefined;
	}

	private invalidateRtcHelperCache(): void {
		this.cachedRtcHelper = undefined;
		this.rtcHelperInFlight = undefined;
	}

	private runLifecycleExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.lifecycleChain;
		let release!: () => void;
		this.lifecycleChain = new Promise<void>((resolveLock) => {
			release = resolveLock;
		});
		return prev.then(fn).finally(() => release());
	}

	async resolveRuntime(forceRefresh = false): Promise<ResolvedLocalNodeRuntime> {
		if (!forceRefresh) {
			if (this.cachedRuntime) {
				const { value, expiresAt } = this.cachedRuntime;
				if (value.runnable) {
					if (value.source === "explicit" || (await this.pathExists(value.binPath))) {
						return value;
					}
				} else if (expiresAt !== undefined && this.now() < expiresAt) {
					return value;
				}
			}
			if (this.runtimeInFlight) return this.runtimeInFlight;
		} else {
			this.runtimeGen++;
			this.cachedRuntime = undefined;
			this.runtimeInFlight = undefined;
		}

		const gen = this.runtimeGen;
		const promise = resolveLocalNodeRuntime({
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
			pathExists: this.opts.pathExists,
			isExecutable: this.isExecutable,
		})
			.then((resolved) => {
				if (this.runtimeGen === gen) {
					this.cachedRuntime = resolved.runnable
						? { value: resolved }
						: { value: resolved, expiresAt: this.now() + this.runtimeNegativeCacheTtlMs };
				}
				return resolved;
			})
			.finally(() => {
				if (this.runtimeInFlight === promise) this.runtimeInFlight = undefined;
			});
		this.runtimeInFlight = promise;
		return promise;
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
		return readJsonSafeSync<Partial<LocalNodeSettings>>(this.getSettingsPath())?.stopLocalNodeOnQuit === true;
	}

	private async readStopLocalNodeOnQuitAsync(): Promise<boolean> {
		return (await readJsonSafeAsync<Partial<LocalNodeSettings>>(this.getSettingsPath()))?.stopLocalNodeOnQuit === true;
	}

	setStopLocalNodeOnQuit(enabled: boolean): boolean {
		const value = Boolean(enabled);
		writeAtomic(this.getSettingsPath(), `${JSON.stringify({ stopLocalNodeOnQuit: value }, null, 2)}\n`, 0o600);
		this.invalidateStatusCache();
		return value;
	}

	async getServiceSpec(runtime?: ResolvedLocalNodeRuntime): Promise<LocalNodeServiceSpec> {
		const resolvedRuntime = runtime ?? (await this.resolveRuntime());
		const spec = buildServiceSpec({
			paths: this.paths,
			binPath: resolvedRuntime.binPath,
			nodePath: resolvedRuntime.nodePath,
			homeDir: this.homeDir,
			platform: this.platform,
			env: this.env,
			user: this.opts.user,
			execFn: () => undefined,
		});
		if (spec.platform === "linux") {
			const linger = await this.getLingerStatus();
			spec.lingerStatus = linger.status;
			if (linger.guidance) spec.lingerGuidance = linger.guidance;
			else delete spec.lingerGuidance;
		}
		return spec;
	}

	async getLingerStatus(forceRefresh = false): Promise<LocalNodeLingerInfo> {
		if (detectServicePlatform(this.platform, this.env) !== "linux") {
			return { status: "not_applicable" };
		}
		if (!forceRefresh) {
			if (this.cachedLinger && this.now() < this.cachedLinger.expiresAt) {
				return this.cachedLinger.value;
			}
			if (this.lingerInFlight) return this.lingerInFlight;
		}
		const promise = checkLinuxLingerAsync(this.opts.user, (cmd, args) => this.execAsync(cmd, args))
			.then((info) => {
				this.cachedLinger = { value: info, expiresAt: this.now() + this.lingerCacheTtlMs };
				return info;
			})
			.finally(() => {
				if (this.lingerInFlight === promise) this.lingerInFlight = undefined;
			});
		this.lingerInFlight = promise;
		return promise;
	}

	async getRtcHelperStatus(forceRefresh = false): Promise<RtcHelperStatus> {
		if (!forceRefresh) {
			if (this.cachedRtcHelper && this.now() < this.cachedRtcHelper.expiresAt) {
				return this.cachedRtcHelper.value;
			}
			if (this.rtcHelperInFlight) return this.rtcHelperInFlight;
		}
		const promise = inspectRtcHelperApp({ homeDir: this.homeDir, installDir: this.opts.rtcHelperInstallDir, platform: this.platform })
			.then((status) => {
				this.cachedRtcHelper = { value: status, expiresAt: this.now() + this.rtcHelperCacheTtlMs };
				return status;
			})
			.finally(() => {
				if (this.rtcHelperInFlight === promise) this.rtcHelperInFlight = undefined;
			});
		this.rtcHelperInFlight = promise;
		return promise;
	}

	async installRtcHelper(): Promise<RtcHelperInstallResult> {
		const res = await installRtcHelperApp({
			sourceAppPath: this.opts.rtcHelperSourceAppPath,
			sourceBinaryPath: this.opts.rtcHelperSourceBinaryPath,
			resourcesPath: this.opts.rtcHelperResourcesPath ?? this.opts.resourcesPath,
			installDir: this.opts.rtcHelperInstallDir,
			homeDir: this.homeDir,
			platform: this.platform,
			nodeHome: this.paths.home,
			updateNodeConfig: true,
		});
		this.invalidateRtcHelperCache();
		this.invalidateStatusCache();
		return res;
	}

	private async readDaemonPid(): Promise<number | undefined> {
		try {
			return toPosInt(Number.parseInt((await readFile(this.paths.pid, "utf8")).trim(), 10));
		} catch {
			return undefined;
		}
	}

	private readDaemonPidSync(): number | undefined {
		if (!existsSync(this.paths.pid)) return undefined;
		try {
			return toPosInt(Number.parseInt(readFileSync(this.paths.pid, "utf8").trim(), 10));
		} catch {
			return undefined;
		}
	}

	private async readDaemonStateSummary(expectedPid: number | undefined): Promise<{
		daemonVersion?: string;
		daemonBuildNumber?: number;
		linkState?: LocalNodeLinkState;
		linkUrl?: string;
		linkError?: string;
		linkSince?: number;
	}> {
		try {
			const raw = JSON.parse(await readFile(this.paths.state, "utf8")) as Record<string, unknown>;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			const statePid = typeof raw.pid === "number" ? toPosInt(raw.pid) : undefined;
			if (expectedPid !== undefined && statePid !== undefined && statePid !== expectedPid) return {};
			const daemonVersion = typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : undefined;
			const daemonBuildNumber = typeof raw.buildNumber === "number" ? toPosInt(raw.buildNumber) : undefined;
			const link = raw.link && typeof raw.link === "object" && !Array.isArray(raw.link) ? (raw.link as Record<string, unknown>) : undefined;
			const rawState = link?.state;
			const linkState: LocalNodeLinkState | undefined =
				rawState === "connecting" || rawState === "online" || rawState === "offline" || rawState === "disabled" ? rawState : undefined;
			const linkUrl = typeof link?.url === "string" && link.url.trim() ? link.url.trim() : undefined;
			const linkError = typeof link?.error === "string" && link.error.trim() ? link.error.trim() : undefined;
			const linkSince = typeof link?.since === "number" && Number.isFinite(link.since) && link.since >= 0 ? link.since : undefined;
			return {
				...(daemonVersion ? { daemonVersion } : {}),
				...(daemonBuildNumber !== undefined ? { daemonBuildNumber } : {}),
				...(linkState ? { linkState } : {}),
				...(linkUrl ? { linkUrl } : {}),
				...(linkError ? { linkError } : {}),
				...(linkSince !== undefined ? { linkSince } : {}),
			};
		} catch {
			return {};
		}
	}

	private async readInstalledServiceNodeHome(spec: LocalNodeServiceSpec): Promise<string | undefined> {
		if (!spec.targetPath) return undefined;
		try {
			return parseServiceNodeHome(await readFile(spec.targetPath, "utf8"), spec.platform);
		} catch {
			return undefined;
		}
	}

	private readInstalledServiceNodeHomeSync(spec: LocalNodeServiceSpec): string | undefined {
		if (!spec.targetPath || !existsSync(spec.targetPath)) return undefined;
		try {
			return parseServiceNodeHome(readFileSync(spec.targetPath, "utf8"), spec.platform);
		} catch {
			return undefined;
		}
	}

	private isDifferentNodeHome(otherHome: string | undefined): boolean {
		if (!otherHome) return false;
		return resolve(otherHome) !== resolve(this.paths.home);
	}

	private async isServiceInstalled(spec: LocalNodeServiceSpec): Promise<boolean> {
		if (spec.targetPath) {
			if (!(await defaultPathExistsAsync(spec.targetPath))) return false;
			const installedNodeHome = await this.readInstalledServiceNodeHome(spec);
			return !this.isDifferentNodeHome(installedNodeHome);
		}
		return spec.platform === "win32" && (await this.execAsync("schtasks", ["/QUERY", "/TN", WINDOWS_TASK_NAME])) !== undefined;
	}

	private async detectRunningPid(spec: LocalNodeServiceSpec, daemonPid: number | undefined): Promise<number | undefined> {
		if (daemonPid !== undefined && this.isPidAlive(daemonPid)) return daemonPid;
		if (spec.platform !== "darwin") return undefined;
		if (this.isDifferentNodeHome(await this.readInstalledServiceNodeHome(spec))) return undefined;
		return parseLaunchctlServicePid(await this.execAsync("launchctl", ["list", LAUNCHD_LABEL]));
	}

	private async isServiceRunning(spec: LocalNodeServiceSpec, detectedPid: number | undefined): Promise<boolean> {
		if (detectedPid !== undefined) return true;
		if (spec.platform !== "linux") return false;
		if (this.isDifferentNodeHome(await this.readInstalledServiceNodeHome(spec))) return false;
		return (await this.execAsync("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME]))?.trim() === "active";
	}

	private isServiceRunningSync(spec: LocalNodeServiceSpec, daemonPid: number | undefined): boolean {
		if (daemonPid !== undefined && this.isPidAlive(daemonPid)) return true;
		if (this.isDifferentNodeHome(this.readInstalledServiceNodeHomeSync(spec))) return false;
		if (spec.platform === "darwin") {
			return parseLaunchctlServicePid(this.syncExecFn("launchctl", ["list", LAUNCHD_LABEL])) !== undefined;
		}
		return spec.platform === "linux" && this.syncExecFn("systemctl", ["--user", "is-active", SYSTEMD_UNIT_NAME])?.trim() === "active";
	}

	private async readConfigSummaryAt(configPath: string): Promise<ConfigSummary> {
		try {
			const raw = JSON.parse(await readFile(configPath, "utf8")) as unknown;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { desktopPolicy: "off" };
			const rec = raw as Record<string, unknown>;
			if (rec.version !== 1) return { desktopPolicy: "off" };

			let desktopPolicy: DesktopPolicy = "off";
			if (rec.desktop !== undefined) {
				if (!isValidDesktopPolicy(rec.desktop)) return { desktopPolicy: "off" };
				desktopPolicy = rec.desktop;
			}

			let serverUrl: string | undefined;
			if (rec.server !== undefined) {
				if (!rec.server || typeof rec.server !== "object" || Array.isArray(rec.server)) return { desktopPolicy: "off" };
				const srv = rec.server as Record<string, unknown>;
				if (typeof srv.url !== "string" || !/^https?:\/\/[^/]+/.test(srv.url)) return { desktopPolicy: "off" };
				if (typeof srv.credential !== "string" || !CREDENTIAL.test(srv.credential)) return { desktopPolicy: "off" };
				serverUrl = srv.url.replace(/\/+$/, "");
			}

			return { desktopPolicy, ...(serverUrl ? { serverUrl } : {}) };
		} catch {
			return { desktopPolicy: "off" };
		}
	}

	private async readConfigSummary(): Promise<ConfigSummary> {
		return this.readConfigSummaryAt(this.paths.config);
	}

	private async readRegisteredServerUrl(): Promise<string | undefined> {
		return (await this.readConfigSummary()).serverUrl;
	}

	async isRegisteredForServer(serverUrl: string): Promise<boolean> {
		const registered = await this.readRegisteredServerUrl();
		return Boolean(registered && registered === serverUrl.trim().replace(/\/+$/, ""));
	}

	/**
	 * Checks whether another local node directory on this machine (the installed OS service's
	 * `PIKA_NODE_HOME` or the default `~/.pika-node`) is already registered to `serverUrl`.
	 * Prevents isolated dev/preview profiles from silently enrolling duplicate nodes for the same host.
	 */
	async findConflictingRegisteredNodeHome(serverUrl: string): Promise<string | undefined> {
		const normalizedTarget = serverUrl.trim().replace(/\/+$/, "");
		if (!normalizedTarget) return undefined;
		const spec = await this.getServiceSpec();
		const installedHome = await this.readInstalledServiceNodeHome(spec);
		const defaultHome = join(this.homeDir, ".pika-node");
		for (const candidate of dedupeStrings([installedHome, defaultHome])) {
			if (!this.isDifferentNodeHome(candidate)) continue;
			const candidateConfig = resolveNodePaths(candidate).config;
			const summary = await this.readConfigSummaryAt(candidateConfig);
			if (summary.serverUrl === normalizedTarget) return resolve(candidate);
		}
		return undefined;
	}

	private async rotateDaemonLogIfNeeded(): Promise<void> {
		if (this.daemonLogMaxBytes <= 0) return;
		try {
			const st = await stat(this.paths.daemonLog);
			if (!st.isFile() || st.size <= this.daemonLogMaxBytes) return;
			const rotatedPath = `${this.paths.daemonLog}.1`;
			try {
				await rename(this.paths.daemonLog, rotatedPath);
			} catch {
				try {
					await rm(rotatedPath, { force: true });
					await rename(this.paths.daemonLog, rotatedPath);
				} catch {
					await truncate(this.paths.daemonLog, 0);
				}
			}
		} catch {
			// Best-effort rotation; missing log or transient FS error must never block service start.
		}
	}

	private async reloadLaunchdService(targetPath: string): Promise<void> {
		await this.execAsync("launchctl", ["unload", targetPath]);
		if ((await this.execAsync("launchctl", ["load", "-w", targetPath])) === undefined) {
			const uid = currentUid();
			if (uid !== undefined) {
				await this.execAsync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
				await this.execAsync("launchctl", ["bootstrap", `gui/${uid}`, targetPath]);
				await this.execAsync("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
				return;
			}
		}
		await this.execAsync("launchctl", ["start", LAUNCHD_LABEL]);
	}

	async getDesktopPolicy(): Promise<DesktopPolicyState> {
		const [configSummary, rtcHelper] = await Promise.all([this.readConfigSummary(), this.getRtcHelperStatus()]);
		return { policy: configSummary.desktopPolicy, configPath: this.paths.config, rtcHelper };
	}

	async setDesktopPolicy(policy: unknown, options?: DesktopPolicySetOptions): Promise<DesktopPolicyResult> {
		const current = await this.getDesktopPolicy();
		const fail = (error: string): DesktopPolicyResult => ({ ok: false, policy: current.policy, error, rtcHelper: current.rtcHelper });
		if (!isValidDesktopPolicy(policy)) return fail('Invalid desktop policy. Expected "off", "view", or "control".');
		if (options?.confirmed !== true) return fail("Explicit local confirmation is required before changing the desktop capability policy.");
		try {
			ensureDirs(this.paths);
			const config = loadConfig(this.paths);
			config.desktop = policy;
			if ((policy === "view" || policy === "control") && current.rtcHelper.supported && current.rtcHelper.installed && !config.rtcHelperPath) {
				config.rtcHelperPath = current.rtcHelper.binaryPath;
			}
			saveConfig(this.paths, config);
			this.invalidateStatusCache();
			return { ok: true, policy, rtcHelper: await this.getRtcHelperStatus() };
		} catch (err) {
			return fail(errorMessage(err));
		}
	}

	private async computeStatus(): Promise<LocalNodeStatus> {
		const runtime = await this.resolveRuntime();
		const spec = await this.getServiceSpec(runtime);
		const [daemonPid, configSummary, nodeIdentity, adminIdentity, stopLocalNodeOnQuit, rtcHelper, installed] = await Promise.all([
			this.readDaemonPid(),
			this.readConfigSummary(),
			readIdentitySummaryAsync(this.paths.identity, true),
			readIdentitySummaryAsync(this.getClientIdentityPath(), false),
			this.readStopLocalNodeOnQuitAsync(),
			this.getRtcHelperStatus(),
			this.isServiceInstalled(spec),
		]);
		const detectedPid = await this.detectRunningPid(spec, daemonPid);
		const running = await this.isServiceRunning(spec, detectedPid);
		const daemonState = running ? await this.readDaemonStateSummary(detectedPid) : {};
		const effectiveStartError = this.lastStartError ?? (!runtime.runnable ? runtime.error : undefined);

		return {
			installed,
			running,
			...(detectedPid !== undefined && running ? { pid: detectedPid } : {}),
			...daemonState,
			nodeHome: this.paths.home,
			platform: spec.platform,
			...(spec.targetPath ? { servicePath: spec.targetPath } : {}),
			lingerStatus: spec.lingerStatus,
			...(spec.lingerGuidance ? { lingerGuidance: spec.lingerGuidance } : {}),
			stopLocalNodeOnQuit,
			desktopPolicy: configSummary.desktopPolicy,
			...(configSummary.serverUrl ? { serverUrl: configSummary.serverUrl } : {}),
			nodeRegistered: configSummary.serverUrl !== undefined,
			...(nodeIdentity ? { nodePublicKey: nodeIdentity.publicKey, nodeFingerprint: nodeIdentity.fingerprint } : {}),
			...(adminIdentity ? { adminKeyFingerprint: adminIdentity.fingerprint } : {}),
			...(runtime.runnable ? { binPath: runtime.binPath } : {}),
			...(runtime.nodePath ? { nodePath: runtime.nodePath } : {}),
			...(effectiveStartError && !running ? { startError: effectiveStartError } : {}),
			rtcHelper,
		};
	}

	async getStatus(forceRefresh = false): Promise<LocalNodeStatus> {
		if (!forceRefresh) {
			if (this.statusCache && this.statusCacheTtlMs > 0 && this.now() < this.statusCache.expiresAt) {
				return this.statusCache.value;
			}
			if (this.statusInFlight) return this.statusInFlight;
		} else {
			this.invalidateStatusCache();
		}

		const gen = this.statusCacheGen;
		const promise = this.computeStatus()
			.then((status) => {
				if (this.statusCacheGen === gen && this.statusCacheTtlMs > 0) {
					this.statusCache = { value: status, expiresAt: this.now() + this.statusCacheTtlMs };
				}
				return status;
			})
			.finally(() => {
				if (this.statusInFlight === promise) this.statusInFlight = undefined;
			});
		this.statusInFlight = promise;
		return promise;
	}

	/** Shared fail-closed daemon idle confirmation (`@pika/node/setup`, `COMPATIBILITY.md` §1.5). */
	async confirmDaemonIdle(spec?: LocalNodeServiceSpec, knownPid?: number): Promise<DaemonIdleProbeResult> {
		const resolvedSpec = spec ?? (await this.getServiceSpec());
		const daemonPid = knownPid ?? (await this.readDaemonPid());
		const detectedPid = await this.detectRunningPid(resolvedSpec, daemonPid);
		const running = await this.isServiceRunning(resolvedSpec, detectedPid);
		const res = await confirmDaemonIdle(this.paths, {
			running,
			knownRunningPid: detectedPid,
			isPidAlive: this.isPidAlive,
			probeSocket: (socketPath) => this.probeSocket(socketPath),
			timeoutMs: 1_500,
			clientVersion: "desktop",
		});
		return {
			running: res.running,
			confirmedIdle: res.confirmedIdle,
			...(res.activeRuns !== undefined ? { activeRuns: res.activeRuns } : {}),
			reason: res.reason.replaceAll("_", "-") as DaemonIdleProbeResult["reason"],
		};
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
		return { ok: true, deferredRestart: true, deferredReason: idle.reason, status: await this.getStatus(true), spec };
	}

	private async failStartAction(error: string, spec?: LocalNodeServiceSpec): Promise<LocalNodeActionResult> {
		this.lastStartError = error;
		return { ok: false, error, status: await this.getStatus(true), ...(spec ? { spec } : {}) };
	}

	private async installServiceLocked(
		options: {
			dryRun?: boolean;
			forceRestart?: boolean;
			preResolved?: { runtime: ResolvedLocalNodeRuntime; spec: LocalNodeServiceSpec };
		} = {},
	): Promise<LocalNodeActionResult> {
		const runtime = options.preResolved?.runtime ?? (await this.resolveRuntime(true));
		const spec = options.preResolved?.spec ?? (await this.getServiceSpec(runtime));
		if (options.dryRun) return { ok: true, status: await this.getStatus(true), spec };
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		const runningPid = await this.detectRunningPid(spec, await this.readDaemonPid());
		const running = await this.isServiceRunning(spec, runningPid);
		const deferred = await this.deferIfNotIdle(spec, running, runningPid, options.forceRestart);
		if (deferred) return deferred;

		try {
			ensureDirs(this.paths);
			await this.rotateDaemonLogIfNeeded();
			if (spec.platform === "darwin" && spec.targetPath) {
				await writeServiceFile(spec.targetPath, spec.content);
				await this.reloadLaunchdService(spec.targetPath);
			} else if (spec.platform === "linux" && spec.targetPath) {
				await writeServiceFile(spec.targetPath, spec.content);
				await this.execAsync("systemctl", ["--user", "daemon-reload"]);
				await this.execAsync("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				await this.execAsync("schtasks", renderWindowsSchtasksArgs({ paths: this.paths, binPath: runtime.binPath, nodePath: runtime.nodePath }));
			}
			this.lastStartError = undefined;
			return { ok: true, status: await this.getStatus(true), spec };
		} catch (err) {
			return this.failStartAction(errorMessage(err), spec);
		}
	}

	installService(options: { dryRun?: boolean; forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		return this.runLifecycleExclusive(() => this.installServiceLocked(options));
	}

	private async startLocked(options: { forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		const runtime = await this.resolveRuntime(true);
		const spec = await this.getServiceSpec(runtime);
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		try {
			ensureDirs(this.paths);
			const runningPid = await this.detectRunningPid(spec, await this.readDaemonPid());
			const running = await this.isServiceRunning(spec, runningPid);
			if ((spec.platform === "darwin" || spec.platform === "linux") && spec.targetPath) {
				const needsRewrite = await needsServiceFileRewrite(spec.targetPath, spec.content);
				if (needsRewrite) {
					const deferred = await this.deferIfNotIdle(spec, running, runningPid, options.forceRestart);
					if (deferred) return deferred;
					await this.rotateDaemonLogIfNeeded();
					await writeServiceFile(spec.targetPath, spec.content);
					if (spec.platform === "darwin") await this.reloadLaunchdService(spec.targetPath);
					else await this.execAsync("systemctl", ["--user", "daemon-reload"]);
				} else if (spec.platform === "darwin") {
					if (!running || options.forceRestart) await this.rotateDaemonLogIfNeeded();
					if ((await this.execAsync("launchctl", ["load", "-w", spec.targetPath])) === undefined) {
						const uid = currentUid();
						if (uid !== undefined) {
							await this.execAsync("launchctl", ["bootstrap", `gui/${uid}`, spec.targetPath]);
							if (!running || options.forceRestart) await this.execAsync("launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]);
						}
					} else {
						await this.execAsync("launchctl", ["start", LAUNCHD_LABEL]);
					}
				} else if (!running || options.forceRestart) {
					await this.rotateDaemonLogIfNeeded();
				}
				if (spec.platform === "linux") await this.execAsync("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				if (!running || options.forceRestart) await this.rotateDaemonLogIfNeeded();
				await this.execAsync("schtasks", ["/RUN", "/TN", WINDOWS_TASK_NAME]);
			}
			this.lastStartError = undefined;
			return { ok: true, status: await this.getStatus(true), spec };
		} catch (err) {
			return this.failStartAction(errorMessage(err), spec);
		}
	}

	start(options: { forceRestart?: boolean } = {}): Promise<LocalNodeActionResult> {
		return this.runLifecycleExclusive(() => this.startLocked(options));
	}

	private async ensureRunningLocked(
		options: { requireRegistered?: boolean; expectedServerUrl?: string; forceRestart?: boolean } = {},
	): Promise<LocalNodeActionResult> {
		const registeredUrl = await this.readRegisteredServerUrl();
		if ((options.requireRegistered ?? true) && !registeredUrl) {
			return { ok: false, error: "Local pika-node is not registered with a server yet.", status: await this.getStatus(true) };
		}
		if (options.expectedServerUrl && registeredUrl) {
			const expected = options.expectedServerUrl.trim().replace(/\/+$/, "");
			if (expected && registeredUrl !== expected) {
				return { ok: false, error: `Local pika-node is registered to ${registeredUrl}, not ${expected}.`, status: await this.getStatus(true) };
			}
		}

		const runtime = await this.resolveRuntime(true);
		const spec = await this.getServiceSpec(runtime);
		if (spec.platform === "container") {
			return { ok: false, error: "OS service supervision is unavailable in a container environment.", status: await this.getStatus(true), spec };
		}
		if (!runtime.runnable) return this.failStartAction(runtime.error ?? "Local pika-node runtime was not found.", spec);

		const daemonPid = await this.readDaemonPid();
		const detectedPid = await this.detectRunningPid(spec, daemonPid);
		const running = await this.isServiceRunning(spec, detectedPid);
		const configMatches = !spec.targetPath || !(await needsServiceFileRewrite(spec.targetPath, spec.content));
		if (running && configMatches) {
			this.lastStartError = undefined;
			return { ok: true, status: await this.getStatus(true), spec };
		}
		const deferred = await this.deferIfNotIdle(spec, running, detectedPid, options.forceRestart);
		if (deferred) return deferred;
		return this.installServiceLocked({ forceRestart: options.forceRestart, preResolved: { runtime, spec } });
	}

	ensureRunning(
		options: { requireRegistered?: boolean; expectedServerUrl?: string; forceRestart?: boolean } = {},
	): Promise<LocalNodeActionResult> {
		return this.runLifecycleExclusive(() => this.ensureRunningLocked(options));
	}

	private async stopLocked(): Promise<LocalNodeActionResult> {
		const spec = await this.getServiceSpec();
		try {
			if (this.isDifferentNodeHome(await this.readInstalledServiceNodeHome(spec))) {
				return { ok: true, status: await this.getStatus(true), spec };
			}
			if (spec.platform === "darwin" && spec.targetPath) {
				await this.execAsync("launchctl", ["unload", spec.targetPath]);
				const uid = currentUid();
				if (uid !== undefined) {
					const detectedPid = await this.detectRunningPid(spec, await this.readDaemonPid());
					if (await this.isServiceRunning(spec, detectedPid)) {
						await this.execAsync("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
					}
				}
			} else if (spec.platform === "linux") {
				await this.execAsync("systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				await this.execAsync("schtasks", ["/END", "/TN", WINDOWS_TASK_NAME]);
			}
			return { ok: true, status: await this.getStatus(true), spec };
		} catch (err) {
			return { ok: false, error: errorMessage(err), status: await this.getStatus(true), spec };
		}
	}

	stop(): Promise<LocalNodeActionResult> {
		return this.runLifecycleExclusive(() => this.stopLocked());
	}

	/** Synchronous stop strictly for Electron's synchronous `will-quit` lifecycle hook. */
	stopSync(): { ok: boolean; error?: string; spec: LocalNodeServiceSpec } {
		const spec = buildServiceSpec({
			paths: this.paths,
			binPath: this.cachedRuntime?.value.binPath ?? this.opts.binPath ?? "pika-node",
			nodePath: this.cachedRuntime?.value.nodePath ?? this.opts.nodePath,
			homeDir: this.homeDir,
			platform: this.platform,
			env: this.env,
			user: this.opts.user,
			execFn: () => undefined,
		});
		try {
			if (this.isDifferentNodeHome(this.readInstalledServiceNodeHomeSync(spec))) {
				this.invalidateStatusCache();
				return { ok: true, spec };
			}
			if (spec.platform === "darwin" && spec.targetPath) {
				this.syncExecFn("launchctl", ["unload", spec.targetPath]);
				const uid = currentUid();
				if (uid !== undefined && this.isServiceRunningSync(spec, this.readDaemonPidSync())) {
					this.syncExecFn("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
				}
			} else if (spec.platform === "linux") {
				this.syncExecFn("systemctl", ["--user", "stop", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.syncExecFn("schtasks", ["/END", "/TN", WINDOWS_TASK_NAME]);
			}
			this.invalidateStatusCache();
			return { ok: true, spec };
		} catch (err) {
			this.invalidateStatusCache();
			return { ok: false, error: errorMessage(err), spec };
		}
	}

	handleAppQuit(): LocalQuitResult {
		if (!this.getStopLocalNodeOnQuit()) return { stopped: false, reason: "keep_running_on_quit" };
		if (detectServicePlatform(this.platform, this.env) === "container") return { stopped: false, reason: "unsupported_platform" };
		this.stopSync();
		return { stopped: true, reason: "stopped_on_quit" };
	}

	async bootstrapLocalAdminKey(label?: string): Promise<LocalNodeAdminBootstrapResult> {
		try {
			ensureDirs(this.paths);
			const identity = await loadIdentityFile(this.getClientIdentityPath(), true);
			const entry = upsertClient(this.paths, {
				fingerprint: identity.fingerprint,
				publicKey: toBase64Url(identity.spki),
				label: sanitizeClientLabel(label, "pika Desktop"),
				addedAt: Date.now(),
				role: "admin",
			});
			this.invalidateStatusCache();
			return { ok: true, fingerprint: entry.fingerprint, publicKey: entry.publicKey, label: entry.label, clientsPath: this.paths.db };
		} catch (err) {
			return { ok: false, clientsPath: this.paths.db, error: errorMessage(err) };
		}
	}

	async trustLocalClientKey(publicKeyBase64Url: string, label?: string): Promise<LocalNodeClientTrustResult> {
		const fail = (error: string): LocalNodeClientTrustResult => ({ ok: false, clientsPath: this.paths.db, error });
		const trimmedKey = typeof publicKeyBase64Url === "string" ? publicKeyBase64Url.trim() : "";
		const spki = fromBase64Url(trimmedKey);
		if (!spki || spki.length === 0) return fail("Invalid client P-256 public key format.");
		try {
			await globalThis.crypto.subtle.importKey("spki", new Uint8Array(spki), ECDSA_P256, true, ["verify"]);
		} catch {
			return fail("Client public key is not a valid ECDSA P-256 SPKI key.");
		}
		const [serverUrl, nodeIdentity] = await Promise.all([
			this.readRegisteredServerUrl(),
			readIdentitySummaryAsync(this.paths.identity, true),
		]);
		if (!serverUrl || !nodeIdentity) return fail("Local pika-node is not registered yet.");
		try {
			ensureDirs(this.paths);
			const clientFingerprint = await computeSpkiFingerprint(spki);
			upsertClient(this.paths, {
				fingerprint: clientFingerprint,
				publicKey: trimmedKey,
				label: sanitizeClientLabel(label, "pika Desktop"),
				addedAt: Date.now(),
				role: "admin",
			});
			this.invalidateStatusCache();
			return {
				ok: true,
				serverUrl,
				nodePublicKey: nodeIdentity.publicKey,
				nodeFingerprint: nodeIdentity.fingerprint,
				clientFingerprint,
				role: "admin",
				clientsPath: this.paths.db,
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
			const serverUrl = joinServerPath(options.origin, options.basePath, "").replace(/\/+$/, "");
			const conflictingHome = await this.findConflictingRegisteredNodeHome(serverUrl);
			if (conflictingHome) {
				return {
					ok: false,
					error: `Local pika-node at ${conflictingHome} is already registered to ${serverUrl}; refusing to enroll a duplicate node at ${this.paths.home}. Set PIKA_NODE_HOME=${conflictingHome} or PIKA_DESKTOP_DISABLE_LOCAL_NODE_AUTOSTART=1 to reuse it.`,
				};
			}
			ensureDirs(this.paths);
			const nodeIdentity = await loadIdentity(this.paths, true);
			const signature = await signJoinTicket(nodeIdentity, ticket);
			const endpoint = joinServerPath(options.origin, options.basePath, "api/node/join");
			const requestBody = JSON.stringify({
				ticket,
				nodePublicKey: toBase64Url(nodeIdentity.spki),
				signature,
				host: hostname(),
				...(options.nodeName?.trim() ? { name: options.nodeName.trim().slice(0, 64) } : {}),
			});

			const response = await postJoinRequest({
				endpoint,
				body: requestBody,
				headers: { accept: "application/json" },
				fetchFn: options.fetchFn ?? this.fetchFn,
				retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
				maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
			});

			const rawData = (await response.json().catch(() => undefined)) as RawJoinResponse | undefined;
			if (!response.ok || !rawData || typeof rawData !== "object") {
				return { ok: false, error: firstNonEmpty(rawData?.message, rawData?.error) || `Local node join rejected with HTTP ${response.status}` };
			}
			const credential = firstNonEmpty(rawData.credential);
			if (!CREDENTIAL.test(credential)) return { ok: false, error: "Join response contained an invalid pkn_ credential." };
			const nodeId = firstNonEmpty(rawData.nodeId);
			if (!nodeId) return { ok: false, error: "Join response missing nodeId." };
			const nodeName = firstNonEmpty(rawData.name, options.nodeName?.trim(), hostname());

			// CRITICAL SECURITY INVARIANT (RFC-004 §3.1.2): NEVER trust hub-supplied `adminClient`!
			const ignoredHubAdminClient = rawData.adminClient !== undefined && rawData.adminClient !== null;
			const adminBootstrap = await this.bootstrapLocalAdminKey(options.clientLabel);
			if (!adminBootstrap.ok || !adminBootstrap.fingerprint || !adminBootstrap.publicKey) {
				return { ok: false, error: adminBootstrap.error ?? "Failed to bootstrap local admin client key." };
			}

			const config = loadConfig(this.paths);
			config.server = { url: serverUrl, credential };
			saveConfig(this.paths, config);
			this.invalidateStatusCache();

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
