/**
 * The node's configuration (`config.json`), identity (`identity.json`), path policy,
 * and `$PIKA_NODE_HOME/node.sqlite`-backed client allowlist & pending enrolments.
 * Every state file is mode 0600 and fails closed on corruption or unknown future schema versions.
 */
import { existsSync, readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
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
import { openNodeDb, readNodeDbUserVersion, runInTransaction, withExistingNodeDb, withNodeDb } from "./node-db.ts";
import { writeAtomic, type Paths } from "./paths.ts";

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

export interface NodeLspTrustedRoot {
	projectRoot: string;
	serverId: string;
	trustedAt?: number;
	rootDev?: string;
	rootIno?: string;
	rootBirthtimeMs?: number;
	[key: string]: unknown;
}

export interface NodeLspConfig {
	installPolicy?: string;
	idleMinutes?: number;
	maxServers?: number;
	disabledServers?: string[];
	trustedRoots?: NodeLspTrustedRoot[];
	[key: string]: unknown;
}

export interface EffectiveLspConfig {
	installPolicy: "prompt" | "auto" | "manual";
	idleMinutes: number;
	maxServers: number;
	disabledServers: string[];
	trustedRoots: NodeLspTrustedRoot[];
}

export const DEFAULT_LSP_IDLE_MINUTES = 10;
export const DEFAULT_LSP_MAX_SERVERS = 6;

/** Derives clamped runtime LSP settings from raw `config.lsp` without ever throwing on malformed/future fields. */
export function effectiveLspConfig(config: Config): EffectiveLspConfig {
	const raw = config.lsp && typeof config.lsp === "object" && !Array.isArray(config.lsp) ? config.lsp : undefined;
	const installPolicy: "prompt" | "auto" | "manual" =
		raw?.installPolicy === "auto" || raw?.installPolicy === "manual" || raw?.installPolicy === "prompt"
			? raw.installPolicy
			: "prompt";
	const rawIdle = typeof raw?.idleMinutes === "number" && Number.isFinite(raw.idleMinutes) ? Math.floor(raw.idleMinutes) : DEFAULT_LSP_IDLE_MINUTES;
	const idleMinutes = Math.max(1, Math.min(120, rawIdle));
	const rawMax = typeof raw?.maxServers === "number" && Number.isFinite(raw.maxServers) ? Math.floor(raw.maxServers) : DEFAULT_LSP_MAX_SERVERS;
	const maxServers = Math.max(1, Math.min(16, rawMax));
	const disabledServers: string[] = [];
	if (Array.isArray(raw?.disabledServers)) {
		const seen = new Set<string>();
		for (const item of raw.disabledServers) {
			if (typeof item === "string" && item.trim().length > 0 && !seen.has(item)) {
				seen.add(item);
				disabledServers.push(item);
				if (disabledServers.length >= 64) break;
			}
		}
	}
	const trustedRoots: NodeLspTrustedRoot[] = [];
	if (Array.isArray(raw?.trustedRoots)) {
		const seen = new Set<string>();
		for (const item of raw.trustedRoots) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			if (typeof rec.projectRoot !== "string" || !rec.projectRoot.startsWith("/") || typeof rec.serverId !== "string" || !rec.serverId) continue;
			const key = `${rec.projectRoot}\0${rec.serverId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			trustedRoots.push({
				...rec,
				projectRoot: rec.projectRoot,
				serverId: rec.serverId,
				...(typeof rec.trustedAt === "number" && Number.isFinite(rec.trustedAt) ? { trustedAt: rec.trustedAt } : {}),
				...(typeof rec.rootDev === "string" ? { rootDev: rec.rootDev } : {}),
				...(typeof rec.rootIno === "string" ? { rootIno: rec.rootIno } : {}),
				...(typeof rec.rootBirthtimeMs === "number" && Number.isFinite(rec.rootBirthtimeMs)
					? { rootBirthtimeMs: rec.rootBirthtimeMs }
					: {}),
			});
			if (trustedRoots.length >= 64) break;
		}
	}
	return { installPolicy, idleMinutes, maxServers, disabledServers, trustedRoots };
}

export interface NodeAutoUpgradeConfig {
	enabled?: boolean;
	/** Check interval in minutes (`360` = 6 hours default, clamped to `15..10080`). */
	checkIntervalMinutes?: number;
	/** Highest buildNumber where automatic activation rolled back/aborted; skipped by auto-upgrade until a newer build ships or manual upgrade runs. */
	lastFailedBuildNumber?: number;
	lastFailedAt?: number;
	lastFailedError?: string;
	[key: string]: unknown;
}

export interface EffectiveAutoUpgradeConfig {
	enabled: boolean;
	checkIntervalMinutes: number;
	lastFailedBuildNumber?: number;
	lastFailedAt?: number;
	lastFailedError?: string;
}

export const DEFAULT_AUTO_UPGRADE_INTERVAL_MINUTES = 360;
export const MIN_AUTO_UPGRADE_INTERVAL_MINUTES = 15;
export const MAX_AUTO_UPGRADE_INTERVAL_MINUTES = 10_080;

/** Derives clamped runtime auto-upgrade settings from raw `config.autoUpgrade` without throwing on unknown/malformed fields. */
export function effectiveAutoUpgradeConfig(config: Config): EffectiveAutoUpgradeConfig {
	const raw =
		config.autoUpgrade && typeof config.autoUpgrade === "object" && !Array.isArray(config.autoUpgrade)
			? config.autoUpgrade
			: undefined;
	const enabled = raw?.enabled === true;
	const rawMinutes =
		typeof raw?.checkIntervalMinutes === "number" && Number.isFinite(raw.checkIntervalMinutes)
			? Math.floor(raw.checkIntervalMinutes)
			: DEFAULT_AUTO_UPGRADE_INTERVAL_MINUTES;
	const checkIntervalMinutes = Math.max(
		MIN_AUTO_UPGRADE_INTERVAL_MINUTES,
		Math.min(MAX_AUTO_UPGRADE_INTERVAL_MINUTES, rawMinutes),
	);
	const lastFailedBuildNumber =
		typeof raw?.lastFailedBuildNumber === "number" &&
		Number.isSafeInteger(raw.lastFailedBuildNumber) &&
		raw.lastFailedBuildNumber > 0
			? raw.lastFailedBuildNumber
			: undefined;
	const lastFailedAt =
		typeof raw?.lastFailedAt === "number" && Number.isFinite(raw.lastFailedAt) ? Math.floor(raw.lastFailedAt) : undefined;
	const lastFailedError =
		typeof raw?.lastFailedError === "string" && raw.lastFailedError.trim().length > 0 ? raw.lastFailedError.trim().slice(0, 512) : undefined;
	return {
		enabled,
		checkIntervalMinutes,
		...(lastFailedBuildNumber !== undefined ? { lastFailedBuildNumber } : {}),
		...(lastFailedAt !== undefined ? { lastFailedAt } : {}),
		...(lastFailedError !== undefined ? { lastFailedError } : {}),
	};
}

export type NodeCloudControlMode = "off" | "propose-only" | "full";

export interface NodeCloudControlConfig {
	mode?: NodeCloudControlMode;
	[key: string]: unknown;
}

export interface NodeSandboxConfig {
	enabled?: boolean;
	[key: string]: unknown;
}

export interface NodeGcConfig {
	/** Automatic hourly idle sweep of Class A ephemeral items (default `true`). */
	autoSweepEphemeral?: boolean;
	/** Opt-in automatic hourly cleanup of `clean_stale` worktrees (default `false`; `dirty_stale` is never auto-deleted). */
	autoCleanStaleWorktrees?: boolean;
	[key: string]: unknown;
}

export interface EffectiveGcConfig {
	autoSweepEphemeral: boolean;
	autoCleanStaleWorktrees: boolean;
}

/** Derives effective node GC policy from raw `config.gc` without throwing on malformed/future fields. */
export function effectiveGcConfig(config: Config): EffectiveGcConfig {
	const raw = config.gc && typeof config.gc === "object" && !Array.isArray(config.gc) ? config.gc : undefined;
	return {
		autoSweepEphemeral: raw?.autoSweepEphemeral !== false,
		autoCleanStaleWorktrees: raw?.autoCleanStaleWorktrees === true,
	};
}

export interface EffectiveCloudControlConfig {
	/** Default when omitted: `"propose-only"` (Cloud control is ON by default, RFC-014 §6). */
	mode: NodeCloudControlMode;
	source: "default" | "config.json" | "invalid";
	error?: string;
}

/** Derives the effective `cloudControl.mode` ceiling; malformed config fails closed to `"off"`. */
export function effectiveCloudControlConfig(config: Config): EffectiveCloudControlConfig {
	const raw = config.cloudControl;
	if (raw === undefined) return { mode: "propose-only", source: "default" };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { mode: "off", source: "invalid", error: "config.cloudControl must be an object" };
	}
	const mode = (raw as Record<string, unknown>).mode;
	if (mode === undefined) return { mode: "propose-only", source: "default" };
	if (mode === "off" || mode === "propose-only" || mode === "full") {
		return { mode, source: "config.json" };
	}
	return { mode: "off", source: "invalid", error: `config.cloudControl.mode must be "off", "propose-only", or "full"` };
}

/** Compares dotted numeric semver-ish version strings (e.g. `0.11.0` vs `0.10.0`); pre-release suffixes sort before release. */
export function compareRuntimeVersion(a: string, b: string): number {
	const parse = (v: string) => {
		const [core = "0", ...rest] = v.split("-");
		const nums = core.split(".").map((n) => Number.parseInt(n, 10) || 0);
		while (nums.length < 3) nums.push(0);
		return { nums, prerelease: rest.length > 0 };
	};
	const pa = parse(a);
	const pb = parse(b);
	for (let i = 0; i < 3; i++) {
		if (pa.nums[i] !== pb.nums[i]) return pa.nums[i]! - pb.nums[i]!;
	}
	if (pa.prerelease === pb.prerelease) return 0;
	return pa.prerelease ? -1 : 1;
}

/**
 * One-way local activation fence (RFC-015 §3): once `node.sqlite` reached `user_version = 2`, refuse
 * to select or roll back to any `< 0.11.0` runtime across CLI/Join/Desktop writers.
 */
export function assertRuntimeSelectableForNodeDb(p: Pick<Paths, "db">, versionString: string): void {
	const userVersion = readNodeDbUserVersion(p.db);
	if (userVersion >= 2 && compareRuntimeVersion(versionString, "0.11.0") < 0) {
		throw new NodeError(
			"conflict",
			`node.sqlite v2 refuses legacy runtime ${versionString} (< 0.11.0); upgrade to 0.11.0 or newer`,
		);
	}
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
	/** Optional idle auto-upgrade policy and backoff state; unknown keys preserved round-trip. */
	autoUpgrade?: NodeAutoUpgradeConfig;
	/** Optional path to `pika-rtc-helper` binary. */
	rtcHelperPath?: string;
	/** Opt-in agent module names to load into `agent-host` workers (e.g. `["council"]`). */
	optionalModules?: string[];
	/** Optional RFC-011 LSP settings; preserved raw across sequential load/save cycles. */
	lsp?: NodeLspConfig;
	/** Node-local Cloud Actor control ceiling (RFC-014 §6, RFC-015): default `"propose-only"`. */
	cloudControl?: NodeCloudControlConfig;
	/** Node sandbox default (RFC-013 §8.1); preserved raw, validated for `enabled`. */
	sandbox?: NodeSandboxConfig;
	/** Optional RFC-017 node GC settings; preserved raw across sequential load/save cycles. */
	gc?: NodeGcConfig;
	/** Durable local pairing generation (incremented on account switch / hard reset). */
	pairingGen?: number;
	/** Last authenticated tenant id stored from `welcome` (drives tenant-mismatch hard reset). */
	tenantId?: string;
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

/** Strict version=1 JSON reader for `config.json` (fails closed on future schema versions per `COMPATIBILITY.md` §1.4). */
function readVersion1Object(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	const parsed = readJson(path);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`${path}: expected { "version": 1, ... }`);
	}
	const rec = parsed as Record<string, unknown>;
	if (rec.version !== 1) {
		if (rec.version !== undefined) {
			throw new Error(`${path}: unsupported schema version ${String(rec.version)} (supported: 1)`);
		}
		throw new Error(`${path}: expected { "version": 1, ... }`);
	}
	return rec;
}

function pickUnknownFields(raw: Record<string, unknown>, known: ReadonlySet<string>): Record<string, unknown> {
	const extras: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!known.has(key) && value !== undefined) extras[key] = value;
	}
	return extras;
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
	"lsp",
	"cloudControl",
	"sandbox",
	"gc",
	"pairingGen",
	"tenantId",
]);

interface CachedConfigEntry {
	mtimeNs: bigint;
	ctimeNs: bigint;
	size: bigint;
	ino: bigint;
	config: Config;
}

const CONFIG_CACHE_MAX = 32;
const configCache = new Map<string, CachedConfigEntry>();

export function loadConfig(p: Paths): Config {
	let stats: BigIntStats;
	try {
		stats = statSync(p.config, { bigint: true });
	} catch (error) {
		configCache.delete(p.config);
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1 };
		throw error;
	}
	const cached = configCache.get(p.config);
	if (
		cached &&
		cached.mtimeNs === stats.mtimeNs &&
		cached.ctimeNs === stats.ctimeNs &&
		cached.size === stats.size &&
		cached.ino === stats.ino
	) {
		return structuredClone(cached.config);
	}
	let raw: Record<string, unknown> | undefined;
	try {
		raw = readVersion1Object(p.config);
	} catch (error) {
		configCache.delete(p.config);
		throw error;
	}
	if (!raw) {
		configCache.delete(p.config);
		return { version: 1 };
	}
	let config: Config;
	try {
		config = parseConfigV1(p, raw);
	} catch (error) {
		configCache.delete(p.config);
		throw error;
	}
	if (configCache.size >= CONFIG_CACHE_MAX && !configCache.has(p.config)) {
		const oldest = configCache.keys().next().value;
		if (oldest !== undefined) configCache.delete(oldest);
	}
	configCache.set(p.config, {
		mtimeNs: stats.mtimeNs,
		ctimeNs: stats.ctimeNs,
		size: stats.size,
		ino: stats.ino,
		config: structuredClone(config),
	});
	return config;
}

function parseConfigV1(p: Paths, raw: Record<string, unknown>): Config {
	const config: Config = {
		// Preserve unknown optional top-level fields added by newer builds within schema version 1 (`COMPATIBILITY.md` §1.4).
		...pickUnknownFields(raw, KNOWN_CONFIG_KEYS),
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
	if (raw.checkoutSettings !== undefined) {
		const map = raw.checkoutSettings;
		if (!map || typeof map !== "object" || Array.isArray(map)) {
			throw new Error(`${p.config}: checkoutSettings must map checkout ids to settings`);
		}
		const cleaned: Record<string, CheckoutSettings> = {};
		for (const [id, value] of Object.entries(map)) {
			if (!isCheckoutId(id) || !value || typeof value !== "object" || Array.isArray(value)) {
				throw new Error(`${p.config}: checkoutSettings must map checkout ids to settings`);
			}
			// Legacy `worktreeLocation` was removed: ignore cleanly on read and strip on write.
			const { worktreeLocation: _legacyWorktreeLocation, ...rest } = value as Record<string, unknown>;
			if (!isCheckoutSettings(rest)) {
				throw new Error(`${p.config}: checkoutSettings must map checkout ids to settings`);
			}
			if (Object.keys(rest).length > 0) cleaned[id] = rest as CheckoutSettings;
		}
		if (Object.keys(cleaned).length > 0) config.checkoutSettings = cleaned;
	}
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
	if (raw.lsp !== undefined) {
		// Preserve raw `config.lsp` byte-semantically across load/save without failing closed on unknown/future fields.
		config.lsp = structuredClone(raw.lsp) as NodeLspConfig;
	}
	if (raw.cloudControl !== undefined) {
		// Preserved raw; `effectiveCloudControlConfig` fails closed to "off" on malformed shapes.
		config.cloudControl = structuredClone(raw.cloudControl) as NodeCloudControlConfig;
	}
	if (raw.sandbox !== undefined) {
		config.sandbox = structuredClone(raw.sandbox) as NodeSandboxConfig;
	}
	if (raw.gc !== undefined) {
		config.gc = structuredClone(raw.gc) as NodeGcConfig;
	}
	if (raw.pairingGen !== undefined) {
		if (typeof raw.pairingGen !== "number" || !Number.isSafeInteger(raw.pairingGen) || raw.pairingGen < 1) {
			throw new Error(`${p.config}: pairingGen must be a positive integer`);
		}
		config.pairingGen = raw.pairingGen;
	}
	if (raw.tenantId !== undefined) {
		if (typeof raw.tenantId !== "string" || raw.tenantId.length === 0 || raw.tenantId.length > 128) {
			throw new Error(`${p.config}: tenantId must be a non-empty string`);
		}
		config.tenantId = raw.tenantId;
	}
	return config;
}

export function saveConfig(p: Paths, config: Config): void {
	if (existsSync(p.config)) {
		// Refuse to overwrite future schema versions on rollback (`COMPATIBILITY.md` §1.4).
		try {
			const parsed = readJson(p.config);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const ver = (parsed as Record<string, unknown>).version;
				if (ver !== undefined && ver !== 1) {
					throw new Error(`${p.config}: unsupported schema version ${String(ver)} (supported: 1)`);
				}
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes("unsupported schema version")) throw error;
		}
	}
	writeAtomic(p.config, `${JSON.stringify({ ...config, version: 1 }, null, 2)}\n`, 0o600);
	configCache.delete(p.config);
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
	/** RFC-013: below `"full"`, `uploads/` is denied unless explicitly staged into scoped scratch. */
	execFloor?: "read-only" | "propose-only" | "full";
	/** Daemon-internal allocation roots exempt from the `$PIKA_NODE_HOME` deny (verified `node_allocations` only). */
	allowedAllocationRoots?: readonly string[];
}

interface CachedPolicyRoots {
	resolvedNodeHome: string;
	resolvedUploads: string;
	resolvedPiAgent: string;
	expiresAt: number;
}

const POLICY_ROOTS_TTL_MS = 5_000;
const POLICY_ROOTS_CACHE_MAX = 64;
const policyRootsCache = new Map<string, CachedPolicyRoots>();

function getCachedPolicyRoots(options: PathPolicyOptions): CachedPolicyRoots {
	const uploadsRaw = options.uploadsDir ?? join(options.nodeHome, "uploads");
	const userHomeRaw = options.userHome ?? homedir();
	const key = `${options.nodeHome}\0${uploadsRaw}\0${userHomeRaw}`;
	const now = Date.now();
	const cached = policyRootsCache.get(key);
	if (cached && now < cached.expiresAt) return cached;
	const entry: CachedPolicyRoots = {
		resolvedNodeHome: resolveRealPathForPolicy(options.nodeHome),
		resolvedUploads: resolveRealPathForPolicy(uploadsRaw),
		resolvedPiAgent: resolveRealPathForPolicy(join(userHomeRaw, ".pi", "agent")),
		expiresAt: now + POLICY_ROOTS_TTL_MS,
	};
	if (policyRootsCache.size >= POLICY_ROOTS_CACHE_MAX && !policyRootsCache.has(key)) {
		const oldest = policyRootsCache.keys().next().value;
		if (oldest !== undefined) policyRootsCache.delete(oldest);
	}
	policyRootsCache.set(key, entry);
	return entry;
}

/**
 * Denies `fs.*` / `git.*` / `checkout.*` paths resolving inside `$PIKA_NODE_HOME` (except `$PIKA_NODE_HOME/uploads/`)
 * or `~/.pi/agent` (RFC-004 §3.2).
 */
export function isDeniedNodePath(targetPath: string, options: PathPolicyOptions): boolean {
	const resolvedTarget = resolveRealPathForPolicy(targetPath);
	const { resolvedNodeHome, resolvedUploads, resolvedPiAgent } = getCachedPolicyRoots(options);

	for (const root of options.allowedAllocationRoots ?? []) {
		if (pathInside(resolvedTarget, resolveRealPathForPolicy(root))) return false;
	}
	if (pathInside(resolvedTarget, resolvedPiAgent)) return true;
	const uploadsAllowed = options.execFloor === undefined || options.execFloor === "full";
	if (pathInside(resolvedTarget, resolvedNodeHome) && !(uploadsAllowed && pathInside(resolvedTarget, resolvedUploads))) {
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
// Allowlist and pending enrolments (backed by `$PIKA_NODE_HOME/node.sqlite`)

const KNOWN_CLIENT_KEYS = new Set(["fingerprint", "publicKey", "label", "addedAt", "role"]);

interface ClientRow {
	fingerprint: string;
	public_key: string;
	label: string;
	added_at: number;
	role: string;
	extras_json: string | null;
}

interface PendingRow {
	fingerprint: string;
	public_key: string;
	label: string;
	at: number;
}

const clientsListeners = new Map<string, Set<() => void>>();

/** Subscribes to in-process client allowlist mutations for `dbPath` (0 ms immediate channel reconciliation). */
export function onClientsChanged(dbPath: string, listener: () => void): () => void {
	const key = resolve(dbPath);
	let set = clientsListeners.get(key);
	if (!set) {
		set = new Set();
		clientsListeners.set(key, set);
	}
	set.add(listener);
	return () => {
		set!.delete(listener);
		if (set!.size === 0) clientsListeners.delete(key);
	};
}

function notifyClientsChanged(dbPath: string): void {
	const set = clientsListeners.get(resolve(dbPath));
	if (!set) return;
	for (const fn of [...set]) {
		try {
			fn();
		} catch {
			/* ignore */
		}
	}
}

function parseExtrasJson(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function rowToClientKey(row: ClientRow): ClientKey {
	if (!isClientRole(row.role)) {
		throw new Error(`invalid client role ${String(row.role)} for ${row.fingerprint}`);
	}
	return {
		...parseExtrasJson(row.extras_json),
		fingerprint: row.fingerprint,
		publicKey: row.public_key,
		label: row.label,
		addedAt: row.added_at,
		role: row.role,
	};
}

function readClientsFromDb(db: DatabaseSync): ClientKey[] {
	const rows = db
		.prepare("SELECT fingerprint, public_key, label, added_at, role, extras_json FROM clients ORDER BY added_at ASC, fingerprint ASC")
		.all() as unknown as ClientRow[];
	return rows.map(rowToClientKey);
}

function readPendingFromDb(db: DatabaseSync, now: number): PendingClient[] {
	const cutoff = now - timing.pendingEnrolmentMs;
	const rows = db
		.prepare("SELECT fingerprint, public_key, label, at FROM pending_clients WHERE at > ? ORDER BY at ASC, fingerprint ASC")
		.all(cutoff) as unknown as PendingRow[];
	return rows.map((row) => ({
		fingerprint: row.fingerprint,
		publicKey: row.public_key,
		label: row.label,
		at: row.at,
	}));
}

function upsertClientRow(db: DatabaseSync, entry: ClientKey): ClientKey {
	if (!isClientRole(entry.role)) {
		throw new Error(`client role must be "admin" or "member"`);
	}
	const existing = db
		.prepare("SELECT extras_json FROM clients WHERE fingerprint = ?")
		.get(entry.fingerprint) as { extras_json: string | null } | undefined;
	const mergedExtras: Record<string, unknown> = {
		...parseExtrasJson(existing?.extras_json),
		...pickUnknownFields(entry as unknown as Record<string, unknown>, KNOWN_CLIENT_KEYS),
	};
	const extrasJson = Object.keys(mergedExtras).length > 0 ? JSON.stringify(mergedExtras) : null;
	db.prepare(
		"INSERT OR REPLACE INTO clients (fingerprint, public_key, label, added_at, role, extras_json) VALUES (?, ?, ?, ?, ?, ?)",
	).run(entry.fingerprint, entry.publicKey, entry.label, entry.addedAt, entry.role, extrasJson);
	return {
		...mergedExtras,
		fingerprint: entry.fingerprint,
		publicKey: entry.publicKey,
		label: entry.label,
		addedAt: entry.addedAt,
		role: entry.role,
	};
}

export function readClientsFile(dbPath: string): ClientsFile {
	const clients = withExistingNodeDb(dbPath, [] as ClientKey[], readClientsFromDb);
	return { version: 1, clients };
}

export function readClients(p: Pick<Paths, "db">): ClientsFile {
	return readClientsFile(p.db);
}

export function readPending(p: Pick<Paths, "db">, now = Date.now()): PendingClient[] {
	return withExistingNodeDb(p.db, [] as PendingClient[], (db) => readPendingFromDb(db, now));
}

/** Records a client that signed a valid `hs3` but is not allowed; the oldest entry goes first past the cap. */
export function addPending(p: Pick<Paths, "db">, entry: PendingClient): void {
	withNodeDb(p.db, (db) => {
		runInTransaction(db, () => {
			const cutoff = entry.at - timing.pendingEnrolmentMs;
			db.prepare("DELETE FROM pending_clients WHERE at <= ?").run(cutoff);
			db.prepare("INSERT OR REPLACE INTO pending_clients (fingerprint, public_key, label, at) VALUES (?, ?, ?, ?)").run(
				entry.fingerprint,
				entry.publicKey,
				entry.label,
				entry.at,
			);
			const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM pending_clients").get() as { cnt?: number } | undefined;
			const overflow = (countRow?.cnt ?? 0) - LIMITS.maxPendingEnrolments;
			if (overflow > 0) {
				db.prepare(
					"DELETE FROM pending_clients WHERE fingerprint IN (SELECT fingerprint FROM pending_clients ORDER BY at ASC, fingerprint ASC LIMIT ?)",
				).run(overflow);
			}
		});
	});
}

/** `pika-node clients add <prefix>` or inner `clients.allow`: moves the matching pending entry into the allowlist. */
export function allowPending(
	p: Pick<Paths, "db">,
	prefix: string,
	now = Date.now(),
	options: { role?: ClientRole; label?: string } = {},
): ClientKey {
	if (prefix.replace(/\s+/g, "").length < LIMITS.minFingerprintPrefix) {
		throw new Error(`give at least ${LIMITS.minFingerprintPrefix} hex characters of the client fingerprint`);
	}
	const key = withNodeDb(p.db, (db) =>
		runInTransaction(db, () => {
			const pending = readPendingFromDb(db, now);
			const matches = matchFingerprint(
				prefix,
				pending.map((row) => row.fingerprint),
			);
			if (matches.length === 0) {
				throw new Error("no pending client matches that fingerprint (pending entries expire after 10 minutes; connect again from the browser)");
			}
			if (matches.length > 1) throw new Error("more than one pending client matches; give a longer prefix");
			const entry = pending.find((row) => row.fingerprint === matches[0])!;
			const saved = upsertClientRow(db, {
				fingerprint: entry.fingerprint,
				publicKey: entry.publicKey,
				label: options.label?.trim() || entry.label,
				addedAt: now,
				role: options.role ?? "admin",
			});
			db.prepare("DELETE FROM pending_clients WHERE fingerprint = ?").run(entry.fingerprint);
			return saved;
		}),
	);
	notifyClientsChanged(p.db);
	return key;
}

/** Directly upserts an allowed client in `dbPath` (`0600`). */
export function upsertClientFile(dbPath: string, entry: ClientKey): ClientKey {
	const saved = withNodeDb(dbPath, (db) => runInTransaction(db, () => upsertClientRow(db, entry)));
	notifyClientsChanged(dbPath);
	return saved;
}

/** Directly upserts an allowed client (used by verified `pika-node join`, pairing, Desktop admin bootstrap, and role updates). */
export function upsertClient(p: Pick<Paths, "db">, entry: ClientKey): ClientKey {
	const saved = withNodeDb(p.db, (db) =>
		runInTransaction(db, () => {
			const row = upsertClientRow(db, entry);
			db.prepare("DELETE FROM pending_clients WHERE fingerprint = ?").run(entry.fingerprint);
			return row;
		}),
	);
	notifyClientsChanged(p.db);
	return saved;
}

/** `pika-node clients remove <prefix>`: revokes the one matching allowed key from `node.sqlite`. */
export function removeClient(p: Pick<Paths, "db">, prefix: string): ClientKey {
	const target = withNodeDb(p.db, (db) =>
		runInTransaction(db, () => {
			const clients = readClientsFromDb(db);
			const matches = matchFingerprint(
				prefix,
				clients.map((row) => row.fingerprint),
			);
			if (matches.length === 0) {
				throw new Error(`no allowed client matches that fingerprint (give at least ${LIMITS.minFingerprintPrefix} hex characters)`);
			}
			if (matches.length > 1) throw new Error("more than one allowed client matches; give a longer prefix");
			const matched = clients.find((row) => row.fingerprint === matches[0])!;
			db.prepare("DELETE FROM clients WHERE fingerprint = ?").run(matched.fingerprint);
			db.prepare("DELETE FROM pending_clients WHERE fingerprint = ?").run(matched.fingerprint);
			return matched;
		}),
	);
	notifyClientsChanged(p.db);
	return target;
}

/**
 * The allowlist as the daemon sees it, backed directly by `$PIKA_NODE_HOME/node.sqlite`
 * (zero `statSync` polling; uses SQLite `PRAGMA data_version` for cross-process freshness).
 */
export class Allowlist {
	#dbPath: string;
	#db: DatabaseSync | undefined;
	#stmtDataVersion: StatementSync | undefined;
	#stmtSelectClients: StatementSync | undefined;
	#dataVersion = -1;
	#roles = new Map<string, ClientRole>();
	/** Why the store could not be read; every client is denied until it is fixed. */
	error: string | undefined;

	constructor(p: Pick<Paths, "db">) {
		this.#dbPath = p.db;
		this.reload(true);
	}

	#ensureDb(): DatabaseSync | undefined {
		if (this.#db) return this.#db;
		if (!existsSync(this.#dbPath)) return undefined;
		const db = openNodeDb(this.#dbPath);
		this.#db = db;
		this.#stmtDataVersion = db.prepare("PRAGMA data_version");
		this.#stmtSelectClients = db.prepare("SELECT fingerprint, role FROM clients");
		return db;
	}

	/** Refreshes roles when `force` is true or another connection modified `node.sqlite`; returns true only when roles or error state actually changed. */
	reload(force = false): boolean {
		try {
			const db = this.#ensureDb();
			if (!db) {
				const changed = this.#roles.size > 0 || this.error !== undefined;
				this.#dataVersion = 0;
				this.#roles = new Map();
				this.error = undefined;
				return changed;
			}
			const row = this.#stmtDataVersion!.get() as { data_version?: number } | undefined;
			const version = typeof row?.data_version === "number" ? row.data_version : -1;
			if (!force && version === this.#dataVersion && !this.error) return false;
			this.#dataVersion = version;
			const roles = new Map<string, ClientRole>();
			const rows = this.#stmtSelectClients!.all() as Array<{ fingerprint: string; role: string }>;
			for (const entry of rows) {
				if (isClientRole(entry.role)) roles.set(entry.fingerprint, entry.role);
			}
			let changed = this.error !== undefined || roles.size !== this.#roles.size;
			if (!changed) {
				for (const [fp, role] of roles) {
					if (this.#roles.get(fp) !== role) {
						changed = true;
						break;
					}
				}
			}
			this.#roles = roles;
			this.error = undefined;
			return changed;
		} catch (error) {
			const changed = this.#roles.size > 0 || this.error === undefined;
			this.#roles = new Map();
			this.error = (error as Error).message;
			this.close();
			return changed;
		}
	}

	has(fingerprint: string): boolean {
		return !this.error && this.#roles.has(fingerprint);
	}
	/**
	 * Every allowlisted client has unified owner privileges (`"admin"` on the wire for N/N-1
	 * compatibility, including legacy `"member"` SQLite rows). Fails closed when unlisted or on DB error.
	 */
	roleOf(fingerprint: string): ClientRole {
		return !this.error && this.#roles.has(fingerprint) ? "admin" : "member";
	}
	isAdmin(fingerprint: string): boolean {
		return !this.error && this.#roles.has(fingerprint);
	}

	close(): void {
		this.#stmtDataVersion = undefined;
		this.#stmtSelectClients = undefined;
		if (!this.#db) return;
		try {
			this.#db.close();
		} catch {
			/* ignore */
		}
		this.#db = undefined;
		this.#dataVersion = -1;
	}
}

