/**
 * Independent OS-service supervision for local `pika-node`, direct `$PIKA_NODE_HOME/clients.json`
 * (`0600`) `role: "admin"` bootstrap, PKCE `localJoinTicket` redemption, `⌘Q` survival policy,
 * and local `desktop: off|view|control` capability confirmation (RFC-004 Phase 3 & RFC-005 Phase 3).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import {
	type DesktopPolicy,
	type DesktopPolicyResult,
	type DesktopPolicySetOptions,
	type DesktopPolicyState,
	isValidDesktopPolicy,
	type LocalNodeActionResult,
	type LocalNodeAdminBootstrapResult,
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
	pid: string;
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
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	user?: string;
	execFn?: ServiceExecFn;
	fetchFn?: typeof fetch;
	isPidAlive?: (pid: number) => boolean;
	rtcHelperInstallDir?: string;
	rtcHelperResourcesPath?: string;
	rtcHelperSourceAppPath?: string;
	rtcHelperSourceBinaryPath?: string;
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
		pid: join(run, "daemon.pid"),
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
export function renderLaunchdPlist(options: { paths: LocalNodePaths; binPath: string; nodePath?: string }): string {
	const args = options.nodePath ? [options.nodePath, options.binPath, "run"] : [options.binPath, "run"];
	const argLines = args.map((arg) => `\t\t<string>${escapeXml(arg)}</string>`).join("\n");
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
\t\t<key>PIKA_NODE_HOME</key>
\t\t<string>${escapeXml(options.paths.home)}</string>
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
			content: renderLaunchdPlist(options),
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
	const raw = JSON.parse(readFileSync(clientsPath, "utf8")) as Partial<LocalClientsFile>;
	if (raw?.version !== 1 || !Array.isArray(raw.clients)) {
		throw new Error(`${clientsPath}: expected { "version": 1, "clients": [...] }`);
	}
	return {
		version: 1,
		clients: raw.clients.map((entry) => ({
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
 * preserving all other existing allowed clients.
 */
export function upsertLocalClient(clientsPath: string, entry: LocalClientKey): LocalClientKey {
	const file = readLocalClientsFile(clientsPath);
	const normalized: LocalClientKey = {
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
	private readonly binPath: string;
	private readonly nodePath?: string;
	private readonly platform: NodeJS.Platform;
	private readonly env: NodeJS.ProcessEnv;
	private readonly user?: string;
	private readonly execFn: ServiceExecFn;
	private readonly fetchFn: typeof fetch;
	private readonly isPidAlive: (pid: number) => boolean;
	private readonly rtcHelperInstallDir?: string;
	private readonly rtcHelperResourcesPath?: string;
	private readonly rtcHelperSourceAppPath?: string;
	private readonly rtcHelperSourceBinaryPath?: string;

	constructor(options: LocalNodeControllerOptions) {
		this.userDataDir = options.userDataDir;
		this.homeDir = options.homeDir ?? homedir();
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.user = options.user;
		this.paths = resolveLocalNodePaths(options.nodeHome ?? (this.env.PIKA_NODE_HOME?.trim() || join(this.homeDir, ".pika-node")));
		this.binPath = options.binPath ?? "pika-node";
		this.nodePath = options.nodePath;
		this.execFn = options.execFn ?? defaultExec;
		this.fetchFn = options.fetchFn ?? globalThis.fetch;
		this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
		this.rtcHelperInstallDir = options.rtcHelperInstallDir;
		this.rtcHelperResourcesPath = options.rtcHelperResourcesPath;
		this.rtcHelperSourceAppPath = options.rtcHelperSourceAppPath;
		this.rtcHelperSourceBinaryPath = options.rtcHelperSourceBinaryPath;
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

	getServiceSpec(): LocalNodeServiceSpec {
		return buildLocalServiceSpec({
			paths: this.paths,
			binPath: this.binPath,
			nodePath: this.nodePath,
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

	private isServiceRunning(spec: LocalNodeServiceSpec, pid: number | undefined): boolean {
		if (pid !== undefined && this.isPidAlive(pid)) {
			return true;
		}
		if (spec.platform === "darwin") {
			const out = this.execFn("launchctl", ["list", LAUNCHD_LABEL]);
			return typeof out === "string" && out.trim().length > 0;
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
		const spec = this.getServiceSpec();
		const pid = this.readDaemonPid();
		const installed = this.isServiceInstalled(spec);
		const running = this.isServiceRunning(spec, pid);
		const desktop = this.getDesktopPolicy();

		let serverUrl: string | undefined;
		let nodeRegistered = false;
		if (existsSync(this.paths.config)) {
			try {
				const raw = readNodeConfigRaw(this.paths.config);
				const srv = raw.server as { url?: unknown; credential?: unknown } | undefined;
				if (typeof srv?.url === "string" && typeof srv?.credential === "string" && NODE_CREDENTIAL_RE.test(srv.credential)) {
					serverUrl = srv.url;
					nodeRegistered = true;
				}
			} catch {
				// Ignore unreadable config for status summary.
			}
		}

		const adminKeyFingerprint = this.readConfiguredAdminFingerprint();

		return {
			installed,
			running,
			...(pid !== undefined && running ? { pid } : {}),
			nodeHome: this.paths.home,
			platform: spec.platform,
			...(spec.targetPath ? { servicePath: spec.targetPath } : {}),
			lingerStatus: spec.lingerStatus,
			...(spec.lingerGuidance ? { lingerGuidance: spec.lingerGuidance } : {}),
			stopLocalNodeOnQuit: this.getStopLocalNodeOnQuit(),
			desktopPolicy: desktop.policy,
			...(serverUrl ? { serverUrl } : {}),
			nodeRegistered,
			...(adminKeyFingerprint ? { adminKeyFingerprint } : {}),
			rtcHelper: desktop.rtcHelper,
		};
	}

	async installService(options: { dryRun?: boolean } = {}): Promise<LocalNodeActionResult> {
		const spec = this.getServiceSpec();
		if (options.dryRun) {
			return { ok: true, status: this.getStatus(), spec };
		}

		try {
			ensureLocalNodeDirs(this.paths);
			if (spec.platform === "darwin" && spec.targetPath) {
				mkdirSync(dirname(spec.targetPath), { recursive: true });
				writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
				this.execFn("launchctl", ["unload", spec.targetPath]);
				this.execFn("launchctl", ["load", "-w", spec.targetPath]);
			} else if (spec.platform === "linux" && spec.targetPath) {
				mkdirSync(dirname(spec.targetPath), { recursive: true });
				writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
				this.execFn("systemctl", ["--user", "daemon-reload"]);
				this.execFn("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", renderWindowsSchtasksArgs({ paths: this.paths, binPath: this.binPath, nodePath: this.nodePath }));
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

	async start(): Promise<LocalNodeActionResult> {
		const spec = this.getServiceSpec();
		try {
			ensureLocalNodeDirs(this.paths);
			if (spec.platform === "darwin" && spec.targetPath) {
				if (!existsSync(spec.targetPath)) {
					mkdirSync(dirname(spec.targetPath), { recursive: true });
					writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
				}
				this.execFn("launchctl", ["load", "-w", spec.targetPath]);
				this.execFn("launchctl", ["start", LAUNCHD_LABEL]);
			} else if (spec.platform === "linux" && spec.targetPath) {
				if (!existsSync(spec.targetPath)) {
					mkdirSync(dirname(spec.targetPath), { recursive: true });
					writeFileSync(spec.targetPath, spec.content, { encoding: "utf8", mode: 0o644 });
					this.execFn("systemctl", ["--user", "daemon-reload"]);
				}
				this.execFn("systemctl", ["--user", "start", SYSTEMD_UNIT_NAME]);
			} else if (spec.platform === "win32") {
				this.execFn("schtasks", ["/RUN", "/TN", WINDOWS_TASK_NAME]);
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

	stopSync(): LocalNodeActionResult {
		const spec = this.getServiceSpec();
		try {
			if (spec.platform === "darwin" && spec.targetPath) {
				this.execFn("launchctl", ["unload", spec.targetPath]);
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
