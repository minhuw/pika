/**
 * Independent OS-service supervision for local `pika-node`, direct `$PIKA_NODE_HOME/node.sqlite`
 * (`0600`) `role: "admin"` bootstrap, PKCE `localJoinTicket` redemption, `⌘Q` survival policy,
 * and local `desktop: off|view|control` capability confirmation (RFC-004 Phase 3 & RFC-005 Phase 3).
 *
 * Delegates canonical path layout, OS service spec rendering, WebCrypto identity management,
 * versioned state store, join ticket signing/retry, and fail-closed idle probing to
 * `@pika/node/setup` and `@pika/protocol/crypto` (zero native dependencies).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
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
import { errorMessage, inspectRtcHelperApp, installRtcHelperApp } from "./rtcHelper";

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
	execFn?: ServiceExecFn;
	fetchFn?: typeof fetch;
	isPidAlive?: (pid: number) => boolean;
	probeSocket?: (socketPath: string) => Promise<DaemonSocketProbeResult>;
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

const LOCAL_NODE_SETTINGS_FILE = "local-node-settings.json";
const DESKTOP_CLIENT_IDENTITY_FILE = "client-identity.json";
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_RETRIES = 3;
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;
const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

const defaultExec: ServiceExecFn = (cmd, args) => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"] });
	} catch {
		return undefined;
	}
};

const toPosInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const firstNonEmpty = (...vals: unknown[]): string => vals.find((v): v is string => typeof v === "string" && v.length > 0) ?? "";
const currentUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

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

function readIdentitySummary(filePath: string, requireVersion1: boolean): { publicKey: string; fingerprint: string } | undefined {
	const stored = readJsonSafe<Partial<StoredIdentity>>(filePath);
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

interface RawJoinResponse {
	nodeId?: unknown;
	name?: unknown;
	credential?: unknown;
	adminClient?: unknown;
	error?: unknown;
	message?: unknown;
}

export class LocalNodeController {
	private readonly paths: Paths;
	private readonly homeDir: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly execFn: ServiceExecFn;
	private readonly fetchFn: typeof fetch;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly probeSocket: (socketPath: string) => Promise<DaemonSocketProbeResult>;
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
		this.paths = resolveNodePaths(options.nodeHome ?? (this.env.PIKA_NODE_HOME?.trim() || join(this.homeDir, ".pika-node")));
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
		writeAtomic(this.getSettingsPath(), `${JSON.stringify({ stopLocalNodeOnQuit: value }, null, 2)}\n`, 0o600);
		return value;
	}

	getServiceSpec(runtime: ResolvedLocalNodeRuntime = this.resolveRuntime()): LocalNodeServiceSpec {
		return buildServiceSpec({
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
		return detectServicePlatform(this.platform, this.env) === "linux"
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

	private readDaemonStateSummary(expectedPid: number | undefined): {
		daemonVersion?: string;
		daemonBuildNumber?: number;
		linkState?: LocalNodeLinkState;
		linkUrl?: string;
		linkError?: string;
		linkSince?: number;
	} {
		if (!existsSync(this.paths.state)) return {};
		try {
			const raw = JSON.parse(readFileSync(this.paths.state, "utf8")) as Record<string, unknown>;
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
			return loadConfig(this.paths).server?.url;
		} catch {
			return undefined;
		}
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
				const desktop = loadConfig(this.paths).desktop;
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
			ensureDirs(this.paths);
			const config = loadConfig(this.paths);
			config.desktop = policy;
			if ((policy === "view" || policy === "control") && current.rtcHelper.supported && current.rtcHelper.installed && !config.rtcHelperPath) {
				config.rtcHelperPath = current.rtcHelper.binaryPath;
			}
			saveConfig(this.paths, config);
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
		const daemonState = running ? this.readDaemonStateSummary(detectedPid) : {};

		return {
			installed: this.isServiceInstalled(spec),
			running,
			...(detectedPid !== undefined && running ? { pid: detectedPid } : {}),
			...daemonState,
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

	/** Shared fail-closed daemon idle confirmation (`@pika/node/setup`, `COMPATIBILITY.md` §1.5). */
	async confirmDaemonIdle(spec: LocalNodeServiceSpec = this.getServiceSpec(), knownPid?: number): Promise<DaemonIdleProbeResult> {
		const daemonPid = knownPid ?? this.readDaemonPid();
		const detectedPid = this.detectRunningPid(spec, daemonPid);
		const running = detectedPid !== undefined || this.isServiceRunning(spec, daemonPid);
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
			ensureDirs(this.paths);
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
			ensureDirs(this.paths);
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
		const serverUrl = this.readRegisteredServerUrl();
		const nodeIdentity = readIdentitySummary(this.paths.identity, true);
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
			ensureDirs(this.paths);
			const nodeIdentity = await loadIdentity(this.paths, true);
			const signature = await signJoinTicket(nodeIdentity, ticket);
			const endpoint = joinServerPath(options.origin, options.basePath, "api/node/join");
			const serverUrl = joinServerPath(options.origin, options.basePath, "").replace(/\/+$/, "");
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
