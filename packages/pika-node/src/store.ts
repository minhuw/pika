/**
 * The node's files: `config.json`, `identity.json`, `clients.json` (allowlist with roles), and `pending.json`
 * (enrolments). Every file is mode 0600 and written atomically. A file that exists but does not parse is an error,
 * never empty.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { exportIdentity, generateIdentity, importIdentity, type Identity, type StoredIdentity } from "@pika/protocol/crypto";
import {
	isAbsolutePath,
	isCheckoutId,
	isCheckoutName,
	isCheckoutSettings,
	LIMITS,
	matchFingerprint,
	timing,
	type CheckoutSettings,
	type ClientKey,
	type ClientRole,
	type ClientsFile,
	type DesktopCapability,
	type PendingClient,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { writeAtomic, type Paths } from "./paths.ts";
import { extractUnknownFields, loadVersionedJsonStrict, writeVersionedJson } from "./versioned-json.ts";

export interface ServerConfig {
	url: string;
	credential: string;
}

export interface NodeMemoryConfig {
	autoDream?: boolean;
	dreamIdleMinutes?: number;
	dreamModel?: string;
}

export interface NodeRelayConfig {
	sideAnswers?: boolean;
	sideAnswerSeconds?: number;
}

export interface Config {
	version: 1;
	server?: ServerConfig;
	roots?: string[];
	/** Checkouts added by hand (`checkout.add`): real paths of main worktrees, bare repositories, or folders. */
	checkouts?: string[];
	/** Checkout ids taken off the list (`checkout.hide`). */
	hiddenCheckouts?: string[];
	/** Checkout id -> the name `checkout.update` gave it. */
	checkoutNames?: Record<string, string>;
	/** Checkout id -> its settings (`checkout.update`). */
	checkoutSettings?: Record<string, CheckoutSettings>;
	/** Per-node desktop capability policy (`off` default). */
	desktop?: DesktopCapability;
	/** Per-worker V8 heap ceiling in MiB (`1536` default, RFC-007 §3.4). */
	hostWorkerMaxOldSpaceMb?: number;
	/** Per-project idle minutes before running read-only `dream` (`20` default, RFC-004 §3.2). */
	dreamIdleMinutes?: number;
	/** Optional `pika` memory settings forwarded into `RuntimeHostConfig.memory`. */
	memory?: NodeMemoryConfig;
	/** Optional `pika` relay settings forwarded into `RuntimeHostConfig.relay`. */
	relay?: NodeRelayConfig;
	/** Optional independent release manifest origin override (must never match `server.url` origin). */
	releaseUrl?: string;
	/** Optional Ed25519 publisher public key (PEM or base64url SPKI) for upgrade manifest verification. */
	publisherPublicKey?: string;
	/** Monotonic build number of the currently installed runtime. */
	buildNumber?: number;
	/** Optional path to `pika-rtc-helper` binary. */
	rtcHelperPath?: string;
	/** Opt-in agent module names to load into `agent-host` workers (e.g. `["council"]`). */
	optionalModules?: string[];
}

export const CREDENTIAL = /^pkn_[A-Za-z0-9_-]{43}$/;
export const DEFAULT_HOST_WORKER_MAX_OLD_SPACE_MB = 1536;
export const DEFAULT_DREAM_IDLE_MINUTES = 20;

const isClientRole = (value: unknown): value is ClientRole => value === "admin" || value === "member";

function readJson(path: string): unknown {
	const text = readFileSync(path, "utf8");
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
	}
}

const KNOWN_CONFIG_KEYS = new Set([
	"version",
	"server",
	"roots",
	"checkouts",
	"hiddenCheckouts",
	"checkoutNames",
	"checkoutSettings",
	"desktop",
	"hostWorkerMaxOldSpaceMb",
	"dreamIdleMinutes",
	"memory",
	"relay",
	"releaseUrl",
	"publisherPublicKey",
	"buildNumber",
	"rtcHelperPath",
	"optionalModules",
]);

export function loadConfig(p: Paths): Config {
	const raw = loadVersionedJsonStrict(p.config);
	if (!raw) return { version: 1 };
	const config: Config = {
		// Preserve unknown optional top-level fields added by newer builds within schema version 1 (`COMPATIBILITY.md` §1.4).
		...extractUnknownFields(raw, KNOWN_CONFIG_KEYS),
		version: 1,
	};
	if (raw.server !== undefined) {
		const rawServer = (raw.server && typeof raw.server === "object" && !Array.isArray(raw.server) ? raw.server : {}) as Record<string, unknown>;
		const { url, credential } = rawServer as Partial<ServerConfig>;
		if (typeof url !== "string" || !/^https?:\/\/[^/]+/.test(url)) throw new Error(`${p.config}: server.url must be an http(s) URL`);
		if (typeof credential !== "string" || !CREDENTIAL.test(credential))
			throw new Error(`${p.config}: server.credential must be a pkn_ node credential`);
		config.server = {
			...rawServer,
			url: url.replace(/\/+$/, ""),
			credential,
		};
	}
	for (const key of ["roots", "checkouts"] as const) {
		const list = raw[key];
		if (list === undefined) continue;
		if (!Array.isArray(list) || !list.every((item): item is string => isAbsolutePath(item)))
			throw new Error(`${p.config}: ${key} must be a list of absolute paths`);
		config[key] = list;
	}
	if (raw.hiddenCheckouts !== undefined) {
		const list = raw.hiddenCheckouts;
		if (!Array.isArray(list) || !list.every((item): item is string => isCheckoutId(item)))
			throw new Error(`${p.config}: hiddenCheckouts must be a list of checkout ids`);
		config.hiddenCheckouts = list;
	}
	const byId = <T>(
		key: "checkoutNames" | "checkoutSettings",
		valid: (value: unknown) => boolean,
		what: string,
	): Record<string, T> | undefined => {
		const map = raw[key];
		if (map === undefined) return undefined;
		if (
			!map ||
			typeof map !== "object" ||
			Array.isArray(map) ||
			!Object.entries(map).every(([id, value]) => isCheckoutId(id) && valid(value))
		) {
			throw new Error(`${p.config}: ${key} must map checkout ids to ${what}`);
		}
		return { ...(map as Record<string, T>) };
	};
	const names = byId<string>("checkoutNames", isCheckoutName, "names");
	if (names) config.checkoutNames = names;
	const settings = byId<CheckoutSettings>("checkoutSettings", isCheckoutSettings, "settings");
	if (settings) config.checkoutSettings = settings;
	const expectIntRange = (key: "hostWorkerMaxOldSpaceMb" | "dreamIdleMinutes", min: number, max: number) => {
		const val = raw[key];
		if (val === undefined) return;
		if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min || val > max) {
			throw new Error(`${p.config}: ${key} must be an integer between ${min} and ${max}`);
		}
		config[key] = val;
	};
	if (raw.desktop !== undefined) {
		if (raw.desktop !== "off" && raw.desktop !== "view" && raw.desktop !== "control") {
			throw new Error(`${p.config}: desktop must be "off", "view", or "control"`);
		}
		config.desktop = raw.desktop;
	}
	expectIntRange("hostWorkerMaxOldSpaceMb", 256, 32_768);
	expectIntRange("dreamIdleMinutes", 1, 1_440);
	if (raw.memory !== undefined) {
		if (!raw.memory || typeof raw.memory !== "object" || Array.isArray(raw.memory)) {
			throw new Error(`${p.config}: memory must be an object`);
		}
		const rawMem = raw.memory as Record<string, unknown>;
		const mem: NodeMemoryConfig = { ...rawMem };
		if (rawMem.autoDream !== undefined) {
			if (typeof rawMem.autoDream !== "boolean") throw new Error(`${p.config}: memory.autoDream must be a boolean`);
			mem.autoDream = rawMem.autoDream;
		}
		if (rawMem.dreamIdleMinutes !== undefined) {
			if (typeof rawMem.dreamIdleMinutes !== "number" || !Number.isFinite(rawMem.dreamIdleMinutes) || rawMem.dreamIdleMinutes < 1) {
				throw new Error(`${p.config}: memory.dreamIdleMinutes must be a positive number`);
			}
			mem.dreamIdleMinutes = rawMem.dreamIdleMinutes;
		}
		if (rawMem.dreamModel !== undefined) {
			if (typeof rawMem.dreamModel !== "string" || rawMem.dreamModel.trim().length === 0) {
				throw new Error(`${p.config}: memory.dreamModel must be a non-empty string`);
			}
			mem.dreamModel = rawMem.dreamModel.trim();
		}
		config.memory = mem;
	}
	if (raw.relay !== undefined) {
		if (!raw.relay || typeof raw.relay !== "object" || Array.isArray(raw.relay)) {
			throw new Error(`${p.config}: relay must be an object`);
		}
		const rawRelay = raw.relay as Record<string, unknown>;
		const relay: NodeRelayConfig = { ...rawRelay };
		if (rawRelay.sideAnswers !== undefined) {
			if (typeof rawRelay.sideAnswers !== "boolean") throw new Error(`${p.config}: relay.sideAnswers must be a boolean`);
			relay.sideAnswers = rawRelay.sideAnswers;
		}
		if (rawRelay.sideAnswerSeconds !== undefined) {
			if (typeof rawRelay.sideAnswerSeconds !== "number" || !Number.isFinite(rawRelay.sideAnswerSeconds) || rawRelay.sideAnswerSeconds <= 0) {
				throw new Error(`${p.config}: relay.sideAnswerSeconds must be a positive number`);
			}
			relay.sideAnswerSeconds = rawRelay.sideAnswerSeconds;
		}
		config.relay = relay;
	}
	if (raw.releaseUrl !== undefined) {
		if (typeof raw.releaseUrl !== "string" || !/^https?:\/\/[^/]+/.test(raw.releaseUrl)) {
			throw new Error(`${p.config}: releaseUrl must be an http(s) URL`);
		}
		config.releaseUrl = raw.releaseUrl.replace(/\/+$/, "");
	}
	if (raw.publisherPublicKey !== undefined) {
		if (typeof raw.publisherPublicKey !== "string" || raw.publisherPublicKey.trim().length === 0) {
			throw new Error(`${p.config}: publisherPublicKey must be a non-empty string`);
		}
		config.publisherPublicKey = raw.publisherPublicKey.trim();
	}
	if (raw.buildNumber !== undefined) {
		if (typeof raw.buildNumber !== "number" || !Number.isSafeInteger(raw.buildNumber) || raw.buildNumber < 1) {
			throw new Error(`${p.config}: buildNumber must be a positive integer`);
		}
		config.buildNumber = raw.buildNumber;
	}
	if (raw.rtcHelperPath !== undefined) {
		if (typeof raw.rtcHelperPath !== "string" || !isAbsolutePath(raw.rtcHelperPath)) {
			throw new Error(`${p.config}: rtcHelperPath must be an absolute path`);
		}
		config.rtcHelperPath = raw.rtcHelperPath;
	}
	if (raw.optionalModules !== undefined) {
		if (!Array.isArray(raw.optionalModules)) {
			throw new Error(`${p.config}: optionalModules must be an array of module names`);
		}
		const seen = new Set<string>();
		const modules: string[] = [];
		for (const item of raw.optionalModules) {
			if (typeof item !== "string" || !/^[a-z0-9-]+$/.test(item.trim())) {
				throw new Error(`${p.config}: optionalModules entries must be lowercase module names`);
			}
			const name = item.trim();
			if (!seen.has(name)) {
				seen.add(name);
				modules.push(name);
			}
		}
		if (modules.length > 0) config.optionalModules = modules;
	}
	return config;
}

export function saveConfig(p: Paths, config: Config): void {
	const res = writeVersionedJson(p.config, config as unknown as Record<string, unknown>, { checkDiskVersion: true });
	if (!res.written && res.writeProtectedReason) {
		throw new Error(`${p.config}: ${res.writeProtectedReason}`);
	}
}

/** The configured roots, defaulting to the home directory. */
export const roots = (config: Config): string[] => config.roots ?? [homedir()];

/** Loads a P-256 identity file, optionally creating it on first use (`0600`). */
export async function loadIdentityFile(identityPath: string, create = true): Promise<Identity> {
	if (existsSync(identityPath)) return importIdentity(readJson(identityPath) as StoredIdentity);
	if (!create) throw new Error(`no node identity at ${identityPath}; run \`pika-node start\` or \`pika-node identity\` first`);
	const identity = await generateIdentity({ extractable: true });
	writeAtomic(identityPath, `${JSON.stringify(await exportIdentity(identity))}\n`);
	// Reload so the in-memory private key is non-extractable from now on.
	return importIdentity(readJson(identityPath) as StoredIdentity);
}

/** Loads the node identity, creating it on first use. */
export async function loadIdentity(p: Pick<Paths, "identity">, create = true): Promise<Identity> {
	return loadIdentityFile(p.identity, create);
}

// ---------------------------------------------------------------------------------------------------------------
// Path policy (RFC-004 §3.2)

const pathInside = (target: string, dir: string): boolean => target === dir || target.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/**
 * Resolves `targetPath` through symlinks using the deepest existing ancestor so both existing files and
 * not-yet-created targets (e.g. `fs.write`, `checkout.clone`, `checkout.create`) cannot bypass policy checks.
 */
export function resolveRealPathForPolicy(targetPath: string): string {
	const abs = resolve(targetPath);
	const suffix: string[] = [];
	let cursor = abs;
	for (;;) {
		try {
			const real = realpathSync(cursor);
			return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
		} catch {
			const parent = dirname(cursor);
			if (parent === cursor) return abs;
			suffix.push(basename(cursor));
			cursor = parent;
		}
	}
}

export interface PathPolicyOptions {
	nodeHome: string;
	uploadsDir?: string;
	userHome?: string;
}

/**
 * Denies `fs.*` / `git.*` / `checkout.*` paths resolving inside `$PIKA_NODE_HOME` (except `$PIKA_NODE_HOME/uploads/`)
 * or `~/.pi/agent` (RFC-004 §3.2).
 */
export function isDeniedNodePath(targetPath: string, options: PathPolicyOptions): boolean {
	const resolvedTarget = resolveRealPathForPolicy(targetPath);
	const resolvedNodeHome = resolveRealPathForPolicy(options.nodeHome);
	const resolvedUploads = resolveRealPathForPolicy(options.uploadsDir ?? join(options.nodeHome, "uploads"));
	const resolvedPiAgent = resolveRealPathForPolicy(join(options.userHome ?? homedir(), ".pi", "agent"));

	if (pathInside(resolvedTarget, resolvedPiAgent)) return true;
	if (pathInside(resolvedTarget, resolvedNodeHome) && !pathInside(resolvedTarget, resolvedUploads)) {
		return true;
	}
	return false;
}

export function assertAllowedNodePath(targetPath: string, options: PathPolicyOptions): void {
	if (isDeniedNodePath(targetPath, options)) {
		throw new NodeError("permission_denied", `access to protected node or agent state path is denied: ${targetPath}`);
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Allowlist and pending enrolments

const KNOWN_PENDING_FILE_KEYS = new Set(["version", "pending"]);

export function readClientsFile(clientsPath: string): ClientsFile {
	const raw = loadVersionedJsonStrict(clientsPath);
	if (!raw) return { version: 1, clients: [] };
	if (
		!Array.isArray(raw.clients) ||
		!raw.clients.every((row) => row && typeof row === "object" && !Array.isArray(row) && isClientRole((row as { role?: unknown }).role))
	) {
		throw new Error(`${clientsPath}: expected { "version": 1, "clients": [...] } with explicit client roles`);
	}
	return {
		...raw,
		version: 1,
		clients: raw.clients as ClientKey[],
	};
}

export function readClients(p: Pick<Paths, "clients">): ClientsFile {
	return readClientsFile(p.clients);
}

function readPendingFile(p: Paths, now = Date.now()): { extras: Record<string, unknown>; pending: PendingClient[] } {
	const raw = loadVersionedJsonStrict(p.pending);
	if (!raw) return { extras: {}, pending: [] };
	if (!Array.isArray(raw.pending)) throw new Error(`${p.pending}: expected { "version": 1, "pending": [...] }`);
	return {
		extras: extractUnknownFields(raw, KNOWN_PENDING_FILE_KEYS),
		pending: (raw.pending as PendingClient[]).filter((entry) => now - entry.at < timing.pendingEnrolmentMs),
	};
}

export function readPending(p: Paths, now = Date.now()): PendingClient[] {
	return readPendingFile(p, now).pending;
}

function writePending(p: Paths, pending: PendingClient[], extras: Record<string, unknown> = {}): void {
	const res = writeVersionedJson(p.pending, { pending }, { extras, checkDiskVersion: true });
	if (!res.written && res.writeProtectedReason) {
		throw new Error(`${p.pending}: ${res.writeProtectedReason}`);
	}
}

function writeClientsFile(clientsPath: string, file: ClientsFile): void {
	const res = writeVersionedJson(clientsPath, file as unknown as Record<string, unknown>, { checkDiskVersion: true });
	if (!res.written && res.writeProtectedReason) {
		throw new Error(`${clientsPath}: ${res.writeProtectedReason}`);
	}
}

function writeClients(p: Pick<Paths, "clients">, file: ClientsFile): void {
	writeClientsFile(p.clients, file);
}

/** Records a client that signed a valid `hs3` but is not allowed; the oldest entry goes first past the cap. */
export function addPending(p: Paths, entry: PendingClient): void {
	const { extras, pending: existing } = readPendingFile(p, entry.at);
	const pending = existing.filter((row) => row.fingerprint !== entry.fingerprint);
	pending.push(entry);
	while (pending.length > LIMITS.maxPendingEnrolments) pending.shift();
	writePending(p, pending, extras);
}

/** `pika-node clients add <prefix>` or inner `clients.allow`: moves the matching pending entry into the allowlist. */
export function allowPending(p: Paths, prefix: string, now = Date.now(), options: { role?: ClientRole; label?: string } = {}): ClientKey {
	const { extras, pending } = readPendingFile(p, now);
	const matches = matchFingerprint(
		prefix,
		pending.map((row) => row.fingerprint),
	);
	if (prefix.replace(/\s+/g, "").length < LIMITS.minFingerprintPrefix)
		throw new Error(`give at least ${LIMITS.minFingerprintPrefix} hex characters of the client fingerprint`);
	if (matches.length === 0)
		throw new Error("no pending client matches that fingerprint (pending entries expire after 10 minutes; connect again from the browser)");
	if (matches.length > 1) throw new Error("more than one pending client matches; give a longer prefix");
	const entry = pending.find((row) => row.fingerprint === matches[0])!;
	const file = readClients(p);
	const existing = file.clients.find((row) => row.fingerprint === entry.fingerprint);
	const key: ClientKey = {
		...(existing ?? {}),
		fingerprint: entry.fingerprint,
		publicKey: entry.publicKey,
		label: options.label?.trim() || entry.label,
		addedAt: now,
		role: options.role ?? "member",
	};
	file.clients = [...file.clients.filter((row) => row.fingerprint !== entry.fingerprint), key];
	writeClients(p, file);
	writePending(
		p,
		pending.filter((row) => row.fingerprint !== entry.fingerprint),
		extras,
	);
	return key;
}

/** Directly upserts an allowed client in `clientsPath` (`0600`), preserving unknown v1 top-level and per-client fields. */
export function upsertClientFile(clientsPath: string, entry: ClientKey): ClientKey {
	const file = readClientsFile(clientsPath);
	const existing = file.clients.find((row) => row.fingerprint === entry.fingerprint);
	const key: ClientKey = {
		...(existing ?? {}),
		fingerprint: entry.fingerprint,
		publicKey: entry.publicKey,
		label: entry.label,
		addedAt: entry.addedAt,
		role: entry.role,
	};
	file.clients = [...file.clients.filter((row) => row.fingerprint !== entry.fingerprint), key];
	writeClientsFile(clientsPath, file);
	return key;
}

/** Directly upserts an allowed client (used by verified `pika-node join`, Desktop admin bootstrap, and role updates). */
export function upsertClient(p: Pick<Paths, "clients">, entry: ClientKey): ClientKey {
	return upsertClientFile(p.clients, entry);
}

/** `pika-node clients remove <prefix>`: revokes the one matching allowed key. */
export function removeClient(p: Paths, prefix: string): ClientKey {
	const file = readClients(p);
	const matches = matchFingerprint(
		prefix,
		file.clients.map((row) => row.fingerprint),
	);
	if (matches.length === 0)
		throw new Error(`no allowed client matches that fingerprint (give at least ${LIMITS.minFingerprintPrefix} hex characters)`);
	if (matches.length > 1) throw new Error("more than one allowed client matches; give a longer prefix");
	const removed = file.clients.find((row) => row.fingerprint === matches[0])!;
	file.clients = file.clients.filter((row) => row !== removed);
	writeClients(p, file);
	return removed;
}

/** The allowlist as the daemon sees it, reloaded whenever `clients.json` changes (mtime, size, or inode). */
export class Allowlist {
	#p: Paths;
	#stamp = "";
	#roles = new Map<string, ClientRole>();
	/** Why the file could not be read; every client is denied until it is fixed. */
	error: string | undefined;
	constructor(p: Paths) {
		this.#p = p;
		this.reload();
	}

	/** Rereads the file when it changed; true when the set of keys or roles may have changed. A broken file denies everyone. */
	reload(): boolean {
		let stamp = "absent";
		try {
			const stat = statSync(this.#p.clients);
			stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
		} catch {
			/* absent */
		}
		if (stamp === this.#stamp) return false;
		this.#stamp = stamp;
		try {
			const roles = new Map<string, ClientRole>();
			for (const row of readClients(this.#p).clients) {
				roles.set(row.fingerprint, row.role);
			}
			this.#roles = roles;
			this.error = undefined;
		} catch (error) {
			this.#roles = new Map();
			this.error = (error as Error).message;
		}
		return true;
	}

	has(fingerprint: string): boolean {
		return this.#roles.has(fingerprint);
	}
	roleOf(fingerprint: string): ClientRole {
		return this.#roles.get(fingerprint) ?? "member";
	}
	isAdmin(fingerprint: string): boolean {
		return this.#roles.get(fingerprint) === "admin";
	}
}
